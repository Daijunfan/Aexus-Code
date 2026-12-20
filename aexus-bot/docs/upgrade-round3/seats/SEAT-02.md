# SEAT-02: Typecheck Repair (`gemini-research.ts`) & Gemini Driver Hardening

---

## 1. Seat Identity & Wave
- **Seat**: `02`
- **Title**: Typecheck Repair (`gemini-research.ts`) & Gemini Driver Hardening
- **Execution Wave**: **Wave 1** (Independent critical build/typecheck fix; zero upstream or downstream seat dependencies.)
- **Scope Boundary**: Strictly scoped to `Aexus-Bot` (`0.58.1` on `main`). ZERO `Aexus-Code`, `Work`, or `Build` integration. Do NOT modify `js-eval.ts`, `dom-snippets.ts`, `gemini-protocol.ts`, `gemini-send.ts`, or `test/seat-22-chats-native-safety-test.mjs`.

---

## 2. Assigned Audit Findings

| Finding ID | Origin | Severity | Title | Exact Files, Symbols & Lines | Root Cause |
|---|---|---|---|---|---|
| `R3-BLD-01` | Round 2 Regression (`SEAT-22`) | **Critical** | `npm run typecheck` fails (`TS2304`) & Gemini Deep Research stop throws `ReferenceError: buildViewIife is not defined` | `src/main/chats/native/gemini-research.ts:1-20,57` | `SEAT-22` refactored `stopFn` in `runGeminiConfirmResearch` (`gemini-research.ts:57`) to call `buildViewIife(...)` without adding `import { buildViewIife } from './js-eval'`. `electron-vite build` (esbuild) masked the missing identifier, causing `npm run typecheck` to fail (`TS2304`) and aborting Deep Research stop at runtime with `ReferenceError`. |
| `R3-BLD-01` (Hardening) | Round 2 Gap (`SEAT-22`) | **Medium** | Raw template `executeInView` / `responseEvalScript` blocks in `gemini-research.ts` & `gemini-driver.ts` bypass `buildViewIife` | `src/main/chats/native/gemini-research.ts:112-125,176-204`; `src/main/chats/native/gemini-driver.ts:108,156-203,320-327,436-464,495-574,672-679` | `gemini-driver.ts:108,158-159,673` and `gemini-research.ts:112,176` still interpolate `${GEMINI_SIGNED_OUT_JS}` / `${DOM_IS_VISIBLE_SNIPPET}` / `${DOM_TO_MARKDOWN_SNIPPET}` directly into raw `` `(() => ...)()` `` strings instead of wrapping through `buildViewIife(...)` (matching sibling `gemini-send-prep.ts` & `gemini-send-stream.ts`). |

---

## 3. Disjoint File Ownership

### Writable Files (Exclusive to Seat 02)
- `src/main/chats/native/gemini-research.ts`
- `src/main/chats/native/gemini-driver.ts`
- `test/seat-r3-02-gemini-research-test.mjs` **(new)**

### Forbidden Neighbor Files & Read-Only Rules (Do NOT Modify)
- `src/main/chats/native/js-eval.ts`, `src/main/chats/native/dom-snippets.ts`, `src/main/chats/native/gemini-protocol.ts`, `src/main/chats/native/gemini-send.ts`, `src/main/chats/native/gemini-send-prep.ts`, `src/main/chats/native/gemini-send-stream.ts`, `src/main/chats/native/interactive-action.ts`
- Existing `test/seat-22-chats-native-safety-test.mjs` and `test/seat-11-chats-drivers-and-store-test.mjs` (read-only)

---

## 4. Cross-Seat Interface Contracts

### Preserved `GeminiNativeDriver` & `runGeminiConfirmResearch` Contracts
- `src/main/chats/native/gemini-research.ts` MUST preserve the exact exported signature and return shape of:
  ```ts
  export type GeminiConfirmResearchResult = {
    confirmed: boolean
    aborted?: boolean
    result?: NativeSendResult
    error?: string
  }
  export async function runGeminiConfirmResearch(ctx: {
    host: NativeWebHost
    viewKey: string
    opts: { characterId: string; sessionUrl?: string | null; signal: AbortSignal }
    callbacks: NativeSendCallbacks
    driverState: NativeDriverStreamState
  }): Promise<GeminiConfirmResearchResult>
  ```
- `src/main/chats/native/gemini-driver.ts` MUST preserve `GeminiNativeDriver` (`implements NativeProviderDriver`) and `export { createGeminiStreamGenerateParser }`.
- Every `executeInView` and `responseEvalScript` script produced by `gemini-research.ts` and `gemini-driver.ts` MUST pass `new vm.Script(script)` cleanly, contain zero unescaped `\u2028`, `\u2029`, or `</script`, and satisfy `assertSafeEvalScript` when passed to `runNativeInteractiveAction`.

---

## 5. Implementation Design & Edge-Case Handling

### 5.1 Repair `src/main/chats/native/gemini-research.ts`
1. **Add missing import** near line 13:
   ```ts
   import { buildViewIife } from './js-eval'
   ```
   This resolves `TS2304: Cannot find name 'buildViewIife'` at line 57 and fixes `stopFn` at runtime.
