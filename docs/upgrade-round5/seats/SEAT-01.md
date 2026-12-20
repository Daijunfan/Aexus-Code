# Seat 01 — Workspace, Group, Channel & Plugin Storage Containment (`R5-SEC-01`, `R5-SEC-02`, `R5-SEC-05`)

- **Findings Owned**: `R5-SEC-01` (**CRITICAL**), `R5-SEC-02` (**CRITICAL**), `R5-SEC-05` (**MEDIUM**), plus `workspaces.ts` path hardening for `R5-SEC-03`
- **Execution Mode**: Immediate 1-shot parallel execution.
- **Disjoint File Ownership**:
  - `src/main/workspaces.ts`
  - `src/main/domains/shared-helpers.ts`
  - `src/main/group-storage.ts`
  - `src/main/channel-storage.ts`
  - `src/main/plugins/runtime.ts`
  - `test/seat-r5-01-workspace-storage-containment-test.mjs` *(new)*
- **Read-Only Reference**: `docs/upgrade-round5/INTERFACE_CONTRACTS.md §1, §2`, `src/main/authorization.ts`, `src/main/domains/workspace-files.ts`, `src/main/conversation-workspaces.ts`

---

## 1. Root Cause & Verified Locations
1. `src/main/domains/shared-helpers.ts:93-99` (`workspaceContext`) & `src/main/workspaces.ts:208-227` (`localDirectory`):
   - `workspaceContext` calls `localDirectory(String(args.workspace), false, Boolean(args.id))`. Passing any dummy truthy `args.id` sets `pluginWorkspace = true`, bypassing `APP_HOME` containment in `localDirectory` (`:222`) even for non-existent plugins or paths outside `pluginWorkspaceBase(id)`.
   - Even without `args.id`, `workspaceContext` never checks `applicationRoot()` or `assertNotProtectedCoreOrSystemPath` (`SENSITIVE_HOME_REL_PATHS`), allowing Secretary (`isAppAdministrator()`) to read/write `~/.ssh`, `~/Library/LaunchAgents`, `applicationRoot()`, or `APP_HOME/control.token` (Operator privilege escalation). Note: do NOT call `assertSafeHostLocalEndpoint` inside `workspaceContext`, because read-only `test/seat-r4-01-governor-authz-test.mjs:460` permits Secretary calling `workspaceContext({ workspace: externalTempDir })` and `:479` permits Governor calling `workspaceContext({ workspace: externalTempDir, id: 'fixture-plugin' })` with an explicit `pluginAccessEntry` grant.
2. `src/main/group-storage.ts:135-175` (`prepareGroupStorage`):
   - For local `storageDir` (`mode === 'bind'` and `'create'`), only verifies `path.isAbsolute(parent)`, `stat.isDirectory()`, and `!stat.isSymbolicLink()`. Omits `APP_HOME`, `applicationRoot()`, filesystem root, and `SENSITIVE_HOME_REL_PATHS` / home dotfiles checks, exposing `control.token` and `agent-access/tokens.json` to ordinary/isolated group employees via `conversation.file`.
3. `src/main/channel-storage.ts:185-212` (`assertSafeLocalChannelDir`):
   - Checks `APP_HOME` and filesystem root, but omits `applicationRoot()` and `SENSITIVE_HOME_REL_PATHS` / home dotfiles checks.
4. `src/main/workspaces.ts:265-270` (`employeeWorkspace`):
   - Blocks `APP_HOME`, exact `homedir()`, `centralizedWorkspacesRoot`, and `applicationRoot()`, but allows `~/.ssh`, `~/.aws`, `~/Library/LaunchAgents`, etc.
5. `src/main/plugins/runtime.ts:37-55` (`assertSafePluginWorkspace`):
   - Only rejects exact `APP_HOME` root and `['agent-access', 'plugins', 'cloud-hosts', 'engines']`, omitting `direct`, `chats`, `integrations`, `channels`, `message-receipts`, and `SENSITIVE_HOME_REL_PATHS` / home dotfiles.

---

