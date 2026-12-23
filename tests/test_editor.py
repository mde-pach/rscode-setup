"""The setup as rscode sees it: settings, language tools, formatters, completion, per-folder enabling."""

import json
import re
import shutil
import subprocess
import sys
import tempfile
from collections.abc import Callable, Iterator
from pathlib import Path

import pytest
from conftest import FIXTURES, SharedWindow, user_env
from projects import PROJECTS, remove
from setup import APP_FILES, BUN, EXE, WINDOWS, Profile, Setup, pins
from stand_in import stand_in

from rscode_setup.bundle import OWN

pytestmark = pytest.mark.editor

VENV_BIN = "Scripts" if WINDOWS else "bin"

Make = Callable[[str], Path]


def _per_folder_keys(profile: Profile, per_folder: dict[str, str]) -> set[str]:
    """Settings the per-folder extensions contribute: they stay disabled in test mode, so rscode can't register them."""
    keys: set[str] = set()
    for ext_id in per_folder:
        manifest = next(profile.extensions_dir.glob(f"{ext_id.lower()}-*/package.json"), None) or next(
            p for p in profile.extensions_dir.glob("*/package.json") if p.parent.name.lower().startswith(ext_id.lower())
        )
        sections = json.loads(manifest.read_text()).get("contributes", {}).get("configuration", [])
        for section in sections if isinstance(sections, list) else [sections]:
            keys |= set(section.get("properties", {}))
    return keys


# ── One folder with every language ──────────────────────────────────────────


def test_every_user_setting_is_known_to_rscode_and_applied(
    editor: Callable, project: Make, applied: Setup, profile: Profile
) -> None:
    """A key no core part or installed extension registers is a typo or belongs to a missing extension."""
    per_folder, settings = pins().per_folder, applied.settings()
    keys = [k for k in settings if not k.startswith("[")]
    by_language = {k[1:-1]: v for k, v in settings.items() if k.startswith("[") and isinstance(v, dict)}
    languages = {language: list(v) for language, v in by_language.items()}
    r = editor(project("languages"), "settings", keys=keys, languageKeys=languages)
    unknown = [k for k, v in r.result["keys"].items() if not v["registered"]]
    assert [k for k in unknown if k not in _per_folder_keys(profile, per_folder)] == []
    assert {k: v["user"] for k, v in r.result["keys"].items()} == {k: settings[k] for k in keys}
    for lang in languages:
        for key, value in by_language[lang].items():
            assert r.result["languages"][lang][key]["value"] == value, (lang, key)


def test_lock_files_nest_under_their_manifest_next_to_rscode_defaults(editor: Callable, project: Make) -> None:
    r = editor(project("languages"), "settings", keys=["explorer.fileNesting.patterns"], languageKeys={})
    patterns = r.result["keys"]["explorer.fileNesting.patterns"]["effective"]
    assert patterns["Cargo.toml"] == "Cargo.lock"
    assert "uv.lock" in patterns["pyproject.toml"]
    assert "bun.lock" in patterns["package.json"], "rscode's default patterns stay"


def test_python_gets_ruff_and_ty_and_no_second_language_server(editor: Callable, project: Make) -> None:
    files = ["py-bare/a.py", "py-bare/lint.py"]
    r = editor(
        project("languages"), "diagnostics", files=files, expected=[["Ruff", "F401"], ["ty", "invalid-assignment"]]
    )
    found = {(d["source"], d["code"]) for f in files for d in r.result["diagnostics"][f]}
    assert ("Ruff", "F401") in found
    assert ("ty", "invalid-assignment") in found
    assert not r.saw("jedi"), "python.languageServer must stay None: Jedi would run next to ty"
    assert {("Ruff", "ANN001"), ("Ruff", "ANN201")} <= found, "without ruff config, missing annotations are reported"


def test_a_project_ruff_config_replaces_the_user_level_one(editor: Callable, project: Make) -> None:
    r = editor(project("languages"), "diagnostics", files=["py-ruff-config/lint.py"], expected=[["Ruff", "F401"]])
    codes = {d["code"] for d in r.result["diagnostics"]["py-ruff-config/lint.py"] if d["source"] == "Ruff"}
    assert "F401" in codes
    assert not {c for c in codes if c.startswith("ANN")}, (
        "the project selects only F: the user-level ANN rules must not apply"
    )


def test_typescript_is_checked_by_tsrs(editor: Callable, project: Make) -> None:
    r = editor(project("languages"), "diagnostics", files=["ts-bare/a.ts"], expected=[["ts", "2322"]])
    assert any(d["code"] == "2322" for d in r.result["diagnostics"]["ts-bare/a.ts"])
    assert r.saw("tsrs")
    assert not r.saw("tsserver")


def test_typescript_without_tsconfig_is_strict(editor: Callable, project: Make) -> None:
    """TypeScript 6+ defaults to strict, inferred projects included: implicit any and null checks, with no config."""
    file = "ts-no-config/a.ts"
    r = editor(project("languages"), "diagnostics", files=[file], expected=[["ts", "7006"], ["ts", "2322"]])
    assert {"7006", "2322"} <= {d["code"] for d in r.result["diagnostics"][file]}


FORMATTERS = {
    "a.py": "charliermarsh.ruff",
    "a.ts": "biomejs.biome",
    "a.tsx": "biomejs.biome",
    "a.js": "biomejs.biome",
    "a.json": "biomejs.biome",
    "a.css": "biomejs.biome",
    "a.toml": "tombi-toml.tombi",
    "a.sh": "mkhl.shfmt",
    **({} if WINDOWS else {"Dockerfile": "jkillian.custom-local-formatters"}),  # dockerfmt has no Windows build
    "a.sql": "quary.sqruff",
    "a.md": "rvben.rumdl",
    "a.yaml": "redhat.vscode-yaml",
    "src/lib.rs": "rust-lang.rust-analyzer",
}


def test_every_file_type_is_formatted_by_its_formatter(editor: Callable, project: Make) -> None:
    r = editor(project("languages"), "format", files=list(FORMATTERS), timeout_s=400)
    assert {f: r.result[f]["formatter"] for f in FORMATTERS} == FORMATTERS
    unchanged = {
        f: {"timedOut": r.result[f]["timedOut"], "after": r.result[f]["after"][:80]}
        for f in FORMATTERS
        if not r.result[f]["changed"]
    }
    assert unchanged == {}


# Two extensions format these: the configured one must win, on save too.
FORMATTED_ON_SAVE = {
    "a.md": "# Title",  # rumdl's own output
    "a.yaml": "a: 1",
}


