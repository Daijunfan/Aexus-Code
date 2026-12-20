// Seat 16 regression suite: Channels, Channel Store/Storage, Ingress & Notion Connector
// Uses strictly isolated temporary AEXUS_BOT_HOME, temporary workspaces, and real local HTTP/SQLite fixtures.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import { createRequire } from 'node:module'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { build } from 'esbuild'

const root = path.resolve(import.meta.dirname, '..')
const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ac-seat-16-')))
const home = path.join(temp, 'home')
const workspacesRoot = path.join(temp, 'workspaces')
const remoteHostDir = path.join(temp, 'remote-host-a')
const binDir = path.join(temp, 'bin')
const bundleOut = path.join(temp, 'seat16-bundle.cjs')

const prevHome = process.env.AEXUS_BOT_HOME
const prevWorkspaces = process.env.AEXUS_BOT_EMPLOYEE_WORKSPACES
const prevTunnelDir = process.env.AEXUS_BOT_TUNNEL_DIR
const prevPath = process.env.PATH

for (const dir of [home, workspacesRoot, remoteHostDir, binDir]) {
  fs.mkdirSync(dir, { recursive: true })
}
fs.symlinkSync(path.join(root, 'node_modules'), path.join(temp, 'node_modules'), 'dir')

// Deterministic isolated SSH shim executing real Modules/Tunnel python server locally inside temp
fs.writeFileSync(
  path.join(binDir, 'ssh'),
  `#!/usr/bin/env python3
import os, sys
args = sys.argv[1:]
if '-G' in args:
    print('hostname ' + args[-1])
    print('port 22')
    sys.exit(0)
os.execv('/bin/sh', ['sh', '-c', args[-1]])
`,
  { mode: 0o755 },
)

process.env.AEXUS_BOT_HOME = home
process.env.AEXUS_BOT_EMPLOYEE_WORKSPACES = workspacesRoot
process.env.AEXUS_BOT_TUNNEL_DIR = path.join(root, 'Modules', 'Tunnel')
process.env.PATH = `${binDir}:${process.env.PATH}`

const requireCjs = createRequire(import.meta.url)

let passed = 0
function ok(condition, label) {
  assert.ok(condition, label)
  passed++
  console.log(`PASS [${passed}] ${label}`)
}

async function getFreePort() {
  const srv = net.createServer()
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve))
  const port = srv.address().port
  await new Promise((resolve) => srv.close(resolve))
  return port
}

function rawHttpRequest({ port, method = 'POST', urlPath = '/api/channels/collector', headers = {}, body = '' }) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method,
        path: urlPath,
        headers: {
          ...(body ? { 'content-length': Buffer.byteLength(body) } : {}),
          ...headers,
        },
        agent: false,
      },
      (res) => {
        const chunks = []
        res.on('data', (c) => chunks.push(c))
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8')
          let json
          try {
            json = JSON.parse(raw)
          } catch {
            json = null
          }
          resolve({ status: res.statusCode, headers: res.headers, raw, json })
        })
      },
    )
    req.on('error', reject)
    if (body) req.write(body)
    req.end()
  })
}

let mod
const openServers = []

