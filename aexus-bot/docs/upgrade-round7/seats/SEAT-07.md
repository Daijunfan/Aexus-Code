# Seat 07 — CSS Layer & Root Scoping Batch 1 (Tokens, Themes, Base, Chrome, Overlays & Layout)

- **Findings**: `R7-CSS-01`, `R6-UI-05`
- **Exact Writable Files**:
  - `src/renderer/src/styles/tokens.css`
  - `src/renderer/src/styles/themes.css`
  - `src/renderer/src/styles/base.css`
  - `src/renderer/src/styles/standalone-reset.css`
  - `src/renderer/src/styles/panels.css`
  - `src/renderer/src/styles/workbench.css`
  - `src/renderer/src/styles/application-launcher.css`
  - `src/renderer/src/styles/company-views.css`
  - `src/renderer/src/styles/team-layout.css`
  - `src/renderer/src/styles/surfaces.css`
  - `src/renderer/src/styles/session.css`
  - `src/renderer/src/styles/chat.css`
  - `src/renderer/src/styles/shared.css`
  - `src/renderer/src/styles/collaboration.css`
  - `src/renderer/src/styles/scrollbars.css`
  - `src/renderer/src/styles/fragments.css`
  - `src/renderer/src/styles/ambient-motion.css`
  - `src/renderer/src/styles/desktop-quit.css`
  - `src/renderer/src/styles/message-bubble-contour.css`
  - `test/seat-r7-07-css-scoping-core-test.mjs` *(new)*
- **Read-Only**: `src/renderer/src/i18n/zh-CN.ts`, `src/renderer/src/styles/plugin-access.css`, `src/renderer/src/pluginHost.tsx`, `src/renderer/src/main.tsx`, `src/renderer/src/runtime/embedStyles.ts`, and all CSS files owned by Seat 08.

---

## 1. Frozen Cross-Seat CSS Contracts (`SPEC.md §5.4`)

All Batch 1 stylesheets participate in `tokens.css:1`'s 4-layer cascade (`@layer reset, tokens, surfaces, views;`) and obey these frozen rules:

1. **`.aexus-bot-root` & Embedded Container Collapse Guard (`base.css`)**:
   ```css
   .aexus-bot-root {
     --aexus-vw: var(--web-vw, 100vw);
     --aexus-vh: var(--web-vh, 100dvh);
     --aexus-overlay-pos: fixed;
   }
   .aexus-bot-root[data-host-mode="embedded"] {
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
   }
   ```
   *(Pairing `display: flex; flex-direction: column; width: 100%; height: 100%; min-width: 0; min-height: 0;` with `container-type: size` is mandatory so a bounded-height flex/grid host pane never collapses to `0px`!)*

2. **`.aexus-bot-portal-host` (`base.css`)**:
   ```css
   .aexus-bot-portal-host {
     position: fixed;
     inset: 0;
     pointer-events: none;
     z-index: 9000;
   }
   .aexus-bot-root[data-host-mode="embedded"] > .aexus-bot-portal-host {
     position: absolute;
     inset: 0;
     pointer-events: none;
     z-index: 9000;
     overflow: hidden;
   }
   .aexus-bot-portal-host > * {
     pointer-events: auto;
   }
   ```

3. **`.company-header[data-embedded-toolbar="true"]` (`workbench.css` / `surfaces.css` / `company-views.css`)**:
   ```css
   .company-header[data-embedded-toolbar="true"] {
     -webkit-app-region: no-drag;
     padding-left: 12px;
     padding-right: 12px;
   }
   ```
   *(Zero macOS traffic-light `86px` left inset and non-draggable so host window drag regions stay unaffected.)*

4. **Token & Root Attribute Scoping (`:is(.aexus-bot-root, :root:not([data-aexus-embedded="true"]))`)**:
   - In `tokens.css` & `themes.css`, replace bare `:root` / `:root[...]` with `:is(.aexus-bot-root, :root:not([data-aexus-embedded="true"]))[...]` (zero `:has()`). Standalone component test harnesses that lack `data-client-mode` keep working seamlessly, while embedded hosts marking `document.documentElement.dataset.aexusEmbedded = 'true'` block all `:root` token/theme leakage onto the host document!
   - Across all shared stylesheets, replace `:root[...]` / `html[...]` / `body[...]` prefixes with `:is(.aexus-bot-root, :root:not([data-aexus-embedded="true"]))[...]` (or `.aexus-bot-root[...]` for embedded-aware states like `[data-presentation]`, `[data-window-hidden="true"]`, `[data-split-resizing]`).

---

## 2. File-by-File Inventory & Exact Migrations (19 CSS Files)

