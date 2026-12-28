import contextlib
import json
import os
import re
import shutil
import sqlite3
import subprocess
import sys
import time
import warnings
from collections.abc import Callable, Iterator, Mapping
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import headless_app
import own_tools  # noqa: F401 -- first: the others find the tools it sets
import pytest
from projects import FIXTURES, PROJECTS, remove, sqltools_env, user_env
from setup import MACOS, WINDOWS, Profile, Setup, build, pins

REPO = Path(__file__).resolve().parents[1]
CACHE = REPO / ".cache"
# Tool user-level config (ruff, ty…) for the editors the tests launch, instead of the real ~/.config.
CONFIG_HOME = CACHE / "config"
COMPLETION_MODEL = "ggml-org/Qwen2.5-Coder-1.5B-Q8_0-GGUF"  # devkit's default (extension/src/server.js)


@pytest.fixture(scope="session")
def applied(tmp_path_factory: pytest.TempPathFactory) -> Setup:
    """This checkout's setup on one isolated profile, kept between runs: only what changed is applied again."""
    p = Profile(CACHE / "profile", CACHE / "profile" / "extensions")
    # What rscode and devkit saved per folder: pytest reuses its folder names, and every run must be a first open.
    shutil.rmtree(p.user_data_dir / "User" / "workspaceStorage", ignore_errors=True)
    # The Python extension keeps the interpreter picked for each folder in its global storage.
    if p.state_db.exists():
        with contextlib.closing(sqlite3.connect(p.state_db)) as db, db:
            db.execute("delete from ItemTable where key = 'ms-python.python'")
    setup = Setup(build(tmp_path_factory.mktemp("setup") / "bundle"), p, CONFIG_HOME)
    setup.apply()
    return setup


@pytest.fixture(scope="session")
def profile(applied: Setup) -> Profile:
    return Profile(applied.machine.data, applied.machine.extensions)


def pytest_collection_finish(session: pytest.Session) -> None:
    """Brings the completion model into memory while other tests run: llama-server reads its 1.6 GB file in one stream,
    14 s from this Mac's disk; 8 readers take a quarter of that."""
    if not any("test_errors_get_a_working_fix" in i.name or "completion" in i.name for i in session.items):
        return
    hub = Path.home() / ".cache/huggingface/hub" / f"models--{COMPLETION_MODEL.replace('/', '--')}"
    for file in hub.glob("snapshots/*/*.gguf"):
        size, part = file.stat().st_size, 8 << 20

        def read(offset: int, file: Path = file, part: int = part) -> None:
            with file.open("rb", buffering=0) as f:
                f.seek(offset)
                f.read(part)

        pool = ThreadPoolExecutor(8)
        for offset in range(0, size, part):
            pool.submit(read, offset)
        pool.shutdown(wait=False)


def _windows_tree() -> dict[int, tuple[int, str]]:
    import psutil  # noqa: PLC0415 -- a dependency on Windows only

    rows: dict[int, tuple[int, str]] = {}
    for p in psutil.process_iter(["pid", "ppid", "cmdline", "name"]):
        rows[p.info["pid"]] = (p.info["ppid"], " ".join(p.info["cmdline"] or [p.info["name"] or ""]))
    return rows


def _tree() -> dict[int, tuple[int, str]]:
    if WINDOWS:
        return _windows_tree()
    out = subprocess.run(["ps", "-axo", "pid=,ppid=,command="], capture_output=True, text=True, check=True).stdout
    rows: dict[int, tuple[int, str]] = {}
    for line in out.splitlines():
        if m := re.match(r"\s*(\d+)\s+(\d+)\s+(.*)", line):
            rows[int(m[1])] = (int(m[2]), m[3])
    return rows


def _descendants(root: int, rows: dict[int, tuple[int, str]]) -> dict[int, str]:
    found = {root}
    grew = True
    while grew:
        grew = False
        for pid, (ppid, _) in rows.items():
            if ppid in found and pid not in found:
                found.add(pid)
                grew = True
    return {pid: rows[pid][1] for pid in found - {root} if pid in rows}


