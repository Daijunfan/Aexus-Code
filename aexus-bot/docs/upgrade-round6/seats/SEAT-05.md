# Seat 05 — Codex Crashed Background Turn & Idle `session:end` Steer Outcome Preservation

- **Findings**: `R6-ENG-01` (**HIGH**), `R6-ENG-05` (**MEDIUM**)
- **Exact Writable Files**:
  - `src/main/engines/codex-runtime.ts`
  - `src/main/runtime.ts`
  - `test/seat-r6-05-codex-crash-and-steer-outcome-test.mjs` *(new)*
- **Read-Only**: All other source/test/config files (including `src/main/codex-native-connection.ts`, `src/main/engines/claude-runtime.ts`, `src/main/sessions.ts`, `src/main/delivery.ts`, `test/seat-r5-03-*.mjs`).

---

## 1. Root Cause & Required Changes

### 1.1 `R6-ENG-01` — Prevent Crashed Codex Background Turn From Emitting `'session:turn-end'` (`src/main/engines/codex-runtime.ts`)
1. In `src/main/engines/codex-runtime.ts:206-221` (`pumpCodex` `onEvent` `ev.kind === 'background-turn'`):
   - Currently line `:210` emits `'session:turn-end'` unconditionally whenever `!ev.busy`, BEFORE checking `if (!isClosing() && !hasNativeCodexSession(sessionId))` at `:212`.
   - When the Codex child crashes during a background turn, `codex-native-connection.ts:249` emits `{ kind: 'background-turn', busy: false }`, so `codex-runtime.ts` marks the active group delivery `'completed'` (`delivery.ts:9` forbids overriding `'completed'`) before calling `host.onEnded?.(sessionId, 'Codex connection ended unexpectedly')`.
   - Fix: When `!ev.busy`, check `if (!isClosing() && !hasNativeCodexSession(sessionId))` **first**! Set `s.running = false`, `rememberMeta(sessionId, { busy: false })`, `s.ended = true`, `cancelApprovals(sessionId)`, `void closeDiscussion()`, and invoke `host.onEnded?.(sessionId, 'Codex connection ended unexpectedly')` **without** emitting `'session:turn-end'`. Only emit `'session:turn-end'` and call `dispatchQueued(s, sessionId)` when the session is still alive or cleanly closing.

### 1.2 `R6-ENG-05` — Preserve `lastFailedSteeredChats` on Clean Idle `session:end` (`src/main/runtime.ts`)
1. In `src/main/runtime.ts:414-417`:
   - `sessions.ts:358` already gates `lastFailedSteeredChats` override in `evictEndedSession` on `wasActiveOrRecentCrash`, whereas `runtime.ts:414-417` unconditionally overwrites `'failed'` steered group deliveries with `'interrupted'` on ANY `sessionDead && status === 'interrupted'` — including a clean idle Claude exit (`normalEnd = true`, `claude-runtime.ts:386` emitting `'session:end'`).
   - Fix: Gate the `lastFailedSteeredChats` update inside `runtime.ts:414-417` on active/recent-crash (e.g., `const activeOrRecentCrash = Boolean(state.running || state.acknowledging || (taskId && (!state.lastTurnOutcome || (state.lastTurnOutcome.taskId === taskId && state.lastTurnOutcome.status !== 'completed' && Date.now() - (state.lastTurnOutcome.at ?? 0) < 10_000))))` — or check `channel !== 'session:end' || activeOrRecentCrash`), and when not `activeOrRecentCrash`, clear `state.lastFailedSteeredChats = undefined` WITHOUT overwriting `'failed'` deliveries to `'interrupted'`.

---

## 2. Verification

Create `test/seat-r6-05-codex-crash-and-steer-outcome-test.mjs` in isolated temp `AEXUS_BOT_HOME`:
1. Trigger a Codex background turn (`ev.kind === 'background-turn', busy: true`) with an active group `currentTask.chat`, then simulate unexpected native exit (`background-turn { busy: false }` while `!hasNativeCodexSession`); verify `session:turn-end` is NOT emitted and group delivery transitions to `'interrupted'` (never `'completed'`).
2. Trigger a failed Claude turn with steered group chats (`session:result { success: false }` -> `'failed'`, followed by `session:turn-end` clearing `currentTask`), wait past idle / clear active turn, then emit clean `'session:end'`; verify steered group delivery remains `'failed'` (NOT overwritten with `'interrupted'`).

Run:
```sh
npm run typecheck
node test/seat-01-group-delivery-test.mjs
node test/seat-06-r2-group-delivery-crash-test.mjs
node test/seat-r5-03-claude-steer-task-lifecycle-test.mjs
node test/seat-r6-05-codex-crash-and-steer-outcome-test.mjs
```
