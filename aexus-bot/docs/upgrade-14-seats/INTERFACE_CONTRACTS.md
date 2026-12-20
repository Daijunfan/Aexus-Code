# Cross-Seat Interface Contracts & Architectural Boundaries

Every cross-seat interaction across Seats `01`–`14` MUST conform to the exact contracts and invariants below. Do not modify an interface owned by another seat without keeping its published signature and invariants intact.

---

## 1. Global Architectural Invariants (`test/architecture-boundaries-test.mjs` & `AGENTS.md`)

1. **Zero Runtime Cycles**: Static TypeScript runtime import/export graph across `src/` MUST maintain **0 cycles** (`cycles: []` verified by `node test/architecture-boundaries-test.mjs`). Use dependency injection / callbacks or leaf modules when breaking cycles.
2. **Engine Contract Purity**: `src/main/engines/contract.ts` MUST NOT own Core registry maps (`live:Map`, `info:Map`, `privateTurns:Map`). `src/main/engines/session-support.ts` and `src/main/plugins/workspace-provision.ts` remain dependency leaves.
3. **CLI-First Single Dispatcher**: Electron IPC (`src/main/index.ts`), Unix socket (`src/main/server.ts`), and Web HTTP/WS (`src/main/web/server.ts`) all route through authenticated `handleRequest`. UI never bypasses Core authorization.
4. **Registry / CLI / Docs Parity**: Any change to command inputs, permissions, or descriptions MUST update `src/shared/api-registry.ts`, Core dispatch, CLI parser (`bin/`), `API.md` / `PERMISSIONS.md`, and pass `npm run docs:managers -- --check`.
5. **Worker Bundling**: Background workers (`message-index-worker.ts`, `asset-index-worker.ts`, and new `library-search-worker.ts`) resolve paths via `src/shared/core-paths.ts` (`APP_HOME`), never import Markdown pipelines or command metadata, and MUST be bundled in `electron.vite.config.ts`, `scripts/build-server.mjs`, and `scripts/package-server.mjs`.
6. **No Silent Security Downgrades**: `isolated` mode or unsupported remote/OS targets MUST fail closed. Never downgrade `isolated -> trusted` or remote -> local.

---

## 2. Shared Cross-Seat Interface Contracts (§4.1–§4.12)

### §4.1 `EngineDriver.steer()` / `EngineHost.onEnded` & Turn-Completion Contract (Seat 09 ↔ Seat 01)
- **Files**: `src/main/engines/contract.ts`, `src/main/engines/codex-runtime.ts`, `src/main/engines/claude-runtime.ts`, `src/main/sessions.ts`, `src/main/runtime.ts`.
- **Type Contract**:
  ```ts
  export type EngineDriver = {
    send(text: string, images: ImageInput[], taskId?: string): void
    steer(text: string): Promise<void>
    // ...
  }
  export type EngineHost = {
    // ...
    onEnded?: (id: string, reason?: string) => void
  }
  ```
- **Invariants**:
  1. `EngineDriver.steer(text)` MUST reject if the turn is already ending, closed, or not alive (`!isAliveFn()` / `!s.running` / active turn already completed), never silently dropping steered input.
  2. `EngineHost.onEnded(id, reason?)` MUST be invoked by `codex-runtime.ts` (and all other engine runtimes) whenever the underlying engine connection/process terminates unexpectedly, **before** `live.delete(id)` or draining `dispatchQueued`.
  3. In `sessions.ts` (`evictEndedSession`), settle active `s.currentTask?.chat`, `s.steeredChats`, `s.pendingSteeredChats`, and `s.pendingMessages` (or re-open cleanly for queued items), and invoke `emit('session:closed', ...)` **while `live.get(id)` is still resolvable** or pass `cardId`/`currentTask` directly so `runtime.ts` settles receipts instead of leaving deliveries stuck `running`/`queued`.
  4. In `sessions.ts` (`steerChatMessage`), do NOT permanently remove `removedEntry` from `pendingMessages` before `driver.steer()` resolves; track `pendingSteeredChats` atomically so:
     - If `driver.steer()` rejects: restore `removedEntry` at its original queue position (`rememberMeta`) and throw without marking `completed`.
     - If `session:turn-end` / `session:error` / `session:interrupted` fires while `driver.steer()` is in flight: `settled` uses `s.lastTurnOutcome` ONLY when `driver.steer()` succeeded (`!steerFailed`), and never fabricates `{ status: 'completed' }` when `steer()` failed or the turn ended before steer injection.
  5. In `sessions.ts` (`sendMessage`), `deliveredAt` and `readAt` MUST ONLY be stamped *after* `continueDelivery()` and `s.driver.send()` succeed (never pre-stamped before `continueDelivery()`), preserving `retryableChatDelivery()` (`src/shared/chat-groups.ts:12`) eligibility on pre-send errors. Single-turn `work` mode deliveries proceed through `continueDelivery()` without requiring pre-stamped `readAt` at line 850.

