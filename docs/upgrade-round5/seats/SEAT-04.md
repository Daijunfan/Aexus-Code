# Seat 04 — Bot Bridge WS Close Crash & CDP Debugger Race (`R5-REL-02`, `R5-REL-05`)

- **Findings Owned**: `R5-REL-02` (**CRITICAL**), `R5-REL-05` (**HIGH**)
- **Execution Mode**: Immediate 1-shot parallel execution.
- **Disjoint File Ownership**:
  - `src/main/bot-bridge/dot-native-watch.ts`
  - `src/main/bot-bridge/electron-host-fetch.ts`
  - `src/main/bot-bridge/electron-host-views.ts`
  - `test/seat-r5-04-bridge-watch-cdp-race-test.mjs` *(new)*
- **Read-Only Reference**: `docs/upgrade-round5/INTERFACE_CONTRACTS.md §1, §3`, `src/main/bot-bridge/electron-host-debugger.ts:81-85`

---

## 1. Root Cause & Verified Locations
1. `src/main/bot-bridge/dot-native-watch.ts:47-56, 250-298` (`R5-REL-02`):
   - `closeSocket` (`:51-52`) calls `sock.removeAllListeners(); sock.close()`. In `ws`, calling `sock.close()` while `readyState === WebSocket.CONNECTING` emits `'error'` (`WebSocket was closed before the connection was established`); with all listeners stripped, Node throws an uncaught `'error'` crash, and removing `once('close')` leaves the `connect()` Promise (`:250`) permanently unsettled.
   - Line `273` invokes `void sendSubscriptions(roomId, (data) => sock.send(data))` with no `.catch()`, causing an unhandled rejection if `sock.send` throws synchronously on a closing socket.
2. `src/main/bot-bridge/electron-host-fetch.ts:411-446` (`installNetworkTap`) & `src/main/bot-bridge/electron-host-views.ts:395-428` (`withTransientFocusEmulation`) (`R5-REL-05`):
   - `installNetworkTap` acquires the debugger via `ensureDebuggerAttached(entry)` (`:415`), then awaits `Network.enable`, `Runtime.enable`, `Runtime.addBinding`, and `injectFetchStreamTap` before adding `tapId` to `entry.taps` (`:446`).
   - Meanwhile `withTransientFocusEmulation` does not hold `entry.focusEmulationHeld` (or `installNetworkTap` does not hold a pending setup reservation), so when `withTransientFocusEmulation` exits its `finally` block (`:424-426`), `maybeReleaseDebugger(entry)` sees `taps.size === 0 && webSockets.size === 0 && focusEmulationHeld === 0` and synchronously detaches `wc.debugger` mid-setup.

---

## 2. Exact Required Changes
1. **`src/main/bot-bridge/dot-native-watch.ts`**:
   - In `closeSocket` / `connect`:
     - Never strip `'error'` and `'close'` listeners before closing a `CONNECTING` socket. Either keep a safe `'error'` no-op listener + invoke `onFail(new Error('Dots WebSocket closed'))` on teardown before `sock.terminate()` / `sock.close()`, or clean up listeners inside a final `close` handler after settling `connect()`.
     - Attach `.catch((err) => { ... })` to `sendSubscriptions` at `:273` (reporting via `options.onError` only when `!loop.isStopped()`).
2. **`src/main/bot-bridge/electron-host-fetch.ts` & `src/main/bot-bridge/electron-host-views.ts`**:
   - Coordinate debugger hold ownership during async setup:
     - In `installNetworkTap` (`electron-host-fetch.ts`), increment a debugger hold (e.g. register `entry.taps.set(tapId, ...)` or a `pendingTapSetup` / `focusEmulationHeld` reservation inside `enqueueTapOp` before `ensureDebuggerAttached` / `Network.enable`, rolling it back cleanly in `catch`/`finally` if setup fails) so `maybeReleaseDebugger(entry)` never detaches while tap setup is in flight.
     - In `withTransientFocusEmulation` (`electron-host-views.ts:395-428`), increment/decrement `entry.focusEmulationHeld` around the emulation section before calling `maybeReleaseDebugger(entry)` in `finally`.

---

## 3. Verification
1. Create `test/seat-r5-04-bridge-watch-cdp-race-test.mjs` testing:
   - Closing `dot-native-watch` while `ws` is in `CONNECTING` state settles cleanly with 0 uncaught `'error'` exceptions and 0 unsettled promises; `sock.send` throwing during `sendSubscriptions` produces 0 unhandled rejections.
   - Concurrent `withTransientFocusEmulation` exiting while `installNetworkTap` is awaiting `Network.enable` / `Runtime.enable` does NOT detach the debugger underneath `installNetworkTap`.
2. Run:
   ```sh
   npm run typecheck
   npm run build
   node test/seat-20-electron-host-and-native-bots-test.mjs
   node test/seat-r4-04-tap-teardown-test.mjs
   node test/seat-r5-04-bridge-watch-cdp-race-test.mjs
   ```
