# SEAT-04: Web HTTP/WS Gateway, Auth/Rate-Limit & Plugin Proxy

---

## 1. Seat Identity & Wave
- **Seat**: `04`
- **Title**: Web HTTP/WS Gateway, Auth/Rate-Limit & Plugin Proxy
- **Execution Wave**: **Wave 2** (Consumes Wave 1 `path-guard.ts` from Seat 03, `readStoreReadOnly()` from Seat 05, `authenticate()` from Seat 08; pairs with Wave 2 Seat 02 `plugins/view-server.ts` and Seat 24 `src/renderer/src/web/transport.ts`.)
- **Scope Boundary**: Strictly scoped to `Aexus-Bot` (`0.58.1` on `main`). Preserve Web gateway routes, `/api/rpc`, `/api/events`, `/api/follow`, `/api/chats-attachments/`, and plugin proxy semantics.

---

## 2. Assigned Audit Findings

| Finding ID | Origin | Severity | Title | Exact Files, Symbols & Lines | Root Cause |
|---|---|---|---|---|---|
| `R2-SEC-05` (Bearer rate-limit & IP collapse) | Round 2 High | **High** | `web/auth.ts` Bearer path lacks rate limiting & `login()` collapses proxy IPs | `src/main/web/auth.ts`:24-51 (`login`, `context`) | (1) `context()` (`L39-45`) calls `authenticate(bearer)` with zero failed-attempt rate limiting, enabling unlimited online brute-force of `control.token` / agent tokens when Web server is exposed. (2) `login()` (`L25`) keys rate-limit buckets by `req.socket.remoteAddress`, causing IP collapse and global lockout DoS behind reverse proxies (`SECURITY.md:20`). |
| `R2-SEC-05` (`x-agents-client` spoofing) | Round 2 High | **High** | `isAppAdministrator` Bearer token can spoof active browser `x-agents-client` IDs | `src/main/web/auth.ts`:41-44 | Any `Secretary` / admin Bearer token can pass `x-agents-client` targeting another active browser tab's `web-<id>`, hijacking or injecting `ui:request` / `plugin.windows` routing. |
| `CAT4-09` (minor WS coalesce edge) | Round 1 Partial | **Medium** | `web/server.ts:383` overwrites `revision: 11` with `0` on prefs-only coalesce | `src/main/web/server.ts`:367-388 | When a structural `store:changed` (`revision: 11`) coalesces with a preferences-only `store:changed` (`revision: 0`), `L383` prefers `payload.revision` (`0`), losing the higher structural revision. |
| `R2-WEB-01` (`lastEventSeq` restart reset) | Round 2 High | **High** | `web/server.ts` resets `eventSeq = 0` on server restart, breaking `sinceSeq` replay detection | `src/main/web/server.ts`:265,427-448 | Server restarts reset `eventSeq` to `0`. A reconnecting browser passing `since=50` when `baselineSeq=2` fails `sinceSeq <= baselineSeq` (or if `baselineSeq` later passes `50`, replays unrelated events from a new server epoch!). No `serverEpoch` / `bootId` is exchanged in `ready`. |
| `R2-SEC-08` (attachments & WS inbound rate) | Round 2 Medium | **Medium** | `/api/chats-attachments/` lacks regular-file/symlink check; `ws` inbound has no rate limit | `src/main/web/server.ts`:178,449 | `/api/chats-attachments/` streams files without checking `lstatSync` regular-file / non-symlink status; `ws.on('message')` (`L449`) lacks per-socket rate limiting. |
| `R2-CLN-04` (`web/server.ts` monolith) | Round 2 Net-New | **Medium** | `src/main/web/server.ts` (460 dense minified-style lines) mixes 6 concerns | `src/main/web/server.ts`:1-460 | Monolithic `startWebServer` mixes static serving, auth/cookies, plugin proxy, media/attachment streaming, `/api/rpc` idempotency, `/api/follow`, and WS coalescing/backpressure. |

---

## 3. Disjoint File Ownership

### Writable Files (Exclusive to Seat 04 — 4 existing + decomposed modules + test)
- `src/main/web/auth.ts`
- `src/main/web/plugin-bridge.ts`
- `src/main/web/server.ts`
- `src/preload/web.ts`
- `src/main/web/routes.ts` **(new — static assets, `/api/rpc`, `/api/follow`, media/attachments)**
- `src/main/web/plugin-proxy.ts` **(new — plugin HTTP/asset reverse proxy)**
- `src/main/web/ws-events.ts` **(new — WS upgrade, ring buffer, epoch, coalescing & backpressure)**
- `src/main/web/idempotency.ts` **(new — `/api/rpc` replay cache & bounds)**
- `test/seat-04-r2-web-gateway-test.mjs` **(new)**

