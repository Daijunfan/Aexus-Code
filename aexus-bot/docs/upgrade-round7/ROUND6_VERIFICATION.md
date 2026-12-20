# Post-Round-6 Empirical Verification Report (`docs/upgrade-round7/`)

> **Workspace**: `/Users/djf/develop/CS/Aexus-Bot` (`v0.58.1` on `main`, `HEAD` `9d0e5fe` + working-tree Round 1–6 changes)
> **Verification Mode**: Strictly read-only empirical execution + direct source inspection (`GIT_STATUS_UNCHANGED=1`: `diff -u` of `git status --porcelain` before vs. after exited `0`; zero repository files created, modified, or deleted)
> **Environment**: Node.js `v24.16.0`, macOS (`arm64`), isolated temporary `AEXUS_BOT_HOME` per run (cleaned up immediately after each run), deterministic fixtures, hidden Electron desktop windows (`AEXUS_BOT_HIDDEN=1`), headless Chromium (`--web`), `AEXUS_BOT_HEADLESS=1` never used, zero billed model calls, zero modifications to `/Applications/Aexus Bot.app` or real user state.
> **Reference Logs**: `ROUND6_BASELINE.md` & `baseline_logs/` (`phase1_summary.tsv`, `phase2_summary.tsv`, `phase3_summary.tsv`, `phase4_serve_smoke.log`).

---

## 1. Empirical Post-Round-6 Verification Summary

| Category | Total Commands | Passed (`exit=0`) | Failed (`exit!=0`) | Skipped / Notes |
|---|---:|---:|---:|---|
| 1. Static, Build, Docs, Contract & Technical Release | 12 | 12 | 0 | `Tunnel` unittest: `42` ok, `4` skipped (`TUNNEL_LIVE=1`) |
| 2. Round 6 Suites (`seat-r6-01` .. `seat-r6-14` + `--web` for `11..14`) | 18 | 12 | 6 | `01..11` (+ `11 --web`) passed; `12, 13, 14` (+ `--web`) failed on deleted/moved pre-`bb60490` renderer files |
| 3. Round 3/4/5 & Earlier Parity Regressions | 25 | 14 | 11 | `r5-01..r5-12` (+ `r5-12 --web`) & `seat-26 --web` passed; `11` UI/static-audit invocations failed due to post-`bb60490` / `AexusBotRoot` drift |
| 4. Standalone `bin/agents` & `serve --web` Live Smoke | 1 | 1 | 0 | Ready in `0.21s`, auth boundary `401 -> 200`, CLI `status`, clean `SIGTERM` shutdown (`0.02s`), zero leaked procs/temp dirs |
| **Total (Exact TSV Row Tally)** | **56** | **39** | **17** | **12 distinct `test/seat-*.mjs` files failing across 17 commands; `GIT_STATUS_UNCHANGED=1`** |

> **Baseline Summary Reconciliation Note**: `ROUND6_BASELINE.md`'s header summary table reported `40` PASS / `16` FAIL (`15/25` in Category 3 across `11` files), whereas the actual 56 executed command records (`phase1_summary.tsv` [12/12 pass], `phase2_summary.tsv` [12/18 pass, 6 fail], `phase3_summary.tsv` [14/25 pass, 11 fail], and `phase4_serve_smoke.log` [1/1 pass]) sum strictly to **`39` PASS (`exit=0`) and `17` FAIL (`exit!=0`) across `12` distinct `test/seat-*.mjs` files**. Every single failing file and invocation is transcribed below.

---

## 2. Passed Checks (`39/56` Commands `exit=0`)

### 2.1 Category 1 — Static, Build, Docs, Contract & Technical Release (`12/12 PASS`)

