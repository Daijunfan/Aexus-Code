# Aexus-Bot Post-Round-5 Audit & Round 6 14-Seat Upgrade Plan

> **Repository**: `/Users/djf/develop/CS/Aexus-Bot` (`v0.58.1`, `main` branch, `HEAD` `9d0e5fe`)
> **Scope**: Strictly **`Aexus-Bot` only** — ZERO `Aexus-Code`, `Work`, or `Build` cross-product integrations. Preserve all existing user data, workspaces, `nativeSessionRefs`, employee engines, and team/employee identities.
> **Authoring Mode**: Strictly **design-only / audit-only** — zero runtime source code, existing tests, or build configs were modified in producing this plan.

---

## 1. Executive Summary

### 1.1 Empirical Post-Round-5 Verification Outcomes (`docs/upgrade-round5/`)

Independent read-only verification against the post-Round-5 `/Users/djf/develop/CS/Aexus-Bot` worktree established:

1. **Static & Core Checks (`11/11 PASS`)**:
   - `npm run typecheck`, `npm run build`, `npm run build:web`, `npm run build:server`, `npm run docs:managers -- --check`, `node test/architecture-boundaries-test.mjs` (`cycles: []`), `node test/cli-contract-test.mjs`, `npm run test:coverage`, `npm run test:slimming`, `npm run release:check -- --technical` (`1664` files, `0` failures), and `python3 -m unittest discover -s Modules/Tunnel/tests -v` ALL pass.
2. **Round 5 Seats 01–14 & Carried Seat 14 Suites (`22/22 PASS`)**:
   - `test/seat-r5-01-*.mjs` through `test/seat-r5-13-*.mjs` (including `--web` for `12` & `13`), `test/seat-r4-10-ui-parity-smoke-test.mjs` (desktop & `--web`), `test/seat-21-relay-and-board-engine-test.mjs`, `test/seat-28-webai-markdown-ui-test.mjs` (desktop & `--web`), and `test/seat-29-bots-channels-home-ui-test.mjs` (desktop & `--web`) ALL pass in isolated temporary `AEXUS_BOT_HOME` (`AEXUS_BOT_HIDDEN=1` / `--web`).
3. **Round 1–4 Sweeps & Confirmed Round 5 Regression**:
   - Round 1/2 Desktop (`42/42`) and `--web` (`8/8`) ALL pass.
   - **Regression Found (`R6-I18N-01`)**: `node test/language-coverage-test.mjs`, `test/seat-r3-17-palette-i18n-test.mjs`, and `test/seat-r4-08-a11y-theme-boundary-test.mjs` FAIL because Round 5 Seat 13 added `uiText('Failed to save file')` in `FileWorkspace.tsx` and `LibraryFileInspector.tsx` without adding `'Failed to save file'` to `src/renderer/src/i18n/zh-CN.ts`.
   - Pre-existing `0.58.1` (`25d686e`) legacy test drift in `test:release-core` (`94/152` pass) and `private-send-idempotency-core-test.mjs` is clearly isolated from Round 5.
