// Fix on error, with the local completion model: a "✦ Fix" quick fix in the lightbulb, and the same fix proposed by
// itself when the cursor rests on an error line once the checkers have settled (Tab applies it, Escape dismisses).
// Only what the user asks for starts the model: the fix proposed by itself needs it running already, and doesn't put
// off its idle stop unless applied.
//
// The model refills the erroring lines (fill-in-the-middle) with three comment lines above them: the buggy code,
// the checker's message, and "Fixed line:". Measured on 12 type errors (Python/ty, TypeScript/tsrs, Rust/cargo check)
// with Qwen2.5-Coder 1.5B: 12/12 checked clean, each the expected fix; with only the message, 6/12 (it re-predicted
// the buggy line or deleted it).
const vscode = require('vscode');
const { modelFor } = require('./models');

const MAX_LINES = 4; // a diagnostic over more lines than this is not proposed: FIM rewrites spans, not functions
const COMMENT = { python: '#', shellscript: '#', yaml: '#', toml: '#', dockerfile: '#', ruby: '#', r: '#', sql: '--', lua: '--' };

class Fixer {
  constructor(ctx, log, completion) {
    this.log = log;
    this.completion = completion;
    this.cache = new Map(); // `${uri}@${version}:${line}:${message}` -> fix text
    this.proposal = undefined; // { editor, version, range, text }
    this.idleTimer = undefined;
    this.settledAt = new Map(); // uri -> last diagnostics change
    this.busy = false;
    this.skipped = undefined; // the last error line left alone because the model isn't running, for tests
    this.history = []; // proposals shown, for tests
    this.decoration = vscode.window.createTextEditorDecorationType({
      after: { color: new vscode.ThemeColor('editorGhostText.foreground'), margin: '0 0 0 2em' },
    });
    ctx.subscriptions.push(
      this.decoration,
      vscode.languages.registerCodeActionsProvider({ pattern: '**' }, { provideCodeActions: (d, r, c) => this.actions(d, c) },
        { providedCodeActionKinds: [vscode.CodeActionKind.QuickFix] }),
      vscode.commands.registerCommand('devkit.fixDiagnostic', (uri, line, endLine, message) => this.fixCommand(uri, line, endLine, message)),
      vscode.commands.registerCommand('devkit.applyFix', () => this.apply()),
      vscode.commands.registerCommand('devkit.dismissFix', () => this.dismiss()),
      vscode.commands.registerCommand('devkit._fixState', () => this.state()),
      vscode.languages.onDidChangeDiagnostics(e => this.onDiagnostics(e)),
      vscode.window.onDidChangeTextEditorSelection(e => this.schedule(e.textEditor)),
      vscode.workspace.onDidChangeTextDocument(e => { if (this.proposal && e.document === this.proposal.editor.document) this.dismiss(); }),
    );
  }

  idleMs() {
    return vscode.workspace.getConfiguration('devkit.fix').get('idleMs', 1500);
  }

  /** Errors only, each a span of at most MAX_LINES lines. */
  errors(diagnostics) {
    return diagnostics.filter(d => d.severity === vscode.DiagnosticSeverity.Error && d.range.end.line - d.range.start.line < MAX_LINES);
  }

  actions(doc, context) {
    return this.errors(context.diagnostics).map(d => {
      const action = new vscode.CodeAction(`✦ Fix: ${d.message.split('\n')[0].slice(0, 60)}`, vscode.CodeActionKind.QuickFix);
      action.diagnostics = [d];
      // A command rather than an edit to resolve: rscode calls $resolveCodeAction without a cancellation token
      // (docs/rscode-issues.md #6), and the model's answer takes about a second.
      action.command = { command: 'devkit.fixDiagnostic', title: action.title, arguments: [doc.uri, d.range.start.line, d.range.end.line, d.message] };
      return action;
    });
  }

  async fixCommand(uri, line, endLine, message) {
    const doc = await vscode.workspace.openTextDocument(uri);
    const version = doc.version;
    const done = vscode.window.setStatusBarMessage('$(loading~spin) devkit: fixing…');
    try {
      const text = await this.compute(doc, line, endLine, message);
      if (doc.version !== version) return;
      if (text === undefined) { vscode.window.setStatusBarMessage('devkit: no fix found', 4000); return; }
      await this.replace(doc, line, endLine, text);
    } finally {
      done.dispose();
    }
  }

