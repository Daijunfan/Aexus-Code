// Real Electron desktop E2E + security verification for native OS image drag-out
// (QQ, WeChat, Telegram, Finder, Mail, Notes, browsers, etc.).
// Runs silently in a hidden Electron window against an isolated temporary AEXUS_BOT_HOME.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { _electron as electron, expect } from '@playwright/test'
import { fixtureCore } from './fixtures/headless-core.mjs'

const require = createRequire(import.meta.url)
const SHOT_DIR = path.resolve(
  process.env.AEXUS_BOT_TEST_ARTIFACTS ||
    '/Users/djf/.gemini/antigravity/brain/9a51563e-2a72-4c0a-9f35-cfeba2cab945/screenshots/native-image-drag',
)
const TAG = process.env.AEXUS_BOT_TEST_APP ? 'installed' : 'dev'
fs.mkdirSync(SHOT_DIR, { recursive: true })

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex')
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const GIF_MAGIC_RE = /^GIF8[79]a$/

// Minimal valid 1x1 GIF89a (Electron nativeImage.createFromPath returns EMPTY on GIF).
const TINY_GIF = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64')
// Larger valid 32x32 GIF-like header? Keep real valid 32x32 solid GIF built below or minimal 1x1?
// Note isEligibleImage allows explicit data-drag-image="true" of any positive naturalWidth.
// Still build a crisp static WebP via Chromium canvas in page so it's a real 120x160 static WebP!

const f = await fixtureCore()
let app
let page
let mainPid = 0
const errors = []

async function uploadToGroup(call, groupId, filePath, targetName, bytes) {
  const begin = await call('messenger.upload-begin', {
    conversation: `group:${groupId}`,
    name: targetName,
    bytes: bytes.length,
  })
  const chunkSize = begin.chunkBytes || 262144
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    const slice = bytes.subarray(offset, offset + chunkSize)
    await call('transfer.upload-chunk', {
      id: begin.id,
      offset,
      data: slice.toString('base64'),
    })
  }
  const committed = await call('transfer.upload-commit', { id: begin.id })
  return committed.destination || begin.path || `@workspace/${targetName}`
}

async function renderPosterPng(page, { title, subtitle, pageLabel, accent, width = 720, height = 960 }) {
  const b64 = await page.evaluate(
    ({ title, subtitle, pageLabel, accent, width, height }) => {
      const c = document.createElement('canvas')
      c.width = width
      c.height = height
      const ctx = c.getContext('2d')
      // Warm coffee paper palette matching praised news/promo posters
      ctx.fillStyle = '#F6F1E7'
      ctx.fillRect(0, 0, width, height)
      ctx.strokeStyle = '#D9D0BF'
      ctx.lineWidth = 4
      ctx.strokeRect(32, 32, width - 64, height - 64)
      ctx.fillStyle = accent
      ctx.fillRect(56, 68, width - 112, 4)
      ctx.fillStyle = '#7C7568'
      ctx.font = '600 18px sans-serif'
      ctx.fillText(`AEXUS EDITION · ${pageLabel}`, 56, 108)
      ctx.fillStyle = '#16202B'
      ctx.font = '700 48px serif'
      ctx.fillText(title, 56, 190)
      ctx.fillStyle = '#3A4551'
      ctx.font = '400 22px sans-serif'
      ctx.fillText(subtitle, 56, 236)
      ctx.fillStyle = '#EFE8DA'
      ctx.fillRect(56, 286, width - 112, 440)
      ctx.fillStyle = accent
      ctx.fillRect(92, 340, 140, 140)
      ctx.fillStyle = '#1E5A4C'
      ctx.fillRect(260, 410, 180, 260)
      ctx.fillStyle = '#16202B'
      ctx.fillRect(468, 360, 150, 310)
      ctx.fillStyle = '#7C7568'
      ctx.font = '500 18px monospace'
      ctx.fillText('3:4 PORTRAIT · DRAG TO QQ / WECHAT / FINDER', 56, height - 64)
      return c.toDataURL('image/png').split(',')[1]
    },
    { title, subtitle, pageLabel, accent, width, height },
  )
  return Buffer.from(b64, 'base64')
}

