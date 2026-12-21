"""The setup as rscode sees it: settings, language tools, formatters, completion, per-folder enabling."""

import json
import shutil
import subprocess
from collections.abc import Callable, Iterator
from pathlib import Path

import pytest
from conftest import FIXTURES, SharedWindow, user_env
from projects import PROJECTS

from rscode_setup.extensions import OWN
from rscode_setup.profile import Profile

pytestmark = pytest.mark.editor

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
    editor: Callable, project: Make, config: tuple, profile: Profile
) -> None:
    """A key no core part or installed extension registers is a typo or belongs to a missing extension."""
    _, per_folder, settings, _ = config
    keys = [k for k in settings if not k.startswith("[")]
    languages = {k[1:-1]: list(v) for k, v in settings.items() if k.startswith("[")}
    r = editor(project("languages"), "settings", keys=keys, languageKeys=languages)
    unknown = [k for k, v in r.result["keys"].items() if not v["registered"]]
    assert [k for k in unknown if k not in _per_folder_keys(profile, per_folder)] == []
    assert {k: v["user"] for k, v in r.result["keys"].items()} == {k: settings[k] for k in keys}
    for lang in languages:
        for key, value in settings[f"[{lang}]"].items():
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
    "Dockerfile": "jkillian.custom-local-formatters",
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


def test_rscode_never_lists_pytest_tests(bare: SharedWindow) -> None:
    """docs/rscode-issues.md #12: pytest collects the tests, but its answer never reaches the Python extension. Once
    this fails, remove `pipes` from extension-testing/src/testingfix.js."""
    bare.lay_out("pytest", PROJECTS["pytest"])
    logs = str(bare.profile.user_data_dir / "logs")
    r = bare.run("pytestListed", {"label": "test_ok", "logsRoot": logs}, 60)
    assert r.result["result"] == {"over": True, "listed": False}


def test_rscode_never_runs_a_tagged_test_profile(bare: SharedWindow) -> None:
    """docs/rscode-issues.md #2: of two controllers of the probe's own, the one that tags its profiles and tests, as the
    Python extension and vitest do, never runs. Once this fails, remove `tags` from
    extension-testing/src/testingfix.js."""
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
    assert without.result["result"] == {"started": True, "stopped": False}


# ── The local model ─────────────────────────────────────────────────────────

TSRS = Path("/Applications/RSCode.app/Contents/Resources/app/extensions/typescript-language-features/tsrs/tsrs")
# Completion is judged by what the code does, not by its text: after accepting it, the file must type-check and a
# behaviour check must pass. Each case: fixture, file, 0-based line ending with the signature, checks.
COMPLETIONS = {
    "python": (
        "complete",
        "shapes.py",
        11,
        [
            ["{ty}", "check", "shapes.py"],
            ["python3", "-c", "from shapes import Rect; assert Rect(2, 3).perimeter() == 10"],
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
    ty = next(profile.extensions_dir.glob("astral-sh.ty-*/bundled/libs/bin/ty"))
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
        [["{ty}", "check", "a.py"], ["python3", "-c", "from a import shout; assert shout('hi') == 'HI'"]],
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
    ty = next(profile.extensions_dir.glob("astral-sh.ty-*/bundled/libs/bin/ty"))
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
FAKE_MODEL = {
    "devkit.completion.server": str(Path(__file__).parent / "fake-llama-server"),
    "devkit.fixTest.model": None,
}

# project, test file, what the Test Explorer lists first of it, the failing test, the file at fault, its fixed line
FAILING = {
    "python": ("failing-py", "test_ranges.py", "test_above", "test_above", "ranges.py", "return hi"),
    "typescript": ("failing-ts", "ranges.test.ts", "ranges.test.ts", "above", "ranges.ts", "if (x > hi) return hi;"),
    "rust": ("failing-rs", "src/lib.rs", "above", "above", "src/lib.rs", "return hi;"),
}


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


def test_a_refused_fix_changes_nothing(editor: Callable, project: Make) -> None:
    args = {**FAILING_PY, "label": "test_above", "answer": "Discard", "settings": FAKE_MODEL}
    r = editor(project("failing-py"), "fixTest", **args).result
    assert (r["last"].get("applied"), r["changed"]) == (False, [])


def test_a_fix_that_edits_the_test_is_not_proposed(editor: Callable, project: Make) -> None:
    settings = {**FAKE_MODEL, "devkit.fixTest.minutes": 0.1}
    r = editor(project("failing-py"), "fixTest", **FAILING_PY, label="test_impossible", settings=settings).result
    assert "editing test_ranges.py" in r["last"]["steps"]
    assert (r["last"]["fix"], r["changed"]) == (None, [])
    assert "found no fix" in r["asked"][0]["message"]


def test_a_fix_can_be_stopped(editor: Callable, project: Make) -> None:
    args = {**FAILING_PY, "label": "test_above", "stopAt": "checking the fix", "settings": FAKE_MODEL}
    before = set(Path("/private/tmp").glob("devkit-fix-*"))
    r = editor(project("failing-py"), "fixTest", **args).result
    assert (r["last"].get("stopped"), r["asked"], r["changed"]) == (True, [], [])
    assert set(Path("/private/tmp").glob("devkit-fix-*")) <= before, "the copy is removed"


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
    server = f"/Applications/RSCode.app/Contents/Resources/bun {profile.extensions_dir}/mtxr.sqltools-"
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
    assert r["executable"].startswith(str(root.resolve() / ".venv")), r["executable"]
    assert (r["before"], r["found"]) == ([], "test_above")


FAKE_GH = """#!/bin/sh
case "$1" in
  auth) echo test-token ;;
  api) printf 'HTTP/2.0 200 OK\\r\\nX-Oauth-Scopes: repo, workflow\\r\\n\\r\\n{"login": "octo", "id": 1}' ;;
esac
"""


GITHUB = {
    "GitHub.vscode-pull-request-github": "GitHub Pull Requests",
    "github.vscode-github-actions": "GitHub Actions",
}


@pytest.mark.parametrize("answer", ["Cancel", "Allow"])
@pytest.mark.parametrize("ext_id", GITHUB)
def test_github_extensions_sign_in_with_the_github_cli(
    editor: Callable, workspace: Make, tmp_path: Path, ext_id: str, answer: str
) -> None:
    """rscode has no GitHub sign-in (docs/rscode-issues.md #13): extension-github answers, once the user allows it."""
    gh = tmp_path / "gh"
    gh.write_text(FAKE_GH)
    gh.chmod(0o755)
    r = editor(workspace("py-bare"), "githubSignIn", id=ext_id, gh=str(tmp_path), answer=answer).result
    assert (r["active"], r["silent"]) == (True, None), "nothing is handed out before the user allows it"
    assert r["asked"] == [f'Allow "{GITHUB[ext_id]}" to use the GitHub account octo?']
    session = ["octo", "test-token"]
    assert (r["first"], r["again"]) == ((session, session) if answer == "Allow" else ("Cancelled", None))
    assert not r["wider"], "permissions the CLI does not have are not claimed"
