# SEAT-07: Non-Blocking Async Startup, Lock Release & Quit-Race Safety

---

## 1. Seat Identity & Wave
- **Seat**: `07`
- **Title**: Non-Blocking Async Startup, Lock Release & Quit-Race Safety
- **Execution Wave**: **Wave 1** (Independent main-process lifecycle/startup leaf; zero upstream seat dependencies.)
- **Scope Boundary**: Strictly scoped to `Aexus-Bot` (`0.58.1` on `main`). Zero `Aexus-Code` or `Work`/`Build` integration. Do NOT edit `src/main/store.ts` (Seat 08), `src/main/home-migration.ts`, or existing `test/seat-05-persistence-atomic-test.mjs` / `test/seat-06-r2-group-delivery-crash-test.mjs`.

---

## 2. Assigned Audit Findings

| Finding ID | Origin | Severity | Title | Exact Files, Symbols & Lines | Root Cause |
|---|---|---|---|---|---|
| `R3-PRF-01` (Gap 1) | Round 2 Partial (`SEAT-05` / `SEAT-06`) | **High** | `acquireRuntimeLockAsync()` leaks `runtime.lock` if `probeExistingSocketAsync()` throws/rejects | `src/main/runtime-lock.ts:294-307` (`acquireRuntimeLockAsync`, `probeExistingSocketAsync`:246-263) | Line `298` acquires the file lock via `acquireLockFileCoreSync(homeDir)` returning `{ release }`, then line `300` calls `await probeExistingSocketAsync(socketPath, probeTimeoutMs)` without `try/catch`. Only `socketStatus !== 'inactive'` calls `release()` (lines `301-304`); any thrown/rejected error from `fs.existsSync(socketPath)` or `probeExistingSocketAsync` leaves `runtime.lock` orphaned on disk and registered on `process.once('exit', release)` until process exit. |
| `R3-PRF-01` (Gap 2) | Round 2 Partial (`SEAT-05` / `SEAT-06`) | **High** | `runtime.ts:156` STILL calls blocking `acquireRuntimeLock()` (`spawnSync`) during Core & Electron startup | `src/main/runtime.ts:36,154-156` (`startRuntime`); `src/main/runtime-lock.ts:266-291`; `src/main/daemon.ts:1,12`; `src/main/index.ts:16,205,224` | Round 2 added `acquireRuntimeLockAsync()` in `runtime-lock.ts` (`294-307`) but left `startRuntime()` (`runtime.ts:156`), `daemon.ts:12`, and `index.ts:224` calling synchronous `acquireRuntimeLock()` which forks a `spawnSync(process.execPath, ...)` Node/Electron child process (up to 2,000 ms timeout) when an existing socket file is present. |
| `R3-PRF-01` (Gap 3) | Round 2 Net-New (`R3` Design) | **High** | Async startup vs quit race in `index.ts` (and `daemon.ts`) leaks runtime/lock/windows when quit begins mid-`await` | `src/main/index.ts:51,205,207-282,290-371` (`stoppingHost`, `preparingQuit`, `quitting`, `stop`, `app.whenReady`, `before-quit`); `src/main/daemon.ts:5-19` (`stopping`, `shutdown`, `main`) | Switching `index.ts:224` and `daemon.ts:12` to `await startRuntimeAsync(...)` introduces an async suspension point between entering startup and assigning `stop` / `stopRuntime`. If `before-quit` (`preparingQuit = true`) or `quitCompletely()`/`SIGTERM` (`stoppingHost = true`) fires in `index.ts` (or `shutdown()` sets `stopping = true` in `daemon.ts`) while `startRuntimeAsync()` is awaiting `acquireRuntimeLockAsync()`, `stop` is still `undefined` during teardown; once `startRuntimeAsync()` resolves, assigning `stop = stopFn` and creating windows leaks a live Core runtime, socket server, and `BrowserWindow`. |

---

## 3. Disjoint File Ownership

