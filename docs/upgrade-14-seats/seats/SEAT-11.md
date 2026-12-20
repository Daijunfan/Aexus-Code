# Seat 11 — Chats Native WebView Drivers, RelayEngine & Chats Store

## 1. Seat Identity & Wave
- **Seat**: `11` (`SEAT-11`)
- **Title**: Chats Native WebView Drivers, RelayEngine & Chats Store
- **Execution Wave**: **Wave 2** (consumes `isUsingIsolatedTestHome()` from Seat 10 `bot-bridge/native-host.ts` and async atomic persistence primitives from Seat 06 `atomic-file.ts`)
- **Dependencies**:
  - **Seat 06** (`src/main/atomic-file.ts`, `src/main/history-writer.ts` — async atomic persistence patterns)
  - **Seat 10** (`src/main/bot-bridge/native-host.ts` — `NativeWebHost` and exported `isUsingIsolatedTestHome()`)

---

## 2. Assigned Audit Findings

| Canonical ID | Summary | Exact File Paths, Symbols & Line Ranges | Verified Root Cause |
|---|---|---|---|
| `CAT4-05` | `chats/store.ts` `persistCharacterSync` blocks event loop with full sync index rewrite | `src/main/chats/store.ts` (`constructor`:106–125, `persistCharacterSync`:164–179, `recoverInterruptedRounds`:689–733, `flushSync`:735–745) | Every character mutation (`create`, `update`, `updateRound`, `recoverInterruptedRounds`, etc.) calls `persistCharacterSync`, which synchronously runs `structuredClone(character)`, `atomicJson(file, snapshot, true, 'background')` (sync `writeFileSync`+`fsync`), `readIndexRaw()` (`readFileSync`), sorts `idx.characters`, and calls `writeIndexAtomic(...)` (`atomicJson` sync) on the main thread—even though `enqueueCharacterWrite` and `enqueueIndexWrite` already exist as async queues! |
| `CAT5-02` | Native WebView drivers bloat (`chats/native/*`, 16.7k LOC) & provider drift | `src/main/chats/native/chatgpt-driver.ts` (3,826 LOC), `gemini-driver.ts` (2,718 LOC), `grok-driver.ts` (2,370 LOC), `deepseek-driver.ts` (1,176), `qwen-driver.ts` (1,002), `claude-driver.ts` (901), `kimi-driver.ts` (897), `doubao-driver.ts` (841), `claude-code-driver.ts` (751), `webview-helper.ts` (1,660); `src/main/chats/adapters/providers.ts` (1,053); `src/main/chats/relay-engine.ts` (`DEFAULT_CHROME_SYNC_PROVIDERS`:57, 278, 444) | 1. Eight drivers copy-paste `triggerInteractiveAction` (~560 LOC total) nearly verbatim.<br>2. Drivers (`gemini-driver.ts`, `chatgpt-driver.ts`, etc.) and `webview-helper.ts` copy-paste inline DOM helpers (`toMarkdown`, `isVis` / `isVisible`) dozens of times inside `executeInView` template strings.<br>3. `claude-code-driver.ts:100` duplicates `isUsingIsolatedTestHome()`.<br>4. `relay-engine.ts` maintains its own `DEFAULT_CHROME_SYNC_PROVIDERS` list (`57`) separate from `providers.ts` (`PROVIDERS`), risking provider sync drift. |
| `CAT6-01` | 8x copy-pasted `triggerInteractiveAction` abort/slot/activeStreams bugs & `GeminiNativeDriver.confirmResearch` bugs | `src/main/chats/native/{chatgpt,claude,deepseek,doubao,gemini,grok,kimi,qwen}-driver.ts` (`triggerInteractiveAction`); `src/main/chats/native/gemini-driver.ts` (`confirmResearch`:2455–2595, `triggerInteractiveAction`:2597–2660); `src/main/chats/native/chatgpt-driver.ts`:3696–3791 | 1. Across all 8 drivers' `triggerInteractiveAction` and `GeminiNativeDriver.confirmResearch`:<br>  - `this.activeStreams` is never incremented/decremented in `try/finally`, so `getProtocolDiagnostics()` reports `activeStreams: 0` during interactive actions/research.<br>  - `this.activeStops` is never registered, so `driver.stop()` cannot cancel an active `confirmResearch` or `triggerInteractiveAction` run.<br>  - When `opts.signal.aborted` exits the `while` polling loop (`gemini-driver.ts:2508`, `chatgpt-driver.ts:3741`), it **returns `{ confirmed: true, result }` / `{ triggered: true, result }` with `researchState: { stage: 'completed' }`** instead of reporting cancellation/abort!<br>  - `setTimeout(r, 400)` / `setTimeout(r, 300)` ignores `opts.signal` (delaying abort response).<br>2. In `GeminiNativeDriver.confirmResearch`:<br>  - `snap` null handling (`2544–2548`) breaks out after just 2 null ticks even before `researchStarted` is true, returning `{ confirmed: true, result: { fullText: '' } }` prematurely.<br>  - `quietTicks` only checks `fullText && !snap.generating`, so if `confirmResearch` clicks "Start research" and Gemini enters a slow research phase before producing panel text, transient errors or signal aborts misreport `completed`. |
| `CAT6-02` | `RelayEngine.confirmCharacterResearch` resource/listener leak & unawaited lock | `src/main/chats/relay-engine.ts` (`confirmCharacterResearch`:1539–1649) | 1. `confirmCharacterResearch` adds `runId` to `this.activeRuns` (`1552`) and `this.runBuffers` (`1553`) and fires `void this._withCharacterLock(id, ...)` (`1569`) asynchronously. If the character lock rejects or throws before entering `try`, or if `driver.confirmResearch` succeeds with `res.confirmed === false && !res.error`, `runBuffers` status stays `'running'` or `activeRuns` is leaked.<br>2. `runBuffers` entries and stream subscribers are never pruned/transitioned to terminal `done`/`error`/`aborted` consistently when `confirmResearch` is cancelled via `stopRun(runId)` while queued behind `_withCharacterLock` (`1569`).<br>3. When `latestRound` is missing (`!latestRound`), `updateRound` (`1613`) updates a non-existent `roundId` (`cr_${randomUUID()}`) silently. |

