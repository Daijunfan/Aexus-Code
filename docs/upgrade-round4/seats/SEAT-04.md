# Seat 04 — `electron-host-fetch.ts` Debugger `tapQueue` Teardown Safety (`R4-REL-01`)

- **Findings Owned**: `R4-REL-01` (**HIGH**)
- **Execution Mode**: Immediate 1-shot parallel execution.
- **Disjoint File Ownership**:
  - `src/main/bot-bridge/electron-host-fetch.ts`
  - `test/seat-r4-04-tap-teardown-test.mjs` *(new)*
- **Read-Only Reference**: `docs/upgrade-round4/INTERFACE_CONTRACTS.md §4`, `src/main/bot-bridge/electron-host-debugger.ts`

---

## 1. Root Cause & Verified Locations
- `src/main/bot-bridge/electron-host-fetch.ts:448-475` (`installNetworkTap`):
  - Setup (`:411-455`) properly uses `sendDebuggerCommandWithTimeout` and `executeJsWithGuard(wc, ..., { timeoutMs: 5000 })`.
  - However, error recovery at `:450` and the `removeTap` teardown (`:458-475`) inside `enqueueTapOp(entry, async () => { ... })` call raw unbounded `await wc.executeJavaScript('window.__aexusNetStreamTapActive = false', true)` (`:467`) and raw unbounded `await wc.debugger.sendCommand('Network.disable')` (`:450`, `:470`).
  - If the WebContents renderer hangs, navigates, or crashes (`render-process-gone`) mid-teardown, those promises can hang forever, permanently wedging `entry.tapQueue` (`enqueueTapOp` chains `entry.tapQueue.catch(() => {}).then(work)`) and blocking all future `installNetworkTap` sends on that view.

---

## 2. Exact Required Changes
- **`src/main/bot-bridge/electron-host-fetch.ts:448-475`**:
  1. At `:450` (catch cleanup): replace raw `wc.debugger.sendCommand('Network.disable')` with `if (!wc.isDestroyed() && entry.debuggerAttached && wc.debugger.isAttached()) { await sendDebuggerCommandWithTimeout(wc, 'Network.disable', undefined, 3000).catch(() => {}) }`.
  2. In `removeTap` (`:462-475`):
     - Replace `:467` with `await executeJsWithGuard(wc, 'window.__aexusNetStreamTapActive = false', { timeoutMs: 2000 }).catch(() => {})`.
     - Replace `:468-471` with `if (!wc.isDestroyed() && entry.networkEnabled && entry.debuggerAttached && wc.debugger.isAttached()) { entry.networkEnabled = false; await sendDebuggerCommandWithTimeout(wc, 'Network.disable', undefined, 3000).catch(() => {}) } else { entry.networkEnabled = false }`.
     - Wrap cleanup body in `try { ... } finally { maybeReleaseDebugger(entry) }` so `maybeReleaseDebugger(entry)` ALWAYS runs even on unexpected errors.

---

## 3. Verification
1. Write `test/seat-r4-04-tap-teardown-test.mjs` proving with a stubbed `WebContents`:
   - When `wc.executeJavaScript` or `wc.debugger.sendCommand('Network.disable')` returns a never-settling promise (simulating a frozen/crashed WebContents), `removeTap()` settles cleanly within timeout (`<= 4s` / bounded) and does NOT wedge `entry.tapQueue` — a subsequent `installNetworkTap()` on the same `entry` still executes and succeeds, and `maybeReleaseDebugger` is invoked.
   - Error rollback on initial `installNetworkTap` failure also uses bounded `Network.disable` and releases debugger.
2. Run:
   ```sh
   npm run typecheck
   npm run build
   node test/seat-20-electron-host-and-native-bots-test.mjs
   node test/seat-r4-04-tap-teardown-test.mjs
   ```
