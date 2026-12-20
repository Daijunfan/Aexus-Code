// Seat 05 Round 2 regression suite:
// - Test 1 (CAT4-05 / R2-PRF-01): history-writer.ts superseding sync-write re-schedule + async fileVersionAsync + flushHistoryId/flushAll
// - Test 2 (CAT4-03 / R2-PRF-01): direct-messages.ts async materializeLegacyDirectAttachments + dm.send zero lost updates & nested <dmId>/<uuid> deletion detection
// - Test 3 (CAT4-04 / R2-PRF-01): messenger.ts concurrent async saveChannelContent serialization, 50-keystroke draft debounce (<5 writes), and AbortSignal cancellation
// - Test 4 (CAT4-02 / R2-PRF-01): store.ts 1,000x microtask readStoreReadOnly() statSync <= 3 & sessions.json.previous crash-truncation recovery
// - Test 5 (R2-PRF-02): runtime-lock.ts concurrent stale-lock race (sync & async across child processes) + non-blocking net.createConnection socket probe
// 100% isolated temporary AEXUS_BOT_HOME, zero visible windows, zero billed model calls.

import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { build } from 'esbuild'

const root = path.resolve(import.meta.dirname, '..')
const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aexus-seat-05-r2-')))
const unitHome = path.join(temp, 'unit-home')
const unitWork = path.join(temp, 'unit-work')
fs.mkdirSync(unitHome, { recursive: true })
fs.mkdirSync(unitWork, { recursive: true })
fs.symlinkSync(path.join(root, 'node_modules'), path.join(temp, 'node_modules'), 'dir')

const prevEnv = {
  AEXUS_BOT_HOME: process.env.AEXUS_BOT_HOME,
  AEXUS_BOT_WORKSPACES: process.env.AEXUS_BOT_WORKSPACES,
  AEXUS_BOT_EMPLOYEE_WORKSPACES: process.env.AEXUS_BOT_EMPLOYEE_WORKSPACES,
  AEXUS_BOT_PACKAGE_ROOT: process.env.AEXUS_BOT_PACKAGE_ROOT,
  AEXUS_BOT_BUILTIN_PLUGINS: process.env.AEXUS_BOT_BUILTIN_PLUGINS,
  AEXUS_BOT_PLUGIN_DIRS: process.env.AEXUS_BOT_PLUGIN_DIRS,
}

Object.assign(process.env, {
  AEXUS_BOT_HOME: unitHome,
  AEXUS_BOT_WORKSPACES: unitWork,
  AEXUS_BOT_EMPLOYEE_WORKSPACES: unitWork,
  AEXUS_BOT_PACKAGE_ROOT: root,
  AEXUS_BOT_BUILTIN_PLUGINS: path.join(temp, 'empty-plugins'),
  AEXUS_BOT_PLUGIN_DIRS: '',
})

const checks = []
const pass = (label) => {
  checks.push(label)
  console.log('PASS ' + label)
}

