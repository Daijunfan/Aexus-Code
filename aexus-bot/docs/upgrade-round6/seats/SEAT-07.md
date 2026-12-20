# Seat 07 — JSONL RPC `notify` / Worker Steer Safety & Scheduler DST Windowing

- **Findings**: `R6-ENG-04` (**MEDIUM**), `R6-ENG-06` (**LOW**)
- **Exact Writable Files**:
  - `src/main/engines/jsonl-rpc-client.ts`
  - `src/main/engines/worker-runtime.ts`
  - `src/main/engines/cline-runtime.ts`
  - `src/main/engines/opencode-runtime.ts`
  - `src/main/scheduler/time.ts`
  - `test/seat-r6-07-rpc-notify-worker-steer-dst-test.mjs` *(new)*
- **Read-Only**: All other source/test/config files (including `src/main/engines/pi-client.ts`, `src/main/engines/pi-runtime.ts`, `src/main/engines/claude-runtime.ts`, `test/seat-r5-06-*.mjs`).

---

## 1. Root Cause & Required Changes

### 1.1 `R6-ENG-04` — Safe `tryNotify` & Worker `steer()` Confirmation
1. `src/main/engines/jsonl-rpc-client.ts:415-418`:
   - Add `tryNotify(method: string, params?: Record<string, unknown>): boolean` (checks `!isClosed()`, delegates to `trySendRaw`, catches/returns `false` instead of throwing synchronously when stdin closed/ended). Keep `notify` unchanged for callers that explicitly expect throw on dead connection.
2. `src/main/engines/worker-runtime.ts:93, 108`, `src/main/engines/cline-runtime.ts:101`, `src/main/engines/opencode-runtime.ts:117`:
   - Use `client.tryNotify('session/cancel', ...)` inside `AbortSignal` `'abort'` listeners and `interrupt()` so closed stdin never throws synchronously out of `AbortSignal` or skips `await state.finished`.
   - Also in `worker-runtime.ts:154-156` (`openPiWorker` `interrupt`), guard `client.call('abort').catch(() => {})` on closed connection if `await state.finished` is needed, and in `openClaudeWorker` (`worker-runtime.ts:166, 170`) track `pendingSteers` / SDK echo confirmation (`user_message_uuid` / `type: 'user'`) and retract unconsumed steers from `input` (`AsyncQueue`) on turn `result` / `interrupt` / `close` (matching `claude-runtime.ts` `R5-REL-01`) so unconsumed steers cannot replay as untracked turns while `activeSend === false`.

### 1.2 `R6-ENG-06` — Fix DST Fall-Back & Spring-Forward Windowing (`src/main/scheduler/time.ts`)
1. `src/main/scheduler/time.ts:69-74` (`windowEnd`):
   - When `window.end` falls inside a DST spring-forward gap (e.g. `02:30` on `2026-03-08` in `America/New_York`), detect the gap (when `toZonedDateTime` shifted forward past `window.end` local clock) and clamp to the DST transition instant (`03:00 EDT`) rather than adding +1 hour (`03:30 EDT`).
2. `src/main/scheduler/time.ts:77-86` (`nextWindow`):
   - On DST fall-back days (`offset = 0`), also evaluate `disambiguation: 'later'` (when `disambiguation: 'earlier'` resolved `<= after` on the same local date) so a `01:30` window start after `01:16 EST` returns `01:30 EST` on the same day instead of skipping to tomorrow.

---

## 2. Verification

Create `test/seat-r6-07-rpc-notify-worker-steer-dst-test.mjs`:
1. Verify `tryNotify` returns `false` without throwing when stdin is destroyed/ended, and `AbortSignal` `cancel()` in `openAcpWorker` / `interrupt()` in `cline-runtime` & `opencode-runtime` do not throw on closed stdin.
2. Verify `openClaudeWorker.steer()` retracts/rejects unconsumed steer on turn `result` without replaying an untracked turn.
3. Verify `scheduler/time.ts` `nextWindow` on `2026-11-01` (`America/New_York` fall-back) and `windowEnd` on `2026-03-08` (`America/New_York` spring-forward gap).

Run:
```sh
npm run typecheck
node test/seat-09-pi-cline-e2e-test.mjs
node test/seat-09-r2-scheduler-monitors-test.mjs
node test/seat-r5-06-rpc-stdin-codex-abort-test.mjs
node test/seat-r6-07-rpc-notify-worker-steer-dst-test.mjs
```
