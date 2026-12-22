// Other extensions' status bar items, corrected from their own `vscode` objects (this extension starts before them):
//
// - Claude Code: its "✻ Claude Code" item opens the panel the editor's title bar already has a button for, and has no
//   setting to hide it. rscode's own record of hidden items wasn't honored when written by the setup, so the item is
//   kept hidden here.
// - actionlint shows its item as it starts, and only checks the active file when the active editor changes: started
//   with a Python file open, the item stays until another editor is chosen. It is given the active editor at once, as
//   if just chosen, so it hides the item outside workflow files with its own check.
// - rumdl: see ONLY_ON.
//
// FIXME(docs/rscode-issues.md E8): drop the actionlint part once it checks the active editor as it starts.
const path = require('path');

const HIDDEN = ['anthropic.claude-code'];
// Items shown on files of their own languages only: rumdl shows its item once it starts (any Markdown file opened) and
// never looks at the active file again, so it stays on every file.
const ONLY_ON = ['rvben.rumdl'];

/** The `vscode` object an extension gets: changes to it reach that extension only. */
function apiOf(vscode, id) {
  const extension = vscode.extensions.getExtension(id);
  return extension && require('module')._load('vscode', { filename: path.join(extension.extensionPath, 'package.json') }, false);
}

exports.register = vscode => {
  for (const id of HIDDEN) {
    const api = apiOf(vscode, id);
    if (!api) continue;
    const create = api.window.createStatusBarItem;
    api.window.createStatusBarItem = (...args) => {
      const item = create.apply(api.window, args);
      item.show = () => {};
      return item;
    };
  }

  for (const id of ONLY_ON) {
    const api = apiOf(vscode, id);
    if (!api) continue;
    // Its languages: the ones it starts for.
    const languages = new Set(vscode.extensions.getExtension(id).packageJSON.activationEvents
      .filter(e => e.startsWith('onLanguage:')).map(e => e.slice('onLanguage:'.length)));
    const here = () => languages.has(vscode.window.activeTextEditor?.document.languageId);
    const create = api.window.createStatusBarItem;
    api.window.createStatusBarItem = (...args) => {
      const item = create.apply(api.window, args);
      const { show, hide, dispose } = item;
      let wanted = false; // what the extension asked for
      const apply = () => (wanted && here() ? show : hide).call(item);
      const editors = vscode.window.onDidChangeActiveTextEditor(apply);
      item.show = () => { wanted = true; apply(); };
      item.hide = () => { wanted = false; apply(); };
      item.dispose = () => { editors.dispose(); dispose.call(item); };
      return item;
    };
  }

  const actionlint = apiOf(vscode, 'jimeh.actionlint');
  if (actionlint) {
    const { window } = actionlint;
    const subscribe = window.onDidChangeActiveTextEditor;
    window.onDidChangeActiveTextEditor = (listener, thisArgs, disposables) => {
      const subscription = subscribe.call(window, listener, thisArgs, disposables);
      // After its activation code, which made the item, has run.
      setTimeout(() => listener.call(thisArgs, window.activeTextEditor));
      return subscription;
    };
  }
};
