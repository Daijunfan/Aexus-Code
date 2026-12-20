# Aexus-Bot Round 2 Empirical Audit & Round 3 17-Seat Upgrade Design Plan

> **Repository**: `/Users/djf/develop/CS/Aexus-Bot` (`v0.58.1`, `main` branch, `HEAD` `9d0e5fe`)
> **Scope**: Strictly **`Aexus-Bot` only** — ZERO `Aexus-Code`, `Work`, or `Build` cross-product integrations. Preserve all existing user data, workspaces, `nativeSessionRefs`, employee engines, and team/employee identities.
> **Authoring Mode**: Strictly **design-only / audit-only** — zero runtime source code, existing tests, or build configs were modified in producing this plan.

---

## 1. Executive Summary

### 1.1 Empirical Round 2 Verification Outcomes (`docs/upgrade-round2/`)

Independent read-only verification against the post-Round-2 `/Users/djf/develop/CS/Aexus-Bot` worktree established:

1. **Majority of Round 2 Landed Cleanly (`40/42` Seat Tests + `32/32` Non-Live Python Tests Pass)**:
   - `npm run build`, `npm run build:web`, `npm run build:server` (`plugin-worker.js` bundled cleanly), `node test/architecture-boundaries-test.mjs` (`910` files, `4,981` edges, `cycles: []`), `npm run docs:managers -- --check` (`582` CLI entries), `node test/cli-contract-test.mjs` (`849` payloads, `499` schema-owned routes), `python3 -m unittest discover -s Modules/Tunnel/tests -v` (`32` passed, `4` live-SSH skipped, including `test_seat_11_tunnel_fixes.py`), and `npm run release:check -- --technical` (`1,664` files, `0` failures) all pass.
   - `40/42` `test/seat-*.mjs` desktop suites and `5/7` `test/seat-24..30 --web` suites pass, confirming that Round 2 fixed `SEAT-11` (`Modules/Tunnel`), `SEAT-04` (Web Gateway), `SEAT-06` (crash delivery recovery & close barriers), `SEAT-07` (Pi/Claude/Worker RPC), `SEAT-09` (event-driven scheduler), `SEAT-10/12/13` (cross-cloud & migrations), `SEAT-14/15/16` (indexing/thumbnails/channels/Notion), `SEAT-18/19/20` (Extension Bridge mutual HMAC auth & `electron-host` split), `SEAT-22:dom-snippets` (`seat-11` now passes!), `SEAT-23` (`grok-driver` split), and `SEAT-24` (`App.tsx` split + `useStoreSnapshot` removal).
