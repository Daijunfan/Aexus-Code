# SEAT-06: Group Delivery, Session Lifecycle, Questions & Event Routing

---

## 1. Seat Identity & Wave
- **Seat**: `06`
- **Title**: Group Delivery, Session Lifecycle, Questions & Event Routing (`sessions.ts` & `chat-groups.ts` decomposition, `CAT1-03`+`CAT1-01` crash settlement, `NN-01..05`, `CurrentTask` scrubbing)
- **Execution Wave**: **Wave 2** (Consumes Wave 1 contracts from Seat 05 `store.ts` / `readStoreReadOnly()`, Seat 07 `claude-runtime.ts` / `pi-runtime.ts` / `cline-runtime.ts` / `opencode-runtime.ts`, and Seat 08 `codex-runtime.ts`; produces scrubbed `CurrentTask` & `store:changed` / `session:*` / group delivery states consumed by Wave 3 Seats `24` and `25`.)
- **Scope Boundary**: Strictly scoped to `Aexus-Bot` (`0.58.1` on `main`). Maintain 0 runtime cycles in `test/architecture-boundaries-test.mjs` and preserve `retryableChatDelivery()` semantics.

---

## 2. Assigned Audit Findings

| Finding ID | Origin | Severity | Title | Exact Files, Symbols & Lines | Root Cause |
|---|---|---|---|---|---|
| `CAT1-03` + `CAT1-01` / `R2-GRP-01` | Round 1 Cross-Seat Regression + Round 2 Critical | **Critical** | Mid-turn engine crash locks `ChatDelivery` to non-retryable `'failed'` | `src/main/runtime.ts`:313-333; `src/main/delivery.ts`:3,7-26; `src/main/sessions.ts`:595-597,914,932-935; `src/shared/chat-groups.ts`:12 | (1) At turn start, `sessions.ts:934` stamps `{ status: 'running', sessionId, taskId, deliveredAt, readAt }` (and `runtime.ts:313` stamps `taskId` on `session:turn-start` before async `driver.send()` / `discussionUrl()` completes). (2) When the engine process crashes mid-turn, all 5 runtimes emit `session:error` *before* `host.onEnded()`. `runtime.ts:325-333` marks the delivery `'failed'` (`deliveryTerminal('failed') === true`). (3) `evictEndedSession` (`sessions.ts:595-596`) then tries to write `'interrupted'`, which `delivery.ts:7` drops! `retryableChatDelivery()` returns `false`, leaving crashed mid-turn deliveries permanently un-retryable. |
| `NN-01` / `R2-GRP-02` | Round 2 Critical | **Critical** | `evictEndedSession` reopens replacement session concurrently with unawaited `s.driver.close()` & omits `closeRemoteAgentAccess()` | `src/main/sessions.ts`:584-637 (`evictEndedSession`) vs 1059-1082 (`closeSession`) | `L617` fires `void s.driver.close().catch(()=>{})` unawaited, deletes `live.delete(id)` at `L614`, and immediately calls `void startSession({ cardId: s.cardId })` at `L619` when `pending.length > 0`. The dying session's teardown (`cline-compat.ts` `providers.json`, `agent-access/<cardId>/<engine>`, `piSessionFile`, `closeNativeCodexSession`) races with the new session initializing the exact same files/dirs. Also omits `closeRemoteAgentAccess(s.cardId)`. |
| `NN-03` / `R2-GRP-03` | Round 2 High | **High** | `acknowledgeGroupRequest` strands `pendingMessages` if `currentTask` changes before finish | `src/main/sessions.ts`:950-954,1265-1266 | `sendMessage` invokes `acknowledgeGroupRequest` unawaited. On error, `L953` only calls `finishNotice` (`dispatchQueued`) if `s.currentTask?.messageId === taskId`. If `currentTask` changed, `acknowledgeGroupRequest`'s `finally` (`L1266`) clears `state.acknowledging = false` without calling `dispatchQueued(state, sessionId)`. |
| `NN-04` / `R2-GRP-03` | Round 2 High | **High** | `chat.retry` / `chat.reassign` lack per-message concurrency serialization; `chat-questions.ts` non-atomic full-array rewrite & unbounded ledger | `src/main/chat-groups.ts`:730-801; `src/main/chat-questions.ts`:22,72,147-155 | (1) Concurrent `chat.retry` / `chat.reassign` calls read `idx.messages`, yield at `await saveChatMessagesAsync`, and overwrite each other's `deliveries`/retry state before `sending.run(message.id, ...)`. (2) `chat-questions.ts:152` reads full `messages(groupId)` and calls `saveChatMessages` to stamp `questionId`, risking clobbering concurrent delivery updates, and grows `chat-questions.json` without archival pruning using sync `fsync` on every update. |
| `CAT1-02` (minor) + `NN-05` | Round 1 Partial + Round 2 Medium | **Medium** | `steerMessage` skips liveness checks; `user-and-author` skips silently; `effectiveAgentRelayDepth` counts empty-work relays; `isIdempotentRetry` recomputes `routingNotes` | `src/main/sessions.ts`:734-744; `src/main/chat-groups.ts`:394,460; `src/main/chat-group-store.ts`:533 | (1) `steerMessage` (private chat) skips `s.ended`, `s.driver.isAlive?.()`, and `s.privateInitialization` checks. (2) `postChatMessage` skips `workTargets` silently when `employeeMessages === 'user-and-author'`, and recomputes `routingNotes` on idempotent retry from mutable state. (3) `effectiveAgentRelayDepth` counts messages where all mentions were skipped (`workTargets = []`) toward `authoredRelaysByAgent` / `incomingWaveByAgent`. |
| `R2-SEC-03` (`sessions.ts`) | Round 2 High | **High** | `sessionInfo` / `sessionSnapshot` return raw `currentTask.delegation` containing `credentialHash` & `globalGrantId` | `src/main/sessions.ts`:1167,1203 | `liveState.currentTask` is returned verbatim in `sessionInfo` and `sessionSnapshot`, exposing `delegation.credentialHash` and `delegation.globalGrantId` to callers via `session.status`, `session.info`, and `session.snapshot`. |
| `R2-CLN-06` | Round 2 Net-New | **Medium** | Oversized monoliths: `sessions.ts` (1,331 LOC) & `chat-groups.ts` (872 LOC) | `src/main/sessions.ts`:141-345,768-817; `src/main/chat-groups.ts`:628-862 | `sessions.ts` exceeds 1,300 LOC and `chat-groups.ts` exceeds 870 LOC. |
| `R2-PRF-01` (`readStore`) | Round 2 Net-New | **Low** | 4 `readStore()` calls in Seat 06 owned files | `src/main/group-access.ts` (2), `src/main/group-storage.ts` (1), `src/main/private-send-receipts.ts` (1) | Read-only employee existence/group checks clone full `Store`. |

