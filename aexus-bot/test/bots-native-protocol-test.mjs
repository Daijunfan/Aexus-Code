import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { build as esbuild } from 'esbuild'
import { WebSocketServer } from 'ws'
import { fixtureCore } from './fixtures/headless-core.mjs'

const require = createRequire(import.meta.url)
const { controlEndpoint } = require('../bin/platform.cjs')
const root = path.resolve(import.meta.dirname, '..')

let checks = 0
const pass = (label) => {
  checks++
  console.log(`PASS ${label}`)
}

function readRawBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    req.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)))
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

async function readJsonBody(req) {
  const buf = await readRawBody(req)
  const text = buf.toString('utf8').trim()
  return text ? JSON.parse(text) : {}
}

function encodeConnectFrame(obj, flag = 0x00) {
  const payload = Buffer.from(JSON.stringify(obj), 'utf8')
  const head = Buffer.alloc(5)
  head[0] = flag
  head.writeUInt32BE(payload.length, 1)
  return Buffer.concat([head, payload])
}

function b64Json(obj) {
  return Buffer.from(JSON.stringify(obj), 'utf8').toString('base64')
}

// =============================================================================
// 1. Dot Bot Local HTTP + WebSocket Server
// =============================================================================
const dotState = {
  roomId: 'room-dot-primary',
  messages: [
    {
      id: 'dot-msg-u0',
      account_user_id: 'user-dot-01',
      created_at: '2026-12-01T10:00:00.000Z',
      request_id: 'req-dot-0',
      content: { text: '计算机科学的算法有哪些？' },
    },
    {
      id: 'dot-msg-a0',
      account_user_id: 'calpico-member-dot-1',
      created_at: '2026-12-01T10:00:05.000Z',
      request_id: 'req-dot-0',
      author_name: 'Dot',
      content: { text: '常见算法包括排序、图搜索、动态规划和贪心算法。' },
    },
  ],
  wsConnections: 0,
  subscribedTopics: new Set(),
  wsSockets: new Set(),
  missingRequestIdStatus: 0,
}

const dotServer = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', 'http://127.0.0.1')
  const pathname = url.pathname

  if (pathname === '/api/auth/session' && req.method === 'GET') {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({
      accessToken: 'dot-test-bearer-token',
      user: { id: 'user-dot-01', email: 'dot-tester@example.com' },
      account: { id: 'acct-dot-1' },
    }))
    return
  }

  if (pathname === '/backend-api/tbo/primary' && req.method === 'GET') {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({
      selection: {
        messaging_room_id: dotState.roomId,
        name: 'Primary Dot',
      },
    }))
    return
  }

  if (pathname === `/backend-api/messaging/rooms/${dotState.roomId}/messages` && req.method === 'GET') {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ items: dotState.messages }))
    return
  }

  if (pathname === `/backend-api/messaging/rooms/${dotState.roomId}/files` && req.method === 'POST') {
    const ctype = String(req.headers['content-type'] || '')
    if (!ctype.startsWith('multipart/form-data')) {
      res.writeHead(400, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ detail: 'Expected multipart/form-data' }))
      return
    }
    const chunks = []
    for await (const c of req) chunks.push(c)
    const raw = Buffer.concat(chunks)
    dotState.lastUploadContentType = ctype
    dotState.lastUploadBody = raw
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ id: 'CalpicoFile_test_01', file_id: 'CalpicoFile_test_01', status: 'UPLOADED' }))
    return
  }

  if (pathname === `/backend-api/messaging/rooms/${dotState.roomId}/messages` && req.method === 'POST') {
    const body = await readJsonBody(req)
    dotState.lastSentBody = body
    if (!body.request_id) {
      dotState.missingRequestIdStatus = 422
      res.writeHead(422, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ detail: 'request_id is required' }))
      return
    }
    const userMsgId = `dot-msg-u-${Date.now()}`
    const text = String(body?.content?.text || '')
    dotState.messages.push({
      id: userMsgId,
      account_user_id: 'user-dot-01',
      created_at: new Date().toISOString(),
      request_id: body.request_id,
      content: { text },
    })
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ id: userMsgId }))

    // Push live WS typing heartbeat + Dot reply
    const replyMsg = {
      id: `dot-msg-a-${Date.now()}`,
      account_user_id: 'calpico-member-dot-1',
      created_at: new Date().toISOString(),
      request_id: body.request_id,
      author_name: 'Dot',
      content: { text: `Dot 回复「${text}」：红黑树通过颜色规则保持近似平衡，插入删除旋转更少。` },
    }
    setTimeout(() => {
      for (const ws of dotState.wsSockets) {
        if (ws.readyState === 1) {
          ws.send(JSON.stringify({
            type: 'message',
            payload: {
              type: 'calpico-is-responding-heartbeat',
              payload: { room_id: dotState.roomId, typing: true },
            },
          }))
        }
      }
    }, 30)
    setTimeout(() => {
      dotState.messages.push(replyMsg)
      for (const ws of dotState.wsSockets) {
        if (ws.readyState === 1) {
          ws.send(JSON.stringify({
            type: 'message',
            payload: {
              type: 'calpico-message-add',
              payload: { room_id: dotState.roomId, message: replyMsg },
            },
          }))
        }
      }
    }, 80)
    return
  }

  if (pathname === '/backend-api/celsius/ws/user' && req.method === 'GET') {
    const port = dotServer.address().port
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ websocket_url: `ws://127.0.0.1:${port}/celsius-ws` }))
    return
  }

  res.writeHead(404, { 'content-type': 'application/json' })
  res.end(JSON.stringify({ error: `Unhandled Dot route: ${req.method} ${pathname}` }))
})

