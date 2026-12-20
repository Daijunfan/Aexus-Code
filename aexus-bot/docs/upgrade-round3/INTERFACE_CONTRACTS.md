# Cross-Seat Interface Contracts & Architectural Boundaries (Round 3)

Every cross-seat interaction across **Round 3 Seats `01`–`17`** MUST conform to the exact frozen contracts below. Never modify an exported contract owned by another seat without keeping its published signature and invariants intact.

---

## §1. Global Architecture & Zero-Cycle Rules (`Seats 01–17`)

1. **Zero Runtime Cycles**: Static TypeScript runtime import/export graph across `src/` MUST maintain **0 cycles** (`cycles: []` verified by `node test/architecture-boundaries-test.mjs`).
2. **Barrel & Export Preservation**: All newly extracted submodules (`news-events-*.ts`, `store-*.ts`, `codex-native-*.ts`, `providers-*.ts`, `chats/store-*.ts`, `chats/board/*`, `library/*`, `group/*`, `chat/*`, `chats/webai/*`, `bots/*`, `command-palette/*`) MUST preserve every existing public named export from their parent entry/barrel module.
3. **Strict `noUnusedLocals` Parity**: Every refactored TS/TSX file MUST pass `tsconfig.json:13` (`"noUnusedLocals": true`) and `npm run typecheck`.
4. **Strict `Aexus-Bot`-Only Scope**: Zero `Aexus-Code`, `Work`, or `Build` integrations; preserve Team, employee, `nativeSessionRefs`, and workspace identities; preserve `src/main/domains/views-ui.ts` (`0.58.1` consolidated navigation model).
5. **CLI-First & Registry Boundary**: `src/shared/api-registry.ts` is strictly read-only across all 17 Round 3 seats; `docs/CHATS_API.md` (**Seat 03**) MUST pass `npm run docs:managers -- --check`.

---

## §2. `TeamViews` Navigation & `HomeView` Props Contract (`Seat 01` → `Seats 12–17`, `Seat 16`)

- **Owner**: `Seat 01` (`src/renderer/src/components/TeamViews.tsx`)
- **Consumers**: All Wave 2 Renderer E2E suites (`Seats 12–17`), `test/fixtures/e2e-harness.mjs:584`
- **Frozen `TeamViews` Contract**:
  ```tsx
  <nav
    ref={navRef}
    className="company-navigation"
    data-active-view={activeMode}
    data-pill-nav="true"
    ...
  >
    <span ref={pillRef} className="nav-active-pill" aria-hidden="true" />
    {APP_VIEWS.map((mode, index) => (
      <button
        key={mode.id}
        type="button"
        data-view-id={mode.id}
        className={`app-view-button ${mode.id}-view-trigger ${activeMode === mode.id ? 'active' : ''}`}
        ...
      >
  ```
  - MUST consume `usePreferencesSlice()` and `useEmployeesMap()` (`store?: Store` optional fallback only; NEVER call `useStoreSnapshot()`).
  - MUST restore sliding `.nav-active-pill` `ResizeObserver` `useLayoutEffect` (respecting `prefers-reduced-motion` / `pillPositionedRef`) AND `Cmd/Ctrl + 1/2/3` (`APP_VIEWS`) `keydown` `useEffect` (ignoring inputs, `textarea`, `select`, `contenteditable`, IME composition via `isImeComposing`, and open modal dialogs via `hasVisibleModalDialog()`).
  - MUST preserve `isSurfaceNodeActive`, `hasVisibleModalDialog`, and `TeamViews` named exports.
- **Frozen `HomeView.tsx` Contract (`Seat 16`)**:
  - `src/renderer/src/app/AppHosts.tsx:180` (`HomeViewHost`) forwards `ComponentProps<typeof HomeView>` cleanly without modification (`App.tsx:373-380` passes neither `store` nor `sessions`).
  - `Seat 16` removes `_deprecatedStore`, `_deprecatedSessions` (`lines 25-26, 38, 40`) AND the unused `Session, Store` type imports (`line 6`, keeping `StoredSession`) so `tsconfig.json:13` (`noUnusedLocals: true`) passes cleanly.

---

## §3. Non-Blocking Core Startup, Lock Release & Quit-Race Contract (`Seat 07`)

