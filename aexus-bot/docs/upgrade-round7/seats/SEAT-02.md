# Seat 02 — Preload Bridge Factory, Transport/Store/Snapshot Teardown & `clientId.ts` Sync

- **Findings**: `R7-UI-02`, `R7-XPORT-01`, `R7-STORE-01`
- **Exact Writable Files**:
  - `src/preload/bridge.ts` *(new)*
  - `src/preload/index.ts`
  - `src/renderer/src/api.ts`
  - `src/renderer/src/readSnapshot.ts`
  - `src/renderer/src/web/clientId.ts`
  - `src/renderer/src/state/sessionStore.ts`
  - `src/renderer/src/scrollbars.ts`
  - `src/renderer/src/chat/surfaceMotion.ts`
  - `src/renderer/src/navigation/hubRouter.ts`
  - `test/seat-r7-02-preload-transport-lifecycle-test.mjs` *(new)*
- **Read-Only**: All other source/test/config files — including `src/preload/web.ts`, `src/preload/embed.ts` (Seat 09), `src/renderer/src/web/transport.ts`, `src/renderer/src/chat/useReadingPosition.ts`, `src/renderer/src/components/useMessenger.ts`, `src/renderer/src/state/appStore.ts`, `src/renderer/src/i18n/zh-CN.ts`, and all existing `test/seat-*.mjs`.

---

## 1. Root Cause & Required Changes

### 1.1 `R7-XPORT-01` — Reusable Preload Factory (`src/preload/bridge.ts` *(new)* & `src/preload/index.ts`)
Currently `src/preload/index.ts:1-32` hardcodes channel names (`'renderer:ready'`, `'api:request'`, `'api:event'`, `'ui:request'`, `'ui:response'`, `'shell:openExternal'`, `'desktop:prepare-image-drag'`, `'desktop:start-image-drag'`, `'desktop:image-drag-end'`) and immediately executes `contextBridge.exposeInMainWorld` at module load:
1. Create `src/preload/bridge.ts` using **type-only** imports for `Electron` (`import type { IpcRenderer, IpcRendererEvent, WebUtils } from 'electron'`) and `AgentsApi` (`import type { AgentsApi } from '../renderer/src/api'`) so `test/architecture-boundaries-test.mjs` sees zero runtime cross-boundary edges.
2. Export:
   ```ts
   export function createAexusBotPreloadApi(
     ipcRenderer: IpcRenderer,
     webUtils: WebUtils,
     channelPrefix = '',
   ): AgentsApi
   ```
   - Implement `const ch = (name: string) => `${channelPrefix}${name}`` and `const on = (channel: string, handler: (payload: any) => void) => { const target = ch(channel); const listener = (_e: IpcRendererEvent, payload: unknown) => handler(payload); ipcRenderer.on(target, listener); return () => ipcRenderer.off(target, listener) }`.
   - Normalize IPC invoke errors in `call` and `snapshot` by stripping `/^Error invoking remote method '[^']+': (?:Error: )?/` (supporting any prefix) and preserving `{ message: reply.error, ...(reply.code ? { code: reply.code } : {}) }`.
   - Prefix every channel: `rendererReady` -> `send(ch('renderer:ready'))`, `call` -> `invoke(ch('api:request'), { cmd, args })`, `snapshot` -> `invoke(ch('api:request'), { cmd, args, snapshot: { version: 1, base } })`, `onEvent` -> `on('api:event', handler)`, `onUiRequest` -> `on('ui:request', handler)`, `answerUi` -> `send(ch('ui:response'), answer)`, `openExternal` -> `invoke(ch('shell:openExternal'), url)`, `prepareImageDrag` -> `invoke(ch('desktop:prepare-image-drag'), request)`, `startImageDrag` -> `send(ch('desktop:start-image-drag'), request)`, `onImageDragEnd` -> `on('desktop:image-drag-end', handler)`.
   - Also export `createAexusBotQuitBridge(ipcRenderer: IpcRenderer, channelPrefix = '')` for `desktop:quit-state` so `src/preload/index.ts` shares the exact same channel helper.
3. Update `src/preload/index.ts` to call `createAexusBotPreloadApi(ipcRenderer, webUtils)` and `createAexusBotQuitBridge(ipcRenderer)` and expose `'agentsDesktopQuit'` and `'agents'` via `contextBridge.exposeInMainWorld`, preserving 100% of standalone desktop behavior.

### 1.2 `R7-XPORT-01` — StrictMode-Safe `configureApiTransport` (`src/renderer/src/api.ts`)
Currently `configureApiTransport(customApi)` (`src/renderer/src/api.ts:31-36`) mutates global `activeTransport` and `window.agents` and returns `void`, leaving stale transport bindings after an embedded root unmounts:
1. Update signature to:
   ```ts
   export function configureApiTransport(customApi: AgentsApi): () => void
   ```
