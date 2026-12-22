"""The GitHub step of `apply`, on a stand-in for gh that records what it is asked."""

import sys
from pathlib import Path

import pytest

from rscode_setup import github

GH = """#!/bin/sh
echo "$*" >> "$0.log"
case "$1 $2" in
  "auth token") [ "SCOPES" != none ] ;;
  "api "*) printf 'HTTP/2.0 200 OK\\r\\nX-Oauth-Scopes: SCOPES\\r\\n\\r\\n{}' ;;
esac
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
    gh = tmp_path / "gh"
    gh.write_text(GH.replace("SCOPES", scopes))
    gh.chmod(0o755)
    monkeypatch.setenv("PATH", f"{tmp_path}:/usr/bin:/bin")
    monkeypatch.setattr(sys.stdin, "isatty", lambda: terminal)
    changes = github.sign_in()
    changing = [c for c in Path(f"{gh}.log").read_text().splitlines() if c.startswith(("auth login", "auth refresh"))]
    assert changing == ([CASES[scopes]] if CASES[scopes] and terminal else [])
    assert bool(changes) == bool(CASES[scopes])
