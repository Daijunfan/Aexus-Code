# Seat 21 — Chats Relay Engine, Boards, Adapters & Store

## 1. Seat Identity & Wave
- **Seat**: `21` (`SEAT-21`)
- **Title**: Chats Relay Engine, Boards, Adapters & Store
- **Execution Wave**: **Wave 2** (depends on Wave 1 `readStoreReadOnly()` from Seat 05 `src/main/store.ts`; runs in parallel with Seats 22 and 23)
- **Dependencies**:
  - **Seat 05** (`src/main/store.ts` `readStoreReadOnly()` with tick-scoped stat memo)
  - **Seat 22 / Seat 23** (`src/main/chats/native/index.ts` `NativeDriverRegistry` & `NativeProviderDriver` interfaces — signatures preserved)
  - **Seat 19** (`src/main/bot-bridge/native-host.ts` `getNativeWebHost()`)

---

## 2. Assigned Audit Findings

| Canonical ID | Summary | Exact File Paths, Symbols & Line Ranges | Verified Root Cause |
|---|---|---|---|
| `R2-WEB-01` (High) | Serial `RelayEngine.syncChromeAuth` with inline `ensureView('deepseek:pool')` blocks auth sync | `src/main/chats/relay-engine.ts` (`syncChromeAuth`:239–437, DeepSeek branch:359–371, sequential loop:414–416) | 1. `syncChromeAuth` iterates `for (const pid of targets) results[pid] = await syncOne(pid)` sequentially (`414–416`) across all 8+ auto-sync providers (`getAutoSyncProviderIds`), even though every provider already deduplicates in-flight work by `partitionId` (`chromeAuthSyncFlights`) and operates on an independent Electron session partition.<br>2. When DeepSeek returns `exported.localStorage.userToken` (`359–371`), `syncOne` synchronously awaits `host.ensureView('deepseek:pool', 'deepseek', 'https://chat.deepseek.com/')` (`363`) and `executeInView` (`364`), loading the entire DeepSeek SPA before any remaining providers can sync. |
| `R2-WEB-01` (Medium) | `BoardEngines.tick()` unchecked non-null assertion on `engine.spec.rules.find(...)!` | `src/main/chats/board-engine.ts` (`tick`:280–296, line 285 `const rule=engine.spec.rules.find(r=>r.id===key)!`) | `BoardEngines.tick()` assumes every key in persisted `engine.next` exists in `engine.spec.rules`. If `board-engines.json` holds a stale rule ID (e.g., from crash/manual edit/partial update), `rule` is `undefined` and `upcoming(rule, now, 1)` (`286`) throws an uncaught `TypeError` inside the background `setTimeout` callback, crashing or stalling the scheduler loop. |
| `R2-PRF-01` (Medium) | Remaining mutable `readStore()` clone in `chats/store.ts` | `src/main/chats/store.ts` (`recoverInterruptedRounds`:909 `...readStore()`) | `recoverInterruptedRounds()` calls `readStore()` (`cloneCachedStore(readStoreReadOnly())`) purely to read active employee `avatar` IDs, unnecessarily deep-cloning the full store at startup. |
| `R2-BLT-01` (Cleanliness) | Severe monolith bloat across `chats/relay-engine.ts`, `chats/boards.ts`, `shared/chats.ts`, and `shared/chats-capabilities.ts` | - `src/main/chats/relay-engine.ts` (**2,765 LOC**)<br>- `src/main/chats/boards.ts` (**1,734 LOC**)<br>- `src/shared/chats.ts` (**1,927 LOC**)<br>- `src/shared/chats-capabilities.ts` (**1,526 LOC**) | Four central Chats files each exceed 1,500–2,765 LOC by mixing Chrome/native auth sync, session/history import, streaming run buffers, composer options/connectors, board persistence/access/migration, and large shared schema/catalog tables in single monolithic files. |

---

## 3. Disjoint File Ownership

