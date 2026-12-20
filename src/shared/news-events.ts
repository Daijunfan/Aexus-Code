export {
  NEWS_CONDITION_FIELDS,
  NEWS_COUNT_BY_VALUES,
  NEWS_DEDUPE_BY_VALUES,
  NEWS_EVENT_PLATFORMS,
  NEWS_EVENT_RULE_FIELDS,
  NEWS_MATCH_MODES,
  NEWS_MAX_AUTHORS,
  NEWS_MAX_BRANCHES,
  NEWS_MAX_CHANNELS,
  NEWS_MAX_KEYWORDS,
  NEWS_MAX_MIN_COUNT,
  NEWS_MAX_SOURCES,
  type EventBucketProgress,
  type EventProgressSummary,
  type NewsArrivalFact,
  type NewsCountBy,
  type NewsDedupeBy,
  type NewsEventCondition,
  type NewsMatchedBucket,
  type NewsMatchMode,
  type ReadyNewsBatch,
} from './news-events-types.ts'

export {
  isNewsEventRule,
  normalizeAuthorToken,
  normalizeNewsTitleKey,
  ruleHasBatchingOrFilters,
  ruleNewsConditions,
  ruleReferencedChannelIds,
  ruleReferencedSourceIds,
  validateNewsCondition,
  validateNewsEventFields,
} from './news-events-validation.ts'

export {
  computeEventProgress,
  extractEventBuckets,
  filterNewBucketsAgainstPending,
  matchesNewsCondition,
  matchNewsRule,
  prunePendingEventsFairly,
  selectReadyNewsBatch,
} from './news-events-matching.ts'

export {
  describeNewsCondition,
  describeNewsEventRule,
} from './news-events-describe.ts'
