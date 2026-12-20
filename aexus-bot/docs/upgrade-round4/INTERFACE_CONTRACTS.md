# Cross-Seat Interface Contracts & Architectural Boundaries (Round 4)

Every cross-seat change across **Round 4 Seats `01`–`10`** MUST conform to these exact frozen contracts so all 10 seats can execute simultaneously in one shot with zero coordination conflicts.

---

## §1. Global Architecture & Non-Overlap Rules (`Seats 01–10`)

1. **Zero Runtime Cycles**: `node test/architecture-boundaries-test.mjs` MUST report `cycles: []`.
2. **Strict `noUnusedLocals` & Typecheck**: `npm run typecheck` MUST pass with 0 errors.
3. **Strict `Aexus-Bot`-Only Scope**: Zero `Aexus-Code`, `Work`, or `Build` integrations. Preserve all existing Team, employee, `nativeSessionRefs`, and workspace identities.
4. **Zero File Overlaps**: Every existing file belongs to **at most 1 seat**. New tests MUST use `test/seat-r4-XX-*.mjs`.

---

## §2. Governor Authorization & `workspaceContext` Contract (`Seat 01`)

- **Owned Files**: `src/main/authorization.ts`, `src/main/domains/shared-helpers.ts`.
- **Invariants**:
  1. In `src/main/authorization.ts` (`authorizeAccess`):
     - Remove the blanket `if (isGlobal(principal)) { ... return }` short-circuit before `switch (policy.permission)`.
     - Preserve Governor (`rolePolicy('governor')`) cross-team organizational authority (`employee.read`, `employee.message`, `employee.configure`, `employee.delete`, `employee.create` for `employee`/`manager`, `relation`, `chat`, `identity`, `topology`).
     - Enforce `case 'workspace'` (`args.employee === caller!.id && !args.shared`), `case 'schedule'` (`!targetId || canSchedule(principal, targetId)` — denying peer-Governor scheduling), and `case 'host.read'` (`canReadHostCredentials`) for Governors just like all non-`isAppAdministrator` callers.
     - In `default:` (`policy.permission === 'operator'`): deny all non-administrators EXCEPT the explicit non-filesystem, non-credential organizational/layout commands required by `rolePolicy('governor')` (`card.management-role`, `card.clone`, `session.new`, `office.layout`, `room.bounds`, `card.place`, `group.add`, `group.remove`, and `card.update` when `targetId && canControl(principal, targetId)`). Every other `'operator'` command (`transfer.start`, `terminal.*`, `approval.respond`, `config.permission`, `config.remote-admin`, `session.export`, `direct.clear`, `notion.fetch`, `worker.terminal`, `worker.upload-begin`, etc.) MUST throw `Forbidden`.
  2. In `src/main/domains/shared-helpers.ts` (`workspaceContext`):
     - When `args.workspace` is passed without `args.employee`, verify `isAppAdministrator()` OR an explicit plugin content grant (`args.id && pluginAccessEntry(String(args.id), String(args.workspace)).revision > 0`), throwing `Forbidden: --workspace requires user or Secretary` otherwise.
     - Pass `pluginWorkspace = Boolean(args.id)` into `localDirectory(...)` so non-plugin `workspaceContext({ workspace })` NEVER bypasses the `APP_HOME` exclusion.

---

## §3. Plugin Worker Caller Context & `workspaceBase` Contract (`Seat 02`)

- **Owned Files**: `src/main/plugins/worker-host.ts`, `src/main/plugins/runtime.ts`, `src/main/plugins/registry.ts`, `src/main/workspaces.ts`.
- **Invariants**:
  1. `src/main/plugins/worker-host.ts`:
     - Remove `latestCallerContext` completely.
     - On `msg.op === 'hostRpc'`, resolve `const callerCtx = msg.parentId !== undefined ? pendingCalls.get(msg.parentId)?.caller : undefined`. If `!callerCtx`, reject the `hostRpc` reply immediately with `Error('Plugin host request requires an active caller context')`.
  2. `src/main/plugins/registry.ts` (`installPlugin`):
     - Exclude `'source-location.json'` alongside `'workspaces'` and `INSTALL_RECEIPTS_FILE` in the `fs.cpSync` copy filter so untrusted packages cannot plant `source-location.json`.
  3. `src/main/workspaces.ts` (`pluginWorkspaceBase`) & `src/main/plugins/runtime.ts` (`pluginRuntime`):
     - `pluginWorkspaceBase(id)` MUST ONLY honor `source-location.json` when `!isUserInstalledPlugin(plugin) && isTrustedBuiltinPlugin(plugin)` (or export/pass trusted check cleanly without introducing circular imports — check `architecture-boundaries-test.mjs`!).
     - Note: Check import direction between `workspaces.ts` and `plugins/registry.ts` (`workspaces.ts` already imports `requirePlugin` from `./plugins/registry`). Keep `isUserInstalledPlugin` / trusted check inside `plugins/registry.ts` (exported helper `isTrustedPluginSource(plugin)` or similar) or directly check `plugin.source !== 'installed'` + built-in root inside `workspaces.ts` / `plugins/runtime.ts` so **0 cycles** remain!
     - `pluginRuntime()` MUST verify `workspaceBase` is confined to `process.env.AEXUS_BOT_WORKSPACES || path.join(APP_HOME, 'workspaces')` whenever `runInIsolatedWorker` is true.

