# Seat 05 — Codex Native `connect()` vs `closeNativeCodexSession()` Race & Executor Cleanup (`R4-REL-02`)

- **Findings Owned**: `R4-REL-02` (**MEDIUM**)
- **Execution Mode**: Immediate 1-shot parallel execution.
- **Disjoint File Ownership**:
  - `src/main/codex-native.ts`
  - `src/main/codex-native-state.ts`
  - `src/main/codex-native-connection.ts`
  - `test/seat-r4-05-codex-connect-race-test.mjs` *(new)*
- **Read-Only Reference**: `docs/upgrade-round4/INTERFACE_CONTRACTS.md §4`

---

## 1. Root Cause & Verified Locations
1. `src/main/codex-native.ts:49-52, 86-91` + `src/main/codex-native-state.ts:25-31`:
   - `closeNativeCodexSession(id)` only deletes/closes `sessions.get(id)`. If called while `connect(binary, args)` is still awaiting `model/list` (`codex-native-connection.ts:259`), `startNativeCodexSession` / `runNativeCodexTurn` can finish `await connect(...)` and call `sessions.set(args.connectionId, session)` *after* `closeNativeCodexSession` returned, stranding an open connection.
2. `src/main/codex-native-connection.ts:73-132, 238-272` (`connect`):
   - `executor = await openCodexExecutor(...)` (`:73-76`) is opened before `spawnRemoteAgent` / `spawnEmployeeProcess` (`:105-132`) and outside the `try { ... } catch { await close(); throw error }` block (`:240-272`). If spawning fails synchronously (e.g., missing executable or invalid `cwd`), `executor` is never closed.

---

## 2. Exact Required Changes
1. **`src/main/codex-native-state.ts`**:
   - Add a `pendingSessionAborts = new Map<string, AbortController>()` (or generation/abort tracker) alongside `sessions`.
   - Export helpers `beginPendingSession(connectionId: string, externalSignal?: AbortSignal): { controller: AbortController; signal: AbortSignal; finish: () => void; isCancelled: () => boolean }`.
   - In `closeNativeCodexSession(id)`: abort and delete any `pendingSessionAborts.get(id)` entry in addition to closing `sessions.get(id)`.
2. **`src/main/codex-native.ts`**:
   - Both `runNativeCodexTurn` and `startNativeCodexSession` acquire a pending session guard via `beginPendingSession(args.connectionId, args.signal)` before `connect(...)`, pass its combined `signal` into `connect(...)`, check `if (pending.isCancelled()) { await session.close(); throw new Error('Codex session closed during startup'); }` immediately after `await connect(...)` before `sessions.set(...)`, and always call `pending.finish()` in `finally`.
3. **`src/main/codex-native-connection.ts`**:
   - Initialize `let executor: CodexExecutor | undefined` and `close()` BEFORE `openCodexExecutor(...)` (`:73`) or wrap lines `73-239` inside the `try { ... } catch (err) { await close(); throw err }` block so if `spawnRemoteAgent`/`spawnEmployeeProcess` throws synchronously, `executor?.close?.()` via `close()` always runs.
   - Ensure `abortStartup` inside `connect()` handles already-aborted `args.signal` immediately before spawning.

---

## 3. Verification
1. Write `test/seat-r4-05-codex-connect-race-test.mjs` proving:
   - Calling `closeNativeCodexSession(id)` while `connect()` is mid-handshake (waiting on `initialize` or `model/list`) aborts startup immediately, closes the child process, and leaves `sessions` clean (no stranded session registered).
   - A synchronous spawn failure (`missing-codex-binary` / invalid `cwd`) after `openCodexExecutor` cleanly invokes `executor.close()` without leaking executor handles.
2. Run:
   ```sh
   npm run typecheck
   node test/architecture-boundaries-test.mjs
   node test/seat-08-r2-codex-isolation-test.mjs
   node test/seat-r3-09-codex-split-test.mjs
   node test/seat-r4-05-codex-connect-race-test.mjs
   ```
