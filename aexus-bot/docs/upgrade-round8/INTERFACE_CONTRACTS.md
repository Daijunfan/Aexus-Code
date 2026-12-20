# Round 8 Frozen Interface Contracts & Parallel Safety Rules

> **Purpose**: Freeze all cross-seat contracts, signatures, CSS layer rules, scope-containment helpers, and strictly disjoint file boundaries so **Seats `01`–`05`** can be dispatched **all at once in 1 shot** with **zero merge conflicts** and **zero incompatible assumptions**.
> **Scope**: Strictly `/Users/djf/develop/CS/Aexus-Bot` (`v0.58.1`, `main` branch). Zero external-repo references. 100% preservation of standalone Desktop (`src/main/index.ts`), `--web` (`src/main/web/server.ts`), CLI (`bin/agents`), `AEXUS_BOT_HOME`, `nativeSessionRefs`, employee engines, and team/employee identities.

---

## §1. File Ownership & Globally Read-Only Boundaries

1. **Zero File Overlaps (5 Disjoint Seats)**:
   Each of Seats `01`–`05` may create, edit, or delete **only** its own listed files in the matrix below (plus its own **new** `test/seat-r8-0X-*.mjs` / `.py` test file).

| Seat | Exact Writable Files (Strictly Disjoint) |
|---|---|
| **01** | `src/main/offscreen-render-pool.ts`, `src/main/electron/host.ts`, `src/main/plugins/windows.ts`, `src/main/plugins/desktop.ts`, `src/main/electron/ipc.ts`, `test/seat-r8-01-main-restart-teardown-wheel-test.mjs` *(new)* |
| **02** | `Modules/Tunnel/migration_stream.py`, `src/main/storage-migration-local.ts`, `src/main/scheduler/service.ts`, `Modules/Tunnel/tests/test_migration_drive_escape.py` *(new)*, `test/seat-r8-02-migration-symlink-scheduler-authz-test.mjs` *(new)* |
| **03** | `src/renderer/src/assets/plugins.css`, `src/renderer/src/library/library-shelf-stage.css`, `src/renderer/src/web/web.css`, `src/renderer/src/components/ShortcutCheatsheetModal.tsx`, `src/renderer/src/library/LibraryQuickLookSidebar.tsx`, `src/renderer/src/library/LibraryDocumentViewer.tsx`, `test/seat-r8-03-css-layers-embed-viewport-test.mjs` *(new)* |
| **04** | `src/renderer/src/library/LibraryCategoryModal.tsx`, `src/renderer/src/office/useDialogFocus.ts`, `src/renderer/src/library/libraryText.ts`, `src/renderer/src/office/OfficeForms.tsx`, `src/renderer/src/components/MessageSelectionBar.tsx`, `src/renderer/src/components/Dropdown.tsx`, `src/renderer/src/components/private/usePrivateSessionLifecycle.ts`, `src/renderer/src/components/group/useGroupReadAndPresence.ts`, `src/renderer/src/components/group/useGroupComposerDraft.ts`, `src/renderer/src/chat/useReplyRead.ts`, `src/renderer/src/chat/AgentLivePeekDrawer.tsx`, `src/renderer/src/components/SettingsPanel.tsx`, `src/renderer/src/chat/MessageAttachments.tsx`, `src/renderer/src/chat/MessageImageViewer.tsx`, `test/seat-r8-04-scoped-dialogs-portals-test.mjs` *(new)* |
| **05** | `src/renderer/src/chat/useChannelKeyboardTriage.ts`, `src/renderer/src/components/MessageView.tsx`, `src/renderer/src/components/LibraryView.tsx`, `src/renderer/src/components/bots/useBotChannelFeed.ts`, `src/renderer/src/components/bots/BotChannelModals.tsx`, `src/renderer/src/runtime/AexusBotRoot.tsx`, `test/seat-r8-05-scoped-shortcuts-root-hygiene-test.mjs` *(new)* |

