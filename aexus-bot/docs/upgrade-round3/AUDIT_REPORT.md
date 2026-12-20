# Aexus-Bot Round 3 Consolidated Audit Report

> **Baseline**: `/Users/djf/develop/CS/Aexus-Bot` (`v0.58.1` on `main`, `HEAD` `9d0e5fe`)
> **Scope**: Strictly **`Aexus-Bot` only** (zero `Aexus-Code`, `Work`, or `Build` integrations).
> **Coverage**: All Round 2 regressions, build/test/doc drifts, security/startup gaps, and remaining monoliths (`> 700` LOC Renderer / `> 800` LOC Main & Shared), mapped **1-to-1 to Round 3 Seats `01`–`17`**.

---

## 1. Build, Typecheck, Test & Doc Parity Findings (`R3-BLD-*`)

| ID | Severity | Finding | Exact File(s), Symbol(s) & Lines | Root Cause & Required Fix | Round 3 Owner |
|---|---|---|---|---|---|
| `R3-BLD-01` | **Critical** | `npm run typecheck` fails (`TS2304: Cannot find name 'buildViewIife'`) & Gemini Deep Research stop throws `ReferenceError` | `src/main/chats/native/gemini-research.ts:57`; `src/main/chats/native/gemini-driver.ts:108,158-159` | `SEAT-22` refactored `stopFn` (`gemini-research.ts:57`) to invoke `buildViewIife(...)` without importing it from `./js-eval`. Import `buildViewIife` in `gemini-research.ts`, convert `gemini-driver.ts:108,158-159` raw `${GEMINI_SIGNED_OUT_JS}` / `${DOM_IS_VISIBLE_SNIPPET}` template interpolations to `buildViewIife(...)` (or verified helper calls), and add a runtime stop regression test. | **Seat 02** |
| `R3-BLD-02` | **High** | `npm run test:coverage` fails (`Error: Message collaboration is not dispatched by Core`) | `test/coverage-test.mjs:61-71` vs `src/main/server.ts:176,309,310,322,331` | `SEAT-03` formatted commas with spaces (`return messageCollaborationRequest(req.cmd, a, fileEndpoint)`), while `test/coverage-test.mjs:61-71` checks exact zero-space substrings (`...,a,...`). Replace the brittle literal `.includes(...)` assertions in `coverage-test.mjs:61-71` with whitespace-tolerant regexes matching both `server.ts` and `domains/*.ts`. | **Seat 03** |
| `R3-BLD-03` | **High** | `npm run test:slimming` fails at `test/api-documents-test.mjs:15` (`ENOENT`) | `test/api-documents-test.mjs:15,31-33,39,44,49,52,64-66` vs `src/main/api-documents.ts:9-28` | `api-documents-test.mjs` still references removed pre-0.58.1 files (`resources/library-reader/API.md`, `PLAN.md`, `docs/MISSION_NOTEBOOK.md`, `core/reader`). Align `api-documents-test.mjs` with current `src/main/api-documents.ts` Core docs (`core/api`, `core/permissions`, `core/library`, `core/chats`, `core/scheduler`, etc.) while keeping all cache, symlink, corruption, and invalidation security assertions intact. | **Seat 03** |
| `R3-BLD-04` | **Medium** | `test/message-wallpaper-core-test.mjs` fails (`ENOENT` on deleted `wallpaper-patterns.ts` + stale pre-0.58.1 calls) | `test/message-wallpaper-core-test.mjs:13-28,33-34,45-46,53-57,62`; `src/renderer/src/chat/MessageWallpaper.tsx:1-39`; `src/shared/{message-wallpaper,telegram-wallpapers,preferences}.ts` | Fix all stale sections in `message-wallpaper-core-test.mjs`: (a) lines 13–28: drop deleted `wallpaper-patterns.ts` import and validate `shared/message-wallpaper.ts`, `shared/telegram-wallpapers.ts`, `shared/preferences.ts`, and `MessageWallpaper.tsx` monochrome contract (`opacity` 0–45, 22 Telegram presets, palette/color/rotation validation); (b) lines 33–34 & 45–46: replace `viewAppearance: { plan: ... }` / `viewAppearance.company` with `PRESENTATION_VIEWS` (`viewAppearance: { chats: ... }`, preserving `messages` & `library`); (c) lines 53–55 & 62: assert `ui-preferences.json` (not `sessions.json`); (d) line 57: drop deprecated `f.cli('group', 'add', ...)` and pass no group arg (`f.create('Reader')`, `f.create('Assistant', undefined, 'secretary')`). | **Seat 03** |
| `R3-BLD-05` | **High** | `test/chats-core-test.mjs:127` fails (`accountEmail` is `''` instead of `'isolated-test@example.com'`) | `src/main/chats/relay-auth.ts:418-465`; `src/main/chats/profile-sync.ts:53-121`; `src/main/domains/chats-webview.ts:171,199,356` | `getProvidersSnapshotImpl` (`relay-auth.ts:424`) and `getStatusSnapshotImpl` (`relay-auth.ts:461-462`) are called synchronously by `chats-webview.ts`, and `SEAT-21` hardcoded `accountEmail: ''` / `profileDir: ''`. Extract pure `parseChromeLocalStateProfiles` and add `discoverChromeProfileSync()` in `profile-sync.ts`, then resolve `accountEmail` & `profileDir` synchronously in `relay-auth.ts` (`INTERFACE_CONTRACTS.md §6`). | **Seat 10** |
| `R3-BLD-06` | **Medium** | `test/language-coverage-test.mjs:12` fails on post-`HEAD` `MessageView.tsx:608` missing from `zh-CN.ts` | `src/renderer/src/i18n/zh-CN.ts`; `src/renderer/src/components/MessageView.tsx:608` (read-only) | `MessageView.tsx:608` wraps `"Talk privately with an AI employee, collaborate in a group, follow Bot channels, or chat with OpenAI Dot & Grok Cloud Bots."` in `uiText(...)`, but that key is absent from `zh-CN.ts`. Add the exact Chinese translation (`"与 AI 员工私聊、在团队群组中协作、通过频道接收定时推送，或直接对话 OpenAI Dot 与 Grok 云端机器人。"`) in `zh-CN.ts` without modifying `MessageView.tsx`. | **Seat 17** |
| `R3-BLD-07` | **Medium** | `test/chats-skills-quickboard-core-test.mjs:119-120` fails (`docs/CHATS_API.md` lacks `chats.skill-save` & `chats.board-quick-send`) | `docs/CHATS_API.md:1-173`; `src/main/api-documents.ts:14`; `src/shared/api-registry.ts` | Post-`HEAD` rewrite of `docs/CHATS_API.md` retained `chats.provider-modes` (line 139) while omitting `chats.skill-list` / `chats.skill-get` / `chats.skill-save` / `chats.skill-delete` and `chats.board-quick-send` documentation even though all 5 commands remain active in `api-registry.ts`. Restore concise CLI reference sections in `docs/CHATS_API.md` (passing `docs:managers -- --check`). | **Seat 03** |

