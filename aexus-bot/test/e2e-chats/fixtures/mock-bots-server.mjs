import assert from 'node:assert/strict'
import http from 'node:http'
import { pathToFileURL } from 'node:url'

export class MockBotsServer {
  constructor() {
    this.items = [
      {
        id: 'dot-one',
        nativeId: 'dot-profile-one',
        messagingId: 'dot-one',
        provider: 'dots',
        name: 'Primary Dot',
        description: 'Original Dot description',
        kind: 'private',
        paused: false,
        primary: true,
      },
      {
        id: 'dot-two',
        nativeId: 'dot-profile-two',
        messagingId: null,
        provider: 'dots',
        name: 'Second Dot',
        description: 'Another native Dot',
        kind: 'private',
        paused: false,
        primary: false,
      },
      {
        id: 'grok-one',
        provider: 'grok',
        name: 'Researcher',
        description: 'Original native instructions',
        title: 'Analyst',
        grokShape: 'blob',
        grokColor: 'black',
        kind: 'private',
      },
      {
        id: 'grok-two',
        provider: 'grok',
        name: 'Editor',
        description: 'Review text',
        kind: 'private',
      },
      {
        id: 'native-room',
        provider: 'grok',
        name: 'Native review group',
        description: 'Group goal',
        kind: 'group',
        members: ['grok-one', 'grok-two'],
      },
    ]
    this.messagesByKey = new Map([
      [
        'dot-profile-two',
        [
          {
            id: 'retained-dot-history',
            revision: 'v1',
            cursor: '1',
            role: 'assistant',
            text: 'Retained native Dot history',
            createdAt: 1700000000000,
            files: [],
          },
        ],
      ],
    ])
    this.uploads = new Map()
    this.calls = []
    this.offline = false
    this.server = null
    this.port = 0
  }

  get url() {
    return `http://127.0.0.1:${this.port}`
  }

  setOffline(flag) {
    this.offline = Boolean(flag)
  }

  getCalls(method = null) {
    return method ? this.calls.filter((c) => c.method === method) : [...this.calls]
  }

  _findItem(provider, nativeId) {
    return this.items.find((item) => item.provider === provider && (item.nativeId ?? item.id) === nativeId)
  }

  _bindingKey(binding = {}) {
    return binding.nativeId || binding.remoteId || binding.id || 'default'
  }

