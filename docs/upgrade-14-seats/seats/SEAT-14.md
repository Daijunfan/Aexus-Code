# Seat 14 — Renderer Monolith Decomposition, Virtualization, Chats/WebAI & Modals

## 1. Seat Identity & Wave
- **Seat**: `14` (`SEAT-14`)
- **Title**: Renderer Monolith Decomposition, Virtualization, Chats/WebAI & Modals
- **Execution Wave**: **Wave 3** (consumes granular selector hooks from Seat 13 `src/renderer/src/state/*` & `api.ts`, and uses `@tanstack/react-virtual` already installed in `package.json`)
- **Dependencies**:
  - **Seat 13** (`src/renderer/src/state/appStore.ts`, `sessionStore.ts`, `draftStore.ts`, `api.ts`)
  - **Package**: `@tanstack/react-virtual` (already present in `package.json` `dependencies`)

---

## 2. Assigned Audit Findings

| Canonical ID | Summary | Exact File Paths, Symbols & Line Ranges | Verified Root Cause |
|---|---|---|---|
| `CAT4-10` | Unvirtualized grids/lists, `WebAiTranscript` $O(N^2)$, `useWebAiSessions` 5x `JSON.stringify` per chunk | - `src/renderer/src/components/BotChannelConversation.tsx` (`BotChannelCoverImage`:160–210, message/card grids)<br>- `src/renderer/src/components/chats/BoardSubpage.tsx` (unvirtualized turn/card grid)<br>- `src/renderer/src/library/LibraryListTable.tsx` (150 LOC, renders all rows unvirtualized)<br>- `src/renderer/src/library/LibraryShelfGrid.tsx` (176 LOC, renders all cards unvirtualized)<br>- `src/renderer/src/components/chats/WebAiTranscript.tsx`:1404–1425 (`rounds.slice(i + 1).some(...)` inside `for` loop)<br>- `src/renderer/src/components/chats/useWebAiSessions.ts`:37, 44, 51, 58, 65 (5x `JSON.stringify` per stream chunk) | 1. Large lists/grids in `BotChannelConversation.tsx`, `BoardSubpage.tsx`, `LibraryListTable.tsx`, and `LibraryShelfGrid.tsx` mount every DOM row/card eagerly instead of windowing with `@tanstack/react-virtual`.<br>2. `WebAiTranscript.tsx:1404–1425` scans `rounds.slice(i + 1).some(...)` inside a `0..rounds.length` loop, yielding $O(N^2)$ work on every render.<br>3. `useWebAiSessions.ts:37–65` runs 5 `JSON.stringify(...)` calls (`researchState`, `interactiveActions`, `toolCalls`, `citations`, `imageGen`) on EVERY streaming delta chunk! |
| `CAT5-01` | Renderer monoliths & sidebar duplication | - `WebAiSubpage.tsx` (6,004 LOC)<br>- `BoardSubpage.tsx` (5,613 LOC)<br>- `BotChannelConversation.tsx` (2,904 LOC)<br>- `useChatsBoard.ts` (2,849 LOC)<br>- `LibraryView.tsx` (2,801 LOC)<br>- `GlobalCommandPalette.tsx` (1,810 LOC)<br>- `SettingsPanel.tsx` (1,389 LOC)<br>- `ChannelNewsCard.tsx` (1,245 LOC)<br>- `SettingsSchedulesView.tsx` (1,233 LOC)<br>- `CloneEmployeeForm.tsx` (1,198 LOC)<br>- `HomeView.tsx` (1,134 LOC)<br>- `StorageMigrationModal.tsx` (1,105 LOC)<br>- `ChatsUnifiedSidebar.tsx` (883 LOC) vs `WebAiSidebar.tsx` (885 LOC) | Twelve UI components exceed 1,100–6,000 LOC each by mixing API fetching, draft/stream state, modals, sub-renderers, and layout logic in single files; `ChatsUnifiedSidebar.tsx` and `WebAiSidebar.tsx` duplicate sidebar grouping, drag/selection, search filtering, and item context menus (~700+ overlapping LOC). |
| `CAT6-17` | `useChatsBoard.ts` watchdog/timer leaks; `BotChannelCoverImage` per-card `IntersectionObserver`; `StorageMigrationModal` unbounded maps | - `src/renderer/src/components/chats/useChatsBoard.ts`:1458–1573<br>- `src/renderer/src/components/BotChannelConversation.tsx` (`BotChannelCoverImage`:175–186)<br>- `src/renderer/src/components/StorageMigrationModal.tsx` (`trackedJobs`:38, `notifiedTerminalJobs`:39, `jobListeners`:40) | 1. `useChatsBoard.ts:1551–1573` recreates `setInterval` whenever `isStreaming` or callback deps change, without debouncing or bounding `receivedAt`/`dirtyCoreTurnsRef`/`lastCoreSyncSigRef` maps on unmounted/deleted boards.<br>2. `BotChannelCoverImage` (`BotChannelConversation.tsx:175`) constructs a brand-new `new IntersectionObserver(...)` and two global event listeners (`api.onEvent`, `window.addEventListener`) **per card instance**, exploding observer count on large feeds.<br>3. `StorageMigrationModal.tsx:38–39` stores every historical job in module-level `trackedJobs` and `notifiedTerminalJobs` forever without pruning terminal jobs. |
| `CAT6-18` | `CloneEmployeeForm` stuck `loading`; `SettingsSchedulesView` stale race; `GlobalCommandPalette` missing effect dep | - `src/renderer/src/components/CloneEmployeeForm.tsx`:240–262 (`if (targetIsCloud && !targetHostId) return` at line 243)<br>- `src/renderer/src/components/SettingsSchedulesView.tsx`:240–267 (`loadAll` lacking request sequence/abort guard)<br>- `src/renderer/src/components/GlobalCommandPalette.tsx`:778–790 (`hub.search` `useEffect` missing `botChannelIds` dep) | 1. `CloneEmployeeForm.tsx:242–243` calls `setPreviewState({ loading: true, data: null })` and immediately `return`s on `if (targetIsCloud && !targetHostId)`, leaving `previewState.loading` permanently stuck `true` when switching to Cloud before choosing a host!<br>2. `SettingsSchedulesView.tsx:240–267` fires `loadAll(true)` on every `schedule:changed`/`schedule:run` event with no request ID or stale-response check; an earlier slower `schedule.list` overwrites newer state.<br>3. `GlobalCommandPalette.tsx:778–790` reads `botChannelIds` inside `fireSearch()` -> `queryHubSearchWithFallback(..., botChannelIds)` at line `778`, but omits `botChannelIds` from the `useEffect` dependency array `[query, scope, isComposing, closing, detectedUrl]` at line `790`, causing stale `botChannelIds` filtering when channel memberships load or change after the query starts. |