@dataclass
class Run:
    exit_code: int
    result: dict[str, Any]
    processes: set[str] = field(default_factory=set)
    leftovers: list[str] = field(default_factory=list)
    errors: list[str] = field(default_factory=list)
    # (severity, extension, message) of each notification shown: severity 1 info, 2 warning, 3 error.
    notifications: list[tuple[int, str, str]] = field(default_factory=list)

    def problems(self) -> list[str]:
        """Logged errors and warning/error notifications: what a user would see go wrong."""
        shown = [
            f"notification from {ext}: {msg}"
            for severity, ext, msg in self.notifications
            if severity >= 2 and not any(ext == e and m in msg for e, m in KNOWN_NOTIFICATIONS)
        ]
        return self.errors + shown

    def saw(self, needle: str) -> bool:
        same = str.lower if WINDOWS else str  # a drive is written in either case
        return any(same(needle) in same(p) for p in self.processes)


def _start(
    profile: Profile, folder: Path, probe: str, env: dict[str, str], *, notes: Path, extra: list[str]
) -> subprocess.Popen[bytes]:
    """rscode (the windowless copy, tests/headless_app.py) on `folder` with a probe extension."""
    args = [
        "--user-data-dir",
        str(profile.user_data_dir),
        "--extensions-dir",
        str(profile.extensions_dir),
        str(folder),
        "--disable-workspace-trust",
        "--skip-welcome",
        f"--extensionDevelopmentPath={REPO / 'tests' / probe}",
        # testObserver: the probe runs the Test Explorer's tests and reads their results.
        "--enable-proposed-api=test.devkit-probe",
        *extra,
    ]
    hook = {
        "BUN_OPTIONS": f"--preload {(REPO / 'tests' / 'hooks' / 'notifications.js').as_posix()}",
        "RSCODE_TEST_NOTIFICATIONS": str(notes),
        "XDG_CONFIG_HOME": str(CONFIG_HOME),
        **({"APPDATA": str(CONFIG_HOME)} if WINDOWS else {}),
        # Started from a terminal, as `code` says it: rscode takes this environment instead of asking a login shell for
        # one, which depends on the user's shell files (`pyenv init` can block it until rscode gives up after 10 s).
        "VSCODE_CLI": "1",
    }
    return headless_app.start(CACHE, args, {**user_env(), **env, **hook}, notes.with_suffix(".mark"))


def _test_mode(disable: tuple[str, ...] = ()) -> list[str]:
    """Test mode keeps storage in memory, so the profile's disabled record is not read: disable the per-folder
    extensions as a real launch would find them."""
    return [
        f"--extensionTestsPath={REPO / 'tests' / 'probe'}",
        *(f"--disable-extension={ext}" for ext in (*pins().per_folder, *disable)),
    ]


def _leftovers(seen: dict[int, str], timeout_s: float = 6) -> list[str]:
    """Processes still alive once they had time to notice the editor is gone (devkit's watchdog polls every 2 s)."""
    deadline = time.monotonic() + timeout_s
    while True:
        alive = _tree()
        left = [cmd for pid, cmd in seen.items() if pid in alive and alive[pid][1] == cmd]
        if not left or time.monotonic() > deadline:
            return left
        time.sleep(0.1)


class LogTail:
    """What is appended to a profile's logs and to the notifications file from now on."""

    def __init__(self, logs: Path, notes: Path) -> None:
        self.logs, self.notes = logs, notes
        self.sizes = {log: log.stat().st_size for log in logs.rglob("*.log")} if logs.exists() else {}
        self.notes_size = notes.stat().st_size if notes.exists() else 0

    def errors(self) -> list[str]:
        found: list[str] = []
        for log in sorted(self.logs.rglob("*.log")):
            size, before = log.stat().st_size, self.sizes.get(log, 0)
            if size != before:  # smaller: written anew
                text = log.read_bytes()[before if size > before else 0 :].decode(errors="ignore")
                found += unexpected_errors(str(log.relative_to(self.logs)), text)
        return found

    def shown(self) -> list[tuple[int, str, str]]:
        data = self.notes.read_bytes()[self.notes_size :] if self.notes.exists() else b""
        return read_notifications(data.decode(errors="ignore"))


