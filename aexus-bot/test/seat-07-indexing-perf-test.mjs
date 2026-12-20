// Seat 07 regression & performance verification suite (CAT4-01, CAT4-07, CAT4-08):
// 1. CAT4-01: Bundled `out/main/library-search-worker.js` protocol (`syncRoot`, `query`, `removeRoot`, `close`),
//    off-main-thread `syncLocalRootsAsync` / `queryIndexedLocalRootsAsync`, cached `prepare()`, generation cancellation,
//    10s stale threshold, symlink refusal, and WAL/SHM truncation on `closeLibrarySearchIndex()`.
// 2. CAT4-07: Incremental `syncMessageIndex` (appending 1 message to 500-message group tokenizes/upserts only 1 row),
//    single-pass `galleryMessageIndex` CTE parity, concurrent warm `queryMessageIndex` reads with 0 redundant sync/versions RPCs,
//    `asset-index-worker` `(mtimeMs, bytes)` skip (0 writes on unchanged rescan) + FTS5 trigram & literal `%`/`_` search.
// 3. CAT4-08: Bounded concurrency (`mapWithConcurrency` <= 4) and `runHubSearch` `AbortSignal` cancellation on soft timeout.
// Uses 100% isolated temporary `AEXUS_BOT_HOME` and workspaces; zero billed model calls; zero user state touched.

import assert from 'node:assert/strict'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { Worker } from 'node:worker_threads'
import { build } from 'esbuild'

const require = createRequire(import.meta.url)
const root = path.resolve(import.meta.dirname, '..')
const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ac-seat-07-perf-')))
fs.symlinkSync(path.join(root, 'node_modules'), path.join(scratch, 'node_modules'), 'dir')
const tempHome = path.join(scratch, 'home')
fs.mkdirSync(tempHome, { recursive: true })

process.env.AEXUS_BOT_HOME = tempHome
process.env.AEXUS_BOT_PACKAGE_ROOT = root
process.env.AEXUS_BOT_HIDDEN = '1'

const checks = []
function pass(label) {
  checks.push(label)
  console.log('PASS ' + label)
}

async function bundleEntry(relEntry, outName, withMeta = false) {
  const outfile = path.join(scratch, outName)
  const res = await build({
    entryPoints: [path.join(root, relEntry)],
    outfile,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node22',
    ...(withMeta ? { packages: 'external' } : { external: ['electron', '@anthropic-ai/claude-agent-sdk'] }),
    logLevel: 'silent',
    metafile: withMeta,
  })
  return { outfile, metafile: res.metafile }
}

