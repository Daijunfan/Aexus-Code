import { catalog as chatCatalog, catalogReadOnly } from '../chat-group-store'
import { validateScheduleChannels } from './channel-policy'
import { validateEventAccess } from './event-access'
import { canReadChannel, channelSourceLevel } from '../channel-access'
import { grantEphemeralChannelEntryAccess } from '../channel-content-policy'
import { canonicalChannelId, liveChannelPost, projectChannelPost } from '../channel-store'
import { authorize, delegationFor, requestContext, validateDelegation } from '../authorization'
import { requireConversation } from '../conversation-policy'
import { workspaceForMember } from '../conversation-workspaces'
import { SCHEDULE_SPEC_SCHEMA } from '../../shared/schedule-schema'
import {
  defaultGraceSeconds,
  type ScheduleEvent,
  type ScheduleRun,
  type ScheduleSpec,
  type ScheduledAction,
  type ScheduledJob,
} from '../../shared/scheduler'
import type { PrincipalRef } from '../../shared/management'
import { readStoreReadOnly } from '../store'
import { instant, nextOccurrence, validateRule, validateWindow } from './time'

const PLAN_PRIORITIES = ['low', 'normal', 'high', 'urgent'] as const

export const stable = (value: any): any =>
  Array.isArray(value)
    ? value.map(stable)
    : value && typeof value === 'object'
      ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, stable(value[key])]))
      : value

export function groupDestination(groupId: string, employeeId: string, planner: PrincipalRef) {
  const group = requireConversation('group:' + groupId, 'read', planner).group
  if (!group || group.bot || !group.memberIds.includes(employeeId)) {
    throw Error('Choose a local group containing the scheduled employee')
  }
  return group
}

export const scheduleScope = (action: Pick<ScheduledAction, 'channelId'>, rule: ScheduleSpec['rule']) => ({
  ...(action.channelId ? { channelId: action.channelId } : {}),
  ...(rule.kind === 'event' && rule.event === 'channel.posted' ? { eventChannelId: rule.channelId } : {}),
  ...(rule.kind === 'event' ? { eventRule: rule } : {}),
})

