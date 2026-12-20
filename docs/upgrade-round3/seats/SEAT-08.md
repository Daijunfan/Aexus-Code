# SEAT-08: Main `store.ts` (`1,186` -> `<= 600` LOC) Monolith Split

---

## 1. Seat Identity & Wave
- **Seat**: `08`
- **Title**: Main `store.ts` (`1,186` -> `<= 600` LOC) Monolith Split
- **Execution Wave**: **Wave 1** (Independent main-process persistence refactor; zero upstream seat dependencies.)
- **Scope Boundary**: Strictly scoped to `Aexus-Bot` (`0.58.1` on `main`). Zero `Aexus-Code` or `Work`/`Build` integration. Do NOT alter `sessions.json` / `ui-preferences.json` disk schema, `readStoreReadOnly()` tick stat memo semantics, `.previous` recovery, or any existing exported symbol signature.

---

## 2. Assigned Audit Findings

| Finding ID | Origin | Severity | Title | Exact Files, Symbols & Lines | Root Cause |
|---|---|---|---|---|---|
| `R3-BLT-01` (`store.ts`) | Round 2 Residual Bloat | **High** | `src/main/store.ts` remains **1,186 LOC** monolith mixing cache/FS hooks, disk I/O, CAS transactions, session mutations, and preference validation | `src/main/store.ts:1-1186` (all exports: `STORE_NO_WRITE`, `invalidateStoreTickCache`, `readStoreReadOnly`, `readStore`, `onStoreChange`, `enqueueStoreWrite`, `writeStore`, `transactStore`, `updateStore`, `migrateEmployeePermissionDefaults`, `storePath`, `uiPreferencesPath`, `patchSession`, `removeSession`, `employeeFields`, `updateEmployee`, `getPreferences`, `setPreferences`, `export type { Engine, StoredSession, Store }`) | Round 2 `SEAT-05` added tick-scoped stat memoization, FS write invalidation hooks, `.previous` backup/recovery, `ui-preferences.json` split, and `transactStore` CAS retry inside `store.ts` without decomposing it into focused modules (`<= 600` LOC). |

---

## 3. Disjoint File Ownership

### Writable Files (Exclusive to Seat 08 — 1 existing + 5 new submodules + 1 new test)
- `src/main/store.ts` (refactored into `<= 100` LOC barrel / facade re-exporting all existing public symbols)
- `src/main/store-cache.ts` **(new, ~300 LOC)**
- `src/main/store-io.ts` **(new, ~420 LOC)**
- `src/main/store-transactions.ts` **(new, ~280 LOC)**
- `src/main/store-sessions.ts` **(new, ~110 LOC)**
- `src/main/store-preferences.ts` **(new, ~190 LOC)**
- `test/seat-r3-08-store-split-test.mjs` **(new)**

### Forbidden Neighbor Files (Do NOT Modify)
- `src/main/atomic-file.ts`, `src/main/runtime.ts`, `src/main/runtime-lock.ts` (Seat 07)
- `src/main/cloud-hosts.ts`, `src/main/workspaces.ts`, `src/main/resources.ts`
- `src/shared/types.ts`, `src/shared/preferences.ts`, `src/shared/store-changes.ts`, `src/shared/message-wallpaper.ts`
- Existing `test/seat-05-persistence-atomic-test.mjs`, `test/seat-06-persistence-perf-test.mjs`, `test/seat-09-engines-and-scheduler-test.mjs`, `test/architecture-boundaries-test.mjs` (read-only)

---

## 4. Cross-Seat Interface Contracts

### Outbound Guarantees (`SPEC.md` §5.1 — Frozen)
1. **Zero Circular Dependencies**: `node test/architecture-boundaries-test.mjs` MUST report `cycles: []`.
2. **Every Existing Export Preserved**: `src/main/store.ts` MUST continue exporting every existing public value, function, and type with identical runtime semantics and TypeScript signatures:
   - `export type { Engine, StoredSession, Store } from '../shared/types'` (`store.ts:45`)
   - `export const STORE_NO_WRITE` (`store.ts:47`)
   - `export function invalidateStoreTickCache(): void` (`store.ts:174`)
   - `export function readStoreReadOnly(): Readonly<Store>` (`store.ts:604`)
   - `export function readStore(): Store` (`store.ts:644`)
   - `export function onStoreChange(fn: StoreListener): () => void` (`store.ts:656`)
   - `export function enqueueStoreWrite<T>(task: () => Promise<T> | T): Promise<T>` (`store.ts:675`)
   - `export function writeStore(store: Store, options?: { forcePreferenceChange?: boolean }): void` (`store.ts:687`)
   - `export function transactStore<T>(reducer, maxAttempts?, options?): { store: Store; result: T | undefined; changed: boolean }` (`store.ts:868`)
   - `export function updateStore(...)` (`store.ts:894-905`)
   - `export function migrateEmployeePermissionDefaults(): void` (`store.ts:908`)
   - `export function storePath(): string` (`store.ts:921`)
   - `export function uiPreferencesPath(): string` (`store.ts:925`)
   - `export function patchSession(...)` (`store.ts:929`)
   - `export function removeSession(...)` (`store.ts:985`)
   - `export function employeeFields(...)` (`store.ts:992`)
   - `export function updateEmployee(...)` (`store.ts:1008`)
   - `export function getPreferences(): Preferences` (`store.ts:1019`)
   - `export function setPreferences(patch: PreferencesPatch): Preferences` (`store.ts:1024`)
