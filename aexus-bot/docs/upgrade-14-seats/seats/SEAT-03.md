# SEAT-03: Path Guard, Plugin Sandbox, Main IPC & HTTP/WS/Web Server

---

## 1. Seat Identity & Wave
- **Seat**: `03`
- **Title**: Path Guard, Plugin Sandbox, Main IPC & HTTP/WS/Web Server
- **Execution Wave**: **Wave 1** (Publishes canonical `resolveSafePath` / `isInside(..., { realpath: true })` consumed by Seats 02/04/08/12, `store:changed` IPC/WS delta forwarding consumed by Seat 13, and `bot:stream` coalescing consumed with Seat 10).
- **Scope Boundary**: Strictly scoped to upgrading and fixing `Aexus-Bot` itself; do not introduce external project or cross-product view integrations.

---

## 2. Assigned Audit Findings

| Finding ID | Title | Exact Files, Symbols & Lines | Root Cause |
|---|---|---|---|
| `CAT1-08` (`web/server.ts`) | `web/server.ts` `bot:stream` coalescing reads `payload.delta` instead of `payload.text` | `src/main/web/server.ts`:274-276,358-367 | `grok-bot-native.ts` emits `bot:stream` `{ kind: 'delta', text: ... }` (`text` field), while `web/server.ts:364` merges only `payload.delta`, overwriting `text` with `{ ...prev.payload, ...payload }` and dropping intermediate Web UI streamed chunks. |
| `CAT2-01` (`index.ts` `ui.screenshot`) | `ui.screenshot` writes PNG to arbitrary Core-host path | `src/main/index.ts` (`setUiHandler`:481-497) | `ui.screenshot` calls `fsPromises.mkdir(dirname(path))` and `fsPromises.writeFile(path, image.toPNG())` for any `args?.path` without canonical containment, symlink checks, or `.png` / allowed-root validation. |
| `CAT2-02` | Plugin Sandbox Escape (`plugin.install` + `requireModule` in main process + unscoped `requestHost`) | `src/main/plugins/registry.ts`:16-36,56-62; `src/main/plugins/runtime.ts`:44-74; `src/main/core/dispatch/port.ts`:19-27; `src/main/server.ts`:204-216 | `pluginRuntime` loads `plugin.runtime` via `createRequire(__filename)` directly inside the Electron main process, exposes unscoped `requestHost` inheriting the active caller (including `operator`), and `installPlugin` copies external packages into `APP_HOME/plugins` without an explicit trust/signature gate. |
| `CAT2-05` (Node) | Dangling symlink arbitrary write escape & case-sensitive `.aexus-bot` check | `src/main/files.ts` (`workspacePath`:34-49, `write`:121); `src/main/fs/path-guard.ts` (`resolveSafePath`:52-86) | `workspacePath` walks up to the nearest existing ancestor (`while (!fs.existsSync(parent))`)—which skips a dangling symlink leaf inside the workspace pointing outside (e.g. `link -> /tmp/outside`)—and checks `.includes('.aexus-bot')` case-sensitively (`.AEXUS-BOT` bypasses on macOS/Windows). `resolveSafePath` also uses `fs.existsSync(next)` at line 69, which returns `false` for dangling symlinks and skips `lstatSync`. |
| `CAT2-06` (`path-guard.ts`) | Default lexical `isInside` enables symlink/alias boundary bypass | `src/main/fs/path-guard.ts` (`isInside`:40-46, `canonicalize`:11-33) | `isInside()` defaults `realpath` to `false` and `canonicalize()` uses `fs.existsSync(cursor)`, missing dangling symlinks at prefixes and letting lexical callers bypass workspace containment unless `realpath: true` is enforced cleanly. |
| `CAT2-07` (`server.ts`) | `session.list` / Core dispatch exposure on socket server | `src/main/server.ts`:429-433 (cross-check with Seat 12 `domains/employees-sessions.ts`) | `server.ts:429-433` filters `sessions` for `isGlobal(caller.principal)` (`Governor`) without scrubbing non-public store properties or enforcing `publicEmployee` projection parity. |
| `CAT2-08` | Plugin HTTP view wildcard CORS, unauthenticated `POST /rpc`, & cross-session Web proxy exposure | `src/main/plugins/runtime.ts` (`openPluginView`:85-139); `src/main/web/server.ts`:116-147 | `openPluginView` emits `access-control-allow-origin: *` (:94) and processes `POST /rpc` (:102-114) without calling `allowed()` or binding origin/header capability beyond URL token; `web/server.ts` plugin proxy (`grants.get(pluginId)`) fails to require authenticated session cookie match on non-opaque subresource requests or tightens frame/CORS headers inconsistently. |
| `CAT2-10` (`plugins/access.ts`) | Unlocked `pluginAccess` revision race | `src/main/plugins/access.ts`:19-44 | `pluginAccess` and `grantCreatedPluginResources` read-check-write `plugin-access.json` without an in-process serialization mutex, allowing concurrent calls with the same `expectedRevision` to overwrite each other's grants. |
| `CAT4-09` (IPC/WS) | `store:changed` full-store checks & 16ms serialization overhead | `src/main/index.ts`:642-656; `src/main/server.ts`:100-177; `src/main/web/server.ts`:265-270 | `index.ts:642-653` recalculates `resolveWindowBackgroundColor()` and `getZoomFactor()` on *every* `store:changed` regardless of `changes.fields`; `web/server.ts:266` drops `resync` when projecting `store:changed`. |
| `CAT6-11` | `plugins/runtime.ts` unhandled stream errors | `src/main/plugins/runtime.ts`:100,128 | `fs.createReadStream(file).pipe(res)` has no `.on('error', ...)` listener or `pipeline()`, crashing the Node main process if a plugin file disappears or is a directory. |