const dotWss = new WebSocketServer({ server: dotServer, path: '/celsius-ws' })
dotWss.on('connection', (ws) => {
  dotState.wsConnections += 1
  dotState.wsSockets.add(ws)
  ws.on('message', (raw) => {
    try {
      const cmds = JSON.parse(String(raw))
      const list = Array.isArray(cmds) ? cmds : [cmds]
      for (const item of list) {
        const cmd = item?.command || item
        if (cmd?.type === 'subscribe' && cmd?.topic_id) {
          dotState.subscribedTopics.add(cmd.topic_id)
        }
      }
    } catch {
      // ignore
    }
  })
  ws.on('close', () => dotState.wsSockets.delete(ws))
})

await new Promise((resolve) => dotServer.listen(0, '127.0.0.1', resolve))
const dotPort = dotServer.address().port
const dotOrigin = `http://127.0.0.1:${dotPort}`

// =============================================================================
// 2. Grok Bot Local Connect RPC Server
// =============================================================================
let grokSeq = 10
const grokState = {
  agentId: 'grok-agent-101',
  secondAgentId: 'grok-agent-102',
  roomId: 'grok-room-999',
  triggerCursorTooOldOnce: false,
  watchConnections: 0,
  watchers: new Set(),
  interruptCalls: [],
  agents: [
    {
      agentId: 'grok-agent-101',
      name: 'Grok Researcher',
      title: 'Algorithms Lead',
      description: 'Algorithm assistant',
      avatarShape: 'star',
      avatarColor: 'blue',
      kind: 'GROK_BOT_AGENT_KIND_AGENT',
      viewerIsOwner: true,
      viewerCanManage: true,
      updatedAtMs: Date.now(),
    },
    {
      agentId: 'grok-agent-102',
      name: 'Grok Reviewer',
      title: 'Code & Systems',
      description: 'Reviews architecture and code',
      avatarShape: 'flower',
      avatarColor: 'magenta',
      kind: 'GROK_BOT_AGENT_KIND_AGENT',
      viewerIsOwner: true,
      viewerCanManage: true,
      updatedAtMs: Date.now(),
    },
    {
      agentId: 'grok-room-999',
      name: 'Algorithms Squad',
      description: 'Research & Review Room',
      kind: 'GROK_BOT_AGENT_KIND_ROOM',
      memberAgentIds: ['grok-agent-101', 'grok-agent-102'],
      viewerIsOwner: true,
      viewerCanManage: true,
      updatedAtMs: Date.now(),
    },
  ],
  liveStatuses: {
    'grok-room-999': {
      isRunning: true,
      isComposingMessage: true,
      activeGroupMemberId: 'grok-agent-102',
      activity: { kind: 'thinking', detail: 'Analyzing red-black tree invariants' },
    },
  },
  roomEntries: [
    {
      seq: '1',
      updatedSeq: '1',
      entryId: 'gb-room-u-1',
      entryKind: 'message',
      body: b64Json({
        role: 'user',
        content: '大家一起讨论一下 B+ 树和 LSM-Tree 的权衡',
        requestId: 'req-room-1',
        timestampMs: 1730002000000,
      }),
    },
    {
      seq: '2',
      updatedSeq: '2',
      entryId: 'gb-room-a-1',
      entryKind: 'send-message',
      body: b64Json({
        requestId: 'req-room-1',
        timestampMs: 1730002002000,
        author: { id: 'grok-agent-101', name: 'Grok Researcher', kind: 'agent' },
        message: { content: 'B+ 树适合点查与范围扫描，读放大低。' },
      }),
    },
    {
      seq: '3',
      updatedSeq: '3',
      entryId: 'gb-room-a-2',
      entryKind: 'send-message',
      body: b64Json({
        requestId: 'req-room-1',
        timestampMs: 1730002004000,
        author: { id: 'grok-agent-102', name: 'Grok Reviewer', kind: 'agent' },
        message: { content: 'LSM-Tree 顺序写吞吐高，适合写密集场景。' },
      }),
    },
  ],
  entries: [
    {
      seq: '1',
      updatedSeq: '1',
      entryId: 'gb-u-1',
      entryKind: 'message',
      body: b64Json({
        role: 'user',
        content: '计算机科学的算法有哪些？',
        requestId: 'req-gb-1',
        timestampMs: 1730001000000,
      }),
    },
    {
      seq: '2',
      updatedSeq: '2',
      entryId: 'gb-chatter-1',
      entryKind: 'send-message',
      body: b64Json({
        toAgent: 'internal-helper-agent',
        requestId: 'req-gb-1',
        timestampMs: 1730001001000,
        message: { content: 'INTERNAL INTER-AGENT CHATTER MUST BE FILTERED' },
      }),
    },
    {
      seq: '3',
      updatedSeq: '3',
      entryId: 'gb-a-1',
      entryKind: 'send-message',
      body: b64Json({
        requestId: 'req-gb-1',
        timestampMs: 1730001002000,
        message: { content: '常见算法包括排序、图算法、动态规划与字符串匹配。' },
      }),
    },
  ],
}

