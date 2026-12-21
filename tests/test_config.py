"""Static checks of config/ and the devkit manifest: no editor, no network."""

import json
import re
import zipfile
from pathlib import Path

from conftest import REPO

from rscode_setup import model
from rscode_setup.cli import write_home_files
from rscode_setup.extensions import pack_devkit
from rscode_setup.profile import load_jsonc, merge_settings

DEVKIT = json.loads((REPO / "extension" / "package.json").read_text())
PROPERTIES = DEVKIT["contributes"]["configuration"]["properties"]


def test_jsonc_reads_comments_trailing_commas_and_keeps_slashes_in_strings() -> None:
    text = '// head\n{ "a": "http://x", /* c */ "b": [1, 2,], }\n'
    assert load_jsonc(text) == {"a": "http://x", "b": [1, 2]}


def test_merge_keeps_user_keys_overrides_ours_and_drops_removed() -> None:
    current = {"workbench.colorTheme": "Dark", "editor.formatOnSave": False, "old.key": 1}
    merged = merge_settings(current, {"editor.formatOnSave": True}, removed=["old.key"])
    assert merged == {"workbench.colorTheme": "Dark", "editor.formatOnSave": True}


def test_settings_hold_no_secrets_or_machine_paths() -> None:
    text = (REPO / "config" / "settings.jsonc").read_text()
    assert not re.search(r"sk-ant-|api[_-]?key|token|password|/Users/|/home/", text, re.IGNORECASE)


def test_every_formatter_is_a_pinned_extension(config: tuple) -> None:
    pins, _, settings, _ = config
    formatters = {
        v["editor.defaultFormatter"]
        for k, v in settings.items()
        if k.startswith("[") and isinstance(v, dict) and "editor.defaultFormatter" in v
    }
    assert formatters <= set(pins)


def test_per_folder_extensions_are_the_ones_devkit_enables(config: tuple) -> None:
    pins, folder, _, _ = config
    source = (REPO / "extension" / "src" / "formatters.js").read_text()
    formatters = set(re.findall(r"extension: '([^']+)'", source))
    assert len(formatters) == 8
    assert set(folder) == set(PROPERTIES["devkit.perFolder"]["default"]) | (formatters - set(pins))


def test_models_match_the_extension() -> None:
    server = (REPO / "extension" / "src" / "server.js").read_text()
    for name, repo in model.MODELS.items():
        assert re.search(rf"{name}: \{{ label: '[^']+', repo: '{re.escape(repo)}'", server)


def test_tab_only_starts_a_completion_when_nothing_else_wants_tab() -> None:
    tab = next(k for k in DEVKIT["contributes"]["keybindings"] if k["key"] == "tab")
    for guard in (
        "!editorHasSelection",
        "!inlineSuggestionVisible",
        "!suggestWidgetVisible",
        "!inSnippetMode",
        "!hasSnippetCompletions",
        "devkit.canComplete",
        "!editorReadonly",
    ):
        assert guard in tab["when"]


def test_devkit_packs_as_a_vsix(tmp_path: Path) -> None:
    vsix, version = pack_devkit(REPO / "extension", tmp_path)
    assert version == DEVKIT["version"]
    with zipfile.ZipFile(vsix) as z:
        names = set(z.namelist())
        assert {
            "extension.vsixmanifest",
            "[Content_Types].xml",
            "extension/package.json",
            "extension/dist/extension.js",
        } <= names
        assert f'Version="{version}"' in z.read("extension.vsixmanifest").decode()


def test_home_files_keep_a_differing_user_file_as_backup(tmp_path: Path) -> None:
    mine = tmp_path / "ruff" / "ruff.toml"
    mine.parent.mkdir()
    mine.write_text("line-length = 80\n")
    changes = write_home_files(tmp_path)
    assert (tmp_path / "ruff" / "ruff.toml.bak").read_text() == "line-length = 80\n"
    assert "extend-select" in mine.read_text()
    assert changes
    assert write_home_files(tmp_path) == []


def test_per_folder_globs_have_no_empty_alternative() -> None:
    """rscode's findFiles never matches `{,.json}`-style globs (docs/rscode-issues.md #9)."""
    signals = [s for patterns in PROPERTIES["devkit.perFolder"]["default"].values() for s in patterns]
    assert [s for s in signals if "{," in s or ",}" in s] == []
