// "Add a model…": the models of Hugging Face's catalogue that this machine can run. Memory comes from llama.cpp (what it
// may use on the graphics device), sizes from the files themselves, and what a model can do from trying it once downloaded.
const { execFile } = require('child_process');
const fs = require('fs');
const os = require('os');
const { promisify } = require('util');
const vscode = require('vscode');
const { downloaded, findBinary, gb } = require('./server');

const hub = () => process.env.HF_ENDPOINT || 'https://huggingface.co'; // the variable of Hugging Face's own tools
const PUBLISHER = 'ggml-org'; // llama.cpp's own, listed before anything is typed
const BYTES_PER_PARAMETER = 0.6; // of a 4-bit file, the smallest worth running
const CONTEXT = 1e9; // room for the conversation, next to the model
const SPARE_DISK = 1e9;

/** Bytes llama.cpp can use for a model here: the graphics device's, or the computer's memory without one. */
async function memory(binary) {
  const { stdout, stderr } = await promisify(execFile)(findBinary(binary), ['--list-devices']);
  const sizes = [...`${stdout}${stderr}`.matchAll(/\((\d+) MiB, \d+ MiB free\)/g)].map(m => Number(m[1]) * 2 ** 20);
  return Math.max(...sizes, 0) || os.totalmem();
}

/** How a file of `size` bytes fits: with half of the memory left for everything else, just, or not at all. */
function fit(size, usable) {
  const needed = size + CONTEXT;
  if (needed <= usable / 2) return 'good';
  return needed <= usable ? 'tight' : 'no';
}

/** A repository's model files, best quality first; without its image parts and the files split in several. */
const modelFiles = tree => tree.filter(f => /\.gguf$/i.test(f.path) && !/mmproj|mtp|imatrix|-\d{5}-of-\d{5}/i.test(f.path))
  .map(f => ({ path: f.path, size: f.size, quant: /(?:^|[-._])((?:UD-)?(?:I?Q\d\w*|BF16|F16|F32))\.gguf$/i.exec(f.path)?.[1] }))
  .filter(f => f.quant).sort((a, b) => b.size - a.size);

async function get(path) {
  const response = await fetch(hub() + path, { signal: AbortSignal.timeout(15000) });
  if (!response.ok) throw new Error(`Hugging Face answered ${response.status}`);
  return response.json();
}

async function search(text, usable) {
  const query = new URLSearchParams({ filter: 'gguf', sort: 'downloads', direction: '-1', limit: '40',
    num_parameters: `max:${Math.floor(usable / BYTES_PER_PARAMETER / 1e9)}B`, ...(text ? { search: text } : { author: PUBLISHER }) });
  for (const field of ['gguf', 'downloads', 'createdAt']) query.append('expand[]', field);
  // A model without a chat template only completes code; the others must be able to call tools.
  return (await get(`/api/models?${query}`)).filter(m => m.gguf?.total > 1e8 && (/tools/.test(m.gguf.chat_template) || /coder|code|fim/i.test(m.id)));
}

const FITS = { good: '$(check) fits well', tight: '$(warning) tight: close other apps', no: '$(x) too big' };

function pickModel(usable) {
  return new Promise(resolve => {
    const pick = vscode.window.createQuickPick();
    pick.title = `Add a model (this machine runs up to ${gb(usable)})`;
    pick.placeholder = 'Search Hugging Face, or pick one published by llama.cpp';
    pick.matchOnDescription = true;
    let timer;
    let asked = 0;
    const load = async text => {
      const mine = ++asked;
      pick.busy = true;
      try {
        const found = await search(text, usable);
        if (mine !== asked) return;
        pick.items = found.filter(m => fit(m.gguf.total * BYTES_PER_PARAMETER, usable) !== 'no').map(m => ({ label: m.id.split('/')[1].replace(/-GGUF$/i, ''), description: m.id.split('/')[0], id: m.id, alwaysShow: true,
          detail: `${FITS[fit(m.gguf.total * BYTES_PER_PARAMETER, usable)]} · from about ${gb(m.gguf.total * BYTES_PER_PARAMETER)} · ${m.createdAt.slice(0, 7)} · ${m.downloads.toLocaleString('en')} downloads` }));
      } catch (err) {
        if (mine === asked) pick.items = [{ label: `$(error) ${err.message}`, alwaysShow: true }];
      } finally {
        if (mine === asked) pick.busy = false;
      }
    };
    pick.onDidChangeValue(text => { clearTimeout(timer); timer = setTimeout(() => load(text.trim()), 300); });
    pick.onDidAccept(() => { const [item] = pick.selectedItems; if (item?.id) { resolve(item.id); pick.hide(); } });
    pick.onDidHide(() => { clearTimeout(timer); asked++; resolve(undefined); pick.dispose(); });
    pick.show();
    load('');
  });
}

