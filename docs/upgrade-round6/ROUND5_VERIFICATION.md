# Post-Round-5 Empirical Verification Report (`docs/upgrade-round5/`)

> **Workspace**: `/Users/djf/develop/CS/Aexus-Bot` (`v0.58.1` on `main`, `HEAD` `9d0e5fe` + working-tree Round 1–5 changes)
> **Verification Mode**: Strictly read-only empirical execution + direct source inspection + 6-domain parallel specialist adversarial audit (Security/Authz, Messaging/Bot-Bridge, Engines/Scheduler, Cloud/Tunnel/Migration, Persistence/Index/Packaging, Frontend/Web-Parity/A11y/Perf).
> **Environment**: Node.js `v24.16.0`, macOS (`arm64`), isolated temporary `AEXUS_BOT_HOME` per run, hidden windows (`AEXUS_BOT_HIDDEN=1`), headless Chromium (`--web`), zero billed model calls, zero modifications to `/Applications/Aexus Bot.app` or real user state.

---

## 1. Empirical Post-Round-5 Verification Results

### 1.1 Static, Build, Architecture, Docs, Slimming, Tunnel & Release Checks (`11/11 PASS`)

| Command | Result | Observed Output & Diagnostic Notes |
|---|---|---|
| `npm run typecheck` | **PASS (`rc=0`)** | `0` TypeScript errors (`tsc --noEmit -p tsconfig.json`). |
| `npm run build` | **PASS (`rc=0`)** | `electron-vite build` succeeded cleanly (`2.74s`). |
| `npm run build:web` | **PASS (`rc=0`)** | `vite build --config vite.web.config.ts` succeeded cleanly (`3.01s`). |
| `npm run build:server` | **PASS (`rc=0`)** | Bundled `out/main/daemon.js` + `asset-index-worker.js`, `library-search-worker.js`, `plugin-worker.js`, `message-index-worker.js` (`51ms`). |
| `npm run docs:managers -- --check` | **PASS (`rc=0`)** | Manager API & permission documentation aligned cleanly. |
| `node test/architecture-boundaries-test.mjs` | **PASS (`rc=0`)** | `957` files, `5145` edges, `cycles: []` (zero dependency cycles). |
| `node test/cli-contract-test.mjs` | **PASS (`rc=0`)** | CLI payloads & schema-owned routes match. |
| `npm run test:coverage` | **PASS (`rc=0`)** | Full coverage checks pass. |
| `npm run test:slimming` | **PASS (`rc=0`)** | All slimming sub-suites (`cli-contract`, `architecture-boundaries`, `slimming-domains`, `message-index`, `message-index-worker`, `slimming-read-model`, `api-documents`, `slimming-performance`) pass. |
| `python3 -m unittest discover -s Modules/Tunnel/tests -v` | **PASS (`rc=0`)** | All Tunnel Python unit tests (including `test_round5_tunnel_safety.py`, `5/5`) pass cleanly. |
| `npm run release:check -- --technical` | **PASS (`rc=0`)** | `1664` files checked, `0` failures, `0` warnings. |

---

### 1.2 Round 5 Seats 01–14 & Carried Seat 14 Suites (`22/22 PASS`)

All 13 new Round 5 suites (`seat-r5-01`..`13`, including `--web` runs for `12` & `13`), `seat-r4-10` (desktop & `--web`), `seat-21`, `seat-28` (desktop & `--web`), and `seat-29` (desktop & `--web`) ran in isolated temp `AEXUS_BOT_HOME` (`AEXUS_BOT_HIDDEN=1` / `--web`):