### Writable Files (Exclusive to Seat 07 — 4 existing + 1 new test)
- `src/main/runtime-lock.ts` (currently 307 LOC)
- `src/main/runtime.ts` (currently 498 LOC)
- `src/main/daemon.ts` (currently 25 LOC)
- `src/main/index.ts` (currently 376 LOC)
- `test/seat-r3-07-async-startup-test.mjs` **(new)**

### Forbidden Neighbor Files (Do NOT Modify)
- `src/main/store.ts` and `src/main/store-*.ts` (Seat 08)
- `src/main/home-migration.ts`, `src/main/server.ts`, `src/main/electron/ipc.ts`
- Existing `test/seat-05-persistence-atomic-test.mjs`, `test/seat-06-r2-group-delivery-crash-test.mjs`, `test/seat-02-r2-plugin-sandbox-test.mjs`, `test/seat-03-r2-electron-ipc-path-guard-test.mjs` (read-only; must continue passing unchanged because `startRuntime()` remains synchronously exported)

---

## 4. Cross-Seat Interface Contracts

### Outbound Contracts (`SPEC.md` §5.3 — Frozen)
1. **`src/main/runtime-lock.ts`**:
   ```ts
   export type RuntimeLockOptions = {
     homeDir?: string
     socketPath?: string
     probeTimeoutMs?: number
   }
   export function acquireRuntimeLock(options?: RuntimeLockOptions): () => void
   export async function acquireRuntimeLockAsync(options?: RuntimeLockOptions): Promise<() => void>
   ```
   - `acquireRuntimeLockAsync()` MUST wrap `fs.existsSync(socketPath)` + `await probeExistingSocketAsync(socketPath, probeTimeoutMs)` in `try { ... } catch (err) { release(); throw err }` so `runtime.lock` is never leaked if probing throws or rejects.
   - Synchronous `acquireRuntimeLock()` keeps its exact signature and behavior (also wrapping its post-acquire socket probe in `try/catch` calling `release()`).
2. **`src/main/runtime.ts`**:
   ```ts
   export type StartRuntimeOptions = { releaseLock?: () => void }
   export type StopRuntime = (saved?: () => void) => Promise<void>
   export function startRuntime(
     notify?: (channel: string, payload: any) => void,
     options?: StartRuntimeOptions,
   ): StopRuntime
   export async function startRuntimeAsync(
     notify?: (channel: string, payload: any) => void,
   ): Promise<StopRuntime>
   export function wakeRuntime(): void
   export function sessionPatchSignature(summary: ReturnType<typeof sessionSnapshot>): string
   export function mergeStoreChangesLossless(earlier: StoreChanges, later: StoreChanges): StoreChanges
   ```
   - `startRuntime()` preserves its exact synchronous behavior for existing callers/tests (`test/seat-01`, `test/seat-02`, `test/seat-03`, `test/seat-04`, `test/seat-06`, `test/chats-native-protocol-test.mjs`): when `options?.releaseLock` is omitted, it calls `acquireRuntimeLock()` synchronously.
   - `startRuntimeAsync()` performs `ensureHomeMigrated()` before `await acquireRuntimeLockAsync()` (preserving migration-before-lock ordering), passes `{ releaseLock }` into `startRuntime(notify, { releaseLock })`, and calls `releaseLock()` in `catch` if `startRuntime(...)` throws synchronously.

### Inbound Dependencies
- None from other Round 3 seats (`runtime-lock.ts` depends only on `node:*` and `../shared/protocol`; `runtime.ts` imports `readStoreReadOnly`, `onStoreChange`, `migrateEmployeePermissionDefaults` from `./store` whose exports are preserved by Seat 08).

---

## 5. Implementation Design & Edge-Case Handling

