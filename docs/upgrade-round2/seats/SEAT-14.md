# SEAT-14: Search & Indexing Workers

---

## 1. Seat Identity & Wave
- **Seat**: `14`
- **Title**: Search & Indexing Workers
- **Execution Wave**: **Wave 2** (Depends on Wave 1 `Seat 05` `readStoreReadOnly()` / `messenger.ts` `AbortSignal` support; shares Intra-Wave-2 build/package contract with `Seat 02` `src/main/plugins/plugin-worker.ts`).
- **Scope Boundary**: Strictly `Aexus-Bot` (`0.58.1` on `main`). Zero `Aexus-Code` or `Work`/`Build` cross-product integrations.

---

## 2. Assigned Audit Findings

| Finding ID | Title | Exact Files, Symbols & Lines | Root Cause |
|---|---|---|---|
| `M-1` (Medium) | Non-transactional cold-start schema recreation race in library search | `src/main/library-search-worker.ts`:176-236; `src/main/library/search-index.ts`:149-209 | When `user_version !== SCHEMA_VERSION`, both the main-thread reader and worker thread execute `DROP TRIGGER` / `DROP TABLE` / `CREATE TABLE` / `PRAGMA user_version` outside `BEGIN IMMEDIATE ... COMMIT`, risking `SQLITE_BUSY` or partial schema errors on concurrent cold-start. |
| `M-5` (Medium) | `asset-index.ts` never `ref()`s worker during pending requests | `src/main/asset-index.ts`:47-69 (`request`, `ensureWorker`) | `ensureWorker()` calls `current.unref()` once at L49 and never calls `worker.ref()` while `replies.size > 0` (or `unref()` when empty), allowing short-lived CLI/headless commands to exit before `assetIndex` requests finish. |
| `M-3` (Medium) | `hub-search.ts` drops `AbortSignal` on `messenger.search` & sync `existsSync` in search | `src/main/hub-search.ts`:96-116 (`defaultSearchMessages`); `src/main/library/overview.ts`; `src/main/library/search.ts` | `defaultSearchMessages` races `withSoftTimeout` visually, but never forwards `signal` into `messengerRequest('messenger.search', { query, limit })`, leaving timed-out queries running in SQLite/channel index. `collectDomainRoots()` also runs sync `existsSync` per employee/group during search, and `librarySearch` runs synchronous `directSearch`/`directFiles` loops. |
| `CAT4-07` (Low) | `message-index.ts` stringifies full `preferences` on every `setMessageScope` | `src/main/message-index.ts` (`setMessageScope`) | Re-serializes the full `preferences` object on every search instead of hashing/comparing only visibility-relevant fields. |
| `R2-SEC-02` (Cross-Seat Build) | Register `'plugin-worker'` in Electron & server build/package scripts | `electron.vite.config.ts`:27-33; `scripts/build-server.mjs`:5; `scripts/package-server.mjs`:37, 45 | Seat 02 introduces out-of-process `src/main/plugins/plugin-worker.ts`; build and server packaging scripts must emit and bundle `out/main/plugin-worker.js`. |
| `R2-CLN-14` (Medium) | Duplicate schema DDL & >800 LOC search files | `src/main/library/search-index.ts` (953 LOC); `src/main/library-search-worker.ts` (814 LOC) | Both duplicate the identical 60-line FTS5/trigger DDL and exceed 800 LOC. |

---

## 3. Disjoint File Ownership

### Writable Files (Exclusive to Seat 14)
- `electron.vite.config.ts`
- `scripts/build-server.mjs`
- `scripts/package-server.mjs`
- `src/main/asset-index-query.ts`
- `src/main/asset-index-worker.ts`
- `src/main/asset-index.ts`
- `src/main/hub-search.ts`
- `src/main/library-search-worker.ts`
- `src/main/library/index.ts`
- `src/main/library/overview.ts`
- `src/main/library/scan.ts`
- `src/main/library/search-index.ts`
- `src/main/library/search.ts`
- `src/main/message-index-client.ts`
- `src/main/message-index-worker.ts`
- `src/main/message-index.ts`
- `src/main/workspace-catalog.ts`
- `src/shared/library-api.ts`
- **(new)** `src/main/library/search-schema.ts` *(shared transactional schema DDL & `openLibrarySearchDb` helper for `library-search-worker.ts` and `library/search-index.ts`)*
- **(new)** `test/seat-14-search-and-indexing-test.mjs`

