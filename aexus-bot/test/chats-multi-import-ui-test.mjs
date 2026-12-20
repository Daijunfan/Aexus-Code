/**
 * Real Hidden-Electron UI Acceptance Test for Multi-Select & Cross-Provider Session Import:
 *   1. Multi-select within a single provider (click toggle, Shift+Click range, Select All / Deselect All)
 *   2. Cross-provider multi-select across 5 LLM vendors (ChatGPT + Gemini + Claude + Grok + DeepSeek):
 *      - Switching provider chips preserves selections from other providers
 *      - Per-provider selection count pills (`[data-import-provider-count]`) stay accurate
 *      - Cross-provider selection tray (`[data-chats-import-tray]`) displays vendor summary & removable chips
 *      - Removing a chip from the tray syncs row check state & provider badge count
 *      - Multi-URL paste auto-detects each URL's provider and `+ Add` queues them into the tray
 *      - Trailing-slash URL deduplication prevents duplicate queue entries
 *   3. Sequential batch import via authenticated Core RPC (`chats.remote-open`):
 *      - All 6 selected conversations across 5 vendors are imported with authentic provider avatars & history
 *      - Reopening Import marks imported rows as `Imported · Open` while remaining ones stay selectable
 *   4. Light (`violet`) + Dark theme & EN + ZH visual parity with zero text truncation
 */
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import { expect } from '@playwright/test'
import { E2EChatsHarness } from './e2e-chats/fixtures/e2e-chats-harness.mjs'

const SCREENSHOT_DIR =
  process.env.AEXUS_MULTI_IMPORT_SCREENSHOT_DIR ||
  '/Users/djf/.gemini/antigravity/brain/9a51563e-2a72-4c0a-9f35-cfeba2cab945/screenshots/multi-import-verify'

