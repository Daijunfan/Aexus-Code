import fs from 'node:fs'
import path from 'node:path'
import type { CaptureRecord } from '../../shared/visual-capture'
import { authorize, callerEmployee, requestContext } from '../authorization'
import { ensureChannelContent, loadChannelAsset, loadChannelPosts } from '../channel-content'
import { getAssetLocation, getChannelStorage, sha256Buffer } from '../channel-storage'
import { getChannelPost } from '../channels'
import { resolveSafePath, safeLstat, writeFileNoFollowSync } from '../fs/path-guard'
import { readStoreReadOnly } from '../store'
import { remoteFiles } from '../tunnel'
import { executionEmployee } from '../workspaces'
import { captureChannelPost } from './capture-channel'
import { formatTime } from './templates'

export async function archiveChannelMedia(args: {
  postIds: string[]
  destination?: 'workspace'
  includeSnapshot?: boolean
  title?: string
  folder?: string
}) {
  authorize('channel.archive-media', args)
  await ensureChannelContent()
  await loadChannelPosts(args.postIds)
  const posts = args.postIds.map((id) => getChannelPost(id)) // enforces channel.access per post
  const principal = requestContext().principal
  const caller = callerEmployee(principal)

  const mediaSummary: Array<{ postId: string; channelId: string; author: string; title: string; imageCount: number; fileCount: number }> = []
  const savedFiles: string[] = []
  let snapshotCapture: CaptureRecord | undefined

  if (args.includeSnapshot !== false) {
    snapshotCapture = (await captureChannelPost({ postIds: args.postIds, view: posts.length > 1 ? 'board' : 'post' })) as CaptureRecord
  }

  const folderName = (args.folder || 'channel-archives').replace(/[^a-zA-Z0-9._/-]/g, '_').replace(/^\/+|\/+$/g, '') || 'channel-archives'
  const briefTitle = args.title?.trim() || (posts.length === 1 ? posts[0].title || posts[0].authorName || '频道归档简报' : `频道视觉简报 (${posts.length} 条)`)
  const markdownBrief = [
    `# ${briefTitle}`,
    '',
    ...posts.map((p, idx) =>
      [
        `## ${idx + 1}. ${p.title || p.authorName || p.sourceName}`,
        `- 来源: ${p.plugin} · ${p.authorName || p.sourceName} · ${formatTime(p.publishedAt)}`,
        ...(p.url ? [`- 原链接: ${p.url}`] : []),
        '',
        p.body || '',
        '',
      ].join('\n'),
    ),
  ].join('\n')

  if (!caller) throw Error('workspace destination requires an employee caller')
  const resolved = executionEmployee(readStoreReadOnly(), caller)
  const slug = `${Date.now()}-${posts[0].id.slice(0, 10)}`

  if (resolved.remote) {
    const connId = 'archive-media-' + caller.id
    const remote = resolved.remote
    await remoteFiles(connId, remote, 'mkdir-parents', { path: folderName })
    const mdRel = path.posix.join(folderName, `${slug}.md`)
    const mdBuf = Buffer.from(markdownBrief, 'utf8')
    await remoteFiles(connId, remote, 'channel-asset-put', {
      path: mdRel,
      data: mdBuf.toString('base64'),
      sha256: sha256Buffer(mdBuf),
    })
    savedFiles.push(mdRel)
    if (snapshotCapture && fs.existsSync(snapshotCapture.filePath)) {
      const snapRel = path.posix.join(folderName, `${slug}-snapshot.png`)
      const snapBuf = fs.readFileSync(snapshotCapture.filePath)
      await remoteFiles(connId, remote, 'channel-asset-put', {
        path: snapRel,
        data: snapBuf.toString('base64'),
        sha256: sha256Buffer(snapBuf),
      })
      savedFiles.push(snapRel)
    }
    for (const post of posts) {
      const images = (post.media ?? []).filter((m) => m.id !== post.avatarMediaId && m.mimeType.startsWith('image/'))
      mediaSummary.push({
        postId: post.id,
        channelId: post.channelId,
        author: post.authorName || post.sourceName,
        title: post.title || '',
        imageCount: images.length,
        fileCount: post.files?.length ?? 0,
      })
      const chStorage = getChannelStorage(post.channelId)
      const sameCloudHost = Boolean(chStorage?.kind === 'remote' && chStorage.hostId && chStorage.hostId === caller.hostId)
      for (const [idx, media] of images.slice(0, 8).entries()) {
        try {
          const ext = media.mimeType.split('/')[1]?.replace('jpeg', 'jpg') || 'png'
          const outRel = path.posix.join(folderName, `${slug}-${post.id.slice(0, 6)}-${idx + 1}.${ext}`)
          const loc = sameCloudHost ? getAssetLocation('media', media.id) : undefined
          if (sameCloudHost && chStorage && loc) {
            const srcAbs = (remote.os === 'windows' ? path.win32 : path.posix).join(chStorage.directory, loc.storageRel)
            const imported = await remoteFiles(connId, remote, 'channel-asset-import', {
              sourcePath: srcAbs,
              to: outRel,
              bytes: media.bytes,
              sha256: media.sha256,
              verifyImage: false,
            })
            if (imported?.imported) {
              savedFiles.push(outRel)
              continue
            }
          }
          const img = await loadChannelAsset(media.id)
          if (img?.data?.length) {
            await remoteFiles(connId, remote, 'channel-asset-put', {
              path: outRel,
              data: img.data.toString('base64'),
              sha256: sha256Buffer(img.data),
            })
            savedFiles.push(outRel)
          }
        } catch {}
      }
    }
    return { archived: true, destination: 'workspace', savedFiles, mediaSummary, snapshotCaptureId: snapshotCapture?.captureId ?? null }
  }

  const root = caller.cwd || ''
  if (!root) throw Error('Employee has no local workspace root')
  const destDir = resolveSafePath(root, folderName)
  fs.mkdirSync(destDir, { recursive: true })
  const mdPath = resolveSafePath(destDir, `${slug}.md`)
  writeFileNoFollowSync(mdPath, markdownBrief, 0o600)
  savedFiles.push(path.relative(root, mdPath))
  if (snapshotCapture) {
    const snapStat = safeLstat(snapshotCapture.filePath)
    if (snapStat && !snapStat.isSymbolicLink() && snapStat.isFile()) {
      const snapDest = resolveSafePath(destDir, `${slug}-snapshot.png`)
      writeFileNoFollowSync(snapDest, fs.readFileSync(snapshotCapture.filePath), 0o600)
      savedFiles.push(path.relative(root, snapDest))
    }
  }
  for (const post of posts) {
    const images = (post.media ?? []).filter((m) => m.id !== post.avatarMediaId && m.mimeType.startsWith('image/'))
    mediaSummary.push({
      postId: post.id,
      channelId: post.channelId,
      author: post.authorName || post.sourceName,
      title: post.title || '',
      imageCount: images.length,
      fileCount: post.files?.length ?? 0,
    })
    for (const [idx, media] of images.slice(0, 8).entries()) {
      try {
        const img = await loadChannelAsset(media.id)
        if (img?.data?.length) {
          const ext = (img.mimeType.split('/')[1]?.replace('jpeg', 'jpg') || 'png').replace(/[^a-zA-Z0-9]/g, '') || 'png'
          const outPath = resolveSafePath(destDir, `${slug}-${post.id.slice(0, 6)}-${idx + 1}.${ext}`)
          writeFileNoFollowSync(outPath, img.data, 0o600)
          savedFiles.push(path.relative(root, outPath))
        }
      } catch {}
    }
  }
  return { archived: true, destination: 'workspace', savedFiles, mediaSummary, snapshotCaptureId: snapshotCapture?.captureId ?? null }
}

