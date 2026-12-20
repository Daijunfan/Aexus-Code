# Seat 05 — Scoped Portals Batch 1 (Chat, Messenger, Menu, Drawer, Dialogs, Placement & Drag Ghosts)

- **Finding**: `R7-PORTAL-01`
- **Exact Writable Files**:
  - `src/renderer/src/components/AppSelect.tsx`
  - `src/renderer/src/components/MessageMenu.tsx`
  - `src/renderer/src/components/HubQuickPeekDrawer.tsx`
  - `src/renderer/src/components/HubBotDispatcher.tsx`
  - `src/renderer/src/components/MessageWorkspace.tsx`
  - `src/renderer/src/components/ChatQuestions.tsx`
  - `src/renderer/src/components/ConversationSharedFiles.tsx`
  - `src/renderer/src/components/ConversationDownload.tsx`
  - `src/renderer/src/components/EmployeeDeleteDialog.tsx`
  - `src/renderer/src/components/PrivateConversationFiles.tsx`
  - `src/renderer/src/components/group/GroupConversationHeader.tsx`
  - `src/renderer/src/components/group/GroupComposerFooter.tsx`
  - `src/renderer/src/chat/QuoteSelection.tsx`
  - `src/renderer/src/chat/quoteSelectionPlacement.ts`
  - `src/renderer/src/chat/ReplyPreview.tsx`
  - `src/renderer/src/chat/VoiceRecorder.tsx`
  - `src/renderer/src/chat/MessageImageViewer.tsx`
  - `src/renderer/src/chat/MessageAttachments.tsx`
  - `src/renderer/src/chat/messageExpressionMotion.ts`
  - `src/renderer/src/chat/sortableListPointer.ts`
  - `src/renderer/src/chat/sortableListGeometry.ts`
  - `test/seat-r7-05-scoped-portals-chat-test.mjs` *(new)*
- **Read-Only**: All other source/test/config files — including `src/renderer/src/runtime/hostContext.tsx` (Seat 03), `src/renderer/src/chat/useMessageSurfaceVisible.ts` (Seat 06), `src/renderer/src/office/useDialogFocus.ts`, `src/renderer/src/i18n/zh-CN.ts` (zero new `uiText('...')` keys!), and all existing `test/seat-*.mjs`.

---

## 1. Root Cause & Required Changes

Across these 21 files, React portals (`createPortal(..., document.body)`), imperative ghost/animation DOM appends (`document.body.append(...)`, `document.body.dataset.messageSorting`), and root/viewport queries (`document.documentElement`, `window.innerWidth`, `window.innerHeight`, `document.querySelector(...)`) escape `.aexus-bot-root` into the host `<body>` and collide with sibling host views.

Use the portal and root helpers provided by Seat 03 (`src/renderer/src/runtime/hostContext.tsx`):
- `usePortalContainer()` (inside React components)
- `useHostRootElement()` (inside React components)
- `resolveScopedRoot(el?: Element | null)` (for non-hook helpers or element-anchored lookups)
- `resolveScopedPortalContainer(el?: Element | null)` (for imperative ghost/flight DOM elements or fallback lookup)

### 1.1 Scoped React Portals (Replace `createPortal(..., document.body)`)
Update every `createPortal(..., document.body)` across the following 13 files to portal into `portalTarget` (`usePortalContainer()` or `resolveScopedPortalContainer(anchorEl)`), and convert hardcoded viewport clamps (`window.innerWidth` / `window.innerHeight` / `100vw` / `100dvh`) to measure the scoped root's bounding rect (`scopedRoot.getBoundingClientRect()`) when `scopedRoot.dataset.hostMode === 'embedded'` (falling back to `window.innerWidth` / `window.innerHeight` in standalone mode):

1. **`src/renderer/src/components/AppSelect.tsx`** (`:12-32, 72-76, 129`):
   - Call `const portalTarget = usePortalContainer()` in `AppSelect` and pass `portalTarget` to `SelectMenu` (`:129`) instead of `document.body`.
   - In `computeMenuPosition` (`:12-32`): resolve `const scopeRoot = resolveScopedRoot(trigger)`; read `cssZoom` from `scopeRoot` (not bare `document.documentElement`); when `scopeRoot.dataset.hostMode === 'embedded'`, compute `containerBox = scopeRoot.getBoundingClientRect()` so `left`/`top`/`maxHeight` clamp inside the embedded pane rather than the outer browser window (converting coordinates relative to `portalTarget` if `.aexus-bot-portal-host` is `position: absolute` inside `.aexus-bot-root`!).
   - In the `MutationObserver` (`:72-76`): observe `scopeRoot` for `['data-presentation', 'data-host-visible']` instead of `document.documentElement`, and walk ancestors up to `scopeRoot`.
