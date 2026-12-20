# Aexus-Bot Round 4 Empirical Audit & Round 5 14-Seat Upgrade Plan

> **Repository**: `/Users/djf/develop/CS/Aexus-Bot` (`v0.58.1`, `main` branch, `HEAD` `9d0e5fe`)
> **Scope**: Strictly **`Aexus-Bot` only** — ZERO `Aexus-Code`, `Work`, or `Build` cross-product integrations. Preserve all existing user data, workspaces, `nativeSessionRefs`, employee engines, and team/employee identities.
> **Authoring Mode**: Strictly **design-only / audit-only** — zero runtime source code, existing tests, or build configs were modified in producing this plan.

---

## 1. Executive Summary

### 1.1 Empirical Post-Round-4 Verification Outcomes (`docs/upgrade-round4/`)

Independent read-only verification against the post-Round-4 `/Users/djf/develop/CS/Aexus-Bot` worktree established:

1. **Static & Core Checks (`11/11 PASS`)**:
   - `npm run typecheck` (`0` TS errors, `noUnusedLocals: true`), `npm run build`, `npm run build:web`, `npm run build:server`, `npm run docs:managers -- --check` (`582` entries), `node test/architecture-boundaries-test.mjs` (`cycles: []`), `node test/cli-contract-test.mjs` (`849` payloads / `499` routes), `npm run test:coverage`, `npm run test:slimming`, `npm run release:check -- --technical`, and `python3 -m unittest discover -s Modules/Tunnel/tests -v` ALL pass.
2. **Round 4 Seats 01–09 Landed & Verified**:
   - Source patches for Round 4 Seats 01–09 are verified landed in `main`.
   - `test/seat-r4-01-*.mjs` through `test/seat-r4-09-*.mjs` (`9/9`), `test/chats-core-test.mjs`, `test/chats-skills-quickboard-core-test.mjs`, `test/seat-05-persistence-atomic-test.mjs`, and `test/seat-28-webai-markdown-ui-test.mjs` (desktop & `--web`) ALL PASS.
3. **Round 4 Incomplete Item & Regression**:
   - **Missing Round 4 Seat 10 (`R4-TST-03`)**: `test/seat-29-bots-channels-home-ui-test.mjs` (desktop & `--web`) still FAILS at `:735` (expects legacy `news` -> `.channel-conversation` and `theme: 'sage'`, whereas `0.58.1` redirects `news` -> `messages` and derives `dataset.theme` `'black' | 'white'` from `shellTheme`), `test/seat-28-webai-markdown-ui-test.mjs:817` still lacks `fs.mkdirSync(out, { recursive: true })`, and `test/seat-r4-10-ui-parity-smoke-test.mjs` was never created.
   - **Seat 06 Test Assertion Regression (`R5-TST-01`)**: `test/seat-21-relay-and-board-engine-test.mjs` FAILS at `:220` (`:221`, `:237`) because `buildViewIife` in `src/main/chats/relay-auth.ts` causes `esbuild` to compile `'userToken'` into `"userToken"`, whereas `seat-21` checks `c.script.includes("localStorage.setItem('userToken'")`.
4. **Round 1–3 Sweeps & Pre-Existing `0.58.1` Drift**:
   - `15/15` Round 3 suites pass; `40/42` Round 1/2 Desktop suites pass (only `seat-21` and `seat-29` fail); `7/8` `--web` suites pass (only `seat-29 --web` fails).
   - Pre-existing `0.58.1` legacy test drift (`governor-test.mjs`, `web-server-test.mjs`, `web-ui-test.mjs`, `cloud-hosts-test.mjs`, `cloud-migration-test.mjs` failing on `group.add` / `mission.summary` removed in `0.58.1` `25d686e`) is clearly separated from Round 4.
