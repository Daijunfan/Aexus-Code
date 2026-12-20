# SEAT-01: Core AuthZ, Approvals, Governance & Secret Box

---

## 1. Seat Identity & Wave
- **Seat**: `01`
- **Title**: Core AuthZ, Approvals, Governance & Secret Box
- **Execution Wave**: **Wave 1** (Foundational security leaf; zero upstream seat runtime dependencies. Consumes frozen Wave-1-referenced `src/main/fs/path-guard.ts` contract defined jointly with Seat 03; consumed by Wave 2 Seats `02`, `04`, `10`, `12`, `13`, `16`, `17`.)
- **Scope Boundary**: Strictly scoped to `Aexus-Bot` (`0.58.1` on `main`). Zero `Aexus-Code` or `Work`/`Build` integration. Do NOT edit `src/shared/api-registry.ts` (owned by Seat 17 in Wave 2).

---

## 2. Assigned Audit Findings

| Finding ID | Origin | Severity | Title | Exact Files, Symbols & Lines | Root Cause |
|---|---|---|---|---|---|
| `CAT2-01` (Gap 2) | Round 1 Partial (`SEAT-02`) | **High** | `assertSafeLocalDestination` denylist misses OS shell/launch persistence paths | `src/main/domains/shared-helpers.ts` (`SENSITIVE_HOME_REL_PATHS`, `assertNotProtectedCoreOrSystemPath`, `assertSafeLocalDestination`:247-267) | Denylist covers 20 entries and leaves `~/.zshrc`, `~/.zshenv`, `~/.zprofile`, `~/.bashrc`, `~/.bash_profile`, `~/.profile`, `~/Library/LaunchAgents`, `~/Library/Application Support`, `~/.vscode`, `~/.cursor`, `~/.ssh/authorized_keys` writable by `Secretary` via `transfer.download-save` / `conversation.download-local`. |
| `CAT2-03` (minor) | Round 1 Partial (`SEAT-02`) | **Medium** | `team-governance.ts` `mode: 'targets'` path matching mismatch | `src/main/team-governance.ts`:430-432; `src/main/storage/approvals.ts` (`pathsSubsetMatches`) | Passes `targetPath: safePath` (`mediaRoot/<empId>`) together with `paths: [path.basename(safePath)]`, while `pathsSubsetMatches` resolves `options.paths` relative to `targetPath` (`mediaRoot/<empId>/<empId>`), failing when a `targets` approval targeted `mediaRoot` directly. |
| `CAT2-04` (Gaps 1–3) | Round 1 Partial (`SEAT-02`) | **High** | `directoryGrants` drops `paths`, `executorEmployeeId` check skips `undefined`, `storageRestore` omits group membership check | `src/main/storage/approvals.ts`:138,149-158,406-418; `src/main/storage/self-clean.ts`:317-410 | (1) `approveStorageClean` saves `directoryGrants` without `paths` and `findMatchingApproval` never checks `paths` on `directoryGrants`, escalating a single-file `mode: 'targets'` grant to directory-wide arbitrary deletion. (2) `executorOk` skips binding whenever `!options.actorEmployeeId`. (3) `storageRestore` checks `manifest.ownerEmployeeId === caller.id` for `groupsAndChannels`, without verifying `caller.id` is still a member of the group (`PERMISSIONS.md:23`). |
| `CAT2-09` (Gaps 1–4) | Round 1 Partial (`SEAT-02`) | **High** | macOS Seatbelt leaves local Core/Bridge/Plugin ports, broad home reads, & own token dir exposed | `src/main/agent-process-isolation.ts`:39-70 (`employeeProcessOptions`) | (1) Line 69 only denies `(remote ip "localhost:5151")`, leaving custom `AEXUS_BOT_WEB_PORT`, `127.0.0.1:19528` (`ExtensionBridgeServer`), `openPluginView`, `openDiscussionMcp`, and `channel-ingress` reachable. (2) Line 59 allows reading `~/.zsh_history`, `~/.gitconfig`, `~/.git-credentials`, `~/Documents`, `~/Desktop`, `~/Library/Messages`, `~/.codex`, `~/.claude`. (3) Line 66 grants `(allow file-write* (subpath runtimeReal))` (`APP_HOME/agent-access/<id>`), letting an isolated employee tamper with its own `token` and `bin/`. (4) Line 44 `sourceRoot.startsWith(cwdReal + path.sep)` breaks when `cwdReal === '/'`. |
| `CAT2-10` (minor) | Round 1 (`SEAT-02`) | **Low** | `host-access.ts` `Atomics.wait(SLEEP_BUFFER, 0, 0, 5)` blocks event loop briefly under lock contention | `src/main/host-access.ts`:16-66 (`withHostAccessFileLockSync`) | Synchronous spin-sleep via `Atomics.wait` inside async RPC handlers stalls the Node event loop under concurrent cross-process contention; stale lock recovery also lacks async backoff option. |
| `R2-SEC-08` (approvals) | Round 2 Net-New | **Medium** | `StorageApprovalRequest` & `directoryGrants` `'expired'` state is never populated or enforced | `src/main/storage/approvals.ts`:129-160,168,272-290,406-418 | `buildApprovalCard` defines `'expired'` (`L168`), yet neither `expiresAt` nor expiry transitions exist; pending/approved `once` requests and `directoryGrants` never expire. |
| `R2-SEC-08` (secret-box) | Round 2 Net-New | **Medium** | `secret-box.ts` lacks `flag: 'wx'` on key creation & ciphertext length validation | `src/main/secret-box.ts`:9-29 (`vaultKey`, `decryptSecret`) | `fs.writeFileSync(keyFile, key, { mode: 0o600 })` (`L13`) races on first creation instead of `'wx'`; `decryptSecret` (`L24-29`) does not verify `raw.length >= 28` or valid 32-byte key length before slicing IV/authTag. |
| `R2-CLEAN-01` | Round 2 Net-New | **Low** | `authorization.ts` dense inline command sets drift from `api-registry.ts` | `src/main/authorization.ts`:100-101,116-119,168 | `USER_ONLY_APIS` and `HUMAN_ONLY_APIS` are inline 2KB sets prone to drift when commands are added; keep explicit centralized tables with invariant test parity against `COMMANDS` (without modifying `api-registry.ts` in Wave 1). |
| `R2-PRF-01` (`readStore`) | Round 2 Net-New | **Medium** | 25 mutable `readStore()` callers remain in Seat 01 owned files | `agent-process-isolation.ts` (3), `authorization.ts` (7), `domains/shared-helpers.ts` (7), `domains/workspace-files.ts` (3), `host-access.ts` (5), `management-activity.ts` (4), `management.ts` (2), `storage/domain-scan.ts` (1), `storage/guard.ts` (3), `storage/self-clean.ts` (5), `team-governance.ts` (3) | Read-only authority, governance, and scan lookups call `readStore()` (which deep-clones the entire Store) instead of `readStoreReadOnly()`. |

