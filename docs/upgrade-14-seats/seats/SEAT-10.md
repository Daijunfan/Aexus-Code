# Seat 10 — Bot-Bridge, Grok/Dot Native, Bot Workers & Chrome Extension

## 1. Seat Identity & Wave
- **Seat**: `10` (`SEAT-10`)
- **Title**: Bot-Bridge, Grok/Dot Native, Bot Workers & Chrome Extension
- **Execution Wave**: **Wave 1** (exports `isUsingIsolatedTestHome()` from `src/main/bot-bridge/native-host.ts` consumed by Seat 11, and emits `bot:stream` events consumed by Seat 03 `web/server.ts`)
- **Dependencies**:
  - **Outbound to Seat 03**: `bot:stream` event payload contract (`INTERFACE_CONTRACTS.md §4.11`)
  - **Outbound to Seat 11**: `isUsingIsolatedTestHome()` in `src/main/bot-bridge/native-host.ts` (`INTERFACE_CONTRACTS.md §4.6`)

---

## 2. Assigned Audit Findings

| Canonical ID | Summary | Exact File Paths, Symbols & Line Ranges | Verified Root Cause |
|---|---|---|---|
| `CAT1-08` | `bot:stream` emitter shape vs `web/server.ts` coalescing | `src/main/bot-bridge/grok-bot-native.ts` (`processRows`:1761–1768) | `grok-bot-native.ts:1762–1768` emits `emitStream({ kind: 'delta', text: delta, messageId: id, ... })` using `payload.text`, whereas Seat 03's `web/server.ts` coalescing checked `payload.delta`. Seat 10 standardizes/documents `{ kind: 'delta' \| 'chunk', botId, messageId, text?, delta? }` while preserving `text` (and optionally `delta` parity if needed) per `INTERFACE_CONTRACTS.md §4.11`. |
| `CAT1-09` | Grok Group `watch()` drops member replies by `agentId` & drops `toAgent`/`fromAgent`/`agent-message` | `src/main/bot-bridge/grok-bot-native.ts` (`primeCursor`:1660–1661, 1673–1674; `processRows`:1698–1703, 1737–1738) | In group conversations, Grok Bot emits replies from sub-agents/member agents with their own `agentId` (`extractGrokAgentId(e)`) and inter-agent coordination entries (`toAgent`, `fromAgent`, `kind === 'agent-message'`). `primeCursor` and `processRows` filter `if (entryAgentId && entryAgentId !== agentId) continue` and `if (body.toAgent \|\| body.fromAgent \|\| body.kind === 'agent-message') continue`, silently dropping member replies and multi-agent messages in Grok Group chats. |
| `CAT1-10` | Grok `watch()` skips attachment-only entries in `primeCursor` & re-emits attachment messages every poll | `src/main/bot-bridge/grok-bot-native.ts` (`primeCursor`:1667, 1675–1677; `processRows`:1744–1746) | `primeCursor` skips entries where `!text` (`1667`, `1677`), even when the entry has file/image attachments (`extractEntryFiles(body).length > 0`), so `seenTextById` never records them. Then `processRows` at `1746` checks `if (previous === text && files.length === 0) continue`, which is ALWAYS `false` when `files.length > 0`, re-emitting the same attachment message on every poll/reconnect! |
| `CAT1-11` | Grok `primeCursor` swallows `knownIds` updates on reconnect & `wake()` is a no-op while `activeAbort` active | `src/main/bot-bridge/grok-bot-native.ts` (`primeCursor`:1668–1689, `wake`:2039–2044) | 1. On reconnect (`primed = false`), `primeCursor` checks `options.knownIds && !options.knownIds.has(id)`. `options.knownIds` is only populated once at initial `connect()` (`bot-workers.ts:361`), never updated as new messages arrive; or if `knownIds` is empty/stale, entries are either silently marked seen in `seenTextById` without emitting or re-emitted.<br>2. `wake()` (`2039–2044`) checks `if (!activeAbort) scheduleFallbackPoll()`. While a Connect stream (`activeAbort !== null`) is open (including hung/half-open streams), `wake()` is a complete no-op! |
| `CAT1-12` | `bot-workers.ts` drops incoming user echoes while `delivery === 'sending'`, skips `syncMessages`, and collides prompts within 120s | `src/main/bot-workers.ts` (`receive`:241–245, `syncMessages`:327, `connect` `onMessage`:367) | 1. `connect` `onMessage` (`367`) drops ALL incoming user messages whenever ANY message in the conversation has `delivery === 'sending'`, losing genuine external user messages or user echoes arriving before `send()` finishes persisting.<br>2. `syncMessages` (`327`) returns early whenever any message has `delivery === 'sending'`.<br>3. `receive` (`241–245`) matches unlinked user messages purely by `Math.abs(row.createdAt - message.createdAt) < 120000 && row.text.trim() === message.text.trim()`, causing two identical prompts sent within 2 minutes (or queued retries) to collide onto the wrong local message. |
| `CAT1-13` | Chrome Extension polling stops permanently on transient error | `src/main/bot-bridge/chrome-transport.ts` (`watch`:420–480, lines 461–465); `src/main/bot-bridge/client.ts` (`watch`:384–390, 450–452) | In `chrome-transport.ts:461–464` and `client.ts:384–386`, any transient `catch` error in `poll()` calls `options.onError?.(err)` / `onLost()` and **`return`s without calling `schedule(...)`**, permanently killing extension polling until the user manually restarts or refreshes. |
| `CAT5-03` | Bot-bridge bloat & duplication | `src/main/bot-bridge/electron-host.ts` (2,830 LOC), `grok-bot-native.ts` (2,080 LOC) vs `dot-native.ts` (1,716 LOC), `native-host.ts`, `resources/chrome-extension/background.js` (1,651 LOC) vs `content.js` (3,677 LOC) | Repeated session/focus/cleanup helpers in `electron-host.ts`; duplicated `watch()` backoff/polling/catchUp/auth-cache boilerplate between `grok-bot-native.ts` and `dot-native.ts`; 3 duplicate `isUsingIsolatedTestHome()` definitions (`dot-native.ts:318`, `grok-bot-native.ts:165`, `claude-code-driver.ts:100`); 330+ LOC duplicated URL/history/DOM normalization between `background.js` and `content.js`. |
| `CAT6-03` | `electron-host.ts` view/tap/subframe leaks & races | `src/main/bot-bridge/electron-host.ts` (`ensureView`:715–815, `executeInSubframes`:1041–1078, `installNetworkTap`:2099–2154, `wsUrlsById`:235, `recentTapUrls`:237) | 1. `ensureView` (`715–740`) has a check-then-create TOCTOU race: concurrent callers for the same `key` both miss `this.views.get(key)` while `getConfiguredSession()` awaits, creating two `WebContentsView`s and leaking the first.<br>2. `installNetworkTap` (`2099–2154`) lacks per-view async lock: concurrent calls race `Network.enable` / `Runtime.addBinding`, and the returned `dispose()` unconditionally turns off `window.__aexusNetStreamTapActive` / `Network.disable` safely only when `taps.size === 0`—except failed `installNetworkTap` mid-await leaves `debuggerAttached`/`networkEnabled` orphaned.<br>3. `executeInSubframes` (`1064–1069`) creates `setTimeout(..., 6000)` in `Promise.race` and never calls `clearTimeout` when `frame.executeJavaScript` resolves fast.<br>4. `wsUrlsById` and `recentTapUrls` (`1715, 1723, 1875`) grow unboundedly when requests abort or error without `loadingFinished`/`loadingFailed`. |
| `CAT6-04` | `grok-bot-native.ts` & `dot-native.ts` `AbortSignal` leaks, `cursorTooOld` retry bug, `'bot:dots'` collision | `src/main/bot-bridge/grok-bot-native.ts` (`cursorTooOld`:1879–1957, 2013–2036; `addEventListener`:315, 2068); `src/main/bot-bridge/dot-native.ts` (`viewKey = 'bot:dots'`:1550; `addEventListener`:1704) | 1. `grok-bot-native.ts:315, 2068` and `dot-native.ts:1704` register `options.signal.addEventListener('abort', ..., { once: true })` and never call `removeEventListener` on normal `cleanup()`/`finally`, retaining closures on long-lived caller `AbortSignal`s.<br>2. `grok-bot-native.ts:1914–1917` sets `cursorTooOld = true` and calls `controller.abort()`; in the `fetchFn` path, `reader.read()` throws `AbortError`, jumping to `catch` (`2014–2036`) which ignores `cursorTooOld` and never resets `cursor = 0` before reconnecting.<br>3. `dot-native.ts:1550` hardcodes `const viewKey = 'bot:dots'` across all Dot bot instances, causing multiple Dot bots to overwrite/navigate each other's view and close each other's WebSockets. |
| `CAT6-05` | `bot-workers.ts` `bot.stop` reply wipe & `watches` sync `onClose` race | `src/main/bot-workers.ts` (`connect`:362–395, `bot.stop`:623–645) | 1. `bot.stop` (`636–640`) looks for the trailing user/sender message with `delivery === 'accepted' \|\| 'sending'` and sets `stoppedAt`, and lines `631–641` re-save `all` via `saveMessages(group.id, all, all.at(-1)!)` which can overwrite concurrent incoming assistant messages read before `await remoteStop(...)` (`627`).<br>2. `connect()` (`370–375`) fires `onLost` callback (`watches.get(id)?.close(); watches.delete(id)`) synchronously/asynchronously even if a newer watch replaced `watches.get(id)` after `flights.run` resolved, deleting the wrong active watch! |
| `CAT6-06` | `chrome-extension/content.js` `debugTab` `TypeError` | `resources/chrome-extension/content.js`:3656 | `debugTab` calls `responseSnapshot(params.adapter \|\| {})` with 1 argument; while `domToMarkdown` defaults in JS (`readNode = domToMarkdown`), if `params.adapter` is null/malformed or `extraInspect` / `responseSnapshot` reads fields expecting normalized adapter defaults, or if `params` is undefined, it throws `TypeError` (verify/guard `params?.adapter || {}` and `responseSnapshot` null-safety across all `case 'debugTab'` paths). |

