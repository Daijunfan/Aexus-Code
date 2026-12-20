# Seat 08 — CSS Layer & Root Scoping Batch 2 (Views, Messenger, Library, Channels, Bots, Settings & `web.css`)

- **Findings**: `R7-CSS-02`, `R6-UI-05`
- **Exact Writable Files**:
  - `src/renderer/src/styles/audio-playback.css`
  - `src/renderer/src/styles/avatar-surfaces.css`
  - `src/renderer/src/styles/board-engine.css`
  - `src/renderer/src/styles/bot-directory.css`
  - `src/renderer/src/styles/bot-native-manager.css`
  - `src/renderer/src/styles/bot-workers.css`
  - `src/renderer/src/styles/bots-command-craft.css`
  - `src/renderer/src/styles/channel-access.css`
  - `src/renderer/src/styles/channel-avatar.css`
  - `src/renderer/src/styles/channel-discussion.css`
  - `src/renderer/src/styles/channel-engines.css`
  - `src/renderer/src/styles/channel-posts.css`
  - `src/renderer/src/styles/channel-profile.css`
  - `src/renderer/src/styles/channels.css`
  - `src/renderer/src/styles/chats-skills.css`
  - `src/renderer/src/styles/composer-actions.css`
  - `src/renderer/src/styles/conversation-controls.css`
  - `src/renderer/src/styles/conversation-notice.css`
  - `src/renderer/src/styles/conversation-workspaces.css`
  - `src/renderer/src/styles/creation-forms.css`
  - `src/renderer/src/styles/emoji-picker.css`
  - `src/renderer/src/styles/employee-profile.css`
  - `src/renderer/src/styles/employee-workbench.css`
  - `src/renderer/src/styles/group-avatar.css`
  - `src/renderer/src/styles/group-cards.css`
  - `src/renderer/src/styles/group-chat.css`
  - `src/renderer/src/styles/group-hub.css`
  - `src/renderer/src/styles/group-message-layout.css`
  - `src/renderer/src/styles/group-settings.css`
  - `src/renderer/src/styles/group-stickers.css`
  - `src/renderer/src/styles/group-surfaces.css`
  - `src/renderer/src/styles/group-thread.css`
  - `src/renderer/src/styles/hub-bridge.css`
  - `src/renderer/src/styles/library-modals.css`
  - `src/renderer/src/styles/library-native.css`
  - `src/renderer/src/styles/math-formula.css`
  - `src/renderer/src/styles/message-categories.css`
  - `src/renderer/src/styles/message-collaboration.css`
  - `src/renderer/src/styles/message-identity.css`
  - `src/renderer/src/styles/message-management.css`
  - `src/renderer/src/styles/message-media-layout.css`
  - `src/renderer/src/styles/message-navigation.css`
  - `src/renderer/src/styles/message-polish.css`
  - `src/renderer/src/styles/message-send.css`
  - `src/renderer/src/styles/message-sorting.css`
  - `src/renderer/src/styles/message-surface.css`
  - `src/renderer/src/styles/message-viewport.css`
  - `src/renderer/src/styles/message-workspace.css`
  - `src/renderer/src/styles/messages.css`
  - `src/renderer/src/styles/messenger.css`
  - `src/renderer/src/styles/native-composer.css`
  - `src/renderer/src/styles/native-input-context.css`
  - `src/renderer/src/styles/product-density.css`
  - `src/renderer/src/styles/rich-message-text.css`
  - `src/renderer/src/styles/runtime-settings.css`
  - `src/renderer/src/styles/settings-library-craft.css`
  - `src/renderer/src/styles/settings-schedules.css`
  - `src/renderer/src/styles/settings-studio.css`
  - `src/renderer/src/styles/shared-files.css`
  - `src/renderer/src/styles/storage-migration.css`
  - `src/renderer/src/styles/view-preferences.css`
  - `src/renderer/src/styles/visual-cards.css`
  - `src/renderer/src/styles/voice-recorder.css`
  - `src/renderer/src/styles/workspace-chrome.css`
  - `src/renderer/src/styles/workspace-design.css`
  - `src/renderer/src/web/web.css`
  - `test/seat-r7-08-css-scoping-views-test.mjs` *(new)*
- **Read-Only**: `src/renderer/src/i18n/zh-CN.ts`, `src/renderer/src/styles/plugin-access.css`, `src/renderer/src/pluginHost.tsx`, `src/renderer/src/runtime/embedStyles.ts`, and all 19 CSS files owned by Seat 07.

