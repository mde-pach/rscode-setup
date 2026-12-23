"""The command-line tools of config/tools.toml come from a mise of the tests' own, first on PATH: neither this machine's
tools nor its mise configuration take part."""

import os
import shutil
from pathlib import Path

HOME = Path(__file__).resolve().parents[1] / ".cache" / "mise"

found = shutil.which("mise")
if found is None:
    msg = "the tests need mise: https://mise.jdx.dev/installing-mise.html"
    raise RuntimeError(msg)
folders = {"DATA": "data", "CONFIG": "config", "CACHE": "cache", "STATE": "state"}
os.environ.update({f"MISE_{name}_DIR": str(HOME / folder) for name, folder in folders.items()})
os.environ["PATH"] = os.pathsep.join([str(HOME / "data" / "shims"), str(Path(found).parent), os.environ["PATH"]])
