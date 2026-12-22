// A clone whose GitHub repository was renamed or moved since: GitHub redirects git and its API, but not its search,
// which GitHub Pull Requests fills its lists with, so they stay empty ("0 pull requests"). As GitHub itself asks when it
// redirects, the remote is pointed at the repository's current name. Only the clone's .git/config changes (the remote's
// URL), never the project's files; the protocol (ssh, https) and the `.git` ending stay. The old name would otherwise
// reach whatever repository someone creates under it next.
//
// GitHub is asked through its CLI, which the setup signs extensions in with (extension-github): one request per remote,
// as the window opens. Without the CLI, or offline, nothing happens.
const vscode = require('vscode');
const fs = require('fs');
const { execFile } = require('child_process');

const run = (command, args, cwd) => new Promise(resolve => {
  execFile(command, args, { cwd, timeout: 15000 }, (err, stdout) => resolve(err ? null : stdout.trim()));
});

function ghBinary() {
  const candidates = [...(process.env.PATH || '').split(':').map(d => `${d}/gh`), '/opt/homebrew/bin/gh', '/usr/local/bin/gh'];
  return candidates.find(p => fs.existsSync(p));
}

// git@github.com:owner/name.git, ssh://git@github.com/owner/name, https://[user@]github.com/owner/name.git
const GITHUB = /^(?<prefix>https?:\/\/(?:[^@/]+@)?github\.com\/|(?:ssh:\/\/)?git@github\.com[:/])(?<owner>[^/]+)\/(?<name>[^/]+?)(?<suffix>\.git)?\/?$/;

/** Points each GitHub remote of `folder` (its fetch and push URLs) at its repository's current name. */
async function update(folder, log) {
  const gh = ghBinary();
  if (!gh) return [];
  const remotes = await run('git', ['remote'], folder);
  if (!remotes) return [];
  const current = new Map(); // owner/name -> its current full name (null: unknown)
  const changed = [];
  for (const remote of remotes.split('\n').filter(Boolean)) {
    for (const [key, flags] of [['url', []], ['pushurl', ['--push']]]) {
      const url = await run('git', ['config', '--get', `remote.${remote}.${key}`], folder);
      const match = url && GITHUB.exec(url);
      if (!match) continue;
      const { prefix, owner, name, suffix = '' } = match.groups;
      const was = `${owner}/${name}`;
      if (!current.has(was.toLowerCase())) current.set(was.toLowerCase(), await run(gh, ['api', `repos/${was}`, '--jq', '.full_name'], folder));
      const now = current.get(was.toLowerCase());
      // GitHub's names ignore case: only another name is a move.
      if (!now || now.toLowerCase() === was.toLowerCase()) continue;
      if ((await run('git', ['remote', 'set-url', ...flags, remote, `${prefix}${now}${suffix}`], folder)) === null) continue;
      log(`remote ${remote} (${key}): ${was} was renamed on GitHub to ${now}`);
      changed.push({ remote, key, from: was, to: now });
    }
  }
  return changed;
}

exports.register = (ctx, log) => {
  const check = async () => {
    if (!vscode.workspace.isTrusted) return [];
    const all = [];
    for (const folder of vscode.workspace.workspaceFolders ?? []) {
      if (folder.uri.scheme !== 'file') continue;
      const changed = await update(folder.uri.fsPath, log).catch(err => (log(`remotes: ${err && err.stack || err}`), []));
      all.push(...changed);
      for (const remote of new Set(changed.map(c => c.remote))) {
        const { from, to } = changed.find(c => c.remote === remote);
        vscode.window.showInformationMessage(`Git remote "${remote}" now points to ${to}: GitHub renamed ${from} to it (GitHub Pull Requests searches by the current name).`);
      }
    }
    return all;
  };
  // One check at a time: the command (tests) waits for the one the window started with.
  let last = Promise.resolve();
  const queued = () => (last = last.then(check, check));
  ctx.subscriptions.push(vscode.commands.registerCommand('devkit._updateRenamedRemotes', queued));
  queued();
};
