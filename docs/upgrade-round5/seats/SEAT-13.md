# Seat 13 — Frontend Lifecycle, `inert` A11y, Focus & Feed Perf (`R5-UI-04`..`07`)

- **Findings Owned**: `R5-UI-04` (**HIGH**), `R5-UI-05` (**HIGH**), `R5-UI-06` (**MEDIUM**), `R5-UI-07` (**MEDIUM-HIGH**)
- **Execution Mode**: Immediate 1-shot parallel execution.
- **Disjoint File Ownership**:
  - `src/renderer/src/components/chats/board/useBoardComposerController.ts`
  - `src/renderer/src/components/chats/board/BoardHeaderSubbars.tsx`
  - `src/renderer/src/components/chats/board/BoardCanvasGrid.tsx`
  - `src/renderer/src/library/LibraryFileInspector.tsx`
  - `src/renderer/src/library/LibraryFilePreviewBody.tsx`
  - `src/renderer/src/library/LibrarySidebar.tsx`
  - `src/renderer/src/components/FileWorkspace.tsx`
  - `src/renderer/src/styles/workbench.css`
  - `src/renderer/src/components/EmployeeTerminal.tsx`
  - `src/renderer/src/components/ChannelPostFeed.tsx`
  - `src/renderer/src/components/ShortcutCheatsheetModal.tsx`
  - `test/seat-r5-13-frontend-lifecycle-a11y-perf-test.mjs` *(new)*
- **Read-Only Reference**: `docs/upgrade-round5/INTERFACE_CONTRACTS.md §1, §7`, `src/renderer/src/components/bots/BotChannelBoardGrid.tsx`

---

## 1. Root Cause & Verified Locations
1. **Lifecycle & Focus (`R5-UI-04`)**:
   - `useBoardComposerController.ts:108, 111, 392-401`: freezes `sessionStorage.getItem('aexus-bot-client')` in `useState` (diverging on WS `4000` rotation), calls `localStorage.getItem` unguarded in render, and `quickLaunchSend` `.catch()` restores prompt/skills/slots onto a newly switched board without verifying `activeBoard.id`.
   - `LibraryFileInspector.tsx:242-247` & `FileWorkspace.tsx:131, 138, 171`: unmount/tab-close/`up` auto-save handlers swallow rejections silently (`catch {}`), losing user edits without error feedback.
   - `LibraryFilePreviewBody.tsx:275` & `FileWorkspace.tsx:232`: `disabled={loading || saving}` blurs `<textarea>` on every `Cmd+S`. (Note: `LibraryFilePreviewBody.tsx:100` `ResizeObserver` deps `[lines, syncGutterWindow, markdownMode, isMarkdown, loading]` and `<= 320` LOC budget—currently `314/320`—are statically enforced by read-only `test/seat-r4-09-drafts-gutter-grid-test.mjs:47-52` and `test/seat-r3-13-library-split-test.mjs:121`, so DO NOT remove `lines` from that dependency array.)
   - `EmployeeTerminal.tsx:44, 95, 100-111`: uncancelled `sendBatchWithRetry` `setTimeout` and unguarded `setTabs`/`setError` after unmount.
2. **A11y `inert` & Collapsed Tree (`R5-UI-05`)**:
   - `LibrarySidebar.tsx:174-179`: `<aside aria-hidden={collapsed || undefined}>` lacks `inert={collapsed}`, leaving controls keyboard-focusable during/after collapse.
   - `FileWorkspace.tsx:223, 229` & `workbench.css:264, 277`: collapsed `.file-list` (`data-tree-collapsed="true"`) lacks `inert`/`aria-hidden`, and `.file-row:is(:hover,:focus-within) .file-row-actions` resurrects clickable ghost buttons if a row held focus.
3. **ARIA & Modal Hygiene (`R5-UI-06`)**:
   - `BoardHeaderSubbars.tsx:81-145`: nested `<button>` turn-steppers inside `<div role="button">` + unguarded `onKeyDown` toggling `onSharedPromptExpandedChange` on inner Enter/Space.
   - `ShortcutCheatsheetModal.tsx:55, 65, 91-92, 334`: runs both `useDialogFocus` and manual `previousFocusRef` restore, and uses `<kbd key={key}>` causing duplicate-key warnings.