2. **Globally Read-Only Files Across ALL 5 Seats**:
   - `AGENTS.md`, `API.md`, `PERMISSIONS.md`, `package.json`, `package-lock.json`, `build.py`, `tsconfig.json`, `electron.vite.config.ts`, `vite.web.config.ts`
   - `src/shared/*`, `src/main/runtime.ts`, `src/main/server.ts`, `src/main/store*.ts`, `src/main/authorization.ts`, `src/main/visual/renderer.ts`, `src/main/index.ts`, `src/preload/*`
   - `src/renderer/src/i18n/zh-CN.ts` (Seats `01`–`05` must **NOT** introduce any new `uiText('...')` / `t('...')` keys absent from `zh-CN.ts`)
   - `src/renderer/src/main.tsx`, `src/renderer/src/embed.ts`, `src/renderer/src/runtime/hostContext.tsx`, `src/renderer/src/runtime/embedStyles.ts`, `src/renderer/src/chat/useMessageSurfaceVisible.ts`
   - `src/renderer/src/styles/*` (all 85 files in `styles/` stay read-only in Round 8; Seat 03 only touches `assets/plugins.css`, `library/library-shelf-stage.css`, and `web/web.css`)
   - All existing `test/*.mjs`, `test/fixtures/*`, and `Modules/Tunnel/tests/*.py` (only new `seat-r8-*` / `test_migration_drive_escape.py` files may be added).

---

## §2. Main-Process Restart, Plugin Teardown & `ui.wheel` Contract (Seat 01)

1. **`OffscreenRenderPool` (`src/main/offscreen-render-pool.ts`)**:
   - Add `reopen(): void` method setting `this.disposed = false`.
   - `dispose()` continues destroying idle windows, resolving waiters (which throw `'Offscreen render pool is disposed'` when `this.disposed` is `true`), and setting `this.disposed = true`.
   - Calling `reopen()` after `dispose()` allows subsequent `run(...)` calls in the same Electron process to succeed cleanly.

2. **`EmbeddedBotHost` (`src/main/electron/host.ts`)**:
   - Inside `start()`, call `offscreenRenderPool.reopen()` before `setVisualHtmlRenderer(renderVisualHtmlToPng)`.
   - Inside `cleanupResources(disposePool)`:
     - Call `setVisualHtmlRenderer(null)` alongside `setExternalOpener(...)` and `resetUiBridge()`.
     - Keep `if (disposePool) offscreenRenderPool.dispose()`.

3. **Plugin Desktop Driver Teardown (`src/main/plugins/windows.ts` & `src/main/plugins/desktop.ts`)**:
   - `setPluginWindowDriver(value: PluginWindowDriver | undefined): void` in `src/main/plugins/windows.ts` accepts `undefined` to clear the active driver on teardown.
   - In `attachPluginDesktop(...).dispose()` (`src/main/plugins/desktop.ts`):
     - Remove `ipcMain.removeListener('plugin:message', receive)`.
     - Reject and clear pending `flushes`.
     - Force-close any surviving `records`: for each `record` in `records.values()`, set `record.allowClose = true`, and if `!record.win.isDestroyed()`, call `record.win.destroy()`; then `records.clear()`.
     - Call `setPluginWindowDriver(undefined)`.

4. **`ui.wheel` Horizontal Scroll (`src/main/electron/ipc.ts:367`)**:
   - Fix `el.scrollWidth<=el.scrollWidth` to `el.scrollWidth<=el.clientWidth`.

---

## §3. Security, Migration & Scheduler Authz Contracts (Seat 02)

