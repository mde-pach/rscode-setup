"""`rscode-setup apply`: bring a profile to the state described by config/ (idempotent, re-run to update)."""

import argparse
import json
import os
import subprocess
from pathlib import Path

from rscode_setup import extensions, github, platforms
from rscode_setup.profile import Profile, load_jsonc, merge_settings, read_disabled, write_disabled

ROOT = Path(__file__).resolve().parents[2]
CONFIG = ROOT / "config"


def here(settings: dict[str, object]) -> dict[str, object]:
    """The settings on this system: the paths `${…}` stands for, without what it has no tool for."""
    paths = {"${tombi}": str(platforms.shim("tombi")), "${bun}": str(platforms.BUN)}
    filled = {k: paths.get(v, v) if isinstance(v, str) else v for k, v in settings.items()}
    if platforms.WINDOWS:  # dockerfmt has no Windows build
        filled = {k: v for k, v in filled.items() if k not in ("[dockerfile]", "customLocalFormatters.formatters")}
    return filled


def install_tools() -> list[str]:
    """The list in a file of its own in mise's user-level configuration, so the user's own stays theirs."""
    mise = platforms.mise()
    if mise is None:
        msg = "mise is needed for the command-line tools: https://mise.jdx.dev/installing-mise.html"
        raise SystemExit(msg)
    target = platforms.mise_config() / "conf.d" / "rscode.toml"
    wanted = (CONFIG / "tools.toml").read_text(encoding="utf-8")
    changes: list[str] = []
    if not target.exists() or target.read_text(encoding="utf-8") != wanted:
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(wanted, encoding="utf-8")
        changes.append(f"wrote {target}")
    # From the home folder: a project's own mise.toml isn't what is installed here.
    subprocess.run([mise, "install", "--yes"], cwd=Path.home(), check=True)
    subprocess.run([mise, "reshim"], cwd=Path.home(), check=True)
    return changes


def load_config() -> tuple[dict[str, str], dict[str, str], dict[str, object], list[str]]:
    pins = json.loads((CONFIG / "extensions.json").read_text())
    settings = here(load_jsonc((CONFIG / "settings.jsonc").read_text(encoding="utf-8")))
    removed: list[str] = json.loads((CONFIG / "removed-settings.json").read_text())
    return pins["global"], pins["perFolder"], settings, removed


def rscode_running(profile: Profile) -> bool:
    """A running rscode on this profile: its command line names the profile's data dir, or none for the default."""
    if platforms.WINDOWS:
        query = "Get-CimInstance Win32_Process -Filter \"Name='rscode.exe'\" | ForEach-Object CommandLine"
        command = ["powershell", "-NoProfile", "-Command", query]
    else:
        command = ["pgrep", "-fl" if platforms.MACOS else "-fa", str(platforms.APP)]
    out = subprocess.run(command, capture_output=True, text=True, check=False)
    default = profile.user_data_dir == Profile().user_data_dir
    for line in out.stdout.splitlines():
        if f"--user-data-dir {profile.user_data_dir}" in line or (default and "--user-data-dir" not in line):
            return True
    return False


def default_config_home() -> Path:
    """Where ruff, ty and other CLI tools look for user-level config (XDG, also on macOS)."""
    if platforms.WINDOWS:
        return Path(os.environ["APPDATA"])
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


def apply(
    profile: Profile,
    *,
    tools: bool,
    sign_in: bool = False,
    config_home: Path | None = None,
    force_devkit: bool = False,
) -> list[str]:
    """Returns one line per change made."""
    changes: list[str] = []
    if tools:
        changes += install_tools()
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

    current = load_jsonc(profile.settings.read_text(encoding="utf-8")) if profile.settings.exists() else {}
    merged = merge_settings(current, settings, removed)
    if merged != current:
        profile.settings.parent.mkdir(parents=True, exist_ok=True)
        profile.settings.write_text(json.dumps(merged, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
        changed = sorted(k for k in merged.keys() | current.keys() if merged.get(k) != current.get(k))
        changes.append(f"settings: {', '.join(changed)}")

    changes += write_home_files(config_home or default_config_home())

    return changes


def main() -> None:
    parser = argparse.ArgumentParser(prog="rscode-setup")
    sub = parser.add_subparsers(dest="command", required=True)
    cmd = sub.add_parser("apply", help="install pinned extensions, write user settings")
    cmd.add_argument("--user-data-dir", type=Path, default=Profile().user_data_dir)
    cmd.add_argument("--extensions-dir", type=Path)
    cmd.add_argument("--config-home", type=Path, help="user-level tool config (default: $XDG_CONFIG_HOME or ~/.config)")
    cmd.add_argument("--no-tools", action="store_true", help="skip the command-line tools")
    cmd.add_argument("--no-github", action="store_true", help="skip the GitHub sign-in")
    cmd.add_argument("--force-devkit", action="store_true", help="reinstall devkit even at the same version")
    args = parser.parse_args()
    profile = Profile(args.user_data_dir, args.extensions_dir or args.user_data_dir / "extensions")
    changes = apply(
        profile,
        tools=not args.no_tools,
        sign_in=not args.no_github,
        config_home=args.config_home,
        force_devkit=args.force_devkit,
    )
    print("\n".join(changes) if changes else "already up to date")
