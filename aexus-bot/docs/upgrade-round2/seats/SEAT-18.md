# SEAT-18: Extension Bridge WS Auth & Chrome Extension

---

## 1. Seat Identity & Wave
- **Seat**: `18`
- **Title**: Extension Bridge WS Auth & Chrome Extension
- **Execution Wave**: **Wave 2** (Coordinates handshake/protocol compatibility with `Seat 19` `bot-runtime.ts` & `relay-protocol.ts`).
- **Scope Boundary**: Strictly `Aexus-Bot` (`0.58.1` on `main`). Zero `Aexus-Code` or `Work`/`Build` cross-product integrations.

---

## 2. Assigned Audit Findings

| Finding ID | Title | Exact Files, Symbols & Lines | Root Cause |
|---|---|---|---|
| `R2-SEC-01` / `CRITICAL-01` (Critical) | Unauthenticated loopback `ExtensionBridgeServer` & no-`Origin` `hello` bypass | `src/main/bot-bridge/ext-ws-server.ts`:18, 50-67 (`attach`), 130-150 (`accept`), 175-182 (`bind`) | Any local process connecting to `127.0.0.1:19528/ext-ws` without an `Origin` header is immediately bound at L130-133 *without sending `hello` or presenting any token*; any installed Chrome extension matches `CHROME_ORIGIN` without pinning or pairing authentication. Local processes (including sandboxed agents) can hijack the peer, DoS the extension, and spoof/intercept `getCookies` & `tabOp`. |
| `R2-SEC-01` / `CRITICAL-01` (Critical) | Overly broad Chrome `manifest.json` `"https://*/*"` & plaintext `http://*` `host_permissions` | `resources/chrome-extension/manifest.json`:13-32 | `"https://*/*"` grants credentialed network/cookie access to every HTTPS site on the internet; plaintext `http://*.chatgpt.com/*`, `http://*.openai.com/*`, `http://*.google.com/*`, `http://*.grok.com/*`, `http://*.x.ai/*`, `http://*.cursor.com/*` expose provider origins to downgrade/MITM. |
| `R2-SEC-01` / `CRITICAL-01` (Critical) | `background.js` unauthenticated server trust, SSRF in `fetchImageDataUrl`, & `getCookies` exposure | `resources/chrome-extension/background.js`:96-111 (`resolveWsUrl`), 992-1068 (`fetchImageDataUrl`), 1109-1182 (`handleGetCookies`), 1295-1368 (`connectWs`) | `background.js` connects to `ws://127.0.0.1:19528/ext-ws` without authenticating the Core server (so any rogue local listener on 19528 can call `getCookies` or `fetchImageDataUrl`), and `fetchImageDataUrl` allows `http://127.0.0.1` / `http://localhost` on any port plus any `https://*` URL with `credentials: 'include'`. |
| `R2-CLN-18` (Medium) | Extension monoliths: `content.js` (3,498 LOC) & `background.js` (1,431 LOC) | `resources/chrome-extension/{content,background}.js` | Exceed 800 LOC maintainability threshold. |

---

## 3. Disjoint File Ownership

### Writable Files (Exclusive to Seat 18)
- `resources/chrome-extension/background.js`
- `resources/chrome-extension/chatgpt-research.js`
- `resources/chrome-extension/claude-account.js`
- `resources/chrome-extension/composer-options.js`
- `resources/chrome-extension/content.js`
- `resources/chrome-extension/copilot-conversation.js`
- `resources/chrome-extension/dom-to-markdown.js`
- `resources/chrome-extension/grok-documents.js`
- `resources/chrome-extension/manifest.json`
- `resources/chrome-extension/native-bots.js`
- `resources/chrome-extension/relay-protocol.json`
- `resources/chrome-extension/relay-window.html`
- `resources/chrome-extension/relay-worker.js`
- `src/main/bot-bridge/chrome-transport.ts`
- `src/main/bot-bridge/ext-ws-server.ts`
- **(new)** `resources/chrome-extension/background-ws.js` *(extracted WS pairing handshake, reconnect, RPC dispatch from `background.js`)*
- **(new)** `resources/chrome-extension/background-media-cookies.js` *(extracted hardened `fetchImageDataUrl`, `handleGetCookies`, `ALLOWED_COOKIE_DOMAINS` from `background.js`)*
- **(new)** `resources/chrome-extension/background-tabs.js` *(extracted relay window/tab lifecycle & `mainWorldInjectAndSubmit` from `background.js`)*
- **(new)** `resources/chrome-extension/content-research.js` *(extracted deep-research confirmation & plan UI helpers from `content.js`)*
- **(new)** `resources/chrome-extension/content-model-picker.js` *(extracted model/effort/tool picker DOM selectors & matching from `content.js`)*
- **(new)** `resources/chrome-extension/content-composer.js` *(extracted composer injection, surface mode, & response observer from `content.js`)*
- **(new)** `test/seat-18-extension-auth-and-split-test.mjs`