### Forbidden Neighbor Files (Do NOT Modify)
- `src/main/plugins/plugin-worker.ts` (Seat 02), `src/main/messenger.ts` (Seat 05), `src/main/assets.ts` / `file-thumbnails.ts` (Seat 15), `src/main/channels.ts` (Seat 16), `scripts/package-desktop.mjs` (unassigned read-only).

---

## 4. Cross-Seat Interface Contracts

### Inbound Dependencies
1. **Seat 02 (`src/main/plugins/plugin-worker.ts`)**: Seat 02 creates `src/main/plugins/plugin-worker.ts`; Seat 14 registers `'plugin-worker'` in `electron.vite.config.ts`, `scripts/build-server.mjs`, and `scripts/package-server.mjs` (per `INTERFACE_CONTRACTS.md §4`).
2. **Seat 05 (`src/main/messenger.ts`, `store.ts`)**: Consumes `readStoreReadOnly()` (`INTERFACE_CONTRACTS.md §6`) and optional 3rd-argument `AbortSignal` support on `messengerRequest('messenger.search', { query, limit }, signal)` (`INTERFACE_CONTRACTS.md §6`).
3. **Seat 16 (`src/main/channels.ts`)**: `defaultListChannels` & `messengerRequest('messenger.search')` -> `queryChannelPostPrefix` benefit from `AbortSignal` propagation.

### Outbound Guarantees
1. **For Seat 02**: `npm run build` (`electron-vite build`) and `npm run build:server` both output `out/main/plugin-worker.js`, and `scripts/package-server.mjs` validates & copies `out/main/plugin-worker.js` into server tarballs.
2. **For Seat 17 / Seat 26 (`LibraryView` / `library.*` domain)**: Preserves all exported symbols and signatures in `src/main/library/index.ts`, `src/main/hub-search.ts`, `src/main/asset-index.ts`, `src/main/message-index-client.ts`, `src/main/workspace-catalog.ts`, and `src/shared/library-api.ts`.

---

## 5. Detailed Upgrade & Refactoring Design

### 5.1 Transactional Cold-Start Schema DDL (`M-1`) & Shared Schema Module
1. **Create `src/main/library/search-schema.ts` (new)**:
   - Export `LIBRARY_SEARCH_SCHEMA_VERSION` and `ensureLibrarySearchSchema(conn: DatabaseSync): void`.
   - Wrap the version check and schema recreation inside an explicit `BEGIN IMMEDIATE` transaction:
     ```ts
     conn.exec('BEGIN IMMEDIATE')
     try {
       const version = Number((conn.prepare('PRAGMA user_version').get() as { user_version: number } | undefined)?.user_version ?? 0)
       if (version !== LIBRARY_SEARCH_SCHEMA_VERSION) {
         conn.exec(`
           DROP TRIGGER IF EXISTS lib_files_ai;
           ...
           PRAGMA user_version = ${LIBRARY_SEARCH_SCHEMA_VERSION};
         `)
       }
       conn.exec('COMMIT')
     } catch (err) {
       try { conn.exec('ROLLBACK') } catch {}
       throw err
     }
     ```
   - Call `ensureLibrarySearchSchema(conn)` from both `src/main/library-search-worker.ts` and `src/main/library/search-index.ts`, removing the duplicated DDL blocks and bringing `library-search-worker.ts` (814 -> ~710 LOC) and `library/search-index.ts` (953 -> ~750 LOC) cleanly below 800 LOC.

### 5.2 `asset-index.ts` Worker `ref()` / `unref()` Lifecycle (`M-5`)
1. **`src/main/asset-index.ts:47-69`**:
   - Mirror `message-index-client.ts` / `library/search-index.ts`:
     - Keep `current.unref()` when idle.
     - Add `updateWorkerRef()`: call `worker.ref()` whenever `replies.size > 0 || pending` (active requests or scan), and `worker.unref()` once `replies.size === 0 && !pending`.
     - Invoke `updateWorkerRef()` in `request()`, on reply settlement (`delete(message.id)`), on `complete` event, and in `resetWorker()`.