export function validateScheduleInput(input: ScheduleSpec, orphan = false): ScheduleSpec {
  if (!input || typeof input.name !== 'string' || !input.name.trim() || input.name.length > 160) {
    throw new Error('Schedule name must contain 1–160 characters')
  }
  const a = input.action, card = readStoreReadOnly().sessions.find((c) => c.id === a?.employeeId)
  if (!card && !orphan) {
    throw new Error('Unknown employee; choose a current target from plan.schema before running or reassigning this schedule')
  }
  if (a.type !== 'agent') throw new Error('action.type must be agent; prompt contains the instruction or CLI command for the employee')
  if (card && a.engine && a.engine !== card.engine) throw new Error('Schedule engine must match the employee')
  if (typeof a.prompt !== 'string' || !a.prompt.trim() || a.prompt.length > 64000) throw new Error('action.prompt must contain 1–64000 characters')
  if (a.model !== undefined && (typeof a.model !== 'string' || !a.model.trim())) throw new Error('model must be a nonempty string')
  if (a.effort !== undefined && !['none', 'low', 'medium', 'high', 'xhigh', 'max'].includes(a.effort)) throw new Error('Invalid effort level')
  if (card?.engine === 'deepseek' && a.effort !== undefined && !['none', 'low', 'high', 'max'].includes(a.effort)) {
    throw Error('DeepSeek Harness supports none, low, high or max reasoning effort')
  }
  if (
    a.thinking !== undefined &&
    (typeof a.thinking !== 'boolean' ||
      card?.engine === 'codex' ||
      card?.engine === 'opencode' ||
      card?.engine === 'kilo' ||
      card?.engine === 'deepseek' ||
      card?.engine === 'antigravity' ||
      ((card?.engine === 'cline' || card?.engine === 'pi') && a.thinking))
  ) {
    throw new Error('thinking must be boolean; Cline/Pi support off only, Codex uses effort')
  }
  const channelId = a.channelId ?? (input.source?.startsWith('channel:') ? input.source.slice(8) : undefined)
  if (channelId !== undefined && (typeof channelId !== 'string' || !channelId.trim())) throw Error('Use a valid publishing channel ID')
  const groupId = a.groupId
  if (a.requirePost !== undefined && (typeof a.requirePost !== 'boolean' || (a.requirePost && !groupId))) {
    throw Error('requirePost needs a group destination and a boolean value')
  }
  if (groupId !== undefined && (typeof groupId !== 'string' || !groupId.trim() || channelId)) throw Error('Choose one publishing destination')
  const rule = validateRule(input.rule)
  if (rule.kind === 'event') {
    if (rule.channelId) rule.channelId = canonicalChannelId(rule.channelId)
    if (rule.channelIds?.length) rule.channelIds = [...new Set(rule.channelIds.map((id) => canonicalChannelId(id)))]
    if (rule.branches?.length) {
      rule.branches = rule.branches.map((branch) =>
        branch.channelIds?.length ? { ...branch, channelIds: [...new Set(branch.channelIds.map((id) => canonicalChannelId(id)))] } : branch,
      )
    }
  }
  if (
    rule.kind === 'event' &&
    rule.event === 'message.received' &&
    rule.conversation?.startsWith('employee:') &&
    chatCatalog().groups.some((g) => g.id === rule.conversation!.slice(9) && g.bot)
  ) {
    rule.conversation = 'group:' + rule.conversation.slice(9)
  }
  if (card) {
    const planner = requestContext().principal
    validateScheduleChannels(card.id, scheduleScope({ channelId }, rule), planner)
    validateEventAccess(card.id, rule, planner)
    if (groupId) groupDestination(groupId, card.id, planner)
  }
  if (groupId && rule.kind === 'event' && rule.conversation === 'group:' + groupId) {
    throw Error('A group report cannot listen to its own destination')
  }
  const action: ScheduledAction = {
    ...(channelId ? { channelId } : {}),
    ...(groupId ? { groupId } : {}),
    ...(a.requirePost ? { requirePost: true } : {}),
    type: 'agent',
    employeeId: card?.id ?? a.employeeId,
    engine: card?.engine ?? a.engine,
    prompt: a.prompt,
    model: a.model,
    effort: a.effort,
    thinking: a.thinking,
  }
  const timeoutSeconds = input.timeoutSeconds ?? 1800, graceSeconds = input.graceSeconds ?? defaultGraceSeconds(rule)
  if (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 1 || timeoutSeconds > 86400) throw new Error('timeoutSeconds must be 1..86400')
  if (!Number.isInteger(graceSeconds) || graceSeconds < 1 || graceSeconds > 86400) throw new Error('graceSeconds must be 1..86400')
  if (input.enabled !== undefined && typeof input.enabled !== 'boolean') throw new Error('enabled must be boolean')
  if (input.source !== undefined && (typeof input.source !== 'string' || !input.source.trim())) throw new Error('source must be a namespace string')
  if (input.maxOccurrences != null && (!Number.isInteger(input.maxOccurrences) || input.maxOccurrences < 1 || input.maxOccurrences > 1000000)) {
    throw Error('maxOccurrences must be 1..1000000 or null')
  }
  const plan = input.plan
  if (plan !== undefined) {
    if (!plan || typeof plan !== 'object' || Array.isArray(plan) || Object.keys(plan).some((key) => !['priority', 'tags', 'notes', 'durationMinutes'].includes(key))) {
      throw Error('Invalid Plan metadata')
    }
    if (plan.priority !== undefined && !PLAN_PRIORITIES.includes(plan.priority)) throw Error('Invalid priority')
    if (plan.tags !== undefined && (!Array.isArray(plan.tags) || plan.tags.length > 20 || plan.tags.some((tag) => typeof tag !== 'string' || !tag.trim() || tag.length > 40))) {
      throw Error('Tags must contain at most 20 names of 1–40 characters')
    }
    if (plan.durationMinutes !== undefined && (!Number.isInteger(plan.durationMinutes) || plan.durationMinutes < 1 || plan.durationMinutes > 43200)) {
      throw Error('Planned duration must be 1–43200 minutes')
    }
    if (plan.notes !== undefined && (typeof plan.notes !== 'string' || plan.notes.length > 16000)) throw Error('Notes must be at most 16000 characters')
  }
  return {
    plan: plan
      ? {
          priority: plan.priority ?? 'normal',
          tags: [...new Set((plan.tags ?? []).map((tag) => tag.trim()))],
          notes: plan.notes ?? '',
          ...(plan.durationMinutes === undefined ? {} : { durationMinutes: plan.durationMinutes }),
        }
      : undefined,
    maxOccurrences: input.maxOccurrences ?? undefined,
    name: input.name.trim(),
    action,
    rule,
    window: validateWindow(input.window),
    until: input.until ? instant(input.until) : undefined,
    timeoutSeconds,
    graceSeconds,
    enabled: input.enabled ?? true,
    source: input.source,
  }
}

