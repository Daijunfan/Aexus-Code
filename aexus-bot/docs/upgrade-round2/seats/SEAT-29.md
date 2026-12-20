# Seat 29 — Renderer Bots, Channels & Home Views

## 1. Seat Identity & Wave
- **Seat**: `29` (`SEAT-29`)
- **Title**: Renderer Bots, Channels & Home Views
- **Execution Wave**: **Wave 3b** (depends on **Wave 3a** Seat 24 `appStore.ts` selectors including `useLastEmployeeTemplate()`, `usePreferencesSlice()`, `useEmployeesMap()`, `useAvatarCatalog()`, and `sessionStore.ts` `useSessionSummaries()`; consumes Seat 25 `GroupConversationCore`)
- **Dependencies**:
  - **Seat 24** (`src/renderer/src/state/appStore.ts`, `sessionStore.ts`, `App.tsx` `*Host` wrappers)
  - **Seat 25** (`src/renderer/src/components/GroupConversationCore.tsx`, `GroupAvatar.tsx`, `PrivateConversation.tsx`)
  - **Seat 30** (`src/renderer/src/components/SettingsPanel.tsx`, `GlobalActivityPill.tsx`, `GlobalCommandPalette.tsx`, `CloneEmployeeForm.tsx`, `OfficeForms.tsx` — rendered lazily by `HomeView.tsx`)

---

## 2. Assigned Audit Findings

| Canonical ID | Summary | Exact File Paths, Symbols & Line Ranges | Verified Root Cause |
|---|---|---|---|
| **Round 1 `SEAT-14` Carry-Over** (`CAT5-01` / `R2-BLT-01`) | Missed Round 1 decompositions + residual monoliths (`841–1,514 LOC`) | - `src/renderer/src/components/BotChannelConversation.tsx` (**1,514 LOC** — still >800 target)<br>- `src/renderer/src/components/ChannelNewsCard.tsx` (**1,245 LOC** — 0% split in Round 1)<br>- `src/renderer/src/components/HomeView.tsx` (**1,134 LOC** — 0% split in Round 1)<br>- `src/renderer/src/components/HubQuickPeekDrawer.tsx` (**841 LOC**) | `ChannelNewsCard.tsx` (1,245 LOC) and `HomeView.tsx` (1,134 LOC) were never decomposed in Round 1; `BotChannelConversation.tsx` was only trimmed from 2,904 to 1,514 LOC; `HubQuickPeekDrawer.tsx` remains 841 LOC. |
| **Round 1 `SEAT-14 §4.1`** | Four major views + child bot/channel components still drill root `store: Store` | - `src/renderer/src/components/HomeView.tsx:141, 153, 521, 767, 795–796, 850–851, 889, 895, 932, 969–970, 1036, 1127`<br>- `src/renderer/src/components/ChannelConversation.tsx:63, 159, 673, 682–686`<br>- `src/renderer/src/components/ChannelAdminDialog.tsx:19`<br>- `src/renderer/src/components/BotChannelConversation.tsx:75, 81, 93, 1095–1470` (reads `propStore ?? storeSnapshot` via `useStoreSnapshot()`)<br>- `src/renderer/src/components/bots/{BotChannelHeader,BotChannelModals,BotMessageRow,DotGrokConversation}.tsx` | `HomeView`, `ChannelConversation`, `BotChannelConversation`, and `DotGrokConversation` still force `App.tsx` `*Host` wrappers to subscribe to `useStoreSnapshot()` and drill full `store: Store` across child headers, modals, cards, and settings panels, causing cascading re-renders across Home, Channels, and Bot threads on every store tick. |

---

## 3. Disjoint File Ownership

