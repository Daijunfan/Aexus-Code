# SEAT-01: Core Group Delivery, Session Lifecycle & Event Routing

---

## 1. Seat Identity & Wave
- **Seat**: `01`
- **Title**: Core Group Delivery, Session Lifecycle & Event Routing
- **Execution Wave**: **Wave 2** (Consumes Wave 1 contracts from Seat 09 `EngineHost.onEnded` / `EngineDriver.steer` and Seat 06 `StoreChanges` / `store.ts`; emits `store:changed` delta & group delivery receipts consumed by Wave 3 Seat 13).
- **Scope Boundary**: Strictly scoped to upgrading and fixing `Aexus-Bot` itself; do not introduce external project or cross-product view integrations.

---

## 2. Assigned Audit Findings

| Finding ID | Title | Exact Files, Symbols & Lines | Root Cause |
|---|---|---|---|
| `CAT1-01` | Premature `deliveredAt`/`readAt` blocks `chat.retry` | `src/main/sessions.ts` (`sendMessage`:848-878, `dispatchQueued`:586); `src/shared/chat-groups.ts` (`retryableChatDelivery`:12) | Direct single-turn work dispatch stamps `{ status: 'running', sessionId, taskId, deliveredAt: now, readAt: now }` *before* calling `continueDelivery()` / `s.driver.send()`. If `validateDelegation()`, `chatAcknowledgmentPolicy()`, or `s.driver.send()` throws, `dispatchQueued` sets `status: 'failed'`, yet `retryableChatDelivery()` returns `false` because `taskId`, `deliveredAt`, and `readAt` are already populated. |
| `CAT1-02` | `steerChatMessage` turn-completion race drops queued messages & falsely marks `completed` | `src/main/sessions.ts` (`steerChatMessage`:626-671); `src/main/chat-groups.ts`:673-675; `src/main/delivery.ts`:56-61; `src/main/runtime.ts`:309-317 | `steerChatMessage` splices `removedEntry` out of `pendingMessages` *before* `s.driver.steer()` resolves. If the active turn ends while `steer()` is in flight or `steer()` fails/drops input, `stillSameTurn` becomes `false` and `sessions.ts:668` defaults to `{ status: 'completed' }` even when the steered prompt never ran. In `runtime.ts:316`, `session:turn-end` settles `state.steeredChats` without accounting for in-flight `pendingSteeredChats`. |
| `CAT1-03` | `evictEndedSession` leaves active/steered/queued deliveries stuck `running`/`queued` | `src/main/sessions.ts` (`evictEndedSession`:548-580 vs `closeSession`:985-990); `src/main/runtime.ts`:305,315-316 | `evictEndedSession` deletes `live.delete(id)` at line 560 *before* calling `emit('session:closed', ...)`, so `runtime.ts:305` gets `getLive(id) === undefined` and skips settling `state.currentTask.chat` and `state.steeredChats`. Additionally, `evictEndedSession` does not settle `currentTask.chat` / `steeredChats` / `pendingSteeredChats` like `closeSession` does. |
| `CAT1-04` | `effectiveAgentRelayDepth` counts all trailing parallel agent turns | `src/main/chat-group-store.ts` (`effectiveAgentRelayDepth`:442-463); `src/main/chat-groups.ts`:366,376-387 | `effectiveAgentRelayDepth` increments `trailingAgentTurns` for *every* agent work/mention message in the topic since the last operator message. When 3+ employees reply in parallel to one human message, `trailingAgentTurns >= MAX_AGENT_RELAY_DEPTH (3)` silently empties `workTargets = []` for subsequent `@mentions` with no diagnostic. |
| `CAT1-05` | Silent exclusion of muted/unready/cross-authority `@mentions` | `src/main/chat-groups.ts` (`postChatMessage`:377-386) | Filtering out self-mentions, muted recipients, unready employees, or cross-authority managers converts them to `awareness` without returning skipped-target reasons. |
| `CAT1-15` | `recoverChatDeliveries` bypasses `reconcileGroupUnread` | `src/main/chat-groups.ts` (`recoverChatDeliveries`:762-783, specifically L775-780) | Startup recovery updates `group.lastIncomingSequence` directly without calling `reconcileGroupUnread(group, nextAll)`, leaving `group.topicIncoming` desynchronized after restarts/crashes. |
| `CAT4-06` (group) | Group catalog full clone/rewrite & $O(G \times S)$ projections | `src/main/chat-group-store.ts` (`catalog`:44, `advanceGroupRead`:26-32); `src/main/chat-groups.ts` (`project`:46-59, `listChatGroups`:68-81) | `listChatGroups` calls `project(group)` for each group, scanning `store.sessions` on every group ($O(G \times S)$). `advanceGroupRead` and `mutateGroup` clone the entire `groups.json` catalog via `catalog()` and re-serialize all groups synchronously/per-mutation. |
| `CAT4-09` (runtime) | `store:changed` full-store broadcast storm | `src/main/runtime.ts`:373-403 (specifically L381, L396) | `runtime.ts` emits `broadcast('store:changed', { ...store, changes })`, spreading and cloning the entire `Store` object (`sessions`, `preferences`, `access`, etc.) onto the Core event bus on every store mutation. |

