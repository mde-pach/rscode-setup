// Format on save and each linter, switched off per project and per language, from the `{}` next to the language in
// the status bar. Saved in the project's .vscode/settings.json:
// - format: rscode's own `"[language]": { "editor.formatOnSave": false }`, which devkit's save-time fixers follow too,
//   with the whitespace rscode changes on save (`files.trimTrailingWhitespace`, `trimFinalNewlines`, `insertFinalNewline`);
// - linters: `devkit.lintOff`, `{ language: [extension ids] }`. The problems those extensions report for files of that
//   language are kept from rscode: this extension starts before them and hands each one a diagnostic collection that
//   holds them back (rust-analyzer's are compile errors, not lint: it isn't offered).
// While something is off for the active file's language, an item right after the language says what.
const path = require('path');

const SETTING = 'lintOff';
const NOT_LINT = new Set(['rust-lang.rust-analyzer']);
const FORMAT = [['editor', 'formatOnSave'], ['files', 'trimTrailingWhitespace'], ['files', 'trimFinalNewlines'], ['files', 'insertFinalNewline']];
const PRIORITY = 100.099995; // after rscode's language entry (100.1), before the Python environment (100.09999)

const collections = []; // { id: extension id, shown: real collection, all: Map uri string -> [uri, diagnostics] }
let lintOff = () => false;
let changed = () => {};

/** A collection that keeps every diagnostic for its extension, and passes rscode those of languages not switched off. */
function holdBack(id, real) {
  const all = new Map();
  const entry = { id, real, all };
  collections.push(entry);
  const show = (key) => {
    const [uri, diagnostics] = all.get(key);
    real.set(uri, lintOff(id, uri) ? [] : diagnostics);
  };
  const wrapper = {
    get name() { return real.name; },
    set(target, diagnostics) {
      const merged = new Map(); // `set(entries)`: an uri's entries add up, `undefined` empties it
      for (const [uri, list] of Array.isArray(target) ? target : [[target, diagnostics]]) {
        const key = uri.toString();
        const before = merged.get(key)?.[1] ?? [];
        merged.set(key, [uri, list === undefined || list === null ? [] : Array.isArray(target) ? [...before, ...list] : [...list]]);
      }
      for (const [key, value] of merged) { all.set(key, value); show(key); }
      changed();
    },
    delete(uri) { all.delete(uri.toString()); real.delete(uri); changed(); },
    clear() { all.clear(); real.clear(); changed(); },
    forEach(callback, thisArg) { for (const [uri, list] of all.values()) callback.call(thisArg, uri, list, wrapper); },
    get(uri) { return all.get(uri.toString())?.[1]; },
    has(uri) { return all.has(uri.toString()); },
    dispose() { collections.splice(collections.indexOf(entry), 1); real.dispose(); changed(); },
    [Symbol.iterator]: function* () { yield* all.values(); },
  };
  return wrapper;
}

/** The `vscode` object an extension gets: changes to it reach that extension only. */
function apiOf(extension) {
  return require('module')._load('vscode', { filename: path.join(extension.extensionPath, 'package.json') }, false);
}

/** A setting's value in the folder's own .vscode/settings.json. On Windows rscode only gives it as the workspace's, which is
 *  the same file unless a .code-workspace is open (docs/rscode-issues.md #22). */
function ofFolder(vscode, set) {
  return set?.workspaceFolderValue ?? (vscode.workspace.workspaceFile ? undefined : set?.workspaceValue);
}

/** A file's language from the languages the extensions declare (most files with problems aren't open). */
function languageTable(vscode) {
  const byName = new Map();
  const byExtension = new Map();
  for (const extension of vscode.extensions.all) {
    for (const language of extension.packageJSON?.contributes?.languages ?? []) {
      for (const name of language.filenames ?? []) byName.set(name.toLowerCase(), language.id);
      for (const ext of language.extensions ?? []) byExtension.set(ext.toLowerCase(), language.id);
    }
  }
  return uri => {
    const open = vscode.workspace.textDocuments.find(d => d.uri.toString() === uri.toString());
    if (open) return open.languageId;
    const base = path.basename(uri.path).toLowerCase();
    if (byName.has(base)) return byName.get(base);
    for (let dot = base.indexOf('.'); dot >= 0; dot = base.indexOf('.', dot + 1)) {
      const language = byExtension.get(base.slice(dot));
      if (language) return language;
    }
    return undefined;
  };
}

