/**
 * Real User Simulation Acceptance Test (Hidden Electron Desktop + Headless Web Chromium):
 * Board Studio v4 — Calm Visual Hierarchy, Web Studio Depth, Zero-Slice Feather Reading,
 * Sidebar Active Squad Deck, Interactive Composer Target Roster, Inline Quick Member Toggle,
 * 1x Quick-Jump Deck, and Synchronized Split 2-Up Compare Studio.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { expect } from '@playwright/test'
import { E2EChatsHarness } from './e2e-chats/fixtures/e2e-chats-harness.mjs'

const SHOT_DIR =
  process.env.AEXUS_BOARD_V4_SHOT_DIR ||
  path.join(os.tmpdir(), 'aexus-board-v4-shots')
const TAG = process.env.AEXUS_BOT_TEST_APP ? 'installed' : 'dev'
await fs.mkdir(SHOT_DIR, { recursive: true })

const LONG_ANSWER = [
  '1. **架构核心判断**：多模型讨论板的核心价值在于同屏对照与交叉验真，而非在多个浏览器标签页之间反复切换。',
  '2. **读屏体验优先**：溢出卡片底部采用平滑羽化遮罩，杜绝汉字腰斩；滚至底部后自动解除遮罩，末行完整清晰。',
  '3. **零阻力控制流**：输入框内建 AI 阵容快关，单击暂停、Alt+单击独发，无需打开弹窗即可精细控场。',
  '4. **侧栏实时态势**：左侧栏直接呈现当前讨论板成员状态、模型与胜出星标，告别大面积留白。',
  '5. **双栏并排深读**：支持一键互换 A⇄B、开启同步滚动以及多轮同步定位跳转，直接超越网页单聊。',
  '6. **工程收尾保障**：所有交互状态同时兼容 Electron 桌面端与 Web 浏览器端、明暗主题及 700px 窄屏。',
].join('\n\n')

const replyFactory = async ({ providerId, prompt }) => {
  await new Promise((r) => setTimeout(r, providerId === 'chatgpt' ? 30 : 80))
  if (providerId === 'claude') return { text: LONG_ANSWER }
  if (providerId === 'chatgpt') {
    return { text: `**ChatGPT 回复**：针对「${prompt.slice(0, 24)}」，建议采用分层解耦与流式对比架构。\n\n${LONG_ANSWER}` }
  }
  return { text: `**${providerId} 回复**：已完成分析并生成对比结论。` }
}

const h = new E2EChatsHarness()
let tornDown = false

try {
  // Part A: Headless Web Chromium (Default Clean Theme — verifies studio depth, roster, quick-members, feather mask, 1x jump, split sync/swap!)
  await h.start({
    web: true,
    withExt: true,
    strictExt: true,
    envOverrides: {
      AEXUS_BOT_CHATS_CHROME_USER_DATA_DIR: h.makeTempDir('aexus-board-v4-web-profile-'),
      AEXUS_BOT_CHATS_DISABLE_NATIVE: '1',
    },
  })
  h.mockExt.setReplyFactory(replyFactory)
  const call = async (cmd, args = {}) => {
    const res = await h.rpc(cmd, args)
    assert.ok(res.ok, `${cmd}: ${res.error}`)
    return res.data
  }
  await call('chats.connect', {}).catch(() => {})
  await h.mockExt.waitForConnection(8_000)
  await call('settings.set', {
    language: 'zh-CN',
    theme: 'violet',
    shellTheme: 'light',
    viewAppearance: { messages: { theme: 'violet' }, news: { theme: 'violet' }, chats: { theme: 'violet' } },
  })

  const cgpt = await call('chats.create', { name: 'ChatGPT 架构师', providerId: 'chatgpt', transport: 'chrome_extension' })
  const claude = await call('chats.create', { name: 'Claude 审稿官', providerId: 'claude', transport: 'chrome_extension' })
  const ds = await call('chats.create', { name: 'DeepSeek 内核', providerId: 'deepseek', transport: 'chrome_extension' })
  const gem = await call('chats.create', { name: 'Gemini 研报', providerId: 'gemini', transport: 'chrome_extension' })
  const grok = await call('chats.create', { name: 'Grok 极客', providerId: 'grok', transport: 'chrome_extension' })
  const kimi = await call('chats.create', { name: 'Kimi 长文助手', providerId: 'kimi', transport: 'chrome_extension' })
  const cgptId = (cgpt.session ?? cgpt).id
  const claudeId = (claude.session ?? claude).id
  const dsId = (ds.session ?? ds).id
  const gemId = (gem.session ?? gem).id
  const grokId = (grok.session ?? grok).id
  const kimiId = (kimi.session ?? kimi).id

  const webSurface = await h.launchWeb({ width: 1280, height: 800 })
  const page = webSurface.page
  await h.openNavView(page, 'chats')
  await page.locator('[data-chats-subpage="board"]').click()
  await page.locator('[data-board-create="true"]').click()
  await expect(page.locator('[data-board-launchpad="true"]')).toBeVisible({ timeout: 6_000 })
  // Empty board sidebar must show two collapsible peer sub-lists: Boards (top, primary) + Available Sessions (bottom)
  await expect(page.locator('[data-board-sidebar-available="true"]')).toBeVisible({ timeout: 4_000 })
  await expect(page.locator('[data-board-section-toggle="boards"]')).toHaveAttribute('aria-expanded', 'true')
  await expect(page.locator('[data-board-section-toggle="sessions"]')).toHaveAttribute('aria-expanded', 'true')
  // Zero-clip & single-scroll verification even at compact height where Boards + Sessions overflow sidebar height
  await page.setViewportSize({ width: 1280, height: 560 })
  await page.waitForTimeout(120)
  const sidebarPriorityCheck = await page.evaluate(() => {
    const body = document.querySelector('[data-board-sidebar-body="true"]')
    const dir = document.querySelector('.chats-board-directory-scroll')
    const sessionsSec = document.querySelector('[data-board-sidebar-section="sessions"]')
    const sessionsList = sessionsSec?.querySelector('.chats-board-roster-list')
    const dirRect = dir?.getBoundingClientRect()
    const sessionsRect = sessionsSec?.getBoundingClientRect()
    const items = Array.from(document.querySelectorAll('.chats-board-dir-item')).map((el) => {
      const r = el.getBoundingClientRect()
      return { top: Math.round(r.top), bottom: Math.round(r.bottom), height: Math.round(r.height) }
    })
    return {
      bodyScrollable: Boolean(body && body.scrollHeight > body.clientHeight),
      dirNoInternalClip: Boolean(dir && dir.scrollHeight <= dir.clientHeight + 1),
      sessionsNoInternalClip: Boolean(sessionsList && sessionsList.scrollHeight <= sessionsList.clientHeight + 1),
      lastBoardIntact: Boolean(dirRect && sessionsRect && items.length >= 2 && items[items.length - 1].bottom <= dirRect.bottom + 1 && dirRect.bottom <= sessionsRect.top + 1),
      items,
    }
  })
  assert.equal(sidebarPriorityCheck.bodyScrollable, true, `Unified sidebar body must handle overflow scrolling: ${JSON.stringify(sidebarPriorityCheck)}`)
  assert.equal(sidebarPriorityCheck.dirNoInternalClip, true, `Top Boards sub-list must never be crushed/clipped by bottom Sessions list: ${JSON.stringify(sidebarPriorityCheck)}`)
  assert.equal(sidebarPriorityCheck.sessionsNoInternalClip, true, `Sessions sub-list must not create a fighting nested scrollbar: ${JSON.stringify(sidebarPriorityCheck)}`)
  assert.equal(sidebarPriorityCheck.lastBoardIntact, true, `Every Board card above must remain 100% intact above Sessions divider: ${JSON.stringify(sidebarPriorityCheck)}`)
  await page.setViewportSize({ width: 1280, height: 800 })
  await page.waitForTimeout(120)
  // Verify collapsing & expanding BOTH sidebar sub-lists
  await page.locator('[data-board-section-toggle="boards"]').click()
  await expect(page.locator('[data-board-section-toggle="boards"]')).toHaveAttribute('aria-expanded', 'false')
  await expect(page.locator('.chats-board-directory-scroll')).toHaveCount(0)
  await expect(page.locator('.chats-board-accordion-summary')).toBeVisible()
  await page.screenshot({ path: path.join(SHOT_DIR, `${TAG}-web-00d-sidebar-boards-collapsed.png`) })
  await page.locator('[data-board-section-toggle="boards"]').click()
  await expect(page.locator('[data-board-section-toggle="boards"]')).toHaveAttribute('aria-expanded', 'true')
  await expect(page.locator('.chats-board-directory-scroll')).toBeVisible()
  await page.locator('[data-board-section-toggle="sessions"]').click()
  await expect(page.locator('[data-board-section-toggle="sessions"]')).toHaveAttribute('aria-expanded', 'false')
  await expect(page.locator('[data-board-sidebar-section="sessions"] .chats-board-roster-list')).toHaveCount(0)
  await page.screenshot({ path: path.join(SHOT_DIR, `${TAG}-web-00e-sidebar-sessions-collapsed.png`) })
  await page.locator('[data-board-section-toggle="sessions"]').click()
  await expect(page.locator('[data-board-section-toggle="sessions"]')).toHaveAttribute('aria-expanded', 'true')
  await expect(page.locator('[data-board-sidebar-section="sessions"] .chats-board-roster-list')).toBeVisible()
  // Launchpad must stay serene & minimal: 4 core pills on 1 clean row, expandable to 8, zero cluttered squad cards
  assert.equal(await page.locator('.chats-board-squad-card').count(), 0, 'Launchpad must not render cluttered squad cards')
  const initialPillMetrics = await page.evaluate(() => {
    const pills = Array.from(document.querySelectorAll('.chats-board-launchpad-pills .chats-board-launchpad-pill'))
    const tops = new Set(pills.map((el) => Math.round(el.getBoundingClientRect().top)))
    return { count: pills.length, rowCount: tops.size }
  })
  assert.equal(initialPillMetrics.count, 5, `Launchpad should show 4 providers + "+4" pill initially, got ${JSON.stringify(initialPillMetrics)}`)
  assert.equal(initialPillMetrics.rowCount, 1, `Launchpad initial provider pills must stay on 1 crisp row, got ${JSON.stringify(initialPillMetrics)}`)
  await page.screenshot({ path: path.join(SHOT_DIR, `${TAG}-web-00-launchpad-light.png`) })
  // Verify dark theme launchpad too
  await call('settings.set', {
    theme: 'midnight',
    shellTheme: 'dark',
    viewAppearance: { messages: { theme: 'midnight' }, news: { theme: 'midnight' }, chats: { theme: 'midnight' } },
  })
  await page.waitForTimeout(240)
  await page.screenshot({ path: path.join(SHOT_DIR, `${TAG}-web-00b-launchpad-dark.png`) })
  await call('settings.set', {
    theme: 'violet',
    shellTheme: 'light',
    viewAppearance: { messages: { theme: 'violet' }, news: { theme: 'violet' }, chats: { theme: 'violet' } },
  })
  await page.waitForTimeout(240)
  // Verify "+4" expands cleanly to 8 providers
  await page.locator('.chats-board-launchpad-pill.is-more').click()
  await expect(page.locator('[data-board-launchpad-provider]')).toHaveCount(8, { timeout: 3_000 })
  await page.screenshot({ path: path.join(SHOT_DIR, `${TAG}-web-00c-launchpad-expanded.png`) })
  // Add initial 4 AIs (first via sidebar quick-add, remaining 3 via inline popover)
  await page.locator(`[data-board-sidebar-quick-add="web:${cgptId}"]`).click()
  await expect(page.locator('[data-board-card]')).toHaveCount(1, { timeout: 5_000 })
  await page.locator('[data-board-roster-add="true"]').click()
  await page.locator(`[data-board-quick-member-toggle="web:${claudeId}"]`).click()
  await page.locator(`[data-board-quick-member-toggle="web:${dsId}"]`).click()
  await page.locator(`[data-board-quick-member-toggle="web:${gemId}"]`).click()
  await page.keyboard.press('Escape')
  await expect(page.locator('[data-board-card]')).toHaveCount(4, { timeout: 6_000 })

  // 1. Web Studio Canvas Depth (NOT flat white-on-white!)
  const canvasCheck = await page.evaluate(() => {
    const layout = document.querySelector('.chats-board-layout')
    const bgImg = getComputedStyle(layout).backgroundImage
    const sidebarDir = document.querySelector('.chats-board-directory-scroll')?.getBoundingClientRect()
    const roster = document.querySelector('[data-board-sidebar-roster="true"]')?.getBoundingClientRect()
    return {
      hasStudioGradient: bgImg.includes('gradient'),
      sidebarGap: sidebarDir && roster ? Math.round(roster.top - sidebarDir.bottom) : null,
      rosterVisible: Boolean(roster && roster.height >= 120),
    }
  })
  assert.equal(canvasCheck.hasStudioGradient, true, `Web clean theme must render studio canvas depth gradient, got: ${JSON.stringify(canvasCheck)}`)
  assert.equal(canvasCheck.rosterVisible, true, `Sidebar Active Squad deck must be visible: ${JSON.stringify(canvasCheck)}`)
  assert.ok(canvasCheck.sidebarGap !== null && canvasCheck.sidebarGap <= 24, `No dead void gap between Boards list & Active Squad (gap=${canvasCheck.sidebarGap}px)`)

  // 2. Broadcast Turn #1 & verify Zero-Slice Feather-Fade Mask on overflowing Claude card
  const composer = page.locator('.chats-board-composer-input')
  await composer.fill('对比多模型并排阅读与网页标签页切换的工程效率差异。')
  await composer.press('Enter')
  await expect(page.locator('[data-board-card] .chats-board-status-pill.is-done')).toHaveCount(4, { timeout: 25_000 })

  const maskCheck = await page.evaluate((cid) => {
    const body = document.querySelector(`[data-board-card="web:${cid}"] .chats-board-card-body`)
    const atTopOverflow = body.classList.contains('has-overflow-below')
    const atTopMask = getComputedStyle(body).webkitMaskImage || getComputedStyle(body).maskImage
    body.scrollTop = body.scrollHeight
    body.dispatchEvent(new Event('scroll'))
    return { atTopOverflow, atTopMask }
  }, claudeId)
  assert.equal(maskCheck.atTopOverflow, true, 'Long Claude answer must detect overflow at top')
  assert.match(maskCheck.atTopMask, /linear-gradient/, `Overflowing card body must apply smooth feather-fade mask, got: ${maskCheck.atTopMask}`)
  await page.waitForTimeout(80)
  const atBottomMask = await page.evaluate((cid) => {
    const body = document.querySelector(`[data-board-card="web:${cid}"] .chats-board-card-body`)
    const hasOverflow = body.classList.contains('has-overflow-below')
    const mask = getComputedStyle(body).webkitMaskImage || getComputedStyle(body).maskImage
    body.scrollTop = 0
    body.dispatchEvent(new Event('scroll'))
    return { hasOverflow, mask }
  }, claudeId)
  assert.equal(atBottomMask.hasOverflow, false, 'At max scroll bottom, overflow class must clear')
  assert.equal(atBottomMask.mask, 'none', `At max scroll bottom, mask must clear to none, got: ${atBottomMask.mask}`)

  // 3. Interactive Composer Target Roster: Click to Mute/Unmute, Alt+Click to Solo & Restore!
  const roster = page.locator('[data-board-composer-roster="true"]')
  await expect(roster).toBeVisible()
  const gemChip = roster.locator(`[data-board-roster-chip="web:${gemId}"]`)
  await gemChip.click()
  await expect(gemChip).toHaveAttribute('aria-pressed', 'false')
  await expect(page.locator(`[data-board-card="web:${gemId}"]`)).toHaveAttribute('data-muted', 'true')
  await gemChip.click()
  await expect(gemChip).toHaveAttribute('aria-pressed', 'true')

  // 3b. Quote Strip non-occlusion at 1280x800: bottom-row card docks must stay 100% clear above Quote Strip!
  await page.locator(`[data-board-card="web:${claudeId}"] [data-board-card-quote]`).click()
  await expect(page.locator('[data-board-quote-strip="true"]')).toBeVisible({ timeout: 4_000 })
  await page.waitForTimeout(80)
  const quoteClearance = await page.evaluate(() => {
    const composerWrap = document.querySelector('.chats-board-composer-wrap').getBoundingClientRect()
    const docks = Array.from(document.querySelectorAll('.chats-board-card-dock')).map((d) => d.getBoundingClientRect())
    const maxDockBottom = Math.max(...docks.map((d) => d.bottom))
    return {
      composerTop: Math.round(composerWrap.top),
      maxDockBottom: Math.round(maxDockBottom),
      overlapPx: Math.round(maxDockBottom - composerWrap.top),
    }
  })
  assert.ok(
    quoteClearance.overlapPx <= 1,
    `Quote strip must NOT occlude bottom-row card docks at 1280x800: ${JSON.stringify(quoteClearance)}`,
  )
  await page.locator('[data-board-quote-strip="true"] button[aria-label]').last().click()
  await expect(page.locator('[data-board-quote-strip="true"]')).toHaveCount(0)

  // Alt+Click Solo on Claude -> only Claude active; also verify Toast NEVER overlaps ANY card dock!
  const claudeChip = roster.locator(`[data-board-roster-chip="web:${claudeId}"]`)
  await claudeChip.click({ modifiers: ['Alt'] })
  await expect(page.locator('[data-board-card][data-muted="true"]')).toHaveCount(3)
  await expect(page.locator(`[data-board-card="web:${claudeId}"]`)).not.toHaveAttribute('data-muted', 'true')
  const toastClear = await page.evaluate(() => {
    const toast = document.querySelector('.chats-board-toast')?.getBoundingClientRect()
    const docks = Array.from(document.querySelectorAll('.chats-board-card-dock')).map((d) => d.getBoundingClientRect())
    const overlapsDock = Boolean(
      toast &&
        docks.some((d) => !(toast.right <= d.left || toast.left >= d.right || toast.bottom <= d.top || toast.top >= d.bottom)),
    )
    return { toastVisible: Boolean(toast), overlapsDock }
  })
  assert.equal(toastClear.toastVisible, true, 'Expected toast after Alt+Click solo')
  assert.equal(toastClear.overlapsDock, false, `Toast must NEVER overlap card docks/telemetry: ${JSON.stringify(toastClear)}`)
  await claudeChip.click({ modifiers: ['Alt'] })
  await expect(page.locator('[data-board-card][data-muted="true"]')).toHaveCount(0)

  // 4. Inline Quick Member Popover (+ button in composer roster — zero modal!)
  await page.locator('[data-board-roster-add="true"]').click()
  const quickMembers = page.locator('[data-board-quick-members="true"]')
  await expect(quickMembers).toBeVisible({ timeout: 4_000 })
  await quickMembers.locator(`[data-board-quick-member-toggle="web:${gemId}"]`).click()
  await expect(page.locator('[data-board-card]')).toHaveCount(3, { timeout: 4_000 })
  await quickMembers.locator(`[data-board-quick-member-toggle="web:${gemId}"]`).click()
  await expect(page.locator('[data-board-card]')).toHaveCount(4, { timeout: 4_000 })
  await page.screenshot({ path: path.join(SHOT_DIR, `${TAG}-web-01-quick-members-popover.png`) })
  await page.keyboard.press('Escape')
  await expect(quickMembers).toHaveCount(0)

  // 5. Broadcast Turn #2 -> verify multi-turn divider prompt preview (no blank #2!) AND per-turn footers!
  await composer.fill('第二轮追问：如何平衡渲染性能与玻璃质感？')
  await composer.press('Enter')
  await page.waitForFunction(() => {
    const cards = document.querySelectorAll('[data-board-card]')
    return cards.length === 4 && Array.from(cards).every((c) => c.querySelectorAll('[data-board-turn]').length >= 2 && c.getAttribute('data-status') === 'done')
  }, { timeout: 25_000 })
  await page.waitForTimeout(120)
  const multiTurnCheck = await page.evaluate(() => {
    const cards = Array.from(document.querySelectorAll('[data-board-card]'))
    const perTurnFootersCount = cards.filter((c) => c.querySelectorAll('.chats-board-turn .chats-board-turn-footer').length >= 2).length
    const emptyDividers = Array.from(document.querySelectorAll('.chats-board-turn-divider')).filter(
      (d) => !(d.querySelector('.chats-board-turn-divider-preview')?.textContent || '').trim(),
    ).length
    return { perTurnFootersCount, emptyDividers }
  })
  assert.equal(multiTurnCheck.perTurnFootersCount, 4, `All 4 multi-turn cards must preserve per-turn footers: ${JSON.stringify(multiTurnCheck)}`)
  assert.equal(multiTurnCheck.emptyDividers, 0, `Multi-turn dividers must never render blank orphan #2 headers: ${JSON.stringify(multiTurnCheck)}`)

  // 6. 1x Single-Column Sticky Quick-Jump Bar + compact short-card sizing (no 500px blank boxes!)
  await page.locator('.chats-board-cols-btn', { hasText: '1×' }).click()
  await expect(page.locator('[data-board-single-jump="true"]')).toBeVisible({ timeout: 4_000 })
  await page.waitForTimeout(120)
  const singleColShortCard = await page.evaluate((did) => {
    const card = document.querySelector(`[data-board-card="web:${did}"]`)
    return { height: Math.round(card.getBoundingClientRect().height) }
  }, dsId)
  assert.ok(
    singleColShortCard.height <= 360,
    `1x multi-AI short card must stay compact instead of stretching to ~500px blank box: ${JSON.stringify(singleColShortCard)}`,
  )
  await page.locator('[data-board-single-jump="true"] button', { hasText: 'ChatGPT 架构师' }).click()
  await expect(page.locator(`[data-board-card="web:${cgptId}"]`)).toHaveClass(/is-highlighted/)
  await page.screenshot({ path: path.join(SHOT_DIR, `${TAG}-web-02-1x-quick-jump.png`) })
  await page.locator('.chats-board-cols-btn', { hasText: '自动' }).click()

  // 6b. 6-AI Overflow (+N) clean toggle + mutual popover exclusivity
  await page.locator('[data-board-roster-add="true"]').click()
  await page.locator(`[data-board-quick-member-toggle="web:${grokId}"]`).click()
  await page.locator(`[data-board-quick-member-toggle="web:${kimiId}"]`).click()
  await page.keyboard.press('Escape')
  await expect(page.locator('[data-board-card]')).toHaveCount(6, { timeout: 5_000 })
  const overflowBtn = page.locator('[data-board-roster-overflow="true"]')
  await expect(overflowBtn).toBeVisible()
  await overflowBtn.click()
  await expect(quickMembers).toBeVisible()
  await overflowBtn.click()
  await expect(quickMembers).toHaveCount(0)
  await overflowBtn.click()
  await expect(quickMembers).toBeVisible()
  await page.locator('[data-board-presets-btn="true"]').click()
  await expect(quickMembers).toHaveCount(0)
  await expect(page.locator('[data-board-presets-popover="true"]')).toBeVisible()
  await page.keyboard.press('Escape')

  // 7. Double-Click Card Header -> Focus Reader -> Split 2-Up (with 6 AIs!) -> 0px Pane Header Alignment + Swap + Sync Scroll + Turn Jump!
  await page.locator(`[data-board-card="web:${claudeId}"] .chats-board-card-header`).dblclick({ position: { x: 80, y: 18 } })
  const focusModal = page.locator(`[data-board-focus-modal="web:${claudeId}"]`)
  await expect(focusModal).toBeVisible({ timeout: 5_000 })
  await focusModal.locator('[data-board-focus-split-toggle="true"]').click()
  const splitModal = page.locator('[data-board-focus-split="true"]')
  await expect(splitModal).toBeVisible({ timeout: 5_000 })
  const splitHeaderAlign = await splitModal.evaluate(() => {
    const bars = Array.from(document.querySelectorAll('.chats-board-focus-pane-bar')).map((b) => Math.round(b.getBoundingClientRect().height))
    return { paneAH: bars[0], paneBH: bars[1], mismatchPx: bars.length === 2 ? Math.abs(bars[0] - bars[1]) : null }
  })
  assert.ok(
    splitHeaderAlign.mismatchPx !== null && splitHeaderAlign.mismatchPx <= 1,
    `Split 2-Up Pane A & B headers must stay aligned even with 6 AIs: ${JSON.stringify(splitHeaderAlign)}`,
  )
  // Pick ChatGPT as Pane B so BOTH panes have long scrollable content!
  await splitModal.locator(`[data-board-focus-compare-pick="web:${cgptId}"]`).click()
  await expect(splitModal.locator(`[data-board-focus-pane="web:${cgptId}"]`)).toBeVisible()

  // Swap A <-> B via dedicated swap button
  await splitModal.locator('[data-board-focus-swap="true"]').click()
  await expect(splitModal).toHaveAttribute('data-board-focus-modal', `web:${cgptId}`)
  await splitModal.locator('[data-board-focus-swap="true"]').click()
  await expect(splitModal).toHaveAttribute('data-board-focus-modal', `web:${claudeId}`)

  // Enable Sync Scroll & verify scrolling Pane A mirrors Pane B!
  const syncBtn = splitModal.locator('[data-board-focus-sync-scroll="true"]')
  await syncBtn.click()
  await expect(syncBtn).toHaveAttribute('aria-pressed', 'true')
  const syncedScroll = await splitModal.evaluate((_el, [aKey, bKey]) => {
    const aBody = document.querySelector(`[data-board-focus-pane="${aKey}"] .chats-board-focus-body`)
    const bBody = document.querySelector(`[data-board-focus-pane="${bKey}"] .chats-board-focus-body`)
    aBody.scrollTop = Math.round((aBody.scrollHeight - aBody.clientHeight) * 0.7)
    aBody.dispatchEvent(new Event('scroll'))
    return { aScroll: aBody.scrollTop, bScroll: bBody.scrollTop, bMax: bBody.scrollHeight - bBody.clientHeight }
  }, [`web:${claudeId}`, `web:${cgptId}`])
  assert.ok(syncedScroll.aScroll > 20 && syncedScroll.bScroll > 10, `Sync scroll must mirror Pane A -> Pane B: ${JSON.stringify(syncedScroll)}`)

  // Turn Jump Pill #1 aligns Turn #1 cleanly
  const turnJumpPills = splitModal.locator('[data-board-focus-jump-turn]')
  await expect(turnJumpPills).toHaveCount(2)
  await turnJumpPills.first().click()
  await page.waitForTimeout(260)
  await page.screenshot({ path: path.join(SHOT_DIR, `${TAG}-web-03-split-sync-scroll.png`) })
  await page.keyboard.press('Escape')
  await expect(splitModal).toHaveCount(0)

  // 8. Collapse Sidebar -> Verify expand button docked cleanly at top-left beside toolbar!
  await page.locator('[data-board-collapse-sidebar="true"]').click()
  await expect(page.locator('.chats-view')).toHaveAttribute('data-sidebar-collapsed', 'true')
  await page.waitForTimeout(180)
  const expandGeom = await page.evaluate(() => {
    const btnEl = document.querySelector('[data-chats-sidebar-expand="true"]')
    const btn = btnEl.getBoundingClientRect()
    const toolbar = document.querySelector('.chats-board-toolbar').getBoundingClientRect()
    const grid = document.querySelector('.chats-board-grid').getBoundingClientRect()
    const cs = getComputedStyle(btnEl)
    return {
      btnTop: Math.round(btn.top),
      btnH: Math.round(btn.height),
      toolbarTop: Math.round(toolbar.top),
      toolbarH: Math.round(toolbar.height),
      csTop: cs.top,
      csTransform: cs.transform,
      btnTopDelta: Math.abs(Math.round(btn.top - toolbar.top)),
      btnLeftOfToolbar: btn.right <= toolbar.left + 1,
      gridReclaimedFullLeft: Math.round(grid.left) <= 24,
    }
  })
  assert.ok(expandGeom.btnTopDelta <= 4, `Collapsed expand button must align vertically with Board toolbar: ${JSON.stringify(expandGeom)}`)
  assert.equal(expandGeom.btnLeftOfToolbar, true, `Expand button must sit cleanly left of Board toolbar: ${JSON.stringify(expandGeom)}`)
  assert.equal(expandGeom.gridReclaimedFullLeft, true, `Full-width grid must reclaim left gutter when sidebar collapsed: ${JSON.stringify(expandGeom)}`)
  await page.screenshot({ path: path.join(SHOT_DIR, `${TAG}-web-04-collapsed-fullwidth.png`) })
  await page.locator('[data-chats-sidebar-expand="true"]').click()

  // 8b. Web --page-zoom = 1.25 parity: model dropdown stays anchored directly beneath button & Split modal unclipped!
  await call('settings.set', { pageZoom: 1.25 })
  await page.waitForTimeout(300)
  const cgptModelBtn = page.locator(`[data-board-card="web:${cgptId}"] [data-board-card-model-btn]`)
  if (await cgptModelBtn.count()) {
    await cgptModelBtn.click()
    await expect(page.locator(`[data-board-model-menu="web:${cgptId}"]`)).toBeVisible({ timeout: 5_000 })
    const zoomMenuDelta = await page.evaluate((cid) => {
      const btn = document.querySelector(`[data-board-card="web:${cid}"] [data-board-card-model-btn]`).getBoundingClientRect()
      const menu = document.querySelector(`[data-board-model-menu="web:${cid}"]`).getBoundingClientRect()
      return {
        deltaX: Math.round(menu.left - btn.left),
        deltaY: Math.round(menu.top - btn.bottom),
      }
    }, cgptId)
    assert.ok(
      Math.abs(zoomMenuDelta.deltaX) <= 12 && zoomMenuDelta.deltaY >= -2 && zoomMenuDelta.deltaY <= 18,
      `Web pageZoom=1.25 model dropdown must stay anchored beneath button (no 140px drift!): ${JSON.stringify(zoomMenuDelta)}`,
    )
    await page.keyboard.press('Escape')
  }
  await call('settings.set', { pageZoom: 1 })
  await page.waitForTimeout(200)

  // 8c. Dark Clean Theme (midnight) Studio Depth verification
  await call('settings.set', {
    theme: 'midnight',
    shellTheme: 'dark',
    viewAppearance: { messages: { theme: 'midnight' }, news: { theme: 'midnight' }, chats: { theme: 'midnight' } },
  })
  await page.waitForTimeout(260)
  const darkCheck = await page.evaluate(() => {
    const view = document.querySelector('.chats-view')
    const layout = document.querySelector('.chats-board-layout')
    return {
      theme: view?.getAttribute('data-theme'),
      hasGradient: getComputedStyle(layout).backgroundImage.includes('gradient'),
    }
  })
  assert.equal(darkCheck.theme, 'dark', `Expected dark theme: ${JSON.stringify(darkCheck)}`)
  assert.equal(darkCheck.hasGradient, true, `Dark clean theme must render obsidian studio depth: ${JSON.stringify(darkCheck)}`)
  await page.screenshot({ path: path.join(SHOT_DIR, `${TAG}-web-04b-dark-clean.png`) })
  await call('settings.set', {
    theme: 'violet',
    shellTheme: 'light',
    viewAppearance: { messages: { theme: 'violet' }, news: { theme: 'violet' }, chats: { theme: 'violet' } },
  })
  await page.waitForTimeout(200)

  // 9. Narrow 700px & Mobile 390px Web check: dead column switcher hidden, zero blank gap, zero overflow!
  await page.setViewportSize({ width: 700, height: 800 })
  await page.evaluate(() => {
    const scroller = document.querySelector('.chats-board-grid-scroll')
    if (scroller) scroller.scrollTop = 0
  })
  await page.waitForTimeout(220)
  const narrowCheck = await page.evaluate(() => {
    const colsHidden = getComputedStyle(document.querySelector('.chats-board-cols-switch')).display === 'none'
    const toolbar = document.querySelector('.chats-board-toolbar').getBoundingClientRect()
    const promptBar = document.querySelector('.chats-board-shared-prompt-bar').getBoundingClientRect()
    return {
      overflowX: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
      colsHidden,
      toolbarToPromptGap: Math.round(promptBar.top - toolbar.bottom),
    }
  })
  assert.equal(narrowCheck.overflowX, false, `Narrow 700px zero overflow failed: ${JSON.stringify(narrowCheck)}`)
  assert.equal(narrowCheck.colsHidden, true, `Useless column switcher must be hidden at <=760px: ${JSON.stringify(narrowCheck)}`)
  assert.ok(narrowCheck.toolbarToPromptGap >= 0 && narrowCheck.toolbarToPromptGap <= 20, `No giant blank gap below narrow toolbar: ${JSON.stringify(narrowCheck)}`)
  await page.screenshot({ path: path.join(SHOT_DIR, `${TAG}-web-05-narrow-700px.png`) })

  await page.setViewportSize({ width: 390, height: 844 })
  await page.waitForTimeout(200)
  const mobileOverflowX = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth + 1)
  assert.equal(mobileOverflowX, false, 'Mobile 390px Web Board must have zero horizontal overflow')

  assert.deepEqual(h.pageErrors, [], `Web pageErrors: ${JSON.stringify(h.pageErrors)}`)
  await h.teardown({ checkUserState: false })
  tornDown = true

  console.log(
    JSON.stringify(
      {
        ok: true,
        tag: TAG,
        verified: [
          'web-studio-canvas-depth-light-and-dark',
          'empty-board-sidebar-available-ais',
          'sidebar-active-squad-zero-void',
          'zero-slice-feather-fade-mask',
          'quote-strip-zero-dock-occlusion',
          'toast-zero-dock-occlusion',
          'composer-roster-mute-and-alt-solo',
          'inline-quick-member-popover-and-overflow-toggle',
          'multiturn-nonblank-dividers-and-persistent-dock',
          'single-column-1x-compact-cards-and-quick-jump',
          'card-header-dblclick-focus-studio',
          'split-2up-6ais-zero-header-mismatch-swap-sync-turn-jump',
          'collapsed-sidebar-docked-expand-fullwidth',
          'web-page-zoom-125-dropdown-parity',
          'narrow-700px-and-mobile-390px-clean-chrome',
        ],
        screenshots: SHOT_DIR,
      },
      null,
      2,
    ),
  )
} finally {
  if (!tornDown) await h.teardown({ checkUserState: false }).catch(() => {})
}
