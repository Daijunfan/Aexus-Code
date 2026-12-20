# Seat 13 — Renderer Core Shell, State Stores, Messages, Group/Private & Chat Viewport

## 1. Seat Identity & Wave
- **Seat**: `13` (`SEAT-13`)
- **Title**: Renderer Core Shell, State Stores, Messages, Group/Private & Chat Viewport
- **Execution Wave**: **Wave 3** (consumes Wave 1/2 `store:changed` `{ revision, changes, resync? }` delta contract from Seats 01/03/06 and `retryableChatDelivery` fix from Seat 01; exposes selective `state/*` hooks and optimized `chat/*` components to Seat 14)
- **Dependencies**:
  - **Seat 01** (`src/shared/chat-groups.ts` `retryableChatDelivery`, `runtime.ts` `store:changed` deltas)
  - **Seat 03** (`src/main/index.ts`, `src/main/web/server.ts` delta event forwarding)
  - **Seat 06** (`src/shared/store-changes.ts` `StoreChanges`, `affectsMembers`, `affectsInbox`)
  - **Outbound to Seat 14**: Granular selector hooks in `src/renderer/src/state/*.ts` and shared `src/renderer/src/chat/*` viewport/text components.

---

## 2. Assigned Audit Findings

| Canonical ID | Summary | Exact File Paths, Symbols & Line Ranges | Verified Root Cause |
|---|---|---|---|
| `CAT1-01` | `MessageReceipt.tsx` retry affordance alignment with `deliveredAt`/`readAt` fix | `src/renderer/src/chat/MessageReceipt.tsx`:344 (`retryableChatDelivery(delivery)`) | `MessageReceipt.tsx:344` renders the per-recipient retry button solely when `retryableChatDelivery(delivery)` returns `true`. Once Seat 01 stops prematurely stamping `deliveredAt`/`readAt` before `driver.send()` succeeds, `MessageReceipt.tsx` must also handle `reassignedTo`/partial-failure states cleanly, show clear retry/error tooltips without stale cached delivery status, and invalidate/re-render when receipt updates arrive. |
| `CAT1-14` | `GroupConversationCore.tsx` early `loadedInitial.current = true` creates >100-msg gaps & stale `unreadAfter` | `src/renderer/src/components/GroupConversationCore.tsx` (scope switch:687–706, `refresh`:878–904) | When switching to an uncached group (or cache missing `anchorId`), `loadedInitial.current` is `false` (`691`). If the initial `refresh()` runs while a `chat:changed` event or `client:connected` arrives—or if `readGroupCache(scopeKey)` was seeded by a partial/stale cache—`loadedInitial.current = true` (`899`) latches prematurely on a single 100-message window (around `savedReading.messageId`), causing `nextBefore` and `unreadAfter` to freeze even when newer messages exist beyond the 100-msg window, creating permanent >100-msg gaps between `savedReading.messageId` and latest messages! Furthermore, on `scopeKey` change (`687–706`), synchronous `setState` calls run during render instead of `useLayoutEffect`/reducer, and `loadedInitial.current` latches before confirming latest tail coverage. |
| `CAT4-10` | Renderer root subscriptions, `store` prop drilling, `useCatalog`/`useMessenger` reloads, `QuoteSelection` `MutationObserver`, `getComputedStyle` thrashing, `RichMessageText` double Markdown parse, `localStorage` sync stringify | - `src/renderer/src/App.tsx`:1–1269 (line 87 `key={JSON.stringify(library)} store={store}` & root `store` subscription)<br>- `src/renderer/src/state/appStore.ts`:1–183 (delta-aware sync missing `StoreChanges` fast-path)<br>- `src/renderer/src/components/useCatalog.ts`:1–168 (full reloads on broad events, `JSON.stringify(args)` every render)<br>- `src/renderer/src/components/useMessenger.ts`:34, 65, 119 (`localStorage.setItem(..., JSON.stringify(...))` + full `refresh()` on `messenger:changed`)<br>- `src/renderer/src/chat/QuoteSelection.tsx`:75, 101, 328, 581–595 (`document.body` `subtree: true` `MutationObserver` + repeated `getComputedStyle`)<br>- `src/renderer/src/chat/useMessageChrome.ts`:41, 64, 67, 72, 110 (`getComputedStyle` thrashing)<br>- `src/renderer/src/chat/MessageViewport.tsx`:141, 218 (`getComputedStyle` in scroll/layout paths)<br>- `src/renderer/src/chat/useReplyRead.ts`:76, 88<br>- `src/renderer/src/chat/RichMessageText.tsx`:250–299 (`splitStreamingMarkdown` re-scan per streaming chunk & `streaming -> !streaming` full text re-parse) | 1. `App.tsx` holds full `store` state and passes `store={store}` down across views (and re-mounts `LazyMessageLibrary` via `key={JSON.stringify(library)}`), forcing top-down re-renders on every employee/preference tick.<br>2. `store:changed` handlers re-fetch full `Store` via IPC/HTTP instead of applying `{ revision, changes }` deltas selectively.<br>3. `useMessenger.ts` runs synchronous `JSON.stringify` into `localStorage` on directory/channel view updates (`34`, `65`) and reloads full `messenger.state` on every `messenger:changed` (`119`).<br>4. `QuoteSelection.tsx:589` attaches a `MutationObserver` with `{ childList: true, subtree: true }` on `document.body`, firing on every single streaming token DOM mutation anywhere in the app.<br>5. `useMessageChrome.ts`, `MessageViewport.tsx`, `QuoteSelection.tsx`, and `useReplyRead.ts` call `getComputedStyle()` interleaved with DOM writes/scroll reads (forced synchronous layout thrashing).<br>6. `RichMessageText.tsx` already caches frozen segments via `richMarkdownTreeCache` (`256–266`), but `splitStreamingMarkdown(text)` (`279`) re-scans the entire `text` on every streaming chunk and `streaming -> !streaming` transitions re-run `mathMarkdown()` + `Markdown()` over the full text (`276`, `288`). |

