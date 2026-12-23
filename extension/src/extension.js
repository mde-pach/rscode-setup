const fs = require('fs');
const path = require('path');
const vscode = require('vscode');
const { Completion } = require('./completion');
const { Fixer } = require('./fixer');
const autoenable = require('./autoenable');
const savefix = require('./savefix');
const clippyfix = require('./clippyfix');
const explorer = require('./explorer');
const testfixer = require('./testfixer');
const pyenvs = require('./pyenvs');
const coverage = require('./coverage');
const formatters = require('./formatters');
const debugfix = require('./debugfix');
const remotes = require('./remotes');

exports.activate = async ctx => {
  const channel = vscode.window.createOutputChannel('devkit');
  ctx.subscriptions.push(channel);
  const log = msg => channel.appendLine(`[${new Date().toISOString().slice(11, 19)}] ${msg}`);
  const completion = new Completion(ctx, log);
  new Fixer(ctx, log, completion);
  testfixer.register(ctx, completion, log);
  savefix.register(ctx, log);
  clippyfix.register(ctx, log);
  explorer.register(ctx);
  debugfix.register(ctx);
  remotes.register(ctx, log);
  // The Vitest extension starts where it sees `.bin/vitest`; on Windows, Bun names it `vitest.exe` (docs/rscode-issues.md E11).
  const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  if (root && fs.existsSync(path.join(root, 'node_modules', '.bin', 'vitest.exe'))) {
    vscode.extensions.getExtension('vitest.explorer')?.activate().then(undefined, err => log(`vitest: ${err && err.message || err}`));
  }
  // The exports say whether this window is about to reload for the folder's tools: tests wait on it.
  let state = { reload: false };
  try {
    state = await autoenable.run(ctx, log);
  } catch (err) {
    log(`per-folder enabling failed: ${err && err.stack || err}`);
  }
  // A reloading window leaves the environment to the next one, which would otherwise create it a second time.
  const environment = state.reload ? null : pyenvs.run(log).catch(err => log(`python environment: ${err && err.stack || err}`));
  const folder = vscode.workspace.workspaceFolders?.[0];
  if (!state.reload && folder && vscode.workspace.isTrusted) {
    const differing = await formatters.differing(folder).catch(err => (log(`formatters: ${err && err.stack || err}`), []));
    // Not awaited: the question can stay open as long as the user likes. Enabling the accepted formatters reloads the
    // window, which must not cut the creation of the environment short.
    const answered = formatters.propose(folder, differing, ctx, log)
      .then(async changed => (changed ? (await environment, autoenable.run(ctx, log)) : state))
      .catch(err => (log(`formatters: ${err && err.stack || err}`), state));
    state = { ...state, asks: differing.length, answered };
  }
  if (!state.reload) coverage.register(ctx, log).catch(err => log(`coverage: ${err && err.stack || err}`));
  return state;
};

exports.deactivate = () => {};
