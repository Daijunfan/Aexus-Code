# Aexus-Bot Round 3 Empirical Audit & Round 4 10-Seat Upgrade Plan

> **Repository**: `/Users/djf/develop/CS/Aexus-Bot` (`v0.58.1`, `main` branch, `HEAD` `9d0e5fe`)
> **Scope**: Strictly **`Aexus-Bot` only** — ZERO `Aexus-Code`, `Work`, or `Build` cross-product integrations. Preserve all existing user data, workspaces, `nativeSessionRefs`, employee engines, and team/employee identities.
> **Authoring Mode**: Strictly **design-only / audit-only** — zero runtime source code, existing tests, or build configs were modified in producing this plan.

---

## 1. Executive Summary

### 1.1 Empirical Round 3 Verification Outcomes (`docs/upgrade-round3/`)

Independent read-only verification against the post-Round-3 `/Users/djf/develop/CS/Aexus-Bot` worktree established:

1. **Round 3 Build, Typecheck, Slimming, Docs, Python & Seat Suites Landed Cleanly**:
   - `npm run typecheck` (`0` TS errors), `npm run build` (`816` modules), `npm run build:web`, `npm run build:server` (`plugin-worker.js` bundled cleanly), `npm run docs:managers -- --check` (`582` CLI entries), `node test/architecture-boundaries-test.mjs` (`956` files, `5,134` edges, `cycles: []`), `node test/cli-contract-test.mjs` (`849` payloads), `npm run test:coverage` (`PASS=431 FAIL=0`), `npm run test:slimming`, `node test/message-wallpaper-core-test.mjs`, `node test/language-coverage-test.mjs` (`4,948` translations), `python3 -m unittest discover -s Modules/Tunnel/tests -v` (`32 passed, 4 skipped`), and `npm run release:check -- --technical` ALL pass.
   - All `15/15` Round 3 seat suites (`test/seat-r3-*.mjs`), `40/42` Round 1/2 desktop seat suites, and `7/8` `--web` seat suites pass (including `seat-27` desktop & `--web`, `seat-24` desktop & `--web`).
   - All TypeScript/TSX modules in `src/` are now `<= 799` LOC.
2. **Genuine Remaining Defects Requiring Round 4 (`R4-SEC-*`, `R4-REL-*`, `R4-TST-*`, `R4-UI-*`)**:
   - **`R4-SEC-01` (Critical Security)**: `src/main/authorization.ts:499-502` short-circuits `if (isGlobal(principal))` BEFORE `switch (policy.permission)`, allowing a Governor (`scope: 'global'`, `permissions: 'all'`, `appAdministrator: undefined`) to bypass `workspace`, `schedule`, `host.read`, and `operator` restrictions and read `APP_HOME/control.token`, `credential.key`, or `~/.ssh/*` via `workspace.read({ workspace })` (`shared-helpers.ts:93-96` -> `localDirectory(..., false, true)`).
   - **`R4-SEC-02` (High Security)**: `src/main/plugins/worker-host.ts:216-219, 325-381` retains `latestCallerContext` indefinitely across callers, allowing background timers/callbacks in untrusted user-installed plugins to invoke `hostRpc` with the last Operator/Secretary authority.
   - **`R4-SEC-03` (High Security)**: `src/main/workspaces.ts:44-50` (`pluginWorkspaceBase`) + `src/main/plugins/registry.ts:474-484` (`installPlugin`) honor `source-location.json` for untrusted user-installed plugins, enabling `workspaceBase` escape outside `APP_HOME/workspaces/`.
   - **`R4-SEC-04` (Medium Security)**: `src/main/agent-process-isolation.ts:124-135` omits `centralRootReal` from `deniedReadPaths` for `build` employees, allowing `isolated` build employees to read sibling workspaces under `~/Aexus-bot-workspaces`.
   - **`R4-REL-01` (High Reliability)**: `src/main/bot-bridge/electron-host-fetch.ts:448-475` awaits unbounded `wc.executeJavaScript` and `wc.debugger.sendCommand('Network.disable')` inside `enqueueTapOp`, wedging `entry.tapQueue` forever if WebContents crashes or navigates mid-teardown.
   - **`R4-REL-02` & `R4-REL-03`**: `codex-native*.ts` startup `connect()` vs `closeNativeCodexSession()` race + early `openCodexExecutor` leak; `relay-auth.ts:89,269` raw template `executeInView` interpolation.
   - **`R4-TST-01..03` (Broken Core/Seat Tests)**: `test/e2e-chats/fixtures/mock-ext-ws.mjs` unauthenticated `hello` breaks `chats-skills-quickboard-core-test.mjs:210`; `test/chats-core-test.mjs` lacks `waitForResponse` mock (`:343` failure); `test/seat-05-persistence-atomic-test.mjs:648` `EPIPE` flake; `test/seat-29` stale `kind: 'news'`/`theme: 'sage'` test drift + `test/seat-28:817` `mkdirSync`.
   - **`R4-UI-01..07` (Desktop/`--web` Parity, A11y, UX & Perf)**: Direct `window.open` / `<a target="_blank">` silently blocked in Electron (`boardUtils.tsx`, `LibraryFilePreviewMarkdown.tsx`, `LibraryShelfEmptyState.tsx`); Command Palette URL clipper calls server `external.open` instead of client `api.openExternal` (`GlobalCommandPalette.tsx:184`); `chats-subpages.css:2577-2590` `visibility: hidden` breaks Tab access to WebAI reply/prompt buttons; `useBoardComposerController.ts:114-135` drops <180ms drafts on unmount; `LibraryFilePreviewBody.tsx:86-100` Preview->Source gutter sync; `TeamViews.tsx:115-123` stale `prefDark` header theme override; missing React `ErrorBoundary` (`main.tsx`) and unmeasured `BotChannelBoardGrid.tsx` virtualizer.