2. **Critical Round 2 Regressions & Failing Checks Discovered**:
   - **`R3-WEB-01` (Critical UI Regression, `SEAT-24`)**: `src/renderer/src/components/TeamViews.tsx:132-151` was gutted to `void ...; return null;`, removing `<nav className="company-navigation">`, the sliding `.nav-active-pill` `ResizeObserver`, and `Cmd+1/2/3` shortcuts. This breaks top-level app navigation and causes `test/seat-27-chats-board-ui-test.mjs` (alongside CSS/test defects) and `test/seat-29-bots-channels-home-ui-test.mjs` (`e2e-harness.mjs:584` `.company-navigation` timeout) to fail in both desktop and `--web` modes.
   - **`R3-BLD-01` (Critical Typecheck & Runtime Failure, `SEAT-22`)**: `npm run typecheck` fails (`TS2304`) because `src/main/chats/native/gemini-research.ts:57` invokes `buildViewIife(...)` without importing it from `./js-eval` (crashing Deep Research stop at runtime). `gemini-driver.ts:108,158-159` also retains raw template `${...}` interpolations.
   - **`R3-BLD-05` (`SEAT-21` Regression)**: `src/main/chats/relay-auth.ts:424,461-462` hardcodes `accountEmail: ''` and `profileDir: ''`, breaking `test/chats-core-test.mjs:127` (`''` !== `'isolated-test@example.com'`).
   - **`R3-WEB-02` (`SEAT-27` CSS A11y & Desktop Test Fallback)**: `src/renderer/src/styles/chats-board.css:7541-7546` uses `visibility: hidden` on resting `.chats-board-card-actions`, breaking keyboard `Tab` reachability and `seat-27 --web:887`, while desktop `seat-27:769-774` uses `addStyleTag({ url })` which fails under `file://`.
   - **`R3-BLD-02`, `03`, `04`, `06`, `07` (Build/Core/Slimming/Docs Drift)**: `test/coverage-test.mjs:61-71` fails on whitespace in formatted `server.ts`; `test/api-documents-test.mjs:15` fails in `npm run test:slimming` due to deleted pre-0.58.1 paths (`resources/library-reader/API.md`); `test/message-wallpaper-core-test.mjs` fails on deleted `wallpaper-patterns.ts` and pre-0.58.1 assertions; `test/language-coverage-test.mjs:12` fails on post-`HEAD` `MessageView.tsx:608` missing from `zh-CN.ts`; `test/chats-skills-quickboard-core-test.mjs:119` fails because post-`HEAD` `docs/CHATS_API.md` omitted `chats.skill-save` and `chats.board-quick-send`.
   - **`R3-SEC-01..03` & `R3-PRF-01` (Security & Startup Gaps)**: `plugin-worker.ts:480-482` loads `.mjs` via native ESM `import()`, bypassing CJS `Module._load`; `agent-process-isolation.ts:7,118,135,139` caches module-load `APP_HOME`/`SOCKET_PATH` instead of resolving dynamically (while preserving the valid macOS Seatbelt `(deny network-outbound (remote ip "localhost:*"))` rule, which blocks `localhost`/`127.0.0.1`/`::1`/`0.0.0.0` with `EPERM`, and adding real `sandbox-exec` `EPERM` regression coverage); `agent-access.ts:11-59` caches static `APP_HOME` and lacks `filePath` cache invalidation; `remote-agent-access.ts:54-62` lacks output byte caps; `runtime.ts:156` still calls blocking `acquireRuntimeLock()` (`spawnSync`) and `acquireRuntimeLockAsync()` leaks lock on probe throw.
   - **`R3-BLT-01` & `R3-BLT-02` (Remaining Monoliths)**: `5` Main/Shared files remain `970–1,186` LOC and `18` Renderer files remain `704–875` LOC (plus `HomeView.tsx` unused `Session`/`Store` imports blocked by `noUnusedLocals: true` once deprecated props are removed).

### 1.2 Why **17 Parallel Seats (`01`–`17`)** Is Optimal (≤ 40 Ceiling)

Round 2 already completed the heavy lifting across `SEAT-04, 06, 07, 09, 10, 11, 12, 13, 14, 15, 16, 18, 19, 20, 23`. Unbundling every remaining Round 3 regression, build/test fix, security hardening domain, non-blocking startup repair, and remaining monolith decomposition (`1` Main/Shared monolith or `1` cohesive Renderer feature cluster per seat) yields **17 focused, strictly disjoint seats**:
- **Wave 1 (`Seats 01–11`, 11 seats)**: Completely independent Main/Shared/Test/Docs seats (`TeamViews.tsx`, `gemini-research.ts`, Core/Slimming tests & `CHATS_API.md`, `news-events.ts`, `plugin-worker.ts`, Seatbelt & `agent-access`, async startup, `store.ts`, `codex-native.ts`, `providers.ts` + `relay-auth.ts`, `chats/store.ts`).
- **Wave 2 (`Seats 12–17`, 6 seats)**: All 6 remaining Renderer decomposition, CSS A11y, `HomeView.tsx`, and `zh-CN.ts` seats. They can immediately implement all file splits, CSS fixes, `HomeView` cleanup, and `zh-CN.ts` translation in parallel, waiting only on **Seat 01** (`TeamViews.tsx`) before running full-app live Desktop/Web E2E suites.
- Going above 17 seats would split single-concern tasks (e.g., `store.ts` or `plugin-worker.ts` + `worker-host.ts`) into colliding edits; fewer seats would bundle unrelated domains together. **17 seats** achieves zero file overlaps and minimal critical-path latency.

