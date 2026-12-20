# SEAT-13: Channel Migration & Conversation Workspaces

---

## 1. Seat Identity & Wave
- **Seat**: `13`
- **Title**: Channel Migration & Conversation Workspaces
- **Execution Wave**: **Wave 2** (Depends on Wave 1 `Seat 03` `src/main/fs/path-guard.ts` and `Seat 05` `readStoreReadOnly()`, and coordinates with `Seat 12` `migration-job.ts` & `Seat 16` `channel-store.ts` / `channel-storage.ts` / `channels.ts`).
- **Scope Boundary**: Strictly `Aexus-Bot` (`0.58.1` on `main`). Zero `Aexus-Code` or `Work`/`Build` cross-product integrations.

---

## 2. Assigned Audit Findings

| Finding ID | Title | Exact Files, Symbols & Lines | Root Cause |
|---|---|---|---|
| `R2-CLD-01` (Critical) | Silent permanent data loss in `channel-migration.ts` on remote scan error | `src/main/channel-migration.ts`:344-352, 360-368 (`scanChannelMigrationItems`) | Both `channel-tree-inventory` calls (`includeManaged: false` at L345 and `includeManaged: true` at L362) are wrapped in `try { ... } catch (err) { if (signal?.aborted) throw err }`, silently swallowing non-abort errors (SSH drop, timeout, Python crash, EACCES). Migration proceeds with 0 scanned files, commits an empty destination, and deletes the source directory in `cleanupOldSourceAfterCommit` (L1021). |
| `R2-CLD-03` (High) | Incomplete `bind` rollback & silent overwrites in `promoteLocalStage` | `src/main/channel-migration.ts`:688-718 (`promoteLocalStage`) | `mode === 'bind'` recursively merges `stageDir` into `finalDir` (`moveEntries`, L703-711) without checking for conflicting files inside subdirectories (silently overwriting existing files via `fs.renameSync`) and without recording moved entries/created dirs; on mid-way failure, only `.aexus-channel` is restored, leaving partial new files/dirs in `finalDir`. |
| `CAT2-01` (High) | `conversation.download-local` bypasses `assertSafeLocalDestination` | `src/main/conversation-attachments.ts`:185-191 (`downloadAttachmentLocal`) | Checks only `isAppAdministrator()` and `path.isAbsolute(args.path)`, then calls `saveDownload(..., args.path, args.overwrite === true)` without calling `assertSafeLocalDestination`, allowing Secretary to overwrite `APP_HOME` (`control.token`, `sessions.json`), `applicationRoot()`, or `~/.zshrc` / `~/.ssh` / `LaunchAgents`. |
| `R2-CLD-03` (Medium) | Stale `provisionedRemoteMemberDirs` cache & fire-and-forget provisioning | `src/main/conversation-workspaces.ts`:46, 253-281 (`ensureRemoteChannelMemberDirs`, `layout`) | `provisionedRemoteMemberDirs` caches `${hostId}\0${hostStamp}\0${directory}\0${folder}` indefinitely (up to 1,024 entries) and is never invalidated on `channel.migrate` or remote folder removal; `layout()` (L280) runs `ensureRemoteChannelMemberDirs` fire-and-forget with `.catch(() => {})`. |
| `R2-CLD-03` (Low) | Unbounded SQLite `channel_migrations` table (`pruneDisk` omitted) | `src/main/channel-migration.ts`:103-119 (`channelMigrationRunner`) | `channelMigrationRunner` provides `persistence.save`/`loadAll`, but omits `pruneDisk`, causing completed/failed `channel_migrations` rows to grow without bound. |
| `R2-PRF-01` (Medium) | Unnecessary mutable `readStore()` clones | `src/main/conversation-policy.ts`:63, 68, 99 | Calls `readStore()` for read-only employee/store checks instead of `readStoreReadOnly()`. |
| `R2-CLN-13` (Medium) | Monolithic `channel-migration.ts` (1,126 LOC) & `conversation-workspaces.ts` (830 LOC) | `src/main/{channel-migration,conversation-workspaces}.ts` | Both exceed 800 LOC target. |

---

## 3. Disjoint File Ownership

### Writable Files (Exclusive to Seat 13)
- `src/main/channel-migration.ts`
- `src/main/conversation-attachments.ts`
- `src/main/conversation-files.ts`
- `src/main/conversation-notice-time.ts`
- `src/main/conversation-notices.ts`
- `src/main/conversation-policy.ts`
- `src/main/conversation-uploads.ts`
- `src/main/conversation-workspaces.ts`
- `src/shared/conversation-control-schema.ts`
- `src/shared/conversation-controls.ts`
- `src/shared/conversation-files.ts`
- `src/shared/conversation-workspaces.ts`
- **(new)** `src/main/channel-migration-staging.ts` *(extracted `scanChannelMigrationItems`, streamed stage writers, `verifyStageManifest`, and `promoteLocalStage` with full conflict check & rollback)*
- **(new)** `src/main/conversation-workspaces-channels.ts` *(extracted `resolveChannelMemberSubdirs`, `ensureRemoteChannelMemberDirs`, and cache invalidation from `conversation-workspaces.ts`)*
- **(new)** `test/seat-13-channel-migration-and-workspaces-test.mjs`

