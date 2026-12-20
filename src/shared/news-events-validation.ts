import type { ChannelPlugin } from './channels.ts'
import type { ScheduleRule } from './scheduler'
import {
  NEWS_CONDITION_FIELDS,
  NEWS_COUNT_BY_VALUES,
  NEWS_DEDUPE_BY_VALUES,
  NEWS_EVENT_PLATFORMS,
  NEWS_MATCH_MODES,
  NEWS_MAX_AUTHORS,
  NEWS_MAX_BRANCHES,
  NEWS_MAX_CHANNELS,
  NEWS_MAX_KEYWORDS,
  NEWS_MAX_MIN_COUNT,
  NEWS_MAX_SOURCES,
  type NewsCountBy,
  type NewsDedupeBy,
  type NewsEventCondition,
  type NewsMatchMode,
} from './news-events-types.ts'

function uniqueStringArray(
  raw: unknown,
  field: string,
  maxItems: number,
  maxLength: number,
  normalize?: (value: string) => string,
): string[] | undefined {
  if (raw === undefined) return undefined
  if (!Array.isArray(raw) || raw.length > maxItems) {
    throw new Error(`${field} must be an array of up to ${maxItems} nonempty strings`)
  }
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of raw) {
    if (typeof item !== 'string' || !item.trim() || item.trim().length > maxLength) {
      throw new Error(`${field} items must be nonempty strings of 1–${maxLength} characters`)
    }
    const clean = item.trim()
    const key = normalize ? normalize(clean) : clean
    if (!key) continue
    if (!seen.has(key)) {
      seen.add(key)
      out.push(normalize ? key : clean)
    }
  }
  return out.length ? out : undefined
}

