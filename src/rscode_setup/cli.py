"""`rscode-setup apply`: bring a profile to the state described by config/ (idempotent, re-run to update)."""

import argparse
import json
import os
import subprocess
from pathlib import Path

from rscode_setup import extensions, github, model
from rscode_setup.profile import Profile, load_jsonc, merge_settings, read_disabled, write_disabled

ROOT = Path(__file__).resolve().parents[2]
CONFIG = ROOT / "config"


def load_config() -> tuple[dict[str, str], dict[str, str], dict[str, object], list[str]]:
    pins = json.loads((CONFIG / "extensions.json").read_text())
    settings = load_jsonc((CONFIG / "settings.jsonc").read_text())
    removed: list[str] = json.loads((CONFIG / "removed-settings.json").read_text())
    return pins["global"], pins["perFolder"], settings, removed


def rscode_running(profile: Profile) -> bool:
    """A running rscode on this profile: its command line names the profile's data dir, or none for the default."""
    out = subprocess.run(
        ["pgrep", "-fl", "RSCode.app/Contents/MacOS/rscode"], capture_output=True, text=True, check=False
    )
    default = profile.user_data_dir == Profile().user_data_dir
    for line in out.stdout.splitlines():
        if f"--user-data-dir {profile.user_data_dir}" in line or (default and "--user-data-dir" not in line):
            return True
    return False


def default_config_home() -> Path:
    """Where ruff, ty and other CLI tools look for user-level config (XDG, also on macOS)."""
    return Path(os.environ.get("XDG_CONFIG_HOME") or Path.home() / ".config")


def write_home_files(config_home: Path) -> list[str]:
    """Copies config/home/ into `config_home`; a differing file is kept as `<name>.bak` first."""
    changes: list[str] = []
    for source in sorted(p for p in (CONFIG / "home").rglob("*") if p.is_file() and ".ruff_cache" not in p.parts):
        target = config_home / source.relative_to(CONFIG / "home")
        if target.exists() and target.read_bytes() == source.read_bytes():
            continue
        if target.exists():
            target.replace(target.with_name(target.name + ".bak"))
            changes.append(f"kept the previous {target} as {target.name}.bak")
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(source.read_bytes())
        changes.append(f"wrote {target}")
    return changes


def install_extensions(profile: Profile, *, force_devkit: bool) -> list[str]:
    """The pinned extensions, then ours."""
    changes: list[str] = []
    pins_global, pins_folder, _, _ = load_config()
    have = extensions.installed(profile)
    for ext, version in {**pins_global, **pins_folder}.items():
        if have.get(ext.lower()) != version:
            extensions.install(profile, f"{ext}@{version}")
            changes.append(f"extension {ext} {have.get(ext.lower(), '-')} -> {version}")
    for ext in extensions.RENAMED:
        if ext in have:
            extensions.uninstall(profile, ext)
            changes.append(f"extension {ext} removed")
    for ext, folder in extensions.OWN.items():
        vsix, version = extensions.pack_devkit(ROOT / folder, ROOT / "dist")
        if have.get(ext) != version or force_devkit:
            extensions.install(profile, str(vsix))
            changes.append(f"extension {ext} -> {version}")
    return changes


def apply(  # noqa: PLR0913 -- one switch per step
    profile: Profile,
    *,
    brew: bool,
    models: bool,
    sign_in: bool = False,
    config_home: Path | None = None,
    force_devkit: bool = False,
) -> list[str]:
    """Returns one line per change made."""
    changes: list[str] = []
    if brew:
        subprocess.run(["brew", "bundle", "--file", str(ROOT / "Brewfile")], check=True)
    if sign_in:  # first: the only step that needs the user, the rest can run unattended
        changes += github.sign_in()
    _, pins_folder, settings, removed = load_config()
    # Per-folder extensions start disabled; `disabled` ones stay so. ms-python.python's extension pack brings
    # ms-python.vscode-python-envs back on install: we use the Python extension's own environment selection, and with
    # it enabled, tools (mypy, flake8, pylint) call its partial API and fail to start.
    always_off: list[str] = json.loads((CONFIG / "extensions.json").read_text()).get("disabled", [])
    disabled = read_disabled(profile.state_db)
    off = [*pins_folder, *always_off]
    wanted = disabled + [e for e in off if e not in disabled]
    if wanted != disabled and rscode_running(profile):
        msg = "quit rscode first: the running app would overwrite the list of disabled extensions"
        raise SystemExit(msg)
    changes += install_extensions(profile, force_devkit=force_devkit)
    if wanted != disabled:
        write_disabled(profile.state_db, wanted)
        changes.append(f"disabled: {', '.join(e for e in wanted if e not in disabled)}")

    current = load_jsonc(profile.settings.read_text()) if profile.settings.exists() else {}
    merged = merge_settings(current, settings, removed)
    if merged != current:
        profile.settings.parent.mkdir(parents=True, exist_ok=True)
        profile.settings.write_text(json.dumps(merged, indent=2, ensure_ascii=False) + "\n")
        changed = sorted(k for k in merged.keys() | current.keys() if merged.get(k) != current.get(k))
        changes.append(f"settings: {', '.join(changed)}")

    changes += write_home_files(config_home or default_config_home())

    if models:
        for repo in model.MODELS.values():
            model.fetch(repo)
    return changes


def main() -> None:
    parser = argparse.ArgumentParser(prog="rscode-setup")
    sub = parser.add_subparsers(dest="command", required=True)
    cmd = sub.add_parser("apply", help="install pinned extensions, write user settings, fetch completion models")
    cmd.add_argument("--user-data-dir", type=Path, default=Profile().user_data_dir)
    cmd.add_argument("--extensions-dir", type=Path)
    cmd.add_argument("--config-home", type=Path, help="user-level tool config (default: $XDG_CONFIG_HOME or ~/.config)")
    cmd.add_argument("--no-brew", action="store_true", help="skip `brew bundle`")
    cmd.add_argument("--no-github", action="store_true", help="skip the GitHub sign-in")
    cmd.add_argument("--no-models", action="store_true", help="skip downloading the completion models")
    cmd.add_argument("--force-devkit", action="store_true", help="reinstall devkit even at the same version")
    args = parser.parse_args()
    profile = Profile(args.user_data_dir, args.extensions_dir or args.user_data_dir / "extensions")
    changes = apply(
        profile,
        brew=not args.no_brew,
        models=not args.no_models,
        sign_in=not args.no_github,
        config_home=args.config_home,
        force_devkit=args.force_devkit,
    )
    print("\n".join(changes) if changes else "already up to date")