export function mergeSchedulePatch(item: ScheduledJob, patch: Record<string, any>) {
  let mergedAction = item.action
  if (patch.action && typeof patch.action === 'object' && !Array.isArray(patch.action)) {
    const employeeChanged = patch.action.employeeId !== undefined && patch.action.employeeId !== item.action.employeeId
    mergedAction = {
      ...item.action,
      ...(employeeChanged && patch.action.engine === undefined ? { engine: undefined as unknown as ScheduledAction['engine'] } : {}),
      ...patch.action,
    }
  }
  let mergedRule = item.rule
  if (patch.rule && typeof patch.rule === 'object' && !Array.isArray(patch.rule)) {
    const sameKind = !patch.rule.kind || patch.rule.kind === item.rule.kind
    const sameEvent = item.rule.kind !== 'event' || !patch.rule.event || patch.rule.event === item.rule.event
    mergedRule = sameKind && sameEvent ? { ...item.rule, ...patch.rule } : patch.rule
  }
  const mergedPlan =
    patch.plan !== undefined
      ? patch.plan && typeof patch.plan === 'object' && !Array.isArray(patch.plan) && item.plan
        ? { ...item.plan, ...patch.plan }
        : patch.plan
      : item.plan
  const mergedWindow =
    patch.window !== undefined
      ? patch.window && typeof patch.window === 'object' && !Array.isArray(patch.window) && item.window
        ? { ...item.window, ...patch.window }
        : patch.window
      : item.window
  return {
    ...item,
    ...patch,
    action: mergedAction,
    rule: mergedRule,
    plan: mergedPlan,
    window: mergedWindow,
    graceSeconds: patch.graceSeconds !== undefined ? patch.graceSeconds : item.graceExplicit ? item.graceSeconds : (undefined as unknown as number),
  }
}

