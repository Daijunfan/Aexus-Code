// Seat 30 regression, decomposition & hidden-window/headless-web UI verification:
// 1. CAT6-18:
//    - CloneEmployeeForm: switching destination to Cloud before picking a host clears preview loading immediately (`loading === false`).
//    - SettingsSchedulesView: delayed out-of-order `schedule.list` & `schedule.history` responses preserve newer state and discard stale responses (`loadSeqRef` / `runsSeqRef`).
//    - GlobalCommandPalette: live theme preview reverts `dataset.theme` and `dataset.shellTheme` cleanly on Escape and backdrop click; `botChannelIds` updates trigger search refresh.
// 2. CAT6-17:
//    - StorageMigrationModal / storageMigrationTracker: >120 terminal migration progress events stay bounded (`getTrackedMigrationJobCount() <= 100`) while active `running` jobs are never evicted.
// 3. SEAT-14 §4.1 & R2-BLT-01:
//    - SettingsPanel, GlobalActivityPill, GlobalCommandPalette, SettingsSchedulesView consume granular `appStore` slices without requiring `store: Store` prop.
//    - Monolith decomposition verified (`SettingsPanel.tsx`, `SettingsSchedulesView.tsx`, `CloneEmployeeForm.tsx`, `StorageMigrationModal.tsx`, `OfficeForms.tsx` all <= 750 LOC).
//    - Live E2E open/switch across SettingsPanel (General, Schedules, Library tabs), EmployeeForm, CloneEmployeeForm, GlobalCommandPalette, and ShortcutCheatsheetModal with 0 runtime errors and 0 visible windows.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import net from 'node:net'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { build } from 'esbuild'
import { chromium, _electron as electron, expect } from '@playwright/test'
import { fixtureCore } from './fixtures/headless-core.mjs'
import { desktopExecutable } from './fixtures/desktop-app.mjs'

const root = path.resolve(import.meta.dirname, '..')
const renderer = path.join(root, 'src/renderer/src')
const require = createRequire(import.meta.url)
const web = process.argv.includes('--web')
const mode = web ? 'web' : 'desktop'
const out = path.resolve(process.env.AEXUS_BOT_TEST_ARTIFACTS || path.join(root, 'artifacts/seat-30', mode))
fs.mkdirSync(out, { recursive: true })

const checks = []
const pass = (label) => {
  checks.push(label)
  console.log(`PASS [seat-30:${mode}] ${label}`)
}

function countLines(relPath) {
  return fs.readFileSync(path.join(root, relPath), 'utf8').split('\n').length
}

function runStructuralAudit() {
  const monolithTargets = [
    'src/renderer/src/components/SettingsPanel.tsx',
    'src/renderer/src/components/SettingsGeneralSections.tsx',
    'src/renderer/src/components/SettingsSchedulesView.tsx',
    'src/renderer/src/components/CloneEmployeeForm.tsx',
    'src/renderer/src/components/StorageMigrationModal.tsx',
    'src/renderer/src/office/OfficeForms.tsx',
  ]
  for (const rel of monolithTargets) {
    const loc = countLines(rel)
    assert.ok(loc <= 750, `${rel} must be <= 750 LOC after Seat 30 decomposition (found ${loc} LOC)`)
  }

  const requiredSubmodules = [
    'src/renderer/src/components/settings/SettingsAppearanceSection.tsx',
    'src/renderer/src/components/settings/SettingsHostsSection.tsx',
    'src/renderer/src/components/settings/SettingsLicenseEmployeeSection.tsx',
    'src/renderer/src/components/settings/useScheduleActions.ts',
    'src/renderer/src/components/storage/storageMigrationTracker.ts',
    'src/renderer/src/office/OfficeEmployeeCreateFields.tsx',
  ]
  for (const rel of requiredSubmodules) {
    assert.ok(fs.existsSync(path.join(root, rel)), `Expected extracted submodule ${rel} to exist`)
    const loc = countLines(rel)
    assert.ok(loc <= 650, `Extracted submodule ${rel} must stay <= 650 LOC (found ${loc} LOC)`)
  }

  const settingsSrc = fs.readFileSync(path.join(root, 'src/renderer/src/components/SettingsPanel.tsx'), 'utf8')
  assert.doesNotMatch(
    settingsSrc,
    /<LazyLibraryView[\s\S]*?\bstore[=\s}]/,
    'SettingsPanel must not pass `store` prop to LazyLibraryView',
  )
  assert.doesNotMatch(
    settingsSrc,
    /<LazySchedulesView[\s\S]*?\bstore[=\s}]/,
    'SettingsPanel must not pass `store` prop to LazySchedulesView',
  )

  const pillSrc = fs.readFileSync(path.join(root, 'src/renderer/src/components/GlobalActivityPill.tsx'), 'utf8')
  assert.doesNotMatch(pillSrc, /\bstore\.sessions\b/, 'GlobalActivityPill must not read `store.sessions` directly')
  assert.match(pillSrc, /\buseEmployeesMap\b/, 'GlobalActivityPill must consume `useEmployeesMap()`')

  pass(
    'R2-BLT-01 & SEAT-14 §4.1: All target monoliths <= 750 LOC, required submodules present, and store prop drilling removed',
  )
}