| # | Command | Exit | Time | Observed Output & Counts | Warnings / Skips |
|---:|---|---:|---:|---|---|
| 1 | `npm run typecheck` | 0 | 8.85s | `tsc --noEmit -p tsconfig.json` clean (`0` errors) | None |
| 2 | `npm run build` | 0 | 4.72s | Electron main + preload + renderer built (`2.59s` Vite renderer) | Vite chunk >500 kB (`index-89kyA01S.js` `1,171.02 kB`) |
| 3 | `npm run build:web` | 0 | 3.02s | Web renderer bundle built (`2.75s`) | Vite chunk >500 kB (`desktopQuit` `520.35 kB`, `index` `1,172.03 kB`) |
| 4 | `npm run build:server` | 0 | 0.20s | `out/main/daemon.js` (`4.8mb`) + 4 worker bundles (`57ms`) | esbuild size marker on `daemon.js` |
| 5 | `npm run docs:managers -- --check` | 0 | 0.25s | Verified Manager documentation and `582` CLI entries | Node `MODULE_TYPELESS_PACKAGE_JSON` warning |
| 6 | `node test/architecture-boundaries-test.mjs` | 0 | 0.64s | `851` files, `4530` edges, `cycles: []` | None |
| 7 | `node test/cli-contract-test.mjs` | 0 | 23.47s | `PASS 849 CLI payloads; 499 schema-owned routes, remote input and failure parity` | Node `MODULE_TYPELESS_PACKAGE_JSON` warning |
| 8 | `npm run test:coverage` | 0 | 0.58s | `PASS=361 FAIL=0` | None |
| 9 | `npm run test:slimming` | 0 | 27.19s | 9 chained checks passed (`sync-manager-docs`, `cli-contract`, `architecture-boundaries`, `slimming-domains`, `message-index`, `message-index-worker`, `slimming-read-model`, `api-documents`, `slimming-performance`: search 6000 msgs median `1.62ms`, p95 `1.92ms`, 0 main-thread file I/O) | None |
| 10 | `node test/language-coverage-test.mjs` | 0 | 0.42s | `PASS interface copy: 4950 translations, 2147 literal call sites, preserved interpolation values and 27 explicit translated select values` | Node `MODULE_TYPELESS_PACKAGE_JSON` warning |
| 11 | `python3 -m unittest discover -s Modules/Tunnel/tests -v` | 0 | 4.97s | `Ran 46 tests in 4.865s — OK (skipped=4)` (`42` passed) | **4 skipped** (`TUNNEL_LIVE=1` Ubuntu SSH `RemoteTests.*` — see §4) |
| 12 | `npm run release:check -- --technical` | 0 | 0.26s | `filesChecked: 1654`, `failures: []`, `warnings: []` | `7` pending `redistributionReviews` listed (technical-only mode) |

### 2.2 Category 2 — Passing Round 6 Suites (`12/18 PASS`)

Note: `test/seat-r6-01` .. `test/seat-r6-10` do not implement `--web` flags; `11..14` were run both with default args and with `--web` under isolated `AEXUS_BOT_HOME` + `AEXUS_BOT_HIDDEN=1`.

| Suite | Command | Exit | Time | Pass Counts & Verified Coverage |
|---|---|---:|---:|---|
| `r6-01` | `node test/seat-r6-01-container-plugin-authz-test.mjs` | 0 | 1.44s | **4/4 PASS** (reserved container/plugin authz & pre-auth zero-probe) |
| `r6-02` | `node test/seat-r6-02-capture-view-authz-test.mjs` | 0 | 1.56s | **4/4 PASS** (`capture.view` role & scope isolation) |
| `r6-03` | `node test/seat-r6-03-direct-send-enqueue-ledger-test.mjs` | 0 | 1.05s | **7/7 PASS** (DM/receipt ledger & enqueue recovery) |
| `r6-04` | `node test/seat-r6-04-bot-reconcile-group-store-bridge-test.mjs` | 0 | 0.27s | **3/3 PASS** (bot reconcile, async group store, Grok/Dot bridge) |
| `r6-05` | `node test/seat-r6-05-codex-crash-and-steer-outcome-test.mjs` | 0 | 1.38s | **2/2 PASS** (non-fatal warning: Chrome relay `EADDRINUSE 127.0.0.1:19528` from pre-existing host daemon) |
| `r6-06` | `node test/seat-r6-06-pi-onerror-codex-close-abort-test.mjs` | 0 | 9.60s | **4/4 PASS** (Pi `onError`, Codex close/abort escalation) |
| `r6-07` | `node test/seat-r6-07-rpc-notify-worker-steer-dst-test.mjs` | 0 | 2.65s | **4/4 PASS** (`tryNotify`, worker steer, DST scheduler) |
| `r6-08` | `node test/seat-r6-08-tunnel-framing-pool-test.mjs` | 0 | 1.76s | **4/4 PASS** (`U+2028`/`U+2029` framing, pool eviction, `resizeTerminal`) |
| `r6-09` | `node test/seat-r6-09-migration-recovery-cleanup-test.mjs` | 0 | 1.47s | **4/4 PASS** (migration recovery, rollback isolation, card-migrate) |
| `r6-10` | `node test/seat-r6-10-download-shutdown-asset-cooldown-test.mjs` | 0 | 0.77s | **5/5 PASS** (download shutdown, epoch-guarded asset cooldown) |
| `r6-11` | `node test/seat-r6-11-i18n-multitab-save-test.mjs` | 0 | 3.55s | **5/5 PASS** (`zh-CN` i18n + headless Chromium multi-tab flush) |
| `r6-11 (--web)` | `node test/seat-r6-11-i18n-multitab-save-test.mjs --web` | 0 | 3.54s | **5/5 PASS** (`--web` mode identical pass) |

