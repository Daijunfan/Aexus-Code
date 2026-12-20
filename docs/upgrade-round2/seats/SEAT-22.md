# Seat 22 — Chats Native Drivers (Shared Primitives, ChatGPT & Gemini)

## 1. Seat Identity & Wave
- **Seat**: `22` (`SEAT-22`)
- **Title**: Chats Native Drivers (Shared Primitives, ChatGPT & Gemini)
- **Execution Wave**: **Wave 2** (independent of other Wave 2 seats; exports frozen JS-interpolation safety helper consumed by Seat 23; fixes baseline-failing `test/seat-11-chats-drivers-and-store-test.mjs`)
- **Dependencies**:
  - **Seat 19** (`src/main/bot-bridge/native-host.ts` `NativeWebHost`)
  - **Seat 20** (`src/main/bot-bridge/electron-host.ts` — implements `NativeWebHost.executeInView`)
  - **Outbound to Seat 23**: Safe JS literal serialization helper (`serializeJsArg` / `buildJsEval`) exported from `src/main/chats/native/dom-snippets.ts` (or `types.ts`) and hardened `DOM_IS_VISIBLE_SNIPPET` / `webview-helper.ts` primitives.

---

## 2. Assigned Audit Findings

| Canonical ID | Summary | Exact File Paths, Symbols & Line Ranges | Verified Root Cause |
|---|---|---|---|
| **Baseline Failure** (`SEAT-11`) | `test/seat-11-chats-drivers-and-store-test.mjs` crashes with `ReferenceError: getComputedStyle is not defined` | `src/main/chats/native/dom-snippets.ts:26` (`buildDomIsVisibleSnippet`), triggered by `test/seat-11-chats-drivers-and-store-test.mjs:731–735, 747–754` | `dom-snippets.ts:26` calls unqualified `const st = getComputedStyle(el);`. The read-only test evaluates `DOM_IS_VISIBLE_SNIPPET` inside `vm.runInNewContext(..., { window: { getComputedStyle: ... } })` where `getComputedStyle` exists on `window` rather than the VM global scope, throwing `ReferenceError: getComputedStyle is not defined` at line 740. |
| `R2-SEC-08` (Medium) | Unhardened `executeJavaScript` / `executeInView` string interpolation | - `src/main/chats/native/webview-helper.ts:118, 178, 860` (`${selJson}`, `${triggersJson}`, `new RegExp(${JSON.stringify(opts.hrefPattern)})`)<br>- `src/main/chats/native/chatgpt-official-view.ts:127–133, 628–660, 776–783, 1021–1025, 1147–1149` (`${attempts}`, raw `JSON.stringify` without U+2028/U+2029/script-tag escaping)<br>- `src/main/chats/native/gemini-send.ts:286–309, 654–726` (`${attempts}`, raw `JSON.stringify` interpolations)<br>- `src/main/chats/native/interactive-action.ts:231` (`responseEvalScript` validation) | 1. Numeric/loop parameters (`${attempts}` in `chatgpt-official-view.ts:660` & `gemini-send.ts:726`) and regex patterns (`opts.hrefPattern` in `webview-helper.ts:860` without `try/catch` inside the page script) are interpolated without finite-integer clamping or structured argument passing.<br>2. Direct `${JSON.stringify(str)}` inside JS template strings fails to escape `\u2028`, `\u2029`, and `</script` sequences, and pre-built raw strings (`${selJson}`, `${triggersJson}`) bypass a single auditable serialization helper.<br>3. Passing untrusted/malformed `hrefPattern` or unbounded prompts through ad-hoc template interpolation increases injection/syntax-break risk inside Electron `WebContents.executeJavaScript`. |
| `R2-BLT-01` (Cleanliness) | Native driver and helper monolith bloat (>800 LOC) | - `src/main/chats/native/gemini-send.ts` (**1,624 LOC**)<br>- `src/main/chats/native/webview-helper.ts` (**1,501 LOC**)<br>- `src/main/chats/native/chatgpt-official-view.ts` (**1,401 LOC**)<br>- `src/main/chats/native/chatgpt-protocol.ts` (**1,394 LOC**)<br>- `src/main/chats/native/chatgpt-driver.ts` (**1,155 LOC**) | Five native driver/helper files exceed 1,150–1,624 LOC, mixing DOM preparation, `@` mention/connector selection, network-tap SSE parsing, DOM polling fallback, and sidebar/model scraping in single modules. |

