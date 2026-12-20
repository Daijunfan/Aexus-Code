# SEAT-09: Main `codex-native.ts` (`1,026` -> `<= 600` LOC) Monolith Split

---

## 1. Seat Identity & Wave
- **Seat**: `09`
- **Title**: Main `codex-native.ts` (`1,026` -> `<= 600` LOC) Monolith Split
- **Execution Wave**: **Wave 1** (Independent main-process engine transport refactor; zero upstream seat dependencies.)
- **Scope Boundary**: Strictly scoped to `Aexus-Bot` (`0.58.1` on `main`). Zero `Aexus-Code` or `Work`/`Build` integration. Do NOT edit `src/main/engines/codex-runtime.ts`, `src/main/protocol-lines.ts`, `src/main/agent-access.ts`, or `src/main/remote-agent-access.ts`.

---

## 2. Assigned Audit Findings

| Finding ID | Origin | Severity | Title | Exact Files, Symbols & Lines | Root Cause |
|---|---|---|---|---|---|
| `R3-BLT-01` (`codex-native.ts`) | Round 2 Residual Bloat | **High** | `src/main/codex-native.ts` remains **1,026 LOC** monolith mixing session state registry, JSON-RPC request/turn lifecycle, protocol line/event dispatch, and process spawning/teardown | `src/main/codex-native.ts:1-1026` (`nativeExecutionConfig`, `hasNativeCodexSession`, `nativeCodexBusy`, `nativeCodexPid`, `onNativeCodexExit`, `closeNativeCodexSession`, `nativeCodexRequest`, `forkNativeCodexWorker`, `runNativeCodexTurn`, `startNativeCodexSession`, `connect`) | Round 2 `SEAT-08` added `onNativeCodexExit`, `protocolLines`, `createJsonlRequestMap`, and `closeWorkerProcesses` inside `codex-native.ts` without splitting the 775-line `connect()` closure (`lines 251-1026`) and session registry into cohesive modules (`<= 600` LOC). |

---

## 3. Disjoint File Ownership

### Writable Files (Exclusive to Seat 09 — 1 existing + 4 new submodules + 1 new test)
- `src/main/codex-native.ts` (refactored to `<= 140` LOC entry & barrel)
- `src/main/codex-native-types.ts` **(new, ~95 LOC)**
- `src/main/codex-native-state.ts` **(new, ~160 LOC)**
- `src/main/codex-native-events.ts` **(new, ~290 LOC)**
- `src/main/codex-native-connection.ts` **(new, ~480 LOC)**
- `test/seat-r3-09-codex-split-test.mjs` **(new)**

### Forbidden Neighbor Files (Do NOT Modify)
- `src/main/protocol-lines.ts`, `src/main/exec.ts`, `src/main/codex.ts`, `src/main/codex-process.ts`, `src/main/codex-executor.ts`, `src/main/worker-processes.ts`, `src/main/native-sessions.ts`, `src/main/native-workers.ts`
- `src/main/engines/codex-runtime.ts`, `src/main/engines/worker-runtime.ts`, `src/main/engines/configuration.ts`
- `src/main/agent-access.ts`, `src/main/remote-agent-access.ts`, `src/main/agent-process-isolation.ts` (Seat 06)
- `src/main/store.ts` (Seat 08)
- Existing `test/seat-08-r2-codex-isolation-test.mjs`, `test/native-execution-test.mjs` (read-only)

---

## 4. Cross-Seat Interface Contracts

### Outbound Guarantees (`SPEC.md` §5.1 — Frozen)
1. **Zero Circular Dependencies**: `node test/architecture-boundaries-test.mjs` MUST report `cycles: []`.
2. **Every Existing Export Preserved**: `src/main/codex-native.ts` MUST preserve every existing public export with identical signature and behavior:
   - `export const nativeExecutionConfig: () => string[]` (`line 26`)
   - `export const hasNativeCodexSession: (id: string) => boolean` (`line 89`)
   - `export const nativeCodexBusy: (id: string) => boolean` (`line 90`)
   - `export const nativeCodexPid: (id: string) => number | undefined` (`line 91`)
   - `export function onNativeCodexExit(id: string, handler?: (reason: string) => void): () => void` (`line 94`)
   - `export async function closeNativeCodexSession(id: string): Promise<void>` (`line 107`)
   - `export async function nativeCodexRequest(id: string, method: string, params?: Record<string, unknown>): Promise<any>` (`line 115`)
   - `export async function forkNativeCodexWorker(id: string, title: string, cwd: string): Promise<{ nativeSessionId: string }>` (`line 153`)
   - `export async function runNativeCodexTurn(binary: string, args: Args): Promise<void>` (`line 176`)
   - `export async function startNativeCodexSession(binary: string, args: Args): Promise<void>` (`line 244`)
