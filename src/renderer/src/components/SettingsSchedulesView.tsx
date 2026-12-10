import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ChannelView } from '../../../shared/channels'
import { isBotChannel, type ChatGroupView } from '../../../shared/chat-groups'
import { formatHostLabel, resolveEmployeeHost } from '../../../shared/employee-host'
import type { ScheduleRule, ScheduleRun, ScheduledJob } from '../../../shared/scheduler'
import type { Engine, Store } from '../../../shared/types'
import { api } from '../api'
import { interfaceLanguage, translate as uiText, useI18n } from '../i18n'
import { AppSelect } from './AppSelect'
import { EmployeePortrait } from './EmployeePortrait'
import { Icon } from './Icon'
import { EmployeeHostBadge } from './StorageHostBadge'
import { useCloudHosts } from './useCloudHosts'
import '../styles/settings-schedules.css'

type StatusFilter = 'all' | 'active' | 'paused'
type EventScheduleRule = Extract<ScheduleRule, { kind: 'event' }>

type EditorDraft = {
  id?: string
  revision?: number
  name: string
  employeeId: string
  engine: Engine
  model: string
  effort: 'low' | 'medium' | 'high' | 'xhigh' | 'max'
  destination: string // '' = direct | 'group:<id>' | 'channel:<id>'
  ruleKind: 'weekly' | 'monthly' | 'interval' | 'once' | 'event'
  time: string
  days: number[]
  monthlyDay: number | 'last'
  timezone: string
  everyMinutes: number
  onceAt: string
  eventRule?: EventScheduleRule
  timeoutSeconds: number
  enabled: boolean
  prompt: string
}

const WEEKDAY_EN = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']
const WEEKDAY_ZH = ['周一', '周二', '周三', '周四', '周五', '周六', '周日']
const EFFORT_OPTIONS: Array<'low' | 'medium' | 'high' | 'xhigh' | 'max'> = ['low', 'medium', 'high', 'xhigh', 'max']
const COMMON_TIMEZONES = [
  'Asia/Shanghai',
  'Asia/Tokyo',
  'Asia/Singapore',
  'Asia/Hong_Kong',
  'Asia/Seoul',
  'America/Los_Angeles',
  'America/New_York',
  'America/Chicago',
  'Europe/London',
  'Europe/Berlin',
  'Europe/Paris',
  'Australia/Sydney',
  'UTC',
]

function tr(en: string, zh: string): string {
  return interfaceLanguage() === 'zh-CN' ? zh : en
}

function defaultLocalTimezone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai'
  } catch {
    return 'Asia/Shanghai'
  }
}

