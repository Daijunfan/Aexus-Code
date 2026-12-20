# Post-Round-7 Empirical Verification Report (`docs/upgrade-round8/`)

> **Workspace**: `/Users/djf/develop/CS/Aexus-Bot` (`v0.58.1` on `main`, `HEAD` `9d0e5fe` + working-tree Round 1–7 changes)
> **Verification Mode**: Strictly read-only empirical execution + direct source inspection (`0` repository source/test/config files modified, created, or deleted during verification)
> **Environment**: Node.js `v24.16.0`, macOS (`arm64`), isolated temporary `AEXUS_BOT_HOME` per run (cleaned up immediately after each run), deterministic fixtures, hidden Electron desktop windows (`AEXUS_BOT_HIDDEN=1`), headless Chromium (`--web`), `AEXUS_BOT_HEADLESS=1` never used, zero billed model calls, zero modifications to `/Applications/Aexus Bot.app` or real user state.

---

## 1. Empirical Post-Round-7 Verification Summary

| Category | Total Commands | Passed (`exit=0`) | Failed (`exit!=0`) | Skipped / Notes |
|---|---:|---:|---:|---|
| 1. Static, Build, Docs, Contract & Technical Release | 12 | 12 | 0 | `Tunnel` unittest: `42` ok, `4` skipped (`TUNNEL_LIVE=1`) |
| 2. Round 7 Suites (`test/seat-r7-01` .. `test/seat-r7-09`) | 9 | 9 | 0 | All 9 Round 7 embed & host-isolation suites passed |
| 3. Seat-10 Realigned Suites (`12` `test/seat-*.mjs` files) | 17 | 17 | 0 | Up from `0/17` in Round 6 baseline; all desktop & `--web` invocations passed |
| 4. Round 5–6 Carried Parity Suites (`r6-01..11`, `r5-01..12`, `seat-26 --web`) | 26 | 24 | 2 | **Regression (`R8-REG-01`)**: `seat-r5-12` (desktop & `--web`) failed at `:450` due to unlayered `assets/plugins.css` |
| 5. Standalone `bin/agents` & `serve --web` Live Smoke | 2 | 2 | 0 | `--help` + `serve --web` (`223ms` ready, `401 -> 200` auth, `SIGTERM` `18ms`, `stderr: ""`) |
| 6. Broader Legacy `package.json` Scripts (Informational Sweep) | 9 | 0 | 9 | Pre-`bb60490` CLI/selector drift (`group list`, `.infinite-canvas`, `.company-navigation`, `.agent-board`, `BOT_CHROME_REQUIRED` without `AEXUS_BOT_TEST_BOTS_URL`) |
| **Core + Round 5–7 Verification Total (Categories 1–5)** | **66** | **64** | **2** | **`2` confirmed Round 7 regressions (`seat-r5-12` & `seat-r5-12 --web`)** |

---

## 2. Detailed Results by Category

### 2.1 Category 1 — Static, Build, Docs, Contract & Technical Release (`12/12 PASS`)

| # | Command | Exit | Time | Observed Output & Counts | Warnings / Skips |
|---:|---|---:|---:|---|---|
| 1 | `npm run typecheck` | 0 | 8.80s | `tsc --noEmit -p tsconfig.json` clean (`0` errors) | None |
| 2 | `npm run build` | 0 | 4.92s | Electron main + preload + renderer built (`2.54s` Vite renderer) | Vite chunk >500 kB (`index-DPiAq29c.js` `1,196.26 kB`) |
| 3 | `npm run build:web` | 0 | 3.08s | Web renderer bundle built | Vite chunk >500 kB |
| 4 | `npm run build:server` | 0 | 0.18s | `out/main/daemon.js` (`4.8mb`) + 4 worker bundles (`57ms`) | esbuild size marker |
| 5 | `npm run docs:managers -- --check` | 0 | 0.22s | Verified Manager documentation and `582` CLI entries | Node `MODULE_TYPELESS_PACKAGE_JSON` warning |
| 6 | `node test/architecture-boundaries-test.mjs` | 0 | 0.58s | `857` files, `4609` edges, `cycles: []` | None |
| 7 | `node test/cli-contract-test.mjs` | 0 | 19.94s | `PASS 849 CLI payloads; 499 schema-owned routes, remote input and failure parity` | Node `MODULE_TYPELESS_PACKAGE_JSON` warning |
| 8 | `npm run test:coverage` | 0 | 0.57s | `PASS=362 FAIL=0` | None |
| 9 | `npm run test:slimming` | 0 | 21.92s | 9 chained checks passed (search 6000 private msgs median `1.40ms`, p95 `2.04ms`, `0` main-thread file I/O) | None |
| 10 | `node test/language-coverage-test.mjs` | 0 | 0.39s | `PASS interface copy: 4950 translations, 2147 literal call sites, preserved interpolation values and 27 explicit translated select values` | Node `MODULE_TYPELESS_PACKAGE_JSON` warning |
| 11 | `python3 -m unittest discover -s Modules/Tunnel/tests -v` | 0 | 5.36s | `Ran 46 tests in 5.364s — OK (skipped=4)` (`42` passed) | **4 skipped** (`TUNNEL_LIVE=1` Ubuntu SSH `RemoteTests.*`) |
| 12 | `npm run release:check -- --technical` | 0 | 0.33s | `filesChecked: 1654`, `failures: []`, `warnings: []` | `7` pending `redistributionReviews` (technical-only mode) |

