# Seat 26 — Renderer Library Workbench & Root Virtualization

## 1. Seat Identity & Wave
- **Seat**: `26` (`SEAT-26`)
- **Title**: Renderer Library Workbench & Root Virtualization
- **Execution Wave**: **Wave 3b** (depends on **Wave 3a** Seat 24 `appStore.ts` selectors; inherits all missed Round 1 `SEAT-14` Library virtualization, decomposition, selector, and regression-test work)
- **Dependencies**:
  - **Seat 24** (`src/renderer/src/state/appStore.ts` `usePreferencesSlice()`, `useEmployeesMap()`; `src/renderer/src/state/sessionStore.ts`)
  - **Seat 30** (`src/renderer/src/components/SettingsPanel.tsx` renders `LazyLibraryView` — coordinate `store?: Store` removal cleanly)

---

## 2. Assigned Audit Findings

| Canonical ID | Summary | Exact File Paths, Symbols & Line Ranges | Verified Root Cause |
|---|---|---|---|
| **Round 1 `SEAT-14` Carry-Over** (`CAT4-10` + `LOW-02`) | `LibraryListTable` & `LibraryShelfGrid` `mode === 'root'` unvirtualized; single-row height assumption in `useLibraryWindow.ts`; dead `VirtualHint` type exports | - `src/renderer/src/library/LibraryListTable.tsx:2, 5, 27–59` (`LibraryListVirtualHint`, unvirtualized `mode === 'root'`)<br>- `src/renderer/src/library/LibraryShelfGrid.tsx:2, 5, 49–79` (`LibraryGridVirtualHint`, unvirtualized `mode === 'root'`)<br>- `src/renderer/src/library/useLibraryWindow.ts:60–68, 97–102` (measures only the first `tbody tr` for all rows; omits per-item dynamic measurement)<br>- `src/renderer/src/library/useShelfNavigation.ts` (virtualized `rootSections` handling) | 1. Round 1 virtualized `mode === 'subfolder'`, leaving `mode === 'root'` (which can contain many host/workspace/group/channel cards) eagerly rendering every `RootFolderRowItem` / `RootFolderCardItem` in DOM.<br>2. `useLibraryWindow.ts:60–68` queries only the first table row (`contentEl.querySelector('tbody tr:not(.library-list-spacer)')`) and reuses that fixed height for all virtualized rows, risking clipped/overlapping rows when rows wrap or show extra metadata.<br>3. Both `LibraryListTable.tsx:2,5` and `LibraryShelfGrid.tsx:2,5` export unused `LibraryListVirtualHint` / `LibraryGridVirtualHint` types and import `Virtualizer` solely for those dead aliases. |
| **Round 1 `SEAT-14` Carry-Over** (`CAT5-01` / `R2-BLT-01`) | Residual Library workbench monoliths (`> 800 LOC`) & missing `test/seat-14-*.mjs` coverage | - `src/renderer/src/library/useLibraryQuery.ts` (**1,351 LOC**)<br>- `src/renderer/src/library/LibraryFileInspector.tsx` (**954 LOC**)<br>- `src/renderer/src/library/LibraryShelfStage.tsx` (**921 LOC**)<br>- `src/renderer/src/library/LibraryQuickLookModal.tsx` (**810 LOC**)<br>- *(Verified on disk)* Round 1 `SEAT-14` already finished splitting `src/renderer/src/components/LibraryView.tsx` (**574 LOC**), `LibraryBulkActions.tsx` (**573 LOC**), and `useLibraryNavigation.ts` (**699 LOC**), leaving `LibraryView.tsx`'s `store?: Store` prop fallback and the 4 `library/` modules above still exceeding 800 LOC. | Round 1 `SEAT-14` extracted `LibraryView.tsx` down to **574 LOC** (alongside `LibraryBulkActions.tsx` 573 LOC and `useLibraryNavigation.ts` 699 LOC), **but** `useLibraryQuery.ts` (1,351 LOC), `LibraryFileInspector.tsx` (954 LOC), `LibraryShelfStage.tsx` (921 LOC), and `LibraryQuickLookModal.tsx` (810 LOC) remain monolithic (>800 LOC), mixing search/catalog/host queries, preview formatting, inline editing, context menus, and drag/selection logic. Furthermore, Round 1 never created `test/seat-14-*.mjs` covering Library virtualization. |
| **Round 1 `SEAT-14 §4.1`** | `LibraryView.tsx` still accepts & falls back to `store?: Store` prop | `src/renderer/src/components/LibraryView.tsx:44–75` (`store?: Store`, `store?.preferences ?? slicePreferences`, `store?.sessions`) | `LibraryView.tsx` still retains `store?: Store` fallback branches and `SettingsPanel.tsx:602` still passes `store={store}` to `LazyLibraryView`, keeping legacy prop-drilling alive. |

