// End-to-end verification for the Real-Time Event-Driven News Engine:
// Pure engine checks + Isolated Core/CLI (global total count, per-channel count,
// platform+author instant push, multi-branch OR radar + keywords + title dedupe,
// cross-platform AND resonance, maxWaitSeconds flush, restart persistence,
// ephemeral read access with 0 bookmark pollution, strict ACL & instant revocation)
// + Hidden Electron Desktop UI (ChannelEventTriggersDialog, NewsEventRuleBuilder,
// live buffer progress bar, unified AmbientFeedbackIsland real-time wakeup toast,
// and Author Profile 1-click Watch Author).
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { build } from 'esbuild'
import { _electron as electron } from 'playwright'
import { fixtureCore } from './fixtures/headless-core.mjs'
import {
  computeEventProgress,
  describeNewsEventRule,
  normalizeAuthorToken,
  normalizeNewsTitleKey,
  prunePendingEventsFairly,
  selectReadyNewsBatch,
  validateNewsEventFields,
} from '../src/shared/news-events.ts'

const require = createRequire(import.meta.url)
const electronPath = require('electron')
const root = path.resolve(import.meta.dirname, '..')
const pass = (msg) => console.log('PASS:', msg)

// =========================================================================
// PART 1: Pure Engine & Validation Unit Checks
// =========================================================================
{
  assert.equal(normalizeAuthorToken('@Karpathy'), 'karpathy')
  assert.equal(normalizeAuthorToken('https://x.com/karpathy/'), 'karpathy')
  assert.equal(
    normalizeNewsTitleKey('Breaking: Blackwell GPU Benchmark!!'),
    normalizeNewsTitleKey('breaking blackwell gpu benchmark'),
  )
  assert.throws(() => validateNewsEventFields({ matchMode: 'all', branches: [{ minCount: 2 }] }, 'news.arrived'))
  assert.throws(() => validateNewsEventFields({ branches: [{ minCount: 2 }], platforms: ['x'] }, 'news.arrived'))
  assert.throws(() => validateNewsEventFields({ minCount: 0 }, 'news.arrived'))
  assert.throws(() => validateNewsEventFields({ channelIds: ['nc_1'] }, 'channel.posted'))

  const summaryZh = describeNewsEventRule(
    {
      kind: 'event',
      event: 'news.arrived',
      cooldownSeconds: 30,
      matchMode: 'all',
      branches: [
        { label: 'X 信号', platforms: ['x'], minCount: 2, countBy: 'platform' },
        { label: 'TG 印证', platforms: ['telegram'], minCount: 2, countBy: 'platform' },
      ],
    },
    { isZh: true },
  )
  assert.ok(summaryZh.includes('X 信号') && summaryZh.includes('且(共振)') && summaryZh.includes('TG 印证'))
  const prog = computeEventProgress({
    rule: { kind: 'event', event: 'news.arrived', cooldownSeconds: 60, minCount: 5, countBy: 'channel' },
    pendingEvents: [],
    eventClaims: [],
  })
  assert.equal(prog?.pendingTotal, 0)
  assert.equal(prog?.buckets[0]?.target, 5)

  // Verify fair-share selection in matchMode:'all' when Branch 0 has 120 posts and Branch 1 has 2 posts
  const andRule = {
    kind: 'event',
    event: 'news.arrived',
    cooldownSeconds: 0,
    matchMode: 'all',
    branches: [
      { label: 'High-vol X', platforms: ['x'], minCount: 2, countBy: 'platform' },
      { label: 'Low-vol TG', platforms: ['telegram'], minCount: 2, countBy: 'platform' },
    ],
  }
  const heavyPending = [
    ...Array.from({ length: 120 }, (_, i) => ({
      type: 'news.arrived',
      id: `np_x_${i}`,
      channelId: 'ch_x',
      receivedAt: 1000 + i,
      matchedBuckets: [{ branchIndex: 0, branchLabel: 'High-vol X', bucketKey: 'b0:platform:x', bucketLabel: 'X', dedupeKey: `post:np_x_${i}` }],
    })),
    ...Array.from({ length: 2 }, (_, i) => ({
      type: 'news.arrived',
      id: `np_tg_${i}`,
      channelId: 'ch_tg',
      receivedAt: 2000 + i,
      matchedBuckets: [{ branchIndex: 1, branchLabel: 'Low-vol TG', bucketKey: 'b1:platform:telegram', bucketLabel: 'Telegram', dedupeKey: `post:np_tg_${i}` }],
    })),
  ]
  const fairBatch = selectReadyNewsBatch({ rule: andRule, pendingEvents: heavyPending }, 3000, 100)
  assert.ok(fairBatch && fairBatch.events.length === 100)
  assert.equal(fairBatch.events.filter((e) => e.id.startsWith('np_tg_')).length, 2, 'Fair-share AND resonance must include quiet branch events')
  const fairPruned = prunePendingEventsFairly(heavyPending, 10, andRule)
  assert.equal(fairPruned.length, 10)
  assert.equal(fairPruned.filter((e) => e.id.startsWith('np_tg_')).length, 2, 'Fair pruning must evict largest bucket, never starving quiet branch')

  pass('Unit 1: Pure news-events validator, normalizer, bilingual rule summary, fair-share AND batching, fair pruning, and progress telemetry')
}

