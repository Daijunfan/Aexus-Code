// Round 5 Seat 09 regression & verification suite (R5-IDX-01, R5-IDX-02, R5-IDX-03):
// 1. R5-IDX-01: `message-index.ts` & `message-index-client.ts` `:memory:` -> persistent `message-index.sqlite`
//    upgrade preserves all `channel:*` ephemeral search & gallery rows in RAM TEMP tables (zero disk leakage,
//    zero lost channel hits even when the durable-upgrade query scopes only to an `employee:*` conversation).
// 2. R5-IDX-02: `asset-index.ts` `prepare()` epoch check after `await request('configure', ...)` and mid-remote
//    sync epoch transitions never leave `remotePending > 0` or `indexing: true` stuck.
// 3. R5-IDX-03: `asset-index-worker.ts` multi-page remote sync reconciles/prunes vanished `files`, `directories`,
//    and `library_folders` (+ FTS5 trigram indexes) upon `cursor === -1` completion and records real `modified`
//    timestamps on remote `library_folders` (both explicit directory timestamps and Tunnel file-derived timestamps).
// Uses 100% isolated temporary `AEXUS_BOT_HOME` and workspaces; zero billed model calls; zero visible windows.

import assert from 'node:assert/strict'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { build } from 'esbuild'

const require = createRequire(import.meta.url)
const root = path.resolve(import.meta.dirname, '..')
const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ac-seat-r5-09-')))
fs.symlinkSync(path.join(root, 'node_modules'), path.join(scratch, 'node_modules'), 'dir')

process.env.AEXUS_BOT_PACKAGE_ROOT = root
process.env.AEXUS_BOT_HIDDEN = '1'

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

function clearModuleCache(filePath) {
  delete require.cache[require.resolve(filePath)]
}

