// rscode leaves out VS Code's sign-in extension, so those that depend on it (GitHub Pull Requests) never start, and answers
// every sign-in request with nothing. This one has the same id, so they start, and answers their requests for `github` with
// the account the GitHub CLI is signed in to. Each extension must be allowed once by the user, as in VS Code. The token
// stays in the CLI's own storage: it is read when asked for, and never written or logged.
//
// FIXME(docs/rscode-issues.md #13): drop this extension once rscode signs extensions in.
const { execFile } = require('child_process');
const fs = require('fs');
const path = require('path');
const { promisify } = require('util');
const vscode = require('vscode');

const ID = 'vscode.github-authentication';
// Signs in to GitHub without declaring that it needs this extension.
const ALSO = ['github.vscode-github-actions'];
const PROVIDER = { id: 'github', label: 'GitHub' };
// A scope that covers others (GitHub's documentation of OAuth scopes).
const COVERS = { user: ['read:user', 'user:email'], 'write:org': ['read:org'], 'admin:org': ['write:org', 'read:org'], project: ['read:project'] };

function gh(...args) {
  const candidates = [...(process.env.PATH || '').split(':').map(d => `${d}/gh`), '/opt/homebrew/bin/gh', '/usr/local/bin/gh'];
  const binary = candidates.find(p => fs.existsSync(p));
  if (!binary) throw new Error('the GitHub CLI is not installed: run `brew install gh`, then `gh auth login`');
  return promisify(execFile)(binary, args).then(r => r.stdout.trim());
}

let known; // in memory only

/** The CLI's session, or undefined when it isn't signed in. */
async function session() {
  let accessToken;
  try {
    accessToken = await gh('auth', 'token', '--hostname', 'github.com');
  } catch (err) {
    if (err.code === 1) return undefined;
    throw err;
  }
  if (known?.accessToken === accessToken) return known;
  // The answer's headers name the token's scopes.
  const answer = await gh('api', '--hostname', 'github.com', '--include', 'user');
  const { login, id } = JSON.parse(answer.slice(answer.indexOf('\n{')));
  const scopes = (/^x-oauth-scopes: *(.*)$/im.exec(answer)?.[1] || '').split(',').map(s => s.trim()).filter(Boolean);
  known = { id: `gh:${id}`, accessToken, account: { id: String(id), label: login }, scopes };
  return known;
}

const covered = (wanted, scopes) => wanted.every(w => scopes.includes(w) || scopes.some(s => COVERS[s]?.includes(w)));

/** What an extension's request gets: the session, or undefined when the user hasn't allowed it. */
async function answer(ctx, extension, scopes, options = {}) {
  const allowed = ctx.globalState.get('allowed', []);
  const interactive = Boolean(options.createIfNone || options.forceNewSession);
  if (!interactive && !allowed.includes(extension.id)) return undefined; // before any call to the CLI
  const found = await session();
  if (!found) {
    if (interactive) throw new Error('the GitHub CLI is not signed in: run `gh auth login` in a terminal');
    return undefined;
  }
  // Asked silently, an extension looks for the widest set of scopes it can have: tell it the truth.
  if (!interactive) return covered(scopes, found.scopes) ? found : undefined;
  if (!allowed.includes(extension.id)) {
    const name = extension.packageJSON.displayName || extension.id;
    const detail = `It will use the GitHub CLI's sign-in, with these permissions: ${found.scopes.join(', ') || 'unknown'}.`;
    const choice = await vscode.window.showInformationMessage(`Allow "${name}" to use the GitHub account ${found.account.label}?`, { modal: true, detail }, 'Allow');
    if (choice !== 'Allow') throw new Error('Cancelled');
    await ctx.globalState.update('allowed', [...ctx.globalState.get('allowed', []), extension.id]);
  }
  return found;
}

exports.activate = ctx => {
  const { _load: load } = require('module');
  const changed = new vscode.EventEmitter();
  ctx.subscriptions.push(changed);
  for (const extension of vscode.extensions.all) {
    if (!ALSO.includes(extension.id.toLowerCase()) && !(extension.packageJSON.extensionDependencies || []).some(d => d.toLowerCase() === ID)) continue;
    // The `vscode` object this extension's own code gets from require.
    const { authentication } = load('vscode', { filename: path.join(extension.extensionPath, 'package.json') }, false);
    const { getSession, getAccounts } = authentication;
    authentication.getSession = async (provider, scopes, options) => {
      if (provider !== PROVIDER.id || !Array.isArray(scopes)) return getSession(provider, scopes, options);
      const had = ctx.globalState.get('allowed', []).includes(extension.id);
      const result = await answer(ctx, extension, scopes, options);
      if (result && !had) changed.fire({ provider: PROVIDER });
      return result;
    };
    authentication.getAccounts = async provider => {
      if (provider !== PROVIDER.id) return getAccounts(provider);
      const found = await answer(ctx, extension, [], { silent: true });
      return found ? [found.account] : [];
    };
    Object.defineProperty(authentication, 'onDidChangeSessions', { get: () => changed.event, configurable: true });
  }
};