### Writable Files (`Seat 29` Only — 41 Existing + New `bots/` / `channels/` / `home/` Submodules & Tests)
- `src/renderer/src/assets/bots/grok-avatar-utils.ts`
- `src/renderer/src/components/BotAvatar.tsx`
- `src/renderer/src/components/BotChannelConversation.tsx`
- `src/renderer/src/components/BotDirectory.tsx`
- `src/renderer/src/components/BotIssueNotice.tsx`
- `src/renderer/src/components/BotNativeManager.tsx`
- `src/renderer/src/components/BotWorkerParts.tsx`
- `src/renderer/src/components/ChannelAdminDialog.tsx`
- `src/renderer/src/components/ChannelAvatar.tsx`
- `src/renderer/src/components/ChannelConnectionPanel.tsx`
- `src/renderer/src/components/ChannelConversation.tsx`
- `src/renderer/src/components/ChannelDocument.tsx`
- `src/renderer/src/components/ChannelEngineEditor.tsx`
- `src/renderer/src/components/ChannelNewsCard.tsx`
- `src/renderer/src/components/ChannelPostActions.tsx`
- `src/renderer/src/components/ChannelPostDetail.tsx`
- `src/renderer/src/components/ChannelPostFeed.tsx`
- `src/renderer/src/components/ChannelPostTriggers.tsx`
- `src/renderer/src/components/ChannelPostsTimeline.tsx`
- `src/renderer/src/components/ChannelProfileDialog.tsx`
- `src/renderer/src/components/ChannelSourceTabs.tsx`
- `src/renderer/src/components/ChannelSourcesDialog.tsx`
- `src/renderer/src/components/DotAvatar.tsx`
- `src/renderer/src/components/GrokAvatar.tsx`
- `src/renderer/src/components/HomeView.tsx`
- `src/renderer/src/components/HubBotDispatcher.tsx`
- `src/renderer/src/components/HubQuickPeekDrawer.tsx`
- `src/renderer/src/components/InlineBotSynthesisCard.tsx`
- `src/renderer/src/components/bots/BotChannelHeader.tsx`
- `src/renderer/src/components/bots/BotChannelModals.tsx`
- `src/renderer/src/components/bots/BotCoverImage.tsx`
- `src/renderer/src/components/bots/BotEmbeddedView.tsx`
- `src/renderer/src/components/bots/BotGroupAvatar.tsx`
- `src/renderer/src/components/bots/BotMessageRow.tsx`
- `src/renderer/src/components/bots/ChatSkillBadges.tsx`
- `src/renderer/src/components/bots/ChatsSkillModal.tsx`
- `src/renderer/src/components/bots/DotGrokConversation.tsx`
- `src/renderer/src/components/bots/NativeComposerPicker.tsx`
- `src/renderer/src/components/bots/composer-attachments.ts`
- `src/renderer/src/components/bots/useChatSkills.ts`
- `src/renderer/src/components/channel-post-model.ts`
- `(new)` Decomposed submodules under `src/renderer/src/components/bots/`, `src/renderer/src/components/channels/`, and `src/renderer/src/components/home/`:
  - `src/renderer/src/components/bots/useBotChannelFeed.ts`, `BotChannelFeedStage.tsx` (split from `BotChannelConversation.tsx`)
  - `src/renderer/src/components/channels/ChannelNewsMedia.tsx`, `ChannelNewsMeta.tsx` (split from `ChannelNewsCard.tsx`)
  - `src/renderer/src/components/home/HomeWorkspaceRail.tsx`, `HomeOverlays.tsx`, `useHomeNavigationHistory.ts` (split from `HomeView.tsx`)
  - `src/renderer/src/components/HubQuickPeekBody.tsx` (split from `HubQuickPeekDrawer.tsx`)
- `(new)` Regression tests: `test/seat-29-bots-channels-home-ui-test.mjs`

