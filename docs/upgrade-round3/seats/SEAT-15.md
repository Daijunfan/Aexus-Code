# SEAT-15: WebAI Submodule Monolith Split (6 Files `> 700` -> `<= 600` LOC)

---

## 1. Seat Identity & Wave
- **Seat**: `15`
- **Title**: WebAI Submodule Monolith Split (6 Files `> 700` -> `<= 600` LOC)
- **Execution Wave**: **Wave 2** (Depends on **Seat 01** ONLY for live full-app Desktop/Web E2E navigation in `seat-28`; all 6 WebAI splits, `npm run typecheck`, `npm run build:web`, `architecture-boundaries-test.mjs`, and `seat-r3-15-webai-split-test.mjs` run immediately in parallel with Wave 1.)
- **Wave 2 Concurrent Self-Coordination Rule**:
  1. Immediately split all 6 `src/renderer/src/components/chats/webai/*` files `> 700` LOC, then run `npm run typecheck`, `npm run build:web`, `node test/architecture-boundaries-test.mjs`, and `node test/seat-r3-15-webai-split-test.mjs`.
  2. Before running full-app `node test/seat-28-webai-markdown-ui-test.mjs` and `--web`, verify `src/renderer/src/components/TeamViews.tsx` no longer contains `return null` (polling briefly or recording `WAITING_ON_SEAT_01` after static/build/component checks pass if Seat 01 is still finishing).
- **Scope Boundary**: Strictly scoped to `Aexus-Bot` (`0.58.1` on `main`). Zero `Aexus-Code` or `Work`/`Build` integration. Do NOT modify `WebAiSubpage.tsx`, `useWebAiSubpageController.tsx`, `WebAiCapabilityDock.tsx`, `WebAiTranscript.tsx`, `WebAiMarkdown.tsx`, or `TeamViews.tsx`.

---

## 2. Assigned Audit Findings

| Finding ID | Category & Severity | Title | Exact Files, Symbols & Lines | Root Cause |
|---|---|---|---|---|
| `R3-BLT-02` | **Bloat / Medium** | Six extracted WebAI submodules remain `> 700` LOC | `src/renderer/src/components/chats/webai/useWebAiCharacterActions.ts` (**854**), `WebAiModelControls.tsx` (**809**), `useWebAiSubpageLifecycle.ts` (**726**), `WebAiToolbar.tsx` (**722**), `useWebAiDispatch.ts` (**715**), `WebAiCapabilitySelectors.tsx` (**704**) | Round 2 split the top WebAI monoliths (`WebAiCapabilityDock`, `WebAiTranscript`, `WebAiMarkdown`, `useWebAiSubpageController`) down to `<= 607` LOC, leaving 6 secondary `webai/` hooks/components above the `<= 650` LOC threshold. |

---

## 3. Disjoint File Ownership

### Writable Files (Exclusive to Seat 15)
- `src/renderer/src/components/chats/webai/useWebAiCharacterActions.ts` (854 -> `<= 470` LOC)
- `src/renderer/src/components/chats/webai/useWebAiReplyAndAuthActions.ts` **(new, `<= 410` LOC)**
- `src/renderer/src/components/chats/webai/WebAiModelControls.tsx` (809 -> `<= 470` LOC)
- `src/renderer/src/components/chats/webai/useWebAiCapabilityOptions.ts` **(new, `<= 360` LOC)**
- `src/renderer/src/components/chats/webai/useWebAiSubpageLifecycle.ts` (726 -> `<= 460` LOC)
- `src/renderer/src/components/chats/webai/useWebAiStatusDerivation.ts` **(new, `<= 310` LOC)**
- `src/renderer/src/components/chats/webai/WebAiToolbar.tsx` (722 -> `<= 520` LOC)
- `src/renderer/src/components/chats/webai/WebAiGridStageBody.tsx` **(new, `<= 240` LOC)**
- `src/renderer/src/components/chats/webai/useWebAiDispatch.ts` (715 -> `<= 490` LOC)
- `src/renderer/src/components/chats/webai/useWebAiSlashAndOutbox.ts` **(new, `<= 280` LOC)**
- `src/renderer/src/components/chats/webai/WebAiCapabilitySelectors.tsx` (704 -> `<= 450` LOC)
- `src/renderer/src/components/chats/webai/WebAiEffortAndModePopovers.tsx` **(new, `<= 300` LOC)**
- `test/seat-r3-15-webai-split-test.mjs` **(new)**

### Forbidden Neighbor Files (Do NOT Modify)
- `src/renderer/src/components/chats/WebAiSubpage.tsx`, `WebAiCapabilityDock.tsx`, `WebAiTranscript.tsx`, `WebAiMarkdown.tsx`, `webai/useWebAiSubpageController.tsx`, `webai/webAiCapabilityCache.ts`, `webai/webaiUtils.ts`
- `src/renderer/src/components/chats/ChatsCategories.tsx`, `board/*` (Seat 12)
- `src/renderer/src/components/TeamViews.tsx` (Seat 01)
- `test/seat-28-webai-markdown-ui-test.mjs` (read-only)

