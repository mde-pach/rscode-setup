// Scrolling lags in a project with thousands of tests: for each line it draws, rscode goes through every test it knows
// to find the ones on that line. So rscode is told about a test file's tests only when they're needed: the file is open,
// expanded in the Test Explorer, or has a test in a run. Until then it knows the file, shown as expandable, as for an
// extension that finds tests lazily (Java, Go). Extensions still see all their tests: only rscode's view is lazy.
//
// How: a test item's `children` is one object for both sides. The extension host reads it with `for…of` (to connect an
// item's children) and is told of changes through `add`/`replace`/`delete`; extensions use `forEach`/`get`/`size`. So a
// file's `children` keeps every test for the extension, and passes them on to the host only once the file is wanted.
//
// FIXME(docs/rscode-issues.md #16): drop this once rscode finds a line's tests without going through all of them.
const fs = require('fs');

const files = new Map(); // uri -> Map of `controller id \0 item id` -> the file item: one per controller, the latest
const owner = new WeakMap(); // item -> the item whose children it is in
const lazy = new WeakMap(); // file item -> its state
const controllers = new WeakMap(); // item -> its controller's id
const results = new Map(); // `controller id \0 test id` -> { state: 'passed' | 'failed', message }: its last result, kept when listed again
const resultKey = test => `${controllers.get(test)}\0${test.id}`;
let changed = () => {};
const running = new Set(); // result keys of the tests a live run has started
let started = () => {};
let visible = new Set(); // uris of the files open in an editor

const kinds = new Map(); // uri -> is a file: asked once per file, not once per test
const isFile = uri => {
  if (uri?.scheme !== 'file') return false;
  const key = uri.toString();
  if (!kinds.has(key)) {
    try { kinds.set(key, fs.statSync(uri.fsPath).isFile()); } catch { kinds.set(key, false); }
  }
  return kinds.get(key);
};

/** Makes `item.children` hold back the tests of a file item (a file, with no range) until `want` says so. */
function wrap(item) {
  const { children } = item;
  const real = { add: children.add, replace: children.replace, delete: children.delete };
  let all = new Map();
  const state = { live: false, reasons: new Set(), item };
  const held = () => !state.live && item.range === undefined && isFile(item.uri);
  Object.assign(children, {
    add(child) {
      owner.set(child, item);
      all.set(child.id, child);
      changed();
      if (held()) { hold(item, state); return; }
      real.add.call(children, child);
    },
    replace(items) {
      items.forEach(child => owner.set(child, item));
      all = new Map(items.map(child => [child.id, child]));
      changed();
      if (held()) { hold(item, state); real.replace.call(children, []); return; }
      real.replace.call(children, items);
    },
    delete(id) {
      all.delete(id);
      changed();
      real.delete.call(children, id);
    },
    get: id => all.get(id),
    forEach(callback, thisArg) { for (const child of all.values()) callback.call(thisArg, child, children); },
    toJSON: () => [...all.values()],
  });
  Object.defineProperty(children, 'size', { get: () => all.size, configurable: true });
  state.release = () => real.replace.call(children, [...all.values()]);
  state.withdraw = () => real.replace.call(children, []);
}

/** A file item's first held child: the file is shown as expandable, and tracked by its uri. */
function hold(item, state) {
  if (lazy.has(item)) return;
  lazy.set(item, state);
  const key = item.uri.toString();
  // A file listed again (pytest, after a save) comes as new items: they replace the old ones.
  files.set(key, (files.get(key) || new Map()).set(`${controllers.get(item)}\0${item.id}`, item));
  item.canResolveChildren = true;
  if (visible.has(key)) want(item, 'open');
}

/** Hands a held file's tests to rscode, for a reason; `unwant` takes them back once no reason is left. */
function want(item, reason) {
  const state = lazy.get(item);
  if (!state) return;
  state.reasons.add(reason);
  if (state.live) return;
  state.live = true;
  state.release();
}

function unwant(item, reason) {
  const state = lazy.get(item);
  if (!state || !state.reasons.delete(reason) || state.reasons.size || !state.live) return;
  state.live = false;
  state.withdraw();
}

/** The held file a test is in, if any. */
function fileOf(test) {
  for (let item = test; item; item = owner.get(item)) if (lazy.has(item)) return item;
  return undefined;
}

