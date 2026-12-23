"""Programs written for a test, in JavaScript, that take the place of a real one on every system."""

import subprocess
import tempfile
from pathlib import Path

from rscode_setup.platforms import BUN, WINDOWS

HEAD = "const fs = require('fs'); const { spawnSync } = require('child_process'); const args = process.argv.slice(2);\n"


def stand_in(folder: Path, name: str, script: str) -> Path:
    """`folder/name`, a program that runs `script` with its `args`. Windows starts only an .exe by its name: the script
    is built into a copy of rscode's Bun."""
    folder.mkdir(parents=True, exist_ok=True)
    if not WINDOWS:
        program = folder / name
        program.write_text(f"#!{BUN}\n{HEAD}{script}")
        program.chmod(0o755)
        return program
    program = folder / f"{name}.exe"
    with tempfile.TemporaryDirectory() as made:
        source = Path(made) / "main.js"
        source.write_text(HEAD + script, encoding="utf-8")
        command = [str(BUN), "build", "--compile", str(source), "--outfile", str(program)]
        subprocess.run(command, check=True, capture_output=True, cwd=made)
    return program