---

## 3. Disjoint File Ownership

### Writable Files (Exclusive to Seat 03)
- `src/main/index.ts`
- `src/main/daemon.ts`
- `src/main/server.ts`
- `src/main/core-events.ts`
- `src/main/core/dispatch/port.ts`
- `src/main/core/dispatch/registry.ts`
- `src/main/core/dispatch/types.ts`
- `src/main/fs/path-guard.ts`
- `src/main/files.ts`
- `src/main/web/auth.ts`
- `src/main/web/plugin-bridge.ts`
- `src/main/web/server.ts`
- `src/main/plugins/*.ts`
- `src/main/domains/plugins.ts`
- `src/preload/index.ts`
- `src/preload/plugin.ts`
- `src/preload/web.ts`
- `src/preload/native-webview.ts`
- `src/shared/plugins.ts`
- `src/shared/plugin-access.ts`
- `src/shared/plugin-windows.ts`
- `src/shared/snapshot-wire.ts`
- **New regression tests**: `test/seat-03-*.mjs`

### Forbidden Neighbor Files (Do NOT Modify)
- `src/main/authorization.ts`, `src/main/domains/shared-helpers.ts`, `src/main/host-access.ts` (Seat 02)
- `src/main/workspaces.ts`, `src/main/cloud-hosts.ts` (Seat 04)
- `src/main/runtime.ts`, `src/main/sessions.ts` (Seat 01)
- `src/main/store.ts`, `src/shared/store-changes.ts` (Seat 06)
- `src/main/domains/employees-sessions.ts` (Seat 12)
- Existing `test/*.mjs` / `test/*.cjs` files (read-only)

---

## 4. Cross-Seat Interface Contracts

### Inbound Dependencies
1. **Seat 06 (`shared/store-changes.ts`) & Seat 01 (`runtime.ts`)**: `store:changed` emits `{ revision, changes, resync? }`.
2. **Seat 10 (`grok-bot-native.ts`)**: `bot:stream` emits `{ kind: 'delta' | 'chunk', botId, messageId, text?, delta? }`.

### Outbound Guarantees
1. **To Seats 02/04/08/12 (`fs/path-guard.ts`)**:
   - `resolveSafePath(root, rel, options?)`: walks every segment via `lstatSync` (`{ throwIfNoEntry: false }`) so dangling symlinks are detected and rejected; supports optional `rejectReserved: true` (case-insensitive `.aexus-bot`, `.margin-reader`).
   - `isInside(root, candidate, { allowEqual?, realpath? })`: canonicalizes both `root` and `candidate` (including dangling symlink target checks when `realpath: true`).
2. **To Seat 13 (`index.ts` & `web/server.ts`)**:
   - Both Electron IPC and Web WS forward `{ revision: payload?.revision, changes: payload?.changes, ...(payload?.resync ? { resync: true } : {}) }`.

---

## 5. Detailed Upgrade & Refactoring Design

