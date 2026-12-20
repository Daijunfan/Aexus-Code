# SEAT-09: Scheduler & Script Monitors Reliability & Performance

---

## 1. Seat Identity & Wave
- **Seat**: `09`
- **Title**: Scheduler & Script Monitors Reliability & Performance (`scheduler/service.ts` decomposition, wake/backoff, AbortSignal, secret strip, debounced `lastEventId`)
- **Execution Wave**: **Wave 2** (Consumes Wave 1 `readStoreReadOnly()` from Seat 05, `nativeWorkerEnv()` secret isolation from Seat 08, and `AbortSignal`-aware session startup/close from Seat 06; emits `schedule:*` events consumed by Wave 1 Seat 03 tray & Wave 3 Seat 30 UI.)
- **Scope Boundary**: Strictly scoped to `Aexus-Bot` (`0.58.1` on `main`). Preserve `schedules.json` / `schedule-runs.jsonl` / `script-monitors.json` on-disk schema and graceful stop re-arm (`rearmOnGracefulStop`) guarantees.

---

## 2. Assigned Audit Findings

| Finding ID | Origin | Severity | Title | Exact Files, Symbols & Lines | Root Cause |
|---|---|---|---|---|---|
| `NN-10` / `R2-ENG-02` (polling) | Round 2 Medium | **Medium** | `scheduler/service.ts` polls unconditionally every 250ms and hammers busy/cooldown employees | `src/main/scheduler/service.ts`:368,553-599,669-715 (`tick`, `drainEvent`) | `setInterval(tick, 250)` (`L368`) wakes 4x/sec regardless of `nextAt` or pending events, and calls `drainEvent(item)` 4x/sec for any buffered `pendingEvents`, repeatedly executing `validateDelegation()` + `assertEmployeeReady()` + `reserveEmployee()` while the target employee is busy or in cooldown. |
| `NN-10` / `R2-ENG-02` (shutdown hang) | Round 2 Medium | **Medium** | `stopScheduler()` blocks on SSH `checkRemote`/`prepareRemote` timeouts during `executeTask` | `src/main/scheduler/service.ts`:783-800 (`stopScheduler`); `src/main/scheduler/execute.ts`:75,91 | `stopScheduler()` aborts `item.controller` (`L798`) and `await Promise.all([...active.values()].map(item => item.done))` (`L799`), yet `executeTask` (`execute.ts:91`) calls `startSession({ cardId, delegation }, owner)` without `signal` (or abort race), blocking shutdown until SSH times out. |
| `NN-11` / `R2-ENG-02` (`script-monitors.ts` I/O) | Round 2 Medium | **Medium** | `script-monitors.ts` performs sync read+parse+`atomicJson` rewrite on every stdout chunk | `src/main/script-monitors.ts`:52,59-75 | Every stdout `data` chunk containing JSONL IDs (`L73`) calls `update(id, { lastEventId }, ...)`, executing synchronous `readFileSync` + `JSON.parse` + `atomicJson` rewrite of `script-monitors.json`. |
| `NN-08` / `R2-SEC-06` (`script-monitors`) | Round 2 High | **High** | Script monitors inherit engine API keys via `nativeWorkerEnv()` | `src/main/script-monitors.ts`:50; `src/main/script-monitor-process.ts`:11 | Uses `nativeWorkerEnv()`, which previously leaked `ANTHROPIC_*`, `OPENAI_*`, `DEEPSEEK_API_KEY`, `CLINE_API_KEY`, `GEMINI_API_KEY` to arbitrary user script monitors (jointly fixed by Seat 08 stripping engine keys in `nativeWorkerEnv()` + explicit defense-in-depth scrub in `script-monitor-process.ts`). |
| `NN-12` / `R2-CLN-07` (`scheduler/service.ts` bloat) | Round 2 Medium | **Medium** | `src/main/scheduler/service.ts` is a 1,085-LOC monolith | `src/main/scheduler/service.ts`:52-173,184-294,1-1085 | Mixes JSONL run-log persistence/compaction (`L52-173`), schedule validation/patch merging (`L184-294`), event queueing, backoff/tick scheduling, and RPC handlers in a single 1,085-LOC file. |
| `R2-PRF-01` (`readStore`) | Round 2 Net-New | **Low** | 3 `readStore()` callers in Seat 09 files | `src/main/scheduler/access.ts` (1), `src/main/scheduler/event-access.ts` (2) | Read-only delegation/employee lookup clones `Store`. |

