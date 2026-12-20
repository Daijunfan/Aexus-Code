# Seat 27 — Renderer Chats Board & Unified Sidebar

## 1. Seat Identity & Wave
- **Seat**: `27` (`SEAT-27`)
- **Title**: Renderer Chats Board & Unified Sidebar
- **Execution Wave**: **Wave 3b** (depends on **Wave 3a** Seat 24 `appStore.ts` selectors and `App.tsx` host decoupling; consumes Seat 21 `shared/chats.ts` / `shared/board-engine.ts` types)
- **Dependencies**:
  - **Seat 24** (`src/renderer/src/state/appStore.ts` `usePreferencesSlice()`, `App.tsx` `ChatsViewHost`)
  - **Seat 21** (`src/shared/chats.ts`, `src/shared/board-engine.ts`, `src/shared/chat-workflows.ts`)
  - **Seat 28** (`src/renderer/src/components/chats/WebAiSidebar.tsx` consumes `SidebarBase.tsx` & `sidebar-model.ts` — preserve exported signatures)

---

## 2. Assigned Audit Findings

| Canonical ID | Summary | Exact File Paths, Symbols & Line Ranges | Verified Root Cause |
|---|---|---|---|
| `R2-WEB-01` (Medium) | `BoardTurnList` `useVirtualizer` omits `getItemKey`, risking stale height cache on turn deletion/filter | `src/renderer/src/components/chats/board/BoardTurnList.tsx:194–200` (`useVirtualizer({ count, getScrollElement, estimateSize, overscan, rangeExtractor })`) | `useVirtualizer` defaults item keys to numeric array index (`0, 1, 2...`). When `deleteTurn` removes a turn or `filterRenderableBoardTurns` hides a failed/filtered turn, `@tanstack/react-virtual` reuses stale cached row measurements from the previous turn that occupied that index, causing scroll jumps and clipped turn cards. |
| **Round 1 `SEAT-14` Carry-Over** (`CAT5-01` / `R2-BLT-01`) | Severe monolith bloat in Chats Board & Sidebar modules (`897–2,275 LOC`) | - `src/renderer/src/components/chats/BoardSubpage.tsx` (**2,275 LOC**)<br>- `src/renderer/src/components/chats/useChatsBoard.ts` (**1,977 LOC**)<br>- `src/renderer/src/components/chats/BoardOverlays.tsx` (**1,477 LOC**)<br>- `src/renderer/src/components/chats/board/BoardCardColumn.tsx` (**989 LOC**)<br>- `src/renderer/src/components/chats/SidebarBase.tsx` (**897 LOC**) | Round 1 partially extracted `board/*` and `board-state/*`, but `BoardSubpage.tsx` (2,275 LOC) and `useChatsBoard.ts` (1,977 LOC) remain nearly 3x the 600–800 LOC target, while `BoardOverlays.tsx` (1,477 LOC), `BoardCardColumn.tsx` (989 LOC), and `SidebarBase.tsx` (897 LOC) also exceed 800 LOC. |
| **Round 1 `SEAT-14 §4.1`** | `ChatsView.tsx` still requires root `store: Store` prop | `src/renderer/src/components/chats/ChatsView.tsx:33, 51, 180–182, 398` | `ChatsView` requires `store: Store` exclusively to read `store.preferences.{shellTheme, theme, viewAppearance, messageWallpaper}`, forcing `App.tsx:265` (`ChatsViewHost`) to subscribe to `useStoreSnapshot()` and re-render `ChatsView` on every unrelated employee/session store change. |

---

## 3. Disjoint File Ownership

