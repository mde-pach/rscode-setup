// Starts llama-server on demand, one model at a time, and stops it when idle or when the editor goes away.
const { spawn } = require('child_process');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const vscode = require('vscode');
const { find } = require('../../extension-shared/find');

const MODELS = {
  small: { label: 'Qwen2.5-Coder 1.5B', repo: 'ggml-org/Qwen2.5-Coder-1.5B-Q8_0-GGUF', can: ['infill'] },
  large: { label: 'Qwen2.5-Coder 3B', repo: 'ggml-org/Qwen2.5-Coder-3B-Q8_0-GGUF', can: ['infill'] },
  instruct: { label: 'Qwen3.5 2B', repo: 'unsloth/Qwen3.5-2B-GGUF:Q8_0', can: ['infill', 'tools'] },
};
// A model that works through tools needs room for the files and results it reads.
const TOOLS = ['--no-mmproj', '--reasoning', 'off', '-c', '16384'];

/** Every model the user can choose: ours, and those they added (devkit.models). */
const models = () => ({ ...MODELS, ...vscode.workspace.getConfiguration('devkit').get('models', {}) });

const gb = bytes => `${(bytes / 1e9).toFixed(1)} GB`;

const cacheFolder = repo => path.join(process.env.HF_HOME || path.join(os.homedir(), '.cache', 'huggingface'), 'hub', `models--${repo.split(':')[0].replaceAll('/', '--')}`);

/** Bytes on disk of a model in the Hugging Face cache, or 0. */
function downloaded(repo) {
  const blobs = path.join(cacheFolder(repo), 'blobs');
  try {
    return fs.readdirSync(blobs).reduce((sum, f) => sum + fs.statSync(path.join(blobs, f)).size, 0);
  } catch { return 0; }
}

function findBinary(configured) {
  if (!configured) return find('llama-server');
  return fs.existsSync(configured) ? configured : undefined;
}

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.unref();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });
}

// Windows has no signal to end a program by, nor `sh`: rscode's Bun runs llama-server, in a job of its own. Windows ends all
// of a job's programs with the last holder of it, which is that Bun: so whatever ends it, even killed, ends llama-server and
// what is between them (mise's shim starts the real one). It ends once its input closes: stop() closes it, and so does the
// end of the extension host.
const WINDOWS_WATCHDOG = `
const { spawn } = require('child_process');
const { dlopen, ptr } = require('bun:ffi');
const { symbols: win } = dlopen('kernel32.dll', {
  CreateJobObjectW: { args: ['ptr', 'ptr'], returns: 'ptr' },
  SetInformationJobObject: { args: ['ptr', 'i32', 'ptr', 'u32'], returns: 'i32' },
  GetCurrentProcess: { args: [], returns: 'ptr' },
  AssignProcessToJobObject: { args: ['ptr', 'ptr'], returns: 'i32' },
});
const limits = new Uint8Array(144); // JOBOBJECT_EXTENDED_LIMIT_INFORMATION
new DataView(limits.buffer).setUint32(16, 0x2000, true); // LimitFlags: JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
const job = win.CreateJobObjectW(null, null);
if (!win.SetInformationJobObject(job, 9, ptr(limits), limits.length) || !win.AssignProcessToJobObject(job, win.GetCurrentProcess())) {
  console.error('no job for llama-server: not started, as it could outlive the editor');
  process.exit(1);
}
const [bin, ...args] = process.argv.slice(1);
const child = spawn(bin, args, { stdio: ['ignore', 'ignore', 'inherit'], windowsHide: true });
child.on('error', err => { console.error(String(err)); process.exit(1); });
child.on('exit', code => process.exit(code ?? 1));
process.stdin.resume().on('end', () => process.exit(0));
`;

class Server {
  constructor(log) {
    this.log = log;
    this.child = undefined;
    this.port = undefined;
    this.model = undefined;
    this.ready = undefined;
    this.idleTimer = undefined;
    this.up = false; // answers
    this.onChange = () => {};
  }

  /** Resolves to the base URL once the server answers /health. */
  async ensure(model, binary, idleMinutes, spec = models()[model] || MODELS.small) {
    this.touch(idleMinutes);
    if (this.ready && this.model === model) return this.ready;
    this.stop();
    const bin = findBinary(binary);
    if (!bin) throw new Error('llama-server not found: run `mise use -g llama.cpp` or set devkit.completion.server');
    this.model = model;
    this.spec = spec;
    this.ready = (async () => {
      this.port = await freePort();
      const args = ['-hf', spec.repo, '--host', '127.0.0.1', '--port', String(this.port), '-c', '8192',
        '-ngl', '99', '--cache-reuse', '256', '--no-webui', '-np', '1', ...(spec.can.includes('tools') ? TOOLS : [])];
      // The shell wrapper kills llama-server when the extension host dies without deactivating (crash, kill -9),
      // so a model never stays in memory after the editor is gone.
      const script = `"$0" "$@" & child=$!; trap 'kill $child 2>/dev/null' EXIT TERM INT; ` +
        `while kill -0 ${process.pid} 2>/dev/null && kill -0 $child 2>/dev/null; do sleep 2; done`;
      this.child = process.platform === 'win32'
        ? spawn(process.execPath, ['-e', WINDOWS_WATCHDOG, bin, ...args], { stdio: ['pipe', 'ignore', 'pipe'], windowsHide: true, env: { ...process.env, BUN_OPTIONS: '' } })
        : spawn('/bin/sh', ['-c', script, bin, ...args], { stdio: ['ignore', 'ignore', 'pipe'] });
      this.child.stderr.on('data', d => this.log(String(d).trimEnd()));
      const { child } = this;
      child.on('exit', code => {
        this.log(`llama-server exited (${code})`);
        if (this.child !== child) return; // another model has taken its place
        this.child = undefined; this.ready = undefined; this.up = false; this.onChange();
      });
      const url = `http://127.0.0.1:${this.port}`;
      const deadline = Date.now() + 60 * 60 * 1000; // first use may download the model
      while (Date.now() < deadline) {
        if (!this.child) throw new Error('llama-server stopped while starting; see the devkit output channel');
        try { if ((await fetch(`${url}/health`)).ok) { this.up = true; this.onChange(); return url; } } catch { /* not listening yet */ }
        await new Promise(r => setTimeout(r, 250));
      }
      throw new Error('llama-server did not become ready in an hour');
    })();
    this.onChange();
    this.ready.catch(() => this.stop());
    return this.ready;
  }

  touch(idleMinutes) {
    clearTimeout(this.idleTimer);
    if (idleMinutes > 0) this.idleTimer = setTimeout(() => { this.log('idle: stopping llama-server'); this.stop(); }, idleMinutes * 60000);
  }

  stop() {
    clearTimeout(this.idleTimer);
    if (process.platform === 'win32') this.child?.stdin.end();
    else this.child?.kill('SIGTERM');
    this.child = undefined;
    this.ready = undefined;
    this.up = false;
    this.onChange();
  }
}

module.exports = { Server, cacheFolder, downloaded, findBinary, gb, models };
