# Seat 25 — Renderer Chat Primitives, Group/Private Conversations & Receipts

## 1. Seat Identity & Wave
- **Seat**: `25` (`SEAT-25`)
- **Title**: Renderer Chat Primitives, Group/Private Conversations & Receipts
- **Execution Wave**: **Wave 3b** (depends on **Wave 3a** Seat 24 `appStore.ts` selectors and **Wave 2** Seat 06 `CAT1-01`/`R2-GRP-01` crash-interrupted delivery state alignment)
- **Dependencies**:
  - **Seat 24** (`src/renderer/src/state/appStore.ts`, `sessionStore.ts`, `App.tsx`)
  - **Seat 06** (`src/shared/chat-groups.ts` `retryableChatDelivery`, interrupted crash settlement state)

---

## 2. Assigned Audit Findings

| Canonical ID | Summary | Exact File Paths, Symbols & Line Ranges | Verified Root Cause |
|---|---|---|---|
| `R2-BLT-01` (Cleanliness) | Severe monolith bloat across 6 Chat / Conversation UI files (`> 730–1,862 LOC`) | - `src/renderer/src/components/PrivateConversation.tsx` (**1,862 LOC**)<br>- `src/renderer/src/components/GroupConversationCore.tsx` (**1,548 LOC**)<br>- `src/renderer/src/components/PrivateComposer.tsx` (**973 LOC**)<br>- `src/renderer/src/chat/QuoteSelection.tsx` (**923 LOC**)<br>- `src/renderer/src/chat/MessageReceipt.tsx` (**834 LOC**)<br>- `src/renderer/src/components/NewsView.tsx` (**730 LOC**) | `PrivateConversation.tsx` and `GroupConversationCore.tsx` each bundle session opening, draft caching, live streaming/scroll management, attachment uploads, header/drawer modals, and transcript rendering in 1,500–1,862 LOC files; `PrivateComposer.tsx`, `QuoteSelection.tsx`, `MessageReceipt.tsx`, and `NewsView.tsx` similarly exceed 730–970 LOC. |
| `SEAT-14 §4.1` / `R2-BLT-01` | Residual `useStoreSnapshot()` and `store: Store` prop drilling in `PrivateConversation` / `GroupConversationCore` / `MessageView` / `NewsView` | - `src/renderer/src/components/PrivateConversation.tsx:87, 121–122` (`const storeSnapshot = useStoreSnapshot()`)<br>- `src/renderer/src/components/GroupConversationCore.tsx:87–96, 229, 320`<br>- `src/renderer/src/components/PrivateTranscriptStage.tsx:39`<br>- `src/renderer/src/components/MessageIdentity.tsx:51, 69`<br>- `src/renderer/src/components/MessageView.tsx:85, 173, 685`<br>- `src/renderer/src/components/NewsView.tsx:65, 169, 182` | `ViewedPrivateConversation` in `App.tsx:359–364` already omits `store`, yet `PrivateConversation.tsx:121` still calls `useStoreSnapshot()`, forcing `PrivateConversation` to re-render on every global store mutation (any unrelated employee, preference, or host update). `GroupConversationCore`, `MessageView`, `NewsView`, `MessageIdentity`, and `PrivateTranscriptStage` also subscribe to or drill full `store: Store` instead of granular selectors (`usePreferencesSlice`, `useEmployeesMap`, `useEmployeeById`, `useAvatarCatalog`). |
| `R2-GRP-01` (Critical alignment) | `MessageReceipt.tsx` retry & status alignment for mid-turn crashed deliveries | `src/renderer/src/chat/MessageReceipt.tsx:27–35, 395–440` (`canRetryDelivery`, `needsAttention`, tooltip rendering) | Following Seat 06's `R2-GRP-01` fix, mid-turn crashed deliveries settle to `'interrupted'` (or `'failed'`) without premature `deliveredAt`/`readAt`. `MessageReceipt.tsx` must render clear visual status, error detail, and per-recipient retry controls for crashed/interrupted deliveries (`retryableChatDelivery(item)`) without stale receipt caching, and cleanly preserve `reassignedTo` / `reassignedFrom` / `steeredAt` affordances. |

---

## 3. Disjoint File Ownership

