// End-to-end test for per-channel storage folders & cross-host News Channel migration
// (Local <-> Cloud A <-> Cloud B), media/avatar/document I/O, streaming, same-host fast-path,
// failure/cancel rollback, crash recovery, and restart persistence — isolated temp AEXUS_BOT_HOME
// and fake-SSH Tunnel fixture (zero real user data or remote hosts touched).
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { build } from 'esbuild'

const root = path.resolve(import.meta.dirname, '..')
const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ac-channel-cloud-mig-')))
const home = path.join(temp, 'state')
const localWorkspaces = path.join(temp, 'workspaces')
const remoteA = path.join(temp, 'remote-bupt208')
const remoteB = path.join(temp, 'remote-host-b')
const bin = path.join(temp, 'bin')
const out = path.join(temp, 'bundle.cjs')

for (const dir of [home, localWorkspaces, remoteA, remoteB, bin]) {
  fs.mkdirSync(dir, { recursive: true })
}

// Deterministic fake SSH executing real Modules/Tunnel python server locally per host
fs.writeFileSync(
  path.join(bin, 'ssh'),
  `#!/usr/bin/env python3
import os, sys
args = sys.argv[1:]
if 'offline-host' in args:
    sys.exit(255)
if '-G' in args:
    print('hostname ' + args[-1])
    print('port 22')
    sys.exit(0)
os.execv('/bin/sh', ['sh', '-c', args[-1]])
`,
  { mode: 0o755 },
)

process.env.AEXUS_BOT_HOME = home
process.env.AEXUS_BOT_EMPLOYEE_WORKSPACES = localWorkspaces
process.env.AEXUS_BOT_TUNNEL_DIR = path.join(root, 'Modules', 'Tunnel')
process.env.PATH = `${bin}:${process.env.PATH}`

// Build a single ESM test harness importing the real TypeScript modules directly
const entrySource = `
export * from ${JSON.stringify(path.join(root, 'src/main/channels.ts'))}
export * from ${JSON.stringify(path.join(root, 'src/main/channel-store.ts'))}
export * from ${JSON.stringify(path.join(root, 'src/main/channel-persistence.ts'))}
export * from ${JSON.stringify(path.join(root, 'src/main/channel-content.ts'))}
export * from ${JSON.stringify(path.join(root, 'src/main/channel-storage.ts'))}
export * from ${JSON.stringify(path.join(root, 'src/main/channel-migration.ts'))}
export * from ${JSON.stringify(path.join(root, 'src/main/workspaces.ts'))}
export * from ${JSON.stringify(path.join(root, 'src/main/channel-download.ts'))}
export * from ${JSON.stringify(path.join(root, 'src/main/channel-files.ts'))}
export * from ${JSON.stringify(path.join(root, 'src/main/conversation-workspaces.ts'))}
export * from ${JSON.stringify(path.join(root, 'src/main/conversation-attachments.ts'))}
export * from ${JSON.stringify(path.join(root, 'src/main/cloud-hosts.ts'))}
export * from ${JSON.stringify(path.join(root, 'src/main/core-events.ts'))}
export * from ${JSON.stringify(path.join(root, 'src/main/authorization.ts'))}
export * from ${JSON.stringify(path.join(root, 'src/main/store.ts'))}
export * from ${JSON.stringify(path.join(root, 'src/main/media.ts'))}
export * from ${JSON.stringify(path.join(root, 'src/main/uploads.ts'))}
export * from ${JSON.stringify(path.join(root, 'src/main/tunnel.ts'))}
export * from ${JSON.stringify(path.join(root, 'src/main/storage/domain-scan.ts'))}
export * from ${JSON.stringify(path.join(root, 'src/main/domains/shared-helpers.ts'))}
export { STORAGE_MIGRATION_EVENT } from ${JSON.stringify(path.join(root, 'src/shared/storage-migration.ts'))}
`
const entryFile = path.join(temp, 'entry.ts')
fs.writeFileSync(entryFile, entrySource, 'utf8')

await build({
  entryPoints: [entryFile],
  outfile: out,
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node22',
  external: ['electron', 'node:*', 'tar', 'sharp'],
  logLevel: 'silent',
})

const mod = createRequire(import.meta.url)(out)

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex')

// Valid minimal 1x1 PNG (67 bytes) + a distinct 2nd PNG so hashes differ
const PNG_1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a8bUAAAAASUVORK5CYII=',
  'base64',
)
const PNG_2 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFElEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
)
// Minimal valid WAV header (RIFF....WAVEfmt ...) for openMedia / mediaInfo / readMedia streaming check
const WAV_DATA = Buffer.concat([
  Buffer.from('RIFF'),
  Buffer.alloc(4),
  Buffer.from('WAVEfmt '),
  Buffer.from([16, 0, 0, 0, 1, 0, 1, 0, 68, 172, 0, 0, 136, 88, 1, 0, 2, 0, 16, 0]),
  Buffer.from('data'),
  Buffer.from([0, 4, 0, 0]),
  crypto.randomBytes(1024),
])
WAV_DATA.writeUInt32LE(WAV_DATA.length - 8, 4)

