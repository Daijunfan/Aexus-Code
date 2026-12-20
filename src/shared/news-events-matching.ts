import type { ScheduleEvent, ScheduleRule, ScheduledJob } from './scheduler'
import {
  newsPlatformLabel,
  type EventBucketProgress,
  type EventProgressSummary,
  type NewsArrivalFact,
  type NewsCountBy,
  type NewsEventCondition,
  type NewsMatchedBucket,
  type NewsMatchMode,
  type ReadyNewsBatch,
} from './news-events-types.ts'
import {
  isNewsEventRule,
  normalizeAuthorToken,
  normalizeNewsTitleKey,
  ruleNewsConditions,
} from './news-events-validation.ts'

export function matchesNewsCondition(
  condition: NewsEventCondition,
  fact: NewsArrivalFact,
  canonicalizeChannelId: (id: string) => string = (id) => id,
): boolean {
  if (condition.channelIds?.length) {
    const factChannel = canonicalizeChannelId(fact.channelId)
    if (!condition.channelIds.some((id) => canonicalizeChannelId(id) === factChannel)) return false
  }
  if (condition.platforms?.length && !condition.platforms.includes(fact.plugin)) return false
  if (condition.sourceIds?.length && !condition.sourceIds.includes(fact.sourceId)) return false

  if (condition.authors?.length) {
    const candidates = [
      fact.authorName,
      fact.sourceName,
      fact.sourceLocator,
      fact.sourceTargetId,
      fact.authorUrl,
    ]
      .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
      .flatMap((v) => {
        const lower = v.trim().toLowerCase()
        const norm = normalizeAuthorToken(v)
        return norm && norm !== lower ? [lower, norm] : [lower]
      })
    const matchedAuthor = condition.authors.some((needle) => {
      const lower = needle.trim().toLowerCase()
      const norm = normalizeAuthorToken(needle)
      return candidates.some((cand) => cand === lower || (norm && (cand === norm || cand.includes(norm))))
    })
    if (!matchedAuthor) return false
  }

  if (condition.hasMedia !== undefined && fact.hasMedia !== condition.hasMedia) return false
  if (condition.hasLinks !== undefined && fact.hasLinks !== condition.hasLinks) return false

  if (
    condition.keywordsAny?.length ||
    condition.keywordsAll?.length ||
    condition.excludeKeywords?.length
  ) {
    const haystack = `${fact.title}\n${fact.body}\n${fact.authorName ?? ''}\n${fact.sourceName}`.toLowerCase()
    if (condition.excludeKeywords?.length && condition.excludeKeywords.some((kw) => haystack.includes(kw))) {
      return false
    }
    if (condition.keywordsAll?.length && !condition.keywordsAll.every((kw) => haystack.includes(kw))) {
      return false
    }
    if (condition.keywordsAny?.length && !condition.keywordsAny.some((kw) => haystack.includes(kw))) {
      return false
    }
  }

  return true
}

function buildBucketDescriptor(
  branchIndex: number,
  condition: NewsEventCondition,
  fact: NewsArrivalFact,
): { bucketKey: string; bucketLabel: string; dedupeKey: string } {
  const countBy: NewsCountBy = condition.countBy ?? 'total'
  let bucketKey = `b${branchIndex}:total`
  let bucketLabel = condition.label || 'All matched news'
  if (countBy === 'channel') {
    bucketKey = `b${branchIndex}:channel:${fact.channelId}`
    bucketLabel = fact.channelName || fact.channelId
  } else if (countBy === 'platform') {
    bucketKey = `b${branchIndex}:platform:${fact.plugin}`
    bucketLabel = newsPlatformLabel(fact.plugin)
  } else if (countBy === 'source') {
    bucketKey = `b${branchIndex}:source:${fact.sourceId}`
    bucketLabel = fact.authorName || fact.sourceName || fact.sourceId
  }
  const titleKey = condition.dedupeBy === 'title' ? normalizeNewsTitleKey(fact.title, fact.body) : ''
  const dedupeKey = titleKey ? `title:${titleKey}` : `post:${fact.id}`
  return { bucketKey, bucketLabel, dedupeKey }
}

