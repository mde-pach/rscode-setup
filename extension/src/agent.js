// Runs Pi (https://pi.dev), an open source coding agent, on a failing test: it reads, edits and runs the test until it
// passes. It works on a copy of the project, in a sandbox (Anthropic's sandbox-runtime, over macOS's own or bubblewrap): it
// can write to the copy only, and reach no network but this computer (macOS) or the model on it (Linux). The project itself is not touched here.
const { spawn } = require('child_process');
const { createHash } = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { promisify } = require('util');
const execFile = promisify(require('child_process').execFile);

const { find } = require('../../extension-shared/find');

const SECRETS = ['.ssh', '.aws', '.gnupg', '.netrc', '.config/gh', '.config/gcloud', '.docker', '.kube', '.npmrc', '.pypirc', '.claude', '.claude.json'];
const SKIPPED = new Set(['.git', 'node_modules', '.venv', 'venv', 'target', '__pycache__', '.pytest_cache', '.ruff_cache', '.vite', 'dist']);
// The model's makers' advice (without the randomness of a seed): at 0, it repeats a command that fails without end.
const SAMPLING = { temperature: 0.7, top_p: 0.8, seed: 1 };
const LINUX = process.platform === 'linux';
const MAX_FILE = 2e6;
const MAX_OUTPUT = 6000; // characters of a test run shown to the model: the end holds the error

/** The nearest folder above `file`, up to `root`, that holds `name`. */
function nearest(root, file, name) {
  for (let dir = path.dirname(file); dir.startsWith(root); dir = path.dirname(dir)) if (fs.existsSync(path.join(dir, name))) return dir;
  return undefined;
}

const quote = s => `'${s.replaceAll("'", "'\\''")}'`;

// A small model copies a command better the shorter it is: no quotes where none are needed, and no path from the root.
const word = s => (/^[\w./:@-]+$/.test(s) ? s : quote(s));

/** How to run one test from a terminal: { cwd, command }. `id` is its name in the Test Explorer: the Python extension's is
 * pytest's own (`file::Class::test[case]`), rust-analyzer's is `crate::module::test`. */
function testCommand(root, file, label, language, id = '') {
  if (language === 'python') {
    const env = nearest(root, file, '.venv/bin/python');
    const cwd = nearest(root, file, 'pyproject.toml') || root;
    return { cwd, command: `${env ? word(path.relative(cwd, path.join(env, '.venv/bin/python'))) : 'python3'} -m pytest -q -p no:cacheprovider ${word([path.relative(cwd, file), ...id.split('::').slice(1)].join('::'))}` };
  }
  if (language === 'rust') return { cwd: nearest(root, file, 'Cargo.toml') || root, command: `cargo test --offline ${word(id.split('::').slice(1).join('::'))} -- --exact` };
  const cwd = nearest(root, file, 'node_modules/.bin/vitest');
  return cwd && { cwd, command: `node_modules/.bin/vitest run ${word(path.relative(cwd, file))} -t ${word(label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))}` };
}

/** A copy-on-write clone where the disk allows it, so that it takes no time nor space. */
async function clone(project, work) {
  const root = path.join(work, path.basename(project));
  await execFile('/bin/cp', [...(process.platform === 'darwin' ? ['-Rcp'] : ['-Rp', '--reflink=auto']), project, root]).catch(err => {
    if (!fs.existsSync(root)) throw err; // a socket or an unreadable file: the rest is copied
  });
  // An environment's scripts and editable installs name the project's own path: make them use the copy.
  for (const env of ['.venv', 'venv'].map(d => path.join(root, d)).filter(d => fs.existsSync(d))) {
    const folders = [path.join(env, 'bin'), ...fs.globSync(path.join(env, 'lib/python*/site-packages'))];
    for (const file of folders.flatMap(d => fs.readdirSync(d, { withFileTypes: true }).filter(f => f.isFile()).map(f => path.join(d, f.name)))) {
      if (fs.statSync(file).size > 1e5) continue;
      const text = fs.readFileSync(file, 'latin1');
      if (text.includes(project)) fs.writeFileSync(file, text.replaceAll(project, root), 'latin1');
    }
  }
  return root;
}

/** The project's own files, relative: not what its tools produce. */
function* sources(root, dir = '') {
  for (const entry of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) { if (!SKIPPED.has(entry.name)) yield* sources(root, file); } else if (entry.isFile()) yield file;
  }
}

// Rust's unit tests are in the file of the code they test, from this line on.
const INLINE_TESTS = '#[cfg(test)]';

/** Puts the test back as the user wrote it. False when it was changed in a file that also holds the code. */
function keepTest(file, test) {
  const text = fs.readFileSync(file, 'utf8');
  const inline = text.indexOf(INLINE_TESTS);
  if (inline < 0) { fs.copyFileSync(file, test); return true; }
  return fs.existsSync(test) && fs.readFileSync(test, 'utf8').trimEnd().endsWith(text.slice(inline).trimEnd());
}

