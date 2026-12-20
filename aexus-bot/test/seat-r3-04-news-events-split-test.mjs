// SEAT-04 Regression Suite: Shared `news-events.ts` (`970` -> `<= 600` LOC) Split
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import ts from 'typescript'
import { fixtureCore } from './fixtures/headless-core.mjs'
import * as newsEvents from '../src/shared/news-events.ts'

const root = path.resolve(import.meta.dirname, '..')
const sharedDir = path.join(root, 'src', 'shared')
const pass = (msg) => console.log('PASS:', msg)

// =========================================================================
// Test 1: LOC Bounds & Acyclic Runtime Import Graph Guard
// =========================================================================
{
  const barrelFile = path.join(sharedDir, 'news-events.ts')
  const moduleFiles = fs
    .readdirSync(sharedDir)
    .filter((name) => /^news-events(?:-[a-z0-9-]+)?\.ts$/.test(name))
    .sort()
    .map((name) => path.join(sharedDir, name))

  assert.deepEqual(
    moduleFiles.map((f) => path.basename(f)),
    [
      'news-events-describe.ts',
      'news-events-matching.ts',
      'news-events-types.ts',
      'news-events-validation.ts',
      'news-events.ts',
    ],
    'Expected exact 5 news-events module files',
  )

  const countLoc = (file) => fs.readFileSync(file, 'utf8').split(/\r?\n/).length
  const barrelLoc = countLoc(barrelFile)
  assert.ok(barrelLoc <= 100, `Expected news-events.ts barrel <= 100 LOC, got ${barrelLoc}`)

  for (const file of moduleFiles) {
    const loc = countLoc(file)
    assert.ok(loc <= 600, `Expected ${path.basename(file)} <= 600 LOC, got ${loc}`)
  }

  // Build runtime import/export DAG across news-events*.ts (plus channels.ts / scheduler.ts) and assert 0 cycles + explicit .ts extensions on runtime relative specifiers
  const graphFiles = new Set([
    ...moduleFiles,
    path.join(sharedDir, 'channels.ts'),
    path.join(sharedDir, 'scheduler.ts'),
  ])
  const edges = new Map([...graphFiles].map((f) => [f, []]))

  for (const file of moduleFiles) {
    const source = fs.readFileSync(file, 'utf8')
    const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true)
    for (const node of sf.statements) {
      if (
        !(ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) ||
        !node.moduleSpecifier ||
        !ts.isStringLiteral(node.moduleSpecifier)
      ) {
        continue
      }
      const spec = node.moduleSpecifier.text
      if (!spec.startsWith('.')) continue

      let isTypeOnly = false
      if (ts.isImportDeclaration(node)) {
        const clause = node.importClause
        isTypeOnly = Boolean(
          clause?.isTypeOnly ||
            (clause &&
              !clause.name &&
              clause.namedBindings &&
              ts.isNamedImports(clause.namedBindings) &&
              clause.namedBindings.elements.length > 0 &&
              clause.namedBindings.elements.every((el) => el.isTypeOnly)),
        )
      } else {
        isTypeOnly = Boolean(
          node.isTypeOnly ||
            (node.exportClause &&
              ts.isNamedExports(node.exportClause) &&
              node.exportClause.elements.length > 0 &&
              node.exportClause.elements.every((el) => el.isTypeOnly)),
        )
      }
      if (isTypeOnly) continue

      assert.ok(
        spec.endsWith('.ts'),
        `Runtime relative import/export "${spec}" in ${path.basename(file)} must end with .ts for Node 24 native TS execution`,
      )
      const resolved = path.resolve(path.dirname(file), spec)
      if (graphFiles.has(resolved)) {
        edges.get(file).push(resolved)
      }
    }
  }

  let nextIdx = 0
  const stack = []
  const indices = new Map()
  const low = new Map()
  const active = new Set()
  const cycles = []
  const visit = (node) => {
    indices.set(node, nextIdx)
    low.set(node, nextIdx++)
    stack.push(node)
    active.add(node)
    for (const target of edges.get(node) ?? []) {
      if (!indices.has(target)) {
        visit(target)
        low.set(node, Math.min(low.get(node), low.get(target)))
      } else if (active.has(target)) {
        low.set(node, Math.min(low.get(node), indices.get(target)))
      }
    }
    if (low.get(node) === indices.get(node)) {
      const scc = []
      let cur
      do {
        cur = stack.pop()
        active.delete(cur)
        scc.push(path.basename(cur))
      } while (cur !== node)
      if (scc.length > 1) cycles.push(scc)
    }
  }
  for (const file of graphFiles) {
    if (!indices.has(file)) visit(file)
  }
  assert.deepEqual(cycles, [], `Expected 0 runtime cycles in news-events modules, got ${JSON.stringify(cycles)}`)
  pass('Test 1: LOC bounds (barrel <= 100 LOC, all submodules <= 600 LOC), explicit .ts extensions, and 0 circular imports')
}

