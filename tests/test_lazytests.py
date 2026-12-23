"""The first tests of an extension that is slow to start still reach rscode, which asks for them once."""

import json
import subprocess
from pathlib import Path

import pytest
from setup import BUN

SOURCE = Path(__file__).parent.parent / "extension-early" / "src" / "lazytests.js"
SCRIPT = """
const [source, id, early, empty] = process.argv.slice(1);
let asks;
class Controller {
  id = id;
  items = { size: 0 };
  createTestItem() {}
  createTestRun() {}
  get resolveHandler() { return undefined; }
  set resolveHandler(handler) { asks = handler; }
}
const controller = new Controller();
require(source).add(controller);
if (early === 'true') asks(undefined);
let asked = 0;
controller.resolveHandler = async item => { if (!item && ++asked > Number(empty)) controller.items.size = 1; };
if (early !== 'true') asks(undefined);
setTimeout(() => { console.log(JSON.stringify({ asked, listed: controller.items.size })); process.exit(); }, 2500);
"""


@pytest.mark.parametrize(
    ("controller", "early", "empty", "asked", "listed"),
    [
        ("pytest", False, 0, 1, 1),
        ("pytest", True, 0, 1, 1),  # rscode asked before the extension had a handler
        ("pytest", False, 9, 1, 0),  # a project without tests: not asked again
        ("rustAnalyzerTestController", True, 2, 3, 1),  # still loading the project, twice
    ],
)
def test_the_first_tests_are_asked_for(controller: str, *, early: bool, empty: int, asked: int, listed: int) -> None:
    command = [BUN, "-e", SCRIPT, str(SOURCE), controller, json.dumps(early), str(empty)]
    out = subprocess.run(command, capture_output=True, text=True, check=True)
    assert json.loads(out.stdout) == {"asked": asked, "listed": listed}
