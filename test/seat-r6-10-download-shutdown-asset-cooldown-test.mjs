// Round 6 Seat 10 verification & regression suite (R6-PER-01, R6-IDX-01):
// 1. R6-PER-01: Slow attachment downloads interrupted by `closeConversationDownloads()` followed by
//    `closeChannels()` immediately wake their unref'd poll loop, never call `persistDownload` in post-close
//    `catch`/`finally` paths, and NEVER re-open `channels.sqlite` outside `runtime.lock` (>150ms window).
//    Also verifies clean in-process restart reset (`openConversationDownloads()` and fresh `runtime.lock` nonce).
// 2. R6-IDX-01: Superseded `assetIndex.prepare()` remote inventory rejections (after a newer `prepare()` token
//    or `assetIndex.close()`) do NOT penalize healthy remote hosts with the 5-minute `failedRemoteAt` cooldown
//    on subsequent `prepare(..., refresh=false)`, while genuine active-epoch failures still enforce cooldown.
// 100% isolated temporary `AEXUS_BOT_HOME` and workspaces; zero visible windows; zero billed model calls.

import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { build } from 'esbuild'

const require = createRequire(import.meta.url)
const root = path.resolve(import.meta.dirname, '..')
const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aexus-seat-r6-10-')))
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
  AEXUS_BOT_HIDDEN: process.env.AEXUS_BOT_HIDDEN,
  HOME: process.env.HOME,
}

Object.assign(process.env, {
  AEXUS_BOT_HOME: home,
  AEXUS_BOT_WORKSPACES: work,
  AEXUS_BOT_EMPLOYEE_WORKSPACES: work,
  AEXUS_BOT_PACKAGE_ROOT: root,
  AEXUS_BOT_BUILTIN_PLUGINS: path.join(temp, 'empty-plugins'),
  AEXUS_BOT_PLUGIN_DIRS: '',
  AEXUS_BOT_HIDDEN: '1',
  HOME: fakeUserHome,
})

const checks = []
function pass(label) {
  checks.push(label)
  console.log('PASS ' + label)
}

async function bundleEntry(relEntry, outDir, outName) {
  fs.mkdirSync(outDir, { recursive: true })
  const outfile = path.join(outDir, outName)
  await build({
    entryPoints: [path.join(root, relEntry)],
    outfile,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node22',
    external: ['electron', '@anthropic-ai/claude-agent-sdk'],
    logLevel: 'silent',
  })
  return outfile
}