---

## 3. Disjoint File Ownership

### Writable Files (Exclusive to Seat 06 — 28 existing + 3 decomposed modules + test)
- `src/main/chat-group-store.ts`
- `src/main/chat-groups.ts`
- `src/main/chat-questions.ts`
- `src/main/commands/chat.ts`
- `src/main/commands/engine.ts`
- `src/main/delivery.ts`
- `src/main/discussion-context.ts`
- `src/main/discussion-mcp.ts`
- `src/main/discussion-tool.ts`
- `src/main/dispatch-pool.ts`
- `src/main/group-access.ts`
- `src/main/group-collaboration.ts`
- `src/main/group-file-mutations.ts`
- `src/main/group-history.ts`
- `src/main/group-storage.ts`
- `src/main/group-visibility.ts`
- `src/main/private-send-receipts.ts`
- `src/main/reply-receipts.ts`
- `src/main/runtime.ts`
- `src/main/sessions.ts`
- `src/main/single-flight.ts`
- `src/shared/activity.ts`
- `src/shared/chat-groups.ts`
- `src/shared/chat-questions.ts`
- `src/shared/group-access.ts`
- `src/shared/group-collaboration.ts`
- `src/shared/group-history.ts`
- `src/shared/session-delta.ts`
- `src/main/session-delta-coalescer.ts` **(new — extracted from `sessions.ts:141-345`)**
- `src/main/session-commands.ts` **(new — extracted from `sessions.ts:768-817`)**
- `src/main/group-delivery-ops.ts` **(new — extracted from `chat-groups.ts:628-862`)**
- `test/seat-06-r2-group-delivery-crash-test.mjs` **(new)**