exports.register = (ctx, vscode) => {
  const own = new Set(['a-devkit.early']);
  for (const extension of vscode.extensions.all) {
    if (own.has(extension.id) || NOT_LINT.has(extension.id)) continue;
    const { languages } = apiOf(extension);
    const create = languages.createDiagnosticCollection;
    languages.createDiagnosticCollection = (...args) => holdBack(extension.id, create.apply(languages, args));
  }

  const languageOf = languageTable(vscode);
  const offFor = uri => vscode.workspace.getConfiguration('devkit', uri).get(SETTING) ?? {};
  lintOff = (id, uri) => (offFor(uri)[languageOf(uri)] ?? []).includes(id);

  /** For the active file: its language, its linters (the extensions that reported on files of that language), what's off. */
  const state = () => {
    const document = vscode.window.activeTextEditor?.document;
    if (!document || document.uri.scheme !== 'file' || !vscode.workspace.getWorkspaceFolder(document.uri)) return undefined;
    const language = document.languageId;
    const tools = [...new Set(collections.filter(c => [...c.all.values()].some(([uri]) => languageOf(uri) === language)).map(c => c.id))].sort();
    const off = (offFor(document.uri)[language] ?? []).filter(id => tools.includes(id));
    const format = vscode.workspace.getConfiguration('editor', document).get('formatOnSave') !== false;
    return { document, language, tools, off, format };
  };

  const label = id => vscode.extensions.getExtension(id)?.packageJSON?.displayName ?? id;

  const status = vscode.languages.createLanguageStatusItem('a-devkit.early.toggles', { scheme: 'file' });
  status.name = 'Format and lint';
  const indicator = vscode.window.createStatusBarItem('a-devkit.early.togglesOff', vscode.StatusBarAlignment.Right, PRIORITY);
  indicator.name = 'Format or lint off';
  indicator.command = 'a-devkit.early.toggles';
  const refresh = () => {
    const s = state();
    if (!s) { status.text = ''; indicator.hide(); return; }
    const lint = s.tools.length ? `lint ${s.tools.length - s.off.length}/${s.tools.length}` : 'no linter';
    status.text = `Format on save ${s.format ? 'on' : 'off'} · ${lint}`;
    status.detail = s.off.length ? `off: ${s.off.map(label).join(', ')}` : undefined;
    status.command = { title: 'Change', command: 'a-devkit.early.toggles' };
    const parts = [];
    if (!s.format) parts.push('format');
    if (s.off.length) parts.push(`lint ${s.off.length}/${s.tools.length}`);
    const all = !s.format && s.tools.length && s.off.length === s.tools.length;
    indicator.text = `$(circle-slash) ${all ? 'all off' : parts.join(' · ')}`;
    indicator.tooltip = `${s.language} in this project: ${[!s.format && 'format on save', ...s.off.map(label)].filter(Boolean).join(', ')} off`;
    if (parts.length) indicator.show(); else indicator.hide();
  };
  let timer;
  changed = () => { clearTimeout(timer); timer = setTimeout(refresh, 100); };

  /** Switches format on save (`format`) or a linter (its extension id) on or off for the active file's language. */
  const set = async (what, on) => {
    const s = state();
    if (!s) return;
    if (what === 'format') {
      // The formatter, and the whitespace rscode changes on save: all left as they are for this language.
      const scope = { uri: s.document.uri, languageId: s.language };
      for (const [section, key] of FORMAT) {
        const config = vscode.workspace.getConfiguration(section, scope);
        await config.update(key, on ? undefined : false, vscode.ConfigurationTarget.WorkspaceFolder, true);
        if (on && key === 'formatOnSave' && vscode.workspace.getConfiguration(section, s.document).get(key) === false) {
          await config.update(key, true, vscode.ConfigurationTarget.WorkspaceFolder, true);
        }
      }
    } else {
      const config = vscode.workspace.getConfiguration('devkit', s.document.uri);
      const current = ofFolder(vscode, config.inspect(SETTING)) ?? {};
      const list = new Set(current[s.language] ?? []);
      if (on) list.delete(what); else list.add(what);
      const next = { ...current, [s.language]: [...list].sort() };
      if (!next[s.language].length) delete next[s.language];
      await config.update(SETTING, Object.keys(next).length ? next : undefined, vscode.ConfigurationTarget.WorkspaceFolder);
    }
  };

  const pick = async () => {
    const s = state();
    if (!s) return;
    const items = [
      { label: 'Format on save', id: 'format', picked: s.format },
      ...s.tools.map(id => ({ label: label(id), description: 'lint', id, picked: !s.off.includes(id) })),
    ];
    const chosen = await vscode.window.showQuickPick(items, { canPickMany: true, title: `${s.language} in this project: what runs` });
    if (!chosen) return;
    for (const item of items) {
      const on = chosen.includes(item);
      if (on !== item.picked) await set(item.id, on);
    }
  };

  ctx.subscriptions.push(
    status,
    indicator,
    { dispose: () => clearTimeout(timer) },
    vscode.commands.registerCommand('a-devkit.early.toggles', pick),
    vscode.commands.registerCommand('a-devkit.early.setToggle', set),
    vscode.window.onDidChangeActiveTextEditor(changed),
    vscode.workspace.onDidChangeConfiguration(e => {
      if (e.affectsConfiguration('devkit.lintOff')) for (const c of collections) for (const key of c.all.keys()) {
        const [uri, list] = c.all.get(key);
        c.real.set(uri, lintOff(c.id, uri) ? [] : list);
      }
      changed();
    }),
  );
  refresh();
  return { state: () => { const s = state(); return s && { language: s.language, tools: s.tools, off: s.off, format: s.format, status: status.text, indicator: indicator.text, shown: indicator._visible === true }; } };
};
exports.ofFolder = ofFolder;