---

## 3. Disjoint File Ownership

### Writable Files (Exclusive to Seat 01)
- `src/main/sessions.ts`
- `src/main/delivery.ts`
- `src/main/runtime.ts`
- `src/main/chat-groups.ts`
- `src/main/chat-group-store.ts`
- `src/main/chat-questions.ts`
- `src/main/group-access.ts`
- `src/main/group-collaboration.ts`
- `src/main/group-file-mutations.ts`
- `src/main/group-history.ts`
- `src/main/group-storage.ts`
- `src/main/group-visibility.ts`
- `src/main/commands/chat.ts`
- `src/main/commands/engine.ts`
- `src/main/discussion-context.ts`
- `src/main/discussion-mcp.ts`
- `src/main/discussion-tool.ts`
- `src/main/dispatch-pool.ts`
- `src/main/single-flight.ts`
- `src/main/reply-receipts.ts`
- `src/main/private-send-receipts.ts`
- `src/shared/chat-groups.ts`
- `src/shared/group-access.ts`
- `src/shared/group-collaboration.ts`
- `src/shared/group-history.ts`
- `src/shared/chat-questions.ts`
- `src/shared/activity.ts`
- `src/shared/session-delta.ts`
- **New regression tests**: `test/seat-01-*.mjs`

### Forbidden Neighbor Files (Do NOT Modify)
- `src/main/engines/*.ts` (Seat 09)
- `src/main/store.ts`, `src/main/atomic-file.ts`, `src/main/direct-messages.ts`, `src/main/messenger.ts`, `src/shared/store-changes.ts` (Seat 06)
- `src/main/authorization.ts`, `src/main/domains/shared-helpers.ts` (Seat 02)
- `src/main/index.ts`, `src/main/server.ts`, `src/main/web/server.ts` (Seat 03)
- `src/renderer/**` (Seats 13/14)
- Existing `test/*.mjs` files (read-only)

---

## 4. Cross-Seat Interface Contracts

### Inbound Dependencies
1. **Seat 09 (`EngineHost.onEnded` & `EngineDriver.steer`)**:
   - All engine runtimes invoke `host.onEnded(sessionId, reason?)` when an engine process/stream ends unexpectedly.
   - `EngineDriver.steer(text)` rejects when the turn is closing/ended or session is dead.
2. **Seat 06 (`store.ts` & `shared/store-changes.ts`)**:
   - `onStoreChange((store, changes) => ...)` passes a `Readonly<Store>` snapshot and `StoreChanges`.
   - `employeeIndex()` (`src/main/employee-index.ts`) provides O(1) employee lookup by ID.

### Outbound Guarantees
1. **To Seat 03 (`index.ts`, `web/server.ts`) & Seat 13 (`appStore.ts`)**:
   - `runtime.ts` emits `store:changed` with `{ revision: store.revision ?? 0, changes, ...(resync ? { resync: true } : {}) }` ONLY (never `{ ...store, ... }`).
2. **To Seat 13 (`MessageReceipt.tsx`)**:
   - `retryableChatDelivery(delivery)` remains `delivery.status === 'interrupted' || (delivery.status === 'failed' && delivery.taskId === undefined && delivery.deliveredAt === undefined && delivery.readAt === undefined)`, and `sessions.ts` guarantees pre-send failures never stamp `taskId`/`deliveredAt`/`readAt`.

---

## 5. Detailed Upgrade & Refactoring Design

### 5.1 Fix `CAT1-01` — Receipt Stamping Order in `sessions.ts` (`sendMessage`)
1. In `src/main/sessions.ts:848-878`:
   - Remove the premature `updateChatDelivery(s.cardId, chat, { status: 'running', sessionId, taskId, deliveredAt: now, readAt: now })` call at lines 874-875 *before* `continueDelivery()`.
   - Instead, before `continueDelivery()`, update only `{ status: 'running', sessionId }` (NO `taskId`, NO `deliveredAt`, NO `readAt` yet).
   - Inside `continueDelivery()` (line 850): for direct single-turn work (`policy.mode === 'work'`), allow proceeding without requiring `policy.acknowledged === true` beforehand (keeping the guard only for `policy.mode === 'awareness'` or legacy two-turn paths).
   - Immediately **after** `s.driver.send(prepared.text, images, taskId)` succeeds (after line 860, before `privateSend?.accepted`), stamp `const now = Date.now(); updateChatDelivery(s.cardId, chat, { status: 'running', sessionId, taskId, deliveredAt: now, readAt: now })` (when `chat && !notice`).
   - If `continueDelivery()` or `s.driver.send()` throws, `taskId` is cleared from `s.currentTask` (reset `s.currentTask = undefined`), and `dispatchQueued` marks `{ status: 'failed', error }`, leaving `taskId`, `deliveredAt`, and `readAt` `undefined` so `retryableChatDelivery()` returns `true` and `chat.retry` succeeds!

