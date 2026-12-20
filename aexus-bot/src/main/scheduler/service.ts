import { notifyNewChannelPost } from '../core-events'
import { chatMessageIndex } from '../chat-group-store'
import { canReadGroupMessage } from '../group-visibility'
import { channelSourceLevel } from '../channel-access'
import { canonicalChannelId } from '../channel-store'
import { reserveEmployee, getLive, onSessionEvent } from '../sessions'
import { scheduleAccess } from './access'
import { beginManagementInteraction } from '../management-activity'
import { assertEmployeeReady, EmployeeInitializationError } from '../initialization-state'
import { authorize, requestContext, validateDelegation, withCaller } from '../authorization'
import { postChatMessage } from '../chat-groups'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID, createHash } from 'node:crypto'
import { atomicJson, clearBackgroundSync } from '../atomic-file'
import { APP_HOME } from '../../shared/protocol'
import type { ScheduleSpec, ScheduledJob, ScheduleRun, ScheduleEvent } from '../../shared/scheduler'
import { DEFAULT_CALENDAR_GRACE_SECONDS, DEFAULT_TIMER_GRACE_SECONDS, isCalendarScheduleRule, scheduleEventPrompt } from '../../shared/scheduler'
import { computeEventProgress, filterNewBucketsAgainstPending, isNewsEventRule, matchNewsRule, prunePendingEventsFairly, ruleHasBatchingOrFilters, selectReadyNewsBatch, type NewsArrivalFact } from '../../shared/news-events'
import { onStoreChange, readStoreReadOnly } from '../store'
import { transcriptItemsReadOnly } from '../transcripts'
import { executeTask } from './execute'
import { instant, nextOccurrence, preview, forecastSchedule, inWindow, windowEnd, nextWindow } from './time'
import { createRunLogStore, pruneRunsInMemory, RUN_COMPACT_THRESHOLD } from './run-log'
import { buildScheduleSchemaResponse, canReadScheduleEvent, decorateScheduledRunPrompt, grantEphemeralAccessForDrainedNews, groupDestination, mergeSchedulePatch, normalizeInput, projectJobForCaller, projectRestoredNotebookSchedule, projectRunForCaller, scheduleDelegation, scheduleScope, stable, validateScheduleInput as validate } from './validation'

const file = join(APP_HOME, 'schedules.json')
const runsFile = join(APP_HOME, 'schedule-runs.jsonl')
const runLog = createRunLogStore(runsFile)

const MAX_RECONCILE_IDLE_MS = 60_000
const STOP_GRACE_TIMEOUT_MS = 10_000
const EMPLOYEE_BACKOFF_STEPS_MS = [500, 1000, 2000, 5000] as const

type State = { version: 1; jobs: ScheduledJob[]; runs: ScheduleRun[] }
let state: State = { version: 1, jobs: [], runs: [] }
const deletingJobs = new Set<string>()
const deferredBusyReason = new Map<string, string>()
const employeeRetryAfter = new Map<string, { until: number; consecutiveFails: number }>()

let wakeTimer: ReturnType<typeof setTimeout> | undefined
let unsubscribeSessionEvents: (() => void) | undefined
let unsubscribeStoreChanges: (() => void) | undefined
let lastSessionWakeAt = 0, ticking = false, tickRequested = false, ready = false, loadError: string | undefined

const active = new Map<string, { controller: AbortController; done: Promise<void>; timeout: ReturnType<typeof setTimeout> }>()
let emit: (channel: string, payload: unknown) => void = () => {}
const stamp = () => new Date().toISOString()
const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error))
function requireReady() { if (!ready || loadError) throw new Error(loadError || 'Scheduler is not running') }

function noteEmployeeBusy(employeeId: string, now = Date.now()): number {
  const prev = employeeRetryAfter.get(employeeId)
  const consecutiveFails = (prev?.consecutiveFails ?? 0) + 1
  const until = now + EMPLOYEE_BACKOFF_STEPS_MS[Math.min(consecutiveFails - 1, EMPLOYEE_BACKOFF_STEPS_MS.length - 1)]
  employeeRetryAfter.set(employeeId, { until, consecutiveFails })
  return until
}
function isEmployeeInBackoff(employeeId: string, now = Date.now()): boolean {
  const entry = employeeRetryAfter.get(employeeId)
  return Boolean(entry && now < entry.until)
}
function clearWakeTimer() { if (wakeTimer) { clearTimeout(wakeTimer); wakeTimer = undefined } }

/** Persist only lean job specs to schedules.json; run history lives in append-only schedule-runs.jsonl. */
function saveJobs() {
  state.runs = pruneRunsInMemory(state.runs)
  atomicJson(file, { version: 1, jobs: state.jobs, runs: [] }, false, 'background')
  emit('schedule:changed', {})
}
/** Append a single run state record asynchronously without rewriting schedules.json. */
function saveRun(run: ScheduleRun) {
  state.runs = pruneRunsInMemory(state.runs)
  runLog.queueAppend(run, () => state.runs)
  emit('schedule:changed', {})
}
function save(run?: ScheduleRun) {
  saveJobs()
  if (run) runLog.queueAppend(run, () => state.runs)
}
function job(id: string) {
  const found = state.jobs.find((j) => j.id === id)
  if (!found) throw new Error('Unknown schedule')
  return found
}
function revisionCheck(item: ScheduledJob, value: unknown) {
  if (value !== undefined && (!Number.isSafeInteger(value) || value !== (item.revision ?? 0))) throw Error('Schedule changed; reload before saving')
}
const bump = (item: ScheduledJob) => { item.revision = (item.revision ?? 0) + 1; item.updatedAt = stamp() }
function future(spec: ScheduleSpec) {
  const next = nextOccurrence(spec, Date.now())
  if (spec.rule.kind === 'event') {
    if (spec.enabled && spec.until && Date.parse(spec.until) <= Date.now()) throw Error('Event schedule has already ended')
    return null
  }
  if (spec.enabled && !next) throw new Error('Schedule has no future occurrence in its window or end date')
  return next
}

