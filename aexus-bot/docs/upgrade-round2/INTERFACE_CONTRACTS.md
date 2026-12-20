# Cross-Seat Interface Contracts & Architectural Boundaries (Round 2)

Every cross-seat interaction across **Seats `01`–`30`** MUST conform to the exact contracts and invariants below. Never modify an exported contract owned by another seat without keeping its published signature and invariants intact.

---

## §1. Global Architectural Invariants (`test/architecture-boundaries-test.mjs` & `AGENTS.md`)

1. **Zero Runtime Cycles**: Static TypeScript runtime import/export graph across `src/` MUST maintain **0 cycles** (`cycles: []` verified by `node test/architecture-boundaries-test.mjs`). Break cross-domain dependencies via dependency injection, callbacks, or leaf modules.
2. **Engine Contract Purity**: `src/main/engines/contract.ts` MUST NOT own Core registry maps (`live:Map`, `info:Map`, `privateTurns:Map`). `src/main/engines/session-support.ts`, `src/main/fs/path-guard.ts`, and `src/main/plugins/workspace-provision.ts` MUST remain dependency leaves.
3. **CLI-First Single Dispatcher**: Electron IPC (`src/main/index.ts`), Unix daemon socket (`src/main/server.ts`), and Web HTTP/WS (`src/main/web/server.ts`) all route through authenticated `handleRequest`. Renderer UI never bypasses Core authorization.
4. **Registry / CLI / Docs Parity**: `src/shared/api-registry.ts` MUST NOT be edited by Wave 1 seats. Any command, input, or permission flag change (including moving `USER_ONLY_APIS` / `HUMAN_ONLY_APIS` metadata into `COMMANDS`) MUST be coordinated with **Seat 17** (`Wave 2`) and pass `npm run docs:managers -- --check`.
5. **Worker Bundling**: Background workers (`asset-index-worker.ts`, `message-index-worker.ts`, `library-search-worker.ts`, and new `src/main/plugins/plugin-worker.ts`) resolve paths via `src/shared/core-paths.ts` (`APP_HOME`), avoid importing Renderer/Markdown pipelines where unneeded, and MUST be bundled in `electron.vite.config.ts`, `scripts/build-server.mjs`, and `scripts/package-server.mjs` (`Seat 14`).
6. **Fail-Closed Security & Identity Compatibility**: `isolated` mode or unsupported remote/OS targets MUST fail closed (`isolated -> trusted` or remote -> local downgrade is forbidden). Team, employee, `nativeSessionRefs`, and workspace IDs remain backward-compatible.

---

## §2. `EngineHost.onEnded` / `session:error` / `delivery.ts` Crash Settlement & `evictEndedSession` Barrier (`Seat 06` ↔ `Seat 07` ↔ `Seat 08`)

- **Files**: `src/main/engines/contract.ts`, `src/main/engines/{codex,claude,pi,cline,opencode}-runtime.ts`, `src/main/sessions.ts`, `src/main/runtime.ts`, `src/main/delivery.ts`.
- **Frozen Signatures**:
  ```ts
  export type EngineHost = {
    emit(channel: string, payload: any): void
    onEnded?: (id: string, reason?: string) => void
    // existing fields preserved
  }
  export function nextDelivery(
    current: ChatDelivery,
    patch: Partial<ChatDelivery> & { fromSessionEnd?: boolean },
    onlyPending?: boolean,
    terminalMetadata?: boolean,
  ): ChatDelivery | null
  ```