### 1.2 Why **10 Parallel Seats (`01`–`10`)** Is Optimal (`<= 15` Worker Cap)

We scaled flexibly to **10 strictly disjoint seats** (under the 15-worker ceiling) — no speculative CSS splitting or busywork, **0 file overlaps**, and **1-shot simultaneous execution (`01`→`10` all at once, zero manual waves)**.

---

## 2. Directory Guide

```text
docs/upgrade-round4/
├── README.md                  # This file: Round 3 summary, 10-seat matrix, 1-shot rules & verification suite
├── ROUND3_VERIFICATION.md     # Complete empirical Round 3 check/test outcomes & Seat 01..17 audit matrix
├── AUDIT_REPORT.md            # Complete R4-* finding catalog (R4-SEC, R4-REL, R4-TST, R4-UI)
├── INTERFACE_CONTRACTS.md     # Frozen cross-seat contracts (§1–§7)
├── WORKER_PROMPT.md           # Single self-contained editable execution prompt ending with `席位号：01-10`
└── seats/
    └── SEAT-01.md .. SEAT-10.md  # Disjoint per-seat execution specs (`Seat 01`..`Seat 10`)
```

---

## 3. Complete 10-Seat Summary Matrix (`0` Overlaps Verified)

| Seat | Title | Findings | Exact Writable Files (Disjoint) | Primary Verification |
|---|---|---|---|---|
| **01** | Governor Authorization & `workspaceContext` Boundary Fix | `R4-SEC-01` | `src/main/authorization.ts`, `src/main/domains/shared-helpers.ts`, `test/seat-r4-01-governor-authz-test.mjs` (new) | `npm run typecheck && node test/architecture-boundaries-test.mjs && node test/governor-test.mjs && node test/seat-01-r2-authz-governance-test.mjs && node test/seat-r4-01-governor-authz-test.mjs` |
| **02** | Plugin Worker Caller Isolation & `workspaceBase` Containment | `R4-SEC-02`, `R4-SEC-03` | `src/main/plugins/worker-host.ts`, `src/main/plugins/runtime.ts`, `src/main/plugins/registry.ts`, `src/main/workspaces.ts`, `test/seat-r4-02-plugin-caller-workspace-test.mjs` (new) | `npm run typecheck && npm run build:server && node test/architecture-boundaries-test.mjs && node test/seat-02-r2-plugin-sandbox-test.mjs && node test/seat-r3-05-plugin-sandbox-esm-test.mjs && node test/seat-r4-02-plugin-caller-workspace-test.mjs` |
| **03** | macOS `sandbox-exec` `centralRootReal` Read-Denial Hardening | `R4-SEC-04` | `src/main/agent-process-isolation.ts`, `test/seat-r4-03-sandbox-central-root-test.mjs` (new) | `npm run typecheck && node test/seat-01-r2-authz-governance-test.mjs && node test/seat-r3-06-isolation-access-test.mjs && node test/seat-r4-03-sandbox-central-root-test.mjs` |
| **04** | `electron-host-fetch.ts` Debugger `tapQueue` Teardown Safety | `R4-REL-01` | `src/main/bot-bridge/electron-host-fetch.ts`, `test/seat-r4-04-tap-teardown-test.mjs` (new) | `npm run typecheck && npm run build && node test/seat-20-electron-host-and-native-bots-test.mjs && node test/seat-r4-04-tap-teardown-test.mjs` |
| **05** | Codex Native `connect()` vs `close()` Race & Executor Cleanup | `R4-REL-02` | `src/main/codex-native.ts`, `src/main/codex-native-state.ts`, `src/main/codex-native-connection.ts`, `test/seat-r4-05-codex-connect-race-test.mjs` (new) | `npm run typecheck && node test/seat-08-r2-codex-isolation-test.mjs && node test/seat-r3-09-codex-split-test.mjs && node test/seat-r4-05-codex-connect-race-test.mjs` |
| **06** | Chats Relay `MockExtWsClient` HMAC, `chats-core` `waitForResponse`, `relay-auth` `buildViewIife` & `seat-05` `EPIPE` | `R4-REL-03`, `R4-TST-01`, `R4-TST-02` | `src/main/chats/relay-auth.ts`, `test/e2e-chats/fixtures/mock-ext-ws.mjs`, `test/e2e-chats/fixtures/e2e-chats-harness.mjs`, `test/e2e-chats/tier4-scenarios.mjs`, `test/chats-core-test.mjs`, `test/seat-05-persistence-atomic-test.mjs`, `test/seat-r4-06-chats-relay-bridge-test.mjs` (new) | `npm run typecheck && node test/chats-core-test.mjs && node test/chats-skills-quickboard-core-test.mjs && node test/seat-05-persistence-atomic-test.mjs && node test/seat-r3-10-providers-profile-sync-test.mjs && node test/seat-r4-06-chats-relay-bridge-test.mjs` |
| **07** | Desktop External Links & `--web` Command Palette Parity | `R4-UI-01`, `R4-UI-02` | `src/renderer/src/components/chats/board/boardUtils.tsx`, `src/renderer/src/library/LibraryFilePreviewMarkdown.tsx`, `src/renderer/src/library/LibraryShelfEmptyState.tsx`, `src/renderer/src/components/GlobalCommandPalette.tsx`, `test/seat-r4-07-external-links-parity-test.mjs` (new) | `npm run typecheck && npm run build && npm run build:web && node test/seat-26-library-virtualization-test.mjs --web && node test/seat-27-chats-board-ui-test.mjs --web && node test/seat-r3-17-palette-i18n-test.mjs && node test/seat-r4-07-external-links-parity-test.mjs` |
| **08** | React `ErrorBoundary`, WebAI Keyboard A11y & `TeamViews` Theme Sync | `R4-UI-03`, `R4-UI-06`, `R4-UI-07` | `src/renderer/src/main.tsx`, `src/renderer/src/components/ErrorBoundary.tsx` (new), `src/renderer/src/styles/chats-subpages.css`, `src/renderer/src/components/TeamViews.tsx`, `test/seat-r4-08-a11y-theme-boundary-test.mjs` (new) | `npm run typecheck && npm run build && npm run build:web && node test/seat-24-appstore-and-transport-test.mjs --web && node test/seat-28-webai-markdown-ui-test.mjs --web && node test/seat-r4-08-a11y-theme-boundary-test.mjs` |
| **09** | Board Draft Flush, Library Gutter Sync & `BotChannelBoardGrid` Virtualizer | `R4-UI-04`, `R4-UI-05`, `R4-UI-07` | `src/renderer/src/components/chats/board/useBoardComposerController.ts`, `src/renderer/src/library/LibraryFilePreviewBody.tsx`, `src/renderer/src/components/bots/BotChannelBoardGrid.tsx`, `test/seat-r4-09-drafts-gutter-grid-test.mjs` (new) | `npm run typecheck && npm run build:web && node test/seat-r3-13-library-split-test.mjs && node test/seat-r3-16-bots-home-split-test.mjs && node test/seat-27-chats-board-ui-test.mjs --web && node test/seat-r4-09-drafts-gutter-grid-test.mjs` |
| **10** | `seat-29` & `seat-28` UI Test Contract Alignment | `R4-TST-03` | `test/seat-29-bots-channels-home-ui-test.mjs`, `test/seat-28-webai-markdown-ui-test.mjs`, `test/seat-r4-10-ui-parity-smoke-test.mjs` (new) | `node test/seat-28-webai-markdown-ui-test.mjs && node test/seat-29-bots-channels-home-ui-test.mjs && node test/seat-29-bots-channels-home-ui-test.mjs --web && node test/seat-r4-10-ui-parity-smoke-test.mjs` |