---

## 2. Directory Guide

```text
docs/upgrade-round3/
├── README.md                  # This file: Round 2 summary, 17-seat matrix, 2-wave plan, rules & verification suite
├── ROUND2_VERIFICATION.md     # Complete empirical Round 2 check/test outcomes & Seat 01..30 audit matrix
├── AUDIT_REPORT.md            # Complete R3-* finding catalog (R3-BLD, R3-WEB, R3-SEC, R3-PRF, R3-BLT)
├── INTERFACE_CONTRACTS.md     # Frozen cross-seat contracts (§1–§6)
├── WORKER_PROMPT.md           # Single self-contained editable execution prompt ending with `席位号：01-17`
└── seats/
    └── SEAT-01.md .. SEAT-17.md  # Disjoint per-seat execution specs (`Seat 01`..`Seat 17`)
```

---

## 3. Complete 17-Seat Summary Matrix (`0` Overlaps Verified)

| Seat | Wave | Title | Findings | Exact Writable Files (Disjoint) | Primary Verification |
|---|---|---|---|---|---|
| **01** | **Wave 1** | Renderer Top Navigation Restore (`TeamViews.tsx`) | `R3-WEB-01` | `src/renderer/src/components/TeamViews.tsx`, `test/seat-24-appstore-and-transport-test.mjs` | `npm run build:web && node test/seat-24-appstore-and-transport-test.mjs && node test/seat-24-appstore-and-transport-test.mjs --web` |
| **02** | **Wave 1** | Typecheck Repair (`gemini-research.ts`) & Gemini Driver Hardening | `R3-BLD-01` | `src/main/chats/native/gemini-research.ts`, `src/main/chats/native/gemini-driver.ts`, `test/seat-r3-02-gemini-research-test.mjs` (new) | `npm run typecheck && node test/seat-22-chats-native-safety-test.mjs && node test/seat-r3-02-gemini-research-test.mjs` |
| **03** | **Wave 1** | Core/Slimming Test Alignment & `CHATS_API.md` Docs Parity | `R3-BLD-02`, `R3-BLD-03`, `R3-BLD-04`, `R3-BLD-07` | `test/coverage-test.mjs`, `test/api-documents-test.mjs`, `test/message-wallpaper-core-test.mjs`, `docs/CHATS_API.md`, `test/seat-r3-03-coverage-and-slimming-test.mjs` (new) | `npm run test:coverage && npm run test:slimming && node test/message-wallpaper-core-test.mjs && node test/chats-skills-quickboard-core-test.mjs && npm run docs:managers -- --check && node test/seat-r3-03-coverage-and-slimming-test.mjs` |
| **04** | **Wave 1** | Shared `news-events.ts` (`970` -> `<= 600` LOC) Split | `R3-BLT-01` | `src/shared/news-events.ts`, new `src/shared/news-events-*.ts`, `test/seat-r3-04-news-events-split-test.mjs` (new) | `npm run typecheck && node test/architecture-boundaries-test.mjs && node test/seat-r3-04-news-events-split-test.mjs` |
| **05** | **Wave 1** | Plugin Worker Fail-Closed ESM & Network Sandbox | `R3-SEC-02` | `src/main/plugins/plugin-worker.ts`, `src/main/plugins/worker-host.ts`, `test/seat-r3-05-plugin-sandbox-esm-test.mjs` (new) | `npm run build:server && node test/seat-02-r2-plugin-sandbox-test.mjs && node test/seat-r3-05-plugin-sandbox-esm-test.mjs` |
| **06** | **Wave 1** | Dynamic `APP_HOME`/`SOCKET_PATH`, Seatbelt `EPERM` Coverage & Access Caps | `R3-SEC-01`, `R3-SEC-03` | `src/main/agent-process-isolation.ts`, `src/main/agent-access.ts`, `src/main/remote-agent-access.ts`, `test/seat-r3-06-isolation-access-test.mjs` (new) | `npm run typecheck && node test/seat-01-r2-authz-governance-test.mjs && node test/seat-08-r2-codex-isolation-test.mjs && node test/seat-r3-06-isolation-access-test.mjs` |
| **07** | **Wave 1** | Non-Blocking Async Startup, Lock Release & Quit-Race Safety | `R3-PRF-01` | `src/main/runtime-lock.ts`, `src/main/runtime.ts`, `src/main/daemon.ts`, `src/main/index.ts`, `test/seat-r3-07-async-startup-test.mjs` (new) | `npm run build && npm run build:server && node test/seat-05-persistence-atomic-test.mjs && node test/seat-06-r2-group-delivery-crash-test.mjs && node test/seat-r3-07-async-startup-test.mjs` |
| **08** | **Wave 1** | Main `store.ts` (`1,186` -> `<= 600` LOC) Monolith Split | `R3-BLT-01` | `src/main/store.ts`, new `src/main/store-*.ts`, `test/seat-r3-08-store-split-test.mjs` (new) | `npm run typecheck && node test/architecture-boundaries-test.mjs && node test/seat-05-persistence-atomic-test.mjs && node test/seat-06-persistence-perf-test.mjs && node test/seat-r3-08-store-split-test.mjs` |
| **09** | **Wave 1** | Main `codex-native.ts` (`1,026` -> `<= 600` LOC) Monolith Split | `R3-BLT-01` | `src/main/codex-native.ts`, new `src/main/codex-native-*.ts`, `test/seat-r3-09-codex-split-test.mjs` (new) | `npm run typecheck && node test/architecture-boundaries-test.mjs && node test/seat-08-r2-codex-isolation-test.mjs && node test/seat-r3-09-codex-split-test.mjs` |
| **10** | **Wave 1** | Chats `providers.ts` (`1,143`) Split & Sync Profile Email Discovery | `R3-BLD-05`, `R3-BLT-01` | `src/main/chats/adapters/providers.ts`, new `src/main/chats/adapters/providers-*.ts`, `src/main/chats/relay-auth.ts`, `src/main/chats/profile-sync.ts`, `test/seat-r3-10-providers-profile-sync-test.mjs` (new) | `npm run typecheck && node test/seat-21-relay-and-board-engine-test.mjs && node test/chats-core-test.mjs && node test/seat-r3-10-providers-profile-sync-test.mjs` |
| **11** | **Wave 1** | Chats `chats/store.ts` (`1,033` -> `<= 600` LOC) Monolith Split | `R3-BLT-01` | `src/main/chats/store.ts`, new `src/main/chats/store-*.ts`, `test/seat-r3-11-chats-store-split-test.mjs` (new) | `npm run typecheck && node test/architecture-boundaries-test.mjs && node test/seat-11-chats-drivers-and-store-test.mjs && node test/seat-r3-11-chats-store-split-test.mjs` |
| **12** | **Wave 2** (`01`) | Chats Board CSS A11y, `seat-27` Repair & Board Monolith Split | `R3-WEB-02`, `R3-BLT-02` | `src/renderer/src/styles/chats-board.css`, `src/renderer/src/components/chats/board/BoardComposerBar.tsx`, `src/renderer/src/components/chats/board/BoardHeaderControls.tsx`, `src/renderer/src/components/chats/ChatsCategories.tsx`, new `src/renderer/src/components/chats/board/*.ts*`, `test/seat-27-chats-board-ui-test.mjs` | `npm run build && npm run build:web && node test/seat-27-chats-board-ui-test.mjs && node test/seat-27-chats-board-ui-test.mjs --web` |
| **13** | **Wave 2** (`01`) | Library Renderer Monolith Split (`3` Files `> 700` -> `<= 600` LOC) | `R3-BLT-02` | `src/renderer/src/library/{LibrarySidebar.tsx,LibraryShelfItems.tsx,LibraryFilePreviewBody.tsx}`, new `src/renderer/src/library/*.ts*`, `test/seat-r3-13-library-split-test.mjs` (new) | `npm run build:web && node test/seat-26-library-virtualization-test.mjs && node test/seat-26-library-virtualization-test.mjs --web && node test/seat-r3-13-library-split-test.mjs` |
| **14** | **Wave 2** (`01`) | Group History & Sortable List Hooks Split (`> 700` -> `<= 600` LOC) | `R3-BLT-02` | `src/renderer/src/components/group/useGroupHistoryStream.ts`, new `src/renderer/src/components/group/*.ts*`, `src/renderer/src/chat/useSortableList.ts`, new `src/renderer/src/chat/*.ts*`, `test/seat-r3-14-group-sortable-split-test.mjs` (new) | `npm run build:web && node test/seat-25-chat-monoliths-ui-test.mjs && node test/seat-25-chat-monoliths-ui-test.mjs --web && node test/seat-r3-14-group-sortable-split-test.mjs` |
| **15** | **Wave 2** (`01`) | WebAI Submodule Monolith Split (`6` Files `> 700` -> `<= 600` LOC) | `R3-BLT-02` | `src/renderer/src/components/chats/webai/{useWebAiCharacterActions.ts,WebAiModelControls.tsx,useWebAiSubpageLifecycle.ts,WebAiToolbar.tsx,useWebAiDispatch.ts,WebAiCapabilitySelectors.tsx}`, new `src/renderer/src/components/chats/webai/*.ts*`, `test/seat-r3-15-webai-split-test.mjs` (new) | `npm run build:web && node test/seat-28-webai-markdown-ui-test.mjs && node test/seat-28-webai-markdown-ui-test.mjs --web && node test/seat-r3-15-webai-split-test.mjs` |
| **16** | **Wave 2** (`01`) | Bots & `HomeView` Cleanup (`noUnusedLocals`) + `seat-29` Verification | `R3-BLT-02` | `src/renderer/src/components/HubBotDispatcher.tsx`, `src/renderer/src/components/bots/BotMessageRow.tsx`, `src/renderer/src/components/HomeView.tsx`, new `src/renderer/src/components/bots/*.ts*`, `test/seat-r3-16-bots-home-split-test.mjs` (new) | `npm run typecheck && npm run build && npm run build:web && node test/seat-29-bots-channels-home-ui-test.mjs && node test/seat-29-bots-channels-home-ui-test.mjs --web && node test/seat-r3-16-bots-home-split-test.mjs` |
| **17** | **Wave 2** (`01`) | Command Palette Split & `zh-CN.ts` Translation Parity | `R3-BLD-06`, `R3-BLT-02` | `src/renderer/src/components/GlobalCommandPalette.tsx`, `src/renderer/src/components/command-palette/paletteSources.ts`, new `src/renderer/src/components/command-palette/*.ts*`, `src/renderer/src/i18n/zh-CN.ts`, `test/seat-r3-17-palette-i18n-test.mjs` (new) | `npm run build:web && node test/language-coverage-test.mjs && node test/seat-30-settings-modals-ui-test.mjs && node test/seat-30-settings-modals-ui-test.mjs --web && node test/seat-r3-17-palette-i18n-test.mjs` |

