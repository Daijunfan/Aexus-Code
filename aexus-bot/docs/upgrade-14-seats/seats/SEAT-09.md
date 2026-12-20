# Seat 09 — Engine Runtimes, JSONL RPC Consolidation & Scheduler

## 1. Seat Identity & Wave
- **Seat**: `09` (`SEAT-09`)
- **Title**: Engine Runtimes, JSONL RPC Consolidation & Scheduler
- **Execution Wave**: **Wave 1** (defines `EngineHost.onEnded` & `EngineDriver.steer` contracts in `src/main/engines/contract.ts` consumed by Seat 01 `sessions.ts`/`runtime.ts`, and `openCodexDiscussion` liveness handle)
- **Dependencies**:
  - **Outbound to Seat 01**: `EngineHost.onEnded`, `EngineDriver.steer()` rejection on closing/ended turn (`INTERFACE_CONTRACTS.md §4.1`)
  - **Inbound from Seat 02**: `spawnEmployeeProcess` (`src/main/agent-process-isolation.ts`)
  - **Inbound from Seat 04**: `tunnelConfig`, `tunnelDirectory`, `python`, `spawnRemoteAgent` (`src/main/tunnel.ts`, `src/main/remote-agent-process.ts`)

---

## 2. Assigned Audit Findings

| Canonical ID | Summary | Exact File Paths, Symbols & Line Ranges | Verified Root Cause |
|---|---|---|---|
| `CAT1-02` | `steerChatMessage` turn-completion race (`claude-runtime.ts`) | `src/main/engines/claude-runtime.ts` (`openClaude` consumer loop:218–224, `createClaudeDriver.steer`:309) | In `claude-runtime.ts`:309, `steer(text)` checks `if (!isAliveFn())` and `if (!s.running)` synchronously before pushing to `s.input`, then resolves immediately without awaiting acknowledgment or guarding against a `result` event already being parsed in the async iterator (lines 218–224). If `msg.type === 'result'` lands concurrently, `state.running = false` and `session:turn-end` fire immediately while the steered user message sits unprocessed in `s.input` or triggers an untracked turn. |
| `CAT1-03` | `codex-runtime.ts` fails to wire `host.onEnded` on unexpected exit | `src/main/engines/contract.ts` (`EngineHost.onEnded`:31); `src/main/engines/codex-runtime.ts` (`pumpCodex`:55–108, `createCodexDriver`:111–138) | Unlike `claude-runtime.ts:290`, `codex-runtime.ts` never invokes `host.onEnded?.(sessionId, reason)` when `runCodexTurn` fails due to unexpected native connection/process death or in `pumpCodex`'s `finally` block (lines 105–107) when the underlying Codex process dies. Deliveries in Seat 01's `sessions.ts` remain stuck in `running`/`queued`. |
| `CAT1-06` | Dead `openCodexDiscussion` reverse-SSH tunnel cached forever | `src/main/engines/codex-discussion.ts` (`openCodexDiscussion`:9–27); `src/main/engines/codex-runtime.ts` (`createCodexDriver` `discussionUrl`:111–113) | `codex-discussion.ts` returns `{ url, close }` with no `alive()` check; once the `agent_process.py gateway` child exits after initial port allocation (lines 16–25), subsequent errors/exits are unobserved. `codex-runtime.ts:113` caches `discussion ??= await openCodexDiscussion(s)` for the lifetime of the session, permanently breaking `aexus_bot_*` discussion MCP tools on `nativeRemote` Codex after any SSH drop. |
| `CAT1-07` | Remote Claude (`nativeRemote`) omits `Bash(agents *)` allowlist | `src/main/engines/claude-options.ts` (`buildOptions`:63, 91–95) | Line 63 gates `opts.allowedTools = ['Bash(agents *)']` with `if (args.employeeId && !args.remoteLaunch && !args.nativeRemote)`. On `nativeRemote` Claude employees, the remote `agents` CLI is available on the host, but omitting `Bash(agents *)` forces permission prompts or blocks CLI-based group/channel/whiteboard calls. |
| `CAT5-05` | 3x stdio JSONL RPC duplication (`acp-client`, `pi-client`, `cline-client`) | `src/main/engines/acp-client.ts` (69 LOC), `src/main/engines/pi-client.ts` (84 LOC), `src/main/engines/cline-client.ts` (59 LOC) | All three clients duplicate `StringDecoder('utf8')` LF-only line splitting, `protocolJson` framing, `redact()`, `pending` request/timeout map, `fail()`, `alive()`, `call()`, and `close()` logic—and diverge subtly in timer/process cleanup. |
| `CAT6-07` | `acp-client`, `pi-client`, `cline-client` `close()` re-entrancy/exit cleanup & `pi-client` missing `SIGTERM` | `src/main/engines/acp-client.ts`:67; `src/main/engines/pi-client.ts`:81; `src/main/engines/cline-client.ts`:56 | `pi-client.ts:81` sets `closed = true` and `child.stdin?.end()` without calling `terminateTree(child)` (`SIGTERM`) first, relying solely on the 2000ms `SIGKILL` fallback; meanwhile `acp-client.ts:67` and `cline-client.ts:56` already clear `timer` in `finally`, but do NOT set `closed = true` at `close()` entry before `await exited` (leaving concurrent `close()`/`send()`/`consume()` calls unguarded during shutdown), and all three duplicate `pending` timeout/cleanup logic. |
| `CAT6-08` | `worker-runtime.ts` concurrent `send()` overwrite hang | `src/main/engines/worker-runtime.ts` (`openAcpWorker.send`:106, `openPiWorker.send`:153, `openClaudeWorker.send`:166) | In `openPiWorker` (line 153) and `openClaudeWorker` (line 166), `let finish` is a single closure-scoped callback overwritten on every `send(...)` call (`finish = error => ...`). A concurrent second `send()` call before the first settles overwrites `finish`, stranding the first caller's Promise unresolved forever (and in `openAcpWorker`:106 resets `turn++` / `tools.clear()` mid-flight). |
| `CAT6-09` | `scheduler/execute.ts` `restore?.()` error masking & `scheduler/service.ts` shallow `action` overwrite | `src/main/scheduler/execute.ts` (`executeTask`:140–150); `src/main/scheduler/service.ts` (`update`:848–856) | 1. In `scheduler/execute.ts:144–148`, `finally` calls `await restore?.()`; if `restore()` throws (e.g., session closed mid-turn or network error), `throw error` inside `finally` **overwrites** the original `executeTask` outcome or error and masks it.<br>2. In `scheduler/service.ts:848–856`, `mergedInput = { ...item, ...args.patch }` performs a shallow spread, so a partial `patch.action` (e.g., `{ prompt: 'new' }`) wipes `item.action.type`, `item.action.employeeId`, `item.action.engine`, etc. |