- **Invariants**:
  1. **Mid-Turn Unexpected Crash Recovery (`R2-GRP-01` / `CAT1-03` + `CAT1-01`)**:
     - When an engine runtime exits/disconnects unexpectedly mid-turn, `session:error` MUST NOT permanently lock `ChatDelivery` out of `'interrupted'` recovery.
     - Specifically:
       - Runtimes (`codex`, `claude`, `pi`, `cline`, `opencode`) pass explicit crash context or invoke `host.onEnded?.(id, reason)` for unexpected process/transport exits (without emitting a spurious non-unexpected `process_error` in `pi-client.ts:67` on clean `close()`).
       - In `runtime.ts` / `delivery.ts`: when `evictEndedSession` (`sessions.ts:595-597`) settles active/steered deliveries with `{ status: 'interrupted', error, fromSessionEnd: true }`, `nextDelivery()` transitions `'running' | 'failed'` deliveries to `'interrupted'` when `patch.status === 'interrupted' && patch.fromSessionEnd === true` (stripping the internal-only `fromSessionEnd` flag before persisting), so `retryableChatDelivery(delivery)` (`src/shared/chat-groups.ts:12`) evaluates **`true`**!
       - `sessions.ts` MUST NOT stamp `deliveredAt`/`readAt` until `continueDelivery()` + `invokeDriverSend()` succeed, and `runtime.ts:313` MUST NOT prematurely stamp `taskId` on `session:turn-start` before `driver.send()` returns if startup can still throw synchronously/pre-dispatch.
  2. **`evictEndedSession` Close Barrier (`R2-GRP-02`)**:
     - `sessions.ts` MUST maintain `closingSessions = new Map<string, Promise<void>>()` keyed by `cardId` (and call `closeRemoteAgentAccess(s.cardId)` inside `evictEndedSession`), awaiting `s.driver.close().catch(() => {})` (with bounded timeout, e.g., `5_000ms`) before `startSession({ cardId: s.cardId })` reopens pending messages or starts a new session on that `cardId`.
  3. **`acknowledgeGroupRequest` & `steerMessage` (`R2-GRP-03`)**:
     - `acknowledgeGroupRequest` `finally` (`sessions.ts:1266`) MUST call `dispatchQueued(s, sessionId)` even if `currentTask` changed mid-ack.
     - `steerMessage` MUST check `!s.ended && s.driver.isAlive?.() !== false && !s.privateInitialization`.
     - `retryChatMessage` and `reassignChatMessage` (`chat-groups.ts` / `group-delivery-ops.ts`) MUST execute read-modify-save + `routeChatMessage` inside `sending.run(message.id, ...)`.

---

## §3. `fs/path-guard.ts` Canonical Security API (`Seat 03` → `Seat 01`, `Seat 10`, `Seat 12`, `Seat 13`)

- **Owner**: `Seat 03` (`src/main/fs/path-guard.ts`).
- **Consumers**: `Seat 01` (`domains/shared-helpers.ts`, `storage/self-clean.ts`, `team-governance.ts`), `Seat 02` (`plugins/runtime.ts`), `Seat 03` (`index.ts`, `files.ts`), `Seat 10` (`workspaces.ts`, `uploads.ts`), `Seat 12` (`migration-job.ts`, `employees.ts`, `card-migrate.ts`), `Seat 13` (`conversation-attachments.ts`).
- **Frozen Exported Signatures**:
  ```ts
  export type PathInsideOptions = { allowEqual?: boolean; realpath?: boolean }
  export type ResolveSafePathOptions = { rejectReserved?: boolean }
  export type SafeScreenshotPathOptions = { appHome: string; appRoot: string; isPackaged?: boolean }
  export type SafeLocalDestinationOptions = {
    appHome?: string
    appRoot?: string
    isOperator?: boolean
    extraDeniedHomeRelPaths?: readonly string[]
  }

  export function safeLstat(target: string): fs.Stats | undefined
  export function hasReservedMetadataSegment(relPath: string): boolean
  export function canonicalizePath(target: string, depth?: number): string
  export function isInside(root: string, candidate: string, options?: PathInsideOptions): boolean
  export function resolveSafePath(root: string, rel?: string, options?: ResolveSafePathOptions): string
  export function assertSafeScreenshotPath(rawPath: unknown, options: SafeScreenshotPathOptions): string
  export function assertSafeLocalDestination(rawPath: unknown, options?: SafeLocalDestinationOptions): string
  export function openNoFollowWrite(
    targetPath: string,
    options?: { mode?: number; truncate?: boolean; exclusive?: boolean },
  ): number
  export function writeFileNoFollowSync(targetPath: string, data: string | Uint8Array, mode?: number): void
  export function writeFileNoFollow(targetPath: string, data: string | Uint8Array, mode?: number): Promise<void>
  ```