### 5.3 `hub-search.ts` `AbortSignal` Propagation & Sync FS Reduction (`M-3`, `CAT4-07`)
1. **`src/main/hub-search.ts:96-116`**:
   - Update `defaultSearchMessages(query, limit, signal)` to pass `signal` directly to `messengerRequest('messenger.search', { query, limit }, signal)` (3-arg backward-compatible signature per `INTERFACE_CONTRACTS.md §6` with Seat 05 `messenger.ts`).
   - Also short-circuit `defaultListChannels` / `defaultListBotChannels` / `defaultSearchAssets` cleanly on `signal?.aborted` and forward `signal` to `librarySearch` / `queryMessageIndex`.
2. **`src/main/message-index.ts` (`setMessageScope`)**:
   - Extract only the scope-relevant fields (`{ hiddenChannels, ... }` or `hiddenSet` IDs) before computing the scope signature instead of `JSON.stringify(preferences)` over the full preferences object on every search.
3. **`src/main/library/overview.ts` & `src/main/library/search.ts`**:
   - Replace per-root synchronous `fs.existsSync` in `collectDomainRoots()` with async `fsp.access` batched via `mapWithConcurrency(..., 4)` (or cached stat within the request) and bound/yield long `directSearch`/`directFiles` loops cleanly.
   - Check any `readStore()` callers in `src/main/library/*.ts`, `workspace-catalog.ts`, `hub-search.ts` and ensure read-only callers use `readStoreReadOnly()`.

### 5.4 Register `'plugin-worker'` in Build & Server Packaging (`R2-SEC-02`)
1. **`electron.vite.config.ts:27-33`**:
   - Add `'plugin-worker': resolve(__dirname, 'src/main/plugins/plugin-worker.ts')` to `main.build.rollupOptions.input`.
2. **`scripts/build-server.mjs:5`**:
   - Add `'plugin-worker': path.join(root, 'src/main/plugins/plugin-worker.ts')` to `entryPoints` in `esbuild.build(...)`.
3. **`scripts/package-server.mjs:37, 45`**:
   - Add `'out/main/plugin-worker.js'` to `approvedResources` (L37) and to the `copy(relative)` array (L45).
   - Note coordination: `build` / `build:server` verification runs after Wave 2 Seat 02 lands `src/main/plugins/plugin-worker.ts` (or in parallel Wave 2 integration).

---

## 6. Verification Plan

1. **Typecheck, Build & Architecture Boundaries** (once Seat 02 `plugin-worker.ts` is present):
   ```sh
   npm run typecheck
   npm run build
   npm run build:server
   node test/architecture-boundaries-test.mjs
   ```
2. **Existing Indexing Regression Suite (Read-Only)**:
   ```sh
   node test/seat-07-indexing-perf-test.mjs
   ```
3. **New Seat 14 Regression Suite (`test/seat-14-search-and-indexing-test.mjs`)**:
   - **Concurrent Cold-Start DDL (`M-1`)**: Spawn concurrent `ensureLibrarySearchSchema` / `library/search-index` + `library-search-worker` opens against a fresh SQLite DB and verify zero `SQLITE_BUSY` / partial-table failures and exact `PRAGMA user_version` match.
   - **`asset-index` `ref()`/`unref()` (`M-5`)**: Verify a short-lived Node subprocess calling `assetIndex.search(...)` stays alive until the worker replies, then exits cleanly once `replies.size === 0` (`unref()`).
   - **`hub-search` `AbortSignal` (`M-3`)**: Verify `withSoftTimeout` abort propagates `signal.aborted === true` into the `searchMessages` dependency (`messenger.search`).
   - **Build Entry Verification**: Verify `electron.vite.config.ts`, `scripts/build-server.mjs`, and `scripts/package-server.mjs` all declare `'plugin-worker'` / `'out/main/plugin-worker.js'`.