2. **`src/renderer/src/components/MessageMenu.tsx`** (`:22-29, 44-91`):
   - Call `const portalTarget = usePortalContainer()` and portal `:91` into `portalTarget` instead of `document.body`.
   - Read `presentation` and `zoom` from `scopeRoot = resolveScopedRoot(hostAnchor ?? portalTarget)` in `isMenuSurfaceActive` (`:25`), `place` (`:48-52`), and `MutationObserver` (`:59-72`).
   - When `scopeRoot.dataset.hostMode === 'embedded'`, clamp `x`/`y`/`maxWidth`/`maxHeight` against `portalTarget.getBoundingClientRect()` (converting client coordinates into `portalTarget`-local coordinates via `(clientX - portalRect.left) / scale`).
   - In `nested()` (`:74`), query `(scopeRoot ?? document)` / `portalTarget` rather than global `document.getElementById` if needed (keep `document.getElementById` fallback for compatibility).
3. **`src/renderer/src/components/HubQuickPeekDrawer.tsx`** (`:292-366, 368-526`):
   - Call `const portalTarget = usePortalContainer()` and `const hostRoot = useHostRootElement()`.
   - Portal `:525` into `portalTarget` instead of `document.body`.
   - Read `currentPresentation` (`:293`) from `hostRoot ?? resolveScopedRoot(portalTarget)` instead of `document.documentElement`.
   - In `handleResizePointerDown` (`:193-195`), use `hostRoot?.getBoundingClientRect().width ?? window.innerWidth` in embedded mode.
   - In `drawerStyle` (`:327-342`), replace hardcoded `'100dvh'` / `'100vw'` with `'var(--aexus-vh, 100dvh)'` and `'var(--aexus-vw, 100vw)'` (e.g. `height: 'var(--aexus-vh, 100dvh)'`, `maxHeight: 'var(--aexus-vh, 100dvh)'`, `width: clamp(360px, ${widthPct}, calc(var(--aexus-vw, 100vw) - 24px))`).
4. **`src/renderer/src/components/HubBotDispatcher.tsx`** (`:138-190, 412`):
   - Call `const portalTarget = usePortalContainer()` and `const hostRoot = useHostRootElement()`.
   - Portal `:412` into `portalTarget` instead of `document.body`.
   - Position relative to `portalTarget.getBoundingClientRect()` when `hostRoot?.dataset.hostMode === 'embedded'`, using `position: 'var(--aexus-overlay-pos, fixed)' as any` and `maxWidth: 'calc(var(--aexus-vw, 100vw) - 24px)'`.
5. **`src/renderer/src/components/MessageWorkspace.tsx`** (`:16-21, 33-98`):
   - Call `const portalTarget = usePortalContainer()` and `const hostRoot = useHostRootElement()`.
   - Portal `:98` into `portalTarget` instead of `document.body`.
   - Replace `document.documentElement` reads/observers (`:19, 33, 38, 51, 52`) with `const scopeRoot = hostRoot ?? resolveScopedRoot(hostProbeRef.current)` observing `['data-presentation', 'data-host-visible']`.
   - Scope `[aria-modal="true"]` and `.cmdk-backdrop, ...` checks (`:76-77`) to `scopeRoot` (instead of bare `document.querySelectorAll`).
6. **`src/renderer/src/components/ChatQuestions.tsx`** (`:33, 65`):
   - In `PendingQuestions` (`:54-67`): call `const portalTarget = usePortalContainer()`, portal `:65` into `portalTarget` instead of `document.body`.
   - In `ChatQuestionCard` (`:33`): replace bare `document.documentElement.dataset.windowHidden !== 'true'` with `!isOsWindowHidden(cardRef.current)`.
7. **`src/renderer/src/components/ConversationSharedFiles.tsx`** (`:121, 123`):
   - Call `const portalTarget = usePortalContainer()` and portal both the trash confirmation dialog (`:121`) and file preview dialog (`:123`) into `portalTarget` instead of `document.body`.
8. **`src/renderer/src/components/ConversationDownload.tsx`** (`:28`):
   - Call `const portalTarget = usePortalContainer()` inside `WorkspaceCopyDialog` and portal `:28` into `portalTarget` instead of `document.body`.
9. **`src/renderer/src/components/EmployeeDeleteDialog.tsx`** (`:33-54`):
   - Call `const portalTarget = usePortalContainer()` and portal `:54` into `portalTarget` instead of `document.body`.
