# SEAT-02: Security — Authorization, Approvals, Process Isolation & Governance

---

## 1. Seat Identity & Wave
- **Seat**: `02`
- **Title**: Security: Authorization, Approvals, Process Isolation & Governance
- **Execution Wave**: **Wave 2** (Consumes Seat 03 `fs/path-guard.ts` `resolveSafePath` / `isInside(..., { realpath: true })` and Seat 04 `workspaces.ts` boundaries; enforces security invariants across `authorization.ts`, `shared-helpers.ts`, `workspace-files.ts`, `storage/*`, `team-governance.ts`, `agent-process-isolation.ts`, `host-access.ts`).
- **Scope Boundary**: Strictly scoped to upgrading and fixing `Aexus-Bot` itself; do not introduce external project or cross-product view integrations.

---

## 2. Assigned Audit Findings

| Finding ID | Title | Exact Files, Symbols & Lines | Root Cause |
|---|---|---|---|
| `CAT2-01` (auth/`fileEndpoint`/`workspace-files`) | `Secretary` granted `ui.*` automation & unbounded Core-host local read/write via `fileEndpoint` | `src/main/authorization.ts`:102-130,169; `src/main/domains/shared-helpers.ts` (`fileEndpoint`:158-238, L184-187,223-232); `src/main/domains/workspace-files.ts`:78-97 | `authorization.ts:118-125` only blocks `Secretary` from `question.answer`, `storage.approve`, and `auth.agent-token`, allowing `Secretary` to invoke `ui.*` (`ui.click`, `ui.type`, `ui.drag`, `ui.wheel`, `ui.dom`, `ui.text`, `ui.screenshot`) which execute in the main window under `operatorContext()`. Meanwhile, `fileEndpoint` lets `{ hostId: 'local', path }` (`homedir()`) and `{ local: true, path }` read/write `APP_HOME/control.token`, `credential.key`, `sessions.json`, `applicationRoot()`, and arbitrary Core-host files when called by `Secretary` via `transfer.*`. |
| `CAT2-03` | Unvalidated `approvalId` bypass in `governanceRecycle` | `src/main/team-governance.ts` (`governanceRecycle`:275-383, L361-371) | Line 362 checks `if (!item.safeAutoClean && !args.approvalId)` without calling `findMatchingApproval` or verifying/consuming an approved `StorageApprovalRequest`, allowing any truthy string (`approvalId: "x"`) to bypass human approval and delete `archived-employees` directories. |
| `CAT2-04` | Storage cleanup approval scope/mode/recoverable bypass, TOCTOU double-use, & `storageRestore` symlink traversal | `src/main/storage/approvals.ts` (`findMatchingApproval`:49-61, `executeStorageClean`:288-316); `src/main/storage/self-clean.ts` (`storageMyClean`:136-182, `storageRestore`:197-232) | `findMatchingApproval` validates `domain`, `targetPath`, and `executorEmployeeId` ONLY—ignoring `mode`, `paths`, and `recoverable`. A `once` approval for `cache` + `recoverable: true` can be used to run `empty-dir` + `recoverable: false`. `executeStorageClean` marks `req.status = 'executed'` *after* deletion, allowing concurrent double-execution. `storageRestore` restores `manifest.items[i].originalPath` without verifying parent directories / target are free of symlinks or stay inside allowed workspace roots. |
| `CAT2-07` (`authorization.ts`) | Cloud host credential exposure to `manager` | `src/main/authorization.ts` (`canReadHostCredentials`:36-40) | Lines 38-39 return `true` when `caller?.managementRole === 'manager' && employeeSettings(readStore(), caller).hostId === id`, exposing plaintext SSH passwords/identity files (`host.list --credentials`, `host.credentials`) to any `manager` bound to that host without `hostRights.write`. |
| `CAT2-09` | `sandbox-exec` isolation weaknesses | `src/main/agent-process-isolation.ts` (`employeeProcessOptions`:13-39) | macOS Seatbelt profile grants `(allow file-read* ...)` for the entire filesystem except `APP_HOME` and `workRoot` (exposing `~/.ssh`, Keychains, browser profiles), unrestricted `(allow network-outbound)` (can hit localhost Core/plugin HTTP ports), unconditionally sets `writable = true` for `card.engine === 'claude'` (ignoring `planMode` / read-only `permissionMode`), and checks `sourceRoot.startsWith(card.cwd + path.sep)` lexically without `canonical()`. |
| `CAT2-10` (`host-access.ts`) | Unlocked `hostAccess` revision race | `src/main/host-access.ts` (`hostAccess`:161-236) | `hostAccess` performs read-modify-write on `host-access.json` without an in-process serialization mutex, allowing concurrent calls with the same `expectedRevision` to pass the revision check and clobber each other's grants. |
| `CAT6-12` | `removeEmployees` partial bricking & dead branch in `shared-helpers.ts` | `src/main/domains/shared-helpers.ts`:141-143,284-306 | `removeEmployees` sets `card.deleting = true`, revokes credentials, cancels initializations, and closes live sessions/terminals *before* checking shared native-session references at lines 298-306; throwing there leaves employees permanently bricked with `deleting: true` and revoked credentials. Lines 141-143 also contain an unreachable `kind === 'group'` branch after line 137 already returned for non-`employee:` conversations. |

