"""Where rscode keeps a profile, and the two records this setup edits: user settings and the disabled extensions."""

import json
import re
import sqlite3
from collections.abc import Mapping
from dataclasses import dataclass
from pathlib import Path

from rscode_setup.platforms import APP, APP_FILES

CLI_ENV = {"ELECTRON_RUN_AS_NODE": "1"}
DISABLED_KEY = "extensionsIdentifiers/disabled"


@dataclass(frozen=True)
class Profile:
    user_data_dir: Path = Path.home() / ".rscode"
    extensions_dir: Path = Path.home() / ".rscode" / "extensions"

    @property
    def settings(self) -> Path:
        return self.user_data_dir / "User" / "settings.json"

    @property
    def state_db(self) -> Path:
        return self.user_data_dir / "User" / "globalStorage" / "state.vscdb"

    def cli(self) -> list[str]:
        """The rscode command line, pointed at this profile. Run with CLI_ENV, as rscode's own launcher does."""
        folders = ["--user-data-dir", str(self.user_data_dir), "--extensions-dir", str(self.extensions_dir)]
        return [str(APP), str(APP_FILES / "out" / "cli.js"), *folders]


_JSONC = re.compile(r'"(?:\\.|[^"\\])*"|//[^\n]*|/\*.*?\*/|,(?=\s*[}\]])', re.DOTALL)


def load_jsonc(text: str) -> dict[str, object]:
    """JSON with comments and trailing commas, as VS Code reads settings files."""
    stripped = _JSONC.sub(lambda m: m.group(0) if m.group(0).startswith('"') else "", text)
    data: object = json.loads(stripped) if stripped.strip() else {}
    if not isinstance(data, dict):
        msg = "a settings file must hold a JSON object"
        raise TypeError(msg)
    return data


def merge_settings(current: Mapping[str, object], ours: Mapping[str, object], removed: list[str]) -> dict[str, object]:
    """Our keys win, keys we no longer manage go, every other key of the user stays as it is."""
    merged = {k: v for k, v in current.items() if k not in removed}
    merged.update(ours)
    return merged


def _read_item(db: Path, key: str) -> object:
    if not db.exists():
        return None
    with sqlite3.connect(db) as conn:
        conn.execute("create table if not exists ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)")
        row = conn.execute("select value from ItemTable where key = ?", (key,)).fetchone()
    return json.loads(row[0]) if row else None


def _write_item(db: Path, key: str, value: object) -> None:
    db.parent.mkdir(parents=True, exist_ok=True)
    with sqlite3.connect(db) as conn:
        conn.execute("create table if not exists ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)")
        conn.execute("insert into ItemTable (key, value) values (?, ?)", (key, json.dumps(value)))


def read_disabled(db: Path) -> list[str]:
    entries = _read_item(db, DISABLED_KEY)
    return [e["id"] for e in entries] if isinstance(entries, list) else []


def write_disabled(db: Path, ids: list[str]) -> None:
    """Profile-level disabled extensions, the record the Extensions view writes on "Disable"."""
    _write_item(db, DISABLED_KEY, [{"id": i} for i in ids])
