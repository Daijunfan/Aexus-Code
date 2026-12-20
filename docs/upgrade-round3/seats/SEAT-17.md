# SEAT-17: Command Palette Split & `zh-CN.ts` Translation Parity (`R3-BLD-06`)

---

## 1. Seat Identity & Wave
- **Seat**: `17`
- **Title**: Command Palette Split & `zh-CN.ts` Translation Parity (`R3-BLD-06`)
- **Execution Wave**: **Wave 2** (Depends on **Seat 01** ONLY for live full-app Desktop/Web E2E navigation in `seat-30`; `GlobalCommandPalette.tsx` / `paletteSources.ts` splits, `zh-CN.ts` translation fix, `node test/language-coverage-test.mjs`, `npm run typecheck`, `npm run build:web`, `architecture-boundaries-test.mjs`, and `seat-r3-17-palette-i18n-test.mjs` run immediately in parallel with Wave 1.)
- **Wave 2 Concurrent Self-Coordination Rule**:
  1. Immediately split `GlobalCommandPalette.tsx` and `paletteSources.ts`, add the missing `zh-CN.ts` translation for `MessageView.tsx:608`, and run `npm run typecheck`, `npm run build:web`, `node test/architecture-boundaries-test.mjs`, `node test/language-coverage-test.mjs`, and `node test/seat-r3-17-palette-i18n-test.mjs`.
  2. Before running full-app `node test/seat-30-settings-modals-ui-test.mjs` and `--web`, verify `src/renderer/src/components/TeamViews.tsx` no longer contains `return null` (polling briefly or recording `WAITING_ON_SEAT_01` after static/build/i18n/component checks pass if Seat 01 is still finishing).
- **Scope Boundary**: Strictly scoped to `Aexus-Bot` (`0.58.1` on `main`). Zero `Aexus-Code` or `Work`/`Build` integration. Do NOT edit `src/renderer/src/components/MessageView.tsx` (strictly read-only across all 17 seats) or `TeamViews.tsx`.

---

## 2. Assigned Audit Findings

| Finding ID | Category & Severity | Title | Exact Files, Symbols & Lines | Root Cause |
|---|---|---|---|---|
| `R3-BLD-06` | **Build / Medium** | `test/language-coverage-test.mjs:12` fails on post-`HEAD` `MessageView.tsx:608` missing from `zh-CN.ts` | `src/renderer/src/i18n/zh-CN.ts`; `src/renderer/src/components/MessageView.tsx:608` (read-only) | `MessageView.tsx:608` wraps `"Talk privately with an AI employee, collaborate in a group, follow Bot channels, or chat with OpenAI Dot & Grok Cloud Bots."` in `uiText(...)`, but that key is absent from `src/renderer/src/i18n/zh-CN.ts` (which only has older variants on lines `4544`, `4767`, `4832`). |
| `R3-BLT-02` | **Bloat / Medium** | Command Palette modules remain `> 700` LOC | `src/renderer/src/components/GlobalCommandPalette.tsx` (**713** LOC); `src/renderer/src/components/command-palette/paletteSources.ts` (**729** LOC) | `GlobalCommandPalette.tsx` mixes keyboard/IME/theme-preview/exit-animation lifecycle hooks with dialog JSX; `paletteSources.ts` mixes URL extraction + `hub.search` fallback adapters with people/channel, hub-hit, and command/theme builders. |

---

## 3. Disjoint File Ownership

### Writable Files (Exclusive to Seat 17)
- `src/renderer/src/components/GlobalCommandPalette.tsx` (713 -> `<= 480` LOC)
- `src/renderer/src/components/command-palette/usePaletteKeyboardAndPreview.ts` **(new, `<= 270` LOC)**
- `src/renderer/src/components/command-palette/paletteSources.ts` (729 -> `<= 300` LOC)
- `src/renderer/src/components/command-palette/paletteHubSearch.ts` **(new, `<= 230` LOC)**
- `src/renderer/src/components/command-palette/paletteCommandItems.ts` **(new, `<= 290` LOC)**
- `src/renderer/src/i18n/zh-CN.ts`
- `test/seat-r3-17-palette-i18n-test.mjs` **(new)**

