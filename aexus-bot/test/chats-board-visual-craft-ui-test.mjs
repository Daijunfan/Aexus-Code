import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import { expect } from '@playwright/test'
import { E2EChatsHarness } from './e2e-chats/fixtures/e2e-chats-harness.mjs'

const SHOT_DIR = '/Users/djf/.gemini/antigravity/brain/9a51563e-2a72-4c0a-9f35-cfeba2cab945/screenshots/board-craft-verify'
const TAG = process.env.AEXUS_BOT_TEST_APP ? 'installed' : 'dev'
await fs.mkdir(SHOT_DIR, { recursive: true })

const h = new E2EChatsHarness()
const call = async (cmd, args = {}) => {
  const res = await h.rpc(cmd, args)
  assert.ok(res.ok, `${cmd}: ${res.error}`)
  return res.data
}

try {
  await h.start({
    web: false,
    withExt: true,
    withBots: true,
    strictExt: true,
    envOverrides: {
      AEXUS_BOT_CHATS_CHROME_USER_DATA_DIR: h.makeTempDir('aexus-board-craft-profile-'),
      AEXUS_BOT_CHATS_DISABLE_NATIVE: '1',
    },
  })

  // Simulate Archer (black-blob Grok Bot) actively running an unrelated background task
  // so we prove its Board card STILL shows its crisp Grok avatar (NEVER "•••" dots!) when idle/done.
  const grokOne = h.mockBots.items.find((item) => item.id === 'grok-one')
  if (grokOne) {
    grokOne.name = 'Archer'
    grokOne.grokShape = 'blob'
    grokOne.grokColor = 'black'
    grokOne.isRunning = true
  }

  await call('settings.set', {
    language: 'en',
    theme: 'violet',
    shellTheme: 'light',
    messageWallpaper: {
      pattern: 'telegram',
      layout: 'scattered',
      density: 145,
      opacity: 37.5,
      palette: 'purple-gradient',
    },
    viewAppearance: { messages: { theme: 'violet' }, news: { theme: 'violet' }, chats: { theme: 'violet' } },
  })

  // Connect Archer (Grok black-blob bot) so it appears as a live Board target alongside Web AI sessions
  const connected = await call('bot.connect', { provider: 'grok', nativeId: 'grok-one' })
  const archerGroup = connected?.group ?? connected
  assert.ok(archerGroup?.id, `Expected connected Archer Grok bot group (${JSON.stringify(connected)})`)

  // Seed 5 Web AI sessions (with Gemini simulating an error on Turn 1 so 5/6 done + Retry (1) + Synthesize
  // ALL appear simultaneously on the toolbar at 1024px — exact worst-case from user screenshot!)
  const specs = [
    { provider: 'chatgpt', title: 'hi', mode: 'chat', reply: 'Hello! 👋 How is everyone doing today? Ready to help compare models side-by-side.' },
    { provider: 'chatgpt', title: 'cc', mode: 'chat', reply: '1. 【新】海峡时报：总理黄循财称，美国关税与芯片限制使柔佛—新加坡经济特区的理由更加充分。此条接续上一轮已报的新马希望扩大人才流动。\n\n2. 【新】新加坡与马来西亚将根据一项新协议分享核知识与安全规程。\n\n3. 其他近窗：海峡时报跟进巴基斯坦金矿袭击，称被扣外国人质中至少包括两名澳大利亚人，较上一轮路透社更为具体。' },
    { provider: 'gemini', title: 'gemini!', mode: 'task', failOnce: true, reply: '### Executive Summary\n\n- **Supply Chain Shift**: Capital expenditure is rotating toward sovereign inference clusters.\n- **Risk Balance**: Latency and compliance matter more than raw parameter count.' },
    { provider: 'claude', title: 'Claude Editor', mode: 'chat', reply: 'Clarity beats density. Uniform card heights, aligned panel edges, and a calm toolbar let readers scan ten AI answers in seconds.' },
    { provider: 'deepseek', title: 'DeepSeek R1', mode: 'chat', reply: 'Verified: 500ms ± 10ms per-vendor staggered dispatch guarantees safe multi-session fan-out while keeping response comparison effortless.' },
  ]
  const replyByProvider = new Map(specs.map((s) => [s.provider, s.reply]))
  let chatgptIdx = 0
  let geminiFailedOnce = false
  h.mockExt.setReplyFactory(async ({ providerId }) => {
    if (providerId === 'gemini' && !geminiFailedOnce) {
      geminiFailedOnce = true
      throw new Error('Simulated temporary timeout to verify Retry (1) toolbar fit')
    }
    if (providerId === 'chatgpt') {
      const text = chatgptIdx++ % 2 === 0 ? specs[0].reply : specs[1].reply
      return { text }
    }
    return { text: replyByProvider.get(providerId) ?? `Processed by ${providerId}.` }
  })

  const createdSessions = []
  for (const s of specs) {
    const created = await call('chats.create', {
      name: s.title,
      providerId: s.provider,
      providerMode: s.mode,
      transport: 'chrome_extension',
    })
    const sess = created.session ?? created
    createdSessions.push({ ...sess, spec: s })
  }

  const boardRes = await call('chats.board-save', {
    name: 'Board 2',
    targetKeys: [...createdSessions.map((s) => `web:${s.id}`), `bot:${archerGroup.id}`],
    columns: '2',
  })
  const board = boardRes.board ?? boardRes

  // Launch hidden Electron at 1024×820 (EXACT same narrow width as user's screenshot!)
  const surface = await h.launchElectron({ width: 1024, height: 820 })
  const { page } = surface
  const electronCall = (cmd, args = {}) =>
    page.evaluate(async ({ c, a }) => await window.agents.call(c, a), { c: cmd, a: args })

  await electronCall('chats.connect', {}).catch(() => {})
  await h.mockExt.waitForConnection(8_000)

  await h.openNavView(page, 'chats')
  await page.locator('[data-chats-subpage="board"]').click()
  await expect(page.locator(`[data-board-item="${board.id}"]`)).toBeVisible({ timeout: 10_000 })
  await page.locator(`[data-board-item="${board.id}"]`).click()
  await expect(page.locator('[data-board-card]')).toHaveCount(6, { timeout: 10_000 })

  // Send one real broadcast so 5 cards complete + 1 Gemini card shows Error -> BOTH progress pill & Retry (1) appear!
  const composerInput = page.locator('.chats-board-composer-input')
  await composerInput.fill('Hello, everyone. Summarize the latest updates concisely.')
  await composerInput.press('Enter')
  await expect(page.locator('[data-board-retry-failed="true"]')).toBeVisible({ timeout: 25_000 })
  await expect(page.locator('[data-board-synthesize="true"]')).toBeVisible({ timeout: 10_000 })

  // Verify left sidebar Boards icon + theme toggle in sidebar header + Archer black-blob avatar (NOT "•••"!)
  const leftIconMetrics = await page.evaluate((archerKey) => {
    const dirIconSvg = document.querySelector('.chats-board-dir-icon svg')
    const dirIconRect = dirIconSvg?.getBoundingClientRect()
    const sidebarThemeBtn = document.querySelector('.chats-board-dir-tools [data-chats-theme-toggle="true"]')
    const toolbarThemeBtn = document.querySelector('.chats-board-toolbar [data-chats-theme-toggle="true"]')
    const archerCard = document.querySelector(`[data-board-card="${archerKey}"]`)
    const archerBotAvatar = archerCard?.querySelector('.bot-avatar[data-provider="grok"]')
    const archerSvg = archerCard?.querySelector('.grok-native-canvas svg')
    const archerSvgRect = archerSvg?.getBoundingClientRect()
    const archerPaths = archerSvg ? [...archerSvg.querySelectorAll('path, circle, ellipse')] : []
    return {
      dirIconW: Math.round(dirIconRect?.width ?? 0),
      dirIconH: Math.round(dirIconRect?.height ?? 0),
      themeInSidebar: Boolean(sidebarThemeBtn),
      themeInToolbar: Boolean(toolbarThemeBtn),
      archerLiveState: archerBotAvatar?.getAttribute('data-live-state') ?? null,
      archerSvgW: Math.round(archerSvgRect?.width ?? 0),
      archerSvgH: Math.round(archerSvgRect?.height ?? 0),
      archerShapeCount: archerPaths.length,
    }
  }, `bot:${archerGroup.id}`)
  assert.ok(leftIconMetrics.dirIconW >= 10 && leftIconMetrics.dirIconH >= 10, `Boards left sidebar icon must render, got ${JSON.stringify(leftIconMetrics)}`)
  assert.equal(leftIconMetrics.themeInSidebar, true, 'Theme toggle must sit cleanly in Boards left sidebar tools (matching Web AI & Cloud Bots)')
  assert.equal(leftIconMetrics.themeInToolbar, false, 'Theme toggle must not overcrowd the right Board stage toolbar')
  assert.equal(leftIconMetrics.archerLiveState, 'idle', `Archer card must stay idle (not morphed to thinking dots) even when background isRunning=true, got ${leftIconMetrics.archerLiveState}`)
  assert.ok(leftIconMetrics.archerSvgW >= 16 && leftIconMetrics.archerShapeCount >= 1, `Archer Grok avatar must render full SVG silhouette, got ${JSON.stringify(leftIconMetrics)}`)

  const inspectBoard = async (label, expectedCols) => {
    const m = await page.locator('.chats-board-stage').evaluate((stage) => {
      const toolbar = stage.querySelector('.chats-board-toolbar')
      const title = stage.querySelector('.chats-board-toolbar-title')
      const rightBtns = [...stage.querySelectorAll('.chats-board-toolbar-right > *')]
      const lastRight = rightBtns.at(-1)?.getBoundingClientRect()
      const toolbarRect = toolbar.getBoundingClientRect()
      const titleRect = title.getBoundingClientRect()
      const stageRect = stage.getBoundingClientRect()
      const scroll = stage.querySelector('.chats-board-grid-scroll')
      const scrollRect = scroll.getBoundingClientRect()
      const promptBar = stage.querySelector('.chats-board-shared-prompt-bar')
      const promptRect = promptBar?.getBoundingClientRect()
      const grid = stage.querySelector('.chats-board-grid')
      const gridRect = grid?.getBoundingClientRect()
      const composerWrap = stage.querySelector('.chats-board-composer-wrap')
      const composerWrapRect = composerWrap.getBoundingClientRect()
      const composer = stage.querySelector('.chats-board-composer')
      const composerRect = composer.getBoundingClientRect()
      const textarea = stage.querySelector('.chats-board-composer-input')
      const textareaRect = textarea.getBoundingClientRect()
      const before = getComputedStyle(stage, '::before')
      const after = getComputedStyle(stage, '::after')
      const cardHeaders = [...stage.querySelectorAll('.chats-board-card-header')].map((el) => el.getBoundingClientRect().height)
      const cards = [...stage.querySelectorAll('[data-board-card]')].map((el) => el.getBoundingClientRect())
      const firstRowY = cards[0]?.top ?? 0
      const colsInFirstRow = cards.filter((c) => Math.abs(c.top - firstRowY) < 8).length
      const cardHeights = cards.map((c) => Math.round(c.height))
      const heightSpread = cardHeights.length ? Math.max(...cardHeights) - Math.min(...cardHeights) : 0
      return {
        stageWidth: Math.round(stageRect.width),
        titleText: title.textContent?.trim(),
        titleWidth: Math.round(titleRect.width),
        toolbarOverflowX: Math.round((lastRight?.right ?? 0) - toolbarRect.right),
        toolbarScrollDiff: toolbar.scrollWidth - toolbar.clientWidth,
        toolbarRightOutsideStage: Math.round(toolbarRect.right - stageRect.right),
        leftDeltas: {
          toolbarVsGrid: Number(Math.abs(toolbarRect.left - (gridRect?.left ?? toolbarRect.left)).toFixed(1)),
          promptVsGrid: Number(Math.abs((promptRect?.left ?? gridRect?.left ?? 0) - (gridRect?.left ?? 0)).toFixed(1)),
          composerVsGrid: Number(Math.abs(composerWrapRect.left - (gridRect?.left ?? composerWrapRect.left)).toFixed(1)),
        },
        rightDeltas: {
          toolbarVsGrid: Number(Math.abs(toolbarRect.right - (gridRect?.right ?? toolbarRect.right)).toFixed(1)),
          promptVsGrid: Number(Math.abs((promptRect?.right ?? gridRect?.right ?? 0) - (gridRect?.right ?? 0)).toFixed(1)),
          composerVsGrid: Number(Math.abs(composerWrapRect.right - (gridRect?.right ?? composerWrapRect.right)).toFixed(1)),
        },
        scrollTopDelta: Math.abs(scrollRect.top - stageRect.top),
        scrollBottomDelta: Math.abs(scrollRect.bottom - stageRect.bottom),
        textareaLeftOffset: Math.round(textareaRect.left - composerRect.left),
        textareaWidthRatio: Number((textareaRect.width / composerRect.width).toFixed(2)),
        beforeBlur: before.backdropFilter || before.webkitBackdropFilter,
        afterBlur: after.backdropFilter || after.webkitBackdropFilter,
        maxHeaderHeight: Math.round(Math.max(...cardHeaders)),
        colsInFirstRow,
        cardHeights,
        heightSpread,
      }
    })
    assert.ok(m.titleWidth >= 36, `${label}: Board title must never be crushed, got ${m.titleWidth}px`)
    assert.ok(m.toolbarOverflowX <= 1, `${label}: toolbar buttons overflowed right edge by ${m.toolbarOverflowX}px`)
    assert.ok(m.toolbarScrollDiff <= 1, `${label}: toolbar horizontal scroll overflow ${m.toolbarScrollDiff}px`)
    assert.ok(m.toolbarRightOutsideStage <= -10, `${label}: toolbar clipped near stage edge (${m.toolbarRightOutsideStage}px)`)
    assert.ok(
      m.leftDeltas.toolbarVsGrid <= 1.5 && m.leftDeltas.promptVsGrid <= 1.5 && m.leftDeltas.composerVsGrid <= 1.5,
      `${label}: left edges misaligned across panels: ${JSON.stringify(m.leftDeltas)}`,
    )
    assert.ok(
      m.rightDeltas.toolbarVsGrid <= 1.5 && m.rightDeltas.promptVsGrid <= 1.5 && m.rightDeltas.composerVsGrid <= 1.5,
      `${label}: right edges misaligned across panels: ${JSON.stringify(m.rightDeltas)}`,
    )
    assert.ok(m.heightSpread <= 2, `${label}: multi-row cards must have uniform heights, got ${JSON.stringify(m.cardHeights)}`)
    assert.ok(m.scrollTopDelta <= 1.5 && m.scrollBottomDelta <= 1.5, `${label}: grid-scroll must be full-bleed inset:0`)
    assert.ok(m.textareaLeftOffset <= 24, `${label}: textarea shifted right by ${m.textareaLeftOffset}px`)
    assert.ok(m.textareaWidthRatio >= 0.9, `${label}: textarea should span full composer width, got ${m.textareaWidthRatio}`)
    assert.match(m.beforeBlur, /blur/, `${label}: top progressive blur veil missing`)
    assert.match(m.afterBlur, /blur/, `${label}: bottom progressive blur veil missing`)
    assert.ok(m.maxHeaderHeight <= 56, `${label}: card headers should be compact (<=56px), got ${m.maxHeaderHeight}px`)
    if (expectedCols) assert.equal(m.colsInFirstRow, expectedCols, `${label}: expected ${expectedCols} columns, got ${m.colsInFirstRow}`)
    return m
  }

  await page.mouse.move(10, 10)
  await page.waitForTimeout(160)
  // 1) Exact worst-case 1024×820 2x Light (with 5/6 done + Retry (1) + Synthesize + Archer visible!)
  const m1024TwoCol = await inspectBoard('board-light-1024-2col-retry', 2)
  await page.screenshot({ path: path.join(SHOT_DIR, `${TAG}-00-board-light-1024-2col-retry.png`) })
  // Scroll down so Archer card is squarely visible in the 1024×820 shot too
  await page.locator('.chats-board-grid-scroll').evaluate((el) => { el.scrollTop = 290 })
  await page.waitForTimeout(220)
  await page.screenshot({ path: path.join(SHOT_DIR, `${TAG}-01-board-light-1024-archer.png`) })

  // 2) Switch to 3x at 1024×820 and verify compact icons + 3 columns + uniform alignment
  await page.locator('.chats-board-cols-btn', { hasText: '3×' }).click()
  await page.waitForTimeout(200)
  const m1024Light = await inspectBoard('board-light-1024-3col', 3)
  const iconCheck = await page.locator('.chats-board-toolbar').evaluate((el) => ({
    synthIcon: !!el.querySelector('[data-board-synthesize] .codicon')?.getBoundingClientRect().width,
    quickIcon: !!el.querySelector('[data-board-quick-launch-btn] .codicon')?.getBoundingClientRect().width,
    minCardNameWidth: Math.min(...[...document.querySelectorAll('.chats-board-card-name')].map((n) => Math.round(n.getBoundingClientRect().width))),
    modelButtons: [...document.querySelectorAll('.chats-board-card-model-btn')].map((btn) => {
      const r = btn.getBoundingClientRect()
      const label = btn.querySelector('.chats-board-card-model-label')
      const svg = btn.querySelector('svg')
      return {
        key: btn.getAttribute('data-board-card-model-btn'),
        isDefault: btn.getAttribute('data-model-default') === 'true',
        width: Math.round(r.width),
        svgWidth: Math.round(svg?.getBoundingClientRect().width ?? 0),
        labelText: label?.textContent?.trim() ?? '',
        labelTruncated: Boolean(label && label.scrollWidth > label.clientWidth + 1),
      }
    }),
  }))
  assert.ok(iconCheck.synthIcon && iconCheck.quickIcon, 'Compact Synthesize & Quick Spawn icons must remain visible at 1024px')
  assert.ok(iconCheck.minCardNameWidth >= 24, `Card names must remain readable in 3x at 1024px, got min ${iconCheck.minCardNameWidth}px`)
  for (const mb of iconCheck.modelButtons) {
    assert.ok(mb.width >= 20 && mb.svgWidth >= 8, `Narrow 3x model pill crushed into sliver: ${JSON.stringify(mb)}`)
    if (mb.isDefault) {
      assert.equal(mb.labelTruncated, false, `Default "Model" pill must not truncate to "Mo..." at 1024px 3x: ${JSON.stringify(mb)}`)
    }
  }
  await page.screenshot({ path: path.join(SHOT_DIR, `${TAG}-02-board-light-1024-3col.png`) })

  // 3) 1220×860 Light
  await page.setViewportSize({ width: 1220, height: 860 })
  await page.waitForTimeout(220)
  const m1220Light = await inspectBoard('board-light-1220', 3)
  await page.screenshot({ path: path.join(SHOT_DIR, `${TAG}-03-board-light-1220.png`) })

  // 4) Instant +New Board creation (ZERO blocking modal, immediate creation + inline title rename + in-board config!)
  const beforeCount = await page.locator('[data-board-item]').count()
  await page.locator('[data-board-create="true"]').click()
  await expect(page.locator('[data-board-item]')).toHaveCount(beforeCount + 1, { timeout: 5_000 })
  await expect(page.locator('.chats-board-modal')).toHaveCount(0)
  await expect(page.locator('[data-board-empty-quick="true"]')).toBeVisible({ timeout: 5_000 })
  await expect(page.locator('[data-board-empty-add="true"]')).toBeVisible({ timeout: 5_000 })
  await page.locator('.chats-board-toolbar-title').click()
  const inlineInput = page.locator('.chats-board-inline-title-input')
  await expect(inlineInput).toBeVisible({ timeout: 3_000 })
  await inlineInput.fill('Instant Board')
  await inlineInput.press('Enter')
  await expect(page.locator('.chats-board-toolbar-title')).toHaveText('Instant Board')
  await page.screenshot({ path: path.join(SHOT_DIR, `${TAG}-04-instant-new-board-light.png`) })

  // 5) Switch back to Board 2 for Dark Mode screenshot (click theme toggle in Boards sidebar header!)
  await page.locator(`[data-board-item="${board.id}"]`).click()
  await expect(page.locator('[data-board-card]')).toHaveCount(6, { timeout: 8_000 })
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
    viewAppearance: { messages: { theme: 'midnight' }, news: { theme: 'midnight' }, chats: { theme: 'midnight' } },
  })
  const chatsTheme = await page.locator('.chats-view').getAttribute('data-theme')
  if (chatsTheme !== 'dark') {
    await page.locator('.chats-board-dir-tools [data-chats-theme-toggle="true"]').click()
  }
  await page.waitForTimeout(280)
  const m1220Dark = await inspectBoard('board-dark-1220', 3)
  await page.screenshot({ path: path.join(SHOT_DIR, `${TAG}-05-board-dark-1220.png`) })

  console.log(
    JSON.stringify(
      { ok: true, tag: TAG, leftIconMetrics, iconCheck, m1024TwoCol, m1024Light, m1220Light, m1220Dark, screenshots: SHOT_DIR },
      null,
      2,
    ),
  )
} finally {
  await h.teardown({ checkUserState: false })
}