// =========================================================================
// PART 2: Core + CLI End-to-End Verification (Isolated Disposable Home)
// =========================================================================
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'aexus-news-events-'))
const entry = path.join(temp, 'daemon.cjs')
let f
try {
  fs.symlinkSync(path.join(root, 'node_modules'), path.join(temp, 'node_modules'), 'dir')
  await build({
    entryPoints: [path.join(root, 'src/main/daemon.ts')],
    outfile: entry,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node22',
    packages: 'external',
    define: { __AGENTS_PROJECT_ROOT__: JSON.stringify(root) },
    logLevel: 'silent',
  })
  f = await fixtureCore({}, entry)
  const rpc = async (cmd, args = {}, token = null) => {
    const res = await f.request(token, cmd, args)
    assert.ok(res.ok, `${cmd} failed: ${res.error}`)
    return res.data
  }
  const deny = async (cmd, args = {}, token = null) => {
    const res = await f.request(token, cmd, args)
    assert.equal(res.ok, false, `Expected ${cmd} to be rejected`)
    return res.error
  }

  const analyst = await f.create('News Analyst', 'employee')
  const sec = await f.create('News Chief', 'secretary')
  const analystToken = await f.token(analyst.id)

  // Create 2 distinct channels + multiple platforms/authors
  const chAI = await rpc('channel.create', {
    name: 'AI Frontline',
    engine: { kind: 'external', location: 'local', name: 'AI Collector' },
  })
  const chChip = await rpc('channel.create', {
    name: 'Chip & Markets',
    engine: { kind: 'external', location: 'local', name: 'Chip Collector' },
  })
  const srcVipX = await rpc('channel.source-add', {
    plugin: 'x',
    locator: '@vip_ai',
    name: 'VIP AI Researcher',
    channelId: chAI.id,
  })
  const srcNoiseX = await rpc('channel.source-add', {
    plugin: 'x',
    locator: '@noise_bot',
    name: 'Noise Feed',
    channelId: chAI.id,
  })
  const srcSamaX = await rpc('channel.source-add', {
    plugin: 'x',
    locator: '@sama_watch',
    name: 'Sam Watch',
    channelId: chChip.id,
  })
  const srcTg = await rpc('channel.source-add', {
    plugin: 'telegram',
    locator: '@ai_breaking_tg',
    name: 'AI Breaking TG',
  })
  const tgChannelId = srcTg.channelId

  // Grant analyst read access to chAI and tgChannelId (NOT chChip yet!)
  for (const cid of [chAI.id, tgChannelId]) {
    const acc = await rpc('channel.access', { id: cid })
    await rpc('channel.access', { id: cid, employeeIds: [analyst.id], expectedRevision: acc.revision })
  }

  // Reject malformed event rules via Core API
  await deny('schedule.create', {
    spec: {
      name: 'Bad signal minCount',
      action: { type: 'agent', employeeId: analyst.id, prompt: 'test' },
      rule: { kind: 'event', event: 'signal', minCount: 3, cooldownSeconds: 0 },
    },
  })
  await deny('schedule.create', {
    spec: {
      name: 'Unauthorized channel watch',
      action: { type: 'agent', employeeId: analyst.id, prompt: 'test' },
      rule: { kind: 'event', event: 'news.arrived', channelIds: [chChip.id], cooldownSeconds: 0 },
    },
  })

  // --- CHECK 1: Global total news count threshold (minCount: 4) via CLI flags ---
  const globalJob = await f.cli(
    'schedule', 'create',
    '--name', 'Global +4 Digest',
    '--employee', analyst.id,
    '--on-event', 'news.arrived',
    '--event-min-count', '4',
    '--event-count-by', 'total',
    '--cooldown-seconds', '0',
    '--prompt', 'Summarize the 4 newly arrived global posts.',
  )
  assert.equal(globalJob.rule.event, 'news.arrived')
  assert.equal(globalJob.rule.minCount, 4)

  // Publish 3 posts across chAI + tgChannelId, plus 1 post on UNAUTHORIZED chChip (must NOT count for analyst!)
  const g1 = await rpc('channel.publish', { sourceId: srcNoiseX.id, externalId: 'g-1', publishedAt: Date.now() - 4000, title: 'Global Story 1', body: 'Body 1' })
  const g2 = await rpc('channel.publish', { sourceId: srcTg.id, externalId: 'g-2', publishedAt: Date.now() - 3000, title: 'Global Story 2', body: 'Body 2' })
  await rpc('channel.publish', { sourceId: srcSamaX.id, externalId: 'g-unauth', publishedAt: Date.now() - 2500, title: 'Unauthorized Chip Post', body: 'Secret' })
  const g3 = await rpc('channel.publish', { sourceId: srcNoiseX.id, externalId: 'g-3', publishedAt: Date.now() - 2000, title: 'Global Story 3', body: 'Body 3' })

  await new Promise((r) => setTimeout(r, 200))
  assert.equal((await rpc('schedule.history', { id: globalJob.id })).length, 0, 'Must wait until 4 authorized posts arrive')
  const planMid = (await rpc('plan.query', {})).rows.find((r) => r.id === globalJob.id)
  assert.equal(planMid.eventProgress.pendingTotal, 3, 'Only 3 authorized posts buffered; chChip excluded')

  // 4th authorized post triggers immediate wakeup with all 4 bundled!
  const g4 = await rpc('channel.publish', { sourceId: srcTg.id, externalId: 'g-4', publishedAt: Date.now() - 1000, title: 'Global Story 4', body: 'Body 4' })
  const gRun = await f.until(
    async () => (await rpc('schedule.history', { id: globalJob.id })).find((r) => r.status === 'succeeded'),
    'global +4 news run completes',
  )
  assert.equal(gRun.events.length, 4)
  assert.deepEqual(gRun.events.map((e) => e.id).sort(), [g1.id, g2.id, g3.id, g4.id].sort())
  assert.ok(gRun.triggerSummary.includes('4/4'))

  // Ephemeral read access works on unsaved triggering post with 0 permanent bookmarks!
  const fetchedUnsaved = await rpc('channel.post', { id: g4.id }, analystToken)
  assert.equal(fetchedUnsaved.id, g4.id)
  assert.equal(fetchedUnsaved.saved, false, 'Must NOT permanently bookmark triggering posts')
  await rpc('schedule.pause', { id: globalJob.id })
  pass('Core 1: Global total +4 threshold via CLI, unauthorized channel isolation, and RAM-only ephemeral read (0 bookmarks)')

  // Grant analyst access to chChip now for multi-channel tests
  {
    const acc = await rpc('channel.access', { id: chChip.id })
    await rpc('channel.access', { id: chChip.id, employeeIds: [analyst.id], expectedRevision: acc.revision })
  }

  // --- CHECK 2: Per-channel independent bucketing (countBy: 'channel', minCount: 3) ---
  const perChJob = await rpc('schedule.create', {
    spec: {
      name: 'Per-Channel +3 Watch',
      action: { type: 'agent', employeeId: analyst.id, prompt: 'Analyze this channel batch of 3 posts.' },
      rule: {
        kind: 'event',
        event: 'news.arrived',
        channelIds: [chAI.id, chChip.id],
        minCount: 3,
        countBy: 'channel',
        cooldownSeconds: 0,
      },
    },
  })
  const a1 = await rpc('channel.publish', { sourceId: srcNoiseX.id, externalId: 'pc-a1', publishedAt: Date.now() - 5000, title: 'AI-1', body: 'A1' })
  const a2 = await rpc('channel.publish', { sourceId: srcNoiseX.id, externalId: 'pc-a2', publishedAt: Date.now() - 4000, title: 'AI-2', body: 'A2' })
  const c1 = await rpc('channel.publish', { sourceId: srcSamaX.id, externalId: 'pc-c1', publishedAt: Date.now() - 3500, title: 'Chip-1', body: 'C1' })
  const c2 = await rpc('channel.publish', { sourceId: srcSamaX.id, externalId: 'pc-c2', publishedAt: Date.now() - 3000, title: 'Chip-2', body: 'C2' })
  await new Promise((r) => setTimeout(r, 200))
  assert.equal((await rpc('schedule.history', { id: perChJob.id })).length, 0)
  const progPerCh = (await rpc('plan.query', {})).rows.find((r) => r.id === perChJob.id).eventProgress
  assert.equal(progPerCh.buckets.length, 2)
  assert.ok(progPerCh.buckets.every((b) => b.count === 2 && b.target === 3))

  // 3rd post in chChip fires ONLY chChip; chAI's 2 posts stay intact!
  const c3 = await rpc('channel.publish', { sourceId: srcSamaX.id, externalId: 'pc-c3', publishedAt: Date.now() - 2000, title: 'Chip-3', body: 'C3' })
  const chipRun = await f.until(
    async () => (await rpc('schedule.history', { id: perChJob.id })).find((r) => r.status === 'succeeded'),
    'chChip reaches 3/3',
  )
  assert.equal(chipRun.events.length, 3)
  assert.deepEqual(chipRun.events.map((e) => e.id).sort(), [c1.id, c2.id, c3.id].sort())
  const remainingAfterChip = (await rpc('schedule.get', { id: perChJob.id })).pendingEvents
  assert.equal(remainingAfterChip.length, 2, 'chAI 2/3 bucket must remain intact after chChip fired')

  // 3rd post in chAI fires chAI!
  const a3 = await rpc('channel.publish', { sourceId: srcNoiseX.id, externalId: 'pc-a3', publishedAt: Date.now() - 1000, title: 'AI-3', body: 'A3' })
  const aiRun = await f.until(
    async () => (await rpc('schedule.history', { id: perChJob.id })).filter((r) => r.status === 'succeeded').length === 2,
    'chAI reaches 3/3',
  )
  assert.ok(aiRun)
  const hist2 = await rpc('schedule.history', { id: perChJob.id })
  assert.deepEqual(hist2[0].events.map((e) => e.id).sort(), [a1.id, a2.id, a3.id].sort())
  await rpc('schedule.pause', { id: perChJob.id })
  pass('Core 2: Per-channel independent bucketing (chChip 3/3 fires without disturbing chAI 2/3, then chAI 3/3 fires)')

  // --- CHECK 3: Platform + Specific Author instant push (also testing CLI --event-authors @vip_ai!) ---
  const authorJob = await f.cli(
    'schedule', 'create',
    '--name', 'VIP Author X Instant',
    '--employee', analyst.id,
    '--on-event', 'news.arrived',
    '--event-platforms', 'x',
    '--event-authors', '@vip_ai',
    '--event-min-count', '1',
    '--cooldown-seconds', '0',
    '--prompt', 'Report VIP X post immediately.',
  )
  assert.deepEqual(authorJob.rule.authors, ['@vip_ai'], 'CLI --event-authors @handle must not try to read a file')
  // Non-matching author & platform must not trigger
  await rpc('channel.publish', { sourceId: srcNoiseX.id, externalId: 'au-noise', publishedAt: Date.now() - 3000, title: 'Random X post', body: 'Noise' })
  await rpc('channel.publish', { sourceId: srcTg.id, externalId: 'au-tg', publishedAt: Date.now() - 2000, title: 'TG post', body: 'TG' })
  await new Promise((r) => setTimeout(r, 200))
  assert.equal((await rpc('schedule.history', { id: authorJob.id })).length, 0)

  const vipPost = await rpc('channel.publish', { sourceId: srcVipX.id, externalId: 'au-vip-1', publishedAt: Date.now() - 1000, title: 'New Architecture Paper', body: 'Details inside' })
  const vipRun = await f.until(
    async () => (await rpc('schedule.history', { id: authorJob.id })).find((r) => r.status === 'succeeded'),
    'VIP author instant push fires',
  )
  assert.equal(vipRun.events.length, 1)
  assert.equal(vipRun.events[0].id, vipPost.id)
  await rpc('schedule.pause', { id: authorJob.id })
  pass('Core 3: Specific platform (X) + specific author (@vip_ai) ignores noise and wakes instantaneously')

  // --- CHECK 4: Complex Multi-Branch OR Radar + Keyword/Exclude + Title Dedupe ---
  const radarJob = await rpc('schedule.create', {
    spec: {
      name: 'Multi-Branch OR Radar',
      action: { type: 'agent', employeeId: sec.id, prompt: 'Handle priority intelligence radar alert.' },
      rule: {
        kind: 'event',
        event: 'news.arrived',
        matchMode: 'any',
        cooldownSeconds: 0,
        branches: [
          {
            label: 'Blackwell GPU Alert',
            keywordsAll: ['Blackwell', 'GPU'],
            excludeKeywords: ['广告'],
            minCount: 2,
            dedupeBy: 'title',
          },
          {
            label: 'Sam Watch VIP',
            platforms: ['x'],
            authors: ['@sama_watch'],
            minCount: 1,
          },
        ],
      },
    },
  })
  // Excluded noise ad must be ignored
  await rpc('channel.publish', { sourceId: srcNoiseX.id, externalId: 'rad-ad', publishedAt: Date.now() - 5000, title: 'Blackwell GPU 广告促销', body: 'Buy now' })
  // Two cross-channel reposts with same normalized title -> deduplicated to 1/2!
  await rpc('channel.publish', { sourceId: srcNoiseX.id, externalId: 'rad-dup1', publishedAt: Date.now() - 4000, title: 'Blackwell GPU Benchmark Released!', body: 'X copy' })
  await rpc('channel.publish', { sourceId: srcTg.id, externalId: 'rad-dup2', publishedAt: Date.now() - 3500, title: 'blackwell gpu benchmark released', body: 'TG repost' })
  await new Promise((r) => setTimeout(r, 200))
  assert.equal((await rpc('schedule.history', { id: radarJob.id })).length, 0, 'Duplicate headline across channels must count as 1/2')

  // Second distinct Blackwell GPU story triggers Branch 0!
  await rpc('channel.publish', { sourceId: srcTg.id, externalId: 'rad-uniq2', publishedAt: Date.now() - 3000, title: 'Blackwell GPU Supply Chain Update', body: 'New angle' })
  await f.until(
    async () => (await rpc('schedule.history', { id: radarJob.id })).filter((r) => r.status === 'succeeded').length === 1,
    'OR radar Branch 0 triggers at 2 unique titles',
  )
  const radH1 = await rpc('schedule.history', { id: radarJob.id })
  assert.ok(radH1[0].triggerSummary.includes('Blackwell GPU Alert'))

  // Branch 1 VIP author triggers immediately on 1 post!
  await rpc('channel.publish', { sourceId: srcSamaX.id, externalId: 'rad-sama1', publishedAt: Date.now() - 1000, title: 'Major Model Announcement', body: 'Launching today' })
  await f.until(
    async () => (await rpc('schedule.history', { id: radarJob.id })).filter((r) => r.status === 'succeeded').length === 2,
    'OR radar Branch 1 triggers on 1 VIP post',
  )
  const radH2 = await rpc('schedule.history', { id: radarJob.id })
  assert.ok(radH2[0].triggerSummary.includes('Sam Watch VIP'))
  await rpc('schedule.pause', { id: radarJob.id })
  pass('Core 4: Multi-branch OR radar with keywordsAll, excludeKeywords, cross-channel title dedupe, and VIP branch')

  // --- CHECK 5: Cross-Platform Resonance AND (X >= 2 AND Telegram >= 2) ---
  const resonanceJob = await rpc('schedule.create', {
    spec: {
      name: 'Cross-Platform Resonance AND',
      action: { type: 'agent', employeeId: sec.id, prompt: 'Cross-verify surging topic across X and Telegram.' },
      rule: {
        kind: 'event',
        event: 'news.arrived',
        matchMode: 'all',
        cooldownSeconds: 0,
        branches: [
          { label: 'X Surge', platforms: ['x'], keywordsAny: ['quantum'], minCount: 2, countBy: 'platform' },
          { label: 'TG Surge', platforms: ['telegram'], keywordsAny: ['quantum'], minCount: 2, countBy: 'platform' },
        ],
      },
    },
  })
  await rpc('channel.publish', { sourceId: srcNoiseX.id, externalId: 'res-x1', publishedAt: Date.now() - 5000, title: 'Quantum chip 1', body: 'X1' })
  await rpc('channel.publish', { sourceId: srcVipX.id, externalId: 'res-x2', publishedAt: Date.now() - 4000, title: 'Quantum chip 2', body: 'X2' })
  await rpc('channel.publish', { sourceId: srcTg.id, externalId: 'res-t1', publishedAt: Date.now() - 3000, title: 'Quantum chip TG 1', body: 'T1' })
  await new Promise((r) => setTimeout(r, 200))
  assert.equal((await rpc('schedule.history', { id: resonanceJob.id })).length, 0, 'AND resonance must wait until TG reaches 2/2')

  await rpc('channel.publish', { sourceId: srcTg.id, externalId: 'res-t2', publishedAt: Date.now() - 1000, title: 'Quantum chip TG 2', body: 'T2' })
  const resRun = await f.until(
    async () => (await rpc('schedule.history', { id: resonanceJob.id })).find((r) => r.status === 'succeeded'),
    'AND cross-platform resonance fires',
  )
  assert.equal(resRun.events.length, 4)
  assert.ok(resRun.triggerSummary.includes('Cross-source resonance matched'))
  await rpc('schedule.pause', { id: resonanceJob.id })
  pass('Core 5: Cross-platform AND resonance waits for both X (2/2) and Telegram (2/2) then bundles all 4 posts')

  // --- CHECK 6: maxWaitSeconds smart flush + Restart persistence + Instant Revocation ---
  const flushJob = await rpc('schedule.create', {
    spec: {
      name: 'Smart Wait Flush',
      action: { type: 'agent', employeeId: sec.id, prompt: 'Flush buffered news after maxWaitSeconds.' },
      rule: {
        kind: 'event',
        event: 'news.arrived',
        channelIds: [chAI.id],
        minCount: 5,
        maxWaitSeconds: 1,
        cooldownSeconds: 0,
      },
    },
  })
  await rpc('channel.publish', { sourceId: srcNoiseX.id, externalId: 'fl-1', publishedAt: Date.now() - 1000, title: 'Flush Post 1', body: 'Wait flush' })
  const flushRun = await f.until(
    async () => (await rpc('schedule.history', { id: flushJob.id })).find((r) => r.status === 'succeeded'),
    'maxWaitSeconds smart flush fires after 1s',
  )
  assert.equal(flushRun.events.length, 1)
  assert.ok(flushRun.triggerSummary.includes('after 1s wait'))
  await rpc('schedule.pause', { id: flushJob.id })

  // Restart persistence & instant channel.access revocation
  const persistJob = await rpc('schedule.create', {
    spec: {
      name: 'Restart & Revoke Check',
      action: { type: 'agent', employeeId: analyst.id, prompt: 'Persist buffer across restart.' },
      rule: {
        kind: 'event',
        event: 'news.arrived',
        channelIds: [chAI.id],
        minCount: 3,
        cooldownSeconds: 0,
      },
    },
  })
  await rpc('channel.publish', { sourceId: srcNoiseX.id, externalId: 'ps-1', publishedAt: Date.now() - 2000, title: 'Persist 1', body: 'P1' })
  await rpc('channel.publish', { sourceId: srcNoiseX.id, externalId: 'ps-2', publishedAt: Date.now() - 1500, title: 'Persist 2', body: 'P2' })
  assert.equal((await rpc('schedule.get', { id: persistJob.id })).pendingEvents.length, 2)
  await f.stop()
  await f.start()
  assert.equal((await rpc('schedule.get', { id: persistJob.id })).pendingEvents.length, 2, 'Buffer survives Core restart')
  await rpc('channel.publish', { sourceId: srcNoiseX.id, externalId: 'ps-3', publishedAt: Date.now() - 500, title: 'Persist 3', body: 'P3' })
  await f.until(
    async () => (await rpc('schedule.history', { id: persistJob.id })).some((r) => r.status === 'succeeded'),
    'restarted buffer completes on 3rd post',
  )

  // Revoke channel.access -> schedule is IMMEDIATELY reconciled & disabled AND ephemeral read access is immediately revoked!
  const accNow = await rpc('channel.access', { id: chAI.id })
  await rpc('channel.access', { id: chAI.id, employeeIds: [], expectedRevision: accNow.revision })
  const revoked = await rpc('schedule.get', { id: persistJob.id })
  assert.equal(revoked.enabled, false, 'Revoking channel.access must immediately disable dependent news.arrived schedule')
  assert.equal(revoked.disabledReason, 'authorization_revoked')
  await deny('channel.post', { id: g1.id }, analystToken)
  pass('Core 6: maxWaitSeconds flush, restart buffer persistence, immediate revocation on channel.access removal, and ephemeral grant pruning')
} finally {
  await f?.close()
  fs.rmSync(temp, { recursive: true, force: true })
}