- **Files**: `src/main/runtime-lock.ts`, `src/main/runtime.ts`, `src/main/daemon.ts`, `src/main/index.ts`.
- **Frozen Signatures & Invariants**:
  1. `src/main/runtime-lock.ts:294-307`:
     - `acquireRuntimeLockAsync()` MUST wrap `await probeExistingSocketAsync(socketPath, probeTimeoutMs)` in `try { ... } catch (err) { release(); throw err }` so lock files are never leaked when socket probing fails or throws.
  2. `src/main/runtime.ts`:
     ```ts
     export type StopRuntime = (saved?: () => void) => Promise<void>
     export type StartRuntimeOptions = { releaseLock?: () => void }

     export function startRuntime(
       notify?: (channel: string, payload: any) => void,
       options?: StartRuntimeOptions,
     ): StopRuntime

     export async function startRuntimeAsync(
       notify?: (channel: string, payload: any) => void,
     ): Promise<StopRuntime>
     ```
     - `startRuntime()` preserves its exact synchronous contract (`const releaseLock = options?.releaseLock ?? acquireRuntimeLock()`) and `StopRuntime` signature (`runtime.ts:455`, matching `index.ts:350` `await stop(saved)` without `TS2554`).
     - `startRuntimeAsync()` awaits `acquireRuntimeLockAsync()` first and passes `{ releaseLock }` into `startRuntime(notify, { releaseLock })` inside a `try/catch` that calls `releaseLock()` if synchronous setup throws.
  3. `src/main/daemon.ts:12` & `src/main/index.ts:207,224`:
     - `daemon.ts` awaits `startRuntimeAsync()` instead of calling blocking `startRuntime()`.
     - `index.ts` awaits `startRuntimeAsync(...)` inside `app.whenReady()`; immediately after `const stopFn = await startRuntimeAsync(...)`, it MUST check `if (stoppingHost || preparingQuit) { await stopFn(); return }` before assigning `stop = stopFn` and creating windows, eliminating async startup vs quit leaks.

---

## §4. Plugin Worker Fail-Closed ESM Sandbox & Seatbelt/Access Contract (`Seats 05, 06`)

### 4.1 `plugin-worker.ts` Fail-Closed ESM & Network Sandbox (`Seat 05`)
- **Files**: `src/main/plugins/plugin-worker.ts`, `src/main/plugins/worker-host.ts`.
- **Invariants**:
  1. **Fail Closed**: Check `typeof Module.registerHooks === 'function'`. Whenever `Module.registerHooks` is unavailable, `.mjs` plugin entrypoints and any ESM `import()` MUST throw/reject immediately (NEVER fall back to unrestricted native `import()`).
  2. **Registered `Module.registerHooks({ resolve, load })` Boundary**:
     - `resolve(specifier, context, nextResolve)`:
       - Enforce the exact same security boundary as CJS `Module._load`:
       - Deny network builtins (`node:http`, `node:https`, `node:http2`, `node:net`, `node:tls`, `node:dns`, `node:dns/promises`, `node:dgram`, and unprefixed forms) when `payload.allowNetwork !== true`.
       - Allow only `SAFE_SANDBOX_BUILTINS` (redirecting `fs`, `node:fs`, `fs/promises`, `node:fs/promises`, `process`, `node:process` to custom synthetic URLs such as `aexus-sandbox:fs`, `aexus-sandbox:fs/promises`, `aexus-sandbox:process`).
       - For `file://` URLs, `./`, `../`, or absolute specifiers, resolve the canonical path via `fileURLToPath` + `resolvePluginPackageFile(canonicalPluginRoot, ...)` + `checkLstat`, rejecting any symlink or package-root escape.
     - `load(url, context, nextLoad)`:
       - For `aexus-sandbox:*`, return `{ format: 'module', source: '...', shortCircuit: true }` synthetic ESM wrapper modules whose named & default exports bridge directly to the worker's already-sandboxed `scopedSync`, `scopedPromises`, and `safeProcess` objects (stored via a non-enumerable `Symbol.for('aexus.pluginWorker.sandboxBindings')` slot).
       - Deny `globalThis.fetch` and `globalThis.WebSocket` when `payload.allowNetwork !== true`.