3. **Every Module `<= 600` LOC** and **Zero `noUnusedLocals` Errors** (`tsconfig.json:13`).

---

## 5. Implementation Design & Edge-Case Handling

### 5.1 Strictly Acyclic Module Architecture (DAG)

```text
  store.ts (barrel re-exports only, ~50 LOC)
    ├── store-preferences.ts (~190 LOC) ──┬──▶ store-transactions.ts (~280 LOC)
    ├── store-sessions.ts (~110 LOC)    ──┤         │
    │                                     ▼         ▼
    └────────────────────────────────▶ store-io.ts (~420 LOC)
                                              │
                                              ▼
                                       store-cache.ts (~300 LOC) [leaf]
```

Every dependency arrow points strictly downward — **0 cycles possible**.

### 5.2 Module Responsibilities & Line Mapping

1. **`src/main/store-cache.ts`** (~300 LOC — Leaf module, zero imports from `./store-*`):
   - **Paths & Constants** (`store.ts:39-43, 221-228`): `ROOT`, `FILE`, `PREV_FILE`, `UI_PREFS_FILE`, `HOSTS_FILE`, `EMPTY_CORE_STORE`, `STORE_REVISION_CONFLICT_CODE`, `MAX_STORE_RETRY_ATTEMPTS`, `isRevisionConflictError`.
   - **Types**: `FileStatKey`, `CoreStoreCacheEntry`, `UiPreferencesFileData`, `UiPrefsCacheEntry`, `ReadOnlyStoreCacheEntry`, `StoreListener`.
   - **Clone & Stat Primitives** (`store.ts:235-305`): `fastClonePlain`, `cloneCachedStore`, `statKey`, `statKeyOrNull`, `statKeyOrNullMemoized`, `statKeyEquals`, `statMatches`.
   - **Single Shared Cache & Invalidation State** (`store.ts:138-219`):
     - Module-scoped `cachedStoreEntry`, `cachedUiPrefsEntry`, `cachedReadOnlyStore`, `tickStatCache`, `tickClearScheduled`.
     - `invalidateStoreTickCache()`, `resetStoreCaches()`, and getter/setter accessors (`getCachedStoreEntry`, `setCachedStoreEntry`, `getCachedUiPrefsEntry`, `setCachedUiPrefsEntry`, `getCachedReadOnlyStore`, `setCachedReadOnlyStore`) so all submodules operate on the exact same cache references.
     - Preserves `registerJsonInvalidationHook(...)` (`store.ts:178-191`) AND the `FS_TICK_HOOK_MARKER` (`Symbol.for('aexus.store.tickFsHookInstalled')`) synchronous `fs` mutation hook (`store.ts:195-219`) verbatim!
   - **Listeners & Write Queue** (`store.ts:653-685`): `onStoreChange`, `hasStoreListeners`, `notifyStoreListeners`, `enqueueStoreWrite`.

2. **`src/main/store-io.ts`** (~420 LOC — Imports only `./store-cache`, `./atomic-file`, `./cloud-hosts`, `../shared/*`):
   - **Hydration & Serialization** (`store.ts:49-136`): `canonicalPath`, `hydrateSession`, `serializeStoredSession`, `rawHasCloudHosts`, `serializeStoreForDisk`.
   - **Core Store & `.previous` Recovery + Atomic Write** (`store.ts:307-410`): `isValidRawCoreStore`, `parseCoreStoreText`, `loadCoreStoreRawWithFallback`, `atomicPublishLinkOrCopySync`, `writeCoreStoreFileSync`.
   - **UI Preferences Cache & Write** (`store.ts:412-519`): `ensureUiPreferencesCached`, `writeUiPreferencesPatch`, `combineStorePreferencesFromUi`.
   - **Core Cache Loader & Snapshot Readers** (`store.ts:521-646, 921-927`): `ensureCoreStoreCached`, `readStoreReadOnly`, `readStore`, `storePath`, `uiPreferencesPath`.

3. **`src/main/store-transactions.ts`** (~280 LOC — Imports only `./store-cache`, `./store-io`, `../shared/*`):
   - `STORE_NO_WRITE` (`store.ts:47`).
   - `writeStore` (`store.ts:687-862`), `transactStore` (`store.ts:868-892`), `updateStore` (`store.ts:894-905`), `migrateEmployeePermissionDefaults` (`store.ts:908-919`).
   - Preserves `writeStore`'s `isStructuralWrite` / `knownValidExisting` `.previous` optimization, `priorRawById` frozen-session reuse, `prevHydratedById` cache reuse, `STORE_REVISION_CONFLICT` retry in `transactStore`, and `notifyStoreListeners(ro, changes)`.