def launch(
    profile: Profile,
    folder: Path,
    out: Path,
    *,
    env: dict[str, str],
    probe: str,
    timeout_s: int,
    extra: tuple[str, ...] = (),
) -> Run:
    """Start an rscode of its own on `folder`, sample its process tree until it exits, then look for processes it
    left behind."""
    notes = out.with_suffix(".notifications")
    tail = LogTail(profile.user_data_dir / "logs", notes)
    app = _start(profile, folder, probe, {**env, "PROBE_OUT": str(out)}, notes=notes, extra=list(extra))
    seen: dict[int, str] = {}
    deadline = time.monotonic() + timeout_s
    while app.poll() is None and time.monotonic() < deadline:
        seen.update(_descendants(app.pid, _tree()))
        time.sleep(0.25)
    if app.poll() is None:
        app.kill()
    code = app.wait()
    left = _leftovers(seen)
    result = json.loads(out.read_text()) if out.exists() else {}
    return Run(code, result, set(seen.values()), left, tail.errors(), tail.shown())


NO_HOST_S = 20  # a window without any process of its own: its extension host is never coming


class SharedWindow:
    """One test-mode rscode for many scenarios (tests/probe/index.js). Scenarios on the same project (`lay_out`) run one
    after the other in the window as it is, with the language tools already up. Projects share nothing but the folder's
    path: before another one is laid out, the window is reloaded on the empty folder, so no tool of the previous one is
    still running in it, and reloaded again to run its first scenario. Storage is in memory, new at each reload."""

    def __init__(self, profile: Profile, home: Path, disable: tuple[str, ...] = ()) -> None:
        self.home, self.disable = home, disable
        self.folder = home / "project"
        self.folder.mkdir(parents=True)
        # A user data folder of its own: a second rscode started on the same one would hand over to this window.
        self.profile = Profile(home / "profile", profile.extensions_dir)
        self.profile.settings.parent.mkdir(parents=True)
        own = {"sqltools.languageServerEnv": sqltools_env()}
        self.profile.settings.write_text(json.dumps(json.loads(profile.settings.read_text()) | own))
        self.job, self.notes = home / "job" / "job.json", home / "notifications"
        self.job.parent.mkdir()
        self.app: subprocess.Popen[bytes] | None = None
        self.count = 0
        self.dirty = False
        self.project = ""
        self.loaded = False  # the window has loaded what the folder holds

    def lay_out(self, project: str, build: Callable[[Path], None]) -> Path:
        """The folder with this project in it, built unless it is the one already there."""
        if project != self.project or self.app is None:
            build(self.empty_folder())
            self.project = project
        return self.folder

    def empty_folder(self) -> Path:
        self.project, self.loaded = "", False
        if self.dirty:
            for child in self.folder.iterdir():
                if child.is_dir() and not child.is_symlink():
                    shutil.rmtree(child, ignore_errors=True)  # a tool may still be writing: emptied again below
                elif not WINDOWS:
                    child.unlink()
            if self.app:
                self._send({"reload": True}, 60, {})
            self._clear()
        self.dirty = True
        return self.folder

    def _clear(self) -> None:
        """Windows removes no folder a program is in, as the window's are, nor a file one still has open."""
        if not WINDOWS:
            shutil.rmtree(self.folder)
            self.folder.mkdir()
            return
        deadline = time.monotonic() + 30
        while left := list(self.folder.iterdir()):
            for child in left:
                if child.is_dir() and not child.is_junction():
                    with contextlib.suppress(OSError):
                        remove(child)
                else:
                    with contextlib.suppress(OSError):
                        child.unlink()
            if time.monotonic() > deadline:
                msg = f"still in use after 30 s: {[str(p) for p in left]}"
                raise RuntimeError(msg)
            time.sleep(0.1)

    def run(self, scenario: str, args: Mapping[str, object], timeout_s: float) -> Run:
        tail = LogTail(self.profile.user_data_dir / "logs", self.notes)
        seen: dict[int, str] = {}
        result = self._send({"scenario": scenario, "args": args, "reload": not self.loaded}, timeout_s, seen)
        self.loaded = self.app is not None
        return Run(0, result, set(seen.values()), [], tail.errors(), tail.shown())

    def _send(self, job: dict[str, object], timeout_s: float, seen: dict[int, str]) -> dict[str, object]:
        self.count += 1
        out = self.home / f"{self.count}.json"
        self._write(job | {"n": self.count, "out": str(out)})
        if self.app is None:
            self._open()
        deadline = time.monotonic() + timeout_s
        sample, alive = 0.0, time.monotonic()
        while not out.exists():
            if self.app.poll() is not None or time.monotonic() > deadline:
                state = "timed out" if self.app.poll() is None else f"rscode exited with {self.app.returncode}"
                if self.app.poll() is None:
                    state += f" ({self._capture()})"
                self.app.kill()  # the next scenario starts a new window
                self.app.wait()
                self.app = None
                return {"ok": False, "error": f"{job.get('scenario', 'reload')}: {state}"}
            if time.monotonic() > sample:
                if running := _descendants(self.app.pid, _tree()):
                    alive = time.monotonic()
                seen.update(running)
                sample = time.monotonic() + 0.25
            if time.monotonic() - alive > NO_HOST_S:  # docs/rscode-issues.md #18: a new window takes the job
                warnings.warn(f"rscode started no extension host for {job.get('scenario', 'reload')}", stacklevel=2)
                self.app.kill()
                self.app.wait()
                self._open()
                alive = time.monotonic()
            time.sleep(0.02)
        seen.update(_descendants(self.app.pid, _tree()))
        return json.loads(out.read_text())

    def _open(self) -> None:
        env = {"PROBE_JOB": str(self.job)}
        self.app = _start(self.profile, self.folder, "probe", env, notes=self.notes, extra=_test_mode(self.disable))

    def _capture(self) -> str:
        """What a hung window was doing: a sample of each of its processes' stacks, and its logs so far (rscode keeps
        only its latest sessions)."""
        assert self.app is not None
        where = self.home / f"hang-{self.count}"
        shutil.copytree(self.profile.user_data_dir / "logs", where / "logs", dirs_exist_ok=True)
        processes = {self.app.pid: "rscode"} | _descendants(self.app.pid, _tree())
        (where / "processes.txt").write_text("".join(f"{pid} {cmd}\n" for pid, cmd in processes.items()))
        samples = [
            subprocess.Popen(["sample", str(pid), "3", "-file", str(where / f"sample-{pid}.txt")], stdout=-3, stderr=-3)
            for pid in (processes if MACOS else ())
        ]
        for sample in samples:
            sample.wait()
        return f"captured in {where}"

    def _write(self, job: dict[str, object]) -> None:
        whole = self.job.with_suffix(".tmp")
        whole.write_text(json.dumps(job))
        for _ in range(100):
            with contextlib.suppress(PermissionError):  # Windows, while the window reads the previous one
                whole.replace(self.job)
                return
            time.sleep(0.02)
        whole.replace(self.job)

    def quit(self) -> list[str]:
        """Close the window; the processes it left behind."""
        if self.app is None:
            return []
        seen = _descendants(self.app.pid, _tree())
        self._write({"n": -1, "quit": True})
        try:
            self.app.wait(20)
        except subprocess.TimeoutExpired:
            self.app.kill()
            self.app.wait()
        self.app = None
        return _leftovers(seen)