### Forbidden Neighbor Files (Do NOT Modify)
- `src/main/index.ts`, `src/main/server.ts`, `src/main/fs/path-guard.ts` (Seat 03)
- `src/main/agent-access.ts` (Seat 08)
- `src/main/plugins/*.ts` (Seat 02)
- `src/renderer/src/web/transport.ts` (Seat 24)
- Existing `test/seat-03-security-web-test.mjs` (read-only)

---

## 4. Cross-Seat Interface Contracts

### Inbound Dependencies
1. **Seat 08 (`src/main/agent-access.ts`)**: `authenticate(bearer)` (upgraded to `timingSafeEqual` + cached `control.token`).
2. **Seat 03 (`src/main/fs/path-guard.ts`)**: `safeLstat`, `isInside` for `/api/chats-attachments/` validation.
3. **Seat 02 (`src/main/plugins/view-server.ts`, `plugins/runtime.ts`)**: Plugin view URLs and `projectPluginView`.

### Outbound Guarantees (to Seat 24 `src/renderer/src/web/transport.ts`)
1. **WebSocket `ready` & `events` Epoch Envelope (Backward-Compatible)**:
   ```ts
   // Sent immediately after WS upgrade
   { type: 'ready', seq: number, epoch: string }
   // Sent on event / batched events
   { type: 'event', channel: string, payload: unknown, seq: number, epoch: string }
   { type: 'events', events: Array<{ channel: string; payload: unknown; seq: number }>, seq: number, epoch: string }
   ```
   - `epoch` is a per-server-instance `randomUUID()` generated in `startWebServer`.
   - Upgrade query supports optional `&epoch=<string>`. If `sinceSeq > 0` AND (`urlEpoch !== undefined && urlEpoch !== serverEpoch`), the server **ignores** `sinceSeq` and sends the full baseline snapshot (`view:changed`, `management:activity`, `plugin:windows`, `store:changed { resync: true }`), preventing stale seq replay across server restarts even when `eventSeq` later exceeds the old `sinceSeq`!
   - When `urlEpoch === undefined` (legacy clients), `sinceSeq > 0` still requires `sinceSeq >= recentEvents[0].seq - 1 && sinceSeq <= baselineSeq` cleanly.
2. **Auth Error & Rate Limit Responses**:
   - `429` JSON `{ error: 'Too many authentication attempts; retry shortly' }` with `Retry-After` header.
   - `403` when Bearer token attempts to spoof an active `peers.has('web-' + client)` browser session ID.

---

## 5. Detailed Upgrade & Refactoring Design

### 5.1 Harden `src/main/web/auth.ts`
1. **Bearer Rate Limiting**:
   - Track failed Bearer auth attempts in a bounded sliding-window map (`MAX_AUTH_BUCKETS = 2048`, 60s window, max 10 failures per bucket).
   - Throw `{ status: 429 }` before calling `authenticate(bearer)` when bucket is locked out; reset bucket on valid auth.
   - Also validate `bearer.length <= 512` before hashing/comparing.
2. **Proxy-Aware Client Keying (`SECURITY.md:20`)**:
   - Add helper `rateLimitKey(req, trustProxy)`:
     - By default (`!trustProxy`), use `req.socket.remoteAddress ?? 'unknown'`.
     - When `trustProxy` is enabled (via `AEXUS_BOT_TRUST_PROXY=1` or Web config), extract the rightmost untrusted `X-Forwarded-For` IP (or `CF-Connecting-IP` / `X-Real-IP`) **plus** a coarse User-Agent hash/token-prefix bucket so one misbehaving client behind a shared proxy does not lock out all legitimate users unless the single source IP floods.
     - Cap `attempts` map size at 4,096 entries (FIFO/expired eviction) to prevent memory exhaustion under spoofed IP floods.
3. **Prevent `x-agents-client` Browser Tab Spoofing (`L41-44`)**:
   - Accept optional `isActiveBrowserClient?: (clientId: string) => boolean` callback in `createWebAuth(secure, options?)`.
   - When a Bearer request supplies `x-agents-client`:
     - Normalize `normalizedClient = raw.startsWith('web-') ? raw : 'web-' + raw`.
     - Reject with `403` (`Forbidden: cannot impersonate an active browser session`) if `isActiveBrowserClient?.(normalizedClient)` is `true`! (Non-browser CLI/automation clients should use their own `cli-*` / ephemeral ID or omit `x-agents-client`.)

