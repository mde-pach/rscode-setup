"""devkit's correction of rscode's tagged test profiles: each test still goes to the profile it is tagged for."""

import json
import subprocess
from pathlib import Path

import pytest
from conftest import unexpected_errors

from rscode_setup.extensions import BUN

SCRIPT = """
const calls = [];
class TestRunRequest { constructor(include, exclude, profile) { Object.assign(this, { include, exclude, profile }); } }
const tests = { createTestController: () => ({
  createTestRun() {},
  createRunProfile: (label, kind, runHandler, isDefault, tag) =>
    ({ label, kind, runHandler, isDefault, tag, dispose() {} }),
}) };
const extension = { id: 'a.b', extensionPath: '/x', packageJSON: { main: 'm' } };
require('module')._load = () => ({ tests });
const { register } = require(process.argv[1]);
register({ subscriptions: [] }, { extensions: { all: [extension] }, TestRunRequest }, m => { throw new Error(m); });
const controller = tests.createTestController();
const make = (name, kind = 1) => {
  const profile = controller.createRunProfile(name, kind, () => {}, true);
  profile.tag = { id: name }; // after its creation, as vitest does
  profile.runHandler = r => { calls.push([name, r.include ? r.include.map(t => t.id) : 'all', r.profile.label]); };
  return profile;
};
const [a, b] = [make('a'), make('b'), make('b', 2)];
const test = (id, tag) => ({ id, tags: [{ id: tag }] });
const [t1, t2] = [test('t1', 'a'), test('t2', 'b')];
const include = { one: [t1], other: [t2], both: [t1, t2], all: undefined }[process.argv[2]];
a.runHandler(new TestRunRequest(include, [], a));
console.log(JSON.stringify(calls));
"""

# what the user runs with package a's profile, the only one rscode picks -> (profile, its tests, the request's profile)
RUNS = {
    "one": [["a", ["t1"], "a"]],
    "other": [["b", ["t2"], "b"]],
    "both": [["a", ["t1"], "a"], ["b", ["t2"], "b"]],
    "all": [["a", "all", "a"], ["b", "all", "b"]],
}


@pytest.mark.parametrize("run", RUNS)
def test_each_test_runs_with_the_profile_it_is_tagged_for(run: str) -> None:
    source = Path(__file__).parent.parent / "extension-testing" / "src" / "testingfix.js"
    out = subprocess.run([BUN, "-e", SCRIPT, str(source), run], capture_output=True, text=True, check=False)
    assert json.loads(out.stdout or "null") == RUNS[run], out.stderr


ENDED = '[info] Session "test-mod tests" exited with code 9'
CLOSED = "[error] Error: read error"


@pytest.mark.parametrize("log", [(ENDED, CLOSED), (CLOSED, ENDED), (ENDED,)])
def test_a_debugger_that_closes_after_its_session_is_not_an_error(log: tuple[str, ...]) -> None:
    """The host logs the closed output or not, depending on which of two events comes first (seen once in the suite)."""
    assert unexpected_errors("LLDB-DAP.log", "\n".join(log)) == []


def test_a_debugger_that_dies_during_its_session_is_an_error() -> None:
    assert len(unexpected_errors("LLDB-DAP.log", f"[info] Starting debug session\n{CLOSED}")) == 1