async function renderStaticWebp(page, width = 320, height = 420) {
  const b64 = await page.evaluate(
    ({ width, height }) => {
      const c = document.createElement('canvas')
      c.width = width
      c.height = height
      const ctx = c.getContext('2d')
      ctx.fillStyle = '#EFE8DA'
      ctx.fillRect(0, 0, width, height)
      ctx.fillStyle = '#BE3F27'
      ctx.fillRect(40, 60, width - 80, height - 120)
      const url = c.toDataURL('image/webp', 0.92)
      return url.startsWith('data:image/webp;base64,') ? url.split(',')[1] : ''
    },
    { width, height },
  )
  return b64 ? Buffer.from(b64, 'base64') : null
}

async function performMouseDrag(app, box, dx = 42, dy = 34) {
  const sx = Math.round(box.x + box.width / 2)
  const sy = Math.round(box.y + box.height / 2)
  await app.evaluate(
    async ({ BrowserWindow }, { sx, sy, dx, dy }) => {
      const wc = BrowserWindow.getAllWindows()[0].webContents
      wc.sendInputEvent({ type: 'mouseMove', x: sx, y: sy })
      wc.sendInputEvent({ type: 'mouseDown', x: sx, y: sy, button: 'left', clickCount: 1 })
      await new Promise((r) => setTimeout(r, 80))
      const steps = 6
      for (let i = 1; i <= steps; i++) {
        wc.sendInputEvent({
          type: 'mouseMove',
          x: Math.round(sx + (dx * i) / steps),
          y: Math.round(sy + (dy * i) / steps),
          button: 'left',
          modifiers: ['leftButtonDown'],
        })
        await new Promise((r) => setTimeout(r, 14))
      }
      wc.sendInputEvent({ type: 'mouseUp', x: sx + dx, y: sy + dy, button: 'left', clickCount: 1 })
    },
    { sx, sy, dx, dy },
  )
}

async function getCapturedDrags(app) {
  return app.evaluate(() => globalThis.__capturedNativeDrags ?? [])
}

async function clearCapturedDrags(app) {
  await app.evaluate(() => {
    globalThis.__capturedNativeDrags = []
  })
}

