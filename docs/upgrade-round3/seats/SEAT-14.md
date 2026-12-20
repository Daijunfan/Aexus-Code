# SEAT-14: Group History & Sortable List Hooks Split (`> 700` -> `<= 600` LOC)

---

## 1. Seat Identity & Wave
- **Seat**: `14`
- **Title**: Group History & Sortable List Hooks Split (`> 700` -> `<= 600` LOC)
- **Execution Wave**: **Wave 2** (Depends on **Seat 01** ONLY for live full-app Desktop/Web E2E navigation in `seat-25`; hook decompositions, `npm run typecheck`, `npm run build:web`, `architecture-boundaries-test.mjs`, and `seat-r3-14-group-sortable-split-test.mjs` run immediately in parallel with Wave 1.)
- **Wave 2 Concurrent Self-Coordination Rule**:
  1. Immediately split `useGroupHistoryStream.ts` and `useSortableList.ts`, then run `npm run typecheck`, `npm run build:web`, `node test/architecture-boundaries-test.mjs`, and `node test/seat-r3-14-group-sortable-split-test.mjs`.
  2. Before running full-app `node test/seat-25-chat-monoliths-ui-test.mjs` and `--web`, verify `src/renderer/src/components/TeamViews.tsx` no longer contains `return null` (polling briefly or recording `WAITING_ON_SEAT_01` after component checks pass if Seat 01 is still finishing).
- **Scope Boundary**: Strictly scoped to `Aexus-Bot` (`0.58.1` on `main`). Zero `Aexus-Code` or `Work`/`Build` integration. Do NOT edit `GroupConversationCore.tsx`, `groupHistoryCache.ts`, `useConversationListMotion.ts`, `MessageView.tsx`, or `TeamViews.tsx`.

---

## 2. Assigned Audit Findings

| Finding ID | Category & Severity | Title | Exact Files, Symbols & Lines | Root Cause |
|---|---|---|---|---|
| `R3-BLT-02` | **Bloat / Medium** | Two core chat/group hooks remain `> 700` LOC | `src/renderer/src/components/group/useGroupHistoryStream.ts` (**745** LOC), `src/renderer/src/chat/useSortableList.ts` (**740** LOC) | `useGroupHistoryStream` mixes scope-reset state, around-anchor gap-bridging/event-subscription effects, and pagination/read/optimistic actions in one 745-LOC hook; `useSortableList` mixes geometry math, full pointer capture drag engine, and React hook/keyboard bindings in one 740-LOC file. |

---

## 3. Disjoint File Ownership

### Writable Files (Exclusive to Seat 14)
- `src/renderer/src/components/group/useGroupHistoryStream.ts` (745 -> `<= 300` LOC)
- `src/renderer/src/components/group/useGroupHistoryFetch.ts` **(new, `<= 340` LOC)**
- `src/renderer/src/components/group/useGroupHistoryActions.ts` **(new, `<= 230` LOC)**
- `src/renderer/src/chat/useSortableList.ts` (740 -> `<= 260` LOC)
- `src/renderer/src/chat/sortableListGeometry.ts` **(new, `<= 180` LOC)**
- `src/renderer/src/chat/sortableListPointer.ts` **(new, `<= 380` LOC)**
- `test/seat-r3-14-group-sortable-split-test.mjs` **(new)**

### Forbidden Neighbor Files (Do NOT Modify)
- `src/renderer/src/components/GroupConversationCore.tsx`, `src/renderer/src/components/group/groupHistoryCache.ts`, `src/renderer/src/components/MessageView.tsx`, `src/renderer/src/components/NewsViewDirectoryModel.ts`, `src/renderer/src/components/ConversationFolders.tsx`, `src/renderer/src/components/ChannelSourceTabs.tsx`, `src/renderer/src/components/NewsSidebarList.tsx`, `src/renderer/src/chat/useConversationListMotion.ts`
- `src/renderer/src/components/TeamViews.tsx` (Seat 01)
- `test/seat-25-chat-monoliths-ui-test.mjs` (read-only; already enforces `components/group/*.ts* <= 750` LOC and zero `useStoreSnapshot`)

