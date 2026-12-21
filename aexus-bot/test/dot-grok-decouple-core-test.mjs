import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { fixtureCore } from './fixtures/headless-core.mjs'

const server = http.createServer(async (req, res) => {
  try {
    let raw = ''
    for await (const part of req) raw += part
    const url = req.url || '/'
    res.setHeader('content-type', 'application/json')
    if (url.startsWith('/backend-api/tbo/primary')) {
      res.end(JSON.stringify({ selection: { messaging_room_id: 'dot-profile-1', name: 'Primary Dot' } }))
      return
    }
    if (url.startsWith('/backend-api/')) {
      res.end(JSON.stringify({ messages: [], items: [] }))
      return
    }
    if (url.endsWith('/ListGrokBotAgents')) {
      res.end(JSON.stringify({ agents: [{ agentId: 'grok-1', name: 'Researcher', kind: 'GROK_BOT_AGENT_KIND_USER' }] }))
      return
    }
    if (url.endsWith('/ListGrokBotTranscriptEntries')) {
      res.end(JSON.stringify({ entries: [] }))
      return
    }
    res.end(JSON.stringify({}))
  } catch (err) {
    res.statusCode = 500
    res.end(JSON.stringify({ error: err.message }))
  }
})
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const baseOrigin = `http://127.0.0.1:${server.address().port}`

let f
try {
  f = await fixtureCore({
    AEXUS_BOT_CHATS_EXT_PORT: '0',
    AEXUS_BOT_DOT_ORIGIN: baseOrigin,
    AEXUS_BOT_DOT_TOKEN: 'dot-test-token',
    AEXUS_BOT_GROK_RPC_BASE: `${baseOrigin}/aiserver.v1.GrokBotService`,
    AEXUS_BOT_GROK_TOKEN: 'grok-test-token',
  })
  const rpc = async (token, cmd, args = {}) => {
    const reply = await f.request(token, cmd, args)
    assert.ok(reply.ok, `${cmd}: ${reply.error}`)
    return reply.data
  }
  const deny = async (token, cmd, args = {}) => {
    const reply = await f.request(token, cmd, args)
    assert.equal(reply.ok, false, `${cmd} must fail for unauthorized caller`)
  }

  const emp = await f.create('Coder', 'employee')
  const gov = await f.create('Gov', 'governor')
  const sec = await f.create('Sec', 'secretary')
  const empToken = await f.token(emp.id)
  const govToken = await f.token(gov.id)
  const secToken = await f.token(sec.id)

  const teamGroup = await rpc(null, 'chat.create', { name: 'Coders', members: [emp.id] })
  await rpc(null, 'bot.sync')
  const botList = await rpc(null, 'bot.list')
  const dot = botList.find((b) => b.bot.provider === 'dots')
  const grok = botList.find((b) => b.bot.provider === 'grok')
  assert.ok(dot && grok, 'Both synced bots exist natively without Chrome extension')

  // 1. view.open({ kind: 'messages', chatId: bot.id }) keeps messages view directly (no legacy chats view)
  const openedDot = await rpc(null, 'view.open', { kind: 'messages', chatId: dot.id })
  assert.equal(openedDot.kind, 'messages')
  assert.equal(openedDot.chatId, dot.id)

  // 2. CLI view select/open works and persists chatId across settings/close
  const viaCliOpen = await f.cli('view', 'open', 'messages', '--chat', grok.id)
  assert.equal(viaCliOpen.kind, 'messages')
  assert.equal(viaCliOpen.chatId, grok.id)
  await rpc(null, 'view.open', { kind: 'settings' })
  const closed = await rpc(null, 'view.close')
  assert.equal(closed.kind, 'messages')
  assert.equal(closed.chatId, grok.id)

  // 3. Stale message-navigation.json pointing to deleted/removed chatId is sanitized cleanly
  const msgNavFile = path.join(f.env.AEXUS_BOT_HOME, 'message-navigation.json')
  fs.writeFileSync(msgNavFile, JSON.stringify({ desktop: { kind: 'messages', chatId: 'deleted-nonexistent-bot' } }))
  const sanitized = await rpc(null, 'view.select', { id: 'messages' })
  assert.equal(sanitized.kind, 'messages')
  assert.equal(sanitized.chatId, undefined)

  // Regular agent group opens in messages
  const msgGroup = await rpc(null, 'view.open', { kind: 'messages', chatId: teamGroup.id })
  assert.equal(msgGroup.kind, 'messages')
  assert.equal(msgGroup.chatId, teamGroup.id)

  // 4. chat.delete & bot.delete on active g.bot clear active chatId cleanly
  await rpc(null, 'view.open', { kind: 'messages', chatId: dot.id })
  await rpc(null, 'chat.delete', { id: dot.id })
  const afterDelete = await rpc(null, 'view.get')
  assert.equal(afterDelete.kind, 'messages')
  assert.equal(afterDelete.chatId, undefined)

  await rpc(null, 'view.open', { kind: 'messages', chatId: grok.id })
  await rpc(null, 'bot.delete', { id: grok.id })
  const afterBotDelete = await rpc(null, 'view.get')
  assert.equal(afterBotDelete.kind, 'messages')
  assert.equal(afterBotDelete.chatId, undefined)
  const restoredGrok = await rpc(null, 'bot.restore', { id: grok.id })
  assert.equal(restoredGrok.id, grok.id)

  // 5. messenger.directory --type outsource backward compatibility & employee:<botId> upload-begin
  const outDir = await rpc(null, 'messenger.directory', { type: 'outsource' })
  assert.ok(outDir.entries.some((e) => e.key === `group:${grok.id}`))
  const upload = await rpc(null, 'messenger.upload-begin', {
    conversation: `employee:${grok.id}`,
    name: 'note.txt',
    bytes: 5,
  })
  assert.ok(upload.id)

  // 6. Secretary vs Governor/Employee parity on bot.* and deleted chats.* routes are absent
  await deny(null, 'chats.status')
  await deny(null, 'bot.browser-open')
  const secBots = await rpc(secToken, 'bot.list')
  assert.ok(secBots.some((b) => b.id === grok.id))
  const secAuth = await rpc(secToken, 'bot.auth-status', { providerId: 'grok' })
  assert.equal(secAuth.providers?.grokbot?.providerId, 'grokbot')

  await deny(empToken, 'bot.sync')
  await deny(govToken, 'bot.sync')

  const access = await rpc(null, 'bot.access', { id: grok.id })
  await rpc(null, 'bot.access', { id: grok.id, employeeIds: [emp.id], expectedRevision: access.revision })
  const empBots = await rpc(empToken, 'bot.list')
  assert.ok(empBots.some((b) => b.id === grok.id))
  assert.deepEqual(await rpc(govToken, 'bot.list'), [])

  console.log('PASS dot-grok-decouple-core: native Bots view routing, delete reset, upload normalization, outsource directory, and Secretary parity')
} finally {
  await f?.close()
  server.closeAllConnections()
  await new Promise((resolve) => server.close(resolve))
}