---

## 4. 2-Wave Dependency Plan & Concurrent Coordination

1. **Wave 1 (`Seats 01–11`, immediate independent parallel execution)**:
   - Every Wave 1 seat owns isolated Main, Shared, Test, or single Renderer navigation files (`Seat 01` owns `TeamViews.tsx`).
   - **Priority Anchor (`Seat 01`)**: Restores `<nav className="company-navigation">`, sliding `.nav-active-pill` `ResizeObserver`, and `Cmd/Ctrl+1/2/3` shortcuts in `TeamViews.tsx` (`INTERFACE_CONTRACTS.md §2`), unblocking Wave 2 live full-app Desktop/Web E2E suites.
   - **Priority Typecheck Anchor (`Seat 02`)**: Fixes `buildViewIife` import in `gemini-research.ts` (`R3-BLD-01`), restoring green `npm run typecheck` across the repository.
2. **Wave 2 (`Seats 12–17`, immediate code/component edits; wait on `Seat 01` only for live E2E)**:
   - All 6 Wave 2 seats start immediately on monolith decomposition (`<= 600` target, `<= 650` hard ceiling), CSS A11y (`Seat 12`), `HomeView.tsx` deprecated prop/import cleanup (`Seat 16`), `zh-CN.ts` translation parity (`Seat 17`), and static/component verification.
   - Before running full-app live Desktop/Web Playwright suites (`seat-25..30`), Wave 2 seats check `src/renderer/src/components/TeamViews.tsx` (polling every 20s up to 5 min if `return null` is still present, or cleanly closing after static/component verification with `WAITING_ON_SEAT_01` noted).

