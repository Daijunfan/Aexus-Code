# Seat 28 — Renderer WebAI Subpage, Transcript & Markdown

## 1. Seat Identity & Wave
- **Seat**: `28` (`SEAT-28`)
- **Title**: Renderer WebAI Subpage, Transcript & Markdown
- **Execution Wave**: **Wave 3b** (depends on **Wave 3a** Seat 24 `api.ts` & `appStore.ts`; consumes Seat 27 `SidebarBase.tsx` / `sidebar-model.ts` and Seat 21 `shared/chats.ts`)
- **Dependencies**:
  - **Seat 24** (`src/renderer/src/api.ts` `api.call('external.open', ...)`, `src/renderer/src/state/appStore.ts`)
  - **Seat 27** (`src/renderer/src/components/chats/SidebarBase.tsx`, `sidebar-model.ts` — consumed by `WebAiSidebar.tsx`)
  - **Seat 21** (`src/shared/chats.ts`, `src/shared/chats-capabilities.ts`)

---

## 2. Assigned Audit Findings

| Canonical ID | Summary | Exact File Paths, Symbols & Line Ranges | Verified Root Cause |
|---|---|---|---|
| `R2-WEB-01` (Low) | `WebAiMarkdown.tsx` dead `aexus://` regex, `target="_blank"` link handling, and stream-completion full re-parse | `src/renderer/src/components/chats/WebAiMarkdown.tsx` (`renderInline`:532–621, regex:540, `isInApp`:573, `<a target="_blank">`:575–584, 601–610; `useLayoutEffect`:905–913) | 1. Line `540` link regex `\[([^\]]+)\]\((<https?:\/\/[^<>\s]+>|https?:\/\/...)\)` only matches `https?://`, making `const isInApp = /^aexus:\/\//i.test(href)` at line `573` unreachable dead code.<br>2. External links render `<a href={...} target="_blank" rel="noopener noreferrer">` instead of intercepting clicks and calling `api.call('external.open', { url })` (unlike `RichMessageText.tsx:313`), which in Electron can trigger blocked window-open pops or fail web/desktop parity.<br>3. Line `906` unconditionally clears `committed.current = null` as soon as `streaming` flips from `true` to `false`, forcing one full re-parse of all accumulated Markdown blocks upon stream completion instead of retaining/promoting the finalized committed prefix/tree. |
| **Round 1 `SEAT-14` Carry-Over** (`CAT5-01` / `R2-BLT-01`) | Residual WebAI monoliths (`886–1,789 LOC`) & missing `test/seat-14-*.mjs` UI regression coverage for WebAI | - `src/renderer/src/components/chats/WebAiCapabilityDock.tsx` (**1,789 LOC**)<br>- `src/renderer/src/components/chats/WebAiTranscript.tsx` (**1,707 LOC**)<br>- `src/renderer/src/components/chats/webai/useWebAiSubpageController.tsx` (**1,006 LOC**; *reported as 1,012 in audit summary*)<br>- `src/renderer/src/components/chats/WebAiMarkdown.tsx` (**916 LOC**)<br>- `src/renderer/src/components/chats/webai/WebAiCreateImportModal.tsx` (**890 LOC**)<br>- `src/renderer/src/components/chats/webai/WebAiContextPanel.tsx` (**886 LOC**) | Round 1 decomposed `WebAiSubpage.tsx` (6,004 -> 656 LOC) and fixed `WebAiTranscript` $O(N^2)$ + `useWebAiSessions` `JSON.stringify`, **but** left six companion WebAI files at 886–1,789 LOC each and added zero Seat-14 regression tests. |

---

## 3. Disjoint File Ownership

