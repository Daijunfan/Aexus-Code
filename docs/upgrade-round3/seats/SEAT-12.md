# SEAT-12: Chats Board CSS A11y, `seat-27` Repair & Board Monolith Split

---

## 1. Seat Identity & Wave
- **Seat**: `12`
- **Title**: Chats Board CSS A11y, `seat-27` Repair & Board Monolith Split
- **Execution Wave**: **Wave 2** (Depends on **Seat 01** ONLY for live full-app Desktop/Web E2E navigation; CSS fix, monolith splits, `test/seat-27-chats-board-ui-test.mjs` repairs, and component harness checks run immediately in parallel with Wave 1.)
- **Wave 2 Concurrent Self-Coordination Rule**:
  1. Immediately implement `chats-board.css` A11y fixes, `BoardComposerBar.tsx` / `ChatsCategories.tsx` / `BoardHeaderControls.tsx` decompositions, `test/seat-27-chats-board-ui-test.mjs` desktop CSS fallback + hover/Tab fixes, `npm run typecheck`, `npm run build`, `npm run build:web`, `node test/architecture-boundaries-test.mjs`, and the standalone `seat-27` component virtualizer/selector harness (`runComponentVirtualizerAndSelectorHarness()`).
  2. Before running full-app live Desktop/Web E2E (`runLiveWebE2E` / `runLiveDesktopHiddenWindowE2E` in `test/seat-27-chats-board-ui-test.mjs`), verify `src/renderer/src/components/TeamViews.tsx` no longer contains `return null` (polling briefly if Seat 01 is finishing, or recording `WAITING_ON_SEAT_01` after static/build/component checks pass if Seat 01 is still in progress).
- **Scope Boundary**: Strictly scoped to `Aexus-Bot` (`0.58.1` on `main`). Zero `Aexus-Code` or `Work`/`Build` integration. Do NOT modify `BoardSubpage.tsx`, `useChatsBoard.ts`, `BoardOverlays.tsx`, `BoardTurnList.tsx`, or `TeamViews.tsx`.

---

## 2. Assigned Audit Findings

| Finding ID | Category & Severity | Title | Exact Files, Symbols & Lines | Root Cause |
|---|---|---|---|---|
| `R3-WEB-02` | **UI & A11y / High** | `chats-board.css` hides `.chats-board-card-actions` (and sibling card hover tools) with `visibility: hidden` & `seat-27` desktop CSS fallback fails | `src/renderer/src/styles/chats-board.css:7541-7554` (plus sibling `7595-7618` `.chats-board-turn-mini-actions`, `7621-7632` `.chats-code-actions`); `test/seat-27-chats-board-ui-test.mjs:769-774,887` | `visibility: hidden` removes card action buttons (including `[data-board-card-expand]`) from keyboard `Tab` order, prevents `:focus-within` from ever triggering via keyboard navigation, and causes Playwright's `element is not visible` failure in `seat-27 --web:887`. Under desktop Electron (`file://` origin), `seat-27:769-774` falls back to `page.route('**/__seat27_live_chats.css')` + `page.addStyleTag({ url })`, which fails with `page.addStyleTag: Event`. |
| `R3-BLT-02` | **Bloat / Medium** | Remaining Chats Board renderer monoliths `> 700` LOC | `src/renderer/src/components/chats/board/BoardComposerBar.tsx` (**875** LOC), `src/renderer/src/components/chats/ChatsCategories.tsx` (**797** LOC), `src/renderer/src/components/chats/board/BoardHeaderControls.tsx` (**733** LOC) | Oversized JSX/hook modules exceed the `<= 650` LOC maintainability budget (`<= 600` LOC target). |

---

## 3. Disjoint File Ownership

