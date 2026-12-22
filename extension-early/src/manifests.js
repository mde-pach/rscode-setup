// Dependi reads dependency files only. It picks its parser when one is opened and keeps it for the next file, whatever that
// is: after pyproject.toml, a Python file was read as one, its lines shown as failed packages and sent to PyPI as names.
// Here it is told that no file is active unless it is one of those it knows (its own list, `dr` in its main.js).
const path = require('path');

const DEPENDI = 'fill-labs.dependi';
const KNOWN = new RegExp(`^(${[
  'cargo\\.toml', 'go\\.mod', 'package\\.json', 'deno\\.jsonc?', 'pnpm-workspace\\.yaml', 'composer\\.json', 'pyproject\\.toml',
  'pixi\\.toml', 'pubspec\\.yaml', 'mix\\.exs', 'build\\.gradle(\\.kts)?', 'libs\\.versions\\.toml', 'gradle-wrapper\\.properties',
  'directory\\.(build|packages)\\.props', '.*\\.(tf|csproj|fsproj)', 'requirement.*\\.(txt|in)',
].join('|')})$`, 'i');

exports.register = vscode => {
  const extension = vscode.extensions.getExtension(DEPENDI);
  if (!extension) return;
  const { window } = require('module')._load('vscode', { filename: path.join(extension.extensionPath, 'package.json') }, false);
  const known = editor => (editor && KNOWN.test(path.basename(editor.document.fileName)) ? editor : undefined);
  const event = window.onDidChangeActiveTextEditor;
  Object.defineProperty(window, 'activeTextEditor', { configurable: true, get: () => known(vscode.window.activeTextEditor) });
  Object.defineProperty(window, 'onDidChangeActiveTextEditor', { configurable: true, get: () => (listener, self, disposables) =>
    event.call(window, editor => listener.call(self, known(editor)), undefined, disposables) });
};