### Writable Files (`Seat 25` Only — 107 Existing + New Submodules & Tests)
- `src/renderer/src/chat/*` (all 61 existing files in `chat/`)
- `src/renderer/src/components/AgentApproval.tsx`
- `src/renderer/src/components/AgentWorkbenchHost.tsx`
- `src/renderer/src/components/ChatQuestions.tsx`
- `src/renderer/src/components/ComposerActions.tsx`
- `src/renderer/src/components/ComposerTools.tsx`
- `src/renderer/src/components/ConversationBody.tsx`
- `src/renderer/src/components/ConversationControls.tsx`
- `src/renderer/src/components/ConversationDownload.tsx`
- `src/renderer/src/components/ConversationFolders.tsx`
- `src/renderer/src/components/ConversationNotice.tsx`
- `src/renderer/src/components/ConversationSharedFiles.tsx`
- `src/renderer/src/components/ConversationWorkspace.tsx`
- `src/renderer/src/components/EmployeeDeleteDialog.tsx`
- `src/renderer/src/components/EmployeeInitialization.tsx`
- `src/renderer/src/components/EmployeeProfile.tsx`
- `src/renderer/src/components/EmployeeTerminal.tsx`
- `src/renderer/src/components/EmployeeWorkbench.tsx`
- `src/renderer/src/components/FileWorkspace.tsx`
- `src/renderer/src/components/ForwardMessageDialog.tsx`
- `src/renderer/src/components/GroupAvatar.tsx`
- `src/renderer/src/components/GroupCards.tsx`
- `src/renderer/src/components/GroupConversation.tsx`
- `src/renderer/src/components/GroupConversationCore.tsx`
- `src/renderer/src/components/GroupEditor.tsx`
- `src/renderer/src/components/GroupHub.tsx`
- `src/renderer/src/components/GroupPolicySettings.tsx`
- `src/renderer/src/components/GroupStickerPicker.tsx`
- `src/renderer/src/components/GroupThread.tsx`
- `src/renderer/src/components/GroupTopicSettings.tsx`
- `src/renderer/src/components/MessageEmployeesDialog.tsx`
- `src/renderer/src/components/MessageIdentity.tsx`
- `src/renderer/src/components/MessageLibrary.tsx`
- `src/renderer/src/components/MessageListAvatar.tsx`
- `src/renderer/src/components/MessageMenu.tsx`
- `src/renderer/src/components/MessageProfileEditor.tsx`
- `src/renderer/src/components/MessageSelectionBar.tsx`
- `src/renderer/src/components/MessageSessionSettings.tsx`
- `src/renderer/src/components/MessageView.tsx`
- `src/renderer/src/components/MessageWorkspace.tsx`
- `src/renderer/src/components/NewsView.tsx`
- `src/renderer/src/components/PinnedMessages.tsx`
- `src/renderer/src/components/PrivateComposer.tsx`
- `src/renderer/src/components/PrivateConversation.tsx`
- `src/renderer/src/components/PrivateConversationFiles.tsx`
- `src/renderer/src/components/PrivateTranscriptStage.tsx`
- `src/renderer/src/components/SharedFileEditor.tsx`
- `(new)` Decomposed submodules under `src/renderer/src/components/private/` (e.g., `usePrivateSessionLifecycle.ts`, `PrivateConversationModals.tsx`), `src/renderer/src/components/group/` (e.g., `useGroupHistoryStream.ts`, `GroupConversationHeader.tsx`), and `src/renderer/src/chat/` (e.g., `quoteSelectionUtils.ts`, `MessageReceiptTooltip.tsx`)
- `(new)` Regression tests: `test/seat-25-chat-monoliths-ui-test.mjs`

### Explicitly Forbidden Neighbor Files (DO NOT MODIFY)
- `src/renderer/src/App.tsx`, `src/renderer/src/state/*.ts`, `src/renderer/src/api.ts` (Seat 24)
- `src/renderer/src/components/chats/*`, `src/renderer/src/components/bots/*`, `src/renderer/src/components/{Bot*,Channel*,HomeView*,Library*,Settings*,CloneEmployeeForm*,Storage*,Global*}.*`, `src/renderer/src/library/*`, `src/renderer/src/styles/*` (Seats 26–30)
- `src/shared/chat-groups.ts` (Seat 06)
- Existing read-only tests: `test/group-chat-ui-test.mjs`, `test/messages-ui-test.mjs`, `test/message-receipt-ui-test.mjs`, `test/precise-quotes-web-test.mjs`, `test/rich-message-text-test.mjs`, `test/seat-13-renderer-core-perf-test.mjs`.

