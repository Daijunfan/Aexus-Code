# Seat 02 — `card.create` Isolation Inheritance & Cloud `hostRights` Authz (`R5-SEC-03`, `R5-SEC-04`)

- **Findings Owned**: `R5-SEC-03` (**HIGH**), `R5-SEC-04` (**HIGH**)
- **Execution Mode**: Immediate 1-shot parallel execution.
- **Disjoint File Ownership**:
  - `src/main/domains/employees-sessions.ts`
  - `test/seat-r5-02-card-create-authz-test.mjs` *(new)*
- **Read-Only Reference**: `docs/upgrade-round5/INTERFACE_CONTRACTS.md §1, §2`, `src/main/employees-clone-plan.ts:461-509`, `src/main/host-access.ts:158-186`, `src/main/authorization.ts`

---

## 1. Root Cause & Verified Locations
1. `src/main/domains/employees-sessions.ts:645, 649-651, 677-679` (`card.create`):
   - `effectiveAccessMode = isGlobal(principal) ? a.accessMode ?? 'trusted' : callerEmployee()!.accessMode ?? 'trusted'` (`:645`): because `isGlobal(principal)` is `true` for a **Governor**, an `isolated` Governor can create a `trusted` subordinate employee (`accessMode: 'trusted'` or omitted -> `'trusted'`), escaping macOS `sandbox-exec` isolation.
   - `if (!isGlobal(principal) && workspaceMode === 'local' && a.cwd) assertManagerLocalWorkspaceContained(...)` (`:649-651`, `:677-679`): exempts Governor from `centralizedWorkspacesRoot` containment, unlike `card.clone` (`employees-clone-plan.ts:481-509`), which checks `!isAppAdministrator(principal)`.
2. `src/main/domains/employees-sessions.ts:639-724` (`card.create`):
   - Never checks `hostRights(hostId, principal).write` when `hostId` is provided, unlike `card.clone` (`employees-clone-plan.ts:465`), allowing a Manager or Governor with zero Cloud Host permissions to probe SSH (`checkCloudNative` / `resolveEmployeeWorkspace`) and create a controllable cloud employee.

---

## 2. Exact Required Changes
1. **`src/main/domains/employees-sessions.ts` (`card.create`)**:
   - Compute `callerMode` from `callerEmployee()?.accessMode ?? 'trusted'` when `!isAppAdministrator(principal)`.
   - Replace `isGlobal(principal)` with `isAppAdministrator(principal)` for:
     - `effectiveAccessMode`: if `!isAppAdministrator(principal)` and `callerMode === 'isolated'`, reject explicit `a.accessMode === 'trusted'` with `Forbidden` (matching `employees-clone-plan.ts:481-489`) and default `effectiveAccessMode` to `'isolated'`.
     - `assertManagerLocalWorkspaceContained` checks at `:649-651` and `:677-679` (only `isAppAdministrator(principal)` bypasses `centralizedWorkspacesRoot` containment).
     - Keep `managementRole: isGlobal(principal) ? a.managementRole ?? 'employee' : 'employee'` (`:701`) unchanged so Governors retain permitted organizational creation while remaining bound by `isolated` mode & workspace containment.
   - When `hostId` is specified:
     - Enforce `if (!isAppAdministrator(principal) && !hostRights(hostId, principal).write)` BEFORE `checkCloudNative` / `resolveEmployeeWorkspace` (zero SSH connections if unauthorized).
     - Re-verify `hostRights(hostId, principal).write` inside the creation lock (`:676` area) before `patchSession`.

---

## 3. Verification
1. Create `test/seat-r5-02-card-create-authz-test.mjs` proving in isolated `AEXUS_BOT_HOME`:
   - An `isolated` Governor calling `card.create` with `accessMode: 'trusted'` is rejected (`Forbidden`); omitting `accessMode` produces an `'isolated'` employee; supplying an arbitrary local `cwd` outside `centralizedWorkspacesRoot` is rejected.
   - A Manager or Governor lacking `hostRights(hostId, principal).write` calling `card.create` with `hostId` (cloud worker or `cloud-native-worker`) is rejected BEFORE any SSH connection is attempted.
   - Secretary (`isAppAdministrator`) and authorized Cloud Host writers still succeed cleanly.
2. Run:
   ```sh
   npm run typecheck
   node test/architecture-boundaries-test.mjs
   node test/seat-01-r2-authz-governance-test.mjs
   node test/seat-r4-01-governor-authz-test.mjs
   node test/seat-r5-02-card-create-authz-test.mjs
   ```
