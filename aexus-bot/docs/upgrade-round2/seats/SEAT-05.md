# SEAT-05: Core Persistence, Atomic I/O, History Writer, Direct Messages & Messenger

---

## 1. Seat Identity & Wave
- **Seat**: `05`
- **Title**: Core Persistence, Atomic I/O, History Writer, Direct Messages & Messenger
- **Execution Wave**: **Wave 1** (Foundational persistence & Store snapshot provider; zero upstream seat dependencies. All Wave 1 & Wave 2 seats consume `readStoreReadOnly()` and `atomic-file.ts` / `read-cache.ts` / `history-writer.ts` contracts from Seat 05.)
- **Scope Boundary**: Strictly scoped to `Aexus-Bot` (`0.58.1` on `main`). Preserve `sessions.json`, `hosts.json`, `ui-preferences.json`, `messenger.json`, and `direct/*.json` on-disk compatibility and `.previous` recovery guarantees.

---

## 2. Assigned Audit Findings

| Finding ID | Origin | Severity | Title | Exact Files, Symbols & Lines | Root Cause |
|---|---|---|---|---|---|
| `CAT4-05` / `R2-PRF-01` (`H-2`) | Round 1 Partial + Round 2 High | **High** | Silent dropped-flush bug in `history-writer.ts` | `src/main/history-writer.ts`:93-107 (`flushAsync`) | After `await fs.promises.rename(temp, file)`, if a synchronous `writeSync` superseded the async snapshot (`fileVersion(file) !== latest.diskVer`), `L104-106` sets `latest.dirty = true` and `return`s **without calling `schedule(id)`**! Newer in-memory edits remain `dirty = true` and never flush to disk until another write or shutdown occurs. Also uses sync `fileVersion(file)` inside async completion. |
| `CAT4-03` / `R2-PRF-01` (`H-3`, `M-4`) | Round 1 Partial + Round 2 High | **High** | Async lost-update race & nested deletion blindspot in `direct-messages.ts` | `src/main/direct-messages.ts`:389-439 (`materializeLegacyDirectAttachments`), 831-855 (`sourceAvailabilityLookup`) | (1) `materializeLegacyDirectAttachments` reads `state(employee, true)`, awaits `Promise.all(...)` file copies/stats, and writes `{ ...current, revision: current.revision + 1, entries: nextEntries }` via `writeDirectSync` without per-employee async serialization or re-reading state. (2) `sourceAvailabilityLookup` keys off parent `mediaDirectory(employee)` `mtimeMs`, which does not change when a file inside `<mediaDirectory>/<dmId>/<uuid>` is deleted. |
| `CAT4-04` / `R2-PRF-01` (`H-3`, `M-7`) | Round 1 Partial + Round 2 High | **High** | Async lost-update race & synchronous draft `structuredClone` in `messenger.ts` | `src/main/messenger.ts`:123,160,279,386-387 (`messengerRequest`) | (1) `messengerRequest` reads `state`, awaits `saveChannelContent(message.id)` at `L386`, then calls `write(state, ref.key, syncMode)` at `L387` with no async write queue or revision merge. (2) Draft keystrokes (`messenger.draft`, `L123, 160`) call `read(false)` + `write()`, synchronously cloning and deep-freezing `messenger.json` on every keystroke without debouncing. |
| `CAT4-02` / `R2-PRF-01` (`M-2`, `M-7`) | Round 1 Partial + Round 2 Medium | **Medium** | `readStoreReadOnly()` lacks tick-scoped stat memo; `sessions.json` lacks `.previous` fallback | `src/main/store.ts`:420-457,576,673 | (1) `readStoreReadOnly()` (`L420-429`) executes `statSync` on `sessions.json`, `hosts.json`, and `ui-preferences.json` on every single call instead of caching within the current microtask/tick. (2) `store.ts:576` writes `sessions.json` with `fsync: 'background'` and **no `.previous` fallback**, widening crash loss risk after rename. (3) `store.ts:673` calls `readStore()` internally where `readStoreReadOnly()` suffices. |
| `R2-PRF-02` (`M-6`) | Round 2 Medium | **Medium** | `runtime-lock.ts` stale-unlink TOCTOU & sync `spawnSync` socket probe | `src/main/runtime-lock.ts`:19-33 | Checks `JSON.parse(fs.readFileSync(file)).nonce !== old.nonce` then unlinks `file` (`L24-25`) without `O_EXCL`/inode check, and runs synchronous `spawnSync(process.execPath, ...)` (`L31`) on startup to probe an existing socket. |
| `R2-CLN-05` (`direct-messages.ts` bloat) | Round 2 Net-New | **Medium** | `src/main/direct-messages.ts` (1,024 LOC) exceeds 800-LOC ceiling | `src/main/direct-messages.ts`:1-1024 | Monolith mixes DM state/cache, legacy attachment materialization, media file lookup, and RPC dispatch. |

