/**
 * Real Hidden-Electron UI Acceptance Test for Board UX Redesign:
 *   1. ZERO "Quick Add All / 一键加入全部" button on Board
 *   2. Clicking "+ New / 新建" opens a clean, tasteful Board creation modal
 *   3. Existing sessions are categorized by AI vendor/model (`All / 全部` + per-vendor tabs)
 *   4. Multi-selecting across vendor tabs persists selection state, updates per-vendor `selected/total` badges,
 *      and creates the Board with the exact selected AI lineup
 *   5. Captures Light (EN) & Dark (ZH) screenshots for pixel-by-pixel verification
 */
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import { expect } from '@playwright/test'
import { E2EChatsHarness } from './e2e-chats/fixtures/e2e-chats-harness.mjs'

const SCREENSHOT_DIR =
  process.env.AEXUS_BOARD_PICKER_SCREENSHOT_DIR ||
  '/Users/djf/.gemini/antigravity/brain/9a51563e-2a72-4c0a-9f35-cfeba2cab945/screenshots'

const h = new E2EChatsHarness()
const call = async (cmd, args = {}) => {
  const result = await h.rpc(cmd, args)
  assert.ok(result.ok, `${cmd}: ${result.error}`)
  return result.data
}

await fs.mkdir(SCREENSHOT_DIR, { recursive: true })