### §4.2 `openCodexDiscussion` Liveness Handle (Seat 09)
- **Files**: `src/main/engines/codex-discussion.ts`, `src/main/engines/codex-runtime.ts`.
- **Type Contract**:
  ```ts
  export async function openCodexDiscussion(state: Live): Promise<{
    url: string
    close: () => Promise<void>
    alive: () => boolean
  }>
  ```
- **Invariants**:
  1. For local sessions, `alive()` returns `true` until `close()` / server close.
  2. For `nativeRemote`, `alive()` returns `false` as soon as the `agent_process.py gateway` child exits, errors, or closes.
  3. `codex-runtime.ts` `discussionUrl()` checks `if (!discussion || !discussion.alive())`, closes any dead handle cleanly, clears `discussion`, and opens a fresh reverse-SSH tunnel before the turn begins.

### §4.3 `store:changed` Delta & Coalescing Contract (Seat 06 ↔ Seat 01 ↔ Seat 03 ↔ Seat 13)
- **Files**: `src/shared/store-changes.ts`, `src/main/store.ts`, `src/main/runtime.ts`, `src/main/index.ts`, `src/main/web/server.ts`, `src/renderer/src/state/appStore.ts`.
- **Wire Payload**:
  ```ts
  export type StoreChangedEvent = {
    revision: number
    changes?: StoreChanges
    resync?: boolean
  }
  ```
- **Invariants**:
  1. `store.ts` computes `StoreChanges` (`{ baseRevision, revision, fields, employeeIds, authority, members, inbox }`) incrementally in `writeStore` / `updateStore` without deep-cloning frozen snapshots or re-running `JSON.stringify` on unchanged employee cards.
  2. `runtime.ts` emits `store:changed` with `{ revision: store.revision ?? 0, changes, ...(resync ? { resync: true } : {}) }` (never `{ ...store, changes }`).
  3. `index.ts` (Electron) and `web/server.ts` (Web) forward `{ revision, changes, ...(resync ? { resync: true } : {}) }` and skip `resolveWindowBackgroundColor()` / `getZoomFactor()` unless `changes?.fields` includes `'preferences'` or `'viewAppearance'` (or `resync === true`).
  4. `renderer/src/state/appStore.ts` refreshes selectively via `affectsMembers(payload)` / `affectsInbox(payload)` / `changes.employeeIds`, falling back to full refresh only when `payload?.resync` or `!payload?.changes`.

### §4.4 `JsonlRpcProcessClient` Shared Abstraction (Seat 09)
- **New File**: `src/main/engines/jsonl-rpc-client.ts` (consumed by `acp-client.ts`, `pi-client.ts`, `cline-client.ts`).
- **Contract**:
  ```ts
  export function createJsonlRpcClient(options: JsonlRpcClientOptions): JsonlRpcClient
  ```
  - Handles `StringDecoder('utf8')` LF-framed line parsing, `protocolJson` writes, secret redaction (`redact()`), `pending` map with timeout cleanup on close/error, `alive()`, `call(method, params, timeout)` / `notify(method, params)`, and unified `close()` (`closed = true`, `stdin.end()`, `terminateTree(child)` with `SIGTERM` + `2000ms` `SIGKILL` escalation and `clearTimeout(timer)` in `finally`).

### §4.5 `MigrationJob` Shared Runner (Seat 08)
- **New File**: `src/main/migration-job.ts` (consumed by `storage-migration.ts`, `channel-migration.ts`, `card-migrate.ts`, `chat-migrate.ts`).
- **Contract**:
  - Owns job registration, `clientRequestId` idempotency, `AbortController` cancellation (requiring in-flight worker tasks to settle and roll back before transitioning to `'cancelled'`), throttled `STORAGE_MIGRATION_EVENT` progress emission, job retention pruning (`MAX_RETAINED_JOBS`), and rollback hook invocation prior to source cleanup.
  - `migrationLocation()` uses OS-aware path semantics (`path.win32` for Windows targets, `path.posix` for POSIX targets, case-insensitive comparison on Windows).