2. **Convert remaining raw template scripts to `buildViewIife(...)`**:
   - **Confirm click (`lines 112-125`)**: Wrap in `buildViewIife(\`() => { ... }\`)` (same return payload `{ confirmed, error?, beforeCount?, initialPlanText?, hadPanel? }`).
   - **Polling snapshot (`lines 176-204`)**: Wrap in `buildViewIife(\`() => { const isVis = ${DOM_IS_VISIBLE_SNIPPET}; ... }\`)` (static snippet interpolation inside `buildViewIife` `fnSource` matches `gemini-send-stream.ts:283-286` and `chatgpt-view-stream.ts:94-96`, so `buildViewIife` validates the full function body against `\u2028`/`\u2029`/`</script`).
   - Keep `host.executeInView<string>(viewKey, 'location.href')` at line 78 as-is (plain property read).
   - Ensure `stopFn` (`lines 49-67`) works both when `driverState.onStop` is defined AND when `driverState.onStop` is omitted (invoking `buildViewIife(..., GEMINI_STOP_BUTTON_SELECTORS)`).

### 5.2 Harden `src/main/chats/native/gemini-driver.ts`
1. **Ensure all `executeInView` and `responseEvalScript` scripts use `buildViewIife(...)`**:
   - **`checkAuth` (`line 108`)**:
     Replace `` `(() => ({ signedOut: Boolean(${GEMINI_SIGNED_OUT_JS}), url: location.href }))()` `` with:
     ```ts
     buildViewIife(`() => ({ signedOut: Boolean(${GEMINI_SIGNED_OUT_JS}), url: location.href })`)
     ```
   - **`getMetaAndModels` (`lines 156-203`)**:
     Replace `` `(async () => { ... })()` `` with `buildViewIife(\`async () => { ... }\`)`.
   - **`getConnectors` (`lines 320-327`)**:
     Wrap `` `(() => { ... })()` `` in `buildViewIife(\`() => { ... }\`)`.
   - **`listConversations` (`lines 436-464`)**:
     Wrap `` `(async () => { ... })()` `` in `buildViewIife(\`async () => { ... }\`)`.
   - **`readConversation` (`lines 495-574`)**:
     Wrap `` `(async () => { ... })()` `` in `buildViewIife(\`async () => { ... }\`)`.
   - **`triggerInteractiveAction` (`lines 672-679`)**:
     Wrap `responseEvalScript` in `buildViewIife(\`() => { ... }\`)` (note: `buildViewIife` returns `(() => { ... })()`, which satisfies `assertSafeEvalScript`'s parenthesized-IIFE check in `js-eval.ts:79-122`, matching `grok-view-scripts.ts:49`).
2. **Double-check `js-eval.ts` `buildViewIife` contract**:
   - Do NOT pass JS function/IIFE code strings (`GEMINI_SIGNED_OUT_JS`, `DOM_IS_VISIBLE_SNIPPET`, `DOM_TO_MARKDOWN_SNIPPET`) as data arguments to `buildViewIife(..., arg)`, because `serializeJsArg` serializes arguments as JSON data strings. They are static module constants from `gemini-protocol.ts` and `dom-snippets.ts`, so embedding them inside `buildViewIife`'s static `fnSource` (and passing any dynamic strings/selectors/limits as `...args`) is the exact pattern used across `gemini-send-prep.ts` and `gemini-send-stream.ts`.
   - Keep `safeJsInt(opts?.offset, 0, 0, 100_000)` and `safeJsInt(opts?.limit, 40, 1, 200)` at lines 468–469 unchanged.

---

## 6. Verification & New Regression Test Specification

1. **Existing Typecheck, Build & Native Safety Suites**:
   ```sh
   npm run typecheck
   npm run build
   node test/seat-22-chats-native-safety-test.mjs
   node test/seat-11-chats-drivers-and-store-test.mjs
   ```
   - `npm run typecheck` MUST exit `0` with zero `TS2304` or other errors.
2. **New Regression Suite (`test/seat-r3-02-gemini-research-test.mjs`)**:
   - Run with isolated temp `AEXUS_BOT_HOME` (cleaned in `finally`), esbuild-bundling `src/main/chats/native/gemini-research.ts` and `src/main/chats/native/gemini-driver.ts` (mocking `NativeWebHost`, 0 real browser/model calls):
   - **Test 1 (`R3-BLD-01` `stopFn` without `driverState.onStop`)**: Call `runGeminiConfirmResearch(...)` with `driverState = { incrementActiveStreams, decrementActiveStreams, activeStops: new Map(), onMetrics }` (`onStop` intentionally `undefined`). Once `activeStops.get(characterId)` is registered, invoke `stopFn()` (and also test `opts.signal` abort path). Assert `host.executeInView` receives a valid `buildViewIife(...)` stop script containing `GEMINI_STOP_BUTTON_SELECTORS`, throws **no `ReferenceError`**, parses cleanly via `new vm.Script(script)`, and returns `{ confirmed: false, aborted: true }`.
   - **Test 2 (`runGeminiConfirmResearch` Happy-Path & `buildViewIife` Script Hygiene)**: Simulate `Start research` button click + status step + citations + incremental text chunks + quiet ticks completion; assert every script passed to `executeInView` (other than `'location.href'`) passes `new vm.Script(script)`, contains no raw `\u2028`/`\u2029`/`</script`, and returns `confirmed: true` with `researchState.stage === 'completed'` and `remoteConversationId`.
   - **Test 3 (`GeminiNativeDriver` `checkAuth` / `getMetaAndModels` / `triggerInteractiveAction`)**: Verify `checkAuth`, `getMetaAndModels`, `getConnectors`, `listConversations`, `readConversation`, and `triggerInteractiveAction` (`confirm_research` & generic action `responseEvalScript`) emit valid `buildViewIife` scripts passing `assertSafeEvalScript` / `new vm.Script`.
