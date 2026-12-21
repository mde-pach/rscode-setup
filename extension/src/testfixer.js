// "Fix with Local Model" on a failed test, next to Claude Code's own "Fix with Claude Code". ./agent.js looks for the fix
// in a copy of the project; the user sees the differences, and only their yes writes them here. The test then runs again
// where it failed. The model card's "Fix a failing test" can also hand the test to Claude Code.
const vscode = require('vscode');
const { Agent } = require('./agent');
const { CLAUDE, modelFor } = require('./models');
const { models } = require('./server');

const SCHEME = 'devkit-fix'; // the proposed text of a file, for the diff

// devkit-testing sees every test run: { failures } (extension-testing/src/observer.js).
const testing = () => vscode.extensions.getExtension('mde-pach.devkit-testing')?.exports;

/** The diff of the proposed changes, and the user's answer. */
async function review(folder, label, found, proposed) {
  const uri = file => vscode.Uri.joinPath(folder.uri, file);
  const right = c => uri(c.file).with({ scheme: SCHEME });
  for (const c of found.changes) proposed.set(right(c).toString(), c.after ?? '');
  const title = `Fix for ${label}`;
  if (found.changes.length === 1) await vscode.commands.executeCommand('vscode.diff', uri(found.changes[0].file), right(found.changes[0]), title, { preview: true });
  else await vscode.commands.executeCommand('vscode.changes', title, found.changes.map(c => [uri(c.file), uri(c.file), right(c)]));
  const files = found.changes.map(c => c.file).join(', ');
  return await vscode.window.showInformationMessage(`devkit: ${label} passes with this change to ${files}. Apply it?`, 'Apply', 'Discard') === 'Apply';
}

async function apply(folder, changes) {
  const edit = new vscode.WorkspaceEdit();
  const documents = [];
  for (const { file, before, after } of changes) {
    const uri = vscode.Uri.joinPath(folder.uri, file);
    if (before === undefined) { edit.createFile(uri, { contents: Buffer.from(after) }); continue; }
    const document = await vscode.workspace.openTextDocument(uri);
    if (document.getText() !== before) throw new Error(`${file} changed meanwhile`);
    if (after === undefined) { edit.deleteFile(uri); continue; }
    edit.replace(uri, new vscode.Range(document.positionAt(0), document.positionAt(before.length)), after);
    documents.push(document);
  }
  if (!await vscode.workspace.applyEdit(edit)) throw new Error('the change could not be applied');
  for (const document of documents) await document.save();
}

async function closeDiffs() {
  const ours = tab => [tab.input?.modified, ...(tab.input?.textDiffs || []).map(d => d.modified)].some(u => u?.scheme === SCHEME);
  await vscode.window.tabGroups.close(vscode.window.tabGroups.all.flatMap(g => g.tabs).filter(ours));
}

exports.register = (ctx, completion, log) => {
  const agent = new Agent(log);
  const proposed = new Map();
  let busy = false;
  let last; // for the tests: a menu's command returns nothing

  async function fix(args) {
    const failure = testing()?.failures.get(args?.test?.id);
    const uri = failure?.item.uri;
    const folder = uri && vscode.workspace.getWorkspaceFolder(uri);
    if (!folder) throw new Error('run this test again first, it has no failure in this window');
    if (!vscode.workspace.isTrusted) throw new Error('this folder is not trusted');
    if (!Agent.binary()) throw new Error('Pi is not installed: run `brew install pi-coding-agent`');
    // It works from the files, not from what is only on screen.
    if (vscode.workspace.textDocuments.some(d => d.isDirty && d.uri.scheme === 'file')) throw new Error('save your files first');
    const label = failure.item.label.replace(/^\$\([\w-]+\) /, ''); // rust-analyzer puts an icon first
    const { message } = args.message || {};
    const { languageId: language } = await vscode.workspace.openTextDocument(uri);
    const options = { location: vscode.ProgressLocation.Notification, title: `devkit: fixing ${label}`, cancellable: true };
    const found = await vscode.window.withProgress(options, async (progress, token) => {
      const abort = new AbortController();
      token.onCancellationRequested(() => abort.abort());
      const steps = [];
      const report = step => { steps.push(step); progress.report({ message: step }); };
      const id = modelFor('fixTest');
      const { server, idleMinutes } = completion.config();
      report(`starting ${models()[id].label}`);
      const url = await completion.server.ensure(id, server, idleMinutes);
      const limit = vscode.workspace.getConfiguration('devkit.fixTest').get('minutes', 2) * 60000;
      const result = await agent.fix({ project: folder.uri.fsPath, file: uri.fsPath, id: failure.item.id, label, language, message: message?.value ?? message, url, model: id,
        signal: abort.signal, limit, report });
      completion.server.touch(idleMinutes);
      return result && { ...result, steps };
    });
    if (!found) return { stopped: true };
    log(`fix ${label}: ${found.passes ? 'passes' : 'no fix'} in ${found.seconds} s, ${found.steps.length} steps, ${found.changes.map(c => c.file).join(', ') || 'no change'}`);
    if (!found.passes || !found.changes.length) {
      vscode.window.showInformationMessage(`devkit: the local model found no fix for ${label}${found.timedOut ? ' in time' : ''}. Your files are unchanged.`);
      return { fix: null, steps: found.steps };
    }
    last = { proposed: found.changes, steps: found.steps };
    const yes = await review(folder, label, found, proposed);
    await closeDiffs();
    proposed.clear();
    if (!yes) return { ...last, applied: false };
    await apply(folder, found.changes);
    await failure.own.run(new vscode.TestRunRequest([failure.item], undefined, failure.own.profile), new vscode.CancellationTokenSource().token);
    return { ...last, applied: true };
  }

  ctx.subscriptions.push(
    vscode.workspace.registerTextDocumentContentProvider(SCHEME, { provideTextDocumentContent: uri => proposed.get(uri.toString()) }),
    vscode.commands.registerCommand('devkit._testFix', () => last),
    vscode.commands.registerCommand('devkit.fixTestFailure', async args => {
      if (modelFor('fixTest') === CLAUDE) return void await vscode.commands.executeCommand('claude-vscode.fixTestFailure', args);
      if (busy) return void vscode.window.showInformationMessage('devkit: already fixing a test.');
      busy = true;
      last = undefined;
      try {
        last = { ...await fix(args), done: true };
      } catch (err) {
        log(`fix test: ${err && err.stack || err}`);
        last = { error: String(err && err.message || err), done: true };
        vscode.window.showErrorMessage(`devkit: couldn't fix the test: ${last.error}`);
      } finally {
        busy = false;
      }
      return undefined;
    }),
  );
};
