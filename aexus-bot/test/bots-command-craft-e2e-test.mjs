// Comprehensive deterministic E2E verification for Bots View Multi-Agent Command Craft:
//   Part A (Core + Real bin/agents CLI + Permissions):
//     1. Group Work vs Awareness delivery modes
//     2. Failed delivery detection + security boundary (Employee rejected on chat.reassign)
//     3. Validation boundaries (same member, non-member rejected explicitly)
//     4. Secretary / User `chat.reassign` via real `bin/agents` CLI -> records audit fields & dispatches Work turn with [Handoff note]
//   Part B (Real Hidden-Window Electron Desktop UI E2E via Playwright + 6 Visual Screenshots):
//     1. Upgraded Group Top Live Situation Bar (`GroupLiveSituationBar`) during live running tool
//     2. Click Agent avatar capsule -> Right-Side Lightweight Live Tool Peek Drawer (`AgentLivePeekDrawer`) + Quick Steer
//     3. Colored Role Delivery Receipt Capsules (Work vs Awareness) + inline failed Reassign picker (and Retry when retryable)
//     4. Group Quick Filter Bar (`Filter messages`) + Multi-Agent Playbook Templates (`Brainstorm @All`)
//     5. One-click `Save to Mission` from Group message actions -> verified in Mission Today note via `notebook.call`
//     6. Private Chat Header `Live tools` Peek Drawer toggle
// Uses temporary AEXUS_BOT_HOME, hidden Electron window, and deterministic fixture engine (0 billed calls).
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { _electron as electron, expect } from '@playwright/test'
import { desktopExecutable } from './fixtures/desktop-app.mjs'
import { fixtureCore } from './fixtures/headless-core.mjs'

const root = path.resolve(import.meta.dirname, '..')
const require = createRequire(import.meta.url)
const fixtureCodex = path.join(root, 'test', 'fixtures', 'bots-craft-codex.cjs')
const outDir = path.join(root, 'test-output', 'bots-command-craft-e2e')
fs.mkdirSync(outDir, { recursive: true })

let f, app, page
const pageErrors = []

