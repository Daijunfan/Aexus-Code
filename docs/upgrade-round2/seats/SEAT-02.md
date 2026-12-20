# SEAT-02: Plugin Out-of-Process Sandbox (`plugin-worker.ts`), Registry Integrity & Host Command Allowlist

---

## 1. Seat Identity & Wave
- **Seat**: `02`
- **Title**: Plugin Out-of-Process Sandbox (`plugin-worker.ts`), Registry Integrity & Host Command Allowlist
- **Execution Wave**: **Wave 2** (Consumes Wave 1 `path-guard.ts` from Seat 03 and `readStoreReadOnly()` from Seat 05; coordinates Intra-Wave-2 with Seat 14 to register `'plugin-worker'` in `electron.vite.config.ts`, `scripts/build-server.mjs`, and `scripts/package-server.mjs`.)
- **Scope Boundary**: Strictly scoped to `Aexus-Bot` (`0.58.1` on `main`). Zero `Aexus-Code` or `Work`/`Build` integration. Preserve existing first-release bundled plugins under `PlugIns/` and portable workspace compatibility.

---

## 2. Assigned Audit Findings

| Finding ID | Origin | Severity | Title | Exact Files, Symbols & Lines | Root Cause |
|---|---|---|---|---|---|
| `CAT2-02` / `R2-SEC-02` (Gap 1) | Round 1 Incomplete + Round 2 Critical | **Critical** | In-process `vm.compileFunction` plugin sandbox trivially escapable to main-process RCE | `src/main/plugins/runtime.ts`:171-233 (`loadSandboxedPluginFactory`, `createScopedFsModules`) | `vm.compileFunction` compiles user-installed plugin code in the **Electron main V8 context**. Plugins bypass `localRequire` via `globalThis.process.getBuiltinModule('child_process')`, `({}).constructor.constructor('return process')()`, `(0, eval)('process')`, or `Error.prepareStackTrace`. |
| `CAT2-02` (Gap 2) | Round 1 Partial | **High** | `lstat`/`lstatSync` lexical `isInside` bypass inside `createScopedFsModules` | `src/main/plugins/runtime.ts`:112-118,147-152 | `createScopedFsModules` skips `check()` on `lstat`/`lstatSync` when lexical `isInside(..., { realpath: false })` passes, allowing symlink probing outside permitted workspace roots. |
| `CAT2-02` / `R2-SEC-02` (Gap 3) | Round 1 Partial + Round 2 Critical | **High** | `computePluginDigests` only hashes 5 entry files | `src/main/plugins/registry.ts`:93-101 (`computePluginDigests`, `verifyPluginIntegrity`) | Only hashes `manifest.json`, `runtime`, `schema`, `cli`, and `renderer` entries. Post-install tampering or replacement of helper `.js`/`.cjs`/`.mjs` modules, JSON data, or static HTML/JS renderer assets goes undetected. |
| `CAT2-02` / `R2-SEC-02` (Gap 4) | Round 1 Partial + Round 2 Critical | **Critical** | `dispatchPluginHostRequest` denylist permits `terminal.open`, `host.exec`, `session.send` & omits employee scoping | `src/main/core/dispatch/port.ts`:32-116 (`BLOCKED_PLUGIN_HOST_EXACT`, `isAllowedPluginHostCommand`, `dispatchPluginHostRequest`) | `BLOCKED_PLUGIN_HOST_EXACT` is a 13-command denylist. A malicious plugin's `schema.json` `hostCommands` can declare `terminal.open`, `terminal.input`, `host.exec`, `session.send`, `direct.send`, `card.create`, `workspace.write`, `transfer.download-save`, or `external.open` and execute them under the active `operator` / `Secretary` caller! Also `L105` checks `args?.workspace` but ignores `args?.employee`. |
| `R2-SEC-05` (views & static assets) | Round 2 Net-New | **High** | Uncapped `openPluginView` HTTP servers & missing `allowed()` check on static assets | `src/main/plugins/runtime.ts`:448-694 (`openPluginView`, `views` map, `L511`, `L627-637`) | (1) `openPluginView` spawns unbounded `http.Server` instances in `views` with no per-session cap or idle TTL eviction. (2) `GET /${token}/_agents-bridge.js` and static plugin files (`L511, 627-637`) do not recheck `allowed()`, allowing revoked sessions/tokens to fetch static plugin assets. |
| `R2-SEC-08` (`plugins/desktop.ts`) | Round 2 Net-New | **Medium** | Uncaught `new URL(url)` crash in `plugins/desktop.ts` | `src/main/plugins/desktop.ts`:39 | Calls `new URL(url)` without `try/catch`, crashing plugin window handlers on malformed navigation URLs. |
| `CAT2-10` (`plugins/access.ts`) | Round 1 Partial | **Medium** | `withPluginAccessLock` lacks cross-process `wx` lockfile & cache invalidation | `src/main/plugins/access.ts`:22-29 | Unlike `host-access.ts`, `plugins/access.ts` serializes only in-process and does not use a cross-process `wx` lockfile or `invalidateCachedJsonFile`. |
| `R2-CLN-02` (`plugins/runtime.ts` bloat) | Round 2 Net-New | **Medium** | `src/main/plugins/runtime.ts` (727 LOC) mixes worker lifecycle, sandbox, and HTTP view server | `src/main/plugins/runtime.ts`:1-727 | Monolithic file mixing plugin runtime host, legacy VM sandbox, and HTTP view server (`L448-694`). |
| `R2-PRF-01` (`readStore`) | Round 2 Net-New | **Medium** | 6 `readStore()` calls in Seat 02 files | `src/main/plugins/access.ts` (2), `src/main/plugins/documents.ts` (2), `src/main/plugins/runtime.ts` (2) | Read-only employee/settings lookups clone full `Store`. |