10. **`src/renderer/src/components/PrivateConversationFiles.tsx`** (`:53-68`):
    - Call `const portalTarget = usePortalContainer()` inside `ClearPrivateHistoryDialog` and portal `:68` into `portalTarget` instead of `document.body`.
11. **`src/renderer/src/components/group/GroupConversationHeader.tsx`** (`:567-616`):
    - Call `const portalTarget = usePortalContainer()` inside `GroupConversationModals` and portal the withdraw confirmation dialog (`:615`) into `portalTarget` instead of `document.body`.
12. **`src/renderer/src/components/group/GroupComposerFooter.tsx`** (`:14-67, 241-267`):
    - In `GroupComposerFooter`: call `const portalTarget = usePortalContainer()` and portal the playbook menu (`:266`) into `portalTarget` instead of `document.body`. When `resolveScopedRoot(playbookWrapRef.current).dataset.hostMode === 'embedded'`, adjust `playbookPos` to `portalTarget`-local coordinates and `position: 'var(--aexus-overlay-pos, fixed)' as any`.
    - In `observeTopLevelOverlays(onOverlayChange, scopeRootEl?: Element | null)` (`:14-67`): accept optional `scopeRootEl`; when `scopeRootEl` is provided, observe ONLY `resolveScopedPortalContainer(scopeRootEl)` and `resolveScopedRoot(scopeRootEl).querySelector('.app')` instead of `document.body` / `document.querySelector('.app')`.

### 1.2 Scoped Placement, Ghosts, Selection & Sortable Drag State (`QuoteSelection`, `ReplyPreview`, `VoiceRecorder`, `MessageImageViewer`, `MessageAttachments`, `messageExpressionMotion`, `sortableList*`)
13. **`src/renderer/src/chat/QuoteSelection.tsx`** (`:181-212, 376-389, 515-525`):
    - Call `const portalTarget = usePortalContainer()` and `const hostRoot = useHostRootElement()`.
    - Portal `<QuoteSelectionToolbar />` (`:524`) into `portalTarget` instead of `document.body`.
    - Pass `container.current` (or `hostRoot`) into `readZoomMetrics(el)`, `hasBlockingOverlayForQuote(el)`, and `observeOverlayPortals(checkBlocking, el)`.
    - Update `visibilityObserver` (`:376-389`) to observe `scopeRoot = hostRoot ?? resolveScopedRoot(root)` for `['data-presentation', 'data-host-visible', 'style']` instead of `document.documentElement`, walking up to `scopeRoot`.
    - When `scopeRoot.dataset.hostMode === 'embedded'`, clamp placement within `portalTarget.getBoundingClientRect()` and convert to `portalTarget`-local coordinates.
14. **`src/renderer/src/chat/quoteSelectionPlacement.ts`** (`:20-79, 88-104, 116-161`):
    - **`observeOverlayPortals(onOverlayChange, scopeEl?: Element | null)`** (`:20-79`): scope `portalRoots` to `[resolveScopedPortalContainer(scopeEl), resolveScopedRoot(scopeEl).querySelector('.app')].filter(Boolean)` when `scopeEl` is provided (keeping existing fallback only when `scopeEl` is null/detached).
    - **`hasBlockingOverlayForQuote(containerEl)`** (`:88-104`): query within `const scopeRoot = resolveScopedRoot(containerEl)` (instead of global `document.querySelectorAll`), so a modal/menu in a sibling host pane never blocks `QuoteSelection` inside `.aexus-bot-root`!
    - **`readZoomMetrics(scopeEl?: Element | null)`** (`:116-161`):
      - Read zoom metrics from `const targetEl = scopeEl ? resolveScopedRoot(scopeEl) : document.documentElement` (avoiding stale global `zoomCache` across different roots by keying cache by `targetEl` or using a `WeakMap<HTMLElement, ZoomCacheEntry>`).
      - **Never** install a permanent leaked `window.addEventListener('resize', invalidateZoomCache)` (`:126-129`); instead, invalidate via `ResizeObserver` / cleanup or a ref-counted/on-demand comparison (`inlineZoom`, `pageZoomVar`, `rect.width`, `rect.height`, `innerW`, `innerH`, `clientW`). When `targetEl.dataset.hostMode === 'embedded'`, compute `visualW`/`visualH` from `targetEl.getBoundingClientRect()` (or `portalContainer.getBoundingClientRect()`).
