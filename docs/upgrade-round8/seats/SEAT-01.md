# Seat 01 — Embeddable Main-Process Restart Lifecycle, Plugin Driver Teardown & `ui.wheel` Fix

> **Findings**: `R8-MAIN-01`, `R8-MAIN-02`, `R8-MAIN-03`
> **Contracts**: `docs/upgrade-round8/INTERFACE_CONTRACTS.md` §1–§2

---

## 1. Strictly Owned Writable Files (`0` Overlaps)

- `src/main/offscreen-render-pool.ts` *(modify)*
- `src/main/electron/host.ts` *(modify)*
- `src/main/plugins/windows.ts` *(modify)*
- `src/main/plugins/desktop.ts` *(modify)*
- `src/main/electron/ipc.ts` *(modify)*
- `test/seat-r8-01-main-restart-teardown-wheel-test.mjs` *(new)*

**Strictly Read-Only**: All other files, including `src/main/index.ts`, `src/main/electron/embed.ts`, `src/main/visual/renderer.ts`, `src/preload/*`, `src/renderer/*`, `src/shared/*`.

---

## 2. Concrete Implementation Requirements

1. **Re-openable `OffscreenRenderPool` (`src/main/offscreen-render-pool.ts`) — `R8-MAIN-01`**:
   - Add `reopen(): void` on `OffscreenRenderPool` setting `this.disposed = false`.
   - Keep `dispose()` destroying all idle `BrowserWindow`s, clearing timers, setting `this.disposed = true`, and waking queued waiters so in-flight callers reject cleanly with `'Offscreen render pool is disposed'`.
   - Ensure `reopen()` allows subsequent `run(...)` calls in the same Electron process to create/reuse windows again after a prior `dispose()`.

2. **Clean `EmbeddedBotHost` Restart & Visual Renderer Reset (`src/main/electron/host.ts`) — `R8-MAIN-01`**:
   - In `start()` (`src/main/electron/host.ts:87-94`), call `offscreenRenderPool.reopen()` before `setVisualHtmlRenderer(renderVisualHtmlToPng)`.
   - In `cleanupResources(disposePool)` (`src/main/electron/host.ts:59-76`), call `setVisualHtmlRenderer(null)` (note `src/main/visual/renderer.ts:51` already accepts `VisualHtmlRenderer | null`) so stopping the embedded host clears the stale main-process renderer callback before `stop()` resolves.

3. **Complete `attachPluginDesktop` Teardown (`src/main/plugins/windows.ts` & `src/main/plugins/desktop.ts`) — `R8-MAIN-02`**:
   - In `src/main/plugins/windows.ts:14`, widen `setPluginWindowDriver(value: PluginWindowDriver | undefined)` so callers can clear `driver = undefined`.
   - In `src/main/plugins/desktop.ts:188-195` (`dispose()`):
     - Remove `'plugin:message'` listener (`ipcMain.removeListener('plugin:message', receive)`).
     - Clear/reject pending `flushes`.
     - Iterate over any remaining `records.values()`: set `record.allowClose = true`, and if `!record.win.isDestroyed()`, call `record.win.destroy()`; then `records.clear()`.
     - Call `setPluginWindowDriver(undefined)` so no dead `driver` closure remains registered after host teardown.

4. **Horizontal `ui.wheel` Fast-Scroll Fix (`src/main/electron/ipc.ts:367`) — `R8-MAIN-03`**:
   - Fix `if(!el||el.scrollHeight<=el.clientHeight&&el.scrollWidth<=el.scrollWidth)return false;` to `if(!el||el.scrollHeight<=el.clientHeight&&el.scrollWidth<=el.clientWidth)return false;` so horizontally-only scrollable containers (`scrollWidth > clientWidth && scrollHeight <= clientHeight`) scroll smoothly via `el.scrollLeft -= ...`.

5. **New Regression Suite (`test/seat-r8-01-main-restart-teardown-wheel-test.mjs`)**:
   - Use isolated temp `AEXUS_BOT_HOME` (`AEXUS_BOT_HIDDEN=1`) and hidden Electron subprocess:
     1. Verify `offscreenRenderPool.dispose()` rejects/blocks while disposed, then `reopen()` restores `run(...)` cleanly.
     2. Verify `createEmbeddedBotHost(...).start()` -> `stop()` clears `setVisualHtmlRenderer` (`null`) & `pluginWindowDriver` (`undefined`) and destroys surviving plugin windows even if `closePluginWindows` did not close one; then verify a second `start()` in the same Electron process re-opens `offscreenRenderPool` and works cleanly.
     3. Verify `ui.wheel` fast-path script scrolls a horizontally-only scrollable container (`scrollWidth > clientWidth && scrollHeight <= clientHeight`).

---

## 3. Seat Acceptance Gate

```sh
npm run typecheck
node test/architecture-boundaries-test.mjs
AEXUS_BOT_HIDDEN=1 node test/seat-r7-01-embedded-main-host-test.mjs
AEXUS_BOT_HIDDEN=1 node test/seat-r8-01-main-restart-teardown-wheel-test.mjs
```
