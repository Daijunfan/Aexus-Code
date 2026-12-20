# Seat 06 — JSONL RPC Stdin Teardown & Codex Discussion AbortSignal (`R5-REL-06b`, `R5-REL-08b`)

- **Findings Owned**: `R5-REL-06b` (**HIGH**), `R5-REL-08b` (**MEDIUM**)
- **Execution Mode**: Immediate 1-shot parallel execution.
- **Disjoint File Ownership**:
  - `src/main/engines/jsonl-rpc-client.ts`
  - `src/main/engines/pi-client.ts`
  - `src/main/engines/codex-runtime.ts`
  - `src/main/engines/codex-discussion.ts`
  - `test/seat-r5-06-rpc-stdin-codex-abort-test.mjs` *(new)*
- **Read-Only Reference**: `docs/upgrade-round5/INTERFACE_CONTRACTS.md §1, §3`, `src/main/sessions.ts`

---

## 1. Root Cause & Verified Locations
1. `src/main/engines/jsonl-rpc-client.ts:106-119, 201-204` & `src/main/engines/pi-client.ts:74-81` (`R5-REL-06b`):
   - `acpMessageHandler` (`jsonl-rpc-client.ts:112-114`) and `pi-client.ts` (`:74-81`) check `if (!helpers.isClosed())` and then invoke `helpers.sendRaw(...)` inside async `.then(...)` and `.catch(...)` callbacks.
   - `sendRaw` (`jsonl-rpc-client.ts:201-204`) throws synchronously if `child.stdin.destroyed` or `child.stdin.writableEnded` becomes `true` before `closed` flips (or if `child.stdin.write` throws). A throw inside `.then` enters `.catch`, where `helpers.sendRaw(...)` throws again synchronously, emitting an unhandled Promise rejection.
2. `src/main/engines/codex-runtime.ts:350-359` & `src/main/engines/codex-discussion.ts:16-125` (`R5-REL-08b`):
   - `codex-runtime.ts` `driver.close()` awaits `s.finished` before calling `closeDiscussion()`.
   - `openCodexDiscussion` (`codex-discussion.ts:16-125`) does not accept an `AbortSignal` while spawning Python `agent_process.py gateway` (up to 20s timeout at `:104`), blocking `close()` past `SESSION_CLOSE_TIMEOUT_MS` (5s) and leaving the gateway child + MCP HTTP server alive until 20s expires.

---

## 2. Exact Required Changes
1. **`src/main/engines/jsonl-rpc-client.ts` & `src/main/engines/pi-client.ts`**:
   - Expose a safe non-throwing helper or guard in `jsonl-rpc-client.ts` (e.g. `trySendRaw` or checking `!helpers.isClosed()` + `try { helpers.sendRaw(...) } catch {}` in async RPC reply `.then`/`.catch` callbacks across `acpMessageHandler` and `pi-client.ts:74-81`), and update `isClosed()` / `sendRaw()` so `closed || !child.stdin?.writable || child.stdin.destroyed || child.stdin.writableEnded` is reflected consistently without unhandled rejections during teardown.
2. **`src/main/engines/codex-discussion.ts` & `src/main/engines/codex-runtime.ts`**:
   - Add optional `signal?: AbortSignal` parameter to `openCodexDiscussion(state, signal?)` (`codex-discussion.ts:16`). On abort (or if already aborted), immediately terminate `tunnel` (`terminateTree`) and close `mcp`, rejecting cleanly.
   - In `codex-runtime.ts`, pass a session-close `AbortController.signal` into `openCodexDiscussion` and abort/close the discussion handle immediately inside `driver.close()` (rather than waiting for the 20s gateway timeout behind `s.finished`).

---

## 3. Verification
1. Create `test/seat-r5-06-rpc-stdin-codex-abort-test.mjs` verifying:
   - `acpMessageHandler` and `pi-client` async reply callbacks never emit `unhandledRejection` when `child.stdin` becomes `destroyed` / `writableEnded` before `close` completes.
   - Aborting `openCodexDiscussion` mid-startup (simulated hanging Python gateway) terminates quickly (<1s, NOT 20s) and closes both child process and MCP HTTP server cleanly.
2. Run:
   ```sh
   npm run typecheck
   node test/seat-08-r2-codex-isolation-test.mjs
   node test/seat-r3-09-codex-split-test.mjs
   node test/seat-r4-05-codex-connect-race-test.mjs
   node test/seat-r5-06-rpc-stdin-codex-abort-test.mjs
   ```