5. **Fresh Adversarial Audit Findings Requiring Round 5 (`R5-*` + carried `R4-TST-03`)**:
   - **Security (`R5-SEC-01..05`)**: Secretary -> Operator escalation & `APP_HOME` R/W via `workspaceContext` + `localDirectory(..., Boolean(args.id))`; unvalidated `prepareGroupStorage` (`chat.create`) exposing `APP_HOME` / `control.token` to ordinary employees; Governor `isolated` -> `trusted` sandbox escape & sensitive local paths in `card.create` (`isGlobal` instead of `isAppAdministrator`); missing `hostRights` write check in `card.create`; incomplete `assertSafePluginWorkspace` path filtering (`SENSITIVE_HOME_REL_PATHS` & extra `APP_HOME` subdirs).
   - **Runtime, Messaging, Engines & Bridge (`R5-REL-01..08`)**: Premature `claude-runtime.ts` `steer()` resolution falsely marking steered group messages `completed` & leaking orphaned turns; `dot-native-watch.ts` `removeAllListeners()` before `sock.close()` crashing on `CONNECTING` `ws`; `sessions.ts` / `runtime.ts` never clearing `s.currentTask` on normal turn completion/failure/interruption (corrupting idle-exit status & slash-command tracking); `server-follow.ts` / `private-send-receipts.ts` `direct.send` stuck `'preparing'`, `'interrupted'` -> `'failed'` overwrite, & receipt ledger divergence; `electron-host-fetch.ts` / `electron-host-views.ts` concurrent `withTransientFocusEmulation` detaching CDP during `installNetworkTap`; unhandled promise rejections on `claude-runtime` outer `try/finally` and `jsonl-rpc-client` / `pi-client` stdin teardown; `relay-dispatch.ts` `activeRuns`/`runBuffers` leak on `appendRound`/`updateRound` failure; `native-worker-state.ts` uncancelled timers & `codex-runtime.ts` / `codex-discussion.ts` missing `AbortSignal` on close.
   - **Tunnel, Migration, Indexing, Persistence & Packaging (`R5-TNL-*`, `R5-MIG-*`, `R5-IDX-*`, `R5-PER-*`, `R5-PKG-*`)**: `remote.py` pre-resolving `config["directory"]` defeating `root_is_symlink` (`remove-directory allowRoot=True` deletes symlink target); remote `channel-promote-stage` `bind` mode silent data loss & no conflict preflight/rollback; non-atomic `workspace_files.py` `write` + `create=True` TOCTOU; Windows SSH PowerShell single-quote `$HOME`/`$env:APPDATA` bug; `card-migrate.ts` stale `nativeConfigRoot`, `channel-migration.ts` remote staging cleanup leak, `directory-migration.ts` brittle rollback; `message-index.ts` `:memory:` -> SQLite upgrade dropping `channel:*` ephemeral rows without clearing `syncedVersions`; `asset-index.ts` `remotePending` epoch race & `asset-index-worker.ts` missing remote deletion reconciliation; `channel-persistence.ts` `LIMIT 1000` `channel_user_reads` truncation & composite-PK full-table rewrite; `conversation-uploads.ts`/`attachments.ts` 10x/sec `fsyncSync` stalls; `assets.ts` sync event-loop blocking; `package-desktop.mjs` skipping Mach-O signing on non-`--development` `dist:mac`; `install-app.mjs` missing ASAR `node` daemons, stale `lsregister` for replaced apps, and symlinked `--source`; `package-server.mjs` omitting `resources/news-briefing`.
   - **Frontend Parity, Lifecycle, A11y & Perf (`R5-UI-01..08`)**: Unintercepted/middle-click-bypassed `<a target="_blank">` in `LibraryQuickLookSidebar.tsx` & `LibraryFilePreviewMarkdown.tsx`; `"Open in Finder"` exposed in `--web` on `EmployeeWorkbench.tsx` & `ConversationWorkspace.tsx`; `web/transport.ts` `4000` reconnect loop, `probeAndConnect` blind reconnect, `logoutWeb` ordering trap, & `LibraryDocumentViewer.tsx` `401` bypass; raw `100vh` & unguarded `localStorage`/`sessionStorage`; `useBoardComposerController.ts` frozen `clientId` & cross-board async restore corruption; `LibraryFileInspector.tsx` & `FileWorkspace.tsx` swallowed save failures + `disabled` focus drop (`LibraryFilePreviewBody.tsx`); `EmployeeTerminal.tsx` uncancelled retry timer; `LibrarySidebar.tsx` & `FileWorkspace.tsx` / `workbench.css` missing `inert` + `:focus-within` ghost actions; `BoardHeaderSubbars.tsx` nested buttons in `role="button"`; `ShortcutCheatsheetModal.tsx` dual focus-restore & duplicate keys; `LibraryDocumentViewer.tsx` unbounded PDF `<canvas>` GPU retention; unvirtualized `ChannelPostFeed.tsx`; `BoardCanvasGrid.tsx` repeated `TreeWalker` highlight scans.