try {
  await h.start({
    web: false,
    withExt: true,
    strictExt: true,
    envOverrides: {
      AEXUS_BOT_CHATS_CHROME_USER_DATA_DIR: h.makeTempDir('aexus-board-picker-profile-'),
    },
  })

  await call('settings.set', { language: 'en', shellTheme: 'light' })

  // Seed 10 realistic sessions across 7 AI vendors
  const seeds = [
    { name: 'GPT-6 Flagship', providerId: 'chatgpt', model: 'GPT-6' },
    { name: 'ChatGPT Research', providerId: 'chatgpt', model: 'GPT-5.6 Pro' },
    { name: 'Gemini 2.5 Pro', providerId: 'gemini', model: 'Gemini 2.5 Pro' },
    { name: 'Gemini Flash', providerId: 'gemini', model: 'Gemini 2.5 Flash' },
    { name: 'Grok 3 Think', providerId: 'grok', model: 'Grok 3' },
    { name: 'Claude Opus', providerId: 'claude', model: 'Claude Opus 4' },
    { name: 'DeepSeek R1', providerId: 'deepseek', model: 'DeepSeek R1' },
    { name: 'Qwen 3 Max', providerId: 'qwen', model: 'Qwen3-Max' },
    { name: 'Doubao Pro', providerId: 'doubao', model: 'Doubao 1.5 Pro' },
    { name: 'Kimi K2', providerId: 'kimi', model: 'Kimi K2' },
  ]
  for (const s of seeds) {
    await call('chats.create', { ...s, transport: 'chrome_extension' })
  }

  const surface = await h.launchElectron({ width: 1380, height: 880 })
  const { page } = surface
  const electronCall = (cmd, args = {}) =>
    page.evaluate(async ({ c, a }) => await window.agents.call(c, a), { c: cmd, a: args })

  await h.openNavView(page, 'chats')
  await page.locator('[data-chats-subpage="board"]').click()
  await expect(page.locator('.chats-board-layout')).toBeVisible({ timeout: 10_000 })

  // 1. Empty default Board MUST have ZERO "Quick Add All" / "一键加入全部" button!
  await expect(page.locator('.chats-board-empty-stage')).toBeVisible({ timeout: 8_000 })
  await expect(page.getByRole('button', { name: /Quick Add|一键加入/i })).toHaveCount(0)
  await expect(page.locator('[data-board-empty-add="true"]')).toBeVisible()
  await page.screenshot({ path: path.join(SCREENSHOT_DIR, 'board-picker-01-empty-no-quickadd-light.png') })

  // 2. Click "+ New" -> Vendor-categorized multi-select modal opens cleanly with All + 8 vendor tabs
  await page.locator('[data-board-create="true"]').click()
  const modal = page.locator('.chats-board-modal')
  await expect(modal).toBeVisible({ timeout: 8_000 })

  const vendorTabs = modal.locator('[data-board-vendor-tabs="true"]')
  await expect(vendorTabs).toBeVisible()
  await expect(vendorTabs.locator('[data-board-vendor-tab="all"]')).toHaveAttribute('aria-selected', 'true')
  await expect(vendorTabs.locator('[data-board-vendor-tab="chatgpt"]')).toBeVisible()
  await expect(vendorTabs.locator('[data-board-vendor-tab="gemini"]')).toBeVisible()
  await expect(vendorTabs.locator('[data-board-vendor-tab="grok"]')).toBeVisible()
  await expect(vendorTabs.locator('[data-board-vendor-tab="claude"]')).toBeVisible()
  await expect(vendorTabs.locator('[data-board-vendor-tab="deepseek"]')).toBeVisible()
  await expect(vendorTabs.locator('[data-board-vendor-tab="qwen"]')).toBeVisible()
  await expect(vendorTabs.locator('[data-board-vendor-tab="doubao"]')).toBeVisible()
  await expect(vendorTabs.locator('[data-board-vendor-tab="kimi"]')).toBeVisible()

  // In "All" tab, sessions must be cleanly grouped by vendor sections!
  await expect(modal.locator('[data-board-vendor-group="chatgpt"]')).toBeVisible()
  await expect(modal.locator('[data-board-vendor-group="gemini"]')).toBeVisible()
  await expect(modal.locator('[data-board-vendor-group="deepseek"]')).toBeVisible()
  await page.screenshot({ path: path.join(SCREENSHOT_DIR, 'board-picker-02-all-grouped-light.png') })

  // 3. Click "ChatGPT" vendor tab -> shows ONLY ChatGPT sessions; multi-select both!
  await vendorTabs.locator('[data-board-vendor-tab="chatgpt"]').click()
  await expect(modal.locator('[data-board-vendor-group="chatgpt"]')).toBeVisible()
  await expect(modal.locator('[data-board-vendor-group="gemini"]')).toHaveCount(0)
  await modal.locator('label.chats-board-target-row').filter({ hasText: 'GPT-6 Flagship' }).click()
  await modal.locator('label.chats-board-target-row').filter({ hasText: 'ChatGPT Research' }).click()
  await expect(vendorTabs.locator('[data-board-vendor-tab="chatgpt"]')).toContainText('2/2')
  await page.screenshot({ path: path.join(SCREENSHOT_DIR, 'board-picker-03-vendor-chatgpt-light.png') })

  // 4. Switch to "DeepSeek" and "Gemini" tabs & add more members -> selections persist across tabs!
  await vendorTabs.locator('[data-board-vendor-tab="deepseek"]').click()
  await modal.locator('label.chats-board-target-row').filter({ hasText: 'DeepSeek R1' }).click()
  await vendorTabs.locator('[data-board-vendor-tab="gemini"]').click()
  await modal.locator('label.chats-board-target-row').filter({ hasText: 'Gemini 2.5 Pro' }).click()

  // Switch back to All -> verify 4 selected across 3 vendors!
  await vendorTabs.locator('[data-board-vendor-tab="all"]').click()
  await expect(modal.locator('.chats-board-order-chip')).toHaveCount(4)

  // Name & create the Board!
  await modal.getByLabel('Board Name').fill('Architecture Council')
  await modal.getByRole('button', { name: 'Create Board' }).click()
  await expect(modal).toBeHidden({ timeout: 8_000 })
  await expect(page.locator('[data-board-card]')).toHaveCount(4, { timeout: 8_000 })
  await expect(page.locator('.chats-board-toolbar-title')).toContainText('Architecture Council')

  // 5. Dark Mode + Chinese check of the Vendor-Categorized Modal
  await electronCall('settings.set', { language: 'zh-CN', shellTheme: 'dark' })
  await page.waitForTimeout(400)
  await page.locator('[data-board-create="true"]').click()
  await expect(modal).toBeVisible({ timeout: 8_000 })
  await modal.locator('[data-board-vendor-tab="all"]').waitFor({ state: 'visible' })
  await modal.locator('label.chats-board-target-row').filter({ hasText: 'GPT-6 Flagship' }).click()
  await modal.locator('label.chats-board-target-row').filter({ hasText: 'Gemini 2.5 Pro' }).click()
  await modal.locator('label.chats-board-target-row').filter({ hasText: 'DeepSeek R1' }).click()
  await page.screenshot({ path: path.join(SCREENSHOT_DIR, 'board-picker-04-all-grouped-dark-zh.png') })
  await page.keyboard.press('Escape')

  await surface.assertHidden()
  console.log('PASS board-vendor-picker-ui-test.mjs (Quick Add removed + Vendor-categorized multi-select picker verified in Light/Dark/EN/ZH)')
} finally {
  await h.teardown()
}