---

## 3. Disjoint File Ownership

### Writable Files (Exclusive to Seat 09 — 11 existing + 2 decomposed modules + test)
- `src/main/scheduler/access.ts`
- `src/main/scheduler/channel-policy.ts`
- `src/main/scheduler/event-access.ts`
- `src/main/scheduler/execute.ts`
- `src/main/scheduler/service.ts`
- `src/main/scheduler/time.ts`
- `src/main/script-monitor-process.ts`
- `src/main/script-monitors.ts`
- `src/shared/schedule-schema.ts`
- `src/shared/scheduler.ts`
- `src/shared/script-monitors.ts`
- `src/main/scheduler/run-log.ts` **(new — extracted from `scheduler/service.ts:52-173`)**
- `src/main/scheduler/validation.ts` **(new — extracted from `scheduler/service.ts:184-294`)**
- `test/seat-09-r2-scheduler-monitors-test.mjs` **(new)**

### Forbidden Neighbor Files (Do NOT Modify)
- `src/main/native-worker-env.ts`, `src/main/exec.ts` (Seat 08)
- `src/main/sessions.ts`, `src/main/runtime.ts` (Seat 06)
- `src/main/store.ts` (Seat 05)
- Existing `test/seat-09-engines-and-scheduler-test.mjs` (read-only)

---

## 4. Cross-Seat Interface Contracts

### Inbound Dependencies
1. **Seat 08 (`src/main/native-worker-env.ts`)**: `nativeWorkerEnv()` strips all `AGENTS_*`, `AEXUS_*`, and engine/cloud API keys.
2. **Seat 06 (`src/main/sessions.ts`)**: `startSession`, `sendMessage`, `isSessionQueueing` (called from `scheduler/execute.ts`).
3. **Seat 05 (`src/main/store.ts`, `src/main/atomic-file.ts`)**: `readStoreReadOnly()`, `atomicJson()`.

### Outbound Guarantees
1. **To Seat 03 (`index.ts`) & Seat 17 (`domains/*`) & Seat 30 (`SettingsSchedulesView.tsx`)**:
   - `src/main/scheduler/service.ts` retains all public exports (`startScheduler`, `stopScheduler`, `listSchedules`, `createSchedule`, `updateSchedule`, `deleteSchedule`, `runScheduleNow`, `notifyChannelSchedule`, `notifySessionSchedule`, `reconcileSchedules`, `isTransientScheduledSshError`, etc.).
   - `stopScheduler()` settles cleanly within a bounded abort grace window even if a remote SSH `startSession()` is hanging.

---

## 5. Detailed Upgrade & Refactoring Design

### 5.1 Decompose `src/main/scheduler/service.ts` (1,085 LOC -> ~620 LOC)
1. **`src/main/scheduler/run-log.ts`**:
   - Extract JSONL run-log loading, appending, rotation/compaction (`RUN_COMPACT_THRESHOLD`), and `pruneRunsInMemory` (`service.ts:52-173`). Preserve identical `schedule-runs.jsonl` line format and interrupted-run recovery on startup.
2. **`src/main/scheduler/validation.ts`**:
   - Extract `validateScheduleInput`, `mergeSchedulePatch`, `normalizeInput`, and `scheduleScope` (`service.ts:184-294`), keeping deep-merge semantics for `action`, `rule`, `plan`, and `window`.