async function pickFile(repo, usable) {
  const files = modelFiles(await get(`/api/models/${repo}/tree/main?recursive=true`));
  const { bavail, bsize } = await fs.promises.statfs(os.homedir());
  const free = bavail * bsize;
  const runnable = files.filter(f => fit(f.size, usable) !== 'no');
  const best = runnable.find(f => fit(f.size, usable) === 'good' && f.size + SPARE_DISK < free);
  const items = runnable.map(f => {
    const room = f.size + SPARE_DISK < free;
    return { file: f, room, label: `${f.quant} · ${gb(f.size)}`, description: f === best ? 'recommended' : '',
      detail: room ? FITS[fit(f.size, usable)] : `$(x) not enough disk space: ${gb(free)} free` };
  }).sort((a, b) => (b.file === best) - (a.file === best));
  if (!items.length) throw new Error(`no version of ${repo} fits this machine`);
  const picked = await vscode.window.showQuickPick(items, { title: `${repo}: which version to download? Larger is better and slower.` });
  if (picked && !picked.room) throw new Error(`not enough disk space: ${gb(free)} free, ${gb(picked.file.size)} needed`);
  return picked?.file;
}

/** What a running model can do: fill in code, and call a tool when asked to. */
async function abilities(url) {
  const post = async (path, body) => {
    const r = await fetch(url + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(60000) });
    return r.ok ? r.json() : undefined;
  };
  const can = [];
  if ((await post('/infill', { input_prefix: 'def add(a, b):\n    return ', input_suffix: '\n', n_predict: 8, temperature: 0 }))?.content?.includes('a + b')) can.push('infill');
  const tool = { type: 'function', function: { name: 'read', description: 'Read a file', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } } };
  const answer = await post('/v1/chat/completions', { messages: [{ role: 'user', content: 'Read the file app.py with the read tool.' }], tools: [tool], temperature: 0, max_tokens: 200 });
  if (answer?.choices[0].message.tool_calls?.[0]?.function.name === 'read') can.push('tools');
  return can;
}

/** The model the user picked, downloaded and tried: { id, label, repo, can }. */
async function add(server, limits) {
  const usable = await memory(limits.server);
  const repo = await pickModel(usable);
  const file = repo && await pickFile(repo, usable);
  if (!file) return undefined;
  const id = `${repo}:${file.quant}`;
  const label = `${repo.split('/')[1].replace(/-GGUF$/i, '')} ${file.quant}`;
  const spec = { label, repo: id, can: ['tools'] };
  const options = { location: vscode.ProgressLocation.Notification, title: `devkit: downloading ${label}`, cancellable: true };
  return vscode.window.withProgress(options, async (progress, token) => {
    const before = downloaded(id);
    const timer = setInterval(() => progress.report({ message: `${gb(Math.max(0, downloaded(id) - before))} of ${gb(file.size)}` }), 1000);
    token.onCancellationRequested(() => server.stop());
    try {
      const url = await server.ensure(id, limits.server, limits.idleMinutes, spec);
      clearInterval(timer);
      progress.report({ message: 'trying it' });
      return { id, ...spec, can: await abilities(url) };
    } catch (err) {
      if (token.isCancellationRequested) return undefined;
      throw err;
    } finally {
      clearInterval(timer);
    }
  });
}

module.exports = { abilities, add, fit, memory, modelFiles, search };