function computeNextWakeAt(now: number): number {
  let earliest = now + MAX_RECONCILE_IDLE_MS
  const consider = (at: number) => { if (Number.isFinite(at) && at < earliest) earliest = at }
  for (const item of state.jobs) {
    if (!item.enabled) continue
    if (item.rule.kind !== 'event') {
      if (!item.nextAt) continue
      const dueMs = Date.parse(item.nextAt)
      if (!Number.isFinite(dueMs)) continue
      if (dueMs > now) { consider(dueMs); continue }
      const backoff = employeeRetryAfter.get(item.action.employeeId)
      consider(backoff && backoff.until > now ? backoff.until : now + EMPLOYEE_BACKOFF_STEPS_MS[0])
      const graceEnd = dueMs + item.graceSeconds * 1000 + 5
      if (graceEnd > now) consider(graceEnd)
      if (item.until) { const u = Date.parse(item.until); if (u > now) consider(u) }
      continue
    }
    if (!item.pendingEvents?.length) continue
    if (item.until) { const u = Date.parse(item.until); if (Number.isFinite(u)) consider(Math.max(now + 5, u)) }
    if (!inWindow(item.window, now)) {
      if (item.window) try { consider(nextWindow(item.window, now)) } catch { /* no window in horizon */ }
      continue
    }
    const last = item.eventClaims?.at(-1)
    if (last && item.rule.cooldownSeconds > 0) {
      const cooldownUntil = Date.parse(last.at) + item.rule.cooldownSeconds * 1000
      if (cooldownUntil > now) { consider(cooldownUntil); continue }
    }
    const backoff = employeeRetryAfter.get(item.action.employeeId)
    const retryAt = backoff && backoff.until > now ? backoff.until : now + EMPLOYEE_BACKOFF_STEPS_MS[0]
    if (isNewsEventRule(item.rule)) {
      const cap = Math.max(100, item.rule.minCount ?? 100, ...(item.rule.branches?.map((b) => b.minCount ?? 1) ?? []))
      if (selectReadyNewsBatch(item, now, cap)) consider(retryAt)
      else {
        const flushAt = computeEventProgress(item, now)?.nextFlushAt
        if (flushAt) { const fMs = Date.parse(flushAt); if (Number.isFinite(fMs)) consider(Math.max(now + 5, fMs)) }
      }
    } else consider(retryAt)
  }
  return earliest
}

function scheduleNextWake(now = Date.now()) {
  clearWakeTimer()
  if (!ready || loadError) return
  const delayMs = Math.max(5, Math.min(computeNextWakeAt(now) - now, MAX_RECONCILE_IDLE_MS))
  wakeTimer = setTimeout(() => { wakeTimer = undefined; tick() }, delayMs)
  wakeTimer.unref?.()
}

export function startScheduler(broadcast: typeof emit) {
  emit = broadcast; loadError = undefined
  clearWakeTimer()
  unsubscribeSessionEvents?.(); unsubscribeSessionEvents = undefined
  unsubscribeStoreChanges?.(); unsubscribeStoreChanges = undefined
  runLog.reset()
  deferredBusyReason.clear(); employeeRetryAfter.clear(); lastSessionWakeAt = 0
  state = { version: 1, jobs: [], runs: [] }
  try {
    let jobsChanged = false, runsChanged = false
    const legacyRuns: ScheduleRun[] = []
    if (existsSync(file)) {
      const data = JSON.parse(readFileSync(file, 'utf8'))
      if (data.version !== 1 || !Array.isArray(data.jobs) || !Array.isArray(data.runs)) throw new Error('Unsupported schedule store')
      state.jobs = data.jobs
      if (data.runs.length) { legacyRuns.push(...data.runs); jobsChanged = true; runsChanged = true }
      for (const item of state.jobs) {
        if (item.eventClaims && item.eventClaims.length > MAX_EVENT_CLAIMS) { item.eventClaims = pruneEventClaims(item.eventClaims); jobsChanged = true }
        if (!item.graceExplicit && item.graceSeconds === DEFAULT_TIMER_GRACE_SECONDS && isCalendarScheduleRule(item.rule)) {
          item.graceSeconds = DEFAULT_CALENDAR_GRACE_SECONDS; jobsChanged = true
        }
      }
    }
    const logged = runLog.loadFromDisk()
    runLog.setLinesOnDisk(logged.lineCount)
    const mergedById = new Map<string, ScheduleRun>(), mergedOrder: string[] = []
    for (const run of [...legacyRuns, ...logged.runs]) {
      if (!mergedById.has(run.id)) mergedOrder.push(run.id)
      mergedById.set(run.id, run)
    }
    state.runs = mergedOrder.map((id) => mergedById.get(id)!)
    for (const run of state.runs) if (run.status === 'running') {
      Object.assign(run, { status: 'interrupted', finishedAt: stamp(), message: 'Service stopped before completion; this occurrence will not be replayed' })
      runsChanged = true
    }
    state.runs = pruneRunsInMemory(state.runs)
    if (runsChanged || runLog.getLinesOnDisk() >= RUN_COMPACT_THRESHOLD) runLog.rewriteSync(state.runs)
    if (jobsChanged) saveJobs()
    ready = true
    unsubscribeSessionEvents = onSessionEvent((channel, raw) => {
      if (!ready || loadError || !['session:turn-end', 'session:interrupted', 'session:error', 'session:closed', 'session:end'].includes(channel)) return
      const p = raw as { sessionId?: string; cardId?: string } | undefined
      const employeeId = p?.cardId ?? (p?.sessionId ? getLive(p.sessionId)?.cardId : undefined)
      if (employeeId) employeeRetryAfter.delete(employeeId)
      else employeeRetryAfter.clear()
      lastSessionWakeAt = Date.now()
      queueMicrotask(() => { if (ready && !loadError) tick() })
    })
    unsubscribeStoreChanges = onStoreChange((store, changes) => {
      if (!ready || loadError || employeeRetryAfter.size === 0) return
      let cleared = false
      for (const empId of changes.employeeIds) {
        if (!employeeRetryAfter.has(empId)) continue
        const card = store.sessions.find((c) => c.id === empId)
        if (!card || card.deleting || card.initialization?.status === 'ready') { employeeRetryAfter.delete(empId); cleared = true }
      }
      if (cleared) queueMicrotask(() => { if (ready && !loadError) tick() })
    })
    reconcileSchedules()
    tick()
  } catch (error) { loadError = `Cannot load schedules: ${errorText(error)}`; console.error(loadError) }
}

export function reconcileSchedules(validateRunning = true) {
  if (!ready || loadError) return
  const employees = new Set(readStoreReadOnly().sessions.filter((card) => !card.deleting).map((card) => card.id))
  let changed = false
  for (const item of state.jobs) if (!employees.has(item.action.employeeId) && item.disabledReason !== 'employee_removed') {
    Object.assign(item, { enabled: false, nextAt: null, disabledReason: 'employee_removed' }); bump(item); changed = true
  }
  for (const run of state.runs) if (run.status === 'running' && !employees.has(run.action.employeeId)) active.get(run.id)?.controller.abort(new Error('Employee removed'))
  for (const item of state.jobs) {
    if (!employees.has(item.action.employeeId)) continue
    if (!item.action.channelId && item.source?.startsWith('channel:')) { item.action = { ...item.action, channelId: item.source.slice(8) }; changed = true }
    if (!item.delegation?.schedule || (item.rule.kind === 'event' && !item.delegation.schedule.eventRule)) {
      item.delegation = { ...(item.delegation ?? { requestedBy: { kind: 'operator' }, requestId: 'legacy:' + item.id }), schedule: scheduleScope(item.action, item.rule) }
      changed = true
    }
    try { validateDelegation(item.delegation, item.action.employeeId) }
    catch { if (item.enabled || item.disabledReason !== 'authorization_revoked') { Object.assign(item, { enabled: false, nextAt: null, disabledReason: 'authorization_revoked' }); bump(item); changed = true } }
  }
  if (validateRunning) for (const run of state.runs) if (run.status === 'running') {
    try { validateDelegation(run.delegation, run.action.employeeId) } catch { active.get(run.id)?.controller.abort(new Error('Delegation revoked')) }
  }
  if (changed) { save(); scheduleNextWake() }
}