### Writable Files (Exclusive to Seat 12)
- `src/renderer/src/styles/chats-board.css`
- `src/renderer/src/components/chats/board/BoardComposerBar.tsx` (875 -> `<= 420` LOC)
- `src/renderer/src/components/chats/board/BoardComposerStrips.tsx` **(new, `<= 250` LOC)**
- `src/renderer/src/components/chats/board/BoardComposerPopovers.tsx` **(new, `<= 320` LOC)**
- `src/renderer/src/components/chats/ChatsCategories.tsx` (797 -> `<= 420` LOC)
- `src/renderer/src/components/chats/board/chatsCategoryShared.ts` **(new, `<= 90` LOC)**
- `src/renderer/src/components/chats/board/ChatsCategoryModals.tsx` **(new, `<= 390` LOC)**
- `src/renderer/src/components/chats/board/BoardHeaderControls.tsx` (733 -> `<= 300` LOC)
- `src/renderer/src/components/chats/board/BoardToolbarMenu.tsx` **(new, `<= 290` LOC)**
- `src/renderer/src/components/chats/board/BoardHeaderSubbars.tsx` **(new, `<= 240` LOC)**
- `test/seat-27-chats-board-ui-test.mjs`

### Forbidden Neighbor Files (Do NOT Modify)
- `src/renderer/src/components/TeamViews.tsx` (Seat 01)
- `src/renderer/src/components/chats/BoardSubpage.tsx`, `src/renderer/src/components/chats/useChatsBoard.ts`, `src/renderer/src/components/chats/BoardOverlays.tsx`, `src/renderer/src/components/chats/board/BoardTurnList.tsx`, `src/renderer/src/components/chats/board/BoardCardActions.tsx`, `src/renderer/src/components/chats/board/BoardFocusPane.tsx`
- `src/renderer/src/components/chats/webai/*` (Seat 15)
- `src/renderer/src/components/HomeView.tsx` (Seat 16)

---

## 4. Cross-Seat Interface Contracts

1. **Frozen CSS A11y Contract (`INTERFACE_CONTRACTS.md` §5)**:
   - `src/renderer/src/styles/chats-board.css:7541-7554`: `.chats-view .chats-board-card .chats-board-card-actions > .chats-board-icon-btn:not(.is-danger):not(.is-active)` and `.chats-board-menu-wrap:not(:has(.is-active))` MUST NOT use `visibility: hidden`. They must stay in the accessibility & keyboard `Tab` order using `opacity: 0` (or `0.35`) + `pointer-events: auto` at rest, transitioning to `opacity: 1` on `:hover`, `:focus-within`, and `.is-active`.
2. **Preserved Public Component & Hook Exports (Zero Caller Breakage)**:
   - `BoardComposerBar.tsx`: continues exporting `BoardComposerBar` with identical props consumed by `BoardSubpage.tsx:19,455`.
   - `ChatsCategories.tsx`: continues exporting `ChatsCategory`, `CategoryCandidate`, `displayChatsCategoryName`, `useChatsCategories`, `ChatsCategoryRail`, `ChatsCategoryEditor`, and `ChatsCategoryMembership` consumed by `ChatsView.tsx`, `ChatsUnifiedSidebar.tsx`, `WebAiSidebar.tsx`, `BoardQuickPanel.tsx`, `BoardDirectorySidebar.tsx`, `BoardSubpage.tsx`, `sidebar-model.ts`, and `useWebAiSubpageController.tsx`.
   - `BoardHeaderControls.tsx`: continues exporting `BoardLatestProgress` and `BoardHeaderControls` with identical props consumed by `BoardSubpage.tsx:21,330`.
3. **Zero Runtime Cycles (`architecture-boundaries-test.mjs`)**:
   - Strict DAG: parent modules import and re-export from `board/` leaf submodules; extracted `board/` submodules NEVER perform runtime imports back to `BoardComposerBar.tsx`, `ChatsCategories.tsx`, or `BoardHeaderControls.tsx`.

---

## 5. Implementation Design & Edge-Case Handling

