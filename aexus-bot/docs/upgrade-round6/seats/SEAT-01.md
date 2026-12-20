# Seat 01 — Reserved Container Subdirectory Containment & `pluginWorkspace` Pre-Auth Guard

- **Findings**: `R6-SEC-01` (**HIGH**), `R6-SEC-03` (**LOW**)
- **Exact Writable Files**:
  - `src/main/workspaces.ts`
  - `src/main/domains/employees-sessions.ts`
  - `src/main/domains/shared-helpers.ts`
  - `test/seat-r6-01-container-plugin-authz-test.mjs` *(new)*
- **Read-Only**: All other source/test/config files (including `src/shared/directory-names.ts`, `src/main/authorization.ts`, `src/main/card-migrate.ts`, `src/main/employees-clone-plan.ts`, `test/seat-r5-01-*.mjs`, `test/seat-r5-02-*.mjs`).

---

## 1. Root Cause & Required Changes

### 1.1 `R6-SEC-01` — Block Reserved Container Subdirectory Binding (`src/main/workspaces.ts` & `src/main/domains/employees-sessions.ts`)
1. In `src/main/workspaces.ts:415, 419, 452` (`employeeWorkspace`):
   - `reservedContainers` currently maps `RESERVED_WORKSPACE_CONTAINERS` (`groups`, `bot-channels`, `channels`, `employees`, `shared`, `backups`, `tmp`), and checks only `reservedContainers.includes(prospective)` / `reservedContainers.includes(cwd)` (exact equality).
   - Change the check at both `:419` (pre-creation `prospective`) and `:452` (post-`realpathSync` `cwd`) to reject any path equal to OR `inside(dir, candidate)` for every `dir` in `reservedContainers`.
   - Also extend the local workspace collision loop (`:429-434` and `ownerByCanonicalCwd` or helper) so `employeeWorkspace` rejects any prospective/resolved local workspace that is equal to, `inside()`, or parent of (`inside(candidate, storageDir)`) any existing Group, Bot-Channel, or News-Channel local `storage.directory` (`chatGroupsReadOnly()` / `channelsReadOnly()`).
   - Preserve existing default auto-generated employee workspaces (`<workspacesRoot>/<unique-english-slug>`, which sit directly under `centralizedWorkspacesRoot`, NOT inside `RESERVED_WORKSPACE_CONTAINERS`) and existing non-colliding employee cards.
2. In `src/main/domains/employees-sessions.ts:94-96, 296-298, 649-651, 682-696` (`assertManagerLocalWorkspaceContained`, `session.new`, `card.create`):
   - Update `assertManagerLocalWorkspaceContained` (`:94-96`) so in addition to `assertConfinedLocalPath(centralizedWorkspacesRoot(store), rawCwd, ...)` it explicitly rejects paths equal to or `inside()` any `RESERVED_WORKSPACE_CONTAINERS` subdirectory (pre-probe and in-lock).
   - Also keep `card.create` in-lock collision checks (`:687-695`) aligned with `employeeWorkspace()` against Group/Bot-Channel/News-Channel storage roots.

### 1.2 `R6-SEC-03` — Eliminate Pre-Auth Symlink & Existence Oracle in `pluginWorkspace()` (`src/main/domains/shared-helpers.ts`)
1. In `src/main/domains/shared-helpers.ts:132-190` (`pluginWorkspace`):
   - Currently `resolveExplicitPluginWs(explicitWs)` (`:160`) runs `assertNoLeafOrDanglingSymlink`, `assertNotProtectedCoreOrSystemPath`, and `localDirectory` BEFORE `workspaceContext(args)` (`:185`) checks authorization for `args.workspace`.
   - Authorize `explicitWs` (check `isAppAdministrator`, active `pluginAccessEntry` matching `explicitWs`, or `workspaceContext` ownership/permission check) **before** calling `resolveExplicitPluginWs(explicitWs)` so unauthorized non-admin callers are rejected immediately with `'Forbidden'` without probing symlinks or directory existence on the Core host.

---

## 2. Verification

Create `test/seat-r6-01-container-plugin-authz-test.mjs` in isolated temp `AEXUS_BOT_HOME`:
1. Verify Manager/Governor calling `card.create` or `session.new` with `groups/<slug>`, `bot-channels/<slug>`, `channels/<slug>`, or `shared/<subpath>` is rejected before modifying disk or creating a card.
2. Verify `employeeWorkspace()` rejects paths inside reserved containers and paths overlapping/nesting existing Group/Channel `storage.directory`.
3. Verify an unauthorized employee calling `plugin.resources` / `plugin.call` with `{ id, workspace: '/nonexistent-or-symlink' }` gets an identical authorization error without revealing existence or symlink status.

Run:
```sh
npm run typecheck
node test/architecture-boundaries-test.mjs
node test/seat-r5-01-workspace-storage-containment-test.mjs
node test/seat-r5-02-card-create-authz-test.mjs
node test/seat-r6-01-container-plugin-authz-test.mjs
```
