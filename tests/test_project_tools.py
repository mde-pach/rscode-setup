"""A project that configures another tool gets it (devkit, per folder): type checkers replace ty, linters join.

Live launches: devkit enables and disables extensions for the folder and reloads, which test mode can't persist. Tools
that don't exclude each other share a project, and so one launch; each test looks at its own tool in the result.
"""

import json
import os
import subprocess
from collections.abc import Callable, Iterator
from pathlib import Path

import pytest
from conftest import Run
from projects import copy, setup, user_env
from setup import WINDOWS

pytestmark = pytest.mark.editor

Make = Callable[[str], Path]

MYPY, FLAKE8 = "ms-python.mypy-type-checker", "ms-python.flake8"
PYLINT, STYLELINT = "ms-python.pylint", "stylelint.vscode-stylelint"
MISE, DIRENV, JUST, ASTRO = "hverlin.mise-vscode", "mkhl.direnv", "mkhl.mkhl-just", "astro-build.astro-vscode"


def _found(r: Run) -> set[tuple[str, str]]:
    return {(d["source"], d["code"]) for d in r.result["diagnostics"]}


# ── Linters and a type checker in one project ───────────────────────────────


@pytest.fixture(scope="module")
def checked(live: Callable, tmp_path_factory: pytest.TempPathFactory) -> Run:
    """A project with the configs of mypy, flake8, pylint and stylelint."""
    root = tmp_path_factory.mktemp("checked")
    for fixture in ("py-flake8", "py-pylint", "py-mypy", "css-stylelint"):
        copy(fixture, root)
    setup(root, "bun", "install", "--frozen-lockfile")
    setup(root, "uv", "venv", "--quiet", "--python", "3.13")  # mypy's and pylint's extensions fail on 3.15 (E1)
    sources = ("Mypy", "Flake8", "Pylint", "Stylelint")
    return live(root, (MYPY, FLAKE8, PYLINT, STYLELINT), ("a.css", "a.py"), sources=sources)


# extension devkit enables, (diagnostic source, code) it must report
CHECKED = {
    "mypy": (MYPY, ("Mypy", "assignment")),
    "flake8": (FLAKE8, ("Flake8", "F401")),
    "pylint": (PYLINT, ("Pylint", "W0611:unused-import")),
    "stylelint": (STYLELINT, ("Stylelint", "color-named")),
}


@pytest.mark.parametrize("tool", CHECKED)
def test_a_project_tool_config_gets_that_tool(checked: Run, tool: str) -> None:
    ext_id, diagnostic = CHECKED[tool]
    assert checked.result["active"][ext_id], f"devkit enables {ext_id} where the project configures {tool}"
    assert diagnostic in _found(checked), sorted(_found(checked))


def test_ty_reports_no_errors_where_the_project_chose_mypy(checked: Run) -> None:
    """It stays for completion and hover, which mypy doesn't have; no second language server is started for them."""
    assert "astral-sh.ty" in checked.result["extensions"]
    assert "detachhead.basedpyright" not in checked.result["extensions"]
    assert "ty" not in {source for source, _ in _found(checked)}


def test_a_tool_the_project_dropped_is_switched_off_again(live: Callable, workspace: Make) -> None:
    root = workspace("py-mypy")
    assert live(root, (MYPY,), ("a.py",)).result["active"][MYPY]
    text = (root / "pyproject.toml").read_text()
    (root / "pyproject.toml").write_text(text[: text.index("[tool.mypy]")])
    assert MYPY not in live(root, (), ("a.py",)).result["extensions"]


# ── Type checkers, one per project ──────────────────────────────────────────

# fixture, extension devkit enables there, (diagnostic source, code) it must report
CHECKERS = {
    "pyright": ("py-pyright", "detachhead.basedpyright", ("basedpyright", "reportAssignmentType")),
    "pyrefly": ("py-pyrefly", "meta.pyrefly", ("Pyrefly", "bad-assignment")),
}


@pytest.mark.parametrize("tool", CHECKERS)
def test_a_project_type_checker_replaces_ty(live: Callable, workspace: Make, tool: str) -> None:
    fixture, ext_id, diagnostic = CHECKERS[tool]
    r = live(workspace(fixture), (ext_id,), ("a.py",), sources=diagnostic[:1])
    assert r.result["active"][ext_id], f"devkit enables {ext_id} where the project configures {tool}"
    assert diagnostic in _found(r), sorted(_found(r))
    assert "astral-sh.ty" not in r.result["extensions"], "ty is off where the project chose another checker"


