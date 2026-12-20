# SEAT-07: Engine Runtimes (Claude/Pi/Cline/OpenCode/Worker) & JSONL RPC Transport

---

## 1. Seat Identity & Wave
- **Seat**: `07`
- **Title**: Engine Runtimes (Claude/Pi/Cline/OpenCode/Worker) & JSONL RPC Transport
- **Execution Wave**: **Wave 1** (Foundational engine runtime & JSONL transport provider; zero upstream seat dependencies. Produces `jsonl-rpc-client.ts` & runtime crash/steer contracts consumed in Wave 1 by Seat 08 and in Wave 2 by Seats `06` and `09`.)
- **Scope Boundary**: Strictly scoped to `Aexus-Bot` (`0.58.1` on `main`). Preserve `engines/contract.ts` purity (must NOT import Core registries `live`, `info`, `privateTurns`) and `engines/session-support.ts` leaf status.

---

## 2. Assigned Audit Findings

| Finding ID | Origin | Severity | Title | Exact Files, Symbols & Lines | Root Cause |
|---|---|---|---|---|---|
| `CAT1-03` (engine crash ordering) | Round 1 Cross-Seat Regression | **Critical** | `claude`, `pi`, `cline`, `opencode` runtimes emit `session:error` right before `host.onEnded()`, locking deliveries to `'failed'` | `src/main/engines/claude-runtime.ts`:263,317; `pi-runtime.ts`:95; `cline-runtime.ts`:96; `opencode-runtime.ts`:112 | When an engine child crashes mid-turn, runtimes emit `session:error` before calling `host.onEnded()`, causing `runtime.ts` (Seat 06) to lock the delivery to `'failed'` before `evictEndedSession` can mark it `'interrupted'`. |
| `CAT1-02` / `NN-09` (`claude-runtime.ts`) | Round 1 Partial + Round 2 High | **High** | `claude-runtime.ts` `steer()` vs `result` race, unbounded `close()` hang, & stale startup metadata probe on reconnect | `src/main/engines/claude-runtime.ts`:50-59,99-159,197-200,268-297,350-375 | (1) `L358-365`: `steer()` resolves even if `activeQ` already pulled `steerItem` right before yielding `result`, causing `sessions.ts` to assume the steered input ran in that turn. (2) `L375`: `driver.close()` awaits `s.finished` indefinitely with no timeout if SDK iterator stalls. (3) `L275,286`: if `shouldReconnect`/`shouldFallback` replaces `activeQ`, the startup metadata probe (`L99-159`) stays bound to the dead initial `activeQ`. |
| `CAT5-05` / `NN-09` (`pi-client.ts` & `worker-runtime.ts`) | Round 1 Partial + Round 2 High | **High** | `pi-client.ts` emits spurious `process_error` on clean `close()`; `worker-runtime.ts` `steer()` lacks liveness checks | `src/main/engines/pi-client.ts`:66-69; `src/main/engines/pi-runtime.ts`:77-78,100; `src/main/engines/worker-runtime.ts`:134,156,170 | (1) `pi-client.ts:67` emits `{ type: 'process_error', error: info.error }` unconditionally on `onExit` even when `!info.unexpected` (clean `close()`), causing `pi-runtime.ts` and `worker-runtime.ts` to report spurious errors during intentional shutdown. (2) `worker-runtime.ts:156,170` (`openPiWorker.steer`, `openClaudeWorker.steer`) omit `client.alive()` / `!dead` checks. |
| `NN-06` (`jsonl-rpc-client.ts`) | Round 2 High | **High** | Unbounded JSONL line buffering (`buffer += chunk`) & backpressure omission in `jsonl-rpc-client.ts` | `src/main/engines/jsonl-rpc-client.ts`:199-213 | Appends `buffer += chunk` with no max line byte cap and no `stdout.pause()`/`resume()` backpressure; oversized or non-newline output causes $O(N^2)$ string-copy CPU stalls and OOM. |
| `NN-08` (`jsonl-rpc-client.ts` & `claude-options.ts`) | Round 2 High | **High** | `collectEnvSecrets` misses `secret|auth|bearer|credential|cookie`; `claude-options.ts` writes local token for `nativeRemote` | `src/main/engines/jsonl-rpc-client.ts`:73-82; `src/main/engines/claude-options.ts`:39,93 | (1) `collectEnvSecrets` only matches `/key|token|password/i`, missing `SECRET`, `AUTH`, `BEARER`, `CREDENTIAL`, `COOKIE` env vars from redaction. (2) `claude-options.ts:39` calls `agentEnvironment(args.employeeId)` (writing `APP_HOME/agent-access/<id>/token`) for `nativeRemote` before immediately discarding `opts.env = {}` at `L93`. |
| `NN-10` / `NN-12` (timers & duplicate helper) | Round 2 Medium | **Medium** | Un-`unref()`'d long timers in `installer.ts`/`login.ts` & duplicate `isIsolatedTestHome` in `background-agent.ts` | `src/main/engines/installer.ts`:54; `src/main/engines/login.ts`:23; `src/main/background-agent.ts`:24,178 | (1) `installer.ts:54` (5-min) and `login.ts:23` (10-min) create `setTimeout` handles without `.unref()`, preventing clean Node/CLI exit. (2) `background-agent.ts` duplicates `isUsingIsolatedTestHome()` already exported by `bot-bridge/native-host.ts:4`. |
| `R2-PRF-01` (`readStore`) | Round 2 Net-New | **Medium** | 17 mutable `readStore()` callers in Seat 07 files | `claude-options.ts` (3), `claude-runtime.ts` (2), `pi-runtime.ts` (1), `initialization-state.ts` (2), `initialization.ts` (9) | Read-only instruction/card/config lookups clone entire `Store`. |

