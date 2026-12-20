// Verifies that event-driven news.arrived schedules (minCount: 200, countBy: 'total')
// and time-driven weekly schedules coexist and actually fire in Core on the 200th new post.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { fixtureCore } from './fixtures/headless-core.mjs'

const root = path.resolve(import.meta.dirname, '..')
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-news-event-sched-'))
const entry = path.join(temp, 'daemon.cjs')
fs.symlinkSync(path.join(root, 'node_modules'), path.join(temp, 'node_modules'), 'dir')

let f
try {
  await build({
    stdin: { contents: "import './src/main/daemon'", resolveDir: root, sourcefile: 'sched-daemon.ts' },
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
    assert.ok(res.ok, `${cmd}: ${res.error}`)
    return res.data
  }

  // Verify scheduler is healthy and running
  const status = await rpc('schedule.status')
  assert.ok(status.healthy ?? status.ok ?? !status.error, `Scheduler must be healthy: ${JSON.stringify(status)}`)

  // Create a fixture employee + two channels + grant channel read access
  const ws = path.join(temp, 'emp-ws')
  fs.mkdirSync(ws, { recursive: true })
  const emp = await rpc('card.create', {
    title: '新闻观察员-测试',
    engine: 'codex',
    cwd: ws,
    model: 'gpt-6.2-sol',
    effort: 'high',
    skipInitialize: true,
  })
  const ch1 = await rpc('channel.create', { name: 'Telegram-Test', engine: { kind: 'external', location: 'local', name: 'Fixture' } })
  const ch2 = await rpc('channel.create', { name: 'X-Test', engine: { kind: 'external', location: 'local', name: 'Fixture' } })
  const src1 = await rpc('channel.source-add', { plugin: 'telegram', locator: 'tg_test', channelId: ch1.id })
  const src2 = await rpc('channel.source-add', { plugin: 'x', locator: 'x_test', channelId: ch2.id })
  await rpc('channel.access', { id: ch1.id, employeeIds: [emp.id], expectedRevision: ch1.revision })
  await rpc('channel.access', { id: ch2.id, employeeIds: [emp.id], expectedRevision: ch2.revision })

  // 1) Create a weekly time-driven schedule
  const weekly = await rpc('schedule.create', {
    spec: {
      name: '新闻简报·定时测试',
      action: { type: 'agent', employeeId: emp.id, prompt: 'Timed briefing test', model: 'gpt-6.2-sol', effort: 'high' },
      rule: { kind: 'weekly', time: '08:40', days: [1, 2, 3, 4, 5, 6, 7], timezone: 'Asia/Shanghai' },
      enabled: true,
    },
  })
  assert.ok(weekly.nextAt, 'Weekly schedule must have a computed nextAt')

  // 2) Create an event-driven news.arrived schedule: every 200 new posts across both channels
  const eventJob = await rpc('schedule.create', {
    spec: {
      name: '新闻观察员·每200条新增汇报',
      action: { type: 'agent', employeeId: emp.id, prompt: '每新增200条新闻汇报重要信息', model: 'gpt-6.2-sol', effort: 'high' },
      rule: {
        kind: 'event',
        event: 'news.arrived',
        channelIds: [ch1.id, ch2.id],
        minCount: 200,
        countBy: 'total',
        dedupeBy: 'post',
        cooldownSeconds: 60,
      },
      enabled: true,
    },
  })
  assert.equal(eventJob.rule.kind, 'event')
  assert.equal(eventJob.rule.event, 'news.arrived')
  assert.equal(eventJob.rule.minCount, 200)

  // Publish 199 new posts across ch1 and ch2 -> must buffer 199, NOT trigger yet
  const base = Date.now() - 300_000
  for (let i = 0; i < 199; i++) {
    await rpc('channel.publish', {
      sourceId: i % 2 === 0 ? src1.id : src2.id,
      externalId: `news-${i}`,
      publishedAt: base + i * 100,
      title: `Headline ${i + 1}`,
      body: `Body for item ${i + 1}`,
    })
  }
  const midJob = await rpc('schedule.get', { id: eventJob.id })
  assert.equal(midJob.pendingEvents?.length ?? 0, 199, 'Must buffer 199 pending news events before threshold')
  const midHist = await rpc('schedule.history', { id: eventJob.id, limit: 10 })
  assert.equal(midHist.length, 0, 'Must NOT trigger before 200 new posts')

  // Publish the 200th new post -> MUST trigger an event run immediately!
  await rpc('channel.publish', {
    sourceId: src2.id,
    externalId: 'news-199',
    publishedAt: base + 199 * 100,
    title: 'Headline 200',
    body: 'Body for item 200',
  })

  await f.until(async () => {
    const hist = await rpc('schedule.history', { id: eventJob.id, limit: 10 })
    return hist.length >= 1
  }, 'event-driven news.arrived schedule triggers on 200th post', 10000)

  const afterHist = await rpc('schedule.history', { id: eventJob.id, limit: 10 })
  const run = afterHist[0]
  assert.equal(run.trigger, 'event', 'Run trigger must be event')
  assert.equal(run.events?.length, 200, 'Run must carry all 200 accumulated news events')
  assert.ok(run.triggerSummary?.includes('200'), `Expected triggerSummary mentioning 200, got: ${run.triggerSummary}`)

  const afterJob = await rpc('schedule.get', { id: eventJob.id })
  assert.equal(afterJob.pendingEvents?.length ?? 0, 0, 'Buffer must drain after triggering the 200-post batch')

  // Confirm weekly schedule is still active alongside the event schedule
  const list = await rpc('schedule.list', { employee: emp.id })
  assert.equal(list.length, 2, 'Both weekly and event-driven schedules must coexist')

  // 3) Verify cross-platform specific author + specific channel pooled counting (matchMode: 'pool') with hasMedia: true
  const srcOtherX = await rpc('channel.source-add', { plugin: 'x', locator: 'noise_author', channelId: ch2.id })
  const srcOpenAI = await rpc('channel.source-add', { plugin: 'x', locator: 'OpenAI', channelId: ch2.id })
  const pngB64 = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
    'base64',
  ).toString('base64')
  const putImg = async (sourceId, externalId, publishedAt) => {
    const res = await rpc('channel.media-put', { sourceId, externalId, publishedAt, mediaKey: 'k1', mimeType: 'image/png', name: 'pic.png', data: pngB64 })
    return res.media?.id ?? res.mediaId ?? res.id
  }

  const poolJob = await rpc('schedule.create', {
    spec: {
      name: '跨平台博主+频道带图合并计数',
      action: { type: 'agent', employeeId: emp.id, prompt: 'Pooled media news report', model: 'gpt-6.2-sol', effort: 'high' },
      rule: {
        kind: 'event',
        event: 'news.arrived',
        matchMode: 'pool',
        minCount: 5,
        countBy: 'total',
        dedupeBy: 'post',
        cooldownSeconds: 60,
        branches: [
          { label: 'X OpenAI 带图', platforms: ['x'], authors: ['OpenAI'], hasMedia: true },
          { label: 'Telegram 频道带图', channelIds: [ch1.id], hasMedia: true },
        ],
      },
      enabled: true,
    },
  })

  // Noise posts that MUST NOT count:
  // a) Telegram post WITHOUT media
  await rpc('channel.publish', { sourceId: src1.id, externalId: 'no-media-tg', publishedAt: base + 50000, title: 'Text only TG', body: 'No image' })
  // b) X noise_author WITH media
  const noiseImgId = await putImg(srcOtherX.id, 'noise-x-img', base + 50100)
  await rpc('channel.publish', { sourceId: srcOtherX.id, externalId: 'noise-x-img', publishedAt: base + 50100, title: 'Noise X', body: 'Img', mediaIds: [noiseImgId] })
  // c) X OpenAI WITHOUT media
  await rpc('channel.publish', { sourceId: srcOpenAI.id, externalId: 'openai-no-img', publishedAt: base + 50200, title: 'OpenAI text', body: 'No image' })

  const poolAfterNoise = await rpc('schedule.get', { id: poolJob.id })
  assert.equal(poolAfterNoise.pendingEvents?.length ?? 0, 0, 'Noise posts (wrong author or no media) must not enter pool')

  // Matching posts: 2 from X OpenAI with media + 2 from Telegram with media = 4 (not yet 5)
  for (let i = 0; i < 2; i++) {
    const oImgId = await putImg(srcOpenAI.id, `openai-img-${i}`, base + 51000 + i * 100)
    await rpc('channel.publish', { sourceId: srcOpenAI.id, externalId: `openai-img-${i}`, publishedAt: base + 51000 + i * 100, title: `OpenAI pic ${i}`, body: 'With image', mediaIds: [oImgId] })
    const tImgId = await putImg(src1.id, `tg-img-${i}`, base + 52000 + i * 100)
    await rpc('channel.publish', { sourceId: src1.id, externalId: `tg-img-${i}`, publishedAt: base + 52000 + i * 100, title: `TG pic ${i}`, body: 'With image', mediaIds: [tImgId] })
  }
  const poolAt4 = await rpc('schedule.get', { id: poolJob.id })
  assert.equal(poolAt4.pendingEvents?.length ?? 0, 4, 'Pool must have 4 combined media posts before threshold 5')
  assert.equal((await rpc('schedule.history', { id: poolJob.id, limit: 10 })).length, 0, 'Pool must not trigger at 4/5')

  // 5th matching post (from Telegram with media) -> triggers pool immediately!
  const tImg2Id = await putImg(src1.id, 'tg-img-2', base + 53000)
  await rpc('channel.publish', { sourceId: src1.id, externalId: 'tg-img-2', publishedAt: base + 53000, title: 'TG pic 2', body: 'With image', mediaIds: [tImg2Id] })
  await f.until(async () => (await rpc('schedule.history', { id: poolJob.id, limit: 10 })).length >= 1, 'pool job triggers at 5/5', 10000)
  const poolRun = (await rpc('schedule.history', { id: poolJob.id, limit: 10 }))[0]
  assert.equal(poolRun.events?.length, 5, 'Pool run must carry all 5 combined posts')

  // 4) Verify core/scheduler documentation is accessible via api.docs
  const schedDoc = await rpc('api.docs', { document: 'core/scheduler' })
  const docBody = JSON.stringify(schedDoc)
  assert.ok(docBody.includes('matchMode') && docBody.includes('pool'), 'core/scheduler doc must document matchMode pool and event-driven recipes')

  console.log('PASS news-arrived-event-schedule-test:', JSON.stringify({
    weeklyId: weekly.id,
    weeklyNextAt: weekly.nextAt,
    eventJobId: eventJob.id,
    triggeredRunId: run.id,
    triggeredEvents: run.events.length,
    triggerSummary: run.triggerSummary,
    poolJobId: poolJob.id,
    poolRunEvents: poolRun.events.length,
    poolSummary: poolRun.triggerSummary,
  }, null, 2))
} finally {
  if (f) await f.stop().catch(() => {})
  fs.rmSync(temp, { recursive: true, force: true })
}
