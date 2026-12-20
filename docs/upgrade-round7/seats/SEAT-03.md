# Seat 03 — Scoped `AexusBotRoot`, Portal Host, `HostRuntimeContext`, `embedStyles` & Root Isolation

- **Findings**: `R7-EMBED-01`, `R7-EMBED-02`
- **Exact Writable Files**:
  - `src/renderer/src/runtime/hostContext.tsx`
  - `src/renderer/src/runtime/AexusBotRoot.tsx`
  - `src/renderer/src/runtime/index.ts`
  - `src/renderer/src/runtime/embedStyles.ts` *(new)*
  - `src/renderer/src/main.tsx`
  - `src/renderer/src/App.tsx`
  - `src/renderer/src/app/AppPreferencesSync.tsx`
  - `src/renderer/src/app/useAppNavigation.ts`
  - `src/renderer/src/i18n/index.ts`
  - `src/renderer/src/components/ErrorBoundary.tsx`
  - `src/renderer/src/components/useBeforeUnloadGuard.ts`
  - `src/renderer/src/components/command-palette/usePaletteKeyboardAndPreview.ts`
  - `test/seat-r7-03-root-scoping-lifecycle-test.mjs` *(new)*
- **Read-Only**: All other source/test/config files — including `src/renderer/src/i18n/zh-CN.ts` (zero new `uiText('...')` keys!), `src/renderer/src/embed.ts` (Seat 09), `src/renderer/src/styles/*.css` (Seats 07–08), `src/renderer/src/web/Gate.tsx`, `src/renderer/src/desktopQuit.ts`, `src/renderer/src/uiInspector.ts`, `src/renderer/src/plugins.ts`, and all existing `test/seat-*.mjs`.

---

## 1. Root Cause & Required Changes

### 1.1 `R7-EMBED-01` — `HostRuntimeContext`, Portal Container Helpers, Scoped Root & Dirty-Checker Registry (`src/renderer/src/runtime/hostContext.tsx`)
Currently `src/renderer/src/runtime/hostContext.tsx:5-101` lacks `visible`, `rootElement`, `portalContainer`, `chrome.showWorkspaceToolbar`, `callbacks.onDirtyStateChange` / `onReloadRequested` / `onReady`, scoped DOM resolution helpers, and an embedded dirty-check registry:
1. **Update `AexusBotHostConfig` and Export `AexusBotHandle` & `ResolvedHostRuntime`** (`:5-43`):
   - Preserve all existing fields on `AexusBotHostConfig` and add:
     - `visible?: boolean` (default `true`)
     - `portalContainer?: HTMLElement | null`
     - `chrome?: { showWindowHeader?: boolean; showWorkspaceToolbar?: boolean; showTrafficLights?: boolean; showGlobalSearch?: boolean }` (`showWorkspaceToolbar` defaults to `true`, even in `embedded` mode!)
     - `callbacks?: { onOpenFileInEditor?: (req: { path: string; hostId?: string; line?: number }) => void; onBadgeChange?: (badge: { unread: number; working: number }) => void; onDirtyStateChange?: (dirty: boolean) => void; onReloadRequested?: () => void; onReady?: (handle: AexusBotHandle) => void }`
   - Exact exported contract (matching `SPEC.md §5.3` verbatim):
     ```ts
     export type AexusBotHandle = {
       flush: () => Promise<void>
       hasDirtyState: () => boolean
       getView: () => Promise<import('../../../shared/view').ViewState>
       navigate: (cmd: 'view.open' | 'view.select' | 'view.close', args?: Record<string, unknown>) => Promise<unknown>
     }

     export type ResolvedHostRuntime = {
       mode: 'standalone' | 'embedded'
       visible: boolean
       rootElement: HTMLElement | null
       portalContainer: HTMLElement | null
       chrome: {
         showWindowHeader: boolean
         showWorkspaceToolbar: boolean
         showTrafficLights: boolean
         showGlobalSearch: boolean
       }
       themeSource: 'self' | 'host'
       hostTheme?: 'light' | 'dark'
       shortcuts: {
         captureCommandPalette: boolean
         captureHistory: boolean
         captureZoom: boolean
         captureSettings: boolean
       }
       callbacks: NonNullable<AexusBotHostConfig['callbacks']>
       registerDirtyCheck: (predicate: () => boolean) => () => void
       hasDirtyState: () => boolean
     }
     ```
