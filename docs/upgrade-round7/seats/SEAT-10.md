# Seat 10 — Post-`bb60490` Stale Static Test & Harness Realignment (All 12 Failing Suites)

- **Findings**: `R7-QA-01` (all `17/56` empirical failures in `docs/upgrade-round7/ROUND6_VERIFICATION.md` across `12` `test/seat-*.mjs` files + `test/fixtures/e2e-harness.mjs`)
- **Exact Writable Files**:
  - `test/fixtures/e2e-harness.mjs`
  - `test/seat-r6-12-web-clientid-auth-parity-test.mjs`
  - `test/seat-r6-13-external-links-web-parity-test.mjs`
  - `test/seat-r6-14-a11y-quicklook-dvh-test.mjs`
  - `test/seat-r3-17-palette-i18n-test.mjs`
  - `test/seat-r4-07-external-links-parity-test.mjs`
  - `test/seat-r4-08-a11y-theme-boundary-test.mjs`
  - `test/seat-r4-10-ui-parity-smoke-test.mjs`
  - `test/seat-r5-13-frontend-lifecycle-a11y-perf-test.mjs`
  - `test/seat-24-appstore-and-transport-test.mjs`
  - `test/seat-27-chats-board-ui-test.mjs`
  - `test/seat-28-webai-markdown-ui-test.mjs`
  - `test/seat-29-bots-channels-home-ui-test.mjs`
- **Read-Only**: ALL `src/**`, `package.json`, `AGENTS.md`, and all passing `test/*.mjs` files (including `test/seat-r6-01..11-*`, `test/seat-r5-01..12-*`, `test/seat-26-*`, `test/architecture-boundaries-test.mjs`, `test/language-coverage-test.mjs`, `test/cli-contract-test.mjs`).

---

## 1. Root Cause Summary (`docs/upgrade-round7/ROUND6_VERIFICATION.md`)

In the post-`bb60490` working tree, the renderer UI consolidated/retired `src/renderer/src/components/chats/*` (legacy WebAI/Board subpages), `TeamViews.tsx` (`.company-navigation`), `ChannelPostDetail.tsx`, `ChannelConversation.tsx`, `ChannelAdminDialog.tsx`, `NewsView.tsx`, and `chats-*.css`, and moved `<ErrorBoundary>` from `App.tsx` / `main.tsx` into `src/renderer/src/runtime/AexusBotRoot.tsx`. Meanwhile `BotChannelConversation.tsx` + `src/renderer/src/components/bots/*`, `HomeView.tsx` + `HomeWorkspaceRail.tsx` + `ApplicationLauncher.tsx`, `ChannelNewsCard.tsx` + `ChannelPostFeed.tsx` + `ChannelPostActions.tsx` + `ChannelSourcesDialog.tsx`, `RichMessageText.tsx`, `MessageVisualCard.tsx`, `MessageLibrary.tsx`, `HubQuickPeekBody.tsx`, `AgentApproval.tsx`, `LibraryQuickLookSidebar.tsx`, `LibraryShelfItems.tsx`, `LibrarySubfolderItems.tsx`, `FileWorkspace.tsx`, `LibraryFileInspector.tsx`, and `ShortcutCheatsheetModal.tsx` remain live.

**Rule**: Realign each failing test & `e2e-harness.mjs` to the **actual surviving architecture** while preserving 100% of its genuine behavioral coverage — never weaken assertions to fake passes, and never touch `src/`.

---

## 2. Per-File Exact Breakage & Realignment Plan (All 13 Files)

### 2.1 `test/fixtures/e2e-harness.mjs` (Breaks `seat-r4-10` Desktop & `--web`)
- **Verified Breakage**:
  - `:584`: `await page.locator('.company-navigation').waitFor({ state: 'visible', timeout: 30_000 })` times out because `TeamViews.tsx` was deleted and `HomeWorkspaceRail.tsx:72` renders `<header className="company-header">` + `<ApplicationLauncher />` (`.company-launcher` at `ApplicationLauncher.tsx:108`) + `.message-view` / `.office-layout`.
  - `:834`: `regions` checks `.company-navigation` alongside `.company-launcher` and `.company-header-right` (guarded by `isVisibleEl`, harmless, or update comment/optional check).
- **Required Fix**:
  - At `:584`, wait for `.company-header` (or `.company-header:visible, .message-view:visible` — specifically wait for `.company-header` when `showWindowHeader` is true, and `.office-layout` / `.message-view` so standalone Desktop and `--web` readiness works reliably). Keep `:834` filtering visible regions cleanly without requiring `.company-navigation`.