### 5.1 Fix Keyboard-Focusable Card Actions & Sibling Hover Rules (`src/renderer/src/styles/chats-board.css`)
1. **`lines 7541-7554`** (`.chats-board-card-actions`):
   - Remove `visibility: hidden` (`line 7544`) and `visibility: visible` (`line 7553`), and keep `pointer-events: auto`:
     ```css
     .chats-view .chats-board-card .chats-board-card-actions > .chats-board-icon-btn:not(.is-danger):not(.is-active),
     .chats-view .chats-board-card .chats-board-card-actions > .chats-board-menu-wrap:not(:has(.is-active)) {
       opacity: 0;
       pointer-events: auto;
       transition: opacity 120ms ease;
     }

     .chats-view .chats-board-card:hover .chats-board-card-actions > .chats-board-icon-btn,
     .chats-view .chats-board-card:focus-within .chats-board-card-actions > .chats-board-icon-btn,
     .chats-view .chats-board-card .chats-board-card-actions > .chats-board-icon-btn.is-active,
     .chats-view .chats-board-card:hover .chats-board-card-actions > .chats-board-menu-wrap,
     .chats-view .chats-board-card:focus-within .chats-board-card-actions > .chats-board-menu-wrap,
     .chats-view .chats-board-card .chats-board-card-actions > .chats-board-menu-wrap:has(.is-active) {
       opacity: 1;
     }
     ```
2. **Sibling `visibility: hidden` defect class (`lines 7595-7618`, `7621-7632`)**:
   - In `.chats-board-turn-mini-actions` (`lines 7595-7618`): remove `visibility: hidden` / `visibility: visible` so keyboard `Tab` reaches turn mini-action buttons (which triggers `:focus-within` and sets `opacity: 1; pointer-events: auto` while fading `.chats-board-telemetry` out cleanly).
   - In `.chats-code-actions` (`lines 7621-7632`): replace `visibility: hidden` / `visibility: visible` with `opacity: 0` / `opacity: 1` (`pointer-events: auto`) so code block copy/wrap controls remain keyboard-reachable.

### 5.2 Repair `test/seat-27-chats-board-ui-test.mjs`
1. **Desktop CSS Fallback (`lines 769-774`)**:
   - Remove the `page.route('**/__seat27_live_chats.css', ...)` + `page.addStyleTag({ url: new URL('./__seat27_live_chats.css', page.url()).href })` block that fails under `file://` URLs.
   - Replace directly with `await page.addStyleTag({ content: cssBody })` inside `if (fs.existsSync(cssPath))` (no URL route interception needed for CSS).
2. **Hover + Keyboard Tab Action Verification (`line 887`)**:
   - Before clicking `[data-board-card-expand="web:${cgptId}"]`, hover the card (`const card = page.locator(\`[data-board-card="web:${cgptId}"]\`); await card.hover()`) AND add a deterministic keyboard `Tab` accessibility check verifying that `[data-board-card-expand="web:${cgptId}"]` is focusable via keyboard (`focus()` / `Tab`) and resolves computed `opacity === '1'` and `visibility !== 'hidden'` under `:focus-within` without pointer hover.
3. **Round 3 LOC & CSS Guard in `verifyModuleBoundsAndContracts()` (`lines 41-94`)**:
   - Add `BoardComposerBar.tsx`, `ChatsCategories.tsx`, `BoardHeaderControls.tsx`, and all 6 new Seat 12 submodules to the static `<= 650` LOC verification list (`<= 600` LOC target), and assert `chats-board.css` no longer applies `visibility: hidden` to `.chats-board-card-actions`, `.chats-board-turn-mini-actions`, or `.chats-code-actions`.

### 5.3 Decompose `BoardComposerBar.tsx` (875 -> ~370 LOC)
1. **`BoardComposerStrips.tsx` (~220 LOC)**:
   - Extracts status/context strips above the composer (`lines 174-335` & `577-611`): toast pill, `quotedRef` quote strip (with `build`/`critique`/`verify` intent buttons), `quickLaunchTotal` armed strip, `hasPrefix`/`mentionedKeys` meta strip, `attachments` pill strip, `axFiles` warning, `uploadingFiles` status, and `uploadError` alert.
2. **`BoardComposerPopovers.tsx` (~290 LOC)**:
   - Extracts all three floating composer popovers (`lines 337-575`): `BoardMentionPickerPopover` (universal `@Skill`, cloud `@` choices, and `@` board members), `BoardSlashPalettePopover` (`boardSlashCommands`), and `BoardPresetsPopover` (`BOARD_PROMPT_PRESETS`).
3. **`BoardComposerBar.tsx` (~370 LOC)**:
   - Retains `BoardComposerBar` component signature & props, renders `<BoardComposerStrips />`, `<BoardComposerPopovers />`, and keeps the core `<div className="chats-composer chats-board-composer">` (`textarea` input/paste/select handlers + `.chats-board-composer-bar` tool buttons, mode toggle, roster chips, stop/send actions).

