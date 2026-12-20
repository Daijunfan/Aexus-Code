# SEAT-06: Dynamic `APP_HOME`/`SOCKET_PATH`, Seatbelt Loopback Parity & Access Caps

---

## 1. Seat Identity & Wave
- **Seat**: `06`
- **Title**: Dynamic `APP_HOME`/`SOCKET_PATH`, Seatbelt Loopback Parity & Access Caps
- **Execution Wave**: **Wave 1** (Independent security & isolation hardening; zero upstream or downstream seat dependencies.)
- **Scope Boundary**: Strictly scoped to `Aexus-Bot` (`0.58.1` on `main`). ZERO `Aexus-Code`, `Work`, or `Build` integration. Do NOT modify `src/shared/core-paths.ts`, `src/shared/protocol.ts`, `src/main/sessions.ts`, `src/main/codex-native.ts`, or `test/seat-01-r2-authz-governance-test.mjs` / `test/seat-08-r2-codex-isolation-test.mjs`.

---

## 2. Assigned Audit Findings

| Finding ID | Origin | Severity | Title | Exact Files, Symbols & Lines | Root Cause |
|---|---|---|---|---|---|
| `R3-SEC-01` | Round 2 Gap (`SEAT-01`) | **High** | `agent-process-isolation.ts` binds static module-load `APP_HOME` & `SOCKET_PATH` (ignoring `AEXUS_BOT_HOME` overrides) and lacks empirical IPv4/IPv6/unspecified loopback regression coverage | `src/main/agent-process-isolation.ts:7,118-120,135,139-140,163-164` | Line 7 imports static module-load `APP_HOME` and `SOCKET_PATH` from `../shared/protocol`, causing `deniedReadPaths`, `appHomeReal`, and `socketLiterals` (`lines 118,135,139-140`) to ignore post-import `AEXUS_BOT_HOME` overrides. On macOS SBPL, `(deny network-outbound (remote ip "localhost:*"))` (`line 164`) is the ONLY valid loopback host literal (`sandbox-exec` rejects `"127.0.0.1:*"`, `"[::1]:*"`, `"::1:*"`, `"0.0.0.0:*"` with `exit=65: host must be * or localhost in network address`), and `"localhost:*"` already blocks `127.0.0.1`, `localhost`, `::1`, and `0.0.0.0` with `EPERM`; this must be preserved verbatim and verified empirically against all 4 addresses. |
| `R3-SEC-03` (`agent-access.ts`) | Round 2 Gap (`SEAT-08`) | **Medium** | `agent-access.ts` freezes module-load `APP_HOME`/`SOCKET_PATH` & `readOperatorDigest()` lacks `filePath` cache invalidation | `src/main/agent-access.ts:4,11-13,20-60,78-84,127,147,153,172,185-188` | `operatorFile`, `directory`, and `registry` (`lines 11-13`) and `APP_HOME`/`SOCKET_PATH` (`lines 79,172,185,187,188`) are captured once at module load, ignoring dynamic `AEXUS_BOT_HOME` changes; `CachedOperatorDigest` (`lines 20-26`) caches only `(mtimeNs, ctimeNs, size, ino)` without `filePath`, so switching `AEXUS_BOT_HOME` to a home with identical stat metadata or rotating homes could return a stale digest. |
| `R3-SEC-03` (`remote-agent-access.ts`) | Round 2 Gap (`SEAT-08`) | **Medium** | `remote-agent-access.ts` `parseRemoteArguments` accumulates `out` & `error` without byte cap and caches static `SOCKET_PATH` | `src/main/remote-agent-access.ts:12,39-82,109` | `parseRemoteArguments` (`lines 54-62`) concatenates arbitrary `stdout` (`out += value`) and `stderr` (`error += value`) chunks with no memory cap, permitting unbounded memory growth from malicious/runaway child output; `line 109` also uses static `SOCKET_PATH`. |

---

## 3. Disjoint File Ownership

### Writable Files (Exclusive to Seat 06)
- `src/main/agent-process-isolation.ts`
- `src/main/agent-access.ts`
- `src/main/remote-agent-access.ts`
- `test/seat-r3-06-isolation-access-test.mjs` **(new)**

