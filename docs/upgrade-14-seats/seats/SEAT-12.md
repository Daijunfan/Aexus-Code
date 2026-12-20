# Seat 12 — Channels, Channel Store/Storage, CLI (`bin/`) & Core Domains

## 1. Seat Identity & Wave
- **Seat**: `12` (`SEAT-12`)
- **Title**: Channels, Channel Store/Storage, CLI (`bin/`) & Core Domains
- **Execution Wave**: **Wave 2** (consumes `fs/path-guard.ts` from Seat 03 and `domains/shared-helpers.ts` from Seat 02; exports `isHostReferencedByChannelStorage` from `src/main/channel-storage-transport.ts` consumed by Seat 04 `domains/cloud-hosts.ts`)
- **Dependencies**:
  - **Seat 02** (`src/main/domains/shared-helpers.ts`, `src/main/authorization.ts`)
  - **Seat 03** (`src/main/fs/path-guard.ts` — `isInside(root, candidate, { realpath: true })`)
  - **Seat 04** (`src/main/cloud-hosts.ts` — `cloudHostTarget`, consumes `isHostReferencedByChannelStorage`)
  - **Seat 08** (`src/main/channel-migration.ts` — consumes Windows/POSIX path helpers)

---

## 2. Assigned Audit Findings

| Canonical ID | Summary | Exact File Paths, Symbols & Line Ranges | Verified Root Cause |
|---|---|---|---|
| `CAT2-06` | Manager workspace boundary bypass via lexical `inside()` & incomplete `card.access-mode` native check | `src/main/domains/employees-sessions.ts` (`card.access-mode`:414–419, `card.create`:571–575) | 1. `card.create` (`571–575`) validates manager-provided local `a.cwd` with lexical `inside(root, candidate)` instead of `isInside(root, candidate, { realpath: true })`, allowing a pre-existing symlink inside `centralizedWorkspacesRoot` to escape to an arbitrary directory.<br>2. `card.access-mode` (`414–419`) only checks `card.threadId \|\| card.claudeSessionId` and omits `nativeSessionRefs(card).length > 0` / ACP/Pi/Cline native history (and lacks check against `isNativeAcp(card.engine)` or `mode === 'cloud'` when upgrading/setting `'isolated'`). |
| `CAT2-07` | `session.list` leaks full `Store` (including host/preference metadata) to `Governor` | `src/main/domains/employees-sessions.ts` (`session.list`:226–232) | When `!a.live`, `session.list` returns `{ ...store, sessions: workspaceStatuses(store) }` directly to non-operator callers (`Governor` / `Secretary` / `Manager`), leaking unfiltered `store.sessions` metadata, `store.cloudHosts` / preferences, and all employees regardless of caller scope. |
| `CAT3-04` | `host.remove` ignores `channel_storage` / `content_storage` (`isHostReferencedByChannelStorage`) | `src/main/channel-storage-transport.ts` | `channel-storage-transport.ts` does not export a unified `isHostReferencedByChannelStorage(hostId)` check covering both `channel_storage` (`listAllChannelStorage()` per-channel bindings) and global archive `content_storage` (`channelStorageSettings()`), so Seat 04's `host.remove` could delete a cloud host actively backing channel archives or media. |
| `CAT3-05` | `channelUsedPaths` hardcodes `path.posix` on Windows remotes | `src/main/channel-storage.ts` (`channelUsedPaths`:492–504, `resolveChannelStoragePlan`:565–620) | `channelUsedPaths` (`498`) calls `path.posix.resolve(st.directory)` unconditionally for all remote storages regardless of `cloudHostTarget(hostId).os`, while `resolveChannelStoragePlan` (`568`, `600`, `617`) uses `path.win32` (`paths.resolve`) on Windows remotes. The mismatch lets two Windows channels collide on the same folder (and diverges on `C:\` vs `c:\` casing). |
| `CAT4-06` | Channel N+1 SQLite queries & sync `existsSync` in `channel-store.ts` | `src/main/channel-store.ts`:150–175 (`projectChannelDocuments`/`projectChannelPost`), `320–345` (`recomputeChannelStats`) | `channel-store.ts` issues per-file/per-post SQLite queries and uncached `fs.existsSync` in single-post projection (`projectChannelDocuments`:150–162, `projectChannelPost`:167–175) and 5 separate `stmt(...).get(...)` queries in `recomputeChannelStats` (`320–345`) instead of batched SQL/CTEs (note `projectChannelPosts`:176–239 already batches via `json_each(?)` and `existsCache`). |
| `CAT5-05` | Bloat & duplication in `domains/`, `channels.ts`, & `bin/command-inputs.json` | `src/main/domains/employees-sessions.ts` (`session.rename`:362–369 vs `card.rename` duplicate); `src/main/channels.ts` (`channelRequest` duplicate switch cases:1138–1184, `pruneChannelNews` vs `pruneChannelNewsAsync` duplicate:1188–1260); `bin/command-inputs.json` (11,837 LOC), `docs/managers/*`, `API.md` (CLI index) | 1. `channels.ts:1138–1184` handles `channel.sources`, `channel.source-image`, `channel.publish`, `channel.media-put`, and `channel.post` twice (before and inside the admin `switch`), creating dead/divergent branches.<br>2. `channels.ts:1188–1260` duplicates expiration/media-cleanup SQL & filesystem logic between `pruneChannelNews` and `pruneChannelNewsAsync`.<br>3. `scripts/sync-manager-docs.mjs:35` writes `bin/command-inputs.json` (11,837 LOC) as pretty-printed `JSON.stringify(compileCliInputs(CLI_COMMANDS), null, 2)` of `[name, source, type, required, truthy]` tuples; compacting removes unnecessary multi-line pretty-print whitespace while preserving `npm run docs:managers -- --check` parity. |
| `CAT6-13` | `domains/employees-sessions.ts` `card.create` TOCTOU | `src/main/domains/employees-sessions.ts` (`card.create`:515–600, specifically lines 529–595) | `card.create` checks `clientRequestId` idempotency (`529–538`), awaits `checkCloudNative` / `resolveEmployeeWorkspace` (`567–576`), and only then re-reads `store` (`577`) and writes the employee without a creation single-flight lock or post-await `clientRequestId` re-check. Two concurrent `card.create` calls with the same `clientRequestId` or same target folder both pass preflight and create duplicate employees/workspaces. |
| `CAT6-14` | `domains/views-ui.ts` `view.close` drops `channelId`/`sourceId` | `src/main/domains/views-ui.ts` (`view.close`:291–324, specifically lines 299–307) | When closing a detail/conversation view whose `view.returnTo` is `{ kind: 'news', channelId, sourceId, chatId }`, lines `299–307` either switch to `{ kind: 'messages', chatId: group.id }` (completely abandoning `kind: 'news'`) or return `{ kind: 'messages' }`, dropping `channelId` and `sourceId` (while line `322` even checks `view.kind === 'news'` and strips `channelId`/`chatId`). |
| `CAT6-15` | `channels.ts:1026` unchecked non-null assertion `TypeError` | `src/main/channels.ts` (`channelTimeline`:1024–1026) | `postsById.get(String(entry.id))!` assumes every non-message timeline entry exists in `loadAndProjectPosts(newsIds)`. If a post expired, was deleted, or filtered out between `channelArchiveTimeline` and `loadAndProjectPosts`, destructuring `{ saved: _, savedAt: __, ...post } = undefined!` throws an unhandled `TypeError` crashing `channel.timeline`. |
| `CAT6-16` | `bin/deepseek-worker.cjs:71` unguarded `JSON.parse` & `bin/command-inputs.cjs:22` over-eager heuristic | `bin/deepseek-worker.cjs`:71; `bin/command-inputs.cjs`:22 | 1. `bin/deepseek-worker.cjs:71` executes `JSON.parse(option.value)[1] === selected` outside `try/catch`; non-JSON option values (e.g., plain string IDs) throw an unhandled `SyntaxError` (whereas line 19's `name()` helper wraps `JSON.parse` safely).<br>2. `bin/command-inputs.cjs:22` treats ANY string matching `/^[\s{"@[]/` as JSON via `jsonArgument(input)`, breaking plain text arguments starting with whitespace, `@mentions`, or literal `{`/`[` prefixes. |

---

## 3. Disjoint File Ownership

### Writable Files (Seat 12 Only)
- `src/main/channels.ts`, `src/main/channel-access.ts`, `src/main/channel-avatars.ts`, `src/main/channel-content-policy.ts`, `src/main/channel-content.ts`, `src/main/channel-discovery.ts`, `src/main/channel-discussion.ts`, `src/main/channel-download.ts`, `src/main/channel-engines.ts`, `src/main/channel-export.ts`, `src/main/channel-fetch.ts`, `src/main/channel-files.ts`, `src/main/channel-filters.ts`, `src/main/channel-ingress.ts`, `src/main/channel-members.ts`, `src/main/channel-persistence.ts`, `src/main/channel-source-order.ts`, `src/main/channel-storage-transport.ts`, `src/main/channel-storage.ts`, `src/main/channel-store.ts`, `src/main/channel-subscription-sync.ts`, `src/main/channel-timeline.ts` (**explicitly excludes `src/main/channel-migration.ts`**, owned by Seat 08)
- `src/main/domains/employees-sessions.ts`, `src/main/domains/views-ui.ts`, `src/main/domains/messaging-channels.ts`, `src/main/domains/visual-governance.ts`, `src/main/domains/workers.ts`, `src/main/domains/chats.ts`, `src/main/domains/index.ts` (**excludes `shared-helpers.ts` & `workspace-files.ts`** Seat 02, `cloud-hosts.ts` Seat 04, `plugins.ts` Seat 03)
- `src/main/ui.ts`, `src/main/presentation.ts`, `src/main/api-*.ts`, `src/main/documentation-tool.ts`, `src/main/protocol-lines.ts`, `src/main/exec.ts`, `src/main/external.ts`, `src/main/platform.ts`, `src/main/resources.ts`, `src/main/scope.ts`, `src/main/shared-directory.ts`, `src/main/avatar-catalog.ts`, `src/main/notion-connector.ts`, `src/main/offscreen-render-pool.ts`, `src/main/native-file-drag.ts`, `src/main/image-*.ts`, `src/main/visual-capture.ts`, `src/main/visual-cards.ts`, `src/main/visual/*.ts`
- `bin/*`, `scripts/sync-manager-docs.mjs` (plus generated `docs/managers/*` and generated CLI command index block in `API.md` via `npm run docs:managers`)
- `src/shared/api-effects.ts`, `src/shared/api-registry.ts`, `src/shared/api-schema.ts`, `src/shared/app-views.ts`, `src/shared/avatars.ts`, `src/shared/channel-fetch.ts`, `src/shared/channel-filter.ts`, `src/shared/channel-schema.ts`, `src/shared/channels.ts`, `src/shared/cli-contract.ts`, `src/shared/core-paths.ts`, `src/shared/demon-slayer-avatars.ts`, `src/shared/employee-profile.ts`, `src/shared/format/bytes.ts`, `src/shared/garden-of-sinners-avatars.ts`, `src/shared/knowledge-sources.ts`, `src/shared/news-events.ts`, `src/shared/office.ts`, `src/shared/protocol.ts`, `src/shared/telegram-wallpapers.ts`, `src/shared/view.ts`, `src/shared/visual-capture.ts`, `src/shared/visual-cards.ts`
- **New regression tests**: `test/seat-12-*.mjs`

### Explicitly Forbidden Neighbor Files (DO NOT MODIFY)
- `src/main/channel-migration.ts` (Seat 08)
- `src/main/domains/shared-helpers.ts`, `src/main/domains/workspace-files.ts`, `src/main/authorization.ts` (Seat 02)
- `src/main/domains/plugins.ts`, `src/main/fs/path-guard.ts` (Seat 03)
- `src/main/domains/cloud-hosts.ts`, `src/main/cloud-hosts.ts`, `src/main/workspaces.ts` (Seat 04)
- Existing test files (`test/channels-core-test.mjs`, `test/cli-contract-test.mjs`, `test/cli-foundation-test.mjs`, `test/slimming-domains-test.mjs`, `test/navigation-ui-test.mjs`) are **read-only**.

---

## 4. Cross-Seat Interface Contracts

1. **Consume `isInside` (`INTERFACE_CONTRACTS.md §4.9 #2`, Seat 03 → Seat 12)**:
   - `src/main/domains/employees-sessions.ts` uses `isInside(root, candidate, { realpath: true })` from `../fs/path-guard`.
2. **Export `isHostReferencedByChannelStorage(hostId)` (`INTERFACE_CONTRACTS.md §4.9 #6` & `§1 #1` Acyclic Graph, Seat 12 → Seat 04)**:
   - Export from `src/main/channel-storage-transport.ts`:
     ```ts
     export function isHostReferencedByChannelStorage(hostId: string): boolean
     ```
     **Cycle-Free Implementation**: `channel-storage.ts:21` already imports `channelStorageSettings` from `./channel-storage-transport`. To preserve 0 runtime cycles (`node test/architecture-boundaries-test.mjs`), `channel-storage-transport.ts` MUST NOT import `./channel-storage` (`listAllChannelStorage`). Instead, query `all('SELECT config FROM channel_storage')` (and any `metadata` `'content_storage'`) directly via `./channel-store` (already imported at line 3 of `channel-storage-transport.ts`) plus `channelStorageSettings()?.hostId === hostId`.
3. **API / CLI / Doc Sync Invariant (`INTERFACE_CONTRACTS.md §1 #4`)**:
   - Any changes to `src/shared/api-registry.ts`, `bin/command-inputs.cjs`, or `scripts/sync-manager-docs.mjs` MUST update `docs/managers/*`, `API.md`, and `bin/command-inputs.json` via `npm run docs:managers` and pass `npm run docs:managers -- --check` with zero drift.

---

## 5. Detailed Upgrade & Refactoring Design

### 5.1 Domains Security & Concurrency Fixes (`CAT2-06`, `CAT2-07`, `CAT6-13`, `CAT6-14`)
1. **`card.create` TOCTOU & Containment (`CAT2-06`, `CAT6-13`)**:
   - In `src/main/domains/employees-sessions.ts`:
     - Replace lexical `inside(root, candidate)` (`574`) with `isInside(root, candidate, { realpath: true })` (plus canonical check on parent/existing segments).
     - Wrap `card.create` with a serialized creation lock (or `withSingleFlight('card.create', ...)` + per-`clientRequestId` in-flight map): re-check `employeeCreations` (`clientRequestId`) and target workspace collisions inside the critical section immediately before committing `updateStore(...)`, and clean up the created workspace directory if `updateStore` throws.
2. **`card.access-mode` Completeness (`CAT2-06`)**:
   - At lines `414–419`: reject changing `accessMode` when `card.threadId || card.claudeSessionId || nativeSessionRefs(card).length > 0`; additionally reject setting `accessMode = 'isolated'` when `card.kind === 'cloud-native-worker' || employeeSettings(store, card).mode === 'cloud' || isNativeAcp(card.engine)` (matching `card.create` & `cloneEmployee` fail-closed rules).
3. **`session.list` Projection (`CAT2-07`)**:
   - At lines `226–232`: when `!a.live`, filter/project `sessions` via `visibleEmployees()` + `publicEmployee(...)` for non-operator callers (`!isAppAdministrator(principal)` or `principal.kind !== 'operator'`), and strip `cloudHosts`, sensitive preferences, and raw store internals so `Governor` / `Secretary` / `Manager` only see authorized employee summaries and workspace statuses.
4. **`view.close` Restoration (`CAT6-14`)**:
   - In `src/main/domains/views-ui.ts` (`299–307`): when `back?.kind === 'news'`, restore `{ kind: 'news', ...(back.channelId ? { channelId: back.channelId } : {}), ...(back.sourceId ? { sourceId: back.sourceId } : {}), ...(back.chatId ? { chatId: back.chatId } : {}) }` directly instead of rewriting `kind` to `'messages'` and dropping `channelId`/`sourceId`.
5. **Deduplicate `session.rename` / `card.rename` (`CAT5-05`)**:
   - Extract shared `renameEmployeeRecord(id, title)` helper in `employees-sessions.ts` called by both `session.rename` (`362–369`) and `card.rename`.

### 5.2 Channels Performance, Windows Path Parity & Bug Fixes (`CAT3-04`, `CAT3-05`, `CAT4-06`, `CAT5-05`, `CAT6-15`)
1. **`channels.ts:1026` Safe Timeline Lookup (`CAT6-15`)**:
   - In `channelTimeline` (`1024–1026`), replace `postsById.get(String(entry.id))!` with a null-safe check (`const post = postsById.get(String(entry.id)); if (!post) return null`) and `.filter(Boolean)` so expired/deleted posts never crash `channel.timeline`.
2. **Duplicate Switch & Prune Deduplication (`CAT5-05`)**:
   - Remove the 5 duplicate switch cases in `channelRequest` (`1138–1184`: `channel.sources`, `channel.source-image`, `channel.publish`, `channel.media-put`, `channel.post`) already handled before `requireAppAdministrator()`, keeping non-admin vs admin commands cleanly separated with zero dead branches.
   - Unify `pruneChannelNews` (`1188`) and `pruneChannelNewsAsync` (`1212`) SQL selection/expiration/DB cleanup into one shared helper `collectAndExpireChannelNews(now)` so both sync and async paths share identical DB queries, differing only in file deletion (sync vs batched async `fs.promises.rm`).
3. **`channelUsedPaths` Windows Parity (`CAT3-05`)**:
   - In `src/main/channel-storage.ts` (`492–504`, `565–620`): accept `os?: 'linux' | 'macos' | 'windows'` (resolved from `cloudHostTarget(hostId).os`) in `channelUsedPaths`, normalize with `(os === 'windows' ? path.win32 : path.posix).resolve(st.directory)`, and lowercase keys on Windows so `C:\Channels\A` and `c:\channels\a` collide properly.
4. **Channel Store Batching (`CAT4-06`)**:
   - In `src/main/channel-store.ts` (`150–175`, `320–345`): have `projectChannelPost` / `projectChannelDocuments` share the batched `json_each(?)` + `existsCache` path of `projectChannelPosts` (`176–239`) instead of running separate per-file SQLite + `fs.existsSync` calls, and consolidate `recomputeChannelStats` (`320–345`) from 5 sequential queries into a single CTE/subquery statement with cached prepared statements (`stmt(...)`).
5. **`isHostReferencedByChannelStorage` (`CAT3-04`)**:
   - Export `isHostReferencedByChannelStorage(hostId)` from `src/main/channel-storage-transport.ts`, checking `channelStorageSettings()?.hostId === hostId` and `all('SELECT config FROM channel_storage')` via `./channel-store` (zero import cycle with `./channel-storage`).

### 5.3 CLI (`bin/`) Reliability & Bloat Fixes (`CAT5-05`, `CAT6-16`)
1. **`bin/deepseek-worker.cjs:71` Safe Option Parsing (`CAT6-16`)**:
   - Extract `parseOptionPair(value)` with `try { const parsed = JSON.parse(value); return Array.isArray(parsed) ? parsed[1] : undefined } catch { return undefined }` so non-JSON `option.value` never throws `SyntaxError`.
2. **`bin/command-inputs.cjs:22` `json-or-text` Heuristic (`CAT6-16`)**:
   - Fix `json-or-text` parsing: treat `input` as JSON ONLY if it is a valid JSON object/array (`trimStart()` starts with `{` or `[` and `JSON.parse` succeeds, or starts with `@` pointing to an existing readable JSON file via `jsonArgument`), falling back cleanly to `String(input)` for `@mentions`, leading spaces, or plain text (never rejecting plain text strings like `" hello"` or `"@alice"`).
3. **`bin/command-inputs.json` Compact Generation (`CAT5-05`)**:
   - Update `scripts/sync-manager-docs.mjs:35` (`cliContent`) from pretty-printed `JSON.stringify(compileCliInputs(CLI_COMMANDS), null, 2)` (which expands `[name, source, type, required, truthy]` tuples across 11,837 lines) to compact per-command or single-line JSON (`JSON.stringify(...) + '\n'`), keeping `commandInput` runtime behavior and `npm run docs:managers -- --check` parity 100% intact.

---

## 6. Verification Plan

### Existing Read-Only Verification Commands
```sh
npm run typecheck
npm run build
npm run docs:managers -- --check
node test/channels-core-test.mjs
node test/cli-contract-test.mjs
node test/cli-foundation-test.mjs
node test/slimming-domains-test.mjs
node test/navigation-ui-test.mjs
```

### New Regression Tests (`test/seat-12-*.mjs`)
Create `test/seat-12-channels-domains-and-cli-test.mjs`:
1. `CAT6-15`: `channel.timeline` returns remaining valid entries cleanly when a news `postId` is missing from `postsById` (no `TypeError`).
2. `CAT6-13` / `CAT2-06` / `CAT2-07`: Concurrent `card.create` with same `clientRequestId` is atomic/single-flight; `card.access-mode` blocks switching when `nativeSessionRefs` exists or target is cloud/ACP; `session.list` never leaks full `Store` internals to `Governor`.
3. `CAT6-14`: `view.close` with `returnTo: { kind: 'news', channelId, sourceId }` preserves `kind: 'news'`, `channelId`, and `sourceId`.
4. `CAT3-04` / `CAT3-05`: `isHostReferencedByChannelStorage` detects both `channel_storage` and `content_storage`; `channelUsedPaths` normalizes Windows remote paths case-insensitively.
5. `CAT6-16`: `bin/command-inputs.cjs` passes `" hello"`, `"@alice"`, and `"{not-json"` as literal text for `json-or-text` fields; `bin/deepseek-worker.cjs` `:model` matching handles non-JSON `option.value` safely.
