"""devkit's correction of rscode's tagged test profiles: each test still goes to the profile it is tagged for."""

import json
import subprocess
from pathlib import Path

import pytest
from conftest import unexpected_errors
from setup import BUN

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
    source = Path(__file__).parent.parent / "extension-early" / "src" / "testingfix.js"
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


# What the Python extension does on Windows: a server, whose reader takes a turn for each message, and goes at the close.
PIPE_SERVER = """
const { EventEmitter } = require('events');
const [source, held, name, count] = process.argv.slice(1);
const net = { createServer: listener => ({ listen() {}, connect: socket => listener(socket) }) };
if (held === 'true') require(source).serverPipes(net);
const got = [];
let reading = true, closed = false;
const queue = [];
const next = () => { if (queue.length) { const m = queue.shift(); if (reading) got.push(m); setImmediate(next); } };
const server = net.createServer(socket => {
  socket.on('data', data => {
    queue.push(...String(data).split('content-length: ').slice(1));
    setImmediate(next);
  });
  socket.on('close', () => { closed = true; reading = false; });
});
server.listen(name);
const socket = new EventEmitter();
server.connect(socket);
socket.emit('data', Buffer.from(Array.from({ length: Number(count) }, (_, i) => 'content-length: ' + i).join('')));
socket.emit('end');
socket.emit('close', false);
setTimeout(() => console.log(JSON.stringify({ got: got.length, closed })), 300);
"""
DISCOVERY = r"\\.\pipe\python-test-discovery-6ab741"


@pytest.mark.parametrize(
    ("held", "name", "count", "got"),
    [
        (False, DISCOVERY, 1, 0),  # the bug: a list that never arrives
        (True, DISCOVERY, 1, 1),
        (True, r"\\.\pipe\python-test-results-bf1e79", 3000, 3000),
        (True, r"\\.\pipe\another", 1, 0),  # other pipes are left alone
    ],
)
def test_a_pipe_closes_once_its_messages_are_read(*, held: bool, name: str, count: int, got: int) -> None:
    source = Path(__file__).parent.parent / "extension-early" / "src" / "testingfix.js"
    command = [BUN, "-e", PIPE_SERVER, str(source), json.dumps(held), name, str(count)]
    out = subprocess.run(command, capture_output=True, text=True, check=False)
    assert json.loads(out.stdout or "null") == {"got": got, "closed": True}, out.stderr