### 2.2 `test/seat-r6-12-web-clientid-auth-parity-test.mjs` (Fails Normal & `--web`)
- **Verified Breakage**:
  - `:49,65,128`: reads/bundles `src/renderer/src/components/chats/webai/useWebAiSubpageController.tsx`, `WebAiMarkdownInline.tsx`, `WebAiRoundAttachment.tsx`, `imageBlobCache.ts`, and `styles/chats-web.css` (all deleted in `bb60490`).
- **Required Fix**:
  - Keep auditing **all surviving** files in `noDirectSessionStorageFiles`: `src/renderer/src/web/files.ts`, `src/renderer/src/chat/mediaPresentation.ts`, `src/renderer/src/web/Gate.tsx`, `src/renderer/src/web/transport.ts`, `src/renderer/src/library/LibraryQuickLookSidebar.tsx` (and `src/renderer/src/web/clientId.ts` once Seat 02 lands, or check `buildWebDownloadUrl` / `fetchWebAuthorized` / `getWebClientId` / `onWebClientIdChange` across `files.ts`, `mediaPresentation.ts`, `RichMessageText.tsx`, `ChannelNewsCard.tsx`, `LibraryQuickLookSidebar.tsx`).
  - Realign the headless Chromium bundle to mount `<WebGate>` + a probe component exercising `getWebClientId`, `onWebClientIdChange`, `downloadBrowserFile`, `mediaSourceUrl`, `buildWebDownloadUrl`, `fetchWebAuthorized`, `RichMessageText` (`api.openExternal` + `0 target="_blank"` + `0 external.open`), and `WebGate` `.web-connection-pill` keyboard `Enter` / `Space` + sandboxed `sessionStorage`/`localStorage` `SecurityError` resilience!

### 2.3 `test/seat-r6-13-external-links-web-parity-test.mjs` (Fails Normal & `--web`)
- **Verified Breakage**:
  - `:35,309,466`: asserts `src/renderer/src/components/ChannelPostDetail.tsx` exists and mounts `<ChannelPostDetail>` (`ChannelPostDetail.tsx` was deleted in `bb60490`; `ChannelProfileDialog.tsx` was also deleted).
- **Required Fix**:
  - Remove `ChannelPostDetail.tsx` from `SEAT_13_COMPONENTS` and the harness modal probe (keep the other **8 surviving components**: `RichMessageText.tsx`, `MessageVisualCard.tsx`, `ChannelNewsCard.tsx`, `ChannelPostActions.tsx`, `ChannelSourcesDialog.tsx`, `MessageLibrary.tsx`, `HubQuickPeekBody.tsx`, `AgentApproval.tsx`).
  - Keep the full `src/renderer/src/**` tree sweep verifying **0** JSX `target="_blank"` and **0** `api.call('external.open', ...)` calls, and keep both `--web` (`window.open` parity) and Desktop (`window.agents.openExternal` parity) Playwright tests across all 8 surviving components!

### 2.4 `test/seat-r6-14-a11y-quicklook-dvh-test.mjs` (Fails Normal & `--web`)
- **Verified Breakage**:
  - `:50,51,77,78,112,113,122,123`: asserts `BoardTurnList.tsx`, `BoardDirectorySidebar.tsx`, `chats-web.css`, and `chats-board.css` exist and mounts `<BoardTurnList>` + `<BoardDirectorySidebar>`.
- **Required Fix**:
  - Keep all surviving Library A11y + QuickLook checks (`LibraryQuickLookSidebar.tsx <= 750`, `LibraryShelfItems.tsx <= 300`, `LibrarySubfolderItems.tsx <= 320`, `buildWebDownloadUrl`, `fetchWebAuthorized`, `min(62dvh, calc(var(--web-vh, 100dvh) * 0.62))`, WS `4000` rotation, `401` media error re-auth probe, and `--web-vh` modal CSS sizing). Align `test/seat-r6-14-a11y-quicklook-dvh-test.mjs:72-84` CSS assertions to accept `var(--(aexus|web)-vh, 100dvh)` (or `var(--aexus-vh, 100dvh)`) on `workbench.css`, `panels.css`, `message-management.css`, and `group-chat.css` (matching Seats 07 & 08), while preserving `var(--web-vh, 100dvh)` assertions on `base.css` and `LibraryQuickLookSidebar.tsx`.
  - Replace the retired `BoardTurnList` / `BoardDirectorySidebar` A11y check with the surviving `BotChannelBoardGrid` (`src/renderer/src/components/bots/BotChannelBoardGrid.tsx`) + `ChatSkillBadges` (`src/renderer/src/components/bots/ChatSkillBadges.tsx`) and assert **0** `[role="button"] button`, `[role="option"] button`, `button button`, `button [role="button"]` across Library + BotChannel views!

