"""Static checks of config/ and the devkit manifest: no editor, no network."""

import json
import re
import zipfile
from pathlib import Path

from conftest import REPO
from kixit.recipes.rscode import jsonc
from setup import BUN, pins

from rscode_setup.bundle import pack_extension

DEVKIT = json.loads((REPO / "extension" / "package.json").read_text())
PROPERTIES = DEVKIT["contributes"]["configuration"]["properties"]


def test_settings_hold_no_secrets_or_machine_paths() -> None:
    text = (REPO / "config" / "settings.jsonc").read_text()
    assert not re.search(r"sk-ant-|api[_-]?key|token|password|/Users/|/home/", text, re.IGNORECASE)


def test_every_formatter_is_a_pinned_extension() -> None:
    settings = jsonc.loads((REPO / "config" / "settings.jsonc").read_text(encoding="utf-8"))
    formatters = {
        v["editor.defaultFormatter"]
        for k, v in settings.items()
        if k.startswith("[") and isinstance(v, dict) and "editor.defaultFormatter" in v
    }
    assert formatters <= set(pins().everywhere)


def test_per_folder_extensions_are_the_ones_devkit_enables() -> None:
    source = (REPO / "extension" / "src" / "formatters.js").read_text()
    formatters = set(re.findall(r"extension: '([^']+)'", source))
    assert len(formatters) == 8
    assert set(pins().per_folder) == set(PROPERTIES["devkit.perFolder"]["default"]) | (
        formatters - set(pins().everywhere)
    )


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
    vsix, version = pack_extension(REPO / "extension", tmp_path, BUN)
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


def test_per_folder_globs_have_no_empty_alternative() -> None:
    """rscode's findFiles never matches `{,.json}`-style globs (docs/rscode-issues.md #9)."""
    signals = [s for patterns in PROPERTIES["devkit.perFolder"]["default"].values() for s in patterns]
    assert [s for s in signals if "{," in s or ",}" in s] == []
