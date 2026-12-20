# Seat 24 — Renderer Core Shell, `App.tsx` Host Decoupling, State Store & Web Transport

## 1. Seat Identity & Wave
- **Seat**: `24` (`SEAT-24`)
- **Title**: Renderer Core Shell, `App.tsx` Host Decoupling, State Store & Web Transport
- **Execution Wave**: **Wave 3a** (depends on Wave 1/2 `store:changed` `{ revision, changes, resync }` delta contract from Seats 03/05/06 and Web WS `ready { seq }` contract from Seat 04; **MUST complete before Wave 3b Seats 25–30 run**)
- **Dependencies**:
  - **Seat 03 / Seat 04 / Seat 05** (`store:changed` delta payload `{ revision, changes, resync }` & Web WS `seq` protocol)
  - **Outbound to Wave 3b (`Seats 25, 26, 27, 28, 29, 30`)**: Stable selector hooks exported from `src/renderer/src/state/appStore.ts` (`usePreferencesSlice`, `useEmployeesMap`, `useEmployeeIds`, `useEmployeeEngines`, `useEmployeeById`, `useAvatarCatalog`, `useLastEmployeeTemplate`) + `sessionStore.ts` + `App.tsx` `*Host` decoupling contract.

---

## 2. Assigned Audit Findings

| Canonical ID | Summary | Exact File Paths, Symbols & Line Ranges | Verified Root Cause |
|---|---|---|---|
| `R2-WEB-01` (High) | WebSocket `lastEventSeq` never resets after Core server epoch restart | `src/renderer/src/web/transport.ts` (`dispatchIncomingEvent`:80–84, `connect`:145, `onmessage`:155–172, `onclose`:177–182, `logoutWeb`:223–231) | `transport.ts` only updates `lastEventSeq` monotonically upward (`if (typeof value.seq === 'number' && value.seq > lastEventSeq) lastEventSeq = value.seq` at lines `81`, `157`, `166`). When the Core Web server restarts while a browser tab/cookie stays open, server `eventSeq` restarts at `0` while browser `lastEventSeq` remains e.g. `500`. On reconnect (`?since=500`), `web/server.ts:435` emits `ready { seq: 0 }` and `store:changed { resync: true }`, leaving `lastEventSeq = 500` stuck across subsequent drops until >500 new events accumulate, causing repeated full resyncs. Also `logoutWeb()` (`223–231`) does not reset `lastEventSeq = 0`. |
| `R2-WEB-01` (Medium) | `useEmployeeById` unstable subscribe/snapshot closures cause per-render re-subscription | `src/renderer/src/state/appStore.ts` (`useEmployeeById`:531–537) | `useEmployeeById(id)` creates fresh inline arrow functions `(listener) => appStore.subscribeEmployee(id, listener)` and `() => appStore.getEmployeeById(id)` on every render, causing React's `useSyncExternalStore` to unsubscribe and re-subscribe on every render of any component reading `useEmployeeById(id)`. |
| `R2-BLT-01` + `SEAT-14 §4.1` | `App.tsx` (**1,385 LOC**) bloat + `*Host` wrappers calling `useStoreSnapshot()` for Wave 3b views | `src/renderer/src/App.tsx` (`HomeViewHost`:260–263, `ChatsViewHost`:265–268, `ChannelConversationHost`:270–281, `BotChannelConversationHost`:283–295, `DotGrokConversationHost`:297–312, `ViewedPrivateConversation`:359–364, `AppContent`:366–1377) | 1. `App.tsx` mixes delta-merge sync (`426–597`), optimistic view navigation (`639–939`), stage memoization (`1181–1296`), preferences/theme/zoom DOM effects (`142–257`), and 6 `*Host` wrappers in 1,385 LOC.<br>2. `HomeViewHost`, `ChatsViewHost`, `ChannelConversationHost`, `BotChannelConversationHost`, and `DotGrokConversationHost` still subscribe to `useStoreSnapshot()` in order to pass `store={store}` to Wave 3b views, forcing full view-tree re-renders on every unrelated store tick.<br>3. `appStore.ts` lacks a selective `useLastEmployeeTemplate()` hook needed by `HomeView` to drop its `store` dependency. |

---

## 3. Disjoint File Ownership

