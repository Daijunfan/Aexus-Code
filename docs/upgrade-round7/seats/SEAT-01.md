# Seat 01 — Embeddable Main-Process Desktop Host & Disposable IPC/Protocol

- **Findings**: `R7-MAIN-01`, `R7-MAIN-02`
- **Exact Writable Files**:
  - `src/main/electron/ipc.ts`
  - `src/main/electron/host.ts` *(new)*
  - `src/main/index.ts`
  - `src/main/ui.ts`
  - `test/seat-r7-01-embedded-main-host-test.mjs` *(new)*
- **Read-Only**: All other source/test/config files — including `src/main/bot-bridge/electron-host.ts`, `src/main/plugins/desktop.ts`, `src/main/server.ts`, `src/main/runtime.ts`, `src/main/file-reveal.ts`, `src/main/external.ts`, `src/main/visual-capture.ts`, `src/main/electron/tray.ts`, `src/main/electron/embed.ts` (Seat 09), and all existing `test/seat-*.mjs`.

---

## 1. Root Cause & Required Changes

### 1.1 `R7-MAIN-01` — Configurable Outbound UI Request Channel (`src/main/ui.ts`)
Currently `src/main/ui.ts` hardcodes `'ui:request'` at line `50` (`win.webContents.send('ui:request', { id, op, args })`) and holds module-level `primaryWindow` (`:12`) and `pending` (`:18`) without a way for an embedded host to prefix outbound channels or reset defaults on dispose:
1. Add module-level `const DEFAULT_UI_REQUEST_CHANNEL = 'ui:request'` and `let uiRequestChannel = DEFAULT_UI_REQUEST_CHANNEL`.
2. Export `setUiRequestChannel(channel: string): void` (sets `uiRequestChannel = channel || DEFAULT_UI_REQUEST_CHANNEL`) and `resetUiBridge(): void` (restores `primaryWindow = () => BrowserWindow.getAllWindows()[0]` and `uiRequestChannel = DEFAULT_UI_REQUEST_CHANNEL`, and rejects/clears any orphaned entries in `pending`).
3. Update `askRenderer` (`:35-52`):
   - Add optional 4th parameter `channelOverride?: string` (default `uiRequestChannel`).
   - Fail fast if `win.isDestroyed() || win.webContents.isDestroyed()` (before inserting into `pending`).
   - Send via `win.webContents.send(channelOverride ?? uiRequestChannel, { id, op, args })`.

### 1.2 `R7-MAIN-01` — Disposable IPC, Sender Trust Override, `ipcChannelPrefix` & Re-entrant Protocol (`src/main/electron/ipc.ts`)
Currently `registerDesktopIpc` (`src/main/electron/ipc.ts:133-405`) leaks every `ipcMain.handle`/`ipcMain.on` listener and global Core hook (`setFileRevealer`, `setFileOpener`, `setViewGuard`, `setUiHandler`) on `dispose()`, hardcodes channel names (`:165`, `:180`, `:226`, `:230`, `:236`, `:267`, `:272`, `:277`), and `registerAgentsMediaProtocol` (`:407-433`) cannot rebind cleanly or trust a host window URL:
1. **Extend `DesktopIpcOptions`** (`:133-138`):
   ```ts
   export type DesktopIpcOptions = {
     getMainWindow: () => BrowserWindow | undefined
     rendererHtmlPath: string
     remoteWebUrl?: string
     electronRendererUrl?: string
     isTrustedSender?: (event: Electron.IpcMainEvent | Electron.IpcMainInvokeEvent) => boolean
     ipcChannelPrefix?: string
   }
   ```