3. **Behavioral Invariants Preserved**:
   - `onNativeCodexExit(id, handler)` fires when `!inRun && !intentionalClose` on unexpected child close between turns, and its returned unsubscribe callback only deletes if `exitListeners.get(id) === handler`.
   - `terminateTree(child, false)` on abort (when `!threadId || !turnId`), `gracefulTerminateChild(child, ended, 2000)` + `closeWorkerProcesses([child], finish)` on close, and `detached: process.platform !== 'win32'` on local spawns.
   - `protocolLines(child.stdout)` framing preserves `maxLineBytes` overflow protection and `lines.on('error', ...)` teardown.
4. **Every Module `<= 600` LOC** and **Zero `noUnusedLocals` Errors** (`tsconfig.json:13`).

---

## 5. Implementation Design & Edge-Case Handling

### 5.1 Strictly Acyclic Module Architecture (DAG)

```text
  codex-native.ts (~130 LOC: runNativeCodexTurn, startNativeCodexSession, re-exports)
         │
         ├──▶ codex-native-connection.ts (~480 LOC: connect + run turn loop)
         │         ├──▶ codex-native-events.ts (~290 LOC: JSONL line & request/event router)
         │         ├──▶ codex-native-state.ts (~160 LOC: sessions/startingTurns/exitListeners)
         │         └──▶ codex-native-types.ts (~95 LOC) [leaf]
         │
         ├──▶ codex-native-state.ts ──▶ codex-native-types.ts
         └──▶ codex-native-types.ts
```

Every dependency arrow points strictly downward — **0 cycles possible**.

### 5.2 Module Responsibilities & Line Mapping

1. **`src/main/codex-native-types.ts`** (~95 LOC — Leaf):
   - Exports `Args` (`lines 53-79`), `RemoteStartupError` (`line 81`), `WaitingTurnState` (`lines 276-287`), `NativeConnection` interface (explicit interface for `connect()` return object: `close`, `call`, `pid`, `threadId`, `turnId`, `alive`, `busy`, `run`), and `nativeExecutionConfig` (`lines 26-51`).
   - Imports only `node:child_process`, `../shared/remote`, `../shared/types`, `./codex`.

2. **`src/main/codex-native-state.ts`** (~160 LOC — Imports only `./codex-native-types`):
   - Owns module-level Maps (`lines 83-85`): `sessions`, `startingTurns`, `exitListeners`.
   - Exports `sessions`, `startingTurns`, `exitListeners`, plus `hasNativeCodexSession`, `nativeCodexBusy`, `nativeCodexPid`, `onNativeCodexExit`, `closeNativeCodexSession`, `nativeCodexRequest`, `forkNativeCodexWorker` (`lines 89-173`).

3. **`src/main/codex-native-events.ts`** (~290 LOC — Imports only `node:child_process`, `./codex-native-types`, `./protocol-lines`):
   - Extracts the 239-line `lines.on('line', ...)` JSONL protocol dispatcher (`lines 439-677`) into a clean `createCodexLineHandler(ctx)` factory.
   - `ctx` exposes explicit state getters/setters (`getArgs`, `getWaiting`, `receipt`, `getThreadId`, `setThreadId`, `getTurnId`, `setTurnId`, `setLoaded`, `setWorking`, `getCompact`, `incoming`, `lifetime`, `child`, `requests`).
   - Preserves every notification/request handler verbatim: incoming approval/user-input requests (`item/commandExecution/requestApproval`, `item/fileChange/requestApproval`, `tool/requestUserInput`), `safeWriteJsonLine` replies guarded by `incoming.get(event.id) === controller`, `requests.resolveResponse(event)`, `serverRequest/resolved`, `thread/started`, `threadId` mismatch guard (`line 501`), `thread/closed`, `processing` + `receipt()`, deltas, `tool-start` / `tool-end` (`collabAgentToolCall` `spawnAgent` -> `child-thread`), `turn/started`, `thread/compacted`, `turn/completed`, and `error` (`p.willRetry`).