### Writable Files (`Seat 21` Only — 23 Existing + New Submodules & Tests)
- `src/main/chats/adapters/base.ts`
- `src/main/chats/adapters/fixture.ts`
- `src/main/chats/adapters/index.ts`
- `src/main/chats/adapters/providers.ts`
- `src/main/chats/attachments.ts`
- `src/main/chats/board-engine.ts`
- `src/main/chats/board-program.ts`
- `src/main/chats/boards.ts`
- `src/main/chats/categories.ts`
- `src/main/chats/config.ts`
- `src/main/chats/delegation.ts`
- `src/main/chats/index.ts`
- `src/main/chats/pages.ts`
- `src/main/chats/profile-sync.ts`
- `src/main/chats/relay-engine.ts`
- `src/main/chats/store.ts`
- `src/main/chats/types.ts`
- `src/main/chats/web-features.ts`
- `src/main/chats/workflows.ts`
- `src/shared/board-engine.ts`
- `src/shared/chat-workflows.ts`
- `src/shared/chats-capabilities.ts`
- `src/shared/chats.ts`
- `(new)` Decomposed submodules under `src/main/chats/` (e.g., `relay-auth.ts`, `relay-sessions.ts`, `relay-dispatch.ts`, `relay-run-buffers.ts`, `board-access.ts`, `board-history.ts`, `board-normalization.ts`)
- `(new)` Decomposed submodules under `src/shared/` (e.g., `chats-types.ts`, `chats-commands.ts`, `chats-provider-profiles.ts`, `chats-mode-catalog.ts`) — re-exported cleanly from `src/shared/chats.ts` and `src/shared/chats-capabilities.ts`
- `(new)` Regression tests: `test/seat-21-relay-and-board-engine-test.mjs`

### Explicitly Forbidden Neighbor Files (DO NOT MODIFY)
- `src/main/chats/native/*.ts` (Seats 22 & 23)
- `src/main/domains/chats.ts`, `src/shared/api-registry.ts` (Seat 17)
- `src/main/store.ts` (Seat 05)
- `src/main/bot-bridge/*.ts` (Seats 18, 19, 20)
- `src/renderer/src/components/chats/*` (Seats 27 & 28)
- Existing read-only tests: `test/chats-core-test.mjs`, `test/chats-adapters-test.mjs`, `test/chats-profile-sync-test.mjs`, `test/chats-board-isolation-core-test.mjs`, `test/chats-board-workflow-test.mjs`, `test/chats-delegation-core-test.mjs`, `test/chats-skills-quickboard-core-test.mjs`.

---

## 4. Cross-Seat Interface Contracts

1. **Consume `readStoreReadOnly()` (`INTERFACE_CONTRACTS.md §6`, Seat 05 → Seat 21)**:
   - Replace `readStore()` in `src/main/chats/store.ts:909` with `readStoreReadOnly()`.
2. **Preserve Public Barrel Exports (`src/shared/chats.ts`, `src/shared/chats-capabilities.ts`, `src/main/chats/index.ts`, `src/main/chats/boards.ts`, `src/main/chats/relay-engine.ts`)**:
   - All existing exported types, constants (`CHAT_PROVIDER_IDS`, `CHATS_COMMANDS`, `PROVIDER_CAPABILITY_PROFILES`, `PROVIDER_MODE_CATALOG`, `UNIFIED_CAPABILITIES`, `CHAT_BOARD_PRESETS`), functions, and class methods consumed by `src/main/domains/chats.ts` (Seat 17), `src/main/chats/native/*` (Seats 22–23), and `src/renderer/src/components/chats/*` (Seats 27–28) MUST remain re-exported with identical TypeScript signatures from their existing entry points.
   - Zero circular dependencies introduced in `node test/architecture-boundaries-test.mjs` (`src/shared/*` must never import `src/main/*`).
3. **Preserve `ChatsRuntime` / `RelayEngine` / `ChatBoardStore` / `BoardEngines` Contracts**:
   - `syncChromeAuth` return shape `{ ok, results, nativeAuth }` remains unchanged; `BoardEngines.tick()` preserves existing scheduling semantics while self-healing invalid `engine.next` keys.

---

## 5. Detailed Upgrade & Refactoring Design

