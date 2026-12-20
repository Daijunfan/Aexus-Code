# Seat 03 — Direct Send Async Enqueue Dispatch & Live Ledger Guard

- **Findings**: `R6-REL-01` (**HIGH**)
- **Exact Writable Files**:
  - `src/main/sessions.ts`
  - `src/main/private-send-receipts.ts`
  - `src/main/server-follow.ts`
  - `test/seat-r6-03-direct-send-enqueue-ledger-test.mjs` *(new)*
- **Read-Only**: All other source/test/config files (including `src/main/runtime.ts`, `src/main/direct-messages.ts`, `src/main/engines/claude-runtime.ts`, `test/seat-r5-05-*.mjs`).

---

## 1. Root Cause & Required Changes

### 1.1 Fix Synchronous `enqueueMessage` -> `dispatchQueued` -> `'dispatching'` Race (`src/main/sessions.ts`, `src/main/private-send-receipts.ts`)
1. In `src/main/sessions.ts:398-404, 422-425`:
   - `enqueueMessage` sets `privateSend.queued(entry.id)`, pushes `entry` to `s.pendingMessages`, and synchronously calls `dispatchQueued(s, id)`. On an idle session with text-only local input, `sendMessage` synchronously mutates `record.phase = 'dispatching'` BEFORE `enqueueMessage` returns to `withPrivateSendReceipt`. If `continueDelivery()` throws synchronously inside `sendMessage`, `confirmation()` sees `record.phase === 'dispatching'`, throws `PRIVATE_SEND_UNCERTAIN`, and strands `private-send-receipts` in `'dispatching'` permanently.
   - Fix: When `enqueueMessage` calls `dispatchQueued(s, id)` (or inside `dispatchQueued` when invoked for a newly queued `privateSend`), defer `dispatchQueued(s, id)` via `queueMicrotask(() => dispatchQueued(s, id))` (preserving `entry.id` in `s.pendingMessages` synchronously so `enqueueMessage` returns cleanly while `record.phase === 'queued'` and `confirmation()` returns `{ status: 'queued', queueId: entry.id }`).
   - Also check `private-send-receipts.ts:33-37, 68-72` (`withPrivateSendReceipt` / `attempt.failed`): ensure that if `dispatchQueued` catches a pre-dispatch error for a queued item (`attempt.queueId` set) before native `driver.send` accepted the turn, `attempt.failed` / `attempt.interrupted` transitions cleanly without stranding `'dispatching'` or throwing `PRIVATE_SEND_UNCERTAIN` when no native turn was dispatched.

### 1.2 Fix Stale Frozen `entry.delivery?.state` Check in `handleDirectSend` (`src/main/server-follow.ts`)
1. In `src/main/server-follow.ts:357-361, 383-387, 422-439` (`handleDirectSend`):
   - `const entry = await prepareDirectInput(...)` returns a deep-frozen `DirectEntry` snapshot (`entry.delivery.state === 'preparing' | 'queued'`). `directDelivery()` never mutates that snapshot.
   - In `catch (error)` (`:432-439`), line `:436` checks `entry.delivery?.state !== 'accepted' && entry.delivery?.state !== 'interrupted'`, which is ALWAYS true and overwrites `'accepted'` or `'interrupted'` entries in the DM ledger with `'failed'`.
   - Fix: Track the latest recorded state (`let ledgerState = entry.delivery?.state` updated in `decorated.accepted`, `decorated.queued`, `decorated.interrupted`, `decorated.failed`, AND/OR inspect the live entry from `direct-messages.ts` before calling `directDelivery(..., 'failed', ...)`) so `'accepted'` and `'interrupted'` DM entries are NEVER overwritten by `'failed'`.

---

## 2. Verification

Create `test/seat-r6-03-direct-send-enqueue-ledger-test.mjs` in isolated temp `AEXUS_BOT_HOME`:
1. Invoke `direct.send` with `mode: 'enqueue'` on an idle session with text-only local input where `sendMessage`'s inner dispatch rejects synchronously/on first turn; assert `direct.send` returns cleanly (`status: 'queued'`) or transitions DM ledger to `'interrupted'` (NEVER `'dispatching'` / `PRIVATE_SEND_UNCERTAIN` stuck).
2. Verify `handleDirectSend` `catch` never overwrites an `'accepted'` or `'interrupted'` DM ledger entry with `'failed'` when `withPrivateSendReceipt` rejects after `decorated.accepted` or `decorated.failed` (with `queueId`).
3. Verify existing `seat-r5-05` and `direct-messages-core-test.mjs` continue passing.

Run:
```sh
npm run typecheck
node test/direct-messages-core-test.mjs
node test/seat-r5-05-direct-send-relay-worker-cleanup-test.mjs
node test/seat-r6-03-direct-send-enqueue-ledger-test.mjs
```
