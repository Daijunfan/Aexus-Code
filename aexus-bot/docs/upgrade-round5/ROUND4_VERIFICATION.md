# Post-Round-4 Empirical Verification Report (`docs/upgrade-round4/`)

> **Workspace**: `/Users/djf/develop/CS/Aexus-Bot` (`v0.58.1` on `main`, `HEAD` `9d0e5fe`)
> **Verification Mode**: Strictly read-only empirical execution + direct source inspection + 4-domain parallel specialist audit (Security, Runtime/Messaging/Engines, Cloud/Persistence/Packaging, Frontend/Renderer).
> **Environment**: Node.js `v24.16.0`, macOS (`arm64`), isolated temporary `AEXUS_BOT_HOME` per run, hidden windows (`AEXUS_BOT_HIDDEN=1`), headless Chromium (`--web`), zero billed model calls, zero modifications to `/Applications/Aexus Bot.app` or real user state.

---

## 1. Empirical Post-Round-4 Baseline Results

### 1.1 Static, Build, Architecture, Docs, Slimming, Tunnel & Release Checks (`11/11 PASS`)

| Command | Result | Observed Output & Diagnostic Notes |
|---|---|---|
| `npm run typecheck` | **PASS (`rc=0`)** | 0 TypeScript errors (`tsc --noEmit -p tsconfig.json` with `noUnusedLocals: true`). |
| `npm run build` | **PASS (`rc=0`)** | `electron-vite build` succeeded cleanly. |
| `npm run build:web` | **PASS (`rc=0`)** | `vite build --config vite.web.config.ts` succeeded cleanly. |
| `npm run build:server` | **PASS (`rc=0`)** | Bundled `daemon.js` + `asset-index-worker.js`, `library-search-worker.js`, `plugin-worker.js`, `message-index-worker.js`. |
| `npm run docs:managers -- --check` | **PASS (`rc=0`)** | Verified Manager documentation and `582` CLI entries. |
| `node test/architecture-boundaries-test.mjs` | **PASS (`rc=0`)** | `cycles: []` (zero runtime dependency cycles across `src/`). |
| `node test/cli-contract-test.mjs` | **PASS (`rc=0`)** | `849` CLI payloads / `499` schema-owned routes pass. |
| `npm run test:coverage` | **PASS (`rc=0`)** | Full coverage checks pass. |
| `npm run test:slimming` | **PASS (`rc=0`)** | All slimming sub-suites pass. |
| `npm run release:check -- --technical` | **PASS (`rc=0`)** | `0` technical failures. |
| `python3 -m unittest discover -s Modules/Tunnel/tests -v` | **PASS (`rc=0`)** | Tunnel unit test suite passes cleanly. |

---

### 1.2 Round 4 Seats 01–09 Landed & Verified (`PASS`)

All source patches and new regression tests for Round 4 Seats `01`–`09` were verified landed and passing:

| Check / Suite | Result | Verified Evidence |
|---|---|---|
| `test/seat-r4-01-governor-authz-test.mjs` | **PASS** | `src/main/authorization.ts:419-430, 555-561` & `src/main/domains/shared-helpers.ts:93-99` landed (`R4-SEC-01`). |
| `test/seat-r4-02-plugin-caller-workspace-test.mjs` | **PASS** | `src/main/plugins/worker-host.ts:321-333`, `registry.ts:193-195, 484`, `workspaces.ts:44-58`, `runtime.ts:137-144` landed (`R4-SEC-02`, `R4-SEC-03`). |
| `test/seat-r4-03-sandbox-central-root-test.mjs` | **PASS** | `src/main/agent-process-isolation.ts:103-107, 140-168, 193` `centralRootReal` read/write deny rules landed (`R4-SEC-04`). |
| `test/seat-r4-04-tap-teardown-test.mjs` | **PASS** | `src/main/bot-bridge/electron-host-fetch.ts:398-488` `enqueueTapOp` + timeouts + `isDestroyed()` guards landed (`R4-REL-01`). |
| `test/seat-r4-05-codex-connect-race-test.mjs` | **PASS** | `src/main/codex-native.ts`, `codex-native-state.ts`, `codex-native-connection.ts` cancellation & `closeExecutor` guards landed (`R4-REL-02`). |
| `test/seat-r4-06-chats-relay-bridge-test.mjs` | **PASS** | `src/main/chats/relay-auth.ts:5, 90-94, 274-278` `buildViewIife` landed (`R4-REL-03`). |
| `test/seat-r4-07-external-links-parity-test.mjs` | **PASS** | `boardUtils.tsx`, `LibraryFilePreviewMarkdown.tsx`, `LibraryShelfEmptyState.tsx`, `GlobalCommandPalette.tsx` `api.openExternal` landed (`R4-UI-01`, `R4-UI-02`). |
| `test/seat-r4-08-a11y-theme-boundary-test.mjs` | **PASS** | `main.tsx`, `ErrorBoundary.tsx`, `chats-subpages.css`, `TeamViews.tsx` landed (`R4-UI-03`, `R4-UI-06`, `R4-UI-07`). |
| `test/seat-r4-09-drafts-gutter-grid-test.mjs` | **PASS** | `useBoardComposerController.ts`, `LibraryFilePreviewBody.tsx`, `BotChannelBoardGrid.tsx` landed (`R4-UI-04`, `R4-UI-05`, `R4-UI-07`). |
| `test/chats-core-test.mjs` | **PASS** | Round 4 Seat 06 `waitForResponse` mock fix recovered (`R4-TST-01`). |
| `test/chats-skills-quickboard-core-test.mjs` | **PASS** | Round 4 Seat 06 `MockExtWsClient` HMAC challenge/authProof fix recovered (`R4-TST-01`). |
| `test/seat-05-persistence-atomic-test.mjs` | **PASS** | Round 4 Seat 06 `EPIPE` loser-child guard recovered (`R4-TST-02`). |
| `test/seat-28-webai-markdown-ui-test.mjs` (desktop & `--web`) | **PASS** | Passes when `artifacts/` exists, though `:817` still lacks `fs.mkdirSync(out, { recursive: true })`. |