| Suite | Result | Duration | Verified Status |
|---|---|---|---|
| `test/seat-r5-01-workspace-storage-containment-test.mjs` | **PASS** | `1s` | Seat 01 landed (`R5-SEC-01`, `R5-SEC-02`, `R5-SEC-05`); residual cross-container edge found in `R6-SEC-01` / `R6-SEC-03`. |
| `test/seat-r5-02-card-create-authz-test.mjs` | **PASS** | `1s` | Seat 02 landed (`R5-SEC-03`, `R5-SEC-04`); container subdirectory gap captured in `R6-SEC-01`. |
| `test/seat-r5-03-claude-steer-task-lifecycle-test.mjs` | **PASS** | `1s` | Seat 03 landed (`R5-REL-01`, `R5-REL-03`, `R5-REL-06a`); residual clean `session:end` `lastFailedSteeredChats` edge captured in `R6-ENG-05`. |
| `test/seat-r5-04-bridge-watch-cdp-race-test.mjs` | **PASS** | `17s` | Seat 04 landed (`R5-REL-02`, `R5-REL-05`); minor focus-counter decrement ordering captured in `R6-REL-04`. |
| `test/seat-r5-05-direct-send-relay-worker-cleanup-test.mjs` | **PASS** | `2s` | Seat 05 landed (`R5-REL-04`, `R5-REL-07`, `R5-REL-08a`); two `R5-REL-04` gaps (sync enqueue dispatch + stale frozen snapshot) captured in `R6-REL-01`. |
| `test/seat-r5-06-rpc-stdin-codex-abort-test.mjs` | **PASS** | `2s` | Seat 06 landed (`R5-REL-06b`, `R5-REL-08b`); unguarded `client.notify` callers captured in `R6-ENG-04`. |
| `test/seat-r5-07-tunnel-symlink-promote-test.mjs` | **PASS** | `2s` | Seat 07 landed (`R5-TNL-01`..`05`, Python `R5-MIG-03`); `U+2028`/`U+2029` framing & pool HOL blocking captured in `R6-TNL-01`. |
| `test/seat-r5-08-migration-cleanup-test.mjs` | **PASS** | `4s` | Seat 08 landed (`R5-MIG-01`..`03`); `remoteError` regex mismatch & `stage === 'cleaning'` recovery bug captured in `R6-MIG-01`. |
| `test/seat-r5-09-index-upgrade-remote-reconcile-test.mjs` | **PASS** | `0s` | Seat 09 landed (`R5-IDX-01`..`03`); superseded `prepare()` cooldown edge captured in `R6-IDX-01`. |
| `test/seat-r5-10-persistence-dirty-throttle-test.mjs` | **PASS** | `3s` | Seat 10 landed (`R5-PER-01`..`04`); post-shutdown poll loop reopening `channels.sqlite` captured in `R6-PER-01`. |
| `test/seat-r5-11-packaging-installer-test.mjs` | **PASS** | `2s` | Seat 11 landed (`R5-PKG-01`..`03`) cleanly (`6/6` checks). |
| `test/seat-r5-12-web-transport-pdf-parity-test.mjs` (`desktop` & `--web`) | **PASS** | `12s` / `7s` | Seat 12 landed (`R5-UI-01..03`, `R5-UI-08`); residual `sessionStorage`/raw `fetch` & `external.open` sites captured in `R6-UI-01`, `R6-UI-02`. |
| `test/seat-r5-13-frontend-lifecycle-a11y-perf-test.mjs` (`desktop` & `--web`) | **PASS** | `4s` / `4s` | Seat 13 landed (`R5-UI-04..07`), **but introduced `R6-I18N-01`** (`Failed to save file` missing from `zh-CN.ts`) + inactive-tab flush gap (`R6-UI-04`). |
| `test/seat-r4-10-ui-parity-smoke-test.mjs` (`desktop` & `--web`) | **PASS** | `2s` / `2s` | Seat 14 (`R4-TST-03`) landed cleanly. |
| `test/seat-21-relay-and-board-engine-test.mjs` | **PASS** | `1s` | Seat 14 (`R5-TST-01`) fixed and passing. |
| `test/seat-28-webai-markdown-ui-test.mjs` (`desktop` & `--web`) | **PASS** | `6s` / `6s` | Seat 14 (`mkdirSync`) fixed and passing. |
| `test/seat-29-bots-channels-home-ui-test.mjs` (`desktop` & `--web`) | **PASS** | `5s` / `6s` | Seat 14 (`messages` + monochrome theme) fixed and passing. |

---

### 1.3 Round 1–4 Sweep & Canonical Core Checks (`1 Regression Found`)

| Sweep | Passed / Total | Exact Findings |
|---|---|---|
| **Round 1/2 Desktop (`seat-01`..`seat-30`)** | **42 / 42 PASS** | `seat-21`, `seat-28`, `seat-29` recovered; 0 failures. |
| **Round 1/2 `--web` (`seat-24`..`seat-30`)** | **8 / 8 PASS** | `seat-29 --web` recovered; 0 failures. |
| **Round 3 (`seat-r3-02`..`seat-r3-17`)** | **14 / 15 PASS** | **`seat-r3-17-palette-i18n-test.mjs` FAIL (`rc=1`)** — delegates to `node test/language-coverage-test.mjs`, failing on Round 5 Seat 13 regression (`R6-I18N-01`). |
| **Round 4 (`seat-r4-01`..`seat-r4-10`)** | **9 / 10 PASS** | **`seat-r4-08-a11y-theme-boundary-test.mjs` FAIL (`rc=1`)** — delegates to `node test/language-coverage-test.mjs`, failing on Round 5 Seat 13 regression (`R6-I18N-01`). |
| **Core Sample & `test:release-core`** | `message-wallpaper-core`, `chats-core`, `chats-skills-quickboard-core`, `direct-messages-core`, `channel-user-read-core` **PASS**; `test:release-core`: `94/152` PASS | **`language-coverage-test.mjs` FAIL** (`Missing translation: Failed to save file in src/renderer/src/components/FileWorkspace.tsx`, introduced by Round 5 Seat 13). The remaining `57` failures in `test:release-core` + `private-send-idempotency-core-test.mjs` are pre-existing `0.58.1` (`25d686e`) legacy test drift (`group add`, `team-view list`, `notebook.resources`, `state/sessions.json`). |