## 2. Exact Required Changes
1. **`src/main/domains/shared-helpers.ts`**:
   - In `workspaceContext(args)` (`:93-99`):
     - Never treat an arbitrary `args.id` as a `pluginWorkspace` bypass for `APP_HOME`: only set `isVerifiedPluginWorkspace = true` (passing `pluginWorkspace = true` to `localDirectory`) when `args.id` resolves to an installed plugin via `requirePlugin(String(args.id))` AND the target workspace is contained within `pluginWorkspaceBase(String(args.id))` (or `defaultPluginWorkspace(String(args.id))`).
     - Keep external non-`APP_HOME` workspaces permitted for Secretary (`isAppAdministrator()`) and for non-admins holding a valid `pluginAccessEntry(id, workspace).revision > 0` grant (even for fixture plugin IDs per `test/seat-r4-01-governor-authz-test.mjs:460, 479`), WITHOUT calling `assertSafeHostLocalEndpoint` here.
     - Enforce `assertNotProtectedCoreOrSystemPath(root)` (rejecting `APP_HOME` unless `isVerifiedPluginWorkspace` is true, `applicationRoot()`, `SENSITIVE_HOME_REL_PATHS`, and top-level home dotfiles) plus symlink/non-symlink checks on `root`. Inside `assertNotProtectedCoreOrSystemPath` (`:217-244`), explicitly exempt a verified `pluginWorkspaceBase` inside `APP_HOME`.
   - **Cycle-Free Helper Placement (`architecture-boundaries-test.mjs` `cycles: []`)**: `shared-helpers.ts` already imports `workspaces.ts`, `channels.ts`, `chat-groups.ts`, and `plugins/access.ts`. Place any shared protected-path helper in `src/main/workspaces.ts` (or compose `src/main/fs/path-guard.ts`), and **DO NOT** import `domains/shared-helpers.ts` from `workspaces.ts`, `group-storage.ts`, `channel-storage.ts`, or `plugins/runtime.ts`.
2. **`src/main/workspaces.ts`**:
   - Preserve all exported signatures (`localDirectory`, `employeeWorkspace`, `resolveEmployeeWorkspace`, `pluginWorkspaceBase`, `defaultPluginWorkspace`, `centralizedWorkspacesRoot`, etc.).
   - In `employeeWorkspace` (`:265-270`), reject `SENSITIVE_HOME_REL_PATHS` and top-level home dotfiles for non-`work` (or out-of-plugin-base) local directories.
3. **`src/main/group-storage.ts` (`:135-175`)**:
   - Validate both `realParent` and final `directory` in `prepareGroupStorage` (`bind` & `create`), rejecting `APP_HOME` (and subdirectories), `applicationRoot()`, filesystem root, `SENSITIVE_HOME_REL_PATHS`, and top-level home dotfiles.
4. **`src/main/channel-storage.ts` (`:185-212`)**:
   - Extend `assertSafeLocalChannelDir` to reject `applicationRoot()`, `SENSITIVE_HOME_REL_PATHS`, and top-level home dotfiles alongside `APP_HOME` and filesystem root.
5. **`src/main/plugins/runtime.ts` (`:37-55`)**:
   - Update `assertSafePluginWorkspace` to reject **any** path inside `currentAppHome()` unless it is inside `workspaces` (`path.join(home, 'workspaces')` or verified `pluginWorkspaceBase`), and reject `SENSITIVE_HOME_REL_PATHS` and top-level home dotfiles.

---

## 3. Verification
1. Create `test/seat-r5-01-workspace-storage-containment-test.mjs` verifying in isolated `AEXUS_BOT_HOME`:
   - Secretary calling `workspace.read` / `workspace.write` with `{ workspace: APP_HOME, id: 'bogus', path: 'control.token' }`, `{ workspace: path.join(homedir(), '.ssh') }`, or `{ workspace: applicationRoot() }` is rejected (`Forbidden`).
   - Verified plugin workspace inside `APP_HOME/workspaces/<plugin>` with valid `id` + grant still works.
   - `chat.create` (`prepareGroupStorage`) rejects `APP_HOME`, `applicationRoot()`, filesystem root, and `~/.ssh` in both `bind` and `create` modes.
   - `assertSafeLocalChannelDir` and `employeeWorkspace` reject `applicationRoot()` and `~/.ssh` / `~/.zshrc`.
   - `assertSafePluginWorkspace` rejects `APP_HOME/direct`, `APP_HOME/chats`, `APP_HOME/channels`, and `~/.ssh`, while allowing valid `APP_HOME/workspaces/<id>`.
2. Run:
   ```sh
   npm run typecheck
   npm run build:server
   node test/architecture-boundaries-test.mjs
   node test/seat-r4-01-governor-authz-test.mjs
   node test/seat-r4-02-plugin-caller-workspace-test.mjs
   node test/seat-r5-01-workspace-storage-containment-test.mjs
   ```