---

## 3. Disjoint File Ownership

### Writable Files (Exclusive to Seat 01 — 23 existing + new tests)
- `src/main/agent-process-isolation.ts`
- `src/main/application-authority.ts`
- `src/main/approvals.ts`
- `src/main/authorization.ts`
- `src/main/domains/shared-helpers.ts`
- `src/main/domains/workspace-files.ts`
- `src/main/employee-authority.ts`
- `src/main/host-access.ts`
- `src/main/management-activity.ts`
- `src/main/management-bindings.ts`
- `src/main/management.ts`
- `src/main/request-context.ts`
- `src/main/secret-box.ts`
- `src/main/storage-governance.ts`
- `src/main/storage/approvals.ts`
- `src/main/storage/domain-scan.ts`
- `src/main/storage/guard.ts`
- `src/main/storage/scanner.ts`
- `src/main/storage/self-clean.ts`
- `src/main/team-governance.ts`
- `src/shared/management.ts`
- `src/shared/roles.ts`
- `src/shared/storage-governance.ts`
- `test/seat-01-r2-authz-governance-test.mjs` **(new)**

### Forbidden Neighbor Files (Do NOT Modify)
- `src/shared/api-registry.ts` (Seat 17, Wave 2 — frozen in Wave 1)
- `src/main/fs/path-guard.ts`, `src/main/index.ts`, `src/main/server.ts`, `src/main/files.ts` (Seat 03)
- `src/main/store.ts` (Seat 05)
- `src/main/agent-access.ts`, `src/main/remote-agent-access.ts` (Seat 08)
- `src/main/cloud-hosts.ts`, `src/main/uploads.ts`, `src/main/transfers.ts` (Seat 10)
- `src/main/conversation-attachments.ts` (Seat 13)
- Existing `test/seat-02-security-test.mjs` and `test/seat-01-group-delivery-test.mjs` (read-only)