### 5.1 Fix `CAT2-05` (Node) & `CAT2-06` (`path-guard.ts`) — Dangling Symlink, Canonical `isInside`, & Case-Insensitive Metadata Guard (`path-guard.ts`, `files.ts`)
1. **`src/main/fs/path-guard.ts`**:
   - In `resolveSafePath(root, rel)`:
     - Replace `if (fs.existsSync(next))` at line 69 with `const lstat = fs.lstatSync(next, { throwIfNoEntry: false })`.
     - If `lstat?.isSymbolicLink()`: resolve target (`try { target = fs.realpathSync(next) } catch { throw Error('Dangling symlink is forbidden inside storage boundary') }`) and verify `isInside(canonicalRoot, target, { allowEqual: true })`.
     - Reject NUL bytes, `..`, and case-insensitive reserved segments (`.aexus-bot`, `.margin-reader`) when `{ rejectReserved: true }` is passed.
   - In `canonicalize(target)` (line 11): check `fs.lstatSync(cursor, { throwIfNoEntry: false })` instead of `fs.existsSync(cursor)` so dangling symlinks at any prefix are caught (`readlinkSync` + resolve) instead of silently ignored.
   - For `CAT2-06` (`isInside`:40-46): verify `isInside(root, candidate, { realpath: true })` handles symlinked ancestors, dangling symlinks, and macOS `/var` -> `/private/var` aliases deterministically, and expose/document `realpath: true` as the required security-boundary mode for Seats 02/04/08/12.
2. **`src/main/files.ts` (`workspacePath`:34-49)**:
   - Walk segment-by-segment from `root` using `lstatSync(..., { throwIfNoEntry: false })` (or delegate to `resolveSafePath` for the relative path after `directoryPath(root, value)`):
     - Reject ANY dangling symlink encountered along the path (`lstat?.isSymbolicLink()` where `realpathSync` throws `ENOENT` or resolves outside `canonicalRoot`).
     - At line 47, replace `.split(path.sep).includes('.aexus-bot')` with `.split(/[\\/]/).some(seg => seg.toLowerCase() === '.aexus-bot')` so `.AEXUS-BOT` / `.Aexus-Bot` cannot bypass on case-insensitive macOS/Windows filesystems.
     - Also reject writing directly to a symlink leaf (`lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()`).

### 5.2 Fix `CAT2-02` — Plugin Execution & Host Dispatch Isolation (`plugins/registry.ts`, `plugins/runtime.ts`, `core/dispatch/port.ts`)
1. **`src/main/plugins/runtime.ts`**:
   - Scope `requestHost` passed to `factory.createPlugin({ ..., requestHost })` so plugins cannot invoke arbitrary Core commands under an implicit `operator` context:
     - Validate that `requestHost` runs with explicit plugin-caller identity and enforces caller principal boundaries (never escalating above `requestContext().principal`).
     - Explicitly **permit** safe plugin-host operations required by existing contracts (`auth.whoami`, `chat.create`, `plugin.*`, and explicitly declared schema capabilities, preserving `test/secretary-role-core-test.mjs:19,107-110`), while **blocking** privileged control/mutation APIs (`auth.agent-token`, `auth.revoke`, `storage.approve`, `ui.*`, `settings.set`).
   - In `plugins/registry.ts` (`installPlugin`:56-62):
     - Validate plugin manifest + verify that `installPlugin` enforces `requireAppAdministrator()` + refuses symlinked manifests/entries (`lstatSync` check) and records install provenance (`source`, `sha256` digest of manifest + runtime + schema) in an install receipt; refuse loading `APP_HOME/plugins/<id>` if a tampered manifest fails schema/digest checks or if a built-in plugin with the same ID is shadowed (`pluginDirectories` priority: built-in plugins must not be shadowed by unverified `APP_HOME/plugins` unless explicitly allowed).
   - Isolate untrusted/installed plugin execution or enforce strict capability boundaries on `requestHost` + `fs` paths (`workspaceBase` / `workspace` only) and document/verify against `test/plugin-sandbox-test.cjs`.

### 5.3 Fix `CAT2-08` & `CAT6-11` — Plugin HTTP View Auth/CORS & Stream Error Handling (`plugins/runtime.ts`, `web/server.ts`)
1. **`src/main/plugins/runtime.ts:85-139`**:
   - **Remove wildcard CORS**: Remove `res.setHeader('access-control-allow-origin', '*')` at line 94! Instead, allow only the exact view origin (`http://127.0.0.1:${port}`) or `'null'` when serving opaque sandboxed frames, with `Vary: Origin`.
   - **Authenticate `POST /rpc` (:102-114)**: Call `allowed()` *before* parsing the request body, validate `Host === '127.0.0.1:' + port`, reject `Sec-Fetch-Site: cross-site`, and **when `req.headers.origin` is present** require `req.headers.origin === 'http://127.0.0.1:' + port` (rejecting untrusted browser origins with `403 Forbidden`), while allowing non-browser loopback calls (`req.headers.origin === undefined`) that already hold the per-view secret URL `/${token}/rpc` (preserving `test/secretary-role-core-test.mjs:109`).
   - **Handle stream errors (`CAT6-11`, lines 100 & 128)**: Replace `fs.createReadStream(file).pipe(res)` with `pipeline(fs.createReadStream(file), res, err => { if (err && !res.destroyed) res.destroy() })` (or attach `.on('error', ...)` before piping and check `statSync(file).isFile()`).
