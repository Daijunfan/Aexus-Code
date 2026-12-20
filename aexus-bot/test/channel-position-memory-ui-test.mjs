// Full App + real temporary Core: verifies Channels reading position memory across
// channel switches, top-level tab switches (hidden/re-shown NewsView), view switches
// (Channel / Board / Posts), and page reloads.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import net from 'node:net'
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { build as buildWeb } from 'vite'
import { chromium, expect } from '@playwright/test'
import { fixtureCore } from './fixtures/headless-core.mjs'

const root = path.resolve(import.meta.dirname, '..')
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-channel-pos-memory-'))
const dist = path.join(temp, 'renderer')
const entry = path.join(temp, 'daemon.cjs')
fs.symlinkSync(path.join(root, 'node_modules'), path.join(temp, 'node_modules'), 'dir')

const probe = net.createServer()
await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve))
const port = probe.address().port
await new Promise((resolve) => probe.close(resolve))

let f, browser, page
const errors = []
const checks = []

const waitFrames = async (n = 4) => {
  await page.evaluate(
    (count) =>
      new Promise((resolve) => {
        let left = count
        const tick = () => (--left <= 0 ? resolve() : requestAnimationFrame(tick))
        requestAnimationFrame(tick)
      }),
    n,
  )
}

try {
  await buildWeb({
    configFile: path.join(root, 'vite.web.config.ts'),
    build: { outDir: dist, emptyOutDir: true },
    logLevel: 'silent',
  })
  const daemon = `import {startRuntime} from './src/main/runtime';import {startWebServer} from './src/main/web/server';const stop=startRuntime(),web=startWebServer({port:${port},renderer:${JSON.stringify(dist)}});let closing=false;const shutdown=async()=>{if(closing)return;closing=true;await(await web).close();await stop();process.exit(0)};process.on('message',message=>{if(message?.type==='aexus-bot:shutdown')void shutdown()});process.once('SIGTERM',()=>void shutdown());void web.catch(error=>{console.error(error.message);process.exit(1)})`
  await build({
    stdin: { contents: daemon, resolveDir: root, sourcefile: 'pos-memory-daemon.ts' },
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
    const result = await f.request(null, cmd, args)
    assert.ok(result.ok, `${cmd}: ${result.error}`)
    return result.data
  }

  await rpc('settings.set', { language: 'en', theme: 'white' })
  const chA = await rpc('channel.create', {
    name: 'Memory Channel A',
    engine: { kind: 'external', location: 'local', name: 'Fixture publisher' },
  })
  const chB = await rpc('channel.create', {
    name: 'Memory Channel B',
    engine: { kind: 'external', location: 'local', name: 'Fixture publisher' },
  })
  const srcA = await rpc('channel.source-add', { plugin: 'x', locator: 'mem_author_a', channelId: chA.id })
  const srcB = await rpc('channel.source-add', { plugin: 'x', locator: 'mem_author_b', channelId: chB.id })

  const base = Date.now() - 120_000
  for (let i = 0; i < 20; i++) {
    await rpc('channel.publish', {
      sourceId: srcA.id,
      externalId: `a-post-${i}`,
      publishedAt: base + i * 1000,
      title: `Channel A Story ${i + 1}`,
      body: `Long enough content for story ${i + 1} so the feed scrolls well beyond the viewport height. `.repeat(6),
    })
  }
  for (let i = 0; i < 6; i++) {
    await rpc('channel.publish', {
      sourceId: srcB.id,
      externalId: `b-post-${i}`,
      publishedAt: base + i * 1000,
      title: `Channel B Story ${i + 1}`,
      body: `Content for channel B story ${i + 1}. `.repeat(4),
    })
  }
  await rpc('channel.acknowledge', { id: chA.id, all: true })
  await rpc('channel.acknowledge', { id: chB.id, all: true })

  await f.until(
    async () =>
      fetch(`http://127.0.0.1:${port}/api/health`)
        .then((r) => r.ok)
        .catch(() => false),
    'temporary Web ready',
  )

  const token = fs.readFileSync(path.join(f.env.AEXUS_BOT_HOME, 'control.token'), 'utf8').trim()
  browser = await chromium.launch({ headless: true, ...(process.platform === 'darwin' ? { channel: 'chrome' } : {}) })
  page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
  page.setDefaultTimeout(15000)
  page.on('pageerror', (err) => errors.push(err.message))

  const login = async () => {
    await page.goto(`http://127.0.0.1:${port}`)
    const input = page.locator('.web-login input')
    const ready = page.locator('.message-view:not([hidden]), .news-view:not([hidden])').first()
    await expect(input.or(ready).first()).toBeVisible({ timeout: 15000 })
    if (await input.isVisible()) {
      await input.fill(token)
      await page.getByRole('button', { name: 'Enter workspace', exact: true }).click()
    }
    await expect(ready).toBeVisible({ timeout: 15000 })
  }
  await login()

  const call = (cmd, args = {}) => page.evaluate(({ cmd, args }) => window.agents.call(cmd, args), { cmd, args })
  const feed = page.locator('.news-view .channel-feed')

  // Open Channel A in News view
  await call('view.open', { kind: 'news', channelId: chA.id })
  await expect(page.locator('.news-view .channel-conversation')).toBeVisible()
  await expect(feed).toHaveAttribute('aria-busy', 'false')
  await expect(page.locator('.news-view .channel-news-item')).toHaveCount(20)
  await waitFrames(8)

  const pres = await page.evaluate(() => document.documentElement.dataset.presentation)
  assert.equal(pres, 'news', 'Active presentation on Channels page must be news')

  const visibleAnchor = async (selector = '[data-chat-item]', attr = 'chatItem') =>
    feed.evaluate(
      (area, { selector, attr }) => {
        const box = area.getBoundingClientRect()
        const nodes = [...area.querySelectorAll(selector)]
        const hit = nodes.find((n) => {
          const r = n.getBoundingClientRect()
          return r.bottom > box.top + 80 && r.top < box.bottom
        })
        if (!hit) return null
        return { id: hit.dataset[attr], top: hit.getBoundingClientRect().top - box.top, scrollTop: area.scrollTop }
      },
      { selector, attr },
    )

  const assertSameAnchor = async (expected, attr = 'chatItem', label = '') => {
    await expect
      .poll(
        async () => {
          const cur = await feed.evaluate(
            (area, { id, attr }) => {
              if (!area) return null
              const attrName = 'data-' + attr.replace(/[A-Z]/g, (c) => '-' + c.toLowerCase())
              const node = area.querySelector(`[${attrName}="${CSS.escape(id)}"]`)
              if (!node) return null
              return node.getBoundingClientRect().top - area.getBoundingClientRect().top
            },
            { id: expected.id, attr },
          )
          return cur === null ? Infinity : Math.abs(cur - expected.top)
        },
        { message: label },
      )
      .toBeLessThan(24)
  }

  // 1) Conversation view: wait for initial latest() scroll, then scroll up to a middle position using real mouse wheel
  await expect.poll(() => feed.evaluate((el) => el.scrollTop)).toBeGreaterThan(200)
  await feed.hover()
  await page.mouse.wheel(0, -1800)
  await waitFrames(8)
  const convAnchor = await visibleAnchor('[data-chat-item]', 'chatItem')
  assert.ok(convAnchor && convAnchor.scrollTop > 150, `Expected middle conversation anchor, got ${JSON.stringify(convAnchor)}`)
  await page.waitForTimeout(350)

  // 1a) Switch to Channel B and back to Channel A
  await page.locator(`.news-view .message-contact[data-channel="${chB.id}"]`).click()
  await expect(page.locator(`.news-view .channel-conversation[data-channel-id="${chB.id}"]`)).toBeVisible()
  await expect(feed).toHaveAttribute('aria-busy', 'false')
  await waitFrames(4)

  await page.locator(`.news-view .message-contact[data-channel="${chA.id}"]`).click()
  await expect(page.locator(`.news-view .channel-conversation[data-channel-id="${chA.id}"]`)).toBeVisible()
  await expect(feed).toHaveAttribute('aria-busy', 'false')
  await waitFrames(8)
  await assertSameAnchor(convAnchor, 'chatItem', 'Conversation channel switch restore')
  checks.push('Conversation view restores exact reading anchor after switching channels and returning')

  // 1b) Switch to Bots (messages) top-level tab and return to News
  await call('view.open', { kind: 'messages' })
  await expect.poll(() => page.evaluate(() => document.documentElement.dataset.presentation)).toBe('messages')
  await waitFrames(4)
  await call('view.open', { kind: 'news', channelId: chA.id })
  await expect.poll(() => page.evaluate(() => document.documentElement.dataset.presentation)).toBe('news')
  await expect(page.locator(`.news-view .channel-conversation[data-channel-id="${chA.id}"]`)).toBeVisible()
  await waitFrames(8)
  await assertSameAnchor(convAnchor, 'chatItem', 'Conversation tab switch restore')
  checks.push('Conversation view restores exact reading anchor after leaving News tab and returning')

  // 2) Board view: scroll down, switch channels and switch tabs
  await page.getByRole('button', { name: 'Board view', exact: true }).click()
  await expect(page.locator('.news-view .channel-post-card')).toHaveCount(20)
  await waitFrames(6)
  await feed.hover()
  await page.mouse.wheel(0, 600)
  await waitFrames(8)
  const boardMetrics = await feed.evaluate((el) => ({ scrollTop: el.scrollTop, maxScroll: el.scrollHeight - el.clientHeight }))
  assert.ok(boardMetrics.scrollTop > 100, `Expected scrollable board feed, got ${JSON.stringify(boardMetrics)}`)
  await page.waitForTimeout(350)

  // 2a) Switch to Channel B and back to Channel A in Board view
  await page.locator(`.news-view .message-contact[data-channel="${chB.id}"]`).click()
  await expect(page.locator(`.news-view .channel-conversation[data-channel-id="${chB.id}"]`)).toBeVisible()
  await waitFrames(4)
  await page.locator(`.news-view .message-contact[data-channel="${chA.id}"]`).click()
  await expect(page.locator(`.news-view .channel-conversation[data-channel-id="${chA.id}"][data-feed-view="board"]`)).toBeVisible()
  await waitFrames(8)
  await expect
    .poll(async () => Math.abs((await feed.evaluate((el) => el.scrollTop)) - boardMetrics.scrollTop))
    .toBeLessThan(40)
  checks.push('Board view restores scroll position after switching channels and returning')

  // 2b) Switch to Bots tab and return in Board view
  await call('view.open', { kind: 'messages' })
  await expect.poll(() => page.evaluate(() => document.documentElement.dataset.presentation)).toBe('messages')
  await waitFrames(4)
  await call('view.open', { kind: 'news', channelId: chA.id })
  await expect.poll(() => page.evaluate(() => document.documentElement.dataset.presentation)).toBe('news')
  await waitFrames(8)
  await expect
    .poll(async () => Math.abs((await feed.evaluate((el) => el.scrollTop)) - boardMetrics.scrollTop))
    .toBeLessThan(40)
  checks.push('Board view restores scroll position after leaving News tab and returning')

  // 3) Posts view: scroll down, switch channels and switch tabs
  await page.getByRole('button', { name: 'Posts view', exact: true }).click()
  await expect(page.locator('.news-view .channel-posts-item')).toHaveCount(20)
  await waitFrames(6)
  await feed.hover()
  await page.mouse.wheel(0, 700)
  await waitFrames(8)
  const postsAnchor = await visibleAnchor('[data-chat-item]', 'chatItem')
  assert.ok(postsAnchor && postsAnchor.scrollTop > 100, `Expected scrollable posts feed, got ${JSON.stringify(postsAnchor)}`)
  await page.waitForTimeout(350)

  // 3a) Switch to Channel B and back to Channel A in Posts view
  await page.locator(`.news-view .message-contact[data-channel="${chB.id}"]`).click()
  await expect(page.locator(`.news-view .channel-conversation[data-channel-id="${chB.id}"]`)).toBeVisible()
  await waitFrames(4)
  await page.locator(`.news-view .message-contact[data-channel="${chA.id}"]`).click()
  await expect(page.locator(`.news-view .channel-conversation[data-channel-id="${chA.id}"][data-feed-view="posts"]`)).toBeVisible()
  await waitFrames(8)
  await assertSameAnchor(postsAnchor, 'chatItem', 'Posts channel switch restore')
  checks.push('Posts view restores exact reading anchor after switching channels and returning')

  // 3b) Switch between Posts -> Channel -> Board -> Posts and verify each remembers its own position
  await page.getByRole('button', { name: 'Channel view', exact: true }).click()
  await waitFrames(8)
  await assertSameAnchor(convAnchor, 'chatItem', 'View switch back to Channel')

  await page.getByRole('button', { name: 'Board view', exact: true }).click()
  await waitFrames(8)
  await expect
    .poll(async () => Math.abs((await feed.evaluate((el) => el.scrollTop)) - boardMetrics.scrollTop))
    .toBeLessThan(40)

  await page.getByRole('button', { name: 'Posts view', exact: true }).click()
  await waitFrames(8)
  await assertSameAnchor(postsAnchor, 'chatItem', 'View switch back to Posts')
  checks.push('Switching between Channel / Board / Posts preserves each view position independently')

  // 4) Full page reload restores persisted reading position from localStorage
  await page.waitForTimeout(300)
  await page.goto('about:blank')
  await login()
  await call('view.open', { kind: 'news', channelId: chA.id })
  await expect(page.locator(`.news-view .channel-conversation[data-channel-id="${chA.id}"][data-feed-view="posts"]`)).toBeVisible()
  await waitFrames(8)
  await assertSameAnchor(postsAnchor, 'chatItem', 'Reload restore in Posts view')
  checks.push('Full page reload restores persisted channel reading position')

  assert.deepEqual(errors, [], `Page errors: ${errors.join('; ')}`)
  console.log('PASS channel-position-memory-ui-test:', JSON.stringify(checks, null, 2))
} finally {
  if (browser) await browser.close().catch(() => {})
  if (f) await f.stop().catch(() => {})
  fs.rmSync(temp, { recursive: true, force: true })
}
