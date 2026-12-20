# Seat 14 — Carried `R4-TST-03` & `seat-21` `buildViewIife` Quote Fix (`R4-TST-03`, `R5-TST-01`)

- **Findings Owned**: `R4-TST-03` (**MEDIUM**), `R5-TST-01` (**MEDIUM**)
- **Execution Mode**: Immediate 1-shot parallel execution.
- **Disjoint File Ownership**:
  - `test/seat-29-bots-channels-home-ui-test.mjs`
  - `test/seat-28-webai-markdown-ui-test.mjs`
  - `test/seat-21-relay-and-board-engine-test.mjs`
  - `test/seat-r4-10-ui-parity-smoke-test.mjs` *(new)*
- **Read-Only Reference**: `docs/upgrade-round5/INTERFACE_CONTRACTS.md §1, §8`, `src/main/chats/relay-auth.ts:90-94, 274-278`, `src/renderer/src/app/useAppNavigation.ts:468-484`, `src/renderer/src/app/AppPreferencesSync.tsx:76-88`

---

## 1. Root Cause & Verified Locations
1. `test/seat-29-bots-channels-home-ui-test.mjs:733-748` (`R4-TST-03`):
   - Calls `view.open { kind: 'news', channelId: xSource.channelId }` and awaits `.channel-conversation[data-channel-id="..."]` (`:735`), and calls `settings.set { theme: 'sage' }` expecting `dataset.theme === 'sage'` (`:745-748`).
   - Current `0.58.1` (`src/renderer/src/app/useAppNavigation.ts:468-484`) intentionally redirects `news` -> `messages` (`App.tsx:55` disables `useChannelCatalog(false)`), and `AppPreferencesSync.tsx:56, 77-86` derives `dataset.theme` (`'black' | 'white'`) from `shellTheme` (`'dark'` -> `'black'`, `'light'` -> `'white'`), NOT `theme`.
2. `test/seat-28-webai-markdown-ui-test.mjs:817` (`R4-TST-03`):
   - Writes `path.join(out, 'result.json')` without calling `fs.mkdirSync(out, { recursive: true })`, throwing `ENOENT` on a clean checkout if `artifacts/` does not yet exist.
3. `test/seat-21-relay-and-board-engine-test.mjs:221, 237` (`R5-TST-01`):
   - Checks `c.script.includes("localStorage.setItem('userToken'")`. Because Round 4 Seat 06 migrated `src/main/chats/relay-auth.ts:90-94, 274-278` to `buildViewIife(...)`, `esbuild` serializes the compiled function with double quotes (`"userToken"`), failing the single-quote-only substring check.

---

## 2. Exact Required Changes
1. **`test/seat-29-bots-channels-home-ui-test.mjs:733-752`**:
   - Verify legacy `view.open { kind: 'news' }` cleanly redirects to `messages` without page errors (`useAppNavigation.ts:468-474`).
   - Open BotChannel via `view.open { kind: 'messages', chatId: botChannel.id }` (and also verify `view.open { kind: 'news', chatId: botChannel.id }` redirects cleanly to that BotChannel in `messages`), asserting `.bot-channel-conversation[data-bot-channel-id="${botChannel.id}"]` and `[data-publisher-id="${empA.id}"]` (`Alpha Publisher`).
   - Test monochrome theme switching via `settings.set { shellTheme: 'dark', theme: 'black' }` -> `dataset.theme === 'black'`, then `settings.set { shellTheme: 'light', theme: 'white' }` -> `dataset.theme === 'white'` (`AppPreferencesSync.tsx:56, 77-86` derives `dataset.theme` from `shellTheme`; keep `empB` rename, `empA` live selector assertion, Settings overlay open/close, `R2-BLT-01`, `CAT6-17`, `SEAT-14 §4.1`, and hidden `BrowserWindow` assertions intact).
2. **`test/seat-28-webai-markdown-ui-test.mjs:817` (and failure catch block)**:
   - Call `fs.mkdirSync(out, { recursive: true })` before writing `result.json` / `failure.json`.
3. **`test/seat-21-relay-and-board-engine-test.mjs:221, 237`**:
   - Match `/localStorage\.setItem\(['"]userToken['"]/` instead of single-quote-only `"localStorage.setItem('userToken'"`.
4. **`test/seat-r4-10-ui-parity-smoke-test.mjs` *(new)***:
   - Verify in isolated `AEXUS_BOT_HOME` (`AEXUS_BOT_HIDDEN=1` / `--web`) that `view.open { kind: 'news' }` and `view.open { kind: 'chats' }` redirect cleanly to `messages` with 0 `pageerror`s, and `settings.set { shellTheme: 'dark', theme: 'black' }` / `{ shellTheme: 'light', theme: 'white' }` update `document.documentElement.dataset.theme` cleanly.

---

## 3. Verification
Run (with `AEXUS_BOT_HIDDEN=1` for Desktop suites):
```sh
AEXUS_BOT_HIDDEN=1 node test/seat-21-relay-and-board-engine-test.mjs
AEXUS_BOT_HIDDEN=1 node test/seat-28-webai-markdown-ui-test.mjs
node test/seat-28-webai-markdown-ui-test.mjs --web
AEXUS_BOT_HIDDEN=1 node test/seat-29-bots-channels-home-ui-test.mjs
node test/seat-29-bots-channels-home-ui-test.mjs --web
AEXUS_BOT_HIDDEN=1 node test/seat-r4-10-ui-parity-smoke-test.mjs
node test/seat-r4-10-ui-parity-smoke-test.mjs --web
```
