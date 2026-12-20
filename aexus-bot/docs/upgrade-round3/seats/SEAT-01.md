# SEAT-01: Renderer Top Navigation Restore (`TeamViews.tsx`)

---

## 1. Seat Identity & Wave
- **Seat**: `01`
- **Title**: Renderer Top Navigation Restore (`TeamViews.tsx`)
- **Execution Wave**: **Wave 1** (Critical renderer blocker; zero upstream dependencies. Unblocks Wave 2 Seats `12`–`17` for live full-app Desktop/Web E2E verification, including `seat-27` and `seat-29`.)
- **Scope Boundary**: Strictly scoped to `Aexus-Bot` (`0.58.1` on `main`). ZERO `Aexus-Code`, `Work`, or `Build` integration. Do NOT modify `src/shared/app-views.ts`, `src/renderer/src/App.tsx`, `src/renderer/src/components/home/HomeWorkspaceRail.tsx`, or `src/renderer/src/state/appStore.ts`.

---

## 2. Assigned Audit Findings

| Finding ID | Origin | Severity | Title | Exact Files, Symbols & Lines | Root Cause |
|---|---|---|---|---|---|
| `R3-WEB-01` | Round 2 Regression (`SEAT-24`) | **Critical** | `TeamViews.tsx` gutted to `return null`, destroying top navigation bar, sliding pill `ResizeObserver`, & `Cmd+1/2/3` shortcuts | `src/renderer/src/components/TeamViews.tsx:132-151`; `test/seat-24-appstore-and-transport-test.mjs` | During `SEAT-24`'s `useStoreSnapshot` removal, `TeamViews.tsx:132-151` replaced the entire `<nav className="company-navigation">` JSX, `.nav-active-pill` `ResizeObserver` `useLayoutEffect`, and `Cmd/Ctrl + 1/2/3` `keydown` `useEffect` with `void ...; return null;`. Consequently, `.company-navigation` never mounts in Desktop or Web shells, breaking `test/seat-27-chats-board-ui-test.mjs`, `test/seat-29-bots-channels-home-ui-test.mjs`, and `test/fixtures/e2e-harness.mjs:584` (`locator('.company-navigation')` timeout). Meanwhile, `test/seat-24-appstore-and-transport-test.mjs` checked `.company-header` (`lines 634, 749, 800`) without asserting `.company-navigation` presence, allowing the regression to slip past `seat-24`. |

---

## 3. Disjoint File Ownership

### Writable Files (Exclusive to Seat 01)
- `src/renderer/src/components/TeamViews.tsx`
- `test/seat-24-appstore-and-transport-test.mjs`

### Forbidden Neighbor Files & Read-Only Rules (Do NOT Modify)
- `src/renderer/src/App.tsx`, `src/renderer/src/app/*`, `src/renderer/src/state/appStore.ts`, `src/renderer/src/web/transport.ts`
- `src/renderer/src/components/home/HomeWorkspaceRail.tsx`, `src/renderer/src/office/HomeHeroSection.tsx`
- `src/shared/app-views.ts` (read-only; defines `APP_VIEWS`)
- `src/renderer/src/components/HomeView.tsx` (Seat 16)
- `test/seat-27-chats-board-ui-test.mjs` (Seat 12), `test/seat-29-bots-channels-home-ui-test.mjs` (read-only), `test/fixtures/e2e-harness.mjs` (read-only)

---

## 4. Cross-Seat Interface Contracts

### Frozen `TeamViews` & Navigation Contract (`INTERFACE_CONTRACTS.md` §2)
- `src/renderer/src/components/TeamViews.tsx` MUST export:
  - `isSurfaceNodeActive(el: Element | null | undefined): boolean`
  - `hasVisibleModalDialog(exclude?: Element | null): boolean`
  - `TeamViews`:
    ```tsx
    export const TeamViews = memo(function TeamViews({
      store,
      view,
      act,
      groupUnread = 0,
      channelUnread = 0,
    }: {
      store?: Store
      view: ViewState
      act: Action
      groupUnread?: number
      channelUnread?: number
    }) { ... })
    ```