---

## 1. Root Cause & Required Changes Across All 66 Batch 2 Files

An empirical audit of all 66 Batch 2 CSS files (`65` `styles/*.css` + `web/web.css`) shows **66 / 66 currently lack `@layer`**, **31 files** target bare `:root`, `html`, or `body` selectors (leaking or breaking inside embedded `.aexus-bot-root`), **6 files** still contain raw `100vh` (`R6-UI-05` residual), **35+ files** hardcode `vh` / `100dvh` / `vw` / `100vw`, and **19 files** hardcode `position: fixed` for overlays/dialogs/drawers.

### 1.1 `@layer` Wrapping (All 66 Files)
Wrap every file's rules in the matching cascade layer declared by `tokens.css:1` (`@layer reset, tokens, surfaces, views;`):
- `@layer surfaces { ... }`: `product-density.css`, `view-preferences.css`, `workspace-chrome.css`, `workspace-design.css`.
- `@layer views { ... }`: `web/web.css` (NOT `@layer surfaces`, so `settings-studio.css` loaded later keeps winning on `.engine-health` while `html[data-client-mode=web] ...` still beats base `@layer views` rules) AND all remaining 61 view/dialog/component CSS files in Batch 2 (including the 14 cleanly structured component stylesheets: `bot-directory.css`, `channel-avatar.css`, `channel-engines.css`, `composer-actions.css`, `group-message-layout.css`, `group-stickers.css`, `group-surfaces.css`, `math-formula.css`, `message-collaboration.css`, `message-identity.css`, `message-media-layout.css`, `message-viewport.css`, `native-input-context.css`, `rich-message-text.css`).

