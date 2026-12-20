# Seat 09 — Chats Board Draft Flush, Library Gutter Sync & `BotChannelBoardGrid` Virtualizer (`R4-UI-04`, `R4-UI-05`, `R4-UI-07`)

- **Findings Owned**: `R4-UI-04` (**MEDIUM**), `R4-UI-05` (**LOW-MED**), `R4-UI-07` (partial: `BotChannelBoardGrid.tsx`)
- **Execution Mode**: Immediate 1-shot parallel execution.
- **Disjoint File Ownership**:
  - `src/renderer/src/components/chats/board/useBoardComposerController.ts`
  - `src/renderer/src/library/LibraryFilePreviewBody.tsx`
  - `src/renderer/src/components/bots/BotChannelBoardGrid.tsx`
  - `test/seat-r4-09-drafts-gutter-grid-test.mjs` *(new)*
- **Read-Only Reference**: `docs/upgrade-round4/INTERFACE_CONTRACTS.md §6`

---

## 1. Root Cause & Verified Locations
1. `R4-UI-04` (`src/renderer/src/components/chats/board/useBoardComposerController.ts:114-135`):
   - `setPrompt` writes to `localStorage` inside a 180ms `setTimeout` (`draftSaveTimerRef`), while unmount cleanup (`:131-135`) clears `draftSaveTimerRef.current` without flushing the pending draft and attaches no `pagehide`/`beforeunload` listener. Switching views or closing within 180ms loses typed/pasted drafts.
2. `R4-UI-05` (`src/renderer/src/library/LibraryFilePreviewBody.tsx:86-100`):
   - `useEffect` attaches `ResizeObserver` to `textareaRef.current`, which is `null` in Markdown `'preview'` mode; its dependency array `[lines, syncGutterWindow]` omits `markdownMode`, `isMarkdown`, and `loading`, leaving gutter line windowing stale after toggling Preview -> Source.
3. `R4-UI-07` (`src/renderer/src/components/bots/BotChannelBoardGrid.tsx:217-250, 346-356`):
   - `useVirtualizer` uses fixed `estimateSize: () => 280` with no `measureElement` on `gridAutoRows: 'auto'` variable-height cards, causing scroll drift on >48-post boards.

---

## 2. Exact Required Changes
1. **`src/renderer/src/components/chats/board/useBoardComposerController.ts:114-135`**:
   - Maintain `pendingDraftRef = useRef<{ key: string; value: string } | null>(null)` and a synchronous `flushPendingDraft()` helper (`if (!pendingDraftRef.current) return; ... localStorage.setItem / removeItem`).
   - Invoke `flushPendingDraft()` when `draftKey` changes, on `useEffect` unmount cleanup, and via `window` `pagehide` & `beforeunload` listeners (properly removed on cleanup).
2. **`src/renderer/src/library/LibraryFilePreviewBody.tsx:86-100`**:
   - Update the `ResizeObserver` `useEffect` dependency array from `[lines, syncGutterWindow]` to `[lines, syncGutterWindow, markdownMode, isMarkdown, loading]`.
3. **`src/renderer/src/components/bots/BotChannelBoardGrid.tsx:217-250, 327-361`**:
   - When `shouldVirtualize` is true, render each virtualized row (`virtualRows`) as a CSS grid row container (`gridColumn: '1 / -1'`, subgrid/columns layout matching `--board-columns` / `effectiveCols`) with `ref={rowVirtualizer.measureElement}` and `data-index={virtualRow.index}` (and fallback rendering of initial `capRows` before scroll measurements arrive) so `@tanstack/react-virtual` measures actual dynamic row heights instead of assuming fixed `280px`. Preserve `.channel-post-grid`, `data-virtualized="true"`, `role="list"`, and `.channel-post-content` selectors AND keep `BotChannelBoardGrid.tsx <= 370` LOC (enforced by `test/seat-r3-16-bots-home-split-test.mjs:36`, currently `363` LOC) so `seat-r3-16` and `seat-29` pass seamlessly!

---

## 3. Verification
1. Write `test/seat-r4-09-drafts-gutter-grid-test.mjs` proving:
   - Typing into `useBoardComposerController` and immediately unmounting (or firing `pagehide`) within `< 50ms` (< 180ms debounce) flushes the draft synchronously into `localStorage`.
   - Toggling `LibraryFilePreviewBody` from Markdown `preview` -> `source` on a `> 100`-line file immediately attaches `ResizeObserver` and syncs the gutter window on scroll.
   - `BotChannelBoardGrid` with `60` posts of varying heights (200px–600px) invokes `measureElement` and maintains accurate scroll spacers without row overlap.
2. Run:
   ```sh
   npm run typecheck
   npm run build:web
   node test/seat-r3-13-library-split-test.mjs
   node test/seat-r3-16-bots-home-split-test.mjs
   node test/seat-27-chats-board-ui-test.mjs --web
   node test/seat-r4-09-drafts-gutter-grid-test.mjs
   ```
