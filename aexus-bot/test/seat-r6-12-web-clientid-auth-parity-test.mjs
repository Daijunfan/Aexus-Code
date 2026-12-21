// Round 6 Seat 12 Verification Suite — Web ClientId Rotation, fetchWebAuthorized & Gate Keyboard Parity
// Covers: R6-UI-02 / R7-UI-02 (canonical Web clientId & auth rotation), R6-UI-01 (RichMessageText), R6-UI-03 (web/Gate.tsx)
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { build } from 'esbuild'
import { chromium, expect } from '@playwright/test'
import { WebSocketServer } from 'ws'
import { zhCN as zhCatalog } from '../src/renderer/src/i18n/zh-CN.ts'

const root = path.resolve(import.meta.dirname, '..')
const renderer = path.join(root, 'src/renderer/src')

// Deterministic 1x1 transparent PNG
const ONE_BY_ONE_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64',
)

const checks = []
function pass(label) {
  checks.push(label)
  console.log(`PASS [seat-r6-12] ${label}`)
}

function countLoc(relPath) {
  const full = path.join(root, relPath)
  assert.ok(fs.existsSync(full), `Expected file to exist: ${relPath}`)
  const raw = fs.readFileSync(full, 'utf8')
  const parts = raw.split(/\r?\n/)
  return raw.endsWith('\n') ? parts.length - 1 : parts.length
}

async function freePort() {
  const probe = net.createServer()
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve))
  const port = probe.address().port
  await new Promise((resolve) => probe.close(resolve))
  return port
}