---

## 3. Disjoint File Ownership

### Writable Files (Seat 13 Only)
- `src/renderer/index.html`, `src/renderer/plugin-host.html`
- `src/renderer/src/assets/plugins.css`
- `src/renderer/src/{main.tsx,App.tsx,api.ts,env.d.ts,voice-assets.d.ts,desktopQuit.ts,file-actions.ts,file-transfers.ts,message-time.ts,snapshot.ts,readSnapshot.ts,plugins.ts,pluginHost.tsx,scrollbars.ts,uiInspector.ts}`
- `src/renderer/src/i18n/*`
- `src/renderer/src/state/*.ts`
- `src/renderer/src/navigation/*.ts`
- `src/renderer/src/web/*.{ts,tsx,css}`
- `src/renderer/src/utils/*.ts`
- `src/renderer/src/chat/*`
- `src/renderer/src/components/use*.ts`
- `src/renderer/src/components/Group*.tsx`, `src/renderer/src/components/Private*.tsx`, `src/renderer/src/components/Message*.tsx`
- `src/renderer/src/components/NewsView.tsx`, `src/renderer/src/components/Conversation*.tsx`, `src/renderer/src/components/Composer*.tsx`, `src/renderer/src/components/ChatQuestions.tsx`, `src/renderer/src/components/Agent*.tsx`
- `src/renderer/src/components/Employee{Workbench,Terminal,Profile,Initialization,DeleteDialog}.tsx`
- `src/renderer/src/components/FileWorkspace.tsx`, `src/renderer/src/components/SharedFileEditor.tsx`, `src/renderer/src/components/PinnedMessages.tsx`, `src/renderer/src/components/ForwardMessageDialog.tsx`
- **New regression tests**: `test/seat-13-*.mjs`