// Resolve relative times and self at the authenticated Core boundary.
export function normalizeInput(input: Record<string, any>, partial = false): Record<string, any> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw Error('Provide a schedule object')
  for (const key of Object.keys(input)) if (!Object.hasOwn(SCHEDULE_SPEC_SCHEMA.properties, key)) throw Error('Unknown schedule field: ' + key)
  const value = { ...input }
  if (value.action) {
    if (typeof value.action !== 'object' || Array.isArray(value.action)) throw Error('Invalid scheduled action')
    for (const key of Object.keys(value.action)) {
      if (!Object.hasOwn(SCHEDULE_SPEC_SCHEMA.properties.action.properties, key)) throw Error('Unknown action field: ' + key)
    }
    value.action = { ...value.action }
    if (value.action.employeeId === 'self') {
      const principal = requestContext().principal
      if (principal.kind !== 'agent') throw Error('self requires an authenticated employee; the user must specify an employee ID')
      value.action.employeeId = principal.employeeId
    }
  }
  if (value.afterSeconds !== undefined) {
    if (value.rule !== undefined) throw Error('Choose rule or afterSeconds, not both')
    if (!Number.isInteger(value.afterSeconds) || value.afterSeconds < 1 || value.afterSeconds > 31536000) throw Error('afterSeconds must be 1..31536000')
    value.rule = { kind: 'once', at: new Date(Date.now() + value.afterSeconds * 1000).toISOString() }
    delete value.afterSeconds
  }
  if (value.rule?.kind === 'interval' && value.rule.anchor === undefined && Number.isInteger(value.rule.everySeconds)) {
    value.rule = { ...value.rule, anchor: new Date(Date.now() + value.rule.everySeconds * 1000).toISOString() }
  }
  if (!partial && !value.rule) throw Error('Provide rule or afterSeconds')
  return value
}

export function decorateScheduledRunPrompt(run: ScheduleRun): void {
  if (run.action.channelId) {
    run.action.prompt +=
      '\n\nCore Plan publishing destination: ' +
      JSON.stringify(run.action.channelId) +
      '. Publish the completed report explicitly with channel.publish as yourself; use externalId ' +
      JSON.stringify(run.id) +
      ' and publishedAt ' +
      Date.parse(run.startedAt) +
      ' (Unix milliseconds). Preserve those values on retries. Use channel.media-put for optional images. Private replies are not automatically published.'
  }
  if (run.action.groupId) {
    const targetKind = catalogReadOnly().groups.find((g) => g.id === run.action.groupId)?.kind
    let crossHostUploadHint = ''
    try {
      const ws = workspaceForMember('group:' + run.action.groupId, run.action.employeeId, false)
      if (!ws.nativeAccess) {
        crossHostUploadHint =
          '（当前你的工作空间与目标群组/频道存储位于不同宿主；如需附带本地生成的文件或图片，请先用 conversation.upload 将文件上传至 conversation=' +
          JSON.stringify('group:' + run.action.groupId) +
          '，等待 conversation.upload-status 完成后，将返回的 @workspace/... publishedPath 传入 chat.post 的 files/images 字段。）'
      }
    } catch {}
    if (run.action.requirePost) {
      run.action.prompt +=
        '\n\n本轮须按任务指示使用发布工具向 ' +
        run.action.groupId +
        ' 显式发稿。完整 clientMessageId 为 ' +
        JSON.stringify('schedule:' + run.id) +
        '。只认本人在指定会话的同键回执。最终回答留在工作区，系统不会自动转发。'
    } else if (targetKind === 'channel') {
      run.action.prompt +=
        '\n\n本次定时汇报的频道 ID 是 ' +
        JSON.stringify(run.action.groupId) +
        '。定时汇报请直接发在所属频道里，不用私聊发我。正文作为最终回复交付，Core 会用你的员工身份同步到频道。需要一起发布附件时，请将报告和附件用 chat.post 发到这个频道，固定 clientMessageId 为 ' +
        JSON.stringify('schedule:' + run.id) +
        '；请用同一个键恢复或查询这次发布。' +
        crossHostUploadHint +
        '完成后在最终回复中如实描述交付状态。'
    } else {
      run.action.prompt +=
        '\n\n本次报告的群组 ID 是 ' +
        JSON.stringify(run.action.groupId) +
        '。正文作为最终回复交付，Core 会用你的员工身份同步进群。需要一起发布附件时，请将报告和附件用 chat.post 发到这个群，固定 clientMessageId 为 ' +
        JSON.stringify('schedule:' + run.id) +
        '；请用同一个键恢复或查询这次发布。' +
        crossHostUploadHint +
        '完成后在最终回复中如实描述交付状态。'
    }
  }
}