### Writable Files (`Seat 27` Only — 39 Existing + New `board/` / `board-state/` / `sidebar/` Submodules & Tests)
- `src/renderer/src/components/chats/BoardEditorModal.tsx`
- `src/renderer/src/components/chats/BoardEngineDialog.tsx`
- `src/renderer/src/components/chats/BoardOverlays.tsx`
- `src/renderer/src/components/chats/BoardQuickLaunchModal.tsx`
- `src/renderer/src/components/chats/BoardSubpage.tsx`
- `src/renderer/src/components/chats/BoardTargetAvatar.tsx`
- `src/renderer/src/components/chats/ChatsAccessModal.tsx`
- `src/renderer/src/components/chats/ChatsCategories.tsx`
- `src/renderer/src/components/chats/ChatsTransport.tsx`
- `src/renderer/src/components/chats/ChatsUnifiedSidebar.tsx`
- `src/renderer/src/components/chats/ChatsView.tsx`
- `src/renderer/src/components/chats/ReplyDocumentPreview.tsx`
- `src/renderer/src/components/chats/SidebarBase.tsx`
- `src/renderer/src/components/chats/WorkflowDialog.tsx`
- `src/renderer/src/components/chats/board-state/boardBotDispatch.ts`
- `src/renderer/src/components/chats/board-state/boardCoreSync.ts`
- `src/renderer/src/components/chats/board-state/boardStorage.ts`
- `src/renderer/src/components/chats/board-state/boardStreamReducer.ts`
- `src/renderer/src/components/chats/board/BoardCardColumn.tsx`
- `src/renderer/src/components/chats/board/BoardComposerBar.tsx`
- `src/renderer/src/components/chats/board/BoardDirectorySidebar.tsx`
- `src/renderer/src/components/chats/board/BoardHeaderControls.tsx`
- `src/renderer/src/components/chats/board/BoardModals.tsx`
- `src/renderer/src/components/chats/board/BoardTurnList.tsx`
- `src/renderer/src/components/chats/board/boardUtils.tsx`
- `src/renderer/src/components/chats/chatErrorUtils.ts`
- `src/renderer/src/components/chats/chatsUnifiedBridge.ts`
- `src/renderer/src/components/chats/composer-attachments.ts`
- `src/renderer/src/components/chats/imageBlobCache.ts`
- `src/renderer/src/components/chats/sidebar-model.ts`
- `src/renderer/src/components/chats/useBoardHistory.ts`
- `src/renderer/src/components/chats/useChatsBoard.ts`
- `src/renderer/src/styles/board-engine.css`
- `src/renderer/src/styles/chats-board-quick.css`
- `src/renderer/src/styles/chats-board.css`
- `src/renderer/src/styles/chats-skills.css`
- `src/renderer/src/styles/chats-subpages.css`
- `src/renderer/src/styles/chats-ux-modes.css`
- `src/renderer/src/styles/chats-workflows.css`
- `(new)` Decomposed submodules under `src/renderer/src/components/chats/board/`, `board-state/`, and `sidebar/`:
  - `src/renderer/src/components/chats/board/BoardCanvasGrid.tsx`, `BoardQuickPanel.tsx`, `BoardCardActions.tsx`
  - `src/renderer/src/components/chats/board-state/useBoardWatchdog.ts`, `useBoardActions.ts`, `useBoardCatalog.ts`
  - `src/renderer/src/components/chats/BoardOverlayDrawers.tsx` (split from `BoardOverlays.tsx`)
  - `src/renderer/src/components/chats/SidebarBaseRow.tsx` (split from `SidebarBase.tsx`)
- `(new)` Regression tests: `test/seat-27-chats-board-ui-test.mjs`

### Explicitly Forbidden Neighbor Files (DO NOT MODIFY)
- `src/renderer/src/components/chats/{WebAi*,useWebAiSessions*,webAiLiveReplies*}.*`, `src/renderer/src/components/chats/webai/**/*`, `src/renderer/src/styles/chats-web.css` (Seat 28)
- `src/renderer/src/App.tsx`, `src/renderer/src/state/*.ts` (Seat 24)
- `src/main/chats/*`, `src/shared/chats*.ts` (Seat 21)
- Existing read-only tests: `test/chats-board-v4-studio-ui-test.mjs`, `test/chats-board-access-ui-test.mjs`, `test/chats-board-fresh-spawn-ui-test.mjs`, `test/chats-board-superpowers-ui-test.mjs`, `test/chats-board-visual-craft-ui-test.mjs`, `test/board-concurrent-6card-ui-test.mjs`, `test/board-flagship-ui-test.mjs`.

---

## 4. Cross-Seat Interface Contracts

1. **Consume `usePreferencesSlice()` (`Seat 24 -> Seat 27`)**:
   - In `ChatsView.tsx`, replace `store.preferences` reads (`180–182, 398`) with `usePreferencesSlice()` from `../../state/appStore`.
   - **Wave 3a/3b TypeScript Compatibility**: Because `App.tsx` / `AppHosts.tsx` (`Seat 24`, Wave 3a) may pass `store={store}` during Wave 3a compilation while `ChatsView` is updated in Wave 3b, mark `store?: Store` as **optional deprecated** on `ChatsView` props (never read internally; `preferences` comes exclusively from `usePreferencesSlice()`) or remove `store` once `AppHosts.tsx` no longer passes it. Never subscribe to `useStoreSnapshot()` inside `ChatsView`.
2. **Preserve `SidebarBase` & `sidebar-model.ts` Contract (`Seat 27 -> Seat 28`)**:
   - Keep `SidebarBase` props and `sidebar-model.ts` exports backward-compatible for `WebAiSidebar.tsx` (owned by Seat 28).
3. **Preserve `CAT6-17` Invariants (`useChatsBoard.ts`)**:
   - Preserve `pruneBoardRuntimeMaps`, ref-stabilized watchdog interval (`isStreaming` dep only), and bounded `receivedAt` / `dirtyCoreTurnsRef` / `lastCoreSyncSigRef` maps during decomposition.

---

## 5. Detailed Upgrade & Refactoring Design

