import crypto from 'node:crypto'
import type { MessageVisualCard, VisualCardJumpTarget } from '../../shared/visual-cards'
import type { CaptureRegion } from '../../shared/visual-capture'
import { approvalsFor } from '../approvals'
import { authorize, canControl, isAppAdministrator, requestContext } from '../authorization'
import { findLiveByCardId, getLive, queuedMessages, sessionSnapshot } from '../sessions'
import { readStoreReadOnly, type Store } from '../store'
import { listTerminals, readTerminal } from '../terminals'
import { transcriptItems } from '../transcripts'
import { deliverVisualToConversation, persistCapture, renderVisualPng, saveCaptureRecord } from './renderer'
import { baseThemeCss, esc, formatTime } from './templates'

export async function captureEmployeeState(args: {
  employee: string
  includeTranscript?: boolean
  includeTools?: boolean
  includeQueue?: boolean
  includeApprovals?: boolean
  includeTerminal?: boolean
  theme?: 'light' | 'dark'
  width?: number
  scrollStitch?: boolean
  region?: CaptureRegion
  annotation?: string
  sendTo?: { conversation: string; text?: string; clientMessageId?: string; includeCard?: boolean }
}) {
  const store = readStoreReadOnly()
  const directLive = getLive(args.employee)
  const resolvedCardId = directLive?.cardId ?? args.employee
  authorize('capture.employee-state', args, resolvedCardId)
  const principal = requestContext().principal
  const employee = store.sessions.find((c) => c.id === resolvedCardId && !c.deleting)
  if (!employee) throw Error('Unknown employee: ' + args.employee)
  if (!isAppAdministrator(principal) && !canControl(principal, employee.id)) {
    throw Error('Forbidden: you may only inspect live state of subordinates within your management scope')
  }

  const theme = args.theme === 'dark' ? 'dark' : 'light'
  const rawWidth = Number(args.width ?? 920)
  const width = Math.max(420, Math.min(1600, Number.isFinite(rawWidth) ? Math.round(rawWidth) : 920))
  const liveMatch = directLive ? { id: args.employee, session: directLive } : findLiveByCardId(employee.id)
  const liveSessionId = liveMatch?.id
  let snapshot: ReturnType<typeof sessionSnapshot> | undefined
  if (liveSessionId) {
    try {
      snapshot = sessionSnapshot(liveSessionId, false, store as Store)
    } catch {}
  }
  const items =
    args.includeTranscript === false
      ? []
      : (() => {
          if (snapshot?.items?.length) return snapshot.items.slice(-6)
          if (liveSessionId) {
            const liveItems = transcriptItems(liveSessionId)
            if (liveItems.length) return liveItems.slice(-6)
          }
          return transcriptItems(employee.id).slice(-6)
        })()
  const pendingQueue =
    args.includeQueue === false
      ? []
      : liveSessionId
        ? (() => {
            try {
              return queuedMessages(liveSessionId)
            } catch {
              return liveMatch?.session.pendingMessages ?? []
            }
          })()
        : (employee.pendingMessages ?? [])
  const pendingApprovals =
    args.includeApprovals === false
      ? []
      : liveSessionId
        ? approvalsFor(liveSessionId)
        : []
  const terminals =
    args.includeTerminal === false
      ? []
      : (() => {
          const byEmployee = listTerminals(employee.id)
          if (!liveSessionId || liveSessionId === employee.id) return byEmployee
          const seen = new Set(byEmployee.map((t) => t.id))
          return [...byEmployee, ...listTerminals(liveSessionId).filter((t) => !seen.has(t.id))]
        })()
  const terminalOutputs = terminals.slice(0, 2).map((t) => {
    try {
      const read = readTerminal(t.id)
      return { id: t.id, tail: String(read?.output ?? '').slice(-420) }
    } catch {
      return { id: t.id, tail: '' }
    }
  })

  const isBusy = Boolean(snapshot?.busy || liveMatch?.session.running)
  const isAcknowledging = Boolean(snapshot?.acknowledging || liveMatch?.session.acknowledging)
  const liveActivity =
    snapshot?.activity ||
    ((isBusy || isAcknowledging) && snapshot?.activityPreview
      ? snapshot.activityPreview.kind === 'tool' && snapshot.activityPreview.tool
        ? `${snapshot.activityPreview.tool}: ${snapshot.activityPreview.text}`.slice(0, 120)
        : snapshot.activityPreview.text.slice(0, 120)
      : null)

  const stateTone = pendingApprovals.length
    ? 'blocked'
    : snapshot?.error || employee.workspaceError
      ? 'error'
      : isBusy || isAcknowledging
        ? 'busy'
        : 'idle'
  const stateLabel = pendingApprovals.length
    ? `等待审批 (${pendingApprovals.length})`
    : isAcknowledging
      ? '确认消息中'
      : isBusy
        ? liveActivity || '运行工作中'
        : snapshot?.error
          ? '异常阻塞'
          : '空闲待命'

  const turnsHtml = items
    .map((item) => {
      if (item.role === 'user') {
        return `<div class="turn-row user"><strong>用户/派单</strong><div>${esc(item.text.slice(0, 260))}</div></div>`
      }
      if (item.role === 'assistant') {
        const textParts = item.blocks.filter((b) => b.kind === 'text').map((b: any) => b.text).join('\n').slice(0, 320)
        const tools = args.includeTools === false ? [] : item.blocks.filter((b) => b.kind === 'tool').slice(-3)
        return `<div class="turn-row assistant"><strong>${esc(employee.title)}</strong>${textParts ? `<div>${esc(textParts)}</div>` : ''}${tools
          .map((t: any) => `<div class="tool-chip">⚙ ${esc(t.name)} ${t.running ? '(运行中…)' : t.isError ? '(失败)' : '(完成)'}\n${esc(JSON.stringify(t.input ?? {}).slice(0, 180))}</div>`)
          .join('')}</div>`
      }
      return ''
    })
    .join('')

  const approvalsHtml = pendingApprovals.length
    ? `<div class="wb-section"><h4>待用户审批阻塞点 (${pendingApprovals.length})</h4>${pendingApprovals
        .map((a) => `<div class="turn-row"><strong>⚠ ${esc(a.title || a.tool)}</strong><div class="tool-chip">${esc(JSON.stringify(a.input ?? {}).slice(0, 240))}</div></div>`)
        .join('')}</div>`
    : ''
  const queueHtml = pendingQueue.length
    ? `<div class="wb-section"><h4>排队任务 (${pendingQueue.length})</h4>${pendingQueue
        .slice(0, 4)
        .map((q) => `<div class="turn-row">⏳ ${esc(q.text.slice(0, 160))}</div>`)
        .join('')}</div>`
    : ''
  const termHtml = terminalOutputs.some((t) => t.tail.trim())
    ? `<div class="wb-section"><h4>实时终端输出</h4>${terminalOutputs
        .filter((t) => t.tail.trim())
        .map((t) => `<div class="tool-chip">${esc(t.tail)}</div>`)
        .join('')}</div>`
    : ''

  const html = `<!doctype html><html><head><meta charset="utf-8"><style>${baseThemeCss(theme)}</style></head><body><div class="canvas-shell">
    ${args.annotation ? `<div class="annotation-bar"><span>🛰</span><span>${esc(args.annotation)}</span></div>` : ''}
    <section class="social-card">
      <header class="wb-header">
        <div style="display:flex;align-items:center;gap:12px">
          <div class="avatar">${esc(Array.from(employee.title)[0] || 'E')}</div>
          <div>
            <div class="author-name">${esc(employee.title)}</div>
            <div class="sub-row"><span>${esc(employee.managementRole ?? 'employee')}</span><span>·</span><span>${esc(employee.engine)}</span>${employee.model ? `<span>· ${esc(employee.model)}</span>` : ''}<span>· ${esc(formatTime(Date.now()))}</span></div>
          </div>
        </div>
        <span class="status-pill ${stateTone}">${esc(stateLabel)}</span>
      </header>
      <div class="metric-grid">
        <div class="metric-box"><small>运行状态</small><strong>${esc(liveMatch ? '在线活跃' : '待机')}</strong></div>
        <div class="metric-box"><small>最近对话条目</small><strong>${items.length}</strong></div>
        <div class="metric-box"><small>排队任务</small><strong>${pendingQueue.length}</strong></div>
        <div class="metric-box"><small>待审批阻塞</small><strong>${pendingApprovals.length}</strong></div>
      </div>
      ${approvalsHtml}
      <div class="wb-section"><h4>实时会话与原生工作台动态</h4>${turnsHtml || '<div class="sub-row">当前暂无最近对话记录。</div>'}</div>
      ${queueHtml}
      ${termHtml}
    </section>
  </div></body></html>`

  const rendered = await renderVisualPng(
    html,
    {
      title: `${employee.title} · 实时工作台现场`,
      subtitle: `${employee.managementRole ?? 'employee'} · ${employee.engine} · ${stateLabel}`,
      badge: stateLabel,
      theme,
      width,
      lines: [
        `状态: ${stateLabel} | 队列: ${pendingQueue.length} | 待审批: ${pendingApprovals.length}`,
        `工作区: ${employee.cwd || '独立工作空间'}`,
        ...items.flatMap((it) =>
          it.role === 'user'
            ? [`[用户] ${it.text.slice(0, 120)}`]
            : it.role === 'assistant'
              ? [
                  `[${employee.title}] ${it.blocks
                    .filter((b) => b.kind === 'text')
                    .map((b: any) => b.text)
                    .join(' ')
                    .slice(0, 120)}`,
                ]
              : [],
        ),
      ],
      annotation: args.annotation,
    },
    { width, maxHeight: args.scrollStitch ? 4800 : 2600, scrollStitch: args.scrollStitch, region: args.region, theme },
  )

  const deepLink: VisualCardJumpTarget = {
    kind: 'employee-chat',
    employeeId: employee.id,
    workbench: true,
    label: '打开工作台',
  }
  const record = await persistCapture(
    'employee-state',
    rendered.png,
    rendered.width,
    rendered.height,
    rendered.renderer,
    {
      employeeId: employee.id,
      employeeTitle: employee.title,
      online: Boolean(liveMatch),
      sessionId: liveSessionId ?? null,
      busy: isBusy,
      acknowledging: isAcknowledging,
      approvals: pendingApprovals.length,
      queueCount: pendingQueue.length,
      region: args.region ?? null,
    },
    deepLink,
  )

  let card: MessageVisualCard | undefined
  if (args.sendTo) {
    const includeCard = args.sendTo.includeCard !== false
    if (includeCard) {
      card = {
        id: 'vc_' + crypto.randomUUID(),
        kind: 'employee-workbench',
        title: `${employee.title} · 实时状态巡检`,
        subtitle: `${employee.managementRole ?? 'employee'} · ${employee.engine} · ${formatTime(record.createdAt)}`,
        badge: stateLabel,
        badgeTone: stateTone === 'blocked' ? 'warn' : stateTone === 'error' ? 'bad' : stateTone === 'busy' ? 'accent' : 'good',
        summary: args.annotation || liveActivity || `队列 ${pendingQueue.length} 项 · 待审批 ${pendingApprovals.length} 项`,
        metrics: [
          { label: '当前状态', value: stateLabel, tone: stateTone === 'busy' ? 'accent' : stateTone === 'blocked' ? 'warn' : 'good' },
          { label: '排队任务', value: String(pendingQueue.length) },
          { label: '待审批', value: String(pendingApprovals.length), tone: pendingApprovals.length ? 'warn' : 'neutral' },
        ],
        images: [{ captureId: record.captureId, width: record.width, height: record.height, caption: `${employee.title} 工作台快照`, jump: deepLink }],
        jump: deepLink,
        secondaryJump: { kind: 'employee-chat', employeeId: employee.id, workbench: false, label: '私聊窗口' },
        source: { provider: 'workbench', refId: employee.id, capturedAt: record.createdAt },
        createdAt: Date.now(),
      }
    }
    record.delivered = await deliverVisualToConversation(args.sendTo.conversation, {
      text: args.sendTo.text ?? '',
      pngBuffers: [{ name: `workbench-${employee.id.slice(0, 8)}.png`, buffer: rendered.png }],
      visualCards: card ? [card] : undefined,
      clientMessageId: args.sendTo.clientMessageId,
    })
    saveCaptureRecord(record)
  }

  return {
    ...record,
    offscreen: true,
    foregroundUntouched: true,
    state: {
      employeeId: employee.id,
      title: employee.title,
      online: Boolean(liveMatch),
      sessionId: liveSessionId ?? null,
      busy: isBusy,
      acknowledging: isAcknowledging,
      approvals: pendingApprovals.length,
      queueCount: pendingQueue.length,
      activity: liveActivity,
    },
    ...(card ? { card } : {}),
  }
}

