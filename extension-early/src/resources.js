// This window's CPU and memory in the status bar, to tell which of several rscode windows to close. A window is its
// extension host (this process) with everything it started (language servers, linters, test runs), and its terminals
// with what runs in them (rscode's main process starts those). The main process draws every window: it can't be split,
// and isn't counted.
const { execFile, spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const WINDOWS = process.platform === 'win32';
const EVERY_MS = WINDOWS ? 6000 : 3000; // Windows takes longer to list its processes
const TOP = 6;

/** `ps` cumulative CPU time ("[[hh:]mm:]ss.cc") in seconds. */
function seconds(time) {
  return time.split(':').reduce((total, part) => total * 60 + Number(part), 0);
}

// One PowerShell for the life of the window, as it takes a second to start: a line in, the processes out.
const LISTER = `[Console]::OutputEncoding = [Text.Encoding]::UTF8
while ($null -ne [Console]::In.ReadLine()) {
  Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,WorkingSetSize,KernelModeTime,UserModeTime,CreationDate,CommandLine,Name | ForEach-Object {
    $command = if ($_.CommandLine) { $_.CommandLine -replace '\\s+', ' ' } else { $_.Name }
    $born = if ($_.CreationDate) { [long]($_.CreationDate.ToUniversalTime().Ticks / 10000) } else { 0 }
    [Console]::Out.WriteLine("$($_.ProcessId) $($_.ParentProcessId) $([long]($_.WorkingSetSize / 1024)) $(($_.KernelModeTime + $_.UserModeTime) / 100000)/$born $command")
  }
  [Console]::Out.WriteLine('.')
}`;
let lister;

function windowsProcesses() {
  if (!lister) {
    const encoded = Buffer.from(LISTER, 'utf16le').toString('base64');
    lister = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
    lister.stdout.setEncoding('utf8');
    lister.on('error', () => {});
  }
  return new Promise(resolve => {
    let out = '';
    const done = value => { lister?.stdout.off('data', read); lister?.off('close', gone); resolve(value); };
    const gone = () => { done(null); lister = undefined; };
    const read = text => { out += text; if (/^\.\r?$/m.test(out)) done(parse(out, ticks => parseFloat(ticks) / 100)); };
    lister.stdout.on('data', read);
    lister.on('close', gone);
    lister.stdin.write('\n');
  });
}

/** Linux's `ps` counts CPU time in whole seconds, too coarse between two samples: the kernel's own count. */
function linuxSeconds(pid) {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' '); // from the third one
    return (Number(fields[11]) + Number(fields[12])) / 100;
  } catch { return 0; } // it just ended
}

function parse(out, time) {
  const all = new Map();
  for (const line of out.split('\n')) {
    const m = line.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/);
    if (m) all.set(Number(m[1]), { pid: Number(m[1]), ppid: Number(m[2]), kb: Number(m[3]), cpu: time(m[4]), born: Number(m[4].split('/')[1] ?? 0), command: m[5] });
  }
  return all;
}

/** `roots` and everything they started. Windows keeps the number of a parent that ended, and gives it to another
 *  program: a process older than its parent isn't its child. */
function tree(all, roots) {
  const children = new Map();
  for (const p of all.values()) {
    if (p.born >= (all.get(p.ppid)?.born ?? 0)) (children.get(p.ppid) ?? children.set(p.ppid, []).get(p.ppid)).push(p);
  }
  const mine = new Map();
  const walk = pid => {
    if (mine.has(pid) || !all.has(pid)) return;
    mine.set(pid, all.get(pid));
    for (const child of children.get(pid) ?? []) walk(child.pid);
  };
  roots.forEach(walk);
  return [...mine.values()];
}

function processes() {
  if (WINDOWS) return windowsProcesses();
  return new Promise(resolve => {
    execFile('ps', ['-A', '-o', 'pid=,ppid=,rss=,time=,command='], { maxBuffer: 16 * 1024 * 1024 }, (err, out) => {
      resolve(err ? null : parse(out, seconds));
    });
  });
}

/** A short name: the extension a process comes from, else its program. */
function nameOf(command, extensionsDir) {
  const at = command.indexOf(extensionsDir);
  if (at >= 0) return command.slice(at + extensionsDir.length + 1).split(/[\\/]/)[0].replace(/-\d+\.\d+\.\d+.*$/, '');
  const program = path.basename(command.split(' ')[0]);
  return command.includes('bootstrap-exthost') ? 'extension host' : program;
}

const size = kb => (kb >= 1024 * 1024 ? `${(kb / 1024 / 1024).toFixed(1)} GB` : `${Math.round(kb / 1024)} MB`);
// Padded with figure spaces to a constant length, so the items beside it don't move as the numbers change.
const PAD = '\u2007';
const pad = (text, length) => text.padStart(length, PAD);
// One unit, so it doesn't switch between MB and GB either.
const shortSize = kb => `${pad((kb / 1024 / 1024).toFixed(2), 5)} GB`;

exports.parse = parse;
exports.tree = tree;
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
    const mine = tree(all, roots);
    if (process.platform === 'linux') for (const p of mine) p.cpu = linuxSeconds(p.pid);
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
  ctx.subscriptions.push(item, { dispose: () => { clearTimeout(timer); lister?.kill(); } });
  return { last: () => last && { ...last, text: item.text } };
};
