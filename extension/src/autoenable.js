// Per-folder extension choice: our default tools unless the project configures others (docs: README, "Extensions
// enabled only where a folder needs them").
// - devkit.perFolder: extensions installed disabled, enabled in a folder that has one of their signals (TypeScript
//   server plugins, which would turn tsrs off everywhere, and tools the project chose).
// - devkit.perFolderOff: our default tools, disabled in a folder that configures an alternative (`when`) unless it
//   also configures the default itself (`unless`).
// - the formatters the project's settings name (./formatters.js offers to set them): enabled there.
// All write rscode's per-workspace record (the one the Extensions view writes) and reload the window once.
//
// A signal is one of:
// - a glob, searched with workspace.findFiles (rscode can't match empty brace alternatives: docs/rscode-issues.md #9);
// - `file#key.path`: a TOML or JSON file at the folder root that has this key (`pyproject.toml#tool.black`,
//   `package.json#prettier`);
// - `file#[section]`: an INI file at the folder root with this section (`setup.cfg#[flake8]`); without the closing
//   `]`, a section starting so (`setup.cfg#[pylint.`).
const vscode = require('vscode');
const fs = require('fs');
const path = require('path');
const formatters = require('./formatters');

const ENABLED = 'extensionsIdentifiers/enabled';
const DISABLED = 'extensionsIdentifiers/disabled';

function parse(file, text) {
  try {
    return file.endsWith('.json') ? JSON.parse(text) : Bun.TOML.parse(text);
  } catch {
    return null;
  }
}

async function found(signal, root) {
  const hash = signal.indexOf('#');
  if (hash < 0) return (await vscode.workspace.findFiles(signal, '**/node_modules/**', 1)).length > 0;
  const file = signal.slice(0, hash);
  const key = signal.slice(hash + 1);
  let text;
  try { text = fs.readFileSync(path.join(root, file), 'utf8'); } catch { return false; }
  if (key.startsWith('[')) return text.split('\n').some(line => (key.endsWith(']') ? line.trim() === key : line.trim().startsWith(key)));
  let node = parse(file, text);
  for (const part of key.split('.')) {
    if (node === null || typeof node !== 'object' || !(part in node)) return false;
    node = node[part];
  }
  return true;
}

async function any(signals, root) {
  for (const signal of signals || []) if (await found(signal, root)) return true;
  return false;
}

function open(ctx) {
  const { Database } = require('bun:sqlite');
  return new Database(path.join(path.dirname(ctx.storageUri.fsPath), 'state.vscdb'));
}

/** What the workspace's record `key` lists. */
function recorded(ctx, key) {
  const d = open(ctx);
  try {
    const row = d.query('select value from ItemTable where key = ?').get(key);
    return (row ? JSON.parse(row.value) : []).map(e => e.id);
  } finally {
    d.close();
  }
}

/** Adds `ids` to the workspace's record `key`, and takes them out of the opposite one; no key: out of both. */
function write(ctx, key, opposite, ids) {
  const d = open(ctx);
  const others = name => {
    const row = d.query('select value from ItemTable where key = ?').get(name);
    return (row ? JSON.parse(row.value) : []).filter(e => !ids.some(id => id.toLowerCase() === e.id.toLowerCase()));
  };
  const save = (name, list) => d.query('insert or replace into ItemTable (key, value) values (?, ?)').run(name, JSON.stringify(list));
  try {
    if (key) save(key, [...others(key), ...ids.map(id => ({ id }))]);
    for (const name of key ? [opposite] : [ENABLED, DISABLED]) save(name, others(name));
  } finally {
    d.close();
  }
}

async function run(ctx, log) {
  if (!ctx.storageUri) return { reload: false }; // no folder open
  const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  if (!root) return { reload: false };
  const config = vscode.workspace.getConfiguration('devkit');
  const enable = [];
  for (const [id, signals] of Object.entries(config.get('perFolder', {}))) {
    // Already enabled here (or installed enabled globally).
    if (!vscode.extensions.getExtension(id) && await any(signals, root)) enable.push(id);
  }
  const disable = [];
  for (const [id, rule] of Object.entries(config.get('perFolderOff', {}))) {
    if (vscode.extensions.getExtension(id) && await any(rule.when, root) && !(await any(rule.unless, root))) disable.push(id);
  }
  for (const id of formatters.named(vscode.workspace.workspaceFolders[0])) {
    if (!vscode.extensions.getExtension(id) && !enable.includes(id)) enable.push(id);
  }
  // What devkit switched here and has no reason for any more goes back to the user's own choice: the project dropped the
  // tool, or devkit's rules changed. A version that kept no list of its switches: those on its lists count as its own.
  const same = (a, b) => a.toLowerCase() === b.toLowerCase();
  const perFolder = config.get('perFolder', {});
  const perFolderOff = config.get('perFolderOff', {});
  const switched = ctx.workspaceState.get('devkit.switched') ?? [
    ...recorded(ctx, ENABLED).filter(id => Object.keys(perFolder).some(k => same(k, id))).map(id => `+${id}`),
    ...recorded(ctx, DISABLED).filter(id => Object.keys(perFolderOff).some(k => same(k, id))).map(id => `-${id}`),
  ];
  const named = formatters.named(vscode.workspace.workspaceFolders[0]);
  const stale = [];
  for (const change of switched) {
    const id = change.slice(1);
    if (change.startsWith('+')) {
      const signals = Object.entries(perFolder).find(([k]) => same(k, id))?.[1];
      if (!named.some(n => same(n, id)) && !(await any(signals, root))) stale.push(change);
    } else {
      const rule = Object.entries(perFolderOff).find(([k]) => same(k, id))?.[1];
      if (!rule || !(await any(rule.when, root)) || await any(rule.unless, root)) stale.push(change);
    }
  }
  // Changes tried before that didn't take (an id not installed): don't loop on reloads.
  const tried = ctx.workspaceState.get('devkit.switchTried', []);
  const fresh = [...enable.map(id => `+${id}`), ...disable.map(id => `-${id}`)].filter(change => !tried.includes(change));
  const took = tried.filter(c => (c.startsWith('+') ? !!vscode.extensions.getExtension(c.slice(1)) : !vscode.extensions.getExtension(c.slice(1))));
  if (took.length) {
    vscode.window.setStatusBarMessage(`devkit: this folder's tools: ${took.join(' ')}`, 8000);
    await ctx.workspaceState.update('devkit.switchTried', tried.filter(c => !took.includes(c)));
  }
  const kept = switched.filter(change => !stale.includes(change));
  await ctx.workspaceState.update('devkit.switched', [...new Set([...kept, ...fresh])]);
  if (stale.length) {
    log(`this folder, no longer needed: ${stale.join(' ')}`);
    write(ctx, null, null, stale.map(change => change.slice(1)));
  }
  if (!fresh.length) {
    if (!stale.length) return { reload: false };
    vscode.commands.executeCommand('workbench.action.reloadWindow');
    return { reload: true };
  }
  log(`this folder: ${fresh.join(' ')}`);
  await ctx.workspaceState.update('devkit.switchTried', [...tried.filter(c => !took.includes(c) && !stale.includes(c)), ...fresh]);
  const on = fresh.filter(c => c.startsWith('+')).map(c => c.slice(1));
  const off = fresh.filter(c => c.startsWith('-')).map(c => c.slice(1));
  if (on.length) write(ctx, ENABLED, DISABLED, on);
  if (off.length) write(ctx, DISABLED, ENABLED, off);
  vscode.commands.executeCommand('workbench.action.reloadWindow');
  return { reload: true };
}

module.exports = { run };
