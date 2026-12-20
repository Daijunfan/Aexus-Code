# Seat 03 — CSS Cascade Layer Regression (`plugins.css`/`library-shelf-stage.css`), `?embed=1` `web.css` Isolation & Inline Viewport Units

> **Findings**: `R8-REG-01`, `R8-CSS-01`, `R8-EMBED-03` (`ShortcutCheatsheetModal.tsx` only)
> **Contracts**: `docs/upgrade-round8/INTERFACE_CONTRACTS.md` §1, §4, §5

---

## 1. Strictly Owned Writable Files (`0` Overlaps)

- `src/renderer/src/assets/plugins.css` *(modify)*
- `src/renderer/src/library/library-shelf-stage.css` *(modify)*
- `src/renderer/src/web/web.css` *(modify)*
- `src/renderer/src/components/ShortcutCheatsheetModal.tsx` *(modify)*
- `src/renderer/src/library/LibraryQuickLookSidebar.tsx` *(modify)*
- `src/renderer/src/library/LibraryDocumentViewer.tsx` *(modify)*
- `test/seat-r8-03-css-layers-embed-viewport-test.mjs` *(new)*

**Strictly Read-Only**: All `src/renderer/src/styles/*`, `src/renderer/src/main.tsx`, `src/renderer/src/embed.ts`, `src/renderer/src/runtime/embedStyles.ts`, `src/renderer/src/i18n/zh-CN.ts`, and `test/seat-r5-12-web-transport-pdf-parity-test.mjs` (`LibraryQuickLookSidebar.tsx` must stay `<= 750` LOC).

---

## 2. Concrete Implementation Requirements

1. **Fix Unlayered CSS Override Regression (`src/renderer/src/assets/plugins.css` & `src/renderer/src/library/library-shelf-stage.css`) — `R8-REG-01`**:
   - Wrap the entirety of `src/renderer/src/assets/plugins.css` in `@layer reset { ... }`. Because `tokens.css` declares `@layer reset, tokens, surfaces, views;`, `@layer reset` places legacy plugin defaults strictly beneath `@layer surfaces` (`workbench.css`, `shared.css`) and `@layer views` (`employee-workbench.css`), preventing `.file-toolbar { display: flex; padding: 12px 18px }` and `.file-list { padding: 8px }` from overriding `.employee-files .file-toolbar { display: grid; height: 66px }` and `.employee-files .file-list { padding: 72px 6px 8px }` — restoring `test/seat-r5-12-web-transport-pdf-parity-test.mjs` (`#emp-wb .file-row` hover) and production `EmployeeWorkbench` / `ConversationWorkspace` layout!
   - Wrap the entirety of `src/renderer/src/library/library-shelf-stage.css` in `@layer views { ... }`.

2. **Fix `?embed=1` `web.css` Portal-Host Sizing Collision (`src/renderer/src/web/web.css:81-91`) — `R8-CSS-01`**:
   - In `src/renderer/src/web/web.css`:
     - Keep `@layer views` wrapping and all standalone `html[data-client-mode=web]:not([data-aexus-embedded="true"])` rules 100% intact (preserving `seat-r7-08` and `seat-r6-14` standalone `--web-vw` / `--web-vh` zoom parity).
     - At lines `82-91`, ensure `.aexus-bot-portal-host > ...` and embedded descendants when `data-aexus-embedded="true"` resolve against `var(--aexus-vw, var(--web-vw, 100vw))` / `var(--aexus-vh, var(--web-vh, 100dvh))` (or exclude `[data-aexus-embedded="true"]` from raw `var(--web-vw)`/`var(--web-vh)` clamping at lines `82-91` and provide `var(--aexus-vw)` / `var(--aexus-vh)` sizing inside `[data-aexus-embedded="true"]`) so `?embed=1` web overlays fit inside `.aexus-bot-portal-host` (`100cqw`/`100cqh`) without clipping!

3. **Replace Raw Inline `vw`/`dvh` & Scope `ShortcutCheatsheetModal` Keyboard (`ShortcutCheatsheetModal.tsx`, `LibraryQuickLookSidebar.tsx`, `LibraryDocumentViewer.tsx`) — `R8-CSS-01` & `R8-EMBED-03`**:
   - `src/renderer/src/components/ShortcutCheatsheetModal.tsx`:
     - Line `191`: replace `width: 'min(740px, calc(100vw - 32px))'` with `width: 'min(740px, calc(var(--aexus-vw, var(--web-vw, 100vw)) - 32px))'`.
     - Lines `72-98`: scope `window.addEventListener('keydown', onKeyDown, true)` using `useHostRuntime()` (`host.visible !== false` + embedded focus containment against `host.rootElement` / `host.portalContainer` so `Escape` and `/` do not hijack sibling host views).
   - `src/renderer/src/library/LibraryQuickLookSidebar.tsx` (keep `<= 750` LOC):
     - Line `568`: replace `min(62dvh, calc(var(--web-vh, 100dvh) * 0.62))` with `calc(var(--aexus-vh, var(--web-vh, 100dvh)) * 0.62)`.
   - `src/renderer/src/library/LibraryDocumentViewer.tsx`:
     - Line `795`: use `min(calc(var(--aexus-vh, var(--web-vh, 100dvh)) - 140px), calc(var(--web-vh, 100dvh) - 140px))` (both matches `seat-r5-12:126`'s static check `/calc\(var\(--web-vh,\s*100dvh\)\s*-\s*140px\)/` AND bounds embedded video to `100cqh - 140px`!).
     - Line `808`: replace `min(480px, 85vw)` with `min(480px, calc(var(--aexus-vw, var(--web-vw, 100vw)) * 0.85))`.

4. **New Verification Suite (`test/seat-r8-03-css-layers-embed-viewport-test.mjs`)**:
   - Verify `assets/plugins.css` (`@layer reset`) and `library-shelf-stage.css` (`@layer views`) parse cleanly with esbuild and never override `.employee-files .file-toolbar` / `.file-list`.
   - Verify in headless Chromium (`--web`): (a) `?embed=1` (`data-client-mode="web"` + `data-aexus-embedded="true"`) inside a `560x420` container keeps `.aexus-bot-portal-host > .office-panel-wrap` / `.shortcuts-dialog` / QuickLook video / DocumentViewer media strictly `<= 560px` wide and `<= 420px` tall; (b) `ShortcutCheatsheetModal` `Escape` and `/` do not intercept keystrokes when focus is in a sibling host pane.

---

## 3. Seat Acceptance Gate

```sh
npm run typecheck && npm run build && npm run build:web
AEXUS_BOT_HIDDEN=1 node test/seat-r5-12-web-transport-pdf-parity-test.mjs
node test/seat-r5-12-web-transport-pdf-parity-test.mjs --web
node test/seat-r7-07-css-scoping-core-test.mjs --web
node test/seat-r7-08-css-scoping-views-test.mjs --web
node test/seat-r8-03-css-layers-embed-viewport-test.mjs --web
```
