// Seat 01 Round 8 Verification Suite (R8-MAIN-01, R8-MAIN-02, R8-MAIN-03):
// 1. Static contract & safety checks on offscreen-render-pool.ts, electron/host.ts,
//    plugins/windows.ts, plugins/desktop.ts, and electron/ipc.ts
// 2. Real hidden Electron subprocess (AEXUS_BOT_HIDDEN=1, isolated temp AEXUS_BOT_HOME):
//    - R8-MAIN-01: OffscreenRenderPool.dispose() rejects active/queued/new callers while disposed,
//      and OffscreenRenderPool.reopen() restores run() cleanly in the same Electron process.
//    - R8-MAIN-01 + R8-MAIN-02: createEmbeddedBotHost().start() -> stop() clears setVisualHtmlRenderer(null),
//      clears setPluginWindowDriver(undefined), removes plugin:message listener, and force-destroys surviving
//      plugin BrowserWindows even when closePluginWindows() fails due to a flush error; subsequent start()
//      in the same Electron process re-opens offscreenRenderPool and re-attaches pluginWindowDriver cleanly.
//    - R8-MAIN-03: ui.wheel fast-path scrolls a horizontally-only scrollable container
//      (scrollWidth > clientWidth && scrollHeight <= clientHeight) via el.scrollLeft.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { build as esbuild } from 'esbuild'

const require = createRequire(import.meta.url)
const root = path.resolve(import.meta.dirname, '..')
const tempDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'r801-')))
const isolatedHome = path.join(tempDir, 'home')
const isolatedWorkspaces = path.join(tempDir, 'ws')
const builtinPluginsDir = path.join(tempDir, 'plugins')
fs.mkdirSync(isolatedHome, { recursive: true })
fs.mkdirSync(isolatedWorkspaces, { recursive: true })
fs.mkdirSync(builtinPluginsDir, { recursive: true })

let passed = 0
function pass(label) {
  passed += 1
  console.log(`PASS [${passed}] ${label}`)
}

const BUNDLED_ESM_PACKAGES = new Set(['unified', 'remark-parse', 'remark-gfm', 'remark-rehype'])

