// The project's formatter over the user's. The user settings name a formatter for each file type; when the project uses
// another one, devkit says so and offers to set it for the project (its .vscode/settings.json, which outranks the user
// settings). When the project configures several for the same file types, only one can run: devkit says so and offers the
// user's own first when it is among them, else the choice. It writes nothing without an answer, and never touches a file
// type the project already sets.
const vscode = require('vscode');
const fs = require('fs');
const path = require('path');
const pyformat = require('./pyformat');

const JS = ['javascript', 'javascriptreact', 'typescript', 'typescriptreact', 'json', 'jsonc'];
const WEB = [...JS, 'json5', 'css', 'scss', 'less', 'html', 'vue', 'graphql'];

// How to run a detected formatter in the editor: its extension, and the file types that extension formats (extensions
// don't declare them). Detection itself is formatly's and pyformat's.
const EDITOR = {
  biome: { label: 'Biome', extension: 'biomejs.biome', languages: [...JS, 'css', 'graphql'] },
  deno: { label: 'Deno', extension: 'denoland.vscode-deno', languages: [...JS, 'markdown'] },
  oxfmt: { label: 'oxfmt', extension: 'oxc.oxc-vscode', languages: [...WEB, 'mdx', 'markdown', 'yaml', 'toml'] },
  prettier: { label: 'Prettier', extension: 'esbenp.prettier-vscode', languages: [...WEB, 'handlebars', 'mdx', 'markdown', 'yaml'] },
  ruff: { label: 'Ruff', extension: 'charliermarsh.ruff', languages: ['python'] },
  black: { label: 'Black', extension: 'ms-python.black-formatter', languages: ['python'] },
  yapf: { label: 'yapf', extension: 'eeyore.yapf', languages: ['python'] },
  autopep8: { label: 'autopep8', extension: 'ms-python.autopep8', languages: ['python'] },
};
const NAMES = { javascript: 'JavaScript', typescript: 'TypeScript', json: 'JSON', css: 'CSS', markdown: 'Markdown', yaml: 'YAML', toml: 'TOML', python: 'Python' };

const DECLINED = 'devkit.formattersDeclined';

/** `editor.defaultFormatter` of a file type: what the project sets, and what the user set. */
function setting(folder, languageId) {
  const s = vscode.workspace.getConfiguration('editor', { uri: folder.uri, languageId }).inspect('defaultFormatter');
  return {
    project: s.workspaceFolderLanguageValue ?? s.workspaceLanguageValue ?? s.workspaceFolderValue ?? s.workspaceValue,
    user: s.globalLanguageValue ?? s.globalValue,
  };
}

/** The formatters the project's own settings name: their extensions must be enabled here. */
exports.named = folder => {
  const known = new Set(Object.values(EDITOR).map(f => f.extension));
  const languages = new Set(Object.values(EDITOR).flatMap(f => f.languages));
  return [...new Set([...languages].map(l => setting(folder, l).project))].filter(id => known.has(id));
};

function json(root, name) {
  try { return Bun.JSONC.parse(fs.readFileSync(path.join(root, name), 'utf8')) ?? {}; } catch { return {}; }
}

/** formatly, which asks for the number of CPUs as it loads. FIXME(docs/rscode-issues.md #14): the extension host hides the
 * global Bun reads that from, so the call throws there; it gets an equivalent for the time of the load. */
function formatly() {
  const os = require('os');
  const original = os.availableParallelism;
  os.availableParallelism = () => os.cpus().length;
  try { return require('formatly'); } finally { os.availableParallelism = original; }
}

/** The JS/TS formatters the project configures, else the one its scripts run (formatly's rules). */
async function web(root) {
  const { formatters, resolveFormatter } = formatly();
  const files = fs.readdirSync(root);
  const manifest = files.includes('package.json') ? json(root, 'package.json') : null;
  let own = formatters.map(({ name, testers }) => ({
    name,
    source: files.find(file => testers.configFile.test(file)) ?? (manifest && testers.packageKey in manifest ? 'package.json' : undefined),
  })).filter(f => f.source);
  // Biome and Deno do more than format: Biome may have its formatter turned off, and next to another formatter Deno
  // counts only with its own `fmt` section.
  own = own.filter(f => f.name !== 'biome' || json(root, f.source).formatter?.enabled !== false);
  if (own.length > 1) own = own.filter(f => f.name !== 'deno' || json(root, f.source).fmt !== undefined);
  if (own.length || !manifest) return own; // formatly would go on to a package.json above the project
  const run = await resolveFormatter(root, { stopDirectory: root });
  return run && !files.some(file => run.testers.configFile.test(file)) ? [{ name: run.name, source: 'package.json' }] : [];
}