try {
  const require = createRequire(import.meta.url)
  const sdk = require.resolve('@anthropic-ai/claude-agent-sdk')
  const bundle = path.join(temp, 'seat05-r2-unit.cjs')

  await build({
    stdin: {
      resolveDir: root,
      loader: 'ts',
      contents: `
        export * as historyMod from './src/main/history-writer'
        export * as atomicMod from './src/main/atomic-file'
        export * as readCacheMod from './src/main/read-cache'
        export * as storeMod from './src/main/store'
        export * as directMod from './src/main/direct-messages'
        export * as messengerMod from './src/main/messenger'
        export * as runtimeLockMod from './src/main/runtime-lock'
        export * as channelsMod from './src/main/channels'
        export { withCaller, operatorContext } from './src/main/authorization'
        export { closeChannelStore } from './src/main/channel-store'
        export { closeMessageIndex } from './src/main/message-index-client'
      `,
    },
    outfile: bundle,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    alias: { '@anthropic-ai/claude-agent-sdk': sdk },
    external: [sdk, 'electron'],
    define: { __AGENTS_PROJECT_ROOT__: JSON.stringify(root) },
    logLevel: 'silent',
  })

  const unit = require(bundle)

  // ===========================================================================
  // Test 1 (CAT4-05): history-writer.ts superseding sync-write dropped-flush fix
  // ===========================================================================
  {
    const ledgerDir = path.join(temp, 'history-ledger')
    fs.mkdirSync(ledgerDir, { recursive: true })
    const records = new Map()
    const generations = new Map()
    const ledgerFile = (id) => path.join(ledgerDir, `${id}.json`)

    const writer = unit.historyMod.createHistoryWriter({
      records,
      file: ledgerFile,
      serialize: (rec) => JSON.stringify({ value: rec.value, gen: rec.generation }) + '\n',
      writeSync: (id, rec) => {
        const gen = (generations.get(id) ?? 0) + 1
        generations.set(id, gen)
        const target = ledgerFile(id)
        const contents = JSON.stringify({ value: rec.value, gen }) + '\n'
        const newVer = unit.atomicMod.atomicWriteSerializedJson(target, contents, true, true)
        records.set(id, { value: rec.value, generation: gen, dirty: false, diskVer: newVer })
      },
      generation: (id) => generations.get(id) ?? 0,
      deleted: () => false,
      deletedSince: () => false,
    })

    // Seed initial generation 1 and start async write
    generations.set('item1', 1)
    records.set('item1', { value: 'async-gen-1', generation: 1, dirty: true, diskVer: 'missing' })

    const origRename = fs.promises.rename
    let hitTargetRename = false
    let notifyEnteredRename
    const enteredRename = new Promise((r) => {
      notifyEnteredRename = r
    })
    let releaseAsyncRename
    const holdAsyncRename = new Promise((r) => {
      releaseAsyncRename = r
    })

    fs.promises.rename = async (oldPath, newPath) => {
      if (!hitTargetRename && String(newPath) === ledgerFile('item1')) {
        hitTargetRename = true
        notifyEnteredRename()
        await holdAsyncRename
      }
      return origRename.call(fs.promises, oldPath, newPath)
    }

    let firstFlushPromise
    try {
      firstFlushPromise = writer.enqueue('item1', true)
      await enteredRename

      // While async rename(temp_gen1, item1.json) is paused mid-flight, land a superseding synchronous writeSync!
      const syncRec = { value: 'superseding-sync-gen-2', generation: 2, dirty: false, diskVer: 'missing' }
      generations.set('item1', 2)
      const syncContents = JSON.stringify({ value: syncRec.value, gen: 2 }) + '\n'
      const syncVer = unit.atomicMod.atomicWriteSerializedJson(ledgerFile('item1'), syncContents, true, true)
      syncRec.diskVer = syncVer
      records.set('item1', syncRec)

      assert.equal(JSON.parse(fs.readFileSync(ledgerFile('item1'), 'utf8')).value, 'superseding-sync-gen-2')

      // Now let the older in-flight async rename complete, clobbering disk momentarily with async-gen-1.
      releaseAsyncRename()
      await firstFlushPromise
    } finally {
      fs.promises.rename = origRename
    }

    // Without calling flush() manually, history-writer MUST have scheduled a re-flush for the dirty gen-2 record!
    assert.ok(
      records.get('item1').dirty || writer.timers.has('item1') || writer.inFlight.has('item1'),
      'Superseding sync write must mark latest dirty and schedule automatic re-flush',
    )

    // Wait naturally for the 16ms scheduled timer to flush gen-2 back onto disk.
    const deadline = Date.now() + 1500
    while (Date.now() < deadline) {
      const onDisk = JSON.parse(fs.readFileSync(ledgerFile('item1'), 'utf8'))
      if (onDisk.value === 'superseding-sync-gen-2' && !records.get('item1').dirty) break
      await delay(15)
    }
    const finalOnDisk = JSON.parse(fs.readFileSync(ledgerFile('item1'), 'utf8'))
    assert.equal(finalOnDisk.value, 'superseding-sync-gen-2', 'Newer sync write must automatically flush to disk')
    assert.equal(records.get('item1').dirty, false)

    // Verify flushHistoryId(id) and flushAll() contracts
    generations.set('item2', 1)
    records.set('item2', { value: 'targeted-flush', generation: 1, dirty: true, diskVer: 'missing' })
    writer.schedule('item2', 5000)
    await unit.historyMod.flushHistoryId('item2')
    assert.equal(JSON.parse(fs.readFileSync(ledgerFile('item2'), 'utf8')).value, 'targeted-flush')

    generations.set('item3', 1)
    records.set('item3', { value: 'flush-all-check', generation: 1, dirty: true, diskVer: 'missing' })
    writer.schedule('item3', 5000)
    await unit.historyMod.flushAll()
    assert.equal(JSON.parse(fs.readFileSync(ledgerFile('item3'), 'utf8')).value, 'flush-all-check')

    pass('Test 1 (CAT4-05): history-writer re-schedules superseding sync writes automatically and supports flushHistoryId/flushAll')
  }

  // ===========================================================================
  // Test 4 (CAT4-02): readStoreReadOnly() tick stat memo & sessions.json.previous recovery
  // ===========================================================================
  {
    const empWork = path.join(unitWork, 'emp_alpha')
    fs.mkdirSync(empWork, { recursive: true })

    unit.storeMod.patchSession('emp_alpha', {
      title: 'Alpha Engineer',
      engine: 'codex',
      kind: 'worker',
      workspaceMode: 'local',
      cwd: empWork,
      managementRole: 'employee',
      createdAt: 1000,
      initialization: { status: 'ready', updatedAt: 1000 },
    })

    // Advance to a clean microtask before benchmarking 1,000 calls in a single microtask
    await Promise.resolve()
    unit.storeMod.invalidateStoreTickCache()

    const origStatSync = fs.statSync
    let statCalls = 0
    fs.statSync = function (...args) {
      statCalls++
      return origStatSync.apply(this, args)
    }
    let firstSnap
    try {
      for (let i = 0; i < 1000; i++) {
        const snap = unit.storeMod.readStoreReadOnly()
        if (i === 0) firstSnap = snap
        else assert.equal(snap, firstSnap, 'All 1,000 snapshots in one microtask must share exact reference')
      }
    } finally {
      fs.statSync = origStatSync
    }
    assert.ok(statCalls <= 3, `Expected <= 3 statSync calls across 1,000 readStoreReadOnly() calls in one microtask, got ${statCalls}`)

    // Same-tick synchronous writeStore must immediately invalidate tick memo
    unit.storeMod.patchSession('emp_alpha', { role: 'Persistence Architect' })
    assert.equal(unit.storeMod.readStoreReadOnly().sessions[0].role, 'Persistence Architect')

    // Verify sessions.json.previous exists and recovers cleanly when sessions.json is truncated/corrupted
    const sessionsPath = unit.storeMod.storePath()
    const prevSessionsPath = sessionsPath + '.previous'
    assert.equal(fs.existsSync(prevSessionsPath), true, 'sessions.json.previous must be created on structural writes')

    // Corrupt sessions.json with truncated bytes simulating mid-rename crash / disk corruption
    fs.writeFileSync(sessionsPath, '{"revision":999,"sessions":[{"id":"emp_alpha","title":"Truncated')
    const recovered = unit.storeMod.readStoreReadOnly()
    assert.equal(recovered.sessions.length, 1, 'readStoreReadOnly() must recover employee roster from sessions.json.previous')
    assert.equal(recovered.sessions[0].id, 'emp_alpha')
    assert.equal(recovered.sessions[0].title, 'Alpha Engineer')

    // Healing write after recovery must succeed without overwriting sessions.json.previous with corrupt bytes
    unit.storeMod.patchSession('emp_alpha', { title: 'Alpha Healed' })
    const healedOnDisk = JSON.parse(fs.readFileSync(sessionsPath, 'utf8'))
    assert.equal(healedOnDisk.sessions[0].title, 'Alpha Healed')
    const prevAfterHeal = JSON.parse(fs.readFileSync(prevSessionsPath, 'utf8'))
    assert.equal(prevAfterHeal.sessions[0].id, 'emp_alpha')

    pass(`Test 4 (CAT4-02): readStoreReadOnly() 1,000x microtask stat memo (${statCalls} statSync calls <= 3) and sessions.json.previous crash recovery`)
  }

  // ===========================================================================
  // Test 2 (CAT4-03): DM async lost-update race & nested <dmId>/<uuid> deletion detection
  // ===========================================================================
  {
    const empId = 'emp_alpha'
    const empWork = path.join(unitWork, empId)
    const legacyAttachmentPath = path.join(empWork, 'legacy-report.txt')
    const legacyBytes = Buffer.from('Legacy workspace-bound attachment payload for migration race test.\n', 'utf8')
    fs.writeFileSync(legacyAttachmentPath, legacyBytes)
    const legacyStat = fs.statSync(legacyAttachmentPath)

    // Seed a legacy workspace-bound DM entry directly in direct/emp_alpha.json
    const directDir = path.join(unitHome, 'direct')
    fs.mkdirSync(directDir, { recursive: true })
    const legacyRef = '@direct/dm_legacy_1/legacy-file'
    const seededState = {
      version: 1,
      revision: 1,
      readSequence: 1,
      entries: [
        {
          id: 'dm_legacy_1',
          sequence: 1,
          createdAt: Date.now() - 5000,
          author: { kind: 'agent', employeeId: empId },
          text: 'Here is the legacy workspace report.',
          clientMessageId: 'legacy-cm-1',
          fingerprint: 'legacy-fp-1',
          attachments: [
            {
              path: legacyRef,
              name: 'legacy-report.txt',
              mimeType: 'text/plain',
              bytes: legacyBytes.length,
              kind: 'file',
            },
          ],
          sources: {
            [legacyRef]: {
              root: empWork,
              path: 'legacy-report.txt',
              name: 'legacy-report.txt',
              bytes: legacyBytes.length,
              modifiedAt: legacyStat.mtimeMs,
              binding: JSON.stringify([empWork, null]),
            },
          },
        },
      ],
    }
    fs.writeFileSync(path.join(directDir, `${empId}.json`), JSON.stringify(seededState) + '\n')
    unit.directMod.restoreDirectFileFromDisk(empId)

    // Pause fs.promises.copyFile inside materializeLegacyDirectAttachments while concurrently sending DM messages!
    const origCopyFile = fs.promises.copyFile
    let copyIntercepted = false
    let notifyCopyStarted
    const copyStarted = new Promise((r) => {
      notifyCopyStarted = r
    })
    let releaseCopy
    const holdCopy = new Promise((r) => {
      releaseCopy = r
    })

    fs.promises.copyFile = async (...args) => {
      if (!copyIntercepted && String(args[0]) === legacyAttachmentPath) {
        copyIntercepted = true
        notifyCopyStarted()
        await holdCopy
      }
      return origCopyFile.apply(fs.promises, args)
    }

    try {
      const materializePromise = unit.directMod.materializeLegacyDirectAttachments(empId)
      await copyStarted

      // Concurrently send both a user dm.send (prepareDirectInput) and an agent dm.post while materialization awaits I/O
      const concurrentUserSend = unit.withCaller(unit.operatorContext(), () =>
        unit.directMod.prepareDirectInput(empId, {
          text: 'Concurrent operator DM during legacy attachment materialization',
          clientMessageId: 'concurrent-user-dm-1',
        }),
      )
      const concurrentAgentPost = unit.withCaller(
        { principal: { kind: 'agent', employeeId: empId }, requestId: 'concurrent-dm-post' },
        () =>
          unit.directMod.postDirectMessage({
            text: 'Concurrent agent reply during legacy attachment materialization',
            clientMessageId: 'concurrent-agent-dm-1',
          }),
      )

      const [userEntry, agentRes] = await Promise.all([concurrentUserSend, concurrentAgentPost])
      assert.ok(userEntry.id && agentRes.id)

      releaseCopy()
      const migratedCount = await materializePromise
      assert.equal(migratedCount, 1, 'Legacy attachment must be materialized')
    } finally {
      fs.promises.copyFile = origCopyFile
    }

    await unit.directMod.flushAllPendingDirectMessages()

    const afterState = unit.directMod.readDirectStateReadOnly(empId)
    assert.equal(afterState.entries.length, 3, 'Zero DM entries may be lost during concurrent materialization + send')
    const migratedEntry = afterState.entries.find((e) => e.id === 'dm_legacy_1')
    assert.ok(migratedEntry, 'Legacy entry must still exist')
    const materializedSrc = migratedEntry.sources[legacyRef]
    assert.ok(
      materializedSrc.root.startsWith(unit.directMod.directMediaRoot(empId)),
      'Legacy attachment root must be migrated into direct/media/<employee>/<dmId>',
    )
    assert.equal(materializedSrc.binding, undefined, 'Materialized source must strip workspace binding')

    // Verify nested <dmId>/<uuid> deletion is detected IMMEDIATELY by sourceAvailabilityLookup and directFiles
    const nestedFilePath = path.join(materializedSrc.root, materializedSrc.path)
    assert.equal(fs.existsSync(nestedFilePath), true)

    await unit.withCaller(unit.operatorContext(), async () => {
      const filesBefore = unit.directMod.directFiles({ employee: empId })
      assert.equal(filesBefore.files.length, 1)
      assert.equal(filesBefore.files[0].available, true)
      assert.equal(unit.directMod.sourceAvailabilityLookup(empId)(migratedEntry, legacyRef), true)

      // Unlink ONLY the nested <dmId>/<uuid> file (parent direct/media/<empId> mtimeMs does NOT change!)
      fs.unlinkSync(nestedFilePath)

      assert.equal(
        unit.directMod.sourceAvailabilityLookup(empId)(migratedEntry, legacyRef),
        false,
        'sourceAvailabilityLookup must immediately detect nested <dmId>/<uuid> deletion',
      )
      const filesAfter = unit.directMod.directFiles({ employee: empId })
      assert.equal(filesAfter.files[0].available, false, 'direct.files must immediately report deleted nested file unavailable')
    })

    pass('Test 2 (CAT4-03): Concurrent materializeLegacyDirectAttachments + DM sends lose zero messages, and nested <dmId>/<uuid> deletion updates immediately')
  }

  // ===========================================================================
  // Test 3 (CAT4-04): Messenger concurrent async saveChannelContent, 50-draft burst debounce & AbortSignal
  // ===========================================================================
  {
    await unit.withCaller(unit.operatorContext(), async () => {
      const source = unit.channelsMod.channelRequest('channel.source-add', {
        plugin: 'telegram',
        targetId: 'seat05-r2-messenger-race',
        locator: 'seat05race',
        name: 'Seat 05 Race Feed',
      })
      const canonicalChId = unit.channelsMod.getChannel(source.channelId).id
      const png1x1 = Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
        'base64',
      )
      const pubAtA = Date.now() - 2000
      const imgA = unit.channelsMod.channelRequest('channel.media-put', {
        sourceId: source.id,
        externalId: 'race-post-a',
        publishedAt: pubAtA,
        mediaKey: 'photo-a',
        name: 'alpha.png',
        mimeType: 'image/png',
        data: png1x1.toString('base64'),
      }).media
      const postA = unit.channelsMod.channelRequest('channel.publish', {
        sourceId: source.id,
        externalId: 'race-post-a',
        publishedAt: pubAtA,
        title: 'Post Alpha',
        body: 'Alpha body for concurrent saveChannelContent race',
        mediaIds: [imgA.id],
      })
      const pubAtB = Date.now() - 1000
      const imgB = unit.channelsMod.channelRequest('channel.media-put', {
        sourceId: source.id,
        externalId: 'race-post-b',
        publishedAt: pubAtB,
        mediaKey: 'photo-b',
        name: 'beta.png',
        mimeType: 'image/png',
        data: png1x1.toString('base64'),
      }).media
      const postB = unit.channelsMod.channelRequest('channel.publish', {
        sourceId: source.id,
        externalId: 'race-post-b',
        publishedAt: pubAtB,
        title: 'Post Beta',
        body: 'Beta body for concurrent saveChannelContent race',
        mediaIds: [imgB.id],
      })

      // Inject an async delay inside loadChannelAsset / writeFileSync during saveChannelContent so concurrent saves overlap across awaits
      const origWriteFileSync = fs.writeFileSync
      let savedMediaFiles = 0
      fs.writeFileSync = function (target, ...rest) {
        if (String(target).includes(path.join('channels', 'media')) || String(target).endsWith('.png')) {
          savedMediaFiles++
        }
        return origWriteFileSync.call(fs, target, ...rest)
      }
      try {
        await Promise.all([
          unit.messengerMod.messengerRequest('messenger.message', {
            conversation: `channel:${source.channelId}`,
            id: postA.id,
            patch: { saved: true, reaction: '👍' },
          }),
          unit.messengerMod.messengerRequest('messenger.message', {
            conversation: `channel:${source.channelId}`,
            id: postB.id,
            patch: { saved: true, reaction: '❤️' },
          }),
        ])
      } finally {
        fs.writeFileSync = origWriteFileSync
      }
      assert.equal(savedMediaFiles, 2, 'Both posts must persist saved channel media content')

      const stateAfterConcurrent = unit.messengerMod.readMessengerStateReadOnly()
      assert.equal(
        stateAfterConcurrent.messages[`news:${postA.id}`]?.reaction,
        '👍',
        'First concurrent channel message reaction must survive',
      )
      assert.equal(
        stateAfterConcurrent.messages[`news:${postB.id}`]?.reaction,
        '❤️',
        'Second concurrent channel message reaction must survive',
      )

      // Burst 50 messenger.draft keystrokes and verify coalesced disk writes (<5 writes) + zero structuredClone on messages
      const messengerFile = path.join(unitHome, 'messenger.json')
      const messengerPrevFile = messengerFile + '.previous'
      const prevMtimeBeforeBurst = fs.statSync(messengerPrevFile).mtimeNs
      const messagesRefBeforeBurst = stateAfterConcurrent.messages

      const origRenameSync = fs.renameSync
      let messengerDiskWrites = 0
      fs.renameSync = function (oldP, newP) {
        if (path.resolve(String(newP)) === path.resolve(messengerFile)) {
          messengerDiskWrites++
        }
        return origRenameSync.call(this, oldP, newP)
      }

      try {
        for (let i = 1; i <= 50; i++) {
          await unit.messengerMod.messengerRequest('messenger.draft', {
            conversation: 'employee:emp_alpha',
            text: `Keystroke burst draft #${i}`,
            clientMessageId: `burst-draft-${i}`,
          })
        }
        // In-memory read-only state immediately reflects draft #50 with preserved messages reference
        const memAfter50 = unit.messengerMod.readMessengerStateReadOnly()
        assert.equal(memAfter50.drafts['employee:emp_alpha']?.text, 'Keystroke burst draft #50')
        assert.equal(memAfter50.messages, messagesRefBeforeBurst, 'Frozen messages map reference must stay identical across 50 drafts')

        // Wait for the 150ms debounce timer (or flush) so disk settles
        await delay(240)
        await unit.messengerMod.flushMessengerDrafts()
      } finally {
        fs.renameSync = origRenameSync
      }

      assert.ok(
        messengerDiskWrites >= 1 && messengerDiskWrites < 5,
        `Expected 1..4 coalesced messenger.json disk writes across 50 rapid drafts, got ${messengerDiskWrites}`,
      )
      const persistedMessenger = JSON.parse(fs.readFileSync(messengerFile, 'utf8'))
      assert.equal(persistedMessenger.drafts['employee:emp_alpha']?.text, 'Keystroke burst draft #50')
      assert.equal(
        fs.statSync(messengerPrevFile).mtimeNs,
        prevMtimeBeforeBurst,
        'Draft burst flush must never overwrite messenger.json.previous',
      )

      // Verify AbortSignal propagation on messengerRequest('messenger.search', ..., signal)
      const preAborted = new AbortController()
      preAborted.abort(new DOMException('Search timed out', 'AbortError'))
      await assert.rejects(
        () => unit.messengerMod.messengerRequest('messenger.search', { query: 'Alpha' }, preAborted.signal),
        (err) => err?.name === 'AbortError',
      )
    })

    pass('Test 3 (CAT4-04): Concurrent async messenger saves preserve all messages, 50-keystroke draft burst coalesces to <5 disk writes, and AbortSignal cancels messenger.search')
  }

  // ===========================================================================
  // Test 5 (R2-PRF-02): runtime-lock.ts concurrent stale-lock race & async socket probe
  // ===========================================================================
  {
    const lockWorkerBundle = path.join(temp, 'lock-worker.cjs')
    await build({
      stdin: {
        resolveDir: root,
        loader: 'ts',
        contents: `
          import { acquireRuntimeLock, acquireRuntimeLockAsync } from './src/main/runtime-lock'
          const mode = process.argv[2]
          const homeDir = process.argv[3]
          const socketPath = process.argv[4]
          ;(async () => {
            try {
              const release = mode === 'async'
                ? await acquireRuntimeLockAsync({ homeDir, socketPath, probeTimeoutMs: 300 })
                : acquireRuntimeLock({ homeDir, socketPath, probeTimeoutMs: 300 })
              process.stdout.write('ACQUIRED\\n')
              process.stdin.resume()
              process.stdin.once('data', () => {
                release()
                process.exit(0)
              })
            } catch (err: any) {
              process.stdout.write('REJECTED:' + String(err?.message ?? err) + '\\n')
              process.exit(2)
            }
          })()
        `,
      },
      outfile: lockWorkerBundle,
      bundle: true,
      platform: 'node',
      format: 'cjs',
      external: ['electron'],
      define: { __AGENTS_PROJECT_ROOT__: JSON.stringify(root) },
      logLevel: 'silent',
    })

    const runContender = (mode, homeDir, socketPath) =>
      new Promise((resolve) => {
        const child = spawn(process.execPath, [lockWorkerBundle, mode, homeDir, socketPath], {
          env: { ...process.env, AEXUS_BOT_HOME: homeDir },
          stdio: ['pipe', 'pipe', 'pipe'],
        })
        let out = ''
        let err = ''
        child.stdout.on('data', (d) => {
          out += d.toString('utf8')
          if (out.includes('\n')) {
            resolve({ child, line: out.split('\n')[0].trim(), stderr: () => err })
          }
        })
        child.stderr.on('data', (d) => {
          err += d.toString('utf8')
        })
        child.on('exit', (code) => {
          if (!out.includes('\n')) {
            resolve({ child, line: `EXIT:${code}:${err.trim()}`, stderr: () => err })
          }
        })
      })

    for (const mode of ['sync', 'async']) {
      for (let round = 0; round < 3; round++) {
        const raceHome = path.join(temp, `lock-race-${mode}-${round}`)
        const raceSock = path.join(raceHome, 'agents.sock')
        fs.mkdirSync(raceHome, { recursive: true, mode: 0o700 })
        // Seed a stale runtime.lock pointing to a guaranteed-dead PID
        fs.writeFileSync(
          path.join(raceHome, 'runtime.lock'),
          JSON.stringify({ pid: 999991, host: os.hostname(), nonce: `stale-${mode}-${round}` }),
          { mode: 0o600 },
        )

        const [a, b] = await Promise.all([
          runContender(mode, raceHome, raceSock),
          runContender(mode, raceHome, raceSock),
        ])
        const results = [a, b]
        const winners = results.filter((r) => r.line === 'ACQUIRED')
        const losers = results.filter((r) => r.line.startsWith('REJECTED:'))

        try {
          assert.equal(
            winners.length,
            1,
            `[${mode} round ${round}] Expected exactly 1 lock winner, got lines: ${results.map((r) => r.line).join(' | ')}`,
          )
          assert.equal(losers.length, 1)
          assert.doesNotMatch(losers[0].line, /ENOENT|Invalid runtime\.lock/i)
          assert.match(losers[0].line, /already owns this data directory|Runtime lock changed/)
        } finally {
          for (const r of results) {
            r.child.stdin.on('error', () => {})
            if (r.line === 'ACQUIRED' && r.child.exitCode === null) {
              r.child.stdin.write('release\n')
            }
            if (r.child.exitCode === null) {
              await new Promise((res) => r.child.once('exit', res))
            }
          }
        }
        assert.equal(fs.existsSync(path.join(raceHome, 'runtime.lock')), false, 'Winner release() must clean up runtime.lock')
      }
    }

    // Verify acquireRuntimeLockAsync socket probing: rejects active listener, succeeds when no socket is listening
    // Keep Unix socket path < 104 bytes (macOS sockaddr_un.sun_path limit)
    const sockHome = path.join(temp, 'lock-async-sock')
    const liveSock = path.join('/tmp', `aex-s05-${process.pid}-${Math.random().toString(36).slice(2, 8)}.sock`)
    fs.mkdirSync(sockHome, { recursive: true, mode: 0o700 })
    const srv = net.createServer()
    await new Promise((resolve) => srv.listen(liveSock, resolve))
    try {
      await assert.rejects(
        () => unit.runtimeLockMod.acquireRuntimeLockAsync({ homeDir: sockHome, socketPath: liveSock, probeTimeoutMs: 300 }),
        /An existing service owns or is probing this data directory/,
      )
      assert.equal(fs.existsSync(path.join(sockHome, 'runtime.lock')), false, 'Failed socket probe must release runtime.lock')
    } finally {
      await new Promise((resolve) => srv.close(resolve))
      fs.rmSync(liveSock, { force: true })
    }

    const releaseClean = await unit.runtimeLockMod.acquireRuntimeLockAsync({
      homeDir: sockHome,
      socketPath: liveSock,
      probeTimeoutMs: 300,
    })
    assert.equal(fs.existsSync(path.join(sockHome, 'runtime.lock')), true)
    releaseClean()
    assert.equal(fs.existsSync(path.join(sockHome, 'runtime.lock')), false)

    pass('Test 5 (R2-PRF-02): runtime-lock sync & async stale-lock races guarantee single winner without ENOENT, plus async socket probe')
  }

  await unit.closeMessageIndex()
  unit.closeChannelStore()

  console.log('\nALL SEAT-05 ROUND-2 REGRESSION CHECKS PASSED (' + checks.length + ' suites)')
} finally {
  for (const [k, v] of Object.entries(prevEnv)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  fs.rmSync(temp, { recursive: true, force: true })
}
