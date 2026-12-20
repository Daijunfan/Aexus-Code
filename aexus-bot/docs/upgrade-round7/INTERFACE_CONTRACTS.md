# Round 7 Frozen Interface Contracts & Parallel Safety Rules

> **Purpose**: Freeze all cross-seat types, helper signatures, IPC/preload channel rules, DOM/portal/observer invariants, CSS token/layout contracts, LOC budgets, and file boundaries so **Seats `01`–`10`** can be launched **all at once in 1 shot** with **zero merge conflicts** and **zero incompatible assumptions**.
> **Scope**: Strictly `/Users/djf/develop/CS/Aexus-Bot` (`v0.58.1`, `main` branch). Zero external-repo references. 100% preservation of standalone Desktop (`src/main/index.ts`), `--web` (`src/main/web/server.ts`), CLI (`bin/agents`), `AEXUS_BOT_HOME`, `nativeSessionRefs`, employee engines, and team/employee identities.

---

## §1. File Ownership & Globally Read-Only Boundaries

1. **Zero File Overlaps (10 Disjoint Seats)**:
   Each of Seats `01`–`10` may create, edit, or delete **only** its own listed files in the matrix below (plus its own **new** `test/seat-r7-XX-*.mjs` test file). **Seat 10** exclusively owns `test/fixtures/e2e-harness.mjs` and the 12 stale `test/seat-*.mjs` files; Seats `01`–`09` must not touch any existing `test/*.mjs` file.

