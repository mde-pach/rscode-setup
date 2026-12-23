"""The window's CPU and memory count what it started, and no process of another program."""

import json
import subprocess
from pathlib import Path

import pytest
from setup import BUN

SOURCE = Path(__file__).parent.parent / "extension-early" / "src" / "resources.js"
SCRIPT = """
const { parse, tree } = require(process.argv[1]);
console.log(JSON.stringify(tree(parse(process.argv[2], parseFloat), [10]).map(p => p.pid)));
"""


@pytest.mark.parametrize(
    ("listed", "counted"),
    [
        # pid, parent, KB, CPU time, program
        ("10 1 5 0.1 host\n11 10 5 0.1 server\n12 11 5 0.1 worker\n20 1 5 0.1 other", [10, 11, 12]),
        # Windows, with when each began: 20's parent was an earlier 11, and 21 is 20's.
        (
            "10 1 5 1/50 host\n11 10 5 1/60 server\n20 11 5 1/7 wininit\n21 20 5 1/8 services\n12 11 5 1/60 w",
            [10, 11, 12],
        ),
    ],
)
def test_a_window_counts_what_it_started(listed: str, counted: list[int]) -> None:
    out = subprocess.run([str(BUN), "-e", SCRIPT, str(SOURCE), listed], capture_output=True, text=True, check=False)
    assert json.loads(out.stdout or "null") == counted, out.stderr