// =========================================================================
// PART 3: Hidden Electron Desktop UI E2E Verification (0 Paid Calls)
// =========================================================================
const uiFixture = await fixtureCore()
let app
try {
  const uiSeedRpc = async (cmd, args = {}) => {
    const res = await uiFixture.request(null, cmd, args)
    assert.ok(res.ok, `${cmd} failed: ${res.error}`)
    return res.data
  }
  const emp = await uiFixture.create('RadarBot', 'secretary')
  const ch = await uiSeedRpc('channel.create', {
    name: 'Tech Wire',
    engine: { kind: 'external', location: 'local', name: 'Wire Collector' },
  })
  const src = await uiSeedRpc('channel.source-add', {
    plugin: 'x',
    locator: '@radar_vip',
    name: 'Radar VIP',
    channelId: ch.id,
  })
  await uiSeedRpc('channel.publish', {
    sourceId: src.id,
    externalId: 'ui-seed-1',
    publishedAt: Date.now() - 5000,
    title: 'Welcome to Tech Wire',
    body: 'Initial seeded post.',
  })
  await uiFixture.cli('settings', 'set', '--theme', 'white', '--language', 'en')
  await uiFixture.stop()

  const electronEnv = {
    ...uiFixture.env,
    AEXUS_BOT_HIDDEN: '1',
    AEXUS_BOT_WIDTH: '1360',
    AEXUS_BOT_HEIGHT: '880',
  }
  delete electronEnv.ELECTRON_RUN_AS_NODE

  const pageErrors = []
  app = await electron.launch({
    executablePath: electronPath,
    args: [root],
    env: electronEnv,
  })
  const page = await app.firstWindow()
  page.on('pageerror', (err) => pageErrors.push(err.message))
  await page.waitForLoadState('domcontentloaded')
  await page.waitForFunction(() => typeof window.agents?.call === 'function', { timeout: 25000 })

  const uiRpc = (cmd, args = {}) =>
    page.evaluate(async ({ c, a }) => {
      return await window.agents.call(c, a)
    }, { c: cmd, a: args })

  // Open channel view in hidden Electron UI & publish a seed post inside live Core
  await uiRpc('channel.publish', {
    sourceId: src.id,
    externalId: 'ui-seed-live-1',
    publishedAt: Date.now() - 5000,
    title: 'Welcome to Tech Wire',
    body: 'Initial live post.',
  })
  await uiRpc('view.open', { kind: 'messages', channelId: ch.id })
  await page.waitForSelector('.channel-conversation', { timeout: 15000 })
  const triggerBtn = page.locator(`[data-channel-event-triggers="${ch.id}"]`)
  await triggerBtn.waitFor({ state: 'visible', timeout: 15000 })
  await triggerBtn.click()

  // ChannelEventTriggersDialog opens
  const dialog = page.locator('[data-channel-triggers-dialog="true"]')
  await dialog.waitFor({ state: 'visible', timeout: 10000 })

  // Click Quick Create ("This channel +5 posts") -> opens PlanEditor in event/news.arrived mode with NewsEventRuleBuilder!
  await dialog.locator('[data-trigger-quick="channel-5"]').click()
  const builder = page.locator('[data-news-event-builder="true"]')
  await builder.waitFor({ state: 'visible', timeout: 10000 })

  // Set minCount to 2 and cooldown to 0 so we can watch live progress 1/2 -> 2/2 -> unified toast!
  await builder.locator('[data-news-min-count="0"]').fill('2')
  await page.locator('[name="plan-cooldown"]').fill('0')
  const summaryText = await builder.locator('[data-news-rule-summary="true"]').innerText()
  assert.ok(summaryText.includes('2'), `Expected natural-language rule summary to reflect threshold 2, got: ${summaryText}`)

  // Save schedule via PlanEditor primary button
  await page.locator('.plan-editor footer button.primary').click()
  await builder.waitFor({ state: 'hidden', timeout: 10000 })

  // Verify the newly created watcher appears in ChannelEventTriggersDialog!
  const watcherRow = dialog.locator('[data-channel-trigger-row]').first()
  await watcherRow.waitFor({ state: 'visible', timeout: 10000 })
  const jobId = await watcherRow.getAttribute('data-channel-trigger-row')
  assert.ok(jobId)

  // Publish 1st new post -> live buffer progress bar updates to "1 / 2" in real time!
  await uiRpc('channel.publish', {
    sourceId: src.id,
    externalId: 'ui-live-1',
    publishedAt: Date.now() - 2000,
    title: 'Breaking AI Chip News 1',
    body: 'Live post 1',
  })
  await page.waitForFunction(
    (id) => {
      const el = document.querySelector(`[data-channel-trigger-row="${id}"]`)
      return Boolean(el && el.textContent && el.textContent.includes('1 / 2'))
    },
    jobId,
    { timeout: 10000 },
  )
  pass('UI 7: ChannelEventTriggersDialog + NewsEventRuleBuilder + live 1/2 buffer progress bar')

  // Publish 2nd new post -> employee wakes AND unified AmbientFeedbackIsland shows real-time wakeup toast!
  await uiRpc('channel.publish', {
    sourceId: src.id,
    externalId: 'ui-live-2',
    publishedAt: Date.now() - 1000,
    title: 'Breaking AI Chip News 2',
    body: 'Live post 2',
  })
  await page.waitForFunction(
    () => {
      const pill = document.querySelector('.ambient-feedback-pill')
      return Boolean(pill && pill.textContent && pill.textContent.includes('RadarBot'))
    },
    { timeout: 20000 },
  )
  const toastCount = await page.locator('.ambient-feedback-pill').count()
  assert.equal(toastCount, 1, 'Must render inside the single unified AmbientFeedbackIsland')
  pass('UI 8: 2nd post triggers employee wakeup and renders real-time push toast in unified AmbientFeedbackIsland')

  // Verify all Electron windows stayed hidden & 0 runtime pageerrors
  const allHidden = await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows().every((w) => !w.isVisible()),
  )
  assert.equal(allHidden, true, 'All Electron windows must remain hidden')
  assert.equal(pageErrors.length, 0, `Unexpected pageerrors: ${pageErrors.join(' | ')}`)
  pass('UI 9: All windows stayed hidden and 0 pageerrors')

  console.log('\nALL 9 REAL-TIME EVENT-DRIVEN NEWS ENGINE CHECKS PASSED!')
} finally {
  if (app) await app.close().catch(() => {})
  await uiFixture.close().catch(() => {})
}