let passed = 0
const ok = (cond, label) => {
  assert.ok(cond, label)
  console.log('PASS ' + label)
  passed++
}

const operatorCtx = () => ({ principal: { kind: 'operator' }, clientId: 'test-operator' })
const asOperator = (fn) => mod.withCaller(operatorCtx(), fn)

try {
  // Capture all storage:migration progress events
  const migrationEvents = []
  const unsubEvents = mod.onCoreEvent((ev) => {
    if (ev.channel === mod.STORAGE_MIGRATION_EVENT) migrationEvents.push(ev.payload)
  })

  // Register two fake cloud hosts: bupt208 (Host A) and host-b (Host B)
  const hostA = mod.createCloudHost({
    name: 'bupt208',
    host: 'host-a',
    os: 'linux',
    defaultDirectory: remoteA,
  })
  const hostB = mod.createCloudHost({
    name: 'cloud-b',
    host: 'host-b',
    os: 'linux',
    defaultDirectory: remoteB,
  })

  // -------------------------------------------------------------------------
  // 1. Create a channel directly on Cloud Host bupt208 with English slug + collision test
  // -------------------------------------------------------------------------
  const directCloudCh = await asOperator(() =>
    mod.channelOperation('channel.create', {
      name: '科技快讯 Telegram',
      engine: { kind: 'external', location: 'local', name: 'local-pub' },
      hostId: hostA.id,
      avatar: { name: 'ch-logo.png', mimeType: 'image/png', data: PNG_1.toString('base64') },
    }),
  )
  ok(
    directCloudCh.storage?.kind === 'remote' &&
      directCloudCh.storage.hostId === hostA.id &&
      directCloudCh.storage.directory.startsWith(path.join(remoteA, 'channels') + '/'),
    'channel.create with hostId provisions dedicated remote folder under <defaultDir>/channels/<slug>',
  )
  ok(
    fs.existsSync(path.join(directCloudCh.storage.directory, '.aexus-channel', 'manifest.json')),
    'remote channel creation writes .aexus-channel/manifest.json on target host',
  )
  const directCloudAv = await asOperator(() =>
    mod.channelOperation('channel.avatar-image', { id: directCloudCh.id }),
  )
  ok(
    Buffer.from(directCloudAv.data, 'base64').equals(PNG_1),
    'channel.avatar-image reads custom avatar directly from remote channel storage',
  )
  // Collision test with same name -> unique slug
  const directCloudCh2 = await asOperator(() =>
    mod.channelOperation('channel.create', {
      name: '科技快讯 Telegram',
      engine: { kind: 'external', location: 'local', name: 'local-pub-2' },
      hostId: hostA.id,
    }),
  )
  ok(
    directCloudCh2.storage.directory !== directCloudCh.storage.directory &&
      directCloudCh2.storage.slug !== directCloudCh.storage.slug,
    'duplicate channel names receive collision-safe unique English slugs on cloud host',
  )
  // Reject silent storage change in channel.update
  await assert.rejects(
    () =>
      asOperator(() =>
        mod.channelOperation('channel.update', { id: directCloudCh.id, hostId: hostB.id }),
      ),
    /channel\.migrate/i,
    'channel.update rejects silent storage host change',
  )
  ok(true, 'channel.update rejects silent host/directory swap and directs caller to channel.migrate')

  // -------------------------------------------------------------------------
  // 2. Populate a legacy Local Mac News Channel with media, avatars, docs, large files
  // -------------------------------------------------------------------------
  const localSrc = await asOperator(() =>
    mod.channelOperation('channel.source-add', {
      plugin: 'telegram',
      locator: 'ft_daily_fixture',
      name: 'Financial Times Daily',
    }),
  )
  const chId = localSrc.channelId
  const collector = await asOperator(() =>
    mod.channelOperation('channel.collector-add', { name: 'TG Collector', sourceIds: [localSrc.id] }),
  )
  const docArchiveDir = path.join(remoteA, 'tg-file-archive')
  fs.mkdirSync(docArchiveDir, { recursive: true })
  await asOperator(() =>
    mod.channelOperation('channel.update', {
      id: chId,
      engine: {
        kind: 'external',
        location: 'remote',
        name: 'TG Collector',
        host: 'host-a',
        endpoint: 'http://127.0.0.1:5152/api/channels/collector',
        collectorId: collector.collector.id,
        fileStorage: { hostId: hostA.id, directory: docArchiveDir },
      },
      avatar: { name: 'tg-ch.png', mimeType: 'image/png', data: PNG_1.toString('base64') },
    }),
  )
  // Source avatar (stored as SQLite BLOB initially)
  await asOperator(() =>
    mod.channelOperation('channel.source-avatar-put', {
      sourceId: localSrc.id,
      name: 'ft-avatar.png',
      mimeType: 'image/png',
      data: PNG_2.toString('base64'),
    }),
  )
  // Publish post with image + cloud document + audio document
  const now = Date.now()
  const uploadedMedia = await asOperator(() =>
    mod.channelOperation('channel.media-put', {
      sourceId: localSrc.id,
      externalId: 'post-1',
      publishedAt: now - 5000,
      mediaKey: 'img-1',
      name: 'chart.png',
      mimeType: 'image/png',
      data: PNG_2.toString('base64'),
    }),
  )
  const pdfBytes = Buffer.concat([Buffer.from('%PDF-1.7\n%FT-Report\n'), crypto.randomBytes(640 * 1024)])
  const pdfSha = sha256(pdfBytes)
  const pdfArchivePath = path.join(docArchiveDir, pdfSha.slice(0, 2), pdfSha)
  fs.mkdirSync(path.dirname(pdfArchivePath), { recursive: true })
  fs.writeFileSync(pdfArchivePath, pdfBytes)

  const wavSha = sha256(WAV_DATA)
  const wavArchivePath = path.join(docArchiveDir, wavSha.slice(0, 2), wavSha)
  fs.mkdirSync(path.dirname(wavArchivePath), { recursive: true })
  fs.writeFileSync(wavArchivePath, WAV_DATA)

  const publishedPost = await asOperator(() =>
    mod.channelOperation('channel.publish', {
      sourceId: localSrc.id,
      externalId: 'post-1',
      publishedAt: now - 5000,
      title: 'FT Global Briefing',
      body: 'Full original macro analysis text with embedded chart and attachments.',
      mediaIds: [uploadedMedia.media.id],
      files: [
        { id: 'doc-pdf', name: 'FT-Briefing.pdf', mimeType: 'application/pdf', bytes: pdfBytes.length, sha256: pdfSha },
        { id: 'doc-wav', name: 'briefing-audio.wav', mimeType: 'audio/wav', bytes: WAV_DATA.length, sha256: wavSha },
      ],
    }),
  )
  // Save post-1 locally -> writes legacy local mediaDirectory file
  await asOperator(() => mod.channelOperation('channel.save', { id: publishedPost.id, saved: true }))
  await asOperator(() => mod.saveChannelContent(publishedPost.id))
  const legacyMediaFile = path.join(mod.mediaDirectory, uploadedMedia.media.id + '.png')
  ok(fs.existsSync(legacyMediaFile), 'saved legacy local post writes image into APP_HOME/channels/media')

  // Also publish an UNSAVED post whose image exists ONLY in Core RAM LRU (C1 regression!)
  const unsavedMedia = await asOperator(() =>
    mod.channelOperation('channel.media-put', {
      sourceId: localSrc.id,
      externalId: 'post-unsaved-ram',
      publishedAt: now - 4000,
      mediaKey: 'img-ram-only',
      name: 'unsaved-chart.png',
      mimeType: 'image/png',
      data: PNG_1.toString('base64'),
    }),
  )
  await asOperator(() =>
    mod.channelOperation('channel.publish', {
      sourceId: localSrc.id,
      externalId: 'post-unsaved-ram',
      publishedAt: now - 4000,
      title: 'Unsaved RAM-only Image Post',
      body: 'Image lives only in RAM before migration.',
      mediaIds: [unsavedMedia.media.id],
    }),
  )
  ok(
    !fs.existsSync(path.join(mod.mediaDirectory, unsavedMedia.media.id + '.png')),
    'unsaved post image stays RAM-only before migration',
  )

  // Populate legacy local channel workspace with a large file + markdown + audio file
  const localWs = asOperator(() => mod.workspaceForMember('channel:' + chId, undefined, true))
  const bigWsPayload = crypto.randomBytes(700 * 1024)
  const bigWsSha = sha256(bigWsPayload)
  fs.writeFileSync(path.join(localWs.root, 'large-report.bin'), bigWsPayload)
  fs.writeFileSync(path.join(localWs.root, 'notes.md'), '# Saved FT Notes\n')
  fs.writeFileSync(path.join(localWs.root, 'briefing-audio.wav'), WAV_DATA)
  // Record audio doc as already imported in local workspace
  mod.run(
    'INSERT INTO channel_file_imports(post_id,file_id,sha256,path,saved_at) VALUES(?,?,?,?,?)',
    publishedPost.id,
    'doc-wav',
    wavSha,
    path.join(localWs.root, 'briefing-audio.wav'),
    Date.now(),
  )

  const preInfo = await asOperator(() => mod.channelOperation('channel.storage-info', { id: chId }))
  ok(
    preInfo.legacyLocal === true && preInfo.legacyLocalBytes > 700 * 1024,
    'channel.storage-info reports legacyLocal=true and local byte footprint before migration',
  )

  // -------------------------------------------------------------------------
  // 3. Dry-run plan + Transactional Local -> Cloud Host (bupt208) Migration
  // -------------------------------------------------------------------------
  const dryPlan = await asOperator(() =>
    mod.channelOperation('channel.migrate', {
      id: chId,
      hostId: hostA.id,
      dryRun: true,
    }),
  )
  ok(
    dryPlan.dryRun === true &&
      dryPlan.entityKind === 'channel' &&
      dryPlan.from.kind === 'local' &&
      dryPlan.to.kind === 'remote' &&
      dryPlan.to.hostId === hostA.id &&
      dryPlan.estimatedFiles >= 6 &&
      dryPlan.estimatedBytes > 700 * 1024 &&
      typeof dryPlan.targetFreeBytes === 'number' &&
      dryPlan.targetFreeBytes > 0 &&
      !fs.existsSync(dryPlan.to.directory),
    'channel.migrate --dry-run returns accurate StorageMigrationPlan without creating remote directory',
  )

  migrationEvents.length = 0
  const migToA = await asOperator(() =>
    mod.channelOperation('channel.migrate', {
      id: chId,
      hostId: hostA.id,
      keepSource: false,
      clientRequestId: 'req-mig-to-bupt208',
    }),
  )
  ok(
    migToA.status === 'completed' &&
      migToA.stage === 'completed' &&
      migToA.to.kind === 'remote' &&
      migToA.to.hostId === hostA.id &&
      migToA.filesDone === migToA.filesTotal &&
      migToA.bytesDone === migToA.bytesTotal &&
      migToA.reclaimedSourceBytes > 700 * 1024,
    'Local -> bupt208 migration completes with SHA-256 verification and reclaims Mac disk bytes',
  )
  const stagesSeen = new Set(migrationEvents.map((e) => e.stage))
  for (const s of ['preflight', 'scanning', 'transferring', 'quiescing', 'verifying', 'switching', 'cleaning', 'completed']) {
    assert.ok(stagesSeen.has(s), `expected storage:migration stage ${s}`)
  }
  ok(true, 'storage:migration Core events cover all 7 phases through completed')

  const remoteChDir = migToA.to.directory
  ok(
    fs.existsSync(path.join(remoteChDir, 'large-report.bin')) &&
      sha256(fs.readFileSync(path.join(remoteChDir, 'large-report.bin'))) === bigWsSha &&
      fs.existsSync(path.join(remoteChDir, 'notes.md')) &&
      fs.existsSync(path.join(remoteChDir, '.aexus-channel', 'manifest.json')),
    'all migrated workspace files and .aexus-channel/manifest.json match exact SHA-256 on bupt208',
  )
  // Verify Mac disk reclamation
  ok(
    !fs.existsSync(localWs.root) && !fs.existsSync(legacyMediaFile),
    'old local workspace folder and legacy local media file were removed after commit',
  )
  const chAvBlobLen = Number(mod.one('SELECT length(data) AS n FROM channel_avatars WHERE channel_id=?', chId).n)
  const srcAvBlobLen = Number(mod.one('SELECT length(data) AS n FROM source_avatars WHERE source_id=?', localSrc.id).n)
  ok(chAvBlobLen === 0 && srcAvBlobLen === 0, 'SQLite channel_avatars and source_avatars BLOBs cleared on Mac')

  // Verify idempotency
  const replay = await asOperator(() =>
    mod.channelOperation('channel.migrate', {
      id: chId,
      hostId: hostA.id,
      keepSource: false,
      clientRequestId: 'req-mig-to-bupt208',
    }),
  )
  ok(replay.jobId === migToA.jobId, 'clientRequestId deduplicates repeated migration requests')
  await assert.rejects(
    () =>
      asOperator(() =>
        mod.channelOperation('channel.migrate', {
          id: chId,
          hostId: hostB.id,
          keepSource: false,
          clientRequestId: 'req-mig-to-bupt208',
        }),
      ),
    /IDEMPOTENCY_CONFLICT|different migration parameters/i,
  )
  ok(true, 'clientRequestId conflict with different arguments is rejected')

  // -------------------------------------------------------------------------
  // 4. Transparent Reads, Previews, Media Streaming, Downloads & Writes on bupt208
  // -------------------------------------------------------------------------
  // Clear RAM LRU to prove reads truly come from bupt208 over SSH (both saved AND formerly unsaved RAM-only media!)
  mod.resetChannelContent()
  const loadedOrig = await asOperator(() => mod.loadChannelAsset(uploadedMedia.media.id))
  ok(loadedOrig.data.equals(PNG_2), 'loadChannelAsset reads original media bytes transparently from bupt208')
  const loadedThumb = await asOperator(() => mod.loadChannelAsset(uploadedMedia.media.id, 640))
  ok(loadedThumb.data.length > 0 && loadedThumb.mimeType.startsWith('image/'), 'loadChannelAsset(maxEdge=640) returns resized/valid image from bupt208')
  const loadedUnsavedOrig = await asOperator(() => mod.loadChannelAsset(unsavedMedia.media.id))
  const loadedUnsavedThumb = await asOperator(() => mod.loadChannelAsset(unsavedMedia.media.id, 640))
  ok(
    loadedUnsavedOrig.data.equals(PNG_1) &&
      loadedUnsavedThumb.data.length > 0 &&
      loadedUnsavedThumb.mimeType.startsWith('image/'),
    'unsaved RAM-only post image migrated to bupt208 and serves original + maxEdge=640 after RAM reset (C1)',
  )

  const remoteChAvatar = await asOperator(() => mod.channelOperation('channel.avatar-image', { id: chId }))
  const remoteSrcAvatar = await asOperator(() => mod.channelOperation('channel.source-image', { sourceId: localSrc.id }))
  ok(
    Buffer.from(remoteChAvatar.data, 'base64').equals(PNG_1) &&
      Buffer.from(remoteSrcAvatar.data, 'base64').equals(PNG_2),
    'channel.avatar-image and channel.source-image serve exact bytes from bupt208 after BLOB clearing',
  )

  // New media put writes directly to bupt208 (0 bytes added to Mac mediaDirectory)
  const newMediaRes = await asOperator(() =>
    mod.channelOperation('channel.media-put', {
      sourceId: localSrc.id,
      externalId: 'post-2',
      publishedAt: now - 1000,
      mediaKey: 'img-new',
      name: 'fresh.png',
      mimeType: 'image/png',
      data: PNG_1.toString('base64'),
    }),
  )
  const newMediaLoc = mod.getAssetLocation('media', newMediaRes.media.id)
  ok(
    !!newMediaLoc &&
      fs.existsSync(path.join(remoteChDir, newMediaLoc.storageRel)) &&
      !fs.existsSync(path.join(mod.mediaDirectory, newMediaRes.media.id + '.png')),
    'new channel.media-put writes directly to bupt208 channel storage without touching Mac mediaDirectory',
  )

  // channel.download writes Markdown & images directly into remote bupt208 channel folder
  const dlResult = await asOperator(() =>
    mod.downloadChannelToFolder({ id: publishedPost.id, mode: 'article' }),
  )
  ok(
    dlResult.files.length === 1 && fs.existsSync(path.join(remoteChDir, dlResult.files[0])),
    'channel.download writes Markdown article directly into remote bupt208 channel folder',
  )

  // channel.file-download (bupt208 archive -> bupt208 channel folder: same-host-copy fast-path!)
  const docStart = await asOperator(() =>
    mod.channelOperation('channel.file-download', { postId: publishedPost.id, fileId: 'doc-pdf' }),
  )
  assert.ok(['queued', 'running', 'completed'].includes(docStart.state))
  let docFinal = docStart
  const deadline = Date.now() + 15000
  while (!['completed', 'failed'].includes(docFinal.state) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 100))
    docFinal = await asOperator(() =>
      mod.channelOperation('channel.file-status', { postId: publishedPost.id, fileId: 'doc-pdf' }),
    )
  }
  ok(
    docFinal.state === 'completed' &&
      fs.existsSync(path.join(remoteChDir, docFinal.path)) &&
      sha256(fs.readFileSync(path.join(remoteChDir, docFinal.path))) === pdfSha,
    'channel.file-download transfers PDF into remote bupt208 channel folder with exact SHA-256 (same-host fast-path)',
  )

  // Verify projected post reports savedPath for remote channel without calling local fs.existsSync
  const remotePost = await asOperator(() => mod.channelOperation('channel.post', { id: publishedPost.id }))
  ok(
    remotePost.files.find((f) => f.id === 'doc-pdf')?.savedPath === docFinal.path &&
      remotePost.files.find((f) => f.id === 'doc-wav')?.savedPath === 'briefing-audio.wav',
    'projectChannelPosts surfaces remote savedPath for imported PDF and WAV documents',
  )

  // Verify agents-media:// streaming backend (openMedia / mediaInfo / readMedia) on remote channel WAV!
  const mediaStream = await asOperator(() =>
    mod.openMedia(() => mod.fileEndpoint({ channel: chId, path: `${publishedPost.id}/doc/doc-wav` }, false)),
  )
  const streamChunk = await asOperator(() => mod.readMedia(mediaStream.id, 0))
  ok(
    mediaStream.kind === 'audio' &&
      mediaStream.bytes === WAV_DATA.length &&
      Buffer.from(streamChunk.data, 'base64').equals(WAV_DATA),
    'openMedia/readMedia streams audio document bytes cleanly from remote bupt208 channel storage',
  )
  asOperator(() => mod.closeMedia(mediaStream.id))

  // Verify savedPath routing via fileEndpoint({ channel, path: status.path }) for BOTH Download copy (saveDownload) AND messenger.media-open!
  const copiedPdfOut = path.join(temp, 'downloaded-copy.pdf')
  const savedCopyRes = await asOperator(() =>
    mod.saveDownload(mod.fileEndpoint({ channel: chId, path: docFinal.path }, false), copiedPdfOut, true),
  )
  ok(
    savedCopyRes.saved === true &&
      fs.existsSync(copiedPdfOut) &&
      sha256(fs.readFileSync(copiedPdfOut)) === pdfSha,
    'fileEndpoint({ channel, path: savedPath }) Download copy streams exact PDF bytes from remote bupt208 channel storage',
  )
  const savedWavStream = await asOperator(() =>
    mod.openMedia(() => mod.fileEndpoint({ channel: chId, path: 'briefing-audio.wav' }, false)),
  )
  const savedWavChunk = await asOperator(() => mod.readMedia(savedWavStream.id, 0))
  ok(
    savedWavStream.kind === 'audio' &&
      savedWavStream.bytes === WAV_DATA.length &&
      Buffer.from(savedWavChunk.data, 'base64').equals(WAV_DATA),
    'fileEndpoint({ channel, path: savedPath }) messenger.media-open streams WAV bytes from remote bupt208 channel storage',
  )
  asOperator(() => mod.closeMedia(savedWavStream.id))
  assert.throws(
    () => asOperator(() => mod.fileEndpoint({ channel: chId, path: '.aexus-channel/manifest.json' }, false)),
    /reserved or outside/i,
  )
  ok(true, 'fileEndpoint({ channel, path }) blocks reserved .aexus-channel internal paths')

  // Verify conversation.file list hides .aexus-channel while showing user files on bupt208
  const convList = await asOperator(() =>
    mod.conversationFile({ conversation: 'channel:' + chId, operation: 'list', path: '.' }),
  )
  const listedNames = convList.entries.map((e) => e.name)
  ok(
    listedNames.includes('large-report.bin') &&
      listedNames.includes('FT-Briefing.pdf') &&
      !listedNames.includes('.aexus-channel'),
    'conversation.file list shows remote channel files on bupt208 while hiding .aexus-channel',
  )

  // -------------------------------------------------------------------------
  // 5. Same-Host Cloud Employee Fast-Path + Permission Invariants
  // -------------------------------------------------------------------------
  const empCwd = path.join(remoteA, 'neon-cloud')
  fs.mkdirSync(empCwd, { recursive: true })
  const cloudEmp = {
    id: 'emp_neon_bupt208',
    title: 'Neon',
    cwd: empCwd,
    engine: 'codex',
    kind: 'cloud-native-worker',
    hostId: hostA.id,
    remoteRoot: remoteA,
    remote: { host: 'host-a', os: 'linux', directory: empCwd },
    createdAt: Date.now(),
  }
  mod.updateStore((s) => {
    s.sessions.push(cloudEmp)
  })
  const curAccess = await asOperator(() => mod.channelOperation('channel.access', { id: chId }))
  await asOperator(() =>
    mod.channelOperation('channel.access', {
      id: chId,
      grants: [{ employeeId: cloudEmp.id, level: 'read' }],
      expectedRevision: curAccess.revision,
    }),
  )
  // Non-admin employee permission checks
  const empCtx = { principal: { kind: 'agent', employeeId: cloudEmp.id, role: 'employee' }, clientId: 'emp-1' }
  const empChannels = await mod.withCaller(empCtx, () => mod.channelOperation('channel.list', {}))
  ok(
    empChannels.length === 1 &&
      !Object.hasOwn(empChannels[0], 'storage') &&
      JSON.stringify(Object.keys(empChannels[0]).sort()) ===
        JSON.stringify(['adminIds', 'createdAt', 'engine', 'id', 'kind', 'memberIds', 'name', 'ownerId', 'readerIds', 'revision', 'updatedAt']),
    'non-admin employee channel.list preserves exact identity keys without leaking storage',
  )
  await assert.rejects(
    () => mod.withCaller(empCtx, () => mod.channelOperation('channel.migrate', { id: chId, hostId: hostB.id })),
    /Administrator|Secretary|authorized|permission|Only the user|denied/i,
  )
  await assert.rejects(
    () => mod.withCaller(empCtx, () => mod.channelOperation('channel.storage-info', { id: chId })),
    /Administrator|Secretary|authorized|permission|Only the user|denied/i,
  )
  ok(true, 'non-admin employee is denied channel.migrate and channel.storage-info')

  // Cloud employee on bupt208 downloads PDF from bupt208 channel -> same-host-copy fast-path!
  const dlPdfJob = await mod.withCaller(empCtx, () =>
    mod.downloadAttachment(
      {
        conversation: 'channel:' + chId,
        entryId: publishedPost.id,
        attachmentId: 'document:doc-pdf',
        path: 'inbox/reports',
        clientRequestId: 'emp-dl-pdf-1',
      },
      (ref, dest) => mod.fileEndpoint(ref, dest),
    ),
  )
  let dlPdfStatus = dlPdfJob
  const dlDeadline = Date.now() + 15000
  while (['queued', 'running'].includes(dlPdfStatus.state) && Date.now() < dlDeadline) {
    await new Promise((r) => setTimeout(r, 100))
    dlPdfStatus = mod.withCaller(empCtx, () => mod.downloadStatus({ id: dlPdfJob.id }))
  }
  const empPdfDest = path.join(empCwd, 'inbox', 'reports', dlPdfStatus.name)
  ok(
    dlPdfStatus.state === 'completed' &&
      fs.existsSync(empPdfDest) &&
      sha256(fs.readFileSync(empPdfDest)) === pdfSha,
    'bupt208 cloud employee downloads PDF from bupt208 channel into nested dir via same-host-copy with SHA-256 verification',
  )

  // -------------------------------------------------------------------------
  // 6. Cloud A (bupt208) -> Cloud B (host-b) Migration (Zero Mac Disk Temp Files)
  // -------------------------------------------------------------------------
  const migAToB = await asOperator(() =>
    mod.channelOperation('channel.migrate', {
      id: chId,
      hostId: hostB.id,
      keepSource: false,
    }),
  )
  ok(
    migAToB.status === 'completed' &&
      migAToB.from.hostId === hostA.id &&
      migAToB.to.hostId === hostB.id &&
      fs.existsSync(path.join(migAToB.to.directory, 'large-report.bin')) &&
      sha256(fs.readFileSync(path.join(migAToB.to.directory, 'large-report.bin'))) === bigWsSha &&
      !fs.existsSync(path.join(remoteChDir, 'large-report.bin')) &&
      migAToB.reclaimedSourceBytes > 700 * 1024,
    'Cloud A -> Cloud B migration transfers all files cleanly and reclaims Cloud A space',
  )
  mod.resetChannelContent()
  const loadedFromB = await asOperator(() => mod.loadChannelAsset(uploadedMedia.media.id))
  ok(loadedFromB.data.equals(PNG_2), 'loadChannelAsset transparently serves media from Cloud B after migration')

  // -------------------------------------------------------------------------
  // 7. Failure & Rollback (Checksum Tamper in Phase 5 + Cancel Mid-Transfer)
  // -------------------------------------------------------------------------
  // 7a. Corrupt a staged file right before Phase 5 verification
  mod.__setChannelMigrationPreVerifyHook(async ({ stageDir }) => {
    const victim = path.join(stageDir, 'notes.md')
    if (fs.existsSync(victim)) fs.writeFileSync(victim, 'CORRUPTED BY FAULT INJECTION')
  })
  let tamperFailed = false
  try {
    await asOperator(() =>
      mod.channelOperation('channel.migrate', {
        id: chId,
        hostId: null, // Cloud B -> Local Mac
        keepSource: false,
      }),
    )
  } catch (err) {
    tamperFailed = /VERIFY_FAILED|checksum mismatch/i.test(String(err.message) + ' ' + String(err.code ?? ''))
  } finally {
    mod.__setChannelMigrationPreVerifyHook(undefined)
  }
  const afterTamperStatus = await asOperator(() =>
    mod.channelOperation('channel.migrate-status', { channelId: chId }),
  )
  const afterTamperStorage = mod.getChannelStorage(chId)
  const localChannelsRoot = path.join(localWorkspaces, 'channels')
  const leftoverStages = fs.existsSync(localChannelsRoot)
    ? fs.readdirSync(localChannelsRoot).filter((n) => n.startsWith('.aexus-channel-migrate-'))
    : []
  ok(
    tamperFailed &&
      afterTamperStatus.status === 'failed' &&
      afterTamperStatus.rolledBack === true &&
      afterTamperStorage?.hostId === hostB.id &&
      leftoverStages.length === 0 &&
      fs.existsSync(path.join(migAToB.to.directory, 'large-report.bin')),
    'Phase 5 checksum tamper aborts atomically, cleans up staging dir, and preserves Cloud B source intact',
  )

  // 7b. Cancellation mid-migration
  mod.__setChannelMigrationPreVerifyHook(async ({ jobId }) => {
    await asOperator(() => mod.channelOperation('channel.migrate-status', { jobId, cancel: true }))
  })
  const startedCancel = await asOperator(() =>
    mod.channelOperation('channel.migrate', {
      id: chId,
      hostId: null,
      wait: false,
    }),
  )
  let cancelStatus = startedCancel
  const cancelDeadline = Date.now() + 10000
  while (cancelStatus.status === 'running' && Date.now() < cancelDeadline) {
    await new Promise((r) => setTimeout(r, 60))
    cancelStatus = await asOperator(() =>
      mod.channelOperation('channel.migrate-status', { jobId: startedCancel.jobId }),
    )
  }
  mod.__setChannelMigrationPreVerifyHook(undefined)
  ok(
    cancelStatus.status === 'cancelled' &&
      cancelStatus.rolledBack === true &&
      mod.getChannelStorage(chId)?.hostId === hostB.id,
    'channel.migrate-status --cancel cancels in-flight migration cleanly and rolls back staging',
  )

  // -------------------------------------------------------------------------
  // 8. Cloud B -> Local Mac Migration + Domain Scan + Crash Recovery + Restart Persistence
  // -------------------------------------------------------------------------
  const migBToLocal = await asOperator(() =>
    mod.channelOperation('channel.migrate', {
      id: chId,
      hostId: null,
      keepSource: false,
    }),
  )
  ok(
    migBToLocal.status === 'completed' &&
      migBToLocal.to.kind === 'local' &&
      migBToLocal.to.directory.startsWith(path.join(localWorkspaces, 'channels') + path.sep) &&
      fs.existsSync(path.join(migBToLocal.to.directory, 'large-report.bin')) &&
      sha256(fs.readFileSync(path.join(migBToLocal.to.directory, 'large-report.bin'))) === bigWsSha &&
      !fs.existsSync(path.join(migAToB.to.directory, 'large-report.bin')),
    'Cloud B -> Local Mac migration moves all files to dedicated <workspaces>/channels/<slug> and cleans Cloud B',
  )

  const scanReport = await asOperator(() => mod.storageScan({ domains: ['groupsAndChannels'] }))
  ok(
    scanReport.domains.groupsAndChannels.newsChannels.some((c) => c.id === chId && c.bytes > 700 * 1024),
    'storageScan groupsAndChannels includes migrated dedicated local news channel folder',
  )

  // Simulate Core restart & crash recovery
  const fakeJobId = 'cmig_interrupted_test_001'
  const fakeStage = path.join(localWorkspaces, 'channels', `.aexus-channel-migrate-${fakeJobId}`)
  fs.mkdirSync(fakeStage, { recursive: true })
  fs.writeFileSync(path.join(fakeStage, 'partial.tmp'), 'incomplete')
  mod.run(
    'INSERT INTO channel_migrations(id,channel_id,state,progress,cleanup_pending,created_at,updated_at) VALUES(?,?,?,?,0,?,?)',
    fakeJobId,
    chId,
    'running',
    JSON.stringify({
      jobId: fakeJobId,
      entityKind: 'channel',
      entityId: chId,
      entityName: 'Telegram',
      stage: 'transferring',
      status: 'running',
      from: { kind: 'local', directory: migBToLocal.to.directory },
      to: { kind: 'local', directory: path.join(localWorkspaces, 'channels', 'fake-target') },
      filesDone: 1,
      filesTotal: 5,
      bytesDone: 100,
      bytesTotal: 500,
      startedAt: Date.now() - 1000,
      updatedAt: Date.now() - 1000,
    }),
    Date.now() - 1000,
    Date.now() - 1000,
  )
  mod.flushChannelMetadataNow(mod.db())
  mod.closeChannels()
  mod.resetChannelContent()

  // Reopen fresh DB & run recovery
  const recovered = mod.recoverInterruptedChannelMigrations()
  const recoveredJob = await asOperator(() =>
    mod.channelOperation('channel.migrate-status', { jobId: fakeJobId }),
  )
  ok(
    recovered.interrupted === 1 &&
      recoveredJob.status === 'interrupted' &&
      recoveredJob.rolledBack === true &&
      !fs.existsSync(fakeStage),
    'recoverInterruptedChannelMigrations marks interrupted job on restart and cleans stale staging dir',
  )

  // Verify persisted channel storage & assets survive Core restart
  const afterRestartInfo = await asOperator(() => mod.channelOperation('channel.storage-info', { id: chId }))
  const afterRestartAv = await asOperator(() => mod.channelOperation('channel.avatar-image', { id: chId }))
  const afterRestartMedia = await asOperator(() => mod.loadChannelAsset(uploadedMedia.media.id))
  ok(
    afterRestartInfo.storage.kind === 'local' &&
      afterRestartInfo.storage.directory === migBToLocal.to.directory &&
      afterRestartInfo.legacyLocal === false &&
      Buffer.from(afterRestartAv.data, 'base64').equals(PNG_1) &&
      afterRestartMedia.data.equals(PNG_2),
    'channel storage config, asset locations, media, and avatars persist cleanly across Core restart',
  )

  // Verify suggestStoragePath works for entityKind='channel' on both Local and Cloud Host
  const suggestedLocal = mod.suggestStoragePath(mod.readStore(), { entityKind: 'channel', name: '金融早报 Telegram' })
  const suggestedRemote = mod.suggestStoragePath(mod.readStore(), { entityKind: 'channel', name: '金融早报 Telegram', hostId: hostA.id })
  ok(
    suggestedLocal.kind === 'local' &&
      suggestedLocal.parentDirectory === path.join(localWorkspaces, 'channels') &&
      suggestedRemote.kind === 'remote' &&
      suggestedRemote.hostId === hostA.id &&
      suggestedRemote.parentDirectory === path.posix.join(remoteA, 'channels'),
    'suggestStoragePath resolves collision-safe English slugs under channels/ for Local and Cloud Host',
  )

  unsubEvents()
  console.log(`\nALL ${passed} channel cloud storage & migration checks PASSED!`)
} finally {
  try {
    mod.closeChannels()
    mod.closeRemoteFiles()
  } catch {}
  fs.rmSync(temp, { recursive: true, force: true })
}