def test_ty_stays_where_the_project_configures_it_too(live: Callable, workspace: Make) -> None:
    folder = workspace("py-pyrefly")
    with (folder / "pyproject.toml").open("a") as f:
        f.write("\n[tool.ty]\n")
    r = live(folder, ("meta.pyrefly",), ("a.py",), sources=("Pyrefly", "ty"))
    assert {"Pyrefly", "ty"} <= {source for source, _ in _found(r)}


# ── Formatters: the project's own, and only that one ────────────────────────

# project: {file: (the formatter it must get, the text saved on disk)}. Each project's config asks for something none of
# the other formatters does by default, and devkit's own commands on save (Biome's and Ruff's fixes) run after it.
FORMATTED = {
    "format-prettier": {
        "a.ts": ("esbenp.prettier-vscode", "const a = { b: 1 }\nexport default a\n"),
        "a.css": ("esbenp.prettier-vscode", "a {\n  color: red;\n}\n"),
        "a.md": ("esbenp.prettier-vscode", "- one\n- two\n"),
        "a.yaml": ("esbenp.prettier-vscode", 'a: "x"\n'),
        # black, and isort for the imports (Ruff would put `import sys` first)
        "a.py": (
            "ms-python.black-formatter",
            "from os import name\nimport sys\n\nx = {'a': 1}\nprint(sys, name, x)\n",
        ),
    },
    "format-oxfmt": {
        "a.ts": ("oxc.oxc-vscode", "const a = { b: 1 }\nexport default a\n"),
        "a.py": ("eeyore.yapf", "def f():\n  return {'a': 1}\n"),
    },
    "format-deno": {
        "a.ts": ("denoland.vscode-deno", "const a = { b: 1 }\nexport default a\n"),
        "a.py": ("ms-python.autopep8", "def f():\n    return {'a': 1}\n"),
    },
}


QUESTION = "This project formats with"


def _saved(
    live: Callable, root: Path, files: tuple[str, ...], *, accept: bool, expected: tuple[str, ...] = ()
) -> tuple[Run, dict]:
    path = os.pathsep.join([str(root / "node_modules" / ".bin"), user_env()["PATH"]])
    r = live(root, (), files, save_files=True, accept=accept, env={"PATH": path}, expected_notifications=expected)
    return r, {file: (saved["formatter"], saved["text"]) for file, saved in r.result["saved"].items()}


def _questions(r: Run) -> list[str]:
    return [msg for _, _, msg in r.notifications if msg.startswith(QUESTION)]


@pytest.mark.parametrize("name", FORMATTED)
def test_saving_runs_the_project_formatter_once_the_user_accepts_it(live: Callable, tmp_path: Path, name: str) -> None:
    root = copy(name, tmp_path / "project")
    if (root / "package.json").exists():
        setup(root, "bun", "install", "--frozen-lockfile")
    r, saved = _saved(live, root, tuple(FORMATTED[name]), accept=True)
    assert saved == FORMATTED[name]
    assert len(_questions(r)) == 2, "one question for the web files, one for Python"


def test_without_an_answer_the_user_formatter_runs_and_nothing_is_written(live: Callable, tmp_path: Path) -> None:
    root = copy("format-prettier", tmp_path / "project")
    r, saved = _saved(live, root, ("a.ts",), accept=False)
    assert saved == {"a.ts": ("biomejs.biome", "const a = { b: 1 };\nexport default a;\n")}
    question = (
        "This project formats with Prettier (.prettierrc), but your setting for JavaScript is Biome. Use Prettier in "
        "this project for JavaScript, TypeScript, JSON, CSS, Markdown, YAML? This writes the project's "
        ".vscode/settings.json."
    )
    assert _questions(r)[0] == question  # on a slow machine the next, for Python, may show as the window closes
    assert not (root / ".vscode").exists()


def test_a_conflict_is_settled_by_the_answer(live: Callable, tmp_path: Path) -> None:
    """Black and yapf both configured: the first choice runs, and only that one."""
    root = tmp_path / "project"
    root.mkdir()
    (root / "pyproject.toml").write_text("[tool.black]\nskip-string-normalization = true\n\n[tool.yapf]\n")
    (root / "a.py").write_text("x = { 'a':1 }\n", newline="\n")
    asks = "This project configures"
    r, saved = _saved(live, root, ("a.py",), accept=True, expected=(asks,))
    [question] = [msg for _, _, msg in r.notifications if msg.startswith(asks)]
    assert "They are incompatible" in question
    assert saved == {"a.py": ("ms-python.black-formatter", "x = {'a': 1}\n")}
    settings = json.loads((root / ".vscode" / "settings.json").read_text())
    assert settings == {"[python]": {"editor.defaultFormatter": "ms-python.black-formatter"}}


# ── mise, direnv, just and Astro ────────────────────────────────────────────