### Writable Files (`Seat 28` Only — 27 Existing + New `webai/` Submodules & Tests)
- `src/renderer/src/components/chats/WebAiCapabilityDock.tsx`
- `src/renderer/src/components/chats/WebAiEmbeddedView.tsx`
- `src/renderer/src/components/chats/WebAiEmptyHero.tsx`
- `src/renderer/src/components/chats/WebAiGroups.tsx`
- `src/renderer/src/components/chats/WebAiMarkdown.tsx`
- `src/renderer/src/components/chats/WebAiOutbox.tsx`
- `src/renderer/src/components/chats/WebAiProviderAvatar.tsx`
- `src/renderer/src/components/chats/WebAiRoundAttachment.tsx`
- `src/renderer/src/components/chats/WebAiSidebar.tsx`
- `src/renderer/src/components/chats/WebAiSubpage.tsx`
- `src/renderer/src/components/chats/WebAiTranscript.tsx`
- `src/renderer/src/components/chats/useWebAiSessions.ts`
- `src/renderer/src/components/chats/webAiLiveReplies.ts`
- `src/renderer/src/components/chats/webai/WebAiAttachmentShelf.tsx`
- `src/renderer/src/components/chats/webai/WebAiComposerBar.tsx`
- `src/renderer/src/components/chats/webai/WebAiContextPanel.tsx`
- `src/renderer/src/components/chats/webai/WebAiCreateImportModal.tsx`
- `src/renderer/src/components/chats/webai/WebAiModelControls.tsx`
- `src/renderer/src/components/chats/webai/WebAiToolbar.tsx`
- `src/renderer/src/components/chats/webai/useWebAiCharacterActions.ts`
- `src/renderer/src/components/chats/webai/useWebAiDispatch.ts`
- `src/renderer/src/components/chats/webai/useWebAiDrafts.ts`
- `src/renderer/src/components/chats/webai/useWebAiRemoteImport.ts`
- `src/renderer/src/components/chats/webai/useWebAiSlashPalette.ts`
- `src/renderer/src/components/chats/webai/useWebAiSubpageController.tsx`
- `src/renderer/src/components/chats/webai/webaiUtils.ts`
- `src/renderer/src/styles/chats-web.css`
- `(new)` Decomposed submodules under `src/renderer/src/components/chats/webai/`:
  - `src/renderer/src/components/chats/webai/WebAiCapabilitySelectors.tsx`, `WebAiCapabilityToolsMenu.tsx` (split from `WebAiCapabilityDock.tsx`)
  - `src/renderer/src/components/chats/webai/WebAiTranscriptRound.tsx`, `WebAiTranscriptAttachments.tsx` (split from `WebAiTranscript.tsx`)
  - `src/renderer/src/components/chats/webai/WebAiMarkdownInline.tsx`, `WebAiMarkdownCodeBlock.tsx` (split from `WebAiMarkdown.tsx`)
  - `src/renderer/src/components/chats/webai/useWebAiSubpageLifecycle.ts` (split from `useWebAiSubpageController.tsx`)
  - `src/renderer/src/components/chats/webai/WebAiImportTab.tsx` (split from `WebAiCreateImportModal.tsx`)
  - `src/renderer/src/components/chats/webai/WebAiContextAttachments.tsx` (split from `WebAiContextPanel.tsx`)
- `(new)` Regression tests: `test/seat-28-webai-markdown-ui-test.mjs`

### Explicitly Forbidden Neighbor Files (DO NOT MODIFY)
- `src/renderer/src/components/chats/{Board*,Sidebar*,Chats*,useChatsBoard*}.*`, `src/renderer/src/components/chats/{board,board-state}/**/*`, `src/renderer/src/styles/{board-engine,chats-board*,chats-skills,chats-subpages,chats-ux-modes,chats-workflows}.css` (Seat 27)
- `src/renderer/src/App.tsx`, `src/renderer/src/state/*.ts`, `src/renderer/src/api.ts`, `src/renderer/src/chat/*` (Seats 24 & 25)
- Existing read-only tests: `test/chats-web-redesign-ui-test.mjs`, `test/chats-relay-ui-test.mjs`, `test/chats-experience-ui-test.mjs`, `test/chats-ux-fixes-ui-test.mjs`, `test/chats-multi-import-ui-test.mjs`.

---

## 4. Cross-Seat Interface Contracts

1. **Preserve `WebAiSubpage` & `WebAiMarkdown` Contracts (`Seat 27 / Seat 28`)**:
   - `WebAiSubpage` props consumed by `ChatsView.tsx` (Seat 27) and `WebAiMarkdown` props consumed across WebAI rounds remain unchanged.
2. **External Link & `aexus://` Contract (`Seat 24 api.ts -> Seat 28 WebAiMarkdown.tsx`)**:
   - Clicking an `https?://` link in `WebAiMarkdown` calls `e.preventDefault(); void api.call('external.open', { url })` (matching `RichMessageText.tsx`), rather than relying on `target="_blank"`.
   - Clicking an `aexus://` in-app link routes safely via in-app navigation (`onInAppLink` / `api.call('view.open', ...)` or safe anchor handling without spawning an external browser tab).
3. **Preserve Round 1 `CAT4-10` Algorithmic Wins**:
   - Keep `WebAiTranscript.tsx`'s $O(N)$ reverse pass (`lastIndexByPrompt`) and `useWebAiSessions.ts`'s shallow field-level comparators (zero `JSON.stringify` per stream delta) completely intact during decomposition!

---

## 5. Detailed Upgrade & Refactoring Design

### 5.1 `WebAiMarkdown.tsx` Fixes (`R2-WEB-01`)
1. **Enable `aexus://` Link Matching (`540`, `572–585`)**:
   - Update the Markdown link regex in `renderInline` (`540`) from `https?:\/\/` to `(?:https?|aexus):\/\/` for `[label](url)` (while keeping bare auto-links matched only on `https?://`, and rejecting `javascript:`/`data:`/`file:`).
   - When `isInApp` (`/^aexus:\/\//i.test(href)`) is true, handle click cleanly via in-app router/callback (or omit `target="_blank"`), and when `isInApp` is false (`https?://`), render with `onClick={(e) => { e.preventDefault(); void api.call('external.open', { url: href }) }}` (matching `RichMessageText.tsx:313` for both `[label](url)` and bare URLs at `601–610`).
