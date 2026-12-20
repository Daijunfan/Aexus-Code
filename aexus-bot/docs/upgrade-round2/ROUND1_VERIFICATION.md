# Round 1 Implementation Verification Report (`docs/upgrade-14-seats/`)

> **Workspace**: `/Users/djf/develop/CS/Aexus-Bot` (`0.58.1` on `main`)
> **Verification Mode**: Strictly read-only empirical execution + code-grounded cross-audit against `docs/upgrade-14-seats/`.
> **Environment**: Node.js `v24.16.0`, macOS (`arm64`), isolated temp `AEXUS_BOT_HOME` per run, zero billed model calls, zero visible UI windows.

---

## 1. Empirical Baseline Build, Contract & Test Results

### 1.1 Core Build, Typecheck, Docs, Boundary & Release Checks

| # | Command | Result | Duration | Observed Output & Diagnostic Notes |
|---|---|---|---:|---|
| 1 | `npm run typecheck` | **PASS** (`rc=0`) | 11s | `tsc --noEmit -p tsconfig.json` exited clean |
| 2a | `npm run build` | **PASS** (`rc=0`) | 5s | `electron-vite build` succeeded (chunk size warnings: `index-*.js` 1,200.30 kB, `ChatsView-*.js` 684.15 kB) |
| 2b | `npm run build:web` | **PASS** (`rc=0`) | 3s | `vite build --config vite.web.config.ts` succeeded (`✓ built in 2.80s`) |
| 2c | `npm run build:server` | **PASS** (`rc=0`) | <1s | `esbuild` bundled `daemon.js` (4.5mb) + 3 workers (`asset-index-worker`, `message-index-worker`, `library-search-worker`) in 49ms |
| 3 | `npm run docs:managers -- --check` | **PASS** (`rc=0`) | <1s | `Verified Manager documentation and 582 CLI entries` |
| 4 | `node test/architecture-boundaries-test.mjs` | **PASS** (`rc=0`) | 1s | `{"after": {"files": 725, "edges": 4090, "cycles": []}}` |
| 5 | `node test/cli-contract-test.mjs` | **FAIL** (`rc=1`) | <1s | `ENOENT: no such file or directory, open '.../test/fixtures/cli-library-agent-cases.json'` (`test/cli-contract-test.mjs:9`) |
| 6 | `python3 -m unittest discover -s Modules/Tunnel/tests -v` | **PASS** (`rc=0`) | 5s | `Ran 27 tests in 4.693s` — 23 passed, 4 skipped (`RemoteTests` require `TUNNEL_LIVE=1`) |
| 7 | `npm run release:check -- --technical` | **PASS** (`rc=0`) | <1s | `filesChecked: 1664`, `failures: []`, `warnings: []`, `7` pending `redistributionReviews` (expected under `--technical`) |

### 1.2 Round 1 Seat Regression Suite (`test/seat-*.mjs`)