1. **Remote Migration Drive-Relative Escape Guard (`Modules/Tunnel/migration_stream.py`)**:
   - In `do_unpack()`:
     - Import `ntpath` (built-in Python stdlib).
     - Reject any `raw_name` where `ntpath.splitdrive(raw_name)[0]` is non-empty, `raw_name.startswith("\\")`, `":" in parts[0]` (when `parts` non-empty), `os.path.isabs(raw_name)`, or `any(p in ("", ".", "..") for p in parts)`.
     - Also reject any member path segment containing `\\` or NUL (`\x00`), or normalize/split cleanly so Windows drive/UNC prefixes can never drop `resolved_stage`.
     - Enforce `os.path.commonpath([str(resolved_stage), str(dest.resolve())]) == str(resolved_stage)` (or `dest.resolve().relative_to(resolved_stage)`) for created dirs/files before writing.

2. **Local Migration Dangling Symlink Guard (`src/main/storage-migration-local.ts`)**:
   - Add helper `pathExistsNoFollow(targetPath: string): boolean` using `fs.lstatSync(targetPath)` returning `true` for any entry including dangling symlinks (`false` only on `ENOENT`/`ENOTDIR`).
   - Replace `fs.existsSync(targetDirectory)` and `fs.existsSync(path.join(targetDirectory, name))` in `promoteLocalStageIntoTarget` (`lines 200-208, 234`) with `pathExistsNoFollow(...)`, so dangling symlinks are detected as existing/conflicting entries and refused cleanly.

3. **Scheduler Response Projection (`src/main/scheduler/service.ts`)**:
   - In `scheduleRequest` (`create` idempotent replay `:620`, `create` return `:626`, `update` `:640`, `pause` `:642`), return `projectJobForCaller(previous, context.principal)` / `projectJobForCaller(item, context.principal)` matching `list` (`:607`), `get` (`:608`), and `resume` (`:653`).

---

## §4. CSS Layer Order, `?embed=1` Isolation & Inline Viewport Units (Seat 03)

1. **`src/renderer/src/assets/plugins.css`**:
   - Wrap the entire stylesheet in `@layer reset { ... }` (note `tokens.css` defines `@layer reset, tokens, surfaces, views;`, so `reset` sits strictly below `surfaces` and `views`). Keep every existing rule and class name intact for standalone plugin pages while ensuring `workbench.css` (`@layer surfaces`) and `employee-workbench.css` (`@layer views`) win whenever both are loaded — restoring `seat-r5-12` (`#emp-wb .file-row`) to 100% pass without modifying `seat-r5-12` or `ConversationWorkspace.tsx`.

2. **`src/renderer/src/library/library-shelf-stage.css`**:
   - Wrap the entire stylesheet in `@layer views { ... }`.

3. **`src/renderer/src/web/web.css`**:
   - Keep `@layer views` wrapping.
   - Scope lines `82-91` (`html[data-client-mode=web] :is(body, .aexus-bot-portal-host)>...`) using `:not([data-aexus-embedded="true"])` on `html[data-client-mode=web]` **OR** replace `var(--web-vw)`/`var(--web-vh)` on `.aexus-bot-portal-host` descendants with `var(--aexus-vw, var(--web-vw, 100vw))` and `var(--aexus-vh, var(--web-vh, 100dvh))`, AND ensure `html[data-client-mode=web][data-aexus-embedded="true"] .aexus-bot-portal-host > ...` uses `var(--aexus-vw, 100cqw)` / `var(--aexus-vh, 100cqh)` while standalone `html[data-client-mode=web]:not([data-aexus-embedded="true"])` preserves exact `--web-vw`/`--web-vh` zoom behavior (required by `seat-r7-08` and `seat-r6-14`).