2. **Prefix Every Inbound & Outbound IPC Channel**:
   - Compute `const prefix = options.ipcChannelPrefix ?? ''` and `const ch = (name: string) => `${prefix}${name}``.
   - Inbound `ipcMain.handle` channels:
     - `ch('api:request')` (`:179-224`)
     - `ch('shell:openExternal')` (`:236-240`)
     - `ch('desktop:prepare-image-drag')` (`:267-270`)
   - Inbound `ipcMain.on` channels (storing exact named handler references so `removeListener` detaches the exact functions):
     - `onRendererReady` on `ch('renderer:ready')` (`:226-228`)
     - `onUiResponse` on `ch('ui:response')` (`:230-234`)
     - `onStartImageDrag` on `ch('desktop:start-image-drag')` (`:272-279`)
   - Outbound channels:
     - `event.sender.send(ch('desktop:image-drag-end'), result)` (`:277`)
     - Call `setUiRequestChannel(ch('ui:request'))` during registration and restore `setUiRequestChannel('ui:request')` in `dispose()`.
3. **Custom Sender Trust (`isTrustedSender`)**:
   - In `trusted(event)` (`:147-160`): if `options.isTrustedSender` is provided, return `Boolean(options.isTrustedSender(event))`. Otherwise preserve the existing `options.getMainWindow()?.webContents` + `frame === contents.mainFrame` + `expectedRendererOrigin` / `normalizeUrlPathname(expectedRendererPathname)` check.
   - In `onRendererReady` and `onUiResponse`, continue accepting `trusted(event) || remoteTrusted(event)`.
4. **Complete `dispose()` Cleanup** (`:399-404`):
   - `clearInterval(snapshotPruneTimer)`
   - `nativeFileDrag.dispose()`
   - `ipcMain.removeHandler(ch('api:request'))`
   - `ipcMain.removeHandler(ch('shell:openExternal'))`
   - `ipcMain.removeHandler(ch('desktop:prepare-image-drag'))`
   - `ipcMain.removeListener(ch('renderer:ready'), onRendererReady)`
   - `ipcMain.removeListener(ch('ui:response'), onUiResponse)`
   - `ipcMain.removeListener(ch('desktop:start-image-drag'), onStartImageDrag)`
   - Restore Core/main global hooks to safe defaults matching `src/main/server.ts:56-62` and `src/main/file-reveal.ts:6-9`:
     - `setViewGuard(async () => {})`
     - `setUiHandler(async () => { throw new Error('no window is open') })`
     - `setFileRevealer(undefined as unknown as (path: string) => void)`
     - `setFileOpener(undefined as unknown as (path: string) => Promise<string> | string)`
     - `setUiRequestChannel('ui:request')`
   - Make `dispose()` idempotent (`let disposed = false`).
5. **Re-entrant & Disposable `registerAgentsMediaProtocol`** (`:407-433`):
   - Update signature to:
     ```ts
     export function registerAgentsMediaProtocol(options: {
       getMainWindow: () => BrowserWindow | undefined
       electronRendererUrl?: string
       isAllowedInitiator?: (origin: string | undefined) => boolean
     }): { dispose: () => void }
     ```
   - Maintain a module-level replaceable handler slot (`let activeMediaHandler: ((request: Request) => Promise<Response>) | null = null` and `let mediaProtocolRegistered = false`):
     - On first registration, call `protocol.handle('agents-media', (request) => activeMediaHandler ? activeMediaHandler(request) : new Response(null, { status: 404 }))` and set `mediaProtocolRegistered = true` (avoiding duplicate `protocol.handle('agents-media', ...)` registration exceptions across host mount/unmount cycles in the same Electron process).
     - Assign `activeMediaHandler = currentHandler`, where `validInitiator` uses `options.isAllowedInitiator ? options.isAllowedInitiator(initiator) : !initiator || (expected ? initiator === expected : ['null', 'file://'].includes(initiator))`.
     - Return `{ dispose: () => { if (activeMediaHandler === currentHandler) activeMediaHandler = null } }`.

