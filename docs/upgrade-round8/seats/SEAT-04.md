# Seat 04 — Scoped Modals/Overlays, `LibraryCategoryModal` Portal & Embedded Ghost Positioning

> **Findings**: `R8-EMBED-01`, `R8-EMBED-02`
> **Contracts**: `docs/upgrade-round8/INTERFACE_CONTRACTS.md` §1, §5

---

## 1. Strictly Owned Writable Files (`0` Overlaps)

- `src/renderer/src/library/LibraryCategoryModal.tsx` *(modify)*
- `src/renderer/src/office/useDialogFocus.ts` *(modify)*
- `src/renderer/src/library/libraryText.ts` *(modify)*
- `src/renderer/src/office/OfficeForms.tsx` *(modify)*
- `src/renderer/src/components/MessageSelectionBar.tsx` *(modify)*
- `src/renderer/src/components/Dropdown.tsx` *(modify)*
- `src/renderer/src/components/private/usePrivateSessionLifecycle.ts` *(modify)*
- `src/renderer/src/components/group/useGroupReadAndPresence.ts` *(modify)*
- `src/renderer/src/components/group/useGroupComposerDraft.ts` *(modify)*
- `src/renderer/src/chat/useReplyRead.ts` *(modify)*
- `src/renderer/src/chat/AgentLivePeekDrawer.tsx` *(modify)*
- `src/renderer/src/components/SettingsPanel.tsx` *(modify)*
- `src/renderer/src/chat/MessageAttachments.tsx` *(modify)*
- `src/renderer/src/chat/MessageImageViewer.tsx` *(modify)*
- `test/seat-r8-04-scoped-dialogs-portals-test.mjs` *(new)*

**Strictly Read-Only**: `src/renderer/src/runtime/hostContext.tsx`, `src/renderer/src/chat/useMessageSurfaceVisible.ts`, `src/renderer/src/i18n/zh-CN.ts`, and all other files not listed above.

---

## 2. Concrete Implementation Requirements

1. **`LibraryCategoryModal.tsx` Portal & Scoped Escape (`R8-EMBED-01`)**:
   - Call `useHostRuntime()` and `usePortalContainer()`.
   - Portal `<div className="library-modal-backdrop library-category-modal-backdrop">` via `createPortal(..., portalContainer)`.
   - Guard `:70` `window.addEventListener('keydown', onKeyDown)` with `host.visible !== false` and embedded focus containment (so `Escape` does not close the modal when focus belongs to a sibling host pane).

2. **`useDialogFocus.ts` & `libraryText.ts` Root/Visibility Scoping (`R8-EMBED-02`)**:
   - `src/renderer/src/office/useDialogFocus.ts`:
     - Add `[data-host-visible="false"]` to `HIDDEN_ANCESTOR_SELECTOR` (`:5`).
     - Update `activeDialog(scopeEl?: Element | null): HTMLElement | undefined`: when `scopeEl` is provided OR `document.documentElement.dataset.aexusEmbedded === 'true'`, resolve `root = resolveScopedRoot(scopeEl ?? document.activeElement)` and `portal = resolveScopedPortalContainer(scopeEl ?? root)`, and inspect `[aria-modal="true"]` only within `root` and `portal` (never sibling host `[aria-modal="true"]` dialogs!). Preserve full-document scan when standalone (`data-aexus-embedded !== 'true'` and no `scopeEl`).
     - Update `useDialogFocus(selector, open, returnFocus?, initialFocus?, scopeEl?)` to locate `dialog` within `scopeEl` / scoped `root`+`portal` when embedded and call `activeDialog(dialog ?? scopeEl)` in `topmost`.
   - `src/renderer/src/library/libraryText.ts`:
     - Add `[data-host-visible="false"]` to `isHiddenOrFrozenSurfaceNode` (`:107-119`).
     - Scope `isLibrarySurfaceActive` (`:121-139`) to `resolveScopedRoot(el ?? document.activeElement)` when embedded (`data-aexus-embedded === 'true'`).
     - In `libraryPortalRoot(anchor?)` (`:141-155`), fall back to `resolveScopedPortalContainer(anchor)` instead of `document.body`.

