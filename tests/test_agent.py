"""devkit's agent for a failing test, in its real sandbox, with a stand-in for the model: no editor."""

import json
import shutil
import socket
import subprocess
import sys
from collections.abc import Iterator
from pathlib import Path
from typing import Any

import pytest
from projects import copy, setup, user_env
from setup import BUN, WINDOWS

REPO = Path(__file__).parent.parent
pytestmark = [
    pytest.mark.skipif(WINDOWS, reason="the local model fixes tests in a sandbox, which Windows doesn't have"),
    pytest.mark.usefixtures("applied"),  # Pi
]


@pytest.fixture(scope="module")
def model() -> Iterator[str]:
    """The stand-in's address."""
    with socket.socket() as free:
        free.bind(("127.0.0.1", 0))
        port = free.getsockname()[1]
    command = [sys.executable, str(REPO / "tests" / "fake-llama-server"), "-hf", "fake", "--port", str(port)]
    server = subprocess.Popen(command, stderr=subprocess.DEVNULL)
    yield f"http://127.0.0.1:{port}"
    server.kill()
    server.wait()


def _run(**options: str) -> dict[str, Any]:
    subprocess.run([BUN, "install", "--frozen-lockfile"], cwd=REPO / "extension", capture_output=True, check=True)
    command = [BUN, str(REPO / "tests" / "fix.js"), json.dumps(options)]
    out = subprocess.run(command, env=user_env(), capture_output=True, text=True, check=False, timeout=150)
    assert out.stdout, out.stderr
    return json.loads(out.stdout.splitlines()[-1])


def test_the_agent_fixes_a_test(tmp_path: Path, model: str) -> None:
    root = copy("fix-test-py", tmp_path / "project")
    setup(root, "uv", "sync", "--frozen")
    test = {"file": str(root / "test_ranges.py"), "label": "test_above", "id": "test_ranges.py::test_above"}
    got = _run(project=str(root), url=model, **test)
    assert got["missing"] is None
    assert got.get("result", {}).get("passes"), got
    assert [c["file"] for c in got["result"]["changes"]] == ["ranges.py"]


@pytest.mark.skipif(sys.platform != "linux", reason="macOS's sandbox opens the whole computer")
def test_only_the_model_is_reached_from_the_sandbox(tmp_path: Path, model: str) -> None:
    """Not another program of this computer, nor the internet."""
    assert shutil.which("curl")
    with socket.create_server(("127.0.0.1", 0)) as other:
        urls = [f"{model}/health", f"http://127.0.0.1:{other.getsockname()[1]}", "http://example.com"]
        fetch = "; ".join(f"curl -s -m 3 -o /dev/null -w '%{{http_code}} ' {url}" for url in urls)
        port = other.getsockname()[1]
        through_proxy = f"curl -s -m 3 --noproxy '' -o /dev/null -w '%{{http_code}}' http://127.0.0.1:{port}"
        got = _run(project=str(tmp_path), url=model, command=f"{fetch}; {through_proxy}")
    direct, *others = got["result"]["output"].split()
    assert direct == "200", got
    assert not [code for code in others if code == "200"], got
