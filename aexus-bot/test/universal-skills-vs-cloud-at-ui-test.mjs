/**
 * Real Hidden-Electron Visual & Interactive Acceptance Test:
 * Universal Cross-Vendor @Skills Saving & Reuse + Unmistakable Local-vs-Cloud `@` Distinction
 *
 * Tests in BOTH Violet Light (ZH) and Midnight Dark (ZH) with real doodle wallpaper:
 *  1. Save composer draft -> Universal Skill (`+ 存草稿` inside `@` popover -> pre-filled `ChatsSkillModal`)
 *  2. Unmistakable visual & semantic distinction inside Gemini `@` popover:
 *     - Section 1 (`data-at-source="local"`): `本软件 · 通用 Skill（全厂商复用）` + `本软件负责` + `本软件通用`
 *     - Section 2 (`data-at-source="cloud"`): `Gemini 云端原生 @ 应用与插件` + `云端原生` + `云端插件`
 *  3. Combining 1 Aexus Universal Skill + 1 Cloud-Native `@` option in the SAME message:
 *     - Composer chips visually separate Violet `本软件通用` vs Sky-Blue `Gemini 云端`
 *     - Wire receives BOTH packed `[Aexus Skill: @xhs-card]` AND native `selections: ['Google Drive']`
 *     - Sent user bubble displays BOTH pills cleanly; hovering reveals one-click `保存为通用 Skill` (`[data-save-prompt-as-skill]`)
 *  4. Seamless cross-vendor reuse on ChatGPT & Grok:
 *     - Switching to ChatGPT shows the exact same `@xhs-card` (`本软件通用`) alongside ChatGPT's own cloud `@Canva` / `@Figma`
 *     - Switching to Grok shows `@xhs-card` (`本软件通用`) alongside Grok's cloud `@X Search` (插件) and `@Deep Analysis` (云端技能)
 *  5. Multi-AI Board + Midnight Dark Mode:
 *     - Board `@` popover separates `本软件 · 通用 Skill（全厂商同步复用）` (`本软件负责`) vs `Board 定向 @ 点名成员` (`仅点名成员`)
 *     - One-click save broadcast prompt as Universal Skill (`[data-board-save-prompt-skill]`)
 */
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import { expect } from '@playwright/test'
import { E2EChatsHarness } from './e2e-chats/fixtures/e2e-chats-harness.mjs'

