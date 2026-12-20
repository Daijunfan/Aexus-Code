# SEAT-15: Assets, Media, File Thumbnails & Visual Capture

---

## 1. Seat Identity & Wave
- **Seat**: `15`
- **Title**: Assets, Media, File Thumbnails & Visual Capture
- **Execution Wave**: **Wave 2** (Depends on Wave 1 `Seat 05` `readStoreReadOnly()` and coordinates with `Seat 16` `channel-store.ts:projectChannelPosts`).
- **Scope Boundary**: Strictly `Aexus-Bot` (`0.58.1` on `main`). Zero `Aexus-Code` or `Work`/`Build` cross-product integrations.

---

## 2. Assigned Audit Findings

| Finding ID | Title | Exact Files, Symbols & Lines | Root Cause |
|---|---|---|---|
| `H-4` (High) | Main-thread blocking (`readFileSync` 128 MB + `JSZip`) & unbounded disk caches | `src/main/file-thumbnails.ts`:15, 22-26, 38, 54, 76-98; `src/main/asset-previews.ts`:112-140 | `file-thumbnails.ts` loads up to 128 MB `.pptx` files synchronously via `fs.readFileSync(filePath)` and parses ZIP archives on the Electron main loop, uses sync `existsSync`/`readFileSync`/`writeFileSync` in `APP_HOME/cache/file-thumbnails`, and has **no cache size cap or LRU eviction**. `asset-previews.ts` writes to `APP_HOME/preview-cache` without size/entry bounds or cleanup, and `writeDiskPreview` leaves `.tmp` files orphaned if `writeFile`/`rename` fails outside `try/finally`. |
| `M-3` (Medium) | N+1 SQLite + `existsSync` in `assets.ts:cloudDocuments` | `src/main/assets.ts`:130-135 (`cloudDocuments`) | Iterates rows from `all(postSelect ...)` and calls `projectChannelDocuments(row)` individually per row, defeating `SEAT-12` `projectChannelPosts` batching and creating fresh unshared `existsCache` per row. |
| `R2-SEC-08` (Medium) | Missing `will-navigate` & `setWindowOpenHandler` on `OffscreenRenderPool` | `src/main/offscreen-render-pool.ts`:55-73 (`createWindow`) | Creates hidden `BrowserWindow` with `sandbox: true`, `contextIsolation: true`, `nodeIntegration: false`, but attaches no `will-navigate`, `will-redirect`, or `setWindowOpenHandler`. Untrusted HTML rendered via `renderVisualHtmlToPng` can redirect (`<meta refresh>`, `location=`, `window.open`) to arbitrary external or `file://` URLs. |
| `R2-PRF-01` (Medium) | Unnecessary mutable `readStore()` clones | `src/main/asset-naming.ts`:54; `src/main/assets.ts`:62, 102, 149, 195; `src/main/visual/archive-media.ts`:55; `src/main/visual/capture-view.ts`:68 | Read-only asset/visual queries call `readStore()` instead of `readStoreReadOnly()`. |

---

## 3. Disjoint File Ownership

### Writable Files (Exclusive to Seat 15)
- `src/main/asset-details.ts`
- `src/main/asset-hosts.ts`
- `src/main/asset-naming.ts`
- `src/main/asset-previews.ts`
- `src/main/assets.ts`
- `src/main/file-reveal.ts`
- `src/main/file-snapshots.ts`
- `src/main/file-thumbnails.ts`
- `src/main/image-dimensions.ts`
- `src/main/image-format.ts`
- `src/main/image-input.ts`
- `src/main/media-response.ts`
- `src/main/media.ts`
- `src/main/native-file-drag.ts`
- `src/main/offscreen-render-pool.ts`
- `src/main/visual-capture.ts`
- `src/main/visual-cards.ts`
- `src/main/visual/archive-media.ts`
- `src/main/visual/capture-channel.ts`
- `src/main/visual/capture-view.ts`
- `src/main/visual/capture-workbench.ts`
- `src/main/visual/renderer.ts`
- `src/main/visual/templates.ts`
- `src/main/workspace-pdf.ts`
- `src/shared/asset-presentation.ts`
- `src/shared/asset-schema.ts`
- `src/shared/media.ts`
- `src/shared/native-drag.ts`
- `src/shared/visual-capture.ts`
- `src/shared/visual-cards.ts`
- `src/shared/voice-recording.ts`
- `src/shared/workspace-pdf.ts`
- **(new)** `src/main/cache-lru.ts` *(bounded async disk-cache pruning & `.tmp` cleanup helper shared by `file-thumbnails.ts` & `asset-previews.ts`)*
- **(new)** `test/seat-15-assets-thumbnails-render-pool-test.mjs`