### 5.2 Replace 250ms Busy Polling with Wake-on-Event + `nextAt` Timer + Per-Employee Backoff (`scheduler/service.ts`)
1. **Event-Driven & Precision `nextAt` Timer**:
   - Replace `setInterval(tick, 250)` (`L368`) with a single dynamic `setTimeout` (`scheduleNextWake()`) computed from `Math.min(earliestDueJobNextAt, earliestBackoffWakeAt, MAX_RECONCILE_IDLE_MS)` (capped at e.g. 60s for clock-drift safety, `.unref()`'d).
   - Trigger `wakeScheduler()` immediately when:
     - A schedule is created, updated, enabled, or triggered via `runScheduleNow`.
     - `notifyScheduleEvent` / `notifyChannelSchedule` / `notifySessionSchedule` enqueues a pending event.
     - An active run finishes or an employee session finishes a turn (`session:turn-end` / `session:closed` hook).
2. **Per-Employee Retry Backoff (`drainEvent`)**:
   - Track `employeeRetryAfter = new Map<string, { until: number; consecutiveFails: number }>()` (exponential backoff: `500ms -> 1s -> 2s -> 5s`, reset to `0` on `wakeScheduler` triggered by `session:turn-end` / `session:closed` for that `employeeId`!).
   - While `Date.now() < entry.until`, `drainEvent` skips `validateDelegation()` / `assertEmployeeReady()` / `reserveEmployee()` completely, eliminating 4x/sec wasted work when an employee is busy.

### 5.3 Propagate `AbortSignal` into `executeTask` (`scheduler/execute.ts`, `scheduler/service.ts`)
1. In `scheduler/execute.ts:75-115`:
   - Accept `signal?: AbortSignal` and check `signal?.aborted` before each phase (`validateDelegation`, `startSession`, `sendMessage`).
   - Race `startSession({ cardId, delegation }, owner)` against `abortPromise(signal)` so when `stopScheduler()` (or job deletion/timeout) aborts `item.controller`, `executeTask` settles immediately with `'cancelled'` (`Service is stopping`), while a detached cleanup handler closes any late-resolving `startSession` handle cleanly if it finishes after abort!
   - Also bound `stopScheduler()` `await Promise.all(...)` with an emergency safety timeout (e.g. `10_000ms` after abort) as a belt-and-suspenders guard, ensuring `rearmOnGracefulStop` still runs cleanly.

### 5.4 Debounced `lastEventId` & Defense-in-Depth Secret Scrub (`script-monitors.ts`, `script-monitor-process.ts`)
1. **Debounced `lastEventId` Persistence (`src/main/script-monitors.ts:52,59-75`)**:
   - Keep `pendingLastEventIds = new Map<string, string>()` in memory; update in-memory monitor state immediately when JSONL event IDs arrive on stdout, and schedule a debounced flush (`setTimeout(..., 500)` per monitor, `.unref()`) to persist `lastEventId` once instead of reading/rewriting `script-monitors.json` on every stdout chunk.
   - Flush all `pendingLastEventIds` synchronously/deterministically on monitor process exit and `stopScriptMonitors()`.
2. **Defense-in-Depth Env Scrub (`src/main/script-monitor-process.ts:11`)**:
   - Rely on Seat 08's hardened `nativeWorkerEnv()`, AND explicitly filter out any env var matching `/_(KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|AUTH)$/i` or `^(ANTHROPIC|CLAUDE|OPENAI|GEMINI|GOOGLE_API|DEEPSEEK|CLINE|PI|AWS|AZURE|GITHUB|GH|NOTION|SLACK)_` in `spawnMonitor()` before spawning user scripts.
3. Migrate all 3 `readStore()` callers in `scheduler/access.ts` (1) and `scheduler/event-access.ts` (2) to `readStoreReadOnly()`.

---

## 6. Verification Plan

1. **Existing Regression Checks** (read-only):
   ```sh
   npm run typecheck
   npm run build
   node test/seat-09-engines-and-scheduler-test.mjs
   node test/architecture-boundaries-test.mjs
   ```
2. **New Regression Suite (`test/seat-09-r2-scheduler-monitors-test.mjs`)**:
   - **Test 1 (`NN-10` Zero 250ms Busy Spin & Event Wake)**: Create an idle schedule due in 60s and an event schedule whose employee is busy; verify `drainEvent` / `validateDelegation` is NOT called 4x/sec during a 1s wait (backoff respected), and wakes immediately (<50ms) when employee turn completion hook fires.
   - **Test 2 (`NN-10` `stopScheduler()` Fast Abort Under Hanging `startSession`)**: Stub/hang `startSession` for 30s inside `executeTask`, call `stopScheduler()`, and assert `stopScheduler()` resolves in <500ms with run status `'cancelled'` and `rearmOnGracefulStop` intact.
   - **Test 3 (`NN-11` Debounced `script-monitors` `lastEventId`)**: Emit 100 rapid JSONL lines from a test script monitor process within 50ms; assert `script-monitors.json` is written <= 3 times while the final `lastEventId` (line 100) is persisted accurately on flush/exit.
   - **Test 4 (`NN-08` Script Monitor Env Secret Scrub)**: Populate `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`, `GITHUB_TOKEN`; spawn a script monitor dumping `process.env` to stdout and assert zero secrets are present.
   - **Test 5 (`NN-12` Decomposition & `readStore()`)**: Verify `scheduler/run-log.ts` and `scheduler/validation.ts` keep 0 runtime cycles and 0 `readStore()` callers remain in Seat 09 files.
