# Seat 03 — macOS `sandbox-exec` `centralRootReal` Read-Denial Hardening (`R4-SEC-04`)

- **Findings Owned**: `R4-SEC-04` (**MEDIUM**)
- **Execution Mode**: Immediate 1-shot parallel execution.
- **Disjoint File Ownership**:
  - `src/main/agent-process-isolation.ts`
  - `test/seat-r4-03-sandbox-central-root-test.mjs` *(new)*
- **Read-Only Reference**: `docs/upgrade-round4/INTERFACE_CONTRACTS.md §4`

---

## 1. Root Cause & Verified Locations
- `src/main/agent-process-isolation.ts:124-135, 143, 157-162` (`employeeProcessOptions`):
  - `centralRootReal = canonical(centralizedWorkspacesRoot(store))` (`:143`) is excluded from `file-write*` (`:162`), and `workRoot` is added to `deniedReadPaths` when `settings.mode === 'work'` (`:127`), with `(allow file-read* (subpath ${quote(cwdReal)}))` re-allowing the employee's own workspace (`:158`).
  - For standard `build` employees (`settings.mode !== 'work'`), `centralRootReal` is NOT in `deniedReadPaths`, allowing an `accessMode: 'isolated'` build employee to read sibling employees' private/group workspaces under `~/Aexus-bot-workspaces`.

---

## 2. Exact Required Changes
- **`src/main/agent-process-isolation.ts:124-143`**:
  1. Compute `const centralRoot = centralizedWorkspacesRoot(store)` and `const centralRootReal = canonical(centralRoot)` before building `deniedReadPaths`.
  2. Include `path.resolve(centralRoot)` and `centralRootReal` unconditionally in `deniedReadPaths` (alongside `appHome`, `workRoot`, and `SENSITIVE_READ_DENY_REL`).
  3. Keep `(allow file-read* (subpath ${quote(cwdReal)}))` (`:158`) immediately after the deny-all-deniedReadPaths `allow file-read*` rule so macOS SBPL specificity/last-rule semantics continue allowing the employee to read its own `cwdReal` (verify on real `/usr/bin/sandbox-exec`!).
  4. Note: Check if `cwdReal` could equal `centralRootReal` (already guarded or `cwd` is a subdirectory of `centralRoot`); verify own-`cwdReal` read succeeds and sibling-workspace read fails with `EPERM`/`EACCES`!

---

## 3. Verification
1. Write `test/seat-r4-03-sandbox-central-root-test.mjs` proving in an isolated `AEXUS_BOT_HOME` and isolated `AEXUS_BOT_EMPLOYEE_WORKSPACES`:
   - `employeeProcessOptions(empA.id)` generates a `profile` containing `centralRootReal` in `(require-not (subpath ...))` AND `(allow file-read* (subpath "<empA cwdReal>"))`.
   - On macOS (`process.platform === 'darwin'`), running `/usr/bin/sandbox-exec -p <profile> node -e ...` CAN read `path.join(empA.cwd, 'own.txt')` and FAILS (`EPERM` / `EACCES`) when reading `path.join(empB.cwd, 'sibling-secret.txt')`.
2. Run:
   ```sh
   npm run typecheck
   node test/seat-01-r2-authz-governance-test.mjs
   node test/seat-r3-06-isolation-access-test.mjs
   node test/seat-r4-03-sandbox-central-root-test.mjs
   ```