### 5.4 Decompose `ChatsCategories.tsx` (797 -> ~390 LOC)
1. **`board/chatsCategoryShared.ts` (~75 LOC, leaf)**:
   - Moves `ChatsCategory`, `CategoryCandidate`, `SELECTION_STORAGE`, `DEFAULT_UNIFIED_CATEGORIES`, `displayChatsCategoryName`, `readSelectedCategory`, `normalizeUnified`.
2. **`board/ChatsCategoryModals.tsx` (~370 LOC)**:
   - Moves `ChatsCategoryEditor` (`lines 437-698`) and `ChatsCategoryMembership` (`lines 700-797`), importing shared types and `displayChatsCategoryName` from `./chatsCategoryShared`.
3. **`ChatsCategories.tsx` (~390 LOC)**:
   - Keeps `useChatsCategories` (`lines 80-211`) and `ChatsCategoryRail` (`lines 213-435`), and re-exports `ChatsCategory`, `CategoryCandidate`, `displayChatsCategoryName`, `ChatsCategoryEditor`, `ChatsCategoryMembership`. Zero cycles (`ChatsCategories.tsx` -> `board/chatsCategoryShared.ts`, `board/ChatsCategoryModals.tsx` -> `board/chatsCategoryShared.ts`).

### 5.5 Decompose `BoardHeaderControls.tsx` (733 -> ~280 LOC)
1. **`BoardToolbarMenu.tsx` (~275 LOC)**:
   - Extracts the `.chats-board-menu-wrap` dropdown (`lines 286-530`: compare/split/peer-critique/save-prompt-skill/search/export/organize/quick-launch/engine/access/new-chat-all/clear with two-click confirmation state).
2. **`BoardHeaderSubbars.tsx` (~220 LOC)**:
   - Extracts the three sub-bars below `<header>` (`lines 534-730`): `BoardTurnSearchBar`, `BoardSharedPromptBar` (turn stepper, `showAllTurns` toggle, winner chip, progress bar), and `BoardNarrowJumpBar` (`>= 3` models quick jump pills).
3. **`BoardHeaderControls.tsx` (~280 LOC)**:
   - Retains `BoardLatestProgress`, `BoardHeaderControls` header row (inline title edit, count badge, progress pill, retry-failed, synthesize, layout-cycle, customize button), and composes `<BoardToolbarMenu />` + `<BoardHeaderSubbars />`.

---

## 6. Verification & New Regression Test Specification

### Canonical Verification Commands
```sh
npm run typecheck
npm run build
npm run build:web
node test/architecture-boundaries-test.mjs
# Wave 2 component + live E2E (live E2E requires Seat 01 TeamViews.tsx restored):
node test/seat-27-chats-board-ui-test.mjs
node test/seat-27-chats-board-ui-test.mjs --web
```

### Required Assertions in `test/seat-27-chats-board-ui-test.mjs`
1. **Static LOC & `noUnusedLocals` Parity**: `BoardComposerBar.tsx`, `ChatsCategories.tsx`, `BoardHeaderControls.tsx`, and all 6 new `board/*.ts*` submodules are `<= 650` LOC (target `<= 600` LOC); `architecture-boundaries-test.mjs` reports `cycles: []`.
2. **CSS A11y Regression Check**: `chats-board.css` contains zero `visibility: hidden` declarations on `.chats-board-card-actions`, `.chats-board-turn-mini-actions`, or `.chats-code-actions`.
3. **Desktop CSS Injection (`line 769-774`)**: Live bundle injection succeeds under Electron `file://` via `page.addStyleTag({ content: cssBody })` with `0` `pageerror` events.
4. **Hover + Keyboard `Tab` Reveal (`line 887`)**: Both card hover click and keyboard focus (`Tab` / `:focus-within`) on `[data-board-card-expand]` succeed in Desktop (`AEXUS_BOT_HIDDEN=1`) and `--web` headless Chromium, keeping `BrowserWindow.getAllWindows().every(w => !w.isVisible() && !w.isFocused())`.
