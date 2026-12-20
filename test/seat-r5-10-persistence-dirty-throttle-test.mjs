// Round 5 Seat 10 regression suite (R5-PER-01..04):
// 1. R5-PER-01: >1,200 channel_user_reads survive restart under content_memory_migrated=1 with 0 truncated rows and exact unread counts.
// 2. R5-PER-02: Composite-PK tables (channel_deliveries, channel_file_imports, channel_access_rules) flush incrementally via meta_dirty without full-table DELETE + reinsert.
// 3. R5-PER-03: conversation-uploads & conversation-attachments skip writes when bytes/state are unchanged, throttle intermediate progress (>=500ms, non-fsync), and fsync/commit terminal transitions.
// 4. R5-PER-04: cloudDocuments('channel:<id>') pushes channel_id predicate to SQL without scanning unrelated channels, and assets.file serves local/direct read operations asynchronously without recursive homedir walks.
// 100% isolated temporary AEXUS_BOT_HOME, zero visible windows, zero billed model calls.

import assert from 'node:assert/strict'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { build } from 'esbuild'

const root = path.resolve(import.meta.dirname, '..')
const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aexus-seat-r5-10-')))
const home = path.join(temp, 'home')
const work = path.join(temp, 'workspaces')
const fakeUserHome = path.join(temp, 'fake-user-home')
fs.mkdirSync(home, { recursive: true })
fs.mkdirSync(work, { recursive: true })
fs.mkdirSync(fakeUserHome, { recursive: true })
fs.symlinkSync(path.join(root, 'node_modules'), path.join(temp, 'node_modules'), 'dir')

const prevEnv = {
  AEXUS_BOT_HOME: process.env.AEXUS_BOT_HOME,
  AEXUS_BOT_WORKSPACES: process.env.AEXUS_BOT_WORKSPACES,
  AEXUS_BOT_EMPLOYEE_WORKSPACES: process.env.AEXUS_BOT_EMPLOYEE_WORKSPACES,
  AEXUS_BOT_PACKAGE_ROOT: process.env.AEXUS_BOT_PACKAGE_ROOT,
  AEXUS_BOT_BUILTIN_PLUGINS: process.env.AEXUS_BOT_BUILTIN_PLUGINS,
  AEXUS_BOT_PLUGIN_DIRS: process.env.AEXUS_BOT_PLUGIN_DIRS,
  HOME: process.env.HOME,
}

Object.assign(process.env, {
  AEXUS_BOT_HOME: home,
  AEXUS_BOT_WORKSPACES: work,
  AEXUS_BOT_EMPLOYEE_WORKSPACES: work,
  AEXUS_BOT_PACKAGE_ROOT: root,
  AEXUS_BOT_BUILTIN_PLUGINS: path.join(temp, 'empty-plugins'),
  AEXUS_BOT_PLUGIN_DIRS: '',
  HOME: fakeUserHome,
})

const checks = []
const pass = (label) => {
  checks.push(label)
  console.log('PASS ' + label)
}

