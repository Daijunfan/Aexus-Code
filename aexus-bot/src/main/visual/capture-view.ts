import crypto from 'node:crypto'
import { formatBytes } from '../../shared/format/bytes'
import type { MessageVisualCard, VisualCardJumpTarget } from '../../shared/visual-cards'
import type { CaptureRegion } from '../../shared/visual-capture'
import { authorize, callerEmployee, isAppAdministrator, requestContext } from '../authorization'
import { requireChannelReader } from '../channel-access'
import { fetchChannelMessages } from '../channel-fetch'
import { listChannels } from '../channels'
import { catalogReadOnly } from '../chat-group-store'
import { listChatGroups, readChatMessages } from '../chat-groups'
import { libraryOverview } from '../library'
import { listLive } from '../sessions'
import { readStoreReadOnly } from '../store'
import { captureChannelPost } from './capture-channel'
import { captureEmployeeState } from './capture-workbench'
import { deliverVisualToConversation, persistCapture, renderVisualPng, saveCaptureRecord } from './renderer'
import { baseThemeCss, esc, formatTime } from './templates'

export async function captureAppView(args: {
  view: 'library' | 'messages' | 'news' | 'hosts' | 'employee' | 'group' | 'channel'
  targetId?: string
  component?: string
  region?: CaptureRegion
  scrollStitch?: boolean
  width?: number
  height?: number
  theme?: 'light' | 'dark'
  privacy?: boolean
  annotation?: string
  sendTo?: { conversation: string; text?: string; clientMessageId?: string; includeCard?: boolean }
}) {
  authorize('capture.view', args)
  const principal = requestContext().principal
  const admin = isAppAdministrator(principal)
  const targetId = typeof args.targetId === 'string' && args.targetId.trim() ? args.targetId.trim() : undefined

  // Non-Secretary Supervisors (Manager/Governor) can only capture managed business panels;
  // full global views & arbitrary region crops belong to Secretary/User!
  if (!admin) {
    if (args.region) throw Error('Forbidden: Custom rectangular region capture requires Secretary or User authority')
    if (!['employee', 'group', 'channel'].includes(args.view)) {
      throw Error('Forbidden: Global view capture across Library/Messages/News/Hosts requires Secretary or User authority')
    }
    if (!targetId) {
      throw Error('Forbidden: non-admin capture.view requires a non-empty targetId')
    }
  }

  if (args.view === 'employee' && targetId) {
    return captureEmployeeState({
      employee: targetId,
      region: args.region,
      scrollStitch: args.scrollStitch,
      theme: args.theme,
      width: args.width,
      annotation: args.annotation,
      sendTo: args.sendTo,
    })
  }
  if (args.view === 'channel' && targetId) {
    requireChannelReader(targetId)
    let postIds: string[] | undefined
    if (!admin) {
      const fetched = await fetchChannelMessages('channel.fetch-text', { id: targetId, limit: 3 })
      postIds = fetched.messages.map((m) => m.id)
      if (!postIds.length) throw Error('No channel posts found to capture')
    }
    const captured = await captureChannelPost({
      ...(postIds ? { postIds } : { channelId: targetId }),
      view: 'posts',
      region: args.region,
      scrollStitch: args.scrollStitch,
      theme: args.theme,
      width: args.width,
      annotation: args.annotation,
      sendTo: args.sendTo,
    })
    return { ...captured, offscreen: true, foregroundUntouched: true }
  }

  const theme = args.theme === 'dark' ? 'dark' : 'light'
  const width = Math.max(360, Math.min(1920, Number(args.width ?? 1120)))
  const store = readStoreReadOnly()
  const titleMap: Record<string, string> = {
    library: 'Library · 统一资料与存储视图',
    messages: 'Bots · 全局会话视图',
    news: 'News · 资讯频道视图',
    hosts: 'Cloud Hosts · 云主机面板快照',
    group: 'Group · 群聊实时现场',
    channel: 'Channel · 频道订阅流快照',
    employee: 'Employee · 员工会话快照',
  }

  const summaryRows: Array<{ label: string; value: string }> = []
  const bodyLines: string[] = []
  let jump: VisualCardJumpTarget | undefined

  if (args.view === 'library' || args.view === 'hosts') {
    if (!admin) {
      throw Error('Forbidden: Global view capture across Library/Messages/News/Hosts requires Secretary or User authority')
    }
    const overview = await libraryOverview()
    summaryRows.push(
      { label: '总存储体积', value: formatBytes(overview.totalBytes) },
      { label: '总文件数', value: String(overview.totalFiles) },
      { label: '云主机', value: `${overview.hosts.connected}/${overview.hosts.total}` },
    )
    for (const d of overview.domains) {
      bodyLines.push(`${d.name}: ${formatBytes(d.bytes)} · ${d.fileCount} 文件`)
    }
    jump = { kind: 'library-section', section: args.view === 'hosts' ? 'hosts' : 'overview', label: '打开 Library' }
  } else if (args.view === 'group' && targetId) {
    const group = catalogReadOnly().groups.find((g) => g.id === targetId)
    if (!group) throw Error(`Unknown chat group: ${targetId}`)
    if (!admin) {
      const caller = callerEmployee(principal)
      if (!caller || !group.memberIds.includes(caller.id) || group.bannedIds?.includes(caller.id)) {
        throw Error('Forbidden: not a member of this chat group')
      }
    }
    const msgs = readChatMessages(group.id).filter((m) => !m.deletedAt).slice(-8)
    summaryRows.push({ label: '群聊消息', value: String(msgs.length) })
    for (const m of msgs) bodyLines.push(`[${m.authorName}] ${m.text.slice(0, 140)}`)
    jump = { kind: 'group-chat', groupId: group.id, label: '打开群聊' }
  } else {
    if (!admin) {
      throw Error('Forbidden: Global view summary capture requires Secretary or User authority')
    }
    const live = listLive()
    const groups = listChatGroups()
    const channels = listChannels()
    summaryRows.push(
      { label: '员工数', value: String(store.sessions.filter((s) => !s.deleting).length) },
      { label: '活跃引擎', value: String(live.length) },
      { label: '群聊数', value: String(groups.length) },
      { label: '频道数', value: String(channels.length) },
    )
    for (const s of store.sessions.filter((c) => !c.deleting).slice(0, 10)) {
      bodyLines.push(`${s.title} · ${s.managementRole ?? 'employee'} · ${s.engine}${args.privacy ? '' : ` · ${s.cwd ?? ''}`}`)
    }
  }

  const html = `<!doctype html><html><head><meta charset="utf-8"><style>${baseThemeCss(theme)}</style></head><body><div class="canvas-shell">
    ${args.annotation ? `<div class="annotation-bar"><span>📸</span><span>${esc(args.annotation)}</span></div>` : ''}
    <section class="social-card">
      <header class="wb-header">
        <div>
          <div class="author-name">${esc(titleMap[args.view] ?? args.view)}${args.component ? ` · ${esc(args.component)}` : ''}</div>
          <div class="sub-row"><span>离屏后台无感采样</span><span>·</span><span>${esc(formatTime(Date.now()))}</span>${args.region ? `<span>· 裁切区域 ${args.region.x},${args.region.y} (${args.region.width}×${args.region.height})</span>` : ''}</div>
        </div>
        <span class="status-pill busy">${esc(args.view.toUpperCase())}</span>
      </header>
      <div class="metric-grid">${summaryRows.map((m) => `<div class="metric-box"><small>${esc(m.label)}</small><strong>${esc(m.value)}</strong></div>`).join('')}</div>
      <div class="wb-section"><h4>视图快照内容</h4>${bodyLines.map((l) => `<div class="turn-row">${esc(l)}</div>`).join('') || '<div class="sub-row">当前视图暂无条目</div>'}</div>
    </section>
  </div></body></html>`

  const rendered = await renderVisualPng(
    html,
    {
      title: titleMap[args.view] ?? args.view,
      subtitle: `${args.component ? args.component + ' · ' : ''}${formatTime(Date.now())}`,
      badge: args.view.toUpperCase(),
      theme,
      width,
      lines: [...summaryRows.map((r) => `${r.label}: ${r.value}`), '', ...bodyLines],
      annotation: args.annotation,
    },
    {
      width,
      height: args.height,
      maxHeight: args.scrollStitch ? 4800 : args.height ?? 1800,
      scrollStitch: args.scrollStitch,
      region: args.region,
      theme,
    },
  )

  const record = await persistCapture(
    'view',
    rendered.png,
    rendered.width,
    rendered.height,
    rendered.renderer,
    { view: args.view, targetId: targetId ?? null, component: args.component ?? null, region: args.region ?? null, scrollStitch: Boolean(args.scrollStitch), privacy: Boolean(args.privacy) },
    jump,
  )

  let card: MessageVisualCard | undefined
  if (args.sendTo) {
    const includeCard = args.sendTo.includeCard !== false
    if (includeCard) {
      card = {
        id: 'vc_' + crypto.randomUUID(),
        kind: 'data-board',
        title: titleMap[args.view] ?? args.view,
        subtitle: args.region ? `自定义区域截屏 (${args.region.width}×${args.region.height})` : `视图截屏 · ${formatTime(record.createdAt)}`,
        badge: args.view.toUpperCase(),
        badgeTone: 'accent',
        summary: args.annotation,
        metrics: summaryRows.map((r) => ({ label: r.label, value: r.value })),
        images: [{ captureId: record.captureId, width: record.width, height: record.height, jump }],
        jump,
        source: { provider: 'workbench', refId: targetId ?? args.view, capturedAt: record.createdAt },
        createdAt: Date.now(),
      }
    }
    record.delivered = await deliverVisualToConversation(args.sendTo.conversation, {
      text: args.sendTo.text ?? '',
      pngBuffers: [{ name: `view-${args.view}.png`, buffer: rendered.png }],
      visualCards: card ? [card] : undefined,
      clientMessageId: args.sendTo.clientMessageId,
    })
    saveCaptureRecord(record)
  }

  return { ...record, offscreen: true, foregroundUntouched: true, ...(card ? { card } : {}) }
}