### Explicitly Forbidden Neighbor Files (DO NOT MODIFY)
- `src/shared/store-changes.ts`, `src/shared/chat-groups.ts` (Seats 06 / 01)
- `src/main/**/*` (Seats 01–12)
- `src/renderer/src/components/chats/*`, `src/renderer/src/components/bots/*`, `src/renderer/src/components/Bot*.tsx`, `src/renderer/src/components/Library*.tsx`, `src/renderer/src/library/*`, `src/renderer/src/components/Settings*.tsx`, `src/renderer/src/components/HomeView.tsx`, `src/renderer/src/components/Global*.tsx`, `src/renderer/src/components/Channel*.tsx`, `src/renderer/src/components/CloneEmployeeForm.tsx`, `src/renderer/src/components/Storage*.tsx`, `src/renderer/src/styles/*` (Seat 14)
- Existing test files (`test/group-chat-ui-test.mjs`, `test/slimming-events-ui-test.mjs`, `test/precise-quotes-web-test.mjs`, `test/rich-message-text-test.mjs`, `test/navigation-performance-test.mjs`) are **read-only**.

---

## 4. Cross-Seat Interface Contracts

1. **Consume `store:changed` Delta (`INTERFACE_CONTRACTS.md §4.3`, Seats 01/03/06 → Seat 13)**:
   - Listen to `store:changed` payloads `{ revision: number; changes?: StoreChanges; resync?: boolean }`.
   - In `src/renderer/src/state/appStore.ts`: apply targeted slice updates or targeted employee/session fetches when `changes` is present (`affectsMembers(payload)`, `affectsInbox(payload)`, `changes.employeeIds`), falling back to full `session.list` refresh ONLY when `payload?.resync === true || !payload?.changes`.
2. **Expose Granular Selectors to Seat 14 (`SEAT-14.md §4`)**:
   - Export stable `useSyncExternalStore` hooks from `src/renderer/src/state/appStore.ts` (`usePreferencesSlice`, `useEmployeesMap`, `useEmployeeById`, `useAvatarCatalog`, plus new `useEmployeeIds()` / `useSessionSlice(id)`) and `sessionStore.ts` / `draftStore.ts` so Seat 14 components stop receiving root `store` props.

---

## 5. Detailed Upgrade & Refactoring Design

### 5.1 `GroupConversationCore.tsx` Gap & `unreadAfter` Fix (`CAT1-14`) & `MessageReceipt.tsx` (`CAT1-01`)
1. `src/renderer/src/components/GroupConversationCore.tsx` (`687–706`, `878–904`):
   - Separate initial tail/anchor load from subsequent incremental refreshes:
     - Track `hasLatestTailRef` alongside `loadedInitial.current`: when initial load used `{ around: savedReading.messageId, limit: 100 }` (non-following position), ALSO check whether `page.hasMoreAfter` / latest tail was reached. If `around` returned a historical window with newer unread messages beyond the 100-item page, keep `nextAfter` cursor and fetch/bridge the newer slice (or fall back to latest page when jumping to bottom) rather than latching `loadedInitial.current = true` and discarding the gap!
     - Never treat a partial single-message `around` fetch or stale cache without tail continuity as `loadedInitial = true`.
     - Replace `loadedInitial.current = true` latching before state reconciliation so `unreadAfter` (`nextUnreadAfter`) is derived deterministically from server `reading.readSequence` / `group.readSequence` on the first complete page and updated cleanly on `chat:acknowledge` without regressing to stale values.
2. `src/renderer/src/chat/MessageReceipt.tsx` (`344`):
   - Ensure `retryableChatDelivery(delivery)` drives retry UI cleanly for pre-send `failed` deliveries (which no longer carry premature `deliveredAt`/`readAt`), and add clear visual distinction for `reassignedFrom`/`reassignedTo` and `steeredAt` statuses.

### 5.2 Root Subscription Removal & Delta State Store (`CAT4-10`)
1. `src/renderer/src/App.tsx` & `src/renderer/src/state/appStore.ts`:
   - Remove unnecessary `JSON.stringify` keys (such as `key={JSON.stringify(library)}` at `App.tsx:87`—pass stable primitives or memoized key) and stop triggering root `App` re-renders on unrelated employee/session status ticks: move `store` synchronization into `appStore.ts` + `sessionStore.ts` and let child panels read via `usePreferencesSlice()`, `useEmployeesMap()`, `useEmployeeById(id)`, `useAvatarCatalog()`.
   - On `store:changed`: inspect `{ revision, changes, resync }`; if `revision <= lastAppliedRevision` skip duplicate refresh; if `!resync && changes` only re-fetch affected employee cards (`changes.employeeIds`) or preferences instead of full `Store` reload.
