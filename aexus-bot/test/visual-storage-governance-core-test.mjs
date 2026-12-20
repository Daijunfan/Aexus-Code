// Exhaustive Core + CLI + Security + RBAC + api-docs E2E test for Visual Capture,
// Rich Chat Visual Cards, External Notion, Full-Stack Storage Governance & Team Radar.
// 0 paid model calls; 100% isolated temporary state; real Core socket & CLI contracts.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { fixtureCore } from './fixtures/headless-core.mjs'

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
// Minimal 1x1 valid PNG fixture for realistic channel image publishing
const TINY_PNG_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII='

const checks = []
const pass = (label) => {
  checks.push(label)
  console.log('PASS ' + label)
}

let f
let notionServer
try {
  // Start local mock Notion REST server to verify external Notion end-to-end without network dependencies
  notionServer = http.createServer((req, res) => {
    if (req.headers.authorization !== 'Bearer secret_test_notion_token_999') {
      res.writeHead(401, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ message: 'Unauthorized' }))
      return
    }
    if (req.url?.startsWith('/v1/pages/')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          id: 'ext-notion-q4-roadmap',
          url: 'https://www.notion.so/extnotionq4roadmap',
          icon: { type: 'emoji', emoji: '🚀' },
          last_edited_time: new Date().toISOString(),
          properties: {
            Name: { type: 'title', title: [{ plain_text: 'Q4 Product Launch Roadmap (External Notion)' }] },
            Status: { type: 'status', status: { name: 'In Progress' } },
            Priority: { type: 'select', select: { name: 'P0' } },
          },
        }),
      )
      return
    }
    if (req.url?.startsWith('/v1/blocks/')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          results: [
            { type: 'heading_2', heading_2: { rich_text: [{ plain_text: 'Key Milestones' }] } },
            { type: 'callout', callout: { icon: { emoji: '✨' }, rich_text: [{ plain_text: 'Zero-flicker offscreen capture shipped.' }] } },
            { type: 'to_do', to_do: { checked: true, rich_text: [{ plain_text: 'RBAC isolation locked in Core' }] } },
            { type: 'to_do', to_do: { checked: false, rich_text: [{ plain_text: 'Visual regression sign-off' }] } },
          ],
        }),
      )
      return
    }
    res.writeHead(404)
    res.end()
  })
  await new Promise((r) => notionServer.listen(0, '127.0.0.1', r))
  const notionPort = notionServer.address().port

  f = await fixtureCore()

  // Create Secretary, Manager, Employee A, Employee B
  const secretary = await f.create('Secretary', 'secretary')
  const manager = await f.create('Team Manager', 'manager')
  const empA = await f.create('Alice', 'employee')
  const empB = await f.create('Bob', 'employee')

  const secTok = await f.token(secretary.id)
  const mgrTok = await f.token(manager.id)
  const tokA = await f.token(empA.id)
  const tokB = await f.token(empB.id)

  // =========================================================================
  // 1. HARD RBAC API DISCOVERY AUDIT (api.list)
  // =========================================================================
  const empACommands = await f.call(tokA, 'api', 'list')
  const empANames = new Set((Array.isArray(empACommands) ? empACommands : empACommands.commands ?? []).map((c) => c.name))
  for (const forbidden of [
    'capture.employee-state',
    'capture.view',
    'storage.scan',
    'storage.approve',
    'storage.execute-clean',
    'storage.dispatch-clean',
    'team.radar',
    'governance.matrix',
    'governance.recycle',
    'notion.config',
  ]) {
    assert.equal(empANames.has(forbidden), false, `Employee api.list must NOT expose ${forbidden}`)
  }
  for (const allowed of ['capture.channel-post', 'storage.my-usage', 'storage.my-clean', 'storage.restore', 'workspace.health', 'channel.archive-media', 'visual.notebook-card', 'visual.reader-card', 'visual.board-card']) {
    assert.equal(empANames.has(allowed), true, `Employee api.list MUST expose ${allowed}`)
  }
  const secCommands = await f.call(secTok, 'api', 'list')
  const secNames = new Set((Array.isArray(secCommands) ? secCommands : secCommands.commands ?? []).map((c) => c.name))
  assert.equal(secNames.has('storage.approve'), false, 'Even Secretary api.list must NOT expose real-user-only storage.approve')
  for (const secAllowed of ['capture.employee-state', 'capture.view', 'storage.scan', 'storage.execute-clean', 'storage.dispatch-clean', 'team.radar', 'governance.matrix', 'governance.recycle', 'notion.config']) {
    assert.equal(secNames.has(secAllowed), true, `Secretary api.list MUST expose ${secAllowed}`)
  }
  pass('AC5 RBAC api.list discovery strictly separates Employee, Secretary and real-user-only surfaces')

  // =========================================================================
  // 2. CHANNEL ORIGINAL-FIDELITY SCREENSHOT + ACL + ARCHIVE PIPELINE (AC1)
  // =========================================================================
  const srcRes = await f.request(secTok, 'channel.source-add', { plugin: 'telegram', targetId: 'openai-tg-fixture', locator: 'openai_news', name: 'OpenAI News' })
  assert.ok(srcRes.ok, srcRes.error)
  const source = srcRes.data
  const channel = { id: source.channelId }

  const publishedAt = Date.now() - 60_000
  const pubRes = await f.request(null, 'channel.publish', {
    sourceId: source.id,
    externalId: 'x-post-001',
    publishedAt,
    authorName: 'OpenAI',
    authorUrl: 'https://x.com/openai',
    title: 'Visual Agents Shipping Today',
    body: 'Native offscreen visual capture preserves blogger avatars, handles, layouts and multi-image grids directly inside Message.',
    url: 'https://x.com/openai/status/123456',
    telegram: { views: 48200, reactions: [{ emoji: '🔥', count: 312 }] },
  })
  assert.ok(pubRes.ok, pubRes.error)
  const post = pubRes.data.post ?? pubRes.data
  const mediaRes = await f.request(null, 'channel.media-put', {
    sourceId: source.id,
    externalId: 'x-post-001',
    publishedAt,
    mediaKey: 'hero-1',
    name: 'hero.png',
    mimeType: 'image/png',
    data: TINY_PNG_B64,
  })
  assert.ok(mediaRes.ok, mediaRes.error)

  // Unauthorized Employee A must be blocked!
  const unauthCap = await f.request(tokA, 'capture.channel-post', { postId: post.id })
  assert.equal(unauthCap.ok, false, 'Unauthorized employee must be rejected by capture.channel-post')

  // Grant channel access to Employee B via governance.matrix!
  const grantCh = await f.request(secTok, 'governance.matrix', {
    operation: 'grant',
    employee: empB.id,
    module: 'channel',
    resourceId: channel.id,
  })
  assert.ok(grantCh.ok, grantCh.error)

  // Authorized Employee B captures original-fidelity post PNG and sends directly into own private chat!
  const capB = await f.request(tokB, 'capture.channel-post', {
    postId: post.id,
    highlight: { text: 'Visual capture', label: '核心亮点' },
    annotation: '重点关注：原样截图保留完整社交排版',
    sendTo: { conversation: `employee:${empB.id}`, clientMessageId: 'cap-post-b-1' },
  })
  assert.ok(capB.ok, capB.error)
  assert.ok(capB.data.width >= 360 && capB.data.height >= 200, 'Captured PNG dimensions must be valid')
  assert.ok(fs.existsSync(capB.data.filePath), 'Captured PNG file must exist on disk')
  assert.ok(fs.readFileSync(capB.data.filePath).subarray(0, 8).equals(PNG_MAGIC), 'Captured file must be a real PNG')
  assert.equal(capB.data.deepLink?.kind, 'channel-post')
  assert.equal(capB.data.delivered?.conversation, `employee:${empB.id}`)

  // Verify delivered message carries visualCard + real attachment in direct.history
  const histB = await f.request(tokB, 'direct.history', { employee: empB.id })
  assert.ok(histB.ok, histB.error)
  const cardMsg = histB.data.items.find((it) => it.visualCards?.some((c) => c.kind === 'channel-snapshot'))
  assert.ok(cardMsg, 'Private chat must contain delivered channel-snapshot visual card')
  assert.ok(cardMsg.images?.length >= 1, 'Private chat message must contain the rendered screenshot attachment')

  // Secretary automatically captures without needing explicit channel.access!
  const capSec = await f.request(secTok, 'capture.channel-post', { postId: post.id, theme: 'dark' })
  assert.ok(capSec.ok, capSec.error)

  // Employee B archives post media + visual snapshot into own workspace
  const archB = await f.request(tokB, 'channel.archive-media', {
    postIds: [post.id],
    destination: 'workspace',
    includeSnapshot: true,
    folder: 'briefings',
  })
  assert.ok(archB.ok, archB.error)
  assert.ok(archB.data.savedFiles.length >= 2, 'Archive must save markdown brief + snapshot/media into own workspace')
  pass('AC1 Channel original-fidelity capture, channel.access enforcement, chat visual delivery & media archive passed')

  // =========================================================================
  // 3. SECRETARY OFFSCREEN EMPLOYEE INSPECTION & CUSTOM REGION CROP (AC2)
  // =========================================================================
  // Regular Employee MUST be blocked from capture.employee-state & capture.view
  assert.equal((await f.request(tokA, 'capture.employee-state', { employee: empB.id })).ok, false)
  assert.equal((await f.request(tokA, 'capture.view', { view: 'library' })).ok, false)

  // Manager CANNOT use custom region crop on capture.view or capture Library globally
  assert.equal((await f.request(mgrTok, 'capture.view', { view: 'library' })).ok, false)
  assert.equal((await f.request(mgrTok, 'capture.view', { view: 'plan', region: { x: 0, y: 0, width: 200, height: 120 } })).ok, false)

  // Manager CAN capture subordinate employee state
  const mgrEmpCap = await f.request(mgrTok, 'capture.employee-state', { employee: empB.id })
  assert.ok(mgrEmpCap.ok, mgrEmpCap.error)

  // Secretary captures ANY employee live workbench state WITH exact custom rectangular Region Crop!
  const secEmpCap = await f.request(secTok, 'capture.employee-state', {
    employee: empB.id,
    region: { x: 16, y: 16, width: 320, height: 180 },
    annotation: '后台巡检：Bob 当前会话与工作台局部特写',
    sendTo: { conversation: `employee:${secretary.id}`, clientMessageId: 'sec-inspect-b' },
  })
  assert.ok(secEmpCap.ok, secEmpCap.error)
  assert.equal(secEmpCap.data.offscreen, true)
  assert.equal(secEmpCap.data.foregroundUntouched, true)
  assert.equal(secEmpCap.data.width, 320, 'Region crop width must match requested 320px')
  assert.equal(secEmpCap.data.height, 180, 'Region crop height must match requested 180px')
  assert.ok(fs.readFileSync(secEmpCap.data.filePath).subarray(0, 8).equals(PNG_MAGIC))

  // Secretary captures global Library view with custom region crop
  const secViewCap = await f.request(secTok, 'capture.view', {
    view: 'library',
    region: { x: 10, y: 10, width: 420, height: 240 },
    theme: 'dark',
  })
  assert.ok(secViewCap.ok, secViewCap.error)
  assert.equal(secViewCap.data.width, 420)
  assert.equal(secViewCap.data.height, 240)
  pass('AC2 Secretary offscreen employee workbench capture, custom region crop & role restrictions passed')

  // =========================================================================
  // 3b. LIVE BUSY + QUEUED + PENDING APPROVAL INSPECTION (findLiveByCardId)
  // =========================================================================
  const holdFile = path.join(f.control, `${empB.id}.hold-user`)
  const streamFile = path.join(f.control, `${empB.id}.stream.txt`)
  const approvalFile = path.join(f.control, `${empB.id}.board-approval`)
  fs.writeFileSync(holdFile, '')
  fs.writeFileSync(streamFile, 'Running live benchmark pipeline...')
  fs.writeFileSync(approvalFile, '')
  try {
    const sendLive = await f.request(secTok, 'session.send', {
      employee: empB.id,
      text: 'Execute long live task for workbench inspection',
    })
    assert.ok(sendLive.ok, sendLive.error)

    const liveStatus = await f.until(async () => {
      const s = await f.status(empB.id)
      return s?.busy && s?.waitingApproval && s?.sessionId ? s : null
    }, 'empB busy with pending approval')
    assert.ok(
      liveStatus.sessionId.startsWith('s_') && liveStatus.sessionId !== empB.id,
      `Live sessionId (${liveStatus.sessionId}) must differ from cardId (${empB.id})`,
    )

    // Enqueue 2 follow-up tasks while empB is busy
    const enq1 = await f.request(secTok, 'session.enqueue', {
      employee: empB.id,
      text: 'Queued task #1: summarize metrics',
    })
    assert.ok(enq1.ok, enq1.error)
    const enq2 = await f.request(secTok, 'session.enqueue', {
      employee: empB.id,
      text: 'Queued task #2: export report',
    })
    assert.ok(enq2.ok, enq2.error)

    // 1) Secretary capture.employee-state MUST report real online/busy/queue/approval state (NOT idle/0!)
    const liveCapBlocked = await f.request(secTok, 'capture.employee-state', {
      employee: empB.id,
      annotation: '实时窥屏验证：忙碌 + 排队 + 待审批',
      sendTo: { conversation: `employee:${secretary.id}`, clientMessageId: 'sec-live-blocked' },
    })
    assert.ok(liveCapBlocked.ok, liveCapBlocked.error)
    assert.equal(liveCapBlocked.data.state.online, true, 'capture.employee-state must detect online live session by cardId')
    assert.equal(liveCapBlocked.data.state.sessionId, liveStatus.sessionId)
    assert.equal(liveCapBlocked.data.state.busy, true, 'capture.employee-state must detect busy state')
    assert.equal(liveCapBlocked.data.state.queueCount, 2, 'capture.employee-state must read real pending queue count')
    assert.equal(liveCapBlocked.data.state.approvals, 1, 'capture.employee-state must read real pending approval count')
    assert.ok(
      String(liveCapBlocked.data.card?.badge || '').includes('等待审批 (1)'),
      `Visual card badge must show pending approval instead of 空闲待命 (got ${liveCapBlocked.data.card?.badge})`,
    )

    // 2) Secretary team.radar MUST also report real online/busy/queue/blocked & auto-capture screenshot!
    const liveRadar = await f.request(secTok, 'team.radar', {
      includeScreenshots: true,
      captureBlocked: true,
    })
    assert.ok(liveRadar.ok, liveRadar.error)
    const bobRadar = liveRadar.data.members.find((m) => m.employeeId === empB.id)
    assert.ok(bobRadar, 'team.radar must include Bob')
    assert.equal(bobRadar.online, true, 'team.radar must mark live Bob online')
    assert.equal(bobRadar.busy, true, 'team.radar must mark live Bob busy')
    assert.equal(bobRadar.queueCount, 2, 'team.radar must report 2 queued tasks')
    assert.equal(bobRadar.blockedApproval, true, 'team.radar must flag blockedApproval')
    assert.equal(bobRadar.approvalsCount, 1, 'team.radar must report 1 pending approval')
    assert.ok(bobRadar.captureId, 'team.radar must auto-capture blocked/busy Bob')
    assert.ok(liveRadar.data.summary.busy >= 1 && liveRadar.data.summary.blocked >= 1)

    // 3) Employee B workspace.health MUST also resolve its own live session by cardId!
    const liveHealthB = await f.request(tokB, 'workspace.health', {})
    assert.ok(liveHealthB.ok, liveHealthB.error)
    assert.equal(liveHealthB.data.runtime.online, true)
    assert.equal(liveHealthB.data.runtime.busy, true)
    assert.equal(liveHealthB.data.runtime.queuedTasks, 2)
    assert.equal(liveHealthB.data.runtime.pendingApprovals, 1)

    // 4) Answer the pending approval while still holding the turn -> busy with 0 approvals, 2 queued, live activity!
    const pendingList = await f.request(null, 'approval.list', { id: liveStatus.sessionId })
    assert.ok(pendingList.ok && pendingList.data.length === 1)
    const answered = await f.request(null, 'approval.respond', {
      id: liveStatus.sessionId,
      requestId: pendingList.data[0].id,
      decision: 'allow',
      answers: { choice: ['Continue'] },
    })
    assert.ok(answered.ok, answered.error)

    await f.until(async () => {
      const s = await f.status(empB.id)
      return s?.busy && !s?.waitingApproval && s?.activityPreview?.text?.includes('Running live benchmark')
    }, 'empB streaming busy after approval answered')

    const liveCapBusy = await f.request(secTok, 'capture.employee-state', {
      employee: empB.id,
      sendTo: { conversation: `employee:${secretary.id}`, clientMessageId: 'sec-live-busy' },
    })
    assert.ok(liveCapBusy.ok, liveCapBusy.error)
    assert.equal(liveCapBusy.data.state.online, true)
    assert.equal(liveCapBusy.data.state.busy, true)
    assert.equal(liveCapBusy.data.state.approvals, 0)
    assert.equal(liveCapBusy.data.state.queueCount, 2)
    assert.ok(
      String(liveCapBusy.data.state.activity || '').includes('Running live benchmark'),
      `Live activity should reflect active stream (got ${liveCapBusy.data.state.activity})`,
    )
    assert.notEqual(liveCapBusy.data.card?.badge, '空闲待命')

    // 5) Release hold + approval trigger -> turns drain cleanly -> capture reflects online idle with 0 queue!
    fs.rmSync(approvalFile, { force: true })
    fs.rmSync(holdFile, { force: true })
    await f.until(async () => {
      const s = await f.status(empB.id)
      if (!s?.sessionId || s.busy) return false
      const q = await f.request(secTok, 'session.queue', { id: s.sessionId })
      return q.ok && Array.isArray(q.data) && q.data.length === 0
    }, 'empB idle and queue drained')

    const liveCapIdle = await f.request(secTok, 'capture.employee-state', { employee: empB.id })
    assert.ok(liveCapIdle.ok, liveCapIdle.error)
    assert.equal(liveCapIdle.data.state.online, true)
    assert.equal(liveCapIdle.data.state.busy, false)
    assert.equal(liveCapIdle.data.state.queueCount, 0)
    assert.equal(liveCapIdle.data.state.approvals, 0)
    pass('AC2b Live busy/queued/approval workbench inspection, team.radar & workspace.health accurately resolve live sessionId via findLiveByCardId')
  } finally {
    fs.rmSync(approvalFile, { force: true })
    fs.rmSync(holdFile, { force: true })
    fs.rmSync(streamFile, { force: true })
  }

  // =========================================================================
  // 4. MISSION NOTEBOOK, EXTERNAL NOTION & STUDY READER VISUAL CARDS (AC3)
  // =========================================================================
  const pageRes = await f.request(secTok, 'notebook.call', {
    method: 'page.create',
    params: {
      title: 'Q4 架构升级总览',
      color: 'white',
    },
  })
  assert.ok(pageRes.ok, pageRes.error)
  const pageId = pageRes.data?.page?.id ?? pageRes.data?.id
  assert.ok(pageId, 'Created Mission Notebook page must have an ID')
  const writeMdRes = await f.request(secTok, 'notebook.call', {
    method: 'page.write-markdown',
    params: {
      pageId,
      mode: 'replace',
      markdown: '## 关键目标\n- 全域视觉截屏引擎\n- 精细化存储治理\n\n```ts\nconst ok = true\n```',
    },
  })
  assert.ok(writeMdRes.ok, writeMdRes.error)

  // Employee A without page ACL must be blocked from visual.notebook-card
  const deniedNb = await f.request(tokA, 'visual.notebook-card', { pageId })
  assert.equal(deniedNb.ok, false, 'Employee without notebook read ACL must be blocked')

  // Secretary grants page read ACL via governance.matrix -> Employee A succeeds!
  const grantNb = await f.request(secTok, 'governance.matrix', {
    operation: 'grant',
    employee: empA.id,
    module: 'notebook',
    resourceId: pageId,
    rights: { read: true, write: false, create: false },
  })
  assert.ok(grantNb.ok, grantNb.error)

  const nbCardRes = await f.request(tokA, 'visual.notebook-card', {
    pageId,
    includeSnapshot: true,
    sendTo: { conversation: `employee:${empA.id}`, clientMessageId: 'nb-card-a-1' },
  })
  assert.ok(nbCardRes.ok, nbCardRes.error)
  assert.equal(nbCardRes.data.card.kind, 'notebook-page')
  assert.equal(nbCardRes.data.card.blocks.length >= 3, true, 'Notebook card must parse real markdown blocks')
  assert.equal(nbCardRes.data.card.jump?.kind, 'notebook-page')
  assert.equal(nbCardRes.data.card.jump?.pageId, pageId)
  assert.equal(nbCardRes.data.hasSnapshot, true)

  // Study Reader visual card with ACL isolation!
  const rWrite = await f.request(secTok, 'reader.call', {
    method: 'fs.write',
    params: { path: 'turing-paper.md', content: '# Computing Machinery and Intelligence\n\nCan machines think? This paper explores the imitation game.\n' },
  })
  assert.ok(rWrite.ok, rWrite.error)
  const rOpen = await f.request(secTok, 'reader.call', {
    method: 'document.open',
    params: { path: 'turing-paper.md', activate: false },
  })
  assert.ok(rOpen.ok, rOpen.error)
  const readerDocId = rOpen.data?.document?.id ?? rOpen.data?.id
  assert.ok(readerDocId, 'Study Reader document.open must return document ID')
  assert.equal((await f.request(tokA, 'visual.reader-card', { documentId: readerDocId })).ok, false, 'Employee without reader ACL must be blocked')
  const grantReader = await f.request(secTok, 'governance.matrix', {
    operation: 'grant',
    employee: empA.id,
    module: 'reader',
    resourceId: readerDocId,
    rights: { read: true, write: false, create: false },
  })
  assert.ok(grantReader.ok, grantReader.error)
  const readerCardRes = await f.request(tokA, 'visual.reader-card', {
    documentId: readerDocId,
    includeSnapshot: true,
    sendTo: { conversation: `employee:${empA.id}`, clientMessageId: 'reader-card-a-1' },
  })
  assert.ok(readerCardRes.ok, readerCardRes.error)
  assert.equal(readerCardRes.data.card.kind, 'reader-excerpt')
  assert.equal(readerCardRes.data.card.jump?.kind, 'reader-document')
  assert.equal(readerCardRes.data.card.jump?.documentId, readerDocId)

  // External Notion connector: encrypted config (no plaintext leak!) + live fetch + visual card!
  const cfgSet = await f.request(secTok, 'notion.config', {
    token: 'secret_test_notion_token_999',
    workspaceName: 'Aexus External Notion',
    apiBase: `http://127.0.0.1:${notionPort}/v1`,
  })
  assert.ok(cfgSet.ok, cfgSet.error)
  assert.equal(cfgSet.data.configured, true)
  const cfgRead = await f.request(secTok, 'notion.config', {})
  assert.ok(cfgRead.ok)
  assert.equal(JSON.stringify(cfgRead.data).includes('secret_test_notion_token_999'), false, 'notion.config must NEVER return plaintext secret')

  const extNbCard = await f.request(secTok, 'visual.notebook-card', {
    pageId: 'ext-notion-q4-roadmap',
    source: 'external-notion',
    sendTo: { conversation: `employee:${secretary.id}`, clientMessageId: 'ext-notion-card-1' },
  })
  assert.ok(extNbCard.ok, extNbCard.error)
  assert.equal(extNbCard.data.card.title, 'Q4 Product Launch Roadmap (External Notion)')
  assert.equal(extNbCard.data.card.jump?.kind, 'external-notion')

  // Multi-source comparison board card
  const grpRes = await f.request(secTok, 'chat.create', { name: '视觉研发群', members: [secretary.id, empA.id, empB.id] })
  assert.ok(grpRes.ok, grpRes.error)
  const group = grpRes.data
  const boardRes = await f.request(tokB, 'visual.board-card', {
    title: '频道多源对比看板',
    postIds: [post.id],
    metrics: [{ label: '阅读量', value: '48.2K', tone: 'accent' }],
    sendTo: { conversation: `group:${group.id}`, clientMessageId: 'board-grp-1' },
  })
  assert.ok(boardRes.ok, boardRes.error)
  assert.equal(boardRes.data.delivered?.conversation, `group:${group.id}`)
  pass('AC3 Mission Notebook ACL card, encrypted External Notion connector card & Group comparison board passed')

  // =========================================================================
  // 5. FULL-STACK STORAGE GOVERNANCE, SELF-CLEANUP, USER-ONLY APPROVAL & CROSS-EMPLOYEE FIREWALL (AC4 + AC5)
  // =========================================================================
  // Populate Employee A & B workspaces with caches, business files, and duplicates
  fs.mkdirSync(path.join(empA.cwd, 'node_modules', 'pkg'), { recursive: true })
  fs.writeFileSync(path.join(empA.cwd, 'node_modules', 'pkg', 'bundle.js'), Buffer.alloc(64 * 1024, 'a'))
  fs.mkdirSync(path.join(empA.cwd, 'important-docs'), { recursive: true })
  fs.writeFileSync(path.join(empA.cwd, 'important-docs', 'plan.md'), '# Important Plan\nDo not delete without approval!')
  fs.writeFileSync(path.join(empA.cwd, 'dup-1.bin'), Buffer.alloc(4096, 'x'))
  fs.writeFileSync(path.join(empA.cwd, 'dup-2.bin'), Buffer.alloc(4096, 'x'))

  fs.mkdirSync(path.join(empB.cwd, 'secret-b'), { recursive: true })
  fs.writeFileSync(path.join(empB.cwd, 'secret-b', 'private.txt'), 'Bob private workspace data')

  // Create a symlink escape attack inside Employee A pointing to Employee B's workspace!
  fs.symlinkSync(empB.cwd, path.join(empA.cwd, 'escape-to-bob'))

  // IRON LAW 2: Schema-level rejection of cross-employee params on storage.my-usage / my-clean / workspace.health!
  assert.equal((await f.request(tokA, 'storage.my-usage', { employee: empB.id })).ok, false, 'storage.my-usage must reject employee param')
  assert.equal((await f.request(tokA, 'storage.my-clean', { targetEmployeeId: empB.id })).ok, false, 'storage.my-clean must reject targetEmployeeId param')
  assert.equal((await f.request(tokA, 'workspace.health', { employee: empB.id })).ok, false, 'workspace.health must reject employee param')

  // Path traversal & symlink escape MUST be rejected!
  assert.equal((await f.request(tokA, 'storage.my-clean', { mode: 'targets', paths: ['../Bob/secret-b'], dryRun: true })).ok, false, '.. traversal must fail')
  assert.equal((await f.request(tokA, 'storage.my-clean', { mode: 'empty-dir', relativeDir: 'escape-to-bob', dryRun: true })).ok, false, 'Symlink escape into Bob workspace must fail')

  // Employee A CANNOT request cleanup of Employee B's workspace!
  const crossReq = await f.request(tokA, 'storage.request-clean', { domain: 'employees', targetPath: empB.cwd, mode: 'empty-dir' })
  assert.equal(crossReq.ok, false, 'Employee A must never request cleanup of Employee B workspace')

  // Even Secretary CANNOT dispatch Employee A to clean Employee B's workspace!
  const crossDispatch = await f.request(secTok, 'storage.dispatch-clean', {
    employee: empA.id,
    scope: 'self-workspace',
    targetPath: empB.cwd,
    mode: 'cache',
  })
  assert.equal(crossDispatch.ok, false, 'Secretary must never dispatch Employee A to clean Employee B workspace')

  // Employee A self-usage & workspace.health work cleanly and detect build cache + duplicates!
  const usageA = await f.request(tokA, 'storage.my-usage', { scope: 'workspace', includeDuplicates: true })
  assert.ok(usageA.ok, usageA.error)
  assert.equal(usageA.data.employeeId, empA.id)
  assert.equal(usageA.data.crossEmployeeIsolated, true)
  assert.ok(usageA.data.workspace.buildArtifacts.some((b) => b.kind === 'node_modules'))
  assert.ok(usageA.data.workspace.duplicates.length >= 1, 'Duplicate file detection must find dup-1.bin & dup-2.bin')

  const healthA = await f.request(tokA, 'workspace.health', {})
  assert.ok(healthA.ok, healthA.error)
  assert.equal(healthA.data.employeeId, empA.id)
  assert.ok(healthA.data.workspaceBytes > 0)

  // Safe cache cleanup in own workspace -> direct clean to recoverable trash + restore!
  const cleanCacheDry = await f.request(tokA, 'storage.my-clean', { mode: 'cache', dryRun: true })
  assert.ok(cleanCacheDry.ok && cleanCacheDry.data.dryRun === true && cleanCacheDry.data.preview.totalBytes >= 64 * 1024)
  const cleanCacheExec = await f.request(tokA, 'storage.my-clean', { mode: 'cache', dryRun: false, recoverable: true })
  assert.ok(cleanCacheExec.ok, cleanCacheExec.error)
  assert.equal(cleanCacheExec.data.status, 'cleaned')
  assert.ok(cleanCacheExec.data.freedBytes >= 64 * 1024)
  assert.ok(cleanCacheExec.data.trashId)
  assert.equal(fs.existsSync(path.join(empA.cwd, 'node_modules')), false, 'node_modules must be removed to trash')

  // Restore trash cleanly!
  const restoreA = await f.request(tokA, 'storage.restore', { trashId: cleanCacheExec.data.trashId })
  assert.ok(restoreA.ok, restoreA.error)
  assert.equal(fs.existsSync(path.join(empA.cwd, 'node_modules', 'pkg', 'bundle.js')), true, 'Restored node_modules must exist again')

  // Sensitive non-cache empty-dir -> BLOCKED pending REAL USER approval!
  const blockedEmpty = await f.request(tokA, 'storage.my-clean', {
    scope: 'workspace',
    mode: 'empty-dir',
    relativeDir: 'important-docs',
    dryRun: false,
    reason: '申请清空旧文档目录',
  })
  assert.ok(blockedEmpty.ok, blockedEmpty.error)
  assert.equal(blockedEmpty.data.status, 'authorization_required')
  assert.equal(fs.existsSync(path.join(empA.cwd, 'important-docs', 'plan.md')), true, 'Unapproved dir MUST remain untouched!')
  const reqId = blockedEmpty.data.requestId

  // IRON LAW 1: Even Secretary CANNOT approve storage cleanup requests!
  const secSelfApprove = await f.request(secTok, 'storage.approve', { requestId: reqId, decision: 'approve', executeNow: true })
  assert.equal(secSelfApprove.ok, false, 'Secretary MUST NEVER be allowed to approve storage cleanup requests')
  assert.equal(fs.existsSync(path.join(empA.cwd, 'important-docs', 'plan.md')), true, 'File must still be untouched after blocked Secretary approval')

  // Real User approves & executes!
  const userApprove = await f.request(null, 'storage.approve', { requestId: reqId, decision: 'approve', executeNow: true })
  assert.ok(userApprove.ok, userApprove.error)
  assert.equal(userApprove.data.executed, true)
  assert.equal(fs.existsSync(path.join(empA.cwd, 'important-docs', 'plan.md')), false, 'Approved dir must now be cleaned')
  assert.equal(fs.existsSync(path.join(empB.cwd, 'secret-b', 'private.txt')), true, 'Bob workspace must remain 100% untouched!')

  // Secretary runs full 7-domain storage.scan twice to verify trends + dispatches Employee A self-clean!
  const scan1 = await f.request(secTok, 'storage.scan', {})
  assert.ok(scan1.ok, scan1.error)
  for (const domain of ['employees', 'privateChats', 'groupsAndChannels', 'reader', 'notebook', 'shared', 'hosts']) {
    assert.ok(scan1.data.domains[domain], `storage.scan must cover domain ${domain}`)
  }
  const scan2 = await f.request(secTok, 'storage.scan', {
    publishTo: { conversation: `employee:${secretary.id}`, clientMessageId: 'scan-report-1' },
  })
  assert.ok(scan2.ok, scan2.error)
  assert.ok(scan2.data.trend !== null, 'Second scan must produce real delta trend')

  const dispatchOk = await f.request(secTok, 'storage.dispatch-clean', {
    employee: empA.id,
    scope: 'self-workspace',
    mode: 'cache',
    reason: '清理 node_modules 缓存',
  })
  assert.ok(dispatchOk.ok && dispatchOk.data.dispatched === true && dispatchOk.data.crossEmployeeIsolated === true)
  pass('AC4+AC5 Full-stack 7-domain storage scan, self-cleanup, recoverable trash, real-user-only approval & cross-employee firewall passed')

  // =========================================================================
  // 6. SECRETARY TEAM RADAR, GOVERNANCE MATRIX, RECYCLE & APP_HOME/api-docs PROJECTION
  // =========================================================================
  const radar = await f.request(secTok, 'team.radar', {
    includeScreenshots: true,
    sendTo: { conversation: `employee:${secretary.id}`, clientMessageId: 'team-radar-1' },
  })
  assert.ok(radar.ok, radar.error)
  assert.ok(radar.data.summary.total >= 4)

  const matrix = await f.request(secTok, 'governance.matrix', { operation: 'read', module: 'all' })
  assert.ok(matrix.ok, matrix.error)
  assert.ok(matrix.data.matrix.channel && matrix.data.matrix.notebook && matrix.data.matrix.reader && matrix.data.matrix.host)

  const recycle = await f.request(secTok, 'governance.recycle', { scope: 'all', dryRun: true })
  assert.ok(recycle.ok && recycle.data.dryRun === true)

  // Verify APP_HOME/api-docs projection contains the new handbook and updated index!
  const docIdx = await f.request(tokA, 'api.docs', { document: 'index' })
  assert.ok(docIdx.ok && docIdx.data.markdown.includes('core/visual-and-storage'))
  const docVisual = await f.request(tokA, 'api.docs', { document: 'core/visual-and-storage' })
  assert.ok(docVisual.ok && docVisual.data.markdown.includes('capture.channel-post') && docVisual.data.markdown.includes('storage.my-clean'))
  assert.ok(fs.existsSync(docVisual.data.path), 'Projected api-docs file must exist inside APP_HOME/api-docs')
  pass('Secretary team.radar, governance.matrix/recycle & APP_HOME/api-docs automatic projection passed')

  console.log(`\nALL ${checks.length} VISUAL + STORAGE GOVERNANCE CORE & SECURITY CHECKS PASSED`)
} finally {
  notionServer?.close()
  await f?.close().catch(() => {})
}