export function canReadScheduleEvent(event: ScheduleEvent, principal: PrincipalRef): boolean {
  if (!event.channelId) return true
  return event.sourceId ? channelSourceLevel(event.channelId, event.sourceId, principal) !== 'none' : canReadChannel(event.channelId, principal)
}

function sanitizeEventForPrincipal(ev: ScheduleEvent, principal: PrincipalRef): ScheduleEvent {
  if (canReadScheduleEvent(ev, principal)) return ev
  const { data: _, authorName: __, sourceId: ___, platform: ____, ...rest } = ev
  return rest
}

export function projectJobForCaller(item: ScheduledJob, principal: PrincipalRef): ScheduledJob {
  if (!item.pendingEvents?.length || principal.kind === 'operator') return item
  return item.pendingEvents.some((ev) => !canReadScheduleEvent(ev, principal))
    ? { ...item, pendingEvents: item.pendingEvents.map((ev) => sanitizeEventForPrincipal(ev, principal)) }
    : item
}

export function projectRunForCaller(run: ScheduleRun, principal: PrincipalRef): ScheduleRun {
  if (principal.kind === 'operator') return run
  const events = run.events ?? (run.event ? [run.event] : [])
  if (!events.some((ev) => !canReadScheduleEvent(ev, principal))) return run
  const sanitizedEvents = run.events?.map((ev) => sanitizeEventForPrincipal(ev, principal))
  const sanitizedEvent = run.event ? sanitizeEventForPrincipal(run.event, principal) : undefined
  const { triggerSummary: _, ...rest } = run
  return { ...rest, ...(sanitizedEvent ? { event: sanitizedEvent } : {}), ...(sanitizedEvents ? { events: sanitizedEvents } : {}) }
}

export function grantEphemeralAccessForDrainedNews(employeeId: string, events: ScheduleEvent[], planner: PrincipalRef): void {
  const target = { kind: 'agent' as const, employeeId }
  for (const ev of events) {
    if (!ev.channelId || !ev.id?.startsWith('np_') || !canReadScheduleEvent(ev, target) || !canReadScheduleEvent(ev, planner)) continue
    try {
      const row = liveChannelPost(ev.id)
      if (canonicalChannelId(String(row.channel_id)) !== canonicalChannelId(ev.channelId)) continue
      if (channelSourceLevel(row.channel_id, row.source_id, target) === 'none' || channelSourceLevel(row.channel_id, row.source_id, planner) === 'none') continue
      grantEphemeralChannelEntryAccess({ channelId: ev.channelId, entryId: ev.id, grantees: [employeeId], snapshot: projectChannelPost(row) })
    } catch {
      /* Post may have expired/deleted while waiting in buffer; skip ephemeral grant cleanly. */
    }
  }
}