### 2.2 Category 2 — Round 7 Suites (`9/9 PASS`)

| Suite | Command | Exit | Time | Observed Outcome |
|---|---|---:|---:|---|
| `r7-01` | `AEXUS_BOT_HIDDEN=1 node test/seat-r7-01-embedded-main-host-test.mjs` | 0 | 1.27s | **4/4 PASS** (hidden Electron subprocess: prefixed IPC, `isTrustedSender`, `dispose()` + re-register, re-entrant `agents-media://`, `createEmbeddedBotHost` lifecycle) |
| `r7-02` | `node test/seat-r7-02-preload-transport-lifecycle-test.mjs` | 0 | 0.14s | **4/4 groups PASS** (preload bridge prefixing, StrictMode-safe `configureApiTransport`, `readSnapshot`/`sessionStore`/`scrollbars`/`surfaceMotion`/`hubRouter` teardown, `clientId.ts` delegation) |
| `r7-03` | `node test/seat-r7-03-root-scoping-lifecycle-test.mjs --web` | 0 | 7.30s | **6/6 PASS** (`AexusBotHandle`, ref-counted `data-aexus-embedded`, `ErrorBoundary` containment, StrictMode teardown) |
| `r7-04` | `node test/seat-r7-04-embedded-chrome-editor-callback-test.mjs --web` | 0 | 3.87s | **4/4 PASS** (embedded toolbar, scoped shortcuts, `onOpenFileInEditor`, `FileWorkspace` ref isolation) |
| `r7-05` | `node test/seat-r7-05-scoped-portals-chat-test.mjs --web` | 0 | 6.84s | **5/5 PASS** (14+ menus/drawers/dialogs/popovers portaled inside `.aexus-bot-portal-host`, drag ghost containment) |
| `r7-06` | `node test/seat-r7-06-scoped-portals-observers-test.mjs --web` | 0 | 9.56s | **5/5 PASS** (`.aexus-bot-root` observer scoping, `host.visible` toggle detaching `BotEmbeddedView`, `AmbientFeedbackIsland` bounds) |
| `r7-07` | `node test/seat-r7-07-css-scoping-core-test.mjs --web` | 0 | 1.04s | **3/3 PASS** (19 core CSS files `@layer`, 640x480 embedded non-collapse, zero `:root` leakage, `--web-vh` cascade) |
| `r7-08` | `node test/seat-r7-08-css-scoping-views-test.mjs --web` | 0 | 1.03s | **3/3 PASS** (66 view CSS files `@layer`, 620x440 embedded containment, standalone `--web` portal-host zoom parity) |
| `r7-09` | `node test/seat-r7-09-embed-sibling-view-e2e-test.mjs --web` | 0 | 6.28s | **10/10 PASS** (side-by-side sibling-view E2E: barrels, non-collapsed container, toolbar, theme/shortcut isolation, portals, visibility, callbacks, StrictMode teardown) |

### 2.3 Category 3 — Seat-10 Realigned Suites (`17/17 PASS`)