### 2.5 `test/seat-r3-17-palette-i18n-test.mjs`
- **Verified Breakage**:
  - `:120-132`: asserts `MessageView.tsx:608` (index `607`) contains `uiText("Talk privately with an AI employee, collaborate in a group, follow Bot channels, or chat with OpenAI Dot & Grok Cloud Bots.")`. In `bb60490`, `MessageView.tsx:608` became `<h2>{catalog.length===0?(isZh?'创建你的第一个机器人':uiText('Create your first Bot')):(isZh?'团队概览':'Team Overview')}</h2>`, while `zh-CN.ts:4833` retains the older string.
- **Required Fix**:
  - Assert `MessageView.tsx <= 750` LOC, verify `MessageView.tsx` calls `uiText('Create your first Bot')` (with matching key in `zh-CN.ts`), and verify `zh-CN.ts` retains exact translation coverage (`language-coverage-test.mjs` passes).
  - Keep all `GlobalCommandPalette` LOC bounds (`<= 480`, `usePaletteKeyboardAndPreview.ts <= 270`, `paletteSources.ts <= 300`, `paletteHubSearch.ts <= 230`, `paletteCommandItems.ts <= 290`), exported symbols, `Tab`/`Shift+Tab`, live theme preview/restore, and `queryHubSearchWithFallback` headless Chromium checks intact! (Note: if Seat 03 scopes `usePaletteKeyboardAndPreview.ts` to `AexusBotRoot`, ensure the harness wraps `<GlobalCommandPalette>` or checks the root element as needed.)

### 2.6 `test/seat-r4-07-external-links-parity-test.mjs`
- **Verified Breakage**:
  - `:46,58,107`: asserts `src/renderer/src/components/chats/board/boardUtils.tsx` exists and imports `openExternalUrl` from it.
- **Required Fix**:
  - Replace retired `boardUtils.tsx` check with surviving `RichMessageText.tsx` (`<= 750` LOC) / `ChannelNewsCard.tsx` (`<= 750` LOC) or `MessageVisualCard.tsx` (`<= 750` LOC) safe-URL external link checks (`http:`, `https:`, `mailto:` -> `api.openExternal`; `javascript:`, `file:`, `data:` blocked), while preserving all `LibraryFilePreviewMarkdown.tsx` (`<= 200` LOC), `LibraryShelfEmptyState.tsx` (`<= 750` LOC), and `GlobalCommandPalette.tsx` (`<= 480` LOC) Desktop + `--web` parity checks!

### 2.7 `test/seat-r4-08-a11y-theme-boundary-test.mjs`
- **Verified Breakage**:
  - `:44-55`: asserts `src/renderer/src/main.tsx` imports `ErrorBoundary` and wraps `<App />` inside `main.tsx` (`main.tsx` now delegates to `<AexusBotRoot host={hostConfig} />`, and `AexusBotRoot.tsx` wraps `<App />` in `<ErrorBoundary>`).
  - `:57-73, 105-111, 221-236, 308-469`: asserts `styles/chats-subpages.css` and `components/TeamViews.tsx` (`.company-navigation`, `.nav-active-pill`, `WebAiTranscriptRound`) exist.
- **Required Fix**:
  - Check `ErrorBoundary` wrapping inside `src/renderer/src/runtime/AexusBotRoot.tsx` (alongside `CollaborationProvider`, `WebGate`, and `.aexus-bot-root`) and `main.tsx` rendering `<AexusBotRoot>`.
  - Replace retired `chats-subpages.css` + `WebAiTranscriptRound` A11y keyboard Tab check with surviving `BotMessageRow` (`src/renderer/src/components/bots/BotMessageRow.tsx`) / `GroupMessageRow` (`src/renderer/src/components/group/GroupMessageRow.tsx`) keyboard reachability, and replace retired `TeamViews.tsx` header theme check with surviving `HomeWorkspaceRail.tsx` (`isDarkTheme` derived from `preferences.shellTheme` without stale per-view `viewAppearance.messages.theme === 'midnight'` dark override) + `useHomeNavigationHistory` shortcuts!

