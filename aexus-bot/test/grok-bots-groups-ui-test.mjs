import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import http from 'node:http'
import path from 'node:path'
import { expect } from '@playwright/test'
import { E2EChatsHarness } from './e2e-chats/fixtures/e2e-chats-harness.mjs'

const SCREENSHOT_DIR = process.env.AEXUS_GROK_UI_SCREENSHOT_DIR || ''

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

async function maybeShot(page, name) {
  if (!SCREENSHOT_DIR) return
  await fs.mkdir(SCREENSHOT_DIR, { recursive: true })
  await page.screenshot({ path: path.join(SCREENSHOT_DIR, name) })
  console.log(`CAPTURED ${name}`)
}

// =============================================================================
// Local Official-Protocol GrokBotService Connect RPC Server
// =============================================================================
let seqCounter = 100
const rpcLog = []
const watchersByAgent = new Map() // agentId -> Set<res>

const mockState = {
  agents: [
    {
      agentId: 'grok-archer',
      name: 'Archer',
      title: '算法架构师',
      description: '专注数据结构、分布式共识与高性能算法设计。',
      avatarShape: 'star',
      avatarColor: 'blue',
      kind: 'GROK_BOT_AGENT_KIND_AGENT',
      viewerIsOwner: true,
      viewerCanManage: true,
      updatedAtMs: Date.now() - 40_000,
    },
    {
      agentId: 'grok-king',
      name: 'King',
      title: '代码审查专家',
      description: '严苛审查并发安全、协议边界与工程可维护性。',
      avatarShape: 'flower',
      avatarColor: 'magenta',
      kind: 'GROK_BOT_AGENT_KIND_AGENT',
      viewerIsOwner: true,
      viewerCanManage: true,
      updatedAtMs: Date.now() - 35_000,
    },
    {
      agentId: 'grok-nova',
      name: 'Nova',
      title: '系统优化助手',
      description: '擅长网络协议调优、前端动画渲染和性能 profiling。',
      avatarShape: 'cloud',
      avatarColor: 'green',
      kind: 'GROK_BOT_AGENT_KIND_AGENT',
      viewerIsOwner: true,
      viewerCanManage: true,
      updatedAtMs: Date.now() - 30_000,
    },
    {
      agentId: 'grok-sage',
      name: 'Sage',
      title: '论文研读顾问',
      description: '追踪前沿系统论文，提炼实验结论与复现路线。',
      avatarShape: 'heart',
      avatarColor: 'orange',
      kind: 'GROK_BOT_AGENT_KIND_AGENT',
      viewerIsOwner: true,
      viewerCanManage: true,
      updatedAtMs: Date.now() - 25_000,
    },
    {
      agentId: 'room-duo',
      name: '算法双人组',
      description: 'Archer 与 King 的双人高频讨论群。',
      kind: 'GROK_BOT_AGENT_KIND_ROOM',
      memberAgentIds: ['grok-archer', 'grok-king'],
      viewerIsOwner: true,
      viewerCanManage: true,
      updatedAtMs: Date.now() - 20_000,
    },
    {
      agentId: 'room-trio',
      name: '科研攻坚小组',
      description: '三位 Grok Bot 实时协同推演协议与动画细节。',
      kind: 'GROK_BOT_AGENT_KIND_ROOM',
      memberAgentIds: ['grok-archer', 'grok-king', 'grok-nova'],
      viewerIsOwner: true,
      viewerCanManage: true,
      updatedAtMs: Date.now() - 10_000,
    },
    {
      agentId: 'room-quad',
      name: '全员评审大会',
      description: '四位 Grok Bot 全员出动的架构评审群。',
      kind: 'GROK_BOT_AGENT_KIND_ROOM',
      memberAgentIds: ['grok-archer', 'grok-king', 'grok-nova', 'grok-sage'],
      viewerIsOwner: true,
      viewerCanManage: true,
      updatedAtMs: Date.now() - 5_000,
    },
  ],
  liveStatuses: {
    'room-trio': {
      isRunning: true,
      isComposingMessage: true,
      activeGroupMemberId: 'grok-king',
      activity: { kind: 'thinking', detail: 'King 正在检查群聊协议同步边界' },
    },
  },
  entriesByAgent: {
    'room-trio': [
      {
        seq: '1',
        updatedSeq: '1',
        entryId: 'trio-u-1',
        entryKind: 'message',
        body: b64Json({
          role: 'user',
          content: '各位评审一下：Aexus Bot 实时同步 Grok Bots 和群组时，最关键的体验细节是什么？',
          requestId: 'req-trio-1',
          timestampMs: Date.now() - 180_000,
        }),
      },
      {
        seq: '2',
        updatedSeq: '2',
        entryId: 'trio-a-1',
        entryKind: 'send-message',
        body: b64Json({
          requestId: 'req-trio-1',
          timestampMs: Date.now() - 160_000,
          author: { id: 'grok-archer', name: 'Archer', kind: 'agent' },
          message: {
            content:
              '最重要的是 **目录 + 成员 + 转录流三线实时同步**：`ListGrokBotAgents` 不能过滤掉 `GROK_BOT_AGENT_KIND_ROOM`，群聊里每条消息要保留 `author.id`，才能精确对应发言成员的官方头像。',
          },
        }),
      },
      {
        seq: '3',
        updatedSeq: '3',
        entryId: 'trio-a-2',
        entryKind: 'send-message',
        body: b64Json({
          requestId: 'req-trio-1',
          timestampMs: Date.now() - 140_000,
          author: { id: 'grok-king', name: 'King', kind: 'agent' },
          message: {
            content:
              '补充一点：新建群组必须直接走 `CreateGrokBotRoom`，创建完立刻自动连接并打开群聊，而且群头像要和官方一样做成 **重叠挖空拼贴（2人 2/3 对角、3人 5/9 三角、4人 2×2）**，不能用普通小方格凑数。',
          },
        }),
      },
      {
        seq: '4',
        updatedSeq: '4',
        entryId: 'trio-a-3',
        entryKind: 'send-message',
        body: b64Json({
          requestId: 'req-trio-1',
          timestampMs: Date.now() - 120_000,
          author: { id: 'grok-nova', name: 'Nova', kind: 'agent' },
          message: {
            content:
              '还有动画！官方 `grok-native.js` 自带眨眼、眼神跟随鼠标、点击旋转和思考态物理形变，必须保持 `isPlaying: true`，并在 `activeGroupMemberId` 发言时只高亮/驱动正在说话的那位成员动画！',
          },
        }),
      },
    ],
  },
}