const TAG = process.env.AEXUS_BOT_TEST_APP ? 'installed' : 'dev'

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
      AEXUS_BOT_CHATS_CHROME_USER_DATA_DIR: h.makeTempDir('aexus-multi-import-profile-'),
      AEXUS_BOT_CHATS_DISABLE_NATIVE: '1',
    },
  })

  // Seed realistic conversations across 5 LLM providers
  h.mockExt.seedChromeConversations('chatgpt', [
    {
      id: 'gpt-raft-01',
      title: 'Distributed Raft Consensus Review',
      url: 'https://chatgpt.com/c/gpt-raft-01',
      active: false,
      history: [
        { role: 'user', text: 'Summarize Raft leader election safety invariants.' },
        { role: 'assistant', text: 'Raft enforces Election Restriction and monotonic terms so only up-to-date logs become leader.' },
      ],
    },
    {
      id: 'gpt-cuda-02',
      title: 'CUDA FlashAttention Kernel Tuning',
      url: 'https://chatgpt.com/c/gpt-cuda-02',
      active: false,
      history: [
        { role: 'user', text: 'How does FlashAttention avoid materializing the N×N matrix?' },
        { role: 'assistant', text: 'Tiled SRAM blocks with online softmax rescaling eliminate HBM round-trips.' },
      ],
    },
    {
      id: 'gpt-rust-03',
      title: 'Rust io_uring Zero-Copy Pipeline',
      url: 'https://chatgpt.com/c/gpt-rust-03',
      active: false,
      history: [
        { role: 'user', text: 'Compare io_uring submission rings against epoll.' },
        { role: 'assistant', text: 'Shared ring buffers batch syscalls and support registered fixed buffers.' },
      ],
    },
  ])

  h.mockExt.seedChromeConversations('gemini', [
    {
      id: 'gem-vision-01',
      title: 'Gemini Multimodal PDF Extraction',
      url: 'https://gemini.google.com/app/gem-vision-01',
      active: false,
      history: [
        { role: 'user', text: 'Extract the table of latency percentiles from this benchmark PDF.' },
        { role: 'assistant', text: 'Parsed P50=14ms, P95=38ms, P99=71ms across all 5 regions.' },
      ],
    },
    {
      id: 'gem-sql-02',
      title: 'SQLite FTS5 Hybrid Ranking Plan',
      url: 'https://gemini.google.com/app/gem-sql-02',
      active: false,
      history: [
        { role: 'user', text: 'Combine BM25 with recency decay in SQLite.' },
        { role: 'assistant', text: 'Weight bm25() with exponential time decay inside a CTE for sub-5ms queries.' },
      ],
    },
    {
      id: 'gem-ux-03',
      title: 'macOS Tahoe Squircle Icon Geometry',
      url: 'https://gemini.google.com/app/gem-ux-03',
      active: false,
      history: [
        { role: 'user', text: 'What canvas bounds avoid the macOS compatibility frame?' },
        { role: 'assistant', text: 'Use an 896×896 continuous squircle centered inside a 1024×1024 canvas.' },
      ],
    },
  ])

  h.mockExt.seedChromeConversations('claude', [
    {
      id: 'cla-sec-01',
      title: 'Claude Capability-Based Auth Audit',
      url: 'https://claude.ai/chat/cla-sec-01',
      active: false,
      history: [
        { role: 'user', text: 'Review token scoping for local RPC boundaries.' },
        { role: 'assistant', text: 'Enforce least-privilege per-domain scopes and reject ambient directory trust.' },
      ],
    },
    {
      id: 'cla-ts-02',
      title: 'TypeScript Strict Discriminated Unions',
      url: 'https://claude.ai/chat/cla-ts-02',
      active: false,
      history: [
        { role: 'user', text: 'Model streaming turn states without impossible combinations.' },
        { role: 'assistant', text: 'Split idle, streaming, and failed into mutually exclusive tagged variants.' },
      ],
    },
  ])

  h.mockExt.seedChromeConversations('grok', [
    {
      id: 'grok-x-01',
      title: 'Grok Real-Time X Signal Monitor',
      url: 'https://grok.com/c/grok-x-01',
      active: false,
      history: [
        { role: 'user', text: 'Track official engineering release announcements this morning.' },
        { role: 'assistant', text: 'Found 3 verified release threads with latency benchmarks.' },
      ],
    },
  ])

  h.mockExt.seedChromeConversations('deepseek', [
    {
      id: 'ds-moe-01',
      title: 'DeepSeek MoE Auxiliary-Free Balancing',
      url: 'https://chat.deepseek.com/a/chat/s/ds-moe-01',
      active: false,
      history: [
        { role: 'user', text: 'Explain dynamic bias updates for expert load balancing.' },
        { role: 'assistant', text: 'Per-expert bias shifts routing scores without perturbing language modeling gradients.' },
      ],
    },
  ])

  await call('settings.set', { language: 'en', theme: 'violet', shellTheme: 'light', viewAppearance: { chats: { theme: 'violet' } } })
  const initialChat = await call('chats.create', {
    name: 'ChatGPT',
    providerId: 'chatgpt',
    transport: 'chrome_extension',
  })

  const surface = await h.launchElectron({ width: 1380, height: 880 })
  const { page } = surface
  const electronCall = (cmd, args = {}) =>
    page.evaluate(async ({ c, a }) => await window.agents.call(c, a), { c: cmd, a: args })

  await electronCall('chats.connect', {}).catch(() => {})
  await h.mockExt.waitForConnection(8_000)
  await h.openNavView(page, 'chats')
  await page.locator(`[data-character-id="${initialChat.id}"] .chats-character-open`).click()
  await expect(page.locator('.chats-header-provider-avatar')).toBeVisible({ timeout: 12_000 })

  // =========================================================================
  // STEP 1: Open Import Modal & Verify Cross-Provider Multi-Select (Light / Violet)
  // =========================================================================
  await page.locator('[data-chats-sidebar-tab="web"]').click()
  const dialog = page.locator('[data-chats-character-dialog="true"]')
  await expect(dialog).toBeVisible()
  await expect(dialog.locator('[data-chats-import-panel="true"]')).toBeVisible()

  await dialog.locator('[data-import-provider="chatgpt"]').click()
  await expect(dialog.locator('[data-chats-import-session="true"][data-import-provider-row="chatgpt"]')).toHaveCount(3, { timeout: 20_000 })

  // Check zero truncation on toolbar hint & provider chips
  const lightTruncation = await page.evaluate(() => {
    const issues = []
    const hint = document.querySelector('.chats-import-list-hint')
    if (hint && hint.scrollWidth > hint.clientWidth + 1) {
      issues.push(`hint truncated: "${hint.textContent}" (${hint.scrollWidth} > ${hint.clientWidth})`)
    }
    for (const chip of document.querySelectorAll('.chats-import-provider-chip > span')) {
      if (chip.scrollWidth > chip.clientWidth + 1) {
        issues.push(`provider chip truncated: "${chip.textContent}"`)
      }
    }
    return issues
  })
  assert.deepEqual(lightTruncation, [], `Light EN truncation: ${lightTruncation.join('; ')}`)

  // Click row 0, then Shift+Click row 2 to select all 3 ChatGPT rows -> then uncheck row 2 to keep 2!
  const rows = dialog.locator('[data-chats-import-session="true"]')
  await rows.nth(0).click()
  await rows.nth(2).click({ modifiers: ['Shift'] })
  await expect(dialog.locator('[data-import-provider="chatgpt"]')).toHaveAttribute('data-import-provider-count', '3')
  await rows.nth(2).click()
  await expect(dialog.locator('[data-import-provider="chatgpt"]')).toHaveAttribute('data-import-provider-count', '2')

  // Switch to Gemini -> ChatGPT badge MUST persist!
  await dialog.locator('[data-import-provider="gemini"]').click()
  await expect(dialog.locator('[data-chats-import-session="true"][data-import-provider-row="gemini"]')).toHaveCount(3, { timeout: 20_000 })
  await expect(dialog.locator('[data-import-provider="chatgpt"]')).toHaveAttribute('data-import-provider-count', '2')
  await expect(dialog.locator('[data-chats-import-tray="true"]')).toBeVisible()

  // Click "Select all (3)" on Gemini -> ChatGPT=2, Gemini=3, total=5
  await dialog.locator('[data-chats-import-select-all="true"]').click()
  await expect(dialog.locator('[data-import-provider="gemini"]')).toHaveAttribute('data-import-provider-count', '3')
  await expect(dialog.locator('[data-chats-import-submit="true"]')).toContainText('Import 5 Conversations (2 providers)')

  // Remove 2 Gemini chips via tray `×` buttons -> leaves 1 Gemini + 2 ChatGPT
  await dialog.locator('[data-chats-import-chip-provider="gemini"]').last().locator('.chats-import-tray-chip-remove').click()
  await dialog.locator('[data-chats-import-chip-provider="gemini"]').last().locator('.chats-import-tray-chip-remove').click()
  await expect(dialog.locator('[data-import-provider="gemini"]')).toHaveAttribute('data-import-provider-count', '1')
  // Verify Gemini row 1 & 2 unchecked in sync
  await expect(dialog.locator('[data-chats-import-session="true"][data-selected="true"]')).toHaveCount(1)

  // Switch to Claude -> pick 1 session
  await dialog.locator('[data-import-provider="claude"]').click()
  await expect(dialog.locator('[data-chats-import-session="true"][data-import-provider-row="claude"]')).toHaveCount(2, { timeout: 20_000 })
  await dialog.locator('[data-chats-import-session="true"]').first().click()
  await expect(dialog.locator('[data-import-provider="claude"]')).toHaveAttribute('data-import-provider-count', '1')
  await expect(dialog.locator('[data-chats-import-submit="true"]')).toContainText('Import 4 Conversations (3 providers)')

  // Paste TWO cross-provider URLs (Grok + DeepSeek) + a duplicate ChatGPT URL with trailing slash to test deduping!
  await dialog
    .locator('[data-chats-import-url="true"]')
    .fill('https://grok.com/c/grok-x-01/ https://chat.deepseek.com/a/chat/s/ds-moe-01 https://chatgpt.com/c/gpt-raft-01/')
  await expect(dialog.locator('[data-detected-url-count="3"]')).toBeVisible()
  await dialog.locator('[data-chats-import-add-url="true"]').click()

  // Trailing-slash ChatGPT URL must be deduped against already-selected gpt-raft-01!
  // Total = 2 ChatGPT + 1 Gemini + 1 Claude + 1 Grok + 1 DeepSeek = 6 conversations across 5 providers!
  await expect(dialog.locator('[data-import-provider="chatgpt"]')).toHaveAttribute('data-import-provider-count', '2')
  await expect(dialog.locator('[data-import-provider="gemini"]')).toHaveAttribute('data-import-provider-count', '1')
  await expect(dialog.locator('[data-import-provider="claude"]')).toHaveAttribute('data-import-provider-count', '1')
  await expect(dialog.locator('[data-import-provider="grok"]')).toHaveAttribute('data-import-provider-count', '1')
  await expect(dialog.locator('[data-import-provider="deepseek"]')).toHaveAttribute('data-import-provider-count', '1')
  await expect(dialog.locator('[data-chats-import-tray="true"]')).toContainText('6 selected')
  await expect(dialog.locator('[data-chats-import-submit="true"]')).toContainText('Import 6 Conversations (5 providers)')

  // Move mouse to neutral corner before screenshot so no stray chip hover appears
  await page.mouse.move(10, 10)
  await page.waitForTimeout(120)
  await page.screenshot({ path: path.join(SCREENSHOT_DIR, `${TAG}-01-cross-provider-selected-light.png`) })

  // =========================================================================
  // STEP 2: Execute Batch Import across All 5 LLM Providers!
  // =========================================================================
  await dialog.locator('[data-chats-import-submit="true"]').click()
  await expect(dialog).toHaveCount(0, { timeout: 25_000 })

  // Verify the first imported ChatGPT conversation opened automatically with full history
  await expect(page.locator('.chats-stage-toolbar h2')).toContainText('Distributed Raft Consensus Review', { timeout: 12_000 })
  await expect(page.locator('.chats-focus-scroll')).toContainText('Election Restriction', { timeout: 10_000 })

  // Verify ALL 6 newly imported conversations (across 5 providers) exist in the sidebar!
  const expectedImportedTitles = [
    { title: 'Distributed Raft Consensus Review', provider: 'chatgpt', snippet: 'Election Restriction' },
    { title: 'CUDA FlashAttention Kernel Tuning', provider: 'chatgpt', snippet: 'online softmax' },
    { title: 'Gemini Multimodal PDF Extraction', provider: 'gemini', snippet: 'P99=71ms' },
    { title: 'Claude Capability-Based Auth Audit', provider: 'claude', snippet: 'least-privilege' },
    { title: 'Grok Real-Time X Signal Monitor', provider: 'grok', snippet: 'verified release threads' },
    { title: 'DeepSeek MoE Auxiliary-Free Balancing', provider: 'deepseek', snippet: 'Per-expert bias' },
  ]
  for (const item of expectedImportedTitles) {
    const row = page.locator('[data-character-id]').filter({ hasText: item.title })
    await expect(row).toHaveCount(1, { timeout: 10_000 })
    await expect(row.locator(`[data-provider-avatar="${item.provider}"]`)).toBeVisible()
  }

  // Click into the imported Claude conversation and verify its full imported transcript & avatar!
  await page.locator('[data-character-id]').filter({ hasText: 'Claude Capability-Based Auth Audit' }).locator('.chats-character-open').click()
  await expect(page.locator('.chats-stage-toolbar h2')).toContainText('Claude Capability-Based Auth Audit', { timeout: 8_000 })
  await expect(page.locator('.chats-focus-scroll')).toContainText('least-privilege', { timeout: 8_000 })
  await expect(page.locator('.chats-header-provider-avatar [data-provider-avatar="claude"]')).toBeVisible()

  await page.screenshot({ path: path.join(SCREENSHOT_DIR, `${TAG}-02-after-batch-import-light.png`) })

  // =========================================================================
  // STEP 3: Switch to Dark Theme + Chinese (`zh-CN`), Reopen Import Modal
  //         Verify already-imported rows show "已导入 · 打开" & select remaining across 3 providers!
  // =========================================================================
  await electronCall('settings.set', { language: 'zh-CN', theme: 'midnight', shellTheme: 'dark', viewAppearance: { chats: { theme: 'midnight' } } })
  await page.waitForTimeout(450)

  await page.locator('[data-chats-sidebar-tab="web"]').click()
  await expect(dialog).toBeVisible()
  await dialog.locator('[data-import-provider="chatgpt"]').click()
  await expect(dialog.locator('[data-chats-import-session="true"][data-import-provider-row="chatgpt"]')).toHaveCount(3, { timeout: 20_000 })
  // 2 already imported, 1 still unimported!
  await expect(dialog.locator('[data-chats-import-session="true"][data-remote-imported="true"]')).toHaveCount(2)
  await expect(dialog.locator('[data-chats-import-select-all="true"]')).toContainText('全选当前 (1)')

  // Verify ZERO truncation in Chinese Dark mode
  const darkZhTruncation = await page.evaluate(() => {
    const issues = []
    const hint = document.querySelector('.chats-import-list-hint')
    if (hint && hint.scrollWidth > hint.clientWidth + 1) {
      issues.push(`zh hint truncated: "${hint.textContent}" (${hint.scrollWidth} > ${hint.clientWidth})`)
    }
    return issues
  })
  assert.deepEqual(darkZhTruncation, [], `Dark ZH truncation: ${darkZhTruncation.join('; ')}`)

  // Select the remaining 1 ChatGPT + 2 Gemini + 1 Claude = 4 sessions across 3 providers
  await dialog.locator('[data-chats-import-session="true"]:not([data-remote-imported="true"])').click()
  await dialog.locator('[data-import-provider="gemini"]').click()
  await expect(dialog.locator('[data-chats-import-session="true"][data-import-provider-row="gemini"]')).toHaveCount(3, { timeout: 20_000 })
  await expect(dialog.locator('[data-chats-import-session="true"][data-remote-imported="true"]')).toHaveCount(1)
  await dialog.locator('[data-chats-import-select-all="true"]').click()

  await dialog.locator('[data-import-provider="claude"]').click()
  await expect(dialog.locator('[data-chats-import-session="true"][data-import-provider-row="claude"]')).toHaveCount(2, { timeout: 20_000 })
  await expect(dialog.locator('[data-chats-import-session="true"][data-remote-imported="true"]')).toHaveCount(1)
  await dialog.locator('[data-chats-import-session="true"]:not([data-remote-imported="true"])').click()

  await expect(dialog.locator('[data-chats-import-tray="true"]')).toContainText('已选 4 个会话（跨 3 个平台')
  await expect(dialog.locator('[data-chats-import-submit="true"]')).toContainText('导入 4 个会话（3 个平台）')

  await page.mouse.move(10, 10)
  await page.waitForTimeout(120)
  await page.screenshot({ path: path.join(SCREENSHOT_DIR, `${TAG}-03-cross-provider-dark-zh.png`) })

  // Execute the 2nd cross-provider batch import in Chinese Dark mode!
  await dialog.locator('[data-chats-import-submit="true"]').click()
  await expect(dialog).toHaveCount(0, { timeout: 25_000 })
  await expect(page.locator('[data-character-id]').filter({ hasText: 'Rust io_uring Zero-Copy Pipeline' })).toHaveCount(1, { timeout: 10_000 })
  await expect(page.locator('[data-character-id]').filter({ hasText: 'SQLite FTS5 Hybrid Ranking Plan' })).toHaveCount(1, { timeout: 10_000 })
  await expect(page.locator('[data-character-id]').filter({ hasText: 'TypeScript Strict Discriminated Unions' })).toHaveCount(1, { timeout: 10_000 })

  await page.screenshot({ path: path.join(SCREENSHOT_DIR, `${TAG}-04-after-batch-import-dark-zh.png`) })

  assert.equal(h.pageErrors.length, 0, `Unexpected page errors: ${h.pageErrors.join(' | ')}`)
  console.log(`PASS chats-multi-import-ui-test.mjs [${TAG}] (6+4 cross-provider batch imports across 5 LLM vendors verified in Light/Dark & EN/ZH)`)
} finally {
  await h.teardown()
}