### 2.8 `test/seat-r4-10-ui-parity-smoke-test.mjs` (Fails Normal & `--web`)
- **Verified Breakage**:
  - Calls `launchIsolatedApp` (`test/fixtures/e2e-harness.mjs:584`) which timed out on `.company-navigation`.
  - Also check `:27-37` static regex on `test/seat-28-webai-markdown-ui-test.mjs` (`fs.mkdirSync(out, { recursive: true })` before `result.json` / `failure.json`) — keep that contract in `seat-28` so `seat-r4-10`'s static check continues passing!
- **Required Fix**:
  - Once `e2e-harness.mjs:584` waits on `.company-header` instead of `.company-navigation`, verify `:89-151` passes in both `AEXUS_BOT_HIDDEN=1` Desktop and `--web`!

### 2.9 `test/seat-r5-13-frontend-lifecycle-a11y-perf-test.mjs` (Fails Normal & `--web`)
- **Verified Breakage**:
  - `:82-84`: esbuild fails resolving deleted `./components/chats/board/{useBoardComposerController,BoardHeaderSubbars,BoardCanvasGrid}`.
- **Required Fix**:
  - Keep **all** surviving R5-UI-04 / R5-UI-05 / R5-UI-06 / R5-UI-07 checks intact (`LibraryFileInspector.tsx`, `LibraryFilePreviewBody.tsx <= 320` LOC, `LibrarySidebar.tsx <= 360` LOC, `FileWorkspace.tsx`, `EmployeeTerminal.tsx`, `ShortcutCheatsheetModal.tsx`, `ChannelPostFeed.tsx` >48-post virtualization).
  - Replace the 3 deleted `chats/board/*` modules with the surviving `BotChannelBoardGrid.tsx` (`src/renderer/src/components/bots/BotChannelBoardGrid.tsx`) and `BotChannelHeader.tsx` (`src/renderer/src/components/bots/BotChannelHeader.tsx`) for non-nested ARIA button checks and board search/render stability!

### 2.10 `test/seat-24-appstore-and-transport-test.mjs` (`--web` & Desktop)
- **Verified Breakage**:
  - `:59-68`: `ENOENT` on `src/renderer/src/components/TeamViews.tsx`.
  - `:498-504, 793-795, 911-912, 964-966`: asserts `.company-navigation`, `.nav-active-pill`, and `[data-view-id="messages"]` are visible and active, and tests `Meta+1`/`Ctrl+1` `view.select` from retired `TeamViews.tsx`.
- **Required Fix**:
  - Replace `TeamViews.tsx` static audit with `HomeView.tsx` + `HomeWorkspaceRail.tsx` + `HomeOverlays.tsx` + `useHomeNavigationHistory.ts` (all `<= 750` LOC, `0` `useStoreSnapshot`, using `usePreferencesSlice` / `useEmployeesMap` / `useLastEmployeeTemplate`).
  - Keep all `App.tsx <= 450` LOC (`333` LOC), `app/*` submodule checks, `nextEventSeqOnMessage` epoch reset E2E (`runWebEpochResetE2E`), `useEmployeeById` / `useSessionByCardId` subscription stability, and `AppContent` 0-re-render isolation checks!
  - Realign section 4 & E2E selectors from `.company-navigation` / `Meta+1` to `.company-header` + `.company-launcher` + `.message-view` and surviving `HomeWorkspaceRail` / `useHomeNavigationHistory` shortcuts (e.g., `Cmd/Ctrl+K` spotlight or `Cmd/Ctrl+,` settings / `Alt+Left` history)!

### 2.11 `test/seat-27-chats-board-ui-test.mjs` (`--web` & Desktop)
- **Verified Breakage**:
  - `:44-78, 112-125, 147-148, 699, ...`: asserts 27 deleted `components/chats/*` files, `styles/chats-*.css`, `ChatsView`, `BoardTurnList`, and calls `chats.create` / `chats.board-save` / `chats.board-turn-save` against retired UI surfaces.
- **Required Fix**:
  - Realign `seat-27` to the surviving `BotChannelConversation.tsx`, `BotChannelBoardGrid.tsx`, `BotChannelFeedStage.tsx`, `BotChannelHeader.tsx`, `BotChannelModals.tsx`, `useBotChannelData.ts`, `useBotChannelFeed.ts`, `useBotChannelScroll.ts` (all `<= 750` LOC, `0` `useStoreSnapshot`), plus `ChannelPostFeed.tsx` (`useVirtualizer` `getItemKey` / dynamic height stability when deleting/filtering early tall items) and `MessageView.tsx` / `HomeView.tsx` (`usePreferencesSlice()` theme reactivity with `0` re-renders on unrelated employee mutations) in both `--web` and hidden Desktop E2E!

