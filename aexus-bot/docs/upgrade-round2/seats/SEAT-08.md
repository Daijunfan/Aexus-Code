# SEAT-08: Codex Runtimes, Native Sessions, Protocol Lines, Engine Env & Secret Isolation

---

## 1. Seat Identity & Wave
- **Seat**: `08`
- **Title**: Codex Runtimes, Native Sessions, Protocol Lines, Engine Env & Secret Isolation
- **Execution Wave**: **Wave 1** (Foundational runtime, env isolation & auth token provider; zero upstream seat dependencies. Consumes `jsonl-rpc-client.ts` contract design from Seat 07; consumed in Wave 2 by Seats `04`, `06`, `09`, `10`, `11`.)
- **Scope Boundary**: Strictly scoped to `Aexus-Bot` (`0.58.1` on `main`). Preserve native Codex session references (`nativeSessionRefs`) and Windows ConPTY/remote-agent compatibility.

---

## 2. Assigned Audit Findings

| Finding ID | Origin | Severity | Title | Exact Files, Symbols & Lines | Root Cause |
|---|---|---|---|---|---|
| `CAT1-03` + `NN-02` (`codex-runtime.ts`) | Round 1 Cross-Seat Regression + Round 2 High | **Critical** | `codex-runtime.ts` emits `session:error` before `host.onEnded()`, clobbers `s.finished = undefined`, & ignores idle process death | `src/main/engines/codex-runtime.ts`:64,98-104,124-147,176,180 | (1) `L127` emits `session:error` right before `host.onEnded()` (`L146`) on crash, locking group deliveries to `'failed'`. (2) `L180` sets `s.finished = pumpCodex(...)`; if `send()` is called while `s.running === true`, `pumpCodex` returns `undefined` at `L64`, overwriting `s.finished` with `undefined` and breaking `whenIdle()`. (3) `L176` `isAlive()` returns `!s.ended && !closing` without checking `hasNativeCodexSession(id)` or hooking unexpected idle `nativeCodex` exit (`codex-native.ts:128`). |
| `NN-06` (`protocol-lines.ts`, `codex-native.ts`, `native-sessions.ts`, `codex.ts`) | Round 2 High | **High** | Missing `lines.on('error')` crash handlers & unbounded JSONL `buffer += chunk` (`O(N^2)`) | `src/main/protocol-lines.ts`:6-12; `src/main/codex-native.ts`:119,125; `src/main/native-sessions.ts`:33,37; `src/main/codex.ts`:152-170 | (1) `protocolLines` emits `'error'` (`L9`), yet neither `codex-native.ts:119` nor `native-sessions.ts:33` registers an `'error'` listener -> uncaught stream error crashes Node main process. (2) `protocol-lines.ts:8` and `codex.ts:152-155` use unbounded `buffer += chunk` with no `maxLineBytes`. (3) `codex-native.ts:125` and `native-sessions.ts:37` call `child.stdin.write(...)` without checking `writable` or guarding EPIPE. |
| `CAT1-06` / `NN-07` (Process-tree teardown) | Round 1 Minor + Round 2 High | **High** | Incomplete process-tree teardown (`child.kill` instead of `terminateTree`, missing `detached: true` / `windowsHide: true`) | `src/main/codex-native.ts`:184,205; `src/main/native-sessions.ts`:27,44; `src/main/codex.ts`:126,146-147; `src/main/engines/codex-discussion.ts`:50 | `native-sessions.ts` & `codex.ts` omit `detached: process.platform !== 'win32'` and `windowsHide: true`, and call `child.kill()` instead of `terminateTree()`; `codex-discussion.ts:50` spawns `agent_process.py gateway` without `detached: process.platform !== 'win32'`, breaking `terminateTree` `-pid` kill and orphaning child SSH tunnels. |
| `NN-08` / `R2-SEC-06` (Env secret leakage) | Round 2 High | **High** | `childEnv()`, `engineProcessEnvironment()`, `nativeWorkerEnv()`, `agentEnvironment()` leak unrelated secrets & corrupt `PATH` | `src/main/exec.ts`:70-80; `src/main/engines/configuration.ts`:39-47; `src/main/native-worker-env.ts`:5-9; `src/main/agent-access.ts`:32 | (1) `childEnv()` leaks `GEMINI_API_KEY`, `AWS_SECRET_ACCESS_KEY`, `GITHUB_TOKEN`, `GH_TOKEN`, etc. to every spawned child. (2) `engineProcessEnvironment()` strips only 5 prefix families. (3) `nativeWorkerEnv()` (used by `script-monitors.ts`!) leaves `ANTHROPIC_*`, `OPENAI_*`, `DEEPSEEK_API_KEY`, `CLINE_API_KEY`, `GEMINI_API_KEY` intact! (4) `agentEnvironment(employeeId)` overwrites `PATH` with `process.env.PATH` (dropping `workRoot/.aexus-bot/bin`, `managerCliRoot`, `NODE_DIRS`) and inserts `undefined` keys. |
| `R2-SEC-05` (Non-constant-time auth) | Round 2 High | **High** | Non-constant-time token comparison & uncached `control.token` sync reads | `src/main/agent-access.ts`:15-22 (`authenticate`); `src/main/remote-agent-access.ts`:47 | `agent-access.ts:18-19` uses `===` on SHA-256 hex strings and calls `fs.readFileSync(control.token)` on every auth check; `remote-agent-access.ts:47` uses `request.auth !== token`. |
| `NN-12` (Dead code & single-line bloat) | Round 2 Medium | **Medium** | Unreachable `codex.ts:107` branch; `native-workers.ts` (53 KB single-line bloat); duplicate JSONL RPC | `src/main/codex.ts`:107; `src/main/native-workers.ts`:1-437; `src/main/codex-native.ts`:119-189; `src/main/native-sessions.ts`:28-44 | `codex.ts:107` `...(args.remote ? [] : ...)` is dead after `L105` return; `native-workers.ts` has 500–800 char minified lines; `codex-native.ts` & `native-sessions.ts` duplicate JSONL framing & shutdown timers. |
| `R2-PRF-01` (`readStore`) | Round 2 Net-New | **Medium** | 15 mutable `readStore()` callers in Seat 08 owned files | `agent-access.ts` (3), `codex-native.ts` (4), `engines/codex-runtime.ts` (5), `native-workers.ts` (1), `remote-agent-access.ts` (2) | Read-only lookups deep-clone `Store`. |

