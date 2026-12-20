import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import zlib from 'node:zlib'
import { expect } from '@playwright/test'
import { E2EChatsHarness } from './e2e-chats/fixtures/e2e-chats-harness.mjs'

const SHOT_DIR = '/Users/djf/.gemini/antigravity/brain/9a51563e-2a72-4c0a-9f35-cfeba2cab945/screenshots/progressive-blur-verify'
const TAG = process.env.AEXUS_BOT_TEST_APP ? 'installed' : 'dev'
await fs.mkdir(SHOT_DIR, { recursive: true })

// Minimal valid PNG generator (high-contrast stripes + border so any blur/seam is unmistakable!)
function makeTestPng(width, height, drawPixel) {
  const raw = Buffer.alloc((width * 4 + 1) * height)
  for (let y = 0; y < height; y++) {
    const row = y * (width * 4 + 1)
    raw[row] = 0
    for (let x = 0; x < width; x++) {
      const [r, g, b, a = 255] = drawPixel(x, y, width, height)
      const i = row + 1 + x * 4
      raw[i] = r; raw[i + 1] = g; raw[i + 2] = b; raw[i + 3] = a
    }
  }
  const crcTable = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
    crcTable[n] = c >>> 0
  }
  const chunk = (type, data) => {
    const t = Buffer.from(type)
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0)
    const body = Buffer.concat([t, data])
    let crc = 0xffffffff
    for (const byte of body) crc = crcTable[(crc ^ byte) & 0xff] ^ (crc >>> 8)
    const crcBuf = Buffer.alloc(4); crcBuf.writeUInt32BE((crc ^ 0xffffffff) >>> 0, 0)
    return Buffer.concat([len, body, crcBuf])
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8; ihdr[9] = 6
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

const h = new E2EChatsHarness()
const call = async (cmd, args = {}) => {
  const res = await h.rpc(cmd, args)
  assert.ok(res.ok, `${cmd}: ${res.error}`)
  return res.data
}