  /** The replacement text for lines line..endLine, or undefined when the model only repeats them. */
  async compute(doc, line, endLine, message, running) {
    const key = `${doc.uri}@${doc.version}:${line}:${message}`;
    if (this.cache.has(key)) return this.cache.get(key);
    const cfg = this.completion.config();
    const url = await (running || this.completion.server.ensure(modelFor('fix'), cfg.server, cfg.idleMinutes));
    const c = COMMENT[doc.languageId] || '//';
    const span = [];
    for (let i = line; i <= endLine; i++) span.push(doc.lineAt(i).text);
    const indentText = span[0].slice(0, doc.lineAt(line).firstNonWhitespaceCharacterIndex);
    const first = Math.max(0, line - 200);
    const last = Math.min(doc.lineCount - 1, endLine + 60);
    const before = doc.getText(new vscode.Range(first, 0, line, 0));
    const notes = [...span.map(s => `${c} Bug: ${s.trim()}`), `${c} Error: ${message.split('\n')[0]}`, `${c} Fixed line:`];
    const prefix = before + notes.map(n => indentText + n + '\n').join('') + indentText;
    const suffix = endLine + 1 < doc.lineCount ? doc.getText(new vscode.Range(endLine + 1, 0, last, doc.lineAt(last).text.length)) : '';
    const res = await fetch(`${url}/infill`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ input_prefix: prefix, input_suffix: suffix, input_extra: [], n_predict: 64 * MAX_LINES,
        n_indent: indentText.length, temperature: 0, cache_prompt: true, t_max_predict_ms: 10000 }),
    });
    if (!res.ok) throw new Error(`llama-server answered ${res.status}`);
    const out = (await res.json()).content || '';
    // Stop where the model starts repeating the code after the span.
    const next = suffix.split('\n').map(l => l.trim()).find(Boolean);
    const kept = [];
    for (const l of out.split('\n')) { if (next && l.trim() === next) break; kept.push(l); }
    const fixed = (indentText + kept.slice(0, MAX_LINES).join('\n').trimEnd().trimStart()).replace(/\s+$/, '');
    const result = fixed.trim() && fixed.trim() !== span.join('\n').trim() ? fixed : undefined;
    this.cache.set(key, result);
    return result;
  }

  async replace(doc, line, endLine, text) {
    const edit = new vscode.WorkspaceEdit();
    edit.replace(doc.uri, new vscode.Range(line, 0, endLine, doc.lineAt(endLine).text.length), text);
    await vscode.workspace.applyEdit(edit);
  }

  onDiagnostics(e) {
    for (const uri of e.uris) this.settledAt.set(uri.toString(), Date.now());
    const editor = vscode.window.activeTextEditor;
    if (editor && e.uris.some(u => u.toString() === editor.document.uri.toString())) this.schedule(editor);
  }

  /** Proposes a fix once the cursor and the file's diagnostics have both been still for idleMs. */
  schedule(editor) {
    clearTimeout(this.idleTimer);
    if (this.proposal && (editor !== this.proposal.editor || editor.selection.active.line !== this.proposal.range.start.line)) this.dismiss();
    const idle = this.idleMs();
    if (!editor || !idle || this.proposal) return;
    const since = this.settledAt.get(editor.document.uri.toString()) || 0;
    const wait = Math.max(idle, since + idle - Date.now());
    this.idleTimer = setTimeout(() => this.propose(editor).catch(err => this.log(`fix: ${err && err.message || err}`)), wait);
  }

  async propose(editor) {
    if (this.busy || vscode.window.activeTextEditor !== editor || this.completion.session) return;
    const doc = editor.document;
    const cursor = editor.selection.active.line;
    const settled = Date.now() - (this.settledAt.get(doc.uri.toString()) || 0) >= this.idleMs();
    if (!settled) { this.schedule(editor); return; }
    const d = this.errors(vscode.languages.getDiagnostics(doc.uri)).find(x => x.range.start.line <= cursor && cursor <= x.range.end.line);
    if (!d) return;
    const running = this.completion.server.ready;
    if (!running || this.completion.server.model !== modelFor('fix')) { this.skipped = { uri: doc.uri.toString(), line: d.range.start.line }; return; }
    const version = doc.version;
    this.busy = true;
    let text;
    try {
      text = await this.compute(doc, d.range.start.line, d.range.end.line, d.message, running);
    } finally {
      this.busy = false;
    }
    if (!text || doc.version !== version || vscode.window.activeTextEditor !== editor || editor.selection.active.line !== cursor) return;
    this.offer(editor, new vscode.Range(d.range.start.line, 0, d.range.end.line, doc.lineAt(d.range.end.line).text.length), text, d.message);
  }

  offer(editor, range, text, message) {
    this.proposal = { editor, version: editor.document.version, range, text, message };
    this.history.push({ line: range.start.line, text, message });
    const lines = text.trim().split('\n');
    const label = `✦ ${lines[0].trim()}${lines.length > 1 ? ' …' : ''}  ⇥`;
    editor.setDecorations(this.decoration, [{ range: new vscode.Range(range.end, range.end), renderOptions: { after: { contentText: label } } }]);
    vscode.commands.executeCommand('setContext', 'devkit.fixShown', true);
  }

  async apply() {
    const p = this.proposal;
    if (!p) return;
    this.dismiss();
    if (p.editor.document.version !== p.version) return;
    if (this.completion.server.ready) this.completion.server.touch(this.completion.config().idleMinutes);
    await this.replace(p.editor.document, p.range.start.line, p.range.end.line, p.text);
  }

  dismiss() {
    if (!this.proposal) return;
    this.proposal.editor.setDecorations(this.decoration, []);
    this.proposal = undefined;
    vscode.commands.executeCommand('setContext', 'devkit.fixShown', false);
  }

  state() {
    return { shown: this.proposal && { line: this.proposal.range.start.line, text: this.proposal.text }, history: this.history, skipped: this.skipped };
  }
}

module.exports = { Fixer };