---

## §4. macOS `sandbox-exec`, Debugger Teardown & Codex Connect Race Contracts (`Seats 03, 04, 05`)

1. **`Seat 03` (`src/main/agent-process-isolation.ts`)**:
   - Add `centralizedWorkspacesRoot(store)` and `centralRootReal` unconditionally to `deniedReadPaths` in `employeeProcessOptions()` while keeping `(allow file-read* (subpath ${quote(cwdReal)}))` so isolated `build` employees can read their own `cwdReal` and cannot read sibling employees' workspaces under `~/Aexus-bot-workspaces`.
2. **`Seat 04` (`src/main/bot-bridge/electron-host-fetch.ts`)**:
   - In `installNetworkTap` (`:448-475`), never await raw `wc.executeJavaScript(...)` or raw `wc.debugger.sendCommand('Network.disable')` inside `enqueueTapOp`.
   - Use `executeJsWithGuard(wc, 'window.__aexusNetStreamTapActive = false', { timeoutMs: 2000 })` and `sendDebuggerCommandWithTimeout(wc, 'Network.disable', undefined, 3000)` guarded by `!wc.isDestroyed() && entry.debuggerAttached && wc.debugger.isAttached()`, ensuring `entry.tapQueue` never deadlocks and `maybeReleaseDebugger(entry)` always runs.
3. **`Seat 05` (`src/main/codex-native*.ts`)**:
   - Track pending startup cancellations (`pendingConnections` / `AbortController` map by `connectionId`) in `codex-native-state.ts` so `closeNativeCodexSession(id)` aborts an in-flight `connect()` and prevents `startNativeCodexSession` / `runNativeCodexTurn` from registering a closed session into `sessions`.
   - Acquire `executor = await openCodexExecutor(...)` inside the `try { ... } catch { await close(); throw error }` lifecycle (closing `executor` in `close()`/`catch`) so synchronous spawn errors never leak an opened executor.

---

## §5. Chats Relay Bridge, `MockExtWsClient` & Test Stability Contract (`Seat 06`)

- **Owned Files**: `src/main/chats/relay-auth.ts`, `test/e2e-chats/fixtures/mock-ext-ws.mjs`, `test/e2e-chats/fixtures/e2e-chats-harness.mjs`, `test/e2e-chats/tier4-scenarios.mjs`, `test/chats-core-test.mjs`, `test/seat-05-persistence-atomic-test.mjs`.
- **Invariants**:
  1. `src/main/chats/relay-auth.ts:89, 269`: Replace raw template interpolation with `buildViewIife((token) => { try { localStorage.setItem('userToken', token); } catch {} }, rawUserToken)`.
  2. `test/e2e-chats/fixtures/mock-ext-ws.mjs`, `e2e-chats-harness.mjs`, `tier4-scenarios.mjs`:
     - Constructor accepts optional `authToken` / `tokenFile` (falling back to `process.env.AEXUS_BOT_HOME ? path.join(process.env.AEXUS_BOT_HOME, 'chats-web', 'ext-bridge-token.json') : ...`); `e2e-chats-harness.mjs:117` & `tier4-scenarios.mjs:211` pass `tokenFile: path.join(home, 'chats-web', 'ext-bridge-token.json')`.
     - Wait for `{ type: 'challenge', serverNonce }` before sending `{ type: 'hello', client: 'brain-chrome-extension', version: '1.0.0', clientNonce, authProof }` using HMAC-SHA256 `client:${serverNonce}:${clientNonce}` (`computeRelayClientProof`), and set `this.connected = true` / resolve `connectWaiters` ONLY on `{ type: 'helloAck' }`.
  3. `test/chats-core-test.mjs`: Add `op === 'waitForResponse'` in the mock `tabOp` switch returning `{ revision, snapshot }`.
  4. `test/seat-05-persistence-atomic-test.mjs`: Write `'release\n'` only to `r.line === 'ACQUIRED'` contenders and guard `r.child.stdin.on('error', () => {})`.