### 5.2 Fix `CAT1-02` — Atomic `steerChatMessage` & Turn-End Race (`sessions.ts`, `runtime.ts`)
1. In `src/main/sessions.ts:626-671`:
   - Do **not** splice `removedEntry` permanently before `s.driver.steer()` succeeds. Instead:
     - Locate `queuedIndex` in `s.pendingMessages`, mark the entry in-place as `steeringInProgress` (or hold `removedEntry` while keeping `s.steeringInFlight++` and tracking `{ chat, entry: removedEntry, originalIndex: queuedIndex }` in `s.pendingSteeredChats`).
     - If `s.driver.steer(prepared.text)` throws: restore `removedEntry` at `Math.min(queuedIndex, queue.length)` if it was removed (or clear `steeringInProgress`), `rememberMeta`, and rethrow.
     - Wait: what if `session:turn-end` fires *while* `await s.driver.steer(...)` is awaiting?
       - If `s.driver.steer()` **resolves**, check `stillSameTurn = live.get(id) === s && s.running && s.currentTask?.messageId === expectedTaskId`.
       - If `stillSameTurn` is `true`, push `chat` to `s.steeredChats` and return `{ sessionId: id, taskId: expectedTaskId }` (delivery becomes `'running'`).
       - If `stillSameTurn` is `false` AND `s.lastTurnOutcome?.taskId === expectedTaskId`: ONLY trust `s.lastTurnOutcome` if the engine accepted the steer before turn end; otherwise, if `s.lastTurnOutcome` is missing or the turn had already ended before injection, return `settled: { status: 'failed', error: 'Turn ended before steered message could be injected' }` (or re-enqueue `removedEntry` so it runs cleanly on the next turn rather than silently dropping it!). Never fabricate `{ status: 'completed' }` as a fallback when `s.lastTurnOutcome` is absent!
2. In `src/main/runtime.ts:309-317`:
   - When `session:turn-end` / `session:error` / `session:interrupted` / `session:closed` / `session:end` fires, settle `state.steeredChats` with `deliveryPatch`, AND if `state.pendingSteeredChats?.length` is non-empty, record that `expectedTaskId` ended (`s.lastTurnOutcome`) so `steerChatMessage` knows the exact outcome once `driver.steer()` resolves/rejects.

### 5.3 Fix `CAT1-03` — `evictEndedSession` Settlement Before `live.delete` (`sessions.ts`, `runtime.ts`)
1. In `src/main/sessions.ts:548-580` (`evictEndedSession`):
   - Set `s.ended = true; s.running = false`.
   - **Before** `live.delete(id)`:
     - If `s.acknowledging`, notify `privateTurns.get(id)?.('session:end', { sessionId: id })`.
     - Settle `s.currentTask?.chat` with `{ status: 'interrupted', error: 'Employee session connection ended' }` (and record `s.lastTurnOutcome`).
     - Settle every `steeredChat` in `s.steeredChats ?? []` with `{ status: 'interrupted', error: 'Employee session connection ended' }`. Clear `s.steeredChats` and `s.pendingSteeredChats`.
     - Interrupt `s.privateSend` if active.
     - Emit `emit('session:closed', { sessionId: id, cardId: s.cardId })` (or emit `session:end` + `session:closed` while `live.get(id)` is still present so `runtime.ts` resolves `cardId` and `endReplyTurn`), **then** call `forget(id)`, `live.delete(id)`, `nativeInputs.delete(id)`, `info.delete(id)`.
   - For `pending` (`pendingMessages`), keep the existing reopen-and-requeue logic, ensuring failures mark `updateChatDelivery(s.cardId, entry.chat, { status: 'failed', error })` cleanly.

