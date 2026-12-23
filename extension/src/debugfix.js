// FIXME(rscode #11, docs/rscode-issues.md): vscode.debug.startDebugging(undefined, config) never starts when the
// config uses ${workspaceFolder}: VS Code resolves it against the only open folder, rscode refuses the session. rust-analyzer's
// Debug lens starts sessions exactly so (program and cwd under ${workspaceFolder}). Until rscode is fixed, fill the
// variable in here, before rscode's own substitution, for every debug type.
const vscode = require('vscode');

const VARIABLE = /\$\{workspaceFolder\}/g;

function fill(value, folder) {
  if (typeof value === 'string') return value.replace(VARIABLE, folder);
  if (Array.isArray(value)) return value.map(v => fill(v, folder));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, fill(v, folder)]));
  return value;
}

// On Windows, `Path` and `PATH` are one variable. The Python extension's debug of a test gives both, and debugpy refuses to
// start (docs/rscode-issues.md E12): one is left, under the name given last. A PATH keeps the folders of both, the last
// one's first; any other variable keeps its last value.
function oneOfEach(env) {
  const names = new Map(); // in capitals -> as given last
  const made = {};
  for (const [name, value] of Object.entries(env)) {
    const key = name.toUpperCase();
    const before = names.has(key) ? made[names.get(key)] : undefined;
    if (names.has(key)) delete made[names.get(key)];
    names.set(key, name);
    made[name] = value;
    if (key !== 'PATH' || !before || !value) continue;
    const folders = new Map();
    for (const folder of `${value};${before}`.split(';')) {
      if (folder && !folders.has(folder.toLowerCase())) folders.set(folder.toLowerCase(), folder);
    }
    made[name] = [...folders.values()].join(';');
  }
  return made;
}
exports.oneOfEach = oneOfEach;

exports.register = ctx => {
  ctx.subscriptions.push(vscode.debug.registerDebugConfigurationProvider('*', {
    resolveDebugConfiguration(folder, config) {
      const only = vscode.workspace.workspaceFolders?.length === 1 ? vscode.workspace.workspaceFolders[0] : undefined;
      if (folder || !only) return config;
      return fill(config, only.uri.fsPath);
    },
    // Last: what the debugger's own extension added is in.
    resolveDebugConfigurationWithSubstitutedVariables(folder, config) {
      if (process.platform !== 'win32' || !config.env || Array.isArray(config.env)) return config;
      return { ...config, env: oneOfEach(config.env) };
    },
  }));
};
