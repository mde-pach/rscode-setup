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
- **Workaround:** `extension-testing/src/testingfix.js` (`tags`).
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
- **Workaround:** `extension-testing/src/testingfix.js` (`pipes`).
- **Tracked by:** `test_rscode_never_lists_pytest_tests`. It fails once rscode is fixed.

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

- **What happens:** now and then, a window reloaded within seconds of opening shows up to three such errors. Biome works
  0.2 s later. Dismiss them. devkit reloads a folder's window once, on its first open, so it can happen there too.
- **Cause (from the logs, not traced in Biome's code):** all Biome servers share one background process, which quits with
  its last client. The reloaded window connects while it is quitting, and Biome's client starts again by itself.
- **Tests:** `KNOWN_NOTIFICATIONS` and `BIOME_RECONNECTS` in `tests/conftest.py` accept these messages.

## E6. eeyore.yapf 2026.1.108140646 fails on Python 3.15

- **What happens:** in a project whose environment is Python 3.15, the yapf server crashes at each start, with error
  notifications, and Python files aren't formatted. It works on 3.13.
- **Cause:** its bundled `typing_extensions` 4.11 uses `typing.no_type_check_decorator`, gone in 3.15 (as in E1). This
  is the latest release.
- **Tests:** the yapf project (`tests/fixtures/format-oxfmt`) asks for Python 3.13.