### 4.2 Dynamic `APP_HOME`/`SOCKET_PATH`, Seatbelt `EPERM` Coverage & Access Caps (`Seat 06`)
- **`src/main/agent-process-isolation.ts`**:
  - Resolve `APP_HOME` and `SOCKET_PATH` dynamically inside functions via `resolveAppHome()` / `resolveSocketPath()` (never freeze module-load constants that ignore `AEXUS_BOT_HOME` / `AEXUS_BOT_SOCKET` overrides).
  - Preserve valid macOS SBPL `(deny network-outbound (remote ip "localhost:*"))` (which empirically blocks `localhost`, `127.0.0.1`, `::1`, and `0.0.0.0` with `EPERM`, whereas explicit IP literals like `"127.0.0.1:*"` / `"[::1]:*"` / `"0.0.0.0:*"` are rejected by `sandbox-exec` with `exit=65: host must be * or localhost in network address`), while keeping `SOCKET_PATH` and `runtimeIpcReal` unix-socket rules intact, and add real `sandbox-exec` loopback `EPERM` regression coverage.
- **`src/main/agent-access.ts`**:
  - Resolve `operatorFile`, `directory`, and `registry` dynamically from `process.env.AEXUS_BOT_HOME || APP_HOME`.
  - `CachedOperatorDigest` tracks `filePath: string`; `readOperatorDigest()` MUST invalidate `cachedOperator` whenever `cachedOperator.filePath !== operatorFile`.
- **`src/main/remote-agent-access.ts`**:
  - Cap `parseRemoteArguments` `out` and `error` buffer accumulation at `2 * 1024 * 1024` bytes (`MAX_REMOTE_PARSE_BYTES`); on overflow, call `terminateTree(child, true)` and reject explicitly with an Error.

---

## §5. Chats Board CSS A11y Contract (`Seat 12`)

- **Files**: `src/renderer/src/styles/chats-board.css:7541-7554`, `test/seat-27-chats-board-ui-test.mjs:769-774,887`.
- **Invariants**:
  1. `.chats-view .chats-board-card .chats-board-card-actions > .chats-board-icon-btn:not(.is-danger):not(.is-active)` and `.chats-view .chats-board-card .chats-board-card-actions > .chats-board-menu-wrap:not(:has(.is-active))` MUST NOT use `visibility: hidden` (which strips keyboard `Tab` reachability and breaks non-hover Playwright clicks).
  2. Replace `visibility: hidden` with `opacity: 0` (or `0.35`) and `pointer-events: auto` so keyboard `Tab` reaches the buttons and `:hover` / `:focus-within` / `.is-active` transitions them to `opacity: 1`.
  3. In `test/seat-27-chats-board-ui-test.mjs:769-774`, replace the broken `page.addStyleTag({ url })` fallback (which fails under `file://`) with `page.addStyleTag({ content: cssBody })`, and hover `[data-board-card="web:${cgptId}"]` cleanly if needed before clicking `[data-board-card-expand="web:${cgptId}"]` at line `887`.

---

## §6. Synchronous Relay Profile Discovery Contract (`Seat 10`)

- **Files**: `src/main/chats/profile-sync.ts`, `src/main/chats/relay-auth.ts` (consumed synchronously by `src/main/domains/chats-webview.ts:171,199,356`).
- **Frozen Signatures & Precedence**:
  1. `src/main/chats/profile-sync.ts`:
     - Extract pure `parseChromeLocalStateProfiles(raw: string, targetEmail?: string): DiscoverChromeProfileResult` shared by async `discoverChromeProfile(...)` and a new synchronous helper:
       ```ts
       export function discoverChromeProfileSync(
         chromeUserDataDir: string,
         targetEmail?: string,
       ): DiscoverChromeProfileResult
       ```
  2. `src/main/chats/relay-auth.ts:418-465` (`getProvidersSnapshotImpl` & `getStatusSnapshotImpl` MUST remain synchronous):
     - When `ctx.config.chromeUserDataDir` is non-empty, call `discoverChromeProfileSync(ctx.config.chromeUserDataDir, ctx.config.accountEmail)` and apply explicit precedence:
       - `accountEmail`: `ctx.config.accountEmail.trim() || discovery.matchedEmail || ''`
       - `profileDir`: `(ctx.config.chromeProfile || '').trim() || (discovery.profiles.length > 0 ? discovery.profileDir : '')`
     - When `ctx.config.chromeUserDataDir` is empty, preserve `ctx.config.accountEmail.trim() || ''` and `(ctx.config.chromeProfile || '').trim() || ''`.
