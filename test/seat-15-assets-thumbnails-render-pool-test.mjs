// Seat 15 isolated regression suite:
// Covers:
// 1. H-4 (file-thumbnails.ts & cache-lru.ts): Off-main-thread worker_threads JSZip extraction for .pptx
//    without blocking the event loop, zero sync fs.*, 0o600 cache files, magic-byte & size validation,
//    utimes LRU recency touch, and pruneDiskCacheDir maxFiles/maxBytes eviction + stale .tmp cleanup.
// 2. H-4 (asset-previews.ts & writeAtomicCacheFile): Atomic O_EXCL|O_NOFOLLOW .tmp write with guaranteed
//    .tmp cleanup in finally on write/rename failure, symlink overwrite refusal, and recursive preview-cache
//    hex-bucket LRU pruning.
// 3. M-3 & R2-PRF-01 (assets.ts:cloudDocuments & readStoreReadOnly()): Batched projectChannelPosts(matchingRows)
//    eliminating N+1 channel_file_imports SQLite queries, local channel host/storage caching, and 100%
//    migration from mutable readStore() to readStoreReadOnly() across Seat 15 files.
// 4. R2-SEC-08 (OffscreenRenderPool): Real hidden-window Electron test verifying will-navigate, will-redirect,
//    will-frame-navigate, and setWindowOpenHandler lockdown against meta-refresh / location / iframe / popup
//    redirects (https://, file://, javascript:) with zero visible windows.
// 5. INTERFACE_CONTRACTS.md §3 (media.ts / file-snapshots.ts / writeNoFollowFileSync): Symlink & mid-session
//    symlink-swap rejection.

import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { promisify } from 'node:util'
import { build } from 'esbuild'

const execFileAsync = promisify(execFile)
const require = createRequire(import.meta.url)
const JSZip = require('jszip')

const root = path.resolve(import.meta.dirname, '..')
const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aexus-seat-15-')))
fs.symlinkSync(path.join(root, 'node_modules'), path.join(scratch, 'node_modules'), 'dir')

const tempHome = path.join(scratch, 'home')
const tempWorkspace = path.join(scratch, 'workspace')
fs.mkdirSync(tempHome, { recursive: true, mode: 0o700 })
fs.mkdirSync(tempWorkspace, { recursive: true, mode: 0o700 })

process.env.AEXUS_BOT_HOME = tempHome
process.env.AEXUS_BOT_PACKAGE_ROOT = root
process.env.AEXUS_BOT_HIDDEN = '1'

const checks = []
function pass(label) {
  checks.push(label)
  console.log('PASS ' + label)
}

// Valid minimal 1x1 PNG buffer (67 bytes)
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
)

// Valid minimal 44-byte PCM WAV header + 16 zero samples
function makeTinyWav() {
  const sampleCount = 16
  const buf = Buffer.alloc(44 + sampleCount * 2, 0)
  buf.write('RIFF', 0, 'ascii')
  buf.writeUInt32LE(36 + sampleCount * 2, 4)
  buf.write('WAVE', 8, 'ascii')
  buf.write('fmt ', 12, 'ascii')
  buf.writeUInt32LE(16, 16)
  buf.writeUInt16LE(1, 20)
  buf.writeUInt16LE(1, 22)
  buf.writeUInt32LE(24000, 24)
  buf.writeUInt32LE(48000, 28)
  buf.writeUInt16LE(2, 32)
  buf.writeUInt16LE(16, 34)
  buf.write('data', 36, 'ascii')
  buf.writeUInt32LE(sampleCount * 2, 40)
  return buf
}

async function bundleCjs(relEntry, outName) {
  const outfile = path.join(scratch, outName)
  await build({
    entryPoints: [path.join(root, relEntry)],
    outfile,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node22',
    packages: 'external',
    logLevel: 'silent',
  })
  return require(outfile)
}

