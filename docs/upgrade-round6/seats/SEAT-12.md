# Seat 12 — Web ClientId Rotation, `fetchWebAuthorized` & `Gate` Keyboard Parity

- **Findings**: `R6-UI-02` (Web/Chat scope), `R6-UI-01` (`WebAiMarkdownInline`), `R6-UI-03` (`Gate.tsx`)
- **Exact Writable Files**:
  - `src/renderer/src/web/transport.ts`
  - `src/renderer/src/web/files.ts`
  - `src/renderer/src/web/Gate.tsx`
  - `src/renderer/src/components/chats/webai/useWebAiSubpageController.tsx`
  - `src/renderer/src/components/chats/webai/WebAiMarkdownInline.tsx`
  - `src/renderer/src/components/chats/WebAiRoundAttachment.tsx`
  - `src/renderer/src/components/chats/imageBlobCache.ts`
  - `src/renderer/src/chat/mediaPresentation.ts`
  - `test/seat-r6-12-web-clientid-auth-parity-test.mjs` *(new)*
- **Read-Only**: `src/renderer/src/i18n/zh-CN.ts` (DO NOT introduce any new `uiText('...')` keys!), `src/renderer/src/library/LibraryQuickLookSidebar.tsx` (Seat 14), and all other files.

---

## 1. Root Cause & Required Changes

### 1.1 `R6-UI-02` — Centralize `clientId` Rotation & `fetchWebAuthorized` Across Web/Chat Helpers
1. `src/renderer/src/web/transport.ts`:
   - Export `getWebClientId(): string` (returning the live in-memory `clientId`, including after WS `4000` conflict rotation) and `onWebClientIdChange(fn: (clientId: string) => void): () => void` (invoked whenever WS `4000` rotates `clientId`). Keep `getWebTransportDebugState()`, `buildWebDownloadUrl()`, `fetchWebAuthorized()`, and `downloadWebAsset()` backwards-compatible.
2. Replace direct unguarded `sessionStorage.getItem('aexus-bot-client')` reads with `getWebClientId()` / `buildWebDownloadUrl()` (and reactive key updates on rotation) across:
   - `src/renderer/src/web/files.ts:33-35` (`downloadBrowserFile` — works even when `sessionStorage` is blocked and uses rotated `clientId`).
   - `src/renderer/src/components/chats/webai/useWebAiSubpageController.tsx:132-134` (`draftStorageKey` updates reactively on `onWebClientIdChange`, safe `sessionStorage`/`localStorage` guards).
   - `src/renderer/src/components/chats/WebAiRoundAttachment.tsx:87-88` (use `buildWebDownloadUrl` / `getWebClientId`).
   - `src/renderer/src/components/chats/imageBlobCache.ts:18, 38-41, 150, 180` (use `getWebClientId()` / `buildWebDownloadUrl()`, AND bound `decodedUrls` `Set` e.g. `MAX_DECODED_URLS = 512` evicting oldest non-blob URLs instead of unbounded growth).
   - `src/renderer/src/chat/mediaPresentation.ts:4` (use `getWebClientId()` / `buildWebDownloadUrl()`).
   - `src/renderer/src/components/chats/webai/WebAiMarkdownInline.tsx:43, 123, 225-228` (route `/api/chats-attachments/...` copy/download `fetch()` calls through `fetchWebAuthorized` so HTTP `401` resets `authenticated: false`, and use `buildWebDownloadUrl` / `getWebClientId`).

### 1.2 `R6-UI-01` (`WebAiMarkdownInline.tsx`) & `R6-UI-03` (`web/Gate.tsx`)
1. `src/renderer/src/components/chats/webai/WebAiMarkdownInline.tsx:488-491, 517-520`: Replace `api.call('external.open', { url })` with `api.openExternal(safeHref)` (plus `onAuxClick` middle-click handling without `target="_blank"`), matching `LibraryFilePreviewMarkdown.tsx`.
2. `src/renderer/src/web/Gate.tsx:76`: Replace `<span className="web-connection-pill" onClick={...}>` with an accessible `<button type="button">` (when disconnected/clickable) or `<span ...>` vs `<button type="button" className="web-connection-pill" ...>` preserving visual styling and `aria-label` so keyboard users can focus and trigger `reconnectWebNow`.

---

## 2. Verification

Create `test/seat-r6-12-web-clientid-auth-parity-test.mjs` (`--web` headless Chromium):
1. Verify `downloadBrowserFile` and `useWebAiSubpageController` track WS `4000` `clientId` rotation cleanly and survive disabled `sessionStorage`.
2. Verify `WebAiMarkdownInline` image copy/download triggers `fetchWebAuthorized` `401` -> `authenticated: false` re-auth gate and external link clicks route to `api.openExternal` (NOT `external.open`).
3. Verify `imageBlobCache` caps `decodedUrls` size, and disconnected `WebGate` reconnect pill is keyboard-focusable and activates `reconnectWebNow` on `Enter`/`Space`.

Run:
```sh
npm run typecheck
npm run build
npm run build:web
node test/seat-24-appstore-and-transport-test.mjs --web
node test/seat-28-webai-markdown-ui-test.mjs --web
node test/seat-r5-12-web-transport-pdf-parity-test.mjs --web
node test/seat-r6-12-web-clientid-auth-parity-test.mjs --web
```
