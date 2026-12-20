# Seat 04 — Embedded Workspace Toolbar, Scoped Shortcuts & `onOpenFileInEditor` Wiring

- **Findings**: `R7-EMBED-03`, `R7-EMBED-04`
- **Exact Writable Files**:
  - `src/renderer/src/components/HomeView.tsx`
  - `src/renderer/src/components/home/HomeWorkspaceRail.tsx`
  - `src/renderer/src/components/home/useHomeNavigationHistory.ts`
  - `src/renderer/src/components/FileWorkspace.tsx`
  - `src/renderer/src/library/LibraryFileInspector.tsx`
  - `src/renderer/src/chat/RichMessageText.tsx`
  - `src/renderer/src/chat/MessageVisualCard.tsx`
  - `test/seat-r7-04-embedded-chrome-editor-callback-test.mjs` *(new)*
- **Read-Only**: All other source/test/config files — including `src/renderer/src/i18n/zh-CN.ts` (zero new `uiText('...')` keys!), `src/renderer/src/runtime/hostContext.tsx` (Seat 03), `src/renderer/src/components/ApplicationLauncher.tsx`, `src/renderer/src/library/LibraryFileInspectorHeader.tsx`, and all existing `test/seat-*.mjs`.
- **Hard LOC Budgets**:
  - `src/renderer/src/components/FileWorkspace.tsx` **<= 500 LOC** (currently `363` LOC)
  - `src/renderer/src/components/HomeView.tsx` **<= 550 LOC** (currently `432` LOC)
  - `src/renderer/src/components/home/HomeWorkspaceRail.tsx` **<= 250 LOC** (currently `158` LOC)
- **Zero New `uiText('...')` Keys**: Any new UI label/title (e.g. `"Open in Editor"` / `"在编辑器中打开"`) MUST use `interfaceLanguage() === 'zh-CN' ? '...' : '...'` or `lt(...)`, NOT `uiText('...')`, so `test/language-coverage-test.mjs` remains 100% green without editing `zh-CN.ts`.

---

## 1. Root Cause & Required Changes

### 1.1 `R7-EMBED-03` — Preserve Embedded Workspace Toolbar (`src/renderer/src/components/home/HomeWorkspaceRail.tsx` & `HomeView.tsx`)
Currently `src/renderer/src/components/home/HomeWorkspaceRail.tsx:60` returns `null` whenever `!host.chrome.showWindowHeader`. Because `embedded` mode defaults `showWindowHeader` to `false`, the entire `<header className="company-header">` disappears—hiding Settings, Library, Back/Forward history navigation, Plugin launcher, and `GlobalActivityPill`:
1. In `src/renderer/src/components/home/HomeWorkspaceRail.tsx:60, 72`:
   - Change the early return guard at `:60` from `if (!host.chrome.showWindowHeader) return null` to:
     ```ts
     if (!host.chrome.showWindowHeader && !host.chrome.showWorkspaceToolbar) return null
     ```
   - On `<header className="company-header">` (`:72`), set:
     ```tsx
     <header
       className="company-header"
       data-embedded-toolbar={!host.chrome.showWindowHeader ? 'true' : undefined}
     >
     ```
   - Pass `showTrafficLights={host.chrome.showWindowHeader && host.chrome.showTrafficLights}` to `<ApplicationLauncher>` (`:76`) so embedded toolbars never reserve macOS traffic-light padding.
2. Keep `HomeWorkspaceRail.tsx` concise and **<= 250 LOC**.

### 1.2 `R7-EMBED-03` — Scope Keyboard Shortcuts & DOM Queries (`src/renderer/src/components/home/useHomeNavigationHistory.ts` & `HomeView.tsx`)
Currently `HomeView.tsx:285, 292` and `useHomeNavigationHistory.ts:195, 423, 431, 536, 548, 557, 567, 593` query `document.querySelector('.view-preferences-panel')` globally and attach `window.addEventListener('keydown', onKeyDown)` unconditionally, colliding with sibling host views when embedded:
1. **Scope `document.querySelector` to Nearest `.aexus-bot-root`** (`useHomeNavigationHistory.ts` & `HomeView.tsx`):
   - Import `resolveScopedRoot` from `../runtime/hostContext` (or `../../runtime/hostContext`).
   - Add a `getScopedRoot = () => host.rootElement ?? resolveScopedRoot(layoutRef.current)` helper (and pass optional `rootRef?: RefObject<HTMLElement | null>` or use `host.rootElement` via `useHostRuntime()`).
   - Replace every bare `document.querySelector<HTMLElement>('.view-preferences-panel')` and `document.querySelector<HTMLButtonElement>('.view-preferences-panel .employee-back')` in `HomeView.tsx:285, 292` and `useHomeNavigationHistory.ts:195, 423, 431, 536, 548, 557, 567` with `(host.rootElement ?? document).querySelector(...)`.
   - Also scope `window.dispatchEvent(new CustomEvent('shell:overlay-open'))` in `HomeView.tsx:97, 122`? Keep `'shell:overlay-open'` event compatible with overlays inside the same root (or check root target if needed), and verify `hasVisibleModalDialog` checks within the scoped root when `host.mode === 'embedded'`.
