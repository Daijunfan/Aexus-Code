# Aexus-Bot Post-Round-7 Audit & Round 8 5-Seat Upgrade Plan

> **Repository**: `/Users/djf/develop/CS/Aexus-Bot` (`v0.58.1`, `main` branch, `HEAD` `9d0e5fe` + working-tree Round 1–7 changes)
> **Scope**: Strictly **`Aexus-Bot` only** — zero external-repo references, zero breaking changes to standalone Desktop/Web/CLI behavior, and 100% preservation of all existing user data, workspaces, `nativeSessionRefs`, employee engines, and team/employee identities.
> **Authoring Mode**: Strictly **design-only / audit-only** — zero runtime source code, existing tests, or build configs were modified in producing this plan (`docs/upgrade-round8/` only).

---

## 1. Executive Summary

### 1.1 Empirical Post-Round-7 Verification Outcomes (`ROUND7_VERIFICATION.md`)

Independent read-only verification in isolated temporary `AEXUS_BOT_HOME` (`AEXUS_BOT_HIDDEN=1` / `--web`, zero repo source/test edits) against the post-Round-7 `/Users/djf/develop/CS/Aexus-Bot` worktree established:

1. **Static, Build, Docs, Contract & Technical Release (`12/12 PASS`)**:
   - `npm run typecheck`, `npm run build`, `npm run build:web`, `npm run build:server`, `npm run docs:managers -- --check` (`582` CLI entries), `node test/architecture-boundaries-test.mjs` (`857` files, `4609` edges, `cycles: []`), `node test/cli-contract-test.mjs` (`849` payloads, `499` routes), `npm run test:coverage` (`PASS=362 FAIL=0`), `npm run test:slimming` (search 6000 private msgs median `1.40ms`, p95 `2.04ms`), `node test/language-coverage-test.mjs` (`4950` translations, `2147` call sites), `python3 -m unittest discover -s Modules/Tunnel/tests -v` (`46` tests: `42` ok, `4` skipped `TUNNEL_LIVE=1`), and `npm run release:check -- --technical` (`1654` files, `0` failures) ALL passed.
2. **Round 7 Suites (`9/9 PASS`) & Seat-10 Realigned Suites (`17/17 PASS`)**:
   - All 9 new `test/seat-r7-01..09-*.mjs` suites and all 17 commands across the 12 realigned `test/seat-*.mjs` suites passed cleanly (`0` failures).
3. **Round 5–6 Carried Parity Suites (`24/26 PASS`, `2 FAIL` Regression `R8-REG-01`)**:
   - `seat-r6-01..11` (`+ r6-11 --web`), `seat-r5-01..11`, and `seat-26 --web` ALL passed.
   - **Confirmed Round 7 Regression (`R8-REG-01`)**: `test/seat-r5-12-web-transport-pdf-parity-test.mjs` (both desktop `AEXUS_BOT_HIDDEN=1` and `--web`) failed at `:450` because Round 7 wrapped `workbench.css` in `@layer surfaces` while `src/renderer/src/assets/plugins.css` (imported by `ConversationWorkspace.tsx:12`) remained unlayered, overriding `.employee-files .file-toolbar` (`display: grid` -> `flex`) and `.file-list` (`padding: 72px 6px 8px` -> `8px`) so `.file-toolbar` covered `.file-row`. (`src/renderer/src/library/library-shelf-stage.css` is also unlayered.)
4. **Live `bin/agents` & `serve --web` Smoke (`2/2 PASS`)**:
   - `node bin/agents --help` and `serve --web` (`223ms` ready, `401 -> 200` auth, `status --json`, `SIGTERM` `18ms`, `stderr: ""`) passed cleanly.

### 1.2 Additional Deep Adversarial Audit Findings (`AUDIT_REPORT.md`)

