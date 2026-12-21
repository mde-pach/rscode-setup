// Coverage Gutters' Watch, started once the folder has a coverage report (glue: the extension has no such option).
// Its own watchOnActivate warns "Could not find a Coverage file!" in every folder without one, so it stays off;
// here Watch starts when a report already exists or as soon as one is written: coverage.xml (pytest-cov
// --cov-report=xml), lcov.info (cargo llvm-cov --lcov --output-path lcov.info), coverage/lcov.info (vitest
// --coverage.reporter=lcov). The names are Coverage Gutters' own setting; it does the finding and drawing.
const vscode = require('vscode');

const EXTENSION = 'ryanluker.vscode-coverage-gutters';

exports.register = async (ctx, log) => {
  if (!vscode.extensions.getExtension(EXTENSION) || !vscode.workspace.workspaceFolders?.length) return;
  const names = vscode.workspace.getConfiguration('coverage-gutters').get('coverageFileNames', []);
  if (!names.length) return;
  const glob = `**/{${names.join(',')}}`;
  let started = false;
  const start = async reason => {
    if (started) return;
    started = true;
    watcher.dispose();
    log(`coverage: ${reason}, watching`);
    await vscode.commands.executeCommand('coverage-gutters.watchCoverageAndVisibleEditors');
  };
  const watcher = vscode.workspace.createFileSystemWatcher(glob, false, false, true);
  ctx.subscriptions.push(watcher);
  watcher.onDidCreate(uri => start(`${vscode.workspace.asRelativePath(uri)} written`));
  watcher.onDidChange(uri => start(`${vscode.workspace.asRelativePath(uri)} written`));
  const [found] = await vscode.workspace.findFiles(glob, '**/node_modules/**', 1);
  if (found) await start(`${vscode.workspace.asRelativePath(found)} found`);
};
