// rscode doesn't have the window command behind `testing.getExplorerSelection`, which the Playwright extension asks
// every second once the Test Explorer has been opened: each time, an error in the log. Extensions can't read the Test
// Explorer's selection in rscode, so this answers "nothing selected", which Playwright handles.
//
// FIXME(docs/rscode-issues.md #19): drop this once rscode has `_testing.getExplorerSelection`.
exports.register = (ctx, vscode) => {
  ctx.subscriptions.push(vscode.commands.registerCommand('_testing.getExplorerSelection', () => ({ include: [], exclude: [] })));
};