### 2.3 Category 3 — Passing Round 5 & Carried Parity Suites (`14/25 PASS`)

| Suite | Command | Exit | Time | Pass Counts & Outcome |
|---|---|---:|---:|---|
| `r5-01` | `AEXUS_BOT_HIDDEN=1 node test/seat-r5-01-workspace-storage-containment-test.mjs` | 0 | 1.17s | **3/3 PASS** |
| `r5-02` | `AEXUS_BOT_HIDDEN=1 node test/seat-r5-02-card-create-authz-test.mjs` | 0 | 1.03s | **5/5 PASS** |
| `r5-03` | `AEXUS_BOT_HIDDEN=1 node test/seat-r5-03-claude-steer-task-lifecycle-test.mjs` | 0 | 1.18s | **3/3 PASS** |
| `r5-04` | `AEXUS_BOT_HIDDEN=1 node test/seat-r5-04-bridge-watch-cdp-race-test.mjs` | 0 | 16.30s | **4/4 PASS** (0 visible windows) |
| `r5-05` | `AEXUS_BOT_HIDDEN=1 node test/seat-r5-05-direct-send-relay-worker-cleanup-test.mjs` | 0 | 2.49s | **7/7 PASS** |
| `r5-06` | `AEXUS_BOT_HIDDEN=1 node test/seat-r5-06-rpc-stdin-codex-abort-test.mjs` | 0 | 2.28s | **4/4 PASS** |
| `r5-07` | `AEXUS_BOT_HIDDEN=1 node test/seat-r5-07-tunnel-symlink-promote-test.mjs` | 0 | 1.97s | **4/4 PASS** |
| `r5-08` | `AEXUS_BOT_HIDDEN=1 node test/seat-r5-08-migration-cleanup-test.mjs` | 0 | 3.57s | **3/3 PASS** |
| `r5-09` | `AEXUS_BOT_HIDDEN=1 node test/seat-r5-09-index-upgrade-remote-reconcile-test.mjs` | 0 | 0.23s | **4/4 PASS** |
| `r5-10` | `AEXUS_BOT_HIDDEN=1 node test/seat-r5-10-persistence-dirty-throttle-test.mjs` | 0 | 3.38s | **4/4 PASS** |
| `r5-11` | `AEXUS_BOT_HIDDEN=1 node test/seat-r5-11-packaging-installer-test.mjs` | 0 | 1.65s | **6/6 PASS** |
| `r5-12` | `AEXUS_BOT_HIDDEN=1 node test/seat-r5-12-web-transport-pdf-parity-test.mjs` | 0 | 7.31s | **10/10 PASS** (0 visible/focused windows) |
| `r5-12 (--web)` | `node test/seat-r5-12-web-transport-pdf-parity-test.mjs --web` | 0 | 6.31s | **9/9 PASS** |
| `seat-26 (--web)` | `node test/seat-26-library-virtualization-test.mjs --web` | 0 | 4.09s | **4/4 PASS** (web virtualization & workbench) |

### 2.4 Category 4 — Standalone `bin/agents` & `serve --web` Live Smoke Check (`1/1 PASS`)

Executed in a fresh isolated `AEXUS_BOT_HOME` (`/var/folders/gy/.../aexus_r6_serve_5537d7c0`, ephemeral port `52198`, localhost proxy bypassed):
- `node bin/agents --help`: **exit=0** (`0.03s`, `1156` lines)
- `node bin/agents serve --web --host 127.0.0.1 --port 52198`: ready in **0.21s** (`pid=65762`; created `control.token` & `agents.sock` inside isolated `AEXUS_BOT_HOME`)
  - `GET /api/health`: **HTTP 200** `{"ok":true,"data":{"service":"aexus-bot","apiVersion":1}}`
  - `GET /api/bootstrap` (unauthenticated): **HTTP 401** `Unauthorized`
  - `POST /api/login` (`control.token` + `Origin`) -> `GET /api/bootstrap`: **HTTP 200** (`ok: true`, `version: "0.58.1"`)
  - `node bin/agents status --json`: **exit=0** (`running: true`, `home` matched isolated temp dir, `live: 0`, `stored: 0`)
  - Non-fatal warning: `[chats] Chrome relay listener: listen EADDRINUSE: address already in use 127.0.0.1:19528` (pre-existing host daemon held `19528`; `serve --web` started cleanly anyway)
