// "Run Test | Debug Test" above each test, as rust-analyzer and the Go extension show them, and the test's name
// underlined in green or red after a run. The run icon beside the line can't be clicked in rscode where breakpoints can be
// set: the breakpoint hint takes its place under the pointer, and the click adds a breakpoint (docs/rscode-issues.md #17).
// A code lens is drawn in the editor's one lens color, so its result shows on the name, under the link.
//
// FIXME(docs/rscode-issues.md #17): drop the lenses once rscode's run icon can be clicked; keep the underline only if
// the owner still wants it then.
const lazytests = require('./lazytests');

const GROUP_RUN = 2;
const FIX = 'a-devkit.early.fixWithClaude';
const GROUP_DEBUG = 4;
const REFRESH_MS = 200;
const underlined = new Map(); // uri -> { passed, failed }: the ranges underlined, as [line, column, line, column]

// The test tools give a test's line as of the last save (pytest discovers again then): edits since move it here.
const moved = new Map(); // uri -> Map(item -> { base: the tool's line, line: where it is now })

/** The test's first line now: the tool's line, moved by the edits since the tool gave it. */
function startLine(document, item) {
  const base = item.range.start.line;
  const entries = moved.get(document.uri.toString()) ?? moved.set(document.uri.toString(), new Map()).get(document.uri.toString());
  let entry = entries.get(item);
  if (!entry || entry.base !== base) entries.set(item, (entry = { base, line: base }));
  return Math.min(entry.line, document.lineCount - 1);
}

/** Moves the known test lines of `document` by `changes` (one edit's, each against the text before it). */
function follow(document, changes) {
  const entries = moved.get(document.uri.toString());
  if (!entries) return false;
  for (const entry of entries.values()) {
    for (const { range, text } of changes) {
      const added = text.split('\n').length - 1;
      const delta = added - (range.end.line - range.start.line);
      // Lines inserted at the very start of the test's line push it down too.
      const before = range.end.line < entry.line || (range.isEmpty && range.start.line === entry.line && range.start.character === 0 && added > 0);
      if (before) entry.line += delta;
      else if (range.start.line < entry.line) entry.line = range.start.line; // its line was deleted: where the deletion was
    }
  }
  return true;
}