try {
  // ---------------------------------------------------------------------------
  // 1. Static contract & boundary checks
  // ---------------------------------------------------------------------------
  {
    const poolSrc = fs.readFileSync(path.join(root, 'src/main/offscreen-render-pool.ts'), 'utf8')
    const hostSrc = fs.readFileSync(path.join(root, 'src/main/electron/host.ts'), 'utf8')
    const windowsSrc = fs.readFileSync(path.join(root, 'src/main/plugins/windows.ts'), 'utf8')
    const desktopSrc = fs.readFileSync(path.join(root, 'src/main/plugins/desktop.ts'), 'utf8')
    const ipcSrc = fs.readFileSync(path.join(root, 'src/main/electron/ipc.ts'), 'utf8')

    assert.match(poolSrc, /\breopen\s*\(\s*\)\s*:\s*void\b/, 'OffscreenRenderPool must define reopen(): void')
    assert.match(hostSrc, /offscreenRenderPool\.reopen\s*\(\s*\)/, 'host.ts start() must call offscreenRenderPool.reopen()')
    assert.match(hostSrc, /setVisualHtmlRenderer\s*\(\s*null\s*\)/, 'host.ts cleanupResources() must call setVisualHtmlRenderer(null)')
    assert.match(
      windowsSrc,
      /setPluginWindowDriver\s*\(\s*value\s*:\s*PluginWindowDriver\s*\|\s*undefined\s*\)/,
      'windows.ts setPluginWindowDriver must accept PluginWindowDriver | undefined',
    )
    assert.match(
      desktopSrc,
      /setPluginWindowDriver\s*\(\s*undefined\s*\)/,
      'desktop.ts dispose() must call setPluginWindowDriver(undefined)',
    )
    assert.equal(
      ipcSrc.includes('el.scrollWidth<=el.scrollWidth'),
      false,
      'ipc.ts must not contain el.scrollWidth<=el.scrollWidth typo',
    )
    assert.equal(
      ipcSrc.includes('el.scrollHeight<=el.clientHeight&&el.scrollWidth<=el.clientWidth'),
      true,
      'ipc.ts ui.wheel must check el.scrollHeight<=el.clientHeight&&el.scrollWidth<=el.clientWidth',
    )
    pass('Static contract checks: reopen(), setVisualHtmlRenderer(null), setPluginWindowDriver(undefined), and ui.wheel clientWidth fix present')
  }

  // ---------------------------------------------------------------------------
  // 2. Fixture plugin that refuses plugin:flush so closePluginWindows() fails
  // ---------------------------------------------------------------------------
  const fixturePluginDir = path.join(builtinPluginsDir, 'r8-flush-guard')
  fs.mkdirSync(path.join(fixturePluginDir, 'renderer'), { recursive: true })
  fs.writeFileSync(
    path.join(fixturePluginDir, 'aexus-bot.plugin.json'),
    JSON.stringify(
      {
        schemaVersion: 1,
        id: 'r8-flush-guard',
        name: 'R8 Flush Guard',
        version: '1.0.0',
        description: 'Deterministic fixture plugin for R8-MAIN-02 teardown testing',
        scope: 'workspace',
        runtime: 'runtime.cjs',
        renderer: 'renderer/index.html',
        cli: 'cli.cjs',
        documentation: 'PLUGIN.md',
        schema: 'schema.json',
      },
      null,
      2,
    ),
  )
  fs.writeFileSync(
    path.join(fixturePluginDir, 'schema.json'),
    JSON.stringify(
      {
        schemaVersion: 1,
        pluginId: 'r8-flush-guard',
        version: '1.0.0',
        commands: [{ method: 'ping', description: 'Return pong', mutates: false, agentAccess: 'workspace' }],
      },
      null,
      2,
    ),
  )
  fs.writeFileSync(
    path.join(fixturePluginDir, 'PLUGIN.md'),
    [
      '---',
      'schema: aexus-bot.cli/v1',
      'plugin: r8-flush-guard',
      '---',
      '## Purpose',
      'Fixture plugin for R8 teardown verification.',
      '## Workspace',
      'Temporary workspace.',
      '## Quick start',
      'Open in test.',
      '## Commands',
      'ping',
      '## Files',
      'None.',
      '## Errors',
      'Simulated flush rejection.',
      '## Compatibility',
      'Test only.',
      '',
    ].join('\n'),
  )
  fs.writeFileSync(
    path.join(fixturePluginDir, 'runtime.cjs'),
    `'use strict'
exports.createPlugin = async function createPlugin() {
  return {
    async request(req) {
      return { jsonrpc: '2.0', id: req.id, result: { pong: true } }
    },
  }
}
`,
  )
  fs.writeFileSync(path.join(fixturePluginDir, 'cli.cjs'), `'use strict'\n`)
  fs.writeFileSync(
    path.join(fixturePluginDir, 'renderer/index.html'),
    `<!doctype html><html><head><meta charset="utf-8"><title>R8 Flush Guard</title></head><body>
<script>
const token = location.pathname.split('/')[1];
window.parent.postMessage({ type: 'agents-plugin:ready', token }, '*');
window.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'agents-plugin:flush' && event.data.token === token) {
    window.parent.postMessage({
      type: 'agents-plugin:flushed',
      id: event.data.id,
      token,
      error: 'Simulated unsaved state blocking closePluginWindows',
    }, '*');
  }
});
</script>
<div>R8 Flush Guard Frame</div>
</body></html>`,
  )

  const pluginWorkspaceDir = path.join(isolatedWorkspaces, 'r8-flush-guard-ws')
  fs.mkdirSync(pluginWorkspaceDir, { recursive: true })

  // ---------------------------------------------------------------------------
  // 3. Bundle real plugin preload + hidden Electron runner
  // ---------------------------------------------------------------------------
  fs.symlinkSync(path.join(root, 'node_modules'), path.join(tempDir, 'node_modules'), 'dir')

  const pluginPreloadBundle = path.join(tempDir, 'plugin-preload.cjs')
  await esbuild({
    entryPoints: [path.join(root, 'src/preload/plugin.ts')],
    outfile: pluginPreloadBundle,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node22',
    external: ['electron'],
    logLevel: 'silent',
  })

  const hostPreloadPath = path.join(tempDir, 'host-test-preload.cjs')
  fs.writeFileSync(
    hostPreloadPath,
    `'use strict'
const { contextBridge, ipcRenderer } = require('electron')

let activeCleanup = null

contextBridge.exposeInMainWorld('__seatR801Bridge', {
  send(channel, payload) {
    ipcRenderer.send(channel, payload)
  },
  invoke(channel, payload) {
    return ipcRenderer.invoke(channel, payload)
  },
  installUiResponder(requestChannel, responseChannel) {
    if (activeCleanup) {
      activeCleanup()
      activeCleanup = null
    }
    const listener = (_event, req) => {
      if (!req || typeof req.id !== 'string') return
      if (req.op === 'snapshot') {
        const horiz = document.querySelector('#horiz-only-scroller')
        const vert = document.querySelector('#vert-only-scroller')
        const fixed = document.querySelector('#non-scrollable-box')
        ipcRenderer.send(responseChannel, {
          id: req.id,
          data: {
            op: 'snapshot',
            horizScrollLeft: horiz ? horiz.scrollLeft : -1,
            horizScrollTop: horiz ? horiz.scrollTop : -1,
            vertScrollTop: vert ? vert.scrollTop : -1,
            fixedScrollLeft: fixed ? fixed.scrollLeft : -1,
          },
        })
        return
      }
      if (req.op === 'rect') {
        const el = req.args && req.args.selector ? document.querySelector(req.args.selector) : null
        const r = el ? el.getBoundingClientRect() : { x: 10, y: 10, width: 100, height: 50 }
        ipcRenderer.send(responseChannel, {
          id: req.id,
          data: { x: r.x, y: r.y, width: r.width, height: r.height },
        })
        return
      }
      ipcRenderer.send(responseChannel, {
        id: req.id,
        data: { op: req.op, ok: true },
      })
    }
    ipcRenderer.on(requestChannel, listener)
    activeCleanup = () => ipcRenderer.removeListener(requestChannel, listener)
    return true
  },
})
`,
  )

  const hostHtmlPath = path.join(tempDir, 'embedder-host.html')
  fs.writeFileSync(
    hostHtmlPath,
    `<!doctype html><html><head><meta charset="utf-8"><title>R8 Seat 01 Host</title>
<style>
  body { margin: 0; padding: 16px; font-family: sans-serif; }
  #horiz-only-scroller {
    width: 220px;
    height: 72px;
    overflow-x: auto;
    overflow-y: hidden;
  }
  #horiz-only-inner {
    width: 1200px;
    height: 48px;
  }
  #vert-only-scroller {
    width: 220px;
    height: 90px;
    overflow-x: hidden;
    overflow-y: auto;
  }
  #vert-only-inner {
    width: 180px;
    height: 640px;
  }
  #non-scrollable-box {
    width: 160px;
    height: 60px;
    overflow: hidden;
  }
</style>
</head><body>
  <div id="horiz-only-scroller"><div id="horiz-only-inner">Horizontal content</div></div>
  <div id="vert-only-scroller"><div id="vert-only-inner">Vertical content</div></div>
  <div id="non-scrollable-box">Static box</div>
</body></html>`,
  )

  const electronRunnerTs = path.join(tempDir, 'electron-runner.ts')
  const electronRunnerBundle = path.join(tempDir, 'electron-runner.cjs')
  const resultJsonPath = path.join(tempDir, 'result.json')

  fs.writeFileSync(
    electronRunnerTs,
    `import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { app, BrowserWindow, ipcMain, protocol } from 'electron'
import { operatorContext, withCaller } from ${JSON.stringify(path.join(root, 'src/main/authorization.ts'))}
import { createEmbeddedBotHost } from ${JSON.stringify(path.join(root, 'src/main/electron/host.ts'))}
import { OffscreenRenderPool, offscreenRenderPool } from ${JSON.stringify(path.join(root, 'src/main/offscreen-render-pool.ts'))}
import { attachPluginDesktop } from ${JSON.stringify(path.join(root, 'src/main/plugins/desktop.ts'))}
import { closePluginWindows, dismissPluginWindow, openPluginWindow, pluginWindows } from ${JSON.stringify(path.join(root, 'src/main/plugins/windows.ts'))}
import { handleRequest } from ${JSON.stringify(path.join(root, 'src/main/server.ts'))}
import { rendererReady } from ${JSON.stringify(path.join(root, 'src/main/ui.ts'))}
import { renderVisualPng } from ${JSON.stringify(path.join(root, 'src/main/visual-capture.ts'))}

if (process.platform === 'darwin') {
  app.setActivationPolicy('prohibited')
}
app.setPath('userData', path.join(process.env.AEXUS_BOT_HOME!, 'electron'))

protocol.registerSchemesAsPrivileged([
  {
    scheme: 'agents-media',
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      stream: true,
      corsEnabled: true,
    },
  },
])

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
async function waitUntil(predicate: () => boolean | Promise<boolean>, label: string, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await sleep(25)
  }
  throw new Error('Timed out waiting for: ' + label)
}

function assertAllWindowsHidden(stage: string) {
  const wins = BrowserWindow.getAllWindows()
  assert.ok(
    wins.every((w) => (!w.isDestroyed() ? !w.isVisible() : true)),
    'Expected 0 visible BrowserWindows during ' + stage,
  )
}

const checks: string[] = []

app.whenReady().then(async () => {
  void app.dock?.hide()

  const win = new BrowserWindow({
    width: 900,
    height: 640,
    show: false,
    webPreferences: {
      preload: ${JSON.stringify(hostPreloadPath)},
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false,
    },
  })

  await win.loadFile(${JSON.stringify(hostHtmlPath)})
  assertAllWindowsHidden('initial hidden host window load')

  // =========================================================================
  // Suite A: OffscreenRenderPool dispose() -> reject -> reopen() -> run()
  // =========================================================================
  {
    const localPool = new OffscreenRenderPool(1, 5000)
    let releaseFirst!: () => void
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    let firstEntered!: () => void
    const enteredPromise = new Promise<void>((resolve) => {
      firstEntered = resolve
    })

    const task1 = localPool.run({ width: 360, height: 200 }, async (poolWin) => {
      assert.equal(poolWin.isVisible(), false, 'Offscreen pool window must stay hidden')
      firstEntered()
      await firstGate
      return 'first-done'
    })
    await enteredPromise

    // Queue a second caller while slot 1 is occupied, then dispose()
    const queuedTask = localPool.run({ width: 360, height: 200 }, async () => 'should-not-run')
    await waitUntil(() => localPool.getStats().queued === 1, 'second task queued on OffscreenRenderPool')

    localPool.dispose()
    await assert.rejects(() => queuedTask, /Offscreen render pool is disposed/)
    await assert.rejects(
      () => localPool.run({ width: 360, height: 200 }, async () => 'blocked'),
      /Offscreen render pool is disposed/,
    )

    releaseFirst()
    assert.equal(await task1, 'first-done')
    assert.equal(localPool.getStats().idle, 0, 'Disposed pool must not park idle windows')

    // Reopen restores full functionality on the exact same pool instance
    localPool.reopen()
    const reopenedValue = await localPool.run({ width: 380, height: 210 }, async (poolWin) => {
      await poolWin.loadURL('data:text/html,<html><body><h1 id="ok">reopened</h1></body></html>')
      return poolWin.webContents.executeJavaScript("document.getElementById('ok').textContent")
    })
    assert.equal(reopenedValue, 'reopened')
    assert.equal(localPool.getStats().idle, 1, 'Reopened pool parks healthy window for reuse')
    localPool.dispose()
    assert.equal(localPool.getStats().idle, 0)

    // Singleton offscreenRenderPool also survives dispose() -> reopen()
    const singletonFirst = await offscreenRenderPool.run({ width: 360, height: 180 }, async (w) => !w.isDestroyed())
    assert.equal(singletonFirst, true)
    offscreenRenderPool.dispose()
    await assert.rejects(
      () => offscreenRenderPool.run({ width: 360, height: 180 }, async () => true),
      /Offscreen render pool is disposed/,
    )
    offscreenRenderPool.reopen()
    const singletonReopened = await offscreenRenderPool.run({ width: 360, height: 180 }, async (w) => !w.isDestroyed())
    assert.equal(singletonReopened, true)
    assertAllWindowsHidden('after OffscreenRenderPool dispose/reopen checks')

    checks.push('OffscreenRenderPool.dispose() rejects queued & subsequent callers while disposed, and reopen() cleanly restores window creation/reuse')
  }

  // =========================================================================
  // Suite B: Direct attachPluginDesktop dispose() teardown when window survives
  // =========================================================================
  {
    const directDesktop = attachPluginDesktop(
      () => win,
      () => true,
      ${JSON.stringify(pluginPreloadBundle)},
    )
    const opened = await withCaller(operatorContext(), () =>
      openPluginWindow('r8-flush-guard', ${JSON.stringify(pluginWorkspaceDir)}),
    )
    assert.equal(opened.attached, true, 'Plugin window should mark attached=true while driver is active')
    const pluginWin = directDesktop.getWindow(opened.id)
    assert.ok(pluginWin && !pluginWin.isDestroyed(), 'Expected live hidden plugin BrowserWindow')
    assert.equal(pluginWin.isVisible(), false)

    // Wait until fixture plugin posts agents-plugin:ready so flush() actually runs and rejects!
    await sleep(350)
    await assert.rejects(
      () => withCaller(operatorContext(), () => closePluginWindows()),
      /Simulated unsaved state blocking closePluginWindows/,
    )
    assert.equal(pluginWin.isDestroyed(), false, 'Plugin window survives failed closePluginWindows() prior to dispose()')

    // Now dispose() must clear driver, remove ipcMain listener, and force-destroy surviving window!
    directDesktop.dispose()
    assert.equal(pluginWin.isDestroyed(), true, 'attachPluginDesktop.dispose() must destroy surviving plugin BrowserWindow')
    assert.equal(directDesktop.getWindow(opened.id), undefined, 'records map must be cleared by dispose()')
    assert.equal(ipcMain.listenerCount('plugin:message'), 0, 'plugin:message listener must be removed')

    await waitUntil(() => pluginWindows().length === 0, 'surviving plugin window state cleaned from windows registry')

    // Verify pluginWindowDriver was cleared to undefined (opening without driver sets attached: false)
    const unattached = await withCaller(operatorContext(), () =>
      openPluginWindow('r8-flush-guard', ${JSON.stringify(pluginWorkspaceDir)}),
    )
    assert.equal(unattached.attached, false, 'Expected setPluginWindowDriver(undefined) so attached === false after dispose()')
    await withCaller(operatorContext(), () => dismissPluginWindow(unattached.id))
    assert.equal(pluginWindows().length, 0)

    checks.push('attachPluginDesktop.dispose() clears setPluginWindowDriver(undefined), removes plugin:message listener, and force-destroys surviving plugin BrowserWindows')
  }

  // =========================================================================
  // Suite C: createEmbeddedBotHost start() -> stop() -> start() restart & ui.wheel
  // =========================================================================
  {
    const host = createEmbeddedBotHost({
      getWindow: () => win,
      isHiddenMode: () => true,
      pluginPreloadPath: ${JSON.stringify(pluginPreloadBundle)},
      ipcChannelPrefix: 'r8-host:',
      isTrustedSender: (event) => event.sender === win.webContents,
      isAllowedMediaInitiator: () => true,
    })

    await win.webContents.executeJavaScript(\`
      window.__seatR801Bridge.installUiResponder('r8-host:ui:request', 'r8-host:ui:response');
    \`)

    // --- Cycle 1: start() ---
    await host.start()
    await win.webContents.executeJavaScript("window.__seatR801Bridge.send('r8-host:renderer:ready')")
    await waitUntil(() => rendererReady(win.webContents), 'r8-host:renderer:ready (cycle 1)')

    const fallbackSpec = {
      title: 'R8 Card',
      theme: 'light' as const,
      width: 420,
      lines: ['Cycle check'],
    }
    const visualCycle1 = await renderVisualPng(
      '<!doctype html><html><body><div class="canvas-shell" style="width:380px;height:190px;background:#2563eb;color:#fff">Cycle 1</div></body></html>',
      fallbackSpec,
      { width: 420, height: 200, theme: 'light' },
    )
    assert.equal(visualCycle1.renderer, 'electron-offscreen', 'Cycle 1 must render via electron-offscreen')
    assert.ok(visualCycle1.png.length > 100)

    // Open flush-blocking plugin window during Cycle 1 so closePluginWindows() fails inside host.stop()
    const hostPlugin = await withCaller(operatorContext(), () =>
      openPluginWindow('r8-flush-guard', ${JSON.stringify(pluginWorkspaceDir)}),
    )
    assert.equal(hostPlugin.attached, true)
    await sleep(350)
    const pluginWinsBeforeStop = BrowserWindow.getAllWindows().filter((w) => w !== win && !w.isDestroyed())
    assert.ok(pluginWinsBeforeStop.length >= 1, 'Expected at least 1 hidden plugin/pool BrowserWindow before host.stop()')

    // --- Cycle 1: stop() ---
    await host.stop()

    // Every auxiliary BrowserWindow (both offscreen pool and surviving flush-blocked plugin window) must be destroyed
    const auxAfterStop = BrowserWindow.getAllWindows().filter((w) => w !== win && !w.isDestroyed())
    assert.equal(auxAfterStop.length, 0, 'All offscreen pool and plugin BrowserWindows must be destroyed after host.stop()')
    await waitUntil(() => pluginWindows().length === 0, 'pluginWindows() empty after host.stop()')

    // Visual renderer must have been reset to null (falls back directly to canvas-headless) & pool disposed
    await assert.rejects(
      () => offscreenRenderPool.run({ width: 360, height: 180 }, async () => true),
      /Offscreen render pool is disposed/,
    )
    const visualWhileStopped = await renderVisualPng(
      '<!doctype html><html><body><div class="canvas-shell">Stopped</div></body></html>',
      fallbackSpec,
      { width: 420, height: 200, theme: 'light' },
    )
    assert.equal(
      visualWhileStopped.renderer,
      'canvas-headless',
      'setVisualHtmlRenderer(null) must be restored when EmbeddedBotHost stops',
    )

    // Plugin window driver must also be undefined while stopped
    const stoppedPlugin = await withCaller(operatorContext(), () =>
      openPluginWindow('r8-flush-guard', ${JSON.stringify(pluginWorkspaceDir)}),
    )
    assert.equal(stoppedPlugin.attached, false, 'Plugin driver must remain undefined while EmbeddedBotHost is stopped')
    await withCaller(operatorContext(), () => dismissPluginWindow(stoppedPlugin.id))

    // --- Cycle 2: second start() in the SAME Electron process ---
    await host.start()
    await win.webContents.executeJavaScript("window.__seatR801Bridge.send('r8-host:renderer:ready')")
    await waitUntil(() => rendererReady(win.webContents), 'r8-host:renderer:ready (cycle 2)')

    const visualCycle2 = await renderVisualPng(
      '<!doctype html><html><body><div class="canvas-shell" style="width:380px;height:190px;background:#16a34a;color:#fff">Cycle 2</div></body></html>',
      fallbackSpec,
      { width: 420, height: 200, theme: 'light' },
    )
    assert.equal(
      visualCycle2.renderer,
      'electron-offscreen',
      'Second host.start() must reopen offscreenRenderPool and restore electron-offscreen visual rendering',
    )

    // --- Suite D: R8-MAIN-03 ui.wheel horizontal-only fast-scroll check ---
    const geom = await win.webContents.executeJavaScript(\`(() => {
      const h = document.querySelector('#horiz-only-scroller');
      return {
        scrollHeight: h.scrollHeight,
        clientHeight: h.clientHeight,
        scrollWidth: h.scrollWidth,
        clientWidth: h.clientWidth,
        initialLeft: h.scrollLeft,
      };
    })()\`)
    assert.ok(
      geom.scrollHeight <= geom.clientHeight && geom.scrollWidth > geom.clientWidth,
      'Fixture #horiz-only-scroller must be horizontally-only scrollable: ' + JSON.stringify(geom),
    )
    assert.equal(geom.initialLeft, 0)

    const wheelHorizSnap = (await handleRequest(
      { cmd: 'ui.wheel', args: { selector: '#horiz-only-scroller', dx: -165, dy: 0 } },
      operatorContext(),
    )) as { horizScrollLeft: number; horizScrollTop: number }
    assert.equal(
      wheelHorizSnap.horizScrollLeft,
      165,
      'ui.wheel fast-path must scroll horizontally-only container via el.scrollLeft -= dx',
    )
    assert.equal(wheelHorizSnap.horizScrollTop, 0)

    // Vertical-only fast-scroll also continues working cleanly
    const wheelVertSnap = (await handleRequest(
      { cmd: 'ui.wheel', args: { selector: '#vert-only-scroller', dx: 0, dy: -120 } },
      operatorContext(),
    )) as { vertScrollTop: number }
    assert.equal(wheelVertSnap.vertScrollTop, 120)

    assertAllWindowsHidden('after cycle 2 start() + ui.wheel verification')
    await host.stop()
    assertAllWindowsHidden('after cycle 2 host.stop()')

    checks.push('EmbeddedBotHost survives start() -> stop() -> start() in the same Electron process, resetting setVisualHtmlRenderer(null), destroying surviving plugin windows, and reopening offscreenRenderPool')
    checks.push('ui.wheel fast-path scrolls horizontally-only scrollable containers (scrollWidth > clientWidth && scrollHeight <= clientHeight)')
  }

  win.destroy()
  fs.writeFileSync(${JSON.stringify(resultJsonPath)}, JSON.stringify({ ok: true, checks }, null, 2))
  app.exit(0)
}).catch((error) => {
  fs.writeFileSync(
    ${JSON.stringify(resultJsonPath)},
    JSON.stringify({ ok: false, error: error instanceof Error ? error.stack || error.message : String(error) }, null, 2),
  )
  app.exit(1)
})
`,
  )

  await esbuild({
    entryPoints: [electronRunnerTs],
    outfile: electronRunnerBundle,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node22',
    define: { __AGENTS_PROJECT_ROOT__: JSON.stringify(root) },
    logLevel: 'silent',
    plugins: [
      {
        name: 'externalize-node-modules-except-esm',
        setup(build) {
          build.onResolve({ filter: /^[^./]/ }, (args) => {
            if (args.path.startsWith('node:')) return { path: args.path, external: true }
            const parts = args.path.split('/')
            const pkgName = args.path.startsWith('@') ? `${parts[0]}/${parts[1]}` : parts[0]
            if (BUNDLED_ESM_PACKAGES.has(pkgName)) return undefined
            return { path: args.path, external: true }
          })
        },
      },
    ],
  })

  const electronBin = require('electron')
  const childEnv = {
    ...process.env,
    AEXUS_BOT_PACKAGE_ROOT: root,
    AEXUS_BOT_HOME: isolatedHome,
    AEXUS_BOT_WORKSPACES: isolatedWorkspaces,
    AEXUS_BOT_BUILTIN_PLUGINS: builtinPluginsDir,
    AEXUS_BOT_HIDDEN: '1',
    AEXUS_BOT_DISABLE_LOCAL_APP_CREDS: '1',
    AEXUS_BOT_DISABLE_BOT_SYNC: '1',
  }
  delete childEnv.ELECTRON_RUN_AS_NODE
  delete childEnv.AEXUS_BOT_HEADLESS

  const stdoutChunks = []
  const stderrChunks = []
  const exitCode = await new Promise((resolve, reject) => {
    const child = spawn(electronBin, [electronRunnerBundle], {
      cwd: tempDir,
      env: childEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new Error('Hidden Electron subprocess timed out after 45s'))
    }, 45_000)
    timer.unref?.()
    child.stdout.on('data', (d) => stdoutChunks.push(d))
    child.stderr.on('data', (d) => stderrChunks.push(d))
    child.on('error', (err) => {
      clearTimeout(timer)
      reject(err)
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve(code)
    })
  })

  const rawResult = fs.existsSync(resultJsonPath)
    ? JSON.parse(fs.readFileSync(resultJsonPath, 'utf8'))
    : null
  if (exitCode !== 0 || !rawResult?.ok) {
    const stderrText = Buffer.concat(stderrChunks).toString('utf8')
    const stdoutText = Buffer.concat(stdoutChunks).toString('utf8')
    throw new Error(
      `Hidden Electron verification failed (exit=${exitCode}):\n` +
        `result=${JSON.stringify(rawResult, null, 2)}\n` +
        `stdout=${stdoutText}\nstderr=${stderrText}`,
    )
  }

  for (const label of rawResult.checks) {
    pass(label)
  }

  console.log(`\nSeat 01 Round 8 verification passed (${passed} checks).`)
} finally {
  fs.rmSync(tempDir, { recursive: true, force: true })
}
