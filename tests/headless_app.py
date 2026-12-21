"""The rscode the tests start: a copy of the installed app that never shows a window and never takes focus.

rscode has no headless mode on macOS, and its hidden start still activates for a moment, which switches the user's
Space. So the tests run a copy that loads tests/headless/headless.m, which blocks activating and showing windows. The
installed app's hardened signature refuses such a library: the copy is signed locally (ad hoc) with the entitlement
that allows it. macOS won't run a re-signed app that still carries the quarantine mark, so the copy, and only the
copy, loses it. The installed app is never changed."""

import hashlib
import os
import plistlib
import shutil
import subprocess
import time
from pathlib import Path

from rscode_setup.profile import APP

SOURCES = Path(__file__).parent / "headless"
MARK = "RSCODE_HEADLESS_MARK"


def _run(*command: str | Path) -> str:
    return subprocess.run([str(c) for c in command], capture_output=True, text=True, check=True).stdout


def build(cache: Path) -> tuple[Path, Path]:
    """(app binary, library), made again when the installed rscode or the library's source changes."""
    bundle = APP.parents[2]
    folder = cache / "headless"
    copy, library, stamp = folder / bundle.name, folder / "headless.dylib", folder / "stamp"
    binary = copy / APP.relative_to(bundle)
    digest = hashlib.sha256((bundle / "Contents/_CodeSignature/CodeResources").read_bytes())
    digest.update((bundle / "Contents/Info.plist").read_bytes())
    for source in (*sorted(SOURCES.iterdir()), Path(__file__)):
        digest.update(source.read_bytes())
    if stamp.exists() and stamp.read_text() == digest.hexdigest():
        return binary, library
    shutil.rmtree(folder, ignore_errors=True)
    folder.mkdir(parents=True)
    _run("clang", "-dynamiclib", "-fobjc-arc", "-framework", "AppKit", "-o", library, SOURCES / "headless.m")
    _run("codesign", "-s", "-", "-f", library)
    _run("/bin/cp", "-Rc", bundle, copy)  # an APFS clone: no disk space used
    info = copy / "Contents/Info.plist"
    info.write_bytes(plistlib.dumps(plistlib.loads(info.read_bytes()) | {"LSBackgroundOnly": True}))
    # Apple's own xattr: a Python package of the same name, without -r, may come first on PATH.
    _run("/usr/bin/xattr", "-dr", "com.apple.quarantine", copy)
    entitlements = SOURCES / "entitlements.plist"
    _run("codesign", "-s", "-", "-f", "--options", "runtime", "--entitlements", entitlements, copy)
    # --version opens no window: the place to check that the library really loads.
    mark = folder / "mark"
    environment = {**os.environ, "DYLD_INSERT_LIBRARIES": str(library), MARK: str(mark)}
    subprocess.run([binary, "--version"], env=environment, check=True, capture_output=True, timeout=60)
    if not mark.exists():
        msg = "the test copy of rscode runs without tests/headless: it would open windows"
        raise RuntimeError(msg)
    stamp.write_text(digest.hexdigest())
    return binary, library


def start(cache: Path, args: list[str], env: dict[str, str], mark: Path) -> subprocess.Popen[bytes]:
    """Start the copy; kill it at once, long before a window could show (about 1.5 s), if the library isn't loaded."""
    binary, library = build(cache)
    mark.unlink(missing_ok=True)
    app = subprocess.Popen(
        [str(binary), *args],
        env={**env, "DYLD_INSERT_LIBRARIES": str(library), MARK: str(mark)},
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    deadline = time.monotonic() + 1
    while not mark.exists():
        if time.monotonic() > deadline:
            app.kill()
            msg = "tests/headless didn't load: rscode killed before it could open a window"
            raise RuntimeError(msg)
        time.sleep(0.005)
    return app