---

## 3. Disjoint File Ownership

### Writable Files (`Seat 22` Only — 12 Existing + New Submodules & Tests)
- `src/main/chats/native/chatgpt-driver.ts`
- `src/main/chats/native/chatgpt-official-view.ts`
- `src/main/chats/native/chatgpt-protocol.ts`
- `src/main/chats/native/dom-snippets.ts`
- `src/main/chats/native/gemini-driver.ts`
- `src/main/chats/native/gemini-protocol.ts`
- `src/main/chats/native/gemini-research.ts`
- `src/main/chats/native/gemini-send.ts`
- `src/main/chats/native/index.ts`
- `src/main/chats/native/interactive-action.ts`
- `src/main/chats/native/types.ts`
- `src/main/chats/native/webview-helper.ts`
- `(new)` Decomposed submodules under `src/main/chats/native/`:
  - `src/main/chats/native/js-eval.ts` (canonical safe JS literal serializer & IIFE argument binder)
  - `src/main/chats/native/webview-dom.ts`, `src/main/chats/native/webview-composer.ts` (split from `webview-helper.ts`)
  - `src/main/chats/native/chatgpt-view-prep.ts`, `src/main/chats/native/chatgpt-view-stream.ts` (split from `chatgpt-official-view.ts`)
  - `src/main/chats/native/chatgpt-wire-stream.ts` (split from `chatgpt-protocol.ts`)
  - `src/main/chats/native/gemini-send-prep.ts`, `src/main/chats/native/gemini-send-stream.ts` (split from `gemini-send.ts`)
- `(new)` Regression tests: `test/seat-22-chats-native-safety-test.mjs`

### Explicitly Forbidden Neighbor Files (DO NOT MODIFY)
- `src/main/chats/native/{grok,claude,claude-code,deepseek,doubao,kimi,qwen}-driver.ts` (Seat 23)
- `src/main/chats/{relay-engine,boards,store}.ts` (Seat 21)
- `src/main/bot-bridge/*.ts` (Seats 18, 19, 20)
- Existing read-only tests: `test/seat-11-chats-drivers-and-store-test.mjs`, `test/chats-native-protocol-test.mjs`, `test/chats-extended-native-protocols-test.mjs`, `test/chats-chatgpt-imported-send-test.mjs`, `test/chats-chatgpt-native-panel-test.mjs`, `test/chats-gemini-research-state-test.mjs`, `test/chats-gemini-research-recovery-test.mjs`, `test/chats-gemini-trusted-submit-test.mjs`.

---

## 4. Cross-Seat Interface Contracts

1. **Fix `test/seat-11-chats-drivers-and-store-test.mjs` via `dom-snippets.ts:26` Only**:
   - `test/seat-11-chats-drivers-and-store-test.mjs` is **read-only**. Fixing `src/main/chats/native/dom-snippets.ts:26` to resolve `getComputedStyle` safely from global or `window` makes `node test/seat-11-chats-drivers-and-store-test.mjs` pass immediately.
2. **Export Canonical JS-Eval Serialization Contract (`Seat 22 -> Seat 23`)**:
   - Export from `src/main/chats/native/dom-snippets.ts` (and/or `src/main/chats/native/js-eval.ts` re-exported from `types.ts`):
     ```ts
     export function serializeJsArg(value: unknown): string
     export function safeJsInt(value: unknown, fallback: number, min?: number, max?: number): number
     export function buildViewIife(fnSource: string, ...args: unknown[]): string
     ```
   - `serializeJsArg(value)` uses `JSON.stringify(value ?? null)` followed by escaping `\u2028` -> `\\u2028`, `\u2029` -> `\\u2029`, and `</` -> `<\\/` (preventing literal line/paragraph separators or closing tags), and returns `'undefined'` safely only when intended (never interpolating raw `undefined` into syntax holes).
   - `buildViewIife(fnSource, ...args)` wraps a static function literal with serialized arguments: `(${fnSource})(${args.map(serializeJsArg).join(', ')})` so user prompts, selectors, labels, and URLs are **only ever passed as runtime JS arguments**, never interpolated inside function bodies!
