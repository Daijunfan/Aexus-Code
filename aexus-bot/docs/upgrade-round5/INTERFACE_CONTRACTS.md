# Cross-Seat Interface Contracts & Architectural Boundaries (Round 5)

Every cross-seat change across **Round 5 Seats `01`–`14`** MUST conform to these exact frozen contracts so all 14 seats can execute simultaneously in one shot with zero coordination conflicts.

---

## §1. Global Architecture & Non-Overlap Rules (`Seats 01–14`)

1. **Zero Runtime Cycles**: `node test/architecture-boundaries-test.mjs` MUST report `cycles: []`. Never introduce new upward/cross-module runtime imports that create cycles (use callback injection, leaf helpers, or type-only imports where needed).
2. **Strict `noUnusedLocals` & Typecheck**: `npm run typecheck` MUST pass with 0 errors.
3. **Strict `Aexus-Bot`-Only Scope**: Zero `Aexus-Code`, `Work`, or `Build` integrations. Preserve all existing Team, employee, `nativeSessionRefs`, and workspace identities.
4. **Zero File Overlaps**: Every existing file belongs to **at most 1 seat**. New JS/TS tests MUST use `test/seat-r5-XX-*.mjs` (except carried `test/seat-r4-10-ui-parity-smoke-test.mjs` in Seat 14, and Python test `Modules/Tunnel/tests/test_round5_tunnel_safety.py` in Seat 07).

---

## §2. Workspace, Storage & `card.create` Authorization Contract (`Seats 01 & 02`)

- **Seat 01 (`workspaces.ts`, `shared-helpers.ts`, `group-storage.ts`, `channel-storage.ts`, `plugins/runtime.ts`)**:
  - MUST preserve exact exported signatures of:
    - `localDirectory(path, create?, pluginWorkspace?)`
    - `employeeWorkspace(store, input, id?, create?, directoryMode?, canonicalCache?, ownerByCanonicalCwd?, existingCard?)`
    - `resolveEmployeeWorkspace(...)`, `defaultPluginWorkspace(...)`, `pluginWorkspaceBase(...)`, `centralizedWorkspacesRoot(...)`, `invalidateWorkspacePathCache(...)`, `storageFolderName(...)`
    - `workspaceContext(args)`, `pluginWorkspace(args)`, `assertSafeHostLocalEndpoint(resolvedPath, destination)`, `assertSafeLocalDestination(targetPath)`, `SENSITIVE_HOME_REL_PATHS`
    - `prepareGroupStorage(...)`, `assertSafeLocalChannelDir(candidate)`
  - `workspaceContext({ workspace, id })` (`shared-helpers.ts:93-99`) MUST NEVER treat an arbitrary `args.id` as a `pluginWorkspace` bypass for `APP_HOME`: only set `isVerifiedPluginWorkspace = true` (passing `pluginWorkspace = true` to `localDirectory`) when `id` resolves to an installed plugin via `requirePlugin(String(id))` AND the resolved path is inside `pluginWorkspaceBase(String(id))` (or `defaultPluginWorkspace(String(id))`). Do NOT reject non-`APP_HOME` external workspaces that hold a valid `pluginAccessEntry` grant (even for fixture plugin IDs per `test/seat-r4-01-governor-authz-test.mjs:479`) or Secretary calling `workspaceContext({ workspace: externalTempDir })` (`test/seat-r4-01-governor-authz-test.mjs:460`). Do NOT call `assertSafeHostLocalEndpoint` inside `workspaceContext`; instead use `assertNotProtectedCoreOrSystemPath` + symlink checks (exempting `APP_HOME` inside `assertNotProtectedCoreOrSystemPath` ONLY when `isVerifiedPluginWorkspace` is true).
  - Place any shared protected-path helper inside `src/main/workspaces.ts` (or compose `src/main/fs/path-guard.ts`), and **FORBID** `workspaces.ts`, `group-storage.ts`, `channel-storage.ts`, and `plugins/runtime.ts` from importing `domains/shared-helpers.ts` (which already imports `workspaces.ts`), preserving `cycles: []`.
  - `prepareGroupStorage` (`group-storage.ts:135-175`), `assertSafeLocalChannelDir` (`channel-storage.ts:185-212`), and `employeeWorkspace` (`workspaces.ts:265-270`) MUST reject `APP_HOME`, `applicationRoot()`, filesystem root, `SENSITIVE_HOME_REL_PATHS`, and top-level home dotfiles (while keeping `work` plugin workspaces inside `pluginWorkspaceBase(existing.pluginId)` intact).
  - `assertSafePluginWorkspace` (`plugins/runtime.ts:37-55`) MUST reject any path inside `APP_HOME` other than `APP_HOME/workspaces` (or verified `pluginWorkspaceBase`) and reject `SENSITIVE_HOME_REL_PATHS` / home dotfiles.