---

## 3. Disjoint File Ownership

### Writable Files (Seat 09 Only)
- `src/main/engines/jsonl-rpc-client.ts` (**new shared JSONL RPC client**)
- `src/main/engines/*.ts` (all files in `src/main/engines/`)
- `src/main/engine-models.ts`
- `src/main/engine-providers.ts`
- `src/main/engine-tools.ts`
- `src/main/claude-provider.ts`
- `src/main/native-sessions.ts`
- `src/main/native-tool-result.ts`
- `src/main/native-worker-env.ts`
- `src/main/native-workers.ts`
- `src/main/background-agent.ts`
- `src/main/initialization.ts`
- `src/main/initialization-state.ts`
- `src/main/worker-processes.ts`
- `src/main/scheduler/*.ts`
- `src/main/script-monitors.ts`
- `src/main/script-monitor-process.ts`
- `src/shared/engines.ts`
- `src/shared/engine-providers.ts`
- `src/shared/engine-commands.ts`
- `src/shared/scheduler.ts`
- `src/shared/schedule-schema.ts`
- `src/shared/script-monitors.ts`
- `src/shared/native-worker.ts`
- `src/shared/worker-controls.ts`
- **New regression tests**: `test/seat-09-*.mjs`

### Explicitly Forbidden Neighbor Files (DO NOT MODIFY)
- `src/main/sessions.ts`, `src/main/delivery.ts`, `src/main/runtime.ts` (Seat 01)
- `src/main/agent-process-isolation.ts` (Seat 02)
- `src/main/tunnel.ts`, `src/main/remote-agent-process.ts`, `src/main/codex.ts`, `src/main/codex-native.ts` (Seat 04)
- `src/main/engines/contract.ts` MUST NOT own Core registry maps (`live:Map`, `info:Map`, `privateTurns:Map`) per `test/architecture-boundaries-test.mjs` (`INTERFACE_CONTRACTS.md §1 #2`).
- Existing test files (`test/pi-close-race-test.mjs`, `test/cline-provider-runtime-test.mjs`, `test/native-acp-engines-test.mjs`, `test/discussion-codex-native-test.mjs`, `test/schedule-publication-cli-test.mjs`) are **read-only**.

---

## 4. Cross-Seat Interface Contracts