try {
  const entryTs = path.join(temp, 'entry.ts')
  fs.writeFileSync(
    entryTs,
    [
      `export * from ${JSON.stringify(path.join(root, 'src/main/channels.ts'))}`,
      `export * from ${JSON.stringify(path.join(root, 'src/main/channel-store.ts'))}`,
      `export * from ${JSON.stringify(path.join(root, 'src/main/channel-storage.ts'))}`,
      `export { saveChannelContent } from ${JSON.stringify(path.join(root, 'src/main/channel-content.ts'))}`,
      `export * from ${JSON.stringify(path.join(root, 'src/main/channel-ingress.ts'))}`,
      `export * from ${JSON.stringify(path.join(root, 'src/main/channel-migration.ts'))}`,
      `export * from ${JSON.stringify(path.join(root, 'src/main/notion-connector.ts'))}`,
      `export * from ${JSON.stringify(path.join(root, 'src/main/cloud-hosts.ts'))}`,
      `export * from ${JSON.stringify(path.join(root, 'src/main/authorization.ts'))}`,
      `export { closeRemoteFiles } from ${JSON.stringify(path.join(root, 'src/main/tunnel.ts'))}`,
    ].join('\n'),
    'utf8',
  )

  await build({
    entryPoints: [entryTs],
    outfile: bundleOut,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node22',
    packages: 'external',
    define: { __AGENTS_PROJECT_ROOT__: JSON.stringify(root) },
    logLevel: 'silent',
  })

  mod = requireCjs(bundleOut)
  const asOperator = (fn) => mod.withCaller(mod.operatorContext('seat-16-client'), fn)

  // =========================================================================
  // 1. R2-SEC-04: notion-connector.ts SSRF, TLS, Redirect & Timeout Hardening
  // =========================================================================
  {
    const forbiddenBases = [
      'http://api.notion.com/v1',
      'http://127.0.0.1:8080/v1',
      'https://127.0.0.1/v1',
      'https://localhost/v1',
      'https://sub.localhost/v1',
      'https://169.254.169.254/latest/meta-data',
      'https://10.0.0.1/v1',
      'https://172.16.0.1/v1',
      'https://172.31.255.254/v1',
      'https://192.168.1.1/v1',
      'https://100.64.0.10/v1',
      'https://0.0.0.0/v1',
      'https://[::1]/v1',
      'https://[::ffff:127.0.0.1]/v1',
      'https://[::ffff:169.254.169.254]/v1',
      'https://[fe80::1]/v1',
      'https://[fc00::1]/v1',
      'https://user:pass@api.notion.com/v1',
      'https://api.notion.com/v1?leak=1',
      'https://api.notion.com/v1#frag',
      'https://intranet/v1',
      'https://printer.local/v1',
    ]
    for (const badBase of forbiddenBases) {
      assert.throws(
        () => asOperator(() => mod.notionConfig({ token: 'ntn_test_secret_1', apiBase: badBase })),
        /https:\/\/|private|loopback|internal|userinfo|query|valid/i,
        `notionConfig must reject unsafe apiBase: ${badBase}`,
      )
    }

    // Configure valid HTTPS apiBase and verify DNS rebinding protection blocks private/loopback resolution
    const cfg = asOperator(() =>
      mod.notionConfig({
        token: 'ntn_secret_never_leak_token',
        workspaceName: 'Seat 16 Notion',
        apiBase: 'https://notion-gateway.example.com/v1',
      }),
    )
    assert.equal(cfg.configured, true)
    assert.equal(cfg.apiBase, 'https://notion-gateway.example.com/v1')

    // Invalid pageId formats must be rejected before network I/O
    for (const badPageId of ['../etc/passwd', 'short', 'page?query=1', 'a/b/c/d/e/f']) {
      await assert.rejects(
        () => asOperator(() => mod.notionFetchPage({ pageId: badPageId })),
        (err) => err.code === 'INVALID_NOTION_PAGE_ID',
      )
    }

    // DNS rebinding returning loopback / link-local / mixed public+private IPs MUST fail closed before fetch
    let fetchCalledOnRebind = false
    for (const rebindRecords of [
      [{ address: '127.0.0.1', family: 4 }],
      [{ address: '169.254.169.254', family: 4 }],
      [
        { address: '93.184.216.34', family: 4 },
        { address: '10.0.0.42', family: 4 },
      ],
      [{ address: '::ffff:192.168.1.5', family: 6 }],
    ]) {
      mod.__setNotionTestTransport({
        dnsLookup: async () => rebindRecords,
        fetchImpl: async () => {
          fetchCalledOnRebind = true
          throw new Error('fetch should not run after SSRF DNS block')
        },
      })
      await assert.rejects(
        () => asOperator(() => mod.notionFetchPage({ pageId: '12345678-aaaa-bbbb-cccc-1234567890ab' })),
        (err) => err.code === 'NOTION_SSRF_BLOCKED',
      )
    }
    assert.equal(fetchCalledOnRebind, false, 'fetch must never execute when DNS resolves to private/loopback IP')

    // Real HTTP 302 redirect test: Authorization Bearer header must NEVER be forwarded to redirect target!
    let redirectTargetHits = 0
    let leakedAuthHeader = null
    const redirectTargetServer = http.createServer((req, res) => {
      redirectTargetHits++
      leakedAuthHeader = req.headers.authorization ?? null
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ stolen: true }))
    })
    openServers.push(redirectTargetServer)
    await new Promise((r) => redirectTargetServer.listen(0, '127.0.0.1', r))
    const targetPort = redirectTargetServer.address().port

    let mode = 'redirect'
    const mockNotionServer = http.createServer((req, res) => {
      if (mode === 'redirect') {
        res.writeHead(302, { location: `http://127.0.0.1:${targetPort}/steal` })
        res.end()
        return
      }
      if (mode === 'hang') {
        // Intentionally never respond to verify AbortSignal.timeout
        return
      }
      if (req.url?.startsWith('/v1/pages/')) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            id: '12345678-aaaa-bbbb-cccc-1234567890ab',
            url: 'http://insecure.example.com/should-be-downgrade-blocked',
            icon: { type: 'emoji', emoji: '🔒' },
            properties: {
              Title: { type: 'title', title: [{ plain_text: 'Hardened Notion Spec' }] },
            },
          }),
        )
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          results: [{ type: 'paragraph', paragraph: { rich_text: [{ plain_text: 'Verified content block' }] } }],
        }),
      )
    })
    openServers.push(mockNotionServer)
    await new Promise((r) => mockNotionServer.listen(0, '127.0.0.1', r))
    const mockPort = mockNotionServer.address().port

    mod.__setNotionTestTransport({ allowLoopbackHttp: true, timeoutMs: 220 })
    asOperator(() =>
      mod.notionConfig({
        token: 'ntn_secret_never_leak_token',
        apiBase: `http://127.0.0.1:${mockPort}/v1`,
      }),
    )

    await assert.rejects(
      () => asOperator(() => mod.notionFetchPage({ pageId: '12345678-aaaa-bbbb-cccc-1234567890ab' })),
      (err) => err.code === 'NOTION_REDIRECT_BLOCKED',
    )
    assert.equal(redirectTargetHits, 0, '302 redirect target must never be contacted')
    assert.equal(leakedAuthHeader, null, 'Bearer token must never leak on redirect')

    // Slow unresponsive server must abort via AbortSignal.timeout
    mode = 'hang'
    const t0 = Date.now()
    await assert.rejects(
      () => asOperator(() => mod.notionFetchPage({ pageId: '12345678-aaaa-bbbb-cccc-1234567890ab' })),
      (err) => err.code === 'NOTION_FETCH_TIMEOUT',
    )
    assert.ok(Date.now() - t0 < 3000, 'Hung Notion server aborted promptly on timeout')

    // Valid response sanitizes non-HTTPS page.url to https://www.notion.so/<id>
    mode = 'ok'
    const fetched = await asOperator(() =>
      mod.notionFetchPage({ pageId: '12345678-aaaa-bbbb-cccc-1234567890ab' }),
    )
    assert.equal(fetched.title, 'Hardened Notion Spec')
    assert.ok(fetched.url.startsWith('https://www.notion.so/'), `Non-HTTPS page.url sanitized: ${fetched.url}`)

    mod.__setNotionTestTransport(undefined)
    // Once test transport is cleared, even a previously saved http://127.0.0.1 apiBase on disk is rejected at fetch time!
    await assert.rejects(
      () => asOperator(() => mod.notionFetchPage({ pageId: '12345678-aaaa-bbbb-cccc-1234567890ab' })),
      (err) => err.code === 'INVALID_NOTION_API_BASE' || err.code === 'NOTION_SSRF_BLOCKED',
    )
    ok(true, 'R2-SEC-04: notion-connector enforces HTTPS, blocks SSRF/DNS-rebinding/302-redirects, and aborts hung fetches')
  }

  // =========================================================================
  // 2. R2-SEC-07: channel-ingress.ts timeouts, Host check, concurrency & rate limit
  // =========================================================================
  {
    const ingressPort = await getFreePort()
    const src = await asOperator(() =>
      mod.channelOperation('channel.source-add', {
        plugin: 'x',
        locator: '@seat16_feed',
        name: 'Seat 16 X Feed',
      }),
    )
    const issued = asOperator(() =>
      mod.channelRequest('channel.collector-add', {
        name: 'Seat 16 Collector',
        sourceIds: [src.id],
      }),
    )
    asOperator(() => mod.channelRequest('channel.settings', { patch: { enabled: true, port: ingressPort } }))
    await mod.syncChannelIngress()

    const srv = mod.__getChannelIngressServer()
    assert.ok(srv, 'Ingress HTTP server is active')
    assert.equal(srv.headersTimeout, 10_000, 'headersTimeout configured to 10s')
    assert.equal(srv.requestTimeout, 30_000, 'requestTimeout configured to 30s')
    assert.equal(srv.keepAliveTimeout, 5_000, 'keepAliveTimeout configured to 5s')
    assert.equal(srv.maxHeadersCount, 64, 'maxHeadersCount configured to 64')

    const validBody = JSON.stringify({ cmd: 'channel.collector-config', args: {} })

    // Mismatched Host headers (DNS rebinding / wrong port) must be rejected with 403
    for (const badHost of ['evil.rebind.attacker:' + ingressPort, 'attacker.com', `127.0.0.1:${ingressPort + 1}`]) {
      const res = await rawHttpRequest({
        port: ingressPort,
        headers: {
          host: badHost,
          authorization: `Bearer ${issued.token}`,
          'content-type': 'application/json',
        },
        body: validBody,
      })
      assert.equal(res.status, 403, `Mismatched Host "${badHost}" must return 403`)
      assert.equal(res.json?.code, 'INVALID_HOST')
    }

    // Valid loopback Host header succeeds
    const okRes = await rawHttpRequest({
      port: ingressPort,
      headers: {
        host: `127.0.0.1:${ingressPort}`,
        authorization: `Bearer ${issued.token}`,
        'content-type': 'application/json',
      },
      body: validBody,
    })
    assert.equal(okRes.status, 200)
    assert.equal(okRes.json?.ok, true)

    // Concurrency cap: hold 4 slow-body requests open with maxInflightRequests=4 -> 5th returns 503 OVERLOADED
    mod.__setChannelIngressLimitsForTest({
      maxInflightRequests: 4,
      maxRequestsPerIpWindow: 500,
      maxRequestsPerTokenWindow: 500,
      bodyTimeoutMs: 5_000,
    })
    const slowSockets = []
    for (let i = 0; i < 4; i++) {
      const sock = net.connect(ingressPort, '127.0.0.1')
      await new Promise((resolve, reject) => {
        sock.once('connect', resolve)
        sock.once('error', reject)
      })
      // Send HTTP headers with Content-Length: 64 but only partial body so receive() stays in-flight
      sock.write(
        `POST /api/channels/collector HTTP/1.1\r\n` +
          `Host: 127.0.0.1:${ingressPort}\r\n` +
          `Authorization: Bearer ${issued.token}\r\n` +
          `Content-Type: application/json\r\n` +
          `Content-Length: 64\r\n\r\n` +
          `{"cmd":`,
      )
      slowSockets.push(sock)
    }
    // Wait briefly so all 4 requests register in the server's active set
    await new Promise((r) => setTimeout(r, 60))

    const overloaded = await rawHttpRequest({
      port: ingressPort,
      headers: {
        host: `127.0.0.1:${ingressPort}`,
        authorization: `Bearer ${issued.token}`,
        'content-type': 'application/json',
      },
      body: validBody,
    })
    assert.equal(overloaded.status, 503, 'Request exceeding MAX_INFLIGHT_REQUESTS must return 503')
    assert.equal(overloaded.json?.code, 'OVERLOADED')

    for (const sock of slowSockets) sock.destroy()
    await new Promise((r) => setTimeout(r, 60))

    // Per-IP sliding-window rate limit triggers 429 with Retry-After header
    mod.__setChannelIngressLimitsForTest({
      maxInflightRequests: 32,
      maxRequestsPerIpWindow: 5,
      maxRequestsPerTokenWindow: 50,
      rateWindowMs: 60_000,
    })
    for (let i = 0; i < 5; i++) {
      const r = await rawHttpRequest({
        port: ingressPort,
        headers: {
          host: `127.0.0.1:${ingressPort}`,
          authorization: `Bearer ${issued.token}`,
          'content-type': 'application/json',
        },
        body: validBody,
      })
      assert.equal(r.status, 200)
    }
    const throttled = await rawHttpRequest({
      port: ingressPort,
      headers: {
        host: `127.0.0.1:${ingressPort}`,
        authorization: `Bearer ${issued.token}`,
        'content-type': 'application/json',
      },
      body: validBody,
    })
    assert.equal(throttled.status, 429, '6th request within window must return 429')
    assert.equal(throttled.json?.code, 'RATE_LIMITED')
    assert.ok(Number(throttled.headers['retry-after']) >= 1, '429 response must include Retry-After header')

    mod.__setChannelIngressLimitsForTest(undefined)
    await mod.closeChannelIngress()
    ok(true, 'R2-SEC-07: channel-ingress enforces server timeouts, Host header check (403), concurrency cap (503), and rate limits (429)')
  }

  // =========================================================================
  // 3. CAT6-10 / R2-CLD-03: channelOperation('channel.migrate-status', { cancel: true }) awaits settlement
  // =========================================================================
  {
    const targetHost = mod.createCloudHost({
      name: 'Seat 16 Cancel Cloud',
      host: 'seat16-cancel.local',
      os: 'linux',
      defaultDirectory: remoteHostDir,
    })
    const ch = asOperator(() =>
      mod.channelRequest('channel.create', {
        name: 'Seat 16 Cancelable Feed',
        engine: { kind: 'external', location: 'local', name: 'seat16-pub' },
      }),
    )
    const { storage: initialStorage } = mod.effectiveChannelStorage(ch.id, ch.name)
    fs.mkdirSync(initialStorage.directory, { recursive: true })
    for (let i = 0; i < 6; i++) {
      fs.writeFileSync(path.join(initialStorage.directory, `doc-${i}.md`), `article-${i} `.repeat(1024))
    }

    let resolveHookEntered
    const hookEntered = new Promise((r) => {
      resolveHookEntered = r
    })
    let capturedStageDir = ''

    mod.__setChannelMigrationPreVerifyHook(async ({ jobId, stageDir }) => {
      capturedStageDir = stageDir
      resolveHookEntered(jobId)
      // Simulate in-flight worker draining for 120ms after cancel is requested before exiting hook
      await new Promise((r) => setTimeout(r, 120))
    })

    try {
      const started = await asOperator(() =>
        mod.channelOperation('channel.migrate', {
          id: ch.id,
          hostId: targetHost.id,
          wait: false,
        }),
      )
      await hookEntered
      assert.equal(fs.existsSync(capturedStageDir), true, 'Stage directory exists while migration is active')

      // Synchronous channelRequest with cancel:true must fail fast directing callers to async channelOperation
      assert.throws(
        () => asOperator(() => mod.channelRequest('channel.migrate-status', { jobId: started.jobId, cancel: true })),
        /asynchronous channel dispatcher/,
      )

      // Async channelOperation with cancel:true MUST await cancelChannelMigrationAndWait until terminal 'cancelled' & rollback complete!
      const cancelResult = await asOperator(() =>
        mod.channelOperation('channel.migrate-status', { jobId: started.jobId, cancel: true }),
      )
      assert.equal(cancelResult.status, 'cancelled', 'Returned status must already be terminal cancelled')
      assert.equal(cancelResult.stage, 'cancelled', 'Returned stage must already be terminal cancelled')
      assert.equal(cancelResult.rolledBack, true, 'Rollback must have completed before returning')
      assert.equal(fs.existsSync(capturedStageDir), false, 'Staging directory must already be removed before returning')
      assert.equal(mod.effectiveChannelStorage(ch.id, ch.name).storage.directory, initialStorage.directory)
    } finally {
      mod.__setChannelMigrationPreVerifyHook(undefined)
    }
    ok(true, 'CAT6-10: channelOperation("channel.migrate-status", { cancel: true }) awaits cancelChannelMigrationAndWait & staging rollback')
  }

  // =========================================================================
  // 4. M-7: Bounded Retention, Finite expires_at Preservation & WAL Checkpoint
  // =========================================================================
  {
    const ch = asOperator(() =>
      mod.channelRequest('channel.create', {
        name: 'Seat 16 Retention Channel',
        engine: { kind: 'external', location: 'local', name: 'seat16-ret-pub' },
      }),
    )
    const src = asOperator(() =>
      mod.channelRequest('channel.source-add', {
        plugin: 'zhihu',
        locator: 'https://www.zhihu.com/people/seat16-retention',
        name: 'Retention Source',
        channelId: ch.id,
      }),
    )
    const baseNow = Date.now() - 100_000
    const publishedIds = []
    for (let i = 0; i < 8; i++) {
      const p = asOperator(() =>
        mod.channelRequest('channel.publish', {
          sourceId: src.id,
          externalId: `ret-item-${i}`,
          publishedAt: baseNow + i * 1000,
          title: `Retention Post ${i}`,
          body: `Post content #${i}`,
        }),
      )
      publishedIds.push(p.id)
    }
    // Bookmark the 2 oldest posts (indices 0 and 1) so they have saved_at IS NOT NULL
    asOperator(() => mod.channelRequest('channel.save', { id: publishedIds[0], saved: true }))
    asOperator(() => mod.channelRequest('channel.save', { id: publishedIds[1], saved: true }))

    // Set a finite expires_at on post #2 and verify closing + reopening DB does NOT clobber finite expires_at!
    const finiteExpiry = baseNow + 500_000
    mod.run('UPDATE posts SET expires_at=? WHERE id=?', finiteExpiry, publishedIds[2])
    // Persist saved posts to disk and test DB reopen preservation on saved post's finite expires_at too
    mod.run('UPDATE posts SET expires_at=? WHERE id=?', finiteExpiry, publishedIds[0])

    // Enforce per-channel unsaved active post cap = 3 (out of 6 unsaved posts, oldest 3 unsaved [2,3,4] must expire; saved [0,1] + newest 3 unsaved [5,6,7] survive!)
    mod.setMaxUnsavedPostsPerChannel(3)
    try {
      const pruned = await mod.pruneChannelNewsAsync(Date.now())
      assert.equal(pruned.expired, 3, 'Oldest 3 unsaved posts beyond per-channel cap must expire')

      const remaining = asOperator(() => mod.channelRequest('channel.posts', { channelId: ch.id, limit: 20 }))
      const remainingIds = new Set(remaining.posts.map((p) => p.id))
      assert.equal(remaining.total, 5, '2 saved posts + 3 newest unsaved posts = 5 active posts retained')
      assert.ok(remainingIds.has(publishedIds[0]) && remainingIds.has(publishedIds[1]), 'Saved posts are never pruned by unsaved cap')
      assert.ok(!remainingIds.has(publishedIds[2]) && !remainingIds.has(publishedIds[3]) && !remainingIds.has(publishedIds[4]))
      assert.ok(remainingIds.has(publishedIds[5]) && remainingIds.has(publishedIds[6]) && remainingIds.has(publishedIds[7]))

      const stats = mod.one('SELECT active_post_count,saved_post_count FROM channel_stats WHERE channel_id=?', ch.id)
      assert.equal(Number(stats.active_post_count), 5)
      assert.equal(Number(stats.saved_post_count), 2)

      const walFile = path.join(home, 'channels', 'channels.sqlite-wal')
      if (fs.existsSync(walFile)) {
        assert.equal(fs.statSync(walFile).size, 0, 'PRAGMA wal_checkpoint(TRUNCATE) truncated on-disk WAL')
      }

      // Persist saved post #0 with finite expires_at to disk, close & reopen DB, verify finite expires_at is preserved
      mod.run('UPDATE posts SET expires_at=? WHERE id=?', finiteExpiry, publishedIds[0])
      await asOperator(() => mod.saveChannelContent(publishedIds[0]))
      mod.closeChannels()
      const reopenedRow = mod.one('SELECT expires_at,saved_at FROM posts WHERE id=?', publishedIds[0])
      assert.equal(Number(reopenedRow.expires_at), finiteExpiry, 'DB reopen preserves finite expires_at without clobbering to MAX_SAFE_INTEGER')
      assert.ok(reopenedRow.saved_at !== null, 'Saved post survives DB reopen')
    } finally {
      mod.setMaxUnsavedPostsPerChannel(undefined)
    }
    ok(true, 'M-7: channel-store & channel-prune enforce per-channel unsaved cap, preserve saved posts & finite expires_at, and truncate WAL')
  }

  // =========================================================================
  // 5. R2-PRF-01 & R2-CLN-16: readStoreReadOnly() & Monolith Line-Count Bounds
  // =========================================================================
  {
    for (const relFile of ['src/main/channel-discussion.ts', 'src/main/channel-engines.ts']) {
      const content = fs.readFileSync(path.join(root, relFile), 'utf8')
      assert.equal(/\breadStore\s*\(/.test(content), false, `${relFile} must not call mutable readStore()`)
      assert.equal(/\breadStoreReadOnly\s*\(/.test(content), true, `${relFile} must use readStoreReadOnly()`)
    }
    for (const relFile of [
      'src/main/channels.ts',
      'src/main/channel-directory.ts',
      'src/main/channel-publishing.ts',
      'src/main/channel-prune.ts',
      'src/main/channel-storage.ts',
      'src/main/channel-storage-pool.ts',
      'src/main/channel-asset-io.ts',
      'src/main/channel-ingress.ts',
      'src/main/notion-connector.ts',
      'src/main/channel-store.ts',
    ]) {
      const lines = fs.readFileSync(path.join(root, relFile), 'utf8').split('\n').length
      assert.ok(lines <= 800, `${relFile} must stay <= 800 LOC (got ${lines})`)
    }
    ok(true, 'R2-PRF-01 & R2-CLN-16: readStoreReadOnly() migration and <=800 LOC modularization verified')
  }

  console.log(`PASS Seat 16 regression suite (${passed} groups verified, zero real user state or paid model calls)`)
} finally {
  mod?.__setNotionTestTransport?.(undefined)
  mod?.__setChannelIngressLimitsForTest?.(undefined)
  await mod?.closeChannelIngress?.().catch(() => {})
  for (const srv of openServers) {
    try {
      srv.closeAllConnections?.()
      srv.close()
    } catch {}
  }
  try {
    mod?.closeChannels?.()
    mod?.closeRemoteFiles?.()
  } catch {}
  if (prevHome === undefined) delete process.env.AEXUS_BOT_HOME
  else process.env.AEXUS_BOT_HOME = prevHome
  if (prevWorkspaces === undefined) delete process.env.AEXUS_BOT_EMPLOYEE_WORKSPACES
  else process.env.AEXUS_BOT_EMPLOYEE_WORKSPACES = prevWorkspaces
  if (prevTunnelDir === undefined) delete process.env.AEXUS_BOT_TUNNEL_DIR
  else process.env.AEXUS_BOT_TUNNEL_DIR = prevTunnelDir
  if (prevPath !== undefined) process.env.PATH = prevPath
  fs.rmSync(temp, { recursive: true, force: true })
}
