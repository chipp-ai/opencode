# Upstream review, 2026-12-03

## Compared revisions

- Fork: `chipp-ai/opencode` `dev` at `7a4cbf7fac`.
- Upstream: `anomalyco/opencode` `dev` at `4c300d887d` (2026-12-03).
- Merge base: still `2406400f0a` (2026-09-22, just after `v1.18.32`). Upstream is 8,131 commits past it.
- Window reviewed: everything upstream since the 11-13 review's upstream sha `f6e0c2d083`: 1,220 commits, 612 of them `fix`/`perf`/`Revert`. For the two open bugs (queued messages and question prompt keys), the whole range back to the merge base was searched.

## Method and the main finding

Every one of the 612 fixes was run through `git apply --check` against `origin/dev`, restricted to non-test files. **Only 4 apply cleanly, and only one of those matters to us (`914d5e2b1b`, a TUI session list fix).** The reasons:

- Upstream deleted `packages/opencode`; its code now lives in `core`, `server` and `cli`.
- Upstream runs Effect 4.1, Bun 1.4.4 and `packages/ai` (in place of our `packages/llm`).
- Upstream rebuilt MCP: McpPool, McpLifecycle, a patched SDK 2.4 and its own stdio transport.
- Upstream renamed session input to "inbox".
- Upstream moved the app to V2 only, under `packages/app/src/session/`.

So almost everything below is an **adapted port**: take the idea and the test, write it against our code. Three parallel triage passes (MCP; session, permission and provider; tools, security and TUI) checked each candidate against our tree. Each "same bug in fork" claim below cites the fork file it was checked in. The MCP stderr and webfetch claims were rechecked by hand.

What we ship, in the order it matters for this review:
1. The V1 prompt loop in `packages/opencode` (workspace VMs, sandbox template, plugin).
2. The TUI on V2 sessions (the default since Phase 10).
3. The web app in `packages/app`, which keeps V1 compatibility.

Applicability labels:
- **clean**: `git apply` or a cherry-pick works.
- **port**: same bug and similar code here; adapt the upstream diff.
- **idea**: same bug, but our code differs, so reimplement the idea.
- **V2/upstream-only**: depends on infrastructure we do not have (inbox, durable tools, McpLifecycle, machines/workerd, `Permission.Policy`, psychoscript). Out of reach without the rebase project.

No entry below is already in the fork, except where the entry says so. The fork's MCP close (`155bc7df75`), the read surrogate fix (`54de420baa`) and the webfetch redirect work (11-13) are the only overlaps found.

## Leads for the two open bugs

### Queued messages not displayed

**TUI (V2 sessions).** Our TUI never draws queued V2 inputs in the transcript:
- `packages/tui/src/context/data.tsx` handles `session.next.prompt.admitted` by pushing into `store.session.input`.
- The only reader of that store is the `/queue` dialog (`component/dialog-queued-input.tsx`).
- The `QUEUED` badge in `routes/session/index.tsx` `UserMessage` keys off a V1 concept, `props.index > props.pending` (an assistant message without `time.completed`). A queued V2 input has no message row until `session.next.prompted` promotes it, so the badge never fires.
- `input.refresh` is only called from the dialog, so after a reconnect the store is also stale.

Upstream fixed the same gap in this order:

