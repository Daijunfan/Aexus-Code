# SEAT-03: Electron Main, IPC, Daemon Socket Server & Path Guard

---

## 1. Seat Identity & Wave
- **Seat**: `03`
- **Title**: Electron Main (`index.ts` -> `electron/*`), IPC, Daemon Socket Server & Path Guard (`assertSafeLocalDestination`, `openNoFollowWrite`)
- **Execution Wave**: **Wave 1** (Foundational host & filesystem security leaf; zero upstream seat dependencies. Produces canonical `src/main/fs/path-guard.ts` helpers consumed in Wave 1 by Seat 01 and in Wave 2 by Seats `02`, `10`, `12`, `13`, `15`.)
- **Scope Boundary**: Strictly scoped to `Aexus-Bot` (`0.58.1` on `main`). Preserve Electron background-start / hidden-window rules (`AEXUS_BOT_HIDDEN`, `AEXUS_BOT_OFFSCREEN`, `AEXUS_BOT_BACKGROUND_START`, `AEXUS_BOT_HEADLESS`). Do NOT modify `src/shared/api-registry.ts`.

---

## 2. Assigned Audit Findings

| Finding ID | Origin | Severity | Title | Exact Files, Symbols & Lines | Root Cause |
|---|---|---|---|---|---|
| `CAT2-01` + `R2-SEC-08` (TOCTOU) | Round 1 Partial + Round 2 Medium | **High** | `ui.screenshot` & `files.ts` lack `O_NOFOLLOW` write atomicity; `path-guard.ts` needs canonical `assertSafeLocalDestination` + `openNoFollowWrite` | `src/main/index.ts`:484-505; `src/main/files.ts`:144-146; `src/main/fs/path-guard.ts`:134-139,194-252 | (1) `index.ts:501-504` checks `safeLstat(safePath)?.isSymbolicLink()` then calls `fsPromises.writeFile(safePath)` without `O_NOFOLLOW` (TOCTOU race). (2) `files.ts:144,146` writes without `O_NOFOLLOW`. (3) `resolveSafePath:134-139` skips segment-level dangling-symlink checks when an absolute path enters through an external symlink pointing to an internal dangling symlink. (4) `path-guard.ts` should expose canonical `assertSafeLocalDestination` and `openNoFollowWrite` for Seat 01/10/13. |
| `R2-SEC-03` (`server.ts`) | Round 2 High | **High** | `server.ts:469` leaks `currentTask.delegation.credentialHash` & `globalGrantId` in `session.list --live` | `src/main/server.ts`:462-472 | For non-administrator `Manager`/`Employee` callers, `session.list --live` forwards raw `item.currentTask` (containing `delegation.credentialHash` and `delegation.globalGrantId`), leaking SHA-256 token digests and internal grant IDs. |
| `R2-SEC-08` (`index.ts`) | Round 2 Medium | **Medium** | `index.ts` strict URL check & unvalidated `ui:response` IPC object | `src/main/index.ts`:413,586 | (1) `L586` compares `url !== expected` by raw string equality instead of normalized URL/origin+pathname, which breaks on trailing slash variations in `REMOTE_WEB_URL`. (2) `L413` (`ui:response`) reads `a.id` without verifying `a && typeof a === 'object'`, risking uncaught `TypeError` in `ipcMain.on`. |
| `CAT1-08` / `CAT4-09` (minor) | Round 1 Partial | **Low** | `index.ts:646-649` computes `store:changed` diff flags on every Core event | `src/main/index.ts`:645-675 | Computes `fullStoreResync`, `prefsChanged`, and `appearanceChanged` unconditionally even for non-`store:changed` events (`terminal:data`, `session:message`, etc.). |
| `R2-CLN-03` (`index.ts` & `server.ts` monoliths) | Round 2 Net-New | **Medium** | `index.ts` (811 LOC) & `server.ts` (695 LOC) mix tray, IPC, visual capture, follow streams, and socket dispatch | `src/main/index.ts`:1-811; `src/main/server.ts`:1-695 | `index.ts` mixes Electron tray/background persistence, visual HTML rendering (`L337-378`), IPC/protocol handlers (`L388-458,622-631`), and window lifecycle. `server.ts` mixes socket transport, follow stream multiplexers (`L563-654`), `handleDirectSend` (`L298-365`), and `session.list` projection (`L432-473`). |

