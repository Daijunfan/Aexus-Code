// Full App + real temporary Core: verifies silky GPU pinch-to-zoom (ctrlKey + wheel)
// with 100% fixed card layout (zero text re-wrapping), zero mid-pinch DOM thrashing,
// zero settle jump, virtualized scrolling at zoomed scales, and per-view persistence
// across all 4 News surfaces: Channel (conversation), Board, Posts, and Post Detail.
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
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-channel-pinch-zoom-'))
const dist = path.join(temp, 'renderer')
const entry = path.join(temp, 'daemon.cjs')
fs.symlinkSync(path.join(root, 'node_modules'), path.join(temp, 'node_modules'), 'dir')

const probe = net.createServer()
await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve))
const port = probe.address().port
await new Promise((resolve) => probe.close(resolve))

const SHOT_DIR = process.env.PINCH_ZOOM_SHOT_DIR || ''
if (SHOT_DIR) fs.mkdirSync(SHOT_DIR, { recursive: true })

let f, browser, page
const errors = []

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

const pinchSmoothly = async (selector, deltaYPerFrame, frames = 12, settleMs = 280) => {
  const result = await page.evaluate(
    ({ sel, dy, frameCount }) =>
      new Promise((resolve) => {
        const el = document.querySelector(sel)
        if (!el) throw new Error(`Missing pinch target: ${sel}`)
        const rect = el.getBoundingClientRect()
        const clientX = rect.left + rect.width / 2
        const clientY = rect.top + rect.height / 2

        let addedRemovedNodes = 0
        const mo = new MutationObserver((list) => {
          for (const m of list) addedRemovedNodes += m.addedNodes.length + m.removedNodes.length
        })
        mo.observe(el, { childList: true, subtree: true })

        const frameTimes = []
        let lastTs = performance.now()
        let i = 0
        const step = (now) => {
          if (i > 0) frameTimes.push(now - lastTs)
          lastTs = now
          if (i < frameCount) {
            el.dispatchEvent(
              new WheelEvent('wheel', {
                ctrlKey: true,
                deltaY: dy,
                clientX,
                clientY,
                bubbles: true,
                cancelable: true,
              }),
            )
            i += 1
            requestAnimationFrame(step)
          } else {
            // Wait one rAF so final queued draw() executes while still in active gesture
            requestAnimationFrame(() => {
              mo.disconnect()
              const cards = [...el.querySelectorAll('.channel-news-card, .channel-post-card')]
              const midCard = cards.find((c) => {
                const r = c.getBoundingClientRect()
                return r.top < clientY && r.bottom > clientY
              }) ?? cards[Math.floor(cards.length / 2)]
              const preSettleTop = midCard ? midCard.getBoundingClientRect().top : null
              const midId = midCard?.closest('[data-chat-item]')?.getAttribute('data-chat-item') ?? midCard?.getAttribute('data-news-id') ?? null
              resolve({ frameTimes, addedRemovedNodes, preSettleTop, midId })
            })
          }
        }
        requestAnimationFrame(step)
      }),
    { sel: selector, dy: deltaYPerFrame, frameCount: frames },
  )
  await page.waitForTimeout(settleMs)
  await waitFrames(4)
  const postSettle = await page.evaluate(
    ({ sel, midId }) => {
      const el = document.querySelector(sel)
      if (!el || !midId) return { postSettleTop: null }
      const item = el.querySelector(`[data-chat-item="${CSS.escape(midId)}"] .channel-news-card, [data-news-id="${CSS.escape(midId)}"]`)
      return { postSettleTop: item ? item.getBoundingClientRect().top : null }
    },
    { sel: selector, midId: result.midId },
  )
  return { ...result, ...postSettle }
}