| Seat | Exact Writable Files (Strictly Disjoint) |
|---|---|
| **01** | `src/main/electron/ipc.ts`, `src/main/electron/host.ts` *(new)*, `src/main/index.ts`, `src/main/ui.ts`, `test/seat-r7-01-embedded-main-host-test.mjs` *(new)* |
| **02** | `src/preload/bridge.ts` *(new)*, `src/preload/index.ts`, `src/renderer/src/api.ts`, `src/renderer/src/readSnapshot.ts`, `src/renderer/src/web/clientId.ts`, `src/renderer/src/state/sessionStore.ts`, `src/renderer/src/scrollbars.ts`, `src/renderer/src/chat/surfaceMotion.ts`, `src/renderer/src/navigation/hubRouter.ts`, `test/seat-r7-02-preload-transport-lifecycle-test.mjs` *(new)* |
| **03** | `src/renderer/src/runtime/hostContext.tsx`, `src/renderer/src/runtime/AexusBotRoot.tsx`, `src/renderer/src/runtime/index.ts`, `src/renderer/src/runtime/embedStyles.ts` *(new)*, `src/renderer/src/main.tsx`, `src/renderer/src/App.tsx`, `src/renderer/src/app/AppPreferencesSync.tsx`, `src/renderer/src/app/useAppNavigation.ts`, `src/renderer/src/i18n/index.ts`, `src/renderer/src/components/ErrorBoundary.tsx`, `src/renderer/src/components/useBeforeUnloadGuard.ts`, `src/renderer/src/components/command-palette/usePaletteKeyboardAndPreview.ts`, `test/seat-r7-03-root-scoping-lifecycle-test.mjs` *(new)* |
| **04** | `src/renderer/src/components/HomeView.tsx`, `src/renderer/src/components/home/HomeWorkspaceRail.tsx`, `src/renderer/src/components/home/useHomeNavigationHistory.ts`, `src/renderer/src/components/FileWorkspace.tsx`, `src/renderer/src/library/LibraryFileInspector.tsx`, `src/renderer/src/chat/RichMessageText.tsx`, `src/renderer/src/chat/MessageVisualCard.tsx`, `test/seat-r7-04-embedded-chrome-editor-callback-test.mjs` *(new)* |
| **05** | `src/renderer/src/components/AppSelect.tsx`, `src/renderer/src/components/MessageMenu.tsx`, `src/renderer/src/components/HubQuickPeekDrawer.tsx`, `src/renderer/src/components/HubBotDispatcher.tsx`, `src/renderer/src/components/MessageWorkspace.tsx`, `src/renderer/src/components/ChatQuestions.tsx`, `src/renderer/src/components/ConversationSharedFiles.tsx`, `src/renderer/src/components/ConversationDownload.tsx`, `src/renderer/src/components/EmployeeDeleteDialog.tsx`, `src/renderer/src/components/PrivateConversationFiles.tsx`, `src/renderer/src/components/group/GroupConversationHeader.tsx`, `src/renderer/src/components/group/GroupComposerFooter.tsx`, `src/renderer/src/chat/QuoteSelection.tsx`, `src/renderer/src/chat/quoteSelectionPlacement.ts`, `src/renderer/src/chat/ReplyPreview.tsx`, `src/renderer/src/chat/VoiceRecorder.tsx`, `src/renderer/src/chat/MessageImageViewer.tsx`, `src/renderer/src/chat/MessageAttachments.tsx`, `src/renderer/src/chat/messageExpressionMotion.ts`, `src/renderer/src/chat/sortableListPointer.ts`, `src/renderer/src/chat/sortableListGeometry.ts`, `test/seat-r7-05-scoped-portals-chat-test.mjs` *(new)* |
| **06** | `src/renderer/src/library/LibraryQuickLookModal.tsx`, `src/renderer/src/library/LibraryDialogs.tsx`, `src/renderer/src/library/CloudHostModal.tsx`, `src/renderer/src/library/StorageBreakdownModal.tsx`, `src/renderer/src/components/LibraryAccessDialog.tsx`, `src/renderer/src/components/BotNativeManager.tsx`, `src/renderer/src/components/BotWorkerParts.tsx`, `src/renderer/src/components/bots/ChatSkillBadges.tsx`, `src/renderer/src/components/bots/BotChannelModals.tsx`, `src/renderer/src/components/bots/ChatsSkillModal.tsx`, `src/renderer/src/components/bots/BotEmbeddedView.tsx`, `src/renderer/src/chat/useMessageSurfaceVisible.ts`, `src/renderer/src/chat/useMessageChrome.ts`, `src/renderer/src/chat/ConversationSearch.tsx`, `src/renderer/src/chat/MessageWallpaper.tsx`, `src/renderer/src/components/EmployeeTerminal.tsx`, `src/renderer/src/components/AmbientFeedbackIsland.tsx`, `src/renderer/src/components/BotDirectory.tsx`, `src/renderer/src/components/EngineSettings.tsx`, `src/renderer/src/components/LibraryView.tsx`, `src/renderer/src/components/MessageView.tsx`, `src/renderer/src/components/ShortcutCheatsheetModal.tsx`, `src/renderer/src/components/ChannelPostActions.tsx`, `src/renderer/src/components/ChannelSourcesDialog.tsx`, `src/renderer/src/components/useChannelReading.ts`, `src/renderer/src/components/settings/SettingsAppearanceSection.tsx`, `src/renderer/src/components/private/usePrivateTranscriptDerived.ts`, `src/renderer/src/components/group/GroupComposer.tsx`, `src/renderer/src/components/group/GroupMessageRow.tsx`, `test/seat-r7-06-scoped-portals-observers-test.mjs` *(new)* |
| **07** | `src/renderer/src/styles/tokens.css`, `src/renderer/src/styles/themes.css`, `src/renderer/src/styles/base.css`, `src/renderer/src/styles/standalone-reset.css`, `src/renderer/src/styles/panels.css`, `src/renderer/src/styles/workbench.css`, `src/renderer/src/styles/application-launcher.css`, `src/renderer/src/styles/company-views.css`, `src/renderer/src/styles/team-layout.css`, `src/renderer/src/styles/surfaces.css`, `src/renderer/src/styles/session.css`, `src/renderer/src/styles/chat.css`, `src/renderer/src/styles/shared.css`, `src/renderer/src/styles/collaboration.css`, `src/renderer/src/styles/scrollbars.css`, `src/renderer/src/styles/fragments.css`, `src/renderer/src/styles/ambient-motion.css`, `src/renderer/src/styles/desktop-quit.css`, `src/renderer/src/styles/message-bubble-contour.css`, `test/seat-r7-07-css-scoping-core-test.mjs` *(new)* |
| **08** | `src/renderer/src/styles/audio-playback.css`, `src/renderer/src/styles/avatar-surfaces.css`, `src/renderer/src/styles/board-engine.css`, `src/renderer/src/styles/bot-directory.css`, `src/renderer/src/styles/bot-native-manager.css`, `src/renderer/src/styles/bot-workers.css`, `src/renderer/src/styles/bots-command-craft.css`, `src/renderer/src/styles/channel-access.css`, `src/renderer/src/styles/channel-avatar.css`, `src/renderer/src/styles/channel-discussion.css`, `src/renderer/src/styles/channel-engines.css`, `src/renderer/src/styles/channel-posts.css`, `src/renderer/src/styles/channel-profile.css`, `src/renderer/src/styles/channels.css`, `src/renderer/src/styles/chats-skills.css`, `src/renderer/src/styles/composer-actions.css`, `src/renderer/src/styles/conversation-controls.css`, `src/renderer/src/styles/conversation-notice.css`, `src/renderer/src/styles/conversation-workspaces.css`, `src/renderer/src/styles/creation-forms.css`, `src/renderer/src/styles/emoji-picker.css`, `src/renderer/src/styles/employee-profile.css`, `src/renderer/src/styles/employee-workbench.css`, `src/renderer/src/styles/group-avatar.css`, `src/renderer/src/styles/group-cards.css`, `src/renderer/src/styles/group-chat.css`, `src/renderer/src/styles/group-hub.css`, `src/renderer/src/styles/group-message-layout.css`, `src/renderer/src/styles/group-settings.css`, `src/renderer/src/styles/group-stickers.css`, `src/renderer/src/styles/group-surfaces.css`, `src/renderer/src/styles/group-thread.css`, `src/renderer/src/styles/hub-bridge.css`, `src/renderer/src/styles/library-modals.css`, `src/renderer/src/styles/library-native.css`, `src/renderer/src/styles/math-formula.css`, `src/renderer/src/styles/message-categories.css`, `src/renderer/src/styles/message-collaboration.css`, `src/renderer/src/styles/message-identity.css`, `src/renderer/src/styles/message-management.css`, `src/renderer/src/styles/message-media-layout.css`, `src/renderer/src/styles/message-navigation.css`, `src/renderer/src/styles/message-polish.css`, `src/renderer/src/styles/message-send.css`, `src/renderer/src/styles/message-sorting.css`, `src/renderer/src/styles/message-surface.css`, `src/renderer/src/styles/message-viewport.css`, `src/renderer/src/styles/message-workspace.css`, `src/renderer/src/styles/messages.css`, `src/renderer/src/styles/messenger.css`, `src/renderer/src/styles/native-composer.css`, `src/renderer/src/styles/native-input-context.css`, `src/renderer/src/styles/product-density.css`, `src/renderer/src/styles/rich-message-text.css`, `src/renderer/src/styles/runtime-settings.css`, `src/renderer/src/styles/settings-library-craft.css`, `src/renderer/src/styles/settings-schedules.css`, `src/renderer/src/styles/settings-studio.css`, `src/renderer/src/styles/shared-files.css`, `src/renderer/src/styles/storage-migration.css`, `src/renderer/src/styles/view-preferences.css`, `src/renderer/src/styles/visual-cards.css`, `src/renderer/src/styles/voice-recorder.css`, `src/renderer/src/styles/workspace-chrome.css`, `src/renderer/src/styles/workspace-design.css`, `src/renderer/src/web/web.css`, `test/seat-r7-08-css-scoping-views-test.mjs` *(new)* |
| **09** | `src/renderer/src/embed.ts` *(new)*, `src/main/electron/embed.ts` *(new)*, `src/preload/embed.ts` *(new)*, `test/seat-r7-09-embed-sibling-view-e2e-test.mjs` *(new)* |
| **10** | `test/fixtures/e2e-harness.mjs`, `test/seat-r6-12-web-clientid-auth-parity-test.mjs`, `test/seat-r6-13-external-links-web-parity-test.mjs`, `test/seat-r6-14-a11y-quicklook-dvh-test.mjs`, `test/seat-r3-17-palette-i18n-test.mjs`, `test/seat-r4-07-external-links-parity-test.mjs`, `test/seat-r4-08-a11y-theme-boundary-test.mjs`, `test/seat-r4-10-ui-parity-smoke-test.mjs`, `test/seat-r5-13-frontend-lifecycle-a11y-perf-test.mjs`, `test/seat-24-appstore-and-transport-test.mjs`, `test/seat-27-chats-board-ui-test.mjs`, `test/seat-28-webai-markdown-ui-test.mjs`, `test/seat-29-bots-channels-home-ui-test.mjs` |

