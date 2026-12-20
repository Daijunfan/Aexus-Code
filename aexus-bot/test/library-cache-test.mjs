// Deterministic unit tests for src/renderer/src/library/libraryCache.ts:
//   1. Module-level api.onEvent invalidates cachedSnapshot, folderCache, and workspace/info caches
//      even when LibraryView is unmounted (channel:changed, store:changed, hosts:changed, access:changed, chat:changed, conversation:files-changed, client:connected).
//   2. Out-of-order fetchLibraryCatalog() responses and in-flight requests spanning an invalidation epoch
//      do not mark stale snapshots as fresh or overwrite newer requests.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'

const require = createRequire(import.meta.url)
const esbuild = require('esbuild')
const rootDir = path.resolve(import.meta.dirname, '..')
const tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aexus-libcache-test-')))

try {
  const listeners = new Set()
  const callLog = []
  let treeRev = 1
  let pendingTreeResolve = null
  let holdNextTree = false

  globalThis.localStorage = {
    getItem: () => null,
    setItem: () => {},
    removeItem: () => {},
  }
  globalThis.sessionStorage = {
    getItem: () => 'test-client',
    setItem: () => {},
    removeItem: () => {},
  }
  globalThis.document = {
    documentElement: { lang: 'en', dataset: {}, getAttribute: () => null, setAttribute: () => {} },
    addEventListener: () => {},
    removeEventListener: () => {},
  }
  globalThis.window = {
    localStorage: globalThis.localStorage,
    sessionStorage: globalThis.sessionStorage,
    document: globalThis.document,
    navigator: globalThis.navigator ?? { language: 'en-US' },
    addEventListener: () => {},
    removeEventListener: () => {},
    agents: {
      mode: 'desktop',
      onEvent(fn) {
        listeners.add(fn)
        return () => listeners.delete(fn)
      },
      async call(cmd, args) {
        callLog.push({ cmd, args })
        if (cmd === 'assets.tree') {
          if (holdNextTree) {
            holdNextTree = false
            return await new Promise((resolve) => {
              pendingTreeResolve = resolve
            })
          }
          return { id: 'root', name: 'Root', directory: true, children: [{ id: `rev-${treeRev}`, name: `rev-${treeRev}`, directory: true }] }
        }
        if (cmd === 'host.list') return []
        if (cmd === 'chat.list') return []
        if (cmd === 'channel.list') return [{ id: `ch-${treeRev}`, name: `Channel ${treeRev}` }]
        if (cmd === 'assets.info') return { verified: 'local', workspacePath: `/tmp/ws-${treeRev}` }
        return null
      },
    },
  }

  const outFile = path.join(tmpDir, 'libraryCache.mjs')
  await esbuild.build({
    entryPoints: [path.join(rootDir, 'src/renderer/src/library/libraryCache.ts')],
    outfile: outFile,
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: 'es2022',
    logLevel: 'silent',
  })

  const cache = await import(pathToFileURL(outFile).href)
  const emit = (channel, payload = {}) => {
    for (const fn of listeners) fn({ channel, payload })
  }

  // 1. Prime catalog and folder/asset-info caches
  const snap1 = await cache.fetchLibraryCatalog(false)
  assert.equal(snap1.channels[0].id, 'ch-1')
  assert.ok(snap1.fetchedAt > 0)
  cache.setLibraryFolderCache('channel:ch-1', 'name', false, [], null)
  cache.setLibraryFolderCache('employee:emp-1', 'name', false, [], null)
  await cache.fetchAssetInfoCached('employee:emp-1|a.txt', 10, 100)
  assert.equal(cache.peekAssetRootWorkspace('employee:emp-1'), '/tmp/ws-1')

  // Cached hit within TTL skips RPCs
  const prevCalls = callLog.length
  const snapHit = await cache.fetchLibraryCatalog(false)
  assert.equal(snapHit.channels[0].id, 'ch-1')
  assert.equal(callLog.length, prevCalls)

  // 2. Unrelated channel:changed kind does not invalidate; channels/posts/sources does
  emit('channel:changed', { kind: 'reads' })
  assert.ok(cache.peekLibraryCatalogCache().fetchedAt > 0)
  assert.ok(cache.peekLibraryFolderCache('channel:ch-1', 'name', false))

  treeRev = 2
  emit('channel:changed', { kind: 'channels' })
  assert.equal(cache.peekLibraryCatalogCache().fetchedAt, 0, 'channel:changed(channels) must mark catalog stale')
  assert.equal(cache.peekLibraryFolderCache('channel:ch-1', 'name', false), null, 'channel folder cache must invalidate')
  assert.ok(cache.peekLibraryFolderCache('employee:emp-1', 'name', false), 'employee folder cache stays intact on channel:changed')

  const snap2 = await cache.fetchLibraryCatalog(false)
  assert.equal(snap2.channels[0].id, 'ch-2', 'fetchLibraryCatalog(false) must re-fetch immediately after channel:changed')

  // 3. store:changed with members:true invalidates catalog + folder + workspace caches; inbox-only leaves folder cache intact
  emit('store:changed', { changes: { baseRevision: 1, revision: 2, fields: ['sessions'], employeeIds: ['emp-1'], authority: false, members: false, inbox: true } })
  assert.ok(cache.peekLibraryFolderCache('employee:emp-1', 'name', false), 'inbox-only store:changed keeps employee folder cache')

  treeRev = 3
  emit('store:changed', { changes: { baseRevision: 2, revision: 3, fields: ['sessions'], employeeIds: ['emp-2'], authority: false, members: true, inbox: true } })
  assert.equal(cache.peekLibraryFolderCache('employee:emp-1', 'name', false), null, 'members store:changed clears folder cache')
  assert.equal(cache.peekAssetRootWorkspace('employee:emp-1'), null, 'members store:changed clears workspace cache')
  assert.equal(cache.peekLibraryCatalogCache().fetchedAt, 0)

  const snap3 = await cache.fetchLibraryCatalog(true)
  assert.equal(snap3.channels[0].id, 'ch-3')

  // 4. In-flight request spanning an invalidation event stays marked stale (fetchedAt === 0)
  //    and cannot overwrite newer patchLibraryCatalogCache() / refreshed state via onPartial or Promise.all
  holdNextTree = true
  const partialSnaps = []
  const epochBefore = cache.getLibraryCatalogInvalidationEpoch()
  const inflightPromise = cache.fetchLibraryCatalog(true, (snap) => partialSnaps.push(snap))
  // Wait a microtask so fast RPCs (channel.list -> ch-3) settle before the invalidation event
  await Promise.resolve()
  await Promise.resolve()
  const partialCountBeforeInvalidation = partialSnaps.length
  emit('hosts:changed', {})
  assert.ok(cache.getLibraryCatalogInvalidationEpoch() > epochBefore, 'invalidation must advance invalidation epoch')
  // Simulate refreshCatalogChannels patching newer data while slow pTree is still pending
  cache.patchLibraryCatalogCache({ channels: [{ id: 'ch-newer', name: 'Channel Newer' }] })
  treeRev = 4
  pendingTreeResolve({ id: 'root', name: 'Root', directory: true, children: [{ id: 'stale-tree', name: 'stale-tree', directory: true }] })
  const spanSnap = await inflightPromise
  assert.equal(spanSnap.fetchedAt, 0, 'in-flight fetch spanning invalidation must not mark snapshot fresh')
  assert.equal(partialSnaps.length, partialCountBeforeInvalidation, 'stale pTree resolving after invalidation must not invoke onPartial')
  assert.equal(cache.peekLibraryCatalogCache().channels[0].id, 'ch-newer', 'stale Promise.all resolution must not overwrite newer patched channels')
  assert.notEqual(cache.peekLibraryCatalogCache().tree?.children?.[0]?.id, 'stale-tree', 'stale pTree must not overwrite cached tree after invalidation')

  const snap4 = await cache.fetchLibraryCatalog(false)
  assert.equal(snap4.channels[0].id, 'ch-4')

  // 4b. In-flight fetchLibraryCatalog(true) spanning invalidation + newer fetchLibraryCatalog(true) resolves to newer data
  holdNextTree = true
  const olderInflight = cache.fetchLibraryCatalog(true)
  emit('channel:changed', { kind: 'channels' })
  treeRev = 5
  const newerInflight = cache.fetchLibraryCatalog(true)
  pendingTreeResolve({ id: 'root', name: 'Root', directory: true, children: [{ id: 'stale-5', name: 'stale-5', directory: true }] })
  const [olderRes, newerRes] = await Promise.all([olderInflight, newerInflight])
  assert.equal(newerRes.channels[0].id, 'ch-5')
  assert.equal(olderRes.channels[0].id, 'ch-5', 'older invalidated fetch must yield to newer in-flight fetch')
  assert.equal(cache.peekLibraryCatalogCache().channels[0].id, 'ch-5')

  // 5. client:connected clears catalog completely
  emit('client:connected', {})
  assert.equal(cache.peekLibraryCatalogCache(), null)

  console.log('PASS libraryCache invalidation, epoch ordering, and event-driven staleness prevention')
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true })
}