---

## 4. Non-Overlap, Read-Only & `AGENTS.md` Rules

1. **All-At-Once Parallel Execution (`01`→`10`)**: All 10 seats have 0 file ownership overlaps and frozen `INTERFACE_CONTRACTS.md` signatures. Launch all 10 simultaneously; if another seat is mid-edit causing transient `typecheck`/`build` noise, poll every 20s up to 5 min before reporting `WAITING_ON_SEAT_XX`.
2. **Strictly Read-Only Across All 10 Seats**:
   - `AGENTS.md`, `API.md`, `PERMISSIONS.md`, `src/shared/api-registry.ts`, `src/main/domains/views-ui.ts`, `src/main/index.ts`, `src/renderer/src/App.tsx`, `src/renderer/src/styles/chats-board.css`, `Modules/Tunnel/*`, `resources/chrome-extension/*`, and all existing `test/*.mjs` EXCEPT the 7 explicitly assigned test files in `Seat 06` (`test/e2e-chats/fixtures/mock-ext-ws.mjs`, `test/e2e-chats/fixtures/e2e-chats-harness.mjs`, `test/e2e-chats/tier4-scenarios.mjs`, `test/chats-core-test.mjs`, `test/seat-05-persistence-atomic-test.mjs`) and `Seat 10` (`test/seat-29-bots-channels-home-ui-test.mjs`, `test/seat-28-webai-markdown-ui-test.mjs`).
