# rscode issues found while building this setup

Not reported upstream: kept here for later investigation and review. Audited on 2026-12-21 against rscode 1.151.0.5 (the installed app and
the latest release), rscode's source at 39bfa20 and VS Code 1.151.0's source. No matching open issue was found that day.

| # | Verdict | Proof |
|---|---|---|
| 2, 12 | confirmed | correcting the fault from outside makes the tests list and run; source |
| 4, 6, 7, 8, 11 | confirmed | reproduced, and the source differs from VS Code's |
| 10 | confirmed, smaller than first written | reproduced with and without tsrs |
| 13 | a choice of rscode's, not a bug | reproduced; its source and porting notes say so |
| 3 | was real, fixed in 1.151.0.5 | rscode #890 |
| 1, 5, 9 | **not rscode bugs** | see each |

## Where to fix each open bug

Lines are those of the audited source (rscode 39bfa20, VS Code 1.151.0). The fixes are ideas, none was tried in rscode's code.

| # | Code at fault | What VS Code does | Likely fix |
|---|---|---|---|
| 2 | [testing.rs:326](https://github.com/rokartur/rscode/blob/39bfa203d9bf9ef4ed312b7da7a95459f55b06db/native/crates/app/src/testing.rs#L326-L330) | [testProfileService.ts:89](https://github.com/microsoft/vscode/blob/1.151.0/src/vs/workbench/contrib/testing/common/testProfileService.ts#L89) | compare `self.tag` as received; let a controller's root through; give `testing/tests.rs` `default_profile_respects_tags` prefixed tags |
| 4 | [main_thread.rs:299](https://github.com/rokartur/rscode/blob/39bfa203d9bf9ef4ed312b7da7a95459f55b06db/native/crates/app/src/main_thread.rs#L299-L305), [session.rs:583](https://github.com/rokartur/rscode/blob/39bfa203d9bf9ef4ed312b7da7a95459f55b06db/native/crates/exthost/src/session.rs#L583-L603) | [mainThreadSaveParticipant.ts:39](https://github.com/microsoft/vscode/blob/1.151.0/src/vs/workbench/api/browser/mainThreadSaveParticipant.ts#L39) | answer the host's forwarded requests while waiting |
| 6 | [code_actions.rs:468](https://github.com/rokartur/rscode/blob/39bfa203d9bf9ef4ed312b7da7a95459f55b06db/native/crates/app/src/workbench/code_actions.rs#L468), [code_actions.rs:571](https://github.com/rokartur/rscode/blob/39bfa203d9bf9ef4ed312b7da7a95459f55b06db/native/crates/app/src/workbench/code_actions.rs#L571) | [mainThreadLanguageFeatures.ts:423](https://github.com/microsoft/vscode/blob/1.151.0/src/vs/workbench/api/browser/mainThreadLanguageFeatures.ts#L423) | `call_cancellable` instead of `call`, as formatting does |
| 7 | [snippet_actions.rs:520](https://github.com/rokartur/rscode/blob/39bfa203d9bf9ef4ed312b7da7a95459f55b06db/native/crates/app/src/workbench/snippet_actions.rs#L520-L521) | [codeAction.ts:357](https://github.com/microsoft/vscode/blob/1.151.0/src/vs/editor/contrib/codeAction/browser/codeAction.ts#L357) | clamp the range to the document first |
| 8 | [main_thread.rs:101](https://github.com/rokartur/rscode/blob/39bfa203d9bf9ef4ed312b7da7a95459f55b06db/native/crates/app/src/main_thread.rs#L101-L103); the save path without it: [text_files.rs:317](https://github.com/rokartur/rscode/blob/39bfa203d9bf9ef4ed312b7da7a95459f55b06db/native/crates/app/src/workbench/text_files.rs#L317-L328) | [mainThreadSaveParticipant.ts:62](https://github.com/microsoft/vscode/blob/1.151.0/src/vs/workbench/api/browser/mainThreadSaveParticipant.ts#L62) | ask the participants in `save_model_with`, for every save |
| 10 | server started as is: `extensions/typescript-language-features/out/tsrs.js`, `new LanguageClient('tsrs', …)` in the app; tsrs itself is Oxc's, a separate binary | the tsserver path registers only when the setting is on | in the client, drop the formatting registration while the setting is off |
| 11 | [debug_service.rs:1920](https://github.com/rokartur/rscode/blob/39bfa203d9bf9ef4ed312b7da7a95459f55b06db/native/crates/app/src/workbench/debug_service.rs#L1920-L1930) | [debugService.ts:1002](https://github.com/microsoft/vscode/blob/1.151.0/src/vs/workbench/contrib/debug/browser/debugService.ts#L1002) | with no folder given and one open, use that one |
| 12 | ms-python.python 2026.14.0, `out/client/extension.js`: `open(pipe, O_RDONLY \| O_NONBLOCK)` then `new net.Socket({ fd })` | same extension code works on Node | in Bun's `net.Socket` for a FIFO; where in Bun is not located |
| 13 | [session.rs:872](https://github.com/rokartur/rscode/blob/39bfa203d9bf9ef4ed312b7da7a95459f55b06db/native/crates/exthost/src/session.rs#L872-L883) | [mainThreadAuthentication.ts](https://github.com/microsoft/vscode/blob/1.151.0/src/vs/workbench/api/browser/mainThreadAuthentication.ts) | implement providers and sessions, or answer `getSession` with an error so extensions can say it |
| 14 | `app/out-exthost/bootstrap-exthost.js:123652` in the app (`if (!args.supportGlobalNavigator)`), and Bun's `node:os` | the same override, on Node, whose `os` doesn't use `navigator`; the setting turns it off | pass `--supportGlobalNavigator` when `extensions.supportNodeGlobalNavigator` is on; in Bun, don't read the global |

## 1. (Not a bug) Format Document never completes for some formatters

- **First diagnosis, wrong:** "rscode asks the formatter for the edits and gets no answer". A trace of the messages shows
  it never asks.
- **What happens:** ryl formats YAML and Markdown too, and registers 1-2 s before the configured formatter (Red Hat YAML,
  rumdl). Format Document run in between finds a formatter, but not the configured one, and opens the "Configure
  Default Formatter" dialog, as VS Code does (`formatActionsMultiple.ts`, `_selectFormatter`). In test mode rscode
  confirms the dialog by itself, and the picker behind it waits. Closing the picker completes the command, and once the
  configured formatter has registered, formatting works.
- **The workaround did harm:** it took the first formatter that answered, so Markdown was saved with another
  extension's output instead of rumdl's.
- **Removed:** devkit's `formatfix.js` and the `editor.formatOnSave: false` overrides for Markdown and YAML.

## 2. A test run profile with a tag never runs

- **Where:** `native/crates/app/src/testing.rs:325-329`, `Profile::can_run`. VS Code: `canUseProfileWithTest` in
  `testProfileService.ts:89`. There are two differences:
  1. **Tag prefixed twice.** The extension host already sends the profile's tag as `controllerId + "\0" + tagId`
     (`extHostTesting.ts:1387`), like the tests' tags. rscode adds the controller id again, so nothing matches. rscode's
     own unit test (`default_profile_respects_tags`) uses a tag without the prefix, which the host never sends.
  2. **No exception for the controller's root.** VS Code lets a tagged profile run on the root (`TestId.isRoot`), which
     carries no tags. rscode doesn't, so "Run All Tests" finds nothing to run even with the first point corrected.
- **Effect:** Run, Debug and Coverage do nothing for vitest and pytest, which tag their profiles. rust-analyzer and
  Playwright don't, and work.
- **Proof (2026-12-21):** a preloaded script corrected one point at a time in the messages, rscode itself unchanged.

  | Corrected | Run one test / file | Run All |
  |---|---|---|
  | nothing | nothing runs | nothing runs |
  | the prefix (1) | vitest and pytest run | nothing runs |
  | tag removed (1 and 2) | vitest and pytest run | vitest and pytest run |

- **Reported:** no. No issue or pull request about it in rscode's tracker, and the code is unchanged on its main branch
  (searched 2026-12-21).
- **Workaround:** `extension-early/src/testingfix.js` (`tags`).
- **Tracked by:** `test_rscode_never_runs_a_tagged_test_profile`.

## 3. (Fixed in 1.151.0.5) Error Lens messages drawn at the problem column

- **Was:** rscode ignored `isWholeLine` for a decoration's `after` text (rscode #890, #1321, seen in 1.151.0.4).
- **Now:** the fix (cee96e35) is in 1.151.0.5, and the reporter of #1321 confirmed it with Error Lens. Our
  `errorLens.alignMessage` workaround is removed. Not looked at on screen here.

## 4. During `onWillSaveTextDocument`, requests to rscode wait until the save goes on

- **What happens:** a `waitUntil` promise that asks the main process for anything only gets its answer after rscode gives
  up on the listener (1.5 s), so its edits come too late. Measured: a local promise settles in 50 ms;
  `vscode.commands.getCommands()` and a format command settle after 1.5 s. The same format command takes 3 ms outside a
  save.
- **Cause:** `participate_in_save` (`main_thread.rs:299`) waits on the thread that also forwards the host's requests. VS
  Code's wait is asynchronous.

## 5. (Not a bug, a limit for our tests) Notifications can't be observed outside the window

- Toasts are in no log and not in the macOS accessibility tree. Tests capture the ones extensions send by preloading
  `tests/hooks/notifications.js`; those rscode raises itself (such as "No tests found") aren't covered.

## 6. `$resolveCodeAction` is called without a cancellation token

- **Cause:** `code_actions.rs:468` and `:571` send the request as not cancellable; VS Code always passes the token.
- **What happens:** the host's `resolveCodeAction(id, token)` receives `undefined`, so a provider that reads the token
  throws: `[charliermarsh.ruff] provider FAILED … evaluating 't.isCancellationRequested'`.
- **Effect:** `editor.codeActionsOnSave` does nothing for Ruff (`source.fixAll.ruff`, `source.organizeImports.ruff`)
  and Biome (`source.fixAll.biome`, `source.organizeImports.biome`; measured, `evaluating 'token.isCancellationRequested'`).
  `vscode.executeCodeActionProvider` with a resolve count fails the same way: the actions come back without edits.
- **Workaround:** `extension/src/savefix.js` runs the tools' own commands (`ruff.executeAutofix`,
  `ruff.executeOrganizeImports`) after save, through `devkit.commandsOnSave`.
- **Tracked by:** `test_rscode_code_actions_on_save_fail` and `test_devkit_applies_ruff_fixes_on_save`.

## 7. The main process panics on a code-action range one line past the end

- **What happens:** `vscode.executeCodeActionProvider(uri, new Range(0, 0, lineCount, 0), …)` panics the main process
  ("index out of bounds: the len is 5 but the index is 5", `snippet_actions.rs:501` in the app build). The request
  then fails with "Canceled". VS Code clamps such a range.
- **Cause:** `snippet_code_actions` indexes the line without checking it (`snippet_actions.rs:522` in the source); VS Code
  validates the range first (`codeAction.ts:360`).
- **Avoided by:** passing `document.validateRange(...)`.

## 8. `onWillSaveTextDocument` only fires for `document.save()`

- **What happens (measured without devkit):** Save, Save All and `workspace.save()` fire `onDidSaveTextDocument` but not
  `onWillSaveTextDocument`. Only `document.save()` from an extension fires both.
- **Cause:** `$participateInSave` is sent only from the `$trySaveDocument` request (`main_thread.rs:101`). VS Code sends it
  for every save.
- **Effect:** extensions that edit on save through this event do nothing when the user saves.
- **Workaround:** savefix runs after every save (`files.autoSave` is off).

## 9. (Not a bug) `findFiles` and a glob with an empty brace alternative

- `**/.prettierrc{,.json}` doesn't find `.prettierrc`. That comes from ripgrep, which ignores the empty alternative: its own
  `rg --files -g` gives the same result. VS Code 1.151 passes the glob to ripgrep in the same way
  (`ripgrepFileSearch.ts:57`), so it should behave the same. Read in the source, not run in VS Code.
- **Avoided by:** no empty alternatives in `devkit.perFolder`, kept so by `test_per_folder_globs_have_no_empty_alternative`.

## 10. tsrs registers a JS/TS formatter even when it's turned off

- **What happens:** with `js/ts.format.enabled` (or the older `typescript.format.enable`) false, tsrs returns no edits, so the
  setting does work, but it stays registered as a formatter. With tsserver, as in VS Code, none is registered.
- **Effect:** every JS/TS file has two formatters (tsrs plus Biome or Prettier), so without an `editor.defaultFormatter`
  the editor asks which one to use. That prevents choosing a formatter per folder by enabling only its extension.
- **Workaround:** `editor.defaultFormatter` is always set: per file type in the user settings, and by devkit in the
  project's settings when you accept its formatter.
- **Cause:** asked directly over LSP, tsrs always answers `documentFormattingProvider: true`; the client registers what
  the server announces, and nothing checks the setting.

## 11. A debug session started without a folder is refused when its config uses ${workspaceFolder}

- **What happens:** `vscode.debug.startDebugging(undefined, config)` with `${workspaceFolder}` in the config returns false
  within 3 ms and the debugger is never launched. With the folder passed, or a plain path, it launches (measured with
  lldb-dap). First logged here as a hang, which was wrong.
- **Cause:** `substitute_variables` passes on the missing folder, and the extension host then rejects the variable ("can
  not be resolved. Please open a folder"). VS Code falls back to the single open folder before asking.
- **Effect:** rust-analyzer's Debug lens starts sessions exactly so, so Rust debugging never starts.
- **Workaround:** `extension/src/debugfix.js` fills `${workspaceFolder}` in before rscode's substitution.
- **Tracked by:** `test_rscode_refuses_a_debug_session_without_a_folder`.

## 12. pytest tests are never listed in the Test Explorer

- **What happens:** pytest collects the tests (they are in the Python extension's log), but the Test Explorer only shows
  an empty "Python Tests".
- **Cause:** the extension reads pytest's answer from a named pipe, opened with `O_RDONLY | O_NONBLOCK` and wrapped in
  `new net.Socket({ fd })`. Bun, which runs rscode's extension host, never delivers the data. Measured outside the
  editor with the same few lines: Node 24.3.0 receives it; Bun 1.4.5 (rscode's) and 1.3.10 receive nothing.
- **Proof (2026-12-21):** with only that pipe read another way, by a preloaded script, the tests are listed; with #2 also
  corrected, they run.
- **Effect:** no list, run, debug or coverage for Python tests from the Test Explorer. #2 would block the runs anyway.
- **Confirmed with rscode's own switch (2026-12-21, 1.151.0.5):** started with `--node`, which runs the extensions on Node
  instead of Bun, the same window lists the tests. Running them still does nothing (#2).
- **Belongs to:** Bun, more than rscode's own code. rscode is affected because it runs extensions on Bun. Bun has an open
  pull request for it: oven-sh/bun#51346, "read a pipe descriptor that new net.Socket({ fd }) adopts" (2026-12-19).
- **State of the fix (2026-12-21):** open, automated checks green, confirmed on macOS arm64 and Linux by the reporter of the
  issue it fixes (oven-sh/bun#51273), waiting for a maintainer's review. rscode must then ship that Bun.
- **On Windows (2026-12-23):** another cause for the same effect, on some runs only. There the extension serves the pipe
  (`net.createServer`). Bun emits `close` right after the last data; the extension then drops its reader, which takes a
  turn of the event loop for each message, and loses those it still held. Recorded: a close 2 ms after the data lost the
  project's tests, one 24 ms after didn't. A run's results are read the same way.
- **Workaround:** `extension-early/src/testingfix.js` (`pipes`; on Windows, `serverPipes` holds the close back).
- **Tracked by:** `test_rscode_never_lists_pytest_tests`, on macOS and Linux. It fails once rscode is fixed.

## 13. Extensions can't sign in (by rscode's choice)

- **What happens:** `vscode.authentication.getSession(provider, scopes, { createIfNone: true })` answers `undefined` at
  once, for every provider. VS Code answers with a session or an error, never `undefined`.
- **Cause:** deliberate. "no sign-in/AI by decision" (`port/ledger/units/mainthread.md`, MainThreadAuthentication).
- **Reason:** none given, in the notes, the docs or the issues read (2026-12-21). Users ask why in rscode#530, where one
  offers to write it without Settings Sync or Copilot; the author hasn't answered there.
- **Effect:**
  - SQLTools: a connection with neither a password nor `askForPassword` (its form's "SQLTools Driver Credentials" choice)
    waits forever and shows no error. Measured on PostgreSQL.
  - GitHub Pull Requests: it signs in through the same call. It also depends on `vscode.github-authentication`, which
    rscode leaves out (`REMOVED_BUILTINS`, scan.rs), so it doesn't even start.
  - GitHub Actions: the same call.
- **Workaround:** SQLTools: "Ask on connect". the GitHub ones: `extension-github`, an extension of ours
  with the missing id. It answers with the GitHub CLI's account, once the user allows it for that extension.
- **Tracked by:** `test_rscode_ignores_extension_sign_ins`; the workaround by
  `test_github_extensions_sign_in_with_the_github_cli`.

## 14. `os.availableParallelism()` throws in the extension host

- **What happens:** `require('os').availableParallelism()` throws `TypeError: undefined is not an object (evaluating
  'navigator')`. A library that calls it while loading, such as formatly, can't be loaded.
- **Cause:** the extension host makes the global `navigator` undefined, as VS Code's does. On Node that is harmless; Bun
  implements this call by reading `navigator.hardwareConcurrency` (`node:os`). Reproduced in Bun 1.4.5 alone by making
  `navigator` undefined.
- **The setting for it does nothing:** VS Code's `extensions.supportNodeGlobalNavigator` keeps the global. rscode declares it
  (`native/crates/config/core-settings.json:26192`), but no code in `native/` reads it, so the host is never started with
  `--supportGlobalNavigator`. Read in the source, not tried.
- **Workaround:** `extension/src/formatters.js` replaces the call while formatly loads.
- **Tracked by:** `tests/formatters.js` hides `navigator` the same way, so its tests fail without the workaround.

## 15. `vscode.executeDocumentSymbolProvider` fails for a file that isn't open

- **What happens:** the command throws `Illegal argument` for a file with no editor, even after `openTextDocument`.
- **Cause:** `native/crates/app/src/workbench/document_symbols.rs:34` (39bfa20, the same on main on 2026-12-21) looks the
  file up among the open editors only. VS Code's `documentSymbols.ts` loads it (`createModelReference`). The other
  `_execute…Provider` commands were not checked.
- **Reported:** no; two searches of rscode's issues found nothing.
- **Workaround:** `extension/src/testfixer.js` shows the file in a preview tab first.
- **Tracked by:** nothing yet.

## 16. Scrolling lags in a project with many tests

- **What happens:** in a project with 4,564 pytest tests, scrolling any file lags (seen in rscode 1.151.0.5, 2026-12-21).
- **Cause (from a profile taken while scrolling, and the source):** for the run icons, `tests_at_line`
  (`workbench/testing_view.rs`) goes through all the tests of the project, building each one's path, for every visible line
  of every frame. That was 89% of the drawing time. `active_editor_has_tests` (`testing_service.rs`) does one more such
  pass at each key press or scroll event, whatever the settings.
- **Workaround:** `extension-early/src/lazytests.js` tells rscode about a test file's tests only while they're needed
  (the file is open, expanded in the Test Explorer, or in a run): it goes through a few hundred items instead of
  thousands. The test extensions still see all their tests.
- **Fix in rscode:** an index of the tests by file in `TestCollection` (`tests_in_file` in `testing.rs`).

## 17. A test's run icon can't be clicked where breakpoints can be set

- **What happens:** hovering the run icon beside a test (Python, any language with a debugger) shows the breakpoint hint
  in its place, and a click adds a breakpoint instead of running the test (seen in rscode 1.151.0.5, 2026-12-22).
- **Cause (source):** the glyph margin has one cell per line for both. `breakpoint_widget.rs` picks the breakpoint hint
  as soon as the line is hovered, before `test_glyph`, so the icon's own click handler is never there to receive the
  click. VS Code puts them in separate glyph margin lanes.
- **Workaround:** `extension-early/src/runlenses.js`: "Run Test | Debug Test" above each test, as rust-analyzer shows
  them, and the test's name underlined green or red after a run (a lens has the editor's one lens color). Tried first and
  dropped: taking back the breakpoint the click adds and running the test (the hint still shows under the pointer, and
  it didn't run the test in the owner's window).
- **Fix in rscode:** draw the test icon instead of the hint on a line with tests, or give each its own lane.

## 18. A reload can leave the window without extensions

- **What happens:** now and then a window reload ends with the old extension host gone and no new one: no extension
  runs until rscode is restarted. Seen in the test suite (2026-12-22, two of three full runs, each time a reload about a
  second after the previous one, while extensions were still starting).
- **Cause (a sample of the hung window, and the source):** the `exthost-session` thread is in
  `main_thread_files::call` → `Session::ask_workbench`, waiting for the window to answer a request the old host sent
  (likely `$unregisterProvider` of a file system provider, sent as the host stops). The window, reloading, never
  answers, and `ask_workbench` only gives up when `pump` reports the host gone, which it doesn't. The main thread is
  idle. That thread is the one that runs the extension host, so no new host starts.
- **Workaround:** not found yet (to explore: devkit's own reloads, which per-folder enabling needs).
- **Fix in rscode:** `ask_workbench` gives up once the host has exited or the window it asked is gone.

## 19. The Test Explorer's selection can't be read

- **What happens:** once the Test Explorer has been opened, the Playwright extension logs `command
  '_testing.getExplorerSelection' not found` every second (seen in rscode 1.151.0.5, 2026-12-22).
- **Cause:** `testing.getExplorerSelection` (in the extension host) asks the window's `_testing.getExplorerSelection`,
  which rscode doesn't register.
- **Workaround:** `extension-early/src/explorerselection.js` registers it and answers an empty selection: no error, but
  Playwright's features that follow the explorer's selection see none.
- **Fix in rscode:** register `_testing.getExplorerSelection`, answering the Test Explorer's selection.

## 20. Running tests show a spinner that doesn't turn

- **What happens:** while a test runs, its icon in the Test Explorer, the Test Results panel and beside its line is the
  spinner, standing still (seen in rscode 1.151.0.5, 2026-12-22). The window looks stuck until the run ends.
- **Cause:** `testing_view.rs` `state_icon` draws `ResultState::Running` as the plain `loading` codicon. VS Code draws
  it as `loading~spin` (turning); rscode turns `~spin` icons only in the activity bar, the status bar, language status
  and inline progress.
- **Workaround:** none for those views: an extension can't draw in them. `extension-early/src/runlenses.js` shows the
  running test's links as "Running…".
- **Fix in rscode:** draw the running state with the spin animation, as `activity.rs` does for its badge.

## 21. An extension that looks for a package the project doesn't have gets one downloaded from npm

- **What happens:** extensions find the project's own copy of their tool with `require.resolve(name, { paths })`, and take
  the error as "not there". In rscode there is no error: the package's latest version is downloaded from npm into Bun's
  cache, and the extension runs it. Seen with Oxc in a project that has `oxfmt` only: `oxlint` was downloaded, and its
  server crashed at each start, as Bun leaves out its native part ("Cannot find native binding", 1.151.0.5, 2026-12-23,
  on Linux and Windows).
- **Effect:** code nobody chose runs, at a version nobody pinned, and the extension's own fallback never does.
- **Cause:** Bun's auto-install, on by default where no folder above has a `node_modules`. Reproduced in rscode's Bun
  alone; with `--no-install` it throws as Node does.
- **Workaround:** `extension-early/src/ownpackages.js` refuses the lookup when no `node_modules` has the package.
- **Fix in rscode:** start the extension host with `--no-install`.
- **Tracked by:** `tests/test_ownpackages.py`.

## 22. On Windows, a folder's settings aren't given as the folder's

- **What happens:** `getConfiguration(section, uri).inspect(key).workspaceFolderValue` is `undefined` for a setting that is
  in the open folder's `.vscode/settings.json`. `get(key)` answers right, and so does `workspaceValue`. On macOS and Linux
  `workspaceFolderValue` is there too.
- **Proof (2026-12-23, 1.151.0.5):** read right after each `update(…, WorkspaceFolder)`, next to the file's own text: the
  file has the value, `workspaceFolderValue` never does.
- **Effect:** an extension that adds to a folder's setting starts from nothing, and drops what was there. devkit did: of
  the linters switched off for a language, only the last stayed off.
- **Workaround:** `extension-early/src/toggles.js` (`ofFolder`) reads `workspaceValue` when no .code-workspace is open.
- **Tests:** `test_format_and_each_linter_switch_off_per_project_and_language` on Windows.

# Extension issues (not rscode)

## E1. ms-python.mypy-type-checker 2026.6.0 and 2026.8.0 on Open VSX miss a bundled module

- **What happens:** `bundled/tool/lsp_utils.py` imports `vscode_common_python_lsp`, which isn't in `bundled/libs`. The
  server exits at start, with error notifications.
- **Workaround:** pinned 2026.4.0. Its bundled `typing_extensions` 4.12 fails on Python 3.15
  (`typing.no_type_check_decorator` is gone), so mypy projects on 3.15 still get no mypy diagnostics.
- **Tracking test:** `tests/test_project_tools.py` (mypy case, Python 3.13 fixture).

## E2. ms-python.pylint 2026.8.0 on Open VSX misses the same module

- **Workaround:** pinned 2025.2.0, the previous release, which has no such import.

## E3. No yamllint for yamllint projects

- **What happens:** Open VSX has no yamllint extension. ryl (`owenlamont.ryl`) reads `.yamllint`, but since 0.30 it
  warns on every open that the yamllint config is deprecated and should be migrated to `.ryl.toml`.
- **Effect:** a yamllint project gets no yamllint diagnostics in the editor; redhat YAML still validates schemas.

## E4. ms-python.python 2026.14.0 shows "An Invalid Python interpreter is selected" on a folder's first open

- **What happens:** now and then, opening a Python project for the first time shows this error, though the right
  interpreter is selected a moment later. Dismiss it.
- **Cause (traced):** picking the global interpreter fires `onDidChangeInterpreter`, which forces test discovery in
  every folder (`discoverTestsInAllWorkspaces`). It asks for the folder's interpreter before that one is picked, gets
  none, and runs `python.triggerEnvSelection`. It checks this before looking at `python.testing.pytestEnabled`, so
  turning pytest off doesn't help (measured), and I found no other setting that does.
- **Tests:** `KNOWN_NOTIFICATIONS` in `tests/conftest.py` accepts this one message.

## E5. biomejs.biome shows "Pending response rejected since connection got disposed" after a quick reload

- **What happens:** now and then, a window reloaded within seconds of opening shows up to four such errors, or `EPIPE:
  broken pipe, write`. Biome works 0.2 s later. Dismiss them. devkit reloads a folder's window once, on its first open, so it can happen there too.
- **Cause (from the logs, not traced in Biome's code):** all Biome servers share one background process, which quits with
  its last client. The reloaded window connects while it is quitting, and Biome's client starts again by itself.
- **Tests:** `KNOWN_NOTIFICATIONS` and `BIOME_RECONNECTS` in `tests/conftest.py` accept these messages; `EPIPE` only when
  Biome's log shows a server started since.

## E6. eeyore.yapf 2026.1.108140646 fails on Python 3.15

- **What happens:** in a project whose environment is Python 3.15, the yapf server crashes at each start, with error
  notifications, and Python files aren't formatted. It works on 3.13.
- **Cause:** its bundled `typing_extensions` 4.11 uses `typing.no_type_check_decorator`, gone in 3.15 (as in E1). This
  is the latest release.
- **Tests:** the yapf project (`tests/fixtures/format-oxfmt`) asks for Python 3.13.

## E7. ms-python.python 2026.14.0 ends each test run 5 s after pytest

- **What happens:** every run of Python tests stays running for 5 s after pytest has finished and reported its results.
- **Cause:** when the result pipe closes, the extension's own `close` listener disposes its message reader before the
  reader's `close` listener, added later, says the pipe closed. Said to a disposed reader, nobody hears it, so the run
  waits out `RESULT_PIPE_DRAIN_TIMEOUT_MS` (5 s). On Node the pipe socket never reports closing on macOS, so VS Code most
  likely waits the same 5 s.
- **Workaround:** `extension-early/src/testingfix.js` `PipeReader`, which already stands in for Bun's pipe socket (#12),
  calls its `close` listeners newest first.
- **Tracked by:** `test_a_running_test_shows_it_runs_and_ends_with_pytest`.

## E8. jimeh.actionlint 0.1.3 shows its status item on every file at startup

- **What happens:** in a repo with `.github/workflows`, "✓ actionlint" is in the status bar as rscode starts, whatever
  file is open. It goes away from non-workflow files only once another editor is chosen.
- **Cause:** its status item shows itself as it is made, and the extension checks the active file only when the active
  editor changes, never for the editor already open when it starts.
- **Workaround:** `extension-early/src/statusitems.js` gives it the active editor once, as if just chosen, so its own
  check hides the item.
- **Tracked by:** `test_status_items_show_where_they_mean_something`.

## E9. On Windows, mkhl.direnv 0.17.0 never sees that an .envrc was allowed

- **What happens:** direnv is allowed, from a terminal or with the notification's own "Allow", and the extension goes on
  saying that the .envrc is blocked.
- **Cause (read in both sources):** direnv 2.38.2 records the allowed path with symbolic links resolved, which writes the
  drive `C:`, and looks it up under the folder it runs in as it is given. The extension starts it in the workspace's
  `fsPath`, where editors write the drive `c:`.
- **Workaround:** `extension-early/src/drivecase.js` starts direnv in `C:`.
- **Tests:** `tests/test_drivecase.py`, and `test_direnv_applies_an_envrc_the_user_allowed` on Windows.

## E10. rust-lang.rust-analyzer 0.4.3160 may never list a project's tests

- **What happens:** now and then, mostly on a slow machine, the Test Explorer stays empty for a Rust project until the
  window is reloaded. Seen in the test suite on Linux, two runs out of three.
- **Cause (read in both sources):** the editor asks for the first tests once, as the server starts. The server answers "no
  test" while it loads the project, and later only sends the tests of open files, whose package the extension doesn't
  know. `extension-early/src/lazytests.js` made it worse: it answered before the extension could.
- **Workaround:** `lazytests.js` asks again until a package is there.
- **Tests:** `tests/test_lazytests.py`.

## E11. On Windows, vitest.explorer 1.52.2 doesn't start in a Bun project without a config file

- **What happens:** no Vitest test is listed in a project that has neither a Vitest nor a Vite config file, when Bun
  installed it.
- **Cause (its package.json):** without a config file, it starts where `node_modules/.bin/vitest` exists. npm writes that
  file on Windows too; Bun writes `vitest.exe` only.
- **Workaround:** devkit starts it where `vitest.exe` is there (`extension/src/extension.js`).
- **Tests:** `test_a_test_file_runs_from_the_test_explorer[vitest]` on Windows.

## E12. On Windows, ms-python.python 2026.14.0 can't debug a test

- **What happens:** "Debug Test" on a pytest test starts nothing. The Python extension logs "Failed to start debug session".
- **Cause (the debugger's answer, 2026-12-23):** `launch: Invalid message: Found duplicate in "env": PATH`. The environment
  it is given has both `Path` and `PATH`, one variable on Windows.
- **Not known:** whether VS Code, which runs extensions on Node, gives both too.
- **Workaround:** devkit joins the two before the debugger gets them (`extension/src/debugfix.js`).
- **Tests:** `tests/test_debugfix.py`, and `test_a_test_stops_at_a_breakpoint_from_the_test_explorer[pytest]` on Windows.

## E13. astral-sh.ty 2026.136.0 may show "connection to server is erroring" as a project opens

- **Cause:** ty starts, then restarts as the Python extension finds the project's environment. Its client gives the
  first server 2 s to end. One still busy starting ends later, and what it says then goes to a closed connection.
- **Effect:** one message on a slow or busy machine (seen once, on GitHub's Linux). The second server is up by then and
  checks the project.
- **Setup:** nothing to do. The tests allow the message only after a server that ended late.

## E14. mtxr.sqltools 0.28.6 logs an error when its results are closed early

- **Cause:** it asks the results panel for its state for 2 s, then names the panel in the error it raises. A panel
  closed meanwhile is gone: `undefined is not an object (evaluating 'this.panel.title')`.
- **Effect:** a line in the log. The query's results are right.
- **Setup:** nothing to do.

## E15. ms-python.python 2026.14.0 may say PowerShell can't activate the environment as a project opens (Windows)

- **Cause:** for each new terminal, it looks for the environment's activation script for PowerShell, then, having found
  none, for Command Prompt's. When it selects the project's environment between the two, only the second look finds one,
  and it says PowerShell isn't supported. Read in its code and in the times of its log, not reproduced on purpose.
- **Effect:** a wrong message, and that terminal starts without the environment. Later terminals get it, by its code.
- **Setup:** nothing to do. Seen in 3 of 8 runs on GitHub's Windows, with a terminal opened right as the project loads.

## E16. ms-python.python 2026.14.0 logs an error on a Pipenv project

- **Cause:** Pipenv (2026.19.0 does) writes a *file* named `.venv` with the environment's path in it. The extension lists
  it as a folder: `readdir() failed for ".../.venv" (Error: ENOTDIR: not a directory`.
- **Effect:** a line in the log. It asks Pipenv too, and selects the right environment.
- **Setup:** nothing to do.
