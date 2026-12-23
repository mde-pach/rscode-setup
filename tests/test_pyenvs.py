"""devkit selects an environment the project already has, even when the Python extension hasn't found it."""

import json
import os
import subprocess
from pathlib import Path

import pytest
from setup import BUN

WINDOWS = os.name == "nt"
SOURCE = Path(__file__).parent.parent / "extension" / "src" / "pyenvs.js"
PYTHON = "Scripts/python.exe" if WINDOWS else "bin/python"
# The Python extension, which only knows a Python that isn't an environment.
SCRIPT = """
const [source, dir] = process.argv.slice(1);
let selected = null;
const api = { environments: {
  refreshEnvironments: async () => {},
  getActiveEnvironmentPath: () => ({ path: '/usr/bin/python3' }),
  resolveEnvironment: async () => ({}),
  updateActiveEnvironmentPath: async python => { selected = python; },
} };
const vscode = {
  workspace: { isTrusted: true, workspaceFolders: [{ name: 'app', uri: { fsPath: dir } }] },
  extensions: { getExtension: () => ({ isActive: true, exports: api }) },
  window: { withProgress: (_, work) => work(), setStatusBarMessage() {}, showErrorMessage() {} },
  ProgressLocation: {},
};
Bun.plugin({ name: 'vscode', setup: b => { b.module('vscode', () => ({ exports: vscode, loader: 'object' })); } });
const logged = [];
require(source).run(line => logged.push(line)).then(() => console.log(JSON.stringify({ selected, logged })));
"""


@pytest.mark.parametrize(
    ("made", "expected"),
    [((), ".venv"), (("venv",), "venv"), (("env", ".venv"), ".venv")],
)
def test_an_environment_is_only_created_where_there_is_none(
    tmp_path: Path, made: tuple[str, ...], expected: str
) -> None:
    (tmp_path / "pyproject.toml").write_text('[project]\nname = "app"\nversion = "0"\n')
    for name in made:
        subprocess.run(["uv", "venv", "--quiet", name], cwd=tmp_path, check=True)
    out = subprocess.run(
        [str(BUN), "-e", SCRIPT, str(SOURCE), str(tmp_path)], capture_output=True, text=True, check=True
    ).stdout
    r = json.loads(out)
    assert Path(r["selected"]) == tmp_path / expected / PYTHON, r["logged"]
    assert sorted(p.name for p in tmp_path.iterdir() if p.is_dir()) == sorted({*made, expected})