| Suite | Desktop (`AEXUS_BOT_HIDDEN=1`) | `--web` | Observed Outcome |
|---|---:|---:|---|
| `seat-r6-12-web-clientid-auth-parity-test.mjs` | `exit=0` (3.76s) | `exit=0` (3.73s) | **6/6 PASS** (WebGate keyboard a11y + `clientId.ts` / storage fallback / WS `4000` rotation) |
| `seat-r6-13-external-links-web-parity-test.mjs` | `exit=0` (3.46s) | `exit=0` (3.58s) | **10/10 PASS** (`0` `external.open` RPCs, `window.agents.openExternal` parity) |
| `seat-r6-14-a11y-quicklook-dvh-test.mjs` | `exit=0` (2.62s) | `exit=0` (2.47s) | **3/3 PASS** (interactive nesting, `--web-vh`/`--aexus-vh` sizing, `401` re-auth drop) |
| `seat-r3-17-palette-i18n-test.mjs` | `exit=0` (2.72s) | — | **4/4 PASS** (live theme preview + restore + palette exports) |
| `seat-r4-07-external-links-parity-test.mjs` | `exit=0` (3.03s) | — | **6/6 PASS** (command palette `clip:open` external link parity) |
| `seat-r4-08-a11y-theme-boundary-test.mjs` | `exit=0` (2.63s) | — | **4/4 PASS** (`BotMessageRow` keyboard focus + `HomeWorkspaceRail` theme parity) |
| `seat-r4-10-ui-parity-smoke-test.mjs` | `exit=0` (1.58s) | `exit=0` (2.60s) | **4/4 PASS** (monochrome shellTheme switching + hidden-window invariants) |
| `seat-r5-13-frontend-lifecycle-a11y-perf-test.mjs` | `exit=0` (2.72s) | `exit=0` (2.71s) | **7/7 PASS** (`ChannelPostFeed` & `BotChannelBoardGrid` virtualization) |
| `seat-24-appstore-and-transport-test.mjs` | — | `exit=0` (5.10s) | **6/6 PASS** (`HomeWorkspaceRail` shortcuts + WS reconnect sequence cursor) |
| `seat-27-chats-board-ui-test.mjs` | — | `exit=0` (4.31s) | **PASS** (54-post `BotChannelBoardGrid` virtualizer + live theme slice) |
| `seat-28-webai-markdown-ui-test.mjs` | — | `exit=0` (6.19s) | **PASS** (1,000-item `MessageViewport` 32.4ms + `RichMessageText` links) |
| `seat-29-bots-channels-home-ui-test.mjs` | — | `exit=0` (5.48s) | **PASS** (`ChannelNewsCard` -> `BotChannel` -> `Settings` `appStore` selector updates) |

### 2.4 Category 4 — Round 5–6 Carried Parity Suites (`24/26 PASS`, `2 FAIL` Regression)

- **Passed (`24/26`)**:
  - `seat-r6-01` (`1.23s`), `r6-02` (`1.51s`), `r6-03` (`0.94s`), `r6-04` (`0.23s`), `r6-05` (`1.52s`), `r6-06` (`9.42s`), `r6-07` (`2.63s`), `r6-08` (`1.72s`), `r6-09` (`1.66s`), `r6-10` (`0.78s`), `r6-11` (`3.57s`), `r6-11 --web` (`3.50s`).
  - `seat-r5-01` (`1.12s`), `r5-02` (`0.97s`), `r5-03` (`1.18s`), `r5-04` (`16.27s`), `r5-05` (`2.51s`), `r5-06` (`2.19s`), `r5-07` (`2.14s`), `r5-08` (`3.62s`), `r5-09` (`0.23s`), `r5-10` (`3.36s`), `r5-11` (`1.65s`).
  - `seat-26 --web` (`3.88s`).
- **FAILED Regression (`2/26`) — `R8-REG-01`**:
  - `AEXUS_BOT_HIDDEN=1 node test/seat-r5-12-web-transport-pdf-parity-test.mjs`: **exit=1** (`46.57s`)
  - `node test/seat-r5-12-web-transport-pdf-parity-test.mjs --web`: **exit=1** (`46.87s`)
  - **Failure**: `locator.hover: Timeout 30000ms exceeded` on `#emp-wb .file-row` at `test/seat-r5-12-web-transport-pdf-parity-test.mjs:450` — `<svg class="lucide lucide-folder-open">...</svg> from <div class="file-toolbar">...</div> subtree intercepts pointer events`.
  - **Empirically Confirmed Root Cause**: Round 7 wrapped `src/renderer/src/styles/workbench.css` in `@layer surfaces`, while `src/renderer/src/assets/plugins.css` (imported by `src/renderer/src/components/ConversationWorkspace.tsx:12`) remained **unlayered**. In CSS Cascade Layers, unlayered rules override all `@layer` rules regardless of specificity, causing `plugins.css`'s unlayered `.file-toolbar { display: flex; padding: 12px 18px }` and `.file-list { padding: 8px }` to override `@layer surfaces` `.employee-files .file-toolbar { display: grid; height: 66px }` and `.employee-files .file-list { padding: 72px 6px 8px }`. Chromium `getComputedStyle` confirmed `#emp-wb .file-list` had `padding: 8px` and `#emp-wb .file-toolbar` had `display: flex`, placing `.file-row` at `top: 8px` directly underneath `.file-toolbar` (`height: 66px`).

