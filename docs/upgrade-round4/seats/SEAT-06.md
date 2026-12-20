# Seat 06 — Chats Relay `MockExtWsClient` HMAC, `chats-core` `waitForResponse`, `relay-auth` `buildViewIife` & `seat-05` `EPIPE` (`R4-REL-03`, `R4-TST-01`, `R4-TST-02`)

- **Findings Owned**: `R4-REL-03` (**MEDIUM**), `R4-TST-01` (**HIGH**), `R4-TST-02` (**LOW-MED**)
- **Execution Mode**: Immediate 1-shot parallel execution.
- **Disjoint File Ownership**:
  - `src/main/chats/relay-auth.ts`
  - `test/e2e-chats/fixtures/mock-ext-ws.mjs`
  - `test/e2e-chats/fixtures/e2e-chats-harness.mjs`
  - `test/e2e-chats/tier4-scenarios.mjs`
  - `test/chats-core-test.mjs`
  - `test/seat-05-persistence-atomic-test.mjs`
  - `test/seat-r4-06-chats-relay-bridge-test.mjs` *(new)*
- **Read-Only Reference**: `docs/upgrade-round4/INTERFACE_CONTRACTS.md §5`, `src/main/chats/native/js-eval.ts`, `src/main/bot-bridge/ext-ws-server.ts`

---

## 1. Root Cause & Verified Locations
1. `R4-REL-03` (`src/main/chats/relay-auth.ts:89, 269`):
   - `hydratePendingDeepSeekToken` (`:89`) and `syncChromeAuthImpl` (`:269`) inject `JSON.stringify(rawUserToken)` via raw template string interpolation into `host.executeInView('deepseek:pool', script)` instead of `buildViewIife(...)`.
2. `R4-TST-01`:
   - `test/e2e-chats/fixtures/mock-ext-ws.mjs:201-225`: `_openSocket()` immediately sets `this.connected = true` and sends `{ type: 'hello', client: 'brain-chrome-extension', version: '1.0.0' }` without responding to `challenge` with HMAC `authProof`, causing `ext-ws-server.ts` to close it with `1008`. That makes `test/chats-skills-quickboard-core-test.mjs:210` fail (`Web conversation unavailable`).
   - `test/chats-core-test.mjs:212-316`: Inline mock WS `tabOp` implements `responseSnapshot` (`:274`) but lacks `waitForResponse`, falling into `default: reply(true, { ok: true })` and failing at `:343` (`error: "未收到网页响应状态。"`).
3. `R4-TST-02` (`test/seat-05-persistence-atomic-test.mjs:576-578, 646-651`):
   - Losing `lock-worker.cjs` contender prints `REJECTED:...` and exits immediately (`process.exit(2)`), racing with parent cleanup calling `r.child.stdin.write('release\n')` whenever `r.child.exitCode === null` and crashing with `Error: write EPIPE`.

---

## 2. Exact Required Changes
1. **`src/main/chats/relay-auth.ts:89, 269`**:
   - Import `buildViewIife` from `./native/js-eval` and replace both raw template scripts with:
     `buildViewIife((token: string) => { try { localStorage.setItem('userToken', token); } catch {} }, rawUserToken)`.
2. **`test/e2e-chats/fixtures/mock-ext-ws.mjs` + `e2e-chats-harness.mjs` + `tier4-scenarios.mjs`**:
   - In `MockExtWsClient` constructor, accept `authToken = null` and `tokenFile = null` (plus optional fallback `process.env.AEXUS_BOT_HOME ? path.join(process.env.AEXUS_BOT_HOME, 'chats-web', 'ext-bridge-token.json') : null`).
   - In `_openSocket()`: do NOT set `this.connected = true` or resolve `connectWaiters` on `open`. On `{ type: 'challenge', serverNonce }`, read pairing token from `authToken` or `tokenFile`, compute `clientNonce = crypto.randomBytes(16).toString('hex')` and `authProof = crypto.createHmac('sha256', token).update(\`client:\${msg.serverNonce}:\${clientNonce}\`, 'utf8').digest('hex')`, and send `{ type: 'hello', client: 'brain-chrome-extension', version: '1.0.0', clientNonce, authProof }`. Only on `{ type: 'helloAck' }` set `this.connected = true`, start heartbeat, and resolve `connectWaiters`.
   - In `test/e2e-chats/fixtures/e2e-chats-harness.mjs:117` and `test/e2e-chats/tier4-scenarios.mjs:211`: pass `tokenFile: path.join(this.home /* or h.home */, 'chats-web', 'ext-bridge-token.json')` to `new MockExtWsClient(...)`.
   - Also update the standalone self-test WS upgrade server inside `test/e2e-chats/fixtures/mock-ext-ws.mjs:860-924` so it emits `{ type: 'challenge', serverNonce }` and `{ type: 'helloAck' }` during its self-check.
3. **`test/chats-core-test.mjs:274-296`**:
   - Add `else if (op === 'waitForResponse')` computing the exact same snapshot progression as `responseSnapshot` and replying `{ ok: true, data: { revision: \`\${st.count}:\${st.polls}:\${snap.lastText.length}\`, snapshot: snap } }` (plus `singleSubmit: true` on `inspectPage` if needed).
4. **`test/seat-05-persistence-atomic-test.mjs:646-651`**:
   - Attach `r.child.stdin.on('error', () => {})` on contenders and only send `r.child.stdin.write('release\n')` when `r.line === 'ACQUIRED' && r.child.exitCode === null`; for losers, simply await `exit` if `exitCode === null`.

---

## 3. Verification
1. Write `test/seat-r4-06-chats-relay-bridge-test.mjs` verifying `MockExtWsClient` HMAC challenge/ack auth against `ExtensionBridgeServer`, DeepSeek token hydration via `buildViewIife` (including quotes/newlines/unicode line separators), and 10x stress runs of `seat-05` contender lock race with 0 `EPIPE`.
2. Run:
   ```sh
   npm run typecheck
   node test/chats-core-test.mjs
   node test/chats-skills-quickboard-core-test.mjs
   node test/seat-05-persistence-atomic-test.mjs
   node test/seat-r3-10-providers-profile-sync-test.mjs
   node test/seat-r4-06-chats-relay-bridge-test.mjs
   ```