- **Seat 02 (`src/main/domains/employees-sessions.ts`)**:
  - In `card.create`, replace `isGlobal(principal)` with `isAppAdministrator(principal)` for:
    1. `effectiveAccessMode` computation (`:645`) using the same fail-closed isolation inheritance rule as `card.clone` (`employees-clone-plan.ts:481-509`: if non-admin caller is `'isolated'`, reject explicit `accessMode === 'trusted'` and default to `'isolated'`).
    2. `assertManagerLocalWorkspaceContained` checks (`:649-651`, `:677-679`) so Governors cannot escape `centralizedWorkspacesRoot` into arbitrary local paths.
  - Enforce `if (hostId && !isAppAdministrator(principal) && !hostRights(hostId, principal).write)` BEFORE any SSH probe (`checkCloudNative` / `resolveEmployeeWorkspace`) AND re-verify inside the creation lock before `patchSession`.

---

## §3. Runtime Turn Lifecycle, `steer()` Confirmation & `direct.send` Receipts (`Seats 03, 04, 05, 06`)

- **Seat 03 (`claude-runtime.ts`, `sessions.ts`, `runtime.ts`) <-> Seat 05 (`server-follow.ts`, `private-send-receipts.ts`)**:
  1. **`claude-runtime.ts` `steer()` (`:59-68, 235-292, 409-430`)**:
     - `steer()` MUST NOT resolve from a blind `setImmediate` that prematurely deletes `steerItem` from `pendingSteers`.
     - Track `steerItem` in `pendingSteers` until the SDK actually pulls/consumes it (or echoes its `user_message_uuid`), and reject any unconsumed steers cleanly in `rejectUnconsumedSteers(STEER_TURN_ENDED_MSG)` if the turn ends/results before the CLI pulls them — AND remove unpulled items from `s.input` (`AsyncQueue`) so they cannot run later as orphaned turns with `running === false`.
  2. **`sessions.ts` & `runtime.ts` `s.currentTask` Clearing Ordering (CRITICAL)**:
     - Inspect `src/main/runtime.ts:341-396`: `runtime.ts` reads `state?.currentTask` in `deliveryPatch` (`:342, :356`), `notifySessionSchedule(cardId, state.currentTask.messageId, id)` (`:368`), `publishReply(state.cardId, items, state.currentTask?.messageId)` (`:394`), and `endReplyTurn(cardId, payload?.taskId ?? state?.currentTask?.messageId)` (`:395`).
     - Therefore `s.currentTask` MUST NOT be cleared *before* lines `:368`, `:394`, and `:395` run! Clear `s.currentTask = undefined` and sync `rememberMeta(id, { currentTask: undefined })` ONLY AFTER `notifySessionSchedule`, `publishReply`, and `endReplyTurn` have executed (for `['session:turn-end', 'session:interrupted', 'session:error', 'session:closed', 'session:end']`, guarded so a newly started task with a different `taskId` is never wiped, and in `sessions.ts:575` do NOT assign a phantom `s.currentTask` after `runSessionCommand` already completed).
     - Also settle `state.pendingSteeredChats` in `runtime.ts` alongside `steeredChats` when a turn fails/ends/interrupts while `steerChatMessage` is awaiting `s.driver.steer(...)`.
  3. **`server-follow.ts` & `private-send-receipts.ts` (`Seat 05`)**:
     - `handleDirectSend` (`server-follow.ts:395-407`): validate `a.images?.length || a.files?.length` inside the `try/catch` (or before `prepareDirectInput`) so `mode === 'steer'` never leaves a DM stuck in `'preparing'`.
     - When `withPrivateSendReceipt` rejects with `code === 'PRIVATE_SEND_INTERRUPTED'` (or `record.phase === 'interrupted'`), transition `directDelivery` to `'interrupted'` (NOT `'failed'`).
     - Align `private-send-receipts.ts:65` and `server-follow.ts:372-375`: **DO NOT** change `private-send-receipts.ts:65` from `'interrupted'` to `'rejected'` (`test/private-send-idempotency-core-test.mjs:47` requires `record.phase === 'interrupted'` and `PRIVATE_SEND_INTERRUPTED` when a `queued` message fails). Instead, update `server-follow.ts:372-375` (`decorated.failed`) so when `attempt.queueId` exists (the message was queued and receipt moved to `'interrupted'`), `directDelivery` records `'interrupted'` (matching `direct.send-status`), while pre-queue `'preparing'` failures record `'failed'`.
     - `chats/relay-dispatch.ts` (`Seat 05`): wrap post-`activeRuns.set`/`runBuffers.set` store operations (`appendRound`/`updateRound`) in `try/catch/finally` cleanup so errors never strand `'running'` entries or abort listeners.
     - `native-worker-state.ts` (`Seat 05`): clear `entry.timer` and `entry.saveTimer` in `update(..., true)` / `closeEntry()`.
