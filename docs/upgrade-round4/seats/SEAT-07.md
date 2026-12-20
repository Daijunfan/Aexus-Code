# Seat 07 — Desktop External Links & `--web` Command Palette Parity (`R4-UI-01`, `R4-UI-02`)

- **Findings Owned**: `R4-UI-01` (**MEDIUM**), `R4-UI-02` (**MEDIUM**)
- **Execution Mode**: Immediate 1-shot parallel execution.
- **Disjoint File Ownership**:
  - `src/renderer/src/components/chats/board/boardUtils.tsx`
  - `src/renderer/src/library/LibraryFilePreviewMarkdown.tsx`
  - `src/renderer/src/library/LibraryShelfEmptyState.tsx`
  - `src/renderer/src/components/GlobalCommandPalette.tsx`
  - `test/seat-r4-07-external-links-parity-test.mjs` *(new)*
- **Read-Only Reference**: `docs/upgrade-round4/INTERFACE_CONTRACTS.md §6`, `src/main/index.ts:187`, `src/renderer/src/api.ts`, `src/renderer/src/web/transport.ts:384-388`

---

## 1. Root Cause & Verified Locations
1. `R4-UI-01`:
   - `src/main/index.ts:187` (`win.webContents.setWindowOpenHandler`) returns `{ action: 'deny' }` in Electron Desktop mode (must stay `'deny'` for security).
   - `src/renderer/src/components/chats/board/boardUtils.tsx:120-126` (`openExternalUrl`): calls `window.open(url, '_blank', 'noopener,noreferrer')`, which fails silently in Desktop Electron.
   - `src/renderer/src/library/LibraryFilePreviewMarkdown.tsx:64`: renders `<a key={key++} href={match[3]} target="_blank" rel="noreferrer">` without intercepting `onClick` to call `api.openExternal(...)`.
   - `src/renderer/src/library/LibraryShelfEmptyState.tsx:477`: calls `window.open(clip.url, '_blank', 'noopener,noreferrer')`.
2. `R4-UI-02`:
   - `src/renderer/src/components/GlobalCommandPalette.tsx:184`: `clip:open:...` calls `api.call('external.open', { url: detectedUrl.url })`, which runs on the Core server rather than opening in the remote `--web` user's browser (`api.openExternal(...)` uses `window.open` on `--web` and `external.open` on Desktop).

---

## 2. Exact Required Changes
1. **`src/renderer/src/components/chats/board/boardUtils.tsx:120-126`**:
   - Validate scheme (`try { const parsed = new URL(url); if (!['http:', 'https:', 'mailto:'].includes(parsed.protocol)) return; } catch { return }`) and call `void api.openExternal(parsed.toString()).catch(() => {})` instead of `window.open(...)`.
2. **`src/renderer/src/library/LibraryFilePreviewMarkdown.tsx:62-68`**:
   - Validate scheme (`http:`, `https:`, `mailto:`); for safe external links, attach `onClick={(e) => { e.preventDefault(); void api.openExternal(safeHref).catch(() => {}); }}` on the `<a ...>` element (for unsafe schemes like `javascript:` or `data:`, render plain text `<span>` instead of `<a>`).
3. **`src/renderer/src/library/LibraryShelfEmptyState.tsx:473-479`**:
   - Validate `clip.url` (`http:`, `https:`) and call `void api.openExternal(safeUrl).catch(() => {})` instead of `window.open(...)`.
4. **`src/renderer/src/components/GlobalCommandPalette.tsx:182-186`**:
   - Replace `void api.call('external.open', { url: detectedUrl.url }).catch(() => {})` with `void api.openExternal(detectedUrl.url).catch(() => {})`.

---

## 3. Verification
1. Write `test/seat-r4-07-external-links-parity-test.mjs` verifying:
   - `openExternalUrl` (`boardUtils.tsx`) calls `api.openExternal` for `https://` and blocks `javascript:` / `file:`.
   - Clicking a markdown `[link](https://example.com)` in `LibraryFilePreviewMarkdown` and a saved clip "View Original" button in `LibraryShelfEmptyState` calls `api.openExternal` (not `window.open` popups) and rejects `javascript:` links.
   - `GlobalCommandPalette` `clip:open:` action invokes `api.openExternal` (not `api.call('external.open', ...)`).
2. Run:
   ```sh
   npm run typecheck
   npm run build
   npm run build:web
   node test/seat-26-library-virtualization-test.mjs --web
   node test/seat-27-chats-board-ui-test.mjs --web
   node test/seat-r3-17-palette-i18n-test.mjs
   node test/seat-r4-07-external-links-parity-test.mjs
   ```
