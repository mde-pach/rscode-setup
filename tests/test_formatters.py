"""devkit's choice between the user's formatters and the project's: what it detects, asks and writes."""

import json
import subprocess
from pathlib import Path
from typing import Any

import pytest

from rscode_setup.extensions import BUN

REPO = Path(__file__).parent.parent
BIOME, RUFF, PRETTIER, BLACK = (
    "biomejs.biome",
    "charliermarsh.ruff",
    "esbenp.prettier-vscode",
    "ms-python.black-formatter",
)
USER = {
    "javascript": BIOME,
    "typescript": BIOME,
    "json": BIOME,
    "css": BIOME,
    "markdown": "rvben.rumdl",
    "yaml": "redhat.vscode-yaml",
    "python": RUFF,
}
YES, KEEP = 0, 1


@pytest.fixture(scope="session", autouse=True)
def _dependencies() -> None:
    subprocess.run([BUN, "install", "--frozen-lockfile"], cwd=REPO / "extension", capture_output=True, check=True)


def _open(
    folder: Path, files: dict[str, str], *, answers: tuple[int, ...] = (), project: dict[str, str] | None = None
) -> dict[str, Any]:
    for name, text in files.items():
        (folder / name).write_text(text)
    settings = json.dumps({"user": USER, "project": project or {}})
    args = [BUN, str(REPO / "tests" / "formatters.js"), str(folder), settings, json.dumps(answers)]
    return json.loads(subprocess.run(args, capture_output=True, text=True, check=True).stdout)


# The project's files, and what the question says it found (None: nothing differs from the user's formatters).
DETECTED = {
    "prettier-file": ({".prettierrc": "{}"}, "Prettier (.prettierrc)"),
    "prettier-key": ({"package.json": '{"prettier": {}}'}, "Prettier (package.json)"),
    "prettier-script": ({"package.json": '{"scripts": {"format": "prettier --write ."}}'}, "Prettier (package.json)"),
    "oxfmt": ({".oxfmtrc.json": "{}"}, "oxfmt (.oxfmtrc.json)"),
    "deno": ({"deno.json": "{}"}, "Deno (deno.json)"),
    "biome": ({"biome.json": "{}"}, None),
    "black": ({"pyproject.toml": "[tool.black]"}, "Black (pyproject.toml [tool.black])"),
    "black-next-to-ruff-lint": (
        {"pyproject.toml": "[tool.ruff]\nline-length = 100\n[tool.black]"},
        "Black (pyproject.toml [tool.black])",
    ),
    "biome-linter-next-to-prettier": (
        {"biome.jsonc": '{"formatter": {"enabled": false}} // lint', ".prettierrc": "{}"},
        "Prettier (.prettierrc)",
    ),
    "deno-runtime-next-to-prettier": ({"deno.json": "{}", ".prettierrc": "{}"}, "Prettier (.prettierrc)"),
    "ruff-and-black-dependencies": ({"requirements.txt": "ruff\nblack\n"}, "Black (requirements.txt)"),
    "yapf-own-file": ({".style.yapf": "[style]"}, "yapf (.style.yapf)"),
    "yapf-setup-cfg": ({"setup.cfg": "[yapf]"}, "yapf (setup.cfg [yapf])"),
    "autopep8": ({"tox.ini": "[pep8]"}, "autopep8 (tox.ini [pep8])"),
    "group": (
        {"pyproject.toml": '[dependency-groups]\ndev = ["black>=25", {include-group = "x"}]'},
        "Black (pyproject.toml)",
    ),
    "poetry": ({"pyproject.toml": '[tool.poetry.group.dev.dependencies]\nblack = "^25"'}, "Black (pyproject.toml)"),
    "pipfile": ({"Pipfile": '[dev-packages]\nyapf = "*"'}, "yapf (Pipfile)"),
    "requirements": ({"requirements-dev.txt": "# tools\nautopep8==2.3\n"}, "autopep8 (requirements-dev.txt)"),
    "ruff-dependency": ({"pyproject.toml": '[dependency-groups]\ndev = ["ruff"]'}, None),
    "similar-name": ({"requirements.txt": "blackjax\n"}, None),
    "being-edited": ({"pyproject.toml": "[tool.black"}, None),
    "nothing": ({}, None),
}


@pytest.mark.parametrize("name", DETECTED)
def test_the_question_names_the_formatter_the_project_configures(tmp_path: Path, name: str) -> None:
    files, found = DETECTED[name]
    r = _open(tmp_path, files)
    assert [q.split(" formats with ")[1].split(", but ")[0] for q in r["asked"]] == ([found] if found else [])
    assert r["written"] == {}