---

## 3. Disjoint File Ownership

### Writable Files (Exclusive to Seat 05 — 36 existing + decomposed module + test)
- `src/main/atomic-file.ts`
- `src/main/direct-messages.ts`
- `src/main/employee-context.ts`
- `src/main/employee-index.ts`
- `src/main/employee-profile.ts`
- `src/main/history-writer.ts`
- `src/main/message-categories.ts`
- `src/main/message-collaboration.ts`
- `src/main/message-forwarding.ts`
- `src/main/message-source.ts`
- `src/main/message-stickers.ts`
- `src/main/messenger.ts`
- `src/main/read-cache.ts`
- `src/main/runtime-lock.ts`
- `src/main/store.ts`
- `src/main/transcripts.ts`
- `src/shared/direct-messages.ts`
- `src/shared/message-attachments.ts`
- `src/shared/message-categories.ts`
- `src/shared/message-collaboration.ts`
- `src/shared/message-drafts.ts`
- `src/shared/message-inline-format.ts`
- `src/shared/message-inline-images.ts`
- `src/shared/message-layout.ts`
- `src/shared/message-quotes.ts`
- `src/shared/message-source.ts`
- `src/shared/message-stickers.ts`
- `src/shared/message-wallpaper.ts`
- `src/shared/messages.ts`
- `src/shared/messenger-order.ts`
- `src/shared/messenger.ts`
- `src/shared/preferences.ts`
- `src/shared/store-changes.ts`
- `src/shared/text.ts`
- `src/shared/transcript.ts`
- `src/shared/types.ts`
- `src/main/direct-messages-media.ts` **(new — extracted attachment materialization & source availability from `direct-messages.ts`)**
- `test/seat-05-persistence-atomic-test.mjs` **(new)**

### Forbidden Neighbor Files (Do NOT Modify)
- `src/main/sessions.ts`, `src/main/chat-groups.ts`, `src/main/runtime.ts` (Seat 06)
- `src/main/index.ts`, `src/main/server.ts`, `src/main/fs/path-guard.ts` (Seat 03)
- `src/main/hub-search.ts`, `src/main/message-index*.ts` (Seat 14)
- Existing `test/seat-06-persistence-perf-test.mjs` (read-only)

---

## 4. Cross-Seat Interface Contracts

### Outbound Guarantees (Wave 1 -> All Seats)
1. **`src/main/store.ts`**:
   ```ts
   export function readStoreReadOnly(): Readonly<Store>
   export function readStore(): Store
   export function writeStore(store: Store, options?: { forcePreferenceChange?: boolean }): void
   export function updateStore<T>(mutator: (draft: Store) => T, options?: { forcePreferenceChange?: boolean }): T
   export function enqueueStoreWrite<T>(task: () => Promise<T> | T): Promise<T>
   export function onStoreChange(fn: (store: Store, changes: StoreChanges) => void): () => void
   export function invalidateStoreTickCache(): void // called automatically on writeStore & queueMicrotask
   ```
   - `readStoreReadOnly()` uses a microtask-scoped stat memo (`tickMemo` cleared on `queueMicrotask` and invalidated immediately on `writeStore`/`invalidateCachedJsonFile`), guaranteeing **at most 1 `statSync` tuple per file per microtask** while remaining 100% consistent after any synchronous write in the same tick!
   - `sessions.json` retains `.previous` backup via `atomicWriteFile(..., { previous: true })` (or `writeAtomicJson` with `previous: true`) on structural writes and falls back to `sessions.json.previous` if `sessions.json` is truncated/corrupt on startup read.