2. **Globally Read-Only Files Across ALL 10 Seats**:
   - `AGENTS.md`, `API.md`, `PERMISSIONS.md`, `package.json`, `package-lock.json`, `build.py`, `tsconfig.json`, `electron.vite.config.ts`, `vite.web.config.ts`
   - `src/shared/*`, `src/main/runtime.ts`, `src/main/server.ts`, `src/main/store*.ts`, `src/main/authorization.ts`, `src/main/bot-bridge/electron-host*.ts`
   - `src/renderer/src/i18n/zh-CN.ts` (Seats `01`–`09` must **NOT** introduce any new `uiText('...')` / `t('...')` keys absent from `zh-CN.ts`)
   - `src/renderer/src/styles/plugin-access.css`, `src/renderer/src/pluginHost.tsx`
   - All existing `test/*.mjs` and `test/fixtures/*` **except** the 13 files explicitly assigned to Seat 10 above.

3. **Strict Product & Persistence Boundaries**:
   - Zero external-repository edits or unverified external-host imports; all embeddable entry points live inside `Aexus-Bot` (`src/main/electron/embed.ts`, `src/preload/embed.ts`, `src/renderer/src/embed.ts`).
   - Standalone Desktop (`src/main/index.ts`), `--web` (`src/main/web/server.ts`), CLI (`bin/agents`), `AEXUS_BOT_HOME` layout, `nativeSessionRefs`, employee engines, and existing team/employee identities remain 100% preserved.

---

## §2. Main-Process Embeddable Host & Disposable IPC/Protocol (`SPEC.md §5.1` — Seat 01 -> Seat 09)

1. **`DesktopIpcOptions` & `registerDesktopIpc` (`src/main/electron/ipc.ts`)**:
   - Keep all existing required/optional fields (`getMainWindow`, `rendererHtmlPath`, `remoteWebUrl?`, `electronRendererUrl?`) and add:
     - `isTrustedSender?: (event: Electron.IpcMainEvent | Electron.IpcMainInvokeEvent) => boolean`
     - `ipcChannelPrefix?: string` (default `''` so standalone IPC channels remain unchanged)
   - **`ipcChannelPrefix` End-to-End Parity (Inbound + Outbound)**:
     - Normalize `const prefix = options.ipcChannelPrefix ?? ''`.
     - Prefix **every** inbound `ipcMain` channel:
       - `${prefix}api:request` (`handle`)
       - `${prefix}renderer:ready` (`on`)
       - `${prefix}ui:response` (`on`)
       - `${prefix}shell:openExternal` (`handle`)
       - `${prefix}desktop:prepare-image-drag` (`handle`)
       - `${prefix}desktop:start-image-drag` (`on`)
     - Prefix **every** outbound `webContents.send(...)` channel:
       - `${prefix}desktop:image-drag-end` (in `ipc.ts` on `desktop:start-image-drag` failure)
       - `${prefix}ui:request` (in `src/main/ui.ts` via `setUiRequestChannel(channel)` or `askRenderer` channel routing)
       - `${prefix}api:event` (in `src/main/electron/host.ts` and `src/main/index.ts` event forwarding)
   - **Sender Trust**:
     - When `options.isTrustedSender` is provided, use it for `trusted(event)` (still checking `!contents || contents !== event.sender` when `getMainWindow()` is used unless overridden by `isTrustedSender`), so an embedder `BrowserWindow` loading its own origin is trusted without modifying `RENDERER_HTML_PATH` checks.
   - **Exact Listener Ref `dispose()`**:
     - Store exact listener function references (`onRendererReady`, `onUiResponse`, `onStartImageDrag`).
     - In `dispose()`:
       - `clearInterval(snapshotPruneTimer)`
       - `nativeFileDrag.dispose()`
       - `ipcMain.removeHandler(`${prefix}api:request`)`, `ipcMain.removeHandler(`${prefix}shell:openExternal`)`, `ipcMain.removeHandler(`${prefix}desktop:prepare-image-drag`)`
       - `ipcMain.removeListener(`${prefix}renderer:ready`, onRendererReady)`, `ipcMain.removeListener(`${prefix}ui:response`, onUiResponse)`, `ipcMain.removeListener(`${prefix}desktop:start-image-drag`, onStartImageDrag)`
       - Restore `setViewGuard(async () => {})`, `setUiHandler(...)` (default no-window error thrower), `setFileRevealer(undefined)` / default, `setFileOpener(undefined)` / default, and `setUiRequestChannel('ui:request')` so teardown leaves zero stale main-process callbacks.

2. **`askRenderer` & Outbound `ui:request` Channel (`src/main/ui.ts`)**:
   - Export `setUiRequestChannel(channel: string): void` (default `'ui:request'`), or accept an optional `channel` in `askRenderer(op, args, timeoutMs, channel?)` so `registerDesktopIpc` / `EmbeddedBotHost` can configure `${prefix}ui:request` and restore `'ui:request'` on `dispose()`.
   - Preserve existing `setPrimaryWindow`, `rendererReady`, `setRendererReady`, `resolveUiRequest`, and `askRenderer` default signature (`askRenderer<T>(op, args?, timeoutMs?)`).