---

## 3. Disjoint File Ownership

### Writable Files (Exclusive to Seat 08 — 16 existing + test)
- `src/main/agent-access.ts`
- `src/main/codex-executor.ts`
- `src/main/codex-native.ts`
- `src/main/codex.ts`
- `src/main/engines/codex-discussion.ts`
- `src/main/engines/codex-runtime.ts`
- `src/main/engines/configuration.ts`
- `src/main/engines/executable.ts`
- `src/main/exec.ts`
- `src/main/native-sessions.ts`
- `src/main/native-tool-result.ts`
- `src/main/native-worker-env.ts`
- `src/main/native-workers.ts`
- `src/main/protocol-lines.ts`
- `src/main/remote-agent-access.ts`
- `src/main/remote-agent-process.ts`
- `test/seat-08-r2-codex-isolation-test.mjs` **(new)**

### Forbidden Neighbor Files (Do NOT Modify)
- `src/main/engines/jsonl-rpc-client.ts` & other `src/main/engines/*` (Seat 07)
- `src/main/script-monitors.ts`, `src/main/script-monitor-process.ts` (Seat 09)
- `src/main/sessions.ts`, `src/main/runtime.ts` (Seat 06)
- `src/main/web/auth.ts` (Seat 04)
- `src/main/tunnel.ts`, `src/main/cloud-hosts.ts` (Seat 10)
- `Modules/Tunnel/*.py` (Seat 11)
- Existing `test/seat-09-engines-and-scheduler-test.mjs` (read-only)

---

## 4. Cross-Seat Interface Contracts

### Inbound Dependencies
1. **Seat 05 (`src/main/store.ts`)**: `readStoreReadOnly()`.
2. **Seat 10 (`src/main/tunnel.ts`)**: `RemoteTarget`, `python()`, `tunnelConfig()` (frozen Wave-1 referenced contracts).
3. **Seat 07 (`src/main/engines/contract.ts`, `src/main/engines/jsonl-rpc-client.ts`)**: `EngineDriver`, `EngineHost`.

### Outbound Guarantees
1. **To Seat 04 (`web/auth.ts`) & Seat 03 (`server.ts`)**:
   - `authenticate(token: string)` in `src/main/agent-access.ts` uses `crypto.timingSafeEqual` on fixed-length 32-byte SHA-256 digests and caches `control.token` by `(mtimeMs, size)` (invalidated on mtime/size/error), preserving exact return type & error messages.
