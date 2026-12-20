# Seat 09 — Internal Embed Barrels & Host-App Sibling-View E2E Verification

- **Findings**: `R7-EMBED-05`
- **Exact Writable Files**:
  - `src/renderer/src/embed.ts` *(new)*
  - `src/main/electron/embed.ts` *(new)*
  - `src/preload/embed.ts` *(new)*
  - `test/seat-r7-09-embed-sibling-view-e2e-test.mjs` *(new)*
- **Read-Only**: `src/renderer/src/i18n/zh-CN.ts`, `src/main/index.ts`, `src/main/electron/host.ts`, `src/main/electron/ipc.ts`, `src/preload/bridge.ts`, `src/renderer/src/runtime/AexusBotRoot.tsx`, `src/renderer/src/runtime/hostContext.tsx`, `src/renderer/src/runtime/embedStyles.ts`, `tsconfig.json`, `electron.vite.config.ts`, `vite.web.config.ts`, `package.json`, `src/shared/*`.

---

## 1. Root Cause & Required Changes

A future host Electron/React shell needs clean, typed internal barrels across all three Electron process boundaries (`main`, `preload`, `renderer`) so it can mount `Aexus-Bot` as a sibling `Work` view without importing standalone `src/main/index.ts` (which calls `app.requestSingleInstanceLock()`, `app.whenReady()`, and creates standalone `BrowserWindow` + tray singletons at module load), standalone `src/preload/index.ts` (which runs `contextBridge.exposeInMainWorld` at module evaluation time), or standalone `src/renderer/src/main.tsx` (which imports `standalone-reset.css` and `web/web.css` and calls `createRoot` on `#root`).

### 1.1 `src/renderer/src/embed.ts` *(new)*
Expose a clean renderer embed barrel consuming Seat 02 & Seat 03 modules:
- Re-export from `./runtime/AexusBotRoot`: `AexusBotRoot`, `type AexusBotHostConfig` (and `type AexusBotHandle` if re-exported via `runtime/index.ts` / `hostContext.tsx`).
- Re-export from `./runtime/hostContext`: `HostRuntimeContext`, `HostRuntimeProvider`, `resolveHostRuntime`, `useHostRuntime`, `usePortalContainer`, `useHostRootElement`, `resolveScopedRoot`, `resolveScopedPortalContainer`, `type AexusBotHandle`, `type ResolvedHostRuntime`.
- Side-effect / explicit export for `./runtime/embedStyles`: `import './runtime/embedStyles'` (or `export * from './runtime/embedStyles'`) so consumers importing `src/renderer/src/embed` automatically receive the `@layer` embeddable stylesheets WITHOUT `standalone-reset.css`, `plugin-access.css`, or `web/web.css`!
- **Embedded Document Marker (`data-aexus-embedded="true"`)**: coordinate cleanly with Seat 03's `AexusBotRoot` (`useLayoutEffect` ref-counted marker on `document.documentElement.dataset.aexusEmbedded`) and/or set/ref-count `document.documentElement.dataset.aexusEmbedded = 'true'` cleanly when embedded roots mount (and clean up symmetrically when the final embedded root unmounts), so `:root:not([data-aexus-embedded="true"])` blocks all `:root` token/theme leakage in embedded hosts without breaking standalone test harnesses.
- Re-export `type AgentsApi`, `configureApiTransport` from `./api`.
- Re-export `createWebApi`, `initializeWeb`, `getWebClientId` from `./web/transport` (optional convenience for web-backed embedded hosts).
- Re-export `setInterfaceLanguage` from `./i18n` and `type ViewState` from `../../shared/view`.
- **Must NOT** import `./main.tsx`, `./styles/standalone-reset.css`, `./styles/plugin-access.css`, or `./web/web.css`.

### 1.2 `src/main/electron/embed.ts` *(new)*
Expose a clean main-process embed barrel consuming ONLY Seat 01's `src/main/electron/host.ts` (and `electron` `protocol` for pre-ready scheme registration):
- **CRITICAL**: Must **NEVER** import `../index` (`src/main/index.ts`) or trigger any top-level `app.requestSingleInstanceLock()` / `app.whenReady()` / `BrowserWindow` / tray side effects!
- Export `registerAgentsMediaScheme(): void`:
  ```ts
  import { protocol } from 'electron'
  export {
    createEmbeddedBotHost,
    type EmbeddedBotHost,
    type EmbeddedBotHostOptions,
  } from './host'

  let mediaSchemeRegistered = false
  export function registerAgentsMediaScheme(): void {
    if (mediaSchemeRegistered) return
    mediaSchemeRegistered = true
    protocol.registerSchemesAsPrivileged([
      {
        scheme: 'agents-media',
        privileges: {
          standard: true,
          secure: true,
          supportFetchAPI: true,
          stream: true,
          corsEnabled: true,
        },
      },
    ])
  }
  ```