3. **Re-Entrant `registerAgentsMediaProtocol` (`src/main/electron/ipc.ts`)**:
   ```ts
   export function registerAgentsMediaProtocol(options: {
     getMainWindow: () => BrowserWindow | undefined
     electronRendererUrl?: string
     isAllowedInitiator?: (origin: string | undefined) => boolean
   }): { dispose: () => void }
   ```
   - Must be safely re-entrant/replaceable within one Electron process **without** calling `protocol.handle('agents-media', ...)` twice on the same scheme when an instance already registered it (e.g., maintain a module-level active handler ref swapped by the latest registration and restored/cleared on `dispose()`, calling `protocol.handle` once or `protocol.unhandle` cleanly if supported).
   - When `options.isAllowedInitiator` is provided, allow the request initiator when `options.isAllowedInitiator(initiator)` returns `true`.

4. **Embeddable Main-Process Host (`src/main/electron/host.ts`)**:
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
   - **Isolation Boundary**: `src/main/electron/host.ts` must **never** import `src/main/index.ts`, must **never** call `app.requestSingleInstanceLock()`, `app.quit()`, `app.exit()`, `BrowserWindow` creation, or install application menus/tray/SIGTERM hooks.
   - `start()` wires `setPrimaryWindow`, `registerDesktopIpc` (with `ipcChannelPrefix`, `isTrustedSender`), `registerAgentsMediaProtocol` (with `isAllowedMediaInitiator`), `setVisualHtmlRenderer`, `ElectronNativeWebHost`, `setNativeWebHost`, `attachPluginDesktop`, and `startRuntimeAsync(...)` (forwarding coalesced events to `${prefix}api:event` on the attached window and invoking `options.onEvent?.(channel, ipcPayload)`).
   - `stop(saved)` runs clean ordered teardown: close plugin windows, stop runtime, `nativeWebHost?.dispose()`, `setNativeWebHost(null)`, `offscreenRenderPool.dispose()`, `pluginDesktop?.dispose()`, `mediaProtocol.dispose()`, `desktopIpc.dispose()`, and clear window ref.
   - `src/main/index.ts` remains 100% intact for standalone app lifecycle (`requestSingleInstanceLock`, tray, `before-quit`, `activate`, `second-instance`, `SIGTERM`, `AEXUS_BOT_HIDDEN`, `AEXUS_BOT_BACKGROUND_START`).

5. **Main Embed Barrel (`src/main/electron/embed.ts` — Seat 09)**:
   - Imports **only** `./host` and `electron` (`protocol`). **Never** imports `../index`.
   - Exports:
     - `registerAgentsMediaScheme(): void` — calls `protocol.registerSchemesAsPrivileged([{ scheme: 'agents-media', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true, corsEnabled: true } }])` (guarded/idempotent pre-`app.whenReady()`).
     - `createEmbeddedBotHost`, `type EmbeddedBotHost`, `type EmbeddedBotHostOptions` re-exported from `./host`.

---

## §3. Preload Bridge, Transport, Snapshot & Module Teardown (`SPEC.md §5.2` — Seat 02 -> Seats 03, 09)

1. **Reusable Preload Bridge Factory (`src/preload/bridge.ts` & `src/preload/index.ts`)**:
   ```ts
   export function createAexusBotPreloadApi(
     ipcRenderer: Electron.IpcRenderer,
     webUtils: Electron.WebUtils,
     channelPrefix = '',
   ): AgentsApi
   ```
   - Prefixes **all** `invoke`/`send`/`on` channel names with `${channelPrefix}` to match §2 (`${channelPrefix}renderer:ready`, `${channelPrefix}api:request`, `${channelPrefix}api:event`, `${channelPrefix}ui:request`, `${channelPrefix}ui:response`, `${channelPrefix}shell:openExternal`, `${channelPrefix}desktop:prepare-image-drag`, `${channelPrefix}desktop:start-image-drag`, `${channelPrefix}desktop:image-drag-end`).
   - `src/preload/index.ts` delegates to `createAexusBotPreloadApi(ipcRenderer, webUtils)` and keeps `agentsDesktopQuit` + `agents` exposed via `contextBridge.exposeInMainWorld(...)` unchanged for standalone Desktop.
   - `src/preload/embed.ts` (Seat 09) re-exports `createAexusBotPreloadApi` from `./bridge` (no top-level `contextBridge` side effect).

2. **StrictMode-Safe Transport Configuration (`src/renderer/src/api.ts`)**:
   ```ts
   export function configureApiTransport(customApi: AgentsApi): () => void
   ```
   - Returns a cleanup function that restores `activeTransport` and `window.agents` to the previous transport **only** if that specific configuration token/ref is still active (so React 18 `<StrictMode>` double-invoke mount -> cleanup -> remount never clobbers the active transport, while genuine unmount or `host.transport` swap cleanly restores the prior transport!).

3. **Snapshot Transport Lifecycle (`src/renderer/src/readSnapshot.ts`)**:
   ```ts
   export function attachSnapshotTransport(
     transport: Pick<AgentsApi, 'onEvent' | 'snapshot' | 'call'>,
     rootEl?: HTMLElement | null,
   ): () => void
   ```
   - Attaches `transport.onEvent(...)` (`client:connected` / `client:authentication` decoder reset) and the `30000ms` prune `setInterval(...)` (checking `document.hidden`, `rootEl?.dataset?.windowHidden === 'true'`, or fallback `document.documentElement?.dataset?.windowHidden === 'true'`) with a returned cleanup function that unsubscribes `onEvent` and clears the interval.
   - Keep zero-config module-level fallback only when no explicit `attachSnapshotTransport` attachment is active, and avoid leaking duplicate intervals/listeners across mount/unmount cycles.

4. **Session Delta Transport (`src/renderer/src/state/sessionStore.ts`)**:
   - Preserve `attachSessionDeltaTransport(transport)` returning `() => void`, ensure `triggerSnapshotFallback` uses `attachedTransport` safely, and track explicit `attachSessionDeltaTransport` caller ref-counts cleanly:
     - `sessionStore.ts` MUST NOT let its module-load fallback keep `attachRefCount >= 1` after `AexusBotRoot` unmounts; the first explicit `attachSessionDeltaTransport(...)` call must detach/replace any implicit module-load listener so `embed.ts` + `<AexusBotRoot>` mount/unmount leaves **0** leaked `api.onEvent` listeners (and StrictMode double-invoke re-attaches cleanly).