---

## 2. UI, Navigation & Accessibility Regressions (`R3-WEB-*`)

| ID | Severity | Finding | Exact File(s), Symbol(s) & Lines | Root Cause & Required Fix | Round 3 Owner |
|---|---|---|---|---|---|
| `R3-WEB-01` | **Critical** | `TeamViews.tsx` gutted to `return null`, destroying top navigation bar & `Cmd+1/2/3` shortcuts | `src/renderer/src/components/TeamViews.tsx:132-151` | `SEAT-24` deleted `<nav className="company-navigation">`, sliding `.nav-active-pill` `ResizeObserver`, and `Cmd/Ctrl+1/2/3` keyboard shortcut handler, replacing the render output with `void ...; return null;`. This breaks top-bar navigation and causes `seat-27` and `seat-29` (`e2e-harness.mjs:584` `.company-navigation` timeout) to fail. Restore full `TeamViews` UI & shortcuts using `usePreferencesSlice()` + `useEmployeesMap()` (`store?: Store` optional, never `useStoreSnapshot()`), and add a real live-mounted assertion in `seat-24-appstore-and-transport-test.mjs` (`INTERFACE_CONTRACTS.md §2`). | **Seat 01** |
| `R3-WEB-02` | **High** | `chats-board.css` hides `.chats-board-card-actions` with `visibility: hidden` & `seat-27` desktop CSS fallback fails | `src/renderer/src/styles/chats-board.css:7541-7554`; `test/seat-27-chats-board-ui-test.mjs:769-774,887` | `visibility: hidden` removes action buttons from keyboard `Tab` focus (`:focus-within` unreachable) and fails Playwright's clickability/visibility check at `seat-27:887`. Replace `visibility: hidden` with keyboard-focusable `opacity: 0` (or `0.35`, revealing on `:hover` / `:focus-within` / `.is-active`), hover card in `seat-27:887`, and replace the broken `addStyleTag({ url })` fallback in `seat-27:769-774` with `addStyleTag({ content: cssBody })` (`INTERFACE_CONTRACTS.md §5`). | **Seat 12** |

