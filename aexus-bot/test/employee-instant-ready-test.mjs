// Verifies removal of the blocking hidden-initialization hard gate:
//   1. Creating a new employee without API key / with failing engine succeeds immediately as `ready` (zero hidden model call).
//   2. Explicit warm-up (`card.initialize`) when a third-party model replies "OK" without calling `aexus_bot_documentation` succeeds cleanly (`docsVerified: false`, non-blocking warning).
//   3. Explicit warm-up hitting network/API-key failure degrades gracefully to `ready` (`mode: 'degraded'`) instead of bricking the card in `failed`.
//   4. Legacy `status: 'failed'` cards heal immediately via `card.initialize --skip-probe` or `view.open` and open chat cleanly in hidden Electron UI.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { _electron as electron, expect } from '@playwright/test'
import { desktopExecutable } from './fixtures/desktop-app.mjs'
import { fixtureCore } from './fixtures/headless-core.mjs'

const root = path.resolve(import.meta.dirname, '..')

// --- 1, 2, 3: Core lifecycle & soft-probe verification ---
{
  const f = await fixtureCore()
  try {
    const rpc = async (cmd, args = {}) => {
      const r = await f.request(null, cmd, args)
      assert.ok(r.ok, `${cmd} failed: ${r.error}`)
      return r.data
    }

    // (1) Create employee while fixture is configured to fail all model calls (simulating missing API key / offline proxy).
    const noKeyCard = await rpc('card.create', {
      title: 'NoKeyAgent',
      engine: 'codex',
      model: 'gpt-6-luna',
      effort: 'low',
    })
    assert.equal(noKeyCard.initialization?.status, 'ready', 'New employee must be immediately ready without blocking hidden model call')
    assert.equal(noKeyCard.initialization?.mode, 'local')
    assert.equal(
      fs.existsSync(path.join(f.control, noKeyCard.id + '-initializing.json')),
      false,
      'No hidden model inference should run automatically at creation time',
    )
    const openedView = await rpc('view.open', { kind: 'messages', employee: noKeyCard.id })
    assert.equal(openedView.kind, 'messages')
    assert.equal(openedView.employee, noKeyCard.id)
    console.log('PASS 1: New employee is immediately ready at creation with zero hidden model call and opens directly into chat')

    // (2) Third-party model replying "OK" without invoking aexus_bot_documentation must succeed cleanly (no assertDocumentationRead throw).
    const skipDocCard = await rpc('card.create', {
      title: 'ThirdPartyOkBot',
      engine: 'codex',
      model: 'gpt-6-luna',
      effort: 'low',
    })
    await f.stop()
    const storeFile = path.join(f.env.AEXUS_BOT_HOME, 'sessions.json')
    const raw1 = JSON.parse(fs.readFileSync(storeFile, 'utf8'))
    raw1.sessions.find((c) => c.id === skipDocCard.id).initialization = {
      status: 'failed',
      attemptId: 'legacy-1',
      createdAt: Date.now() - 1000,
      error: 'Old failed state',
    }
    fs.writeFileSync(storeFile, JSON.stringify(raw1))
    fs.writeFileSync(path.join(f.control, skipDocCard.id + '.init-skip-docs'), '')
    await f.start()

    await rpc('card.initialize', { id: skipDocCard.id })
    await f.until(async () => (await f.status(skipDocCard.id)).initialization?.status === 'ready', 'skip-docs probe ready')
    const afterSkipDoc = await f.status(skipDocCard.id)
    assert.equal(afterSkipDoc.initialization.status, 'ready')
    assert.equal(afterSkipDoc.initialization.docsVerified, false)
    assert.equal(afterSkipDoc.initialization.error, undefined)
    assert.ok(afterSkipDoc.initialization.warning, 'Non-blocking warning should explain doc tool was skipped')

    // Verify real first user turn works and receives enriched context header.
    await rpc('session.send', { employee: skipDocCard.id, text: 'Hello from user' })
    await f.until(async () => !(await f.status(skipDocCard.id)).busy, 'first real turn finishes')
    const transcript = await rpc('session.transcript', { id: skipDocCard.id })
    assert.match(transcript.text, /Hello from user/)
    assert.match(transcript.text, /VISIBLE_REPLY/)
    const workRecord = JSON.parse(fs.readFileSync(path.join(f.control, skipDocCard.id + '-work.json'), 'utf8'))
    assert.ok(workRecord.text.includes('[Aexus context update]'), 'First real turn injects self-contained identity context')
    assert.ok(workRecord.text.includes(skipDocCard.id), 'Context update includes employeeId')
    assert.ok(workRecord.text.includes('api-docs'), 'Context update includes apiDocsRoot')
    console.log('PASS 2: Third-party model returning plain "OK" without doc tool calls passes cleanly and receives Turn-1 context injection')

    // (3) Explicit warm-up failing due to offline/missing API key degrades gracefully to `ready` (`mode: 'degraded'`), never bricked in `failed`.
    const offlineCard = await rpc('card.create', {
      title: 'OfflineProxyBot',
      engine: 'codex',
      model: 'gpt-6-luna',
      effort: 'low',
    })
    await f.stop()
    const raw2 = JSON.parse(fs.readFileSync(storeFile, 'utf8'))
    raw2.sessions.find((c) => c.id === offlineCard.id).initialization = {
      status: 'failed',
      attemptId: 'legacy-2',
      createdAt: Date.now() - 1000,
      error: 'Legacy failure',
    }
    fs.writeFileSync(storeFile, JSON.stringify(raw2))
    fs.writeFileSync(path.join(f.control, offlineCard.id + '.fail'), '')
    await f.start()

    await rpc('card.initialize', { id: offlineCard.id })
    await f.until(async () => (await f.status(offlineCard.id)).initialization?.status === 'ready', 'offline probe degrades to ready')
    const afterOffline = await f.status(offlineCard.id)
    assert.equal(afterOffline.initialization.status, 'ready', 'Proxy/key failure must degrade to ready instead of bricking card')
    assert.equal(afterOffline.initialization.mode, 'degraded')
    assert.equal(afterOffline.initialization.error, undefined)
    assert.ok(afterOffline.initialization.warning, 'Diagnostic warning preserved without blocking chat')
    console.log('PASS 3: Explicit warm-up hitting engine/proxy error degrades gracefully to ready with non-blocking warning')

    // (4a) Legacy `failed` card heals automatically on `view.open` and via `card.initialize --skip-probe`.
    const legacyCardA = await rpc('card.create', { title: 'LegacyAutoHeal', engine: 'codex', model: 'gpt-6-luna', effort: 'low' })
    const legacyCardB = await rpc('card.create', { title: 'LegacySkipProbe', engine: 'codex', model: 'gpt-6-luna', effort: 'low' })
    await f.stop()
    const raw3 = JSON.parse(fs.readFileSync(storeFile, 'utf8'))
    for (const id of [legacyCardA.id, legacyCardB.id]) {
      raw3.sessions.find((c) => c.id === id).initialization = {
        status: 'failed',
        attemptId: 'legacy-stuck-' + id,
        createdAt: Date.now() - 1000,
        error: 'Stuck in older version',
      }
    }
    fs.writeFileSync(storeFile, JSON.stringify(raw3))
    await f.start()

    const healedView = await rpc('view.open', { kind: 'messages', employee: legacyCardA.id })
    assert.equal(healedView.employee, legacyCardA.id)
    assert.equal((await f.status(legacyCardA.id)).initialization.status, 'ready')

    const skipRes = await rpc('card.initialize', { id: legacyCardB.id, skipProbe: true })
    assert.equal(skipRes.initialization.status, 'ready')
    assert.equal(skipRes.initialization.mode, 'degraded')
    console.log('PASS 4: Legacy failed cards auto-heal cleanly on view.open and card.initialize --skip-probe')
  } finally {
    await f.close()
  }
}