---

## 3. Disjoint File Ownership

### Writable Files (Exclusive to Seat 03 — 11 existing + decomposed modules + test)
- `src/main/core-events.ts`
- `src/main/daemon.ts`
- `src/main/files.ts`
- `src/main/fs/path-guard.ts`
- `src/main/index.ts`
- `src/main/presentation.ts`
- `src/main/server.ts`
- `src/main/ui.ts`
- `src/preload/index.ts`
- `src/preload/native-webview.ts`
- `src/shared/snapshot-wire.ts`
- `src/main/electron/tray.ts` **(new — extracted tray/background persistence from `index.ts`)**
- `src/main/electron/ipc.ts` **(new — extracted IPC & `agents-media` protocol handlers from `index.ts`)**
- `src/main/electron/visual-render.ts` **(new — extracted `renderVisualHtmlToPng` from `index.ts`)**
- `src/main/server-follow.ts` **(new — extracted follow stream multiplexers & `handleDirectSend` from `server.ts`)**
- `test/seat-03-r2-electron-ipc-path-guard-test.mjs` **(new)**

### Forbidden Neighbor Files (Do NOT Modify)
- `src/main/web/*.ts`, `src/preload/web.ts` (Seat 04)
- `src/main/sessions.ts`, `src/main/runtime.ts` (Seat 06)
- `src/main/domains/shared-helpers.ts`, `src/main/authorization.ts` (Seat 01)
- `src/main/domains/employees-sessions.ts`, `src/shared/api-registry.ts` (Seat 17)
- `src/main/offscreen-render-pool.ts` (Seat 15)
- `src/main/bot-bridge/electron-host.ts` (Seat 20)
- Existing `test/seat-03-security-web-test.mjs` (read-only)

---

## 4. Cross-Seat Interface Contracts

### Inbound Dependencies
1. **Seat 05 (`src/main/store.ts`)**: `readStoreReadOnly()`.
2. **Seat 01 (`src/main/authorization.ts`)**: `isAppAdministrator`, `canReadEmployee`, `visibleEmployees`, `publicEmployee`.

### Outbound Guarantees (`src/main/fs/path-guard.ts` — Frozen Wave-1 Contract)
Consumed by Seat 01 (`shared-helpers.ts`), Seat 02 (`plugins/*`), Seat 10 (`uploads.ts`), Seat 12 (`migration-job.ts`), Seat 13 (`conversation-attachments.ts`), Seat 15 (`media.ts`, `file-snapshots.ts`):
```ts
export type SafeLocalDestinationOptions = {
  appHome?: string
  appRoot?: string
  homeDir?: string
  isOperator?: boolean
  extraDeniedHomeRelPaths?: readonly string[]
}
export function isInside(root: string, candidate: string, options?: PathInsideOptions): boolean
export function canonicalizePath(target: string, depth?: number): string
export function resolveSafePath(root: string, rel?: string, options?: ResolveSafePathOptions): string
export function assertSafeScreenshotPath(rawPath: unknown, options: SafeScreenshotPathOptions): string
export function assertSafeLocalDestination(
  rawPath: unknown,
  options?: SafeLocalDestinationOptions,
): string
export function openNoFollowWrite(
  targetPath: string,
  options?: { mode?: number; truncate?: boolean; exclusive?: boolean },
): number
export function writeFileNoFollowSync(targetPath: string, data: string | Uint8Array, mode?: number): void
export function writeFileNoFollow(targetPath: string, data: string | Uint8Array, mode?: number): Promise<void>
```
- **Invariants**:
  1. `openNoFollowWrite` opens using `fs.constants.O_WRONLY | fs.constants.O_CREAT | (truncate ? fs.constants.O_TRUNC : 0) | (exclusive ? fs.constants.O_EXCL : 0) | (fs.constants.O_NOFOLLOW ?? 0)` (on platforms without `O_NOFOLLOW`, performs `lstatSync` + `fstatSync` inode/device identity verification immediately after open), preventing symlink-swap TOCTOU races.
  2. `resolveSafePath` re-walks segments even when `path.isAbsolute(rel)` resolves through an external symlink (`L134-139`) so internal dangling symlinks cannot slip past.
  3. `assertSafeLocalDestination(rawPath, options?)` keeps `options?: SafeLocalDestinationOptions` **optional** (defaulting `appHome` from `process.env.AEXUS_BOT_HOME || path.join(os.homedir(), '.aexus-bot')` and `homeDir` from `os.homedir()`), so both 1-arg and 2-arg callers compile cleanly without `TS2554`.
  4. `server.ts` scrubs `currentTask` via `sanitizePublicCurrentTask(item.currentTask)` (dropping `delegation.credentialHash` and `delegation.globalGrantId`, preserving `messageId`, `startedAt`, `runId`, `sourceView`, `directMessageId`, and `delegation.requestedBy`).