/** The range of the test's name on its line, or near it (pytest's range can start at a decorator). */
function nameRange(document, item) {
  const name = item.label.replace(/\[.*$/, '');
  const start = startLine(document, item);
  for (let line = start; line < Math.min(start + 10, document.lineCount); line++) {
    const column = document.lineAt(line).text.indexOf(name);
    if (column >= 0) return { line, column, length: name.length };
  }
  return null;
}

exports.register = (ctx, vscode) => {
  const lenses = new vscode.EventEmitter();
  const style = color => vscode.window.createTextEditorDecorationType({
    borderStyle: 'solid',
    borderWidth: '0 0 2px 0',
    borderColor: new vscode.ThemeColor(color),
  });
  const underline = { passed: style('testing.iconPassed'), failed: style('testing.iconFailed') };

  const decorate = editors => {
    for (const editor of editors) {
      if (editor.document.uri.scheme !== 'file') continue;
      const tests = lazytests.testsIn(editor.document.uri);
      for (const [state, type] of Object.entries(underline)) {
        const ranges = tests.filter(t => t.state === state && !t.item.children.size).flatMap(({ item }) => {
          const at = nameRange(editor.document, item);
          return at ? [new vscode.Range(at.line, at.column, at.line, at.column + at.length)] : [];
        });
        editor.setDecorations(type, ranges);
        const shown = underlined.get(editor.document.uri.toString()) ?? { passed: [], failed: [] };
        shown[state] = ranges.map(r => [r.start.line, r.start.character, r.end.line, r.end.character]);
        underlined.set(editor.document.uri.toString(), shown);
      }
    }
  };

  let timer;
  lazytests.onChange(() => {
    clearTimeout(timer);
    timer = setTimeout(() => { lenses.fire(); decorate(vscode.window.visibleTextEditors); }, REFRESH_MS);
  });

  // Claude Code's own "Fix with Claude Code" of a failed test's message, shown under the same settings it shows it.
  const fixable = () => {
    const claude = vscode.workspace.getConfiguration('claudeCode');
    return Boolean(vscode.extensions.getExtension('anthropic.claude-code')) && claude.get('showFixActions', true) && !claude.get('useTerminal', false);
  };
  const fix = id => {
    for (const editor of vscode.window.visibleTextEditors) {
      const found = lazytests.testsIn(editor.document.uri).find(t => t.id === id);
      if (found?.message) return vscode.commands.executeCommand('claude-vscode.fixTestFailure', { test: found.item, message: found.message });
    }
    return vscode.window.showInformationMessage('Run this test again: its failure is no longer known.');
  };
  // The run's test in the Test Explorer, without leaving the editor: where it sits, and its neighbours to run.
  lazytests.onStart(test => vscode.commands.executeCommand('_revealTestInExplorer', lazytests.fullId(test), false).then(undefined, () => {}));

  // The result's card over the underlined name, as a problem's card over its squiggle.
  const card = ({ item, id, state, message, duration }) => {
    const text = message && (typeof message.message === 'string' ? message.message : message.message?.value);
    const md = new vscode.MarkdownString(undefined, true);
    md.isTrusted = { enabledCommands: ['vscode.runTestsById', FIX] };
    const took = typeof duration === 'number' ? ` in ${duration < 1000 ? `${Math.round(duration)} ms` : `${(duration / 1000).toFixed(1)} s`}` : '';
    md.appendMarkdown(state === 'failed' ? `$(testing-failed-icon) **${item.label}** failed${took}\n\n` : `$(testing-passed-icon) **${item.label}** passed${took}\n\n`);
    if (text) md.appendCodeblock(text.trimEnd(), 'text');
    if (message?.expectedOutput !== undefined || message?.actualOutput !== undefined) {
      md.appendMarkdown('\n**Expected**\n');
      md.appendCodeblock(String(message.expectedOutput ?? ''), 'text');
      md.appendMarkdown('**Actual**\n');
      md.appendCodeblock(String(message.actualOutput ?? ''), 'text');
    }
    const link = (title, command, args) => `[${title}](command:${command}?${encodeURIComponent(JSON.stringify(args))})`;
    const links = [link('$(play) Run Test', 'vscode.runTestsById', [GROUP_RUN, id])];
    if (state === 'failed' && fixable()) links.push(link('$(sparkle) Fix with Claude', FIX, [id]));
    md.appendMarkdown(`\n${links.join(' &nbsp; ')}`);
    return md;
  };
  const hover = (document, position) => {
    for (const test of lazytests.testsIn(document.uri)) {
      if (!test.state || test.item.children.size) continue;
      const at = nameRange(document, test.item);
      if (!at || at.line !== position.line || position.character < at.column || position.character > at.column + at.length) continue;
      return new vscode.Hover(card(test), new vscode.Range(at.line, at.column, at.line, at.column + at.length));
    }
    return undefined;
  };

  ctx.subscriptions.push(
    vscode.languages.registerHoverProvider({ scheme: 'file' }, { provideHover: hover }),
    vscode.commands.registerCommand(FIX, fix),
    vscode.workspace.onDidChangeConfiguration(e => e.affectsConfiguration('claudeCode') && lenses.fire()),
    lenses,
    ...Object.values(underline),
    { dispose: () => clearTimeout(timer) },
    vscode.window.onDidChangeVisibleTextEditors(decorate),
    vscode.workspace.onDidChangeTextDocument(({ document, contentChanges }) => {
      if (!contentChanges.length || !follow(document, contentChanges)) return;
      clearTimeout(timer);
      timer = setTimeout(() => { lenses.fire(); decorate(vscode.window.visibleTextEditors.filter(e => e.document === document)); }, REFRESH_MS);
    }),
    vscode.workspace.onDidCloseTextDocument(document => moved.delete(document.uri.toString())),
    vscode.languages.registerCodeLensProvider({ scheme: 'file' }, {
      onDidChangeCodeLenses: lenses.event,
      provideCodeLenses: document => lazytests.testsIn(document.uri)
        // The innermost test of a line runs (a parametrized test's cases share their function's line).
        .filter(({ item }, i, all) => !all.some(({ item: other }) => other !== item && other.parent === item && other.range && startLine(document, other) === startLine(document, item)))
        .flatMap(({ item, id, state }, _, all) => {
          const range = new vscode.Range(startLine(document, item), 0, startLine(document, item), 0);
          const many = item.children.size > 0;
          // While it runs, no link to click again: the run's state instead.
          const inside = test => { for (let at = test; at; at = at.parent) if (at === item) return true; return false; };
          if (all.some(t => t.running && inside(t.item))) return [new vscode.CodeLens(range, { title: many ? '$(loading) Running tests…' : '$(loading) Running…', command: '' })];
          return [
            new vscode.CodeLens(range, { title: many ? '$(play) Run Tests' : '$(play) Run Test', command: 'vscode.runTestsById', arguments: [GROUP_RUN, id] }),
            new vscode.CodeLens(range, { title: many ? 'Debug Tests' : 'Debug Test', command: 'vscode.runTestsById', arguments: [GROUP_DEBUG, id] }),
            ...(state === 'failed' && !many && fixable() ? [new vscode.CodeLens(range, { title: '$(sparkle) Fix with Claude', command: FIX, arguments: [id] })] : []),
          ];
        }),
    }),
  );
};

exports.underlined = uri => underlined.get(uri.toString()) ?? { passed: [], failed: [] };