- **Invariants**:
  1. `resolveSafePath` (`Seat 03`) MUST still walk segment-by-segment even when an absolute `rel` passes through an external symlink (`path-guard.ts:134-139` fix), rejecting any internal dangling symlink or case-insensitive reserved segment (`.aexus-bot`, `.margin-reader`).
  2. `openNoFollowWrite` uses `fs.constants.O_WRONLY | fs.constants.O_CREAT | (truncate ? fs.constants.O_TRUNC : 0) | (exclusive ? fs.constants.O_EXCL : 0) | (fs.constants.O_NOFOLLOW ?? 0)` (verifying `fstatSync(fd).ino === lstatSync(targetPath).ino && !lstatSync(targetPath).isSymbolicLink()` on platforms without `O_NOFOLLOW`), securing `files.ts` / `ui.screenshot` (`Seat 03`), `uploads.ts:saveDownload` (`Seat 10`), and `media.ts` / `file-snapshots.ts` (`Seat 15`).
  3. `assertSafeLocalDestination(rawPath, options?)` exported directly from `src/main/fs/path-guard.ts` (`Seat 03`) defaults `options` (`appHome` -> `APP_HOME`, `appRoot` -> `applicationRoot()`) when omitted, so both `domains/shared-helpers.ts` (`Seat 01`) and `conversation-attachments.ts:downloadAttachmentLocal` (`Seat 13`, 1-arg or `{ appHome: APP_HOME }`) share the single canonical path/symlink/shell-RC/`LaunchAgents`/`.vscode` guard.

---

## §4. Out-of-Process Plugin Sandbox & Worker Bundling (`Seat 02` ↔ `Seat 14`)

- **Files**:
  - `Seat 02`: `src/main/plugins/plugin-worker.ts` (new), `src/main/plugins/runtime.ts`, `src/main/plugins/registry.ts`, `src/main/plugins/view-server.ts` (new), `src/main/core/dispatch/port.ts`.
  - `Seat 14`: `electron.vite.config.ts`, `scripts/build-server.mjs`, `scripts/package-server.mjs`.
- **Worker Entry & Bundling Contract**:
  - Entry filename: `src/main/plugins/plugin-worker.ts` -> bundled to **`out/main/plugin-worker.js`** under entry key `'plugin-worker'` in `electron.vite.config.ts` (`main.rollupOptions.input`), `scripts/build-server.mjs` (`entryPoints`), and `scripts/package-server.mjs` (`approvedResources` + `copy` list). (Note: `build:server` emits into `out/main/plugin-worker.js`, NOT `dist-server/`.)
  - Node permission & ASAR handling: `plugins/runtime.ts` spawns `plugin-worker.js` via `child_process.spawn(process.execPath, [...nodeFlags, workerBundlePath], { env: sanitizedWorkerEnv, stdio: ['pipe', 'pipe', 'pipe', 'ipc'], windowsHide: true, detached: false })` (`ELECTRON_RUN_AS_NODE=1` when under Electron). When Node `--experimental-permission` / `--permission` is enabled (`supportsNodePermissionFlag()`), `--allow-fs-read` MUST include the worker bundle / Electron `app.asar` path (if packaged inside ASAR) alongside `<pluginRoot>`, `<workspace>`, and `<workspaceBase>`, while `--allow-fs-write` grants only `<workspace>` and `<workspaceBase>` (with zero `--allow-child-process`, `--allow-worker`, or `--allow-addons`).
  - IPC Envelope (exact match to `SEAT-02.md`):
    ```ts
    export type PluginWorkerInit = {
      pluginId: string
      entryFile: string
      pluginRoot: string
      workspace: string
      workspaceBase?: string
      allowNetwork?: boolean
      declaredHostCommands: readonly string[]
    }
    export type PluginWorkerRequest =
      | { id: number; op: 'init'; payload: PluginWorkerInit }
      | { id: number; op: 'invoke'; method: string; args: Record<string, unknown> }
      | { id: number; op: 'dispose' }
    export type PluginWorkerCallback =
      | { id: number; op: 'hostRpc'; cmd: string; args?: Record<string, unknown> }
    export type PluginWorkerResponse =
      | { id: number; ok: true; result?: unknown }
      | { id: number; ok: false; error: string; code?: string }
    ```
