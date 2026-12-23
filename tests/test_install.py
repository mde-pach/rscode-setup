"""The recipe on an isolated profile: what lands on disk."""

import json
import re
import subprocess
from pathlib import Path

import pytest
from conftest import CONFIG_HOME
from kixit.adapters.rscode import read_disabled
from setup import Profile, Setup, pins

from rscode_setup.bundle import CONFIG


def test_every_extension_is_installed_at_its_version(applied: Setup) -> None:
    own = {name: extension.version for name, extension in applied.bundle.own.items()}
    assert applied.extensions() == {**pins().everywhere, **pins().per_folder, **own}


def _manifest(profile: Profile, ext: str) -> dict:
    [folder] = [p for p in profile.extensions_dir.iterdir() if re.match(rf"{re.escape(ext)}-\d", p.name, re.IGNORECASE)]
    return json.loads((folder / "package.json").read_text())


def test_no_global_extension_ships_a_typescript_server_plugin(profile: Profile) -> None:
    """One enabled TS server plugin anywhere makes rscode use tsserver instead of tsrs in every project."""
    plugins = {
        ext
        for ext in {**pins().everywhere, **pins().per_folder}
        if _manifest(profile, ext).get("contributes", {}).get("typescriptServerPlugins")
    }
    assert plugins
    assert plugins <= set(pins().per_folder)


def test_per_folder_extensions_are_disabled_for_the_profile(profile: Profile) -> None:
    assert set(pins().per_folder) <= set(read_disabled(profile.state_db))


def test_the_python_environments_extension_stays_disabled(profile: Profile) -> None:
    """ms-python.python's extension pack installs it; enabled, it breaks the mypy, flake8 and pylint extensions."""
    assert "ms-python.vscode-python-envs" in read_disabled(profile.state_db)


def test_settings_are_written_and_user_keys_survive(applied: Setup, profile: Profile) -> None:
    current = json.loads(profile.settings.read_text(encoding="utf-8")) | {"workbench.colorTheme": "Mine"}
    del current["editor.formatOnSave"]
    profile.settings.write_text(json.dumps(current), encoding="utf-8")
    assert applied.apply() == [str(profile.settings)]
    after = json.loads(profile.settings.read_text(encoding="utf-8"))
    assert after["workbench.colorTheme"] == "Mine"
    assert after.items() >= applied.settings().items()


def test_applying_again_changes_nothing(applied: Setup) -> None:
    applied.apply()
    assert applied.apply() == []


@pytest.mark.usefixtures("profile")
def test_user_level_tool_config_is_written() -> None:
    assert (CONFIG_HOME / "ruff" / "ruff.toml").read_text() == (CONFIG / "home" / "ruff" / "ruff.toml").read_text()


def test_tools_run_in_a_project_whose_mise_config_is_not_trusted(applied: Setup, tmp_path: Path) -> None:
    """The editor opens such projects, and mise's shims refuse to run there by default."""
    (tmp_path / "mise.toml").write_text('[env]\nGREETING = "hi"\n')
    command = [applied.machine.shim("shfmt"), "--version"]
    done = subprocess.run(command, cwd=tmp_path, check=False, capture_output=True, text=True, encoding="utf-8")
    assert done.returncode == 0, done.stderr


def test_tools_run_from_any_folder(applied: Setup, tmp_path: Path) -> None:
    """Extensions call these programs (shfmt, sqruff, biome…): a missing one fails silently, e.g. no formatting. Run
    from a folder of no project, by the shims an editor finds."""
    programs = {
        "llama.cpp": "llama-server",
        "pypi:poetry": "poetry",
        "conda:lldb": "lldb-dap",
        "github:taiki-e/cargo-llvm-cov": "cargo-llvm-cov llvm-cov",
    }
    failed: dict[str, str] = {}
    for tool in (t.name for t in applied.recipe.tools()):
        name, *args = programs.get(tool, tool.rpartition("/")[2]).split()
        command = [applied.machine.shim(name), *args, "--help" if name == "dockerfmt" else "--version"]
        done = subprocess.run(command, cwd=tmp_path, check=False, capture_output=True, text=True, encoding="utf-8")
        if done.returncode:
            failed[tool] = done.stdout + done.stderr
    assert failed == {}