---

## 3. Disjoint File Ownership

### Writable Files (Exclusive to Seat 02 — 18 existing + 3 new)
- `src/main/core/dispatch/port.ts`
- `src/main/core/dispatch/registry.ts`
- `src/main/core/dispatch/types.ts`
- `src/main/domains/plugins.ts`
- `src/main/plugins/access.ts`
- `src/main/plugins/desktop.ts`
- `src/main/plugins/documents.ts`
- `src/main/plugins/event-journal.ts`
- `src/main/plugins/mailbox.ts`
- `src/main/plugins/registry.ts`
- `src/main/plugins/runtime.ts`
- `src/main/plugins/windows-launchers.ts`
- `src/main/plugins/windows.ts`
- `src/main/plugins/workspace-provision.ts`
- `src/preload/plugin.ts`
- `src/shared/plugin-access.ts`
- `src/shared/plugin-windows.ts`
- `src/shared/plugins.ts`
- `src/main/plugins/plugin-worker.ts` **(new — out-of-process sandbox host)**
- `src/main/plugins/view-server.ts` **(new — extracted from `plugins/runtime.ts:448-694`)**
- `test/seat-02-r2-plugin-sandbox-test.mjs` **(new)**

### Forbidden Neighbor Files (Do NOT Modify)
- `electron.vite.config.ts`, `scripts/build-server.mjs`, `scripts/package-server.mjs` (Seat 14 registers `'plugin-worker'` entry per cross-seat contract below)
- `src/main/web/plugin-bridge.ts`, `src/main/web/server.ts` (Seat 04)
- `src/main/fs/path-guard.ts`, `src/main/server.ts`, `src/main/index.ts` (Seat 03)
- `src/main/authorization.ts`, `src/main/domains/shared-helpers.ts` (Seat 01)
- `PlugIns/**` (bundled source-versioned plugins — do not break compatibility)
- Existing `test/seat-03-security-web-test.mjs` (read-only)

---

## 4. Cross-Seat Interface Contracts

### Inbound Dependencies
1. **Seat 03 (`src/main/fs/path-guard.ts`)**: `isInside`, `resolveSafePath`, `safeLstat`.
2. **Seat 05 (`src/main/store.ts`, `src/main/atomic-file.ts`)**: `readStoreReadOnly()`, `invalidateCachedJsonFile()`.
3. **Seat 14 (`electron.vite.config.ts`, `scripts/build-server.mjs`, `scripts/package-server.mjs`)**:
   - Must bundle `src/main/plugins/plugin-worker.ts` under entry key `'plugin-worker'` -> output `out/main/plugin-worker.js` (matching both `scripts/build-server.mjs` and `electron.vite.config.ts`, plus `scripts/package-server.mjs` `approvedResources` + `copy` list).
