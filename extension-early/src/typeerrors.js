// Type errors from the project's own checker only (and ty's own, newest version where it only navigates). Where a project configures mypy, ty still gives completion, hover and
// navigation (mypy has none), but reports no errors, unless the project configures ty too or sets ty.diagnosticMode
// itself. ty has no such rule and only reads this from the settings, so it is answered here. Nothing is written anywhere.
const fs = require('fs');
const path = require('path');

const TY = 'astral-sh.ty';

const read = file => { try { return fs.readFileSync(file, 'utf8'); } catch { return ''; } };

function mypyOnly(root) {
  let tool = {};
  try { tool = Bun.TOML.parse(read(path.join(root, 'pyproject.toml'))).tool ?? {}; } catch { /* being edited */ }
  const has = name => fs.existsSync(path.join(root, name));
  const mypy = has('mypy.ini') || has('.mypy.ini') || tool.mypy || /^\[mypy\]/m.test(read(path.join(root, 'setup.cfg')));
  return Boolean(mypy) && !tool.ty && !has('ty.toml');
}

exports.register = vscode => {
  const extension = vscode.extensions.getExtension(TY);
  if (!extension) return;
  const { workspace } = require('module')._load('vscode', { filename: path.join(extension.extensionPath, 'package.json') }, false);
  const { getConfiguration } = workspace;
  // Where mypy checks, ty only navigates: the project's own ty (a dev dependency, maybe old) isn't the one its CI
  // trusts, so the extension's own, newest ty is used (fixtures: cmd+click, from ty 1.x). Where ty checks, its version
  // stays the project's: its errors match the project's CI.
  const ANSWERS = { diagnosticMode: 'off', importStrategy: 'useBundled' };
  workspace.getConfiguration = (section, scope) => {
    const config = getConfiguration.call(workspace, section, scope);
    if (section !== 'ty' && section) return config; // ty's extension reads `ty`; its server asks for the whole block
    const own = getConfiguration.call(workspace, 'ty', scope);
    const answers = Object.fromEntries(Object.entries(ANSWERS).filter(([key]) => {
      const set = own.inspect(key);
      return ![set?.globalValue, set?.workspaceValue, set?.workspaceFolderValue].some(v => v !== undefined);
    }));
    if (!Object.keys(answers).length) return config;
    const folder = (scope && vscode.workspace.getWorkspaceFolder(scope.uri ?? scope)) || vscode.workspace.workspaceFolders?.[0];
    if (!folder || !mypyOnly(folder.uri.fsPath)) return config;
    const answer = section === 'ty'
      ? name => (Object.hasOwn(answers, name) ? () => answers[name] : undefined)
      : name => (name === 'ty' ? value => ({ ...value, ...answers }) : name.startsWith('ty.') && Object.hasOwn(answers, name.slice(3)) ? () => answers[name.slice(3)] : undefined);
    // The object is frozen: one that inherits from it, with its own `get`.
    return Object.create(config, { get: { value: (name, ...rest) => {
      const value = config.get(name, ...rest);
      return answer(name)?.(value) ?? value;
    } } });
  };
};
