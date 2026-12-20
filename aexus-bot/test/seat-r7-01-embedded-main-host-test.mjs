// Seat 01 Round 7 Verification Suite (R7-MAIN-01, R7-MAIN-02):
// 1. Static isolation & contract checks on src/main/electron/host.ts, ipc.ts, ui.ts, index.ts
// 2. Real hidden Electron subprocess (AEXUS_BOT_HIDDEN=1, isolated temp AEXUS_BOT_HOME):
//    - registerDesktopIpc channel prefixing (inbound + outbound), custom isTrustedSender, complete dispose() & re-registration
//    - registerAgentsMediaProtocol re-entrant registration, custom isAllowedInitiator, and dispose()
//    - createEmbeddedBotHost lifecycle: start, prefixed api:request & api:event forwarding, prefixed ui:request flush(),
//      attachWindow, detachNativeViews, reapplyNativeViewBounds, wake, idempotent stop(saved), and zero visible windows
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { build as esbuild } from 'esbuild'

const require = createRequire(import.meta.url)
const root = path.resolve(import.meta.dirname, '..')
const tempDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'seat-r7-01-test-')))
const isolatedHome = path.join(tempDir, 'aexus-bot-home')
fs.mkdirSync(isolatedHome, { recursive: true })

let passed = 0
function pass(label) {
  passed += 1
  console.log(`PASS [${passed}] ${label}`)
}

const BUNDLED_ESM_PACKAGES = new Set(['unified', 'remark-parse', 'remark-gfm', 'remark-rehype'])