5. **Scoped Transient Scrollbars (`src/renderer/src/scrollbars.ts`)**:
   ```ts
   export function installTransientScrollbars(root?: Document | HTMLElement | null): () => void
   ```
   - Zero-arg `installTransientScrollbars()` continues to work in standalone `main.tsx` (returning cleanup).
   - When given an `HTMLElement` (`rootEl`), binds DOM listeners (`wheel`, `scroll`, `pointerdown`, `pointerup`, `pointercancel`, `pointerout`, `keydown`, `focusin`, `focusout`) to `rootEl` (with `window` `blur` tracked for cleanup) and clears all pending reveal timers + removes every listener in the returned `() => void`.

6. **Scoped Surface Motion (`src/renderer/src/chat/surfaceMotion.ts`)**:
   ```ts
   export function attachSurfaceMotionTransport(
     transport: Pick<AgentsApi, 'onEvent'>,
     rootEl?: HTMLElement | null,
   ): () => void
   export function setSurfaceMotionScopeElement(el: HTMLElement | null): () => void
   ```
   - In embedded mode (`rootEl` supplied and `rootEl.dataset.hostMode === 'embedded'`), `desktop:visibility` updates write `data-window-hidden` onto `rootEl` ONLY (never `document.documentElement`), and `isOsWindowHidden()` / `subscribeMotion` observe `rootEl`.
   - In standalone mode (`mode === 'standalone'`), mirror `data-window-hidden` onto `document.documentElement` as well as `rootEl` so standalone `message-polish.css` hidden-window rules continue to pause animations.
   - Detach `api.onEvent` cleanly via the returned cleanup function; keep module-level fallback only when no scoped root/transport is attached.

7. **Ref-Counted Global Hub Listener (`src/renderer/src/navigation/hubRouter.ts`)**:
   ```ts
   export function installGlobalHubEntityEventListener(): () => void
   ```
   - Idempotent ref-counted attachment/detachment of `window.addEventListener(HUB_OPEN_ENTITY_EVENT, ...)` so `AexusBotRoot` unmounting removes the listener when the last consumer unmounts (preserving standalone auto-install if not explicitly managed).

8. **Canonical Web Client ID (`src/renderer/src/web/clientId.ts`)**:
   - `getWebClientId(): string` delegates directly to `getWebClientId()` in `./transport` (`src/renderer/src/web/transport.ts`) instead of reading `sessionStorage.getItem('aexus-bot-client')` directly, ensuring WebSocket `4000` conflict rotation and sandboxed-storage fallback stay consistent everywhere.

---

## §4. `HostRuntimeContext`, `AexusBotRoot`, Chrome & Observer Scoping (`SPEC.md §5.3` — Seat 03 -> Seats 04, 05, 06, 09)

