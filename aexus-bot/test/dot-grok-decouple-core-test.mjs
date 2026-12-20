import assert from 'node:assert/strict'
import { createHmac, randomBytes } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { WebSocket } from 'ws'
import { fixtureCore } from './fixtures/headless-core.mjs'

const bots = {
  dots: { messagingId: 'dot-1', nativeId: 'dot-profile-1', name: 'Primary Dot', kind: 'private', url: 'https://chatgpt.com/dots/dot-1' },
  grok: { messagingId: 'grok-1', nativeId: 'grok-1', name: 'Researcher', kind: 'private', url: 'https://grok.com/c/grok-1' },
}

let f, chrome
try {
  f = await fixtureCore({ AEXUS_BOT_CHATS_EXT_PORT: '0' })
  const { extensionPort } = await f.cli('chats', 'status')
  const pairingToken = JSON.parse(
    fs.readFileSync(path.join(f.env.AEXUS_BOT_HOME, 'chats-web', 'ext-bridge-token.json'), 'utf8'),
  ).token
  chrome = new WebSocket(`ws://127.0.0.1:${extensionPort}/ext-ws`)
  chrome.on('message', payload => {
    const msg = JSON.parse(payload)
    if (msg?.type === 'challenge') {
      const clientNonce = randomBytes(16).toString('hex')
      const authProof = createHmac('sha256', pairingToken)
        .update(`client:${msg.serverNonce}:${clientNonce}`, 'utf8')
        .digest('hex')
      chrome.send(JSON.stringify({ type: 'hello', client: 'fixture-chrome', version: '1.0.0', clientNonce, authProof }))
      return
    }
    const { id, method, params } = msg
    if (id === undefined) return
    let result = {}
    if (method === 'botPage') {
      if (params.operation === 'directory') result = [bots[params.provider]]
      if (params.operation === 'history') result = []
    }
    chrome.send(JSON.stringify({ id, ok: true, result }))
  })
  await new Promise((resolve, reject) => { chrome.once('open', resolve); chrome.once('error', reject) })
  await f.until(async () => (await f.cli('chats', 'status')).extensionConnected, 'Chrome connected')
  const rpc = async (token, cmd, args = {}) => {
    const reply = await f.request(token, cmd, args)
    assert.ok(reply.ok, `${cmd}: ${reply.error}`)
    return reply.data
  }
  const deny = async (token, cmd, args = {}) => {
    const reply = await f.request(token, cmd, args)
    assert.equal(reply.ok, false, `${cmd} must fail for unauthorized caller`)
  }

  // Create employees (no retired group.add!)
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
  assert.ok(dot && grok, 'Both synced bots exist')

  // 1. view.open({ kind: 'messages', chatId: bot.id }) normalizes to chats / dot-grok / chatId
  const redirected = await rpc(null, 'view.open', { kind: 'messages', chatId: dot.id })
  assert.equal(redirected.kind, 'chats')
  assert.equal(redirected.chatsSubpage, 'dot-grok')
  assert.equal(redirected.chatId, dot.id)

  // 2. CLI view select/open --subpage works and persists chatsSubpage + chatId
  const viaCliOpen = await f.cli('view', 'open', 'chats', '--subpage', 'dot-grok', '--chat', grok.id)
  assert.equal(viaCliOpen.kind, 'chats')
  assert.equal(viaCliOpen.chatsSubpage, 'dot-grok')
  assert.equal(viaCliOpen.chatId, grok.id)

  const viaCliWeb = await f.cli('view', 'select', 'chats', '--subpage', 'web')
  assert.equal(viaCliWeb.kind, 'chats')
  assert.equal(viaCliWeb.chatsSubpage, 'web')
  assert.equal(viaCliWeb.chatId, undefined)

  // Switching back to dot-grok via view.select restores saved grok.id
  const backToDotGrok = await f.cli('view', 'select', 'chats', '--subpage', 'dot-grok')
  assert.equal(backToDotGrok.kind, 'chats')
  assert.equal(backToDotGrok.chatsSubpage, 'dot-grok')
  assert.equal(backToDotGrok.chatId, grok.id)

  // 3. returnTo & view.close preserve chatsSubpage + chatId
  await rpc(null, 'view.open', { kind: 'settings' })
  const closed = await rpc(null, 'view.close')
  assert.equal(closed.kind, 'chats')
  assert.equal(closed.chatsSubpage, 'dot-grok')
  assert.equal(closed.chatId, grok.id)

  // 4. Stale message-navigation.json pointing to g.bot is sanitized on view.select('messages')
  const msgNavFile = path.join(f.env.AEXUS_BOT_HOME, 'message-navigation.json')
  fs.writeFileSync(msgNavFile, JSON.stringify({ desktop: { kind: 'messages', chatId: dot.id } }))
  const sanitized = await rpc(null, 'view.select', { id: 'messages' })
  assert.equal(sanitized.kind, 'messages')
  assert.equal(sanitized.chatId, undefined)

  // Regular agent group still opens in messages, and rejects chats
  const msgGroup = await rpc(null, 'view.open', { kind: 'messages', chatId: teamGroup.id })
  assert.equal(msgGroup.kind, 'messages')
  assert.equal(msgGroup.chatId, teamGroup.id)
  await deny(null, 'view.open', { kind: 'chats', chatId: teamGroup.id })

  // 5. chat.delete & bot.delete on active g.bot reset to chats / dot-grok
  await rpc(null, 'view.open', { kind: 'chats', chatsSubpage: 'dot-grok', chatId: dot.id })
  await rpc(null, 'chat.delete', { id: dot.id })
  const afterDelete = await rpc(null, 'view.get')
  assert.equal(afterDelete.kind, 'chats')
  assert.equal(afterDelete.chatsSubpage, 'dot-grok')
  assert.equal(afterDelete.chatId, undefined)

  // Recreate a temporary bot for bot.delete view reset check before testing directory/parity on grok
  await rpc(null, 'view.open', { kind: 'chats', chatsSubpage: 'dot-grok', chatId: grok.id })
  await rpc(null, 'bot.delete', { id: grok.id })
  const afterBotDelete = await rpc(null, 'view.get')
  assert.equal(afterBotDelete.kind, 'chats')
  assert.equal(afterBotDelete.chatsSubpage, 'dot-grok')
  assert.equal(afterBotDelete.chatId, undefined)
  const restoredGrok = await rpc(null, 'bot.restore', { id: grok.id })
  assert.equal(restoredGrok.id, grok.id)

  // 6. messenger.directory --type outsource backward compatibility & employee:<botId> upload-begin
  const outDir = await rpc(null, 'messenger.directory', { type: 'outsource' })
  assert.ok(outDir.entries.some((e) => e.key === `group:${grok.id}`))
  const upload = await rpc(null, 'messenger.upload-begin', {
    conversation: `employee:${grok.id}`,
    name: 'note.txt',
    bytes: 5,
  })
  assert.ok(upload.id)

  // 7. Secretary vs Governor/Employee parity on Chats/Dot&Grok view & bot.*
  const secSelect = await rpc(secToken, 'view.select', { id: 'chats', chatsSubpage: 'dot-grok' })
  assert.equal(secSelect.kind, 'chats')
  const secOpen = await rpc(secToken, 'view.open', { kind: 'chats', chatsSubpage: 'dot-grok', chatId: grok.id })
  assert.equal(secOpen.chatId, grok.id)
  const secBots = await rpc(secToken, 'bot.list')
  assert.ok(secBots.some((b) => b.id === grok.id))

  await deny(govToken, 'view.select', { id: 'chats', chatsSubpage: 'dot-grok' })
  await deny(govToken, 'view.open', { kind: 'chats', chatsSubpage: 'dot-grok', chatId: grok.id })
  await deny(empToken, 'view.open', { kind: 'chats', chatsSubpage: 'dot-grok', chatId: grok.id })
  await deny(empToken, 'bot.sync')
  await deny(govToken, 'bot.sync')

  assert.deepEqual((await rpc(empToken, 'chats.list')).bots, [])
  const access = await rpc(null, 'bot.access', { id: grok.id })
  await rpc(null, 'bot.access', { id: grok.id, employeeIds: [emp.id], expectedRevision: access.revision })
  const discovered = (await f.call(empToken, 'chats', 'list')).bots
  assert.deepEqual(discovered.map(({ id, directEmployeeId }) => [id, directEmployeeId]), [[grok.id, grok.id]])
  assert.deepEqual((await rpc(govToken, 'chats.list')).bots, [])

  console.log('PASS dot-grok-decouple-core: view routing, stale message-nav sanitization, chat.delete reset, upload normalization, outsource directory, and Secretary parity')
} finally {
  chrome?.terminate()
  await f?.close()
}
