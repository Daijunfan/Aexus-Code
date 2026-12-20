# SEAT-12: Storage/Card/Chat Migration & Employee Cloning

---

## 1. Seat Identity & Wave
- **Seat**: `12`
- **Title**: Storage/Card/Chat Migration & Employee Cloning
- **Execution Wave**: **Wave 2** (Depends on Wave 1 `Seat 03` `src/main/fs/path-guard.ts`, `Seat 05` `readStoreReadOnly()`, and `Seat 11` `migration_stream.do_promote` `promotedEntries` & `copy-read` `modifiedAt`).
- **Scope Boundary**: Strictly `Aexus-Bot` (`0.58.1` on `main`). Zero `Aexus-Code` or `Work`/`Build` cross-product features.

---

## 2. Assigned Audit Findings

| Finding ID | Title | Exact Files, Symbols & Lines | Root Cause |
|---|---|---|---|
| `R2-CLD-02` (Critical) | Zombie `ssh` processes & Windows console flash in `storage-migration.ts` | `src/main/storage-migration.ts`:321 (`runMigrationStreamJson`), 674-675 (`copyViaSshTarStream`) | `spawn(python(), ...)` omits `detached: process.platform !== 'win32'` and `windowsHide: true`. On POSIX, `terminateTree(child, true)` (`platform.ts:14`) calls `process.kill(-child.pid, 'SIGKILL')`, which fails `ESRCH` when `child` is not a process-group leader and falls back to killing only Python, orphaning child `ssh` processes. On Windows, omitting `windowsHide: true` flashes visible consoles. |
| `R2-CLD-03` (High) | Destructive pre-commit empty-dir deletion without rollback in `bind` mode | `src/main/storage-migration.ts`:466-470 (`promoteLocalStageIntoTarget`), 945-949 (`copyViaTunnelChunks`) | Both local and remote `bind` paths delete an existing empty target directory (`fs.rmdirSync(targetDirectory)` / `remove-empty-directory`) *before* `renameSync` / `copy-commit`, and only set `state.wasExistingEmptyDir = true` / `remotePromoted = true` *after* commit. If `renameSync` or `copy-commit` fails (`EXDEV`, ACL, SSH drop), `rollback()` does not recreate the deleted target directory. |
| `R2-CLD-03` (High) | Remote `preserveTrash` data gaps & over-broad rollback | `src/main/storage-migration.ts`:603-616 (`removeRemotePromotedEntries`), 850, 973-988 (`copyViaTunnelChunks`) | L850 skips trashed directories; L978 silently drops trashed files whose `origRel` matches an active file in the workspace; L980 creates `origRel` parent dirs in the active workspace leaving phantom folders; L606 calls `remote-cleanup` on the entire `.aexus-bot` dir (wiping pre-existing `.aexus-bot` data in a bound non-empty destination), and L609-613 restores & deletes *all* trash items rather than only newly replayed ones. |
| `R2-CLD-03` (Medium) | `assertConfinedLocalPath` macOS `/var` vs `/private/var` false-rejection | `src/main/migration-job.ts`:120-134 | Computes `path.relative(canonicalRoot, resolvedCandidate)` against uncanonicalized `resolvedCandidate`; when `root` is `/private/var/...` and `candidateInput` is `/var/.../child`, `path.relative` yields `..` and throws `errorMessage`. |
| `R2-CLD-03` (Low) | `cleanupMigrationSource` `{ path: '.', allowRoot: false }` & `findIdempotent` key mismatch | `src/main/storage-migration.ts`:1087; `src/main/migration-job.ts`:252 vs 288 | When `endpoint.parentRemote` is undefined, L1087 passes `{ path: '.', allowRoot: false }` to `remove-directory`, which `workspace_files.py:948` always rejects. In `migration-job.ts`, `findIdempotent` keys `idempotencyByCallerKey` by `entityKinds.join(',')` while `registerJob` keys by single `entityKind`, causing O(1) map misses when `entityKinds.length > 1` (`chat-migrate.ts:192`). |
| `R2-PRF-01` (Medium) | Unnecessary mutable `readStore()` clones in migration/cloning files | `src/main/card-migrate.ts`:79,252,381,458,499; `src/main/chat-migrate.ts`:76,298; `src/main/clone-remote.ts`:109; `src/main/employees.ts`:213,563,873,947,986 | Read-only lookups invoke `readStore()` (`cloneCachedStore`) instead of `readStoreReadOnly()`. |
| `R2-CLN-12` (Medium) | Monolithic files (`storage-migration.ts` 1,094 LOC, `employees.ts` 1,016 LOC, `clone-ir.ts` 990 LOC) | `src/main/{storage-migration,employees,clone-ir}.ts` | Exceed 800 LOC maintainability threshold; `clone-ir.ts` mixes redaction, path rewriting, action mapping, and continuity rendering. |