---

## 4. Cross-Seat Interface Contracts

1. **Preserved Public Exports**:
   - `src/renderer/src/components/group/useGroupHistoryStream.ts`: MUST preserve exact named exports `useGroupHistoryStream`, `readGroupCache`, `readStoredTopic`, `readTopicCache`, `writeGroupCache`, `writeTopicCache`, `CachedGroupScope`, `LiveBotStreamState` and exact return object shape consumed by `GroupConversationCore.tsx:41,181`.
   - `src/renderer/src/chat/useSortableList.ts`: MUST preserve `export function useSortableList(options: Options)` and its exact `{ root, keys, phase, announcement, bindings }` return shape consumed by `MessageView.tsx`, `ConversationFolders.tsx`, `ChannelSourceTabs.tsx`, `NewsViewDirectoryModel.ts`, and `NewsSidebarList.tsx` (`ReturnType<typeof useSortableList>`).
2. **Zero `useStoreSnapshot` & Zero Cycles**:
   - Neither `group/` nor `chat/` hooks introduce `useStoreSnapshot()` or circular runtime imports (`useGroupHistoryStream.ts` -> `useGroupHistoryFetch.ts` & `useGroupHistoryActions.ts` -> `groupHistoryCache.ts`; `useSortableList.ts` -> `sortableListPointer.ts` -> `sortableListGeometry.ts`).

---

## 5. Implementation Design & Edge-Case Handling

### 5.1 Decompose `useGroupHistoryStream.ts` (745 -> ~265 LOC)
1. **`src/renderer/src/components/group/useGroupHistoryFetch.ts` (~320 LOC)**:
   - Extracts the three network/event subscription `useEffect` blocks (`lines 262-514`):
     - Initial/incremental `chat.history` refresh queue, `wantAnchorId` around-fetch + `bridgeBackwardToSequence` contiguous/detached-tail handling (`lines 300-427`), `changed` single-message `around` delta queue (`lines 274-298`), and `api.onEvent` (`client:connected`, `chat:changed` filtered by `myGroupId` & `myTopic`).
     - `bot:stream` live streaming listener (`lines 476-487`).
     - `chat.topic-list` initial & `chat:changed` refresh (`lines 489-514`).
   - Preserves `scopeEpochRef` / `isCurrent()` stale-response cancellation and `timer`/`messageTimer` cleanup on unmount/scope switch.
2. **`src/renderer/src/components/group/useGroupHistoryActions.ts` (~215 LOC)**:
   - Extracts `loadOlder`, `markLatestRead`, `handleOptimisticSend`, `handleOptimisticResult`, `handleSavedEdit`, and `jumpToLatestMessages` (`lines 564-701`), plus `prependAnchor` scroll-preservation `useLayoutEffect` (`lines 543-562`) and unread/unseen effects (`lines 516-541`).
   - Preserves `viewport.current?.managed` prepend anchor scaling (`box.height / el.offsetHeight || 1`), `lastAckedSeqRef` monotonic read tracking, and `detachedTailRef` jump-to-latest restoration.
3. **`src/renderer/src/components/group/useGroupHistoryStream.ts` (~265 LOC)**:
   - Retains state/ref declarations (`lines 57-141`), synchronous scope-switch `useLayoutEffect` guards (`lines 143-193`), `replaceHistoryWindow` & `mergeHistory` (`lines 195-260`), invokes `useGroupHistoryFetch(...)` and `useGroupHistoryActions(...)`, and returns the identical 39-property hook object (`lines 703-744`).