export function normalizeAuthorToken(value: string): string {
  let clean = value.trim().toLowerCase()
  clean = clean.replace(/^https?:\/\/(?:www\.)?(?:x\.com|twitter\.com|t\.me|telegram\.me|youtube\.com|reddit\.com|zhihu\.com|linkedin\.com)\//i, '')
  clean = clean.replace(/^(?:s\/|people\/|company\/|in\/|channel\/|user\/|c\/)/i, '')
  clean = clean.replace(/^@+/, '').replace(/\/+$/, '')
  return clean
}

export function normalizeNewsTitleKey(title: string, body = ''): string {
  const raw = (title || body.slice(0, 120)).trim().toLowerCase()
  if (!raw) return ''
  return raw
    .replace(/https?:\/\/\S+/g, '')
    .replace(/[\s\p{P}\p{S}]+/gu, ' ')
    .trim()
    .slice(0, 120)
}

export function validateNewsCondition(
  raw: Record<string, any>,
  options: { allowChannelIds?: boolean; allowedCountBy?: readonly NewsCountBy[] } = {},
): NewsEventCondition {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('News event condition must be an object')
  }
  const allowChannelIds = options.allowChannelIds !== false
  const allowedCountBy = options.allowedCountBy ?? NEWS_COUNT_BY_VALUES
  const out: NewsEventCondition = {}

  if (raw.label !== undefined) {
    if (typeof raw.label !== 'string' || !raw.label.trim() || raw.label.trim().length > 80) {
      throw new Error('News condition label must contain 1–80 characters')
    }
    out.label = raw.label.trim()
  }

  if (raw.channelIds !== undefined) {
    if (!allowChannelIds) throw new Error('channelIds is only supported on news.arrived event rules')
    const ids = uniqueStringArray(raw.channelIds, 'channelIds', NEWS_MAX_CHANNELS, 128)
    if (ids) out.channelIds = ids
  }

  if (raw.platforms !== undefined) {
    if (!Array.isArray(raw.platforms) || raw.platforms.length > NEWS_EVENT_PLATFORMS.length) {
      throw new Error('platforms must be an array of supported channel platforms')
    }
    const seen = new Set<ChannelPlugin>()
    const list: ChannelPlugin[] = []
    for (const p of raw.platforms) {
      if (typeof p !== 'string' || !NEWS_EVENT_PLATFORMS.includes(p as ChannelPlugin)) {
        throw new Error(`Unsupported news platform: ${String(p)}`)
      }
      if (!seen.has(p as ChannelPlugin)) {
        seen.add(p as ChannelPlugin)
        list.push(p as ChannelPlugin)
      }
    }
    if (list.length) out.platforms = list
  }

  if (raw.sourceIds !== undefined) {
    const ids = uniqueStringArray(raw.sourceIds, 'sourceIds', NEWS_MAX_SOURCES, 160)
    if (ids) out.sourceIds = ids
  }

  if (raw.authors !== undefined) {
    const authors = uniqueStringArray(raw.authors, 'authors', NEWS_MAX_AUTHORS, 120)
    if (authors) out.authors = authors
  }

  for (const field of ['keywordsAny', 'keywordsAll', 'excludeKeywords'] as const) {
    if (raw[field] !== undefined) {
      const words = uniqueStringArray(raw[field], field, NEWS_MAX_KEYWORDS, 200, (s) => s.toLowerCase())
      if (words) out[field] = words
    }
  }

  if (raw.hasMedia !== undefined) {
    if (typeof raw.hasMedia !== 'boolean') throw new Error('hasMedia must be boolean')
    out.hasMedia = raw.hasMedia
  }

  if (raw.hasLinks !== undefined) {
    if (typeof raw.hasLinks !== 'boolean') throw new Error('hasLinks must be boolean')
    out.hasLinks = raw.hasLinks
  }

  if (raw.minCount !== undefined) {
    if (!Number.isInteger(raw.minCount) || raw.minCount < 1 || raw.minCount > NEWS_MAX_MIN_COUNT) {
      throw new Error(`minCount must be an integer 1–${NEWS_MAX_MIN_COUNT}`)
    }
    if (raw.minCount > 1) out.minCount = raw.minCount
  }

  if (raw.countBy !== undefined) {
    if (typeof raw.countBy !== 'string' || !(allowedCountBy as readonly string[]).includes(raw.countBy)) {
      throw new Error(`countBy must be one of: ${allowedCountBy.join(', ')}`)
    }
    if (raw.countBy !== 'total') out.countBy = raw.countBy as NewsCountBy
  }

  if (raw.maxWaitSeconds !== undefined) {
    if (!Number.isInteger(raw.maxWaitSeconds) || raw.maxWaitSeconds < 0 || raw.maxWaitSeconds > 86400) {
      throw new Error('maxWaitSeconds must be an integer 0–86400')
    }
    if (raw.maxWaitSeconds > 0) out.maxWaitSeconds = raw.maxWaitSeconds
  }

  if (raw.dedupeBy !== undefined) {
    if (typeof raw.dedupeBy !== 'string' || !(NEWS_DEDUPE_BY_VALUES as readonly string[]).includes(raw.dedupeBy)) {
      throw new Error('dedupeBy must be post or title')
    }
    if (raw.dedupeBy !== 'post') out.dedupeBy = raw.dedupeBy as NewsDedupeBy
  }

  return out
}