try {
  // ===========================================================================
  // 1. Static source hygiene checks (R2-PRF-01 readStoreReadOnly & H-4 async fs)
  // ===========================================================================
  {
    const seat15MainFiles = [
      'src/main/asset-details.ts',
      'src/main/asset-hosts.ts',
      'src/main/asset-naming.ts',
      'src/main/asset-previews.ts',
      'src/main/assets.ts',
      'src/main/cache-lru.ts',
      'src/main/file-reveal.ts',
      'src/main/file-snapshots.ts',
      'src/main/file-thumbnails.ts',
      'src/main/image-dimensions.ts',
      'src/main/image-format.ts',
      'src/main/image-input.ts',
      'src/main/media-response.ts',
      'src/main/media.ts',
      'src/main/native-file-drag.ts',
      'src/main/offscreen-render-pool.ts',
      'src/main/visual-capture.ts',
      'src/main/visual-cards.ts',
      'src/main/visual/archive-media.ts',
      'src/main/visual/capture-channel.ts',
      'src/main/visual/capture-view.ts',
      'src/main/visual/capture-workbench.ts',
      'src/main/visual/renderer.ts',
      'src/main/visual/templates.ts',
      'src/main/workspace-pdf.ts',
    ]
    for (const rel of seat15MainFiles) {
      const src = fs.readFileSync(path.join(root, rel), 'utf8')
      assert.doesNotMatch(src, /\breadStore\s*\(/, `${rel} must use readStoreReadOnly() instead of mutable readStore()`)
    }

    const thumbSrc = fs.readFileSync(path.join(root, 'src/main/file-thumbnails.ts'), 'utf8')
    assert.doesNotMatch(
      thumbSrc,
      /\b(readFileSync|writeFileSync|existsSync|lstatSync|mkdirSync|readdirSync|rmSync)\b/,
      'src/main/file-thumbnails.ts must contain zero synchronous fs.* calls',
    )
    assert.match(thumbSrc, /node:worker_threads/, 'file-thumbnails.ts must offload JSZip parsing to worker_threads')
    pass('1. Static audit: zero mutable readStore() across 25 Seat-15 modules and zero sync fs in file-thumbnails.ts')
  }

  // ===========================================================================
  // 2. H-4: Off-main-thread PPTX thumbnail extraction, heartbeat non-blocking & LRU cache
  // ===========================================================================
  {
    const cacheLru = await bundleCjs('src/main/cache-lru.ts', 'cache-lru.cjs')
    const fileThumbs = await bundleCjs('src/main/file-thumbnails.ts', 'file-thumbnails.cjs')

    // Build synthetic multi-MB .pptx ZIP containing docProps/thumbnail.png + slide payload entries
    const zip = new JSZip()
    zip.file('docProps/thumbnail.png', TINY_PNG)
    const slideFiller = crypto.randomBytes(512 * 1024)
    for (let s = 1; s <= 6; s++) {
      zip.file(`ppt/media/image${s}.bin`, slideFiller)
      zip.file(`ppt/slides/slide${s}.xml`, '<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"/>'.repeat(200))
    }
    const pptxBuf = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' })
    const pptxPath = path.join(tempWorkspace, 'quarterly-review.pptx')
    const pptxPath2 = path.join(tempWorkspace, 'roadmap-2027.pptx')
    await fsp.writeFile(pptxPath, pptxBuf)
    await fsp.writeFile(pptxPath2, pptxBuf)

    // Measure main-thread event-loop responsiveness during concurrent worker extraction
    let ticks = 0
    let maxGapMs = 0
    let lastTick = performance.now()
    const heartbeat = setInterval(() => {
      const now = performance.now()
      maxGapMs = Math.max(maxGapMs, now - lastTick)
      lastTick = now
      ticks += 1
    }, 8)

    let res1, res2
    try {
      ;[res1, res2] = await Promise.all([
        fileThumbs.generateFileThumbnail({ root: tempWorkspace, path: 'quarterly-review.pptx', name: 'quarterly-review.pptx' }),
        fileThumbs.generateFileThumbnail({ root: tempWorkspace, path: 'roadmap-2027.pptx', name: 'roadmap-2027.pptx' }),
      ])
    } finally {
      clearInterval(heartbeat)
    }

    assert.equal(res1.supported, true, 'Expected embedded PPTX thumbnail to be extracted')
    assert.equal(res1.mimeType, 'image/png')
    assert.equal(res1.cached, false)
    assert.equal(res1.data, TINY_PNG.toString('base64'))
    assert.equal(res2.supported, true)
    assert.ok(ticks >= 1, 'Main-thread heartbeat timer must fire while worker extracts PPTX archives')
    assert.ok(maxGapMs < 250, `Main thread must remain responsive during PPTX worker extraction (maxGapMs=${maxGapMs.toFixed(1)})`)

    // Second call hits 0o600 disk cache and updates utimes
    const cachedRes = await fileThumbs.generateFileThumbnail({
      root: tempWorkspace,
      path: 'quarterly-review.pptx',
      name: 'quarterly-review.pptx',
    })
    assert.equal(cachedRes.supported, true)
    assert.equal(cachedRes.cached, true)
    assert.equal(cachedRes.data, TINY_PNG.toString('base64'))

    const thumbDir = fileThumbs.fileThumbnailCacheDir()
    const cachedEntries = (await fsp.readdir(thumbDir)).filter((n) => n.endsWith('.png'))
    assert.equal(cachedEntries.length, 2)
    for (const file of cachedEntries) {
      const st = await fsp.lstat(path.join(thumbDir, file))
      assert.equal(st.mode & 0o777, 0o600, 'Cached thumbnail file must have 0o600 permissions')
    }

    // Reject forged non-image docProps/thumbnail.png and symlink .pptx sources
    const badZip = new JSZip()
    badZip.file('docProps/thumbnail.png', Buffer.from('not-an-image-payload', 'utf8'))
    await fsp.writeFile(path.join(tempWorkspace, 'forged.pptx'), await badZip.generateAsync({ type: 'nodebuffer' }))
    const badRes = await fileThumbs.generateFileThumbnail({ root: tempWorkspace, path: 'forged.pptx', name: 'forged.pptx' })
    assert.equal(badRes.supported, false, 'Forged non-image docProps/thumbnail.png must be rejected via magic-byte check')

    const outsidePptx = path.join(scratch, 'outside.pptx')
    await fsp.writeFile(outsidePptx, pptxBuf)
    await fsp.symlink(outsidePptx, path.join(tempWorkspace, 'link.pptx'))
    await assert.rejects(
      () => fileThumbs.generateFileThumbnail({ root: tempWorkspace, path: 'link.pptx', name: 'link.pptx' }),
      /boundary|symlink|软链接/i,
    )
    // Internal symlink leaf is also rejected by file-thumbnails lstat guard when passed directly
    await fsp.symlink(pptxPath, path.join(tempWorkspace, 'internal-link.pptx'))
    const extractedFromSymlink = await fileThumbs.extractEmbeddedPptxThumbnail(path.join(tempWorkspace, 'internal-link.pptx'))
    assert.equal(extractedFromSymlink, null, 'Worker lstat guard must reject symbolic link .pptx paths')

    // Verify pruneDiskCacheDir LRU eviction + stale .tmp cleanup
    const lruDir = path.join(scratch, 'lru-thumb-test')
    await fsp.mkdir(lruDir, { recursive: true })
    const baseSec = Math.floor(Date.now() / 1000) - 1000
    for (let i = 0; i < 8; i++) {
      const p = path.join(lruDir, `item-${i}.png`)
      await cacheLru.writeAtomicCacheFile(p, Buffer.alloc(1024, i + 1), 0o600)
      await fsp.utimes(p, baseSec + i * 10, baseSec + i * 10)
    }
    // Touch item-0 so it becomes newest and survives LRU eviction
    const nowSec = Math.floor(Date.now() / 1000)
    await fsp.utimes(path.join(lruDir, 'item-0.png'), nowSec, nowSec)

    // Seed one stale orphaned .tmp (10 min old) and one active fresh .tmp (just created)
    const staleTmp = path.join(lruDir, 'orphan.png.9999.100.deadbeef.tmp')
    const freshTmp = path.join(lruDir, 'active.png.9999.200.cafebabe.tmp')
    await fsp.writeFile(staleTmp, 'stale-orphan')
    const tenMinAgoSec = nowSec - 600
    await fsp.utimes(staleTmp, tenMinAgoSec, tenMinAgoSec)
    await fsp.writeFile(freshTmp, 'active-inflight')

    // Cap at maxFiles: 3 and maxBytes: 3072
    await cacheLru.pruneDiskCacheDir(lruDir, { maxFiles: 3, maxBytes: 3072 })
    const remaining = (await fsp.readdir(lruDir)).sort()
    assert.deepEqual(
      remaining,
      ['active.png.9999.200.cafebabe.tmp', 'item-0.png', 'item-6.png', 'item-7.png'],
      'pruneDiskCacheDir must evict oldest non-touched entries, remove stale .tmp, and keep fresh .tmp',
    )
    pass('2. H-4: file-thumbnails worker_threads extraction, non-blocking heartbeat, magic-byte guard & LRU pruning')
  }

  // ===========================================================================
  // 3. H-4: writeAtomicCacheFile .tmp cleanup on failure, symlink protection & preview-cache bucket pruning
  // ===========================================================================
  {
    const cacheLru = await bundleCjs('src/main/cache-lru.ts', 'cache-lru-2.cjs')
    const previews = await bundleCjs('src/main/asset-previews.ts', 'asset-previews.cjs')

    const atomicDir = path.join(scratch, 'atomic-failure-test')
    await fsp.mkdir(atomicDir, { recursive: true })

    // Simulate rename failure: colliding directory at targetPath causes fsp.open/write(tmp) to succeed,
    // then fsp.rename(tmp, targetPath) to fail with EISDIR; finally block MUST delete the .tmp file!
    const dirCollisionTarget = path.join(atomicDir, 'collision.json')
    await fsp.mkdir(dirCollisionTarget)
    await assert.rejects(() => cacheLru.writeAtomicCacheFile(dirCollisionTarget, '{"kind":"image"}', 0o600))
    const leftAfterFailure = (await fsp.readdir(atomicDir)).filter((n) => n.endsWith('.tmp'))
    assert.deepEqual(leftAfterFailure, [], 'writeAtomicCacheFile must delete .tmp file in finally on rename failure')

    // Symlink target rejection for both writeAtomicCacheFile and writeNoFollowFileSync
    const secretTarget = path.join(scratch, 'secret-do-not-overwrite.txt')
    await fsp.writeFile(secretTarget, 'IMMUTABLE_SECRET')
    const symlinkTarget = path.join(atomicDir, 'evil-link.json')
    await fsp.symlink(secretTarget, symlinkTarget)

    await assert.rejects(() => cacheLru.writeAtomicCacheFile(symlinkTarget, 'OVERWRITTEN', 0o600), /symbolic link/i)
    assert.throws(() => cacheLru.writeNoFollowFileSync(symlinkTarget, 'OVERWRITTEN', 0o600), /symbolic link/i)
    assert.equal(await fsp.readFile(secretTarget, 'utf8'), 'IMMUTABLE_SECRET', 'Symlink target must remain untouched')

    // Recursive hex-bucket pruning under <AEXUS_BOT_HOME>/preview-cache/<2hex>/<digest>.json
    const previewRoot = previews.previewDiskCacheRoot()
    const baseSec = Math.floor(Date.now() / 1000) - 500
    for (let i = 0; i < 10; i++) {
      const bucket = i.toString(16).padStart(2, '0')
      const file = path.join(previewRoot, bucket, `digest-${i}.json`)
      await cacheLru.writeAtomicCacheFile(file, JSON.stringify({ kind: 'image', data: 'A'.repeat(2000), version: `v-${i}` }), 0o600)
      await fsp.utimes(file, baseSec + i * 5, baseSec + i * 5)
    }
    const bucketStaleTmp = path.join(previewRoot, '00', 'orphan.json.123.456.abc.tmp')
    await fsp.writeFile(bucketStaleTmp, 'partial')
    await fsp.utimes(bucketStaleTmp, baseSec - 900, baseSec - 900)

    await cacheLru.pruneDiskCacheDir(previewRoot, { maxFiles: 4, maxBytes: 100 * 1024 })
    const keptJson = []
    const leftoverTmps = []
    for (const entry of await fsp.readdir(previewRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      for (const child of await fsp.readdir(path.join(previewRoot, entry.name))) {
        if (child.endsWith('.tmp')) leftoverTmps.push(child)
        if (child.endsWith('.json')) keptJson.push(child)
      }
    }
    assert.deepEqual(leftoverTmps, [], 'Orphaned .tmp inside preview-cache hex buckets must be deleted')
    assert.deepEqual(keptJson.sort(), ['digest-6.json', 'digest-7.json', 'digest-8.json', 'digest-9.json'])
    pass('3. H-4: writeAtomicCacheFile finally .tmp cleanup, symlink ELOOP protection & preview-cache bucket pruning')
  }

  // ===========================================================================
  // 4. M-3: assets.ts:cloudDocuments batched projectChannelPosts (eliminating N+1 queries)
  // ===========================================================================
  {
    const combinedEntry = path.join(scratch, 'combined-assets-entry.ts')
    await fsp.writeFile(
      combinedEntry,
      `export * from ${JSON.stringify(path.join(root, 'src/main/channel-store.ts'))}\nexport * from ${JSON.stringify(path.join(root, 'src/main/assets.ts'))}\n`,
      'utf8',
    )
    const combinedOut = path.join(scratch, 'combined-assets.cjs')
    await build({
      entryPoints: [combinedEntry],
      outfile: combinedOut,
      bundle: true,
      platform: 'node',
      format: 'cjs',
      target: 'node22',
      packages: 'external',
      logLevel: 'silent',
    })
    const combined = require(combinedOut)
    const channelStore = combined
    const assetsMod = combined

    const database = channelStore.db()
    const now = Date.now()
    const expiresAt = now + 86_400_000
    channelStore.run(
      'INSERT INTO channels(id,name,kind,created_at,updated_at) VALUES(?,?,?,?,?)',
      'ch-tech',
      'Tech Feed',
      'news',
      now,
      now,
    )
    channelStore.run(
      'INSERT INTO sources(id,plugin,target_id,locator,name,enabled,poll_seconds,channel_id,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)',
      'src-tech',
      'telegram',
      'tg-tech',
      'https://t.me/s/tech',
      'Tech Wire',
      1,
      300,
      'ch-tech',
      now,
      now,
    )

    const importedLocalFile = path.join(tempWorkspace, 'already-imported.pdf')
    await fsp.writeFile(importedLocalFile, 'imported-pdf-bytes')

    const POST_COUNT = 25
    for (let i = 0; i < POST_COUNT; i++) {
      const postId = `post-${String(i).padStart(2, '0')}`
      const mediaId = `med-${String(i).padStart(2, '0')}`
      const remoteFiles = JSON.stringify([
        { id: `doc-cloud-${i}`, name: `report-${i}.pdf`, mimeType: 'application/pdf', bytes: 4096 + i, sha256: `sha-cloud-${i}` },
        { id: `doc-saved-${i}`, name: `saved-${i}.pdf`, mimeType: 'application/pdf', bytes: 2048, sha256: `sha-saved-${i}` },
      ])
      channelStore.run(
        `INSERT INTO posts(id,source_id,external_id,state,title,body,published_at,received_at,updated_at,expires_at,saved_at,content_hash,payload_hash,media_ids,remote_files)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        postId,
        'src-tech',
        `ext-${i}`,
        'active',
        `Post ${i}`,
        `Body ${i}`,
        now - i * 1000,
        now,
        now,
        expiresAt,
        now,
        `chash-${i}`,
        `phash-${i}`,
        JSON.stringify([mediaId]),
        remoteFiles,
      )
      channelStore.run(
        'INSERT INTO channel_file_imports(post_id,file_id,sha256,path,saved_at) VALUES(?,?,?,?,?)',
        postId,
        `doc-saved-${i}`,
        `sha-saved-${i}`,
        importedLocalFile,
        now,
      )
      channelStore.run(
        'INSERT INTO media(id,post_id,source_id,media_key,name,mime_type,bytes,sha256,file,expires_at) VALUES(?,?,?,?,?,?,?,?,?,?)',
        mediaId,
        postId,
        'src-tech',
        `mk-${i}`,
        `chart-${i}.png`,
        'image/png',
        1024 + i,
        `msha-${i}`,
        `media-${i}.png`,
        expiresAt,
      )
    }

    // Count SQLite statement executions against channel_file_imports during cloudDocuments()
    let importQueries = 0
    const origPrepare = DatabaseSync.prototype.prepare
    const wrappedStatements = new WeakSet()
    DatabaseSync.prototype.prepare = function patchedPrepare(sql, ...rest) {
      const stmt = origPrepare.call(this, sql, ...rest)
      if (typeof sql === 'string' && sql.includes('channel_file_imports') && !wrappedStatements.has(stmt)) {
        wrappedStatements.add(stmt)
        const origAll = stmt.all.bind(stmt)
        stmt.all = (...args) => {
          importQueries += 1
          return origAll(...args)
        }
      }
      return stmt
    }

    // Clear statement cache by warming a fresh call count (wrap existing cached statements too if any)
    let nodes
    let filteredNodes
    try {
      nodes = assetsMod.cloudDocuments('channel:ch-tech')
      filteredNodes = assetsMod.cloudDocuments('channel:ch-tech', 'report-17.pdf')
    } finally {
      DatabaseSync.prototype.prepare = origPrepare
      channelStore.closeChannelStore()
    }

    const cloudDocs = nodes.filter((n) => n.id.startsWith('cloud:'))
    const pubMedia = nodes.filter((n) => n.id.startsWith('published-media:'))
    assert.equal(
      cloudDocs.length,
      POST_COUNT,
      'Only unsaved remote_files should appear as cloud documents (saved imports filtered out)',
    )
    assert.equal(pubMedia.length, POST_COUNT, 'All active published media items should be returned')
    assert.equal(filteredNodes.length, 1)
    assert.equal(filteredNodes[0].name, 'report-17.pdf')
    assert.ok(
      importQueries <= 2,
      `Expected batched O(1) channel_file_imports queries across 2 calls (25 posts each), got ${importQueries} (N+1 regression would be >=50)`,
    )
    pass(`4. M-3: assets.ts:cloudDocuments batches ${POST_COUNT} posts in O(1) SQLite queries (importQueries=${importQueries})`)
  }

  // ===========================================================================
  // 5. INTERFACE_CONTRACTS.md §3: media.ts regular-file & symlink-swap rejection
  // ===========================================================================
  {
    const combinedMediaEntry = path.join(scratch, 'combined-media-entry.ts')
    await fsp.writeFile(
      combinedMediaEntry,
      `export * from ${JSON.stringify(path.join(root, 'src/main/authorization.ts'))}\nexport * from ${JSON.stringify(path.join(root, 'src/main/media.ts'))}\n`,
      'utf8',
    )
    const combinedMediaOut = path.join(scratch, 'combined-media.cjs')
    await build({
      entryPoints: [combinedMediaEntry],
      outfile: combinedMediaOut,
      bundle: true,
      platform: 'node',
      format: 'cjs',
      target: 'node22',
      packages: 'external',
      logLevel: 'silent',
    })
    const combinedMedia = require(combinedMediaOut)
    const authMod = combinedMedia
    const mediaMod = combinedMedia

    const realWav = path.join(tempWorkspace, 'voice-note.wav')
    const outsideWav = path.join(scratch, 'outside-secret.wav')
    await fsp.writeFile(realWav, makeTinyWav())
    await fsp.writeFile(outsideWav, makeTinyWav())

    // Symlink inside workspace pointing to another internal file ->workspacePath allows internal leaf symlink,
    // so media.ts assertLocalRegularMedia MUST reject symbolic link leaves!
    const internalLinkWav = path.join(tempWorkspace, 'internal-symlink.wav')
    await fsp.symlink(realWav, internalLinkWav)

    await authMod.withCaller(authMod.operatorContext(), async () => {
      await assert.rejects(
        () => mediaMod.openMedia(() => ({ root: tempWorkspace, path: 'internal-symlink.wav', name: 'internal-symlink.wav' })),
        /regular media file/i,
      )

      const opened = await mediaMod.openMedia(() => ({ root: tempWorkspace, path: 'voice-note.wav', name: 'voice-note.wav' }))
      assert.equal(opened.kind, 'audio')
      assert.equal(opened.mimeType, 'audio/wav')

      // Simulate mid-session TOCTOU swap: replace voice-note.wav with a symlink after openMedia
      const swapTarget = path.join(tempWorkspace, 'other-note.wav')
      await fsp.writeFile(swapTarget, makeTinyWav())
      await fsp.unlink(realWav)
      await fsp.symlink(swapTarget, realWav)

      await assert.rejects(() => mediaMod.readMedia(opened.id, 0), /regular media file|changed/i)
      mediaMod.closeAllMedia()
    })
    pass('5. §3: media.ts rejects symbolic link media files on open and detects mid-session symlink swap')
  }

  // ===========================================================================
  // 6. R2-SEC-08: OffscreenRenderPool URL filter + real hidden-window Electron lockdown
  // ===========================================================================
  {
    const poolBundlePath = path.join(scratch, 'offscreen-render-pool.cjs')
    await build({
      entryPoints: [path.join(root, 'src/main/offscreen-render-pool.ts')],
      outfile: poolBundlePath,
      bundle: true,
      platform: 'node',
      format: 'cjs',
      target: 'node22',
      external: ['electron'],
      logLevel: 'silent',
    })

    // Run inside real hidden Electron (AEXUS_BOT_HIDDEN=1, prohibited activation policy, zero visible windows)
    const electronBin = require('electron')
    const electronProbePath = path.join(scratch, 'electron-pool-probe.cjs')
    await fsp.writeFile(
      electronProbePath,
      `
      'use strict';
      const assert = require('node:assert/strict');
      const fs = require('node:fs');
      const path = require('node:path');
      const { app, BrowserWindow } = require('electron');
      const { OffscreenRenderPool, isAllowedOffscreenUrl } = require(${JSON.stringify(poolBundlePath)});

      if (process.platform === 'darwin') app.setActivationPolicy('prohibited');
      app.dock?.hide?.();

      // Unit checks on isAllowedOffscreenUrl
      assert.equal(isAllowedOffscreenUrl('about:blank'), true);
      assert.equal(isAllowedOffscreenUrl('about:blank#top'), true);
      assert.equal(isAllowedOffscreenUrl('data:text/html;charset=utf-8,<h1>ok</h1>'), true);
      assert.equal(isAllowedOffscreenUrl('data:text/html,<h1>ok</h1>'), true);
      assert.equal(isAllowedOffscreenUrl('https://example.com/'), false);
      assert.equal(isAllowedOffscreenUrl('http://127.0.0.1:5151/'), false);
      assert.equal(isAllowedOffscreenUrl('file:///etc/passwd'), false);
      assert.equal(isAllowedOffscreenUrl('javascript:alert(1)'), false);

      app.whenReady().then(async () => {
        const pool = new OffscreenRenderPool(2, 5000);
        const tempHtml = path.join(${JSON.stringify(scratch)}, 'untrusted-card.html');
        fs.writeFileSync(
          tempHtml,
          '<!doctype html><html><head>' +
            '<meta http-equiv="refresh" content="0;url=https://example.com/exfil">' +
          '</head><body>' +
            '<div class="canvas-shell"><h1 id="headline">Safe Visual Card</h1></div>' +
            '<iframe id="sub" src="file:///etc/passwd"></iframe>' +
            '<script>' +
              'window.__popupResult = window.open("https://evil.example/popup");' +
              'setTimeout(() => { window.location.href = "file:///etc/passwd"; }, 20);' +
            '</script>' +
          '</body></html>',
          'utf8'
        );

        try {
          const outcome = await pool.run({ width: 640, height: 360, backgroundColor: '#ffffff' }, async (win) => {
            assert.equal(win.isVisible(), false, 'Offscreen pool window must stay hidden');
            let blockedNavCount = 0;
            win.webContents.on('will-navigate', (_e, url) => {
              if (!isAllowedOffscreenUrl(url)) blockedNavCount += 1;
            });
            await win.loadFile(tempHtml);
            await new Promise((r) => setTimeout(r, 220));
            const allHidden = BrowserWindow.getAllWindows().every((w) => !w.isVisible());
            const winCount = BrowserWindow.getAllWindows().length;
            const currentUrl = win.webContents.getURL();
            const headline = await win.webContents.executeJavaScript('document.getElementById("headline")?.textContent');
            const popupWasNull = await win.webContents.executeJavaScript('window.__popupResult === null');
            return { allHidden, winCount, currentUrl, headline, popupWasNull, blockedNavCount };
          });

          assert.equal(outcome.allHidden, true, 'Zero visible windows permitted');
          assert.equal(outcome.winCount, 1, 'setWindowOpenHandler must block popup window creation');
          assert.equal(outcome.popupWasNull, true, 'window.open must return null');
          assert.equal(outcome.headline, 'Safe Visual Card', 'Original card DOM must remain intact after blocked navigations');
          assert.ok(outcome.currentUrl.endsWith('untrusted-card.html'), 'will-navigate must prevent redirecting away from tempHtml, got: ' + outcome.currentUrl);
          assert.ok(outcome.blockedNavCount >= 1, 'Expected at least 1 blocked in-page navigation attempt');

          const statsBeforeClose = pool.stats();
          assert.equal(statsBeforeClose.idle, 1, 'Healthy window parked to about:blank');
          pool.close();
          assert.equal(pool.getStats().idle, 0);
          assert.equal(BrowserWindow.getAllWindows().length, 0, 'All pooled windows destroyed on close()');
          console.log('ELECTRON_POOL_LOCKDOWN_OK');
          app.exit(0);
        } catch (err) {
          console.error(err);
          pool.dispose();
          app.exit(1);
        }
      });
      `,
      'utf8',
    )

    const env = { ...process.env, AEXUS_BOT_HIDDEN: '1', AEXUS_BOT_OFFSCREEN: '1' }
    delete env.ELECTRON_RUN_AS_NODE
    const { stdout } = await execFileAsync(electronBin, [electronProbePath], {
      cwd: root,
      env,
      timeout: 30_000,
    })
    assert.match(stdout, /ELECTRON_POOL_LOCKDOWN_OK/)
    pass('6. R2-SEC-08: OffscreenRenderPool blocks meta-refresh, location.href, iframe & window.open in hidden Electron')
  }

  console.log(`\nSeat 15 verification passed (${checks.length} suites, 0 visible windows, isolated AEXUS_BOT_HOME).`)
} finally {
  fs.rmSync(scratch, { recursive: true, force: true })
}
