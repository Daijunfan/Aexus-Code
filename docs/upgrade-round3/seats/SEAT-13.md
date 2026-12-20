# SEAT-13: Library Renderer Monolith Split (3 Files `> 700` -> `<= 600` LOC)

---

## 1. Seat Identity & Wave
- **Seat**: `13`
- **Title**: Library Renderer Monolith Split (3 Files `> 700` -> `<= 600` LOC)
- **Execution Wave**: **Wave 2** (Depends on **Seat 01** ONLY for live full-app Desktop/Web E2E navigation in `seat-26`; all code splits, `npm run typecheck`, `npm run build:web`, `architecture-boundaries-test.mjs`, and `seat-r3-13-library-split-test.mjs` run immediately in parallel with Wave 1.)
- **Wave 2 Concurrent Self-Coordination Rule**:
  1. Immediately split `LibrarySidebar.tsx`, `LibraryShelfItems.tsx`, and `LibraryFilePreviewBody.tsx`, then run `npm run typecheck`, `npm run build:web`, `node test/architecture-boundaries-test.mjs`, and `node test/seat-r3-13-library-split-test.mjs`.
  2. Before running full-app `node test/seat-26-library-virtualization-test.mjs` and `--web`, verify `src/renderer/src/components/TeamViews.tsx` no longer contains `return null` (polling briefly or recording `WAITING_ON_SEAT_01` after static/build/component checks pass if Seat 01 is still finishing).
- **Scope Boundary**: Strictly scoped to `Aexus-Bot` (`0.58.1` on `main`). Zero `Aexus-Code` or `Work`/`Build` integration. Preserve all Library virtualization (`LibraryListTable`, `LibraryShelfGrid`, `useLibraryWindow`) and `libraryTypes.ts` / `LibraryView.tsx` contracts untouched.

---

## 2. Assigned Audit Findings

| Finding ID | Category & Severity | Title | Exact Files, Symbols & Lines | Root Cause |
|---|---|---|---|---|
| `R3-BLT-02` | **Bloat / Medium** | Three Library workbench files remain `> 700` LOC | `src/renderer/src/library/LibrarySidebar.tsx` (**799** LOC), `src/renderer/src/library/LibraryShelfItems.tsx` (**785** LOC), `src/renderer/src/library/LibraryFilePreviewBody.tsx` (**716** LOC) | Oversized UI components combine menus/lists (`LibrarySidebar.tsx`), root + subfolder card/row items (`LibraryShelfItems.tsx`), and markdown parser + inspector header + virtualized text gutter (`LibraryFilePreviewBody.tsx`) in single files exceeding `<= 650` LOC. |

---

## 3. Disjoint File Ownership

### Writable Files (Exclusive to Seat 13)
- `src/renderer/src/library/LibrarySidebar.tsx` (799 -> `<= 360` LOC)
- `src/renderer/src/library/LibrarySidebarRows.tsx` **(new, `<= 290` LOC)**
- `src/renderer/src/library/LibrarySidebarMenus.tsx` **(new, `<= 180` LOC)**
- `src/renderer/src/library/LibraryShelfItems.tsx` (785 -> `<= 300` LOC)
- `src/renderer/src/library/LibraryShelfActions.tsx` **(new, `<= 290` LOC)**
- `src/renderer/src/library/LibrarySubfolderItems.tsx` **(new, `<= 320` LOC)**
- `src/renderer/src/library/LibraryFilePreviewBody.tsx` (716 -> `<= 320` LOC)
- `src/renderer/src/library/LibraryFilePreviewMarkdown.tsx` **(new, `<= 200` LOC)**
- `src/renderer/src/library/LibraryFileInspectorHeader.tsx` **(new, `<= 260` LOC)**
- `test/seat-r3-13-library-split-test.mjs` **(new)**

### Forbidden Neighbor Files (Do NOT Modify)
- `src/renderer/src/components/LibraryView.tsx`, `src/renderer/src/library/{LibraryListTable,LibraryShelfGrid,LibraryFileInspector,LibraryShelfStage,LibraryQuickLookModal,useLibraryQuery,useLibraryWindow,libraryTypes,libraryViewModel}.ts*`
- `src/renderer/src/components/TeamViews.tsx` (Seat 01)
- `test/seat-26-library-virtualization-test.mjs` (read-only; already enforces `LibraryFilePreviewBody.tsx <= 750` LOC and all existing Library invariants)