### 2.5 Category 5 — Live `bin/agents` & `serve --web` Smoke Check (`2/2 PASS`)

- `node bin/agents --help`: **exit=0** (`0.05s`).
- `node bin/agents serve --web --host 127.0.0.1 --port <ephemeral>` in isolated `AEXUS_BOT_HOME`:
  - Ready in `223ms`, `stderr: ""`.
  - `GET /api/health` -> `200` (`{"ok":true,"data":{"service":"aexus-bot","apiVersion":1}}`).
  - `GET /api/bootstrap` (unauthenticated) -> `401`.
  - `POST /api/login` -> `200`; authenticated `GET /api/bootstrap` -> `ok: true`.
  - `node bin/agents status --json` -> `running: true`.
  - `SIGTERM` exited cleanly with `exitCode: 0` in `18ms`, zero leaked processes or temp dirs.

### 2.6 Category 6 — Broader Legacy `package.json` Scripts (Informational Observations)

- `test:web`, `test:plugins`, `test:plugin-sandbox`, `test:modes`, `test:modes-ui`, `test:navigation-ui`, `test:group-collaboration` (`group-rebuild-ui-test.mjs:38` `.company-navigation`), and `test:channel-feeds` (`platform-channel-ui-test.mjs:16` `.agent-board`) contain pre-Round-7/pre-`bb60490` CLI (`group list`, `reader call`) or retired selector assertions; `test:bot-management` requires `AEXUS_BOT_TEST_BOTS_URL=http://127.0.0.1:1` (as passed by `scripts/run-tests.mjs:25`).

---

## 3. Skipped & Untested Platforms / Gates

- **Skipped (`4` subtests)**: `Modules/Tunnel/tests` `RemoteTests.*` skipped (`TUNNEL_LIVE=1` Ubuntu SSH not configured).
- **Untested Platforms**: Windows (`win32`) and Linux desktop builds/runtime behaviors were not executed on this macOS `arm64` host.
- **Redistribution Reviews**: `7` pending `redistributionReviews` in full `release:check` remain unchanged (`release:check -- --technical` passed `0` failures).

---

## 4. Stop-or-Continue Verdict: **CONTINUE (Round 8 — 5 Disjoint Seats)**

1. **Confirmed Round 7 Regression (`R8-REG-01`)**: `seat-r5-12` (desktop & `--web`) fails because `src/renderer/src/assets/plugins.css` is unlayered (`library-shelf-stage.css` is also unlayered), breaking `EmployeeWorkbench` file-list padding/toolbar layout in both tests and production whenever `ConversationWorkspace` is loaded.
2. **Confirmed Main-Process Lifecycle & Automation Bugs (`R8-MAIN-01..03`)**: `offscreenRenderPool.dispose()` permanently bricks the pool across `stop()` -> `start()`, `cleanupResources()` omits `setVisualHtmlRenderer(null)`, `attachPluginDesktop.dispose()` omits `setPluginWindowDriver(undefined)` and open-record cleanup, and `ipc.ts:367` has `el.scrollWidth<=el.scrollWidth`.
3. **Confirmed Remaining Sibling-View Isolation Gaps (`R8-CSS-01`, `R8-EMBED-01..04`)**: Unportaled `LibraryCategoryModal`, 12 files with unscoped `document.querySelector` / `document.querySelectorAll('[aria-modal="true"]')` or missing `[data-host-visible="false"]`, 6 global `window` `keydown` hijackers (`Cmd+\`, `J/K/Enter/Esc`, `Cmd+F`), `web.css` `?embed=1` overlay sizing, inline raw `vw`/`dvh` styles, static `portalContainer` ghost offsets, and `AexusBotRoot` `retainedModuleEventHandlers` cross-instance leak.
4. **Confirmed Security / Migration / Authz Bugs (`R8-MIG-01/02`, `R8-SEC-01`)**: `Modules/Tunnel/migration_stream.py:249-258` Windows drive-relative tar escape (`C:evil.txt`), `src/main/storage-migration-local.ts:200-237` `fs.existsSync` dangling symlink overwrite, and `src/main/scheduler/service.ts:620,640,642` returning unsanitized `pendingEvents`.

All verified findings partition cleanly into **5 strictly disjoint seats (`Seat 01`..`Seat 05`)** with `0` file overlaps.