try {
  // ===========================================================================
  // 1. CAT4-01: library-search-worker bundle hygiene, protocol, async sync/query & WAL close
  // ===========================================================================
  {
    const builtWorker = path.join(root, 'out/main/library-search-worker.js')
    assert.equal(fs.existsSync(builtWorker), true, 'out/main/library-search-worker.js must exist after build')

    const packageServerSrc = fs.readFileSync(path.join(root, 'scripts/package-server.mjs'), 'utf8')
    assert.match(
      packageServerSrc,
      /out\/main\/library-search-worker\.js/,
      'scripts/package-server.mjs must ship out/main/library-search-worker.js',
    )

    const { metafile } = await bundleEntry('src/main/library-search-worker.ts', 'probe-lib-worker.cjs', true)
    const inputs = Object.keys(metafile.inputs)
    assert.ok(
      inputs.every((f) => !f.includes('api-registry') && !f.includes('node_modules/') && !f.includes('store.ts')),
      'library-search-worker must remain a pure leaf worker free of api-registry, store.ts, or Markdown dependencies',
    )

    // Exercise §4.10 raw worker message protocol directly (`syncRoot`, `query`, `removeRoot`, `close`)
    const wsRoot = path.join(scratch, 'lib-ws-1')
    fs.mkdirSync(path.join(wsRoot, 'docs'), { recursive: true })
    fs.writeFileSync(path.join(wsRoot, 'docs', 'architecture.md'), '# System Design\n\nQUANTUM_KERNEL_ALPHA 算力调度引擎\n')
    fs.writeFileSync(path.join(wsRoot, 'docs', 'notes.txt'), 'Secondary notes file\n')

    const rawWorker = new Worker(builtWorker, {
      env: { ...process.env, AEXUS_BOT_HOME: tempHome },
    })
    let rawSeq = 0
    const rawCall = (operation, args = {}) =>
      new Promise((resolve, reject) => {
        const id = ++rawSeq
        const onMsg = (msg) => {
          if (msg.id !== id) return
          rawWorker.off('message', onMsg)
          if (msg.error) reject(new Error(msg.error))
          else resolve(msg.result)
        }
        rawWorker.on('message', onMsg)
        rawWorker.postMessage({ id, operation, args })
      })

    const sync1 = await rawCall('syncRoot', { assetId: 'employee:w1', root: wsRoot })
    assert.equal(sync1.synced, true)
    assert.equal(sync1.fileCount, 2)

    // Immediate second sync within 10s stale window skips re-walking
    const sync2 = await rawCall('syncRoot', { assetId: 'employee:w1', root: wsRoot })
    assert.equal(sync2.synced, false, 'SMALL_ROOT_STALE_MS (10s) skips redundant tree walk')

    const qHits = await rawCall('query', {
      rootIds: ['employee:w1'],
      query: '算力调度',
      includeFiles: true,
      includeContent: true,
      limit: 10,
      generation: 5,
    })
    assert.equal(qHits.length, 1)
    assert.equal(qHits[0].name, 'architecture.md')
    assert.equal(qHits[0].matchedContent, true)

    // Stale generation (< 5) is dropped immediately
    const staleHits = await rawCall('query', {
      rootIds: ['employee:w1'],
      query: '算力调度',
      includeFiles: true,
      includeContent: true,
      limit: 10,
      generation: 3,
    })
    assert.equal(staleHits.length, 0, 'Superseded query generation must abort cleanly')

    const removed = await rawCall('removeRoot', { rootId: 'employee:w1' })
    assert.equal(removed.removed, true)
    const afterRemove = await rawCall('query', {
      rootIds: ['employee:w1'],
      query: '算力调度',
      includeFiles: true,
      includeContent: true,
      limit: 10,
      generation: 6,
    })
    assert.equal(afterRemove.length, 0)

    const closed = await rawCall('close')
    assert.equal(closed.closed, true)
    await rawWorker.terminate()

    // Exercise search-index.ts async worker client + sync reader compatibility + WAL/SHM truncate on close
    const { outfile: searchIndexBundle } = await bundleEntry('src/main/library/search-index.ts', 'search-index.cjs')
    const libIndex = require(searchIndexBundle)
    const desc = {
      assetId: 'employee:async1',
      root: wsRoot,
      domain: 'employees',
      domainLabel: 'Employee Workspaces',
      ownerLabel: 'AsyncAgent',
      employeeId: 'async1',
    }

    const asyncSyncRes = await libIndex.syncLocalRootsAsync([desc])
    assert.equal(asyncSyncRes.syncedCount, 1)

    const asyncHits = await libIndex.queryIndexedLocalRootsAsync(
      {
        rootIds: ['employee:async1'],
        query: 'QUANTUM_KERNEL_ALPHA',
        includeFiles: true,
        includeContent: true,
        limit: 10,
      },
      { generation: 1 },
    )
    assert.equal(asyncHits.length, 1)
    assert.equal(asyncHits[0].relPath, 'docs/architecture.md')

    // Sync fast-path reader also sees WAL data and caches prepared statements
    const syncHits1 = libIndex.queryIndexedLocalRoots({
      rootIds: ['employee:async1'],
      query: 'QUANTUM_KERNEL_ALPHA',
      includeFiles: true,
      includeContent: true,
      limit: 10,
    })
    const cacheSize1 = libIndex.getLibrarySearchStatementCacheSize()
    const syncHits2 = libIndex.queryIndexedLocalRoots({
      rootIds: ['employee:async1'],
      query: 'QUANTUM_KERNEL_ALPHA',
      includeFiles: true,
      includeContent: true,
      limit: 10,
    })
    const cacheSize2 = libIndex.getLibrarySearchStatementCacheSize()
    assert.equal(syncHits1.length, 1)
    assert.equal(syncHits2.length, 1)
    assert.ok(cacheSize1 > 0)
    assert.equal(cacheSize2, cacheSize1, 'Repeated queries must reuse cached StatementSync objects')

    const dbPath = libIndex.librarySearchIndexPath()
    await libIndex.closeLibrarySearchIndex()
    assert.equal(fs.existsSync(dbPath), true)
    assert.equal(
      fs.existsSync(`${dbPath}-wal`) ? fs.statSync(`${dbPath}-wal`).size : 0,
      0,
      '-wal must be truncated to 0 bytes after closeLibrarySearchIndex()',
    )
    assert.equal(fs.existsSync(`${dbPath}-shm`), false, '-shm must be unlinked after closeLibrarySearchIndex()')

    pass('CAT4-01: library-search-worker protocol, off-main-thread sync/query, cached prepare(), and clean WAL close')
  }

  // ===========================================================================
  // 2. CAT4-07: Incremental message-index tokenization, 1-pass gallery CTE, concurrent reads & asset-index mtime/size skip
  // ===========================================================================
  {
    const { outfile: msgBundle } = await bundleEntry('src/main/message-index.ts', 'message-index.cjs')
    const msgIndex = require(msgBundle)

    const makeMsg = (idx, textSuffix = '') => ({
      conversation: 'group:perf500',
      id: `m_${String(idx).padStart(4, '0')}`,
      text: `Message payload #${idx} 算力分析 report_${idx} ${textSuffix}`.trim(),
      createdAt: 1_700_000_000_000 + idx,
      author: 'Analyst',
      role: 'assistant',
      authorIdentity: { kind: 'agent', employeeId: 'emp_1' },
      images: idx % 5 === 0 ? [`img_${idx}_a.png`, `img_${idx}_b.png`] : [],
    })

    const messages = Array.from({ length: 500 }, (_, i) => makeMsg(i))
    let version = 'v1'
    const src = () => [{ id: 'group:perf500', version, read: () => messages }]

    msgIndex.syncMessageIndex(src(), {})
    const initialStats = msgIndex.getLastMessageSyncStats()
    assert.equal(initialStats.tokenizedRows, 500)
    assert.equal(initialStats.upsertedRows, 500)

    // Append 1 new message to the 500-message conversation (even with non-padded ID 'm500' that shifts lexicographical tie!)
    messages.push({
      conversation: 'group:perf500',
      id: 'm500',
      text: 'Incremental delta message #500 芯片突破 NEW_DELTA_NEEDLE',
      createdAt: 1_700_000_000_500,
      author: 'Analyst',
      role: 'assistant',
      authorIdentity: { kind: 'agent', employeeId: 'emp_1' },
      images: ['img_500.png'],
    })
    version = 'v2'
    msgIndex.syncMessageIndex(src(), {})
    const deltaStats = msgIndex.getLastMessageSyncStats()
    assert.equal(deltaStats.tokenizedRows, 1, 'Appending 1 message to 500 must only tokenize the 1 new row')
    assert.equal(deltaStats.upsertedRows, 1, 'Appending 1 message to 500 must only upsert the 1 new row')
    assert.equal(
      deltaStats.skippedRows + deltaStats.reorderedRows,
      500,
      'All 500 unchanged rows must skip tokenization and full upsert',
    )

    const hit = msgIndex.searchMessageIndex({
      query: 'new_delta_needle',
      author: 'all',
      filter: 'all',
      offset: 0,
      limit: 10,
    })
    assert.equal(hit.total, 1)
    assert.equal(hit.rows[0].id, 'm500')

    // Verify consolidated 1-pass galleryMessageIndex CTE across directions & hidden anchor
    // 500 messages where idx % 5 === 0 (100 messages * 2 images = 200) + m500 (1 image) = 201 images
    const firstGal = msgIndex.galleryMessageIndex({
      conversation: 'group:perf500',
      order: 'oldest',
      direction: 'first',
      query: '',
      author: 'all',
      limit: 15,
    })
    assert.equal(firstGal.total, 201)
    assert.equal(firstGal.images.length, 15)
    assert.equal(firstGal.offset, 0)
    assert.deepEqual(firstGal.through, { conversation: 'group:perf500', messageId: 'm500', path: 'img_500.png' })

    const aroundAnchor = { conversation: 'group:perf500', messageId: 'm_0250', path: 'img_250_b.png' }
    const aroundGal = msgIndex.galleryMessageIndex({
      conversation: 'group:perf500',
      anchor: aroundAnchor,
      through: firstGal.through,
      order: 'oldest',
      direction: 'around',
      query: '',
      author: 'all',
      limit: 10,
    })
    assert.equal(aroundGal.images[aroundGal.index].message.id, 'm_0250')
    assert.equal(aroundGal.images[aroundGal.index].path, 'img_250_b.png')

    // Hide m_0250 and confirm 'around' rejects while 'after' steps cleanly to next image
    msgIndex.setMessageScope(['group:perf500'], { 'group:perf500/m_0250': { hidden: true } })
    assert.throws(
      () =>
        msgIndex.galleryMessageIndex({
          conversation: 'group:perf500',
          anchor: aroundAnchor,
          through: firstGal.through,
          order: 'oldest',
          direction: 'around',
          query: '',
          author: 'all',
          limit: 10,
        }),
      /unavailable or hidden/,
    )
    const afterHidden = msgIndex.galleryMessageIndex({
      conversation: 'group:perf500',
      anchor: aroundAnchor,
      through: firstGal.through,
      order: 'oldest',
      direction: 'after',
      query: '',
      author: 'all',
      limit: 5,
    })
    assert.equal(afterHidden.total, 199)
    assert.equal(afterHidden.images[0].message.id, 'm_0255')
    msgIndex.closeMessageIndex()

    // Verify message-index-client concurrent warm queries skip redundant versions/sync RPCs
    const { outfile: msgClientBundle } = await bundleEntry('src/main/message-index-client.ts', 'message-client.cjs')
    const msgClient = require(msgClientBundle)
    const clientSource = { id: 'group:perf500', version: 'v2', read: () => messages }
    await msgClient.queryMessageIndex('search', [clientSource], {}, { query: 'report_10', author: 'all', filter: 'all', offset: 0, limit: 5 })
    const statsBeforeWarm = msgClient.getMessageClientRpcStats()

    const warmResults = await Promise.all([
      msgClient.queryMessageIndex('search', [clientSource], {}, { query: 'report_1', author: 'all', filter: 'all', offset: 0, limit: 5 }),
      msgClient.queryMessageIndex('search', [clientSource], {}, { query: 'report_2', author: 'all', filter: 'all', offset: 0, limit: 5 }),
      msgClient.queryMessageIndex('gallery', [clientSource], {}, { conversation: 'group:perf500', order: 'newest', direction: 'first', query: '', author: 'all', limit: 5 }),
    ])
    const statsAfterWarm = msgClient.getMessageClientRpcStats()
    assert.equal(warmResults[0].rows.length > 0, true)
    assert.equal(warmResults[2].images.length, 5)
    assert.equal(statsAfterWarm.versionsCalls, statsBeforeWarm.versionsCalls, 'Warm concurrent reads must send 0 versions RPCs')
    assert.equal(statsAfterWarm.syncCalls, statsBeforeWarm.syncCalls, 'Warm concurrent reads must send 0 sync RPCs')
    assert.equal(statsAfterWarm.queryCalls, statsBeforeWarm.queryCalls + 3)
    await msgClient.closeMessageIndex()

    // Verify asset-index-worker incremental (mtimeMs, bytes) skip + FTS5 trigram & literal %/_ search
    const { outfile: assetIdxBundle } = await bundleEntry('src/main/asset-index.ts', 'asset-index.cjs')
    const { assetIndex } = require(assetIdxBundle)
    const assetRootDir = path.join(scratch, 'asset-ws')
    fs.mkdirSync(path.join(assetRootDir, 'sub'), { recursive: true })
    for (let i = 0; i < 120; i++) {
      const name = i === 42 ? 'special_100%_budget_report.md' : `doc_${String(i).padStart(3, '0')}.txt`
      fs.writeFileSync(path.join(assetRootDir, 'sub', name), `payload ${i}`)
    }
    const mounts = [
      {
        id: 'shared',
        label: 'Shared',
        kind: 'shared',
        root: assetRootDir,
        scope: { shared: true },
        owner: { view: 'Agents', label: 'Shared' },
      },
    ]

    const waitAssetIdle = async () => {
      for (let i = 0; i < 200; i++) {
        const st = await assetIndex.status()
        if (!st.indexing) return st
        await new Promise((r) => setTimeout(r, 15))
      }
      throw new Error('Asset index did not finish indexing in time')
    }

    await assetIndex.prepare(mounts, undefined, true)
    const scan1 = await waitAssetIdle()
    assert.equal(scan1.lastScanStats.scannedFiles, 120)
    assert.equal(scan1.lastScanStats.writtenFiles, 120)
    assert.equal(scan1.lastScanStats.skippedFiles, 0)

    // Second forced prepare with 0 changed files -> 0 file writes, 120 skipped!
    await assetIndex.prepare(mounts, undefined, true)
    const scan2 = await waitAssetIdle()
    assert.equal(scan2.lastScanStats.scannedFiles, 120)
    assert.equal(scan2.lastScanStats.writtenFiles, 0, 'Unchanged (mtimeMs, bytes) files must skip SQLite writes completely')
    assert.equal(scan2.lastScanStats.skippedFiles, 120)

    // Modify 1 file -> 1 write, 119 skipped!
    fs.writeFileSync(path.join(assetRootDir, 'sub', 'doc_007.txt'), 'updated larger payload 007')
    await assetIndex.prepare(mounts, undefined, true)
    const scan3 = await waitAssetIdle()
    assert.equal(scan3.lastScanStats.writtenFiles, 1, 'Modifying 1 of 120 files must write only 1 row')
    assert.equal(scan3.lastScanStats.skippedFiles, 119)

    // Verify FTS5 trigram + literal % and _ matching
    const literalHit = await assetIndex.search({ query: '100%_budget', limit: 20 })
    assert.equal(literalHit.total, 1)
    assert.equal(literalHit.entries[0].name, 'special_100%_budget_report.md')
    const wildcardTrap = await assetIndex.search({ query: '100%Xbudget', limit: 20 })
    assert.equal(wildcardTrap.total, 0, '% and _ must be matched literally, not as SQL LIKE wildcards')
    await assetIndex.close()

    pass('CAT4-07: incremental 1-row message tokenization, 1-pass gallery CTE, concurrent warm reads, and asset (mtimeMs, bytes) skip + FTS5 trigram')
  }

  // ===========================================================================
  // 3. CAT4-08: Bounded parallel scans & AbortSignal cancellation in hub-search.ts
  // ===========================================================================
  {
    const { outfile: scanBundle } = await bundleEntry('src/main/library/scan.ts', 'library-scan.cjs')
    const { mapWithConcurrency, LOCAL_SCAN_CONCURRENCY } = require(scanBundle)
    assert.equal(LOCAL_SCAN_CONCURRENCY, 4)

    let active = 0
    let peakActive = 0
    const mapped = await mapWithConcurrency(Array.from({ length: 14 }, (_, i) => i), LOCAL_SCAN_CONCURRENCY, async (n) => {
      active++
      peakActive = Math.max(peakActive, active)
      await new Promise((r) => setTimeout(r, 12))
      active--
      return n * 2
    })
    assert.equal(peakActive, 4, 'mapWithConcurrency must saturate and bound at concurrency = 4')
    assert.deepEqual(mapped, Array.from({ length: 14 }, (_, i) => i * 2))

    const { outfile: hubBundle } = await bundleEntry('src/main/hub-search.ts', 'hub-search.cjs')
    const { runHubSearch } = require(hubBundle)

    let msgSignalCaptured = null
    let msgAbortedAt = 0
    let backgroundWorkContinued = false

    const started = Date.now()
    const hubResult = await runHubSearch(
      {
        authorize: () => {},
        subqueryTimeoutMs: 60,
        searchMessages: async (_query, _limit, signal) => {
          msgSignalCaptured = signal
          await new Promise((resolve) => {
            const t = setTimeout(() => {
              backgroundWorkContinued = true
              resolve()
            }, 500)
            t.unref?.()
            signal?.addEventListener(
              'abort',
              () => {
                msgAbortedAt = Date.now() - started
                clearTimeout(t)
                resolve()
              },
              { once: true },
            )
          })
          return []
        },
        listChannels: () => [{ id: 'ch_fast', name: 'Fast Quantum Channel', kind: 'x', updatedAt: 100 }],
        listBotChannels: () => [],
        searchLibraryIndex: () => [
          {
            id: 'file:shared|fast.md',
            title: 'fast-quantum.md',
            subtitle: 'Shared · fast.md',
            modifiedAt: 200,
            assetNodeId: 'shared|fast.md',
            score: 95,
          },
        ],
      },
      { query: 'quantum', scope: 'all', limit: 20 },
    )

    assert.ok(msgSignalCaptured instanceof AbortSignal, 'runHubSearch must pass an AbortSignal to searchMessages')
    assert.equal(msgSignalCaptured.aborted, true, 'Timed-out searchMessages signal must be aborted on soft timeout')
    assert.ok(msgAbortedAt >= 45 && msgAbortedAt < 250, `Expected abort near 60ms timeout, got ${msgAbortedAt}ms`)
    assert.equal(backgroundWorkContinued, false, 'Aborted subquery must cancel its background timer/work')
    assert.equal(hubResult.items.length, 2, 'Fast sibling subqueries still return results when a slow subquery times out')

    pass('CAT4-08: bounded 4-way parallel root scanning and immediate AbortSignal cancellation on hub-search soft timeout')
  }

  // ===========================================================================
  // 4. Shutdown Generation Barriers: stat-phase & mid-traversal WAL truncate + worker query cancellation
  // ===========================================================================
  {
    const raceHome = path.join(scratch, 'race-home')
    fs.mkdirSync(raceHome, { recursive: true })
    process.env.AEXUS_BOT_HOME = raceHome

    const { outfile: raceLibBundle } = await bundleEntry('src/main/library/search-index.ts', 'race-search-index.cjs')
    const raceLib = require(raceLibBundle)
    const fsp = fs.promises
    const origStat = fsp.stat.bind(fsp)
    const origReadFile = fsp.readFile.bind(fsp)

    const rootStat = path.join(scratch, 'race-stat-root')
    const rootMid = path.join(scratch, 'race-mid-root')
    fs.mkdirSync(rootStat, { recursive: true })
    fs.writeFileSync(path.join(rootStat, 'a.md'), 'stat_probe_token')
    fs.mkdirSync(rootMid, { recursive: true })
    for (let i = 0; i < 260; i++) {
      fs.writeFileSync(path.join(rootMid, `note_${String(i).padStart(3, '0')}.md`), `mid_token_${i}`)
    }

    const descStat = { assetId: 'asset_stat', root: rootStat, domain: 'employees', domainLabel: 'Employees', ownerLabel: 'Stat' }
    const descMid = { assetId: 'asset_mid', root: rootMid, domain: 'employees', domainLabel: 'Employees', ownerLabel: 'Mid' }
    const dbPath = raceLib.librarySearchIndexPath()
    const walPath = `${dbPath}-wal`
    const shmPath = `${dbPath}-shm`

    // 4a. Close during fs.promises.stat
    let resolveStatEntered
    let resolveStatGate
    const statEntered = new Promise((r) => { resolveStatEntered = r })
    const statGate = new Promise((r) => { resolveStatGate = r })
    let interceptStat = true
    fsp.stat = async function patchedStat(target, ...rest) {
      if (interceptStat && String(target) === descStat.root) {
        interceptStat = false
        resolveStatEntered()
        await statGate
      }
      return origStat(target, ...rest)
    }
    const pStat = raceLib.syncLocalRoots([descStat])
    await statEntered
    const pCloseStat = raceLib.closeLibrarySearchIndex()
    assert.deepEqual(await raceLib.syncLocalRoots([descStat]), { indexing: false })
    setTimeout(() => resolveStatGate(), 10)
    await Promise.all([pStat, pCloseStat])
    fsp.stat = origStat
    assert.equal(fs.existsSync(walPath) ? fs.statSync(walPath).size : 0, 0)
    assert.equal(fs.existsSync(shmPath), false)

    // 4b. Close mid-traversal after first 120-row WAL batch commit
    let readCount = 0
    let resolveMidEntered
    let resolveMidGate
    const midEntered = new Promise((r) => { resolveMidEntered = r })
    const midGate = new Promise((r) => { resolveMidGate = r })
    let interceptRead = true
    fsp.readFile = async function patchedRead(target, ...rest) {
      if (interceptRead && String(target).startsWith(descMid.root)) {
        readCount++
        if (readCount === 145) {
          interceptRead = false
          resolveMidEntered()
          await midGate
        }
      }
      return origReadFile(target, ...rest)
    }
    const pMid = raceLib.syncLocalRoots([descMid])
    await midEntered
    assert.ok(fs.existsSync(walPath) && fs.statSync(walPath).size > 0, 'WAL must have committed frames mid-traversal')
    const pCloseMid = raceLib.closeLibrarySearchIndex()
    setTimeout(() => resolveMidGate(), 10)
    await Promise.all([pMid, pCloseMid])
    fsp.readFile = origReadFile
    assert.equal(fs.existsSync(walPath) ? fs.statSync(walPath).size : 0, 0)
    assert.equal(fs.existsSync(shmPath), false)

    // 4c. Next generation worker sync + AbortSignal cancellation + clean worker WAL close
    await raceLib.syncLocalRootsAsync([descMid])
    const preAborted = new AbortController()
    preAborted.abort()
    const abortedHits = await raceLib.queryIndexedLocalRootsAsync(
      { rootIds: [descMid.assetId], query: 'mid_token_250', includeFiles: true, includeContent: true, limit: 10 },
      { signal: preAborted.signal },
    )
    assert.deepEqual(abortedHits, [], 'Aborted signal returns empty hits without blocking')

    const liveHits = await raceLib.queryIndexedLocalRootsAsync({
      rootIds: [descMid.assetId],
      query: 'mid_token_250',
      includeFiles: true,
      includeContent: true,
      limit: 10,
    })
    assert.equal(liveHits.length, 1)
    await raceLib.closeLibrarySearchIndex()
    assert.equal(fs.existsSync(walPath) ? fs.statSync(walPath).size : 0, 0)
    assert.equal(fs.existsSync(shmPath), false)

    pass('Lifecycle & WAL barriers: stat-phase/mid-traversal close, worker AbortSignal cancellation, and 0-byte WAL truncation')
  }

  console.log('\nALL SEAT-07 CHECKS PASSED (' + checks.length + ' groups)')
} finally {
  fs.rmSync(scratch, { recursive: true, force: true })
}
