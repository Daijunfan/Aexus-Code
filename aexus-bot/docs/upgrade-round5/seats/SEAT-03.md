# Seat 03 — Claude `steer()` Confirmation & `currentTask` Lifecycle (`R5-REL-01`, `R5-REL-03`, `R5-REL-06a`)

- **Findings Owned**: `R5-REL-01` (**CRITICAL**), `R5-REL-03` (**HIGH**), `R5-REL-06a` (**HIGH**)
- **Execution Mode**: Immediate 1-shot parallel execution.
- **Disjoint File Ownership**:
  - `src/main/engines/claude-runtime.ts`
  - `src/main/sessions.ts`
  - `src/main/runtime.ts`
  - `test/seat-r5-03-claude-steer-task-lifecycle-test.mjs` *(new)*
- **Read-Only Reference**: `docs/upgrade-round5/INTERFACE_CONTRACTS.md §1, §3`, `src/main/delivery.ts:9`, `src/main/session-commands.ts:364, 519`

---

## 1. Root Cause & Verified Locations
1. `src/main/engines/claude-runtime.ts:59-68, 235-292, 313-323, 409-430`, `src/main/sessions.ts:446-487`, `src/main/runtime.ts:324-366` (`R5-REL-01`):
   - `claude-runtime.ts:415-429` pushes `steerItem` to `pendingSteers` and `s.input`, then on the next `setImmediate` deletes `steerItem` from `pendingSteers` (`:420`) and resolves `steer()` (`:427`) before the CLI pulls `steerItem` from stdin or echoes `user_message_uuid`.
   - If the active turn's `result` arrives first, `rejectUnconsumedSteers` sees an empty `pendingSteers`, `runtime.ts:356-360` marks the steered group message `completed` even though the model never ran it, and `steerItem` stays in `s.input` (`AsyncQueue`), later executing as an untracked orphaned turn with `running === false`.
   - Also `runtime.ts:334-340, 357-365` settles `state.steeredChats` and `state.lastFailedSteeredChats`, but never settles `state.pendingSteeredChats` if a turn fails/ends while `steerChatMessage` awaits `steer()`.
2. `src/main/sessions.ts:327-347, 575, 608-649` & `src/main/runtime.ts:341-369, 394-396` (`R5-REL-03`):
   - `s.currentTask` is never cleared on normal `session:turn-end`, `session:result`, `session:error`, or `session:interrupted`. When an idle child crashes within `CRASH_OUTCOME_WINDOW_MS` (10s) after a `'failed'` turn, `evictEndedSession` (`sessions.ts:332-342`) sees stale `activeTaskId` and overwrites `'failed'` group delivery with `'interrupted'`.
   - `sessions.ts:575` assigns `s.currentTask = { ... }` *after* `runSessionCommand` already emitted `session:turn-end` (`session-commands.ts:364`), leaving a phantom `currentTask` on an idle session.
3. `src/main/engines/claude-runtime.ts:194-378` (`R5-REL-06a`):
   - `state.finished` wraps the `while (true)` loop in `try { ... } finally { ... }` with no outer `catch`. Exceptions in `createClaudeQuery(...)` (`:318, 331, 343`) or inline fallback prep (`:337, 348`) produce unhandled Promise rejections and `host.onEnded` receives `failure = undefined` when `!wasRunning`.

---

## 2. Exact Required Changes
1. **`src/main/engines/claude-runtime.ts`**:
   - Keep `steerItem` tracked until pulled/consumed by the SDK iterator and confirmed (do NOT delete from `pendingSteers` and resolve in a blind `setImmediate`). If the active turn ends (`result` / turn-end / close) before `steerItem` is consumed:
     - Remove unpulled `steerItem` from `s.input` (`AsyncQueue`) so it never replays as an orphaned turn.
     - Reject the `steer()` promise in `rejectUnconsumedSteers(STEER_TURN_ENDED_MSG)` so `steerChatMessage` knows the active turn ended before injection.
   - Add an outer `catch` on `state.finished` (`:194-378`) capturing startup/reconnect errors, passing normalized `failure` to `host.onEnded`, and preventing unhandled Promise rejections.
2. **`src/main/sessions.ts` & `src/main/runtime.ts`**:
   - **CRITICAL ordering (`runtime.ts:368-396`)**: `runtime.ts` reads `state.currentTask` at `:342`, `:356`, `:368` (`notifySessionSchedule`), `:394` (`publishReply`), and `:395` (`endReplyTurn`). Clear `s.currentTask = undefined` and `rememberMeta(id, { currentTask: undefined })` ONLY AFTER lines `:368`, `:394`, and `:395` run (guarded by matching `taskId` so a concurrently started task is never cleared).
   - Remove the post-completion phantom `s.currentTask = { ... }` assignment in `sessions.ts:575` when `runSessionCommand` returns `true`.
   - Settle `state.pendingSteeredChats` alongside `steeredChats` in `runtime.ts` when a turn fails/ends/interrupts while `steerChatMessage` is awaiting `driver.steer(...)`.

---

## 3. Verification
1. Create `test/seat-r5-03-claude-steer-task-lifecycle-test.mjs` testing with deterministic mock Claude SDK / driver fixtures:
   - Steer injected right before active turn `result` rejects `steer()` cleanly, removes the unconsumed item from `s.input` (no orphaned turn on next pull), and does NOT falsely mark the steered group message `completed`.
   - Normal `session:turn-end` / `session:error` / `session:interrupted` preserves `notifySessionSchedule`, `publishReply`, and `endReplyTurn` `taskId`, then clears `s.currentTask`; subsequent idle child exit within 10s does NOT overwrite `'failed'` delivery with `'interrupted'`.
   - Synchronous slash command completion (`runSessionCommand` returning `true`) leaves `s.currentTask === undefined`.
   - `createClaudeQuery` / fallback throw inside `state.finished` does not emit an unhandled rejection.
2. Run:
   ```sh
   npm run typecheck
   node test/architecture-boundaries-test.mjs
   node test/seat-01-group-delivery-test.mjs
   node test/seat-06-r2-group-delivery-crash-test.mjs
   node test/seat-09-r2-scheduler-monitors-test.mjs
   node test/seat-r5-03-claude-steer-task-lifecycle-test.mjs
   ```
