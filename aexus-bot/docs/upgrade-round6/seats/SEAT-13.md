# Seat 13 — External Link `--web` Parity Sweep (`api.openExternal`)

- **Findings**: `R6-UI-01` (**HIGH** — remaining 9 renderer components)
- **Exact Writable Files**:
  - `src/renderer/src/chat/RichMessageText.tsx`
  - `src/renderer/src/chat/MessageVisualCard.tsx`
  - `src/renderer/src/components/ChannelNewsCard.tsx`
  - `src/renderer/src/components/ChannelPostDetail.tsx`
  - `src/renderer/src/components/ChannelPostActions.tsx`
  - `src/renderer/src/components/ChannelSourcesDialog.tsx`
  - `src/renderer/src/components/MessageLibrary.tsx`
  - `src/renderer/src/components/HubQuickPeekBody.tsx`
  - `src/renderer/src/components/AgentApproval.tsx`
  - `test/seat-r6-13-external-links-web-parity-test.mjs` *(new)*
- **Read-Only**: `src/renderer/src/i18n/zh-CN.ts` (DO NOT introduce any new `uiText('...')` keys!), `src/renderer/src/components/chats/webai/WebAiMarkdownInline.tsx` (Seat 12), and all other files.

---

## 1. Root Cause & Required Changes

### 1.1 `R6-UI-01` — Replace `api.call('external.open', ...)` with `api.openExternal(...)` Across All 9 Components
`api.call('external.open', { url })` runs `openExternalUrl` on the **Core host** rather than in the remote user's `--web` browser. Every renderer UI external link must use `api.openExternal(url)` (which opens `window.open(..., '_blank', 'noopener,noreferrer')` in `--web` and delegates to native `shell.openExternal` in Electron).

Update all 9 components:
1. `src/renderer/src/chat/RichMessageText.tsx:310-314` (`MessageAnchor`): validate safe scheme (`http:`, `https:`, `mailto:`), remove `target="_blank"`, and call `api.openExternal(url)` on `onClick` and middle-click `onAuxClick` (`e.button === 1`).
2. `src/renderer/src/chat/MessageVisualCard.tsx:90-92` (`jump.kind === 'external-notion'`): call `api.openExternal(jump.url)`.
3. `src/renderer/src/components/ChannelNewsCard.tsx:325-333` (`openOriginalPost`): call `api.openExternal(post.url)` (checking scheme safely).
4. `src/renderer/src/components/ChannelPostDetail.tsx:345-348` (`handleHeaderOpenExternal`): call `api.openExternal(post.url)`.
5. `src/renderer/src/components/ChannelPostActions.tsx:427`: call `api.openExternal(...)`.
6. `src/renderer/src/components/ChannelSourcesDialog.tsx:77` (`ChannelSourceEditor` `source.authorUrl`): call `api.openExternal(...)` instead of `api.call('external.open', ...)`.
7. `src/renderer/src/components/MessageLibrary.tsx:149`: call `api.openExternal(...)`.
8. `src/renderer/src/components/HubQuickPeekBody.tsx:44, 232`: call `api.openExternal(...)` (both `onClick` and `onAuxClick` if anchor, no `target="_blank"`).
9. `src/renderer/src/components/AgentApproval.tsx:150-154` (`approval.url`): call `api.openExternal(...)`.

---

## 2. Verification

Create `test/seat-r6-13-external-links-web-parity-test.mjs` (`--web` headless Chromium):
1. Static AST/regex check confirming zero remaining `api.call('external.open'` or `target="_blank"` calls across `src/renderer/src/**`.
2. Headless `--web` Playwright verification clicking external links in `RichMessageText`, `ChannelNewsCard`, `ChannelPostDetail`, `MessageVisualCard`, `AgentApproval`, etc. and asserting `window.open(..., '_blank', 'noopener,noreferrer')` is invoked in the browser while zero `external.open` RPCs are sent to Core.

Run:
```sh
npm run typecheck
npm run build
npm run build:web
node test/seat-r4-07-external-links-parity-test.mjs
node test/seat-r6-13-external-links-web-parity-test.mjs --web
```