/** What differs between the project and its copy: [{ file, before, after }], undefined for a file that isn't there. */
function changes(project, root) {
  const read = (base, file) => {
    try { const f = path.join(base, file); return fs.statSync(f).size > MAX_FILE ? undefined : fs.readFileSync(f, 'utf8'); } catch { return undefined; }
  };
  return [...new Set([...sources(project), ...sources(root)])].map(file => ({ file, before: read(project, file), after: read(root, file) }))
    .filter(c => c.before !== c.after);
}

/** What the agent does, in a few words, from its events. */
function describe(event) {
  if (event.type !== 'tool_execution_start') return undefined;
  const { path: file, command = '' } = event.args || {};
  if (event.toolName === 'edit' || event.toolName === 'write') return `editing ${path.basename(file || '')}`;
  if (event.toolName === 'read') return `reading ${path.basename(file || '')}`;
  return /pytest|vitest|cargo test/.test(command) ? 'running the test' : 'looking around';
}

// A Pi extension. A small model often gets the start of a path wrong (`/app.py`, `private/tmp/…/app.py`): the file of the
// project that the rest of the path names is what it means.
const PATHS = `
const fs = require('node:fs');
const path = require('node:path');
module.exports = pi => pi.on('tool_call', ({ input }, { cwd }) => {
  if (typeof input.path !== 'string' || fs.existsSync(path.resolve(cwd, input.path))) return;
  const parts = input.path.split('/').filter(Boolean);
  const found = parts.map((_, i) => parts.slice(i).join('/')).find(p => fs.statSync(path.join(cwd, p), { throwIfNoEntry: false })?.isFile());
  if (found) input.path = found;
});
`;

/** Linux gives the sandbox a network of its own, where 127.0.0.1 is the sandbox and nothing listens. The way out is
 * sandbox-runtime's proxy, which lets the model's port through (`allowedDomains`) but which programs don't use for
 * 127.0.0.1: this makes the model answer there, at its usual address, for as long as `command` runs. */
const RELAY = String.raw`
address="\${HTTP_PROXY%/}"; address="\${address#*://}"
login=; case "$address" in *@*) login=",proxyauth=\${address%@*}";; esac
socat "TCP-LISTEN:$MODEL,bind=127.0.0.1,fork,reuseaddr" "PROXY:localhost:127.0.0.1:$MODEL,proxyport=\${address##*:}$login" &
for _ in {1..100}; do (exec 3<>"/dev/tcp/127.0.0.1/$MODEL") 2>/dev/null && break; sleep 0.05; done
`.replaceAll('\\$', '$');

function withModel(command, port) {
  return `MODEL=${port}${RELAY}${command}`;
}

class Agent {
  constructor(log) {
    this.log = log;
  }

  static binary() { return find('pi'); }

  /** Why it can't run here, or undefined. */
  static missing() {
    // The sandbox needs an administrator there, for an account and firewall rules of the whole machine: not ours to add.
    if (process.platform === 'win32') return 'it needs a sandbox, which Windows does not have: choose Claude for "Fix a failing test" in the model card';
    if (!Agent.binary()) return 'Pi is not installed: run `mise use -g pi`';
    const tools = LINUX ? ['bwrap', 'socat', 'rg'].filter(t => !find(t)) : [];
    return tools.length ? `the sandbox needs ${tools.join(', ')}: install the packages bubblewrap, socat and ripgrep` : undefined;
  }