2. **`src/main/history-writer.ts`**:
   - Guarantees `schedule(id)` is ALWAYS invoked when `!current()` detects a newer sync write (`latest.dirty = true`), and exposes `flushHistoryId(id)` / `flushAll()` for deterministic shutdowns.
3. **`src/main/direct-messages.ts` & `src/main/messenger.ts`**:
   - Export `enqueueDirectWrite(employeeId, task)` and `enqueueMessengerWrite(task)` serializing async read-modify-write flows; `invalidateDirectSourceAvailability(employeeId, dmId?)` exported for attachment deletions.
   - Add `signal?: AbortSignal` as an optional 3rd parameter to `export async function messengerRequest(command: string, args: Record<string, any> = {}, signal?: AbortSignal)` in `src/main/messenger.ts`, calling `signal?.throwIfAborted()` at entry/checkpoints and wiring `signal` through `messenger.search` (matching Seat 14 `hub-search.ts` and `INTERFACE_CONTRACTS.md §6`).
   - `messenger.draft` keeps exact return type/behavior while debouncing disk flush (e.g., 150ms coalesced write + immediate in-memory state + flush on `close`/read) and avoiding `structuredClone` of unrelated messenger fields.
4. **`src/main/runtime-lock.ts`**:
   - Preserves existing synchronous `acquireRuntimeLock(...)` API while fixing `O_EXCL`/inode-verified stale unlink, plus exports `acquireRuntimeLockAsync(...)` using non-blocking `net.createConnection` socket probe for async startup paths.

---

## 5. Detailed Upgrade & Refactoring Design

### 5.1 Fix `history-writer.ts` Dropped-Flush & Async Stat (`src/main/history-writer.ts`)
1. In `flushAsync` (`L93-107`):
   - Replace `fileVersion(file)` at `L104` and `L110` with `await fileVersionAsync(file)` (already provided by `read-cache.ts`).
   - At `L104-106`, when `!current()` and `latest && asyncDiskVer !== latest.diskVer`:
     ```ts
     latest.dirty = true
     schedule(id)
     ```
     ensuring the superseding sync write is re-queued and flushed rather than stranded as `dirty = true`.

### 5.2 Fix `direct-messages.ts` Races, Cache Blindspot & Decomposition (`src/main/direct-messages.ts`, `src/main/direct-messages-media.ts`)
1. **Per-Employee Async Write Serialization**:
   - Add `directWriteTails = new Map<string, Promise<unknown>>()` and `enqueueDirectWrite(employeeId, fn)` (mirroring `enqueueStoreWrite`).
   - Wrap `materializeLegacyDirectAttachments` (`L389-439`) inside `enqueueDirectWrite(employee, async () => { ... })`: perform async file materialization first, then **re-read** `const latest = state(employee, true)` inside the tail lock and merge materialized attachment metadata by `entry.id` before calling `writeDirectSync`.
2. **Fix `sourceAvailabilityLookup` (`L831-855`)**:
   - Replace parent-directory-only `mtimeMs` caching with per-entry directory stat/existence check (or short-TTL cache `TTL = 1000ms` keyed by `(directVersion, entryDirMtime)` plus explicit `invalidateDirectSourceAvailability(employee, dmId)` called on DM attachment deletion/cleanup).
3. **Decompose `direct-messages.ts` (1,024 LOC -> ~650 LOC)**:
   - Move `materializeLegacyDirectAttachments`, `sourceAvailabilityLookup`, and attachment path/cleanup helpers into `src/main/direct-messages-media.ts`.

### 5.3 Fix `messenger.ts` Race, Draft Cloning & `.previous` Safety (`src/main/messenger.ts`)
1. **Async Write Queue & `AbortSignal` for `messengerRequest` (`L276-280, 386-387`)**:
   - Update signature to `export async function messengerRequest(command: string, args: Record<string, any> = {}, signal?: AbortSignal)`: check `signal?.throwIfAborted()` before auth/read/search steps and pass `signal` through `messenger.search` into underlying message/channel search helpers so timed-out `hub-search.ts` queries abort cleanly.
   - Introduce `enqueueMessengerWrite(task)` serializing operations that perform `await saveChannelContent(...)` + `write(...)`. Re-read latest messenger state after `await saveChannelContent(message.id)` and merge the new/updated message before writing.