def test_markdown_and_yaml_are_formatted_on_save(editor: Callable, project: Make) -> None:
    r = editor(project("languages"), "formatOnSave", files=list(FORMATTED_ON_SAVE))
    assert {f: r.result[f]["saved"] for f in FORMATTED_ON_SAVE} == dict.fromkeys(FORMATTED_ON_SAVE, True)
    assert {
        f: line for f, line in FORMATTED_ON_SAVE.items() if line in r.result[f]["after"].splitlines()
    } == FORMATTED_ON_SAVE
    assert not [f for f in FORMATTED_ON_SAVE if r.result[f]["dirty"]], "the formatted file must be saved"


def test_devkit_applies_ruff_fixes_on_save(editor: Callable, project: Make) -> None:
    r = editor(project("languages"), "saveActions", file="py-save/a.py", saves=2)
    assert r.result["text"] == "import os\n\nprint(os.name)\n"
    assert not r.result["dirty"]


def test_devkit_applies_biome_fixes_on_save(editor: Callable, project: Make) -> None:
    r = editor(project("languages"), "saveActions", file="ts-save/main.ts", saves=2, readyMs=5000)
    assert r.result["text"] == 'import { x } from "./a";\nimport { y } from "./b";\n\nexport const z = x + y;\n'
    assert not r.result["dirty"]


def test_github_actions_workflows_get_actionlint_and_zizmor(editor: Callable, project: Make) -> None:
    file = ".github/workflows/ci.yml"
    # An undefined matrix key, a script injection and an unpinned action.
    expected = [["actionlint", "expression"], ["zizmor", "template-injection"], ["zizmor", "unpinned-uses"]]
    r = editor(project("languages"), "diagnostics", files=[file], expected=expected)
    assert {tuple(e) for e in expected} <= {(d["source"], d["code"]) for d in r.result["diagnostics"][file]}


def test_notifications_are_detected(editor: Callable, project: Make) -> None:
    """The check every editor test makes on notifications sees one: the probe shows an error notification."""
    message = "probe: deliberate error"
    r = editor(project("languages"), "notify", check=False, message=message)
    assert (3, "test.devkit-probe", "probe: deliberate error") in r.notifications


def test_python_debugs_the_current_file_without_launch_json(editor: Callable, project: Make) -> None:
    r = editor(
        project("languages"), "debug", file="py-debug/a.py", line=2, command="debugpy.debugInTerminal", args=["$uri"]
    )
    assert (r.result["stopped"], r.result["reason"], r.result["line"]) == (True, "breakpoint", 2), r.result


def test_an_error_alone_never_starts_the_model(editor: Callable, project: Make) -> None:
    """Only a request (Tab, or ✦ Fix) loads the 1.6 GB model; resting the cursor on an error doesn't."""
    r = editor(project("languages"), "restOnError", file="py-bare/a.py")
    assert r.result == {"considered": "skipped", "serverRunning": False}


# ── Projects of their own ───────────────────────────────────────────────────


def test_rscode_code_actions_on_save_fail(editor: Callable, workspace: Make) -> None:
    """Shows the rscode bug devkit works around (docs/rscode-issues.md #6): with rscode's own codeActionsOnSave, Ruff's
    fixes aren't applied and Ruff logs the missing cancellation token. When this fails, rscode is fixed: remove
    extension/src/savefix.js and devkit.codeActionsOnSave, and give editor.codeActionsOnSave its kinds back."""
    actions = {"source.fixAll.ruff": "explicit", "source.organizeImports.ruff": "explicit"}
    r = editor(workspace("py-save"), "saveActions", check=False, file="a.py", rscodeActions=actions)
    assert r.result["text"].startswith("import sys\n")
    assert any("isCancellationRequested" in e for e in r.errors)


def test_python_runs_get_the_folder_dot_env(editor: Callable, workspace: Make) -> None:
    """The Python extension's own .env handling (python.envFile): runs, debug sessions and tools get its variables."""
    r = editor(workspace("py-dotenv"), "pythonEnvVars", names=["GREETING"])
    assert r.result == {"GREETING": "hi"}


def test_run_task_lists_each_project_runner(editor: Callable, workspace: Make) -> None:
    """package.json scripts, cargo and make in one folder; just and mise (per folder): tests/test_project_tools.py."""
    ran = ["npm: build", "make: all", "cargo: cargo check"]
    r = editor(workspace("tasks"), "tasks", run=ran)
    assert {"npm: build", "npm: lint", "cargo: cargo test", "make: all"} <= set(r.result["tasks"])
    assert r.result["exits"] == dict.fromkeys(ran, 0)


@pytest.fixture(scope="module")
def bare(profile: Profile, tmp_path_factory: pytest.TempPathFactory) -> Iterator[SharedWindow]:
    """rscode without devkit: the bugs it works around, each shown by a test that fails once rscode is fixed."""
    window = SharedWindow(profile, tmp_path_factory.mktemp("bare"), disable=tuple(OWN))
    yield window
    window.quit()


@pytest.mark.skipif(WINDOWS, reason="there it lists them on some runs only: docs/rscode-issues.md #12")
def test_rscode_never_lists_pytest_tests(bare: SharedWindow) -> None:
    """docs/rscode-issues.md #12: pytest collects the tests, but its answer never reaches the Python extension. Once
    this fails, remove `pipes` from extension-early/src/testingfix.js."""
    bare.lay_out("pytest", PROJECTS["pytest"])
    logs = str(bare.profile.user_data_dir / "logs")
    r = bare.run("pytestListed", {"label": "test_ok", "logsRoot": logs}, 120)
    assert r.result["result"] == {"over": True, "listed": False}


def test_rscode_never_runs_a_tagged_test_profile(bare: SharedWindow) -> None:
    """docs/rscode-issues.md #2: of two controllers of the probe's own, the one that tags its profiles and tests, as the
    Python extension and vitest do, never runs. Once this fails, remove `tags` from
    extension-early/src/testingfix.js."""
    bare.lay_out("ignored", PROJECTS["ignored"])
    r = bare.run("testsAll", {"tagged": True}, 60)
    assert r.result["result"] == {"run": ["untagged"], "debug": ["untagged"]}