### Forbidden Neighbor Files (Do NOT Modify)
- `src/main/fs/path-guard.ts` (Seat 03), `src/main/uploads.ts` (Seat 10), `src/main/migration-job.ts` (Seat 12), `src/main/channels.ts` / `channel-storage.ts` / `channel-store.ts` (Seat 16).

---

## 4. Cross-Seat Interface Contracts

### Inbound Dependencies
1. **Seat 03 (`src/main/fs/path-guard.ts`)**: Consumes `assertSafeLocalDestination(rawPath, options?)` (where `options?` is optional, defaulting `appHome` / `appRoot` cleanly; frozen signature in `INTERFACE_CONTRACTS.md §3`) in `conversation-attachments.ts`, plus `isInside`.
2. **Seat 05 (`src/main/store.ts`)**: Consumes `readStoreReadOnly()` in `conversation-policy.ts`.
3. **Seat 11 (`Modules/Tunnel/workspace_files.py`)**: Consumes `channel-tree-inventory`, `copy-read` (with `modifiedAt`), `copy-write`, `copy-replace`, `copy-remove`, `channel-asset-import`, `channel-verify-manifest`.
4. **Seat 12 (`src/main/migration-job.ts`)**: Consumes `createMigrationJobRunner` (passing `pruneDisk` persistence hook), `isHostPathOverlap`, `sameRemoteHostIdentity`, `migrationLocation`.
5. **Seat 16 (`src/main/channel-storage.ts`, `channel-store.ts`)**: Consumes `channelRemoteOp`, `withChannelWriteGuard`, `acquireChannelWriteFence`, `startMigrationDeltaTracking`, `drainMigrationDeltas`, `stopMigrationDeltaTracking`, `setChannelStorage`, `getChannelStorage`, `setAssetLocation`, `all`/`one`/`run`/`transaction`.

### Outbound Guarantees
1. **For Seat 16 (`channels.ts:1170`)**: `channel-migration.ts` exports both `getChannelMigrationStatus` and `async cancelChannelMigrationAndWait(args)` (already exported at L1076) returning the final settled `StorageMigrationProgress` after `drainTasksAndRollback` completes.
2. **For `channel-migration` cache invalidation**: `conversation-workspaces.ts` exports `invalidateRemoteMemberDirsCache(channelId?: string, hostId?: string)` and invokes it automatically at commit time in `channel-migration.ts` so migrated channel member folders are always re-provisioned on the new target.
3. **For Seat 15 / Seat 17 / Seat 19**: Preserves all existing exports of `conversation-workspaces.ts` (`conversationFileEndpoint`, `workspaceForMember`, etc.) and `conversation-attachments.ts`.

---

## 5. Detailed Upgrade & Refactoring Design

### 5.1 Fail-Closed Remote Inventory Scan (`R2-CLD-01`)
1. **`src/main/channel-migration.ts` (`scanChannelMigrationItems`:344-368 — moved to `channel-migration-staging.ts`)**:
   - Remove the `catch (err) { if (signal?.aborted) throw err }` error-swallowing pattern on both `channel-tree-inventory` calls (`includeManaged: false` at L345 and `includeManaged: true` at L362).
   - Propagate any error from `channelRemoteOp` immediately (preserving abort reason when aborted, or throwing a descriptive `MIGRATION_SCAN_FAILED` error with status `502`/`500` when remote inventory fails), guaranteeing that migration aborts **before** staging, committing, or deleting source files.

### 5.2 Atomic `promoteLocalStage` Conflict Check & Rollback (`R2-CLD-03`)
1. **`src/main/channel-migration.ts` (`promoteLocalStage`:688-718 — moved to `channel-migration-staging.ts`)**:
   - Track `wasNewTargetDir = !fs.existsSync(finalDir)` (even in `bind` mode if target was missing) and `wasExistingEmptyDir = false`.
   - Before moving any files in `mode === 'bind'`:
     - Recursively walk `stageDir` (excluding top-level `.aexus-channel`) and check every file destination in `finalDir` (also ensuring no directory-vs-file or symlink conflict exists at any level). If any file conflict or symlink obstacle exists, throw `STORAGE_CONFLICT` (`409`) **before** touching `.aexus-channel` or moving a single file!
     - If `finalDir` exists as an empty directory, record `wasExistingEmptyDir = true`.
   - During `moveEntries(stageDir, finalDir)`, record `movedFiles.push({ src, dst })` and `createdDirs.push(dst)` (in creation order).
   - In `catch (error)`:
     - Move every entry in `[...movedFiles].reverse()` back from `dst` to `src` (wrapped individually in `try/catch` so rollback is best-effort exhaustive).
     - Remove empty newly created `createdDirs` in reverse order (`rmdirSync`).
     - Restore `.aexus-channel` from `backupManaged` (or delete newly moved `.aexus-channel` if none existed before).
     - If `wasNewTargetDir` and `finalDir` is now empty, remove `finalDir`.