### Forbidden Neighbor Files (Do NOT Modify)
- `src/renderer/src/components/MessageView.tsx` (strictly read-only across all 17 seats)
- `src/renderer/src/components/command-palette/{PaletteResultRow.tsx,paletteScoring.ts}`
- `src/renderer/src/components/home/HomeOverlays.tsx`, `src/renderer/src/office/HomeHeroSection.tsx`
- `src/renderer/src/components/TeamViews.tsx` (Seat 01)
- `test/language-coverage-test.mjs` & `test/seat-30-settings-modals-ui-test.mjs` (read-only)

---

## 4. Cross-Seat Interface Contracts

1. **Preserved Public Exports**:
   - `GlobalCommandPalette.tsx`: MUST continue exporting `warmCommandPaletteIndexes`, `GlobalCommandPaletteProps`, and `GlobalCommandPalette` consumed by `HomeOverlays.tsx:13,99` and `HomeHeroSection.tsx:16,258`.
   - `paletteSources.ts`: MUST continue exporting `localizeHubSubtitle`, `extractHttpUrl`, `mapPaletteScopeToHubScope`, `mapFallbackLibraryItem`, `mapFallbackMessage`, `queryHubSearchWithFallback`, `buildPeopleAndChannelItems`, `buildContextActionItems`, `buildHubSearchCommandItems`, and `buildCommandAndThemeItems`.
2. **Translation Parity Contract (`test/language-coverage-test.mjs`)**:
   - Every literal `uiText('...')` call in `src/renderer/src/**/*.{ts,tsx}` MUST have a non-empty translation key (or alias) in `src/renderer/src/i18n/zh-CN.ts` with matching `{0}`/`{1}` interpolation placeholders.
3. **Zero Runtime Cycles (`architecture-boundaries-test.mjs`)**:
   - `GlobalCommandPalette.tsx` -> `./command-palette/usePaletteKeyboardAndPreview.ts`, `./command-palette/paletteSources.ts`, `./command-palette/paletteScoring.ts`, `./command-palette/PaletteResultRow.tsx`.
   - `paletteSources.ts` -> `./paletteHubSearch.ts`, `./paletteCommandItems.ts` -> `./paletteScoring.ts`. Zero back-edges.

---

## 5. Implementation Design & Edge-Case Handling

### 5.1 Add Missing Translation in `src/renderer/src/i18n/zh-CN.ts` (`R3-BLD-06`)
1. Keeping `src/renderer/src/components/MessageView.tsx` completely untouched, add the exact missing key from `MessageView.tsx:608` to `src/renderer/src/i18n/zh-CN.ts`:
   ```ts
   "Talk privately with an AI employee, collaborate in a group, follow Bot channels, or chat with OpenAI Dot & Grok Cloud Bots.": "与 AI 员工私聊、在团队群组中协作、通过频道接收定时推送，或直接对话 OpenAI Dot 与 Grok 云端机器人。",
   ```
2. Run `node test/language-coverage-test.mjs` immediately to verify all `uiText(...)` call sites across `src/renderer/src` pass 100% with zero missing keys or placeholder mismatches.

### 5.2 Decompose `GlobalCommandPalette.tsx` (713 -> ~455 LOC)
1. **`src/renderer/src/components/command-palette/usePaletteKeyboardAndPreview.ts` (~255 LOC)**:
   - Extracts:
     - `restoreThemePreview` + live `theme:*` hover/highlight preview `useEffect` (`lines 140-152, 435-448`)
     - Mount focus-capture & cleanup + `135ms` exit-animation lifecycle `useEffect`s (`lines 191-230`)
     - `dismissPalette` and global capture-phase `keydown` handler (`lines 450-522`: `Escape`, `Tab`/`Shift+Tab` scope cycle with `scopesRef` `scrollIntoView`, `ArrowDown`/`ArrowUp`/`Ctrl+N`/`Ctrl+P`/`Home`/`End`/`Enter`, and 40ms IME post-composition guard `lastCompositionEndRef`)
     - `executeItem` wrapper (`lines 169-188`: `committedThemeRef`, `handoffShortcutsRef`, `recordMru`, `emitAmbientFeedback`).