2. **Scope `useHomeNavigationHistory` `keydown` Listener** (`useHomeNavigationHistory.ts:513-612`):
   - When `host.mode === 'embedded'`:
     - Skip handling if `!host.visible`.
     - Check focus/target ownership before intercepting `Mod+/` or `?` (or any enabled shortcut): require `rootEl` (`host.rootElement`) to contain `event.target as Node` OR `document.activeElement` (when `event.target === document.body`), so typing `?` or pressing `Mod+/` in a sibling host pane never opens Aexus Bot's shortcuts modal!
     - Attach `keydown` on `host.rootElement` (if available in embedded mode) or keep on `window` gated by `host.visible && (scopeRoot.contains(event.target as Node) || scopeRoot.contains(document.activeElement))` so portal overlays inside `.aexus-bot-portal-host` (inside `.aexus-bot-root`) still receive shortcuts while sibling views outside `.aexus-bot-root` are untouched!
     - Note: in `embedded` mode, `host.shortcuts.captureCommandPalette`, `captureSettings`, `captureHistory`, `captureZoom` default to `false` unless explicitly enabled by the host; also gate `Mod+/` and `?` on `host.mode === 'standalone' || host.shortcuts.captureCommandPalette || scopeContainsTarget` so `?` never fires when the host pane has focus.

### 1.3 `R7-EMBED-04` — Wire `host.callbacks.onOpenFileInEditor` Across File/Chat Surfaces & Isolate `FileWorkspace` State
Currently `host.callbacks.onOpenFileInEditor` (`src/renderer/src/runtime/hostContext.tsx:22`) has **0 call sites** in `src/renderer/src/`, and `FileWorkspace.tsx:22` holds a module-level `let latestDeleted: object | undefined` shared across unmounts/instances:
1. **`src/renderer/src/components/FileWorkspace.tsx`**:
   - Move `let latestDeleted: object | undefined` (`:22`) into a `useRef<object | undefined>(undefined)` (`latestDeletedRef`) or per-root WeakMap so unmounting/remounting or sibling workspaces never share deletion state across instances.
   - Read `const host = useHostRuntime()`.
   - When `host.callbacks.onOpenFileInEditor` is defined:
     - In the file preview header (`:355`, near `Save file` / `Reload file`) and in the row context menu (`:356-361`), render an action button (`data-file-action="open-in-editor"`, label `interfaceLanguage() === 'zh-CN' ? '在编辑器中打开' : 'Open in Editor'`) when a non-directory file is selected (`document` in header, or `!rowMenu.entry.directory` in row menu).
     - Clicking invokes `host.callbacks.onOpenFileInEditor({ path: targetPath, ...(hostId ? { hostId } : {}) })`.
     - *(Note: When `host.callbacks.onOpenFileInEditor` is `undefined`, render nothing extra so standalone desktop/web UI is 100% unchanged!)*
   - Also scope `globalThis.document.addEventListener('keydown', key)` (`:297-303` undo shortcut) to check `workspace.current` or `resolveScopedRoot(workspace.current)` containment in embedded mode, replace `globalThis.document.documentElement.dataset.windowHidden !== 'true'` at `:102` (`canPoll`) with `!isOsWindowHidden(workspace.current)` / `resolveScopedRoot(workspace.current).dataset.windowHidden !== 'true'`, and portal `rowMenu` (`:356-361`) to `usePortalContainer()` (`resolveScopedPortalContainer(workspace.current)`) instead of `globalThis.document.body`!
   - Keep `FileWorkspace.tsx` **<= 500 LOC**.
2. **`src/renderer/src/library/LibraryFileInspector.tsx`**:
   - Read `const host = useHostRuntime()`.
   - Render an `"Open in Editor"` action button inside `.library-inspect-shell` / `.library-inspect-workspace` bar (without modifying read-only `LibraryFileInspectorHeader.tsx`) ONLY when `Boolean(host.callbacks.onOpenFileInEditor)` is true.
   - Note that `InspectTarget` (`src/renderer/src/library/libraryViewModel.tsx:59-68`) has **NO `hostId` field** — invoke `host.callbacks.onOpenFileInEditor({ path: target.initialFile })` directly (do **not** reference `target.hostId`, which fails `tsc`).
   - Also scope `LibraryFileInspector.tsx:375` `window.addEventListener('keydown', onKeyDown, true)` so when `host.mode === 'embedded'`, `Mod+S` / `Escape` only fires when `host.visible` and `resolveScopedRoot(shellRef.current).contains(event.target as Node)` (or `document.activeElement` is inside that root).