- **Security Invariants**:
  1. **Zero `vm.compileFunction` in Main Process**: User-installed/untrusted plugins MUST execute inside the isolated `plugin-worker.js` child process (with stripped `childEnv()` secrets, `permission`/`fs` confinement where supported, and no access to main-process `store`, `control.token`, or `Electron` APIs).
  2. **Full-Package Digests**: `computePluginDigests` (`plugins/registry.ts`) walks and hashes **all** regular files in the installed plugin package (excluding `workspaces/` and `.install-receipts.json`), verifying digests before load.
  3. **Strict `hostCommands` Allowlist (`port.ts`)**: Replace denylist-only `isAllowedPluginHostCommand` fallback with an explicit safe allowlist (`auth.whoami`, `chat.create`, `plugin.list`, `plugin.describe`, `plugin.resources`, `plugin.call`, `messenger.state` / explicitly reviewed safe read commands); reject `terminal.*`, `host.exec`, `session.send`, `direct.send`, `card.create`, `workspace.write`, `transfer.*`, `external.open` unless explicitly approved; validate `args.employee` workspace membership whenever `args.employee` is supplied to `plugin.*`.
  4. **Plugin View Bounds**: `view-server.ts` enforces `allowed()` on static assets and `/_agents-bridge.js` as well as RPC/SSE endpoints, and enforces per-session + global caps with idle eviction on `openPluginView` HTTP servers.

---

## §5. `CurrentTask` / `SessionInfo` Sanitization Contract (`Seat 06` ↔ `Seat 03` ↔ `Seat 17`)

- **Files**: `src/main/sessions.ts` (`Seat 06`), `src/main/server.ts` (`Seat 03`), `src/main/domains/employees-sessions.ts` (`Seat 17`).
- **Contract**:
  ```ts
  export type PublicTaskInfo = {
    messageId: string
    startedAt: number
    runId?: string
    sourceView?: string
    directMessageId?: string
    requestedBy?: string
  }
  ```
- **Invariants**:
  1. `sessionInfo()` and `sessionSnapshot()` (`Seat 06` `sessions.ts:1167,1203`) MUST return sanitized `PublicTaskInfo` (scrubbing `delegation.credentialHash` and `delegation.globalGrantId`), or provide `sanitizeTaskForProjection(task)` consumed by `server.ts:469` (`Seat 03`) and `domains/employees-sessions.ts:291,306-313,450` (`Seat 17`).
  2. Internal dispatch (`live.get(id).currentTask`) retains full `Delegation` in memory only for Core authorization checks and is never serialized over IPC, Unix socket, or Web HTTP/WS responses.

---

## §6. `readStoreReadOnly()` & `store:changed` Delta/Epoch Contract (`Seat 05` ↔ `Seat 06` ↔ `Seat 03` ↔ `Seat 04` ↔ `Seat 24`)

- **Files**: `src/shared/store-changes.ts`, `src/main/store.ts` (`Seat 05`), `src/main/messenger.ts` (`Seat 05`), `src/main/runtime.ts` (`Seat 06`), `src/main/index.ts` (`Seat 03`), `src/main/web/server.ts` (`Seat 04`), `src/main/hub-search.ts` (`Seat 14`), `src/renderer/src/{state/appStore,web/transport}.ts` (`Seat 24`).
- **Wire & Search Contracts**:
  ```ts
  export type StoreChangedEvent = {
    revision: number
    changes?: StoreChanges
    resync?: boolean
  }
  export function messengerRequest(
    command: string,
    args?: Record<string, any>,
    signal?: AbortSignal,
  ): Promise<any> // Seat 05 -> Seat 14 (hub-search.ts)
  ```