### 5.2 Decompose `useSortableList.ts` (740 -> ~240 LOC)
1. **`src/renderer/src/chat/sortableListGeometry.ts` (~160 LOC, leaf)**:
   - Moves `SortableListOptions` (`Options`), `Slot`, `Gesture`, constants (`DRAG_THRESHOLD_PX`, `TOUCH_HOLD_MS`, `DROP_TOLERANCE_PX`, `EDGE_SNAP_PX`, `HYSTERESIS_RATIO`, `RUBBER_BAND_PX`, `SETTLE_FALLBACK_MS`), `computeTargetStarts`, `clearSortStyles`, `softRubberBand`, `formatSortTranslate`, and `isPointerInsideSortBounds`.
2. **`src/renderer/src/chat/sortableListPointer.ts` (~360 LOC)**:
   - Extracts the pure DOM/RAF pointer gesture engine (`startSortablePointerGesture(...)`, encapsulating `applyFrame`, `applySiblingShifts`, `tick`, `finish` with `SETTLE_FALLBACK_MS` transitionend guard, `begin` with WAAPI animation cancel & slot measurement, and window/document listeners `move`/`up`/`cancel`/`escape`/`blur`/`hidden`/`menu`/`touchMove`/`multi`).
   - Imports types & pure helpers from `./sortableListGeometry` only (zero React dependency, zero runtime cycle).
3. **`src/renderer/src/chat/useSortableList.ts` (~240 LOC)**:
   - Retains React hook state (`preview`, `phase`, `announcement`, `cleanupNonce`), refs (`root`, `skipFlipRef`, `pendingCleanup`, `gesture`, `blocked`, `suppressClick`, `mounted`), `save` & `abortActiveGesture`, pre-paint `useLayoutEffect`, `useConversationListMotion`, `onPointerDown` delegating to `startSortablePointerGesture`, `onKeyDownCapture` (`Alt+Arrow`), unmount cleanup `useEffect`, and `bindings`.
   - Preserves `setPointerCapture` try/catch for synthetic events, `touch` 280ms hold threshold, `Escape` cancellation, and `skipFlipRef` anti-flash handoff.

---

## 6. Verification & New Regression Test Specification

### Canonical Verification Commands
```sh
npm run typecheck
npm run build:web
node test/architecture-boundaries-test.mjs
node test/seat-r3-14-group-sortable-split-test.mjs
# Wave 2 live E2E (requires Seat 01 TeamViews.tsx restored):
node test/seat-25-chat-monoliths-ui-test.mjs
node test/seat-25-chat-monoliths-ui-test.mjs --web
```

### New Regression Suite (`test/seat-r3-14-group-sortable-split-test.mjs`)
1. **LOC, Exports & Zero-Cycle Audit**: Assert `useGroupHistoryStream.ts`, `useGroupHistoryFetch.ts`, `useGroupHistoryActions.ts`, `useSortableList.ts`, `sortableListGeometry.ts`, and `sortableListPointer.ts` are each `<= 650` LOC (target `<= 600` LOC), preserve all public exports, and produce `cycles: []` in `architecture-boundaries-test.mjs`.
2. **Deterministic Component Harness**:
   - Exercise `useSortableList` in Playwright headless Chromium: verify pointer drag reorder (`axis: 'y'` and `axis: 'x'`) commits `save(nextOrder)` and `Alt+ArrowDown`/`Alt+ArrowRight` keyboard reorder updates order + announces `Moved ... to position ...`, while `Escape` cancels cleanly and clears `data-sort-dragging` / `transform`.
   - Exercise `useGroupHistoryStream` with mocked `api.call` / `api.onEvent`: verify >150-message gap-bridging (`around` + `bridgeBackwardToSequence`), `scopeKey` switch reset, and `optimisticSend` -> `optimisticResult` cleanup without stale `scopeEpochRef` writes.
3. **Existing `seat-25` Verification**: Run `node test/seat-25-chat-monoliths-ui-test.mjs` and `--web` once `TeamViews.tsx` no longer returns `null`.