---

## 4. Cross-Seat Interface Contracts

1. **Consume Wave 3a Selectors (`Seat 24 -> Seat 25`)**:
   - Replace `useStoreSnapshot()` in `PrivateConversation.tsx`, `GroupConversationCore.tsx`, `MessageView.tsx`, `NewsView.tsx`, `MessageLibrary.tsx`, `ForwardMessageDialog.tsx`, and `GroupAvatar`/`MessageIdentity` with `usePreferencesSlice()`, `useEmployeesMap()`, `useEmployeeById(id)`, `useAvatarCatalog()`, and `useSessionByCardId(id)` / `useSessionSummaries()`.
   - Keep `store?: Store` optional ONLY where external callers outside Seat 25 (e.g. `DotGrokConversation.tsx` or `BotChannelConversation.tsx` in Seat 29 importing `GroupConversationCore` / `GroupAvatar`) may still pass `store?: Store` in parallel Wave 3b; inside Seat 25 components, read directly from `appStore` selectors when `propStore` is omitted (so `ViewedPrivateConversation` in `App.tsx` never drills `store`, and `PrivateConversation` never calls `useStoreSnapshot()`).
2. **Preserve `GroupConversationCore` & `BotConversationAdapter` Export (`Seat 25 -> Seat 29`)**:
   - Keep `GroupConversationCore`, `GroupConversationProps`, `GroupDraft`, and `BotConversationAdapter` exported from `src/renderer/src/components/GroupConversationCore.tsx` (used by `DotGrokConversation.tsx` in Seat 29).
3. **Preserve `CAT1-01` & `CAT1-14` Invariants**:
   - Keep `hasLatestTailRef`, `detachedTailRef`, `bridgeBackwardToSequence`, `useLayoutEffect` scope-reset, `QuoteSelection` portal-only `MutationObserver`, `useMessageChrome` batched read/write, and `RichMessageText` `StreamSplitCursor` intact during refactoring.

---

## 5. Detailed Upgrade & Refactoring Design

### 5.1 Remove `useStoreSnapshot()` & `store` Prop Drilling (`SEAT-14 §4.1`)
1. **`PrivateConversation.tsx` (line 121)**:
   - Remove `const storeSnapshot = useStoreSnapshot()`. Subscribe ONLY to `usePreferencesSlice()`, `useEmployeesMap()`, `useAvatarCatalog()`, and `useEmployeeById(employee.id)` so unrelated employee or host updates never re-render `PrivateConversation`.
   - Remove `store` prop drilling into `PrivateTranscriptStage`, `PrivateConversationFiles`, `EmployeeProfile`, `EmployeeWorkbench`, `MessageSessionSettings`, `MessageProfileEditor` (each migrates to `store?: Store` optional and uses `appStore` selectors internally).
2. **`GroupConversationCore.tsx` / `MessageView.tsx` / `NewsView.tsx`**:
   - Eliminate `useStoreSnapshot()` calls inside `GroupConversationCore`, `MessageView`, and `NewsView`; derive `preferences`, `employeesMap`, and `avatarCatalog` from `appStore` selectors, and migrate `MessageIdentity`, `MessageAuthorAvatar`, `PrivateMessageRow`, `GroupHub`, `GroupThread`, `GroupEditor`, `GroupPolicySettings`, `ConversationControls`, `MessageEmployeesDialog`, `AgentWorkbenchHost` to optional `store?: Store` backed by `appStore` selectors.

### 5.2 Monolith Decomposition (`R2-BLT-01` — Target `<= 650–750 LOC` per File)
1. **`src/renderer/src/components/PrivateConversation.tsx` (1,862 LOC -> `<= 650 LOC`)**:
   - `src/renderer/src/components/private/usePrivateSessionLifecycle.ts` (new): session lookup/creation, active-session switching, `viewedSessionRef` sync, error/opening state, delete/archive actions.
   - `src/renderer/src/components/private/PrivateConversationModals.tsx` (new): `MessageProfileEditor`, `MessageSessionSettings`, `EmployeeDeleteDialog`, `StorageMigrationModal` lazy wiring, and workspace/folder/controls drawers.
   - `src/renderer/src/components/PrivateConversation.tsx`: slim shell composing lifecycle hook, `PrivateTranscriptStage`, `PrivateComposer`, and modals.