  /** Runs a command in the sandbox: its output and exit code; `code` is null when stopped. */
  async sandboxed(command, { cwd, work, env = {}, signal, onLine, model }) {
    const { SandboxManager } = require('@anthropic-ai/sandbox-runtime');
    const config = {
      network: { allowedDomains: LINUX && model ? [`127.0.0.1:${model}`] : [], deniedDomains: [], allowLocalBinding: true },
      filesystem: { denyRead: SECRETS.map(s => path.join(os.homedir(), s)), allowWrite: [work], denyWrite: [] },
    };
    if (!SandboxManager.getConfig()) {
      // Its own handlers replace a process's default end on a signal: rscode could no longer stop the extension host.
      const signals = ['SIGINT', 'SIGTERM'];
      const before = signals.map(s => process.listeners(s));
      await SandboxManager.initialize(config);
      signals.forEach((s, i) => process.listeners(s).filter(l => !before[i].includes(l)).forEach(l => process.removeListener(s, l)));
    } else await SandboxManager.updateConfig(config); // the copy's folder and the model's port are this run's
    const wrapped = await SandboxManager.wrapWithSandbox(LINUX && model ? withModel(command, model) : command, '/bin/bash', config);
    return new Promise((resolve, reject) => {
      const child = spawn('/bin/bash', ['-c', wrapped], { cwd, detached: true, stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, TMPDIR: work, ...env } });
      const stop = () => { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already gone */ } };
      if (signal.aborted) stop();
      signal.addEventListener('abort', stop, { once: true });
      process.once('exit', stop);
      let output = '';
      let rest = '';
      child.stdout.setEncoding('utf8').on('data', text => {
        if (!onLine) { output += text; return; }
        const lines = (rest + text).split('\n');
        rest = lines.pop();
        lines.forEach(onLine);
      });
      child.stderr.setEncoding('utf8').on('data', text => { output += text; });
      child.on('error', reject);
      child.on('close', code => { signal.removeEventListener('abort', stop); process.removeListener('exit', stop); resolve({ code: signal.aborted ? null : code, output }); });
    });
  }

  /** Looks for a fix: { passes, changes, seconds }. `url` is the model's; `report` gets what happens in a few words. */
  async fix({ project, file, id, label, language, message, url, model, signal, limit, report }) {
    const started = Date.now();
    // The real path: a sandbox rule on a symbolic link's name wouldn't apply.
    const real = fs.realpathSync(project);
    // A short path, as a small model takes seconds to write a long one; and always the same for a project, as another name
    // can lead the model to another answer.
    const work = path.join(fs.realpathSync('/tmp'), `devkit-fix-${createHash('sha256').update(real).digest('hex').slice(0, 6)}`);
    fs.rmSync(work, { recursive: true, force: true }); // left by a window that was killed
    fs.mkdirSync(work, { mode: 0o700 });
    try {
      report('copying the project');
      const root = await clone(real, work);
      const test = path.join(root, path.relative(real, fs.realpathSync(file)));
      const run = testCommand(root, test, label, language, id);
      const shown = output => output.replaceAll(`${run.cwd}/`, '').slice(-MAX_OUTPUT);
      if (!run) throw new Error(`no test runner found for ${path.basename(file)}`);
      const check = () => this.sandboxed(run.command, { cwd: run.cwd, work, signal: AbortSignal.any([signal, AbortSignal.timeout(limit)]) });
      report('running the test');
      const before = await check();
      if (signal.aborted) return undefined;
      if (before.code === 0) this.log(`${run.command}\n${before.output}`);
      if (before.code === 0) throw new Error('the test passes in a copy of the project: run it again');
      const agentDir = path.join(work, 'agent');
      fs.mkdirSync(agentDir);
      fs.writeFileSync(path.join(agentDir, 'models.json'), JSON.stringify({ providers: { local: { baseUrl: `${url}/v1`, api: 'openai-completions', apiKey: 'none',
        models: [{ id: model, contextWindow: 16384, maxTokens: 1500, samplingParams: SAMPLING }] } } }));
      const pathsFile = path.join(agentDir, 'paths.cjs');
      fs.writeFileSync(pathsFile, PATHS);
      const testFile = path.relative(run.cwd, test);
      const prompt = [
        `Fix this test failure in the code that the test uses. Do not change the ${fs.readFileSync(file, 'utf8').includes(INLINE_TESTS) ? 'tests' : `test file ${testFile}`}.`,
        `Run the test with this command, and repeat until it passes:\n${run.command}`,
        `Content of ${testFile}:\n${fs.readFileSync(test, 'utf8').slice(0, MAX_OUTPUT)}`,
        `Test: ${label}`, message && `Failure: ${message.slice(0, 1500)}`, `Output:\n${shown(before.output)}`].filter(Boolean).join('\n\n');
      const args = ['-p', '--mode', 'json', '--session-dir', path.join(agentDir, 'sessions'), '--offline', '-na', '-nc', '-ns', '-ne', '-e', pathsFile, '--no-mcp', '--model', `local/${model}`];
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(limit)]);
      const ask = text => this.sandboxed([Agent.binary(), ...args, text].map(quote).join(' '), {
        cwd: run.cwd, work, env: { PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: '1' }, signal: deadline, model: new URL(url).port,
        onLine: line => {
          let event;
          try { event = JSON.parse(line); } catch { return; }
          const step = describe(event);
          if (step) report(step);
        },
      });
      const result = (passes, found = []) => ({ passes, timedOut: deadline.aborted, changes: found, seconds: Math.round((Date.now() - started) / 1000) });
      for (let text = prompt; ;) {
        const pi = await ask(text);
        if (signal.aborted) return undefined;
        if (pi.code) throw new Error(`Pi stopped (${pi.code}): ${pi.output.slice(-500)}`);
        // The test decides, as the user wrote it: not what the agent says, nor how it left the test.
        const kept = keepTest(file, test);
        report('checking the fix');
        const after = await check();
        if (signal.aborted) return undefined;
        if (kept && after.code === 0) return result(true, changes(real, root));
        if (deadline.aborted) return result(false);
        // A small model may stop before it's done: the same conversation goes on, with the test's answer.
        if (args.at(-1) !== '-c') args.push('-c');
        text = `${kept ? 'The test still fails' : 'Put the tests back as they were, and fix the code instead'}. Edit the code, then run the test again.\n\n${shown(after.output)}`;
      }
    } finally {
      await fs.promises.rm(work, { recursive: true, force: true });
    }
  }
}

module.exports = { Agent, changes, clone, testCommand };