function record(item: ScheduledJob, trigger: ScheduleRun['trigger'], scheduledAt: string): ScheduleRun {
  const run: ScheduleRun = { id: `run_${randomUUID()}`, jobId: item.id, jobName: item.name, delegation: item.delegation, action: { ...item.action }, trigger, scheduledAt, startedAt: stamp(), status: 'running' }
  decorateScheduledRunPrompt(run)
  state.runs.push(run)
  return run
}

function finish(run: ScheduleRun, status: ScheduleRun['status'], message?: string) {
  if (run.status !== 'running') return
  Object.assign(run, { status, message, finishedAt: stamp() })
  saveRun(run); emit('schedule:run', { ...run })
}

const TRANSIENT_SSH_RETRY_BACKOFFS_MS = [3000, 8000, 18000]
const TRANSIENT_SSH_ERROR_RE = /SSH 文件连接已关闭|SSH 连接已断开|SSH 连接超时|远端 Coding Agent 检查超时|exited with code 255|ECONNRESET|ETIMEDOUT|ECONNREFUSED|EPIPE|EHOSTUNREACH|ENETUNREACH|Connection closed|Connection refused|Connection reset|Connection timed out|Operation timed out|Network is unreachable|No route to host|Temporary failure in name resolution|Could not resolve hostname|Socket is not connected|Broken pipe|kex_exchange_identification|mux_client|ControlPath|channel open failed|TUNNEL_CIRCUIT_OPEN/i

export function isTransientScheduledSshError(error: unknown): boolean {
  const code = (error as { code?: unknown } | undefined)?.code
  if (typeof code === 'string' && TRANSIENT_SSH_ERROR_RE.test(code)) return true
  return TRANSIENT_SSH_ERROR_RE.test(errorText(error))
}

function lastAssistantItemId(employeeId: string): string | undefined {
  try {
    const items = transcriptItemsReadOnly(employeeId)
    for (let i = items.length - 1; i >= 0; i--) if (items[i].role === 'assistant') return items[i].id
  } catch { /* ignore transcript read errors */ }
  return undefined
}

function sleepWithSignal(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(signal.reason)
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => { clearTimeout(t); reject(signal.reason) }
    const t = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve() }, ms)
    t.unref?.(); signal.addEventListener('abort', onAbort, { once: true })
  })
}

function launch(item: ScheduledJob, run: ScheduleRun) {
  const controller = new AbortController()
  let timedOut = false
  const now = Date.now()
  const deadline = Math.min(now + item.timeoutSeconds * 1000,
    run.trigger !== 'manual' && item.window ? windowEnd(item.window, now) : Infinity,
    run.trigger !== 'manual' && item.until ? Date.parse(item.until) : Infinity)
  const timeout = setTimeout(() => { timedOut = true; controller.abort(new Error('Task reached its timeout or permitted time window ended')) }, Math.max(1, deadline - now))
  timeout.unref?.()
  const done = Promise.resolve().then(async () => {
    try {
      validateDelegation(run.delegation, run.action.employeeId)
      const { groupId, employeeId } = run.action, planner = run.delegation?.requestedBy ?? { kind: 'operator' as const }
      if (groupId) groupDestination(groupId, employeeId, planner)
      const priorAssistantId = lastAssistantItemId(employeeId)
      let outcome!: Awaited<ReturnType<typeof executeTask>>
      for (let attempt = 0; ; attempt += 1) {
        try {
          outcome = await executeTask(run.action, run.id, controller.signal, (id) => { run.sessionId = id; saveRun(run) }, run.delegation)
          break
        } catch (error) {
          const producedOutput = Boolean(run.sessionId) && lastAssistantItemId(employeeId) !== priorAssistantId
          const backoffMs = TRANSIENT_SSH_RETRY_BACKOFFS_MS[attempt]
          if (backoffMs === undefined || controller.signal.aborted || !ready || Boolean(loadError) || producedOutput || !isTransientScheduledSshError(error)) throw error
          console.warn(`[Scheduler] transient SSH error on ${item.name} (${run.id}), retry ${attempt + 1}/${TRANSIENT_SSH_RETRY_BACKOFFS_MS.length} in ${backoffMs}ms:`, errorText(error))
          await sleepWithSignal(backoffMs, controller.signal)
          controller.signal.throwIfAborted()
          validateDelegation(run.delegation, employeeId)
          if (groupId) groupDestination(groupId, employeeId, planner)
        }
      }
      if (groupId) {
        controller.signal.throwIfAborted()
        validateDelegation(run.delegation, employeeId)
        groupDestination(groupId, employeeId, planner)
        const clientMessageId = 'schedule:' + run.id, principal = { kind: 'agent' as const, employeeId }
        const posted = chatMessageIndex(groupId).messages.some((m) => m.clientMessageId === clientMessageId && m.author.kind === 'agent' && m.author.employeeId === employeeId)
        if (!posted) {
          if (run.action.requirePost) throw Error('No matching publication receipt. The native reply was not posted.')
          if (!outcome.fullText) throw Error('The scheduled employee returned no report text')
          await withCaller({ principal, requestId: run.id, signal: controller.signal }, () => postChatMessage({ id: groupId, text: outcome.fullText, kind: 'result', clientMessageId }))
        }
      }
      finish(run, 'succeeded')
    } catch (error) {
      finish(run, controller.signal.aborted ? (timedOut ? 'timed_out' : 'cancelled') : /Employee is (busy|reserved)/.test(errorText(error)) ? 'skipped' : 'failed', errorText(controller.signal.aborted ? controller.signal.reason : error))
    } finally {
      clearTimeout(timeout); active.delete(run.id); employeeRetryAfter.delete(item.action.employeeId)
      if (ready && !loadError) queueMicrotask(tick)
    }
  }).catch((error) => { console.error('[Scheduler]', errorText(error)) })
  active.set(run.id, { controller, done, timeout })
  emit('schedule:run', { ...run })
}

function transientDeferReason(employeeId: string, jobId: string): string | undefined {
  if (state.runs.some((other) => other.status === 'running' && other.action.employeeId === employeeId)) return 'employee already has a scheduled task'
  try {
    const release = reserveEmployee(employeeId, 'schedule-preflight:' + jobId)
    release(); return undefined
  } catch (error) {
    if (error instanceof EmployeeInitializationError && error.code === 'EMPLOYEE_INITIALIZING') return error.message
    const message = errorText(error)
    return /Employee is (busy|reserved)/.test(message) ? message : undefined
  }
}

export function wakeScheduler(employeeId?: string) {
  if (!ready || loadError) return
  if (employeeId) employeeRetryAfter.delete(employeeId)
  else if (Date.now() - lastSessionWakeAt > 10) employeeRetryAfter.clear()
  tick()
}

