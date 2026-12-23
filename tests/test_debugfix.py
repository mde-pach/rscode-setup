"""An environment given to a debugger on Windows names each variable once, whatever the capitals."""

import json
import subprocess
from pathlib import Path

import pytest
from setup import BUN

SOURCE = Path(__file__).parent.parent / "extension" / "src" / "debugfix.js"
SCRIPT = """
Bun.plugin({ name: 'vscode', setup: b => { b.module('vscode', () => ({ exports: {}, loader: 'object' })); } });
const [source, env] = process.argv.slice(1);
console.log(JSON.stringify(require(source).oneOfEach(JSON.parse(env))));
"""


@pytest.mark.parametrize(
    ("env", "expected"),
    [
        ({"A": "1", "b": "2"}, {"A": "1", "b": "2"}),
        ({"Path": r"C:\\a;C:\\b", "PATH": r"C:\\venv;c:\\A"}, {"PATH": r"C:\\venv;c:\\A;C:\\b"}),
        ({"Temp": "1", "TEMP": "2"}, {"TEMP": "2"}),
    ],
)
def test_each_variable_is_named_once(env: dict[str, str], expected: dict[str, str]) -> None:
    command = [str(BUN), "-e", SCRIPT, str(SOURCE), json.dumps(env)]
    out = subprocess.run(command, capture_output=True, text=True, check=False)
    assert json.loads(out.stdout or "null") == expected, out.stderr