---

## 4. Cross-Seat Interface Contracts

### Inbound Dependencies
1. **Seat 03 (`src/main/fs/path-guard.ts`) — Intra-Wave-1 Canonical Contract**:
   ```ts
   export type SafeLocalDestinationOptions = {
     appHome?: string
     appRoot?: string
     homeDir?: string
     isOperator?: boolean
     extraDeniedHomeRelPaths?: readonly string[]
   }
   export function isInside(root: string, candidate: string, options?: { allowEqual?: boolean; realpath?: boolean }): boolean
   export function canonicalizePath(target: string, depth?: number): string
   export function resolveSafePath(root: string, rel?: string, options?: { rejectReserved?: boolean }): string
   export function assertSafeLocalDestination(
     targetPath: unknown,
     options?: SafeLocalDestinationOptions,
   ): string
   ```
   - `src/main/domains/shared-helpers.ts` imports `assertSafeLocalDestination` (aliased e.g. `assertSafeLocalDestinationBase`) from `../fs/path-guard` (Seat 03) and wraps/calls it with `{ appHome: APP_HOME, appRoot: applicationRoot(), isOperator: requestContext().principal.kind === 'operator' }` plus `SENSITIVE_HOME_REL_PATHS` / `assertNotProtectedCoreOrSystemPath` so both Seat 10 and Seat 13 work seamlessly.
2. **Seat 05 (`src/main/store.ts`)**:
   - `readStoreReadOnly(): Readonly<Store>` provides frozen snapshots without deep cloning.

### Outbound Guarantees
1. **To Seat 13 (`src/main/conversation-attachments.ts`) & Seat 10 (`src/main/uploads.ts`)**:
   - `export function assertSafeLocalDestination(targetPath: string): void` in `src/main/domains/shared-helpers.ts` remains synchronously callable with unchanged signature and blocks `APP_HOME`, `applicationRoot()`, symlinks/dangling symlinks, shell startup files, `LaunchAgents`, and credential dirs.
2. **To Seat 08 (`src/main/exec.ts`, `src/main/codex-native.ts`, `src/main/engines/claude-options.ts`)**:
   - `export function employeeProcessOptions(employeeId: string): { profile?: string; env: Record<string, string> }` and `spawnEmployeeProcess(...)` remain backward compatible; `env` includes `CODEX_HOME` and `CLAUDE_CONFIG_DIR` pointing inside writable isolated runtime subdirs (`<runtimeReal>/codex`, `<runtimeReal>/claude`) while keeping `<runtimeReal>/token` and `<runtimeReal>/bin` read-only in Seatbelt.
3. **To Seat 10 (`src/main/cloud-hosts.ts`)**:
   - `src/main/secret-box.ts` exports `encryptSecret(plaintext: string): string` and `decryptSecret(encoded: string): string` plus `readOrCreateVaultKey(keyFile?: string): Buffer` so `cloud-hosts.ts` can reuse a single hardened `wx` key initializer.

---

## 5. Detailed Upgrade & Refactoring Design

### 5.1 Harden `assertSafeLocalDestination` & `assertSafeHostLocalEndpoint` (`src/main/domains/shared-helpers.ts`)
1. Expand `SENSITIVE_HOME_REL_PATHS` (`shared-helpers.ts`) to cover all OS persistence, shell, IDE, and credential paths:
   - Existing `.ssh`, `.aws`, `.gnupg`, `.kube`, `.docker`, `.netrc`, `.npmrc`, `.pypirc`, `.config/gh`, `.config/gcloud`, `Library/Keychains`, `Library/Cookies`, `Library/Safari`, `Library/Application Support/Google/Chrome`, `Chromium`, `Firefox`.
   - **Add**: `.zshrc`, `.zshenv`, `.zprofile`, `.zlogin`, `.bashrc`, `.bash_profile`, `.profile`, `.inputrc`, `.gitconfig`, `.git-credentials`, `Library/LaunchAgents`, `Library/LaunchDaemons`, `Library/Preferences`, `Library/Application Support`, `.vscode`, `.cursor`, `.config/autostart`.