// =========================================================================
// Test 2: Barrel Runtime & Type Export Parity
// =========================================================================
{
  const expectedFunctions = [
    'normalizeAuthorToken',
    'normalizeNewsTitleKey',
    'validateNewsCondition',
    'validateNewsEventFields',
    'ruleNewsConditions',
    'ruleReferencedChannelIds',
    'ruleReferencedSourceIds',
    'isNewsEventRule',
    'ruleHasBatchingOrFilters',
    'matchesNewsCondition',
    'matchNewsRule',
    'prunePendingEventsFairly',
    'extractEventBuckets',
    'filterNewBucketsAgainstPending',
    'selectReadyNewsBatch',
    'computeEventProgress',
    'describeNewsCondition',
    'describeNewsEventRule',
  ]
  for (const fnName of expectedFunctions) {
    assert.equal(typeof newsEvents[fnName], 'function', `Expected function export: ${fnName}`)
  }

  const expectedConstants = {
    NEWS_COUNT_BY_VALUES: ['total', 'channel', 'platform', 'source'],
    NEWS_DEDUPE_BY_VALUES: ['post', 'title'],
    NEWS_MATCH_MODES: ['any', 'all', 'pool'],
    NEWS_MAX_BRANCHES: 8,
    NEWS_MAX_MIN_COUNT: 500,
    NEWS_MAX_KEYWORDS: 32,
    NEWS_MAX_AUTHORS: 64,
    NEWS_MAX_CHANNELS: 100,
    NEWS_MAX_SOURCES: 200,
  }
  for (const [name, expected] of Object.entries(expectedConstants)) {
    assert.deepEqual(newsEvents[name], expected, `Mismatch for constant export: ${name}`)
  }
  assert.ok(Array.isArray(newsEvents.NEWS_EVENT_PLATFORMS) && newsEvents.NEWS_EVENT_PLATFORMS.includes('x'))
  assert.ok(newsEvents.NEWS_EVENT_PLATFORMS.includes('employee') && newsEvents.NEWS_EVENT_PLATFORMS.includes('process'))
  assert.equal(newsEvents.NEWS_CONDITION_FIELDS.length, 14)
  assert.equal(newsEvents.NEWS_EVENT_RULE_FIELDS.length, 16)

  // Verify exact set of runtime exports (no missing or unintended extra symbols)
  const expectedRuntimeKeys = [
    ...expectedFunctions,
    ...Object.keys(expectedConstants),
    'NEWS_EVENT_PLATFORMS',
    'NEWS_CONDITION_FIELDS',
    'NEWS_EVENT_RULE_FIELDS',
  ].sort()
  assert.deepEqual(Object.keys(newsEvents).sort(), expectedRuntimeKeys)

  // Verify all 9 public TypeScript types are re-exported from news-events.ts barrel
  const barrelSource = fs.readFileSync(path.join(sharedDir, 'news-events.ts'), 'utf8')
  const barrelSf = ts.createSourceFile('news-events.ts', barrelSource, ts.ScriptTarget.Latest, true)
  const exportedNames = new Set()
  for (const stmt of barrelSf.statements) {
    if (ts.isExportDeclaration(stmt) && stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
      for (const el of stmt.exportClause.elements) {
        exportedNames.add(el.name.text)
      }
    }
  }
  const expectedTypes = [
    'NewsCountBy',
    'NewsDedupeBy',
    'NewsMatchMode',
    'NewsEventCondition',
    'NewsArrivalFact',
    'NewsMatchedBucket',
    'EventBucketProgress',
    'EventProgressSummary',
    'ReadyNewsBatch',
  ]
  for (const typeName of expectedTypes) {
    assert.ok(exportedNames.has(typeName), `Expected type export ${typeName} in news-events.ts barrel`)
  }
  pass('Test 2: All 18 functions, 12 constants, and 9 TypeScript types preserved identically on news-events.ts')
}