3. **Eliminate All 9 Remaining Unscoped `document.querySelector` / Overlay & Focus Leaks (`R8-EMBED-02`)**:
   - `src/renderer/src/office/OfficeForms.tsx:175,180`: replace `document.querySelector('.app-select-menu,.messenger-menu')` with `hasVisibleFloatingMenu(formRef.current)` (or scoped root/portal query) and guard `keydown` with `host.visible !== false` + embedded focus containment (`isSurfaceNodeActive`).
   - `src/renderer/src/components/MessageSelectionBar.tsx:20`: replace `document.querySelector('.messenger-menu,.app-select-menu')` with `hasVisibleFloatingMenu(barAnchorRef.current)` (add/use ref on root bar element).
   - `src/renderer/src/components/Dropdown.tsx:32,46`: scope `:46` overlay selector query to `resolveScopedRoot(triggerRef)` & `resolveScopedPortalContainer(triggerRef)` (never whole `document`), and use `resolveScopedRoot(triggerRef).getBoundingClientRect().width` / `portalRect` when `surface` is null (`:32`).
   - `src/renderer/src/components/private/usePrivateSessionLifecycle.ts:158-171`: scope `.picker .ctl.open` and `.cmdk-backdrop, .spotlight-backdrop...` queries to `resolveScopedRoot(anchorEl)` & `resolveScopedPortalContainer(anchorEl)`.
   - `src/renderer/src/components/group/useGroupReadAndPresence.ts:162`: scope `[data-group-playbooks-menu="true"], .group-mention-menu` query to `resolveScopedRoot(containerEl)` & `resolveScopedPortalContainer(containerEl)`.
   - `src/renderer/src/components/group/useGroupComposerDraft.ts:350-351,368,383,399-400`: pass `composeBoxRef.current` to `observeTopLevelOverlays(..., composeBoxRef.current)` and `hasVisibleModalDialog(composeBoxRef.current)` / `hasVisibleFloatingMenu(composeBoxRef.current)`, and clamp `updatePos` against `portalRect` when embedded.
   - `src/renderer/src/chat/useReplyRead.ts:48-54,103-113`:
     - Add `[data-host-visible="false"]` to `area.closest(...)` and check `resolveScopedRoot(area).dataset.hostVisible === 'false'`.
     - Replace `document.querySelectorAll('[aria-modal="true"],.messenger-menu,.app-select-menu')` (`:49`) with scoped query across `resolveScopedRoot(area)` and `resolveScopedPortalContainer(area)` (`hasVisibleModalDialog(area) || hasVisibleFloatingMenu(area)`).
   - `src/renderer/src/chat/AgentLivePeekDrawer.tsx:203`: replace `!document.querySelector('.messenger-menu,.app-select-menu')` with `!hasVisibleFloatingMenu(drawerRef.current)` (or scoped portal/root check).
   - `src/renderer/src/components/SettingsPanel.tsx:283,289,296,303-310`: scope `:289` overlay query and `activeDialog(panelRef.current)` to `resolveScopedRoot(panelRef.current)` + `resolveScopedPortalContainer(panelRef.current)`, and guard `Escape` (`:303-310`) with `host.visible !== false` + embedded focus containment.

4. **Static Custom `portalContainer` Ghost Positioning (`MessageAttachments.tsx` & `MessageImageViewer.tsx`) — `R8-EMBED-02`**:
   - In `MessageAttachments.tsx:160-175` and `MessageImageViewer.tsx:58,71-73`, when `portalTarget !== document.body`, check `const portalPositioned = getComputedStyle(portalTarget).position !== 'static'`. Only subtract `portalRect.left`/`top` and use `position: 'absolute'` when `portalPositioned === true`; if a host passes a `position: static` `portalContainer`, position using `position: 'fixed'` viewport coordinates (so drag/exit ghosts never offset relative to an arbitrary ancestor `offsetParent`).

5. **New Verification Suite (`test/seat-r8-04-scoped-dialogs-portals-test.mjs`)**:
   - Static audit: zero bare `document.querySelector('.app-select-menu')` / `document.querySelectorAll('[aria-modal="true"]')` / `document.body` fallbacks across all 14 Seat 04 files.
   - Headless Chromium (`--web`) embedded sibling-view E2E:
     1. Mount `<AexusBotRoot host={{ mode: 'embedded', ... }} />` alongside `#host-sibling-pane` containing a host `<div role="dialog" aria-modal="true">` and `<div className="messenger-menu">`.
     2. Verify `LibraryCategoryModal` portals into `.aexus-bot-portal-host` (0 `document.body` nodes) and ignores `Escape` while focus is inside `#host-sibling-pane`.
     3. Verify `activeDialog()`, `useDialogFocus`, `SettingsPanel` `Escape`, `Dropdown`, `useReplyRead` (`useReadAtBottom`), and `libraryText` ignore `#host-sibling-pane`'s external `[aria-modal="true"]` / `.messenger-menu` and honor `data-host-visible="false"`.
     4. Verify custom `position: static` `portalContainer` positions drag/exit clones accurately without `offsetParent` drift.

---

## 3. Seat Acceptance Gate

```sh
npm run typecheck && npm run build
node test/architecture-boundaries-test.mjs
node test/seat-r7-05-scoped-portals-chat-test.mjs --web
node test/seat-r7-06-scoped-portals-observers-test.mjs --web
node test/seat-r8-04-scoped-dialogs-portals-test.mjs --web
```