try {
  await h.start({ web: false, withExt: false })

  const imgDir = path.join(h.home, 'verify-images')
  await fs.mkdir(imgDir, { recursive: true })
  const posterPath = path.join(imgDir, 'poster-white.png')
  const photoPath = path.join(imgDir, 'photo-rich.png')
  // High-contrast crisp white poster with bold dark bands (like the Xiaohongshu poster)
  await fs.writeFile(posterPath, makeTestPng(540, 760, (x, y) => {
    if (x < 24 || x > 516 || y < 24 || y > 736) return [245, 245, 248, 255]
    if ((y >= 55 && y <= 110 && x >= 60 && x <= 420) ||
        (y >= 170 && y <= 198 && x >= 60 && x <= 460) ||
        (y >= 245 && y <= 273 && x >= 60 && x <= 440) ||
        (y >= 360 && y <= 388 && x >= 60 && x <= 450) ||
        (y >= 520 && y <= 552 && x >= 60 && x <= 430) ||
        (y >= 640 && y <= 676 && x >= 60 && x <= 400)) return [28, 30, 38, 255]
    if (y >= 310 && y <= 332 && x >= 60 && x <= 260) return [120, 72, 220, 255]
    return [255, 255, 255, 255]
  }))
  // Colorful high-contrast editorial cover photo for Channels Board view
  await fs.writeFile(photoPath, makeTestPng(480, 320, (x, y) => {
    if (y < 140) return [32 + Math.floor((x / 480) * 60), 62, 118, 255]
    if (y < 210) return [214, 152, 68, 255]
    return [46 + ((x >> 4) % 2) * 30, 56, 68, 255]
  }))

  await call('settings.set', {
    language: 'zh-CN',
    theme: 'violet',
    shellTheme: 'light',
    messageWallpaper: {
      pattern: 'telegram',
      layout: 'scattered',
      density: 145,
      opacity: 37.5,
      palette: 'purple-gradient',
    },
    viewAppearance: { messages: { theme: 'violet' }, news: { theme: 'violet' } },
  })

  const emp1 = await h.core.create('墨白 · 杂志视觉')
  const emp2 = await h.core.create('金融分析师 · Vera')
  const [t1, t2] = await Promise.all([h.core.token(emp1.id), h.core.token(emp2.id)])

  // 1) Bot Channel for Channels Board view progressive blur test
  const chan = await call('chat.create', {
    name: '金融投研简报',
    kind: 'channel',
    members: [emp1.id, emp2.id],
    ownerId: emp1.id,
    folderName: 'finance-brief-verify',
  })
  const postAs = async (tok, cmd, args) => {
    const r = await h.core.request(tok, cmd, args)
    assert.ok(r.ok, `${cmd}: ${r.error}`)
    return r.data
  }
  const uploadImage = async (conversation, name, filePath) => {
    const bytes = await fs.readFile(filePath)
    const up = await call('messenger.upload-begin', { conversation, name, bytes: bytes.length })
    await call('transfer.upload-chunk', { id: up.id, offset: 0, data: bytes.toString('base64') })
    const committed = await call('transfer.upload-commit', { id: up.id })
    return committed.destination
  }

  const chanImg = await uploadImage(`group:${chan.id}`, 'cover.png', photoPath)
  for (let i = 0; i < 9; i++) {
    const tok = i % 2 === 0 ? t1 : t2
    await postAs(tok, 'chat.post', {
      id: chan.id,
      text: `第 ${i + 1} 期投研速递：全球基础设施与算力资本开支跟踪分析，聚焦高速铁路与数据中心供应链重构。`,
      images: [chanImg],
      clientMessageId: `chan-blur-${i}`,
    })
  }

  // 2) Bots Group Chat with tall white poster + messages before & after
  const group = await call('chat.create', {
    name: '小红书文案配图工坊',
    members: [emp1.id, emp2.id],
    ownerId: emp1.id,
  })
  const posterImg = await uploadImage(`group:${group.id}`, 'poster.png', posterPath)
  for (let i = 0; i < 4; i++) {
    await postAs(t2, 'chat.post', {
      id: group.id,
      text: `历史消息 #${i + 1}：三年内，计算机行业的选拔机制将从“科举制”彻底退化成“举孝廉”，责任主体性将是软件工程师最后剩下的价值。`,
      clientMessageId: `grp-pre-${i}`,
    })
  }
  await postAs(t1, 'chat.post', {
    id: group.id,
    text: '初版配图如下（高对比白底海报，测试上下双向滚入毛玻璃）：',
    images: [posterImg],
    clientMessageId: 'grp-poster-1',
  })
  await postAs(t1, 'chat.post', {
    id: group.id,
    text: '第二张高对比白底海报，保证向下滚动时同时穿过顶部悬浮胶囊和底部输入框：',
    images: [posterImg],
    clientMessageId: 'grp-poster-2',
  })
  for (let i = 0; i < 3; i++) {
    await postAs(t2, 'chat.post', {
      id: group.id,
      text: `后续讨论 #${i + 1}：需要上下两端都能平滑渐进模糊穿过胶囊，绝不能有生硬裁切线或方形色块。`,
      clientMessageId: `grp-post-${i}`,
    })
  }

  // 3) 1:1 Private Employee Chat
  const longPrivate = Array.from({ length: 18 }, (_, i) =>
    `第 ${i + 1} 段私聊记录：测试 1:1 员工对话在顶部悬浮椭圆标题栏与底部毛玻璃输入框之间的完整滚入和渐进模糊过渡效果。`
  ).join('\n\n')
  await postAs(t1, 'direct.post', { text: longPrivate, clientMessageId: 'priv-blur-1' })
  await postAs(t1, 'direct.post', { text: longPrivate, clientMessageId: 'priv-blur-2' })

  const surface = await h.launchElectron({ width: 1180, height: 860 })
  const { page } = surface
  const electronCall = (cmd, args = {}) =>
    page.evaluate(async ({ c, a }) => await window.agents.call(c, a), { c: cmd, a: args })

  // === TEST A: CHANNELS BOARD VIEW (Light) ===
  await h.openNavView(page, 'news')
  await page.locator(`.message-contact[data-chat="${chan.id}"]`).click()
  const chanConv = page.locator('.channel-conversation')
  await expect(chanConv).toBeVisible({ timeout: 10_000 })
  // Switch to Board view (just like user's screenshot!)
  const boardBtn = chanConv.locator('.channel-view-switch button').nth(1)
  await boardBtn.click()
  await expect(chanConv.locator('.channel-post-card, .channel-news-card').first()).toBeVisible({ timeout: 10_000 })
  await page.waitForTimeout(300)
  await chanConv.locator('.channel-feed').evaluate((el) => { el.scrollTop = 165 })
  await page.waitForTimeout(260)

  const chanMetrics = await chanConv.evaluate((el) => {
    const before = getComputedStyle(el, '::before')
    const after = getComputedStyle(el, '::after')
    const header = el.querySelector('.channel-reader-header > .message-thread-header')
    const tabs = el.querySelector('.channel-reader-header > .channel-source-tabs')
    return {
      beforeBlur: before.backdropFilter || before.webkitBackdropFilter,
      beforeMask: before.maskImage || before.webkitMaskImage,
      beforeComposite: before.maskComposite || before.webkitMaskComposite,
      afterBlur: after.backdropFilter || after.webkitBackdropFilter,
      afterMask: after.maskImage || after.webkitMaskImage,
      afterComposite: after.maskComposite || after.webkitMaskComposite,
      topRadius: header ? parseFloat(getComputedStyle(header).borderRadius) : 0,
      tabsRadius: tabs ? parseFloat(getComputedStyle(tabs).borderRadius) : 0,
    }
  })
  assert.match(chanMetrics.beforeBlur, /blur/, 'Channels ::before progressive blur missing')
  assert.match(chanMetrics.afterBlur, /blur/, 'Channels ::after second-stage progressive blur missing')
  assert.match(chanMetrics.beforeMask, /linear-gradient/, 'Channels ::before mask missing')
  assert.match(chanMetrics.afterMask, /linear-gradient/, 'Channels ::after mask missing')
  assert.ok(chanMetrics.topRadius >= 999 && chanMetrics.tabsRadius >= 999, 'Channels headers must remain oval pills')

  await page.mouse.move(10, 10)
  await page.screenshot({ path: path.join(SHOT_DIR, `${TAG}-01-channels-board-light.png`) })
  // Close-up crop matching user's screenshot (left edge next to sidebar + dual oval + top of cards!)
  await page.screenshot({
    path: path.join(SHOT_DIR, `${TAG}-02-channels-board-closeup-light.png`),
    clip: { x: 260, y: 40, width: 920, height: 240 },
  })

  // === TEST B: BOTS GROUP CHAT (Light) ===
  await h.openNavView(page, 'messages')
  await page.locator(`.message-contact[data-chat="${group.id}"]`).click()
  const grpConv = page.locator('.group-conversation[data-floating-messages]')
  await expect(grpConv).toBeVisible({ timeout: 10_000 })
  await expect(grpConv.locator('.group-transcript .message-photo img').first()).toBeVisible({ timeout: 10_000 })
  await page.waitForTimeout(300)

  // Scroll right into the middle of the posters so white poster passes behind BOTH top header AND bottom composer!
  await grpConv.locator('.group-transcript').evaluate((el) => {
    el.scrollTop = Math.round((el.scrollHeight - el.clientHeight) * 0.48)
  })
  await page.waitForTimeout(260)

  const checkBotsFloating = async (pane, areaSel, label, { expectBottomBlur = true } = {}) => {
    const m = await pane.evaluate((el, sel) => {
      const area = el.querySelector(sel)
      const header = el.querySelector('.message-thread-header')
      const composer = el.querySelector('.group-compose-box, .composer-box')
      const footer = el.querySelector('.group-composer > footer')
      const rootRect = el.getBoundingClientRect()
      const areaRect = area.getBoundingClientRect()
      const headerRect = header.getBoundingClientRect()
      const compRect = composer.getBoundingClientRect()
      const before = getComputedStyle(el, '::before')
      const after = getComputedStyle(el, '::after')
      return {
        topDelta: Math.abs(areaRect.top - rootRect.top),
        bottomDelta: Math.abs(areaRect.bottom - rootRect.bottom),
        beforeBlur: before.backdropFilter || before.webkitBackdropFilter,
        beforeHeight: parseFloat(before.height),
        beforeMask: before.maskImage || before.webkitMaskImage,
        afterContent: after.content,
        afterDisplay: after.display,
        afterBlur: after.backdropFilter || after.webkitBackdropFilter,
        afterHeight: parseFloat(after.height),
        afterMask: after.maskImage || after.webkitMaskImage,
        headerBlur: getComputedStyle(header).backdropFilter || getComputedStyle(header).webkitBackdropFilter,
        composerBlur: getComputedStyle(composer).backdropFilter || getComputedStyle(composer).webkitBackdropFilter,
        footerBlur: footer ? (getComputedStyle(footer).backdropFilter || getComputedStyle(footer).webkitBackdropFilter) : 'none',
        headerBottom: headerRect.bottom - rootRect.top,
        composerTopFromBottom: rootRect.bottom - compRect.top,
      }
    }, areaSel)
    assert.ok(m.topDelta <= 1.5, `${label}: transcript must start at top=0 (inset:0), got delta=${m.topDelta}`)
    assert.ok(m.bottomDelta <= 1.5, `${label}: transcript must reach bottom=0 (inset:0), got delta=${m.bottomDelta}`)
    assert.match(m.beforeBlur, /blur/, `${label}: ::before top blur veil missing`)
    assert.ok(m.beforeHeight > m.headerBottom, `${label}: ::before height (${m.beforeHeight}) must exceed header bottom (${m.headerBottom})`)
    assert.match(m.headerBlur, /blur/, `${label}: header must be frosted glass`)
    if (expectBottomBlur) {
      assert.match(m.afterBlur, /blur/, `${label}: ::after bottom blur veil missing`)
      assert.ok(m.afterHeight > m.composerTopFromBottom, `${label}: ::after height (${m.afterHeight}) must exceed composer top (${m.composerTopFromBottom})`)
      assert.match(m.composerBlur, /blur/, `${label}: composer must be frosted glass`)
    } else {
      assert.ok(
        m.afterDisplay === 'none' || m.afterContent === 'none',
        `${label}: group chat bottom ::after muddy blur veil must remain disabled (display=${m.afterDisplay}, content=${m.afterContent})`,
      )
      assert.ok(!/blur/.test(m.afterBlur), `${label}: group chat bottom ::after must not blur, got ${m.afterBlur}`)
      assert.ok(!/blur/.test(m.composerBlur), `${label}: group compose box must stay razor-crisp without backdrop blur, got ${m.composerBlur}`)
    }
    return m
  }

  const mGrpLight = await checkBotsFloating(grpConv, '.group-transcript', 'bots-group-light')
  await page.mouse.move(10, 10)
  await page.screenshot({ path: path.join(SHOT_DIR, `${TAG}-03-bots-group-light.png`) })
  await page.screenshot({
    path: path.join(SHOT_DIR, `${TAG}-04-bots-group-top-closeup-light.png`),
    clip: { x: 260, y: 40, width: 920, height: 220 },
  })
  await page.screenshot({
    path: path.join(SHOT_DIR, `${TAG}-05-bots-group-bottom-closeup-light.png`),
    clip: { x: 260, y: 640, width: 920, height: 220 },
  })

  // === TEST C: BOTS 1:1 PRIVATE CHAT (Light) ===
  await page.locator(`.message-contact[data-employee="${emp1.id}"]`).click()
  const privConv = page.locator('.message-conversation .session-main[data-floating-messages]')
  await expect(privConv).toBeVisible({ timeout: 10_000 })
  await expect(privConv.locator('.transcript [data-chat-item]').first()).toBeVisible({ timeout: 10_000 })
  await page.waitForTimeout(240)
  await privConv.locator('.transcript').evaluate((el) => {
    el.scrollTop = Math.round((el.scrollHeight - el.clientHeight) * 0.45)
  })
  await page.waitForTimeout(240)
  const mPrivLight = await checkBotsFloating(privConv, '.transcript', 'bots-private-light')
  await page.screenshot({ path: path.join(SHOT_DIR, `${TAG}-06-bots-private-light.png`) })

  // === TEST D: DARK THEME (Bots Group + Channels Board) ===
  await electronCall('settings.set', {
    language: 'zh-CN',
    theme: 'midnight',
    shellTheme: 'dark',
    messageWallpaper: {
      pattern: 'telegram',
      layout: 'scattered',
      density: 145,
      opacity: 37.5,
      palette: 'purple-gradient',
    },
    viewAppearance: { messages: { theme: 'midnight' }, news: { theme: 'midnight' } },
  })
  await page.waitForTimeout(260)
  await page.locator(`.message-contact[data-chat="${group.id}"]`).click()
  await expect(grpConv).toBeVisible({ timeout: 10_000 })
  await grpConv.locator('.group-transcript').evaluate((el) => {
    el.scrollTop = Math.round((el.scrollHeight - el.clientHeight) * 0.48)
  })
  await page.waitForTimeout(240)
  const mGrpDark = await checkBotsFloating(grpConv, '.group-transcript', 'bots-group-dark')
  await page.screenshot({ path: path.join(SHOT_DIR, `${TAG}-07-bots-group-dark.png`) })

  await h.openNavView(page, 'news')
  await page.locator(`.message-contact[data-chat="${chan.id}"]`).click()
  await expect(chanConv).toBeVisible({ timeout: 10_000 })
  await chanConv.locator('.channel-feed').evaluate((el) => { el.scrollTop = 165 })
  await page.waitForTimeout(240)
  await page.screenshot({ path: path.join(SHOT_DIR, `${TAG}-08-channels-board-dark.png`) })

  console.log(JSON.stringify({
    ok: true,
    tag: TAG,
    chanMetrics,
    mGrpLight,
    mPrivLight,
    mGrpDark,
    screenshots: SHOT_DIR,
  }, null, 2))
} finally {
  await h.teardown({ checkUserState: false })
}
