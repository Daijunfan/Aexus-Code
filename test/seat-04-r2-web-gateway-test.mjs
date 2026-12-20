// Seat 04 Round 2 isolated regression suite:
// Covers R2-SEC-05 (Bearer rate limit, Retry-After, proxy IP keying, x-agents-client spoofing guard),
// CAT4-09 / R2-GRP-04 (store:changed revision: 11 vs 0 coalescing),
// R2-WEB-01 (WebSocket serverEpoch handshake & restart sinceSeq reset),
// R2-SEC-08 (/api/chats-attachments/ symlink rejection & per-socket WS flood rate limit),
// and R2-BLT-01 / R2-CLN-04 (web/* modularization <250 LOC & zero readStore()).
// Uses isolated temporary AEXUS_BOT_HOME & deterministic fixtures only (0 model calls, 0 user data).
import assert from 'node:assert/strict'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { build } from 'esbuild'
import { WebSocket } from 'ws'

const root = path.resolve(import.meta.dirname, '..')
const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aexus-seat-04-r2-')))
const checks = []
const pass = (label) => {
  checks.push(label)
  console.log('PASS ' + label)
}

async function freePort() {
  const srv = net.createServer()
  await new Promise((r) => srv.listen(0, '127.0.0.1', r))
  const { port } = srv.address()
  await new Promise((r) => srv.close(r))
  return port
}

async function waitUntil(predicate, label, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise((r) => setTimeout(r, 20))
  }
  throw new Error(`Timed out waiting for: ${label}`)
}

const savedEnv = {}
function applyEnv(overrides) {
  for (const [k, v] of Object.entries(overrides)) {
    if (!(k in savedEnv)) savedEnv[k] = process.env[k]
    process.env[k] = v
  }
}