def test_a_package_json_above_the_project_does_not_count(tmp_path: Path) -> None:
    (tmp_path / "package.json").write_text('{"prettier": {}}')
    (tmp_path / "project").mkdir()
    assert _open(tmp_path / "project", {})["asked"] == []


def test_yes_sets_the_file_types_that_formatter_handles(tmp_path: Path) -> None:
    r = _open(tmp_path, {".prettierrc": "{}", "pyproject.toml": "[tool.black]"}, answers=(YES, KEEP))
    assert r["written"] == dict.fromkeys(("javascript", "typescript", "json", "css", "markdown", "yaml"), PRETTIER)
    assert r["changed"]


def test_keep_mine_writes_nothing_and_is_remembered(tmp_path: Path) -> None:
    r = _open(tmp_path, {"pyproject.toml": "[tool.black]"}, answers=(KEEP,))
    assert (r["written"], r["changed"], r["askedAgain"]) == ({}, False, [])


def test_closing_the_question_asks_again_at_the_next_opening(tmp_path: Path) -> None:
    r = _open(tmp_path, {"pyproject.toml": "[tool.black]"})
    assert r["written"] == {}
    assert len(r["askedAgain"]) == 1


def test_a_file_type_the_project_sets_is_left_alone(tmp_path: Path) -> None:
    files = {"pyproject.toml": "[tool.black]", ".prettierrc": "{}"}
    r = _open(tmp_path, files, answers=(YES,), project={"python": RUFF, "css": BIOME})
    assert "css" not in r["written"]
    assert "python" not in r["written"]
    assert len(r["asked"]) == 1


def test_a_formatter_no_extension_runs_is_said_once(tmp_path: Path) -> None:
    r = _open(tmp_path, {"dprint.json": "{}"})
    assert "dprint" in r["asked"][0]
    assert (r["written"], r["askedAgain"]) == ({}, [])


# ── Several formatters configured for the same files: only one can run ──────

RUFF_AND_BLACK = {"pyproject.toml": "[tool.ruff.format]\n[tool.black]"}
BLACK_AND_YAPF = {"pyproject.toml": "[tool.black]\n[tool.yapf]"}


def test_a_conflict_offers_the_user_default_first(tmp_path: Path) -> None:
    r = _open(tmp_path, RUFF_AND_BLACK, answers=(0,))
    question = (
        "This project configures Ruff (pyproject.toml [tool.ruff.format]) and Black (pyproject.toml [tool.black]). "
        "They are incompatible: each would reformat the other's Python files, so only one can run. "
        "Your default is Ruff. Use it in this project? This writes the project's .vscode/settings.json."
    )
    assert r["asked"] == [question]
    assert r["buttons"] == [["Use Ruff", "Use Black"]]
    assert r["written"] == {"python": RUFF}


def test_a_conflict_can_be_settled_against_the_default(tmp_path: Path) -> None:
    assert _open(tmp_path, RUFF_AND_BLACK, answers=(1,))["written"] == {"python": BLACK}


def test_a_conflict_without_the_user_default_lets_them_choose(tmp_path: Path) -> None:
    r = _open(tmp_path, BLACK_AND_YAPF, answers=(1,))
    assert "Which one should this project use?" in r["asked"][0]
    assert r["buttons"] == [["Use Black", "Use yapf"]]
    assert r["written"] == {"python": "eeyore.yapf"}


def test_an_unanswered_conflict_writes_nothing_and_is_asked_again(tmp_path: Path) -> None:
    r = _open(tmp_path, RUFF_AND_BLACK)
    assert (r["written"], len(r["askedAgain"])) == ({}, 1)


def test_a_conflict_the_project_settled_is_not_asked(tmp_path: Path) -> None:
    assert _open(tmp_path, RUFF_AND_BLACK, project={"python": BLACK})["asked"] == []


def test_a_conflict_covers_only_the_file_types_both_handle(tmp_path: Path) -> None:
    """Biome and Prettier share the web files; Markdown and YAML are Prettier's alone."""
    r = _open(tmp_path, {"biome.json": "{}", ".prettierrc": "{}"}, answers=(0, 0))
    assert r["buttons"] == [["Use Biome", "Use Prettier"], ["Use Prettier here", "Keep mine"]]
    web = dict.fromkeys(("javascript", "typescript", "json", "css"), BIOME)
    assert r["written"] == web | {"markdown": PRETTIER, "yaml": PRETTIER}
