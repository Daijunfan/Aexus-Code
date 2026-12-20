# Seat 11 — i18n Regression (`Failed to save file`) & Multi-Tab `FileWorkspace` Flush

- **Findings**: `R6-I18N-01` (**HIGH — CI/Test Regression**), `R6-UI-04` (**MEDIUM-HIGH**)
- **Exact Writable Files**:
  - `src/renderer/src/i18n/zh-CN.ts`
  - `src/renderer/src/components/FileWorkspace.tsx`
  - `src/renderer/src/library/LibraryFileInspector.tsx`
  - `test/seat-r6-11-i18n-multitab-save-test.mjs` *(new)*
- **Read-Only**: All other source/test/config files (including `src/renderer/src/library/LibraryFilePreviewBody.tsx`, `src/renderer/src/library/LibrarySidebar.tsx`, `test/language-coverage-test.mjs`, `test/seat-r3-17-*.mjs`, `test/seat-r4-08-*.mjs`, `test/seat-r5-13-*.mjs`).

---

## 1. Root Cause & Required Changes

### 1.1 `R6-I18N-01` — Fix Missing `'Failed to save file'` Translation (`src/renderer/src/i18n/zh-CN.ts`)
1. `FileWorkspace.tsx:105, 165` and `LibraryFileInspector.tsx:231, 259, 273` call `uiText('Failed to save file')`, which was absent from `src/renderer/src/i18n/zh-CN.ts`, breaking `test/language-coverage-test.mjs`, `test/seat-r3-17-palette-i18n-test.mjs`, and `test/seat-r4-08-a11y-theme-boundary-test.mjs`.
2. Add `"Failed to save file": "保存文件失败",` to `src/renderer/src/i18n/zh-CN.ts`, and verify `node test/language-coverage-test.mjs` passes with 0 missing keys across the entire renderer.

### 1.2 `R6-UI-04` — Flush All Dirty `openTabs` on Unmount & `onPluginFlush` (`src/renderer/src/components/FileWorkspace.tsx`)
1. In `src/renderer/src/components/FileWorkspace.tsx:54-60, 160-174`:
   - `openTabs` tracks per-tab `{ path, document, draft }` where `draft !== document.content` indicates dirty background tabs.
   - Currently `latestSave.current()` (`:163-165`) only saves the single currently active tab (`document` + `draft`), silently discarding unsaved edits in inactive `openTabs` on unmount or `onPluginFlush`.
   - Fix: Track `openTabsRef` alongside `latestPreview`, add `saveAllDirtyTabs()` saving every dirty tab in `openTabsRef.current` (plus the active tab's latest `draft` if dirty), invoke `saveAllDirtyTabs()` in both `onPluginFlush` (`:164`) and unmount cleanup (`:165`), surface errors visibly via `emitAmbientFeedback` (`label: uiText('Failed to save file')`), and preserve all existing `Cmd+S` `readOnly` focus retention and `seat-r5-13` `closeTab` / `inert` contracts.
   - Inspect `src/renderer/src/library/LibraryFileInspector.tsx` to ensure `lastSaveErrorRef` / `uiText('Failed to save file')` parity remains clean if any shared edge exists.

---

## 2. Verification

Create `test/seat-r6-11-i18n-multitab-save-test.mjs` (`--web` headless Chromium / hidden desktop):
1. Verify `node test/language-coverage-test.mjs` passes cleanly.
2. Open File A in `FileWorkspace`, edit it (dirty), switch to File B and edit File B (dirty), trigger `onPluginFlush` and unmount/employee-switch; verify BOTH File A and File B are saved (and failed background save surfaces ambient error feedback).

Run:
```sh
npm run typecheck
npm run build
npm run build:web
node test/language-coverage-test.mjs
node test/seat-r3-17-palette-i18n-test.mjs
AEXUS_BOT_HIDDEN=1 node test/seat-r4-08-a11y-theme-boundary-test.mjs
node test/seat-r5-13-frontend-lifecycle-a11y-perf-test.mjs --web
node test/seat-r6-11-i18n-multitab-save-test.mjs --web
```
