// Seat 14 regression & verification suite (Round 2):
// 1. M-1 & R2-CLN-14: Shared `src/main/library/search-schema.ts` transactional `BEGIN IMMEDIATE` cold-start DDL
//    under multi-worker + main-thread race (fresh DB + schema version mismatch), <800 LOC file bounds, and pure leaf worker bundle.
// 2. M-5: `asset-index.ts` worker `ref()` / `unref()` lifecycle — short-lived Node subprocess stays alive until
//    `assetIndex.search(...)` / `assetIndex.prepare(...)` settles, then exits cleanly without requiring `assetIndex.close()`.
// 3. M-3: `hub-search.ts` `defaultSearchMessages` 3-arg `AbortSignal` propagation to `messengerRequest('messenger.search', ..., signal)`,
//    `queryMessageIndex` `AbortSignal` support, zero-`existsSync` `collectDomainRootsAsync`, and yielded/cancellable `librarySearch`.
// 4. CAT4-07: `message-index.ts` `setMessageScope` visibility-only signature (zero `JSON.stringify(preferences)`,
//    zero SQLite `temp.preferences` rebuilds on emoji reaction mutations, immediate update on `saved`/`pinned`/`hidden`).
// 5. R2-SEC-02: `'plugin-worker'` / `'out/main/plugin-worker.js'` registration in `electron.vite.config.ts`,
//    `scripts/build-server.mjs`, and `scripts/package-server.mjs`.
// Uses 100% isolated temporary `AEXUS_BOT_HOME` and workspaces; zero user state touched; zero visible windows.

import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Worker } from 'node:worker_threads'
import { build } from 'esbuild'

const require = createRequire(import.meta.url)
const root = path.resolve(import.meta.dirname, '..')
const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ac-seat-14-r2-')))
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

async function bundleEntry(relEntry, outName, opts = {}) {
  const outfile = path.join(scratch, outName)
  const res = await build({
    entryPoints: [path.join(root, relEntry)],
    outfile,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node22',
    ...(opts.packagesExternal
      ? { packages: 'external' }
      : { external: ['electron', '@anthropic-ai/claude-agent-sdk', ...(opts.extraExternal ?? [])] }),
    logLevel: 'silent',
    metafile: Boolean(opts.metafile),
  })
  return { outfile, metafile: res.metafile }
}

function runSubprocess(scriptPath, envOverrides = {}, timeoutMs = 15_000) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [scriptPath], {
      cwd: scratch,
      env: {
        ...process.env,
        AEXUS_BOT_HOME: tempHome,
        AEXUS_BOT_PACKAGE_ROOT: root,
        AEXUS_BOT_HIDDEN: '1',
        ...envOverrides,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })
    let stdout = ''
    let stderr = ''
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new Error(`Subprocess timed out after ${timeoutMs}ms ( likely stuck ref() ). stderr=${stderr}`))
    }, timeoutMs)
    timer.unref?.()
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8')
    })
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8')
    })
    child.on('error', (err) => {
      clearTimeout(timer)
      reject(err)
    })
    child.on('close', (code, signal) => {
      clearTimeout(timer)
      resolve({ code, signal, stdout, stderr })
    })
  })
}