def read_notifications(text: str) -> list[tuple[int, str, str]]:
    """The `$showMessage` requests tests/hooks/notifications.js recorded: (severity, extension id, message)."""
    found: list[tuple[int, str, str]] = []
    decoder = json.JSONDecoder()
    # The socket frame may put a length byte between the method name and the JSON arguments.
    for m in re.finditer(r"\$showMessage[^\[]{0,4}(?=\[)", text):
        try:
            args, _ = decoder.raw_decode(text, m.end())
        except json.JSONDecodeError:
            args = None
        if not isinstance(args, list) or not args:
            found.append((3, "?", f"unparsed notification: {text[m.end() : m.end() + 200]}"))
            continue
        source = (args[2] or {}).get("source", {}).get("identifier", {}).get("value", "?") if len(args) > 2 else "?"
        found.append((int(args[0]), source, str(args[1])))
    return found


# Errors every clean shutdown logs (the window closes while requests are in flight), and one that comes from this
# machine rather than the setup. Anything else in the logs fails the test: it is what shows up as a notification.
EXPECTED_ERRORS = (
    "Canceled: Canceled",
    "Pending response rejected since connection got disposed",
    "Channel has been closed",
    "An error occurred when disposing the subscriptions",
    "evaluating 'e.subscriptions'",  # the same python-envs dispose bug
    # Language servers whose ordinary stderr output the client logs at error level.
    "[INFO ]",
    " INFO tokio-rt-worker oxc_language_server",
    "DeprecationWarning",
    "--trace-warnings",
    "TSServer exited. Code: null. Signal: SIGTERM",
    # The window closed or reloaded while a language server was starting.
    "Client is not running and can't be stopped. It's current state is: starting",
    "Error [ERR_STREAM_WRITE_AFTER_END]: write after end",  # stylelint, in the millisecond its server is stopped
    # rust-analyzer's Debug builds the test binary first (cargo test --no-run) and logs cargo's progress lines, which
    # go to stderr, at error level.
    "Compiling ",
    "Finished `test` profile",
    "Blocking waiting for file lock on package cache",
    "Error getting Poetry virtualenvs path",  # the owner's ~/.local/bin/poetry is broken, not the setup
    # The Python extension asks poetry for its environments with the `python` on PATH, which fails under pyenv when the
    # project pins a version pyenv doesn't have (the same in a terminal). devkit creates and selects the environment.
    "Command failed: poetry env list --full-path",
    # The Python extension tries test discovery before it has picked an interpreter, then retries once it has one
    # (measured: with a .venv the retry runs). A startup race, with or without a virtualenv.
    "Cannot trigger test discovery as a valid interpreter is not selected",
    # The Python extension logs a save during a running test discovery as an error; it just skips the second one.
    "Test discovery already in progress, not starting a new one",
    # The client waits 2 s for its server to end, as a window closes or reloads: longer on a busy machine.
    "Stopping server timed out",
    "Stopping the server timed out",
    # A tool run in a project whose mise.toml isn't trusted (config/tools.toml, `untrusted_config`): it runs without it.
    "it is not trusted, run `mise trust` to enable it",
    # Biome lists its log folder before its first server has made it: the first time Biome runs on a machine.
    "Error reading the log directory/files",
    # docs/rscode-issues.md E14: SQLTools asks for the state of a results panel that was closed.
    "evaluating 'this.panel.title'",
    # typos logs its warnings to stderr: an untitled document closed as it checked it.
    "typos_lsp::lsp: Received update for unknown document",
    # The environment finder (PET) warns that it falls back to a slower lookup in the miniforge base env.
    "Unable to find conda package Python in",
)


