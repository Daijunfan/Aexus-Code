# Round 6 Frozen Interface Contracts & Parallel Safety Rules

> **Purpose**: Freeze all shared cross-seat types, helper signatures, DOM/selector invariants, LOC budgets, and file boundaries so **Seats `01`–`14`** can be launched **all at once in 1 shot** with **zero merge conflicts** and **zero build-ordering races**.

---

## §1. File Ownership & Strict Read-Only Boundaries

1. **Zero File Overlaps**: Each of Seats `01`–`14` owns a strictly disjoint set of writable files (`docs/upgrade-round6/README.md` §3). No seat may create, edit, or delete any file outside its own listed `Exact Writable Files`.
2. **Globally Read-Only Files Across ALL 14 Seats**:
   - `AGENTS.md`, `API.md`, `PERMISSIONS.md`, `package.json`, `package-lock.json`, `build.py`
   - `src/shared/api-registry.ts`, `src/main/authorization.ts`, `src/main/index.ts`, `src/main/store.ts`
   - `src/renderer/src/App.tsx`, `src/renderer/src/library/LibraryFilePreviewMarkdown.tsx`, `src/renderer/src/library/LibraryFilePreviewBody.tsx`, `src/renderer/src/library/LibrarySidebar.tsx`, `src/renderer/src/components/bots/ChatSkillBadges.tsx`
   - All existing `test/*.mjs` and `Modules/Tunnel/tests/*.py` (Round 6 tests are added exclusively as **new** `test/seat-r6-*.mjs` and `Modules/Tunnel/tests/test_round6_*.py` files).
3. **Isolated Product Scope (`Aexus-Bot` Only)**:
   - Zero `Aexus-Code`, `Work`, or `Build` integrations.
   - Preserve all existing user data, workspaces, `nativeSessionRefs`, employee engines, and team/employee identities.

---

## §2. Security & Workspace Containment Contracts (Seats 01, 02)

1. **Seat 01 (`src/main/workspaces.ts`, `src/main/domains/employees-sessions.ts`, `src/main/domains/shared-helpers.ts`)**:
   - Keep `employeeWorkspace(...)` signature, return shape (`string`), and existing error-message semantics intact while:
     - Rejecting paths equal to OR `inside()` any `RESERVED_WORKSPACE_CONTAINERS` directory (`groups`, `bot-channels`, `channels`, `employees`, `shared`, `backups`, `tmp`) in both `employeeWorkspace` and `assertManagerLocalWorkspaceContained` (preserving `employees/<id>` only? Wait — check `workspaces.ts:415`! Existing `employees` container is a reserved container; keep default generated employee workspaces directly under `<workspacesRoot>/<unique-slug>` as `workspaces.ts` already generates, NOT inside `RESERVED_WORKSPACE_CONTAINERS`, and never allow `inside(container, prospective)` for any `RESERVED_WORKSPACE_CONTAINERS` entry!).
     - Extending local workspace collision checks against existing Group, Bot-Channel, and News-Channel `storage.directory` (`chatGroupsReadOnly` / `channelsReadOnly`).
   - In `pluginWorkspace()` (`shared-helpers.ts`), evaluate authorization (`pluginAccessEntry` / `workspaceContext`) **before** any filesystem/symlink inspection (`resolveExplicitPluginWs`).
2. **Seat 02 (`src/main/visual/capture-view.ts`)**:
   - Preserve `captureView(args)` export signature and return object (`{ ...record, offscreen: true, foregroundUntouched: true, ...(card ? { card } : {}) }`).
   - For `!isAppAdministrator(principal)`:
     - Only `'employee' | 'group' | 'channel'` are allowed (`'news'` and global views require Secretary or User).
     - `args.targetId` must be a non-empty string; never fall through to the global summary branch.
     - For `args.view === 'group'`, verify the caller is an authorized member/controller of `args.targetId` before calling `readChatMessages(args.targetId)`.

---

## §3. Direct Send, Bot Workers & Group Store Contracts (Seats 03, 04)

1. **Seat 03 (`src/main/sessions.ts`, `src/main/private-send-receipts.ts`, `src/main/server-follow.ts`)**:
   - Preserve `enqueueMessage`, `sendMessage`, `withPrivateSendReceipt`, and `handleDirectSend` signatures and existing `PRIVATE_SEND_INTERRUPTED` / `PRIVATE_SEND_UNCERTAIN` contract semantics (`seat-r5-05` must remain green).
   - When `enqueueMessage` queues a message (`privateSend.queued(entry.id)`), `enqueueMessage` must return with `record.phase === 'queued'` before `dispatchQueued` transitions `record.phase` to `'dispatching'` (defer `dispatchQueued(s, id)` via `queueMicrotask` when invoked from `enqueueMessage`, or yield before `dispatching`).
   - In `handleDirectSend` `catch`, query the live DM ledger entry state (or `readDirectEntry` / `directDelivery` guard) rather than inspecting the stale frozen `entry.delivery?.state` snapshot so `'accepted'` / `'interrupted'` entries are never overwritten with `'failed'`.
