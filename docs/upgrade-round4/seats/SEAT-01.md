# Seat 01 — Governor Authorization & `workspaceContext` Boundary Fix (`R4-SEC-01`)

- **Findings Owned**: `R4-SEC-01` (**CRITICAL**)
- **Execution Mode**: Immediate 1-shot parallel execution.
- **Disjoint File Ownership**:
  - `src/main/authorization.ts`
  - `src/main/domains/shared-helpers.ts`
  - `test/seat-r4-01-governor-authz-test.mjs` *(new)*
- **Read-Only Reference**: `docs/upgrade-round4/INTERFACE_CONTRACTS.md §2`, `src/shared/roles.ts`, `src/shared/api-registry.ts`, `src/main/workspaces.ts`

---

## 1. Root Cause & Verified Locations
1. `src/main/authorization.ts:499-502` (`authorizeAccess`):
   - `rolePolicy('governor')` (`src/shared/roles.ts:9`) sets `scope: 'global'`, `permissions: 'all'`, and `appAdministrator: undefined`.
   - `if (isGlobal(principal)) { if (targetId && targetId !== caller!.id && !canControl(principal, targetId)) throw Error('Forbidden employee target'); return }` executes **before** `switch (policy.permission)` (`lines 507-547`).
   - A Governor calling `workspace.read` / `workspace.write` / `workspace.list` / `workspace.mkdir` / `workspace.move` / `workspace.trash` / `workspace.restore` / `workspace.image` / `workspace.docs` with `{ workspace: APP_HOME }` and no `employee` bypasses `case 'workspace'` (`args.employee === caller!.id && !args.shared`), and `schedule.*` on a peer Governor bypasses `case 'schedule'` (`canSchedule`), and `'operator'` commands bypass `default: deny()`.
2. `src/main/domains/shared-helpers.ts:93-96` (`workspaceContext`):
   - Calls `localDirectory(String(args.workspace), false, true)` (`pluginWorkspace = true`), bypassing the `APP_HOME` guard in `src/main/workspaces.ts:208`.

---

## 2. Exact Required Changes
1. **`src/main/authorization.ts`**:
   - Remove the early `if (isGlobal(principal))` short-circuit at `lines 499-502`.
   - Let `switch (policy.permission)` (`lines 507-547`) evaluate for Governors too (`canControl`, `canSchedule`, `canDeleteEmployee`, `rolePolicy('governor').creates`, and `isSupervisor` already give Governors their exact cross-team organizational scope without bypassing `workspace`, `schedule`, `host.read`, or `operator`!):
     - `case 'workspace'`: Keep `if (args.employee === caller!.id && !args.shared) return; return deny()`.
     - `case 'schedule'`: Keep `if (!targetId || canSchedule(principal, targetId)) return; return deny()` (so Governor can schedule `employee`/`manager` but NOT peer `governor`).
     - `case 'host.read'`: Keep `if (canReadHostCredentials(String(args.id), principal)) return; return deny()`.
     - `default:` (`policy.permission === 'operator'`): Allow ONLY the explicit non-filesystem, non-credential organizational/layout commands belonging to Governor (`card.management-role`, `card.clone`, `session.new`, `office.layout`, `room.bounds`, `card.place`, `group.add`, `group.remove`, and `card.update` when `targetId && canControl(principal, targetId)`), and `return deny()` for every other `'operator'` command (`transfer.start`, `terminal.*`, `approval.respond`, `config.permission`, `config.remote-admin`, `session.export`, `direct.clear`, `notion.fetch`, `worker.terminal`, `worker.upload-begin`, etc.).
2. **`src/main/domains/shared-helpers.ts:93-96` (`workspaceContext`)**:
   - Guard `if (args.workspace)`: require `isAppAdministrator()` OR an authorized plugin content grant (`args.id && pluginAccessEntry(String(args.id), String(args.workspace)).revision > 0`), throwing `Error('Forbidden: --workspace requires user or Secretary')` otherwise, and pass `Boolean(args.id)` (not unconditional `true`) as `pluginWorkspace` into `localDirectory(...)`.

---

## 3. Verification
1. Write `test/seat-r4-01-governor-authz-test.mjs` proving in an isolated `AEXUS_BOT_HOME`:
   - Governor **cannot** read `APP_HOME/control.token`, `cloud-hosts/credential.key`, `~/.ssh/*`, shared workspace (`--shared`), or another employee's workspace (`--employee <other>`) via `workspace.*` or `assets.*`, while Governor **can** still read/write its own workspace (`--employee <governor>`).
   - Governor **cannot** schedule a peer Governor (`schedule.create`), **cannot** invoke `'operator'` commands (`transfer.start`, `terminal.open`, `approval.respond`, `config.permission`, `session.export`, `host.credentials`), while **preserving** all Governor rights tested in `test/governor-test.mjs`.
   - Direct unit check on `workspaceContext({ workspace: APP_HOME })` under Governor caller throws `Forbidden` and does not bypass `APP_HOME`.
2. Run:
   ```sh
   npm run typecheck
   node test/architecture-boundaries-test.mjs
   node test/governor-test.mjs
   node test/seat-01-r2-authz-governance-test.mjs
   node test/seat-r4-01-governor-authz-test.mjs
   ```