def _mise_trusted(folder: Path) -> bool:
    show = ["mise", "trust", "--show"]
    out = subprocess.run(show, cwd=folder, env=user_env(), capture_output=True, text=True, check=True)
    return "untrusted" not in out.stdout + out.stderr


def _direnv_allowed(folder: Path) -> str:
    """direnv's own state: 0 allowed, 1 never allowed, 2 denied."""
    out = subprocess.run(["direnv", "status"], cwd=folder, env=user_env(), capture_output=True, text=True, check=True)
    return next(line.rsplit(" ", 1)[1] for line in out.stdout.splitlines() if line.startswith("Found RC allowed"))


def _envrc(folder: Path) -> str:
    """As rscode names it: direnv allows a path as it is written, and rscode writes a Windows drive in lower case."""
    path = str(folder.resolve() / ".envrc")
    return path[0].lower() + path[1:] if WINDOWS else path


TERMINAL = {"PROBE_TERMINAL_ENV": "GREETING,FROM_DIRENV"}  # set by mise.toml, by .envrc


@pytest.fixture(scope="module")
def allowed(live: Callable, tmp_path_factory: pytest.TempPathFactory) -> Iterator[Run]:
    """An Astro project with a justfile, and a mise.toml and an .envrc the user allowed."""
    root = tmp_path_factory.mktemp("allowed")
    for fixture in ("tasks", "astro-site", "mise-env", "direnv"):
        copy(fixture, root)
    setup(root, "mise", "trust", "--quiet")
    setup(root, "direnv", "allow", _envrc(root))
    try:
        # direnv's own prompt (direnv.restart.automatic is off by default): other extensions see the .envrc variables
        # once restarted.
        restart = "direnv: Environment updated. Restart extensions?"
        watch = (MISE, DIRENV, JUST, ASTRO)
        files = ("a.ts", "a.txt")
        yield live(root, watch, files, sources=("ts",), tasks=True, env=TERMINAL, expected_notifications=(restart,))
    finally:
        setup(root, "mise", "trust", "--untrust", "--quiet")
        setup(root, "direnv", "deny", _envrc(root))


def test_mise_tasks_and_env_apply_where_the_user_trusted_mise(allowed: Run) -> None:
    assert allowed.result["active"][MISE]
    assert "mise: greet" in allowed.result["tasks"]
    assert allowed.result["terminalEnv"]["GREETING"] == "hi", "the trusted config's [env] reaches new terminals"


def test_direnv_applies_an_envrc_the_user_allowed(allowed: Run) -> None:
    assert allowed.result["active"][DIRENV]
    assert allowed.result["terminalEnv"]["FROM_DIRENV"] == "hi"


def test_just_recipes_are_listed_where_a_justfile_exists(allowed: Run) -> None:
    assert allowed.result["active"][JUST]
    assert "just: hello" in allowed.result["tasks"]


def test_astro_is_enabled_where_the_project_uses_it(allowed: Run) -> None:
    assert allowed.result["active"][ASTRO]
    assert ("ts", "2322") in _found(allowed), "Astro's TS plugin needs rscode's TypeScript server to run in this folder"


@pytest.fixture(scope="module")
def blocked(live: Callable, tmp_path_factory: pytest.TempPathFactory) -> tuple[Path, Run]:
    """The same mise.toml and .envrc, which the user has not allowed."""
    root = tmp_path_factory.mktemp("blocked")
    for fixture in ("mise-env", "direnv"):
        copy(fixture, root)
    # direnv asks: the notification offers to allow it, and nothing loads until the user does.
    r = live(root, (MISE, DIRENV), ("a.txt",), tasks=True, env=TERMINAL, expected_notifications=("is blocked",))
    return root, r


def test_mise_never_trusts_a_folder_by_itself(blocked: tuple[Path, Run]) -> None:
    """mise refuses an untrusted config that sets environment variables; opening the folder must not trust it.

    (A tasks-only config lists without trust, and running one of its tasks trusts it: mise's own rules, as in a
    terminal.)
    """
    folder, r = blocked
    assert "mise: greet" not in r.result["tasks"]
    assert r.result["terminalEnv"]["GREETING"] == ""
    assert not _mise_trusted(folder)


def test_direnv_never_allows_an_envrc_by_itself(blocked: tuple[Path, Run]) -> None:
    folder, r = blocked
    assert r.result["terminalEnv"]["FROM_DIRENV"] == ""
    assert _direnv_allowed(folder) == "1"


def test_extensions_of_other_projects_stay_off(blocked: tuple[Path, Run]) -> None:
    assert not {ASTRO, JUST, MYPY, STYLELINT} & set(blocked[1].result["extensions"])
