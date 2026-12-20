# SEAT-10: Cross-Cloud Hosts, Tunnel Client, Remote Workspaces & Transfers

---

## 1. Seat Identity & Wave
- **Seat**: `10`
- **Title**: Cross-Cloud Hosts, Tunnel Client, Remote Workspaces & Transfers
- **Execution Wave**: **Wave 2** (Consumes Wave 1 `fs/path-guard.ts` from Seat 03, `secret-box.ts` from Seat 01, `shared-helpers.ts` from Seat 01, `readStoreReadOnly()` from Seat 05, and Python `Modules/Tunnel/*.py` `copy-read` `modifiedAt` contract from Seat 11; consumed by Seat 12 `storage-migration.ts` & Seat 13 `channel-migration.ts` / `conversation-attachments.ts`.)
- **Scope Boundary**: Strictly scoped to `Aexus-Bot` (`0.58.1` on `main`). Preserve `RemoteTarget`, `python()`, `tunnelDirectory()`, `tunnelConfig()` signatures in `src/main/tunnel.ts` and `src/shared/remote.ts`.

---

## 2. Assigned Audit Findings

| Finding ID | Origin | Severity | Title | Exact Files, Symbols & Lines | Root Cause |
|---|---|---|---|---|---|
| `R2-CLD-03` (`windowsTerminal` SSH flags & quoting) | Round 2 High | **High** | `windowsTerminal` drops SSH hardening flags & breaks when `known_hosts` path contains spaces | `src/main/terminal-windows.ts`:21-24 | Omits `-o BatchMode=...`, `-o NumberOfPasswordPrompts=1`, `-o IdentitiesOnly=yes`, and `-o ServerAliveCountMax=2`, causing OpenSSH to hang or exhaust auth attempts across `~/.ssh` keys. Passes `UserKnownHostsFile=<path>` without inner quotes (`UserKnownHostsFile="<path>"`), breaking on spaces in `APP_HOME` or user profile paths. |
| `R2-CLD-03` (`cloudHostFingerprints` crash & IPv6) | Round 2 High | **High** | `cloudHostFingerprints` crashes on malformed `ssh-keyscan` lines, fails bracketed IPv6, & reads `~/.ssh/config` implicitly | `src/main/cloud-hosts.ts`:172-184 | (1) `L182` assumes `line.split(/\s+/)` always has >= 3 tokens; short/error lines make `encoded === undefined` -> `Buffer.from(undefined, 'base64')` throws `TypeError`. (2) Bracketed IPv6 (`[::1]` or `user@[::1]`) is not unbracketed before `ssh-keyscan -- <address>`. (3) When `host.sshConfig` is unset, `ssh -G` implicitly reads `~/.ssh/config` (risking `Match exec` / `ProxyCommand` execution). |
| `R2-SEC-08` (`cloud-hosts.ts` key & file checks) | Round 2 Medium | **Medium** | `cloud-hosts.ts` duplicates `secret-box.ts` key init without `wx` / length checks & reads SSH files without `isFile()`/size check | `src/main/cloud-hosts.ts`:32,48-59 | Duplicates `credential.key` logic from `secret-box.ts` without `flag: 'wx'` or `raw.length >= 28` guard; `cloudHostCredentials` (`L53`) reads `identityFile`/`sshConfig`/`knownHosts` without verifying `statSync().isFile()` and bounded size. |
| `R2-CLD-03` (`uploads.ts` & `transfers.ts`) | Round 2 Medium | **Medium** | `uploads.ts` lacks SHA-256 integrity verification, `saveDownload` lacks `O_NOFOLLOW` / atomic symlink check, & `transfers.ts` breaks on Windows `\` | `src/main/uploads.ts`:59-80,103-131; `src/main/transfers.ts`:124 | (1) `uploadChunk`/`commitUpload` has no per-chunk or whole-file SHA-256 checksum validation. (2) `saveDownload` (`L122-131`) uses `existsSync`/`renameSync`/`linkSync` without `O_NOFOLLOW` or immediate pre-link symlink check. (3) `transfers.ts:124` passes Windows `\` relative paths from `files.ts:122` without normalizing `/` for remote/POSIX targets. |
| `R2-CLD-03` (`employee-workspace-removal.ts` & `tunnel.ts`) | Round 2 Medium | **Medium** | `employee-workspace-removal.ts` omits `homedir()` from ancestor `contains`; `tunnel.ts` misses `~\` on Windows | `src/main/employee-workspace-removal.ts`:188-191; `src/main/tunnel.ts`:25-26 | (1) `employee-workspace-removal.ts` checks `directory === canonicalLocalPath(homedir())` but omits `homedir()` from `contains`, failing to block `/Users` when `APP_HOME` and workspaces live outside `/Users`. (2) `tunnel.ts:25-26` checks `file.startsWith('~/')` inline instead of `expandHomePath` from `cloud-hosts.ts` (missing `~\`). |
| `R2-CLN-08` (`domains/cloud-hosts.ts` & `tunnel.ts` bloat) | Round 2 Low | **Low** | `domains/cloud-hosts.ts` retains redundant channel SQL fallback queries; `tunnel.ts` is 924 LOC | `src/main/domains/cloud-hosts.ts`:40-75; `src/main/tunnel.ts`:1-924 | `domains/cloud-hosts.ts` runs duplicate `channel_storage` queries alongside `isHostReferencedByChannelStorage`; `tunnel.ts` (924 LOC) exceeds 800-LOC target. |
| `R2-PRF-01` (`readStore`) | Round 2 Net-New | **Medium** | 6 mutable `readStore()` callers in Seat 10 files | `src/main/cloud-native.ts` (1), `src/main/domains/cloud-hosts.ts` (4), `src/main/employee-workspace-removal.ts` (1) | Read-only lookups deep-clone `Store`. |

---

## 3. Disjoint File Ownership

### Writable Files (Exclusive to Seat 10 — 16 existing + decomposed module + test)
- `src/main/cloud-hosts.ts`
- `src/main/cloud-native.ts`
- `src/main/domains/cloud-hosts.ts`
- `src/main/employee-workspace-removal.ts`
- `src/main/host-connections.ts`
- `src/main/terminal-output.ts`
- `src/main/terminal-windows.ts`
- `src/main/terminals.ts`
- `src/main/transfers.ts`
- `src/main/tunnel.ts`
- `src/main/uploads.ts`
- `src/main/windows-askpass.ts`
- `src/main/workspaces.ts`
- `src/shared/employee-host.ts`
- `src/shared/remote.ts`
- `src/shared/transfers.ts`
- `src/main/tunnel-files.ts` **(new — extracted remote file RPC & `openTunnelTools` from `tunnel.ts` to keep `tunnel.ts` < 650 LOC)**
- `test/seat-10-r2-cross-cloud-transfers-test.mjs` **(new)**

### Forbidden Neighbor Files (Do NOT Modify)
- `Modules/Tunnel/*.py` (Seat 11)
- `src/main/fs/path-guard.ts` (Seat 03)
- `src/main/secret-box.ts`, `src/main/domains/shared-helpers.ts` (Seat 01)
- `src/main/storage-migration.ts`, `src/main/employees.ts` (Seat 12)
- `src/main/channel-storage-transport.ts` (Seat 16)
- Existing `test/seat-04-cross-cloud-test.mjs` (read-only)

---

## 4. Cross-Seat Interface Contracts

### Inbound Dependencies
1. **Seat 01 (`src/main/secret-box.ts`)**: `readOrCreateVaultKey()`, `decryptSecret()`.
2. **Seat 03 (`src/main/fs/path-guard.ts`)**: `isInside`, `canonicalizePath`, `safeLstat`, `openNoFollowWrite`.
3. **Seat 11 (`Modules/Tunnel/workspace_files.py`)**: `copy-read` returns `{ data, bytes, modifiedAt? }` (Seat 11 adds `modifiedAt` so `uploads.ts:downloadChunk` detects mid-transfer file replacement cleanly).
4. **Seat 16 (`src/main/channel-storage-transport.ts`)**: `isHostReferencedByChannelStorage(hostId)` (sole check needed in `domains/cloud-hosts.ts`).

### Outbound Guarantees
1. **`src/main/tunnel.ts` (Frozen Signature Preservation)**:
   - Re-exports `openTunnelTools`, `remoteFiles`, `closeRemote`, etc. from `src/main/tunnel-files.ts` so all callers (`storage-migration.ts`, `channel-migration.ts`, `uploads.ts`, `domains/cloud-hosts.ts`) keep unchanged imports while `tunnel.ts` drops from 924 LOC to ~550 LOC.
2. **`src/main/uploads.ts`**:
   - `beginUpload`, `uploadChunk`, `commitUpload` stay 100% backward compatible when optional `sha256` fields are omitted, and enforce cryptographic verification whenever `chunkSha256` or `totalSha256` is supplied.

---

## 5. Detailed Upgrade & Refactoring Design

### 5.1 Harden `windowsTerminal` (`src/main/terminal-windows.ts:21-24`)
1. Add missing OpenSSH hardening flags to `args`:
   - `'-o', target.askpass ? 'BatchMode=no' : 'BatchMode=yes'`
   - `'-o', 'NumberOfPasswordPrompts=1'`
   - `'-o', 'IdentitiesOnly=yes'`
   - `'-o', 'ServerAliveCountMax=2'`
   - `'-o', 'UserKnownHostsFile="' + String(target.known_hosts).replace(/"/g, '\\"') + '"'` (inner-quoted so spaces in `APP_HOME` / user paths never split in OpenSSH option parsing).
   - If `!target.ssh_config`, pass `'-F', 'NUL'` (on Windows) or `'-F', '/dev/null'` unless user explicitly configured `sshConfig`, matching `transport.py` isolation.

### 5.2 Harden `cloud-hosts.ts` (`src/main/cloud-hosts.ts:32,48-59,172-184`)
1. **Malform-Safe `ssh-keyscan` & Bracketed IPv6 (`L172-184`)**:
   - Strip surrounding `[` and `]` from IPv6 addresses (e.g., `[::1]` -> `::1`) before passing `-- <address>` to `ssh-keyscan`.
   - Parse each `ssh-keyscan` line defensively: split on `/\s+/`, require `parts.length >= 3 && Boolean(parts[1]) && Boolean(parts[2])`; validate `Buffer.from(parts[2], 'base64').length > 0` inside `try/catch`, skipping comments/warnings/empty lines instead of crashing with `TypeError`.
   - When `host.sshConfig` is unset, pass `['-F', process.platform === 'win32' ? 'NUL' : '/dev/null']` to `ssh -G` so arbitrary `~/.ssh/config` `Match exec` / `ProxyCommand` directives are not executed during host inspection.
2. **Unify Key Management & SSH File Validation (`L32, L48-59`)**:
   - Delegate `credential.key` reading/creation to `readOrCreateVaultKey()` / `decryptSecret()` in `src/main/secret-box.ts` (eliminating duplicate `vaultKey` code and enforcing `flag: 'wx'` + `raw.length >= 28` check).
   - In `cloudHostCredentials` (`L53`), validate `identityFile`/`sshConfig`/`knownHosts` with `lstatSync` (reject directories/devices/FIFOs) and enforce a sensible max file size (e.g., `<= 2 MiB`) before `readFileSync`.

### 5.3 Harden `uploads.ts` & `transfers.ts` (`src/main/uploads.ts`, `src/main/transfers.ts`)
1. **Chunk & Payload SHA-256 Integrity (`uploads.ts:59-80`)**:
   - Add `hash: createHash('sha256')` on `Upload` state updated incrementally on each `uploadChunk`.
   - Support optional `chunkSha256` on `uploadChunk(id, offset, data, chunkSha256?)` and optional `expectedSha256` on `commitUpload(id, expectedSha256?)`; fail and abort upload on mismatch, and return `sha256` digest on completion.
2. **`saveDownload` Symlink & `O_NOFOLLOW` Hardening (`uploads.ts:120-131`)**:
   - Stage with `openNoFollowWrite(stage, { mode: 0o600, exclusive: true })` (Seat 03 `path-guard.ts`), verify `safeLstat(destination)` is not a symlink immediately before `renameSync`/`linkSync` (rejecting symlink targets even with `overwrite: true` unless unlinked safely? Better: refuse overwriting an existing symlink `throw Error('Refusing to overwrite symbolic link')`).
3. **Cross-OS Path Normalization (`transfers.ts:124`)**:
   - Normalize `e.path` separators (`e.path.replace(/\\/g, '/')`) when constructing target subpaths across local Windows Core <-> remote POSIX endpoints.

### 5.4 Fix `employee-workspace-removal.ts`, `tunnel.ts` & Cleanliness
1. **`employee-workspace-removal.ts:188-191`**:
   - Add `homedir()` to the ancestor `contains` check (`[APP_HOME, homedir(), applicationRoot(), ...].some(contains)`) so any ancestor of `os.homedir()` (e.g., `/Users`) is always rejected even if `APP_HOME` is relocated outside `homedir()`.
2. **`tunnel.ts:25-26` & Extraction (`tunnel-files.ts`)**:
   - Replace inline `file.startsWith('~/')` with `expandHomePath` imported from `cloud-hosts.ts` (supporting `~\` on Windows).
   - Extract remote file RPC (`remoteFiles`, `closeRemote`, `openTunnelTools`) into `src/main/tunnel-files.ts` and re-export from `tunnel.ts` (reducing `tunnel.ts` from 924 LOC to ~550 LOC with 0 cycles).
3. **`domains/cloud-hosts.ts:40-75`**:
   - Remove redundant inline `channel_storage` SQL queries and rely solely on `isHostReferencedByChannelStorage(hostId)` (Seat 16).
   - Migrate all 6 `readStore()` callers in `cloud-native.ts` (1), `domains/cloud-hosts.ts` (4), and `employee-workspace-removal.ts` (1) to `readStoreReadOnly()`.

---

## 6. Verification Plan

1. **Existing Regression Checks** (read-only):
   ```sh
   npm run typecheck
   npm run build
   node test/seat-04-cross-cloud-test.mjs
   node test/architecture-boundaries-test.mjs
   ```
2. **New Regression Suite (`test/seat-10-r2-cross-cloud-transfers-test.mjs`)**:
   - **Test 1 (`R2-CLD-03` `windowsTerminal` SSH Arg Construction)**: Inspect generated `ssh` args for a remote Windows & POSIX target with spaces in `knownHosts` (`C:\Users\My User\.aexus-bot\known_hosts`); assert `BatchMode=yes`, `NumberOfPasswordPrompts=1`, `IdentitiesOnly=yes`, `ServerAliveCountMax=2`, and quoted `UserKnownHostsFile="..."`.
   - **Test 2 (`R2-CLD-03` `cloudHostFingerprints` Malformed Lines & IPv6)**: Mock `ssh-keyscan` returning empty lines, 2-token warning lines, and bracketed `[::1]` target; assert zero unhandled `TypeError` and clean IPv6 unbracketing + `-F /dev/null` passed to `ssh -G` when `sshConfig` is unset.
   - **Test 3 (`R2-CLD-03` `uploads.ts` SHA-256 & `saveDownload` Symlink Rejection)**: Perform chunked upload with matching and mismatching `chunkSha256`/`expectedSha256` (asserting rejection on mismatch); attempt `saveDownload(..., symlinkDest, true)` and assert symlink overwrite is refused.
   - **Test 4 (`R2-CLD-03` `employee-workspace-removal` Ancestor Containment)**: Test `APP_HOME` outside `homedir()` and assert removal targeting `path.dirname(homedir())` is blocked.
   - **Test 5 (`R2-PRF-01` & Decomposition)**: Verify `tunnel.ts` + `tunnel-files.ts` introduce 0 cycles and 0 `readStore()` callers remain across Seat 10 files.