### 5.2 Decompose `src/main/web/server.ts` & Fix Protocol/Security Gaps
Split the 460-line dense `web/server.ts` into 5 clean, formatted TypeScript modules (<250 LOC each):
1. **`src/main/web/idempotency.ts`**:
   - Encapsulates `/api/rpc` in-flight + completed replay cache (`TTL = 120s`, `MAX_ENTRIES = 512`) so duplicate network retries return the same result without re-executing mutations.
2. **`src/main/web/routes.ts`**:
   - Handles `/api/login`, `/api/logout`, `/api/rpc`, `/api/follow`, media/download endpoints, static asset serving, and `/api/chats-attachments/`.
   - **Attachment Hardening (`L178`)**: Before `fs.createReadStream`, inspect `safeLstat(filePath)` — reject if missing, symbolic link (`isSymbolicLink()`), or not a regular file (`!isFile()`), and verify `isInside(attachmentsRoot, filePath, { allowEqual: false, realpath: true })`.
3. **`src/main/web/plugin-proxy.ts`**:
   - Isolates plugin HTTP/asset reverse proxy forwarding from `server.ts`, preserving `grant.session.id` binding and `Origin`/`Host`/`Sec-Fetch-Site` validation.
4. **`src/main/web/ws-events.ts`**:
   - Owns `WebSocketServer`, `serverEpoch = randomUUID()`, `WS_RING_CAPACITY = 512`, `WS_COALESCE_MS = 16`, soft/hard backpressure shedding, and `pending` `ui:response` tracking.
   - **Fix `store:changed` revision coalescing (`L383`)**:
     ```ts
     const mergedRevision = Math.max(
       Number(prev.payload?.revision ?? 0),
       Number(payload?.revision ?? 0),
     )
     ```
     so a preferences-only event (`revision: 0`) never clobbers a structural `revision: 11`.
   - **Fix `ws.on('message')` rate limit (`L449`)**:
     - Track per-socket message count in a 1-second window (max 60 messages/sec); close with `1008` (`Rate limit exceeded`) on flood, and validate `answer && typeof answer === 'object' && typeof answer.id === 'string'` before accessing fields.
   - **Add `epoch` to `ready`, `event`, `events` payloads** and check `url.searchParams.get('epoch')` against `serverEpoch` on reconnect replay.
5. **`src/main/web/server.ts`**:
   - Clean composition root wiring `createWebAuth`, `routes`, `plugin-proxy`, `ws-events`, HTTP server timeouts (`headersTimeout = 15_000`, `requestTimeout = 60_000`), and `close()` lifecycle.

### 5.3 Cleanliness & Zero `readStore()` Verification
- Confirm 0 `readStore()` calls across `src/main/web/*` and `src/preload/web.ts`.
- Ensure all new files under `src/main/web/` are readable multi-line formatted TypeScript with 0 circular imports (`test/architecture-boundaries-test.mjs`).

---

## 6. Verification Plan

1. **Existing Regression Checks** (read-only):
   ```sh
   npm run typecheck
   npm run build
   npm run build:web
   node test/seat-03-security-web-test.mjs
   node test/architecture-boundaries-test.mjs
   ```
2. **New Regression Suite (`test/seat-04-r2-web-gateway-test.mjs`)**:
   - **Test 1 (`R2-SEC-05` Bearer Rate Limit & Proxy Keying)**: Send 11 invalid `Authorization: Bearer bad` requests; assert the 11th returns `429` with `Retry-After`. Verify `trustProxy` buckets distinct `X-Forwarded-For` clients independently without global lockout.
   - **Test 2 (`R2-SEC-05` `x-agents-client` Impersonation Block)**: Connect an active WebSocket browser tab with `client=tab12345678`; then send an HTTP `/api/rpc` request with admin Bearer token and `x-agents-client: tab12345678` — assert `403`. Verify distinct `x-agents-client: cli_agent_1234` succeeds.
   - **Test 3 (`R2-WEB-01` Restart `epoch` & `store:changed` Revision Coalescing)**:
     - Connect WS, note `ready.epoch` and `ready.seq`, restart Web server, reconnect with `?since=1&epoch=<oldEpoch>` — assert server sends full baseline `store:changed { resync: true }` instead of skipping replay or replaying wrong-epoch events.
     - Emit `store:changed { revision: 11, changes: ... }` followed immediately by `store:changed { revision: 0, changes: { fields: ['preferences'] } }`; assert coalesced frame carries `revision: 11`.
   - **Test 4 (`R2-SEC-08` Attachment Symlink Reject & WS Flood Limit)**: Place a symlink inside chats-attachments and request `/api/chats-attachments/...` -> assert `403`/`404`. Flood >60 WS frames in 1s -> assert socket closes with `1008`.
