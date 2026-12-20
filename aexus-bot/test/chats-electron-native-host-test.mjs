import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { build as esbuild } from 'esbuild'
import { WebSocketServer } from 'ws'

const require = createRequire(import.meta.url)
const electronPath = require('electron')
const { _electron: playwrightElectron } = require('@playwright/test')
const execFileAsync = promisify(execFile)
const root = path.resolve(import.meta.dirname, '..')

let checks = 0
const pass = (label) => {
  checks++
  console.log(`PASS ${label}`)
}

// =============================================================================
// 1. Local Deterministic HTTP + Chunked Stream + WebSocket Server
// =============================================================================
const localServer = http.createServer((req, res) => {
  const url = new URL(req.url || '/', 'http://127.0.0.1')
  const pathname = url.pathname

  if (pathname === '/page-a') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end('<!doctype html><html><head><title>Native View Page A</title><script>window.__cachedRaf=window.requestAnimationFrame;window.__rafHits=0;(function tick(){window.__rafHits++;if(window.__rafHits<6)window.__cachedRaf(tick);})();window.__cachedXhrOpen=XMLHttpRequest.prototype.open;window.__cachedXhrSend=XMLHttpRequest.prototype.send;window.__fireCachedXhr=function(u){const x=new XMLHttpRequest();window.__cachedXhrOpen.call(x,"POST",u,true);window.__cachedXhrSend.call(x,"body");};</script></head><body><h1>Page A</h1></body></html>')
    return
  }

  if (pathname === '/page-b') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end('<!doctype html><html><head><title>Native View Page B</title></head><body><h1>Page B</h1><button id="other">Other</button><div id="editor" contenteditable="true" style="width:300px;height:40px;"><p>旧草稿内容</p></div><button id="send-btn" aria-label="Send prompt" style="width:80px;height:32px;">Send</button><script>window.__enterCount=0;window.__trustedClicks=0;document.getElementById("editor").addEventListener("keydown",e=>{if(e.key==="Enter")window.__enterCount++});document.getElementById("send-btn").addEventListener("click",e=>{if(e.isTrusted)window.__trustedClicks++});</script></body></html>')
    return
  }

  if (pathname === '/set-cookie') {
    const val = url.searchParams.get('val') || 'default'
    res.writeHead(200, {
      'content-type': 'application/json',
      'set-cookie': `aexus_partition_test=${encodeURIComponent(val)}; Path=/; Max-Age=3600`,
    })
    res.end(JSON.stringify({ set: val }))
    return
  }

  if (pathname === '/echo-cookie') {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ cookie: req.headers.cookie || '', ua: req.headers['user-agent'] || '' }))
    return
  }

  if (pathname === '/stream') {
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
    })
    res.write('data: {"chunk":1,"text":"第一段"}\n\n')
    setTimeout(() => {
      if (!res.writableEnded) res.write('data: {"chunk":2,"text":"第二段"}\n\n')
    }, 40)
    setTimeout(() => {
      if (!res.writableEnded) {
        res.write('data: [DONE]\n\n')
        res.end()
      }
    }, 80)
    return
  }

  res.writeHead(404, { 'content-type': 'text/plain' })
  res.end('not found')
})

const localWss = new WebSocketServer({ server: localServer, path: '/ws-echo' })
localWss.on('connection', (ws) => {
  ws.send(JSON.stringify({ kind: 'welcome', ok: true }))
  ws.on('message', (data) => {
    ws.send(JSON.stringify({ kind: 'echo', text: String(data) }))
  })
})

await new Promise((resolve) => localServer.listen(0, '127.0.0.1', resolve))
const serverPort = localServer.address().port
const baseUrl = `http://127.0.0.1:${serverPort}`
const wsUrl = `ws://127.0.0.1:${serverPort}/ws-echo`

const tempDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ac-eh-')))
const homeA = path.join(tempDir, 'a')
const homeB = path.join(tempDir, 'b')
fs.mkdirSync(homeA, { recursive: true })
fs.mkdirSync(homeB, { recursive: true })