### Forbidden Neighbor Files & Read-Only Rules (Do NOT Modify)
- `src/shared/core-paths.ts`, `src/shared/protocol.ts`, `bin/platform.cjs`
- `src/main/sessions.ts`, `src/main/codex-native.ts`, `src/main/server.ts`, `src/main/web/routes.ts`
- `src/main/domains/shared-helpers.ts`, `src/main/storage/*`
- Existing `test/seat-01-r2-authz-governance-test.mjs` and `test/seat-08-r2-codex-isolation-test.mjs` (read-only)

---

## 4. Cross-Seat Interface Contracts

### Preserved Public APIs & Dynamic Home Resolution (`INTERFACE_CONTRACTS.md` §4)
1. **`src/main/agent-process-isolation.ts`**:
   - Preserves `employeeProcessOptions(employeeId: string): { profile?: string; env: Record<string, string> }` and `spawnEmployeeProcess(...)`.
   - Resolves `appHome` and `socketPath` dynamically per call:
     ```ts
     const resolveAppHome = (): string => process.env.AEXUS_BOT_HOME?.trim() || DEFAULT_APP_HOME
     const resolveSocketPath = (): string => controlEndpoint(resolveAppHome())
     ```
   - Seatbelt profile preserves valid macOS SBPL `(deny network-outbound (remote ip "localhost:*"))` (which in macOS `sandbox-exec` blocks `localhost`, `127.0.0.1`, `::1`, and `0.0.0.0` with `EPERM`; never emit raw IP literals in `(remote ip ...)`) while preserving `(remote unix-socket (path-literal ...))` for `socketPath`, `canonicalSocketPath(socketPath)`, `/var/run/mDNSResponder`, `/private/var/run/mDNSResponder`, and `(remote unix-socket (subpath ${quote(runtimeIpcReal)}))`.
2. **`src/main/agent-access.ts`**:
   - Preserves `initializeAccessChannel`, `authenticate`, `credentialActive`, `agentCredential`, `revokeAgentCredential`, `removeAgentAccessData`, and `agentEnvironment`.
   - Resolves `appHome`, `socketPath`, `operatorFile`, `directory`, and `registry` dynamically on every call from `process.env.AEXUS_BOT_HOME?.trim() || DEFAULT_APP_HOME`.
   - `CachedOperatorDigest` tracks `filePath: string`, and `readOperatorDigest()` MUST invalidate `cachedOperator` whenever `cachedOperator.filePath !== operatorFile`.
3. **`src/main/remote-agent-access.ts`**:
   - Preserves `remoteAgentBin`, `closeRemoteAgentAccess`, `verifyGatewayToken`, `parseRemoteArguments`, `prepareRemoteAgentAccess`, and `prepareRemoteEmployeeDocuments`.
   - `parseRemoteArguments` caps `out` and `error` at `2 * 1024 * 1024` bytes (`MAX_REMOTE_CLI_OUTPUT_BYTES`), calling `terminateTree(child, true)` and rejecting explicitly on overflow.
4. **Read-Only Store Invariant**:
   - All 3 files MUST maintain **0** mutable `readStore()` calls (verified by `seat-01-r2-authz-governance-test.mjs:705` and `seat-08-r2-codex-isolation-test.mjs:634`).

---

## 5. Implementation Design & Edge-Case Handling

### 5.1 Harden `src/main/agent-process-isolation.ts`
1. **Dynamic `APP_HOME` & `SOCKET_PATH` Resolution**:
   - Import `DEFAULT_APP_HOME` from `'../shared/core-paths'` (instead of `APP_HOME, SOCKET_PATH` from `'../shared/protocol'`) and `controlEndpoint` from `'../../bin/platform.cjs'` (matching `src/main/web/routes.ts:12-13` and `src/shared/core-paths.ts:3`).
   - Add helpers:
     ```ts
     const resolveAppHome = (): string => process.env.AEXUS_BOT_HOME?.trim() || DEFAULT_APP_HOME
     const resolveSocketPath = (): string => controlEndpoint(resolveAppHome())
     ```
   - Inside `employeeProcessOptions(employeeId)`:
     - `const appHome = resolveAppHome()`
     - `const socketPath = resolveSocketPath()`
     - Use `appHome` at lines `118-119, 135` and `socketPath` at lines `139-140`.
