"""`apply` on an isolated profile: what lands on disk."""

import json
import re
import subprocess

import pytest
from conftest import CONFIG_HOME, REPO

from rscode_setup.cli import CONFIG, apply
from rscode_setup.extensions import OWN, installed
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
    apply(profile, brew=False, models=False, config_home=CONFIG_HOME)
    after = load_jsonc(profile.settings.read_text())
    assert after["workbench.colorTheme"] == "Mine"
    assert {k: after[k] for k in settings} == settings


def test_apply_is_idempotent(profile: Profile) -> None:
    apply(profile, brew=False, models=False, config_home=CONFIG_HOME)
    assert apply(profile, brew=False, models=False, config_home=CONFIG_HOME) == []


@pytest.mark.usefixtures("profile")
def test_user_level_tool_config_is_written() -> None:
    assert (CONFIG_HOME / "ruff" / "ruff.toml").read_text() == (CONFIG / "home" / "ruff" / "ruff.toml").read_text()


def test_brewfile_tools_are_installed() -> None:
    """Extensions call these binaries (shfmt, sqruff, biome…): a missing one fails silently, e.g. no formatting."""
    out = subprocess.run(
        ["brew", "bundle", "check", "--no-upgrade", "--file", str(REPO / "Brewfile")],
        check=False,
        capture_output=True,
        text=True,
    )
    assert out.returncode == 0, out.stdout + out.stderr