---

## 4. Cross-Seat Interface Contracts

1. **Preserved Public Exports**:
   - `LibrarySidebar.tsx` MUST continue exporting `BuiltinLibraryCategoryId`, `ActiveLibraryCategoryId`, `LibrarySidebarProps`, and `LibrarySidebar` (consumed by `LibraryView.tsx`, `LibraryBulkActions.tsx`, `useLibraryQuery.ts`, `useLibraryNavigation.ts`).
   - `LibraryShelfItems.tsx` MUST continue exporting `INLINE_ACTIONS_STYLE`, `ShelfCardActionsProps`, `ShelfCardActions`, `EntryActionsProps`, `EntryActions`, `RemoteHostChip`, `RootFolderCardItem`, `RootFolderRowItem`, `SubfolderEntryCardItem`, and `SubfolderEntryRowItem` (consumed by `LibraryShelfGrid.tsx` and `LibraryListTable.tsx`).
   - `LibraryFilePreviewBody.tsx` MUST continue exporting `LoadedFile`, `IMAGE_FILE_RE`, `MARKDOWN_FILE_RE`, `LARGE_TEXT_THRESHOLD`, `countTextLines`, `countTextWords`, `fileExtensionBadge`, `renderInspectorMarkdown`, `LibraryFileInspectorHeader`, and `LibraryFilePreviewBody` (consumed by `LibraryFileInspector.tsx`).
2. **Zero Runtime Cycles (`architecture-boundaries-test.mjs`)**:
   - `LibrarySidebarRows.tsx` / `LibrarySidebarMenus.tsx` only use `import type` for `ActiveLibraryCategoryId` if needed (zero runtime edge back to `LibrarySidebar.tsx`).
   - `LibraryShelfActions.tsx` is a pure leaf; `LibrarySubfolderItems.tsx` imports `LibrarySculptedFolder`, `EntryActions`, `RemoteHostChip`, `VirtualMeasureProps` from `./LibraryShelfActions`; `LibraryShelfItems.tsx` imports & re-exports from `./LibraryShelfActions` and `./LibrarySubfolderItems`.
   - `LibraryFilePreviewMarkdown.tsx` is a pure leaf; `LibraryFileInspectorHeader.tsx` imports `LoadedFile` as `import type` (not needed at runtime) and zero runtime imports from `LibraryFilePreviewBody.tsx`.

---

## 5. Implementation Design & Edge-Case Handling

### 5.1 Decompose `LibrarySidebar.tsx` (799 -> ~340 LOC)
1. **`LibrarySidebarRows.tsx` (~270 LOC)**:
   - Extracts `renderVarietyLucideIcon` (`lines 49-62`), the horizontal category pill bar (`message-category-bar`, `lines 331-434`), and the unified space/host list (`library-contact-list` with `saved-clips`, `visibleCards`, empty state, and `onContextMenu`/`openRowMenuAt` triggers, `lines 437-599`).
2. **`LibrarySidebarMenus.tsx` (~165 LOC)**:
   - Extracts `LibrarySidebarStorageFooter` (`lines 601-644`), `LibrarySidebarCategoryMenu` (`catMenu` `MessageMenu`, `lines 646-678`), and `LibrarySidebarRowMenu` (`rowMenu` `MessageMenu` with category toggle checkboxes & host edit/permissions actions, `lines 680-751`).
3. **`LibrarySidebar.tsx` (~340 LOC)**:
   - Retains `BuiltinLibraryCategoryId`, `ActiveLibraryCategoryId`, `LibrarySidebarProps`, `LibrarySidebar` state (`sidebarWidth`, `filterQuery`, `catMenu`, `rowMenu`, `tabsOverflow`), `ResizeObserver` + `scrollIntoView` + `onExpandHosts` effects, `orderedAllCards`/`visibleCards` memos, sidebar header/search, resizer drag/double-click collapse logic (`lines 753-796`), and composes `<LibrarySidebarRows />` + `<LibrarySidebarMenus />`.

### 5.2 Decompose `LibraryShelfItems.tsx` (785 -> ~265 LOC)
1. **`LibraryShelfActions.tsx` (~275 LOC, leaf)**:
   - Moves `VirtualMeasureProps` (exported), `INLINE_ACTIONS_STYLE`, `ShelfCardActionsProps`, `ShelfCardActions`, `EntryActionsProps`, `EntryActions`, `LibrarySculptedFolder` (exported), and `RemoteHostChip`.