### 1.2 Why **14 Parallel Seats (`01`–`14`)** Is Optimal (`<= 15` Worker Cap)

All findings across security, runtime/engines/bridge, Tunnel/migration, indexing/persistence, packaging/installer, frontend parity/perf, and carried Round 4 test fixes partition cleanly into **14 strictly disjoint seats** (under the 15-worker ceiling) with **0 file overlaps** and **1-shot simultaneous execution (`01`→`14` all at once, zero manual waves)**.

---

## 2. Directory Guide

```text
docs/upgrade-round5/
├── README.md                  # This file: Round 4 summary, 14-seat matrix, non-overlap/install rules & verification suite
├── ROUND4_VERIFICATION.md     # Complete empirical post-Round-4 verification report (11/11 static, R4 01-09, missing Seat 10, Seat 06 reg, legacy drift)
├── AUDIT_REPORT.md            # Complete R5-* + carried R4-TST-03 finding catalog with exact files, lines, symbols, root causes & owners
├── INTERFACE_CONTRACTS.md     # Frozen cross-seat contracts (§1–§9) enabling safe 1-shot simultaneous dispatch
├── WORKER_PROMPT.md           # Single self-contained editable Chinese worker prompt ending with `席位号：01-14`
└── seats/
    └── SEAT-01.md .. SEAT-14.md  # Disjoint per-seat execution specs (`Seat 01`..`Seat 14`)
```

---

## 3. Complete 14-Seat Summary Matrix (`0` Overlaps Verified)