---

## §6. Frontend Parity, A11y, Theme, Drafts, Virtualizer & Fault Isolation (`Seats 07, 08, 09`)

1. **`Seat 07` (External Links Parity)**:
   - `boardUtils.tsx:120-126` (`openExternalUrl`), `LibraryFilePreviewMarkdown.tsx:64`, `LibraryShelfEmptyState.tsx:477`, and `GlobalCommandPalette.tsx:184` MUST invoke `api.openExternal(url)` (after validating `http:`/`https:`/`mailto:`, blocking `javascript:`/`file:`/`data:`). `<a target="_blank">` in `LibraryFilePreviewMarkdown` intercepts `onClick` (`e.preventDefault(); void openSafeExternal(href)`).
2. **`Seat 08` (`ErrorBoundary`, `chats-subpages.css`, `TeamViews.tsx`)**:
   - Export `ErrorBoundary` from `src/renderer/src/components/ErrorBoundary.tsx` wrapping `<App />` in `src/renderer/src/main.tsx` (preserving `CollaborationProvider` and `WebGate` structure, rendering a clean accessible fallback with retry/reload button).
   - `src/renderer/src/styles/chats-subpages.css:2577-2590`: Replace `visibility: hidden` on `.chats-reply-actions` / `.chats-prompt-actions` with `visibility: visible; opacity: 0; pointer-events: none` (revealing `opacity: 1; pointer-events: auto` on `:hover` / `:focus-within`).
   - `src/renderer/src/components/TeamViews.tsx:115-123`: Remove `prefDark` override so `isDark` reflects resolved shell theme (`root.dataset.shellTheme === 'dark' || root.dataset.theme === 'dark' || isDarkThemeId(root.dataset.theme ?? '') || preferences?.shellTheme === 'dark'`). Keep `<nav className="company-navigation">`, `.nav-active-pill`, and `Cmd/Ctrl+1/2/3` intact.
3. **`Seat 09` (Draft Flush, Gutter Sync, Grid Virtualizer)**:
   - `useBoardComposerController.ts:114-135`: Maintain `latestDraftRef` and flush pending `localStorage` write synchronously on unmount and `window` `pagehide` / `beforeunload`.
   - `LibraryFilePreviewBody.tsx:86-100`: Include `markdownMode`, `isMarkdown`, and `loading` in the `ResizeObserver` `useEffect` dependency array.
   - `BotChannelBoardGrid.tsx`: When `shouldVirtualize` is true, render grouped row wrappers (`virtualRows` slice of `effectiveCols` cards per row) measured via `ref={rowVirtualizer.measureElement}` + `data-index={virtualRow.index}` (or equivalent accurate per-row measurement with `measureElement`) so variable-height cards never drift scroll offsets; preserve `.channel-post-grid` (`data-virtualized`, `role="list"`) and `.channel-post-content` DOM selectors.

---

## §7. UI Test Parity Contract (`Seat 10`)

- **Owned Files**: `test/seat-29-bots-channels-home-ui-test.mjs`, `test/seat-28-webai-markdown-ui-test.mjs`.
- **Invariants**:
  - `test/seat-29-bots-channels-home-ui-test.mjs:733-748`: Test BotChannel (`view.open { kind: 'messages', chatId: botChannel.id }` -> `.bot-channel-conversation[data-bot-channel-id="${botChannel.id}"]`), verify `view.open { kind: 'news' }` cleanly redirects to `messages`, and test monochrome theme switching (`settings.set { theme: 'black' }` -> `dataset.theme === 'black'`, then `'white'`). Keep all `R2-BLT-01`, `CAT6-17`, `SEAT-14 §4.1` checks and hidden `BrowserWindow` assertions intact.
  - `test/seat-28-webai-markdown-ui-test.mjs:817`: Call `fs.mkdirSync(out, { recursive: true })` before writing `result.json` (and `failure.json`).
