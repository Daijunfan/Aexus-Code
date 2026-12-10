import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import { expect } from '@playwright/test'
import { E2EChatsHarness } from './e2e-chats/fixtures/e2e-chats-harness.mjs'

const execFileAsync = promisify(execFile)
const ROOT = path.resolve(import.meta.dirname, '..')
const SHOT_DIR =
  process.env.AEXUS_BOT_TEST_ARTIFACTS ||
  '/Users/djf/.gemini/antigravity/brain/9a51563e-2a72-4c0a-9f35-cfeba2cab945/screenshots/categories-unified'
const TAG = process.env.AEXUS_BOT_TEST_APP ? 'installed' : 'dev'
await fs.mkdir(SHOT_DIR, { recursive: true })

const h = new E2EChatsHarness()
const call = async (cmd, args = {}) => {
  const res = await h.rpc(cmd, args)
  assert.ok(res.ok, `${cmd}: ${res.error}`)
  return res.data
}

const runCli = async (...args) => {
  const { stdout } = await execFileAsync(process.execPath, [path.join(ROOT, 'bin/aexus-bot'), ...args, '--json'], {
    cwd: ROOT,
    env: { ...h.core.env },
    timeout: 15_000,
  })
  const parsed = JSON.parse(stdout)
  assert.ok(parsed.ok, `CLI ${args.join(' ')} failed: ${parsed.error}`)
  return parsed.data
}

const checks = []
const pageErrors = []