| Test File | Result | Duration | Notes |
|---|---|---:|---|
| `test/seat-01-group-delivery-test.mjs` | **PASS** (`rc=0`) | 1.63s | 6 suites (`CAT1-01..05, CAT1-15, CAT4-06, CAT4-09`) — *missed real engine crash path (`CAT1-03`)* |
| `test/seat-02-security-test.mjs` | **PASS** (`rc=0`) | 1.60s | 6 suites (`CAT2-04, CAT2-07, CAT2-09, CAT2-10, CAT6-12`) |
| `test/seat-03-security-web-test.mjs` | **PASS** (`rc=0`) | 0.51s | 8 groups (`CAT2-08, CAT6-11, CAT1-08, CAT4-09`) — *shallow `CAT2-02` probe* |
| `test/seat-04-cross-cloud-test.mjs` | **PASS** (`rc=0`) | 3.93s | Passed (`CAT3-07, CAT3-11..13, CAT3-15`) |
| *(missing)* `test/seat-05-*` / `Modules/Tunnel/tests/test_seat_05_*.py` | **MISSING** | — | Round 1 `SEAT-05` never implemented |
| `test/seat-06-persistence-perf-test.mjs` | **PASS** (`rc=0`) | 1.69s | 4 suites (`CAT4-02..04, CAT3-13`) |
| `test/seat-07-indexing-perf-test.mjs` | **PASS** (`rc=0`) | 0.76s | 4 groups (`CAT4-01, CAT4-07, CAT4-08`) |
| `test/seat-08-migration-and-workspaces-test.mjs` | **PASS** (`rc=0`) | 4.22s | 8 suites (`CAT6-10, CAT2-06, CAT3-03, CAT3-14`) |
| `test/seat-09-engines-and-scheduler-test.mjs` | **PASS** (`rc=0`) | 2.99s | 7 suites (`CAT1-02, CAT1-07, CAT6-08, CAT6-09`) |
| `test/seat-09-pi-cline-e2e-test.mjs` | **PASS** (`rc=0`) | 3.92s | 4 checks (Pi close-race + Cline ACP) |
| `test/seat-10-bot-bridge-and-workers-test.mjs` | **PASS** (`rc=0`) | 2.58s | 10 checks (`CAT1-13, CAT5-03, CAT6-03, CAT6-04, CAT6-06`) |
| `test/seat-11-chats-drivers-and-store-test.mjs` | **FAIL** (`rc=1`) | 5.30s | 4 checks passed; crashed at line 740 (`ReferenceError: getComputedStyle is not defined`) |
| `test/seat-12-channels-domains-and-cli-test.mjs` | **PASS** (`rc=0`) | 0.84s | 8 groups (`CAT2-06, CAT2-07, CAT3-04, CAT3-05, CAT5-05, CAT6-14, CAT6-16`) |
| `test/seat-13-renderer-core-perf-test.mjs` (desktop) | **PASS** (`rc=0`) | 13.20s | 5 checks (`CAT4-10, CAT1-01, CAT1-14`) with `AEXUS_BOT_HIDDEN=1` (no `AEXUS_BOT_HEADLESS=1`) |
| `test/seat-13-renderer-core-perf-test.mjs --web` | **PASS** (`rc=0`) | 13.72s | 5 checks (`CAT4-10, CAT1-01, CAT1-14`) in headless Chromium |
| *(missing)* `test/seat-14-*` | **MISSING** | — | Round 1 `SEAT-14` regression test was never created |

### 1.3 Root Causes of the Two Baseline Failures

1. **`test/cli-contract-test.mjs` (`ENOENT`)**:
   - `test/cli-contract-test.mjs:9` reads `test/fixtures/cli-library-agent-cases.json` and `test/fixtures/cli-notebook-agent-cases.json`. Neither fixture file exists under `test/fixtures/`. (Assigned to **Round 2 Seat 17**.)
2. **`test/seat-11-chats-drivers-and-store-test.mjs` (`ReferenceError: getComputedStyle is not defined`)**:
   - `src/main/chats/native/dom-snippets.ts:26` calls unqualified `const st = getComputedStyle(el)` inside `buildDomIsVisibleSnippet()`.
   - `test/seat-11-chats-drivers-and-store-test.mjs:731-735,747-754` executes `DOM_IS_VISIBLE_SNIPPET` inside `vm.runInNewContext(..., { window: { getComputedStyle: ... } })` where `window` is provided, not bare global `getComputedStyle`. Using `(typeof getComputedStyle === 'function' ? getComputedStyle : window.getComputedStyle)(el)` in `dom-snippets.ts:26` resolves the failure without modifying the read-only test. (Assigned to **Round 2 Seat 22**.)
3. **Environment Note (`test/seat-13-renderer-core-perf-test.mjs`)**:
   - `src/main/index.ts:697-700` skips `createWindow()` when `AEXUS_BOT_HEADLESS=1`, causing `app.firstWindow()` to time out. Hidden-window desktop UI verification MUST use `AEXUS_BOT_HIDDEN=1` (without `AEXUS_BOT_HEADLESS=1`) so `BrowserWindow` is created offscreen/hidden and verified `!w.visible && !w.focused`.

---

## 2. Seat-by-Seat Round 1 Audit (`SEAT-01`..`SEAT-14`)