---

## 3. Disjoint File Ownership

### Writable Files (Exclusive to Seat 07 — 40 existing + test)
- `src/main/background-agent.ts`
- `src/main/claude-provider.ts`
- `src/main/engine-models.ts`
- `src/main/engine-providers.ts`
- `src/main/engine-tools.ts`
- `src/main/engines/acp-client.ts`
- `src/main/engines/claude-options.ts`
- `src/main/engines/claude-runtime.ts`
- `src/main/engines/claude-sdk.ts`
- `src/main/engines/cline-client.ts`
- `src/main/engines/cline-compat.ts`
- `src/main/engines/cline-runtime.ts`
- `src/main/engines/contract.ts`
- `src/main/engines/deepseek-config.ts`
- `src/main/engines/installer.ts`
- `src/main/engines/jsonl-rpc-client.ts`
- `src/main/engines/login.ts`
- `src/main/engines/native-config.ts`
- `src/main/engines/opencode-config.ts`
- `src/main/engines/opencode-runtime.ts`
- `src/main/engines/pi-client.ts`
- `src/main/engines/pi-runtime.ts`
- `src/main/engines/pi-tunnel.ts`
- `src/main/engines/probe.ts`
- `src/main/engines/process-probe.ts`
- `src/main/engines/registry.ts`
- `src/main/engines/runtime.ts`
- `src/main/engines/session-support.ts`
- `src/main/engines/startup.ts`
- `src/main/engines/state.ts`
- `src/main/engines/worker-runtime.ts`
- `src/main/engines/worker-tools.ts`
- `src/main/initialization-state.ts`
- `src/main/initialization.ts`
- `src/main/worker-processes.ts`
- `src/shared/engine-commands.ts`
- `src/shared/engine-providers.ts`
- `src/shared/engines.ts`
- `src/shared/native-worker.ts`
- `src/shared/worker-controls.ts`
- `test/seat-07-r2-engines-rpc-test.mjs` **(new)**

### Forbidden Neighbor Files (Do NOT Modify)
- `src/main/engines/{codex-runtime,codex-discussion,configuration,executable}.ts`, `src/main/protocol-lines.ts`, `src/main/agent-access.ts` (Seat 08)
- `src/main/sessions.ts`, `src/main/runtime.ts`, `src/main/delivery.ts` (Seat 06)
- `src/main/bot-bridge/native-host.ts` (Seat 19)
- Existing `test/seat-09-engines-and-scheduler-test.mjs`, `test/seat-09-pi-cline-e2e-test.mjs` (read-only)