---

## 2. Stop-or-Continue Verdict: **CONTINUE (Round 6 — 14 Disjoint Seats)**

Round 5 delivered major progress across all 14 seats, but **stopping here is NOT justified**:
1. **Confirmed Round 5 Regression (`R6-I18N-01`)**: Round 5 Seat 13 added `uiText('Failed to save file')` to `FileWorkspace.tsx` and `LibraryFileInspector.tsx` without adding `'Failed to save file'` to `src/renderer/src/i18n/zh-CN.ts`, breaking `test/language-coverage-test.mjs`, `test/seat-r3-17-palette-i18n-test.mjs`, and `test/seat-r4-08-a11y-theme-boundary-test.mjs`.
2. **21 Verified Fresh/Residual Engineering Defects Across All 6 Subsystems**:
   - **Security (`R6-SEC-01..03`)**: Reserved container subdirectory binding (`groups/*`, `bot-channels/*`, `channels/*`, `shared/*`) in `workspaces.ts` & `employees-sessions.ts`; `capture.view` cross-scope disclosure (`view: 'group'` without membership check & `news`/missing `targetId` global employee `cwd` dump); `pluginWorkspace()` pre-auth symlink/existence oracle.
   - **Messaging & Delivery (`R6-REL-01..04`)**: Synchronous idle `mode: 'enqueue'` dispatch stranding `private-send-receipts` in `'dispatching'` + stale frozen `entry.delivery?.state` in `server-follow.ts` overwriting `'accepted'`/`'interrupted'` with `'failed'`; `bot-workers-watches.ts` skipping `'uncertain'`/`'sending'` reconciliation; `chat-group-store.ts` `saveChatMessagesAsync` overlapping-write leak; unbounded `GrokNativeDriver` / `DotNativeTransport` maps & `releaseFocusEmulation` counter order.
   - **Engines & Scheduler (`R6-ENG-01..06`)**: Crashed Codex background turn emitting `session:turn-end` before `host.onEnded` (`'completed'` false positive); `pi-client.ts` missing `onError` wedging `pi-runtime.ts` forever; `codex-native-connection.ts` `closeInternal` skipping `clearTimers()`/`closeExecutor()` when `closeWorkerProcesses` throws + pre-turn `abort()` skipping 2s `killTimer`; unguarded `client.notify` / `openClaudeWorker.steer()`; `runtime.ts:414-417` overwriting `lastFailedSteeredChats` on clean idle `session:end`; `scheduler/time.ts` DST window edge cases.
   - **Tunnel & Migration (`R6-TNL-01..02`, `R6-MIG-01`)**: `RemoteFiles` `readline` splitting JSON-RPC on `U+2028`/`U+2029` + missing `writableEnded` + pool HOL blocking + `resizeTerminal` guard; `agent_process.py` UTF-8 & Windows `os.execvpe`, `terminal.py` `OSError` reap, `remote.py` `cancel()` `OSError`; `channel-migration.ts` `remoteError` regex mismatch (`cleanup_pending=1` forever) & `stage==='cleaning'` recovery misclassification + `card-migrate.ts`/`asset-naming.ts` cleanup.
   - **Persistence & Indexing (`R6-PER-01`, `R6-IDX-01`)**: `conversation-attachments.ts` post-shutdown poll reopening `channels.sqlite` outside `runtime.lock`; `asset-index.ts` superseded `prepare()` penalizing healthy remote hosts for 5 minutes.
   - **Frontend Parity, A11y & CSS (`R6-UI-01..05`)**: 10 remaining `api.call('external.open', ...)` `--web` parity breaks; frozen/unguarded `sessionStorage('aexus-bot-client')` & raw `fetch()` bypassing WS `4000` rotation & `401` reset; nested `<button>` inside `[role="button"]`/`[role="option"]` & non-keyboard rows/reconnect pill; `FileWorkspace` multi-tab unmount/flush data loss; remaining raw `vh`/`100vh` CSS traps.