3. **Preserve `NativeDriverRegistry` & `NativeProviderDriver` Contracts**:
   - `src/main/chats/native/index.ts`, `types.ts`, `chatgpt-driver.ts`, and `gemini-driver.ts` preserve all exported signatures consumed by `RelayEngine` (Seat 21).

---

## 5. Detailed Upgrade & Refactoring Design

### 5.1 Fix `dom-snippets.ts:26` `getComputedStyle` Lookup (`Baseline Fix`)
- In `src/main/chats/native/dom-snippets.ts:26`, replace:
  ```js
  const st = getComputedStyle(el);
  ```
  with:
  ```js
  const cs = typeof getComputedStyle === 'function' ? getComputedStyle : (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function' ? window.getComputedStyle : null);
  const st = cs ? cs(el) : null;
  if (!st) return true;
  ```
  (Wait: verify exact semantics when `st` exists — in both Chromium and `test/seat-11-chats-drivers-and-store-test.mjs`, `window.getComputedStyle` is a function, so `cs` resolves cleanly and checks `display === 'none' || visibility === 'hidden' || opacity === '0' || parseFloat(st.opacity || '1') <= 0`.)

### 5.2 Harden `executeJavaScript` / `executeInView` Interpolation (`R2-SEC-08`)
1. Create `src/main/chats/native/js-eval.ts` (and re-export `serializeJsArg`, `safeJsInt`, `buildViewIife` from `dom-snippets.ts`):
   - `safeJsInt(attempts, 3, 1, 50)` enforces finite bounded integers before interpolation (eliminating raw `${attempts}` in `chatgpt-official-view.ts:660` and `gemini-send.ts:726`).
   - Refactor **all** `host.executeInView(...)` calls across `webview-helper.ts`, `chatgpt-driver.ts`, `chatgpt-official-view.ts`, `chatgpt-protocol.ts`, `gemini-driver.ts`, `gemini-research.ts`, `gemini-send.ts`, and `interactive-action.ts` to pass dynamic data (`prompt`, `selectors`, `files`, `url`, `wantModel`, `wantTools`, `hrefPattern`, `beforeCount`, `label`) via `buildViewIife((arg1, arg2, ...) => { ... }, val1, val2, ...)` or `serializeJsArg(...)` instead of interpolating `${...}` inside template strings!
   - In `webview-helper.ts:860`, pass `opts.hrefPattern ?? null` as a string argument into the IIFE and construct `new RegExp(hrefPattern)` inside `try { ... } catch { return null; }` inside the browser context, avoiding code injection via malicious `hrefPattern` strings.
   - In `webview-helper.ts:118, 178`, eliminate pre-serialized `${selJson}` / `${triggersJson}` template injections; pass `selectors` / `uploadTriggerSelectors` via `buildViewIife`.
   - Ensure `DOM_IS_VISIBLE_SNIPPET` and `DOM_TO_MARKDOWN_SNIPPET` remain static constant function expressions (no runtime user data interpolated into them).