---

## 3. Disjoint File Ownership

### Writable Files (Exclusive to Seat 02)
- `src/main/authorization.ts`
- `src/main/application-authority.ts`
- `src/main/employee-authority.ts`
- `src/main/agent-access.ts`
- `src/main/agent-process-isolation.ts`
- `src/main/approvals.ts`
- `src/main/request-context.ts`
- `src/main/host-access.ts`
- `src/main/secret-box.ts`
- `src/main/management.ts`
- `src/main/management-activity.ts`
- `src/main/management-bindings.ts`
- `src/main/team-governance.ts`
- `src/main/storage-governance.ts`
- `src/main/storage/approvals.ts`
- `src/main/storage/domain-scan.ts`
- `src/main/storage/guard.ts`
- `src/main/storage/scanner.ts`
- `src/main/storage/self-clean.ts`
- `src/main/domains/shared-helpers.ts`
- `src/main/domains/workspace-files.ts`
- `src/shared/roles.ts`
- `src/shared/management.ts`
- `src/shared/storage-governance.ts`
- **New regression tests**: `test/seat-02-*.mjs`

### Forbidden Neighbor Files (Do NOT Modify)
- `src/main/index.ts`, `src/main/server.ts`, `src/main/fs/path-guard.ts`, `src/main/files.ts`, `src/main/plugins/access.ts` (Seat 03)
- `src/main/workspaces.ts`, `src/main/cloud-hosts.ts`, `src/main/domains/cloud-hosts.ts` (Seat 04)
- `src/main/domains/employees-sessions.ts` (Seat 12)
- Existing `test/*.mjs` files (read-only)

---

## 4. Cross-Seat Interface Contracts

### Inbound Dependencies
1. **Seat 03 (`fs/path-guard.ts`)**: `resolveSafePath(root, rel)` and `isInside(root, candidate, { realpath: true, allowEqual })`.
2. **Seat 04 (`workspaces.ts`)**: `centralizedWorkspacesRoot()`, `employeeWorkspace()`, `localDirectory()`, `executionEmployee()`.

### Outbound Guarantees
1. **`authorization.ts`**:
   - Preserves `Secretary` access to explicit app-admin commands (`messenger.state`, `chat.acknowledge`, `conversation.download-local` per `test/secretary-role-core-test.mjs` and `src/shared/chat-groups.ts`), while blocking `Secretary` from `ui.*` automation (`ui.click`, `ui.type`, `ui.drag`, `ui.wheel`, `ui.dom`, `ui.text`, `ui.screenshot`), `auth.agent-token`, `question.answer`, and `storage.approve`.
   - `allowedCommands()` mirrors the exact same `Secretary` exclusions so CLI/docs/discovery match enforcement.
   - `canReadHostCredentials(id, principal)` returns `isAppAdministrator(principal) || hostRights(id, principal).write`.
2. **`domains/shared-helpers.ts` (`fileEndpoint`) & `domains/workspace-files.ts`**:
   - Blocks `Secretary` (any `principal.kind === 'agent'`) from using `{ hostId: 'local', ... }` or `{ local: true, ... }` to read or write `APP_HOME` internal secrets/state, `applicationRoot()`, or arbitrary host paths outside permitted workspace/shared/download destinations.

---

## 5. Detailed Upgrade & Refactoring Design

### 5.1 Fix `CAT2-01` — `Secretary` `ui.*` Block & `fileEndpoint` Containment (`authorization.ts`, `shared-helpers.ts`, `workspace-files.ts`)
1. **`src/main/authorization.ts`**:
   - Add explicit Secretary block in `authorizeAccess` (lines 118-120) and `allowedCommands` (line 169):
     ```ts
     if (command.startsWith('ui.')) {
       throw Error('Only the real user may run UI automation; Secretary cannot operate desktop/web UI controls')
     }
     ```
   - Keep `conversation.download-local`, `messenger.state`, `chat.acknowledge`, `channel.acknowledge`, `chat.edit`, `transfer.*` (when operating on permitted workspace/group/channel endpoints) intact for `Secretary` per `test/secretary-role-core-test.mjs`.
