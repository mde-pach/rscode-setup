// Scenarios run inside rscode in test mode. Each returns plain data; the Python tests hold the expectations.
const vscode = require('vscode');
const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const root = () => vscode.workspace.workspaceFolders[0].uri.fsPath;

async function open(file) {
  const doc = await vscode.workspace.openTextDocument(path.join(root(), file));
  return vscode.window.showTextDocument(doc, { preview: false });
}

async function until(fn, timeoutMs, stepMs = 100) {
  const end = Date.now() + timeoutMs;
  for (;;) { const v = await fn(); if (v || Date.now() > end) return v; await sleep(stepMs); }
}

/** Resolves once `check()` is truthy, looked at now and on each `event`; false after capMs. */
function on(event, check, capMs) {
  if (check()) return Promise.resolve(true);
  return new Promise(resolve => {
    const done = value => { sub.dispose(); clearTimeout(timer); resolve(value); };
    const sub = event(() => check() && done(true));
    const timer = setTimeout(() => done(false), capMs);
  });
}

/** Result snapshots without children: the tests themselves. */
const leaves = items => items.flatMap(i => (i.children.length ? leaves(i.children) : [i]));

/** Waits until rscode knows tests that satisfy `check`, and returns them. Collected from the observer's events: its
 *  `tests` property only holds the controllers' roots. */
async function knownTests(check, capMs = 8000) {
  const observer = vscode.tests.createTestObserver();
  const known = new Map();
  const sub = observer.onDidChangeTest(({ added, updated, removed }) => {
    // Removed first: an item built again comes as both, with the same id.
    for (const t of removed) known.delete(t.id);
    for (const t of [...added, ...updated]) known.set(t.id, t);
  });
  const ok = await on(observer.onDidChangeTest, () => check([...known.values()]), capMs);
  sub.dispose();
  observer.dispose();
  if (!ok) throw new Error(`tests not found; known: ${[...known.values()].map(t => t.label)}`);
  return check([...known.values()]);
}

/** Runs a Test Explorer command and returns the completed run it made. */
async function completedRun(command, capMs) {
  const known = new Set(vscode.tests.testResults.map(r => r.completedAt));
  const made = () => vscode.tests.testResults.find(r => r.completedAt && !known.has(r.completedAt));
  const done = on(vscode.tests.onDidChangeTestResults, made, capMs);
  await vscode.commands.executeCommand(command);
  if (!(await done)) throw new Error(`${command}: no run completed within ${capMs} ms`);
  return made();
}

/** A file's path in the folder, with / on every system. */
const inFolder = uri => path.relative(root(), uri.fsPath).split(path.sep).join('/');

/** Until a formatter answers for the file: one whose language server is still starting has none yet. */
const formatterReady = doc => until(async () => ((await vscode.commands.executeCommand('vscode.executeFormatDocumentProvider', doc.uri, { tabSize: 2, insertSpaces: true })) || []).length > 0, 15000);

/** Processes under the extension host, by command line. */
function children() {
  const list = process.platform === 'win32'
    ? `powershell -NoProfile -Command "Get-CimInstance Win32_Process | ForEach-Object { '{0} {1} {2}' -f $_.ProcessId, $_.ParentProcessId, $_.CommandLine }"`
    : 'ps -axo pid=,ppid=,command=';
  const rows = execSync(list, { maxBuffer: 2 ** 26 }).toString().split('\n').filter(Boolean)
    .map(l => l.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/)).filter(Boolean).map(m => ({ pid: m[1], ppid: m[2], cmd: m[3] }));
  const mine = new Set([String(process.pid)]);
  let grew = true;
  while (grew) { grew = false; for (const r of rows) if (mine.has(r.ppid) && !mine.has(r.pid)) { mine.add(r.pid); grew = true; } }
  return rows.filter(r => r.pid !== String(process.pid) && mine.has(r.pid)).map(r => r.cmd.slice(0, 200));
}

function diag(d) {
  return { source: d.source, code: String(d.code && d.code.value !== undefined ? d.code.value : d.code), message: d.message.slice(0, 120) };
}

/** Runs a test file, then `command` on its failed test's message, with what rscode's Test Results sends on a click
 *  (testing_results.rs `message_args`). `runCommands` makes it go through rscode, which turns it into the test and its
 *  message. Returns the test's states. */
async function clickFailure({ file, discovered, label, command }) {
  await open(file);
  await knownTests(tests => tests.some(t => t.label.endsWith(discovered)), 60000); // rust-analyzer on a busy machine
  const { results } = await completedRun('testing.runCurrentFile', 30000);
  const trail = (items, above) => items.flatMap(i => [[...above, i], ...trail(i.children, [...above, i])]);
  const chain = trail(results, []).find(c => !c.at(-1).children.length && c.at(-1).label.endsWith(label));
  const test = chain.at(-1);
  const [failure] = test.taskStates[0].messages;
  if (!failure) throw new Error(`${label} has no message: ${JSON.stringify(test.taskStates)}`);
  const { message } = failure;
  const position = { startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: 1 };
  const item = { extId: chain.map(i => i.id).join('\0'), label: test.label, uri: test.uri, range: position, tags: [], busy: false };
  const args = {
    $mid: 18,
    test: { item, expand: 0, controllerId: chain[0].id },
    message: { type: 0, message: typeof message === 'string' ? message : message.value },
  };
  console.log(`click ${command} ${JSON.stringify(chain.map(i => i.id))}`);
  await vscode.commands.executeCommand('runCommands', { commands: [{ command, args }] });
  return test.taskStates.map(s => s.state);
}

/** Answers devkit's messages and lists in the user's place: replaces functions of its own `vscode.window`. Returns the undo. */
function devkitUi(functions) {
  const { extensionPath } = vscode.extensions.getExtension('mde-pach.devkit');
  const { window } = require('module')._load('vscode', { filename: path.join(extensionPath, 'package.json') }, false);
  const before = Object.fromEntries(Object.keys(functions).map(k => [k, window[k]]));
  Object.assign(window, functions);
  return () => Object.assign(window, before);
}

/** Sets user settings, and returns the undo; also of those the scenario itself changes among them. */
async function configure(settings) {
  const config = () => vscode.workspace.getConfiguration();
  const before = Object.keys(settings).map(k => [k, config().inspect(k).globalValue]);
  const set = async pairs => { for (const [k, v] of pairs) await config().update(k, v ?? undefined, vscode.ConfigurationTarget.Global); };
  await set(Object.entries(settings));
  return () => set(before);
}

