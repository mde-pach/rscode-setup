// Clippy's fixes on save, as Ruff's and Biome's (./savefix.js). FIXME(docs/rscode-issues.md #6): rust-analyzer only offers
// them as code actions, one by one, and rscode's code actions on save fail.
//
// After a save, the check rust-analyzer is set to run (`rust-analyzer.check.command`, clippy here) runs with its flags in
// its build folder, so whichever comes second only replays the result. Of its suggestions, those rustc calls
// MachineApplicable are applied to the saved file, which is what `cargo clippy --fix` applies; the project's own lint
// levels decide what is reported. Not `--fix` itself: it rewrites every file of the package on disk, open or not.
// It ends seconds after the save on a large project: the fixes are dropped if the file changed meanwhile, and the next
// save gets them.
const vscode = require('vscode');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const MAX_ROUNDS = 5; // a fix may uncover another one; two lints that undo each other must not go on for ever

/** The edits [{ start, end, text }] (string offsets) that `cargo … --message-format=json` proposes for `file`. */
function edits(output, file, text, root) {
  const bytes = Buffer.from(text);
  const at = byte => bytes.subarray(0, byte).toString().length;
  const taken = [];
  const found = [];
  for (const line of output.split('\n')) {
    let entry;
    try { entry = JSON.parse(line); } catch { continue; }
    if (entry.reason !== 'compiler-message') continue;
    for (const child of entry.message.children) {
      // One suggestion can have several parts: all of them or none.
      const parts = child.spans.filter(s => s.suggested_replacement !== null);
      const usable = parts.length && parts.every(s => s.suggestion_applicability === 'MachineApplicable' && !s.expansion
        && path.resolve(root, s.file_name) === file);
      if (!usable) continue;
      if (parts.some(s => taken.some(t => s.byte_start <= t.byte_end && t.byte_start <= s.byte_end))) continue;
      taken.push(...parts);
      found.push(...parts.map(s => ({ start: at(s.byte_start), end: at(s.byte_end), text: s.suggested_replacement })));
    }
  }
  return found;
}

function cargo(args, cwd, env, running) {
  return new Promise(resolve => {
    const child = spawn('cargo', args, { cwd, env: { ...process.env, ...env } });
    if (running) running.child = child;
    let out = '';
    let err = '';
    child.stdout.on('data', d => { out += d; });
    child.stderr.on('data', d => { err += d; });
    child.on('error', e => resolve({ out: '', err: String(e) }));
    child.on('close', () => resolve({ out, err }));
  });
}

function manifest(file) {
  for (let dir = path.dirname(file); dir !== path.dirname(dir); dir = path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, 'Cargo.toml'))) return path.join(dir, 'Cargo.toml');
  }
  return null;
}

/** One round: true when it changed the document. */
async function fix(document, running, log) {
  const file = document.uri.fsPath;
  const toml = manifest(file);
  if (!toml) return false;
  const cwd = path.dirname(toml);
  const config = vscode.workspace.getConfiguration('rust-analyzer', document);
  const { out: metadata, err: broken } = await cargo(['metadata', '--no-deps', '--format-version=1'], cwd, {});
  if (!metadata) { log(`clippy fixes: ${broken.trim().slice(0, 300)}`); return false; }
  const { target_directory: target, workspace_root: root } = JSON.parse(metadata);
  const env = config.get('cargo.targetDir') === true ? { CARGO_TARGET_DIR: path.join(target, 'rust-analyzer') } : {};
  const text = document.getText();
  const { version } = document;
  if (document.isDirty || running.stopped) return false;
  const args = [config.get('check.command') || 'check', '--workspace', '--message-format=json', '--manifest-path', path.join(root, 'Cargo.toml'), '--keep-going', '--all-targets'];
  const { out } = await cargo(args, root, env, running);
  if (running.stopped || document.version !== version) return false;
  const found = edits(out, file, text, root);
  if (!found.length) return false;
  const edit = new vscode.WorkspaceEdit();
  for (const e of found) edit.replace(document.uri, new vscode.Range(document.positionAt(e.start), document.positionAt(e.end)), e.text);
  return vscode.workspace.applyEdit(edit);
}

exports.register = (ctx, log) => {
  const latest = new Map(); // file -> the run its last save started
  const ours = new Set(); // files being saved by a run
  ctx.subscriptions.push(vscode.workspace.onDidSaveTextDocument(async document => {
    const key = document.uri.toString();
    if (document.languageId !== 'rust' || document.uri.scheme !== 'file' || !vscode.workspace.isTrusted || ours.has(key)) return;
    const previous = latest.get(key);
    if (previous) { previous.stopped = true; previous.child?.kill(); }
    const running = { stopped: false };
    latest.set(key, running);
    try {
      for (let round = 0; round < MAX_ROUNDS && await fix(document, running, log); round++) {
        ours.add(key);
        try { await document.save(); } finally { ours.delete(key); }
      }
    } catch (err) {
      log(`clippy fixes: ${err && err.stack || err}`);
    } finally {
      if (latest.get(key) === running) latest.delete(key);
    }
  }));
};
exports.edits = edits;