4. **Inline Viewport Units & `ShortcutCheatsheetModal` Scoping**:
   - `ShortcutCheatsheetModal.tsx:72-98,191`:
     - Replace `width: 'min(740px, calc(100vw - 32px))'` with `width: 'min(740px, calc(var(--aexus-vw, var(--web-vw, 100vw)) - 32px))'`.
     - Guard `window.addEventListener('keydown', onKeyDown, true)` with `host.visible !== false` and embedded focus containment (`inEmbeddedScope` against `host.rootElement` / `host.portalContainer` when `host.mode === 'embedded'`).
   - `LibraryQuickLookSidebar.tsx:568` (keep `<= 750` LOC):
     - Replace `min(62dvh, calc(var(--web-vh, 100dvh) * 0.62))` with `calc(var(--aexus-vh, var(--web-vh, 100dvh)) * 0.62)`.
   - `LibraryDocumentViewer.tsx:795,808`:
     - At `:795`, use `min(calc(var(--aexus-vh, var(--web-vh, 100dvh)) - 140px), calc(var(--web-vh, 100dvh) - 140px))` (satisfies BOTH `seat-r5-12:126` static regex `/calc\(var\(--web-vh,\s*100dvh\)\s*-\s*140px\)/` AND embedded `100cqh` bounding!).
     - At `:808`, replace `min(480px, 85vw)` with `min(480px, calc(var(--aexus-vw, var(--web-vw, 100vw)) * 0.85))`.

---

## §5. Scoped Modals, Overlays, Ghost Positioning & Embedded Shortcuts (Seats 04 & 05)

1. **Embedded Scope & Visibility Standard (Applies Across Seats 03, 04, 05)**:
   - Use existing exports from `src/renderer/src/runtime/hostContext.tsx` (`useHostRuntime`, `usePortalContainer`, `resolveScopedRoot`, `resolveScopedPortalContainer`) and `src/renderer/src/chat/useMessageSurfaceVisible.ts` (`hasVisibleModalDialog`, `hasVisibleFloatingMenu`, `isSurfaceNodeActive`, `observeTopLevelOverlays`). Do **not** modify `hostContext.tsx` or `useMessageSurfaceVisible.ts`.
   - **Embedded Focus Containment Pattern** for `window` `keydown` handlers when `host.mode === 'embedded'`:
     - Immediately return if `host.visible === false` or `scopeRoot.dataset.hostVisible === 'false'`.
     - Treat event as in-scope **only** if `(targetNode && targetNode !== document.body && targetNode !== document.documentElement && (scopeRoot.contains(targetNode) || portalRoot?.contains(targetNode)))` OR `((!targetNode || targetNode === document.body || targetNode === document.documentElement) && activeEl && activeEl !== document.body && activeEl !== document.documentElement && (scopeRoot.contains(activeEl) || portalRoot?.contains(activeEl)))`.
     - Exception: when an explicit modal dialog owned by this `AexusBotRoot` (`activeDialog(scopeRoot)` / `overlayRef.current?.isConnected`) is open AND focus is on `document.body`/`document.documentElement` (no sibling element focused), allow `Escape` only if focus is not inside an external sibling container (`!activeEl || activeEl === document.body || activeEl === document.documentElement || scopeRoot.contains(activeEl) || portalRoot?.contains(activeEl)`). Never intercept keys when `target` or `activeElement` is inside a sibling host container!

