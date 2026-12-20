# Aexus-Bot Post-Round-6 Audit & Round 7 10-Seat Upgrade Plan

> **Repository**: `/Users/djf/develop/CS/Aexus-Bot` (`v0.58.1`, `main` branch, `HEAD` `9d0e5fe` + working-tree Round 1–6 changes)
> **Scope**: Strictly **`Aexus-Bot` only** — zero external-repo references, zero breaking changes to standalone Desktop/Web/CLI behavior, and 100% preservation of all existing user data, workspaces, `nativeSessionRefs`, employee engines, and team/employee identities.
> **Authoring Mode**: Strictly **design-only / audit-only** — zero runtime source code, existing tests, or build configs were modified in producing this plan (`docs/upgrade-round7/` only).

---

## 1. Executive Summary

### 1.1 Empirical Post-Round-6 Verification Outcomes (`ROUND6_VERIFICATION.md`)

Independent read-only verification in isolated temporary `AEXUS_BOT_HOME` (`AEXUS_BOT_HIDDEN=1` / `--web`, `GIT_STATUS_UNCHANGED=1`) against the post-Round-6 `/Users/djf/develop/CS/Aexus-Bot` worktree established:

1. **Static, Build, Docs, Contract & Technical Release (`12/12 PASS`)**:
   - `npm run typecheck`, `npm run build`, `npm run build:web`, `npm run build:server`, `npm run docs:managers -- --check` (`582` CLI entries), `node test/architecture-boundaries-test.mjs` (`851` files, `4530` edges, `cycles: []`), `node test/cli-contract-test.mjs` (`849` payloads, `499` routes), `npm run test:coverage` (`PASS=361 FAIL=0`), `npm run test:slimming` (9 chained checks; search 6000 msgs median `1.62ms`, p95 `1.92ms`), `node test/language-coverage-test.mjs` (`4950` translations, `2147` call sites), `python3 -m unittest discover -s Modules/Tunnel/tests -v` (`46` tests: `42` ok, `4` skipped `TUNNEL_LIVE=1`), and `npm run release:check -- --technical` (`1654` files, `0` failures) ALL pass.
2. **Round 6 & Parity Sweeps (`26/43 PASS`, `17 FAIL` across `12` `test/seat-*.mjs` files + `test/fixtures/e2e-harness.mjs:584`)**:
   - `seat-r6-01` .. `seat-r6-11` (`+ r6-11 --web`), `seat-r5-01` .. `seat-r5-12` (`+ r5-12 --web`), and `seat-26 --web` ALL pass (`0` Core/Main/Engine/Tunnel/Storage/Packaging/CLI failures).
   - **Confirmed Mission A Drift (`R7-QA-01`)**: `17` command invocations across `12` `test/seat-*.mjs` files (`r6-12/13/14`, `r3-17`, `r4-07/08/10`, `r5-13`, `seat-24/27/28/29`) + `test/fixtures/e2e-harness.mjs:584` fail because of post-Round-6 `bb60490` / `AexusBotRoot` renderer consolidation/deletion (`chats/*` retired, `ChannelPostDetail`/`ChannelConversation`/`TeamViews` removed, `ErrorBoundary` moved to `AexusBotRoot.tsx`, `.company-navigation` no longer rendered in TSX).
3. **Standalone `bin/agents` & `serve --web` Live Smoke (`1/1 PASS`)**:
   - `node bin/agents --help`, `serve --web` startup (`0.21s`), `/api/health` (`200`), unauthenticated `/api/bootstrap` (`401` -> `POST /api/login` -> `200`), `status --json`, and clean `SIGTERM` shutdown (`0.02s`) ALL pass cleanly.
4. **Remaining Code Residuals (`R7-UI-02`, `R6-UI-05` -> `R7-CSS-01/02`)**:
   - `src/renderer/src/web/clientId.ts:1-11` still reads `sessionStorage` directly instead of delegating to `transport.ts:66-78`.
   - Raw `100vh`/`vh`/`100vw` rules remain in `styles/*.css` and `web/web.css`.

### 1.2 Sibling-View Embeddability Readiness Inside `Aexus-Bot` (Mission B)

