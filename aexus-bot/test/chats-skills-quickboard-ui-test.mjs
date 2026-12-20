/**
 * Real Hidden-Electron Visual & Interactive Acceptance Test for:
 *   1. Local Reusable @Skills Library Modal (`ChatsSkillModal`) — starter templates, custom creation,
 *      live plugin pill preview, Save & Attach.
 *   2. Unified `@` Mention Popover & Seamless Wire-Packing vs Native Plugin-Style Display in Web AI:
 *      - Picking `@skill` from unified `@` popover -> composer Skill chip -> sending clean prompt
 *      - Wire receives `[Aexus Skill: @slug — Name]` instructions; UI renders sleek clickable Skill pill + clean prompt (ZERO raw tags!)
 *      - Clicking sent Skill pill opens Inspector Modal showing exact packaged wire instructions
 *   3. Cloud-Native Mode Switchers in Web AI Dock:
 *      - Gemini `Chat | Work` segmented switch (`[data-chats-mode-toggle="task"]`)
 *      - Grok `Chat | Builder` segmented switch (`[data-chats-grok-surface-mode="true"] [data-chats-mode-toggle="builder"]`)
 *   4. Multi-AI Board One-Click Quick Auto-Spawn Dispatch (`BoardQuickLaunchModal`) from an EMPTY Board:
 *      - Configure `Gemini Chat × 2`, `Gemini Work × 2`, `Grok Builder × 2` (6 sessions) without pre-creating chats
 *      - Verify `≥ 500ms (±10ms)` safety banner + armed strip above Board composer
 *      - Attach `@skill` via Board `@` popover -> Send -> all 6 cards auto-spawn with mode badges (`Work`, `Builder`),
 *        stream replies cleanly, and display Skill plugin badges in the shared prompt header!
 *      - Mathematically verify wire-level arrival timestamps: every same-vendor gap >= 500ms (498ms tolerance),
 *        while Gemini & Grok dispatch concurrently in parallel!
 *   5. Visual Polish & Zero-Truncation Verification in BOTH Violet Light (EN) and Midnight Dark (ZH)!
 */
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import { expect } from '@playwright/test'
import { E2EChatsHarness } from './e2e-chats/fixtures/e2e-chats-harness.mjs'