---

## 3. Disjoint File Ownership

### Writable Files (`Seat 26` Only — 38 Existing + New `library/` Submodules & Tests)
- `src/renderer/src/components/AssetGallery.tsx`
- `src/renderer/src/components/AssetIdentity.tsx`
- `src/renderer/src/components/AvatarCatalog.tsx`
- `src/renderer/src/components/LibraryAccessDialog.tsx`
- `src/renderer/src/components/LibraryView.tsx`
- `src/renderer/src/library/CloudHostModal.tsx`
- `src/renderer/src/library/LibraryBulkActions.tsx`
- `src/renderer/src/library/LibraryCategoryModal.tsx`
- `src/renderer/src/library/LibraryDetailInspector.tsx`
- `src/renderer/src/library/LibraryDialogs.tsx`
- `src/renderer/src/library/LibraryDocumentViewer.tsx`
- `src/renderer/src/library/LibraryDropOverlay.tsx`
- `src/renderer/src/library/LibraryFileInspector.tsx`
- `src/renderer/src/library/LibraryFileThumbnail.tsx`
- `src/renderer/src/library/LibraryFilterBar.tsx`
- `src/renderer/src/library/LibraryListTable.tsx`
- `src/renderer/src/library/LibraryModals.tsx`
- `src/renderer/src/library/LibraryQuickLookModal.tsx`
- `src/renderer/src/library/LibrarySearchResults.tsx`
- `src/renderer/src/library/LibraryShelfGrid.tsx`
- `src/renderer/src/library/LibraryShelfItems.tsx`
- `src/renderer/src/library/LibraryShelfStage.tsx`
- `src/renderer/src/library/LibrarySidebar.tsx`
- `src/renderer/src/library/LibraryTopbar.tsx`
- `src/renderer/src/library/StorageBreakdownModal.tsx`
- `src/renderer/src/library/library-shelf-stage.css`
- `src/renderer/src/library/libraryCache.ts`
- `src/renderer/src/library/libraryMutations.ts`
- `src/renderer/src/library/libraryText.ts`
- `src/renderer/src/library/libraryTypes.ts`
- `src/renderer/src/library/libraryViewModel.tsx`
- `src/renderer/src/library/openChannelInLibrary.ts`
- `src/renderer/src/library/pdfThumbCache.ts`
- `src/renderer/src/library/resolveOpenTarget.ts`
- `src/renderer/src/library/useLibraryNavigation.ts`
- `src/renderer/src/library/useLibraryQuery.ts`
- `src/renderer/src/library/useLibraryWindow.ts`
- `src/renderer/src/library/useShelfNavigation.ts`
- `(new)` Decomposed submodules under `src/renderer/src/library/`:
  - `src/renderer/src/library/useLibraryCatalogQuery.ts` (split from `useLibraryQuery.ts`)
  - `src/renderer/src/library/useLibraryFolderQuery.ts` (split from `useLibraryQuery.ts`)
  - `src/renderer/src/library/LibraryFilePreviewBody.tsx` (split from `LibraryFileInspector.tsx`)
  - `src/renderer/src/library/LibraryShelfEmptyState.tsx` / `LibraryShelfToolbar.tsx` (split from `LibraryShelfStage.tsx`)
- `(new)` Regression tests: `test/seat-26-library-virtualization-test.mjs`