def test_rscode_refuses_a_debug_session_without_a_folder(bare: SharedWindow) -> None:
    """Shows the rscode bug devkit works around (docs/rscode-issues.md #11): startDebugging with no folder and
    ${workspaceFolder} in the config never starts. When this fails, rscode is fixed: remove
    extension/src/debugfix.js."""
    folder = bare.empty_folder()
    ignore = shutil.ignore_patterns("target")
    shutil.copytree(FIXTURES / "tests-rs", folder, ignore=ignore, dirs_exist_ok=True)
    build = ["cargo", "test", "--no-run", "--message-format=json", "--quiet"]
    out = subprocess.run(build, cwd=folder, env=user_env(), capture_output=True, text=True, check=True).stdout
    binary = next(m["executable"] for m in map(json.loads, out.splitlines()) if m.get("executable"))
    # The test binary (it stops at the breakpoint once rscode is fixed), named through ${workspaceFolder} as
    # rust-analyzer does.
    program = binary.replace(str(folder.resolve()), "${workspaceFolder}").replace(str(folder), "${workspaceFolder}")
    config = {"type": "lldb-dap", "request": "launch", "name": "bug", "program": program, "args": ["ok"]}
    assert program.startswith("${workspaceFolder}")
    args = {"file": "src/lib.rs", "line": 2, "config": config}
    control = bare.run("debug", args, 120).result["result"]
    assert isinstance(control, dict)
    assert control["stopped"], "the control: the same session given the folder"
    without = bare.run("debug", args | {"noFolder": True, "capMs": 1000 + 3 * control["ms"]}, 120)
    assert without.result["result"] == {"started": True, "stopped": False, "refused": []}


# ── The local model ─────────────────────────────────────────────────────────

TSRS = APP_FILES / "extensions" / "typescript-language-features" / "tsrs" / f"tsrs{EXE}"
# Completion is judged by what the code does, not by its text: after accepting it, the file must type-check and a
# behaviour check must pass. Each case: fixture, file, 0-based line ending with the signature, checks.
COMPLETIONS = {
    "python": (
        "complete",
        "shapes.py",
        11,
        [
            ["{ty}", "check", "shapes.py"],
            [sys.executable, "-c", "from shapes import Rect; assert Rect(2, 3).perimeter() == 10"],
        ],
    ),
    "typescript": ("complete-ts", "shapes.ts", 10, [[str(TSRS), "-p", "."], ["bun", "check.ts"]]),
    "rust": ("complete-rs", "src/lib.rs", 10, [["cargo", "test", "--quiet"]]),
}


@pytest.mark.parametrize("stack", COMPLETIONS)
def test_tab_completion_works(editor: Callable, project: Make, profile: Profile, stack: str) -> None:
    fixture, file, line, checks = COMPLETIONS[stack]
    root = project("model")
    folder = root / fixture
    r = editor(root, "completion", file=f"{fixture}/{file}", line=line, save=True)
    assert r.result["final"]["history"][-1]["endReason"] == "accepted"
    assert r.result["inserted"].strip(), "nothing was inserted"
    ty = next(profile.extensions_dir.glob(f"astral-sh.ty-*/bundled/libs/bin/ty{EXE}"))
    for check in checks:
        command = [str(ty) if part == "{ty}" else part for part in check]
        done = subprocess.run(command, cwd=folder, env=user_env(), capture_output=True, text=True, check=False)
        inserted = r.result["inserted"]
        assert done.returncode == 0, f"{command[0]} failed on the completion {inserted!r}:\n{done.stdout}{done.stderr}"
    assert r.saw("Qwen2.5-Coder-1.5B")


# stack: fixture, file, line of the error, checks the fixed file must pass (type checker, then behaviour)
FIXES = {
    "python": (
        "fix-py",
        "a.py",
        1,
        [["{ty}", "check", "a.py"], [sys.executable, "-c", "from a import shout; assert shout('hi') == 'HI'"]],
    ),
    "typescript": ("fix-ts", "a.ts", 1, [[str(TSRS), "-p", "."], ["bun", "check.ts"]]),
    "rust": ("fix-rs", "src/lib.rs", 1, [["cargo", "test", "--quiet"]]),
}


@pytest.mark.parametrize("mode", ["lightbulb", "idle"])
@pytest.mark.parametrize("stack", FIXES)
def test_errors_get_a_working_fix(editor: Callable, project: Make, profile: Profile, stack: str, mode: str) -> None:
    """The fix is judged by running the checker and the code, not by its text."""
    fixture, file, line, checks = FIXES[stack]
    root = project("model")
    folder = root / f"{fixture}-{mode}"
    r = editor(root, "fix", file=f"{folder.name}/{file}", line=line, mode=mode)
    assert r.result.get("edited"), r.result
    ty = next(profile.extensions_dir.glob(f"astral-sh.ty-*/bundled/libs/bin/ty{EXE}"))
    for check in checks:
        command = [str(ty) if part == "{ty}" else part for part in check]
        done = subprocess.run(command, cwd=folder, env=user_env(), capture_output=True, text=True, check=False)
        fixed = r.result["text"]
        assert done.returncode == 0, f"{command[0]} failed after the fix:\n{fixed}\n{done.stdout}{done.stderr}"


def test_escape_cancels_and_inserts_nothing(editor: Callable, project: Make) -> None:
    r = editor(project("model"), "completion", file="fix-py-idle/a.py", line=0, cancel=True)
    assert r.result["inserted"] == ""
    assert r.result["final"]["history"][-1]["endReason"] == "escape"


def test_the_model_server_stops_with_the_editor(editor: Callable, project: Make) -> None:
    r = editor(project("model"), "completion", quits=True, file="fix-py-idle/a.py", line=0, accept=False)
    assert r.saw("llama-server")
    assert not [p for p in r.leftovers if "llama-server" in p]


# ── The Explorer ────────────────────────────────────────────────────────────


def test_the_explorer_hides_what_git_ignores_until_its_button_shows_it(editor: Callable, project: Make) -> None:
    r = editor(project("ignored"), "explorerFiles", rows=5)
    assert r.result["hidden"] == [".env", ".gitignore", "b.txt"], ".env is ignored too, but edited by hand"
    assert {"a.log", "b.txt"} <= set(r.result["shown"])
    assert r.result["again"] == r.result["hidden"]


# ── A Rust-only folder ──────────────────────────────────────────────────────


def test_rust_errors_come_from_rust_analyzer(editor: Callable, project: Make) -> None:
    file = "rs-bare/src/lib.rs"
    r = editor(project("rust"), "diagnostics", files=[file], expected=[["rustc", "E0308"]], save=True)
    assert "E0308" in {d["code"] for d in r.result["diagnostics"][file]}
    assert "ms-python.python" not in r.result["active"], "a Rust-only folder should not start Python tooling"
    assert not r.saw("--collect-only"), "a Rust-only folder should not run pytest discovery"


def test_rust_lints_come_from_clippy(editor: Callable, project: Make) -> None:
    root, file = project("rust"), "rs-clippy/src/lib.rs"
    r = editor(root, "diagnostics", files=[file], expected=[["clippy", "len_zero"]], save=True)
    assert ("clippy", "len_zero") in {(d["source"], d["code"]) for d in r.result["diagnostics"][file]}
    assert (root / "rs-clippy/target/rust-analyzer").is_dir(), "rust-analyzer checks in its own target dir"
    assert not (root / "rs-clippy/target/debug").exists(), "cargo's own build dir stays free for cargo build/test"