2. Maintain a token-tagged stack of configured overrides (`const transportStack: Array<{ token: symbol; transport: AgentsApi }> = []`, plus `defaultTransport` captured from initial desktop/web transport):
   - When `configureApiTransport(customApi)` is called, push `{ token, transport: customApi }` (or if the top entry already matches `customApi`, still return a ref-counted token so StrictMode double-render + cleanup pairs cleanly without prematurely reverting!), set `activeTransport = customApi`, and if `typeof window !== 'undefined'`, set `window.agents = api`.
   - Returned cleanup function (`let disposed = false`) removes its exact `token` from `transportStack`, sets `activeTransport = transportStack.at(-1)?.transport ?? defaultTransport`, and restores `window.agents` cleanly.
   - Ensure `api` (`:73-110`) preserves all existing getters, `snapshot`, `navigationQueue` coalescing, and `__aexusRpcStats` instrumentation.

### 1.3 `R7-STORE-01` — Eliminate Module-Load Side Effects & Add Clean Teardown (`readSnapshot.ts`, `sessionStore.ts`, `scrollbars.ts`, `surfaceMotion.ts`, `hubRouter.ts`)
1. **`src/renderer/src/readSnapshot.ts`** (`:1-15`):
   - Remove the top-level `api.onEvent(...)` (`:5`) and top-level `setInterval(..., 30000)` (`:6`).
   - Export:
     ```ts
     export function attachSnapshotTransport(
       transport: Pick<AgentsApi, 'onEvent' | 'snapshot' | 'call'>,
       rootEl?: HTMLElement | null,
     ): () => void
     ```
   - Inside `attachSnapshotTransport`:
     - Subscribe via `transport.onEvent((event) => { if (['client:connected', 'client:authentication'].includes(event.channel)) { generation++; decoder.clear() } })`.
     - Install the 30s `setInterval` prune timer checking `!document.hidden` and `!(rootEl?.dataset?.windowHidden === 'true' || document.documentElement?.dataset?.windowHidden === 'true')`.
     - Return an idempotent cleanup calling `off()` and `clearInterval(timer)`.
   - Also keep `readSnapshot` calling `api.snapshot` / `api.call` seamlessly (and export `resetSnapshotDecoderForTest()` or rely on `decoder.clear()` during attach/detach if helpful, without breaking existing callers).
2. **`src/renderer/src/state/sessionStore.ts`** (`:402-436`):
   - Make `attachSessionDeltaTransport(transport: DeltaTransport): () => void` StrictMode-safe with **zero leaked listeners** across `<AexusBotRoot>` unmount:
     - Track `let attachRefCount = 0` and `let isImplicitModuleBind = false`.
     - If the module-load fallback (`:434-436`) binds `window.agents` implicitly at import time, mark `isImplicitModuleBind = true` without keeping `attachRefCount >= 1`.
     - When an explicit caller (`AexusBotRoot`) invokes `attachSessionDeltaTransport(transport)`, if `isImplicitModuleBind` is true (whether same or different transport), clear `isImplicitModuleBind = false`, detach the implicit binding if `transport !== attachedTransport` (or adopt it cleanly into ref-counted ownership), and set `attachRefCount = 1`; subsequent nested/StrictMode calls increment `attachRefCount`.
     - When the returned cleanup runs, decrement `attachRefCount`; once `attachRefCount === 0`, invoke `off()` cleanly and reset `attachedTransport = null` / `detachDeltaListener = null` (zero leaked listeners for Seat 09).
3. **`src/renderer/src/scrollbars.ts`** (`:3-26`):
   - Update signature to:
     ```ts
     export function installTransientScrollbars(root?: Document | HTMLElement | null): () => void
     ```
   - Resolve `const eventTarget: Document | HTMLElement = root ?? document` and `const ownerDoc = eventTarget instanceof Document ? eventTarget : eventTarget.ownerDocument`.
   - Bind `wheel`, `scroll`, `pointerdown`, `pointerout`, `keydown`, `focusin`, `focusout` on `eventTarget` (capture phase), bind `pointerup` and `pointercancel` on `ownerDoc` (so drags releasing outside `root` still end), and `blur` on `ownerDoc.defaultView ?? window`.
   - Guard against duplicate listeners if `installTransientScrollbars()` is called multiple times on the same root (or return a clean teardown that removes all 10 listeners and clears every timeout in `timers`). Zero-arg `installTransientScrollbars()` remains 100% valid.
