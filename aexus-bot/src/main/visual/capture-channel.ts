import crypto from 'node:crypto'
import { CHANNEL_PLATFORM_NAMES, type ChannelPost } from '../../shared/channels'
import type { MessageVisualCard, VisualCardJumpTarget } from '../../shared/visual-cards'
import type { CaptureHighlight, CaptureRegion } from '../../shared/visual-capture'
import { authorize } from '../authorization'
import { requireChannelReader } from '../channel-access'
import { ensureChannelContent, loadChannelAsset, loadChannelPosts } from '../channel-content'
import { channelStorageSettings } from '../channel-storage-transport'
import { channelOperation, getChannelPost, queryChannelPosts } from '../channels'
import { deliverVisualToConversation, persistCapture, renderVisualPng, saveCaptureRecord } from './renderer'
import { buildSocialPostHtml, formatTime } from './templates'

export async function resolvePostAssets(post: ChannelPost): Promise<{
  avatarDataUrl?: string
  photoDataUrls: Array<{ name: string; dataUrl: string }>
}> {
  let avatarDataUrl: string | undefined
  if (post.avatarMediaId) {
    try {
      const img = await loadChannelAsset(post.avatarMediaId, 128)
      if (img?.data?.length) avatarDataUrl = `data:${img.mimeType};base64,${img.data.toString('base64')}`
    } catch {}
  }
  if (!avatarDataUrl && post.sourceAvatar?.sourceId) {
    try {
      const img = (await channelOperation('channel.source-image', { sourceId: post.sourceAvatar.sourceId })) as {
        data: string
        mimeType: string
      }
      if (img?.data) avatarDataUrl = `data:${img.mimeType};base64,${img.data}`
    } catch {}
  }
  const photos = (post.media ?? [])
    .filter(
      (m) =>
        m.id !== post.avatarMediaId &&
        !(post.files ?? []).some((f) => f.thumbnailMediaId === m.id) &&
        m.mimeType.startsWith('image/'),
    )
    .slice(0, 4)
  const photoDataUrls: Array<{ name: string; dataUrl: string }> = []
  for (const media of photos) {
    try {
      const img = await loadChannelAsset(media.id, 1080)
      if (img?.data?.length) {
        photoDataUrls.push({ name: media.name, dataUrl: `data:${img.mimeType};base64,${img.data.toString('base64')}` })
      }
    } catch {}
  }
  return { avatarDataUrl, photoDataUrls }
}