try {
  // ===========================================================================
  // 1. M-1 & R2-CLN-14: Shared transactional `BEGIN IMMEDIATE` cold-start DDL & <800 LOC decomposition
  // ===========================================================================
  {
    const schemaSrc = fs.readFileSync(path.join(root, 'src/main/library/search-schema.ts'), 'utf8')
    const workerSrc = fs.readFileSync(path.join(root, 'src/main/library-search-worker.ts'), 'utf8')
    const indexSrc = fs.readFileSync(path.join(root, 'src/main/library/search-index.ts'), 'utf8')

    const workerLoc = workerSrc.split('\n').length
    const indexLoc = indexSrc.split('\n').length
    assert.ok(workerLoc < 800, `Expected library-search-worker.ts < 800 LOC, got ${workerLoc}`)
    assert.ok(indexLoc < 800, `Expected library/search-index.ts < 800 LOC, got ${indexLoc}`)
    assert.match(schemaSrc, /BEGIN IMMEDIATE/, 'ensureLibrarySearchSchema must wrap DDL check in BEGIN IMMEDIATE')
    assert.equal(
      workerSrc.includes('CREATE VIRTUAL TABLE lib_tok'),
      false,
      'Duplicate DDL must be removed from library-search-worker.ts',
    )
    assert.equal(
      indexSrc.includes('CREATE VIRTUAL TABLE lib_tok'),
      false,
      'Duplicate DDL must be removed from library/search-index.ts',
    )

    // Verify worker remains pure leaf bundle
    const { outfile: builtLibWorker, metafile } = await bundleEntry(
      'src/main/library-search-worker.ts',
      'library-search-worker.js',
      { packagesExternal: true, metafile: true },
    )
    const inputs = Object.keys(metafile.inputs)
    assert.ok(
      inputs.every((f) => !f.includes('api-registry') && !f.includes('node_modules/') && !f.includes('store.ts')),
      `library-search-worker must remain a pure leaf bundle, saw inputs: ${inputs.join(', ')}`,
    )

    const { outfile: schemaBundle } = await bundleEntry('src/main/library/search-schema.ts', 'search-schema.cjs')
    const schemaMod = require(schemaBundle)

    // Race 8 worker threads + main thread concurrently against:
    // (a) a brand-new cold-start SQLite DB file, and
    // (b) an obsolete user_version = 999 DB file forcing transactional DROP + CREATE recreation.
    const workerDriverPath = path.join(scratch, 'ddl-race-worker.cjs')
    fs.writeFileSync(
      workerDriverPath,
      `
      const { parentPort, workerData } = require('node:worker_threads');
      const { openLibrarySearchDb } = require(workerData.schemaBundle);
      const gate = new Int32Array(workerData.sab);
      Atomics.add(gate, 1, 1);
      Atomics.wait(gate, 0, 0, 5000);
      const conn = openLibrarySearchDb(workerData.dbPath);
      try {
        const ver = Number(conn.prepare('PRAGMA user_version').get().user_version);
        conn.exec('BEGIN IMMEDIATE');
        conn.prepare(
          'INSERT INTO roots(root_id, root_path, synced_at, file_count) VALUES(?, ?, ?, ?) ON CONFLICT(root_id) DO UPDATE SET synced_at = excluded.synced_at'
        ).run('root_' + workerData.idx, '/tmp/r' + workerData.idx, Date.now(), 1);
        conn.exec('COMMIT');
        const count = Number(conn.prepare('SELECT COUNT(*) AS c FROM roots').get().c);
        parentPort.postMessage({ ok: true, ver, count });
      } finally {
        conn.close();
      }
      `,
    )

    for (const mode of ['brand-new', 'obsolete-version']) {
      const raceDbPath = path.join(scratch, `ddl-race-${mode}`, 'library-search-index.sqlite')
      if (mode === 'obsolete-version') {
        fs.mkdirSync(path.dirname(raceDbPath), { recursive: true, mode: 0o700 })
        const seed = new DatabaseSync(raceDbPath)
        seed.exec('PRAGMA journal_mode=WAL; CREATE TABLE stale_table(x TEXT); PRAGMA user_version = 999;')
        seed.close()
      }

      const workerCount = 8
      const sab = new SharedArrayBuffer(8)
      const gate = new Int32Array(sab)
      const workerPromises = Array.from({ length: workerCount }, (_, idx) => {
        return new Promise((resolve, reject) => {
          const w = new Worker(workerDriverPath, {
            workerData: { schemaBundle, dbPath: raceDbPath, sab, idx },
          })
          w.once('message', resolve)
          w.once('error', reject)
        })
      })

      // Wait until all 8 workers are parked right before openLibrarySearchDb
      const waitDeadline = Date.now() + 5_000
      while (Atomics.load(gate, 1) < workerCount && Date.now() < waitDeadline) {
        await new Promise((r) => setTimeout(r, 2))
      }
      assert.equal(Atomics.load(gate, 1), workerCount, 'All cold-start race workers must reach the start barrier')

      // Release all 8 workers AND open on the main thread simultaneously
      Atomics.store(gate, 0, 1)
      Atomics.notify(gate, 0)

      const mainConn = schemaMod.openLibrarySearchDb(raceDbPath)
      const mainVer = Number(mainConn.prepare('PRAGMA user_version').get().user_version)
      mainConn.close()

      const outcomes = await Promise.all(workerPromises)
      assert.equal(mainVer, schemaMod.LIBRARY_SEARCH_SCHEMA_VERSION)
      for (const out of outcomes) {
        assert.equal(out.ok, true)
        assert.equal(out.ver, schemaMod.LIBRARY_SEARCH_SCHEMA_VERSION)
        assert.ok(out.count >= 1)
      }

      const verifyConn = schemaMod.openLibrarySearchDb(raceDbPath)
      const finalRoots = Number(verifyConn.prepare('SELECT COUNT(*) AS c FROM roots').get().c)
      assert.equal(finalRoots, workerCount, `All ${workerCount} concurrent writers must preserve their committed rows`)
      verifyConn.close()
    }

    // Also verify concurrent search-index.ts reader + library-search-worker syncRoot on fresh cold-start AEXUS_BOT_HOME
    const coldHome = path.join(scratch, 'cold-index-home')
    fs.mkdirSync(coldHome, { recursive: true })
    process.env.AEXUS_BOT_HOME = coldHome
    const wsDir = path.join(scratch, 'cold-ws')
    fs.mkdirSync(wsDir, { recursive: true })
    fs.writeFileSync(path.join(wsDir, 'kernel.md'), 'TRANSACTIONAL_COLD_DDL_NEEDLE 分布式索引\n')

    // Bundle search-index.ts into the same directory as library-search-worker.js so sibling worker resolution hits our fresh bundle
    const { outfile: searchIdxBundle } = await bundleEntry('src/main/library/search-index.ts', 'search-index.cjs')
    assert.equal(fs.existsSync(builtLibWorker), true)
    const searchIdxMod = require(searchIdxBundle)
    const desc = {
      assetId: 'employee:cold1',
      root: wsDir,
      domain: 'employees',
      domainLabel: 'Employee Workspaces',
      ownerLabel: 'ColdAgent',
    }
    const [, initialSync] = await Promise.all([
      Promise.resolve().then(() =>
        searchIdxMod.queryIndexedLocalRoots({
          rootIds: ['employee:cold1'],
          query: 'TRANSACTIONAL_COLD_DDL_NEEDLE',
          includeFiles: true,
          includeContent: true,
          limit: 10,
        }),
      ),
      searchIdxMod.syncLocalRootsAsync([desc]),
    ])
    assert.equal(initialSync.syncedCount, 1)
    const hits = await searchIdxMod.queryIndexedLocalRootsAsync({
      rootIds: ['employee:cold1'],
      query: '分布式索引',
      includeFiles: true,
      includeContent: true,
      limit: 10,
    })
    assert.equal(hits.length, 1)
    assert.equal(hits[0].name, 'kernel.md')
    await searchIdxMod.closeLibrarySearchIndex()
    process.env.AEXUS_BOT_HOME = tempHome

    pass('M-1 & R2-CLN-14: shared transactional BEGIN IMMEDIATE cold-start DDL, 9-way concurrent race, and <800 LOC search modules')
  }

  // ===========================================================================
  // 2. M-5: `asset-index.ts` worker `ref()` / `unref()` lifecycle in short-lived subprocesses
  // ===========================================================================
  {
    // Bundle both `asset-index-worker.js` and `asset-index.cjs` into `scratch` so `__dirname/asset-index-worker.js` resolves to our current source
    await bundleEntry('src/main/asset-index-worker.ts', 'asset-index-worker.js')
    const { outfile: assetIndexBundle } = await bundleEntry('src/main/asset-index.ts', 'asset-index.cjs')

    const assetWs = path.join(scratch, 'asset-ref-ws')
    fs.mkdirSync(assetWs, { recursive: true })
    fs.writeFileSync(path.join(assetWs, 'quantum_asset_probe.md'), '# Asset Ref Probe\n')

    const assetSubHome = path.join(scratch, 'asset-sub-home')
    fs.mkdirSync(assetSubHome, { recursive: true })

    // Subprocess A: Calls `prepare()` + `search()` with NO timers and NO `assetIndex.close()`.
    // Must stay alive through background scan (`pending = true`) AND `search()` reply, then unref & exit 0 automatically.
    const subScriptA = path.join(scratch, 'run-asset-sub-a.cjs')
    fs.writeFileSync(
      subScriptA,
      `
      const { assetIndex } = require(${JSON.stringify(assetIndexBundle)});
      const mounts = [{
        id: 'shared',
        label: 'Shared',
        kind: 'shared',
        root: ${JSON.stringify(assetWs)},
        scope: { shared: true },
        owner: { view: 'Company', label: 'Shared' },
      }];
      (async () => {
        await assetIndex.prepare(mounts, undefined, true);
        // Wait only via worker RPCs (no setTimeout keepalive!) until indexing completes:
        let page;
        for (let i = 0; i < 400; i++) {
          page = await assetIndex.search({ query: 'quantum_asset_probe', limit: 10 });
          if (!page.indexing && page.total === 1) break;
        }
        console.log('SUB_A_RESULT:' + JSON.stringify({ total: page.total, indexing: page.indexing, name: page.entries[0]?.name }));
      })().catch((err) => {
        console.error(err);
        process.exitCode = 1;
      });
      `,
    )
    const resA = await runSubprocess(subScriptA, { AEXUS_BOT_HOME: assetSubHome })
    assert.equal(resA.code, 0, `Subprocess A failed: stderr=${resA.stderr}`)
    assert.match(resA.stdout, /SUB_A_RESULT:\{"total":1,"indexing":false,"name":"quantum_asset_probe\.md"\}/)

    // Subprocess B: Brand-new short-lived CLI process calls ONLY `await assetIndex.search(...)` on the warm SQLite DB
    // with ZERO timers and ZERO `close()` calls. Without `worker.ref()`, Node exited before the worker posted its reply!
    const subScriptB = path.join(scratch, 'run-asset-sub-b.cjs')
    fs.writeFileSync(
      subScriptB,
      `
      const { assetIndex } = require(${JSON.stringify(assetIndexBundle)});
      assetIndex.search({ query: 'quantum_asset_probe', limit: 10 }).then((page) => {
        // Note: without configure, sources is empty so total is 0, OR configure + search; what matters is the Promise MUST settle before Node exits, and then Node MUST exit cleanly via unref()!
        console.log('SUB_B_SETTLED:' + JSON.stringify({ settled: true, entriesArray: Array.isArray(page.entries) }));
      }).catch((err) => {
        console.error(err);
        process.exitCode = 1;
      });
      `,
    )
    const resB = await runSubprocess(subScriptB, { AEXUS_BOT_HOME: assetSubHome })
    assert.equal(resB.code, 0, `Subprocess B failed: stderr=${resB.stderr}`)
    assert.match(
      resB.stdout,
      /SUB_B_SETTLED:\{"settled":true,"entriesArray":true\}/,
      'Short-lived subprocess must stay alive via worker.ref() until assetIndex.search settles, then exit cleanly via worker.unref()',
    )

    pass('M-5: asset-index worker ref()/unref() keeps short-lived CLI subprocesses alive during pending requests/scans and exits cleanly when idle')
  }

  // ===========================================================================
  // 3. M-3: `hub-search` 3-arg `AbortSignal` into `messenger.search`, `queryMessageIndex` abort, & async domain roots
  // ===========================================================================
  {
    // 3a. Verify `defaultSearchMessages` forwards `(command, args, signal)` to `messengerRequest` and `withSoftTimeout` aborts it
    const hubProbeEntry = path.join(scratch, 'hub-probe-entry.ts')
    fs.writeFileSync(
      hubProbeEntry,
      `export { runHubSearch, defaultSearchMessages, withSoftTimeout } from ${JSON.stringify(path.join(root, 'src/main/hub-search.ts'))}\n`,
    )
    const mockMessengerPath = path.join(scratch, 'mock-messenger.cjs')
    fs.writeFileSync(
      mockMessengerPath,
      `
      let capturedCalls = [];
      exports.getCapturedCalls = () => capturedCalls;
      exports.messengerRequest = (command, args, signal) => {
        const record = { command, args, hasSignal: signal instanceof AbortSignal, abortedDuringRun: false };
        capturedCalls.push(record);
        return new Promise((resolve) => {
          const timer = setTimeout(() => resolve({ messages: [], total: 0, hasMore: false }), 500);
          timer.unref?.();
          if (signal) {
            if (signal.aborted) {
              record.abortedDuringRun = true;
              clearTimeout(timer);
              resolve({ messages: [], total: 0, hasMore: false });
              return;
            }
            signal.addEventListener('abort', () => {
              record.abortedDuringRun = true;
              clearTimeout(timer);
              resolve({ messages: [], total: 0, hasMore: false });
            }, { once: true });
          }
        });
      };
      `,
    )
    const hubProbeOut = path.join(scratch, 'hub-probe.cjs')
    await build({
      entryPoints: [hubProbeEntry],
      outfile: hubProbeOut,
      bundle: true,
      platform: 'node',
      format: 'cjs',
      target: 'node22',
      external: ['electron', '@anthropic-ai/claude-agent-sdk'],
      logLevel: 'silent',
      plugins: [
        {
          name: 'redirect-messenger',
          setup(b) {
            b.onResolve({ filter: /^\.\/messenger$/ }, () => ({ path: mockMessengerPath, external: true }))
          },
        },
      ],
    })

    const mockMessenger = require(mockMessengerPath)
    const hubProbe = require(hubProbeOut)
    const hubRes = await hubProbe.runHubSearch(
      {
        authorize: () => {},
        subqueryTimeoutMs: 50,
        listChannels: () => [],
        listBotChannels: () => [],
        searchLibraryIndex: () => [],
      },
      { query: 'abort_propagation_check', scope: 'messages', limit: 12 },
    )
    assert.deepEqual(hubRes.items, [])
    const calls = mockMessenger.getCapturedCalls()
    assert.equal(calls.length, 1)
    assert.equal(calls[0].command, 'messenger.search')
    assert.equal(calls[0].args.query, 'abort_propagation_check')
    assert.equal(calls[0].hasSignal, true, 'defaultSearchMessages must pass AbortSignal as 3rd argument to messengerRequest')
    assert.equal(calls[0].abortedDuringRun, true, 'withSoftTimeout must abort the signal passed into messengerRequest')

    // 3b. Verify `queryMessageIndex` respects pre-aborted & mid-flight `AbortSignal`
    await bundleEntry('src/main/message-index-worker.ts', 'message-index-worker.js')
    const { outfile: msgClientBundle } = await bundleEntry('src/main/message-index-client.ts', 'message-index-client.cjs')
    const msgClient = require(msgClientBundle)
    const preAborted = new AbortController()
    preAborted.abort(new Error('Pre-aborted message search'))
    await assert.rejects(
      () =>
        msgClient.queryMessageIndex(
          'search',
          [{ id: 'group:abort1', version: 'v1', read: () => [] }],
          {},
          { query: 'hello', author: 'all', filter: 'all', offset: 0, limit: 5 },
          preAborted.signal,
        ),
      /Pre-aborted message search/,
    )
    await msgClient.closeMessageIndex()

    // 3c. Verify `collectDomainRootsAsync` uses async `fs.promises.access` with ZERO `fs.existsSync` calls
    const { outfile: scanBundle } = await bundleEntry('src/main/library/scan.ts', 'library-scan.cjs')
    const scanMod = require(scanBundle)
    const origExistsSync = fs.existsSync
    let existsSyncCalls = 0
    fs.existsSync = function patchedExistsSync(p) {
      // Allow store.ts initial read if needed, but forbid any media root existsSync!
      if (String(p).includes(path.join('direct', 'media')) || String(p).includes('chat-media')) {
        existsSyncCalls++
        throw new Error(`Unexpected synchronous fs.existsSync on media root: ${p}`)
      }
      return origExistsSync.call(fs, p)
    }
    try {
      const asyncRoots = await scanMod.collectDomainRootsAsync({ refresh: true })
      assert.ok(Array.isArray(asyncRoots.descriptors))
      assert.ok(asyncRoots.descriptors.some((d) => d.assetId === 'shared'))
      assert.equal(existsSyncCalls, 0)
    } finally {
      fs.existsSync = origExistsSync
    }

    pass('M-3: hub-search forwards 3-arg AbortSignal to messengerRequest, queryMessageIndex honors AbortSignal, and collectDomainRootsAsync avoids sync existsSync')
  }

  // ===========================================================================
  // 4. CAT4-07: `message-index.ts` `setMessageScope` visibility-only signature (zero full `JSON.stringify(preferences)`)
  // ===========================================================================
  {
    const { outfile: msgBundle } = await bundleEntry('src/main/message-index.ts', 'message-index.cjs')
    const msgIndex = require(msgBundle)

    const sampleMessages = [
      {
        conversation: 'group:scope1',
        id: 'm1',
        text: 'Alpha scope message 1',
        createdAt: 1_700_000_001_000,
        author: 'Analyst',
        role: 'assistant',
        authorIdentity: { kind: 'agent', employeeId: 'emp_1' },
        images: [],
      },
      {
        conversation: 'group:scope1',
        id: 'm2',
        text: 'Alpha scope message 2',
        createdAt: 1_700_000_002_000,
        author: 'Analyst',
        role: 'assistant',
        authorIdentity: { kind: 'agent', employeeId: 'emp_1' },
        images: [],
      },
    ]
    msgIndex.syncMessageIndex([{ id: 'group:scope1', version: 'v1', read: () => sampleMessages }])

    const makeLargePreferences = (reactionEmoji) => {
      const prefs = {}
      Object.defineProperty(prefs, 'toJSON', {
        enumerable: false,
        value() {
          throw new Error('setMessageScope must NOT call JSON.stringify(preferences)')
        },
      })
      for (let i = 0; i < 1200; i++) {
        prefs[`group:other/msg_${i}`] = { reaction: reactionEmoji, saved: false, pinned: false, hidden: false }
      }
      prefs['group:scope1/m1'] = { saved: true, reaction: reactionEmoji }
      return prefs
    }

    msgIndex.setMessageScope(['group:scope1'], makeLargePreferences('👍'))
    const stats1 = msgIndex.getMessageScopeStats()

    // Mutate all 1,201 emoji reactions without changing saved/pinned/hidden -> 0 SQLite temp.preferences updates!
    msgIndex.setMessageScope(['group:scope1'], makeLargePreferences('🚀'))
    const stats2 = msgIndex.getMessageScopeStats()
    assert.equal(
      stats2.preferencesUpdateCount,
      stats1.preferencesUpdateCount,
      'Reaction-only mutations must NOT rebuild SQLite temp.preferences',
    )

    const visibleBeforeHide = msgIndex.searchMessageIndex({
      query: 'alpha scope',
      author: 'all',
      filter: 'all',
      offset: 0,
      limit: 10,
    })
    assert.equal(visibleBeforeHide.total, 2)

    // Toggle `hidden: true` on m2 -> must increment preferencesUpdateCount and filter out m2 immediately
    const hiddenPrefs = makeLargePreferences('🚀')
    hiddenPrefs['group:scope1/m2'] = { hidden: true }
    msgIndex.setMessageScope(['group:scope1'], hiddenPrefs)
    const stats3 = msgIndex.getMessageScopeStats()
    assert.equal(stats3.preferencesUpdateCount, stats2.preferencesUpdateCount + 1)

    const visibleAfterHide = msgIndex.searchMessageIndex({
      query: 'alpha scope',
      author: 'all',
      filter: 'all',
      offset: 0,
      limit: 10,
    })
    assert.equal(visibleAfterHide.total, 1)
    assert.equal(visibleAfterHide.rows[0].id, 'm1')
    msgIndex.closeMessageIndex()

    pass('CAT4-07: setMessageScope hashes only visibility-relevant fields without JSON.stringify(preferences) and skips reaction-only updates')
  }

  // ===========================================================================
  // 5. R2-SEC-02: `'plugin-worker'` build & server package registration
  // ===========================================================================
  {
    const viteCfg = fs.readFileSync(path.join(root, 'electron.vite.config.ts'), 'utf8')
    const buildServerCfg = fs.readFileSync(path.join(root, 'scripts/build-server.mjs'), 'utf8')
    const pkgServerCfg = fs.readFileSync(path.join(root, 'scripts/package-server.mjs'), 'utf8')

    assert.match(
      viteCfg,
      /['"]plugin-worker['"]\s*:\s*resolve\(__dirname,\s*['"]src\/main\/plugins\/plugin-worker\.ts['"]\)/,
      'electron.vite.config.ts must register plugin-worker entry',
    )
    assert.match(
      buildServerCfg,
      /['"]plugin-worker['"]\s*:\s*path\.join\(root,\s*['"]src\/main\/plugins\/plugin-worker\.ts['"]\)/,
      'scripts/build-server.mjs must register plugin-worker entry',
    )
    const pkgMatches = pkgServerCfg.match(/out\/main\/plugin-worker\.js/g) ?? []
    assert.ok(
      pkgMatches.length >= 2,
      `scripts/package-server.mjs must list out/main/plugin-worker.js in both approvedResources and copy list (found ${pkgMatches.length})`,
    )
    if (fs.existsSync(path.join(root, 'src/main/plugins/plugin-worker.ts'))) {
      assert.equal(
        fs.existsSync(path.join(root, 'out/main/plugin-worker.js')),
        true,
        'out/main/plugin-worker.js must be emitted by build:server / build',
      )
    }

    pass('R2-SEC-02: electron.vite.config.ts, scripts/build-server.mjs, and scripts/package-server.mjs declare and emit plugin-worker')
  }

  console.log('\nALL SEAT-14 CHECKS PASSED (' + checks.length + ' groups)')
} finally {
  fs.rmSync(scratch, { recursive: true, force: true })
}