- **Seat 04 (`dot-native-watch.ts`, `electron-host-fetch.ts`, `electron-host-views.ts`)**:
  - `dot-native-watch.ts`: when closing a `CONNECTING` `ws`, never call `sock.removeAllListeners()` before `sock.close()` without keeping a safe `'error'` no-op listener + settling the `connect()` promise; attach `.catch()` to `sendSubscriptions` at `:273`.
  - `electron-host-fetch.ts` & `electron-host-views.ts`: coordinate debugger hold refcounting (`entry.focusEmulationHeld` / pending-tap reservation) so `withTransientFocusEmulation`'s `finally` -> `maybeReleaseDebugger` cannot detach `wc.debugger` while `installNetworkTap` is awaiting `Network.enable`/`Runtime.enable`/`Runtime.addBinding`.
- **Seat 06 (`jsonl-rpc-client.ts`, `pi-client.ts`, `codex-runtime.ts`, `codex-discussion.ts`)**:
  - Guard `helpers.sendRaw(...)` (or `.catch()` callbacks in `acpMessageHandler` and `pi-client.ts`) against closed/destroyed/ended `child.stdin` without throwing unhandled rejections.
  - Add optional `signal?: AbortSignal` to `openCodexDiscussion(state, signal?)` (`codex-discussion.ts`) and abort/close the discussion handle immediately inside `codex-runtime.ts` `driver.close()` without waiting behind an unbounded 20s startup timeout.

---

## §4. Tunnel Safety, Migration & Removal Contract (`Seats 07 & 08`)

- **Seat 07 (`Modules/Tunnel/*.py`, `src/main/employee-workspace-removal.ts`)**:
  - `remote.py` MUST retain the unresolved expanded path `raw_root = Path(config["directory"]).expanduser()` alongside `self.cwd` so `workspace_files(raw_root, ...)` sees `original_root.is_symlink() === True` when the remote workspace root is a symlink.
  - `remove-directory` with `allowRoot=True` MUST refuse deleting a symlinked root (`if root_is_symlink: raise ValueError(...)`), and support an explicit `missingOk=True` (or non-throwing `{ removed: false }` for `employee-workspace-removal.ts:133-144` when `!parentBase` and the remote directory does not exist) without weakening `Workspace.__init__` errors for live sessions.
  - `workspace_transfer.py` `channel-promote-stage` (`mode == "bind"`) MUST mirror `src/main/channel-migration-staging.ts:443-497` (`promoteLocalStage`):
    - Run full conflict preflight (`dst_f.exists() or dst_f.is_symlink()`) before mutating `.aexus-channel` or any files; raise an explicit error on collision when `overwrite` is falsy.
    - Keep `backup_managed` until all file moves succeed; roll back moved files and `.aexus-channel` on mid-walk error.
  - `workspace_files.py` `write`: route through `_atomic_write_bytes` and use `os.O_WRONLY | os.O_CREAT | os.O_EXCL` (+ `O_NOFOLLOW` where available) for `create=True`; guard `stat`/`lstat` with `OSError` in `asset_inventory`/`shared-list`/`list`; filter `migrationLink` aliases from `.aexus-bot/directory-renames.json` when `hidden=False`.
  - `native_executor.py:33` & `agent_process.py:33`: fix PowerShell Windows `$HOME` and `$env:APPDATA` expansion (avoid single-quoted literal interpolation).
