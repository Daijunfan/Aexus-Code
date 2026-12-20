# Seat 10 — `seat-29` & `seat-28` UI Test Contract Alignment (`R4-TST-03`)

- **Findings Owned**: `R4-TST-03` (**MEDIUM**)
- **Execution Mode**: Immediate 1-shot parallel execution.
- **Disjoint File Ownership**:
  - `test/seat-29-bots-channels-home-ui-test.mjs`
  - `test/seat-28-webai-markdown-ui-test.mjs`
  - `test/seat-r4-10-ui-parity-smoke-test.mjs` *(new)*
- **Read-Only Reference**: `docs/upgrade-round4/INTERFACE_CONTRACTS.md §7`, `src/renderer/src/app/useAppNavigation.ts:468-484`, `src/renderer/src/app/AppPreferencesSync.tsx:76-88`

---

## 1. Root Cause & Verified Locations
1. `test/seat-29-bots-channels-home-ui-test.mjs:733-748`:
   - Calls `view.open { kind: 'news', channelId: xSource.channelId }` and awaits `.channel-conversation[data-channel-id="..."]` (`:735`), and calls `settings.set { theme: 'sage' }` expecting `dataset.theme === 'sage'` (`:745-748`).
   - Current `0.58.1` (`src/renderer/src/app/useAppNavigation.ts:468-484`) intentionally redirects `news` -> `messages` (`App.tsx:55` disables `useChannelCatalog(false)`), and `AppPreferencesSync.tsx:79` maps themes to `'black' | 'white'`.
2. `test/seat-28-webai-markdown-ui-test.mjs:817`:
   - Writes `path.join(out, 'result.json')` without ensuring `fs.mkdirSync(out, { recursive: true })`, throwing `ENOENT` on a clean checkout if `artifacts/` does not yet exist.

---

## 2. Exact Required Changes
1. **`test/seat-29-bots-channels-home-ui-test.mjs:733-752`**:
   - Verify legacy `view.open { kind: 'news' }` cleanly redirects to `messages` without page errors (`useAppNavigation.ts:468-474`).
   - Open BotChannel via `view.open { kind: 'messages', chatId: botChannel.id }` (and also verify `view.open { kind: 'news', chatId: botChannel.id }` redirects cleanly to that BotChannel in `messages`!) and assert `.bot-channel-conversation[data-bot-channel-id="${botChannel.id}"]` and `[data-publisher-id="${empA.id}"]` (`Alpha Publisher`).
   - Test monochrome theme switching via `settings.set { theme: 'black' }` -> `dataset.theme === 'black'`, then `settings.set { theme: 'white' }` -> `dataset.theme === 'white'` (keep `empB` rename + `empA` live selector assertion + Settings overlay open/close + hidden `BrowserWindow` assertions!).
2. **`test/seat-28-webai-markdown-ui-test.mjs:817` (and failure catch block)**:
   - Add `fs.mkdirSync(out, { recursive: true })` before writing `result.json` / `failure.json`.

---

## 3. Verification
1. Write `test/seat-r4-10-ui-parity-smoke-test.mjs` verifying in isolated `AEXUS_BOT_HOME` (`AEXUS_BOT_HIDDEN=1` / `--web`) that:
   - `view.open { kind: 'news' }` and `view.open { kind: 'chats' }` redirect cleanly to `messages` with 0 `pageerror`s.
   - `settings.set { theme: 'black' }` and `'white'` update `document.documentElement.dataset.theme` cleanly.
2. Run (with `AEXUS_BOT_HIDDEN=1`):
   ```sh
   node test/seat-28-webai-markdown-ui-test.mjs
   node test/seat-28-webai-markdown-ui-test.mjs --web
   node test/seat-29-bots-channels-home-ui-test.mjs
   node test/seat-29-bots-channels-home-ui-test.mjs --web
   node test/seat-r4-10-ui-parity-smoke-test.mjs
   ```
