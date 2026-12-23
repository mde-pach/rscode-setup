# rscode-setup

A reproducible [rscode](https://github.com/rokartur/rscode) setup for Python, TypeScript/JavaScript and Rust on macOS,
Linux and Windows: pinned extensions, the command-line tools they call, user settings that pick the right tool per
project, on-demand local code completion, and a test suite that checks all of it inside the editor.

## Use it

```sh
uvx kixit rscode
```

[kixit](https://mde-pach.github.io/kixit/recipes/rscode/) shows what it would change, then installs this repository's
latest release. Run it again to update.

This repository is where the setup is made and tested:

| Where | What |
|---|---|
| `config/extensions.json` | extensions at their pinned version; the ones off until a project needs them; `retired`: the ones to uninstall |
| `config/tools.toml` | command-line tools, installed by [mise](https://mise.jdx.dev) |
| `config/settings.jsonc` | user settings (`${tombi}` and `${bun}` stand for paths of the machine) |
| `config/setup.json` | the rscode release tested, settings an earlier version wrote, settings a system goes without |
| `config/home/` | user-level configuration of the tools |
| `extension*/` | our own extensions, for what no existing one does |

To apply a checkout: `uv run rscode-setup bundle dist/setup`, then `uvx kixit rscode --from dist/setup`. Taking an
extension out of the list leaves it installed on every machine that has it: move it to `retired`.

To publish: `gh release create v1.2.3`. The workflow builds the bundle and adds it to the release.

## What you get

| Stack | Tools when the project configures nothing |
|---|---|
| Python | ruff (lint, format, imports), ty (types), pytest, debugpy; the project's environment created and selected if missing (packages not installed) |
| Rust | rust-analyzer with clippy on save (its safe fixes applied), rustfmt, lldb-dap |
| JS / TS | tsrs (rscode's TypeScript 7 checker), Biome (lint, format); Prettier, oxc and ESLint only in folders that configure them |
| Other | tombi (TOML), YAML with SchemaStore, GitHub Actions + actionlint + zizmor, rumdl (Markdown), typos, bash-ide + shellcheck, shfmt, sqruff, Docker + hadolint + dockerfmt (not on Windows), EditorConfig, Error Lens, Claude Code |
| Everywhere | Dependi (latest dependency versions), Coverage Gutters, Mermaid in the Markdown preview, SQLTools (PostgreSQL, MySQL, SQLite), GitHub pull requests (signed in through `gh`), Make targets in Run Task, lock files nested under their manifest |

A project's own `.vscode/settings.json` overrides any of it.

### The project's own tools

When a project configures another tool, it gets that tool (devkit, per folder; tested in
`tests/test_project_tools.py`):

| The project configures | It gets |
|---|---|
| mypy (`mypy.ini`, `[tool.mypy]`, `setup.cfg [mypy]`) | mypy for the errors; ty for completion/hover only |
| pyright (`pyrightconfig.json`, `[tool.pyright]`) | basedpyright with the project's mode; ty off |
| pyrefly (`pyrefly.toml`, `[tool.pyrefly]`) | pyrefly; ty off |
| flake8, pylint, stylelint | that linter, next to ours |
| ESLint, oxlint, Astro, Svelte | that extension |
| Prettier, oxfmt, Deno | once you accept: that formatter for every file type it handles, instead of yours |
| Black, yapf, autopep8 | once you accept: that formatter, instead of Ruff's (Ruff still lints) |
| isort | isort for the imports, instead of Ruff |
| `mise.toml`, `.envrc`, `justfile` | mise, direnv, just (tasks and environment variables) |
| `sgconfig.yml`, `.squawk.toml` | ast-grep, squawk |

ty stays where the project also configures it (`ty.toml`, `[tool.ty]`).

**One formatter runs per file.** Your default for each file type is its `editor.defaultFormatter` in
`config/settings.jsonc`. When you open a project that uses another formatter, devkit tells you which one, where it found
it, and which of yours it would replace. If you accept, it writes that choice in the project's `.vscode/settings.json`,
which outranks your settings. It writes nothing without your answer:

- **Keep mine:** your formatter stays, and devkit doesn't ask again for this project.
- **Closing the question:** your formatter stays, and devkit asks again the next time you open the project.
- **A file type the project already sets** in its `.vscode/settings.json` is left alone.

**Several formatters configured.** Only one can run on a file. If a project configures two for the same file types (Ruff
and Black, Biome and Prettier), devkit says they are incompatible and offers yours first when it is one of them;
otherwise you choose. Your formatter runs until you answer. A tool that only lints doesn't count: Ruff without a
`[tool.ruff.format]` section next to Black, or Biome with `formatter.enabled: false`.

A project "uses" a formatter when one of these says so, in this order:

1. its own config file, or its section in a shared one (`pyproject.toml`, `setup.cfg`, `tox.ini`, `package.json`);
2. for JS/TS, the scripts of `package.json`; for Python, a declared dependency (`pyproject.toml`, `Pipfile`,
   `requirements*.txt`).

JS/TS detection is [formatly](https://github.com/JoshuaKGoldberg/formatly)'s; Python's is `extension/src/pyformat.js`.
Both look at the folder you open, not at each package of a monorepo.

### Ignored files

The Explorer hides what the project's `.gitignore` lists (`node_modules`, `target`, `dist`, `.venv`…), and nothing else. The
eye button in its title bar shows everything, and hides it again. The `.env` files at the folder's root stay visible.
Search has its own switch: "Use Exclude Settings and Ignore Files", next to "files to exclude".

### Environment variables

- `.env`: the Python extension gives its variables to runs, debug sessions and tools.
- `mise.toml` and `.envrc`: their variables reach the editor and new terminals only once you trusted the folder
  (`mise trust`, `direnv allow`). Opening a folder never trusts it; direnv shows its "blocked" prompt.

### Run Task, debugging, coverage

- **Run Task** lists package.json scripts, cargo commands, Make targets, just recipes and mise tasks.
- **Debugging without launch.json**: Python's "Debug Python File", rust-analyzer's Debug lens (lldb-dap). on macOS, Rust
  needs Developer Mode (`sudo DevToolsSecurity -enable`); debugging a test from the Test Explorer is blocked by the
  same rscode bug as running one.
- **Coverage**: write a standard report and the gutters show it: `pytest --cov --cov-report=xml`,
  `cargo llvm-cov --lcov --output-path lcov.info`, `vitest run --coverage --coverage.reporter=lcov`. devkit starts
  Coverage Gutters' Watch once a report exists (its own watch-on-start warns in every folder without one).

### Databases (SQLTools)

Add a connection from the SQLTools view, then run a query with the lens above it in a `.sql` file. Results are read-only:
change data with SQL.

- **Password:** choose "Ask on connect". "SQLTools Driver Credentials" never connects in rscode (issue #13), and the
  plaintext choice writes the password into `settings.json`.
- **SQLite:** the first connection offers to install the `sqlite3` package. Accept once; it needs npm.
- Cmd+E stays "find with selection": SQLTools' Cmd+E shortcuts are off.

### Fix on error (devkit)

On an error, the lightbulb offers **✦ Fix**; and, while the model is running, when the cursor rests on an error line (1.5 s, after the checkers
settled), the fix shows at the end of the line: **Tab** applies it, **Escape** dismisses it. It uses the completion
model, given the buggy line, the error and "Fixed line:". Measured on 12 type errors over Python, TypeScript and Rust:
12 checked clean. `devkit.fix.idleMs: 0` keeps only the lightbulb.

### Completion (devkit)

- **Tab** at the end of a code line (nothing selected, no suggestion showing) asks the local model. A faint `⇥`
  shows where Tab can do that. **Alt+Tab** asks anywhere.
- A `···` loader shows at the cursor until text arrives, then the completion streams in as ghost text, line by line.
- **Tab** accepts, **Escape** or typing cancels.
- The model is Qwen2.5-Coder 1.5B by default; see [Local models](#local-models-devkit) to change it.
- `llama-server` starts on the first request (Tab, or ✦ Fix in the lightbulb), never by itself, stops after 15 idle minutes, and dies with the editor.

### Local models (devkit)

Point at **✦** in the status bar for the models' card; a click opens the same actions as a menu.

- **Start / Stop.** One model runs at a time. Nothing starts by itself: only a feature you ask for, or Start.
- **Which model for what:** Tab completion and Fix an error need one that completes code; Fix a failing test needs one
  that can call tools (Qwen3.5 2B by default), or Claude.
- **Add a model…** lists llama.cpp's own, and searches Hugging Face as you type. "Fits well" leaves half of the memory
  llama.cpp can use for everything else; what is too big isn't listed. Once downloaded, the model is tried, and offered
  only for what it can do.
- **Delete a model…** frees its disk space, after a confirmation.

### GitHub sign-in (rscode workaround)

rscode has no sign-in for extensions, so GitHub Pull Requests never starts and GitHub Actions can't connect. A small
extension (`extension-github`) gives them the account of the GitHub CLI: run `gh auth login` once. Each extension must be
allowed the first time, and then has all the permissions of that sign-in. When it needs more than `gh` has (GitHub Pull
Requests: `read:user`, `user:email`), a terminal opens with `gh auth refresh` to add them. The token stays in the CLI's
storage.

### Renamed GitHub repositories

GitHub redirects a renamed or moved repository's old name for git and its API, but not for its search, which GitHub
Pull Requests fills its lists with: they stay at "0 pull requests". When a project opens, devkit asks GitHub (through
`gh`) for each GitHub remote's current name, and points the remote's URLs at it, as GitHub asks: only the clone's
`.git/config` changes, and a notification says so.

### First opening of a project

rscode opens a folder it doesn't know in Restricted Mode: only ruff, ty and a few others run. Trust the folder (click
**Restricted Mode** in the bottom bar) to get the rest: Claude, completion, the Test Explorer, GitHub.

### Extensions enabled only where a folder needs them

Some extensions must not run everywhere:

- **TypeScript server plugins** (Astro, Svelte, Deno): one enabled anywhere makes rscode drop tsrs for the slower
  tsserver in every project.
- **Tools that misbehave where the project doesn't use them** (oxc, ESLint, Prettier, mise): crashes, error
  notifications, or config lookups that fail.

They are installed disabled. When a folder contains a file that means "this project uses it" (`astro.config.*`,
`eslint.config.*`, `.prettierrc`, `mise.toml`, `sgconfig.yml`, `.squawk.toml`… the list is `devkit.perFolder`), devkit enables the extension for that
folder only and reloads the window once.

### Ruff and Biome fixes on save (rscode workaround)

rscode's own "code actions on save" fail for Ruff and Biome (docs/rscode-issues.md #6), so unused imports and import
order would never be fixed on save. devkit runs the fixes after each save instead (`devkit.commandsOnSave`), then
saves again: Ruff's own commands, one after the other (isort where the project configures it), and `biome check --write` (the project's Biome, else the
installed one). A test tells you once rscode is fixed.

### Running tests (Test Explorer)

| Stack | Runs from the editor |
|---|---|
| Rust (rust-analyzer) | yes |
| Python (pytest) | yes, with devkit's correction |
| TS (vitest) | yes, with devkit's correction |

Run, debug and breakpoints are those of each tool's own extension. Two bugs would keep pytest and vitest out
(`docs/rscode-issues.md` #2 and #12), so `extension-early/src/testingfix.js` corrects both as the window starts (about 3 ms):

- **pytest's tests are never listed:** Bun, which runs rscode's extensions, never reads the kind of pipe pytest answers
  through. devkit reads it.
- **pytest's and vitest's tests never run:** rscode compares the tag on a run profile wrongly. devkit hides the tag from
  rscode, and sends each test to the profile it is tagged for.

A test shows each bug without devkit, and fails once it is fixed: remove that half of the file then.

`extension-early` is a second small extension only because this has to be done before the extensions it corrects start
(its id sorts first: rscode starts them in alphabetical order). devkit
itself starts once the window is up.

### Format and lint, per project and language

Click `{}` next to the language in the status bar, then **Format on save · lint n/n**: uncheck **Format on save** or
any linter that reported on files of that language (Ruff, ty, mypy, flake8, rumdl…). It applies to this project and
this language only, and is saved in the project's `.vscode/settings.json`:

- format off: `"[makefile]": { "editor.formatOnSave": false, … }`, with the whitespace changes on save and devkit's save
  fixes (Ruff, Biome) off too;
- a linter off: `"devkit.lintOff": { "markdown": ["rvben.rumdl"] }`: its problems are no longer shown for that language.

While something is off for the open file's language, `⊘ format`, `⊘ lint 1/3` or `⊘ all off` follows the language in
the status bar. Formatting only ever runs on save: not on opening, typing or pasting.

### Window usage

The status bar shows the window's CPU and memory (a pulse icon, then `3% · 1.20 GB`): everything its extensions started (language
servers, linters, test runs) and what runs in its terminals. Point at it for the biggest. With two windows open, it
tells which one to close. rscode's main process draws all windows, and isn't counted.

### pytest fixtures

cmd+click on a fixture in a test's parameters goes to its definition (ty, wherever the fixture is: the module, a
conftest, a `from … import *` there, a `pytest_plugins` module). Hovering it shows the fixture as a function: its
decorators, signature and docstring (devkit adds it: ty alone shows the value's type). Where mypy is the project's
checker, ty only navigates, so the extension's own ty runs rather than the project's, which may be too old for fixtures
(ty 0.0.74 is).

### Fixing a failing test

On a failed test in Test Results (its row's actions, or right-click):

- **Fix with Claude Code** (Claude's own extension) opens Claude with the test, the message and the file in the message
  box. Nothing is sent until you press Enter.
- **Fix with Local Model** (devkit) runs [Pi](https://pi.dev), an open source coding agent, with the local model: it
  reads the code, edits it, runs the test, and goes on until the test passes. A notification shows what it does, and stops
  it. You then see the change as a diff: **Apply** writes it and runs the test again, **Discard** forgets it.

On Linux the sandbox needs the packages `bubblewrap`, `socat` and `ripgrep`. Windows has none an ordinary user can set
up, so the local model doesn't fix tests there: choose Claude.

Pi works on a copy of the project, in a sandbox: it can only write to that copy, can't read your keys, and reaches
nothing but this computer. Whether a fix works is decided by running the test as you wrote it, not by what the model says.
It stops after `devkit.fixTest.minutes` (2). It works the same for pytest, vitest and Rust tests.

With Qwen3.5 2B, it fixed 11 of 16 small Python bugs, most in under a minute; the others ran out of time.

## Test it

```sh
uv run pytest -m "not editor"   # static and install checks, seconds
uv run pytest                   # everything, inside rscode
```

They need rscode, [mise](https://mise.jdx.dev), [bun](https://bun.sh) and Rust; the tools come from a mise of the tests'
own (`.cache/mise`). `.github/workflows/tests.yml` runs them on each system.

**No window opens on macOS and Linux.** On Linux the tests have a display of their own (Xvfb); on Windows, windows show.
rscode has no headless mode on macOS, so there the tests run a copy of the installed app
(`.cache/headless`, remade when rscode updates) that loads a small library blocking "activate" and "show window"
(`tests/headless_app.py`). The copy is re-signed locally and loses its quarantine mark; the installed app is untouched.

**One rscode serves most tests.** Fixtures that can live side by side are one project (`tests/projects.py`), and tests on
the same project run one after the other in the same loaded window, so the language servers start once. For another
project the window is reloaded on the emptied folder, which gives it a new extension host and empty storage. Only these
start their own rscode: start-up times, the check that closing the editor stops the model server, one rscode bug check
that turns devkit off, and the `live` tests (`tests/probe-live`), which need stored state because devkit enables
extensions per folder.

**No fixed sleeps.** A scenario waits for the thing it checks (a diagnostic, a test result, a save, a notification) and
fails with what is missing if it doesn't come. The only plain waits are about 1 s, in the tests that show an rscode bug
where something never happens.

The tests assert on what the editor reports: registered settings, diagnostics, formatter used, completion text,
processes started and left behind, every `[error]` line rscode or an extension logged during the run, and every warning
or error notification. rscode doesn't log notifications, so `tests/hooks/notifications.js` is preloaded into the
extension host to record them. No screenshots.