2. **Preserve Valid macOS SBPL Loopback Rule (`lines 163-165`)**:
   - Keep `(deny network-outbound (remote ip "localhost:*"))` immediately after `(allow network-outbound (remote ip) ${socketClauses})`:
     ```sbpl
     (allow network-outbound (remote ip) ${socketClauses})
     (deny network-outbound (remote ip "localhost:*"))
     ```
   - **Critical macOS `sandbox-exec` constraint**: Do **NOT** emit `"127.0.0.1:*"`, `"[::1]:*"`, `"::1:*"`, or `"0.0.0.0:*"` in `(remote ip ...)` — macOS `sandbox-exec` rejects IP literals in `remote ip` with `exit=65: host must be * or localhost in network address`. In Darwin SBPL, `"localhost:*"` covers all local/loopback interfaces (`127.0.0.1`, `localhost`, `::1`, `0.0.0.0`).
   - Verify empirically on real macOS `sandbox-exec` that:
     - TCP connections to `127.0.0.1:<port>`, `localhost:<port>`, `::1:<port>`, and `0.0.0.0:<port>` all fail with `EPERM`;
     - `resolveSocketPath()` Unix socket IPC (`bin/agents auth whoami`) and `runtimeIpcReal` unix-socket mailbox continue to succeed!

### 5.2 Harden `src/main/agent-access.ts`
1. **Dynamic Path Resolution**:
   - Import `DEFAULT_APP_HOME` from `'../shared/core-paths'` and `controlEndpoint` from `'../../bin/platform.cjs'`.
   - Replace module-level constants `operatorFile`, `directory`, `registry` (`lines 11-13`) with dynamic helpers:
     ```ts
     const resolveAppHome = (): string => process.env.AEXUS_BOT_HOME?.trim() || DEFAULT_APP_HOME
     const resolveSocketPath = (): string => controlEndpoint(resolveAppHome())
     const accessPaths = () => {
       const appHome = resolveAppHome()
       const directory = path.join(appHome, 'agent-access')
       return {
         appHome,
         socketPath: controlEndpoint(appHome),
         operatorFile: path.join(appHome, 'control.token'),
         directory,
         registry: path.join(directory, 'tokens.json'),
       }
     }
     ```
   - Update `readOperatorDigest()`, `tokens()`, `save()`, `initializeAccessChannel()`, `agentCredential()`, `revokeAgentCredential()`, `removeAgentAccessData()`, and `agentEnvironment()` to call `accessPaths()` so changing `process.env.AEXUS_BOT_HOME` at runtime immediately switches all token/socket/CLI paths cleanly.
2. **`CachedOperatorDigest` `filePath` Invalidation (`lines 20-60`)**:
   - Extend `CachedOperatorDigest` with `filePath: string`.
   - In `readOperatorDigest()`:
     ```ts
     const { operatorFile } = accessPaths()
     const st = fs.statSync(operatorFile, { bigint: true })
     if (
       cachedOperator &&
       cachedOperator.filePath === operatorFile &&
       cachedOperator.mtimeNs === st.mtimeNs &&
       cachedOperator.ctimeNs === st.ctimeNs &&
       cachedOperator.size === st.size &&
       cachedOperator.ino === st.ino
     ) {
       return cachedOperator.digest
     }
     ```
   - Store `filePath: operatorFile` when populating `cachedOperator`, and clear `cachedOperator = undefined` in `initializeAccessChannel()` whenever a new `control.token` is created.

### 5.3 Harden `src/main/remote-agent-access.ts`
1. **Dynamic `SOCKET_PATH` (`lines 12, 109`)**:
   - Replace static `SOCKET_PATH` import with `DEFAULT_APP_HOME` from `'../shared/core-paths'` + `controlEndpoint` from `'../../bin/platform.cjs'`, connecting `net.connect(controlEndpoint(process.env.AEXUS_BOT_HOME?.trim() || DEFAULT_APP_HOME))` in `prepareRemoteAgentAccess`.