Auditing every runtime boundary strictly inside `Aexus-Bot` uncovered **12 concrete architectural blockers** preventing safe mount/unmount as a sibling view alongside another view in a host app while keeping standalone Desktop/Web/CLI 100% intact:

- **Main Process & IPC/Protocol (`R7-MAIN-01`, `R7-MAIN-02`)**: `src/main/index.ts` is a top-level singleton monolith; `registerDesktopIpc` `dispose()` leaks `ipcMain` handlers and global callbacks, hardcodes standalone origins, and lacks `ipcChannelPrefix` across `ipc.ts` and `ui.ts`.
- **Preload, Transport & Store (`R7-XPORT-01`, `R7-STORE-01`)**: `preload/index.ts` exposes globals at import time; `configureApiTransport`, `readSnapshot.ts`, `scrollbars.ts`, `surfaceMotion.ts`, `hubRouter.ts`, and `sessionStore.ts` bind irreversible global listeners/timers or mutate `document.documentElement`.
- **Root Scoping, Chrome, Portals & Observers (`R7-EMBED-01..04`, `R7-PORTAL-01/02`, `R7-ROOT-01`)**: `ErrorBoundary` sits outside `.aexus-bot-root` and calls `window.location.reload()`; `AppPreferencesSync`/`useAppNavigation`/`i18n`/`usePaletteKeyboardAndPreview` hijack `document.documentElement`; `main.tsx` keeps direct `.css` imports (required by 30+ tests) while `embed.ts` needs `embedStyles.ts` independently importing embeddable `@layer` stylesheets; `HomeWorkspaceRail` hides the entire toolbar in embedded mode; `onOpenFileInEditor` has 0 call sites; `26+` components portal to `document.body` and `18+` components observe/read `document.documentElement`; `BotEmbeddedView` does not detach its native `WebContentsView` when `host.visible === false`.
- **CSS Isolation & Typed Barrels (`R7-CSS-01/02`, `R7-EMBED-05`)**: `:root`/`html`/`body` rules leak tokens globally (requiring `:is(.aexus-bot-root, :root:not([data-aexus-embedded="true"]))` with ref-counted `data-aexus-embedded="true"` on `<html>` when embedded, plus `@layer views` & `:is(body, .aexus-bot-portal-host)` in `web/web.css`), `container-type: size` needs flex sizing to prevent `0px` collapse, and no typed internal embed barrels or sibling-view E2E tests exist yet.

All 15 Mission A + Mission B findings partition into **10 strictly disjoint seats (`01`–`10`)** (`<= 15` cap, **0 file overlaps**, **1-shot simultaneous dispatch**).

---

## 2. Directory Guide

```text
docs/upgrade-round7/
├── README.md                  # This file: summary, 10-seat matrix, non-overlap/install rules & verification suite
├── ROUND6_VERIFICATION.md     # Complete post-Round-6 empirical verification report (39 PASS, 17 FAIL, 4 skipped)
├── AUDIT_REPORT.md            # Complete Mission A + Mission B finding catalog with verified files, lines, symbols & owners
├── INTERFACE_CONTRACTS.md     # Frozen cross-seat contracts (§1–§5) enabling safe 1-shot simultaneous dispatch
├── WORKER_PROMPT.md           # Single self-contained editable Chinese worker prompt ending with `席位号：01-10`
└── seats/
    └── SEAT-01.md .. SEAT-10.md  # Disjoint per-seat execution specs (`Seat 01`..`Seat 10`)
```

---

## 3. Complete 10-Seat Summary Matrix (`0` Overlaps Verified)