---

## 3. Disjoint File Ownership

### Writable Files (Seat 14 Only)
- `src/renderer/src/library/*`
- `src/renderer/src/assets/bots/grok-avatar-utils.ts`
- `src/renderer/src/components/channel-post-model.ts`
- `src/renderer/src/components/chats/*` (new submodules under `src/renderer/src/components/chats/` allowed)
- `src/renderer/src/components/bots/*`
- `src/renderer/src/components/Bot*.tsx`
- `src/renderer/src/components/{Dot,Grok}Avatar.tsx`
- `src/renderer/src/components/Hub*.tsx`
- `src/renderer/src/components/InlineBotSynthesisCard.tsx`
- `src/renderer/src/components/Library*.tsx`
- `src/renderer/src/components/Asset*.tsx`
- `src/renderer/src/components/AvatarCatalog.tsx`
- `src/renderer/src/components/Channel*.tsx`
- `src/renderer/src/components/Global*.tsx`
- `src/renderer/src/components/AmbientFeedbackIsland.tsx`
- `src/renderer/src/components/ApplicationLauncher.tsx`
- `src/renderer/src/components/Settings*.tsx`
- `src/renderer/src/components/HomeView.tsx`
- `src/renderer/src/components/CloneEmployeeForm.tsx`
- `src/renderer/src/components/Storage*.tsx`
- `src/renderer/src/components/{Engine,Model,Team,Category,Dropdown,AppSelect,BackButton,Icon,iconPaths,PanelDivider,PluginIcon,ProvenancePill,ScrollArea,SessionTitle,ShortcutCheatsheetModal,SlashCommandMenu,TaskQueue,EmployeePortrait,NativeInputContext}*`
- `src/renderer/src/office/*`
- `src/renderer/src/styles/*`
- **New regression tests**: `test/seat-14-*.mjs`