- **Seat 08 (`card-migrate.ts`, `channel-migration.ts`, `directory-migration.ts`)**:
  - `card-migrate.ts`: clear `next.nativeConfigRoot` (and `next.clonedFrom` when workspace/host changes) alongside `threadId` / `claudeSessionId` during migration commit (`:429-431`).
  - `channel-migration.ts`: keep `channel-promote-stage` `bind` call without `overwrite: true` (relying on Seat 07's fail-closed preflight + Seat 08's `drainTasksAndRollback` error path); ensure `recoverInterruptedChannelMigrations` records/schedules cleanup of remote `.aexus-channel-migrate-${id}` staging directories (either immediately best-effort or persisted for next host connection) without blocking Core startup synchronously on unreachable hosts.
  - `directory-migration.ts`: wrap per-entry rollback in `try/catch` so one rollback failure does not abort rolling back remaining entries.

---

## §5. Indexing & Persistence Contracts (`Seats 09 & 10`)

- **Seat 09 (`message-index.ts`, `message-index-client.ts`, `asset-index.ts`, `asset-index-worker.ts`)**:
  - `message-index.ts` & `message-index-client.ts`: upgrading from `:memory:` to persistent `message-index.sqlite` in `open(true)` MUST NOT lose previously indexed `channel:*` ephemeral rows or leave `syncedVersions` stale (either migrate `temp.ephemeral_*` rows across before closing `:memory:` or clear ephemeral `syncedVersions` / re-send ephemeral sources on persistent upgrade).
  - `asset-index.ts`: check `if (epoch !== token) return` immediately after `await request('configure', { roots: input })` (`:101-109`) before updating `remotePending`.
  - `asset-index-worker.ts`: reconcile deleted/renamed remote files and folders when a remote root's full paginated sync finishes (`cursor === -1`), deleting rows in `files`, `directories`, and `library_folders` not seen in that sync generation (and record real `modified` timestamps on remote `library_folders`).
- **Seat 10 (`channel-persistence.ts`, `conversation-uploads.ts`, `conversation-attachments.ts`, `assets.ts`)**:
  - `channel-persistence.ts`: load `channel_user_reads` in full (no `LIMIT 1000` truncation), and extend `meta_dirty` triggers/flushing to composite-PK metadata tables (`channel_deliveries`, `channel_access_rules`, `channel_file_imports`) instead of `DELETE FROM <table>` + full-table reinsert.
  - `conversation-uploads.ts` & `conversation-attachments.ts`: skip redundant disk/SQLite writes when `bytes` and `state` have not changed, throttle intermediate progress writes (e.g. >= 500ms), and use `sync: true` only on terminal transitions (`completed`/`failed`/`cancelled`).
  - `assets.ts`: push `channel_id` predicates into SQL queries in `cloudDocuments` and avoid synchronous multi-MB `readFileSync` / recursive `os.homedir()` blocking where bounded/async queries apply.

---

## §6. Packaging & macOS Installer Contract (`Seat 11`)