export async function captureChannelPost(args: {
  postId?: string
  postIds?: string[]
  channelId?: string
  limit?: number
  view?: 'post' | 'board' | 'posts' | 'thread'
  theme?: 'light' | 'dark'
  width?: number
  maxHeight?: number
  scrollStitch?: boolean
  highlight?: CaptureHighlight
  annotation?: string
  region?: CaptureRegion
  sendTo?: { conversation: string; text?: string; clientMessageId?: string; includeCard?: boolean }
}) {
  authorize('capture.channel-post', args)
  const theme = args.theme === 'dark' ? 'dark' : 'light'
  const width = Math.max(360, Math.min(1600, Number(args.width ?? 760)))
  const posts: ChannelPost[] = []

  const requestedIds = args.postIds?.length ? args.postIds : args.postId ? [args.postId] : []
  if (requestedIds.length) {
    await ensureChannelContent()
    await loadChannelPosts(requestedIds)
    for (const id of requestedIds) {
      // getChannelPost enforces requireChannelReader(post.channelId) for every post!
      posts.push(getChannelPost(id))
    }
  } else if (args.channelId) {
    requireChannelReader(args.channelId)
    const limit = Math.min(8, Math.max(1, Number(args.limit ?? 3)))
    const page = channelStorageSettings()
      ? ((await channelOperation('channel.posts', { channelId: args.channelId, limit })) as { posts: ChannelPost[] })
      : queryChannelPosts({ channelId: args.channelId, limit })
    posts.push(...page.posts)
  } else {
    throw Error('Provide postId, postIds or channelId to capture')
  }
  if (!posts.length) throw Error('No channel posts found to capture')

  const enriched = await Promise.all(
    posts.map(async (post) => ({
      post,
      ...(await resolvePostAssets(post)),
    })),
  )

  const html = buildSocialPostHtml(enriched, {
    theme,
    highlight: args.highlight,
    annotation: args.annotation,
    view: args.view ?? 'post',
  })
  const first = posts[0]
  const rendered = await renderVisualPng(
    html,
    {
      title: first.title || first.authorName || first.sourceName,
      subtitle: `${CHANNEL_PLATFORM_NAMES[first.plugin as keyof typeof CHANNEL_PLATFORM_NAMES] ?? first.plugin} · ${formatTime(first.publishedAt)}`,
      badge: posts.length > 1 ? `${posts.length} posts` : first.plugin.toUpperCase(),
      theme,
      width,
      lines: enriched.flatMap(({ post }) => [
        `${post.authorName || post.sourceName} (${post.plugin}) · ${formatTime(post.publishedAt)}`,
        ...(post.title ? [post.title] : []),
        ...(post.body ? post.body.split('\n').slice(0, 14) : []),
        '',
      ]),
      images: enriched.flatMap((e) => e.photoDataUrls.map((p) => p.dataUrl)).slice(0, 4),
      annotation: args.annotation,
      highlight: args.highlight,
    },
    { width, maxHeight: args.maxHeight ?? (args.scrollStitch ? 4800 : 2800), scrollStitch: args.scrollStitch, region: args.region, theme },
  )

  const deepLink: VisualCardJumpTarget = {
    kind: 'channel-post',
    channelId: first.channelId,
    postId: first.id,
    label: '查看频道原帖',
  }
  const record = await persistCapture(
    'channel-post',
    rendered.png,
    rendered.width,
    rendered.height,
    rendered.renderer,
    { channelId: first.channelId, postIds: posts.map((p) => p.id), view: args.view ?? 'post', theme },
    deepLink,
  )

  let card: MessageVisualCard | undefined
  if (args.sendTo) {
    const includeCard = args.sendTo.includeCard !== false
    if (includeCard) {
      card = {
        id: 'vc_' + crypto.randomUUID(),
        kind: 'channel-snapshot',
        title: posts.length === 1 ? first.title || `${first.authorName || first.sourceName} · 频道动态` : `${first.sourceName} 等 ${posts.length} 条频道快照`,
        subtitle: `${CHANNEL_PLATFORM_NAMES[first.plugin as keyof typeof CHANNEL_PLATFORM_NAMES] ?? first.plugin} · ${first.authorName || first.sourceName} · ${formatTime(first.publishedAt)}`,
        badge: posts.length > 1 ? `${posts.length} 条原帖快照` : CHANNEL_PLATFORM_NAMES[first.plugin as keyof typeof CHANNEL_PLATFORM_NAMES] ?? first.plugin,
        badgeTone: 'accent',
        summary: args.annotation || (first.body || '').slice(0, 180),
        images: [
          {
            captureId: record.captureId,
            width: record.width,
            height: record.height,
            caption: first.title || first.authorName,
            jump: deepLink,
          },
        ],
        jump: deepLink,
        source: { provider: 'channel', refId: first.id, capturedAt: record.createdAt },
        createdAt: Date.now(),
      }
    }
    record.delivered = await deliverVisualToConversation(args.sendTo.conversation, {
      text: args.sendTo.text ?? (includeCard ? '' : `频道原帖快照：${first.title || first.authorName}`),
      pngBuffers: [{ name: `channel-${first.plugin}-${first.id.slice(0, 10)}.png`, buffer: rendered.png }],
      visualCards: card ? [card] : undefined,
      clientMessageId: args.sendTo.clientMessageId,
    })
    saveCaptureRecord(record)
  }

  return { ...record, ...(card ? { card } : {}) }
}