4. **Seat 04 (`src/main/web/plugin-bridge.ts`, `src/main/web/server.ts`)**:
   - Consumes `openPluginView` / `pluginWindows()` / HTTP bridge URLs returned by `plugins/runtime.ts` / `plugins/view-server.ts` unchanged.

### Outbound Contracts
1. **Out-of-Process Worker Entry (`src/main/plugins/plugin-worker.ts` — Intra-Wave-2 with Seat 14)**:
   - Launched by `plugins/runtime.ts` via `child_process.spawn(process.execPath, [...nodeFlags, workerBundlePath], { env: sanitizedWorkerEnv, stdio: ['pipe', 'pipe', 'pipe', 'ipc'] })` (with `ELECTRON_RUN_AS_NODE=1` when `process.versions.electron` is set, plus `windowsHide: true`, `detached: false`).
   - Node.js permission flags applied when supported (`process.allowedNodeEnvironmentFlags?.has('--permission')` — or `--experimental-permission` on older Node 20+): include `--allow-fs-read=<resolvedWorkerDir>,<pluginRoot>,<workspace>,<workspaceBase>` (plus `path.join(process.resourcesPath, 'app.asar')` when packaged) and `--allow-fs-write=<workspace>,<workspaceBase>`, with NO `--allow-child-process`, NO `--allow-worker`, and NO `--allow-addons`. If the packaged Electron/ASAR runtime lacks `--permission` ASAR support, fall back safely to restricted env + in-worker `createScopedFsModules` + OS Seatbelt confinement rather than failing on unsupported ASAR reads.
   - JSON-RPC / IPC protocol between Main (`plugins/runtime.ts`) and Worker (`plugin-worker.ts`):
     ```ts
     export type PluginWorkerInit = {
       pluginId: string
       entryFile: string
       pluginRoot: string
       workspace: string
       workspaceBase?: string
       allowNetwork?: boolean
       declaredHostCommands: readonly string[]
     }
     export type PluginWorkerRequest =
       | { id: number; op: 'init'; payload: PluginWorkerInit }
       | { id: number; op: 'invoke'; method: string; args: Record<string, unknown> }
       | { id: number; op: 'dispose' }
     export type PluginWorkerCallback =
       | { id: number; op: 'hostRpc'; cmd: string; args?: Record<string, unknown> }
     export type PluginWorkerResponse =
       | { id: number; ok: true; result?: unknown }
       | { id: number; ok: false; error: string; code?: string }
     ```
2. **Host Command Allowlist (`src/main/core/dispatch/port.ts`)**:
   ```ts
   export const SAFE_PLUGIN_HOST_COMMANDS: ReadonlySet<string>
   export function isAllowedPluginHostCommand(
     cmd: string,
     declaredHostCommands?: readonly string[],
     options?: { trustedBuiltIn?: boolean },
   ): boolean
   ```
   - `dispatchPluginHostRequest` signature remains `(rawRequest: { cmd: string; args?: Record<string, unknown> }, scope: PluginHostScope) => Promise<any>`, adding optional `trustedBuiltIn?: boolean` and `allowedEmployeeId?: string` on `PluginHostScope`.

---

## 5. Detailed Upgrade & Refactoring Design