try {
  // ===========================================================================
  // 1. R5-IDX-01 (Part A): Direct `message-index.ts` `:memory:` -> persistent SQLite upgrade
  // ===========================================================================
  {
    const homeDirect = path.join(scratch, 'home-msg-direct')
    fs.mkdirSync(homeDirect, { recursive: true })
    process.env.AEXUS_BOT_HOME = homeDirect

    const bundleDir = path.join(scratch, 'bundle-msg-direct')
    const msgIdxFile = await bundleEntry('src/main/message-index.ts', bundleDir, 'message-index.cjs')
    clearModuleCache(msgIdxFile)
    const msgIndex = require(msgIdxFile)

    const channelMessages = [
      {
        conversation: 'channel:ai_radar',
        id: 'post_001',
        text: 'CHANNEL_EPHEMERAL_ALPHA 量子芯片周报 https://example.com/q1',
        createdAt: 1_700_100_001_000,
        author: 'TechRadar',
        role: 'assistant',
        images: ['post_001/img_a.png', 'post_001/img_b.png'],
      },
      {
        conversation: 'channel:ai_radar',
        id: 'post_002',
        text: 'CHANNEL_EPHEMERAL_BETA 算力集群动态',
        createdAt: 1_700_100_002_000,
        author: 'TechRadar',
        role: 'assistant',
        images: ['post_002/img_c.png'],
      },
    ]
    const employeeMessages = [
      {
        conversation: 'employee:emp_alpha',
        id: 'dm_001',
        text: 'DURABLE_EMPLOYEE_GAMMA 季度研发总结',
        createdAt: 1_700_100_003_000,
        author: 'AlphaAgent',
        role: 'assistant',
        authorIdentity: { kind: 'agent', employeeId: 'emp_alpha' },
        images: ['dm_001/chart.png'],
      },
    ]

    const channelSource = { id: 'channel:ai_radar', version: 'ch-v1', read: () => channelMessages }
    const employeeSource = { id: 'employee:emp_alpha', version: 'emp-v1', read: () => employeeMessages }
    const prefs = { 'channel:ai_radar/post_001': { saved: true } }

    // Step 1: Index ONLY ephemeral channel source -> must stay strictly in `:memory:` (0 disk file)
    msgIndex.syncMessageIndex([channelSource], prefs)
    assert.equal(
      fs.existsSync(msgIndex.messageIndexPath()),
      false,
      'Ephemeral-only channel indexing must not create message-index.sqlite on disk',
    )

    const preUpgradeHits = msgIndex.searchMessageIndex({
      query: 'channel_ephemeral',
      author: 'all',
      filter: 'all',
      offset: 0,
      limit: 10,
    })
    assert.equal(preUpgradeHits.total, 2)

    // Step 2: Sync ONLY durable employee source (triggering open(true) upgrade without re-passing channelSource!)
    msgIndex.syncMessageIndex([employeeSource])
    assert.equal(
      fs.existsSync(msgIndex.messageIndexPath()),
      true,
      'First durable source must upgrade index to persistent message-index.sqlite',
    )

    // Step 3: Query across BOTH employee:emp_alpha and channel:ai_radar without changing channelSource.version
    msgIndex.setMessageScope(['employee:emp_alpha', 'channel:ai_radar'], prefs)

    const combinedSearch = msgIndex.searchMessageIndex({
      query: '',
      author: 'all',
      filter: 'all',
      offset: 0,
      limit: 10,
    })
    assert.equal(combinedSearch.total, 3, 'All 2 channel rows + 1 employee row must survive :memory: -> SQLite upgrade')

    const channelOnlyHit = msgIndex.searchMessageIndex({
      query: '量子芯片周报',
      author: 'all',
      filter: 'saved',
      offset: 0,
      limit: 10,
    })
    assert.equal(channelOnlyHit.total, 1, 'Saved channel search hit must be preserved after persistent upgrade')
    assert.equal(channelOnlyHit.rows[0].id, 'post_001')

    const combinedGallery = msgIndex.galleryMessageIndex({
      order: 'newest',
      direction: 'first',
      query: '',
      author: 'all',
      limit: 10,
    })
    assert.equal(combinedGallery.total, 4, 'All 3 channel images + 1 employee image must survive persistent upgrade')

    // Verify channel rows never leaked onto disk SQLite tables (`sources`, `messages`, `images`)
    const diskInspector = new DatabaseSync(msgIndex.messageIndexPath(), { readOnly: true })
    try {
      const diskChannelSources = diskInspector.prepare("SELECT COUNT(*) AS c FROM sources WHERE id LIKE 'channel:%'").get().c
      const diskChannelMsgs = diskInspector.prepare("SELECT COUNT(*) AS c FROM messages WHERE source LIKE 'channel:%'").get().c
      const diskChannelImgs = diskInspector.prepare("SELECT COUNT(*) AS c FROM images WHERE source LIKE 'channel:%'").get().c
      assert.equal(Number(diskChannelSources), 0, 'Ephemeral channel sources must never be written to persistent sources table')
      assert.equal(Number(diskChannelMsgs), 0, 'Ephemeral channel messages must never be written to persistent messages table')
      assert.equal(Number(diskChannelImgs), 0, 'Ephemeral channel images must never be written to persistent images table')
    } finally {
      diskInspector.close()
    }

    msgIndex.closeMessageIndex()
    pass('R5-IDX-01a: direct message-index :memory: -> persistent SQLite upgrade retains RAM temp.ephemeral_* search & gallery rows with zero disk leakage')
  }

  // ===========================================================================
  // 2. R5-IDX-01 (Part B): Worker client `message-index-client.ts` upgrade & syncedVersions consistency
  // ===========================================================================
  {
    const homeClient = path.join(scratch, 'home-msg-client')
    fs.mkdirSync(homeClient, { recursive: true })
    process.env.AEXUS_BOT_HOME = homeClient

    const bundleDir = path.join(scratch, 'bundle-msg-client')
    await bundleEntry('src/main/message-index-worker.ts', bundleDir, 'message-index-worker.js')
    const clientBundle = await bundleEntry('src/main/message-index-client.ts', bundleDir, 'message-index-client.cjs')
    clearModuleCache(clientBundle)
    const msgClient = require(clientBundle)

    let ch1Reads = 0
    const ch1Rows = [
      {
        conversation: 'channel:market_wire',
        id: 'cw_1',
        text: 'WORKER_CHANNEL_NEEDLE_ONE 全球算力指数',
        createdAt: 1_700_200_001_000,
        author: 'MarketWire',
        role: 'assistant',
        images: ['cw_1/pic1.jpg'],
      },
    ]
    const ch2Rows = [
      {
        conversation: 'channel:paper_feed',
        id: 'pf_1',
        text: 'WORKER_CHANNEL_NEEDLE_TWO 架构论文速递',
        createdAt: 1_700_200_002_000,
        author: 'PaperFeed',
        role: 'assistant',
        images: ['pf_1/fig1.png', 'pf_1/fig2.png'],
      },
    ]
    const empRows = [
      {
        conversation: 'employee:coder_1',
        id: 'e_1',
        text: 'WORKER_DURABLE_NEEDLE 索引升级完成',
        createdAt: 1_700_200_003_000,
        author: 'Coder',
        role: 'assistant',
        authorIdentity: { kind: 'agent', employeeId: 'coder_1' },
        images: ['e_1/screen.png'],
      },
    ]

    let ch1Version = 'v1'
    const ch1Source = () => ({
      id: 'channel:market_wire',
      version: ch1Version,
      read: () => {
        ch1Reads++
        return ch1Rows
      },
    })
    const ch2Source = () => ({ id: 'channel:paper_feed', version: 'v1', read: () => ch2Rows })
    const empSource = () => ({ id: 'employee:coder_1', version: 'v1', read: () => empRows })

    // Step 1: Query ONLY ephemeral channel sources -> worker opens `:memory:`, client caches syncedVersions
    const resChOnly = await msgClient.queryMessageIndex(
      'search',
      [ch1Source(), ch2Source()],
      {},
      { query: 'worker_channel_needle', author: 'all', filter: 'all', offset: 0, limit: 10 },
    )
    assert.equal(resChOnly.total, 2)
    assert.equal(ch1Reads, 1)
    assert.equal(
      fs.existsSync(path.join(homeClient, 'cache', 'message-index.sqlite')),
      false,
      'Worker must remain in :memory: mode while only channel:* sources are queried',
    )

    // Step 2: Query ONLY durable employee source (channel:* NOT even in `sources` during upgrade!)
    const resEmpOnly = await msgClient.queryMessageIndex(
      'search',
      [empSource()],
      {},
      { query: 'worker_durable_needle', author: 'all', filter: 'all', offset: 0, limit: 10 },
    )
    assert.equal(resEmpOnly.total, 1)
    assert.equal(
      fs.existsSync(path.join(homeClient, 'cache', 'message-index.sqlite')),
      true,
      'Worker must upgrade to persistent SQLite on first durable source',
    )

    // Step 3: Query combined [empSource, ch1Source, ch2Source] with unchanged channel versions ('v1')
    const resCombinedSearch = await msgClient.queryMessageIndex(
      'search',
      [empSource(), ch1Source(), ch2Source()],
      {},
      { query: '', author: 'all', filter: 'all', offset: 0, limit: 10 },
    )
    assert.equal(
      resCombinedSearch.total,
      3,
      'Combined search after :memory: -> SQLite upgrade must return both channel:* rows and durable employee:* row',
    )

    const resChannelSearch = await msgClient.queryMessageIndex(
      'search',
      [empSource(), ch1Source(), ch2Source()],
      {},
      { query: '全球算力指数', author: 'all', filter: 'all', offset: 0, limit: 10 },
    )
    assert.equal(resChannelSearch.total, 1)
    assert.equal(resChannelSearch.rows[0].id, 'cw_1')

    const resCombinedGallery = await msgClient.queryMessageIndex(
      'gallery',
      [empSource(), ch1Source(), ch2Source()],
      {},
      { order: 'newest', direction: 'first', query: '', author: 'all', limit: 10 },
    )
    assert.equal(resCombinedGallery.total, 4, 'All 3 channel images + 1 durable image must remain available in gallery')

    // Step 4: Mutate ch1Source ('v2') after persistent upgrade and verify incremental ephemeral sync still works
    ch1Rows.push({
      conversation: 'channel:market_wire',
      id: 'cw_2',
      text: 'POST_UPGRADE_CHANNEL_DELTA 新增快讯',
      createdAt: 1_700_200_004_000,
      author: 'MarketWire',
      role: 'assistant',
      images: ['cw_2/pic2.jpg'],
    })
    ch1Version = 'v2'
    const resDelta = await msgClient.queryMessageIndex(
      'search',
      [empSource(), ch1Source(), ch2Source()],
      {},
      { query: 'post_upgrade_channel_delta', author: 'all', filter: 'all', offset: 0, limit: 10 },
    )
    assert.equal(resDelta.total, 1)
    assert.equal(resDelta.rows[0].id, 'cw_2')

    await msgClient.closeMessageIndex()
    pass('R5-IDX-01b: message-index-client queryMessageIndex preserves channel:* search & gallery results across :memory: -> persistent SQLite upgrade')
  }

  // ===========================================================================
  // 3. R5-IDX-02: Overlapping `assetIndex.prepare()` calls never wedge `remotePending` or `indexing: true`
  // ===========================================================================
  {
    const homeRace = path.join(scratch, 'home-asset-race')
    fs.mkdirSync(homeRace, { recursive: true })
    process.env.AEXUS_BOT_HOME = homeRace

    const localDir = path.join(scratch, 'asset-local-ws')
    fs.mkdirSync(localDir, { recursive: true })
    fs.writeFileSync(path.join(localDir, 'local_doc.md'), '# Local Doc\n')

    const bundleDir = path.join(scratch, 'bundle-asset-race')
    await bundleEntry('src/main/asset-index-worker.ts', bundleDir, 'asset-index-worker.js')
    const assetBundle = await bundleEntry('src/main/asset-index.ts', bundleDir, 'asset-index.cjs')
    clearModuleCache(assetBundle)
    const { assetIndex } = require(assetBundle)

    const localMount = {
      id: 'shared',
      name: 'Shared',
      label: 'Shared',
      kind: 'shared',
      root: localDir,
      scope: { shared: true },
      owner: { view: 'Agents', label: 'Shared' },
      remote: false,
    }
    const remoteMountA = {
      id: 'employee:rem_a',
      name: 'RemoteA',
      label: 'RemoteA',
      kind: 'employee',
      root: '/home/ubuntu/rem_a',
      scope: { employee: 'rem_a' },
      host: { id: 'host_a', name: 'HostA', kind: 'remote', os: 'linux' },
      owner: { view: 'Agents', label: 'RemoteA', employee: 'rem_a' },
      remote: true,
    }
    const remoteMountB = {
      id: 'employee:rem_b',
      name: 'RemoteB',
      label: 'RemoteB',
      kind: 'employee',
      root: '/home/ubuntu/rem_b',
      scope: { employee: 'rem_b' },
      host: { id: 'host_b', name: 'HostB', kind: 'remote', os: 'linux' },
      owner: { view: 'Agents', label: 'RemoteB', employee: 'rem_b' },
      remote: true,
    }

    const waitIdle = async (label) => {
      for (let i = 0; i < 200; i++) {
        const st = await assetIndex.status()
        if (!st.indexing) return st
        await new Promise((r) => setTimeout(r, 15))
      }
      throw new Error(`Asset index stuck with indexing=true (${label})`)
    }

    // 3a. Overlap right during `await request('configure', ...)`:
    // First prepare configures 2 remote roots; second prepare starts synchronously in the same tick with local-only mount.
    let staleInventoryCalls = 0
    const staleInventory = async () => {
      staleInventoryCalls++
      await new Promise((r) => setTimeout(r, 40))
      return { indexing: false, entries: [], directories: [], nextCursor: null }
    }
    const p1 = assetIndex.prepare([localMount, remoteMountA, remoteMountB], staleInventory, true)
    const p2 = assetIndex.prepare([localMount], undefined, true)
    await Promise.all([p1, p2])

    assert.equal(staleInventoryCalls, 0, 'Superseded prepare() must bail after configure without spawning stale remote tasks')
    const stAfterConfigureOverlap = await waitIdle('configure-overlap')
    assert.equal(stAfterConfigureOverlap.indexing, false)
    const searchAfterConfigureOverlap = await assetIndex.search({ query: 'local_doc', limit: 10 })
    assert.equal(searchAfterConfigureOverlap.indexing, false)
    assert.equal(searchAfterConfigureOverlap.total, 1)

    // 3b. Overlap while first prepare() is mid-flight inside `inventory()` (`remotePending === 1`):
    let releaseGate
    let signalEntered
    const enteredInventory = new Promise((r) => {
      signalEntered = r
    })
    const inventoryGate = new Promise((r) => {
      releaseGate = r
    })
    const gatedInventory = async () => {
      signalEntered()
      await inventoryGate
      return {
        indexing: false,
        entries: [{ path: 'late.txt', name: 'late.txt', bytes: 5, modifiedAt: 1_700_000_000_000, symlink: false }],
        directories: [{ path: '', files: 1, visibleFiles: 1, folders: 0, visibleFolders: 0 }],
        nextCursor: null,
      }
    }

    await assetIndex.prepare([localMount, remoteMountA], gatedInventory, true)
    await enteredInventory
    // Confirm remotePending currently holds indexing === true
    const midStatus = await assetIndex.status()
    assert.equal(midStatus.indexing, true, 'In-flight remote inventory must report indexing: true while active')

    // Launch superseding prepare() with local-only mount while remote inventory is parked, then release gate
    const p3 = assetIndex.prepare([localMount], undefined, true)
    releaseGate()
    await p3
    await new Promise((r) => setTimeout(r, 30))

    const stAfterMidRemoteOverlap = await waitIdle('mid-remote-overlap')
    assert.equal(stAfterMidRemoteOverlap.indexing, false, 'Superseding prepare() must not leave remotePending > 0 stuck')

    const treeNode = await assetIndex.treeCounts({
      id: 'root',
      name: 'Workspaces',
      directory: true,
      children: [
        {
          id: 'shared',
          name: 'Shared',
          directory: true,
          location: { asset: 'shared', path: '.' },
        },
      ],
    })
    assert.equal(treeNode.indexing, false, 'treeCounts().indexing must also report false once settled')

    await assetIndex.close()
    pass('R5-IDX-02: overlapping assetIndex.prepare() calls during configure and mid-remote sync never lock remotePending or indexing: true')
  }

  // ===========================================================================
  // 4. R5-IDX-03: Multi-page remote asset sync prunes vanished files/dirs/folders & records real folder modified timestamps
  // ===========================================================================
  {
    const homeRemote = path.join(scratch, 'home-asset-remote')
    fs.mkdirSync(homeRemote, { recursive: true })
    process.env.AEXUS_BOT_HOME = homeRemote

    const localKeepDir = path.join(scratch, 'asset-local-keep')
    fs.mkdirSync(path.join(localKeepDir, 'local_sub'), { recursive: true })
    fs.writeFileSync(path.join(localKeepDir, 'local_sub', 'keep_forever.md'), '# Local file must stay untouched\n')

    const bundleDir = path.join(scratch, 'bundle-asset-remote')
    await bundleEntry('src/main/asset-index-worker.ts', bundleDir, 'asset-index-worker.js')
    const assetBundle = await bundleEntry('src/main/asset-index.ts', bundleDir, 'asset-index.cjs')
    clearModuleCache(assetBundle)
    const { assetIndex } = require(assetBundle)

    const mounts = [
      {
        id: 'shared',
        name: 'Shared',
        label: 'Shared',
        kind: 'shared',
        root: localKeepDir,
        scope: { shared: true },
        owner: { view: 'Agents', label: 'Shared' },
        remote: false,
      },
      {
        id: 'employee:cloud_dev',
        name: 'CloudDev',
        label: 'CloudDev',
        kind: 'employee',
        root: '/srv/workspaces/cloud_dev',
        scope: { employee: 'cloud_dev' },
        host: { id: 'cloud_1', name: 'CloudHost1', kind: 'remote', os: 'linux' },
        owner: { view: 'Agents', label: 'CloudDev', employee: 'cloud_dev', employeeName: 'CloudDev' },
        remote: true,
      },
    ]

    const waitIdle = async () => {
      for (let i = 0; i < 200; i++) {
        const st = await assetIndex.status()
        if (!st.indexing) return st
        await new Promise((r) => setTimeout(r, 15))
      }
      throw new Error('Remote asset sync did not settle')
    }

    // Sync Generation 1 (paginated across 2 pages: cursor 0 -> nextCursor 2 -> null)
    // Notice `alpha` directory arrives on Page 1 WITHOUT `modifiedAt` (matching Python Tunnel `workspace_files.py:277`),
    // while its newest file `alpha/obsolete_draft.txt` (`modifiedAt = 1_700_500_200_000`) arrives on Page 2!
    // Meanwhile `explicit_dir` carries an explicit directory `modifiedAt = 1_700_500_999_000`.
    const inventoryGen1 = async (_ref, { cursor }) => {
      if (cursor === 0) {
        return {
          indexing: false,
          entries: [
            {
              path: 'alpha/architecture_v1.md',
              name: 'architecture_v1.md',
              bytes: 1200,
              modifiedAt: 1_700_500_100_000,
              directory: false,
              symlink: false,
            },
          ],
          directories: [
            { path: '', directory: true, files: 4, visibleFiles: 4, folders: 3, visibleFolders: 3 },
            { path: 'alpha', directory: true, files: 2, visibleFiles: 2, folders: 0, visibleFolders: 0 },
            { path: 'legacy_folder', directory: true, files: 1, visibleFiles: 1, folders: 0, visibleFolders: 0 },
          ],
          nextCursor: 2,
          errors: [],
        }
      }
      return {
        indexing: false,
        entries: [
          {
            path: 'alpha/obsolete_draft.txt',
            name: 'obsolete_draft.txt',
            bytes: 340,
            modifiedAt: 1_700_500_200_000,
            directory: false,
            symlink: false,
          },
          {
            path: 'legacy_folder/vanishing_script.py',
            name: 'vanishing_script.py',
            bytes: 880,
            modifiedAt: 1_700_500_300_000,
            directory: false,
            symlink: false,
          },
          {
            path: 'explicit_dir/config.json',
            name: 'config.json',
            bytes: 95,
            modifiedAt: 1_700_500_150_000,
            directory: false,
            symlink: false,
          },
        ],
        directories: [
          {
            path: 'explicit_dir',
            directory: true,
            files: 1,
            visibleFiles: 1,
            folders: 0,
            visibleFolders: 0,
            modifiedAt: 1_700_500_999_000,
          },
        ],
        nextCursor: null,
        errors: [],
      }
    }

    await assetIndex.prepare(mounts, inventoryGen1, true)
    await waitIdle()

    const gen1AllRemote = await assetIndex.search({
      storage: 'remote',
      folders: true,
      sort: 'modified',
      limit: 50,
    })
    assert.equal(gen1AllRemote.total, 7, 'Gen 1 must index 4 remote files + 3 remote folders')

    const alphaFolderGen1 = gen1AllRemote.entries.find((e) => e.directory && e.name === 'alpha')
    const legacyFolderGen1 = gen1AllRemote.entries.find((e) => e.directory && e.name === 'legacy_folder')
    const explicitFolderGen1 = gen1AllRemote.entries.find((e) => e.directory && e.name === 'explicit_dir')
    assert.ok(alphaFolderGen1, 'alpha folder must be indexed')
    assert.ok(legacyFolderGen1, 'legacy_folder must be indexed')
    assert.ok(explicitFolderGen1, 'explicit_dir must be indexed')
    assert.equal(
      explicitFolderGen1.modifiedAt,
      1_700_500_999_000,
      'Remote library_folders must persist explicit directory modifiedAt instead of hardcoded 0',
    )
    assert.equal(
      alphaFolderGen1.modifiedAt,
      1_700_500_200_000,
      'Remote library_folders without explicit directory mtime must derive real modifiedAt from descendant files across pages',
    )
    assert.equal(legacyFolderGen1.modifiedAt, 1_700_500_300_000)

    // Sync Generation 2 (paginated across 2 pages: cursor 0 -> nextCursor 1 -> null):
    // - `alpha/obsolete_draft.txt` is DELETED (`alpha/architecture_v1.md` remains)
    // - `legacy_folder/vanishing_script.py` and `legacy_folder` are RENAMED to `modern_folder/renamed_engine.py`
    // - `explicit_dir` is DELETED completely
    const inventoryGen2 = async (_ref, { cursor }) => {
      if (cursor === 0) {
        return {
          indexing: false,
          entries: [
            {
              path: 'alpha/architecture_v1.md',
              name: 'architecture_v1.md',
              bytes: 1250,
              modifiedAt: 1_700_500_100_000,
              directory: false,
              symlink: false,
            },
          ],
          directories: [
            { path: '', directory: true, files: 2, visibleFiles: 2, folders: 2, visibleFolders: 2 },
            { path: 'alpha', directory: true, files: 1, visibleFiles: 1, folders: 0, visibleFolders: 0 },
          ],
          nextCursor: 1,
          errors: [],
        }
      }
      return {
        indexing: false,
        entries: [
          {
            path: 'modern_folder/renamed_engine.py',
            name: 'renamed_engine.py',
            bytes: 910,
            modifiedAt: 1_700_600_777_000,
            directory: false,
            symlink: false,
          },
        ],
        directories: [
          { path: 'modern_folder', directory: true, files: 1, visibleFiles: 1, folders: 0, visibleFolders: 0 },
        ],
        nextCursor: null,
        errors: [],
      }
    }

    await assetIndex.prepare(mounts, inventoryGen2, true)
    await waitIdle()

    // Verify vanished files and folders are gone from search (both FTS5 trigram and substring)
    for (const vanishedQuery of ['obsolete_draft', 'vanishing_script', 'legacy_folder', 'explicit_dir', 'config.json']) {
      const hit = await assetIndex.search({ query: vanishedQuery, folders: true, limit: 20 })
      assert.equal(hit.total, 0, `Vanished remote item "${vanishedQuery}" must be pruned on cursor === -1 completion`)
    }

    // Verify remaining & renamed remote items + updated folder counts & modified timestamps
    const gen2AllRemote = await assetIndex.search({
      storage: 'remote',
      folders: true,
      limit: 50,
    })
    assert.equal(gen2AllRemote.total, 4, 'Gen 2 must have exactly 2 remote files + 2 remote folders remaining')
    const namesGen2 = gen2AllRemote.entries.map((e) => e.name).sort()
    assert.deepEqual(namesGen2, ['alpha', 'architecture_v1.md', 'modern_folder', 'renamed_engine.py'])

    const modernFolder = gen2AllRemote.entries.find((e) => e.directory && e.name === 'modern_folder')
    const alphaFolderGen2 = gen2AllRemote.entries.find((e) => e.directory && e.name === 'alpha')
    assert.equal(modernFolder.modifiedAt, 1_700_600_777_000)
    assert.equal(
      alphaFolderGen2.modifiedAt,
      1_700_500_100_000,
      'Deleting alpha/obsolete_draft.txt must update alpha folder modifiedAt to remaining file mtime',
    )

    // Verify `directories` table pruned `legacy_folder` and `explicit_dir` while updating root & `alpha` counts
    const countedNodes = await assetIndex.counts([
      { id: 'employee:cloud_dev', directory: true, location: { asset: 'employee:cloud_dev', path: '.' } },
      { id: 'employee:cloud_dev|alpha', directory: true, location: { asset: 'employee:cloud_dev', path: 'alpha' } },
      {
        id: 'employee:cloud_dev|legacy_folder',
        directory: true,
        location: { asset: 'employee:cloud_dev', path: 'legacy_folder' },
      },
      {
        id: 'employee:cloud_dev|modern_folder',
        directory: true,
        location: { asset: 'employee:cloud_dev', path: 'modern_folder' },
      },
    ])
    assert.equal(countedNodes[0].fileCount, 2)
    assert.equal(countedNodes[0].nonemptyFolders, 2)
    assert.equal(countedNodes[1].fileCount, 1)
    assert.equal(countedNodes[2].fileCount, undefined, 'Pruned remote directory must no longer have stale stats in directories table')
    assert.equal(countedNodes[3].fileCount, 1)

    // Confirm sibling local workspace rows remained untouched
    const localHit = await assetIndex.search({ query: 'keep_forever', folders: true, limit: 10 })
    assert.equal(localHit.total, 1)

    await assetIndex.close()

    // Direct SQLite & FTS5 integrity verification on closed `asset-index.sqlite`
    const assetDbFile = path.join(homeRemote, 'cache', 'asset-index.sqlite')
    const assetDb = new DatabaseSync(assetDbFile)
    try {
      assetDb.exec("INSERT INTO files_fts(files_fts) VALUES('integrity-check')")
      assetDb.exec("INSERT INTO library_folders_fts(library_folders_fts) VALUES('integrity-check')")
      const remoteDirPaths = assetDb
        .prepare("SELECT path FROM directories WHERE root = 'employee:cloud_dev' ORDER BY path")
        .all()
        .map((r) => r.path)
      assert.deepEqual(remoteDirPaths, ['', 'alpha', 'modern_folder'])
    } finally {
      assetDb.close()
    }

    pass('R5-IDX-03: multi-page remote sync reconciles vanished files, directories, and library_folders (+ FTS5) and persists real folder modified timestamps')
  }

  console.log('\nALL SEAT-R5-09 CHECKS PASSED (' + checks.length + ' groups)')
} finally {
  fs.rmSync(scratch, { recursive: true, force: true })
}
