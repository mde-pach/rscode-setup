// Runs inside rscode (--extensionTestsPath). Each job ($PROBE_JOB, written by tests/conftest.py) names a scenario of
// ./scenarios; its result is written as JSON and the Python tests assert on it. One window serves many jobs: a
// job on the same project runs right away; for another project the window reloads, which keeps test mode and starts a
// new extension host on what the folder holds by then.
const fs = require('fs');
const path = require('path');
const vscode = require('vscode');

const file = process.env.PROBE_JOB;
const read = () => JSON.parse(fs.readFileSync(file, 'utf8')); // always whole: written elsewhere, then renamed

function write(target, data) {
  fs.writeFileSync(`${target}.tmp`, JSON.stringify(data, null, 1));
  fs.renameSync(`${target}.tmp`, target);
}

/** What a reload would bring back into the next job: unsaved files, terminals, debug sessions. */
async function clean() {
  await vscode.debug.stopDebugging();
  vscode.debug.removeBreakpoints(vscode.debug.breakpoints);
  for (const terminal of vscode.window.terminals) terminal.dispose();
  for (const doc of vscode.workspace.textDocuments.filter(d => d.isDirty)) {
    await vscode.window.showTextDocument(doc);
    await vscode.commands.executeCommand('workbench.action.files.revert');
  }
  await vscode.commands.executeCommand('workbench.action.closeAllEditors');
}

exports.run = async () => {
  for (let job = read(); ;) {
    let out = { ok: true };
    if (job.scenario) {
      try { out.result = await require('./scenarios')[job.scenario](job.args); }
      catch (err) { out = { ok: false, error: String(err && err.stack || err) }; }
    }
    // Before the result is out: the test may empty the folder as soon as it has it.
    await clean();
    write(job.out, out);
    const done = job.n;
    job = await new Promise(resolve => {
      const check = () => { const j = read(); if (j.n !== done) { watcher.close(); resolve(j); } };
      const watcher = fs.watch(path.dirname(file), check);
      check();
    });
    if (job.quit) return;
    if (job.reload) {
      vscode.commands.executeCommand('workbench.action.reloadWindow');
      await new Promise(() => {}); // returning would end test mode, and rscode with it
    }
  }
};