---

## 3. Disjoint File Ownership

### Writable Files (Seat 10 Only)
- `src/main/bot-bridge/*.ts` (incl. `native-host.ts`, `electron-host.ts`, `grok-bot-native.ts`, `dot-native.ts`, `chrome-transport.ts`, `client.ts`, `bot-runtime.ts`, `catalog.ts`, `composer-cache.ts`, `ext-ws-server.ts`, `provider-send.ts`, `proxy-env.ts`, `relay-protocol.ts`, `skills.ts`, `transport.ts`, plus new shared helpers e.g. `src/main/bot-bridge/watch-loop.ts`)
- `src/main/bot-workers.ts`
- `src/main/bot-management.ts`
- `resources/chrome-extension/*`
- `src/shared/bot-browser.ts`
- `src/shared/bot-management.ts`
- `src/shared/bot-skills.ts`
- `src/shared/bot-workers.ts`
- `src/shared/net-stream-tap.ts`
- `src/shared/hub-agent.ts`
- `src/shared/hub-entity.ts`
- **New regression tests**: `test/seat-10-*.mjs`

### Explicitly Forbidden Neighbor Files (DO NOT MODIFY)
- `src/main/web/server.ts` (Seat 03)
- `src/main/chats/**/*` (Seat 11 — note Seat 11 consumes `isUsingIsolatedTestHome` from Seat 10's `native-host.ts`)
- Existing test files (`test/bot-workers-core-test.mjs`, `test/grok-execution-core-test.mjs`, `test/chats-cdp-ext-test.mjs`, `test/bot-management-core-test.mjs`, `test/dot-grok-decouple-core-test.mjs`) are **read-only**.

---

## 4. Cross-Seat Interface Contracts

1. **`isUsingIsolatedTestHome()` (`INTERFACE_CONTRACTS.md §4.6`, Seat 10 → Seat 11)**:
   - Export `export function isUsingIsolatedTestHome(): boolean` from `src/main/bot-bridge/native-host.ts`.
   - Remove the duplicate local copies in `grok-bot-native.ts:165` and `dot-native.ts:318` (Seat 11 removes `claude-code-driver.ts:100`).
2. **`bot:stream` Coalescing Contract (`INTERFACE_CONTRACTS.md §4.11`, Seat 10 ↔ Seat 03)**:
   - `grok-bot-native.ts` and `bot-workers.ts` continue emitting `{ kind: 'delta' | 'chunk', botId, messageId, text, ... }` (with `text` always populated on `delta`/`chunk` events; Seat 03 coalesces both `text` and `delta`).

---

## 5. Detailed Upgrade & Refactoring Design

### 5.1 Grok Group Watch, Attachment Prime, `knownIds`, `wake()`, & `cursorTooOld` (`CAT1-09..11`, `CAT6-04`)
1. **Member Replies & Agent Messages (`CAT1-09`)**:
   - In `grok-bot-native.ts`: when watching a Grok Group (`binding.kind === 'group'` or configured member set), allow entries whose `agentId` belongs to the watched group/thread (pass `allowedAgentIds?: Set<string>` or accept any non-empty `entryAgentId` belonging to the group conversation), and do NOT unconditionally drop `body.toAgent` / `body.fromAgent` / `body.kind === 'agent-message'` when they represent visible group replies (preserve `authorAgentId`, `authorName`, `toAgent`, `fromAgent` metadata for `bot-workers.ts`).
2. **Attachment-Only Entries (`CAT1-10`)**:
   - Extract `seenKeyById: Map<string, string>` storing `digest([text, ...files.map(f => f.remotePath || f.id)])` instead of raw `text` alone.
   - In `primeCursor`: include entries where `text || files.length > 0`, storing the same digest in `seenKeyById` for known IDs.
   - In `processRows`: compare `seenKeyById.get(id) === entrySig` instead of `previous === text && files.length === 0`.
3. **Reconnect `knownIds` & `wake()` (`CAT1-11`)**:
   - Maintain a mutable `knownIdSet` initialized from `options.knownIds` and updated whenever `processRows` emits or primes an entry, so reconnects never replay already-delivered messages or swallow unemitted entries.
   - In `wake()`: trigger `scheduleFallbackPoll()` (with a short rapid-poll window) even when `activeAbort` is active, so a stalled Connect stream never delays reply delivery.
4. **`cursorTooOld` & `AbortSignal` Leaks (`CAT6-04`)**:
   - In `grok-bot-native.ts`: when `cursorTooOld` is true, handle `isAbort && cursorTooOld` explicitly in `catch`: reset `cursor = 0`, `primed = false`, clear `streamFailures`, and call `scheduleReconnect(250)` immediately.
   - Call `options.signal?.removeEventListener('abort', cleanup)` inside `cleanup()` in both `grok-bot-native.ts` (`315`, `2068`) and `dot-native.ts` (`1704`).
   - In `dot-native.ts`: scope `viewKey` per binding (`const viewKey = \`bot:dots:${binding.id || roomId}\``) instead of global `'bot:dots'`.

### 5.2 `bot-workers.ts` Delivery Echoes, 120s Collision, `bot.stop`, & `watches` Race (`CAT1-12`, `CAT6-05`)
1. **Per-Message `sending` Tracking (`CAT1-12`)**:
   - Remove the conversation-wide `messagesReadOnly(id).some(m => m.bot?.delivery === 'sending')` gate from `connect()` `onMessage` (`367`) and `syncMessages()` (`327`).
   - Instead, match incoming user echoes by `requestId` first (`m.bot?.requestId === message.requestId`), then by `remoteId`; only suppress duplicate local echo if `matched?.bot?.delivery === 'sending'` AND `matched.bot.requestId === message.requestId` (never blocking other users' messages or unrelated prompts!).
   - Replace the 120s fuzzy text match (`241–245`) with strict correlation: require `message.requestId` match OR only match the single oldest unmatched `delivery === 'sending'` message if `candidates.length === 1` and `!row.bot?.remoteId` within a tighter window (never silently binding when `candidates.length > 1` or on already-`accepted` messages).
2. **`bot.stop` & `watches` Race (`CAT6-05`)**:
   - In `bot.stop` (`623–645`): re-read `messages(group.id)` AFTER `await remoteStop(group.bot!)` inside an exclusive per-bot write lock/queue (`flights.run('msg:' + group.id, ...)`), and update only the targeted messages' `generating` / `stoppedAt` flags without clobbering newly arrived replies.
   - In `connect()` (`370–383`): capture `let currentWatch: RemoteWatch | undefined` and in `onLost` check `if (watches.get(id) === currentWatch) { watches.delete(id); currentWatch.close() }`, preventing stale `onLost` callbacks from deleting a newer active watch.

### 5.3 Chrome Transport & `chrome-extension` (`CAT1-13`, `CAT5-03`, `CAT6-06`)
1. `chrome-transport.ts` (`461–465`) & `client.ts` (`384–390`):
   - On transient error in `poll()`, record consecutive `errorCount`, call `options.onError?.(err)` (throttled), and **reschedule** `schedule(Math.min(30_000, 2500 * 2 ** Math.min(errorCount, 4)))` while `!stopped` instead of returning permanently! Reset `errorCount = 0` on success.
2. `resources/chrome-extension/content.js` (`3656`) & `background.js`:
   - In `debugTab` (`3656`): validate `params` safely (`const adapter = params && typeof params.adapter === 'object' ? params.adapter : {}`), wrap `responseSnapshot(adapter)` defensively so missing adapter selectors never throw `TypeError`.
   - Extract shared Chrome extension normalization utilities into a small shared script loaded by both `background.js` and `content.js` (or `relay-protocol.js`), removing the 330+ LOC duplicate logic between `background.js` and `content.js`.

### 5.4 `electron-host.ts` Concurrency, Leaks & Bloat (`CAT5-03`, `CAT6-03`)
1. **`ensureView` Single-Flight Lock (`CAT6-03`)**:
   - Maintain `private readonly pendingViews = new Map<string, Promise<NativeViewHandle>>()` (single-flight per `key`) so concurrent `ensureView(key, ...)` calls await the same creation/navigation promise instead of spawning duplicate `WebContentsView`s.
2. **`installNetworkTap` Per-View Serialization & Clean Rollback (`CAT6-03`)**:
   - Serialize `installNetworkTap` / `uninstallNetworkTap` per `entry` using a promise queue; only disable `Network` / `window.__aexusNetStreamTapActive` when `entry.taps.size === 0` under the same per-view lock, and roll back `Network.disable` / `maybeReleaseDebugger` if setup fails midway.
3. **`executeInSubframes` Timer Cleanup & Map Bounds (`CAT6-03`)**:
   - Always `clearTimeout(timer)` in `finally` inside `executeInSubframes` (`1064–1069`).
   - Cap `wsUrlsById` and `recentTapUrls` (e.g., max 500 entries / TTL eviction on insert) and delete stale entries on request error/finish/abort.
4. **Shared Watch Loop & `electron-host.ts` Decomposition (`CAT5-03`)**:
   - Extract duplicated session/focus/cleanup helpers in `electron-host.ts` and extract shared backoff/catch-up/watch loop into `src/main/bot-bridge/watch-loop.ts` used by `grok-bot-native.ts` and `dot-native.ts`.

---

## 6. Verification Plan

### Existing Read-Only Verification Commands
```sh
npm run typecheck
npm run build
node test/bot-workers-core-test.mjs
node test/grok-execution-core-test.mjs
node test/chats-cdp-ext-test.mjs
node test/bot-management-core-test.mjs
node test/dot-grok-decouple-core-test.mjs
```

### New Regression Tests (`test/seat-10-*.mjs`)
Create `test/seat-10-bot-bridge-and-workers-test.mjs`:
1. `CAT1-09` / `CAT1-10` / `CAT1-11` / `CAT6-04`: Mock Grok Bot `watch()` verifies member replies (`agentId`), `agent-message` entries, attachment-only entries primed without replay, `wake()` during active stream, and `cursorTooOld` resetting `cursor = 0` after `AbortError` without leaking `AbortSignal` listeners.
2. `CAT1-12` / `CAT6-05`: `bot-workers.ts` delivers incoming messages while another message is `sending`, prevents 120s duplicate-prompt collisions, preserves concurrent replies across `bot.stop`, and guards `watches.get(id) === currentWatch` on `onClose`.
3. `CAT1-13`: `chrome-transport.ts` recovers and keeps polling after transient `botPage` errors with exponential backoff.
4. `CAT6-03` / `CAT6-04`: `ElectronNativeWebHost` concurrent `ensureView(key)` creates one view; `dot-native.ts` uses per-bot `viewKey`.
5. `CAT6-06`: `content.js` `debugTab` handles empty/missing `params.adapter` without throwing `TypeError`.