export function getSchedulerStatusSummary(): { total: number; activeCount: number; runningCount: number; nextJob?: { name: string; nextAt: string } } {
  const jobs = state.jobs ?? [], enabledJobs = jobs.filter((item) => item.enabled)
  const upcoming = enabledJobs.filter((item) => item.nextAt && Number.isFinite(Date.parse(item.nextAt))).sort((a, b) => Date.parse(a.nextAt!) - Date.parse(b.nextAt!))[0]
  return { total: jobs.length, activeCount: enabledJobs.length, runningCount: active.size, ...(upcoming && upcoming.nextAt ? { nextJob: { name: upcoming.name, nextAt: upcoming.nextAt } } : {}) }
}

function runTickPass() {
  const now = Date.now()
  const dueJobs = state.jobs.filter((item) => item.rule.kind !== 'event' && item.enabled && item.nextAt && Date.parse(item.nextAt) <= now).sort((a, b) => Date.parse(a.nextAt!) - Date.parse(b.nextAt!))
  for (const item of dueJobs) {
    try {
      if (!item.enabled || !item.nextAt) continue
      const due = item.nextAt, dueMs = Date.parse(due)
      if (dueMs > now) continue
      const priorDefer = deferredBusyReason.get(item.id)
      const hardSkip = now - dueMs > item.graceSeconds * 1000
        ? (priorDefer ? `${priorDefer}; missed: occurrence outside graceSeconds` : 'missed: occurrence outside graceSeconds')
        : item.until && now >= Date.parse(item.until) ? 'schedule ended'
        : !inWindow(item.window, now) ? 'outside permitted window' : undefined
      if (!hardSkip) {
        if (deferredBusyReason.has(item.id) && isEmployeeInBackoff(item.action.employeeId, now)) continue
        const busyReason = transientDeferReason(item.action.employeeId, item.id)
        if (busyReason) { deferredBusyReason.set(item.id, busyReason); noteEmployeeBusy(item.action.employeeId, now); continue }
      }
      deferredBusyReason.delete(item.id); employeeRetryAfter.delete(item.action.employeeId)
      item.occurrences = (item.occurrences ?? 0) + 1
      item.nextAt = item.maxOccurrences && item.occurrences >= item.maxOccurrences ? null : nextOccurrence(item, now)
      bump(item)
      const run = record(item, 'scheduled', due)
      if (hardSkip) { saveJobs(); finish(run, 'skipped', hardSkip) }
      else { save(run); launch(item, run) }
    } catch (error) { console.error(`[Scheduler tick job ${item.id}]`, errorText(error)) }
  }
  for (const item of state.jobs) {
    if (item.rule.kind !== 'event') continue
    try { drainEvent(item) } catch (error) { console.error(`[Scheduler drainEvent ${item.id}]`, errorText(error)) }
  }
}

function tick() {
  if (!ready || loadError) return
  if (ticking) { tickRequested = true; return }
  ticking = true
  try { do { tickRequested = false; runTickPass() } while (tickRequested && ready && !loadError) }
  finally { ticking = false; if (ready && !loadError) scheduleNextWake() }
}

const MAX_EVENT_CLAIMS = 500, MAX_PENDING_EVENTS = 1000
const pruneEventClaims = (claims: Array<{ id: string; at: string }> | undefined) => !claims?.length ? claims : claims.length > MAX_EVENT_CLAIMS ? claims.slice(-MAX_EVENT_CLAIMS) : claims
const eventKey = (event: ScheduleEvent) => JSON.stringify([event.type, event.channelId ?? event.conversation ?? event.employeeId ?? event.monitorId ?? null, event.id])
const ownPrivateReply = (item: ScheduledJob, event: ScheduleEvent) => event.type === 'message.received' && event.conversation === 'employee:' + item.action.employeeId

function claimEvent(item: ScheduledJob, event: ScheduleEvent, delegation = item.delegation, options: { deferIfNotReady?: boolean } = {}) {
  requireReady()
  if (item.rule.kind !== 'event') throw Error('Schedule does not have an event rule')
  validateDelegation(delegation, item.action.employeeId)
  const now = Date.now(), claims = item.eventClaims ?? [], key = eventKey(event)
  const previous = state.runs.find((run) => run.jobId === item.id && (run.events ?? (run.event ? [run.event] : [])).some((e) => eventKey(e) === key))
  if (previous || claims.some((claim) => claim.id === key) || (item.pendingEvents ?? []).some((e) => eventKey(e) === key)) return { jobId: item.id, status: 'duplicate', runId: previous?.id }
  const ignored = !item.enabled ? 'paused' : item.until && now >= Date.parse(item.until) ? 'ended' : item.maxOccurrences && (item.occurrences ?? 0) >= item.maxOccurrences ? 'limit reached' : undefined
  if (ignored) return { jobId: item.id, status: 'ignored', reason: ignored }
  if (!options.deferIfNotReady) assertEmployeeReady(item.action.employeeId)
  let queuedEvent: ScheduleEvent = event
  if (isNewsEventRule(item.rule) && event.matchedBuckets?.length) {
    const filteredBuckets = filterNewBucketsAgainstPending(item.pendingEvents ?? [], event.matchedBuckets, item.rule)
    if (!filteredBuckets.length) return { jobId: item.id, status: 'duplicate' }
    queuedEvent = { ...event, matchedBuckets: filteredBuckets, receivedAt: event.receivedAt ?? now }
  }
  item.pendingEvents = isNewsEventRule(item.rule)
    ? prunePendingEventsFairly([...(item.pendingEvents ?? []), queuedEvent], MAX_PENDING_EVENTS, item.rule)
    : [...(item.pendingEvents ?? []), queuedEvent].slice(-MAX_PENDING_EVENTS)
  const run = drainEvent(item, delegation)
  if (!run) save()
  scheduleNextWake()
  return { jobId: item.id, status: run ? 'started' : 'queued', runId: run?.id, pending: item.pendingEvents.length }
}