2. Also reject writing directly to hidden dotfiles directly under `os.homedir()` (e.g., `dirname(resolved) === canonicalHome && basename(resolved).startsWith('.')`) for non-operator principals (`Secretary`), eliminating shell/config persistence vectors.
3. Keep `assertSafeLocalDestination(targetPath: string): void` in `src/main/domains/shared-helpers.ts` importing `assertSafeLocalDestination` from `../fs/path-guard` (Seat 03) and wrapping/calling it with `{ appHome: APP_HOME, appRoot: applicationRoot(), isOperator: requestContext().principal.kind === 'operator' }` before enforcing `assertNotProtectedCoreOrSystemPath(resolved, { allowReadOnlyAppExports: false })`.
4. Ensure `assertSafeHostLocalEndpoint` (`shared-helpers.ts:217`) uses `readStoreReadOnly()` instead of `readStore()`.

### 5.2 Fix `CAT2-04` & Approval Expiry (`src/main/storage/approvals.ts`, `src/main/storage/self-clean.ts`, `src/main/team-governance.ts`, `src/shared/storage-governance.ts`)
1. **`directoryGrants` `paths` scoping (`storage/approvals.ts:149-158, 406-418`)**:
   - Extend `directoryGrants` record type in `src/shared/storage-governance.ts` with optional `paths?: string[]` and `expiresAt?: number`.
   - When `req.grantScope === 'directory'` and `req.mode === 'targets'`, persist `paths: req.paths ? [...req.paths] : undefined` onto the created `directoryGrant`. If `req.mode === 'targets'` and `!req.paths?.length`, refuse creating a blanket `directoryGrant` (fallback to `'once'`).
   - In `findMatchingApproval` (`L149-158`), when `effectiveMode === 'targets'`, enforce `pathsSubsetMatches(g, gp, canonical, options.paths)` (exact or child subset check against `g.paths`) so a `targets` grant for `['a.log']` can never authorize deletion of `'b.db'`.
2. **Strict `executorEmployeeId` binding (`storage/approvals.ts:138, 152`)**:
   - Change `const executorOk = !req.executorEmployeeId || !options.actorEmployeeId || ...` to:
     `const executorOk = !req.executorEmployeeId || (typeof options.actorEmployeeId === 'string' && req.executorEmployeeId === options.actorEmployeeId)`.
   - Same fix for `g.executorEmployeeId` at `L152`. An operator/system call without `actorEmployeeId` can no longer claim an employee-scoped approval unless explicitly matched.
3. **Approval & Grant TTL Expiry (`R2-SEC-08`)**:
   - Define `PENDING_APPROVAL_TTL_MS = 24 * 60 * 60 * 1000`, `APPROVED_ONCE_TTL_MS = 60 * 60 * 1000`, and `DIRECTORY_GRANT_TTL_MS = 7 * 24 * 60 * 60 * 1000`.
   - Set `expiresAt` on creation (`pending`), update `expiresAt` on `approve` (`once`), and set `expiresAt` on `directoryGrants`.
   - Add `pruneExpiredApprovals(state, now = Date.now()): boolean` called inside `withApprovalLock`, `listStorageApprovals`, `findMatchingApproval`, and `executeStorageCleanUnlocked` to transition expired `pending`/`approved` requests to `status = 'expired'` and skip expired `directoryGrants`.
4. **`team-governance.ts:430-432` `mode: 'targets'` match fix**:
   - When `req.targetPath` is the parent directory (e.g., `mediaRoot`) vs the employee subdirectory (`safePath`), compute `relativePaths = [path.relative(reqPathReal, safePath) || '.']` or pass `targetPath: safePath` only when `req.paths` is empty/matching; verify `findMatchingApproval` succeeds for both `targetPath === safePath` (`paths: undefined`) and `targetPath === mediaRoot` (`paths: [empId]`).