### Writable Files (`Seat 24` Only — 68 Existing + New `app/` Submodules & Tests)
- `src/renderer/index.html`
- `src/renderer/plugin-host.html`
- `src/renderer/src/App.tsx`
- `src/renderer/src/api.ts`
- `src/renderer/src/assets/plugins.css`
- `src/renderer/src/components/AmbientFeedbackIsland.tsx`
- `src/renderer/src/components/AppSelect.tsx`
- `src/renderer/src/components/BackButton.tsx`
- `src/renderer/src/components/CategoryEditor.tsx`
- `src/renderer/src/components/Dropdown.tsx`
- `src/renderer/src/components/EmployeePortrait.tsx`
- `src/renderer/src/components/EngineData.tsx`
- `src/renderer/src/components/EngineMark.tsx`
- `src/renderer/src/components/EngineSettings.tsx`
- `src/renderer/src/components/EngineTools.tsx`
- `src/renderer/src/components/Icon.tsx`
- `src/renderer/src/components/ModelSelect.tsx`
- `src/renderer/src/components/NativeInputContext.tsx`
- `src/renderer/src/components/PanelDivider.tsx`
- `src/renderer/src/components/PluginIcon.tsx`
- `src/renderer/src/components/ProvenancePill.tsx`
- `src/renderer/src/components/ScrollArea.tsx`
- `src/renderer/src/components/SessionTitle.tsx`
- `src/renderer/src/components/SlashCommandMenu.tsx`
- `src/renderer/src/components/TaskQueue.tsx`
- `src/renderer/src/components/TeamViews.tsx`
- `src/renderer/src/components/iconPaths.ts`
- `src/renderer/src/components/useBeforeUnloadGuard.ts`
- `src/renderer/src/components/useCatalog.ts`
- `src/renderer/src/components/useChannelReading.ts`
- `src/renderer/src/components/useChannels.ts`
- `src/renderer/src/components/useChatCatalog.ts`
- `src/renderer/src/components/useCloudHosts.ts`
- `src/renderer/src/components/useMessenger.ts`
- `src/renderer/src/components/usePostsZoom.ts`
- `src/renderer/src/components/usePreferencesAutosave.ts`
- `src/renderer/src/components/useReadingPosition.ts`
- `src/renderer/src/desktopQuit.ts`
- `src/renderer/src/env.d.ts`
- `src/renderer/src/file-actions.ts`
- `src/renderer/src/file-transfers.ts`
- `src/renderer/src/i18n/bot-management.ts`
- `src/renderer/src/i18n/index.ts`
- `src/renderer/src/i18n/zh-CN.ts`
- `src/renderer/src/main.tsx`
- `src/renderer/src/message-time.ts`
- `src/renderer/src/navigation/hubActivityStore.ts`
- `src/renderer/src/navigation/hubRouter.ts`
- `src/renderer/src/pluginHost.tsx`
- `src/renderer/src/plugins.ts`
- `src/renderer/src/readSnapshot.ts`
- `src/renderer/src/scrollbars.ts`
- `src/renderer/src/snapshot.ts`
- `src/renderer/src/state/appStore.ts`
- `src/renderer/src/state/draftStore.ts`
- `src/renderer/src/state/sessionStore.ts`
- `src/renderer/src/uiInspector.ts`
- `src/renderer/src/utils/base64.ts`
- `src/renderer/src/utils/boundedLru.ts`
- `src/renderer/src/utils/clientPlatform.ts`
- `src/renderer/src/voice-assets.d.ts`
- `src/renderer/src/web/Gate.tsx`
- `src/renderer/src/web/clientId.ts`
- `src/renderer/src/web/files.ts`
- `src/renderer/src/web/folders.ts`
- `src/renderer/src/web/transport.ts`
- `src/renderer/src/web/web.css`
- `src/renderer/src/web/windows.ts`
- `(new)` Decomposed App modules under `src/renderer/src/app/`:
  - `src/renderer/src/app/AppPreferencesSync.tsx`
  - `src/renderer/src/app/useAppSync.ts`
  - `src/renderer/src/app/useAppNavigation.ts`
  - `src/renderer/src/app/AppHosts.tsx`
- `(new)` Regression tests: `test/seat-24-appstore-and-transport-test.mjs`

### Explicitly Forbidden Neighbor Files (DO NOT MODIFY)
- `src/renderer/src/chat/*`, `src/renderer/src/components/{Group*,Private*,Message*,NewsView*,Conversation*,Composer*,ChatQuestions*,Agent*,Employee*,FileWorkspace*,SharedFileEditor*,PinnedMessages*,ForwardMessageDialog*}.*` (Seat 25)
- `src/renderer/src/library/*`, `src/renderer/src/components/{Library*,Asset*,AvatarCatalog*}.*` (Seat 26)
- `src/renderer/src/components/chats/*`, `src/renderer/src/components/bots/*`, `src/renderer/src/components/{Bot*,Channel*,HomeView*,Hub*,Settings*,CloneEmployeeForm*,Storage*,Global*,ApplicationLauncher*,ShortcutCheatsheetModal*}.*`, `src/renderer/src/office/*`, `src/renderer/src/styles/*` (Seats 27–30)
- `src/main/**/*`, `src/shared/**/*` (Waves 1–2)
- Existing read-only tests: `test/seat-13-renderer-core-perf-test.mjs`, `test/web-server-test.mjs`, `test/web-ui-test.mjs`, `test/web-client-tabs-ui-test.mjs`, `test/navigation-performance-test.mjs`, `test/slimming-events-ui-test.mjs`.

