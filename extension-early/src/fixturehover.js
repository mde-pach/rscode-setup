// Hovering a fixture a test requests shows the fixture as a function: its signature and docstring. ty goes to a
// fixture's definition (cmd+click) but hovers the parameter as the value it receives (`int`), so this asks ty where
// the definition is, and, when it is a `@pytest.fixture` function, adds ty's own hover of that function.
const FIXTURE = /^\s*@(pytest\.)?fixture\b/;
const ABOVE = 10; // decorator lines looked at above the `def`

exports.register = (ctx, vscode) => {
  let asking = false; // our own hover requests, while one is answered
  const provideHover = async (document, position) => {
    if (asking) return undefined;
    const word = document.getWordRangeAtPosition(position);
    if (!word) return undefined;
    asking = true;
    try {
      const found = (await vscode.commands.executeCommand('vscode.executeDefinitionProvider', document.uri, position)) ?? [];
      for (const definition of found) {
        const uri = definition.targetUri ?? definition.uri;
        const at = (definition.targetSelectionRange ?? definition.range ?? definition.targetRange).start;
        if (uri.toString() === document.uri.toString() && word.contains(at)) continue; // the fixture's own name
        const target = await vscode.workspace.openTextDocument(uri);
        if (!/^\s*(async\s+)?def\s/.test(target.lineAt(at.line).text)) continue;
        // Its decorators: lines at the `def`'s indentation starting with `@` (or `)`, closing one), and the lines of their
        // arguments, more indented; a blank line, or any other line at that indentation, ends them.
        const indent = target.lineAt(at.line).firstNonWhitespaceCharacterIndex;
        let fixture = false;
        let first = at.line;
        for (let line = at.line - 1; line >= Math.max(0, at.line - ABOVE); line--) {
          const { text, isEmptyOrWhitespace, firstNonWhitespaceCharacterIndex: column } = target.lineAt(line);
          if (isEmptyOrWhitespace || (column <= indent && !/^\s*[@)]/.test(text))) break;
          first = line;
          if (column === indent && FIXTURE.test(text)) fixture = true;
        }
        if (!fixture) continue;
        // ty's hover of a fixture names its type, pytest's wrapper (`FixtureFunctionDefinition`): the signature is
        // taken from the source, its decorators and its `def` up to the `:` that ends it; the docstring from ty.
        let last = at.line;
        for (let depth = 0, line = at.line; line < Math.min(target.lineCount, at.line + 30); line++) {
          for (const c of target.lineAt(line).text) depth += c === '(' || c === '[' ? 1 : c === ')' || c === ']' ? -1 : 0;
          last = line;
          if (depth <= 0 && /:\s*(#.*)?$/.test(target.lineAt(line).text)) break;
        }
        const lines = [];
        for (let line = first; line <= last; line++) lines.push(target.lineAt(line).text.slice(indent));
        const signature = lines.join('\n').replace(/:\s*(#.*)?$/, '');
        const hovers = (await vscode.commands.executeCommand('vscode.executeHoverProvider', uri, at)) ?? [];
        const text = c => (typeof c === 'string' ? c : c.value);
        // ty's block: the type, `---`, the docstring.
        const docs = hovers.flatMap(h => h.contents).map(c => text(c).replace(/^\s*```[\s\S]*?```\s*(---\s*)?/, '')).filter(Boolean);
        const card = new vscode.MarkdownString().appendCodeblock(signature, 'python');
        for (const doc of docs) card.appendMarkdown(`\n---\n${doc}`);
        return new vscode.Hover(card, word);
      }
      return undefined;
    } finally {
      asking = false;
    }
  };
  ctx.subscriptions.push(vscode.languages.registerHoverProvider({ language: 'python' }, { provideHover }));
};