2. **`src/main/domains/shared-helpers.ts` (`fileEndpoint`) & `src/main/domains/workspace-files.ts`**:
   - Add a `assertSafeHostLocalEndpoint(resolvedPath: string, destination: boolean)` guard applied when `principal.kind === 'agent'` (including `Secretary`) and `ref.hostId === 'local'` or `ref.local === true`:
     - Canonicalize via `realpath` (or parent realpath for non-existent destinations) using Seat 03's `isInside(..., { realpath: true, allowEqual: true })`.
     - **Deny unconditionally** any target inside or equal to:
       - `APP_HOME` (blocking `control.token`, `credential.key`, `sessions.json`, `host-access.json`, `plugin-access.json`, `agent-access/`, `cloud-hosts/`, `storage-approvals.json`, etc.)
       - `applicationRoot()`
       - OS sensitive credential directories (`~/.ssh`, `~/.aws`, `~/.gnupg`, `~/Library/Keychains`, `~/.config/gh`, etc.)
     - For `ref.hostId === 'local'` when `principal.kind === 'agent'`, require `destination === false` AND restrict to `centralizedWorkspacesRoot()` / `sharedDirectory()`, OR reject `{ hostId: 'local' }` for `agent` callers altogether (`if (ref.hostId === 'local' && principal.kind !== 'operator') throw Error('Forbidden: local host filesystem scope is restricted to the user')`).
     - In `workspace-files.ts` (`transfer.download-save`, `transfer.open-local`, `transfer.upload-begin`, `transfer.download-info`, `transfer.download-chunk`), enforce `fileEndpoint` validation before opening/saving any local path (`saveDownload` destination for `Secretary` must also pass `assertSafeLocalDestination(targetPath)` rejecting `APP_HOME`, `applicationRoot()`, and symlinks).

### 5.2 Fix `CAT2-03` — Validate `approvalId` in `governanceRecycle` (`team-governance.ts`)
1. In `src/main/team-governance.ts:358-371`:
   - When `item.safeAutoClean === false`:
     - Require `args.approvalId` to match an approved, unexecuted `StorageApprovalRequest` via `findMatchingApproval` (`domain: 'privateChats'` or `'employees'`, matching `targetPath: item.path`, `mode`, `recoverable: true`, `actorEmployeeId: caller?.id`).
     - If no valid matching approval exists, add to `blockedNeedingApproval` (never delete!).
     - Before deleting `item.path`, transition the matched `StorageApprovalRequest` status to `'executed'` atomically (inside a serialized approval write) and check `resolveSafePath` so dangling symlinks cannot escape `APP_HOME/direct/media`.

### 5.3 Fix `CAT2-04` — Approval Mode/Recoverable Binding, Atomic Consumption & `storageRestore` Guard (`storage/approvals.ts`, `storage/self-clean.ts`)
1. In `src/main/storage/approvals.ts`:
   - Extend `findMatchingApproval(state, options)` options with `mode: StorageCleanupMode`, `recoverable: boolean`, `paths?: string[]`:
     - Require `req.mode === options.mode`.
     - Require `req.recoverable === options.recoverable` (or allow `options.recoverable === true` when `req.recoverable === false`, never vice versa!).
     - If `req.paths?.length` is set, require `options.paths` to be a subset of `req.paths` (canonicalized relative paths).
     - `directoryGrants` only authorize `mode === 'cache'` and `recoverable === true` unless explicitly scoped, never `empty-dir` with `recoverable: false`.
   - In `executeStorageClean` (`approvals.ts:288-316`):
     - Serialize state transitions with a module-level lock (`withApprovalLock`).
     - Transition `req.status` from `'approved'` to `'executing'` (or save `'executed'` immediately upon claiming, rolling back only on pre-execution validation failure) **before** calling `executeCandidatesCleanup` so concurrent requests cannot double-execute the same `once` approval.