| Upstream | Date | What it does | Applies |
|---|---|---|---|
| `b5823d1077` (#34771) | 07-01 | Handle `session.next.prompt.admitted` by appending a `user` message with `metadata.queued = true`. On `session.next.prompted`, update that row in place and drop the flag. Render a `QUEUED` badge from `metadata.queued`. `refresh()` keeps live queued rows that the server list does not return yet. | **Port.** Same event names and the same `data.tsx`/`UserMessage` shape as ours. We `prepend` and they `append`, and our withdraw and revise cases must also update or remove the row. This is the smallest correct fix. |
| `932a40cfd9` (#34791) | 07-02 | Pins queued rows below streaming output, so assistant parts insert above the first queued row (`rows.ts` `queuedStart`). | **Idea.** We have no `rows.ts`, so apply the same ordering in our V2 transcript memo. |
| `8977881e09` (#40922) + `8587f817cc` (#53801) | 08-07, 10-08 | Later design: a separate `QueuedPromptDock` above the composer in place of transcript rows, plus Option+Enter to queue. | **Idea.** Larger. Upstream later replaced it with the inbox. |
| `99651b2d50` (#47573) | 09-06 | Web app: refresh queued inputs when the connection returns. | **Idea.** Same staleness exists in our TUI data store (see above). |
| `c8bf9d5823` (#67880) | 12-03 | Keeps queued prompts parked when a restart resumes a turn. | **Not applicable.** Our core has no restart-resume path. Not a lead. |

**Web app.** Ours keeps a client-side follow-up queue (`pages/session.tsx` `followup.items`, `followupDock`), persisted per workspace. Upstream's app moved to the V2 inbox in August (`8610d90838` "project sent messages through inbox events", `e62cac2576`, `db0e9d8e4f`), so none of its queue fixes apply to our files. If the app bug is that queued items vanish or never show:
- check `queueEnabled` (it requires `settings.general.followup() === "queue"`, and `busy(id)` from `session_working`);
- check that persisted `followup.items` survive a reconnect.

The upstream commits are only design references.

### Question tool prompt and keyboard handling

Our 12-03 fix (`fd93c7a87f`, Confirm tab) covers one cause. Upstream points at three more in the TUI, all present in our tree:

| Upstream | Date | Same bug in fork | Applies |
|---|---|---|---|
| `32f694892e` (#66795), the prompt pinning part, test `session-permission-order.test.tsx` | 11-27 | `routes/session/index.tsx` renders `request={questions()[0]}` (and `permissions()[0]`) inside a non-keyed `<Show>`. Requests are sorted by id, so a newer root request becomes `[0]` while a subagent's is shown. The mounted `QuestionPrompt` keeps its old store (tab, answers, editing) and replies to the new request ID. In V2 mode `toV1Question` also builds new objects on every recompute. | **Port.** Keep the shown request id in a memo until it is answered, and key the `<Show>` so state resets only on a real change. **Strongest lead.** |
| `047d434aa2` (#40960) | 08-06 | `question.tsx` `reply()`/`reject()` and `permission.tsx` `reply()` are fire-and-forget (`void sdk...`). The prompt clears only on a `replied` event. If the request is gone (server restart, abort, a missed SSE event), Enter and Escape do nothing visible and the prompt stays. | **Port.** Await the reply; on 404 call `removeRequest`; on any other error show a toast. |
| `1e322a3a01` (#60365) | 11-03 | `question.tsx` `onMount` pushes `QUESTION_MODE` above an open dialog's `"modal"` mode (`ui/dialog.tsx:83`), so the dialog loses its keys and the question takes keys while hidden behind it. | **Port.** Enable the question bindings, or push the mode, only while the dialog stack is empty. Upstream adds an `active` accessor to `mode.push`. |
| `cb863b8ea5` (#45111) | 08-25 | Ctrl-C dismisses the active interaction (question, permission, autocomplete). We have no such escape hatch. | **Idea.** Different keymap API. |

For the web app question dock (`pages/session/composer/session-question-dock.tsx`), upstream's later dock (`session-question-dock-classic.tsx`) descends from ours. Its keyboard fixes are leads:

- `3347afd09b` (#58494, 10-23) "keyboard-first question dock". Its `question-keys.ts` is a pure key-to-intent function and ports almost verbatim. It ignores Enter and Escape during IME composition (`isComposing`/keyCode 229), swallows key repeat on Space and Enter, and adds digit picks and arrow movement. Our dock handles `Escape` and `mod+Enter` with neither guard.
- `929ab4252a` (#68008, 12-03) plus the arrival guard in the same file. Keys typed for the chat draft while a question appears are dropped until a pause or a click, including Cmd/Ctrl+Enter, which otherwise sends the question too. Ours submits on `mod+Enter` (line 333), so a draft being sent as a question arrives can answer it. **Idea.**
- `ca18a9d1fa` (#68029): Enter sends the typed custom answer, not the option under the pointer. `439402a1f4` (#67989): typing in the option list starts the custom answer. `8d55c0b8a0` (#67990): a typed answer is kept when another option is picked. `0145e023b7` (#67840): CSS `white-space` keeps line breaks in question text (one line in `question-prompt.css`, clean if the selector matches ours). All **idea**: different component, same UX holes worth checking.

## 1. Bug fixes that affect what we ship (ranked)

| # | Upstream (date) | What it fixes | Same bug in fork | Applies |
|---|---|---|---|---|
| 1 | `dd1418bd8d` #66685 (11-27) | Local MCP server stderr is read into debug logs. | **Yes, and worse.** `packages/opencode/src/mcp/index.ts:371` passes `stderr: "pipe"` and nothing reads it. Once the pipe fills, a chatty stdio server blocks on its next write and every call to it hangs. | **Idea** (upstream patches its own transport). Read `transport.stderr` into `log.debug`, or use `"ignore"`. |
| 2 | `270b872ce6` #67897 (12-02), resend rule from `41156adc08` #68053 | Treat HTTP 400 "No valid session ID" as a session expiry: reconnect, then resend once, but only when the server refused the call before running it. | **Yes.** SDK 1.29 reinitializes only on 404. After a remote server restarts, every `callTool` (`mcp/catalog.ts`, `tool/code-mode.ts`) fails while the status still reads connected. | **Idea**, through the existing replace path. |
| 3 | `4a9d84c65a` #68077 + `c270f54a00` #68079 (12-03) | When one parallel tool call is declined or fails, stop its siblings and settle the run as a user stop. | **Probably.** V1 `session/processor.ts` (around line 204) sets `ctx.blocked` on a reject but lets siblings run, so the turn waits on them. Same class as the 12-02 customer hang. | **Idea** (upstream is V2 `runner/step.ts`). Needs a V1-native change. |
| 4 | `3bc182ce54` #67895 (12-02), with part of `0081ffabb4` #66636 | A 401 after token refresh at connect time means needs_auth. | **Yes.** `connectRemote` `isAuthError` misses SDK 1.29's "Server returned 401 after successful authentication", so the user is never asked to sign in again. | **Port** (count `StreamableHTTPError` 401). |
| 5 | `eabc341b39` #67899 (12-03) + `b6eedbdcc2` #67902 (12-02) | Bounded retries for a failed first MCP start; revive a dropped server. | **Yes.** No retry anywhere. A server down at boot, or one whose connection closes, stays failed until `mcp connect` or a restart. Matters on headless workspace VMs. | **Idea** (built on McpLifecycle upstream). Copy the backoff (2 s x4, 6 tries); never retry needs_auth. |
| 6 | `32f694892e`, `047d434aa2`, `1e322a3a01` | Question and permission prompt fixes. | Yes. See the leads section above. | Port. |
| 7 | `b5823d1077` + `932a40cfd9` | Queued V2 prompts drawn in the TUI. | Yes. See the leads section above. | Port / idea. |
| 8 | `7badd5f1ff` #67243 (11-29) | 10 minute header timeout for Gemini and DeepSeek families, which can send no headers for minutes. | **Yes.** `packages/opencode/src/provider/provider.ts` (around line 1884) defaults every model to 300 s. The plugin's `config` hook may already override this for gateway traffic. | **Port** (choose the default from `model.family`). |
| 9 | `9290af2178` #67091 (11-29) | Serialize whole-file writes with edits on the same file. | **Yes.** V1 `edit.ts` takes a per-file lock; `write.ts` and `apply_patch.ts` do not, so parallel calls race. | **Port** (export the lock and wrap both). |
| 10 | `b4d81f04ad` #64868 (11-19) | Refuse to edit or patch a file that is not valid UTF-8, instead of rewriting bad bytes as U+FFFD. | **Yes.** V1 `util/bom.ts` `readFile` and V2 `core/src/tool/edit.ts` decode non-fatally. | **Port.** |
| 11 | `ca8a517814` #62249 (11-17) | grep keeps results when a matched line is not valid UTF-8 (ripgrep emits `bytes`). | **Yes.** `packages/core/src/ripgrep.ts` `RawMatch` accepts only `{text}`, so one binary-ish line fails the whole decode. Used by V1 and V2 grep. | **Near-clean** (identical schema block). |
| 12 | `f9503a47f7` #68075 (12-03), first half | A relay that repeats a tool-input start before any deltas no longer kills the step. | V2 only: `core/src/session/runner/publish-llm-event.ts:168` dies on "Duplicate tool input start". V1 (AI SDK) is unaffected. | **Port** of the guard. The settle-on-defect half is V2/upstream-only. |
| 13 | `fc30827099` #64532 (11-18) | Drop `PRAGMA wal_checkpoint(PASSIVE)` on database open. | Yes: `packages/core/src/database/database.ts:32`, used by V1 too. | **Clean** (one line). Upstream gives no reason; take it if startup with a large WAL is slow. |
| 14 | `3d321762ac` #62576 (11-17) | Ignore a corrupt cached project id (control characters in `.git/opencode`). | Yes: `packages/core/src/project.ts` `cached`. | **Clean** (one regex). |
| 15 | `99952796f1` #64929 (11-19) | Include a running tool's progress metadata when messages are read (reconnect). | Yes, for the V2 TUI after a reload. | **Port.** |
| 16 | `31a291bd03` #66819 (11-27) | Report a web-search MCP `isError` reply as an error. | **Partly.** `tool/mcp-websearch.ts` `parsePayload` ignores `isError`, so a quota message reaches the model as results. | **Port.** |
| 17 | `914d5e2b1b` #65855 (11-23) | TUI session list keeps the selection visible after a delete. | Yes (`ui/dialog-select.tsx`). | **Clean.** |
| 18 | `c2a6ce7c17` #65761 (11-23) | TUI config updates saved in order, so concurrent updates are not lost. | Probably (different `config/index.tsx` shape). | **Port.** |
| 19 | `1aeddc0dbc` #66127 (12-02) | Textarea keybindings reload live after a config change. | Yes (`packages/tui/src/keymap.tsx:229` binds once). | **Port** (opentui API differs). |
| 20 | `a386d7f6a5` / `f3a34aab9f` (11-28), `68c244f40b` (11-25), `0a297bf15d` (11-19) | Smaller fixes: a long grep line shows the text around the match; an added file keeps its final empty line in apply_patch; git diffs respect `autocrlf` and symlinks. | Yes for each (V1 `grep.ts:169`, `apply_patch.ts:80`, `git/index.ts` `cfg`). | **Port**, low priority. |

Checked and **not applicable** (the bug is absent, or the code is upstream-only):

- **MCP:** `a7fb0af6a3`, `120599d516`, `7050967481` (code), `70e8a0f6f3` (we already fall back to SSE), `650650ecd6`, `c94d53cee0`, `136583cb11`, `b79bab9157`, `2d938ac178`, `6d2cb07f17`, `c5341fe295`, `99bcd62897`, `6e2ed79282`. The last needs the SDK 2.4 resumability, so only the fail-fast idea carries over.
- **Session and provider:** `c8bf9d5823`, `60085922be`, `ad8858de43` (our compaction uses `tail_turns` and `select()`, so the bug is different), `0252a56e9d` and `8db8c7f366` and `73215c55eb` and `3b38f3aadd` and `58f0af713d` and `07965844a5` (all `packages/ai` internals; V1 uses the AI SDK), `3a3ad4de59`, `ce7b4252d8` (we have no `awaitPlugins`), `eed3c2b723`/`f8fc24ea5c` (the second reverts the first), `b5ae67aecb`, `9e65f320a0`, `7e1e0293f9`, `81e5d488bc`, `9ae270fe29`.
- **`0fad04b3d5` and `4c300d887d`:** our error middleware already returns a JSON 500 with a ref. A duplicate permission ID is latent: no fork route lets a caller set it.
- **Tools:** `6d1bcacf9b` (we use `replaceAll`); `d432a06b9c`, `5b287daab0`, `83fffc8b53`, `272b0c750e`, `c740f6dcb2` (upstream's background shell output store; we already cut long output head and tail); `38bd73789a`; `ecd2cf2f6f` (we already pass `--hidden`); `b3c1936a97`, `816d777495`, `4332e24fad`, `2396f7b972`, `68fd7dd6b3`, `d63a39e272`, `2c97d2de9b`.
- **TUI:** `ea8aa5b05e`, `8f8a9ae88d`, `1765c26657`, `18ff0717b3` (upstream's location-scoped data layer); `138cc9aedb` and `df6ccc7202` (cosmetic, or Rust CLI); `bdbccca1f3` (form-based question UI; reference only).

## 2. Security fixes

| # | Upstream (date) | What it fixes | Same bug in fork | Applies |
|---|---|---|---|---|
| 1 | `c6df401531` #66000 (11-24) | "Allow always" on webfetch saves the URL's site, not `*`. | **Yes.** V1 `packages/opencode/src/tool/webfetch.ts:42` `always: ["*"]` and V2 `packages/core/src/tool/webfetch.ts:176` `save: ["*"]`. Approving one URL permits every later fetch, which is a prompt-injection exfiltration path once a user clicks Always. | **Port** (copy the self-contained `Permission.site(url)` helper into both tools). |
| 2 | `c7d0d38027` #65899 (11-23) | A tool is hidden when a blanket deny is followed only by narrower denies. | **Yes.** V1 `permission/index.ts` `disabled()` and V2 `core/src/tool/registry.ts` `whollyDisabled` look only at the last matching rule. `{"*": "deny", "rm *": "deny"}` leaves bash offered, the model keeps calling it, and every call is denied. Matters to anyone locking a workspace agent down by config. | **Port** (`isActionDenied` reduce in both places). |
| 3 | `79bd2c6f11` #64626 (11-18) | File permission rules match without case on macOS. | Yes, but we deploy on Linux. | Skip unless a macOS deployment appears. |

Checked and not applicable:
- `291c51b704` (shell commands the scanner cannot analyze ask permission): built on upstream's new portable scanner. Our tree-sitter scanner has no "opaque" outcome, but it is worth rechecking that ours asks when parsing fails.
- `9fd74ebdb7`: our CLI does not log argv.
- `978ed6485d`, `eee4b519f1`, `e094ba1af7`, `1b994303fe`: machines, workerd, sandbox.
- `84e357e025`: `Permission.Policy`, upstream only.
- `0963c4a345`: upstream provider tables.
- `af54caef70`: automations.

## 3. Features worth having

| Upstream (date) | What it adds | Fork has it? | Applies |
|---|---|---|---|
| `3347afd09b` #58494 (10-23) | Keyboard-first web question dock with a pure `question-keys.ts` (IME-safe, repeat-safe). | No. | **Port** of the key function; the dock itself is an idea. Pairs with the open bug. |
| `45b5bd4694` #65505 (11-25) | Interrupting before the model answers puts the prompt back in the composer (TUI and app). | No. | **Idea** (TUI part in `component/prompt/index.tsx`). |
| `cb863b8ea5` #45111 (08-25) | Ctrl-C dismisses the active question, permission or menu. | No. | **Idea.** |
| `e04f8f0e6e` #67635 (12-02) | A plugin's `http.request` hook can answer a request itself (short-circuit the provider call). Useful to the Chipp plugin for gateway-side answers and test doubles. | No. Our V1 has `chat.headers`. | **Idea.** Upstream is V2 `model-request.ts`; would be a new V1 hook seam. |
| `c1d2d2eb62` #67051 (11-29) | `name` frontmatter in markdown agent files. | No. | **Port** (small). |
| `bda12b51d7` #65282 (11-20) | Negotiate the newest MCP protocol by default. | No (SDK 1.29). | Depends on the SDK upgrade; do it with an SDK bump, not alone. |
| `c9afad6206` #65136 (11-25) | Subagent session IDs survive compaction. | No. | V2/upstream-only (background compaction). |
| `5ad8bac230` #62756 + `d418ec4b7d` (11-30, 12-03) | MCP tools kept through dropped connections, reconnect on demand, always on. | No. | V2/upstream-only. Bug item 5 is the reachable subset. |
| `c46c0624b1`, `ea3f1adf94`, `0c00610c82` (12-01 to 12-03) | Durable tool calls and durable Code Mode `execute` that survive a server restart. | No. | V2/upstream-only (durable job store, psychoscript). The strongest reason for the eventual rebase. |
| `b8fe9ac67f` + `8e1c6a43a2` (11-20) | Opt-in SQLite full-text index of session history, plus `session_search`/`session_read` tools. | No. | V2/upstream-only as written; the FTS schema is portable as an idea. |
| `df79010bc6` + `32e5583491` (11-24, 11-27) | Load skills from MCP servers, asking once per version. | No. | V2/upstream-only (MCP pool). |

The fork already has its own versions of upstream's find in session (`9d4c5a57a8`) and Code Mode by default (`0c649b5877`). Do not take upstream's.

## What to take now

As separate commits, one fix per commit, each recorded in FORK_CHANGES.md under a "Selective upstream hardening (2026-12-03)" entry:

1. MCP stderr drain (`dd1418bd8d`). This is a real hang on any chatty stdio server.
2. Webfetch "Allow always" saves the site (`c6df401531`). Security.
3. Blanket-deny hides the tool (`c7d0d38027`). Security and wasted model steps.
4. MCP 400 session expiry: reconnect and resend once (`270b872ce6`, `41156adc08` rule), and 401 as needs_auth (`3bc182ce54`).
5. Write and apply_patch take the edit lock (`9290af2178`); non-UTF-8 guard for edits (`b4d81f04ad`); grep `bytes` matches (`ca8a517814`); corrupt project id (`3d321762ac`); `914d5e2b1b` (clean).
6. Give the question-prompt agent `32f694892e` (pin the shown request), `047d434aa2` (stale prompt on a failed reply) and `1e322a3a01` (dialog focus). Give the queue agent `b5823d1077` + `932a40cfd9`.

Next, as their own changes:
- stop sibling tools after a decline in V1 (`4a9d84c65a`/`c270f54a00`, a V1-native design);
- bounded MCP reconnect (`eabc341b39`/`b6eedbdcc2`);
- the Gemini and DeepSeek header timeout (`7badd5f1ff`), once we confirm the plugin does not already set it.

Everything else in the window is either absent here or V2/upstream-only and belongs to the rebase project.
