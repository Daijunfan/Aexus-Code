# Seat 05 — Direct Send Receipts, Relay Leak & Native Worker Timer Cleanup (`R5-REL-04`, `R5-REL-07`, `R5-REL-08a`)

- **Findings Owned**: `R5-REL-04` (**HIGH**), `R5-REL-07` (**MEDIUM-HIGH**), `R5-REL-08a` (**MEDIUM**)
- **Execution Mode**: Immediate 1-shot parallel execution.
- **Disjoint File Ownership**:
  - `src/main/server-follow.ts`
  - `src/main/private-send-receipts.ts`
  - `src/main/chats/relay-dispatch.ts`
  - `src/main/native-worker-state.ts`
  - `test/seat-r5-05-direct-send-relay-worker-cleanup-test.mjs` *(new)*
- **Read-Only Reference**: `docs/upgrade-round5/INTERFACE_CONTRACTS.md §1, §3`, `src/main/direct-messages.ts`, `src/main/sessions.ts:389`

---

## 1. Root Cause & Verified Locations
1. `src/main/server-follow.ts:349-421` (`handleDirectSend`) & `src/main/private-send-receipts.ts:65` (`R5-REL-04`):
   - **Stuck `'preparing'`**: For `mode === 'steer'`, `:396` (`if (a.images?.length || a.files?.length) throw ...`) runs outside the `try/catch` (`:398-406`), leaving the DM entry stuck in `'preparing'` until restart.
   - **Overwriting `'interrupted'` with `'failed'`**: Retrying `direct.send` with a `clientMessageId` whose prior queued attempt was cancelled/interrupted throws `PRIVATE_SEND_INTERRUPTED`, and `:418-420` unconditionally sets `directDelivery(target, entry.id, 'failed', ...)`.
   - **Ledger divergence on queued failure**: When a queued DM fails during `dispatchQueued`, `private-send-receipts.ts:65` sets `receipt.phase = 'interrupted'`, while `server-follow.ts:374` sets `delivery.state = 'failed'`.
2. `src/main/chats/relay-dispatch.ts:169-257, 624-633` (`R5-REL-07`):
   - `ctx.activeRuns.set(runId, ...)` and `ctx.runBuffers.set(runId, { status: 'running', ... })` execute before `appendRound`/`updateRound`; cleanup only happens at the end of `executeAll()`, stranding `'running'` state and `opts.signal` `'abort'` listeners if store writes throw.
3. `src/main/native-worker-state.ts:121-146, 354-394` (`R5-REL-08a`):
   - `update(id, entry, true)` and `closeEntry()` never clear `entry.timer` / `entry.saveTimer`, so a pending 1s `saveTimer` still fires after `stopWorker(id, true)` and emits `enqueueWorkerStreamingDelta` / `changed(id)`.

---

## 2. Exact Required Changes
1. **`src/main/server-follow.ts` & `src/main/private-send-receipts.ts`**:
   - In `handleDirectSend` (`server-follow.ts`):
     - Reject `mode === 'steer'` with attachments BEFORE `prepareDirectInput` (or inside the `try/catch` so `directDelivery(..., 'failed', ...)` always executes).
     - In the `withPrivateSendReceipt` `catch` block (`:418-420`), check `(error as { code?: string })?.code === 'PRIVATE_SEND_INTERRUPTED'` and transition `directDelivery` to `'interrupted'` rather than `'failed'`.
   - In `private-send-receipts.ts`:
     - **DO NOT** change `private-send-receipts.ts:65` from `'interrupted'` to `'rejected'` (`test/private-send-idempotency-core-test.mjs:47` requires `record.phase === 'interrupted'` and `PRIVATE_SEND_INTERRUPTED` when a `queued` message fails so cancelled/failed queued messages never silently replay).
     - Instead, align `src/main/server-follow.ts:372-375` (`decorated.failed`) so when `attempt.queueId` exists (the message had been queued and `private-send-receipts.ts` moved `phase` to `'interrupted'`), `directDelivery` records `'interrupted'` (matching `direct.send-status`), while pre-queue `'preparing'` failures (`phase === 'rejected'`) record `'failed'`.
2. **`src/main/chats/relay-dispatch.ts`**:
   - Wrap the post-registration `appendRound`/`updateRound` loop and `executeAll()` dispatch in `try { ... } catch (err) { ... } finally { ... }` (or ensure cleanup on early throw before `executeAll()` starts) so `ctx.activeRuns.delete(runId)`, `abort` listener removal, and terminal `runBuffers` update always run.
3. **`src/main/native-worker-state.ts`**:
   - Clear `entry.timer` and `entry.saveTimer` in both `closeEntry()` and `update(id, entry, true)` (`if (clear)`).

---

## 3. Verification
1. Create `test/seat-r5-05-direct-send-relay-worker-cleanup-test.mjs` testing:
   - `direct.send` `mode: 'steer'` with attachments never leaves DM stuck in `'preparing'`.
   - Retrying an interrupted `clientMessageId` preserves `'interrupted'` (does not overwrite with `'failed'`); queued dispatch failure yields consistent terminal state across `direct.send-status` and `direct.history`.
   - `relay-dispatch` throwing inside `appendRound`/`updateRound` cleans up `ctx.activeRuns`, `ctx.runBuffers`, and `AbortSignal` listeners.
   - `stopWorker(id, true)` clears `entry.timer` & `entry.saveTimer` so no post-stop `changed(id)` / streaming delta fires.
2. Run:
   ```sh
   npm run typecheck
   node test/chats-core-test.mjs
   node test/chats-skills-quickboard-core-test.mjs
   node test/direct-messages-core-test.mjs
   node test/private-send-idempotency-core-test.mjs
   node test/seat-10-bot-bridge-and-workers-test.mjs
   node test/seat-r5-05-direct-send-relay-worker-cleanup-test.mjs
   ```