const grokServer = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', 'http://127.0.0.1')
  const pathname = url.pathname

  if (pathname.endsWith('/ListGrokBotAgents') && req.method === 'POST') {
    assert.equal(req.headers['connect-protocol-version'], '1', 'Connect protocol header required')
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ agents: grokState.agents }))
    return
  }

  if (pathname.endsWith('/ListGrokBotAgentStatuses') && req.method === 'POST') {
    const body = await readJsonBody(req)
    const ids = Array.isArray(body.agentIds) ? body.agentIds : []
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({
      statuses: ids.map((id) => {
        const live = grokState.liveStatuses[id]
        return {
          agentId: id,
          isRunning: Boolean(live?.isRunning),
          live: live ? { agentId: id, ...live, updatedAtMs: Date.now() } : { agentId: id, isRunning: false },
        }
      }),
    }))
    return
  }

  if (pathname.endsWith('/CreateGrokBotAgent') && req.method === 'POST') {
    const body = await readJsonBody(req)
    const agentId = String(body.agentId || `grok-agent-${Date.now()}`)
    const created = {
      agentId,
      name: String(body.name || 'New Grok Bot'),
      title: String(body.title || ''),
      description: String(body.description || ''),
      avatarShape: String(body.avatarShape || 'cloud'),
      avatarColor: String(body.avatarColor || 'green'),
      kind: 'GROK_BOT_AGENT_KIND_AGENT',
      viewerIsOwner: true,
      viewerCanManage: true,
      updatedAtMs: Date.now(),
    }
    grokState.agents.push(created)
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ agent: created }))
    return
  }

  if (pathname.endsWith('/CreateGrokBotRoom') && req.method === 'POST') {
    const body = await readJsonBody(req)
    const agentId = String(body.agentId || `grok-room-${Date.now()}`)
    const created = {
      agentId,
      name: String(body.name || 'New Grok Room'),
      description: String(body.description || ''),
      kind: 'GROK_BOT_AGENT_KIND_ROOM',
      memberAgentIds: Array.isArray(body.memberAgentIds) ? body.memberAgentIds : [],
      viewerIsOwner: true,
      viewerCanManage: true,
      updatedAtMs: Date.now(),
    }
    grokState.agents.push(created)
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ agent: created }))
    return
  }

  if (pathname.endsWith('/SetGrokBotRoomMembers') && req.method === 'POST') {
    const body = await readJsonBody(req)
    const target = grokState.agents.find((a) => a.agentId === body.agentId)
    if (target) {
      target.memberAgentIds = Array.isArray(body.memberAgentIds) ? [...body.memberAgentIds] : []
      target.updatedAtMs = Date.now()
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ agent: target || {} }))
    return
  }

  if (pathname.endsWith('/UpdateGrokBotAgent') && req.method === 'POST') {
    const body = await readJsonBody(req)
    const targetId = body.id || body.agentId
    const target = grokState.agents.find((a) => a.agentId === targetId)
    if (target) {
      if (body.name !== undefined) target.name = body.name
      if (body.title !== undefined) target.title = body.title
      if (body.description !== undefined) target.description = body.description
      if (body.avatarShape !== undefined) target.avatarShape = body.avatarShape
      if (body.avatarColor !== undefined) target.avatarColor = body.avatarColor
      target.updatedAtMs = Date.now()
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ agent: target || {} }))
    return
  }

  if (pathname.endsWith('/InterruptGrokBotAgentRun') && req.method === 'POST') {
    const body = await readJsonBody(req)
    grokState.interruptCalls.push(body.agentId)
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ interrupted: true }))
    return
  }

  if (pathname.endsWith('/ListGrokBotTranscriptEntries') && req.method === 'POST') {
    const body = await readJsonBody(req)
    res.writeHead(200, { 'content-type': 'application/json' })
    const entries = body.agentId === grokState.roomId ? grokState.roomEntries : grokState.entries
    res.end(JSON.stringify({ entries }))
    return
  }

  if (pathname.endsWith('/SendGrokBotUserMessage') && req.method === 'POST') {
    const body = await readJsonBody(req)
    const reqId = `req-${body.messageId}`
    grokSeq += 1
    const userEntry = {
      seq: String(grokSeq),
      updatedSeq: String(grokSeq),
      entryId: `gb-u-${grokSeq}`,
      entryKind: 'message',
      body: b64Json({
        role: 'user',
        content: body.text,
        clientNonce: body.messageId,
        requestId: reqId,
        timestampMs: Date.now(),
      }),
    }
    grokState.entries.push(userEntry)

    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ dispatched: true }))

    // Stream two upsert deltas on the same entryId, split across raw TCP/HTTP chunks!
    const replyEntryId = `gb-a-${grokSeq}`
    const part1 = `Grok Bot 回复「${body.text}」：红黑树插入删除旋转次数少，`
    const part2 = `${part1}AVL树查找高度更低。`

    setTimeout(() => {
      grokSeq += 1
      const e1 = {
        seq: String(grokSeq),
        updatedSeq: String(grokSeq),
        entryId: replyEntryId,
        entryKind: 'send-message',
        body: b64Json({ requestId: reqId, timestampMs: Date.now(), message: { content: part1 } }),
      }
      grokState.entries.push(e1)
      const frame = encodeConnectFrame({ rows: { entries: [userEntry, e1] } }, 0x00)
      // Deliberately split frame in the middle of the 5-byte header + payload!
      const c1 = frame.subarray(0, 3)
      const c2 = frame.subarray(3, 17)
      const c3 = frame.subarray(17)
      for (const w of grokState.watchers) {
        if (!w.writableEnded) {
          w.write(c1)
          setTimeout(() => !w.writableEnded && w.write(c2), 10)
          setTimeout(() => !w.writableEnded && w.write(c3), 20)
        }
      }
    }, 40)

    setTimeout(() => {
      grokSeq += 1
      const e2 = {
        seq: String(grokSeq),
        updatedSeq: String(grokSeq),
        entryId: replyEntryId,
        entryKind: 'send-message',
        body: b64Json({ requestId: reqId, timestampMs: Date.now(), message: { content: part2 } }),
      }
      grokState.entries.push(e2)
      const frame = encodeConnectFrame({ rows: { entries: [e2] } }, 0x00)
      for (const w of grokState.watchers) {
        if (!w.writableEnded) w.write(frame)
      }
    }, 110)
    return
  }

  if (pathname.endsWith('/WatchGrokBotTranscripts') && req.method === 'POST') {
    grokState.watchConnections += 1
    const raw = await readRawBody(req)
    assert.ok(raw.length >= 5, 'WatchGrokBotTranscripts request must be 5-byte Connect framed')

    res.writeHead(200, {
      'content-type': 'application/connect+json',
      'cache-control': 'no-cache',
    })

    if (grokState.triggerCursorTooOldOnce) {
      grokState.triggerCursorTooOldOnce = false
      res.write(encodeConnectFrame({ cursorTooOld: { reason: 'compacted' } }, 0x00))
      res.write(encodeConnectFrame({}, 0x02))
      res.end()
      return
    }

    res.write(encodeConnectFrame({ connected: {} }, 0x00))
    grokState.watchers.add(res)
    req.on('close', () => grokState.watchers.delete(res))
    return
  }

  res.writeHead(404, { 'content-type': 'application/json' })
  res.end(JSON.stringify({ error: `Unhandled Grok Bot route: ${req.method} ${pathname}` }))
})

