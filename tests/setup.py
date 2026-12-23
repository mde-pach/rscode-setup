"""The setup of this checkout on this machine, applied by kixit's `rscode` recipe to a profile of the tests' own."""

import dataclasses
import json
import os
import sys
from dataclasses import dataclass
from pathlib import Path

from kixit.adapters.machine import MachineFiles, find
from kixit.adapters.rscode import MachineSettings
from kixit.app import setup as kixit
from kixit.cli.prompts import Defaults
from kixit.recipes.rscode import bundle as bundles
from kixit.recipes.rscode.bundle import Bundle
from kixit.recipes.rscode.recipe import RSCode

from rscode_setup.bundle import CONFIG, bundle

WINDOWS, MACOS = sys.platform == "win32", sys.platform == "darwin"
EXE = ".exe" if WINDOWS else ""

_editor = find().editor
if _editor is None:
    msg = "the tests run in rscode, which isn't installed (or name its folder in RSCODE_ROOT)"
    raise RuntimeError(msg)
APP, BUN = _editor.program, str(_editor.bun)
APP_FILES = _editor.cli.parents[1]


@dataclass(frozen=True)
class Profile:
    user_data_dir: Path
    extensions_dir: Path

    @property
    def settings(self) -> Path:
        return self.user_data_dir / "User" / "settings.json"

    @property
    def state_db(self) -> Path:
        return self.user_data_dir / "User" / "globalStorage" / "state.vscdb"


@dataclass(frozen=True)
class Pins:
    everywhere: dict[str, str]
    per_folder: dict[str, str]


def pins() -> Pins:
    listed = json.loads((CONFIG / "extensions.json").read_text(encoding="utf-8"))
    return Pins(listed["global"], listed["perFolder"])


def build(folder: Path) -> Bundle:
    bundle(folder, "tests", BUN)
    return bundles.load(folder)


class Setup:
    """The recipe, pointed at a profile."""

    def __init__(self, built: Bundle, profile: Profile, tool_config: Path) -> None:
        self.bundle = built
        self.machine = dataclasses.replace(
            find(),
            data=profile.user_data_dir,
            extensions=profile.extensions_dir,
            tool_config=tool_config,
            shell=None,  # the user's own startup file
        )
        self.recipe = RSCode(built, self.machine, github=False)

    def settings(self) -> dict[str, object]:
        """The settings the setup writes on this system."""
        return self.recipe.user_settings()

    def extensions(self) -> dict[str, str]:
        reader = MachineSettings(self.machine, self.bundle, interactive=False)
        return {name: reader.read(f"extension:{name}") for name in self.bundle.extensions} | {
            name: reader.read(f"own:{name}") for name in self.bundle.own
        }

    def apply(self) -> list[str]:
        """What it changed: nothing when it was already set up."""
        target = MachineSettings(self.machine, self.bundle, interactive=False)
        ctx = kixit.Context(MachineFiles(), None, target, None, Defaults(), "0.0.0")
        inspection = kixit.inspect(self.recipe, ctx)
        assert not inspection.blocked, inspection.blocked
        plan = kixit.plan(self.recipe, ctx, inspection, customise=False).plan
        # The user's own PATH, in Windows' registry: only a machine that is thrown away is changed.
        wanted = [s for s in plan.setting_changes if s.key != "path" or os.environ.get("CI")]
        plan = dataclasses.replace(plan, settings=tuple(wanted))
        kixit.apply_files(plan, ctx.files)
        if plan.setting_changes:
            target.question(len(plan.setting_changes))  # refuses while the profile is open
        failed = [f"{s.label}: {error}" for s, error in kixit.apply_settings(plan, target) if error]
        assert failed == []
        return [*(c.path for c in plan.file_changes), *(s.label for s in plan.setting_changes)]