4. **`src/main/codex-native-connection.ts`** (~480 LOC — Imports `./codex-native-types`, `./codex-native-state`, `./codex-native-events` + existing runtime helpers):
   - Exports `connect(binary: string, initial: Args): Promise<NativeConnection>` (`lines 251-1026` minus the extracted `lines.on('line', ...)` block: ~775 - 239 - ~55 = ~480 LOC).
   - Preserves `acquireCodexStartup` + `finally { releaseStartup() }`, `openCodexExecutor`, `controlFlags`/`flags`/`environment`, `spawnRemoteAgent`/`spawnEmployeeProcess`, `protocolLines(child.stdout)`, `createJsonlRequestMap`, `closeInternal` (`gracefulTerminateChild` + `closeWorkerProcesses` + `requests.clearTimers()` + `executor?.close()`), `lines.on('error', ...)`, `child.on('close', ...)` (clearing `sessions` only if `sessions.get(id)?.pid() === child.pid` and invoking `exitListeners.get(id)?.(exitReason)` when `!inRun && !intentionalClose`), `initialize`/`config/read`/`model/list` handshake, and `run(next, onTurnReady)` (including `terminateTree(child, false)` on abort, `RemoteStartupError`, `thread/backgroundTerminals/list` guard, `thread/resume` + `employee-context` cloned fallback, `/compact`, `/review`, and `turn/start`).

5. **`src/main/codex-native.ts`** (~130 LOC — Public Entry & Barrel):
   - Re-exports `nativeExecutionConfig` from `./codex-native-types`, and `hasNativeCodexSession`, `nativeCodexBusy`, `nativeCodexPid`, `onNativeCodexExit`, `closeNativeCodexSession`, `nativeCodexRequest`, `forkNativeCodexWorker` from `./codex-native-state`.
   - Implements and exports `runNativeCodexTurn` (`lines 176-241`) and `startNativeCodexSession` (`lines 244-249`) using `connect`, `sessions`, `startingTurns`, `RemoteStartupError`, and `readStoreReadOnly`.

### 5.3 Critical Edge Cases
- **Line-Handler Mutated Primitives**: In the original closure, `threadId`, `turnId`, `loaded`, `working`, and `waiting` were local `let` variables mutated both inside `lines.on('line')` and inside `connect()` / `run()`. Passing explicit getter/setter accessors on `ctx` to `createCodexLineHandler(ctx)` avoids stale destructured snapshots (e.g., `thread/closed` setting `working = false`, `turnId = ''`, `loaded = false` must be immediately visible to `alive()`, `busy()`, `turnId()`, and `run()`).
- **Isolated `employeeId` `runNativeCodexTurn` Override (`lines 177-182`)**: Keep the `readStoreReadOnly()` check for `accessMode === 'isolated'` in `runNativeCodexTurn` before creating the `startingTurns` gate or calling `connect()`.
- **`startingTurns` Gate Cleanup (`lines 116-132, 184-200, 232-235`)**: `readyTurn?.()` and `startingTurns.delete(connectionId)` remain in `runNativeCodexTurn`'s `finally` block (guarded by `startingTurns.get(connectionId) === gateEntry`) so `nativeCodexRequest(..., 'turn/steer')` never hangs after a failed startup.

---

## 6. Verification & New Regression Test Specification

### Canonical Existing Checks (Read-Only)
```sh
npm run typecheck
node test/architecture-boundaries-test.mjs
node test/seat-08-r2-codex-isolation-test.mjs
node test/native-execution-test.mjs
```

### New Regression Suite (`test/seat-r3-09-codex-split-test.mjs`)
1. **Module LOC & Cycle Gate**:
   - Assert `src/main/codex-native.ts` and every `src/main/codex-native-*.ts` file is `<= 600` LOC.
   - Verify `architecture-boundaries-test.mjs` reports `cycles: []`.
2. **Barrel Export Parity**:
   - Bundle `src/main/codex-native.ts` and verify all 10 public exports exist (`nativeExecutionConfig`, `hasNativeCodexSession`, `nativeCodexBusy`, `nativeCodexPid`, `onNativeCodexExit`, `closeNativeCodexSession`, `nativeCodexRequest`, `forkNativeCodexWorker`, `runNativeCodexTurn`, `startNativeCodexSession`).
3. **`onNativeCodexExit`, `terminateTree`, and `maxLineBytes` Invariants**:
   - Spawn a fake Codex `app-server` Node fixture script via `startNativeCodexSession` / `runNativeCodexTurn` in an isolated temp `AEXUS_BOT_HOME`:
     - **Idle Exit**: Complete a turn, register `onNativeCodexExit(id, cb)`, kill the fake child process between turns, and assert `cb` fires with exit reason and `hasNativeCodexSession(id)` becomes `false`. Also assert intentional `closeNativeCodexSession(id)` does NOT fire `onNativeCodexExit`.
     - **Abort `terminateTree`**: Start a turn that spawns a background grandchild process, abort `AbortController.abort()` before `turnId` arrives, and verify both child and grandchild terminate cleanly.
     - **`maxLineBytes` Overflow**: Emit an oversized (>1 MiB) single line without `\n` from the fake `app-server`, and verify the session fails cleanly without OOM or hang and releases `sessions` / `startingTurns`.
