"""The projects several tests share, so one load of the window serves them all (conftest.py `project`): fixtures side by
side in one folder, with what their tools need installed or built. A test that changes a file has a copy of its own."""

import json
import os
import shutil
import stat
import subprocess
import tempfile
from collections.abc import Callable
from pathlib import Path

from setup import MACOS, WINDOWS

FIXTURES = Path(__file__).parent / "fixtures"


def user_env() -> dict[str, str]:
    """The environment a user's editor starts with: without the variables `uv run` sets for this repo's own venv,
    which would make the Python extension use it in every fixture."""
    leaked = {"VIRTUAL_ENV", "UV_RUN_RECURSION_DEPTH", "PYTHONHOME"}
    venv_bin = Path(os.environ.get("VIRTUAL_ENV", "")) / ("Scripts" if WINDOWS else "bin")
    path = os.pathsep.join(p for p in os.environ.get("PATH", "").split(os.pathsep) if Path(p) != venv_bin)
    # Nor what says this is a CI machine: there, mise trusts every project, which no user's machine does.
    ci = ("CI", "GITHUB_", "RUNNER_")
    kept = {k: v for k, v in os.environ.items() if k not in leaked and not k.startswith(ci)}
    return {**kept, "PATH": path}


def remove(folder: Path) -> None:
    """Deletes a folder, git's read-only files too, which Windows refuses to delete as they are."""

    def writable(delete: Callable[[str], object], path: str, _: BaseException) -> None:
        Path(path).chmod(stat.S_IWRITE)
        delete(path)

    shutil.rmtree(folder, onexc=writable if WINDOWS else None)


def sqltools_env() -> dict[str, str]:
    """What makes SQLTools' server keep its database drivers in SQLTOOLS_HOME."""
    home = {"HOME": str(SQLTOOLS_HOME)}
    local = {"USERPROFILE": str(SQLTOOLS_HOME), "LOCALAPPDATA": str(SQLTOOLS_HOME / "AppData" / "Local")}
    return home | local if WINDOWS else home


def copy(fixture: str, target: Path) -> Path:
    ignore = shutil.ignore_patterns("target")
    return shutil.copytree(FIXTURES / fixture, target, ignore=ignore, dirs_exist_ok=True)


def program(command: tuple[str, ...]) -> list[str]:
    """Windows starts only an .exe by its bare name: npm and bunx are scripts."""
    return [shutil.which(command[0], path=user_env()["PATH"]) or command[0], *command[1:]]


def setup(folder: Path, *command: str) -> None:
    if WINDOWS and command[:2] == ("bun", "install"):
        # Bun links the packages to its cache, and Node takes the cache's path for theirs: no other package is found.
        command = (*command, "--backend=copyfile")
    # npm's packages may download more as they install (sqlite3, from GitHub), which it doesn't try again.
    tries = 3 if command[:2] == ("npm", "install") else 1
    for left in reversed(range(tries)):
        done = subprocess.run(program(command), cwd=folder, env=user_env(), capture_output=True, text=True, check=False)
        if done.returncode == 0:
            return
        print(f"{' '.join(command)}: exit code {done.returncode}, {left} tries left\n{done.stdout}{done.stderr}")
    done.check_returncode()


def report(folder: Path, written: str, *command: str) -> None:
    """A coverage report, left where Coverage Gutters doesn't look. The runs include a failing test: only the report is
    checked, not the exit code."""
    subprocess.run(program(command), cwd=folder, env=user_env(), check=False, capture_output=True)
    assert (folder / written).exists(), f"{command} wrote no report"


def languages(root: Path) -> None:
    copy("formats", root)
    copy("gh-actions", root)
    for name in ("py-bare", "py-ruff-config", "py-save", "py-debug", "ts-bare", "ts-no-config", "ts-save"):
        copy(name, root / name)


def rust(root: Path) -> None:
    for name in ("rs-bare", "rs-clippy", "rs-save", "tests-rs"):
        copy(name, root / name)
    command = ("cargo", "llvm-cov", "--lcov", "--output-path", "pending.info", "--ignore-run-fail")
    report(root / "tests-rs", "pending.info", *command)


