# SEAT-07: Search & Indexing Workers (`library-search-worker`, `message-index`, `asset-index`, `hub-search`)

---

## 1. Seat Identity & Wave
- **Seat**: `07`
- **Title**: Search & Indexing Workers (`message-index`, `asset-index`, `library/*`, `hub-search`)
- **Execution Wave**: **Wave 2** (Depends on Seat 12 `shared/core-paths.ts`; consumes read-only projections from Seat 06 `direct-messages.ts`/`messenger.ts`, Seat 01 `chat-group-store.ts`, Seat 12 `channel-store.ts`; produces `out/main/library-search-worker.js` bundled in Electron & standalone server).
- **Scope Boundary**: Strictly scoped to upgrading and fixing `Aexus-Bot` itself; do not introduce external project or cross-product view integrations.

---

## 2. Assigned Audit Findings

| Finding ID | Title | Exact Files, Symbols & Lines | Root Cause |
|---|---|---|---|
| `CAT4-01` | Main-thread sync `DatabaseSync` + 1.5s re-walks & uncached `prepare()` | `src/main/library/search-index.ts`:195-565; `src/main/library/scan.ts`:345 | `library/search-index.ts` runs `node:sqlite` `DatabaseSync` synchronously on the main Electron/Node thread, re-walks local directories every `1500ms` (`<=8000` files), and compiles `conn.prepare(...)` SQL statements uncached on every batch and query. |
| `CAT4-07` | Message/Asset index serialization, full-convo re-tokenization, 4x gallery CTE, no mtime/size skip, `LIKE '%...%'` | `src/main/message-index-client.ts`:44-70; `src/main/message-index.ts`:167-326; `src/main/asset-index.ts`:22-73; `src/main/asset-index-worker.ts`:45-71; `src/main/asset-index-query.ts`:6 | `queryMessageIndex` serializes *all* queries behind a single global `queryTail`; `syncMessageIndex` re-tokenizes every message in a conversation when 1 message is added; `galleryMessageIndex` executes 4 separate CTE queries (`boundary`, `target`, `totals`, `rows`); `asset-index-worker.ts` re-scans and re-inserts all files without skipping unchanged `(mtimeMs, bytes)`; `asset-index-query.ts` uses unindexed `LIKE '%...%'`. |
| `CAT4-08` | Sequential `library/scan\|search\|overview` & uncancellable `hub-search.ts` soft timeouts | `src/main/library/scan.ts`:130-341; `src/main/library/search.ts`:259-454; `src/main/library/overview.ts`:44-119; `src/main/hub-search.ts`:39-50,140-160 | `libraryOverview` and `librarySearch` walk local roots sequentially on the main thread; `hub-search.ts` `withSoftTimeout` uses `Promise.race` without passing an `AbortSignal` to subqueries, leaving timed-out search tasks consuming CPU/I/O in the background. |

---

## 3. Disjoint File Ownership

### Writable Files (Exclusive to Seat 07)
- `src/main/library/index.ts`
- `src/main/library/overview.ts`
- `src/main/library/scan.ts`
- `src/main/library/search.ts`
- `src/main/library/search-index.ts`
- `src/main/library-search-worker.ts` (**new worker entrypoint**)
- `src/main/hub-search.ts`
- `src/main/message-index.ts`
- `src/main/message-index-client.ts`
- `src/main/message-index-worker.ts`
- `src/main/asset-index.ts`
- `src/main/asset-index-query.ts`
- `src/main/asset-index-worker.ts`
- `src/main/assets.ts`
- `src/main/asset-details.ts`
- `src/main/asset-hosts.ts`
- `src/main/asset-naming.ts`
- `src/main/asset-previews.ts`
- `src/main/file-snapshots.ts`
- `src/main/file-thumbnails.ts`
- `src/main/file-reveal.ts`
- `src/main/workspace-catalog.ts`
- `src/main/workspace-pdf.ts`
- `src/main/media.ts`
- `src/main/media-response.ts`
- `src/shared/library-api.ts`
- `src/shared/asset-schema.ts`
- `src/shared/asset-presentation.ts`
- `src/shared/media.ts`
- `src/shared/workspace-pdf.ts`
- `src/shared/native-drag.ts`
- `src/shared/voice-recording.ts`
- `electron.vite.config.ts`
- `scripts/build-server.mjs`
- `scripts/package-server.mjs`
- **New regression tests**: `test/seat-07-*.mjs`