await new Promise((resolve) => grokServer.listen(0, '127.0.0.1', resolve))
const grokPort = grokServer.address().port
const grokRpcBase = `http://127.0.0.1:${grokPort}/aiserver.v1.GrokBotService`

// =============================================================================
// 3. Bundle Direct Transports & Core Daemon with esbuild
// =============================================================================
const buildTmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aexus-bots-proto-')))
const transportBundlePath = path.join(buildTmp, 'transports.cjs')
const daemonBundlePath = path.join(buildTmp, 'daemon.cjs')

await esbuild({
  stdin: {
    contents: `
      export { DotNativeTransport } from ${JSON.stringify(path.join(root, 'src/main/bot-bridge/dot-native.ts'))}
      export { GrokBotNativeTransport, ConnectFrameDecoder, encodeConnectEnvelope } from ${JSON.stringify(path.join(root, 'src/main/bot-bridge/grok-bot-native.ts'))}
    `,
    resolveDir: root,
    loader: 'ts',
  },
  outfile: transportBundlePath,
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node22',
  logLevel: 'silent',
})

await esbuild({
  entryPoints: [path.join(root, 'src/main/daemon.ts')],
  outfile: daemonBundlePath,
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node22',
  packages: 'external',
  define: { __AGENTS_PROJECT_ROOT__: 'undefined' },
  logLevel: 'silent',
})