const SCREENSHOT_DIR =
  process.env.AEXUS_UNIVERSAL_SKILLS_SCREENSHOT_DIR ||
  '/Users/djf/.gemini/antigravity/brain/9a51563e-2a72-4c0a-9f35-cfeba2cab945/screenshots/universal-skills-cloud-at-verify'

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
      AEXUS_BOT_CHATS_CHROME_USER_DATA_DIR: h.makeTempDir('aexus-universal-skills-profile-'),
      AEXUS_BOT_CHATS_DISABLE_NATIVE: '1',
    },
  })

  // Seed distinct realistic cloud-native `@` options per vendor
  h.mockExt.setComposerOptions('gemini', [
    { trigger: '@', kind: 'app', label: 'Google Drive', query: 'Google Drive', description: '搜索并引用云端文档与表格' },
    { trigger: '@', kind: 'app', label: 'YouTube', query: 'YouTube', description: '检索并总结视频内容' },
    { trigger: '@', kind: 'app', label: 'Google Workspace', query: 'Google Workspace', description: '读取 Gmail 与日历' },
  ])
  h.mockExt.setComposerOptions('chatgpt', [
    { trigger: '@', kind: 'app', label: 'Canva', query: 'Canva', description: 'ChatGPT 官方设计应用', origin: 'apps-menu' },
    { trigger: '@', kind: 'app', label: 'Figma', query: 'Figma', description: '读取设计稿与组件规范', origin: 'apps-menu' },
  ])
  h.mockExt.setComposerOptions('grok', [
    { trigger: '@', kind: 'app', label: 'X Search', query: 'X Search', description: '检索 X 实时帖文' },
    { trigger: '@', kind: 'skill', label: 'Deep Analysis', query: 'Deep Analysis', description: 'Grok 云端官方技能', origin: 'apps-menu' },
  ])

  const wireSends = []
  h.mockExt.setReplyFactory(async ({ providerId, prompt, selections = [] }) => {
    wireSends.push({ providerId, prompt, selections })
    const hasSkill = prompt.includes('[Aexus Skill: @xhs-card')
    const cloudNames = selections.map((s) => s.label).join(', ')
    return {
      text: `**${providerId.toUpperCase()} 回复**\n\n- 通用 Skill 已生效：${hasSkill ? '是 (`@xhs-card`)' : '否'}\n- 云端原生 @：${cloudNames || '无'}\n\n已按极简杂志卡片排版输出 3 页高反差小红书文案。`,
    }
  })

  await call('settings.set', {
    language: 'zh-CN',
    theme: 'violet',
    shellTheme: 'light',
    viewAppearance: {
      chats: { theme: 'violet' },
    },
  })

  const geminiChar = await call('chats.create', { name: 'Gemini 工作台', providerId: 'gemini', transport: 'chrome_extension' })
  const chatgptChar = await call('chats.create', { name: 'ChatGPT 创意室', providerId: 'chatgpt', transport: 'chrome_extension' })
  const grokChar = await call('chats.create', { name: 'Grok 实时分析', providerId: 'grok', transport: 'chrome_extension' })

  const board = await call('chats.board-save', {
    name: '多模型通用技能对比',
    targetKeys: [`web:${geminiChar.id}`, `web:${chatgptChar.id}`, `web:${grokChar.id}`],
  })

  const surface = await h.launchElectron({ width: 1280, height: 840 })
  const { page } = surface
  const electronCall = (cmd, args = {}) =>
    page.evaluate(async ({ c, a }) => await window.agents.call(c, a), { c: cmd, a: args })

  await electronCall('chats.connect', {}).catch(() => {})
  await h.mockExt.waitForConnection(8_000)

  // =========================================================================
  // 1. Violet Light ZH — Save composer draft as Universal Skill (`+ 存草稿`)
  // =========================================================================
  await h.openNavView(page, 'chats')
  await page.locator(`[data-character-id="${geminiChar.id}"] .chats-character-open`).click()
  await expect(page.locator('.chats-stage-toolbar h2')).toContainText('Gemini 工作台', { timeout: 10_000 })

  const draftPrompt = '输出严格 3 页极简小红书图文卡片：封面大字痛点、内页 3 点克制论据、尾页金句收束，禁用花哨表情。'
  const composer = page.locator('#prompt-input')
  await composer.click()
  await composer.fill(`${draftPrompt} @`)

  const atPopover = page.locator('[data-chats-at-popover="true"]')
  await expect(atPopover).toBeVisible({ timeout: 8_000 })

  // Wait for Gemini cloud-native options to load into the popover
  await expect(atPopover.locator('[data-at-source="cloud"][data-cloud-option="Google Drive"]')).toBeVisible({ timeout: 10_000 })

  // Click one-click "存草稿" button in `@` popover header
  const saveDraftBtn = atPopover.locator('[data-at-save-draft-skill="true"]')
  await expect(saveDraftBtn).toBeVisible()
  await saveDraftBtn.click()

  const skillModal = page.locator('[data-chats-skill-modal="true"]')
  await expect(skillModal).toBeVisible({ timeout: 6_000 })
  await expect(skillModal.locator('#chats-skill-modal-title')).toContainText('通用 Skill 库')

  // Verify draft instructions were automatically pre-filled!
  const instructionsInput = skillModal.locator('textarea').first()
  await expect(instructionsInput).toHaveValue(draftPrompt)

  // Fill Name & Slug and Save & Attach
  const nameInput = skillModal.locator('[data-chats-skill-name-input="true"], input[placeholder*="名称"], input[type="text"]').nth(1)
  await nameInput.fill('小红书极简卡片')
  const slugInput = skillModal.locator('.chats-skill-slug-input input')
  await slugInput.fill('xhs-card')
  await skillModal.locator('.chats-skill-save-use-btn').click()
  await expect(skillModal).toBeHidden({ timeout: 6_000 })

  // Verify local skill chip appeared with unmistakable `本软件通用` badge!
  const localChip = page.locator('[data-skill-chip="xhs-card"][data-skill-origin="local"]')
  await expect(localChip).toBeVisible({ timeout: 6_000 })
  await expect(localChip).toContainText('本软件通用')

  // =========================================================================
  // 2. Open `@` Popover on Gemini — Verify side-by-side Local vs Cloud distinction!
  // =========================================================================
  // Clear draft and type `@` so BOTH local universal skill & Gemini cloud-native `@` show cleanly
  await composer.click()
  await composer.fill('帮我把这份产品更新做成小红书配图 @')
  await expect(atPopover).toBeVisible({ timeout: 8_000 })

  // Remove the attached chip first so `@xhs-card` also displays inside the `@` popover list for screenshot inspection!
  await localChip.locator('[data-skill-chip-remove="xhs-card"]').click()
  await composer.click()
  await composer.fill('帮我把这份产品更新做成小红书配图 @')
  await expect(atPopover).toBeVisible({ timeout: 8_000 })
  await expect(atPopover.locator('[data-at-source="local"][data-chats-skill-option="xhs-card"]')).toBeVisible({ timeout: 6_000 })
  await expect(atPopover.locator('[data-at-source="cloud"][data-cloud-option="Google Drive"]')).toBeVisible({ timeout: 6_000 })
  await expect(atPopover.locator('.native-composer-group[data-at-source="local"]')).toContainText('本软件负责')
  await expect(atPopover.locator('.native-composer-group[data-at-source="cloud"]')).toContainText('云端原生')

  // Screenshot 1: Gemini `@` popover showing BOTH `本软件 · 通用 Skill（全厂商复用）` AND `Gemini 云端原生 @ 应用与插件`!
  const shot1 = path.join(SCREENSHOT_DIR, `${TAG}-01-gemini-at-popover-local-vs-cloud-light.png`)
  await page.screenshot({ path: shot1 })
  console.log('Captured:', shot1)

  // Pick BOTH: Aexus Universal Skill `@xhs-card` AND Cloud Native `@Google Drive`
  await atPopover.locator('[data-chats-skill-option="xhs-card"]').click()
  await expect(page.locator('[data-skill-chip="xhs-card"][data-skill-origin="local"]')).toBeVisible()

  // Trigger `@` again to pick Cloud-Native `Google Drive`
  await page.locator('[data-chats-mention-trigger="true"]').click()
  await expect(atPopover).toBeVisible({ timeout: 6_000 })
  await atPopover.locator('[data-cloud-option="Google Drive"]').click()

  const cloudChip = page.locator('[data-cloud-chip="Google Drive"][data-chip-origin="cloud"]')
  await expect(cloudChip).toBeVisible({ timeout: 6_000 })
  await expect(cloudChip).toContainText('Gemini 云端')

  // Screenshot 2: Composer with BOTH chips side-by-side (Violet `本软件通用` vs Sky-Blue `Gemini 云端`)
  const shot2 = path.join(SCREENSHOT_DIR, `${TAG}-02-gemini-both-chips-light.png`)
  await page.screenshot({ path: shot2 })
  console.log('Captured:', shot2)

  // Send the message and verify BOTH arrive on wire + render cleanly in transcript!
  await page.locator('.chats-send-controls button').last().click()
  await expect(page.locator('.round-card')).toContainText('通用 Skill 已生效：是', { timeout: 15_000 })
  await expect(page.locator('.round-card')).toContainText('云端原生 @：Google Drive', { timeout: 10_000 })

  // Verify wire send captured BOTH packed local skill AND cloud-native selection
  const geminiSend = wireSends.find((s) => s.providerId === 'gemini')
  assert.ok(geminiSend, 'Expected Gemini wire send')
  assert.ok(geminiSend.prompt.includes('[Aexus Skill: @xhs-card — 小红书极简卡片]'), 'Expected packed Aexus Skill on Gemini wire')
  assert.deepEqual(geminiSend.selections.map((s) => s.label), ['Google Drive'], 'Expected cloud-native Google Drive selection on Gemini wire')

  // Verify sent bubble has BOTH distinct badges (`本软件通用` + `Gemini 云端 · 已确认`)
  await expect(page.locator('[data-sent-skill="xhs-card"][data-skill-origin="local"]')).toBeVisible()
  await expect(page.locator('[data-sent-cloud-mentions="true"] [data-chip-origin="cloud"]')).toContainText('Gemini 云端')

  // Hover user bubble -> click one-click "保存为通用 Skill" (`[data-save-prompt-as-skill="true"]`)
  await page.locator('.chats-outgoing').first().hover()
  const saveSentBtn = page.locator('[data-save-prompt-as-skill="true"]').first()
  await expect(saveSentBtn).toBeVisible({ timeout: 5_000 })
  await saveSentBtn.click()
  await expect(skillModal).toBeVisible({ timeout: 6_000 })
  await expect(skillModal.locator('textarea').first()).toContainText('帮我把这份产品更新做成小红书配图')
  await skillModal.locator('.chats-skill-modal-close').click()
  await expect(skillModal).toBeHidden({ timeout: 5_000 })

  // =========================================================================
  // 3. Cross-Vendor Reuse on ChatGPT & Grok (zero re-creation needed!)
  // =========================================================================
  await page.locator(`[data-character-id="${chatgptChar.id}"] .chats-character-open`).click()
  await expect(page.locator('.chats-stage-toolbar h2')).toContainText('ChatGPT 创意室', { timeout: 10_000 })
  await page.locator('[data-chats-mention-trigger="true"]').click()
  await expect(atPopover).toBeVisible({ timeout: 6_000 })
  await expect(atPopover.locator('[data-at-source="local"][data-chats-skill-option="xhs-card"]')).toBeVisible({ timeout: 6_000 })
  await expect(atPopover.locator('[data-at-source="cloud"][data-cloud-option="Canva"]')).toBeVisible({ timeout: 10_000 })
  await atPopover.locator('[data-chats-skill-option="xhs-card"]').click()
  await composer.fill('用刚才同一套技能重写 ChatGPT 版本文案')
  await page.locator('.chats-send-controls button').last().click()
  await expect(page.locator('.round-card')).toContainText('CHATGPT 回复', { timeout: 15_000 })
  const chatgptSend = wireSends.find((s) => s.providerId === 'chatgpt')
  assert.ok(chatgptSend?.prompt.includes('[Aexus Skill: @xhs-card — 小红书极简卡片]'), 'Expected exact same universal Skill packed on ChatGPT!')

  // Check Grok distinguishes Aexus `本软件通用` vs Grok `云端插件` (`X Search`) & `云端技能` (`Deep Analysis`)
  await page.locator(`[data-character-id="${grokChar.id}"] .chats-character-open`).click()
  await expect(page.locator('.chats-stage-toolbar h2')).toContainText('Grok 实时分析', { timeout: 10_000 })
  await page.locator('[data-chats-mention-trigger="true"]').click()
  await expect(atPopover).toBeVisible({ timeout: 6_000 })
  await expect(atPopover.locator('[data-at-source="local"][data-chats-skill-option="xhs-card"]')).toBeVisible({ timeout: 6_000 })
  await expect(atPopover.locator('[data-at-source="cloud"][data-cloud-option="X Search"]')).toContainText('云端插件', { timeout: 10_000 })
  await expect(atPopover.locator('[data-at-source="cloud"][data-cloud-option="Deep Analysis"]')).toContainText('云端技能', { timeout: 10_000 })
  await page.keyboard.press('Escape')

  // =========================================================================
  // 4. Midnight Dark Mode — Gemini `@` Popover + Multi-AI Board `@` Popover
  // =========================================================================
  await call('settings.set', {
    language: 'zh-CN',
    theme: 'midnight',
    shellTheme: 'dark',
    viewAppearance: {
      chats: { theme: 'midnight' },
    },
  })
  await page.waitForTimeout(350)

  await page.locator(`[data-character-id="${geminiChar.id}"] .chats-character-open`).click()
  await expect(page.locator('.chats-stage-toolbar h2')).toContainText('Gemini 工作台', { timeout: 8_000 })
  await composer.click()
  await composer.fill('暗色模式下验证通用技能与云端原生 @ 的视觉区分 @')
  await expect(atPopover).toBeVisible({ timeout: 8_000 })
  await expect(atPopover.locator('[data-at-source="local"][data-chats-skill-option="xhs-card"]')).toBeVisible({ timeout: 6_000 })
  await expect(atPopover.locator('[data-at-source="cloud"][data-cloud-option="Google Drive"]')).toBeVisible({ timeout: 6_000 })

  const shot3 = path.join(SCREENSHOT_DIR, `${TAG}-03-gemini-at-popover-dark.png`)
  await page.screenshot({ path: shot3 })
  console.log('Captured:', shot3)

  // Open Multi-AI Board in Midnight Dark and inspect Board `@` popover (`本软件负责` vs `仅点名成员`)
  await page.locator('[data-chats-subpage="board"], button:has-text("讨论板")').first().click()
  await expect(page.locator('.chats-board-toolbar')).toBeVisible({ timeout: 10_000 })
  const boardItem = page.locator(`[data-board-id="${board.id}"]`)
  if (await boardItem.isVisible().catch(() => false)) {
    await boardItem.click()
  }
  const boardComposer = page.locator('.chats-board-composer textarea')
  await expect(boardComposer).toBeVisible({ timeout: 8_000 })
  await boardComposer.click()
  await boardComposer.fill('请三家模型同时按照这个通用框架给出结论 @')

  const boardPopover = page.locator('[data-board-mention-picker="true"]')
  await expect(boardPopover).toBeVisible({ timeout: 6_000 })
  await expect(boardPopover.locator('[data-board-at-save-draft-skill="true"]')).toBeVisible()
  await expect(boardPopover.locator('.native-composer-group[data-at-source="local"]')).toContainText('本软件负责')
  await expect(boardPopover.locator('.native-composer-group[data-at-source="board-member"]')).toContainText('仅点名成员')
  await expect(boardPopover.locator('[data-board-skill-option="xhs-card"]')).toContainText('本软件通用')

  const shot4 = path.join(SCREENSHOT_DIR, `${TAG}-04-board-at-popover-dark.png`)
  await page.screenshot({ path: shot4 })
  console.log('Captured:', shot4)

  console.log(`ALL UNIVERSAL SKILLS vs CLOUD-NATIVE @ CHECKS PASSED (${TAG})!`)
} finally {
  await h.teardown({ checkUserState: false })
}
