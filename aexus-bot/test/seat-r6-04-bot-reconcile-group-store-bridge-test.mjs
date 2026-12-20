// Seat 04 Round 6 Regression Suite (R6-REL-02, R6-REL-03, R6-REL-04):
// 1. R6-REL-02: onIncomingBotMessage reconciles 'uncertain' and stale 'sending' bot user messages
//    even when revision and turnId already match (both text and attachment-bearing paths), with 0 duplicates.
// 2. R6-REL-03: saveChatMessagesAsync tracks committed baselines and serializes overlapping batches per groupId
//    so rejected messages from a failed write never leak into memory or persisted disk state.
// 3. R6-REL-04: GrokNativeDriver.documentDownloadUrls LRU cap + clearAuthCache(), DotNativeTransport.failedAttachmentUntil
//    TTL pruning + size cap + clear on close, and serialized acquire/releaseFocusEmulation CDP command ordering.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { build as esbuild } from 'esbuild'

const require = createRequire(import.meta.url)
const root = path.resolve(import.meta.dirname, '..')

const tempHome = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'seat-r6-04-home-')))
process.env.AEXUS_BOT_HOME = tempHome
process.env.AEXUS_BOT_HEADLESS = '1'
process.env.AEXUS_BOT_HIDDEN = '1'
process.env.AEXUS_BOT_DISABLE_LOCAL_APP_CREDS = '1'
process.env.AEXUS_BOT_DISABLE_BOT_SYNC = '1'