function drainEvent(item: ScheduledJob, delegation = item.delegation) {
  if (item.rule.kind !== 'event' || !item.enabled || !item.pendingEvents?.length) return
  const arrivals = item.pendingEvents.filter((event) => !ownPrivateReply(item, event))
  if (arrivals.length !== item.pendingEvents.length) { item.pendingEvents = arrivals; save(); if (!arrivals.length) return }
  const now = Date.now(), last = item.eventClaims?.at(-1)
  if ((item.until && now >= Date.parse(item.until)) || (item.maxOccurrences && (item.occurrences ?? 0) >= item.maxOccurrences)) {
    item.pendingEvents = []; bump(item); saveJobs(); return
  }
  if (!inWindow(item.window, now) || (last && now - Date.parse(last.at) < item.rule.cooldownSeconds * 1000)) return
  if (isEmployeeInBackoff(item.action.employeeId, now)) return
  if (state.runs.some((r) => r.status === 'running' && r.action.employeeId === item.action.employeeId)) { noteEmployeeBusy(item.action.employeeId, now); return }
  const planner = delegation?.requestedBy ?? { kind: 'operator' as const }
  let events: ScheduleEvent[], remaining: ScheduleEvent[], triggerSummary: string | undefined
  if (isNewsEventRule(item.rule)) {
    const newsBatchCap = Math.max(100, item.rule.minCount ?? 100, ...(item.rule.branches?.map((b) => b.minCount ?? 1) ?? []))
    if (!selectReadyNewsBatch(item, now, newsBatchCap)) return
    try { validateDelegation(delegation, item.action.employeeId) }
    catch (error) { Object.assign(item, { enabled: false, nextAt: null, disabledReason: 'authorization_revoked' }); bump(item); save(); console.error('[Plan event authorization revoked]', errorText(error)); return }
    const target = { kind: 'agent' as const, employeeId: item.action.employeeId }
    const authorized = item.pendingEvents.filter((ev) => canReadScheduleEvent(ev, target) && canReadScheduleEvent(ev, planner))
    if (authorized.length !== item.pendingEvents.length) { item.pendingEvents = authorized; save(); if (!authorized.length) return }
    const batch = selectReadyNewsBatch(item, now, newsBatchCap)
    if (!batch) return
    events = batch.events; remaining = batch.remaining
    if (item.rule.event === 'news.arrived' || ruleHasBatchingOrFilters(item.rule)) triggerSummary = batch.summary
  } else {
    try { validateDelegation(delegation, item.action.employeeId) }
    catch (error) { Object.assign(item, { enabled: false, nextAt: null, disabledReason: 'authorization_revoked' }); bump(item); save(); console.error('[Plan event authorization revoked]', errorText(error)); return }
    events = item.pendingEvents.slice(0, 100); remaining = item.pendingEvents.slice(events.length)
  }
  try { assertEmployeeReady(item.action.employeeId); const release = reserveEmployee(item.action.employeeId, 'event-preflight:' + item.id); release() }
  catch { noteEmployeeBusy(item.action.employeeId, now); return }
  employeeRetryAfter.delete(item.action.employeeId)
  item.pendingEvents = remaining
  const at = stamp()
  item.eventClaims = pruneEventClaims([...(item.eventClaims ?? []), ...events.map((e) => ({ id: eventKey(e), at }))])
  item.occurrences = (item.occurrences ?? 0) + 1; bump(item)
  const run = record({ ...item, delegation }, 'event', at); run.event = events[0]; run.events = events
  if (triggerSummary) run.triggerSummary = triggerSummary
  if (isNewsEventRule(item.rule)) grantEphemeralAccessForDrainedNews(item.action.employeeId, events, planner)
  run.action.prompt += '\n\n' + scheduleEventPrompt(events, triggerSummary)
  save(run); launch(item, run); return run
}

export function notifyScheduleEvent(event: ScheduleEvent, authorId?: string) {
  if (!ready || loadError) return
  const grouped = event.type === 'message.received' && event.conversation?.startsWith('group:') && event.messageId
  const message = grouped ? chatMessageIndex(event.conversation!.slice(6)).byId.get(event.messageId!) : undefined
  for (const item of state.jobs) {
    const rule = item.rule
    if (!item.enabled || rule.kind !== 'event' || rule.event !== event.type || item.action.employeeId === authorId || ownPrivateReply(item, event)) continue
    if ((rule.channelId && rule.channelId !== event.channelId) || (rule.conversation && rule.conversation !== event.conversation) || (rule.employeeId && rule.employeeId !== event.employeeId) || (rule.monitorId && rule.monitorId !== event.monitorId)) continue
    if (message && (!canReadGroupMessage(message, { kind: 'agent', employeeId: item.action.employeeId }) || (item.delegation && !canReadGroupMessage(message, item.delegation.requestedBy)))) continue
    try { validateDelegation(item.delegation, item.action.employeeId) }
    catch (error) { Object.assign(item, { enabled: false, nextAt: null, disabledReason: 'authorization_revoked' }); bump(item); save(); console.error('[Plan event authorization revoked]', errorText(error)); continue }
    try { claimEvent(item, event, item.delegation, { deferIfNotReady: true }) } catch (error) { console.error('[Plan event transient]', errorText(error)) }
  }
}

export function notifyNewsArrived(fact: NewsArrivalFact, authorId?: string) {
  const canonicalFactChannel = canonicalChannelId(fact.channelId)
  notifyNewChannelPost(canonicalFactChannel, fact.id, fact.title ?? '')
  if (!ready || loadError) return
  const normalizedFact: NewsArrivalFact = { ...fact, channelId: canonicalFactChannel }
  const previewData = {
    ...(normalizedFact.channelName ? { channelName: normalizedFact.channelName } : {}), platform: normalizedFact.plugin, sourceId: normalizedFact.sourceId, sourceName: normalizedFact.sourceName,
    ...(normalizedFact.authorName ? { authorName: normalizedFact.authorName } : {}), ...(normalizedFact.title ? { title: normalizedFact.title.slice(0, 220) } : {}),
    ...(normalizedFact.url ? { url: normalizedFact.url } : {}), publishedAt: normalizedFact.publishedAt, ...(normalizedFact.hasMedia ? { hasMedia: true } : {}), ...(normalizedFact.hasLinks ? { hasLinks: true } : {}),
  }
  for (const item of state.jobs) {
    const rule = item.rule
    if (!item.enabled || rule.kind !== 'event' || (rule.event !== 'news.arrived' && rule.event !== 'channel.posted') || item.action.employeeId === authorId) continue
    if (item.action.channelId && canonicalChannelId(item.action.channelId) === canonicalFactChannel) continue
    if (rule.event === 'channel.posted' && canonicalChannelId(rule.channelId ?? '') !== canonicalFactChannel) continue
    try { validateDelegation(item.delegation, item.action.employeeId) }
    catch (error) { Object.assign(item, { enabled: false, nextAt: null, disabledReason: 'authorization_revoked' }); bump(item); save(); console.error('[Plan event authorization revoked]', errorText(error)); continue }
    const planner = item.delegation?.requestedBy ?? { kind: 'operator' as const }, target = { kind: 'agent' as const, employeeId: item.action.employeeId }
    if (channelSourceLevel(canonicalFactChannel, normalizedFact.sourceId, target) === 'none' || channelSourceLevel(canonicalFactChannel, normalizedFact.sourceId, planner) === 'none') continue
    const matchedBuckets = matchNewsRule(rule, normalizedFact, canonicalChannelId)
    if (!matchedBuckets.length) continue
    const event: ScheduleEvent = {
      type: rule.event, channelId: canonicalFactChannel, id: normalizedFact.id, sourceId: normalizedFact.sourceId, platform: normalizedFact.plugin,
      ...(normalizedFact.authorName ? { authorName: normalizedFact.authorName } : {}), receivedAt: normalizedFact.receivedAt, matchedBuckets, data: previewData,
    }
    try { claimEvent(item, event, item.delegation, { deferIfNotReady: true }) } catch (error) { console.error('[Plan news event transient]', errorText(error)) }
  }
}