### 2.1 Layer Wrapping (`13` Currently Unlayered Batch 1 Files)
Currently only 6 Batch 1 files use `@layer` (`tokens.css`, `themes.css`, `base.css`, `standalone-reset.css`, `surfaces.css`, `fragments.css`). Wrap the remaining **13** files so unlayered CSS never overrides `@layer` specificity:
- `@layer tokens`: `tokens.css`, `themes.css` (note: keep non-token rules at `themes.css:126-232` inside `@layer surfaces` or `@layer views` while keeping `:is(.aexus-bot-root, :root:not([data-aexus-embedded="true"]))` token blocks in `@layer tokens`).
- `@layer reset`: `base.css`, `standalone-reset.css` (unchanged: imported ONLY in standalone `main.tsx`, excluded from `embedStyles.ts`).
- `@layer surfaces`: `panels.css`, `workbench.css`, `application-launcher.css`, `company-views.css`, `team-layout.css`, `surfaces.css`, `session.css`, `shared.css`, `scrollbars.css`, `ambient-motion.css`, `desktop-quit.css`.
- `@layer views`: `chat.css`, `collaboration.css`, `fragments.css`, `message-bubble-contour.css`.

### 2.2 Exact Selector, Viewport Unit (`100vh`/`vh`/`100vw`) & `position: fixed` Fixes
1. **`tokens.css` (`149L`)**: `:4,5,94` — replace `:root` and `:root[data-shell-theme="..."]` with `:is(.aexus-bot-root, :root:not([data-aexus-embedded="true"]))` and `:is(.aexus-bot-root, :root:not([data-aexus-embedded="true"]))[data-shell-theme="..."]`.
2. **`themes.css` (`233L`)**:
   - `:4,5,75`: replace `:root[data-theme]` / `:root:is(...)` with `:is(.aexus-bot-root, :root:not([data-aexus-embedded="true"]))[data-theme]` / `:is(.aexus-bot-root, :root:not([data-aexus-embedded="true"])):is(...)`.
   - `:221`: `.app-select-menu` `position: fixed` -> `position: var(--aexus-overlay-pos, fixed)`.
   - Split token blocks (`:4-124`) in `@layer tokens` and component surface rules (`:126-232`) in `@layer surfaces`.
3. **`base.css` (`55L`)**: add the frozen `.aexus-bot-root`, `.aexus-bot-root[data-host-mode="embedded"]`, and `.aexus-bot-portal-host` rules (§1). Scope `.app`, `.titlebar` safely inside `.aexus-bot-root` (`min-height: 0;`).
4. **`standalone-reset.css` (`21L`)**: keep standalone-only (`:root`, `html, body, #root { height: 100%; margin: 0; overflow: hidden; }`). Excluded from `embedStyles.ts`.
5. **`panels.css` (`155L`)**:
   - `:6`: `.office-panel-wrap, .conversation-layer` `position: fixed` -> `position: var(--aexus-overlay-pos, fixed)`.
   - `:9,12`: `:root:is(...)` -> `:is(.aexus-bot-root, :root:not([data-aexus-embedded="true"])):is(...)`.
   - `:13,15,54,79,93,119,148`: replace `100vw` / `80vw` / `100dvh` / `84dvh` / `36vh` with `var(--aexus-vw, 100vw)` (`calc(var(--aexus-vw, 100vw) * 0.8)`) and `var(--aexus-vh, 100dvh)` (`calc(var(--aexus-vh, 100dvh) * 0.84)`, `calc(var(--aexus-vh, 100dvh) * 0.36)`).
6. **`workbench.css` (`329L`)**:
   - `:3,43,46,53,72,98,132,140,155,189`: replace `100vw`, `vw` (`clamp(..., 4vw, ...)` -> `cqw` or `min(..., calc(var(--aexus-vw, 100vw) * 0.04), ...)`), `100dvh`, `36vh`, `24vh`, `32vh` with `--aexus-vw` / `--aexus-vh` expressions.
   - `:202-213`: replace `:root:is(...)` with `:is(.aexus-bot-root, :root:not([data-aexus-embedded="true"])):is(...)`.
   - `:222`: ensure `.company-header[data-embedded-toolbar="true"]` resets `padding-left: 12px; padding-right: 12px; -webkit-app-region: no-drag;` (overriding the `86px` macOS traffic-light padding).
   - `:323`: `position: fixed` -> `position: var(--aexus-overlay-pos, fixed)`.
7. **`application-launcher.css` (`53L`)**:
   - `:42`: replace raw `100vh` (`max-height`) with `calc(var(--aexus-vh, 100dvh) - ...)`!
8. **`company-views.css` (`40L`)**:
   - `:5,29`: replace `100vw` with `var(--aexus-vw, 100vw)`.
   - `:36,39`: replace `html[data-presentation=...]` / `html[data-presentation]` with `:is(.aexus-bot-root, :root:not([data-aexus-embedded="true"]))[data-presentation...]`.
   - Use `@container` or keep responsive rules working smoothly inside embedded `.aexus-bot-root[data-host-mode="embedded"]` (`container-type: size`).
9. **`team-layout.css` (`13L`)**:
   - `:2,3,11,12`: replace `html[data-presentation]` with `:is(.aexus-bot-root, :root:not([data-aexus-embedded="true"]))[data-presentation]`.
10. **`surfaces.css` (`527L`)**:
    - `:376,377,382,383,388`: replace `html[data-split-resizing...]` with `:is(.aexus-bot-root, :root:not([data-aexus-embedded="true"]))[data-split-resizing...]`.
    - Add `.company-header[data-embedded-toolbar="true"]` no-drag/padding normalization alongside `:74`.