| Seat | Title | Scope / Findings | Exact Writable Files (Strictly Disjoint) | Primary Verification |
|---|---|---|---|---|
| **01** | Embeddable Main-Process Desktop Host & Disposable IPC/Protocol | `R7-MAIN-01`, `R7-MAIN-02` | `src/main/electron/ipc.ts`, `src/main/electron/host.ts` *(new)*, `src/main/index.ts`, `src/main/ui.ts`, `test/seat-r7-01-embedded-main-host-test.mjs` *(new)* | `npm run typecheck && node test/architecture-boundaries-test.mjs && node test/seat-r7-01-embedded-main-host-test.mjs` |
| **02** | Preload Bridge Factory, Transport/Store/Snapshot Teardown & `clientId.ts` Sync | `R7-UI-02`, `R7-XPORT-01`, `R7-STORE-01` | `src/preload/bridge.ts` *(new)*, `src/preload/index.ts`, `src/renderer/src/api.ts`, `src/renderer/src/readSnapshot.ts`, `src/renderer/src/web/clientId.ts`, `src/renderer/src/state/sessionStore.ts`, `src/renderer/src/scrollbars.ts`, `src/renderer/src/chat/surfaceMotion.ts`, `src/renderer/src/navigation/hubRouter.ts`, `test/seat-r7-02-preload-transport-lifecycle-test.mjs` *(new)* | `npm run typecheck && npm run build && node test/seat-r7-02-preload-transport-lifecycle-test.mjs` |
| **03** | Scoped `AexusBotRoot`, Portal Host, `HostRuntimeContext`, `embedStyles` & Root Isolation | `R7-EMBED-01`, `R7-EMBED-02` | `src/renderer/src/runtime/hostContext.tsx`, `src/renderer/src/runtime/AexusBotRoot.tsx`, `src/renderer/src/runtime/index.ts`, `src/renderer/src/runtime/embedStyles.ts` *(new)*, `src/renderer/src/main.tsx`, `src/renderer/src/App.tsx`, `src/renderer/src/app/AppPreferencesSync.tsx`, `src/renderer/src/app/useAppNavigation.ts`, `src/renderer/src/i18n/index.ts`, `src/renderer/src/components/ErrorBoundary.tsx`, `src/renderer/src/components/useBeforeUnloadGuard.ts`, `src/renderer/src/components/command-palette/usePaletteKeyboardAndPreview.ts`, `test/seat-r7-03-root-scoping-lifecycle-test.mjs` *(new)* | `npm run typecheck && npm run build && npm run build:web && node test/seat-r7-03-root-scoping-lifecycle-test.mjs --web` |
| **04** | Embedded Workspace Toolbar, Scoped Shortcuts & `onOpenFileInEditor` Wiring | `R7-EMBED-03`, `R7-EMBED-04` | `src/renderer/src/components/HomeView.tsx`, `src/renderer/src/components/home/HomeWorkspaceRail.tsx`, `src/renderer/src/components/home/useHomeNavigationHistory.ts`, `src/renderer/src/components/FileWorkspace.tsx`, `src/renderer/src/library/LibraryFileInspector.tsx`, `src/renderer/src/chat/RichMessageText.tsx`, `src/renderer/src/chat/MessageVisualCard.tsx`, `test/seat-r7-04-embedded-chrome-editor-callback-test.mjs` *(new)* | `npm run typecheck && npm run build && node test/seat-r6-11-i18n-multitab-save-test.mjs --web && node test/seat-r7-04-embedded-chrome-editor-callback-test.mjs --web` |
| **05** | Scoped Portals Batch 1 (Chat, Messenger, Menu, Drawer, Dialogs, Placement & Drag Ghosts) | `R7-PORTAL-01` | `src/renderer/src/components/AppSelect.tsx`, `src/renderer/src/components/MessageMenu.tsx`, `src/renderer/src/components/HubQuickPeekDrawer.tsx`, `src/renderer/src/components/HubBotDispatcher.tsx`, `src/renderer/src/components/MessageWorkspace.tsx`, `src/renderer/src/components/ChatQuestions.tsx`, `src/renderer/src/components/ConversationSharedFiles.tsx`, `src/renderer/src/components/ConversationDownload.tsx`, `src/renderer/src/components/EmployeeDeleteDialog.tsx`, `src/renderer/src/components/PrivateConversationFiles.tsx`, `src/renderer/src/components/group/GroupConversationHeader.tsx`, `src/renderer/src/components/group/GroupComposerFooter.tsx`, `src/renderer/src/chat/QuoteSelection.tsx`, `src/renderer/src/chat/quoteSelectionPlacement.ts`, `src/renderer/src/chat/ReplyPreview.tsx`, `src/renderer/src/chat/VoiceRecorder.tsx`, `src/renderer/src/chat/MessageImageViewer.tsx`, `src/renderer/src/chat/MessageAttachments.tsx`, `src/renderer/src/chat/messageExpressionMotion.ts`, `src/renderer/src/chat/sortableListPointer.ts`, `src/renderer/src/chat/sortableListGeometry.ts`, `test/seat-r7-05-scoped-portals-chat-test.mjs` *(new)* | `npm run typecheck && npm run build && node test/seat-r7-05-scoped-portals-chat-test.mjs --web` |
| **06** | Scoped Portals Batch 2 + Root-Scoped `MutationObserver` / Visibility / Theme Readers | `R7-PORTAL-02`, `R7-ROOT-01` | `src/renderer/src/library/LibraryQuickLookModal.tsx`, `src/renderer/src/library/LibraryDialogs.tsx`, `src/renderer/src/library/CloudHostModal.tsx`, `src/renderer/src/library/StorageBreakdownModal.tsx`, `src/renderer/src/components/LibraryAccessDialog.tsx`, `src/renderer/src/components/BotNativeManager.tsx`, `src/renderer/src/components/BotWorkerParts.tsx`, `src/renderer/src/components/bots/ChatSkillBadges.tsx`, `src/renderer/src/components/bots/BotChannelModals.tsx`, `src/renderer/src/components/bots/ChatsSkillModal.tsx`, `src/renderer/src/components/bots/BotEmbeddedView.tsx`, `src/renderer/src/chat/useMessageSurfaceVisible.ts`, `src/renderer/src/chat/useMessageChrome.ts`, `src/renderer/src/chat/ConversationSearch.tsx`, `src/renderer/src/chat/MessageWallpaper.tsx`, `src/renderer/src/components/EmployeeTerminal.tsx`, `src/renderer/src/components/AmbientFeedbackIsland.tsx`, `src/renderer/src/components/BotDirectory.tsx`, `src/renderer/src/components/EngineSettings.tsx`, `src/renderer/src/components/LibraryView.tsx`, `src/renderer/src/components/MessageView.tsx`, `src/renderer/src/components/ShortcutCheatsheetModal.tsx`, `src/renderer/src/components/ChannelPostActions.tsx`, `src/renderer/src/components/ChannelSourcesDialog.tsx`, `src/renderer/src/components/useChannelReading.ts`, `src/renderer/src/components/settings/SettingsAppearanceSection.tsx`, `src/renderer/src/components/private/usePrivateTranscriptDerived.ts`, `src/renderer/src/components/group/GroupComposer.tsx`, `src/renderer/src/components/group/GroupMessageRow.tsx`, `test/seat-r7-06-scoped-portals-observers-test.mjs` *(new)* | `npm run typecheck && npm run build && node test/seat-r7-06-scoped-portals-observers-test.mjs --web` |
| **07** | CSS Layer & Root Scoping Batch 1 (Tokens, Themes, Base, Chrome, Overlays & Layout) | `R7-CSS-01`, `R6-UI-05` | `src/renderer/src/styles/tokens.css`, `src/renderer/src/styles/themes.css`, `src/renderer/src/styles/base.css`, `src/renderer/src/styles/standalone-reset.css`, `src/renderer/src/styles/panels.css`, `src/renderer/src/styles/workbench.css`, `src/renderer/src/styles/application-launcher.css`, `src/renderer/src/styles/company-views.css`, `src/renderer/src/styles/team-layout.css`, `src/renderer/src/styles/surfaces.css`, `src/renderer/src/styles/session.css`, `src/renderer/src/styles/chat.css`, `src/renderer/src/styles/shared.css`, `src/renderer/src/styles/collaboration.css`, `src/renderer/src/styles/scrollbars.css`, `src/renderer/src/styles/fragments.css`, `src/renderer/src/styles/ambient-motion.css`, `src/renderer/src/styles/desktop-quit.css`, `src/renderer/src/styles/message-bubble-contour.css`, `test/seat-r7-07-css-scoping-core-test.mjs` *(new)* | `npm run build && npm run build:web && node test/seat-r7-07-css-scoping-core-test.mjs --web` |
| **08** | CSS Layer & Root Scoping Batch 2 (Views, Messenger, Library, Channels, Bots, Settings & `web.css`) | `R7-CSS-02`, `R6-UI-05` | `src/renderer/src/styles/audio-playback.css`, `src/renderer/src/styles/avatar-surfaces.css`, `src/renderer/src/styles/board-engine.css`, `src/renderer/src/styles/bot-directory.css`, `src/renderer/src/styles/bot-native-manager.css`, `src/renderer/src/styles/bot-workers.css`, `src/renderer/src/styles/bots-command-craft.css`, `src/renderer/src/styles/channel-access.css`, `src/renderer/src/styles/channel-avatar.css`, `src/renderer/src/styles/channel-discussion.css`, `src/renderer/src/styles/channel-engines.css`, `src/renderer/src/styles/channel-posts.css`, `src/renderer/src/styles/channel-profile.css`, `src/renderer/src/styles/channels.css`, `src/renderer/src/styles/chats-skills.css`, `src/renderer/src/styles/composer-actions.css`, `src/renderer/src/styles/conversation-controls.css`, `src/renderer/src/styles/conversation-notice.css`, `src/renderer/src/styles/conversation-workspaces.css`, `src/renderer/src/styles/creation-forms.css`, `src/renderer/src/styles/emoji-picker.css`, `src/renderer/src/styles/employee-profile.css`, `src/renderer/src/styles/employee-workbench.css`, `src/renderer/src/styles/group-avatar.css`, `src/renderer/src/styles/group-cards.css`, `src/renderer/src/styles/group-chat.css`, `src/renderer/src/styles/group-hub.css`, `src/renderer/src/styles/group-message-layout.css`, `src/renderer/src/styles/group-settings.css`, `src/renderer/src/styles/group-stickers.css`, `src/renderer/src/styles/group-surfaces.css`, `src/renderer/src/styles/group-thread.css`, `src/renderer/src/styles/hub-bridge.css`, `src/renderer/src/styles/library-modals.css`, `src/renderer/src/styles/library-native.css`, `src/renderer/src/styles/math-formula.css`, `src/renderer/src/styles/message-categories.css`, `src/renderer/src/styles/message-collaboration.css`, `src/renderer/src/styles/message-identity.css`, `src/renderer/src/styles/message-management.css`, `src/renderer/src/styles/message-media-layout.css`, `src/renderer/src/styles/message-navigation.css`, `src/renderer/src/styles/message-polish.css`, `src/renderer/src/styles/message-send.css`, `src/renderer/src/styles/message-sorting.css`, `src/renderer/src/styles/message-surface.css`, `src/renderer/src/styles/message-viewport.css`, `src/renderer/src/styles/message-workspace.css`, `src/renderer/src/styles/messages.css`, `src/renderer/src/styles/messenger.css`, `src/renderer/src/styles/native-composer.css`, `src/renderer/src/styles/native-input-context.css`, `src/renderer/src/styles/product-density.css`, `src/renderer/src/styles/rich-message-text.css`, `src/renderer/src/styles/runtime-settings.css`, `src/renderer/src/styles/settings-library-craft.css`, `src/renderer/src/styles/settings-schedules.css`, `src/renderer/src/styles/settings-studio.css`, `src/renderer/src/styles/shared-files.css`, `src/renderer/src/styles/storage-migration.css`, `src/renderer/src/styles/view-preferences.css`, `src/renderer/src/styles/visual-cards.css`, `src/renderer/src/styles/voice-recorder.css`, `src/renderer/src/styles/workspace-chrome.css`, `src/renderer/src/styles/workspace-design.css`, `src/renderer/src/web/web.css`, `test/seat-r7-08-css-scoping-views-test.mjs` *(new)* | `npm run build && npm run build:web && node test/seat-r7-08-css-scoping-views-test.mjs --web` |
| **09** | Internal Embed Barrels & Host-App Sibling-View E2E Verification | `R7-EMBED-05` | `src/renderer/src/embed.ts` *(new)*, `src/main/electron/embed.ts` *(new)*, `src/preload/embed.ts` *(new)*, `test/seat-r7-09-embed-sibling-view-e2e-test.mjs` *(new)* | `npm run typecheck && node test/architecture-boundaries-test.mjs && node test/seat-r7-09-embed-sibling-view-e2e-test.mjs --web` |
| **10** | Post-`bb60490` Stale Static Test & Harness Realignment (All 12 Failing Suites) | `R7-QA-01` | `test/fixtures/e2e-harness.mjs`, `test/seat-r6-12-web-clientid-auth-parity-test.mjs`, `test/seat-r6-13-external-links-web-parity-test.mjs`, `test/seat-r6-14-a11y-quicklook-dvh-test.mjs`, `test/seat-r3-17-palette-i18n-test.mjs`, `test/seat-r4-07-external-links-parity-test.mjs`, `test/seat-r4-08-a11y-theme-boundary-test.mjs`, `test/seat-r4-10-ui-parity-smoke-test.mjs`, `test/seat-r5-13-frontend-lifecycle-a11y-perf-test.mjs`, `test/seat-24-appstore-and-transport-test.mjs`, `test/seat-27-chats-board-ui-test.mjs`, `test/seat-28-webai-markdown-ui-test.mjs`, `test/seat-29-bots-channels-home-ui-test.mjs` | All 12 realigned `test/seat-*.mjs` suites pass (desktop `AEXUS_BOT_HIDDEN=1` & `--web` where supported) |