4. **Fresh 6-Domain Adversarial Audit (`21` New/Residual Findings + `R6-I18N-01` = `22` Total)**:
   - **Security (`R6-SEC-01..03`)**: Reserved container subdirectory binding in `workspaces.ts` / `employees-sessions.ts`; `capture.view` cross-scope disclosure (`view: 'group'` without membership check & `news`/missing `targetId` global `cwd` dump); `pluginWorkspace()` pre-auth symlink/existence oracle.
   - **Messaging & Bridge (`R6-REL-01..04`)**: Sync idle `mode: 'enqueue'` dispatch stranding `private-send-receipts` in `'dispatching'` + stale frozen `entry.delivery?.state` in `server-follow.ts`; `bot-workers-watches.ts` skipping `'uncertain'`/`'sending'` reconciliation; `chat-group-store.ts` `saveChatMessagesAsync` overlapping-write leak; unbounded `GrokNativeDriver` / `DotNativeTransport` maps & `releaseFocusEmulation` counter order.
   - **Engines & Scheduler (`R6-ENG-01..06`)**: Crashed Codex background turn emitting `session:turn-end` before `host.onEnded` (`'completed'` false positive); `pi-client.ts` missing `onError` hang; `codex-native-connection.ts` `closeInternal` leak on `closeWorkerProcesses` throw + pre-turn `abort()` skipping `killTimer`; unguarded `client.notify` / `openClaudeWorker.steer()`; `runtime.ts:414-417` overwriting `lastFailedSteeredChats` on clean idle `session:end`; `scheduler/time.ts` DST window edge cases.
   - **Tunnel, Migration, Persistence & Indexing (`R6-TNL-01..02`, `R6-MIG-01`, `R6-PER-01`, `R6-IDX-01`)**: `RemoteFiles` `readline` splitting JSON-RPC on `U+2028`/`U+2029` + missing `writableEnded` + pool HOL blocking + `resizeTerminal` guard; `agent_process.py` UTF-8 & Windows `os.execvpe`, `terminal.py` `OSError` reap, `remote.py` `cancel()` `OSError`; `channel-migration.ts` `remoteError` regex mismatch & `stage==='cleaning'` recovery bug + `card-migrate.ts`/`asset-naming.ts` cleanup; `conversation-attachments.ts` post-shutdown `channels.sqlite` reopen; `asset-index.ts` superseded `prepare()` cooldown race.
   - **Frontend Parity, A11y & CSS (`R6-UI-01..05`)**: 10 `api.call('external.open', ...)` `--web` parity breaks; frozen/unguarded `sessionStorage('aexus-bot-client')` & raw `fetch()` bypassing WS `4000` rotation & `401` reset; nested `<button>` inside `[role="button"]`/`[role="option"]` & non-keyboard rows/`Gate.tsx` pill; `FileWorkspace` multi-tab unmount/flush loss; raw `vh`/`100vh` CSS traps.

### 1.2 Why **14 Parallel Seats (`01`–`14`)** Is Optimal (`<= 15` Worker Cap)

All 22 verified findings partition cleanly into **14 strictly disjoint seats** (`<= 15` cap) with **0 file ownership overlaps** and **1-shot simultaneous execution (`01`→`14` all at once, zero manual waves)**.

---

## 2. Directory Guide

```text
docs/upgrade-round6/
├── README.md                  # This file: Round 5 summary, 14-seat matrix, non-overlap/install rules & verification suite
├── ROUND5_VERIFICATION.md     # Complete empirical post-Round-5 verification report
├── AUDIT_REPORT.md            # Complete R6-* finding catalog with exact files, lines, symbols, root causes & owners
├── INTERFACE_CONTRACTS.md     # Frozen cross-seat contracts (§1–§6) enabling safe 1-shot simultaneous dispatch
├── WORKER_PROMPT.md           # Single self-contained editable Chinese worker prompt ending with `席位号：01-14`
└── seats/
    └── SEAT-01.md .. SEAT-14.md  # Disjoint per-seat execution specs (`Seat 01`..`Seat 14`)
```

---

## 3. Complete 14-Seat Summary Matrix (`0` Overlaps Verified)