### 1.2 Root/Body Selector Scoping (`:root`, `html`, `body` -> `:is(.aexus-bot-root, :root:not([data-aexus-embedded="true"]))`)
Replace every bare `:root`, `:root[...]`, `html[...]` and `body[...]` selector with `:is(.aexus-bot-root, :root:not([data-aexus-embedded="true"]))[...]` (zero `:has()`, so standalone test harnesses lacking `data-client-mode` keep working while embedded hosts setting `data-aexus-embedded="true"` block all `:root` token/theme leakage):
- **`avatar-surfaces.css`** (`root=18, html=3`): `:67,82-98` `:root ...` -> `.aexus-bot-root ...` (or `:is(.aexus-bot-root, :root:not([data-aexus-embedded="true"])) ...`); `:100-102` `html[data-window-hidden=true]` -> `:is(.aexus-bot-root, :root:not([data-aexus-embedded="true"]))[data-window-hidden=true]`.
- **`bot-native-manager.css`** (`root=2`): `:11` `:root` -> `:is(.aexus-bot-root, :root:not([data-aexus-embedded="true"]))`.
- **`bots-command-craft.css`** (`root=9, html=2`): `:34,85,86,294,815-817,861,1045` `:root...` & `:678,1116` `html...`.
- **`channel-posts.css`** (`root=14`): `:24,25,35,36,63,209-212,244-246,...`.
- **`channels.css`** (`root=16`): `:27,30,51,52,56,79,90,91,95,102,113,120...`.
- **`chats-skills.css`** (`root=12`): `:1157-1200` `:root[data-theme='midnight']`.
- **`conversation-controls.css`** (`root=3`): `:17,20,21`.
- **`conversation-notice.css`** (`root=1`): `:4`.
- **`creation-forms.css`** (`root=5`): `:3,117-119,153`.
- **`emoji-picker.css`** (`root=1`): `:3`.
- **`employee-workbench.css`** (`root=2, html=1`): `:121,129,330`.
- **`group-avatar.css`** (`root=1`): `:53`.
- **`group-chat.css`** (`root=7`): `:18,43-47,69`.
- **`group-settings.css`** (`root=3`): `:19-21`.
- **`group-thread.css`** (`root=1`): `:2`.
- **`hub-bridge.css`** (`html=1`): `:163`.
- **`library-modals.css`** (`root=5, html=6`): `:133,180,885,913,1129` (`:root`) and `:733,1033,...` (`html`).
- **`library-native.css`** (`root=37, html=1`): 37 `:root` rules (`:1540+`) and `html` (`:1110`).
- **`message-navigation.css`** (`root=4`): `:37-40`.
- **`message-polish.css`** (`root=7, html=7, body=1`): `:475,480` (bare `:root` token blocks -> `:is(.aexus-bot-root, :root:not([data-aexus-embedded="true"]))`), `:1937,1943,2316,2336,2576` (`:root`), `:1252,2333,2571` (`html`), `:758` (`body`), and `:1496,1500,1503,1506` (`html:not([data-window-hidden="true"])` -> `:is(.aexus-bot-root, :root:not([data-aexus-embedded="true"])):not([data-window-hidden="true"])` / `.aexus-bot-root:not([data-window-hidden="true"])`).
- **`message-sorting.css`** (`html=6, body=2`): `:25` (`body`) and `:36-41` (`html`).
- **`message-surface.css`** (`root=4, html=2`): `:169,197,219,247` (`:root`) and `:79` (`html`).
- **`message-workspace.css`** (`root=33`): `:3,5,6,16-24+`.
- **`messages.css`** (`root=2, html=1`): `:82,102` (`:root`) and `:247` (`html`).
- **`messenger.css`** (`root=2`): `:2` (bare `:root` token vars -> `:is(.aexus-bot-root, :root:not([data-aexus-embedded="true"]))`), `:104`.
- **`native-composer.css`** (`root=11`): `:21,80,84,108,114,154,159,265,271,275,289`.
- **`runtime-settings.css`** (`root=6`): `:3,33,134,200,555,660`.
- **`settings-library-craft.css`** (`root=8`): `:555,928,987,1292,1301,1433,1455,1477`.
- **`settings-schedules.css`** (`root=9`): `:69,229,235,294,749,971,987,992,1194`.
- **`settings-studio.css`** (`root=10, html=3`): `:37,70,336,559,1230,1361,1444,1454,1606,1611` (`:root`), `:23,24,1851` (`html`).
- **`shared-files.css`** (`root=2`): `:22,24`.
- **`storage-migration.css`** (`root=7`): `:59,121,650,655,660,1092,1292`.
- **`visual-cards.css`** (`root=2`): `:356,489`.
- **`voice-recorder.css`** (`root=2`): `:7,9`.
- **`web/web.css`** (`html=12, body=1`): `web/web.css` is standalone `--web` only (excluded from `embedStyles.ts`): wrap in `@layer views`, preserve `html[data-client-mode=web]` parity, at `:62` fix BOTH `left:8vw` -> `calc(var(--aexus-vw, var(--web-vw, 100vw)) * 0.08)` AND `top:9vh` -> `calc(var(--aexus-vh, var(--web-vh, 100dvh)) * 0.09)`, and at `:81` update `html[data-client-mode=web] body>:is(...)` to `html[data-client-mode=web] :is(body, .aexus-bot-portal-host)>:is(...)` so portals moved into `.aexus-bot-portal-host` keep `--web` zoom sizing.

### 1.3 Eliminate Raw `100vh` / `vh` / `100dvh` / `100vw` / `vw` & Migrate `position: fixed`
Replace **all** raw `100vh`, `vh`, `100dvh`, `100vw`, `vw` across the 65 `styles/*.css` files with `--aexus-vh` / `--aexus-vw` (so embedded panes size relative to `100cqh`/`100cqw`, while standalone uses `var(--web-vh, 100dvh)` / `var(--web-vw, 100vw)`):
- **Remaining raw `100vh` (`R6-UI-05` residual — MUST be `0`!)**:
  - `channel-profile.css:1` (`vh100=1`, `vw100=1`)
  - `employee-profile.css:198` (`vh100=2`, `vw=2`)
  - `message-surface.css:225` (`vh100=1`, `vh=2`, `dvh=1`, `vw100=2`)
  - `messenger.css:3,18,152` (`vh100=3`)
  - `settings-library-craft.css:662` (`vh100=1`, `vw100=1`)
  - `voice-recorder.css:53` (`vh100=1`, `dvh=1`)