let unit
try {
  // ===========================================================================
  // 1. R6-PER-01: Post-shutdown conversation download poll loop never re-opens channels.sqlite
  // ===========================================================================
  {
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
            title: 'Alpha Sender',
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
            title: 'Beta Receiver',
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

    const sdk = require.resolve('@anthropic-ai/claude-agent-sdk')
    const bundle = path.join(temp, 'seat-r6-10-core.cjs')
    await build({
      stdin: {
        resolveDir: root,
        loader: 'ts',
        contents: `
          export * as channelsMod from './src/main/channels'
          export * as channelStoreMod from './src/main/channel-store'
          export * as attachmentsMod from './src/main/conversation-attachments'
          export * as directMod from './src/main/direct-messages'
          export * as transfersMod from './src/main/transfers'
          export * as filesMod from './src/main/files'
          export { withCaller, operatorContext } from './src/main/authorization'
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

    // Ensure channels.sqlite is initialized and create a test channel + DM attachment
    const room = asOperator(() =>
      unit.channelsMod.channelRequest('channel.create', {
        name: 'Shutdown Guard Channel',
        engine: { kind: 'external', location: 'local', name: 'Fixture collector' },
      }),
    )
    assert.ok(room.id)

    const payload = Buffer.alloc(512 * 1024, 0x42)
    fs.writeFileSync(path.join(empAlphaCwd, 'slow-report.bin'), payload)

    const dmPost = await asAgent('emp_alpha', () =>
      unit.directMod.postDirectMessage({
        text: 'Slow attachment for shutdown race test',
        files: ['slow-report.bin'],
        clientMessageId: 'r6-per01-dm-1',
      }),
    )
    const dmConv = 'employee:emp_alpha'
    const entryInfo = await asAgent('emp_alpha', () =>
      unit.attachmentsMod.conversationEntry({ conversation: dmConv, id: dmPost.id }),
    )
    assert.equal(entryInfo.attachments.length, 1)
    const attId = entryInfo.attachments[0].id

    // Simulate an active runtime.lock during Runtime #1
    const lockFile = path.join(home, 'runtime.lock')
    const nonce1 = randomUUID()
    fs.writeFileSync(lockFile, JSON.stringify({ pid: process.pid, host: os.hostname(), nonce: nonce1 }), { mode: 0o600 })

    let enteredSlowWrite
    const slowWriteStarted = new Promise((r) => {
      enteredSlowWrite = r
    })
    let releaseSlowWrite
    const holdSlowWrite = new Promise((r) => {
      releaseSlowWrite = r
    })

    const makeSlowResolver = () => () => ({
      root: empBetaCwd,
      path: '.',
      read: async (op, args) => {
        if (op === 'copy-write' && args.offset === 0) {
          enteredSlowWrite()
          await holdSlowWrite
        }
        return unit.filesMod.workspaceFiles(empBetaCwd, op, args)
      },
    })

    const memDbBeforeClose = unit.channelStoreMod.db()
    assert.equal(memDbBeforeClose.isOpen, true, 'channelStore in-memory DB must be open before shutdown')

    const dlJob = await asOperator(() =>
      unit.attachmentsMod.downloadAttachment(
        {
          conversation: dmConv,
          entryId: dmPost.id,
          attachmentId: attId,
          employee: 'emp_beta',
          name: 'slow-report-copy.bin',
          clientRequestId: 'r6-per01-dl-1',
        },
        makeSlowResolver(),
      ),
    )
    assert.ok(['queued', 'running'].includes(dlJob.state))

    await slowWriteStarted
    // Give the background runner a brief moment so it is parked inside the 100ms poll timer
    await delay(25)

    // Shutdown sequence matching runtime.ts: closeConversationDownloads() -> closeChannels() -> releaseLock()
    unit.attachmentsMod.closeConversationDownloads()
    unit.channelsMod.closeChannels()
    fs.rmSync(lockFile, { force: true })

    assert.equal(memDbBeforeClose.isOpen, false, 'closeChannels() must close the channelStore DatabaseSync instance')

    // Monitor DatabaseSync activity & filesystem opens on channels.sqlite across a >150ms post-shutdown window
    const sqlitePath = path.join(home, 'channels', 'channels.sqlite')
    let postShutdownSqliteExecs = 0
    let postShutdownSqlitePrepares = 0
    const origExec = DatabaseSync.prototype.exec
    const origPrepare = DatabaseSync.prototype.prepare

    DatabaseSync.prototype.exec = function (sql, ...rest) {
      postShutdownSqliteExecs++
      return origExec.call(this, sql, ...rest)
    }
    DatabaseSync.prototype.prepare = function (sql, ...rest) {
      postShutdownSqlitePrepares++
      return origPrepare.call(this, sql, ...rest)
    }

    try {
      // Also verify that attempting a new channel download while stopped rejects BEFORE touching channels.sqlite
      await assert.rejects(
        () =>
          asOperator(() =>
            unit.attachmentsMod.downloadAttachment(
              {
                conversation: `channel:${room.id}`,
                entryId: 'cm_nonexistent',
                attachmentId: 'att_none',
                employee: 'emp_beta',
                clientRequestId: 'r6-per01-rejected-after-stop',
              },
              makeSlowResolver(),
            ),
          ),
        /Core is stopping/,
      )

      // Release the parked copy-write chunk mid-window (40ms after closeChannels) and wait >180ms total (>220ms > 150ms)
      await delay(40)
      releaseSlowWrite()
      await delay(180)
    } finally {
      DatabaseSync.prototype.exec = origExec
      DatabaseSync.prototype.prepare = origPrepare
    }

    assert.equal(memDbBeforeClose.isOpen, false, 'Closed channelStore connection must remain closed')
    assert.equal(
      postShutdownSqliteExecs,
      0,
      `Expected 0 SQLite exec() calls after closeChannels() (channels.sqlite must NOT reopen), got ${postShutdownSqliteExecs}`,
    )
    assert.equal(
      postShutdownSqlitePrepares,
      0,
      `Expected 0 SQLite prepare() calls after closeChannels() (channels.sqlite must NOT reopen), got ${postShutdownSqlitePrepares}`,
    )

    // Inspect on-disk channels.sqlite read-only to confirm closeConversationDownloads() persisted 'interrupted' cleanly before closeChannels()
    const ro = new DatabaseSync(sqlitePath, { readOnly: true })
    try {
      const row = ro.prepare('SELECT data FROM conversation_downloads WHERE id=?').get(dlJob.id)
      assert.ok(row, 'Interrupted download receipt must exist in disk channels.sqlite')
      const persisted = JSON.parse(String(row.data))
      assert.equal(persisted.state, 'interrupted')
      assert.match(String(persisted.error ?? ''), /Core stopped/)
    } finally {
      ro.close()
    }
    pass('R6-PER-01a: closeConversationDownloads() + closeChannels() wakes poll loop, persists interrupted state pre-close, and never re-opens channels.sqlite across >220ms post-shutdown window')

    // Verify clean in-process restart recovery (via fresh runtime.lock nonce AND openConversationDownloads())
    const nonce2 = randomUUID()
    fs.writeFileSync(lockFile, JSON.stringify({ pid: process.pid, host: os.hostname(), nonce: nonce2 }), { mode: 0o600 })
    unit.channelsMod.startChannels()

    const fastResolver = () => ({
      root: empBetaCwd,
      path: '.',
      read: (op, args) => unit.filesMod.workspaceFiles(empBetaCwd, op, args),
    })

    const restartedJob = await asOperator(() =>
      unit.attachmentsMod.downloadAttachment(
        {
          conversation: dmConv,
          entryId: dmPost.id,
          attachmentId: attId,
          employee: 'emp_beta',
          name: 'restarted-report-copy.bin',
          clientRequestId: 'r6-per01-dl-after-restart',
        },
        fastResolver,
      ),
    )

    let restartedStatus = restartedJob
    for (let i = 0; i < 50 && ['queued', 'running'].includes(restartedStatus.state); i++) {
      await delay(30)
      restartedStatus = asOperator(() => unit.attachmentsMod.downloadStatus({ id: restartedJob.id }))
    }
    assert.equal(restartedStatus.state, 'completed', 'Download after in-process runtime restart must complete cleanly')
    assert.equal(fs.readFileSync(path.join(empBetaCwd, 'restarted-report-copy.bin')).equals(payload), true)

    // Also verify explicit openConversationDownloads() reset without runtime.lock
    fs.rmSync(lockFile, { force: true })
    unit.attachmentsMod.closeConversationDownloads()
    unit.attachmentsMod.openConversationDownloads()
    const explicitReopenJob = await asOperator(() =>
      unit.attachmentsMod.downloadAttachment(
        {
          conversation: dmConv,
          entryId: dmPost.id,
          attachmentId: attId,
          employee: 'emp_beta',
          name: 'explicit-reopen-copy.bin',
          clientRequestId: 'r6-per01-dl-explicit-reopen',
        },
        fastResolver,
      ),
    )
    let explicitStatus = explicitReopenJob
    for (let i = 0; i < 50 && ['queued', 'running'].includes(explicitStatus.state); i++) {
      await delay(30)
      explicitStatus = asOperator(() => unit.attachmentsMod.downloadStatus({ id: explicitReopenJob.id }))
    }
    assert.equal(explicitStatus.state, 'completed')

    unit.attachmentsMod.closeConversationDownloads()
    await unit.transfersMod.closeTransfers()
    unit.channelsMod.closeChannels()
    pass('R6-PER-01b: downloadsClosing resets cleanly on in-process runtime restart (new runtime.lock nonce and openConversationDownloads())')
  }

  // ===========================================================================
  // 2. R6-IDX-01: Superseded assetIndex.prepare() errors do not trigger 5-minute remote host cooldown
  // ===========================================================================
  {
    const homeAsset = path.join(temp, 'home-asset-cooldown')
    const localWsDir = path.join(temp, 'asset-local-ws')
    fs.mkdirSync(homeAsset, { recursive: true })
    fs.mkdirSync(localWsDir, { recursive: true })
    fs.writeFileSync(path.join(localWsDir, 'readme.md'), '# Local workspace anchor\n')
    process.env.AEXUS_BOT_HOME = homeAsset

    const bundleDir = path.join(temp, 'bundle-asset-cooldown')
    await bundleEntry('src/main/asset-index-worker.ts', bundleDir, 'asset-index-worker.js')
    const assetBundle = await bundleEntry('src/main/asset-index.ts', bundleDir, 'asset-index.cjs')
    const { assetIndex } = require(assetBundle)

    const localMount = {
      id: 'shared',
      name: 'Shared',
      label: 'Shared',
      kind: 'shared',
      root: localWsDir,
      scope: { shared: true },
      owner: { view: 'Agents', label: 'Shared' },
      remote: false,
    }
    const makeRemoteMount = (suffix) => ({
      id: `employee:rem_${suffix}`,
      name: `Remote_${suffix}`,
      label: `Remote_${suffix}`,
      kind: 'employee',
      root: `/srv/workspaces/rem_${suffix}`,
      scope: { employee: `rem_${suffix}` },
      host: { id: `host_${suffix}`, name: `Host_${suffix}`, kind: 'remote', os: 'linux' },
      owner: { view: 'Agents', label: `Remote_${suffix}`, employee: `rem_${suffix}` },
      remote: true,
    })

    const waitIdle = async (label) => {
      for (let i = 0; i < 200; i++) {
        const st = await assetIndex.status()
        if (!st.indexing) return st
        await delay(15)
      }
      throw new Error(`assetIndex did not settle (${label})`)
    }

    // -------------------------------------------------------------------------
    // 2a. token=1 remote inventory rejects AFTER superseding assetIndex.prepare() (token=2)
    // -------------------------------------------------------------------------
    const remoteA = makeRemoteMount('a')
    let enteredToken1
    const token1Entered = new Promise((r) => {
      enteredToken1 = r
    })
    let rejectToken1
    const token1Gate = new Promise((_resolve, reject) => {
      rejectToken1 = reject
    })

    const supersededRejectingInventoryA = async () => {
      enteredToken1()
      return token1Gate
    }

    await assetIndex.prepare([localMount, remoteA], supersededRejectingInventoryA, true)
    await token1Entered

    // Supersede token=1 with token=2 (local-only mount changes signature and increments epoch)
    await assetIndex.prepare([localMount], undefined, true)
    rejectToken1(new Error('Superseded SSH inventory aborted'))
    await delay(30)

    const statusAfterToken2 = await waitIdle('after-token-2')
    assert.deepEqual(statusAfterToken2.errors, [], 'Superseded epoch rejection must not pollute active remoteErrors')

    // Now invoke prepare(..., refresh=false) including remoteA: host_a MUST NOT be in 5-minute failedRemoteAt cooldown!
    let healthyCallsA = 0
    const healthyInventoryA = async () => {
      healthyCallsA++
      return {
        indexing: false,
        entries: [
          {
            path: 'healthy_from_a.txt',
            name: 'healthy_from_a.txt',
            bytes: 42,
            modifiedAt: 1_700_800_001_000,
            directory: false,
            symlink: false,
          },
        ],
        directories: [{ path: '', directory: true, files: 1, visibleFiles: 1, folders: 0, visibleFolders: 0 }],
        nextCursor: null,
        errors: [],
      }
    }

    await assetIndex.prepare([localMount, remoteA], healthyInventoryA, false)
    await waitIdle('healthy-a-refresh-false')
    assert.equal(
      healthyCallsA,
      1,
      'Host superseded by newer prepare() must NOT enter 5-minute failedRemoteAt cooldown on subsequent prepare(..., refresh=false)',
    )
    const searchA = await assetIndex.search({ query: 'healthy_from_a', limit: 10 })
    assert.equal(searchA.total, 1)
    pass('R6-IDX-01a: remote inventory rejection superseded by newer assetIndex.prepare() (token=2) does not place host into failedRemoteAt cooldown')

    // -------------------------------------------------------------------------
    // 2b. token=1 remote inventory rejects AFTER assetIndex.close() supersedes it
    // -------------------------------------------------------------------------
    const remoteB = makeRemoteMount('b')
    let enteredBeforeClose
    const beforeCloseEntered = new Promise((r) => {
      enteredBeforeClose = r
    })
    let rejectAfterClose
    const afterCloseGate = new Promise((_resolve, reject) => {
      rejectAfterClose = reject
    })

    await assetIndex.prepare(
      [localMount, remoteB],
      async () => {
        enteredBeforeClose()
        return afterCloseGate
      },
      true,
    )
    await beforeCloseEntered

    // Close assetIndex (increments epoch) BEFORE the in-flight remote inventory rejects
    await assetIndex.close()
    rejectAfterClose(new Error('Tunnel terminated during assetIndex.close()'))
    await delay(30)

    let healthyCallsB = 0
    const healthyInventoryB = async () => {
      healthyCallsB++
      return {
        indexing: false,
        entries: [
          {
            path: 'healthy_from_b.txt',
            name: 'healthy_from_b.txt',
            bytes: 64,
            modifiedAt: 1_700_800_002_000,
            directory: false,
            symlink: false,
          },
        ],
        directories: [{ path: '', directory: true, files: 1, visibleFiles: 1, folders: 0, visibleFolders: 0 }],
        nextCursor: null,
        errors: [],
      }
    }

    await assetIndex.prepare([localMount, remoteB], healthyInventoryB, false)
    await waitIdle('healthy-b-refresh-false')
    assert.equal(
      healthyCallsB,
      1,
      'Host superseded by assetIndex.close() must NOT enter 5-minute failedRemoteAt cooldown on subsequent prepare(..., refresh=false)',
    )
    const searchB = await assetIndex.search({ query: 'healthy_from_b', limit: 10 })
    assert.equal(searchB.total, 1)
    pass('R6-IDX-01b: remote inventory rejection superseded by assetIndex.close() does not place host into failedRemoteAt cooldown')

    // -------------------------------------------------------------------------
    // 2c. Positive control: active non-superseded epoch failure DOES activate 5-minute cooldown
    // -------------------------------------------------------------------------
    const remoteC = makeRemoteMount('c')
    await assetIndex.prepare(
      [localMount, remoteC],
      async () => {
        throw new Error('SSH connection timed out')
      },
      true,
    )
    const failedStatusC = await waitIdle('active-failure-c')
    assert.equal(
      failedStatusC.errors.some((e) => e.includes('Remote_c: SSH connection timed out')),
      true,
      'Active-epoch failure must still surface in remoteErrors',
    )

    let passiveProbeCallsC = 0
    assetIndex.invalidate()
    await assetIndex.prepare(
      [localMount, remoteC],
      async () => {
        passiveProbeCallsC++
        return { indexing: false, entries: [], directories: [], nextCursor: null }
      },
      false,
    )
    await waitIdle('cooldown-active-c')
    assert.equal(
      passiveProbeCallsC,
      0,
      'Genuine active-epoch failure must still enforce 5-minute failedRemoteAt cooldown on passive prepare(..., refresh=false)',
    )

    await assetIndex.close()
    pass('R6-IDX-01c: genuine active-epoch (epoch === token) remote inventory failure still enforces 5-minute cooldown')
  }

  console.log(`\nALL SEAT-R6-10 CHECKS PASSED (${checks.length} checks)`)
} finally {
  try {
    unit?.attachmentsMod?.closeConversationDownloads?.()
    await unit?.transfersMod?.closeTransfers?.()
    unit?.channelsMod?.closeChannels?.()
  } catch {}
  for (const [k, v] of Object.entries(prevEnv)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  fs.rmSync(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
}