// =========================================================================
// Test 3: Functional Edge Cases (Validation, Matching, Fair Pruning, Batching, Progress, Bilingual Describe)
// =========================================================================
{
  const {
    computeEventProgress,
    describeNewsCondition,
    describeNewsEventRule,
    extractEventBuckets,
    filterNewBucketsAgainstPending,
    isNewsEventRule,
    matchesNewsCondition,
    matchNewsRule,
    normalizeAuthorToken,
    normalizeNewsTitleKey,
    prunePendingEventsFairly,
    ruleHasBatchingOrFilters,
    ruleNewsConditions,
    ruleReferencedChannelIds,
    ruleReferencedSourceIds,
    selectReadyNewsBatch,
    validateNewsCondition,
    validateNewsEventFields,
  } = newsEvents

  // Author & title normalization
  assert.equal(normalizeAuthorToken('https://www.linkedin.com/company/OpenAI/'), 'openai')
  assert.equal(normalizeAuthorToken('@@karpathy/'), 'karpathy')
  assert.equal(
    normalizeNewsTitleKey('Launch: GPT-5 Preview! https://openai.com/blog'),
    normalizeNewsTitleKey('launch gpt 5 preview'),
  )

  // Validation edge cases: pool + branches, all < 2 branches error, channelIds rejected on channel.posted
  const poolValidated = validateNewsEventFields(
    {
      matchMode: 'pool',
      label: 'AI Radar Pool',
      minCount: 3,
      countBy: 'platform',
      maxWaitSeconds: 120,
      dedupeBy: 'title',
      branches: [
        { platforms: ['x'], keywordsAny: ['Blackwell', 'CUDA'] },
        { platforms: ['telegram'], authors: ['@karpathy'], hasLinks: true },
      ],
    },
    'news.arrived',
  )
  assert.equal(poolValidated.matchMode, 'pool')
  assert.equal(poolValidated.minCount, 3)
  assert.equal(poolValidated.countBy, 'platform')
  assert.equal(poolValidated.dedupeBy, 'title')
  assert.equal(poolValidated.branches.length, 2)
  assert.deepEqual(poolValidated.branches[0].keywordsAny, ['blackwell', 'cuda'])

  assert.throws(
    () => validateNewsEventFields({ matchMode: 'all', branches: [{ platforms: ['x'] }] }, 'news.arrived'),
    /requires at least 2 branches/,
  )
  assert.throws(
    () => validateNewsEventFields({ matchMode: 'pool', branches: [{ platforms: ['x'] }] }, 'news.arrived'),
    /requires at least 2 branches/,
  )
  assert.throws(
    () => validateNewsEventFields({ channelIds: ['ch_1'] }, 'channel.posted'),
    /channelIds is only supported on news\.arrived/,
  )
  assert.throws(
    () => validateNewsCondition({ countBy: 'platform' }, { allowedCountBy: ['total', 'source'] }),
    /countBy must be one of: total, source/,
  )

  // Rule helpers
  const poolRule = {
    kind: 'event',
    event: 'news.arrived',
    cooldownSeconds: 30,
    ...poolValidated,
    branches: [
      { ...poolValidated.branches[0], channelIds: ['ch_x'], sourceIds: ['src_x'] },
      { ...poolValidated.branches[1], channelIds: ['ch_tg'], sourceIds: ['src_tg'] },
    ],
  }
  assert.equal(isNewsEventRule(poolRule), true)
  assert.equal(ruleHasBatchingOrFilters(poolRule), true)
  assert.deepEqual(ruleReferencedChannelIds(poolRule), ['ch_x', 'ch_tg'])
  assert.deepEqual(ruleReferencedSourceIds(poolRule), ['src_x', 'src_tg'])
  assert.equal(ruleNewsConditions(poolRule)?.poolConfig?.minCount, 3)

  // matchNewsRule: pool vs all vs any
  const makeFact = (overrides) => ({
    id: 'post_1',
    channelId: 'ch_x',
    channelName: 'X Feed',
    sourceId: 'src_x',
    sourceName: 'Tech Feed',
    plugin: 'x',
    authorName: 'Karpathy',
    title: 'Blackwell CUDA Kernel Benchmarks',
    body: 'Detailed results https://example.com',
    hasMedia: false,
    hasLinks: true,
    publishedAt: 1_000,
    receivedAt: 1_000,
    ...overrides,
  })

  assert.equal(
    matchesNewsCondition({ channelIds: ['CANON_CH'] }, makeFact({ channelId: 'alias_ch' }), () => 'CANON_CH'),
    true,
  )

  const poolBuckets = matchNewsRule(poolRule, makeFact({ id: 'p1' }))
  assert.equal(poolBuckets.length, 1)
  assert.equal(poolBuckets[0].bucketKey, 'pool:platform:x')
  assert.ok(poolBuckets[0].dedupeKey.startsWith('title:'))

  const orRule = {
    kind: 'event',
    event: 'news.arrived',
    cooldownSeconds: 0,
    matchMode: 'any',
    branches: [
      { label: 'X Branch', platforms: ['x'], minCount: 2 },
      { label: 'Keyword Branch', keywordsAny: ['blackwell'], minCount: 2 },
    ],
  }
  const orBuckets = matchNewsRule(orRule, makeFact({ id: 'p_both' }))
  assert.equal(orBuckets.length, 2)
  assert.deepEqual(
    orBuckets.map((b) => b.bucketKey),
    ['b0:total', 'b1:total'],
  )

  // Deduplication filter against pending events
  const existingPending = [
    {
      id: 'p1',
      type: 'news.arrived',
      receivedAt: 1_000,
      matchedBuckets: poolBuckets,
    },
  ]
  const dupBuckets = matchNewsRule(poolRule, makeFact({ id: 'p2_repost' }))
  assert.deepEqual(filterNewBucketsAgainstPending(existingPending, dupBuckets, poolRule), [])

  // Legacy fallback extractEventBuckets
  const legacyBuckets = extractEventBuckets(
    { id: 'leg_1', type: 'channel.posted', platform: 'telegram', receivedAt: 1_000 },
    { kind: 'event', event: 'channel.posted', cooldownSeconds: 0, countBy: 'platform' },
  )
  assert.equal(legacyBuckets[0].bucketKey, 'b0:platform:telegram')
  assert.equal(legacyBuckets[0].bucketLabel, 'Telegram')

  // Fair pruning: quiet resonance branch is never starved by noisy branch
  const andRule = {
    kind: 'event',
    event: 'news.arrived',
    cooldownSeconds: 15,
    matchMode: 'all',
    maxWaitSeconds: 60,
    branches: [
      { label: 'Noisy X', platforms: ['x'], minCount: 2, countBy: 'platform' },
      { label: 'Quiet Reddit', platforms: ['reddit'], minCount: 2, countBy: 'platform' },
    ],
  }
  const pendingForPrune = [
    ...Array.from({ length: 8 }, (_, idx) => ({
      id: `x_${idx}`,
      type: 'news.arrived',
      receivedAt: 1_000 + idx,
      matchedBuckets: [
        { branchIndex: 0, branchLabel: 'Noisy X', bucketKey: 'b0:platform:x', bucketLabel: 'X', dedupeKey: `post:x_${idx}` },
      ],
    })),
    {
      id: 'r_quiet',
      type: 'news.arrived',
      receivedAt: 1_005,
      matchedBuckets: [
        { branchIndex: 1, branchLabel: 'Quiet Reddit', bucketKey: 'b1:platform:reddit', bucketLabel: 'Reddit', dedupeKey: 'post:r_quiet' },
      ],
    },
  ]
  const pruned = prunePendingEventsFairly(pendingForPrune, 4, andRule)
  assert.equal(pruned.length, 4)
  assert.ok(pruned.some((ev) => ev.id === 'r_quiet'), 'Quiet branch event must survive fair pruning')

  // selectReadyNewsBatch: global maxWaitSeconds flush & fair-share round-robin on AND resonance
  assert.equal(selectReadyNewsBatch({ rule: andRule, pendingEvents: pruned }, 20_000, 3), null)
  const flushedAndBatch = selectReadyNewsBatch({ rule: andRule, pendingEvents: pruned }, 70_000, 3)
  assert.ok(flushedAndBatch, 'Expected AND rule to flush once global maxWaitSeconds expires')
  assert.equal(flushedAndBatch.events.length, 3)
  assert.ok(flushedAndBatch.events.some((ev) => ev.id === 'r_quiet'), 'Fair-share round-robin must include quiet branch')
  assert.equal(flushedAndBatch.remaining.length, 1)

  // Single-branch maxWaitSeconds flush
  const waitRule = {
    kind: 'event',
    event: 'news.arrived',
    cooldownSeconds: 20,
    label: 'Slow Source',
    minCount: 5,
    maxWaitSeconds: 30,
  }
  const singleWaiting = [
    {
      id: 'w_1',
      type: 'news.arrived',
      receivedAt: 10_000,
      matchedBuckets: [{ branchIndex: 0, branchLabel: 'Slow Source', bucketKey: 'b0:total', bucketLabel: 'Slow Source', dedupeKey: 'post:w_1' }],
    },
  ]
  const progressBefore = computeEventProgress(
    {
      rule: waitRule,
      pendingEvents: singleWaiting,
      eventClaims: [{ id: 'c1', at: new Date(15_000).toISOString(), count: 1 }],
    },
    20_000,
  )
  assert.equal(progressBefore?.pendingTotal, 1)
  assert.equal(progressBefore?.cooldownRemainingSeconds, 15)
  assert.equal(progressBefore?.nextFlushAt, new Date(40_000).toISOString())

  const singleFlushed = selectReadyNewsBatch({ rule: waitRule, pendingEvents: singleWaiting }, 40_000)
  assert.ok(singleFlushed?.summary.includes('flushed 1 post(s) after 30s wait'))

  // Bilingual describeNewsCondition & describeNewsEventRule
  const descCondEn = describeNewsCondition(
    {
      label: 'GPU Watch',
      platforms: ['x', 'employee'],
      channelIds: ['ch1'],
      authors: ['karpathy'],
      keywordsAll: ['cuda'],
      excludeKeywords: ['spam'],
      hasMedia: true,
      hasLinks: true,
      minCount: 3,
      countBy: 'platform',
      maxWaitSeconds: 60,
      dedupeBy: 'title',
    },
    { isZh: false, channelNames: { ch1: 'Hardware' } },
  )
  assert.ok(descCondEn.includes('GPU Watch: X/Employee · channel Hardware'))
  assert.ok(descCondEn.includes('every 3 new per platform (or 60s flush) · title dedupe'))

  const descZh = describeNewsEventRule(andRule, { isZh: true })
  const descEn = describeNewsEventRule(andRule, { isZh: false })
  assert.ok(descZh.includes('且(共振)') && descZh.includes('每平台新增满 2 条'))
  assert.ok(descEn.includes(' AND ') && descEn.includes('every 2 new per platform'))
  pass('Test 3: Validation, pool/OR/AND matching, fair pruning, round-robin & maxWait batching, progress, and EN/ZH descriptions')
}