2. **`src/renderer/src/components/GlobalCommandPalette.tsx` (~455 LOC)**:
   - Retains `warmCommandPaletteIndexes`, `GlobalCommandPaletteProps`, `GlobalCommandPalette`, `useState` / `hub.search` debounced effect (`lines 234-284`), memoized item builders, `useSelectionMotion`, `usePaletteKeyboardAndPreview` hook invocation, and dialog JSX (`lines 529-712`).

### 5.3 Decompose `paletteSources.ts` (729 -> ~275 LOC)
1. **`src/renderer/src/components/command-palette/paletteHubSearch.ts` (~220 LOC, leaf)**:
   - Moves `localizeHubSubtitle`, `extractHttpUrl`, `mapPaletteScopeToHubScope`, `mapFallbackLibraryItem`, `mapFallbackMessage`, and `queryHubSearchWithFallback` (`lines 33-215`).
2. **`src/renderer/src/components/command-palette/paletteCommandItems.ts` (~280 LOC)**:
   - Moves `buildContextActionItems` (`lines 374-394`) and `buildCommandAndThemeItems` (`lines 472-729`), importing `indexCommandItem`, `QUICK_THEMES`, and types from `./paletteScoring`.
3. **`src/renderer/src/components/command-palette/paletteSources.ts` (~275 LOC)**:
   - Retains `buildPeopleAndChannelItems` (`lines 217-372`) and `buildHubSearchCommandItems` (`lines 396-470`, importing `localizeHubSubtitle` from `./paletteHubSearch`), and re-exports all moved functions from `./paletteHubSearch` and `./paletteCommandItems`.

---

## 6. Verification & New Regression Test Specification

### Canonical Verification Commands
```sh
npm run typecheck
npm run build:web
node test/architecture-boundaries-test.mjs
node test/language-coverage-test.mjs
node test/seat-r3-17-palette-i18n-test.mjs
# Wave 2 live E2E (requires Seat 01 TeamViews.tsx restored):
node test/seat-30-settings-modals-ui-test.mjs
node test/seat-30-settings-modals-ui-test.mjs --web
```

### New Regression Suite (`test/seat-r3-17-palette-i18n-test.mjs`)
1. **LOC, Exports & i18n Audit**:
   - Assert `GlobalCommandPalette.tsx`, `usePaletteKeyboardAndPreview.ts`, `paletteSources.ts`, `paletteHubSearch.ts`, and `paletteCommandItems.ts` are each `<= 650` LOC (target `<= 600` LOC), preserve all public exports, and `architecture-boundaries-test.mjs` reports `cycles: []`.
   - Assert `zh-CN.ts` maps `"Talk privately with an AI employee, collaborate in a group, follow Bot channels, or chat with OpenAI Dot & Grok Cloud Bots."` to the exact non-empty Chinese translation and `MessageView.tsx` remains unmodified (`git diff -- src/renderer/src/components/MessageView.tsx` empty or baseline-unchanged).
2. **Palette Lifecycle & Theme Preview Regression**:
   - In headless Chromium, verify `GlobalCommandPalette`: (a) previews `document.documentElement.dataset.theme` when navigating to a `theme:*` item and restores original `dataset.theme` / `dataset.shellTheme` on `Escape`, (b) cycles `SCOPE_OPTIONS` on `Tab` / `Shift+Tab`, and (c) falls back cleanly via `queryHubSearchWithFallback` when `hub.search` is unsupported.
3. **Existing `seat-30` Verification**: Confirm `node test/seat-30-settings-modals-ui-test.mjs` and `--web` pass once `TeamViews.tsx` is restored (or record `WAITING_ON_SEAT_01` after `language-coverage-test.mjs` and `seat-r3-17` pass if Seat 01 is still running).