3. **Isolated Hidden-Window & Web Testing + Post-Integration Auto-Install (`AGENTS.md`)**:
   - Work directly on `main` (no extra branches or detached worktrees).
   - Run all tests in isolated temporary `AEXUS_BOT_HOME` (`rm -rf` cleanup), deterministic fixtures, zero unapproved billed model calls, hidden desktop windows (`AEXUS_BOT_HIDDEN=1`, NEVER `AEXUS_BOT_HEADLESS=1` when `app.firstWindow()` is awaited), and headless Web Chromium (`--web`).
   - Individual seats do NOT overwrite `/Applications/Aexus Bot.app`; after all 10 seats integrate and pass `§5`, execute:
     1. `python3 build.py`
     2. `npm run install:mac -- --source 'release/mac-arm64/Aexus Bot.app' --force`
     3. Validate `/Applications/Aexus Bot.app` in an isolated hidden-window check, delete `release/mac-arm64` build/staging copies, unregister temporary LaunchServices registrations, and silently launch via `env -u ELECTRON_RUN_AS_NODE open -g -j --env AEXUS_BOT_BACKGROUND_START=1 '/Applications/Aexus Bot.app'` (confirming zero visible windows).

---

## 5. Canonical Full-Repository Verification Suite

Run in full after all 10 seats are integrated:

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

Plus all Round 1/2/3/4 seat suites (`test/seat-01-*.mjs` through `test/seat-30-*.mjs`, `test/seat-24..30 --web`, `test/seat-r3-02-*.mjs` through `test/seat-r3-17-*.mjs`, and `test/seat-r4-01-*.mjs` through `test/seat-r4-10-*.mjs`) in isolated `AEXUS_BOT_HOME` with zero visible windows.