2. **`LibrarySubfolderItems.tsx` (~295 LOC)**:
   - Moves `SubfolderEntryCardItem` (`lines 506-656`) and `SubfolderEntryRowItem` (`lines 658-785`), importing `LibrarySculptedFolder`, `EntryActions`, `RemoteHostChip`, and `VirtualMeasureProps` from `./LibraryShelfActions`.
3. **`LibraryShelfItems.tsx` (~265 LOC)**:
   - Keeps `RootFolderCardItem` (`lines 285-411`) and `RootFolderRowItem` (`lines 413-497`) importing `LibrarySculptedFolder` and `ShelfCardActions` from `./LibraryShelfActions`, and re-exports all symbols from `./LibraryShelfActions` and `./LibrarySubfolderItems`.
   - Preserve exact `ref={measureRef}`, `data-index={virtualRowIndex}`, `data-nav-card="true"`, `data-nav-row="true"`, `data-nav-id`, and `lastFolderNavAtRef` double-click debounce behavior required by `seat-26` root & subfolder virtualization.

### 5.3 Decompose `LibraryFilePreviewBody.tsx` (716 -> ~300 LOC)
1. **`LibraryFilePreviewMarkdown.tsx` (~190 LOC, leaf)**:
   - Moves `LoadedFile`, `IMAGE_FILE_RE`, `MARKDOWN_FILE_RE`, `LARGE_TEXT_THRESHOLD`, `countTextLines`, `countTextWords`, `fileExtensionBadge`, `renderInlineMarkdown`, and `renderInspectorMarkdown` (`lines 27-197`).
2. **`LibraryFileInspectorHeader.tsx` (~245 LOC)**:
   - Moves `LibraryFileInspectorHeader` (`lines 199-427`) with its breadcrumb trail, document stats, Markdown source/preview toggle, soft wrap toggle, reload/save/reveal/download controls, and reading-progress bar refs.
3. **`LibraryFilePreviewBody.tsx` (~300 LOC)**:
   - Keeps `LibraryFilePreviewBody` (`lines 429-716`: virtualized `gutterWindow` + `ResizeObserver`, image zoom/dimensions toolbar, binary fallback, Markdown preview branch, and Tab-indent/Cmd+S textarea), and re-exports all symbols from `./LibraryFilePreviewMarkdown` and `./LibraryFileInspectorHeader`.

---

## 6. Verification & New Regression Test Specification

### Canonical Verification Commands
```sh
npm run typecheck
npm run build:web
node test/architecture-boundaries-test.mjs
node test/seat-r3-13-library-split-test.mjs
# Wave 2 live E2E (requires Seat 01 TeamViews.tsx restored):
node test/seat-26-library-virtualization-test.mjs
node test/seat-26-library-virtualization-test.mjs --web
```

### New Regression Suite (`test/seat-r3-13-library-split-test.mjs`)
1. **LOC & Export Preservation Audit**: Verify `LibrarySidebar.tsx`, `LibraryShelfItems.tsx`, `LibraryFilePreviewBody.tsx`, and all 6 new `library/*.tsx` submodules exist, are each `<= 650` LOC (target `<= 600` LOC), and retain every public named export expected by `LibraryView.tsx`, `LibraryShelfGrid.tsx`, `LibraryListTable.tsx`, and `LibraryFileInspector.tsx`.
2. **Zero Cycles & Clean Build**: Run esbuild bundle of `LibrarySidebar`, `LibraryShelfItems`, `LibraryFilePreviewBody` + verify `markdown` preview (`renderInspectorMarkdown`), `countTextLines`/`countTextWords`, and virtualized `RootFolderCardItem` / `SubfolderEntryCardItem` DOM attributes (`data-nav-card`, `data-index`, `data-nav-id`) render cleanly in headless Chromium without page errors.
3. **Existing `seat-26` Verification**: Confirm `node test/seat-26-library-virtualization-test.mjs` and `--web` pass completely after Seat 01 restores `TeamViews.tsx` (or record `WAITING_ON_SEAT_01` after `seat-r3-13` passes if Seat 01 is still running).
