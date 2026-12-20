import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import { isBotChannel, type ChatGroupView } from '../../../../shared/chat-groups'
import type { ScheduleRule, ScheduleRun, ScheduledJob } from '../../../../shared/scheduler'
import type { Engine, StoredSession } from '../../../../shared/types'
import { api } from '../../api'
import {
  defaultLocalTimezone,
  scheduleTr as tr,
  type ScheduleEditorDraft,
} from '../../office/ScheduleEditorDrawer'

export type ScheduleStatusFilter = 'all' | 'active' | 'paused'

export type ScheduleDestinationInfo = {
  key: string
  title: string
  kind: 'channel' | 'group' | 'news' | 'direct'
}

export function formatLocalDateTimeInput(date: Date): string {
  const safe = Number.isNaN(date.getTime()) ? new Date(Date.now() + 3600000) : date
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${safe.getFullYear()}-${pad(safe.getMonth() + 1)}-${pad(safe.getDate())}T${pad(safe.getHours())}:${pad(safe.getMinutes())}`
}

export function useScheduleActions({
  employees,
  employeesById,
  resolvedKeepBg,
  onToggleBackgroundTasks,
}: {
  employees: readonly StoredSession[]
  employeesById: ReadonlyMap<string, StoredSession>
  resolvedKeepBg: boolean
  onToggleBackgroundTasks?: (enabled: boolean) => void
}) {
  const [optimisticKeepBg, setOptimisticKeepBg] = useState<boolean | null>(null)
  const keepBg = optimisticKeepBg ?? resolvedKeepBg
  useEffect(() => {
    setOptimisticKeepBg(null)
  }, [resolvedKeepBg])

  const [jobs, setJobs] = useState<ScheduledJob[]>([])
  const [groups, setGroups] = useState<ChatGroupView[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [statusFilter, setStatusFilter] = useState<ScheduleStatusFilter>('all')
  const [query, setQuery] = useState('')
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [runs, setRuns] = useState<ScheduleRun[]>([])
  const [runsLoading, setRunsLoading] = useState(false)
  const [busyJobId, setBusyJobId] = useState<string | null>(null)
  const [confirmAction, setConfirmAction] = useState<'run' | 'delete' | null>(null)
  const [editor, setEditor] = useState<ScheduleEditorDraft | null>(null)
  const [savingEditor, setSavingEditor] = useState(false)

  const handleToggleKeepBg = useCallback(
    async (next: boolean) => {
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
    },
    [onToggleBackgroundTasks],
  )

  const groupsById = useMemo(() => new Map(groups.map((g) => [g.id, g])), [groups])

  const mountedRef = useRef(true)
  const loadSeqRef = useRef(0)
  const runsSeqRef = useRef(0)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const loadAll = useCallback(async (silent = false) => {
    const seq = ++loadSeqRef.current
    if (!silent) setLoading(true)
    try {
      const [schedRes, groupRes] = await Promise.all([
        api.call<{ jobs?: ScheduledJob[] } | ScheduledJob[]>('schedule.list'),
        api.call<ChatGroupView[]>('chat.list').catch(() => [] as ChatGroupView[]),
      ])
      if (!mountedRef.current || seq !== loadSeqRef.current) return
      const list = Array.isArray(schedRes) ? schedRes : (schedRes?.jobs ?? [])
      setJobs(list)
      setGroups(Array.isArray(groupRes) ? groupRes.filter((g) => !g.bot) : [])
      setError('')
      setSelectedId((prev) => (prev && list.some((j) => j.id === prev) ? prev : list[0]?.id ?? null))
    } catch (cause) {
      if (!mountedRef.current || seq !== loadSeqRef.current) return
      setError((cause as Error).message)
    } finally {
      if (mountedRef.current && seq === loadSeqRef.current && !silent) {
        setLoading(false)
      }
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
    const seq = ++runsSeqRef.current
    setRunsLoading(true)
    try {
      const res = await api.call<{ runs?: ScheduleRun[] } | ScheduleRun[]>('schedule.history', { jobId, limit: 12 })
      if (!mountedRef.current || seq !== runsSeqRef.current) return
      const list = Array.isArray(res) ? res : (res?.runs ?? [])
      setRuns(list)
    } catch {
      if (!mountedRef.current || seq !== runsSeqRef.current) return
      setRuns([])
    } finally {
      if (mountedRef.current && seq === runsSeqRef.current) {
        setRunsLoading(false)
      }
    }
  }, [])

  useEffect(() => {
    setConfirmAction(null)
    if (!selectedId) {
      setRuns([])
      return
    }
    void loadHistory(selectedId)
  }, [selectedId, loadHistory])

  const resolveDestination = useCallback(
    (job: ScheduledJob): ScheduleDestinationInfo => {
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
        return { key: `channel:${job.action.channelId}`, title: job.action.channelId, kind: 'news' }
      }
      const emp = employeesById.get(job.action.employeeId)
      return { key: `direct:${job.action.employeeId}`, title: emp?.title ?? job.action.employeeId, kind: 'direct' }
    },
    [employeesById, groupsById],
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
      const hay = [
        job.name,
        emp?.title,
        dest.title,
        job.action.engine,
        job.action.model,
        job.action.effort,
        job.action.prompt,
      ]
        .filter(Boolean)
        .join(' ')
        .toLowerCase()
      return hay.includes(q)
    })
  }, [jobs, statusFilter, query, employeesById, resolveDestination])

  const groupedJobs = useMemo(() => {
    const map = new Map<string, ScheduleDestinationInfo & { jobs: ScheduledJob[] }>()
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

  const toggleEnabled = useCallback(
    async (job: ScheduledJob) => {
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
    },
    [loadAll],
  )

  const runJobNow = useCallback(
    async (job: ScheduledJob) => {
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
    },
    [loadAll, loadHistory],
  )

  const deleteJob = useCallback(
    async (job: ScheduledJob) => {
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
    },
    [loadAll],
  )

  const openNewEditor = useCallback(() => {
    const firstEmp = employees[0]
    const defaultOnce = formatLocalDateTimeInput(new Date(Date.now() + 3600000))
    setConfirmAction(null)
    setEditor({
      name: '',
      employeeId: firstEmp?.id ?? '',
      engine: (firstEmp?.engine ?? 'claude') as Engine,
      model: firstEmp?.model ?? '',
      effort: (firstEmp?.effort as ScheduleEditorDraft['effort']) ?? 'high',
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
  }, [employees, groups])

  const openEditEditor = useCallback((job: ScheduledJob) => {
    const dest = job.action.groupId
      ? `group:${job.action.groupId}`
      : job.action.channelId
        ? `channel:${job.action.channelId}`
        : ''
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
      onceAt:
        rule.kind === 'once'
          ? formatLocalDateTimeInput(new Date(rule.at))
          : formatLocalDateTimeInput(new Date(Date.now() + 3600000)),
      eventRule: rule.kind === 'event' ? { ...rule } : undefined,
      timeoutSeconds: job.timeoutSeconds || 1800,
      enabled: job.enabled,
      prompt: job.action.prompt,
      requirePost: job.action.requirePost,
      thinking: job.action.thinking,
    })
  }, [])

  const submitEditor = useCallback(
    async (e: FormEvent) => {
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
          ? {
              kind: 'interval',
              everySeconds: Math.max(60, Math.round(editor.everyMinutes * 60)),
              anchor: new Date().toISOString(),
            }
          : editor.ruleKind === 'once'
            ? { kind: 'once', at: new Date(editor.onceAt).toISOString() }
            : editor.ruleKind === 'monthly'
              ? { kind: 'monthly', time: editor.time || '09:00', day: editor.monthlyDay || 1, timezone: tz }
              : editor.ruleKind === 'event' && editor.eventRule
                ? editor.eventRule
                : {
                    kind: 'weekly',
                    time: editor.time || '09:00',
                    days: editor.days.length ? editor.days : [1, 2, 3, 4, 5, 6, 7],
                    timezone: tz,
                  }
      const action: Record<string, unknown> = {
        type: 'agent',
        employeeId: editor.employeeId,
        engine: editor.engine,
        prompt,
        ...(editor.model.trim() ? { model: editor.model.trim() } : {}),
        ...(editor.effort ? { effort: editor.effort } : {}),
        ...(editor.destination.startsWith('group:')
          ? { groupId: editor.destination.slice(6), requirePost: editor.requirePost }
          : {}),
        ...(editor.engine === 'claude' ? { thinking: editor.thinking } : {}),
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
    },
    [editor, savingEditor, loadAll],
  )

  return {
    keepBg,
    handleToggleKeepBg,
    jobs,
    groups,
    loading,
    error,
    setError,
    statusFilter,
    setStatusFilter,
    query,
    setQuery,
    selectedId,
    setSelectedId,
    selectedJob,
    runs,
    runsLoading,
    busyJobId,
    confirmAction,
    setConfirmAction,
    editor,
    setEditor,
    savingEditor,
    stats,
    groupedJobs,
    resolveDestination,
    loadAll,
    loadHistory,
    toggleEnabled,
    runJobNow,
    deleteJob,
    openNewEditor,
    openEditEditor,
    submitEditor,
  }
}