- **Invariants**:
  1. `store.ts` (`Seat 05`) adds a microtask/tick-scoped stat memo to `readStoreReadOnly()` (invalidated immediately by `writeStore` / `updateStore` / `invalidateCachedJsonFile`) and writes `sessions.json` with `.previous` fallback on structural writes.
  2. `messengerRequest` (`Seat 05`) accepts an optional 3rd parameter `signal?: AbortSignal` and propagates cancellation into `messenger.search` (`Seat 14` `hub-search.ts`) so `withSoftTimeout` aborts underlying search work.
  3. **Per-Seat `readStore()` -> `readStoreReadOnly()` Migration**: Every seat MUST replace read-only `readStore()` calls inside its own writable files with `readStoreReadOnly()`, reserving `readStore()` strictly for callers that mutate the returned `Store` object.
  4. `web/server.ts` (`Seat 04`) queue coalescing MUST preserve `Math.max(prev.revision, next.revision)` when merging a structural `store:changed` (`revision > 0`) with a preferences-only `store:changed` (`revision === 0`), never overwriting `revision` with `0`.
  5. `renderer/src/web/transport.ts` (`Seat 24`) MUST reset `lastEventSeq = value.seq` when `ready.seq < lastEventSeq` (or on `store:changed` `resync: true` epoch mismatch) so server restarts never leave the client permanently stuck resyncing.

---

## §7. Node ↔ Python Tunnel & Migration RPC Contract (`Seat 10` ↔ `Seat 11` ↔ `Seat 12` ↔ `Seat 13`)

- **Files**:
  - `Seat 11`: `Modules/Tunnel/{workspace_files,workspace_transfer,migration_stream,remote,agent_process,terminal,native_executor,transport}.py`
  - `Seat 10`: `src/main/{tunnel,cloud-hosts,uploads,transfers,terminal-windows,employee-workspace-removal}.ts`
  - `Seat 12`: `src/main/{migration-job,storage-migration}.ts`
  - `Seat 13`: `src/main/{channel-migration,conversation-workspaces}.ts`