// =========================================================================
// Test 4: Isolated Core End-to-End news.arrived Matching, Progress & Triggering
// =========================================================================
{
  const f = await fixtureCore()
  const tempRoot = f.temp
  try {
    const rpc = async (cmd, args = {}) => {
      const res = await f.request(null, cmd, args)
      assert.ok(res.ok, `${cmd} failed: ${res.error}`)
      return res.data
    }

    const sec = await f.create('Radar Chief', 'secretary')
    const ch = await rpc('channel.create', {
      name: 'AI Pulse',
      engine: { kind: 'external', location: 'local', name: 'Pulse Collector' },
    })
    const srcX = await rpc('channel.source-add', {
      plugin: 'x',
      locator: '@ai_pulse_x',
      name: 'Pulse X',
      channelId: ch.id,
    })
    const srcTg = await rpc('channel.source-add', {
      plugin: 'telegram',
      locator: 't.me/ai_pulse_tg',
      name: 'Pulse TG',
      channelId: ch.id,
    })

    const job = await rpc('schedule.create', {
      spec: {
        name: 'Pool +2 Digest',
        action: { type: 'agent', employeeId: sec.id, prompt: 'Summarize the 2 pooled arrivals.' },
        rule: {
          kind: 'event',
          event: 'news.arrived',
          cooldownSeconds: 0,
          matchMode: 'pool',
          label: 'AI Pool',
          minCount: 2,
          dedupeBy: 'title',
          branches: [
            { platforms: ['x'], keywordsAny: ['blackwell'] },
            { platforms: ['telegram'], keywordsAny: ['cuda'] },
          ],
        },
      },
    })
    assert.equal(job.rule.matchMode, 'pool')

    await rpc('channel.publish', {
      sourceId: srcX.id,
      externalId: 'pool-1',
      publishedAt: Date.now() - 3000,
      title: 'Blackwell Ultra Architecture',
      body: 'First arrival',
    })
    // Duplicate normalized title must be collapsed by title dedupe inside the pool bucket
    await rpc('channel.publish', {
      sourceId: srcTg.id,
      externalId: 'pool-1-dup',
      publishedAt: Date.now() - 2000,
      title: 'blackwell ultra architecture!!',
      body: 'Repost with cuda benchmark details',
    })
    // Verify deduped buffer stands at 1 / 2 via schedule.get + computeEventProgress
    const midJob = await rpc('schedule.get', { id: job.id })
    assert.equal(midJob.pendingEvents.length, 1)
    assert.equal(newsEvents.computeEventProgress(midJob)?.pendingTotal, 1)

    // Distinct 2nd post crosses pool minCount=2 and wakes employee
    await rpc('channel.publish', {
      sourceId: srcTg.id,
      externalId: 'pool-2',
      publishedAt: Date.now() - 1000,
      title: 'CUDA 13 Tensor Core Guide',
      body: 'Second distinct arrival',
    })
    await f.until(
      async () => (await rpc('schedule.history', { id: job.id })).some((r) => r.status === 'succeeded'),
      'pooled news.arrived schedule run succeeded',
    )
    pass('Test 4: Isolated Core E2E pool matching, title dedupe, schedule.get + computeEventProgress, and schedule trigger')
  } finally {
    await f.close()
  }
  assert.equal(fs.existsSync(tempRoot), false, 'Isolated disposable AEXUS_BOT_HOME temp directory must be cleaned up')
}

console.log('ALL SEAT-04 TESTS PASSED')