export const notifyChannelSchedule = (channelId: string, id: string, authorId?: string) => notifyScheduleEvent({ type: 'channel.posted', channelId, id }, authorId)
export function notifySessionSchedule(employeeId: string, messageId: string, sessionId: string) {
  if (state.runs.some((r) => r.status === 'running' && r.sessionId === sessionId)) return
  notifyScheduleEvent({ type: 'session.completed', id: messageId, employeeId })
}

export async function stopScheduler() {
  ready = false; clearWakeTimer()
  unsubscribeSessionEvents?.(); unsubscribeSessionEvents = undefined
  unsubscribeStoreChanges?.(); unsubscribeStoreChanges = undefined
  deferredBusyReason.clear(); employeeRetryAfter.clear()
  const now = Date.now(), rearmOnGracefulStop = new Map<string, { jobId: string; scheduledAt: string }>()
  for (const runId of active.keys()) {
    const run = state.runs.find((r) => r.id === runId && r.status === 'running')
    if (!run || run.trigger !== 'scheduled' || deletingJobs.has(run.jobId)) continue
    const item = state.jobs.find((j) => j.id === run.jobId)
    if (!item || !item.enabled || item.rule.kind === 'event') continue
    const dueMs = Date.parse(run.scheduledAt)
    if (!Number.isFinite(dueMs) || now - dueMs > item.graceSeconds * 1000 || (item.until && now >= Date.parse(item.until))) continue
    rearmOnGracefulStop.set(run.id, { jobId: item.id, scheduledAt: run.scheduledAt })
  }
  for (const item of active.values()) { clearTimeout(item.timeout); item.controller.abort(new Error('Service is stopping')) }
  if (active.size > 0) {
    let graceTimer: ReturnType<typeof setTimeout> | undefined
    const timedOut = await Promise.race([
      Promise.all([...active.values()].map((item) => item.done)).then(() => false),
      new Promise<true>((resolve) => { graceTimer = setTimeout(() => resolve(true), STOP_GRACE_TIMEOUT_MS); graceTimer.unref?.() }),
    ]).finally(() => { if (graceTimer) clearTimeout(graceTimer) })
    if (timedOut) {
      for (const runId of [...active.keys()]) {
        const run = state.runs.find((r) => r.id === runId && r.status === 'running')
        if (run) finish(run, 'cancelled', 'Service is stopping')
        active.delete(runId)
      }
    }
  }
  clearBackgroundSync(file)
  if (rearmOnGracefulStop.size) {
    let jobsRequeued = false
    const settledNow = Date.now()
    for (const [runId, { jobId, scheduledAt }] of rearmOnGracefulStop) {
      const item = state.jobs.find((j) => j.id === jobId)
      if (!item || !item.enabled || item.rule.kind === 'event' || deletingJobs.has(jobId)) continue
      const dueMs = Date.parse(scheduledAt)
      if (!Number.isFinite(dueMs) || settledNow - dueMs > item.graceSeconds * 1000 || (item.until && settledNow >= Date.parse(item.until))) continue
      const finishedRun = state.runs.find((r) => r.id === runId)
      if (finishedRun?.status === 'cancelled' && finishedRun.message === 'Service is stopping') {
        item.nextAt = scheduledAt; item.occurrences = Math.max(0, (item.occurrences ?? 1) - 1); bump(item); jobsRequeued = true
      }
    }
    if (jobsRequeued) {
      state.runs = pruneRunsInMemory(state.runs)
      atomicJson(file, { version: 1, jobs: state.jobs, runs: [] }, false, true)
    }
  }
  await runLog.drainAndFlushSync()
}