  async start() {
    if (this.server) return this.url
    this.server = http.createServer(async (req, res) => {
      try {
        let raw = ''
        for await (const part of req) raw += part
        const q = JSON.parse(raw || '{}')
        const a = q.args || {}
        this.calls.push(q)
        if (this.offline && q.method !== 'status') {
          res.writeHead(503, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: 'MockBotsServer offline' }))
          return
        }
        let result

        switch (q.method) {
          case 'list': {
            result = structuredClone(this.items.filter((item) => item.provider === a.provider))
            break
          }
          case 'status': {
            result = this.offline
              ? { issue: { kind: 'offline', message: 'MockBotsServer offline' }, checkedAt: Date.now() }
              : { issue: null, checkedAt: Date.now() }
            break
          }
          case 'messages': {
            const key = this._bindingKey(a.binding)
            result = structuredClone(this.messagesByKey.get(key) || [])
            break
          }
          case 'connect': {
            const item = this._findItem(a.provider, a.nativeId)
            if (!item) throw new Error(`Unknown native bot ${a.provider}:${a.nativeId}`)
            item.messagingId = item.messagingId || `room-${item.nativeId ?? item.id}`
            result = structuredClone(item)
            break
          }
          case 'configure': {
            const item = this._findItem(a.provider, a.nativeId)
            if (!item) throw new Error(`Unknown native bot ${a.provider}:${a.nativeId}`)
            if (a.provider === 'dots' && a.patch && 'description' in a.patch) {
              throw new Error('Dots does not support description updates')
            }
            Object.assign(item, a.patch)
            result = structuredClone(item)
            break
          }
          case 'members': {
            const item = this._findItem(a.provider, a.nativeId)
            if (!item) throw new Error(`Unknown native group ${a.provider}:${a.nativeId}`)
            item.members = [...(a.members || [])]
            result = { saved: true }
            break
          }
          case 'native-create': {
            const existing = this.items.find((i) => i.id === a.requestId || i.nativeId === a.requestId)
            if (existing) {
              result = structuredClone(existing)
              break
            }
            const created = {
              id: a.requestId,
              nativeId: a.requestId,
              messagingId: a.requestId,
              provider: a.provider,
              name: a.name,
              description: a.description,
              kind: a.kind || 'private',
              members: a.members,
              paused: false,
              primary: false,
            }
            this.items.push(created)
            result = structuredClone(created)
            break
          }
          case 'control': {
            const item = this._findItem(a.provider, a.nativeId)
            if (!item) throw new Error(`Unknown native bot ${a.provider}:${a.nativeId}`)
            if (a.provider === 'grok' && a.action === 'pause') throw new Error('Unsupported action pause for grok')
            if (a.provider === 'dots' && a.action === 'duplicate') throw new Error('Unsupported action duplicate for dots')
            if (a.action === 'pause' || a.action === 'resume') {
              item.paused = a.action === 'pause'
              result = { applied: true, paused: item.paused }
            } else if (a.action === 'primary') {
              for (const row of this.items.filter((r) => r.provider === 'dots')) row.primary = row === item
              result = { applied: true, primary: true }
            } else if (a.action === 'duplicate') {
              const copy = {
                ...structuredClone(item),
                id: a.requestId,
                nativeId: a.requestId,
                messagingId: a.requestId,
                name: `${item.name} copy`,
              }
              this.items.push(copy)
              result = structuredClone(copy)
            } else {
              result = { applied: true }
            }
            break
          }
          case 'native-delete': {
            const item = this._findItem(a.provider, a.nativeId)
            if (item) this.items.splice(this.items.indexOf(item), 1)
            result = { deleted: true }
            break
          }
          case 'create': {
            const remote = {
              id: a.id || `remote-${Date.now()}`,
              name: a.name,
              description: a.description || '',
              members: a.members || [],
            }
            result = remote
            break
          }
          case 'send': {
            const key = this._bindingKey(a.binding)
            const list = this.messagesByKey.get(key) || []
            const now = Date.now()
            const userMsg = {
              id: `u-${a.requestId || now}`,
              revision: String(list.length + 1),
              cursor: String(list.length + 1),
              role: 'user',
              text: a.text,
              createdAt: now,
              requestId: a.requestId,
              files: a.files || [],
            }
            const botMsg = {
              id: `b-${a.requestId || now}`,
              revision: String(list.length + 2),
              cursor: String(list.length + 2),
              role: 'assistant',
              text: `[mock-bot:${key}] Reply to: ${a.text}`,
              createdAt: now + 1,
              requestId: a.requestId,
              files: [],
            }
            list.push(userMsg, botMsg)
            this.messagesByKey.set(key, list)
            result = { id: userMsg.id, accepted: true }
            break
          }
          case 'upload': {
            const filePath = `/mock-uploads/${a.sha256 || Date.now()}-${a.name}`
            let rawBuf
            let totalSize
            if (typeof a.bytes === 'number' && Number.isFinite(a.bytes)) {
              totalSize = Math.max(0, Math.floor(Number(a.bytes) || 0))
              const synthLen = Math.min(totalSize, 65536)
              const seedByte = Number.parseInt(String(a.sha256 || '41').slice(0, 2), 16)
              rawBuf = Buffer.alloc(synthLen, Number.isFinite(seedByte) ? seedByte : 0x41)
            } else {
              rawBuf = Buffer.isBuffer(a.bytes) ? a.bytes : Buffer.from(String(a.bytes || ''), 'base64')
              totalSize = rawBuf.length
            }
            this.uploads.set(filePath, { name: a.name, data: rawBuf, totalSize, mimeType: 'application/octet-stream' })
            result = { path: filePath }
            break
          }
          case 'read': {
            const fileKey =
              typeof a.file === 'string'
                ? a.file
                : (a.file?.remotePath || a.file?.path || a.file?.id || '')
            const stored = this.uploads.get(fileKey)
            if (!stored) {
              throw new Error(`Unknown uploaded file ${typeof a.file === 'string' ? a.file : JSON.stringify(a.file)}`)
            }
            const offset = Number(a.offset || 0)
            const length = Number(a.length || stored.data.length)
            const slice = stored.data.subarray(offset, offset + length)
            result = {
              data: slice.toString('base64'),
              totalSize: stored.totalSize ?? stored.data.length,
              mimeType: stored.mimeType,
              name: stored.name,
            }
            break
          }
          default:
            throw new Error(`Unexpected bot-bridge method: ${q.method}`)
        }

        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify(result))
      } catch (err) {
        res.writeHead(500, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: err?.message || String(err) }))
      }
    })
    await new Promise((resolve) => this.server.listen(0, '127.0.0.1', resolve))
    this.port = this.server.address().port
    return this.url
  }

  async close() {
    if (!this.server) return
    this.server.closeAllConnections?.()
    await new Promise((resolve) => this.server.close(resolve))
    this.server = null
    this.port = 0
  }
}

