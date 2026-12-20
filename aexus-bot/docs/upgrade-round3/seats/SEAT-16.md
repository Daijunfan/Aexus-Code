# SEAT-16: Bots & `HomeView` Cleanup (`noUnusedLocals`) + `seat-29` Verification

---

## 1. Seat Identity & Wave
- **Seat**: `16`
- **Title**: Bots & `HomeView` Cleanup (`noUnusedLocals`) + `seat-29` Verification
- **Execution Wave**: **Wave 2** (Depends on **Seat 01** ONLY for live full-app Desktop/Web E2E navigation in `seat-29`; `HubBotDispatcher.tsx` / `BotMessageRow.tsx` splits, `HomeView.tsx` deprecated props/import cleanup, `npm run typecheck`, `npm run build`, `npm run build:web`, `architecture-boundaries-test.mjs`, and `seat-r3-16-bots-home-split-test.mjs` run immediately in parallel with Wave 1.)
- **Wave 2 Concurrent Self-Coordination Rule**:
  1. Immediately split `HubBotDispatcher.tsx` and `BotMessageRow.tsx`, clean up `HomeView.tsx`, and run `npm run typecheck`, `npm run build`, `npm run build:web`, `node test/architecture-boundaries-test.mjs`, and `node test/seat-r3-16-bots-home-split-test.mjs`.
  2. Before running full-app `node test/seat-29-bots-channels-home-ui-test.mjs` and `--web`, verify `src/renderer/src/components/TeamViews.tsx` no longer contains `return null` (polling briefly or recording `WAITING_ON_SEAT_01` after static/build/component checks pass if Seat 01 is still finishing).
- **Scope Boundary**: Strictly scoped to `Aexus-Bot` (`0.58.1` on `main`). Zero `Aexus-Code` or `Work`/`Build` integration. Do NOT modify `src/renderer/src/app/AppHosts.tsx`, `BotChannelConversation.tsx`, `ChannelNewsCard.tsx`, or `TeamViews.tsx`.

---

## 2. Assigned Audit Findings

| Finding ID | Category & Severity | Title | Exact Files, Symbols & Lines | Root Cause |
|---|---|---|---|---|
| `R3-BLT-02` | **Bloat / Medium** | Bots components `> 700` LOC & `HomeView.tsx` retains unused deprecated props/imports | `src/renderer/src/components/HubBotDispatcher.tsx` (**732** LOC); `src/renderer/src/components/bots/BotMessageRow.tsx` (**720** LOC); `src/renderer/src/components/HomeView.tsx:6,25-26,38,40` | `HubBotDispatcher.tsx` combines dispatch/SSE streaming engine with the portal popover UI; `BotMessageRow.tsx` combines masonry `BotChannelBoardGrid` + `BotChannelPostCard` with `BotChannelMessageCard`; `HomeView.tsx` retains unused `_deprecatedStore`, `_deprecatedSessions` props (`lines 25-26,38,40`) and `Session, Store` type imports (`line 6`, governed by `tsconfig.json:13` `noUnusedLocals: true`). |
| `SEAT-29` E2E | **UI Verification / Blocked by `R3-WEB-01`** | `test/seat-29-bots-channels-home-ui-test.mjs` fails live Desktop & `--web` E2E at `e2e-harness.mjs:584` | `test/fixtures/e2e-harness.mjs:584` (`locator('.company-navigation')`) | Downstream failure caused by `TeamViews.tsx` returning `null` (owned by Seat 01). Seat 16 re-verifies `seat-29` desktop + `--web` once Seat 01 lands. |

---

## 3. Disjoint File Ownership

### Writable Files (Exclusive to Seat 16)
- `src/renderer/src/components/HubBotDispatcher.tsx` (732 -> `<= 430` LOC)
- `src/renderer/src/components/bots/hubBotDispatchEngine.ts` **(new, `<= 340` LOC)**
- `src/renderer/src/components/bots/BotMessageRow.tsx` (720 -> `<= 400` LOC)
- `src/renderer/src/components/bots/BotChannelBoardGrid.tsx` **(new, `<= 370` LOC)**
- `src/renderer/src/components/HomeView.tsx` (394 -> `<= 390` LOC)
- `test/seat-r3-16-bots-home-split-test.mjs` **(new)**