export function validateNewsEventFields(
  value: Record<string, any>,
  eventType: 'channel.posted' | 'news.arrived',
): Record<string, any> {
  const isNewsArrived = eventType === 'news.arrived'
  const out: Record<string, any> = {}

  if (value.matchMode !== undefined) {
    if (!isNewsArrived) throw new Error('matchMode is only supported for news.arrived events')
    if (typeof value.matchMode !== 'string' || !(NEWS_MATCH_MODES as readonly string[]).includes(value.matchMode)) {
      throw new Error('matchMode must be any, all, or pool')
    }
    out.matchMode = value.matchMode as NewsMatchMode
  }

  if (value.branches !== undefined) {
    if (!isNewsArrived) throw new Error('branches is only supported for news.arrived events')
    if (!Array.isArray(value.branches) || !value.branches.length || value.branches.length > NEWS_MAX_BRANCHES) {
      throw new Error(`branches must contain 1–${NEWS_MAX_BRANCHES} news conditions`)
    }
    if ((out.matchMode === 'all' || out.matchMode === 'pool') && value.branches.length < 2) {
      throw new Error(`matchMode "${out.matchMode}" requires at least 2 branches`)
    }
    const allowedTop = out.matchMode === 'pool'
      ? new Set(['label', 'minCount', 'countBy', 'maxWaitSeconds', 'dedupeBy'])
      : new Set(['maxWaitSeconds'])
    const forbiddenTop = NEWS_CONDITION_FIELDS.filter(
      (f) => !allowedTop.has(f) && value[f] !== undefined,
    )
    if (forbiddenTop.length) {
      throw new Error(`Do not combine branches with top-level filter field: ${forbiddenTop[0]}`)
    }
    out.branches = value.branches.map((branch: any) => {
      if (!branch || typeof branch !== 'object' || Array.isArray(branch)) {
        throw new Error('Each branch must be a news condition object')
      }
      for (const k of Object.keys(branch)) {
        if (!(NEWS_CONDITION_FIELDS as readonly string[]).includes(k) && branch[k] !== undefined) {
          throw new Error('Unknown news branch field: ' + k)
        }
      }
      return validateNewsCondition(branch, { allowChannelIds: true })
    })
    if (out.matchMode === 'pool') {
      const poolTop = validateNewsCondition(
        {
          label: value.label,
          minCount: value.minCount,
          countBy: value.countBy,
          maxWaitSeconds: value.maxWaitSeconds,
          dedupeBy: value.dedupeBy,
        },
        { allowChannelIds: false },
      )
      Object.assign(out, poolTop)
    } else if (value.maxWaitSeconds !== undefined) {
      if (!Number.isInteger(value.maxWaitSeconds) || value.maxWaitSeconds < 0 || value.maxWaitSeconds > 86400) {
        throw new Error('maxWaitSeconds must be an integer 0–86400')
      }
      if (value.maxWaitSeconds > 0) out.maxWaitSeconds = value.maxWaitSeconds
    }
    return out
  }

  if (out.matchMode === 'all' || out.matchMode === 'pool') {
    throw new Error(`matchMode "${out.matchMode}" requires at least 2 branches`)
  }

  const cond = validateNewsCondition(value, {
    allowChannelIds: isNewsArrived,
    allowedCountBy: isNewsArrived ? NEWS_COUNT_BY_VALUES : (['total', 'source'] as const),
  })
  return { ...cond, ...(out.matchMode && out.matchMode !== 'any' ? { matchMode: out.matchMode } : {}) }
}

function pickSingleRuleCondition(rule: Extract<ScheduleRule, { kind: 'event' }>, channelIds?: string[]): NewsEventCondition {
  return {
    ...(rule.label ? { label: rule.label } : {}),
    ...(channelIds ? { channelIds } : {}),
    ...(rule.platforms ? { platforms: rule.platforms } : {}),
    ...(rule.sourceIds ? { sourceIds: rule.sourceIds } : {}),
    ...(rule.authors ? { authors: rule.authors } : {}),
    ...(rule.keywordsAny ? { keywordsAny: rule.keywordsAny } : {}),
    ...(rule.keywordsAll ? { keywordsAll: rule.keywordsAll } : {}),
    ...(rule.excludeKeywords ? { excludeKeywords: rule.excludeKeywords } : {}),
    ...(rule.hasMedia !== undefined ? { hasMedia: rule.hasMedia } : {}),
    ...(rule.hasLinks !== undefined ? { hasLinks: rule.hasLinks } : {}),
    ...(rule.minCount !== undefined ? { minCount: rule.minCount } : {}),
    ...(rule.countBy ? { countBy: rule.countBy } : {}),
    ...(rule.maxWaitSeconds !== undefined ? { maxWaitSeconds: rule.maxWaitSeconds } : {}),
    ...(rule.dedupeBy ? { dedupeBy: rule.dedupeBy } : {}),
  }
}

