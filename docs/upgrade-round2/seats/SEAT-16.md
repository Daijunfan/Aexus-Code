# SEAT-16: Channels, Channel Store/Storage, Ingress & Notion Connector

---

## 1. Seat Identity & Wave
- **Seat**: `16`
- **Title**: Channels, Channel Store/Storage, Ingress & Notion Connector
- **Execution Wave**: **Wave 2** (Depends on Wave 1 `Seat 05` `readStoreReadOnly()`; coordinates with `Seat 13` `cancelChannelMigrationAndWait`, `Seat 15` `assets.ts:cloudDocuments`, and `Seat 17` `api-registry.ts` / `messaging-channels.ts`).
- **Scope Boundary**: Strictly `Aexus-Bot` (`0.58.1` on `main`). Zero `Aexus-Code` or `Work`/`Build` cross-product integrations.

---

## 2. Assigned Audit Findings

| Finding ID | Title | Exact Files, Symbols & Lines | Root Cause |
|---|---|---|---|
| `R2-SEC-04` / `H-1` (High) | `notion-connector.ts` SSRF, plaintext HTTP, Bearer exfiltration on redirect, & missing fetch timeout | `src/main/notion-connector.ts`:63-67 (`notionConfig`), 162-186 (`notionFetchPage`) | `apiBase` validation only checks `/^https?:\/\/.+/`, allowing plaintext `http://`, loopback (`127.0.0.1`), link-local metadata (`169.254.169.254`), and RFC1918 IPs. `notionFetchPage` sends `Authorization: Bearer ${token}` with default `redirect: 'follow'` (forwarding the Bearer token on 302 or pivoting internally) and sets no `AbortSignal.timeout`. |
| `R2-SEC-07` / `H-5` (High) | `channel-ingress.ts` missing HTTP timeouts, `Host` validation, concurrency cap, & rate limiting | `src/main/channel-ingress.ts`:11-34 (`receive`, `syncChannelIngress`) | Buffers up to `12 MB` (`for await (const part of req)`) with no `server.headersTimeout`, `server.requestTimeout`, `req.setTimeout`, `Host` validation, max in-flight concurrency limit, or per-IP / per-collector-token rate limiting (Slowloris & memory-pressure risk). |
| `CAT6-10` / `R2-CLD-03` (High) | `channels.ts:1170` does not await `cancelChannelMigrationAndWait` | `src/main/channels.ts`:1170 (`channelRequest` `'channel.migrate-status'`) | Dispatches `'channel.migrate-status'` synchronously to `getChannelMigrationStatus`, leaving `cancelChannelMigrationAndWait` unwired. Calling `channel.migrate-status --cancel` returns immediately with `status: 'running'` before `drainTasksAndRollback` settles workers and staging cleanup. |
| `M-7` (Medium) | Unbounded post/WAL growth in `channel-store.ts` | `src/main/channel-store.ts`:96 (`db`) | Sets `expires_at = 9007199254740991` (`Number.MAX_SAFE_INTEGER`) on all active posts and media; without bounded per-channel retention / cap or periodic `wal_checkpoint(TRUNCATE)`, `memoryChannelDatabase` and SQLite WAL grow without bound. |
| `R2-PRF-01` (Medium) | Unnecessary mutable `readStore()` clones | `src/main/channel-discussion.ts`:29, 85, 106; `src/main/channel-engines.ts`:29, 69 | Calls `readStore()` for read-only lookups instead of `readStoreReadOnly()`. |
| `R2-CLN-16` (Medium) | Monolithic `channels.ts` (1,297 LOC) & `channel-storage.ts` (1,309 LOC) | `src/main/channels.ts`; `src/main/channel-storage.ts` | Both exceed 800 LOC target and mix storage pooling, asset I/O, publishing, sources, and pruning. |

---

## 3. Disjoint File Ownership

### Writable Files (Exclusive to Seat 16)
- `src/main/channel-access.ts`
- `src/main/channel-avatars.ts`
- `src/main/channel-content-policy.ts`
- `src/main/channel-content.ts`
- `src/main/channel-discovery.ts`
- `src/main/channel-discussion.ts`
- `src/main/channel-download.ts`
- `src/main/channel-engines.ts`
- `src/main/channel-export.ts`
- `src/main/channel-fetch.ts`
- `src/main/channel-files.ts`
- `src/main/channel-filters.ts`
- `src/main/channel-ingress.ts`
- `src/main/channel-members.ts`
- `src/main/channel-persistence.ts`
- `src/main/channel-source-order.ts`
- `src/main/channel-storage-transport.ts`
- `src/main/channel-storage.ts`
- `src/main/channel-store.ts`
- `src/main/channel-subscription-sync.ts`
- `src/main/channel-timeline.ts`
- `src/main/channels.ts`
- `src/main/notion-connector.ts`
- `src/shared/channel-fetch.ts`
- `src/shared/channel-filter.ts`
- `src/shared/channel-schema.ts`
- `src/shared/channels.ts`
- `src/shared/knowledge-sources.ts`
- **(new)** `src/main/channel-storage-pool.ts` *(extracted per-target pooled SSH channel I/O & `channelRemoteOp` from `channel-storage.ts`)*
- **(new)** `src/main/channel-asset-io.ts` *(extracted `putChannelAssetBytes*`, `readChannelAssetBytes*`, `deleteChannelAssetRelPaths`, & local symlink guards from `channel-storage.ts`)*
- **(new)** `src/main/channel-publishing.ts` *(extracted `publish`, `publishBatch`, `mediaPut`, & collector authorization from `channels.ts`)*
- **(new)** `src/main/channel-prune.ts` *(extracted `collectAndExpireChannelNews`, `pruneChannelNews`, & `pruneChannelNewsAsync` from `channels.ts`)*
- **(new)** `test/seat-16-channels-ingress-notion-test.mjs`

