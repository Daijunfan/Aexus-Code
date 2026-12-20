# Round 3 Implementation Verification Report (`docs/upgrade-round3/`)

> **Workspace**: `/Users/djf/develop/CS/Aexus-Bot` (`v0.58.1` on `main`, `HEAD` `9d0e5fe`)
> **Verification Mode**: Strictly read-only empirical execution + direct source inspection + 4-domain parallel specialist audit.
> **Environment**: Node.js `v24.16.0`, macOS (`arm64`), isolated temporary `AEXUS_BOT_HOME` per run, hidden windows (`AEXUS_BOT_HIDDEN=1`), headless Chromium (`--web`), zero billed model calls, zero modifications to `/Applications/Aexus Bot.app` or real user state.

---

## 1. Empirical Post-Round-3 Baseline Results

### 1.1 Build, Typecheck, Architecture, Docs, Slimming, Tunnel & Release Checks

| Command | Result | Observed Output & Diagnostic Notes |
|---|---|---|
| `npm run typecheck` | **PASS (`rc=0`)** | 0 TypeScript errors (`tsc --noEmit -p tsconfig.json` with `noUnusedLocals: true`). Round 3 `R3-BLD-01` (`gemini-research.ts:57`) & `HomeView.tsx` unused imports fixed. |
| `npm run build` | **PASS (`rc=0`)** | `electron-vite build` succeeded (`816` modules transformed). |
| `npm run build:web` | **PASS (`rc=0`)** | `vite build --config vite.web.config.ts` succeeded in `3.01s`. |
| `npm run build:server` | **PASS (`rc=0`)** | Bundled `daemon.js` (`4.7mb`) + `asset-index-worker.js`, `library-search-worker.js`, `plugin-worker.js`, `message-index-worker.js` in `56ms`. |
| `npm run docs:managers -- --check` | **PASS (`rc=0`)** | `Verified Manager documentation and 582 CLI entries`. |
| `node test/architecture-boundaries-test.mjs` | **PASS (`rc=0`)** | `{"after": {"files": 956, "edges": 5134, "cycles": []}}` (zero runtime cycles). |
| `node test/cli-contract-test.mjs` | **PASS (`rc=0`)** | 849 CLI payloads; 499 schema-owned routes pass. |
| `npm run test:coverage` | **PASS (`rc=0`)** | `PASS=431 FAIL=0` (Round 3 `R3-BLD-02` fixed). |
| `npm run test:slimming` | **PASS (`rc=0`)** | All 9 slimming sub-suites including `api-documents-test.mjs` pass (Round 3 `R3-BLD-03` fixed). |
| `node test/message-wallpaper-core-test.mjs` | **PASS (`rc=0`)** | Exit `0` (Round 3 `R3-BLD-04` fixed). |
| `node test/language-coverage-test.mjs` | **PASS (`rc=0`)** | `4,948` translations, `2,323` literal call sites, `0` missing keys (Round 3 `R3-BLD-06` fixed). |
| `python3 -m unittest discover -s Modules/Tunnel/tests -v` | **PASS (`rc=0`)** | `32` passed, `4` skipped (`TUNNEL_LIVE=1`). |
| `npm run release:check -- --technical` | **PASS (`rc=0`)** | `0` technical failures. |

### 1.2 Failing Core / Relay Tests Observed

| Command | Result | Observed Failure & Root Cause |
|---|---|---|
| `node test/chats-core-test.mjs` | **FAIL (`rc=1`)** | Line `127` (`accountEmail` sync discovery) now **PASSES** (`R3-BLD-05` fixed!), exposing line `343`: `error: "未收到网页响应状态。"`. Inline mock WS `tabOp` handler (`test/chats-core-test.mjs:212-316`) implements `responseSnapshot` (`:274`) but omits `waitForResponse` (falling into `default: reply(true, { ok: true })`), so `src/main/chats/relay-prompt-runner.ts:363` sees `observed === undefined` (`R4-TST-01`). |
| `node test/chats-skills-quickboard-core-test.mjs` | **FAIL (`rc=1`)** | Line `119` (`docs/CHATS_API.md` `@Skills` & `board-quick-send`) now **PASSES** (`R3-BLD-07` fixed!), exposing line `210`: `AssertionError: Web conversation unavailable` (`relay-dispatch.ts:164`). Root cause: `test/e2e-chats/fixtures/mock-ext-ws.mjs:207` sends unauthenticated `{ type: 'hello', client: 'brain-chrome-extension', version: '1.0.0' }` without waiting for `challenge` + computing HMAC `authProof`, so `ext-ws-server.ts` immediately closes the socket (`1008`) while `mockExt.connected` prematurely reports `true` (`R4-TST-01`). |

### 1.3 Round 3 Seat Regression Suites (`test/seat-r3-*.mjs`: `15/15 PASS`)