### 5.1 Out-of-Process Plugin Sandbox (`src/main/plugins/plugin-worker.ts` + `src/main/plugins/runtime.ts`)
1. **Eliminate `vm.compileFunction` in Main Process**:
   - Remove `loadSandboxedPluginFactory` from `src/main/plugins/runtime.ts` completely for user-installed / third-party plugins (and optionally run all external plugins in `plugin-worker.ts`; bundled first-party plugins in `PlugIns/` verified under `applicationRoot()` can continue fast-path or also run in `plugin-worker.ts` if compatible — verify all 3 `PlugIns/*` compatibility!).
   - In `plugin-worker.ts`:
     - Runs in a dedicated child Node process (`ELECTRON_RUN_AS_NODE=1`) with sanitized `env` (`PATH`, `NODE_ENV`, zero host/engine/cloud secrets).
     - Enables Node `--permission` / `--experimental-permission` FS scoping (guarded by `process.allowedNodeEnvironmentFlags?.has('--permission')` and including the resolved worker script/bundle directory plus `path.join(process.resourcesPath, 'app.asar')` when packaged, or falling back to restricted env + OS Seatbelt if the Electron/ASAR binary lacks `--permission` ASAR support, with zero child-process/worker/addon flags) PLUS in-worker `createScopedFsModules` + `Module._load` hook blocking `child_process`, `worker_threads`, `vm`, `inspector`, `v8`, `net`, `http`, `https`, `dgram`, `tls`, `os`, `fs` (redirecting `fs` -> `scopedSync`, `fs/promises` -> `scopedPromises`, `process.getBuiltinModule` frozen/overridden so only safe built-ins `path`, `url`, `crypto`, `buffer`, `events`, `stream`, `util`, `string_decoder`, `zlib`, `assert` are exposed).
     - `requestHost` inside the worker sends `hostRpc` over IPC to the parent `runtime.ts`, which runs `dispatchPluginHostRequest` under the verified `PluginHostScope` and active `requestContext()`.
     - **Crash & Timeout Isolation**: Worker enforces per-call timeout (e.g., 30s), bounded memory (`--max-old-space-size=256`), and clean `terminateTree` on `dispose()` / idle eviction (e.g., 10 min idle TTL, max 16 concurrent plugin workers).
     - If a plugin crashes or throws, Main process remains unaffected and returns a structured `Plugin worker exited unexpectedly` error.
2. **Fix `lstat`/`lstatSync` symlink probing (`plugins/runtime.ts` -> moved to `plugin-worker.ts` / shared helper)**:
   - Always call `check(p, 'read')` on `lstat`/`lstatSync` using `safeLstat` + parent `realpathSync` containment (`isInside(root, canonicalParent, { allowEqual: true })`) rather than lexical `isInside(..., { realpath: false })`.

### 5.2 Full-Package Integrity Verification (`src/main/plugins/registry.ts`)
1. Replace the 5-file digest list in `computePluginDigests` (`L93-101`) with a deterministic sorted walk of **all files** inside `pluginRoot` (excluding `workspaces/` and `.install-receipts.json`):
   - Reject symlinks (`lstatSync().isSymbolicLink()`), FIFOs/sockets, or files > 32 MiB during walk and verification.
   - Store `{ algorithm: 'sha256', files: Record<relPosixPath, string>, treeHash: string }` in `.install-receipts.json` (preserving backward compatibility with legacy receipts by failing closed or requiring re-verification if extra unhashed `.js`/`.cjs`/`.mjs` files exist).
   - `verifyPluginIntegrity(pluginRoot)` verifies that the set of files on disk matches the receipt **1-to-1** (no modified files, no extra unhashed `.js`/`.cjs`/`.mjs`/`.html` files injected post-install).

### 5.3 Strict Allowlist for `dispatchPluginHostRequest` (`src/main/core/dispatch/port.ts`)
1. Replace the permissive `BLOCKED_PLUGIN_HOST_EXACT` + arbitrary `declaredHostCommands` pass-through with a strict **allowlist** (`SAFE_PLUGIN_HOST_COMMANDS`):
   - **Always safe**: `auth.whoami`, `plugin.list`, `plugin.describe`, `plugin.resources`, `plugin.call`, `chat.create`, `chat.list`, `chat.post` (subject to existing group ACLs of `caller`).
   - **Explicitly never allowed for user-installed plugins regardless of `schema.json`**: `terminal.open`, `terminal.input`, `terminal.resize`, `terminal.close`, `host.exec`, `session.send`, `session.steer`, `direct.send`, `card.create`, `card.remove`, `workspace.write`, `transfer.*`, `external.open`, `ui.*`, `auth.*` (except `auth.whoami`), `storage.*`, `settings.*`, `engine.*`, `management.*`, `plugin.install`, `plugin.uninstall`.
   - `declaredHostCommands` in `schema.json` may only activate commands inside `SAFE_PLUGIN_HOST_COMMANDS` (or explicitly approved `PERMITTED_DECLARED_HOST_COMMANDS` such as `plugin.data`, `plugin.events`, `view.open`), never arbitrary Core commands.
