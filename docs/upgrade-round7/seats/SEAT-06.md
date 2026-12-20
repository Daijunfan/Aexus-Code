# Seat 06 — Scoped Portals Batch 2 + Root-Scoped `MutationObserver` / Visibility / Theme Readers

- **Findings**: `R7-PORTAL-02`, `R7-ROOT-01`
- **Exact Writable Files**:
  - `src/renderer/src/library/LibraryQuickLookModal.tsx`
  - `src/renderer/src/library/LibraryDialogs.tsx`
  - `src/renderer/src/library/CloudHostModal.tsx`
  - `src/renderer/src/library/StorageBreakdownModal.tsx`
  - `src/renderer/src/components/LibraryAccessDialog.tsx`
  - `src/renderer/src/components/BotNativeManager.tsx`
  - `src/renderer/src/components/BotWorkerParts.tsx`
  - `src/renderer/src/components/bots/ChatSkillBadges.tsx`
  - `src/renderer/src/components/bots/BotChannelModals.tsx`
  - `src/renderer/src/components/bots/ChatsSkillModal.tsx`
  - `src/renderer/src/components/bots/BotEmbeddedView.tsx`
  - `src/renderer/src/chat/useMessageSurfaceVisible.ts`
  - `src/renderer/src/chat/useMessageChrome.ts`
  - `src/renderer/src/chat/ConversationSearch.tsx`
  - `src/renderer/src/chat/MessageWallpaper.tsx`
  - `src/renderer/src/components/EmployeeTerminal.tsx`
  - `src/renderer/src/components/AmbientFeedbackIsland.tsx`
  - `src/renderer/src/components/BotDirectory.tsx`
  - `src/renderer/src/components/EngineSettings.tsx`
  - `src/renderer/src/components/LibraryView.tsx`
  - `src/renderer/src/components/MessageView.tsx`
  - `src/renderer/src/components/ShortcutCheatsheetModal.tsx`
  - `src/renderer/src/components/ChannelPostActions.tsx`
  - `src/renderer/src/components/ChannelSourcesDialog.tsx`
  - `src/renderer/src/components/useChannelReading.ts`
  - `src/renderer/src/components/settings/SettingsAppearanceSection.tsx`
  - `src/renderer/src/components/private/usePrivateTranscriptDerived.ts`
  - `src/renderer/src/components/group/GroupComposer.tsx`
  - `src/renderer/src/components/group/GroupMessageRow.tsx`
  - `test/seat-r7-06-scoped-portals-observers-test.mjs` *(new)*
- **Read-Only**: `src/renderer/src/i18n/zh-CN.ts` (DO NOT introduce any new `uiText('...')` keys!), `src/renderer/src/runtime/hostContext.tsx`, `src/renderer/src/runtime/AexusBotRoot.tsx`, `src/renderer/src/pluginHost.tsx`, `src/shared/*`, and all files owned by Seats 01–05 and 07–10.

---

## 1. Frozen Cross-Seat Contract Consumed from Seat 03 (`hostContext.tsx`)

Consume these already-frozen helpers from `../runtime/hostContext` (or `../../runtime/hostContext`):
- `useHostRuntime()` -> `{ mode, visible, rootElement, portalContainer, ... }`
- `usePortalContainer(): HTMLElement` — returns `host.portalContainer` (`.aexus-bot-portal-host` inside `.aexus-bot-root`) when mounted, falling back to `document.body` outside `AexusBotRoot`.
- `resolveScopedRoot(el?: Element | null): HTMLElement` — returns `el?.closest('.aexus-bot-root') as HTMLElement | null ?? document.documentElement`.
- `resolveScopedPortalContainer(el?: Element | null): HTMLElement` — returns the `.aexus-bot-portal-host` inside `el?.closest('.aexus-bot-root')`, falling back to `document.body`.

In `embedded` mode, `AppPreferencesSync`, `useAppNavigation`, `surfaceMotion`, and `usePaletteKeyboardAndPreview` write `data-theme`, `data-shell-theme`, `data-presentation`, `data-window-hidden`, and `--page-zoom` / `style.zoom` **only** onto `.aexus-bot-root`, NEVER onto `document.documentElement`. Any component reading or observing `document.documentElement` or portaling to `document.body` breaks isolation, misses theme/visibility updates, or leaks modals into the sibling host view.