def test_devkit_applies_clippy_fixes_on_save(editor: Callable, project: Make) -> None:
    """The unused import and `len() == 0` are fixed; `return` stays: the project allows it."""
    r = editor(project("rust"), "saveActions", file="rs-save/src/lib.rs", saves=2, capMs=30000)
    fixed = "pub fn f(v: &[i32]) -> bool {\n    v.is_empty()\n}\n\npub fn g() -> i32 {\n    return 1;\n}\n"
    assert r.result["text"] == '/// "é": offsets are bytes in clippy\'s answer.\n' + fixed
    assert not r.result["dirty"]


def test_rust_tests_run_from_the_test_explorer(editor: Callable, project: Make) -> None:
    """Running the fixture file runs one passing and one failing test."""
    r = editor(project("rust"), "tests", file="tests-rs/src/lib.rs", count=2)
    # Labels without their icon: `$(beaker) ok`.
    assert {t.split(" ")[-1]: state for t, state in r.result["states"].items()} == {"ok": "passed", "broken": "failed"}


def test_rust_debugs_a_test_from_the_debug_lens_with_lldb_dap(editor: Callable, project: Make) -> None:
    r = editor(project("rust"), "debug", file="tests-rs/src/lib.rs", line=2, lens="Debug")
    assert (r.result["stopped"], r.result["reason"], r.result["line"]) == (True, "breakpoint", 2), r.result
    assert r.result["type"] == "lldb-dap"


# ── Test Explorer and coverage ──────────────────────────────────────────────

# stack: project, report written -> where the tool writes it by default, file whose gutters are checked
COVERAGE = {
    "rust": ("rust", ("tests-rs/pending.info", "tests-rs/lcov.info"), "tests-rs/src/lib.rs"),
    "python": ("pytest", ("pending.xml", "coverage.xml"), "app.py"),
    "typescript": ("vitest", ("pending.info", "coverage/lcov.info"), "sum.ts"),
}


def _coverage(editor: Callable, project: Make, window: SharedWindow, stack: str) -> None:
    name, (written, standard), file = COVERAGE[stack]
    logs = str(window.profile.user_data_dir / "logs")
    r = editor(project(name), "coverage", file=file, moves=[[written, standard]], logsRoot=logs)
    assert r.result["rendered"], f"Coverage Gutters drew no coverage for {file} from {standard}"


def test_rust_coverage_shows_in_the_gutters(editor: Callable, project: Make, shared_window: SharedWindow) -> None:
    _coverage(editor, project, shared_window, "rust")


def test_python_coverage_shows_in_the_gutters(editor: Callable, project: Make, shared_window: SharedWindow) -> None:
    _coverage(editor, project, shared_window, "python")


# the project, its test file, what the Test Explorer lists first of it, its passing assertion's line, and the
# debugger that stops there
EXPLORER = {
    "pytest": ("pytest", "test_app.py", "test_ok", 5, "debugpy"),
    "vitest": ("vitest", "sum.test.ts", "sum.test.ts", 5, "pwa-node"),
}
STATES = {
    "pytest": {"test_ok": "passed", "test_broken": "failed"},
    "vitest": {"ok": "passed", "broken": "failed"},
}


@pytest.mark.parametrize("tool", EXPLORER)
def test_a_test_file_runs_from_the_test_explorer(editor: Callable, project: Make, tool: str) -> None:
    name, file, discovered, _, _ = EXPLORER[tool]
    assert editor(project(name), "tests", file=file, discovered=discovered).result["states"] == STATES[tool]


@pytest.mark.parametrize("tool", EXPLORER)
def test_a_test_stops_at_a_breakpoint_from_the_test_explorer(editor: Callable, project: Make, tool: str) -> None:
    name, file, discovered, line, debugger = EXPLORER[tool]
    args = {"file": file, "line": line, "discovered": discovered, "command": "testing.debugCurrentFile"}
    r = editor(project(name), "debug", capMs=20000, **args)
    assert (r.result["stopped"], r.result["reason"], r.result["line"]) == (True, "breakpoint", line), r.result
    assert r.result["type"] == debugger


# Answers in a model's place (see the file): the tests check what devkit does with them.
FAKE_SERVER = Path(__file__).parent / "fake-llama-server"


def _fake_server() -> str:
    if not WINDOWS:
        return str(FAKE_SERVER)
    command = f"{json.dumps(sys.executable)}, [{json.dumps(str(FAKE_SERVER))}, ...args]"
    run = f"process.exit(spawnSync({command}, {{ stdio: 'inherit' }}).status ?? 1);"
    return str(stand_in(Path(tempfile.mkdtemp()), "llama-server", run))


FAKE_MODEL = {"devkit.completion.server": _fake_server(), "devkit.fixTest.model": None}
COPIES = Path("/tmp").resolve()  # noqa: S108 -- where devkit puts them (extension/src/agent.js)
sandboxed = pytest.mark.skipif(WINDOWS, reason="the local model fixes tests in a sandbox, which Windows doesn't have")

# project, test file, what the Test Explorer lists first of it, the failing test, the file at fault, its fixed line
FAILING = {
    "python": ("failing-py", "test_ranges.py", "test_above", "test_above", "ranges.py", "return hi"),
    "typescript": ("failing-ts", "ranges.test.ts", "ranges.test.ts", "above", "ranges.ts", "if (x > hi) return hi;"),
    "rust": ("failing-rs", "src/lib.rs", "above", "above", "src/lib.rs", "return hi;"),
}


@sandboxed
@pytest.mark.parametrize("stack", FAILING)
def test_the_local_model_fixes_a_failing_test(editor: Callable, project: Make, stack: str) -> None:
    """The model gives up at first and is told to go on; the change shows as a diff, and waits for the user's yes."""
    name, file, discovered, label, source, fixed = FAILING[stack]
    r = editor(project(name), "fixTest", file=file, discovered=discovered, label=label, settings=FAKE_MODEL).result
    assert r["states"] == [4], "the test failed first"
    assert r["last"].get("applied"), r["last"]
    assert r["last"]["steps"].count("checking the fix") == 2
    [question] = r["asked"]
    assert (question["buttons"], question["written"]) == (["Apply", "Discard"], False)
    assert any(tab.startswith("Fix for") for tab in question["tabs"])
    assert r["changed"] == [{"file": source, "lines": [fixed]}]


FAILING_PY = {"file": "test_ranges.py", "discovered": "test_above"}


