"""An extension asking for a package the project doesn't have gets none (docs/rscode-issues.md #21)."""

import json
import os
import subprocess
from pathlib import Path

import pytest
from setup import BUN

SOURCE = Path(__file__).parent.parent / "extension-early" / "src" / "ownpackages.js"
SCRIPT = """
const [source, project, name, patched] = process.argv.slice(1);
const ctx = { subscriptions: [] };
if (patched) require(source).register(ctx);
let found;
try { found = require.resolve(name, { paths: [project] }); } catch (err) { found = err.code; }
console.log(JSON.stringify(found));
"""


def resolve(tmp_path: Path, name: str, *, patched: bool = True) -> str:
    folder = tmp_path / "project" / "folder"
    folder.mkdir(parents=True)
    env = {**os.environ, "BUN_INSTALL_CACHE_DIR": str(tmp_path / "cache")}
    command = [BUN, "-e", SCRIPT, str(SOURCE), str(folder), name, *(["patched"] if patched else [])]
    out = subprocess.run(command, cwd=tmp_path, env=env, capture_output=True, text=True, check=False)
    return json.loads(out.stdout or "null")


def test_a_package_the_project_lacks_is_not_downloaded(tmp_path: Path) -> None:
    assert resolve(tmp_path, "left-pad") == "MODULE_NOT_FOUND"
    assert not (tmp_path / "cache").exists()


@pytest.mark.parametrize("name", ["mine", "mine/main.js"])
def test_the_projects_own_package_is_found(tmp_path: Path, name: str) -> None:
    package = tmp_path / "project" / "node_modules" / "mine"  # above the folder, as in a monorepo
    package.mkdir(parents=True)
    (package / "package.json").write_text('{"name": "mine", "main": "main.js"}')
    (package / "main.js").write_text("")
    assert Path(resolve(tmp_path, name)).name == "main.js"


def test_bun_downloads_a_missing_package(tmp_path: Path) -> None:
    """The bug itself: once this fails, remove extension-early/src/ownpackages.js."""
    assert "left-pad" in resolve(tmp_path, "left-pad", patched=False)
    assert (tmp_path / "cache").exists()