---

## 3. Disjoint File Ownership

### Writable Files (Exclusive to Seat 12)
- `src/main/card-migrate.ts`
- `src/main/chat-migrate.ts`
- `src/main/clone-context.ts`
- `src/main/clone-ir.ts`
- `src/main/clone-remote.ts`
- `src/main/clone-seeders.ts`
- `src/main/directory-aliases.ts`
- `src/main/directory-migration.ts`
- `src/main/employees.ts`
- `src/main/home-migration.ts`
- `src/main/migration-job.ts`
- `src/main/storage-migration.ts`
- `src/shared/directory-names.ts`
- `src/shared/storage-folder.ts`
- `src/shared/storage-migration.ts`
- **(new)** `src/main/clone-ir-format.ts` *(extracted secret redaction, path rewriting, and continuity markdown formatting from `clone-ir.ts`)*
- **(new)** `src/main/storage-migration-local.ts` *(extracted local stage/promote/rollback/trash helpers from `storage-migration.ts`)*
- **(new)** `src/main/storage-migration-stream.ts` *(extracted `migration_stream.py` spawn/tar/cleanup helpers from `storage-migration.ts`)*
- **(new)** `src/main/employees-clone-plan.ts` *(extracted clone plan/preview validation from `employees.ts`)*
- **(new)** `test/seat-12-migration-and-cloning-test.mjs`

### Forbidden Neighbor Files (Do NOT Modify)
- `Modules/Tunnel/*.py` (Seat 11), `src/main/fs/path-guard.ts` (Seat 03), `src/main/channel-migration.ts` (Seat 13), `src/main/domains/employees-sessions.ts` (Seat 17), `src/main/store.ts` (Seat 05).

---

## 4. Cross-Seat Interface Contracts

### Inbound Dependencies
1. **Seat 03 (`src/main/fs/path-guard.ts`)**: Consumes `isInside`, `canonicalizePath` (for `assertConfinedLocalPath` macOS `/var` <-> `/private/var` normalization).
2. **Seat 05 (`src/main/store.ts`)**: Consumes `readStoreReadOnly()` for read-only store queries.
3. **Seat 10 (`src/main/tunnel.ts`, `cloud-hosts.ts`, `employee-workspace-removal.ts`)**: Calls `remoteFiles`, `closeRemote`, `python()`, `tunnelDirectory()`, `childEnv()`.
4. **Seat 11 (`Modules/Tunnel/migration_stream.py`, `workspace_files.py`)**: Expects `promotedEntries: string[]` from `migration_stream.py remote-promote`, `modifiedAt` from `copy-read`, and `allowRoot: true` support on `remove-directory`.