---

## 4. Cross-Seat Interface Contracts

### Inbound Dependencies
1. **Seat 05 (`src/main/store.ts`)**: `readStoreReadOnly()`.
2. **Seat 08 (`src/main/engines/configuration.ts`, `src/main/agent-access.ts`, `src/main/exec.ts`)**: `engineProcessEnvironment()`, `agentEnvironment()`, `childEnv()`.
3. **Seat 19 (`src/main/bot-bridge/native-host.ts`)**: `isUsingIsolatedTestHome()` (frozen Wave-1 referenced contract).

### Outbound Guarantees
1. **To Seat 08 (`codex-native.ts`, `native-sessions.ts`) & Seat 07 clients**:
   - `src/main/engines/jsonl-rpc-client.ts` exports `createJsonlRpcClient(options)` with bounded line buffer (`maxLineBytes?: number`, default `16 * 1024 * 1024`), chunked index scanning (zero $O(N^2)$ slice/concat), `onLineOverflow` / fatal error handling, and expanded secret redaction (`/key|token|password|secret|auth|bearer|credential|cookie/i`).
2. **To Seat 06 (`sessions.ts`, `runtime.ts`)**:
   - All engine runtimes (`claude`, `pi`, `cline`, `opencode`) **never** emit `session:error` right before `host.onEnded()` on unexpected process/connection death; unexpected mid-turn death invokes `host.onEnded(id, reason)` cleanly (or emits `session:interrupted` before `onEnded`), whereas explicit alive-turn errors emit `session:error` without calling `host.onEnded()`.
   - `EngineDriver.steer(text)` rejects whenever the turn ended or is ending before steer injection was confirmed by the engine.

---

## 5. Detailed Upgrade & Refactoring Design

### 5.1 Harden `src/main/engines/jsonl-rpc-client.ts` (`NN-06`, `NN-08`)
1. **Bounded Line Scanner (`L199-213`)**:
   - Replace quadratic `buffer += chunk` with an array-of-`Buffer` accumulator (`chunks: Buffer[]`, `totalBytes: number`) or bounded string buffer with `maxLineBytes` (default `16 MiB`, configurable).
   - Scan each incoming `Buffer` chunk directly with `chunk.indexOf(0x0a)` (`\n`): only concatenate segments when a complete line is found. If a single incomplete line exceeds `maxLineBytes`, clear buffers, emit `onError(new Error('JSONL line exceeded maximum allowed size'))`, and invoke `close()`/`terminateTree(child)` immediately rather than OOMing.
   - Apply `stdout.pause()` / `stdout.resume()` if pending line processing yields asynchronously.
2. **Expanded Secret Redaction (`L73-82`)**:
   - Update `collectEnvSecrets` key pattern from `/key|token|password/i` to `/key|token|password|secret|auth|bearer|credential|cookie/i` (keeping length >= 8 filter to avoid false-positive short strings).

### 5.2 Fix Engine Crash Ordering & Shutdown/Steer Races (`claude`, `pi`, `cline`, `opencode`, `worker`)
1. **Unexpected Crash Ordering (`CAT1-03`)**:
   - In `claude-runtime.ts` (`L263, 317`), `pi-runtime.ts` (`L95`), `cline-runtime.ts` (`L96`), and `opencode-runtime.ts` (`L112`):
     - Distinguish unexpected process/transport death (e.g., `process_error`, unexpected EOF, non-zero child exit while turn is active) from in-turn API/tool errors while engine stays alive.
     - On unexpected process/transport death: invoke `host.onEnded?.(id, failureMessage)` directly (letting `evictEndedSession` settle active/steered deliveries to `'interrupted'`) **without** emitting `session:error` first!
2. **`pi-client.ts:66-69` & `pi-runtime.ts:77-100` (`NN-09`)**:
   - In `pi-client.ts:67`, guard `if (info.unexpected) options.onEvent?.({ type: 'process_error', error: info.error })` so intentional `client.close()` never emits `process_error`.
