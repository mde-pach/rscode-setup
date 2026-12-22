// pytest only where it is installed. `python.testing.pytestEnabled` is on for every project, and the Python extension has
// no "if installed": in a project without pytest it fails to look for tests, and says so in the Test Explorer. Here the
// project's own Python answers, and until it says yes the extension reads the setting as off. A project that sets
// pytestEnabled itself is left alone. Nothing is written anywhere.
const { execFile } = require('child_process');
const fs = require('fs');
const path = require('path');

const PYTHON = 'ms-python.python';
const QUESTION = 'import importlib.util, sysconfig; print(int(importlib.util.find_spec("pytest") is not None), sysconfig.get_path("purelib"))';
const SETTLE_MS = 300; // an installer writes many folders

exports.register = (ctx, vscode, log) => {
  const extension = vscode.extensions.getExtension(PYTHON);
  if (!extension) return;
  const { workspace } = require('module')._load('vscode', { filename: path.join(extension.extensionPath, 'package.json') }, false);
  const { getConfiguration, onDidChangeConfiguration } = workspace;
  const known = new Map(); // interpreter -> { has, watcher }
  const changed = new vscode.EventEmitter();
  const affectsConfiguration = section => ['python', 'python.testing', 'python.testing.pytestEnabled'].includes(section);
  const interpreter = scope => (extension.isActive ? extension.exports.environments.getActiveEnvironmentPath(scope).path : undefined);

  /** Asks this Python, and again when packages come or go. */
  function ask(python) {
    execFile(python, ['-I', '-c', QUESTION], (err, out) => {
      const entry = known.get(python);
      if (!entry) return; // disposed
      const [, has, folder] = /^([01]) (.*)$/m.exec(out || '') || [];
      if (err) log(`pytest in ${python}: ${err.message}`);
      if (folder && !entry.watcher && fs.existsSync(folder)) {
        let timer;
        entry.watcher = fs.watch(folder, () => { clearTimeout(timer); timer = setTimeout(() => ask(python), SETTLE_MS); });
        entry.watcher.on('error', () => entry.watcher.close());
      }
      if (entry.has === (has === '1')) return;
      entry.has = has === '1';
      changed.fire({ affectsConfiguration });
    });
  }

  // The selected Python is known once the extension is up, and may change. It is what reads the settings, so it is starting
  // when this is first called: `activate` only waits for it.
  let started;
  async function follow() {
    await extension.activate();
    const reread = () => changed.fire({ affectsConfiguration });
    ctx.subscriptions.push(extension.exports.environments.onDidChangeActiveEnvironmentPath(reread));
    reread();
  }

  function installed(scope) {
    started ??= follow().catch(err => log(`pytest: ${err.message}`));
    const python = interpreter(scope);
    if (!python || !path.isAbsolute(python)) return false;
    if (!known.has(python)) { known.set(python, { has: false }); ask(python); }
    return known.get(python).has;
  }

  workspace.getConfiguration = (section, scope) => {
    const config = getConfiguration.call(workspace, section, scope);
    if (section !== 'python') return config;
    const own = config.inspect('testing.pytestEnabled');
    if (own?.workspaceValue !== undefined || own?.workspaceFolderValue !== undefined) return config;
    // The object is frozen: one that inherits from it, with its own `get`.
    return Object.create(config, { get: { value: (name, ...rest) => {
      const value = config.get(name, ...rest);
      if (name === 'testing' && value?.pytestEnabled) return { ...value, pytestEnabled: installed(scope) };
      return name === 'testing.pytestEnabled' && value ? installed(scope) : value;
    } } });
  };
  Object.defineProperty(workspace, 'onDidChangeConfiguration', { configurable: true, get: () => (listener, self, disposables) => {
    const both = vscode.Disposable.from(onDidChangeConfiguration.call(workspace, listener, self), changed.event(listener, self));
    disposables?.push(both);
    return both;
  } });

  ctx.subscriptions.push(changed, { dispose() {
    for (const { watcher } of known.values()) watcher?.close();
    known.clear();
  } });
};