const readZoomAndLayout = async (containerSelector, cardSelector) =>
  page.evaluate(
    ({ cSel, cardSel }) => {
      const container = document.querySelector(cSel)
      const stage = container?.querySelector(':scope > .channel-zoom-sizer > .channel-zoom-stage')
      if (!container || !stage) return null
      const varZoom = parseFloat(container.style.getPropertyValue('--posts-zoom') || '1')
      const transform = getComputedStyle(stage).transform
      const matrixScale = transform && transform !== 'none' ? new DOMMatrix(transform).a : 1
      const indicator = container.parentElement?.querySelector('.channel-zoom-indicator')?.textContent?.trim() ?? null
      const cards = [...stage.querySelectorAll(cardSel)]
      const rectC = container.getBoundingClientRect()
      const card =
        cards.find((c) => {
          const r = c.getBoundingClientRect()
          return r.bottom > rectC.top + 40 && r.top < rectC.bottom - 40
        }) ?? cards[0]
      let cardMetrics = null
      if (card) {
        const body = card.querySelector('.channel-news-body p, .channel-post-details h3, .channel-post-text p')
        let lineCount = null
        if (body) {
          const range = document.createRange()
          range.selectNodeContents(body)
          const rects = [...range.getClientRects()].filter((r) => r.width > 1 && r.height > 1)
          // Group rects with same rounded top (handles inline spans cleanly)
          const lines = new Set(rects.map((r) => Math.round(r.top / 2)))
          lineCount = lines.size
        }
        const rect = card.getBoundingClientRect()
        cardMetrics = {
          id: card.closest('[data-chat-item]')?.getAttribute('data-chat-item') ?? card.getAttribute('data-news-id') ?? 'detail',
          offsetWidth: card.offsetWidth,
          offsetHeight: card.offsetHeight,
          visualWidth: Math.round(rect.width * 10) / 10,
          visualHeight: Math.round(rect.height * 10) / 10,
          lineCount,
        }
      }
      return {
        varZoom,
        matrixScale: Math.round(matrixScale * 1000) / 1000,
        indicator,
        cardMetrics,
        mountedCards: cards.length,
        scrollHeight: container.scrollHeight,
        clientWidth: container.clientWidth,
        scrollWidth: container.scrollWidth,
      }
    },
    { cSel: containerSelector, cardSel: cardSelector },
  )

const readSpecificCardMetrics = async (containerSelector, id) =>
  page.evaluate(
    ({ cSel, cardId }) => {
      const container = document.querySelector(cSel)
      const card =
        cardId === 'detail'
          ? container?.querySelector('.channel-post-detail-stage > .channel-news-card')
          : container?.querySelector(`[data-chat-item="${CSS.escape(cardId)}"] .channel-news-card, [data-news-id="${CSS.escape(cardId)}"]`)
      if (!card) return null
      const body = card.querySelector('.channel-news-body p, .channel-post-details h3, .channel-post-text p')
      let lineCount = null
      if (body) {
        const range = document.createRange()
        range.selectNodeContents(body)
        const rects = [...range.getClientRects()].filter((r) => r.width > 1 && r.height > 1)
        const lines = new Set(rects.map((r) => Math.round(r.top / 2)))
        lineCount = lines.size
      }
      const rect = card.getBoundingClientRect()
      return {
        offsetWidth: card.offsetWidth,
        offsetHeight: card.offsetHeight,
        visualWidth: Math.round(rect.width * 10) / 10,
        lineCount,
      }
    },
    { cSel: containerSelector, cardId: id },
  )

