# Seat 23 — Chats Native Drivers (Grok, Claude & Chinese AI)

## 1. Seat Identity & Wave
- **Seat**: `23` (`SEAT-23`)
- **Title**: Chats Native Drivers (Grok, Claude & Chinese AI)
- **Execution Wave**: **Wave 2** (depends on Wave 1 `isUsingIsolatedTestHome()` from Seat 19 `bot-bridge/native-host.ts` already in place; consumes `serializeJsArg` / `buildViewIife` / `safeJsInt` from Seat 22 `dom-snippets.ts` / `js-eval.ts`)
- **Dependencies**:
  - **Seat 22** (`src/main/chats/native/{dom-snippets,js-eval,webview-helper,interactive-action,types}.ts`)
  - **Seat 19** (`src/main/bot-bridge/native-host.ts` `NativeWebHost`, `isUsingIsolatedTestHome`)
  - **Seat 21** (`src/main/chats/native/index.ts` consumer `RelayEngine` — driver class names & `NativeProviderDriver` contracts preserved)

---

## 2. Assigned Audit Findings

| Canonical ID | Summary | Exact File Paths, Symbols & Line Ranges | Verified Root Cause |
|---|---|---|---|
| `R2-BLT-01` (Cleanliness) | `grok-driver.ts` (**2,336 LOC**) missed Round 1 slimming (`<= 1,800` / `<= 800` LOC target), plus bloat in `deepseek-driver.ts` (**1,148 LOC**) and `qwen-driver.ts` (**980 LOC**) | - `src/main/chats/native/grok-driver.ts` (**2,336 LOC**)<br>- `src/main/chats/native/deepseek-driver.ts` (**1,148 LOC**)<br>- `src/main/chats/native/qwen-driver.ts` (**980 LOC**)<br>- `src/main/chats/native/claude-driver.ts` (**879 LOC**)<br>- `src/main/chats/native/kimi-driver.ts` (**875 LOC**)<br>- `src/main/chats/native/doubao-driver.ts` (**819 LOC**)<br>- `src/main/chats/native/claude-code-driver.ts` (**748 LOC**) | `grok-driver.ts` was flagged in Round 1 (`CAT5-02`: >1,800 LOC target) and left completely unsplit at 2,336 LOC, mixing REST/NDJSON stream parsing, Cloudflare challenge detection, Grok mentions/skills/connectors composer injection, image generation staging, and DOM polling fallback in a single file. `deepseek-driver.ts` (1,148 LOC) and `qwen-driver.ts` (980 LOC) similarly inline SSE parsers, auth/token resolution, and send/DOM fallbacks in single files. |
| `R2-SEC-08` (Medium) | `executeJavaScript` / `executeInView` string interpolation hardening across 7 drivers | - `src/main/chats/native/grok-driver.ts:754, 1422–1487, 1758–1886, 2043–2057, 2244`<br>- `src/main/chats/native/deepseek-driver.ts:347, 489, 829, 859–863`<br>- `src/main/chats/native/qwen-driver.ts:612` (and inline `executeInView` scripts)<br>- `src/main/chats/native/claude-driver.ts` / `claude-code-driver.ts` / `kimi-driver.ts` / `doubao-driver.ts` | Template literals inside `executeInView` interpolate strings/arrays/booleans (`prompt`, `connectors`, `nativeSkills`, `files`, `label`, `suffix`, `wantThink`, `wantSearch`, `GROK_CHALLENGE_MESSAGE`, `grokInputSelector`) directly into inline script bodies using raw `JSON.stringify(...)` rather than structured argument binding via `buildViewIife` / `serializeJsArg` (which escapes `\u2028`, `\u2029`, and `</script`). |

---

## 3. Disjoint File Ownership

### Writable Files (`Seat 23` Only — 7 Existing + New Submodules & Tests)
- `src/main/chats/native/claude-code-driver.ts`
- `src/main/chats/native/claude-driver.ts`
- `src/main/chats/native/deepseek-driver.ts`
- `src/main/chats/native/doubao-driver.ts`
- `src/main/chats/native/grok-driver.ts`
- `src/main/chats/native/kimi-driver.ts`
- `src/main/chats/native/qwen-driver.ts`
- `(new)` Decomposed submodules under `src/main/chats/native/`:
  - `src/main/chats/native/grok-protocol.ts` (challenge detection, NDJSON/SSE response parsing, citations, tool events, image staging)
  - `src/main/chats/native/grok-send.ts` (Grok `sendPrompt` DOM preparation, `@` mention/skill/connector injection, network-tap + DOM fallback)
  - `src/main/chats/native/deepseek-protocol.ts` (`extractDeepSeekSessionId`, `buildDeepSeekUrl`, `parseDeepSeekUserToken`, `createDeepSeekSseStateParser`)
  - `src/main/chats/native/qwen-protocol.ts` (`extractQwenSessionId`, `buildQwenUrl`, `parseQwenSsePayload`)
  - Optional protocol extracts (`claude-protocol.ts`, `kimi-protocol.ts`, `doubao-protocol.ts`) to bring every driver file `< 700 LOC`