- **Store / Selector Invariant**:
  - `store?: Store` MUST remain optional (callers such as `HomeWorkspaceRail.tsx:71-76` do not pass `store`).
  - `TeamViews.tsx` MUST use `usePreferencesSlice()` and `useEmployeesMap()` from `../state/appStore` (NEVER import or call `useStoreSnapshot()`).
- **Required DOM Contract** (consumed by `e2e-harness.mjs:584`, `e2e-chats-harness.mjs:182,288,336`, `seat-27:750`, `seat-29`, and Wave 2 seats `12`–`17`):
  ```tsx
  <nav
    ref={navRef}
    className="company-navigation"
    data-active-view={activeMode}
    data-pill-nav="true"
    aria-label={uiText('Main views')}
    onPointerDownCapture={(event) => handleTelegramRipplePointerDown(event, '.app-view-button')}
    onClickCapture={(event) => handleTelegramRippleClick(event, '.app-view-button')}
  >
    <span ref={pillRef} className="nav-active-pill" aria-hidden="true" />
    {APP_VIEWS.map((mode, index) => (
      <button
        key={mode.id}
        type="button"
        data-view-id={mode.id}
        className={`app-view-button ${mode.id}-view-trigger ${activeMode === mode.id ? 'active' : ''}`}
        aria-label={text}
        title={`${text} · ${modKey}${index + 1}`}
        aria-pressed={activeMode === mode.id}
        onClick={() => select(mode.id)}
      >
        ...
      </button>
    ))}
  </nav>
  ```

---

## 5. Implementation Design & Edge-Case Handling

### 5.1 Restore Full `TeamViews.tsx` (`src/renderer/src/components/TeamViews.tsx:105-151`)
1. **Remove all `void ...; return null;` stubs** at `src/renderer/src/components/TeamViews.tsx:132-150`.
2. **Preserve granular store reads already at lines 44–69**:
   - Keep `const slicePreferences = usePreferencesSlice()` (`line 44`), `const sliceEmployeesMap = useEmployeesMap()` (`line 45`), and `const preferences = store?.preferences ?? slicePreferences` (`line 46`).
   - Keep `unread` calculation (`lines 63-69`) supporting optional `store?.sessions` fallback and `sliceEmployeesMap.has(entry.employeeId)` when `store` is omitted.
3. **Header theme sync (`lines 106-130`)**:
   - Prefer `const header = navRef.current?.closest<HTMLElement>('.company-header') ?? document.querySelector<HTMLElement>('.company-header')` so `.company-header` inside the same header container is updated cleanly, and keep `'chats' | 'library' | 'messages' | 'news'` in `preferences?.viewAppearance?.[activeMode as ...]`.
4. **Restore sliding `.nav-active-pill` `ResizeObserver` `useLayoutEffect` (pre-R2 `HEAD` implementation)**:
   - Measure `const activeBtn = nav.querySelector<HTMLElement>('.app-view-button.active')`.
   - If `!activeBtn || nav.offsetWidth === 0`, set `pill.style.opacity = '0'` and return.
   - Otherwise position `pill.style.width = `${activeBtn.offsetWidth}px``, `pill.style.height = `${activeBtn.offsetHeight}px``, `pill.style.transform = `translate3d(${activeBtn.offsetLeft}px, 0, 0)``, `pill.style.opacity = '1'`.
   - Manage `pill.dataset.instant = 'true'` on initial non-animated positioning (`!animate || !pillPositionedRef.current`) and clear it on the next `requestAnimationFrame` once `pillPositionedRef.current = true`.
   - Observe `nav` and every `.app-view-button` child via `new ResizeObserver(() => updatePill(false))`, disconnecting on cleanup.
   - Dependency array: `[activeMode, language, unread, channelUnread, domainPulse.news]`.
5. **Restore `Cmd/Ctrl + 1/2/3` `keydown` `useEffect` (pre-R2 `HEAD` implementation)**:
   - Listen on `window` for `'keydown'`.
   - Ignore when `event.defaultPrevented || isImeComposing(event) || event.altKey || event.shiftKey` or `!(event.metaKey || event.ctrlKey)`.
   - Map `event.key` `'1' -> 0`, `'2' -> 1`, `'3' -> 2`; return early if `index === null || index >= APP_VIEWS.length` (safely bounds against current 1-item `APP_VIEWS` while preserving multi-tab index compatibility).
   - Guard with `if (hasVisibleModalDialog()) return` and ignore `INPUT`, `TEXTAREA`, and `isContentEditable` targets.
   - Call `event.preventDefault()`, trigger `triggerPending(mode.id)` when `['employee', 'clone', 'plugin'].includes(viewKindRef.current)`, and call `void act('view.select', { id: mode.id })`.
   - Dependency array: `[act]`.