- Shutdown & Cleanup: `SIGTERM` exited cleanly with **exit=0** in **0.02s**; verified `pid=65762` gone (`ProcessLookupError`) and isolated `AEXUS_BOT_HOME` deleted (`phase4_serve_smoke.log`).

---

## 3. Failed Checks (`17/56` Commands Across `12` `test/seat-*.mjs` Files)

All **17 failing commands** stem from **renderer UI consolidation/deletion in the post-Round-6 working tree (`bb60490` / `AexusBotRoot` extraction)** vs. older `test/seat-*.mjs` assertions and `test/fixtures/e2e-harness.mjs:584` (zero failures in Core/Main/Engine/Tunnel/Storage/Packaging/CLI/Build/Typecheck).

### 3.1 Round 6 Suites Failing on Deleted/Moved Renderer Files (`6` Commands / `3` Files)

| Suite | Command | Exit | Time | Exact Failure Reason |
|---|---|---:|---:|---|
| `r6-12` | `node test/seat-r6-12-web-clientid-auth-parity-test.mjs` | 1 | 0.27s | `ENOENT: .../src/renderer/src/components/chats/webai/useWebAiSubpageController.tsx` at `runStaticAudit:57` (`chats/*` retired in `bb60490`) |
| `r6-12 (--web)` | `node test/seat-r6-12-web-clientid-auth-parity-test.mjs --web` | 1 | 0.27s | Same `ENOENT` in `runStaticAudit` |
| `r6-13` | `node test/seat-r6-13-external-links-web-parity-test.mjs` | 1 | 0.24s | `AssertionError: Expected file to exist: src/renderer/src/components/ChannelPostDetail.tsx` (`D` in `git status`) at `runStaticAudit:77` |
| `r6-13 (--web)` | `node test/seat-r6-13-external-links-web-parity-test.mjs --web` | 1 | 0.24s | Same missing `ChannelPostDetail.tsx` assertion |
| `r6-14` | `node test/seat-r6-14-a11y-quicklook-dvh-test.mjs` | 1 | 0.24s | `AssertionError: Expected file to exist: src/renderer/src/components/chats/board/BoardTurnList.tsx` (plus `BoardDirectorySidebar.tsx`, `chats-web.css`, `chats-board.css`) at `verifyStaticContracts:54` |
| `r6-14 (--web)` | `node test/seat-r6-14-a11y-quicklook-dvh-test.mjs --web` | 1 | 0.24s | Same missing `BoardTurnList.tsx` assertion |

### 3.2 Round 3/4/5 & Earlier Parity Suites Failing on Drift or Harness Selector (`11` Commands / `9` Files)