---

## 5. Detailed Upgrade & Refactoring Design

### 5.1 Harden `src/main/fs/path-guard.ts` & `src/main/files.ts`
1. **Fix `resolveSafePath` External-Symlink Edge (`L134-139`)**:
   - In `path-guard.ts:134-139`, after computing `relativeInput = path.relative(canonicalRoot, realAbs)`, always run the segment-by-segment `safeLstat` loop (`L152-178`) if `realAbs !== canonicalRoot` — and when `canonicalizePath(absInput)` resolves an existing prefix with a dangling suffix, check the raw suffix segments against `canonicalRoot` as well so an external symlink pointing to `<canonicalRoot>/dangling-link` is caught and rejected.
2. **Add `assertSafeLocalDestination` & `openNoFollowWrite` / `writeFileNoFollow*`**:
   - Extract the shared symlink-ancestor walk (`assertNoSymlinksAlongPath`) used by both `assertSafeScreenshotPath` and `assertSafeLocalDestination`.
   - `assertSafeLocalDestination(rawPath, options?: SafeLocalDestinationOptions)` defaults `appHome` from `process.env.AEXUS_BOT_HOME || path.join(os.homedir(), '.aexus-bot')` and `homeDir` from `os.homedir()` when omitted, and validates: non-empty string, no NUL byte, `path.isAbsolute`, parent directory exists and is a real directory (`realpathSync` + `statSync().isDirectory()`), no leaf/ancestor dangling symlink or leaf symlink, outside `resolvedAppHome` & `options?.appRoot` (when provided), and for `!options?.isOperator`, outside `DEFAULT_SENSITIVE_HOME_REL_PATHS` (`.ssh`, `.aws`, `.gnupg`, `.kube`, `.docker`, `.netrc`, `.npmrc`, `.pypirc`, `.zshrc`, `.zshenv`, `.zprofile`, `.bashrc`, `.bash_profile`, `Library/Keychains`, `Library/LaunchAgents`, `Library/Application Support`, `.vscode`, etc.) + `extraDeniedHomeRelPaths`.
   - `openNoFollowWrite` uses `O_NOFOLLOW` where available and verifies `fstatSync(fd).ino === lstatSync(targetPath).ino && !lstatSync(targetPath).isSymbolicLink()`, closing `fd` and throwing `EACCES`/`ELOOP` if a race occurred.
3. **Update `src/main/files.ts:144-146`**:
   - Replace `fs.writeFileSync(...)` with `writeFileNoFollowSync(...)` after `workspacePath` validation so local workspace file writes are immune to post-check symlink swap.

### 5.2 Harden `server.ts` Projection & Extract `server-follow.ts` (`src/main/server.ts`, `src/main/server-follow.ts`)
1. **Scrub `currentTask.delegation` in `server.ts:462-472`**:
   - Add `sanitizeCurrentTask(task: CurrentTask | undefined)` (compatible with Seat 06's `sessions.ts` and Seat 17's `employees-sessions.ts` projection):
     ```ts
     function sanitizeCurrentTask(task: any) {
       if (!task || typeof task !== 'object') return task
       const delegation = task.delegation
       return {
         messageId: task.messageId,
         startedAt: task.startedAt,
         ...(task.runId ? { runId: task.runId } : {}),
         ...(task.sourceView ? { sourceView: task.sourceView } : {}),
         ...(task.directMessageId ? { directMessageId: task.directMessageId } : {}),
         ...(delegation?.requestedBy ? { delegation: { requestedBy: delegation.requestedBy } } : {}),
       }
     }
     ```
   - Apply `sanitizeCurrentTask(item.currentTask)` in `session.list --live` for non-operator principals (`L469`, and optionally for `isAppAdministrator` too since `credentialHash`/`globalGrantId` are internal security artifacts).