- **All `vh` / `100dvh` / `100vw` / `vw` rules**:
  - Replace `100dvh` -> `var(--aexus-vh, 100dvh)` and `<N>vh` -> `calc(var(--aexus-vh, 100dvh) * <N/100>)` in: `audio-playback.css`, `board-engine.css`, `bot-native-manager.css`, `bot-workers.css`, `channel-access.css`, `channel-posts.css`, `chats-skills.css`, `creation-forms.css`, `emoji-picker.css`, `group-chat.css`, `group-thread.css`, `hub-bridge.css`, `library-modals.css`, `message-management.css`, `message-surface.css`, `message-workspace.css`, `messages.css`, `native-composer.css`, `runtime-settings.css`, `settings-studio.css`, `shared-files.css`, `voice-recorder.css`.
  - Replace `100vw` -> `var(--aexus-vw, 100vw)` and `<N>vw` -> `calc(var(--aexus-vw, 100vw) * <N/100>)` in: `audio-playback.css`, `board-engine.css`, `bot-native-manager.css`, `bot-workers.css`, `bots-command-craft.css`, `channel-posts.css`, `channel-profile.css`, `chats-skills.css`, `conversation-notice.css`, `conversation-workspaces.css`, `creation-forms.css`, `emoji-picker.css`, `employee-profile.css`, `group-chat.css`, `hub-bridge.css`, `library-modals.css`, `message-categories.css`, `message-management.css`, `message-navigation.css`, `message-polish.css`, `message-send.css`, `message-surface.css`, `message-workspace.css`, `messages.css`, `native-composer.css`, `runtime-settings.css`, `settings-library-craft.css`, `settings-studio.css`, `view-preferences.css`, `workspace-chrome.css`, `workspace-design.css`.
- **All 19 `position: fixed` overlay/popover rules -> `position: var(--aexus-overlay-pos, fixed)`**:
  - `bot-native-manager.css:11`, `bots-command-craft.css:1029`, `chats-skills.css:226`, `conversation-controls.css:2`, `conversation-notice.css:3`, `conversation-workspaces.css:5`, `group-cards.css:9`, `group-chat.css:66`, `hub-bridge.css:111`, `library-modals.css:130`, `message-polish.css:2320`, `message-surface.css:70,196`, `message-workspace.css:1`, `messages.css:156`, `messenger.css:3`, `settings-library-craft.css:650`, `settings-studio.css:10`, `shared-files.css:21`, `voice-recorder.css:5`.
- **Clean/no-hit files (`bot-directory.css`, `channel-avatar.css`, `channel-discussion.css`, `channel-engines.css`, `composer-actions.css`, `group-hub.css`, `group-message-layout.css`, `group-stickers.css`, `group-surfaces.css`, `math-formula.css`, `message-collaboration.css`, `message-identity.css`, `message-media-layout.css`, `message-viewport.css`, `native-input-context.css`, `product-density.css`, `rich-message-text.css`)** and remaining rules (`channels.css`, `group-avatar.css`, `group-settings.css`, `library-native.css`, `settings-schedules.css`, `storage-migration.css`, `visual-cards.css`): wrap in `@layer views` (or `@layer surfaces` for `product-density.css`) and scope any `:root` prefixes.

---

## 2. Verification

Create `test/seat-r7-08-css-scoping-views-test.mjs` (`--web` headless Chromium):
1. **Static Audit Across All 66 Batch 2 Files**:
   - Every single one of the 66 files contains `@layer` (`surfaces` or `views`, with `web/web.css` in `@layer views`).
   - Across the 65 `styles/*.css` files: **0** bare `:root` / `html` / `body` selectors (only `:is(.aexus-bot-root, :root:not([data-aexus-embedded="true"]))` or `.aexus-bot-root`, zero `:has()`), **0** raw `100vh`, **0** raw `vh`/`vw`/`100dvh`/`100vw` outside `--aexus-vh`/`--aexus-vw` fallbacks, and **0** raw `position: fixed` outside `var(--aexus-overlay-pos, fixed)`.
   - `web/web.css` contains `@layer views`, **0** raw `100vh` / `9vh` / `8vw`, and `html[data-client-mode=web] :is(body, .aexus-bot-portal-host)>:is(...)`.
2. **Headless Chromium Container-Containment Check**:
   - Mount representative overlays/dialogs/views (`.library-modal-backdrop`, `.message-workspace`, `.group-editor-overlay`, `.voice-recorder-overlay`, `.messenger-menu`, `.channel-profile`) inside `.aexus-bot-root[data-host-mode="embedded"] > .aexus-bot-portal-host` inside a `620x440` pane placed beside a sibling host pane.
   - Verify every overlay computes `position === 'absolute'`, stays strictly within the `620x440` bounding box (`rect.width <= 620`, `rect.height <= 440`), and inherits light/dark tokens from `.aexus-bot-root` with zero `:root` token leakage.

Run:
```sh
npm run build
npm run build:web
node test/seat-r7-08-css-scoping-views-test.mjs --web
```