### Explicitly Forbidden Neighbor Files (DO NOT MODIFY)
- `src/renderer/src/state/*.ts`, `src/renderer/src/App.tsx`, `src/renderer/src/api.ts`, `src/renderer/src/chat/*`, `src/renderer/src/components/Group*.tsx`, `src/renderer/src/components/Private*.tsx`, `src/renderer/src/components/Message*.tsx` (Seat 13)
- `src/main/**/*`, `src/shared/**/*` (Seats 01–12)
- `package.json` (`@tanstack/react-virtual` is already installed)
- Existing test files (`test/library-ui-test.mjs`, `test/chats-board-v4-studio-ui-test.mjs`, `test/chats-web-redesign-ui-test.mjs`, `test/worker-input-performance-ui-test.mjs`, `test/channel-directory-ui-test.mjs`) are **read-only**.

---

## 4. Cross-Seat Interface Contracts

1. **Consume Selective Store Selectors (`SEAT-13.md §4`, Seat 13 → Seat 14)**:
   - Replace root `store` prop drilling in `LibraryView`, `HomeView`, `Settings*`, `BotChannelConversation`, `GlobalCommandPalette`, `CloneEmployeeForm`, etc., with `usePreferencesSlice()`, `useEmployeesMap()`, `useEmployeeById(id)`, `useAvatarCatalog()` from `src/renderer/src/state/appStore`.
   - **Wave 3 Transition Order**: While migrating Seat 14 components to `appStore` selectors, mark any legacy `store?: Store` prop on shared components (`LibraryView`, `BotChannelConversation`, etc.) as **optional** first so Seat 13 removing the `store={store}` prop passes in `src/renderer/src/App.tsx` never breaks `npm run typecheck`.
2. **Singleton `coverImageObserver` (`INTERFACE_CONTRACTS.md §4.8`)**:
   - Replace per-card `new IntersectionObserver(...)` in `BotChannelConversation.tsx:175` with one module-level `coverImageObserver` singleton backed by `WeakMap<Element, () => void>` and reference-counted disconnect when empty (`observedCount === 0`).

---

## 5. Detailed Upgrade & Refactoring Design

### 5.1 Virtualization & Hot-Path Algorithmic Fixes (`CAT4-10`, `CAT6-17`)
1. **Virtualization with `@tanstack/react-virtual`**:
   - **`LibraryListTable.tsx` (`150 LOC`)**: wrap table body rows in `useVirtualizer({ count: items.length, getScrollElement, estimateSize: () => 52, overscan: 10 })` preserving keyboard selection, drag-and-drop, and scroll-to-index via `LibraryListTableHandle`.
   - **`LibraryShelfGrid.tsx` (`176 LOC`)**: compute responsive column count via `ResizeObserver` (`cols = Math.max(1, Math.floor(...))`), group items into virtual rows (`Math.ceil(items.length / cols)`), and virtualize rows with `useVirtualizer`.
   - **`BotChannelConversation.tsx`**: virtualize the message/news feed list using `useVirtualizer` with dynamic `measureElement` while keeping stick-to-bottom and `unreadAfter` anchor scrolling intact.
   - **`BoardSubpage.tsx`**: virtualize turn history rows (using `useVirtualizer` on turns while keeping active streaming turn pinned/measured) so multi-turn boards with hundreds of cards stay at constant DOM node count.
2. **`WebAiTranscript.tsx` $O(N^2)$ -> $O(N)$ (`CAT4-10`)**:
   - At lines `1404–1425`, replace `rounds.slice(i + 1).some(...)` inside the `for` loop with a single reverse pass building `lastIndexByPrompt = new Map<string, number>()` in $O(N)$ time, then check `lastIndexByPrompt.get(promptNorm)! > i` in $O(1)$ per round!