---

## 3. Security & Sandbox Hardening Findings (`R3-SEC-*`)

| ID | Severity | Finding | Exact File(s), Symbol(s) & Lines | Root Cause & Required Fix | Round 3 Owner |
|---|---|---|---|---|---|
| `R3-SEC-01` | **High** | `agent-process-isolation.ts` caches static `APP_HOME`/`SOCKET_PATH` & lacks real `sandbox-exec` loopback `EPERM` test | `src/main/agent-process-isolation.ts:7,118,135,139,164` | Module-level `APP_HOME` & `SOCKET_PATH` imports ignore runtime `AEXUS_BOT_HOME`/`AEXUS_BOT_SOCKET` overrides; meanwhile macOS `sandbox-exec` requires `(deny network-outbound (remote ip "localhost:*"))` (explicit IP literals like `"127.0.0.1:*"`, `"[::1]:*"`, `"0.0.0.0:*"` fail with `exit=65: host must be * or localhost in network address`, whereas `"localhost:*"` already blocks `localhost`, `127.0.0.1`, `::1`, and `0.0.0.0` with `EPERM`). Replace static imports with dynamic `resolveAppHome()` / `resolveSocketPath()` resolution, preserve `(deny network-outbound (remote ip "localhost:*"))` alongside `SOCKET_PATH`/`runtimeIpcReal` unix-socket rules, and add real `sandbox-exec` `EPERM` loopback regression coverage (`INTERFACE_CONTRACTS.md §4`). | **Seat 06** |
| `R3-SEC-02` | **High** | `plugin-worker.ts` `.mjs` ESM `import()` bypasses CJS `Module._load` hook & exposes raw `node:http`/`net`/`tls`/`dns`/`dgram` | `src/main/plugins/plugin-worker.ts:316-354,412-425,480-482`; `src/main/plugins/worker-host.ts` | `.mjs` plugins loaded via `await import(pathToFileURL(canonicalEntry).href)` (or CJS plugins using dynamic `import('node:net')`) bypass `Module._load` (`sandboxedModuleLoad`) and gain unrestricted access to `node:http`/`https`/`http2`/`net`/`tls`/`dns`/`dgram` even when `allowNetwork: false` (Node `--permission` does not block networking). Enforce `Module.registerHooks` (`resolve` + `load` synthetic ESM wrappers for `fs`/`fs/promises`/`process`) and **fail closed** (reject `.mjs` and dynamic `import()`) if `registerHooks` is unavailable (`INTERFACE_CONTRACTS.md §4`). | **Seat 05** |
| `R3-SEC-03` | **Medium** | `agent-access.ts` static `APP_HOME` & `readOperatorDigest()` stale cache; `remote-agent-access.ts` uncapped output | `src/main/agent-access.ts:11-59`; `src/main/remote-agent-access.ts:54-62` | Resolve `operatorFile`, `directory`, `registry` dynamically from `process.env.AEXUS_BOT_HOME \|\| APP_HOME`; add `filePath` to `CachedOperatorDigest` and invalidate `cachedOperator` whenever `cachedOperator.filePath !== operatorFile`; cap `parseRemoteArguments` `out` and `error` accumulation at `2 * 1024 * 1024` bytes, invoking `terminateTree(child, true)` and rejecting explicitly on overflow (`INTERFACE_CONTRACTS.md §4`). | **Seat 06** |

---

## 4. Performance & Startup Concurrency Findings (`R3-PRF-*`)