- `(new)` Regression tests: `test/seat-23-grok-cn-drivers-test.mjs`

### Explicitly Forbidden Neighbor Files (DO NOT MODIFY)
- `src/main/chats/native/{index,types,interactive-action,dom-snippets,webview-helper,chatgpt-*,gemini-*}.ts` (Seat 22)
- `src/main/chats/{relay-engine,boards,store}.ts` (Seat 21)
- `src/main/bot-bridge/*.ts` (Seats 18, 19, 20)
- Existing read-only tests: `test/chats-native-protocol-test.mjs`, `test/chats-extended-native-protocols-test.mjs`, `test/chats-grok-completion-test.mjs`, `test/chats-grok-native-controls-test.mjs`, `test/chats-claude-account-test.mjs`.

---

## 4. Cross-Seat Interface Contracts

1. **Consume `serializeJsArg` / `buildViewIife` (`Seat 22 -> Seat 23`)**:
   - Import `buildViewIife`, `serializeJsArg`, and `safeJsInt` from `./js-eval` (or `./dom-snippets` per Seat 22) for all `host.executeInView(...)` script invocations across all 7 drivers.
2. **Preserve Driver & Parser Exports (`Seat 23 -> Seat 21 / Existing Tests`)**:
   - Keep `GrokNativeDriver`, `ClaudeNativeDriver`, `ClaudeCodeNativeDriver`, `DeepSeekNativeDriver`, `DoubaoNativeDriver`, `KimiNativeDriver`, and `QwenNativeDriver` exported from their existing module paths implementing `NativeProviderDriver` (`types.ts`).
   - Keep all existing named parser/URL exports re-exported from their original modules (`isCloudflareChallengeResponse` from `grok-driver.ts`; `extractDeepSeekSessionId`, `buildDeepSeekUrl`, `parseDeepSeekUserToken`, `createDeepSeekSseStateParser` from `deepseek-driver.ts`; `parseQwenSsePayload` from `qwen-driver.ts`; `parseClaudeSsePayload` from `claude-driver.ts`; `parseKimiStreamPayload` from `kimi-driver.ts`; `parseDoubaoSsePayload` from `doubao-driver.ts`).

---

## 5. Detailed Upgrade & Refactoring Design

### 5.1 Decompose `grok-driver.ts` (2,336 LOC -> `<= 700 LOC` per Module) (`R2-BLT-01`)
Split `src/main/chats/native/grok-driver.ts` cleanly along functional seams:
1. **`src/main/chats/native/grok-protocol.ts` (new, ~500 LOC)**:
   - Constants (`GROK_ORIGIN`, `GROK_REST`, `GROK_INPUT_SELECTORS`, `GROK_TURN_SELECTORS`, `DEFAULT_GROK_MODELS`, `DEFAULT_GROK_EFFORTS`, `DEFAULT_GROK_TOOLS`, `GROK_AUTH_REQUIRED_MSG`, `GROK_CHALLENGE_MESSAGE`).
   - `extractGrokConversationId`, `buildGrokUrl`, `grokHeaders`, `isCloudflareChallengeResponse` (re-exported by `grok-driver.ts`), NDJSON response frame parser, citation/tool-event normalization, and Grok image generation attachment staging.
2. **`src/main/chats/native/grok-send.ts` (new, ~750 LOC)**:
   - `runGrokSendPrompt(ctx)` encapsulating:
     - DOM preparation & challenge/auth guard (`executeInView` using `buildViewIife`)
     - `@` mention / skill / connector chip selection & suffix insertion
     - Submit + network-tap streaming + DOM fallback polling + `confirm`/`stop` coordination
3. **`src/main/chats/native/grok-driver.ts` (slimmed to `~600–700 LOC`)**:
   - `GrokNativeDriver` class retaining auth checks (`checkAuth`), `getMetaAndModels`, `getConnectors`, `getComposerOptions`, `listConversations`, `readConversation`, delegating `sendPrompt` to `runGrokSendPrompt`, `triggerInteractiveAction` to `runNativeInteractiveAction`, `stop`, and `getProtocolDiagnostics`.