/** A run's results go to a test's id, which the host works out from the test's parents: they must be connected. */
function runs(controller) {
  const create = controller.createTestRun;
  controller.createTestRun = (...args) => {
    const run = create(...args);
    let revealed = !args[0]?.include?.length; // a run of everything shows no test in particular
    const mine = new Set(); // result keys of this run's started tests
    const reason = Symbol('run');
    const used = new Set();
    const first = test => {
      const file = test && fileOf(test);
      if (file && !used.has(file)) { used.add(file); want(file, reason); }
    };
    const outcome = { passed: 'passed', failed: 'failed', errored: 'failed' };
    const mark = test => { running.add(resultKey(test)); mine.add(resultKey(test)); };
    for (const name of ['enqueued', 'started', 'skipped', 'passed', 'failed', 'errored']) {
      const original = run[name];
      run[name] = (test, ...rest) => {
        first(test);
        // Its first test, once the window knows it: the host sent its file's tests before this report.
        if (!revealed && test && (name === 'enqueued' || name === 'started')) { revealed = true; queueMicrotask(() => started(test)); }
        if (name === 'started' && test) { mark(test); changed(); }
        if ((outcome[name] || name === 'skipped') && test) { running.delete(resultKey(test)); mine.delete(resultKey(test)); }
        if (outcome[name] && test) {
          // passed(test, duration); failed and errored(test, message or messages, duration).
          const [message] = name === 'passed' ? [] : [rest[0]].flat();
          const duration = name === 'passed' ? rest[0] : rest[1];
          results.set(resultKey(test), { state: outcome[name], message, duration });
          changed();
        }
        return original.call(run, test, ...rest);
      };
    }
    const { appendOutput, end } = run;
    run.appendOutput = (output, location, test) => { first(test); return appendOutput.call(run, output, location, test); };
    run.end = () => {
      mine.forEach(key => running.delete(key));
      if (mine.size) changed();
      const ended = end.call(run);
      used.forEach(file => unwant(file, reason));
      return ended;
    };
    return run;
  };
}

// rust-analyzer answers "no test" while it loads the project, and is asked only once: as it starts (docs/rscode-issues.md
// #E10). It is asked again until it names a package, for two minutes in all.
const LATE = 'rustAnalyzerTestController';
const FIRST_WAIT = 500;
const LAST_WAIT = 60000;

/** Asks an extension for its first tests. */
function roots(controller, handler) {
  const answer = Promise.resolve(handler(undefined));
  const again = async wait => {
    if (controller.items.size || wait > LAST_WAIT) return;
    await new Promise(resolve => { setTimeout(resolve, wait).unref?.(); });
    if (controller.items.size) return;
    await handler(undefined);
    await again(wait * 2);
  };
  if (controller.id === LATE) answer.then(() => again(FIRST_WAIT)).catch(() => {}); // its server has stopped
  return answer;
}

/** Expanding a held file in the Test Explorer asks for its children: they are handed over. */
function expand(controller) {
  let theirs = controller.resolveHandler;
  let unanswered = false; // rscode asked for the first tests before the extension could tell
  const ours = item => {
    if (item && lazy.has(item)) { want(item, 'expanded'); return undefined; }
    if (item) return theirs?.(item);
    if (theirs) return roots(controller, theirs);
    unanswered = true;
    return undefined;
  };
  // The host reads the handler it was given through the controller's own setter.
  let holder = controller;
  while (holder && !Object.getOwnPropertyDescriptor(holder, 'resolveHandler')) holder = Object.getPrototypeOf(holder);
  const setter = holder && Object.getOwnPropertyDescriptor(holder, 'resolveHandler').set;
  if (!setter) return;
  setter.call(controller, ours);
  Object.defineProperty(controller, 'resolveHandler', {
    get: () => ours,
    set: handler => {
      theirs = handler;
      if (!handler || !unanswered) return;
      unanswered = false;
      roots(controller, handler).catch(() => {});
    },
    configurable: true,
    enumerable: true,
  });
}

/** The tests of a file that have a range (functions, classes), with the id rscode knows each by, and its last result. */
exports.testsIn = uri => {
  const found = [];
  const visit = item => {
    if (item.range) found.push(item);
    item.children.forEach(visit);
  };
  files.get(uri.toString())?.forEach(file => file.children.forEach(visit));
  return found.map(test => ({ item: test, id: fullId(test), ...results.get(resultKey(test)), running: running.has(resultKey(test)) }));
};

/** Called with a run's first test, when the run names its tests. */
exports.onStart = listener => { started = listener; };

/** The id rscode knows a test by. */
const fullId = test => {
  const ids = [];
  for (let item = test; item; item = item.parent) ids.unshift(item.id);
  return [controllers.get(test) ?? '', ...ids].join('\0');
};
exports.fullId = fullId;

/** Called when a file's tests or their results change. */
exports.onChange = listener => { changed = listener; };

exports.add = controller => {
  const create = controller.createTestItem;
  controller.createTestItem = (...args) => {
    const item = create.apply(controller, args);
    controllers.set(item, controller.id);
    if (isFile(item.uri)) wrap(item);
    return item;
  };
  runs(controller);
  expand(controller);
};

exports.register = (ctx, vscode) => {
  const update = editors => {
    const now = new Set(editors.map(e => e.document.uri.toString()));
    for (const key of visible) if (!now.has(key)) files.get(key)?.forEach(item => unwant(item, 'open'));
    for (const key of now) if (!visible.has(key)) files.get(key)?.forEach(item => want(item, 'open'));
    visible = now;
  };
  update(vscode.window.visibleTextEditors);
  ctx.subscriptions.push(vscode.window.onDidChangeVisibleTextEditors(update));
};