module.exports = {
  /** devkit's fix for the error on `line`: through the lightbulb's ✦ Fix action, or (idle) proposed by itself while the
   *  cursor rests on the line, then applied as Tab would. Returns the file's text after the fix and the time taken. */
  async fix({ file, line, mode, capMs = 60000 }) {
    const editor = await open(file);
    const doc = editor.document;
    await until(() => vscode.extensions.getExtension('mde-pach.devkit')?.isActive, 20000);
    const error = () => vscode.languages.getDiagnostics(doc.uri).find(d => d.severity === vscode.DiagnosticSeverity.Error && d.range.start.line === line);
    if (!error()) {
      await new Promise(resolve => {
        const sub = vscode.languages.onDidChangeDiagnostics(() => error() && (sub.dispose(), resolve()));
        setTimeout(() => (sub.dispose(), resolve()), capMs);
      });
    }
    const d = error();
    if (!d) return { error: 'no error diagnostic on the line', diagnostics: vscode.languages.getDiagnostics(doc.uri).map(diag) };
    const before = doc.version;
    const started = Date.now();
    const changed = new Promise(resolve => {
      const sub = vscode.workspace.onDidChangeTextDocument(e => e.document === doc && e.contentChanges.length && (sub.dispose(), resolve(true)));
      setTimeout(() => (sub.dispose(), resolve(false)), capMs);
    });
    let title = null;
    if (mode === 'lightbulb') {
      const actions = await vscode.commands.executeCommand('vscode.executeCodeActionProvider', doc.uri, doc.validateRange(d.range));
      const action = (actions || []).find(a => a.title.startsWith('✦ Fix'));
      if (!action) return { error: 'no ✦ Fix action', titles: (actions || []).map(a => a.title) };
      title = action.title;
      await vscode.commands.executeCommand(action.command.command, ...action.command.arguments);
    } else {
      // The proposal needs the model running: start it as a user would, with a completion (cancelled at once).
      if (!(await vscode.commands.executeCommand('devkit._state')).serverRunning) {
        editor.selection = new vscode.Selection(0, doc.lineAt(0).text.length, 0, doc.lineAt(0).text.length);
        vscode.commands.executeCommand('devkit.complete');
        await until(async () => (await vscode.commands.executeCommand('devkit._state')).serverRunning, 5000, 20);
        await vscode.commands.executeCommand('devkit.cancel');
      }
      editor.selection = new vscode.Selection(line, 0, line, 0);
      const shown = await until(async () => (await vscode.commands.executeCommand('devkit._fixState')).shown, capMs, 100);
      if (!shown) return { error: 'no fix proposed' };
      await vscode.commands.executeCommand('devkit.applyFix');
    }
    const edited = await changed;
    await doc.save();
    return { title, edited, ms: Date.now() - started, text: doc.getText(), versionMoved: doc.version !== before };
  },

  /** A breakpoint at `line` of `file`, then a debug session started with no launch.json: `command` (+ `args`, where
   *  "$uri" is the file), the code lens titled `lens` (rust-analyzer's Debug), or a debug `config`. Signal: the adapter's `stopped`
   *  event; returns its reason and the line the top frame stopped at. */
  async debug({ file, line, discovered, command, args = [], lens, config, noFolder = false, capMs = 60000 }) {
    const editor = await open(file);
    const uri = editor.document.uri;
    if (discovered) await knownTests(tests => tests.some(t => t.label === discovered), 60000);
    vscode.debug.addBreakpoints([new vscode.SourceBreakpoint(new vscode.Location(uri, new vscode.Position(line - 1, 0)))]);
    const refused = []; // what the adapter failed, with its reason
    const stopped = new Promise(resolve => {
      const reg = vscode.debug.registerDebugAdapterTrackerFactory('*', {
        createDebugAdapterTracker: session => ({
          onDidSendMessage: m => {
            if (m.type === 'response' && !m.success) refused.push(`${m.command}: ${m.message} ${JSON.stringify(m.body ?? null)}`);
            if (m.type === 'event' && m.event === 'stopped') { reg.dispose(); resolve({ session, reason: m.body.reason, threadId: m.body.threadId }); }
          },
        }),
      });
    });
    let started;
    const asked = Date.now();
    if (lens) {
      const lenses = await until(async () => {
        const all = await vscode.commands.executeCommand('vscode.executeCodeLensProvider', uri, 100);
        return (all || []).find(l => l.command && l.command.title.includes(lens));
      }, 60000, 250);
      if (!lenses) return { started: false, error: `no code lens "${lens}"` };
      started = vscode.commands.executeCommand(lenses.command.command, ...(lenses.command.arguments || []));
    } else if (config) {
      // As rust-analyzer's Debug lens does with `noFolder`: no workspace folder given.
      started = vscode.debug.startDebugging(noFolder ? undefined : vscode.workspace.workspaceFolders[0], config);
    } else {
      started = vscode.commands.executeCommand(command, ...args.map(a => (a === '$uri' ? uri : a)));
    }
    started.then(() => {}, () => {});
    const hit = await Promise.race([stopped, sleep(capMs).then(() => null)]);
    if (!hit) return { started: true, stopped: false, refused };
    const ms = Date.now() - asked;
    let frameLine = null;
    try {
      const trace = await hit.session.customRequest('stackTrace', { threadId: hit.threadId, startFrame: 0, levels: 1 });
      frameLine = trace.stackFrames[0] && trace.stackFrames[0].line;
    } catch (err) { frameLine = String(err); }
    await vscode.debug.stopDebugging();
    return { started: true, stopped: true, ms, reason: hit.reason, type: hit.session.type, line: frameLine };
  },

  /** Coverage Gutters drawing a report written while the file is open: `moves` put the report in place (as a test run
   *  writing it would), then its log's renderer line for the file is the signal. */
  async coverage({ file, moves, logsRoot, capMs = 30000 }) {
    await open(file);
    const since = Date.now();
    for (const [from, to] of moves) {
      fs.mkdirSync(path.dirname(path.join(root(), to)), { recursive: true });
      fs.renameSync(path.join(root(), from), path.join(root(), to));
    }
    const target = fs.realpathSync(path.join(root(), file));
    // The report's own path for the file: absolute (pytest-cov, cargo-llvm-cov) or relative to the folder (vitest).
    const line = `[renderer][section file path]: `;
    const logs = () => {
      const found = [];
      for (const session of fs.readdirSync(logsRoot)) {
        const exthost = path.join(logsRoot, session, 'window1', 'exthost');
        if (!fs.existsSync(exthost)) continue;
        for (const dir of fs.readdirSync(exthost).filter(d => d.startsWith('output_logging_'))) {
          for (const f of fs.readdirSync(path.join(exthost, dir))) if (f.includes('coverage-gutters')) found.push(path.join(exthost, dir, f));
        }
      }
      return found;
    };
    // Windows: a tool writes the drive in its own case, and either slash.
    const same = text => (process.platform === 'win32' ? text.trimEnd().toLowerCase().replaceAll('\\', '/') : text);
    const wanted = [target, path.join(root(), file), `${line}${file}`].map(same);
    const rendered = () => logs().some(f => fs.readFileSync(f, 'utf8').split('\n').some(l => l.includes(line) && wanted.some(t => same(l).endsWith(t))));
    // Polled: fs.watch on the logs tree missed changes, and the test then only passed at its time limit.
    const ok = await until(rendered, capMs, 50);
    return { rendered: ok, ms: Date.now() - since };
  },

  /** The variables the Python extension gives runs, debug sessions and tools for this folder (its .env handling). */
  async pythonEnvVars({ names }) {
    const python = vscode.extensions.getExtension('ms-python.python');
    const api = python.isActive ? python.exports : await python.activate();
    const vars = api.environments.getEnvironmentVariables(vscode.workspace.workspaceFolders[0].uri);
    return Object.fromEntries(names.map(n => [n, vars[n] ?? null]));
  },

  /** What Run Task lists: each task's provider type and name (providers activate on onCommand:workbench.action.tasks.runTask,
   *  so that command fires first). `run`: task names to execute, each one's exit code waited on. */
  async tasks({ run = [] }) {
    await vscode.commands.executeCommand('workbench.action.tasks.runTask').then(() => {}, () => {});
    await vscode.commands.executeCommand('workbench.action.closeQuickOpen').then(() => {}, () => {});
    const tasks = await vscode.tasks.fetchTasks();
    const exits = {};
    for (const name of run) {
      const task = tasks.find(t => `${t.definition.type}: ${t.name}` === name);
      if (!task) { exits[name] = 'missing'; continue; }
      const ended = new Promise(resolve => {
        const sub = vscode.tasks.onDidEndTaskProcess(e => e.execution.task.name === task.name && (sub.dispose(), resolve(e.exitCode)));
      });
      await vscode.tasks.executeTask(task);
      exits[name] = await ended;
    }
    return { tasks: tasks.map(t => `${t.definition.type}: ${t.name}`), exits };
  },

  /** Start-up timings (epoch ms, compared with the test's launch time): the probe running (window and extension host
   *  up), the file shown, and the first diagnostic of each wanted source on it. */
  async startup({ file, sources, capMs = 60000 }) {
    const ready = Date.now();
    const editor = await open(file);
    const shown = Date.now();
    const first = {};
    const check = () => {
      for (const d of vscode.languages.getDiagnostics(editor.document.uri)) if (sources.includes(d.source) && !first[d.source]) first[d.source] = Date.now();
      return sources.every(s => first[s]);
    };
    if (!check()) {
      await new Promise(resolve => {
        const sub = vscode.languages.onDidChangeDiagnostics(() => check() && (sub.dispose(), resolve()));
        setTimeout(() => (sub.dispose(), resolve()), capMs);
      });
    }
    return { ready, shown, first };
  },

  /** The format and lint switches of `file`'s language: a linter off hides its problems, format off leaves the file as
   *  saved; both are written to the project's .vscode/settings.json, and the status bar says what's off. */
  async toggles({ file, linter, source }) {
    const early = vscode.extensions.getExtension('a-devkit.early').exports.toggles;
    const set = (what, on) => vscode.commands.executeCommand('a-devkit.early.setToggle', what, on);
    const editor = await open(file);
    const { document } = editor;
    const fromLinter = () => vscode.languages.getDiagnostics(document.uri).filter(d => d.source === source);
    const settingsFile = path.join(root(), '.vscode', 'settings.json');
    const saved = () => { try { return JSON.parse(fs.readFileSync(settingsFile, 'utf8')); } catch { return null; } };
    await until(() => fromLinter().length && early.state()?.tools.includes(linter), 30000, 50);
    const before = early.state();

    await set(linter, false);
    const hidden = await until(() => !fromLinter().length, 20000, 20);
    await until(() => early.state()?.off.includes(linter) && early.state().shown, 20000, 20);
    const lintOff = { state: early.state(), saved: saved() };

    await set('format', false);
    await until(() => !early.state()?.format, 20000, 20);
    await editor.edit(e => e.insert(new vscode.Position(document.lineCount, 0), '\n'));
    let changedAfter = false;
    const watch = vscode.workspace.onDidChangeTextDocument(e => { if (e.document === document && e.contentChanges.length) changedAfter = true; });
    await document.save();
    // devkit's save-time fixers start right after a save: with format off, nothing may change in that time.
    await sleep(1500);
    watch.dispose();
    const formatOff = { text: document.getText(), changedAfter: Boolean(changedAfter), saved: saved() };

    // A linter may report for the first time only now: it is switched off with the others.
    await until(async () => {
      const { tools, off, indicator } = early.state();
      for (const tool of tools) if (!off.includes(tool)) await set(tool, false);
      return indicator === '$(circle-slash) all off';
    }, 20000, 100);
    const allOff = early.state();

    for (const tool of early.state().tools) await set(tool, true);
    await set('format', true);
    const back = await until(() => fromLinter().length, 20000, 50);
    await until(() => early.state()?.format && !early.state().shown, 20000, 20);
    await editor.edit(e => e.insert(new vscode.Position(document.lineCount, 0), '\n'));
    const formatted = on(vscode.workspace.onDidChangeTextDocument, () => document.getText() === 'x = 1\n' && !document.isDirty, 15000);
    await document.save();
    await formatted;
    const formatOn = { text: document.getText(), saved: saved() };
    const after = early.state();
    await vscode.window.tabGroups.close(vscode.window.tabGroups.all.flatMap(g => g.tabs));
    return { before: { tools: before.tools, off: before.off, format: before.format, shown: before.shown }, hidden: Boolean(hidden), lintOff, formatOff, allOff, back: Boolean(back), formatOn, after };
  },

  /** Status bar items corrected by the early extension: Claude Code's stays hidden; actionlint, started with `file` in
   *  front, hides its item there, and shows it on the workflow file `workflow` (written once it has started). */
  async statusItems({ file, workflow, markdown }) {
    const load = id => require('module')._load('vscode', { filename: path.join(vscode.extensions.getExtension(id).extensionPath, 'package.json') }, false);
    const claudeItem = load('anthropic.claude-code').window.createStatusBarItem(vscode.StatusBarAlignment.Right);
    claudeItem.text = 'probe';
    claudeItem.show();
    const claudeShown = Boolean(claudeItem._visible);
    claudeItem.dispose();

    const extension = vscode.extensions.getExtension('jimeh.actionlint');
    if (extension.isActive) throw new Error('actionlint started before the scenario: it must start with the Python file in front');
    const { window } = load('jimeh.actionlint');
    const create = window.createStatusBarItem;
    const items = [];
    window.createStatusBarItem = (...args) => { const item = create.apply(window, args); items.push(item); return item; };
    await open(file);
    await extension.activate();
    window.createStatusBarItem = create;
    const onFile = await until(() => items.length && !items[0]._visible, 5000, 20);
    fs.mkdirSync(path.dirname(path.join(vscode.workspace.workspaceFolders[0].uri.fsPath, workflow)), { recursive: true });
    fs.writeFileSync(path.join(vscode.workspace.workspaceFolders[0].uri.fsPath, workflow), 'on: push\njobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo\n');
    await open(workflow);
    const onWorkflow = await until(() => items[0]?._visible, 5000, 20);

    // rumdl: started by a Markdown file, its item then shows on that file only.
    const rumdl = vscode.extensions.getExtension('rvben.rumdl');
    if (rumdl.isActive) throw new Error('rumdl started before the scenario');
    const md = load('rvben.rumdl').window;
    const mdCreate = md.createStatusBarItem;
    const mdItems = [];
    md.createStatusBarItem = (...args) => { const item = mdCreate.apply(md, args); mdItems.push(item); return item; };
    await open(markdown);
    await rumdl.activate();
    md.createStatusBarItem = mdCreate;
    const rumdlItem = () => mdItems.find(i => /rumdl/.test(i.text));
    const rumdlOnMarkdown = await until(() => rumdlItem()?._visible, 15000, 20);
    await open(file);
    const rumdlOffElsewhere = await until(() => rumdlItem() && !rumdlItem()._visible, 5000, 20);
    await open(markdown);
    const rumdlBack = await until(() => rumdlItem()?._visible, 5000, 20);
    return { claudeShown, items: items.length, hiddenOnFile: Boolean(onFile), shownOnWorkflow: Boolean(onWorkflow),
      rumdl: [Boolean(rumdlOnMarkdown), Boolean(rumdlOffElsewhere), Boolean(rumdlBack)] };
  },

  /** This window's usage counts what it starts and its terminals, not other programs. `hold` holds `mb` MB, and prints a
   *  line once it does. */
  async resources({ hold, mb }) {
    const usage = vscode.extensions.getExtension('a-devkit.early').exports.resources;
    const { spawn, execFileSync } = require('child_process');
    // The second sample from now: the first may have started before the change.
    const next = async () => { const first = usage.last()?.sample ?? 0; await until(() => usage.last()?.sample > first + 1, 30000, 20); return usage.last(); };
    const child = spawn(hold[0], [...hold.slice(1), String(mb)]); // as a language server would be
    await new Promise(resolve => child.stdout.once('data', resolve));
    const terminal = vscode.window.createTerminal({ name: 'hold', shellPath: hold[0], shellArgs: [...hold.slice(1), String(mb)] });
    const terminalPid = await terminal.processId;
    // Started here but detached: its parent is the system, like any program outside rscode.
    const quote = a => `'${a}'`;
    const start = process.platform === 'win32'
      ? ['powershell.exe', ['-NoProfile', '-Command', `([wmiclass]'Win32_Process').Create('"${hold[0]}" "${hold[1]}" ${mb}').ProcessId`]]
      : ['/bin/sh', ['-c', `${[...hold, mb].map(quote).join(' ')} > /dev/null 2>&1 < /dev/null & echo $!`]];
    const outside = Number(execFileSync(...start, { encoding: 'utf8' }));
    const sample = await next();
    const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
    const counted = { child: sample.pids.includes(child.pid), terminal: sample.pids.includes(terminalPid), outside: sample.pids.includes(outside) };
    const running = { child: alive(child.pid), terminal: alive(terminalPid), outside: alive(outside) };
    process.kill(outside);
    child.kill();
    terminal.dispose();
    return { counted, running, text: sample.text, extensionHost: sample.pids.includes(process.pid) };
  },

  /** Every user-level key: registered (has a default), and its effective value comes from the user layer. */
  async settings({ keys, languageKeys }) {
    // Extensions register their configuration while the window starts.
    const registered = () => keys.every(key => vscode.workspace.getConfiguration().inspect(key)?.defaultValue !== undefined);
    await until(registered, 3000);
    const config = vscode.workspace.getConfiguration();
    const out = { keys: {}, languages: {} };
    for (const key of keys) {
      const i = config.inspect(key);
      out.keys[key] = { registered: !!i && i.defaultValue !== undefined, user: i && i.globalValue, effective: config.get(key) };
    }
    for (const [lang, inner] of Object.entries(languageKeys)) {
      const scoped = vscode.workspace.getConfiguration(undefined, { languageId: lang });
      out.languages[lang] = {};
      for (const key of inner) {
        const i = scoped.inspect(key);
        out.languages[lang][key] = { registered: !!i && i.defaultValue !== undefined, value: scoped.get(key) };
      }
    }
    out.extensions = vscode.extensions.all.filter(e => !e.packageJSON.isBuiltin).map(e => e.id.toLowerCase());
    return out;
  },

  /** Open files and wait for each `expected` [source, code] to be reported on one of them. `save`: save once the first
   *  diagnostics are in (rustc/clippy run on save). */
  async diagnostics({ files, expected, save = false, capMs = 30000 }) {
    const docs = [];
    for (const f of files) docs.push((await open(f)).document);
    const all = () => docs.flatMap(d => vscode.languages.getDiagnostics(d.uri)).map(diag);
    const changed = vscode.languages.onDidChangeDiagnostics;
    if (save) {
      await on(changed, () => all().length, capMs);
      for (const d of docs) await d.save();
    }
    const missing = () => expected.filter(([source, code]) => !all().some(d => d.source === source && d.code === code));
    await on(changed, () => !missing().length, capMs);
    if (missing().length) throw new Error(`never reported: ${JSON.stringify(missing())}, got ${JSON.stringify(all())}`);
    const out = { diagnostics: {}, processes: children(),
      active: vscode.extensions.all.filter(e => e.isActive && !e.packageJSON.isBuiltin).map(e => e.id.toLowerCase()) };
    for (const d of docs) out.diagnostics[inFolder(d.uri)] = vscode.languages.getDiagnostics(d.uri).map(diag);
    return out;
  },

  /** Run the editor's Format Document (which honours editor.defaultFormatter) on each file. */
  async format({ files, formatTimeoutMs = 1000 }) {
    const out = {};
    for (const f of files) {
      const editor = await open(f);
      const before = editor.document.getText();
      let after = before;
      let timedOut = false;
      // Repeated until the text changes: a language server still starting has no formatter yet. If another extension
      // already formats the language, the command then opens the "choose a formatter" picker (VS Code does too).
      for (const end = Date.now() + 15000; after === before && Date.now() < end;) {
        // A formatter that never answers must fail this file, not hang the run.
        const done = await Promise.race([
          vscode.commands.executeCommand('editor.action.formatDocument').then(() => true),
          sleep(formatTimeoutMs).then(() => false),
        ]);
        timedOut = !done;
        if (timedOut) await vscode.commands.executeCommand('workbench.action.closeQuickOpen');
        after = await until(() => editor.document.getText() !== before && editor.document.getText(), 250, 10) || before;
      }
      const formatter = vscode.workspace.getConfiguration('editor', { languageId: editor.document.languageId }).get('defaultFormatter');
      out[f] = { language: editor.document.languageId, formatter, changed: after !== before, timedOut, after };
      await vscode.commands.executeCommand('workbench.action.files.revert');
    }
    return out;
  },

  /** Format on save, as a user gets it: add a final blank line (an edit), save, read the document back. Again until
   *  the save formats: the configured formatter may still be starting. */
  async formatOnSave({ files, timeoutMs = 20000 }) {
    const out = {};
    for (const f of files) {
      const editor = await open(f);
      const before = editor.document.getText();
      let saved;
      let after = before;
      for (const end = Date.now() + timeoutMs; after.trimEnd() === before.trimEnd() && Date.now() < end;) {
        await editor.edit((e) => e.insert(editor.document.positionAt(editor.document.getText().length), '\n'));
        saved = await Promise.race([editor.document.save(), sleep(timeoutMs).then(() => 'timeout')]);
        after = await until(() => editor.document.getText().trimEnd() !== before.trimEnd() && editor.document.getText(), 250, 10) || before;
      }
      out[f] = { saved, changed: after !== before, dirty: editor.document.isDirty, after };
      await vscode.commands.executeCommand('workbench.action.files.revert');
    }
    return out;
  },

  /** Which Python environment the editor uses for `file`, as the Python extension reports it, plus diagnostics. */
  async pythonEnv({ file, capMs = 30000, created = false }) {
    const editor = await open(file);
    const started = Date.now();
    const python = vscode.extensions.getExtension('ms-python.python');
    const api = python.isActive ? python.exports : await python.activate();
    await api.environments.refreshEnvironments();
    const discoveryMs = Date.now() - started;
    if (created) {
      // devkit creates and selects the environment: wait for the selection to change to an environment.
      const isEnv = async () => (await api.environments.resolveEnvironment(api.environments.getActiveEnvironmentPath(editor.document.uri)))?.environment;
      if (!(await isEnv())) {
        let changed = false;
        const sub = api.environments.onDidChangeActiveEnvironmentPath(() => { changed = true; });
        await until(async () => changed && await isEnv(), capMs, 50);
        sub.dispose();
      }
    }
    const active = api.environments.getActiveEnvironmentPath(editor.document.uri);
    const env = active && await api.environments.resolveEnvironment(active);
    const resolved = env ? { executable: env.executable?.uri?.fsPath, version: env.version && `${env.version.major}.${env.version.minor}`, tools: env.tools, name: env.environment?.name, folder: env.environment?.folderUri?.fsPath } : null;
    // ty's diagnostics for the file: it always has one (a deliberate invalid-assignment), so their arrival is the signal.
    const ty = () => vscode.languages.getDiagnostics(editor.document.uri).filter(d => d.source === 'ty');
    await until(() => ty().some(d => String(d.code?.value ?? d.code) === 'invalid-assignment'), capMs, 50);
    const diagnostics = ty().map(d => ({ code: String(d.code?.value ?? d.code), message: d.message }));
    return { discoveryMs, active: active?.path, resolved, diagnostics };
  },

  /** Run the active file's tests from the Test Explorer (its Run Current File), once all `count` are discovered, and report
   *  each one's final state. */
  async tests({ file, count, discovered, capMs = 30000 }) {
    const { document } = await open(file);
    const mine = t => t.uri?.toString() === document.uri.toString() && t.range;
    // `discovered`: vitest lists a file's tests only once it runs, so the file itself is what to wait for.
    await knownTests(tests => (discovered ? tests.some(t => t.label === discovered) : tests.filter(mine).length >= count), 60000);
    // TestResultState: 1 queued, 2 running, 3 passed, 4 failed, 5 skipped, 6 errored.
    const names = { 1: 'queued', 2: 'running', 3: 'passed', 4: 'failed', 5: 'skipped', 6: 'errored' };
    const result = await completedRun('testing.runCurrentFile', capMs);
    return { states: Object.fromEntries(leaves(result.results).map(t => [t.label, names[t.taskStates?.at(-1)?.state] ?? 'unknown'])) };
  },

  /** Runs a test file, then its failed test `label`'s "Fix with Local Model", and answers its question with `answer`. */
  async fixTest({ file, discovered, label, answer = 'Apply', stopAt, settings = {}, capMs = 60000 }) {
    const asked = [];
    const texts = () => Object.fromEntries(fs.globSync('**/*.{py,ts,rs}', { cwd: root(), exclude: f => /node_modules|target|venv/.test(f) }).map(f => [f, fs.readFileSync(path.join(root(), f), 'utf8')]));
    const before = texts();
    const restore = devkitUi({
      showInformationMessage: async (message, ...buttons) => {
        const written = JSON.stringify(texts()) !== JSON.stringify(before);
        asked.push({ message, buttons, written, tabs: vscode.window.tabGroups.all.flatMap(g => g.tabs).map(t => t.label) });
        return buttons.find(b => b === answer);
      },
      withProgress: (options, task) => {
        const source = new vscode.CancellationTokenSource();
        return task({ report: ({ message }) => { if (message.startsWith(stopAt)) source.cancel(); } }, source.token);
      },
    });
    const undo = await configure(settings);
    try {
      const states = await clickFailure({ file, discovered, label, command: 'devkit.fixTestFailure' });
      const last = await until(async () => { const l = await vscode.commands.executeCommand('devkit._testFix'); return l?.done && l; }, capMs, 50);
      const after = texts();
      const changed = Object.keys(after).filter(f => after[f] !== before[f]).map(f => ({ file: f, lines: after[f].split('\n').filter((l, n) => l !== before[f]?.split('\n')[n]).map(l => l.trim()) }));
      return { states, last, asked, changed };
    } finally {
      restore();
      await undo();
      await vscode.commands.executeCommand('devkit.stopModel');
    }
  },

  /** The models' card and its commands, on a stand-in for Hugging Face and an empty cache of its own. */
  async modelCard({ hub, home, settings }) {
    const look = () => vscode.commands.executeCommand('devkit._models');
    const env = { HF_ENDPOINT: process.env.HF_ENDPOINT, HF_HOME: process.env.HF_HOME };
    const web = require('http').createServer((request, response) => {
      const body = Object.entries(hub).find(([route]) => request.url.startsWith(route))?.[1];
      response.writeHead(body ? 200 : 404).end(JSON.stringify(body ?? {}));
    });
    await new Promise(r => web.listen(0, '127.0.0.1', r));
    Object.assign(process.env, { HF_ENDPOINT: `http://127.0.0.1:${web.address().port}`, HF_HOME: home });
    const lists = [];
    const said = [];
    let want;
    const choose = items => { lists.push(items.map(i => i.label)); return items.find(i => i.label.includes(want)); };
    const restore = devkitUi({
      showQuickPick: async items => choose(await items),
      showInformationMessage: async message => void said.push(message),
      showWarningMessage: async (message, options, ...buttons) => { said.push(message); return buttons[0]; },
      createQuickPick: () => {
        let accept;
        let hide;
        const pick = { items: [], selectedItems: [], onDidChangeValue() {}, onDidAccept(f) { accept = f; }, onDidHide(f) { hide = f; }, dispose() {}, hide() { hide(); }, show() {} };
        return Object.defineProperty(pick, 'items', { set(items) { pick.selectedItems = [choose(items)].filter(Boolean); accept(); } });
      },
    });
    const undo = await configure(settings);
    try {
      const out = { off: await look() };
      await vscode.commands.executeCommand('devkit.startModel', 'instruct');
      out.on = await look();
      await vscode.commands.executeCommand('devkit.stopModel');
      out.stopped = await look();
      want = 'Claude';
      await vscode.commands.executeCommand('devkit.chooseModel', 'fixTest');
      out.chosen = await look();
      want = 'Tiny';
      const labels = { showQuickPick: async items => { want = 'Q4'; return choose(await items); } };
      const back = devkitUi(labels);
      await vscode.commands.executeCommand('devkit.addModel');
      back();
      out.added = await look();
      out.addedSetting = vscode.workspace.getConfiguration('devkit').inspect('models').globalValue;
      want = 'Tiny';
      await vscode.commands.executeCommand('devkit.deleteModel');
      out.deleted = await look();
      out.left = fs.readdirSync(path.join(home, 'hub'));
      return { ...out, lists, said };
    } finally {
      restore();
      await undo();
      await vscode.commands.executeCommand('devkit.stopModel');
      for (const [k, v] of Object.entries(env)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
      web.close();
    }
  },

  /** Runs a test file, then its failed test's "Fix with Claude Code": whether Claude's panel opens with it. The text waits
   *  in its message box: nothing is sent to Claude. */
  async claudeFix({ file, discovered, label, command, settings }) {
    const claude = () => vscode.window.tabGroups.all.flatMap(g => g.tabs).filter(t => /claude/i.test(t.input?.viewType));
    const before = claude().length;
    const undo = await configure(settings);
    const states = await clickFailure({ file, discovered, label, command });
    const opened = await on(vscode.window.tabGroups.onDidChangeTabs, () => claude().length > before, 20000);
    await undo();
    await vscode.window.tabGroups.close(claude());
    return { states, opened: Boolean(opened) };
  },

  /** The Test Explorer in a project whose environment has no pytest, then once `install` put it there (a command). */
  async pytestAppears({ file, label, install, graceMs = 1000 }) {
    await open(file);
    const python = vscode.extensions.getExtension('ms-python.python');
    await python.activate();
    const { environments } = python.exports;
    const selected = () => environments.getActiveEnvironmentPath(vscode.workspace.workspaceFolders[0].uri).path;
    await on(environments.onDidChangeActiveEnvironmentPath, () => path.isAbsolute(selected()), 20000);
    const executable = selected();
    await sleep(graceMs); // nothing signals a search for tests that never starts
    const observer = vscode.tests.createTestObserver();
    const before = observer.tests.flatMap(t => [t, ...t.children]).map(t => t.label);
    execSync(install, { cwd: root(), stdio: 'pipe' });
    const [found] = await knownTests(tests => tests.filter(t => t.label === label).length && tests.filter(t => t.label === label), 20000);
    observer.dispose();
    return { executable, before, found: found.label };
  },

  /** Whether rscode lists the test `label` once pytest's discovery is over, which the Python extension logs when pytest
   *  has exited. Nothing signals a test that never comes, so it has `graceMs` from there. */
  async pytestListed({ label, logsRoot, capMs = 20000, graceMs = 1000 }) {
    const started = Date.now() - process.uptime() * 1000; // the log also holds the window's earlier projects
    const lines = () => fs.globSync(path.join(logsRoot, '*/window1/exthost/ms-python.python/Python.log')).flatMap(f => fs.readFileSync(f, 'utf8').split('\n'));
    const over = await until(() => lines().some(l => l.includes('Pytest discovery completed') && new Date(l.slice(0, 23)) >= started), capMs, 50);
    const listed = await knownTests(tests => tests.some(t => t.label === label), graceMs).then(() => true, () => false);
    return { over, listed };
  },

  /** Run All and Debug All, once the item `discovered` is listed, with a controller of the probe's own next to theirs: which
   *  tests each run held. The probe's test in it proves the command did run; its profiles are tagged with `tagged`, as
   *  the Python extension and vitest tag theirs. */
  async testsAll({ discovered, tagged = false, capMs = 5000 }) {
    if (discovered) await knownTests(tests => tests.some(t => t.label === discovered));
    const { Run, Debug } = vscode.TestRunProfileKind;
    const add = (id, tag) => {
      const controller = vscode.tests.createTestController(`probe-${id}`, `probe-${id}`);
      const item = controller.createTestItem(id, id);
      if (tag) item.tags = [tag];
      controller.items.add(item);
      for (const kind of [Run, Debug]) {
        controller.createRunProfile(`${id} ${kind}`, kind, request => {
          const run = controller.createTestRun(request);
          run.passed(item);
          run.end();
        }, true, tag);
      }
      return controller;
    };
    const own = ['untagged', ...(tagged ? ['tagged'] : [])];
    const controllers = own.map(id => add(id, id === 'tagged' ? new vscode.TestTag('probe') : undefined));
    // The host sends new tests in batches: running before rscode has them runs nothing.
    await knownTests(tests => own.every(id => tests.some(t => t.label === id)));
    // Nor does it know their profiles at the same time: a run that ran nothing is asked for again.
    const ran = async command => {
      const labels = async () => leaves((await completedRun(command, capMs)).results).map(t => t.label);
      let last = [];
      await until(async () => { last = await labels(); return last.length; }, capMs);
      return last;
    };
    const out = { run: await ran('testing.runAll'), debug: await ran('testing.debugAll') };
    for (const c of controllers) c.dispose();
    return out;
  },

  /** Edit and save a file the way a user does (explicit save), then return its text: shows what the save actions did.
   *  Waits on save events: `saves` of them (devkit's save actions save a second time). With `rscodeActions`, the folder's
   *  settings hand the save actions back to rscode's own editor.codeActionsOnSave. */
  async saveActions({ file, saves = 1, rscodeActions, commands, readyMs = 20000, capMs = 10000 }) {
    const editor = await open(file);
    if (commands) await vscode.workspace.getConfiguration(undefined, editor.document).update('devkit.commandsOnSave', commands, vscode.ConfigurationTarget.Workspace, true);
    if (rscodeActions) {
      const config = vscode.workspace.getConfiguration(undefined, editor.document);
      await config.update('editor.codeActionsOnSave', rscodeActions, vscode.ConfigurationTarget.Workspace, true);
      await config.update('devkit.commandsOnSave', [], vscode.ConfigurationTarget.Workspace, true);
    }
    // Readiness: the file's diagnostics arrived, so its language servers are up, and devkit is active.
    await until(() => vscode.languages.getDiagnostics(editor.document.uri).length, readyMs, 50);
    await until(() => vscode.extensions.getExtension('mde-pach.devkit')?.isActive, readyMs, 50);
    await editor.edit(b => b.insert(new vscode.Position(editor.document.lineCount, 0), '\n'));
    let count = 0;
    const sub = vscode.workspace.onDidSaveTextDocument(d => { if (d === editor.document) count++; });
    await vscode.commands.executeCommand('workbench.action.files.save');
    await until(() => count >= saves, capMs, 20);
    sub.dispose();
    return { saves: count, dirty: editor.document.isDirty, text: editor.document.getText() };
  },

  /** The files the Explorer lists at the folder's root, before and after its button: opened one by one from the tree, as
   *  nothing reports its rows. */
  async explorerFiles({ rows }) {
    const run = command => vscode.commands.executeCommand(command);
    const listed = async () => {
      await run('workbench.files.action.focusFilesExplorer');
      await run('list.focusFirst');
      const seen = [];
      for (let i = 0; i < rows; i++) {
        const before = vscode.window.activeTextEditor;
        await run('filesExplorer.openFilePreserveFocus');
        await until(() => vscode.window.activeTextEditor !== before, 300, 10); // a folder's row opens nothing
        const file = vscode.window.activeTextEditor && path.basename(vscode.window.activeTextEditor.document.fileName);
        if (file && !seen.includes(file)) seen.push(file);
        await run('list.focusDown');
      }
      await run('workbench.action.closeAllEditors');
      return seen;
    };
    const hidden = await listed();
    await run('devkit.showIgnoredFiles');
    const shown = await listed();
    await run('devkit.hideIgnoredFiles');
    return { hidden, shown, again: await listed() };
  },

  /** Files each glob finds, as devkit's per-folder enabling searches them. */
  async findFiles({ globs }) {
    const out = {};
    for (const glob of globs) out[glob] = (await vscode.workspace.findFiles(glob, '**/node_modules/**', 5)).map(u => inFolder(u));
    return out;
  },

  /** Show an error notification, for the tests that check notifications are detected. */
  async notify({ message = 'probe: error notification' }) {
    vscode.window.showErrorMessage(message);
    const sent = () => { try { return fs.readFileSync(process.env.RSCODE_TEST_NOTIFICATIONS, 'utf8').includes(message); } catch { return false; } };
    return { sent: await until(sent, 5000, 10) };
  },

  /** Rests the cursor on the first error of the file until devkit has considered proposing a fix for it. */
  async restOnError({ file, capMs = 15000 }) {
    const editor = await open(file);
    const { uri } = editor.document;
    const error = () => vscode.languages.getDiagnostics(uri).find(d => d.severity === vscode.DiagnosticSeverity.Error);
    if (!(await on(vscode.languages.onDidChangeDiagnostics, error, capMs))) throw new Error('no error reported');
    const { line } = error().range.start;
    editor.selection = new vscode.Selection(line, 0, line, 0);
    const state = () => vscode.commands.executeCommand('devkit._fixState');
    const considered = await until(async () => { const s = await state(); return s.shown || (s.skipped?.uri === uri.toString() && 'skipped'); }, capMs, 50);
    return { considered, serverRunning: (await vscode.commands.executeCommand('devkit._state')).serverRunning };
  },

  /** Put the cursor at the end of `line`, run devkit.complete, then accept with the inline-suggest commit. */
  // Asks for a sign-in as extensions do: VS Code answers with a session, an error, or waits for the user.
  async signIn({ provider, scopes, capMs = 2000 }) {
    const asked = vscode.authentication.getSession(provider, scopes, { createIfNone: true });
    const answer = asked.then(s => (s ? 'session' : 'nothing'), e => `error: ${e.message}`);
    return { answer: await Promise.race([answer, sleep(capMs).then(() => 'waiting')]) };
  },

  /** The sign-in of the extension `id`, through our stand-in for VS Code's: what it asks, and whether it then has a session.
   *  `answer` is the user's; the GitHub CLI is the test's own (`gh`), so no account is involved. */
  /** The "Run | Debug" links above the tests of a file, and what running the one on `line` changes in them. */
  // The links above a file's tests, then running one through its link, and the names the early extension underlines.
  /** What the editor gives on a fixture's name in a test's parameters: its definition (cmd+click) and its hover. */
  async fixtureNavigation({ file, names }) {
    const { document } = await open(file);
    const text = c => (typeof c === 'string' ? c : c.value);
    const out = {};
    for (const name of names) {
      const line = document.getText().split('\n').findIndex(t => /def test_/.test(t) && t.includes(name));
      const at = new vscode.Position(line, document.lineAt(line).text.indexOf(`${name}:`) + 1);
      // Until ty has read the test's files, made a moment ago, it answers with the parameter itself.
      let definitions = [];
      await until(async () => {
        definitions = await vscode.commands.executeCommand('vscode.executeDefinitionProvider', document.uri, at) || [];
        return definitions.some(d => String(d.uri ?? d.targetUri) !== String(document.uri) || (d.range ?? d.targetRange).start.line !== line);
      }, names.indexOf(name) ? 10000 : 30000, 200);
      const hovers = await vscode.commands.executeCommand('vscode.executeHoverProvider', document.uri, at);
      out[name] = {
        definitions: definitions.map(d => {
          const uri = d.uri ?? d.targetUri;
          return `${vscode.workspace.asRelativePath(uri)}:${(d.range ?? d.targetSelectionRange ?? d.targetRange).start.line}`;
        }),
        hover: hovers.flatMap(h => h.contents.map(text)).join('\n---\n'),
      };
    }
    return out;
  },

  /** devkit points remotes at their GitHub repository's current name; `bin` holds a stand-in `gh`. */
  async renamedRemotes({ bin }) {
    if (!bin) { // the window's own check, done before the repository exists
      await vscode.extensions.getExtension('mde-pach.devkit').activate();
      return { changed: await vscode.commands.executeCommand('devkit._updateRenamedRemotes') };
    }
    process.env.PATH = `${bin}${path.delimiter}${process.env.PATH}`;
    const shown = [];
    const { window } = require('module')._load('vscode', { filename: path.join(vscode.extensions.getExtension('mde-pach.devkit').extensionPath, 'package.json') }, false);
    const show = window.showInformationMessage;
    window.showInformationMessage = (message, ...rest) => { shown.push(message); return show.call(window, message, ...rest); };
    try {
      const changed = await vscode.commands.executeCommand('devkit._updateRenamedRemotes');
      const again = await vscode.commands.executeCommand('devkit._updateRenamedRemotes');
      return { changed, again, shown };
    } finally {
      window.showInformationMessage = show;
    }
  },

  /** Unsaved edits move the links and the underline with the tests: after each edit, where they are against the text. */
  async lensesFollowEdits({ file, label }) {
    const editor = await open(file);
    const { document } = editor;
    const early = vscode.extensions.getExtension('a-devkit.early').exports;
    const provided = async () => (await vscode.commands.executeCommand('vscode.executeCodeLensProvider', document.uri))
      .filter(l => l.command?.command === 'vscode.runTestsById' && l.command.title.includes('Run'));
    const lenses = await until(async () => { const l = await provided(); return l.length && l; }, 30000, 50);
    const defLine = () => document.getText().split('\n').findIndex(t => t.includes(`def ${label}(`));
    const run = lenses.find(l => l.range.start.line === defLine()).command;
    const known = new Set(vscode.tests.testResults.map(r => r.completedAt));
    const ran = on(vscode.tests.onDidChangeTestResults, () => vscode.tests.testResults.some(r => r.completedAt && !known.has(r.completedAt)), 60000);
    // The window gets a file's tests a moment after the extensions: until then there is nothing to run (no run id).
    await until(async () => await vscode.commands.executeCommand(run.command, ...run.arguments), 20000, 50);
    const finished = await ran;
    await until(() => [...early.underlined(document.uri).passed, ...early.underlined(document.uri).failed].some(r => r[0] === defLine()), 10000, 50);
    // Where each Run link is (the text of its line), and where the test's underline is against its `def` line.
    const where = async () => {
      const lines = document.getText().split('\n');
      const settled = () => provided().then(l => l.length && l.every(x => /^\s*(async )?def |^\s*class |^\s*@/.test(lines[x.range.start.line] ?? '')) && l);
      const links = (await until(settled, 3000, 50)) || (await provided());
      const marks = [...early.underlined(document.uri).passed, ...early.underlined(document.uri).failed];
      return {
        linksOnTests: links.every(l => /^\s*(async )?def |^\s*class |^\s*@/.test(lines[l.range.start.line] ?? '')),
        links: links.length,
        labelLink: links.some(l => l.range.start.line === defLine()),
        underlined: await until(() => [...early.underlined(document.uri).passed, ...early.underlined(document.uri).failed].some(r => r[0] === defLine()), 3000, 50) || false,
        marks: marks.map(r => r[0]),
      };
    };
    const steps = { before: await where() };
    await editor.edit(e => e.insert(new vscode.Position(0, 0), '\n'));
    steps.lineAtTop = await where();
    await editor.edit(e => e.insert(new vscode.Position(defLine(), 0), '\n\n'));
    steps.linesAtTest = await where();
    await editor.edit(e => e.delete(new vscode.Range(0, 0, 1, 0)));
    steps.lineDeleted = await where();
    const dirty = document.isDirty;
    await vscode.commands.executeCommand('workbench.action.files.revert');
    await vscode.window.tabGroups.close(vscode.window.tabGroups.all.flatMap(g => g.tabs));
    return { steps, dirty, finished, defLine: defLine() };
  },

  async runLenses({ file, label }) {
    const { document } = await open(file);
    // The Test Explorer reveals: recorded from the early extension's own `vscode`, then passed on.
    const { extensionPath } = vscode.extensions.getExtension('a-devkit.early');
    const { commands } = require('module')._load('vscode', { filename: path.join(extensionPath, 'package.json') }, false);
    const execute = commands.executeCommand;
    const revealed = [];
    commands.executeCommand = (command, ...rest) => { if (command === '_revealTestInExplorer') revealed.push(rest); return execute.call(commands, command, ...rest); };
    const provided = async () => (await vscode.commands.executeCommand('vscode.executeCodeLensProvider', document.uri))
      .filter(l => ['vscode.runTestsById', 'a-devkit.early.fixWithClaude'].includes(l.command?.command));
    const lenses = await until(async () => { const l = await provided(); return l.length && l; }, 30000, 50);
    const titles = lenses.map(l => [l.range.start.line, l.command.title]);
    const line = document.getText().split('\n').findIndex(t => t.includes(`def ${label}`));
    const { command, arguments: args } = lenses.find(l => l.range.start.line === line && l.command.title.includes('Run')).command;
    const known = new Set(vscode.tests.testResults.map(r => r.completedAt));
    const made = () => vscode.tests.testResults.find(r => r.completedAt && !known.has(r.completedAt));
    const ran = on(vscode.tests.onDidChangeTestResults, made, 60000);
    // The window gets a file's tests a moment after the extensions: until then there is nothing to run (no run id).
    await until(async () => await vscode.commands.executeCommand(command, ...args), 20000, 50);
    if (!(await ran)) throw new Error('the link ran nothing');
    const names = { 3: 'passed', 4: 'failed' };
    const states = leaves(made().results).map(t => `${t.label}: ${names[t.taskStates?.at(-1)?.state] ?? 'unknown'}`);
    const early = vscode.extensions.getExtension('a-devkit.early').exports;
    const underlined = await until(() => { const u = early.underlined(document.uri); return u.failed.some(r => r[0] === line) && u; }, 5000, 50);
    // A failed test gets "Fix with Claude": clicked, Claude Code's panel opens with the failure (nothing is sent).
    const fixLink = await until(async () => (await provided()).find(l => l.range.start.line === line && /Fix/.test(l.command.title)), 5000, 50);
    const claude = () => vscode.window.tabGroups.all.flatMap(g => g.tabs).filter(t => /claude/i.test(t.input?.viewType));
    const before = claude().length;
    const opened = on(vscode.window.tabGroups.onDidChangeTabs, () => claude().length > before, 20000);
    if (fixLink) await vscode.commands.executeCommand(fixLink.command.command, ...fixLink.command.arguments);
    const claudeOpened = Boolean(fixLink && (await opened));
    await vscode.window.tabGroups.close(claude());
    commands.executeCommand = execute;
    // The card over the underlined name.
    const [{ range }] = [{ range: underlined.failed[0] }];
    const hovers = await vscode.commands.executeCommand('vscode.executeHoverProvider', document.uri, new vscode.Position(range[0], range[1] + 2));
    const card = hovers.flatMap(h => h.contents.map(c => (typeof c === 'string' ? c : c.value))).find(t => t.includes(label)) ?? null;
    return { titles, states, underlined, fix: fixLink?.command.title ?? null, claudeOpened, card, revealed, runId: args[1] };
  },
  /** A test's links while it runs: pytest is held in its collection until `signal` exists, so before it reports anything. */
  async runningLens({ file, label, signal }) {
    const { document } = await open(file);
    const early = vscode.extensions.getExtension('a-devkit.early').exports;
    const line = document.getText().split('\n').findIndex(t => t.includes(`def ${label}`));
    const titles = async () => (await vscode.commands.executeCommand('vscode.executeCodeLensProvider', document.uri))
      .filter(l => l.range.start.line === line).map(l => l.command?.title);
    const run = await until(async () => (await vscode.commands.executeCommand('vscode.executeCodeLensProvider', document.uri))
      .find(l => l.range.start.line === line && l.command?.command === 'vscode.runTestsById' && l.command.title.includes('Run')), 30000, 50);
    const known = new Set(vscode.tests.testResults.map(r => r.completedAt));
    const ran = on(vscode.tests.onDidChangeTestResults, () => vscode.tests.testResults.find(r => r.completedAt && !known.has(r.completedAt)), 60000);
    await until(async () => await vscode.commands.executeCommand(run.command.command, ...run.command.arguments), 20000, 50);
    const during = await until(async () => { const t = await titles(); return t.some(x => x?.includes('Running')) && t; }, 10000, 50);
    fs.writeFileSync(signal, '');
    const released = Date.now();
    if (!(await ran)) throw new Error('the run never ended');
    const endedAfter = Date.now() - released;
    const after = await until(async () => { const t = await titles(); return t.some(x => x?.includes('Run Test')) && t; }, 10000, 50);
    return { during, after, endedAfter };
  },

  // What rscode is told of the tests (the observer gets rscode's own view), with one test file open and another not,
  // before, during and after running them all.
  async lazyTests({ file }) {
    const observer = vscode.tests.createTestObserver();
    const known = new Map();
    const sub = observer.onDidChangeTest(({ added, updated, removed }) => {
      for (const t of removed) known.delete(t.id);
      for (const t of [...added, ...updated]) known.set(t.id, t);
    });
    const labels = () => [...known.values()].map(t => t.label).sort();
    try {
      await open(file);
      if (!(await on(observer.onDidChangeTest, () => labels().includes('test_ok') && labels().includes('test_other.py'), 30000))) {
        throw new Error(`not listed: ${labels()}`);
      }
      const before = labels();
      const result = await completedRun('testing.runAll', 60000);
      // TestResultState: 3 passed, 4 failed. Each test with the labels of its parents, as the result has them.
      const names = { 3: 'passed', 4: 'failed' };
      const paths = (items, above = []) => items.flatMap(i => (i.children.length ? paths(i.children, [...above, i.label])
        : [[...above, i.label].slice(-2).join(' > ') + ': ' + (names[i.taskStates?.at(-1)?.state] ?? 'unknown')]));
      const ran = paths(result.results).sort();
      await on(observer.onDidChangeTest, () => !labels().includes('test_far'), 5000);
      return { before, ran, after: labels() };
    } finally {
      sub.dispose();
      observer.dispose();
    }
  },
  // Dependi's package index is a server of ours. What it asks for after a dependency file, then a Python file, were opened.
  async dependencies({ manifest, source }) {
    const at = file => path.join(vscode.workspace.workspaceFolders[0].uri.fsPath, file);
    const { window } = require('module')._load('vscode', { filename: path.join(vscode.extensions.getExtension('fill-labs.dependi').extensionPath, 'package.json') }, false);
    const asked = [];
    let first;
    const requested = new Promise(resolve => { first = resolve; });
    const server = require('http').createServer((req, res) => { asked.push(req.url); res.setHeader('content-type', 'application/json'); res.end('{"releases":{"1.0.0":[{"yanked":false}]}}'); first(); });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const undo = await configure({ 'dependi.python.indexServerURL': `http://127.0.0.1:${server.address().port}`, 'dependi.vulnerability.enabled': false });
    try {
      await vscode.extensions.getExtension('fill-labs.dependi').activate();
      await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(at(manifest)));
      await requested;
      const told = new Promise(resolve => { const sub = window.onDidChangeActiveTextEditor(e => { if (vscode.window.activeTextEditor?.document.fileName.endsWith(source)) { sub.dispose(); resolve(e ?? null); } }); });
      await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(at(source)));
      return { told: await told, active: window.activeTextEditor ?? null, asked: [...new Set(asked)] };
    } finally {
      await undo();
      server.close();
    }
  },
  async githubSignIn({ id, gh, answer }) {
    const extension = vscode.extensions.getExtension(id);
    const { extensionPath } = vscode.extensions.getExtension('vscode.github-authentication');
    const load = p => require('module')._load('vscode', { filename: path.join(p, 'package.json') }, false);
    const { window } = load(extensionPath);
    const { showInformationMessage } = window;
    const asked = [];
    window.showInformationMessage = async (message, ...rest) => { asked.push(message); return rest.find(b => b === answer); };
    const PATH = process.env.PATH;
    process.env.PATH = `${gh}${path.delimiter}${PATH}`;
    try {
      await extension.activate();
      const { authentication } = load(extension.extensionPath);
      const ask = options => authentication.getSession('github', ['repo'], options).then(s => (s ? [s.account.label, s.accessToken] : null), e => e.message);
      const silent = await ask({ silent: true });
      const first = await ask({ createIfNone: true });
      const again = await ask({ silent: true });
      const wider = await authentication.getSession('github', ['repo', 'admin:org'], { silent: true });
      // Asked for no scope in particular, before and after the missing ones are added.
      const any = () => authentication.getSession('github', [], { silent: true }).then(s => (s ? s.scopes : null));
      const anyBefore = await any();
      // What GitHub Pull Requests asks for: more than the CLI has until `gh auth refresh`.
      const full = ['read:user', 'user:email', 'repo', 'workflow'];
      const widened = answer === 'Allow' ? await authentication.getSession('github', full, { createIfNone: true }).then(s => s.scopes, e => e.message) : null;
      return { active: extension.isActive, silent, first, again, wider: Boolean(wider), anyBefore, anyAfter: await any(), widened, asked };
    } finally {
      window.showInformationMessage = showInformationMessage;
      process.env.PATH = PATH;
    }
  },

  // Runs SQL through SQLTools. It waits for its results page to load before it sends a query, and rscode makes the page
  // of a tab opened without focus when it next draws, which the tests' hidden window never does: focus the page.
  async sql({ connection, queries, complete, capMs = 15000 }) {
    await vscode.extensions.getExtension('mtxr.sqltools').activate();
    const groups = ['First', 'Second', 'Third'];
    const out = { results: [] };
    for (const query of queries) {
      let answer;
      const done = Promise.resolve(vscode.commands.executeCommand('sqltools.executeQuery', query, { connNameOrId: connection })).then(
        r => (answer = { rows: r?.map(x => x.results), errors: r?.filter(x => x.error).map(x => x.messages.map(m => m.message ?? m).join(' ')) }),
        e => (answer = { failed: String(e) }),
      );
      await until(async () => {
        const group = vscode.window.tabGroups.all.find(g => g.activeTab?.input?.viewType?.endsWith('-Results'));
        if (group && !answer) await vscode.commands.executeCommand(`workbench.action.focus${groups[group.viewColumn - 1]}EditorGroup`);
        return answer;
      }, capMs);
      if (answer) await done;
      out.results.push(answer ?? { failed: 'no answer' });
    }
    if (complete) {
      const doc = await vscode.workspace.openTextDocument({ language: 'sql', content: complete });
      await vscode.window.showTextDocument(doc);
      const items = await vscode.commands.executeCommand('vscode.executeCompletionItemProvider', doc.uri, doc.positionAt(complete.length));
      out.completion = items.items.map(i => i.label.label ?? i.label);
    }
    return out;
  },

  async completion({ file, line, accept = true, cancel = false, save = false }) {
    const editor = await open(file);
    const end = editor.document.lineAt(line).text.length;
    editor.selection = new vscode.Selection(line, end, line, end);
    const before = editor.document.getText();
    await until(() => vscode.extensions.getExtension('mde-pach.devkit')?.isActive, 20000);
    const started = Date.now();
    vscode.commands.executeCommand('devkit.complete');
    if (cancel) {
      await vscode.commands.executeCommand('devkit.cancel');
    }
    const lengths = [];
    const st = await until(async () => {
      const s = await vscode.commands.executeCommand('devkit._state');
      if (s.session) lengths.push(s.session.text.length);
      return (!s.session || s.session.done) && s;
    }, 600000, 50);
    let after = before;
    if (accept && st.session && st.session.text) {
      // devkit has only just asked rscode to show the last text: accept until it shows, as a user who sees it would.
      let tries = 0;
      await until(async () => {
        if (editor.document.getText() !== before) return true;
        await vscode.commands.executeCommand('editor.action.inlineSuggest.commit'); tries++;
        return editor.document.getText() !== before;
      }, 5000, 20);
      after = editor.document.getText();
      if (save) await editor.document.save();
    }
    return {
      state: st, final: await vscode.commands.executeCommand('devkit._state'), elapsedMs: Date.now() - started,
      inserted: after.slice(editor.document.offsetAt(new vscode.Position(line, end)),
        after.length - (before.length - editor.document.offsetAt(new vscode.Position(line, end)))),
      growth: lengths.filter((v, i, a) => v && a.indexOf(v) === i), processes: children(),
    };
  },
};