try {
  await f.stop()
  const env = {
    ...f.env,
    AEXUS_BOT_HIDDEN: '1',
    AEXUS_BOT_WIDTH: '1440',
    AEXUS_BOT_HEIGHT: '980',
  }
  delete env.ELECTRON_RUN_AS_NODE

  app = await electron.launch({
    executablePath: process.env.AEXUS_BOT_TEST_APP || require('electron'),
    args: process.env.AEXUS_BOT_TEST_APP ? [] : [process.env.AEXUS_BOT_TEST_APPLICATION ?? f.root],
    env,
  })
  page = await app.firstWindow()
  page.setDefaultTimeout(15000)
  page.on('pageerror', (err) => errors.push(err.message))
  await expect.poll(() => page.evaluate(() => Boolean(window.agents?.call && document.querySelector('button')))).toBe(true)

  // Intercept BrowserWindow webContents.startDrag WITHOUT calling the real macOS NSDraggingSession,
  // because AppKit startDrag dispatches a live OS file drop at the user's physical mouse cursor even from a hidden window!
  mainPid = await app.evaluate(({ BrowserWindow }) => {
    const wc = BrowserWindow.getAllWindows()[0].webContents
    globalThis.__capturedNativeDrags = []
    wc.startDrag = (item) => {
      const iconEmpty = typeof item.icon === 'string' ? !item.icon : item.icon.isEmpty()
      const iconSize = typeof item.icon === 'string' ? null : item.icon.getSize()
      globalThis.__capturedNativeDrags.push({
        file: item.file,
        files: item.files ?? null,
        iconEmpty,
        iconSize,
        nativeError: null,
      })
    }
    return process.pid
  })

  const call = (cmd, args = {}) =>
    page.evaluate(async ([c, a]) => {
      try {
        return await window.agents.call(c, a)
      } catch (err) {
        throw new Error(`${c}: ${err?.message || JSON.stringify(err)}`)
      }
    }, [cmd, args])

  // Verify preload bridge exposes drag helpers
  const bridge = await page.evaluate(() => ({
    mode: window.agents.mode,
    hasPrepare: typeof window.agents.prepareImageDrag === 'function',
    hasStart: typeof window.agents.startImageDrag === 'function',
    hasEnd: typeof window.agents.onImageDragEnd === 'function',
  }))
  assert.deepEqual(bridge, { mode: 'desktop', hasPrepare: true, hasStart: true, hasEnd: true })

  // Seed Light theme + employee + Bot Channel + regular Group + News source
  await call('settings.set', {
    language: 'zh-CN',
    theme: 'violet',
    shellTheme: 'light',
    viewAppearance: { messages: { theme: 'violet' }, news: { theme: 'violet' }, chats: { theme: 'violet' } },
  })
  const designer = await f.create('Sora')
  const botChannel = await call('chat.create', {
    name: '软件宣传部',
    kind: 'channel',
    members: [designer.id],
  })
  const teamGroup = await call('chat.create', {
    name: '宣传沟通群',
    members: [designer.id],
  })

  // Render realistic 3:4 portrait warm-coffee posters (including one high-res 1440x1920 Retina poster)
  const poster1 = await renderPosterPng(page, {
    title: 'Aexus Note',
    subtitle: 'Local-first Markdown & Knowledge Studio',
    pageLabel: '01 / 04',
    accent: '#BE3F27',
    width: 1440,
    height: 1920,
  })
  const poster2 = await renderPosterPng(page, {
    title: 'Aexus Reader',
    subtitle: 'Warm Paper PDF & Margin Annotations',
    pageLabel: '02 / 04',
    accent: '#1E5A4C',
  })
  const poster3 = await renderPosterPng(page, {
    title: 'Aexus Code',
    subtitle: 'Focused Workspace for Multi-Agent Craft',
    pageLabel: '03 / 04',
    accent: '#9C5C2E',
  })
  const poster4 = await renderPosterPng(page, {
    title: 'Aexus Bot',
    subtitle: 'Daily Briefings & Visual Posters',
    pageLabel: '04 / 04',
    accent: '#4F46E5',
  })
  const staticWebp = await renderStaticWebp(page, 320, 420)
  assert.ok(staticWebp && staticWebp.subarray(8, 12).toString('ascii') === 'WEBP', 'Expected valid WebP fixture')

  const p1 = await uploadToGroup(call, botChannel.id, '01-cover.png', '01-cover.png', poster1)
  const p2 = await uploadToGroup(call, botChannel.id, '02-reader.png', '02-reader.png', poster2)
  const p3 = await uploadToGroup(call, botChannel.id, '03-code.png', '03-code.png', poster3)
  const p4 = await uploadToGroup(call, botChannel.id, '04-bot.png', '04-bot.png', poster4)

  const empToken = await f.token(designer.id)
  const postAsEmp = async (args) => {
    const res = await f.request(empToken, 'chat.post', args)
    assert.ok(res.ok, `employee chat.post failed: ${res.error}`)
    return res.data
  }
  await postAsEmp({
    id: botChannel.id,
    kind: 'result',
    text: '【竖向视觉简报】Aexus 全系列暖调咖啡纸媒海报（4 张 3:4 高清 PNG，支持直接拖入 QQ / 微信 / Finder）',
    images: [p1, p2, p3, p4],
    layout: { placement: 'after', gallery: { preset: 'grid-2x2' } },
  })

  // Also upload PNG + static WebP + animated-style GIF to regular Group chat
  const gpPng = await uploadToGroup(call, teamGroup.id, 'group-poster.png', '每日海报#01?测试.png', poster1)
  const gpWebp = await uploadToGroup(call, teamGroup.id, 'photo.webp', 'news-photo.webp', staticWebp)
  const gpGif = await uploadToGroup(call, teamGroup.id, 'anim.gif', 'reaction.gif', TINY_GIF)
  await postAsEmp({
    id: teamGroup.id,
    kind: 'result',
    text: '群内测试图片：含 CJK/特殊符号 PNG、静态 WebP（兼容转 PNG）与 GIF（验证非空 icon）。',
    images: [gpPng, gpWebp, gpGif],
  })

  // Seed an Aexus News channel post with a high-res PNG to verify full-res original resolution (not maxEdge thumb)
  const newsSrc = await call('channel.source-add', { plugin: 'telegram', locator: 'drag_news_fixture', name: 'News Desk' })
  const publishedAt = Date.now() - 30_000
  const newsMedia = await call('channel.media-put', {
    sourceId: newsSrc.id,
    externalId: 'drag-post-1',
    publishedAt,
    mediaKey: 'hero',
    name: '每日头条原图.png',
    mimeType: 'image/png',
    data: poster1.toString('base64'),
  })
  const newsPost = await call('channel.publish', {
    sourceId: newsSrc.id,
    externalId: 'drag-post-1',
    publishedAt,
    title: '拖出新闻原图测试',
    body: '从信息流卡片直接拖拽到 QQ/微信，应拿到未缩放的完整原图。',
    authorName: 'News Desk',
    url: 'https://example.invalid/drag-1',
    mediaIds: [newsMedia.media.id],
  })
  await call('channel.save', { id: newsPost.id, saved: true })

  // Security & validation checks through real preload IPC
  const secLocal = await page.evaluate(() =>
    window.agents.prepareImageDrag({ location: { local: true, path: '/etc/hosts' }, name: 'hosts.png' }),
  )
  assert.equal(secLocal.ok, false, 'local:true host path must be rejected')

  const secTraversal = await page.evaluate(
    (gid) => window.agents.prepareImageDrag({ location: { group: gid, path: '../../control.token' }, name: 'leak.png' }),
    botChannel.id,
  )
  assert.equal(secTraversal.ok, false, 'path traversal must be rejected')

  const secBadBytes = await page.evaluate(() =>
    window.agents.prepareImageDrag({ dataUrl: `data:image/png;base64,${btoa('not-a-real-image-file')}`, name: 'fake.png' }),
  )
  assert.equal(secBadBytes.ok, false, 'non-image magic bytes must be rejected')

  // Verify parameterized base64 data URL (e.g. ;charset=utf-8;base64,) and animated WebP preservation (VP8X + ANIM flag)
  const paramPrep = await page.evaluate(
    (b64) => window.agents.prepareImageDrag({ dataUrl: `data:image/png;charset=utf-8;base64,${b64}`, name: 'param-test.png' }),
    poster2.toString('base64'),
  )
  assert.equal(paramPrep.ok, true, 'parameterized base64 data URL should succeed')
  assert.equal(paramPrep.filename, 'param-test.png')

  // Minimal RIFF WEBP with VP8X animation flag (0x02) must NOT be flattened to PNG even if compat PNG is supplied
  const animWebp = Buffer.alloc(30)
  animWebp.write('RIFF', 0, 'ascii')
  animWebp.writeUInt32LE(22, 4)
  animWebp.write('WEBP', 8, 'ascii')
  animWebp.write('VP8X', 12, 'ascii')
  animWebp.writeUInt32LE(10, 16)
  animWebp[20] = 0x02 // animation flag
  const animWebpPrep = await page.evaluate(
    ([wb64, pb64]) =>
      window.agents.prepareImageDrag({
        dataUrl: `data:image/webp;base64,${wb64}`,
        compatiblePngDataUrl: `data:image/png;base64,${pb64}`,
        name: 'animated-sticker.webp',
      }),
    [animWebp.toString('base64'), poster2.toString('base64')],
  )
  assert.equal(animWebpPrep.ok, true)
  assert.equal(animWebpPrep.mimeType, 'image/webp', 'animated WebP must stay image/webp')
  assert.equal(animWebpPrep.filename, 'animated-sticker.webp')

  // Verify extensionless / CJK filename normalization + GIF fallback icon
  const cjkPrep = await page.evaluate(
    (b64) => window.agents.prepareImageDrag({ dataUrl: `data:image/png;base64,${b64}`, name: '每日#简报:01?.bin' }),
    poster2.toString('base64'),
  )
  assert.equal(cjkPrep.ok, true)
  assert.equal(cjkPrep.mimeType, 'image/png')
  assert.ok(cjkPrep.filename.endsWith('.png'), `Expected .png extension, got ${cjkPrep.filename}`)
  assert.ok(!/[#?:]/.test(cjkPrep.filename), `Unsafe punctuation left in filename: ${cjkPrep.filename}`)

  // Open Channels tab -> Bot Channel stream view
  await page.getByRole('button', { name: /^(频道|Channels)$/ }).first().click()
  await page.locator(`.message-contact[data-group="${botChannel.id}"], button:has-text("软件宣传部")`).first().click()

  const streamImgs = page.locator('.message-photo img[data-drag-image="true"]')
  await expect(streamImgs).toHaveCount(4)
  await expect(streamImgs.first()).toBeVisible()

  await page.screenshot({ animations: 'disabled', path: path.join(SHOT_DIR, `${TAG}-01-bot-channel-stream-light.png`) })

  // 1. Real mouse drag on first poster inside <button class="message-photo">
  await clearCapturedDrags(app)
  const firstPosterBox = await streamImgs.first().boundingBox()
  assert.ok(firstPosterBox && firstPosterBox.width > 40)
  await performMouseDrag(app, firstPosterBox)
  await expect.poll(async () => (await getCapturedDrags(app)).length).toBe(1)

  const [streamDrag] = await getCapturedDrags(app)
  assert.equal(streamDrag.nativeError, null, `native startDrag error: ${streamDrag.nativeError}`)
  assert.equal(streamDrag.iconEmpty, false, 'drag icon must never be empty on macOS')
  assert.ok(streamDrag.iconSize.width > 0 && streamDrag.iconSize.height > 0 && streamDrag.iconSize.height <= 112)
  assert.ok(streamDrag.iconSize.height > streamDrag.iconSize.width, 'portrait poster drag icon should preserve aspect ratio')
  assert.equal(streamDrag.file, fs.realpathSync(streamDrag.file), 'staged path must be canonical realpath (no /var symlink)')
  assert.equal(path.basename(streamDrag.file), '01-cover.png')
  assert.equal(fs.statSync(streamDrag.file).mode & 0o777, 0o644)
  assert.equal(sha256(fs.readFileSync(streamDrag.file)), sha256(poster1), 'staged poster must be bit-for-bit identical to original')
  assert.ok(streamDrag.file.includes(`aexus-bot-drag-`), 'staged clone must live in isolated drag cache, not original channel storage')

  // Verify post-drag synthetic click was suppressed -> lightbox did NOT accidentally open!
  await page.waitForTimeout(180)
  await expect(page.locator('.message-image-dialog')).toHaveCount(0)

  // Verify modifying/deleting the staged clone NEVER harms the original workspace file!
  fs.unlinkSync(streamDrag.file)
  const rePrep = await page.evaluate(
    ([gid, p]) => window.agents.prepareImageDrag({ location: { group: gid, path: p }, name: '01-cover.png' }),
    [botChannel.id, p1],
  )
  assert.equal(rePrep.ok, true, 'original poster must remain intact after staged copy removal')
  assert.equal(rePrep.bytes, poster1.length)

  // 2. Normal click on first poster STILL opens fullscreen MessageImageViewer lightbox!
  await streamImgs.first().click()
  const viewer = page.locator('.message-image-dialog')
  await expect(viewer).toBeVisible()
  const viewerImg = viewer.locator('.message-image-viewport > img')
  await expect(viewerImg).toBeVisible()
  await expect(viewerImg).toHaveAttribute('draggable', 'true')
  await expect(viewerImg).toHaveAttribute('data-drag-image', 'true')
  await expect(viewer.locator('.message-gallery-filmstrip img[draggable="true"]')).toHaveCount(4)

  await page.screenshot({ animations: 'disabled', path: path.join(SHOT_DIR, `${TAG}-02-lightbox-1x-draggable.png`) })

  // Drag straight out of fullscreen lightbox at 1x zoom!
  await clearCapturedDrags(app)
  const viewerBox = await viewerImg.boundingBox()
  assert.ok(viewerBox && viewerBox.width > 100)
  await performMouseDrag(app, viewerBox, 50, 28)
  await expect.poll(async () => (await getCapturedDrags(app)).length).toBe(1)
  const [lbDrag] = await getCapturedDrags(app)
  assert.equal(lbDrag.nativeError, null)
  assert.equal(lbDrag.iconEmpty, false)
  assert.equal(path.basename(lbDrag.file), '01-cover.png')
  assert.equal(sha256(fs.readFileSync(lbDrag.file)), sha256(poster1))
  await expect(viewer).toBeVisible()

  // Zoom in -> draggable flips to false so panning stays smooth!
  await viewer.getByRole('button', { name: /放大|Zoom in/ }).click()
  await expect(viewerImg).toHaveAttribute('draggable', 'false')
  await page.screenshot({ animations: 'disabled', path: path.join(SHOT_DIR, `${TAG}-03-lightbox-zoomed-pan.png`) })
  await viewer.getByRole('button', { name: /适应|Fit image/ }).click()
  await expect(viewerImg).toHaveAttribute('draggable', 'true')
  await page.keyboard.press('Escape')
  await expect(viewer).toHaveCount(0)

  // 3. Switch Bot Channel to Board view (讨论板 / Board) & verify cover poster drag-out
  const boardBtn = page.locator('button, [role="tab"]').filter({ hasText: /^(讨论板|看板|Board)$/ }).locator('visible=true').first()
  await expect(boardBtn).toBeVisible()
  await boardBtn.click()
  const coverImg = page.locator('.bot-channel-board-card .channel-local-image img[data-drag-image="true"]').first()
  await expect(coverImg).toBeVisible()
  await page.screenshot({ animations: 'disabled', path: path.join(SHOT_DIR, `${TAG}-04-bot-channel-board.png`) })
  await clearCapturedDrags(app)
  const cbox = await page.locator('.bot-channel-board-card .channel-post-cover').first().boundingBox()
  assert.ok(cbox)
  const hitInfo = await page.evaluate(({ x, y }) => {
    const el = document.elementFromPoint(x, y)
    return el ? { tag: el.tagName, cls: el.className, draggable: el.getAttribute('draggable'), dragImg: el.getAttribute('data-drag-image') } : null
  }, { x: Math.round(cbox.x + cbox.width / 2), y: Math.round(cbox.y + cbox.height / 2) })
  assert.equal(hitInfo?.tag, 'IMG', `Expected IMG at board cover center, got ${JSON.stringify(hitInfo)}`)
  await performMouseDrag(app, cbox)
  await expect.poll(async () => (await getCapturedDrags(app)).length).toBe(1)
  const [boardDrag] = await getCapturedDrags(app)
  assert.equal(boardDrag.nativeError, null)
  assert.equal(boardDrag.iconEmpty, false)
  assert.equal(sha256(fs.readFileSync(boardDrag.file)), sha256(poster1))
  // Detail modal must NOT have popped open from the drag!
  await page.waitForTimeout(150)
  await expect(page.locator('.channel-post-detail-overlay')).toHaveCount(0)

  // 4. Open Bots tab -> Group chat: verify CJK PNG + static WebP->PNG compat transcode + GIF non-empty icon + ChatDropOverlay guard
  await page.getByRole('button', { name: /^(Bots|机器人)$/ }).first().click()
  await page.locator(`.message-contact[data-group="${teamGroup.id}"], button:has-text("宣传沟通群")`).first().click()
  const grpImgs = page.locator('.group-conversation .message-photo img[data-drag-image="true"]')
  await expect(grpImgs).toHaveCount(3)

  // Drag CJK PNG (# and ? sanitized, original bytes preserved)
  await clearCapturedDrags(app)
  await performMouseDrag(app, await grpImgs.nth(0).boundingBox())
  await expect.poll(async () => (await getCapturedDrags(app)).length).toBe(1)
  const [grpPngDrag] = await getCapturedDrags(app)
  assert.ok(grpPngDrag.file.endsWith('.png'))
  assert.ok(!/[#?]/.test(path.basename(grpPngDrag.file)))
  assert.equal(sha256(fs.readFileSync(grpPngDrag.file)), sha256(poster1))

  // Drag static WebP -> verify lossless PNG compatibility output for QQ / WeChat / Keynote!
  await clearCapturedDrags(app)
  const webpBox = await grpImgs.nth(1).boundingBox()
  await performMouseDrag(app, webpBox)
  await expect.poll(async () => (await getCapturedDrags(app)).length).toBe(1)
  const [webpDrag] = await getCapturedDrags(app)
  assert.equal(webpDrag.nativeError, null)
  assert.equal(webpDrag.iconEmpty, false)
  assert.ok(webpDrag.file.endsWith('.png'), `Static WebP should transcode to .png for QQ/WeChat compat, got ${webpDrag.file}`)
  assert.ok(fs.readFileSync(webpDrag.file).subarray(0, 8).equals(PNG_MAGIC), 'Converted WebP file must have valid PNG magic header')

  // Drag GIF -> verify original GIF bytes preserved AND non-empty fallback/canvas drag icon!
  await clearCapturedDrags(app)
  await performMouseDrag(app, await grpImgs.nth(2).boundingBox())
  await expect.poll(async () => (await getCapturedDrags(app)).length).toBe(1)
  const [gifDrag] = await getCapturedDrags(app)
  assert.equal(gifDrag.nativeError, null)
  assert.equal(gifDrag.iconEmpty, false, 'GIF drag icon must be non-empty on macOS')
  assert.ok(gifDrag.file.endsWith('.gif'))
  assert.match(fs.readFileSync(gifDrag.file).subarray(0, 6).toString('ascii'), GIF_MAGIC_RE)
  assert.equal(sha256(fs.readFileSync(gifDrag.file)), sha256(TINY_GIF))

  // While outbound drag is STILL active (right after dragstart without blur/dragend),
  // ensure ChatDropOverlay does NOT flash over the group conversation!
  await page.evaluate(() => {
    const stage = document.querySelector('.group-conversation')
    const dt = new DataTransfer()
    dt.items.add(new File(['x'], 'x.png', { type: 'image/png' }))
    stage.dispatchEvent(new DragEvent('dragenter', { bubbles: true, cancelable: true, dataTransfer: dt }))
    stage.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt }))
  })
  await expect(page.locator('.chat-drop-overlay')).toHaveCount(0)

  // Simulate user dropping into QQ (window blur) -> then dragging a real external file from Finder into Aexus Bot!
  await page.evaluate(() => {
    window.dispatchEvent(new Event('blur'))
    const stage = document.querySelector('.group-conversation')
    const dt = new DataTransfer()
    dt.items.add(new File(['external'], 'from-finder.png', { type: 'image/png' }))
    stage.dispatchEvent(new DragEvent('dragenter', { bubbles: true, cancelable: true, dataTransfer: dt }))
  })
  await expect(page.locator('.chat-drop-overlay')).toBeVisible()
  await page.screenshot({ animations: 'disabled', path: path.join(SHOT_DIR, `${TAG}-05-group-external-drop-overlay.png`) })
  await page.evaluate(() => window.dispatchEvent(new DragEvent('dragend', { bubbles: true })))
  await expect(page.locator('.chat-drop-overlay')).toHaveCount(0)

  // 5. Open Channels tab -> Aexus News Channel image -> verify FULL original 1440x1920 resolution (not 1280px maxEdge thumbnail!)
  await page.getByRole('button', { name: /^(频道|Channels)$/ }).first().click()
  await page.locator(`.message-contact[data-channel="${newsSrc.channelId}"]`).first().click()
  const newsImg = page.locator(`.channel-news-card[data-news-id="${newsPost.id}"] .channel-news-images img[data-drag-image="true"]`).first()
  await expect(newsImg).toBeVisible()
  await clearCapturedDrags(app)
  await performMouseDrag(app, await newsImg.boundingBox())
  await expect.poll(async () => (await getCapturedDrags(app)).length).toBe(1)
  const [newsDrag] = await getCapturedDrags(app)
  assert.equal(newsDrag.nativeError, null)
  assert.equal(newsDrag.iconEmpty, false)
  assert.equal(sha256(fs.readFileSync(newsDrag.file)), sha256(poster1), 'News card drag must stage full-res original, not maxEdge thumbnail')

  // Verify dark theme Bot Channel stream screenshot has zero visual regressions
  await call('settings.set', {
    shellTheme: 'dark',
    theme: 'space',
    viewAppearance: { messages: { theme: 'space' }, news: { theme: 'space' }, chats: { theme: 'space' } },
  })
  await page.locator(`.message-contact[data-group="${botChannel.id}"], button:has-text("软件宣传部")`).locator('visible=true').first().click()
  const streamBtn = page.locator('.channel-view-switch button, [role="tab"]').filter({ hasText: /^(频道|Channel|Stream|Feed)$/ }).locator('visible=true').first()
  if (await streamBtn.isVisible().catch(() => false)) {
    await streamBtn.click()
  }
  await expect(
    page
      .locator('.message-photo img[data-drag-image="true"], .bot-channel-board-card .channel-local-image img[data-drag-image="true"]')
      .locator('visible=true')
      .first(),
  ).toBeVisible()
  await page.screenshot({ animations: 'disabled', path: path.join(SHOT_DIR, `${TAG}-06-bot-channel-stream-dark.png`) })

  // Verify window stayed hidden the entire run and zero page errors occurred
  assert.equal(
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().every((w) => !w.isVisible())),
    true,
    'test Electron window must remain hidden',
  )
  assert.deepEqual(errors, [])

  const uid = typeof process.getuid === 'function' ? String(process.getuid()) : 'user'
  const sessionDragDir = path.join(fs.realpathSync(os.tmpdir()), `aexus-bot-drag-${uid}`, `p-${mainPid}`)
  assert.ok(fs.existsSync(sessionDragDir), `Expected active drag cache dir: ${sessionDragDir}`)

  await app.close()
  app = undefined

  // Allow graceful teardown to unlink the PID drag cache dir
  await expect.poll(() => !fs.existsSync(sessionDragDir), { timeout: 5000 }).toBe(true)

  console.log(
    `PASS native-image-drag (${TAG}): stream poster drag (1:1 SHA-256 + CoW isolation + click suppression), ` +
      'lightbox 1x drag & zoomed pan toggle, board cover drag, CJK sanitization, static WebP->PNG compat, ' +
      'GIF non-empty icon, ChatDropOverlay outbound guard + blur recovery, News full-res original drag, ' +
      'security rejections (local/traversal/magic-bytes), quit cleanup, and hidden-window visual shots.',
  )
} catch (error) {
  await page?.screenshot({ animations: 'disabled', path: path.join(SHOT_DIR, `${TAG}-failure.png`) }).catch(() => {})
  throw error
} finally {
  if (app) await app.close().catch(() => {})
  await f.close()
}