export function matchNewsRule(
  rule: ScheduleRule,
  fact: NewsArrivalFact,
  canonicalizeChannelId: (id: string) => string = (id) => id,
): NewsMatchedBucket[] {
  const normalized = ruleNewsConditions(rule)
  if (!normalized) return []
  if (normalized.matchMode === 'pool') {
    const matched = normalized.branches.some((cond) => matchesNewsCondition(cond, fact, canonicalizeChannelId))
    if (!matched) return []
    const poolCond: NewsEventCondition = {
      label: normalized.poolConfig?.label || 'Combined news pool',
      countBy: normalized.poolConfig?.countBy ?? 'total',
      dedupeBy: normalized.poolConfig?.dedupeBy ?? 'post',
    }
    const desc = buildBucketDescriptor(0, poolCond, fact)
    return [
      {
        branchIndex: 0,
        ...(poolCond.label ? { branchLabel: poolCond.label } : {}),
        bucketKey: 'pool:' + desc.bucketKey.slice(desc.bucketKey.indexOf(':') + 1),
        bucketLabel: desc.bucketLabel,
        dedupeKey: desc.dedupeKey,
      },
    ]
  }
  const matches: NewsMatchedBucket[] = []
  for (let i = 0; i < normalized.branches.length; i++) {
    const cond = normalized.branches[i]
    if (!matchesNewsCondition(cond, fact, canonicalizeChannelId)) continue
    const desc = buildBucketDescriptor(i, cond, fact)
    matches.push({
      branchIndex: i,
      ...(cond.label ? { branchLabel: cond.label } : {}),
      ...desc,
    })
  }
  return matches
}

/** Bound pending news events fairly by evicting oldest entries from the largest bucket first so quiet resonance branches are never starved. */
export function prunePendingEventsFairly(
  pendingEvents: ScheduleEvent[],
  maxPending: number,
  rule: ScheduleRule,
): ScheduleEvent[] {
  if (pendingEvents.length <= maxPending) return pendingEvents
  const list = [...pendingEvents]
  while (list.length > maxPending) {
    const counts = new Map<string, number>()
    for (const ev of list) {
      for (const b of extractEventBuckets(ev, rule)) {
        counts.set(b.bucketKey, (counts.get(b.bucketKey) ?? 0) + 1)
      }
    }
    let largestKey = ''
    let largestCount = -1
    for (const [k, c] of counts) {
      if (c > largestCount) {
        largestCount = c
        largestKey = k
      }
    }
    const dropIdx = largestKey
      ? list.findIndex((ev) => extractEventBuckets(ev, rule).some((b) => b.bucketKey === largestKey))
      : 0
    list.splice(dropIdx >= 0 ? dropIdx : 0, 1)
  }
  return list
}

export function extractEventBuckets(event: ScheduleEvent, fallbackRule?: ScheduleRule): NewsMatchedBucket[] {
  if (Array.isArray(event.matchedBuckets) && event.matchedBuckets.length) {
    return event.matchedBuckets
  }
  // Backward-compatible fallback for legacy persisted channel.posted pendingEvents without matchedBuckets.
  const countBy = (fallbackRule?.kind === 'event' ? fallbackRule.countBy : undefined) ?? 'total'
  if (countBy === 'channel' && event.channelId) {
    return [{ branchIndex: 0, bucketKey: `b0:channel:${event.channelId}`, bucketLabel: event.channelId, dedupeKey: `post:${event.id}` }]
  }
  if (countBy === 'source' && event.sourceId) {
    return [{ branchIndex: 0, bucketKey: `b0:source:${event.sourceId}`, bucketLabel: event.authorName || event.sourceId, dedupeKey: `post:${event.id}` }]
  }
  if (countBy === 'platform' && event.platform) {
    return [{ branchIndex: 0, bucketKey: `b0:platform:${event.platform}`, bucketLabel: newsPlatformLabel(event.platform), dedupeKey: `post:${event.id}` }]
  }
  return [{ branchIndex: 0, bucketKey: 'b0:total', bucketLabel: 'All matched news', dedupeKey: `post:${event.id}` }]
}

export function filterNewBucketsAgainstPending(
  pendingEvents: ScheduleEvent[],
  candidateBuckets: NewsMatchedBucket[],
  rule: ScheduleRule,
): NewsMatchedBucket[] {
  if (!candidateBuckets.length) return []
  const seenByBucket = new Map<string, Set<string>>()
  for (const existing of pendingEvents) {
    for (const bucket of extractEventBuckets(existing, rule)) {
      let set = seenByBucket.get(bucket.bucketKey)
      if (!set) {
        set = new Set()
        seenByBucket.set(bucket.bucketKey, set)
      }
      set.add(bucket.dedupeKey)
    }
  }
  return candidateBuckets.filter((bucket) => {
    const set = seenByBucket.get(bucket.bucketKey)
    return !set || !set.has(bucket.dedupeKey)
  })
}

type BucketState = {
  branchIndex: number
  branchLabel?: string
  bucketKey: string
  bucketLabel: string
  target: number
  maxWaitSeconds?: number
  events: ScheduleEvent[]
  oldestMs: number
  ready: boolean
  reason: 'threshold' | 'maxWait' | null
}