### 5.4 Fix `CAT1-04` — Causal Wave Relay Depth (`chat-group-store.ts`, `chat-groups.ts`)
1. In `src/main/chat-group-store.ts:442-463` (`effectiveAgentRelayDepth`):
   - Distinguish **parallel sibling replies to the same operator/parent message** from **sequential agent-to-agent relay hops**:
     - Keep `replyChainDepth = computeAgentRelayDepth(idx.byId, replyTo, crossReply)`.
     - For `trailingAgentTurns` when `replyTo` is omitted or points to an operator message: count distinct **relay waves / causal hops** (e.g., group messages sharing the same `replyTo` or triggered within the same operator-root turn count as 1 wave, NOT $N$ parallel replies), OR count unique `author.employeeId` chain hops only when an agent mentions/relays to *another* agent without an intervening operator turn.
     - Ensure 5 employees replying in parallel to 1 operator message have `effectiveAgentRelayDepth === 1`, while `A -> B -> C -> D` agent-to-agent relay stops at `MAX_AGENT_RELAY_DEPTH = 3`.
2. In `src/main/chat-groups.ts:366-389`:
   - Track skipped `workTargets` with explicit reasons (`'relay-depth-exceeded' | 'self-mention' | 'muted' | 'not-ready' | 'cross-authority'`) and attach non-breaking diagnostic metadata (`routingNotes?: Array<{ employeeId: string; reason: string }>`) to the returned `postChatMessage` response (`CAT1-05`) **without** persisting `routingNotes` onto the on-disk `ChatMessage` schema or breaking existing `chat.post` output expectations.

### 5.5 Fix `CAT1-15` — `recoverChatDeliveries` Unread Reconciliation (`chat-groups.ts`)
1. In `src/main/chat-groups.ts:762-783`:
   - After computing `nextAll`, call `reconcileGroupUnread(group, nextAll)` (from `chat-group-store.ts`) whenever `nextAll.length > 0` or `group.topicIncoming` differs from reconciled state, and persist `indexChanged = true` when `topicIncoming`, `readSequence`, `lastIncomingSequence`, or `lastMessage` changed.

### 5.6 Fix `CAT4-06` (Group) & `CAT4-09` (Runtime) — Group Projection & Delta `store:changed`
1. In `src/main/chat-groups.ts:46-81`:
   - In `listChatGroups`, build `cardById = new Map(store.sessions.filter(c => !c.deleting).map(c => [c.id, c]))` **once** and pass it into `project(group, topicId, store, cardById)`, turning $O(G \times S)$ into $O(G + S)$!
   - In `chat-group-store.ts`, use `catalogReadOnly()` for read-only lookups (`advanceGroupRead` early-exit check before cloning `catalog()`).
2. In `src/main/runtime.ts:373-403`:
   - Change `broadcast('store:changed', { ...store, changes })` at lines 381 and 396 to:
     ```ts
     broadcast('store:changed', { revision: next.store.revision ?? 0, changes: next.changes })
     ```
     (and `pendingStoreEvent` stores `{ revision: store.revision ?? 0, changes }` instead of retaining full `Store` objects).

---

## 6. Verification Plan

1. **Existing Core Regression Tests** (read-only):
   ```sh
   npm run typecheck
   npm run build
   node test/group-delivery-core-test.mjs
   node test/group-ack-lifecycle-test.mjs
   node test/group-steer-e2e-test.mjs
   node test/shared-reply-recovery-test.mjs
   node test/group-collaboration-core-test.mjs
   node test/architecture-boundaries-test.mjs
   ```
2. **Required New Regression Tests** (`test/seat-01-group-delivery-test.mjs`):
   - `CAT1-01`: Force `driver.send()` / `validateDelegation()` to throw on first dispatch; assert delivery ends in `status: 'failed'` with `taskId === undefined`, `deliveredAt === undefined`, `readAt === undefined`, `retryableChatDelivery(delivery) === true`, and `chat.retry` succeeds on retry.
   - `CAT1-02`: Simulate `session:turn-end` racing `steerChatMessage` while `driver.steer()` is in flight or rejects; assert queued entry is preserved on reject and never falsely stamped `completed` when steer did not inject.
   - `CAT1-03`: Trigger `host.onEnded(sessionId)` during an active group turn + steered chat; assert deliveries settle immediately to `interrupted` instead of remaining `running`/`queued`.
   - `CAT1-04` & `CAT1-05`: Post operator message to 5 employees who all reply in parallel, then `@mention` a 6th employee -> assert `effectiveAgentRelayDepth < 3` and work delivery succeeds; verify `routingNotes` reports muted/unready/cross-authority skips.
   - `CAT1-15`: Crash/restart recovery with unread multi-topic messages -> `recoverChatDeliveries()` reconciles `topicIncoming` accurately.
   - `CAT4-09`: Assert `store:changed` emitted by `startRuntime` carries `{ revision, changes }` without `sessions` / `access` / `preferences` payload bloat.