### Outbound Guarantees
1. **Exported Contracts for Seat 13 (`channel-migration.ts`) & Seat 17 (`domains/employees-sessions.ts`)**:
   - `src/main/migration-job.ts` preserves all exported types/functions (`createMigrationJobRunner`, `assertConfinedLocalPath`, `migrationLocation`, `isSameHostPath`, `isHostAncestorOrEqual`, `isHostPathOverlap`, `sameRemoteHostIdentity`, `hostPathApi`, `buildStorageLocationSummary`, `writeMigrationBackup`, `hashMigrationFingerprint`, `MAX_RETAINED_JOBS`, `PROGRESS_THROTTLE_MS`).
   - `src/main/employees.ts` preserves `cloneEmployee`, `previewEmployeeClone`, `isHostReferencedByChannelStorage`? *(Note: `isHostReferencedByChannelStorage` lives in `channel-storage-transport.ts`; `employees.ts` exports `cloneEmployee`, `previewEmployeeClone`, etc.)*.
   - `src/main/storage-migration.ts` preserves `transferMigrationDirectory`, `cleanupMigrationSource`, `collectDynamicProtectedPaths`, `StagedMigrationTransfer`, `MigrationEndpoint`, `MigrationProgressCallback`.

---

## 5. Detailed Upgrade & Refactoring Design

### 5.1 Process Tree & Windows Hide Fix (`R2-CLD-02`)
1. **`src/main/storage-migration.ts` (`runMigrationStreamJson`:321, `copyViaSshTarStream`:674-675 — moved to `storage-migration-stream.ts`)**:
   - Pass `{ env: childEnv(), stdio: ..., detached: process.platform !== 'win32', windowsHide: true }` on **every** `spawn(python(), ...)` call.
   - Ensure `terminateTree(child, true)` kills the entire process group (`-child.pid`) on POSIX so child `ssh` tunnels are never orphaned on abort or timeout.

### 5.2 Empty-Directory `bind` Rollback & Remote `preserveTrash` (`R2-CLD-03`)
1. **Local Empty-Dir `bind` Rollback (`promoteLocalStageIntoTarget`:466-470 & `rollbackLocalPromotedStage`:488-496)**:
   - Record `state.wasExistingEmptyDir = true` **before** `fs.rmdirSync(targetDirectory)` (not after `fs.renameSync`), and track `let removedEmptyTarget = false`.
   - If `fs.renameSync(stageDir, targetDirectory)` throws, `rollbackLocalPromotedStage` sees `state.wasExistingEmptyDir && !fs.existsSync(targetDirectory)` and recreates `fs.mkdirSync(targetDirectory, { recursive: true })` before cleaning `stageDir`.
2. **Remote Empty-Dir `bind` Rollback (`copyViaTunnelChunks`:945-949)**:
   - Set `remoteWasEmptyExisting = true` and `let remoteEmptyRemoved = false` before calling `remove-empty-directory`; set `remoteEmptyRemoved = true` immediately upon its resolution, and if `copy-commit` fails before `remotePromoted = true`, `rollback()` recreates the empty target via `callTargetParent('directory', { path: target.folderName, create: true })`.
3. **Remote `preserveTrash` Data Integrity & Scoped Rollback (`copyViaTunnelChunks`:603-616, 850, 973-988)**:
   - **Trashed Directories (`L850`)**: Do not skip `parsed.directory` entries. Either pack/copy trashed directories under `.aexus-bot/trash` directly (preserving original `manifest.json` + blob) or stage directory trash payloads via `copy-write`/`copy-commit` into a temporary staging slot inside `.aexus-bot/trash` and write the manifest atomically (`write` JSON + `copy-commit` blob).
   - **Active Collision & Phantom Dirs (`L978-980`)**: Stop replaying via `origRel` in the active workspace! Instead, stage/transfer trashed blobs and manifests directly into `.aexus-bot/trash/<newUuid>` and `.aexus-bot/trash/<newUuid>.json` (preserving `path: tr.origRel`, `by`, `deletedAt`, `bytes`, `directory`, `version`), recording `replayedTrashIds.push(newUuid)`! This eliminates both active-file collisions (`L978`) and phantom parent directories (`L980`).
   - **Scoped Rollback (`L603-616`)**: Never wipe pre-existing `.aexus-bot` in a bound non-empty destination! On rollback of a merged `bind`, remove only `remotePromotedEntries` (excluding `.aexus-bot` unless newly created) and remove only the exact `replayedTrashIds` (`.aexus-bot/trash/<id>` and `.aexus-bot/trash/<id>.json`), leaving pre-existing bound trash intact.