### §4.6 `isUsingIsolatedTestHome()` Shared Helper (Seat 10 → Seat 11)
- **Location**: Exported from `src/main/bot-bridge/native-host.ts`.
- **Contract**: `export function isUsingIsolatedTestHome(): boolean` replaces the duplicate definitions in `dot-native.ts`, `grok-bot-native.ts`, and `claude-code-driver.ts`, checking `process.env.AEXUS_BOT_HOME` / `process.env.AEXUS_BOT_DISABLE_LOCAL_APP_CREDS` against default `os.homedir()` home.

### §4.7 `PROVIDER_META` / `PROVIDERS` Cookie Sync Domains (Seat 11)
- **Files**: `src/main/chats/adapters/providers.ts` & `src/main/chats/relay-engine.ts`.
- **Contract**: `providers.ts` exports the canonical `PROVIDER_SYNC_CONFIG` (or `cookieSyncDomains`, `authCookieNames`, `autoSyncEnabled` on `PROVIDERS`), which `RelayEngine` consumes as single source of truth instead of maintaining separate `DEFAULT_CHROME_SYNC_PROVIDERS` / `CHROME_COOKIE_SYNC_DOMAINS` lists.

### §4.8 `coverImageObserver` Singleton (Seat 14)
- **File**: `src/renderer/src/components/BotChannelConversation.tsx`.
- **Contract**: Replace per-card `new IntersectionObserver(...)` in `BotChannelCoverImage` with a single module-level `coverImageObserver` backed by a `WeakMap<Element, () => void>` callback registry and ref-counted `.disconnect()` when empty.

### §4.9 `fileEndpoint` & `resolveSafePath` Security Contract (Seat 02 ↔ Seat 03 ↔ Seat 04 ↔ Seat 08 ↔ Seat 12)
- **Files**: `src/main/fs/path-guard.ts` (Seat 03), `src/main/domains/shared-helpers.ts` (Seat 02), `src/main/authorization.ts` (Seat 02), `src/main/channel-storage-transport.ts` (Seat 12).
- **Invariants**:
  1. `resolveSafePath(root, rel)` (Seat 03) walks EVERY segment (including non-existent trailing segments), uses `lstatSync` on every existing segment (rejecting **dangling symlinks** as well as symlinks escaping `canonicalRoot`), and rejects reserved metadata segments (`.aexus-bot`, `.margin-reader`) **case-insensitively** when requested (`rejectReserved` / in `files.ts`).
  2. `isInside(root, candidate, { realpath: true })` MUST be used by all authorization/security boundaries (`workspaces.ts`, `employees.ts`, `card-migrate.ts`, `domains/employees-sessions.ts`, `channel-storage.ts`, `employee-workspace-removal.ts`).
  3. `fileEndpoint(ref, destination)` (Seat 02) and `transfer.*` handlers in `src/main/domains/workspace-files.ts` (Seat 02) MUST block reads/writes targeting `APP_HOME` internal credentials/state (`control.token`, `credential.key`, `hosts.json`, `sessions.json`, `agent-access/`, `cloud-hosts/`, `storage-approvals.json`), `applicationRoot()`, or arbitrary Core-host paths outside permitted roots when called via `{ hostId: 'local', path }` or `{ local: true, path }` by `Secretary`.
  4. `authorization.ts` (Seat 02) preserves `Secretary`'s explicit app-admin operations (`messenger.state`, `chat.acknowledge`, `conversation.download-local` per `test/secretary-role-core-test.mjs`) while blocking `Secretary` from `ui.*` automation (`ui.click`, `ui.type`, `ui.drag`, `ui.wheel`, `ui.dom`, `ui.text`, `ui.screenshot`), `auth.agent-token`, `question.answer`, and `storage.approve`. Seat 03 (`index.ts`) independently enforces safe destination constraints on `ui.screenshot`.
  5. `canReadHostCredentials(id, principal)` (Seat 02) MUST require `isAppAdministrator(principal) || hostRights(id, principal).write` (removing the `manager` `hostId === id` bypass).
  6. `isHostReferencedByChannelStorage(hostId)` exported from `src/main/channel-storage-transport.ts` (Seat 12) MUST be checked by `domains/cloud-hosts.ts` (`host.remove`, Seat 04) before deleting a cloud host.