### Forbidden Neighbor Files (Do NOT Modify)
- `src/shared/core-paths.ts` (Seat 12)
- `src/main/direct-messages.ts`, `src/main/messenger.ts`, `src/main/store.ts` (Seat 06)
- `src/main/chat-group-store.ts` (Seat 01)
- `src/main/channel-store.ts` (Seat 12)
- Existing `test/*.mjs` files (read-only)

---

## 4. Cross-Seat Interface Contracts

### Inbound Dependencies
1. **Seat 12 (`src/shared/core-paths.ts`)**: `APP_HOME` resolved inside workers without pulling Markdown/CLI pipelines.
2. **Seat 06 (`direct-messages.ts`, `messenger.ts`), Seat 01 (`chat-group-store.ts`), Seat 12 (`channel-store.ts`)**: Read-only data sources.

### Outbound Guarantees
1. **To `electron.vite.config.ts`, `scripts/build-server.mjs`, `scripts/package-server.mjs` (`INTERFACE_CONTRACTS.md` §4.10)**:
   - `src/main/library-search-worker.ts` compiles to `out/main/library-search-worker.js` and is included in desktop Electron, standalone server build, and server tarball packaging (`approvedResources` + copy list).
   - Preserves public `library.search`, `library.overview`, `hub.search`, `messenger.search`, `messenger.gallery`, and `assets.*` response shapes.

---

## 5. Detailed Upgrade & Refactoring Design

### 5.1 Fix `CAT4-01` — Worker-Backed Async Indexing, Cached `prepare()`, & Sync Caller Compatibility
1. **New `src/main/library-search-worker.ts`** (following `message-index-worker.ts` pattern):
   - Opens `APP_HOME/cache/library-search-index.sqlite` (via `shared/core-paths.ts`, refusing symlinks, `mode 0o600`).
   - Caches all `DatabaseSync.prepare(...)` statements in a `Map<string, StatementSync>` (eliminating per-call SQL compilation).
   - Implements the §4.10 message protocol:
     - `syncRoot`: incremental filesystem walk inside the worker thread with `(mtimeMs, bytes)` skip before reading file contents, batched WAL commits (`BATCH_COMMIT_SIZE = 120`), and cancellation check between batches.
     - `query`: runs FTS5 `lib_tok` / `lib_tri` + `instr` query off the main thread, respecting a `generation` cancellation token so superseded keystrokes abort cleanly.
     - `removeRoot`: deletes stale roots.
     - `close`: checkpoints WAL (`PRAGMA wal_checkpoint(TRUNCATE)`) and closes SQLite cleanly.
2. **`src/main/library/search-index.ts` & `src/main/library/search.ts` (Preserving Sync Tests & Fast Path)**:
   - **Preserve synchronous `queryIndexedLocalRoots(...)` and `hasUnsyncedLocalRoots(...)`** (required by `queryLibrarySearchIndexFast` at `search.ts:366`, `test/seven-performance-pillars-test.mjs:224,233,243`, and `test/commercial-core-perf-test.mjs:1854`): keep a lightweight read-only WAL SQLite reader in `search-index.ts` using **cached `prepare()` statements** (eliminating repeated SQL compilation on hot reads) and clean close on `closeLibrarySearchIndex()`.
   - **Preserve `syncLocalRoots(...)` + `closeLibrarySearchIndex()` WAL/SHM truncate semantics** (required by `test/commercial-core-perf-test.mjs:1772-1835`, which intercepts in-process `fs.promises.stat`/`readFile` during `syncLocalRoots` and asserts `-wal`/`-shm` truncation on close), while caching `prepare()` statements in `search-index.ts`.
   - **Add `syncLocalRootsAsync(...)` and `queryIndexedLocalRootsAsync(...)`** routed through the lazy `library-search-worker.ts` `Worker` (`new Worker(path.join(applicationRoot(), 'out/main/library-search-worker.js'))`, `unref()` when idle, `ref()` when active, drained in `closeLibrarySearchIndex()`) and wire `librarySearch` / `queryLibrarySearchIndexForHub` (`hubSearch`) to the worker-backed async path so interactive UI searches never block the main thread.
   - Raise small-root stale threshold from `1_500ms` to `10_000ms` (or `5_000ms`–`15_000ms` with explicit invalidation on workspace mutations) so rapid `Cmd+K` typing does not trigger repeated tree walks every 1.5s.