let passed = 0
function pass(label) {
  passed += 1
  console.log(`PASS [${passed}] ${label}`)
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const uncaughtExceptions = []
const unhandledRejections = []
const onUncaughtException = (err) => uncaughtExceptions.push(err)
const onUnhandledRejection = (reason) => unhandledRejections.push(reason)
process.on('uncaughtException', onUncaughtException)
process.on('unhandledRejection', onUnhandledRejection)

function assertZeroProcessErrors(context) {
  assert.equal(
    uncaughtExceptions.length,
    0,
    `Expected 0 uncaughtException during ${context}, got: ${uncaughtExceptions.map((e) => e?.stack || String(e)).join('\n')}`,
  )
  assert.equal(
    unhandledRejections.length,
    0,
    `Expected 0 unhandledRejection during ${context}, got: ${unhandledRejections.map((e) => e?.stack || String(e)).join('\n')}`,
  )
}

function makeChatMessage(index, extra = {}) {
  return {
    id: `gm_msg_${index}`,
    sequence: index,
    createdAt: 1_700_000_000_000 + index * 1000,
    author: { kind: 'operator' },
    authorName: 'You',
    text: `message ${index}`,
    kind: 'message',
    mentions: [],
    deliveries: [],
    clientMessageId: `cm_${index}`,
    fingerprint: `fp_${index}`,
    ...extra,
  }
}

function createStubbedFocusView(key = 'web:r6-04-focus') {
  const wcEmitter = new EventEmitter()
  const dbgEmitter = new EventEmitter()
  let attached = false
  let attachCalls = 0
  let detachCalls = 0
  const cdpCommands = []
  let cdpImpl = async (method, params) => {
    cdpCommands.push({ method, params })
    return {}
  }

  const dbg = {
    on: dbgEmitter.on.bind(dbgEmitter),
    once: dbgEmitter.once.bind(dbgEmitter),
    removeListener: dbgEmitter.removeListener.bind(dbgEmitter),
    emit: dbgEmitter.emit.bind(dbgEmitter),
    isAttached: () => attached,
    attach(version) {
      assert.equal(version, '1.3')
      attachCalls += 1
      attached = true
    },
    detach() {
      detachCalls += 1
      attached = false
    },
    sendCommand(method, params) {
      return Promise.resolve().then(async () => {
        if (!attached) throw new Error(`Debugger not attached during ${method}`)
        return await cdpImpl(method, params)
      })
    },
  }

  const wc = {
    on: wcEmitter.on.bind(wcEmitter),
    once: wcEmitter.once.bind(wcEmitter),
    removeListener: wcEmitter.removeListener.bind(wcEmitter),
    debugger: dbg,
    isDestroyed: () => false,
    executeJavaScript: async () => true,
    executeJavaScriptInIsolatedWorld: async () => true,
  }

  const entry = {
    key,
    providerId: 'chatgpt',
    partition: 'persist:chats-chatgpt',
    view: { webContents: wc },
    url: 'https://chatgpt.com/',
    createdAt: new Date().toISOString(),
    lastUsedAt: Date.now(),
    attached: false,
    debuggerAttached: false,
    focusEmulationHeld: 0,
    networkEnabled: false,
    wsBridgeReady: false,
    streamTapBindingReady: false,
    streamTapInjected: false,
    taps: new Map(),
    webSockets: new Map(),
    requestsById: new Map(),
    wsUrlsById: new Map(),
    activeTapStreamsByUrl: new Map(),
    recentTapUrls: new Map(),
    tapQueue: Promise.resolve(),
    debuggerListener: undefined,
    detachListener: undefined,
  }

  return {
    ctx: { views: new Map([[key, entry]]) },
    entry,
    wc,
    cdpCommands,
    getStats: () => ({ attached, attachCalls, detachCalls }),
    setCdpImpl: (fn) => {
      cdpImpl = fn
    },
  }
}

const origWriteFile = fs.promises.writeFile
const origRename = fs.promises.rename

try {
  fs.symlinkSync(path.join(root, 'node_modules'), path.join(tempHome, 'node_modules'), 'dir')
  const entryTs = path.join(tempHome, 'seat-r6-04-entry.ts')
  const bundleCjs = path.join(tempHome, 'seat-r6-04-bundle.cjs')
  fs.writeFileSync(
    entryTs,
    `
export * as watchesMod from ${JSON.stringify(path.join(root, 'src/main/bot-workers-watches.ts'))}
export * as botClient from ${JSON.stringify(path.join(root, 'src/main/bot-bridge/client.ts'))}
export * as groupStore from ${JSON.stringify(path.join(root, 'src/main/chat-group-store.ts'))}
export * as grokDriverMod from ${JSON.stringify(path.join(root, 'src/main/chats/native/grok-driver.ts'))}
export * as dotNativeMod from ${JSON.stringify(path.join(root, 'src/main/bot-bridge/dot-native.ts'))}
export * as dotAttachMod from ${JSON.stringify(path.join(root, 'src/main/bot-bridge/dot-native-attachments.ts'))}
export * as hostViews from ${JSON.stringify(path.join(root, 'src/main/bot-bridge/electron-host-views.ts'))}
`,
    'utf8',
  )

  await esbuild({
    entryPoints: [entryTs],
    outfile: bundleCjs,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node22',
    packages: 'external',
    plugins: [
      {
        name: 'stub-electron',
        setup(b) {
          b.onResolve({ filter: /^electron$/ }, () => ({ path: 'electron', namespace: 'stub-electron' }))
          b.onLoad({ filter: /.*/, namespace: 'stub-electron' }, () => ({
            contents: 'module.exports = {}',
            loader: 'js',
          }))
        },
      },
    ],
    logLevel: 'silent',
  })

  const {
    watchesMod,
    botClient,
    groupStore,
    grokDriverMod,
    dotNativeMod,
    dotAttachMod,
    hostViews,
  } = require(bundleCjs)

  // ===========================================================================
  // 1. R6-REL-02: Reconcile 'uncertain' & Stale 'sending' Bot Messages
  // ===========================================================================
  {
    const groupId = `cg_${randomUUID()}`
    const now = Date.now()
    groupStore.persistCatalog(
      [
        {
          id: groupId,
          name: 'Dot Worker R6',
          memberIds: [],
          createdAt: now,
          updatedAt: now,
          revision: 1,
          readSequence: 0,
          lastIncomingSequence: 0,
          bot: {
            provider: 'dots',
            remoteId: 'room_r6_04',
            nativeId: 'room_r6_04',
            kind: 'private',
            role: 'worker',
            transport: 'native',
            initialized: true,
            connection: 'connected',
          },
        },
      ],
      true,
    )

    // 1a. Outgoing message echoes while activeSendingEntryIds contains it -> remains 'sending' with remote revision + turnId,
    //     then remoteSend times out -> marked 'uncertain', then replay with SAME revision + turnId reconciles to 'accepted'.
    const reqId1 = randomUUID()
    const entryId1 = `gm_${randomUUID()}`
    watchesMod.activeSendingEntryIds.add(entryId1)
    groupStore.saveChatMessages(
      groupId,
      [
        {
          id: entryId1,
          sequence: 1,
          createdAt: now,
          author: { kind: 'operator' },
          authorName: 'You',
          text: 'Check deployment metrics',
          kind: 'message',
          mentions: [],
          deliveries: [],
          clientMessageId: 'cm_uncertain_1',
          fingerprint: 'fp_uncertain_1',
          bot: {
            remoteId: reqId1,
            revision: 'fp_uncertain_1',
            requestId: reqId1,
            delivery: 'sending',
          },
        },
      ],
      'sync',
    )

    const echoedUserMsg = {
      id: 'remote_msg_1',
      revision: 'rev_remote_1',
      version: 1,
      cursor: 'cur_1',
      role: 'user',
      text: 'Check deployment metrics',
      createdAt: now + 50,
      requestId: reqId1,
      turnId: 'turn_1',
      files: [],
    }

    // Echo arrives while remoteSend is still in flight
    await watchesMod.onIncomingBotMessage(groupId, echoedUserMsg)
    let rows = groupStore.messagesReadOnly(groupId)
    assert.equal(rows.length, 1)
    assert.equal(rows[0].bot?.remoteId, 'remote_msg_1')
    assert.equal(rows[0].bot?.revision, 'rev_remote_1')
    assert.equal(rows[0].bot?.turnId, 'turn_1')
    assert.equal(rows[0].bot?.delivery, 'sending', 'Must stay sending while activeSendingEntryIds still holds entry')

    // Simulate remoteSend timeout transitioning delivery -> 'uncertain'
    watchesMod.activeSendingEntryIds.delete(entryId1)
    const timedOut = structuredClone(rows)
    timedOut[0].bot = { ...timedOut[0].bot, delivery: 'uncertain', error: 'Send timed out after 25s' }
    groupStore.saveChatMessages(groupId, timedOut, 'sync')

    // Replay arrives with IDENTICAL revision + turnId -> MUST reconcile to 'accepted' and clear error!
    await watchesMod.onIncomingBotMessage(groupId, echoedUserMsg)
    rows = groupStore.messagesReadOnly(groupId)
    assert.equal(rows.length, 1, 'Reconciliation must not create duplicate entries')
    assert.equal(rows[0].id, entryId1)
    assert.equal(rows[0].bot?.delivery, 'accepted', 'Uncertain delivery must reconcile to accepted on replay')
    assert.equal(rows[0].bot?.error, undefined, 'Reconciled message must clear timeout error')

    // 1b. Simulate stale 'sending' persisted across Core restart (activeSendingEntryIds is empty) with matching revision + turnId
    const entryId2 = `gm_${randomUUID()}`
    const reqId2 = randomUUID()
    const currentRows = groupStore.messages(groupId)
    currentRows.push({
      id: entryId2,
      sequence: 2,
      createdAt: now + 1000,
      author: { kind: 'operator' },
      authorName: 'You',
      text: 'Stale sending across restart',
      kind: 'message',
      mentions: [],
      deliveries: [],
      clientMessageId: 'cm_stale_sending_2',
      fingerprint: 'fp_stale_2',
      bot: {
        remoteId: 'remote_msg_2',
        revision: 'rev_remote_2',
        version: 1,
        requestId: reqId2,
        turnId: 'turn_2',
        delivery: 'sending',
      },
    })
    groupStore.saveChatMessages(groupId, currentRows, 'sync')
    assert.equal(watchesMod.activeSendingEntryIds.has(entryId2), false)

    // Verify connect() also excludes un-reconciled stale 'sending' / 'uncertain' IDs from watch knownIds
    let observedKnownIds = null
    const stubTransport = {
      id: 'r6-04-stub-dots',
      supports: (p) => p === 'dots',
      isReady: () => true,
      directory: async () => [],
      surface: async () => {},
      history: async () => [],
      send: async () => ({ id: 'ok', accepted: true }),
      stop: async () => ({ stopped: true }),
      upload: async () => '{}',
      readAttachment: async () => ({ bytes: Buffer.from('hello'), mimeType: 'text/plain', name: 'note.txt' }),
      composerOptions: async () => [],
      watch: async (_binding, opts) => {
        observedKnownIds = opts.knownIds
        return () => {}
      },
    }
    botClient.registerBotTransport(stubTransport)
    try {
      watchesMod.setWatchesStopped(false)
      await watchesMod.connect(groupId)
      assert.ok(observedKnownIds instanceof Set)
      assert.equal(observedKnownIds.has('remote_msg_1'), true, 'Accepted message should be in knownIds')
      assert.equal(
        observedKnownIds.has('remote_msg_2'),
        false,
        'Stale sending message must be excluded from knownIds so watch primeCursor replays it',
      )
      watchesMod.disconnect(groupId)
      watchesMod.setWatchesStopped(true)

      await watchesMod.onIncomingBotMessage(groupId, {
        id: 'remote_msg_2',
        revision: 'rev_remote_2',
        version: 1,
        cursor: 'cur_2',
        role: 'user',
        text: 'Stale sending across restart',
        createdAt: now + 1000,
        requestId: reqId2,
        turnId: 'turn_2',
        files: [],
      })
      rows = groupStore.messagesReadOnly(groupId)
      assert.equal(rows.length, 2)
      assert.equal(rows[1].id, entryId2)
      assert.equal(rows[1].bot?.delivery, 'accepted', 'Stale sending message must reconcile to accepted')

      // 1c. Attachment-bearing Dot message hitting the second guard (:297) with delivery: 'uncertain' & matching revision
      const entryId3 = `gm_${randomUUID()}`
      const withAttach = groupStore.messages(groupId)
      withAttach.push({
        id: entryId3,
        sequence: 3,
        createdAt: now + 2000,
        author: { kind: 'operator' },
        authorName: 'You',
        text: 'Attachment prompt',
        kind: 'message',
        mentions: [],
        deliveries: [],
        clientMessageId: 'remote:remote_msg_3',
        fingerprint: 'rev_remote_3',
        attachments: [
          {
            path: '@bot/remote_msg_3/file1',
            name: 'note.txt',
            bytes: 5,
            mimeType: 'text/plain',
            kind: 'file',
          },
        ],
        bot: {
          remoteId: 'remote_msg_3',
          revision: 'rev_remote_3',
          version: 1,
          turnId: 'turn_3',
          delivery: 'uncertain',
          error: 'Attachment ack uncertain',
          files: [{ id: 'f_3', name: 'note.txt', bytes: 5, mimeType: 'text/plain', remotePath: '{}' }],
        },
      })
      groupStore.saveChatMessages(groupId, withAttach, 'sync')

      await watchesMod.onIncomingBotMessage(groupId, {
        id: 'remote_msg_3',
        revision: 'rev_remote_3',
        version: 1,
        cursor: 'cur_3',
        role: 'user',
        text: 'Attachment prompt',
        createdAt: now + 2000,
        turnId: 'turn_3',
        files: [{ id: 'f_3', name: 'note.txt', bytes: 5, mimeType: 'text/plain', remotePath: '{}' }],
      })

      rows = groupStore.messagesReadOnly(groupId)
      assert.equal(rows.length, 3, 'Attachment reconciliation must not duplicate message')
      assert.equal(rows[2].id, entryId3)
      assert.equal(rows[2].bot?.delivery, 'accepted', 'Second guard (:297) must reconcile uncertain delivery to accepted')
      assert.equal(rows[2].bot?.error, undefined)
    } finally {
      watchesMod.stopWatchLifecycle()
      botClient.unregisterBotTransport(stubTransport.id)
    }

    assertZeroProcessErrors('R6-REL-02 reconciliation tests')
    pass('R6-REL-02: Uncertain and stale sending bot messages reconcile to accepted across text, restart, and attachment guards with 0 duplicates')
  }

  // ===========================================================================
  // 2. R6-REL-03: saveChatMessagesAsync Overlapping-Write Rollback & Leak Prevention
  // ===========================================================================
  {
    // 2a. Overlapping writes where Write 1 ([m1, m2]) fails while Write 2 ([...messagesReadOnly, m3]) succeeds:
    //     rejected m2 MUST NOT leak into persisted disk state or memory!
    {
      const gid = `cg_${randomUUID()}`
      const file = groupStore.historyFile(gid)
      const m1 = makeChatMessage(1)
      const m2 = makeChatMessage(2, { text: 'REJECTED_MSG_2' })
      const m3 = makeChatMessage(3, { text: 'COMMITTED_MSG_3' })
      groupStore.saveChatMessages(gid, [m1], 'sync')

      const write1Entered = deferred()
      const write1Gate = deferred()
      let writeAttempt = 0
      fs.promises.writeFile = async (target, ...rest) => {
        if (String(target).startsWith(file + '.')) {
          writeAttempt += 1
          if (writeAttempt === 1) {
            write1Entered.resolve()
            await write1Gate.promise
            throw new Error('Simulated write 1 ENOSPC failure')
          }
        }
        return origWriteFile(target, ...rest)
      }

      try {
        const p1 = groupStore.saveChatMessagesAsync(gid, [m1, m2])
        await write1Entered.promise

        // While write 1 is paused mid-flight, caller 2 reads current messagesReadOnly(gid) and appends m3
        const observedMidFlight = groupStore.messagesReadOnly(gid)
        const p2 = groupStore.saveChatMessagesAsync(gid, [...observedMidFlight, m3])

        // Release write 1 to fail
        write1Gate.resolve()
        await assert.rejects(p1, /Simulated write 1 ENOSPC failure/)
        await p2

        const memAfter = groupStore.messagesReadOnly(gid)
        const diskAfter = JSON.parse(fs.readFileSync(file, 'utf8'))
        assert.deepEqual(
          memAfter.map((m) => m.id),
          [m1.id, m3.id],
          'Rejected message m2 from failed write 1 must not remain in memory',
        )
        assert.deepEqual(
          diskAfter.map((m) => m.id),
          [m1.id, m3.id],
          'Rejected message m2 from failed write 1 must not leak onto disk via overlapping write 2',
        )
      } finally {
        fs.promises.writeFile = origWriteFile
      }
    }

    // 2b. Overlapping writes where BOTH Write 1 ([m1, m2]) AND Write 2 ([m1, m2, m3]) fail:
    //     rollback MUST restore committed baseline [m1] (NOT uncommitted staged1 [m1, m2]) and schedule 0 dirty timers!
    {
      const gid = `cg_${randomUUID()}`
      const file = groupStore.historyFile(gid)
      const m1 = makeChatMessage(1)
      const m2 = makeChatMessage(2, { text: 'REJECTED_BOTH_2' })
      const m3 = makeChatMessage(3, { text: 'REJECTED_BOTH_3' })
      groupStore.saveChatMessages(gid, [m1], 'sync')

      const write1Entered = deferred()
      const write1Gate = deferred()
      let writeAttempt = 0
      fs.promises.writeFile = async (target, ...rest) => {
        if (String(target).startsWith(file + '.')) {
          writeAttempt += 1
          if (writeAttempt === 1) {
            write1Entered.resolve()
            await write1Gate.promise
          }
          throw new Error(`Simulated failure #${writeAttempt}`)
        }
        return origWriteFile(target, ...rest)
      }

      try {
        const p1 = groupStore.saveChatMessagesAsync(gid, [m1, m2])
        await write1Entered.promise

        const p2 = groupStore.saveChatMessagesAsync(gid, [...groupStore.messagesReadOnly(gid), m3])
        write1Gate.resolve()

        await assert.rejects(p1, /Simulated failure #1/)
        await assert.rejects(p2, /Simulated failure #2/)
      } finally {
        fs.promises.writeFile = origWriteFile
      }

      // Wait past 16ms coalesced timer window and flush to confirm no background write resurrects staged1
      await sleep(40)
      await groupStore.flushAllPendingChatGroups()

      assert.deepEqual(
        groupStore.messagesReadOnly(gid).map((m) => m.id),
        [m1.id],
        'Memory must roll back to committed baseline [m1]',
      )
      assert.deepEqual(
        JSON.parse(fs.readFileSync(file, 'utf8')).map((m) => m.id),
        [m1.id],
        'Disk must remain at committed baseline [m1]',
      )
    }

    // 2c. Same-turn coalescing preserved + Write 1 succeeds while overlapping Write 2 fails -> rolls back to committed [m1, m2, m3]
    {
      const gid = `cg_${randomUUID()}`
      const file = groupStore.historyFile(gid)
      const m1 = makeChatMessage(1)
      const m2 = makeChatMessage(2)
      const m3 = makeChatMessage(3)
      const m4 = makeChatMessage(4)
      groupStore.saveChatMessages(gid, [m1], 'sync')

      let tempWrites = 0
      const origWf = fs.promises.writeFile
      fs.promises.writeFile = async (target, ...rest) => {
        if (String(target).startsWith(file + '.')) tempWrites += 1
        return origWf(target, ...rest)
      }
      try {
        const sameTurn1 = groupStore.saveChatMessagesAsync(gid, [m1, m2])
        const sameTurn2 = groupStore.saveChatMessagesAsync(gid, [m1, m2, m3])
        assert.equal(sameTurn1, sameTurn2, 'Same-turn saveChatMessagesAsync calls must coalesce onto the same batch promise')
        await Promise.all([sameTurn1, sameTurn2])
        assert.equal(tempWrites, 1, 'Same-turn coalesced batch must perform exactly 1 disk write')
        assert.deepEqual(
          JSON.parse(fs.readFileSync(file, 'utf8')).map((m) => m.id),
          [m1.id, m2.id, m3.id],
        )
      } finally {
        fs.promises.writeFile = origWf
      }

      // Now overlap successful write ([m1..m4]) with failing write ([m1..m5]) -> rolls back to [m1..m4]
      const m5 = makeChatMessage(5)
      const w1Entered = deferred()
      const w1Gate = deferred()
      let step = 0
      fs.promises.writeFile = async (target, ...rest) => {
        if (String(target).startsWith(file + '.')) {
          step += 1
          if (step === 1) {
            w1Entered.resolve()
            await w1Gate.promise
            return origWf(target, ...rest)
          }
          if (step === 2) {
            throw new Error('Write 2 failed after Write 1 committed')
          }
        }
        return origWf(target, ...rest)
      }
      try {
        const p1 = groupStore.saveChatMessagesAsync(gid, [m1, m2, m3, m4])
        await w1Entered.promise
        const p2 = groupStore.saveChatMessagesAsync(gid, [...groupStore.messagesReadOnly(gid), m5])
        w1Gate.resolve()
        await p1
        await assert.rejects(p2, /Write 2 failed after Write 1 committed/)
        assert.deepEqual(
          groupStore.messagesReadOnly(gid).map((m) => m.id),
          [m1.id, m2.id, m3.id, m4.id],
        )
        assert.deepEqual(
          JSON.parse(fs.readFileSync(file, 'utf8')).map((m) => m.id),
          [m1.id, m2.id, m3.id, m4.id],
        )
      } finally {
        fs.promises.writeFile = origWf
      }
    }

    assertZeroProcessErrors('R6-REL-03 group store tests')
    pass('R6-REL-03: saveChatMessagesAsync prevents overlapping-write leaks, rolls back to committed baseline, and preserves same-turn coalescing')
  }

  // ===========================================================================
  // 3. R6-REL-04: Bounded Maps (Grok & Dot) + Serialized Focus Emulation CDP Order
  // ===========================================================================
  {
    // 3a. GrokNativeDriver.documentDownloadUrls LRU cap (MAX_DOCUMENT_DOWNLOAD_URLS = 512) & clearAuthCache()
    {
      assert.equal(grokDriverMod.MAX_DOCUMENT_DOWNLOAD_URLS, 512)
      const driver = new grokDriverMod.GrokNativeDriver()
      const convId = 'conv_grok_lru_test'
      const totalDocs = 600

      const stubHost = {
        isAvailable: () => true,
        fetchInSession: async (_provider, url) => {
          if (url.includes('/response-node')) {
            return {
              ok: true,
              status: 200,
              headers: {},
              bodyText: JSON.stringify({
                title: 'Doc Cap Test',
                responseNodes: [{ responseId: 'resp_1' }],
              }),
            }
          }
          if (url.includes('/load-responses')) {
            const fileAttachments = Array.from({ length: totalDocs }, (_, idx) => ({
              fileId: `doc_${idx}`,
              fileName: `report_${idx}.pdf`,
              downloadUrl: `https://assets.grok.com/dl/doc_${idx}.pdf`,
            }))
            return {
              ok: true,
              status: 200,
              headers: {},
              bodyText: JSON.stringify({
                responses: [{ sender: 'assistant', message: 'Generated 600 documents', fileAttachments }],
              }),
            }
          }
          return { ok: false, status: 404, headers: {}, bodyText: '' }
        },
        fetchBinaryInSession: async (_provider, url) => ({
          ok: true,
          status: 200,
          headers: {},
          data: new Uint8Array(Buffer.from(`PDF_CONTENT:${url}`)),
        }),
        streamFetchInSession: async () => ({ ok: false, status: 404, headers: {}, url: '' }),
      }

      await driver.readConversation(stubHost, { remoteConversationId: convId })
      const internalMap = driver.documentDownloadUrls
      assert.equal(
        internalMap.size,
        grokDriverMod.MAX_DOCUMENT_DOWNLOAD_URLS,
        `documentDownloadUrls must be capped at ${grokDriverMod.MAX_DOCUMENT_DOWNLOAD_URLS}`,
      )

      // Oldest 88 entries (0..87) must be evicted; entry 88..599 must be retained
      const evicted = await driver.fetchReplyDocument(stubHost, {
        url: `https://grok.com/c/${convId}`,
        fileId: 'doc_0',
        name: 'report_0.pdf',
      })
      assert.equal(evicted, null, 'Oldest entry beyond MAX_DOCUMENT_DOWNLOAD_URLS must be evicted')

      // Touch doc_88 via fetchReplyDocument so LRU promotes it, then insert 1 new doc and confirm doc_88 survives while doc_89 evicts
      const touched = await driver.fetchReplyDocument(stubHost, {
        url: `https://grok.com/c/${convId}`,
        fileId: 'doc_88',
        name: 'report_88.pdf',
      })
      assert.ok(touched && Buffer.from(touched.dataBase64, 'base64').toString('utf8').includes('doc_88.pdf'))
      internalMap.set(`${convId}:doc_600`, 'https://assets.grok.com/dl/doc_600.pdf')
      assert.equal(internalMap.size, 512)
      assert.equal(internalMap.has(`${convId}:doc_88`), true, 'LRU-promoted entry must survive eviction')
      assert.equal(internalMap.has(`${convId}:doc_89`), false, 'Next oldest untouched entry must be evicted')

      // clearAuthCache() must clear documentDownloadUrls
      driver.clearAuthCache()
      assert.equal(internalMap.size, 0, 'clearAuthCache() must clear documentDownloadUrls')
      const afterClear = await driver.fetchReplyDocument(stubHost, {
        url: `https://grok.com/c/${convId}`,
        fileId: 'doc_599',
        name: 'report_599.pdf',
      })
      assert.equal(afterClear, null)
    }

    // 3b. DotNativeTransport.failedAttachmentUntil TTL pruning, size cap, and clear on close
    {
      let downloadApiCalls = 0
      const transport = new dotNativeMod.DotNativeTransport({
        origin: 'http://127.0.0.1:19999',
        accessToken: 'test_dot_token',
        forceDirectNode: true,
        fetchImpl: async (url) => {
          const u = String(url)
          if (u.includes('/files/') && u.endsWith('/download')) {
            downloadApiCalls += 1
            return new Response(JSON.stringify({ detail: 'not found' }), {
              status: 404,
              headers: { 'content-type': 'application/json' },
            })
          }
          if (u.includes('/celsius/ws/user')) {
            return new Response(JSON.stringify({}), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            })
          }
          if (u.includes('/messages')) {
            return new Response(JSON.stringify({ items: [] }), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            })
          }
          return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
        },
      })

      const failedMap = transport.failedAttachmentUntil
      const binding = {
        provider: 'dots',
        remoteId: 'room_12345678',
        nativeId: 'room_12345678',
        kind: 'private',
        role: 'worker',
      }

      // Seed 5 already-expired entries and verify readAttachment prunes them and records the new 404 entry
      const past = Date.now() - 1_000
      for (let i = 0; i < 5; i += 1) {
        failedMap.set(`expired_asset_${i}`, past - i)
      }
      await assert.rejects(
        () =>
          transport.readAttachment(binding, {
            id: 'f_missing_1',
            name: 'missing.png',
            bytes: 0,
            remotePath: JSON.stringify({ assetPointer: 'sediment://file_404_target' }),
          }),
        /Dot attachment download URL is unavailable/,
      )
      assert.equal(downloadApiCalls, 1)
      for (let i = 0; i < 5; i += 1) {
        assert.equal(failedMap.has(`expired_asset_${i}`), false, 'Expired entries must be pruned on read/write')
      }
      assert.equal(failedMap.has('file_404_target'), true)

      // Immediate second call within TTL hits negative cache without extra /files/.../download call
      await assert.rejects(
        () =>
          transport.readAttachment(binding, {
            id: 'f_missing_1',
            name: 'missing.png',
            bytes: 0,
            remotePath: JSON.stringify({ assetPointer: 'sediment://file_404_target' }),
          }),
        /Dot attachment download URL is unavailable/,
      )
      assert.equal(downloadApiCalls, 1, 'Unexpired negative cache entry must suppress redundant API call')

      // Insert > MAX_FAILED_ATTACHMENT_ENTRIES future entries and verify cap
      const future = Date.now() + 60_000
      for (let i = 0; i < dotAttachMod.MAX_FAILED_ATTACHMENT_ENTRIES + 60; i += 1) {
        failedMap.set(`capped_asset_${i}`, future)
      }
      assert.equal(
        failedMap.size,
        dotAttachMod.MAX_FAILED_ATTACHMENT_ENTRIES,
        `failedAttachmentUntil size must be capped at ${dotAttachMod.MAX_FAILED_ATTACHMENT_ENTRIES}`,
      )
      assert.equal(failedMap.has('capped_asset_0'), false, 'Oldest entry must be evicted when cap exceeded')

      // Closing watch clears failedAttachmentUntil, and transport.close() also clears
      const stopWatch = await transport.watch(binding, {})
      if (stopWatch.ready) await stopWatch.ready
      stopWatch()
      assert.equal(failedMap.size, 0, 'Closing Dot watch must clear failedAttachmentUntil')

      failedMap.set('temp_entry', Date.now() + 60_000)
      assert.equal(failedMap.size, 1)
      transport.close()
      assert.equal(failedMap.size, 0, 'transport.close() must clear failedAttachmentUntil')
    }

    // 3c. Concurrent withTransientFocusEmulation CDP command ordering & refcount integrity
    {
      const h = createStubbedFocusView('web:r6-04-focus-order')
      const aWorkEntered = deferred()
      const aWorkGate = deferred()
      const disableEntered = deferred()
      const disableGate = deferred()
      const bWorkOrder = []

      h.setCdpImpl(async (method, params) => {
        h.cdpCommands.push({ method, params })
        if (method === 'Emulation.setFocusEmulationEnabled' && params?.enabled === false && h.cdpCommands.length === 2) {
          disableEntered.resolve()
          await disableGate.promise
        }
        return {}
      })

      const pA = hostViews.withTransientFocusEmulation(h.ctx, 'web:r6-04-focus-order', async () => {
        aWorkEntered.resolve()
        await aWorkGate.promise
        return 'A'
      })
      await aWorkEntered.promise

      // Finish A's work so A enters releaseFocusEmulation and pauses inside { enabled: false }
      aWorkGate.resolve()
      await disableEntered.promise

      // While A's { enabled: false } CDP command is in-flight, B acquires transient focus emulation!
      const pB = hostViews.withTransientFocusEmulation(h.ctx, 'web:r6-04-focus-order', async (entry) => {
        bWorkOrder.push({ cdpCountAtBStart: h.cdpCommands.length, held: entry.focusEmulationHeld })
        return 'B'
      })

      // Give microtasks a chance to run: B MUST NOT have sent { enabled: true } or entered work while { enabled: false } is pending
      await sleep(25)
      assert.equal(h.cdpCommands.length, 2, 'B must not race { enabled: true } while { enabled: false } is in flight')
      assert.equal(bWorkOrder.length, 0, 'B work must wait until serialized { enabled: true } completes')

      // Release A's { enabled: false } -> B must now send { enabled: true }, run work, and release with { enabled: false }
      disableGate.resolve()
      const [resA, resB] = await Promise.all([pA, pB])
      assert.equal(resA, 'A')
      assert.equal(resB, 'B')
      assert.equal(bWorkOrder.length, 1)
      assert.equal(bWorkOrder[0].cdpCountAtBStart, 3, 'B must enter work strictly after its { enabled: true } completes')
      assert.deepEqual(
        h.cdpCommands,
        [
          { method: 'Emulation.setFocusEmulationEnabled', params: { enabled: true } },
          { method: 'Emulation.setFocusEmulationEnabled', params: { enabled: false } },
          { method: 'Emulation.setFocusEmulationEnabled', params: { enabled: true } },
          { method: 'Emulation.setFocusEmulationEnabled', params: { enabled: false } },
        ],
        'Focus emulation CDP commands must execute in strict serialized order without interleaving',
      )
      assert.equal(h.getStats().attachCalls, 1, 'Debugger must remain continuously attached across handoff')
      assert.equal(h.getStats().detachCalls, 1, 'Debugger must detach once after B finishes')
      assert.equal(h.entry.focusEmulationHeld, 0)

      // Also verify overlapping concurrent holders (A and B both inside work simultaneously):
      // A releasing first MUST NOT send { enabled: false } while B still holds focus emulation!
      const h2 = createStubbedFocusView('web:r6-04-focus-overlap')
      const a2Entered = deferred()
      const a2Gate = deferred()
      const b2Entered = deferred()
      const b2Gate = deferred()

      const pA2 = hostViews.withTransientFocusEmulation(h2.ctx, 'web:r6-04-focus-overlap', async () => {
        a2Entered.resolve()
        await a2Gate.promise
      })
      await a2Entered.promise

      const pB2 = hostViews.withTransientFocusEmulation(h2.ctx, 'web:r6-04-focus-overlap', async () => {
        b2Entered.resolve()
        await b2Gate.promise
      })
      await b2Entered.promise
      assert.equal(h2.entry.focusEmulationHeld, 2)

      // A2 exits first while B2 is still in work -> 0 { enabled: false } commands yet!
      a2Gate.resolve()
      await pA2
      assert.equal(h2.entry.focusEmulationHeld, 1)
      assert.equal(
        h2.cdpCommands.some((c) => c.params?.enabled === false),
        false,
        'Releasing first overlapping holder must not disable focus emulation while second holder is active',
      )

      b2Gate.resolve()
      await pB2
      assert.equal(h2.entry.focusEmulationHeld, 0)
      assert.equal(
        h2.cdpCommands.filter((c) => c.params?.enabled === false).length,
        1,
        'Last overlapping holder must disable focus emulation once on exit',
      )
      assert.equal(h2.getStats().detachCalls, 1)
    }

    assertZeroProcessErrors('R6-REL-04 bounded maps and focus emulation tests')
    pass('R6-REL-04: Grok documentDownloadUrls LRU cap + clear, Dot failedAttachmentUntil TTL pruning + cap + close, and serialized focus emulation CDP order verified')
  }

  console.log(`\nALL SEAT 04 ROUND 6 TESTS PASSED (${passed}/3)`)
} finally {
  process.off('uncaughtException', onUncaughtException)
  process.off('unhandledRejection', onUnhandledRejection)
  fs.promises.writeFile = origWriteFile
  fs.promises.rename = origRename
  fs.rmSync(tempHome, { recursive: true, force: true })
}