---

## 4. Cross-Seat Interface Contracts

1. **Preserved Public Exports (Zero Changes Required in `WebAiSubpage.tsx`, `useWebAiSubpageController.tsx`, or `WebAiCapabilityDock.tsx`)**:
   - `useWebAiCharacterActions.ts`: exports `useWebAiCharacterActions` returning the identical 42-property object (`lines 811-853`).
   - `WebAiModelControls.tsx`: exports `useWebAiModelControls`, `WebAiModelControlsBar`, and `export type { ChatProviderId }`.
   - `useWebAiSubpageLifecycle.ts`: exports `useWebAiRunState`, `useWebAiTransportAndMutationLifecycle`, `useWebAiNavigationLifecycle`, `useWebAiDialogDismissal`, `useWebAiAccountsAndStatusDerivation`.
   - `WebAiToolbar.tsx`: exports `WebAiToolbar` and `WebAiGridStageBody`.
   - `useWebAiDispatch.ts`: exports `useWebAiDispatch` returning the identical 13-property object (`lines 700-714`).
   - `WebAiCapabilitySelectors.tsx`: exports `WebAiModelPopover`, `WebAiEffortPopover`, `WebAiGrokModePopover`, `WebAiGeminiModeSwitch`, `WebAiGrokSurfaceSwitch`.
2. **Zero Runtime Cycles & `noUnusedLocals: true`**:
   - Every parent file imports/re-exports from its extracted leaf helper; extracted helpers NEVER import runtime symbols back from their parent file.

---

## 5. Implementation Design & Edge-Case Handling

### 5.1 `useWebAiCharacterActions.ts` (854 -> ~455 LOC) + `useWebAiReplyAndAuthActions.ts` (~385 LOC)
1. **`useWebAiReplyAndAuthActions.ts` (~385 LOC)**:
   - Extracts `handleFork`, `handleNewChat`, `handlePinToggle`, `handleRegenerate`, `handleEditRound`, `handleQuoteText`, `handleOpenAuth`, `handleOpenAuthWebView`, `copyReply`, `handleCopyAll`, `syncChrome`, `triggerSyncChrome`, `handleSyncChromeAuth`, `handleTriggerRoundAction`, `handleConfirmResearch`, `handleFocusComposer`, `handlePickStarter`, `onRetry`, and the `replyActions` `useMemo` (`lines 277-649`), along with `syncing`, `syncingChromeAuthFor`, `chromeAuthFeedback`, `confirmingResearchFor`, `triggeringActionKey`, `readerModal`/`setReaderModal`, `lightbox`/`setLightbox` states.
2. **`useWebAiCharacterActions.ts` (~455 LOC)**:
   - Retains `renamingId`/`actionsMenu`/`deleteTarget`/`deleteGroupTarget` state, `hasQueuedFor`, character/group CRUD (`handleCreateCharacter`, rename, delete, `handleGroupDeleted`), `showActionsMenu`/`handleContextCharacterMenu`/`showGroupActionsMenu`/`handleContextGroupMenu`, `onSidebarSnapshot` & `bridgeRef` `useEffect`s (`lines 687-809`), calls `useWebAiReplyAndAuthActions(...)`, and merges its return properties seamlessly.

### 5.2 `WebAiModelControls.tsx` (809 -> ~445 LOC) + `useWebAiCapabilityOptions.ts` (~350 LOC)
1. **`useWebAiCapabilityOptions.ts` (~350 LOC)**:
   - Extracts capability discovery state & effects (`lines 79-325`): `connectorsById`/`setConnectorsById`, `optionsLoading`, `optionsOpen`, `optionsError`, `optionsFor`/`setOptionsFor`, `focusEffectiveOptions`, `focusVerifiedTools`, `focusOptimisticModel`, `focusDisplayModel`, `focusOptimisticEffort`, `focusEfforts`, `focusDisplayEffort`, `focusHasVerifiedScan`, `focusResolvedCapabilities`, `chats.models` fetch `useEffect` (with `autoFetchedMetaRef` & `readingOptionsRef` deduplication), `chats.connectors` fetch `useEffect`, and `handleToggleDockOptions` / `handleRefreshDockOptions`.
   - Also owns `optimisticModels`, `optimisticEfforts`, `setOptions`, `setCacheVersion` setters returned for mutation handlers.
2. **`WebAiModelControls.tsx` (~445 LOC)**:
   - Retains `useWebAiModelControls` calling `useWebAiCapabilityOptions`, implements sequence-guarded mutations (`handleModelChange`, `handleEffortChange` with Grok stale-tool clearing, `handleModeSet`, `handleConnectorToggle`, `handleToolToggle` with `当前未找到功能` cache pruning), `useEffectEvent` dock callbacks, `WebAiModelControlsBar`, and `export type { ChatProviderId }`.

