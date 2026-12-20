import type { ScheduleRule } from './scheduler'
import { newsPlatformLabel, type NewsEventCondition } from './news-events-types.ts'
import { ruleNewsConditions } from './news-events-validation.ts'

export function describeNewsCondition(
  cond: NewsEventCondition,
  options: {
    isZh?: boolean
    channelNames?: Record<string, string>
    sourceNames?: Record<string, string>
  } = {},
): string {
  const zh = Boolean(options.isZh)
  const parts: string[] = []
  if (cond.platforms?.length) {
    parts.push(cond.platforms.map((p) => newsPlatformLabel(p, zh)).join('/'))
  }
  if (cond.channelIds?.length) {
    const names = cond.channelIds.map((id) => options.channelNames?.[id] || id)
    parts.push(zh ? `频道「${names.join('、')}」` : `channel ${names.join(', ')}`)
  }
  if (cond.sourceIds?.length) {
    const names = cond.sourceIds.map((id) => options.sourceNames?.[id] || id)
    parts.push(zh ? `订阅源「${names.join('、')}」` : `source ${names.join(', ')}`)
  }
  if (cond.authors?.length) {
    parts.push(zh ? `博主 ${cond.authors.join(' / ')}` : `author ${cond.authors.join(' / ')}`)
  }
  if (!parts.length) {
    parts.push(zh ? '全部授权新闻' : 'all authorized news')
  }
  if (cond.keywordsAll?.length) {
    parts.push(zh ? `必含[${cond.keywordsAll.join('+')}]` : `all:[${cond.keywordsAll.join('+')}]`)
  }
  if (cond.keywordsAny?.length) {
    parts.push(zh ? `含关键词[${cond.keywordsAny.join('|')}]` : `any:[${cond.keywordsAny.join('|')}]`)
  }
  if (cond.excludeKeywords?.length) {
    parts.push(zh ? `排除[${cond.excludeKeywords.join(',')}]` : `not:[${cond.excludeKeywords.join(',')}]`)
  }
  if (cond.hasMedia === true) parts.push(zh ? '含图片' : 'with media')
  if (cond.hasLinks === true) parts.push(zh ? '含链接' : 'with links')

  const n = cond.minCount ?? 1
  const countBy = cond.countBy ?? 'total'
  let threshold: string
  if (countBy === 'channel') {
    threshold = zh ? `每频道新增满 ${n} 条` : `every ${n} new per channel`
  } else if (countBy === 'platform') {
    threshold = zh ? `每平台新增满 ${n} 条` : `every ${n} new per platform`
  } else if (countBy === 'source') {
    threshold = zh ? `每博主新增满 ${n} 条` : `every ${n} new per author`
  } else {
    threshold = n === 1 ? (zh ? '有新动态即刻唤醒' : 'on every new post') : zh ? `累计新增满 ${n} 条` : `every ${n} new posts`
  }
  if (cond.maxWaitSeconds && cond.maxWaitSeconds > 0 && n > 1) {
    threshold += zh ? `（或等待 ${cond.maxWaitSeconds}s 兜底）` : ` (or ${cond.maxWaitSeconds}s flush)`
  }
  if (cond.dedupeBy === 'title') {
    threshold += zh ? '·标题去重' : ' · title dedupe'
  }
  return cond.label ? `${cond.label}: ${parts.join(' · ')} · ${threshold}` : `${parts.join(' · ')} · ${threshold}`
}

export function describeNewsEventRule(
  rule: ScheduleRule,
  options: {
    isZh?: boolean
    channelNames?: Record<string, string>
    sourceNames?: Record<string, string>
  } = {},
): string {
  const zh = Boolean(options.isZh)
  const normalized = ruleNewsConditions(rule)
  if (!normalized) return ''
  const rendered = normalized.branches.map((branch) => describeNewsCondition(branch, options))
  if (rendered.length === 1) return rendered[0]
  const joiner = normalized.matchMode === 'all' ? (zh ? ' 且(共振) ' : ' AND ') : zh ? ' 或 ' : ' OR '
  return rendered.join(joiner)
}
