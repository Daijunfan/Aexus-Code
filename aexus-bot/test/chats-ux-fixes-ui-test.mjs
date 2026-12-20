/**
 * Real Hidden-Electron UI Acceptance Test for the 3 Web AI UX Fixes:
 *   1. Model picker (`#chats-focus-options`) is PURELY for Model selection:
 *      - ZERO duplicated Thinking Effort section inside Model popover
 *      - ZERO duplicated Available on this page tools inside Model popover
 *      - Dedicated Thinking Effort pill (`[data-chats-effort-trigger]`) opens `#chats-effort-options`
 *        with ZERO text truncation (`Extra High` / `极高` fully readable!)
 *   2. First-class "Import Existing Conversation as a Character":
 *      - Prominent `[导入 / Import]` pill in sidebar header opens remote history import panel
 *      - `+ 新建 / New` modal has a 2-tab switch (`新建空白对话 / New Chat` | `导入已有会话 / Import Existing`)
 *      - Clicking a remote conversation imports its full rounds into a brand-new standalone character
 *      - Pasting a conversation URL auto-detects the provider and imports it with custom or auto title
 *   3. ZERO Anime/Custom Avatar Switcher on Web AI Chats + Native Provider Logos Default:
 *      - ZERO "Change avatar / 更换头像" button in chat header
 *      - ZERO "Choose avatar / 选择头像" button in create modal
 *      - Clicking header avatar NEVER opens "Choose character / 选择角色"
 *      - Even characters with legacy custom anime avatars render native provider logos everywhere
 */
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import { expect } from '@playwright/test'
import { E2EChatsHarness } from './e2e-chats/fixtures/e2e-chats-harness.mjs'