### 1.3 `R7-MAIN-02` — Reusable `createEmbeddedBotHost` (`src/main/electron/host.ts` *(new)* & `src/main/index.ts`)
1. Create `src/main/electron/host.ts` (must **never** import `src/main/index.ts`, avoiding any runtime cycle in `test/architecture-boundaries-test.mjs`) exporting:
   ```ts
   export type EmbeddedBotHostOptions = {
     getWindow: () => BrowserWindow | undefined
     isHiddenMode?: () => boolean
     preloadPath?: string
     pluginPreloadPath?: string
     rendererHtmlPath?: string
     electronRendererUrl?: string
     remoteWebUrl?: string
     ipcChannelPrefix?: string
     isTrustedSender?: (event: Electron.IpcMainEvent | Electron.IpcMainInvokeEvent) => boolean
     isAllowedMediaInitiator?: (origin: string | undefined) => boolean
     onEvent?: (channel: string, payload: unknown) => void
   }

   export type EmbeddedBotHost = {
     start(): Promise<void>
     attachWindow(win: BrowserWindow | undefined): void
     detachNativeViews(): Promise<void>
     flush(timeoutMs?: number): Promise<void>
     wake(): void
     reapplyNativeViewBounds(): void
     stop(saved?: () => void): Promise<void>
   }

   export function createEmbeddedBotHost(options: EmbeddedBotHostOptions): EmbeddedBotHost
   ```
2. **Behavior inside `createEmbeddedBotHost(options)`**:
   - Track `let attachedOverride: BrowserWindow | undefined`, `let hasWindowOverride = false`, and `const resolveWindow = () => (hasWindowOverride ? attachedOverride : options.getWindow())`.
   - `const prefix = options.ipcChannelPrefix ?? ''` and `const eventChannel = `${prefix}api:event``.
   - `start()` (serialized / single-flight if called concurrently; throws if `stopped` or handles restart cleanly):
     - Calls `setPrimaryWindow(resolveWindow)`.
     - Calls `setExternalOpener((url) => shell.openExternal(url))`.
     - Calls `setVisualHtmlRenderer(renderVisualHtmlToPng)`.
     - Registers `desktopIpc = registerDesktopIpc({ getMainWindow: resolveWindow, rendererHtmlPath: options.rendererHtmlPath ?? join(__dirname, '../renderer/index.html'), remoteWebUrl: options.remoteWebUrl, electronRendererUrl: options.electronRendererUrl, isTrustedSender: options.isTrustedSender, ipcChannelPrefix: prefix })`.
     - Registers `mediaProtocol = registerAgentsMediaProtocol({ getMainWindow: resolveWindow, electronRendererUrl: options.electronRendererUrl, isAllowedInitiator: options.isAllowedMediaInitiator })`.
     - Creates `nativeWebHost = new ElectronNativeWebHost({ getMainWindow: resolveWindow, isHiddenMode: () => Boolean(options.isHiddenMode?.()), getPreloadPath: options.preloadPath ? () => options.preloadPath : undefined })` and calls `setNativeWebHost(nativeWebHost)`.
     - If `options.pluginPreloadPath` is provided, calls `pluginDesktop = attachPluginDesktop(resolveWindow, () => Boolean(options.isHiddenMode?.()), options.pluginPreloadPath)`.
     - Starts runtime via `startRuntimeAsync((channel, payload) => { ... })`:
       - Computes `const { isStoreChanged } = computeStoreChangedFlags(channel, payload)`.
       - Normalizes outbound `ipcPayload` identically to `src/main/index.ts:247-251` (stripping full store/session payloads down to deltas/IDs).
       - Sends `{ channel, payload: ipcPayload }` to `win.webContents.send(eventChannel, ...)` when `win && !win.isDestroyed() && !win.webContents.isDestroyed()`.
       - Calls `options.onEvent?.(channel, ipcPayload)`.
   - `attachWindow(win)`: updates `hasWindowOverride = true; attachedOverride = win;` and if `!win` or window changed, triggers `void nativeWebHost?.detachView().catch(() => {})`.
   - `detachNativeViews()`: `await nativeWebHost?.detachView()`.
   - `flush(timeoutMs = 12000)`: resolves `win = resolveWindow()`; if `win && !win.isDestroyed() && !win.webContents.isDestroyed() && !win.webContents.isCrashed() && rendererReady(win.webContents)`, awaits `askRenderer('flush', {}, timeoutMs)`.
   - `wake()`: calls `wakeRuntime()`.
   - `reapplyNativeViewBounds()`: calls `nativeWebHost?.reapplyBoundsForZoom()`.
   - `stop(saved)`: idempotent teardown; awaits any pending startup promise, calls `stopRuntime(saved)` (or `saved?.()` if startup did not finish), disposes `nativeWebHost?.dispose()`, `setNativeWebHost(null)`, `offscreenRenderPool.dispose()`, `mediaProtocol?.dispose()`, `desktopIpc?.dispose()`, `pluginDesktop?.dispose()`, and calls `resetUiBridge()`.