---

## 2. Root Cause & Required Changes

### 2.1 `R7-PORTAL-02` — Scoped Portal Targets (11 Files)
Replace all `document.body` `createPortal` targets and overlay DOM observers with `usePortalContainer()` (in React components) or `resolveScopedPortalContainer(...)` (in hooks/utilities):
1. `src/renderer/src/library/LibraryQuickLookModal.tsx:214` (`createPortal(..., portalContainer)` via `usePortalContainer()`; also scope `document.querySelector<HTMLElement>('.quicklook-dialog')` at `:56,149` via `resolveScopedRoot(...)` so sibling views never collide).
2. `src/renderer/src/library/LibraryDialogs.tsx:55` (`createPortal(..., portalContainer)` via `usePortalContainer()`).
3. `src/renderer/src/library/CloudHostModal.tsx:220` (`createPortal(..., portalContainer)` via `usePortalContainer()`).
4. `src/renderer/src/library/StorageBreakdownModal.tsx:136` (`createPortal(..., portalContainer)` via `usePortalContainer()`).
5. `src/renderer/src/components/LibraryAccessDialog.tsx:321,514` (`createPortal(..., portalContainer)` via `usePortalContainer()`).
6. `src/renderer/src/components/BotNativeManager.tsx:341-346` (`createPortal(..., portalContainer)` via `usePortalContainer()`).
7. `src/renderer/src/components/BotWorkerParts.tsx:19,27,50-66` (all 3 `createPortal(..., document.body)` calls migrated to `usePortalContainer()`).
8. `src/renderer/src/components/bots/ChatSkillBadges.tsx:160-227` (`createPortal(..., portalContainer)` via `usePortalContainer()`).
9. `src/renderer/src/components/bots/BotChannelModals.tsx:413-461` (`createPortal(..., portalContainer)` via `usePortalContainer()`).
10. `src/renderer/src/components/bots/ChatsSkillModal.tsx:593` (`createPortal(modalNode, portalContainer)` via `usePortalContainer()`).
11. `src/renderer/src/components/useChannelReading.ts:100`: replace `overlay.observe(document.body, { childList: true })` with observing `resolveScopedPortalContainer(area)` (`{ childList: true }`) so channel read tracking detects overlays mounted in `.aexus-bot-portal-host` without watching host-page `document.body` mutations.

### 2.2 `R7-ROOT-01` — `BotEmbeddedView` Visibility Detach & Scoped `useMessageSurfaceVisible`
1. `src/renderer/src/components/bots/BotEmbeddedView.tsx` (`365` LOC):
   - Import `useHostRuntime` and `resolveScopedRoot` / `resolveScopedPortalContainer` from `../../runtime/hostContext`.
   - In `measureBounds(el)` (`:39-48`): replace `getComputedStyle(document.documentElement).zoom` (`:41`) with `getComputedStyle(resolveScopedRoot(el)).zoom`.
   - In `hasBlockingDomOverlay(hostEl)` (`:25-37`): query within `resolveScopedRoot(hostEl)` (plus `resolveScopedPortalContainer(hostEl)` if external portal container is supplied) so sibling host dialogs do not falsely block or get inspected outside `Aexus-Bot`.
   - In the overlay `MutationObserver` (`:89-95`): observe `resolveScopedPortalContainer(hostRef.current)` (or `resolveScopedRoot(hostRef.current)`) instead of `document.body`.
   - Read `const host = useHostRuntime()` and include `host.visible` in `shouldAttach` (`:103`):
     ```ts
     const shouldAttach = active && host.visible && nativeSupported && !overlayBlocked && !domBlocked
     ```
     When `host.visible` flips to `false` (e.g., host app switches tabs from `Work` to `Build`), the existing `useEffect` (`:112-195`) runs `detach()` immediately so the native `WebContentsView` never floats over the sibling host view.