### Forbidden Neighbor Files (Do NOT Modify)
- `src/main/channel-migration.ts` (Seat 13), `src/main/assets.ts` (Seat 15), `src/shared/api-registry.ts` / `src/main/domains/messaging-channels.ts` (Seat 17), `src/main/store.ts` (Seat 05).

---

## 4. Cross-Seat Interface Contracts

### Inbound Dependencies
1. **Seat 05 (`src/main/store.ts`)**: Consumes `readStoreReadOnly()`.
2. **Seat 13 (`src/main/channel-migration.ts`)**: Calls `cancelChannelMigrationAndWait(args)` and `getChannelMigrationStatus(args)`.
3. **Seat 17 (`src/shared/api-registry.ts`, `src/main/domains/messaging-channels.ts`)**: `messaging-channels.ts` calls `channelOperation('channel.migrate-status', args)` (which now awaits `cancelChannelMigrationAndWait` when `args.cancel` is true); `api-registry.ts:312` owns `notion.fetch` permission classification (`operator` vs `chat` coordinated with Seat 17).

### Outbound Guarantees
1. **For Seat 13 (`channel-migration.ts`), Seat 15 (`assets.ts`), & Seat 17 (`messaging-channels.ts`)**:
   - `src/main/channels.ts` preserves all existing exported functions (`channelOperation`, `channelRequest`, `getChannelSettings`, `channelFileEndpoint`, `queryChannelPostPrefix`, `pruneChannelNews`, `pruneChannelNewsAsync`, `startChannels`, `closeChannels`, etc.).
   - `src/main/channel-storage.ts` re-exports all existing symbols (`channelRemoteOp`, `closeChannelStoragePool`, `putChannelAssetBytes*`, `readChannelAssetBytes*`, `deleteChannelAssetRelPaths`, `withChannelWriteGuard`, `acquireChannelWriteFence`, `*MigrationDelta*`, etc.) from `channel-storage-pool.ts` and `channel-asset-io.ts` so zero callers break.
   - `src/main/channel-store.ts` preserves `projectChannelPosts`, `projectChannelDocuments`, `liveChannelPost`, `all`/`one`/`run`/`transaction`, etc.

---

## 5. Detailed Upgrade & Refactoring Design