---

## 3. Disjoint File Ownership

### Writable Files (Seat 11 Only)
- `src/main/chats/**/*.ts` (including new shared helper `src/main/chats/native/interactive-action.ts` & `src/main/chats/native/dom-snippets.ts`)
- `src/shared/chats.ts`
- `src/shared/chats-capabilities.ts`
- `src/shared/chat-workflows.ts`
- `src/shared/board-engine.ts`
- **New regression tests**: `test/seat-11-*.mjs`

### Explicitly Forbidden Neighbor Files (DO NOT MODIFY)
- `src/main/bot-bridge/*.ts` (Seat 10 — Seat 11 imports `isUsingIsolatedTestHome` from `../bot-bridge/native-host`)
- `src/main/atomic-file.ts`, `src/main/history-writer.ts` (Seat 06)
- `src/renderer/src/components/chats/*` (Seat 14)
- Existing test files (`test/chats-core-test.mjs`, `test/chats-adapters-test.mjs`, `test/chats-native-protocol-test.mjs`, `test/chats-profile-sync-test.mjs`, `test/chats-gemini-research-state-test.mjs`) are **read-only**.

---

## 4. Cross-Seat Interface Contracts

1. **Consume `isUsingIsolatedTestHome()` (`INTERFACE_CONTRACTS.md §4.6`, Seat 10 → Seat 11)**:
   - Remove local `isUsingIsolatedTestHome()` in `src/main/chats/native/claude-code-driver.ts:100` and import it from `../../bot-bridge/native-host`.
2. **`PROVIDER_META` / `PROVIDERS` Single Source of Truth (`INTERFACE_CONTRACTS.md §4.7`, Seat 11 internal)**:
   - Extend `PROVIDER_SYNC_CONFIG` / `PROVIDERS` in `src/main/chats/adapters/providers.ts` with `cookieSyncDomains`, `authCookieNames`, and `autoSyncEnabled`.
   - Remove `DEFAULT_CHROME_SYNC_PROVIDERS`, `CHROME_COOKIE_SYNC_DOMAINS`, and `CHROME_SYNC_AUTH_COOKIE_NAMES` duplicates from `src/main/chats/relay-engine.ts` and read them from `providers.ts`.

---

## 5. Detailed Upgrade & Refactoring Design

### 5.1 Shared `runInteractiveAction()` Helper & `CAT6-01` / `CAT5-02` Fixes
1. Create `src/main/chats/native/interactive-action.ts`:
   - Extract the 8x duplicated `triggerInteractiveAction` loop into one shared configurable helper `runNativeInteractiveAction(ctx)` parameterized by:
     - `providerId`, `origin`, `streamEndpoint`, `defaultUrl`, `extractConvId`
     - `turnSelectors`, `extraContainerSelectors`, `buttonLabels`, `responseEvalScript`
     - `driverState`: `{ activeStreamsRef, activeStops, onMetrics }`
   - Fix all 4 `CAT6-01` bugs in this single shared implementation (and in `GeminiNativeDriver.confirmResearch`):
     1. Increment `activeStreams` in `try` and decrement in `finally`; update `lastMetrics` & `lastUpdatedAt`.
     2. Register an abort/stop handler in `activeStops.set(opts.characterId, stopFn)` and delete it in `finally` (only if it matches our `stopFn`).
     3. Use an abort-aware `sleepWithSignal(ms, opts.signal)` helper; if `opts.signal.aborted` becomes true at any point, throw/return `{ triggered: false, aborted: true, error: 'Aborted' }` (never `{ confirmed: true, researchState: { stage: 'completed' } }`!).
     4. Track `abort` cleanly before polling, and guard transient null `executeInView` snapshots (`nullCount < 5` before aborting, distinct from post-start quiet completion).
