# Seat 09 — Channel Migration Stage Cleanup / Recovery & Card/Naming Cleanup

- **Findings**: `R6-MIG-01` (**MEDIUM**)
- **Exact Writable Files**:
  - `src/main/channel-migration.ts`
  - `src/main/card-migrate.ts`
  - `src/main/asset-naming.ts`
  - `test/seat-r6-09-migration-recovery-cleanup-test.mjs` *(new)*
- **Read-Only**: All other source/test/config files (including `src/main/tunnel-files.ts`, `src/main/directory-migration.ts`, `src/shared/types.ts`, `test/seat-r5-08-*.mjs`).

---

## 1. Root Cause & Required Changes

### 1.1 Fix `flushPendingRemoteStageCleanups` & `recoverInterruptedChannelMigrations` (`src/main/channel-migration.ts`)
1. In `src/main/channel-migration.ts:591, 595` (`flushPendingRemoteStageCleanups`):
   - `RemoteFiles.on('close')` rewrites `Target working directory does not exist: ...` via `remoteError()` into `"云端工作目录不存在：..."`.
   - Match BOTH `/Target working directory does not exist:|云端工作目录不存在：/` (just like `employee-workspace-removal.ts:147`) at both `:591` and `:595` so missing remote directories clear `cleanup_pending = 0` cleanly.
2. In `src/main/channel-migration.ts:480-483, 613-641` (`recoverInterruptedChannelMigrations`):
   - After `setChannelStorage` commits (`:463`), `migrateChannelStorage` sets `progress.stage = 'cleaning'` (`:480-483`) while `cleanupOldSourceAfterCommit` removes the old source.
   - If Core restarts during `stage === 'cleaning'`, `recoverInterruptedChannelMigrations` currently marks `status: 'interrupted'`, `rolledBack: true` ("original storage remains intact"), and for remote targets replaces `cleanup_plan` with a `remote-stage` plan for the ALREADY-PROMOTED new directory!
   - Fix: When `progress.stage === 'cleaning'`, treat the migration as already committed (`state = 'completed'`, `progress.stage = 'completed'`, `progress.status = 'completed'`, `rolledBack: false`), preserve any existing source `cleanup_plan` (and attempt/complete `cleanupOldSourceAfterCommit` safely or clear `cleanup_pending` cleanly without ever generating a `remote-stage` cleanup plan targeting the promoted new storage!).

### 1.2 Clean `clineConfigRoot` / `piConfigRoot` & Isolate Remote Rollback (`src/main/card-migrate.ts`, `src/main/asset-naming.ts`)
1. In `src/main/card-migrate.ts:429-430`: Clear `clineConfigRoot` and `piConfigRoot` alongside `nativeConfigRoot` when migrating an employee card (preserving `nativeSessionRefs` archive history!).
2. In `src/main/asset-naming.ts:87`: Wrap each `await remote(item.mount, 'directory-rollback', { plan: item.plan })` inside `try/catch` (collecting errors without aborting remaining mounts or local rollback steps).

---

## 2. Verification

Create `test/seat-r6-09-migration-recovery-cleanup-test.mjs` in isolated temp `AEXUS_BOT_HOME`:
1. Seed a `channel_migrations` row with `cleanup_pending = 1` and verify `flushPendingRemoteStageCleanups` clears `cleanup_pending = 0` when the remote error is `"云端工作目录不存在：/missing"`.
2. Seed a `channel_migrations` row with `state = 'running'` and `progress.stage = 'cleaning'` (plus remote `to` and source `cleanup_plan`), run `recoverInterruptedChannelMigrations()`, and assert `state` becomes `'completed'`, `rolledBack` is `false`, and `cleanup_plan` is NOT overwritten with `remote-stage` for the new target.
3. Verify `card-migrate.ts` clears `clineConfigRoot`/`piConfigRoot` and `asset-naming.ts` continues rolling back subsequent mounts/local dirs if one remote `directory-rollback` fails.

Run:
```sh
npm run typecheck
node test/seat-12-migration-and-cloning-test.mjs
node test/seat-13-channel-migration-and-workspaces-test.mjs
node test/seat-r5-08-migration-cleanup-test.mjs
node test/seat-r6-09-migration-recovery-cleanup-test.mjs
```