### 5.3 `conversation.download-local` Path Guard (`CAT2-01`)
1. **`src/main/conversation-attachments.ts` (`downloadAttachmentLocal`:185-191)**:
   - Import `assertSafeLocalDestination` from `./fs/path-guard` (Seat 03, where `options?` is optional).
   - Immediately after checking `typeof args.path !== 'string' || !path.isAbsolute(args.path)`, call `const safePath = assertSafeLocalDestination(args.path, { appHome: APP_HOME })` (or `assertSafeLocalDestination(args.path)`) and pass `safePath` to `saveDownload(...)`.
   - Ensure `APP_HOME`, `applicationRoot()`, `~/.ssh`, `~/.zshrc`, `~/.zshenv`, `~/.bash_profile`, `~/Library/LaunchAgents`, and symlinks along the destination path are rejected before reading/copying the attachment.

### 5.4 `conversation-workspaces.ts` Cache Invalidation & Provisioning (`R2-CLD-03`)
1. **`src/main/conversation-workspaces.ts:46, 253-281` (split into `conversation-workspaces-channels.ts`)**:
   - Include `info.storage.directory` and storage `updatedAt` (or a monotonic generation counter incremented by `invalidateRemoteMemberDirsCache`) in the cache key for `provisionedRemoteMemberDirs`, and add a short TTL (e.g., 5 minutes) alongside LRU cap `1024`.
   - Export `invalidateRemoteMemberDirsCache(channelId?: string, hostId?: string)` and call it from `channel-migration.ts` upon commit/rollback so migrated channels never skip remote member folder creation.
   - Do not silently swallow errors in `ensureRemoteChannelMemberDirs`: log structured warning on best-effort `layout()` prewarm and evict the failed key, while awaiting `ensureRemoteChannelMemberDirs(...)` in async file/upload entry points (`conversationFileEndpoint` / `conversationFiles` / `conversationUploads`) before writing to a member folder.

### 5.5 SQLite `pruneDisk` & Monolith Cleanup
1. **`src/main/channel-migration.ts:103-119`**:
   - Implement `pruneDisk(retainIds)` inside `channelMigrationRunner`'s `persistence` adapter to delete terminal (`completed`/`failed`/`cancelled`) rows from `channel_migrations` beyond `MAX_RETAINED_JOBS = 100` (while never deleting `running` or `cleanup_pending = 1` rows).
2. **`src/main/conversation-policy.ts:63, 68, 99`**: Migrate `readStore()` -> `readStoreReadOnly()`.
3. **Decomposition**: Split `channel-migration.ts` (1,126 LOC -> <= 650 LOC + `channel-migration-staging.ts` <= 500 LOC) and `conversation-workspaces.ts` (830 LOC -> <= 580 LOC + `conversation-workspaces-channels.ts` <= 280 LOC).

---

## 6. Verification Plan

1. **Typecheck & Architecture Boundaries**:
   ```sh
   npm run typecheck
   node test/architecture-boundaries-test.mjs
   ```
2. **Existing Migration Regression Suite (Read-Only)**:
   ```sh
   node test/seat-08-migration-and-workspaces-test.mjs
   ```
3. **New Seat 13 Regression Suite (`test/seat-13-channel-migration-and-workspaces-test.mjs`)**:
   - **Remote scan failure abort (`R2-CLD-01`)**: Mock remote `channel-tree-inventory` throwing an SSH/timeout error; assert `migrateChannelStorage` transitions to `'failed'`, preserves all source files untouched, and never executes `cleanupOldSourceAfterCommit`.
   - **Recursive `bind` conflict & rollback (`R2-CLD-03`)**: Test nested subdirectory file conflict aborts before moving `.aexus-channel` or any file; test simulated `renameSync` error mid-`moveEntries` rolls back previously moved files and restores `.aexus-channel` backup.
   - **`conversation.download-local` path guard (`CAT2-01`)**: Assert `Secretary` calls to `downloadAttachmentLocal` targeting `APP_HOME/control.token`, `~/.zshrc`, `~/Library/LaunchAgents/evil.plist`, `~/.ssh/authorized_keys`, or symlinked paths are rejected by `assertSafeLocalDestination`, while valid Downloads/temp destinations succeed.
   - **`provisionedRemoteMemberDirs` invalidation & `pruneDisk`**: Verify `invalidateRemoteMemberDirsCache` forces re-provisioning after channel migration, and creating >100 completed `channel_migrations` rows prunes oldest terminal rows while preserving `cleanup_pending = 1`.