export async function scheduleRequest(method: string, args: Record<string, any>) {
  if (method === 'schema') return buildScheduleSchemaResponse(stamp())
  if (method === 'preview' && args.id !== undefined && args.spec !== undefined) throw Error('Choose a saved schedule ID or a spec, not both')
  if (method === 'preview' && args.patch !== undefined && args.id === undefined) throw Error('A draft preview patch requires a saved schedule ID')
  const rawSpec = args.spec
  if (args.spec) args = { ...args, spec: normalizeInput(args.spec) }
  if (args.patch) args = { ...args, patch: normalizeInput(args.patch, true) }
  const context = requestContext()
  authorize('schedule.' + method, args)
  if (args.employee === 'self') { if (context.principal.kind !== 'agent') throw Error('self requires an employee identity'); args = { ...args, employee: context.principal.employeeId } }
  const visible = (item: ScheduledJob | ScheduleRun) => scheduleAccess(item).read
  if (method === 'delete' && args.ids !== undefined) {
    if (args.id !== undefined || !Array.isArray(args.ids) || !args.ids.length || args.ids.length > 100 || args.ids.some((id: unknown) => typeof id !== 'string' || !id) || new Set(args.ids).size !== args.ids.length) throw Error('Choose id or 1–100 unique ids')
    if (Object.keys(args).some((key) => !['ids', 'expectedRevisions'].includes(key))) throw Error('Unknown batch deletion field')
    const revisions = args.expectedRevisions
    if (revisions !== undefined && (!revisions || typeof revisions !== 'object' || Array.isArray(revisions) || Object.keys(revisions).length !== args.ids.length || args.ids.some((id: string) => !Object.hasOwn(revisions, id)))) throw Error('expectedRevisions must contain exactly the selected IDs')
    requireReady()
    const selected: ScheduledJob[] = args.ids.map((id: string) => job(id))
    for (const item of selected) { assertScheduleAction('delete', item); revisionCheck(item, revisions?.[item.id]) }
    const continuingRunIds = await deleteJobs(selected)
    return { deleted: true, ids: selected.map((item) => item.id), count: selected.length, ...(continuingRunIds.length ? { continuingRunIds } : {}) }
  }
  if (args.expectedRevisions !== undefined) throw Error('expectedRevisions requires ids')
  const target = args.id ? (method === 'cancel' ? state.runs.find((run) => run.id === args.id) : state.jobs.find((j) => j.id === args.id)) : undefined
  if (target) assertScheduleAction(method === 'preview' ? (args.patch ? 'update' : 'get') : method, target)
  if (args.spec?.action?.employeeId) authorize('schedule.' + method, args, args.spec.action.employeeId, context)
  if (args.patch?.action?.employeeId) authorize('schedule.' + method, args, args.patch.action.employeeId, context)
  if (target && method !== 'cancel') revisionCheck(target as ScheduledJob, args.expectedRevision)
  const finishInteraction = beginManagementInteraction('schedule.' + method, args.spec?.action?.employeeId ?? target?.action.employeeId ?? args.employee, context)
  try {
    if (method === 'status' && context.principal.kind !== 'operator') return { running: ready && !loadError, jobs: state.jobs.filter(visible).length, active: state.runs.filter((run) => visible(run) && run.status === 'running').map((run) => run.id) }
    if (method === 'status') return { running: ready && !loadError, error: loadError, jobs: state.jobs.length, enabled: state.jobs.filter((j) => j.enabled && (j.nextAt || (j.rule.kind === 'event' && (!j.until || Date.parse(j.until) > Date.now()) && (!j.maxOccurrences || (j.occurrences ?? 0) < j.maxOccurrences)))).length, active: [...active.keys()], file }
    requireReady()
    switch (method) {
      case 'list': return state.jobs.filter(visible).filter((j) => (!args.employee || j.action.employeeId === args.employee) && (!args.source || j.source === args.source)).map((item) => projectJobForCaller(item, context.principal))
      case 'get': return projectJobForCaller(job(args.id), context.principal)
      case 'create': {
        if (!args.spec || typeof args.spec !== 'object' || Array.isArray(args.spec)) throw Error('schedule.create requires args.spec: {name, action:{type:"agent", employeeId, prompt}, rule or afterSeconds}. clientRequestId belongs beside spec. Read api.describe schedule.create.')
        assertEmployeeReady(args.spec?.action?.employeeId)
        const key = args.clientRequestId
        if (key !== undefined && (typeof key !== 'string' || !key.trim() || key.length > 160)) throw Error('clientRequestId must be 1–160 characters')
        const fingerprint = createHash('sha256').update(JSON.stringify(stable(rawSpec))).digest('hex')
        if (key) {
          const previous = state.jobs.find((item) => item.clientRequestId === key && JSON.stringify(item.createdBy ?? item.delegation?.requestedBy ?? { kind: 'operator' }) === JSON.stringify(context.principal))
          if (previous) {
            if (!visible(previous)) throw Error('Creation key belongs to a schedule outside your current scope')
            if (previous.requestFingerprint !== fingerprint) throw Error('clientRequestId already used with different content')
            return projectJobForCaller(previous, context.principal)
          }
        }
        const graceExplicit = args.spec.graceSeconds !== undefined
        const spec = validate(args.spec), nextAt = future(spec), now = stamp()
        const item: ScheduledJob = { ...spec, ...(graceExplicit ? { graceExplicit: true } : {}), delegation: scheduleDelegation(spec.action, spec.rule), id: `job_${randomUUID()}`, createdAt: now, updatedAt: now, nextAt, revision: 1, occurrences: 0, createdBy: context.principal, ...(key ? { clientRequestId: key, requestFingerprint: fingerprint } : {}) }
        state.jobs.push(item); save(); wakeScheduler(item.action.employeeId); return projectJobForCaller(item, context.principal)
      }
      case 'update': {
        const item = job(args.id)
        if (state.runs.some((r) => r.jobId === item.id && r.status === 'running')) throw new Error('Cancel the active run before updating its schedule')
        const orphan = !scheduleAccess(item).exists && args.patch.action === undefined && !(args.patch.enabled ?? item.enabled)
        const nextGraceExplicit = args.patch.graceSeconds !== undefined ? true : Boolean(item.graceExplicit)
        const spec = validate(mergeSchedulePatch(item, args.patch), orphan)
        if (spec.action.employeeId !== item.action.employeeId || JSON.stringify(stable(spec.rule)) !== JSON.stringify(stable(item.rule))) item.pendingEvents = []
        const timing = (value: ScheduleSpec) => JSON.stringify(stable([value.rule, value.window ?? null, value.until ?? null, value.maxOccurrences ?? null, value.enabled]))
        const rescheduled = timing(spec) !== timing(item), nextAt = rescheduled ? future(spec) : item.nextAt
        if (rescheduled && spec.maxOccurrences && (item.occurrences ?? 0) >= spec.maxOccurrences && spec.enabled) throw Error('Occurrence limit reached; increase or clear maxOccurrences to resume')
        deferredBusyReason.delete(item.id)
        Object.assign(item, spec, { graceExplicit: nextGraceExplicit || undefined, delegation: orphan ? item.delegation : scheduleDelegation(spec.action, spec.rule), nextAt, disabledReason: orphan ? 'employee_removed' : undefined })
        bump(item); save(); wakeScheduler(item.action.employeeId); return projectJobForCaller(item, context.principal)
      }
      case 'pause': { const item = job(args.id); deferredBusyReason.delete(item.id); item.enabled = false; bump(item); save(); scheduleNextWake(); return projectJobForCaller(item, context.principal) }
      case 'resume': {
        const item = job(args.id), spec = validate({ ...item, enabled: true }), nextAt = future(spec)
        const delegation = scheduleDelegation(spec.action, spec.rule); validateDelegation(delegation, spec.action.employeeId)
        if (item.maxOccurrences && (item.occurrences ?? 0) >= item.maxOccurrences) throw Error('Occurrence limit reached; increase or clear maxOccurrences first')
        if (isNewsEventRule(spec.rule) && item.pendingEvents?.length) {
          const nowMs = Date.now(), targetPrincipal = { kind: 'agent' as const, employeeId: spec.action.employeeId }
          item.pendingEvents = item.pendingEvents.filter((ev) => canReadScheduleEvent(ev, targetPrincipal) && canReadScheduleEvent(ev, delegation.requestedBy)).map((ev) => ({ ...ev, receivedAt: nowMs }))
        }
        deferredBusyReason.delete(item.id)
        Object.assign(item, spec, { delegation, nextAt, disabledReason: undefined }); bump(item); save(); wakeScheduler(item.action.employeeId)
        return projectJobForCaller(item, context.principal)
      }
      case 'delete': { const continuingRunIds = await deleteJobs([job(args.id)]); return { deleted: true, ...(continuingRunIds.length ? { continuingRunIds } : {}) } }
      case 'preview': {
        if (args.patch && !args.id) throw Error('A draft preview patch requires a saved schedule ID')
        const saved = args.id ? job(args.id) : undefined
        const spec = saved ? (args.patch ? validate(mergeSchedulePatch(saved, args.patch)) : saved) : validate(args.spec)
        const count = args.count ?? 5
        if (!Number.isInteger(count) || count < 1 || count > 100) throw Error('count must be 1..100')
        const remaining = spec.maxOccurrences ? Math.max(0, spec.maxOccurrences - ((spec as ScheduledJob).occurrences ?? 0)) : count
        const now = Date.now(), after = args.after ? Date.parse(instant(args.after)) : now
        if (saved) return { times: forecastSchedule({ ...saved, ...spec, ...(args.patch ? { nextAt: nextOccurrence(spec, now) } : {}) }, after, count, now) }
        return { times: remaining ? preview(spec, after, Math.min(count, remaining)) : [] }
      }
      case 'trigger': {
        if (Object.keys(args).some((key) => !['id', 'eventId'].includes(key))) throw Error('Unknown event signal field')
        const item = job(args.id)
        if (item.rule.kind !== 'event' || item.rule.event !== 'signal') throw Error('Only signal schedules accept schedule.trigger; native events are Core-owned')
        if (typeof args.eventId !== 'string' || !args.eventId.trim() || args.eventId.length > 160) throw Error('eventId must contain 1–160 characters')
        validate(item); employeeRetryAfter.delete(item.action.employeeId)
        return claimEvent(item, { type: 'signal', id: args.eventId }, scheduleDelegation(item.action, item.rule))
      }
      case 'run': {
        const item = job(args.id); assertEmployeeReady(item.action.employeeId); validate(item)
        const delegation = scheduleDelegation(item.action, item.rule); validateDelegation(delegation, item.action.employeeId)
        if (state.runs.some((r) => r.status === 'running' && r.action.employeeId === item.action.employeeId)) throw new Error('Employee already has a scheduled task')
        const run = record({ ...item, delegation }, 'manual', stamp()); saveRun(run); launch(item, run); return { ...run }
      }
      case 'history': return state.runs.filter(visible).filter((r) => (!args.id || r.jobId === args.id) && (!args.employee || r.action.employeeId === args.employee)).slice(-Math.max(1, Math.min(1000, Number(args.limit) || 50))).reverse().map((run) => projectRunForCaller(run, context.principal))
      case 'cancel': return cancel(args.id)
      default: throw new Error('Unknown scheduler method')
    }
  } finally { finishInteraction() }
}

