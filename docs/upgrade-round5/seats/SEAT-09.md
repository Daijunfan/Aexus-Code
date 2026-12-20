# Seat 09 — Message Index Upgrade & Remote Asset Reconciliation (`R5-IDX-01`..`03`)

- **Findings Owned**: `R5-IDX-01` (**CRITICAL**), `R5-IDX-02` (**HIGH**), `R5-IDX-03` (**HIGH**)
- **Execution Mode**: Immediate 1-shot parallel execution.
- **Disjoint File Ownership**:
  - `src/main/message-index.ts`
  - `src/main/message-index-client.ts`
  - `src/main/asset-index.ts`
  - `src/main/asset-index-worker.ts`
  - `test/seat-r5-09-index-upgrade-remote-reconcile-test.mjs` *(new)*
- **Read-Only Reference**: `docs/upgrade-round5/INTERFACE_CONTRACTS.md §1, §5`

---

## 1. Root Cause & Verified Locations
1. `src/main/message-index.ts:124-150` & `src/main/message-index-client.ts:153-197` (`R5-IDX-01`):
   - First query on only ephemeral sources (`channel:*`) opens `:memory:` (`persistentMode = false`), populates `temp.ephemeral_messages` / `temp.ephemeral_images`, and caches `syncedVersions.set('channel:...', version)`.
   - Subsequent query adding any durable source (`employee:*` / `group:*`) triggers `open(true)` (`message-index.ts:126-131`), which closes `prev` (destroying `temp.ephemeral_*`) and opens `message-index.sqlite`, while `syncedVersions` in the main thread skips re-sending `channel:*` — dropping all `channel:*` search/gallery items.
2. `src/main/asset-index.ts:97-118` (`R5-IDX-02`):
   - `prepare()` increments `epoch` (`token = ++epoch`), awaits `request('configure', { roots: input })` (`:101`), and then sets `remotePending = eligibleRemotes.length` (`:109`) WITHOUT checking `if (epoch !== token) return`. A concurrent `prepare()` bumps `epoch`, leaving `remotePending > 0` permanently and locking `indexing: true`.
3. `src/main/asset-index-worker.ts:504-547` (`R5-IDX-03`):
   - `operation === 'remote'` only runs `INSERT OR REPLACE` page-by-page without ever pruning vanished files, directories, or `library_folders` when a remote root completes sync (`cursor === -1`), leaving ghost entries forever; `:538` also hardcodes `modified = 0` for remote `library_folders`.

---

## 2. Exact Required Changes
1. **`src/main/message-index.ts` & `src/main/message-index-client.ts`**:
   - When `open(true)` upgrades from `:memory:` (`prev`) to persistent `message-index.sqlite`, either migrate `temp.ephemeral_*` rows from `prev` into the new connection's `temp` tables before closing `prev`, OR invalidate/clear cached `channel:*` entries in `syncedVersions` (and pass all active ephemeral sources) whenever transitioning from ephemeral-only to persistent mode.
2. **`src/main/asset-index.ts` (`:101-109`)**:
   - Check `if (epoch !== token) return` immediately after `await request('configure', { roots: input })` before touching `remotePending` or spawning remote sync tasks.
3. **`src/main/asset-index-worker.ts` (`:504-547`)** (and `asset-index.ts` completion signal if needed):
   - Track a per-sync `sync_gen` / seen set (or pass `done: cursor === -1, generation`) for each remote root so when the final page (`cursor === -1`) commits, stale `files`, `directories`, and `library_folders` rows for that `root` not seen in the current sync are deleted.
   - Persist real `modified` timestamp on remote `library_folders` (`:538`) instead of `0`.

---

## 3. Verification
1. Create `test/seat-r5-09-index-upgrade-remote-reconcile-test.mjs` verifying in isolated `AEXUS_BOT_HOME`:
   - Indexing `channel:*` first (ephemeral `:memory:`) and then querying `employee:*` + `channel:*` (upgrading to `message-index.sqlite`) retains all `channel:*` search and gallery results.
   - Overlapping `assetIndex.prepare()` calls during `configure` never leave `remotePending > 0` or `indexing: true` stuck.
   - Remote sync deleting/renaming files/folders removes vanished `files`, `directories`, and `library_folders` rows upon `cursor === -1` completion.
2. Run:
   ```sh
   npm run typecheck
   npm run build:server
   node test/seat-07-indexing-perf-test.mjs
   node test/seat-14-search-and-indexing-test.mjs
   node test/seat-r5-09-index-upgrade-remote-reconcile-test.mjs
   ```