| Seat | Title | Findings | Exact Writable Files (Disjoint) | Primary Verification |
|---|---|---|---|---|
| **01** | Reserved Container Containment & `pluginWorkspace` Pre-Auth Guard | `R6-SEC-01`, `R6-SEC-03` | `src/main/workspaces.ts`, `src/main/domains/employees-sessions.ts`, `src/main/domains/shared-helpers.ts`, `test/seat-r6-01-container-plugin-authz-test.mjs` *(new)* | `npm run typecheck && node test/architecture-boundaries-test.mjs && node test/seat-r5-01-workspace-storage-containment-test.mjs && node test/seat-r5-02-card-create-authz-test.mjs && node test/seat-r6-01-container-plugin-authz-test.mjs` |
| **02** | `capture.view` Cross-Scope Authorization Hardening | `R6-SEC-02` | `src/main/visual/capture-view.ts`, `test/seat-r6-02-capture-view-authz-test.mjs` *(new)* | `npm run typecheck && node test/architecture-boundaries-test.mjs && node test/seat-r6-02-capture-view-authz-test.mjs` |
| **03** | Direct Send Async Enqueue Dispatch & Live Ledger Guard | `R6-REL-01` | `src/main/sessions.ts`, `src/main/private-send-receipts.ts`, `src/main/server-follow.ts`, `test/seat-r6-03-direct-send-enqueue-ledger-test.mjs` *(new)* | `npm run typecheck && node test/direct-messages-core-test.mjs && node test/seat-r5-05-direct-send-relay-worker-cleanup-test.mjs && node test/seat-r6-03-direct-send-enqueue-ledger-test.mjs` |
| **04** | Bot Worker Reconciliation, Group Store Rollback & Bridge Cleanup | `R6-REL-02`, `R6-REL-03`, `R6-REL-04` | `src/main/bot-workers-watches.ts`, `src/main/chat-group-store.ts`, `src/main/chats/native/grok-driver.ts`, `src/main/bot-bridge/dot-native.ts`, `src/main/bot-bridge/dot-native-attachments.ts`, `src/main/bot-bridge/electron-host-views.ts`, `test/seat-r6-04-bot-reconcile-group-store-bridge-test.mjs` *(new)* | `npm run typecheck && node test/seat-19-bot-workers-and-management-test.mjs && node test/seat-23-grok-cn-drivers-test.mjs && node test/seat-r5-04-bridge-watch-cdp-race-test.mjs && node test/seat-r6-04-bot-reconcile-group-store-bridge-test.mjs` |
| **05** | Codex Crashed Background Turn & Idle `session:end` Steer Outcome Preservation | `R6-ENG-01`, `R6-ENG-05` | `src/main/engines/codex-runtime.ts`, `src/main/runtime.ts`, `test/seat-r6-05-codex-crash-and-steer-outcome-test.mjs` *(new)* | `npm run typecheck && node test/seat-01-group-delivery-test.mjs && node test/seat-06-r2-group-delivery-crash-test.mjs && node test/seat-r5-03-claude-steer-task-lifecycle-test.mjs && node test/seat-r6-05-codex-crash-and-steer-outcome-test.mjs` |
| **06** | Pi `onError` Hang Fix & Codex Close/Abort Escalation | `R6-ENG-02`, `R6-ENG-03` | `src/main/engines/pi-client.ts`, `src/main/engines/pi-runtime.ts`, `src/main/codex-native-connection.ts`, `test/seat-r6-06-pi-onerror-codex-close-abort-test.mjs` *(new)* | `npm run typecheck && node test/seat-07-r2-engines-rpc-test.mjs && node test/seat-08-r2-codex-isolation-test.mjs && node test/seat-r4-05-codex-connect-race-test.mjs && node test/seat-r6-06-pi-onerror-codex-close-abort-test.mjs` |
| **07** | JSONL RPC `notify` / Worker Steer Safety & Scheduler DST Windowing | `R6-ENG-04`, `R6-ENG-06` | `src/main/engines/jsonl-rpc-client.ts`, `src/main/engines/worker-runtime.ts`, `src/main/engines/cline-runtime.ts`, `src/main/engines/opencode-runtime.ts`, `src/main/scheduler/time.ts`, `test/seat-r6-07-rpc-notify-worker-steer-dst-test.mjs` *(new)* | `npm run typecheck && node test/seat-09-pi-cline-e2e-test.mjs && node test/seat-09-r2-scheduler-monitors-test.mjs && node test/seat-r5-06-rpc-stdin-codex-abort-test.mjs && node test/seat-r6-07-rpc-notify-worker-steer-dst-test.mjs` |
| **08** | Tunnel `U+2028`/`U+2029` Framing, Pool Eviction & Windows/PTY Hardening | `R6-TNL-01`, `R6-TNL-02` | `src/main/tunnel-files.ts`, `src/main/terminals.ts`, `Modules/Tunnel/remote.py`, `Modules/Tunnel/terminal.py`, `Modules/Tunnel/agent_process.py`, `Modules/Tunnel/migration_stream.py`, `Modules/Tunnel/transport.py`, `Modules/Tunnel/tests/test_round6_tunnel_framing_encoding.py` *(new)*, `test/seat-r6-08-tunnel-framing-pool-test.mjs` *(new)* | `npm run typecheck && python3 -m unittest discover -s Modules/Tunnel/tests -v && node test/seat-04-cross-cloud-test.mjs && node test/seat-r5-07-tunnel-symlink-promote-test.mjs && node test/seat-r6-08-tunnel-framing-pool-test.mjs` |
| **09** | Channel Migration Stage Cleanup / Recovery & Card/Naming Cleanup | `R6-MIG-01` | `src/main/channel-migration.ts`, `src/main/card-migrate.ts`, `src/main/asset-naming.ts`, `test/seat-r6-09-migration-recovery-cleanup-test.mjs` *(new)* | `npm run typecheck && node test/seat-12-migration-and-cloning-test.mjs && node test/seat-13-channel-migration-and-workspaces-test.mjs && node test/seat-r5-08-migration-cleanup-test.mjs && node test/seat-r6-09-migration-recovery-cleanup-test.mjs` |
| **10** | Post-Shutdown `channels.sqlite` Reopen & `assetIndex` Remote Cooldown Race | `R6-PER-01`, `R6-IDX-01` | `src/main/conversation-attachments.ts`, `src/main/asset-index.ts`, `test/seat-r6-10-download-shutdown-asset-cooldown-test.mjs` *(new)* | `npm run typecheck && node test/seat-r5-09-index-upgrade-remote-reconcile-test.mjs && node test/seat-r5-10-persistence-dirty-throttle-test.mjs && node test/seat-r6-10-download-shutdown-asset-cooldown-test.mjs` |
| **11** | i18n Regression (`Failed to save file`) & Multi-Tab `FileWorkspace` Flush | `R6-I18N-01`, `R6-UI-04` | `src/renderer/src/i18n/zh-CN.ts`, `src/renderer/src/components/FileWorkspace.tsx`, `src/renderer/src/library/LibraryFileInspector.tsx`, `test/seat-r6-11-i18n-multitab-save-test.mjs` *(new)* | `npm run typecheck && npm run build && npm run build:web && node test/language-coverage-test.mjs && node test/seat-r3-17-palette-i18n-test.mjs && AEXUS_BOT_HIDDEN=1 node test/seat-r4-08-a11y-theme-boundary-test.mjs && node test/seat-r5-13-frontend-lifecycle-a11y-perf-test.mjs --web && node test/seat-r6-11-i18n-multitab-save-test.mjs --web` |
| **12** | Web ClientId Rotation, `fetchWebAuthorized` & `Gate` Keyboard Parity | `R6-UI-02` (Web/Chat), `R6-UI-01` (`WebAiMarkdownInline`), `R6-UI-03` (`Gate`) | `src/renderer/src/web/transport.ts`, `src/renderer/src/web/files.ts`, `src/renderer/src/web/Gate.tsx`, `src/renderer/src/components/chats/webai/useWebAiSubpageController.tsx`, `src/renderer/src/components/chats/webai/WebAiMarkdownInline.tsx`, `src/renderer/src/components/chats/WebAiRoundAttachment.tsx`, `src/renderer/src/components/chats/imageBlobCache.ts`, `src/renderer/src/chat/mediaPresentation.ts`, `test/seat-r6-12-web-clientid-auth-parity-test.mjs` *(new)* | `npm run typecheck && npm run build && npm run build:web && node test/seat-24-appstore-and-transport-test.mjs --web && node test/seat-28-webai-markdown-ui-test.mjs --web && node test/seat-r5-12-web-transport-pdf-parity-test.mjs --web && node test/seat-r6-12-web-clientid-auth-parity-test.mjs --web` |
| **13** | External Link `--web` Parity Sweep (`api.openExternal`) | `R6-UI-01` (9 remaining components) | `src/renderer/src/chat/RichMessageText.tsx`, `src/renderer/src/chat/MessageVisualCard.tsx`, `src/renderer/src/components/ChannelNewsCard.tsx`, `src/renderer/src/components/ChannelPostDetail.tsx`, `src/renderer/src/components/ChannelPostActions.tsx`, `src/renderer/src/components/ChannelSourcesDialog.tsx`, `src/renderer/src/components/MessageLibrary.tsx`, `src/renderer/src/components/HubQuickPeekBody.tsx`, `src/renderer/src/components/AgentApproval.tsx`, `test/seat-r6-13-external-links-web-parity-test.mjs` *(new)* | `npm run typecheck && npm run build && npm run build:web && node test/seat-r4-07-external-links-parity-test.mjs && node test/seat-r6-13-external-links-web-parity-test.mjs --web` |
| **14** | Nested Interactive A11y, QuickLook Media Auth & `100dvh`/`--web-vh` Parity | `R6-UI-02` (QuickLook), `R6-UI-03` (Library/Board A11y), `R6-UI-05` (`100dvh`) | `src/renderer/src/library/LibraryQuickLookSidebar.tsx`, `src/renderer/src/library/LibraryShelfItems.tsx`, `src/renderer/src/library/LibrarySubfolderItems.tsx`, `src/renderer/src/components/chats/board/BoardTurnList.tsx`, `src/renderer/src/components/chats/board/BoardDirectorySidebar.tsx`, `src/renderer/src/styles/workbench.css`, `src/renderer/src/styles/panels.css`, `src/renderer/src/styles/message-management.css`, `src/renderer/src/styles/group-chat.css`, `src/renderer/src/styles/chats-web.css`, `src/renderer/src/styles/chats-board.css`, `test/seat-r6-14-a11y-quicklook-dvh-test.mjs` *(new)* | `npm run typecheck && npm run build && npm run build:web && node test/seat-26-library-virtualization-test.mjs --web && node test/seat-27-chats-board-ui-test.mjs --web && node test/seat-r3-13-library-split-test.mjs && node test/seat-r5-12-web-transport-pdf-parity-test.mjs --web && node test/seat-r6-14-a11y-quicklook-dvh-test.mjs --web` |