5. **`storageRestore` group membership recheck (`storage/self-clean.ts:317-410`)**:
   - For `manifest.domain === 'groupsAndChannels'` and `!admin && caller`:
     - Extract `groupId` from `manifest.sourceRoot` / `item.originalPath` relative to `domainRootForPath('groupsAndChannels', ...)`, look up the group via `chatGroupsReadOnly()` (or `group-access` helper), and require `group && group.memberIds.includes(caller.id) && !(group.bannedIds ?? []).includes(caller.id)`. Throw `Forbidden: you are no longer a member of this group` if removed or banned.
   - Replace `readStore()` in `storage/self-clean.ts:349` and all other read-only callers in `storage/{domain-scan,guard,self-clean}.ts` with `readStoreReadOnly()`.

### 5.3 Harden macOS Seatbelt Profile (`src/main/agent-process-isolation.ts`)
1. **Fix `cwdReal === '/'` check (`L44`)**:
   - Replace `sourceRoot.startsWith(cwdReal + path.sep)` with `isInside(cwdReal, sourceRoot, { allowEqual: true, realpath: true })` (from `fs/path-guard.ts`), blocking `cwdReal === '/'` cleanly.
2. **Protect `<runtimeReal>/token` & `<runtimeReal>/bin` from self-tampering (`L66`)**:
   - Instead of `(allow file-write* (subpath ${quote(runtimeReal)}))`, grant write access **only** to `(subpath ${quote(path.join(runtimeReal, 'codex'))})` and `(subpath ${quote(path.join(runtimeReal, 'claude'))})` (and explicitly `(deny file-write* (subpath ${quote(path.join(runtimeReal, 'bin'))}))`, `(deny file-write* (literal ${quote(path.join(runtimeReal, 'token'))}))`).
3. **Restrict Sensitive Home Reads (`L53, L59`)**:
   - Expand `SENSITIVE_READ_DENY_REL` to include `.zsh_history`, `.bash_history`, `.lesshst`, `.gitconfig`, `.git-credentials`, `.zshrc`, `.zshenv`, `.bash_profile`, `Documents`, `Desktop`, `Downloads`, `Pictures`, `Movies`, `Library/Messages`, `Library/Mail`, `Library/Calendars`, `Library/Contacts`, `Library/Application Support`, `.codex`, `.claude`, `.cline`, `.config` (except explicitly allowed `cwdReal` and `runtimeReal`).
   - Also keep `workRoot` and `APP_HOME` denied for reads except `path.join(appHomeReal, 'cli')` and `runtimeReal`.
4. **Block All Loopback Ports (`L68-69`)**:
   - Keep `(allow network-outbound (remote ip))` for external internet/LLM APIs, and replace single-port `(deny network-outbound (remote ip "localhost:5151"))` with:
     ```sbpl
     (deny network-outbound (remote ip "localhost:*"))
     (deny network-outbound (remote ip "127.0.0.1:*"))
     (deny network-outbound (remote ip "::1:*"))
     (deny network-outbound (remote ip "[::1]:*"))
     (deny network-outbound (remote ip "0.0.0.0:*"))
     ```
     while explicitly permitting only the Unix socket path `SOCKET_PATH` and `/var/run/mDNSResponder` (removing blanket `(remote unix-socket (subpath runtimeReal))` unless needed, or keeping only `SOCKET_PATH` + mDNSResponder). This blocks `ExtensionBridgeServer` (`127.0.0.1:19528`), custom Web ports (`AEXUS_BOT_WEB_PORT`), `openPluginView`, `openDiscussionMcp`, and `channel-ingress`.
5. Migrate all 3 `readStore()` calls in `agent-process-isolation.ts` (`L39, L42, L50`) to `readStoreReadOnly()`.

### 5.4 Harden `secret-box.ts` & `host-access.ts` (`src/main/secret-box.ts`, `src/main/host-access.ts`)
1. In `src/main/secret-box.ts`:
   - Export `readOrCreateVaultKey(targetKeyFile = keyFile): Buffer`: creates parent dir with `0o700`, opens with `fs.openSync(targetKeyFile, 'wx', 0o600)` on creation (catching `EEXIST` and re-reading via `lstatSync` symlink rejection + `readFileSync`), and validates `key.length === 32`.
   - In `decryptSecret(encoded)`: validate `typeof encoded === 'string' && encoded.length > 0`, `raw.length >= 28` (12-byte IV + 16-byte GCM authTag), and reject malformed inputs with a clear `Error('Invalid encrypted secret payload')`.
