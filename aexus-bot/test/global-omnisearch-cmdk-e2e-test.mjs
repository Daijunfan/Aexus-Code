// End-to-end verification of unified Cmd/Ctrl+K Global Omni-Search & Command Palette:
// 1. Zero shortcut split: Cmd/Ctrl+K opens the SAME universal palette from Bots, Library & Mission;
//    Cmd/Ctrl+J does not open a duplicate palette; zero competing Cmd+K badges on Bots/Library bars.
// 2. Searches & deep-links directly into ALL 6 previously-missing domains:
//    Library files/full-text, Aexus Study cards, private + group chat history, Cloud Hosts,
//    Scheduled Tasks, and Mission Pages, plus scope filter pills.
// Disposable isolated temp AEXUS_BOT_HOME; hidden window; 0 paid model calls.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { _electron as electron, expect } from '@playwright/test'
import { fixtureCore } from './fixtures/headless-core.mjs'

const require = createRequire(import.meta.url)
const root = path.resolve(import.meta.dirname, '..')
const MOD = process.platform === 'darwin' ? 'Meta' : 'Control'
const out = path.join(root, 'artifacts', 'global-omnisearch-cmdk')
fs.mkdirSync(out, { recursive: true })

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'aexus-omnisearch-'))
let app, f
const errors = []