export const listSchedules = (args: { employee?: string; source?: string } = {}) => scheduleRequest('list', args) as Promise<ScheduledJob[]>
export const createSchedule = (spec: ScheduleSpec, clientRequestId?: string) => scheduleRequest('create', { spec, ...(clientRequestId ? { clientRequestId } : {}) }) as Promise<ScheduledJob>
export const updateSchedule = (id: string, patch: Record<string, any>, expectedRevision?: number) => scheduleRequest('update', { id, patch, ...(expectedRevision !== undefined ? { expectedRevision } : {}) }) as Promise<ScheduledJob>
export const deleteSchedule = (id: string, expectedRevision?: number) => scheduleRequest('delete', { id, ...(expectedRevision !== undefined ? { expectedRevision } : {}) })
export const runScheduleNow = (id: string) => scheduleRequest('run', { id }) as Promise<ScheduleRun>

function assertScheduleAction(method: string, item: ScheduledJob | ScheduleRun) {
  const access = scheduleAccess(item), reading = ['get', 'history', 'list', 'status'].includes(method)
  if (!access.read || (!reading && !access.maintain)) throw Error('Forbidden schedule')
  if (!reading && deletingJobs.has('jobId' in item ? item.jobId : item.id)) throw Error('Schedule deletion is in progress')
  if (!reading && !['pause', 'delete', 'cancel', 'update'].includes(method) && !access.execute) throw Error('Schedule target is unavailable or outside your scheduling scope')
  if (!reading && access.exists) authorize('schedule.' + method, {}, item.action.employeeId)
}

export function scheduleCapabilities(item: ScheduledJob) {
  const allowedActions: string[] = [], blockedActions: Record<string, string> = {}
  for (const action of ['get', 'update', 'pause', 'resume', 'delete', 'preview', 'run', 'history', 'cancel', 'trigger']) {
    try {
      assertScheduleAction(action === 'preview' ? 'get' : action, item)
      const running = state.runs.some((run) => run.jobId === item.id && run.status === 'running')
      if (action === 'update' && running) throw Error('Cancel the active run before editing')
      if (action === 'cancel' && !running) throw Error('No active run')
      if (action === 'trigger' && (item.rule.kind !== 'event' || item.rule.event !== 'signal')) throw Error('Only signal event schedules can be triggered')
      if (['run', 'resume', 'trigger'].includes(action)) { assertEmployeeReady(item.action.employeeId); validate(item); validateDelegation(scheduleDelegation(item.action, item.rule), item.action.employeeId) }
      allowedActions.push('schedule.' + action)
    } catch (error) { blockedActions['schedule.' + action] = errorText(error) }
  }
  return { allowedActions, blockedActions }
}

let externalDeleteListener: ((ids: string[]) => void) | undefined
let inNotebookScheduleCascade = false
export function registerExternalScheduleDeleteListener(fn: (ids: string[]) => void) { externalDeleteListener = fn }
function persistedScheduleExists(id: string): boolean {
  if (!existsSync(file)) return false
  try { const data = JSON.parse(readFileSync(file, 'utf8')); return Array.isArray(data?.jobs) && data.jobs.some((j: any) => j?.id === id) }
  catch { return true }
}
export function canCascadeDeleteScheduleForNotebook(id: string): boolean {
  if (loadError) return false
  if (!ready) return !persistedScheduleExists(id)
  const item = state.jobs.find((j) => j.id === id)
  if (!item) return true
  try { assertScheduleAction('delete', item); return true } catch { return false }
}
export async function cascadeDeleteScheduleForNotebook(id: string): Promise<ScheduledJob | null> {
  if (loadError) throw new Error(loadError)
  if (!ready) { if (persistedScheduleExists(id)) throw new Error('Scheduler is not running'); return null }
  const item = state.jobs.find((j) => j.id === id)
  if (!item || deletingJobs.has(id)) return null
  assertScheduleAction('delete', item)
  const snapshot = structuredClone(item)
  inNotebookScheduleCascade = true
  try { await deleteJobs([item]) } finally { inNotebookScheduleCascade = false }
  return snapshot
}
export function restoreScheduleFromNotebookSnapshot(snapshot: ScheduledJob): ScheduledJob | null {
  if (loadError || !ready) return null
  const existing = state.jobs.find((j) => j.id === snapshot.id)
  if (existing) return existing
  if (!scheduleAccess(snapshot).maintain) throw Error('Forbidden schedule')
  const restored = projectRestoredNotebookSchedule(snapshot)
  bump(restored); state.jobs.push(restored); save(); wakeScheduler(restored.action.employeeId)
  return restored
}

async function deleteJobs(items: ScheduledJob[]) {
  const ids = new Set(items.map((item) => item.id)), principal = requestContext().principal
  const continuing = new Set(state.runs.filter((run) => principal.kind === 'agent' && ids.has(run.jobId) && run.status === 'running' && run.action.employeeId === principal.employeeId && run.sessionId && getLive(run.sessionId)?.currentTask?.runId === run.id).map((run) => run.id))
  for (const item of items) { deletingJobs.add(item.id); deferredBusyReason.delete(item.id); item.enabled = false; item.nextAt = null; bump(item) }
  try {
    save()
    await Promise.all(state.runs.filter((run) => ids.has(run.jobId) && run.status === 'running' && !continuing.has(run.id)).map((run) => cancel(run.id)))
    state.jobs = state.jobs.filter((item) => !ids.has(item.id)); save(); scheduleNextWake()
    if (!inNotebookScheduleCascade && externalDeleteListener) try { externalDeleteListener([...ids]) } catch {}
    return [...continuing]
  } finally { for (const id of ids) deletingJobs.delete(id) }
}

async function cancel(id: string) {
  const run = state.runs.find((r) => r.id === id)
  if (!run) throw new Error('Unknown run')
  const task = active.get(id)
  if (task) { task.controller.abort(new Error('Cancelled by user')); await task.done }
  return run
}