4. **Performance (`R5-UI-07`)**:
   - `ChannelPostFeed.tsx:123-219`: unvirtualized masonry grid + per-card `ResizeObserver` (unlike `BotChannelBoardGrid.tsx`).
   - `BoardCanvasGrid.tsx:278-294`: re-runs full `document.createTreeWalker` across all turns on every streaming chunk while `turnSearch` is active.

---

## 2. Exact Required Changes
1. **`useBoardComposerController.ts`**:
   - Read `sessionStorage.getItem('aexus-bot-client')` and `localStorage.getItem` safely (`try/catch`), and track `activeBoardIdRef` so `quickLaunchSend` `.catch()` only restores state when `activeBoardIdRef.current === originBoardId`.
2. **`LibraryFileInspector.tsx`, `LibraryFilePreviewBody.tsx`, `FileWorkspace.tsx`, `workbench.css`**:
   - Surface auto-save / navigation save failures via error state / toast / aborting destructive tab close cleanly rather than swallowing `catch {}`.
   - Use `readOnly={readOnly || saving}` (instead of `disabled={... || saving}`) on the textareas so `Cmd+S` preserves focus/selection; keep `revealAvailable = true` default on `FileWorkspace.tsx`.
   - **MUST preserve** the literal `[lines, syncGutterWindow, markdownMode, isMarkdown, loading]` dependency array in `LibraryFilePreviewBody.tsx:100` (required by `test/seat-r4-09-drafts-gutter-grid-test.mjs:48-52`) and keep `LibraryFilePreviewBody.tsx` `<= 320` LOC (currently `314/320` per `seat-r3-13` & `seat-r4-09`).
   - Add `inert={collapsed || undefined}` on `LibrarySidebar.tsx` `<aside>` and `inert={explorerTreeCollapsed || undefined}` + `aria-hidden={explorerTreeCollapsed || undefined}` on `.file-list`, and guard `workbench.css:277` with `[data-tree-collapsed='false']` / `:not([data-tree-collapsed='true'] .file-row-actions)` so collapsed rows never show ghost actions.
3. **`EmployeeTerminal.tsx`**:
   - Track & `clearTimeout` retry timers and guard async state updates with a `disposed` / mounted ref.
4. **`BoardHeaderSubbars.tsx` & `ShortcutCheatsheetModal.tsx`**:
   - Refactor `BoardHeaderSubbars` so the expand/collapse trigger is a dedicated `<button>` (or sibling header button) rather than wrapping nested `<button>` controls inside `role="button"`, and check `e.target === e.currentTarget`.
   - Remove redundant manual `previousFocusRef` restoration in `ShortcutCheatsheetModal.tsx` (rely cleanly on `useDialogFocus`), and key `<kbd key={`${key}-${idx}`}>`.
5. **`ChannelPostFeed.tsx` & `BoardCanvasGrid.tsx`**:
   - Virtualize `ChannelPostFeed` above `48` posts using `@tanstack/react-virtual` (matching `BotChannelBoardGrid.tsx` pattern while preserving `.channel-post-grid` / `.channel-post-content` selectors).
   - Scope/debounce or cache `BoardCanvasGrid.tsx` `TreeWalker` highlight scans so streaming chunks do not repeatedly walk unchanged turn nodes.

---

## 3. Verification
1. Create `test/seat-r5-13-frontend-lifecycle-a11y-perf-test.mjs` verifying (`AEXUS_BOT_HIDDEN=1` / `--web`):
   - Switching boards mid-`quickLaunchSend` failure does NOT overwrite the newly selected board's draft.
   - `Cmd+S` save keeps editor focus (`document.activeElement === textarea`) in `LibraryFilePreviewBody` and `FileWorkspace`.
   - Collapsed `LibrarySidebar` and collapsed `FileWorkspace` file tree have `inert` + `aria-hidden` and cannot receive Tab focus or resurrect `:focus-within` row actions.
   - `BoardHeaderSubbars` has zero nested `<button>` inside `role="button"` and Enter/Space on stepper buttons does not toggle header expansion.
   - `ChannelPostFeed` virtualizes >48 posts cleanly.
2. Run:
   ```sh
   npm run typecheck
   npm run build
   npm run build:web
   node test/seat-27-chats-board-ui-test.mjs --web
   node test/seat-r3-13-library-split-test.mjs
   node test/seat-r4-09-drafts-gutter-grid-test.mjs
   node test/seat-r5-13-frontend-lifecycle-a11y-perf-test.mjs
   ```