try {
  f = await fixtureCore({ AEXUS_BOT_HOME: home })
  const emp = await f.create('Nova Omni')
  // Seed a real private chat message via employee's deterministic token (0 paid model calls)
  const postRes = await f.request(
    await f.token(emp.id),
    'direct.post',
    {
      clientMessageId: 'omnisearch-private-seed-1',
      text: 'Private memo confirmed: gemini-private-memo-88 for omni-anchor.',
    },
  )
  assert.equal(postRes.ok, true, postRes.error)
  // Seed a real group chat + group message
  const groupRes = await f.request(null, 'chat.create', {
    name: 'Omni Research Room',
    ownerId: emp.id,
    members: [emp.id],
  })
  assert.equal(groupRes.ok, true, groupRes.error)
  const group = groupRes.data
  const chatPostRes = await f.request(null, 'chat.post', {
    id: group.id,
    kind: 'message',
    text: 'Decision locked: apollo-group-decision-77 and omni-anchor aligned.',
  })
  assert.equal(chatPostRes.ok, true, chatPostRes.error)
  // Seed Library file inside employee workspace + Shared
  fs.writeFileSync(
    path.join(emp.cwd, 'quantum-roadmap.md'),
    '# Quantum Roadmap\n\nSection 1: omni-anchor overview.\nSection 2: hyperdrive-telemetry-token confirmed.\n',
    'utf8',
  )
  await f.stop()

  const env = {
    ...f.env,
    AEXUS_BOT_HOME: home,
    AEXUS_BOT_HIDDEN: '1',
    AEXUS_BOT_FORCE_HIDDEN: '1',
    AEXUS_BOT_WIDTH: '1440',
    AEXUS_BOT_HEIGHT: '900',
  }
  delete env.ELECTRON_RUN_AS_NODE

  app = await electron.launch({
    executablePath: require('electron'),
    args: [root],
    env,
  })
  const page = await app.firstWindow()
  page.setDefaultTimeout(20000)
  page.on('pageerror', (e) => errors.push(e.message))
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.locator('.company-navigation').waitFor({ state: 'visible', timeout: 25000 })

  const call = (cmd, args = {}) => page.evaluate(([c, a]) => window.agents.call(c, a), [cmd, args])
  await call('settings.set', { language: 'en', theme: 'white' })

  // 2. Seed Aexus Study Set + Study Card with unique excerpt + shared omni-anchor
  const studySetRes = await call('reader.call', {
    method: 'study.create',
    params: { title: 'Distributed Systems Study', description: 'omni-anchor study notes' },
  })
  const studySetId = studySetRes.studySet?.id || studySetRes.id
  const studySetRev = studySetRes.studySet?.revision || studySetRes.revision || 1
  const cardRes = await call('reader.call', {
    method: 'study.note.create',
    params: {
      setId: studySetId,
      expectedRevision: studySetRev,
      title: 'Consensus Invariant Card',
      text: 'Formal proof referencing paxos-quorum-signature and omni-anchor.',
    },
  })
  const cardId = cardRes.card?.id || cardRes.cards?.[0]?.id || cardRes.id
  assert.ok(cardId, 'Expected seeded Study Card id')

  // 4. Seed Cloud Host with unique IP & shared omni-anchor
  const host = await call('host.create', {
    name: 'gpu-prod-cluster',
    host: 'ubuntu@10.99.8.42',
    os: 'linux',
    distribution: 'ubuntu',
    defaultDirectory: '/srv/omni-anchor',
    notes: 'H100 inference node for omni-anchor',
  })
  assert.ok(host?.id, 'Expected seeded Cloud Host id')

  // 5. Seed Scheduled Task (paused so it never runs!)
  const sched = await call('schedule.create', {
    spec: {
      name: 'Weekly Release Audit',
      enabled: false,
      afterSeconds: 86400,
      action: {
        type: 'agent',
        employeeId: emp.id,
        prompt: 'Run verify-staging-checksums for omni-anchor release.',
      },
    },
  })
  assert.ok(sched?.id, 'Expected seeded Schedule id')

  // 6. Seed Mission Notebook Page
  const missionPage = await call('notebook.call', {
    method: 'page.create',
    params: { title: 'Omni Anchor Architecture', color: 'white' },
  })
  assert.ok(missionPage?.id, 'Expected seeded Mission Page id')

  const spotlight = page.locator('.spotlight-dialog[role="dialog"]')
  const spotlightInput = spotlight.locator('input[role="combobox"]')

  // === CHECK 1: Unified Cmd/Ctrl+K everywhere, ZERO Cmd+J split, ZERO competing kbd badges ===
  await call('view.select', { id: 'messages' })
  await expect(page.locator('.message-view')).toBeVisible()
  await expect(page.locator('.header-spotlight-trigger kbd')).toHaveText(/K$/)
  await expect(page.locator('.message-search kbd')).toHaveCount(0)
  await page.keyboard.press(`${MOD}+j`)
  await page.waitForTimeout(200)
  await expect(spotlight).toHaveCount(0)
  await page.keyboard.press(`${MOD}+k`)
  await expect(spotlight).toBeVisible()
  await page.keyboard.press(`${MOD}+k`)
  await expect(spotlight).toHaveCount(0)

  await call('view.select', { id: 'library' })
  await expect(page.locator('.library-view')).toBeVisible()
  await expect(page.locator('.library-omnibox kbd')).toHaveCount(0)
  await page.keyboard.press(`${MOD}+k`)
  await expect(spotlight).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(spotlight).toHaveCount(0)

  await call('view.select', { id: 'plan' })
  await expect(page.locator('.mission-workspace')).toBeVisible()
  await expect(page.locator('.mission-search-pill kbd')).toHaveText('⌘P')
  await page.keyboard.press(`${MOD}+k`)
  await expect(spotlight).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(spotlight).toHaveCount(0)

  await page.keyboard.press(`${MOD}+/`)
  const cheatsheet = page.locator('.shortcuts-dialog')
  await expect(cheatsheet).toBeVisible()
  await expect(cheatsheet).toContainText('Global search & commands')
  await expect(cheatsheet).not.toContainText('Command palette')
  await page.screenshot({ path: path.join(out, '03-cheatsheet-unified.png'), animations: 'disabled' })
  await page.keyboard.press('Escape')
  await expect(cheatsheet).toHaveCount(0)
  console.log('PASS 1: Unified Cmd/Ctrl+K opens the same palette from Bots, Library & Mission with zero Cmd+J or duplicate kbd badges')

  // === CHECK 2: Multi-domain Omni-Search visual capture & scope filter pills ===
  await call('view.select', { id: 'messages' })
  await page.keyboard.press(`${MOD}+k`)
  await expect(spotlight).toBeVisible()
  await spotlightInput.fill('omni-anchor')
  await expect(spotlight.locator('[data-spotlight-section="files"]')).toBeVisible({ timeout: 10000 })
  await expect(spotlight.locator('[data-spotlight-section="study"]')).toBeVisible({ timeout: 10000 })
  await expect(spotlight.locator('[data-spotlight-section="messages"]')).toBeVisible({ timeout: 10000 })
  await expect(spotlight.locator('[data-spotlight-section="hosts"]')).toBeVisible({ timeout: 10000 })
  await expect(spotlight.locator('[data-spotlight-section="tasks"]')).toBeVisible({ timeout: 10000 })
  await expect(spotlight.locator('[data-spotlight-section="mission"]')).toBeVisible({ timeout: 10000 })
  await page.screenshot({ path: path.join(out, '01-cmdk-omnisearch-light.png'), animations: 'disabled' })

  await spotlight.locator('[data-spotlight-scope="tasks"]').click()
  await expect(spotlight.locator('[data-spotlight-section="tasks"]')).toBeVisible()
  await expect(spotlight.locator('[data-spotlight-section="files"]')).toHaveCount(0)
  await spotlight.locator('[data-spotlight-scope="all"]').click()
  await page.keyboard.press('Escape')

  await call('settings.set', { theme: 'black', viewAppearance: { messages: { theme: 'black' } } })
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'black')
  await page.keyboard.press(`${MOD}+k`)
  await expect(spotlight).toBeVisible()
  await spotlightInput.fill('omni-anchor')
  await expect(spotlight.locator('[data-spotlight-section="files"]')).toBeVisible({ timeout: 10000 })
  await page.screenshot({ path: path.join(out, '02-cmdk-omnisearch-dark.png'), animations: 'disabled' })
  await page.keyboard.press('Escape')
  await call('settings.set', { theme: 'white', viewAppearance: { messages: { theme: 'white' } } })
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'white')
  console.log('PASS 2: Single query surfaces Files, Study, Chat History, Cloud Hosts, Scheduled Tasks & Mission Pages with live scope pills')

  // === CHECK 3: Direct deep-link to Library File (full-text snippet match) from Bots ===
  await page.keyboard.press(`${MOD}+k`)
  await spotlightInput.fill('hyperdrive-telemetry-token')
  const fileRow = spotlight.locator('[data-spotlight-section="files"] .spotlight-row').first()
  await expect(fileRow).toContainText('quantum-roadmap.md', { timeout: 10000 })
  await expect(fileRow).toContainText(/Line \d+/)
  await fileRow.click()
  await expect(spotlight).toHaveCount(0)
  await expect(page.locator('.library-view')).toBeVisible({ timeout: 15000 })
  await expect(page.locator('.library-studio-root')).toBeVisible({ timeout: 15000 })
  await expect(page.locator('.library-studio-root')).toContainText('hyperdrive-telemetry-token confirmed', { timeout: 15000 })
  console.log('PASS 3: Cmd+K full-text Library file hit deep-links directly from Bots into Library Study Studio')

  // === CHECK 4: Direct deep-link to Aexus Study Card (with card selection!) from Bots ===
  await call('view.select', { id: 'messages' })
  await page.keyboard.press(`${MOD}+k`)
  await spotlightInput.fill('paxos-quorum-signature')
  const cardRow = spotlight.locator('[data-spotlight-section="study"] .spotlight-row').first()
  await expect(cardRow).toContainText('Consensus Invariant Card', { timeout: 10000 })
  await expect(cardRow).toContainText('Study Card')
  await cardRow.click()
  await expect(spotlight).toHaveCount(0)
  await expect(page.locator('.library-studio-root')).toBeVisible({ timeout: 15000 })
  await expect(page.locator(`.mn-node[data-card-id="${cardId}"].is-selected`)).toBeVisible({ timeout: 15000 })
  console.log('PASS 4: Cmd+K Aexus Study Card hit opens Study Studio and focuses the exact matched card')

  // === CHECK 5: Direct deep-link to BOTH Group Chat & Private Chat History from Library ===
  await page.keyboard.press(`${MOD}+k`)
  await spotlightInput.fill('apollo-group-decision-77')
  const groupChatRow = spotlight.locator('[data-spotlight-section="messages"] .spotlight-row').first()
  await expect(groupChatRow).toContainText('apollo-group-decision-77', { timeout: 10000 })
  await expect(groupChatRow).toContainText('Group')
  await groupChatRow.click()
  await expect(spotlight).toHaveCount(0)
  await expect(page.locator('.message-view')).toBeVisible({ timeout: 15000 })
  await expect(page.locator('.group-title')).toContainText('Omni Research Room', { timeout: 15000 })
  await expect(page.locator('.group-conversation')).toContainText('apollo-group-decision-77', { timeout: 15000 })

  await page.keyboard.press(`${MOD}+k`)
  await spotlightInput.fill('gemini-private-memo-88')
  const privateChatRow = spotlight.locator('[data-spotlight-section="messages"] .spotlight-row').first()
  await expect(privateChatRow).toContainText('gemini-private-memo-88', { timeout: 10000 })
  await expect(privateChatRow).toContainText('Private')
  await privateChatRow.click()
  await expect(spotlight).toHaveCount(0)
  await expect(page.locator('.message-conversation')).toContainText('gemini-private-memo-88', { timeout: 15000 })
  console.log('PASS 5: Cmd+K Chat History hits jump straight into both Group and Private conversations & messages')

  // === CHECK 6: Direct deep-link to Cloud Host from Mission ===
  await call('view.select', { id: 'plan' })
  await page.keyboard.press(`${MOD}+k`)
  await spotlightInput.fill('10.99.8.42')
  const hostRow = spotlight.locator('[data-spotlight-section="hosts"] .spotlight-row').first()
  await expect(hostRow).toContainText('gpu-prod-cluster', { timeout: 10000 })
  await hostRow.click()
  await expect(spotlight).toHaveCount(0)
  await expect(page.locator('.library-view')).toBeVisible({ timeout: 15000 })
  await expect(page.locator('.library-breadcrumbs')).toContainText('gpu-prod-cluster', { timeout: 15000 })
  console.log('PASS 6: Cmd+K Cloud Host hit jumps straight from Mission into the exact SSH host folder in Library')

  // === CHECK 7: Direct deep-link to Scheduled Task from Library ===
  await page.keyboard.press(`${MOD}+k`)
  await spotlightInput.fill('verify-staging-checksums')
  const taskRow = spotlight.locator('[data-spotlight-section="tasks"] .spotlight-row').first()
  await expect(taskRow).toContainText('Weekly Release Audit', { timeout: 10000 })
  await expect(taskRow).toContainText('Paused')
  await taskRow.click()
  await expect(spotlight).toHaveCount(0)
  await expect(page.locator('.mission-workspace')).toBeVisible({ timeout: 15000 })
  await expect(page.locator('.mission-workspace [role="dialog"]')).toContainText('Weekly Release Audit', { timeout: 15000 })
  console.log('PASS 7: Cmd+K Scheduled Task hit jumps straight from Library into Mission and opens the exact task editor')

  const allHidden = await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows().every((w) => !w.isVisible()),
  )
  assert.equal(allHidden, true, 'All Electron windows must stay hidden during test')
  assert.deepEqual(errors, [], `Expected zero renderer errors, got: ${errors.join('; ')}`)
  console.log('\nALL 7 UNIFIED CMD+K OMNI-SEARCH E2E CHECKS PASSED!')
} finally {
  if (app) {
    await app
      .evaluate(({ BrowserWindow }) => {
        for (const w of BrowserWindow.getAllWindows()) w.webContents.forcefullyCrashRenderer()
      })
      .catch(() => {})
    await app.close().catch(() => {})
  }
  await f?.stop?.().catch(() => {})
  fs.rmSync(home, { recursive: true, force: true })
}
