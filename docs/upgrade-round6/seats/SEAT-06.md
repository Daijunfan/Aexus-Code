# Seat 06 — Pi `onError` Hang Fix & Codex Close/Abort Escalation

- **Findings**: `R6-ENG-02` (**HIGH**), `R6-ENG-03` (**HIGH**)
- **Exact Writable Files**:
  - `src/main/engines/pi-client.ts`
  - `src/main/engines/pi-runtime.ts`
  - `src/main/codex-native-connection.ts`
  - `test/seat-r6-06-pi-onerror-codex-close-abort-test.mjs` *(new)*
- **Read-Only**: All other source/test/config files (including `src/main/engines/jsonl-rpc-client.ts`, `src/main/engines/codex-runtime.ts`, `src/main/engines/worker-runtime.ts`, `src/main/worker-processes.ts`).

---

## 1. Root Cause & Required Changes

### 1.1 `R6-ENG-02` — Wire `onError` in `piClient` & Settle `pi-runtime` (`src/main/engines/pi-client.ts`, `src/main/engines/pi-runtime.ts`)
1. In `src/main/engines/pi-client.ts:50-116` (`piClient`):
   - `createJsonlRpcClient` is constructed without an `onError` callback. If Pi emits malformed JSON (`invalidJsonMessage`) or encounters a stream `'error'` without the child immediately exiting after `prompt` RPC ack resolves, `await settled` in `pi-runtime.ts:94` hangs forever with `state.running = true`.
   - Pass `onError: error => { options.onError?.(error); options.onEvent?.({ type: 'process_error', error: error.message || String(error) }) }` into `createJsonlRpcClient` (and support optional `onError?: (error: Error) => void` on `piClient` options, staying 100% backwards-compatible with `worker-runtime.ts`).
2. In `src/main/engines/pi-runtime.ts:39-42, 77-78, 91-96`:
   - Verify `process_error` from `onEvent` settles `finish` cleanly (`settled` rejects, `state.running` clears, `host.onEnded` or turn error reports cleanly) even when `prompt` already resolved and the child hasn't exited yet.

### 1.2 `R6-ENG-03` — Harden `codex-native-connection.ts` `closeInternal` & Pre-Turn `abort()`
1. In `src/main/codex-native-connection.ts:115-134` (`closeInternal`):
   - Wrap the `spawnedChild` / `closeWorkerProcesses([activeChild], finish)` block in `try { ... } finally { requests?.clearTimers(); await closeExecutor() }` so even if `closeWorkerProcesses` throws (`worker-processes.ts:32`), `requests.clearTimers()` and `closeExecutor()` still execute and never leak timers, `WebSocketServer`, or `native_executor.py` SSH children.
2. In `src/main/codex-native-connection.ts:325-336` (`run` -> `abort` `killTimer`):
   - Change `if (args.signal.aborted && working) void close()` (`:332`) to `if (args.signal.aborted) void close()` so an abort during pre-turn RPC setup (`environment/info`, `thread/resume`, `thread/start`, `thread/read`, `thread/settings/update`, while `working === false`) still escalates via `close()` after the 2s `killTimer` grace instead of hanging up to the 30s RPC timeout.

---

## 2. Verification

Create `test/seat-r6-06-pi-onerror-codex-close-abort-test.mjs` in isolated temp `AEXUS_BOT_HOME`:
1. With a fake Pi script that acks `prompt` then prints invalid JSON (without exiting), verify `piClient` emits `process_error` and `openPi` settles `state.finished` / clears `running` instead of hanging forever.
2. Verify `codex-native-connection.ts` `closeInternal` still invokes `requests.clearTimers()` and `closeExecutor()` if `closeWorkerProcesses` rejects, and pre-turn `abort()` (`working === false`) triggers 2s `killTimer` `close()` escalation cleanly.

Run:
```sh
npm run typecheck
node test/seat-07-r2-engines-rpc-test.mjs
node test/seat-08-r2-codex-isolation-test.mjs
node test/seat-r4-05-codex-connect-race-test.mjs
node test/seat-r6-06-pi-onerror-codex-close-abort-test.mjs
```