@pytest.mark.skipif(not WINDOWS, reason="the other systems have a sandbox")
def test_no_fix_without_a_sandbox(editor: Callable, project: Make) -> None:
    r = editor(project("failing-py"), "fixTest", **FAILING_PY, label="test_above", settings=FAKE_MODEL, check=False)
    assert "needs a sandbox" in r.result["last"]["error"]
    assert r.result["changed"] == []


@sandboxed
def test_a_refused_fix_changes_nothing(editor: Callable, project: Make) -> None:
    args = {**FAILING_PY, "label": "test_above", "answer": "Discard", "settings": FAKE_MODEL}
    r = editor(project("failing-py"), "fixTest", **args).result
    assert (r["last"].get("applied"), r["changed"]) == (False, [])


@sandboxed
def test_a_fix_that_edits_the_test_is_not_proposed(editor: Callable, project: Make) -> None:
    settings = {**FAKE_MODEL, "devkit.fixTest.minutes": 0.1}
    r = editor(project("failing-py"), "fixTest", **FAILING_PY, label="test_impossible", settings=settings).result
    assert "editing test_ranges.py" in r["last"]["steps"]
    assert (r["last"]["fix"], r["changed"]) == (None, [])
    assert "found no fix" in r["asked"][0]["message"]


@sandboxed
def test_a_fix_can_be_stopped(editor: Callable, project: Make) -> None:
    args = {**FAILING_PY, "label": "test_above", "stopAt": "checking the fix", "settings": FAKE_MODEL}
    before = set(COPIES.glob("devkit-fix-*"))
    r = editor(project("failing-py"), "fixTest", **args).result
    assert (r["last"].get("stopped"), r["asked"], r["changed"]) == (True, [], [])
    assert set(COPIES.glob("devkit-fix-*")) <= before, "the copy is removed"


def test_the_model_card(editor: Callable, workspace: Make, tmp_path: Path) -> None:
    """Start, stop, choose, add and delete, on a stand-in for Hugging Face."""
    found = {"id": "ggml-org/Tiny-Coder-GGUF", "gguf": {"total": 2 * 10**9}, "downloads": 5, "createdAt": "2026-10-01"}
    huge = {**found, "id": "ggml-org/Huge-Coder-GGUF", "gguf": {"total": 10**11}}
    files = [{"path": f"Tiny-Coder-{q}.gguf", "size": size} for q, size in (("Q8_0", 9 * 10**9), ("Q4_K_M", 1200))]
    hub = {"/api/models?": [found, huge], "/api/models/ggml-org/Tiny-Coder-GGUF/tree": files}
    settings = {**FAKE_MODEL, "devkit.models": None}
    r = editor(workspace("py-bare"), "modelCard", hub=hub, home=str(tmp_path / "hf"), settings=settings).result
    assert "off" in r["off"]["status"]
    assert "Download and start" in r["off"]["card"]
    assert "Qwen3.5 2B" in r["on"]["status"]
    assert "running" in r["on"]["card"]
    assert "off" in r["stopped"]["status"]
    assert "| Fix a failing test | Claude |" in r["chosen"]["card"]
    models, versions = r["lists"][1:3]
    assert models == ["Tiny-Coder"], "what is too big isn't listed"
    assert versions[0].startswith("Q4_K_M")
    spec = {"label": "Tiny-Coder Q4_K_M", "repo": "ggml-org/Tiny-Coder-GGUF:Q4_K_M", "can": ["infill", "tools"]}
    assert r["addedSetting"] == {spec["repo"]: spec}
    assert "Tiny-Coder Q4_K_M" in r["added"]["card"]
    assert any("can be used for: Tab completion" in m for m in r["said"])
    assert "Tiny-Coder" not in r["deleted"]["card"]
    assert not any("Tiny" in folder for folder in r["left"])


@pytest.mark.parametrize("command", ["claude-vscode.fixTestFailure", "devkit.fixTestFailure"])
def test_claude_opens_with_a_failing_test(editor: Callable, project: Make, command: str) -> None:
    """Up to the user's Enter: no model is called. Through Claude's own menu item, and through devkit's once the user
    chose Claude for it in the model card."""
    args = {"file": "test_ranges.py", "discovered": "test_above", "label": "test_above", "command": command}
    settings = {"devkit.fixTest.model": "claude"}
    r = editor(project("failing-py"), "claudeFix", **args, settings=settings).result
    assert r == {"states": [4], "opened": True}


def test_vitest_coverage_shows_in_the_gutters(editor: Callable, project: Make, shared_window: SharedWindow) -> None:
    _coverage(editor, project, shared_window, "typescript")


def test_sqltools_queries_a_database(profile: Profile, project: Make, editor: Callable) -> None:
    queries = [
        "CREATE TABLE people (id INTEGER PRIMARY KEY, name TEXT)",
        "INSERT INTO people VALUES (1, 'Ada'), (2, 'Linus')",
        "UPDATE people SET name = 'Grace' WHERE id = 2",
        "SELECT id, name FROM people ORDER BY id",
    ]
    r = editor(project("sql"), "sql", connection="lite", queries=queries, complete="SELECT * FROM peo")
    assert r.result["results"][-1] == {"rows": [[{"id": 1, "name": "Ada"}, {"id": 2, "name": "Grace"}]], "errors": []}
    assert "people" in r.result["completion"]
    # On rscode's own Bun, not on a Node it went looking for.
    server = f"{BUN} {profile.extensions_dir / 'mtxr.sqltools-'}"
    assert r.saw(server), {p for p in r.processes if "sqltools" in p}


@pytest.mark.parametrize("driver", ["PostgreSQL", "MySQL"])
def test_sqltools_drivers_reach_for_their_server(project: Make, editor: Callable, driver: str) -> None:
    """No server runs in the tests: the driver is loaded and tried when the refused connection is what it reports."""
    r = editor(project("sql"), "sql", connection=driver, queries=["SELECT 1"], check=False)
    assert "ECONNREFUSED" in str((r.result, r.notifications)), (r.result, r.notifications, r.errors)


@pytest.mark.parametrize("provider", ["github", "sqltools-driver-credentials"])
def test_rscode_ignores_extension_sign_ins(project: Make, editor: Callable, provider: str) -> None:
    """docs/rscode-issues.md #13: fails once rscode is fixed."""
    r = editor(project("sql"), "signIn", provider=provider, scopes=["repo"], check=False)
    assert r.result["answer"] == "nothing"