export function ruleNewsConditions(rule: ScheduleRule): {
  matchMode: NewsMatchMode
  branches: NewsEventCondition[]
  maxWaitSeconds?: number
  poolConfig?: Pick<NewsEventCondition, 'label' | 'minCount' | 'countBy' | 'maxWaitSeconds' | 'dedupeBy'>
} | null {
  if (rule.kind !== 'event') return null
  if (rule.event === 'channel.posted') {
    return { matchMode: 'any', branches: [pickSingleRuleCondition(rule, rule.channelId ? [rule.channelId] : undefined)] }
  }
  if (rule.event === 'news.arrived') {
    if (rule.branches?.length) {
      const matchMode = rule.matchMode ?? 'any'
      return {
        matchMode,
        branches: rule.branches,
        ...(rule.maxWaitSeconds ? { maxWaitSeconds: rule.maxWaitSeconds } : {}),
        ...(matchMode === 'pool'
          ? {
              poolConfig: {
                ...(rule.label ? { label: rule.label } : {}),
                ...(rule.minCount !== undefined ? { minCount: rule.minCount } : {}),
                ...(rule.countBy ? { countBy: rule.countBy } : {}),
                ...(rule.maxWaitSeconds ? { maxWaitSeconds: rule.maxWaitSeconds } : {}),
                ...(rule.dedupeBy ? { dedupeBy: rule.dedupeBy } : {}),
              },
            }
          : {}),
      }
    }
    return { matchMode: rule.matchMode ?? 'any', branches: [pickSingleRuleCondition(rule, rule.channelIds)] }
  }
  return null
}

export function ruleReferencedChannelIds(rule: ScheduleRule): string[] {
  if (rule.kind !== 'event') return []
  const ids = new Set<string>()
  if (rule.channelId) ids.add(rule.channelId)
  if (rule.channelIds) for (const id of rule.channelIds) ids.add(id)
  if (rule.branches) {
    for (const branch of rule.branches) {
      if (branch.channelIds) for (const id of branch.channelIds) ids.add(id)
    }
  }
  return [...ids]
}

export function ruleReferencedSourceIds(rule: ScheduleRule): string[] {
  if (rule.kind !== 'event') return []
  const ids = new Set<string>()
  if (rule.sourceIds) for (const id of rule.sourceIds) ids.add(id)
  if (rule.branches) {
    for (const branch of rule.branches) {
      if (branch.sourceIds) for (const id of branch.sourceIds) ids.add(id)
    }
  }
  return [...ids]
}

export function isNewsEventRule(rule: ScheduleRule): boolean {
  return rule.kind === 'event' && (rule.event === 'news.arrived' || rule.event === 'channel.posted')
}

export function ruleHasBatchingOrFilters(rule: ScheduleRule): boolean {
  if (rule.kind !== 'event') return false
  if (rule.event === 'news.arrived') return true
  if (rule.event !== 'channel.posted') return false
  return Boolean(
    (rule.minCount && rule.minCount > 1) ||
      (rule.countBy && rule.countBy !== 'total') ||
      (rule.maxWaitSeconds && rule.maxWaitSeconds > 0) ||
      (rule.dedupeBy && rule.dedupeBy !== 'post') ||
      rule.platforms?.length ||
      rule.sourceIds?.length ||
      rule.authors?.length ||
      rule.keywordsAny?.length ||
      rule.keywordsAll?.length ||
      rule.excludeKeywords?.length ||
      rule.hasMedia !== undefined ||
      rule.hasLinks !== undefined,
  )
}