### Forbidden Neighbor Files (Do NOT Modify)
- `src/renderer/src/app/AppHosts.tsx` (reads `ComponentProps<typeof HomeView>`, strictly read-only)
- `src/renderer/src/components/TeamViews.tsx` (Seat 01)
- `src/renderer/src/components/BotChannelConversation.tsx`, `ChannelNewsCard.tsx`, `bots/{BotChannelFeedStage,BotChannelHeader,BotChannelModals,DotGrokConversation,botMessageUtils,useBotChannelFeed}.ts*`, `home/*`
- `test/seat-29-bots-channels-home-ui-test.mjs` (read-only)

---

## 4. Cross-Seat Interface Contracts

1. **`HomeView.tsx` Props Contract (`INTERFACE_CONTRACTS.md` §2)**:
   - `AppHosts.tsx:180` forwards `ComponentProps<typeof HomeView>` (`App.tsx:373-380` passes `groupUnread`, `groups`, `channels`, `view`, `act`, `children`, `underHeader` — never `store` or `sessions`).
   - `HomeView.tsx` MUST remove `_deprecatedStore`, `_deprecatedSessions` (`lines 25-26, 38, 40`) AND remove unused `Session, Store` from line 6 (`import type { StoredSession } from '../../../shared/types'`), while keeping `StoredSession` (used at `lines 202, 294, 296`) so `npm run typecheck` (`tsconfig.json:13` `noUnusedLocals: true`) passes cleanly.
2. **Preserved Public Exports**:
   - `HubBotDispatcher.tsx`: MUST continue exporting `HubAgentPresetDescriptor`, `HUB_AGENT_PRESETS`, `getCachedPostSynthesis`, `setCachedPostSynthesis`, `usePostSynthesis`, `pickRememberedHubBot`, `rememberHubBotId`, `dispatchHubAgent`, `HubBotPopoverProps`, `HubBotPopover`, and `default` (`HubBotPopover`) consumed by `src/renderer/src/chat/askBotWithContext.ts` and `src/renderer/src/components/ChannelNewsCard.tsx`.
   - `BotMessageRow.tsx`: MUST continue exporting `BotChannelPostCard`, `BotChannelBoardGrid`, `BotChannelMessageCard`, `BotMessageRow` (alias), and re-exporting `allMessageImagePaths`, `extractHeadingAndExcerpt`, `messageFileAttachments`, `messageImageDimensions`, `messageImagePaths` consumed by `BotChannelFeedStage.tsx`, `BotChannelModals.tsx`, and `useBotChannelFeed.ts`.
3. **Zero Runtime Cycles (`architecture-boundaries-test.mjs`)**:
   - `HubBotDispatcher.tsx` -> `./bots/hubBotDispatchEngine.ts` (leaf).
   - `BotMessageRow.tsx` -> `./BotChannelBoardGrid.tsx` -> `./botMessageUtils.ts` (leaf).

---

## 5. Implementation Design & Edge-Case Handling

### 5.1 Decompose `HubBotDispatcher.tsx` (732 -> ~415 LOC)
1. **`src/renderer/src/components/bots/hubBotDispatchEngine.ts` (~330 LOC, leaf)**:
   - Moves `LAST_HUB_BOT_KEY`, `HubAgentPresetDescriptor`, `HUB_AGENT_PRESETS`, the shared reactive `synthesisStore` (`getCachedPostSynthesis`, `setCachedPostSynthesis`, `usePostSynthesis`), `pickRememberedHubBot`, `rememberHubBotId`, `buildPromptForDispatch`, `extractTextFromSessionItem`, and `dispatchHubAgent` (`lines 19-332`).
   - Preserves the `hub.agent.dispatch` primary path, `session.send` + `session:delta` / `session:item` / `session:turn-end` / `session:error` fallback, and 45,000ms safety timeout without memory leaks (`off()` + `clearTimeout`).