try {
  // ---------------------------------------------------------------------------
  // 1. Static isolation & boundary checks
  // ---------------------------------------------------------------------------
  {
    const hostSrc = fs.readFileSync(path.join(root, 'src/main/electron/host.ts'), 'utf8')
    const ipcSrc = fs.readFileSync(path.join(root, 'src/main/electron/ipc.ts'), 'utf8')
    const uiSrc = fs.readFileSync(path.join(root, 'src/main/ui.ts'), 'utf8')
    const indexSrc = fs.readFileSync(path.join(root, 'src/main/index.ts'), 'utf8')

    assert.equal(
      /from\s+['"]\.\.\/index(?:\.ts)?['"]/.test(hostSrc),
      false,
      'src/main/electron/host.ts must never import src/main/index.ts',
    )
    assert.equal(
      /\b(requestSingleInstanceLock|new\s+BrowserWindow)\b/.test(hostSrc),
      false,
      'src/main/electron/host.ts must never call requestSingleInstanceLock or create BrowserWindows',
    )
    assert.equal(
      /\bapp\.(quit|exit)\s*\(/.test(hostSrc),
      false,
      'src/main/electron/host.ts must never call app.quit() or app.exit()',
    )
    for (const [name, src] of [
      ['src/main/electron/host.ts', hostSrc],
      ['src/main/electron/ipc.ts', ipcSrc],
      ['src/main/ui.ts', uiSrc],
      ['src/main/index.ts', indexSrc],
    ]) {
      assert.equal(/\breadStore\s*\(/.test(src), false, `${name} must never invoke mutable readStore()`)
    }
    pass('Static isolation: host.ts never imports main/index.ts or owns app lifecycle/windows; zero readStore() calls')
  }

  // ---------------------------------------------------------------------------
  // 2. Real hidden Electron subprocess verification (AEXUS_BOT_HIDDEN=1)
  // ---------------------------------------------------------------------------
  fs.symlinkSync(path.join(root, 'node_modules'), path.join(tempDir, 'node_modules'), 'dir')

  const preloadPath = path.join(tempDir, 'host-test-preload.cjs')
  fs.writeFileSync(
    preloadPath,
    `'use strict'
const { contextBridge, ipcRenderer } = require('electron')

const receivedEvents = Object.create(null)
const watchedChannels = new Set()

function ensureWatched(channel) {
  if (watchedChannels.has(channel)) return
  watchedChannels.add(channel)
  receivedEvents[channel] = []
  ipcRenderer.on(channel, (_event, payload) => {
    receivedEvents[channel].push(payload)
  })
}

let activeUiCleanup = null

contextBridge.exposeInMainWorld('__seatR701Bridge', {
  watch(channel) {
    ensureWatched(channel)
    return true
  },
  getEvents(channel) {
    return (receivedEvents[channel] || []).slice()
  },
  clearEvents(channel) {
    receivedEvents[channel] = []
  },
  invoke(channel, payload) {
    return ipcRenderer.invoke(channel, payload)
  },
  send(channel, payload) {
    ipcRenderer.send(channel, payload)
  },
  installUiAutoResponder(requestChannel, responseChannel) {
    if (activeUiCleanup) {
      activeUiCleanup()
      activeUiCleanup = null
    }
    ensureWatched(requestChannel)
    const listener = (_event, req) => {
      if (!req || typeof req.id !== 'string') return
      ipcRenderer.send(responseChannel, {
        id: req.id,
        data: { answeredOn: responseChannel, op: req.op, args: req.args ?? {} },
      })
    }
    ipcRenderer.on(requestChannel, listener)
    activeUiCleanup = () => ipcRenderer.removeListener(requestChannel, listener)
    return true
  },
})
`,
  )

  const hostHtmlPath = path.join(tempDir, 'embedder-host.html')
  fs.writeFileSync(
    hostHtmlPath,
    `<!doctype html><html><head><meta charset="utf-8"><title>Embedded Host Test</title></head><body><div id="host-root">Host Shell</div></body></html>`,
  )

  const electronRunnerTs = path.join(tempDir, 'electron-runner.ts')
  const electronRunnerBundle = path.join(tempDir, 'electron-runner.cjs')
  const resultJsonPath = path.join(tempDir, 'result.json')

  fs.writeFileSync(
    electronRunnerTs,
    `import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { app, BrowserWindow, ipcMain, protocol, session } from 'electron'
import { operatorContext } from ${JSON.stringify(path.join(root, 'src/main/authorization.ts'))}
import { createEmbeddedBotHost } from ${JSON.stringify(path.join(root, 'src/main/electron/host.ts'))}
import { registerAgentsMediaProtocol, registerDesktopIpc } from ${JSON.stringify(path.join(root, 'src/main/electron/ipc.ts'))}
import { setExternalOpener } from ${JSON.stringify(path.join(root, 'src/main/external.ts'))}
import { handleRequest } from ${JSON.stringify(path.join(root, 'src/main/server.ts'))}
import { setPreferences } from ${JSON.stringify(path.join(root, 'src/main/store.ts'))}
import { askRenderer, getUiRequestChannel, rendererReady, resetUiBridge, setPrimaryWindow } from ${JSON.stringify(path.join(root, 'src/main/ui.ts'))}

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
    wins.every((w) => !w.isDestroyed() ? !w.isVisible() : true),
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
      preload: ${JSON.stringify(preloadPath)},
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false,
    },
  })

  await win.loadFile(${JSON.stringify(hostHtmlPath)})
  assertAllWindowsHidden('initial hidden host window load')

  // =========================================================================
  // Suite A: registerDesktopIpc channel prefixing, sender trust & dispose()
  // =========================================================================
  {
    let allowSender = true
    const externalOpened: string[] = []
    setExternalOpener(async (url) => {
      externalOpened.push(url)
    })
    setPrimaryWindow(() => win)

    // Intentionally pass a different rendererHtmlPath to prove isTrustedSender overrides standalone file check
    const ipc1 = registerDesktopIpc({
      getMainWindow: () => win,
      rendererHtmlPath: path.join(${JSON.stringify(tempDir)}, 'non-matching-standalone-index.html'),
      ipcChannelPrefix: 'aexus:',
      isTrustedSender: (event) => allowSender && event.sender === win.webContents,
    })

    assert.equal(getUiRequestChannel(), 'aexus:ui:request')
    assert.equal(ipcMain.listenerCount('aexus:renderer:ready'), 1)
    assert.equal(ipcMain.listenerCount('aexus:ui:response'), 1)
    assert.equal(ipcMain.listenerCount('aexus:desktop:start-image-drag'), 1)
    assert.equal(ipcMain.listenerCount('renderer:ready'), 0, 'Unprefixed renderer:ready must not be bound')

    await win.webContents.executeJavaScript(\`
      window.__seatR701Bridge.watch('aexus:desktop:image-drag-end');
      window.__seatR701Bridge.installUiAutoResponder('aexus:ui:request', 'aexus:ui:response');
      window.__seatR701Bridge.send('aexus:renderer:ready');
    \`)
    await waitUntil(() => rendererReady(win.webContents), 'aexus:renderer:ready marks webContents ready')

    // Inbound prefixed api:request succeeds for trusted sender
    const viewRes = await win.webContents.executeJavaScript(
      "window.__seatR701Bridge.invoke('aexus:api:request', { cmd: 'view.get', args: {} })",
    )
    assert.equal(viewRes?.ok, true, 'Expected trusted aexus:api:request to succeed')

    // Rejects when isTrustedSender returns false
    allowSender = false
    const untrustedRes = await win.webContents.executeJavaScript(
      "window.__seatR701Bridge.invoke('aexus:api:request', { cmd: 'view.get', args: {} })",
    )
    assert.equal(untrustedRes?.ok, false)
    assert.match(String(untrustedRes?.error), /Untrusted IPC sender/)
    allowSender = true

    // Inbound prefixed shell:openExternal
    await win.webContents.executeJavaScript(
      "window.__seatR701Bridge.invoke('aexus:shell:openExternal', 'https://example.com/docs')",
    )
    assert.deepEqual(externalOpened, ['https://example.com/docs'])

    // Inbound prefixed desktop:prepare-image-drag is registered (rejects invalid payload via handler, not missing handler)
    const dragPrepOutcome = await win.webContents.executeJavaScript(\`
      window.__seatR701Bridge.invoke('aexus:desktop:prepare-image-drag', null)
        .then((res) => ({ resolved: true, res }))
        .catch((err) => ({ resolved: false, message: String(err && err.message || err) }))
    \`)
    if (!dragPrepOutcome.resolved) {
      assert.doesNotMatch(dragPrepOutcome.message, /No handler registered/i)
    }

    // Inbound prefixed desktop:start-image-drag -> outbound prefixed desktop:image-drag-end on failure
    await win.webContents.executeJavaScript(
      "window.__seatR701Bridge.send('aexus:desktop:start-image-drag', { token: 'invalid-drag-token' })",
    )
    await waitUntil(async () => {
      const evs = await win.webContents.executeJavaScript(
        "window.__seatR701Bridge.getEvents('aexus:desktop:image-drag-end')",
      )
      return Array.isArray(evs) && evs.length >= 1 && evs[0]?.ok === false
    }, 'outbound aexus:desktop:image-drag-end received')

    // Outbound prefixed aexus:ui:request -> inbound prefixed aexus:ui:response round-trip
    const uiReply = await askRenderer<{ answeredOn: string; op: string }>('flush', { check: 'prefixed' }, 4000)
    assert.equal(uiReply.answeredOn, 'aexus:ui:response')
    assert.equal(uiReply.op, 'flush')

    // Dispose and verify 100% listener/handler/hook cleanup + idempotency
    ipc1.dispose()
    ipc1.dispose()

    assert.equal(getUiRequestChannel(), 'ui:request')
    assert.equal(ipcMain.listenerCount('aexus:renderer:ready'), 0)
    assert.equal(ipcMain.listenerCount('aexus:ui:response'), 0)
    assert.equal(ipcMain.listenerCount('aexus:desktop:start-image-drag'), 0)

    for (const removedHandle of [
      'aexus:api:request',
      'aexus:shell:openExternal',
      'aexus:desktop:prepare-image-drag',
    ]) {
      const errMsg = await win.webContents.executeJavaScript(\`
        window.__seatR701Bridge.invoke(\${JSON.stringify(removedHandle)}, {})
          .then(() => '')
          .catch((e) => String(e && e.message || e))
      \`)
      assert.match(errMsg, /No handler registered/i, 'Expected handler removed for ' + removedHandle)
    }

    // Core UI handler restored to default 'no window is open' thrower
    await assert.rejects(
      () => handleRequest({ cmd: 'ui.view', args: {} }, operatorContext()),
      /no window is open/,
    )

    // Re-registering with the exact same ipcChannelPrefix succeeds without 'Attempted to register a second handler'
    const ipc2 = registerDesktopIpc({
      getMainWindow: () => win,
      rendererHtmlPath: path.join(${JSON.stringify(tempDir)}, 'non-matching-standalone-index.html'),
      ipcChannelPrefix: 'aexus:',
      isTrustedSender: (event) => event.sender === win.webContents,
    })
    const viewRes2 = await win.webContents.executeJavaScript(
      "window.__seatR701Bridge.invoke('aexus:api:request', { cmd: 'view.get', args: {} })",
    )
    assert.equal(viewRes2?.ok, true)
    ipc2.dispose()
    resetUiBridge()

    checks.push('registerDesktopIpc prefixes all inbound/outbound channels, honors isTrustedSender, disposes cleanly, and re-registers without duplicate handler errors')
  }

  // =========================================================================
  // Suite B: Re-entrant & disposable registerAgentsMediaProtocol
  // =========================================================================
  {
    let initiatorChecks = 0
    const mediaUrl = 'agents-media://preview/00000000-0000-4000-8000-000000000000'

    const proto1 = registerAgentsMediaProtocol({
      getMainWindow: () => win,
      isAllowedInitiator: (_origin) => {
        initiatorChecks += 1
        return false
      },
    })
    const resDenied = await session.defaultSession.fetch(mediaUrl)
    assert.equal(resDenied.status, 403)
    assert.ok(initiatorChecks >= 1, 'Expected custom isAllowedInitiator to be invoked')

    proto1.dispose()
    const resDisposed = await session.defaultSession.fetch(mediaUrl)
    assert.equal(resDisposed.status, 404, 'Disposed media protocol slot should return 404')

    // Re-register twice consecutively in the same Electron process without throwing
    let proto3Checks = 0
    const proto2 = registerAgentsMediaProtocol({
      getMainWindow: () => win,
      isAllowedInitiator: () => true,
    })
    const proto3 = registerAgentsMediaProtocol({
      getMainWindow: () => win,
      isAllowedInitiator: () => {
        proto3Checks += 1
        return false
      },
    })

    // Disposing superseded proto2 must not clear active proto3
    proto2.dispose()
    const resProto3 = await session.defaultSession.fetch(mediaUrl)
    assert.equal(resProto3.status, 403)
    assert.ok(proto3Checks >= 1)

    proto3.dispose()
    const resAfterProto3 = await session.defaultSession.fetch(mediaUrl)
    assert.equal(resAfterProto3.status, 404)

    checks.push('registerAgentsMediaProtocol supports custom isAllowedInitiator, clean dispose(), and re-entrant re-registration in the same Electron process')
  }

  // =========================================================================
  // Suite C: createEmbeddedBotHost full lifecycle
  // =========================================================================
  {
    const hostEvents: Array<{ channel: string; payload: unknown }> = []
    const host = createEmbeddedBotHost({
      getWindow: () => win,
      isHiddenMode: () => true,
      ipcChannelPrefix: 'host-a:',
      isTrustedSender: (event) => event.sender === win.webContents,
      isAllowedMediaInitiator: () => true,
      onEvent: (channel, payload) => {
        hostEvents.push({ channel, payload })
      },
    })

    await win.webContents.executeJavaScript(\`
      window.__seatR701Bridge.watch('host-a:api:event');
      window.__seatR701Bridge.installUiAutoResponder('host-a:ui:request', 'host-a:ui:response');
    \`)

    await host.start()
    assertAllWindowsHidden('after host.start()')

    await win.webContents.executeJavaScript("window.__seatR701Bridge.send('host-a:renderer:ready')")
    await waitUntil(() => rendererReady(win.webContents), 'host-a:renderer:ready')

    // Trigger view change & store preference update through prefixed host-a:api:request
    const openLibRes = await win.webContents.executeJavaScript(
      "window.__seatR701Bridge.invoke('host-a:api:request', { cmd: 'view.open', args: { kind: 'library' } })",
    )
    assert.equal(openLibRes?.ok, true, 'Expected host-a:api:request view.open to succeed: ' + JSON.stringify(openLibRes))
    setPreferences({ language: 'en' })

    await waitUntil(async () => {
      const rendererEvents = await win.webContents.executeJavaScript(
        "window.__seatR701Bridge.getEvents('host-a:api:event')",
      )
      return (
        Array.isArray(rendererEvents) &&
        rendererEvents.some((e: any) => e?.channel === 'view:changed') &&
        rendererEvents.some((e: any) => e?.channel === 'store:changed' && typeof e?.payload?.revision === 'number')
      )
    }, 'win receives host-a:api:event for view:changed and normalized store:changed')

    assert.ok(
      hostEvents.some((e) => e.channel === 'view:changed'),
      'Expected options.onEvent to receive view:changed',
    )
    assert.ok(
      hostEvents.some((e) => e.channel === 'store:changed'),
      'Expected options.onEvent to receive store:changed',
    )

    // Exercise host.flush() over prefixed host-a:ui:request -> host-a:ui:response
    await win.webContents.executeJavaScript("window.__seatR701Bridge.clearEvents('host-a:ui:request')")
    await host.flush(4000)
    const flushRequests = await win.webContents.executeJavaScript(
      "window.__seatR701Bridge.getEvents('host-a:ui:request')",
    )
    assert.ok(
      Array.isArray(flushRequests) && flushRequests.some((r: any) => r?.op === 'flush'),
      'Expected host.flush() to emit host-a:ui:request with op=flush',
    )

    // Exercise attachWindow(undefined), detachNativeViews(), reapplyNativeViewBounds(), wake(), and re-attach
    host.attachWindow(undefined)
    await host.detachNativeViews()
    host.reapplyNativeViewBounds()
    host.wake()
    // flush() while detached should resolve cleanly as a no-op without throwing
    await host.flush(1000)
    host.attachWindow(win)

    assertAllWindowsHidden('before host.stop()')

    let savedCalls = 0
    await host.stop(() => {
      savedCalls += 1
    })
    assert.equal(savedCalls, 1, 'Expected stop(saved) callback to be invoked once')
    assert.equal(ipcMain.listenerCount('host-a:renderer:ready'), 0)
    assert.equal(ipcMain.listenerCount('host-a:ui:response'), 0)
    assert.equal(ipcMain.listenerCount('host-a:desktop:start-image-drag'), 0)

    // Idempotent second stop()
    await host.stop(() => {
      savedCalls += 1
    })
    assert.equal(savedCalls, 2, 'Expected idempotent second stop(saved) to invoke callback cleanly')
    assertAllWindowsHidden('after host.stop()')

    checks.push('createEmbeddedBotHost starts, forwards host-a:api:event, flushes via host-a:ui:request, detaches/wakes/reapplies bounds, stops cleanly, and keeps 0 visible windows')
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
    AEXUS_BOT_HOME: isolatedHome,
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

  console.log(`\nSeat 01 Round 7 verification passed (${passed} checks).`)
} finally {
  fs.rmSync(tempDir, { recursive: true, force: true })
}