---

## 4. Cross-Seat Interface Contracts

1. **Wave 3a -> Wave 3b Selector Contract (`appStore.ts`)**:
   - Export stable `useSyncExternalStore` hooks from `src/renderer/src/state/appStore.ts`:
     - `usePreferencesSlice(): Preferences`
     - `useEmployeesMap(): ReadonlyMap<string, StoredSession>`
     - `useEmployeeIds(): readonly string[]`
     - `useEmployeeEngines(): Readonly<Record<string, Engine>>`
     - `useEmployeeById(id: string | undefined): StoredSession | undefined` (with `useCallback`-stabilized subscribe & snapshot functions)
     - `useAvatarCatalog(): AvatarCatalogState | undefined`
     - `useLastEmployeeTemplate(): StoredSession | undefined` **(new — for `HomeView`)**
     - `useSessionSummaries(): Session[]` and `useSessionByCardId(id: string | undefined): Session | undefined` (from `state/sessionStore.ts`)
2. **Wave 3a -> Wave 3b `store?: Store` TypeScript Compatibility Contract**:
   - Because **Wave 3a (`Seat 24`) compiles before Wave 3b (`Seats 25–30`) runs**, `HomeView`, `ChatsView`, `ChannelConversation`, `BotChannelConversation`, `DotGrokConversation`, and `TeamViews` currently still declare `store: Store` (or `store?: Store`).
   - In `Seat 24` (`AppHosts.tsx` + `TeamViews.tsx`):
     - `TeamViews.tsx` (owned by Seat 24) migrates directly off `store: Store` -> `store?: Store` using `useEmployeesMap()`, `usePreferencesSlice()`, `useEmployeeById()`.
     - In `AppHosts.tsx`, `*Host` wrappers accept `store?: Store` compatibility seamlessly: in Wave 3a they remain isolated leaf wrappers; **AND** to avoid TS2322 compile breaks when Wave 3b (Seats 27 & 29) converts `store: Store` -> `store?: Store` (unused deprecated optional prop) or removes internal `store` reads, Wave 3a and Wave 3b agree on the invariant that `HomeView`, `ChatsView`, `ChannelConversation`, `BotChannelConversation`, `DotGrokConversation`, `SettingsPanel`, `LibraryView`, `PrivateConversation`, and `GroupConversationCore` make `store?: Store` **optional** (and stop reading it internally!) during Wave 3b, while `AppHosts.tsx` avoids subscribing to `useStoreSnapshot()` in `BotChannelConversationHost` / `DotGrokConversationHost` (whose `store?: Store` is already optional on `BotChannelConversation`!) and prepares minimal/lazy bridge hooks for `HomeViewHost` / `ChatsViewHost` / `ChannelConversationHost`.
     - Specifically: `BotChannelConversation.tsx:81` already has `store?: Store`, so Seat 24 can **immediately** remove `useStoreSnapshot()` and `store={store}` from `BotChannelConversationHost` (and `ViewedPrivateConversation` already omits `store`)!
3. **Consume `store:changed` & Web WS `seq` (`INTERFACE_CONTRACTS.md §6, §9`)**:
   - `web/transport.ts` handles server epoch resets (`value.type === 'ready'` when `value.seq < lastEventSeq`) without changing `AgentsApi` signatures.

---

## 5. Detailed Upgrade & Refactoring Design

### 5.1 `web/transport.ts` `lastEventSeq` Server Epoch Reset (`R2-WEB-01`)
1. In `src/renderer/src/web/transport.ts`:
   - Line `157` (`value.type === 'ready'`):
     ```ts
     if (typeof value.seq === 'number') {
       if (value.seq < lastEventSeq) {
         // Core server restarted (new eventSeq epoch); reset client cursor to server baseline.
         lastEventSeq = value.seq
       } else if (value.seq > lastEventSeq) {
         lastEventSeq = value.seq
       }
     }
     ```
   - Inside `dispatchIncomingEvent(item)` (`80–84`):
     - If `item.channel === 'store:changed' && item.payload?.resync === true && typeof item.seq === 'number'`, accept `lastEventSeq = item.seq` even if `item.seq < lastEventSeq` (handling non-`ready` epoch transitions).
   - Inside `logoutWeb()` (`223–231`): reset `lastEventSeq = 0` alongside `csrf = ''` so subsequent logins in the same tab do not send stale `?since=` cursors.
   - Add a small exported diagnostic/test getter (`getWebTransportDebugState()` or similar read-only helper) or keep testable pure `nextEventSeqOnMessage(...)` helper for unit + browser E2E verification.