1. **`src/renderer/src/runtime/hostContext.tsx` Contract**:
   ```ts
   export type AexusBotHandle = {
     flush: () => Promise<void>
     hasDirtyState: () => boolean
     getView: () => Promise<import('../../../shared/view').ViewState>
     navigate: (
       cmd: 'view.open' | 'view.select' | 'view.close',
       args?: Record<string, unknown>,
     ) => Promise<unknown>
   }

   export type AexusBotHostConfig = {
     mode: 'standalone' | 'embedded'
     visible?: boolean // default true
     portalContainer?: HTMLElement | null
     chrome?: {
       showWindowHeader?: boolean // default: isStandalone
       showWorkspaceToolbar?: boolean // default: true
       showTrafficLights?: boolean // default: isStandalone && desktop && macos
       showGlobalSearch?: boolean // default: isStandalone
     }
     themeSource?: 'self' | 'host'
     hostTheme?: 'light' | 'dark'
     shortcuts?: {
       captureCommandPalette?: boolean
       captureHistory?: boolean
       captureZoom?: boolean
       captureSettings?: boolean
     }
     transport?: AgentsApi
     callbacks?: {
       onOpenFileInEditor?: (req: { path: string; hostId?: string; line?: number }) => void
       onBadgeChange?: (badge: { unread: number; working: number }) => void
       onDirtyStateChange?: (dirty: boolean) => void
       onReloadRequested?: () => void
       onReady?: (handle: AexusBotHandle) => void
     }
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
   - **Required Helper Exports (`src/renderer/src/runtime/hostContext.tsx` & re-exported via `src/renderer/src/runtime/index.ts`)**:
     - `usePortalContainer(): HTMLElement` — returns `host.portalContainer ?? resolveScopedPortalContainer(host.rootElement)` (never `?? host.rootElement`).
     - `useHostRootElement(): HTMLElement | null` — returns `host.rootElement`.
     - `resolveScopedRoot(el?: Element | null): HTMLElement` — returns `el?.closest<HTMLElement>('.aexus-bot-root') ?? document.querySelector<HTMLElement>('.aexus-bot-root') ?? document.documentElement`.
     - `resolveScopedPortalContainer(el?: Element | null): HTMLElement` — resolves `const root = resolveScopedRoot(el)`, returns `root.querySelector<HTMLElement>(':scope > .aexus-bot-portal-host') ?? (root !== document.documentElement ? root : document.body)`.
     - Note for Seat 05/06/04: Pure utility `.ts` modules (outside React components, e.g., `quoteSelectionPlacement.ts`, `messageExpressionMotion.ts`, `sortableListPointer.ts`, `sortableListGeometry.ts`) MUST use `resolveScopedRoot(el)` / `resolveScopedPortalContainer(el)` rather than querying `document.body` or `document.documentElement` directly!

2. **`AexusBotRoot` Lifecycle, Transport Order & DOM Structure (`src/renderer/src/runtime/AexusBotRoot.tsx`)**:
   - **Pre-Child Synchronous Transport**: `AexusBotRoot` MUST synchronously apply `host.transport` via `configureApiTransport(host.transport)` **before** rendering `<App />` (guarded by ref-counted cleanup in `useLayoutEffect` so StrictMode double-invoke never breaks initial `App.tsx` / `useAppSync.ts` / `HomeView.tsx` child effects, and genuine unmount/transport swap restores cleanly).
   - **Embedded Root Marker (`data-aexus-embedded="true"`)**: When `resolved.mode === 'embedded'`, `AexusBotRoot` MUST ref-count `document.documentElement.dataset.aexusEmbedded = 'true'` in `useLayoutEffect` and delete `document.documentElement.dataset.aexusEmbedded` cleanly when the last embedded instance unmounts.
   - **DOM Structure**:
     ```tsx
     <div
       ref={rootRef}
       className="aexus-bot-root"
       data-host-mode={resolved.mode}
       data-host-visible={resolved.visible ? 'true' : 'false'}
     >
       <ErrorBoundary
         onReload={
           resolved.mode === 'embedded'
             ? resolved.callbacks.onReloadRequested
             : undefined
         }
       >
         <App />
       </ErrorBoundary>
       <div ref={portalRef} className="aexus-bot-portal-host" />
     </div>
     ```
     - `ErrorBoundary` receives `onReload={resolved.mode === 'embedded' ? resolved.callbacks.onReloadRequested : undefined}` and, when `mode === 'embedded'` and `onReloadRequested` is omitted, falls back to `this.handleReset()` (via `HostRuntimeContext` / embedded mode check) — **never** calling `window.location.reload()`.
   - **Layout-Effect Lifecycle Attachments**: In `useLayoutEffect`, `AexusBotRoot` attaches and cleans up:
     - `attachSessionDeltaTransport(api)`
     - `attachSurfaceMotionTransport(api, rootEl)`
     - `attachSnapshotTransport(api, rootEl)`
     - `installTransientScrollbars(rootEl)` (in `embedded` mode, or `standalone` if not already installed by `main.tsx`)
     - `installGlobalHubEntityEventListener()`
   - **`AexusBotHandle` (`onReady`)**: Once mounted, invokes `callbacks.onReady?.(handle)` exposing:
     - `flush()`: flushes dirty workspaces/plugins cleanly (reusing the same `askRenderer('flush')` / UI flush protocol or registered flushers).
     - `hasDirtyState()`: synchronous `hasDirtyState()` across all registered `useBeforeUnloadGuard` predicates.
     - `getView()`: `api.call('view.get')` (or current ViewState).
     - `navigate(cmd, args)`: `api.call(cmd, args)`.
   - **`App.tsx`**: No longer duplicates `<ErrorBoundary>` outside `.aexus-bot-root` if `AexusBotRoot` owns it inside `.aexus-bot-root` (Seat 10 aligns `seat-r4-08` accordingly).

3. **Zero `document.documentElement` Leakage in Embedded Mode (Seat 03)**:
   - `AppPreferencesSync.tsx`:
     - When `host.mode === 'embedded'`: mutate **only** `rootElement` (`dataset.theme`, `dataset.shellTheme`, `--page-zoom`, `--custom-theme-color`, `--custom-theme-accent`, `--link-inapp-color`, `--link-external-color`). **Skip** mutating `document.documentElement.style.zoom`, `.style.width`, `.style.height`, `.style.minHeight`, and **skip** mutating `document.documentElement.dataset.*` / `.style`.
     - When `host.mode === 'standalone'`: mirror onto both `rootElement` and `document.documentElement` (preserving existing standalone CSS zoom & theme behavior).
   - `useAppNavigation.ts`: writes `data-presentation` to `rootElement` (and `document.documentElement` **only** when `host.mode === 'standalone'`).
   - `i18n/index.ts`: sets `lang` on active standalone `document.documentElement` only in standalone mode (or exposes scoped target / `setLanguageScopeElement` so embedded instances set `lang` on `rootElement`, never overwriting host `<html>` `lang`).
   - `usePaletteKeyboardAndPreview.ts`: previews/restores `dataset.theme` and `dataset.shellTheme` on `resolveScopedRoot(inputRef.current)` (and `document.documentElement` only in standalone mode).

4. **Dirty-Check Registry (`useBeforeUnloadGuard.ts` + `hostContext.tsx` — Seat 03)**:
   - `useBeforeUnloadGuard(dirty: boolean | (() => boolean))` reads `useHostRuntime()`.
   - When `host.mode === 'embedded'`: registers `() => (typeof current.current === 'function' ? current.current() : current.current)` via `host.registerDirtyCheck(...)` and does **not** attach `window.addEventListener('beforeunload', ...)`. Invokes `callbacks.onDirtyStateChange?.(hasDirtyState())` on state transitions/registrations.
   - When `host.mode === 'standalone'`: preserves `window.addEventListener('beforeunload', ...)`.

5. **`main.tsx` Direct Imports & Embedded Styles Bundle (`src/renderer/src/main.tsx` & `src/renderer/src/runtime/embedStyles.ts` — Seat 03 -> Seat 09)**:
   - **`main.tsx` Direct CSS Imports Preserved**: `src/renderer/src/main.tsx` MUST keep its direct `./styles/*.css` and `./web/web.css` imports intact (scraped directly by 30+ existing static tests).
   - **`embedStyles.ts`**: Independently imports all embeddable `@layer` stylesheets in exact cascade order (including the 14 component stylesheets — `bot-directory.css`, `channel-avatar.css`, `channel-engines.css`, `composer-actions.css`, `group-message-layout.css`, `group-stickers.css`, `group-surfaces.css`, `math-formula.css`, `message-collaboration.css`, `message-identity.css`, `message-media-layout.css`, `message-viewport.css`, `native-input-context.css`, `rich-message-text.css` — plus `styles/message-bubble-contour.css` and all other `./styles/*.css` from `main.tsx`) **EXCEPT**:
     - `./styles/standalone-reset.css`
     - `./styles/plugin-access.css`
     - `./web/web.css`
   - Used by `src/renderer/src/embed.ts` (Seat 09).

6. **Embedded Chrome Toolbar, Scoped Shortcuts & `onOpenFileInEditor` (`Seat 04`)**:
   - **`HomeWorkspaceRail.tsx`**:
     - Renders `<header className="company-header">` whenever `host.chrome.showWindowHeader || host.chrome.showWorkspaceToolbar`.
     - Sets `data-embedded-toolbar={!host.chrome.showWindowHeader ? 'true' : undefined}` on `<header className="company-header">`.
     - Keeps Settings, Library, Back/Forward, Plugins, and `GlobalActivityPill` accessible when `showWindowHeader === false && showWorkspaceToolbar === true`.
   - **Scoped Shortcuts & Queries (`useHomeNavigationHistory.ts`, `HomeView.tsx`)**:
     - Scope `HomeView.tsx` `.view-preferences-panel` queries to `resolveScopedRoot(...)` (never bare `document.querySelector`).
     - In `useHomeNavigationHistory.ts`, when `mode === 'embedded'`, attach `keydown` listener to `rootElement` (or check `rootElement?.contains(event.target)` / host focus containment) and honor `host.shortcuts.captureCommandPalette`, `captureHistory`, `captureSettings`, `captureZoom` flags cleanly without stealing shortcuts from sibling host views.
   - **`onOpenFileInEditor` Wiring (`FileWorkspace.tsx`, `LibraryFileInspector.tsx`, `RichMessageText.tsx`, `MessageVisualCard.tsx`)**:
     - Whenever `host.callbacks.onOpenFileInEditor` is provided, wire explicit file-open-in-editor actions from file inspector / workspace / message file/code links / visual cards to invoke `host.callbacks.onOpenFileInEditor(req)` instead of failing or forcing external-only flows.
     - `LibraryFileInspector` (`Seat 04`) calls `onOpenFileInEditor({ path: target.initialFile })` (never accessing nonexistent `target.hostId`).
     - `RichMessageText` (`Seat 04`) uses a conditional `urlTransform` preserving `file:` ONLY when `onOpenFileInEditor` is active (keeping `file:` blocked otherwise).
     - Move `FileWorkspace.tsx` module-level `let latestDeleted: object | undefined` into component-scoped `useRef` so unmounting/remounting leaves zero stale module state.

7. **Portal Containment & Root-Scoped Observers (`Seat 05` & `Seat 06`)**:
   - **All 26+ `createPortal(..., document.body)`** components across Seats 05 and 06 MUST target `usePortalContainer()` (or `resolveScopedPortalContainer(triggerEl)` when outside React context).
   - **All `document.body.append(...)`** helpers (`MessageImageViewer.tsx`, `MessageAttachments.tsx`, `messageExpressionMotion.ts`, `sortableListPointer.ts`, `sortableListGeometry.ts`) MUST append into `resolveScopedPortalContainer(...)` and clean up on unmount/teardown.
   - **All `MutationObserver` / DOM queries on `document.documentElement` / `document.body`** (`useMessageSurfaceVisible.ts`, `BotEmbeddedView.tsx`, `quoteSelectionPlacement.ts`, `ChannelSourcesDialog.tsx`, `EmployeeTerminal.tsx`, `MessageWallpaper.tsx`, `useMessageChrome.ts`, `ConversationSearch.tsx`, `AmbientFeedbackIsland.tsx`, `ShortcutCheatsheetModal.tsx`, etc.) MUST scope to `resolveScopedRoot(el)` / `resolveScopedPortalContainer(el)` and clean up listeners on unmount (including `quoteSelectionPlacement.ts` resize listener).
   - **`BotEmbeddedView.tsx` & `useMessageSurfaceVisible.ts` (`[data-host-visible="false"]`)**:
     - `BotEmbeddedView.tsx` reads `const host = useHostRuntime()`, gates `shouldAttach` on `host.visible` (immediately calling `detach()` when `host.visible === false`), observes `resolveScopedPortalContainer(hostRef.current)` / `resolveScopedRoot(hostRef.current)` instead of `document.body`, and measures zoom from `resolveScopedRoot(hostRef.current)` (not `document.documentElement`).
     - `useMessageSurfaceVisible.ts` treats `[data-host-visible="false"]` (via `resolveScopedRoot(el)`) as `visible: false`, observes `data-presentation` and `data-host-visible` on `resolveScopedRoot(el)`, and scopes modal/menu queries to `resolveScopedRoot(el)`.

---

## §5. CSS Layer, Collapse-Safe Sizing, Viewport Vars & Token Scoping (`SPEC.md §5.4` — Seats 07 & 08)

1. **Viewport & Overlay Custom Properties (`styles/base.css`)**:
   - On `.aexus-bot-root`:
     ```css
     --aexus-vw: var(--web-vw, 100vw);
     --aexus-vh: var(--web-vh, 100dvh);
     --aexus-overlay-pos: fixed;
     ```
   - On `.aexus-bot-root[data-host-mode="embedded"]`:
     ```css
     display: flex;
     flex-direction: column;
     width: 100%;
     height: 100%;
     min-width: 0;
     min-height: 0;
     position: relative;
     isolation: isolate;
     contain: layout style;
     container-type: size;
     --aexus-vw: 100cqw;
     --aexus-vh: 100cqh;
     --aexus-overlay-pos: absolute;
     ```
     *(The explicit `display: flex; flex-direction: column; width: 100%; height: 100%; min-width: 0; min-height: 0;` prevents `container-type: size` height collapse to `0px` inside bounded-height host flex/grid panes.)*

2. **Portal Host & Embedded Toolbar (`styles/base.css` & `styles/workbench.css` / `styles/company-views.css`)**:
   - `.aexus-bot-portal-host`:
     - Standalone (`.aexus-bot-root[data-host-mode="standalone"] > .aexus-bot-portal-host` or default): `position: fixed; inset: 0; pointer-events: none; z-index: 9000;`
     - Embedded (`.aexus-bot-root[data-host-mode="embedded"] > .aexus-bot-portal-host`): `position: absolute; inset: 0; pointer-events: none; z-index: 9000; overflow: hidden;`
     - `.aexus-bot-portal-host > * { pointer-events: auto; }`
   - `.company-header[data-embedded-toolbar="true"]`:
     ```css
     -webkit-app-region: no-drag;
     padding-left: 12px;
     padding-right: 12px;
     ```
     *(Removes the macOS 86px traffic-light inset when the host owns the outer window titlebar.)*

3. **Token & Root Selector Scoping (Zero `:root` Leakage When Embedded — Seats 07, 08 & 10)**:
   - In `tokens.css` & `themes.css`, scope all root token blocks (`:root`, `:root[data-shell-theme=...]`, `:root[data-theme=...]`, etc.) to:
     `:is(.aexus-bot-root, :root:not([data-aexus-embedded="true"]))[...]` (and `:is(.aexus-bot-root, :root:not([data-aexus-embedded="true"]))` for defaults).
     - Why: Zero `:has()`, preserves standalone component test harnesses + `WebGate`/`desktopQuit` (which render outside or before `.aexus-bot-root`), while `AexusBotRoot` ref-counts `data-aexus-embedded="true"` in embedded mode so embedded host apps have **zero** `:root` token leakage!
   - Replace bare `:root[...]` / `html[...]` / `body[...]` selectors across `styles/*.css` (Seats 07 & 08) with `:is(.aexus-bot-root, :root:not([data-aexus-embedded="true"]))[...]` or `.aexus-bot-root[...]` (except `standalone-reset.css` and `desktop-quit.css`, which are standalone-only and excluded from `embedStyles.ts`).
   - In `message-polish.css`, scope `:1496,1500,1503,1506` (`html:not([data-window-hidden="true"]) ...`) with `.aexus-bot-root:not([data-window-hidden="true"])` / `:is(.aexus-bot-root, :root:not([data-aexus-embedded="true"])):not([data-window-hidden="true"])`.
   - In `src/renderer/src/web/web.css` (Seat 08):
     - Wrap `web/web.css` in `@layer views` (NOT `@layer surfaces`).
     - Fix both `left:8vw` and `top:9vh` at line `:62` (`left:min(8vw,calc(var(--aexus-vw,var(--web-vw,100vw)) * 0.08)); top:min(9vh,calc(var(--aexus-vh,var(--web-vh,100dvh)) * 0.09))` or `calc(var(--web-vw, 100vw) * 0.08)` / `calc(var(--web-vh, 100dvh) * 0.09)` — zero raw `vw`/`vh`).
     - Update line `:81` `body>:is(...)` to `:is(body, .aexus-bot-portal-host)>:is(...)`.
   - Replace remaining raw `100vh` / `vh` / `100vw` / `100dvh` overlay & container sizing rules (`R6-UI-05` residual + `R7-CSS-01/02`) with `var(--aexus-vh)` / `var(--aexus-vw)` / `100%` / `cqw` / `cqh` and `position: var(--aexus-overlay-pos, fixed)` for overlay backdrops so embedded overlays stay strictly inside `.aexus-bot-portal-host` and `--web` mobile viewports never clip.
   - **Test Parity Contract (`Seat 10`)**: `test/seat-r6-14-a11y-quicklook-dvh-test.mjs` (`Seat 10`) MUST accept `var(--(aexus|web)-vh, 100dvh)` on `workbench.css`, `panels.css`, `message-management.css`, and `group-chat.css`.

---

## §6. Frozen LOC Budgets, i18n Freeze & Architecture Boundary (`SPEC.md §5.5`)

1. **Frozen File LOC Caps (Must Not Be Exceeded)**:
   - `src/renderer/src/library/LibraryQuickLookSidebar.tsx` `<= 750` LOC (globally read-only in Round 7; currently `685`)
   - `src/renderer/src/library/LibraryShelfItems.tsx` `<= 300` LOC (globally read-only; currently `280`)
   - `src/renderer/src/library/LibrarySubfolderItems.tsx` `<= 320` LOC (globally read-only; currently `298`)
   - `src/renderer/src/components/MessageView.tsx` `<= 750` LOC (Seat 06; currently `693`)
   - `src/renderer/src/components/FileWorkspace.tsx` `<= 500` LOC (Seat 04; currently `364`)
   - `src/renderer/src/components/HomeView.tsx` `<= 550` LOC (Seat 04; currently `433`)
   - `src/renderer/src/components/home/HomeWorkspaceRail.tsx` `<= 250` LOC (Seat 04; currently `159`)

2. **Frozen i18n Rule**:
   - `src/renderer/src/i18n/zh-CN.ts` is **globally read-only** across all 10 seats.
   - Seats `01`–`09` **must NOT** introduce any new `uiText('...')` / `t('...')` string literal not already present in `src/renderer/src/i18n/zh-CN.ts`; verify via `node test/language-coverage-test.mjs`.

3. **Zero-Cycle Architecture Boundary**:
   - `node test/architecture-boundaries-test.mjs` MUST continue to pass with `cycles: []` (`src/main/electron/embed.ts` must never import `src/main/index.ts`; `src/renderer/src/runtime/hostContext.tsx` must stay a leaf relative to `App.tsx`, `HomeView.tsx`, and feature components).

---

## §7. Embed Barrel Exports (`SPEC.md §3.7` — Seat 09)

1. `src/renderer/src/embed.ts`:
   - Imports `./runtime/embedStyles` (no `standalone-reset.css`, no `web/web.css`, no `plugin-access.css`).
   - Re-exports `AexusBotRoot`, `HostRuntimeContext`, `HostRuntimeProvider`, `resolveHostRuntime`, `useHostRuntime`, `usePortalContainer`, `useHostRootElement`, `resolveScopedRoot`, `resolveScopedPortalContainer`, `type AexusBotHostConfig`, `type AexusBotHandle`, `type ResolvedHostRuntime` from `./runtime` and `type AgentsApi` from `./api`.
   - Must **not** execute `createRoot(...)` or mutate `document.documentElement` at module evaluation time.
2. `src/preload/embed.ts`:
   - Re-exports `createAexusBotPreloadApi` from `./bridge` (no top-level `contextBridge.exposeInMainWorld`).
3. `src/main/electron/embed.ts`:
   - Exports `registerAgentsMediaScheme` and re-exports `createEmbeddedBotHost`, `type EmbeddedBotHost`, `type EmbeddedBotHostOptions` from `./host` (never imports `src/main/index.ts`).