### Explicitly Forbidden Neighbor Files (DO NOT MODIFY)
- `src/renderer/src/App.tsx`, `src/renderer/src/state/*.ts`, `src/renderer/src/components/TeamViews.tsx` (Seat 24)
- `src/renderer/src/components/{Settings*,CloneEmployeeForm*,Storage*,Global*}.*`, `src/renderer/src/office/*` (Seat 30)
- `src/renderer/src/components/{Group*,Private*,Message*,NewsView*}.*`, `src/renderer/src/chat/*` (Seat 25)
- `src/renderer/src/components/chats/*` (Seats 27 & 28)
- Existing read-only tests: `test/channel-directory-ui-test.mjs`, `test/channel-views-ui-test.mjs`, `test/channels-ui-test.mjs`, `test/bot-workers-ui-test.mjs`, `test/bot-management-ui-test.mjs`, `test/bots-channels-progressive-blur-ui-test.mjs`.

---

## 4. Cross-Seat Interface Contracts

1. **Consume Wave 3a Selectors & Decouple `store` (`Seat 24 -> Seat 29`)**:
   - Migrate `HomeView`, `ChannelConversation`, `ChannelAdminDialog`, `BotChannelConversation`, `BotChannelHeader`, `BotChannelModals`, `BotMessageRow`, and `DotGrokConversation` to consume `usePreferencesSlice()`, `useEmployeesMap()`, `useEmployeeById()`, `useAvatarCatalog()`, `useLastEmployeeTemplate()` (`appStore.ts`), and `useSessionSummaries()` (`sessionStore.ts`), eliminating `useStoreSnapshot()` completely!
   - **Wave 3a/3b TypeScript Compatibility**: Mark `store?: Store` as **optional deprecated** on `HomeView`, `ChannelConversation`, `BotChannelConversation`, and `DotGrokConversation` (never read internally; selectors are the sole source of truth) so `AppHosts.tsx` in Wave 3a never breaks `npm run typecheck`, while zero internal components read or drill `store`. (Coordinate with Seat 24/Seat 30: when `HomeView` renders `SettingsPanel`, `GlobalActivityPill`, `CloneEmployeeForm`, `EmployeeForm`, and `TeamViews`, pass no `store` prop once Seat 30 & Seat 24 make `store?: Store` optional/removed.)
2. **Preserve `BotCoverImage` Singleton (`CAT6-17` / `INTERFACE_CONTRACTS.md §4.8`)**:
   - Keep `coverImageObserver` singleton (`WeakMap` + ref-counted `.disconnect()`) and module-level invalidation listener intact in `bots/BotCoverImage.tsx`.

---

## 5. Detailed Upgrade & Refactoring Design

### 5.1 Migrate `HomeView`, `ChannelConversation`, `BotChannelConversation` & `DotGrokConversation` Off `store` (`SEAT-14 §4.1`)
1. **`HomeView.tsx`**:
   - Replace `store.sessions` with `useEmployeesMap()`, `store.preferences` with `usePreferencesSlice()`, and `store.lastEmployeeTemplate` with `useLastEmployeeTemplate()`.
   - Remove `store={store}` from `<TeamViews>`, `<GlobalActivityPill>`, `<GlobalCommandPalette>`, `<SettingsPanel>`, and `<CloneEmployeeForm>` inside `HomeView`/`HomeOverlays` (each of those targets consumes `appStore` selectors in Seats 24 & 30).
   - Remove `prev.store === next.store` from `HomeView`'s `memo` comparator (`1127`).
2. **`ChannelConversation.tsx` & `ChannelAdminDialog.tsx`**:
   - Read `employeesMap = useEmployeesMap()`, `avatarCatalog = useAvatarCatalog()`, and `preferences = usePreferencesSlice()`, removing `prev.store.*` comparisons (`682–686`) in favor of hook-driven minimal re-renders.
3. **`BotChannelConversation.tsx` & `DotGrokConversation.tsx`**:
   - Remove `useStoreSnapshot()` (`BotChannelConversation.tsx:93`) and replace internal `store` object synthesis with direct `usePreferencesSlice()`, `useEmployeesMap()`, `useAvatarCatalog()`, and `useSessionSummaries()` calls inside `BotChannelConversation`, `BotChannelHeader`, `BotChannelModals`, `BotMessageRow`, and `DotGrokConversation`.