2. `src/renderer/src/chat/useMessageSurfaceVisible.ts` (`173` LOC):
   - Import `resolveScopedRoot` from `../runtime/hostContext`.
   - In `isPresentationMismatch(el)` (`:3-9`): read `resolveScopedRoot(el).dataset.presentation` instead of `document.documentElement.dataset.presentation`.
   - In `computeMessageSurfaceVisible(el, explicitActive, standaloneConversation)` (`:11-35`):
     - When `el` is present: check `const root = resolveScopedRoot(el)`; return `false` if `root.dataset.hostVisible === 'false'` or `el.closest('[hidden], [inert], [data-view-frozen="true"], [data-host-visible="false"]')`.
     - When `!el`: read `resolveScopedRoot(null).dataset.presentation` and check `resolveScopedRoot(null).dataset.hostVisible !== 'false'`.
   - In `useMessageSurfaceState` (`:102-119`):
     - Observe `resolveScopedRoot(cursor)` (with fallback to `document.documentElement`) for `attributeFilter: ['data-presentation', 'data-host-visible']`.
     - Stop ancestor walk at `root` (`while (cursor && cursor !== root && cursor !== document.body && cursor !== document.documentElement)`).
   - Update `isSurfaceNodeActive`, `hasVisibleModalDialog`, `hasVisibleFloatingMenu` (`:134-172`) to check `[data-host-visible="false"]` and scope queries to `resolveScopedRoot(el)` / `resolveScopedPortalContainer(el)` when a root/portal host is present.

### 2.3 `R7-ROOT-01` — Scoped Theme, Zoom, Presentation, Window-Hidden & Layout Readers (16 Files)
Replace bare `document.documentElement` / unscoped `document.querySelector` reads and `MutationObserver(document.documentElement, ...)` calls with `resolveScopedRoot(...)` / `useHostRuntime()`:
1. `src/renderer/src/chat/useMessageChrome.ts:141-171`: resolve `const hostRoot = resolveScopedRoot(root)` (where `root` is the message-view container ref), observe `hostRoot` in `themeObserver` (`['data-theme', 'data-shell-theme', 'data-presentation', 'data-host-visible', 'style']`), and disconnect cleanly on unmount.
2. `src/renderer/src/chat/ConversationSearch.tsx:15,37`: pass/use container ref or `useHostRuntime().rootElement` -> read `resolveScopedRoot(rootEl).dataset.presentation` and scope the `.message-image-dialog,.messenger-menu,.app-select-menu` query via `resolveScopedPortalContainer(rootEl)` / `resolveScopedRoot(rootEl)`.
3. `src/renderer/src/chat/MessageWallpaper.tsx:4-10,21-39`: read `useHostRuntime()` (`rootElement`, `themeSource`, `hostTheme`) so `detectDomDarkTheme(rootElement)` inspects `rootElement ?? document.documentElement` (and respects `hostTheme` when `themeSource === 'host'`).
4. `src/renderer/src/components/EmployeeTerminal.tsx:15-22,68-70`: pass `container.current` into `currentTerminalTheme(el?: Element | null)` using `resolveScopedRoot(el)`, and observe `resolveScopedRoot(container.current)` in `themeObserver` for `['data-shell-theme', 'data-theme']`.
5. `src/renderer/src/components/AmbientFeedbackIsland.tsx` (`463` LOC):
   - Use `useHostRuntime()` (`rootElement`, `mode`) + `resolveScopedRoot(hostRef.current)`.
   - Replace `document.querySelector` calls at `:86-90, 305, 331` with `scopedRoot.querySelector(...)`.
   - At `:282-291`: read `zoom` from `scopedRoot.style.zoom || getComputedStyle(scopedRoot).zoom || '1'`. In `embedded` mode (`scopedRoot.dataset.hostMode === 'embedded'`), measure `scopedRoot.getBoundingClientRect()` (`containerRect`) instead of `window.innerWidth` / `window.innerHeight` so the feedback island positions cleanly inside the embedded pane rather than overflowing to the outer browser/Electron window bounds.