| Seat | Title | Findings | Exact Writable Files (Disjoint) | Primary Verification |
|---|---|---|---|---|
| **01** | Workspace, Group, Channel & Plugin Storage Containment | `R5-SEC-01`, `R5-SEC-02`, `R5-SEC-05` | `src/main/workspaces.ts`, `src/main/domains/shared-helpers.ts`, `src/main/group-storage.ts`, `src/main/channel-storage.ts`, `src/main/plugins/runtime.ts`, `test/seat-r5-01-workspace-storage-containment-test.mjs` *(new)* | `npm run typecheck && npm run build:server && node test/architecture-boundaries-test.mjs && node test/seat-r4-01-governor-authz-test.mjs && node test/seat-r4-02-plugin-caller-workspace-test.mjs && node test/seat-r5-01-workspace-storage-containment-test.mjs` |
| **02** | `card.create` Isolation Inheritance & Cloud `hostRights` Authz | `R5-SEC-03`, `R5-SEC-04` | `src/main/domains/employees-sessions.ts`, `test/seat-r5-02-card-create-authz-test.mjs` *(new)* | `npm run typecheck && node test/architecture-boundaries-test.mjs && node test/seat-01-r2-authz-governance-test.mjs && node test/seat-r4-01-governor-authz-test.mjs && node test/seat-r5-02-card-create-authz-test.mjs` |
| **03** | Claude `steer()` Confirmation & `currentTask` Lifecycle | `R5-REL-01`, `R5-REL-03`, `R5-REL-06a` | `src/main/engines/claude-runtime.ts`, `src/main/sessions.ts`, `src/main/runtime.ts`, `test/seat-r5-03-claude-steer-task-lifecycle-test.mjs` *(new)* | `npm run typecheck && node test/architecture-boundaries-test.mjs && node test/seat-01-group-delivery-test.mjs && node test/seat-06-r2-group-delivery-crash-test.mjs && node test/seat-09-r2-scheduler-monitors-test.mjs && node test/seat-r5-03-claude-steer-task-lifecycle-test.mjs` |
| **04** | Bot Bridge WS Close Crash & CDP Debugger Race | `R5-REL-02`, `R5-REL-05` | `src/main/bot-bridge/dot-native-watch.ts`, `src/main/bot-bridge/electron-host-fetch.ts`, `src/main/bot-bridge/electron-host-views.ts`, `test/seat-r5-04-bridge-watch-cdp-race-test.mjs` *(new)* | `npm run typecheck && npm run build && node test/seat-20-electron-host-and-native-bots-test.mjs && node test/seat-r4-04-tap-teardown-test.mjs && node test/seat-r5-04-bridge-watch-cdp-race-test.mjs` |
| **05** | Direct Send Receipts, Relay Leak & Native Worker Timer Cleanup | `R5-REL-04`, `R5-REL-07`, `R5-REL-08a` | `src/main/server-follow.ts`, `src/main/private-send-receipts.ts`, `src/main/chats/relay-dispatch.ts`, `src/main/native-worker-state.ts`, `test/seat-r5-05-direct-send-relay-worker-cleanup-test.mjs` *(new)* | `npm run typecheck && node test/chats-core-test.mjs && node test/chats-skills-quickboard-core-test.mjs && node test/direct-messages-core-test.mjs && node test/private-send-idempotency-core-test.mjs && node test/seat-10-bot-bridge-and-workers-test.mjs && node test/seat-r5-05-direct-send-relay-worker-cleanup-test.mjs` |
| **06** | JSONL RPC Stdin Teardown & Codex Discussion AbortSignal | `R5-REL-06b`, `R5-REL-08b` | `src/main/engines/jsonl-rpc-client.ts`, `src/main/engines/pi-client.ts`, `src/main/engines/codex-runtime.ts`, `src/main/engines/codex-discussion.ts`, `test/seat-r5-06-rpc-stdin-codex-abort-test.mjs` *(new)* | `npm run typecheck && node test/seat-08-r2-codex-isolation-test.mjs && node test/seat-r3-09-codex-split-test.mjs && node test/seat-r4-05-codex-connect-race-test.mjs && node test/seat-r5-06-rpc-stdin-codex-abort-test.mjs` |
| **07** | Tunnel Symlink Safety, Remote Promote, Atomic Write & Win PATH | `R5-TNL-01`..`05` | `Modules/Tunnel/remote.py`, `Modules/Tunnel/workspace_files.py`, `Modules/Tunnel/workspace_transfer.py`, `Modules/Tunnel/native_executor.py`, `Modules/Tunnel/agent_process.py`, `src/main/employee-workspace-removal.ts`, `Modules/Tunnel/tests/test_round5_tunnel_safety.py` *(new)*, `test/seat-r5-07-tunnel-symlink-promote-test.mjs` *(new)* | `npm run typecheck && python3 -m unittest discover -s Modules/Tunnel/tests -v && node test/seat-08-migration-and-workspaces-test.mjs && node test/seat-10-r2-cross-cloud-transfers-test.mjs && node test/seat-r5-07-tunnel-symlink-promote-test.mjs` |
| **08** | Migration State, Remote Stage Cleanup & Rollback Hardening | `R5-MIG-01`..`03` | `src/main/card-migrate.ts`, `src/main/channel-migration.ts`, `src/main/directory-migration.ts`, `test/seat-r5-08-migration-cleanup-test.mjs` *(new)* | `npm run typecheck && node test/architecture-boundaries-test.mjs && node test/seat-12-migration-and-cloning-test.mjs && node test/seat-13-channel-migration-and-workspaces-test.mjs && node test/seat-r5-08-migration-cleanup-test.mjs` |
| **09** | Message Index Upgrade & Remote Asset Reconciliation | `R5-IDX-01`..`03` | `src/main/message-index.ts`, `src/main/message-index-client.ts`, `src/main/asset-index.ts`, `src/main/asset-index-worker.ts`, `test/seat-r5-09-index-upgrade-remote-reconcile-test.mjs` *(new)* | `npm run typecheck && npm run build:server && node test/seat-07-indexing-perf-test.mjs && node test/seat-14-search-and-indexing-test.mjs && node test/seat-r5-09-index-upgrade-remote-reconcile-test.mjs` |
| **10** | Channel Persistence Dirty Tracking, Upload Throttling & `assets.ts` Perf | `R5-PER-01`..`04` | `src/main/channel-persistence.ts`, `src/main/conversation-uploads.ts`, `src/main/conversation-attachments.ts`, `src/main/assets.ts`, `test/seat-r5-10-persistence-dirty-throttle-test.mjs` *(new)* | `npm run typecheck && node test/seat-05-persistence-atomic-test.mjs && node test/seat-06-persistence-perf-test.mjs && node test/channel-user-read-core-test.mjs && node test/seat-r5-10-persistence-dirty-throttle-test.mjs` |
| **11** | Desktop Signing, macOS Installer Hardening & Server Packaging | `R5-PKG-01`..`03` | `scripts/package-desktop.mjs`, `scripts/install-app.mjs`, `scripts/package-server.mjs`, `test/seat-r5-11-packaging-installer-test.mjs` *(new)* | `npm run release:check -- --technical && node test/seat-r5-11-packaging-installer-test.mjs` |
| **12** | Web Transport Resilience, PDF Windowing & Library/Workbench Parity | `R5-UI-01`..`03`, `R5-UI-08` | `src/renderer/src/web/transport.ts`, `src/renderer/src/library/LibraryDocumentViewer.tsx`, `src/renderer/src/library/LibraryQuickLookSidebar.tsx`, `src/renderer/src/library/LibraryFilePreviewMarkdown.tsx`, `src/renderer/src/components/EmployeeWorkbench.tsx`, `src/renderer/src/components/ConversationWorkspace.tsx`, `test/seat-r5-12-web-transport-pdf-parity-test.mjs` *(new)* | `npm run typecheck && npm run build && npm run build:web && node test/seat-24-appstore-and-transport-test.mjs --web && node test/seat-26-library-virtualization-test.mjs --web && node test/seat-r4-07-external-links-parity-test.mjs && node test/seat-r5-12-web-transport-pdf-parity-test.mjs` |
| **13** | Frontend Lifecycle, `inert` A11y, Focus & Feed Perf | `R5-UI-04`..`07` | `src/renderer/src/components/chats/board/useBoardComposerController.ts`, `src/renderer/src/components/chats/board/BoardHeaderSubbars.tsx`, `src/renderer/src/components/chats/board/BoardCanvasGrid.tsx`, `src/renderer/src/library/LibraryFileInspector.tsx`, `src/renderer/src/library/LibraryFilePreviewBody.tsx`, `src/renderer/src/library/LibrarySidebar.tsx`, `src/renderer/src/components/FileWorkspace.tsx`, `src/renderer/src/styles/workbench.css`, `src/renderer/src/components/EmployeeTerminal.tsx`, `src/renderer/src/components/ChannelPostFeed.tsx`, `src/renderer/src/components/ShortcutCheatsheetModal.tsx`, `test/seat-r5-13-frontend-lifecycle-a11y-perf-test.mjs` *(new)* | `npm run typecheck && npm run build && npm run build:web && node test/seat-27-chats-board-ui-test.mjs --web && node test/seat-r3-13-library-split-test.mjs && node test/seat-r4-09-drafts-gutter-grid-test.mjs && node test/seat-r5-13-frontend-lifecycle-a11y-perf-test.mjs` |
| **14** | Carried `R4-TST-03` & `seat-21` `buildViewIife` Quote Fix | `R4-TST-03`, `R5-TST-01` | `test/seat-29-bots-channels-home-ui-test.mjs`, `test/seat-28-webai-markdown-ui-test.mjs`, `test/seat-21-relay-and-board-engine-test.mjs`, `test/seat-r4-10-ui-parity-smoke-test.mjs` *(new)* | `AEXUS_BOT_HIDDEN=1 node test/seat-21-relay-and-board-engine-test.mjs && AEXUS_BOT_HIDDEN=1 node test/seat-28-webai-markdown-ui-test.mjs && node test/seat-28-webai-markdown-ui-test.mjs --web && AEXUS_BOT_HIDDEN=1 node test/seat-29-bots-channels-home-ui-test.mjs && node test/seat-29-bots-channels-home-ui-test.mjs --web && AEXUS_BOT_HIDDEN=1 node test/seat-r4-10-ui-parity-smoke-test.mjs` |

