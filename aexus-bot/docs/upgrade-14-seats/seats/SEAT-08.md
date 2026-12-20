# Seat 08 — Migration Consolidation, Employee Cloning & Conversation Workspaces

## 1. Seat Identity & Wave
- **Seat**: `08` (`SEAT-08`)
- **Title**: Migration Consolidation, Employee Cloning & Conversation Workspaces
- **Execution Wave**: **Wave 2** (consumes Wave 1 `fs/path-guard.ts` contract from Seat 03 and `tunnel.ts`/`workspaces.ts` contracts from Seat 04; coordinates RPC protocol with Seat 05 `Modules/Tunnel/migration_stream.py` and Seat 12 `channel-storage.ts`)
- **Dependencies**:
  - **Seat 03** (`src/main/fs/path-guard.ts` — canonical `resolveSafePath` & `isInside(root, candidate, { realpath: true })`)
  - **Seat 04** (`src/main/tunnel.ts`, `src/main/workspaces.ts`, `src/main/cloud-hosts.ts` — Windows/POSIX path parity, remote target resolution)
  - **Seat 05** (`Modules/Tunnel/migration_stream.py` — `remote-promote`, `remote-cleanup`, `remote-pack`/`remote-unpack`, `bind` & `preserveTrash` RPC parity)
  - **Seat 12** (`src/main/channel-storage.ts`, `src/main/channel-storage-transport.ts`)

---

## 2. Assigned Audit Findings

