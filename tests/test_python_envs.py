"""Python environments: the project's own environment is selected; a missing one is created with the project's tool
and pinned Python (devkit), and selected, without installing packages."""

import json
import subprocess
from collections.abc import Callable, Iterator
from pathlib import Path

import pytest
from conftest import user_env
from setup import WINDOWS

pytestmark = pytest.mark.editor

PYPROJECT = '[project]\nname = "app"\nversion = "0"\nrequires-python = ">=3.13"\ndependencies = ["six"]\n'
# The tool's own signal in each project; "plain" uses no tool (devkit falls back to uv).
TOOL_CONFIG = {
    "plain": "",
    "uv": "\n[tool.uv]\n",
    "pdm": "\n[tool.pdm]\n",
    "poetry": "\n[tool.poetry]\npackage-mode = false\n",
}
POETRY = {"POETRY_VIRTUALENVS_USE_POETRY_PYTHON": "true"}


def _project(root: Path, tool: str) -> Path:
    """A project pinned to 3.13 that depends on `six`, with a deliberate type error (ty's diagnostics signal)."""
    (root / ".python-version").write_text("3.13\n")
    (root / "a.py").write_text('import six\n\nx: int = "s"\n')
    if tool == "pipenv":
        (root / "Pipfile").write_text('[packages]\nsix = "*"\n\n[requires]\npython_version = "3.13"\n')
    else:
        (root / "pyproject.toml").write_text(PYPROJECT + TOOL_CONFIG[tool])
    return root


def _remove_env(root: Path, tool: str) -> None:
    """poetry and pipenv keep their environments outside the project."""
    if tool == "poetry":
        command = ["poetry", "env", "remove", "--all"]
    elif tool == "pipenv":
        command = ["pipenv", "--rm"]
    else:
        return
    subprocess.run(command, cwd=root, env=user_env() | POETRY, capture_output=True, check=False)


@pytest.fixture
def project(project_root: Callable[[str], Path]) -> Iterator[Callable[[str], Path]]:
    made: list[tuple[Path, str]] = []

    def make(tool: str) -> Path:
        root = _project(project_root(f"app-{tool}"), tool)
        made.append((root, tool))
        return root

    yield make
    for root, tool in made:
        _remove_env(root, tool)


def _imports(python: str, module: str) -> bool:
    return subprocess.run([python, "-c", f"import {module}"], capture_output=True, check=False).returncode == 0


@pytest.mark.parametrize("tool", ["plain", "uv", "pdm", "poetry", "pipenv"])
def test_a_missing_environment_is_created_and_selected(editor: Callable, project: Callable, tool: str) -> None:
    root = project(tool)
    r = editor(root, "pythonEnv", file="a.py", created=True, capMs=60000)
    selected = r.result["resolved"]
    assert selected["version"] == "3.13", "the project's pin"
    assert Path(selected["executable"]).is_relative_to(root) or tool in ("poetry", "pipenv")
    assert not _imports(selected["executable"], "six"), "no package is installed"


@pytest.mark.parametrize("tool", ["uv", "venv", "pipenv"])
def test_an_existing_environment_is_selected(editor: Callable, project: Callable, tool: str) -> None:
    root = project("pipenv" if tool == "pipenv" else "plain")
    if tool == "uv":
        subprocess.run(["uv", "venv", "--quiet"], cwd=root, env=user_env(), check=True)
        expected = root / ".venv"
    elif tool == "venv":
        subprocess.run(["uv", "venv", "--quiet", "venv"], cwd=root, env=user_env(), check=True)
        expected = root / "venv"
    else:
        env = user_env()
        python = subprocess.run(
            ["uv", "python", "find", "--no-project", "3.13"], env=env, check=True, capture_output=True, text=True
        ).stdout.strip()
        subprocess.run(["pipenv", "--python", python], cwd=root, env=env, check=True, capture_output=True)
        done = subprocess.run(["pipenv", "--venv"], cwd=root, env=env, check=True, capture_output=True, text=True)
        expected = Path(done.stdout.strip())
    site = next(expected.glob("Lib/site-packages" if WINDOWS else "lib/python3.*/site-packages"))
    (site / "six.py").write_text("")  # an env-only module: ty must resolve it through the selected environment
    r = editor(root, "pythonEnv", file="a.py")
    assert Path(r.result["resolved"]["executable"]) == expected / ("Scripts/python.exe" if WINDOWS else "bin/python")
    assert [d["code"] for d in r.result["diagnostics"]] == ["invalid-assignment"], json.dumps(r.result["diagnostics"])