| Suite | Command | Exit | Time | Exact Failure Reason |
|---|---|---:|---:|---|
| `r3-17` | `node test/seat-r3-17-palette-i18n-test.mjs` | 1 | 0.39s | `AssertionError: MessageView.tsx:608 must remain unmodified with original uiText(...) call` (current line 608 uses inline zh/en branch + `uiText('Create your first Bot')`) |
| `r4-08` | `AEXUS_BOT_HIDDEN=1 node test/seat-r4-08-a11y-theme-boundary-test.mjs` | 1 | 0.25s | `main.tsx` no longer matches `/import\s*\{\s*ErrorBoundary\s*\}\s*from\s*['"]\.\/components\/ErrorBoundary['"]/` (`ErrorBoundary` moved to `src/renderer/src/runtime/AexusBotRoot.tsx`) |
| `r4-07` | `AEXUS_BOT_HIDDEN=1 node test/seat-r4-07-external-links-parity-test.mjs` | 1 | 0.30s | `AssertionError: Expected file to exist: src/renderer/src/components/chats/board/boardUtils.tsx` |
| `r4-10` | `AEXUS_BOT_HIDDEN=1 node test/seat-r4-10-ui-parity-smoke-test.mjs` | 1 | 30.93s | Passed static check, then timed out (`Timeout 30000ms`) waiting for `.company-navigation` at `test/fixtures/e2e-harness.mjs:584` (`.company-navigation` is no longer rendered by any TSX component) |
| `r4-10 (--web)` | `node test/seat-r4-10-ui-parity-smoke-test.mjs --web` | 1 | 41.76s | Passed static check, then timed out (`Timeout 30000ms`) waiting for `.company-navigation` at `test/fixtures/e2e-harness.mjs:584` |
| `r5-13` | `AEXUS_BOT_HIDDEN=1 node test/seat-r5-13-frontend-lifecycle-a11y-perf-test.mjs` | 1 | 0.31s | Passed static check, then esbuild failed resolving `./components/chats/board/{useBoardComposerController,BoardHeaderSubbars,BoardCanvasGrid}` |
| `r5-13 (--web)` | `node test/seat-r5-13-frontend-lifecycle-a11y-perf-test.mjs --web` | 1 | 0.31s | Same esbuild unresolved module error |
| `seat-24 (--web)` | `node test/seat-24-appstore-and-transport-test.mjs --web` | 1 | 0.23s | `ENOENT: .../src/renderer/src/components/TeamViews.tsx` |
| `seat-27 (--web)` | `node test/seat-27-chats-board-ui-test.mjs --web` | 1 | 0.25s | `AssertionError: Expected decomposed module to exist: src/renderer/src/components/chats/BoardSubpage.tsx` |
| `seat-28 (--web)` | `node test/seat-28-webai-markdown-ui-test.mjs --web` | 1 | 0.28s | `AssertionError: Expected decomposed file to exist: src/renderer/src/components/chats/WebAiCapabilityDock.tsx` |
| `seat-29 (--web)` | `node test/seat-29-bots-channels-home-ui-test.mjs --web` | 1 | 0.24s | `ENOENT: .../src/renderer/src/components/ChannelConversation.tsx` (`D` in `git status`) |

---

## 4. Skipped & Untested Platforms / Gates

- **Skipped Tests (`4` subtests)**:
  - `Modules/Tunnel/tests` (`RemoteTests.*`): `4` tests skipped because live Ubuntu SSH integration (`TUNNEL_LIVE=1`) was not configured in this offline/isolated verification pass.
- **Untested Platforms**:
  - Windows (`win32`) and Linux desktop packaging/runtime behaviors were not tested on this macOS (`arm64`) verification host.
- **Release Technical Prerequisite vs. Redistribution**:
  - `npm run release:check -- --technical` passed (`1654` files, `0` failures, `0` warnings), while `7` `redistributionReviews` remain pending in non-technical `release:check` (unchanged by Round 7).

---

## 5. Stop-or-Continue Verdict: **CONTINUE (Round 7 — 10 Disjoint Seats)**

1. **Mission A — Post-Round-6 Residuals Must Be Closed**:
   - **12** `test/seat-*.mjs` suites + `test/fixtures/e2e-harness.mjs:584` are broken by post-`bb60490` / `AexusBotRoot` UI drift (`R7-QA-01`).
   - Stale duplicate `src/renderer/src/web/clientId.ts:1-11` bypasses `src/renderer/src/web/transport.ts:66-78`'s rotated in-memory `clientId` (`R7-UI-02`).
   - Remaining raw `100vh`/`vh`/`100vw` sizing rules persist across `styles/*.css` and `web/web.css` (`R7-CSS-01/02`, carrying `R6-UI-05` residual).
2. **Mission B — Concrete Sibling-View Embeddability Blockers Inside `Aexus-Bot`**:
   - Direct code inspection confirmed **12 architectural blockers** across main-process lifecycle/IPC/protocol (`R7-MAIN-01/02`), preload/transport/snapshot/store singletons (`R7-XPORT-01`, `R7-STORE-01`), root DOM/`ErrorBoundary`/unload/preferences hijacking (`R7-EMBED-01/02`), hidden embedded toolbar, unscoped shortcuts, dead `onOpenFileInEditor` callback (`R7-EMBED-03/04`), 26+ `document.body` portals & 26+ `document.documentElement` observers (`R7-PORTAL-01/02`, `R7-ROOT-01`), global CSS `:root` leakage & `container-type: size` collapse risk (`R7-CSS-01/02`), and missing typed embed barrels & sibling-view E2E verification (`R7-EMBED-05`).
   - All verified Mission A + Mission B items partition cleanly into **10 strictly disjoint seats (`Seat 01`..`Seat 10`)** with `0` file overlaps.