| Canonical ID | Summary | Exact File Paths, Symbols & Line Ranges | Verified Root Cause |
|---|---|---|---|
| `CAT2-05` | Dangling symlink escape & case-sensitive `.aexus-bot` check (`storage-migration.ts`) | `src/main/storage-migration.ts` (`isExcludedEntry`:364–379, `isSafeInternalSymlink`:381–390) | `isExcludedEntry` compares `part === '.aexus-bot'`, `next === 'trash'`, `next === 'employees'` case-sensitively, allowing `.Aexus-Bot/` or `.AEXUS-BOT/` on case-insensitive filesystems (macOS/Windows) to bypass metadata exclusion. `isSafeInternalSymlink` uses `path.resolve(path.dirname(linkFull), linkTarget)` lexically without resolving intermediate directory symlinks via `realpath` or rejecting dangling targets. |
| `CAT2-06` | Manager workspace boundary bypass & incomplete isolation checks (`employees.ts`, `card-migrate.ts`) | `src/main/employees.ts` (`cloneEmployee`:469–486); `src/main/card-migrate.ts` (`migrateEmployee`:170–178, 220–227) | Both `cloneEmployee` (lines 480–486) and `migrateEmployee` (lines 221–227) validate manager-requested local `cwd` via lexical `inside(root, candidate)` rather than `isInside(root, candidate, { realpath: true })`, enabling pre-existing symlink escape outside `centralizedWorkspacesRoot(store)`. In addition, `card.access-mode` / clone isolation checks must stay consistent with `isNativeAcp()` / cloud fail-closed rules (`employees.ts`:469–477, `card-migrate.ts`:170–178). |
| `CAT3-03` | Configured `channel` storage breaks non-admin agent write authorization | `src/main/conversation-workspaces.ts` (`layout`:66–72, `workspaceForMember`:94–99, `conversationFileEndpoint`:113–124, `performConversationFile`:157–192) | When a channel has explicit `info.storage` (`kind === 'local'` or `'remote'`), `layout()` (lines 67–72) returns `{ root: info.storage.directory, data: { version: 1, folderName: ..., members: {} }, remote }` with an **empty** `members: {}` map and never provisions or loads per-member subdirectories (`workspace.json` / `data.members[employeeId]`). Consequently: (1) `workspaceForMember()` returns `memberDirectory: undefined`, `memberPath: undefined`; (2) `conversationFileEndpoint()` `writable()` check at line 116 compares `candidate.split('/')[0] === data.members[principal.employeeId]` (`undefined`), rejecting all non-admin agent writes; (3) `performConversationFile()` at lines 173, 181, 185 indexes `data.members[principal.employeeId]` (`undefined`), crashing `path.join(root, own!)` or blocking valid member subfolder writes. |
| `CAT3-05` | Channel migration hardcodes `path.posix` on Windows remotes | `src/main/channel-migration.ts` (`sameStorageLocation`:186–194, `pathsOverlapSameHost`:196–207, `buildProtectedPaths`:209–255, `isProtectedPath`:257–275) | `sameStorageLocation` (line 189), `pathsOverlapSameHost` (lines 200–202), `buildProtectedPaths` (line 221), and `isProtectedPath` (lines 264–266) unconditionally call `path.posix.resolve(...)` and `startsWith(pa + '/')` even when `remote.os === 'windows'` (where paths use backslashes, drive letters, and case-insensitive matching). |
| `CAT3-08` | `card-migrate.ts` Windows case-sensitivity & duplicate host record collisions | `src/main/card-migrate.ts` (`migrateEmployee`:266–278) | `usedOnHost` collects `paths.resolve(c.cwd)` into a case-sensitive `Set<string>` and compares `usedOnHost.has(full)` (lines 266–278), allowing two employees on a Windows cloud host to bind `C:\Work\Bot` and `c:\work\bot` to the same folder; also fails to normalize trailing separators and duplicate host records sharing the same `host`/`port`/`directory`. |
| `CAT3-14` | Remote clone cleanup calls non-existent `'delete'` RPC; `copyViaSshTarStream` / `copyViaTunnelChunks` `bind` rollback & `preserveTrash` gaps | `src/main/employees.ts` (`cleanupCopiedExcludedArtifacts`:169–198, call site:573); `src/main/storage-migration.ts` (`copyViaSshTarStream`:858–891, `copyViaTunnelChunks`:1101, 1126–1151, 1299–1326) | 1. `cleanupCopiedExcludedArtifacts` (`employees.ts`:193) calls `remoteFiles(connId, targetRemote, 'delete', { path: rel })`, which does not exist in `Modules/Tunnel/workspace_files.py` (causes silent swallow in `catch`, leaving `.aexus-bot`/excluded artifacts on remote).<br>2. `copyViaSshTarStream` (`storage-migration.ts`:858–891) only removes `target.directory` in `rollback()` when `promoted && mode === 'create'`; in `mode === 'bind'`, promoted entries merged into an existing directory are NOT rolled back on subsequent switch/manifest failure.<br>3. `copyViaTunnelChunks` (`storage-migration.ts`:1101) sets `effectivePreserveTrash = preserveTrash && target.kind === 'local'` (silently dropping `.aexus-bot/trash` on remote targets), and lines 1299–1320 fail `bind` into non-empty target directories instead of merging non-conflicting entries and recording created paths for rollback. |
| `CAT3-15` | Ancestor workspace deletion unchecked (`storage-migration.ts`) | `src/main/storage-migration.ts` (`cleanupMigrationSource`:1376–1415, specifically line 1396) | `cleanupMigrationSource` checks `guards.some((g) => g === resolved || g.startsWith(resolved + path.sep))`, which compares `resolved` lexically with `path.sep` (broken on root `/` or Windows drive roots `C:\` and case-insensitive Windows paths) and when delegated to `remote-cleanup` relies on Seat 05's remote ancestor check; additionally fails to guard against `resolved` being a parent of any conversation/channel storage root when `protectedPaths` omits dynamic entries. |
| `CAT5-04` | Storage migration duplication (4,966 LOC across 4 files) | `src/main/channel-migration.ts` (1,970 LOC), `src/main/storage-migration.ts` (1,460 LOC), `src/main/card-migrate.ts` (903 LOC), `src/main/chat-migrate.ts` (633 LOC) | Four separate modules duplicate job registries (`jobsById`, `activeJobsByChannel` / entity maps), `clientRequestId` idempotency caches, throttled `STORAGE_MIGRATION_EVENT` progress emitters, `toPublicProgress`, job retention pruning (`MAX_RETAINED_JOBS = 100`), cancellation state, and endpoint comparison helpers. |
| `CAT6-10` | `channel-migration.ts` unsafe cancel leaving active tasks dangling | `src/main/channel-migration.ts` (`getChannelMigrationStatus`:1888–1895) | Cancelling sets `targetJob.cancelled = true` and immediately returns `{ ...targetJob.progress }` without an `AbortController` signal or waiting/propagating abort to active SSH/tunnel transfers (`transferMigrationDirectory` / `channelStorageRpc`), leaving child Python processes and remote staging directories running and mutating state after cancellation. |

---

## 3. Disjoint File Ownership

### Writable Files (Seat 08 Only)
- `src/main/migration-job.ts` (**new shared runner**)
- `src/main/storage-migration.ts`
- `src/main/channel-migration.ts`
- `src/main/card-migrate.ts`
- `src/main/chat-migrate.ts`
- `src/main/employees.ts`
- `src/main/clone-context.ts`
- `src/main/clone-ir.ts`
- `src/main/clone-remote.ts`
- `src/main/clone-seeders.ts`
- `src/main/conversation-attachments.ts`
- `src/main/conversation-files.ts`
- `src/main/conversation-notice-time.ts`
- `src/main/conversation-notices.ts`
- `src/main/conversation-policy.ts`
- `src/main/conversation-uploads.ts`
- `src/main/conversation-workspaces.ts`
- `src/main/directory-aliases.ts`
- `src/main/directory-migration.ts`
- `src/main/home-migration.ts`
- `src/shared/storage-migration.ts`
- `src/shared/storage-folder.ts`
- `src/shared/directory-names.ts`
- `src/shared/conversation-workspaces.ts`
- `src/shared/conversation-files.ts`
- `src/shared/conversation-controls.ts`
- `src/shared/conversation-control-schema.ts`
- **New regression tests**: `test/seat-08-*.mjs`

### Explicitly Forbidden Neighbor Files (DO NOT MODIFY)
- `src/main/fs/path-guard.ts`, `src/main/files.ts` (Seat 03)
- `src/main/tunnel.ts`, `src/main/workspaces.ts`, `src/main/cloud-hosts.ts`, `src/main/employee-workspace-removal.ts` (Seat 04)
- `Modules/Tunnel/migration_stream.py`, `Modules/Tunnel/workspace_files.py` (Seat 05)
- `src/main/channel-storage.ts`, `src/main/channel-storage-transport.ts`, `src/main/channels.ts` (Seat 12)
- `src/main/domains/employees-sessions.ts`, `src/main/domains/shared-helpers.ts` (Seats 12 / 02)
- Existing test files (`test/storage-migration-core-test.mjs`, `test/channel-cloud-migration-test.mjs`, `test/cloud-migration-test.mjs`, `test/employee-clone-test.mjs`, `test/conversation-workspaces-test.mjs`) are **read-only**.

---

## 4. Cross-Seat Interface Contracts

### Inbound Dependencies
1. **From Seat 03 (`src/main/fs/path-guard.ts`)**:
   - `isInside(root, candidate, { realpath: true })` and `resolveSafePath(root, rel)` for canonical containment and case-insensitive `.aexus-bot` / `.margin-reader` reserved-directory guards.
2. **From Seat 04 (`src/main/tunnel.ts`, `src/main/workspaces.ts`, `src/main/cloud-hosts.ts`)**:
   - `remoteFiles(connId, target, op, args, timeoutMs)` (uses `'remove-directory'` / `'copy-remove'` instead of non-existent `'delete'`).
   - `cloudHostTarget(hostId, directory)` returning `{ host, os, directory, ... }`.
3. **From Seat 05 (`Modules/Tunnel/migration_stream.py` & `workspace_files.py`)**:
   - `remote-promote` returns `{ path, promotedEntries?: string[] }` so `bind` mode rollback can remove only newly promoted entries.
   - `remote-cleanup` validates protected ancestor paths case-insensitively on Windows remotes.
4. **From Seat 12 (`src/main/channel-storage.ts`)**:
   - Expects `channelUsedPaths` / host-aware OS path normalization parity.

### Outbound Guarantees (New Shared Module `src/main/migration-job.ts`)
- Exports `MigrationJobRunner` / `createMigrationJobRunner<TEntityKey>` implementing `INTERFACE_CONTRACTS.md §4.5`:
  - `registerJob(opts)` with `clientRequestId` + caller principal + request-fingerprint idempotency (`409` on mismatched fingerprint).
  - `AbortController` per job; `cancel(jobId | entityId)` aborts the `AbortController`, prevents cancelling during atomic `switching`/`cleaning` commit stages, waits for in-flight transfer workers/rollback hooks to settle or marks `cancelling` until cleanup completes.
  - Throttled `STORAGE_MIGRATION_EVENT` emitter (`PROGRESS_THROTTLE_MS = 120`, forced emit on stage transitions & terminal states).
  - Bounded retention pruning (`MAX_RETAINED_JOBS = 100`, keeping running jobs intact).
  - `migrationLocation(endpointOrStorage, hostOs?)` helper using `path.win32` for `os === 'windows'` and `path.posix` otherwise, with case-insensitive equality/prefix comparison on Windows.

---

## 5. Detailed Upgrade & Refactoring Design

### 5.1 Shared `src/main/migration-job.ts` & Bloat Reduction (`CAT5-04`, `CAT6-10`)
1. Extract shared job-runner lifecycle from `storage-migration.ts`, `channel-migration.ts`, `card-migrate.ts`, and `chat-migrate.ts` into `src/main/migration-job.ts`:
   - Maintain `jobsById`, `activeByEntity`, `idempotencyByCallerKey`, `AbortController`, and `cleanupHooks: Array<() => Promise<void>>`.
   - Enforce `MAX_RETAINED_JOBS = 100` on terminal jobs.
   - Replace `channel-migration.ts` boolean `targetJob.cancelled = true` (`1888–1895`) with `runner.cancel(lookup)` which invokes `ctrl.abort(new Error('Migration cancelled by caller'))`, threads `signal` into all `remoteFiles` / `transferMigrationDirectory` / `channelStorageRpc` calls, and awaits in-flight rollback hooks before transitioning `status` to `'cancelled'`.
   - Target LOC reduction: shrink `channel-migration.ts`, `storage-migration.ts`, `card-migrate.ts`, `chat-migrate.ts` by >= 30% combined boilerplate (~1,500+ LOC eliminated).

### 5.2 Host-OS-Aware Path Normalization & Windows Parity (`CAT3-05`, `CAT3-08`, `CAT3-15`)
1. In `migration-job.ts`, implement:
   ```ts
   export function normalizeHostPath(raw: string, os: 'linux' | 'macos' | 'windows' | undefined): string
   export function isSameHostPath(a: string, b: string, os: 'linux' | 'macos' | 'windows' | undefined): boolean
   export function isHostPathOverlap(a: string, b: string, os: 'linux' | 'macos' | 'windows' | undefined): boolean
   ```
   - When `os === 'windows'`: use `path.win32.resolve(raw)`, strip trailing `\` (except drive root `C:\`), and compare lowercased paths.
   - When `os !== 'windows'`: use `path.posix.resolve(raw)` and compare case-sensitively (unless local macOS `realpathSync` canonicalization applies).
2. Update `channel-migration.ts` (`sameStorageLocation`, `pathsOverlapSameHost`, `buildProtectedPaths`, `isProtectedPath` at lines 186–275) to resolve `hostOs` via `cloudHostTarget(hostId).os` and call `isSameHostPath` / `isHostPathOverlap` instead of `path.posix.resolve` + `startsWith(pa + '/')`.
3. Update `card-migrate.ts` (`266–278`) to normalize `usedOnHost` with `normalizeHostPath(c.cwd, baseTarget.os)` and compare with `isSameHostPath` (case-insensitive on Windows), plus detect duplicate host targets sharing the same resolved host identity & path.
4. Update `storage-migration.ts` (`cleanupMigrationSource` at line 1396) to check ancestor protection using `isInside(resolved, guard, { realpath: true })` (fixing trailing-separator root edge cases like `/`) and verify `protectedPaths` always includes `centralizedWorkspacesRoot`, `APP_HOME`, `applicationRoot()`, active employee directories, and channel/group storage directories.

### 5.3 Symlink & Reserved-Folder Hardening (`CAT2-05`, `CAT2-06`)
1. `storage-migration.ts`:
   - In `isExcludedEntry` (`364–379`): compare `part.toLowerCase()` against `'.aexus-bot'`, `'.margin-reader'`, `'.aexus-channel'`, `'.agents-transfer-'`, `'.aexus-migrate-'`, and `next.toLowerCase()` against `'trash'`, `'employees'`.
   - In `isSafeInternalSymlink` (`381–390`): reject dangling symlinks (`!fs.existsSync(linkFull)`), resolve intermediate directory segments via `fs.realpathSync(path.dirname(linkFull))` and `fs.realpathSync(linkFull)`, and verify containment via `isInside(rootResolved, targetResolved, { realpath: true })` from Seat 03.
2. `employees.ts` (`480–486`) & `card-migrate.ts` (`221–227`):
   - Replace lexical `inside(root, candidate)` with `isInside(root, candidate, { realpath: true })` (and verify no intermediate symlink component inside `root` points outside `root`).

### 5.4 Remote Clone Cleanup, `bind` Rollback & `preserveTrash` (`CAT3-14`)
1. `employees.ts` (`cleanupCopiedExcludedArtifacts`:169–198):
   - Replace invalid `remoteFiles(connId, targetRemote, 'delete', { path: rel })` (line 193) with `remoteFiles(connId, targetRemote, 'remove-directory', { path: rel, protectedPaths: [], allowRoot: false })` (and fallback `'copy-remove'` if `rel` is a file).
2. `storage-migration.ts`:
   - In `copyViaSshTarStream` (`858–891`): track `promotedEntries` returned by `promote()` when `mode === 'bind'`. In `rollback()`, if `promoted && mode === 'bind'`, remove only `promotedEntries` (both local and remote via `remote-cleanup` with explicit `entries`), never wiping pre-existing unrelated files in the bound target directory.
   - In `copyViaTunnelChunks` (`1101`, `1126–1151`, `1299–1326`):
     - When `mode === 'bind'` and the target directory is non-empty, stage and commit only non-conflicting entries (failing fast if any top-level entry conflicts before mutating), and record `promotedEntries` so `rollback()` cleanly deletes only newly committed entries.
     - Support `preserveTrash` on remote targets when `effectivePreserveTrash` uses explicit `migration_stream.py` or a dedicated validated `preserve-trash` staging path rather than silently dropping trash on remote chunk fallback (or fail closed with an explicit error if `preserveTrash` is requested and the remote transport cannot preserve `.aexus-bot/trash`).

### 5.5 Configured Channel Storage Member Authorization (`CAT3-03`)
1. `src/main/conversation-workspaces.ts`:
   - Separate `resolveChannelMemberSubdirs(info, root, remote, create)` from local `APP_HOME/conversation-workspaces/...` layout:
     - When `info.kind === 'channel'` and `info.storage` is configured (local OR remote):
       - Store/read member directory mapping in a dedicated metadata manifest (local: `path.join(APP_HOME, 'conversation-workspaces', 'channel-storage', `${info.id}.json`)`; or remote-safe `workspace.json` inside `.aexus-channel/` managed metadata) so `data.members[employeeId]` is deterministically populated for every current channel member (preserving any existing subfolder names if already present on disk).
       - Provision missing member subfolders (`directory(path.join(root, folder), create)` locally or `remoteFiles(..., 'mkdir', { path: folder })` remotely when `create === true`).
     - Ensure `workspaceForMember()` populates `memberDirectory` and `memberPath` (`paths.join(root, memberDirectory)`) for both local and remote configured channel storage.
     - Ensure `conversationFileEndpoint()` and `performConversationFile()` use `data.members[principal.employeeId]` consistently, and reject writes cleanly with a clear error if a non-member agent attempts access.

---

## 6. Verification Plan

### Existing Read-Only Verification Commands
```sh
npm run typecheck
npm run build
node test/storage-migration-core-test.mjs
node test/channel-cloud-migration-test.mjs
node test/cloud-migration-test.mjs
node test/employee-clone-test.mjs
node test/conversation-workspaces-test.mjs
```

### New Regression Tests (`test/seat-08-*.mjs`)
Create `test/seat-08-migration-and-workspaces-test.mjs` using temporary `AEXUS_BOT_HOME` and mock/fixture remotes covering:
1. `CAT3-03`: Configured local & remote `channel` storage allows non-admin channel members to read shared files and write inside their own `memberDirectory`, while blocking writes to other members' subfolders and root.
2. `CAT3-05` / `CAT3-08`: Windows remote `sameStorageLocation`, `pathsOverlapSameHost`, `isProtectedPath`, and `card-migrate` duplicate path detection handle `C:\Work\Bot` vs `c:\work\bot` and backslash normalization.
3. `CAT3-14`: Remote clone cleanup invokes `'remove-directory'` (never `'delete'`); `bind` rollback removes only newly promoted entries without deleting pre-existing files in the bound folder.
4. `CAT2-05` / `CAT2-06`: `.Aexus-Bot/` mixed-case folder is excluded during migration; dangling symlinks inside migration source are rejected; manager local clone/migrate rejects symlink escapes outside `centralizedWorkspacesRoot`.
5. `CAT6-10`: `channel.migrate-status --cancel` aborts the `AbortController` and waits/cleans up active staging state rather than leaving tasks dangling.