2. **`src/renderer/src/components/HubBotDispatcher.tsx` (~415 LOC)**:
   - Retains `HubBotPopoverProps`, `HubBotPopover` (portal rendering, `useLayoutEffect` viewport clamping, `Escape` / outside `pointerdown` dismissal, presets grid, custom prompt form, empty state CTA), and `export default HubBotPopover`.
   - Re-exports all moved symbols from `./bots/hubBotDispatchEngine`.

### 5.2 Decompose `BotMessageRow.tsx` (720 -> ~370 LOC)
1. **`src/renderer/src/components/bots/BotChannelBoardGrid.tsx` (~360 LOC)**:
   - Moves `BotChannelPostCard` (`lines 38-175`) and `BotChannelBoardGrid` (`lines 181-383`), including `@tanstack/react-virtual` (`BOARD_GRID_VIRTUALIZE_THRESHOLD = 48`), `ResizeObserver` masonry `gridRowEnd` span batching, and `botMessageUtils` imports.
2. **`src/renderer/src/components/bots/BotMessageRow.tsx` (~370 LOC)**:
   - Retains `BotChannelMessageCard` (`lines 385-719`) and `export { BotChannelMessageCard as BotMessageRow }` (`line 720`), re-exports `BotChannelPostCard` and `BotChannelBoardGrid` from `./BotChannelBoardGrid`, and keeps the existing `botMessageUtils` re-exports (`lines 30-36`).
   - Preserves `useAvatarCatalog()`, `usePreferencesSlice()`, `useEmployeesMap()` (zero `useStoreSnapshot()` calls).

### 5.3 Clean Up `HomeView.tsx` (`lines 6, 25-26, 38, 40`)
1. Line 6: change `import type { Session, Store, StoredSession } from '../../../shared/types'` to `import type { StoredSession } from '../../../shared/types'`.
2. Lines 25-26 & 37-40: remove `store: _deprecatedStore,`, `sessions: _deprecatedSessions,`, and their JSDoc/prop type declarations `store?: Store` and `sessions?: Session[]`.
3. Verify `AppHosts.tsx:180` (`ComponentProps<typeof HomeView>`) and `App.tsx:373-380` compile with zero errors under `npm run typecheck` (`noUnusedLocals: true`).

---

## 6. Verification & New Regression Test Specification

### Canonical Verification Commands
```sh
npm run typecheck
npm run build
npm run build:web
node test/architecture-boundaries-test.mjs
node test/seat-r3-16-bots-home-split-test.mjs
# Wave 2 live E2E (requires Seat 01 TeamViews.tsx restored):
node test/seat-29-bots-channels-home-ui-test.mjs
node test/seat-29-bots-channels-home-ui-test.mjs --web
```

### New Regression Suite (`test/seat-r3-16-bots-home-split-test.mjs`)
1. **LOC & Cleanup Audit**:
   - Assert `HubBotDispatcher.tsx`, `hubBotDispatchEngine.ts`, `BotMessageRow.tsx`, `BotChannelBoardGrid.tsx` are each `<= 650` LOC (target `<= 600` LOC) and preserve all public exports.
   - Assert `HomeView.tsx` does NOT contain `_deprecatedStore`, `_deprecatedSessions`, `store?: Store`, `sessions?: Session[]`, or unused `Session`/`Store` imports, and contains zero `useStoreSnapshot(` calls.
2. **Component & Engine Harness**:
   - Verify `dispatchHubAgent` (`hubBotDispatchEngine.ts`) streams `session:delta` -> `session:turn-end` updates into `usePostSynthesis` reactive subscribers and cleans up listeners on completion/error.
   - Verify `BotChannelBoardGrid` virtualizes `> 48` posts (`data-virtualized="true"`) and `BotChannelMessageCard` renders cleanly in headless Chromium.
3. **Existing `seat-29` Verification**: Run `node test/seat-29-bots-channels-home-ui-test.mjs` and `--web` once `TeamViews.tsx` is restored (or record `WAITING_ON_SEAT_01` after `seat-r3-16` passes if Seat 01 is still running).