- **Seat 11 (`scripts/package-desktop.mjs`, `scripts/install-app.mjs`, `scripts/package-server.mjs`)**:
  - `package-desktop.mjs`: invoke `signMacAppSafely` whenever `platform === 'mac'` and no valid Developer ID signing identity is configured (do NOT restrict signing solely to `development === true`).
  - `install-app.mjs`:
    - `runningAppPids` and `runningApp` MUST match `cmd.includes(target + '/Contents/')` (and `sourceReal + '/Contents/'`) so `node` daemons running from `app.asar` are terminated before ASAR replacement.
    - Call `lsregister -u <app>` for every `replaced` legacy `.app` bundle before deleting its backup.
    - Pass `sourceReal` (`fs.realpathSync(source)`) to `plist`, `archive`, and `/usr/bin/ditto`.
    - Support `--source=<val>` / `--target=<val>` and reject missing flag values cleanly without `path.resolve(undefined)` `TypeError`.
  - `package-server.mjs`: include `'resources/news-briefing'` (if present) in the staged server copy list alongside `resources/preview-worker`.

---

## §7. Frontend Parity, Lifecycle, A11y & Perf Contracts (`Seats 12 & 13`)

- **Seat 12 (`web/transport.ts`, `LibraryDocumentViewer.tsx`, `LibraryQuickLookSidebar.tsx`, `LibraryFilePreviewMarkdown.tsx`, `EmployeeWorkbench.tsx`, `ConversationWorkspace.tsx`)**:
  - MUST preserve all exported symbols & signatures of `LibraryFilePreviewMarkdown.tsx` (`LoadedFile`, `IMAGE_FILE_RE`, `MARKDOWN_FILE_RE`, `LARGE_TEXT_THRESHOLD`, `countTextLines`, `countTextWords`, `fileExtensionBadge`, `renderInspectorMarkdown`) consumed by Seat 13 (`LibraryFilePreviewBody.tsx` / `LibraryFileInspector.tsx`).
  - `transport.ts`: export a helper (e.g., `fetchWebAuthorized` or `downloadWebAsset`) consumed by `LibraryDocumentViewer.tsx` so `/api/download` HTTP `401` responses set `authenticated: false` and trigger the Web login gate; add backoff/loop protection on WS `4000` rotation; in `probeAndConnect()`, only `connect()` if bootstrap succeeded (schedule reconnect on transient error); in `logoutWeb()`, always clear `csrf`/`socket`/`retry` and set `authenticated: false, connected: false` in `finally`.
  - `EmployeeWorkbench.tsx` & `ConversationWorkspace.tsx`: pass `revealAvailable={api.mode !== 'web'}` to `<FileWorkspace />` (Seat 13 preserves `revealAvailable = true` default on `FileWorkspace.tsx`).
  - `LibraryQuickLookSidebar.tsx:224` & `LibraryFilePreviewMarkdown.tsx:77-88`: route external links through safe `http:`/`https:`/`mailto:` validation + `api.openExternal(...)` with `onClick` `preventDefault()` and NO `target="_blank"` middle-click/Cmd-click popup bypass. Keep `LibraryFilePreviewMarkdown.tsx` `<= 200` LOC (`194/200` per `test/seat-r4-07-external-links-parity-test.mjs:47`).
  - `LibraryDocumentViewer.tsx`: replace per-page `IntersectionObserver` + permanent `visible` retention with a single shared `IntersectionObserver` and offscreen canvas buffer/eviction, update `currentPage` on scroll, and use `var(--web-vh, 100dvh)` instead of raw `100vh`.
