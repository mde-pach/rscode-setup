// On-demand completion: Tab (or Alt+Tab) asks the local model, an inline loader shows while it works,
// and the answer streams in as ghost text that Tab accepts and Escape or typing cancels.
const vscode = require('vscode');
const { Models, modelFor } = require('./models');
const { Server } = require('./server');

const PREFIX_LINES = 200;
const SUFFIX_LINES = 60;
const LOADER = ['·', '··', '···'];

class Completion {
  constructor(ctx, log) {
    this.log = log;
    this.server = new Server(log);
    this.session = undefined; // { doc, version, pos, text, abort, done, shown, error }
    this.history = []; // finished sessions, for tests and diagnostics
    this.hintTimer = undefined;
    this.loaderTimer = undefined;
    this.hint = vscode.window.createTextEditorDecorationType({
      after: { contentText: ' ⇥', color: new vscode.ThemeColor('editorGhostText.foreground'), fontStyle: 'normal' },
    });
    this.loader = vscode.window.createTextEditorDecorationType({
      after: { color: new vscode.ThemeColor('editorGhostText.foreground') },
    });
    this.models = new Models(ctx, this.server, log);
    ctx.subscriptions.push(
      this.hint, this.loader, { dispose: () => this.server.stop() },
      vscode.languages.registerInlineCompletionItemProvider({ pattern: '**' }, { provideInlineCompletionItems: (d, p) => this.provide(d, p) }),
      vscode.commands.registerCommand('devkit.complete', () => this.start()),
      vscode.commands.registerCommand('devkit.cancel', () => this.cancel('escape')),
      vscode.commands.registerCommand('devkit._state', () => this.state()),
      vscode.window.onDidChangeTextEditorSelection(e => this.onSelection(e)),
      vscode.workspace.onDidChangeTextDocument(e => this.onEdit(e)),
      vscode.window.onDidChangeActiveTextEditor(() => this.cancel('editor-changed')),
    );
    this.onSelection({ textEditor: vscode.window.activeTextEditor });
  }

  config() {
    const c = vscode.workspace.getConfiguration('devkit.completion');
    return { model: modelFor('completion'), hint: c.get('hint', true), maxLines: c.get('maxLines', 30),
      idleMinutes: c.get('idleMinutes', 15), server: c.get('server', '') };
  }

  renderStatus() {
    this.models.busy = Boolean(this.session && !this.session.done);
    this.models.render();
  }

  /** Tab triggers only after code on the line: in the indentation Tab must keep indenting. */
  canComplete(editor) {
    if (!editor || editor.selections.length !== 1 || !editor.selection.isEmpty) return false;
    const pos = editor.selection.active;
    return editor.document.lineAt(pos.line).text.slice(0, pos.character).trim() !== '';
  }

  onSelection(e) {
    const editor = e.textEditor;
    const can = this.canComplete(editor);
    vscode.commands.executeCommand('setContext', 'devkit.canComplete', can);
    if (this.session && !this.session.done && editor && !editor.selection.active.isEqual(this.session.pos)) this.cancel('moved');
    clearTimeout(this.hintTimer);
    if (editor) editor.setDecorations(this.hint, []);
    if (!can || !this.config().hint || (this.session && !this.session.done)) return;
    const pos = editor.selection.active;
    if (pos.character !== editor.document.lineAt(pos.line).text.length) return; // only at end of line, never over text
    this.hintTimer = setTimeout(() => {
      if (vscode.window.activeTextEditor === editor && editor.selection.active.isEqual(pos) && !this.session?.shown) {
        editor.setDecorations(this.hint, [new vscode.Range(pos, pos)]);
      }
    }, 600);
  }

  onEdit(e) {
    const s = this.session;
    if (!s || e.document !== s.doc || e.contentChanges.length === 0) return;
    // Any edit ends the session: either the ghost text was accepted, or the user typed something else.
    const accepted = s.shown && e.contentChanges.some(c => c.text && s.text.startsWith(c.text));
    this.cancel(accepted ? 'accepted' : 'typed');
  }

  async start() {
    const editor = vscode.window.activeTextEditor;
    if (!editor) return;
    this.cancel('restarted');
    const doc = editor.document;
    const pos = editor.selection.active;
    const abort = new AbortController();
    const s = { doc, version: doc.version, pos, text: '', abort, done: false, shown: false, error: undefined,
      started: Date.now(), firstTokenMs: undefined, model: this.config().model, triggers: 0 };
    this.session = s;
    vscode.commands.executeCommand('setContext', 'devkit.busy', true);
    editor.setDecorations(this.hint, []);
    this.showLoader(editor, pos);
    this.renderStatus();
    try {
      await this.stream(s, editor);
    } catch (err) {
      if (!abort.signal.aborted) {
        s.error = String(err && err.message || err);
        this.log(`completion failed: ${s.error}`);
        vscode.window.setStatusBarMessage(`devkit: ${s.error}`, 5000);
      }
    } finally {
      if (this.session === s) this.finish(s);
    }
  }