let unit
try {
  const nowSeed = Date.now()
  const empAlphaCwd = path.join(work, 'emp_alpha')
  const empBetaCwd = path.join(work, 'emp_beta')
  fs.mkdirSync(empAlphaCwd, { recursive: true })
  fs.mkdirSync(empBetaCwd, { recursive: true })

  fs.writeFileSync(
    path.join(home, 'sessions.json'),
    JSON.stringify({
      revision: 1,
      sessions: [
        {
          id: 'emp_alpha',
          title: 'Alpha Analyst',
          managementRole: 'employee',
          kind: 'worker',
          engine: 'codex',
          workspaceMode: 'local',
          group: 'Core',
          cwd: empAlphaCwd,
          createdAt: nowSeed,
          initialization: { status: 'ready', attemptId: 'init-a', createdAt: nowSeed, updatedAt: nowSeed },
        },
        {
          id: 'emp_beta',
          title: 'Beta Reviewer',
          managementRole: 'employee',
          kind: 'worker',
          engine: 'codex',
          workspaceMode: 'local',
          group: 'Core',
          cwd: empBetaCwd,
          createdAt: nowSeed,
          initialization: { status: 'ready', attemptId: 'init-b', createdAt: nowSeed, updatedAt: nowSeed },
        },
      ],
      groups: ['Core'],
      rooms: {},
    }) + '\n',
  )

  const require = createRequire(import.meta.url)
  const sdk = require.resolve('@anthropic-ai/claude-agent-sdk')
  const bundle = path.join(temp, 'seat-r5-10-bundle.cjs')

  await build({
    stdin: {
      resolveDir: root,
      loader: 'ts',
      contents: `
        export * as channelsMod from './src/main/channels'
        export * as channelStoreMod from './src/main/channel-store'
        export * as channelPersistMod from './src/main/channel-persistence'
        export * as uploadsMod from './src/main/conversation-uploads'
        export * as attachmentsMod from './src/main/conversation-attachments'
        export * as directMod from './src/main/direct-messages'
        export * as chatGroupsMod from './src/main/chat-groups'
        export * as convWsMod from './src/main/conversation-workspaces'
        export * as assetsMod from './src/main/assets'
        export * as assetIndexMod from './src/main/asset-index'
        export * as transfersMod from './src/main/transfers'
        export * as filesMod from './src/main/files'
        export { withCaller, operatorContext } from './src/main/authorization'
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

  unit = require(bundle)
  const asOperator = (fn) => unit.withCaller(unit.operatorContext(), fn)
  const asAgent = (employeeId, fn) =>
    unit.withCaller({ principal: { kind: 'agent', employeeId }, requestId: `req-${employeeId}` }, fn)

  // ===========================================================================
  // Test 1 (R5-PER-01): >1,200 channel_user_reads survive restart under content_memory_migrated=1
  // ===========================================================================
  {
    const TOTAL_POSTS = 1360
    const READ_COUNT = 1260
    const EXPECTED_UNREAD = TOTAL_POSTS - READ_COUNT

    const room = asOperator(() =>
      unit.channelsMod.channelRequest('channel.create', {
        name: 'High Volume Feed',
        engine: { kind: 'external', location: 'local', name: 'Fixture collector' },
      }),
    )
    const src = asOperator(() =>
      unit.channelsMod.channelRequest('channel.source-add', {
        plugin: 'x',
        locator: '@r5_per01_volume',
        channelId: room.id,
      }),
    )

    const baseTime = Date.now() - 2_000_000
    const postIds = []
    const archiveRows = []

    // Seed 1,360 posts in memory and mark 1,260 of them read in batches of <=200 (channel.acknowledge limit)
    for (let i = 0; i < TOTAL_POSTS; i++) {
      const post = asOperator(() =>
        unit.channelsMod.channelRequest('channel.publish', {
          sourceId: src.id,
          externalId: `vol-post-${i}`,
          publishedAt: baseTime + i * 100,
          title: `Volume Article #${i}`,
          body: `Deterministic payload for read receipt persistence check #${i}`,
        }),
      )
      postIds.push(post.id)
    }

    for (let offset = 0; offset < READ_COUNT; offset += 200) {
      const batch = postIds.slice(offset, Math.min(READ_COUNT, offset + 200))
      const ackRes = asOperator(() =>
        unit.channelsMod.channelRequest('channel.acknowledge', {
          id: room.id,
          entryIds: batch,
        }),
      )
      assert.equal(ackRes.acknowledgedCount, batch.length)
    }

    // Snapshot content rows to simulate remote/collector archive hydration after restart under content_memory_migrated=1
    for (const row of unit.channelStoreMod.all('SELECT * FROM posts WHERE source_id=?', src.id)) {
      archiveRows.push({ table: 'posts', row })
    }
    unit.channelStoreMod.run("INSERT OR REPLACE INTO metadata VALUES('content_memory_migrated','1')")
    unit.channelPersistMod.flushChannelMetadataNow()

    const beforeView = asOperator(() => unit.channelsMod.channelRequest('channel.list')).find((c) => c.id === room.id)
    assert.equal(beforeView.unreadCount, EXPECTED_UNREAD)

    // Close and reopen channel persistence (triggers memoryChannelDatabase startup load)
    unit.channelsMod.closeChannels()

    const memDb = unit.channelStoreMod.db()
    const loadedReadsCount = Number(
      unit.channelStoreMod.one('SELECT COUNT(*) AS n FROM channel_user_reads').n,
    )
    assert.equal(
      loadedReadsCount,
      READ_COUNT,
      `Expected all ${READ_COUNT} channel_user_reads rows loaded on startup without LIMIT 1000 truncation, got ${loadedReadsCount}`,
    )

    // Hydrate the 1,360 posts back into RAM and recompute materialized channel_stats
    unit.channelPersistMod.hydrateContent(memDb, archiveRows)
    unit.channelStoreMod.recomputeChannelStats(room.id)

    const afterView = asOperator(() => unit.channelsMod.channelRequest('channel.list')).find((c) => c.id === room.id)
    assert.equal(
      afterView.unreadCount,
      EXPECTED_UNREAD,
      `Expected exact unreadCount=${EXPECTED_UNREAD} after restart, got ${afterView.unreadCount}`,
    )
    assert.deepEqual(afterView.firstUnread, { id: postIds[READ_COUNT], kind: 'news' })

    // Spot-check boundary read states across early, >1000, and unread ranges
    const boundaryIds = [postIds[0], postIds[999], postIds[1000], postIds[1259], postIds[1260], postIds[1359]]
    const stateCheck = asOperator(() =>
      unit.channelsMod.channelRequest('channel.read-state', { id: room.id, entryIds: boundaryIds }),
    )
    const byId = new Map(stateCheck.entries.map((e) => [e.id, e.state]))
    assert.equal(byId.get(postIds[0]), 'read')
    assert.equal(byId.get(postIds[999]), 'read')
    assert.equal(byId.get(postIds[1000]), 'read')
    assert.equal(byId.get(postIds[1259]), 'read')
    assert.equal(byId.get(postIds[1260]), 'unread')
    assert.equal(byId.get(postIds[1359]), 'unread')

    pass(`R5-PER-01: ${READ_COUNT} (>1,200) channel_user_reads survive restart under content_memory_migrated=1 with 0 truncated rows and exact unreadCount=${EXPECTED_UNREAD}`)
  }

  // ===========================================================================
  // Test 2 (R5-PER-02): Composite-PK tables flush incrementally without full-table DELETE + reinsert
  // ===========================================================================
  {
    const ch = asOperator(() =>
      unit.channelsMod.channelRequest('channel.create', {
        name: 'Composite PK Channel',
        engine: { kind: 'external', location: 'local', name: 'Fixture collector' },
      }),
    )
    const src = asOperator(() =>
      unit.channelsMod.channelRequest('channel.source-add', {
        plugin: 'telegram',
        targetId: 'r5-per02-composite',
        locator: 'r5per02',
        name: 'Composite Source',
        channelId: ch.id,
      }),
    )

    // Seed 120 rows in each composite-PK table: channel_deliveries, channel_file_imports, channel_access_rules
    const ROW_COUNT = 120
    const ts = Date.now()
    unit.channelStoreMod.transaction(() => {
      for (let i = 0; i < ROW_COUNT; i++) {
        unit.channelStoreMod.run(
          "INSERT INTO channel_deliveries(channel_id,entry_id,kind,employee_id,mode,status,delivered_at) VALUES(?,?,'message',?,'awareness','pending',?)",
          ch.id,
          `cm_seed_${i}`,
          i % 2 === 0 ? 'emp_alpha' : 'emp_beta',
          ts + i,
        )
        unit.channelStoreMod.run(
          'INSERT INTO channel_file_imports(post_id,file_id,sha256,path,saved_at) VALUES(?,?,?,?,?)',
          `np_seed_${i}`,
          `file_${i}`,
          `sha_${i}`,
          path.join(temp, `doc_${i}.pdf`),
          ts + i,
        )
        unit.channelStoreMod.run(
          'INSERT INTO channel_access_rules(channel_id,source_id,employee_id,level) VALUES(?,?,?,?)',
          ch.id,
          `src_seed_${i}`,
          i % 2 === 0 ? 'emp_alpha' : 'emp_beta',
          'read',
        )
      }
    })
    unit.channelPersistMod.flushChannelMetadataNow()

    const sqlitePath = path.join(home, 'channels', 'channels.sqlite')
    const snapshotDiskRowIds = () => {
      const ro = new DatabaseSync(sqlitePath, { readOnly: true })
      try {
        return {
          deliveries: new Map(
            ro
              .prepare('SELECT rowid, channel_id, entry_id, employee_id, status FROM channel_deliveries WHERE channel_id=?')
              .all(ch.id)
              .map((r) => [`${r.channel_id}|${r.entry_id}|${r.employee_id}`, { rowid: Number(r.rowid), status: String(r.status) }]),
          ),
          imports: new Map(
            ro
              .prepare("SELECT rowid, post_id, file_id, path FROM channel_file_imports WHERE post_id LIKE 'np_seed_%'")
              .all()
              .map((r) => [`${r.post_id}|${r.file_id}`, { rowid: Number(r.rowid), path: String(r.path) }]),
          ),
          rules: new Map(
            ro
              .prepare('SELECT rowid, channel_id, employee_id, source_id, level FROM channel_access_rules WHERE channel_id=?')
              .all(ch.id)
              .map((r) => [`${r.channel_id}|${r.employee_id}|${r.source_id}`, { rowid: Number(r.rowid), level: String(r.level) }]),
          ),
        }
      } finally {
        ro.close()
      }
    }

    // Reopen channel persistence so statement cache is fresh and verify 360 composite-PK rows survived restart
    unit.channelsMod.closeChannels()
    unit.channelStoreMod.db()

    const beforeDisk = snapshotDiskRowIds()
    assert.equal(beforeDisk.deliveries.size, ROW_COUNT)
    assert.equal(beforeDisk.imports.size, ROW_COUNT)
    assert.equal(beforeDisk.rules.size, ROW_COUNT)

    // Spy on DatabaseSync.prototype.exec & prepare to verify zero full-table DELETE FROM <table> and bounded single-row flushes
    const origExec = DatabaseSync.prototype.exec
    const origPrepare = DatabaseSync.prototype.prepare
    const fullTableDeletes = []
    let diskCompositeRunCalls = 0
    const wrappedStmts = new WeakSet()

    DatabaseSync.prototype.exec = function (sql, ...rest) {
      if (typeof sql === 'string' && /DELETE\s+FROM\s+"?(?:channel_deliveries|channel_file_imports|channel_access_rules)"?\s*(?:;|$)/i.test(sql)) {
        fullTableDeletes.push(sql)
      }
      return origExec.call(this, sql, ...rest)
    }
    DatabaseSync.prototype.prepare = function (sql, ...rest) {
      const s = origPrepare.call(this, sql, ...rest)
      if (
        this !== unit.channelStoreMod.db() &&
        typeof sql === 'string' &&
        /INTO\s+"(?:channel_deliveries|channel_file_imports|channel_access_rules)"|DELETE\s+FROM\s+"(?:channel_deliveries|channel_file_imports|channel_access_rules)"\s+WHERE/i.test(sql) &&
        !wrappedStmts.has(s)
      ) {
        wrappedStmts.add(s)
        const origRun = s.run.bind(s)
        s.run = (...args) => {
          diskCompositeRunCalls++
          return origRun(...args)
        }
      }
      return s
    }

    try {
      // 1. Update 1 delivery row
      unit.channelStoreMod.run(
        "UPDATE channel_deliveries SET status='completed',read_at=? WHERE channel_id=? AND entry_id=? AND employee_id=?",
        ts + 9999,
        ch.id,
        'cm_seed_42',
        'emp_alpha',
      )
      // 2. Update 1 file_import row and insert 1 new file_import row
      unit.channelStoreMod.run(
        'UPDATE channel_file_imports SET path=? WHERE post_id=? AND file_id=?',
        path.join(temp, 'doc_17_relocated.pdf'),
        'np_seed_17',
        'file_17',
      )
      unit.channelStoreMod.run(
        'INSERT INTO channel_file_imports(post_id,file_id,sha256,path,saved_at) VALUES(?,?,?,?,?)',
        'np_seed_extra',
        'file_extra',
        'sha_extra',
        path.join(temp, 'doc_extra.pdf'),
        ts + 10_000,
      )
      // 3. Delete 1 access_rule row
      unit.channelStoreMod.run(
        'DELETE FROM channel_access_rules WHERE channel_id=? AND employee_id=? AND source_id=?',
        ch.id,
        'emp_beta',
        'src_seed_19',
      )
      unit.channelPersistMod.flushChannelMetadataNow()
    } finally {
      DatabaseSync.prototype.exec = origExec
      DatabaseSync.prototype.prepare = origPrepare
    }

    assert.deepEqual(fullTableDeletes, [], 'Composite-PK flush must never run full-table DELETE FROM')
    // Only 4 single-row mutations occurred across 360 existing rows!
    assert.equal(
      diskCompositeRunCalls,
      4,
      `Expected exactly 4 incremental disk row mutations across 360 composite-PK rows, got ${diskCompositeRunCalls}`,
    )

    const afterDisk = snapshotDiskRowIds()
    assert.equal(afterDisk.deliveries.size, ROW_COUNT)
    assert.equal(afterDisk.imports.size, ROW_COUNT + 1)
    assert.equal(afterDisk.rules.size, ROW_COUNT - 1)

    // Every untouched row on disk MUST retain its exact SQLite rowid (zero table rewrite)
    for (const [k, beforeVal] of beforeDisk.deliveries.entries()) {
      const afterVal = afterDisk.deliveries.get(k)
      assert.ok(afterVal, `Missing delivery row ${k}`)
      assert.equal(afterVal.rowid, beforeVal.rowid, `Delivery row ${k} rowid changed (table was rewritten!)`)
      if (k === `${ch.id}|cm_seed_42|emp_alpha`) assert.equal(afterVal.status, 'completed')
      else assert.equal(afterVal.status, 'pending')
    }
    for (const [k, beforeVal] of beforeDisk.imports.entries()) {
      const afterVal = afterDisk.imports.get(k)
      assert.ok(afterVal, `Missing import row ${k}`)
      assert.equal(afterVal.rowid, beforeVal.rowid, `Import row ${k} rowid changed (table was rewritten!)`)
      if (k === 'np_seed_17|file_17') assert.equal(afterVal.path, path.join(temp, 'doc_17_relocated.pdf'))
    }
    assert.ok(afterDisk.imports.has('np_seed_extra|file_extra'))
    assert.equal(afterDisk.rules.has(`${ch.id}|emp_beta|src_seed_19`), false)
    for (const [k, beforeVal] of beforeDisk.rules.entries()) {
      if (k === `${ch.id}|emp_beta|src_seed_19`) continue
      const afterVal = afterDisk.rules.get(k)
      assert.ok(afterVal, `Missing access rule row ${k}`)
      assert.equal(afterVal.rowid, beforeVal.rowid, `Access rule row ${k} rowid changed (table was rewritten!)`)
    }

    // Ignore unused variable warning in test context
    assert.ok(src.id)
    pass(`R5-PER-02: Composite-PK tables flush incrementally (${diskCompositeRunCalls} row ops across 360 rows, 0 full-table deletes, 100% untouched rowids preserved)`)
  }

  // ===========================================================================
  // Test 3 (R5-PER-03): conversation-uploads & conversation-attachments idle skip, progress throttling & terminal sync
  // ===========================================================================
  {
    const group = await asOperator(() =>
      unit.chatGroupsMod.createChatGroup({
        name: 'Throttle Verification Group',
        members: ['emp_alpha', 'emp_beta'],
      }),
    )
    const groupRef = `group:${group.id}`

    // Prepare a 2.5 MiB deterministic payload (10 x 256 KiB chunks) in emp_alpha's workspace
    const CHUNK_BYTES = 256 * 1024
    const TOTAL_CHUNKS = 10
    const uploadPayload = Buffer.alloc(CHUNK_BYTES * TOTAL_CHUNKS, 0x5a)
    const srcUploadFile = path.join(empAlphaCwd, 'large-dataset.bin')
    fs.writeFileSync(srcUploadFile, uploadPayload)

    // Controlled source endpoint: holds chunk 0 during an idle window (450ms), then releases chunks every 75ms (~750ms active streaming)
    let releaseFirstChunk
    const holdFirstChunk = new Promise((r) => {
      releaseFirstChunk = r
    })
    let chunk0Entered
    const enteredChunk0 = new Promise((r) => {
      chunk0Entered = r
    })

    const makeControlledUploadResolver = () => (ref) => {
      assert.equal(ref.employee, 'emp_alpha')
      return {
        root: empAlphaCwd,
        path: ref.path,
        read: async (op, args) => {
          if (op === 'copy-read') {
            if (args.offset === 0) {
              chunk0Entered()
              await holdFirstChunk
            } else {
              await delay(75)
            }
          }
          return unit.filesMod.workspaceFiles(empAlphaCwd, op, args)
        },
      }
    }

    const uploadsDir = path.join(home, 'conversation-uploads')
    const origRenameSync = fs.renameSync
    const origFsyncSync = fs.fsyncSync
    let uploadRenames = 0
    let uploadFsyncs = 0
    const trackedUploadTempFds = new Set()
    const origOpenSync = fs.openSync
    const origCloseSync = fs.closeSync

    fs.openSync = function (target, ...rest) {
      const fd = origOpenSync.call(this, target, ...rest)
      if (String(target).startsWith(uploadsDir) && String(target).endsWith('.tmp')) {
        trackedUploadTempFds.add(fd)
      }
      return fd
    }
    fs.closeSync = function (fd, ...rest) {
      trackedUploadTempFds.delete(fd)
      return origCloseSync.call(this, fd, ...rest)
    }
    fs.fsyncSync = function (fd, ...rest) {
      if (trackedUploadTempFds.has(fd)) uploadFsyncs++
      return origFsyncSync.call(this, fd, ...rest)
    }
    fs.renameSync = function (oldP, newP) {
      const dest = String(newP)
      if (dest.startsWith(uploadsDir) && dest.endsWith('.json')) {
        uploadRenames++
      }
      return origRenameSync.call(this, oldP, newP)
    }

    let uploadReceipt
    try {
      uploadReceipt = await asAgent('emp_alpha', () =>
        unit.uploadsMod.uploadSharedFile(
          {
            conversation: groupRef,
            from: { employee: 'emp_alpha', path: 'large-dataset.bin' },
            path: 'shared-dataset.bin',
            clientRequestId: 'r5-per03-upload-1',
          },
          makeControlledUploadResolver(),
        ),
      )

      await enteredChunk0
      // Let any initial queued -> running state transition settle, then zero counters for the 450ms idle hold
      await delay(130)
      const renamesBeforeIdle = uploadRenames
      const fsyncsBeforeIdle = uploadFsyncs
      assert.equal(fsyncsBeforeIdle, 0, 'Non-terminal upload creation/running transitions must not call fsyncSync')

      // Hold idle for 450ms (>= 4 x 100ms polls with unchanged bytes=0, state=running)
      await delay(450)
      assert.equal(
        uploadRenames - renamesBeforeIdle,
        0,
        `Expected 0 disk writes while upload bytes/state are unchanged across 450ms idle polls, got ${uploadRenames - renamesBeforeIdle}`,
      )
      assert.equal(uploadFsyncs, 0, 'Idle upload polls must perform 0 fsyncSync calls')

      // Release streaming chunks (~750ms across 10 chunks)
      const renamesBeforeStream = uploadRenames
      releaseFirstChunk()

      let observedLiveProgress = false
      for (let i = 0; i < 60; i++) {
        const st = asAgent('emp_alpha', () => unit.uploadsMod.sharedUploadStatus({ id: uploadReceipt.id }))
        if (st.bytes > 0 && st.bytes < uploadPayload.length) observedLiveProgress = true
        if (st.state === 'completed') break
        await delay(40)
      }
      assert.equal(observedLiveProgress, true, 'sharedUploadStatus must report live intermediate bytes')

      // Wait briefly for the 100ms background poll loop to exit cleanly
      await delay(150)
      const finalStatus = asAgent('emp_alpha', () => unit.uploadsMod.sharedUploadStatus({ id: uploadReceipt.id }))
      assert.equal(finalStatus.state, 'completed')
      assert.ok(finalStatus.version, 'Completed upload receipt must include committed shared file version')

      const streamAndFinalWrites = uploadRenames - renamesBeforeStream
      // Expect throttled progress writes (1..2) + version commit write (1) + terminal completed write (1) <= 5 (vs >= 10+ unthrottled)
      assert.ok(
        streamAndFinalWrites >= 1 && streamAndFinalWrites <= 5,
        `Expected throttled upload writes (1..5) across ~750ms stream + commit, got ${streamAndFinalWrites}`,
      )
      assert.equal(uploadFsyncs, 1, `Expected fsyncSync ONLY on terminal transition (1), got ${uploadFsyncs}`)
    } finally {
      fs.openSync = origOpenSync
      fs.closeSync = origCloseSync
      fs.fsyncSync = origFsyncSync
      fs.renameSync = origRenameSync
    }

    // Verify on-disk upload receipt JSON is durable and complete
    const diskUploadJson = JSON.parse(
      fs.readFileSync(path.join(uploadsDir, `${uploadReceipt.id}.json`), 'utf8'),
    )
    assert.equal(diskUploadJson.state, 'completed')
    assert.equal(diskUploadJson.bytes, uploadPayload.length)
    assert.ok(diskUploadJson.version)

    // Now test conversation-attachments.ts download throttling & idle skip (using direct.post -> operator so zero agent sessions spawn)
    const dmPost = await asAgent('emp_alpha', () =>
      unit.directMod.postDirectMessage({
        text: 'Dataset ready for download verification',
        files: ['large-dataset.bin'],
        clientMessageId: 'r5-per03-dm-post-1',
      }),
    )
    const dmConv = 'employee:emp_alpha'
    const entryInfo = await asAgent('emp_alpha', () =>
      unit.attachmentsMod.conversationEntry({ conversation: dmConv, id: dmPost.id }),
    )
    assert.equal(entryInfo.attachments.length, 1)
    const attId = entryInfo.attachments[0].id

    let releaseFirstDownloadWrite
    const holdFirstDownloadWrite = new Promise((r) => {
      releaseFirstDownloadWrite = r
    })
    let enteredFirstDownloadWrite
    const firstDownloadWriteEntered = new Promise((r) => {
      enteredFirstDownloadWrite = r
    })

    const makeControlledDownloadResolver = () => () => ({
      root: empBetaCwd,
      path: '.',
      read: async (op, args) => {
        if (op === 'copy-write') {
          if (args.offset === 0) {
            enteredFirstDownloadWrite()
            await holdFirstDownloadWrite
          } else {
            await delay(75)
          }
        }
        return unit.filesMod.workspaceFiles(empBetaCwd, op, args)
      },
    })

    let downloadDbUpdates = 0
    const origPrepareDl = DatabaseSync.prototype.prepare
    const wrappedDlStmts = new WeakSet()
    DatabaseSync.prototype.prepare = function (sql, ...rest) {
      const s = origPrepareDl.call(this, sql, ...rest)
      if (
        this === unit.channelStoreMod.db() &&
        typeof sql === 'string' &&
        sql.includes('UPDATE conversation_downloads SET data=?') &&
        !wrappedDlStmts.has(s)
      ) {
        wrappedDlStmts.add(s)
        const origRun = s.run.bind(s)
        s.run = (...args) => {
          downloadDbUpdates++
          return origRun(...args)
        }
      }
      return s
    }
    // Clear statement cache on channel-store by forcing a unique whitespace query isn't needed if not cached yet,
    // and UPDATE conversation_downloads has never been prepared in this session yet!
    try {
      const dlJob = await asOperator(() =>
        unit.attachmentsMod.downloadAttachment(
          {
            conversation: dmConv,
            entryId: dmPost.id,
            attachmentId: attId,
            employee: 'emp_beta',
            name: 'shared-dataset.bin',
            clientRequestId: 'r5-per03-download-1',
          },
          makeControlledDownloadResolver(),
        ),
      )

      await firstDownloadWriteEntered
      await delay(130)
      const updatesBeforeIdle = downloadDbUpdates

      // Hold idle for 450ms (>= 4 x 100ms polls with unchanged bytes=0, state=running)
      await delay(450)
      assert.equal(
        downloadDbUpdates - updatesBeforeIdle,
        0,
        `Expected 0 UPDATE conversation_downloads while bytes/state unchanged across 450ms, got ${downloadDbUpdates - updatesBeforeIdle}`,
      )

      const updatesBeforeStream = downloadDbUpdates
      releaseFirstDownloadWrite()

      let sawLiveDownloadBytes = false
      for (let i = 0; i < 60; i++) {
        const st = asOperator(() => unit.attachmentsMod.downloadStatus({ id: dlJob.id }))
        if (st.bytes > 0 && st.bytes < uploadPayload.length) sawLiveDownloadBytes = true
        if (st.state === 'completed') break
        await delay(40)
      }
      assert.equal(sawLiveDownloadBytes, true, 'downloadStatus must report live in-memory bytes between throttled DB writes')
      await delay(150)

      const finalDl = asOperator(() => unit.attachmentsMod.downloadStatus({ id: dlJob.id }))
      assert.equal(finalDl.state, 'completed')
      assert.equal(fs.readFileSync(path.join(empBetaCwd, 'shared-dataset.bin')).equals(uploadPayload), true)

      const streamAndTerminalUpdates = downloadDbUpdates - updatesBeforeStream
      assert.ok(
        streamAndTerminalUpdates >= 1 && streamAndTerminalUpdates <= 4,
        `Expected throttled conversation_downloads updates (1..4) across ~750ms stream + terminal commit, got ${streamAndTerminalUpdates}`,
      )

      // Verify persisted row on disk in channels.sqlite reflects terminal completed state
      const ro = new DatabaseSync(path.join(home, 'channels', 'channels.sqlite'), { readOnly: true })
      try {
        const persistedRow = ro.prepare('SELECT data FROM conversation_downloads WHERE id=?').get(dlJob.id)
        assert.ok(persistedRow)
        const parsed = JSON.parse(persistedRow.data)
        assert.equal(parsed.state, 'completed')
        assert.equal(parsed.bytes, uploadPayload.length)
      } finally {
        ro.close()
      }
    } finally {
      DatabaseSync.prototype.prepare = origPrepareDl
    }

    pass('R5-PER-03: conversation-uploads & conversation-attachments emit 0 writes while idle, throttle active progress (>=500ms, non-fsync), and persist terminal states durably')
  }

  // ===========================================================================
  // Test 4 (R5-PER-04): cloudDocuments('channel:<id>') SQL pushdown & async assets.file hot paths
  // ===========================================================================
  {
    const now = Date.now()
    const expiresAt = now + 86_400_000

    const chTarget = asOperator(() =>
      unit.channelsMod.channelRequest('channel.create', {
        name: 'Target Scoped Channel',
        engine: { kind: 'external', location: 'local', name: 'Target collector' },
      }),
    )
    const srcTarget = asOperator(() =>
      unit.channelsMod.channelRequest('channel.source-add', {
        plugin: 'telegram',
        targetId: 'r5-per04-target',
        locator: 'r5target',
        name: 'Target Wire',
        channelId: chTarget.id,
      }),
    )

    const chUnrelated = asOperator(() =>
      unit.channelsMod.channelRequest('channel.create', {
        name: 'Unrelated Bulk Channel',
        engine: { kind: 'external', location: 'local', name: 'Unrelated collector' },
      }),
    )
    const srcUnrelated = asOperator(() =>
      unit.channelsMod.channelRequest('channel.source-add', {
        plugin: 'telegram',
        targetId: 'r5-per04-unrelated',
        locator: 'r5unrelated',
        name: 'Unrelated Bulk Wire',
        channelId: chUnrelated.id,
      }),
    )

    // Seed 3 posts in chTarget and 80 posts (with local file_imports) in chUnrelated
    const unrelatedImportSentinelPrefix = path.join(temp, 'unrelated-sentinel-import-')
    unit.channelStoreMod.transaction(() => {
      for (let i = 0; i < 3; i++) {
        const postId = `np_target_${i}`
        const mediaId = `med_target_${i}`
        unit.channelStoreMod.run(
          `INSERT INTO posts(id,source_id,external_id,state,title,body,published_at,received_at,updated_at,expires_at,saved_at,content_hash,payload_hash,media_ids,remote_files)
           VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          postId,
          srcTarget.id,
          `t-ext-${i}`,
          'active',
          `Target Post ${i}`,
          `Body ${i}`,
          now - i * 1000,
          now,
          now,
          expiresAt,
          now,
          `th-${i}`,
          `tp-${i}`,
          JSON.stringify([mediaId]),
          JSON.stringify([{ id: `tdoc-${i}`, name: `target-spec-${i}.pdf`, mimeType: 'application/pdf', bytes: 2048 + i, sha256: `tsha-${i}` }]),
        )
        unit.channelStoreMod.run(
          'INSERT INTO media(id,post_id,source_id,media_key,name,mime_type,bytes,sha256,file,expires_at) VALUES(?,?,?,?,?,?,?,?,?,?)',
          mediaId,
          postId,
          srcTarget.id,
          `tmk-${i}`,
          `target-figure-${i}.png`,
          'image/png',
          512 + i,
          `tmsha-${i}`,
          `tfile-${i}.png`,
          expiresAt,
        )
      }

      for (let i = 0; i < 80; i++) {
        const postId = `np_unrel_${i}`
        const mediaId = `med_unrel_${i}`
        unit.channelStoreMod.run(
          `INSERT INTO posts(id,source_id,external_id,state,title,body,published_at,received_at,updated_at,expires_at,saved_at,content_hash,payload_hash,media_ids,remote_files)
           VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          postId,
          srcUnrelated.id,
          `u-ext-${i}`,
          'active',
          `Unrelated Post ${i}`,
          `Body ${i}`,
          now - i * 1000,
          now,
          now,
          expiresAt,
          now,
          `uh-${i}`,
          `up-${i}`,
          JSON.stringify([mediaId]),
          JSON.stringify([{ id: `udoc-${i}`, name: `unrelated-${i}.pdf`, mimeType: 'application/pdf', bytes: 1024, sha256: `usha-${i}` }]),
        )
        unit.channelStoreMod.run(
          'INSERT INTO channel_file_imports(post_id,file_id,sha256,path,saved_at) VALUES(?,?,?,?,?)',
          postId,
          `udoc-${i}`,
          `usha-${i}`,
          `${unrelatedImportSentinelPrefix}${i}.pdf`,
          now,
        )
        unit.channelStoreMod.run(
          'INSERT INTO media(id,post_id,source_id,media_key,name,mime_type,bytes,sha256,file,expires_at) VALUES(?,?,?,?,?,?,?,?,?,?)',
          mediaId,
          postId,
          srcUnrelated.id,
          `umk-${i}`,
          `unrelated-img-${i}.png`,
          'image/png',
          256,
          `umsha-${i}`,
          `ufile-${i}.png`,
          expiresAt,
        )
      }
    })

    // Spy on fs.existsSync & DatabaseSync.prototype.prepare during cloudDocuments('channel:' + chTarget.id)
    let unrelatedExistsChecks = 0
    const preparedSqls = []
    const origExistsSync = fs.existsSync
    const origPrepCloud = DatabaseSync.prototype.prepare

    fs.existsSync = function (p) {
      if (String(p).startsWith(unrelatedImportSentinelPrefix)) unrelatedExistsChecks++
      return origExistsSync.call(this, p)
    }
    DatabaseSync.prototype.prepare = function (sql, ...rest) {
      if (typeof sql === 'string') preparedSqls.push(sql)
      return origPrepCloud.call(this, sql, ...rest)
    }

    let targetNodes
    let nonChannelNodes
    try {
      targetNodes = unit.assetsMod.cloudDocuments(`channel:${chTarget.id}`)
      const sqlCountBeforeNonChannel = preparedSqls.length
      nonChannelNodes = unit.assetsMod.cloudDocuments('group:not-a-channel')
      assert.equal(preparedSqls.length, sqlCountBeforeNonChannel, 'Non-channel root must execute 0 SQL queries in cloudDocuments')
    } finally {
      fs.existsSync = origExistsSync
      DatabaseSync.prototype.prepare = origPrepCloud
    }

    assert.deepEqual(nonChannelNodes, [])
    assert.equal(
      unrelatedExistsChecks,
      0,
      `cloudDocuments('channel:${chTarget.id}') must never project or fs.existsSync unrelated channels (got ${unrelatedExistsChecks})`,
    )
    assert.equal(targetNodes.filter((n) => n.id.startsWith('cloud:')).length, 3)
    assert.equal(targetNodes.filter((n) => n.id.startsWith('published-media:')).length, 3)
    assert.ok(
      targetNodes.every((n) => n.owner?.conversation === `channel:${chTarget.id}`),
      'All returned nodes must belong strictly to chTarget',
    )
    assert.ok(
      preparedSqls.some((s) => s.includes('WHERE s.channel_id=?') && s.includes('FROM posts p')),
      'posts SQL query in cloudDocuments must push s.channel_id=? predicate to SQLite',
    )
    assert.ok(
      preparedSqls.some((s) => s.includes('WHERE s.channel_id=?') && s.includes('FROM media m')),
      'media SQL query in cloudDocuments must push s.channel_id=? predicate to SQLite',
    )

    // Verify assets.file async local operations on host:local (pointing at os.homedir() === fakeUserHome or real os.homedir() subdir)
    const testSubdirName = `.aexus-r5-10-test-${process.pid}`
    const hostLocalRoot = os.homedir()
    const hostSubdir = path.join(hostLocalRoot, testSubdirName)
    fs.mkdirSync(hostSubdir, { recursive: true })
    try {
      const png1x1 = Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
        'base64',
      )
      fs.writeFileSync(path.join(hostSubdir, 'hello.txt'), 'Async host:local read check\n', 'utf8')
      fs.writeFileSync(path.join(hostSubdir, 'pixel.png'), png1x1)
      // 1 MiB non-image binary file to verify 12-byte magic header precheck rejects without synchronous readFileSync
      fs.writeFileSync(path.join(hostSubdir, 'not-an-image.bin'), Buffer.alloc(1024 * 1024, 0x42))

      unit.assetsMod.invalidateAssetCatalog()

      const origReadFileSync = fs.readFileSync
      let syncReadsInHostSubdir = 0
      fs.readFileSync = function (target, ...rest) {
        if (String(target).startsWith(hostSubdir)) syncReadsInHostSubdir++
        return origReadFileSync.call(this, target, ...rest)
      }

      try {
        const call = (cmd, args) => asOperator(() => unit.assetsMod.assetRequest(cmd, args, call))

        const listed = await call('assets.file', {
          id: 'host:local',
          operation: 'list',
          path: testSubdirName,
        })
        assert.equal(listed.entries.length, 3)

        const readTxt = await call('assets.file', {
          id: 'host:local',
          operation: 'read',
          path: `${testSubdirName}/hello.txt`,
        })
        assert.equal(readTxt.content, 'Async host:local read check\n')
        assert.equal(readTxt.binary, false)

        const readImg = await call('assets.file', {
          id: 'host:local',
          operation: 'image',
          path: `${testSubdirName}/pixel.png`,
        })
        assert.equal(readImg.mimeType, 'image/png')
        assert.equal(readImg.width, 1)
        assert.equal(readImg.height, 1)
        assert.equal(readImg.data, png1x1.toString('base64'))

        const infoRes = await call('assets.file', {
          id: 'host:local',
          operation: 'info',
          path: `${testSubdirName}/hello.txt`,
        })
        assert.equal(infoRes.exists, true)
        assert.equal(infoRes.regular, true)

        const chunkRes = await call('assets.file', {
          id: 'host:local',
          operation: 'chunk',
          path: `${testSubdirName}/hello.txt`,
          offset: 0,
        })
        assert.equal(Buffer.from(chunkRes.data, 'base64').toString('utf8'), 'Async host:local read check\n')

        await assert.rejects(
          () =>
            call('assets.file', {
              id: 'host:local',
              operation: 'image',
              path: `${testSubdirName}/not-an-image.bin`,
            }),
          /PNG、JPEG、GIF 或 WebP/,
        )

        // Ensure recursive shared-list walk over os.homedir() is blocked
        await assert.rejects(
          () =>
            call('assets.file', {
              id: 'host:local',
              operation: 'shared-list',
              path: '.',
            }),
          /Unknown file operation/,
        )

        // Verify locateAsset on cloud:<postId>:<fileId> and published-media:<mediaId> works cleanly via scoped lookup
        const locatedCloud = await call('assets.locate', { id: 'cloud:np_target_1:tdoc-1' })
        assert.equal(locatedCloud.node.name, 'target-spec-1.pdf')
        assert.equal(locatedCloud.workspace.id, `channel:${chTarget.id}`)

        const locatedMedia = await call('assets.locate', { id: 'published-media:med_target_2' })
        assert.equal(locatedMedia.node.name, 'target-figure-2.png')
      } finally {
        fs.readFileSync = origReadFileSync
      }

      assert.equal(
        syncReadsInHostSubdir,
        0,
        `Expected 0 synchronous fs.readFileSync calls on host:local assets.file reads, got ${syncReadsInHostSubdir}`,
      )
    } finally {
      fs.rmSync(hostSubdir, { recursive: true, force: true })
    }

    pass('R5-PER-04: cloudDocuments pushes channel_id predicate to SQL (0 unrelated channel projections) and assets.file serves local reads asynchronously with 0 sync readFileSync calls')
  }

  console.log('\nALL SEAT-R5-10 REGRESSION CHECKS PASSED (' + checks.length + ' suites)')
} finally {
  try {
    await unit?.directMod?.flushAllPendingDirectMessages?.()
    await unit?.transfersMod?.closeTransfers?.()
    await unit?.assetIndexMod?.assetIndex?.close?.()
    await unit?.closeMessageIndex?.()
    unit?.channelsMod?.closeChannels?.()
  } catch {}
  for (const [k, v] of Object.entries(prevEnv)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  fs.rmSync(temp, { recursive: true, force: true })
}