/** The questions to ask: { languages, choices, user }, one per set of file types with the same formatters. */
exports.differing = async folder => {
  const root = folder.uri.fsPath;
  const registered = new Set(await vscode.languages.getLanguages());
  const found = [...await web(root), ...pyformat.detect(root)];
  const usable = found.filter(f => EDITOR[f.name]).map(f => ({ ...f, ...EDITOR[f.name] }));
  const questions = new Map();
  for (const languageId of new Set(usable.flatMap(f => f.languages))) {
    const { project, user } = setting(folder, languageId);
    if (project !== undefined || !registered.has(languageId)) continue;
    const choices = usable.filter(f => f.languages.includes(languageId));
    if (choices.length === 1 && choices[0].extension === user) continue;
    // The user's own first.
    choices.sort((a, b) => (b.extension === user) - (a.extension === user));
    const key = choices.map(f => f.name).join();
    if (!questions.has(key)) questions.set(key, { key, choices, languages: [], user: undefined });
    const question = questions.get(key);
    question.languages.push(languageId);
    question.user ??= user;
  }
  const missing = found.filter(f => !EDITOR[f.name]).map(f => ({ key: f.name, missing: f.name }));
  // One formatter, for file types the user has none for: nothing of theirs to replace, nothing to ask.
  return [...missing, ...[...questions.values()].filter(q => q.choices.length > 1 || q.user)];
};

const label = extension => Object.values(EDITOR).find(f => f.extension === extension)?.label ?? extension;
const WRITES = "This writes the project's .vscode/settings.json.";

/** Asks one question. True when the project's settings changed. */
async function ask(folder, { key, missing, choices, languages, user }, ctx, log) {
  const declined = ctx.workspaceState.get(DECLINED, []);
  if (declined.includes(key)) return false;
  const remember = () => ctx.workspaceState.update(DECLINED, [...declined, key]);
  if (missing) {
    vscode.window.showInformationMessage(`devkit: this project formats with ${missing}, but no installed extension runs it. Your own formatters stay in use.`);
    await remember();
    return false;
  }
  const names = [...new Set(languages.map(l => NAMES[l]).filter(Boolean))];
  const types = names.join(', ') || languages.join(', ');
  const [first] = choices;
  let chosen;
  if (choices.length > 1) {
    const all = choices.map(f => `${f.label} (${f.source})`).join(' and ');
    const mine = first.extension === user;
    const items = choices.map(f => `Use ${f.label}`);
    const answer = await vscode.window.showWarningMessage(
      `This project configures ${all}. They are incompatible: each would reformat the other's ${types} files, so only one can run. `
      + `${mine ? `Your default is ${first.label}. Use it in this project?` : 'Which one should this project use?'} ${WRITES}`, ...items);
    chosen = choices[items.indexOf(answer)];
  } else {
    const use = `Use ${first.label} here`;
    const keep = 'Keep mine';
    const answer = await vscode.window.showInformationMessage(
      `This project formats with ${first.label} (${first.source}), but your setting for ${names[0] ?? languages[0]} is ${label(user)}. `
      + `Use ${first.label} in this project for ${types}? ${WRITES}`, use, keep);
    if (answer === keep) await remember();
    if (answer === use) chosen = first;
  }
  if (!chosen) return false; // closed without an answer: asked again at the next opening
  for (const languageId of languages) {
    await vscode.workspace.getConfiguration('editor', { uri: folder.uri, languageId })
      .update('defaultFormatter', chosen.extension, vscode.ConfigurationTarget.WorkspaceFolder, true);
  }
  log(`${folder.name}: ${chosen.label} set for ${languages.join(', ')}`);
  return true;
}

/** Asks each question; true when at least one was accepted. */
exports.propose = async (folder, questions, ctx, log) => {
  let changed = false;
  for (const question of questions) changed = await ask(folder, question, ctx, log) || changed;
  return changed;
};