try {
  await h.start({
    web: true,
    withExt: true,
    withBots: true,
    strictExt: true,
    envOverrides: {
      AEXUS_BOT_CHATS_CHROME_USER_DATA_DIR: h.makeTempDir('aexus-categories-profile-'),
      AEXUS_BOT_CHATS_DISABLE_NATIVE: '1',
    },
  })

  // 1. Seed Light theme & English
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

  // 2. Seed Web AI chats + 1 Web AI group
  const createWebChat = async (name, providerId) => {
    const res = await call('chats.create', { name, providerId, transport: 'chrome_extension' })
    return res.session ?? res
  }
  const gpt1 = await createWebChat('GPT Strategy', 'chatgpt')
  const gpt2 = await createWebChat('GPT Coding', 'chatgpt')
  const gem1 = await createWebChat('Gemini Notes', 'gemini')
  const claude1 = await createWebChat('Claude Essay', 'claude')
  const webGroupRes = await call('chats.group-save', {
    name: 'GPT Research Group',
    memberIds: [gpt1.id, gpt2.id],
  })
  const webGroup = webGroupRes.group ?? webGroupRes

  // 3. Seed Cloud Bots (Dot + Grok)
  const dotBot = await call('bot.connect', { provider: 'dots', nativeId: 'dot-one' })
  const dotGroup = dotBot?.group ?? dotBot
  const grokBot = await call('bot.connect', { provider: 'grok', nativeId: 'grok-one' })
  const grokGroup = grokBot?.group ?? grokBot
  assert.ok(dotGroup?.id && grokGroup?.id, 'Expected connected Dot and Grok Cloud Bots')

  // 4. Seed 2 Boards
  const boardA = await call('chats.board-save', {
    name: 'GPT Multi-Send',
    defaultSlots: [{ providerId: 'chatgpt', mode: 'chat', count: 3, model: 'gpt-5', effort: 'extra_high' }],
    columns: '2',
  })
  const boardB = await call('chats.board-save', {
    name: 'Gemini + Grok Lab',
    defaultSlots: [
      { providerId: 'gemini', mode: 'task', count: 1 },
      { providerId: 'grok', mode: 'chat', count: 1 },
    ],
    columns: 'auto',
  })

  // 5. Seed Bots (2 Employees + 1 Group)
  const emp1 = await h.core.create('Alice')
  const emp2 = await h.core.create('Bob')
  const botGroup = await call('chat.create', { name: 'Core Team', members: [emp1.id, emp2.id] })

  // 6. Verify Core & CLI unified category contracts
  const initialCats = await runCli('chats', 'category-list')
  assert.deepEqual(
    initialCats.unified.map((c) => c.id),
    ['type:web', 'type:dot-grok', 'type:board'],
    'Unified categories must start with editable built-in Web AI, Cloud Bots, and Board presets',
  )

  const cliSaved = await runCli(
    'chats',
    'category-save',
    '--name',
    'cli-temp',
    '--members',
    JSON.stringify([gpt1.id, gpt1.id, dotGroup.id, boardA.id]),
  )
  assert.deepEqual(
    cliSaved.category.members,
    [gpt1.id, dotGroup.id, boardA.id],
    'Unified category must mix Web AI + Cloud Bot + Board IDs cleanly and dedupe',
  )
  const dupRes = await h.rpc('chats.category-save', { scope: 'all', name: 'CLI-TEMP', members: [] })
  assert.equal(dupRes.ok, false, 'Duplicate case-insensitive category name must fail')
  const staleRes = await h.rpc('chats.category-save', {
    id: cliSaved.category.id,
    scope: 'all',
    name: 'cli-temp-2',
    expectedRevision: 99,
  })
  assert.equal(staleRes.ok, false, 'Stale revision must be rejected')
  const denyBuiltinDelete = await h.rpc('chats.category-delete', { id: 'type:board', scope: 'all' })
  assert.equal(denyBuiltinDelete.ok, false, 'Built-in category delete must be rejected')

  // Assign a Web AI chat into built-in Board category + custom category, then clean up!
  const assigned = await runCli(
    'chats',
    'category-assign',
    '--member-id',
    gpt2.id,
    '--member-kind',
    'web',
    '--category-ids',
    JSON.stringify(['type:web', 'type:board', cliSaved.category.id]),
  )
  assert.ok(assigned.unified.find((c) => c.id === 'type:board')?.members.includes(gpt2.id))
  // Restore type:board back to clean state
  await runCli(
    'chats',
    'category-assign',
    '--member-id',
    gpt2.id,
    '--member-kind',
    'web',
    '--category-ids',
    JSON.stringify(['type:web']),
  )
  await runCli('chats', 'category-delete', cliSaved.category.id)
  assert.deepEqual(
    (await runCli('chats', 'category-list')).unified.map((c) => c.id),
    ['type:web', 'type:dot-grok', 'type:board'],
  )
  checks.push('Core + CLI unified chats.category-{list,save,assign,delete} contract verified (cross-kind mixing, editable builtins, conflict checks)')

  // 7. Launch headless Web (2 tabs against headless Core) for single-row + live sync check!
  const webClient = await h.launchWeb({ width: 1320, height: 880 })
  const wPage = webClient.page
  const wPage2 = await webClient.openNewTab()
  wPage.on('pageerror', (err) => pageErrors.push(`web1: ${err.message}`))
  wPage2.on('pageerror', (err) => pageErrors.push(`web2: ${err.message}`))

  await wPage.evaluate(() => window.agents.call('view.select', { id: 'chats' }))
  await wPage2.evaluate(() => window.agents.call('view.select', { id: 'chats' }))
  await expect(wPage.locator('.chats-category-row[data-chats-category-scope="all"] [data-chats-category-add="true"]')).toBeVisible({ timeout: 12_000 })

  // Verify ZERO double-row .chats-mode-row!
  assert.equal(await wPage.locator('.chats-mode-row').count(), 0, 'Web: must have ZERO second category/mode row')
  assert.equal(await wPage.locator('.chats-category-row').count(), 1, 'Web: must have exactly ONE horizontal category bar')

  // Create a cross-kind category on Web tab 1 and verify Web tab 2 receives it live!
  await wPage.locator('.chats-category-row [data-chats-category-add="true"]').click()
  const wDialog = wPage.locator('.chats-category-workspace')
  await wDialog.locator('[name="chats-category-name"]').fill('web-live-sync')
  await wDialog.getByRole('checkbox', { name: 'Include GPT Multi-Send', exact: true }).check()
  await wDialog.getByRole('checkbox', { name: 'Include GPT Strategy', exact: true }).check()
  await wDialog.getByRole('button', { name: 'Create category', exact: true }).click()
  await expect(wDialog).toHaveCount(0)
  await expect(
    wPage2.locator('.chats-category-row .chats-category-pill', { hasText: 'web-live-sync' }).locator('small'),
  ).toHaveText('2', { timeout: 10_000 })
  await wPage.waitForTimeout(250)
  await wPage.screenshot({ path: path.join(SHOT_DIR, `${TAG}-05-web-unified-chats-light.png`) })
  // Delete via right-click on tab 1 -> tab 2 removes live
  await wPage.locator('.chats-category-row .chats-category-pill', { hasText: 'web-live-sync' }).click({ button: 'right' })
  await wPage.getByRole('menuitem', { name: 'Delete category', exact: true }).click()
  await expect(wPage2.locator('.chats-category-row .chats-category-pill', { hasText: 'web-live-sync' })).toHaveCount(0, { timeout: 10_000 })
  await webClient.browser.close()
  h.browser = null
  checks.push('Web UI: single horizontal category bar, cross-kind category mixing, and cross-tab live sync verified')

  // 8. Launch hidden Electron Desktop for full unified Chats + editable Bots verification!
  const desktop = await h.launchElectron({ width: 1320, height: 880 })
  const dPage = desktop.page
  dPage.on('pageerror', (err) => pageErrors.push(`desktop: ${err.message}`))
  const dCall = (cmd, args = {}) => dPage.evaluate(({ c, a }) => window.agents.call(c, a), { c: cmd, a: args })

  await dCall('view.select', { id: 'chats' })
  const rail = dPage.locator('.chats-category-row[data-chats-category-scope="all"]')
  await expect(rail).toBeVisible({ timeout: 12_000 })

  // Assert single row (NO .chats-mode-row, ONLY 1 .chats-category-row) and ZERO inline edit ('...') buttons inside pills
  assert.equal(await dPage.locator('.chats-mode-row').count(), 0, 'Desktop: must have ZERO .chats-mode-row')
  assert.equal(await dPage.locator('.chats-category-row').count(), 1, 'Desktop: must have exactly ONE .chats-category-row')
  assert.equal(await rail.locator('.chats-category-chip-more').count(), 0, 'Chats: must have ZERO inline ... edit buttons inside category pills')
  await rail.locator('[data-chats-subpage="web"]').click()
  await dPage.waitForTimeout(180)
  assert.equal(await rail.locator('.chats-category-chip button').count(), await rail.locator('.chats-category-chip').count(), 'Chats: each category chip must contain strictly 1 button (no inline edit trigger)')
  const webPad = await rail.locator('[data-chats-subpage="web"]').evaluate((el) => {
    const cs = getComputedStyle(el)
    return [parseFloat(cs.paddingLeft), parseFloat(cs.paddingRight)]
  })
  assert.ok(Math.abs(webPad[0] - webPad[1]) < 0.5, `Chats selected pill padding must be symmetrical, got ${webPad}`)

  // In "All", verify Web AI chats, Web AI group, Cloud Bots, AND Boards are ALL together in ONE unified sidebar!
  await rail.locator('.chats-category-all').click()
  await expect(dPage.locator('.chats-unified-list')).toContainText('GPT Multi-Send')
  await expect(dPage.locator('.chats-unified-list')).toContainText('GPT Strategy')
  await expect(dPage.locator('.chats-unified-list')).toContainText('GPT Research Group')
  await expect(dPage.locator('.chats-unified-list')).toContainText(dotGroup.name)
  await expect(dPage.locator('.chats-unified-list')).toContainText(grokGroup.name)

  // Create unified "gpt" category mixing Web AI chats + Web AI group + Dot Cloud Bot + GPT Multi-Send Board!
  const addBtn = rail.locator('[data-chats-category-add="true"]')
  await addBtn.click()
  const dialog = dPage.locator('.chats-category-workspace')
  await expect(dialog).toBeVisible()
  await dialog.locator('[name="chats-category-name"]').fill('gpt')
  await dialog.getByRole('checkbox', { name: 'Include GPT Multi-Send', exact: true }).check()
  await dialog.getByRole('checkbox', { name: 'Include GPT Strategy', exact: true }).check()
  await dialog.getByRole('checkbox', { name: 'Include GPT Research Group', exact: true }).check()
  await dialog.getByRole('checkbox', { name: `Include ${dotGroup.name}`, exact: true }).check()
  await dialog.getByRole('button', { name: 'Create category', exact: true }).click()
  await expect(dialog).toHaveCount(0)

  const gptPill = rail.locator('.chats-category-pill', { hasText: 'gpt' })
  await expect(gptPill).toHaveAttribute('data-selected', 'true')
  await expect(gptPill.locator('small')).toHaveText('4')
  assert.equal(await rail.locator('.chats-category-chip-more').count(), 0, 'Chats custom selected pill must have ZERO inline ... button')
  assert.equal(await rail.locator('.chats-category-chip button').count(), await rail.locator('.chats-category-chip').count(), 'Chats custom category chip must contain strictly 1 button')
  await dPage.waitForTimeout(200)
  await rail.screenshot({ path: path.join(SHOT_DIR, `${TAG}-07-chats-bar-closeup-gpt-light.png`) })
  await expect(dPage.locator('.chats-unified-list')).toContainText('GPT Multi-Send')
  await expect(dPage.locator('.chats-unified-list')).toContainText('GPT Strategy')
  await expect(dPage.locator('.chats-unified-list')).toContainText(dotGroup.name)
  await expect(dPage.locator('.chats-unified-list')).not.toContainText('Gemini Notes')
  await expect(dPage.locator('.chats-unified-list')).not.toContainText(grokGroup.name)

  // Click Board -> Cloud Bot -> Web AI chat ALL INSIDE "gpt", verifying category stays "gpt" while right stage switches!
  await dPage.locator(`[data-board-item="${boardA.id}"]`).click()
  await expect(dPage.locator('#chats-panel-board')).toBeVisible()
  await expect(gptPill).toHaveAttribute('data-selected', 'true')
  await dPage.waitForTimeout(250)
  await dPage.screenshot({ path: path.join(SHOT_DIR, `${TAG}-01-chats-unified-gpt-board-light.png`) })

  await dPage.locator(`.chats-unified-list [data-chat="${dotGroup.id}"]`).click()
  await expect(dPage.locator('#chats-panel-dot-grok')).toBeVisible()
  await expect(gptPill).toHaveAttribute('data-selected', 'true')

  await dPage.locator(`.chats-unified-list [data-character-id="${gpt1.id}"]`).click()
  await expect(dPage.locator('#chats-panel-web')).toBeVisible()
  await expect(gptPill).toHaveAttribute('data-selected', 'true')
  checks.push('Desktop Chats: unified "gpt" category mixes Board + Web AI + Web Group + Cloud Bot and switches stages without leaving category')

  // Create "gemini" and "grok" unified categories too
  await addBtn.click()
  await dialog.locator('[name="chats-category-name"]').fill('gemini')
  await dialog.getByRole('checkbox', { name: 'Include Gemini Notes', exact: true }).check()
  await dialog.getByRole('checkbox', { name: 'Include Gemini + Grok Lab', exact: true }).check()
  await dialog.getByRole('button', { name: 'Create category', exact: true }).click()
  await expect(dialog).toHaveCount(0)

  await addBtn.click()
  await dialog.locator('[name="chats-category-name"]').fill('grok')
  await dialog.getByRole('checkbox', { name: `Include ${grokGroup.name}`, exact: true }).check()
  await dialog.getByRole('checkbox', { name: 'Include Gemini + Grok Lab', exact: true }).check()
  await dialog.getByRole('button', { name: 'Create category', exact: true }).click()
  await expect(dialog).toHaveCount(0)

  // Verify built-in "Board" category is editable like any category: right-click "Board" -> Edit category -> add Claude Essay!
  const boardTab = rail.locator('[data-chats-subpage="board"]')
  await boardTab.click()
  await expect(dPage.locator(`[data-board-item="${boardA.id}"]`)).toBeVisible()
  await expect(dPage.locator(`[data-character-id="${claude1.id}"]`)).toHaveCount(0)
  await boardTab.click({ button: 'right' })
  await dPage.getByRole('menuitem', { name: 'Edit category', exact: true }).click()
  await expect(dialog).toBeVisible()
  await dialog.getByRole('checkbox', { name: 'Include Claude Essay', exact: true }).check()
  await dialog.getByRole('button', { name: 'Save category', exact: true }).click()
  await expect(dialog).toHaveCount(0)
  await expect(dPage.locator(`[data-character-id="${claude1.id}"]`)).toBeVisible()
  await dPage.waitForTimeout(250)
  await dPage.screenshot({ path: path.join(SHOT_DIR, `${TAG}-02-chats-board-category-edited-light.png`) })
  checks.push('Desktop Chats: built-in Board category is editable and can manually include a Web AI chat')

  // Verify right-clicking a Web AI chat row in the unified sidebar opens its native context menu -> Organize conversation!
  await dPage.locator(`[data-character-id="${claude1.id}"]`).click({ button: 'right' })
  await dPage.getByRole('menuitem', { name: 'Organize conversation', exact: true }).click()
  await expect(dialog).toBeVisible()
  await expect(dialog.getByRole('checkbox', { name: 'Board', exact: true })).toBeChecked()
  await dialog.getByRole('checkbox', { name: 'gpt', exact: true }).check()
  await dialog.getByRole('button', { name: 'Done', exact: true }).click()
  await expect(dialog).toHaveCount(0)
  await expect(gptPill.locator('small')).toHaveText('5')
  checks.push('Desktop Chats: right-clicking a Web AI row in unified sidebar opens context menu -> Organize conversation and updates gpt count')

  // Switch to Dark + ZH and capture unified Chats!
  await dCall('settings.set', {
    language: 'zh-CN',
    shellTheme: 'dark',
    theme: 'space',
    viewAppearance: { messages: { theme: 'space' }, news: { theme: 'space' }, chats: { theme: 'space' } },
  })
  await rail.locator('.chats-category-all').click()
  await dPage.waitForTimeout(350)
  await dPage.screenshot({ path: path.join(SHOT_DIR, `${TAG}-03-chats-unified-all-dark-zh.png`) })

  // --- BOTS (MessageView): Private & Groups are REAL editable categories! ---
  await dCall('settings.set', {
    language: 'en',
    shellTheme: 'light',
    theme: 'violet',
    viewAppearance: { messages: { theme: 'violet' }, news: { theme: 'violet' }, chats: { theme: 'violet' } },
  })
  await dCall('view.select', { id: 'messages' })
  await expect(dPage.locator('.message-category-bar')).toBeVisible({ timeout: 10_000 })

  // 1. Right-click Alice (Private 1:1 chat) -> Add to category -> verify Private & Groups are shown -> check Groups!
  const aliceRow = dPage.locator(`.message-contact-wrap[data-conversation-key="employee:${emp1.id}"]`)
  await expect(aliceRow).toBeVisible({ timeout: 10_000 })
  await aliceRow.click({ button: 'right' })
  await dPage.getByRole('menuitem', { name: 'Add to category', exact: true }).click()
  const membershipDialog = dPage.getByRole('dialog', { name: 'Add to category', exact: true })
  await expect(membershipDialog).toBeVisible()
  await expect(membershipDialog.getByRole('checkbox', { name: 'Private', exact: true })).toBeChecked()
  await expect(membershipDialog.getByRole('checkbox', { name: 'Groups', exact: true })).not.toBeChecked()
  await membershipDialog.getByRole('checkbox', { name: 'Groups', exact: true }).check()
  await dPage.waitForTimeout(200)
  await dPage.screenshot({ path: path.join(SHOT_DIR, `${TAG}-04-bots-add-private-to-groups-modal-light.png`) })
  await membershipDialog.getByRole('button', { name: 'Done', exact: true }).click()
  await expect(membershipDialog).toHaveCount(0)

  // Click Groups tab -> verify BOTH Core Team (group) AND Alice (private chat) are inside Groups!
  const botsBar = dPage.locator('.message-category-bar')
  const privateChip = botsBar.locator('[data-sort-key="type:private"] .message-category-select')
  await privateChip.click()
  await dPage.waitForTimeout(200)
  assert.equal(await botsBar.locator('.message-category-options').count(), 0, 'Bots: must have ZERO inline ... edit buttons inside category pills')
  assert.equal(await botsBar.locator('.message-category-chip button').count(), await botsBar.locator('.message-category-chip').count(), 'Bots: each category chip must contain strictly 1 button')
  const privPad = await privateChip.evaluate((el) => {
    const cs = getComputedStyle(el)
    return [parseFloat(cs.paddingLeft), parseFloat(cs.paddingRight)]
  })
  assert.ok(Math.abs(privPad[0] - privPad[1]) < 0.5, `Bots selected pill padding must be symmetrical, got ${privPad}`)
  await botsBar.screenshot({ path: path.join(SHOT_DIR, `${TAG}-08-bots-bar-closeup-private-light.png`) })

  // Create a custom Bots category to verify custom pills also have zero inline ... buttons and symmetrical padding
  await dPage.locator('#message-folder-add').click()
  const botCatDialog = dPage.getByRole('dialog', { name: 'Create category', exact: true })
  await botCatDialog.locator('[name="conversation-folder-name"]').fill('Research')
  await botCatDialog.getByRole('checkbox', { name: 'Include Alice', exact: true }).check()
  await botCatDialog.getByRole('button', { name: 'Create category', exact: true }).click()
  await expect(botCatDialog).toHaveCount(0)
  await dPage.waitForTimeout(200)
  assert.equal(await botsBar.locator('.message-category-options').count(), 0, 'Bots custom category must have ZERO inline ... button')
  assert.equal(await botsBar.locator('.message-category-chip button').count(), await botsBar.locator('.message-category-chip').count(), 'Bots custom chip must have strictly 1 button')
  await botsBar.screenshot({ path: path.join(SHOT_DIR, `${TAG}-09-bots-bar-closeup-custom-light.png`) })
  // Right-click custom category -> Delete category
  await botsBar.locator('.message-category-select', { hasText: 'Research' }).click({ button: 'right' })
  await dPage.getByRole('menuitem', { name: 'Delete category', exact: true }).click()
  await expect(botsBar.locator('.message-category-select', { hasText: 'Research' })).toHaveCount(0)

  const groupsChip = botsBar.locator('[data-sort-key="type:groups"] .message-category-select')
  await groupsChip.click()
  await dPage.waitForTimeout(180)
  assert.equal(await botsBar.locator('.message-category-options').count(), 0, 'Bots Groups selected pill must have ZERO inline ... button')
  await expect(dPage.locator(`.message-contacts [data-conversation-key="group:${botGroup.id}"]`)).toBeVisible()
  await expect(dPage.locator(`.message-contacts [data-conversation-key="employee:${emp1.id}"]`)).toBeVisible()
  await expect(dPage.locator(`.message-contacts [data-conversation-key="employee:${emp2.id}"]`)).toHaveCount(0)

  // Verify Core CLI messenger.directory({ folder: 'type:groups' }) ALSO includes Alice!
  const groupsDir = await call('messenger.directory', { folder: 'type:groups' })
  assert.ok(groupsDir.entries.some((e) => e.key === `employee:${emp1.id}`), 'Core messenger.directory(type:groups) must include manually added Private chat Alice')
  assert.ok(groupsDir.entries.some((e) => e.key === `group:${botGroup.id}`), 'Core messenger.directory(type:groups) must retain Core Team group')

  // 2. Right-click Groups category chip -> Edit category -> verify Private chats (Bob) appear and can be checked directly!
  await groupsChip.click({ button: 'right' })
  await dPage.getByRole('menuitem', { name: 'Edit category', exact: true }).click()
  const editGroupsDialog = dPage.getByRole('dialog', { name: 'Edit category', exact: true })
  await expect(editGroupsDialog).toBeVisible()
  await expect(editGroupsDialog.getByRole('checkbox', { name: 'Include Alice', exact: true })).toBeChecked()
  await expect(editGroupsDialog.getByRole('checkbox', { name: 'Include Bob', exact: true })).not.toBeChecked()
  await editGroupsDialog.getByRole('checkbox', { name: 'Include Bob', exact: true }).check()
  await editGroupsDialog.getByRole('button', { name: 'Save category', exact: true }).click()
  await expect(editGroupsDialog).toHaveCount(0)
  await expect(dPage.locator(`.message-contacts [data-conversation-key="employee:${emp2.id}"]`)).toBeVisible()

  await dCall('settings.set', {
    language: 'zh-CN',
    shellTheme: 'dark',
    theme: 'space',
    viewAppearance: { messages: { theme: 'space' }, news: { theme: 'space' }, chats: { theme: 'space' } },
  })
  await dPage.waitForTimeout(300)
  await dPage.screenshot({ path: path.join(SHOT_DIR, `${TAG}-06-bots-groups-with-privates-dark-zh.png`) })
  checks.push('Bots MessageView: Private & Groups are real editable categories — Private chats Alice & Bob added into Groups via both Add to category & Edit category, persisted in Core!')

  assert.deepEqual(pageErrors, [], `Unexpected page errors: ${pageErrors.join('; ')}`)
  console.log('\nALL UNIFIED CATEGORY CHECKS PASSED:')
  for (const c of checks) console.log('  PASS:', c)
} catch (error) {
  console.error('CATEGORY E2E FAILURE:', error)
  throw error
} finally {
  await h.teardown()
}