### 4.1 `EngineHost.onEnded` & `EngineDriver.steer()` (`INTERFACE_CONTRACTS.md §4.1`, Seat 09 ↔ Seat 01)
- `src/main/engines/contract.ts`:
  - Update `EngineHost.onEnded`:
    ```ts
    onEnded?: (id: string, reason?: string) => void
    ```
  - Document `EngineDriver.steer(text: string): Promise<void>`: MUST reject if the session is closed, not running a turn, or the turn is already ending/closed rather than silently dropping input.
- `codex-runtime.ts` & `claude-runtime.ts` (and ACP/Pi/Cline runtimes):
  - Invoke `host.onEnded?.(sessionId, reason)` whenever the underlying engine connection/process terminates unexpectedly, BEFORE Seat 01 drains/evicts the session.

### 4.2 `openCodexDiscussion` Liveness Handle (`INTERFACE_CONTRACTS.md §4.2`)
- `src/main/engines/codex-discussion.ts`:
  - Return `{ url: string; close: () => Promise<void>; alive: () => boolean }`.
  - For `nativeRemote`, track gateway process state (`tunnelAlive`), setting it to `false` on `exit`, `close`, or `error` events from the `agent_process.py gateway` child.
- `src/main/engines/codex-runtime.ts`:
  - In `discussionUrl()`: check `if (!discussion || !discussion.alive()) { await discussion?.close().catch(() => {}); discussion = await openCodexDiscussion(s) }`.

### 4.3 `JsonlRpcProcessClient` Shared Abstraction (`INTERFACE_CONTRACTS.md §4.4`)
- New file `src/main/engines/jsonl-rpc-client.ts` consumed by `acp-client.ts`, `pi-client.ts`, `cline-client.ts`:
  - Exports `createJsonlRpcClient(options)` providing:
    - `StringDecoder('utf8')` LF-framed line parsing
    - `protocolJson` writes + `redact(text)` secret scrubbing
    - `pending` map with per-call `timeout` and `failAll(error)` cleanup
    - `alive()`, `call(method, params, timeout)`, `notify(method, params)`, `sendRaw(payload)`
    - Unified `close()`: sets `closed = true`, calls `stdin.end()`, `terminateTree(child)` (`SIGTERM`), awaits `exited` with `2000ms` `SIGKILL` fallback, `clearTimeout(timer)` in `finally`, and invokes `onAfterClose` hook (e.g., `compatibility.close()` in `cline-client.ts`).

---

## 5. Detailed Upgrade & Refactoring Design

### 5.1 Shared `jsonl-rpc-client.ts` & `CAT5-05` / `CAT6-07` Fix
1. Create `src/main/engines/jsonl-rpc-client.ts` following §4.3 above.
   - Support both JSON-RPC (`id: number`, `jsonrpc: '2.0'`) and Pi's RPC framing (`id: string`, `type`, `success`/`error`) via a lightweight `codec` adapter option.
   - Fix `pi-client.ts:81`: unified `close()` now calls `terminateTree(child)` (`SIGTERM`) before scheduling the `2000ms` `SIGKILL` timer, guarantees `clearTimeout(timer)` in `finally`, sets `closed = true` immediately on `close()` entry (fixing `acp-client.ts:67` & `cline-client.ts:56` re-entrancy), and clears all `pending` timers on close/error.
   - Refactor `acp-client.ts`, `pi-client.ts`, `cline-client.ts` to delegate process spawn/framing/pending/close to `createJsonlRpcClient(...)`, keeping only engine-specific config, permissions, and compatibility hooks (~40–50% LOC reduction across the 3 files).

### 5.2 Codex Discussion Liveness & Unexpected Exit Wiring (`CAT1-03`, `CAT1-06`)
1. `src/main/engines/codex-discussion.ts`:
   - For local `openDiscussionMcp(state)`, `alive: () => true` (until `close()` sets `closed = true`).
   - For `nativeRemote`, track `let gatewayAlive = true` and `let closed = false`; attach `tunnel.once('exit', () => { gatewayAlive = false })`, `tunnel.once('close', () => { gatewayAlive = false })`, `tunnel.once('error', () => { gatewayAlive = false })`.
   - `alive: () => !closed && gatewayAlive && tunnel.exitCode == null && tunnel.signalCode == null`.
   - `close()` sets `closed = true`, `gatewayAlive = false`, terminates `tunnel` cleanly (`SIGTERM` + kill fallback if needed), and awaits `mcp.close()`.
2. `src/main/engines/codex-runtime.ts`:
   - Update `discussionUrl()` (`113`) to check `if (!discussion || !discussion.alive())`, close any stale handle, and reopen `await openCodexDiscussion(s)`.
   - Add `isAlive()` to `createCodexDriver` (`hasNativeCodexSession(id)` or `!s.ended`).
   - In `pumpCodex` (`105–107`): if the loop exits due to an unrecovered connection/process drop (`!s.ended && !isOpen(sessionId)` check vs unexpected termination while `isOpen(sessionId)` and connection died), emit `host.onEnded?.(sessionId, failure || 'Codex connection ended unexpectedly')`. Also wire unexpected native Codex exit callback in `runCodexTurn` / `startNativeCodexSession` if `nativeCodex` closes mid-session.