2. **Seat 04 (`src/main/bot-workers-watches.ts`, `src/main/chat-group-store.ts`, `grok-driver.ts`, `dot-native*.ts`, `electron-host-views.ts`)**:
   - In `onIncomingBotMessage` (`bot-workers-watches.ts`), do not early-return on `matched.bot.revision === message.revision` when `matched.bot.delivery === 'uncertain'` or (`matched.bot.delivery === 'sending'` and `!activeSendingEntryIds.has(matched.id)`).
   - In `saveChatMessagesAsync` (`chat-group-store.ts`), preserve `saveChatMessagesAsync(id, list): Promise<void>` signature; roll back to the last **committed** (or disk-authoritative) record on failure and ensure rejected writes never leak into subsequent queued commits.
   - Bound `GrokNativeDriver.documentDownloadUrls` (and clear in `clearAuthCache()`), prune expired entries in `DotNativeTransport.failedAttachmentUntil`, and decrement `activeFocusEmulationCount` in `releaseFocusEmulation` cleanly without racing concurrent `acquireFocusEmulation`.

---

## §4. Engine Lifecycle, RPC & Scheduler Contracts (Seats 05, 06, 07)

1. **Seat 05 (`src/main/engines/codex-runtime.ts`, `src/main/runtime.ts`)**:
   - `codex-runtime.ts`: When `ev.kind === 'background-turn' && !ev.busy` and `!isClosing() && !hasNativeCodexSession(sessionId)`, set `s.running = false; s.ended = true; cancelApprovals(sessionId); void closeDiscussion(); host.onEnded?.(sessionId, ...)` **without** emitting `'session:turn-end'`.
   - `runtime.ts`: Gate the `lastFailedSteeredChats` override inside `sessionDead && status === 'interrupted'` (`:414-417`) on active-turn or recent-crash (`CRASH_OUTCOME_WINDOW_MS`, matching `sessions.ts:358`); on clean idle `session:end`, clear `state.lastFailedSteeredChats = undefined` without overwriting `'failed'` deliveries.
2. **Seat 06 (`src/main/engines/pi-client.ts`, `src/main/engines/pi-runtime.ts`, `src/main/codex-native-connection.ts`)**:
   - `pi-client.ts`: Keep `piClient(options)` backwards-compatible for existing callers (`worker-runtime.ts`, tests); wire `createJsonlRpcClient` `onError` to emit `{ type: 'process_error', error: ... }` via `options.onEvent?.(...)` (and optional `options.onError?.(err)`).
   - `codex-native-connection.ts`: Wrap `closeWorkerProcesses` / `finish` in `try { ... } finally { requests?.clearTimers(); await closeExecutor() }` inside `closeInternal`, and trigger `killTimer` `close()` escalation on `args.signal.aborted` even when `working === false`.
3. **Seat 07 (`src/main/engines/jsonl-rpc-client.ts`, `worker-runtime.ts`, `cline-runtime.ts`, `opencode-runtime.ts`, `src/main/scheduler/time.ts`)**:
   - `jsonl-rpc-client.ts`: Keep `notify(method, params)` available; add `tryNotify(method, params): boolean` (or return `false`/no-op cleanly when `isClosed()` or `trySendRaw` fails, while keeping `notify` backwards-compatible if any caller expects throw or documenting `tryNotify` usage across `worker-runtime.ts`, `cline-runtime.ts`, `opencode-runtime.ts`). Best contract: add `tryNotify(method, params): boolean` on `JsonlRpcClient` AND guard `client.call('abort')` in `pi-runtime.ts:99` + `openClaudeWorker.steer()` in `worker-runtime.ts:170`!
   - `scheduler/time.ts`: Preserve `inWindow`, `windowEnd`, `nextWindow`, `nextOccurrence`, `preview` signatures.

---

## §5. Tunnel, Migration, Persistence & Indexing Contracts (Seats 08, 09, 10)

