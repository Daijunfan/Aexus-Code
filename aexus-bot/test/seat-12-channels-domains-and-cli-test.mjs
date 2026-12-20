// Seat 12 regression suite: Channels, Channel Store/Storage, Core Domains, and CLI (bin/)
// Uses strictly isolated temporary AEXUS_BOT_HOME, temporary workspaces, and deterministic fixtures.
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { build } from 'esbuild'

const root = path.resolve(import.meta.dirname, '..')
const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ac-seat-12-')))
const home = path.join(temp, 'home')
const workspacesRoot = path.join(temp, 'workspaces')
const outsideDir = path.join(temp, 'outside-secret')
const bundleOut = path.join(temp, 'seat12-bundle.cjs')
const prevHome = process.env.AEXUS_BOT_HOME
const prevWorkspaces = process.env.AEXUS_BOT_EMPLOYEE_WORKSPACES

for (const dir of [home, workspacesRoot, outsideDir]) {
  fs.mkdirSync(dir, { recursive: true })
}
fs.symlinkSync(path.join(root, 'node_modules'), path.join(temp, 'node_modules'), 'dir')

process.env.AEXUS_BOT_HOME = home
process.env.AEXUS_BOT_EMPLOYEE_WORKSPACES = workspacesRoot

const requireCjs = createRequire(import.meta.url)

let passed = 0
function ok(condition, label) {
  assert.ok(condition, label)
  passed++
  console.log(`PASS [${passed}] ${label}`)
}

