// Python and vitest tests in the Test Explorer: two bugs keep them from being listed and run, and both can be corrected
// from here, as every extension of the window shares this process. So the extensions' own test support works, with
// nothing of ours in its place. Applied before the others activate (package.json: activation on `*`).
//
// FIXME(docs/rscode-issues.md #12): Bun never reads a pipe adopted with `new net.Socket({ fd })`, which is how the Python
// extension gets pytest's answers. Drop `pipes` once rscode ships a Bun with oven-sh/bun#51346.
// On Windows, where that is a pipe server, Bun closes it too early: drop `serverPipes` once it doesn't (same entry).
// FIXME(docs/rscode-issues.md #2): rscode never runs a test profile that has a tag. Drop `tags` once it does.
const fs = require('fs');
const net = require('net');
const path = require('path');
const { Duplex } = require('stream');
const observer = require('./observer');
const lazytests = require('./lazytests');

const POLL_MS = 20;

/** What `net.Socket` is for the read end of a named pipe: emits what is written to it, and ends once its writers left. */
class PipeReader extends Duplex {
  constructor(fd) {
    super({ autoDestroy: true });
    this.fd = fd;
    this.buffer = Buffer.alloc(65536);
    this.written = false; // a pipe nobody has opened yet reads as ended
  }

  _read() {
    let size;
    try {
      size = fs.readSync(this.fd, this.buffer, 0, this.buffer.length, null);
    } catch (err) {
      if (err.code !== 'EAGAIN') { this.destroy(err); return; }
      this.written = true; // open, with nothing to read yet
    }
    if (size) { this.written = true; this.push(Buffer.from(this.buffer.subarray(0, size))); return; }
    if (size === 0 && this.written) { this.push(null); this.end(); return; }
    this.timer = setTimeout(() => this._read(), POLL_MS);
  }

  _write(chunk, encoding, done) { done(new Error('this end of the pipe only reads')); }

  // The Python extension's own 'close' listener disposes its message reader, which would only then, from a listener
  // added later, say the pipe closed: said to a disposed reader, nobody hears it, and each run waits 5 s for it
  // (RESULT_PIPE_DRAIN_TIMEOUT_MS) before ending. The newest listener first lets the reader say it, then be disposed.
  emit(event, ...args) {
    if (event !== 'close') return super.emit(event, ...args);
    const listeners = this.rawListeners('close').reverse();
    for (const listener of listeners) listener.apply(this, args);
    return listeners.length > 0;
  }

  _destroy(err, done) { clearTimeout(this.timer); done(err); }

  ref() { this.timer?.ref(); return this; }

  unref() { this.timer?.unref(); return this; }
}

function isPipe(fd) {
  try { return Number.isInteger(fd) && fd > 2 && fs.fstatSync(fd).isFIFO(); } catch { return false; }
}

function pipes() {
  const { Socket } = net;
  net.Socket = new Proxy(Socket, {
    construct: (target, args, called) => (isPipe(args[0]?.fd) ? new PipeReader(args[0].fd) : Reflect.construct(target, args, called)),
  });
  return () => { net.Socket = Socket; };
}

const TEST_PIPE = /python-test-[^\\/]*$/;

/** On Windows the Python extension reads pytest's answers from a pipe server instead. Bun says the pipe closed right after
 *  its last data, in the same turn; the extension then drops its reader, which takes a turn (`setImmediate`) for each
 *  message: what it hadn't handled yet is lost, a project's tests or a run's results. So the close waits for them. */
function serverPipes(server = net) {
  const { createServer } = server;
  server.createServer = (...args) => {
    const connected = args.findIndex(a => typeof a === 'function');
    let name = '';
    if (connected >= 0) {
      const listener = args[connected];
      args[connected] = socket => { if (TEST_PIPE.test(name)) holdClose(socket); listener(socket); };
    }
    const made = createServer.apply(server, args);
    const { listen } = made;
    made.listen = (...to) => { name = String(to[0]?.path ?? to[0]); return listen.apply(made, to); };
    return made;
  };
  return () => { server.createServer = createServer; };
}

function holdClose(socket) {
  const { emit } = socket;
  let turns = 10;
  socket.emit = (event, ...args) => {
    if (event === 'data') turns += 2 * (String(args[0]).match(/content-length:/gi)?.length ?? 0);
    if (event !== 'close') return emit.call(socket, event, ...args);
    const wait = () => { if (turns-- > 0) setImmediate(wait); else emit.call(socket, event, ...args); };
    wait();
    return true;
  };
}

/** Hides a profile's tag from rscode, which then lets it run any test of its controller, and does here what the tag is
 *  for: tests this profile isn't for (another package's, in a vitest monorepo) go to the profile of theirs. */
function untag(profile, siblings, TestRunRequest, own) {
  let { runHandler } = profile;
  const can = (candidate, test) => !candidate.tag || test.tags.some(t => t.id === candidate.tag.id);
  const dispatch = (request, token) => {
    const others = siblings.filter(s => s !== own && s.profile.kind === profile.kind);
    const sets = new Map(); // profile -> its tests; undefined: all of them
    if (request.include) {
      for (const test of request.include) {
        const target = can(own, test) ? own : others.find(o => can(o, test)) || own;
        sets.set(target, [...(sets.get(target) || []), test]);
      }
    } else {
      for (const target of own.tag ? [own, ...others.filter(o => o.tag && o.tag.id !== own.tag.id && o.profile.isDefault)] : [own]) sets.set(target, undefined);
    }
    if (sets.size === 1 && sets.has(own)) return runHandler(request, token);
    return Promise.all([...sets].map(([target, include]) => target.run(
      new TestRunRequest(include, request.exclude, target.profile, request.continuous, request.preserveFocus), token)));
  };
  own.profile = profile;
  own.run = (request, token) => runHandler(request, token);
  Object.defineProperties(profile, {
    tag: { get: () => own.tag, set: value => { own.tag = value; }, configurable: true, enumerable: true },
    runHandler: { get: () => dispatch, set: handler => { runHandler = handler; }, configurable: true, enumerable: true },
  });
  return profile;
}

/** The test profiles of every extension, through the `vscode` object its own code gets from require. */
function tags(vscode, log) {
  const { _load: load } = require('module');
  for (const extension of vscode.extensions.all) {
    if (extension.id.startsWith('vscode.') || !extension.packageJSON.main) continue;
    try {
      const { tests } = load('vscode', { filename: path.join(extension.extensionPath, 'package.json') }, false);
      const createController = tests.createTestController;
      tests.createTestController = (...args) => {
        const controller = createController(...args);
        const create = controller.createRunProfile;
        const siblings = [];
        controller.createRunProfile = (label, kind, run, isDefault, tag, continuous) => {
          const own = { tag };
          const profile = untag(create(label, kind, run, isDefault, undefined, continuous), siblings, vscode.TestRunRequest, own);
          siblings.push(own);
          const { dispose } = profile;
          profile.dispose = () => { siblings.splice(siblings.indexOf(own), 1); dispose.call(profile); };
          return profile;
        };
        observer.observe(controller, siblings, vscode);
        lazytests.add(controller);
        return controller;
      };
    } catch (err) {
      log(`test profiles of ${extension.id}: ${err && err.message || err}`);
    }
  }
}

exports.register = (ctx, vscode, log) => {
  ctx.subscriptions.push({ dispose: pipes() });
  if (process.platform === 'win32') ctx.subscriptions.push({ dispose: serverPipes() });
  tags(vscode, log);
};
exports.PipeReader = PipeReader;
exports.serverPipes = serverPipes;