1. **Seat 08 (`tunnel-files.ts`, `terminals.ts`, `Modules/Tunnel/*.py`)**:
   - `tunnel-files.ts`: Replace `readline.createInterface` with `\n`-only line buffering (`U+2028`/`U+2029` are valid JSON string characters, NEVER line delimiters); check `!this.child.stdin.writableEnded` in `isAlive()` and guard synchronous `stdin.write` exceptions; evict/close pooled `RemoteFiles` on `TUNNEL_REQUEST_TIMEOUT`.
   - `terminals.ts`: Guard `resizeTerminal` against `t.process.stdin.destroyed || t.process.stdin.writableEnded`.
   - `Modules/Tunnel/*.py`: Keep all JSON-RPC tool schemas and CLI argument contracts unchanged; add `encoding='utf-8'` where missing, replace Windows `os.execvpe` detach with waited subprocess exit-code propagation, and catch `OSError` in `terminal.py` write & `remote.py` `cancel()`.
2. **Seat 09 (`channel-migration.ts`, `card-migrate.ts`, `asset-naming.ts`)**:
   - `channel-migration.ts`: Match both `/Target working directory does not exist/i` and `/云端工作目录不存在：/` in `flushPendingRemoteStageCleanups`; preserve committed/cleaning semantics in `recoverInterruptedChannelMigrations` (`stage === 'cleaning'` must NOT claim `rolledBack: true` / overwrite source `cleanup_plan`).
   - `card-migrate.ts`: Also clear `clineConfigRoot` and `piConfigRoot` alongside `nativeConfigRoot` (preserving `nativeSessionRefs` archive history!).
   - `asset-naming.ts`: Isolate per-mount errors in remote `directory-rollback` loop.
3. **Seat 10 (`conversation-attachments.ts`, `asset-index.ts`)**:
   - `conversation-attachments.ts`: Prevent `downloadAttachment` `finally` from calling `persistDownload` after `closeConversationDownloads()` (`downloadsClosing === true`), and `.unref()` the 100ms poll timer.
   - `asset-index.ts`: Guard `failedRemoteAt.set(hostKey, Date.now())` with `if (epoch === token)`.

---

## §6. Frontend i18n, Parity, A11y & CSS Contracts (Seats 11, 12, 13, 14)

1. **Frozen i18n Rule (CRITICAL for Seat 11 vs Seats 12–14)**:
   - **Only Seat 11** edits `src/renderer/src/i18n/zh-CN.ts` (adding `"Failed to save file": "保存文件失败"` and ensuring `node test/language-coverage-test.mjs` passes).
   - **Seats 12, 13, and 14 MUST NOT introduce any new `uiText('...')` string literals** that do not already exist in `src/renderer/src/i18n/zh-CN.ts`.
2. **Frozen `transport.ts` Helpers (Seat 12 -> Seat 14 zero-race guarantee)**:
   - `src/renderer/src/web/transport.ts` ALREADY exports `buildWebDownloadUrl(url: string): string` and `fetchWebAuthorized(input: RequestInfo | URL, init?: RequestInit): Promise<Response>` (`seat-r5-12`).
   - **Seat 14** (`LibraryQuickLookSidebar.tsx`) uses the already-frozen `buildWebDownloadUrl` and `fetchWebAuthorized` exports (never reading `sessionStorage.getItem('aexus-bot-client')` directly) — zero dependency on new exports from Seat 12!
   - **Seat 12** owns `src/renderer/src/web/transport.ts` (may add `getWebClientId()` / `onWebClientIdChange()` if needed for `useWebAiSubpageController.tsx`, `web/files.ts`, `WebAiRoundAttachment.tsx`, `imageBlobCache.ts`, `mediaPresentation.ts`, `WebAiMarkdownInline.tsx`, and `Gate.tsx`), plus keeping `getWebTransportDebugState()` unchanged.
3. **Frozen Selector & LOC Budgets**:
   - `LibraryQuickLookSidebar.tsx` **MUST remain `<= 750` LOC** (`test/seat-26-library-virtualization-test.mjs`, `test/seat-r5-12-web-transport-pdf-parity-test.mjs`).
   - `LibraryShelfItems.tsx` **MUST remain `<= 600` LOC** (`test/seat-r3-13-library-split-test.mjs`).
   - `.library-folder-card` and `.library-file-card` MUST retain their outer class names, `data-*` attributes, direct child layout classes (`.library-folder-stage`, `.library-card-title`, `.library-card-subtitle`, `.library-card-meta`, `.library-host-dot`), and click-to-open behavior (via a non-nested sibling primary `<button>` trigger or safe pointer delegation so zero `<button>` elements live inside `[role="button"]` / `[role="option"]` / `<button>`).
   - `FileWorkspace.tsx` must retain `Cmd+S` `readOnly` focus retention and `seat-r5-13` `inert` / save-failure contracts while flushing all dirty `openTabs` on unmount and `onPluginFlush`.
   - Zero `target="_blank"` on rendered `<a>` elements for `api.openExternal(...)` call sites (`Seat 12` & `Seat 13`), with `http:` / `https:` / `mailto:` validation.
