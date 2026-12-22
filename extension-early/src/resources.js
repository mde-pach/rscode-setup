// This window's CPU and memory in the status bar, to tell which of several rscode windows to close. A window is its
// extension host (this process) with everything it started (language servers, linters, test runs), and its terminals
// with what runs in them (rscode's main process starts those). The main process draws every window: it can't be split,
// and isn't counted.
const { execFile } = require('child_process');
const path = require('path');

const EVERY_MS = 3000;
const TOP = 6;

/** `ps` cumulative CPU time ("[[hh:]mm:]ss.cc") in seconds. */
function seconds(time) {
  return time.split(':').reduce((total, part) => total * 60 + Number(part), 0);
}

function processes() {
  return new Promise(resolve => {
    execFile('ps', ['-A', '-o', 'pid=,ppid=,rss=,time=,command='], { maxBuffer: 16 * 1024 * 1024 }, (err, out) => {
      if (err) return resolve(null);
      const all = new Map();
      for (const line of out.split('\n')) {
        const m = line.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/);
        if (m) all.set(Number(m[1]), { pid: Number(m[1]), ppid: Number(m[2]), kb: Number(m[3]), cpu: seconds(m[4]), command: m[5] });
      }
      resolve(all);
    });
  });
}

/** A short name: the extension a process comes from, else its program. */
function nameOf(command, extensionsDir) {
  const at = command.indexOf(extensionsDir);
  if (at >= 0) return command.slice(at + extensionsDir.length + 1).split('/')[0].replace(/-\d+\.\d+\.\d+.*$/, '');
  const program = path.basename(command.split(' ')[0]);
  return command.includes('bootstrap-exthost') ? 'extension host' : program;
}

const size = kb => (kb >= 1024 * 1024 ? `${(kb / 1024 / 1024).toFixed(1)} GB` : `${Math.round(kb / 1024)} MB`);
// Padded with figure spaces to a constant length, so the items beside it don't move as the numbers change.
const PAD = '\u2007';
const pad = (text, length) => text.padStart(length, PAD);
// One unit, so it doesn't switch between MB and GB either.
const shortSize = kb => `${pad((kb / 1024 / 1024).toFixed(2), 5)} GB`;

exports.register = (ctx, vscode) => {
  const item = vscode.window.createStatusBarItem('a-devkit.early.resources', vscode.StatusBarAlignment.Right, -1000);
  item.name = 'This window\'s CPU and memory';
  const extensionsDir = path.dirname(vscode.extensions.getExtension('a-devkit.early')?.extensionPath ?? '/');
  let before = new Map(); // pid -> cpu seconds at the previous sample
  let at = 0;
  let last;

  const sample = async () => {
    const all = await processes();
    if (!all) return;
    const now = Date.now();
    const roots = [process.pid, ...(await Promise.all(vscode.window.terminals.map(t => t.processId))).filter(Boolean)];
    const children = new Map();
    for (const p of all.values()) (children.get(p.ppid) ?? children.set(p.ppid, []).get(p.ppid)).push(p);
    const mine = [];
    const seen = new Set();
    const walk = pid => {
      if (seen.has(pid) || !all.has(pid)) return;
      seen.add(pid);
      mine.push(all.get(pid));
      for (const child of children.get(pid) ?? []) walk(child.pid);
    };
    roots.forEach(walk);
    const elapsed = (now - at) / 1000;
    for (const p of mine) p.percent = at && before.has(p.pid) ? Math.max(0, ((p.cpu - before.get(p.pid)) / elapsed) * 100) : 0;
    before = new Map(mine.map(p => [p.pid, p.cpu]));
    at = now;
    const kb = mine.reduce((sum, p) => sum + p.kb, 0);
    const percent = mine.reduce((sum, p) => sum + p.percent, 0);
    last = { sample: (last?.sample ?? 0) + 1, kb, percent: Math.round(percent), processes: mine.length, pids: mine.map(p => p.pid) };
    item.text = `$(pulse) ${pad(String(last.percent), 3)}% · ${shortSize(kb)}`;
    const byName = new Map();
    for (const p of mine) {
      const name = nameOf(p.command, extensionsDir);
      const entry = byName.get(name) ?? { name, kb: 0, percent: 0, count: 0 };
      entry.kb += p.kb; entry.percent += p.percent; entry.count += 1;
      byName.set(name, entry);
    }
    const top = [...byName.values()].sort((a, b) => b.kb - a.kb).slice(0, TOP);
    const tooltip = new vscode.MarkdownString(
      `**This window**: ${last.percent}% CPU · ${size(kb)} in ${mine.length} processes\n\n` +
      top.map(e => `- ${e.name}${e.count > 1 ? ` (${e.count})` : ''}: ${Math.round(e.percent)}% · ${size(e.kb)}`).join('\n') +
      '\n\nrscode\'s main process, shared by all windows, isn\'t counted.');
    item.tooltip = tooltip;
    item.show();
  };

  let timer;
  const loop = async () => { await sample().catch(() => {}); timer = setTimeout(loop, EVERY_MS); };
  loop();
  ctx.subscriptions.push(item, { dispose: () => clearTimeout(timer) });
  return { last: () => last && { ...last, text: item.text } };
};