const SCREENSHOT_DIR =
  process.env.AEXUS_UX_SCREENSHOT_DIR ||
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
      AEXUS_BOT_CHATS_CHROME_USER_DATA_DIR: h.makeTempDir('aexus-ux-fixes-profile-'),
    },
  })

  // Seed rich remote conversations for ChatGPT so importing an existing conversation creates a full character!
  h.mockExt.seedChromeConversations('chatgpt', [
    {
      id: 'conv-arch-01',
      title: '分布式 Raft 共识协议设计复盘',
      url: 'https://chatgpt.com/c/conv-arch-01',
      active: false,
      history: [
        { role: 'user', text: '请帮我总结 Raft 选举安全性的核心不变量。' },
        { role: 'assistant', text: 'Raft 通过 **Election Restriction（选举限制）** 与 **Term 单调递增** 保证拥有最新日志的节点才能当选 Leader。' },
        { role: 'user', text: '网络分区恢复后如何处理冲突日志？' },
        { role: 'assistant', text: '新 Leader 会通过 `AppendEntries` 的 `prevLogIndex` / `prevLogTerm` 一致性检查回溯 `nextIndex`，强制 Follower 与 Leader 日志对齐。' },
      ],
    },
    {
      id: 'conv-cuda-02',
      title: 'CUDA FlashAttention Kernel 调优记录',
      url: 'https://chatgpt.com/c/conv-cuda-02',
      active: false,
      history: [
        { role: 'user', text: '为什么 FlashAttention 能显著减少 HBM 读写？' },
        { role: 'assistant', text: '通过 Tiling 将 Q/K/V 分块放入 SRAM，并在片上做 Online Softmax 归约，避免把 N×N 注意力矩阵写回 HBM。' },
      ],
    },
    {
      id: 'conv-rust-03',
      title: 'Rust 异步运行时零拷贝架构探讨',
      url: 'https://chatgpt.com/c/conv-rust-03',
      active: false,
      history: [
        { role: 'user', text: 'io_uring 和 epoll 在高并发场景下的主要差异是什么？' },
        { role: 'assistant', text: 'io_uring 采用用户态与内核态共享 Submission/Completion Ring Buffer，批量提交 I/O 显著减少系统调用开销。' },
      ],
    },
  ])

  await call('settings.set', { language: 'en', shellTheme: 'light' })
  await call('avatar.update', { id: 'codex', enabled: true })

  // Create a ChatGPT character that even carries a legacy custom anime avatar in storage
  const chatgpt = await call('chats.create', {
    name: 'ChatGPT',
    providerId: 'chatgpt',
    avatar: 'fate-saber-chibi',
    model: 'gpt-5',
    effort: 'Extra High',
    transport: 'chrome_extension',
  })
  const gemini = await call('chats.create', {
    name: 'Gemini',
    providerId: 'gemini',
    avatar: 'codex',
    transport: 'chrome_extension',
  })

  const surface = await h.launchElectron({ width: 1380, height: 880 })
  const { page } = surface
  const electronCall = (cmd, args = {}) =>
    page.evaluate(async ({ c, a }) => await window.agents.call(c, a), { c: cmd, a: args })

  await electronCall('chats.connect', {}).catch(() => {})
  await h.mockExt.waitForConnection(8_000)
  await electronCall('chats.sync', { providerId: 'chatgpt' }).catch(() => {})

  await h.openNavView(page, 'chats')
  await page.locator(`[data-character-id="${chatgpt.id}"] .chats-character-open`).click()
  await expect(page.locator('.chats-header-provider-avatar')).toBeVisible({ timeout: 12_000 })

  // =========================================================================
  // CHECK 3: Native Provider Logos Only + ZERO Avatar/Character Switcher
  // =========================================================================
  await expect(page.locator('.chats-header-provider-avatar [data-provider-avatar="chatgpt"]')).toBeVisible()
  await expect(page.locator('.chats-header-provider-avatar [data-portrait]')).toHaveCount(0)
  await expect(page.locator(`[data-character-id="${chatgpt.id}"] [data-provider-avatar="chatgpt"]`)).toBeVisible()
  await expect(page.locator(`[data-character-id="${chatgpt.id}"] [data-portrait]`)).toHaveCount(0)
  await expect(page.locator(`[data-character-id="${gemini.id}"] [data-provider-avatar="gemini"]`)).toBeVisible()
  await expect(page.locator('[data-chats-empty-hero] [data-provider-avatar="chatgpt"]')).toBeVisible()
  await expect(page.getByRole('button', { name: /Change avatar|更换头像/i })).toHaveCount(0)

  // Clicking the header avatar must NOT open any "Choose character / 选择角色" modal
  await page.locator('.chats-header-provider-avatar').click()
  await expect(page.getByRole('dialog', { name: /Choose character|选择角色/i })).toHaveCount(0)

  // =========================================================================
  // CHECK 1: Clean Separation of Model Popover vs. Thinking Effort Popover
  // =========================================================================
  await page.getByRole('button', { name: /Choose model|选择模型/i }).click()
  const modelPopover = page.locator('#chats-focus-options')
  await expect(modelPopover).toBeVisible({ timeout: 12_000 })
  await expect(modelPopover.locator('.chats-model-list .chats-model-option')).toHaveCount(3, { timeout: 12_000 })

  // MUST have ZERO Thinking Effort and ZERO Available on this page inside Model popover!
  await expect(modelPopover).not.toContainText('Thinking Effort')
  await expect(modelPopover).not.toContainText('思考程度')
  await expect(modelPopover).not.toContainText('Available on this page')
  await expect(modelPopover).not.toContainText('网页实测可用能力')
  await expect(modelPopover.locator('.chats-effort-segmented')).toHaveCount(0)
  await expect(modelPopover.locator('[data-tool-id]')).toHaveCount(0)

  await page.screenshot({ path: path.join(SCREENSHOT_DIR, 'ux-01-model-only-popover-light.png') })

  // Now click the standalone Thinking Effort pill -> Model popover closes, Effort popover opens cleanly!
  const effortTrigger = page.locator('[data-chats-effort-trigger="true"]')
  await expect(effortTrigger).toBeVisible()
  await expect(effortTrigger).toContainText('Extra High')
  await effortTrigger.click()

  await expect(modelPopover).toHaveCount(0)
  const effortPopover = page.locator('#chats-effort-options')
  await expect(effortPopover).toBeVisible()
  const effortRows = effortPopover.locator('.chats-model-option')
  await expect.poll(() => effortRows.count()).toBeGreaterThanOrEqual(3)

  // Verify ZERO text truncation on EVERY effort label (including "Extra High") and on the Effort pill itself!
  const effortTruncation = await page.evaluate(() => {
    const issues = []
    const pillText = document.querySelector('.chats-effort-pill > span')
    if (pillText && pillText.scrollWidth > pillText.clientWidth + 1) {
      issues.push(`pill truncated: "${pillText.textContent}" (${pillText.scrollWidth} > ${pillText.clientWidth})`)
    }
    for (const el of document.querySelectorAll('#chats-effort-options .chats-model-option-copy strong')) {
      if (el.scrollWidth > el.clientWidth + 1) {
        issues.push(`effort row truncated: "${el.textContent}" (${el.scrollWidth} > ${el.clientWidth})`)
      }
    }
    return issues
  })
  assert.deepEqual(effortTruncation, [], `Thinking Effort labels must never truncate: ${effortTruncation.join('; ')}`)

  await page.screenshot({ path: path.join(SCREENSHOT_DIR, 'ux-02-effort-only-popover-light.png') })

  // Verify +N overflow tools button opens its own clean #chats-tools-options popover
  await page.keyboard.press('Escape')
  const toolsTrigger = page.locator('[data-chats-tools-trigger="true"]')
  if (await toolsTrigger.count()) {
    await toolsTrigger.click()
    await expect(page.locator('#chats-tools-options')).toBeVisible()
    await expect(page.locator('#chats-tools-options [data-tool-id="canvas"]')).toBeVisible()
    await page.keyboard.press('Escape')
  }

  // =========================================================================
  // CHECK 2A: Sidebar Prominent "Import" Pill -> Opens Unified Import Modal Directly
  // =========================================================================
  const sidebarImportBtn = page.locator('[data-chats-sidebar-tab="web"]')
  await expect(sidebarImportBtn).toBeVisible()
  await expect(sidebarImportBtn).toContainText(/Import|导入/)
  await sidebarImportBtn.click()
  const importDialogFromSidebar = page.locator('[data-chats-character-dialog="true"]')
  await expect(importDialogFromSidebar).toBeVisible()
  await expect(importDialogFromSidebar.locator('[data-chats-import-panel="true"]')).toBeVisible()
  await importDialogFromSidebar.locator('[data-import-provider="chatgpt"]').click()
  await expect(importDialogFromSidebar.locator('[data-chats-import-session="true"]')).toHaveCount(3, { timeout: 10_000 })
  await page.screenshot({ path: path.join(SCREENSHOT_DIR, 'ux-03-sidebar-import-tab-light.png') })
  await page.keyboard.press('Escape')
  await expect(importDialogFromSidebar).toHaveCount(0)

  // =========================================================================
  // CHECK 2B: "+ New" Modal -> Clean New Chat Tab (NO Choose Avatar!) + Import Existing Tab
  // =========================================================================
  await page.locator('[data-chats-new-character="true"]').click()
  const dialog = page.locator('[data-chats-character-dialog="true"]')
  await expect(dialog).toBeVisible()
  await expect(dialog.getByRole('button', { name: /Choose avatar|选择头像/i })).toHaveCount(0)
  await page.screenshot({ path: path.join(SCREENSHOT_DIR, 'ux-04-create-modal-clean-light.png') })

  // Switch to "Import Existing" tab inside the modal
  await dialog.locator('[data-chats-create-tab="import"]').click()
  await expect(dialog.locator('[data-chats-import-panel="true"]')).toBeVisible()
  await dialog.locator('[data-import-provider="chatgpt"]').click()
  await expect(dialog.locator('[data-chats-import-session="true"]')).toHaveCount(3, { timeout: 10_000 })
  await page.screenshot({ path: path.join(SCREENSHOT_DIR, 'ux-05-import-existing-modal-light.png') })

  // Select "分布式 Raft 共识协议设计复盘" and click Import!
  await dialog.locator('[data-chats-import-session="true"]').filter({ hasText: '分布式 Raft 共识协议设计复盘' }).click()
  await expect(dialog.locator('[data-chats-import-tray="true"]')).toBeVisible()
  await dialog.locator('[data-chats-import-submit="true"]').click()
  await expect(dialog).toHaveCount(0, { timeout: 12_000 })
  await expect(page.locator('.chats-stage-toolbar h2')).toContainText('分布式 Raft 共识协议设计复盘', { timeout: 12_000 })
  await expect(page.locator('.chats-focus-scroll')).toContainText('Election Restriction', { timeout: 10_000 })
  await expect(page.locator('.chats-focus-scroll')).toContainText('AppendEntries', { timeout: 10_000 })
  await expect(page.locator('.chats-header-provider-avatar [data-provider-avatar="chatgpt"]')).toBeVisible()

  // Test pasting a ChatGPT URL while Gemini provider is selected -> auto-detects ChatGPT & imports with custom name!
  await page.locator('[data-chats-new-character="true"]').click()
  await dialog.locator('[data-chats-create-tab="import"]').click()
  await dialog.locator('[data-import-provider="gemini"]').click()
  await dialog.locator('[data-chats-import-url="true"]').fill('https://chatgpt.com/c/conv-cuda-02')
  await expect(dialog.locator('[data-detected-provider="chatgpt"]')).toBeVisible()
  await dialog.locator('[data-chats-import-name="true"]').fill('CUDA Kernel 专家')
  await dialog.locator('[data-chats-import-submit="true"]').click()
  await expect(dialog).toHaveCount(0, { timeout: 12_000 })
  await expect(page.locator('.chats-stage-toolbar h2')).toContainText('CUDA Kernel 专家', { timeout: 12_000 })
  await expect(page.locator('.chats-focus-scroll')).toContainText('Online Softmax', { timeout: 10_000 })

  // =========================================================================
  // CHECK 4: Dark Theme Visual Parity + Chinese Language Check
  // =========================================================================
  await electronCall('settings.set', { language: 'zh-CN', shellTheme: 'dark' })
  await page.waitForTimeout(450)
  // Switch back to our chrome_extension ChatGPT chat so live models load cleanly from mockExt
  await page.locator(`[data-character-id="${chatgpt.id}"] .chats-character-open`).click()
  await page.waitForTimeout(300)
  await page.getByRole('button', { name: '选择模型' }).click()
  await expect(page.locator('#chats-focus-options')).toBeVisible({ timeout: 10_000 })
  await expect(page.locator('#chats-focus-options')).not.toContainText('思考程度')
  await page.screenshot({ path: path.join(SCREENSHOT_DIR, 'ux-06-model-popover-dark-zh.png') })

  await page.locator('[data-chats-effort-trigger="true"]').click()
  await expect(page.locator('#chats-effort-options')).toBeVisible()
  await page.screenshot({ path: path.join(SCREENSHOT_DIR, 'ux-07-effort-popover-dark-zh.png') })

  // Also capture the imported Raft conversation in Dark theme + ZH!
  await page.keyboard.press('Escape')
  await page.locator('.chats-character-item').filter({ hasText: '分布式 Raft' }).locator('.chats-character-open').click()
  await expect(page.locator('.chats-focus-scroll')).toContainText('Election Restriction', { timeout: 10_000 })
  await page.screenshot({ path: path.join(SCREENSHOT_DIR, 'ux-08-imported-chat-dark-zh.png') })

  await surface.assertHidden()
  console.log('PASS chats-ux-fixes-ui-test.mjs (all 3 UX fixes verified in hidden Electron + Light/Dark/EN/ZH screenshots)')
} finally {
  await h.teardown()
}
