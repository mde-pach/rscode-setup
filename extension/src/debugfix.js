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

exports.register = ctx => {
  ctx.subscriptions.push(vscode.debug.registerDebugConfigurationProvider('*', {
    resolveDebugConfiguration(folder, config) {
      const only = vscode.workspace.workspaceFolders?.length === 1 ? vscode.workspace.workspaceFolders[0] : undefined;
      if (folder || !only) return config;
      return fill(config, only.uri.fsPath);
    },
  }));
};
