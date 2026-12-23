"""Start-up time budgets: from launch to a usable window, and to each language tool's first diagnostic."""

import os
import time
from collections.abc import Callable
from pathlib import Path

import pytest
from conftest import SharedWindow

pytestmark = pytest.mark.editor

Make = Callable[[str], Path]

# Budgets about 1.5x what was measured on an M-series Mac (2026-12-21; two runs, within 10%): a regression (a slow
# extension, a tool started twice) shows up, ordinary noise doesn't.
# GitHub's machines are slower, by how much varies: there, only a start several times too long shows.
SLOWER = 5 if os.environ.get("CI") else 1
READY_MS = 3000  # measured 1.7-2.0 s: the window and extension host up, extensions activated on start-up
# fixture, file, {source: budget for its first diagnostic in ms}
STACKS = {
    "python": ("py-bare", "a.py", {"Ruff": 4500, "ty": 5000}),  # measured 2.8-3.1 s and 2.9-3.3 s
    "typescript": ("ts-bare", "a.ts", {"ts": 4000}),  # measured 2.4-2.5 s
    "rust": ("rs-bare", "src/lib.rs", {"rustc": 6500}),  # measured 4.2-4.3 s (a cargo check of a dependency-free crate)
}


@pytest.mark.parametrize("stack", STACKS)
def test_startup_budget(editor: Callable, workspace: Make, shared_window: SharedWindow, stack: str) -> None:
    fixture, file, sources = STACKS[stack]
    shared_window.quit()  # a start of its own
    folder = workspace(fixture)
    launched = time.time() * 1000
    r = editor(folder, "startup", file=file, sources=list(sources))
    ready = r.result["ready"] - launched
    first = {s: round(t - launched) for s, t in r.result["first"].items()}
    assert set(first) == set(sources), f"no diagnostic from {set(sources) - set(first)}"
    assert ready <= READY_MS * SLOWER, f"window ready after {ready:.0f} ms"
    assert {s: t for s, t in first.items() if t > sources[s] * SLOWER} == {}, f"budgets {sources}"