### §4.10 `LibrarySearchWorker` Protocol & Build Wiring (Seat 07)
- **Files**: `src/main/library/search-index.ts`, `src/main/library/search.ts`, new `src/main/library-search-worker.ts`, plus bundle entries in `electron.vite.config.ts`, `scripts/build-server.mjs`, and `scripts/package-server.mjs` (key `'library-search-worker'`, output `out/main/library-search-worker.js`).
- **Message Protocol & Compatibility**:
  - Request: `{ id: number, operation: 'syncRoot' | 'query' | 'removeRoot' | 'close', args: Record<string, unknown> }`
  - Response: `{ id: number, result?: unknown, error?: string }`
  - DB path: `path.join(APP_HOME, 'cache', 'library-search-index.sqlite')` (via `shared/core-paths.ts`, mode `0o600`, refuse symlinks).
  - **Sync vs Async Split**: Preserve synchronous read-only WAL `queryIndexedLocalRoots(...)` and `hasUnsyncedLocalRoots(...)` (for `queryLibrarySearchIndexFast`, `test/seven-performance-pillars-test.mjs`, and `test/commercial-core-perf-test.mjs`) using cached `prepare()` statements, and preserve in-process `syncLocalRoots` + `closeLibrarySearchIndex()` WAL/SHM truncate semantics for `commercial-core-perf-test.mjs`; add `syncLocalRootsAsync` / `queryIndexedLocalRootsAsync` routed through `library-search-worker.ts` for non-blocking `librarySearch` / `hubSearch`.
  - Features: Generation/cancellation token to abort stale queries, cached prepared statements, `(mtimeMs, bytes)` skip before reading file bytes, clean drain on `closeLibrarySearchIndex()`.

### §4.11 `bot:stream` Coalescing Contract (Seat 10 ↔ Seat 03)
- **Files**: `src/main/bot-bridge/grok-bot-native.ts` (Seat 10), `src/main/web/server.ts` (Seat 03).
- **Contract**: `bot:stream` `delta`/`chunk` events carry `{ kind: 'delta' | 'chunk', botId, messageId, text?: string, delta?: string }`. `web/server.ts` `enqueue()` MUST coalesce BOTH `text` (`prev.payload.text + payload.text`) and `delta` (`prev.payload.delta + payload.delta`) when merging consecutive frames.

### §4.12 Node ↔ Python Tunnel & Migration RPC Contract (Seat 04 ↔ Seat 05 ↔ Seat 08)
- **Files**: `src/main/tunnel.ts`, `src/main/employee-workspace-removal.ts`, `src/main/storage-migration.ts`, `Modules/Tunnel/{workspace_files,remote,agent_process,terminal,native_executor,migration_stream,transport}.py`.
- **Invariants**:
  1. `workspace_files.py` `remove-directory` supports `allowRoot: true` only when caller explicitly targets an employee workspace root that is NOT OS root, NOT homedir, NOT in `protectedPaths` (including ancestor containment check), and NOT a symlink.
  2. `remote.py` keeps its `TemporaryDirectory(prefix='.aexus-bot-tmp-', dir=root)` while active (preserving `Modules/Tunnel/tests/test_disconnect.py:31` assertion), while `workspace_files.py` `remove-directory` / `remove-empty-directory` (and `channel-delete-files`) ignores/skips active `.aexus-bot-tmp-*` state dirs or cleans stale `.aexus-bot-tmp-*` before `rmdir` on root removal so empty workspace deletion is never blocked.
  3. `workspace_files.py` `copy-commit` uses `os.replace` / `shutil.move` fallback when `os.link` raises `OSError` (`EXDEV` / `EACCES` / Windows cross-volume), and rejects symlinks/dangling symlinks and case-insensitive `.aexus-bot` paths across all platforms.
  4. `migration_stream.py` preserves identical JSON stderr line schema (`{ type: 'scan' | 'progress' | 'manifest' | 'error', ... }`) and `statfs` / `promote` / `cleanup` stdout JSON schema expected by `storage-migration.ts` / `migration-job.ts`.

---

## 3. Disjoint File-Ownership Summary