2. **`src/main/web/server.ts:116-147`**:
   - Require valid `auth.session(req)` cookie check in addition to `auth.valid(grant.session)` when `req.headers.origin` is `origin` (same-origin outer host page), binding the grant strictly to the issuing browser session (`grant.session.id === session.id`).

### 5.4 Fix `CAT2-01` (`index.ts`), `CAT2-07` (`server.ts`), `CAT2-10` (`plugins/access.ts`)
1. **`src/main/index.ts:481-497` (`ui.screenshot`)**:
   - Canonicalize `args?.path`: must be a non-empty `.png` absolute path, NOT inside `APP_HOME` or `applicationRoot()`, and NOT a symlink (`lstatSync` check on path and parent). Refuse overwriting existing symlinks.
2. **`src/main/server.ts:429-433`**:
   - Ensure `session.list` for non-operator global principals (`Governor`) projects `publicEmployee` (or strips internal fields like `nativeConfigRoot`, `remote`, `clonedContext` internals, `employeeCreations`, `access`) consistently with `test/governor-test.mjs` and `domains/employees-sessions.ts` (Seat 12).
3. **`src/main/plugins/access.ts:19-44`**:
   - Serialize `pluginAccess` and `grantCreatedPluginResources` through an in-process write mutex (`withPluginAccessLock`), re-reading `plugin-access.json` inside the lock before comparing `args.expectedRevision !== entry.revision`.

### 5.5 Fix `CAT1-08` & `CAT4-09` (`web/server.ts`, `index.ts`)
1. **`src/main/web/server.ts:358-367`**:
   - Coalesce BOTH `text` and `delta` on `bot:stream`:
     ```ts
     const mergedText = typeof prev.payload?.text === 'string' && typeof payload?.text === 'string'
       ? prev.payload.text + payload.text
       : payload?.text ?? prev.payload?.text
     const mergedDelta = typeof prev.payload?.delta === 'string' && typeof payload?.delta === 'string'
       ? prev.payload.delta + payload.delta
       : payload?.delta ?? prev.payload?.delta
     queue[idx] = {
       channel,
       payload: {
         ...prev.payload,
         ...payload,
         ...(mergedText !== undefined ? { text: mergedText } : {}),
         ...(mergedDelta !== undefined ? { delta: mergedDelta } : {}),
       },
       seq,
     }
     ```
   - At line 266 (`projectWsEvent`), preserve `resync` on `store:changed`:
     `event.channel === 'store:changed' ? { revision: event.payload?.revision, changes: event.payload?.changes, ...(event.payload?.resync ? { resync: true } : {}) } : ...`
2. **`src/main/index.ts:642-656`**:
   - Only recompute `resolveWindowBackgroundColor()` on `view:changed` or when `payload?.resync || !payload?.changes || payload.changes.fields.some(f => f === 'preferences' || f === 'viewAppearance')`.
   - Only check `pageZoom` when `payload?.resync || !payload?.changes || payload.changes.fields.includes('preferences')`.
   - Forward `{ revision: payload?.revision, changes: payload?.changes, ...(payload?.resync ? { resync: true } : {}) }` over IPC.

---

## 6. Verification Plan

1. **Existing Security, Path, Plugin & Web Tests** (read-only):
   ```sh
   npm run typecheck
   npm run build
   node test/path-guard-test.mjs
   node test/plugin-sandbox-test.cjs
   node test/plugin-content-access-test.mjs
   node test/web-server-test.mjs
   npm run test:plugins
   node test/architecture-boundaries-test.mjs
   ```
2. **Required New Regression Tests** (`test/seat-03-security-web-test.mjs`):
   - `CAT2-05`: Create a dangling symlink `workspace/escape -> /tmp/target-outside.txt`; assert both `resolveSafePath` and `workspacePath(..., write=true)` throw; assert `.AEXUS-BOT/evil` is rejected.
   - `CAT2-08` & `CAT6-11`: Verify plugin HTTP view omits `access-control-allow-origin: *`, rejects unauthenticated/cross-origin `POST /rpc`, and handles missing asset stream without crashing.
   - `CAT2-10`: Fire concurrent `pluginAccess` updates with identical `expectedRevision`; assert exactly one succeeds and the second fails with revision conflict.
   - `CAT1-08`: Send consecutive `bot:stream` `{ kind: 'delta', botId: 'b1', messageId: 'm1', text: 'Hel' }` + `{ kind: 'delta', botId: 'b1', messageId: 'm1', text: 'lo' }` through WebSocket coalescer; assert merged frame has `text: 'Hello'`.
   - `CAT4-09`: Verify `store:changed` IPC/WS preserves `{ revision, changes, resync? }` without full `Store` fields.