---

## 4. Non-Overlap, Read-Only & `AGENTS.md` Rules

1. **All-At-Once Parallel Execution (`01`→`14`)**: All 14 seats have 0 file ownership overlaps and frozen `INTERFACE_CONTRACTS.md` signatures. Launch all 14 simultaneously; if another seat is mid-edit causing transient `typecheck`/`build` noise, poll every 20s up to 5 min before reporting `WAITING_ON_SEAT_XX`.
2. **Strictly Read-Only Across All 14 Seats**:
   - `AGENTS.md`, `API.md`, `PERMISSIONS.md`, `package.json`, `build.py`, `src/shared/api-registry.ts`, `src/main/authorization.ts`, `src/main/index.ts`, `src/renderer/src/App.tsx`, `src/renderer/src/styles/chats-board.css`, `src/renderer/src/styles/chats-subpages.css`, `resources/chrome-extension/*`, and all existing `test/*.mjs` / `Modules/Tunnel/tests/*.py` EXCEPT the 3 test files owned by **Seat 14** (`test/seat-29-bots-channels-home-ui-test.mjs`, `test/seat-28-webai-markdown-ui-test.mjs`, `test/seat-21-relay-and-board-engine-test.mjs`).
3. **Isolated Hidden-Window & Web Testing + Post-Integration Auto-Install (`AGENTS.md`)**:
   - Work directly on `main` (no extra branches or detached worktrees).
   - Run all tests in isolated temporary `AEXUS_BOT_HOME` (`rm -rf` cleanup), deterministic fixtures, zero unapproved billed model calls, hidden desktop windows (`AEXUS_BOT_HIDDEN=1`, NEVER `AEXUS_BOT_HEADLESS=1` when `app.firstWindow()` is awaited), and headless Web Chromium (`--web`).
   - Individual seats do NOT overwrite `/Applications/Aexus Bot.app`; after all 14 seats integrate and pass `§5`, execute:
     1. `python3 build.py`
     2. `npm run install:mac -- --source 'release/mac-arm64/Aexus Bot.app' --force`
     3. Validate `/Applications/Aexus Bot.app` in an isolated hidden-window check, verify `release/mac-arm64` build/staging copies are removed and temporary LaunchServices registrations are unregistered, and silently launch via `env -u ELECTRON_RUN_AS_NODE open -g -j --env AEXUS_BOT_BACKGROUND_START=1 '/Applications/Aexus Bot.app'` (confirming zero visible windows).

