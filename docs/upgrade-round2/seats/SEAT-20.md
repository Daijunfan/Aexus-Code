# SEAT-20: Electron Native WebHost, Grok-Bot-Native & Dot-Native

---

## 1. Seat Identity & Wave
- **Seat**: `20`
- **Title**: Electron Native WebHost, Grok-Bot-Native & Dot-Native
- **Execution Wave**: **Wave 2** (Depends on `Seat 19` frozen `native-host.ts` `isUsingIsolatedTestHome()` & `watch-loop.ts` / `provider-send.ts`).
- **Scope Boundary**: Strictly `Aexus-Bot` (`0.58.1` on `main`). Zero `Aexus-Code` or `Work`/`Build` cross-product integrations.

---

## 2. Assigned Audit Findings

| Finding ID | Title | Exact Files, Symbols & Lines | Root Cause |
|---|---|---|---|
| `R2-SEC-08` (Medium) | Missing `will-navigate` / `will-redirect` guards on `ElectronNativeWebHost` views & OAuth popups; raw `executeJavaScript` interpolation | `src/main/bot-bridge/electron-host.ts`:848-866 (`ensureViewSerial`), 2685-2795 (`openAuthWindow`, `configurePopupPolicy`) | `ensureViewSerial()` configures `setWindowOpenHandler`, but attaches **no `will-navigate` or `will-redirect` listener** on provider `WebContentsView`s or on `did-create-window` OAuth popups / `openAuthWindow`, permitting redirects to `file://`, `javascript:`, or loopback `http://127.0.0.1:*` (Core/plugin/ingress ports). |
| `MEDIUM-02` (Medium) | Unbounded `knownIdSet` growth in `grok-bot-native.ts` | `src/main/bot-bridge/grok-bot-native.ts`:1696, 1708 (`watch`, `rememberSeen`) | `seenTextById` and `seenKeyById` are bounded at 800 entries via `setBoundedMapEntry`, but `knownIdSet` grows indefinitely via `knownIdSet.add(id)` across long-running bot watches. |
| `CAT5-03` / `R2-CLN-20` (Medium) | Massive monoliths: `electron-host.ts` (2,853 LOC), `grok-bot-native.ts` (2,188 LOC), `dot-native.ts` (1,644 LOC) | `src/main/bot-bridge/{electron-host,grok-bot-native,dot-native}.ts` | All three exceed 1,600–2,850 LOC, mixing policy helpers, Electron view/auth management, network fetch/tap injection, binary frame codecs, and watch loops. |

---

## 3. Disjoint File Ownership

### Writable Files (Exclusive to Seat 20)
- `src/main/bot-bridge/dot-native.ts`
- `src/main/bot-bridge/electron-host.ts`
- `src/main/bot-bridge/grok-bot-native.ts`
- **(new)** `src/main/bot-bridge/electron-host-policy.ts` *(URL/navigation/OAuth popup/header/cookie/JWT validation helpers extracted from `electron-host.ts`)*
- **(new)** `src/main/bot-bridge/electron-host-fetch.ts` *(session fetch, binary fetch, stream fetch, WS in view, and network tap management extracted from `electron-host.ts`)*
- **(new)** `src/main/bot-bridge/electron-host-auth.ts` *(`getAuthStatus`, `openAuthWindow`, `getCookies`, `importCookies`, `reloadProviderViews` extracted from `electron-host.ts`)*
- **(new)** `src/main/bot-bridge/electron-host-views.ts` *(view creation, attach/detach/bounds/DOM actions, `downloadChatDocument` extracted from `electron-host.ts`)*
- **(new)** `src/main/bot-bridge/grok-bot-connect.ts` *(JWT/token store, PKCE login, `ConnectFrameDecoder`, `encodeConnectEnvelope`, `decodeGrokBotEntryBody`, author resolvers extracted from `grok-bot-native.ts`)*
- **(new)** `src/main/bot-bridge/dot-native-codec.ts` *(message/attachment/MIME normalization and local Codex session reader extracted from `dot-native.ts`)*
- **(new)** `test/seat-20-electron-host-and-native-bots-test.mjs`

### Forbidden Neighbor Files (Do NOT Modify)
- `src/main/bot-bridge/{native-host,watch-loop,provider-send,transport}.ts` (Seat 19), `src/main/bot-bridge/{ext-ws-server,chrome-transport}.ts` (Seat 18), `src/main/chats/native/*.ts` (Seats 22–23).