3. **`useWebAiSessions.ts` Eliminate 5x `JSON.stringify` per Chunk (`CAT4-10`)**:
   - At lines `37–65`, replace `JSON.stringify(...)` comparisons with shallow structural equality / version-counter or cheap field-level comparators (e.g., comparing array lengths + last item IDs/timestamps/statuses, or reference identity when `chats:stream` emits updated fields), falling back to deep comparison ONLY when shallow hints match and counts are tiny.
4. **Singleton `coverImageObserver` & Bounded Caches (`CAT6-17`)**:
   - In `BotChannelConversation.tsx`: replace per-card `new IntersectionObserver` (`175`) with the `WeakMap`-backed singleton `coverImageObserver` (`INTERFACE_CONTRACTS.md §4.8`), and centralize `chat:changed` / `client:connected` invalidation listeners at the container/module level rather than subscribing per card.
   - In `StorageMigrationModal.tsx`: bound `trackedJobs` and `notifiedTerminalJobs` (`MAX_TRACKED_JOBS = 100`, evicting oldest terminal jobs while keeping all `running` jobs).
   - In `useChatsBoard.ts`: prune `receivedAt`, `dirtyCoreTurnsRef`, and `lastCoreSyncSigRef` when turns/boards are deleted or exceed bounded cap, and keep the watchdog `setInterval` stable via refs (depending ONLY on `isStreaming`, not recreating the interval on every `reconcileRun`/`refreshBotReply` identity change).

### 5.2 Monolith Decomposition & Sidebar Unification (`CAT5-01`)
Decompose the 12 monoliths into focused modules (targeting `<= 600–800 LOC` per view file, preserving all exported component/hook signatures and DOM `data-*` test attributes):
1. **Shared Sidebar Core (`ChatsUnifiedSidebar.tsx` + `WebAiSidebar.tsx`)**:
   - Extract `src/renderer/src/components/chats/SidebarBase.tsx` (shared search input, pinned/recent sections, drag-drop/context menu, keyboard navigation) and `sidebar-model.ts`, shrinking both `ChatsUnifiedSidebar.tsx` (883 LOC) and `WebAiSidebar.tsx` (885 LOC) to thin domain adapters (`~250 LOC` each).
2. **`WebAiSubpage.tsx` (6,004 LOC)** -> split into `webai/`:
   - `WebAiSubpage.tsx` (shell & layout orchestration)
   - `WebAiComposerBar.tsx`, `WebAiToolbar.tsx`, `WebAiModelControls.tsx`, `WebAiContextPanel.tsx`, `WebAiAttachmentShelf.tsx`, `useWebAiDrafts.ts`.
3. **`BoardSubpage.tsx` (5,613 LOC)** -> split into `board/`:
   - `BoardSubpage.tsx` (shell), `BoardTurnList.tsx` (virtualized), `BoardCardColumn.tsx`, `BoardComposerBar.tsx`, `BoardHeaderControls.tsx`, `BoardModals.tsx`.
4. **`useChatsBoard.ts` (2,849 LOC)** -> split into `board-state/`:
   - `useChatsBoard.ts` (composed public hook), `boardStreamReducer.ts`, `boardCoreSync.ts`, `boardBotDispatch.ts`, `boardStorage.ts`.
5. **`BotChannelConversation.tsx` (2,904 LOC)** -> split into `bots/`:
   - `BotChannelConversation.tsx`, `BotCoverImage.tsx` (singleton observer), `BotMessageRow.tsx`, `BotChannelHeader.tsx`, `BotChannelModals.tsx`.
6. **`LibraryView.tsx` (2,801 LOC)** -> split into `library/`:
   - `LibraryView.tsx`, `LibraryFilterBar.tsx`, `LibraryDetailInspector.tsx`, `LibraryBulkActions.tsx`, `useLibraryQuery.ts`.
