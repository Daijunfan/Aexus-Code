import crypto from 'node:crypto'
import { CHANNEL_PLATFORM_NAMES } from '../shared/channels'
import type { MessageVisualCard, VisualCardBlock, VisualCardJumpTarget, VisualCardMetric } from '../shared/visual-cards'
import { authorize } from './authorization'
import { getChannelPost } from './channels'
import { captureChannelPost, deliverVisualToConversation, renderRichCardHtml, renderVisualPng } from './visual-capture'

export async function buildBoardVisualCard(args: {
  title: string
  kind?: 'data-board' | 'channel-snapshot' | 'team-radar'
  subtitle?: string
  summary?: string
  badge?: string
  badgeTone?: 'neutral' | 'accent' | 'good' | 'warn' | 'bad'
  postIds?: string[]
  metrics?: VisualCardMetric[]
  blocks?: VisualCardBlock[]
  tags?: string[]
  includeSnapshot?: boolean
  theme?: 'light' | 'dark'
  sendTo?: { conversation: string; text?: string; clientMessageId?: string; includeCard?: boolean }
}) {
  authorize('visual.board-card', args)
  const theme = args.theme === 'dark' ? 'dark' : 'light'
  const blocks: VisualCardBlock[] = Array.isArray(args.blocks) ? [...args.blocks] : []
  let jump: VisualCardJumpTarget | undefined
  const pngBuffers: Array<{ name: string; buffer: Buffer }> = []
  const imageRefs: NonNullable<MessageVisualCard['images']> = []

  // Multi-post side-by-side comparison mode (enforces channel.access on every post!)
  if (args.postIds?.length) {
    const posts = args.postIds.map((id) => getChannelPost(id))
    jump = { kind: 'channel-post', channelId: posts[0].channelId, postId: posts[0].id, label: '查看源频道动态' }
    blocks.unshift({
      kind: 'table',
      columns: ['平台', '作者', '要点摘要'],
      rows: posts.map((p) => [
        CHANNEL_PLATFORM_NAMES[p.plugin as keyof typeof CHANNEL_PLATFORM_NAMES] ?? p.plugin,
        p.authorName || p.sourceName,
        (p.title || p.body || '').replace(/\s+/g, ' ').slice(0, 80),
      ]),
    })
    if (args.includeSnapshot !== false) {
      const cap = await captureChannelPost({ postIds: args.postIds, view: 'board', theme })
      const fs = await import('node:fs')
      if (fs.existsSync(cap.filePath)) {
        pngBuffers.push({ name: `compare-${posts.length}-posts.png`, buffer: fs.readFileSync(cap.filePath) })
        imageRefs.push({ captureId: cap.captureId, width: cap.width, height: cap.height, caption: args.title, jump })
      }
    }
  }

  const card: MessageVisualCard = {
    id: 'vc_' + crypto.randomUUID(),
    kind: args.kind ?? (args.postIds?.length ? 'channel-snapshot' : 'data-board'),
    title: args.title.trim(),
    subtitle: args.subtitle?.trim(),
    badge: args.badge?.trim() || (args.postIds?.length ? `${args.postIds.length} 源对比` : '可视化卡片'),
    badgeTone: args.badgeTone ?? 'accent',
    summary: args.summary?.trim(),
    metrics: args.metrics,
    blocks,
    tags: args.tags,
    ...(imageRefs.length ? { images: imageRefs } : {}),
    ...(jump ? { jump } : {}),
    source: { provider: args.postIds?.length ? 'channel' : 'radar', capturedAt: Date.now() },
    expandable: blocks.length > 3,
    createdAt: Date.now(),
  }

  if (args.includeSnapshot && !pngBuffers.length) {
    const html = renderRichCardHtml(card, theme)
    const rendered = await renderVisualPng(
      html,
      {
        title: card.title,
        subtitle: card.subtitle,
        badge: card.badge,
        theme,
        width: 820,
        lines: [
          ...(card.summary ? [card.summary] : []),
          ...(card.metrics ?? []).map((m) => `${m.label}: ${m.value}`),
        ],
      },
      { width: 820, maxHeight: 2400, theme },
    )
    pngBuffers.push({ name: `board-${card.id.slice(0, 8)}.png`, buffer: rendered.png })
    card.images = [{ width: rendered.width, height: rendered.height, caption: card.title, jump }]
  }

  let delivered: { conversation: string; messageId: string; cardId?: string } | undefined
  if (args.sendTo) {
    delivered = await deliverVisualToConversation(args.sendTo.conversation, {
      text: args.sendTo.text ?? '',
      pngBuffers: pngBuffers.length ? pngBuffers : undefined,
      visualCards: [card],
      clientMessageId: args.sendTo.clientMessageId,
    })
  }

  return { card, ...(delivered ? { delivered } : {}), hasSnapshot: pngBuffers.length > 0 }
}