---

## 4. Cross-Seat Interface Contracts

### Inbound Dependencies
1. **Seat 19 (`src/main/bot-bridge/*`)**: Consumes `NativeWebHost` / `NativeViewHandle` / `isUsingIsolatedTestHome()` (`native-host.ts`), `beginVendorSendSlot` (`provider-send.ts`), `createWatchLoopController` / `setBoundedMapEntry` (`watch-loop.ts`), `BotTransport` (`transport.ts`).

### Outbound Guarantees
1. **Preserved Facade Exports (Zero Breaking Caller Changes)**:
   - `electron-host.ts` preserves `ElectronNativeWebHost` and `ElectronNativeWebHostOptions` with identical method signatures (`ensureView`, `destroyView`, `attachView`, `detachView`, `setBounds`, `navigateView`, `openAuthWindow`, `getAuthStatus`, `getCookies`, `importCookies`, `fetchInSession`, `fetchBinaryInSession`, `streamFetchInSession`, `openWebSocketInView`, `installNetworkTap`, `downloadChatDocument`, `dispose`, etc.).
   - `grok-bot-native.ts` re-exports/preserves `GrokBotNativeTransport`, `grokBotNativeTransport`, `inspectJwtClaims`, `readPersistedGrokBotSession`, `savePersistedGrokBotSession`, `clearPersistedGrokBotSession`, `readLocalGrokBotAppToken`, `startGrokBotPkceLogin`, `encodeConnectEnvelope`, `ConnectFrameDecoder`, `decodeGrokBotEntryBody`, `clearAuthCache`.
   - `dot-native.ts` re-exports/preserves `DotNativeTransport`, `dotNativeTransport`, `isDotAssistantMessage`, `isDotUserMessage`, `extractDotMessageText`, `extractDotMessageFiles`, `clearAuthCache`.
2. **Acyclic Module Graph**: Helper modules (`electron-host-{policy,fetch,auth,views}.ts`, `grok-bot-connect.ts`, `dot-native-codec.ts`) MUST form a strict DAG (`policy` -> `views`/`fetch`/`auth` -> `electron-host.ts`; `codec`/`connect` -> `dot-native.ts`/`grok-bot-native.ts`) with 0 cycles (`test/architecture-boundaries-test.mjs`).

---

## 5. Detailed Upgrade & Refactoring Design

### 5.1 `ElectronNativeWebHost` Navigation & OAuth Popup Lockdown (`R2-SEC-08`)
1. **`electron-host-policy.ts` & `electron-host-views.ts` / `electron-host-auth.ts`**:
   - Export `attachNavigationGuard(wc: Electron.WebContents, mode: 'provider' | 'oauth', providerId?: string)` and attach it to:
     1. Every provider `WebContentsView` created in `ensureViewSerial()` (`L848-866`).
     2. Every OAuth popup `BrowserWindow` created via `did-create-window` inside `configurePopupPolicy` (`L866`).
     3. The auth window `BrowserWindow` created inside `openAuthWindow()` (`L2685`).
   - Inside `attachNavigationGuard`:
     - Listen to both `will-navigate` and `will-redirect`.
     - For `mode === 'provider'`: validate target URL with `assertValidNavigationUrl(url, providerId)` (allowing only `https:` provider/auth origins, or test loopback only when `isTestLoopbackAllowed()` is true); on error, call `event.preventDefault()`!
     - For `mode === 'oauth'`: validate target URL with `isAllowedOAuthPopupUrl(url)` (allowing only known OAuth/provider HTTPS domains, explicitly rejecting `file://`, `javascript:`, `data:`, `http://127.0.0.1:*`, `http://localhost:*`, RFC1918 IPs); on mismatch, call `event.preventDefault()`!
   - Also validate `openAuthWindow()`'s `setWindowOpenHandler` to deny nested popups (or route safe HTTPS OAuth links safely) and ensure `executeJavaScript` payloads serialize dynamic parameters via `JSON.stringify(...)` rather than unescaped string interpolation.

