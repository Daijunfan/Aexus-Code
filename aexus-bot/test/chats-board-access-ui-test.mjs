/**
 * Real Hidden-Electron UI + CLI Acceptance Test for:
 *   1. Secretary CLI (`chats.remote-open-batch`, `chats.board-save`, `chats.board-send`) live-syncing into Desktop UI!
 *   2. Web AI 1:1 Employee Access Modal (`[data-chats-access-trigger]` -> `chats.access`):
 *      - Granting an employee 1:1 access updates badge & saves atomically
 *      - Does NOT grant access to any Multi-AI Board containing that session!
 *   3. Multi-AI Board Employee Access Modal (`[data-board-access-trigger]` -> `chats.board-access`):
 *      - Completely independent from 1:1 Web AI session grants & private employees
 *      - Granting `Read` & `Read & Send` updates Board badge & persists cleanly
 *      - Verified visually in BOTH Light (`violet` EN) and Midnight Dark (`zh-CN`) themes!
 */
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import { expect } from '@playwright/test'
import { E2EChatsHarness } from './e2e-chats/fixtures/e2e-chats-harness.mjs'

const SCREENSHOT_DIR =
  process.env.AEXUS_BOARD_ACCESS_SCREENSHOT_DIR ||
  '/Users/djf/.gemini/antigravity/brain/9a51563e-2a72-4c0a-9f35-cfeba2cab945/screenshots/board-access-verify'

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
      AEXUS_BOT_CHATS_CHROME_USER_DATA_DIR: h.makeTempDir('aexus-board-access-profile-'),
      AEXUS_BOT_CHATS_DISABLE_NATIVE: '1',
    },
  })

  // Seed multi-provider conversations so Secretary can batch-import across ChatGPT + Claude via CLI!
  h.mockExt.seedChromeConversations('chatgpt', [
    {
      id: 'sec-gpt-01',
      title: 'ChatGPT Systems Architect',
      url: 'https://chatgpt.com/c/sec-gpt-01',
      active: false,
      history: [
        { role: 'user', text: 'Summarize WAL durability tradeoffs.' },
        { role: 'assistant', text: 'Group commit amortizes fsync cost across concurrent writers.' },
      ],
    },
  ])
  h.mockExt.seedChromeConversations('claude', [
    {
      id: 'sec-cla-01',
      title: 'Claude Security Reviewer',
      url: 'https://claude.ai/chat/sec-cla-01',
      active: false,
      history: [
        { role: 'user', text: 'Audit capability separation between 1:1 chats and boards.' },
        { role: 'assistant', text: 'Keep per-session ACLs and per-board ACLs strictly disjoint.' },
      ],
    },
  ])

  await call('settings.set', {
    language: 'en',
    theme: 'violet',
    shellTheme: 'light',
    viewAppearance: { chats: { theme: 'violet' } },
  })

  // Create Secretary + 3 regular employees (ChatOnly, BoardAnalyst, BoardOperator)
  const secretary = await h.core.create('Secretary', 'secretary')
  const empChatOnly = await h.core.create('Alice · ChatOnly')
  const empBoardReader = await h.core.create('Bob · BoardReader', 'manager')
  const empBoardSender = await h.core.create('Carol · BoardSender')
  const [secToken, chatOnlyToken, boardReaderToken, boardSenderToken] = await Promise.all(
    [secretary, empChatOnly, empBoardReader, empBoardSender].map((c) => h.core.token(c.id)),
  )

  const surface = await h.launchElectron({ width: 1380, height: 880 })
  const { page } = surface
  const electronCall = (cmd, args = {}) =>
    page.evaluate(async ({ c, a }) => await window.agents.call(c, a), { c: cmd, a: args })

  await electronCall('chats.connect', {}).catch(() => {})
  await h.mockExt.waitForConnection(8_000)

  // 1. Secretary imports 2 conversations across 2 LLM providers in ONE single CLI batch call!
  const batchRes = await h.core.call(
    secToken,
    'chats',
    'remote-open-batch',
    '--urls',
    JSON.stringify(['https://chatgpt.com/c/sec-gpt-01', 'https://claude.ai/chat/sec-cla-01']),
  )
  assert.equal(batchRes.ok, true)
  assert.equal(batchRes.imported.length, 2)
  const gptChar = batchRes.imported.find((item) => item.providerId === 'chatgpt').character
  const claudeChar = batchRes.imported.find((item) => item.providerId === 'claude').character

  // 2. Secretary creates a Multi-AI Board containing BOTH sessions & broadcasts via CLI!
  const board = await h.core.call(
    secToken,
    'chats',
    'board-save',
    '--name',
    'Systems Architecture Council',
    '--description',
    'Cross-vendor consensus board',
    '--targets',
    JSON.stringify([`web:${gptChar.id}`, `web:${claudeChar.id}`]),
    '--columns',
    '2',
  )
  assert.equal(board.name, 'Systems Architecture Council')

  const boardSend = await h.core.call(
    secToken,
    'chats',
    'board-send',
    board.id,
    '--prompt',
    'Compare Raft vs Paxos write latency',
  )
  assert.equal(boardSend.turn.results[`web:${gptChar.id}`].status, 'done')
  assert.equal(boardSend.turn.results[`web:${claudeChar.id}`].status, 'done')

  // =========================================================================
  // STEP 1 (UI Light / Violet): Grant 1:1 Web AI Access to Alice via Web AI Header Modal
  // =========================================================================
  await h.openNavView(page, 'chats')
  await page.locator(`[data-character-id="${gptChar.id}"] .chats-character-open`).click()
  await expect(page.locator('.chats-stage-toolbar h2')).toContainText('ChatGPT Systems Architect', { timeout: 10_000 })

  const chatAccessBtn = page.locator('[data-chats-access-trigger="true"]')
  await expect(chatAccessBtn).toBeVisible()
  await chatAccessBtn.click()

  const chatDialog = page.locator('[data-chats-access-dialog="chat"]')
  await expect(chatDialog).toBeVisible()
  await expect(chatDialog).toContainText('Secretary')
  await expect(chatDialog).toContainText('does NOT grant access to any Multi-AI Board')

  // Grant Alice "Read & Send" on this 1:1 session
  await chatDialog
    .locator(`[data-access-employee-id="${empChatOnly.id}"] [data-access-level="send"]`)
    .click()
  await chatDialog.locator('[data-chats-access-save="true"]').click()
  await expect(chatDialog).toContainText('Access saved', { timeout: 8_000 })
  await page.mouse.move(10, 10)
  await page.waitForTimeout(120)
  await page.screenshot({ path: path.join(SCREENSHOT_DIR, `${TAG}-01-chat-access-modal-light.png`) })
  await page.keyboard.press('Escape')
  await expect(chatDialog).toHaveCount(0)
  await expect(chatAccessBtn.locator('.chats-access-trigger-badge')).toHaveText('1')

  // Also grant Alice 1:1 access on Claude so Alice has 1:1 access to EVERY member of the Board!
  const claudeAcl = await h.core.call(secToken, 'chats', 'access', claudeChar.id)
  await h.core.call(
    secToken,
    'chats',
    'access',
    claudeChar.id,
    '--grants',
    JSON.stringify([{ employeeId: empChatOnly.id, level: 'send' }]),
    '--expected-revision',
    String(claudeAcl.revision),
  )

  // =========================================================================
  // STEP 2 (UI Light / Violet): Switch to Board tab -> Verify Secretary's CLI Board & replies rendered live!
  //         Open Board Employee Access Modal -> Verify Alice is STILL "None", grant Bob (Read) + Carol (Send)!
  // =========================================================================
  await page.locator('[data-chats-subpage="board"]').click()
  await expect(page.locator('.chats-board-toolbar-title')).toContainText('Systems Architecture Council', { timeout: 12_000 })
  await expect(page.locator('.chats-board-stage')).toContainText('Compare Raft vs Paxos write latency', { timeout: 10_000 })

  const boardAccessBtn = page.locator('[data-board-access-trigger="true"]')
  await expect(boardAccessBtn).toBeVisible()
  await boardAccessBtn.click()

  const boardDialog = page.locator('[data-chats-access-dialog="board"]')
  await expect(boardDialog).toBeVisible()
  await expect(boardDialog).toContainText('strictly isolated')
  // Alice MUST still be None on the Board despite having 1:1 access on ALL member chats!
  await expect(
    boardDialog.locator(`[data-access-employee-id="${empChatOnly.id}"] [data-access-level="none"]`),
  ).toHaveAttribute('aria-checked', 'true')

  // Grant Bob "Read" and Carol "Read & Send" on this Board
  await boardDialog
    .locator(`[data-access-employee-id="${empBoardReader.id}"] [data-access-level="read"]`)
    .click()
  await boardDialog
    .locator(`[data-access-employee-id="${empBoardSender.id}"] [data-access-level="send"]`)
    .click()
  await boardDialog.locator('[data-chats-access-save="true"]').click()
  await expect(boardDialog).toContainText('Access saved', { timeout: 8_000 })
  await page.mouse.move(10, 10)
  await page.waitForTimeout(120)
  await page.screenshot({ path: path.join(SCREENSHOT_DIR, `${TAG}-02-board-access-modal-light.png`) })
  await page.keyboard.press('Escape')
  await expect(boardDialog).toHaveCount(0)
  await expect(boardAccessBtn.locator('.chats-access-trigger-badge')).toHaveText('2')

  // Verify live CLI isolation right against the running Electron Core!
  // Alice (1:1 grants on BOTH members) -> DENIED on Board!
  assert.deepEqual(await h.core.call(chatOnlyToken, 'chats', 'board-list'), { boards: [] })
  const aliceBoardDenied = await h.core.request(chatOnlyToken, 'chats.board-get', { id: board.id })
  assert.equal(aliceBoardDenied.ok, false)
  // Bob (Board Read) -> CAN read Board, DENIED sending to Board
  assert.equal((await h.core.call(boardReaderToken, 'chats', 'board-get', board.id)).id, board.id)
  const bobSendDenied = await h.core.request(boardReaderToken, 'chats.board-request', {
    id: board.id,
    prompt: 'Blocked',
    clientRequestId: 'bob-deny',
  })
  assert.equal(bobSendDenied.ok, false)
  // Carol (Board Send) -> CAN send to Board, DENIED on individual 1:1 member chats AND private employee Alice!
  assert.deepEqual(await h.core.call(boardSenderToken, 'chats', 'list'), { characters: [], bots: [] })
  const carolGptDenied = await h.core.request(boardSenderToken, 'chats.get', { id: gptChar.id })
  assert.equal(carolGptDenied.ok, false)
  const carolDmDenied = await h.core.request(boardSenderToken, 'direct.history', { employee: empChatOnly.id })
  assert.equal(carolDmDenied.ok, false)

  // =========================================================================
  // STEP 3 (UI Midnight Dark + ZH): Verify Board Access Modal & Badge in Dark Chinese Theme!
  // =========================================================================
  await electronCall('settings.set', {
    language: 'zh-CN',
    theme: 'midnight',
    shellTheme: 'dark',
    viewAppearance: { chats: { theme: 'midnight' } },
  })
  await page.waitForTimeout(450)
  await expect(boardAccessBtn).toContainText('授权')
  await expect(boardAccessBtn.locator('.chats-access-trigger-badge')).toHaveText('2')
  await boardAccessBtn.click()
  await expect(boardDialog).toBeVisible()
  await expect(boardDialog).toContainText('Board 独立员工授权')
  await expect(boardDialog).toContainText('已授权 2 名员工')
  await page.mouse.move(10, 10)
  await page.waitForTimeout(120)
  await page.screenshot({ path: path.join(SCREENSHOT_DIR, `${TAG}-03-board-access-modal-dark-zh.png`) })

  assert.equal(h.pageErrors.length, 0, `Unexpected page errors: ${h.pageErrors.join(' | ')}`)
  console.log(`PASS chats-board-access-ui-test.mjs [${TAG}] (Secretary batch import + CLI Board live UI sync + independent 1:1 & Board Access modals verified in Violet Light & Midnight Dark)`)
} finally {
  await h.teardown()
}
