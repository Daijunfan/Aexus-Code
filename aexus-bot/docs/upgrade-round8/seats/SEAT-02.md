# Seat 02 — Cross-Cloud Migration Drive Escape, Local Symlink Guard & Scheduler Event Projection

> **Findings**: `R8-MIG-01`, `R8-MIG-02`, `R8-SEC-01`
> **Contracts**: `docs/upgrade-round8/INTERFACE_CONTRACTS.md` §1, §3

---

## 1. Strictly Owned Writable Files (`0` Overlaps)

- `Modules/Tunnel/migration_stream.py` *(modify)*
- `src/main/storage-migration-local.ts` *(modify)*
- `src/main/scheduler/service.ts` *(modify)*
- `Modules/Tunnel/tests/test_migration_drive_escape.py` *(new)*
- `test/seat-r8-02-migration-symlink-scheduler-authz-test.mjs` *(new)*

**Strictly Read-Only**: All other files, including `src/main/scheduler/validation.ts`, `src/main/authorization.ts`, `src/main/channel-migration.ts`, `src/main/directory-migration.ts`, and all existing `test/*.mjs` / `Modules/Tunnel/tests/*.py`.

---

## 2. Concrete Implementation Requirements

1. **Windows Drive-Relative & UNC Escape Guard in `do_unpack` (`Modules/Tunnel/migration_stream.py:249-264`) — `R8-MIG-01`**:
   - Import `ntpath` inside `do_unpack` (or script preamble).
   - Before constructing `dest = resolved_stage / rel`:
     - Reject any `raw_name` containing `\x00` or `\\`, or starting with `\\`, or where `ntpath.splitdrive(raw_name)[0]` is non-empty, or where `":" in parts[0]` (when `parts` is non-empty), or `os.path.isabs(raw_name)`, or `any(p in ("", ".", "..") for p in parts)`.
     - After computing `dest = resolved_stage / rel` (using `PurePosixPath` or validated `parts`), verify containment: ensure `os.path.commonpath([str(resolved_stage), str(dest.resolve())]) == str(resolved_stage)` (or check pre-symlink parent resolution `dest.parent.resolve().relative_to(resolved_stage)` + `dest.name` has no drive/sep).
   - Add unit tests in `Modules/Tunnel/tests/test_migration_drive_escape.py` verifying that tar archives containing `C:evil.txt`, `D:/abs.txt`, `\\\\server\\share\\x`, `a\\..\\..\\evil`, and normal valid nested relative entries behave correctly across POSIX and mocked Windows `ntpath`/`PureWindowsPath` semantics.

2. **Dangling Symlink Overwrite Guard in `promoteLocalStageIntoTarget` (`src/main/storage-migration-local.ts:194-285`) — `R8-MIG-02`**:
   - Add `function pathExistsNoFollow(targetPath: string): boolean` using `fs.lstatSync(targetPath)` returning `true` for any filesystem entry (including dangling symlinks) and `false` only when `lstatSync` throws `ENOENT` / `ENOTDIR` (rethrow unexpected errors like `EACCES` if appropriate, or mirror `probeLocalMigrationTarget` safely).
   - Update line `200-201`: replace `fs.existsSync(targetDirectory)` with `pathExistsNoFollow(targetDirectory)`, so:
     - In `mode === 'create'`, a dangling symlink at `targetDirectory` throws `'Target folder already exists'` rather than being overwritten by `fs.renameSync`.
     - In `mode === 'bind'`, a dangling symlink at `targetDirectory` enters the `else` branch and triggers `stat.isSymbolicLink()` -> `'Target path must be a physical folder'`.
   - Update line `234`: replace `fs.existsSync(path.join(targetDirectory, name))` with `pathExistsNoFollow(path.join(targetDirectory, name))`, so a dangling symlink inside `targetDirectory` throws `'Target folder already contains conflicting entry: ...'` instead of being overwritten by `fs.renameSync` at line `277`.

3. **Scheduler `pendingEvents` Authorization Projection (`src/main/scheduler/service.ts:620,626,640,642`) — `R8-SEC-01`**:
   - In `scheduleRequest`:
     - Line `620` (`create` idempotent replay): `return projectJobForCaller(previous, context.principal)`
     - Line `626` (`create` new job): `return projectJobForCaller(item, context.principal)`
     - Line `640` (`update`): `return projectJobForCaller(item, context.principal)`
     - Line `642` (`pause`): `return projectJobForCaller(item, context.principal)`
   - Ensure `list` (`:607`), `get` (`:608`), `create`, `update`, `pause`, and `resume` (`:653`) ALL apply `projectJobForCaller(..., context.principal)` consistently so restricted channel `pendingEvents[].data` never leaks to Managers/Governors without source read access.

4. **New Node Regression Suite (`test/seat-r8-02-migration-symlink-scheduler-authz-test.mjs`)**:
   - In isolated temp `AEXUS_BOT_HOME`:
     1. Test `promoteLocalStageIntoTarget` in `mode: 'create'` and `mode: 'bind'` when `targetDirectory` is a dangling symlink AND when `targetDirectory/<entry>` is a dangling symlink (must reject and leave both symlink and staging intact).
     2. Test `scheduleRequest` (`create` idempotent replay with `clientRequestId`, `update`, `pause`) called by a non-operator Manager/Governor lacking source read access on a job holding `pendingEvents` from a restricted channel source: verify `pendingEvents[].data`, `authorName`, `sourceId`, `platform` are stripped identically to `schedule.get` / `schedule.list`.

---

## 3. Seat Acceptance Gate

```sh
npm run typecheck
python3 -m unittest discover -s Modules/Tunnel/tests -v
AEXUS_BOT_HIDDEN=1 node test/seat-r8-02-migration-symlink-scheduler-authz-test.mjs
AEXUS_BOT_HIDDEN=1 node test/seat-r6-09-migration-recovery-cleanup-test.mjs
```