2. In `src/main/storage/self-clean.ts`:
   - Pass `mode`, `recoverable`, `paths` into `findMatchingApproval` at line 139, and serialize claim/mark-executed before `executeCandidatesCleanup` at line 164.
   - In `storageRestore` (`self-clean.ts:197-232`):
     - Validate `manifest.domain` and canonicalize `item.originalPath` against `domainRootForPath(manifest.domain, item.originalPath)` via `resolveSafePath` (rejecting `..`, symlinks in any intermediate/target segment, and cross-employee paths via `assertNotOtherEmployeePath` when `!admin`).
     - Reject restoring if `src` is a symlink or escapes `batchDir/items`.

### 5.4 Fix `CAT2-07` (`authorization.ts`), `CAT2-09` (`agent-process-isolation.ts`), `CAT2-10` (`host-access.ts`), `CAT6-12` (`shared-helpers.ts`)
1. **`CAT2-07` (`src/main/authorization.ts:36-40`)**:
   - Remove the `caller?.managementRole === 'manager'` branch from `canReadHostCredentials`. Keep strictly:
     ```ts
     export function canReadHostCredentials(id: string, principal = requestContext().principal) {
       return isAppAdministrator(principal) || hostRights(id, principal).write
     }
     ```
2. **`CAT2-09` (`src/main/agent-process-isolation.ts:13-39`)**:
   - Canonicalize `sourceRoot = canonical(applicationRoot())` and `cwdReal = canonical(card.cwd)` before checking `sourceRoot === cwdReal || sourceRoot.startsWith(cwdReal + path.sep)`.
   - Compute `writable` strictly from `!card.planMode && ['acceptEdits', 'dontAsk', 'bypassPermissions'].includes(card.permissionMode ?? 'default')` (removing unconditional `card.engine === 'claude'`).
   - Tighten Seatbelt `(allow file-read* ...)`: deny user credential/secret paths (`~/.ssh`, `~/.aws`, `~/.gnupg`, `~/Library/Keychains`, `~/Library/Application Support/Google/Chrome`, etc.) in addition to `APP_HOME` and `workRoot`, and restrict `(allow network-outbound)` away from loopback Core/plugin HTTP ports if feasible or document/deny loopback non-CLI ports while keeping CLI Unix socket (`SOCKET_PATH`) and external HTTPS APIs functional (verify against `test/agent-isolation-test.mjs`).
3. **`CAT2-10` (`src/main/host-access.ts:161-236`)**:
   - Wrap `hostAccess` mutations and `grantCreatedHost` in a serialized write helper (`withHostAccessLock`) that re-reads `accessFile()` inside the lock before checking `expectedRevision` and writing atomically.
4. **`CAT6-12` (`src/main/domains/shared-helpers.ts`)**:
   - Remove dead `kind === 'group'` branch at lines 141-143 (`const to: FileLocation = { employee: id, path: '.' }`).
   - In `removeEmployees` (`263-325`): move the `nativeRefsForRemoval` vs `others` shared-ref check (lines 296-306) **BEFORE** setting `card.deleting = true`, revoking credentials, or closing sessions/terminals! If `refs` conflict, throw cleanly with zero side effects.

---

## 6. Verification Plan

1. **Existing Security & Governance Tests** (read-only):
   ```sh
   npm run typecheck
   npm run build
   node test/secretary-role-core-test.mjs
   node test/agent-isolation-test.mjs
   node test/visual-storage-governance-core-test.mjs
   node test/governor-test.mjs
   node test/management-test.mjs
   node test/architecture-boundaries-test.mjs
   ```
2. **Required New Regression Tests** (`test/seat-02-security-test.mjs`):
   - `CAT2-01`: Authenticated `Secretary` calling `ui.screenshot` / `ui.click` / `transfer.download-info` on `{ hostId: 'local', path: '.aexus-bot/control.token' }` or `{ local: true, path: credentialKeyPath }` MUST be rejected; `Secretary` calling `messenger.state`, `chat.acknowledge`, `conversation.download-local` continues to succeed.
   - `CAT2-03`: `governance.recycle({ dryRun: false, approvalId: 'fake-id' })` MUST NOT delete `archived-employees`.
   - `CAT2-04`: `cache`+`recoverable:true` approval rejected when executing `empty-dir` or `recoverable:false`; concurrent `executeStorageClean` allows at most one execution; `storageRestore` rejects symlinked target paths.
   - `CAT2-07`: Bound `manager` without `hostRights.write` cannot read host credentials via `host.credentials` or `host.list`.
   - `CAT2-10`: Concurrent `hostAccess` updates with identical `expectedRevision` serialize cleanly and reject stale revision on the second writer.
   - `CAT6-12`: `removeEmployees` on an employee sharing a native session ref rejects BEFORE setting `deleting: true` or revoking credentials.