### 5.3 Claude Steer Race & Remote `Bash(agents *)` (`CAT1-02`, `CAT1-07`)
1. `src/main/engines/claude-runtime.ts`:
   - Track `turnEnding` / `activeTurn` state carefully: in `createClaudeDriver.steer(text)` (`309`), reject if `!isAliveFn() || !s.running || isTurnEnding()` (where `isTurnEnding` becomes true as soon as a `result` message for the current turn is received or `interrupt()`/`close()` is in flight).
   - Ensure `s.input.push(...)` only executes when the turn is genuinely active and alive; if the stream closes before the steered message produces output or `result`, ensure `finally` sets `wasRunning` / emits `session:result { success: false }` and `host.onEnded?.(sessionId, lastError)`.
2. `src/main/engines/claude-options.ts`:
   - At line 63, remove `!args.nativeRemote` restriction so `if (args.employeeId && !args.remoteLaunch) opts.allowedTools = ['Bash(agents *)']` grants `Bash(agents *)` to `nativeRemote` Claude employees as well (while keeping `remoteLaunch` restricted to `CLOUD_TOOLS`).

### 5.4 `worker-runtime.ts` Concurrent `send()` Serialization / Guard (`CAT6-08`)
1. `src/main/engines/worker-runtime.ts`:
   - Across `openAcpWorker` (`106`), `openPiWorker` (`153`), and `openClaudeWorker` (`166`), track `let activeSend: Promise<void> | null = null`.
   - When `send()` is called while `activeSend !== null` (or `finish !== undefined`), fail fast with `throw Error('A worker turn is already in progress; steer or wait for completion')` (matching the single-turn protocol and preventing `finish` closure overwrite or `turn++`/`tools.clear()` corruption), and clear `activeSend = null` in `finally`.

### 5.5 Scheduler `restore?.()` & Shallow `action` Merge (`CAT6-09`)
1. `src/main/scheduler/execute.ts`:
   - In `finally` (`144–149`): capture any `restoreError` in a nested `try/catch`; close the session best-effort (`await closeSession(id).catch(() => {})`) and only throw `restoreError` if the main `try` block succeeded (never masking an earlier task execution failure!).
2. `src/main/scheduler/service.ts`:
   - In `update` (`848–856`): deep-merge nested `action` and `rule` objects when present in `args.patch`:
     ```ts
     const mergedInput = {
       ...item,
       ...args.patch,
       ...(args.patch.action ? { action: { ...item.action, ...args.patch.action } } : {}),
       graceSeconds: ...
     }
     ```
     preserving `item.action.type`, `item.action.employeeId`, and `item.action.engine` on partial updates (e.g. prompt-only or model-only patches).

---

## 6. Verification Plan

### Existing Read-Only Verification Commands
```sh
npm run typecheck
npm run build
node test/pi-close-race-test.mjs
node test/cline-provider-runtime-test.mjs
node test/native-acp-engines-test.mjs
node test/discussion-codex-native-test.mjs
node test/schedule-publication-cli-test.mjs
npm run test:release-engines
node test/architecture-boundaries-test.mjs
```

### New Regression Tests (`test/seat-09-*.mjs`)
Create `test/seat-09-engines-and-scheduler-test.mjs` using deterministic mock child processes / fixtures:
1. `CAT6-07` / `CAT5-05`: `piClient`, `clineClient`, `nativeAcpClient` via `jsonl-rpc-client.ts` send `SIGTERM` on `close()`, clear all timers (`pending` + `SIGKILL` fallback), and leak zero active handles.
2. `CAT1-06`: `openCodexDiscussion` `alive()` returns `false` after gateway exit; `codex-runtime.ts` closes dead handle and opens a fresh tunnel on the next turn.
3. `CAT1-07`: `buildOptions({ employeeId: 'e1', cwd: '/tmp', nativeRemote: { ... } })` includes `'Bash(agents *)'` in `opts.allowedTools`.
4. `CAT6-08`: Calling `workerRuntime.send()` concurrently in Pi/Claude/ACP rejects the second call cleanly without hanging or overwriting `finish`.
5. `CAT6-09`: `executeTask` preserves the original task error even if `restore()` throws; `schedule.update` with partial `{ action: { prompt: 'x' } }` preserves `action.type`, `action.employeeId`, and `action.engine`.
