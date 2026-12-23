"""On Windows, direnv is started in `C:`, as it writes the folders the user allows (docs/rscode-issues.md E9)."""

import json
import subprocess
from pathlib import Path

import pytest
from setup import BUN

SOURCE = Path(__file__).parent.parent / "extension-early" / "src" / "drivecase.js"
SCRIPT = """
const [source, platform, file, cwd] = process.argv.slice(1);
const { ChildProcess } = require('child_process');
ChildProcess.prototype.spawn = options => { console.log(JSON.stringify(options.cwd)); };
require(source).register({ subscriptions: [] }, platform);
new ChildProcess().spawn({ file, cwd });
"""


@pytest.mark.parametrize(
    ("platform", "file", "cwd", "started_in"),
    [
        ("win32", "direnv", "c:\\a", "C:\\a"),
        ("win32", "D:\\mise\\shims\\direnv.exe", "c:\\a", "C:\\a"),
        ("win32", "node", "c:\\a", "c:\\a"),
        ("linux", "direnv", "/a", "/a"),
    ],
)
def test_direnv_starts_in_the_folder_as_it_writes_it(platform: str, file: str, cwd: str, started_in: str) -> None:
    out = subprocess.run(
        [BUN, "-e", SCRIPT, str(SOURCE), platform, file, cwd], capture_output=True, text=True, check=True
    )
    assert json.loads(out.stdout) == started_in