- **Invariants**:
  1. **`workspace_files.py` Decomposition & `transport.source_line()` Order (`Seat 11`)**: Transfer/staging/channel-cleanup handlers may be extracted into `Modules/Tunnel/workspace_transfer.py` with **zero circular top-level imports** between `workspace_files.py` and `workspace_transfer.py`; `transport.source_line()` MUST concatenate `workspace_files.py` **preceding** `workspace_transfer.py` in the single-stream stdin bundle so shared path/guard definitions (`locate`, `safe_internal_symlink`, `version`) are defined before `workspace_transfer.py` executes.
  2. **`copy-read` Response (`workspace_files.py` / `workspace_transfer.py` <-> `uploads.ts`)**: `copy-read` MUST return `{ data: string, bytes: number, modifiedAt: number, totalBytes?: number, sha256?: string }` so `downloadChunk` (`uploads.ts:110`) verifies `modifiedAt` and chunk/commit integrity without double round-trips.
  3. **`do_promote` Response (`migration_stream.py` <-> `storage-migration.ts`)**: `do_promote` MUST return `{ promoted: true, path: str(target.resolve()), promotedEntries: string[] }` (the top-level entry names moved into `targetDir` in `bind` mode).
  4. **`remove-directory` & `.aexus-bot-tmp-*` (`workspace_files.py` / `workspace_transfer.py` + `remote.py` <-> `employee-workspace-removal.ts`)**:
     - `workspace_files.py:locate()` checks `(original_root / value).is_symlink()` **before** resolving `root = original_root.resolve()`, uses `os.path.normcase` on Windows for `protected` & `do_cleanup`, and rejects case-insensitive `.aexus-bot`, `.margin-reader`, `.aexus-channel`, `.aexus-channel-migrate-*`.
     - `remote.py` keeps `.aexus-bot-tmp-*` while active (`test_disconnect.py:31`), and `remove-directory` / `remove-empty-directory` cleans/skips `.aexus-bot-tmp-*` on root teardown so workspace removal never fails `ENOTEMPTY`.
  5. **Safe `bind` & Error Propagation (`Seat 12` + `Seat 13`)**:
     - `channel-migration.ts` MUST propagate remote `channel-tree-inventory` errors (never silently commit 0 items and delete source!).
     - Empty-dir `bind` in `storage-migration.ts` & `migration_stream.py` MUST NOT delete a pre-existing empty target directory until rename/commit safety is guaranteed (or MUST recreate it on rollback before `remotePromoted` / `wasExistingEmptyDir` flips).
     - `storage-migration.ts` spawns `migration_stream.py` with `{ detached: process.platform !== 'win32', windowsHide: true }` so `terminateTree` reaps child `ssh` processes cleanly.
  6. **SSH Flag & Path Quoting (`Seat 10` `terminal-windows.ts` + `Seat 11` `transport.py`)**: Both quote `UserKnownHostsFile="<path>"`, use `-o BatchMode=yes`, `-o NumberOfPasswordPrompts=1`, `-o IdentitiesOnly=yes`, `-o ServerAliveCountMax=2`, and `migration_stream.py` uses PowerShell `-EncodedCommand` on Windows.

---

## §8. `ExtensionBridgeServer` ↔ Chrome Extension Mutual Pairing Auth (`Seat 18` ↔ `Seat 19`)

- **Files**: `src/main/bot-bridge/ext-ws-server.ts`, `src/main/bot-bridge/chrome-transport.ts`, `resources/chrome-extension/{manifest.json,background.js}` (`Seat 18`); `src/main/bot-bridge/{native-host,client,transport}.ts` (`Seat 19`).
- **Frozen Helper (`Seat 19`)**: `isUsingIsolatedTestHome(): boolean` exported from `src/main/bot-bridge/native-host.ts` keeps its exact signature.
- **Mutual Auth Contract (`R2-SEC-01`, aligned with `SEAT-18.md`)**:
  1. `ExtensionBridgeServer` loads or atomically creates (`0o600`) a persistent 32-byte hex pairing token at `path.join(process.env.AEXUS_BOT_HOME || APP_HOME, 'chats-web', 'ext-bridge-token.json')` (with optional `{ authToken?, tokenFile? }` constructor overrides for tests), exposes a `pairingToken` getter, and validates `Host` header (`127.0.0.1:<port>` / `localhost:<port>`) on WS upgrade.
  2. **Mutual HMAC Challenge-Response (`hello` / `challenge` / `helloAck`)**:
     - Remove the unauthenticated `!origin` immediate-bind bypass (`ext-ws-server.ts:130-133`): every peer MUST authenticate within the `4000ms` handshake timer before `this.bind(...)`.
     - Server sends `{ type: 'challenge', serverNonce, protocolVersion }` on WS open; client computes `authProof = HMAC-SHA256(pairingToken, "client:" + serverNonce + ":" + clientNonce)` and sends `{ type: 'hello', ..., clientNonce, authProof }` (validated via `crypto.timingSafeEqual` on fixed 32-byte buffers, closing on mismatch with `1008` / `CHROME_RELAY_AUTH_REQUIRED`).
     - Server replies `{ type: 'helloAck', serverProof: HMAC-SHA256(pairingToken, "server:" + clientNonce + ":" + serverNonce) }`, which `resources/chrome-extension/background.js` verifies via `crypto.subtle` before accepting `getCookies`, `fetchImageDataUrl`, `botPage`, or `tabOp`.
  3. **Authorized Mock-Extension Test Harness Update (`Seat 18`)**: Because `ExtensionBridgeServer` no longer binds unauthenticated `!origin` WS clients, **Seat 18** is authorized to make the narrow WS `hello` handshake update (completing the `challenge` -> `authProof` / `authToken` handshake) in the **4 mock-extension test harnesses** (`test/chats-cdp-ext-test.mjs`, `test/chats-core-test.mjs`, `test/dot-grok-decouple-core-test.mjs`, `test/seat-10-bot-bridge-and-workers-test.mjs`) while preserving all existing assertions intact.
  4. `manifest.json` MUST drop `"https://*/*"` and plaintext `"http://*"` provider wildcards, retaining only explicit HTTPS provider & CDN origins (`https://chatgpt.com/*`, `https://claude.ai/*`, `https://gemini.google.com/*`, `https://grok.com/*`, `https://x.com/*`, `https://chat.deepseek.com/*`, `https://kimi.moonshot.cn/*`, `https://www.doubao.com/*`, `https://tongyi.aliyun.com/*`, etc.), and `fetchImageDataUrl` MUST reject loopback/RFC1918/link-local hosts.