2. **Debounce & Isolate Draft Writes (`L123, 160`)**:
   - Hold latest draft map in memory (`pendingDrafts` overlay merged on `read`), update in-memory state in $O(1)$ without cloning `messenger.json`, and schedule a debounced (`150ms`) `enqueueMessengerWrite` flush (`flushMessengerDrafts()` on shutdown/save).

### 5.4 Tick-Scoped Stat Memo & `sessions.json` `.previous` Fallback (`src/main/store.ts`)
1. **Tick-Scoped Stat Memo (`L420-457`)**:
   - Maintain `let tickStatCache: Map<string, ReturnType<typeof statKey>> | null = null`.
   - On first `readStoreReadOnly()` in a tick, initialize `tickStatCache = new Map()` and schedule `queueMicrotask(() => { tickStatCache = null })`.
   - Inside `ensureCoreStoreCached()` / `ensureUiPreferencesCached()`, consult `tickStatCache` before calling `fs.statSync`. Clear `tickStatCache = null` immediately at the start of `writeStore()` / `updateStore()` / `invalidateStoreCaches()`.
2. **`sessions.json` `.previous` Fallback (`L576`, `ensureCoreStoreCached`)**:
   - On structural writes (`writeStore` when `sessions` / `hosts` / `access` changed, not preferences-only), preserve `sessions.json.previous` atomically before replacing `sessions.json` (validating existing `sessions.json` JSON before backing up to `.previous`, matching `history-writer.ts`).
   - On startup read, if `sessions.json` fails `JSON.parse` or validation, automatically fall back to `sessions.json.previous` (logging a recovery warning) instead of wiping employee/session metadata to `EMPTY_CORE_STORE`.
3. Update `store.ts:673` `readStore()` -> `readStoreReadOnly()` where read-only.

### 5.5 Harden `src/main/runtime-lock.ts` (`O_EXCL` + Async Socket Probe)
1. Replace read-then-unlink (`L24-25`) with atomic stale-lock replacement: rename `file` to `${file}.stale.${process.pid}.${Date.now()}` only after verifying `lstatSync(file)` inode+nonce match, unlink the renamed temp, and acquire the lock file exclusively via `fs.openSync(file, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600)`.
2. Add `acquireRuntimeLockAsync` using non-blocking `net.createConnection` with 500ms timeout to probe existing socket, eliminating `spawnSync(process.execPath, ...)` latency in async daemon/server startup while keeping `acquireRuntimeLock` backward compatible for synchronous callers.

---

## 6. Verification Plan

1. **Existing Regression Checks** (read-only):
   ```sh
   npm run typecheck
   npm run build
   node test/seat-06-persistence-perf-test.mjs
   node test/architecture-boundaries-test.mjs
   ```
2. **New Regression Suite (`test/seat-05-persistence-atomic-test.mjs`)**:
   - **Test 1 (`CAT4-05` `history-writer.ts` Dropped Flush)**: Trigger an async flush, perform a superseding `writeSync` while the async rename is in flight, and assert `latest.dirty` is re-scheduled and the newer contents land on disk automatically within the flush window.
   - **Test 2 (`CAT4-03` DM Async Lost-Update & Nested Deletion)**: Run concurrent `materializeLegacyDirectAttachments` + `dm.send` and assert zero messages are lost. Delete a nested `<dmId>/<uuid>` attachment file and assert `sourceAvailabilityLookup` immediately reports it unavailable.
   - **Test 3 (`CAT4-04` `messenger` Async Lost-Update & Draft Debounce)**: Fire concurrent `messenger` sends with async `saveChannelContent` delays and verify both messages survive; burst 50 `messenger.draft` updates and verify coalesced disk writes (<5 writes) with latest draft preserved.
   - **Test 4 (`CAT4-02` Tick Memo & `sessions.json.previous` Recovery)**: Call `readStoreReadOnly()` 1,000 times in one microtask and assert `statSync` count <= 3; write `sessions.json`, corrupt `sessions.json` with truncated bytes, and assert `readStoreReadOnly()` recovers cleanly from `sessions.json.previous`.
   - **Test 5 (`R2-PRF-02` `runtime-lock.ts`)**: Race two concurrent `acquireRuntimeLock` / `acquireRuntimeLockAsync` calls against a stale lockfile and verify exactly one acquires the lock cleanly without `ENOENT` or double-acquisition.