| R1 Seat | Overall Verdict | Landed Properly | Missed / Partial / Regressed | Round 2 Routing |
|---|---|---|---|---|
| **R1 `SEAT-01`** (Group Delivery & Sessions) | **Partial + Critical Regression** | `CAT1-04` (mostly), `CAT1-05` (mostly), `CAT1-15`, `CAT4-06` (group), `CAT4-09` (`runtime.ts`) | **Regression (`CAT1-03`+`CAT1-01`)**: `runtime.ts:325-333` locks delivery to `'failed'` on `session:error` before `host.onEnded()` -> `evictEndedSession` sends `'interrupted'`, which `delivery.ts:7` drops (`taskId`/`deliveredAt`/`readAt` already stamped -> non-retryable). Also `CAT1-01` pre-stamps `taskId` on `session:turn-start` & `deliveredAt`/`readAt` synchronously before async failures; `steerMessage` skips `isAlive`; `chat-group-store.ts:533` counts 0-work relays; `chat-groups.ts:394` drops `user-and-author` silently. | **R2 Seat 06** (+ **R2 Seats 07, 08**) |
| **R1 `SEAT-02`** (Security & Governance) | **Partial** | `CAT2-07` (`canReadHostCredentials`), `CAT2-10` (`host-access.ts` dual lock), `CAT6-12` (`removeEmployees`), `CAT2-03` (`team-governance` mostly) | `CAT2-01`: `conversation.download-local` (`conversation-attachments.ts:185-191`) bypasses `assertSafeLocalDestination`; denylist misses `~/.zshrc`, `~/.zshenv`, `~/.bash_profile`, `~/Library/LaunchAgents`. `CAT2-04`: `directoryGrants` drops `paths` for `mode: 'targets'`; `executorEmployeeId` check skips when `actorEmployeeId === undefined`; `storageRestore` skips group membership recheck. `CAT2-09`: Seatbelt only blocks `localhost:5151`, allows reading `~/.zsh_history`/`~/.gitconfig`/`~/Documents`/`~/.codex`/`~/.claude`, leaves `APP_HOME/agent-access/<id>` writable, breaks when `cwdReal === '/'`. | **R2 Seat 01** (+ **R2 Seat 13**) |
| **R1 `SEAT-03`** (Path Guard, Plugin Sandbox, IPC, Web) | **Critical Security Gap (`CAT2-02`)** | `CAT1-08` & `CAT4-09` (`web/server.ts`, `index.ts`), `CAT2-01` (`ui.screenshot`), `CAT2-05`/`06` (`path-guard.ts`, `files.ts`), `CAT2-08`, `CAT6-11`, `CAT2-10` (`plugins/access.ts`) | **Incomplete `CAT2-02`**: `plugins/runtime.ts:223-228` uses in-process `vm.compileFunction` (trivially escapable via `globalThis.process.getBuiltinModule`); `runtime.ts:112-118,147-152` skips `lstat` realpath check; `registry.ts:93-101` hashes only 5 files; `core/dispatch/port.ts:32-116` permits `terminal.open`, `host.exec`, `session.send` via `hostCommands` & ignores `args.employee`. `CAT2-07`: `session.list`/`info`/`snapshot` leak `currentTask.delegation.credentialHash` & `globalGrantId`. | **R2 Seat 02**, **R2 Seat 03**, **R2 Seat 04**, **R2 Seat 06**, **R2 Seat 17** |
| **R1 `SEAT-04`** (Cross-Cloud Node) | **Mostly Done** | `CAT2-06`, `CAT2-07`, `CAT3-01`, `CAT3-02`, `CAT3-04`, `CAT3-06`, `CAT3-07` (Node), `CAT3-11` (Node), `CAT3-12` (Node), `CAT3-13` (Node), `CAT3-15` (Node) | Active RPC mismatch with unimplemented `SEAT-05`; `cloudHostFingerprints` crashes on malformed `ssh-keyscan` lines & bracketed IPv6; `windowsTerminal` drops SSH hardening flags & quotes; `uploads.ts` lacks SHA-256 & `O_NOFOLLOW`; `employee-workspace-removal.ts` `homedir()` ancestor gap. | **R2 Seat 10** |
| **R1 `SEAT-05`** (Python Tunnel) | **0% Implemented (FAIL)** | *None* (`git status --short -- Modules/Tunnel` empty) | All 9 findings (`CAT2-05`, `CAT2-10`, `CAT3-07`, `CAT3-09`, `CAT3-10`, `CAT3-11`, `CAT3-13`, `CAT3-14`, `CAT3-15`) + `INTERFACE_CONTRACTS.md §4.12` + `test_seat_05_*.py` completely missing. Active RPC mismatches on `migration_stream.do_promote` (`promotedEntries`) and `workspace_files` (`remove-directory` symlink root / `.aexus-bot-tmp-*` / `copy-read` `modifiedAt`). | **R2 Seat 11** |
| **R1 `SEAT-06`** (Core Persistence, DM, Messenger) | **Partial** | `CAT3-13` (`newsMessage` files), `CAT4-02` (`storeChanges()`, `ui-preferences.json`), `CAT4-03` (`readOnly`, `WeakMap`), `CAT4-04` (`read(true)`), `CAT4-05` (`read-cache`, `atomic-file`) | `137` mutable `readStore()` callers remain; `readStoreReadOnly()` lacks tick-scoped stat memo; `store.ts:576` `sessions.json` lacks `.previous` fallback; `history-writer.ts:93-107` drops `schedule(id)` when older rename lands after sync write; `direct-messages.ts` & `messenger.ts` async lost-update races; `sourceAvailabilityLookup` misses nested deletions; `messenger.draft` sync clone per keystroke. | **R2 Seat 05** (+ per-seat `readStoreReadOnly()` migration) |
| **R1 `SEAT-07`** (Search & Indexing Workers) | **Mostly Done** | `CAT4-01` (`library-search-worker.ts` + bundling), `CAT4-07`, `CAT4-08` (partial) | `library-search-worker.ts:176-236` & `search-index.ts:149-209` DDL recreation lacks `BEGIN IMMEDIATE`; `asset-index.ts` never `ref()`s during pending requests; `hub-search.ts` drops `AbortSignal` on `messenger.search`; `message-index.ts` stringifies full `preferences`; `assets.ts:cloudDocuments` N+1 SQLite + `existsSync`. | **R2 Seat 14**, **R2 Seat 15** |
| **R1 `SEAT-08`** (Migrations & Workspaces) | **Partial** | `CAT5-04` (`migration-job.ts`), `CAT2-05` (Node), `CAT2-06`, `CAT3-03`, `CAT3-05`, `CAT3-08`, `CAT3-15` | `CAT6-10` incomplete: `channels.ts:1170` does not await `cancelChannelMigrationAndWait`; `CAT3-14`: remote `preserveTrash` skips dirs, collides with active files, leaves phantom dirs, over-broad rollback; `migration-job.ts:252` `findIdempotent` key mismatch; critical net-new `channel-migration` remote scan silent swallow & `storage-migration` missing `detached: true`/`windowsHide: true`. | **R2 Seat 12**, **R2 Seat 13**, **R2 Seat 16** |
| **R1 `SEAT-09`** (Engines & Scheduler) | **Partial + Regression Link** | `CAT1-06`, `CAT1-07`, `CAT5-05` (`jsonl-rpc-client.ts`), `CAT6-08` (send), `CAT6-09` | **Crash settlement link (`CAT1-03`)**: runtimes emit `session:error` before `onEnded`. `claude-runtime.ts:358-365` steer vs `result` race; `codex-runtime.ts:176` idle death blindspot; `pi-client.ts:67` emits `process_error` on clean `close()`; `worker-runtime.ts` `steer` lacks `!dead`/`alive()`; `codex-discussion.ts:50` lacks `detached: true`; `jsonl-rpc-client.ts` unbounded line buffer; `scheduler/service.ts` 1,085 LOC. | **R2 Seat 07**, **R2 Seat 08**, **R2 Seat 09** |
| **R1 `SEAT-10`** (Bot-Bridge & Extension) | **Mostly Done** | `CAT1-08`..`13`, `CAT6-03`..`06`, `watch-loop.ts`, `dom-to-markdown.js`, `isUsingIsolatedTestHome()` | `electron-host.ts` still **2,852 LOC** (unsplit); `ExtensionBridgeServer` loopback WS unauthenticated + Chrome ext `"https://*/*"` (`R2-SEC-01`); `grok-bot-native` unbounded `knownIdSet`. | **R2 Seat 18**, **R2 Seat 19**, **R2 Seat 20** |
| **R1 `SEAT-11`** (Chats Native & Relay) | **Mostly Done (1 test break)** | `CAT4-05`, `CAT6-01`, `CAT6-02`, `PROVIDER_SYNC_CONFIG`, `interactive-action.ts`, `chatgpt-*`/`gemini-*` splits | `dom-snippets.ts:26` breaks `test/seat-11-chats-drivers-and-store-test.mjs` (`getComputedStyle`); `grok-driver.ts` still **2,336 LOC**; `RelayEngine.syncChromeAuth` serial + inline `deepseek:pool`. | **R2 Seat 21**, **R2 Seat 22**, **R2 Seat 23** |
| **R1 `SEAT-12`** (Channels, Domains, CLI) | **Mostly Done** | `CAT2-06`, `CAT2-07`, `CAT3-04`, `CAT3-05`, `CAT5-05` (`582` CLI entries verified), `CAT6-13`..`16` | `assets.ts:130` missed `CAT4-06` batching; `channels.ts:1170` unwired cancel; `notion-connector.ts` SSRF/timeout; `channel-ingress.ts` missing timeouts/rate limit; `command-inputs.cjs:46` unguarded `jsonArgument`; `bin/agents` legacy switch; `domains/cloud-hosts.ts` duplicate SQL. | **R2 Seat 10**, **R2 Seat 15**, **R2 Seat 16**, **R2 Seat 17** |
| **R1 `SEAT-13`** (Renderer Core & Chat) | **Done** | `CAT1-01` (`MessageReceipt.tsx`), `CAT1-14`, `CAT4-10` (`appStore.ts`, `App.tsx`, `useCatalog`, `useMessenger`, `QuoteSelection`, `useMessageChrome`, `RichMessageText`) | Minor: `useEmployeeById` (`appStore.ts:531-537`) inline closures without `useCallback`; `App.tsx` (1,385 LOC) still keeps `*Host` `useStoreSnapshot()` wrappers for 6 unmigrated Seat-14 views; `PrivateConversation.tsx` (**1,862 LOC**) & `GroupConversationCore.tsx` (**1,548 LOC**). | **R2 Seat 24**, **R2 Seat 25** |
| **R1 `SEAT-14`** (Renderer Monoliths & Grids) | **~50% Partial (No Test)** | `CAT4-10` (`WebAiTranscript`, `useWebAiSessions`, `BotChannelConversation` virtualization), `CAT6-17` (`coverImageObserver`, `StorageMigrationModal`, `useChatsBoard`), `CAT6-18`, partial splits of **4 files** (`LibraryView.tsx` 2,801 -> **574**, `SettingsSchedulesView.tsx` 1,233 -> **846**, `CloneEmployeeForm.tsx` 1,198 -> **705**, `StorageMigrationModal.tsx` 1,105 -> **773**) + `WebAiSubpage` / `GlobalCommandPalette` | **Missing `test/seat-14-*.mjs`**; **3 target monoliths untouched** (`SettingsPanel.tsx` **1,389**, `ChannelNewsCard.tsx` **1,245**, `HomeView.tsx` **1,134**); `useLibraryQuery.ts` (**1,351**), `BoardSubpage.tsx` (**2,275**), `useChatsBoard.ts` (**1,977**), `BotChannelConversation.tsx` (**1,514**), `BoardOverlays.tsx` (**1,477**), `WebAiCapabilityDock.tsx` (**1,789**), `WebAiTranscript.tsx` (**1,707**), and `useWebAiSubpageController.tsx` (**1,006**) still >1,000 LOC; **6 views still drill `store: Store`**; `Library*` `mode === 'root'` unvirtualized + dead hint types. | **R2 Seats 26, 27, 28, 29, 30** |