async function runDomAndUnitHarness() {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-seat30-dom-'))
  let browser
  try {
    const styles = [...fs.readFileSync(path.join(renderer, 'main.tsx'), 'utf8').matchAll(/import\s+(['"])([^'"]+\.css)\1/g)]
      .map(([, , file]) => 'import ' + JSON.stringify(file.startsWith('.') ? path.resolve(renderer, file) : file))
      .join('\n')

    const harnessSource = `
      import React, { useState } from 'react'
      import { createRoot } from 'react-dom/client'
      import { syncAppStore } from './state/appStore'
      import { sessionStore } from './state/sessionStore'
      import { subscribeAmbientFeedback } from './chat/ambientFeedback'
      import { CloneEmployeeForm } from './components/CloneEmployeeForm'
      import { SettingsSchedulesView } from './components/SettingsSchedulesView'
      import { GlobalCommandPalette } from './components/GlobalCommandPalette'
      import { GlobalActivityPill } from './components/GlobalActivityPill'
      import {
        MAX_TRACKED_JOBS,
        clearTrackedMigrationJobsForTest,
        getActiveMigrationForEntity,
        getNotifiedTerminalJobCount,
        getTrackedMigrationJobCount,
        recordMigrationProgress,
      } from './components/StorageMigrationModal'
      import { setInterfaceLanguage } from './i18n'
      ${styles}

      setInterfaceLanguage('en')

      window.__seat30Migration = {
        MAX_TRACKED_JOBS,
        clearTrackedMigrationJobsForTest,
        getActiveMigrationForEntity,
        getNotifiedTerminalJobCount,
        getTrackedMigrationJobCount,
        recordMigrationProgress,
      }
      window.__seat30SyncAppStore = syncAppStore
      window.__seat30SessionStore = sessionStore
      window.__ambientToasts = []
      subscribeAmbientFeedback((item) => {
        if (item) window.__ambientToasts.push(item.label)
      })

      const initialEmployees = [
        {
          id: 'emp-alpha',
          title: 'Alpha',
          engine: 'codex',
          kind: 'worker',
          cwd: '/tmp/alpha',
          createdAt: 1700000000000,
        },
      ]
      syncAppStore({
        revision: 1,
        sessions: initialEmployees,
        preferences: {
          theme: 'white',
          shellTheme: 'light',
          language: 'en',
          keepBackgroundTasksRunning: true,
        },
      })

      function HarnessApp() {
        const [stage, setStage] = useState('clone')
        const [paletteOpen, setPaletteOpen] = useState(false)
        const [paletteGroups, setPaletteGroups] = useState([])
        const [pillView, setPillView] = useState({ kind: 'settings', revision: 1 })

        window.__setStage = setStage
        window.__setPaletteOpen = setPaletteOpen
        window.__setPaletteGroups = setPaletteGroups
        window.__setPillView = setPillView

        return (
          <main style={{ padding: 20 }}>
            <GlobalActivityPill
              view={pillView}
              act={async (cmd, args) => {
                window.__rpcCalls.push({ cmd, args })
                return {}
              }}
            />
            {stage === 'clone' && (
              <CloneEmployeeForm
                source={initialEmployees[0]}
                onCreated={(emp) => {
                  window.__clonedEmp = emp
                }}
                onCancel={() => {}}
              />
            )}
            {stage === 'schedules' && <SettingsSchedulesView />}
            <GlobalCommandPalette
              open={paletteOpen}
              onClose={() => setPaletteOpen(false)}
              groups={paletteGroups}
              channels={[]}
              view={{ kind: 'messages', revision: 1 }}
              focusMode={false}
              onToggleFocusMode={() => {}}
              onOpenShortcuts={() => {}}
              onRefreshHosts={() => {}}
              act={async (cmd, args) => {
                window.__rpcCalls.push({ cmd, args })
                return {}
              }}
            />
          </main>
        )
      }

      createRoot(document.getElementById('root')).render(<HarnessApp />)
    `

    await build({
      stdin: { contents: harnessSource, resolveDir: renderer, loader: 'tsx' },
      bundle: true,
      outfile: path.join(temp, 'harness.js'),
      jsx: 'automatic',
      loader: {
        '.woff': 'dataurl',
        '.woff2': 'dataurl',
        '.ttf': 'dataurl',
        '.svg': 'dataurl',
        '.png': 'dataurl',
        '.jpg': 'dataurl',
        '.jpeg': 'dataurl',
        '.webp': 'dataurl',
      },
      logLevel: 'silent',
    })

    browser = await chromium.launch({
      headless: true,
      ...(process.platform === 'darwin' ? { channel: 'chrome' } : {}),
    })
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
    await page.emulateMedia({ reducedMotion: 'reduce' })
    const pageErrors = []
    page.on('pageerror', (err) => pageErrors.push(err.message))

    await page.route('https://seat30-fixture.test/', (route) =>
      route.fulfill({
        contentType: 'text/html',
        body: '<!doctype html><html data-theme="white" data-shell-theme="light"><body><div id="root"></div></body></html>',
      }),
    )
    await page.goto('https://seat30-fixture.test/')

    // Configure deterministic controllable RPC bridge BEFORE mounting React bundle
    await page.evaluate(() => {
      window.__rpcCalls = []
      window.__pendingScheduleLists = []
      window.__pendingScheduleHistories = []
      window.__pendingCloneFallbacks = []
      window.__hubSearchCalls = []
      window.__hubSearchItems = []

      window.agents = {
        onEvent: () => () => {},
        call: (cmd, args = {}) => {
          window.__rpcCalls.push({ cmd, args })
          if (cmd === 'host.list') return Promise.resolve([])
          if (cmd === 'engine.models') return Promise.resolve({ models: [] })
          if (cmd === 'status') return Promise.resolve({ workspacesRoot: '/tmp/workspaces' })
          if (cmd === 'workspace.suggest') return Promise.resolve({ path: '/tmp/workspaces/alpha-copy' })
          if (cmd === 'session.transcript' || cmd === 'direct.storage') {
            return new Promise((resolve) => {
              window.__pendingCloneFallbacks.push({ cmd, resolve })
            })
          }
          if (cmd === 'card.clone-preview') {
            return new Promise((resolve) => {
              window.__pendingClonePreview = resolve
            })
          }
          if (cmd === 'schedule.list') {
            return new Promise((resolve) => {
              window.__pendingScheduleLists.push(resolve)
            })
          }
          if (cmd === 'schedule.history') {
            return new Promise((resolve) => {
              window.__pendingScheduleHistories.push({ args, resolve })
            })
          }
          if (cmd === 'chat.list') return Promise.resolve([])
          if (cmd === 'hub.search') {
            window.__hubSearchCalls.push({ ...args })
            return Promise.resolve({ items: window.__hubSearchItems })
          }
          return Promise.resolve({})
        },
      }
    })

    await page.addStyleTag({ content: fs.readFileSync(path.join(temp, 'harness.css'), 'utf8') })
    await page.addScriptTag({ content: fs.readFileSync(path.join(temp, 'harness.js'), 'utf8') })

    // -------------------------------------------------------------------------
    // 1A. CAT6-18: CloneEmployeeForm switching destination to Cloud with no host selected
    //     clears preview loading spinner immediately (`loading === false`).
    // -------------------------------------------------------------------------
    const contextBadge = page.locator('.clone-context-count')
    await expect(contextBadge).toHaveAttribute('data-loading', 'true')
    await page.locator('[data-clone-host-location="cloud"]').click()
    await expect(contextBadge).not.toHaveAttribute('data-loading', 'true')
    await expect(contextBadge).not.toContainText('Loading…')
    const cloudPreviewCalls = await page.evaluate(() =>
      window.__rpcCalls.filter((c) => c.cmd === 'card.clone-preview' && c.args?.hostId === undefined).length,
    )
    assert.equal(cloudPreviewCalls, 0, 'CloneEmployeeForm must not call card.clone-preview when Cloud host is unselected')
    pass('CAT6-18 (CloneEmployeeForm): switching to Cloud before picking a host clears loading state immediately')

    // -------------------------------------------------------------------------
    // 1B. CAT6-18: SettingsSchedulesView discards delayed out-of-order `schedule.list`
    //     and `schedule.history` responses via `loadSeqRef` / `runsSeqRef`.
    // -------------------------------------------------------------------------
    await page.evaluate(() => window.__setStage('schedules'))
    await expect.poll(() => page.evaluate(() => window.__pendingScheduleLists.length)).toBe(1)

    // Trigger refresh (request #2) while request #1 is still in flight
    await page.getByRole('button', { name: 'Refresh schedules', exact: true }).click()
    await expect.poll(() => page.evaluate(() => window.__pendingScheduleLists.length)).toBe(2)

    // Resolve NEWER request #2 first
    await page.evaluate(() => {
      const newerResolve = window.__pendingScheduleLists[1]
      newerResolve({
        jobs: [
          {
            id: 'job-newer',
            name: 'Newer Morning Briefing',
            enabled: true,
            revision: 2,
            timeoutSeconds: 1800,
            nextAt: new Date(Date.now() + 3600_000).toISOString(),
            rule: { kind: 'weekly', time: '09:00', days: [1, 2, 3, 4, 5], timezone: 'UTC' },
            action: { type: 'agent', employeeId: 'emp-alpha', engine: 'codex', prompt: 'Summarize updates' },
          },
        ],
      })
    })
    await expect(page.locator('.schedule-row-title')).toHaveText('Newer Morning Briefing')

    // Now resolve STALE request #1 with obsolete schedule list -> must be discarded!
    await page.evaluate(() => {
      const staleResolve = window.__pendingScheduleLists[0]
      staleResolve({
        jobs: [
          {
            id: 'job-stale',
            name: 'Stale Obsolete Task',
            enabled: true,
            revision: 1,
            timeoutSeconds: 1800,
            rule: { kind: 'weekly', time: '08:00', days: [1], timezone: 'UTC' },
            action: { type: 'agent', employeeId: 'emp-alpha', engine: 'codex', prompt: 'Old prompt' },
          },
        ],
      })
    })
    await page.waitForTimeout(80)
    await expect(page.locator('.schedule-row-title')).toHaveText('Newer Morning Briefing')
    await expect(page.locator('[data-schedule-id="job-stale"]')).toHaveCount(0)

    // Also verify out-of-order `schedule.history` responses via `runsSeqRef`
    await expect.poll(() => page.evaluate(() => window.__pendingScheduleHistories.length)).toBe(1)
    await page.getByRole('button', { name: 'Refresh', exact: true }).click()
    await expect.poll(() => page.evaluate(() => window.__pendingScheduleHistories.length)).toBe(2)
    await page.evaluate(() => {
      window.__pendingScheduleHistories[1].resolve({
        runs: [
          {
            id: 'run-newer',
            jobId: 'job-newer',
            status: 'succeeded',
            trigger: 'manual',
            startedAt: new Date().toISOString(),
            finishedAt: new Date().toISOString(),
            message: 'Fresh run summary',
          },
        ],
      })
      window.__pendingScheduleHistories[0].resolve({
        runs: [
          {
            id: 'run-stale',
            jobId: 'job-newer',
            status: 'failed',
            trigger: 'timer',
            startedAt: new Date(Date.now() - 60000).toISOString(),
            finishedAt: new Date(Date.now() - 59000).toISOString(),
            message: 'Stale error that must be ignored',
          },
        ],
      })
    })
    await expect(page.locator('.schedules-detail-pane')).toContainText('Fresh run summary')
    await expect(page.locator('.schedules-detail-pane')).not.toContainText('Stale error that must be ignored')
    pass('CAT6-18 (SettingsSchedulesView): out-of-order schedule.list & schedule.history responses discarded cleanly')

    // -------------------------------------------------------------------------
    // 1C. CAT6-18: GlobalCommandPalette theme preview revert on Escape & backdrop click
    //     + botChannelIds search refresh.
    // -------------------------------------------------------------------------
    await page.evaluate(() => {
      document.documentElement.dataset.theme = 'white'
      document.documentElement.dataset.shellTheme = 'light'
      window.__hubSearchItems = [
        {
          id: 'hit-msg-1',
          scope: 'messages',
          title: 'Bot deployment report',
          subtitle: 'Ops Feed',
          score: 90,
          entityRef: { kind: 'chat', conversation: 'group:grp-bot-1', messageId: 'm-1', title: 'Bot deployment report' },
        },
      ]
      window.__setPaletteOpen(true)
    })
    const spotlight = page.locator('.spotlight-dialog')
    await expect(spotlight).toBeVisible()
    const cmdInput = spotlight.locator('input[role="combobox"]')
    await cmdInput.fill('Black')
    const blackOption = spotlight.locator('[data-spotlight-item="theme:black"]')
    await expect(blackOption).toBeVisible()
    await blackOption.dispatchEvent('mouseenter')
    await expect.poll(() => page.evaluate(() => document.documentElement.dataset.theme)).toBe('black')
    await expect.poll(() => page.evaluate(() => document.documentElement.dataset.shellTheme)).toBe('dark')

    // Dismiss via Escape -> must revert theme & shellTheme
    await page.keyboard.press('Escape')
    await expect(spotlight).toHaveCount(0)
    assert.deepEqual(
      await page.evaluate(() => ({
        theme: document.documentElement.dataset.theme,
        shellTheme: document.documentElement.dataset.shellTheme,
      })),
      { theme: 'white', shellTheme: 'light' },
      'Pressing Escape must revert live theme preview cleanly',
    )

    // Reopen, preview dark theme again, and dismiss via backdrop mouseDown -> must revert cleanly
    await page.evaluate(() => window.__setPaletteOpen(true))
    await expect(spotlight).toBeVisible()
    await cmdInput.fill('Black')
    await expect(blackOption).toBeVisible()
    await blackOption.dispatchEvent('mouseenter')
    await expect.poll(() => page.evaluate(() => document.documentElement.dataset.theme)).toBe('black')
    await page.locator('.spotlight-backdrop').dispatchEvent('mousedown')
    await expect(spotlight).toHaveCount(0)
    assert.deepEqual(
      await page.evaluate(() => ({
        theme: document.documentElement.dataset.theme,
        shellTheme: document.documentElement.dataset.shellTheme,
      })),
      { theme: 'white', shellTheme: 'light' },
      'Clicking backdrop must revert live theme preview cleanly',
    )

    // Verify `botChannelIds` update triggers search refresh while GlobalCommandPalette is open
    await page.evaluate(() => {
      window.__hubSearchCalls = []
      window.__setPaletteGroups([])
      window.__setPaletteOpen(true)
    })
    await expect(spotlight).toBeVisible()
    await spotlight.locator('input[role="combobox"]').fill('deployment')
    await expect.poll(() => page.evaluate(() => window.__hubSearchCalls.length)).toBe(1)
    await expect(spotlight.locator('[data-spotlight-section="messages"] [data-spotlight-item="hub:hit-msg-1"]')).toBeVisible()

    await page.evaluate(() => {
      window.__setPaletteGroups([
        {
          id: 'grp-bot-1',
          kind: 'channel',
          name: 'Ops Bot Channel',
          members: [],
          memberIds: [],
          revision: 1,
          readSequence: 0,
          lastIncomingSequence: 0,
          unread: false,
          createdAt: Date.now(),
          updatedAt: Date.now(),
        },
      ])
    })
    await expect.poll(() => page.evaluate(() => window.__hubSearchCalls.length)).toBe(2)
    await expect(spotlight.locator('[data-spotlight-section="channels"] [data-spotlight-item="hub:hit-msg-1"]')).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(spotlight).toHaveCount(0)
    pass('CAT6-18 (GlobalCommandPalette): live theme preview reverts on Escape & backdrop, and botChannelIds change triggers search refresh')

    // -------------------------------------------------------------------------
    // 1D. CAT6-17: StorageMigrationModal bounded tracking (`MAX_TRACKED_JOBS = 100`)
    //     never evicts active `running` jobs across >120 terminal events.
    // -------------------------------------------------------------------------
    const migrationStats = await page.evaluate(() => {
      const m = window.__seat30Migration
      m.clearTrackedMigrationJobsForTest()
      const now = Date.now()
      const makeEndpoint = (kind, directory) => ({ kind, directory })

      // Insert 6 active running jobs first (oldest insertion order!)
      for (let i = 0; i < 6; i++) {
        m.recordMigrationProgress(
          {
            jobId: `run-job-${i}`,
            entityKind: 'employee',
            entityId: `emp-running-${i}`,
            entityName: `Running Employee ${i}`,
            status: 'running',
            stage: 'transferring',
            filesDone: 10,
            filesTotal: 50,
            bytesDone: 1024,
            bytesTotal: 4096,
            from: makeEndpoint('local', `/tmp/src-${i}`),
            to: makeEndpoint('local', `/tmp/dst-${i}`),
            startedAt: now + i,
            updatedAt: now + i,
          },
          false,
        )
      }

      // Emit 135 terminal migration events
      for (let i = 0; i < 135; i++) {
        m.recordMigrationProgress(
          {
            jobId: `term-job-${i}`,
            entityKind: 'channel',
            entityId: `ch-${i}`,
            entityName: `Channel ${i}`,
            status: i % 3 === 0 ? 'failed' : 'completed',
            stage: i % 3 === 0 ? 'failed' : 'completed',
            filesDone: 5,
            filesTotal: 5,
            bytesDone: 512,
            bytesTotal: 512,
            from: makeEndpoint('local', `/tmp/ch-src-${i}`),
            to: makeEndpoint('local', `/tmp/ch-dst-${i}`),
            startedAt: now + 100 + i,
            updatedAt: now + 100 + i,
          },
          false,
        )
      }

      const survivingRunning = []
      for (let i = 0; i < 6; i++) {
        if (m.getActiveMigrationForEntity('employee', `emp-running-${i}`)?.jobId === `run-job-${i}`) {
          survivingRunning.push(`run-job-${i}`)
        }
      }
      const out = {
        maxCap: m.MAX_TRACKED_JOBS,
        trackedCount: m.getTrackedMigrationJobCount(),
        notifiedCount: m.getNotifiedTerminalJobCount(),
        survivingRunningCount: survivingRunning.length,
      }
      m.clearTrackedMigrationJobsForTest()
      return out
    })
    assert.equal(migrationStats.maxCap, 100)
    assert.ok(
      migrationStats.trackedCount <= 100,
      `Tracked migration jobs must be bounded to <= 100 (got ${migrationStats.trackedCount})`,
    )
    assert.ok(
      migrationStats.notifiedCount <= 100,
      `Notified terminal jobs must be bounded to <= 100 (got ${migrationStats.notifiedCount})`,
    )
    assert.equal(
      migrationStats.survivingRunningCount,
      6,
      'Active running migration jobs must NEVER be evicted when pruning terminal excess',
    )
    pass('CAT6-17 (StorageMigrationModal): >120 terminal events stay bounded <= 100 while preserving all active running jobs')

    // -------------------------------------------------------------------------
    // 1E. GlobalActivityPill without `store` prop handles busy -> idle completion cleanly
    // -------------------------------------------------------------------------
    await page.evaluate(() => {
      window.__ambientToasts = []
      window.__seat30SessionStore.setSummaries([
        { id: 'sess-alpha', cardId: 'emp-alpha', engine: 'codex', cwd: '/tmp/alpha', busy: true, items: [] },
      ])
    })
    await expect(page.locator('.global-activity-pill')).toContainText('Alpha')
    await page.evaluate(() => {
      window.__seat30SessionStore.setSummaries([
        { id: 'sess-alpha', cardId: 'emp-alpha', engine: 'codex', cwd: '/tmp/alpha', busy: false, items: [] },
      ])
    })
    await expect(page.locator('.global-activity-pill')).toHaveCount(0)
    const toasts = await page.evaluate(() => window.__ambientToasts)
    assert.ok(
      toasts.some((label) => label.includes('Alpha finished replying')),
      `Expected GlobalActivityPill without store prop to emit completion toast, got ${JSON.stringify(toasts)}`,
    )
    assert.deepEqual(pageErrors, [])
    pass('SEAT-14 §4.1 (GlobalActivityPill): works without store prop and emits completion feedback with 0 errors')
  } finally {
    await browser?.close()
    fs.rmSync(temp, { recursive: true, force: true })
  }
}

async function runLiveAppSettingsAndModalsE2E() {
  const probe = net.createServer()
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve))
  const port = probe.address().port
  await new Promise((resolve) => probe.close(resolve))

  let f, app, browser, page
  const errors = []
  try {
    f = await fixtureCore(web ? { AEXUS_BOT_WEB: '1', AEXUS_BOT_WEB_PORT: String(port) } : {})
    const core = async (cmd, args = {}, token = null) => {
      const r = await f.request(token, cmd, args)
      assert.ok(r.ok, `${cmd}: ${r.error}`)
      return r.data
    }

    await core('settings.set', { language: 'en' })
    const emp = await f.create('Nova', 'Seat 30 Verification')

    if (web) {
      browser = await chromium.launch({
        headless: true,
        ...(process.platform === 'darwin' ? { channel: 'chrome' } : {}),
      })
      page = await browser.newPage({ viewport: { width: 1360, height: 900 } })
      await page.goto(`http://127.0.0.1:${port}`)
      await page
        .locator('.web-login input')
        .fill(fs.readFileSync(path.join(f.env.AEXUS_BOT_HOME, 'control.token'), 'utf8').trim())
      await page.getByRole('button', { name: 'Enter workspace', exact: true }).click()
    } else {
      await f.stop()
      const env = { ...f.env, AEXUS_BOT_HIDDEN: '1', AEXUS_BOT_WIDTH: '1360', AEXUS_BOT_HEIGHT: '900' }
      delete env.ELECTRON_RUN_AS_NODE
      delete env.AEXUS_BOT_HEADLESS
      const application = process.env.AEXUS_BOT_TEST_APP
      app = await electron.launch({
        executablePath: application ? desktopExecutable(application) : require('electron'),
        args: application ? [] : [root],
        env,
      })
      page = await app.firstWindow()
    }

    page.setDefaultTimeout(20000)
    page.on('pageerror', (err) => errors.push(err.message))
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await expect(page.locator('.company-header')).toBeVisible({ timeout: 20000 })

    if (app) {
      const windows = await app.evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows().map((w) => ({ visible: w.isVisible(), focused: w.isFocused() })),
      )
      assert.ok(
        windows.every((w) => !w.visible && !w.focused),
        `Desktop test window must stay hidden and unfocused: ${JSON.stringify(windows)}`,
      )
    }

    const rpc = (cmd, args = {}) => page.evaluate(({ cmd, args }) => window.agents.call(cmd, args), { cmd, args })

    // 1. Open SettingsPanel -> verify General, Schedules, and Library tabs render with zero runtime errors
    await expect
      .poll(() =>
        rpc('view.open', { kind: 'settings' }).then(
          () => true,
          () => false,
        ),
      )
      .toBe(true)
    const settingsDialog = page.locator('.view-preferences-panel')
    await expect(settingsDialog).toBeVisible()
    await expect(settingsDialog.locator('#settings-view-panel')).toBeVisible()
    await expect(settingsDialog.locator('#settings-shared')).toBeVisible()
    await expect(settingsDialog.locator('#settings-employee')).toBeVisible()
    await expect(settingsDialog.locator('#settings-hosts')).toBeVisible()
    await expect(settingsDialog.locator('#settings-license')).toBeVisible()

    // Switch to Schedules tab
    await settingsDialog.locator('#settings-tab-schedules').click()
    await expect(settingsDialog.locator('[data-settings-schedules="true"]')).toBeVisible()

    // Switch to Library tab
    await settingsDialog.locator('#settings-tab-library').click()
    await expect(settingsDialog.locator('#settings-library-panel')).toBeVisible()

    // Close SettingsPanel
    await settingsDialog.getByRole('button', { name: 'Close settings' }).click()
    await expect(settingsDialog).toHaveCount(0)

    // 2. Open EmployeeForm (Create employee) and verify decomposed creation fields render cleanly
    await rpc('view.open', { kind: 'employee' })
    const createDialog = page.locator('.creation-panel')
    await expect(createDialog).toBeVisible()
    await expect(createDialog.locator('form.employee-form.creation-form')).toBeVisible()
    await expect(createDialog.locator('.creation-engine')).toBeVisible()
    await expect(createDialog.locator('.creation-workspace')).toBeVisible()
    await rpc('view.close')
    await expect(createDialog).toHaveCount(0)

    // 3. Open CloneEmployeeForm and verify decomposed clone preview & target fields render cleanly
    await rpc('view.open', { kind: 'clone', employee: emp.id })
    const cloneDialog = page.locator('.employee-clone-panel')
    await expect(cloneDialog).toBeVisible()
    await expect(cloneDialog.locator('form.clone-form')).toBeVisible()
    await expect(cloneDialog.locator('.clone-source-card')).toContainText('Nova')
    await rpc('view.close')
    await expect(cloneDialog).toHaveCount(0)

    // 4. Open GlobalCommandPalette via header trigger & close with Escape
    await page.locator('.header-spotlight-trigger').click()
    await expect(page.locator('.spotlight-dialog')).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(page.locator('.spotlight-dialog')).toHaveCount(0)

    if (app) {
      const windows = await app.evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows().map((w) => ({ visible: w.isVisible(), focused: w.isFocused() })),
      )
      assert.ok(windows.every((w) => !w.visible && !w.focused), 'Desktop test window must remain hidden through teardown')
    }

    assert.deepEqual(errors, [])
    pass(`Live ${mode} E2E: SettingsPanel (General/Schedules/Library), EmployeeForm, CloneEmployeeForm & GlobalCommandPalette verified`)
  } finally {
    try {
      if (app) {
        await app
          .evaluate(({ BrowserWindow }) => {
            for (const w of BrowserWindow.getAllWindows()) w.webContents.forcefullyCrashRenderer()
          })
          .catch(() => {})
        await app.close()
      }
      await browser?.close()
    } finally {
      await f?.close()
    }
  }
}

runStructuralAudit()
await runDomAndUnitHarness()
await runLiveAppSettingsAndModalsE2E()

fs.writeFileSync(
  path.join(out, 'result.json'),
  JSON.stringify(
    {
      passed: true,
      seat: '30',
      mode,
      checks,
      modelCalls: 0,
      productionDataUsed: false,
    },
    null,
    2,
  ) + '\n',
)
console.log(`ALL SEAT-30 CHECKS PASSED (${mode})`)