### 5.1 Lock Release Guard in `src/main/runtime-lock.ts` (`lines 266-307`)
1. In `acquireRuntimeLockAsync(options?: RuntimeLockOptions)` (`lines 294-307`):
   ```ts
   export async function acquireRuntimeLockAsync(options?: RuntimeLockOptions): Promise<() => void> {
     const homeDir = options?.homeDir ?? APP_HOME
     const socketPath = options?.socketPath ?? SOCKET_PATH
     const probeTimeoutMs = options?.probeTimeoutMs ?? 500
     const { release } = acquireLockFileCoreSync(homeDir)
     try {
       if (process.platform !== 'win32' && fs.existsSync(socketPath)) {
         const socketStatus = await probeExistingSocketAsync(socketPath, probeTimeoutMs)
         if (socketStatus !== 'inactive') {
           throw new Error('An existing service owns or is probing this data directory')
         }
       }
     } catch (err) {
       release()
       throw err
     }
     return release
   }
   ```
2. In `acquireRuntimeLock(options?: RuntimeLockOptions)` (`lines 266-291`):
   - Apply the same `try { ... } catch (err) { release(); throw err }` wrapper around the `fs.existsSync(socketPath)` + `spawnSync(...)` check so any unexpected throw (e.g., `EACCES` or `spawnSync` failure) also releases `runtime.lock` deterministically.
3. Edge cases:
   - `release()` in `buildReleaseHandler` (`lines 168-203`) is idempotent (`if (released) return; released = true`) and removes the `process.once('exit', release)` listener when invoked directly, so calling `release()` in `catch` never leaves stale exit listeners or throws.
   - `probeExistingSocketAsync` (`lines 246-263`) clears its `timer` and destroys `socket` in `finish`; if `net.createConnection(socketPath)` throws synchronously (e.g., overlong `sun_path` or invalid type), `new Promise` converts the synchronous throw into a rejection, which is now caught by `try/catch` and triggers `release()`.

### 5.2 `StartRuntimeOptions` & `startRuntimeAsync()` in `src/main/runtime.ts` (`lines 36, 154-497`)
1. Line `36`: update import to `import {acquireRuntimeLock,acquireRuntimeLockAsync} from './runtime-lock'`.
2. Define and export `StartRuntimeOptions` and `StopRuntime`:
   ```ts
   export type StartRuntimeOptions = { releaseLock?: () => void }
   export type StopRuntime = (saved?: () => void) => Promise<void>
   ```
3. Update `startRuntime`:
   ```ts
   export function startRuntime(
     notify: (channel: string, payload: any) => void = () => {},
     options?: StartRuntimeOptions,
   ): StopRuntime {
     ensureHomeMigrated()
     const releaseLock = options?.releaseLock ?? acquireRuntimeLock()
     try {
       // ... existing lines 157-497 returning async (saved?: () => void) => { ... }
     } catch (error) {
       releaseLock()
       throw error
     }
   }
   ```
   - **Why wrap lines `157-497` in `try/catch` inside `startRuntime`?** If any synchronous initialization step (`startChannels()`, `initializeManagement()`, `startServer(...)`, etc.) throws before `startRuntime` returns the `stop` function, `releaseLock()` runs immediately instead of holding `runtime.lock` until process exit.
4. Implement and export `startRuntimeAsync`:
   ```ts
   export async function startRuntimeAsync(
     notify: (channel: string, payload: any) => void = () => {},
   ): Promise<StopRuntime> {
     ensureHomeMigrated()
     const releaseLock = await acquireRuntimeLockAsync()
     try {
       return startRuntime(notify, { releaseLock })
     } catch (error) {
       releaseLock()
       throw error
     }
   }
   ```
   - **Migration Ordering Invariant**: `ensureHomeMigrated()` MUST execute before `acquireRuntimeLockAsync()` because `acquireLockFileCoreSync(homeDir)` executes `fs.mkdirSync(homeDir, { recursive: true, mode: 0o700 })` (`runtime-lock.ts:206`). If `~/.aexus-bot` were created before `ensureHomeMigrated()` ran, `home-migration.ts:351` (`if (fs.existsSync(targetHome))`) would skip moving legacy `~/AgentsCompany`! Calling `ensureHomeMigrated()` before `acquireRuntimeLockAsync()` preserves the exact pre-existing ordering; the second call inside `startRuntime()` is an O(1) no-op once `targetHome` exists with `REBASE_SCHEMA_VERSION === 3` (or `AEXUS_BOT_HOME` is set).