### 5.1 `BoardTurnList` `getItemKey` Fix (`R2-WEB-01`)
- In `src/renderer/src/components/chats/board/BoardTurnList.tsx:194–200`:
  ```ts
  const getItemKey = useCallback(
    (index: number) => renderableTurns[index]?.turn.id ?? index,
    [renderableTurns],
  )
  const virtualizer = useVirtualizer({
    count: shouldVirtualize ? renderableTurns.length : 0,
    getScrollElement: () => scrollRef.current,
    getItemKey,
    estimateSize: () => 260,
    overscan: 4,
    rangeExtractor,
  })
  ```
- Verify `measureElement` ref callback (`ref={virtualizer.measureElement}`) binds `data-index={vItem.index}` cleanly with stable React `key={entry.turn.id}` so deleting or filtering turns preserves accurate measurements for surviving turns.

### 5.2 Decompose Chats Board & Sidebar Monoliths (`CAT5-01` / `R2-BLT-01` — Target `<= 650–700 LOC` per File)
1. **`src/renderer/src/components/chats/BoardSubpage.tsx` (2,275 LOC -> `<= 650 LOC`)**:
   - Extract `board/BoardCanvasGrid.tsx` (multi-column card grid, single-card focus mode, column resize/scroll orchestration).
   - Extract `board/BoardQuickPanel.tsx` (quick-launch presets, board starter cards, category/skill bars).
   - Keep `BoardSubpage.tsx` as the clean layout shell connecting `BoardHeaderControls`, `BoardDirectorySidebar`, `BoardCanvasGrid`, `BoardComposerBar`, and `BoardOverlays`.
2. **`src/renderer/src/components/chats/useChatsBoard.ts` (1,977 LOC -> `<= 650 LOC`)**:
   - Extract `board-state/useBoardCatalog.ts` (board list loading, selection, active board metadata, category filtering).
   - Extract `board-state/useBoardWatchdog.ts` (ref-stabilized streaming watchdog, `pruneBoardRuntimeMaps`, core sync reconciliation).
   - Extract `board-state/useBoardActions.ts` (send, retry, critique, peer-review, synthesis, delete/edit turn, stop).
   - Keep `useChatsBoard.ts` as the public hook composing these submodules with identical return contract.
3. **`src/renderer/src/components/chats/BoardOverlays.tsx` (1,477 LOC -> `<= 650 LOC`)**:
   - Extract `BoardOverlayDrawers.tsx` (reply document preview drawer, quick-inspect/workflow/access modal bindings, prompt expansion).
4. **`src/renderer/src/components/chats/board/BoardCardColumn.tsx` (989 LOC -> `<= 600 LOC`)**:
   - Extract `board/BoardCardActions.tsx` (card header controls, model/effort/tool toggles, export/pin/clear menus).
5. **`src/renderer/src/components/chats/SidebarBase.tsx` (897 LOC -> `<= 600 LOC`)**:
   - Extract `SidebarBaseRow.tsx` (item row rendering, inline rename input, context menu trigger, drag handle).

---

## 6. Verification Plan

### Existing Read-Only Verification Commands
```sh
npm run typecheck
npm run build
npm run build:web
node test/architecture-boundaries-test.mjs
node test/chats-board-v4-studio-ui-test.mjs
node test/chats-board-access-ui-test.mjs
node test/chats-board-fresh-spawn-ui-test.mjs
node test/chats-board-superpowers-ui-test.mjs
node test/chats-board-visual-craft-ui-test.mjs
node test/board-concurrent-6card-ui-test.mjs
```

### Required UI Background Verification (per `AGENTS.md`)
- **Desktop Hidden Window (`AEXUS_BOT_HIDDEN=1`, NEVER `AEXUS_BOT_HEADLESS=1` when `BrowserWindow` is needed)**: launch Electron with `AEXUS_BOT_HIDDEN=1` and assert `BrowserWindow.getAllWindows().every((w) => !w.visible && !w.focused)`.
- **Headless Web Browser (`--web`)**: verify in headless Chromium against `web/server.ts`.

### New Regression Tests (`test/seat-27-*.mjs`)
Create `test/seat-27-chats-board-ui-test.mjs` (both desktop hidden-window `AEXUS_BOT_HIDDEN=1` and `--web` headless Chromium):
1. **`R2-WEB-01` (`BoardTurnList` `getItemKey`)**:
   - Seed a board card with >15 turns of varying heights (`short` vs `long` multi-paragraph turns) so virtualization is active; delete an early long turn and toggle failed-turn filtering; assert surviving turns maintain accurate non-overlapping heights and scroll positions without stale index cache corruption.
2. **`SEAT-14 §4.1` (`ChatsView` selector migration)**:
   - Verify `ChatsView` renders theme/wallpaper from `usePreferencesSlice()` and does not depend on `store.preferences` or re-render on unrelated employee mutations.
3. **`R2-BLT-01` Module Bounds**:
   - Assert `BoardSubpage.tsx`, `useChatsBoard.ts`, `BoardOverlays.tsx`, `BoardCardColumn.tsx`, and `SidebarBase.tsx` are each `<= 750 LOC`.