TOO_LATE = "Cannot call write after a stream was destroyed"


# (extension, text of the message) of a notification that is a known bug of the extension, not of the setup.
KNOWN_NOTIFICATIONS = (
    # docs/rscode-issues.md E4: the first time a folder opens, test discovery may run before its interpreter is picked.
    ("ms-python.python", "An Invalid Python interpreter is selected"),
    # E5: Biome's client met its shared daemon quitting, and reconnects by itself.
    # Whether it did is read in its server's log (unexpected_errors).
    ("biomejs.biome", "Pending response rejected since connection got disposed"),
    ("biomejs.biome", "EPIPE: broken pipe, write"),
    ("biomejs.biome", "biome client: couldn't create connection to server."),
    # E15: a terminal opened as the Python extension selects the project's environment (Windows).
    ("ms-python.python", "Activation of the selected Python environment is not supported in PowerShell"),
    # E13: ty restarted, and its previous server ended late. Were the new one the one that broke, its log would fail the
    # test (unexpected_errors).
    ("astral-sh.ty", TOO_LATE),
)


BIOME_RECONNECTS = ("Server initialization failed.", "biome client: couldn't create connection to server.")


CARGO = ("Compiling", "Finished", "Blocking")
INTERRUPTED = "Canceled (FileSystemError): Canceled"