export function buildScheduleSchemaResponse(nowIso: string) {
  return {
    version: 1,
    inputSchema: SCHEDULE_SPEC_SCHEMA,
    hostTimezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    now: nowIso,
    selfScheduling:
      'Every role manages its assigned tasks regardless of creator. Manager manages Employees; Governor manages Employees and Managers. Secretary manages all legal targets, including peer Secretaries. Other peers/superiors remain forbidden.',
    relativeTime: 'afterSeconds is resolved by Core once; use clientRequestId for retry-safe creation',
    maxOccurrences: 'Optional limit on scheduled occurrences including skips; manual runs do not consume it',
    action: {
      type: 'agent',
      employeeId: 'required saved employee ID',
      engine: 'inferred on create, pinned afterwards',
      prompt: 'required instruction; shell/CLI commands are performed by this employee',
      model: 'optional engine model ID',
      effort: ['none', 'low', 'medium', 'high', 'xhigh', 'max'],
      thinking: 'optional boolean, Claude only',
    },
    rule: {
      once: { at: 'ISO timestamp with offset' },
      interval: { everySeconds: 'integer 1..31536000', anchor: 'ISO timestamp with offset' },
      weekly: { time: 'HH:mm', days: '1=Monday..7=Sunday; all days means daily', timezone: 'IANA zone' },
      monthly: { time: 'HH:mm', day: '1..31 or last; missing dates skip that month', timezone: 'IANA zone' },
      event: {
        event: 'signal, channel.posted, news.arrived, message.received, session.completed, monitor.output or monitor.exited',
        conversation: 'required for message.received',
        employeeId: 'required for session.completed',
        monitorId: 'required for monitor.*',
        channelId: 'required only for channel.posted',
        newsArrived:
          'supports global/multi-channel/platform/source/author/keyword/media/link filters, minCount (1..500), countBy (total|channel|platform|source), maxWaitSeconds, dedupeBy (post|title), and composable branches with matchMode (any|all|pool)',
        cooldownSeconds: '0..86400; default 60; nextAt is null while waiting; use schedule.trigger only for signal',
      },
    },
    window: { start: 'HH:mm inclusive', end: 'HH:mm exclusive; may cross midnight', days: 'optional weekdays of window start', timezone: 'IANA zone' },
    defaults: { timeoutSeconds: 1800, graceSeconds: 60, calendarGraceSeconds: 43200, enabled: true },
    source: 'optional plugin/caller namespace',
    until: 'optional exclusive ISO end time',
    policies: {
      busy: 'defer within graceSeconds, skip if still busy past grace; never interrupt manual work',
      late: 'skip outside grace; never replay a backlog',
      restart: 'interrupted runs are not replayed',
      manual: 'run ignores calendar/window, keeps timeout',
      window: 'scheduled turns stop when their window or until ends',
      permission: 'inherits employee permissionMode; never escalated',
      overrides: 'temporary model/effort/thinking, original preferences restored',
    },
    commands: ['status', 'list', 'get', 'create', 'update', 'pause', 'resume', 'delete', 'preview', 'run', 'history', 'cancel', 'trigger'],
    documentation: 'SCHEDULER.md',
  }
}

export function scheduleDelegation(action: ScheduledAction, rule: ScheduleSpec['rule']) {
  const employeeId = action.employeeId, scope = scheduleScope(action, rule), context = requestContext()
  if (context.principal.kind === 'agent' && context.principal.employeeId === employeeId) {
    authorize('schedule.create', {}, employeeId, context)
    return { requestedBy: context.principal, requestId: context.requestId, credentialHash: context.credentialHash, selfSchedule: true as const, schedule: scope }
  }
  return { ...delegationFor(employeeId), schedule: scope }
}

export function projectRestoredNotebookSchedule(snapshot: ScheduledJob): ScheduledJob {
  const restored = structuredClone(snapshot)
  const employeeExists = readStoreReadOnly().sessions.some((card) => card.id === restored.action.employeeId && !card.deleting)
  if (!employeeExists) {
    restored.enabled = false; restored.nextAt = null; restored.disabledReason = 'employee_removed'
    return restored
  }
  try {
    const delegation = scheduleDelegation(restored.action, restored.rule)
    validateDelegation(delegation, restored.action.employeeId)
    restored.delegation = delegation; restored.disabledReason = undefined
    if (restored.enabled) {
      if (restored.rule.kind === 'event') {
        if ((restored.until && Date.parse(restored.until) <= Date.now()) || (restored.maxOccurrences && (restored.occurrences ?? 0) >= restored.maxOccurrences)) restored.enabled = false
        restored.nextAt = null
      } else {
        const next = nextOccurrence(restored, Date.now())
        if (!next || (restored.maxOccurrences && (restored.occurrences ?? 0) >= restored.maxOccurrences)) { restored.enabled = false; restored.nextAt = null }
        else restored.nextAt = next
      }
    } else restored.nextAt = null
  } catch {
    restored.enabled = false; restored.nextAt = null; restored.disabledReason = 'authorization_revoked'
  }
  return restored
}
