# Seat 05 — Scoped Embedded Keyboard Shortcuts & Multi-Root `AexusBotRoot` Hygiene

> **Findings**: `R8-EMBED-03`, `R8-EMBED-04`
> **Contracts**: `docs/upgrade-round8/INTERFACE_CONTRACTS.md` §1, §5

---

## 1. Strictly Owned Writable Files (`0` Overlaps)

- `src/renderer/src/chat/useChannelKeyboardTriage.ts` *(modify)*
- `src/renderer/src/components/MessageView.tsx` *(modify — keep `<= 750` LOC, currently `694`)*
- `src/renderer/src/components/LibraryView.tsx` *(modify)*
- `src/renderer/src/components/bots/useBotChannelFeed.ts` *(modify)*
- `src/renderer/src/components/bots/BotChannelModals.tsx` *(modify)*
- `src/renderer/src/runtime/AexusBotRoot.tsx` *(modify)*
- `test/seat-r8-05-scoped-shortcuts-root-hygiene-test.mjs` *(new)*

**Strictly Read-Only**: `src/renderer/src/runtime/hostContext.tsx`, `src/renderer/src/embed.ts`, `src/renderer/src/main.tsx`, `src/renderer/src/i18n/zh-CN.ts`, `src/renderer/src/components/ShortcutCheatsheetModal.tsx` (owned by Seat 03), and all other files not listed above.

---

## 2. Concrete Implementation Requirements

1. **Scope `useChannelKeyboardTriage.ts` (`R8-EMBED-03`)**:
   - In `hasBlockingChannelOverlay(sectionEl?: HTMLElement | null)` (`:77-82`):
     - Pass `sectionEl` into `activeDialog(sectionEl)` and `hasVisibleFloatingMenu(sectionEl)`.
     - Scope `BLOCKING_OVERLAY_SELECTOR` lookup to `resolveScopedRoot(sectionEl)` & `resolveScopedPortalContainer(sectionEl)` (never bare `document.querySelector`).
   - In `ensureGlobalChannelKeyboardTriage()` (`:478-534`) and `useChannelKeyboardTriage()` (`:536-622`):
     - When `document.documentElement.dataset.aexusEmbedded === 'true'` (or inside `.aexus-bot-root[data-host-mode="embedded"]`), resolve `scopeRoot = resolveScopedRoot(activeSection)` and `portal = resolveScopedPortalContainer(activeSection)`:
       - Skip immediately if `scopeRoot.dataset.hostVisible === 'false'`.
       - Skip if neither `event.target` nor `document.activeElement` (when `event.target` is `body`/`documentElement`) is contained inside `scopeRoot` or `portal` (preventing `J/K/Enter/Space/O/S/L/M/B/Esc` from firing while the user works in a sibling host pane!).
     - In `useChannelKeyboardTriage`, also check `host.visible !== false` via `useHostRuntime()` and ignore events targeting outside `[data-host-mode="embedded"]` root/portal.
     - Note: in `ensureGlobalChannelKeyboardTriage`, verify `isSurfaceNodeActive` / `scopeRoot` check excludes `[data-host-visible="false"]`.

