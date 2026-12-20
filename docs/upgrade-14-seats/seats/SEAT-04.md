# SEAT-04: Cross-Cloud Tunnel Client, Cloud Hosts, Remote Codex & Workspace Removal

---

## 1. Seat Identity & Wave
- **Seat**: `04`
- **Title**: Cross-Cloud Tunnel Client, Cloud Hosts, Remote Codex & Workspace Removal
- **Execution Wave**: **Wave 2** (Consumes Seat 03 `isInside(..., { realpath: true })`, Seat 02 `canReadHostCredentials`, Seat 12 `isHostReferencedByChannelStorage`; coordinates Node↔Python RPCs with Seat 05).
- **Scope Boundary**: Strictly scoped to upgrading and fixing `Aexus-Bot` itself; do not introduce external project or cross-product view integrations.

---

## 2. Assigned Audit Findings

| Finding ID | Title | Exact Files, Symbols & Lines | Root Cause |
|---|---|---|---|
| `CAT2-06` (`workspaces.ts`) | Manager workspace boundary bypass via lexical `inside()` | `src/main/workspaces.ts` (`inside`:65-67) | `inside()` calls `isInside(root, candidate)` with `realpath: false`, allowing symlink aliases or `/var` vs `/private/var` discrepancies to bypass containment checks. |
| `CAT2-07` (`cloud-hosts`) | `sshConfig`/`ssh-keyscan` option injection & `~/` expansion | `src/main/cloud-hosts.ts` (`cloudHostCredentials`:35-39, `cloudHostFingerprints`:125-136); `src/main/domains/cloud-hosts.ts`:65-72,93 | `cloudHostFingerprints` passes `host.host` and `host.sshConfig` directly to `ssh -G` / `ssh-keyscan` without `--` end-of-options or rejecting leading `-` hostnames, and expands `~/` using `process.env.HOME` (undefined on Windows). `cloudHostCredentials` reads `host[field]` without expanding `~/` and relies on caller checks. |
| `CAT3-01` | `codexControlCwd` leaks non-Windows remote paths to local Mac Codex | `src/main/codex-executor.ts` (`codexControlCwd`:16); `src/main/codex-native.ts`:195,212 | `codexControlCwd` returns `APP_HOME` only when `target?.os === 'windows'`, leaking remote Linux/macOS paths (`cwd`) to local Mac Codex `app-server` (`config/read`, `thread/resume`). |
| `CAT3-02` | `listCloudNativeSessions` fails directory confinement & `readCloudNativeSession` uses strict string equality | `src/main/cloud-native.ts` (`listCloudNativeSessions`:139-149, `readCloudNativeSession`:151-169); `src/main/workspaces.ts`:285-292 | `inScope` checks `cloudDirectory(settings, cwd) === cwd` (which fails on trailing slashes, Windows case, and doesn't properly check descendant containment when `directory` is set); `readCloudNativeSession` compares `result.cwd !== card.cwd` by raw string equality instead of OS-aware normalized paths. |
| `CAT3-04` | `host.remove` ignores `channel_storage`/`content_storage`; `host.update` leaves stale pools | `src/main/domains/cloud-hosts.ts` (`host.update`:102-124, `host.remove`:125-139); `src/main/tunnel.ts`:553 | `host.remove` checks `groupStorageCatalog` and `sessions`, ignoring channels storing assets on that `hostId` (`channel_storage` / `content_storage`); `host.update` calls `closeRemote(hostConnectionId(id))` but does not evict `execPool` entries (`closeRemoteExecPoolForHost` or `closeRemoteExecPool`) or `host-files-${id}` / `asset-*` connections using that host. |
| `CAT3-06` | Cross-drive Windows paths bypass re-rooting in `resolveEmployeeWorkspace` | `src/main/tunnel.ts` (`resolveEmployeeWorkspace`:484-491); `src/main/workspaces.ts`:292 | `path.win32.relative('C:\\base', 'D:\\work')` returns `'D:\\work'` (`paths.isAbsolute(rel) === true`), not `'..'` or `'../...'`, so line 486 skips re-rooting `targetHost` and fails the remote `'directory'` RPC. |
| `CAT3-07` (Node) | `removeEmployeeWorkspace` fails when `card.cwd === remoteRoot` or cross-drive | `src/main/employee-workspace-removal.ts`:25-26 | `cloudRelative` passes `'.'` when `card.cwd === remoteRoot` with `allowRoot: false`, which `workspace_files.py` rejects; if `card.cwd` is on another Windows drive from `remoteRoot`, `cloudRelative` passes an absolute drive path instead of re-rooting to `card.cwd` with `allowRoot: true` (after safety checks). |
| `CAT3-11` (Node) | `RemoteFiles` circuit-breaker defeated by late replies & `openTunnelTools` `cwd` loss | `src/main/tunnel.ts`:110-152,310,595,744-797 | `RemoteFiles` resets `this.consecutiveTimeouts = 0` at line 114 on *any* JSON-RPC line—even a late reply to a timed-out request whose `id` is already deleted from `this.pending`—defeating `MAX_CONSECUTIVE_REMOTE_TIMEOUTS`. `openTunnelTools` loses remote `cwd` when spawning a replacement `RemoteFiles` client after abort/reconnect. |
| `CAT3-12` | `downloadChunk` doubles SSH round trips | `src/main/uploads.ts` (`downloadChunk`:90-94) | Calls `await downloadInfo(target)` (`copy-info` RPC) before every single 256KB `copy-read` chunk even when `modifiedAt` is already supplied by the caller. |
| `CAT3-13` (Node) | `openCodexExecutor` uncaught WS throw & `spawnRemoteAgent` missing `windowsHide: true` | `src/main/codex-executor.ts`:23-26; `src/main/remote-agent-process.ts`:10-13 | `openCodexExecutor` `server.on('connection', ...)` performs `spawn` + `child.stdin.write` without `try/catch`; `spawnRemoteAgent` uses `detached: true` without `windowsHide: true` (flashing console windows on Windows). |
| `CAT3-15` (Node) | Ancestor workspace deletion unchecked, `removeCloudHost` Windows askpass leak, `cloudHostFingerprints`/`cloudHostCredentials`/`windowsAskpass` bugs | `src/main/employee-workspace-removal.ts`:22-38; `src/main/cloud-hosts.ts`:35-38,55,125-135; `src/main/windows-askpass.ts`:25-27 | Local `removeEmployeeWorkspace` checks `contains(file)` (`file === directory || inside(directory, file)`) but misses ancestor check on `protectedPaths` when `card.cwd` is a symlink/unnormalized or when `remote` protected paths are sent; `removeCloudHost` leaves `askpass-${id}-*.exe(.json)` on Windows; `windowsAskpass` skips rewriting `.json` when `SOCKET_PATH` changes and races `COPYFILE_EXCL`. |

---

## 3. Disjoint File Ownership

### Writable Files (Exclusive to Seat 04)
- `src/main/tunnel.ts`
- `src/main/cloud-hosts.ts`
- `src/main/domains/cloud-hosts.ts`
- `src/main/cloud-native.ts`
- `src/main/workspaces.ts`
- `src/main/employee-workspace-removal.ts`
- `src/main/host-connections.ts`
- `src/main/windows-askpass.ts`
- `src/main/remote-agent-process.ts`
- `src/main/remote-agent-access.ts`
- `src/main/codex.ts`
- `src/main/codex-executor.ts`
- `src/main/codex-native.ts`
- `src/main/uploads.ts`
- `src/main/transfers.ts`
- `src/main/terminals.ts`
- `src/main/terminal-output.ts`
- `src/main/terminal-windows.ts`
- `src/shared/remote.ts`
- `src/shared/employee-host.ts`
- `src/shared/transfers.ts`
- **New regression tests**: `test/seat-04-*.mjs`

### Forbidden Neighbor Files (Do NOT Modify)
- `Modules/Tunnel/*.py` (Seat 05)
- `src/main/fs/path-guard.ts` (Seat 03)
- `src/main/authorization.ts`, `src/main/domains/shared-helpers.ts` (Seat 02)
- `src/main/channel-storage-transport.ts`, `src/main/channel-storage.ts` (Seat 12)
- `src/main/employees.ts`, `src/main/card-migrate.ts`, `src/main/storage-migration.ts` (Seat 08)
- Existing `test/*.mjs` files (read-only)

---

## 4. Cross-Seat Interface Contracts

### Inbound Dependencies
1. **Seat 03 (`fs/path-guard.ts`)**: `isInside(root, candidate, { allowEqual?, realpath? })`.
2. **Seat 02 (`authorization.ts`)**: `canReadHostCredentials(id, principal)`.
3. **Seat 12 (`channel-storage-transport.ts`)**: `isHostReferencedByChannelStorage(hostId): boolean` (or equivalent channel-storage check).
4. **Seat 05 (`Modules/Tunnel/*.py`)**: `workspace_files.py` `remove-directory` `allowRoot` and `remote.py` temp-dir/cwd behavior.

### Outbound Guarantees
1. **To Seat 08 (`employees.ts`, `card-migrate.ts`, `storage-migration.ts`)**: `workspaces.ts` `inside(root, candidate)` performs canonical (`realpath: true`) containment checks; `resolveEmployeeWorkspace` handles cross-drive Windows paths cleanly.
2. **To Seat 05 (`Modules/Tunnel/`)**: `tunnel.ts` passes valid `allowRoot` and normalized `protectedPaths` to `remove-directory`.

---

## 5. Detailed Upgrade & Refactoring Design

### 5.1 Fix `CAT2-06` (`workspaces.ts`) & `CAT2-07` (`cloud-hosts.ts`, `domains/cloud-hosts.ts`)
1. **`src/main/workspaces.ts:65-67`**:
   - Update `inside(root, candidate)` to call `isInside(root, candidate, { realpath: true })` (ensuring symlink aliases and macOS `/var` -> `/private/var` never bypass security boundaries).
2. **`src/main/cloud-hosts.ts`**:
   - Expand `~/` via `os.homedir()` (not `process.env.HOME`) in both `cloudHostCredentials` (:37) and `cloudHostFingerprints` (:127).
   - Reject `host.host` or `host.sshConfig` / `identityFile` / `knownHosts` starting with `-` (option injection guard in `remoteTarget` or `cloudHostFingerprints`), and insert `'--'` before `host.host` in `ssh` / `ssh-keyscan` `execFile` args (`['-G', ..., '--', host.host]` and `['-T', '5', '-p', port, '--', address]`).
   - In `domains/cloud-hosts.ts:70,93`, keep `canReadHostCredentials` gating intact (relying on Seat 02's tightened check).

### 5.2 Fix `CAT3-01` & `CAT3-02` — Remote Codex CWD & Cloud Native Session Path Normalization
1. **`src/main/codex-executor.ts:16`**:
   - Change `codexControlCwd(cwd, target)` to:
     ```ts
     export function codexControlCwd(cwd: string, target?: RemoteTarget | null) {
       return target ? APP_HOME : cwd
     }
     ```
     So *any* non-`nativeRemote` remote environment (Linux, macOS, OR Windows) uses `APP_HOME` as the local Mac Codex control CWD, never leaking remote paths to local Codex.
2. **`src/main/cloud-native.ts:139-169`**:
   - Add OS-aware path helper `sameRemotePath(os, a, b)` and `isRemotePathInside(os, root, candidate)`:
     - Use `path.win32` + case-insensitive normalization (`normalize(p).replace(/[\\/]+$/, '').toLowerCase()`) for `os === 'windows'`, and `path.posix` (`normalize(p).replace(/\/+$/, '') || '/'`) for POSIX.
   - Update `listCloudNativeSessions` `inScope(cwd)` to use `isRemotePathInside(target.os, target.directory, cwd)` (allowing exact match or descendants inside `target.directory` when `directory` is specified, and matching normalized paths).
   - Update `readCloudNativeSession` (`:156, :160`) to compare `!sameRemotePath(target.os, result.cwd, card.cwd)` instead of raw `!==`.

### 5.3 Fix `CAT3-04` — `host.remove` Channel Storage Check & `host.update` Pool Eviction (`domains/cloud-hosts.ts`, `tunnel.ts`)
1. **`src/main/domains/cloud-hosts.ts:125-139` (`host.remove`)**:
   - Import `isHostReferencedByChannelStorage` from `../channel-storage-transport` (Seat 12) and reject `host.remove` if any channel stores content/files on `hostId`.
2. **`src/main/domains/cloud-hosts.ts:115-124` (`host.update`) & `src/main/tunnel.ts`**:
   - Export `closeRemoteForHost(hostId: string, hostSpec?: Partial<RemoteTarget>)` from `tunnel.ts` that evicts all `connections` and `execPool` entries matching that `hostId` / target key (including `host-files-${id}`, `asset-index-*`, `direct-*`), plus `closeRemoteExecPoolForHost(hostId)` so updated credentials/ports/keys take effect immediately.

### 5.4 Fix `CAT3-06`, `CAT3-07`, `CAT3-11`, `CAT3-12`, `CAT3-13`, `CAT3-15`
1. **`CAT3-06` (`src/main/tunnel.ts:484-491`)**:
   - In `resolveEmployeeWorkspace`, update the re-rooting condition to catch cross-drive Windows paths as well:
     ```ts
     const escapesBase = rel === '..' || rel.startsWith('../') || paths.isAbsolute(rel)
     if (!generated && paths.isAbsolute(requested) && escapesBase) { ... }
     ```
2. **`CAT3-07` & `CAT3-15` (`src/main/employee-workspace-removal.ts:22-38`)**:
   - For remote removal:
     - Re-root `remoteConfig.remote.directory` to `card.cwd` and pass `{ path: '.', protectedPaths, preview, allowRoot: true }` when `card.cwd` is a valid non-root workspace (not OS root, not `remoteRoot` if shared? Wait: if `card.cwd === remoteRoot` and it is NOT in `protectedPaths` and NOT OS root/homedir, `allowRoot: true` allows removing the employee's own directory while `protectedPaths` protects other employees/hosts; even better, check `remoteProtectedPaths` includes `centralizedWorkspaces` / `remoteRoot` ONLY if another employee uses `remoteRoot` directly, or check ancestor containment!).
     - Ensure `protectedPaths` includes cloud hosts' `defaultDirectory` / group storage directories on the same host so deleting an ancestor directory of a protected workspace is always blocked.
   - For local removal: canonicalize `protectedPaths` and reject if `directory === p` OR `isInside(directory, p, { realpath: true })` (preventing ancestor deletion of protected directories!).
3. **`CAT3-11` (`src/main/tunnel.ts:110-152,744-797`)**:
   - In `RemoteFiles` `rl.on('line', ...)`: move `this.consecutiveTimeouts = 0` **after** `const pending = this.pending.get(reply.id); if (!pending) return` so late replies to already-timed-out requests do NOT reset the circuit breaker.
   - In `openTunnelTools`: track the last observed `cwd` from `execute` tool results and pass `{ initialCwd }` (or `cd` / `Set-Location` on reconnect) when spawning a replacement `RemoteFiles` client after abort/reconnect.
4. **`CAT3-12` (`src/main/uploads.ts:90-94`)**:
   - In `downloadChunk(target, offset, modifiedAt)`: when `modifiedAt !== undefined` and `offset >= 0`, call `copy-read` directly (`call('download', target, 'copy-read', { path: target.path, offset, length: CHUNK })`) without a redundant pre-chunk `downloadInfo(target)` RPC! (Final `saveDownload` integrity check at line 104 already verifies `modifiedAt`, `bytes`, and `version` after all chunks finish).
5. **`CAT3-13` (`codex-executor.ts`, `remote-agent-process.ts`)**:
   - Wrap `openCodexExecutor` `server.on('connection', ...)` spawn + `stdin.write` in `try/catch` that logs `lastError` and closes `socket` cleanly (`1011`) on failure.
   - Add `windowsHide: true` to all `spawn(...)` calls in `remote-agent-process.ts` (lines 12, 31, 39, 47, 63).
6. **`CAT3-15` (`cloud-hosts.ts`, `windows-askpass.ts`)**:
   - In `cloud-hosts.ts:55` (`removeCloudHost`): delete all `askpass-${id}-*.exe` and `askpass-${id}-*.exe.json` files in `directory` alongside `askpass-${id}.py`.
   - In `windows-askpass.ts:23-27`: handle `EEXIST` race on `copyFileSync(..., COPYFILE_EXCL)` cleanly, and always write/refresh `config` (`atomicJson`) when its contents (`endpoint`, `tokenFile`, `hostId`) differ from the desired JSON.

---

## 6. Verification Plan

1. **Existing Cross-Cloud & Tunnel Tests** (read-only):
   ```sh
   npm run typecheck
   npm run build
   node test/cloud-hosts-test.mjs
   node test/cloud-native-worker-test.mjs
   node test/employee-remove-workspace-remote-test.mjs
   node test/remote-terminal-test.mjs
   node test/tunnel-concurrent-remote-files-test.mjs
   node test/transfers-test.mjs
   node test/architecture-boundaries-test.mjs
   ```
2. **Required New Regression Tests** (`test/seat-04-cross-cloud-test.mjs`):
   - `CAT3-01`: `codexControlCwd('/remote/linux/dir', linuxRemote)` returns `APP_HOME`.
   - `CAT3-02`: `readCloudNativeSession` / `listCloudNativeSessions` accept normalized Windows case/slash equivalents and reject parent/sibling paths.
   - `CAT3-04`: `host.remove` rejects a host referenced by channel storage; `host.update` evicts pooled `execPool` / `connections` entries.
   - `CAT3-06`: `resolveEmployeeWorkspace` with `os: 'windows'`, `defaultDirectory: 'C:\\Users\\dev'`, `cwd: 'D:\\repos\\proj'` re-roots cleanly instead of failing.
   - `CAT3-11`: Late JSON-RPC line for an expired ID does NOT reset `consecutiveTimeouts`.
   - `CAT3-12`: `downloadChunk` with `modifiedAt` issues 1 `copy-read` call (not `copy-info` + `copy-read`).
   - `CAT3-15`: `removeCloudHost` cleans up `askpass-<id>-*.exe*` files; `removeEmployeeWorkspace` blocks ancestor directory of another employee's workspace.
