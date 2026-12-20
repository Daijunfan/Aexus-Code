# Seat 08 — React `ErrorBoundary`, WebAI Keyboard A11y & `TeamViews` Theme Sync (`R4-UI-03`, `R4-UI-06`, `R4-UI-07`)

- **Findings Owned**: `R4-UI-03` (**MEDIUM**), `R4-UI-06` (**LOW-MED**), `R4-UI-07` (partial: `ErrorBoundary` in `main.tsx`)
- **Execution Mode**: Immediate 1-shot parallel execution.
- **Disjoint File Ownership**:
  - `src/renderer/src/main.tsx`
  - `src/renderer/src/components/ErrorBoundary.tsx` *(new)*
  - `src/renderer/src/styles/chats-subpages.css`
  - `src/renderer/src/components/TeamViews.tsx`
  - `test/seat-r4-08-a11y-theme-boundary-test.mjs` *(new)*
- **Read-Only Reference**: `docs/upgrade-round4/INTERFACE_CONTRACTS.md §6`, `src/renderer/src/app/AppPreferencesSync.tsx`, `src/renderer/src/styles/ambient-motion.css:787-802`

---

## 1. Root Cause & Verified Locations
1. `R4-UI-07` (`src/renderer/src/main.tsx:32-46`): Zero React error boundaries exist in `src/renderer/src/`, so an uncaught render error blanks the entire desktop/web window.
2. `R4-UI-03` (`src/renderer/src/styles/chats-subpages.css:2577-2590`): `.chats-view .reply-card .chats-reply-actions` and `.chats-prompt-actions` use `visibility: hidden` at rest. Plain-text WebAI reply cards have no other focusable elements, so keyboard `Tab` skips them completely and `:focus-within` is unreachable.
3. `R4-UI-06` (`src/renderer/src/components/TeamViews.tsx:115-123`): `prefDark = shellPref !== 'system' && isDarkThemeId(activeViewTheme ?? '')` forces `.company-header` dark on a light shell if `viewAppearance[activeMode]?.theme` retains a legacy dark theme ID.

---

## 2. Exact Required Changes
1. **`src/renderer/src/components/ErrorBoundary.tsx` *(new)* & `src/renderer/src/main.tsx:32-46`**:
   - Create a bilingual-friendly `ErrorBoundary` class component (`getDerivedStateFromError` + `componentDidCatch`) rendering a clean `role="alert"` fallback panel with error summary, "Try again" reset button, and "Reload" (`window.location.reload()`) button.
   - Wrap `<App />` inside `ErrorBoundary` in `src/renderer/src/main.tsx` (preserving `CollaborationProvider` and `WebGate`).
2. **`src/renderer/src/styles/chats-subpages.css:2577-2590`**:
   - Replace `visibility: hidden` + `visibility` transition with `visibility: visible; opacity: 0; pointer-events: none; transition: opacity 120ms ease;` at rest, and `opacity: 1; pointer-events: auto;` on `:hover` / `:focus-within` (matching `ambient-motion.css:787-802` so keyboard `Tab` reaches the buttons!).
3. **`src/renderer/src/components/TeamViews.tsx:111-132`**:
   - Remove `prefDark` override so `isDark` derives consistently from resolved shell theme (`root.dataset.shellTheme === 'dark' || root.dataset.theme === 'dark' || isDarkThemeId(root.dataset.theme ?? '') || shellPref === 'dark'`). Preserve `<nav className="company-navigation">`, `.nav-active-pill`, `ResizeObserver`, and `Cmd/Ctrl+1/2/3` shortcuts completely intact.

---

## 3. Verification
1. Write `test/seat-r4-08-a11y-theme-boundary-test.mjs` proving in headless Chromium:
   - `ErrorBoundary` catches a thrown child render error, displays the `role="alert"` fallback, and recovers cleanly when reset.
   - In `chats-subpages.css`, `.chats-reply-actions` & `.chats-prompt-actions` do NOT use `visibility: hidden`, and keyboard `Tab` focuses a `.chats-reply-actions button` inside an unhovered plain-text `.reply-card` and triggers `:focus-within` `opacity: 1`.
   - `TeamViews` does NOT set `header.dataset.headerTheme = 'dark'` when `shellTheme === 'light'` and `viewAppearance.messages.theme === 'midnight'`.
2. Run:
   ```sh
   npm run typecheck
   npm run build
   npm run build:web
   node test/seat-24-appstore-and-transport-test.mjs --web
   node test/seat-28-webai-markdown-ui-test.mjs --web
   node test/seat-r4-08-a11y-theme-boundary-test.mjs
   ```