### 5.2 `state/appStore.ts` `useEmployeeById` `useCallback` Stability & `useLastEmployeeTemplate` (`R2-WEB-01`)
1. In `src/renderer/src/state/appStore.ts:531–537`:
   ```ts
   export function useEmployeeById(id: string | undefined): StoredSession | undefined {
     const subscribe = useCallback(
       (listener: () => void) => appStore.subscribeEmployee(id, listener),
       [id],
     )
     const getSnapshot = useCallback(() => appStore.getEmployeeById(id), [id])
     return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
   }
   ```
2. Add `lastEmployeeTemplate` slice tracking inside `AppExternalStore`:
   - `private lastEmployeeTemplate: StoredSession | undefined`
   - `private lastEmployeeTemplateListeners = new Set<Listener>()`
   - Update cleanly in `sync()` and `reset()` using structural/reference equality (`storeValueEqual`), and export `useLastEmployeeTemplate(): StoredSession | undefined`.

### 5.3 `TeamViews.tsx` Selector Migration & `App.tsx` Decomposition (`R2-BLT-01`)
1. **`src/renderer/src/components/TeamViews.tsx`**:
   - Make `store?: Store` optional and read `useEmployeesMap()` / `usePreferencesSlice()` directly instead of requiring `store`.
2. **Decompose `src/renderer/src/App.tsx` (1,385 LOC -> `<= 450 LOC`)**:
   - `src/renderer/src/app/AppPreferencesSync.tsx` (new): `AppPreferencesSync`, `EmployeeEngineProvider`, theme/zoom/language DOM effects.
   - `src/renderer/src/app/useAppSync.ts` (new): `refresh`, `mergeQueuedStoreDelta`, `api.onEvent` subscription, `schedule` & `scheduleViewedSnapshot` timers, `applySessionPatch`.
   - `src/renderer/src/app/useAppNavigation.ts` (new): `view`, `showView`, `act` optimistic transitions (`view.select`, `view.open`, `view.close`, `settings.set`), `retainedLibraryNav`, `retainedMessageNav`, `retainedNewsNav`, `last*NavRef`.
   - `src/renderer/src/app/AppHosts.tsx` (new): `ForwardDialogHost`, `MessageLibraryHost`, `DeferredHubQuickPeekHost`, `ViewedPrivateConversation`, `AudioDockShellObserver`, `MessengerShellState`, and `*Host` transition wrappers (`BotChannelConversationHost` already drops `useStoreSnapshot()`!).
   - `src/renderer/src/App.tsx`: concise composition of hooks and stage layout (`<= 450 LOC`).

---

## 6. Verification Plan

### Existing Read-Only Verification Commands
```sh
npm run typecheck
npm run build
npm run build:web
node test/architecture-boundaries-test.mjs
node test/seat-13-renderer-core-perf-test.mjs
node test/seat-13-renderer-core-perf-test.mjs --web
node test/web-server-test.mjs
node test/web-ui-test.mjs
node test/navigation-performance-test.mjs
node test/slimming-events-ui-test.mjs
```

### Required UI Background Verification (per `AGENTS.md`)
- **Desktop Hidden Window (`AEXUS_BOT_HIDDEN=1`, NEVER `AEXUS_BOT_HEADLESS=1` when `BrowserWindow` is needed)**: launch Electron with `AEXUS_BOT_HIDDEN=1` and assert `BrowserWindow.getAllWindows().every((w) => !w.visible && !w.focused)`.
- **Headless Web Browser (`--web`)**: launch headless Chromium against `vite` / `web/server.ts` with isolated temp `AEXUS_BOT_HOME`.

### New Regression Tests (`test/seat-24-*.mjs`)
Create `test/seat-24-appstore-and-transport-test.mjs` (supports both default desktop hidden-window and `--web` headless Chromium):
1. **`R2-WEB-01` (`transport.ts` epoch reset)**:
   - In `--web` mode, connect a WebSocket client, observe `seq > 10` events, simulate/restart Core Web server (`eventSeq` resets to `0`) and reconnect the same browser session without reload: verify `ready { seq: 0 }` resets `lastEventSeq` to `0` and subsequent reconnects send `?since=<new_seq>` instead of remaining stuck at the old higher `lastEventSeq` causing repeated `resync: true`.
2. **`R2-WEB-01` (`useEmployeeById` subscribe stability)**:
   - Spy on `appStore.subscribeEmployee` call count across 10 unrelated parent re-renders (`id` unchanged): assert `subscribeEmployee` is called **once** on mount (not 10 times!).
3. **`R2-BLT-01` (`App.tsx` size & zero root re-renders)**:
   - Verify `App.tsx` is `<= 550 LOC` and updating an unrelated employee in `appStore` does not re-render `AppContent` or `BotChannelConversationHost`.