// --- 5: Hidden Electron UI verification (creating new employee opens chat directly + legacy failed card enters chat) ---
{
  const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aexus-instant-ui-')))
  const home = path.join(temp, 'state')
  const workspaces = path.join(temp, 'workspaces')
  const control = path.join(temp, 'fixture')
  fs.mkdirSync(home, { recursive: true })
  fs.mkdirSync(workspaces, { recursive: true })
  fs.mkdirSync(control, { recursive: true })
  // Deliberately point CODEX_BIN to a nonexistent path so ANY hidden model call would fail immediately!
  const env = {
    ...process.env,
    AEXUS_BOT_HOME: home,
    AEXUS_BOT_EMPLOYEE_WORKSPACES: workspaces,
    AEXUS_BOT_PROJECTS: workspaces,
    AEXUS_BOT_SHARED_DIR: path.join(temp, 'shared'),
    AEXUS_BOT_WORKSPACES: path.join(temp, 'work'),
    AEXUS_BOT_HIDDEN: '1',
    AEXUS_BOT_WIDTH: '1280',
    AEXUS_BOT_HEIGHT: '860',
    AEXUS_BOT_TEST_BOTS_URL: 'http://127.0.0.1:1',
    CODEX_BIN: path.join(temp, 'nonexistent-codex-bin'),
  }
  for (const k of Object.keys(env)) {
    if (k.startsWith('AEXUS_BOT_TOKEN') || ['AEXUS_BOT_EMPLOYEE', 'AEXUS_BOT_SOCKET', 'AEXUS_BOT_PORT', 'AEXUS_BOT_URL'].includes(k)) {
      delete env[k]
    }
  }
  delete env.ELECTRON_RUN_AS_NODE
  delete env.ELECTRON_RENDERER_URL

  // Seed one legacy stuck failed card on disk before launching UI.
  const stuckWorkspace = path.join(workspaces, 'stuck-legacy')
  fs.mkdirSync(stuckWorkspace, { recursive: true })
  fs.writeFileSync(
    path.join(home, 'sessions.json'),
    JSON.stringify({
      revision: 1,
      sessions: [
        {
          id: 's_legacy_stuck',
          title: 'StuckLegacyBot',
          engine: 'codex',
          kind: 'worker',
          workspaceMode: 'local',
          cwd: stuckWorkspace,
          createdAt: Date.now() - 5000,
          initialization: {
            status: 'failed',
            attemptId: 'old-attempt',
            createdAt: Date.now() - 5000,
            error: 'Missing API key during old hidden init',
          },
        },
      ],
      preferences: { language: 'en' },
    }),
  )

  const pageErrors = []
  let app
  try {
    app = await electron.launch({
      executablePath: desktopExecutable(),
      args: [path.join(root, 'out/main/index.js')],
      env,
    })
    const page = await app.firstWindow()
    page.on('pageerror', (err) => pageErrors.push(err.message))
    await expect(page.locator('.message-contact[data-employee="s_legacy_stuck"]')).toBeVisible({ timeout: 20000 })

    // Verify all windows stay hidden.
    const anyVisible = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().some((w) => w.isVisible()))
    assert.equal(anyVisible, false, 'Hidden test window must never become visible')

    // Click the legacy stuck card -> must heal and open straight into private chat composer (NO blocking failed modal!).
    await page.locator('.message-contact[data-employee="s_legacy_stuck"]').click()
    await expect(page.locator('.initialization-dialog')).toHaveCount(0)
    await expect(page.locator('textarea, [contenteditable="true"]').first()).toBeVisible({ timeout: 10000 })

    // Create a brand-new employee through Core RPC via renderer while CODEX_BIN is missing -> lands straight in ready chat!
    const created = await page.evaluate(async () => {
      return await window.agents.call('card.create', {
        title: 'FreshOfflineBot',
        engine: 'codex',
      })
    })
    assert.equal(created.initialization?.status, 'ready')
    await expect(page.locator(`.message-contact[data-employee="${created.id}"]`)).toBeVisible({ timeout: 10000 })
    await page.locator(`.message-contact[data-employee="${created.id}"]`).click()
    await expect(page.locator('.initialization-dialog')).toHaveCount(0)
    await expect(page.locator('textarea, [contenteditable="true"]').first()).toBeVisible({ timeout: 10000 })
    assert.deepEqual(pageErrors, [], `Unexpected page errors: ${pageErrors.join('; ')}`)
    console.log('PASS 5: Hidden Electron UI opens both newly created (no engine/key) and legacy failed employees straight into chat with 0 errors')
  } finally {
    await app?.close().catch(() => {})
    fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
}