let mod
try {
  const entryTs = path.join(temp, 'entry.ts')
  fs.writeFileSync(
    entryTs,
    [
      `export * from ${JSON.stringify(path.join(root, 'src/main/channels.ts'))}`,
      `export * from ${JSON.stringify(path.join(root, 'src/main/channel-store.ts'))}`,
      `export * from ${JSON.stringify(path.join(root, 'src/main/channel-storage.ts'))}`,
      `export * from ${JSON.stringify(path.join(root, 'src/main/channel-storage-transport.ts'))}`,
      `export * from ${JSON.stringify(path.join(root, 'src/main/channel-timeline.ts'))}`,
      `export * from ${JSON.stringify(path.join(root, 'src/main/channel-content.ts'))}`,
      `export * from ${JSON.stringify(path.join(root, 'src/main/cloud-hosts.ts'))}`,
      `export * from ${JSON.stringify(path.join(root, 'src/main/authorization.ts'))}`,
      `export * from ${JSON.stringify(path.join(root, 'src/main/store.ts'))}`,
      `export * from ${JSON.stringify(path.join(root, 'src/main/presentation.ts'))}`,
      `export { employeesSessionsDomain } from ${JSON.stringify(path.join(root, 'src/main/domains/employees-sessions.ts'))}`,
      `export { viewsUiDomain } from ${JSON.stringify(path.join(root, 'src/main/domains/views-ui.ts'))}`,
      `export { COMMANDS, CLI_COMMANDS } from ${JSON.stringify(path.join(root, 'src/shared/api-registry.ts'))}`,
      `export { compileCliInputs } from ${JSON.stringify(path.join(root, 'src/shared/cli-contract.ts'))}`,
    ].join('\n'),
    'utf8',
  )

  await build({
    entryPoints: [entryTs],
    outfile: bundleOut,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node22',
    packages: 'external',
    define: { __AGENTS_PROJECT_ROOT__: JSON.stringify(root) },
    logLevel: 'silent',
  })

  mod = requireCjs(bundleOut)

  const s = (v) => (typeof v === 'string' ? v : String(v ?? ''))
  const asOperator = (fn) => mod.withCaller(mod.operatorContext('seat-12-client'), fn)
  const asAgent = (employeeId, fn) =>
    mod.withCaller({ principal: { kind: 'agent', employeeId }, requestId: 'seat-12-req', clientId: 'seat-12-agent' }, fn)
  const callEmpDomain = (cmd, args = {}) =>
    mod.employeesSessionsDomain.handlers[cmd]({
      cmd,
      args,
      s,
      publishEvent: () => {},
      askRenderer: async () => ({}),
      beforeViewChange: async () => {},
    })
  const callViewDomain = (cmd, args = {}) =>
    mod.viewsUiDomain.handlers[cmd]({
      cmd,
      args,
      s,
      publishEvent: () => {},
      askRenderer: async () => ({}),
      beforeViewChange: async () => {},
    })

  // =========================================================================
  // 1. CAT6-15 & CAT4-06 & CAT5-05: Channels timeline safety, prune & batching
  // =========================================================================
  {
    const src = await asOperator(() =>
      mod.channelOperation('channel.source-add', {
        plugin: 'zhihu',
        locator: 'https://www.zhihu.com/people/seat12-author',
        name: 'Seat 12 Zhihu Author',
      }),
    )
    const chId = src.channelId
    const now = Date.now()

    const p1 = await asOperator(() =>
      mod.channelOperation('channel.publish', {
        sourceId: src.id,
        externalId: 'post-valid-1',
        publishedAt: now - 5000,
        title: 'Valid Post 1',
        body: 'First valid article body',
      }),
    )
    const p2 = await asOperator(() =>
      mod.channelOperation('channel.publish', {
        sourceId: src.id,
        externalId: 'post-ephemeral-2',
        publishedAt: now - 3000,
        title: 'Soon Deleted Post 2',
        body: 'Second article body',
      }),
    )

    // Local timeline works with both active posts
    const initialTimeline = asOperator(() => mod.channelTimeline({ id: chId, limit: 10 }))
    assert.equal(initialTimeline.entries.length, 2)

    // Simulate remote archive timeline returning a missing/deleted post ID alongside p1
    const winHost = mod.createCloudHost({
      name: 'win-archive',
      host: '127.0.0.1',
      os: 'windows',
      defaultDirectory: 'C:\\AexusArchive',
    })
    const collector = asOperator(() => mod.channelRequest('channel.collector-add', { name: 'Archive Collector', sourceIds: 'all' }))
    asOperator(() =>
      mod.configureChannelStorage({
        collectorId: collector.collector.id,
        hostId: winHost.id,
        directory: 'C:\\AexusArchive\\content',
      }),
    )
    // Expire p2 locally so postsById will not contain p2 (nor np_nonexistent)
    asOperator(() => mod.channelRequest('channel.delete', { id: p2.id }))

    let stopResponder = false
    const responderLoop = (async () => {
      while (!stopResponder) {
        const batch = await mod.channelCollectorRequest(collector.token, 'channel.storage-exchange', { waitMs: 50 })
        if (!batch.jobs.length) continue
        const results = batch.jobs.map((job) => {
          if (job.operation === 'configure') return { id: job.id, result: { ok: true } }
          if (job.operation === 'summaries') return { id: job.id, result: { sources: [], avatars: [] } }
          if (job.operation === 'assets-import') return { id: job.id, result: { missing: [] } }
          if (job.operation === 'write') return { id: job.id, result: {} }
          if (job.operation === 'assets-verify' || job.operation === 'rows-verify') return { id: job.id, result: { failed: [] } }
          if (job.operation === 'reads-import' || job.operation === 'pin') return { id: job.id, result: { ok: true } }
          if (job.operation === 'timeline-page') {
            return {
              id: job.id,
              result: {
                rows: [],
                entries: [
                  { kind: 'news', id: 'np_missing_phantom_post', time: now - 4000 },
                  { kind: 'news', id: p2.id, time: now - 3000 },
                  { kind: 'news', id: p1.id, time: now - 5000 },
                ],
                nextCursor: null,
                order: 'chronological',
              },
            }
          }
          return { id: job.id, result: {} }
        })
        await mod.channelCollectorRequest(collector.token, 'channel.storage-result', { results })
      }
    })()

    const timelineAfterMissing = await asOperator(() => mod.channelOperation('channel.timeline', { id: chId, limit: 10 }))
    stopResponder = true
    mod.closeChannelStorageTransport()
    await responderLoop
    assert.deepEqual(
      timelineAfterMissing.entries.map((e) => e.id),
      [p1.id],
      'channel.timeline skips missing/deleted post IDs cleanly without throwing TypeError',
    )
    ok(true, 'CAT6-15: channel.timeline handles missing/expired postId in postsById without TypeError')

    // Clear content_storage metadata to return to local channel mode for subsequent checks
    mod.run("DELETE FROM metadata WHERE key IN ('content_storage','content_memory_migrated','archive_reads_migrated')")
    mod.resetChannelContent()

    // Test CAT4-06 batched document projection & single-CTE recomputeChannelStats + CAT5-05 prune deduplication
    const docFile = path.join(temp, 'imported-doc.pdf')
    fs.writeFileSync(docFile, 'pdf-fixture-bytes')
    mod.run(
      'UPDATE posts SET remote_files=? WHERE id=?',
      JSON.stringify([
        { id: 'f1', name: 'doc1.pdf', mimeType: 'application/pdf', bytes: 17, sha256: 'sha1' },
        { id: 'f2', name: 'missing.pdf', mimeType: 'application/pdf', bytes: 10, sha256: 'sha2' },
      ]),
      p1.id,
    )
    mod.run('INSERT OR REPLACE INTO channel_file_imports(post_id,file_id,sha256,path,saved_at) VALUES(?,?,?,?,?)', p1.id, 'f1', 'sha1', docFile, now)
    mod.run(
      'INSERT OR REPLACE INTO channel_file_imports(post_id,file_id,sha256,path,saved_at) VALUES(?,?,?,?,?)',
      p1.id,
      'f2',
      'sha2',
      path.join(temp, 'does-not-exist.pdf'),
      now,
    )
    const projectedSingle = asOperator(() => mod.channelRequest('channel.post', { id: p1.id }))
    assert.equal(projectedSingle.files.find((f) => f.id === 'f1').savedPath, 'imported-doc.pdf')
    assert.equal(projectedSingle.files.find((f) => f.id === 'f2').savedPath, undefined)

    // Insert an expiring post & orphan media file, verify pruneChannelNews and pruneChannelNewsAsync share identical expiration behavior
    const pExpireSync = await asOperator(() =>
      mod.channelOperation('channel.publish', {
        sourceId: src.id,
        externalId: 'post-expire-sync',
        publishedAt: now - 2000,
        title: 'Expiring Sync',
        body: 'Will expire in sync prune',
      }),
    )
    const pExpireAsync = await asOperator(() =>
      mod.channelOperation('channel.publish', {
        sourceId: src.id,
        externalId: 'post-expire-async',
        publishedAt: now - 1000,
        title: 'Expiring Async',
        body: 'Will expire in async prune',
      }),
    )
    mod.run('UPDATE posts SET expires_at=? WHERE id=?', now - 10, pExpireSync.id)
    fs.writeFileSync(path.join(mod.mediaDirectory, 'orphan-sync.bin'), 'orphan')
    const syncPruned = mod.pruneChannelNews(now)
    assert.equal(syncPruned.expired, 1)
    assert.equal(fs.existsSync(path.join(mod.mediaDirectory, 'orphan-sync.bin')), false)

    mod.run('UPDATE posts SET expires_at=? WHERE id=?', now - 5, pExpireAsync.id)
    fs.writeFileSync(path.join(mod.mediaDirectory, 'orphan-async.bin'), 'orphan2')
    const asyncPruned = await mod.pruneChannelNewsAsync(now)
    assert.equal(asyncPruned.expired, 1)
    assert.equal(fs.existsSync(path.join(mod.mediaDirectory, 'orphan-async.bin')), false)

    mod.recomputeChannelStats(chId, now)
    const statsRow = mod.one('SELECT * FROM channel_stats WHERE channel_id=?', chId)
    assert.equal(Number(statsRow.active_post_count), 1)
    assert.equal(String(statsRow.last_post_id), p1.id)
    ok(true, 'CAT4-06 & CAT5-05: batched projectChannelPost, single-CTE recomputeChannelStats, and unified pruneChannelNews/Async pass')
  }

  // =========================================================================
  // 2. CAT6-13, CAT2-06, CAT2-07 & CAT5-05: Domains security & concurrency
  // =========================================================================
  {
    // CAT6-13: Concurrent card.create with identical clientRequestId coalesces atomically
    const concurrentSameKey = await Promise.all(
      Array.from({ length: 6 }, () =>
        asOperator(() =>
          callEmpDomain('card.create', {
            title: 'Atomic Researcher',
            engine: 'codex',
            clientRequestId: 'seat12-atomic-req-1',
          }),
        ),
      ),
    )
    const uniqueIds = new Set(concurrentSameKey.map((c) => c.id))
    const uniqueCwds = new Set(concurrentSameKey.map((c) => c.cwd))
    assert.equal(uniqueIds.size, 1, 'concurrent card.create with same clientRequestId must create exactly 1 employee')
    assert.equal(uniqueCwds.size, 1, 'concurrent card.create with same clientRequestId must allocate 1 workspace')
    await assert.rejects(
      () =>
        asOperator(() =>
          callEmpDomain('card.create', {
            title: 'Different Title',
            engine: 'codex',
            clientRequestId: 'seat12-atomic-req-1',
          }),
        ),
      /clientRequestId already used with different employee settings/,
    )

    // Concurrent card.create WITHOUT clientRequestId for same display title serializes without colliding
    const concurrentSameTitle = await Promise.all([
      asOperator(() => callEmpDomain('card.create', { title: 'Parallel Worker', engine: 'codex' })),
      asOperator(() => callEmpDomain('card.create', { title: 'Parallel Worker', engine: 'codex' })),
      asOperator(() => callEmpDomain('card.create', { title: 'Parallel Worker', engine: 'codex' })),
    ])
    assert.equal(new Set(concurrentSameTitle.map((c) => c.id)).size, 3)
    assert.equal(new Set(concurrentSameTitle.map((c) => c.cwd)).size, 3)
    ok(true, 'CAT6-13: concurrent card.create is serialized and clientRequestId idempotency is race-free')

    // CAT2-06 (part 1): Manager symlink escape inside centralizedWorkspacesRoot is blocked
    const manager = await asOperator(() =>
      callEmpDomain('card.create', {
        title: 'Team Manager',
        engine: 'codex',
        managementRole: 'manager',
      }),
    )
    const symlinkEscape = path.join(workspacesRoot, 'manager-escape-link')
    const danglingEscape = path.join(workspacesRoot, 'manager-dangling-link')
    fs.symlinkSync(outsideDir, symlinkEscape, 'dir')
    fs.symlinkSync(path.join(outsideDir, 'nonexistent-child'), danglingEscape, 'dir')

    await assert.rejects(
      () =>
        asAgent(manager.id, () =>
          callEmpDomain('card.create', {
            title: 'Escaped Worker 1',
            engine: 'codex',
            directoryMode: 'bind',
            cwd: symlinkEscape,
          }),
        ),
      /must stay inside the unified workspaces root/,
    )
    await assert.rejects(
      () =>
        asAgent(manager.id, () =>
          callEmpDomain('card.create', {
            title: 'Escaped Worker 2',
            engine: 'codex',
            cwd: path.join(symlinkEscape, 'sub'),
          }),
        ),
      /must stay inside the unified workspaces root/,
    )
    await assert.rejects(
      () =>
        asAgent(manager.id, () =>
          callEmpDomain('card.create', {
            title: 'Escaped Worker 3',
            engine: 'codex',
            cwd: danglingEscape,
          }),
        ),
      /must stay inside the unified workspaces root/,
    )
    fs.rmSync(symlinkEscape, { force: true })
    fs.rmSync(danglingEscape, { force: true })

    // CAT2-06 (part 2): card.access-mode blocks nativeSessionRefs (even without threadId/claudeSessionId) and cloud/ACP isolated
    const acpCard = await asOperator(() =>
      callEmpDomain('card.create', {
        title: 'OpenCode Specialist',
        engine: 'opencode',
      }),
    )
    await assert.rejects(
      () => asOperator(() => callEmpDomain('card.access-mode', { id: acpCard.id, mode: 'isolated' })),
      /Strict isolated execution is not supported/,
    )
    await assert.rejects(
      () =>
        asOperator(() =>
          callEmpDomain('card.create', {
            title: 'Isolated ACP Blocked',
            engine: 'opencode',
            accessMode: 'isolated',
          }),
        ),
      /Strict isolated execution is not supported/,
    )

    const piCard = await asOperator(() =>
      callEmpDomain('card.create', {
        title: 'Pi Specialist',
        engine: 'pi',
      }),
    )
    mod.patchSession(piCard.id, {
      nativeSessions: [{ engine: 'pi', id: 'pi-native-session-1' }],
    })
    await assert.rejects(
      () => asOperator(() => callEmpDomain('card.access-mode', { id: piCard.id, mode: 'isolated' })),
      /Execution isolation is fixed once native history exists/,
    )

    const linuxCloud = mod.createCloudHost({
      name: 'linux-cloud',
      host: '10.0.0.42',
      os: 'linux',
      defaultDirectory: '/home/djf/aexus-cloud',
    })
    const cloudBoundCard = await asOperator(() =>
      callEmpDomain('card.create', {
        title: 'Cloud Tunnel Worker',
        engine: 'codex',
      }),
    )
    mod.patchSession(cloudBoundCard.id, {
      workspaceMode: 'cloud',
      hostId: linuxCloud.id,
      cwd: '/home/djf/aexus-cloud/worker-1',
    })
    await assert.rejects(
      () => asOperator(() => callEmpDomain('card.access-mode', { id: cloudBoundCard.id, mode: 'isolated' })),
      /Strict isolated execution is not supported/,
    )
    ok(true, 'CAT2-06: Manager realpath/symlink containment and card.access-mode nativeSessionRefs/ACP/cloud guards pass')

    // CAT2-07: session.list never leaks Store internals or out-of-scope cards to Governor / Manager / Secretary
    const secretary = await asOperator(() =>
      callEmpDomain('card.create', {
        title: 'Chief Secretary',
        engine: 'codex',
        managementRole: 'secretary',
      }),
    )
    const governor = await asOperator(() =>
      callEmpDomain('card.create', {
        title: 'Domain Governor',
        engine: 'codex',
        managementRole: 'governor',
      }),
    )
    mod.setPreferences({ pageZoom: 1.25 })

    const operatorList = asOperator(() => callEmpDomain('session.list', {}))
    assert.ok(operatorList.preferences !== undefined, 'operator receives full Store preferences')

    const governorList = asAgent(governor.id, () => callEmpDomain('session.list', {}))
    assert.deepEqual(
      Object.keys(governorList).sort(),
      ['revision', 'sessions'],
      'Governor session.list only exposes { revision, sessions } without raw Store internals',
    )
    assert.equal(governorList.preferences, undefined)
    assert.equal(governorList.access, undefined)
    assert.equal(governorList.employeeCreations, undefined)
    assert.equal(governorList.lastEmployeeTemplate, undefined)
    assert.ok(!governorList.sessions.some((sItem) => sItem.id === secretary.id), 'Governor cannot see Secretary in session.list')
    assert.ok(
      governorList.sessions.every((sItem) => sItem.nativeSessions === undefined && sItem.threadId === undefined && sItem.remote === undefined),
      'Governor session.list entries use publicEmployee projection without raw native/remote secrets',
    )

    // CAT5-05: session.rename & card.rename shared helper parity
    asOperator(() => callEmpDomain('card.rename', { cardId: piCard.id, title: 'Pi Renamed A' }))
    assert.equal(mod.readStore().sessions.find((c) => c.id === piCard.id).title, 'Pi Renamed A')
    asOperator(() => callEmpDomain('session.rename', { id: piCard.id, title: 'Pi Renamed B' }))
    assert.equal(mod.readStore().sessions.find((c) => c.id === piCard.id).title, 'Pi Renamed B')
    ok(true, 'CAT2-07 & CAT5-05: session.list projection and session.rename/card.rename deduplication pass')
  }

  // =========================================================================
  // 3. CAT6-14: view.close preserves kind:'news', channelId, and sourceId
  // =========================================================================
  {
    const zhihuSrc = mod.one("SELECT id, channel_id FROM sources WHERE plugin='zhihu' LIMIT 1")
    assert.ok(zhihuSrc, 'zhihu source exists from step 1')

    const openedNews = await asOperator(() =>
      callViewDomain('view.open', {
        kind: 'news',
        channelId: String(zhihuSrc.channel_id),
        sourceId: String(zhihuSrc.id),
      }),
    )
    assert.equal(openedNews.kind, 'news')
    assert.equal(openedNews.channelId, String(zhihuSrc.channel_id))
    assert.equal(openedNews.sourceId, String(zhihuSrc.id))

    // Open Settings on top of News, then close
    await asOperator(() => callViewDomain('view.open', { kind: 'settings' }))
    const restoredFromSettings = await asOperator(() => callViewDomain('view.close', {}))
    assert.equal(restoredFromSettings.kind, 'news')
    assert.equal(restoredFromSettings.channelId, String(zhihuSrc.channel_id))
    assert.equal(restoredFromSettings.sourceId, String(zhihuSrc.id))

    // Select Library on top of News, then close
    await asOperator(() => callViewDomain('view.select', { id: 'library', librarySection: 'files' }))
    const restoredFromLibrary = await asOperator(() => callViewDomain('view.close', {}))
    assert.equal(restoredFromLibrary.kind, 'news')
    assert.equal(restoredFromLibrary.channelId, String(zhihuSrc.channel_id))
    assert.equal(restoredFromLibrary.sourceId, String(zhihuSrc.id))
    ok(true, 'CAT6-14: view.close restores kind:"news", channelId, and sourceId intact')
  }

  // =========================================================================
  // 4. CAT3-04 & CAT3-05: isHostReferencedByChannelStorage & Windows paths
  // =========================================================================
  {
    const winHost2 = mod.createCloudHost({
      name: 'windows-storage-node',
      host: '192.168.50.10',
      os: 'windows',
      defaultDirectory: 'C:\\Users\\djf\\AexusStorage',
    })
    assert.equal(mod.isHostReferencedByChannelStorage(winHost2.id), false)

    // Create two local channels, then bind channel A to Windows remote path C:\Channels\Alpha
    const chA = asOperator(() =>
      mod.channelRequest('channel.create', {
        name: 'Alpha Feed',
        engine: { kind: 'external', location: 'local', name: 'alpha-pub' },
      }),
    )
    const chB = asOperator(() =>
      mod.channelRequest('channel.create', {
        name: 'Beta Feed',
        engine: { kind: 'external', location: 'local', name: 'beta-pub' },
      }),
    )
    mod.setChannelStorage(chA.id, {
      kind: 'remote',
      hostId: winHost2.id,
      directory: 'C:\\Channels\\Alpha',
      slug: 'Alpha',
      managed: true,
      storageVersion: 1,
    })
    assert.equal(mod.isHostReferencedByChannelStorage(winHost2.id), true, 'detects per-channel channel_storage reference')

    // Verify Windows case-insensitive collision in channelUsedPaths & resolveChannelStoragePlan
    const usedWin = mod.channelUsedPaths(winHost2.id)
    assert.ok(usedWin.has('c:\\channels\\alpha'), 'Windows remote paths are normalized with win32 + lowercase')

    await assert.rejects(
      () =>
        mod.resolveChannelStoragePlan({
          channelId: chB.id,
          name: 'Beta Feed',
          input: {
            hostId: winHost2.id,
            directory: 'c:/channels/',
            folderName: 'alpha',
            mode: 'create',
          },
        }),
      (err) => err.code === 'STORAGE_PATH_CONFLICT',
      'Windows C:\\Channels\\Alpha collides with c:/channels/ + alpha',
    )

    // Auto-slug allocation skips C:\Channels\Alpha when creating another channel named "alpha" under c:\channels
    const autoPlan = await mod.resolveChannelStoragePlan({
      channelId: chB.id,
      name: 'alpha',
      input: {
        hostId: winHost2.id,
        directory: 'c:\\channels',
        mode: 'create',
      },
    })
    assert.notEqual(autoPlan.storage.directory.toLowerCase(), 'c:\\channels\\alpha')

    // Clear per-channel storage and test global content_storage detection
    mod.setChannelStorage(chA.id, null)
    assert.equal(mod.isHostReferencedByChannelStorage(winHost2.id), false)
    const allCollector = asOperator(() => mod.channelRequest('channel.collector-add', { name: 'Win Global Archive', sourceIds: 'all' }))
    asOperator(() =>
      mod.configureChannelStorage({
        collectorId: allCollector.collector.id,
        hostId: winHost2.id,
        directory: 'C:\\Users\\djf\\AexusStorage\\archive',
      }),
    )
    assert.equal(mod.isHostReferencedByChannelStorage(winHost2.id), true, 'detects global content_storage reference')
    mod.run("DELETE FROM metadata WHERE key='content_storage'")
    assert.equal(mod.isHostReferencedByChannelStorage(winHost2.id), false)
    ok(true, 'CAT3-04 & CAT3-05: isHostReferencedByChannelStorage and Windows channelUsedPaths case-insensitive parity pass')
  }

  // =========================================================================
  // 5. CAT6-16 & CAT5-05: bin/command-inputs.cjs, compact JSON, deepseek-worker
  // =========================================================================
  {
    const jsonLines = fs.readFileSync(path.join(root, 'bin/command-inputs.json'), 'utf8').trim().split('\n')
    assert.ok(jsonLines.length < 600, `bin/command-inputs.json must stay compact (got ${jsonLines.length} lines)`)
    assert.deepEqual(
      JSON.parse(fs.readFileSync(path.join(root, 'bin/command-inputs.json'), 'utf8')),
      mod.compileCliInputs(mod.CLI_COMMANDS),
    )

    // Verify parse-only CLI preserves " hello", "@alice", and "{not-json" literally for json-or-text (--layout)
    for (const literalText of [' hello', '@alice', '{not-json', '[not-json']) {
      const res = spawnSync(
        process.execPath,
        [path.join(root, 'bin/agents'), 'direct', 'send', 'emp-1', '--text', 'hi', '--layout', literalText, '--json'],
        {
          cwd: root,
          env: { ...process.env, AEXUS_BOT_PARSE_ONLY: '1' },
          input: '{}',
          encoding: 'utf8',
        },
      )
      assert.equal(res.status, 0, res.stderr)
      const parsed = JSON.parse(res.stdout)
      assert.equal(parsed.cmd, 'direct.send')
      assert.equal(parsed.args.layout, literalText, `literal json-or-text value preserved for ${JSON.stringify(literalText)}`)
    }

    // Valid inline JSON object and valid @file.json still parse as structured JSON
    const inlineJsonRes = spawnSync(
      process.execPath,
      [path.join(root, 'bin/agents'), 'direct', 'send', 'emp-1', '--text', 'hi', '--layout', ' {"columns":2}', '--json'],
      {
        cwd: root,
        env: { ...process.env, AEXUS_BOT_PARSE_ONLY: '1' },
        input: '{}',
        encoding: 'utf8',
      },
    )
    assert.deepEqual(JSON.parse(inlineJsonRes.stdout).args.layout, { columns: 2 })

    const atFileJsonRes = spawnSync(
      process.execPath,
      [path.join(root, 'bin/agents'), 'direct', 'send', 'emp-1', '--text', 'hi', '--layout', '@layout.json', '--json'],
      {
        cwd: root,
        env: { ...process.env, AEXUS_BOT_PARSE_ONLY: '1' },
        input: JSON.stringify({ 'layout.json': '{"columns":3}' }),
        encoding: 'utf8',
      },
    )
    assert.deepEqual(JSON.parse(atFileJsonRes.stdout).args.layout, { columns: 3 })

    // Verify bin/deepseek-worker.cjs :model handles non-JSON option.value without SyntaxError
    const fakeDsh = path.join(temp, 'fake-dsh.cjs')
    fs.writeFileSync(
      fakeDsh,
      `#!/usr/bin/env node
const readline = require('node:readline')
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
const configOptions = [
  {
    id: 'model',
    options: [
      { value: 'plain-custom-model' },
      { value: '{malformed-json-value' },
      { value: JSON.stringify(['deepseek-official', 'deepseek-v4-flash']) },
    ],
  },
]
rl.on('line', (line) => {
  if (!line.trim()) return
  const msg = JSON.parse(line)
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } }) + '\\n')
  } else if (msg.method === 'session/new') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'dsh-sess-1', configOptions } }) + '\\n')
  } else if (msg.method === 'session/set_config_option') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { configOptions, applied: msg.params.value } }) + '\\n')
  } else if (msg.method === 'session/close') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }) + '\\n')
    process.exit(0)
  }
})
`,
      { mode: 0o755 },
    )

    const workerOut = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [path.join(root, 'bin/deepseek-worker.cjs'), fakeDsh], {
        cwd: temp,
        stdio: ['pipe', 'pipe', 'pipe'],
      })
      let stdout = ''
      let stderr = ''
      let step = 0
      const timer = setTimeout(() => {
        child.kill('SIGKILL')
        reject(new Error(`deepseek-worker timed out; stdout=${stdout} stderr=${stderr}`))
      }, 10000)
      child.stdout.on('data', (chunk) => {
        stdout += chunk.toString('utf8')
        if (step === 0 && stdout.includes('Native session dsh-sess-1')) {
          step = 1
          child.stdin.write(':model plain-custom-model\n')
        } else if (step === 1 && stdout.includes('Updated model')) {
          step = 2
          stdout = ''
          child.stdin.write(':model deepseek-v4-flash\n')
        } else if (step === 2 && stdout.includes('Updated model')) {
          step = 3
          child.stdin.end(':exit\n')
        }
      })
      child.stderr.on('data', (chunk) => {
        stderr += chunk.toString('utf8')
      })
      child.on('close', (code) => {
        clearTimeout(timer)
        resolve({ code, stdout, stderr, step })
      })
    })
    assert.equal(workerOut.step, 3, `deepseek-worker completed all model switches: ${JSON.stringify(workerOut)}`)
    assert.equal(workerOut.code, 0)
    assert.doesNotMatch(workerOut.stdout + workerOut.stderr, /SyntaxError|Unexpected token/)
    ok(true, 'CAT6-16 & CAT5-05: compact command-inputs.json, safe json-or-text heuristic, and deepseek-worker non-JSON :model matching pass')
  }

  console.log(`PASS Seat 12 regression suite (${passed} groups verified, zero real user state or paid model calls)`)
} finally {
  mod?.closeChannels?.()
  if (prevHome === undefined) delete process.env.AEXUS_BOT_HOME
  else process.env.AEXUS_BOT_HOME = prevHome
  if (prevWorkspaces === undefined) delete process.env.AEXUS_BOT_EMPLOYEE_WORKSPACES
  else process.env.AEXUS_BOT_EMPLOYEE_WORKSPACES = prevWorkspaces
  fs.rmSync(temp, { recursive: true, force: true })
}