2. **To Seat 09 (`script-monitors.ts`, `script-monitor-process.ts`) & Seat 07 (`engines/*`)**:
   - `nativeWorkerEnv(extra?)` strips **all** Core tokens (`AGENTS_*`, `AEXUS_*`) AND **all** provider/cloud secrets (`ANTHROPIC_*`, `CLAUDE_*`, `OPENAI_*`, `GEMINI_*`, `GOOGLE_API_KEY`, `DEEPSEEK_*`, `CLINE_*`, `PI_*`, `OPENROUTER_*`, `GROQ_*`, `XAI_*`, `AWS_*`, `AZURE_*`, `GITHUB_TOKEN`, `GH_TOKEN`, `NPM_TOKEN`, `SLACK_*`, `NOTION_*`).
   - `childEnv(cwd?, workRoot?)` strips cloud/SCM/provider credentials from `process.env` unless explicitly passed via `extra`, while preserving `PATH` (`workRoot/.aexus-bot/bin`, `managerCliRoot`, `NODE_DIRS`) and standard OS runtime variables.
   - `agentEnvironment(employeeId, basePath?)` merges onto `childEnv(cwd, workRoot).PATH` (never overwriting with bare `process.env.PATH`) and omits keys whose value is `undefined`.
3. **To Seat 06 (`sessions.ts`)**:
   - `codex-runtime.ts`: `isAlive()` reflects real `nativeCodex` liveness; unexpected connection/process death calls `host.onEnded(id, reason)` without emitting `session:error` first; `send()` refuses concurrent calls when `s.running === true` instead of clobbering `s.finished`.

---

## 5. Detailed Upgrade & Refactoring Design

### 5.1 Harden `protocol-lines.ts`, `codex-native.ts`, `native-sessions.ts`, `codex.ts`, `codex-discussion.ts` (`NN-06`, `NN-07`)
1. **Bounded `protocolLines` (`src/main/protocol-lines.ts:6-12`)**:
   - Add `maxLineBytes = 16 * 1024 * 1024` (configurable option). Buffer chunks without quadratic concatenation until `\n` is found; if line length exceeds `maxLineBytes`, emit `'error'` with `Error('Protocol line exceeded maximum length')` and stop consuming stream.
   - Add safe helper `safeWriteJsonLine(stream, payload): boolean` checking `stream?.writable && !stream.destroyed && !stream.writableEnded` with `try/catch` guarding synchronous EPIPE.
2. **Attach `lines.on('error', ...)` & `terminateTree` (`codex-native.ts`, `native-sessions.ts`, `codex.ts`)**:
   - In `codex-native.ts:119` and `native-sessions.ts:33`, attach `lines.on('error', err => { ... })` rejecting pending RPC calls and closing the child cleanly rather than crashing the Node main process.
   - Use `detached: process.platform !== 'win32'` and `windowsHide: true` on `spawn()` in `codex-native.ts` (all modes), `native-sessions.ts`, `codex.ts`, and `codex-discussion.ts:50`.
   - Replace bare `child.kill('SIGTERM')` / `child.kill('SIGKILL')` in `codex-native.ts:184,205`, `native-sessions.ts:27,44`, and `codex.ts:126,146-147` with `terminateTree(child, false)` -> bounded 2000ms timer (`.unref()`) -> `terminateTree(child, true)`.
   - In `codex-executor.ts:56-60`: on WS `socket.close`, escalate `terminateTree(child, false)` -> 1500ms `terminateTree(child, true)` (`clearTimeout` on close).
   - Remove unreachable `args.remote` branch at `codex.ts:107`.

### 5.2 Fix `codex-runtime.ts` Crash Order, `s.finished` Clobber & Idle Death (`CAT1-03`, `NN-02`)
1. **`L64, L180`**: Guard `driver.send()` at entry: `if (s.running) throw Error('Codex turn is already running')` so `pumpCodex` can never return `undefined` and clobber `s.finished`.
2. **`L176` (`isAlive()`) & Idle Exit Hook (`codex-native.ts:128`)**:
   - Export `onNativeCodexExit(id, handler)` or pass `onExit` callback into `ensureNativeCodexSession` in `codex-native.ts`. When the `nativeCodex` child dies while idle (between turns), mark `s.ended = true` and call `host.onEnded?.(id, 'Codex native process exited unexpectedly')` immediately, and make `isAlive()` check `!s.ended && !closing && (!connected || hasNativeCodexSession(id))`.
3. **`L124-147` (`CAT1-03`)**:
   - When `pumpCodex` catches an unexpected stream/process disconnect (`!s.ended` and process/RPC died mid-turn), invoke `host.onEnded?.(id, message)` directly **without** emitting `session:error` right before `host.onEnded` (while keeping `session:error` for in-turn protocol/model errors where the process stays alive).