  async stream(s, editor) {
    const cfg = this.config();
    const url = await this.server.ensure(cfg.model, cfg.server, cfg.idleMinutes);
    if (s.abort.signal.aborted) return;
    const { doc, pos } = s;
    const first = Math.max(0, pos.line - PREFIX_LINES);
    const last = Math.min(doc.lineCount - 1, pos.line + SUFFIX_LINES);
    const prefix = doc.getText(new vscode.Range(first, 0, pos.line, pos.character));
    const suffix = doc.getText(new vscode.Range(pos.line, pos.character, last, doc.lineAt(last).text.length));
    const indent = doc.lineAt(pos.line).firstNonWhitespaceCharacterIndex;
    const res = await fetch(`${url}/infill`, {
      method: 'POST',
      signal: s.abort.signal,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        input_prefix: prefix, input_suffix: suffix, input_extra: [],
        n_predict: 64 * cfg.maxLines, n_indent: indent, temperature: 0, cache_prompt: true, stream: true,
        t_max_predict_ms: 15000,
      }),
    });
    if (!res.ok) throw new Error(`llama-server answered ${res.status}`);
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let pushedLines = 0;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let nl;
      while ((nl = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (!line.startsWith('data:')) continue;
        const chunk = JSON.parse(line.slice(5));
        s.text += chunk.content || '';
        if (s.firstTokenMs === undefined && s.text.trim()) s.firstTokenMs = Date.now() - s.started;
      }
      s.text = this.trim(s.text, cfg.maxLines, doc, pos);
      // rscode re-fetches inline completions only after a hide (same version and cursor are deduplicated), so
      // refresh once per completed line rather than per token, to keep the flicker low.
      const lines = s.text.split('\n').length;
      if (s.text.trim() && (!s.shown || lines > pushedLines)) { pushedLines = lines; this.push(s, editor); }
      if (lines > cfg.maxLines) { s.abort.abort(); break; }
    }
    s.text = s.text.replace(/\s+$/, '');
    this.push(s, editor);
  }

  /** Keeps whole lines up to maxLines and drops text the suffix already contains. */
  trim(text, maxLines, doc, pos) {
    let t = text.split('\n').slice(0, maxLines).join('\n');
    const rest = doc.lineAt(pos.line).text.slice(pos.character);
    if (rest.trim() && t.endsWith(rest)) t = t.slice(0, -rest.length);
    return t;
  }

  push(s, editor) {
    if (this.session !== s || !s.text.trim()) return;
    this.hideLoader(editor);
    if (s.shown) vscode.commands.executeCommand('editor.action.inlineSuggest.hide');
    s.shown = true;
    s.triggers++;
    vscode.commands.executeCommand('editor.action.inlineSuggest.trigger');
  }

  provide(doc, pos) {
    const s = this.session;
    if (!s || doc !== s.doc || doc.version !== s.version || !pos.isEqual(s.pos) || !s.text.trim()) return [];
    return [new vscode.InlineCompletionItem(s.text, new vscode.Range(pos, pos))];
  }

  showLoader(editor, pos) {
    let i = 0;
    const draw = () => editor.setDecorations(this.loader, [{ range: new vscode.Range(pos, pos),
      renderOptions: { after: { contentText: ` ${LOADER[i++ % LOADER.length]}` } } }]);
    draw();
    this.loaderTimer = setInterval(draw, 250);
  }

  hideLoader(editor) {
    clearInterval(this.loaderTimer);
    this.loaderTimer = undefined;
    if (editor) editor.setDecorations(this.loader, []);
  }

  finish(s) {
    s.done = true;
    s.ms = Date.now() - s.started;
    this.hideLoader(vscode.window.activeTextEditor);
    vscode.commands.executeCommand('setContext', 'devkit.busy', false);
    this.renderStatus();
  }

  cancel(reason) {
    const s = this.session;
    if (!s) return;
    if (!s.done) s.abort.abort();
    s.endReason = s.endReason || reason;
    this.finish(s);
    this.history.push(s);
    this.session = undefined;
    if (reason === 'escape') vscode.commands.executeCommand('editor.action.inlineSuggest.hide');
  }

  state() {
    const view = s => s && { text: s.text, done: s.done, shown: s.shown, error: s.error, ms: s.ms, firstTokenMs: s.firstTokenMs,
      endReason: s.endReason, triggers: s.triggers, model: s.model, line: s.pos.line, character: s.pos.character };
    return { session: view(this.session), history: this.history.map(view), serverModel: this.server.model,
      serverRunning: !!this.server.child, canComplete: this.canComplete(vscode.window.activeTextEditor) };
  }
}

module.exports = { Completion };