try {
  // 0. Static decomposition & zero-readStore verification across Seat 04 files
  {
    const webDir = path.join(root, 'src/main/web')
    const requiredModules = ['auth.ts', 'plugin-bridge.ts', 'server.ts', 'routes.ts', 'plugin-proxy.ts', 'ws-events.ts', 'idempotency.ts']
    for (const mod of requiredModules) {
      assert.ok(fs.existsSync(path.join(webDir, mod)), `Expected decomposed module src/main/web/${mod}`)
    }
    const allSeatFiles = [
      ...fs.readdirSync(webDir).filter((f) => f.endsWith('.ts')).map((f) => path.join(webDir, f)),
      path.join(root, 'src/preload/web.ts'),
    ]
    for (const file of allSeatFiles) {
      const content = fs.readFileSync(file, 'utf8')
      const lines = content.split('\n').length
      assert.ok(lines <= 250, `Expected ${path.relative(root, file)} <= 250 lines, got ${lines}`)
      assert.ok(!/\breadStore\s*\(/.test(content), `${path.relative(root, file)} must not call mutable readStore()`)
    }
    pass('R2-BLT-01: src/main/web/* decomposed cleanly (<250 LOC each) with 0 readStore() calls')
  }

  const home = path.join(temp, 'core-home')
  const empWorkspaces = path.join(temp, 'employees')
  const fixtureControl = path.join(temp, 'init-control')
  const extPort = await freePort()
  fs.mkdirSync(home, { recursive: true })
  fs.mkdirSync(empWorkspaces, { recursive: true })
  fs.mkdirSync(fixtureControl, { recursive: true })
  fs.writeFileSync(path.join(fixtureControl, 'release-all'), '')
  fs.symlinkSync(path.join(root, 'node_modules'), path.join(temp, 'node_modules'), 'dir')

  applyEnv({
    AEXUS_BOT_HOME: home,
    AEXUS_BOT_EMPLOYEE_WORKSPACES: empWorkspaces,
    AEXUS_BOT_WORKSPACES: path.join(temp, 'workspaces'),
    AEXUS_BOT_PLUGIN_DIRS: '',
    AEXUS_BOT_CHATS_FIXTURE: '1',
    AEXUS_BOT_CHATS_DISABLE_LIVE_DEVTOOLS: '1',
    AEXUS_BOT_CHATS_EXT_PORT: String(extPort),
    CODEX_BIN: path.join(root, 'test/fixtures/initialization-codex.cjs'),
    AC_INIT_FIXTURE: fixtureControl,
    CODEX_HOME: path.join(temp, 'codex-home'),
  })

  const harnessEntry = path.join(temp, 'seat04-harness.cjs')
  await build({
    stdin: {
      contents: `
        export { startRuntime } from './src/main/runtime.ts'
        export { startWebServer } from './src/main/web/server.ts'
        export { handleRequest } from './src/main/server.ts'
        export { emitCoreEvent } from './src/main/core-events.ts'
        export { operatorContext } from './src/main/request-context.ts'
        export { startChatsRuntime, stopChatsRuntime, getChatsConfig } from './src/main/chats/index.ts'
      `,
      resolveDir: root,
      loader: 'ts',
    },
    outfile: harnessEntry,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node22',
    packages: 'external',
    define: { __AGENTS_PROJECT_ROOT__: JSON.stringify(root) },
    logLevel: 'silent',
  })

  const harness = createRequire(import.meta.url)(harnessEntry)
  const stopRuntime = harness.startRuntime()
  const sockets = []
  let activeWeb = null

  const operatorCall = (cmd, args = {}) => harness.handleRequest({ cmd, args }, harness.operatorContext())

  try {
    const controlToken = () => fs.readFileSync(path.join(home, 'control.token'), 'utf8').trim()

    // -------------------------------------------------------------------------
    // Test 1: R2-SEC-05 Bearer Rate Limit, Retry-After & trustProxy IP Keying
    // -------------------------------------------------------------------------
    {
      const port = await freePort()
      activeWeb = await harness.startWebServer({ host: '127.0.0.1', port })
      const webUrl = activeWeb.url

      // Valid auth after a couple of failed attempts resets bucket instead of accumulating toward lockout
      for (let i = 0; i < 3; i++) {
        const bad = await fetch(`${webUrl}/api/rpc`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: 'Bearer wrong-token' },
          body: JSON.stringify({ cmd: 'status', args: {} }),
        })
        assert.equal(bad.status, 401)
      }
      const validReset = await fetch(`${webUrl}/api/rpc`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${controlToken()}` },
        body: JSON.stringify({ cmd: 'status', args: {} }),
      })
      assert.equal(validReset.status, 200)

      // Oversized Bearer (>512 chars) rejected with 401
      const oversized = await fetch(`${webUrl}/api/rpc`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${'x'.repeat(600)}` },
        body: JSON.stringify({ cmd: 'status', args: {} }),
      })
      assert.equal(oversized.status, 401)

      // Remaining 9 invalid attempts (total 10 after reset), then 11th returns 429 + Retry-After
      for (let i = 2; i <= 10; i++) {
        const res = await fetch(`${webUrl}/api/rpc`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: 'Bearer bad' },
          body: JSON.stringify({ cmd: 'status', args: {} }),
        })
        assert.equal(res.status, 401, `Attempt ${i} should be 401`)
      }
      const eleventh = await fetch(`${webUrl}/api/rpc`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer bad' },
        body: JSON.stringify({ cmd: 'status', args: {} }),
      })
      assert.equal(eleventh.status, 429, '11th failed Bearer attempt must be rate-limited with 429')
      const retryAfter = eleventh.headers.get('retry-after')
      assert.ok(retryAfter && Number(retryAfter) > 0, `Expected Retry-After header, got ${retryAfter}`)
      const eleventhBody = await eleventh.json()
      assert.equal(eleventhBody.ok, false)
      assert.match(eleventhBody.error, /Too many authentication attempts; retry shortly/i)

      await activeWeb.close()
      activeWeb = null

      // Proxy-aware client keying (trustProxy: true)
      const proxyPort = await freePort()
      activeWeb = await harness.startWebServer({ host: '127.0.0.1', port: proxyPort, trustProxy: true })
      const proxyUrl = activeWeb.url

      // Client A (198.51.100.10) triggers Bearer lockout even when spoofing leftmost XFF hop
      for (let i = 1; i <= 10; i++) {
        const res = await fetch(`${proxyUrl}/api/rpc`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: 'Bearer bad-proxy-a',
            'x-forwarded-for': `10.0.0.${i}, 198.51.100.10`,
            'user-agent': 'ProxyClientA/1.0',
          },
          body: JSON.stringify({ cmd: 'status', args: {} }),
        })
        assert.equal(res.status, 401)
      }
      const lockedA = await fetch(`${proxyUrl}/api/rpc`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: 'Bearer bad-proxy-a',
          'x-forwarded-for': '1.2.3.4, 198.51.100.10',
          'user-agent': 'ProxyClientA/1.0',
        },
        body: JSON.stringify({ cmd: 'status', args: {} }),
      })
      assert.equal(lockedA.status, 429)
      assert.ok(Number(lockedA.headers.get('retry-after')) > 0)

      // Distinct X-Forwarded-For Client B (198.51.100.20) is NOT locked out
      const okClientB = await fetch(`${proxyUrl}/api/rpc`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${controlToken()}`,
          'x-forwarded-for': '198.51.100.20',
          'user-agent': 'ProxyClientA/1.0',
        },
        body: JSON.stringify({ cmd: 'status', args: {} }),
      })
      assert.equal(okClientB.status, 200)
      assert.equal((await okClientB.json()).ok, true)

      // Distinct User-Agent behind shared NAT IP (198.51.100.10) is also NOT locked out unless IP floods
      const okSharedNatOtherUa = await fetch(`${proxyUrl}/api/login`, {
        method: 'POST',
        headers: {
          Origin: proxyUrl,
          'content-type': 'application/json',
          'x-forwarded-for': '198.51.100.10',
          'user-agent': 'LegitColleagueBrowser/2.0',
        },
        body: JSON.stringify({ token: controlToken() }),
      })
      assert.equal(okSharedNatOtherUa.status, 200)

      await activeWeb.close()
      activeWeb = null
      pass('Test 1 (R2-SEC-05): Bearer rate limit (429 + Retry-After on 11th failure) and trustProxy per-client X-Forwarded-For isolation')
    }

    // -------------------------------------------------------------------------
    // Test 2: R2-SEC-05 x-agents-client Browser Session Impersonation Block
    // -------------------------------------------------------------------------
    const mainPort = await freePort()
    activeWeb = await harness.startWebServer({ host: '127.0.0.1', port: mainPort })
    let webUrl = activeWeb.url

    const webLogin = async (baseUrl, client = randomUUID()) => {
      const res = await fetch(`${baseUrl}/api/login`, {
        method: 'POST',
        headers: { Origin: baseUrl, 'content-type': 'application/json', connection: 'close' },
        body: JSON.stringify({ token: controlToken() }),
      })
      assert.equal(res.status, 200)
      const body = await res.json()
      return { cookie: res.headers.get('set-cookie').split(';')[0], csrf: body.data.csrf, client }
    }

    {
      const tabClient = 'tab12345678'
      const browserSession = await webLogin(webUrl, tabClient)
      const ws = new WebSocket(`${webUrl.replace('http', 'ws')}/api/events?client=${tabClient}`, {
        headers: { Origin: webUrl, Cookie: browserSession.cookie },
      })
      sockets.push(ws)
      await new Promise((resolve, reject) => {
        ws.once('open', resolve)
        ws.once('error', reject)
      })

      // Admin Bearer attempting to impersonate active browser tab12345678 (raw and web- prefixed) -> 403
      for (const spoofHeader of ['tab12345678', 'web-tab12345678']) {
        const spoofRes = await fetch(`${webUrl}/api/rpc`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${controlToken()}`,
            'x-agents-client': spoofHeader,
          },
          body: JSON.stringify({ cmd: 'status', args: {} }),
        })
        assert.equal(spoofRes.status, 403, `Expected 403 for spoofed x-agents-client=${spoofHeader}`)
        const spoofBody = await spoofRes.json()
        assert.match(spoofBody.error, /cannot impersonate an active browser session/i)
      }

      // Also create a Secretary employee Bearer token and verify Secretary Bearer token ALSO cannot impersonate tab12345678
      const sec = await operatorCall('card.create', { title: 'Seat04 Secretary', engine: 'codex', managementRole: 'secretary' })
      const emp = await operatorCall('card.create', { title: 'Seat04 Worker', engine: 'codex', managementRole: 'employee' })
      for (const card of [sec, emp]) {
        await waitUntil(async () => {
          const st = await operatorCall('session.status', { employee: card.id })
          return st[0]?.initialization?.status === 'ready'
        }, `ready ${card.id}`)
      }
      const secToken = (await operatorCall('auth.agent-token', { id: sec.id })).token
      const empToken = (await operatorCall('auth.agent-token', { id: emp.id })).token

      const secSpoof = await fetch(`${webUrl}/api/rpc`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${secToken}`,
          'x-agents-client': 'tab12345678',
        },
        body: JSON.stringify({ cmd: 'status', args: {} }),
      })
      assert.equal(secSpoof.status, 403)

      // Non-admin employee Bearer with any x-agents-client -> 403
      const empClientAttempt = await fetch(`${webUrl}/api/rpc`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${empToken}`,
          'x-agents-client': 'cli_agent_1234',
        },
        body: JSON.stringify({ cmd: 'status', args: {} }),
      })
      assert.equal(empClientAttempt.status, 403)

      // Distinct non-browser x-agents-client: cli_agent_1234 with admin/Secretary Bearer succeeds (200)
      for (const adminBearer of [controlToken(), secToken]) {
        const distinctRes = await fetch(`${webUrl}/api/rpc`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${adminBearer}`,
            'x-agents-client': 'cli_agent_1234',
          },
          body: JSON.stringify({ cmd: 'status', args: {} }),
        })
        assert.equal(distinctRes.status, 200)
        assert.equal((await distinctRes.json()).ok, true)
      }

      ws.close()
      await waitUntil(() => ws.readyState === WebSocket.CLOSED, 'tab12345678 close')
      pass('Test 2 (R2-SEC-05): Admin/Secretary Bearer tokens cannot impersonate active browser x-agents-client sessions while distinct CLI client IDs succeed')
    }

    // -------------------------------------------------------------------------
    // Test 3: R2-WEB-01 Restart epoch & store:changed Revision Coalescing
    // -------------------------------------------------------------------------
    {
      const client = 'epoch_client_01'
      const sess = await webLogin(webUrl, client)
      const frames = []
      const ws1 = new WebSocket(`${webUrl.replace('http', 'ws')}/api/events?client=${client}&batch=1`, {
        headers: { Origin: webUrl, Cookie: sess.cookie },
      })
      sockets.push(ws1)
      ws1.on('message', (raw) => frames.push(JSON.parse(raw.toString())))
      await new Promise((resolve, reject) => {
        ws1.once('open', resolve)
        ws1.once('error', reject)
      })
      await waitUntil(() => frames.some((f) => f.channel === 'store:changed'), 'initial baseline resync')

      const ready1 = frames.find((f) => f.type === 'ready')
      assert.ok(ready1, 'Expected ready frame')
      assert.equal(typeof ready1.epoch, 'string')
      assert.ok(ready1.epoch.length >= 16)
      assert.equal(typeof ready1.seq, 'number')
      for (const evt of frames.filter((f) => f.type === 'event')) {
        assert.equal(evt.epoch, ready1.epoch, 'Every event frame must carry server epoch')
      }

      // Verify store:changed revision coalescing: structural revision 11 + prefs-only revision 0 -> revision 11
      frames.length = 0
      // Primer event triggers leading-edge flush and starts the 16ms coalescing window
      harness.emitCoreEvent({
        channel: 'bot:stream',
        payload: { kind: 'delta', botId: 'b-primer', messageId: 'm-primer', text: 'a', delta: 'a' },
      })
      harness.emitCoreEvent({
        channel: 'store:changed',
        payload: {
          revision: 11,
          changes: {
            baseRevision: 10,
            revision: 11,
            fields: ['sessions'],
            employeeIds: ['emp-1'],
            authority: false,
            members: true,
            inbox: false,
          },
        },
      })
      harness.emitCoreEvent({
        channel: 'store:changed',
        payload: {
          revision: 0,
          changes: {
            baseRevision: 0,
            revision: 0,
            fields: ['preferences'],
            employeeIds: [],
            authority: false,
            members: false,
            inbox: false,
          },
        },
      })
      await new Promise((r) => setTimeout(r, 60))

      const emittedStoreEvents = frames.flatMap((f) =>
        f.type === 'events' ? f.events.filter((e) => e.channel === 'store:changed') : f.channel === 'store:changed' ? [f] : [],
      )
      assert.equal(emittedStoreEvents.length, 1, `Expected 1 coalesced store:changed event, got ${JSON.stringify(emittedStoreEvents)}`)
      assert.equal(emittedStoreEvents[0].payload.revision, 11, 'Prefs-only revision 0 must NOT overwrite structural revision 11')
      assert.equal(emittedStoreEvents[0].payload.changes.revision, 11, 'Merged changes.revision must also preserve 11')
      assert.deepEqual([...emittedStoreEvents[0].payload.changes.fields].sort(), ['preferences', 'sessions'])

      const oldEpoch = ready1.epoch
      ws1.close()
      await waitUntil(() => ws1.readyState === WebSocket.CLOSED, 'ws1 closed')

      // Same-epoch reconnect with since=<lastSeq>&epoch=<oldEpoch> replays missed delta without full resync
      const latestSeq = frames.reduce((max, f) => Math.max(max, f.seq ?? 0), ready1.seq)
      harness.emitCoreEvent({
        channel: 'store:changed',
        payload: {
          revision: 12,
          changes: {
            baseRevision: 11,
            revision: 12,
            fields: ['sessions'],
            employeeIds: [],
            authority: false,
            members: false,
            inbox: false,
          },
        },
      })
      const sameEpochFrames = []
      const wsSame = new WebSocket(
        `${webUrl.replace('http', 'ws')}/api/events?client=${client}&batch=1&since=${latestSeq}&epoch=${encodeURIComponent(oldEpoch)}`,
        { headers: { Origin: webUrl, Cookie: sess.cookie } },
      )
      sockets.push(wsSame)
      wsSame.on('message', (raw) => sameEpochFrames.push(JSON.parse(raw.toString())))
      await new Promise((resolve, reject) => {
        wsSame.once('open', resolve)
        wsSame.once('error', reject)
      })
      await waitUntil(
        () => sameEpochFrames.some((f) => f.channel === 'store:changed' || (f.type === 'events' && f.events.some((e) => e.channel === 'store:changed'))),
        'same-epoch delta replay',
      )
      const replayedStore = sameEpochFrames.flatMap((f) =>
        f.type === 'events' ? f.events.filter((e) => e.channel === 'store:changed') : f.channel === 'store:changed' ? [f] : [],
      )
      assert.equal(replayedStore.length, 1)
      assert.equal(replayedStore[0].payload.revision, 12)
      assert.equal(replayedStore[0].payload.resync, undefined, 'Same-epoch ring replay must not force full resync')
      wsSame.close()

      // Restart Web server -> new epoch! Even after advancing new server's eventSeq > 1,
      // reconnecting with ?since=1&epoch=<oldEpoch> MUST ignore stale sinceSeq and send full resync baseline.
      await activeWeb.close()
      activeWeb = await harness.startWebServer({ host: '127.0.0.1', port: mainPort })
      webUrl = activeWeb.url
      assert.notEqual(activeWeb.epoch, oldEpoch)

      // Advance new server's eventSeq past 1 so without epoch check since=1 would wrongly replay from ring!
      for (let i = 0; i < 4; i++) {
        harness.emitCoreEvent({ channel: 'management:activity', payload: { tick: i } })
      }

      const sess2 = await webLogin(webUrl, client)
      const restartFrames = []
      const ws2 = new WebSocket(
        `${webUrl.replace('http', 'ws')}/api/events?client=${client}&batch=1&since=1&epoch=${encodeURIComponent(oldEpoch)}`,
        { headers: { Origin: webUrl, Cookie: sess2.cookie } },
      )
      sockets.push(ws2)
      ws2.on('message', (raw) => restartFrames.push(JSON.parse(raw.toString())))
      await new Promise((resolve, reject) => {
        ws2.once('open', resolve)
        ws2.once('error', reject)
      })
      await waitUntil(() => restartFrames.some((f) => f.channel === 'store:changed' && f.payload?.resync === true), 'epoch mismatch full resync')
      const ready2 = restartFrames.find((f) => f.type === 'ready')
      assert.equal(ready2.epoch, activeWeb.epoch)
      assert.notEqual(ready2.epoch, oldEpoch)
      assert.ok(restartFrames.some((f) => f.channel === 'view:changed'), 'Epoch mismatch must send baseline view:changed')
      assert.ok(
        restartFrames.some((f) => f.channel === 'store:changed' && f.payload?.resync === true),
        'Epoch mismatch must send baseline store:changed { resync: true }',
      )
      ws2.close()
      await waitUntil(() => ws2.readyState === WebSocket.CLOSED, 'ws2 closed')
      pass('Test 3 (R2-WEB-01 & CAT4-09): WebSocket epoch handshake forces clean resync across server restarts and preserves structural revision 11 over prefs revision 0')
    }

    // -------------------------------------------------------------------------
    // Test 4: R2-SEC-08 Attachment Symlink Reject & Per-Socket WS Flood Limit
    // -------------------------------------------------------------------------
    {
      await harness.startChatsRuntime()
      try {
        const sess = await webLogin(webUrl, 'attach_client_01')
        const uploaded = await operatorCall('chats.attachment-upload', {
          name: 'legit.txt',
          mimeType: 'text/plain',
          dataBase64: Buffer.from('LEGIT_ATTACHMENT_DATA').toString('base64'),
        })
        const okRes = await fetch(`${webUrl}${uploaded.url}`, {
          headers: { Cookie: sess.cookie, 'x-agents-client': sess.client },
        })
        assert.equal(okRes.status, 200)
        assert.equal(await okRes.text(), 'LEGIT_ATTACHMENT_DATA')

        const attachmentsDir = harness.getChatsConfig().attachmentsDir
        const extSymUuid = randomUUID()
        const extSymName = `${extSymUuid}-escape.txt`
        fs.symlinkSync(path.join(home, 'control.token'), path.join(attachmentsDir, extSymName))

        const intSymUuid = randomUUID()
        const intSymName = `${intSymUuid}-internal-link.txt`
        fs.symlinkSync(uploaded.path, path.join(attachmentsDir, intSymName))

        const danglingUuid = randomUUID()
        const danglingName = `${danglingUuid}-dangling.txt`
        fs.symlinkSync(path.join(temp, 'does-not-exist-target.txt'), path.join(attachmentsDir, danglingName))

        for (const target of [extSymName, extSymUuid, intSymName, intSymUuid, danglingName]) {
          const symRes = await fetch(`${webUrl}/api/chats-attachments/${encodeURIComponent(target)}`, {
            headers: { Cookie: sess.cookie, 'x-agents-client': sess.client },
          })
          assert.ok(
            symRes.status === 403 || symRes.status === 404,
            `Expected 403 or 404 for symlink attachment ${target}, got ${symRes.status}`,
          )
          const text = await symRes.text()
          assert.ok(!text.includes(controlToken()), 'Symlink attachment response must never leak control.token')
          assert.ok(!text.includes('LEGIT_ATTACHMENT_DATA'), 'Internal symlink attachment must not bypass regular-file check')
        }

        // Malformed non-object WS message ('null') closes cleanly with 1008 without crashing server
        const wsNull = new WebSocket(`${webUrl.replace('http', 'ws')}/api/events?client=ws_null_client`, {
          headers: { Origin: webUrl, Cookie: sess.cookie },
        })
        sockets.push(wsNull)
        await new Promise((resolve, reject) => {
          wsNull.once('open', resolve)
          wsNull.once('error', reject)
        })
        const nullClosePromise = new Promise((resolve) => wsNull.once('close', (code) => resolve(code)))
        wsNull.send('null')
        assert.equal(await nullClosePromise, 1008)

        // Flood >60 WS frames in 1s -> closes with 1008 ('Rate limit exceeded')
        const wsFlood = new WebSocket(`${webUrl.replace('http', 'ws')}/api/events?client=ws_flood_client`, {
          headers: { Origin: webUrl, Cookie: sess.cookie },
        })
        sockets.push(wsFlood)
        await new Promise((resolve, reject) => {
          wsFlood.once('open', resolve)
          wsFlood.once('error', reject)
        })
        const floodClosePromise = new Promise((resolve) =>
          wsFlood.once('close', (code, reason) => resolve({ code, reason: reason.toString() })),
        )
        for (let i = 0; i < 70; i++) {
          if (wsFlood.readyState === WebSocket.OPEN) {
            wsFlood.send(JSON.stringify({ type: 'ui:response', id: `noop-${i}`, data: {} }))
          }
        }
        const floodClose = await floodClosePromise
        assert.equal(floodClose.code, 1008, `Expected WS flood close code 1008, got ${floodClose.code}`)
        assert.match(floodClose.reason, /Rate limit exceeded/i)
      } finally {
        await harness.stopChatsRuntime()
      }
      pass('Test 4 (R2-SEC-08): /api/chats-attachments/ rejects external, internal & dangling symlinks (403/404) and WS inbound flood closes with 1008')
    }
  } finally {
    for (const ws of sockets) {
      try {
        ws.terminate()
      } catch {}
    }
    if (activeWeb) await activeWeb.close()
    await stopRuntime()
  }

  console.log(`\nSEAT-04 R2 REGRESSION SUITE: ${checks.length} test groups passed (0 model calls, isolated temp state)`)
} finally {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  fs.rmSync(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
}