### 5.3 Monolith Decomposition (`R2-BLT-01` — Target `<= 650–800 LOC` per File)
1. **`src/main/chats/native/webview-helper.ts` (1,501 LOC -> 3 cohesive modules `<= 550 LOC` each)**:
   - `src/main/chats/native/webview-dom.ts` (new): `waitForNativeSelector`, `snapshotNativeViewResponse`, `clickStopInNativeView`, `listConversationsFromNativeView`, `readConversationFromNativeView`, `detectNativePageBlocker`, `appendStagedNativeImages`.
   - `src/main/chats/native/webview-composer.ts` (new): `uploadAttachmentsInNativeView`, `submitPromptInNativeView`, `applyToolsInNativeView`, `selectModelInNativeView`, `discoverComposerOptionsInNativeView`, `detectInteractiveButtonsInNativeView`, `clickInteractiveButtonInNativeView`, `buildStaticToolList`.
   - `src/main/chats/native/webview-helper.ts`: `createWakeSignal`, `applySlashSelectionsToTools`, and barrel re-exports of all functions/types so zero caller imports break.
2. **`src/main/chats/native/chatgpt-official-view.ts` (1,401 LOC -> `<= 550 LOC`)**:
   - `src/main/chats/native/chatgpt-view-prep.ts` (new): input preparation script builder, `@` mention typing/confirmation, tool/model/effort selection, file staging.
   - `src/main/chats/native/chatgpt-view-stream.ts` (new): network-tap SSE handling + DOM polling fallback + `VIEW_NAVIGATED` recovery.
   - `src/main/chats/native/chatgpt-official-view.ts`: `runChatGptOfficialViewSend` coordinator.
3. **`src/main/chats/native/chatgpt-protocol.ts` (1,394 LOC -> `<= 650 LOC`) & `chatgpt-driver.ts` (1,155 LOC -> `<= 750 LOC`)**:
   - Extract `chatgpt-wire-stream.ts` (SSE fetch, sentinel fallback, turn/citation/image extraction) from `chatgpt-protocol.ts` and move conversation history/sidebar helpers from `chatgpt-driver.ts` into a cohesive helper `chatgpt-conversations.ts` (or `chatgpt-protocol.ts`), keeping `chatgpt-driver.ts <= 750 LOC`.
4. **`src/main/chats/native/gemini-send.ts` (1,624 LOC -> `<= 600 LOC`)**:
   - `src/main/chats/native/gemini-send-prep.ts` (new): account/mode/connector/chip/file DOM preparation and prompt insertion.
   - `src/main/chats/native/gemini-send-stream.ts` (new): `StreamGenerate` network-tap parsing, image staging, and DOM polling loop.
   - `src/main/chats/native/gemini-send.ts`: `runGeminiSendPrompt` coordinator.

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
node test/chats-chatgpt-imported-send-test.mjs
node test/chats-chatgpt-native-panel-test.mjs
node test/chats-gemini-research-state-test.mjs
node test/chats-gemini-research-recovery-test.mjs
node test/chats-gemini-trusted-submit-test.mjs
```

### New Regression Tests (`test/seat-22-*.mjs`)
Create `test/seat-22-chats-native-safety-test.mjs`:
1. **Baseline `dom-snippets.ts` Regression**: Evaluate `DOM_IS_VISIBLE_SNIPPET` and `buildDomIsVisibleSnippet({ minWidth: 16, minHeight: 16 })` in `vm.runInNewContext` with `{ window: { getComputedStyle } }` AND with top-level `{ getComputedStyle }` AND without `getComputedStyle` — assert zero `ReferenceError` and accurate visibility filtering.
2. **`R2-SEC-08` JS Interpolation Hardening**:
   - Test `serializeJsArg` / `buildViewIife` against hostile payloads (`prompt` containing `` ` ``, `${process.exit()}`, `</script>`, `\u2028`, `\u2029`, quotes, newlines; malformed `hrefPattern: "a/); process.exit(); //"` in `listConversationsFromNativeView`; `attempts: NaN / -1 / 999999` clamped via `safeJsInt`).
   - Run generated scripts in `vm.runInNewContext` (with mocked DOM) to assert syntactic validity and zero code execution outside string values.
3. **`R2-BLT-01` Line-Count & Export Parity**: Verify `gemini-send.ts`, `webview-helper.ts`, `chatgpt-official-view.ts`, `chatgpt-protocol.ts`, and `chatgpt-driver.ts` are each `<= 800 LOC` and preserve all exported symbols.