### Scoped Mock-Extension Handshake Setup (Test Harnesses Only)
- Seat 18 is explicitly authorized to update **ONLY** the WebSocket `hello` pairing handshake setup in the 4 existing mock-extension test harnesses below so they send `authProof` (computing HMAC-SHA256 using the pairing token read from `APP_HOME/chats-web/ext-bridge-token.json` or `extBridge.pairingToken` in standalone tests) while keeping **all test assertions completely intact**, ensuring `ExtensionBridgeServer` stays 100% fail-closed with zero insecure test bypasses:
  - `test/chats-cdp-ext-test.mjs` *(WS `hello` handshake setup only)*
  - `test/chats-core-test.mjs` *(WS `hello` handshake setup only)*
  - `test/dot-grok-decouple-core-test.mjs` *(WS `hello` handshake setup only)*
  - `test/seat-10-bot-bridge-and-workers-test.mjs` *(WS `hello` handshake setup only)*

### Forbidden Neighbor Files (Do NOT Modify)
- `src/main/bot-bridge/{bot-runtime,relay-protocol,client}.ts` (Seat 19), `src/main/bot-bridge/electron-host.ts` (Seat 20), `src/main/agent-process-isolation.ts` (Seat 01), and all unrelated `test/*.mjs` assertions/files.

---

## 4. Cross-Seat Interface Contracts

### Inbound Dependencies
1. **Seat 19 (`src/main/bot-bridge/bot-runtime.ts`, `relay-protocol.ts`, `client.ts`)**:
   - `bot-runtime.ts` instantiates `new ExtensionBridgeServer()` and calls `extBridge.listen(host, port, '/ext-ws')` and `extBridge.close()`.
   - `relay-protocol.ts` re-exports `relayProtocol` imported from `resources/chrome-extension/relay-protocol.json`.

### Outbound Guarantees
1. **`ExtensionBridgeServer` Public API Preserved**:
   - Constructor accepts `{ logger?, authToken?, tokenFile? }` with zero-arg defaults (`{}` -> loads/generates persistent per-install pairing token at `path.join(process.env.AEXUS_BOT_HOME || APP_HOME, 'chats-web', 'ext-bridge-token.json')` with mode `0o600`, or uses injected `authToken`).
   - Preserves `boundPort`, `connected`, `extension`, `supports()`, `attach()`, `listen()`, `rpc()`, `createTab()`, `navigateTab()`, `closeTab()`, `cleanupTabs()`, `reloadExtension()`, `setConfig()`, `openBotPage()`, `botPage()`, `tabOp()`, `fetchImageDataUrl()`, `confirmResearch()`, `getCookies()`, `close()`, and `pairingToken` getter for Core/UI pairing display.
2. **Relay Protocol Compatibility (`relay-protocol.json`)**:
   - Additive handshake fields (`authNonce`, `authProof` / `authToken`) on `hello` and `helloAck`; existing RPC methods and `tabOperations` / `botOperations` keep exact contracts.

---

## 5. Detailed Upgrade & Refactoring Design

### 5.1 Mutual Pairing Auth & Removing No-Origin Bypass (`ext-ws-server.ts`)
1. **Per-Install Pairing Secret (`src/main/bot-bridge/ext-ws-server.ts`)**:
   - On startup (`listen` / constructor), load or atomically create (`O_CREAT | O_EXCL` or `atomicJson` + `chmod 0o600`) a 32-byte hex pairing secret in `APP_HOME/chats-web/ext-bridge-token.json` (respecting `AEXUS_BOT_HOME` and optional constructor `authToken` for tests).