try {
  // ===========================================================================
  // PART 1: Direct Real-Electron Verification of ElectronNativeWebHost
  // ===========================================================================
  const hostRunnerTs = path.join(tempDir, 'run-electron-host.ts')
  const hostRunnerCjs = path.join(tempDir, 'run-electron-host.cjs')

  fs.writeFileSync(
    hostRunnerTs,
    `
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { app, BrowserWindow } from 'electron'
import { ElectronNativeWebHost } from ${JSON.stringify(path.join(root, 'src/main/bot-bridge/electron-host.ts'))}

const AEXUS_HOME = process.env.AEXUS_BOT_HOME!
const BASE_URL = process.env.TEST_LOCAL_BASE!
const WS_URL = process.env.TEST_LOCAL_WS!

// Isolate Electron userData strictly inside temp AEXUS_BOT_HOME/electron
app.setPath('userData', path.join(AEXUS_HOME, 'electron'))
app.dock?.hide?.()

function assertZeroVisibleWindows(stage: string) {
  const wins = BrowserWindow.getAllWindows()
  for (const w of wins) {
    assert.equal(w.isVisible(), false, \`Window became visible at stage: \${stage}\`)
  }
}

app.whenReady().then(async () => {
  const mainWin = new BrowserWindow({
    width: 1200,
    height: 800,
    show: false,
    webPreferences: { sandbox: true },
  })
  assertZeroVisibleWindows('after mainWindow create')

  const host = new ElectronNativeWebHost({
    getMainWindow: () => mainWin,
    isHiddenMode: () => true,
    getPreloadPath: () => ${JSON.stringify(path.join(root, 'out/preload/native-webview.js'))},
  })

  try {
    assert.equal(host.isAvailable(), true)
    assert.equal(host.getPartitionName('chatgpt'), 'persist:chats-chatgpt')
    assert.equal(host.getPartitionName('grok'), 'persist:chats-grok')
    assert.equal(host.getPartitionName('gemini'), 'persist:chats-gemini')

    // 1. fetchInSession + persistent partition isolation + clean UA
    const setRes = await host.fetchInSession('chatgpt', \`\${BASE_URL}/set-cookie?val=chatgpt-only-secret\`, { method: 'GET' })
    assert.equal(setRes.status, 200)

    const cgptEcho = await host.fetchInSession('chatgpt', \`\${BASE_URL}/echo-cookie\`, { method: 'GET' })
    const cgptJson = JSON.parse(cgptEcho.bodyText)
    assert.ok(cgptJson.cookie.includes('aexus_partition_test=chatgpt-only-secret'), 'ChatGPT partition retained its own cookie')
    assert.ok(!/Electron\\//i.test(cgptJson.ua), \`UA must strip Electron/: \${cgptJson.ua}\`)

    const grokEcho = await host.fetchInSession('grok', \`\${BASE_URL}/echo-cookie\`, { method: 'GET' })
    const grokJson = JSON.parse(grokEcho.bodyText)
    assert.ok(!grokJson.cookie.includes('chatgpt-only-secret'), 'Grok partition MUST NOT see ChatGPT partition cookies')
    assertZeroVisibleWindows('after fetchInSession')

    // 2. Chunked streamFetchInSession
    const chunks: string[] = []
    const streamMeta = await host.streamFetchInSession(
      'chatgpt',
      \`\${BASE_URL}/stream\`,
      { method: 'GET' },
      (chunk) => chunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8')),
    )
    assert.equal(streamMeta.status, 200)
    const joined = chunks.join('')
    assert.ok(joined.includes('第一段') && joined.includes('第二段') && joined.includes('[DONE]'), 'Chunked stream received all SSE chunks')
    assertZeroVisibleWindows('after streamFetchInSession')

    // 3. attachView -> setBounds -> navigateView -> openWebSocketInView -> detachView
    const attached = await host.attachView({
      key: 'web:test-cgpt',
      target: 'web',
      id: 'test-cgpt',
      providerId: 'chatgpt',
      url: \`\${BASE_URL}/page-a\`,
      bounds: { x: 20, y: 40, width: 800, height: 600 },
    })
    assert.equal(attached.visible, true)
    assert.equal(attached.key, 'web:test-cgpt')
    assertZeroVisibleWindows('after attachView')

    const resized = await host.setBounds({ x: 30, y: 50, width: 700, height: 500 })
    assert.equal(resized?.bounds?.width, 700)
    assert.equal(resized?.bounds?.height, 500)
    assertZeroVisibleWindows('after setBounds')

    const nav = await host.navigateView('web:test-cgpt', \`\${BASE_URL}/page-b\`)
    assert.ok(nav.url.includes('/page-b'))
    assertZeroVisibleWindows('after navigateView')

    // 4. openWebSocketInView via CDP Runtime.addBinding
    const wsMessages: string[] = []
    let wsOpened = false
    const wsHandle = await host.openWebSocketInView('web:test-cgpt', WS_URL, undefined, {
      onOpen: () => { wsOpened = true },
      onMessage: (data) => { wsMessages.push(data) },
    })
    const waitUntil = async (fn: () => boolean, label: string) => {
      const deadline = Date.now() + 8000
      while (Date.now() < deadline) {
        if (fn()) return
        await new Promise((r) => setTimeout(r, 30))
      }
      throw new Error('Timeout: ' + label)
    }
    await waitUntil(() => wsOpened, 'WS open')
    await wsHandle.send('红黑树和AVL树的区别')
    await waitUntil(() => wsMessages.some((m) => m.includes('红黑树和AVL树的区别')), 'WS echo message')
    await wsHandle.close()
    assertZeroVisibleWindows('after openWebSocketInView')

    const detached = await host.detachView('web:test-cgpt')
    assert.equal(detached.detached, true)
    assert.equal(host.getActiveViewState(), null)
    assertZeroVisibleWindows('after detachView')

    // 4b. replaceFocusedTextInView focuses & replaces stale draft even when focus moved elsewhere (Turn 2+)
    const unattachedViewport = await host.executeInView<{ w: number; h: number }>(
      'web:test-cgpt',
      \`({ w: window.innerWidth, h: window.innerHeight })\`,
    )
    assert.ok(unattachedViewport.w >= 700 && unattachedViewport.h >= 500, \`Unattached WebContentsView must keep non-zero desktop viewport, got \${JSON.stringify(unattachedViewport)}\`)
    await host.executeInView('web:test-cgpt', \`document.getElementById('other')?.focus()\`)
    await host.replaceFocusedTextInView('web:test-cgpt', '计算机科学的算法有哪些？', '#editor')
    const replacedText = await host.executeInView<string>('web:test-cgpt', \`(document.getElementById('editor')?.innerText || '').trim()\`)
    assert.equal(replacedText, '计算机科学的算法有哪些？', 'replaceFocusedTextInView must focus and replace stale draft cleanly in hidden view')
    await host.pressKeyInView('web:test-cgpt', 'Enter', '#editor')
    const enterCount = await host.executeInView<number>('web:test-cgpt', \`window.__enterCount\`)
    assert.ok(enterCount >= 1, 'pressKeyInView must deliver trusted Enter keydown to editor in hidden view')
    const clickedSend = await host.clickInView('web:test-cgpt', 'button[aria-label="Send prompt"]')
    assert.equal(clickedSend, true, 'clickInView must locate and click visible enabled send button in hidden view')
    const trustedClicks = await host.executeInView<number>('web:test-cgpt', \`window.__trustedClicks\`)
    assert.ok(trustedClicks >= 1, 'clickInView must deliver genuine trusted mouse click (event.isTrusted === true)')
    await host.ensureView('web:bg-only', 'gemini', \`\${BASE_URL}/page-a\`)
    const bgViewport = await host.executeInView<{ w: number; h: number }>('web:bg-only', \`({ w: window.innerWidth, h: window.innerHeight })\`)
    assert.equal(bgViewport.w, 1280, 'Brand-new unattached WebContentsView must default to 1280px desktop width')
    assert.equal(bgViewport.h, 860, 'Brand-new unattached WebContentsView must default to 860px desktop height')
    // 4c. Document-start native-webview preload keeps rAF alive AND captures early-cached XHR streams in unattached views!
    await new Promise((r) => setTimeout(r, 320))
    const bgRafHits = await host.executeInView<number>('web:bg-only', \`window.__rafHits || 0\`)
    assert.ok(bgRafHits >= 3, \`Unattached WebContentsView rAF watchdog must pump early-cached rAF callbacks, got \${bgRafHits}\`)
    const tappedChunks: string[] = []
    let tappedFinished = false
    const removeBgTap = await host.installNetworkTap('web:bg-only', { urlPatterns: ['/stream'], methods: ['POST'] }, (ev) => {
      if (ev.kind === 'chunk' && ev.chunk) tappedChunks.push(ev.chunk)
      if (ev.kind === 'finished') tappedFinished = true
    })
    try {
      await host.executeInView('web:bg-only', \`window.__fireCachedXhr(\${JSON.stringify(\`\${BASE_URL}/stream\`)} )\`)
      await waitUntil(() => tappedFinished && tappedChunks.join('').includes('第二段'), 'early-cached XHR stream tap')
      assert.ok(tappedChunks.join('').includes('第一段'), 'Early-cached XHR stream tap captured chunk 1')
      assert.ok(tappedChunks.join('').includes('第二段'), 'Early-cached XHR stream tap captured chunk 2')
    } finally {
      removeBgTap()
    }
    assertZeroVisibleWindows('after replaceFocusedTextInView, pressKeyInView, rAF watchdog & early XHR tap')

    // 5. getAuthStatus & openAuthWindow (must NOT pop window in hidden mode!)
    const authStatus = await host.getAuthStatus('chatgpt')
    assert.equal(authStatus.providerId, 'chatgpt')
    assert.equal(typeof authStatus.authenticated, 'boolean')
    const authOpen = await host.openAuthWindow('chatgpt', \`\${BASE_URL}/page-a\`)
    assert.equal(authOpen.opened, false, 'openAuthWindow must not pop a visible window in hidden mode')
    assertZeroVisibleWindows('after getAuthStatus & openAuthWindow')

    // 6. Verify persistent Partitions directory was created under $AEXUS_BOT_HOME/electron/Partitions/
    const partitionsDir = path.join(AEXUS_HOME, 'electron', 'Partitions')
    await waitUntil(() => fs.existsSync(partitionsDir), 'Partitions directory on disk')
    const partitionEntries = fs.readdirSync(partitionsDir)
    assert.ok(
      partitionEntries.some((name) => name.includes('chats-chatgpt')),
      \`Expected chats-chatgpt under \${partitionsDir}, got: \${partitionEntries.join(', ')}\`,
    )

    console.log('ELECTRON_HOST_DIRECT_OK')
  } finally {
    await host.dispose()
    if (!mainWin.isDestroyed()) mainWin.destroy()
    app.quit()
  }
}).catch((err) => {
  console.error(err)
  process.exit(1)
})
`,
  )

  await esbuild({
    entryPoints: [hostRunnerTs],
    outfile: hostRunnerCjs,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node22',
    external: ['electron'],
    logLevel: 'silent',
  })

  const directEnv = {
    ...process.env,
    AEXUS_BOT_HOME: homeA,
    AEXUS_BOT_HIDDEN: '1',
    TEST_LOCAL_BASE: baseUrl,
    TEST_LOCAL_WS: wsUrl,
  }
  delete directEnv.ELECTRON_RUN_AS_NODE

  const directResult = await new Promise((resolve, reject) => {
    const child = spawn(electronPath, [hostRunnerCjs], {
      env: directEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (d) => { stdout += d.toString('utf8') })
    child.stderr.on('data', (d) => { stderr += d.toString('utf8') })
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new Error(`Direct ElectronNativeWebHost test timed out.\nSTDOUT:\n${stdout}\nSTDERR:\n${stderr}`))
    }, 30_000)
    child.on('exit', (code, signal) => {
      clearTimeout(timer)
      resolve({ code, signal, stdout, stderr })
    })
    child.on('error', (err) => {
      clearTimeout(timer)
      reject(err)
    })
  })

  assert.equal(
    directResult.code,
    0,
    `Direct ElectronNativeWebHost exited with code ${directResult.code} (signal ${directResult.signal}).\nSTDOUT:\n${directResult.stdout}\nSTDERR:\n${directResult.stderr}`,
  )
  assert.ok(directResult.stdout.includes('ELECTRON_HOST_DIRECT_OK'), `Missing OK marker:\n${directResult.stdout}`)
  pass('Real hidden ElectronNativeWebHost verified: Partitions isolation, fetchInSession, chunked streamFetchInSession, openWebSocketInView, attach/bounds/navigate/detach, getAuthStatus, zero visible windows, clean exit')

  // ===========================================================================
  // PART 2: Real Built App (out/main/index.js) Hidden-Mode Integration Check
  // ===========================================================================
  const appEnv = {
    ...process.env,
    AEXUS_BOT_HOME: homeB,
    AEXUS_BOT_PROJECTS: path.join(tempDir, 'projects'),
    AEXUS_BOT_WORKSPACES: path.join(tempDir, 'work'),
    AEXUS_BOT_HIDDEN: '1',
    AEXUS_BOT_CHATS_EXT_PORT: '0',
    AEXUS_BOT_TEST_BOTS_URL: 'http://127.0.0.1:1',
  }
  delete appEnv.ELECTRON_RUN_AS_NODE

  const app = await playwrightElectron.launch({
    executablePath: electronPath,
    args: [root],
    env: appEnv,
  })
  try {
    await app.firstWindow()
    const allHiddenInitial = await app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows().every((w) => !w.isVisible()),
    )
    assert.equal(allHiddenInitial, true, 'All BrowserWindows must be hidden on launch')

    const cli = async (...args) => {
      const { stdout } = await execFileAsync(process.execPath, [path.join(root, 'bin/agents'), ...args, '--json'], {
        env: appEnv,
        timeout: 20_000,
      })
      const parsed = JSON.parse(stdout)
      assert.ok(parsed.ok, `${args.join(' ')}: ${parsed.error}`)
      return parsed.data
    }

    // Wait for the Electron app's embedded Core control socket to come up
    let ready = false
    for (let i = 0; i < 100; i++) {
      try {
        await cli('status')
        ready = true
        break
      } catch {
        await new Promise((r) => setTimeout(r, 100))
      }
    }
    assert.equal(ready, true, 'Electron app Core control socket became ready')

    const status = await cli('chats', 'status')
    assert.equal(status.nativeWebViewAvailable, true, 'Real Electron app must expose nativeWebViewAvailable=true')

    const authStatus = await cli('chats', 'auth-status')
    assert.equal(authStatus.available, true)
    assert.ok(authStatus.providers.chatgpt && authStatus.providers.grok && authStatus.providers.gemini)

    const attached = await cli(
      'chats',
      'webview-attach',
      '--target',
      'web',
      '--id',
      'hidden-e2e-1',
      '--provider-id',
      'chatgpt',
      '--url',
      `${baseUrl}/page-a`,
      '--bounds',
      JSON.stringify({ x: 10, y: 10, width: 640, height: 480 }),
    )
    assert.equal(attached.visible, true)
    const bounded = await cli('chats', 'webview-bounds', '--x', '20', '--y', '20', '--width', '700', '--height', '500')
    assert.equal(bounded.bounds.width, 700)
    const navigated = await cli('chats', 'webview-navigate', '--url', `${baseUrl}/page-b`)
    assert.ok(navigated.url.includes('/page-b'))
    const detached = await cli('chats', 'webview-detach')
    assert.equal(detached.detached, true)

    const allHiddenAfter = await app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows().every((w) => !w.isVisible()),
    )
    assert.equal(allHiddenAfter, true, 'All BrowserWindows must remain hidden after WebContentsView attach/bounds/navigate/detach')
    pass('Real built hidden Electron app exposes nativeWebViewAvailable=true and handles webview attach/bounds/navigate/detach with zero visible windows')
  } finally {
    await app.close()
  }

  console.log(`\nALL ${checks} CHECKS PASSED in test/chats-electron-native-host-test.mjs`)
} finally {
  localWss.close()
  localServer.close()
  fs.rmSync(tempDir, { recursive: true, force: true })
}