| ID | Severity | Finding | Exact File(s), Symbol(s) & Lines | Root Cause & Required Fix | Round 3 Owner |
|---|---|---|---|---|---|
| `R3-PRF-01` | **High** | `runtime.ts:156` still calls blocking `acquireRuntimeLock()`; `acquireRuntimeLockAsync()` leaks lock on throw; quit race in `index.ts` | `src/main/runtime.ts:36,154-156`; `src/main/runtime-lock.ts:294-307`; `src/main/daemon.ts:12`; `src/main/index.ts:207-225` | `runtime-lock.ts:298-305` omits `try/catch` around `await probeExistingSocketAsync(...)` (leaking lock files if probing throws). Meanwhile `runtime.ts:156` still calls blocking `acquireRuntimeLock()` (`spawnSync` at `runtime-lock.ts:272`). Wrap probe in `try/catch` (`release(); throw err`), export `startRuntimeAsync()` in `runtime.ts`, await `startRuntimeAsync()` in `daemon.ts` & `index.ts`, and guard `stoppingHost \|\| preparingQuit` immediately after `await startRuntimeAsync(...)` in `index.ts` (`INTERFACE_CONTRACTS.md §3`). | **Seat 07** |

---

## 5. Remaining Code Bloat & Monolith Decomposition (`R3-BLT-*`)

### 5.1 Main & Shared Monoliths (`R3-BLT-01`: `5` files, `970–1,186` LOC)

| File | Current LOC | Target Split Modules (`<= 600` LOC, `<= 650` hard bound) | Round 3 Owner |
|---|---:|---|---|
| `src/main/store.ts` | **1,186** | Decompose into `store.ts` (facade/read-write entry) + `src/main/store-*.ts` (e.g., `store-hydration.ts`, `store-preferences.ts`, `store-mutations.ts`), preserving all exports, tick-scoped `readStoreReadOnly()` memo, `.previous` fallback, and `0` cycles. | **Seat 08** |
| `src/main/chats/adapters/providers.ts` | **1,143** | Decompose provider adapter definitions into `src/main/chats/adapters/providers-*.ts` (e.g., `providers-global.ts`, `providers-cn.ts`, `providers-sync.ts`) keeping `PROVIDERS` & all exports intact. | **Seat 10** |
| `src/main/chats/store.ts` | **1,033** | Decompose into `src/main/chats/store-*.ts` (e.g., `store-records.ts`, `store-groups.ts`, `store-boards.ts`) preserving all `ChatsStore` methods & persistence invariants. | **Seat 11** |
| `src/main/codex-native.ts` | **1,026** | Decompose into `src/main/codex-native-*.ts` (e.g., `codex-native-process.ts`, `codex-native-rpc.ts`, `codex-native-turns.ts`) preserving `onNativeCodexExit`, `terminateTree`, and all exports. | **Seat 09** |
| `src/shared/news-events.ts` | **970** | Decompose into `src/shared/news-events-*.ts` (e.g., `news-events-types.ts`, `news-events-validation.ts`, `news-events-matcher.ts`) keeping `news-events.ts` barrel exports identical. | **Seat 04** |

### 5.2 Renderer Monoliths & `HomeView` Cleanup (`R3-BLT-02`: `18` files `> 700` LOC + `HomeView.tsx`)