All 15 Round 3 seat regression suites passed with exit code `0`:
- `test/seat-r3-02-gemini-research-test.mjs` (`PASS`)
- `test/seat-r3-03-coverage-and-slimming-test.mjs` (`PASS`)
- `test/seat-r3-04-news-events-split-test.mjs` (`PASS`)
- `test/seat-r3-05-plugin-sandbox-esm-test.mjs` (`PASS`)
- `test/seat-r3-06-isolation-access-test.mjs` (`PASS`)
- `test/seat-r3-07-async-startup-test.mjs` (`PASS`)
- `test/seat-r3-08-store-split-test.mjs` (`PASS`)
- `test/seat-r3-09-codex-split-test.mjs` (`PASS`)
- `test/seat-r3-10-providers-profile-sync-test.mjs` (`PASS`)
- `test/seat-r3-11-chats-store-split-test.mjs` (`PASS`)
- `test/seat-r3-13-library-split-test.mjs` (`PASS`)
- `test/seat-r3-14-group-sortable-split-test.mjs` (`PASS`)
- `test/seat-r3-15-webai-split-test.mjs` (`PASS`)
- `test/seat-r3-16-bots-home-split-test.mjs` (`PASS`)
- `test/seat-r3-17-palette-i18n-test.mjs` (`PASS`)

### 1.4 Round 1 & Round 2 Seat Suites (`42` Desktop + `8` `--web`)

| Suite Scope | Result | Failing / Flaky Suites & Root Causes |
|---|---|---|
| `test/seat-01..30` Desktop (`42` files, `AEXUS_BOT_HIDDEN=1`) | **40/42 PASS, 2 FAIL** | - `test/seat-05-persistence-atomic-test.mjs`: Intermittent/reproducible `Error: write EPIPE` at line `648` (`r.child.stdin.write('release\n')` races with losing `REJECTED` child calling `process.exit(2)` at `:578`). (`R4-TST-02`)<br>- `test/seat-29-bots-channels-home-ui-test.mjs`: Passes `R2-BLT-01`, `CAT6-17`, and `SEAT-14 §4.1` harness + `.company-navigation`, then times out at line `735` waiting for `.channel-conversation[data-channel-id=...]` after `view.open { kind: 'news' }` (and `:748` expects `dataset.theme === 'sage'`). Current `0.58.1` (`useAppNavigation.ts:468-484`) intentionally redirects `news` -> `messages` (`App.tsx:55` sets `useChannelCatalog(false)`) and normalizes `dataset.theme` to `'black'|'white'` (`AppPreferencesSync.tsx:79`). (`R4-TST-03`) |
| `test/seat-24..30` + `seat-13-renderer` (`8` `--web` suites) | **7/8 PASS, 1 FAIL** | `seat-13`, `seat-24`, `seat-25`, `seat-26`, `seat-27`, `seat-28`, `seat-30` (`--web`) ALL **PASS** (`seat-27` desktop & `--web` both recovered!). Only `seat-29 --web` fails at the same stale `:735` assertion (`R4-TST-03`). |
| `test/seat-28` standalone note | **WARN** | `test/seat-28-webai-markdown-ui-test.mjs:817` writes `path.join(out, 'result.json')` without `fs.mkdirSync(out, { recursive: true })` (passes only if an earlier test created `artifacts/`). (`R4-TST-03`) |

---

## 2. Seat-by-Seat Round 3 Verification Matrix (`SEAT-01`..`SEAT-17`)