4. **`src/main/store-sessions.ts`** (~110 LOC — Imports only `./store-io`, `./store-transactions`, `../shared/*`):
   - `patchSession` (`store.ts:929-983`), `removeSession` (`store.ts:985-990`), `employeeFields` (`store.ts:992-1006`), `updateEmployee` (`store.ts:1008-1017`).

5. **`src/main/store-preferences.ts`** (~190 LOC — Imports only `./store-cache`, `./store-io`, `./store-transactions`, `./resources`, `./workspaces`, `../shared/*`):
   - `getPreferences` (`store.ts:1019-1022`), `setPreferences` (`store.ts:1024-1186`).
   - Preserves all validation checks (`messageWallpaper`, `libraryItemOrder`, `libraryCategories`, `viewAppearance` / `PRESENTATION_VIEWS`, `employeeWorkspacesRoot` inside `APP_HOME` / `applicationRoot()` check, `language`, `theme`, `themeColor`, `inAppLinkColor`, `externalLinkColor`, numeric bounds, default models) and the `splitPreferencesPatch` UI-only vs Core fast path.

6. **`src/main/store.ts`** (~50 LOC — Public Barrel):
   - Re-exports all types and runtime symbols from `./store-cache`, `./store-io`, `./store-transactions`, `./store-sessions`, and `./store-preferences`.

### 5.3 Critical Edge Cases & Invariants
1. **Dynamic `fs` Hook + `registerJsonInvalidationHook`**: Installing both hooks inside `store-cache.ts` guarantees they register once at module load and clear the shared `tickStatCache` / `cachedStoreEntry` / `cachedUiPrefsEntry` / `cachedReadOnlyStore` regardless of which submodule performs reads or writes.
2. **UI-Only Preferences Update Path (`store.ts:1170-1185`)**: `setPreferences` calls `hasStoreListeners()` and `notifyStoreListeners(...)` from `./store-cache` without touching `sessions.json` or bumping `store.revision`.
3. **Zero Internal Type-Cast Drift**: `test/seat-09-engines-and-scheduler-test.mjs`, `test/seat-05-persistence-atomic-test.mjs`, and `test/seat-06-persistence-perf-test.mjs` bundle `./src/main/store` via `esbuild`; keeping `src/main/store.ts` as the barrel ensures all existing tests and Main callers work with zero import path changes.

---

## 6. Verification & New Regression Test Specification

### Canonical Existing Checks (Read-Only)
```sh
npm run typecheck
node test/architecture-boundaries-test.mjs
node test/seat-05-persistence-atomic-test.mjs
node test/seat-06-persistence-perf-test.mjs
node test/seat-09-engines-and-scheduler-test.mjs
```

### New Regression Suite (`test/seat-r3-08-store-split-test.mjs`)
1. **Module LOC & Cycle Gate**:
   - Assert `src/main/store.ts` and every `src/main/store-*.ts` file is `<= 600` LOC.
   - Verify `architecture-boundaries-test.mjs` reports `cycles: []`.
2. **Barrel Export Parity**:
   - Bundle `src/main/store.ts` in an isolated `AEXUS_BOT_HOME` and assert all 18 runtime exports (`STORE_NO_WRITE`, `invalidateStoreTickCache`, `readStoreReadOnly`, `readStore`, `onStoreChange`, `enqueueStoreWrite`, `writeStore`, `transactStore`, `updateStore`, `migrateEmployeePermissionDefaults`, `storePath`, `uiPreferencesPath`, `patchSession`, `removeSession`, `employeeFields`, `updateEmployee`, `getPreferences`, `setPreferences`) are defined with expected types.
3. **Tick Stat Memo + FS Mutation Invalidation + `.previous` Fallback**:
   - In the same tick, call `readStoreReadOnly()` multiple times and assert cached object identity (`===`) and `statSync` count `<= 1` per file; then overwrite `sessions.json` synchronously via `fs.writeFileSync` and assert the very next `readStoreReadOnly()` in the same microtask observes the updated state (tick memo invalidated).
   - Corrupt `sessions.json` (`"{corrupt"`) while valid `sessions.json.previous` exists and assert `readStoreReadOnly()` recovers cleanly from `.previous`.
4. **UI Preferences Isolation & `transactStore` CAS Retry**:
   - Call `setPreferences({ theme: 'midnight' })` and verify `ui-preferences.json` updates while `sessions.json` revision stays unchanged and `onStoreChange` receives `{ fields: ['preferences'], authority: false }`.
   - Trigger a `STORE_REVISION_CONFLICT` inside `transactStore` (simulating concurrent external revision bump on first reducer attempt) and verify clean retry and final persistence.
