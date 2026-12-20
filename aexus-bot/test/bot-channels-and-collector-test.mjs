// Verifies first-class Bots Channels (`chat.create --kind channel`, isolation, decoupling from News)
// and remote collector publication (`channel.publish` via HTTP collector endpoint without requestContext).
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import net from 'node:net'
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { fixtureCore } from './fixtures/headless-core.mjs'

const root = path.resolve(import.meta.dirname, '..')
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-bot-channels-'))
const entry = path.join(temp, 'daemon.cjs')
fs.symlinkSync(path.join(root, 'node_modules'), path.join(temp, 'node_modules'), 'dir')

let f
try {
  await build({
    stdin: { contents: "import './src/main/daemon'", resolveDir: root, sourcefile: 'bot-channels-daemon.ts' },
    outfile: entry,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    packages: 'external',
    define: { __AGENTS_PROJECT_ROOT__: JSON.stringify(root) },
    logLevel: 'silent',
  })

  f = await fixtureCore({}, entry)
  const rpc = async (cmd, args = {}) => {
    const res = await f.request(null, cmd, args)
    assert.ok(res.ok, `${cmd}: ${res.error}`)
    return res.data
  }
  const asEmployee = async (empId, cmd, args = {}) => {
    const token = await f.token(empId)
    return f.request(token, cmd, args)
  }

  const wsA = path.join(temp, 'ws-a')
  const wsB = path.join(temp, 'ws-b')
  fs.mkdirSync(wsA, { recursive: true })
  fs.mkdirSync(wsB, { recursive: true })

  const empA = await rpc('card.create', { title: 'Reporter A', engine: 'codex', cwd: wsA, model: 'gpt-6.2-astra', effort: 'low', skipInitialize: true })
  const empB = await rpc('card.create', { title: 'Reporter B', engine: 'codex', cwd: wsB, model: 'gpt-6.2-astra', effort: 'low', skipInitialize: true })

  // 1. Create a real Bots Channel & a normal Group
  const channel = await rpc('chat.create', { name: '金融投研简报', kind: 'channel', members: [empA.id, empB.id], ownerId: empA.id })
  const group = await rpc('chat.create', { name: '协作群', kind: 'group', members: [empA.id, empB.id], ownerId: empA.id })

  assert.equal(channel.kind, 'channel')
  assert.equal(channel.details?.messagePolicy?.employeeMessages, 'user-and-author')
  assert.equal(group.kind, undefined)

  // 2. Verify chat.list filtering
  const channels = await rpc('chat.list', { kind: 'channel' })
  const groups = await rpc('chat.list', { kind: 'group' })
  assert.deepEqual(channels.map((c) => c.id), [channel.id])
  assert.deepEqual(groups.map((g) => g.id), [group.id])

  // 3. Verify 100% decoupling from News channels
  const newsList = await rpc('channel.list', {})
  assert.equal(newsList.some((c) => c.name === '金融投研简报'), false)

  // 4. Verify peer isolation inside Bots Channel: Reporter A posts -> Operator sees it, Reporter A sees it, Reporter B does NOT see it!
  const postA = await asEmployee(empA.id, 'chat.post', { id: channel.id, text: '结论｜A的独立简报', kind: 'result', clientMessageId: 'test-a-1' })
  assert.ok(postA.ok, `empA chat.post failed: ${postA.error}`)
  const opHist = await rpc('chat.history', { id: channel.id, limit: 10 })
  assert.equal(opHist.messages.some((m) => m.text === '结论｜A的独立简报'), true)
  const histA = await asEmployee(empA.id, 'chat.history', { id: channel.id, limit: 10 })
  assert.ok(histA.ok)
  assert.equal(histA.data.messages.some((m) => m.text === '结论｜A的独立简报'), true)
  const histB = await asEmployee(empB.id, 'chat.history', { id: channel.id, limit: 10 })
  assert.ok(histB.ok)
  assert.equal(histB.data.messages.some((m) => m.text === '结论｜A的独立简报'), false, 'Peer employee must NOT see other employee posts in a Bots Channel')
  const searchBBlocked = await asEmployee(empB.id, 'chat.search', { id: channel.id, query: '独立简报' })
  assert.ok(searchBBlocked.ok)
  assert.equal(searchBBlocked.data.total, 0, 'chat.search must NOT leak isolated peer posts')
  const entryBBlocked = await asEmployee(empB.id, 'conversation.entry', { conversation: `group:${channel.id}`, id: postA.data.id })
  assert.equal(entryBBlocked.ok, false, 'Peer employee must NOT fetch isolated channel entry')

  // 4b. Verify Secretary (app administrator) CAN read isolated audience:[] channel posts
  const wsSec = path.join(temp, 'ws-sec')
  fs.mkdirSync(wsSec, { recursive: true })
  const sec = await rpc('card.create', { title: 'Secretary Admin', managementRole: 'secretary', engine: 'codex', cwd: wsSec, model: 'gpt-6.2-astra', effort: 'low', skipInitialize: true })
  const histSec = await asEmployee(sec.id, 'chat.history', { id: channel.id, limit: 10 })
  assert.ok(histSec.ok, `secretary chat.history failed: ${histSec.error}`)
  assert.equal(histSec.data.messages.some((m) => m.id === postA.data.id), true, 'Secretary must see isolated channel posts')

  // 4c. Verify switching channel employeeMessages -> everyone allows new posts on demand WITHOUT auto-waking peers
  const nonAdminToggle = await asEmployee(empA.id, 'chat.details-update', {
    id: channel.id,
    patch: { messagePolicy: { employeeMessages: 'everyone' } },
    expectedRevision: channel.details.revision,
    applyToExisting: true,
  })
  assert.equal(nonAdminToggle.ok, false, 'Non-admin cannot change channel messagePolicy or applyToExisting')
  await assert.rejects(
    () => rpc('chat.details-update', { id: channel.id, patch: { description: 'bad' }, expectedRevision: channel.details.revision, applyToExisting: true }),
    /applyToExisting requires/i,
  )
  const opened = await rpc('chat.details-update', {
    id: channel.id,
    patch: { messagePolicy: { employeeMessages: 'everyone' } },
    expectedRevision: channel.details.revision,
  })
  assert.equal(opened.details.messagePolicy.employeeMessages, 'everyone')
  // Historical post remains hidden when applyToExisting is omitted
  const histBBeforeBackfill = await asEmployee(empB.id, 'chat.history', { id: channel.id, limit: 10 })
  assert.equal(histBBeforeBackfill.data.messages.some((m) => m.id === postA.data.id), false, 'Historical post stays hidden without applyToExisting')
  // New channel post IS readable by peer B, has NO automatic peer deliveries (no awareness spam)
  const tinyPng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')
  fs.writeFileSync(path.join(wsA, 'poster-a.png'), tinyPng)
  const upA = await asEmployee(empA.id, 'conversation.upload', {
    conversation: `group:${channel.id}`,
    from: { path: 'poster-a.png' },
    path: 'posters/poster-a.png',
    clientRequestId: 'upload-poster-a-1',
  })
  assert.ok(upA.ok, `conversation.upload failed: ${upA.error}`)
  const upDone = await f.until(async () => {
    const st = await asEmployee(empA.id, 'conversation.upload-status', { id: upA.data.id })
    assert.ok(st.ok, st.error)
    if (st.data.state === 'failed') throw Error(st.data.error)
    return st.data.state === 'completed' && st.data
  }, 'poster upload completed')
  const postA2 = await asEmployee(empA.id, 'chat.post', { id: channel.id, text: '结论｜A的开放海报简报', images: [upDone.publishedPath], kind: 'result', clientMessageId: 'test-a-2' })
  assert.ok(postA2.ok, `empA postA2 failed: ${postA2.error}`)
  assert.deepEqual(postA2.data.deliveries, [], 'Bot Channel posts must NOT auto-push awareness/work deliveries when employeeMessages=everyone')
  const histBNew = await asEmployee(empB.id, 'chat.history', { id: channel.id, limit: 10 })
  assert.equal(histBNew.data.messages.some((m) => m.id === postA2.data.id), true, 'Peer B must see new channel post when employeeMessages=everyone')
  const searchBImg = await asEmployee(empB.id, 'chat.search', { id: channel.id, query: 'poster-a', hasMedia: 'image', authorId: empA.id })
  assert.ok(searchBImg.ok, `chat.search failed: ${searchBImg.error}`)
  assert.equal(searchBImg.data.total, 1)
  assert.equal(searchBImg.data.messages[0].id, postA2.data.id)
  const searchBEmpty = await asEmployee(empB.id, 'chat.search', { id: channel.id })
  assert.equal(searchBEmpty.ok, false, 'chat.search without filters must error')
  const imgViaChat = await asEmployee(empB.id, 'chat.file', { id: channel.id, path: upDone.publishedPath, operation: 'image' })
  assert.ok(imgViaChat.ok && imgViaChat.data.mimeType === 'image/png' && imgViaChat.data.width === 1, 'Peer B must read channel image via chat.file')
  const imgViaConv = await asEmployee(empB.id, 'conversation.file', { conversation: `group:${channel.id}`, path: upDone.publishedPath, operation: 'image' })
  assert.ok(imgViaConv.ok && imgViaConv.data.mimeType === 'image/png', 'Peer B must read channel image via conversation.file')
  const entryA2 = await asEmployee(empB.id, 'conversation.entry', { conversation: `group:${channel.id}`, id: postA2.data.id })
  assert.ok(entryA2.ok && entryA2.data.attachments.length === 1)
  const dlB = await asEmployee(empB.id, 'conversation.download', {
    conversation: `group:${channel.id}`,
    entryId: postA2.data.id,
    attachmentId: entryA2.data.attachments[0].id,
    clientRequestId: 'dl-poster-a-b-1',
  })
  assert.ok(dlB.ok, `conversation.download failed: ${dlB.error}`)
  const dlDone = await f.until(async () => {
    const st = await asEmployee(empB.id, 'conversation.download-status', { id: dlB.data.id })
    assert.ok(st.ok, st.error)
    if (st.data.state === 'failed') throw Error(st.data.error)
    return st.data.state === 'completed' && st.data
  }, 'poster download completed')
  assert.ok(fs.readFileSync(dlDone.absolutePath).equals(tinyPng), 'Downloaded poster bytes must match original PNG')
  // Verify native MCP tool image block projection (no base64 text paging!)
  const mcpBundle = path.join(temp, 'mcp-img.cjs')
  await build({
    stdin: { contents: "export { boundedApiResult } from './src/main/api-results'; export { nativeToolResult } from './src/main/native-tool-result'", resolveDir: root, sourcefile: 'mcp-img.ts' },
    outfile: mcpBundle,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    packages: 'external',
    logLevel: 'silent',
  })
  const { createRequire } = await import('node:module')
  const { boundedApiResult, nativeToolResult } = createRequire(import.meta.url)(mcpBundle)
  const fakeBigB64 = 'A'.repeat(40_000)
  const boundedImg = boundedApiResult({ principal: { kind: 'agent', employeeId: empB.id }, requestId: 'r1' }, 'chat.file', { ok: true, data: { path: upDone.publishedPath, mimeType: 'image/png', data: fakeBigB64, bytes: 30_000, width: 2160, height: 2880, binary: true } })
  const mcpBlock = nativeToolResult(boundedImg)
  assert.equal(mcpBlock.content.length, 2)
  assert.equal(mcpBlock.content[1].type, 'image')
  assert.equal(mcpBlock.content[1].mimeType, 'image/png')
  assert.equal(mcpBlock.content[1].data, fakeBigB64)
  assert.ok(!mcpBlock.content[0].text.includes(fakeBigB64), 'Native image metadata text must NOT embed raw base64')
  assert.ok(mcpBlock.content[0].text.includes('"width":2160'))

  // 4d. Verify applyToExisting:true opens historical employee posts & attachment entry, and can re-isolate them
  const backfilled = await rpc('chat.details-update', {
    id: channel.id,
    patch: { messagePolicy: { employeeMessages: 'everyone' } },
    expectedRevision: opened.details.revision,
    applyToExisting: true,
  })
  const histBAfterBackfill = await asEmployee(empB.id, 'chat.history', { id: channel.id, limit: 10 })
  assert.equal(histBAfterBackfill.data.messages.some((m) => m.id === postA.data.id), true, 'Peer B must see historical post after applyToExisting:true')
  const entryBAllowed = await asEmployee(empB.id, 'conversation.entry', { conversation: `group:${channel.id}`, id: postA.data.id })
  assert.ok(entryBAllowed.ok, `conversation.entry failed after backfill: ${entryBAllowed.error}`)
  await rpc('chat.details-update', {
    id: channel.id,
    patch: { messagePolicy: { employeeMessages: 'user-and-author' } },
    expectedRevision: backfilled.details.revision,
    applyToExisting: true,
  })
  const histBReisolated = await asEmployee(empB.id, 'chat.history', { id: channel.id, limit: 10 })
  assert.equal(histBReisolated.data.messages.length, 0, 'applyToExisting:true must re-isolate historical employee posts')

  // 4e. Verify peer employee chat.post --mentions in a normal group uses scoped groupRelay instead of failing Forbidden: session.send
  const peerSendDenied = await asEmployee(empA.id, 'chat.send', { id: group.id, text: 'No direct send control', mentions: [empB.id] })
  assert.equal(peerSendDenied.ok, false, 'chat.send with peer mention must remain forbidden for regular employees')
  const peerRelayPost = await asEmployee(empA.id, 'chat.post', { id: group.id, text: '@Reporter B 请看下这份配色', kind: 'question', mentions: [empB.id], clientMessageId: 'peer-relay-1' })
  assert.ok(peerRelayPost.ok, `peer chat.post failed: ${peerRelayPost.error}`)
  assert.equal(peerRelayPost.data.deliveries.find((d) => d.employeeId === empB.id)?.mode, 'work')
  await new Promise((r) => setTimeout(r, 150))
  const groupHistAfterRelay = await rpc('chat.history', { id: group.id, limit: 10 })
  const relayDelivery = groupHistAfterRelay.messages.find((m) => m.id === peerRelayPost.data.id)?.deliveries.find((d) => d.employeeId === empB.id)
  assert.ok(!relayDelivery?.error?.includes('Forbidden: session.send'), `Peer relay must not fail with Forbidden: session.send (got: ${relayDelivery?.error})`)

  // 5. Verify messenger.directory bot-channels vs groups separation
  const dirCh = await rpc('messenger.directory', { type: 'bot-channels' })
  const dirGrp = await rpc('messenger.directory', { type: 'groups' })
  assert.deepEqual(dirCh.entries.map((e) => e.id), [channel.id])
  assert.deepEqual(dirGrp.entries.map((e) => e.id), [group.id])

  // 5b. Verify user cannot chat.send or forward into a Bots Channel, while employee chat.post succeeds
  await assert.rejects(
    () => rpc('chat.send', { id: channel.id, text: 'User should not post in channel' }),
    /read-only/i,
    'User chat.send into a Bots Channel must be rejected',
  )
  await assert.rejects(
    () => rpc('chat.post', { id: channel.id, text: 'Operator chat.post should fail', kind: 'message' }),
    /read-only/i,
    'Operator chat.post into a Bots Channel must be rejected',
  )
  const grpMsg = await rpc('chat.send', { id: group.id, text: 'Hello normal group', mentions: [] })
  assert.ok(grpMsg.id, 'User chat.send into normal group must still succeed')
  await assert.rejects(
    () => rpc('messenger.forward', {
      to: `group:${channel.id}`,
      messages: [{ conversation: `group:${group.id}`, id: grpMsg.id }],
      clientMessageId: 'fwd-to-channel-blocked-1',
    }),
    /read-only/i,
    'Forwarding into a Bots Channel must be rejected',
  )

  // 6. Verify HTTP collector channel.publish succeeds WITHOUT AsyncLocalStorage requestContext (bupt208 fix)
  const probe = net.createServer()
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve))
  const port = probe.address().port
  await new Promise((resolve) => probe.close(resolve))
  const settings = await rpc('channel.settings', { patch: { enabled: true, port } })
  assert.equal(settings.runtime.listening, true)
  const newsChan = await rpc('channel.create', { name: 'Telegram-Collector', engine: { kind: 'external', location: 'local', name: 'bupt208' } })
  const src = await rpc('channel.source-add', { plugin: 'telegram', locator: 'test_bupt208', channelId: newsChan.id })
  const collector = await rpc('channel.collector-add', { name: 'bupt208-test', channelId: newsChan.id })
  const httpRes = await fetch(`http://127.0.0.1:${port}/api/channels/collector`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${collector.token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      cmd: 'channel.publish',
      args: {
        sourceId: src.id,
        externalId: 'bupt208-post-1',
        publishedAt: Date.now() - 5000,
        title: 'BUPT208 Recovery Test',
        body: 'Freshly crawled news item from bupt208.',
      },
    }),
  })
  const pubJson = await httpRes.json()
  assert.equal(httpRes.status, 200, `Collector HTTP status must be 200, got ${httpRes.status}: ${JSON.stringify(pubJson)}`)
  assert.equal(pubJson.ok, true, `Collector publish failed: ${JSON.stringify(pubJson)}`)
  assert.equal(pubJson.data.status, 'created')

  console.log('BOT_CHANNELS_AND_COLLECTOR_CORE_TEST: PASS')
} finally {
  if (f) await f.close().catch(() => {})
  fs.rmSync(temp, { recursive: true, force: true })
}
