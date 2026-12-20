import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import { expect } from '@playwright/test'
import { E2EChatsHarness } from './e2e-chats/fixtures/e2e-chats-harness.mjs'

const SHOT_DIR =
  process.env.AEXUS_BOT_TEST_ARTIFACTS ||
  '/Users/djf/.gemini/antigravity/brain/9a51563e-2a72-4c0a-9f35-cfeba2cab945/screenshots/board-fresh-spawn'
const TAG = process.env.AEXUS_BOT_TEST_APP ? 'installed' : 'dev'
await fs.mkdir(SHOT_DIR, { recursive: true })

const h = new E2EChatsHarness()
const call = async (cmd, args = {}) => {
  const res = await h.rpc(cmd, args)
  assert.ok(res.ok, `${cmd}: ${res.error}`)
  return res.data
}

const checks = []
const pageErrors = []

let failed = false
try {
  await h.start({
    web: true,
    withExt: true,
    withBots: true,
    strictExt: true,
    envOverrides: {
      AEXUS_BOT_CHATS_CHROME_USER_DATA_DIR: h.makeTempDir('aexus-board-fresh-profile-'),
      AEXUS_BOT_CHATS_DISABLE_NATIVE: '1',
    },
  })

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
    viewAppearance: { messages: { theme: 'violet' }, news: { theme: 'violet' }, chats: { theme: 'violet' } },
  })

  // 1. Seed pre-existing standalone Web AI sessions + 1 Cloud Bot — Board must NEVER attach or message these!
  const standaloneGptRes = await call('chats.create', { name: '已有 ChatGPT 单聊', providerId: 'chatgpt', transport: 'chrome_extension' })
  const standaloneGpt = standaloneGptRes.session ?? standaloneGptRes
  const standaloneGemRes = await call('chats.create', { name: '已有 Gemini 单聊', providerId: 'gemini', transport: 'chrome_extension' })
  const standaloneGem = standaloneGemRes.session ?? standaloneGemRes
  await call('bot.connect', { provider: 'grok', nativeId: 'grok-one' })

  // Seed a Universal @Skill so we can test silky @ + / tools in Board!
  await call('chats.skill-save', {
    name: '架构对比专家',
    slug: 'arch-review',
    description: '从延迟、可靠性、成本三个维度给出结构化对比结论',
    instructions: '请按延迟、可靠性、成本三维度给出精炼架构评审。',
    icon: 'sparkle',
    accent: 'violet',
  })

  // 2. Create the user's multi-send Fresh-Spawn Boards (strictly NO existing targetKeys, ChatGPT uses Extra High + Chat mode, NEVER Pro or Work!)
  const gptMultiBoard = await call('chats.board-save', {
    name: 'GPT 多发 · Extra High',
    description: '同时新建 3 个 ChatGPT 聊天会话（Extra High · 聊天模式 · 保留 Pro 配额）',
    accent: 'slate',
    pinned: true,
    defaultSlots: [{ providerId: 'chatgpt', mode: 'chat', count: 3, model: 'gpt-5', effort: 'extra_high' }],
  })
  const gemMultiBoard = await call('chats.board-save', {
    name: 'Gemini 多发',
    description: '同时新建 3 个 Gemini 会话，支持一键切换聊天/任务模式',
    accent: 'blue',
    defaultSlots: [{ providerId: 'gemini', mode: 'chat', count: 3 }],
  })
  const grokMultiBoard = await call('chats.board-save', {
    name: 'Grok 多发',
    description: '同时新建 3 个 Grok 会话，支持一键切换聊天/任务模式',
    accent: 'slate',
    defaultSlots: [{ providerId: 'grok', mode: 'chat', count: 3 }],
  })
  const trioBoard = await call('chats.board-save', {
    name: 'GPT + Gemini + Grok 三家混合',
    description: 'ChatGPT (Extra High 聊天) + Gemini + Grok 三家全新会话同步对比',
    accent: 'violet',
    pinned: true,
    defaultSlots: [
      { providerId: 'chatgpt', mode: 'chat', count: 1, model: 'gpt-5', effort: 'extra_high' },
      { providerId: 'gemini', mode: 'chat', count: 1 },
      { providerId: 'grok', mode: 'chat', count: 1 },
    ],
  })

  // Track exact wire submit timestamps per provider so we prove >=500ms same-vendor pacing!
  const wireTimestamps = new Map()
  h.mockExt.setReplyFactory(async ({ providerId, prompt }) => {
    const now = performance.now()
    const list = wireTimestamps.get(providerId) ?? []
    list.push(now)
    wireTimestamps.set(providerId, list)
    const idx = list.length
    if (providerId === 'chatgpt') {
      return {
        text: `**ChatGPT 新建会话 #${idx}**（Extra High · 聊天模式）\n\n已收到提问：「${prompt.slice(0, 42)}…」\n- 独立新建会话，未干扰已有单聊\n- 同厂商 ≥500ms 安全错峰发送通过`,
      }
    }
    if (providerId === 'gemini') {
      return { text: `**Gemini 新建会话 #${idx}**\n\n从多视角对比分析，新会话群发与 @Skill / 斜杠指令链路全部畅通。` }
    }
    return { text: `**Grok 新建会话 #${idx}**\n\n三家混合并发完成，跨厂商并行、同厂商错峰延迟兜底生效。` }
  })

  // ── PASS 1: Web Chromium verification ──────────────────────────────────────
  const web = await h.launchWeb({ width: 1360, height: 900 })
  web.page.on('pageerror', (err) => pageErrors.push(`web: ${err.message}`))
  await h.openNavView(web.page, 'chats')
  await h.switchChatsSubpage(web.page, 'board')

  await expect(web.page.locator(`[data-board-item="${gptMultiBoard.id}"]`)).toBeVisible({ timeout: 10_000 })
  await web.page.locator(`[data-board-item="${gptMultiBoard.id}"]`).click()

  // Verify ZERO existing-session pickers exist anywhere in Board!
  assert.equal(await web.page.locator('[data-board-sidebar-available]').count(), 0, 'Web: Available existing sessions deck must NOT exist')
  assert.equal(await web.page.locator('[data-board-launchpad-all-existing]').count(), 0, 'Web: Use all existing chats CTA must NOT exist')
  // Unified Chats sidebar is strictly one single list (no second docked Board sessions/slots drawer)
  await expect(web.page.locator('[data-board-sidebar-slots="true"]')).toHaveCount(0)
  await expect(web.page.locator('[data-board-gpt-guard="true"]')).toBeVisible()
  await expect(web.page.locator('[data-board-dock-safety="true"]')).toBeVisible()
  await web.page.waitForTimeout(250)
  await web.page.screenshot({ path: path.join(SHOT_DIR, `${TAG}-06-web-browser-board-light-zh.png`) })
  await web.browser.close()
  h.browser = null
  checks.push('Web Chromium: Fresh-Spawn Board sidebar, GPT Extra High Chat guardrail, ≥0.5s safety badge, ZERO existing-session pickers verified')

  // ── PASS 2: Hidden Electron Desktop full real-user simulation ──────────────
  const desktop = await h.launchElectron({ width: 1360, height: 900 })
  const page = desktop.page
  page.on('pageerror', (err) => pageErrors.push(`desktop: ${err.message}`))
  const dCall = (cmd, args = {}) => page.evaluate(({ c, a }) => window.agents.call(c, a), { c: cmd, a: args })

  await dCall('chats.connect', {}).catch(() => {})
  await h.mockExt.waitForConnection(8_000)

  await h.openNavView(page, 'chats')
  await h.switchChatsSubpage(page, 'board')
  await expect(page.locator(`[data-board-item="${gptMultiBoard.id}"]`)).toBeVisible({ timeout: 10_000 })
  await page.locator(`[data-board-item="${gptMultiBoard.id}"]`).click()

  // Verify ZERO existing-session pickers in Desktop!
  assert.equal(await page.locator('[data-board-sidebar-available]').count(), 0, 'Desktop: Available existing sessions deck must NOT exist')
  assert.equal(await page.locator('[data-board-launchpad-all-existing]').count(), 0, 'Desktop: Use all existing chats CTA must NOT exist')
  // Unified Chats sidebar is strictly one single list (no second docked Board sessions/slots drawer)
  await expect(page.locator('[data-board-sidebar-slots="true"]')).toHaveCount(0)
  await expect(page.locator('[data-board-gpt-guard="true"]')).toBeVisible()
  await expect(page.locator('[data-board-dock-safety="true"]')).toBeVisible()

  await page.waitForTimeout(250)
  await page.screenshot({ path: path.join(SHOT_DIR, `${TAG}-01-board-gpt-ready-light-zh.png`) })

  // Test silky `/` Slash Command Palette + keyboard navigation AND `@` Skill picker!
  const composer = page.locator('.chats-board-composer-input')
  await expect(composer).toBeEnabled()
  await composer.click()
  await composer.fill('/')
  await expect(page.locator('[data-board-slash-palette="true"]')).toBeVisible({ timeout: 5_000 })
  await expect(page.locator('[data-board-slash-cmd="chat"]')).toBeVisible()
  await expect(page.locator('[data-board-slash-cmd="task"]')).toBeVisible()
  await expect(page.locator('[data-board-slash-cmd="fresh"]')).toBeVisible()
  await expect(page.locator('[data-board-slash-cmd="search"]')).toBeVisible()
  await page.keyboard.press('ArrowDown')
  await expect(page.locator('[data-board-slash-cmd="task"]')).toHaveAttribute('aria-selected', 'true')
  await page.waitForTimeout(200)
  await page.screenshot({ path: path.join(SHOT_DIR, `${TAG}-02-board-slash-palette-light-zh.png`) })
  await page.keyboard.press('Escape')
  await expect(page.locator('[data-board-slash-palette="true"]')).toHaveCount(0)

  // Test cursor-aware `@` Skill attach with keyboard Enter!
  await composer.fill('帮我评估多实例队列架构 @arch')
  await expect(page.locator('[data-board-mention-picker="true"]')).toBeVisible({ timeout: 5_000 })
  await expect(page.locator('[data-board-skill-option="arch-review"]')).toHaveAttribute('aria-selected', 'true')
  await page.keyboard.press('Enter')
  await expect(page.locator('.chats-skill-chips-bar')).toBeVisible()
  await expect(composer).toHaveValue('帮我评估多实例队列架构 ')

  // ONE-CLICK SEND on GPT Multi-Send (3 × ChatGPT Extra High Chat mode)!
  wireTimestamps.clear()
  await page.locator('[data-board-send-btn="true"]').click()

  // Wait for all 3 freshly spawned ChatGPT cards to render and finish!
  await expect(page.locator('[data-board-card]')).toHaveCount(3, { timeout: 15_000 })
  await expect
    .poll(async () => page.locator('[data-board-card][data-status="done"]').count(), { timeout: 15_000 })
    .toBe(3)

  // Verify >= 500ms same-vendor delay safety floor across the 3 ChatGPT wire sends!
  const gptTimes = wireTimestamps.get('chatgpt') ?? []
  assert.equal(gptTimes.length, 3, `Expected 3 ChatGPT wire dispatches, got ${gptTimes.length}`)
  const gap12 = gptTimes[1] - gptTimes[0]
  const gap23 = gptTimes[2] - gptTimes[1]
  assert.ok(gap12 >= 490, `Same-vendor ChatGPT gap 1->2 must be >=500ms safety floor, got ${gap12.toFixed(1)}ms`)
  assert.ok(gap23 >= 490, `Same-vendor ChatGPT gap 2->3 must be >=500ms safety floor, got ${gap23.toFixed(1)}ms`)

  // Verify standalone pre-existing sessions were NEVER touched AND spawned sessions have boardId + Extra High + Chat mode (NO Pro, NO Work)!
  const afterGptStandalone = await dCall('chats.get', { id: standaloneGpt.id })
  const afterGemStandalone = await dCall('chats.get', { id: standaloneGem.id })
  assert.equal(afterGptStandalone.rounds.length, 0, 'Pre-existing standalone ChatGPT chat must NEVER receive Board messages!')
  assert.equal(afterGemStandalone.rounds.length, 0, 'Pre-existing standalone Gemini chat must NEVER receive Board messages!')

  const allChars = (await dCall('chats.list')).characters
  const boardSpawnedGpt = allChars.filter((c) => c.boardId === gptMultiBoard.id)
  assert.equal(boardSpawnedGpt.length, 3, 'Expected 3 freshly spawned ChatGPT sessions stamped with boardId')
  for (const ch of boardSpawnedGpt) {
    assert.equal(ch.providerId, 'chatgpt')
    assert.equal(ch.model, 'gpt-5')
    assert.equal(ch.effort, 'extra_high')
    assert.ok(!/pro/i.test(ch.model || ''), `ChatGPT must NOT use Pro model, got ${ch.model}`)
    assert.ok(!ch.providerMode || ch.providerMode === 'chat', `ChatGPT must use Chat mode (not work), got ${ch.providerMode}`)
  }

  await page.waitForTimeout(300)
  await page.screenshot({ path: path.join(SHOT_DIR, `${TAG}-03-board-gpt-3x-spawned-light-zh.png`) })
  checks.push(`Desktop GPT Extra High ×3: 3 fresh sessions spawned with boardId, gaps=${gap12.toFixed(0)}ms/${gap23.toFixed(0)}ms (>=500ms lock), standalone chats untouched, NO Pro/Work`)

  // Verify Web AI 1:1 sidebar stays clean (hides Board-spawned sessions!)
  await h.switchChatsSubpage(page, 'web')
  await expect(page.locator('.chats-sidebar .chats-character-item', { hasText: '已有 ChatGPT 单聊' })).toBeVisible({ timeout: 5_000 })
  assert.equal(
    await page.locator('.chats-sidebar .chats-character-item', { hasText: 'ChatGPT · Chat #' }).count(),
    0,
    'Web AI 1:1 sidebar must NOT be cluttered with Board-spawned sessions',
  )
  checks.push('Web AI 1:1 sidebar stays clean: Board-spawned sessions are cleanly isolated from standalone chats')

  // Switch back to Board, switch to Dark mode, test Gemini Chat <-> Task mode switch + Config Modal!
  await h.switchChatsSubpage(page, 'board')
  await dCall('settings.set', {
    language: 'zh-CN',
    shellTheme: 'dark',
    theme: 'space',
    viewAppearance: { messages: { theme: 'space' }, news: { theme: 'space' }, chats: { theme: 'space' } },
  })
  await page.waitForTimeout(250)

  await page.locator(`[data-board-item="${gemMultiBoard.id}"]`).click()
  await expect(page.locator('[data-board-mode-switch="true"]')).toBeVisible()
  await page.locator('[data-board-mode-opt="task"]').click()
  await expect(page.locator('[data-board-mode-opt="task"]')).toHaveAttribute('aria-pressed', 'true')
  const updatedGemBoard = await dCall('chats.board-get', { id: gemMultiBoard.id })
  assert.equal(updatedGemBoard.defaultSlots?.[0]?.mode, 'task', 'Switching Gemini Board to Task mode must persist in Core')
  checks.push('Desktop Gemini Multi-Send: 1-click Chat <-> Task mode switcher persisted cleanly in Core')

  // Open Board Config Modal in Dark mode and verify fresh-spawn slot builder!
  await page.locator('[data-board-dock-config="true"]').click()
  await expect(page.locator('[data-board-config-modal="true"]')).toBeVisible({ timeout: 5_000 })
  await expect(page.locator('[data-board-slot-grid="true"]')).toBeVisible()
  await page.waitForTimeout(200)
  await page.screenshot({ path: path.join(SHOT_DIR, `${TAG}-04-board-config-modal-dark-zh.png`) })
  await page.keyboard.press('Escape')
  await expect(page.locator('[data-board-config-modal="true"]')).toHaveCount(0)

  // Open GPT + Gemini + Grok Trio Board in Dark mode and broadcast!
  await page.locator(`[data-board-item="${trioBoard.id}"]`).click()
  await expect(page.locator('[data-board-mode-switch="true"]')).toBeVisible()
  await expect(page.locator('[data-board-gpt-guard="true"]')).toBeVisible()
  await composer.click()
  await composer.fill('一句话总结：为什么新建会话群发比复用旧会话更清晰？')
  await page.locator('[data-board-send-btn="true"]').click()

  await expect(page.locator('[data-board-card]')).toHaveCount(3, { timeout: 15_000 })
  await expect
    .poll(async () => page.locator('[data-board-card][data-status="done"]').count(), { timeout: 15_000 })
    .toBe(3)
  await page.waitForTimeout(300)
  await page.screenshot({ path: path.join(SHOT_DIR, `${TAG}-05-board-trio-dark-zh.png`) })
  checks.push('Desktop GPT + Gemini + Grok Trio (Dark ZH): 3 fresh cross-vendor sessions spawned & replied cleanly')

  assert.deepEqual(pageErrors, [], `Unexpected page errors: ${pageErrors.join('; ')}`)
  console.log('\nALL FRESH-SPAWN BOARD CHECKS PASSED:')
  for (const c of checks) console.log('  PASS:', c)
} catch (error) {
  failed = true
  console.error('FRESH-SPAWN BOARD FAILURE:', error)
  throw error
} finally {
  await h.teardown()
  if (!failed) process.exit(0)
}