2. **Decompose `server.ts` (695 LOC -> ~430 LOC)**:
   - Extract `handleDirectSend` (`L298-365`) and `follow` socket multiplexers (`L563-654`) into `src/main/server-follow.ts`, keeping 0 cycles in `test/architecture-boundaries-test.mjs`.

### 5.3 Decompose `index.ts` -> `electron/*` & Fix Navigation / IPC / `ui.screenshot` TOCTOU
1. **Modular Extraction (`src/main/index.ts`: 811 LOC -> ~420 LOC)**:
   - `src/main/electron/tray.ts`: Tray creation, `syncBackgroundTray`, `syncBackgroundPersistence`, `powerSaveBlocker` acquire/release, background window bounds persistence (`L97-217`, `L600-616`).
   - `src/main/electron/visual-render.ts`: `renderVisualHtmlToPng` (`L337-378`) invoking `OffscreenRenderPool`.
   - `src/main/electron/ipc.ts`: `ipcMain.handle('api:request')`, `ipcMain.on('ui:response')`, `ipcMain.on('renderer:ready')`, `protocol.handle('agents-media', ...)` (`L388-458`, `L622-631`).
2. **Fixes inside `index.ts` & `electron/ipc.ts`**:
   - **`ui.screenshot` (`L500-505`)**: Replace `safeLstat` + `fsPromises.writeFile` with `await writeFileNoFollow(safePath, image.toPNG(), 0o600)`.
   - **`ui:response` (`L413`)**: Guard `if (!a || typeof a !== 'object' || typeof a.id !== 'string') return`.
   - **`will-navigate` (`L586`)**: Compare normalized URLs (`new URL(url)` vs `new URL(expected)`: require identical `origin`, `pathname` ignoring trailing `/` mismatch only on `REMOTE_WEB_URL` root, and protocol; reject `file://` if `REMOTE_WEB_URL` is set, and reject `http(s)://` in local mode unless matching `ELECTRON_RENDERER_URL` origin).
   - **`store:changed` gating (`L646-654`)**: Move `fullStoreResync`/`prefsChanged`/`appearanceChanged` computation inside `if (channel === 'store:changed')` so high-frequency stream events skip array/field inspection.
3. Check zero `readStore()` calls remain across Seat 03 files (`readStoreReadOnly()` only).

---

## 6. Verification Plan

1. **Existing Regression Checks** (read-only):
   ```sh
   npm run typecheck
   npm run build
   npm run build:server
   node test/seat-02-security-test.mjs
   node test/seat-03-security-web-test.mjs
   node test/architecture-boundaries-test.mjs
   ```
2. **New Regression Suite (`test/seat-03-r2-electron-ipc-path-guard-test.mjs`)**:
   - **Test 1 (`openNoFollowWrite` / `writeFileNoFollow` Symlink Rejection)**: Create a symlink at target path (and dangling symlink) and assert `openNoFollowWrite` / `writeFileNoFollow` throws and never overwrites the symlink target. Verify normal writes succeed with mode `0o600`.
   - **Test 2 (`resolveSafePath` External-Symlink -> Internal Dangling Symlink)**: Create an external symlink pointing to a workspace containing a dangling symlink, pass an absolute path through the external symlink to `resolveSafePath`, and assert it throws `'Dangling symlink is forbidden'`.
   - **Test 3 (`server.ts` `session.list --live` Scrubbing)**: Start Core server with a live session having `currentTask.delegation = { requestedBy, globalGrantId: 'gg-1', requestId: 'req-1', credentialHash: 'deadbeef' }`, invoke `session.list { live: true }` as a Manager/Employee, and assert `credentialHash` and `globalGrantId` are absent from the response.
   - **Test 4 (`index.ts` `will-navigate` & `ui:response` Hardening)**: Verify malformed `ui:response` payloads (`null`, `'str'`, `{}`) are safely ignored without throwing, and verify URL normalization permits `REMOTE_WEB_URL` root while blocking arbitrary `http://` / `file://` navigations.
   - **Test 5 (`electron-vite build` & `architecture-boundaries-test.mjs`)**: Verify `index.ts` decomposition (`electron/{tray,ipc,visual-render}.ts`) and `server-follow.ts` introduce **0 runtime cycles**.
