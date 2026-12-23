// Normal-mode probe (persisted storage, unlike test mode): devkit may enable an extension for this folder and reload
// the window. This probe activates on each window load, opens PROBE_FILE (comma-separated, the last one stays active), and once the folder has settled (the
// devkit says no reload is coming) it records what it sees, then quits.
const vscode = require('vscode');
const fs = require('fs');
const path = require('path');
const sleep = ms => new Promise(r => setTimeout(r, ms));

exports.activate = async ctx => {
  const out = process.env.PROBE_OUT;
  const list = name => (process.env[name] || '').split(',').filter(Boolean);
  const loads = ctx.workspaceState.get('loads', 0) + 1;
  await ctx.workspaceState.update('loads', loads);
  const docs = [];
  for (const file of list('PROBE_FILE')) {
    docs.push(await vscode.workspace.openTextDocument(path.join(vscode.workspace.workspaceFolders[0].uri.fsPath, file)));
    await vscode.window.showTextDocument(docs.at(-1), { preview: false });
  }
  // devkit's exports say whether it reloads this window for the folder's tools; a reload ends this run.
  const devkit = await vscode.extensions.getExtension('mde-pach.devkit').activate();
  if (devkit.reload) return;
  // PROBE_ACCEPT: answer yes to devkit's questions about the project's formatters, again until it has all its answers
  // (a notification takes the answer only once rscode shows it).
  if (process.env.PROBE_ACCEPT && devkit.asks) {
    let state;
    devkit.answered.then(s => { state = s; });
    for (const end = Date.now() + 60000; !state && Date.now() < end;) {
      await vscode.commands.executeCommand('notification.acceptPrimaryAction');
      await sleep(50);
    }
    if (state?.reload) return;
  }
  // PROBE_EXTENSION: activating a visible extension proves it loads in this folder (rather than waiting for its own
  // activation event).
  const active = {};
  for (const id of list('PROBE_EXTENSION')) {
    const ext = vscode.extensions.getExtension(id);
    active[id] = !!ext && await ext.activate().then(() => true, () => false);
  }
  const extensions = vscode.extensions.all.filter(e => !e.id.startsWith('vscode.')).map(e => e.id.toLowerCase());
  const result = { loads, active, extensions };
  // PROBE_SOURCES: comma-separated diagnostic sources to wait for on the files (each must report once); records the
  // file's diagnostics then, so a test also sees which tools did not report.
  const wanted = list('PROBE_SOURCES');
  if (wanted.length) {
    const seen = () => docs.flatMap(d => vscode.languages.getDiagnostics(d.uri));
    const complete = () => wanted.every(s => seen().some(d => d.source === s));
    if (!complete()) {
      await new Promise(resolve => {
        const sub = vscode.languages.onDidChangeDiagnostics(() => complete() && (sub.dispose(), resolve()));
        setTimeout(() => (sub.dispose(), resolve()), Number(process.env.PROBE_SOURCES_CAP_S || 60) * 1000);
      });
    }
    result.diagnostics = seen().map(d => ({ source: d.source, code: typeof d.code === 'object' ? String(d.code.value) : String(d.code) }));
  }
  // PROBE_TASKS: what Run Task lists (its command's activation event starts the task providers).
  if (process.env.PROBE_TASKS) {
    await vscode.commands.executeCommand('workbench.action.tasks.runTask').then(() => {}, () => {});
    await vscode.commands.executeCommand('workbench.action.closeQuickOpen').then(() => {}, () => {});
    result.tasks = (await vscode.tasks.fetchTasks()).map(t => `${t.definition.type}: ${t.name}`);
  }
  // PROBE_NOTIFICATION: wait until an extension has shown this text (recorded by tests/hooks/notifications.js).
  if (process.env.PROBE_NOTIFICATION) {
    const shown = () => { try { return fs.readFileSync(process.env.RSCODE_TEST_NOTIFICATIONS, 'utf8').includes(process.env.PROBE_NOTIFICATION); } catch { return false; } };
    for (const end = Date.now() + 20000; !shown() && Date.now() < end;) await sleep(20);
  }
  // PROBE_TERMINAL_ENV: the values a new terminal sees for these variables, once the extension that provides it is done
  // (mise: its tasks are listed; direnv: its notification).
  const names = list('PROBE_TERMINAL_ENV');
  if (names.length) {
    const file = `${out}.env`;
    const script = 'const [file, ...names] = process.argv.slice(1); require("fs").writeFileSync(file, names.map(n => process.env[n] ?? "").join("\\n"))';
    const terminal = vscode.window.createTerminal({ name: 'probe-env', shellPath: process.execPath, shellArgs: ['-e', script, file, ...names] });
    await new Promise(resolve => { const sub = vscode.window.onDidCloseTerminal(t => t === terminal && (sub.dispose(), resolve())); });
    const values = fs.readFileSync(file, 'utf8').split('\n');
    fs.rmSync(file);
    result.terminalEnv = Object.fromEntries(names.map((n, k) => [n, values[k]]));
  }
  // PROBE_SAVE: save each file as a user does (again until its formatter is up), then record what is on disk once the
  // saves are over: devkit runs its commands after a save and saves again.
  if (process.env.PROBE_SAVE) {
    result.saved = {};
    for (const doc of docs) {
      const editor = await vscode.window.showTextDocument(doc, { preview: false });
      const before = doc.getText();
      let last = 0;
      const sub = vscode.workspace.onDidSaveTextDocument(d => { if (d === doc) last = Date.now(); });
      for (const end = Date.now() + 20000; doc.getText().trimEnd() === before.trimEnd() && Date.now() < end;) {
        await editor.edit(e => e.insert(doc.positionAt(doc.getText().length), '\n'));
        await vscode.commands.executeCommand('workbench.action.files.save');
        for (let i = 0; i < 25 && doc.getText().trimEnd() === before.trimEnd(); i++) await sleep(20);
      }
      while (doc.isDirty || Date.now() - last < 1500) await sleep(50);
      sub.dispose();
      const formatter = vscode.workspace.getConfiguration('editor', doc).get('defaultFormatter');
      result.saved[path.basename(doc.fileName)] = { formatter, text: fs.readFileSync(doc.fileName, 'utf8') };
    }
  }
  fs.writeFileSync(out, JSON.stringify(result));
  await vscode.commands.executeCommand('workbench.action.quit');
};