### Forbidden Neighbor Files (Do NOT Modify)
- `src/main/engines/*.ts` (Seats 07 & 08)
- `src/main/remote-agent-access.ts`, `src/main/agent-access.ts` (Seat 08)
- `src/main/store.ts`, `src/main/direct-messages.ts`, `src/main/messenger.ts` (Seat 05)
- `src/main/index.ts`, `src/main/server.ts` (Seat 03)
- `src/main/domains/employees-sessions.ts` (Seat 17)
- Existing `test/seat-01-group-delivery-test.mjs` (read-only)

---

## 4. Cross-Seat Interface Contracts

### Inbound Dependencies
1. **Seat 07 & Seat 08 (`EngineRuntime` / `EngineHost.onEnded`)**:
   - Unexpected engine termination sets `endedReason` and fires `host.onEnded(id, reason)` **without** fabricating a normal turn failure (`session:error` before `onEnded` is eliminated for unexpected crashes by Seats 07 & 08, AND Seat 06 handles both orderings defensively!).
2. **Seat 08 (`src/main/remote-agent-access.ts`)**: `closeRemoteAgentAccess(cardId)`.
3. **Seat 05 (`src/main/store.ts`)**: `readStoreReadOnly()`.

### Outbound Guarantees
1. **To Seat 03 (`server.ts`) & Seat 17 (`domains/employees-sessions.ts`) & Wave 3 Renderer (`Seat 25`)**:
   - `sessionInfo` / `sessionSnapshot` export `CurrentTask` scrubbed via `sanitizePublicCurrentTask` (never containing `delegation.credentialHash` or `delegation.globalGrantId`; internal Core logic continues reading `liveState.currentTask` privately).
   - `retryableChatDelivery(delivery)` returns `true` for any mid-turn engine crash (`'interrupted'`) and any pre-send failure (`'failed'` with no `deliveredAt`/`readAt`/`taskId`).
2. **To Seat 06 New Leaf Modules (0-cycle invariant)**:
   - `session-delta-coalescer.ts` & `session-commands.ts` & `group-delivery-ops.ts` import only shared types/leaves (`chat-group-store.ts`, `delivery.ts`, `single-flight.ts`, `shared/*`), never creating a cycle back into `sessions.ts` or `chat-groups.ts`.

---

## 5. Detailed Upgrade & Refactoring Design

### 5.1 Fix `CAT1-03` + `CAT1-01` Mid-Turn Crash Settlement (`delivery.ts`, `runtime.ts`, `sessions.ts`)
1. **Explicit Unexpected-Crash vs Explicit-Error Distinction (`delivery.ts`, `runtime.ts`, `sessions.ts`)**:
   - Preserve `INTERFACE_CONTRACTS.md §2` `nextDelivery` signature:
     ```ts
     export type DeliveryPatch = Partial<ChatDelivery> & { fromSessionEnd?: boolean }
     export function nextDelivery(
       current: ChatDelivery,
       patch: DeliveryPatch,
       onlyPending = false,
       terminalMetadata = false,
       allowCrashInterrupt = patch.fromSessionEnd === true,
     ): ChatDelivery | null
     ```
   - In `delivery.ts:7-26` (`nextDelivery`): allow `current.status === 'failed'` (as well as `'running'`) to transition to `'interrupted'` **when** `patch.status === 'interrupted'` and `(patch.fromSessionEnd === true || allowCrashInterrupt)` (stripping internal `fromSessionEnd` before assigning/persisting onto `ChatDelivery`) during an active crashed session (`evictEndedSession` / `session:closed`).
   - Even better (belt-and-suspenders alongside Seats 07/08 stopping premature `session:error`):
     - In `sessions.ts:914,932-935`: do **not** stamp `deliveredAt`/`readAt` until `s.driver.send()` succeeds AND `codex-runtime`/`claude-runtime`/`pi-runtime`/`cline-runtime`/`opencode-runtime` is ready (for `runtime.ts:313` `session:turn-start`, only stamp `taskId` if `chat` is not yet failed, and defer `deliveredAt`/`readAt` until `driver.send()` has actually dispatched or first turn-start event fires after `send()` returns).
     - If `session:error` arrives and within the same turn `evictEndedSession` / `host.onEnded` fires (`ended === true` / `process` died), `evictEndedSession` transitions `s.currentTask?.chat`, `s.steeredChats`, and `s.pendingSteeredChats` to `{ status: 'interrupted', error: errorMsg, fromSessionEnd: true }` (passing `allowCrashInterrupt = true`), overriding `'failed'` so `retryableChatDelivery(delivery) === true`!
     - Explicit turn-level rejections where the engine stays alive (`isAlive() === true`, e.g., model API error) remain `'failed'` (preserving existing `deliveryTerminal('failed')` behavior when the session stays alive).