const grokServer = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', 'http://127.0.0.1')
  const methodName = url.pathname.split('/').pop() || ''

  if (methodName === 'ListGrokBotAgents' && req.method === 'POST') {
    rpcLog.push({ method: methodName })
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ agents: mockState.agents }))
    return
  }

  if (methodName === 'ListGrokBotAgentStatuses' && req.method === 'POST') {
    const body = await readJsonBody(req)
    const ids = Array.isArray(body.agentIds) ? body.agentIds : []
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(
      JSON.stringify({
        statuses: ids.map((id) => {
          const live = mockState.liveStatuses[id]
          return {
            agentId: id,
            isRunning: Boolean(live?.isRunning),
            live: live
              ? { agentId: id, ...live, updatedAtMs: Date.now() }
              : { agentId: id, isRunning: false },
          }
        }),
      }),
    )
    return
  }

  if (methodName === 'ListGrokBotTranscriptEntries' && req.method === 'POST') {
    const body = await readJsonBody(req)
    const entries = mockState.entriesByAgent[body.agentId] || []
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ entries }))
    return
  }

  if (methodName === 'CreateGrokBotRoom' && req.method === 'POST') {
    const body = await readJsonBody(req)
    rpcLog.push({ method: methodName, body })
    const agentId = String(body.agentId || `room-created-${Date.now()}`)
    const created = {
      agentId,
      name: String(body.name || 'New Grok Room'),
      description: String(body.description || ''),
      kind: 'GROK_BOT_AGENT_KIND_ROOM',
      memberAgentIds: Array.isArray(body.memberAgentIds) ? [...body.memberAgentIds] : [],
      viewerIsOwner: true,
      viewerCanManage: true,
      updatedAtMs: Date.now(),
    }
    mockState.agents.push(created)
    mockState.entriesByAgent[agentId] = []
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ agent: created }))
    return
  }

  if (methodName === 'UpdateGrokBotAgent' && req.method === 'POST') {
    const body = await readJsonBody(req)
    rpcLog.push({ method: methodName, body })
    const targetId = body.id || body.agentId
    const target = mockState.agents.find((a) => a.agentId === targetId)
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

  if (methodName === 'SetGrokBotRoomMembers' && req.method === 'POST') {
    const body = await readJsonBody(req)
    rpcLog.push({ method: methodName, body })
    const target = mockState.agents.find((a) => a.agentId === body.agentId)
    if (target) {
      target.memberAgentIds = Array.isArray(body.memberAgentIds) ? [...body.memberAgentIds] : []
      target.updatedAtMs = Date.now()
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ agent: target || {} }))
    return
  }

  if (methodName === 'SendGrokBotUserMessage' && req.method === 'POST') {
    const body = await readJsonBody(req)
    rpcLog.push({ method: methodName, body })
    const agentId = body.agentId
    const reqId = `req-${body.messageId || Date.now()}`
    seqCounter += 1
    const userEntry = {
      seq: String(seqCounter),
      updatedSeq: String(seqCounter),
      entryId: `u-${seqCounter}`,
      entryKind: 'message',
      body: b64Json({
        role: 'user',
        content: body.text,
        clientNonce: body.messageId,
        requestId: reqId,
        timestampMs: Date.now(),
      }),
    }
    const list = (mockState.entriesByAgent[agentId] ||= [])
    list.push(userEntry)
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ dispatched: true }))

    // Stream live group reply authored by Nova (cloud/green)
    const replyEntryId = `a-${seqCounter}`
    const part1 = '收到！Nova 正在实时验证群组成员头像与物理动画帧率，'
    const part2 = `${part1}已确认 25 种官方形状、11 种官方配色与群组挖空拼贴 1:1 就绪。`
    setTimeout(() => {
      seqCounter += 1
      const e1 = {
        seq: String(seqCounter),
        updatedSeq: String(seqCounter),
        entryId: replyEntryId,
        entryKind: 'send-message',
        body: b64Json({
          requestId: reqId,
          timestampMs: Date.now(),
          author: { id: 'grok-nova', name: 'Nova', kind: 'agent' },
          message: { content: part1 },
        }),
      }
      list.push(e1)
      const frame = encodeConnectFrame({ rows: { entries: [userEntry, e1] } }, 0x00)
      for (const w of watchersByAgent.get(agentId) || []) {
        if (!w.writableEnded) w.write(frame)
      }
    }, 120)

    setTimeout(() => {
      seqCounter += 1
      const e2 = {
        seq: String(seqCounter),
        updatedSeq: String(seqCounter),
        entryId: replyEntryId,
        entryKind: 'send-message',
        body: b64Json({
          requestId: reqId,
          timestampMs: Date.now(),
          author: { id: 'grok-nova', name: 'Nova', kind: 'agent' },
          message: { content: part2 },
        }),
      }
      list.push(e2)
      const frame = encodeConnectFrame({ rows: { entries: [e2] } }, 0x00)
      for (const w of watchersByAgent.get(agentId) || []) {
        if (!w.writableEnded) w.write(frame)
      }
    }, 320)
    return
  }

  if (methodName === 'WatchGrokBotTranscripts' && req.method === 'POST') {
    const raw = await readRawBody(req)
    let agentId = ''
    try {
      const len = raw.readUInt32BE(1)
      const parsed = JSON.parse(raw.subarray(5, 5 + len).toString('utf8'))
      agentId = String(parsed.agentId || parsed.cursors?.[0]?.agentId || '')
    } catch {}
    res.writeHead(200, {
      'content-type': 'application/connect+json',
      'cache-control': 'no-cache',
    })
    res.write(encodeConnectFrame({ connected: {} }, 0x00))
    if (agentId) {
      let set = watchersByAgent.get(agentId)
      if (!set) {
        set = new Set()
        watchersByAgent.set(agentId, set)
      }
      set.add(res)
      req.on('close', () => set.delete(res))
    }
    return
  }

  if (methodName === 'InterruptGrokBotAgentRun' && req.method === 'POST') {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ interrupted: true }))
    return
  }

  res.writeHead(404, { 'content-type': 'application/json' })
  res.end(JSON.stringify({ error: `Unhandled RPC ${methodName}` }))
})

