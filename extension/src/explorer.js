// The Explorer's button for gitignored files: rscode hides them (`explorer.excludeGitIgnore`) but only its settings can
// show them again. Two commands, of which the title bar shows the one that applies (package.json, view/title).
const vscode = require('vscode');

exports.register = ctx => {
  for (const [command, hidden] of [['devkit.showIgnoredFiles', false], ['devkit.hideIgnoredFiles', true]]) {
    ctx.subscriptions.push(vscode.commands.registerCommand(command, () => vscode.workspace.getConfiguration('explorer')
      .update('excludeGitIgnore', hidden, vscode.ConfigurationTarget.Global)));
  }
};