7. **`GlobalCommandPalette.tsx` (1,810 LOC)** -> extract `command-palette/paletteScoring.ts`, `command-palette/paletteSources.ts`, `command-palette/PaletteResultRow.tsx`.
8. **`SettingsPanel.tsx` (1,389) / `SettingsSchedulesView.tsx` (1,233) / `ChannelNewsCard.tsx` (1,245) / `CloneEmployeeForm.tsx` (1,198) / `HomeView.tsx` (1,134) / `StorageMigrationModal.tsx` (1,105)**:
   - Extract dedicated sub-views/forms (`CloneTargetFields.tsx`, `CloneContextPreview.tsx`, `ScheduleEditorDrawer.tsx`, `ScheduleRunHistory.tsx`, `StorageMigrationPlanStep.tsx`, `StorageMigrationProgressStep.tsx`, `HomeHeroSection.tsx`, `HomeQuickCards.tsx`).

### 5.3 Form, Schedule & Palette Bug Fixes (`CAT6-18`)
1. **`CloneEmployeeForm.tsx:240–262`**:
   - On `if (targetIsCloud && !targetHostId)`: set `setPreviewState({ loading: false, data: null })` BEFORE returning so `contextLoading` never stays stuck `true`.
2. **`SettingsSchedulesView.tsx:240–267`**:
   - Add `loadSeqRef = useRef(0)` (and `mountedRef`) inside `loadAll`: capture `const seq = ++loadSeqRef.current`; ignore stale responses (`if (!mountedRef.current || seq !== loadSeqRef.current) return`) in both `try` and `finally`. Also add `runsSeqRef` to `loadHistory` (`271+`).
3. **`GlobalCommandPalette.tsx:778–790`**:
   - Add `botChannelIds` (or a stable serialized/memoized signature thereof) to the `hub.search` `useEffect` dependency array at line `790` (`[query, scope, isComposing, closing, detectedUrl, botChannelIds]`), and ensure theme-preview unmount/close cleanup reverts `document.documentElement.dataset.theme` / `dataset.shellTheme` to `originalThemeRef` if not committed.

---

## 6. Verification Plan

### Existing Read-Only Verification Commands
```sh
npm run typecheck
npm run build
npm run build:web
node test/library-ui-test.mjs
node test/library-ui-test.mjs --web
node test/chats-board-v4-studio-ui-test.mjs
node test/chats-web-redesign-ui-test.mjs
node test/worker-input-performance-ui-test.mjs
node test/channel-directory-ui-test.mjs
```

### Required UI Background Verification (per `AGENTS.md`)
- **Hidden Desktop Window (`AEXUS_BOT_HEADLESS=1`)**: run Electron UI tests (`library-ui-test.mjs`, `chats-board-v4-studio-ui-test.mjs`, `chats-web-redesign-ui-test.mjs`, `worker-input-performance-ui-test.mjs`, `channel-directory-ui-test.mjs`) with zero visible windows on screen.
- **Headless Web Browser (`--web`)**: verify `npm run build:web` + `library-ui-test.mjs --web` and Web UI rendering/virtualized scrolling, theme preview revert on palette dismiss, and form interactions in headless Chromium.

### New Regression Tests (`test/seat-14-*.mjs`)
Create `test/seat-14-ui-virtualization-and-modals-test.mjs`:
1. `CAT4-10`: Virtualized `LibraryListTable` / `LibraryShelfGrid` / `BotChannelConversation` render bounded DOM nodes for 1,000+ items; `WebAiTranscript` processes 1,000 rounds in linear $O(N)$ time; `useWebAiSessions` performs zero `JSON.stringify` per text delta.
2. `CAT6-17`: `BotChannelCoverImage` uses a single shared `IntersectionObserver` across 100 cards and disconnects cleanly on unmount; `StorageMigrationModal` bounds `trackedJobs`; `useChatsBoard` cleans up intervals/maps on unmount.
3. `CAT6-18`: `CloneEmployeeForm` clears `loading` when Cloud is selected with no host yet; `SettingsSchedulesView` discards out-of-order stale `schedule.list` responses; `GlobalCommandPalette` reverts live theme preview on Escape/backdrop close.