### 5.1 `notion-connector.ts` SSRF, TLS, Redirect & Timeout Hardening (`R2-SEC-04`)
1. **URL & DNS Validation (`notion-connector.ts:63-67, 162-186`)**:
   - Validate `apiBase` with `new URL(...)`:
     - Require `parsed.protocol === 'https:'` (reject `http://` unless an explicit test-only env flag / injected test transport is active for isolated unit tests), reject `parsed.username` / `parsed.password`, `parsed.search`, and `parsed.hash`.
     - Reject literal private/loopback/link-local/CGNAT/ULA hostnames & IP literals (`localhost`, `127.0.0.0/8`, `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `169.254.0.0/16`, `100.64.0.0/10`, `::1`, `fc00::/7`, `fe80::/10`, `::ffff:*`).
   - Before every `fetch` in `notionFetchPage`: resolve `dns.lookup(parsed.hostname, { all: true })` and verify **every** returned IP is public/globally routable (rejecting private/loopback/link-local IPs to block DNS rebinding), and assert `pageRes` URL stays on the validated origin.
2. **Redirect & Timeout Hardening (`L179, L185`)**:
   - Pass `redirect: 'error'` and `signal: AbortSignal.timeout(15_000)` on both `fetch(`${base}/pages/...`)` and `fetch(`${base}/blocks/...`)`.
   - Validate `pageId` format (`/^[a-zA-Z0-9-]{8,64}$/`), and validate `page?.url` at L190 with `https:` only (not `http:`).

### 5.2 `channel-ingress.ts` HTTP Timeouts, `Host` Check, Concurrency & Rate Limits (`R2-SEC-07`)
1. **`src/main/channel-ingress.ts:11-37`**:
   - Configure `candidate.headersTimeout = 10_000`, `candidate.requestTimeout = 30_000`, `candidate.keepAliveTimeout = 5_000`, `candidate.maxHeadersCount = 64`.
   - Inside `receive(req, res)`:
     - Call `req.setTimeout(15_000, () => req.destroy(failure('Request body timed out', 408, 'REQUEST_TIMEOUT')))`.
     - Validate `req.headers.host` against expected loopback/configured `${host}:${port}` (stripping brackets for IPv6) — reject mismatched `Host` with `403` to block DNS rebinding.
     - Enforce `MAX_INFLIGHT_REQUESTS = 32` (`if (requests.size >= MAX_INFLIGHT_REQUESTS) throw failure('Ingress server busy', 503, 'OVERLOADED')`).
     - Enforce sliding-window per-IP rate limits (e.g., max 60 auth failures / 120 requests per minute per `remoteAddress`, and max 240 requests per minute per collector token hash -> `429` with `Retry-After`).
     - Bound rate-limiter maps (evict stale entries / cap at 2,048 keys).

### 5.3 Async `cancelChannelMigrationAndWait` Wiring (`CAT6-10`)
1. **`src/main/channels.ts:1054, 1170`**:
   - In `channelOperation(command, args)` (around L1054, *before* `channelRequest`):
     - Intercept `if (command === 'channel.migrate-status')`: validate `fields(args, ['jobId', 'id', 'channelId', 'entityId', 'cancel'])` and `requireAppAdministrator()`, and when `args.cancel === true` (or always via async branch), `return await cancelChannelMigrationAndWait(args as any)` (when `args.cancel`) else `return getChannelMigrationStatus(args as any)`.
   - In synchronous `channelRequest` (`L1170`): if `args.cancel === true`, throw `fail('Use the asynchronous channel dispatcher')` (matching `channel.migrate` at L1168) so callers never accidentally run `--cancel` synchronously!

### 5.4 Bounded Retention & WAL Checkpointing (`M-7`)
1. **`src/main/channel-store.ts:96`**:
   - Replace the unconditional `UPDATE posts SET expires_at=9007199254740991 WHERE state='active'` backfill on startup with bounded/configurable retention: respect existing finite `expires_at` values and assign a bounded default retention window (e.g., `created_at + DEFAULT_ACTIVE_POST_RETENTION_MS` or enforce a per-channel max active unsaved post cap `MAX_UNSAVED_POSTS_PER_CHANNEL` during `pruneChannelNewsAsync`, expiring oldest unsaved posts beyond the cap while always preserving `saved_at IS NOT NULL` posts).
   - Ensure `PRAGMA wal_checkpoint(TRUNCATE)` runs both when `expiredCount > 0` and periodically (e.g., when WAL exceeds threshold or every N prune cycles) in `channel-prune.ts`.

### 5.5 `readStoreReadOnly()` & Monolith Decomposition (`R2-PRF-01`, `R2-CLN-16`)
1. Migrate `readStore()` -> `readStoreReadOnly()` in `channel-discussion.ts` (L29, 85, 106) and `channel-engines.ts` (L29, 69).
2. Decompose while maintaining 0 runtime cycles (`test/architecture-boundaries-test.mjs`):
   - `channels.ts` (1,297 LOC) -> `channels.ts` (~680 LOC) + `channel-publishing.ts` (~320 LOC) + `channel-prune.ts` (~180 LOC)
   - `channel-storage.ts` (1,309 LOC) -> `channel-storage.ts` (~680 LOC) + `channel-storage-pool.ts` (~200 LOC) + `channel-asset-io.ts` (~320 LOC)

---

## 6. Verification Plan

1. **Typecheck & Architecture Boundaries**:
   ```sh
   npm run typecheck
   node test/architecture-boundaries-test.mjs
   ```
2. **Existing Channel Regression Suite (Read-Only)**:
   ```sh
   node test/seat-12-channels-domains-and-cli-test.mjs
   ```
3. **New Seat 16 Regression Suite (`test/seat-16-channels-ingress-notion-test.mjs`)**:
   - **`notion-connector.ts` (`R2-SEC-04`)**: Rejects `http://`, `https://127.0.0.1`, `https://169.254.169.254`, `https://10.0.0.1`, userinfo URLs, 302 redirects (verifying `Authorization` is never sent to redirect target), and slow unresponsive mock servers (`AbortSignal.timeout`).
   - **`channel-ingress.ts` (`R2-SEC-07`)**: Verifies `headersTimeout`/`requestTimeout` configured, mismatched `Host` header rejected (`403`), concurrency cap returns `503`, and excessive per-IP requests trigger `429` with `Retry-After`.
   - **`channel.migrate-status --cancel` (`CAT6-10`)**: Calls `channelOperation('channel.migrate-status', { jobId, cancel: true })` during an active migration and asserts the returned status is already terminal `'cancelled'` after workers/staging drain!
   - **`channel-store.ts` (`M-7`)**: Verifies active posts retain bounded retention / per-channel cap pruning without deleting `saved_at IS NOT NULL` posts.
