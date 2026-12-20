# Seat 12 — Web Transport Resilience, PDF Windowing & Library/Workbench Parity (`R5-UI-01`..`03`, `R5-UI-08`)

- **Findings Owned**: `R5-UI-01` (**HIGH**), `R5-UI-02` (**HIGH**), `R5-UI-03` (**HIGH**), `R5-UI-08` (**HIGH**)
- **Execution Mode**: Immediate 1-shot parallel execution.
- **Disjoint File Ownership**:
  - `src/renderer/src/web/transport.ts`
  - `src/renderer/src/library/LibraryDocumentViewer.tsx`
  - `src/renderer/src/library/LibraryQuickLookSidebar.tsx`
  - `src/renderer/src/library/LibraryFilePreviewMarkdown.tsx`
  - `src/renderer/src/components/EmployeeWorkbench.tsx`
  - `src/renderer/src/components/ConversationWorkspace.tsx`
  - `test/seat-r5-12-web-transport-pdf-parity-test.mjs` *(new)*
- **Read-Only Reference**: `docs/upgrade-round5/INTERFACE_CONTRACTS.md §1, §7`, `src/renderer/src/components/FileWorkspace.tsx:22`, `src/renderer/src/web/web.css:2`

---

## 1. Root Cause & Verified Locations
1. `src/renderer/src/library/LibraryQuickLookSidebar.tsx:224` & `src/renderer/src/library/LibraryFilePreviewMarkdown.tsx:77-88` (`R5-UI-01`):
   - `LibraryQuickLookSidebar.tsx:224` renders `<a href={match[3]} target="_blank" rel="noreferrer">` with no `onClick` -> `api.openExternal(...)` or safe URL scheme check.
   - `LibraryFilePreviewMarkdown.tsx:80` keeps `target="_blank"` alongside `onClick` `preventDefault()`, allowing middle-click or Cmd/Ctrl-click to bypass `api.openExternal(...)` in Electron.
2. `src/renderer/src/components/EmployeeWorkbench.tsx:62-82` & `src/renderer/src/components/ConversationWorkspace.tsx:25` (`R5-UI-02`):
   - Neither passes `revealAvailable={api.mode !== 'web'}` to `<FileWorkspace />` (`FileWorkspace.tsx:22` defaults `revealAvailable = true`), exposing Desktop `"Open in Finder"` controls in `--web` mode.
3. `src/renderer/src/web/transport.ts:148-163, 250-255, 289-300` & `src/renderer/src/library/LibraryDocumentViewer.tsx:55-62` (`R5-UI-03`):
   - `transport.ts:250-255`: WS close `4000` rotates `clientId` and immediately calls `connect()` with 0ms delay and no retry cap/backoff.
   - `transport.ts:154-162`: `probeAndConnect()` swallows bootstrap errors and still calls `connect()` blindly on transient 5xx/network errors without honoring retry backoff.
   - `transport.ts:289-300`: `logoutWeb()` awaits `flushPlugins()` and `POST /api/logout` *before* clearing `csrf`, `socket`, `retry`, and `authenticated: false`, trapping the user if the server is offline or `flushPlugins` throws.
   - `LibraryDocumentViewer.tsx:55-62`: calls raw `fetch(url.href)` for `/api/download` instead of a `transport.ts` helper, so HTTP `401` fails to reset `connection.authenticated = false`.
4. `src/renderer/src/library/LibraryDocumentViewer.tsx:102-121, 578-590` (`R5-UI-08`):
   - Instantiates one `IntersectionObserver` per PDF page (`PdfPageCanvas`), never evicts offscreen `<canvas>` buffers (`visible` only flips `false -> true`), never updates `currentPage` on scroll, and hardcodes `maxHeight: 'calc(100vh - 140px)'` instead of `var(--web-vh, 100dvh)`.

---

## 2. Exact Required Changes
1. **`src/renderer/src/library/LibraryQuickLookSidebar.tsx` & `LibraryFilePreviewMarkdown.tsx`**:
   - Preserve ALL exports/signatures of `LibraryFilePreviewMarkdown.tsx` (`LoadedFile`, `IMAGE_FILE_RE`, `MARKDOWN_FILE_RE`, `LARGE_TEXT_THRESHOLD`, `countTextLines`, `countTextWords`, `fileExtensionBadge`, `renderInspectorMarkdown`) and keep `LibraryFilePreviewMarkdown.tsx` `<= 200` LOC (currently `194/200` per `test/seat-r4-07-external-links-parity-test.mjs:47`).
   - Validate `http:`/`https:`/`mailto:` safely (blocking `javascript:`/`file:`/`data:`), route clicks through `api.openExternal(safeHref)`, and remove `target="_blank"` so middle-click/Cmd-click cannot bypass interception in Electron.
2. **`src/renderer/src/components/EmployeeWorkbench.tsx` & `ConversationWorkspace.tsx`**:
   - Pass `revealAvailable={api.mode !== 'web'}` to `<FileWorkspace />`.
3. **`src/renderer/src/web/transport.ts`**:
   - Add jittered backoff / loop guard on WS `4000` rotation.
   - In `probeAndConnect()`, call `connect()` ONLY when `/api/bootstrap` succeeds; on transient non-401 failure, call `scheduleReconnect()` instead of blind `connect()`.
   - In `logoutWeb()`, move `csrf`, `lastEventSeq`, `lastServerEpoch`, `reconnectAttempt`, `socket?.close()`, `clearTimeout(retry)`, and `update({ authenticated: false, connected: false })` into `finally` (with best-effort `try/catch` around `flushPlugins()` and `/api/logout`).
   - Export an authorized fetch/download helper (used by `LibraryDocumentViewer.tsx`) that transitions `authenticated: false` on HTTP `401`.
4. **`src/renderer/src/library/LibraryDocumentViewer.tsx`**:
   - Use the new `transport.ts` authorized fetch helper for `/api/download` in `--web` mode.
   - Replace per-page `IntersectionObserver` with a single shared observer across `PdfPageCanvas` nodes, evict offscreen canvases outside an active +/- page window (clearing `canvas.width = canvas.height = 0` when evicted), update `currentPage` as pages enter viewport, and use `calc(var(--web-vh, 100dvh) - 140px)`.

---

## 3. Verification
1. Create `test/seat-r5-12-web-transport-pdf-parity-test.mjs` verifying (`AEXUS_BOT_HIDDEN=1` / `--web`):
   - `LibraryQuickLookSidebar` & `LibraryFilePreviewMarkdown` links have no `target="_blank"` popup bypass and invoke `api.openExternal` for `https://` while blocking `javascript:`.
   - `EmployeeWorkbench` & `ConversationWorkspace` hide `"Open in Finder"` in `--web` mode.
   - `transport.ts` handles `4000` backoff, `probeAndConnect` failure -> `scheduleReconnect`, `logoutWeb` cleanup when `/api/logout` rejects, and `/api/download` `401` resetting `authenticated = false`.
   - `LibraryDocumentViewer` uses 1 shared `IntersectionObserver`, evicts far offscreen PDF canvases, and uses `--web-vh`.
2. Run:
   ```sh
   npm run typecheck
   npm run build
   npm run build:web
   node test/seat-24-appstore-and-transport-test.mjs --web
   node test/seat-26-library-virtualization-test.mjs --web
   node test/seat-r4-07-external-links-parity-test.mjs
   node test/seat-r5-12-web-transport-pdf-parity-test.mjs
   ```