### Forbidden Neighbor Files (Do NOT Modify)
- `electron.vite.config.ts`, `scripts/{build,package}-server.mjs` (Seat 14), `src/main/channel-store.ts` (Seat 16), `src/main/index.ts` (Seat 03), `src/main/store.ts` (Seat 05).

---

## 4. Cross-Seat Interface Contracts

### Inbound Dependencies
1. **Seat 05 (`src/main/store.ts`)**: Consumes `readStoreReadOnly()`.
2. **Seat 10 (`src/main/files.ts` / `transfers.ts` / `uploads.ts`)**: Consumes `workspacePath`, `FileEndpoint`, `downloadInfo`.
3. **Seat 16 (`src/main/channel-store.ts`)**: Consumes `projectChannelPosts(rows)` (batch projection) and `liveChannelPost` in `assets.ts:cloudDocuments`.

### Outbound Guarantees
1. **For Seat 03 (`src/main/index.ts` `renderVisualHtmlToPng`)**: `OffscreenRenderPool` preserves all public methods (`acquire`, `release`, `stats`, `close`) while enforcing navigation/window-open lockdown on pooled `BrowserWindow`s.
2. **For Seat 17 (`views-ui` / `domains` / `transfers`)**: `generateFileThumbnail`, `assetPreview`, `closeAssetPreviews`, `assetCatalog`, `locateAsset` preserve exact return types and signatures.
3. **Production Bundling Constraint**: Because `electron.vite.config.ts` and `scripts/build-server.mjs` are owned by Seat 14, any `worker_threads` ZIP extraction in `file-thumbnails.ts` runs via a self-contained `new Worker(THUMBNAIL_WORKER_CODE, { eval: true, workerData: { filePath }, resourceLimits: { maxOldGenerationSizeMb: 256, stackSizeMb: 4 } })` importing `jszip` (which is externalized in both Electron and Node server bundles) — requiring zero new build entry points!

---

## 5. Detailed Upgrade & Refactoring Design

### 5.1 Off-Main-Thread `file-thumbnails.ts` & Bounded Disk LRU (`H-4`)
1. **Create `src/main/cache-lru.ts` (new)**:
   - Export `pruneDiskCacheDir(dir: string, limits: { maxBytes: number; maxFiles: number; maxAgeMs?: number }): Promise<void>` (debounced/serialized per `dir`, ignores/removes stale `*.tmp` older than 5 minutes, sorts by `atimeMs`/`mtimeMs` ascending, and unlinks oldest entries until total bytes `<= maxBytes` and count `<= maxFiles`).
   - Export `writeAtomicCacheFile(targetPath: string, data: Buffer | string, mode = 0o600): Promise<void>` using `fsp.mkdir` (`0o700`), randomized `.tmp`, `fsp.writeFile`, `fsp.rename`, and `try { ... } finally { await fsp.rm(tmp, { force: true }).catch(() => {}) }`.
2. **`src/main/file-thumbnails.ts`**:
   - Replace all sync `fs.*` calls (`cacheDir`, `generateQuickLookPng` readdir/read/rm, `buildThumbnail` exists/read/write, `generateFileThumbnail` `lstatSync`) with `fs.promises` (`fsp`).
   - Replace main-thread `JSZip.loadAsync(fs.readFileSync(filePath))` in `extractEmbeddedPptxThumbnail(filePath)` with an off-main-thread `worker_threads.Worker` (`eval: true`, `resourceLimits: { maxOldGenerationSizeMb: 256 }`, timeout `8000ms` with `worker.terminate()` cleanup) that performs async `fs.promises.readFile(filePath)` + `JSZip` extraction of `docProps/thumbnail.{jpeg,jpg,png}` and posts back the thumbnail `Uint8Array` (zero-copy `Transferable`).
   - Note: validate magic bytes/size (`<= 16 MB`) on extracted thumbnail buffer and touch `utimes` on cache hit so LRU reflects recency.
   - Trigger `pruneDiskCacheDir(dir, { maxBytes: 200 * 1024 * 1024, maxFiles: 1000 })` asynchronously after cache writes (`.catch(() => {})`).