2. **Scope `MessageView.tsx`, `LibraryView.tsx`, `useBotChannelFeed.ts` & `BotChannelModals.tsx` (`R8-EMBED-03`)**:
   - `src/renderer/src/components/MessageView.tsx` (must stay `<= 750` LOC — currently `694`):
     - Already imports `resolveScopedRoot, useHostRuntime` (`:28`).
     - In the `window.addEventListener('keydown', onKeyDown)` effect (`:438-465`):
       - Return if `host.mode === 'embedded' && host.visible === false`.
       - In embedded mode, check that `event.target` (or `document.activeElement` if target is `body`/`documentElement`) is inside `host.rootElement ?? resolveScopedRoot(...)` or `host.portalContainer` (so `Cmd+\` never hijacks a sibling host IDE pane's split-editor shortcut!).
       - Pass `host.rootElement ?? resolveScopedRoot(...)` to `hasVisibleModalDialog(...)` (`:443,451`).
   - `src/renderer/src/components/LibraryView.tsx:309-331`:
     - Use `useHostRuntime()` + `resolveScopedRoot` / `resolveScopedPortalContainer`.
     - Guard `Cmd+\` (`:320`) with `host.visible !== false`, embedded focus containment (`inEmbeddedScope`), and scoped `activeDialog(host.rootElement ?? resolveScopedRoot(...))`.
   - `src/renderer/src/components/bots/useBotChannelFeed.ts:513-538`:
     - Guard `Cmd+F` listener with `el` / `resolveScopedRoot(el).dataset.hostVisible !== 'false'`, embedded focus containment (`inEmbeddedScope` against `resolveScopedRoot(el)` / `resolveScopedPortalContainer(el)`), and `hasVisibleModalDialog(el)` (`:529`).
   - `src/renderer/src/components/bots/BotChannelModals.tsx:78-88`:
     - Guard `Escape` listener (`:79-88`) using `useHostRuntime()` + `isSurfaceNodeActive(overlayRef.current)` and embedded focus containment (so an external sibling pane focused does not close `ChannelPostDetail` unless focus is inside the embedded root/portal or on `body` with no sibling focus).

3. **Remove Cross-Instance `retainedModuleEventHandlers` Leak (`src/renderer/src/runtime/AexusBotRoot.tsx:56-177`) — `R8-EMBED-04`**:
   - Remove the module-global `const retainedModuleEventHandlers = new Set<EventHandler>()` (`:56`) and its `setTimeout` population in `suspend()` (`:112-119`) and `resume()` (`:90-101`).
   - Keep `subs` strictly scoped to each `ScopedTransportController` instance (`controllerRef.current` in `RootEarlyLifecycle`). Because React 18 `<StrictMode>` preserves `controllerRef.current` across simulated unmount -> remount on the same fiber, `suspend()` detaches upstream listeners on unmount and `resume()` re-attaches `subs` on remount — while genuine unmount of instance A followed by mounting instance B creates a fresh `ScopedTransportController` with **zero** leaked `onEvent` handlers from instance A!

4. **New Verification Suite (`test/seat-r8-05-scoped-shortcuts-root-hygiene-test.mjs`)**:
   - Headless Chromium (`--web`) side-by-side sibling-view E2E:
     1. Mount `<AexusBotRoot host={{ mode: 'embedded', ... }} />` alongside `#host-sibling-pane` (`<button id="host-sibling-btn">` / `<div tabIndex={0} id="host-sibling-editor">`).
     2. Focus `#host-sibling-editor` and press `Cmd/Ctrl+\`, `Cmd/Ctrl+F`, `j`, `k`, `Escape`: verify **0** Aexus-Bot sidebars toggle, **0** channel search opens, **0** triage moves, **0** modals close; then focus inside `.aexus-bot-root` and verify shortcuts work normally; toggle `visible: false` and verify shortcuts inside or outside are suppressed.
     3. Verify genuine unmount of `AexusBotRoot` #1 (where an internal listener was registered) followed by mount of `AexusBotRoot` #2 with a fresh `mockTransport2` results in **0** stale `onEvent` handlers from instance #1 firing on `mockTransport2`, while StrictMode mount -> unmount -> remount on the same instance continues to attach/detach cleanly (`0` leaked listeners after final unmount).

---

## 3. Seat Acceptance Gate

```sh
npm run typecheck && npm run build
node test/architecture-boundaries-test.mjs
node test/seat-r7-03-root-scoping-lifecycle-test.mjs --web
node test/seat-r7-09-embed-sibling-view-e2e-test.mjs --web
node test/seat-r8-05-scoped-shortcuts-root-hygiene-test.mjs --web
```