2. Create `src/main/chats/native/dom-snippets.ts`:
   - Export single canonical JS string snippets `DOM_IS_VISIBLE_SNIPPET` and `DOM_TO_MARKDOWN_SNIPPET` (matching `webview-helper.ts` semantics) so all drivers interpolate one tested source instead of duplicating 40+ inline copies (`CAT5-02`).

### 5.2 `RelayEngine.confirmCharacterResearch` Leak & State Fix (`CAT6-02`)
1. `src/main/chats/relay-engine.ts` (`1539–1649`):
   - Pre-check `if (!latestRound) throw Error('当前没有待确认的研究计划。')` (or ensure round creation if needed) before allocating `runId`/`runBuffers`/`activeRuns`.
   - Wrap the entire post-allocation async body (including waiting on `_withCharacterLock(id, ...)`) in `try { ... } finally { this.activeRuns.delete(runId); finalizeRunBuffer(runId); }`.
   - If `ctrl.signal.aborted` fires while waiting for `_withCharacterLock`, skip `driver.confirmResearch`, mark the round `'interrupted'`, emit `'error'` + `'complete'` (`aborted: true`), and clean up `activeRuns` & `runBuffers` (bounded pruning on terminal buffers).
   - If `confirmRes.confirmed === false`, throw `Error(confirmRes.error || 'Research confirmation cancelled')` so the round does not transition to `'done'` with empty text.

### 5.3 `chats/store.ts` Non-Blocking Async Persistence & Coalesced Index (`CAT4-05`)
1. `src/main/chats/store.ts`:
   - Keep `writeQueues` per-character and `indexQueue` serialized, but implement async atomic temp-write + `fsync` + `rename` directly inside `src/main/chats/store.ts` using `fs.promises` (with mode `0o600`) inside `enqueueCharacterWrite` / `enqueueIndexWrite` instead of calling synchronous `atomicJson(..., true, 'background')` on the main thread, reserving synchronous `atomicJson` strictly for `flushSync()` shutdown hooks!
   - Coalesce rapid `index.json` writes (e.g., during streaming chunks or `recoverInterruptedRounds` batch migrations): maintain an in-memory `indexCache` (`IndexFile`) instead of re-reading `index.json` from disk (`readIndexRaw()`) on every `persistCharacterSync`, and write `index.json` once at the end of `recoverInterruptedRounds()` rather than N times inside the `for (const summary of idx.characters)` loop (`723`, `731`).

### 5.4 Driver Monolith Slimming (`CAT5-02`)
- Decompose `chatgpt-driver.ts` (3,826 LOC -> `< 1,800` LOC per module) and `gemini-driver.ts` (2,718 LOC) by extracting protocol/session/eval helpers into cohesive submodules under `src/main/chats/native/` (e.g., `chatgpt-protocol.ts`, `gemini-research.ts`, `interactive-action.ts`, `dom-snippets.ts`) without changing exported driver interfaces.

---

## 6. Verification Plan

### Existing Read-Only Verification Commands
```sh
npm run typecheck
npm run build
node test/chats-core-test.mjs
node test/chats-adapters-test.mjs
node test/chats-native-protocol-test.mjs
node test/chats-profile-sync-test.mjs
node test/chats-gemini-research-state-test.mjs
```

### New Regression Tests (`test/seat-11-*.mjs`)
Create `test/seat-11-chats-drivers-and-store-test.mjs`:
1. `CAT6-01`: Mock `NativeWebHost` tests `runNativeInteractiveAction` and `GeminiNativeDriver.confirmResearch`:
   - `activeStreams` increments during execution and returns to `0` on success, error, and abort.
   - `activeStops` cancels an in-flight action/research run.
   - Aborting via `AbortSignal` returns `{ triggered: false }` / `{ confirmed: false }` and NEVER marks `researchState.stage = 'completed'`.
2. `CAT6-02`: `RelayEngine.confirmCharacterResearch` cleans up `activeRuns` and transitions `runBuffers` on pre-lock abort, rejection, and `confirmed: false`.
3. `CAT4-05`: `ChatsStore.recoverInterruptedRounds()` and concurrent `updateRound()` calls persist valid JSON via async atomic writes with at most 1 batched index write during recovery and consistent `flushSync()` shutdown behavior.
4. `CAT5-02`: `relay-engine.ts` derives Chrome sync providers and cookie domains solely from `providers.ts`.