def test_pytest_is_only_used_where_it_is_installed(editor: Callable, project: Make) -> None:
    """Without it, no "Missing Module" error in the Test Explorer nor in the logs; installed, its tests appear."""
    args = {"file": "test_ranges.py", "label": "test_above", "install": "uv sync --frozen --quiet"}
    root = project("untested-py")
    r = editor(root, "pytestAppears", **args).result
    assert Path(r["executable"]).is_relative_to(root.resolve() / ".venv"), r["executable"]
    assert (r["before"], r["found"]) == ([], "test_above")


def test_rscode_knows_the_tests_of_the_files_in_use_only(editor: Callable, project: Make) -> None:
    """rscode goes through all its tests for each line it draws (docs/rscode-issues.md #16): it is told of a test file's
    tests while the file is open or its tests run, and of the other test files only. Results still land on each test."""
    root = project("pytest")
    (root / "test_other.py").write_text("def test_far() -> None:\n    pass\n")
    r = editor(root, "lazyTests", file="test_app.py").result
    held = [label for label in r["before"] if label not in ("test_broken", "test_ok")]
    assert "test_far" not in r["before"], held
    assert {"test_app.py", "test_other.py", "test_ok", "test_broken"} <= set(r["before"])
    assert r["ran"] == [
        "test_app.py > test_broken: failed",
        "test_app.py > test_ok: passed",
        "test_other.py > test_far: passed",
    ]
    assert "test_far" not in r["after"], "given back once the run is over"
    assert {"test_ok", "test_broken"} <= set(r["after"])


def test_format_and_each_linter_switch_off_per_project_and_language(editor: Callable, project: Make) -> None:
    """From the `{}` next to the language: Ruff off hides its problems, format off leaves the file as saved (formatter
    and save-time fixers), both saved in the project's .vscode/settings.json; an item after the language says what's
    off."""
    root = project("pytest")
    (root / "lint_me.py").write_text("import os\n\nx=1\n", newline="\n")
    try:
        r = editor(root, "toggles", file="lint_me.py", linter="charliermarsh.ruff", source="Ruff").result
    finally:
        (root / "lint_me.py").unlink()
        shutil.rmtree(root / ".vscode", ignore_errors=True)
    assert r["before"]["off"] == []
    assert r["before"]["format"] is True
    assert r["before"]["shown"] is False
    assert r["hidden"] is True
    n = len(r["lintOff"]["state"]["tools"])
    assert r["lintOff"]["state"]["indicator"] == f"$(circle-slash) lint 1/{n}"
    assert r["lintOff"]["saved"] == {"devkit.lintOff": {"python": ["charliermarsh.ruff"]}}
    assert r["formatOff"]["text"] == "import os\n\nx=1\n\n"  # neither formatted nor fixed
    assert r["formatOff"]["changedAfter"] is False
    assert r["formatOff"]["saved"]["[python]"] == {
        "editor.formatOnSave": False,
        "files.trimTrailingWhitespace": False,
        "files.trimFinalNewlines": False,
        "files.insertFinalNewline": False,
    }
    assert r["allOff"]["indicator"] == "$(circle-slash) all off"
    assert r["back"] is True
    assert r["formatOn"]["text"] == "x = 1\n"  # Ruff formatted, and fixed the unused import
    assert r["formatOn"]["saved"] in (None, {}, {"[python]": {}})
    assert r["after"]["off"] == []
    assert r["after"]["shown"] is False


def test_status_items_show_where_they_mean_something(
    editor: Callable, project: Make, shared_window: SharedWindow
) -> None:
    """Claude Code's status item stays hidden (the title bar has its button; no setting hides it). actionlint, started
    with a Python file in front, shows its item only once a workflow file is (docs/rscode-issues.md E8). rumdl's item
    shows on Markdown files only (on [markdown on, python off, markdown on again])."""
    shared_window.quit()  # a window where actionlint and rumdl haven't started yet
    root = project("pytest")
    shutil.rmtree(root / ".github", ignore_errors=True)
    (root / "notes.md").write_text("# Notes\n")
    try:
        r = editor(
            root, "statusItems", file="test_app.py", workflow=".github/workflows/ci.yml", markdown="notes.md"
        ).result
    finally:
        shutil.rmtree(root / ".github", ignore_errors=True)
        (root / "notes.md").unlink()
    assert r == {
        "claudeShown": False,
        "items": 1,
        "hiddenOnFile": True,
        "shownOnWorkflow": True,
        "rumdl": [True, True, True],
    }


HOLD = 'import sys, time\nb = b"x" * (int(sys.argv[1]) * 1024 * 1024)\nprint(1, flush=True)\ntime.sleep(120)\n'


def test_a_window_shows_what_it_uses(editor: Callable, project: Make, tmp_path: Path) -> None:
    """The status bar shows this window's CPU and memory: what its extensions start and its terminals run count, a
    program running elsewhere doesn't (to tell which of two windows to close)."""
    script = tmp_path / "hold.py"
    script.write_text(HOLD)
    r = editor(project("pytest"), "resources", hold=[sys.executable, str(script)], mb=300).result
    assert r["running"] == {"child": True, "terminal": True, "outside": True}
    assert r["counted"] == {"child": True, "terminal": True, "outside": False}
    assert r["extensionHost"] is True
    # Always as long: padded with figure spaces (U+2007), so the items beside it don't move.
    assert re.fullmatch(r"\$\(pulse\) [\u2007\d]{3}% · [\u2007\d]{2}\.\d\d GB", r["text"]), r["text"]


def test_a_running_test_shows_it_runs_and_ends_with_pytest(editor: Callable, project: Make) -> None:
    """While a test runs, its links say so instead of offering to run it again; the run ends once pytest has. pytest is
    held in its collection until the test releases it. Without the fix, the Python extension waits 5 s for its result
    pipe to say it closed (RESULT_PIPE_DRAIN_TIMEOUT_MS) before ending each run."""
    root = project("pytest")
    signal = root / ".released"
    signal.unlink(missing_ok=True)
    conftest = root / "conftest.py"
    conftest.write_text(
        "import time\nfrom pathlib import Path\n\n\n"
        "def pytest_collection_modifyitems(config, items):\n"
        "    if not config.option.collectonly:\n"
        f"        while not Path({str(signal)!r}).exists():\n"
        "            time.sleep(0.01)\n"
    )
    try:
        r = editor(root, "runningLens", file="test_app.py", label="test_ok", signal=str(signal)).result
    finally:
        conftest.unlink()
        signal.unlink(missing_ok=True)
    assert r["during"] == ["$(loading) Running…"]
    assert r["after"][0] == "$(play) Run Test"
    assert r["endedAfter"] < 5000, r["endedAfter"]  # 5 s: the Python extension's wait for a close it never heard