4. **`src/renderer/src/chat/surfaceMotion.ts`** (`:27-31, 72-125`):
   - Remove the top-level `api.onEvent(...)` (`:86-92`).
   - Add `let scopedRootEl: HTMLElement | null = null`.
   - Export `setSurfaceMotionScopeElement(el: HTMLElement | null): () => void` (sets `scopedRootEl = el`, notifies motion subscribers, and restores `null` on cleanup if unchanged).
   - Export `attachSurfaceMotionTransport(transport: Pick<AgentsApi, 'onEvent'>, rootEl?: HTMLElement | null): () => void` (subscribes to `transport.onEvent`, listens for `desktop:visibility`, writes `data-window-hidden` onto `const target = rootEl ?? scopedRootEl` when present, and **mirrors** `data-window-hidden` onto `document.documentElement` whenever `target?.dataset.hostMode !== 'embedded'` and `document.documentElement.dataset.aexusEmbedded !== 'true'` — so standalone `message-polish.css` hidden-window selectors continue pausing animations, while embedded mode mutates **only** `target`; returns cleanup that unsubscribes and cleans `data-window-hidden` on `target` and standalone `document.documentElement`).
   - Update `isOsWindowHidden(el?: Element | null)` (`:27-29`): check `Boolean(document.hidden)`, nearest `.aexus-bot-root` (`el?.closest?.('.aexus-bot-root') as HTMLElement | null`) or `scopedRootEl` `dataset.windowHidden === 'true'`, OR `document.documentElement.dataset.windowHidden === 'true'` (when no scoped root overrides it).
   - Update `subscribeMotion` (`:94-124`) to observe `scopedRootEl ?? document.documentElement` for `data-window-hidden` (re-binding safely when `setSurfaceMotionScopeElement` updates).
5. **`src/renderer/src/navigation/hubRouter.ts`** (`:504-520`):
   - Remove the bare top-level `ensureGlobalHubEntityEventListener()` invocation at `:520` (or keep it lazy/ref-counted) and export:
     ```ts
     export function installGlobalHubEntityEventListener(): () => void
     ```
   - Use ref-counted attachment (`let hubEntityListenerRefCount = 0`, storing the exact `onHubOpenEntity` callback reference) so mounting `AexusBotRoot` attaches once, StrictMode double-invoke never drops or duplicates the listener, and unmounting all roots removes `window.removeEventListener(HUB_OPEN_ENTITY_EVENT, onHubOpenEntity)` and resets `globalEntityListenerBound = false`.

### 1.4 `R7-UI-02` — Synchronize `src/renderer/src/web/clientId.ts` with `transport.ts`
Currently `src/renderer/src/web/clientId.ts:1-11` reads `sessionStorage.getItem('aexus-bot-client')` directly, diverging from `src/renderer/src/web/transport.ts:66-78` after WebSocket `4000` conflict rotation or sandboxed storage fallback:
1. Replace the implementation in `src/renderer/src/web/clientId.ts` with a direct delegation to `./transport`:
   ```ts
   import { getWebClientId as getTransportWebClientId } from './transport'

   /** Read the active Web client ID owned by `web/transport.ts` (including rotated IDs and memory fallback). */
   export function getWebClientId(): string {
     return getTransportWebClientId()
   }
   ```
2. Verify `src/renderer/src/web/transport.ts` does **not** import `./clientId`, ensuring `architecture-boundaries-test.mjs` stays at `cycles: []`.

---

## 2. Verification

Create `test/seat-r7-02-preload-transport-lifecycle-test.mjs` in isolated temp `AEXUS_BOT_HOME`:
1. **`createAexusBotPreloadApi` Prefix Parity**: invoke with mock `ipcRenderer` and `webUtils` using prefix `'embed-1:'` and verify every `call`, `snapshot`, `rendererReady`, `answerUi`, `openExternal`, `prepareImageDrag`, `startImageDrag`, `onEvent`, `onUiRequest`, and `onImageDragEnd` routes through `'embed-1:<channel>'`, preserves `reply.code` on error, and detaches listeners cleanly.
2. **`configureApiTransport` StrictMode & Restore**: verify swapping `customApi` updates `api` and `window.agents`, StrictMode simulated double-invoke (`mount -> cleanup -> remount`) keeps `customApi` active, and true unmount restores the prior transport.
3. **Teardown Hygiene (`readSnapshot`, `sessionStore`, `scrollbars`, `surfaceMotion`, `hubRouter`)**: verify mounting and unmounting each helper invokes `off()` on `transport.onEvent`, clears intervals/listeners on `document`/`window`/`rootEl`, scopes `data-window-hidden` to `rootEl` (never `document.documentElement`), and detaches cleanly on unmount.
4. **`R7-UI-02` `clientId.ts` Sync**: bundle or import `clientId.ts` + `transport.ts` with mocked/sandboxed `sessionStorage` and verify `getWebClientId()` returns `transport.ts`'s live in-memory rotated client ID.

Run:
```sh
npm run typecheck
npm run build
node test/architecture-boundaries-test.mjs
node test/seat-r7-02-preload-transport-lifecycle-test.mjs
```