---

## 5. Non-Overlap, Read-Only & `AGENTS.md` Rules

1. **Zero File Overlaps**: Every existing file in `§3` appears in **at most 1 seat**. New extracted submodules MUST stay inside the owning seat's feature directory or prefix (`news-events-*.ts`, `store-*.ts`, `codex-native-*.ts`, `providers-*.ts`, `chats/store-*.ts`, `chats/board/*`, `library/*`, `group/*`, `chat/*`, `chats/webai/*`, `bots/*`, `command-palette/*`). New regression tests use `test/seat-r3-XX-*.mjs`.
2. **Strictly Read-Only Across All 17 Seats**:
   - `AGENTS.md`, `API.md`, `PERMISSIONS.md`, `src/shared/api-registry.ts`, `src/main/domains/views-ui.ts`, `src/renderer/src/app/AppHosts.tsx`, `src/renderer/src/components/MessageView.tsx`, `Modules/Tunnel/*`, `resources/chrome-extension/*`, and all existing `test/*.mjs` EXCEPT the 5 explicitly authorized edits:
     - `test/seat-24-appstore-and-transport-test.mjs` (**Seat 01**)
     - `test/coverage-test.mjs`, `test/api-documents-test.mjs`, `test/message-wallpaper-core-test.mjs` (**Seat 03**)
     - `test/seat-27-chats-board-ui-test.mjs` (**Seat 12**)
   - **Never** revert `src/main/domains/views-ui.ts` (current `0.58.1` consolidated navigation model is canonical).