function runStaticAudit() {
  const noDirectSessionStorageFiles = [
    'src/renderer/src/web/files.ts',
    'src/renderer/src/web/clientId.ts',
    'src/renderer/src/web/Gate.tsx',
    'src/renderer/src/chat/mediaPresentation.ts',
    'src/renderer/src/library/LibraryQuickLookSidebar.tsx',
    'src/renderer/src/chat/useReadingPosition.ts',
    'src/renderer/src/components/useMessenger.ts',
  ]

  for (const rel of noDirectSessionStorageFiles) {
    const src = fs.readFileSync(path.join(root, rel), 'utf8')
    assert.doesNotMatch(
      src,
      /sessionStorage\.getItem\s*\(\s*['"]aexus-bot-client['"]\s*\)/,
      `${rel} must not read sessionStorage.getItem('aexus-bot-client') directly`,
    )
  }

  for (const rel of [
    'src/renderer/src/chat/RichMessageText.tsx',
    'src/renderer/src/components/ChannelNewsCard.tsx',
    'src/renderer/src/library/LibraryQuickLookSidebar.tsx',
  ]) {
    const loc = countLoc(rel)
    assert.ok(loc <= 750, `${rel} must stay <= 750 LOC (got ${loc})`)
  }

  const richSrc = fs.readFileSync(path.join(root, 'src/renderer/src/chat/RichMessageText.tsx'), 'utf8')
  assert.doesNotMatch(richSrc, /['"]external\.open['"]/, 'RichMessageText.tsx must not call external.open RPC')
  assert.doesNotMatch(richSrc, /target\s*=\s*['"]_blank['"]/, 'RichMessageText.tsx must not render target="_blank"')
  assert.match(richSrc, /\bapi\.openExternal\s*\(/, 'RichMessageText.tsx must call api.openExternal(...)')

  const qlSrc = fs.readFileSync(path.join(root, 'src/renderer/src/library/LibraryQuickLookSidebar.tsx'), 'utf8')
  assert.match(qlSrc, /\bbuildWebDownloadUrl\b/, 'LibraryQuickLookSidebar.tsx must use buildWebDownloadUrl')
  assert.match(qlSrc, /\bfetchWebAuthorized\b/, 'LibraryQuickLookSidebar.tsx must use fetchWebAuthorized')

  // Ensure zero untranslated uiText('...') literals in web transport & Gate
  const aliases = new Set(Object.values(zhCatalog).map((v) => v.replace(/\s+/g, ' ').trim()))
  for (const rel of ['src/renderer/src/web/transport.ts', 'src/renderer/src/web/Gate.tsx']) {
    const src = fs.readFileSync(path.join(root, rel), 'utf8')
    for (const m of src.matchAll(/\buiText\(\s*(['"])((?:\\.|(?!\1).)+)\1/g)) {
      const key = m[2].replace(/\s+/g, ' ').trim()
      assert.ok(zhCatalog[key] !== undefined || aliases.has(key), `Missing zh-CN key "${key}" in ${rel}`)
    }
  }

  const archOut = execFileSync(process.execPath, [path.join(root, 'test/architecture-boundaries-test.mjs')], {
    cwd: root,
    encoding: 'utf8',
  })
  const archJson = JSON.parse(archOut)
  assert.deepEqual(archJson.after?.cycles, [], 'architecture-boundaries-test.mjs must report cycles: []')

  pass('Static audit: LOC bounds, 0 direct sessionStorage reads, 0 external.open/target="_blank", i18n parity & cycles: []')
}

async function buildWebHarnessBundle(tempDir) {
  const styles = [
    ...fs.readFileSync(path.join(renderer, 'main.tsx'), 'utf8').matchAll(/import\s+(['"])([^'"]+\.css)\1/g),
  ]
    .map(([, , file]) => 'import ' + JSON.stringify(file.startsWith('.') ? path.resolve(renderer, file) : file))
    .join('\n')

  const harnessSource = `
    import React, { useEffect, useRef, useState } from 'react'
    import { createRoot } from 'react-dom/client'
    import { setInterfaceLanguage } from './i18n'
    import { WebGate } from './web/Gate'
    import {
      buildWebDownloadUrl,
      fetchWebAuthorized,
      getWebClientId,
      getWebTransportDebugState,
      onWebClientIdChange,
      reconnectWebNow,
    } from './web/transport'
    import { getWebClientId as getClientIdFromHelper } from './web/clientId'
    import { downloadBrowserFile } from './web/files'
    import { mediaSourceUrl } from './chat/mediaPresentation'
    import {
      RichMessageText,
      getRichMarkdownPerfStats,
      resetRichMarkdownPerfStats,
    } from './chat/RichMessageText'
    import { BoundedLru } from './utils/boundedLru'
    ${styles}

    setInterfaceLanguage('en')

    const observedRotations = []
    onWebClientIdChange((nextId) => {
      observedRotations.push(nextId)
    })

    function safeReadStorage(key) {
      try {
        return localStorage.getItem(key)
      } catch {
        return null
      }
    }
    function safeWriteStorage(key, val) {
      try {
        if (val === null) localStorage.removeItem(key)
        else localStorage.setItem(key, val)
      } catch {}
    }

    function ControllerAndMediaProbe() {
      const [clientId, setClientId] = useState(() => getWebClientId())
      const [prompt, setPromptState] = useState('')
      const prevKeyRef = useRef('aexus.web-ai-drafts:' + clientId)
      const promptRef = useRef('')

      useEffect(() => {
        return onWebClientIdChange((nextId) => {
          const prevKey = prevKeyRef.current
          const nextKey = 'aexus.web-ai-drafts:' + nextId
          if (prevKey !== nextKey) {
            if (promptRef.current) {
              safeWriteStorage(nextKey, JSON.stringify({ prompt: promptRef.current }))
            }
            safeWriteStorage(prevKey, null)
            prevKeyRef.current = nextKey
          }
          setClientId(nextId)
        })
      }, [])

      const setPrompt = (next) => {
        promptRef.current = next
        setPromptState(next)
        safeWriteStorage('aexus.web-ai-drafts:' + getWebClientId(), JSON.stringify({ prompt: next }))
      }

      const draftStorageKey = 'aexus.web-ai-drafts:' + clientId
      const downloadImgHref = buildWebDownloadUrl({ path: 'diagram.png', shared: true })
      const downloadDocHref = buildWebDownloadUrl({ path: 'report.pdf', shared: true })

      const [streamState, setStreamState] = useState({ text: '### Block 1\\nBody 1', streaming: true })
      window.__setStreamState = setStreamState

      useEffect(() => {
        window.__probeCtrl = {
          draftStorageKey,
          prompt,
          setPrompt,
        }
      }, [draftStorageKey, prompt])

      return (
        <div className="aexus-bot-root" data-host-mode="standalone" style={{ minHeight: '100%', height: 'auto', overflow: 'visible' }}>
          <div
            data-testid="seat12-authed-stage"
            data-draft-storage-key={draftStorageKey}
            style={{ padding: '48px 64px', overflow: 'auto', minHeight: '600px' }}
          >
            <div id="round-att-stage">
              <img data-chats-sent-image="true" src={downloadImgHref} alt="diagram.png" />
              <a className="attachment-pill" href={downloadDocHref}>report.pdf</a>
            </div>
            <div id="md-stage" style={{ padding: '24px 48px' }}>
              <RichMessageText
                stateKey="seat12-links"
                text={[
                  'Links: [InApp](aexus://messages/inbox) | [Docs](https://example.com/docs) | [Mail](mailto:sec@example.com) | https://example.org/bare | [Blocked](javascript:alert(1))',
                ].join('\\n')}
                streaming={false}
              />
            </div>
            <div id="stream-md-stage">
              <RichMessageText stateKey="seat12-stream" text={streamState.text} streaming={streamState.streaming} />
            </div>
          </div>
          <div className="aexus-bot-portal-host" />
        </div>
      )
    }

    window.__seat12 = {
      observedRotations,
      getWebClientId,
      getClientIdFromHelper,
      onWebClientIdChange,
      getDebug: getWebTransportDebugState,
      buildWebDownloadUrl,
      fetchWebAuthorized,
      reconnectWebNow,
      downloadBrowserFile,
      mediaSourceUrl,
      BoundedLru,
      getRichMarkdownPerfStats,
      resetRichMarkdownPerfStats,
    }

    createRoot(document.getElementById('root')).render(
      <WebGate>
        <ControllerAndMediaProbe />
      </WebGate>,
    )
  `

  const outfile = path.join(tempDir, 'seat-r6-12-harness.js')
  await build({
    stdin: { contents: harnessSource, resolveDir: renderer, loader: 'tsx' },
    bundle: true,
    outfile,
    jsx: 'automatic',
    define: { 'process.env.NODE_ENV': '"production"' },
    plugins: [
      {
        name: 'stub-vite-urls',
        setup(b) {
          b.onResolve({ filter: /\?(url|worker|raw)$/ }, (args) => ({
            path: args.path,
            namespace: 'stub-url',
          }))
          b.onLoad({ filter: /.*/, namespace: 'stub-url' }, () => ({
            contents: 'export default "data:text/javascript,"',
            loader: 'js',
          }))
        },
      },
    ],
    loader: {
      '.woff': 'dataurl',
      '.woff2': 'dataurl',
      '.ttf': 'dataurl',
      '.svg': 'dataurl',
      '.png': 'dataurl',
      '.jpg': 'dataurl',
      '.jpeg': 'dataurl',
      '.webp': 'dataurl',
    },
    logLevel: 'silent',
  })

  const cssPath = outfile.replace(/\.js$/, '.css')
  return {
    bundleJs: fs.readFileSync(outfile, 'utf8'),
    bundleCss: fs.existsSync(cssPath) ? fs.readFileSync(cssPath, 'utf8') : '',
  }
}

async function runHeadlessWebParitySuite() {
  const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'aexus-seat-r6-12-home-'))
  process.env.AEXUS_BOT_HOME = tempHome
  const tempBuild = fs.mkdtempSync(path.join(os.tmpdir(), 'aexus-seat-r6-12-build-'))
  const port = await freePort()

  let server
  let wss
  let browser
  const activeSockets = new Set()

  const state = {
    authed: true,
    attachmentStatus: 200,
    wsRotateNext: false,
    wsClientIds: [],
    downloadClientParams: [],
    rpcCalls: [],
    bootstrapCount: 0,
  }

  try {
    const { bundleJs, bundleCss } = await buildWebHarnessBundle(tempBuild)

    wss = new WebSocketServer({ noServer: true })
    server = http.createServer((req, res) => {
      const url = new URL(req.url || '/', `http://127.0.0.1:${port}`)
      if (url.pathname === '/') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        res.end(
          `<!doctype html><html data-client-mode="web" data-theme="white"><head><link rel="stylesheet" href="/bundle.css"></head><body><div id="root"></div><script src="/bundle.js"></script></body></html>`,
        )
        return
      }
      if (url.pathname === '/bundle.js') {
        res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8' })
        res.end(bundleJs)
        return
      }
      if (url.pathname === '/bundle.css') {
        res.writeHead(200, { 'content-type': 'text/css; charset=utf-8' })
        res.end(bundleCss)
        return
      }
      if (url.pathname === '/api/login') {
        state.authed = true
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true, data: { csrf: 'csrf-r6-12' } }))
        return
      }
      if (url.pathname === '/api/bootstrap') {
        state.bootstrapCount++
        if (!state.authed) {
          res.writeHead(401, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ ok: false, error: 'Unauthenticated' }))
          return
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            ok: true,
            data: { csrf: 'csrf-r6-12', server: { os: 'macos', hostname: 'seat12-core' } },
          }),
        )
        return
      }
      if (url.pathname === '/api/download') {
        state.downloadClientParams.push({
          pathname: url.pathname,
          client: url.searchParams.get('client') || '',
          method: req.method || 'GET',
        })
        if (state.attachmentStatus === 401) {
          res.writeHead(401, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ ok: false, error: 'Session expired' }))
          return
        }
        res.writeHead(200, {
          'content-type': 'image/png',
          'content-length': String(ONE_BY_ONE_PNG.length),
          'cache-control': 'no-store',
        })
        res.end(req.method === 'HEAD' ? undefined : ONE_BY_ONE_PNG)
        return
      }
      if (url.pathname === '/api/rpc') {
        let body = ''
        req.on('data', (chunk) => {
          body += chunk
        })
        req.on('end', () => {
          let parsed = {}
          try {
            parsed = JSON.parse(body || '{}')
          } catch {}
          state.rpcCalls.push(parsed)
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ ok: true, data: {} }))
        })
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, data: {} }))
    })

    server.on('upgrade', (req, sock, head) => {
      const url = new URL(req.url || '/', `http://127.0.0.1:${port}`)
      wss.handleUpgrade(req, sock, head, (ws) => {
        activeSockets.add(ws)
        ws.on('close', () => activeSockets.delete(ws))
        const cid = url.searchParams.get('client') || ''
        state.wsClientIds.push(cid)
        if (state.wsRotateNext) {
          state.wsRotateNext = false
          ws.close(4000, 'Client already connected')
          return
        }
        ws.send(JSON.stringify({ type: 'ready', seq: 1, epoch: 'epoch-r6-12' }))
      })
    })

    await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve))

    browser = await chromium.launch({
      headless: true,
      ...(process.platform === 'darwin' && !fs.existsSync(chromium.executablePath()) ? { channel: 'chrome' } : {}),
    })

    // =========================================================================
    // 1. Live WS 4000 clientId rotation across transport, clientId.ts, files,
    //    buildWebDownloadUrl & mediaPresentation
    // =========================================================================
    {
      const page = await browser.newPage({ viewport: { width: 1280, height: 860 } })
      await page.emulateMedia({ reducedMotion: 'reduce' })
      const pageErrors = []
      page.on('pageerror', (err) => pageErrors.push(err.message))

      await page.goto(`http://127.0.0.1:${port}/`)
      const stage = page.locator('[data-testid="seat12-authed-stage"]')
      await expect(stage).toBeVisible({ timeout: 10000 })
      await expect
        .poll(() => page.evaluate(() => window.__seat12.getDebug().connected), { timeout: 5000 })
        .toBe(true)

      const initialClientId = await page.evaluate(() => window.__seat12.getWebClientId())
      const initialHelperId = await page.evaluate(() => window.__seat12.getClientIdFromHelper())
      assert.ok(initialClientId.length > 0, 'Initial getWebClientId() must be non-empty')
      assert.equal(initialHelperId, initialClientId, 'web/clientId.ts must match web/transport.ts getWebClientId()')
      await expect(stage).toHaveAttribute('data-draft-storage-key', `aexus.web-ai-drafts:${initialClientId}`)

      await page.evaluate(() => {
        window.__probeCtrl.setPrompt('Draft surviving WS 4000 clientId rotation')
      })
      await expect
        .poll(() =>
          page.evaluate((cid) => localStorage.getItem(`aexus.web-ai-drafts:${cid}`) || '', initialClientId),
        )
        .toContain('Draft surviving WS 4000 clientId rotation')

      // Trigger WS 4000 conflict rotation on the live WebSocket
      for (const ws of [...activeSockets]) {
        ws.close(4000, 'Client already connected')
      }

      await expect
        .poll(() => page.evaluate(() => window.__seat12.observedRotations.length), { timeout: 5000 })
        .toBe(1)
      await expect
        .poll(() => page.evaluate(() => window.__seat12.getDebug().connected), { timeout: 5000 })
        .toBe(true)

      const rotatedAudit = await page.evaluate((prevCid) => {
        const nextCid = window.__seat12.getWebClientId()
        const nextHelperCid = window.__seat12.getClientIdFromHelper()
        let capturedDownloadHref = ''
        let capturedDownloadAttr = ''
        const origClick = HTMLAnchorElement.prototype.click
        HTMLAnchorElement.prototype.click = function () {
          capturedDownloadHref = this.href
          capturedDownloadAttr = this.download
        }
        try {
          window.__seat12.downloadBrowserFile({ path: 'reports/q4-summary.pdf', shared: true })
        } finally {
          HTMLAnchorElement.prototype.click = origClick
        }

        const sentImgSrc = document.querySelector('#round-att-stage img[data-chats-sent-image]')?.getAttribute('src') || ''
        const sentDocHref = document.querySelector('#round-att-stage a.attachment-pill')?.getAttribute('href') || ''

        return {
          nextCid,
          nextHelperCid,
          observedRotations: window.__seat12.observedRotations.slice(),
          draftStorageKey: window.__probeCtrl.draftStorageKey,
          inMemoryPrompt: window.__probeCtrl.prompt,
          prevStorageRaw: localStorage.getItem(`aexus.web-ai-drafts:${prevCid}`),
          nextStorageRaw: localStorage.getItem(`aexus.web-ai-drafts:${nextCid}`),
          capturedDownloadHref,
          capturedDownloadAttr,
          sentImgSrc,
          sentDocHref,
          resolvedDownloadUrl: window.__seat12.buildWebDownloadUrl({ path: 'diagram.png', shared: true }),
          resolvedMediaUrl: window.__seat12.mediaSourceUrl('media-42'),
        }
      }, initialClientId)

      assert.notEqual(rotatedAudit.nextCid, initialClientId, 'WS 4000 must rotate clientId')
      assert.equal(rotatedAudit.nextHelperCid, rotatedAudit.nextCid, 'web/clientId.ts must return rotated clientId')
      assert.deepEqual(rotatedAudit.observedRotations, [rotatedAudit.nextCid])
      assert.equal(rotatedAudit.draftStorageKey, `aexus.web-ai-drafts:${rotatedAudit.nextCid}`)
      assert.equal(rotatedAudit.inMemoryPrompt, 'Draft surviving WS 4000 clientId rotation')
      assert.equal(rotatedAudit.prevStorageRaw, null, 'Stale pre-rotation draftStorageKey must be cleaned up')
      assert.ok(
        (rotatedAudit.nextStorageRaw || '').includes('Draft surviving WS 4000 clientId rotation'),
        'Draft must migrate immediately to rotated draftStorageKey in localStorage',
      )

      const dlUrl = new URL(rotatedAudit.capturedDownloadHref)
      assert.equal(dlUrl.pathname, '/api/download')
      assert.equal(dlUrl.searchParams.get('client'), rotatedAudit.nextCid)
      assert.equal(rotatedAudit.capturedDownloadAttr, 'q4-summary.pdf')

      assert.ok(
        rotatedAudit.sentImgSrc.includes(`client=${encodeURIComponent(rotatedAudit.nextCid)}`),
        `Image src must update to rotated clientId (got ${rotatedAudit.sentImgSrc})`,
      )
      assert.ok(
        rotatedAudit.sentDocHref.includes(`client=${encodeURIComponent(rotatedAudit.nextCid)}`),
        `Attachment link must update to rotated clientId (got ${rotatedAudit.sentDocHref})`,
      )
      assert.ok(
        rotatedAudit.resolvedDownloadUrl.includes(`client=${encodeURIComponent(rotatedAudit.nextCid)}`),
        'buildWebDownloadUrl must use rotated clientId',
      )
      assert.equal(
        new URL(rotatedAudit.resolvedMediaUrl).searchParams.get('client'),
        rotatedAudit.nextCid,
        'mediaPresentation.mediaSourceUrl must use rotated clientId',
      )
      assert.deepEqual(pageErrors, [])
      pass('R6-UI-02a / R7-UI-02: WS 4000 clientId rotation propagates across transport, clientId.ts, downloadBrowserFile & media helpers')

      // =========================================================================
      // 2. fetchWebAuthorized HTTP 401 -> authenticated: false + WebGate login overlay,
      //    plus RichMessageText external links -> api.openExternal (NOT external.open)
      // =========================================================================
      await page.route('**/api/media/expired', (route) =>
        route.fulfill({ status: 403, json: { code: 'FORBIDDEN', error: 'Preview expired' } }),
      )
      await page.route('**/api/download?provider', (route) =>
        route.fulfill({ status: 401, json: { code: 'BOT_AUTH_REQUIRED' } }),
      )
      const resources = await page.evaluate(async () => {
        const { fetchWebAuthorized, getDebug } = window.__seat12
        const media = await fetchWebAuthorized('/api/media/expired')
        const download = await fetchWebAuthorized('/api/download?provider')
        const bootstrap = await fetchWebAuthorized('/api/bootstrap')
        return [media.status, (await download.json()).code, bootstrap.status, getDebug().authenticated]
      })
      assert.deepEqual(resources, [403, 'BOT_AUTH_REQUIRED', 200, true])
      pass('Media permission errors and provider download failures preserve the Core session and response body')

      state.attachmentStatus = 401
      await page.evaluate(async () => {
        const url = window.__seat12.buildWebDownloadUrl({ path: 'chart.png', shared: true })
        await window.__seat12.fetchWebAuthorized(url).catch(() => {})
      })
      await expect(page.locator('.web-login-overlay .web-login input')).toBeVisible({ timeout: 5000 })
      assert.equal(
        await page.evaluate(() => window.__seat12.getDebug().authenticated),
        false,
        'fetchWebAuthorized 401 must reset authenticated = false',
      )

      // Re-authenticate via WebGate
      state.attachmentStatus = 200
      await page.locator('.web-login input').fill('valid-seat12-token')
      await page.getByRole('button', { name: 'Enter workspace', exact: true }).click()
      await expect
        .poll(() => page.evaluate(() => window.__seat12.getDebug().connected), { timeout: 5000 })
        .toBe(true)
      pass('R6-UI-02b: fetchWebAuthorized HTTP 401 triggers WebGate login re-auth overlay and recovers on login')

      // 2C. RichMessageText external links route to api.openExternal (window.open in --web), NOT external.open RPC
      state.rpcCalls.length = 0
      await page.evaluate(() => {
        window.__windowOpenCalls = []
        window.open = (...args) => {
          window.__windowOpenCalls.push(args)
          return null
        }
      })

      const extLinks = page.locator('#md-stage a.aexus-inline-link.is-external[data-link-kind="external"]')
      await expect(extLinks).toHaveCount(3)
      const extTargets = await extLinks.evaluateAll((els) => els.map((a) => a.getAttribute('target')))
      assert.deepEqual(extTargets, [null, null, null], 'External links must never render target="_blank"')
      assert.equal(await page.locator('#md-stage a[href^="javascript:"]').count(), 0, 'javascript: links must be blocked')

      // Left-click, middle-click (auxclick button 1), and Meta-click
      await extLinks.nth(0).click()
      await extLinks.nth(1).click({ button: 'middle' })
      await extLinks.nth(2).click({ modifiers: ['Meta'] })

      const windowOpens = await page.evaluate(() => window.__windowOpenCalls)
      assert.deepEqual(windowOpens, [
        ['https://example.com/docs', '_blank', 'noopener,noreferrer'],
        ['mailto:sec@example.com', '_blank', 'noopener,noreferrer'],
        ['https://example.org/bare', '_blank', 'noopener,noreferrer'],
      ])
      assert.equal(
        state.rpcCalls.some((c) => c.cmd === 'external.open'),
        false,
        'RichMessageText external links must NOT invoke Core external.open RPC',
      )

      // In-app aexus://messages link still dispatches view.open RPC
      await page.locator('#md-stage a.aexus-inline-link.is-inapp[data-link-kind="inapp"]').click()
      await expect.poll(() => state.rpcCalls.some((c) => c.cmd === 'view.open')).toBe(true)

      // Streaming parse cache retention across streaming: true -> false on >480-char multi-segment markdown
      const streamAudit = await page.evaluate(async () => {
        const { getRichMarkdownPerfStats, resetRichMarkdownPerfStats } = window.__seat12
        const waitFrame = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
        resetRichMarkdownPerfStats()
        const full = Array.from(
          { length: 10 },
          (_, idx) => `### Section ${idx + 1}\nDetailed paragraph ${idx + 1} with **bold**, \`code_${idx}\`, and [Link](https://example.com/${idx}).`,
        ).join('\n\n')
        window.__setStreamState({ text: full, streaming: true })
        const deadline = Date.now() + 3000
        while (Date.now() < deadline && !(document.querySelector('#stream-md-stage')?.textContent || '').includes('Section 10')) {
          await new Promise((r) => setTimeout(r, 10))
        }
        await waitFrame()
        const beforeFinish = getRichMarkdownPerfStats()
        window.__setStreamState({ text: full, streaming: false })
        await waitFrame()
        const afterFinish = getRichMarkdownPerfStats()
        return {
          beforeFinish,
          afterFinish,
          stageTextLen: (document.querySelector('#stream-md-stage')?.textContent || '').length,
          deltaFullParses: afterFinish.fullParses - beforeFinish.fullParses,
          deltaSegmentParses: afterFinish.segmentParses - beforeFinish.segmentParses,
        }
      })
      assert.equal(streamAudit.deltaFullParses, 0, `streaming: true -> false on identical text must perform 0 full re-parses (${JSON.stringify(streamAudit)})`)
      assert.equal(streamAudit.deltaSegmentParses, 0, `streaming: true -> false on identical text must perform 0 segment re-parses (${JSON.stringify(streamAudit)})`)
      pass('R6-UI-01: RichMessageText routes left/middle/Meta external links to api.openExternal with 0 target="_blank", 0 external.open RPCs, and 0 stream completion re-parses')

      // =========================================================================
      // 3. BoundedLru eviction & disconnected WebGate reconnect pill keyboard accessibility (Enter & Space)
      // =========================================================================
      const cacheCapAudit = await page.evaluate(() => {
        const { BoundedLru } = window.__seat12
        const lru = new BoundedLru(512)
        for (let i = 0; i < 692; i++) {
          lru.set(`https://cdn.example.test/generated-${i}.png`, true)
        }
        return {
          oldestEvicted: lru.get('https://cdn.example.test/generated-0.png') === undefined,
          secondOldestEvicted: lru.get('https://cdn.example.test/generated-50.png') === undefined,
          newestRetained: lru.get('https://cdn.example.test/generated-691.png') === true,
        }
      })
      assert.equal(cacheCapAudit.oldestEvicted, true)
      assert.equal(cacheCapAudit.secondOldestEvicted, true)
      assert.equal(cacheCapAudit.newestRetained, true)

      await page.evaluate(() => {
        const origSetTimeout = window.setTimeout.bind(window)
        window.__origSetTimeout = origSetTimeout
        window.setTimeout = (fn, ms, ...rest) =>
          origSetTimeout(fn, typeof ms === 'number' && ms >= 900 ? 60_000 : ms, ...rest)
      })

      // Test Enter key on disconnected pill
      for (const ws of [...activeSockets]) ws.terminate()
      await expect
        .poll(() => page.evaluate(() => window.__seat12.getDebug().connected), { timeout: 5000 })
        .toBe(false)

      const pillBtn = page.locator('button.web-connection-pill')
      await expect(pillBtn).toBeVisible()
      const ariaLabel = await pillBtn.getAttribute('aria-label')
      assert.ok(ariaLabel && ariaLabel.includes('Reconnect'), `Expected accessible aria-label on pill, got ${ariaLabel}`)

      await pillBtn.focus()
      assert.equal(
        await pillBtn.evaluate((el) => document.activeElement === el),
        true,
        'Disconnected .web-connection-pill must be keyboard-focusable',
      )
      const bootstrapsBeforeEnter = state.bootstrapCount
      await page.keyboard.press('Enter')
      await expect.poll(() => state.bootstrapCount, { timeout: 5000 }).toBeGreaterThan(bootstrapsBeforeEnter)
      await expect
        .poll(() => page.evaluate(() => window.__seat12.getDebug().connected), { timeout: 5000 })
        .toBe(true)
      await expect(page.locator('span.web-connection-pill')).toHaveCount(1)

      // Test Space key on disconnected pill
      for (const ws of [...activeSockets]) ws.terminate()
      await expect
        .poll(() => page.evaluate(() => window.__seat12.getDebug().connected), { timeout: 5000 })
        .toBe(false)
      await expect(pillBtn).toBeVisible()
      await pillBtn.focus()
      const bootstrapsBeforeSpace = state.bootstrapCount
      await page.keyboard.press('Space')
      await expect.poll(() => state.bootstrapCount, { timeout: 5000 }).toBeGreaterThan(bootstrapsBeforeSpace)
      await expect
        .poll(() => page.evaluate(() => window.__seat12.getDebug().connected), { timeout: 5000 })
        .toBe(true)

      await page.evaluate(() => {
        if (window.__origSetTimeout) window.setTimeout = window.__origSetTimeout
      })
      assert.deepEqual(pageErrors, [])
      pass('R6-UI-03: Disconnected WebGate .web-connection-pill renders as keyboard-focusable <button> and activates reconnectWebNow on Enter and Space')

      let attempts = 0
      let error = 'Permission denied'
      await page.route('**/api/rpc', (route) => {
        attempts++
        return route.fulfill({ status: 403, json: { ok: false, code: 'FORBIDDEN', error } })
      })
      const snapshot = () => page.evaluate(() => window.agents.snapshot('messenger.state', {}))
      const before = state.bootstrapCount
      await assert.rejects(snapshot(), /Permission denied/)
      assert.deepEqual([attempts, state.bootstrapCount - before], [1, 0])
      error = 'Invalid CSRF token'
      attempts = 0
      await assert.rejects(snapshot(), /Invalid CSRF token/)
      assert.deepEqual([attempts, state.bootstrapCount - before], [2, 1])
      assert.equal(await page.evaluate(() => window.__seat12.getDebug().authenticated), true)
      state.authed = false
      attempts = 0
      await assert.rejects(snapshot(), /Unauthenticated/)
      assert.deepEqual([attempts, state.bootstrapCount - before], [1, 2])
      await expect(page.locator('.web-login-overlay')).toBeVisible()
      state.authed = true
      pass('Only CSRF failures retry once, and a bootstrap 401 ends the session before replay')
      await page.close()
    }

    // =========================================================================
    // 4. Disabled / Sandboxed sessionStorage & localStorage Resilience
    // =========================================================================
    {
      const sandboxContext = await browser.newContext({ viewport: { width: 1280, height: 860 } })
      await sandboxContext.addInitScript(() => {
        const deny = () => {
          throw new DOMException('Storage disabled by sandbox policy', 'SecurityError')
        }
        Object.defineProperty(window, 'sessionStorage', { configurable: true, get: deny })
        Object.defineProperty(window, 'localStorage', { configurable: true, get: deny })
      })
      const sandboxPage = await sandboxContext.newPage()
      const sandboxErrors = []
      sandboxPage.on('pageerror', (err) => sandboxErrors.push(err.message))

      state.wsRotateNext = true
      await sandboxPage.goto(`http://127.0.0.1:${port}/`)
      await expect(sandboxPage.locator('[data-testid="seat12-authed-stage"]')).toBeVisible({ timeout: 10000 })
      await expect
        .poll(() => sandboxPage.evaluate(() => window.__seat12.getDebug().connected), { timeout: 5000 })
        .toBe(true)

      const sandboxAudit = await sandboxPage.evaluate(() => {
        const cid = window.__seat12.getWebClientId()
        const helperCid = window.__seat12.getClientIdFromHelper()
        window.__probeCtrl.setPrompt('In-memory draft with blocked Web Storage')
        let downloadHref = ''
        const origClick = HTMLAnchorElement.prototype.click
        HTMLAnchorElement.prototype.click = function () {
          downloadHref = this.href
        }
        try {
          window.__seat12.downloadBrowserFile({ path: 'sandbox/notes.txt', shared: true })
        } finally {
          HTMLAnchorElement.prototype.click = origClick
        }
        return {
          cid,
          helperCid,
          rotations: window.__seat12.observedRotations.slice(),
          draftStorageKey: window.__probeCtrl.draftStorageKey,
          downloadClient: new URL(downloadHref).searchParams.get('client'),
        }
      })

      assert.ok(sandboxAudit.cid.length > 0, 'In-memory clientId must work when sessionStorage throws SecurityError')
      assert.equal(sandboxAudit.helperCid, sandboxAudit.cid, 'web/clientId.ts must return in-memory clientId under blocked storage')
      assert.deepEqual(sandboxAudit.rotations, [sandboxAudit.cid], 'WS 4000 rotation must work with disabled storage')
      assert.equal(sandboxAudit.draftStorageKey, `aexus.web-ai-drafts:${sandboxAudit.cid}`)
      assert.equal(sandboxAudit.downloadClient, sandboxAudit.cid)
      assert.deepEqual(sandboxErrors, [], `Expected 0 errors with blocked Web Storage, got ${JSON.stringify(sandboxErrors)}`)
      pass('R6-UI-02d: transport, clientId.ts, and downloadBrowserFile survive blocked sessionStorage/localStorage and WS 4000 rotation')

      await sandboxContext.close()
    }
  } finally {
    await browser?.close().catch(() => {})
    for (const ws of [...activeSockets]) {
      try {
        ws.terminate()
      } catch {}
    }
    wss?.close()
    if (server) await new Promise((resolve) => server.close(resolve))
    fs.rmSync(tempBuild, { recursive: true, force: true })
    fs.rmSync(tempHome, { recursive: true, force: true })
  }
}

runStaticAudit()
await runHeadlessWebParitySuite()
console.log(`ALL SEAT-R6-12 CHECKS PASSED (${checks.length} checks)`)