### 5.2 Monolith Decomposition (`CAT5-01` / `R2-BLT-01` — Target `<= 650–700 LOC` per File)
1. **`src/renderer/src/components/BotChannelConversation.tsx` (1,514 LOC -> `<= 650 LOC`)**:
   - Extract `bots/useBotChannelFeed.ts` (history paging, reading-memory anchor/restore, `chat:changed`/`chat:stream` incremental sync, author filtering, withdraw/retry actions).
   - Extract `bots/BotChannelFeedStage.tsx` (virtualized `MessageViewport` feed rendering + unread divider + scroll-to-bottom floating button).
2. **`src/renderer/src/components/ChannelNewsCard.tsx` (1,245 LOC -> `<= 600 LOC`)**:
   - Extract `channels/ChannelNewsMedia.tsx` (`ChannelImage`, gallery grid, image retry/lazy observer, media layout helpers).
   - Extract `channels/ChannelNewsMeta.tsx` (source badge, author chips, translation/summary toggle, action toolbar).
3. **`src/renderer/src/components/HomeView.tsx` (1,134 LOC -> `<= 550 LOC`)**:
   - Extract `home/useHomeNavigationHistory.ts` (back/forward `NavTarget` stack, keyboard shortcuts, title resolution).
   - Extract `home/HomeWorkspaceRail.tsx` (header/rail navigation, unread badges, activity/settings triggers).
   - Extract `home/HomeOverlays.tsx` (lazy modals: `SettingsPanel`, `CloneEmployeeForm`, `EmployeeForm`, `GlobalCommandPalette`, `ShortcutCheatsheetModal`, `EmployeeProfile`/`Initialization`).
4. **`src/renderer/src/components/HubQuickPeekDrawer.tsx` (841 LOC -> `<= 550 LOC`)**:
   - Extract `HubQuickPeekBody.tsx` (split-pane detail renderers and provenance chips).

---

## 6. Verification Plan

### Existing Read-Only Verification Commands
```sh
npm run typecheck
npm run build
npm run build:web
node test/architecture-boundaries-test.mjs
node test/channel-directory-ui-test.mjs
node test/channel-views-ui-test.mjs
node test/channels-ui-test.mjs
node test/bot-workers-ui-test.mjs
node test/bot-management-ui-test.mjs
node test/bots-channels-progressive-blur-ui-test.mjs
```

### Required UI Background Verification (per `AGENTS.md`)
- **Desktop Hidden Window (`AEXUS_BOT_HIDDEN=1`, NEVER `AEXUS_BOT_HEADLESS=1` when `BrowserWindow` is needed)**: launch Electron with `AEXUS_BOT_HIDDEN=1` and assert `BrowserWindow.getAllWindows().every((w) => !w.visible && !w.focused)`.
- **Headless Web Browser (`--web`)**: verify in headless Chromium against `web/server.ts` with isolated temp `AEXUS_BOT_HOME`.

### New Regression Tests (`test/seat-29-*.mjs`)
Create `test/seat-29-bots-channels-home-ui-test.mjs` (both desktop hidden-window `AEXUS_BOT_HIDDEN=1` and `--web` headless Chromium):
1. **`CAT6-17` Singleton `coverImageObserver`**: Render a BotChannel feed with 50+ cover images across posts, verify single `IntersectionObserver` instance via `addInitScript` spy, scroll/unmount, and assert `.disconnect()` fires cleanly on unmount.
2. **`SEAT-14 §4.1` Selector Decoupling**: Navigate Home -> Channel -> BotChannel -> DotGrok, mutate an unrelated employee/preference, and verify views update cleanly via `appStore` selectors without root `store` drilling.
3. **`R2-BLT-01` Line Bounds**: Assert `BotChannelConversation.tsx`, `ChannelNewsCard.tsx`, `HomeView.tsx`, and `HubQuickPeekDrawer.tsx` are each `<= 750 LOC`.