function collectBucketStates(
  pendingEvents: ScheduleEvent[],
  rule: ScheduleRule,
  now: number,
): { matchMode: NewsMatchMode; branches: NewsEventCondition[]; buckets: BucketState[]; globalMaxWaitSeconds?: number } {
  const normalized = ruleNewsConditions(rule)
  if (!normalized) return { matchMode: 'any', branches: [], buckets: [] }
  const map = new Map<string, BucketState>()
  for (const event of pendingEvents) {
    const receivedMs = typeof event.receivedAt === 'number' && Number.isFinite(event.receivedAt) ? event.receivedAt : now
    for (const b of extractEventBuckets(event, rule)) {
      const isPool = normalized.matchMode === 'pool'
      const cond = isPool ? normalized.poolConfig : normalized.branches[b.branchIndex]
      if (!isPool && !cond) continue
      let state = map.get(b.bucketKey)
      if (!state) {
        state = {
          branchIndex: b.branchIndex,
          branchLabel: b.branchLabel ?? cond?.label,
          bucketKey: b.bucketKey,
          bucketLabel: b.bucketLabel,
          target: cond?.minCount ?? 1,
          maxWaitSeconds: cond?.maxWaitSeconds,
          events: [],
          oldestMs: receivedMs,
          ready: false,
          reason: null,
        }
        map.set(b.bucketKey, state)
      }
      state.events.push(event)
      if (receivedMs < state.oldestMs) state.oldestMs = receivedMs
    }
  }
  for (const state of map.values()) {
    if (state.events.length >= state.target) {
      state.ready = true
      state.reason = 'threshold'
    } else if (state.maxWaitSeconds && state.maxWaitSeconds > 0 && now - state.oldestMs >= state.maxWaitSeconds * 1000) {
      state.ready = true
      state.reason = 'maxWait'
    }
  }
  return {
    matchMode: normalized.matchMode,
    branches: normalized.branches,
    buckets: [...map.values()],
    globalMaxWaitSeconds: normalized.maxWaitSeconds,
  }
}

export function selectReadyNewsBatch(
  job: Pick<ScheduledJob, 'rule' | 'pendingEvents'>,
  now = Date.now(),
  maxBatchSize = 100,
): ReadyNewsBatch | null {
  const pending = job.pendingEvents ?? []
  if (!pending.length) return null
  const { matchMode, branches, buckets, globalMaxWaitSeconds } = collectBucketStates(pending, job.rule, now)
  if (!branches.length || !buckets.length) return null

  if (matchMode === 'all') {
    // AND resonance: EVERY branch must have at least one ready bucket (or all branches have >=1 post and global maxWaitSeconds expired).
    const chosenByBranch: BucketState[] = []
    let allHaveAtLeastOne = true
    let oldestAcrossBranches = Infinity
    for (let i = 0; i < branches.length; i++) {
      const branchBuckets = buckets.filter((b) => b.branchIndex === i)
      const readyBucket = branchBuckets
        .filter((b) => b.ready)
        .sort((a, b) => a.oldestMs - b.oldestMs)[0]
      if (readyBucket) {
        chosenByBranch.push(readyBucket)
        if (readyBucket.oldestMs < oldestAcrossBranches) oldestAcrossBranches = readyBucket.oldestMs
      } else {
        const largest = branchBuckets.sort((a, b) => b.events.length - a.events.length || a.oldestMs - b.oldestMs)[0]
        if (!largest || !largest.events.length) {
          allHaveAtLeastOne = false
          break
        }
        chosenByBranch.push(largest)
        if (largest.oldestMs < oldestAcrossBranches) oldestAcrossBranches = largest.oldestMs
      }
    }
    if (!allHaveAtLeastOne || chosenByBranch.length !== branches.length) return null
    const allReady = chosenByBranch.every((b) => b.ready)
    const timedOut =
      !allReady &&
      Boolean(globalMaxWaitSeconds && globalMaxWaitSeconds > 0 && now - oldestAcrossBranches >= globalMaxWaitSeconds * 1000)
    if (!allReady && !timedOut) return null

    // Fair-share selection across all resonance branches so a high-volume branch never crowds out other branches at maxBatchSize.
    const selectedIdSet = new Set<string>()
    const selected: ScheduleEvent[] = []
    const cursors = chosenByBranch.map(() => 0)
    let progressed = true
    while (selected.length < maxBatchSize && progressed) {
      progressed = false
      for (let i = 0; i < chosenByBranch.length && selected.length < maxBatchSize; i++) {
        const list = chosenByBranch[i].events
        while (cursors[i] < list.length && selectedIdSet.has(list[cursors[i]].id)) {
          cursors[i]++
        }
        if (cursors[i] < list.length) {
          const ev = list[cursors[i]++]
          selectedIdSet.add(ev.id)
          selected.push(ev)
          progressed = true
        }
      }
    }
    // Preserve original arrival order for the selected batch.
    const orderedSelected = pending.filter((ev) => selectedIdSet.has(ev.id))
    const remaining = pending.filter((ev) => !selectedIdSet.has(ev.id))
    const parts = chosenByBranch.map((b) => `${b.branchLabel || b.bucketLabel} (${b.events.length}/${b.target})`)
    return {
      events: orderedSelected,
      remaining,
      summary: `Cross-source resonance matched: ${parts.join(' AND ')}`,
      matchedBuckets: chosenByBranch.map((b) => b.bucketKey),
    }
  }

  // Single-condition or OR ('any'): pick the earliest ready bucket (preferring threshold-met over maxWait, then oldest waiting).
  const readyBuckets = buckets
    .filter((b) => b.ready)
    .sort((a, b) => {
      if (a.reason !== b.reason) return a.reason === 'threshold' ? -1 : 1
      return a.oldestMs - b.oldestMs
    })
  if (!readyBuckets.length) return null

  const winner = readyBuckets[0]
  const winnerSlice = winner.events.slice(0, maxBatchSize)
  const winnerIdSet = new Set(winnerSlice.map((ev) => ev.id))
  const remaining = pending.filter((ev) => !winnerIdSet.has(ev.id))
  const label = winner.branchLabel ? `${winner.branchLabel} · ${winner.bucketLabel}` : winner.bucketLabel
  const reasonText =
    winner.reason === 'maxWait'
      ? `${label} flushed ${winnerSlice.length} post(s) after ${winner.maxWaitSeconds}s wait`
      : `${label} reached ${winnerSlice.length}/${winner.target} new post(s)`

  return {
    events: winnerSlice,
    remaining,
    summary: reasonText,
    matchedBuckets: [winner.bucketKey],
  }
}

