"""The GitHub step of `apply`, on a stand-in for gh that records what it is asked."""

import json
import os
import sys
from pathlib import Path

import pytest
from stand_in import stand_in

from rscode_setup import github

GH = """
fs.appendFileSync(LOG, args.join(' ') + '\\n');
if (args[0] === 'auth' && args[1] === 'token') process.exit(SCOPES === 'none' ? 1 : 0);
if (args[0] === 'api') process.stdout.write(`HTTP/2.0 200 OK\\r\\nX-Oauth-Scopes: ${SCOPES}\\r\\n\\r\\n{}`);
"""

# scopes gh has -> the command that completes them
CASES = {
    "none": "auth login --hostname github.com --scopes repo,workflow,read:user,user:email --web",
    "gist, repo, workflow": "auth refresh --hostname github.com --scopes read:user,user:email",
    "repo, user": "auth refresh --hostname github.com --scopes workflow",
    "repo, workflow, user": None,
}


@pytest.mark.parametrize("scopes", CASES)
@pytest.mark.parametrize("terminal", [True, False])
def test_missing_permissions_are_added(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, scopes: str, *, terminal: bool
) -> None:
    log = tmp_path / "log"
    stand_in(tmp_path, "gh", f"const LOG = {json.dumps(str(log))}, SCOPES = {json.dumps(scopes)};{GH}")
    monkeypatch.setenv("PATH", f"{tmp_path}{os.pathsep}{os.environ['PATH']}")
    monkeypatch.setattr(sys.stdin, "isatty", lambda: terminal)
    changes = github.sign_in()
    changing = [c for c in log.read_text().splitlines() if c.startswith(("auth login", "auth refresh"))]
    assert changing == ([CASES[scopes]] if CASES[scopes] and terminal else [])
    assert bool(changes) == bool(CASES[scopes])