2. **Export Scoped DOM & Portal Helpers** (`hostContext.tsx`):
   - `usePortalContainer(): HTMLElement`: returns `host.portalContainer ?? resolveScopedPortalContainer(host.rootElement)` (never skipping `.aexus-bot-portal-host` via `?? host.rootElement`).
   - `useHostRootElement(): HTMLElement | null`: returns `useHostRuntime().rootElement`.
   - `resolveScopedRoot(el?: Element | null): HTMLElement`: returns `(el?.closest?.('.aexus-bot-root') as HTMLElement | null) ?? activeRootElement ?? document.querySelector<HTMLElement>('.aexus-bot-root') ?? document.documentElement` so mounted roots stay isolated from sibling panes while standalone helpers retain a deterministic fallback.
   - `resolveScopedPortalContainer(el?: Element | null): HTMLElement`:
     - Locate `root = el?.closest?.('.aexus-bot-root') as HTMLElement | null` (or active mounted `.aexus-bot-root`).
     - If `root` has a child `.aexus-bot-portal-host`, return that `.aexus-bot-portal-host`; else return `root` if present; else `document.body`.
3. **Dirty-Check Registry** (`HostRuntimeProvider` / `AexusBotRoot`):
   - Maintain a `Set<() => boolean>` inside `HostRuntimeProvider` (or passed from `AexusBotRoot`) so `registerDirtyCheck(fn)` adds `fn`, notifies `callbacks.onDirtyStateChange?.(hasDirtyState())` if state changed, and returns an unregister function that deletes `fn` and re-evaluates `onDirtyStateChange`.
   - `hasDirtyState()` evaluates `[...dirtyChecks].some((fn) => { try { return Boolean(fn()) } catch { return false } })`.