4. **Root Removal Fallback (`storage-migration.ts:1087`)**:
   - When `endpoint.parentRemote` is undefined, call `remoteFiles(..., 'remove-directory', { path: '.', allowRoot: true, protectedPaths })` (protected by Seat 11 `CAT3-07`).

### 5.3 `migration-job.ts` Fixes (`assertConfinedLocalPath` & `findIdempotent`)
1. **`assertConfinedLocalPath` (`migration-job.ts:120-134`)**:
   - Import `canonicalizePath` from `./fs/path-guard` (Seat 03).
   - Compute `const canonicalCandidate = canonicalizePath(resolvedCandidate)` and `const rel = path.relative(canonicalRoot, canonicalCandidate)`.
   - Verify `rel && rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel)` and run `walkNoEscapingSymlinks(canonicalRoot, rel.split(path.sep).filter(Boolean), errorMessage)` using `canonicalCandidate`.
2. **`findIdempotent` (`migration-job.ts:252-274`)**:
   - Look up `idempotencyByCallerKey.get(`${params.owner}\0${kind}\0${params.clientRequestId}`)` for each `kind` in `params.entityKinds`, matching `registerJob`'s single-kind key format (`L288`), restoring O(1) lookup for multi-kind runners (`chat-migrate.ts`).

### 5.4 `readStoreReadOnly()` Migration & Monolith Decomposition (`R2-PRF-01`, `R2-CLN-12`)
1. Replace read-only `readStore()` calls with `readStoreReadOnly()` in `card-migrate.ts`, `chat-migrate.ts`, `clone-remote.ts`, and `employees.ts`.
2. Decompose:
   - `clone-ir.ts` (990 LOC) -> `clone-ir.ts` (~520 LOC) + `clone-ir-format.ts` (~470 LOC)
   - `storage-migration.ts` (1,094 LOC) -> `storage-migration.ts` (~420 LOC) + `storage-migration-local.ts` (~340 LOC) + `storage-migration-stream.ts` (~380 LOC)
   - `employees.ts` (1,016 LOC) -> `employees.ts` (~620 LOC) + `employees-clone-plan.ts` (~410 LOC)
   - Keep zero runtime import cycles (`test/architecture-boundaries-test.mjs`).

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
3. **New Seat 12 Regression Suite (`test/seat-12-migration-and-cloning-test.mjs`)**:
   - Uses isolated temp `AEXUS_BOT_HOME` and local/mocked remote endpoints (zero paid model calls, zero visible windows).
   - Verifies `assertConfinedLocalPath` accepts `/var/...` symlink alias against `/private/var/...` canonical root while rejecting escaping symlinks.
   - Verifies `findIdempotent` hits O(1) `idempotencyByCallerKey` for multi-kind `['bot-channel', 'group']` runners.
   - Verifies empty-dir `bind` rollback recreates the pre-existing empty target directory if `renameSync` / `copy-commit` fails.
   - Verifies `preserveTrash` preserves trashed files even when an active file shares `origRel`, preserves trashed directories, creates zero phantom active parent dirs, and rollback never deletes pre-existing `.aexus-bot/trash` entries.
   - Verifies `runMigrationStreamJson` / `copyViaSshTarStream` spawn with `detached: process.platform !== 'win32'` and `windowsHide: true` and terminate child process groups cleanly on `AbortSignal`.
   - Verifies `clone-ir.ts` exports & secret redaction parity after splitting `clone-ir-format.ts`.
