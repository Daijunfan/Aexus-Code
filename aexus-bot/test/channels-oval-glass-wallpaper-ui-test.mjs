import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect } from '@playwright/test'
import { E2EChatsHarness } from '/Users/djf/develop/CS/Aexus-Bot/test/e2e-chats/fixtures/e2e-chats-harness.mjs'

const SHOT_DIR = '/Users/djf/.gemini/antigravity/brain/9a51563e-2a72-4c0a-9f35-cfeba2cab945/screenshots/channels-glass-verify'
const TAG = process.env.AEXUS_BOT_TEST_APP ? 'installed' : 'dev'
await fs.mkdir(SHOT_DIR, { recursive: true })

const h = new E2EChatsHarness()
const call = async (cmd, args = {}) => {
  const res = await h.rpc(cmd, args)
  assert.ok(res.ok, `${cmd}: ${res.error}`)
  return res.data
}

try {
  await h.start({ web: false, withExt: false })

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

  // Create 2 publisher employees + a Bot Channel ("16点观点文章") just like the user's screenshot!
  const emp1 = await h.core.create('观点撰稿员 · Neon')
  const emp2 = await h.core.create('观点撰稿员 · Lyra')
  const [t1, t2] = await Promise.all([h.core.token(emp1.id), h.core.token(emp2.id)])

  const botChan = await call('chat.create', {
    name: '16点观点文章',
    kind: 'channel',
    members: [emp1.id, emp2.id],
    ownerId: emp1.id,
    folderName: 'opinion-articles-verify',
  })

  const postTexts = [
    `本周，《Quanta Magazine》披露了一项震动数学、计算机科学与经济学界的反转。过去十年，围绕“如何把不可分割的物品公平分给不同的人”，学界几乎全员押注在一个名为 EFX（去掉任意一件物品后即无嫉妒）的黄金标准上。`,
    `德国马克斯·普朗克信息学研究所的顶尖算法学家库尔特·梅尔霍恩（Kurt Mehlhorn）也是相信者之一。2024 年底起，他与同事 Hananeh Akrami、布尔可满足性（SAT）求解专家 Christoph Weidenbach 等人试图借助求解器将证明推进。`,
    `当团队几乎以为算力已触天花板时，他们优化算法后试着跑了一把 3 个人、8 件物品——仅仅半小时，机器没有交出证明，反而吐出了一个不存在任何 EFX 分配的反例。这个反例来得完全出乎意料。`,
    `从方法论看，SAT 求解器辅助数学反例构造正在重塑离散数学与算法博弈论的研究范式：过去依赖人类直觉穷举边界情形的工作，如今能在数十分钟内探索百万级组合空间。`,
  ]
  for (let i = 0; i < postTexts.length; i++) {
    const tok = i % 2 === 0 ? t1 : t2
    await h.core.call(tok, 'chat', 'post', botChan.id, '--text', postTexts[i], '--client-message-id', `verify-post-${i}`)
  }

  // Also seed an External Channel (X) with 2 authors + 4 real tweets in channels.sqlite
  const srcA = await call('channel.source-add', { plugin: 'x', locator: '@GoogleAI', name: 'Google AI' })
  const srcB = await call('channel.source-add', { plugin: 'x', locator: '@karpathy', name: 'Andrej Karpathy' })
  const srcAId = srcA.source?.id ?? srcA.id
  const srcBId = srcB.source?.id ?? srcB.id
  {
    const db = new DatabaseSync(path.join(h.home, 'channels', 'channels.sqlite'))
    const now = Date.now()
    const ins = db.prepare(`INSERT OR REPLACE INTO posts (id,source_id,external_id,state,title,body,published_at,received_at,updated_at,expires_at,content_hash,payload_hash)
      VALUES (?,?,?,'active',?,?,?,?,?,9007199254740991,?,?)`)
    for (let i = 0; i < 4; i++) {
      const id = `ext-x-${i}`
      ins.run(
        id,
        i % 2 === 0 ? srcAId : srcBId,
        id,
        `Local-First AI Workspace Architecture Note #${i + 1}`,
        `Frosted glass floating oval capsules over full-bleed doodle wallpaper match Bots cleanly across both Light and Dark themes. Post #${i + 1}.`,
        now - (4 - i) * 60_000,
        now,
        now,
        id,
        id,
      )
    }
    db.close()
  }

  // Launch hidden Electron at ~1080×860 (same proportions as user's screenshot!)
  const surface = await h.launchElectron({ width: 1080, height: 860 })
  const { page } = surface
  const electronCall = (cmd, args = {}) =>
    page.evaluate(async ({ c, a }) => await window.agents.call(c, a), { c: cmd, a: args })

  await h.openNavView(page, 'news')
  await page.locator(`.message-contact[data-chat="${botChan.id}"]`).click()
  const conv = page.locator('.channel-conversation')
  await expect(conv).toBeVisible({ timeout: 10_000 })
  await expect(conv.locator('.channel-news-card').first()).toBeVisible({ timeout: 10_000 })

  // Scroll feed partway so cards visibly glide underneath the floating dual-oval frosted header!
  await conv.locator('.channel-feed').evaluate((el) => {
    el.scrollTop = Math.max(0, el.scrollHeight - el.clientHeight - 220)
  })
  await page.waitForTimeout(250)

  const checkGlassAndWallpaper = async (label) => {
    const metrics = await conv.evaluate((el) => {
      const topOval = el.querySelector('.channel-reader-header > .message-thread-header')
      const subOval = el.querySelector('.channel-reader-header > .channel-source-tabs')
      const before = getComputedStyle(el, '::before')
      const convStyle = getComputedStyle(el)
      const topStyle = topOval ? getComputedStyle(topOval) : null
      const subStyle = subOval ? getComputedStyle(subOval) : null
      return {
        convBg: convStyle.backgroundColor,
        beforeBg: before.backgroundColor,
        beforeBgImage: before.backgroundImage,
        beforeBlur: before.backdropFilter || before.webkitBackdropFilter,
        topRadius: topStyle ? parseFloat(topStyle.borderRadius) : 0,
        topBlur: topStyle ? (topStyle.backdropFilter || topStyle.webkitBackdropFilter) : '',
        topHeight: topOval ? topOval.getBoundingClientRect().height : 0,
        subRadius: subStyle ? parseFloat(subStyle.borderRadius) : 0,
        subBlur: subStyle ? (subStyle.backdropFilter || subStyle.webkitBackdropFilter) : '',
        overflow: el.scrollWidth - el.clientWidth,
      }
    })
    assert.equal(metrics.convBg, 'rgba(0, 0, 0, 0)', `${label}: channel-conversation must be transparent over wallpaper, got ${metrics.convBg}`)
    assert.equal(metrics.beforeBg, 'rgba(0, 0, 0, 0)', `${label}: ::before blur veil must not paint opaque slab`)
    assert.equal(metrics.beforeBgImage, 'none', `${label}: ::before blur veil must not paint opaque gradient slab`)
    assert.match(metrics.beforeBlur, /blur/, `${label}: ::before must blur scrolling content`)
    assert.ok(metrics.topRadius >= 999, `${label}: top header must be oval pill (>=999px), got ${metrics.topRadius}`)
    assert.match(metrics.topBlur, /blur/, `${label}: top header must have frosted-glass blur`)
    assert.ok(metrics.subRadius >= 999, `${label}: source tabs must be oval pill (>=999px), got ${metrics.subRadius}`)
    assert.match(metrics.subBlur, /blur/, `${label}: source tabs must have frosted-glass blur`)
    assert.ok(metrics.overflow <= 1, `${label}: unexpected horizontal overflow ${metrics.overflow}`)
    return metrics
  }

  const mBotLight = await checkGlassAndWallpaper('bot-channel-light-1080')
  await page.mouse.move(10, 10)
  await page.waitForTimeout(120)
  await page.screenshot({ path: path.join(SHOT_DIR, `${TAG}-01-bot-channel-light-1080.png`) })

  // Switch to External Channel (X) in Violet Light
  await page.locator('.message-contact[data-channel]').first().click()
  await expect(conv.locator('.channel-news-card, .channel-post-card').first()).toBeVisible({ timeout: 10_000 })
  await conv.locator('.channel-feed').evaluate((el) => { el.scrollTop = 90 })
  await page.waitForTimeout(200)
  const mExtLight = await checkGlassAndWallpaper('ext-channel-light-1080')
  await page.screenshot({ path: path.join(SHOT_DIR, `${TAG}-02-ext-channel-light-1080.png`) })

  // Switch to Midnight Dark and verify Bot Channel again!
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
  await page.locator(`.message-contact[data-chat="${botChan.id}"]`).click()
  await page.waitForTimeout(450)
  await conv.locator('.channel-feed').evaluate((el) => {
    el.scrollTop = Math.max(0, el.scrollHeight - el.clientHeight - 200)
  })
  await page.waitForTimeout(200)
  const mBotDark = await checkGlassAndWallpaper('bot-channel-dark-1080')
  await page.screenshot({ path: path.join(SHOT_DIR, `${TAG}-03-bot-channel-dark-1080.png`) })

  assert.equal(h.pageErrors.length, 0, `Page errors: ${h.pageErrors.join('; ')}`)
  console.log(`PASS verify-channels-glass [${TAG}]`, { mBotLight, mExtLight, mBotDark })
} finally {
  await h.teardown({ checkUserState: false })
}