2. **Seat 04 Contracts (`useDialogFocus.ts`, `libraryText.ts`, `LibraryCategoryModal.tsx` & 11 callers)**:
   - `useDialogFocus.ts`:
     - Add `[data-host-visible="false"]` to `HIDDEN_ANCESTOR_SELECTOR`.
     - `activeDialog(scopeEl?: Element | null): HTMLElement | undefined`: when `scopeEl` is passed, or when `document.documentElement.dataset.aexusEmbedded === 'true'` (`resolveScopedRoot(document.activeElement)`), search only `[aria-modal="true"]` inside `root` and `portal` (deduplicated) rather than the entire `document`. Preserve 0-arg standalone behavior when not embedded.
     - `useDialogFocus(selector, open, returnFocus?, initialFocus?, scopeEl?)`: resolve `dialog` inside `scope` (falling back to `document` only when standalone), and verify `topmost = () => activeDialog(dialog ?? scopeEl) === dialog`.
   - `libraryText.ts`:
     - Add `[data-host-visible="false"]` to `isHiddenOrFrozenSurfaceNode`.
     - `isLibrarySurfaceActive(el?, activeProp?)`: when `el` is omitted and `document.documentElement.dataset.aexusEmbedded === 'true'`, check `.library-view` inside `resolveScopedRoot(document.activeElement)`.
     - `libraryPortalRoot(anchor?)`: fall back to `resolveScopedPortalContainer(anchor)` rather than `document.body`.
   - `LibraryCategoryModal.tsx`: portal via `createPortal(..., usePortalContainer())`, scope `Escape` listener to `host.visible !== false` and embedded focus containment.
   - `OfficeForms.tsx`, `MessageSelectionBar.tsx`, `Dropdown.tsx`, `usePrivateSessionLifecycle.ts`, `useGroupReadAndPresence.ts`, `useGroupComposerDraft.ts`, `useReplyRead.ts`, `AgentLivePeekDrawer.tsx`, `SettingsPanel.tsx`: replace all unscoped `document.querySelector` / `document.querySelectorAll('[aria-modal="true"]')` with `resolveScopedRoot` / `resolveScopedPortalContainer` / `hasVisibleModalDialog(el)` / `hasVisibleFloatingMenu(el)`, honor `[data-host-visible="false"]`, and scope `Escape` listeners cleanly.
   - `MessageAttachments.tsx` & `MessageImageViewer.tsx`: when appending temporary drag/exit ghosts into a custom `portalContainer` whose `getComputedStyle(portal).position === 'static'`, use viewport-relative `fixed` positioning (`left: box.left`, `top: box.top`) instead of `portalRect`-subtracted `absolute` positioning (keeping `absolute` + `portalRect` subtraction when `portal` is positioned, e.g. `.aexus-bot-portal-host`).

3. **Seat 05 Contracts (Scoped Shortcuts & `AexusBotRoot` Hygiene)**:
   - `useChannelKeyboardTriage.ts`:
     - `hasBlockingChannelOverlay(scopeEl?)`: pass `scopeEl` to `activeDialog(scopeEl)` (or check `resolveScopedRoot(scopeEl)`/`resolveScopedPortalContainer(scopeEl)`) and `hasVisibleFloatingMenu(scopeEl)` + scoped `BLOCKING_OVERLAY_SELECTOR` query.
     - `ensureGlobalChannelKeyboardTriage` & `useChannelKeyboardTriage`: check `resolveScopedRoot(section).dataset.hostVisible !== 'false'` and embedded focus containment so `J/K/Enter/Space/O/S/L/M/B/Esc` never fire when a sibling host element is focused.
   - `MessageView.tsx` (keep `<= 750` LOC — currently `694`):
     - Scope `window` `keydown` (`:440-464`) to `host.visible !== false`, embedded focus containment (`host.rootElement` / `host.portalContainer`), and pass `rootRef.current` (or `resolveScopedRoot`) to `hasVisibleModalDialog(...)`.
   - `LibraryView.tsx`:
     - Scope `window` `keydown` (`:310-330`) to `host.visible !== false`, embedded focus containment, and `activeDialog(containerEl)`.
   - `useBotChannelFeed.ts` & `BotChannelModals.tsx`:
     - Guard `Cmd+F` (`useBotChannelFeed.ts:515-537`) with `[data-host-visible="false"]` exclusion, embedded focus containment, and `hasVisibleModalDialog(el)`.
     - Guard `Escape` (`BotChannelModals.tsx:79-88`) with `isSurfaceNodeActive(overlayRef.current)` + embedded scope containment.
   - `AexusBotRoot.tsx`:
     - Remove module-global `retainedModuleEventHandlers` (`:56,90,116,142`) so `subs` are strictly instance-scoped to `controllerRef.current` (preserving StrictMode double-invoke remounts on the same fiber while guaranteeing 0 cross-instance handler leaks on genuine unmount -> later remount).