### 2.12 `test/seat-28-webai-markdown-ui-test.mjs` (`--web` & Desktop)
- **Verified Breakage**:
  - `:35-53, 82-90, 526`: asserts 17 deleted `components/chats/WebAi*` files and `styles/chats-web.css`.
- **Required Fix**:
  - Realign `seat-28` to the surviving Markdown & Bot streaming components: `RichMessageText.tsx`, `MessageRichBody.tsx`, `MessageCodeBlock.tsx`, `MathFormula.tsx`, `BotChannelConversation.tsx`, `DotGrokConversation.tsx`, `BotMessageRow.tsx` (all `<= 750` LOC).
  - Verify `RichMessageText` `aexus://` in-app links (`.aexus-inline-link.is-inapp`), `api.openExternal` external links (`0` `target="_blank"`, `0` `external.open` RPCs, `0` popups), and streaming parse/render performance (`useMessageViewport` / `RichMessageText`), while preserving `fs.mkdirSync(out, { recursive: true })` right before writing `result.json` and `failure.json` (which `seat-r4-10` asserts)!

### 2.13 `test/seat-29-bots-channels-home-ui-test.mjs` (`--web` & Desktop)
- **Verified Breakage**:
  - `:60, 96, 401`: imports/audits deleted `src/renderer/src/components/ChannelConversation.tsx` and deleted `ChannelAdminDialog.tsx`, and tests `ChannelConversation` surface (`:617-639`) + `HomeView` `view.open { kind: 'news' }`.
- **Required Fix**:
  - Remove deleted `ChannelConversation.tsx` and `ChannelAdminDialog.tsx` from `selectorMigratedFiles` and the component harness; keep all 16 surviving `lineBoundTargets` (`BotChannelConversation.tsx`, `ChannelNewsCard.tsx`, `HomeView.tsx`, `HubQuickPeekDrawer.tsx`, `HubQuickPeekBody.tsx`, `useBotChannelFeed.ts`, `BotChannelFeedStage.tsx`, `BotChannelHeader.tsx`, `BotChannelModals.tsx`, `BotMessageRow.tsx`, `DotGrokConversation.tsx`, `ChannelNewsMedia.tsx`, `ChannelNewsMeta.tsx`, `HomeWorkspaceRail.tsx`, `HomeOverlays.tsx`, `useHomeNavigationHistory.ts`).
  - Keep the full `CAT6-17` 56-cover-image singleton `IntersectionObserver` spy + `.disconnect()` check, `HomeView` -> `BotChannelConversation` -> `DotGrokConversation` `0` `store` prop-drilling selector updates, and full isolated Desktop (`AEXUS_BOT_HIDDEN=1`) + `--web` E2E verification!

---

## 3. Verification

Every single one of the 12 realigned suites MUST pass cleanly (`exit=0`) in isolated temporary `AEXUS_BOT_HOME` (`AEXUS_BOT_HIDDEN=1` for Desktop, `--web` headless Chromium where supported, zero visible windows):
```sh
node test/seat-r6-12-web-clientid-auth-parity-test.mjs
node test/seat-r6-12-web-clientid-auth-parity-test.mjs --web
node test/seat-r6-13-external-links-web-parity-test.mjs
node test/seat-r6-13-external-links-web-parity-test.mjs --web
node test/seat-r6-14-a11y-quicklook-dvh-test.mjs
node test/seat-r6-14-a11y-quicklook-dvh-test.mjs --web
node test/seat-r3-17-palette-i18n-test.mjs
node test/seat-r4-07-external-links-parity-test.mjs
AEXUS_BOT_HIDDEN=1 node test/seat-r4-08-a11y-theme-boundary-test.mjs
AEXUS_BOT_HIDDEN=1 node test/seat-r4-10-ui-parity-smoke-test.mjs
node test/seat-r4-10-ui-parity-smoke-test.mjs --web
AEXUS_BOT_HIDDEN=1 node test/seat-r5-13-frontend-lifecycle-a11y-perf-test.mjs
node test/seat-r5-13-frontend-lifecycle-a11y-perf-test.mjs --web
node test/seat-24-appstore-and-transport-test.mjs --web
node test/seat-27-chats-board-ui-test.mjs --web
node test/seat-28-webai-markdown-ui-test.mjs --web
node test/seat-29-bots-channels-home-ui-test.mjs --web
```
