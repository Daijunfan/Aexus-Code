# Seat 02 — Plugin Worker Caller Isolation & `workspaceBase` Containment (`R4-SEC-02`, `R4-SEC-03`)

- **Findings Owned**: `R4-SEC-02` (**HIGH**), `R4-SEC-03` (**HIGH**)
- **Execution Mode**: Immediate 1-shot parallel execution.
- **Disjoint File Ownership**:
  - `src/main/plugins/worker-host.ts`
  - `src/main/plugins/runtime.ts`
  - `src/main/plugins/registry.ts`
  - `src/main/workspaces.ts`
  - `test/seat-r4-02-plugin-caller-workspace-test.mjs` *(new)*
- **Read-Only Reference**: `docs/upgrade-round4/INTERFACE_CONTRACTS.md §3`, `src/main/plugins/plugin-worker.ts`

---

## 1. Root Cause & Verified Locations
1. `R4-SEC-02` (`src/main/plugins/worker-host.ts:216-219, 325-346, 377-381`):
   - `latestCallerContext` caches the most recent RPC caller (`Operator` or `Secretary`). After that call completes and `pendingCalls.delete(msg.id)` runs (`:359`), any background timer, `setInterval`, or `subscribe` callback in the untrusted plugin worker sending `hostRpc` without an active `parentPending` falls back to `latestCallerContext` (`:327`) and runs `dispatchPluginHostRequest` (`SAFE_PLUGIN_HOST_COMMANDS`) with ambient admin privileges.
2. `R4-SEC-03` (`src/main/workspaces.ts:44-50`, `src/main/plugins/registry.ts:474-484`, `src/main/plugins/runtime.ts:134-135`):
   - `installPlugin` copies `source-location.json` from untrusted archives into `APP_HOME/plugins/<id>/`, and `pluginWorkspaceBase` honors `source-location.json` unconditionally when `AEXUS_BOT_WORKSPACES` is unset and `source` exists on disk — granting `--allow-fs-read`/`--allow-fs-write` and worker `readRoots`/`writeRoots` outside `APP_HOME/workspaces/`.

---

## 2. Exact Required Changes
1. **`src/main/plugins/worker-host.ts`**:
   - Delete `latestCallerContext` completely (`:216-219` and `:380`).
   - In `hostRpc` handling (`:325-327`), resolve strictly `const callerCtx = msg.parentId !== undefined ? pendingCalls.get(msg.parentId)?.caller : undefined`.
   - When `!callerCtx`, reply `{ id: msg.id, op: 'hostRpcReply', ok: false, error: 'Plugin host request requires an active caller context' }` without invoking `dispatchPluginHostRequest`.
2. **`src/main/plugins/registry.ts`**:
   - Export `isTrustedPluginSource(plugin: PluginDescriptor): boolean` (or equivalent pure helper checking `!isUserInstalledPlugin(plugin) && isTrustedBuiltinPlugin(plugin)` — check existing helpers in `registry.ts` / `runtime.ts` so there are 0 import cycles!).
   - In `installPlugin` (`:478-481`), update the `fs.cpSync` filter to also exclude `'source-location.json'` (`relFirst !== 'workspaces' && relFirst !== INSTALL_RECEIPTS_FILE && relFirst !== 'source-location.json'`).
3. **`src/main/workspaces.ts:44-50` (`pluginWorkspaceBase`) & `src/main/plugins/runtime.ts:134-135` (`pluginRuntime`)**:
   - In `pluginWorkspaceBase(id)`: ONLY read/honor `source-location.json` when the plugin is a trusted built-in plugin (not user-installed under `APP_HOME/plugins/`). For user-installed plugins, ALWAYS resolve under `resolve(process.env.AEXUS_BOT_WORKSPACES || join(APP_HOME, 'workspaces'), plugin.workspaceDirectory || `${plugin.id}-workspace`)`.
   - In `pluginRuntime()`: when `runInIsolatedWorker` is true, verify `workspaceBase` is contained inside the canonicalized `process.env.AEXUS_BOT_WORKSPACES || path.join(APP_HOME, 'workspaces')` root (`isInside(...)`), rejecting any out-of-bounds `workspaceBase` before spawning the worker.

---

## 3. Verification
1. Write `test/seat-r4-02-plugin-caller-workspace-test.mjs` proving in an isolated `AEXUS_BOT_HOME`:
   - After an Operator call finishes on a user-installed plugin worker, a delayed `setTimeout` `requestHost` invocation from inside the worker fails closed (`requires an active caller context`) and never executes `chat.create` / `view.open`.
   - Active in-flight `requestHost` calls (`parentId` pointing to live `pendingCalls`) still execute cleanly under the active caller's scoped context (`allowedEmployeeId` enforced for employees).
   - Installing or seeding a user-installed plugin containing `source-location.json` pointing to an arbitrary existing directory (`os.homedir()` or temp dir) does NOT expose that directory via `pluginWorkspaceBase` or `--allow-fs-read`/`--allow-fs-write`.
2. Run:
   ```sh
   npm run typecheck
   npm run build:server
   node test/architecture-boundaries-test.mjs
   node test/seat-02-r2-plugin-sandbox-test.mjs
   node test/seat-r3-05-plugin-sandbox-esm-test.mjs
   node test/seat-r4-02-plugin-caller-workspace-test.mjs
   ```