def _harmless(log: str, before: str, message: str, following: str) -> bool:
    """An error that a normal end or reload of a window causes, told by its log or the lines around it."""
    biome = "biome" in log.lower()
    return (
        # An activation the shutdown (or the reload) of its extension host interrupted, not one that failed.
        (message.startswith("Activating extension") and following.endswith(("Canceled: Canceled", INTERRUPTED)))
        or message == INTERRUPTED
        # A list (GitHub's, SQLTools', lldb-dap's modules) still loading when its session or its window went away.
        or (message.startswith("Unable to refresh tree view") and message.endswith(": Canceled"))
        # Claude Code still starting as its window closes or reloads.
        or ("Claude VSCode.log" in log and message.endswith("Host shutting down"))
        or message.startswith("extension activation failed [Canceled")  # the same, as the Python extension logs it
        # The host logs "read error" whenever a debug adapter's output closes before it let go of the ended session
        # (extHostDebugService's ExecutableDebugAdapter): both orders are normal once the session is over.
        or (message == "Error: read error" and "LLDB-DAP" in log and "exited with code" in before + following)
        # ty looks at the project's Python as the next test empties its folder, and takes the one it comes with.
        or ("ty.log" in log and "trying to find the ty binary: Error: ENOENT" in message)
        # A progress line of cargo's (EXPECTED_ERRORS), handed over in two pieces.
        or ("rust-analyzer" in log and message.strip() in CARGO)
        or ("rust-analyzer" in log and before.rstrip().endswith(CARGO))
        # Biome's servers share a daemon that quits with its last client: a window reloaded right then connects to it as
        # it goes away (-32097, connection disposed), and its client starts again 0.2 s later.
        or (biome and message.startswith(BIOME_RECONNECTS) and "connection got disposed" in following)
        or (biome and message == "Sending request failed." and "Code: -32097" in before)
        or (biome and message == "Failed to start the session: Error: EPIPE: broken pipe, write")
        or (message.startswith("Activating extension biomejs.biome failed") and following.endswith("startFailed"))
        or (message.endswith("current state is: startFailed") and "Activating extension biomejs.biome" in before)
        # docs/rscode-issues.md E16: Pipenv's .venv is a file, which the Python extension lists as a folder.
        or ("ms-python.python" in log and "readdir() failed" in message and "ENOTDIR" in message and ".venv" in message)
        # The Python extension gave up on a Python that GitHub's Windows machines come with: too slow to answer.
        or ("Command failed" in message and "hostedtoolcache" in message and "get_output_via_markers.py" in message)
        # What the same extension calls the Python of GitHub's Windows machines.
        or ("interpreter type is detected as Unknown" in message and "hostedtoolcache" in message.lower())
        # Biome removes the copy of its program it ran while that one is still ending, which Windows refuses.
        or (WINDOWS and "EPERM" in message and ", rm " in message and "biomejs.biome" in message)
    )


def unexpected_errors(log: str, text: str) -> list[str]:
    """`[error]` lines of a log of rscode's or an extension's, minus EXPECTED_ERRORS."""
    if log.endswith("Deno Language Server.log"):  # everything its server says goes to stderr, logged at error level
        return []
    found: list[str] = []
    lines = text.splitlines()
    restarted = False
    for before, line, following in zip(["", *lines], lines, [*lines, ""][1:], strict=False):
        m = re.search(r"\[error\]\s*(\S.*)", line)
        restarted = restarted or "Stopping server timed out" in line
        if not m or m[1].startswith(("at ", "}", "{", "-", "...", "^", "Require stack", "cause:", "code:")):
            continue
        # Biome's client met the daemon quitting (E5), and has a server since.
        if (
            log.endswith("- LSP.log")
            and "biome" in log.lower()
            and "Server initialized with PID" in text[text.rindex(line) :]
        ):
            continue
        # The Python extension waited for those of GitHub's Windows machines (_harmless), and went on without.
        if m[1].startswith("Autoselection timeout") and "hostedtoolcache" in text:
            continue
        if restarted and "ty Language Server" in log and TOO_LATE in m[1] + following:
            continue
        if not _harmless(log, before, m[1], following) and not any(e in m[1] for e in EXPECTED_ERRORS):
            found.append(f"{log}: {m[1][:200]}")
    return found


@pytest.fixture(scope="session")
def shared_window(profile: Profile, tmp_path_factory: pytest.TempPathFactory) -> Iterator[SharedWindow]:
    window = SharedWindow(profile, tmp_path_factory.mktemp("window"))
    yield window
    window.quit()


@pytest.fixture
def project_root(request: pytest.FixtureRequest, tmp_path: Path) -> Callable[[str], Path]:
    """An empty folder for a test's project: the shared window's own when the test uses `editor`."""

    def make(name: str) -> Path:
        if "editor" in request.fixturenames:
            return request.getfixturevalue("shared_window").empty_folder()
        folder = tmp_path / name
        folder.mkdir()
        return folder

    return make