3. **Build & Packaging Wiring**:
   - `electron.vite.config.ts`: add `'library-search-worker': resolve(__dirname, 'src/main/library-search-worker.ts')` to `main.build.rollupOptions.input`.
   - `scripts/build-server.mjs`: add `'library-search-worker': path.join(root, 'src/main/library-search-worker.ts')` to `entryPoints`.
   - `scripts/package-server.mjs`: add `'out/main/library-search-worker.js'` (and `'out/main/asset-index-worker.js'` if needed for standalone parity) to `approvedResources` (line 37) and copy list (line 45).

### 5.2 Fix `CAT4-07` — Message Index & Asset Index Performance
1. **`src/main/message-index.ts` & `src/main/message-index-client.ts`**:
   - **Incremental tokenization (`message-index.ts:179-197`)**: Before calling `tokenizeHybridSearchText(searchText)`, fetch existing `(id, body)` (or `hash`) for the changed source and skip `tokenizeHybridSearchText` + `upsert` for rows whose serialized `body` and `ordinal`/`tie` did not change!
   - **Consolidate `galleryMessageIndex` CTEs (`message-index.ts:298-326`)**: Collapse the 4 repeated `WITH base AS (...)` queries into fewer passes (or cache the `temp` materialized table / run single CTE pass returning `boundary`, `anchor`, `totals`, and page rows together).
   - **Query concurrency (`message-index-client.ts:49-69`)**: Allow read-only `search`/`gallery` queries sharing the same `(scope, preferences)` or already-synced versions to avoid redundant `sync` round-trips, and only serialize write/sync mutations.
2. **`src/main/asset-index-worker.ts` & `src/main/asset-index-query.ts`**:
   - **Incremental `(mtimeMs, bytes)` skip (`asset-index-worker.ts:45-71`)**: Load existing `(path -> { bytes, modified })` for `root.id` once before `walk()`; skip `JSON.stringify(owner(...))` and `insert.run(...)` when `stat.size === prior.bytes && stat.mtimeMs === prior.modified`!
   - **Cache `prepare()` statements**: Move `db.prepare(...)` in `configure` (:84-85) and `stats` (:104) to cached prepared statements.
   - **Index/FTS acceleration (`asset-index-query.ts:6`)**: Add FTS5 trigram or lowercase `instr()` / indexed `name_lower` / `path_lower` columns so `args.query` does not force full-table `LIKE '%...%'` scans across large workspaces.

### 5.3 Fix `CAT4-08` — Parallel Library Walks & Cancellable `hub-search`
1. **`src/main/library/overview.ts` & `src/main/library/search.ts`**:
   - Replace sequential `for (const desc of descriptors) { await scanDirectory(...) }` with bounded concurrency (e.g., concurrency pool of `4` local roots at a time), checking `searchToken === latestSearchToken` before/after each root.
2. **`src/main/hub-search.ts:39-50,140-160`**:
   - Pass an `AbortController` (`signal`) into `withSoftTimeout(taskFactory, fallback, timeoutMs)`: when the soft timeout fires, call `controller.abort()` so `searchMessages` / `searchLibraryIndex` cancel pending work immediately instead of running detached in the background.

---

## 6. Verification Plan

1. **Existing Library, Indexing & Server Build Tests** (read-only):
   ```sh
   npm run typecheck
   npm run build
   npm run build:server
   node test/library-core-test.mjs
   node test/message-index-test.mjs
   node test/message-index-worker-test.mjs
   node test/assets-performance-test.mjs
   node test/slimming-read-model-test.mjs
   node test/architecture-boundaries-test.mjs
   ```
2. **Required New Regression Tests** (`test/seat-07-indexing-perf-test.mjs`):
   - `CAT4-01`: Verify `out/main/library-search-worker.js` exists after `npm run build` and `npm run build:server`, runs `syncRoot` + `query` off the main thread, and `closeLibrarySearchIndex()` drains cleanly.
   - `CAT4-07`: Append 1 message to a 500-message group and assert `syncMessageIndex` only re-tokenizes/updates the 1 new row; assert `asset-index-worker` skips unchanged `(mtimeMs, bytes)` files on second scan.
   - `CAT4-08`: Trigger `runHubSearch` with a slow `searchMessages` mock and verify its `AbortSignal` is aborted when `SUBQUERY_TIMEOUT_MS` elapses.