- **Seat 13 (`useBoardComposerController.ts`, `BoardHeaderSubbars.tsx`, `BoardCanvasGrid.tsx`, `LibraryFileInspector.tsx`, `LibraryFilePreviewBody.tsx`, `LibrarySidebar.tsx`, `FileWorkspace.tsx`, `workbench.css`, `EmployeeTerminal.tsx`, `ChannelPostFeed.tsx`, `ShortcutCheatsheetModal.tsx`)**:
  - Preserve `FileWorkspace.tsx` `revealAvailable = true` prop & existing CSS class hooks (`.file-list`, `.file-row`, `.file-row-actions`, `.library-explorer-sidebar`, `.channel-post-grid`, `.shortcuts-dialog`).
  - `useBoardComposerController.ts`: read `sessionStorage.getItem('aexus-bot-client')` dynamically inside `try/catch` (compatible with Seat 12 `4000` rotation) and track `activeBoardIdRef` so async `quickLaunchSend` `.catch()` only restores draft/slots if the user is still on the originating board.
  - `LibraryFileInspector.tsx` & `FileWorkspace.tsx`: surface async auto-save/navigation save errors visibly (never silent `catch {}`); in `LibraryFilePreviewBody.tsx` and `FileWorkspace.tsx`, use `readOnly={readOnly || saving}` instead of `disabled={loading || saving}` so `Cmd+S` retains focus/selection; **MUST preserve** the literal `[lines, syncGutterWindow, markdownMode, isMarkdown, loading]` dependency array on `ResizeObserver` `useEffect` in `LibraryFilePreviewBody.tsx:100` (required by read-only `test/seat-r4-09-drafts-gutter-grid-test.mjs:48-52`) and keep `LibraryFilePreviewBody.tsx <= 320` LOC (`314/320` per `seat-r3-13` & `seat-r4-09`).
  - `LibrarySidebar.tsx` & `FileWorkspace.tsx` / `workbench.css`: add `inert` when collapsed (`collapsed` / `explorerTreeCollapsed`), suppress `:focus-within` `.file-row-actions` when `data-tree-collapsed="true"`, and preserve keyboard navigation when expanded.
  - `BoardHeaderSubbars.tsx`, `ShortcutCheatsheetModal.tsx`, `EmployeeTerminal.tsx`, `ChannelPostFeed.tsx`, `BoardCanvasGrid.tsx`: eliminate nested interactive controls inside `role="button"`, remove duplicate focus-restore + duplicate `<kbd>` keys, clear `EmployeeTerminal` retry timers on unmount, virtualize `ChannelPostFeed` (>48 posts), and optimize `BoardCanvasGrid` `TreeWalker` highlight scans.

---

## §8. Carried UI Test & Quote Regression Contract (`Seat 14`)

- **Owned Files**: `test/seat-29-bots-channels-home-ui-test.mjs`, `test/seat-28-webai-markdown-ui-test.mjs`, `test/seat-21-relay-and-board-engine-test.mjs`, `test/seat-r4-10-ui-parity-smoke-test.mjs` *(new)*.
- **Invariants**:
  - `test/seat-29-bots-channels-home-ui-test.mjs`: keep all `R2-BLT-01` (<= 750 LOC & zero `useStoreSnapshot` / `prev.store`), `CAT6-17` singleton `IntersectionObserver` spy, `SEAT-14 §4.1` checks, and hidden `BrowserWindow` assertions intact; update `:733-748` to test BotChannel (`view.open { kind: 'messages', chatId: botChannel.id }` -> `.bot-channel-conversation`), verify `view.open { kind: 'news' }` redirects cleanly to `messages`, and test monochrome themes via `settings.set { shellTheme: 'dark', theme: 'black' }` -> `dataset.theme === 'black'` and `settings.set { shellTheme: 'light', theme: 'white' }` -> `dataset.theme === 'white'` (`AppPreferencesSync.tsx:56, 77-86` derives `dataset.theme` from `shellTheme`).
  - `test/seat-28-webai-markdown-ui-test.mjs:817`: ensure `fs.mkdirSync(out, { recursive: true })` before writing `result.json` / `failure.json`.
  - `test/seat-21-relay-and-board-engine-test.mjs:221, 237`: match `/localStorage\.setItem\(['"]userToken['"]/` so `esbuild`-compiled `buildViewIife` output passes deterministically.
  - Create `test/seat-r4-10-ui-parity-smoke-test.mjs` verifying `news` / `chats` redirects to `messages` and `settings.set { shellTheme: 'dark', theme: 'black' }` / `{ shellTheme: 'light', theme: 'white' }` theme toggles in isolated `AEXUS_BOT_HOME` (`AEXUS_BOT_HIDDEN=1` / `--web`).