| File | Current LOC | Target Split / Fix (`<= 600` LOC, `<= 650` hard bound) | Round 3 Owner |
|---|---:|---|---|
| `src/renderer/src/components/chats/board/BoardComposerBar.tsx` | **875** | Split helper components/hooks under `src/renderer/src/components/chats/board/` | **Seat 12** |
| `src/renderer/src/components/chats/ChatsCategories.tsx` | **797** | Split helper sections under `src/renderer/src/components/chats/board/` | **Seat 12** |
| `src/renderer/src/components/chats/board/BoardHeaderControls.tsx` | **733** | Split header controls/popovers under `src/renderer/src/components/chats/board/` | **Seat 12** |
| `src/renderer/src/library/LibrarySidebar.tsx` | **799** | Split sidebar sections/items under `src/renderer/src/library/` | **Seat 13** |
| `src/renderer/src/library/LibraryShelfItems.tsx` | **785** | Split shelf item cards/rows under `src/renderer/src/library/` | **Seat 13** |
| `src/renderer/src/library/LibraryFilePreviewBody.tsx` | **716** | Split preview renderers under `src/renderer/src/library/` | **Seat 13** |
| `src/renderer/src/components/group/useGroupHistoryStream.ts` | **745** | Split history stream helpers under `src/renderer/src/components/group/` | **Seat 14** |
| `src/renderer/src/chat/useSortableList.ts` | **740** | Split pointer/drag/keyboard sorting helpers under `src/renderer/src/chat/` | **Seat 14** |
| `src/renderer/src/components/chats/webai/useWebAiCharacterActions.ts` | **854** | Split WebAI action handlers under `src/renderer/src/components/chats/webai/` | **Seat 15** |
| `src/renderer/src/components/chats/webai/WebAiModelControls.tsx` | **809** | Split model/mode selector subcomponents under `src/renderer/src/components/chats/webai/` | **Seat 15** |
| `src/renderer/src/components/chats/webai/useWebAiSubpageLifecycle.ts` | **726** | Split lifecycle/sync effects under `src/renderer/src/components/chats/webai/` | **Seat 15** |
| `src/renderer/src/components/chats/webai/WebAiToolbar.tsx` | **722** | Split toolbar groups under `src/renderer/src/components/chats/webai/` | **Seat 15** |
| `src/renderer/src/components/chats/webai/useWebAiDispatch.ts` | **715** | Split dispatch helpers under `src/renderer/src/components/chats/webai/` | **Seat 15** |
| `src/renderer/src/components/chats/webai/WebAiCapabilitySelectors.tsx` | **704** | Split capability selector menus under `src/renderer/src/components/chats/webai/` | **Seat 15** |
| `src/renderer/src/components/HubBotDispatcher.tsx` | **732** | Split dispatcher subviews/state under `src/renderer/src/components/bots/` | **Seat 16** |
| `src/renderer/src/components/bots/BotMessageRow.tsx` | **720** | Split message row subcomponents under `src/renderer/src/components/bots/` | **Seat 16** |
| `src/renderer/src/components/HomeView.tsx` | **394** | Remove `_deprecatedStore`, `_deprecatedSessions` (`lines 25-26,38,40`) AND unused `Session, Store` imports (`line 6`, required by `tsconfig.json:13` `noUnusedLocals: true`). `AppHosts.tsx:180` forwards `ComponentProps<typeof HomeView>` cleanly without touching `AppHosts.tsx`. | **Seat 16** |
| `src/renderer/src/components/command-palette/paletteSources.ts` | **729** | Split palette source builders under `src/renderer/src/components/command-palette/` | **Seat 17** |
| `src/renderer/src/components/GlobalCommandPalette.tsx` | **713** | Split palette result list/rendering under `src/renderer/src/components/command-palette/` | **Seat 17** |

---

## 6. Round 3 Finding-to-Seat Mapping Summary

| Round 3 Seat | Findings Owned |
|---|---|
| **Seat 01** | `R3-WEB-01` |
| **Seat 02** | `R3-BLD-01` |
| **Seat 03** | `R3-BLD-02`, `R3-BLD-03`, `R3-BLD-04`, `R3-BLD-07` |
| **Seat 04** | `R3-BLT-01` (`src/shared/news-events.ts`) |
| **Seat 05** | `R3-SEC-02` |
| **Seat 06** | `R3-SEC-01`, `R3-SEC-03` |
| **Seat 07** | `R3-PRF-01` |
| **Seat 08** | `R3-BLT-01` (`src/main/store.ts`) |
| **Seat 09** | `R3-BLT-01` (`src/main/codex-native.ts`) |
| **Seat 10** | `R3-BLD-05`, `R3-BLT-01` (`src/main/chats/adapters/providers.ts`) |
| **Seat 11** | `R3-BLT-01` (`src/main/chats/store.ts`) |
| **Seat 12** | `R3-WEB-02`, `R3-BLT-02` (`BoardComposerBar.tsx`, `ChatsCategories.tsx`, `BoardHeaderControls.tsx`) |
| **Seat 13** | `R3-BLT-02` (`LibrarySidebar.tsx`, `LibraryShelfItems.tsx`, `LibraryFilePreviewBody.tsx`) |
| **Seat 14** | `R3-BLT-02` (`useGroupHistoryStream.ts`, `useSortableList.ts`) |
| **Seat 15** | `R3-BLT-02` (`useWebAiCharacterActions.ts`, `WebAiModelControls.tsx`, `useWebAiSubpageLifecycle.ts`, `WebAiToolbar.tsx`, `useWebAiDispatch.ts`, `WebAiCapabilitySelectors.tsx`) |
| **Seat 16** | `R3-BLT-02` (`HubBotDispatcher.tsx`, `BotMessageRow.tsx`, `HomeView.tsx`) |
| **Seat 17** | `R3-BLD-06`, `R3-BLT-02` (`GlobalCommandPalette.tsx`, `paletteSources.ts`) |