### 5.2 `asset-previews.ts` `.tmp` Cleanup & Bounded Disk Cache (`H-4`)
1. **`src/main/asset-previews.ts:112-140`**:
   - Replace `writeDiskPreview` with `writeAtomicCacheFile(cacheFile, JSON.stringify(value), 0o600)` so any `writeFile` or `rename` error cleans up `tmp` in `finally`.
   - Schedule bounded pruning on `path.join(APP_HOME, 'preview-cache')` (recursing 2-char hex bucket subdirs via `pruneDiskCacheDir`, e.g., `maxBytes: 256 * 1024 * 1024`, `maxFiles: 2500`).
   - On disk cache hit (`readDiskPreview`), touch `utimes` best-effort so LRU preserves hot previews.

### 5.3 `assets.ts:cloudDocuments` Batching (`M-3`)
1. **`src/main/assets.ts:130-144`**:
   - Collect matching `postSelect` rows first (filtering `root && root !== 'channel:' + row.channel_id` before projection).
   - Call `const projected = projectChannelPosts(matchingRows)` (from `channel-store.ts`, Seat 16) in one batch instead of calling `projectChannelDocuments(row)` per row!
   - Cache `documentHost(channelId)` and `getChannelStorage(channelId)` in local `Map`s scoped to `cloudDocuments()` instead of re-querying SQLite per post/media row.

### 5.4 `OffscreenRenderPool` Navigation & Popup Lockdown (`R2-SEC-08`)
1. **`src/main/offscreen-render-pool.ts:55-73` (`createWindow`)**:
   - Attach `win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))`.
   - Allow `about:blank` and initial `data:text/html` visual HTML loads only; attach `win.webContents.on('will-navigate', (event, url) => { if (!isAllowedOffscreenUrl(url)) event.preventDefault() })` and `win.webContents.on('will-redirect', (event, url) => { if (!isAllowedOffscreenUrl(url)) event.preventDefault() })`, where `isAllowedOffscreenUrl` permits only `about:blank` and `data:text/html` (rejecting `http://`, `https://`, `file://`, `javascript:` redirects!).
   - Also reset `win.loadURL('about:blank')` cleanly when returning a window to `idle` if needed, and verify `webPreferences` keeps `sandbox: true`, `contextIsolation: true`, `nodeIntegration: false`, `webSecurity: true`.

### 5.5 `readStoreReadOnly()` Migration (`R2-PRF-01`)
- Migrate read-only `readStore()` calls in `asset-naming.ts` (L54), `assets.ts` (L62, 102, 149, 195), `visual/archive-media.ts` (L55), and `visual/capture-view.ts` (L68) to `readStoreReadOnly()`.

---

## 6. Verification Plan

1. **Typecheck & Architecture Boundaries**:
   ```sh
   npm run typecheck
   node test/architecture-boundaries-test.mjs
   ```
2. **New Seat 15 Regression Suite (`test/seat-15-assets-thumbnails-render-pool-test.mjs`)**:
   - **`file-thumbnails.ts` (`H-4`)**:
     - Generate a synthetic `.pptx` ZIP containing `docProps/thumbnail.png` inside an isolated temp `AEXUS_BOT_HOME` workspace; verify `generateFileThumbnail` extracts it off-main-thread without blocking an event-loop heartbeat timer, caches it with `0o600`, and `pruneDiskCacheDir` evicts oldest entries beyond `maxFiles` / `maxBytes` and deletes orphaned `.tmp` files.
   - **`asset-previews.ts` (`H-4`)**:
     - Verify `writeAtomicCacheFile` cleans `.tmp` on simulated failure and `pruneDiskCacheDir` caps `preview-cache` size.
   - **`assets.ts:cloudDocuments` (`M-3`)**:
     - Seed multiple posts with `remote_files` and verify `cloudDocuments` returns identical projected `AssetNode`s using batched `projectChannelPosts` (benchmarking query count / avoiding N+1).
   - **`OffscreenRenderPool` (`R2-SEC-08`)**:
     - In hidden-window Electron test (or unit harness verifying `will-navigate`, `will-redirect`, `setWindowOpenHandler`), verify `<meta http-equiv="refresh" content="0;url=https://example.com">` / `file:///` navigation and `window.open(...)` are blocked cleanly.