FIXTURE = '@pytest.fixture\ndef {name}() -> int:\n    """The {name} fixture."""\n    return 42\n'
# Every way a test gets a fixture: the file it is defined in.
FIXTURE_HOMES = {
    "local": "tests/test_fixture.py",  # in the test module
    "in_conftest": "conftest.py",
    "nested": "tests/conftest.py",  # a conftest nearer the test
    "star_imported": "tests/fixtures/data.py",  # `from … import *` in a conftest
    "plugin": "tests/fixtures/plugin.py",  # `pytest_plugins` in the root conftest
}


def test_a_fixture_in_a_test_leads_to_its_definition(editor: Callable, project: Make) -> None:
    """cmd+click on a fixture a test requests goes to the fixture, wherever it is defined, and hovering it shows the
    fixture as a function."""
    root = project("pytest")
    files = {
        "conftest.py": 'import pytest\n\npytest_plugins = ("tests.fixtures.plugin",)\n\n'
        + FIXTURE.format(name="in_conftest"),
        "tests/__init__.py": "",
        "tests/fixtures/__init__.py": "",
        "tests/conftest.py": "import pytest\n\nfrom tests.fixtures.data import *  # noqa: F403\n\n"
        + FIXTURE.format(name="nested"),
        "tests/fixtures/data.py": "import pytest\n\n\n" + FIXTURE.format(name="star_imported"),
        "tests/fixtures/plugin.py": "import pytest\n\n\n" + FIXTURE.format(name="plugin"),
        "tests/test_fixture.py": "import pytest\n\n\n"
        + FIXTURE.format(name="local")
        + "\n\n"
        + "".join(f"def test_{n}({n}: int) -> None:\n    assert {n} == 42\n\n\n" for n in FIXTURE_HOMES),
    }
    for name, text in files.items():
        (root / name).parent.mkdir(parents=True, exist_ok=True)
        (root / name).write_text(text)
    expected = {
        name: f"{file}:{files[file].splitlines().index(f'def {name}() -> int:')}"
        for name, file in FIXTURE_HOMES.items()
    }
    try:
        r = editor(root, "fixtureNavigation", file="tests/test_fixture.py", names=list(FIXTURE_HOMES)).result
    finally:
        (root / "conftest.py").unlink()
        shutil.rmtree(root / "tests")
    found = {name: expected[name] in r[name]["definitions"] for name in FIXTURE_HOMES}
    assert all(found.values()), json.dumps({"found": found, "got": r}, indent=1)
    # Hovered, the fixture shows as the function it is: its signature and docstring (ty alone shows `int`).
    shown = {name: r[name]["hover"].replace("\\_", "_") for name in FIXTURE_HOMES}  # markdown escapes `_`
    hovers = {name: f"def {name}() -> int" in shown[name] and f"The {name} fixture." in shown[name] for name in shown}
    assert all(hovers.values()), json.dumps({"hovers": hovers, "got": r}, indent=1)


@pytest.mark.parametrize("checker", ["mypy", "ty"])
def test_the_projects_ty_is_used_only_where_it_checks(
    editor: Callable, project: Make, shared_window: SharedWindow, checker: str
) -> None:
    """Where mypy checks, ty only navigates: the extension's own ty runs, not the project's (a dev dependency that may
    predate fixture navigation: ty 0.0.74 has none). Where ty checks, the project's runs: its errors match its CI. The
    project's ty here is a stand-in that notes it ran, then runs the bundled one."""
    shared_window.quit()  # ty starts with the window: a window that opens this project
    root = project("pytest")
    pyproject = root / "pyproject.toml"
    original = pyproject.read_text()
    if checker == "mypy":
        pyproject.write_text(original + "\n[tool.mypy]\nstrict = true\n")
    bundled = next(Path(".cache/profile/extensions").glob(f"astral-sh.ty-*/bundled/libs/bin/ty{EXE}")).resolve()
    used = root / ".project-ty-ran"
    run = f"process.exit(spawnSync({json.dumps(str(bundled))}, args, {{ stdio: 'inherit' }}).status ?? 1);"
    own = stand_in(root / ".venv" / VENV_BIN, "ty", f"fs.writeFileSync({json.dumps(str(used))}, ''); {run}")
    (root / "conftest.py").write_text("import pytest\n\n\n" + FIXTURE.format(name="answer"))
    (root / "test_fixture.py").write_text("def test_answer(answer: int) -> None:\n    assert answer == 42\n")
    try:
        r = editor(root, "fixtureNavigation", file="test_fixture.py", names=["answer"]).result
        ran = used.exists()
    finally:
        shared_window.quit()
        pyproject.write_text(original)
        for made in (own, used, root / "conftest.py", root / "test_fixture.py"):
            made.unlink(missing_ok=True)
    assert ran is (checker == "ty")
    assert "conftest.py:4" in r["answer"]["definitions"], json.dumps(r)


GH = """
// Stands in for the GitHub CLI: acme/old-name was renamed to acme/New-Name, acme/kept wasn't.
const name = { 'repos/acme/old-name': 'acme/New-Name', 'repos/acme/kept': 'acme/kept', 'repos/acme/KEPT': 'acme/kept' };
if (!name[args[1]]) process.exit(1);
console.log(name[args[1]]);
"""


def test_a_remote_follows_its_renamed_github_repository(editor: Callable, project: Make, tmp_path: Path) -> None:
    """GitHub's search, which fills GitHub Pull Requests' lists, doesn't follow a renamed repository: its lists stay
    empty. devkit points the remote (fetch and push URLs) at the current name, keeping its protocol, and says so;
    remotes of repositories that weren't renamed (whatever their case) stay as they are."""
    root = project("pytest")
    bin_dir = tmp_path / "bin"
    stand_in(bin_dir, "gh", GH)
    # The window's own check first (with the real CLI): before the repository exists, so it finds nothing to ask.
    assert editor(root, "renamedRemotes", bin="").result == {"changed": []}
    git = ["git", "-C", str(root)]
    subprocess.run([*git, "init", "-q", "-b", "main"], check=True)
    commit = [
        "-c",
        "user.name=test",
        "-c",
        "user.email=test@example.com",
        "commit",
        "-q",
        "--allow-empty",
        "-m",
        "start",
    ]
    subprocess.run([*git, *commit], check=True)  # a repository git's extension can work with
    try:
        for args in (
            ["remote", "add", "origin", "git@github.com:acme/old-name.git"],
            ["config", "remote.origin.pushurl", "https://github.com/acme/old-name"],
            ["remote", "add", "fork", "https://github.com/acme/KEPT.git"],
            ["remote", "add", "elsewhere", "git@gitlab.com:acme/old-name.git"],
        ):
            subprocess.run([*git, *args], check=True)
        r = editor(root, "renamedRemotes", bin=str(bin_dir)).result
        keys = ("remote.origin.url", "remote.origin.pushurl", "remote.fork.url", "remote.elsewhere.url")
        urls = {
            k: subprocess.run([*git, "config", "--get", k], capture_output=True, text=True, check=True).stdout.strip()
            for k in keys
        }
    finally:
        remove(root / ".git")
    assert urls == {
        "remote.origin.url": "git@github.com:acme/New-Name.git",
        "remote.origin.pushurl": "https://github.com/acme/New-Name",
        "remote.fork.url": "https://github.com/acme/KEPT.git",
        "remote.elsewhere.url": "git@gitlab.com:acme/old-name.git",
    }
    assert [(c["remote"], c["key"]) for c in r["changed"]] == [("origin", "url"), ("origin", "pushurl")]
    assert r["again"] == []
    shown = (
        'Git remote "origin" now points to acme/New-Name: GitHub renamed acme/old-name to it (GitHub Pull Requests'
        " searches by the current name)."
    )
    assert r["shown"] == [shown]


