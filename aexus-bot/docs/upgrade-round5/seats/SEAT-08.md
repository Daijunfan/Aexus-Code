# Seat 08 — Migration State, Remote Stage Cleanup & Rollback Hardening (`R5-MIG-01`..`03`)

- **Findings Owned**: `R5-MIG-01` (**HIGH**), `R5-MIG-02` (**MEDIUM**), `R5-MIG-03` (**MEDIUM** TS side)
- **Execution Mode**: Immediate 1-shot parallel execution.
- **Disjoint File Ownership**:
  - `src/main/card-migrate.ts`
  - `src/main/channel-migration.ts`
  - `src/main/directory-migration.ts`
  - `test/seat-r5-08-migration-cleanup-test.mjs` *(new)*
- **Read-Only Reference**: `docs/upgrade-round5/INTERFACE_CONTRACTS.md §1, §4`, `src/main/codex-native-connection.ts:43-46`, `src/main/clone-context.ts:145, 162`

---

## 1. Root Cause & Verified Locations
1. `src/main/card-migrate.ts:408-433` (`R5-MIG-01`):
   - When migrating an isolated local employee to cloud (or another workspace/host), `:429-430` deletes `pluginId`, `threadId`, `claudeSessionId`, `clineSessionId`, `piSessionId`, `nativeOwnership`, and `instructionContext`, but omits `nativeConfigRoot` (and `clonedFrom`). Stale local Mac `nativeConfigRoot` breaks `acquireCodexStartup` and suppresses `readNativeHistoryFallback` on future clones.
2. `src/main/channel-migration.ts:642-644` (`R5-MIG-02`):
   - `recoverInterruptedChannelMigrations` deletes `.aexus-channel-migrate-${id}` only when `progress.to.kind === 'local'`, leaving multi-GB orphaned `.aexus-channel-migrate-${id}` directories on remote Cloud Hosts after a Core crash.
3. `src/main/directory-migration.ts:45-47` (`R5-MIG-03`):
   - `applyDirectoryNames` rollback loop lacks per-item `try/catch`, so one error aborts rolling back the remaining renamed directories.

---

## 2. Exact Required Changes
1. **`src/main/card-migrate.ts` (`:429-431`)**:
   - Delete `next.nativeConfigRoot` alongside `threadId` / `claudeSessionId` on migration commit, and clear `next.clonedFrom` when workspace/host changes.
2. **`src/main/channel-migration.ts` (`:626-650`)**:
   - When `recoverInterruptedChannelMigrations` encounters an interrupted migration with `progress.to.kind === 'remote'` (`hostId` + `directory`), record/schedule best-effort asynchronous cleanup of the orphaned remote `.aexus-channel-migrate-${id}` staging directory (or enqueue for cleanup on next host connection / best-effort async pass without blocking synchronous Core startup on offline hosts).
3. **`src/main/directory-migration.ts` (`:45-47`)**:
   - Wrap each rollback `renameSync` / unlink step inside `try { ... } catch {}` so a single failure never aborts restoring remaining directories, and safely merge/preserve existing `.aexus-bot/directory-renames.json` aliases atomically.

---

## 3. Verification
1. Create `test/seat-r5-08-migration-cleanup-test.mjs` verifying in isolated `AEXUS_BOT_HOME`:
   - Migrating an isolated employee clears `nativeConfigRoot` (and `clonedFrom` on workspace/host change).
   - `recoverInterruptedChannelMigrations` triggers/queues remote `.aexus-channel-migrate-${id}` cleanup cleanly without hanging startup if the host is offline.
   - `applyDirectoryNames` rollback continues restoring remaining entries even if one rollback step fails.
2. Run:
   ```sh
   npm run typecheck
   node test/architecture-boundaries-test.mjs
   node test/seat-12-migration-and-cloning-test.mjs
   node test/seat-13-channel-migration-and-workspaces-test.mjs
   node test/seat-r5-08-migration-cleanup-test.mjs
   ```