2. In `src/main/host-access.ts`:
   - Migrate all 5 `readStore()` callers to `readStoreReadOnly()`.
   - Preserve `withHostAccessFileLockSync` (`wx` lockfile + `invalidateCachedJsonFile`), and add an async `withHostAccessFileLock` helper using `setTimeout` backoff (`await new Promise(r => setTimeout(r, 5))`) so async `host.*` callers do not block the main event loop with `Atomics.wait`.

### 5.5 Seat-Wide `readStore()` -> `readStoreReadOnly()` & Cleanliness Pass
Migrate every read-only `readStore()` call in Seat 01's 23 files (`authorization.ts` 7, `agent-process-isolation.ts` 3, `domains/shared-helpers.ts` 7, `domains/workspace-files.ts` 3, `host-access.ts` 5, `management-activity.ts` 4, `management.ts` 2, `storage/domain-scan.ts` 1, `storage/guard.ts` 3, `storage/self-clean.ts` 5, `team-governance.ts` 3). Add an authorization parity test verifying `USER_ONLY_APIS` + `HUMAN_ONLY_APIS` cover every `ui.*`, `storage.approve`, `auth.agent-token`, and `question.answer` command.

---

## 6. Verification Plan

1. **Existing Regression Checks** (read-only):
   ```sh
   npm run typecheck
   npm run build
   node test/seat-02-security-test.mjs
   node test/secretary-role-core-test.mjs
   node test/storage-governance-test.mjs
   node test/architecture-boundaries-test.mjs
   ```
2. **New Regression Suite (`test/seat-01-r2-authz-governance-test.mjs`)**:
   - **Test 1 (`CAT2-01` Shell/LaunchAgent Denylist)**: Verify `assertSafeLocalDestination` rejects `~/.zshrc`, `~/.zshenv`, `~/.bash_profile`, `~/Library/LaunchAgents/com.evil.plist`, and dotfiles in `os.homedir()` for `Secretary` while allowing normal paths in `~/Downloads` or workspaces.
   - **Test 2 (`CAT2-04` `directoryGrants` `paths` & `executorEmployeeId`)**: Approve `mode: 'targets', paths: ['a.log'], grantScope: 'directory'`; assert `findMatchingApproval` matches `'a.log'` and **rejects** `'b.db'`. Also assert `executorEmployeeId: 'emp-1'` is rejected when `actorEmployeeId` is `undefined`.
   - **Test 3 (`CAT2-04` `storageRestore` Group Membership Recheck)**: Trash a group file as `emp-1`, remove `emp-1` from the group (or ban `emp-1`), and assert `storage.restore` throws `Forbidden`.
   - **Test 4 (`R2-SEC-08` Approval Expiry)**: Advance/backdate `expiresAt` on pending/approved `once` requests and `directoryGrants`, and assert transition to `status: 'expired'` and rejection on `storage.execute-clean`.
   - **Test 5 (`CAT2-09` Real macOS `sandbox-exec` Loopback & Token Tampering)**: On `darwin`, spawn a real `sandbox-exec` child via `employeeProcessOptions(empId)` and verify it (a) cannot connect to a test TCP listener on `127.0.0.1:19528` or custom port `5999`, (b) cannot read `~/.zsh_history` or `~/Documents`, and (c) cannot write to `<runtimeReal>/token` or `<runtimeReal>/bin/evil`, while successfully writing inside `cwd/sub` and `<runtimeReal>/codex`.
   - **Test 6 (`R2-SEC-08` `secret-box.ts`)**: Verify `decryptSecret('')` / short base64 `< 28` bytes throws cleanly and concurrent `readOrCreateVaultKey` initialization leaves a valid 32-byte `0o600` key without race corruption.
   - **Test 7 (`R2-PRF-01`)**: Verify 0 remaining `readStore()` calls across Seat 01 owned files (except intentional write-transaction mutations if any).