---

## 4. Non-Overlap, Read-Only & `AGENTS.md` Rules

1. **One-Shot Simultaneous Dispatch (`01`→`10`)**: All 10 seats have **0 file overlaps** across `192` files (`86` total CSS files = `19` Seat 07 + `66` Seat 08 + `1` read-only `plugin-access.css`) and frozen `INTERFACE_CONTRACTS.md` signatures. Launch all 10 workers simultaneously; if a peer is mid-edit causing transient `typecheck`/`build` noise, poll every 20s up to 5 min before reporting `WAITING_ON_SEAT_XX`.
2. **Globally Read-Only Across All 10 Seats**:
   - `AGENTS.md`, `API.md`, `PERMISSIONS.md`, `package.json`, `package-lock.json`, `build.py`, `tsconfig.json`, `electron.vite.config.ts`, `vite.web.config.ts`
   - `src/shared/*`, `src/main/runtime.ts`, `src/main/server.ts`, `src/main/store*.ts`, `src/main/authorization.ts`, `src/main/bot-bridge/electron-host*.ts`
   - `src/renderer/src/i18n/zh-CN.ts` (Seats 01–09 must **NOT** add any new `uiText('...')` key missing from `zh-CN.ts`)
   - `src/renderer/src/styles/plugin-access.css`, `src/renderer/src/pluginHost.tsx`
   - All existing `test/*.mjs` except the 13 test/fixture files explicitly owned by Seat 10.
