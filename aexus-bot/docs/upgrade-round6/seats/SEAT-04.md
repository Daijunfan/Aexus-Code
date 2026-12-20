# Seat 04 — Bot Worker Reconciliation, Group Store Rollback & Bridge Cleanup

- **Findings**: `R6-REL-02` (**MEDIUM-HIGH**), `R6-REL-03` (**MEDIUM**), `R6-REL-04` (**LOW-MEDIUM**)
- **Exact Writable Files**:
  - `src/main/bot-workers-watches.ts`
  - `src/main/chat-group-store.ts`
  - `src/main/chats/native/grok-driver.ts`
  - `src/main/bot-bridge/dot-native.ts`
  - `src/main/bot-bridge/dot-native-attachments.ts`
  - `src/main/bot-bridge/electron-host-views.ts`
  - `test/seat-r6-04-bot-reconcile-group-store-bridge-test.mjs` *(new)*
- **Read-Only**: All other source/test/config files (including `src/main/bot-workers-messaging.ts`, `src/main/history-writer.ts`, `src/main/bot-bridge/electron-host-fetch.ts`, `test/seat-r5-04-*.mjs`).

---

## 1. Root Cause & Required Changes

### 1.1 `R6-REL-02` — Reconcile `'uncertain'` / Stale `'sending'` Bot Messages (`src/main/bot-workers-watches.ts`)
1. In `src/main/bot-workers-watches.ts:237-242` and `:296-301` (`onIncomingBotMessage`):
   - Both short-circuit guards check `matched?.bot?.revision === message.revision` without checking `matched.bot.delivery`.
   - When `matched?.bot?.delivery === 'uncertain'` OR (`matched?.bot?.delivery === 'sending'` && `!activeSendingEntryIds.has(matched.id)`), the message needs reconciliation to `'accepted'` (via `:248-261` / updating `matched.bot`) even if `revision` and `turnId` already match.
   - Add `const needsDeliveryReconcile = matched?.bot?.delivery === 'uncertain' || (matched?.bot?.delivery === 'sending' && !activeSendingEntryIds.has(matched.id))` and include `!needsDeliveryReconcile` in both early-return guards (`:238` and `:297`), ensuring attachment-bearing messages (`:297`) also reconcile `delivery` cleanly without duplicating messages.

### 1.2 `R6-REL-03` — Fix `saveChatMessagesAsync` Overlapping-Write Leak (`src/main/chat-group-store.ts`)
1. In `src/main/chat-group-store.ts:313-340`:
   - While `batch1` (`staged1`) awaits `groupWriter.enqueue(gid, true)`, a second `saveChatMessagesAsync` captures uncommitted `staged1` as `previous`. If `write1` fails, `batch1`'s `catch` skips rollback (`groupMessagesRecords.get(gid) !== staged1`) and `batch2` swallows `write1`'s error and persists `staged1`'s rejected message.
   - Fix: Maintain a committed baseline per `gid` (e.g., `lastCommittedGroupRecords` updated when `groupWriter.enqueue` / `writeGroupMessagesSync` succeeds, or await any in-flight `groupWriter` flush / track `inFlight` baseline cleanly) so if an in-flight write rejects, subsequent writes/rollbacks never treat an uncommitted failed record as committed baseline and never silently persist a failed batch's unconfirmed message. Preserve `saveChatMessagesAsync(id, list): Promise<void>` signature and same-turn coalescing when `pendingImmediateBatches.get(gid)` is still queued prior to `nextTurn()`.

### 1.3 `R6-REL-04` — Bound Bridge / Driver Maps & Fix `releaseFocusEmulation` Counter Order
1. `src/main/chats/native/grok-driver.ts:69, 615`: Cap `documentDownloadUrls` (e.g., bounded LRU `MAX_DOCUMENT_DOWNLOAD_URLS = 512`, evicting oldest) and clear it in `clearAuthCache()`.
2. `src/main/bot-bridge/dot-native.ts:73, 93` & `src/main/bot-bridge/dot-native-attachments.ts:190, 203`: Prune expired entries in `failedAttachmentUntil` on read/write (and cap size) and clear on close.
3. `src/main/bot-bridge/electron-host-views.ts:391-405` (`releaseFocusEmulation`): Wait for `sendDebuggerCommandWithTimeout(wc, 'Emulation.setFocusEmulationEnabled', { enabled: false }, 4000)` (or serialize via entry focus queue / check `activeFocusEmulationCount` before disabling) so an overlapping `acquireFocusEmulation` never races `{ enabled: true }` against an in-flight `{ enabled: false }`.

---

## 2. Verification

Create `test/seat-r6-04-bot-reconcile-group-store-bridge-test.mjs`:
1. Simulate echoed bot user message (`delivery: 'sending'`) followed by `delivery: 'uncertain'` (and stale `'sending'` after simulated restart) with matching `revision` + `turnId`; verify `onIncomingBotMessage` reconciles `delivery` to `'accepted'` cleanly without duplicate entries.
2. Simulate overlapping `saveChatMessagesAsync` where write 1 fails while write 2 is queued; verify rejected message 1 does not leak into persisted disk state on rollback.
3. Verify `GrokNativeDriver.documentDownloadUrls` cap + `clearAuthCache()`, `DotNativeTransport.failedAttachmentUntil` TTL pruning, and concurrent `withTransientFocusEmulation` CDP command order.

Run:
```sh
npm run typecheck
node test/seat-19-bot-workers-and-management-test.mjs
node test/seat-23-grok-cn-drivers-test.mjs
node test/seat-r5-04-bridge-watch-cdp-race-test.mjs
node test/seat-r6-04-bot-reconcile-group-store-bridge-test.mjs
```