await new Promise((resolve) => grokServer.listen(0, '127.0.0.1', resolve))
const grokPort = grokServer.address().port
const grokRpcBase = `http://127.0.0.1:${grokPort}/aiserver.v1.GrokBotService`

const harness = new E2EChatsHarness()

try {
  await harness.start({
    withExt: false,
    withBots: false,
    envOverrides: {
      AEXUS_BOT_GROK_RPC_BASE: grokRpcBase,
      AEXUS_BOT_GROK_TOKEN: 'grok-ui-verify-token',
    },
  })

  const { page } = await harness.launchElectron({
    width: 1480,
    height: 980,
    extraEnv: {
      AEXUS_BOT_GROK_RPC_BASE: grokRpcBase,
      AEXUS_BOT_GROK_TOKEN: 'grok-ui-verify-token',
    },
  })

  // Navigate to Chats -> Cloud Bots (`dot-grok`)
  await harness.openNavView(page, 'chats')
  await harness.switchChatsSubpage(page, 'dot-grok')

  // -------------------------------------------------------------------------
  // CHECK 1: Automatic Real-Time Background Sync (NO manual sync click!)
  // -------------------------------------------------------------------------
  await expect(page.locator('.dot-grok-contacts .message-contact strong', { hasText: 'Archer' })).toBeVisible({ timeout: 12_000 })
  await expect(page.locator('.dot-grok-contacts .message-contact strong', { hasText: 'King' })).toBeVisible({ timeout: 8_000 })
  await expect(page.locator('.dot-grok-contacts .message-contact strong', { hasText: 'Nova' })).toBeVisible({ timeout: 8_000 })
  await expect(page.locator('.dot-grok-contacts .message-contact strong', { hasText: 'Sage' })).toBeVisible({ timeout: 8_000 })
  await expect(page.locator('.dot-grok-contacts .message-contact strong', { hasText: '算法双人组' })).toBeVisible({ timeout: 8_000 })
  await expect(page.locator('.dot-grok-contacts .message-contact strong', { hasText: '科研攻坚小组' })).toBeVisible({ timeout: 8_000 })
  await expect(page.locator('.dot-grok-contacts .message-contact strong', { hasText: '全员评审大会' })).toBeVisible({ timeout: 8_000 })
  console.log('PASS Check 1: Automatic background real-time sync discovered all 4 Grok Bots + all 3 Grok Groups')

  // Verify official shapes, colors, and 2/3/4 overlapping cutout clusters in sidebar!
  const sidebarAudit = await page.evaluate(() => {
    const avatars = [...document.querySelectorAll('.dot-grok-sidebar .grok-native-avatar')].map((el) => ({
      shape: el.getAttribute('data-grok-shape'),
      color: el.getAttribute('data-grok-color'),
      playing: el.getAttribute('data-grok-playing'),
      state: el.getAttribute('data-grok-state'),
    }))
    const clusters = [...document.querySelectorAll('.dot-grok-sidebar .native-bot-group-avatar.is-official-cluster')].map((el) => {
      const cells = [...el.querySelectorAll('.native-bot-group-cell')]
      const maskedCells = cells.filter((c) => {
        const st = getComputedStyle(c)
        return (st.maskImage && st.maskImage !== 'none') || (st.webkitMaskImage && st.webkitMaskImage !== 'none')
      }).length
      return {
        count: el.getAttribute('data-member-count'),
        maskedCells,
        cells: cells.length,
      }
    })
    return { avatars, clusters }
  })
  assert.ok(sidebarAudit.avatars.some((a) => a.shape === 'star' && a.color === 'blue' && a.playing === 'true'), `Expected star/blue playing avatar: ${JSON.stringify(sidebarAudit.avatars)}`)
  assert.ok(sidebarAudit.avatars.some((a) => a.shape === 'flower' && a.color === 'magenta'), 'Expected flower/magenta avatar')
  assert.ok(sidebarAudit.avatars.some((a) => a.shape === 'cloud' && a.color === 'green'), 'Expected cloud/green avatar')
  assert.ok(sidebarAudit.avatars.some((a) => a.shape === 'heart' && a.color === 'orange'), 'Expected heart/orange avatar')
  assert.ok(sidebarAudit.clusters.some((c) => c.count === '2' && c.maskedCells >= 1 && c.cells === 2), `Expected 2-member cutout cluster: ${JSON.stringify(sidebarAudit.clusters)}`)
  assert.ok(sidebarAudit.clusters.some((c) => c.count === '3' && c.maskedCells >= 1 && c.cells === 3), `Expected 3-member cutout cluster: ${JSON.stringify(sidebarAudit.clusters)}`)
  assert.ok(sidebarAudit.clusters.some((c) => c.count === '4' && c.maskedCells >= 1 && c.cells === 4), `Expected 4-member cutout cluster: ${JSON.stringify(sidebarAudit.clusters)}`)
  console.log('PASS Check 1b: Official Grok shapes, colors, live playback, and 2/3/4-member SVG cutout clusters verified')

  // -------------------------------------------------------------------------
  // CHECK 2: Open 3-member Grok Group (`科研攻坚小组`) + Live Animation Frame Check
  // -------------------------------------------------------------------------
  await page.locator('.dot-grok-contacts .message-contact', { hasText: '科研攻坚小组' }).click()
  const transcript = page.locator('.dot-grok-stage .group-transcript')
  await expect(transcript.getByText('最重要的是')).toBeVisible({ timeout: 10_000 })
  await expect(transcript.getByText('重叠挖空拼贴')).toBeVisible({ timeout: 8_000 })
  await expect(transcript.getByText('物理形变')).toBeVisible({ timeout: 8_000 })

  // Verify header cluster + per-member avatars in transcript!
  const groupAudit = await page.evaluate(() => {
    const headerCluster = document.querySelector('.dot-grok-stage .message-thread-header .native-bot-group-avatar.is-official-cluster')
    const headerCells = headerCluster ? [...headerCluster.querySelectorAll('.native-bot-group-cell')] : []
    const headerMasks = headerCells.filter((c) => {
      const st = getComputedStyle(c)
      return (st.maskImage && st.maskImage !== 'none') || (st.webkitMaskImage && st.webkitMaskImage !== 'none')
    }).length
    const msgAvatars = [...document.querySelectorAll('.dot-grok-stage .group-transcript .grok-native-avatar')].map((el) => ({
      shape: el.getAttribute('data-grok-shape'),
      color: el.getAttribute('data-grok-color'),
      playing: el.getAttribute('data-grok-playing'),
    }))
    return {
      headerCount: headerCluster?.getAttribute('data-member-count'),
      headerMasks,
      msgAvatars,
    }
  })
  assert.equal(groupAudit.headerCount, '3', 'Header renders 3-member overlapping cluster')
  assert.ok(groupAudit.headerMasks >= 1, 'Header cluster uses official SVG cutout masks')
  assert.ok(groupAudit.msgAvatars.some((a) => a.shape === 'star' && a.color === 'blue'), `Expected Archer star/blue avatar on message: ${JSON.stringify(groupAudit.msgAvatars)}`)
  assert.ok(groupAudit.msgAvatars.some((a) => a.shape === 'flower' && a.color === 'magenta'), 'Expected King flower/magenta avatar on message')
  assert.ok(groupAudit.msgAvatars.some((a) => a.shape === 'cloud' && a.color === 'green'), 'Expected Nova cloud/green avatar on message')

  // Prove official Grok avatar SVG ACTUALLY ANIMATES live frame-by-frame when window is visible!
  // In hidden test mode (`AEXUS_BOT_HIDDEN=1`), `data-window-hidden="true"` intentionally pauses rAF for 0% background CPU;
  // simulate a visible foreground window by clearing `data-window-hidden` (without showing any OS window!) and verify
  // `grok-native.js`'s MutationObserver wakes the animation loop and renders changing SVG frames!
  const headerAvatarCell = page.locator('.dot-grok-stage .message-thread-header .grok-native-avatar').first()
  const visBefore = await page.evaluate(() => ({
    docHidden: document.hidden,
    winHidden: document.documentElement.dataset.windowHidden,
  }))
  await page.evaluate(() => {
    delete document.documentElement.dataset.windowHidden
  })
  await page.waitForTimeout(80)
  const snapA = await page.evaluate(() => {
    const svgs = [...document.querySelectorAll('.grok-native-avatar svg')]
    return svgs.slice(0, 8).map((s) => s.innerHTML)
  })
  await headerAvatarCell.click({ force: true })
  await page.waitForTimeout(420)
  const snapB = await page.evaluate(() => {
    const svgs = [...document.querySelectorAll('.grok-native-avatar svg')]
    return svgs.slice(0, 8).map((s) => s.innerHTML)
  })
  const changedCount = snapA.filter((html, i) => html !== snapB[i]).length
  assert.ok(
    changedCount >= 1,
    `Expected live Grok avatar SVG frames to animate over time! Changed=${changedCount}, visBefore=${JSON.stringify(visBefore)}`,
  )
  console.log(`PASS Check 2: Live official Grok SVG animation verified (${changedCount}/${snapA.length} avatars changed geometry in 420ms, visBefore=${JSON.stringify(visBefore)})`)

  // Verify single Grok Bots in sidebar are in `idle` state (showing real character face, NOT stuck as 3 thinking dots!)
  const singleSidebarStates = await page.evaluate(() =>
    [...document.querySelectorAll('.dot-grok-sidebar .message-contact:not(:has(.is-official-cluster)) .grok-native-avatar')].map((el) => ({
      shape: el.getAttribute('data-grok-shape'),
      color: el.getAttribute('data-grok-color'),
      state: el.getAttribute('data-native-state'),
    })),
  )
  assert.equal(singleSidebarStates.length, 4, `Expected 4 single Grok Bot avatars in sidebar: ${JSON.stringify(singleSidebarStates)}`)
  assert.ok(
    singleSidebarStates.every((s) => s.state === 'idle'),
    `Idle single Grok Bots must NOT be stuck in thinking dots! Got: ${JSON.stringify(singleSidebarStates)}`,
  )
  console.log('PASS Check 1c: All 4 single Grok Bots in sidebar render full character faces (state="idle", never stuck thinking)')

  // Send a live message inside the 3-member Grok Group and watch Nova stream a reply!
  const composer = page.locator('.dot-grok-stage textarea').first()
  await composer.click()
  await composer.fill('Nova 帮我确认一下群聊动画与拼贴头像是否就绪？')
  await page.keyboard.press('Enter')
  await expect(transcript.getByText('已确认 25 种官方形状')).toBeVisible({ timeout: 10_000 })
  await page.waitForTimeout(350)
  // Verify user message was NOT duplicated by the bidirectional WatchGrokBotTranscripts echo!
  const userMsgCount = await transcript.getByText('Nova 帮我确认一下群聊动画与拼贴头像是否就绪？').count()
  assert.equal(userMsgCount, 1, `Sent user message must appear exactly once, got ${userMsgCount}`)
  console.log('PASS Check 2a: Group live reply streamed from Nova with zero duplicate user echo')

  await maybeShot(page, 'grok-01-group-chat-light.png')

  // Test `@` member mention popup inside the Grok Group!
  await composer.click()
  await composer.fill('@')
  await page.waitForTimeout(600)
  const mentionPopup = page.locator('.group-mention-menu, .chat-composer-suggestions, [role="listbox"]').first()
  await expect(mentionPopup).toBeVisible({ timeout: 5_000 })
  const mentionText = await mentionPopup.innerText()
  assert.ok(mentionText.includes('Archer') && mentionText.includes('King') && mentionText.includes('Nova'), `Expected group member @mentions, got: ${mentionText}`)
  await maybeShot(page, 'grok-02-group-at-mention-light.png')
  console.log('PASS Check 2b: Group @ mention popup exposes member Grok Bots')
  await composer.fill('')
  await page.keyboard.press('Escape')

  // -------------------------------------------------------------------------
  // CHECK 3: Direct `+ 新建群组` Flow in Aexus Bot (1:1 Official Group Creation!)
  // -------------------------------------------------------------------------
  await page.locator('[data-bots-new-group="true"]').click()
  await expect(page.locator('[data-native-create-form="group"]')).toBeVisible({ timeout: 8_000 })
  await expect(page.locator('[data-grok-group-preview="true"]')).toBeVisible({ timeout: 5_000 })

  await page.locator('[data-native-create-form="group"] input[aria-label]').first().fill('前端视觉验收群')
  await page.locator('[data-native-create-form="group"] textarea').fill('实时同步、官方群头像与交互动画联合验收组')
  await page.locator('[data-member-checkbox="grok-archer"]').check()
  await page.locator('[data-member-checkbox="grok-nova"]').check()
  await page.locator('[data-member-checkbox="grok-sage"]').check()
  await expect(page.locator('[data-grok-group-preview="true"] .native-bot-group-avatar.is-official-cluster[data-member-count="3"]')).toBeVisible({ timeout: 5_000 })
  await page.locator('[data-grok-group-preview="true"]').scrollIntoViewIfNeeded()
  await page.waitForTimeout(250)
  await maybeShot(page, 'grok-03-create-group-modal-light.png')

  await page.locator('[data-native-create-submit="true"]').click()
  await expect(page.locator('.dot-grok-contacts .message-contact strong', { hasText: '前端视觉验收群' })).toBeVisible({ timeout: 10_000 })
  assert.ok(rpcLog.some((r) => r.method === 'CreateGrokBotRoom' && r.body?.name === '前端视觉验收群'), 'CreateGrokBotRoom RPC fired')
  await expect(page.locator('.dot-grok-stage .message-thread-header', { hasText: '前端视觉验收群' })).toBeVisible({ timeout: 8_000 })
  console.log('PASS Check 3: Direct + 新建群组 created official Grok Room, auto-connected & opened immediately!')

  // -------------------------------------------------------------------------
  // CHECK 4: Official 25-Shape × 11-Color Interactive Avatar Studio
  // -------------------------------------------------------------------------
  await page.locator('[data-bots-manage-trigger="true"]').click()
  await expect(page.locator('.native-bot-manager')).toBeVisible({ timeout: 8_000 })
  await page.locator('.native-directory-row[data-native-id="grok-archer"]').click()
  await expect(page.locator('[data-grok-avatar-studio="true"]')).toBeVisible({ timeout: 8_000 })
  await page.locator('[data-grok-avatar-studio="true"]').scrollIntoViewIfNeeded()

  const pickerCounts = await page.evaluate(() => ({
    shapes: document.querySelectorAll('[data-grok-shape-option]').length,
    colors: document.querySelectorAll('[data-grok-color-option]').length,
  }))
  assert.equal(pickerCounts.shapes, 25, `Expected all 25 official Grok shapes, got ${pickerCounts.shapes}`)
  assert.equal(pickerCounts.colors, 11, `Expected all 11 official Grok colors, got ${pickerCounts.colors}`)

  await page.locator('[data-grok-shape-option="gem"]').click()
  await page.locator('[data-grok-color-option="violet"]').click()
  await page.waitForTimeout(250)
  await maybeShot(page, 'grok-04-avatar-studio-light.png')

  await page.locator('.native-bot-manager button[type="submit"].primary').click()
  await expect(page.locator('.native-manager-notice')).toBeVisible({ timeout: 8_000 })
  await expect(page.locator('.native-bot-manager')).toHaveAttribute('aria-busy', 'false', { timeout: 8_000 })
  assert.ok(
    rpcLog.some((r) => r.method === 'UpdateGrokBotAgent' && r.body?.avatarShape === 'gem' && r.body?.avatarColor === 'violet'),
    'UpdateGrokBotAgent RPC saved gem/violet avatar',
  )
  await page.locator('.native-bot-manager button[aria-label="Close"], .native-bot-manager button[aria-label="关闭"]').first().click()
  await expect(page.locator('.native-bot-manager')).toBeHidden({ timeout: 5_000 })
  await expect(
    page.locator('.dot-grok-contacts .message-contact[data-native-id="grok-archer"] .grok-native-avatar[data-grok-shape="gem"][data-grok-color="violet"]'),
  ).toBeVisible({ timeout: 8_000 })
  console.log('PASS Check 4: 25-shape × 11-color official Avatar Studio saved & live-updated sidebar avatar!')

  // -------------------------------------------------------------------------
  // CHECK 5: Real-Time Remote Sync (Mutation from Official Grok Bot Side!)
  // -------------------------------------------------------------------------
  mockState.agents.push({
    agentId: 'room-remote-live',
    name: '官方端新建讨论组',
    description: '在官方 Grok Bot App 里新建的群组，检验实时同步',
    kind: 'GROK_BOT_AGENT_KIND_ROOM',
    memberAgentIds: ['grok-archer', 'grok-sage'],
    viewerIsOwner: true,
    viewerCanManage: true,
    updatedAtMs: Date.now(),
  })
  const sage = mockState.agents.find((a) => a.agentId === 'grok-sage')
  sage.name = 'Sage Pro'
  sage.avatarColor = 'cyan'
  sage.updatedAtMs = Date.now()

  await expect(page.locator('.dot-grok-contacts .message-contact strong', { hasText: '官方端新建讨论组' })).toBeVisible({ timeout: 16_000 })
  await expect(page.locator('.dot-grok-contacts .message-contact strong', { hasText: 'Sage Pro' })).toBeVisible({ timeout: 10_000 })
  await expect(
    page.locator('.dot-grok-contacts .message-contact[data-native-id="grok-sage"] .grok-native-avatar[data-grok-color="cyan"]'),
  ).toBeVisible({ timeout: 8_000 })
  console.log('PASS Check 5: Real-time background sync automatically pulled new remote Grok Group + renamed/recolored Bot without manual refresh!')

  // -------------------------------------------------------------------------
  // CHECK 6: Dark Mode Visual Verification (Group Chat + Avatar Studio)
  // -------------------------------------------------------------------------
  await page.locator('.dot-grok-contacts .message-contact', { hasText: '科研攻坚小组' }).click()
  await expect(page.locator('.dot-grok-stage .group-transcript').getByText('重叠挖空拼贴')).toBeVisible({ timeout: 6_000 })
  const themeBtn = page.locator('[data-chats-theme-toggle], button[aria-label*="深色"], button[aria-label*="Dark"], button[title*="深色"], button[title*="Dark"], .chats-theme-toggle').first()
  if (await themeBtn.count()) {
    await themeBtn.click()
  } else {
    await page.evaluate(() => {
      document.documentElement.setAttribute('data-theme', 'dark')
      document.querySelector('.chats-view')?.setAttribute('data-theme', 'dark')
    })
  }
  await page.waitForTimeout(350)
  await maybeShot(page, 'grok-05-group-chat-dark.png')

  await page.locator('[data-bots-manage-trigger="true"]').click()
  await expect(page.locator('.native-bot-manager')).toBeVisible({ timeout: 8_000 })
  await page.locator('.native-directory-row[data-native-id="grok-archer"]').click()
  await expect(page.locator('[data-grok-avatar-studio="true"]')).toBeVisible({ timeout: 8_000 })
  await page.locator('[data-grok-avatar-studio="true"]').scrollIntoViewIfNeeded()
  await page.waitForTimeout(300)
  await maybeShot(page, 'grok-06-avatar-studio-dark.png')

  assert.equal(harness.pageErrors.length, 0, `Unexpected page errors: ${harness.pageErrors.join('\n')}`)
  console.log('\nPASS grok-bots-groups-ui-test: ALL real hidden-Electron Grok Bots, Groups, Live Animations, Avatar Studio, and Dark/Light checks passed!')
} catch (err) {
  console.error('GROK UI TEST FAILED:', err)
  console.error('RPC LOG:', JSON.stringify(rpcLog.slice(-15), null, 2))
  console.error('WATCHERS:', [...watchersByAgent.entries()].map(([k, v]) => [k, v.size]))
  throw err
} finally {
  await harness.teardown().catch((e) => console.error('TEARDOWN ERROR:', e))
  for (const set of watchersByAgent.values()) {
    for (const w of set) {
      try { w.end() } catch {}
    }
  }
  grokServer.close()
}