### 5.2 Bounded `knownIdSet` in `grok-bot-native.ts` (`MEDIUM-02`)
1. **`src/main/bot-bridge/grok-bot-native.ts:1696, 1708`**:
   - Introduce `MAX_KNOWN_IDS = 2_000` and a bounded insertion-ordered helper `rememberKnownId(id: string)` (backed by `Set<string>` eviction via `const oldest = knownIdSet.values().next().value; if (oldest !== undefined) knownIdSet.delete(oldest)` whenever `knownIdSet.size >= MAX_KNOWN_IDS`, or re-inserting on touch for LRU).
   - Keep `hasKnownBaseline` semantics intact so newly discovered entries after priming still emit only when unseen, while long-running bot watches never leak unbounded memory.

### 5.3 Monolith Decomposition (`CAT5-03`, `R2-CLN-20`)
1. **`electron-host.ts` (2,853 LOC -> `<= 550 LOC` facade + 4 modules)**:
   - `electron-host-policy.ts` (~260 LOC): URL/OAuth/header/cookie/JWT helpers & `attachNavigationGuard`.
   - `electron-host-views.ts` (~620 LOC): `ensureView`, `destroyView`, `attachView`, `detachView`, `setBounds`, `navigateView`, `downloadChatDocument`, `replaceFocusedTextInView`, `pressKeyInView`, `clickInView`.
   - `electron-host-fetch.ts` (~680 LOC): `fetchInSession`, `fetchBinaryInSession`, `streamFetchInSession`, `openWebSocketInView`, `installNetworkTap`, `executeInSubframes`, bounded `wsUrlsById` & `recentTapUrls`.
   - `electron-host-auth.ts` (~580 LOC): `getCookies`, `importCookies`, `reloadProviderViews`, `getAuthStatus`, `openAuthWindow`.
   - `electron-host.ts` (~480 LOC): `ElectronNativeWebHost` class coordinating shared view/tap state and delegating to the 4 modules.
2. **`grok-bot-native.ts` (2,188 LOC -> `<= 780 LOC` + `grok-bot-connect.ts` `<= 680 LOC`)**:
   - Move JWT/PKCE session persistence, `ConnectFrameDecoder`/`encodeConnectEnvelope`, and `decodeGrokBotEntryBody`/author extractors into `grok-bot-connect.ts` (and watch/streaming helpers if needed to keep `grok-bot-native.ts` `<= 780 LOC`).
3. **`dot-native.ts` (1,644 LOC -> `<= 780 LOC` + `dot-native-codec.ts` `<= 420 LOC`)**:
   - Move message/attachment/MIME/image normalization and `readLocalCodexSession` into `dot-native-codec.ts`, leaving `DotNativeTransport` clean and focused (`<= 780 LOC`).

---

## 6. Verification Plan

1. **Typecheck, Build & Architecture Boundaries**:
   ```sh
   npm run typecheck
   npm run build
   node test/architecture-boundaries-test.mjs
   ```
2. **Existing Bot-Bridge Regression Suite (Read-Only)**:
   ```sh
   node test/seat-10-bot-bridge-and-workers-test.mjs
   ```
3. **New Seat 20 Regression Suite (`test/seat-20-electron-host-and-native-bots-test.mjs`)**:
   - **`ElectronNativeWebHost` (`R2-SEC-08`)**:
     - Test `attachNavigationGuard` (`mode: 'provider'` and `mode: 'oauth'`) against mock `WebContents` emitters: assert `will-navigate` and `will-redirect` call `preventDefault()` for `file:///etc/passwd`, `http://127.0.0.1:5151/api/rpc`, `javascript:alert(1)`, and untrusted external hosts, while permitting valid provider/OAuth URLs.
     - Verify `ElectronNativeWebHost` hidden Electron view (`AEXUS_BOT_HIDDEN=1`) prevents unauthorized `will-navigate` / `setWindowOpenHandler` redirects.
   - **`grok-bot-native.ts` (`MEDIUM-02`)**:
     - Feed `> 2,500` synthetic message IDs through `watch()` (`GrokBotNativeTransport` with mocked Connect/list responses) and verify `knownIdSet` remains bounded `<= 2,000` while preserving deduplication for active/recent entries.
   - **Export & Codec Parity**:
     - Verify all preserved exports from `dot-native.ts`, `grok-bot-native.ts`, and `electron-host.ts` (`ConnectFrameDecoder`, `encodeConnectEnvelope`, `extractDotMessageText`, `extractDotMessageFiles`, `isDotAssistantMessage`) pass round-trip unit assertions.
