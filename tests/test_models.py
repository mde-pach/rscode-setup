"""devkit's "Add a model…": what fits this machine, and which files of a repository are models. No network."""

import json
import subprocess
from pathlib import Path

import pytest

from rscode_setup.extensions import BUN

SCRIPT = """
import { mock } from 'bun:test';
mock.module('vscode', () => ({ workspace: {} }));
const browse = require(process.argv[1]);
const [name, ...args] = JSON.parse(process.argv[2]);
console.log(JSON.stringify(browse[name](...args)));
"""


def call(name: str, *args: object) -> object:
    source = Path(__file__).parent.parent / "extension" / "src" / "browse.js"
    command = [BUN, "-e", SCRIPT, str(source), json.dumps([name, *args])]
    out = subprocess.run(command, capture_output=True, text=True, check=False)
    assert out.returncode == 0, out.stderr
    result: object = json.loads(out.stdout)
    return result


GB = 10**9


@pytest.mark.parametrize(("size", "expected"), [(5, "good"), (6, "tight"), (11, "tight"), (12, "no")])
def test_a_model_fits_with_room_for_the_rest(size: int, expected: str) -> None:
    """12 GB usable: a model and 1 GB of conversation, in half of it (good) or in all of it (tight)."""
    assert call("fit", size * GB, 12 * GB) == expected


def test_only_whole_models_are_offered_best_first() -> None:
    sizes = {
        "README.md": 1,
        "Qwen3.5-4B-Q4_K_M.gguf": 3,
        "Qwen3.5-4B-UD-Q8_K_XL.gguf": 6,
        "qwen2.5-coder-1.5b-q8_0.gguf": 2,
        "mmproj-F16.gguf": 1,
        "big-Q4_K_M-00001-of-00003.gguf": 40,
    }
    files = call("modelFiles", [{"path": path, "size": size} for path, size in sizes.items()])
    assert isinstance(files, list)
    assert [f["quant"] for f in files] == ["UD-Q8_K_XL", "Q4_K_M", "q8_0"]