### Explicitly Forbidden Neighbor Files (DO NOT MODIFY)
- `src/renderer/src/state/*.ts`, `src/renderer/src/App.tsx`, `src/renderer/src/api.ts` (Seat 24)
- `src/renderer/src/components/SettingsPanel.tsx` (Seat 30)
- `src/renderer/src/components/chats/*`, `src/renderer/src/components/bots/*`, `src/renderer/src/chat/*` (Seats 25, 27, 28, 29)
- `src/main/library/*`, `src/main/assets*`, `src/shared/library-api.ts` (Seats 14 & 15)
- Existing read-only tests: `test/library-ui-test.mjs`, `test/library-core-test.mjs`, `test/library-file-up-navigation-test.mjs`, `test/library-host-reorder-test.mjs`, `test/library-sidebar-avatars-and-reorder-test.mjs`, `test/assets-ui-test.mjs`, `test/asset-workbench-ui-test.mjs`.

---

## 4. Cross-Seat Interface Contracts

1. **Consume Wave 3a Selectors & Remove `store` Prop (`Seat 24 -> Seat 26`, `Seat 26 <-> Seat 30`)**:
   - In `LibraryView.tsx`, remove `store?: Store` from `LibraryViewProps` (after verifying `Seat 30` removes `store={store}` at `SettingsPanel.tsx:602`; to avoid any parallel Wave 3b typecheck hazard if `Seat 26` lands slightly before `Seat 30`, read solely from `usePreferencesSlice()` and `useEmployeesMap()`, and either coordinate simultaneous removal of `store` in `SettingsPanel.tsx:602` or remove `store: Store` cleanly once `SettingsPanel.tsx` drops it — better: document `store` removal from `LibraryViewProps` as the Wave 3b target AND require Seat 30 to drop `store={store}` on `<LazyLibraryView>`!).
2. **Preserve `LibraryListTableHandle` / `LibraryShelfGridHandle` (`ShelfHandle`)**:
   - `ensureIndexVisible(index)` and keyboard navigation (`onRootKey` / `onEntryKey`) continue working identically for both `mode === 'root'` and `mode === 'subfolder'`.

---

## 5. Detailed Upgrade & Refactoring Design

### 5.1 Virtualize `mode === 'root'`, Dynamic Row Height & Remove Dead `VirtualHint` Types (`CAT4-10` / `LOW-02`)
1. **Remove Dead Types**:
   - Delete `import type { Virtualizer } from '@tanstack/react-virtual'` and `export type LibraryListVirtualHint` / `export type LibraryGridVirtualHint` from `LibraryListTable.tsx:2,5` and `LibraryShelfGrid.tsx:2,5`.
2. **Virtualize `mode === 'root'` in `LibraryListTable.tsx` & `LibraryShelfGrid.tsx`**:
   - Pass `scrollContainerRef` (`listScrollRef` / `shelfScrollRef`) to `useShelfNavigation(...)` in **both** `mode === 'root'` and `mode === 'subfolder'` (and ensure `LibraryShelfStage.tsx` provides the scroll container ref for `mode === 'root'`).
   - In `LibraryListTable.tsx`: when `props.mode === 'root'` and `props.displayedRootCards.length > LIBRARY_VIRTUALIZE_THRESHOLD`, slice `props.displayedRootCards.slice(windowState.startIndex, windowState.endIndex)` bounded by `<tr className="library-list-spacer">` top/bottom spacers, preserving `selectedId`, `onRootKey`, and `scrollToIndex`.
   - In `LibraryShelfGrid.tsx`: when `props.mode === 'root'`, flatten `rootSections` into virtualized grid rows (section header rows occupying full width + card grid rows of `columns` width) or virtualize cards per flat/sectioned row list inside `useLibraryWindow.ts`, keeping `data-nav-id` and keyboard arrow/Home/End navigation exact via `useShelfNavigation`.
3. **Dynamic Row Height Measurement in `useLibraryWindow.ts`**:
   - Replace the single-first-row `querySelector('tbody tr:not(.library-list-spacer)')` check (`60–68`) with `@tanstack/react-virtual`'s `measureElement` support (or per-rendered-row `ResizeObserver` / `virtualizer.measureElement` ref callback + `getItemKey: (index) => itemKeys?.[index] ?? index`), so variable-height list rows and responsive grid cards never clip or misalign spacers.