3. **Standalone `src/main/index.ts` Preservation**:
   - Keep 100% of standalone Electron semantics unchanged (`protocol.registerSchemesAsPrivileged`, `REMOTE_WEB_URL`, `HEADLESS`/`OFFSCREEN`/`HIDDEN`/`BACKGROUND_START`, `app.setPath('userData', ...)`, `app.requestSingleInstanceLock`, `trayManager`, `createWindow`, `powerMonitor`, `before-quit`, `keepBackgroundTasksRunning`, `SIGTERM`).
   - Update `src/main/index.ts:218` to capture `const mediaProtocol = registerAgentsMediaProtocol(...)` and dispose it alongside `desktopIpc.dispose()` at `:383` during shutdown, and ensure any `ipc.ts`/`ui.ts` updates are cleanly compatible with `index.ts`. (Keep `src/main/index.ts` standalone menu/tray/single-instance/quit ownership strictly inside `index.ts` — never inside `host.ts`.)

---

## 2. Verification

Create `test/seat-r7-01-embedded-main-host-test.mjs` running in an isolated temporary `AEXUS_BOT_HOME` (`AEXUS_BOT_HIDDEN=1`):
1. **Channel Prefix & Disposable IPC**:
   - In a real hidden Electron subprocess (`AEXUS_BOT_HIDDEN=1`), verify `registerDesktopIpc({ ..., ipcChannelPrefix: 'aexus:', isTrustedSender: ... })` registers `'aexus:api:request'`, `'aexus:renderer:ready'`, `'aexus:ui:response'`, `'aexus:shell:openExternal'`, `'aexus:desktop:prepare-image-drag'`, `'aexus:desktop:start-image-drag'`, and configures `askRenderer` to emit `'aexus:ui:request'`.
   - Call `dispose()` and verify `ipcMain.listenerCount('aexus:renderer:ready') === 0`, `ipcMain.listenerCount('aexus:ui:response') === 0`, `ipcMain.listenerCount('aexus:desktop:start-image-drag') === 0`, and re-calling `registerDesktopIpc` with the same `ipcChannelPrefix` succeeds without `"Attempted to register a second handler"` errors.
2. **Re-entrant `registerAgentsMediaProtocol`**:
   - Call `registerAgentsMediaProtocol` with custom `isAllowedInitiator`, dispose it, and re-register twice in the same Electron process without throwing.
3. **`createEmbeddedBotHost` Lifecycle**:
   - Start `createEmbeddedBotHost({ getWindow: () => win, isHiddenMode: () => true, ipcChannelPrefix: 'host-a:', isTrustedSender: ... })` in isolated temp `AEXUS_BOT_HOME`, confirm `win` receives `'host-a:api:event'`, exercise `attachWindow(undefined)`, `detachNativeViews()`, `reapplyNativeViewBounds()`, `wake()`, and `stop()`, and confirm zero visible windows (`BrowserWindow.getAllWindows().every(w => !w.isVisible())`).

Run:
```sh
npm run typecheck
node test/architecture-boundaries-test.mjs
node test/seat-r7-01-embedded-main-host-test.mjs
```