6. **Restore `<nav className="company-navigation">` JSX**:
   - Include `<span ref={pillRef} className="nav-active-pill" aria-hidden="true" />`.
   - Inside `APP_VIEWS.map((mode, index) => ...)`, widen `const viewId: string = mode.id` before badge/pulse conditionals (`viewId === 'messages'`, `viewId === 'news'`). Because `src/shared/app-views.ts:2-4` types `APP_VIEWS` `as const` with a single `'messages'` entry, comparing `mode.id === 'news'` directly would trigger `TS2367` under `npm run typecheck`.
   - Render each `APP_VIEWS` item with `Icon`, `<span>{text}</span>`, unread badges (`<b className="nav-unread">` for `viewId === 'messages'` when `unread > 0` and `viewId === 'news'` when `channelUnread > 0`, capped at `'99+'`), and `<i className="nav-activity-dot" data-tone={pulse} aria-hidden="true" />` when `pulse` is non-null.
   - Verify `noUnusedLocals: true` (`tsconfig.json:13`) passes with zero `void` suppressions and zero `TS2367` errors.

### 5.2 Strengthen `test/seat-24-appstore-and-transport-test.mjs` Against `TeamViews` Gutting
1. **In `runUnitAndReactIsolationHarness()` (after `<App />` renders into `#app-root`)**:
   - Assert `page.locator('.company-navigation')` is visible, `data-active-view` is `'messages'`, `.nav-active-pill` is attached, and `.company-navigation [data-view-id="messages"]` has class `active`.
   - Add a `TeamViews` keyboard shortcut check in the mounted harness or E2E: confirm `Meta+1` / `Control+1` dispatches `view.select` `{ id: 'messages' }` when no modal/input is focused, and is suppressed when an `<input>` or `[aria-modal="true"]` is visible.
2. **In `runWebEpochResetE2E()` (after lines 634 & 749) and `runDesktopHiddenWindowE2E()` (after line 800)**:
   - Assert `await expect(page.locator('.company-navigation')).toBeVisible({ timeout: 20000 })` and `await expect(page.locator('.company-navigation .nav-active-pill')).toBeAttached()` so any future `TeamViews` regression fails `seat-24` immediately in both desktop and `--web` modes.
3. **Preserve existing `seat-24` checks**: Keep all `verifyStaticSourceContracts()`, `nextEventSeqOnMessage`, `useEmployeeById`/`useSessionByCardId` subscription stability, and `AppContent`/`BotChannelConversationHost`/`useLastEmployeeTemplate` 0-rerender assertions intact.

---

## 6. Verification & New Regression Test Specification

Run sequentially with isolated temporary `AEXUS_BOT_HOME`, deterministic fixtures, zero model calls, hidden desktop window (`AEXUS_BOT_HIDDEN=1`), and headless `--web`:

1. **Typecheck & Bundles**:
   ```sh
   npm run typecheck
   npm run build
   npm run build:web
   ```
   *(Note: `npm run typecheck` may report `R3-BLD-01` in `gemini-research.ts` until Seat 02 lands; confirm **0** TypeScript errors in `src/renderer/src/components/TeamViews.tsx`.)*
2. **Seat 24 Desktop & Web Suites**:
   ```sh
   node test/seat-24-appstore-and-transport-test.mjs
   node test/seat-24-appstore-and-transport-test.mjs --web
   ```
   - Must verify `.company-navigation`, `.nav-active-pill`, `[data-view-id="messages"]`, `Cmd/Ctrl+1` view selection + modal/input suppression, `AppContent` 0-rerender isolation, WebSocket epoch reset, and hidden desktop window invariants (`!w.visible && !w.focused`).
3. **Cross-Test Navigation Smoke**:
   ```sh
   node test/telegram-omni-bridge-test.mjs
   ```
   (Optionally check `seat-29` once `TeamViews.tsx` is restored; record exact exit codes.)