const { DotNativeTransport, GrokBotNativeTransport, ConnectFrameDecoder, encodeConnectEnvelope } = require(transportBundlePath)

const until = async (fn, label, timeoutMs = 8000) => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const v = await fn()
    if (v) return v
    await new Promise((r) => setTimeout(r, 30))
  }
  throw new Error(`Timeout waiting for ${label}`)
}

let f = null
try {
  // ===========================================================================
  // PART A: Direct DotNativeTransport Protocol + WS Disconnect/Reconnect/catchUp
  // ===========================================================================
  const dotTransport = new DotNativeTransport({
    origin: dotOrigin,
    accessToken: 'dot-test-bearer-token',
    userId: 'user-dot-01',
    forceDirectNode: true,
  })
  const dotDir = await dotTransport.directory('dots')
  assert.equal(dotDir.length, 1)
  assert.equal(dotDir[0].messagingId, dotState.roomId)

  const dotBinding = {
    provider: 'dots',
    remoteId: dotState.roomId,
    nativeId: dotState.roomId,
    kind: 'private',
    browserUrl: `${dotOrigin}/dots/${dotState.roomId}`,
  }
  const dotHist = await dotTransport.history(dotBinding)
  assert.equal(dotHist.length, 2)
  assert.equal(dotHist[0].role, 'user')
  assert.equal(dotHist[1].role, 'assistant')

  // Verify POST without request_id is rejected by protocol server (422)
  const badRes = await fetch(`${dotOrigin}/backend-api/messaging/rooms/${dotState.roomId}/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ content: { text: 'missing request_id' } }),
  })
  assert.equal(badRes.status, 422)

  // Start Dot WS watch, verify topics, send message, receive heartbeat + message
  const dotStreamEvents = []
  const dotReceivedMsgs = []
  const stopDotWatch = await dotTransport.watch(dotBinding, {
    knownIds: new Set(dotHist.map((m) => m.id)),
    onStream: (ev) => dotStreamEvents.push(ev),
    onMessages: (msgs) => dotReceivedMsgs.push(...msgs),
  })
  await until(() => dotState.subscribedTopics.has('calpico-chatgpt-messaging'), 'calpico-chatgpt-messaging subscribe')
  await until(() => dotState.subscribedTopics.has(`calpico-room-live:${dotState.roomId}`), 'calpico-room-live subscribe')

  const sentDot = await dotTransport.send(dotBinding, '红黑树和AVL树的区别', 'req-dot-live-1', [])
  assert.equal(sentDot.accepted, true)
  await until(() => dotStreamEvents.some((e) => e.kind === 'thinking'), 'Dot thinking heartbeat')
  await until(() => dotReceivedMsgs.some((m) => m.text.includes('Dot 回复')), 'Dot WS message-add')

  // Upload & send multipart attachment -> CalpicoFile_... & { type: 'file', file_id }
  const dotSampleBuf = Buffer.from('dot-attachment-bytes')
  const dotUploadRef = await dotTransport.upload(dotBinding, {
    name: 'sample.txt',
    mimeType: 'text/plain',
    bytes: dotSampleBuf.length,
    read: async (offset, length) => dotSampleBuf.subarray(offset, offset + length),
  })
  assert.match(dotState.lastUploadContentType || '', /^multipart\/form-data; boundary=/)
  assert.ok(dotState.lastUploadBody?.includes(Buffer.from('name="file"; filename="sample.txt"')))
  assert.ok(dotState.lastUploadBody?.includes(Buffer.from('dot-attachment-bytes')))
  const sentDotAtt = await dotTransport.send(dotBinding, 'See attached', 'req-dot-att-1', [
    { path: dotUploadRef, name: 'sample.txt' },
  ])
  assert.equal(sentDotAtt.accepted, true)
  assert.deepEqual(dotState.lastSentBody?.content?.attachments, [
    { type: 'file', file_id: 'CalpicoFile_test_01' },
  ])
  pass('DotNativeTransport covers /tbo/primary, history, multipart room file upload, mandatory request_id, WS subscribe, heartbeat, and message-add')

  // Forced WS disconnect -> verify reconnect + catchUp() delivers missed message!
  const beforeConns = dotState.wsConnections
  const missedMsg = {
    id: 'dot-msg-missed-after-drop',
    account_user_id: 'calpico-member-dot-1',
    created_at: new Date().toISOString(),
    author_name: 'Dot',
    content: { text: '断线重连后通过 catchUp 补齐的消息' },
  }
  dotState.messages.push(missedMsg)
  for (const ws of dotState.wsSockets) ws.terminate()
  await until(() => dotState.wsConnections > beforeConns, 'Dot WS reconnect after forced drop')
  await until(() => dotReceivedMsgs.some((m) => m.id === 'dot-msg-missed-after-drop'), 'Dot catchUp() missed message')
  stopDotWatch()
  pass('DotNativeTransport recovers from forced WS disconnect with reconnect and catchUp()')

  // ===========================================================================
  // PART B: Direct GrokBotNativeTransport Protocol + Split Connect Frames + cursorTooOld
  // ===========================================================================
  // Verify ConnectFrameDecoder handles byte-by-byte split frames
  const decoder = new ConnectFrameDecoder()
  const encoded = encodeConnectEnvelope({ hello: 'split-test' }, 0x00)
  let decodedFrames = []
  for (let i = 0; i < encoded.length; i++) {
    decodedFrames.push(...decoder.push(encoded.subarray(i, i + 1)))
  }
  assert.equal(decodedFrames.length, 1)
  assert.equal(decodedFrames[0].json.hello, 'split-test')

  const grokTransport = new GrokBotNativeTransport({
    rpcBase: grokRpcBase,
    accessToken: 'grok-test-bearer-token',
    forceDirectNode: true,
  })
  const grokDir = await grokTransport.directory('grok', { fresh: true })
  assert.equal(grokDir.length, 3, 'Directory must include both private Grok bots AND Grok rooms/groups')
  const dirBot1 = grokDir.find((x) => x.nativeId === grokState.agentId)
  const dirRoom = grokDir.find((x) => x.nativeId === grokState.roomId)
  assert.ok(dirBot1 && dirBot1.kind === 'private', 'Private Grok bot included')
  assert.equal(dirBot1.grokShape, 'star')
  assert.equal(dirBot1.grokColor, 'blue')
  assert.equal(dirBot1.title, 'Algorithms Lead')
  assert.ok(dirRoom && dirRoom.kind === 'group', 'Grok Room/Group included with kind="group"')
  assert.deepEqual(dirRoom.members, ['grok-agent-101', 'grok-agent-102'])

  // Statuses RPC returns live activeGroupMemberId & running state
  const liveStatuses = await grokTransport.statuses('grok', [grokState.roomId])
  assert.equal(liveStatuses.length, 1)
  assert.equal(liveStatuses[0].isRunning, true)
  assert.equal(liveStatuses[0].activeGroupMemberId, 'grok-agent-102')

  const grokBinding = {
    provider: 'grok',
    remoteId: grokState.agentId,
    nativeId: grokState.agentId,
    kind: 'private',
    browserUrl: `https://grok.com/?agent=${grokState.agentId}`,
  }
  const grokHist = await grokTransport.history(grokBinding)
  assert.equal(grokHist.length, 2, 'Inter-agent toAgent chatter must be filtered out')
  assert.ok(!grokHist.some((m) => m.text.includes('INTERNAL INTER-AGENT')))

  // Group history preserves per-member authorAgentId + authorName!
  const grokRoomBinding = {
    provider: 'grok',
    remoteId: grokState.roomId,
    nativeId: grokState.roomId,
    kind: 'group',
    participantIds: ['grok-agent-101', 'grok-agent-102'],
    browserUrl: `https://grok.com/?agent=${grokState.roomId}`,
  }
  const roomHist = await grokTransport.history(grokRoomBinding)
  assert.equal(roomHist.length, 3)
  assert.equal(roomHist[1].authorAgentId, 'grok-agent-101')
  assert.equal(roomHist[1].authorName, 'Grok Researcher')
  assert.equal(roomHist[2].authorAgentId, 'grok-agent-102')
  assert.equal(roomHist[2].authorName, 'Grok Reviewer')

  // Group composer @ mentions list member Grok Bots first + dynamic binding connectors!
  const grokRoomBindingWithConnectors = { ...grokRoomBinding, connectors: ['work-mac', 'gpu-node'] }
  const groupChoices = await grokTransport.composerOptions(grokRoomBindingWithConnectors, '@', '')
  assert.ok(groupChoices.some((c) => c.label === 'Grok Researcher'), 'Group @ options include member Grok Researcher')
  assert.ok(groupChoices.some((c) => c.label === 'Grok Reviewer'), 'Group @ options include member Grok Reviewer')
  assert.ok(groupChoices.some((c) => c.label === 'work-mac'))
  assert.ok(groupChoices.some((c) => c.label === 'gpu-node'))

  // Composer options for private bot expose binding.connectors without hardcoded hostnames
  const grokChoices = await grokTransport.composerOptions({ ...grokBinding, connectors: ['work-mac', 'gpu-node'] }, '@', '')
  assert.ok(grokChoices.some((c) => c.label === 'work-mac'))
  assert.ok(grokChoices.some((c) => c.label === 'gpu-node'))
  assert.equal((await grokTransport.composerOptions(grokBinding, '@', '')).length, 0)

  // Create a native Grok Group via CreateGrokBotRoom + update members + configure bot avatar/title
  const createdRoom = await grokTransport.create('grok', {
    kind: 'group',
    name: 'Distributed Systems Group',
    description: 'Consensus & Raft',
    members: ['grok-agent-101', 'grok-agent-102'],
    requestId: 'grok-room-created-1',
  })
  assert.equal(createdRoom.kind, 'group')
  assert.equal(createdRoom.nativeId, 'grok-room-created-1')
  assert.deepEqual(createdRoom.members, ['grok-agent-101', 'grok-agent-102'])
  await grokTransport.setMembers(
    { provider: 'grok', remoteId: 'grok-room-created-1', nativeId: 'grok-room-created-1', kind: 'group', browserUrl: 'https://grok.com/?agent=grok-room-created-1' },
    ['grok-agent-101'],
  )
  const updatedDir = await grokTransport.directory('grok', { fresh: true })
  assert.deepEqual(updatedDir.find((x) => x.nativeId === 'grok-room-created-1')?.members, ['grok-agent-101'])
  await grokTransport.configure(grokBinding, {
    title: 'Principal Algorithms Lead',
    grokShape: 'diamond',
    grokColor: 'purple',
  })
  const afterCfg = await grokTransport.directory('grok', { fresh: true })
  assert.equal(afterCfg.find((x) => x.nativeId === grokState.agentId)?.grokShape, 'diamond')
  assert.equal(afterCfg.find((x) => x.nativeId === grokState.agentId)?.grokColor, 'purple')
  assert.equal(afterCfg.find((x) => x.nativeId === grokState.agentId)?.title, 'Principal Algorithms Lead')

  // Watch with cursorTooOld recovery + split-chunk Connect envelopes + upsert deltas
  grokState.triggerCursorTooOldOnce = true
  const grokStreamEvents = []
  const grokReceivedMsgs = []
  const stopGrokWatch = await grokTransport.watch(grokBinding, {
    onStream: (ev) => grokStreamEvents.push(ev),
    onMessages: (msgs) => grokReceivedMsgs.push(...msgs),
  })
  await until(() => grokState.watchConnections >= 2 && grokState.watchers.size >= 1, 'Grok Bot cursorTooOld recovery & reconnect')
  const sentGrok = await grokTransport.send(grokBinding, '红黑树和AVL树的区别', 'req-gb-live-1', [])
  assert.equal(sentGrok.accepted, true)
  await until(() => grokReceivedMsgs.some((m) => m.text.includes('AVL树查找高度更低')), 'Grok Bot split-chunk upsert final delta')
  assert.ok(grokStreamEvents.some((e) => e.kind === 'delta'), 'Grok Bot emitted delta stream events')
  stopGrokWatch()
  pass('GrokBotNativeTransport covers bots+rooms directory, avatars, CreateGrokBotRoom, SetGrokBotRoomMembers, UpdateGrokBotAgent, statuses, group authorship, @mentions, cursorTooOld, and split envelopes')

  // ===========================================================================
  // PART C: End-to-End Core + CLI (`bot.sync`, `bot.catalog`, `bot.native-create`, `bot.group-create`, `bot.stop`, `bot.follow`)
  // ===========================================================================
  f = await fixtureCore(
    {
      AEXUS_BOT_CHATS_EXT_PORT: '0',
      AEXUS_BOT_DOT_ORIGIN: dotOrigin,
      AEXUS_BOT_DOT_TOKEN: 'dot-test-bearer-token',
      AEXUS_BOT_GROK_RPC_BASE: grokRpcBase,
      AEXUS_BOT_GROK_TOKEN: 'grok-test-bearer-token',
      NODE_PATH: path.join(root, 'node_modules'),
    },
    daemonBundlePath,
  )

  await f.cli('bot', 'sync')
  const syncedBots = await f.cli('bot', 'list')
  const dotBot = syncedBots.find((b) => b.bot.provider === 'dots')
  const grokBot = syncedBots.find((b) => b.bot.provider === 'grok' && b.bot.nativeId === grokState.agentId)
  const grokGroup = syncedBots.find((b) => b.bot.provider === 'grok' && b.bot.nativeId === grokState.roomId)
  assert.ok(dotBot && grokBot && grokGroup, 'Dot Bot, Grok Bot, AND Grok Group all synced via native transports')
  assert.equal(grokBot.bot.grokShape, 'diamond')
  assert.equal(grokBot.bot.grokColor, 'purple')
  assert.equal(grokGroup.bot.kind, 'group')
  assert.deepEqual(grokGroup.bot.participantIds, ['grok-agent-101', 'grok-agent-102'])

  // Verify bot.catalog exposes bots + groups with full management actions
  const catalog = await f.cli('bot', 'catalog')
  assert.ok(catalog.totals.groups >= 2, 'Catalog includes Grok groups')
  const catRoom = catalog.items.find((i) => i.nativeId === grokState.roomId)
  assert.ok(catRoom && catRoom.actions.includes('members') && catRoom.actions.includes('configure'), 'Native Grok room supports members & configure actions')

  // Verify bot.stop triggers InterruptGrokBotAgentRun
  const stopRes = await f.cli('bot', 'stop', grokGroup.id)
  assert.equal(stopRes.stopped, true)
  assert.ok(grokState.interruptCalls.includes(grokState.roomId), 'bot.stop called InterruptGrokBotAgentRun')

  // Verify bot.group-create accepts native agentIds and creates + connects a new Grok Group
  const cliCreatedGroup = await f.cli(
    'bot',
    'group-create',
    '--name',
    'CLI Test Squad',
    '--members',
    JSON.stringify(['grok-agent-101', 'grok-agent-102']),
    '--client-request-id',
    '11111111-2222-4333-8444-555555555555',
  )
  assert.equal(cliCreatedGroup.bot.kind, 'group')
  assert.deepEqual(cliCreatedGroup.bot.participantIds, ['grok-agent-101', 'grok-agent-102'])

  const cliGrokOpts = await f.cli('bot', 'composer-options', grokGroup.id, '--trigger', '@')
  const optLabels = (cliGrokOpts.options ?? cliGrokOpts.choices ?? cliGrokOpts).map((o) => o.label)
  assert.ok(optLabels.includes('Grok Researcher') && optLabels.includes('Grok Reviewer'), `Expected group members in ${optLabels}`)
  pass('Core CLI bot.sync, bot.catalog, bot.group-create, bot.stop, and group @mentions work end-to-end')

  // Connect raw control socket for `bot.follow` to capture live `bot:stream` events while sending!
  const followBotStream = (botId) =>
    new Promise((resolve, reject) => {
      const token = fs.readFileSync(path.join(f.env.AEXUS_BOT_HOME, 'control.token'), 'utf8').trim()
      const sock = net.connect(controlEndpoint(f.env.AEXUS_BOT_HOME))
      sock.setEncoding('utf8')
      let buf = ''
      let initial = null
      const events = []
      const timer = setTimeout(() => {
        sock.end()
        resolve({ initial, events })
      }, 2000)
      sock.on('connect', () => {
        sock.write(JSON.stringify({ auth: token, cmd: 'bot.follow', args: { id: botId } }) + '\n')
      })
      sock.on('data', (chunk) => {
        buf += chunk
        const lines = buf.split('\n')
        buf = lines.pop() ?? ''
        for (const line of lines) {
          if (!line.trim()) continue
          const msg = JSON.parse(line)
          if (!initial) initial = msg
          else if (msg.type === 'event' && msg.channel === 'bot:stream') {
            events.push(msg.payload)
            if (msg.payload?.kind === 'message' && String(msg.payload?.text || '').includes('AVL树查找高度更低')) {
              clearTimeout(timer)
              sock.end()
              resolve({ initial, events })
            }
          }
        }
      })
      sock.on('error', (err) => {
        clearTimeout(timer)
        reject(err)
      })
    })

  const followPromise = followBotStream(grokBot.id)
  await new Promise((r) => setTimeout(r, 150))
  await f.cli('direct', 'send', '--employee', grokBot.directEmployeeId || grokBot.id, '--text', '红黑树和AVL树的区别')
  const followRes = await followPromise
  assert.ok(followRes.initial?.ok, 'bot.follow attached cleanly')
  assert.ok(followRes.events.some((e) => e.kind === 'thinking' || e.kind === 'delta' || e.kind === 'message'), 'bot:stream events delivered via bot.follow')
  pass('Core direct.send + bot.follow streams live bot:stream events end-to-end')

  console.log(`\nALL ${checks} CHECKS PASSED in test/bots-native-protocol-test.mjs`)
} finally {
  if (f) await f.close()
  for (const w of grokState.watchers) {
    try { w.end() } catch {}
  }
  for (const ws of dotState.wsSockets) {
    try { ws.terminate() } catch {}
  }
  dotWss.close()
  dotServer.close()
  grokServer.close()
  fs.rmSync(buildTmp, { recursive: true, force: true })
}
