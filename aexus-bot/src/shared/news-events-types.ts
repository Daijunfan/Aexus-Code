import {
  CHANNEL_PLATFORM_NAMES,
  CHANNEL_PLUGINS,
  type ChannelPlugin,
  type ChannelSocialPlugin,
} from './channels.ts'
import type { ScheduleEvent } from './scheduler'

export type NewsCountBy = 'total' | 'channel' | 'platform' | 'source'
export type NewsDedupeBy = 'post' | 'title'
export type NewsMatchMode = 'any' | 'all' | 'pool'

export const NEWS_COUNT_BY_VALUES = ['total', 'channel', 'platform', 'source'] as const
export const NEWS_DEDUPE_BY_VALUES = ['post', 'title'] as const
export const NEWS_MATCH_MODES = ['any', 'all', 'pool'] as const
export const NEWS_EVENT_PLATFORMS: readonly ChannelPlugin[] = [...CHANNEL_PLUGINS, 'employee', 'process']
export const NEWS_MAX_BRANCHES = 8
export const NEWS_MAX_MIN_COUNT = 500
export const NEWS_MAX_KEYWORDS = 32
export const NEWS_MAX_AUTHORS = 64
export const NEWS_MAX_CHANNELS = 100
export const NEWS_MAX_SOURCES = 200

export type NewsEventCondition = {
  /** Optional label shown in live radar UI and run summaries (1-80 chars). */
  label?: string
  /** Specific channel IDs to match (OR within list). */
  channelIds?: string[]
  /** Specific platforms to match (OR within list). */
  platforms?: ChannelPlugin[]
  /** Specific subscription source IDs to match (OR within list). */
  sourceIds?: string[]
  /** Author names, handles or locators (OR within list, case-insensitive, leading @ optional). */
  authors?: string[]
  /** Post title/body must contain AT LEAST ONE keyword (case-insensitive). */
  keywordsAny?: string[]
  /** Post title/body must contain ALL keywords (case-insensitive). */
  keywordsAll?: string[]
  /** Post title/body must NOT contain any excluded keyword (case-insensitive). */
  excludeKeywords?: string[]
  /** Match only posts with (true) or without (false) images/media. */
  hasMedia?: boolean
  /** Match only posts with (true) or without (false) external HTTP(S) links. */
  hasLinks?: boolean
  /** Accumulate at least N matching new posts in each bucket before waking the employee (1..500, default 1). */
  minCount?: number
  /** Bucket dimension for counting arrivals: total (default), channel, platform, or source. */
  countBy?: NewsCountBy
  /** Optional smart flush deadline in seconds (0..86400); wakes with >=1 waiting post once oldest post ages past this window. */
  maxWaitSeconds?: number
  /** Deduplication mode inside a bucket: post (default, by post ID) or title (collapse reposts sharing the same normalized title). */
  dedupeBy?: NewsDedupeBy
}

export type NewsArrivalFact = {
  id: string
  channelId: string
  channelName?: string
  sourceId: string
  sourceName: string
  sourceLocator?: string
  sourceTargetId?: string
  plugin: ChannelPlugin
  authorName?: string
  authorUrl?: string
  title: string
  body: string
  url?: string
  hasMedia: boolean
  hasLinks: boolean
  publishedAt: number
  receivedAt: number
}

export type NewsMatchedBucket = {
  branchIndex: number
  branchLabel?: string
  bucketKey: string
  bucketLabel: string
  dedupeKey: string
}

export type EventBucketProgress = {
  key: string
  label: string
  count: number
  target: number
  branchIndex: number
  branchLabel?: string
  oldestAt?: string
  maxWaitSeconds?: number
  ready: boolean
}

export type EventProgressSummary = {
  pendingTotal: number
  matchMode: NewsMatchMode
  buckets: EventBucketProgress[]
  cooldownRemainingSeconds: number
  nextFlushAt: string | null
}

export type ReadyNewsBatch = {
  events: ScheduleEvent[]
  remaining: ScheduleEvent[]
  summary: string
  matchedBuckets: string[]
}

export const NEWS_CONDITION_FIELDS = [
  'label',
  'channelIds',
  'platforms',
  'sourceIds',
  'authors',
  'keywordsAny',
  'keywordsAll',
  'excludeKeywords',
  'hasMedia',
  'hasLinks',
  'minCount',
  'countBy',
  'maxWaitSeconds',
  'dedupeBy',
] as const

export const NEWS_EVENT_RULE_FIELDS = [
  ...NEWS_CONDITION_FIELDS,
  'matchMode',
  'branches',
] as const

export function newsPlatformLabel(plugin: string, isZh = false): string {
  if ((CHANNEL_PLUGINS as readonly string[]).includes(plugin)) {
    return CHANNEL_PLATFORM_NAMES[plugin as ChannelSocialPlugin]
  }
  if (plugin === 'employee') return isZh ? '员工发布' : 'Employee'
  if (plugin === 'process') return isZh ? '外部采集' : 'Process'
  return plugin
}