2. **`src/renderer/src/components/GroupConversationCore.tsx` (1,548 LOC -> `<= 650 LOC`)**:
   - `src/renderer/src/components/group/useGroupHistoryStream.ts` (new): `recentGroups`/`recentGroupTopics` LRU cache, `bridgeBackwardToSequence`, `hasLatestTailRef`/`detachedTailRef`, incremental `chat:changed`/`chat:stream` sync, `unreadAfter` derivation.
   - `src/renderer/src/components/group/GroupConversationHeader.tsx` (new): header bar, avatar, member status, search/pinned/topic triggers, and modal drawers (`GroupHub`, `GroupEditor`, `GroupThread`, `MessageEmployeesDialog`).
   - `src/renderer/src/components/GroupConversationCore.tsx`: slim core coordinator preserving `GroupConversationProps` and `BotConversationAdapter`.
3. **`PrivateComposer.tsx` (973 LOC -> `<= 650 LOC`), `QuoteSelection.tsx` (923 LOC -> `<= 600 LOC`), `MessageReceipt.tsx` (834 LOC -> `<= 550 LOC`), `NewsView.tsx` (730 LOC -> `<= 550 LOC`)**:
   - Extract `private/usePrivateComposerSend.ts` (staging/upload/paste/draft flush) from `PrivateComposer.tsx`.
   - Extract `chat/quoteSelectionPlacement.ts` (DOM range/zoom/rect placement & `observeOverlayPortals`) from `QuoteSelection.tsx`.
   - Extract `chat/MessageReceiptPopover.tsx` (member delivery list, status badges, error tooltip, retry button) from `MessageReceipt.tsx` — ensuring `interrupted` and pre-send `failed` deliveries (including mid-turn engine crash settlements from Seat 06) render clear retry actions and never show false `delivered` checkmarks.
   - Extract `components/NewsSidebarList.tsx` from `NewsView.tsx`.

---

## 6. Verification Plan

### Existing Read-Only Verification Commands
```sh
npm run typecheck
npm run build
npm run build:web
node test/architecture-boundaries-test.mjs
node test/group-chat-ui-test.mjs
node test/message-receipt-ui-test.mjs
node test/precise-quotes-web-test.mjs
node test/rich-message-text-test.mjs
node test/seat-13-renderer-core-perf-test.mjs
node test/seat-13-renderer-core-perf-test.mjs --web
```

### Required UI Background Verification (per `AGENTS.md`)
- **Desktop Hidden Window (`AEXUS_BOT_HIDDEN=1`, NEVER `AEXUS_BOT_HEADLESS=1` when `BrowserWindow` is needed)**: verify hidden/unfocused `BrowserWindow` invariants (`!w.visible && !w.focused`).
- **Headless Web Browser (`--web`)**: verify in headless Chromium against `web/server.ts`.

### New Regression Tests (`test/seat-25-*.mjs`)
Create `test/seat-25-chat-monoliths-ui-test.mjs` (both desktop hidden-window `AEXUS_BOT_HIDDEN=1` and `--web` headless Chromium):
1. **`SEAT-14 §4.1` Selector Isolation**: Open a private conversation and mutate an unrelated employee/preference in the store; assert `PrivateConversation` renders cleanly and preserves draft/scroll state without `store` prop drilling.
2. **`R2-GRP-01` Crash-Interrupted Receipt UI**: Seed a group message delivery settled to `'interrupted'` (mid-turn crash, no `deliveredAt`/`readAt`) alongside `'delivered'` and `'reassignedTo'` recipients; verify `MessageReceipt` displays the retry button on the `'interrupted'` recipient, does not show it on `'reassignedTo'`/`'delivered'`, and triggers `chat.retry` cleanly on click.
3. **`CAT1-14` & `R2-BLT-01` Integrity**: Verify decomposed `PrivateConversation.tsx`, `GroupConversationCore.tsx`, `PrivateComposer.tsx`, `QuoteSelection.tsx`, `MessageReceipt.tsx`, and `NewsView.tsx` are each `<= 750 LOC`, and verify quote selection + group message history gap-bridging work end-to-end in hidden desktop and `--web` modes.