### 5.2 Fix `NN-01` (`evictEndedSession` Close Barrier + `closeRemoteAgentAccess`) (`sessions.ts:584-637`)
1. Add module-level `const closingSessionsByCard = new Map<string, Promise<void>>()`.
2. In `evictEndedSession(id, reason)`:
   - Run all synchronous state settlement (`s.ended = true`, `s.running = false`, settle `currentTask.chat`, `steeredChats`, `pendingSteeredChats`, emit `session:closed`, `forget(id)`, `live.delete(id)`, `info.delete(id)`).
   - Wrap teardown in a tracked per-`cardId` close promise stored in `closingSessionsByCard`:
     ```ts
     const closePromise = (async () => {
       try { await Promise.race([s.driver.close(), delay(5000)]) } catch {}
       try { closeRemoteAgentAccess(s.cardId) } catch {}
     })().finally(() => {
       if (closingSessionsByCard.get(s.cardId) === closePromise) closingSessionsByCard.delete(s.cardId)
     })
     closingSessionsByCard.set(s.cardId, closePromise)
     ```
   - In `startSession({ cardId })`, `await closingSessionsByCard.get(cardId)` (bounded) **before** opening the replacement engine driver, and in `evictEndedSession`, `await closePromise` before reopening `pending` messages.

### 5.3 Fix `NN-03`, `NN-04`, `NN-05` & `R2-SEC-03` (`sessions.ts`, `chat-groups.ts`, `chat-group-store.ts`, `chat-questions.ts`)
1. **`NN-03` (`acknowledgeGroupRequest`, `sessions.ts:950-954,1265-1266`)**:
   - In `acknowledgeGroupRequest`'s `finally` block (`L1266`), always clear `state.acknowledging = false` AND schedule `queueMicrotask(() => dispatchQueued(state, sessionId))` if `state.pendingMessages?.length` and `!state.running`, guaranteeing queued messages never stall even if `currentTask` changed mid-ack.
2. **`NN-04` (`chat.retry` & `chat.reassign` + `chat-questions.ts`)**:
   - Add per-message async lock `const messageOpLock = new SingleFlight()` (or per-`messageId` tail queue) wrapping **both** the state read + `saveChatMessagesAsync` + `routeChatMessage` inside `retryChatMessage` and `reassignChatMessage` (`group-delivery-ops.ts`), preventing concurrent `retry`/`reassign` races.
   - In `chat-group-store.ts`, add `patchGroupMessageField(groupId, messageId, patchFn)` to update `message.questionId` atomically inside `chat-group-store`'s lock/index without rewriting the full array from a stale copy in `chat-questions.ts:152`.
   - In `chat-questions.ts`, cap retained resolved questions (e.g., `MAX_QUESTIONS = 500`, archiving/pruning oldest resolved questions) and switch per-update `atomicJson(..., true)` to background sync (`atomicJson(..., false)` or `history-writer` style coalescing) on non-critical status updates.
3. **`NN-05` (`steerMessage`, `routingNotes`, `effectiveAgentRelayDepth`)**:
   - In `steerMessage` (`sessions.ts:734-744`), enforce `s.ended`, `s.driver.isAlive?.() !== false`, and `!s.privateInitialization` checks matching `steerChatMessage`.
   - In `chat-groups.ts:394`: when `effectiveGroupMessagePolicy(group).employeeMessages === 'user-and-author'` drops mentioned targets, append `{ employeeId, reason: 'policy-user-and-author' }` to `routingNotes`.
   - In `chat-groups.ts:460`: persist or cache initial `routingNotes` summary on dispatch, or compute idempotent retry response without mutating/rewriting misleading skip reasons.
   - In `chat-group-store.ts:533`: skip incrementing `authoredRelaysByAgent` and `incomingWaveByAgent` when a message produced zero `'work'` deliveries (`deliveries.every(d => d.mode !== 'work')`).