2. **Reject Unauthenticated Connections (`attach` & `accept`:50-67, 108-173)**:
   - Remove the unauthenticated `!origin` immediate-bind block at lines `130-133`! Every peer—whether Chrome extension (`chrome-extension://...`) or local loopback test adapter—MUST send `hello` within the `4000ms` handshake timer and authenticate before `this.bind(...)`.
   - Validate `Host` header on WS upgrade (`127.0.0.1:<port>` or `localhost:<port>`).
   - **Mutual Challenge-Response Handshake**:
     - Upon WS `open`, server generates a 32-byte random `serverNonce` and sends `{ type: 'challenge', serverNonce, protocolVersion: relayProtocol.version }`.
     - Client computes `clientProof = HMAC-SHA256(pairingToken, "client:" + serverNonce + ":" + clientNonce)` and sends `{ type: 'hello', client, version, protocolVersion, implementation, capabilities, clientNonce, authProof: clientProof }` (or backwards-compatible `authToken` checked with `crypto.timingSafeEqual` during isolated fixture tests when explicit).
     - Server verifies `clientProof` via `crypto.timingSafeEqual` on fixed 32-byte `Buffer`s; on mismatch, closes with `1008` (`CHROME_RELAY_AUTH_REQUIRED` / `'Relay authentication failed'`).
     - Server immediately replies `{ type: 'helloAck', serverProof: HMAC-SHA256(pairingToken, "server:" + clientNonce + ":" + serverNonce) }`, which the Chrome extension verifies via `crypto.subtle` before accepting **any** RPC (`getCookies`, `fetchImageDataUrl`, `botPage`, `tabOp`)!
   - Also bound `this.reloaded` set (max 64 origins) and validate `reply.id` / payload types strictly.

### 5.2 Chrome Extension Manifest & `background.js` Hardening (`manifest.json`, `background.js`)
1. **`resources/chrome-extension/manifest.json:13-32`**:
   - **Delete** `"https://*/*"` (L24) and all plaintext `http://*.google.com/*`, `http://google.com/*`, `http://*.chatgpt.com/*`, `http://*.openai.com/*`, `http://*.grok.com/*`, `http://*.x.ai/*`, `http://*.cursor.com/*` entries (L25-31)!
   - Replace with explicit HTTPS provider & known CDN image origins (`https://*.chatgpt.com/*`, `https://*.openai.com/*`, `https://*.oaistatic.com/*`, `https://*.oaiusercontent.com/*`, `https://*.grok.com/*`, `https://*.x.ai/*`, `https://*.x.com/*`, `https://*.twimg.com/*`, `https://*.google.com/*`, `https://*.googleusercontent.com/*`, `https://*.gstatic.com/*`, `https://*.claude.ai/*`, `https://*.claude.com/*`, `https://*.anthropic.com/*`, `https://*.deepseek.com/*`, `https://*.doubao.com/*`, `https://*.bytedance.com/*`, `https://*.byteimg.com/*`, `https://*.qianwen.com/*`, `https://*.qwen.ai/*`, `https://*.alicdn.com/*`, `https://*.aliyun.com/*`, `https://*.kimi.com/*`, `https://*.kimi.ai/*`, `https://*.moonshot.cn/*`).
   - Remove unnecessary `http://127.0.0.1:8766/*` / `http://localhost:8766/*` unless explicitly scoped to local test manifests (keep loopback `http://127.0.0.1:8766/*` out of default prod permissions or gated cleanly).