2. **2 MiB Buffer Cap + `terminateTree` in `parseRemoteArguments` (`lines 39-82`)**:
   - Define `const MAX_REMOTE_CLI_OUTPUT_BYTES = 2 * 1024 * 1024`.
   - Collect `outChunks: Buffer[] = []`, `errChunks: Buffer[] = []`, `outBytes = 0`, `errBytes = 0`, and a `settled = false` guard (`finish(fn)` that clears `timer` and prevents double-settlement).
   - On `child.stdout.on('data', (chunk: Buffer | string) => ...)`:
     - Convert chunk size via `Buffer.isBuffer(chunk) ? chunk.length : Buffer.byteLength(chunk)`.
     - Increment `outBytes`; if `outBytes > MAX_REMOTE_CLI_OUTPUT_BYTES`:
       - `terminateTree(child, true)`
       - `finish(() => reject(Error('Remote CLI stdout exceeded 2 MiB limit')))`
       - Return early without pushing further chunks.
   - Apply the exact same `errBytes > MAX_REMOTE_CLI_OUTPUT_BYTES` check on `child.stderr.on('data', ...)`, calling `terminateTree(child, true)` and rejecting with `Error('Remote CLI stderr exceeded 2 MiB limit')`.
   - On `close`, join `Buffer.concat(outChunks).toString('utf8')` and `Buffer.concat(errChunks).toString('utf8')` inside `if (settled) return`.

---

## 6. Verification & New Regression Test Specification

1. **Typecheck & Existing Isolation / AuthZ Suites**:
   ```sh
   npm run typecheck
   npm run build
   node test/seat-01-r2-authz-governance-test.mjs
   node test/seat-08-r2-codex-isolation-test.mjs
   ```
2. **New Regression Suite (`test/seat-r3-06-isolation-access-test.mjs`)**:
   Run in isolated temp `AEXUS_BOT_HOME` directories (cleaned in `finally`), 0 real model calls:
   - **Test 1 (`R3-SEC-01` Dynamic `AEXUS_BOT_HOME` & `SOCKET_PATH`)**: Import `agent-process-isolation.ts` BEFORE setting `process.env.AEXUS_BOT_HOME`, then switch `process.env.AEXUS_BOT_HOME` between `homeA` and `homeB` in the same process; verify `employeeProcessOptions(empId)` generates profiles referencing `homeB` (`appHomeReal`, `socketPath`, `CODEX_HOME`, `AEXUS_BOT_HOME`), NOT stale `homeA` or `~/.aexus-bot`.
   - **Test 2 (`R3-SEC-01` Real macOS `sandbox-exec` Loopback & Unix IPC)**: On `darwin`, spawn `spawnEmployeeProcess` and verify via real `sandbox-exec` that TCP connections to `127.0.0.1:<port>`, `localhost:<port>`, `::1:<port>`, and `0.0.0.0:<port>` all fail with `EPERM` (and `sandbox-exec` exits `0` without `exit=65` SBPL syntax errors), while Unix socket IPC to `resolveSocketPath()` (`bin/agents auth whoami`) succeeds.
   - **Test 3 (`R3-SEC-03` `agent-access.ts` Dynamic Home & `filePath` Cache Invalidation)**: Import `agent-access.ts` under `homeA`, authenticate `tokenA`, switch `process.env.AEXUS_BOT_HOME = homeB` (with a distinct `control.token` `tokenB`), and verify `authenticate(tokenA)` immediately rejects while `authenticate(tokenB)` succeeds (even when `homeB/control.token` is created/cached); also verify `agentEnvironment()` reflects `homeB` paths.
   - **Test 4 (`R3-SEC-03` `parseRemoteArguments` 2 MiB Cap + `terminateTree`)**: Verify normal CLI args parse cleanly, and when a child emits > 2 MiB on `stdout` or `stderr` (tested cleanly via a fixture `applicationRoot` or oversized `--files` / error payload, or mocking `bin/agents` inside a temp `AEXUS_BOT_PACKAGE_ROOT` / `applicationRoot` override), `parseRemoteArguments` rejects with `/exceeded 2 MiB limit/` and terminates the child tree promptly without OOM.
   - **Test 5 (Zero `readStore()` Check)**: Verify `agent-process-isolation.ts`, `agent-access.ts`, and `remote-agent-access.ts` have 0 `readStore()` callers.