async function runSelfTest() {
  const srv = new MockBotsServer()
  try {
    const baseUrl = await srv.start()
    const call = async (method, args = {}) => {
      const res = await fetch(baseUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ method, args }),
      })
      const body = await res.json()
      return { status: res.status, body }
    }

    const listGrok = await call('list', { provider: 'grok' })
    assert.equal(listGrok.status, 200)
    assert.equal(listGrok.body.length, 3)

    const status = await call('status', { binding: { nativeId: 'dot-profile-one' } })
    assert.equal(status.body.issue, null)

    const connected = await call('connect', { provider: 'dots', nativeId: 'dot-profile-two' })
    assert.equal(connected.body.messagingId, 'room-dot-profile-two')

    const configured = await call('configure', { provider: 'grok', nativeId: 'grok-one', patch: { name: 'Researcher v2' } })
    assert.equal(configured.body.name, 'Researcher v2')

    const members = await call('members', { provider: 'grok', nativeId: 'native-room', members: ['grok-one'] })
    assert.equal(members.body.saved, true)

    const created = await call('native-create', { provider: 'grok', name: 'NewGrok', description: 'Desc', kind: 'private', requestId: 'req-1' })
    assert.equal(created.body.nativeId, 'req-1')

    const ctrl = await call('control', { provider: 'grok', nativeId: 'req-1', action: 'duplicate', requestId: 'req-2' })
    assert.equal(ctrl.body.name, 'NewGrok copy')

    const del = await call('native-delete', { provider: 'grok', nativeId: 'req-2' })
    assert.equal(del.body.deleted, true)

    const remoteCreate = await call('create', { id: 'r1', name: 'Remote1', description: 'd', members: [] })
    assert.equal(remoteCreate.body.id, 'r1')

    const sendRes = await call('send', { binding: { nativeId: 'dot-profile-one' }, text: 'Hello Dot', requestId: 's1', files: [] })
    assert.equal(sendRes.body.accepted, true)

    const msgs = await call('messages', { binding: { nativeId: 'dot-profile-one' } })
    assert.equal(msgs.body.length, 2)

    const up = await call('upload', { binding: { nativeId: 'dot-profile-one' }, name: 'note.txt', bytes: Buffer.from('hello').toString('base64'), sha256: 'abc' })
    const rd = await call('read', { binding: { nativeId: 'dot-profile-one' }, file: up.body.path, offset: 0, length: 5 })
    assert.equal(Buffer.from(rd.body.data, 'base64').toString('utf8'), 'hello')

    // Verify numeric bytes upload contract matching src/main/bot-bridge/client.ts:110
    const upNum = await call('upload', { binding: { nativeId: 'dot-profile-one' }, name: 'report.pdf', bytes: 2048, sha256: 'deadbeef' })
    assert.equal(upNum.status, 200)
    const rdNum = await call('read', { binding: { nativeId: 'dot-profile-one' }, file: upNum.body.path, offset: 0, length: 2048 })
    assert.equal(rdNum.status, 200)
    assert.equal(rdNum.body.totalSize, 2048)
    assert.equal(Buffer.from(rdNum.body.data, 'base64').length, 2048)

    // Verify BotFile object contract matching src/main/bot-bridge/client.ts:149-150
    const rdBotFile = await call('read', {
      binding: { nativeId: 'dot-profile-one' },
      file: { id: 'f1', remotePath: upNum.body.path, name: 'report.pdf', bytes: 2048 },
      offset: 0,
      length: 2048,
    })
    assert.equal(rdBotFile.status, 200)
    assert.equal(rdBotFile.body.totalSize, 2048)
    assert.equal(rdBotFile.body.data, rdNum.body.data)

    // Verify setOffline(true) fails all 12 remote methods with 503 without mutating state
    const msgsBeforeOffline = srv.messagesByKey.get('dot-profile-one')?.length ?? 0
    srv.setOffline(true)
    const offStatus = await call('status', { binding: { nativeId: 'dot-profile-one' } })
    assert.equal(offStatus.status, 200)
    assert.equal(offStatus.body.issue.kind, 'offline')
    assert.equal(offStatus.body.issue.message, 'MockBotsServer offline')

    for (const [m, mArgs] of [
      ['list', { provider: 'dots' }],
      ['connect', { provider: 'dots', nativeId: 'dot-profile-one' }],
      ['configure', { provider: 'grok', nativeId: 'grok-one', patch: { name: 'ShouldNotMutate' } }],
      ['members', { provider: 'grok', nativeId: 'native-room', members: [] }],
      ['native-create', { provider: 'grok', name: 'OfflineBot', description: 'd', kind: 'private', requestId: 'off-1' }],
      ['control', { provider: 'dots', nativeId: 'dot-profile-one', action: 'pause', requestId: 'off-2' }],
      ['native-delete', { provider: 'grok', nativeId: 'grok-one' }],
      ['create', { id: 'off-r', name: 'OfflineRoom', description: 'd', members: [] }],
      ['send', { binding: { nativeId: 'dot-profile-one' }, text: 'Offline msg', requestId: 'off-s', files: [] }],
      ['messages', { binding: { nativeId: 'dot-profile-one' } }],
      ['upload', { binding: { nativeId: 'dot-profile-one' }, name: 'off.txt', bytes: 16, sha256: '00' }],
      ['read', { binding: { nativeId: 'dot-profile-one' }, file: upNum.body.path, offset: 0, length: 16 }],
    ]) {
      const r = await call(m, mArgs)
      assert.equal(r.status, 503, `Expected 503 when offline for ${m}, got ${r.status}`)
      assert.equal(r.body.error, 'MockBotsServer offline')
    }
    assert.equal(srv.messagesByKey.get('dot-profile-one')?.length ?? 0, msgsBeforeOffline)
    srv.setOffline(false)

    console.log('PASS mock-bots-server self-test: all 13 bot-bridge methods, numeric bytes upload, and offline 503 enforcement verified')
  } finally {
    await srv.close()
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href && process.argv.includes('--self-test')) {
  await runSelfTest()
}