2. **`resources/chrome-extension/background.js` (split into `background-ws.js`, `background-media-cookies.js`, `background-tabs.js`)**:
   - **Mutual WS Auth**: Store `pairingToken` in `chrome.storage.local` (set via `setConfig` only over an already-authenticated session or extension options/message); if `pairingToken` is unset, refuse privileged RPCs (`getCookies`, `fetchImageDataUrl`, `botPage`, `tabOp`) until paired; verify `helloAck.serverProof` using `crypto.subtle.importKey('raw', ..., 'HMAC', ...)` + `crypto.subtle.verify` before transitioning `authenticated = true`.
   - **`fetchImageDataUrl` SSRF & Credential Hardening (`L992-1068`)**:
     - Reject `http://` completely (require `https:` or `blob:` inside a `managedTabIds` tab); block IP literals, `localhost`, `127.*`, `10.*`, `172.16-31.*`, `192.168.*`, `169.254.*`, `[::1]`, `[fe80::*]`.
     - Check `isAllowedImageOrigin(parsed.hostname)` against explicit provider/CDN allowlist before sending `credentials: 'include'`, and set `redirect: 'error'` (or validate redirect target without forwarding cookies to third parties).
   - **`handleGetCookies` (`L1109-1182`)**:
     - Only execute when `socket` has completed mutual `helloAck` verification; keep `ALLOWED_COOKIE_DOMAINS` strict and stop querying plaintext `http://${domain}/` cookies (`L1148`, query `https://${domain}/` and `domain` only).
   - **`chrome-transport.ts`**: Map WS close `1008` / auth failures to explicit `CHROME_RELAY_AUTH_REQUIRED` guidance without breaking `CAT1-13` reconnect backoff.

### 5.3 Extension Monolith Decomposition (`R2-CLN-18`)
1. **`background.js` (1,431 LOC)** -> loaded via `importScripts('background-tabs.js', 'background-media-cookies.js', 'background-ws.js', 'background.js')` in `relay-worker.js`:
   - `background-tabs.js` (~480 LOC), `background-media-cookies.js` (~260 LOC), `background-ws.js` (~280 LOC), `background.js` (~400 LOC).
2. **`content.js` (3,498 LOC)** -> listed in order in `manifest.json` `content_scripts[0].js`:
   - `content-research.js` (~580 LOC), `content-model-picker.js` (~640 LOC), `content-composer.js` (~640 LOC), `content.js` (~640 LOC) + existing `dom-to-markdown.js` / `copilot-conversation.js`, sharing a sealed `globalThis.__aexusContent` internal namespace cleaned up or scoped inside module closures.

---

## 6. Verification Plan

1. **Typecheck & Architecture Boundaries**:
   ```sh
   npm run typecheck
   node test/architecture-boundaries-test.mjs
   ```
2. **Updated Mock-Extension Regression Suites (All Existing Assertions Unchanged)**:
   ```sh
   node test/chats-cdp-ext-test.mjs
   node test/chats-core-test.mjs
   node test/dot-grok-decouple-core-test.mjs
   node test/seat-10-bot-bridge-and-workers-test.mjs
   ```
   *(All 4 mock-extension harnesses pass with updated `hello` `authProof` handshake setup using `APP_HOME/chats-web/ext-bridge-token.json` / `extBridge.pairingToken`, confirming `ExtensionBridgeServer` enforces fail-closed auth with zero insecure test bypasses.)*
3. **New Seat 18 Regression Suite (`test/seat-18-extension-auth-and-split-test.mjs`)**:
   - **WS Auth Rejection (`R2-SEC-01`)**:
     - Connect to `ExtensionBridgeServer` with no `Origin` and no `hello` -> verify it never binds `connected === true` and closes with `1008`.
     - Connect with wrong `authProof`/`authToken` -> verify `1008` rejection via `timingSafeEqual`.
     - Connect with valid HMAC challenge-response using the persisted `ext-bridge-token.json` (`0o600`) -> verify mutual `helloAck` succeeds and RPCs work.
   - **Manifest & Extension Static + Functional Checks**:
     - Parse `resources/chrome-extension/manifest.json`: assert `"https://*/*"` and all `http://*` provider wildcards are absent, and every file in `content_scripts[0].js` exists on disk.
     - Evaluate `background-media-cookies.js` in a mocked `chrome` harness: assert `fetchImageDataUrl` rejects `http://127.0.0.1:5151/...`, `https://169.254.169.254/...`, and unauthenticated WS `getCookies` requests; assert valid `https://chatgpt.com/...` image + authenticated `helloAck` succeeds.
     - Syntax-check (`node --check`) every `.js` file under `resources/chrome-extension/`.