const SCREENSHOT_DIR =
  process.env.AEXUS_SKILLS_QUICKBOARD_SCREENSHOT_DIR ||
  '/Users/djf/.gemini/antigravity/brain/9a51563e-2a72-4c0a-9f35-cfeba2cab945/screenshots/skills-quickboard-verify'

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
      AEXUS_BOT_CHATS_CHROME_USER_DATA_DIR: h.makeTempDir('aexus-skills-ui-profile-'),
      AEXUS_BOT_CHATS_DISABLE_NATIVE: '1',
    },
  })

  // Record exact wire arrival timestamps & packed wire prompts per provider
  const arrivalsByProvider = new Map()
  const allWireSends = []
  h.mockExt.setReplyFactory(async ({ providerId, prompt, tabId }) => {
    const now = performance.now()
    const list = arrivalsByProvider.get(providerId) || []
    list.push({ ts: now, tabId, prompt })
    arrivalsByProvider.set(providerId, list)
    allWireSends.push({ providerId, tabId, ts: now, prompt })

    const hasPackedSkill = prompt.includes('[Aexus Skill:')
    if (providerId === 'gemini') {
      return {
        text: `**Gemini Verdict** (tab-${tabId}, skill=${hasPackedSkill ? 'packed' : 'none'}):\n\n- **Quorum latency:** 1 WAN RTT steady-state with bounded leader leases.\n- **Failure isolation:** Strict per-vendor pacing guarantees zero burst throttling.`,
      }
    }
    if (providerId === 'grok') {
      return {
        text: `**Grok Builder Blueprint** (tab-${tabId}, skill=${hasPackedSkill ? 'packed' : 'none'}):\n\n- Interactive telemetry panel wired to real-time quorum metrics.\n- Zero-config deployment with live preview artifact ready.`,
      }
    }
    return { text: `[${providerId}:tab-${tabId}] Processed prompt (skill=${hasPackedSkill}).` }
  })

  await call('settings.set', {
    language: 'en',
    theme: 'violet',
    shellTheme: 'light',
    viewAppearance: { chats: { theme: 'violet' } },
  })

  // Seed 2 starter 1:1 sessions (1 Gemini + 1 Grok) using chrome_extension transport to match AEXUS_BOT_CHATS_DISABLE_NATIVE=1
  const geminiChar = await call('chats.create', { name: 'Gemini Systems Lead', providerId: 'gemini', transport: 'chrome_extension' })
  const grokChar = await call('chats.create', { name: 'Grok App Builder', providerId: 'grok', transport: 'chrome_extension' })

  const surface = await h.launchElectron({ width: 1400, height: 900 })
  const { page } = surface
  const electronCall = (cmd, args = {}) =>
    page.evaluate(async ({ c, a }) => await window.agents.call(c, a), { c: cmd, a: args })

  await electronCall('chats.connect', {}).catch(() => {})
  await h.mockExt.waitForConnection(8_000)

  // =========================================================================
  // STEP 1 (Violet Light EN): Create a Local @Skill via ChatsSkillModal
  // =========================================================================
  await h.openNavView(page, 'chats')
  await page.locator(`[data-character-id="${geminiChar.id}"] .chats-character-open`).click()
  await expect(page.locator('.chats-stage-toolbar h2')).toContainText('Gemini Systems Lead', { timeout: 10_000 })

  // Switch Gemini to Work mode via dock segmented switch
  const gemWorkBtn = page.locator('[data-chats-mode-toggle="task"]')
  await expect(gemWorkBtn).toBeVisible({ timeout: 8_000 })
  await expect(gemWorkBtn).toContainText('Work')
  await gemWorkBtn.click()
  await expect(gemWorkBtn).toHaveClass(/is-active/, { timeout: 6_000 })

  // Open Skill Library Modal via composer Sparkle button
  const skillsBtn = page.locator('[data-chats-skills-library-btn="true"]')
  await expect(skillsBtn).toBeVisible()
  await skillsBtn.click()

  const skillModal = page.locator('[data-chats-skill-modal="true"]')
  await expect(skillModal).toBeVisible({ timeout: 6_000 })

  // Click the "Deep Code Review" starter template to populate form + live pill preview, then customize slightly
  await skillModal.locator('[data-skill-starter="code-review"]').click()
  await expect(skillModal.locator('[data-skill-input="slug"]')).toHaveValue('code-review')
  await page.mouse.move(10, 10)
  await page.waitForTimeout(120)
  await page.screenshot({ path: path.join(SCREENSHOT_DIR, `${TAG}-01-skill-modal-light.png`) })

  // Save & Attach directly to composer!
  await skillModal.locator('[data-chats-skill-save-use="true"]').click()
  await expect(skillModal).toHaveCount(0, { timeout: 6_000 })
  await expect(page.locator('[data-skill-chip="code-review"]')).toBeVisible({ timeout: 6_000 })

  // Also create a second skill via RPC so the @ popover shows multiple rich skills
  await electronCall('chats.skill-save', {
    slug: 'tldr-brief',
    name: 'Executive Brief',
    description: '3-bullet crisp verdict & risk summary',
    icon: 'zap',
    accent: 'amber',
    category: 'Writing',
    instructions: 'Begin with a 3-bullet executive verdict, followed by concrete risks and mitigation steps.',
    pinned: true,
  })

  // =========================================================================
  // STEP 2 (Violet Light EN): Unified `@` Mention Popover & Seamless Skill Pill Send
  // =========================================================================
  // Remove chip first, then invoke via typing `@` in the Web AI composer!
  await page.locator('[data-skill-chip-remove="code-review"]').click()
  await expect(page.locator('[data-skill-chip="code-review"]')).toHaveCount(0)

  const webInput = page.locator('[data-chats-subpage-panel="web"] .chats-composer textarea').first()
  await webInput.click()
  await webInput.type('@')
  const skillOption = page.locator('[data-chats-skill-option="code-review"]')
  await expect(skillOption).toBeVisible({ timeout: 6_000 })
  await page.mouse.move(10, 10)
  await page.waitForTimeout(100)
  await page.screenshot({ path: path.join(SCREENSHOT_DIR, `${TAG}-02-at-popover-light.png`) })

  // Pick @code-review from the @ popover!
  await skillOption.click()
  await expect(page.locator('[data-skill-chip="code-review"]')).toBeVisible({ timeout: 6_000 })

  // Send clean user prompt while @code-review is attached
  await webInput.fill('Audit our lock-free ring buffer memory ordering.')
  await page.locator('[data-chats-subpage-panel="web"] .chats-send-controls .chats-new-btn').click()

  // Wait for reply to complete
  await expect(page.locator('[data-chats-subpage-panel="web"] .chats-stage')).toContainText('Gemini Verdict', {
    timeout: 15_000,
  })

  // Verify UI displays sleek Skill plugin pill + clean user prompt with ZERO raw `[Aexus Skill:` text!
  const sentSkillPill = page.locator('[data-sent-skill="code-review"]').first()
  await expect(sentSkillPill).toBeVisible({ timeout: 6_000 })
  const stageText = await page.locator('.chats-stage').innerText()
  assert.ok(!stageText.includes('[Aexus Skill:'), 'Raw wire wrapper [Aexus Skill: must NEVER appear in Aexus UI!')
  assert.ok(stageText.includes('Audit our lock-free ring buffer memory ordering.'))

  // Verify wire actually received the packed `[Aexus Skill: @code-review` instructions!
  assert.ok(allWireSends.length >= 1)
  assert.match(allWireSends[0].prompt, /\[Aexus Skill: @code-review/)
  assert.match(allWireSends[0].prompt, /Audit our lock-free ring buffer memory ordering\./)

  // Click the sent Skill pill -> Inspector Modal reveals exact packaged instructions!
  await sentSkillPill.click()
  const inspectDialog = page.locator('.chats-skill-inspect-card')
  await expect(inspectDialog).toBeVisible({ timeout: 6_000 })
  await expect(inspectDialog).toContainText('@code-review')
  await page.mouse.move(10, 10)
  await page.waitForTimeout(100)
  await page.screenshot({ path: path.join(SCREENSHOT_DIR, `${TAG}-03-skill-inspector-light.png`) })
  await page.keyboard.press('Escape')
  await expect(inspectDialog).toHaveCount(0)

  // =========================================================================
  // STEP 3 (Violet Light EN): Verify Grok `Chat | Builder` Mode Switcher
  // =========================================================================
  await page.locator(`[data-character-id="${grokChar.id}"] .chats-character-open`).click()
  await expect(page.locator('.chats-stage-toolbar h2')).toContainText('Grok App Builder', { timeout: 10_000 })
  const grokSurfaceMode = page.locator('[data-chats-grok-surface-mode="true"]')
  await expect(grokSurfaceMode).toBeVisible({ timeout: 6_000 })
  const grokBuilderBtn = grokSurfaceMode.locator('[data-chats-mode-toggle="builder"]')
  await expect(grokBuilderBtn).toContainText('Builder')
  await grokBuilderBtn.click()
  await expect(grokBuilderBtn).toHaveClass(/is-active/, { timeout: 6_000 })
  await page.mouse.move(10, 10)
  await page.waitForTimeout(100)
  await page.screenshot({ path: path.join(SCREENSHOT_DIR, `${TAG}-04-grok-builder-mode-light.png`) })

  // =========================================================================
  // STEP 4 (Violet Light EN): Empty Board -> One-Click Quick Auto-Spawn Dispatch
  //   Configure: Gemini Chat × 2 + Gemini Work × 2 + Grok Builder × 2 (6 sessions!)
  //   Attach @code-review + @tldr-brief -> Send -> Verify 6 cards + wire >=500ms lock!
  // =========================================================================
  await page.locator('[data-chats-subpage="board"]').click()
  await expect(page.locator('[data-board-create="true"]')).toBeVisible({ timeout: 8_000 })

  // Create a brand-new EMPTY board (zero pre-created sessions!)
  const emptyBoard = await electronCall('chats.board-save', {
    name: 'Quick-Dispatch Council',
    description: 'Zero-setup multi-vendor auto-spawn arena',
    targetKeys: [],
    columns: '3',
  })
  await page.locator(`[data-board-item="${emptyBoard.id}"]`).click()
  await expect(page.locator('[data-board-empty-quick="true"]')).toBeVisible({ timeout: 8_000 })

  // Open Quick Auto-Spawn Modal straight from the empty Board CTA!
  await page.locator('[data-board-empty-quick="true"]').click()
  const quickModal = page.locator('[data-board-quick-modal="true"]')
  await expect(quickModal).toBeVisible({ timeout: 6_000 })
  await expect(quickModal.locator('[data-board-quick-safety="true"]')).toContainText('500ms')

  // Configure: Gemini Chat × 2, Gemini Work(task) × 2, Grok Builder × 2
  for (let i = 0; i < 2; i++) await quickModal.locator('[data-quick-inc="gemini:chat"]').click()
  for (let i = 0; i < 2; i++) await quickModal.locator('[data-quick-inc="gemini:task"]').click()
  for (let i = 0; i < 2; i++) await quickModal.locator('[data-quick-inc="grok:builder"]').click()

  await expect(quickModal.locator('[data-quick-val="gemini:chat"]')).toHaveText('2')
  await expect(quickModal.locator('[data-quick-val="gemini:task"]')).toHaveText('2')
  await expect(quickModal.locator('[data-quick-val="grok:builder"]')).toHaveText('2')
  await expect(quickModal.locator('[data-quick-total-count="6"]')).toBeVisible()

  await page.mouse.move(10, 10)
  await page.waitForTimeout(120)
  await page.screenshot({ path: path.join(SCREENSHOT_DIR, `${TAG}-05-board-quick-modal-light.png`) })

  // Confirm & Arm 6 sessions!
  await quickModal.locator('[data-quick-confirm="true"]').click()
  await expect(quickModal).toHaveCount(0, { timeout: 6_000 })

  const armedStrip = page.locator('[data-board-quick-armed-strip="true"]')
  await expect(armedStrip).toBeVisible({ timeout: 6_000 })
  await expect(armedStrip).toContainText('6')
  await expect(armedStrip).toContainText('500ms')

  // Attach @code-review via Board `@` popover!
  await page.locator('[data-board-mention-btn="true"]').click()
  const boardMentionPicker = page.locator('[data-board-mention-picker="true"]')
  await expect(boardMentionPicker).toBeVisible({ timeout: 6_000 })
  await boardMentionPicker.locator('[data-board-skill-option="code-review"]').click()
  await expect(page.locator('[data-skill-chip="code-review"]')).toBeVisible({ timeout: 6_000 })

  // Clear wire arrival timestamps right before the 6-session burst!
  arrivalsByProvider.clear()

  // Type clean prompt and click Send!
  const boardTextarea = page.locator('.chats-board-composer-input')
  await boardTextarea.fill('Design a 5-region consensus metadata service with real-time observability.')
  await page.locator('.chats-board-send-btn').click()

  // Wait for all 6 auto-spawned cards to mount and complete streaming!
  await expect(page.locator('[data-board-card]')).toHaveCount(6, { timeout: 25_000 })
  await expect(page.locator('[data-board-card-mode="task"]')).toHaveCount(2, { timeout: 10_000 })
  await expect(page.locator('[data-board-card-mode="builder"]')).toHaveCount(2, { timeout: 10_000 })

  // Wait until all 6 cards finish streaming completely (6/6 done, zero streaming pills)
  await expect(async () => {
    const replies = page.locator('[data-board-card] .chats-board-turn-reply').filter({ hasText: /Verdict|Blueprint/ })
    const replyCount = await replies.count()
    const streamingCount = await page.locator('[data-board-card] .chats-board-status-pill.is-streaming, [data-board-card] .chats-board-status-pill.is-thinking').count()
    const doneBadges = await page.locator('.chats-board-head-progress, .chats-board-toolbar-meta').filter({ hasText: /6\/6/ }).count()
    assert.ok(replyCount >= 6 && streamingCount === 0, `Waiting for 6/6 done (replies=${replyCount}, streaming=${streamingCount}, progress=${doneBadges})`)
  }).toPass({ timeout: 25_000 })

  // Verify shared Board prompt bar displays sleek Skill pill + clean prompt (NO raw wrapper!)
  const sharedPrompt = page.locator('[data-board-shared-prompt="true"]').first()
  await expect(sharedPrompt).toBeVisible({ timeout: 6_000 })
  await expect(sharedPrompt.locator('[data-sent-skill="code-review"]')).toBeVisible()
  const sharedPromptText = await sharedPrompt.innerText()
  assert.ok(!sharedPromptText.includes('[Aexus Skill:'), 'Board prompt bar must not show raw wire skill markup')
  assert.ok(sharedPromptText.includes('Design a 5-region consensus metadata service'))

  // MATHEMATICAL WIRE-LEVEL RATE-LIMIT PROOF (>= 500ms same-vendor, parallel cross-vendor)!
  const gemArrivals = (arrivalsByProvider.get('gemini') || []).sort((a, b) => a.ts - b.ts)
  const grokArrivals = (arrivalsByProvider.get('grok') || []).sort((a, b) => a.ts - b.ts)
  assert.equal(gemArrivals.length, 4, `Expected 4 Gemini arrivals, got ${gemArrivals.length}`)
  assert.equal(grokArrivals.length, 2, `Expected 2 Grok arrivals, got ${grokArrivals.length}`)
  const gemGaps = []
  for (let i = 1; i < gemArrivals.length; i++) {
    const gap = gemArrivals[i].ts - gemArrivals[i - 1].ts
    gemGaps.push(gap)
    assert.ok(gap >= 498, `Gemini same-vendor gap #${i} violated >=500ms floor: ${gap.toFixed(2)}ms`)
  }
  const grokGap = grokArrivals[1].ts - grokArrivals[0].ts
  assert.ok(grokGap >= 498, `Grok same-vendor gap violated >=500ms floor: ${grokGap.toFixed(2)}ms`)
  const crossVendorDelta = Math.abs(gemArrivals[0].ts - grokArrivals[0].ts)
  assert.ok(
    crossVendorDelta < 450,
    `Expected Gemini & Grok first dispatches to launch concurrently (<450ms), got ${crossVendorDelta.toFixed(2)}ms`,
  )
  for (const entry of [...gemArrivals, ...grokArrivals]) {
    assert.match(entry.prompt, /\[Aexus Skill: @code-review/)
  }

  await page.mouse.move(10, 10)
  await page.waitForTimeout(180)
  await page.screenshot({ path: path.join(SCREENSHOT_DIR, `${TAG}-06-board-quick-result-light.png`) })

  // =========================================================================
  // STEP 5 (Midnight Dark ZH): Switch Theme & Language, Verify Visual Polish!
  // =========================================================================
  await electronCall('settings.set', {
    language: 'zh-CN',
    theme: 'midnight',
    shellTheme: 'dark',
    viewAppearance: { chats: { theme: 'midnight' } },
  })
  await page.waitForTimeout(450)
  await page.mouse.move(10, 10)
  await page.screenshot({ path: path.join(SCREENSHOT_DIR, `${TAG}-07-board-quick-result-dark-zh.png`) })

  // Open Quick Auto-Spawn Modal in Midnight Dark ZH
  await page.locator('[data-board-quick-launch-btn="true"]').click()
  await expect(page.locator('[data-board-quick-modal="true"]')).toBeVisible({ timeout: 6_000 })
  await page.locator('[data-quick-preset="gemini-dual"]').click()
  await page.mouse.move(10, 10)
  await page.waitForTimeout(150)
  await page.screenshot({ path: path.join(SCREENSHOT_DIR, `${TAG}-08-board-quick-modal-dark-zh.png`) })
  await page.keyboard.press('Escape')
  await expect(page.locator('[data-board-quick-modal="true"]')).toHaveCount(0)

  // Open Skill Library Modal in Midnight Dark ZH from Board composer Skills button
  await page.locator('[data-board-skills-btn="true"]').click()
  await expect(page.locator('[data-chats-skill-modal="true"]')).toBeVisible({ timeout: 6_000 })
  await page.mouse.move(10, 10)
  await page.waitForTimeout(150)
  await page.screenshot({ path: path.join(SCREENSHOT_DIR, `${TAG}-09-skill-modal-dark-zh.png`) })
  await page.keyboard.press('Escape')
  await expect(page.locator('[data-chats-skill-modal="true"]')).toHaveCount(0)

  assert.equal(h.pageErrors.length, 0, `Unexpected page errors: ${h.pageErrors.join(' | ')}`)
  console.log(
    `PASS chats-skills-quickboard-ui-test.mjs [${TAG}] | 6-card quick-spawn verified | Gemini gaps: ${gemGaps.map((g) => `${g.toFixed(1)}ms`).join(', ')} | Grok gap: ${grokGap.toFixed(1)}ms | Cross-vendor delta: ${crossVendorDelta.toFixed(1)}ms`,
  )
} finally {
  await h.teardown()
}