@pytest.fixture
def workspace(project_root: Callable[[str], Path]) -> Callable[[str], Path]:
    """Copies a fixture to its folder: edits stay out of the repo and every run is a first open."""

    def make(name: str) -> Path:
        ignore = shutil.ignore_patterns("target")
        return shutil.copytree(FIXTURES / name, project_root(name), ignore=ignore, dirs_exist_ok=True)

    return make


@pytest.fixture
def project(shared_window: SharedWindow) -> Callable[[str], Path]:
    """One of tests/projects.py, laid out in the shared window: tests on the same one run in a single load of it."""

    def make(name: str) -> Path:
        return shared_window.lay_out(name, PROJECTS[name])

    return make


@pytest.fixture
def editor(shared_window: SharedWindow) -> Callable[..., Run]:
    """Runs a scenario of tests/probe/scenarios.js in the shared window, on the folder `project` or
    `workspace` made, and returns its data. `check=False`: the test expects errors or notifications and looks at them
    itself. `quits`: close the window afterwards and look for processes left behind."""

    def run(
        folder: Path,
        scenario: str,
        timeout_s: int = 300,
        *,
        check: bool = True,
        quits: bool = False,
        **args: object,
    ) -> Run:
        assert folder == shared_window.folder
        r = shared_window.run(scenario, args, timeout_s)
        if quits:
            r.leftovers = shared_window.quit()
        assert r.result.get("ok"), r.result.get("error")
        seen = f"errors logged or shown as notifications during the run, which returned {r.result.get('result')}"
        assert not check or r.problems() == [], seen
        payload = r.result["result"]
        assert isinstance(payload, dict)
        r.result = payload
        return r

    return run


@pytest.fixture(scope="session")
def live(profile: Profile, tmp_path_factory: pytest.TempPathFactory) -> Callable[..., Run]:
    """A normal (persisted-storage) launch with tests/probe-live, which quits once the folder settled."""

    def run(
        folder: Path,
        watch: tuple[str, ...],
        files: tuple[str, ...],
        timeout_s: int = 180,
        *,
        save_files: bool = False,
        accept: bool = False,
        sources: tuple = (),
        tasks: bool = False,
        env: dict[str, str] | None = None,
        expected_notifications: tuple[str, ...] = (),
    ) -> Run:
        out = tmp_path_factory.mktemp("live") / "live.json"
        extra = {"PROBE_SAVE": "1"} if save_files else {}
        if accept:
            extra["PROBE_ACCEPT"] = "1"
        if sources:
            extra["PROBE_SOURCES"] = ",".join(sources)
        if tasks:
            extra["PROBE_TASKS"] = "1"
        if expected_notifications:
            extra["PROBE_NOTIFICATION"] = expected_notifications[0]
        extra |= env or {}
        r = launch(
            profile,
            folder,
            out,
            env={"PROBE_EXTENSION": ",".join(watch), "PROBE_FILE": ",".join(files)} | extra,
            probe="probe-live",
            timeout_s=timeout_s,
        )
        # A tool's own prompts the test expects (direnv asking to allow an .envrc): each must show, and nothing else.
        problems = r.problems()
        for expected in expected_notifications:
            assert any(expected in p for p in problems), f"expected notification {expected!r}, got {problems}"
        unexpected = [p for p in problems if not any(e in p for e in expected_notifications)]
        assert unexpected == [], "errors logged or shown as notifications during the run"
        return r

    return run


def pytest_addoption(parser: pytest.Parser) -> None:
    parser.addoption("--half", type=int, choices=(1, 2), help="only the first or the second half of the tests: in CI")


@pytest.hookimpl(trylast=True)
def pytest_collection_modifyitems(config: pytest.Config, items: list[pytest.Item]) -> None:
    if half := config.getoption("half"):
        middle = len(items) // 2
        items[:] = items[:middle] if half == 1 else items[middle:]


def pytest_runtest_logreport(report: pytest.TestReport) -> None:
    """On GitHub, say why a test failed at once: a job stopped at its time limit prints no summary."""
    if report.failed and os.environ.get("CI"):
        sys.stdout.write(f"\n---- {report.nodeid} ({report.when}, {report.duration:.0f} s)\n{report.longreprtext}\n")
        sys.stdout.flush()