---

## §9. Renderer `appStore` & `sessionStore` Selectors + Optional `store?: Store` Transition (`Seat 24` Wave 3a → `Seats 25..30` Wave 3b)

- **Owner (`Wave 3a`)**: `Seat 24` (`src/renderer/src/state/appStore.ts`, `src/renderer/src/state/sessionStore.ts`, `src/renderer/src/App.tsx`).
- **Consumers (`Wave 3b`)**: `Seat 25` (`GroupConversationCore`, `PrivateConversation`), `Seat 26` (`LibraryView`), `Seat 27` (`ChatsView`, `BoardSubpage`, `BoardTurnList`), `Seat 28` (`WebAiSubpage`), `Seat 29` (`HomeView`, `ChannelConversation`, `BotChannelConversation`, `DotGrokConversation`), `Seat 30` (`SettingsPanel`, `SettingsSchedulesView`, `CloneEmployeeForm`, `StorageMigrationModal`).
- **Frozen Selector Exports (`src/renderer/src/state/appStore.ts` & `sessionStore.ts`)**:
  ```ts
  // src/renderer/src/state/appStore.ts
  export function useStoreSnapshot(): Store
  export function usePreferencesSlice(): Preferences
  export function useEmployeesMap(): ReadonlyMap<string, StoredSession>
  export function useEmployeeIds(): readonly string[]
  export function useEmployeeEngines(): Readonly<Record<string, Engine>>
  export function useEmployeeById(id: string | undefined): StoredSession | undefined // stabilized via useCallback(..., [id])
  export function useAvatarCatalog(): AvatarCatalogState | undefined
  export function useLastEmployeeTemplate(): StoredSession | undefined

  // src/renderer/src/state/sessionStore.ts
  export function useSessionSummaries(): Session[]
  export function useSessionByCardId(id: string | undefined): Session | undefined
  ```
- **Transition Rule**:
  1. In **Wave 3a**, `Seat 24` fixes `useEmployeeById` closure stability (`useCallback`), adds `useLastEmployeeTemplate()`, preserves `useSessionSummaries()` / `useSessionByCardId()`, extracts `App.tsx` shell helpers, and makes `store?: Store` **optional** in `App.tsx` host call sites without breaking existing Wave 3b components that haven't migrated yet.
  2. In **Wave 3b**, **Seats `25`–`30`** remove all remaining root `store: Store` props from `HomeView`, `ChatsView`, `ChannelConversation`, `LibraryView`, `DotGrokConversation`, `SettingsPanel`, `GroupConversationCore`, and `PrivateConversation`, reading directly from `usePreferencesSlice()`, `useEmployeesMap()`, `useEmployeeById()`, `useEmployeeIds()`, `useEmployeeEngines()`, `useAvatarCatalog()`, `useLastEmployeeTemplate()`, `useSessionSummaries()`, and `useSessionByCardId()`.