11. **`session.css` (`378L`)**:
    - `:278`: `position: fixed` -> `position: var(--aexus-overlay-pos, fixed)`.
    - `:301,302`: `:root:is(...)` -> `:is(.aexus-bot-root, :root:not([data-aexus-embedded="true"])):is(...)`.
12. **`chat.css` (`526L`)**:
    - `:214`: `html[data-window-hidden="true"]` -> `:is(.aexus-bot-root, :root:not([data-aexus-embedded="true"]))[data-window-hidden="true"]`.
13. **`shared.css` (`39L`)**: wrap in `@layer surfaces { ... }`.
14. **`collaboration.css` (`18L`)**:
    - `:1,2`: `:root` / `:root:is(...)` -> `:is(.aexus-bot-root, :root:not([data-aexus-embedded="true"]))` / `:is(.aexus-bot-root, :root:not([data-aexus-embedded="true"])):is(...)`.
    - `:14`: `.question-inbox-overlay` `position: fixed` -> `position: var(--aexus-overlay-pos, fixed)`.
15. **`scrollbars.css` (`76L`)**:
    - `:21,26,31,52,68`: scope `:root:is(...)` to `:is(.aexus-bot-root, :root:not([data-aexus-embedded="true"])):is(...)` AND scope bare `::-webkit-scrollbar` pseudo-elements under `:is(.aexus-bot-root, :root:not([data-aexus-embedded="true"]))` so embedded mode does not restyle the host app's scrollbars!
16. **`fragments.css` (`16L`)**:
    - `:4,9,14`: `.group-sticker-overlay`, `.group-thread-overlay`, `.workspace-copy-overlay` `position: fixed` -> `position: var(--aexus-overlay-pos, fixed)`; `100dvh` -> `var(--aexus-vh, 100dvh)`.
17. **`ambient-motion.css` (`2594L`)**:
    - `:4,891`: `position: fixed` -> `position: var(--aexus-overlay-pos, fixed)`.
    - `:23,33,39,45,255,259,260,264,681,694,695,700,704,716,717,722,742,746,760,764,768,771,776,779,2068-2070,2154,2157,2193,2194` (31 `html[...]` occurrences): migrate `html[...]` to `:is(.aexus-bot-root, :root:not([data-aexus-embedded="true"]))[...]`.
    - `:910,1339`: eliminate raw `100vh` (`calc(100vh - 108px)` and `calc(100vh - 100px)`) using `var(--aexus-vh, 100dvh)`; also migrate `:897` (`12vh` -> `calc(var(--aexus-vh, 100dvh) * 0.12)`), `:1647,1648` (`100dvh` -> `var(--aexus-vh, 100dvh)`), and `:10,35,41,47,539,909,1646,2172,2180,2195` (`100vw` -> `var(--aexus-vw, 100vw)`).
18. **`desktop-quit.css` (`9L`)**:
    - Wrap in `@layer surfaces`, keep `.desktop-quit-notice` (`:1`) `position: fixed` (standalone quit notice), replace `:3` raw `vh` if any or verify units, and scope `:8` `body:has(...)` safely.
19. **`message-bubble-contour.css` (`30L`)**: wrap in `@layer views { ... }`.

---

## 3. Verification

Create `test/seat-r7-07-css-scoping-core-test.mjs` (`--web` headless Chromium):
1. **Static CSS Audit across all 19 Batch 1 files**:
   - Every Batch 1 file declares `@layer` (`reset` / `tokens` / `surfaces` / `views`).
   - Zero bare `:root` / `html[` / `body[` selectors outside `standalone-reset.css` and `desktop-quit.css` (only `:is(.aexus-bot-root, :root:not([data-aexus-embedded="true"]))`, zero `:has()`).
   - Zero raw `100vh` across all 19 files; zero raw `100dvh` / `100vw` in overlay sizing rules where `--aexus-vh` / `--aexus-vw` is required.
2. **Headless Chromium Layout & Token Isolation**:
   - Mount an embedded `.aexus-bot-root[data-host-mode="embedded"]` inside a `640x480` flex pane alongside a sibling `#host-build-pane` on a page whose `<html>` marks `data-aexus-embedded="true"` and has host variables (`--bg: #00ff00` sentinel or host styles).
   - Assert `.aexus-bot-root[data-host-mode="embedded"]` computes `height === 480` (NO `container-type: size` height collapse!), `getComputedStyle(document.documentElement).getPropertyValue('--surface-canvas') === ''` (zero `:root` leakage), `.company-header[data-embedded-toolbar="true"]` has `paddingLeft === '12px'` (not `86px`), and `.aexus-bot-portal-host` has `position === 'absolute'` bounded within the `640x480` pane.
   - Verify standalone component test harnesses (without `data-aexus-embedded="true"` and without `data-client-mode`) AND `html[data-client-mode="web"]` keep full `:root:not([data-aexus-embedded="true"])` tokens (`WebGate` & `desktopQuit`).

Run:
```sh
npm run build
npm run build:web
node test/seat-r7-07-css-scoping-core-test.mjs --web
```