### 1.2 `R7-EMBED-01` — `AexusBotRoot` Mount Lifecycle, Containment & `ErrorBoundary` Placement (`src/renderer/src/runtime/AexusBotRoot.tsx` & `runtime/index.ts`)
Currently `src/renderer/src/runtime/AexusBotRoot.tsx:12-39` puts `<ErrorBoundary>` outside `.aexus-bot-root`, omits `.aexus-bot-portal-host`, lacks `data-host-visible`, omits `rootElement`/`portalContainer` wiring, and never cleans up `configureApiTransport` or attaches snapshot/motion/scrollbars/hubRouter lifecycles:
1. **DOM Structure** (exact contract from `SPEC.md §5.3`):
   ```tsx
   <div
     ref={rootRef}
     className="aexus-bot-root"
     data-host-mode={resolved.mode}
     data-host-visible={resolved.visible ? 'true' : 'false'}
   >
     <HostRuntimeProvider ...>
       <CollaborationProvider>
         <ErrorBoundary
           onReload={resolved.mode === 'embedded' ? resolved.callbacks.onReloadRequested : undefined}
           embedded={resolved.mode === 'embedded'}
         >
           <App />
         </ErrorBoundary>
       </CollaborationProvider>
       <div ref={portalRef} className="aexus-bot-portal-host" />
     </HostRuntimeProvider>
   </div>
   ```
   *(Note: If `HostRuntimeProvider` wraps `.aexus-bot-root` or lives directly inside it, ensure `ErrorBoundary` renders **inside** `<div className="aexus-bot-root">` wrapping `<App />` and has access to `HostRuntimeContext` / `onReload`! Keeping `<HostRuntimeProvider>` wrapping `<div className="aexus-bot-root">` OR passing `rootRef`/`portalRef` state into `<HostRuntimeProvider>` inside `.aexus-bot-root` works cleanly; ensure `.aexus-bot-root` is the outermost DOM element of the bot surface and `portalRef` is mounted inside it so CSS variables & `@layer` tokens cascade into portals!)*
   - Also keep `WebGate` wrapping for standalone web (`!host?.transport && api.mode === 'web'` when `resolved.mode === 'standalone'`).
   - **Embedded Root Marker (`data-aexus-embedded`)**: Maintain a ref-counted `embeddedMountCount` in `AexusBotRoot.tsx`; while `>= 1` root with `resolved.mode === 'embedded'` is mounted, set `document.documentElement.dataset.aexusEmbedded = 'true'`, and delete `document.documentElement.dataset.aexusEmbedded` when `embeddedMountCount` returns to `0`. (This pairs with Seat 07/08's `:is(.aexus-bot-root, :root:not([data-aexus-embedded="true"]))` selector contract so standalone `WebGate`/`desktopQuit` keep `:root` tokens while embedded mode leaves host `:root` clean!)
2. **Pre-Child Transport & StrictMode-Safe Lifecycle**:
   - Synchronously apply `host.transport` during render (or token-guarded synchronous ref + `useLayoutEffect` cleanup) **before** `<App />` mounts so child `useEffect`s (`App.tsx:76`, `useAppSync.ts`, `HomeView.tsx:256`) never call a stale default transport.
   - Use `useLayoutEffect` to:
     - Capture `restoreTransport = host?.transport ? configureApiTransport(host.transport) : undefined` (StrictMode-safe via Seat 02's token stack).
     - Attach `attachSessionDeltaTransport(api)`, `setSurfaceMotionScopeElement(rootEl)`, `attachSurfaceMotionTransport(api, rootEl)`, `attachSnapshotTransport(api, rootEl)`, `installTransientScrollbars(rootEl)`, and `installGlobalHubEntityEventListener()`.
     - Emit `resolved.callbacks.onReady?.(handle)` once mounted where `handle` implements `{ flush: () => flushPlugins(), hasDirtyState, getView: () => api.call('view.get'), navigate: (cmd, args) => api.call(cmd, args) }`.
     - Return cleanup calling every teardown in reverse order cleanly.
3. **Export New Symbols from `src/renderer/src/runtime/index.ts`**:
   - Re-export `AexusBotHandle`, `usePortalContainer`, `useHostRootElement`, `resolveScopedRoot`, `resolveScopedPortalContainer` alongside existing exports.

### 1.3 `R7-EMBED-01` — `embedStyles.ts` & `main.tsx` (`src/renderer/src/runtime/embedStyles.ts` *(new)*, `src/renderer/src/main.tsx`)
1. Create `src/renderer/src/runtime/embedStyles.ts` importing all embeddable `@layer` CSS files for `embed.ts` (Seat 09):
   - Import every `./styles/*.css` currently in `src/renderer/src/main.tsx` (including `./styles/message-bubble-contour.css`), **plus** the component-imported `@layer` stylesheets (`bot-directory.css`, `bot-native-manager.css`, `bot-workers.css`, `bots-command-craft.css`, `channel-avatar.css`, `channel-discussion.css`, `channel-engines.css`, `channel-posts.css`, `channels.css`, `chats-skills.css`, `composer-actions.css`, `conversation-controls.css`, `conversation-notice.css`, `conversation-workspaces.css`, `creation-forms.css`, `employee-profile.css`, `employee-workbench.css`, `group-avatar.css`, `group-cards.css`, `group-chat.css`, `group-hub.css`, `group-message-layout.css`, `group-settings.css`, `group-stickers.css`, `group-thread.css`, `hub-bridge.css`, `library-modals.css`, `math-formula.css`, `message-collaboration.css`, `message-identity.css`, `message-media-layout.css`, `message-sorting.css`, `message-viewport.css`, `message-workspace.css`, `native-composer.css`, `native-input-context.css`, `rich-message-text.css`, `runtime-settings.css`, `settings-studio.css`, `shared-files.css`, `storage-migration.css`, `view-preferences.css`), **EXCLUDING** `./styles/standalone-reset.css`, `./styles/plugin-access.css`, `./styles/desktop-quit.css`, and `./web/web.css`.
2. Update `src/renderer/src/main.tsx`:
   - **Preserve all existing `./styles/*.css` and `./web/web.css` imports in `src/renderer/src/main.tsx` verbatim** (`:8, :11-19, :70-92`) — do **NOT** replace them with `import './runtime/embedStyles'`, because 30+ existing `test/seat-*.mjs` tests scrape `main.tsx` for `.css` imports!
   - Keep `document.documentElement.dataset.clientMode = api.mode` (`:57`) and standalone `installDesktopQuitNotice()`, `installUiInspector(...)` (`:58-61`).
   - Remove the top-level `installTransientScrollbars()` (`:62`) in `main.tsx` (since `AexusBotRoot` installs `installTransientScrollbars(rootEl)` in `useLayoutEffect`), or only run it if not handled by `AexusBotRoot` so listeners are never double-bound.

### 1.4 `R7-EMBED-02` — Stop All `document.documentElement` & Global Reload/Unload Hijacking (`AppPreferencesSync.tsx`, `useAppNavigation.ts`, `i18n/index.ts`, `ErrorBoundary.tsx`, `useBeforeUnloadGuard.ts`, `usePaletteKeyboardAndPreview.ts`, `App.tsx`)
1. **`src/renderer/src/app/AppPreferencesSync.tsx`** (`:34-141`):
   - Resolve `const targetRoot = host.rootElement ?? (host.mode === 'standalone' ? document.documentElement : null)`.
   - **Zoom containment (`:34-56`)**:
     - Always set `--page-zoom` on `targetRoot` (and mirror on `document.documentElement` ONLY when `host.mode === 'standalone'`).
     - When `host.mode === 'embedded'`: **NEVER** mutate `document.documentElement.style.zoom`, `style.width`, `style.height`, or `style.minHeight`! Also do not set `100vw` / `100dvh` on `document.documentElement`. (Optional CSS zoom on `targetRoot` only if desired, or keep `targetRoot.style.setProperty('--page-zoom', String(zoom))` without viewport overrides.)
   - **Theme containment (`:72-122`)**:
     - Apply `dataset.theme`, `dataset.shellTheme`, `--custom-theme-color`, `--custom-theme-accent`, `--link-inapp-color`, `--link-external-color` to `host.rootElement` (when mounted), and mirror to `document.documentElement` **ONLY** when `host.mode === 'standalone'`.
   - **i18n scoping (`:30-32` + `src/renderer/src/i18n/index.ts:8,11`)**:
     - In `src/renderer/src/i18n/index.ts`: remove unconditional `document.documentElement.lang = language` at module top-level (`:8`), or guard `setInterfaceLanguage(value, targetEl?: HTMLElement | null)` so standalone mirrors to `document.documentElement.lang` while embedded sets `lang` ONLY on `host.rootElement`! Let `AppPreferencesSync.tsx` pass `host.mode === 'embedded' ? host.rootElement : document.documentElement` (or apply `lang` on `host.rootElement` inside `AppPreferencesSync` when embedded).
2. **`src/renderer/src/app/useAppNavigation.ts`** (`:76-79`):
   - Use `const host = useHostRuntime()`. Write `dataset.presentation = presentation` onto `host.rootElement` (and mirror onto `document.documentElement` **ONLY** when `host.mode === 'standalone'`).
3. **`src/renderer/src/components/ErrorBoundary.tsx`** (`:41, 163-169`):
   - Change `CONTAINER_STYLE.minHeight` from `'100dvh'` (`:41`) to `'100%'` (or `'var(--aexus-vh, 100dvh)'` / `'100%'` so it never overflows an embedded container).
   - Add optional `embedded?: boolean` prop: in `handleReload` (`:163-169`), if `this.props.onReload` is provided, invoke `this.props.onReload()`; if `this.props.embedded` is true and `this.props.onReload` is omitted, call `this.handleReset()` instead of `window.location.reload()`! (In `AexusBotRoot`, pass `onReload={resolved.mode === 'embedded' ? resolved.callbacks.onReloadRequested : undefined}` and `embedded={resolved.mode === 'embedded'}` so omitting `onReloadRequested` resets the boundary cleanly without ever calling `window.location.reload()`.)
4. **`src/renderer/src/components/useBeforeUnloadGuard.ts`** (`:5-8`):
   - Read `const host = useHostRuntime()`.
   - Always register `() => (typeof current.current === 'function' ? Boolean(current.current()) : Boolean(current.current))` into `host.registerDirtyCheck(...)` (returning cleanup on unmount).
   - Only attach `window.addEventListener('beforeunload', before)` when `host.mode === 'standalone'`! (When `host.mode === 'embedded'`, `window` `beforeunload` is NEVER attached, and the host app queries `handle.hasDirtyState()` / `handle.flush()`.)
5. **`src/renderer/src/components/command-palette/usePaletteKeyboardAndPreview.ts`** (`:52-64, 92-93, 122-123, 130-143, 150-217`):
   - Use `const host = useHostRuntime()` / `resolveScopedRoot(inputRef.current)`.
   - Read/preview/restore `dataset.theme` and `dataset.shellTheme` on `scopeEl = host.rootElement ?? resolveScopedRoot(inputRef.current)` (and mirror to `document.documentElement` **ONLY** when `host.mode === 'standalone'`).
   - Scope `keydown` handling (`:150-217`) so when `host.mode === 'embedded'`, it ignores events unrelated to `scopeEl` (or attaches to `scopeEl` / checks `scopeEl.contains(event.target as Node)` or `portalContainer?.contains(event.target as Node)` when mounted).
6. **`src/renderer/src/App.tsx`** (`:44-45, 74-80`):
   - Ensure `api.rendererReady()` (`:44`) and `installGlobalNativeImageDrag()` (`:45`) clean up properly on unmount (note `installGlobalNativeImageDrag()` already returns a cleanup function) and nothing in `App.tsx` mutates `document.documentElement` directly.

---

## 2. Verification

Create `test/seat-r7-03-root-scoping-lifecycle-test.mjs` (`--web` headless Playwright + isolated temp `AEXUS_BOT_HOME`):
1. **Zero `:root` / `<html>` Leakage in Embedded Mode**:
   - Mount `<AexusBotRoot host={{ mode: 'embedded', visible: true, themeSource: 'host', hostTheme: 'dark', transport: mockTransport }} />` inside a host page with `document.documentElement.dataset.theme = 'host-custom'` and `lang = 'fr'`.
   - Verify `.aexus-bot-root` has `data-host-mode="embedded"`, `data-host-visible="true"`, `data-theme="black"`, `data-shell-theme="dark"`, `data-presentation="messages"`, and `.aexus-bot-portal-host` inside `.aexus-bot-root`.
   - Verify `document.documentElement.dataset.theme` remains `'host-custom'`, `document.documentElement.lang` remains `'fr'`, `document.documentElement.style.zoom` is `''`, and `document.documentElement.dataset.presentation` is `undefined`.
2. **ErrorBoundary Containment**:
   - Throw a render error inside `<App />` in embedded mode (both with and without `callbacks.onReloadRequested`); verify `.aexus-bot-root` catches it inside `.aexus-bot-root`, clicking Reload never triggers `window.location.reload()`, and triggers `onReloadRequested` (or resets error state when omitted).
3. **Dirty Registry & BeforeUnload Guard**:
   - Verify `useBeforeUnloadGuard(() => ref.current)` updates `handle.hasDirtyState()` synchronously without attaching `window` `beforeunload` in embedded mode.
4. **Mount -> StrictMode -> Unmount Lifecycle**:
   - Verify `onReady(handle)` fires, `host.transport` is active before child `useEffect`s run, and unmounting restores pre-mount `api` transport cleanly.

Run:
```sh
npm run typecheck
npm run build
npm run build:web
node test/seat-r7-03-root-scoping-lifecycle-test.mjs --web
```