### 5.2 Decompose `deepseek-driver.ts` (1,148 LOC), `qwen-driver.ts` (980 LOC) & Slim Remaining Drivers (`R2-BLT-01`)
1. **`deepseek-driver.ts` -> `deepseek-protocol.ts` + `deepseek-driver.ts` (`<= 700 LOC`)**:
   - Move `extractDeepSeekSessionId`, `buildDeepSeekUrl`, `parseDeepSeekUserToken`, `createDeepSeekSseStateParser`, and constants (`DEEPSEEK_ORIGIN`, `DEEPSEEK_API`, `DEFAULT_DEEPSEEK_MODELS`, `DEFAULT_DEEPSEEK_TOOLS`) into `deepseek-protocol.ts` (~320 LOC), re-exporting public symbols from `deepseek-driver.ts` (~750 LOC -> extract `deepseek-send.ts` if >750 LOC so every file is `<= 700 LOC`).
2. **`qwen-driver.ts` -> `qwen-protocol.ts` + `qwen-driver.ts` (`<= 700 LOC`)**:
   - Move `extractQwenSessionId`, `buildQwenUrl`, `parseQwenSsePayload`, and Qwen constants into `qwen-protocol.ts` (~290 LOC), keeping `qwen-driver.ts` `<= 690 LOC`.
3. **`claude-driver.ts` (879), `kimi-driver.ts` (875), `doubao-driver.ts` (819), `claude-code-driver.ts` (748)**:
   - Extract protocol parsers (`claude-protocol.ts`, `kimi-protocol.ts`, `doubao-protocol.ts`) so every file in `src/main/chats/native/` stays strictly `<= 700 LOC`.
   - Verify `claude-code-driver.ts` preserves `isUsingIsolatedTestHome()` import from `../../bot-bridge/native-host` and `activeStreams`/`activeStops`/`AbortSignal` invariants from Round 1.

### 5.3 `executeJavaScript` / `executeInView` Interpolation Hardening (`R2-SEC-08`)
- Audit every `host.executeInView(...)` call across all 7 drivers (`grok-driver.ts` / `grok-send.ts`, `deepseek-driver.ts`, `qwen-driver.ts`, `claude-driver.ts`, `kimi-driver.ts`, `doubao-driver.ts`, `claude-code-driver.ts`):
  - Replace inline `${JSON.stringify(...)}` interpolations inside JS template bodies with `buildViewIife((...) => { ... }, ...)` so all dynamic values (`prompt`, `finalPrompt`, `suffix`, `label`, `connectors`, `nativeSkills`, `files`, `wantModel`, `wantEffort`, `wantTools`, `wantThink`, `wantSearch`, `beforeCount`, `beforeImgCount`, selectors) pass exclusively as bound function arguments serialized with `serializeJsArg` (`\u2028`, `\u2029`, `</` escaped).
  - Ensure `responseEvalScript` passed to `runNativeInteractiveAction` in any of the 7 drivers contains zero dynamic string interpolation.
  - Ensure `isCloudflareChallengeResponse` and all driver `activeStreams` / `activeStops` / `AbortSignal` cleanup remain intact during refactoring.

---

## 6. Verification Plan

### Existing Read-Only Verification Commands
```sh
npm run typecheck
npm run build
node test/architecture-boundaries-test.mjs
node test/seat-11-chats-drivers-and-store-test.mjs
node test/chats-native-protocol-test.mjs
node test/chats-extended-native-protocols-test.mjs
node test/chats-grok-completion-test.mjs
node test/chats-grok-native-controls-test.mjs
node test/chats-claude-account-test.mjs
```

### New Regression Tests (`test/seat-23-*.mjs`)
Create `test/seat-23-grok-cn-drivers-test.mjs`:
1. **`R2-SEC-08` Driver `executeInView` Safety**:
   - Mock `NativeWebHost` capturing every script string passed to `executeInView`: drive `GrokNativeDriver.sendPrompt`, `DeepSeekNativeDriver.sendPrompt`, `QwenNativeDriver.sendPrompt`, `ClaudeNativeDriver`, `KimiNativeDriver`, `DoubaoNativeDriver` with adversarial prompts containing `` ` ``, `${globalThis}`, `</script>`, `\u2028`, `\u2029`, quotes, and special characters; verify every captured script parses cleanly via `new Function` / `vm.Script` and never embeds unescaped raw prompt text inside template syntax.
2. **`R2-BLT-01` Module Bounds & Export Parity**:
   - Assert every file among the 7 drivers and their extracted submodules is `<= 800 LOC`, and verify all backward-compatible exports (`GrokNativeDriver`, `isCloudflareChallengeResponse`, `parseDeepSeekUserToken`, `createDeepSeekSseStateParser`, `parseQwenSsePayload`, `parseClaudeSsePayload`, `parseKimiStreamPayload`, `parseDoubaoSsePayload`) work identically.
3. **Mocked Stream & Abort Regression**:
   - Verify `GrokNativeDriver`, `DeepSeekNativeDriver`, and `QwenNativeDriver` respect `AbortSignal` (`0ms` cancel, `activeStreams === 0` after error/abort) and parse realistic NDJSON/SSE frames via mocked `NativeWebHost`.