try {
  const packaged = process.env.AEXUS_BOT_TEST_APP
  f = await fixtureCore({
    CODEX_BIN: fixtureCodex,
    ...(packaged ? { AEXUS_BOT_BUILTIN_PLUGINS: path.join(packaged, 'Contents/Resources/plugins') } : {}),
  })

  const secretary = await f.create('Secretary', 'secretary')
  const alpha = await f.create('Alpha', 'employee')
  const beta = await f.create('Beta', 'employee')
  const gamma = await f.create('Gamma', 'employee')
  const secTok = await f.token(secretary.id)
  const gammaTok = await f.token(gamma.id)

  const rpc = async (cmd, args = {}, token = null) => {
    const res = await f.request(token, cmd, args)
    assert.ok(res.ok, `${cmd} failed: ${res.error}`)
    return res.data
  }
  const controlFile = (id, suffix) => path.join(f.control, id + suffix)
  const getMsg = async (groupId, msgId) => {
    const hist = await rpc('chat.history', { id: groupId, limit: 100 })
    return hist.messages.find((m) => m.id === msgId)
  }

  // Enable auto-post for visible group replies on completed work turns
  fs.writeFileSync(path.join(f.control, 'auto-post-all'), '1')

  const group = await f.cli(
    'chat',
    'create',
    '--name',
    'Squad Alpha',
    '--members',
    JSON.stringify([alpha.id, beta.id, gamma.id]),
  )

  // --- PART A: CORE + CLI + PERMISSIONS FOR chat.reassign ---

  // A1. Targeted send: Alpha = Work, Beta & Gamma = Awareness
  const msg1 = await rpc('chat.send', {
    id: group.id,
    text: 'Check API contract coverage and summarize risks.',
    mentions: [alpha.id],
    clientMessageId: 'bots-craft-msg-1',
  })
  assert.deepEqual(
    msg1.deliveries.map((d) => [d.employeeId, d.mode]),
    [
      [alpha.id, 'work'],
      [beta.id, 'awareness'],
      [gamma.id, 'awareness'],
    ],
    'Targeted mention sets Work for mentioned member and Awareness for peers',
  )
  await f.until(async () => {
    const m = await getMsg(group.id, msg1.id)
    return m?.deliveries.every((d) => d.status === 'completed') ? m : null
  }, 'msg1 all deliveries complete')
  console.log('PASS A1: Group Work vs Awareness delivery split verified')

  // A2. Simulate failed delivery on Alpha (.ack-fail), verify security & validation boundaries, then Secretary CLI reassign -> Beta
  fs.writeFileSync(controlFile(alpha.id, '.ack-fail'), '1')
  const msg2 = await rpc('chat.send', {
    id: group.id,
    text: 'Deploy verification blocked? Need immediate audit of release checklist.',
    mentions: [alpha.id],
    clientMessageId: 'bots-craft-msg-2',
  })
  const failedMsg2 = await f.until(async () => {
    const m = await getMsg(group.id, msg2.id)
    const aDel = m?.deliveries.find((d) => d.employeeId === alpha.id)
    const peersDone = m?.deliveries
      .filter((d) => d.employeeId !== alpha.id)
      .every((d) => d.status === 'completed')
    return aDel?.status === 'failed' && peersDone ? m : null
  }, 'msg2 alpha fails while peers finish awareness')
  assert.equal(failedMsg2.deliveries.find((d) => d.employeeId === alpha.id)?.mode, 'work')

  // Security check: ordinary Employee (Gamma) MUST be rejected from chat.reassign
  const employeeDenied = await f.raw(
    gammaTok,
    'chat',
    'reassign',
    group.id,
    '--message',
    msg2.id,
    '--from',
    alpha.id,
    '--to',
    beta.id,
  )
  assert.equal(employeeDenied.ok, false, 'Ordinary employee must NOT call chat.reassign')

  // Validation checks: same target & non-member target rejected
  const sameTargetDenied = await f.raw(
    secTok,
    'chat',
    'reassign',
    group.id,
    '--message',
    msg2.id,
    '--from',
    alpha.id,
    '--to',
    alpha.id,
  )
  assert.equal(sameTargetDenied.ok, false, 'Reassigning to same member must reject')
  const nonMemberDenied = await f.raw(
    secTok,
    'chat',
    'reassign',
    group.id,
    '--message',
    msg2.id,
    '--from',
    alpha.id,
    '--to',
    secretary.id,
  )
  assert.equal(nonMemberDenied.ok, false, 'Reassigning to non-member must reject')

  // Secretary reassigns Alpha's failed Work delivery to Beta via real bin/agents CLI
  const reassigned = await f.call(
    secTok,
    'chat',
    'reassign',
    group.id,
    '--message',
    msg2.id,
    '--from',
    alpha.id,
    '--to',
    beta.id,
    '--note',
    'Alpha failed acknowledgment; Beta please take over verification.',
  )
  assert.equal(reassigned.fromEmployeeId, alpha.id)
  assert.equal(reassigned.toEmployeeId, beta.id)
  const alphaRec = reassigned.message.deliveries.find((d) => d.employeeId === alpha.id)
  const betaRec = reassigned.message.deliveries.find((d) => d.employeeId === beta.id)
  assert.equal(alphaRec?.reassignedTo, beta.id, 'Source delivery records reassignedTo')
  assert.equal(betaRec?.mode, 'work', 'Target delivery promoted to Work')
  assert.equal(betaRec?.reassignedFrom, alpha.id, 'Target delivery records reassignedFrom')

  await f.until(async () => {
    const m = await getMsg(group.id, msg2.id)
    return m?.deliveries.find((d) => d.employeeId === beta.id)?.status === 'completed' ? m : null
  }, 'Beta completes reassigned Work task')

  const betaWorkNote = JSON.parse(fs.readFileSync(controlFile(beta.id, '-work.json'), 'utf8'))
  assert.match(betaWorkNote.text, /Alpha failed acknowledgment/, 'Beta prompt receives handoff note')
  assert.match(betaWorkNote.text, /"reassignment"/, 'Beta prompt carries reassignment metadata')
  console.log('PASS A2: chat.reassign CLI, permissions, validation & Work handoff verified')

  // Clear Alpha ack-fail for clean initial state, prepare UI session
  fs.rmSync(controlFile(alpha.id, '.ack-fail'), { force: true })

  // --- PART B: REAL HIDDEN-WINDOW ELECTRON DESKTOP UI E2E (PLAYWRIGHT) ---
  await f.cli('settings', 'set', '--theme', 'white', '--language', 'zh-CN')
  await f.stop()

  const electronEnv = {
    ...f.env,
    AEXUS_BOT_HIDDEN: '1',
    AEXUS_BOT_WIDTH: '1440',
    AEXUS_BOT_HEIGHT: '900',
  }
  delete electronEnv.ELECTRON_RUN_AS_NODE

  app = await electron.launch({
    executablePath: packaged ? desktopExecutable(packaged) : require('electron'),
    args: packaged ? [] : [root],
    env: electronEnv,
  })
  page = await app.firstWindow()
  page.on('pageerror', (err) => pageErrors.push(err.message))
  page.setDefaultTimeout(25000)

  await page.locator('.message-sidebar').waitFor({ state: 'visible', timeout: 25000 })

  // Open Squad Alpha group conversation
  await page.evaluate((id) => window.agents.call('view.open', { kind: 'messages', chatId: id }), group.id)
  await page.locator(`.group-conversation[data-group-id="${group.id}"]`).waitFor({ state: 'visible', timeout: 15000 })

  // B1. Upgraded Group Top Live Situation Bar + Live Running Tool + Right-Side Peek Drawer + Quick Steer
  fs.writeFileSync(controlFile(beta.id, '.hold-user'), '1')
  fs.writeFileSync(controlFile(beta.id, '.tool-cmd.txt'), 'rg -n "GroupLiveSituationBar|AgentLivePeekDrawer" src/renderer/src/chat')
  await page.evaluate(
    ({ groupId, betaId }) =>
      window.agents.call('chat.send', {
        id: groupId,
        text: '@Beta Inspect live tool streaming and verify Bots command craft boundaries.',
        mentions: [betaId],
        clientMessageId: 'bots-craft-ui-live-1',
      }),
    { groupId: group.id, betaId: beta.id },
  )

  const situationBar = page.locator('[data-group-situation-bar="true"]')
  await situationBar.waitFor({ state: 'visible', timeout: 20000 })
  const betaCapsule = situationBar.locator(`[data-situation-agent="${beta.id}"]`)
  await betaCapsule.waitFor({ state: 'visible', timeout: 15000 })

  // Wait briefly for Beta's commandExecution tool event to land in store/transcript
  await page.waitForTimeout(450)
  await page.screenshot({ path: path.join(outDir, '01-group-live-situation-bar.png') })

  // Click Beta's avatar capsule in the top Live Situation Bar -> Right-Side Live Tool Peek Drawer slides open!
  await betaCapsule.click()
  const peekDrawer = page.locator(`[data-agent-peek-drawer="${beta.id}"]`)
  await peekDrawer.waitFor({ state: 'visible', timeout: 10000 })
  await expect(peekDrawer).toContainText('GroupLiveSituationBar', { timeout: 10000 })
  // Wait for the 180ms slide-in animation to settle cleanly before geometry & visual checks
  await page.waitForTimeout(260)

  // Verify Peek Drawer stays cleanly inside viewport without horizontal/vertical clipping
  const vp = await page.evaluate(() => ({
    width: window.innerWidth,
    height: window.innerHeight,
    clientWidth: document.documentElement.clientWidth,
    clientHeight: document.documentElement.clientHeight,
    drawerRect: document.querySelector('.agent-peek-drawer')?.getBoundingClientRect()?.toJSON?.(),
  }))
  const drawerBox = await peekDrawer.locator('.agent-peek-drawer').boundingBox()
  await page.screenshot({ path: path.join(outDir, '02-group-live-peek-drawer.png') })
  assert.ok(
    drawerBox && drawerBox.x >= 0 && drawerBox.x + drawerBox.width <= vp.width + 2,
    `Peek drawer must stay inside viewport horizontally: vp=${JSON.stringify(vp)} box=${JSON.stringify(drawerBox)}`,
  )
  assert.ok(
    drawerBox.y >= 0 && drawerBox.y + drawerBox.height <= vp.height + 2,
    `Peek drawer must stay inside viewport vertically: vp=${JSON.stringify(vp)} box=${JSON.stringify(drawerBox)}`,
  )

  // Test Quick Steer input inside Peek Drawer
  await peekDrawer.locator('[data-peek-steer-input="true"]').fill('Also confirm dark & light contrast on role capsules.')
  await page.screenshot({ path: path.join(outDir, '02-group-live-peek-drawer.png') })
  await peekDrawer.locator('[data-peek-steer-submit="true"]').click()
  await expect(peekDrawer.locator('[data-peek-steer-input="true"]')).toHaveValue('', { timeout: 10000 })

  // Release Beta's hold and wait for completion, then close Peek Drawer
  fs.rmSync(controlFile(beta.id, '.hold-user'), { force: true })
  await situationBar.waitFor({ state: 'hidden', timeout: 20000 })
  await peekDrawer.locator('[data-peek-close="true"]').click()
  await peekDrawer.waitFor({ state: 'hidden', timeout: 8000 })
  console.log('PASS B1: Group Top Live Situation Bar + Right-Side Live Tool Peek Drawer + Quick Steer verified')

  // B2. Colored Role Delivery Receipt Capsules (Work vs Awareness) + Inline Reassign on Failed Delivery
  fs.writeFileSync(controlFile(alpha.id, '.ack-fail'), '1')
  const uiFailedMsg = await page.evaluate(
    ({ groupId, alphaId }) =>
      window.agents.call('chat.send', {
        id: groupId,
        text: '@Alpha Run smoke check on production build artifacts?',
        mentions: [alphaId],
        clientMessageId: 'bots-craft-ui-fail-1',
      }),
    { groupId: group.id, alphaId: alpha.id },
  )

  // Wait for Alpha's failed Work capsule & inline Reassign trigger on the latest message row
  const failedRow = page.locator(`[data-chat-item="${uiFailedMsg.id}"]`)
  await failedRow.waitFor({ state: 'visible', timeout: 15000 })
  const alphaWorkCapsule = failedRow.locator(`[data-receipt-capsule="${alpha.id}"][data-delivery-mode="work"][data-delivery-status="failed"]`)
  await alphaWorkCapsule.waitFor({ state: 'visible', timeout: 15000 })

  // Verify Awareness capsules exist distinctly on the same message
  const awarenessCapsules = failedRow.locator('[data-delivery-mode="awareness"]')
  assert.ok((await awarenessCapsules.count()) >= 1, 'Awareness capsules render distinctly alongside Work capsule')

  // Click inline Reassign button on Alpha's failed Work capsule
  const reassignTrigger = failedRow.locator(`[data-receipt-reassign-trigger="${alpha.id}"]`)
  await reassignTrigger.waitFor({ state: 'visible', timeout: 8000 })
  await reassignTrigger.click()
  const reassignList = page.locator('[data-receipt-reassign-list="true"]')
  await reassignList.waitFor({ state: 'visible', timeout: 8000 })
  await page.screenshot({ path: path.join(outDir, '03-receipt-reassign-menu.png') })

  // Reassign to Gamma right from the colored capsule popover!
  await reassignList.locator(`[data-receipt-reassign-to="${gamma.id}"]`).click()
  await reassignList.waitFor({ state: 'hidden', timeout: 8000 })

  // Wait until Gamma's capsule promotes to Work & completes!
  await failedRow
    .locator(`[data-receipt-capsule="${gamma.id}"][data-delivery-mode="work"][data-delivery-status="completed"]`)
    .waitFor({ state: 'visible', timeout: 20000 })
  await page.screenshot({ path: path.join(outDir, '04-receipt-after-reassign.png') })
  fs.rmSync(controlFile(alpha.id, '.ack-fail'), { force: true })
  console.log('PASS B2: Colored Work/Awareness receipt capsules + inline 1-click Reassign handoff verified')

  // B3. Group Quick Filter Bar + Multi-Agent Playbook Templates + Save to Mission
  await page.locator('[data-group-filter-toggle="true"]').click()
  const filterBar = page.locator('[data-group-filter-bar="true"]')
  await filterBar.waitFor({ state: 'visible', timeout: 8000 })
  await filterBar.locator('[data-group-filter-chip="blockers"]').click()
  await expect(filterBar).toContainText('筛选', { timeout: 6000 })
  await filterBar.locator('[data-group-filter-clear="true"]').click()

  // Open Multi-Agent Playbooks popover
  await page.locator('[data-group-playbooks-trigger="true"]').click()
  const playbooksMenu = page.locator('[data-group-playbooks-menu="true"]')
  await playbooksMenu.waitFor({ state: 'visible', timeout: 8000 })
  await page.screenshot({ path: path.join(outDir, '05-group-filter-and-playbooks.png') })
  await playbooksMenu.locator('[data-group-playbook="brainstorm"]').click()
  await playbooksMenu.waitFor({ state: 'hidden', timeout: 6000 })
  const composerValue = await page.locator('.group-composer textarea').inputValue()
  assert.ok(composerValue.length > 10, 'Playbook template populated group composer')

  // Right-click a group message bubble -> click "存入 Mission 手记" (Save to Mission)
  await failedRow.scrollIntoViewIfNeeded()
  await failedRow.click({ button: 'right' })
  const saveToMissionItem = page.locator('[role="menu"] button').filter({ hasText: /Mission|手记/ }).first()
  await saveToMissionItem.waitFor({ state: 'visible', timeout: 8000 })
  await saveToMissionItem.click()

  // Verify the saved snippet landed in Mission's Today page via Core notebook.call
  await expect
    .poll(
      async () => {
        const pages = await page.evaluate(() => window.agents.call('notebook.call', { method: 'page.list', params: {} }))
        const todayPage = (pages || []).find((p) => !p.trashedAt && typeof p.title === 'string' && p.title.includes('今日手记'))
        if (!todayPage) return ''
        const md = await page.evaluate(
          (pageId) => window.agents.call('notebook.call', { method: 'page.read-markdown', params: { pageId } }),
          todayPage.id,
        )
        return md?.markdown || ''
      },
      { timeout: 12000 },
    )
    .toContain('Squad Alpha')
  console.log('PASS B3: Group Quick Filter Bar, Multi-Agent Playbooks & 1-Click Save to Mission verified')

  // B4. Private Chat Live Tool Peek Toggle in MessageHeader
  await page.evaluate((id) => window.agents.call('view.open', { kind: 'messages', employee: id }), beta.id)
  const privatePeekBtn = page.locator('[data-private-peek-toggle="true"]')
  await privatePeekBtn.waitFor({ state: 'visible', timeout: 15000 })
  await privatePeekBtn.click()
  const privateDrawer = page.locator(`[data-agent-peek-drawer="${beta.id}"]`)
  await privateDrawer.waitFor({ state: 'visible', timeout: 10000 })
  await expect(privateDrawer).toContainText('GroupLiveSituationBar', { timeout: 10000 })
  await page.screenshot({ path: path.join(outDir, '06-private-live-peek-drawer.png') })
  console.log('PASS B4: Private Chat Header Live Tool Peek Drawer verified')

  assert.deepEqual(pageErrors, [], `Unexpected page errors: ${pageErrors.join('\n')}`)
  console.log('ALL PASS: Bots View Multi-Agent Command Craft Core/CLI + Hidden Desktop UI E2E (0 paid calls, 0 errors)')
} finally {
  if (app) await app.close().catch(() => {})
  if (f) await f.close().catch(() => {})
}