3. **Isolated Hidden-Window & Web Testing + Post-Integration Auto-Install (`AGENTS.md`)**:
   - Work directly on `main` (no extra branches or detached worktrees).
   - Run all tests in isolated temporary `AEXUS_BOT_HOME` (`rm -rf` cleanup), deterministic fixtures, zero unapproved billed model calls, hidden desktop windows (`AEXUS_BOT_HIDDEN=1`), and headless Chromium (`--web`).
   - Individual seats do **not** overwrite `/Applications/Aexus Bot.app`; after all 10 seats integrate and pass `§5`, execute:
     1. `python3 build.py`
     2. `npm run install:mac -- --source 'release/mac-arm64/Aexus Bot.app' --force`
     3. Validate `/Applications/Aexus Bot.app` in an isolated hidden-window check, remove `release/mac-arm64` build/staging copies and unregister temporary LaunchServices registrations, and silently launch via `env -u ELECTRON_RUN_AS_NODE open -g -j --env AEXUS_BOT_BACKGROUND_START=1 '/Applications/Aexus Bot.app'` (confirming zero visible windows).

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
node test/language-coverage-test.mjs
python3 -m unittest discover -s Modules/Tunnel/tests -v
npm run release:check -- --technical
```

Plus (all in isolated `AEXUS_BOT_HOME` with `AEXUS_BOT_HIDDEN=1` / `--web`):
- All 9 new Round 7 seat suites (`test/seat-r7-01-*.mjs` through `test/seat-r7-09-*.mjs`)
- All 12 Seat-10-realigned suites (`seat-r6-12/13/14`, `seat-r3-17`, `seat-r4-07/08/10`, `seat-r5-13`, `seat-24/27/28/29`) and `seat-r6-01` .. `seat-r6-11`, `seat-r5-01` .. `seat-r5-12`, `seat-26 --web`
- Live `node bin/agents serve --web` health/auth/status/`SIGTERM` smoke check.