3. **`src/renderer/src/chat/RichMessageText.tsx` & `MessageVisualCard.tsx`**:
   - In `RichMessageText.tsx`:
     - Read `const host = useHostRuntime()` inside `MessageAnchor` (`:274-340`) and `RichMessageText` (`:413-497`).
     - Note that `RichMessageText.tsx:379-380` currently passes `defaultUrlTransform` (via `transformUrlDefault` / `transformUrlWithInlineImages`) into `react-markdown`, which strips `file://` to `""` **before** `MessageAnchor` ever sees `href`! Therefore, pass `allowEditorFiles = Boolean(host.callbacks.onOpenFileInEditor)` into the `urlTransform` selection (and cache key / env so cached Markdown trees never mix stripped vs preserved `file://` links) so `file:` URLs are preserved **only** when `host.callbacks.onOpenFileInEditor` is defined (keeping `defaultUrlTransform` stripping `file://` whenever `onOpenFileInEditor` is omitted so `seat-r5-12`/`seat-r6-13`/`seat-r4-07` security tests stay green!).
     - Add a pure helper `parseEditorFileHref(rawHref: string): { path: string; line?: number } | null` supporting `file://` URLs (local path, optional `#L<line>` or `:<line>` suffix) when `host.callbacks.onOpenFileInEditor` is present.
     - Keep `resolveSafeExternalHref` (`:260-271`) strictly `http:`, `https:`, `mailto:` for normal external links (`api.openExternal`), and keep `isHubEntityUri` (`:276-315`) routed to `openHubEntity` / `openHubQuickPeek`. Only `file://` links (when `host.callbacks.onOpenFileInEditor` is provided) invoke `host.callbacks.onOpenFileInEditor({ path, ...(line ? { line } : {}) })` instead of being dropped to `<span>{children}</span>`.
   - In `MessageVisualCard.tsx`:
     - Read `const host = useHostRuntime()`.
     - Inside `VisualCardItem` (`:424-430`), when `approval?.targetPath` is rendered and `host.callbacks.onOpenFileInEditor` is provided, allow clicking the file/path button (`data-visual-open-editor="true"`) to invoke `host.callbacks.onOpenFileInEditor({ path: approval.targetPath })` (keeping existing behavior untouched when `onOpenFileInEditor` is omitted).

---

## 2. Verification

Create `test/seat-r7-04-embedded-chrome-editor-callback-test.mjs` (`--web` headless Playwright + isolated temp `AEXUS_BOT_HOME`):
1. **LOC & i18n Budget Gate**:
   - Assert `FileWorkspace.tsx <= 500`, `HomeView.tsx <= 550`, `HomeWorkspaceRail.tsx <= 250` LOC.
   - Run `node test/language-coverage-test.mjs` -> 0 missing `zh-CN.ts` keys.
2. **Embedded Toolbar Visibility**:
   - Mount `AexusBotRoot` with `mode: 'embedded'`, `chrome: { showWindowHeader: false, showWorkspaceToolbar: true, showTrafficLights: false }`: verify `<header class="company-header" data-embedded-toolbar="true">` IS visible, Settings/Library/History/GlobalActivityPill controls are rendered and clickable, and `data-traffic-lights="false"`.
   - Remount with `chrome: { showWindowHeader: false, showWorkspaceToolbar: false }`: verify `.company-header` is omitted.
3. **Scoped Shortcuts**:
   - Focus an `<input>` inside a sibling host container outside `.aexus-bot-root` and press `?` and `Cmd/Ctrl+K`: verify Aexus Bot's shortcuts modal and palette do NOT open.
4. **`onOpenFileInEditor` Wiring**:
   - Click `data-file-action="open-in-editor"` in `FileWorkspace` (and `LibraryFileInspector` / `RichMessageText` `file://` link / `MessageVisualCard`) and verify `onOpenFileInEditor` receives `{ path, line? }` while omitting `onOpenFileInEditor` leaves standalone UI free of extra buttons.

Run:
```sh
npm run typecheck
npm run build
node test/language-coverage-test.mjs
node test/seat-r6-11-i18n-multitab-save-test.mjs --web
node test/seat-r7-04-embedded-chrome-editor-callback-test.mjs --web
```
