// Verifies that the restored Core scheduler supports BOTH:
// 1. Event-driven news.arrived triggers with minCount: 200 (fires at 200 and 400 new posts across channels)
// 2. Time-driven weekly/interval schedules coexisting on the same employee
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { fixtureCore } from './fixtures/headless-core.mjs'

const root = path.resolve(import.meta.dirname, '..')
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-news-event-200-'))
const entry = path.join(temp, 'daemon.cjs')
fs.symlinkSync(path.join(root, 'node_modules'), path.join(temp, 'node_modules'), 'dir')

let f
try {
  await build({
    stdin: { contents: "import './src/main/daemon'", resolveDir: root, sourcefile: 'daemon-entry.ts' },
    outfile: entry,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    packages: 'external',
    define: { __AGENTS_PROJECT_ROOT__: JSON.stringify(root) },
    logLevel: 'silent',
  })

  f = await fixtureCore({}, entry)
  const rpc = async (cmd, args = {}) => {
    const res = await f.request(null, cmd, args)
    assert.ok(res.ok, `${cmd} failed: ${res.error}`)
    return res.data
  }

  // Verify scheduler is running
  const schedStatus = await rpc('schedule.status')
  assert.equal(schedStatus.ready, true, 'Scheduler must be ready on Core startup')

  // Create an employee with codex fixture engine
  const emp = await rpc('card.create', {
    title: '新闻观察员-测试',
    engine: 'codex',
    role: '测试每新增200条新闻事件驱动与定时驱动并存',
  })
  assert.ok(emp?.id, 'Employee created')
  // Wait for employee initialization to complete
  await f.until(async () => {
    const list = await rpc('session.status')
    const hit = list.find((c) => c.id === emp.id)
    return hit?.initialization?.status === 'ready'
  }, 'employee ready', 20000)

  // Create 3 channels (Telegram, X, YouTube) and grant employee read access
  const chTg = await rpc('channel.create', { name: 'Telegram', engine: { kind: 'external', location: 'local', name: 'Fixture' } })
  const chX = await rpc('channel.create', { name: 'X', engine: { kind: 'external', location: 'local', name: 'Fixture' } })
  const chYt = await rpc('channel.create', { name: 'YouTube', engine: { kind: 'external', location: 'local', name: 'Fixture' } })

  for (const ch of [chTg, chX, chYt]) {
    await rpc('channel.access', { id: ch.id, employeeIds: [emp.id], expectedRevision: ch.revision })
  }

  const srcTg = await rpc('channel.source-add', { plugin: 'telegram', locator: 'tg_news_fixture', channelId: chTg.id })
  const srcX = await rpc('channel.source-add', { plugin: 'x', locator: 'x_news_fixture', channelId: chX.id })
  const srcYt = await rpc('channel.source-add', { plugin: 'youtube', locator: '@yt_news_fixture', channelId: chYt.id })

  // 1) Create time-driven weekly schedule on the same employee
  const weeklyJob = await rpc('schedule.create', {
    spec: {
      name: '新闻简报·08:40（三平台）',
      action: { type: 'agent', employeeId: emp.id, engine: 'codex', prompt: '定时汇报测试', model: 'gpt-6.2-sol', effort: 'high' },
      rule: { kind: 'weekly', time: '08:40', days: [1, 2, 3, 4, 5, 6, 7], timezone: 'Asia/Shanghai' },
      timeoutSeconds: 600,
      graceSeconds: 43200,
      enabled: true,
    },
  })
  assert.ok(weeklyJob.id && weeklyJob.nextAt, 'Weekly schedule must have a valid nextAt')

  // 2) Create event-driven news.arrived schedule with minCount: 200 across all 3 channels
  const eventJob = await rpc('schedule.create', {
    spec: {
      name: '新闻快报·每新增200条触发',
      action: { type: 'agent', employeeId: emp.id, engine: 'codex', prompt: '每新增200条新闻自动汇报重要信息', model: 'gpt-6.2-sol', effort: 'high' },
      rule: {
        kind: 'event',
        event: 'news.arrived',
        channelIds: [chTg.id, chX.id, chYt.id],
        minCount: 200,
        countBy: 'total',
        dedupeBy: 'post',
        cooldownSeconds: 0,
      },
      timeoutSeconds: 600,
      graceSeconds: 60,
      enabled: true,
    },
  })
  assert.ok(eventJob.id, 'Event-driven 200-news schedule created')

  const sources = [srcTg, srcX, srcYt]
  const base = Date.now() - 600_000

  // Publish 199 posts across the 3 channels -> should NOT trigger yet
  for (let i = 0; i < 199; i++) {
    const src = sources[i % 3]
    await rpc('channel.publish', {
      sourceId: src.id,
      externalId: `batch1-${i}`,
      publishedAt: base + i * 1000,
      title: `Breaking News #${i + 1}`,
      body: `Details for item ${i + 1}`,
    })
  }

  const before200 = await rpc('schedule.get', { id: eventJob.id })
  assert.equal(before200.pendingEvents?.length, 199, `Expected 199 buffered posts before threshold, got ${before200.pendingEvents?.length}`)
  const histBefore = await rpc('schedule.history', { id: eventJob.id, limit: 10 })
  assert.equal(histBefore.length, 0, 'Must NOT trigger before reaching 200 new posts')

  // Publish the 200th post -> MUST trigger immediately!
  await rpc('channel.publish', {
    sourceId: srcTg.id,
    externalId: 'batch1-199',
    publishedAt: base + 199 * 1000,
    title: 'Breaking News #200',
    body: 'Threshold crossing item 200',
  })

  await f.until(async () => {
    const hist = await rpc('schedule.history', { id: eventJob.id, limit: 10 })
    return hist.length >= 1 && hist[0].status === 'succeeded'
  }, 'first 200-post event run succeeds', 20000)

  const hist1 = await rpc('schedule.history', { id: eventJob.id, limit: 10 })
  assert.equal(hist1.length, 1, 'Exactly 1 event run after 200 posts')
  assert.equal(hist1[0].trigger, 'event')
  assert.equal(hist1[0].events?.length, 200, `Expected 200 events in batch, got ${hist1[0].events?.length}`)

  const after200 = await rpc('schedule.get', { id: eventJob.id })
  assert.equal(after200.pendingEvents?.length ?? 0, 0, 'Pending events cleared after 200-post batch fired')

  // Publish another 200 posts -> MUST trigger a 2nd time!
  for (let i = 0; i < 200; i++) {
    const src = sources[i % 3]
    await rpc('channel.publish', {
      sourceId: src.id,
      externalId: `batch2-${i}`,
      publishedAt: base + (200 + i) * 1000,
      title: `Second Wave News #${i + 1}`,
      body: `Details for second wave ${i + 1}`,
    })
  }

  await f.until(async () => {
    const hist = await rpc('schedule.history', { id: eventJob.id, limit: 10 })
    return hist.length >= 2 && hist.every((r) => r.status === 'succeeded')
  }, 'second 200-post event run succeeds', 20000)

  const hist2 = await rpc('schedule.history', { id: eventJob.id, limit: 10 })
  assert.equal(hist2.length, 2, 'Exactly 2 event runs after 400 posts')

  console.log('PASS news-event-200-scheduler-test:', {
    weeklyNextAt: weeklyJob.nextAt,
    eventRuns: hist2.map((r) => ({ id: r.id, status: r.status, count: r.events?.length, summary: r.triggerSummary })),
  })
} finally {
  if (f) await f.stop().catch(() => {})
  fs.rmSync(temp, { recursive: true, force: true })
}