export function computeEventProgress(
  job: Pick<ScheduledJob, 'rule' | 'pendingEvents' | 'eventClaims'>,
  now = Date.now(),
): EventProgressSummary | null {
  if (job.rule.kind !== 'event') return null
  const lastClaim = job.eventClaims?.at(-1)
  const cooldownMs = Math.max(0, (job.rule.cooldownSeconds ?? 0) * 1000)
  const cooldownRemainingMs = lastClaim ? Math.max(0, Date.parse(lastClaim.at) + cooldownMs - now) : 0
  const pending = job.pendingEvents ?? []

  if (!isNewsEventRule(job.rule)) {
    return {
      pendingTotal: pending.length,
      matchMode: 'any',
      buckets: pending.length
        ? [
            {
              key: 'default',
              label: job.rule.event,
              count: pending.length,
              target: 1,
              branchIndex: 0,
              ready: true,
            },
          ]
        : [],
      cooldownRemainingSeconds: Math.ceil(cooldownRemainingMs / 1000),
      nextFlushAt: null,
    }
  }

  const { matchMode, branches, buckets, globalMaxWaitSeconds } = collectBucketStates(pending, job.rule, now)
  const outBuckets: EventBucketProgress[] = buckets.map((b) => ({
    key: b.bucketKey,
    label: b.bucketLabel,
    count: b.events.length,
    target: b.target,
    branchIndex: b.branchIndex,
    ...(b.branchLabel ? { branchLabel: b.branchLabel } : {}),
    oldestAt: new Date(b.oldestMs).toISOString(),
    ...(b.maxWaitSeconds ? { maxWaitSeconds: b.maxWaitSeconds } : {}),
    ready: b.ready,
  }))

  // Ensure every configured branch is visible in progress even when 0 posts have arrived yet.
  for (let i = 0; i < branches.length; i++) {
    if (!outBuckets.some((b) => b.branchIndex === i)) {
      const cond = branches[i]
      outBuckets.push({
        key: `b${i}:idle`,
        label: cond.label || (cond.countBy === 'channel' ? 'Per channel' : cond.countBy === 'platform' ? 'Per platform' : cond.countBy === 'source' ? 'Per author' : 'Matched news'),
        count: 0,
        target: cond.minCount ?? 1,
        branchIndex: i,
        ...(cond.label ? { branchLabel: cond.label } : {}),
        ...(cond.maxWaitSeconds ? { maxWaitSeconds: cond.maxWaitSeconds } : {}),
        ready: false,
      })
    }
  }

  let earliestFlushMs = Infinity
  for (const b of buckets) {
    const wait = b.maxWaitSeconds ?? (matchMode === 'all' ? globalMaxWaitSeconds : undefined)
    if (wait && wait > 0 && b.events.length > 0 && !b.ready) {
      const flushAt = b.oldestMs + wait * 1000
      if (flushAt < earliestFlushMs) earliestFlushMs = flushAt
    }
  }

  return {
    pendingTotal: pending.length,
    matchMode,
    buckets: outBuckets,
    cooldownRemainingSeconds: Math.ceil(cooldownRemainingMs / 1000),
    nextFlushAt: Number.isFinite(earliestFlushMs) ? new Date(earliestFlushMs).toISOString() : null,
  }
}