---

## 3. Critical Cross-Seat Interactions Exposed by Round 1 Verification

1. **Engine Crash -> Delivery Permanent Lockout (`R1 SEAT-01` + `R1 SEAT-09` -> `R2 Seats 06, 07, 08`)**:
   - `test/seat-01-group-delivery-test.mjs:360-364` mutated `session.ended = true` directly, bypassing the real engine crash sequence (`session:error` -> `host.onEnded()`).
   - `test/seat-09-engines-and-scheduler-test.mjs:370-376` mocked `host.onEnded` without checking `chat-groups.ts` delivery state.
   - Round 2 fixes both the protocol/settlement order (`INTERFACE_CONTRACTS.md §2`) and adds a real end-to-end process crash test in `Seat 06`.
2. **Node <-> Python Migration & Tunnel Protocol Drift (`R1 SEAT-04` + `R1 SEAT-08` vs `R1 SEAT-05` -> `R2 Seats 10, 11, 12, 13`)**:
   - `storage-migration.ts:743` expects `promotedEntries` from `migration_stream.py:do_promote`; `uploads.ts:110` checks `chunk.modifiedAt` from `workspace_files.py:copy-read`; `employee-workspace-removal.ts:107-141` sends `allowRoot: true` for symlinked/root workspaces; `remote.py:174` leaves `.aexus-bot-tmp-*` blocking `rmdir`. Implementing `R2 Seat 11` (`Wave 1`) alongside `R2 Seats 10/12/13` (`Wave 2`) closes all 4 mismatches (`INTERFACE_CONTRACTS.md §7`).
3. **Plugin Sandbox & `hostCommands` Illusion (`R1 SEAT-03` -> `R2 Seats 02, 14`)**:
   - `test/seat-03-security-web-test.mjs:395-401` only checked blocked `require('node:child_process')` inside `vm.compileFunction`, missing `globalThis.process.getBuiltinModule('child_process')` and `hostCommands` escalation. Round 2 replaces `vm.compileFunction` with out-of-process `plugin-worker.ts` + full-package digests + strict `hostCommands` allowlist (`INTERFACE_CONTRACTS.md §4`).