15. **`src/renderer/src/chat/ReplyPreview.tsx`** (`:42-51, 125-140, 226-239, 319-388`):
    - Call `const portalTarget = usePortalContainer()`.
    - Portal `ReplyHoverCard` (`:237`) into `portalTarget` instead of `document.body`.
    - In `isReplyAnchorSurfaceActive` (`:42-51`) and `MutationObserver` (`:125-140`), read `data-presentation` / `data-host-visible` from `resolveScopedRoot(el)` instead of `document.documentElement`.
    - In `readHoverViewportMetrics(anchorEl)` (`:319-326`) and `ReplyHoverCard` (`:354-387`), read zoom and ambient toast selector (`.ambient-feedback-pill, ...`) from `scopeRoot = resolveScopedRoot(anchorEl)` and position relative to `portalTarget` when embedded.
16. **`src/renderer/src/chat/VoiceRecorder.tsx`** (`:27`):
    - Call `const portalTarget = usePortalContainer()` inside `RecordingDialog` (or pass `portalTarget` from `VoiceRecorder`) and portal `:27` into `portalTarget` instead of `document.body`.
17. **`src/renderer/src/chat/MessageImageViewer.tsx`** (`:65-68, 161`):
    - Call `const portalTarget = usePortalContainer()` and portal `:161` into `portalTarget` instead of `document.body`.
    - In `close()` (`:65-68`), append the inert exit snapshot `copy` into `resolveScopedPortalContainer(node)` (or `portalTarget`) instead of `document.body.append(copy)`.
    - In `thumbnailTransform()` (`:52-57`), compute relative to `portalTarget` / `viewport` safely when embedded.
18. **`src/renderer/src/chat/MessageAttachments.tsx`** (`:156-166`):
    - In `animateChipExit(target)` (`:156-166`): resolve `portal = resolveScopedPortalContainer(target)` and `scopeRoot = resolveScopedRoot(target)`; read `scale` from `scopeRoot`; if `scopeRoot.dataset.hostMode === 'embedded'`, position `ghost` relative to `portal.getBoundingClientRect()` (`position: 'absolute'`), and append `ghost` to `portal` instead of `document.body.append(ghost)`.
19. **`src/renderer/src/chat/messageExpressionMotion.ts`** (`:24-29`):
    - In `useMessageExpression` (`:24`): resolve `portal = resolveScopedPortalContainer(target)` and append `glyph` to `portal` instead of `document.body.append(glyph)`. Adjust `x`/`y`/`toX`/`toY` by `portalRect` when `portal !== document.body` and `getComputedStyle(portal).position !== 'fixed'`.
20. **`src/renderer/src/chat/sortableListPointer.ts`** (`:258`) & **`src/renderer/src/chat/sortableListGeometry.ts`** (`:80-88`):
    - Replace `document.body.dataset.messageSorting = axis` (`sortableListPointer.ts:258`) and `delete document.body.dataset.messageSorting` (`sortableListGeometry.ts:87`) with setting/deleting `data-message-sorting` on `resolveScopedRoot(list)` (falling back to `document.body` only if no `.aexus-bot-root` ancestor exists), keeping `list.dataset.sorting` intact.

---

## 2. Verification

Create `test/seat-r7-05-scoped-portals-chat-test.mjs` (`--web` headless Playwright + isolated temp `AEXUS_BOT_HOME`):
1. **Portal Containment**:
   - Render a host page containing a sibling host pane + an embedded `<AexusBotRoot host={{ mode: 'embedded', ... }} />`.
   - Open `AppSelect`, `MessageMenu`, `HubSplitStage` (`HubQuickPeekDrawer`), `HubBotPopover`, `MessageWorkspace`, `PendingQuestions`, `EmployeeDeleteDialog`, `MessageImageViewer`, `ReplyPreview` hover card, and `QuoteSelection` toolbar.
   - Assert every portal overlay renders inside `.aexus-bot-root > .aexus-bot-portal-host` and **0** new overlay children are appended directly to `document.body`.
2. **Sibling Isolation**:
   - Mount a `[role="dialog"][aria-modal="true"]` inside the sibling host pane (outside `.aexus-bot-root`).
   - Verify `QuoteSelection` (`hasBlockingOverlayForQuote`) inside `.aexus-bot-root` is **not** blocked by the sibling host modal, and `SortableList` dragging sets `data-message-sorting` on `.aexus-bot-root` rather than `document.body`.
3. **Imperative Ghost Containment**:
   - Trigger `animateChipExit` (`DraftFiles` attachment removal) and `MessageImageViewer` close transition: verify exit clones mount inside `.aexus-bot-portal-host` and are removed after animation completion, leaving `document.body` clean.

Run:
```sh
npm run typecheck
npm run build
node test/seat-r7-05-scoped-portals-chat-test.mjs --web
```