---

## 4. Non-Overlap, Read-Only & `AGENTS.md` Rules

1. **All-At-Once Parallel Execution (`01`→`14`)**: All 14 seats have 0 file ownership overlaps and frozen `INTERFACE_CONTRACTS.md` signatures. Launch all 14 simultaneously; if another seat is mid-edit causing transient `typecheck`/`build` noise, poll every 20s up to 5 min before reporting `WAITING_ON_SEAT_XX`.
2. **Strictly Read-Only Across All 14 Seats**:
   - `AGENTS.md`, `API.md`, `PERMISSIONS.md`, `package.json`, `build.py`, `src/shared/api-registry.ts`, `src/main/authorization.ts`, `src/main/index.ts`, `src/main/store.ts`, `src/renderer/src/App.tsx`, `src/renderer/src/library/LibraryFilePreviewMarkdown.tsx`, `src/renderer/src/library/LibraryFilePreviewBody.tsx`, `src/renderer/src/library/LibrarySidebar.tsx`, `src/renderer/src/components/bots/ChatSkillBadges.tsx`, and all existing `test/*.mjs` / `Modules/Tunnel/tests/*.py`.
3. **Isolated Hidden-Window & Web Testing + Post-Integration Auto-Install (`AGENTS.md`)**:
   - Work directly on `main` (no extra branches or detached worktrees).
   - Run all tests in isolated temporary `AEXUS_BOT_HOME` (`rm -rf` cleanup), deterministic fixtures, zero unapproved billed model calls, hidden desktop windows (`AEXUS_BOT_HIDDEN=1`), and headless Web Chromium (`--web`).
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
- All Round 1/2/3/4/5 seat suites (`test/seat-01-*.mjs` through `test/seat-30-*.mjs`, `test/seat-24..30 --web`, `test/seat-r3-02-*.mjs` through `test/seat-r3-17-*.mjs`, `test/seat-r4-01-*.mjs` through `test/seat-r4-10-*.mjs`, `test/seat-r5-01-*.mjs` through `test/seat-r5-13-*.mjs`) in isolated `AEXUS_BOT_HOME` (`AEXUS_BOT_HIDDEN=1` / `--web`).
- All 14 new Round 6 seat suites (`test/seat-r6-01-*.mjs` through `test/seat-r6-14-*.mjs`) plus `Modules/Tunnel/tests/test_round6_tunnel_framing_encoding.py` in isolated `AEXUS_BOT_HOME` (`AEXUS_BOT_HIDDEN=1` / `--web`).