---

### 1.3 Round 4 Incomplete Work & Regression (`Carried into Round 5 Seat 14`)

| Suite / Artifact | Result | Exact Location & Root Cause | Round 5 Owner |
|---|---|---|---|
| **Missing Round 4 Seat 10 (`R4-TST-03`)** | **FAIL / MISSING** | - `test/seat-29-bots-channels-home-ui-test.mjs` (desktop & `--web`) still FAILS at `:735` awaiting `.channel-conversation[data-channel-id=...]` after `view.open { kind: 'news' }` and at `:748` expecting `theme: 'sage'`. In `0.58.1`, `useAppNavigation.ts:468-484` redirects `news` -> `messages` and `AppPreferencesSync.tsx:56, 77-86` derives `dataset.theme` (`'white' \| 'black'`) from `shellTheme`.<br>- `test/seat-28-webai-markdown-ui-test.mjs:817` still omits `fs.mkdirSync(out, { recursive: true })`.<br>- `test/seat-r4-10-ui-parity-smoke-test.mjs` was never created. | **Seat 14** |
| **Seat 06 Test Regression (`R5-TST-01`)** | **FAIL** | `test/seat-21-relay-and-board-engine-test.mjs` FAILS at `:220` (`:221`, `:237`). Switching `src/main/chats/relay-auth.ts:90-94, 274-278` to `buildViewIife` serializes the compiled function AST via `esbuild`, which emits `"userToken"` (double quotes) instead of `'userToken'` (single quotes), failing `c.script.includes("localStorage.setItem('userToken'")`. | **Seat 14** |

---

### 1.4 Round 1–3 Sweeps & Pre-Existing `0.58.1` Legacy Test Drift

1. **Round 3 Suites**: `15/15` (`test/seat-r3-02-*.mjs` through `test/seat-r3-17-*.mjs`) **PASS**.
2. **Round 1/2 Desktop Suites**: `40/42` **PASS** (only `test/seat-21-relay-and-board-engine-test.mjs` and `test/seat-29-bots-channels-home-ui-test.mjs` fail, both owned by **Round 5 Seat 14**).
3. **Round 1/2 `--web` Suites**: `7/8` **PASS** (only `test/seat-29-bots-channels-home-ui-test.mjs --web` fails, owned by **Round 5 Seat 14**).
4. **Pre-Existing `0.58.1` Legacy Test Drift (Clearly Separated from Round 4)**:
   - `test/governor-test.mjs`, `test/web-server-test.mjs`, `test/web-ui-test.mjs`, `test/cloud-hosts-test.mjs`, and `test/cloud-migration-test.mjs` fail on legacy `group.add` / `mission.summary` commands removed in the `0.58.1` (`25d686e`) baseline. They were NOT caused by Round 4 and are outside Round 5 scope unless explicitly aligned separately.

---

## 2. Why Round 5 Is Required

Post-Round-4 adversarial auditing across all four subsystems uncovered **39 new `R5-*` defects** (plus carried `R4-TST-03` = **40 findings / 41 catalog rows** in `AUDIT_REPORT.md`, with `R5-REL-06`, `R5-REL-08`, and `R5-SEC-03` split across seats cleanly) — including **8 Critical** (`R5-SEC-01`, `R5-SEC-02`, `R5-REL-01`, `R5-REL-02`, `R5-TNL-01`, `R5-TNL-02`, `R5-IDX-01`, `R5-PKG-01`) and **20 High** vulnerabilities/bugs across authorization, runtime turn lifecycles, Tunnel symlink/atomic promotion, SQLite indexing, channel persistence, packaging/signing/installation, and Desktop/`--web` renderer parity. All findings map cleanly onto **14 strictly disjoint seats** (`docs/upgrade-round5/AUDIT_REPORT.md`).