def model(root: Path) -> None:
    for name in ("complete", "complete-ts", "complete-rs"):
        copy(name, root / name)
    for name in ("fix-py", "fix-ts", "fix-rs"):
        for mode in ("lightbulb", "idle"):
            copy(name, root / f"{name}-{mode}")


def failing_py(root: Path) -> None:
    copy("fix-test-py", root)
    setup(root, "uv", "sync", "--frozen")


def dependencies(root: Path) -> None:
    (root / "pyproject.toml").write_text(
        '[project]\nname = "app"\nversion = "0.1.0"\ndependencies = ["httpx==1.0.0"]\n'
    )
    (root / "a.py").write_text("total = sum(\n    [1, 2],\n    start=3,\n)\nprint(total)\n")


def untested_py(root: Path) -> None:
    """A project with a test file, and an environment without pytest."""
    copy("fix-test-py", root)
    setup(root, "uv", "venv", "--quiet")


def failing_ts(root: Path) -> None:
    copy("fix-test-ts", root)
    setup(root, "bun", "install", "--frozen-lockfile", "--ignore-scripts")


def failing_rs(root: Path) -> None:
    copy("fix-test-rs", root)


def ignored(root: Path) -> None:
    (root / ".gitignore").write_text("*.log\ndist/\n.env\n")
    (root / "dist").mkdir()
    for name in (".env", "a.log", "b.txt", "dist/c.txt"):
        (root / name).write_text(name)


def pytest_project(root: Path) -> None:
    copy("tests-py", root)
    setup(root, "uv", "sync", "--frozen", "--quiet")
    report(root, "pending.xml", "uv", "run", "pytest", "--cov", "--cov-report=xml:pending.xml")


def vitest_project(root: Path) -> None:
    copy("tests-ts", root)
    setup(root, "bun", "install", "--frozen-lockfile", "--ignore-scripts")
    options = ("--coverage", "--coverage.reporter=lcov", "--coverage.reportOnFailure")
    with tempfile.TemporaryDirectory() as out:  # not in the open folder: devkit would see a report there, then lose it
        made = Path(out) / "lcov.info"
        report(root, str(made), "bunx", "vitest", "run", *options, f"--coverage.reportsDirectory={out}")
        shutil.move(made, root / "pending.info")


# The home folder of SQLTools' server in the shared window: it keeps its state and the sqlite3 package under it.
SQLTOOLS_HOME = Path(__file__).resolve().parents[1] / ".cache" / "sqltools-home"


def sql(root: Path) -> None:
    """Connections to a SQLite file, and to PostgreSQL and MySQL servers that aren't there."""
    place = "Library/Application Support" if MACOS else "AppData/Local" if WINDOWS else ".local/share"
    data = SQLTOOLS_HOME / place / "vscode-sqltools"
    if not (data / "node_modules" / "sqlite3" / "build").exists():  # what SQLTools offers to install on first use
        (data / "node_modules").mkdir(parents=True, exist_ok=True)
        setup(data, "npm", "install", "sqlite3@5.1.7")
    server = {"server": "127.0.0.1", "port": 1, "database": "app", "username": "app", "password": "app"}
    settings = {
        "sqltools.connections": [
            {"name": "lite", "driver": "SQLite", "database": "./app.db"},
            {"name": "PostgreSQL", "driver": "PostgreSQL", **server},
            {"name": "MySQL", "driver": "MySQL", **server},
        ],
    }
    (root / ".vscode").mkdir()
    (root / ".vscode" / "settings.json").write_text(json.dumps(settings))


PROJECTS: dict[str, Callable[[Path], None]] = {
    "languages": languages,
    "rust": rust,
    "model": model,
    "pytest": pytest_project,
    "ignored": ignored,
    "failing-py": failing_py,
    "dependencies": dependencies,
    "untested-py": untested_py,
    "failing-ts": failing_ts,
    "failing-rs": failing_rs,
    "vitest": vitest_project,
    "sql": sql,
}