try {
  await buildWeb({
    configFile: path.join(root, 'vite.web.config.ts'),
    build: { outDir: dist, emptyOutDir: true },
    logLevel: 'silent',
  })
  const daemon = `import {startRuntime} from './src/main/runtime';import {startWebServer} from './src/main/web/server';const stop=startRuntime(),web=startWebServer({port:${port},renderer:${JSON.stringify(dist)}});let closing=false;const shutdown=async()=>{if(closing)return;closing=true;await(await web).close();await stop();process.exit(0)};process.on('message',message=>{if(message?.type==='aexus-bot:shutdown')void shutdown()});process.once('SIGTERM',()=>void shutdown());void web.catch(error=>{console.error(error.message);process.exit(1)})`
  await build({
    stdin: { contents: daemon, resolveDir: root, sourcefile: 'pinch-zoom-daemon.ts' },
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
  const ch = await rpc('channel.create', {
    name: 'Pinch Zoom Channel',
    engine: { kind: 'external', location: 'local', name: 'Fixture publisher' },
  })
  const src = await rpc('channel.source-add', { plugin: 'x', locator: 'zoom_author', channelId: ch.id })
  const base = Date.now() - 600_000
  // Publish 56 posts (> 24 virtualization threshold!) so virtualized MessageViewport is exercised!
  for (let i = 0; i < 56; i++) {
    await rpc('channel.publish', {
      sourceId: src.id,
      externalId: `zoom-post-${i}`,
      publishedAt: base + i * 1000,
      title: `Zoomable Story ${i + 1} — Fixed Typography & Smooth GPU Scale`,
      body: `Detailed editorial paragraph for story ${i + 1} verifying that pinch-to-zoom scales messages like a crisp vector image without changing a single line break or reflowing text. `.repeat(3),
    })
  }

  await f.until(
    async () =>
      fetch(`http://127.0.0.1:${port}/api/health`)
        .then((r) => r.ok)
        .catch(() => false),
    'temporary Web ready',
  )

  const token = fs.readFileSync(path.join(f.env.AEXUS_BOT_HOME, 'control.token'), 'utf8').trim()
  browser = await chromium.launch({ headless: true, ...(process.platform === 'darwin' ? { channel: 'chrome' } : {}) })
  page = await browser.newPage({ viewport: { width: 1280, height: 820 } })
  page.setDefaultTimeout(15000)
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`))

  await page.goto(`http://127.0.0.1:${port}`)
  const input = page.locator('.web-login input')
  const ready = page.locator('.message-view:not([hidden]), .news-view:not([hidden])').first()
  await expect(input.or(ready).first()).toBeVisible({ timeout: 15000 })
  if (await input.isVisible()) {
    await input.fill(token)
    await page.getByRole('button', { name: 'Enter workspace', exact: true }).click()
  }
  await expect(ready).toBeVisible({ timeout: 15000 })

  await page.evaluate((channelId) => window.agents.call('view.open', { kind: 'news', channelId }), ch.id)
  await page.waitForSelector('.channel-timeline .channel-news-item', { timeout: 15000 })
  await waitFrames(8)

  // 1. CHANNEL (VIRTUALIZED 56-POST) VIEW: Capture 100% baseline card metrics
  const convBase = await readZoomAndLayout('.channel-feed', '.channel-news-card')
  assert.ok(convBase?.cardMetrics, `Channel baseline card missing: ${JSON.stringify(convBase)}`)
  if (SHOT_DIR) await page.screenshot({ path: path.join(SHOT_DIR, '01-channel-100.png') })

  // Continuous 20-frame pinch-in (zoom in to ~1.5x)
  const convPinchIn = await pinchSmoothly('.channel-feed', -2.2, 20)
  const convZoomIn = await readZoomAndLayout('.channel-feed', '.channel-news-card')
  const sameCardZoomIn = await readSpecificCardMetrics('.channel-feed', convBase.cardMetrics.id)
  assert.ok(convZoomIn && convZoomIn.varZoom > 1.3 && convZoomIn.matrixScale > 1.3, `Channel zoom-in failed: ${JSON.stringify(convZoomIn)}`)
  assert.equal(convPinchIn.addedRemovedNodes, 0, `Zero DOM mutations during active pinch (got ${convPinchIn.addedRemovedNodes})`)
  if (convPinchIn.preSettleTop !== null && convPinchIn.postSettleTop !== null) {
    assert.ok(
      Math.abs(convPinchIn.postSettleTop - convPinchIn.preSettleTop) <= 2,
      `Settle jump too large: pre=${convPinchIn.preSettleTop}, post=${convPinchIn.postSettleTop}`,
    )
  }
  assert.ok(sameCardZoomIn, 'Anchor card remained mounted after zoom-in')
  assert.equal(sameCardZoomIn.offsetWidth, convBase.cardMetrics.offsetWidth, 'Card logical width MUST stay fixed on zoom-in (zero text reflow!)')
  assert.equal(sameCardZoomIn.offsetHeight, convBase.cardMetrics.offsetHeight, 'Card logical height MUST stay fixed on zoom-in (zero text reflow!)')
  assert.equal(sameCardZoomIn.lineCount, convBase.cardMetrics.lineCount, 'Text line count MUST stay identical on zoom-in!')
  assert.ok(
    Math.abs(sameCardZoomIn.visualWidth - convBase.cardMetrics.offsetWidth * convZoomIn.varZoom) <= 2,
    `Visual scaled width mismatch: ${sameCardZoomIn.visualWidth} vs ${convBase.cardMetrics.offsetWidth * convZoomIn.varZoom}`,
  )
  if (SHOT_DIR) await page.screenshot({ path: path.join(SHOT_DIR, '02-channel-zoom-in.png') })

  // Continuous 28-frame pinch-out (zoom out from ~1.5x down to ~0.7x)
  const convPinchOut = await pinchSmoothly('.channel-feed', 3.0, 28)
  const convZoomOut = await readZoomAndLayout('.channel-feed', '.channel-news-card')
  const sameCardZoomOut = await readSpecificCardMetrics('.channel-feed', convBase.cardMetrics.id)
  assert.ok(convZoomOut && convZoomOut.varZoom < 0.85 && convZoomOut.matrixScale < 0.85, `Channel zoom-out failed: ${JSON.stringify(convZoomOut)}`)
  assert.equal(convPinchOut.addedRemovedNodes, 0, `Zero DOM mutations during zoom-out pinch (got ${convPinchOut.addedRemovedNodes})`)
  assert.ok(sameCardZoomOut, 'Anchor card remained mounted after zoom-out')
  assert.equal(sameCardZoomOut.offsetWidth, convBase.cardMetrics.offsetWidth, 'Card logical width MUST stay fixed on zoom-out!')
  assert.equal(sameCardZoomOut.offsetHeight, convBase.cardMetrics.offsetHeight, 'Card logical height MUST stay fixed on zoom-out!')
  assert.equal(sameCardZoomOut.lineCount, convBase.cardMetrics.lineCount, 'Text line count MUST stay identical on zoom-out!')
  assert.ok(convZoomOut.scrollWidth <= convZoomOut.clientWidth + 2, `Zero horizontal overflow when zoomed out (${convZoomOut.scrollWidth} <= ${convZoomOut.clientWidth})`)
  if (SHOT_DIR) await page.screenshot({ path: path.join(SHOT_DIR, '03-channel-zoom-out.png') })

  // Verify virtualized scrolling up while zoomed out works smoothly (no blank viewport!)
  await page.evaluate(() => {
    const el = document.querySelector('.channel-feed')
    el.scrollTop = Math.round(el.scrollHeight * 0.35)
  })
  await waitFrames(6)
  const midScrollCards = await page.evaluate(() => document.querySelectorAll('.channel-feed .channel-news-card').length)
  assert.ok(midScrollCards >= 8, `Virtualized feed renders cards after scrolling while zoomed out (got ${midScrollCards})`)

  // Pinch back to ~1.35x so we test persistence later
  await pinchSmoothly('.channel-feed', -2.5, 22)
  const convFinal = await readZoomAndLayout('.channel-feed', '.channel-news-card')
  assert.ok(convFinal && convFinal.varZoom > 1.15, `Channel final zoom check: ${JSON.stringify(convFinal)}`)

  // 2. BOARD VIEW: fixed masonry columns & card layout across zoom + Post Detail pinch-zoom
  await page.click('.channel-view-switch button:has-text("Board")')
  await page.waitForSelector('.channel-post-browser .channel-post-card', { timeout: 15000 })
  await waitFrames(6)
  const boardBase = await readZoomAndLayout('.channel-feed', '.channel-post-card')
  assert.ok(boardBase?.cardMetrics, 'Board baseline card missing')
  await pinchSmoothly('.channel-feed', 2.5, 14)
  const boardZoomOut = await readZoomAndLayout('.channel-feed', '.channel-post-card')
  const boardCardAfter = await readSpecificCardMetrics('.channel-feed', boardBase.cardMetrics.id)
  assert.ok(boardZoomOut && boardZoomOut.varZoom < 0.85 && boardZoomOut.matrixScale < 0.85, `Board zoom-out failed: ${JSON.stringify(boardZoomOut)}`)
  assert.equal(boardCardAfter.offsetWidth, boardBase.cardMetrics.offsetWidth, 'Board card width MUST stay fixed (no column jump or text reflow!)')
  assert.equal(boardCardAfter.offsetHeight, boardBase.cardMetrics.offsetHeight, 'Board card height MUST stay fixed!')
  if (SHOT_DIR) await page.screenshot({ path: path.join(SHOT_DIR, '04-board-zoom-out.png') })

  // Open Post Detail modal & pinch-zoom inside it
  await page.click('.channel-post-card .channel-post-open')
  await page.waitForSelector('.channel-post-detail-stage .channel-news-card', { timeout: 10000 })
  await waitFrames(5)
  const detailBase = await readZoomAndLayout('.channel-post-detail-scroll', '.channel-news-card')
  await pinchSmoothly('.channel-post-detail-scroll', -2.5, 14)
  const detailZoomIn = await readZoomAndLayout('.channel-post-detail-scroll', '.channel-news-card')
  const detailCardAfter = await readSpecificCardMetrics('.channel-post-detail-scroll', 'detail')
  assert.ok(detailZoomIn && detailZoomIn.varZoom > 1.2 && detailZoomIn.matrixScale > 1.2, `Detail zoom-in failed: ${JSON.stringify(detailZoomIn)}`)
  assert.equal(detailCardAfter.offsetWidth, detailBase.cardMetrics.offsetWidth, 'Detail article width MUST stay fixed on zoom-in!')
  assert.equal(detailCardAfter.lineCount, detailBase.cardMetrics.lineCount, 'Detail article text line count MUST stay identical on zoom-in!')
  if (SHOT_DIR) await page.screenshot({ path: path.join(SHOT_DIR, '05-detail-zoom-in.png') })
  await page.click('.channel-post-detail-close')
  await page.waitForSelector('.channel-post-detail-overlay', { state: 'detached', timeout: 5000 })

  // 3. POSTS VIEW (VIRTUALIZED): fixed layout & smooth pinch
  await page.click('.channel-view-switch button:has-text("Posts")')
  await page.waitForSelector('.channel-posts-timeline .channel-posts-item', { timeout: 15000 })
  await waitFrames(6)
  const postsBase = await readZoomAndLayout('.channel-feed', '.channel-news-card')
  await pinchSmoothly('.channel-feed', -2.2, 16)
  const postsZoomIn = await readZoomAndLayout('.channel-feed', '.channel-news-card')
  const postsCardAfter = await readSpecificCardMetrics('.channel-feed', postsBase.cardMetrics.id)
  assert.ok(postsZoomIn && postsZoomIn.varZoom > 1.2 && postsZoomIn.matrixScale > 1.2, `Posts zoom-in failed: ${JSON.stringify(postsZoomIn)}`)
  assert.equal(postsCardAfter.offsetWidth, postsBase.cardMetrics.offsetWidth, 'Posts card width MUST stay fixed on zoom-in!')
  assert.equal(postsCardAfter.offsetHeight, postsBase.cardMetrics.offsetHeight, 'Posts card height MUST stay fixed on zoom-in!')
  assert.equal(postsCardAfter.lineCount, postsBase.cardMetrics.lineCount, 'Posts text line count MUST stay identical on zoom-in!')

  // 4. PER-VIEW PERSISTENCE: switch back to Channel and Board
  await page.click('.channel-view-switch button:has-text("Channel")')
  await page.waitForSelector('.channel-timeline .channel-news-item', { timeout: 15000 })
  await waitFrames(6)
  const convRestored = await readZoomAndLayout('.channel-feed', '.channel-news-card')
  assert.ok(Math.abs(convRestored.varZoom - convFinal.varZoom) < 0.02, `Channel zoom not restored: ${JSON.stringify({ convRestored, convFinal })}`)
  assert.ok(Math.abs(convRestored.matrixScale - convFinal.varZoom) < 0.02, `Channel transform scale not restored: ${JSON.stringify(convRestored)}`)

  await page.click('.channel-view-switch button:has-text("Board")')
  await page.waitForSelector('.channel-post-browser .channel-post-card', { timeout: 15000 })
  await waitFrames(6)
  const boardRestored = await readZoomAndLayout('.channel-feed', '.channel-post-card')
  assert.ok(Math.abs(boardRestored.varZoom - boardZoomOut.varZoom) < 0.02, `Board zoom not restored: ${JSON.stringify({ boardRestored, boardZoomOut })}`)

  assert.equal(errors.length, 0, `Page errors: ${errors.join('; ')}`)
  const sortedFrames = [...convPinchIn.frameTimes].sort((a, b) => a - b)
  const medianFrameMs = Math.round((sortedFrames[Math.floor(sortedFrames.length / 2)] ?? 0) * 10) / 10
  console.log(
    JSON.stringify(
      {
        ok: true,
        medianPinchFrameMs: medianFrameMs,
        midPinchDomMutations: convPinchIn.addedRemovedNodes,
        settleJumpPx:
          convPinchIn.preSettleTop !== null && convPinchIn.postSettleTop !== null
            ? Math.round(Math.abs(convPinchIn.postSettleTop - convPinchIn.preSettleTop) * 100) / 100
            : null,
        convBase: convBase.cardMetrics,
        convZoomIn: { varZoom: convZoomIn.varZoom, card: sameCardZoomIn },
        convZoomOut: { varZoom: convZoomOut.varZoom, card: sameCardZoomOut },
        boardZoomOut: { varZoom: boardZoomOut.varZoom, card: boardCardAfter },
        detailZoomIn: { varZoom: detailZoomIn.varZoom, card: detailCardAfter },
        postsZoomIn: { varZoom: postsZoomIn.varZoom, card: postsCardAfter },
      },
      null,
      2,
    ),
  )
} finally {
  if (browser) await browser.close().catch(() => {})
  if (f) await f.close().catch(() => {})
  fs.rmSync(temp, { recursive: true, force: true })
}