- **Main-Process Embed Restart, Plugin Teardown & IPC (`R8-MAIN-01..03`)**: `offscreenRenderPool.dispose()` permanently bricks the singleton pool across `EmbeddedBotHost.stop()` -> `start()`, `cleanupResources()` never resets `setVisualHtmlRenderer(null)`, `attachPluginDesktop.dispose()` omits `setPluginWindowDriver(undefined)` and open-record destruction, and `ipc.ts:367` has `el.scrollWidth<=el.scrollWidth` breaking horizontal-only `ui.wheel`.
- **Security, Cross-Cloud Migration & Scheduler Authz (`R8-MIG-01/02`, `R8-SEC-01`)**: `Modules/Tunnel/migration_stream.py:249-258` lets Windows drive-relative tar entries (`C:evil.txt`) escape staging; `src/main/storage-migration-local.ts:200-237` uses `fs.existsSync` allowing dangling symlink overwrites; `src/main/scheduler/service.ts:620,640,642` returns unsanitized `pendingEvents` instead of `projectJobForCaller`.
- **Remaining Embedded Sibling-View Isolation Gaps (`R8-CSS-01`, `R8-EMBED-01..04`)**: `web.css:82-91` `?embed=1` portal-host sizing collision, inline raw `vw`/`dvh` styles (`ShortcutCheatsheetModal.tsx`, `LibraryQuickLookSidebar.tsx`, `LibraryDocumentViewer.tsx`), unportaled `LibraryCategoryModal.tsx`, 12 files with unscoped `document.querySelector` / `document.querySelectorAll('[aria-modal="true"]')` or missing `[data-host-visible="false"]`, static custom `portalContainer` ghost offsets, 6 global `window` `keydown` hijackers (`Cmd+\`, `J/K/Enter/Esc`, `Cmd+F`), and `AexusBotRoot.tsx` `retainedModuleEventHandlers` cross-instance leak.

All **12 verified findings** partition into **5 strictly disjoint seats (`01`–`05`)** (`<= 15` cap, **0 file overlaps**, **1-shot simultaneous dispatch**).

---

## 2. Directory Guide

```text
docs/upgrade-round8/
├── README.md                  # This file: summary, 5-seat matrix, non-overlap/install rules & verification suite
├── ROUND7_VERIFICATION.md     # Complete post-Round-7 empirical verification report
├── AUDIT_REPORT.md            # Complete finding catalog with verified files, lines, symbols & owners
├── INTERFACE_CONTRACTS.md     # Frozen cross-seat contracts (§1–§5) enabling safe 1-shot simultaneous dispatch
├── WORKER_PROMPT.md           # Single self-contained editable Chinese worker prompt ending with `席位号：01-05`
└── seats/
    └── SEAT-01.md .. SEAT-05.md  # Disjoint per-seat execution specs (`Seat 01`..`Seat 05`)
```

---

## 3. Complete 5-Seat Summary Matrix (`0` Overlaps Verified)

| Seat | Title | Scope / Findings | Exact Writable Files (Strictly Disjoint) | Primary Verification |
|---|---|---|---|---|
| **01** | Embeddable Main-Process Restart Lifecycle, Plugin Driver Teardown & `ui.wheel` Fix | `R8-MAIN-01`, `R8-MAIN-02`, `R8-MAIN-03` | `src/main/offscreen-render-pool.ts`, `src/main/electron/host.ts`, `src/main/plugins/windows.ts`, `src/main/plugins/desktop.ts`, `src/main/electron/ipc.ts`, `test/seat-r8-01-main-restart-teardown-wheel-test.mjs` *(new)* | `npm run typecheck && node test/seat-r7-01-embedded-main-host-test.mjs && node test/seat-r8-01-main-restart-teardown-wheel-test.mjs` |
| **02** | Cross-Cloud Migration Drive Escape, Local Symlink Guard & Scheduler Event Projection | `R8-MIG-01`, `R8-MIG-02`, `R8-SEC-01` | `Modules/Tunnel/migration_stream.py`, `src/main/storage-migration-local.ts`, `src/main/scheduler/service.ts`, `Modules/Tunnel/tests/test_migration_drive_escape.py` *(new)*, `test/seat-r8-02-migration-symlink-scheduler-authz-test.mjs` *(new)* | `python3 -m unittest discover -s Modules/Tunnel/tests -v && node test/seat-r8-02-migration-symlink-scheduler-authz-test.mjs` |
| **03** | CSS Cascade Layer Regression (`plugins.css`/`library-shelf-stage.css`), `?embed=1` `web.css` & Inline Viewport Units | `R8-REG-01`, `R8-CSS-01` | `src/renderer/src/assets/plugins.css`, `src/renderer/src/library/library-shelf-stage.css`, `src/renderer/src/web/web.css`, `src/renderer/src/components/ShortcutCheatsheetModal.tsx`, `src/renderer/src/library/LibraryQuickLookSidebar.tsx`, `src/renderer/src/library/LibraryDocumentViewer.tsx`, `test/seat-r8-03-css-layers-embed-viewport-test.mjs` *(new)* | `npm run build && npm run build:web && node test/seat-r5-12-web-transport-pdf-parity-test.mjs --web && node test/seat-r8-03-css-layers-embed-viewport-test.mjs --web` |
| **04** | Scoped Modals/Overlays, `LibraryCategoryModal` Portal & Embedded Ghost Positioning | `R8-EMBED-01`, `R8-EMBED-02` | `src/renderer/src/library/LibraryCategoryModal.tsx`, `src/renderer/src/office/useDialogFocus.ts`, `src/renderer/src/library/libraryText.ts`, `src/renderer/src/office/OfficeForms.tsx`, `src/renderer/src/components/MessageSelectionBar.tsx`, `src/renderer/src/components/Dropdown.tsx`, `src/renderer/src/components/private/usePrivateSessionLifecycle.ts`, `src/renderer/src/components/group/useGroupReadAndPresence.ts`, `src/renderer/src/components/group/useGroupComposerDraft.ts`, `src/renderer/src/chat/useReplyRead.ts`, `src/renderer/src/chat/AgentLivePeekDrawer.tsx`, `src/renderer/src/components/SettingsPanel.tsx`, `src/renderer/src/chat/MessageAttachments.tsx`, `src/renderer/src/chat/MessageImageViewer.tsx`, `test/seat-r8-04-scoped-dialogs-portals-test.mjs` *(new)* | `npm run typecheck && npm run build && node test/seat-r8-04-scoped-dialogs-portals-test.mjs --web` |
| **05** | Scoped Embedded Keyboard Shortcuts & Multi-Root `AexusBotRoot` Hygiene | `R8-EMBED-03`, `R8-EMBED-04` | `src/renderer/src/chat/useChannelKeyboardTriage.ts`, `src/renderer/src/components/MessageView.tsx`, `src/renderer/src/components/LibraryView.tsx`, `src/renderer/src/components/bots/useBotChannelFeed.ts`, `src/renderer/src/components/bots/BotChannelModals.tsx`, `src/renderer/src/runtime/AexusBotRoot.tsx`, `test/seat-r8-05-scoped-shortcuts-root-hygiene-test.mjs` *(new)* | `npm run typecheck && npm run build && node test/seat-r7-03-root-scoping-lifecycle-test.mjs --web && node test/seat-r8-05-scoped-shortcuts-root-hygiene-test.mjs --web` |

---

## 4. Non-Overlap, Read-Only & `AGENTS.md` Rules

1. **One-Shot Simultaneous Dispatch (`01`→`05`)**: All 5 seats have **0 file overlaps** and frozen `INTERFACE_CONTRACTS.md` contracts. Launch all 5 workers simultaneously; if a peer is mid-edit causing transient `typecheck`/`build` noise, poll every 20s up to 5 min before reporting `WAITING_ON_SEAT_XX`.
2. **Globally Read-Only Across All 5 Seats**:
   - `AGENTS.md`, `API.md`, `PERMISSIONS.md`, `package.json`, `package-lock.json`, `build.py`, `tsconfig.json`, `electron.vite.config.ts`, `vite.web.config.ts`
   - `src/shared/*`, `src/main/runtime.ts`, `src/main/server.ts`, `src/main/store*.ts`, `src/main/authorization.ts`, `src/main/visual/renderer.ts`, `src/main/index.ts`, `src/preload/*`
   - `src/renderer/src/i18n/zh-CN.ts` (never introduce any new `uiText('...')` key missing from `zh-CN.ts`)
   - `src/renderer/src/main.tsx`, `src/renderer/src/embed.ts`, `src/renderer/src/runtime/hostContext.tsx`, `src/renderer/src/runtime/embedStyles.ts`, `src/renderer/src/chat/useMessageSurfaceVisible.ts`, `src/renderer/src/styles/*`
   - All existing `test/*.mjs`, `test/fixtures/*`, and `Modules/Tunnel/tests/*.py` (only new `seat-r8-*` / `test_migration_drive_escape.py` files may be added).
3. **Isolated Hidden-Window & Web Testing + Post-Integration Auto-Install (`AGENTS.md`)**:
   - Work directly on `main` (no extra branches or detached worktrees).
   - Run all tests in isolated temporary `AEXUS_BOT_HOME` (`rm -rf` cleanup), deterministic fixtures, zero unapproved billed model calls, hidden desktop windows (`AEXUS_BOT_HIDDEN=1`), and headless Chromium (`--web`).
   - Individual seats do **not** overwrite `/Applications/Aexus Bot.app`; after all 5 seats integrate and pass `§5`, execute:
     1. `python3 build.py`
     2. `npm run install:mac -- --source 'release/mac-arm64/Aexus Bot.app' --force`
     3. Validate `/Applications/Aexus Bot.app` in an isolated hidden-window check, remove `release/mac-arm64` build/staging copies and unregister temporary LaunchServices registrations, and silently launch via `env -u ELECTRON_RUN_AS_NODE open -g -j --env AEXUS_BOT_BACKGROUND_START=1 '/Applications/Aexus Bot.app'` (confirming zero visible windows).

---

## 5. Canonical Full-Repository Verification Suite

Run in full after all 5 seats are integrated:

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
node test/language-coverage-test.mjs
python3 -m unittest discover -s Modules/Tunnel/tests -v
npm run release:check -- --technical
```

Plus (all in isolated `AEXUS_BOT_HOME` with `AEXUS_BOT_HIDDEN=1` / `--web`):
- All 5 new Round 8 suites (`test/seat-r8-01-*.mjs` .. `test/seat-r8-05-*.mjs`)
- `test/seat-r5-12-web-transport-pdf-parity-test.mjs` (both desktop `AEXUS_BOT_HIDDEN=1` and `--web`)
- All 9 Round 7 suites (`test/seat-r7-01-*.mjs` .. `test/seat-r7-09-*.mjs`)
- All 12 Seat-10-realigned suites (`seat-r6-12/13/14`, `seat-r3-17`, `seat-r4-07/08/10`, `seat-r5-13`, `seat-24/27/28/29`) and `seat-r6-01` .. `seat-r6-11`, `seat-r5-01` .. `seat-r5-11`, `seat-26 --web`
- Live `node bin/agents serve --web` health/auth/status/`SIGTERM` smoke check.
