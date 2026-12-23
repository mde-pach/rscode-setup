// Workaround for an rscode bug (docs/rscode-issues.md #6; seen in rscode 1.151.0.4, 2026-12-21):
//
// rscode's main process calls the extension host's $resolveCodeAction without a cancellation token, so a provider
// whose resolveCodeAction uses the token throws ("undefined is not an object (evaluating 't.isCancellationRequested')",
// seen with charliermarsh.ruff). editor.codeActionsOnSave then does nothing: Ruff's fix-all and import sorting are
// never applied, and each save logs the error. `vscode.executeCodeActionProvider` from the extension host goes through
// the same resolve and fails the same way, so the code actions can't be used at all.
//
// The tools' own commands do the same work without code actions (Ruff: ruff.executeAutofix,
// ruff.executeOrganizeImports, which edit the active editor through the language server). So:
// - config/settings.jsonc empties rscode's editor.codeActionsOnSave where it fails, and lists those commands in
//   devkit.commandsOnSave (language-overridable) instead;
// - devkit runs them right after each save, then saves again if they changed the document. Every save, not only
//   explicit ones as in editor.codeActionsOnSave: rscode doesn't fire onWillSaveTextDocument for a save from the
//   editor (docs/rscode-issues.md #8), and that event carries the only "manual or auto save" reason. files.autoSave is
//   off by default, so saves are the user's anyway.
// Remove this module, the setting and the settings overrides once rscode passes the token (tests/test_editor.py:
// test_rscode_code_actions_on_save_fail checks that).

const vscode = require('vscode');

// A command that never finishes must not block the next save.
const TIMEOUT_MS = 5000;

// They are formatting too: none where format on save is off for the document's language (a project's choice, see
// extension-early/src/toggles.js).
const commands = document => (vscode.workspace.getConfiguration('editor', document).get('formatOnSave') === false
  ? []
  : vscode.workspace.getConfiguration('devkit', document).get('commandsOnSave', []));

// Ruff's commands return before their edit reaches the document (the server applies it with a separate
// workspace/applyEdit), and the next command would then compute its edit on stale text and corrupt the file (measured).
// So each command waits for the document's change event; a command with nothing to fix sends none, and that case
// costs NO_EDIT_MS; more where the editor is slow to answer, as its edit is then late too (seen on Windows: Ruff's second
// edit was refused, with a message, as its first arrived after 500 ms).
const NO_EDIT_MS = 500;
const ANSWERS = 10;

function changed(document) {
  let dispose;
  let giveUpAfter;
  const promise = new Promise(resolve => {
    const sub = vscode.workspace.onDidChangeTextDocument(e => { if (e.document === document && e.contentChanges.length) resolve(true); });
    let timer;
    dispose = () => { sub.dispose(); clearTimeout(timer); };
    giveUpAfter = ms => { timer = setTimeout(() => resolve(false), ms); };
  });
  return { promise: promise.finally(() => dispose()), dispose, giveUpAfter };
}

async function run(command, document, log) {
  const edit = changed(document);
  const timeout = new Promise(resolve => setTimeout(() => resolve('timeout'), TIMEOUT_MS));
  const result = await Promise.race([vscode.commands.executeCommand(command), timeout]).catch(err => `error: ${err}`);
  if (result === 'timeout' || String(result).startsWith('error: ')) {
    log(`${command}: ${result}`);
    edit.dispose();
    return;
  }
  // The editor's main process answers this after what it was sent before, the edit included, has reached it.
  const asked = Date.now();
  await Promise.race([vscode.commands.executeCommand('setContext', 'devkit.fixing', true), timeout]).catch(() => {});
  edit.giveUpAfter(Math.max(NO_EDIT_MS, ANSWERS * (Date.now() - asked)));
  await edit.promise;
}
exports.run = run;

// FIXME(rscode #6): Biome has no command for its fixes, unlike Ruff, so devkit.biomeCheck runs the Biome CLI on the
// document's text (`biome check --write --stdin-file-path`): safe fixes, import sorting and formatting, with the
// project's own Biome (node_modules/.bin/biome, else the one on PATH) and the project's biome.json. Drop it with the
// rest of this module once rscode passes the token: Biome's source.fixAll.biome and source.organizeImports.biome
// code actions then do this in editor.codeActionsOnSave.
const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');