2. **Retain Finalized Parse Cache on Stream Completion (`905–913`)**:
   - Instead of `if (!streaming) committed.current = null` (which forces a full re-parse of the entire document on `streaming: true -> false`), promote/retain `committed.current` cleanly when `source` completes:
     - When `streaming` turns `false`, keep the committed prefix blocks intact and finalize only the remaining tail (`source.slice(offset)`), caching the finalized `{ source, blocks, onImageClick, highlightKey }` in `committed.current` (or a small bounded `WeakMap`/LRU cache keyed by `(source, highlightKey)`) so transitioning `streaming: true -> false` with identical text performs **O(1)** / zero duplicate block parsing!

### 5.2 Monolith Decomposition (`R2-BLT-01` — Target `<= 650–700 LOC` per File)
1. **`WebAiCapabilityDock.tsx` (1,789 LOC -> `<= 600 LOC`)**:
   - Extract `webai/WebAiCapabilitySelectors.tsx` (provider/model/effort/mode dropdowns) and `webai/WebAiCapabilityToolsMenu.tsx` (tools/connectors/skills toggles and badges).
2. **`WebAiTranscript.tsx` (1,707 LOC -> `<= 650 LOC`)**:
   - Extract `webai/WebAiTranscriptRound.tsx` (single round bubble, research plan/confirm banner, interactive actions, regenerate/edit/copy controls) and `webai/WebAiTranscriptAttachments.tsx` (inline documents, reply cards, image gallery triggers), keeping the $O(N)$ `lastIndexByPrompt` pass in `WebAiTranscript.tsx`.
3. **`useWebAiSubpageController.tsx` (1,006 LOC -> `<= 550 LOC`)**:
   - Extract `webai/useWebAiSubpageLifecycle.ts` (session switching, active character selection, outbox sync, keyboard shortcuts).
4. **`WebAiMarkdown.tsx` (916 LOC -> `<= 500 LOC`)**:
   - Extract `webai/WebAiMarkdownCodeBlock.tsx` (syntax highlighting & copy button) and `webai/WebAiMarkdownInline.tsx` (`renderInline`, highlight splitting, image/link components).
5. **`WebAiCreateImportModal.tsx` (890 LOC -> `<= 550 LOC`) & `WebAiContextPanel.tsx` (886 LOC -> `<= 550 LOC`)**:
   - Extract `webai/WebAiImportTab.tsx` (URL/provider import form & validation) and `webai/WebAiContextAttachments.tsx` (context files/history selector).

---

## 6. Verification Plan

### Existing Read-Only Verification Commands
```sh
npm run typecheck
npm run build
npm run build:web
node test/architecture-boundaries-test.mjs
node test/chats-web-redesign-ui-test.mjs
node test/chats-relay-ui-test.mjs
node test/chats-experience-ui-test.mjs
node test/chats-ux-fixes-ui-test.mjs
node test/chats-multi-import-ui-test.mjs
```

### Required UI Background Verification (per `AGENTS.md`)
- **Desktop Hidden Window (`AEXUS_BOT_HIDDEN=1`, NEVER `AEXUS_BOT_HEADLESS=1` when `BrowserWindow` is needed)**: launch Electron with `AEXUS_BOT_HIDDEN=1` and assert `BrowserWindow.getAllWindows().every((w) => !w.visible && !w.focused)`.
- **Headless Web Browser (`--web`)**: verify in headless Chromium against `web/server.ts` with isolated temp `AEXUS_BOT_HOME`.

### New Regression Tests (`test/seat-28-*.mjs`)
Create `test/seat-28-webai-markdown-ui-test.mjs` (both desktop hidden-window `AEXUS_BOT_HIDDEN=1` and `--web` headless Chromium):
1. **`R2-WEB-01` (`WebAiMarkdown` Links & Stream Cache)**:
   - Render `[Open View](aexus://messages)` and `[Docs](https://example.com)` + bare `https://example.org` inside a WebAI round: verify `aexus://` renders `.aexus-inline-link.is-inapp` (`data-link-kind="inapp"`), and clicking external links invokes `api.call('external.open', { url })` rather than opening a blank popup tab.
   - Stream a long multi-block markdown message and flip `streaming: true -> false`: assert committed blocks are reused (parse spy / render duration O(tail), not full re-parse).
2. **`CAT4-10` Preservation**:
   - Benchmark 1,000 WebAI rounds in `WebAiTranscript` confirming linear $O(N)$ render time and verify `useWebAiSessions` triggers zero `JSON.stringify` overhead on text chunks.
3. **`R2-BLT-01` Line Bounds**:
   - Assert `WebAiCapabilityDock.tsx`, `WebAiTranscript.tsx`, `useWebAiSubpageController.tsx`, `WebAiMarkdown.tsx`, `WebAiCreateImportModal.tsx`, and `WebAiContextPanel.tsx` are each `<= 750 LOC`.