2. **Employee scoping (`port.ts:105`)**:
   - When `cmd.startsWith('plugin.') && args?.employee !== undefined`:
     - Enforce `typeof args.employee === 'string'`. If `caller.principal.kind === 'agent'`, require `args.employee === caller.principal.employeeId` (or manager access via `canControlEmployee` / `scope.allowedEmployeeId`); reject cross-employee impersonation.

### 5.4 Extract `view-server.ts` & Harden `openPluginView` (`src/main/plugins/view-server.ts`, `src/main/plugins/runtime.ts`, `src/main/plugins/desktop.ts`)
1. Extract `openPluginView` (`plugins/runtime.ts:448-694`) into `src/main/plugins/view-server.ts` (reducing `runtime.ts` from 727 LOC to ~420 LOC).
2. Enforce **per-session cap (max 8)** and **global cap (max 32)** on active `views` HTTP servers, with idle TTL eviction (30 min) and clean shutdown hook on `closeAllPluginViews()`.
3. Enforce `allowed()` authorization check on **every** route in `view-server.ts`, including `GET /${token}/_agents-bridge.js` and static plugin asset reads (`L511`, `L627-637`), returning `403` immediately after session revocation or downgrade.
4. Wrap `new URL(url)` in `src/main/plugins/desktop.ts:39` inside `try/catch`, returning false / denying malformed URLs cleanly.

### 5.5 Cross-Process Lock in `plugins/access.ts` & `readStore()` Migration
1. Upgrade `withPluginAccessLock` (`src/main/plugins/access.ts:22-29`) to pair the in-process tail lock with a `wx` lockfile (`plugin-access.json.lock`) + `invalidateCachedJsonFile` (matching `host-access.ts`), using async backoff instead of blocking `Atomics.wait`.
2. Migrate all 6 `readStore()` callers in `plugins/access.ts` (2), `plugins/documents.ts` (2), and `plugins/runtime.ts` (2) to `readStoreReadOnly()`.

---

## 6. Verification Plan

1. **Existing Regression Checks** (read-only):
   ```sh
   npm run typecheck
   npm run build
   node test/seat-03-security-web-test.mjs
   node test/plugin-access-test.mjs
   node test/architecture-boundaries-test.mjs
   ```
2. **New Regression Suite (`test/seat-02-r2-plugin-sandbox-test.mjs`)**:
   - **Test 1 (`CAT2-02` Sandbox Escape Prevention)**: Install a temporary malicious plugin under isolated `AEXUS_BOT_HOME` attempting `globalThis.process.getBuiltinModule('child_process')`, `({}).constructor.constructor('return process')()`, `(0, eval)('process')`, and `fs.readFileSync(path.join(APP_HOME, 'control.token'))`. Assert all escapes fail inside `plugin-worker.ts` and Core `control.token` is never exposed.
   - **Test 2 (`CAT2-02` Full-Package Digest Integrity)**: Install a plugin, drop an extra unhashed `helper.js` or modify an existing `helper.js` / `index.html`, and assert `verifyPluginIntegrity` / plugin execution rejects with integrity error.
   - **Test 3 (`CAT2-02` `hostCommands` Allowlist & Employee Scoping)**: Declare `hostCommands: ['terminal.open', 'host.exec', 'session.send']` in a test plugin `schema.json` and invoke `dispatchPluginHostRequest`; assert all privileged commands are denied (`Plugin is not permitted to invoke host command`). Also verify `plugin.call` with `args.employee !== scope.allowedEmployeeId` is blocked for agent callers.
   - **Test 4 (`R2-SEC-05` `view-server.ts` Static Asset Auth & Server Cap)**: Revoke a plugin view's session and assert `GET /${token}/_agents-bridge.js` and static assets return `403`. Open > max per-session views and verify oldest idle view is evicted/capped.
   - **Test 5 (`CAT2-10` Cross-Process `pluginAccess` Serialization)**: Run concurrent `pluginAccess` updates across simulated cache invalidations and verify zero lost updates.
   - **Test 6 (`R2-PRF-01`)**: Verify 0 `readStore()` callers remain across Seat 02 files.