6. `src/renderer/src/components/BotDirectory.tsx:148`: accept optional root/element or read `resolveScopedRoot(listRef?.current).dataset.windowHidden !== 'true'` and `hostVisible !== 'false'`.
7. `src/renderer/src/components/EngineSettings.tsx:66,75`: in `canPoll`, check `resolveScopedRoot(cardRef.current).dataset.windowHidden !== 'true'` and `resolveScopedRoot(cardRef.current).dataset.hostVisible !== 'false'`.
8. `src/renderer/src/components/LibraryView.tsx:346`: resolve `dark` via `useHostRuntime()` (`host.rootElement` / `host.themeSource` / `host.hostTheme`) instead of `document.documentElement.dataset.shellTheme`.
9. `src/renderer/src/components/MessageView.tsx:540` (**LOC Budget: MUST stay `<= 750` LOC**, currently `693` LOC): resolve `shellTheme === 'system'` dark check via `useHostRuntime().rootElement ?? document.documentElement` (one-line expression — keep well under `750` LOC!).
10. `src/renderer/src/components/ShortcutCheatsheetModal.tsx:27-30`: scope `.view-preferences-panel` query and `dataset.presentation` read to `useHostRuntime().rootElement ?? document.documentElement` (and `useHostRuntime().portalContainer`).
11. `src/renderer/src/components/ChannelPostActions.tsx:194-195`: read `resolveScopedRoot(el).dataset.presentation` (via `useHostRuntime().rootElement` or target element).
12. `src/renderer/src/components/ChannelSourcesDialog.tsx:41`: in `canPoll`, read `resolveScopedRoot(body.current).dataset.windowHidden !== 'true'` and `dataset.hostVisible !== 'false'`.
13. `src/renderer/src/components/settings/SettingsAppearanceSection.tsx:42`: read `useHostRuntime().rootElement?.dataset.shellTheme === 'dark' || (host.themeSource === 'host' && host.hostTheme === 'dark')` with `document.documentElement` fallback only in standalone/unwrapped renders.
14. `src/renderer/src/components/private/usePrivateTranscriptDerived.ts:371-388`: accept/use container ref or `useHostRuntime().rootElement` for `dataset.presentation` and scope `[aria-modal=true]:not(.conversation-dialog)` checks via `resolveScopedPortalContainer(rootEl)` / `resolveScopedRoot(rootEl)`.
15. `src/renderer/src/components/group/GroupComposer.tsx:654-656`: read `useHostRuntime()` / `resolveScopedRoot(...)` for `data-theme` instead of `document.documentElement.getAttribute('data-theme')` (and drop dead `.chats-view` fallback or scope it to `scopedRoot`).
16. `src/renderer/src/components/group/GroupMessageRow.tsx:283-285`: same — read `useHostRuntime()` / `resolveScopedRoot(...)` for `data-theme`.

---

## 3. Verification

Create `test/seat-r7-06-scoped-portals-observers-test.mjs` (`--web` headless Chromium):
1. **Static Audit**:
   - Assert **0** remaining `createPortal(..., document.body)` or `observer.observe(document.body` / `observer.observe(document.documentElement` across all 29 Seat 06 files (only allowed via `resolveScopedPortalContainer` / `resolveScopedRoot` fallback when outside `AexusBotRoot`).
   - Assert `MessageView.tsx <= 750` LOC and zero new `uiText('...')` keys outside `src/renderer/src/i18n/zh-CN.ts`.
2. **Embedded Headless Chromium Behavioral Suite**:
   - Mount `<AexusBotRoot>` in `embedded` mode inside a bounded host pane beside a sibling host view (`#host-sibling-pane`), with a different `data-theme` on `<html>` vs `.aexus-bot-root`.
   - Open Library QuickLook / Access / CloudHost / StorageBreakdown / BotNativeManager / ChatsSkill / BotChannel modals -> verify every portal mounts inside `.aexus-bot-portal-host` (`document.body > [role="dialog"]` count is `0`).
   - Verify `EmployeeTerminal`, `MessageWallpaper`, `GroupComposer`, `GroupMessageRow`, `SettingsAppearanceSection`, and `useMessageChrome` react to `.aexus-bot-root` theme/zoom mutations while ignoring sibling/outer `<html>` attribute changes.
   - Flip `host.visible` to `false` -> verify `useMessageSurfaceVisible` returns `false`, `EngineSettings`/`ChannelSourcesDialog` polling pauses, and `BotEmbeddedView` immediately calls `bot.webview-detach`; flip back to `true` -> re-attaches cleanly.
   - Verify `AmbientFeedbackIsland` stays positioned inside `.aexus-bot-root` bounds when embedded.

Run:
```sh
npm run typecheck
npm run build
node test/architecture-boundaries-test.mjs
node test/language-coverage-test.mjs
node test/seat-r7-06-scoped-portals-observers-test.mjs --web
```
