"""`apply` on an isolated profile: what lands on disk."""

import json
import re
import subprocess
import tomllib
from pathlib import Path

import pytest
from conftest import CONFIG_HOME

from rscode_setup.cli import CONFIG, apply
from rscode_setup.extensions import OWN, installed
from rscode_setup.platforms import MACOS, WINDOWS, shim
from rscode_setup.profile import Profile, load_jsonc, read_disabled


def test_every_pinned_extension_is_installed_at_its_version(profile: Profile, config: tuple) -> None:
    pins, folder, _, _ = config
    have = installed(profile)
    assert {k.lower(): v for k, v in {**pins, **folder}.items()}.items() <= have.items()
    assert OWN.keys() <= have.keys()


def _manifest(profile: Profile, ext: str) -> dict:
    [folder] = [p for p in profile.extensions_dir.iterdir() if re.match(rf"{re.escape(ext)}-\d", p.name, re.IGNORECASE)]
    return json.loads((folder / "package.json").read_text())


def test_no_global_extension_ships_a_typescript_server_plugin(profile: Profile, config: tuple) -> None:
    """One enabled TS server plugin anywhere makes rscode use tsserver instead of tsrs in every project."""
    pins, folder, _, _ = config
    plugins = {
        ext
        for ext in {**pins, **folder}
        if _manifest(profile, ext).get("contributes", {}).get("typescriptServerPlugins")
    }
    assert plugins
    assert plugins <= set(folder)


def test_per_folder_extensions_are_disabled_for_the_profile(profile: Profile, config: tuple) -> None:
    _, folder, _, _ = config
    assert set(folder) <= set(read_disabled(profile.state_db))


def test_the_python_environments_extension_stays_disabled(profile: Profile) -> None:
    """ms-python.python's extension pack installs it; enabled, it breaks the mypy, flake8 and pylint extensions."""
    assert "ms-python.vscode-python-envs" in read_disabled(profile.state_db)


def test_settings_are_written_and_user_keys_survive(profile: Profile, config: tuple) -> None:
    _, _, settings, _ = config
    current = load_jsonc(profile.settings.read_text())
    current["workbench.colorTheme"] = "Mine"
    profile.settings.write_text(json.dumps(current))
    apply(profile, tools=False, config_home=CONFIG_HOME)
    after = load_jsonc(profile.settings.read_text())
    assert after["workbench.colorTheme"] == "Mine"
    assert {k: after[k] for k in settings} == settings


def test_apply_is_idempotent(profile: Profile) -> None:
    apply(profile, tools=False, config_home=CONFIG_HOME)
    assert apply(profile, tools=False, config_home=CONFIG_HOME) == []


@pytest.mark.usefixtures("profile")
def test_user_level_tool_config_is_written() -> None:
    assert (CONFIG_HOME / "ruff" / "ruff.toml").read_text() == (CONFIG / "home" / "ruff" / "ruff.toml").read_text()


def _tools() -> list[str]:
    tools = tomllib.loads((CONFIG / "tools.toml").read_text(encoding="utf-8"))["tools"]
    system = "windows" if WINDOWS else "macos" if MACOS else "linux"
    return [name for name, spec in tools.items() if isinstance(spec, str) or system in spec["os"]]


@pytest.mark.usefixtures("profile")
def test_tools_run_from_any_folder(tmp_path: Path) -> None:
    """Extensions call these programs (shfmt, sqruff, biome…): a missing one fails silently, e.g. no formatting. Run
    from a folder of no project, by the shims an editor finds."""
    programs = {"llama.cpp": "llama-server", "github:taiki-e/cargo-llvm-cov": "cargo-llvm-cov llvm-cov"}
    failed: dict[str, str] = {}
    for tool in _tools():
        name, *args = programs.get(tool, tool.rpartition("/")[2]).split()
        command = [str(shim(name)), *args, "--help" if name == "dockerfmt" else "--version"]
        done = subprocess.run(command, cwd=tmp_path, check=False, capture_output=True, text=True, encoding="utf-8")
        if done.returncode:
            failed[tool] = done.stdout + done.stderr
    assert failed == {}