function formatLocalDateTimeInput(date: Date): string {
  const safe = Number.isNaN(date.getTime()) ? new Date(Date.now() + 3600000) : date
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${safe.getFullYear()}-${pad(safe.getMonth() + 1)}-${pad(safe.getDate())}T${pad(safe.getHours())}:${pad(safe.getMinutes())}`
}

function effortLabel(effort: 'low' | 'medium' | 'high' | 'xhigh' | 'max' | string | undefined): string {
  switch (effort) {
    case 'low': return uiText('Low') === 'Low' ? tr('Low', '低') : uiText('Low')
    case 'medium': return uiText('Medium') === 'Medium' ? tr('Medium', '中') : uiText('Medium')
    case 'high': return uiText('High') === 'High' ? tr('High', '高') : uiText('High')
    case 'xhigh': return uiText('Extra high') === 'Extra high' ? tr('Extra high', '极高') : uiText('Extra high')
    case 'max': return uiText('Max') === 'Max' ? tr('Max', '最高') : uiText('Max')
    default: return effort ?? ''
  }
}

function formatRuleBadge(rule: ScheduleRule): string {
  if (rule.kind === 'weekly') {
    const days = [...new Set(rule.days)].sort((a, b) => a - b)
    if (days.length === 7) return tr(`Daily ${rule.time}`, `每天 ${rule.time}`)
    if (days.length === 5 && days[0] === 1 && days[4] === 5) return tr(`Weekdays ${rule.time}`, `工作日 ${rule.time}`)
    const labels = interfaceLanguage() === 'zh-CN' ? WEEKDAY_ZH : WEEKDAY_EN
    const dayStr = days.map((d) => labels[d - 1] ?? String(d)).join('·')
    return `${dayStr} ${rule.time}`
  }
  if (rule.kind === 'monthly') {
    const dayStr = rule.day === 'last' ? tr('Last day', '月末') : tr(`Day ${rule.day}`, `每月 ${rule.day} 日`)
    return `${dayStr} ${rule.time}`
  }
  if (rule.kind === 'interval') {
    const mins = Math.round(rule.everySeconds / 60)
    if (rule.everySeconds < 60) return tr(`Every ${rule.everySeconds}s`, `每 ${rule.everySeconds} 秒`)
    if (mins < 60) return tr(`Every ${mins}m`, `每 ${mins} 分钟`)
    const hrs = +(mins / 60).toFixed(1)
    return tr(`Every ${hrs}h`, `每 ${hrs} 小时`)
  }
  if (rule.kind === 'once') {
    const dt = new Date(rule.at)
    if (Number.isNaN(dt.getTime())) return tr('One-time', '单次')
    return tr('Once · ', '单次 · ') + dt.toLocaleString(interfaceLanguage() === 'zh-CN' ? 'zh-CN' : 'en-US', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false })
  }
  return tr(`Event · ${rule.event}`, `事件 · ${rule.event}`)
}

function formatNextAt(iso: string | null | undefined): string {
  if (!iso) return tr('Paused', '已暂停')
  const target = Date.parse(iso)
  if (!Number.isFinite(target)) return '—'
  const diffMs = target - Date.now()
  const dt = new Date(target)
  const clock = dt.toLocaleTimeString(interfaceLanguage() === 'zh-CN' ? 'zh-CN' : 'en-US', { hour: '2-digit', minute: '2-digit', hour12: false })
  const now = new Date()
  const sameDay = dt.toDateString() === now.toDateString()
  const tomorrow = new Date(now.getTime() + 86400000).toDateString() === dt.toDateString()
  const dayPrefix = sameDay ? tr('Today ', '今天 ') : tomorrow ? tr('Tomorrow ', '明天 ') : dt.toLocaleDateString(interfaceLanguage() === 'zh-CN' ? 'zh-CN' : 'en-US', { month: 'short', day: 'numeric' }) + ' '
  if (diffMs <= 0) return dayPrefix + clock
  const mins = Math.round(diffMs / 60000)
  if (mins < 60) return `${dayPrefix}${clock} · ${tr(`in ${mins}m`, `${mins}分钟后`)}`
  const hrs = Math.floor(mins / 60)
  const remM = mins % 60
  if (hrs < 24) return `${dayPrefix}${clock} · ${tr(`in ${hrs}h ${remM}m`, `${hrs}小时${remM ? remM + '分' : ''}后`)}`
  return dayPrefix + clock
}

function formatShortClock(iso: string | null | undefined): string {
  if (!iso) return '—'
  const dt = new Date(iso)
  if (Number.isNaN(dt.getTime())) return '—'
  const now = new Date()
  const sameDay = dt.toDateString() === now.toDateString()
  const clock = dt.toLocaleTimeString(interfaceLanguage() === 'zh-CN' ? 'zh-CN' : 'en-US', { hour: '2-digit', minute: '2-digit', hour12: false })
  return sameDay ? `${tr('Today', '今天')} ${clock}` : `${dt.getMonth() + 1}/${dt.getDate()} ${clock}`
}

function formatRunDuration(run: ScheduleRun): string {
  if (!run.finishedAt) return tr('Running…', '执行中…')
  const ms = Date.parse(run.finishedAt) - Date.parse(run.startedAt)
  if (!Number.isFinite(ms) || ms < 0) return '—'
  if (ms < 1000) return `${ms}ms`
  const sec = Math.round(ms / 1000)
  if (sec < 60) return `${sec}s`
  return `${Math.floor(sec / 60)}m ${sec % 60}s`
}

function runStatusLabel(status: ScheduleRun['status']): string {
  switch (status) {
    case 'succeeded': return tr('Succeeded', '成功')
    case 'running': return tr('Running', '运行中')
    case 'failed': return tr('Failed', '失败')
    case 'skipped': return tr('Skipped', '跳过')
    case 'cancelled': return tr('Cancelled', '已取消')
    case 'timed_out': return tr('Timed out', '超时')
    case 'interrupted': return tr('Interrupted', '中断')
    default: return status
  }
}

export function SettingsSchedulesView({
  store,
  keepBackgroundTasksRunning: keepBgProp,
  onToggleBackgroundTasks,
}: {
  store: Store
  keepBackgroundTasksRunning?: boolean
  onToggleBackgroundTasks?: (enabled: boolean) => void
}) {
  useI18n()
  const isZh = interfaceLanguage() === 'zh-CN'
  const { hostById } = useCloudHosts(true)
  const isMacDesktop = api.platform === 'macos'
  const quitShortcut = isMacDesktop ? '⌘Q' : 'Ctrl+Q'
  const fullQuitShortcut = isMacDesktop ? '⌥⌘Q' : 'Alt+Ctrl+Q'
  const resolvedKeepBg = keepBgProp ?? store.preferences?.keepBackgroundTasksRunning ?? true
  const [optimisticKeepBg, setOptimisticKeepBg] = useState<boolean | null>(null)
  const keepBg = optimisticKeepBg ?? resolvedKeepBg
  useEffect(() => {
    setOptimisticKeepBg(null)
  }, [resolvedKeepBg])
  const handleToggleKeepBg = async (next: boolean) => {
    setOptimisticKeepBg(next)
    if (onToggleBackgroundTasks) {
      onToggleBackgroundTasks(next)
      return
    }
    try {
      await api.call('settings.set', { keepBackgroundTasksRunning: next })
    } catch (cause) {
      setOptimisticKeepBg(null)
      setError((cause as Error).message)
    }
  }
  const [jobs, setJobs] = useState<ScheduledJob[]>([])
  const [groups, setGroups] = useState<ChatGroupView[]>([])
  const [newsChannels, setNewsChannels] = useState<ChannelView[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all')
  const [query, setQuery] = useState('')
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [runs, setRuns] = useState<ScheduleRun[]>([])
  const [runsLoading, setRunsLoading] = useState(false)
  const [promptExpanded, setPromptExpanded] = useState(false)
  const [promptOverflow, setPromptOverflow] = useState(false)
  const promptBodyRef = useRef<HTMLPreElement | null>(null)
  const [copiedPrompt, setCopiedPrompt] = useState(false)
  const [busyJobId, setBusyJobId] = useState<string | null>(null)
  const [confirmAction, setConfirmAction] = useState<'run' | 'delete' | null>(null)
  const [editor, setEditor] = useState<EditorDraft | null>(null)
  const [savingEditor, setSavingEditor] = useState(false)

  const employees = useMemo(() => store.sessions.filter((s) => !s.deleting), [store.sessions])
  const employeesById = useMemo(() => new Map(employees.map((e) => [e.id, e])), [employees])
  const groupsById = useMemo(() => new Map(groups.map((g) => [g.id, g])), [groups])
  const newsById = useMemo(() => new Map(newsChannels.map((c) => [c.id, c])), [newsChannels])

  const loadAll = useCallback(async (silent = false) => {
    if (!silent) setLoading(true)
    try {
      const [schedRes, groupRes, chanRes] = await Promise.all([
        api.call<{ jobs?: ScheduledJob[] } | ScheduledJob[]>('schedule.list'),
        api.call<ChatGroupView[]>('chat.list').catch(() => [] as ChatGroupView[]),
        api.call<ChannelView[]>('channel.list').catch(() => [] as ChannelView[]),
      ])
      const list = Array.isArray(schedRes) ? schedRes : (schedRes?.jobs ?? [])
      setJobs(list)
      setGroups(Array.isArray(groupRes) ? groupRes.filter((g) => !g.bot) : [])
      setNewsChannels(Array.isArray(chanRes) ? chanRes : [])
      setError('')
      setSelectedId((prev) => (prev && list.some((j) => j.id === prev) ? prev : list[0]?.id ?? null))
    } catch (cause) {
      setError((cause as Error).message)
    } finally {
      if (!silent) setLoading(false)
    }
  }, [])

  useEffect(() => {
    void loadAll()
    const off = api.onEvent((event) => {
      if (event.channel === 'schedule:changed' || event.channel === 'schedule:run') {
        void loadAll(true)
      }
    })
    return () => off()
  }, [loadAll])

  const selectedJob = useMemo(() => jobs.find((j) => j.id === selectedId) ?? null, [jobs, selectedId])

  const loadHistory = useCallback(async (jobId: string) => {
    setRunsLoading(true)
    try {
      const res = await api.call<{ runs?: ScheduleRun[] } | ScheduleRun[]>('schedule.history', { jobId, limit: 12 })
      const list = Array.isArray(res) ? res : (res?.runs ?? [])
      setRuns(list)
    } catch {
      setRuns([])
    } finally {
      setRunsLoading(false)
    }
  }, [])

  useEffect(() => {
    setConfirmAction(null)
    setPromptExpanded(false)
    setPromptOverflow(false)
    setCopiedPrompt(false)
    if (!selectedId) {
      setRuns([])
      return
    }
    void loadHistory(selectedId)
  }, [selectedId, loadHistory])

  useEffect(() => {
    const el = promptBodyRef.current
    if (!el) {
      setPromptOverflow(false)
      return
    }
    const measure = () => {
      if (promptExpanded) return
      setPromptOverflow(el.scrollHeight > el.clientHeight + 2)
    }
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    return () => observer.disconnect()
  }, [selectedJob?.id, selectedJob?.action.prompt, promptExpanded, editor])

  const resolveDestination = useCallback(
    (job: ScheduledJob): { key: string; title: string; kind: 'channel' | 'group' | 'news' | 'direct' } => {
      if (job.action.groupId) {
        const g = groupsById.get(job.action.groupId)
        if (g) {
          return {
            key: `group:${g.id}`,
            title: g.name,
            kind: isBotChannel(g) ? 'channel' : 'group',
          }
        }
        return { key: `group:${job.action.groupId}`, title: job.action.groupId, kind: 'group' }
      }
      if (job.action.channelId) {
        const ch = newsById.get(job.action.channelId)
        return { key: `channel:${job.action.channelId}`, title: ch?.name ?? job.action.channelId, kind: 'news' }
      }
      const emp = employeesById.get(job.action.employeeId)
      return { key: `direct:${job.action.employeeId}`, title: emp?.title ?? job.action.employeeId, kind: 'direct' }
    },
    [employeesById, groupsById, newsById],
  )

  const stats = useMemo(() => {
    const active = jobs.filter((j) => j.enabled)
    const paused = jobs.length - active.length
    const upcoming = active
      .filter((j) => j.nextAt && Number.isFinite(Date.parse(j.nextAt)))
      .sort((a, b) => Date.parse(a.nextAt!) - Date.parse(b.nextAt!))[0]
    return { total: jobs.length, active: active.length, paused, upcoming }
  }, [jobs])

  const filteredJobs = useMemo(() => {
    const q = query.trim().toLowerCase()
    return jobs.filter((job) => {
      if (statusFilter === 'active' && !job.enabled) return false
      if (statusFilter === 'paused' && job.enabled) return false
      if (!q) return true
      const emp = employeesById.get(job.action.employeeId)
      const dest = resolveDestination(job)
      const hay = [job.name, emp?.title, dest.title, job.action.engine, job.action.model, job.action.effort, job.action.prompt].filter(Boolean).join(' ').toLowerCase()
      return hay.includes(q)
    })
  }, [jobs, statusFilter, query, employeesById, resolveDestination])

  const groupedJobs = useMemo(() => {
    const map = new Map<string, { key: string; title: string; kind: 'channel' | 'group' | 'news' | 'direct'; jobs: ScheduledJob[] }>()
    for (const job of filteredJobs) {
      const dest = resolveDestination(job)
      let bucket = map.get(dest.key)
      if (!bucket) {
        bucket = { ...dest, jobs: [] }
        map.set(dest.key, bucket)
      }
      bucket.jobs.push(job)
    }
    for (const bucket of map.values()) {
      bucket.jobs.sort((a, b) => {
        if (a.enabled !== b.enabled) return a.enabled ? -1 : 1
        const ta = a.rule.kind === 'weekly' || a.rule.kind === 'monthly' ? a.rule.time : (a.nextAt ?? 'z')
        const tb = b.rule.kind === 'weekly' || b.rule.kind === 'monthly' ? b.rule.time : (b.nextAt ?? 'z')
        return ta.localeCompare(tb) || a.name.localeCompare(b.name)
      })
    }
    const orderRank = (k: string) => (k === 'channel' ? 0 : k === 'group' ? 1 : k === 'news' ? 2 : 3)
    return [...map.values()].sort((a, b) => orderRank(a.kind) - orderRank(b.kind) || a.title.localeCompare(b.title))
  }, [filteredJobs, resolveDestination])

  const toggleEnabled = async (job: ScheduledJob) => {
    setBusyJobId(job.id)
    setError('')
    try {
      await api.call(job.enabled ? 'schedule.pause' : 'schedule.resume', {
        id: job.id,
        ...(job.revision !== undefined ? { expectedRevision: job.revision } : {}),
      })
      await loadAll(true)
    } catch (cause) {
      setError((cause as Error).message)
    } finally {
      setBusyJobId(null)
    }
  }

  const runJobNow = async (job: ScheduledJob) => {
    setBusyJobId(job.id)
    setError('')
    setConfirmAction(null)
    try {
      await api.call('schedule.run', { id: job.id })
      await loadAll(true)
      await loadHistory(job.id)
    } catch (cause) {
      setError((cause as Error).message)
    } finally {
      setBusyJobId(null)
    }
  }

  const deleteJob = async (job: ScheduledJob) => {
    setBusyJobId(job.id)
    setError('')
    setConfirmAction(null)
    try {
      await api.call('schedule.delete', {
        id: job.id,
        ...(job.revision !== undefined ? { expectedRevision: job.revision } : {}),
      })
      await loadAll(true)
    } catch (cause) {
      setError((cause as Error).message)
    } finally {
      setBusyJobId(null)
    }
  }

  const openNewEditor = () => {
    const firstEmp = employees[0]
    const defaultOnce = formatLocalDateTimeInput(new Date(Date.now() + 3600000))
    setConfirmAction(null)
    setEditor({
      name: '',
      employeeId: firstEmp?.id ?? '',
      engine: (firstEmp?.engine ?? 'claude') as Engine,
      model: firstEmp?.model ?? '',
      effort: (firstEmp?.effort as EditorDraft['effort']) ?? 'high',
      destination: groups[0] ? `group:${groups[0].id}` : '',
      ruleKind: 'weekly',
      time: '09:00',
      days: [1, 2, 3, 4, 5, 6, 7],
      monthlyDay: 1,
      timezone: defaultLocalTimezone(),
      everyMinutes: 60,
      onceAt: defaultOnce,
      timeoutSeconds: 1800,
      enabled: true,
      prompt: '',
    })
  }

  const openEditEditor = (job: ScheduledJob) => {
    const dest = job.action.groupId ? `group:${job.action.groupId}` : job.action.channelId ? `channel:${job.action.channelId}` : ''
    const rule = job.rule
    const fallbackTz = defaultLocalTimezone()
    setConfirmAction(null)
    setEditor({
      id: job.id,
      revision: job.revision,
      name: job.name,
      employeeId: job.action.employeeId,
      engine: job.action.engine,
      model: job.action.model ?? '',
      effort: job.action.effort ?? 'high',
      destination: dest,
      ruleKind: rule.kind,
      time: rule.kind === 'weekly' || rule.kind === 'monthly' ? rule.time : '09:00',
      days: rule.kind === 'weekly' ? [...rule.days] : [1, 2, 3, 4, 5, 6, 7],
      monthlyDay: rule.kind === 'monthly' ? rule.day : 1,
      timezone: rule.kind === 'weekly' || rule.kind === 'monthly' ? (rule.timezone || fallbackTz) : fallbackTz,
      everyMinutes: rule.kind === 'interval' ? Math.max(1, Math.round(rule.everySeconds / 60)) : 60,
      onceAt: rule.kind === 'once' ? formatLocalDateTimeInput(new Date(rule.at)) : formatLocalDateTimeInput(new Date(Date.now() + 3600000)),
      eventRule: rule.kind === 'event' ? { ...rule } : undefined,
      timeoutSeconds: job.timeoutSeconds || 1800,
      enabled: job.enabled,
      prompt: job.action.prompt,
    })
  }

  const submitEditor = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!editor || savingEditor) return
    const name = editor.name.trim()
    const prompt = editor.prompt.trim()
    if (!name || !editor.employeeId || !prompt) {
      setError(tr('Name, employee, and prompt are required.', '请填写任务名称、执行员工与提示词。'))
      return
    }
    const tz = editor.timezone || defaultLocalTimezone()
    const rule: ScheduleRule =
      editor.ruleKind === 'interval'
        ? { kind: 'interval', everySeconds: Math.max(60, Math.round(editor.everyMinutes * 60)), anchor: new Date().toISOString() }
        : editor.ruleKind === 'once'
          ? { kind: 'once', at: new Date(editor.onceAt).toISOString() }
          : editor.ruleKind === 'monthly'
            ? { kind: 'monthly', time: editor.time || '09:00', day: editor.monthlyDay || 1, timezone: tz }
            : editor.ruleKind === 'event' && editor.eventRule
              ? editor.eventRule
              : { kind: 'weekly', time: editor.time || '09:00', days: editor.days.length ? editor.days : [1, 2, 3, 4, 5, 6, 7], timezone: tz }
    const action: Record<string, unknown> = {
      type: 'agent',
      employeeId: editor.employeeId,
      engine: editor.engine,
      prompt,
      ...(editor.model.trim() ? { model: editor.model.trim() } : {}),
      ...(editor.effort ? { effort: editor.effort } : {}),
      ...(editor.destination.startsWith('group:') ? { groupId: editor.destination.slice(6) } : {}),
      ...(editor.destination.startsWith('channel:') ? { channelId: editor.destination.slice(8) } : {}),
    }
    setSavingEditor(true)
    setError('')
    try {
      if (editor.id) {
        const updated = await api.call<ScheduledJob>('schedule.update', {
          id: editor.id,
          ...(editor.revision !== undefined ? { expectedRevision: editor.revision } : {}),
          patch: { name, enabled: editor.enabled, rule, timeoutSeconds: editor.timeoutSeconds, action },
        })
        setEditor(null)
        await loadAll(true)
        if (updated?.id) setSelectedId(updated.id)
      } else {
        const created = await api.call<ScheduledJob>('schedule.create', {
          clientRequestId: `ui-sched-${Date.now()}`,
          spec: { name, enabled: editor.enabled, rule, timeoutSeconds: editor.timeoutSeconds, action },
        })
        setEditor(null)
        await loadAll(true)
        if (created?.id) setSelectedId(created.id)
      }
    } catch (cause) {
      setError((cause as Error).message)
    } finally {
      setSavingEditor(false)
    }
  }

  const selectedEmp = selectedJob ? employeesById.get(selectedJob.action.employeeId) : undefined
  const selectedDest = selectedJob ? resolveDestination(selectedJob) : null
  const dayLabels = interfaceLanguage() === 'zh-CN' ? WEEKDAY_ZH : WEEKDAY_EN

  return (
    <div className="schedules-center" data-settings-schedules="true">
      {/* Top KPI Ribbon */}
      <div className="schedules-ribbon">
        <div className="schedules-kpi-group">
          <div className="schedules-kpi">
            <span>{tr('Total', '全部任务')}</span>
            <strong>{stats.total}</strong>
          </div>
          <div className="schedules-kpi is-active">
            <span className="schedules-kpi-dot is-active" aria-hidden="true" />
            <span>{tr('Active', '运行中')}</span>
            <strong>{stats.active}</strong>
          </div>
          {stats.paused > 0 && (
            <div className="schedules-kpi">
              <span className="schedules-kpi-dot is-paused" aria-hidden="true" />
              <span>{tr('Paused', '已暂停')}</span>
              <strong>{stats.paused}</strong>
            </div>
          )}
          {stats.upcoming && (
            <div className="schedules-kpi is-next" title={`${stats.upcoming.name} · ${formatNextAt(stats.upcoming.nextAt)}`}>
              <Icon name="clock" />
              <span>{tr('Next', '下一次')}</span>
              <strong>{formatShortClock(stats.upcoming.nextAt)} · {stats.upcoming.name}</strong>
            </div>
          )}
        </div>
        <div className="schedules-ribbon-actions">
          <button type="button" className="schedules-btn is-icon" title={tr('Refresh schedules', '刷新定时任务')} aria-label={tr('Refresh schedules', '刷新定时任务')} onClick={() => void loadAll()}>
            <Icon name="refresh" />
          </button>
          <button type="button" className="schedules-btn is-primary" data-schedule-new="true" onClick={openNewEditor}>
            <Icon name="add" />
            <span>{tr('New schedule', '新建定时任务')}</span>
          </button>
        </div>
      </div>

      {/* Background Persistence Guard Bar */}
      <label
        className={`schedules-bg-guard${keepBg ? ' is-enabled' : ' is-disabled'}`}
        data-schedules-background-bar="true"
      >
        <div className="schedules-bg-guard-copy">
          <div className="schedules-bg-guard-title-row">
            <span className={`schedules-kpi-dot${keepBg ? ' is-active' : ' is-paused'}`} aria-hidden="true" />
            <strong>
              {tr(
                `Keep background tasks running after ${quitShortcut}`,
                `退出后保留后台任务（${quitShortcut} 不中断）`,
              )}
            </strong>
            <span className={`schedules-bg-guard-pill${keepBg ? ' is-enabled' : ' is-disabled'}`}>
              {keepBg
                ? tr(isMacDesktop ? 'Menu bar & login guard active' : 'Background guard active', isMacDesktop ? '后台与开机守护已开启' : '后台守护已开启')
                : tr(`Stops on ${quitShortcut}`, `${quitShortcut} 将停止任务`)}
            </span>
          </div>
          <small id="schedules-bg-guard-help">
            {keepBg
              ? tr(
                  `Pressing ${quitShortcut} closes windows while scheduled and active tasks keep running in the menu bar${isMacDesktop ? ' and auto-resume at login' : ''}. Use "Quit Completely" (${fullQuitShortcut}) in the menu bar to stop everything.`,
                  `按 ${quitShortcut} 退出界面后转入顶部菜单栏静默运行，所有定时任务与进行中的工作照常执行${isMacDesktop ? '，开机自动恢复后台守护' : ''}；如需彻底停止，请在菜单栏点「彻底退出」或按 ${fullQuitShortcut}。`,
                )
              : tr(
                  `Turn this on so scheduled tasks keep running even after you press ${quitShortcut} to close the app.`,
                  `开启后，即使按 ${quitShortcut} 退出界面，定时任务也会在后台按时执行，不会中断。`,
                )}
          </small>
        </div>
        <input
          type="checkbox"
          role="switch"
          className="schedules-bg-switch"
          data-schedules-keep-background="true"
          aria-label={tr(
            `Keep background tasks running after ${quitShortcut}`,
            `退出后保留后台任务（${quitShortcut} 不中断）`,
          )}
          aria-describedby="schedules-bg-guard-help"
          checked={keepBg}
          onChange={(event) => void handleToggleKeepBg(event.target.checked)}
        />
      </label>

      {/* Filter & Search Toolbar */}
      <div className="schedules-toolbar">
        <div className="schedules-filter-pills" role="group" aria-label={tr('Filter schedules', '筛选定时任务')}>
          {([
            ['all', tr('All', '全部'), stats.total],
            ['active', tr('Active', '启用中'), stats.active],
            ['paused', tr('Paused', '已暂停'), stats.paused],
          ] as const).map(([key, label, count]) => (
            <button key={key} type="button" className={statusFilter === key ? 'is-active' : ''} onClick={() => setStatusFilter(key)}>
              <span>{label}</span>
              <small>{count}</small>
            </button>
          ))}
        </div>
        <div className="schedules-search-box">
          <Icon name="search" />
          <input
            type="search"
            value={query}
            placeholder={tr('Search task, channel, employee, or model…', '搜索任务名、频道、员工或模型…')}
            aria-label={tr('Search schedules', '搜索定时任务')}
            onChange={(e) => setQuery(e.target.value)}
          />
          {query && (
            <button type="button" className="schedules-search-clear" aria-label={tr('Clear search', '清空搜索')} onClick={() => setQuery('')}>
              <Icon name="close" />
            </button>
          )}
        </div>
      </div>

      {error && (
        <div className="schedules-error-banner" role="alert">
          <span>{error}</span>
          <button type="button" className="schedules-btn" onClick={() => setError('')}>{tr('Dismiss', '关闭')}</button>
        </div>
      )}

      {/* Split Master-Detail or Centered Empty State */}
      {!loading && jobs.length === 0 && !editor ? (
        <div
          className="schedules-empty-pane"
          data-schedules-empty="true"
          style={{
            flex: 1,
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            justifyContent: 'center',
            gap: 10,
            padding: '40px 24px',
            textAlign: 'center',
          }}
        >
          <Icon name="calendar" />
          <strong>{tr('No scheduled tasks yet', '暂无定时任务')}</strong>
          <span>
            {tr(
              'Create recurring briefings, opinion articles, or automations for your AI employees.',
              '为 AI 员工设置每日简报、观点撰稿或周期性后台任务。',
            )}
          </span>
          <button
            type="button"
            className="schedules-btn is-primary"
            data-schedule-empty-new="true"
            style={{ marginTop: 6 }}
            onClick={openNewEditor}
          >
            <Icon name="add" />
            <span>{tr('New schedule', '新建定时任务')}</span>
          </button>
        </div>
      ) : (
      <div className="schedules-split">
        {/* Left List Pane */}
        <div className="schedules-list-pane" role="list" aria-label={tr('Scheduled tasks', '定时重复任务列表')}>
          {loading && jobs.length === 0 ? (
            <div className="schedules-empty-pane">
              <Icon name="sync" />
              <span>{tr('Loading scheduled tasks…', '正在加载定时任务…')}</span>
            </div>
          ) : groupedJobs.length === 0 ? (
            <div className="schedules-empty-pane">
              <Icon name="calendar" />
              <strong>{query || statusFilter !== 'all' ? tr('No matching schedules', '没有符合条件的定时任务') : tr('No scheduled tasks yet', '暂无定时重复任务')}</strong>
              <span>{tr('Create recurring briefings, opinion articles, or automations for your AI employees.', '为 AI 员工设置每日简报、观点撰稿或周期性后台任务。')}</span>
            </div>
          ) : (
            groupedJobs.map((bucket) => (
              <section key={bucket.key} className="schedules-group-block">
                <header className="schedules-group-head">
                  <Icon name={bucket.kind === 'channel' ? 'megaphone' : bucket.kind === 'group' ? 'organization' : bucket.kind === 'news' ? 'broadcast' : 'person'} />
                  <span className="is-title">{bucket.title}</span>
                  <span className="schedules-group-kind">
                    {bucket.kind === 'channel' ? tr('Channel', '频道') : bucket.kind === 'group' ? tr('Group', '群组') : bucket.kind === 'news' ? tr('News', '新闻') : tr('Direct', '私聊')}
                  </span>
                  <span className="schedules-group-count">{bucket.jobs.length}</span>
                </header>
                <div className="schedules-card-list">
                  {bucket.jobs.map((job) => {
                    const emp = employeesById.get(job.action.employeeId)
                    const isSelected = !editor && selectedId === job.id
                    const isBusy = busyJobId === job.id
                    return (
                      <div
                        key={job.id}
                        role="listitem"
                        tabIndex={0}
                        data-schedule-id={job.id}
                        className={`schedule-row-card${isSelected ? ' is-selected' : ''}${!job.enabled ? ' is-paused' : ''}`}
                        onClick={() => {
                          setEditor(null)
                          setSelectedId(job.id)
                        }}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault()
                            setEditor(null)
                            setSelectedId(job.id)
                          }
                        }}
                      >
                        <div className="schedule-row-avatar">
                          {emp ? (
                            <EmployeePortrait employeeId={emp.id} avatar={emp.avatar} color={emp.color} />
                          ) : (
                            <Icon name="robot" />
                          )}
                          <span
                            className={`schedule-row-status-dot${!job.enabled ? (job.disabledReason ? ' is-warning' : ' is-paused') : ''}`}
                            aria-hidden="true"
                          />
                        </div>
                        <div className="schedule-row-main">
                          <div className="schedule-row-top">
                            <span className="schedule-row-title">{job.name}</span>
                            <span className="schedule-cadence-pill">{formatRuleBadge(job.rule)}</span>
                          </div>
                          <div className="schedule-row-sub">
                            <span>{emp?.title ?? job.action.employeeId}</span>
                            {emp && <EmployeeHostBadge employee={emp} hosts={hostById} size="xs" />}
                            <span className="schedule-model-chip">
                              {[job.action.engine, job.action.model, job.action.effort ? effortLabel(job.action.effort) : ''].filter(Boolean).join(' · ')}
                            </span>
                          </div>
                        </div>
                        <div className="schedule-row-right" onClick={(e) => e.stopPropagation()}>
                          <span className="schedule-next-label">{job.enabled ? formatShortClock(job.nextAt) : tr('Paused', '已暂停')}</span>
                          <input
                            type="checkbox"
                            role="switch"
                            className="schedule-switch"
                            aria-label={tr(`Toggle ${job.name}`, `开关 ${job.name}`)}
                            checked={job.enabled}
                            disabled={isBusy}
                            onChange={() => void toggleEnabled(job)}
                          />
                        </div>
                      </div>
                    )
                  })}
                </div>
              </section>
            ))
          )}
        </div>

        {/* Right Detail / Editor Pane */}
        <div className="schedules-detail-pane">
          {editor ? (
            <form className="schedule-editor-form" onSubmit={(e) => void submitEditor(e)}>
              <h3>{editor.id ? tr('Edit schedule', '编辑定时任务') : tr('New scheduled task', '新建定时任务')}</h3>
              <div className="schedule-form-grid">
                <label className="schedule-field is-full">
                  <span>{tr('Task name', '任务名称')}</span>
                  <input
                    type="text"
                    required
                    value={editor.name}
                    placeholder={tr('e.g. Daily Opinion Column · 16:00', '例如：每日观点文章 · 16:00')}
                    onChange={(e) => setEditor({ ...editor, name: e.target.value })}
                  />
                </label>

                <label className="schedule-field">
                  <span>{tr('Employee', '执行员工')}</span>
                  <AppSelect
                    aria-label={tr('Employee', '执行员工')}
                    value={editor.employeeId}
                    onChange={(e) => {
                      const emp = employeesById.get(e.target.value)
                      setEditor({
                        ...editor,
                        employeeId: e.target.value,
                        engine: (emp?.engine ?? editor.engine) as Engine,
                        model: emp?.model ?? editor.model,
                        effort: (emp?.effort as EditorDraft['effort']) ?? editor.effort,
                      })
                    }}
                  >
                    {employees.map((emp) => (
                      <option key={emp.id} value={emp.id}>
                        {emp.title} ({emp.engine} · {formatHostLabel(resolveEmployeeHost(emp, hostById), { isZh })})
                      </option>
                    ))}
                  </AppSelect>
                </label>

                <label className="schedule-field">
                  <span>{tr('Delivery target', '交付频道 / 群组')}</span>
                  <AppSelect
                    aria-label={tr('Delivery target', '交付频道 / 群组')}
                    value={editor.destination}
                    onChange={(e) => setEditor({ ...editor, destination: e.target.value })}
                  >
                    <option value="">{tr('Direct chat (private)', '员工私聊')}</option>
                    {groups.filter((g) => isBotChannel(g)).length > 0 && (
                      <optgroup label={tr('Bots Channels', 'Bots 频道')}>
                        {groups.filter((g) => isBotChannel(g)).map((g) => (
                          <option key={g.id} value={`group:${g.id}`}>{tr('Channel', '频道')} · {g.name}</option>
                        ))}
                      </optgroup>
                    )}
                    {groups.filter((g) => !isBotChannel(g)).length > 0 && (
                      <optgroup label={tr('Bots Groups', 'Bots 群组')}>
                        {groups.filter((g) => !isBotChannel(g)).map((g) => (
                          <option key={g.id} value={`group:${g.id}`}>{g.name}</option>
                        ))}
                      </optgroup>
                    )}
                  </AppSelect>
                </label>

                <label className="schedule-field">
                  <span>{tr('Model', '模型')}</span>
                  <input type="text" value={editor.model} placeholder="gemini-4-neon" onChange={(e) => setEditor({ ...editor, model: e.target.value })} />
                </label>

                <label className="schedule-field">
                  <span>{tr('Reasoning effort', '思考强度')}</span>
                  <AppSelect
                    aria-label={tr('Reasoning effort', '思考强度')}
                    value={editor.effort}
                    onChange={(e) => setEditor({ ...editor, effort: e.target.value as EditorDraft['effort'] })}
                  >
                    {EFFORT_OPTIONS.map((lvl) => (
                      <option key={lvl} value={lvl}>{effortLabel(lvl)}</option>
                    ))}
                  </AppSelect>
                </label>

                <label className="schedule-field">
                  <span>{tr('Frequency', '重复规则')}</span>
                  <AppSelect
                    aria-label={tr('Frequency', '重复规则')}
                    value={editor.ruleKind}
                    onChange={(e) => setEditor({ ...editor, ruleKind: e.target.value as EditorDraft['ruleKind'] })}
                  >
                    <option value="weekly">{tr('Daily / Weekly', '每天 / 每周固定时间')}</option>
                    <option value="monthly">{tr('Monthly', '每月固定日期')}</option>
                    <option value="interval">{tr('Fixed interval', '固定间隔重复')}</option>
                    <option value="once">{tr('One-time', '单次定时')}</option>
                    {editor.eventRule && (
                      <option value="event">{tr(`Event · ${editor.eventRule.event}`, `事件触发 · ${editor.eventRule.event}`)}</option>
                    )}
                  </AppSelect>
                </label>

                {(editor.ruleKind === 'weekly' || editor.ruleKind === 'monthly') && (
                  <label className="schedule-field">
                    <span>{tr('Time (HH:mm)', '执行时间')}</span>
                    <input type="time" value={editor.time} onChange={(e) => setEditor({ ...editor, time: e.target.value })} />
                  </label>
                )}

                {(editor.ruleKind === 'weekly' || editor.ruleKind === 'monthly' || editor.ruleKind === 'once') && (
                  <label className="schedule-field">
                    <span>{tr('Timezone', '时区')}</span>
                    <AppSelect
                      aria-label={tr('Timezone', '时区')}
                      value={editor.timezone}
                      onChange={(e) => setEditor({ ...editor, timezone: e.target.value })}
                    >
                      {Array.from(new Set([editor.timezone, defaultLocalTimezone(), ...COMMON_TIMEZONES].filter(Boolean))).map((tz) => (
                        <option key={tz} value={tz}>{tz}</option>
                      ))}
                    </AppSelect>
                  </label>
                )}

                {editor.ruleKind === 'weekly' && (
                  <div className="schedule-field is-full">
                    <span>{tr('Days of week', '重复日期')}</span>
                    <div className="schedule-days-row">
                      {[1, 2, 3, 4, 5, 6, 7].map((day) => {
                        const active = editor.days.includes(day)
                        return (
                          <button
                            key={day}
                            type="button"
                            className={active ? 'is-active' : ''}
                            onClick={() => {
                              const next = active ? editor.days.filter((d) => d !== day) : [...editor.days, day].sort((a, b) => a - b)
                              if (next.length) setEditor({ ...editor, days: next })
                            }}
                          >
                            {dayLabels[day - 1]}
                          </button>
                        )
                      })}
                    </div>
                  </div>
                )}

                {editor.ruleKind === 'monthly' && (
                  <label className="schedule-field">
                    <span>{tr('Day of month', '每月执行日')}</span>
                    <AppSelect
                      aria-label={tr('Day of month', '每月执行日')}
                      value={String(editor.monthlyDay)}
                      onChange={(e) => {
                        const val = e.target.value
                        setEditor({ ...editor, monthlyDay: val === 'last' ? 'last' : Math.min(31, Math.max(1, Number(val) || 1)) })
                      }}
                    >
                      {Array.from({ length: 31 }, (_, i) => i + 1).map((day) => (
                        <option key={day} value={String(day)}>
                          {tr(`Day ${day}`, `每月 ${day} 日`)}
                        </option>
                      ))}
                      <option value="last">{tr('Last day of month', '每月最后一天')}</option>
                    </AppSelect>
                  </label>
                )}

                {editor.ruleKind === 'event' && editor.eventRule && (
                  <div className="schedule-field is-full">
                    <span>{tr('Event trigger', '事件触发规则')}</span>
                    <small style={{ color: 'var(--fg-dim)' }}>
                      {tr(
                        `Preserving existing event trigger (${editor.eventRule.event}).`,
                        `保留现有事件触发规则（${editor.eventRule.event}）。`,
                      )}
                    </small>
                  </div>
                )}

                {editor.ruleKind === 'interval' && (
                  <label className="schedule-field">
                    <span>{tr('Every (minutes)', '间隔（分钟）')}</span>
                    <input
                      type="number"
                      min={1}
                      max={10080}
                      value={editor.everyMinutes}
                      onChange={(e) => setEditor({ ...editor, everyMinutes: Math.max(1, Number(e.target.value) || 1) })}
                    />
                  </label>
                )}

                {editor.ruleKind === 'once' && (
                  <label className="schedule-field">
                    <span>{tr('Run at', '执行时间')}</span>
                    <input type="datetime-local" value={editor.onceAt} onChange={(e) => setEditor({ ...editor, onceAt: e.target.value })} />
                  </label>
                )}

                <label className="schedule-field is-full">
                  <span>{tr('Task prompt', '任务提示词')}</span>
                  <textarea
                    required
                    value={editor.prompt}
                    placeholder={tr('Describe what the employee should do and where to publish…', '描述员工在触发时需要完成的工作与交付方式…')}
                    onChange={(e) => setEditor({ ...editor, prompt: e.target.value })}
                  />
                </label>
              </div>
              <div className="schedule-form-footer">
                <button type="button" className="schedules-btn" disabled={savingEditor} onClick={() => setEditor(null)}>
                  {tr('Cancel', '取消')}
                </button>
                <button type="submit" className="schedules-btn is-primary" disabled={savingEditor}>
                  {savingEditor ? tr('Saving…', '保存中…') : editor.id ? tr('Save changes', '保存修改') : tr('Create schedule', '创建任务')}
                </button>
              </div>
            </form>
          ) : !selectedJob ? (
            <div className="schedules-empty-pane">
              <Icon name="clock" />
              <strong>{tr('Select a schedule to inspect', '选择左侧定时任务查看详情')}</strong>
              <span>{tr('View prompt, next trigger time, model configuration, and run history.', '可查看提示词、下次触发时间、模型配置及历史执行记录。')}</span>
            </div>
          ) : (
            <>
              <div className="schedule-detail-header">
                <div className="schedule-detail-title-wrap">
                  <h3>{selectedJob.name}</h3>
                  <div className="schedule-detail-badges">
                    <span className={`schedule-state-pill ${selectedJob.enabled ? 'is-active' : 'is-paused'}`}>
                      {selectedJob.enabled ? tr('Active', '启用中') : tr('Paused', '已暂停')}
                    </span>
                    {selectedDest && (
                      <span className="schedule-dest-pill">
                        <Icon name={selectedDest.kind === 'channel' ? 'megaphone' : selectedDest.kind === 'group' ? 'organization' : 'person'} />
                        <span>{selectedDest.title}</span>
                      </span>
                    )}
                    <span className="schedule-cadence-pill">{formatRuleBadge(selectedJob.rule)}</span>
                  </div>
                </div>
                <div className="schedule-detail-actions">
                  <button
                    type="button"
                    className="schedules-btn is-tonal"
                    disabled={busyJobId === selectedJob.id}
                    onClick={() => setConfirmAction(confirmAction === 'run' ? null : 'run')}
                  >
                    <Icon name="play" />
                    <span>{tr('Run now', '立即运行')}</span>
                  </button>
                  <button
                    type="button"
                    className="schedules-btn"
                    disabled={busyJobId === selectedJob.id}
                    onClick={() => openEditEditor(selectedJob)}
                  >
                    <Icon name="edit" />
                    <span>{tr('Edit', '编辑')}</span>
                  </button>
                  <button
                    type="button"
                    className="schedules-btn is-danger is-icon"
                    title={tr('Delete schedule', '删除定时任务')}
                    aria-label={tr('Delete schedule', '删除定时任务')}
                    disabled={busyJobId === selectedJob.id}
                    onClick={() => setConfirmAction(confirmAction === 'delete' ? null : 'delete')}
                  >
                    <Icon name="trash" />
                  </button>
                </div>
              </div>

              {confirmAction === 'run' && (
                <div className="schedule-inline-confirm" role="alert">
                  <span>{tr('Trigger one manual run now? This invokes the model immediately.', '确认立即手动触发一次执行？这会马上调用模型。')}</span>
                  <div>
                    <button type="button" className="schedules-btn" onClick={() => setConfirmAction(null)}>{tr('Cancel', '取消')}</button>
                    <button type="button" className="schedules-btn is-primary" onClick={() => void runJobNow(selectedJob)}>{tr('Confirm run', '确认执行')}</button>
                  </div>
                </div>
              )}

              {confirmAction === 'delete' && (
                <div className="schedule-inline-confirm is-danger" role="alert">
                  <span>{tr('Delete this schedule permanently? Past messages remain.', '确定永久删除此定时任务？已发布的历史消息会保留。')}</span>
                  <div>
                    <button type="button" className="schedules-btn" onClick={() => setConfirmAction(null)}>{tr('Cancel', '取消')}</button>
                    <button type="button" className="schedules-btn is-danger" onClick={() => void deleteJob(selectedJob)}>{tr('Delete', '确认删除')}</button>
                  </div>
                </div>
              )}

              <div className="schedule-meta-grid">
                <div className="schedule-meta-tile">
                  <small>{tr('Next run', '下次执行')}</small>
                  <strong>{selectedJob.enabled ? formatNextAt(selectedJob.nextAt) : tr('Paused', '已暂停')}</strong>
                  <span>{selectedJob.rule.kind === 'weekly' || selectedJob.rule.kind === 'monthly' ? selectedJob.rule.timezone : tr('Host clock', '主机时钟')}</span>
                </div>
                <div className="schedule-meta-tile">
                  <small>{tr('Executor & model', '执行员工与模型')}</small>
                  <strong style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                    <span>{selectedEmp?.title ?? selectedJob.action.employeeId}</span>
                    {selectedEmp && <EmployeeHostBadge employee={selectedEmp} hosts={hostById} size="xs" />}
                  </strong>
                  <span>{[selectedJob.action.engine, selectedJob.action.model, selectedJob.action.effort ? effortLabel(selectedJob.action.effort) : ''].filter(Boolean).join(' · ')}</span>
                </div>
                <div className="schedule-meta-tile">
                  <small>{tr('Delivery', '投递目标')}</small>
                  <strong>{selectedDest?.title ?? '—'}</strong>
                  <span>{selectedDest?.kind === 'channel' ? tr('Read-only Bot channel', 'Bots 只读频道') : selectedDest?.kind === 'group' ? tr('Bot group', 'Bots 群组') : tr('Private chat', '员工私聊')}</span>
                </div>
                <div className="schedule-meta-tile">
                  <small>{tr('Runs & limits', '执行次数与超时')}</small>
                  <strong>{tr(`${selectedJob.occurrences ?? 0} runs`, `累计 ${selectedJob.occurrences ?? 0} 次`)}</strong>
                  <span>{tr(`Timeout ${Math.round((selectedJob.timeoutSeconds || 1800) / 60)}m`, `超时 ${Math.round((selectedJob.timeoutSeconds || 1800) / 60)} 分钟`)}</span>
                </div>
              </div>

              <div className="schedule-section-card">
                <div className="schedule-section-head">
                  <h4>{tr('Prompt', '任务提示词')}</h4>
                  <div>
                    <button
                      type="button"
                      onClick={() => {
                        void navigator.clipboard?.writeText(selectedJob.action.prompt)
                        setCopiedPrompt(true)
                        setTimeout(() => setCopiedPrompt(false), 1600)
                      }}
                    >
                      {copiedPrompt ? tr('Copied', '已复制') : tr('Copy', '复制')}
                    </button>
                    {(promptOverflow || promptExpanded) && (
                      <button type="button" onClick={() => setPromptExpanded((v) => !v)}>
                        {promptExpanded ? tr('Collapse', '收起') : tr('Expand', '展开全文')}
                      </button>
                    )}
                  </div>
                </div>
                <pre ref={promptBodyRef} className={`schedule-prompt-body${promptExpanded ? ' is-expanded' : ''}`}>{selectedJob.action.prompt}</pre>
              </div>

              <div className="schedule-section-card">
                <div className="schedule-section-head">
                  <h4>{tr('Recent runs', '近期执行记录')}</h4>
                  <button type="button" onClick={() => void loadHistory(selectedJob.id)}>
                    {tr('Refresh', '刷新')}
                  </button>
                </div>
                {runsLoading && runs.length === 0 ? (
                  <span style={{ fontSize: 12, color: 'var(--fg-dim)' }}>{tr('Loading history…', '加载执行记录…')}</span>
                ) : runs.length === 0 ? (
                  <span style={{ fontSize: 12, color: 'var(--fg-dim)' }}>{tr('No execution records yet.', '尚无执行记录。')}</span>
                ) : (
                  <div className="schedule-history-list">
                    {runs.map((run) => (
                      <div key={run.id} className="schedule-run-row">
                        <span className={`schedule-run-badge status-${run.status}`}>{runStatusLabel(run.status)}</span>
                        <div className="schedule-run-copy">
                          <div className="schedule-run-top">
                            <span>{new Date(run.startedAt).toLocaleString(interfaceLanguage() === 'zh-CN' ? 'zh-CN' : 'en-US', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false })}</span>
                            <small>{formatRunDuration(run)} · {run.trigger}</small>
                          </div>
                          {run.message && <span className="schedule-run-msg">{run.message}</span>}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </>
          )}
        </div>
      </div>
      )}
    </div>
  )
}