4. **`R2-SEC-03` (`sessions.ts:1167, 1203`)**:
   - Add `sanitizeCurrentTaskForInfo(task?: CurrentTask)` stripping `delegation.credentialHash` and `delegation.globalGrantId` in `sessionInfo` (and therefore `sessionSnapshot`). Keep raw `liveState.currentTask` strictly internal inside `sessions.ts` / `runtime.ts`.

### 5.4 Monolith Decomposition (`sessions.ts`, `chat-groups.ts`) & `readStore()` Migration
1. **`src/main/session-delta-coalescer.ts`** (extracted from `sessions.ts:141-345`): owns `deltaStates`, `queueSessionDelta`, `flushSessionDelta`, `recordSessionDeltaFromEvent`, `getSessionDeltaRevision`. Reduces `sessions.ts` from 1,331 LOC to ~950 LOC (and further extract `session-commands.ts`).
2. **`src/main/session-commands.ts`** (extracted from `sessions.ts:768-817`): owns `runSessionCommand` and slash-command normalization.
3. **`src/main/group-delivery-ops.ts`** (extracted from `chat-groups.ts:628-862`): owns `routeChatMessage`, `sendChatMessage`, `steerChatGroupMessage`, `retryChatMessage`, `reassignChatMessage`, `recoverChatDeliveries`, reducing `chat-groups.ts` from 872 LOC to ~600 LOC.
4. Migrate all 4 `readStore()` callers in `group-access.ts` (2), `group-storage.ts` (1), and `private-send-receipts.ts` (1) to `readStoreReadOnly()`.

---

## 6. Verification Plan

1. **Existing Regression Checks** (read-only):
   ```sh
   npm run typecheck
   npm run build
   node test/seat-01-group-delivery-test.mjs
   node test/group-delivery-core-test.mjs
   node test/group-ack-lifecycle-test.mjs
   node test/group-steer-e2e-test.mjs
   node test/shared-reply-recovery-test.mjs
   node test/architecture-boundaries-test.mjs
   ```
2. **New Regression Suite (`test/seat-06-r2-group-delivery-crash-test.mjs`)**:
   - **Test 1 (`CAT1-03` + `CAT1-01` Real Crash Ordering)**: Simulate a real engine runtime emitting `session:error` *followed immediately by* `host.onEnded(sessionId)` during an active group delivery (`taskId`, `deliveredAt`, `readAt` set); assert delivery settles to `'interrupted'` (NOT locked in `'failed'`), `retryableChatDelivery(delivery) === true`, and `chat.retry` succeeds.
   - **Test 2 (`NN-01` `evictEndedSession` Close Barrier)**: Make `driver.close()` take 150ms while `pendingMessages` is non-empty; trigger `evictEndedSession`, assert `startSession` / replacement `openDriver` does NOT begin until `driver.close()` resolves and `closeRemoteAgentAccess(cardId)` has been invoked.
   - **Test 3 (`NN-03` `acknowledgeGroupRequest` Queue Drain)**: Reject `acknowledgeGroupRequest` after `s.currentTask` changed; assert `pendingMessages` still drains automatically via `dispatchQueued`.
   - **Test 4 (`NN-04` Concurrent `chat.retry` / `chat.reassign` & `chat-questions`)**: Fire concurrent `Promise.all([retryChatMessage(...), reassignChatMessage(...)])` on the same message; assert serialized execution with zero lost delivery fields. Attach a question via `chat-questions.ts` during concurrent delivery updates and assert deliveries are preserved.
   - **Test 5 (`NN-05` & `R2-SEC-03`)**: Assert `steerMessage` rejects on dead/ended/uninitialized private sessions; assert `user-and-author` skips produce `routingNotes`; assert `effectiveAgentRelayDepth` ignores all-awareness messages; assert `sessionInfo` / `sessionSnapshot` strip `delegation.credentialHash` and `delegation.globalGrantId`.