### 5.2 Decompose Library Monoliths (`CAT5-01` / `R2-BLT-01` — Target `<= 700 LOC` per File)
1. **`src/renderer/src/library/useLibraryQuery.ts` (1,351 LOC -> `<= 500 LOC`)**:
   - Extract `useLibraryCatalogQuery.ts` (hosts, categories, employee workspace cards, channel summaries, cache invalidation).
   - Extract `useLibraryFolderQuery.ts` (directory listing, sorting, pagination, search results, request-seq cancellation).
   - `useLibraryQuery.ts` composes both hooks and preserves its exact return shape.
2. **`src/renderer/src/library/LibraryFileInspector.tsx` (954 LOC -> `<= 550 LOC`)**:
   - Extract `LibraryFilePreviewBody.tsx` (image/PDF/markdown/code preview panes and zoom/download actions).
3. **`src/renderer/src/library/LibraryShelfStage.tsx` (921 LOC -> `<= 550 LOC`)**:
   - Extract `LibraryShelfToolbar.tsx` and `LibraryShelfEmptyState.tsx`, passing `listScrollRef`/`shelfScrollRef` uniformly in both `root` and `subfolder` modes.
4. **`src/renderer/src/library/LibraryQuickLookModal.tsx` (810 LOC -> `<= 600 LOC`)**:
   - Extract quick-look metadata sidebar / keyboard navigation helper into `LibraryQuickLookSidebar.tsx` (or `LibraryFilePreviewBody.tsx` shared preview).
5. **`src/renderer/src/components/LibraryView.tsx` (574 LOC)**:
   - Remove `store?: Store` prop and fallback logic (`45, 64–74`), reading solely from `usePreferencesSlice()` and `useEmployeesMap()`.

---

## 6. Verification Plan

### Existing Read-Only Verification Commands
```sh
npm run typecheck
npm run build
npm run build:web
node test/architecture-boundaries-test.mjs
node test/library-ui-test.mjs
node test/library-ui-test.mjs --web
node test/library-core-test.mjs
node test/library-file-up-navigation-test.mjs
node test/library-host-reorder-test.mjs
node test/library-sidebar-avatars-and-reorder-test.mjs
node test/assets-ui-test.mjs
```

### Required UI Background Verification (per `AGENTS.md`)
- **Desktop Hidden Window (`AEXUS_BOT_HIDDEN=1`, NEVER `AEXUS_BOT_HEADLESS=1` when `BrowserWindow` is needed)**: launch Electron with `AEXUS_BOT_HIDDEN=1`, assert `!w.visible && !w.focused` across all `BrowserWindow`s.
- **Headless Web Browser (`--web`)**: run in headless Chromium against `vite` / `web/server.ts` with isolated temp `AEXUS_BOT_HOME`.

### New Regression Tests (`test/seat-26-*.mjs`)
Create `test/seat-26-library-virtualization-test.mjs` (both desktop hidden-window `AEXUS_BOT_HIDDEN=1` and `--web` headless Chromium):
1. **`CAT4-10` Root & Subfolder Virtualization**:
   - Seed >150 root cards (hosts/workspaces/groups/channels) AND a subfolder with >300 files; switch between List and Grid modes in both `mode === 'root'` and `mode === 'subfolder'`.
   - Assert rendered DOM node count (`tbody tr` / `.library-folder-card` / `.library-file-card`) stays strictly bounded (`<< 150` / `<< 300`), scroll spacers update cleanly when scrolling, and keyboard navigation (`ArrowDown`/`End`) scrolls virtualized items into view.
2. **Dynamic Row Height & `LOW-02` Cleanup**:
   - Verify `LibraryListVirtualHint` and `LibraryGridVirtualHint` are absent and variable-height rows do not overlap during scroll.
3. **`R2-BLT-01` & `SEAT-14 §4.1` Structural Checks**:
   - Verify `LibraryView.tsx` has no `store` prop/fallback and `useLibraryQuery.ts`, `LibraryFileInspector.tsx`, `LibraryShelfStage.tsx`, and `LibraryQuickLookModal.tsx` are each `<= 750 LOC`.
