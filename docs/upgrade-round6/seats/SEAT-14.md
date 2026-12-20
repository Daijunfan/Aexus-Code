# Seat 14 — Nested Interactive A11y, QuickLook Media Auth & `100dvh`/`--web-vh` Parity

- **Findings**: `R6-UI-02` (`LibraryQuickLookSidebar`), `R6-UI-03` (Library/Board A11y), `R6-UI-05` (`100dvh`)
- **Exact Writable Files**:
  - `src/renderer/src/library/LibraryQuickLookSidebar.tsx`
  - `src/renderer/src/library/LibraryShelfItems.tsx`
  - `src/renderer/src/library/LibrarySubfolderItems.tsx`
  - `src/renderer/src/components/chats/board/BoardTurnList.tsx`
  - `src/renderer/src/components/chats/board/BoardDirectorySidebar.tsx`
  - `src/renderer/src/styles/workbench.css`
  - `src/renderer/src/styles/panels.css`
  - `src/renderer/src/styles/message-management.css`
  - `src/renderer/src/styles/group-chat.css`
  - `src/renderer/src/styles/chats-web.css`
  - `src/renderer/src/styles/chats-board.css`
  - `test/seat-r6-14-a11y-quicklook-dvh-test.mjs` *(new)*
- **Read-Only**: `src/renderer/src/i18n/zh-CN.ts` (DO NOT introduce any new `uiText('...')` keys!), `src/renderer/src/web/transport.ts` (use already-frozen `buildWebDownloadUrl` & `fetchWebAuthorized`), `src/renderer/src/library/LibraryShelfActions.tsx`, `src/renderer/src/components/bots/ChatSkillBadges.tsx`, `src/renderer/src/library/LibraryFilePreviewMarkdown.tsx`, `src/renderer/src/library/LibraryFilePreviewBody.tsx`.

---

## 1. Root Cause & Required Changes

### 1.1 `R6-UI-02` — QuickLook Media Auth & `62vh` Fix (`src/renderer/src/library/LibraryQuickLookSidebar.tsx`)
1. Replace direct `sessionStorage.getItem('aexus-bot-client')` in `resolveQuickLookMediaUrl` (`:86-103, 178, 518-523`) with the already-frozen `buildWebDownloadUrl(...)` from `../web/transport` (do NOT freeze stale `?client=` tokens inside `quickLookPreviewCache` across WS `4000` rotation — derive the download URL cleanly at render or invalidate on client change).
2. Add `onError` auth probe (`void fetchWebAuthorized('/api/bootstrap').catch(() => {})` in `--web` mode) on `<audio>` and `<video>` elements (`:518-523`) so expired sessions drop cleanly to re-auth.
3. Replace `maxHeight: '62vh'` (`:527`) with `maxHeight: 'min(62dvh, calc(var(--web-vh, 100dvh) * 0.62))'`.
4. **LOC Constraint**: `LibraryQuickLookSidebar.tsx` MUST remain `<= 750` LOC (`seat-26`, `seat-r5-12`).

### 1.2 `R6-UI-03` — Flatten Nested Interactive Elements (`[role="button"] button`, `[role="option"] button`) & Keyboard Rows
1. `src/renderer/src/library/LibraryShelfItems.tsx:61-132` (`RootFolderCardItem`) & `src/renderer/src/library/LibrarySubfolderItems.tsx:97-161` (`SubfolderEntryCardItem`):
   - Remove `role="button"` and `tabIndex={0}` from the outer `.library-folder-card` / `.library-file-card` `<div>` (which wraps `<ShelfCardActions>` / `<EntryActions>` `<button>`s).
   - Render a non-nested sibling primary `<button type="button">` trigger inside the card (e.g., an overlay/primary open button behind `z-index: 0`, while `<ShelfCardActions>` / `<EntryActions>` sit as siblings at `z-index: 2` — NOT inside the `<button>`), keep `.library-folder-card` / `.library-file-card`, `data-nav-card`, `data-folder-kind`, `data-entry-name`, and direct child visual layout intact (`onClick` on outer `<div>` checks `!(e.target as Element)?.closest('button, a')` so Playwright `.library-folder-card` clicks and CSS `>` selectors keep working 100%!).
   - **LOC Constraint**: `LibraryShelfItems.tsx` MUST remain `<= 600` LOC (`seat-r3-13`).
2. `src/renderer/src/components/chats/board/BoardTurnList.tsx:308-358`:
   - Remove `role="button"` and `tabIndex={0}` from `.chats-board-turn-prompt` `<div>` whenever `<ChatSkillBadges>` (which renders `<button>`s) or other interactive controls are inside it; provide a sibling `<button type="button">` toggle/expand control (and guard `div` `onClick` with `!(e.target as Element)?.closest('button, a')`) so zero `<button>`s live inside `[role="button"]` or `<button>`.
3. `src/renderer/src/components/chats/board/BoardDirectorySidebar.tsx:332-420, 554-609`:
   - Flatten nested `<button className="chats-board-row-btn">` out of `[role="option"]` (`:332-420`) into sibling row item + primary selection `<button>` + sibling action `<button>`s, and give `.chats-board-roster-row` (`:554-609`) a sibling primary `<button>` / keyboard-operable controls instead of a clickable `<div>` wrapping the mute `<button>`.

### 1.3 `R6-UI-05` — Migrate Remaining Raw `100vh` CSS Rules to `var(--web-vh, 100dvh)`
Replace raw `100vh` (`max-height` / `height`) with `var(--web-vh, 100dvh)` (or `calc(var(--web-vh, 100dvh) - ...)` where applicable) in:
- `src/renderer/src/styles/workbench.css:3`
- `src/renderer/src/styles/panels.css:79`
- `src/renderer/src/styles/message-management.css:4, 32, 96`
- `src/renderer/src/styles/group-chat.css:68, 98`
- `src/renderer/src/styles/chats-web.css:1694, 6785`
- `src/renderer/src/styles/chats-board.css:1416, 1967, 3411`

---

## 2. Verification

Create `test/seat-r6-14-a11y-quicklook-dvh-test.mjs` (`--web` headless Chromium):
1. Verify `LibraryQuickLookSidebar`, `LibraryShelfItems`, `LibrarySubfolderItems`, `BoardTurnList`, and `BoardDirectorySidebar` render **zero** `[role="button"] button`, `[role="option"] button`, or `button button` nested interactive elements while preserving `.library-folder-card` click-to-open and keyboard activation.
2. Verify QuickLook `<video>`/`<audio>` use `buildWebDownloadUrl` and trigger `fetchWebAuthorized('/api/bootstrap')` on HTTP `401` media error, and CSS rules use `var(--web-vh, 100dvh)` rather than raw `100vh` / `62vh`.

Run:
```sh
npm run typecheck
npm run build
npm run build:web
node test/seat-26-library-virtualization-test.mjs --web
node test/seat-27-chats-board-ui-test.mjs --web
node test/seat-r3-13-library-split-test.mjs
node test/seat-r5-12-web-transport-pdf-parity-test.mjs --web
node test/seat-r6-14-a11y-quicklook-dvh-test.mjs --web
```