3. **Zero Cycles & Strict Typecheck**: `node test/architecture-boundaries-test.mjs` MUST report `cycles: []` and `npm run typecheck` (`noUnusedLocals: true`) MUST pass with 0 errors.
4. **Product & Data Compatibility**: Strictly `Aexus-Bot` only (`0` `Aexus-Code`/`Work`/`Build` integration). Preserve Team, employee, `nativeSessionRefs`, and workspace identities.
5. **Isolated Hidden-Window & Web Testing + Post-Integration Auto-Install (`AGENTS.md`)**:
   - Work directly on `main` (no extra branches or detached worktrees).
   - Run every test in isolated temporary `AEXUS_BOT_HOME` (`rm -rf` cleanup), deterministic fixtures, zero unapproved billed model calls, hidden desktop windows (`AEXUS_BOT_HIDDEN=1`, NEVER `AEXUS_BOT_HEADLESS=1` when `app.firstWindow()` is awaited), and headless Web Chromium (`--web`).
   - Individual seats do NOT overwrite `/Applications/Aexus Bot.app`; after all 17 seats integrate and pass `§6`, execute:
     1. `python3 build.py`
     2. `npm run install:mac -- --source 'release/mac-arm64/Aexus Bot.app' --force`
     3. Validate `/Applications/Aexus Bot.app` in an isolated hidden-window check, delete build/staging copies (`release/mac-arm64`), unregister non-installed copies from LaunchServices, and silently start via `env -u ELECTRON_RUN_AS_NODE open -g -j --env AEXUS_BOT_BACKGROUND_START=1 '/Applications/Aexus Bot.app'` (confirming zero visible windows).

---

## 6. Canonical Full-Repository Verification Suite

Run in full after Wave 1 (`01`–`11`) and Wave 2 (`12`–`17`) are integrated:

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

Plus all Round 1/2/3 seat suites (`test/seat-01-*.mjs` through `test/seat-30-*.mjs`, `test/seat-24..30 --web`, and `test/seat-r3-02-*.mjs` through `test/seat-r3-17-*.mjs`) with isolated `AEXUS_BOT_HOME` and zero visible windows.