### 5.3 `useWebAiSubpageLifecycle.ts` (726 -> ~435 LOC) + `useWebAiStatusDerivation.ts` (~295 LOC)
1. **`useWebAiStatusDerivation.ts` (~295 LOC)**:
   - Extracts `useWebAiDialogDismissal` (`lines 434-504`: 4 `useDialogFocus` hooks + Escape priority dismissal listener) and `useWebAiAccountsAndStatusDerivation` (`lines 506-726`: `chats.claude-accounts` loading, `draftAccountNotices`, `selectedAccountNotice`, `focusHeaderDotState`, `focusHeaderStatusText`, `focusActiveToolCount`, `visibleError` auto-recovery clearing).
2. **`useWebAiSubpageLifecycle.ts` (~435 LOC)**:
   - Retains `useWebAiRunState`, `useWebAiTransportAndMutationLifecycle`, and `useWebAiNavigationLifecycle` (`lines 36-432`), and re-exports `useWebAiDialogDismissal` and `useWebAiAccountsAndStatusDerivation`.

### 5.4 `WebAiToolbar.tsx` (722 -> ~505 LOC) + `WebAiGridStageBody.tsx` (~225 LOC)
1. **`WebAiGridStageBody.tsx` (~225 LOC)**:
   - Extracts `WebAiGridStageBody` (`lines 515-722`: parallel grid shared-prompt deduplication bubble, `reply-grid cols-${effectiveCols}`, empty-characters onboarding card, and `chats-grid-empty` quick-pick chips).
2. **`WebAiToolbar.tsx` (~505 LOC)**:
   - Retains `WebAiToolbar` (`lines 33-513`: header identity, sign-in/sync/mode/new-chat/cols/more-actions controls, Chrome relay setup banner, fresh-context note, action error banner) and re-exports `WebAiGridStageBody` from `./WebAiGridStageBody`.

### 5.5 `useWebAiDispatch.ts` (715 -> ~465 LOC) + `useWebAiSlashAndOutbox.ts` (~260 LOC)
1. **`useWebAiSlashAndOutbox.ts` (~260 LOC)**:
   - Extracts `useWebAiSlashAndOutbox`: `executeSlashCommand` (`lines 273-354`), `pickNativeSlashChoice` (`lines 356-368`), and queued-message outbox mutations (`removeQueuedMessage`, `moveQueuedMessage`, `editQueuedMessage`, `saveQueuedEdit`, `queuedEdit`, `setQueuedEdit` at `lines 662-698`).
2. **`useWebAiDispatch.ts` (~465 LOC)**:
   - Retains `pendingSubmissions`, `pendingFor`, `client:connected` follow-recovery `useEffect`, `stopAcceptedRun` / `handleStop`, `dispatchMessage`, `enqueueMessages`, `handleSend`, and `drainOutboxes` (with 600–1000ms per-message pacing jitter) + `useWebAiSlashAndOutbox` composition.

### 5.6 `WebAiCapabilitySelectors.tsx` (704 -> ~425 LOC) + `WebAiEffortAndModePopovers.tsx` (~285 LOC)
1. **`WebAiEffortAndModePopovers.tsx` (~285 LOC)**:
   - Extracts `WebAiEffortPopover` (`lines 342-480`) and `WebAiGrokModePopover` (`lines 482-598`).
2. **`WebAiCapabilitySelectors.tsx` (~425 LOC)**:
   - Retains `WebAiModelPopover` (`lines 22-340`), `WebAiGeminiModeSwitch` (`lines 600-651`), and `WebAiGrokSurfaceSwitch` (`lines 653-704`), and re-exports `WebAiEffortPopover` and `WebAiGrokModePopover`.

---

## 6. Verification & New Regression Test Specification

### Canonical Verification Commands
```sh
npm run typecheck
npm run build:web
node test/architecture-boundaries-test.mjs
node test/seat-r3-15-webai-split-test.mjs
# Wave 2 live E2E (requires Seat 01 TeamViews.tsx restored):
node test/seat-28-webai-markdown-ui-test.mjs
node test/seat-28-webai-markdown-ui-test.mjs --web
```

### New Regression Suite (`test/seat-r3-15-webai-split-test.mjs`)
1. **LOC & Export Preservation Audit**: Verify all 6 original `webai/` files AND all 6 new `webai/` files exist and are each `<= 650` LOC (target `<= 600` LOC), with all existing named exports intact and `cycles: []` in `architecture-boundaries-test.mjs`.
2. **Component & Hook Smoke**: Bundle `WebAiModelControls`, `WebAiToolbar`, and `WebAiCapabilitySelectors` via esbuild and mount `WebAiCapabilityBar` + `WebAiToolbar` + `WebAiGridStageBody` + `WebAiEffortPopover` + `WebAiGrokModePopover` in headless Chromium to verify model/effort/mode radio selection callbacks fire cleanly with 0 page errors.
3. **Existing `seat-28` Verification**: Confirm `node test/seat-28-webai-markdown-ui-test.mjs` and `--web` pass once `TeamViews.tsx` is restored (or record `WAITING_ON_SEAT_01` after `seat-r3-15` passes if Seat 01 is still finishing).