| R3 Seat | Verdict | Verified Evidence & Residual Findings |
|---|---|---|
| **SEAT-01** (`TeamViews.tsx`) | **PASS (1 minor theme edge)** | `TeamViews.tsx:44-46, 126-212` restored `<nav className="company-navigation">`, sliding `.nav-active-pill` `ResizeObserver`, and `Cmd/Ctrl+1/2/3`; `seat-24` desktop & `--web` pass. Remaining bug: `TeamViews.tsx:115-123` (`prefDark`) can force dark `.company-header` on a light shell if stale dark per-view theme remains (`R4-UI-06`). |
| **SEAT-02** (`gemini-research.ts`, `gemini-driver.ts`) | **PASS** | `buildViewIife` imported and applied across `gemini-research.ts` & `gemini-driver.ts`; `typecheck` & `seat-r3-02` pass. |
| **SEAT-03** (`coverage-test`, `api-documents-test`, `wallpaper`, `CHATS_API.md`) | **PASS** | `coverage` (`431/431`), `slimming`, `wallpaper`, `docs:managers --check`, and `seat-r3-03` pass. |
| **SEAT-04** (`news-events.ts` split) | **PASS** | Barrel `50` LOC + 4 submodules (`80–452` LOC), `0` cycles, `seat-r3-04` passes. |
| **SEAT-05** (`plugin-worker.ts`, `worker-host.ts`) | **PASS (1 ambient-caller gap)** | Fail-closed `Module.registerHooks` ESM sandbox & tightened ASAR fallback landed (`seat-r3-05` passes). Remaining high bug: `worker-host.ts:216-219, 325-381` retains `latestCallerContext` (`R4-SEC-02`). |
| **SEAT-06** (`agent-process-isolation.ts`, `agent-access.ts`, `remote-agent-access.ts`) | **PASS (1 sandbox gap)** | Dynamic `APP_HOME`/`SOCKET_PATH`, real `sandbox-exec` loopback `EPERM` test, `filePath` cache key, and 2 MiB output caps landed (`seat-r3-06` passes). Remaining medium bug: `agent-process-isolation.ts:124-135` omits `centralRootReal` from `deniedReadPaths` (`R4-SEC-04`). |
| **SEAT-07** (`runtime-lock.ts`, `runtime.ts`, `daemon.ts`, `index.ts`) | **PASS** | `startRuntimeAsync` & abort-safe lock release landed cleanly (`seat-r3-07` passes). |
| **SEAT-08** (`store.ts` split) | **PASS** | `store.ts` (`21` LOC) + 5 submodules (`96–495` LOC), `0` cycles, `seat-r3-08` passes. |
| **SEAT-09** (`codex-native.ts` split) | **PASS (1 lifecycle race)** | Split <= `600` LOC & `seat-r3-09` passes. Remaining medium bug: `connect()` vs `closeNativeCodexSession()` startup race & early `openCodexExecutor` leak (`R4-REL-02`). |
| **SEAT-10** (`providers.ts` split, `relay-auth.ts`, `profile-sync.ts`) | **PASS (1 template hygiene item)** | `providers*.ts` split & sync profile discovery fixed (`chats-core-test:127` & `seat-r3-10` pass). Remaining item: `relay-auth.ts:89,269` uses raw template interpolation (`R4-REL-03`). |
| **SEAT-11** (`chats/store.ts` split) | **PASS** | Split <= `600` LOC & `seat-r3-11` passes. |
| **SEAT-12** (`chats-board.css`, `board/*`, `seat-27`) | **PASS (1 parity + 1 draft bug)** | `seat-27` desktop & `--web` pass; board modules split cleanly. Remaining bugs: `boardUtils.tsx:120-126` `window.open` blocked in Desktop (`R4-UI-01`) and `useBoardComposerController.ts:114-135` drops <180ms draft on unmount (`R4-UI-04`). |
| **SEAT-13** (`library/*` split) | **PASS (1 parity + 1 gutter bug)** | All 9 library modules <= `340` LOC (`seat-r3-13` & `seat-26` pass). Remaining bugs: `LibraryFilePreviewMarkdown.tsx:64` / `LibraryShelfEmptyState.tsx:477` direct links blocked in Desktop (`R4-UI-01`) and `LibraryFilePreviewBody.tsx:86-100` Preview->Source gutter sync (`R4-UI-05`). |
| **SEAT-14** (`useGroupHistoryStream*`, `useSortableList*`) | **PASS** | Split <= `346` LOC, `seat-r3-14` & `seat-25` pass. |
| **SEAT-15** (`chats/webai/*` split) | **PASS (1 CSS A11y bug)** | 12 webai modules <= `600` LOC (`seat-r3-15` & `seat-28 --web` pass). Remaining bug: `chats-subpages.css:2577-2590` `visibility: hidden` blocks keyboard Tab (`R4-UI-03`). |
| **SEAT-16** (`HomeView.tsx`, `HubBotDispatcher.tsx`, `bots/*`) | **PASS (1 virtualizer bug)** | All 5 targets <= `600` LOC, `HomeView.tsx` unused imports cleaned (`seat-r3-16` passes). Remaining bug: `BotChannelBoardGrid.tsx:217-223` unmeasured variable-height virtualizer (`R4-UI-07`). |
| **SEAT-17** (`GlobalCommandPalette.tsx`, `command-palette/*`, `zh-CN.ts`) | **PASS (1 `--web` parity bug)** | Palette split & `zh-CN.ts` parity verified (`seat-r3-17` & `language-coverage` pass). Remaining bug: `GlobalCommandPalette.tsx:184` calls `api.call('external.open', ...)` instead of `api.openExternal(...)` (`R4-UI-02`). |

---

## 3. Codebase Bloat Summary (Post-Round-3)

All Main/Shared/Renderer TypeScript & TSX modules in `src/` are now **<= 799 LOC** (`messenger.ts` 799, `plugin-worker.ts` 798, `sessions.ts` 796, `employees-sessions.ts` 784, `chatgpt-driver.ts` 783, `direct-messages.ts` 781, `scheduler/service.ts` 773). Only `chats-board.css` (`7,868` LOC, directly parsed by `seat-27:89-102`), `chats-web.css` (`7,047` LOC), and `zh-CN.ts` (`4,911` LOC) exceed 1,000 lines, so no speculative file-splitting busywork is scheduled in Round 4.