### 5.3 Non-Blocking Daemon Startup & Quit-Race Guard in `src/main/daemon.ts` (`lines 1-25`)
1. Line `1`: replace `import {startRuntime} from './runtime'` with `import {startRuntimeAsync} from './runtime'` (ensuring zero unused imports under `tsconfig.json:13` `noUnusedLocals: true`).
2. Line `11-19`:
   ```ts
   async function main() {
     const stopFn = await startRuntimeAsync()
     if (stopping) {
       await stopFn()
       return
     }
     stopRuntime = stopFn
     console.log(`Aexus Bot CLI service: ${SOCKET_PATH}`)
     if (process.env.AEXUS_BOT_WEB === '1') {
       const { startWebServer } = await import('./web/server')
       if (stopping) return
       web = await startWebServer({ ... })
       if (stopping) {
         await web.close()
         web = undefined
         return
       }
       console.log(`Aexus Bot Web: ${web.url}\nAccess token: run \`agents web token\` locally on the Core host.`)
     }
   }
   ```
   - If `SIGINT` / `SIGTERM` / `aexus-bot:shutdown` triggers `shutdown()` while `startRuntimeAsync()` (or `startWebServer()`) is awaiting, `stopping` is already `true` when the `await` resumes, so `stopFn()` / `web.close()` runs immediately instead of leaving an orphaned server or lockfile.

### 5.4 Non-Blocking Electron Startup & Quit-Race Guard in `src/main/index.ts` (`lines 16, 205, 207-282`)
1. Line `16`: change `import { startRuntime, wakeRuntime } from './runtime'` to `import { startRuntimeAsync, wakeRuntime, type StopRuntime } from './runtime'` (never leave unused `startRuntime` import because `noUnusedLocals: true` will fail `npm run typecheck`).
2. Line `205`: change `let stop: ReturnType<typeof startRuntime> | undefined` to:
   ```ts
   let stop: StopRuntime | undefined
   ```
   Preserving the optional `saved?: () => void` parameter in `StopRuntime` ensures `await stop(saved)` at `index.ts:350` compiles cleanly under `tsc --noEmit` (without `TS2554`).
3. Lines `207-282`: convert `app.whenReady().then(() => { ... })` to `app.whenReady().then(async () => { ... })`:
   - Before `await startRuntimeAsync(...)`, lines `208-223` remain identical (dock hide, menu install, `REMOTE_WEB_URL` early exit, media protocol, visual renderer, `nativeWebHost`).
   - Line `224`:
     ```ts
     const stopFn = await startRuntimeAsync((channel, payload) => {
       // ... existing event forwarding callback lines 225-250
     })
     if (stoppingHost || preparingQuit || quitting) {
       await stopFn()
       return
     }
     stop = stopFn
     ```
   - Also wrap `app.whenReady().then(async () => { ... }).catch((error) => { console.error('App startup failed:', error); stoppingHost = true; app.quit() })` (or handle startup rejection cleanly so an unhandled rejection on lock conflict exits with a clear error rather than hanging).
   - **Why `if (stoppingHost || preparingQuit || quitting)` is critical**: During `await startRuntimeAsync(...)`, `before-quit` (`lines 290-371`) can fire and set `preparingQuit = true` (or `SIGTERM` / `quitCompletely()` sets `stoppingHost = true`). At that moment `stop` is still `undefined`, so `before-quit` skips `await stop(saved)` (`line 350`). Without the post-await guard, `whenReady` would resume, assign `stop = stopFn`, acquire the app suspension blocker (`line 253`), register `powerMonitor` handlers (`lines 270-272`), and call `createWindow()` (`line 275`), leaking the lockfile, Core server, and hidden window. With the guard, `await stopFn(); return` shuts down all started services and releases `runtime.lock` cleanly before any tray/powerMonitor/window setup occurs.
   - Note on `allowBackgroundQuit` (`index.ts:320-322`): while `stop` is `undefined` during `startRuntimeAsync()`, `allowBackgroundQuit` evaluates to `false`, so `before-quit` never mistakenly transitions a still-starting app into background mode.

---

## 6. Verification & New Regression Test Specification

### Canonical Existing Checks (Read-Only)
```sh
npm run typecheck
npm run build
npm run build:server
node test/seat-05-persistence-atomic-test.mjs
node test/seat-06-r2-group-delivery-crash-test.mjs
node test/seat-02-r2-plugin-sandbox-test.mjs
node test/seat-03-r2-electron-ipc-path-guard-test.mjs
```

### New Regression Suite (`test/seat-r3-07-async-startup-test.mjs`)
All tests run in isolated temp `AEXUS_BOT_HOME` and `os.tmpdir()` directories (`rmSync` in `finally`), zero real user state:
1. **`acquireRuntimeLockAsync()` Socket-Probe Throw Cleanup (`R3-PRF-01` Gap 1)**:
   - Bundle `src/main/runtime-lock.ts` with `esbuild`.
   - Test A (live socket): listen on a short `/tmp` Unix socket (`< 104` chars), assert `acquireRuntimeLockAsync` rejects with `/An existing service owns or is probing/`, and verify `runtime.lock` is removed.
   - Test B (unexpected probe throw): pass an invalid/overlong `socketPath` (or stub `net.createConnection` / `fs.existsSync` to throw synchronously during probing when socket exists), assert `acquireRuntimeLockAsync` rejects AND `fs.existsSync(path.join(homeDir, 'runtime.lock')) === false` (lockfile is NOT leaked).
2. **`startRuntimeAsync()` & `StartRuntimeOptions` Non-Blocking Startup (`R3-PRF-01` Gap 2)**:
   - Bundle `src/main/runtime.ts`, `src/main/runtime-lock.ts`, and `src/main/store.ts` in an isolated temp home.
   - Seed an unreachable/stale Unix socket file (unlinked listener or mock) and verify `startRuntimeAsync()` does NOT invoke `child_process.spawnSync` (hook/spy `child_process.spawnSync` inside the test harness to fail if called during `startRuntimeAsync()`), acquires the lock, starts Core, and cleanly shuts down + removes `runtime.lock` on `await stop()`.
   - Verify synchronous `startRuntime(notify, { releaseLock })` uses the injected `releaseLock` without calling `acquireRuntimeLock()`, and calls `releaseLock()` if startup throws.
3. **Daemon Shutdown-During-Startup Race (`daemon.ts`)**:
   - Spawn bundled `daemon.js` (from `npm run build:server` or esbuild temp bundle) in an isolated `AEXUS_BOT_HOME` and immediately send `SIGTERM` / `{ type: 'aexus-bot:shutdown' }` IPC during startup; verify clean exit (`code === 0`), no leaked `runtime.lock`, and no dangling child processes.
4. **Electron `index.ts` `stoppingHost || preparingQuit` Guard Verification**:
   - Static + unit verification of `src/main/index.ts` (and hidden Electron test if available, or mocked `electron` `app`/`BrowserWindow`/`powerMonitor` harness running `src/main/index.ts` bundle with `AEXUS_BOT_HEADLESS=1`): trigger `before-quit` (`preparingQuit = true`) or `SIGTERM` (`stoppingHost = true`) while `startRuntimeAsync()` is pending on a deferred socket probe; verify that once the probe settles, `stopFn()` is immediately awaited, `runtime.lock` is deleted, and `BrowserWindow` is never constructed (`createdWindows === 0`).