3. **`claude-runtime.ts` (`CAT1-02`, `NN-09`)**:
   - Track `steerConfirmed` / `turnEnding` state around `activeQ`: if `result` arrives before `steerItem` was actually consumed into a turn step (or `turnEnding` is set), reject `steer()` with `Error('Turn ended before steered message could be injected')` so `sessions.ts` restores the queued message.
   - In `driver.close()` (`L375`), wrap `await s.finished` with a bounded timeout (`Promise.race([s.finished, delay(5000)])`) and ensure AbortController cancels the SDK iterator so `close()` never hangs indefinitely.
   - On `shouldReconnect` / `shouldFallback` (`L275, 286`), re-bind or cancel the startup metadata probe (`L99-159`) so it observes the replacement `activeQ` instead of the dead initial queue.
4. **`worker-runtime.ts` (`NN-09`)**:
   - Add `if (dead) throw Error('Claude worker closed')` in `openClaudeWorker.steer` (`L170`), and `if (!client.alive()) throw Error('Pi worker not alive')` in `openPiWorker.steer` (`L156`).
5. **`claude-options.ts:39, 93` (`NN-08`)**:
   - Gate `agentEnvironment(args.employeeId)` on `!args.remoteLaunch` (or `!args.nativeRemote`) so `nativeRemote` launches never touch `APP_HOME/agent-access/<id>/token` on the Core host before discarding `opts.env = {}`.

### 5.3 Timer `.unref()`, Duplicate Cleanup & `readStore()` Migration
1. Add `.unref?.()` to long timers in `src/main/engines/installer.ts:54` and `src/main/engines/login.ts:23` (and clear timer on process exit/completion).
2. Remove duplicate `isIsolatedTestHome` / `isUsingIsolatedTestAppHome` in `src/main/background-agent.ts:24,178` and import `isUsingIsolatedTestHome` from `./bot-bridge/native-host` (verifying 0 cycles via `architecture-boundaries-test.mjs`; if `native-host` creates an unwanted edge, move pure helper or keep `background-agent` importing `native-host` only if acyclic).
3. Migrate all 17 `readStore()` callers in `claude-options.ts` (3), `claude-runtime.ts` (2), `pi-runtime.ts` (1), `initialization-state.ts` (2), and `initialization.ts` (9) to `readStoreReadOnly()`.

---

## 6. Verification Plan

1. **Existing Regression Checks** (read-only):
   ```sh
   npm run typecheck
   npm run build
   node test/seat-09-engines-and-scheduler-test.mjs
   node test/seat-09-pi-cline-e2e-test.mjs
   node test/architecture-boundaries-test.mjs
   ```
2. **New Regression Suite (`test/seat-07-r2-engines-rpc-test.mjs`)**:
   - **Test 1 (`NN-06` Bounded `jsonl-rpc-client` Line Cap & Secret Redaction)**: Spawn a mock child emitting a >`maxLineBytes` single line without `\n`; assert client rejects cleanly, terminates the child, and does not OOM. Verify `redact()` masks `MY_API_SECRET`, `AUTH_HEADER`, `BEARER_VAL`, and `SESSION_COOKIE` env values.
   - **Test 2 (`NN-09` `pi-client` Clean Close)**: Start a `pi-client` turn and invoke `client.close()` mid-turn; assert zero `process_error` events are emitted when `!info.unexpected`.
   - **Test 3 (`CAT1-03` Unexpected Crash Event Order)**: Simulate mid-turn unexpected exit (`SIGKILL`) on `pi-runtime` / `cline-runtime` / `opencode-runtime`; assert `host.onEnded` fires **without** a preceding `session:error` event.
   - **Test 4 (`CAT1-02` & `NN-09` `claude-runtime` Steer Race & Bounded `close()`)**: Simulate `result` arriving immediately as `steer()` is called and verify `steer()` rejects cleanly; simulate a stalled SDK iterator and verify `driver.close()` resolves within the 5s timeout bound.
   - **Test 5 (`NN-08` `claude-options.ts` `nativeRemote`)**: Call `buildOptions` with `nativeRemote: true` and assert `APP_HOME/agent-access/<employeeId>/token` is NOT created.
   - **Test 6 (`NN-10` Timer `.unref()`)**: Verify `installer.ts` and `login.ts` timeout handles do not keep a bare Node event loop alive.