function biomeBinary(file) {
  const top = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(file))?.uri.fsPath;
  for (let dir = path.dirname(file); top && dir.startsWith(top); dir = path.dirname(dir)) {
    const local = path.join(dir, 'node_modules', '.bin', process.platform === 'win32' ? 'biome.exe' : 'biome');
    if (fs.existsSync(local)) return local;
    if (dir === top) break;
  }
  return 'biome';
}

/** Runs a tool that reads the document on stdin and writes the result on stdout. */
function filter(command, args, document, env = {}) {
  return new Promise(resolve => {
    const child = spawn(command, args, { cwd: path.dirname(document.uri.fsPath), env: { ...process.env, ...env } });
    let out = '';
    let err = '';
    child.stdout.on('data', d => { out += d; });
    child.stderr.on('data', d => { err += d; });
    child.on('error', e => resolve({ error: String(e) }));
    child.on('close', code => resolve(code === 0 ? { text: out } : { error: `exit ${code}: ${err.trim().slice(0, 300)}` }));
    child.stdin.end(document.getText());
  });
}

/** Replaces the document's text with what `running` answers, unless the user typed meanwhile. */
async function replaceWith(running, document, log, name) {
  const version = document.version;
  const result = await running;
  if (result.error) return log(`${name} ${document.uri.fsPath}: ${result.error}`);
  if (!result.text || result.text === document.getText() || document.version !== version) return;
  const edit = new vscode.WorkspaceEdit();
  edit.replace(document.uri, document.validateRange(new vscode.Range(0, 0, document.lineCount, 0)), result.text);
  await vscode.workspace.applyEdit(edit);
}

async function biomeFix(log) {
  const editor = vscode.window.activeTextEditor;
  if (!editor) return;
  const document = editor.document;
  // It formats too: only where Biome is this file's formatter, never after the project's own (Prettier, oxfmt, Deno).
  if (vscode.workspace.getConfiguration('editor', document).get('defaultFormatter') !== 'biomejs.biome') return;
  const file = document.uri.fsPath;
  await replaceWith(filter(biomeBinary(file), ['check', '--write', `--stdin-file-path=${file}`], document), document, log, 'biome check');
}

// FIXME(rscode #6): isort's import sorting is a code action too, so where the project configures isort (devkit enables
// its extension there), the isort that extension bundles runs on the text, with the project's config. Elsewhere, Ruff.
async function sortImports(log) {
  const document = vscode.window.activeTextEditor?.document;
  const isort = vscode.extensions.getExtension('ms-python.isort');
  if (!document) return;
  if (!isort) return vscode.commands.executeCommand('ruff.executeOrganizeImports');
  const python = await vscode.extensions.getExtension('ms-python.python').activate();
  const interpreter = python.environments.getActiveEnvironmentPath(document.uri).path;
  const env = { PYTHONPATH: path.join(isort.extensionPath, 'bundled', 'libs') };
  const args = ['-m', 'isort', '--filename', document.uri.fsPath, '-'];
  await replaceWith(filter(interpreter, args, document, env), document, log, 'isort');
}

exports.register = (ctx, log) => {
  ctx.subscriptions.push(vscode.commands.registerCommand('devkit.biomeCheck', () => biomeFix(log)));
  ctx.subscriptions.push(vscode.commands.registerCommand('devkit.sortImports', () => sortImports(log)));
  const resaving = new Set();
  ctx.subscriptions.push(
    vscode.workspace.onDidSaveTextDocument(async document => {
      const key = document.uri.toString();
      // The save below, after the commands.
      if (resaving.delete(key)) return;
      const list = commands(document);
      // The tools' commands act on the active editor: stop as soon as it is another file (switched right after saving).
      for (const command of list) {
        if (vscode.window.activeTextEditor?.document !== document) break;
        await run(command, document, log);
      }
      if (!document.isDirty) return;
      resaving.add(key);
      await document.save();
    }),
  );
};
