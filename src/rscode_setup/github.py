"""The GitHub CLI's sign-in, with the permissions the GitHub extensions ask for (extension-github hands it to them)."""

import re
import subprocess
import sys

HOST = "github.com"
# GitHub Pull Requests reads people's emails with each pull request, and GitHub refuses the whole query without these.
SCOPES = ("repo", "workflow", "read:user", "user:email")
# `user` includes the two others.
COVERED_BY = {"read:user": "user", "user:email": "user"}


def missing_scopes() -> list[str] | None:
    """The permissions to add to the CLI's sign-in; None when it isn't signed in."""
    token = subprocess.run(["gh", "auth", "token", "--hostname", HOST], capture_output=True, check=False)
    if token.returncode:
        return None
    command = ["gh", "api", "--hostname", HOST, "--include", "user"]
    answer = subprocess.run(command, capture_output=True, text=True, check=True).stdout
    header = re.search(r"^x-oauth-scopes: *(.*)$", answer, re.IGNORECASE | re.MULTILINE)
    has = {s.strip() for s in header[1].split(",")} if header else set()
    return [s for s in SCOPES if s not in has and COVERED_BY.get(s) not in has]


def sign_in() -> list[str]:
    """Signs in, or adds what is missing: gh has the user confirm once, in the browser."""
    missing = missing_scopes()
    if missing == []:
        return []
    verb = "login" if missing is None else "refresh"
    scopes = ",".join(SCOPES if missing is None else missing)
    command = ["gh", "auth", verb, "--hostname", HOST, "--scopes", scopes]
    if not sys.stdin.isatty():
        return [f"GitHub sign-in left out (no terminal to confirm it in): {' '.join(command)}"]
    subprocess.run([*command, "--web"] if verb == "login" else command, check=True)
    return [f"GitHub sign-in: added {scopes}"]