---

## 5. Canonical Full-Repository Verification Suite

Run in full after all 14 seats are integrated:

```sh
npm run typecheck
npm run build
npm run build:web
npm run build:server
npm run docs:managers -- --check
node test/architecture-boundaries-test.mjs
node test/cli-contract-test.mjs
npm run test:coverage
npm run test:slimming
node test/message-wallpaper-core-test.mjs
node test/language-coverage-test.mjs
node test/chats-core-test.mjs
node test/chats-skills-quickboard-core-test.mjs
python3 -m unittest discover -s Modules/Tunnel/tests -v
npm run release:check -- --technical
```

Plus:
- All Round 1/2/3/4 seat suites (`test/seat-01-*.mjs` through `test/seat-30-*.mjs`, `test/seat-24..30 --web`, `test/seat-r3-02-*.mjs` through `test/seat-r3-17-*.mjs`, and `test/seat-r4-01-*.mjs` through `test/seat-r4-10-*.mjs`) in isolated `AEXUS_BOT_HOME` (`AEXUS_BOT_HIDDEN=1` / `--web`).
- All 13 new Round 5 seat suites (`test/seat-r5-01-*.mjs` through `test/seat-r5-13-*.mjs`) plus `Modules/Tunnel/tests/test_round5_tunnel_safety.py` in isolated `AEXUS_BOT_HOME` (`AEXUS_BOT_HIDDEN=1` / `--web`).