def test_links_and_underline_follow_unsaved_edits(editor: Callable, project: Make) -> None:
    """pytest gives a test's line as of the last save: lines added or removed above a test, before saving, move its
    links and its underline with it, instead of leaving them where it was."""
    root = project("pytest")
    before = (root / "test_app.py").read_text()
    r = editor(root, "lensesFollowEdits", file="test_app.py", label="test_broken").result
    assert (root / "test_app.py").read_text() == before
    assert r["dirty"] is True  # never saved: pytest never saw the edits
    for step, at in r["steps"].items():
        assert at["linksOnTests"], json.dumps(r)
        assert at["labelLink"], json.dumps(r)
        assert at["underlined"], json.dumps(r)
        assert at["links"] == r["steps"]["before"]["links"], (step, at)


def test_a_link_above_each_test_runs_it(editor: Callable, project: Make) -> None:
    """The run icon beside a test can't be clicked in rscode (docs/rscode-issues.md #17): a "Run Test | Debug Test" link
    above it runs it, and its name is underlined in the result's color. A failed one gets "Fix with Claude", which opens
    Claude Code's panel with the failure, up to the user's Enter. Hovering the name shows the result's card, and the run
    reveals its test in the Test Explorer."""
    root = project("pytest")
    lines = (root / "test_app.py").read_text().splitlines()
    ok, broken = (
        next(i for i, text in enumerate(lines) if f"def {name}" in text) for name in ("test_ok", "test_broken")
    )
    r = editor(root, "runLenses", file="test_app.py", label="test_broken").result
    links = ["$(play) Run Test", "Debug Test"]
    # A test that failed in an earlier run of the window already has its fix link.
    assert [t for t in r["titles"] if "Fix" not in t[1]] == [[line, title] for line in (ok, broken) for title in links]
    assert r["states"] == ["test_broken: failed"]
    # The window keeps earlier results: test_ok is underlined green if an earlier test ran it.
    assert r["underlined"]["failed"] == [[broken, 4, broken, 15]]
    assert r["underlined"]["passed"] in ([], [[ok, 4, ok, 11]])
    assert (r["fix"], r["claudeOpened"]) == ("$(sparkle) Fix with Claude", True)
    # The card over the red name: the failure, then links to run it again and to fix it.
    card = r["card"]
    assert card.startswith("$(testing-failed-icon) **test_broken** failed"), (
        card
    )  # pytest gives no duration for a failure
    assert "assert add(1, 1) == 3" in card
    assert "$(play) Run Test" in card
    assert "$(sparkle) Fix with Claude" in card
    # The run's test, revealed in the Test Explorer without taking the focus.
    assert r["revealed"] == [[r["runId"], False]]


def test_dependi_reads_dependency_files_only(editor: Callable, project: Make) -> None:
    """It took a Python file opened after pyproject.toml for one too, and asked PyPI about its lines."""
    root = project("dependencies")
    r = editor(root, "dependencies", manifest="pyproject.toml", source="a.py").result
    assert r == {"told": None, "active": None, "asked": ["/httpx/json"]}


FAKE_GH = """
const command = args.slice(0, 2).join(' ');
if (command === 'auth token') console.log('test-token');
if (command === 'auth refresh' && !REFUSE) fs.writeFileSync(ADDED, `, ${args[5]}`);
if (args[0] === 'api') {
  const added = fs.existsSync(ADDED) ? fs.readFileSync(ADDED, 'utf8') : '';
  const head = `HTTP/2.0 200 OK\\r\\nX-Oauth-Scopes: repo, workflow${added}\\r\\n\\r\\n`;
  process.stdout.write(`${head}{"login": "octo", "id": 1}`);
}
"""


GITHUB = {
    "GitHub.vscode-pull-request-github": "GitHub Pull Requests",
    "github.vscode-github-actions": "GitHub Actions",
}


@pytest.mark.parametrize(("answer", "refuse"), [("Cancel", "no"), ("Allow", "no"), ("Allow", "yes")])
@pytest.mark.parametrize("ext_id", GITHUB)
def test_github_extensions_sign_in_with_the_github_cli(
    editor: Callable, workspace: Make, tmp_path: Path, ext_id: str, *, answer: str, refuse: str
) -> None:
    """rscode has no GitHub sign-in (docs/rscode-issues.md #13): extension-github answers, once the user allows it."""
    given = f"const REFUSE = {json.dumps(refuse == 'yes')}, ADDED = {json.dumps(str(tmp_path / 'added'))};"
    stand_in(tmp_path, "gh", given + FAKE_GH)
    run = editor(workspace("py-bare"), "githubSignIn", check=False, id=ext_id, gh=str(tmp_path), answer=answer)
    # Allowed, GitHub Pull Requests goes to GitHub with the stand-in's token, which GitHub refuses.
    assert [p for p in run.problems() if "Bad credentials" not in p and "GET /user - 401" not in p] == []
    r = run.result
    assert (r["active"], r["silent"]) == (True, None), "nothing is handed out before the user allows it"
    assert r["asked"] == [f'Allow "{GITHUB[ext_id]}" to use the GitHub account octo?']
    session = ["octo", "test-token"]
    assert (r["first"], r["again"]) == ((session, session) if answer == "Allow" else ("Cancelled", None))
    assert not r["wider"], "permissions the CLI does not have are not claimed"
    # Without read:user and user:email, GitHub Pull Requests shows its "Sign in" button rather than empty views.
    assert r["anyBefore"] is None
    if answer == "Allow":
        added = ["repo", "workflow", "read:user", "user:email"]
        assert r["widened"] == ("Cancelled" if refuse == "yes" else added), "missing permissions are added through gh"
        assert r["anyAfter"] == (None if refuse == "yes" else added)