### 5.3 Fix Env Secret Isolation (`exec.ts`, `configuration.ts`, `native-worker-env.ts`, `agent-access.ts`)
1. Define canonical `STRIPPED_SECRET_ENV_KEYS` & `STRIPPED_SECRET_ENV_PATTERNS` (`/^AGENTS_/`, `/^AEXUS_/`, `/^ANTHROPIC_/`, `/^CLAUDE_/`, `/^OPENAI_/`, `/^GEMINI_/`, `/^GOOGLE_API_KEY$/`, `/^DEEPSEEK_/`, `/^CLINE_/`, `/^PI_/`, `/^OPENROUTER_/`, `/^GROQ_/`, `/^XAI_/`, `/^AWS_/`, `/^AZURE_/`, `/^GITHUB_TOKEN$/`, `/^GH_TOKEN$/`, `/^NPM_TOKEN$/`, `/^SLACK_BOT_TOKEN$/`, `/^NOTION_/`):
   - Apply in `nativeWorkerEnv()` (`native-worker-env.ts:5-9`) so `script-monitors` and workers receive zero host or engine API keys.
   - Apply non-engine-specific cloud/SCM secret stripping (`AWS_*`, `GITHUB_TOKEN`, `GH_TOKEN`, `NPM_TOKEN`, `GEMINI_API_KEY`, etc.) in `childEnv()` (`exec.ts:70-80`) and full engine-secret stripping in `engineProcessEnvironment()` (`configuration.ts:39-47`).
2. Fix `agentEnvironment(employeeId)` (`agent-access.ts:32`):
   - Build on `childEnv(cwd, workRoot)` so `PATH` preserves `workRoot/.aexus-bot/bin`, `managerCliRoot`, and `NODE_DIRS`.
   - Only set `AEXUS_BOT_TOKEN` and `AEXUS_BOT_URL` when non-empty strings (never assigning `undefined` values).

### 5.4 Constant-Time Auth & `native-workers.ts` Formatting (`agent-access.ts`, `remote-agent-access.ts`, `native-workers.ts`)
1. In `agent-access.ts:15-22`:
   - Cache `control.token` SHA-256 digest `Buffer` keyed by `(mtimeMs, size)`; compare via `timingSafeEqual(digestBuf, expectedBuf)` (fixed 32-byte SHA-256 buffers); also compare agent token hashes with `timingSafeEqual` over 32-byte `Buffer.from(..., 'hex')` (rejecting malformed lengths before comparing).
2. In `remote-agent-access.ts:47`:
   - Compare `SHA-256(request.auth)` vs `SHA-256(token)` with `crypto.timingSafeEqual`.
3. Reformat `src/main/native-workers.ts` (437 dense single-line blocks / 53 KB) into readable multi-line TypeScript (or split helper if >800 LOC) with zero behavioral change, and migrate all 15 `readStore()` calls across Seat 08 files (`agent-access.ts` 3, `codex-native.ts` 4, `codex-runtime.ts` 5, `native-workers.ts` 1, `remote-agent-access.ts` 2) to `readStoreReadOnly()`.

---

## 6. Verification Plan

1. **Existing Regression Checks** (read-only):
   ```sh
   npm run typecheck
   npm run build
   node test/seat-09-engines-and-scheduler-test.mjs
   node test/architecture-boundaries-test.mjs
   ```
2. **New Regression Suite (`test/seat-08-r2-codex-isolation-test.mjs`)**:
   - **Test 1 (`NN-06` `protocolLines` Error & Cap)**: Emit a >`maxLineBytes` frame into `protocolLines`; assert `'error'` fires without OOM, and verify `codex-native` / `native-sessions` attach `'error'` listeners so stream errors never throw `ERR_UNHANDLED_ERROR`.
   - **Test 2 (`NN-02` & `CAT1-03` `codex-runtime` Crash & `s.finished`)**: Assert overlapping `driver.send()` throws without clobbering `s.finished`; kill an idle `nativeCodex` child and verify `isAlive() === false` and `host.onEnded` fires; kill mid-turn and verify `host.onEnded` fires without preceding `session:error`.
   - **Test 3 (`NN-07` `terminateTree` & `detached`)**: Spawn `codex-discussion` / `native-sessions` with a grandchild `sleep` process, close/cancel, and assert grandchild PID is terminated cleanly (no orphan).
   - **Test 4 (`R2-SEC-06` Env Secret Isolation)**: Populate `process.env` with `GEMINI_API_KEY`, `AWS_SECRET_ACCESS_KEY`, `GITHUB_TOKEN`, `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`; assert `nativeWorkerEnv()`, `childEnv()`, and `engineProcessEnvironment()` strip them appropriately while `agentEnvironment()` preserves `workRoot/.aexus-bot/bin` in `PATH`.
   - **Test 5 (`R2-SEC-05` `timingSafeEqual` Auth)**: Exercise `agent-access.ts` `authenticate()` and `remote-agent-access.ts` token validation with valid, wrong-length, and differing tokens + `control.token` rotation cache invalidation.