- Verify `node test/architecture-boundaries-test.mjs` reports `cycles: []` and `npm run typecheck` passes cleanly (`tsconfig.json` includes `src/**/*`).

### 1.3 `src/preload/embed.ts` *(new)*
Expose a clean preload embed factory barrel re-exporting Seat 02's `src/preload/bridge.ts`:
- Export `createAexusBotPreloadApi` from `./bridge` and `type AgentsApi` from `../renderer/src/api` (type-only import so `architecture-boundaries-test.mjs` records **0** runtime edge from `preload` -> `renderer`!).
- **Must NOT** import `./index` or execute `contextBridge.exposeInMainWorld(...)` at module load time.

---

## 2. Verification (`test/seat-r7-09-embed-sibling-view-e2e-test.mjs` *(new)*)

Create `test/seat-r7-09-embed-sibling-view-e2e-test.mjs` (`--web` headless Chromium + main/preload barrel checks):
1. **Static & Architectural Barrel Audit**:
   - Assert `src/main/electron/embed.ts` does NOT import `../index` / `./index`, and importing/evaluating `registerAgentsMediaScheme` + `createEmbeddedBotHost` in a mock-Electron unit check triggers zero top-level `app.whenReady` / `requestSingleInstanceLock` calls.
   - Assert `src/preload/embed.ts` does NOT call `contextBridge.exposeInMainWorld` at module load and creates isolated prefixed APIs via `createAexusBotPreloadApi(mockIpc, mockWebUtils, 'aexus:')`.
   - Assert `src/renderer/src/embed.ts` bundles cleanly via `esbuild` WITHOUT pulling in `standalone-reset.css` or `web/web.css`.
   - Run `node test/architecture-boundaries-test.mjs` and assert `cycles: []`.
2. **Full Host-App Sibling-View E2E Simulation (`--web` headless Chromium)**:
   - Bundle a synthetic host React app containing TWO side-by-side sibling views inside a `1280x820` flex layout:
     - Left/Top Host Navigation Bar (`Build` tab vs `Work` tab) + `#host-build-pane` (sibling view with its own dark/light styling, `Escape` / `Cmd+K` shortcut handler, `beforeunload` handler, and `<div id="host-modal">`).
     - `#host-work-pane` (`flex: 1; min-width: 0; min-height: 0; display: flex`) mounting `<AexusBotRoot ref={botRef} host={{ mode: 'embedded', visible: tab === 'work', chrome: { showWindowHeader: false, showWorkspaceToolbar: true, showTrafficLights: false, showGlobalSearch: false }, themeSource: 'host', hostTheme, shortcuts: { captureCommandPalette: false, captureHistory: false, captureZoom: false, captureSettings: false }, transport: customTransport, callbacks: { onOpenFileInEditor, onDirtyStateChange, onReloadRequested, onReady } }} />` from `src/renderer/src/embed.ts`.
   - Verify all 7 sibling-view invariants end-to-end:
     1. **Non-collapsed bounded container**: `.aexus-bot-root[data-host-mode="embedded"]` fills `#host-work-pane` (`height > 400px`, zero collapse) while `#host-build-pane` remains intact.
     2. **Embedded toolbar & zero traffic-light gap**: `.company-header[data-embedded-toolbar="true"]` is visible (`paddingLeft: 12px`, `-webkit-app-region: no-drag`).
     3. **Theme & CSS isolation**: `document.documentElement` has **0** Aexus CSS variables or `data-theme`/`style.zoom` mutations; toggling `hostTheme` (`light` <-> `dark`) updates `.aexus-bot-root` only.
     4. **Portal containment**: opening a modal/menu inside `Work` renders inside `.aexus-bot-portal-host` (`position: absolute`) clipped inside `#host-work-pane`, with **0** elements appended to `document.body` outside the host app root.
     5. **Visibility toggle (`visible: false` -> `true`)**: switching to `Build` (`visible: false`) sets `data-host-visible="false"`, pauses `useMessageSurfaceVisible` / polling, and emits `bot.webview-detach` (when `BotEmbeddedView` is active); switching back to `Work` resumes cleanly.
     6. **Host callbacks & handle**: clicking a file/line link invokes `callbacks.onOpenFileInEditor({ path, line })`; unsaved draft state reports `botRef.current.hasDirtyState() === true` + `callbacks.onDirtyStateChange(true)` without binding `window` `beforeunload`; `botRef.current.flush()` succeeds; synthetic render crash inside `ErrorBoundary` calls `callbacks.onReloadRequested` instead of `window.location.reload()`.
     7. **Clean unmount teardown**: unmounting `<AexusBotRoot>` restores prior `window.agents` transport and leaves **0** leaked `api.onEvent` subscriptions, intervals, or DOM nodes in `document.body`.

Run:
```sh
npm run typecheck
node test/architecture-boundaries-test.mjs
node test/seat-r7-09-embed-sibling-view-e2e-test.mjs --web
```
