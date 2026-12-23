"""Where things are on each system: the installed rscode, and the command-line tools mise installs."""

import os
import shutil
import sys
from pathlib import Path

WINDOWS, MACOS = sys.platform == "win32", sys.platform == "darwin"
EXE = ".exe" if WINDOWS else ""


def _root() -> Path:
    """The folder that holds rscode's program ($RSCODE_ROOT: one unpacked somewhere else)."""
    if root := os.environ.get("RSCODE_ROOT"):
        return Path(root)
    if MACOS:
        return Path("/Applications/RSCode.app/Contents")
    if WINDOWS:
        return Path(os.environ.get("LOCALAPPDATA", "")) / "Programs" / "RSCode"
    return Path("/usr/share/rscode")


ROOT = _root()
RESOURCES = ROOT / "Resources" if MACOS else ROOT
APP = ROOT / "MacOS" / "rscode" if MACOS else ROOT / f"rscode{EXE}"
APP_FILES = RESOURCES / "app" if MACOS else ROOT / "resources" / "app"
BUN = RESOURCES / f"bun{EXE}"


def mise_data() -> Path:
    if data := os.environ.get("MISE_DATA_DIR"):
        return Path(data)
    if WINDOWS:
        return Path(os.environ["LOCALAPPDATA"]) / "mise"
    return Path(os.environ.get("XDG_DATA_HOME") or Path.home() / ".local" / "share") / "mise"


def mise_config() -> Path:
    if config := os.environ.get("MISE_CONFIG_DIR"):
        return Path(config)
    return Path(os.environ.get("XDG_CONFIG_HOME") or Path.home() / ".config") / "mise"


def shim(tool: str) -> Path:
    """The stable path of a tool mise installs: it runs the version the folder wants."""
    return mise_data() / "shims" / f"{tool}{EXE}"


def mise() -> str | None:
    return shutil.which("mise")
