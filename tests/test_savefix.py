"""Ruff's fixes on save: the next command starts once the edit of the one before is in the document."""

import json
import subprocess
from pathlib import Path

import pytest
from setup import BUN

SOURCE = Path(__file__).parent.parent / "extension" / "src" / "savefix.js"
SCRIPT = """
const [source, answer, edit] = process.argv.slice(1);
const later = ms => new Promise(resolve => setTimeout(resolve, ms));
const document = {};
const listeners = new Set();
const vscode = {
  commands: { executeCommand: async name => {
    if (name === 'setContext') return later(Number(answer));
    if (edit !== 'none') setTimeout(() => listeners.forEach(l => l({ document, contentChanges: [1] })), Number(edit));
  } },
  workspace: { onDidChangeTextDocument: l => { listeners.add(l); return { dispose: () => listeners.delete(l) }; } },
};
Bun.plugin({ name: 'vscode', setup: b => { b.module('vscode', () => ({ exports: vscode, loader: 'object' })); } });
const started = Date.now();
await require(source).run('ruff.executeAutofix', document, () => {});
console.log(JSON.stringify([Date.now() - started, listeners.size]));
process.exit(); // not after the time a command may take
"""


@pytest.mark.parametrize(
    ("answer", "edit", "least", "most"),
    [
        (1, "50", 45, 400),  # goes on as soon as the edit is there
        (1, "none", 495, 900),  # nothing to fix
        (200, "1200", 1195, 2100),  # a slow editor
    ],
)
def test_the_next_fix_waits_for_the_edit(answer: int, edit: str, least: int, most: int) -> None:
    command = [str(BUN), "-e", SCRIPT, str(SOURCE), str(answer), edit]
    out = subprocess.run(command, capture_output=True, text=True, check=False)
    took, listening = json.loads(out.stdout or "[0, -1]")
    assert least <= took <= most, (took, out.stderr)
    assert listening == 0