### 5.1 Parallel `RelayEngine.syncChromeAuth` & Deferred `deepseek:pool` Hydration (`R2-WEB-01`)
1. **Concurrent Provider Sync (`src/main/chats/relay-engine.ts:414–416`)**:
   - Replace the sequential `for (const pid of targets) results[pid] = await syncOne(pid)` loop with bounded/concurrent `Promise.all` (or concurrency-capped `Promise.allSettled` if needed, preserving exact order in `results` keys):
     ```ts
     const settled = await Promise.all(targets.map(async (pid) => [pid, await syncOne(pid)] as const))
     for (const [pid, res] of settled) results[pid] = res
     ```
   - Also run the trailing `nativeAuth` refresh (`419–433`) via `Promise.all` across uncached `autoSyncProviders` instead of sequential `await host.getAuthStatus(pid)`.
   - Verify `this.extBridge!.getCookies!([...domains])` and `host.importCookies(partitionId, cookies)` handle concurrent per-partition calls cleanly (each `syncOne` already deduplicates by `partitionId` in `this.chromeAuthSyncFlights`).
2. **Deferred `deepseek:pool` `localStorage` Hydration (`359–371`)**:
   - Immediately call `driver?.setSyncedToken?.(rawUserToken)` (so API/header auth works right away without any WebView!).
   - Check if `host.hasView?.('deepseek:pool')` (or active DeepSeek character view) already exists before touching the DOM:
     - If `'deepseek:pool'` does **not** currently have an open view, record a pending flag (`pendingDeepSeekPoolTokenSync = rawUserToken`) or schedule best-effort background hydration **off the critical path** (non-blocking microtask/background promise that does NOT block `syncOne('deepseek')` or `syncChromeAuth` completion), OR hydrate lazily when a DeepSeek view is actually created/requested.
     - If `'deepseek:pool'` already has a warm view, update `localStorage.setItem('userToken', ...)` asynchronously without blocking other providers.

### 5.2 `BoardEngines.tick()` Stale Rule Guard (`R2-WEB-01`)
1. In `src/main/chats/board-engine.ts:283–293`:
   - Replace `const rule = engine.spec.rules.find(r => r.id === key)!` with:
     ```ts
     const rule = engine.spec.rules.find((r) => r.id === key)
     if (!rule) {
       delete engine.next[key]
       this.persist(engine.boardId)
       continue
     }
     ```
   - Also guard `upcoming(rule, now, 1)` inside `recomputeNext` / load normalization so deleted/renamed rule keys in `board-engines.json` are pruned deterministically on load as well as during `tick()`.
   - Wrap per-engine body in `tick()` with error isolation so one malformed board record never aborts `this.arm()` for other boards.

### 5.3 `chats/store.ts` `readStoreReadOnly()` Migration (`R2-PRF-01`)
- In `src/main/chats/store.ts:909`, import and call `readStoreReadOnly()` from `../store` instead of `readStore()`.

### 5.4 Monolith Decomposition (`R2-BLT-01` — Target `<= 600–800 LOC` per File)
1. **`src/main/chats/relay-engine.ts` (2,765 LOC -> `<= 700 LOC` orchestrator)**:
   - `src/main/chats/relay-auth.ts` (new): `syncChromeAuth`, `_probeNativeAuth`, `_applyNativeAuthState`, `refreshProviders`, `getAuthStatus`, error classification (`_isNativeChallengeError`, `_isNativeAuthError`, `_isVendorWideBlockingError`).
   - `src/main/chats/relay-sessions.ts` (new): `getChromeSessions`, `readChromeConversation`, `openChromeConversation`, `importChromeConversation`, `persistHistory`, `archiveMessages`, `saveReplyDocument`, `getRemoteSessions`, `readRemoteConversation`, `openRemoteConversation`, `watchActiveView`, `saveActiveView`.
   - `src/main/chats/relay-run-buffers.ts` (new): `_recordStreamEvent`, `_pruneRunBuffers`, `_finalizeRunBuffer`, `getFollowSnapshot`, `stopRun`, `activeRuns` / `runBuffers` state management.
   - `src/main/chats/relay-dispatch.ts` (new): `sendToCharacters`, `_runCharacterPrompt`, `regenerateRound`, `editAndResendRound`, `confirmCharacterResearch`, `triggerRoundAction`, composer option/connector/model/effort/mode switching.
   - `src/main/chats/relay-engine.ts`: thin facade class `RelayEngine` composing the extracted helpers and preserving every public method & signature.