2. `src/renderer/src/components/useCatalog.ts` & `useMessenger.ts`:
   - In `useCatalog.ts`: avoid `JSON.stringify(args)` on every render when `args` is empty (`Object.keys(args).length === 0 ? '' : ...` with canonical sorted keys), and add `matches` event filtering so unrelated catalog entries don't refresh.
   - In `useMessenger.ts`: debounce and defer `localStorage.setItem` via `requestIdleCallback` / `setTimeout(..., 250)` only when directory signature actually changed (comparing shallow revision/hash instead of serializing full arrays repeatedly), and perform incremental patches on `messenger:changed` when `payload` identifies a specific `conversationId`.

### 5.3 DOM Observer, `getComputedStyle` & `RichMessageText` Optimization (`CAT4-10`)
1. `src/renderer/src/chat/QuoteSelection.tsx` (`581–599`):
   - **Eliminate `document.body` `subtree: true` `MutationObserver`**: observe ONLY direct children of `document.body` (`childList: true, subtree: false`) or dedicated portal roots (`#modal-root` / `[role="dialog"]` / `[aria-modal]`) with `attributes: true, attributeFilter: ['hidden', 'inert', 'aria-modal', 'data-phase']`, completely eliminating per-token streaming mutation callbacks!
   - Cache container zoom/scale (`getComputedStyle(docEl).zoom`) per resize/zoom event rather than re-reading `getComputedStyle` on every selection update (`75`, `101`, `328`).
2. `src/renderer/src/chat/useMessageChrome.ts`, `MessageViewport.tsx`, `useReplyRead.ts`:
   - Batch all DOM reads (`getBoundingClientRect`, `scrollTop`, cached `zoom`/`--message-read-inset` read once on mount/resize/theme-change) BEFORE DOM style writes (`style.setProperty`), and replace `useMessageChrome.ts`'s uncached per-sibling `getComputedStyle(sibling)` inside `measure()` (`41`, `64`, `67`, `72`) with `ResizeObserver` + cached CSS values invalidated only on theme/zoom change.
3. `src/renderer/src/chat/RichMessageText.tsx` (`249–300`):
   - While frozen streaming segments already hit `richMarkdownTreeCache` (`256–266`), eliminate redundant per-chunk `splitStreamingMarkdown(text)` (`279`) full-string re-scans via an incremental prefix boundary cursor, and avoid re-parsing the entire message (`276`, `288`) on `streaming -> !streaming` completion by caching/reusing the finalized block trees when `text` is unchanged.

---

## 6. Verification Plan

### Existing Read-Only Verification Commands
```sh
npm run typecheck
npm run build
npm run build:web
node test/group-chat-ui-test.mjs
node test/slimming-events-ui-test.mjs
node test/precise-quotes-web-test.mjs
node test/rich-message-text-test.mjs
node test/navigation-performance-test.mjs
```

### Required UI Background Verification (per `AGENTS.md`)
- Desktop rendering checks MUST run in hidden windows (`AEXUS_BOT_HEADLESS=1` / hidden `BrowserWindow`, no visible window popups).
- Web rendering checks MUST run against `vite` / `web/server.ts` in a headless browser (`playwright` / Chromium headless).

### New Regression Tests (`test/seat-13-*.mjs`)
Create `test/seat-13-renderer-core-perf-test.mjs`:
1. `CAT1-14`: Hidden-window/Web test for `GroupConversationCore` switching to a group with >150 messages and an `around` saved reading anchor: verifies zero message gaps when scrolling/catching up to latest tail and accurate `unreadAfter` divider placement.
2. `CAT1-01`: `MessageReceipt` renders retry control for failed pre-send delivery (no premature `deliveredAt`/`readAt`) and updates cleanly upon retry receipt.
3. `CAT4-10`: Unit/DOM benchmark asserting `QuoteSelection` does NOT attach a `subtree: true` `MutationObserver` on `document.body`, `appStore` processes delta `store:changed` without full store reload, and `RichMessageText` caches settled streaming segments without re-parsing prior blocks.
