import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { createRequire } from 'node:module'
import { build } from 'esbuild'
import WebSocket, { WebSocketServer } from 'ws'
import { fixtureCore } from './fixtures/headless-core.mjs'

const root = path.resolve(import.meta.dirname, '..')
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'aexus-m3-unit-'))
const require = createRequire(import.meta.url)

try {
  fs.symlinkSync(path.join(root, 'node_modules'), path.join(temp, 'node_modules'), 'dir')

  // Bundle pure module entrypoints for isolated deterministic testing.
  const proxyEntry = path.join(temp, 'proxy-fetch.cjs')
  const dotEntry = path.join(temp, 'dot-bundle.cjs')
  const grokConnectEntry = path.join(temp, 'grok-connect.cjs')
  const grokNativeEntry = path.join(temp, 'grok-native.cjs')
  const grokWatchEntry = path.join(temp, 'grok-watch.cjs')
  const execEnvEntry = path.join(temp, 'exec-env.cjs')
  const rolesDocsEntry = path.join(temp, 'roles-docs.cjs')

  await Promise.all([
    build({
      entryPoints: [path.join(root, 'src/main/bot-bridge/proxy-fetch.ts')],
      outfile: proxyEntry,
      bundle: true,
      platform: 'node',
      format: 'cjs',
      packages: 'external',
      logLevel: 'silent',
    }),
    build({
      stdin: {
        contents: `
          export * from './src/main/bot-bridge/dot-native.ts';
          export * from './src/main/bot-bridge/dot-native-codec.ts';
          export * from './src/main/bot-bridge/dot-native-watch.ts';
        `,
        resolveDir: root,
        loader: 'ts',
      },
      outfile: dotEntry,
      bundle: true,
      platform: 'node',
      format: 'cjs',
      packages: 'external',
      logLevel: 'silent',
    }),
    build({
      entryPoints: [path.join(root, 'src/main/bot-bridge/grok-bot-connect.ts')],
      outfile: grokConnectEntry,
      bundle: true,
      platform: 'node',
      format: 'cjs',
      packages: 'external',
      logLevel: 'silent',
    }),
    build({
      entryPoints: [path.join(root, 'src/main/bot-bridge/grok-bot-native.ts')],
      outfile: grokNativeEntry,
      bundle: true,
      platform: 'node',
      format: 'cjs',
      packages: 'external',
      logLevel: 'silent',
    }),
    build({
      entryPoints: [path.join(root, 'src/main/bot-bridge/grok-bot-watch.ts')],
      outfile: grokWatchEntry,
      bundle: true,
      platform: 'node',
      format: 'cjs',
      packages: 'external',
      logLevel: 'silent',
    }),
    build({
      stdin: {
        contents: `
          export { childEnv } from './src/main/exec.ts';
          export { nativeWorkerEnv } from './src/main/native-worker-env.ts';
        `,
        resolveDir: root,
        loader: 'ts',
      },
      outfile: execEnvEntry,
      bundle: true,
      platform: 'node',
      format: 'cjs',
      packages: 'external',
      logLevel: 'silent',
    }),
    build({
      stdin: {
        contents: `
          export { roleDescription, rolePolicy } from './src/shared/roles.ts';
          export { ROUTER_PROMPT } from './src/main/plugins/documents.ts';
        `,
        resolveDir: root,
        loader: 'ts',
      },
      outfile: rolesDocsEntry,
      bundle: true,
      platform: 'node',
      format: 'cjs',
      packages: 'external',
      logLevel: 'silent',
    }),
  ])

  const { proxyAwareFetch, createProxyWebSocketAgent, resolveProxyForUrlAsync, matchesNoProxy } = require(proxyEntry)
  const { DotNativeTransport, readPersistedDotSession, savePersistedDotSession, runDotNativeWatch } = require(dotEntry)
  const {
    refreshGrokBotSessionToken,
    readPersistedGrokBotSession,
    savePersistedGrokBotSession,
    clearPersistedGrokBotSession,
    startGrokBotPkceLogin,
  } = require(grokConnectEntry)
  const { runGrokBotWatch } = require(grokWatchEntry)
  const { GrokBotNativeTransport } = require(grokNativeEntry)
  const { childEnv, nativeWorkerEnv } = require(execEnvEntry)
  const { roleDescription, rolePolicy, ROUTER_PROMPT } = require(rolesDocsEntry)

  // -------------------------------------------------------------------------
  // 1. Work Secretary & Subprocess Isolation (AEXUS_ADE_* / ADE_* stripped)
  // -------------------------------------------------------------------------
  {
    const prev = {
      AEXUS_ADE_PORT: process.env.AEXUS_ADE_PORT,
      AEXUS_ADE_TOKEN: process.env.AEXUS_ADE_TOKEN,
      ADE_SECRET: process.env.ADE_SECRET,
      ADE_HOST: process.env.ADE_HOST,
      AGENTS_AUTH_TOKEN: process.env.AGENTS_AUTH_TOKEN,
      AEXUS_BOT_CONTROL_TOKEN: process.env.AEXUS_BOT_CONTROL_TOKEN,
    }
    try {
      process.env.AEXUS_ADE_PORT = '49999'
      process.env.AEXUS_ADE_TOKEN = 'ade-secret-token'
      process.env.ADE_SECRET = 'ade-secret'
      process.env.ADE_HOST = '127.0.0.1'
      process.env.AGENTS_AUTH_TOKEN = 'core-secret'
      process.env.AEXUS_BOT_CONTROL_TOKEN = 'bot-control-secret'

      const cEnv = childEnv()
      assert.equal(cEnv.AEXUS_ADE_PORT, undefined)
      assert.equal(cEnv.AEXUS_ADE_TOKEN, undefined)
      assert.equal(cEnv.ADE_SECRET, undefined)
      assert.equal(cEnv.ADE_HOST, undefined)

      const wEnv = nativeWorkerEnv({ ...process.env, SAFE_WORK_FLAG: 'yes' })
      assert.equal(wEnv.AEXUS_ADE_PORT, undefined)
      assert.equal(wEnv.AEXUS_ADE_TOKEN, undefined)
      assert.equal(wEnv.ADE_SECRET, undefined)
      assert.equal(wEnv.ADE_HOST, undefined)
      assert.equal(wEnv.AGENTS_AUTH_TOKEN, undefined)
      assert.equal(wEnv.AEXUS_BOT_CONTROL_TOKEN, undefined)
      assert.equal(wEnv.SAFE_WORK_FLAG, 'yes')

      const secDesc = roleDescription('secretary')
      assert.match(secDesc, /Work/)
      assert.match(secDesc, /Build|ade\.cjs|\.aexus-code/)
      assert.match(ROUTER_PROMPT, /Work/)
      assert.match(ROUTER_PROMPT, /ade\.cjs|\.aexus-code/)
      assert.equal(rolePolicy('secretary').scope, 'global')
      console.log('PASS M3-1: AEXUS_ADE_* / ADE_* stripped in childEnv/nativeWorkerEnv and Secretary confined to Work')
    } finally {
      for (const [k, v] of Object.entries(prev)) {
        if (v === undefined) delete process.env[k]
        else process.env[k] = v
      }
    }
  }

  // -------------------------------------------------------------------------
  // 2. Zero-Dependency Proxy Fetch & WebSocket Agent (HTTP CONNECT, SOCKS5, Web stream, gzip, redirect, abort)
  // -------------------------------------------------------------------------
  {
    let slowGzipSocketClosed = false
    const targetServer = http.createServer((req, res) => {
      if (req.url === '/redirect') {
        res.writeHead(302, { Location: '/gzip-stream' })
        res.end()
        return
      }
      if (req.url === '/gzip-stream') {
        const body = zlib.gzipSync(Buffer.from('hello-proxy-gzip'))
        res.writeHead(200, { 'content-type': 'text/plain', 'content-encoding': 'gzip' })
        res.end(body)
        return
      }
      if (req.url === '/gzip-mid-abort') {
        res.writeHead(200, { 'content-type': 'text/plain', 'content-encoding': 'gzip' })
        // Send valid partial gzip header, then abruptly reset socket before trailer.
        const gz = zlib.gzipSync(Buffer.from('partial-gzip-payload'))
        res.write(gz.subarray(0, 12))
        setTimeout(() => res.socket?.destroy(), 20)
        return
      }
      if (req.url === '/gzip-slow') {
        res.writeHead(200, { 'content-type': 'text/plain', 'content-encoding': 'gzip' })
        const gz = zlib.createGzip()
        gz.pipe(res)
        gz.write('chunk-one')
        gz.flush()
        res.on('close', () => {
          slowGzipSocketClosed = true
        })
        return
      }
      if (req.url === '/chunked') {
        res.writeHead(200, { 'content-type': 'text/plain' })
        res.write('part1-')
        setTimeout(() => res.end('part2'), 25)
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, path: req.url }))
    })
    await new Promise((resolve) => targetServer.listen(0, '127.0.0.1', resolve))
    const targetPort = targetServer.address().port

    const wss = new WebSocketServer({ server: targetServer, path: '/ws-echo' })
    wss.on('connection', (ws) => {
      ws.on('message', (data) => ws.send(`echo:${data.toString()}`))
    })

    // Mock HTTP proxy supporting both forward-GET (plain HTTP) and CONNECT tunneling (WS / TLS)
    const forwardRequests = []
    const connectRequests = []
    const httpProxy = http.createServer((req, res) => {
      forwardRequests.push(req.url)
      const parsed = new URL(req.url)
      const upstreamReq = http.request(
        {
          hostname: '127.0.0.1',
          port: targetPort,
          path: parsed.pathname + parsed.search,
          method: req.method,
          headers: req.headers,
        },
        (upstreamRes) => {
          res.writeHead(upstreamRes.statusCode || 502, upstreamRes.headers)
          upstreamRes.pipe(res)
          upstreamRes.on('error', () => res.destroy())
          upstreamRes.on('aborted', () => res.destroy())
          res.on('close', () => upstreamRes.destroy())
        },
      )
      res.on('close', () => upstreamReq.destroy())
      upstreamReq.on('error', (err) => {
        res.writeHead(502)
        res.end(err.message)
      })
      req.pipe(upstreamReq)
    })
    httpProxy.on('connect', (req, clientSocket, head) => {
      connectRequests.push(req.url)
      const upstream = net.connect(targetPort, '127.0.0.1', () => {
        clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
        if (head.length > 0) upstream.write(head)
        upstream.pipe(clientSocket)
        clientSocket.pipe(upstream)
      })
      upstream.on('error', () => clientSocket.destroy())
      clientSocket.on('error', () => upstream.destroy())
    })
    await new Promise((resolve) => httpProxy.listen(0, '127.0.0.1', resolve))
    const httpProxyUrl = `http://127.0.0.1:${httpProxy.address().port}`

    // Mock RFC 1928 SOCKS5 proxy (handles domain atyp 0x03 and forwards to local targetPort)
    const socksDomains = []
    const socksSockets = new Set()
    const socksProxy = net.createServer((client) => {
      socksSockets.add(client)
      client.once('close', () => socksSockets.delete(client))
      let stage = 'greeting'
      let buf = Buffer.alloc(0)
      client.on('data', (chunk) => {
        if (stage === 'piped') return
        buf = Buffer.concat([buf, chunk])
        if (stage === 'greeting') {
          if (buf.length < 2) return
          const nMethods = buf[1]
          if (buf.length < 2 + nMethods) return
          buf = buf.subarray(2 + nMethods)
          client.write(Buffer.from([0x05, 0x00]))
          stage = 'connect'
        }
        if (stage === 'connect') {
          if (buf.length < 5) return
          const atyp = buf[3]
          assert.equal(atyp, 0x03)
          const len = buf[4]
          if (buf.length < 5 + len + 2) return
          const domain = buf.subarray(5, 5 + len).toString('utf8')
          const remainder = buf.subarray(5 + len + 2)
          socksDomains.push(domain)
          stage = 'piped'
          const upstream = net.connect(targetPort, '127.0.0.1', () => {
            client.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]))
            if (remainder.length > 0) upstream.write(remainder)
            upstream.pipe(client)
            client.pipe(upstream)
          })
          upstream.on('error', () => client.destroy())
        }
      })
    })
    await new Promise((resolve) => socksProxy.listen(0, '127.0.0.1', resolve))
    const socksProxyUrl = `socks5://127.0.0.1:${socksProxy.address().port}`

    const prevProxyEnv = {
      HTTPS_PROXY: process.env.HTTPS_PROXY,
      HTTP_PROXY: process.env.HTTP_PROXY,
      ALL_PROXY: process.env.ALL_PROXY,
      NO_PROXY: process.env.NO_PROXY,
    }
    try {
      process.env.HTTP_PROXY = httpProxyUrl
      process.env.HTTPS_PROXY = httpProxyUrl
      process.env.ALL_PROXY = ''
      process.env.NO_PROXY = 'bypass.example.test'

      // Loopback bypass
      assert.equal(await resolveProxyForUrlAsync(`http://127.0.0.1:${targetPort}/ok`), null)
      assert.equal(await resolveProxyForUrlAsync(`http://localhost:${targetPort}/ok`), null)
      assert.equal(await resolveProxyForUrlAsync('http://[::1]:8080/ok'), null)
      // NO_PROXY bypass including host:port matching (Fix 2)
      assert.equal(matchesNoProxy(new URL('https://example.com:8443/test'), 'example.com:8443'), true)
      assert.equal(matchesNoProxy(new URL('https://example.com:8443/test'), 'example.com:9443'), false)
      assert.equal(await resolveProxyForUrlAsync('https://sub.bypass.example.test/api'), null)
      process.env.NO_PROXY = 'bypass.example.test,portcheck.example.test:8443'
      assert.equal(await resolveProxyForUrlAsync('https://portcheck.example.test:8443/api'), null)
      assert.equal(await resolveProxyForUrlAsync('https://portcheck.example.test:9443/api'), httpProxyUrl)
      // Non-loopback selects HTTP_PROXY
      assert.equal(await resolveProxyForUrlAsync('http://proxied.example.test/redirect'), httpProxyUrl)

      // HTTP forward-proxy + redirect + gzip decompression
      const resRedirect = await proxyAwareFetch('http://proxied.example.test/redirect')
      assert.equal(resRedirect.status, 200)
      assert.equal(await resRedirect.text(), 'hello-proxy-gzip')
      assert.ok(forwardRequests.some((u) => u.includes('http://proxied.example.test/redirect')))

      // Compressed stream mid-stream truncation & body.cancel() socket cleanup (Fix 1)
      const resBadGzip = await proxyAwareFetch('http://proxied.example.test/gzip-mid-abort')
      await assert.rejects(() => resBadGzip.text())
      slowGzipSocketClosed = false
      const resSlowGzip = await proxyAwareFetch('http://proxied.example.test/gzip-slow')
      const slowReader = resSlowGzip.body.getReader()
      await slowReader.read()
      await slowReader.cancel()
      const closeDeadline = Date.now() + 1500
      while (!slowGzipSocketClosed && Date.now() < closeDeadline) await new Promise((r) => setTimeout(r, 15))
      assert.equal(slowGzipSocketClosed, true, 'Cancelling gzip response body must close upstream socket')

      // Incremental ReadableStream chunks over HTTP CONNECT
      const resStream = await proxyAwareFetch('http://proxied.example.test/chunked')
      const reader = resStream.body.getReader()
      const chunks = []
      while (true) {
        const { value, done } = await reader.read()
        if (done) break
        chunks.push(Buffer.from(value).toString('utf8'))
      }
      assert.equal(chunks.join(''), 'part1-part2')

      // AbortSignal cancellation
      const ac = new AbortController()
      ac.abort(new Error('cancelled-by-test'))
      await assert.rejects(() => proxyAwareFetch('http://proxied.example.test/chunked', { signal: ac.signal }))

      // WebSocket over HTTP CONNECT proxy
      const agent = await createProxyWebSocketAgent('ws://ws-proxied.example.test/ws-echo')
      assert.ok(agent, 'Expected CONNECT proxy agent for WebSocket')
      const wsReply = await new Promise((resolve, reject) => {
        const ws = new WebSocket('ws://ws-proxied.example.test/ws-echo', { agent })
        ws.on('open', () => ws.send('ping'))
        ws.on('message', (data) => {
          ws.close()
          resolve(data.toString())
        })
        ws.on('error', reject)
      })
      assert.equal(wsReply, 'echo:ping')
      assert.ok(connectRequests.some((u) => u.startsWith('ws-proxied.example.test:')))

      // SOCKS5 tunnel
      process.env.HTTP_PROXY = socksProxyUrl
      process.env.HTTPS_PROXY = socksProxyUrl
      const resSocks = await proxyAwareFetch('http://socks.example.test/hello')
      assert.equal(resSocks.status, 200)
      assert.deepEqual(await resSocks.json(), { ok: true, path: '/hello' })
      assert.deepEqual(socksDomains, ['socks.example.test'])
      console.log('PASS M3-2: proxy-fetch (HTTP CONNECT, SOCKS5, WS agent, loopback/NO_PROXY bypass, redirect, gzip, ReadableStream, abort)')
    } finally {
      for (const [k, v] of Object.entries(prevProxyEnv)) {
        if (v === undefined) delete process.env[k]
        else process.env[k] = v
      }
      wss.close()
      httpProxy.closeAllConnections()
      await new Promise((resolve) => httpProxy.close(resolve))
      for (const s of socksSockets) s.destroy()
      await new Promise((resolve) => socksProxy.close(resolve))
      targetServer.closeAllConnections()
      await new Promise((resolve) => targetServer.close(resolve))
    }
  }

  // -------------------------------------------------------------------------
  // 3. Dot Native: dots-session.json persistence + BOT_AUTH_REQUIRED + incremental deltas
  // -------------------------------------------------------------------------
  {
    const dotHome = path.join(temp, 'dot-home')
    fs.mkdirSync(dotHome, { recursive: true })
    const prevHome = process.env.AEXUS_BOT_HOME
    process.env.AEXUS_BOT_HOME = dotHome
    try {
      // Headless without token throws structured BOT_AUTH_REQUIRED
      const unauthTransport = new DotNativeTransport({
        origin: 'https://chatgpt.com',
        forceDirectNode: true,
        fetchImpl: async () => new Response('{}', { status: 401 }),
      })
      await assert.rejects(
        () => unauthTransport.directory('dots'),
        (err) => err?.code === 'BOT_AUTH_REQUIRED',
      )

      // Persist session fallback to ~/.aexus-bot/dots-session.json
      const futureIso = new Date(Date.now() + 3600_000).toISOString()
      savePersistedDotSession({ accessToken: 'dot-persisted-tok', expires: futureIso, userId: 'u-dot' })
      assert.equal(readPersistedDotSession()?.accessToken, 'dot-persisted-tok')
      assert.equal(fs.existsSync(path.join(dotHome, 'dots-session.json')), true)

      // Incremental Dot WS delta + generating -> done
      const wsPort = await new Promise((resolve) => {
        const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' }, () => resolve({ wss, port: wss.address().port }))
      })
      let serverWs
      wsPort.wss.on('connection', (ws) => {
        serverWs = ws
      })
      const streamEvents = []
      const delivered = []
      const stopWatch = await runDotNativeWatch(
        {
          getOrigin: () => 'http://127.0.0.1',
          useNativeHost: () => false,
          resolveRoomId: async () => 'dot-room-1',
          fetchWsEndpoint: async () => ({
            wsUrl: `ws://127.0.0.1:${wsPort.port}/ws`,
            session: { accessToken: 'dot-persisted-tok', userId: 'u-dot' },
          }),
          history: async () => [],
        },
        { provider: 'dots', remoteId: 'dot-room-1', nativeId: 'dot-room-1', kind: 'private', role: 'worker' },
        {
          onMessages: (msgs) => delivered.push(...msgs),
          onStream: (ev) => streamEvents.push(ev),
        },
      )

      const deadline = Date.now() + 3000
      while (!serverWs && Date.now() < deadline) await new Promise((r) => setTimeout(r, 15))
      assert.ok(serverWs, 'Expected Dot watch to connect to mock WS')

      // Partial chunk 1
      serverWs.send(
        JSON.stringify({
          type: 'message',
          payload: {
            type: 'calpico-message-update',
            payload: {
              room_id: 'dot-room-1',
              is_partial: true,
              message: {
                id: 'dot-msg-1',
                room_id: 'dot-room-1',
                account_user_id: 'calpico-member-dot',
                status: 'in_progress',
                content: { parts: ['Hello'] },
              },
            },
          },
        }),
      )
      // Partial chunk 2
      serverWs.send(
        JSON.stringify({
          type: 'message',
          payload: {
            type: 'calpico-message-delta',
            payload: {
              room_id: 'dot-room-1',
              is_partial: true,
              message: {
                id: 'dot-msg-1',
                room_id: 'dot-room-1',
                account_user_id: 'calpico-member-dot',
                status: 'in_progress',
                content: { parts: ['Hello world'] },
              },
            },
          },
        }),
      )
      // Final completion frame
      serverWs.send(
        JSON.stringify({
          type: 'message',
          payload: {
            type: 'calpico-message-add',
            payload: {
              room_id: 'dot-room-1',
              is_partial: false,
              message: {
                id: 'dot-msg-1',
                room_id: 'dot-room-1',
                account_user_id: 'calpico-member-dot',
                status: 'finished_successfully',
                content: { parts: ['Hello world!'] },
              },
            },
          },
        }),
      )

      await new Promise((r) => setTimeout(r, 120))
      stopWatch()
      wsPort.wss.close()

      const deltas = streamEvents.filter((e) => e.kind === 'delta').map((e) => e.text)
      assert.deepEqual(deltas, ['Hello', ' world', '!'])
      assert.ok(streamEvents.some((e) => e.kind === 'done' && e.messageId === 'dot-msg-1'))
      assert.equal(delivered.some((m) => m.generating === true), true)
      assert.equal(delivered.at(-1)?.generating, false)
      assert.equal(delivered.at(-1)?.text, 'Hello world!')

      // Dot multipart room file upload + attachments: [{ type: 'file', file_id }] send payload
      let uploadReq = null
      let sentMsgBody = null
      const dotUploadTransport = new DotNativeTransport({
        origin: 'https://chatgpt.com',
        accessToken: 'dot-upload-tok',
        forceDirectNode: true,
        fetchImpl: async (url, init) => {
          const u = String(url)
          if (u.endsWith('/messaging/rooms/dot-room-9/files')) {
            const headers = new Headers(init?.headers)
            uploadReq = {
              method: init?.method,
              contentType: headers.get('content-type'),
              body: Buffer.from(init?.body),
            }
            return new Response(
              JSON.stringify({ id: 'CalpicoFile_abc123', file_id: 'CalpicoFile_abc123', status: 'UPLOADED' }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            )
          }
          if (u.endsWith('/messaging/rooms/dot-room-9/messages')) {
            sentMsgBody = JSON.parse(String(init?.body || '{}'))
            return new Response(JSON.stringify({ id: 'dot-sent-att-1' }), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            })
          }
          return new Response('{}', { status: 404 })
        },
      })
      const dotRoom9 = { provider: 'dots', remoteId: 'dot-room-9', nativeId: 'dot-room-9', kind: 'private', role: 'worker' }
      const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
      const dotFileRef = await dotUploadTransport.upload(dotRoom9, {
        name: 'chart.png',
        mimeType: 'image/png',
        bytes: pngBytes.length,
        read: async (offset, length) => pngBytes.subarray(offset, offset + length),
      })
      assert.equal(uploadReq?.method, 'POST')
      assert.match(uploadReq?.contentType || '', /^multipart\/form-data; boundary=/)
      assert.ok(uploadReq?.body.includes(Buffer.from('Content-Disposition: form-data; name="file"; filename="chart.png"')))
      assert.ok(uploadReq?.body.includes(Buffer.from('Content-Type: image/png')))
      assert.ok(uploadReq?.body.includes(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])))
      await dotUploadTransport.send(dotRoom9, 'Check PNG', 'req-dot-png-1', [{ path: dotFileRef, name: 'chart.png' }])
      assert.deepEqual(sentMsgBody?.content?.attachments, [{ type: 'file', file_id: 'CalpicoFile_abc123' }])

      console.log('PASS M3-3: Dot dots-session.json persistence, headless BOT_AUTH_REQUIRED, incremental delta/done streaming, and multipart room file upload')
    } finally {
      if (prevHome === undefined) delete process.env.AEXUS_BOT_HOME
      else process.env.AEXUS_BOT_HOME = prevHome
    }
  }

  // -------------------------------------------------------------------------
  // 4. Grok Bot: single-flight refresh, rotation, cold-restart primeCursor, backward pagination, PKCE auth-open
  // -------------------------------------------------------------------------
  {
    const grokHome = path.join(temp, 'grok-home')
    fs.mkdirSync(grokHome, { recursive: true })
    const prevHome = process.env.AEXUS_BOT_HOME
    process.env.AEXUS_BOT_HOME = grokHome
    try {
      clearPersistedGrokBotSession()
      savePersistedGrokBotSession({ accessToken: 'old-access', refreshToken: 'refresh-token-1' })

      // Single-flight refresh + preserving refresh token if omitted by server
      let refreshCalls = 0
      const mockFetch = async () => {
        refreshCalls++
        await new Promise((r) => setTimeout(r, 35))
        return new Response(JSON.stringify({ access_token: 'new-access-jwt' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      const [s1, s2] = await Promise.all([
        refreshGrokBotSessionToken({ fetchImpl: mockFetch, apiOrigin: 'https://mock.cursor.sh' }),
        refreshGrokBotSessionToken({ fetchImpl: mockFetch, apiOrigin: 'https://mock.cursor.sh' }),
      ])
      assert.equal(refreshCalls, 1)
      assert.equal(s1?.accessToken, 'new-access-jwt')
      assert.equal(s2?.accessToken, 'new-access-jwt')
      assert.equal(readPersistedGrokBotSession()?.refreshToken, 'refresh-token-1')

      // Sequential calls MUST clear refreshSessionFlight and issue new HTTP requests (Fix 4),
      // and `shouldLogout: true` on HTTP 200 MUST clear persisted grokbot-session.json (Fix 5).
      let mode = 'success-2'
      const seqFetch = async () => {
        refreshCalls++
        if (mode === 'transient-fail') {
          return new Response('upstream error', { status: 503 })
        }
        if (mode === 'should-logout') {
          return new Response(JSON.stringify({ access_token: '', id_token: '', shouldLogout: true }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        }
        return new Response(JSON.stringify({ access_token: 'seq-access-jwt-2' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      const s3 = await refreshGrokBotSessionToken({ fetchImpl: seqFetch, apiOrigin: 'https://mock.cursor.sh' })
      assert.equal(refreshCalls, 2)
      assert.equal(s3?.accessToken, 'seq-access-jwt-2')
      mode = 'transient-fail'
      await assert.rejects(() => refreshGrokBotSessionToken({ fetchImpl: seqFetch, apiOrigin: 'https://mock.cursor.sh' }))
      assert.equal(refreshCalls, 3)
      assert.ok(readPersistedGrokBotSession(), 'Transient 503 must preserve persisted refreshToken')
      mode = 'should-logout'
      await assert.rejects(
        () => refreshGrokBotSessionToken({ fetchImpl: seqFetch, apiOrigin: 'https://mock.cursor.sh' }),
        (err) => err?.code === 'BOT_AUTH_REQUIRED',
      )
      assert.equal(refreshCalls, 4)
      assert.equal(readPersistedGrokBotSession(), null, 'HTTP 200 shouldLogout must clear persisted session')

      // Oversized Connect frame decodeError breaks stream reader immediately without hanging (Fix 3)
      const watchErrors = []
      let streamReaderCancelled = false
      const stopDecodeErrWatch = await runGrokBotWatch(
        {
          getRpcBase: () => 'https://mock.cursor.sh/aiserver.v1.GrokBotService',
          getExplicitToken: () => 'tok',
          useNativeHost: () => false,
          getFetchImpl: async () => undefined,
          resolveToken: async () => 'tok',
          invalidateCachedToken: () => {},
          resolveAgentId: async () => 'grok-agent-decode',
          listEntries: async () => [],
          streamHeaders: () => ({}),
          getSentOwner: () => undefined,
        },
        { provider: 'grok', remoteId: 'grok-agent-decode', nativeId: 'grok-agent-decode', kind: 'private', role: 'worker' },
        {
          onError: (err) => watchErrors.push(err),
        },
      )
      // Wait — test real decodeError path using custom getFetchImpl returning a hanging ReadableStream after oversized frame
      stopDecodeErrWatch()
      const badFrame = Buffer.alloc(5)
      badFrame[0] = 0x00
      badFrame.writeUInt32BE(40 * 1024 * 1024, 1)
      const watchDecodeErrors = []
      const stopDecodeWatch2 = await runGrokBotWatch(
        {
          getRpcBase: () => 'https://mock.cursor.sh/aiserver.v1.GrokBotService',
          getExplicitToken: () => 'tok',
          useNativeHost: () => false,
          getFetchImpl: () => async () =>
            new Response(
              new ReadableStream({
                start(controller) {
                  controller.enqueue(badFrame)
                  // Deliberately keep stream open; reader.cancel() must break immediately on decodeError.
                },
                cancel() {
                  streamReaderCancelled = true
                },
              }),
              { status: 200, headers: { 'content-type': 'application/connect+json' } },
            ),
          resolveToken: async () => 'tok',
          invalidateCachedToken: () => {},
          resolveAgentId: async () => 'grok-agent-decode',
          listEntries: async () => [],
          streamHeaders: () => ({}),
          getSentOwner: () => undefined,
        },
        { provider: 'grok', remoteId: 'grok-agent-decode', nativeId: 'grok-agent-decode', kind: 'private', role: 'worker' },
        {
          onError: (err) => watchDecodeErrors.push(err),
        },
      )
      const decodeDeadline = Date.now() + 1500
      while ((!streamReaderCancelled || watchDecodeErrors.length === 0) && Date.now() < decodeDeadline) {
        await new Promise((r) => setTimeout(r, 15))
      }
      stopDecodeWatch2()
      assert.equal(streamReaderCancelled, true, 'Oversized frame decodeError must cancel open stream reader')
      assert.ok(watchDecodeErrors.some((e) => /exceeds max size/i.test(e.message)))

      // Cold-restart primeCursor reconciliation:
      // message id already in knownIds, NOT in seenKeyById, text updated remotely -> reconciles without delta events
      const reconciled = []
      const watchStreamEvents = []
      let entryRows = [
        {
          entryId: 'entry-cold-1',
          entryKind: 'send-message',
          seq: 1,
          body: Buffer.from(
            JSON.stringify({ message: { type: 'text', content: 'Updated answer after restart' } }),
            'utf8',
          ).toString('base64'),
          decoded: { message: { type: 'text', content: 'Updated answer after restart' } },
        },
      ]
      const stopGrokWatch = await runGrokBotWatch(
        {
          getRpcBase: () => 'http://127.0.0.1:1',
          getExplicitToken: () => 'tok',
          useNativeHost: () => false,
          getFetchImpl: () => async () => {
            throw new Error('offline stream in unit probe')
          },
          resolveToken: async () => 'tok',
          invalidateCachedToken: () => {},
          resolveAgentId: async () => 'grok-agent-1',
          listEntries: async () => entryRows,
          streamHeaders: () => ({}),
          getSentOwner: () => undefined,
        },
        { provider: 'grok', remoteId: 'grok-agent-1', nativeId: 'grok-agent-1', kind: 'private', role: 'worker' },
        {
          knownIds: ['entry-cold-1'],
          onMessages: (msgs) => reconciled.push(...msgs),
          onStream: (ev) => watchStreamEvents.push(ev),
        },
      )
      await new Promise((r) => setTimeout(r, 80))
      stopGrokWatch()
      assert.equal(reconciled.length, 1)
      assert.equal(reconciled[0].id, 'entry-cold-1')
      assert.equal(reconciled[0].text, 'Updated answer after restart')
      assert.equal(watchStreamEvents.some((e) => e.kind === 'delta'), false)

      // Headless PKCE polling with mock server
      let pollCount = 0
      const pkceHandle = startGrokBotPkceLogin({
        pollIntervalMs: 15,
        timeoutMs: 2_000,
        loginOrigin: 'https://www.cursor.com',
        apiOrigin: 'https://api2.cursor.sh',
        fetchImpl: async (url) => {
          pollCount++
          assert.match(String(url), /\/auth\/poll\?uuid=/)
          if (pollCount < 2) return new Response('pending', { status: 404 })
          return new Response(
            JSON.stringify({ accessToken: 'pkce-access-token', refreshToken: 'pkce-refresh-token' }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )
        },
      })
      assert.match(pkceHandle.loginUrl, /loginDeepControl/)
      const pkceDone = await pkceHandle.waitForToken()
      assert.equal(pkceDone.authenticated, true)
      assert.equal(readPersistedGrokBotSession()?.accessToken, 'pkce-access-token')
      assert.equal(readPersistedGrokBotSession()?.refreshToken, 'pkce-refresh-token')

      // Backward beforeSeq pagination across multiple pages (50 + 20 = 70 entries)
      const listCalls = []
      const grokPaged = new GrokBotNativeTransport({
        rpcBase: 'https://mock.cursor.sh/aiserver.v1.GrokBotService',
        accessToken: 'tok-paged',
        forceDirectNode: true,
        fetchImpl: async (url, init) => {
          const method = String(url).split('/').pop()
          const body = JSON.parse(String(init?.body || '{}'))
          if (method !== 'ListGrokBotTranscriptEntries') return new Response('{}', { status: 200 })
          listCalls.push(body.beforeSeq ?? null)
          const mk = (seq) => ({
            entryId: `entry-${seq}`,
            entryKind: seq % 2 === 0 ? 'send-message' : 'message',
            seq,
            updatedSeq: seq,
            body: Buffer.from(
              seq % 2 === 0
                ? JSON.stringify({ message: { type: 'text', content: `msg-${seq}` }, timestampMs: 1700000000000 + seq })
                : JSON.stringify({ role: 'user', content: `msg-${seq}`, timestampMs: 1700000000000 + seq }),
              'utf8',
            ).toString('base64'),
          })
          const rows =
            !body.beforeSeq
              ? Array.from({ length: 50 }, (_, i) => mk(100 - i))
              : body.beforeSeq === '51'
                ? Array.from({ length: 20 }, (_, i) => mk(50 - i))
                : []
          return new Response(JSON.stringify({ entries: rows }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        },
      })
      const fullHistory = await grokPaged.history({
        provider: 'grok',
        remoteId: 'grok-paged',
        nativeId: 'grok-paged',
        kind: 'private',
        role: 'worker',
      })
      assert.deepEqual(listCalls, [null, '51'])
      assert.equal(fullHistory.length, 70)
      assert.equal(fullHistory[0].id, 'entry-31')
      assert.equal(fullHistory.at(-1)?.id, 'entry-100')
      console.log('PASS M3-4: Grok single-flight refresh, cold-restart primeCursor reconciliation, PKCE login, and backward beforeSeq pagination')
    } finally {
      if (prevHome === undefined) delete process.env.AEXUS_BOT_HOME
      else process.env.AEXUS_BOT_HOME = prevHome
    }
  }

  // -------------------------------------------------------------------------
  // 5. End-to-end Core CLI: bot.auth-status + bot.auth-open double-trigger race & headless PKCE (Fix 6)
  // -------------------------------------------------------------------------
  {
    let approveUuid = ''
    const oauthAndRpcServer = http.createServer(async (req, res) => {
      if (req.url?.startsWith('/auth/poll')) {
        const parsed = new URL(req.url, 'http://127.0.0.1')
        const uuid = parsed.searchParams.get('uuid') || ''
        if (!approveUuid || uuid !== approveUuid) {
          res.writeHead(404)
          res.end('pending')
          return
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ accessToken: 'pkce-core-jwt', refreshToken: 'pkce-core-refresh' }))
        return
      }
      if (req.url === '/oauth/token') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ access_token: 'refreshed-jwt', refresh_token: 'refreshed-rt' }))
        return
      }
      res.writeHead(404)
      res.end()
    })
    await new Promise((resolve) => oauthAndRpcServer.listen(0, '127.0.0.1', resolve))
    const oauthOrigin = `http://127.0.0.1:${oauthAndRpcServer.address().port}`

    let f
    let eventWs
    try {
      const listener = net.createServer()
      await new Promise((r) => listener.listen(0, '127.0.0.1', r))
      const webPort = listener.address().port
      await new Promise((r) => listener.close(r))
      const webUrl = `http://127.0.0.1:${webPort}`

      f = await fixtureCore({
        AEXUS_BOT_GROKBOT_API_ORIGIN: oauthOrigin,
        AEXUS_BOT_DISABLE_LOCAL_APP_CREDS: '1',
        AEXUS_BOT_WEB: '1',
        AEXUS_BOT_WEB_HOST: '127.0.0.1',
        AEXUS_BOT_WEB_PORT: String(webPort),
      })
      await f.until(async () => fetch(`${webUrl}/api/health`).then((r) => r.ok).catch(() => false), 'web health')

      const unauthStatus = await f.cli('bot', 'auth-status', '--provider-id', 'grok')
      const grokAuth = unauthStatus.providers?.grokbot
      assert.equal(grokAuth?.providerId, 'grokbot')
      assert.equal(grokAuth?.state, 'login_required')
      assert.equal(grokAuth?.supportsExternalPkce, true)

      const token = fs.readFileSync(path.join(f.env.AEXUS_BOT_HOME, 'control.token'), 'utf8').trim()
      const loginRes = await fetch(`${webUrl}/api/login`, {
        method: 'POST',
        headers: { Origin: webUrl, 'content-type': 'application/json' },
        body: JSON.stringify({ token }),
      })
      assert.equal(loginRes.status, 200)
      const cookie = loginRes.headers.get('set-cookie').split(';')[0]

      const botChangedEvents = []
      eventWs = new WebSocket(`${webUrl.replace('http', 'ws')}/api/events?client=m3-qa-client`, {
        headers: { Origin: webUrl, Cookie: cookie },
      })
      eventWs.on('message', (data) => {
        try {
          const ev = JSON.parse(data.toString())
          if (ev.channel === 'bot:changed') botChangedEvents.push(ev.payload)
        } catch {}
      })
      await new Promise((resolve, reject) => {
        eventWs.once('open', resolve)
        eventWs.once('error', reject)
      })

      // Double-trigger bot.auth-open: first handle cancelled by second handle!
      const firstOpen = await f.cli('bot', 'auth-open', '--provider-id', 'grok')
      const secondOpen = await f.cli('bot', 'auth-open', '--provider-id', 'grok')
      assert.equal(firstOpen.opened, true)
      assert.equal(secondOpen.opened, true)
      assert.notEqual(firstOpen.uuid, secondOpen.uuid)
      assert.equal(secondOpen.mode, 'external_pkce')
      assert.match(secondOpen.url, /cursor\.com/)

      // Allow cancelled first handle microtasks to settle, then approve only the second uuid.
      await new Promise((r) => setTimeout(r, 100))
      assert.equal(
        botChangedEvents.some((e) => e?.kind === 'auth' && e?.state === 'error'),
        false,
        'Superseded/cancelled first PKCE attempt must never emit auth error over active attempt',
      )

      approveUuid = secondOpen.uuid
      await f.until(async () => {
        const s = await f.cli('bot', 'auth-status', '--provider-id', 'grok')
        return s.providers?.grokbot?.state === 'ready'
      }, 'Grok PKCE background completion sets auth-status ready')
      await f.until(
        async () => botChangedEvents.some((e) => e?.kind === 'auth' && e?.state === 'ready' && e?.uuid === secondOpen.uuid),
        'Active PKCE handle emitted ready with matching uuid',
      )
      assert.equal(
        botChangedEvents.some((e) => e?.kind === 'auth' && e?.state === 'error'),
        false,
      )

      console.log('PASS M3-5: Headless Core bot.auth-status & double-trigger bot.auth-open external_pkce race safety')
    } finally {
      eventWs?.terminate()
      await f?.close()
      oauthAndRpcServer.closeAllConnections()
      await new Promise((resolve) => oauthAndRpcServer.close(resolve))
    }
  }

  // -------------------------------------------------------------------------
  // 6. Embedded daemon IPC `aexus-bot:theme` emission from `settings.set`
  // -------------------------------------------------------------------------
  {
    const viewsUiEntry = path.join(temp, 'views-ui.cjs')
    const ipcChildScript = path.join(temp, 'ipc-theme-probe.cjs')
    const ipcHome = path.join(temp, 'ipc-theme-home')
    fs.mkdirSync(ipcHome, { recursive: true })
    await build({
      entryPoints: [path.join(root, 'src/main/domains/views-ui.ts')],
      outfile: viewsUiEntry,
      bundle: true,
      platform: 'node',
      format: 'cjs',
      packages: 'external',
      define: { __AGENTS_PROJECT_ROOT__: JSON.stringify(root) },
      logLevel: 'silent',
    })
    fs.writeFileSync(
      ipcChildScript,
      `
      process.env.AEXUS_BOT_HOME = ${JSON.stringify(ipcHome)};
      const { viewsUiDomain } = require(${JSON.stringify(viewsUiEntry)});
      const handlers = viewsUiDomain.handlers;
      Promise.resolve()
        .then(() => handlers['settings.set']({ cmd: 'settings.set', args: { shellTheme: 'dark', theme: 'black' }, beforeViewChange: async () => {}, openPluginView: async () => {} }))
        .then(() => handlers['settings.set']({ cmd: 'settings.set', args: { shellTheme: 'light', theme: 'white' }, beforeViewChange: async () => {}, openPluginView: async () => {} }))
        .then(() => handlers['settings.set']({ cmd: 'settings.set', args: { shellTheme: 'system', theme: 'black' }, beforeViewChange: async () => {}, openPluginView: async () => {} }))
        .then(() => process.exit(0));
      `,
    )
    const { fork } = await import('node:child_process')
    const ipcMessages = []
    let ipcErr = ''
    await new Promise((resolve, reject) => {
      const child = fork(ipcChildScript, [], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'] })
      child.stderr.on('data', (d) => { ipcErr += d })
      child.on('message', (msg) => ipcMessages.push(msg))
      child.on('error', reject)
      child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error('IPC probe exited ' + code + ': ' + ipcErr))))
    })
    assert.deepEqual(ipcMessages, [
      { type: 'aexus-bot:theme', theme: 'dark' },
      { type: 'aexus-bot:theme', theme: 'light' },
      { type: 'aexus-bot:theme', theme: 'dark' },
    ])
    console.log('PASS M3-6: Embedded settings.set emits aexus-bot:theme IPC notifications for host sync')
  }
} finally {
  fs.rmSync(temp, { recursive: true, force: true })
}