2. **`src/main/chats/boards.ts` (1,734 LOC -> `<= 600 LOC`)**:
   - `src/main/chats/board-normalization.ts` (new): `normalizeBoardRecord`, `normalizeDefaultSlots`, validation constants (`SAFE_BOARD_ID_RE`, `VALID_ICONS`, etc.).
   - `src/main/chats/board-access.ts` (new): `canUseBoard`, `assertGrantedBoard`, `readGrantedBoard`, `boardAccess`, `validateBoardTargetKeys`, permission checks.
   - `src/main/chats/board-history.ts` (new): `BoardHistoryFile` persistence, turn pruning (`MAX_TURNS_PER_BOARD`), turn CRUD & request deduplication (`boardRequestKey`).
   - `src/main/chats/boards.ts`: `ChatBoardStore` class & public exports re-exported cleanly.
3. **`src/shared/chats.ts` (1,927 LOC -> `<= 600 LOC`) & `src/shared/chats-capabilities.ts` (1,526 LOC -> `<= 550 LOC`)**:
   - Extract `src/shared/chats-types.ts` (domain types: `ChatProviderId`, `ChatRound`, `ChatCharacter`, `ChatBoardDefinition`, `ChatsStreamEvent`, `ChatStatusSnapshot`) and `src/shared/chats-commands.ts` (`EMPLOYEE_CHATS_COMMANDS`, `CHATS_COMMANDS`, helper predicates) — re-exported from `src/shared/chats.ts`.
   - Extract `src/shared/chats-provider-profiles.ts` (`UNIFIED_CAPABILITIES`, `PROVIDER_CAPABILITY_PROFILES`, connector/model helpers) and `src/shared/chats-mode-catalog.ts` (`PROVIDER_MODE_CATALOG`, `CHAT_BOARD_PRESETS`, `buildProviderSlashCommands`) — re-exported from `src/shared/chats-capabilities.ts`.
   - Verify `npm run docs:managers -- --check` and `node test/architecture-boundaries-test.mjs` remain 100% green.

---

## 6. Verification Plan

### Existing Read-Only Verification Commands
```sh
npm run typecheck
npm run build
npm run build:web
npm run docs:managers -- --check
node test/architecture-boundaries-test.mjs
node test/chats-core-test.mjs
node test/chats-adapters-test.mjs
node test/chats-profile-sync-test.mjs
node test/chats-board-isolation-core-test.mjs
node test/chats-board-workflow-test.mjs
node test/chats-delegation-core-test.mjs
```

### New Regression Tests (`test/seat-21-*.mjs`)
Create `test/seat-21-relay-and-board-engine-test.mjs`:
1. `R2-WEB-01` (`syncChromeAuth` concurrency + deferred `deepseek:pool`):
   - Mock `extBridge.getCookies` and `NativeWebHost` with artificial 80ms latency per provider across 4+ auto-sync providers (including `deepseek` returning `localStorage.userToken`): assert all providers sync in parallel (total wall time `< 2.5 * singleLatency`, not `N * singleLatency`) AND `host.ensureView('deepseek:pool', ...)` is **not** awaited inline on the `syncChromeAuth` critical path.
2. `R2-WEB-01` (`BoardEngines.tick()` stale rule guard):
   - Seed `board-engines.json` with a due `next` entry pointing to a non-existent `ruleId` alongside a valid due rule: invoke `tick()`, assert no throw, assert the stale `engine.next[badKey]` entry is deleted and persisted, and assert the valid rule still fires and re-arms the timer.
3. `R2-PRF-01`: Static/unit check confirming `src/main/chats/store.ts` uses `readStoreReadOnly()` rather than `readStore()`, and `recoverInterruptedRounds()` restores interrupted rounds without mutating store state.
4. `R2-BLT-01`: Assert `relay-engine.ts`, `boards.ts`, `shared/chats.ts`, and `shared/chats-capabilities.ts` are each `<= 800 LOC` while preserving all public exports.