- **Seat 01**: `sessions.ts`, `delivery.ts`, `runtime.ts`, `chat-groups.ts`, `chat-group-store.ts`, `chat-questions.ts`, `group-*.ts`, `commands/{chat,engine}.ts`, `discussion-*.ts`, `dispatch-pool.ts`, `single-flight.ts`, `reply-receipts.ts`, `private-send-receipts.ts`; `shared/{chat-groups,group-*,chat-questions,activity,session-delta}.ts`.
- **Seat 02**: `authorization.ts`, `application-authority.ts`, `employee-authority.ts`, `agent-access.ts`, `agent-process-isolation.ts`, `approvals.ts`, `request-context.ts`, `host-access.ts`, `secret-box.ts`, `management*.ts`, `team-governance.ts`, `storage-governance.ts`, `storage/*.ts`, `domains/{shared-helpers,workspace-files}.ts`; `shared/{roles,management,storage-governance}.ts`.
- **Seat 03**: `index.ts`, `daemon.ts`, `server.ts`, `core-events.ts`, `core/dispatch/*.ts`, `fs/path-guard.ts`, `files.ts`, `web/*.ts`, `plugins/*.ts`, `domains/plugins.ts`, `preload/*.ts`; `shared/{plugins,plugin-access,plugin-windows,snapshot-wire}.ts`.
- **Seat 04**: `tunnel.ts`, `cloud-hosts.ts`, `domains/cloud-hosts.ts`, `cloud-native.ts`, `workspaces.ts`, `employee-workspace-removal.ts`, `host-connections.ts`, `windows-askpass.ts`, `remote-agent-*.ts`, `codex.ts`, `codex-executor.ts`, `codex-native.ts`, `uploads.ts`, `transfers.ts`, `terminal*.ts`; `shared/{remote,employee-host,transfers}.ts`.
- **Seat 05**: `Modules/Tunnel/*.py`, `Modules/Tunnel/windows/{askpass.cs,prepare-host.ps1}`.
- **Seat 06**: `store.ts`, `atomic-file.ts`, `read-cache.ts`, `history-writer.ts`, `direct-messages.ts`, `messenger.ts`, `message-*.ts`, `transcripts.ts`, `employee-{index,profile,context}.ts`, `runtime-lock.ts`; `shared/{store-changes,direct-messages,messenger*,message-*,transcript,preferences,types,text}.ts`.
- **Seat 07**: `library/*.ts`, `library-search-worker.ts` (new), `hub-search.ts`, `message-index*.ts`, `asset-index*.ts`, `assets.ts`, `asset-*.ts`, `file-*.ts`, `workspace-{catalog,pdf}.ts`, `media*.ts`; `shared/{library-api,asset-*,media,workspace-pdf,native-drag,voice-recording}.ts`; `electron.vite.config.ts`, `scripts/{build,package}-server.mjs`.
- **Seat 08**: `storage-migration.ts`, `channel-migration.ts`, `card-migrate.ts`, `chat-migrate.ts`, `migration-job.ts` (new), `employees.ts`, `clone-*.ts`, `conversation-*.ts`, `directory-*.ts`, `home-migration.ts`; `shared/{storage-migration,storage-folder,directory-names,conversation-*}.ts`.
- **Seat 09**: `engines/*.ts` (incl. `jsonl-rpc-client.ts`), `engine-*.ts`, `claude-provider.ts`, `native-*.ts`, `background-agent.ts`, `initialization*.ts`, `worker-processes.ts`, `scheduler/*.ts`, `script-monitor*.ts`; `shared/{engines,engine-*,scheduler,schedule-schema,script-monitors,native-worker,worker-controls}.ts`.
- **Seat 10**: `bot-bridge/*.ts`, `bot-workers.ts`, `bot-management.ts`, `resources/chrome-extension/*`; `shared/{bot-*,net-stream-tap,hub-agent,hub-entity}.ts`.
- **Seat 11**: `chats/**/*.ts`; `shared/{chats,chats-capabilities,chat-workflows,board-engine}.ts`.
- **Seat 12**: `channels.ts`, `channel-*.ts` (**excl. `channel-migration.ts`**), `domains/{employees-sessions,views-ui,messaging-channels,visual-governance,workers,chats,index}.ts`, `ui.ts`, `presentation.ts`, `api-*.ts`, `documentation-tool.ts`, `protocol-lines.ts`, `exec.ts`, `external.ts`, `platform.ts`, `resources.ts`, `scope.ts`, `shared-directory.ts`, `avatar-catalog.ts`, `notion-connector.ts`, `offscreen-render-pool.ts`, `native-file-drag.ts`, `image-*.ts`, `visual*.ts`, `bin/*`, `scripts/sync-manager-docs.mjs`; remaining `shared/*` files listed in `README.md`.
- **Seat 13**: `src/renderer/{index.html,plugin-host.html}`, `src/renderer/src/{main.tsx,App.tsx,api.ts,env.d.ts,voice-assets.d.ts,desktopQuit.ts,file-actions.ts,file-transfers.ts,message-time.ts,snapshot.ts,readSnapshot.ts,plugins.ts,pluginHost.tsx,scrollbars.ts,uiInspector.ts}`, `src/renderer/src/{i18n,state,navigation,web,utils,chat}/*`, core message/group/private components.
- **Seat 14**: `src/renderer/src/{library,office,styles}/*`, `src/renderer/src/components/{chats/*,bots/*,Bot*.tsx,Library*.tsx,Asset*.tsx,Channel*.tsx,Global*.tsx,Settings*.tsx,HomeView.tsx,CloneEmployeeForm.tsx,Storage*.tsx,...}`.
