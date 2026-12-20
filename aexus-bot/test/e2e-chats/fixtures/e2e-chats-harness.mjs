import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { promisify } from 'node:util'
import { chromium, _electron as electron } from '@playwright/test'
import { fixtureCore } from '../../fixtures/headless-core.mjs'
import { desktopExecutable } from '../../fixtures/desktop-app.mjs'
import { forceCloseElectron, findFreePort, withTimeout } from '../../fixtures/e2e-harness.mjs'
import { MockExtWsClient } from './mock-ext-ws.mjs'
import { MockBotsServer } from './mock-bots-server.mjs'
import { assertHiddenElectron, snapshotRealUserState, assertRealUserStateUntouched } from '../lib/assertions.mjs'

const execFileAsync = promisify(execFile)
const require = createRequire(import.meta.url)

export const REPO_ROOT = path.resolve(import.meta.dirname, '../../..')
export const MOD_KEY = process.platform === 'darwin' ? 'Meta' : 'Control'

export function parseBoolFlag(val, fallback = false) {
  if (val === undefined) return fallback
  return val === true || val === '1' || val === 'true'
}

export class E2EChatsHarness {
  constructor(options = {}) {
    this.options = options
    this.core = null
    this.mockExt = null
    this.mockBots = null
    this.browser = null
    this.webPages = []
    this.electronApp = null
    this.electronPage = null
    this.extPort = 0
    this.webPort = 0
    this.extraTempDirs = []
    this.pageErrors = []
    this.failedRequests = []
    this.userStateBefore = snapshotRealUserState()
    this.lastHome = null
    this.closed = false
    this.pendingCorePromise = null
    this.pendingBrowserPromise = null
    this.pendingElectronPromise = null
  }

  get home() {
    return this.core?.env?.AEXUS_BOT_HOME
  }

  get env() {
    return this.core?.env
  }

  makeTempDir(prefix = 'e2e-chats-tmp-') {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)))
    this.extraTempDirs.push(dir)
    return dir
  }

  async start({
    withExt = true,
    strictExt = false,
    withBots = false,
    web = false,
    envOverrides = {},
  } = {}) {
    if (withBots) {
      this.mockBots = new MockBotsServer()
      await this.mockBots.start()
      if (this.closed) return this
    }

    this.extPort = await findFreePort()
    if (web) {
      this.webPort = await findFreePort()
    }
    if (this.closed) return this

    const coreEnv = {
      AEXUS_BOT_CHATS_EXT_PORT: String(this.extPort),
      AEXUS_BOT_HIDDEN: '1',
      ...(this.mockBots ? { AEXUS_BOT_TEST_BOTS_URL: this.mockBots.url } : {}),
      ...(web ? { AEXUS_BOT_WEB: '1', AEXUS_BOT_WEB_PORT: String(this.webPort) } : {}),
      ...envOverrides,
    }

    const rawCorePromise = fixtureCore(coreEnv)
    this.pendingCorePromise = rawCorePromise.then(
      async (core) => {
        if (this.closed) {
          await core.close().catch(() => {
            if (core?.temp) {
              try {
                fs.rmSync(core.temp, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 })
              } catch {}
            }
          })
          return null
        }
        this.core = core
        return core
      },
      () => null,
    )
    this.core = await rawCorePromise
    if (this.core?.env?.AEXUS_BOT_HOME) {
      this.lastHome = this.core.env.AEXUS_BOT_HOME
    }
    if (this.closed) return this

    if (withExt) {
      this.mockExt = new MockExtWsClient({
        port: this.extPort,
        autoReconnect: true,
        reconnectDelayMs: 60,
        tokenFile: this.home ? path.join(this.home, 'chats-web', 'ext-bridge-token.json') : null,
      })
      this.mockExt.bots = this.mockBots
      if (strictExt) {
        await this.mockExt.connect({ timeoutMs: 3_000 })
      } else {
        await this.mockExt.connect({ timeoutMs: 600 }).catch(() => {})
      }
    }

    return this
  }

  async waitForExt(timeoutMs = 3_000) {
    if (!this.mockExt) throw new Error('MockExtWsClient was not initialized')
    await this.mockExt.waitForConnection(timeoutMs)
  }

  async raw(token, ...args) {
    assert.ok(this.core, 'Harness Core not started')
    let result
    try {
      result = await execFileAsync(process.execPath, [path.join(REPO_ROOT, 'bin/agents'), ...args, '--json'], {
        env: { ...this.core.env, ...(token ? { AEXUS_BOT_TOKEN: token } : {}) },
        timeout: 15_000,
        maxBuffer: 8 * 1024 * 1024,
      })
    } catch (err) {
      if (!err.stdout) {
        throw new Error(`CLI produced no JSON (${args.join(' ')}): ${String(err.stderr || err.message).slice(0, 800)}`, {
          cause: err,
        })
      }
      result = err
    }
    const txt = String(result.stdout || '').trim()
    if (!txt) throw new Error(`CLI empty stdout (${args.join(' ')})`)
    return JSON.parse(txt)
  }

  async cli(...args) {
    const res = await this.raw(null, ...args)
    assert.ok(res.ok, `CLI ${args.join(' ')} failed: ${res.error}`)
    return res.data
  }

  async cliAs(token, ...args) {
    const res = await this.raw(token, ...args)
    assert.ok(res.ok, `CLI (agent) ${args.join(' ')} failed: ${res.error}`)
    return res.data
  }

  async apiCall(token, cmd, argsObj = {}) {
    return this.cliAs(token, 'api', 'call', cmd, '--args', JSON.stringify(argsObj))
  }

  async rawApiCall(token, cmd, argsObj = {}) {
    return this.raw(token, 'api', 'call', cmd, '--args', JSON.stringify(argsObj))
  }

  async rpc(cmd, argsObj = {}, token = null) {
    assert.ok(this.core, 'Harness Core not started')
    return this.core.request(token, cmd, argsObj)
  }

  async openNavView(page, viewId) {
    const btn = page.locator(`.company-navigation [data-view-id="${viewId}"], .company-navigation .${viewId}-view-trigger`).first()
    await btn.waitFor({ state: 'visible', timeout: 4_000 })
    await btn.click()
  }

  async openSettings(page) {
    const gear = page.locator('.application-settings-trigger').first()
    await gear.waitFor({ state: 'visible', timeout: 4_000 })
    await gear.click()
    const panel = page.locator('section[data-settings-mode]:visible').first()
    await panel.waitFor({ state: 'visible', timeout: 4_000 })
    return panel
  }

  async openSettingsLibrary(page, section = null) {
    const panel = await this.openSettings(page)
    const libTrigger = panel.locator('[data-settings-tab="library"]')
    await libTrigger.waitFor({ state: 'visible', timeout: 4_000 })
    await libTrigger.click()
    const shelf = page.locator('section.library-view').first()
    await shelf.waitFor({ state: 'visible', timeout: 5_000 })
    if (section) {
      const treeId = section === 'overview' ? 'root' : section === 'hosts' ? 'hosts' : section
      const node = shelf.locator(`[data-tree-id="${treeId}"], [data-library-section="${section}"]`).first()
      if (await node.count()) await node.click()
    }
    return shelf
  }

  async switchChatsSubpage(page, subpage /* 'web' | 'dot-grok' | 'board' */) {
    const tab = page.locator(`[data-chats-subpage="${subpage}"]`).first()
    await tab.waitFor({ state: 'visible', timeout: 4_000 })
    await tab.click()
  }

  async createRoles({ withGroup = false } = {}) {
    const secretary = await this.core.create('SecAdmin', 'secretary')
    const governor = await this.core.create('GovLead', 'governor')
    const manager = await this.core.create('MgrLead', 'manager')
    const employee = await this.core.create('EmpWorker', 'employee')

    const tokens = {
      secretary: await this.core.token(secretary.id),
      governor: await this.core.token(governor.id),
      manager: await this.core.token(manager.id),
      employee: await this.core.token(employee.id),
    }

    let group = null
    if (withGroup) {
      group = await this.cli('chat', 'create', '--name', 'Coding Group', '--members', JSON.stringify([employee.id]))
    }

    return { secretary, governor, manager, employee, tokens, group }
  }

  async restartCore({ withExt = true } = {}) {
    assert.ok(this.core, 'Harness Core not started')
    await this.core.stop()
    await this.core.start()
    if (withExt && this.mockExt) {
      await this.mockExt.waitForConnection(2_500).catch(() => {})
    }
  }

  async launchWeb({ width = 1440, height = 960, viewport, login = true } = {}) {
    assert.ok(this.webPort > 0, 'Harness must be started with web: true')
    const vpWidth = viewport?.width ?? width
    const vpHeight = viewport?.height ?? height
    const rawBrowserPromise = chromium.launch({
      headless: true,
      ...(process.env.AGENTS_BROWSER_CHANNEL
        ? { channel: process.env.AGENTS_BROWSER_CHANNEL }
        : process.platform === 'darwin' && !fs.existsSync(chromium.executablePath())
          ? { channel: 'chrome' }
          : {}),
    })
    this.pendingBrowserPromise = rawBrowserPromise.then(
      async (browser) => {
        if (this.closed) {
          await browser.close().catch(() => {})
          return null
        }
        this.browser = browser
        return browser
      },
      () => null,
    )
    this.browser = await rawBrowserPromise
    const openPage = async () => {
      const page = await this.browser.newPage({ viewport: { width: vpWidth, height: vpHeight } })
      page.setDefaultTimeout(5_000)
      page.on('pageerror', (err) => this.pageErrors.push(err.message))
      let signedIn = false
      page.on('response', (res) => {
        if (res.status() >= 400 && !(res.status() === 401 && res.url().endsWith('/api/bootstrap') && !signedIn) && !res.url().includes('/api/rpc') && !res.url().includes('/api/login')) {
          this.failedRequests.push(`${res.status()} ${res.url()}`)
        }
      })
      await page.emulateMedia({ reducedMotion: 'reduce' })
      await page.goto(`http://127.0.0.1:${this.webPort}`, { waitUntil: 'domcontentloaded' })
      if (login) {
        const token = fs.readFileSync(path.join(this.home, 'control.token'), 'utf8').trim()
        await page.locator('.web-login input').waitFor({ state: 'visible', timeout: 5_000 })
        await page.locator('.web-login input').fill(token)
        await page.getByRole('button', { name: 'Enter workspace', exact: true }).click()
        await page.locator('.company-navigation').waitFor({ state: 'visible', timeout: 8_000 })
        signedIn = true
      }
      this.webPages.push(page)
      return page
    }

    const page = await openPage()
    return { browser: this.browser, page, openNewTab: openPage, port: this.webPort }
  }

  async launchElectron({ width = 1440, height = 960, extraEnv = {} } = {}) {
    assert.ok(this.core, 'Harness Core must be started first')
    await withTimeout(this.core.stop(), 15_000, 'stop fixtureCore before Electron launch')

    const application = process.env.AEXUS_BOT_TEST_APP
    const launchEnv = {
      ...this.core.env,
      AEXUS_BOT_HIDDEN: '1',
      AEXUS_BOT_WIDTH: String(width),
      AEXUS_BOT_HEIGHT: String(height),
      ...extraEnv,
    }
    delete launchEnv.ELECTRON_RUN_AS_NODE

    const rawElectronPromise = electron.launch({
      executablePath: application ? desktopExecutable(application) : require('electron'),
      args: application ? [] : [REPO_ROOT],
      env: launchEnv,
      timeout: 25_000,
    })
    this.pendingElectronPromise = rawElectronPromise.then(
      async (app) => {
        if (this.closed) {
          await forceCloseElectron(app, 8_000).catch(() => {})
          return null
        }
        this.electronApp = app
        return app
      },
      () => null,
    )
    this.electronApp = await rawElectronPromise

    this.electronPage = await withTimeout(this.electronApp.firstWindow(), 20_000, 'electron firstWindow')
    this.electronPage.setDefaultTimeout(5_000)
    this.electronPage.on('pageerror', (err) => this.pageErrors.push(err.message))
    await assertHiddenElectron(this.electronApp, 'Electron window must initialize hidden (AEXUS_BOT_HIDDEN=1)')
    await this.electronPage.locator('.company-navigation').waitFor({ state: 'visible', timeout: 15_000 })

    if (this.mockExt) {
      await this.mockExt.waitForConnection(2_000).catch(() => {})
    }

    return {
      app: this.electronApp,
      page: this.electronPage,
      assertHidden: () => assertHiddenElectron(this.electronApp),
    }
  }

  async stopElectron() {
    if (this.electronApp) {
      await forceCloseElectron(this.electronApp, 8_000)
      this.electronApp = null
      this.electronPage = null
    }
  }

  async teardown() {
    if (this.closed) return
    this.closed = true

    const errors = []
    if (this.pendingElectronPromise) {
      await withTimeout(this.pendingElectronPromise, 12_000, 'pendingElectronPromise').catch(() => {})
      this.pendingElectronPromise = null
    }
    if (this.pendingBrowserPromise) {
      await withTimeout(this.pendingBrowserPromise, 8_000, 'pendingBrowserPromise').catch(() => {})
      this.pendingBrowserPromise = null
    }
    if (this.pendingCorePromise) {
      await withTimeout(this.pendingCorePromise, 12_000, 'pendingCorePromise').catch(() => {})
      this.pendingCorePromise = null
    }

    if (this.electronApp) {
      await forceCloseElectron(this.electronApp, 8_000).catch((e) => errors.push(e))
      this.electronApp = null
      this.electronPage = null
    }
    if (this.browser) {
      await withTimeout(this.browser.close(), 6_000, 'browser.close').catch((e) => errors.push(e))
      this.browser = null
      this.webPages = []
    }
    if (this.mockExt) {
      await withTimeout(this.mockExt.close(), 3_000, 'mockExt.close').catch((e) => errors.push(e))
      this.mockExt = null
    }
    if (this.mockBots) {
      await withTimeout(this.mockBots.close(), 3_000, 'mockBots.close').catch((e) => errors.push(e))
      this.mockBots = null
    }
    if (this.core) {
      await withTimeout(this.core.close(), 12_000, 'core.close').catch((e) => errors.push(e))
      this.core = null
    }
    for (const dir of this.extraTempDirs) {
      try {
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 })
      } catch {}
    }
    assertRealUserStateUntouched(this.userStateBefore, this.lastHome)
    if (errors.length > 0) {
      throw new AggregateError(errors, 'Teardown encountered errors')
    }
  }
}

export async function runTestCase(testSpec) {
  const startMs = Date.now()
  const deadlineMs = testSpec.timeoutMs ?? 45_000
  const harness = new E2EChatsHarness()
  let result
  try {
    await withTimeout(testSpec.fn(harness), deadlineMs, testSpec.id)
    result = {
      id: testSpec.id,
      area: testSpec.area,
      title: testSpec.title,
      surfaces: testSpec.surfaces,
      status: 'passed',
      durationMs: Date.now() - startMs,
      error: null,
    }
  } catch (err) {
    result = {
      id: testSpec.id,
      area: testSpec.area,
      title: testSpec.title,
      surfaces: testSpec.surfaces,
      status: 'failed',
      durationMs: Date.now() - startMs,
      error: err?.stack || err?.message || String(err),
    }
  } finally {
    try {
      await harness.teardown()
    } catch (teardownErr) {
      const tdMsg = teardownErr?.stack || teardownErr?.message || String(teardownErr)
      if (result.status === 'passed') {
        result.status = 'failed'
        result.error = `Teardown failed: ${tdMsg}`
      } else {
        result.error = `${result.error}\n\n[Teardown failed]: ${tdMsg}`
      }
      result.durationMs = Date.now() - startMs
    }
  }
  return result
}

export function parseStandaloneTierArgs(argv, scriptName = 'tier.mjs') {
  const opts = {
    help: false,
    filter: null,
    surface: 'all',
    json: false,
    artifacts: null,
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--help' || arg === '-h') {
      opts.help = true
    } else if (arg === '--json') {
      opts.json = true
    } else if (arg === '--filter' && argv[i + 1]) {
      opts.filter = argv[++i]
    } else if (arg.startsWith('--filter=')) {
      opts.filter = arg.slice(9)
    } else if (arg === '--surface' && argv[i + 1]) {
      opts.surface = argv[++i]
    } else if (arg.startsWith('--surface=')) {
      opts.surface = arg.slice(10)
    } else if (arg === '--artifacts' && argv[i + 1]) {
      opts.artifacts = argv[++i]
    } else if (arg.startsWith('--artifacts=')) {
      opts.artifacts = arg.slice(12)
    }
  }
  if (opts.help) {
    console.log(
      [
        `Usage: node test/e2e-chats/${scriptName} [options]`,
        '',
        'Options:',
        '  --surface <cli|web|desktop|all>  Filter tests by surface (default: all)',
        '  --filter <substring>             Filter tests by id, area, or title',
        '  --json                           Emit machine-readable JSON results',
        '  --artifacts <dir>                Optional directory to write results.json',
        '  -h, --help                       Show this help message and exit',
      ].join('\n'),
    )
  }
  return opts
}

export async function runStandaloneTier(tierName, tests, scriptName, argv = process.argv.slice(2)) {
  const opts = parseStandaloneTierArgs(argv, scriptName)
  if (opts.help) {
    process.exit(0)
  }
  const res = await runTierSuite(tierName, tests, {
    surface: opts.surface,
    filter: opts.filter,
    quiet: opts.json,
  })
  if (opts.artifacts) {
    const outDir = path.resolve(opts.artifacts)
    fs.mkdirSync(outDir, { recursive: true })
    fs.writeFileSync(path.join(outDir, 'results.json'), JSON.stringify(res, null, 2) + '\n')
  }
  if (opts.json) {
    console.log(JSON.stringify(res, null, 2))
  } else {
    const label = tierName.replace(/^tier(\d+)/i, 'Tier $1')
    console.log(`\n${label} Summary: ${res.passed}/${res.total} passed, ${res.failed} failed`)
  }
  process.exit(res.failed === 0 && res.total > 0 ? 0 : 1)
}

export async function runTierSuite(tierName, tests, options = {}) {
  const filter = options.filter ? String(options.filter).toLowerCase() : null
  const surface = options.surface && options.surface !== 'all' ? String(options.surface).toLowerCase() : null

  const selected = tests.filter((t) => {
    if (filter) {
      const hay = `${t.id} ${t.area} ${t.title}`.toLowerCase()
      if (!hay.includes(filter)) return false
    }
    if (surface) {
      const sList = (t.surfaces || []).map((s) => s.toLowerCase())
      if (surface === 'desktop' && !sList.includes('electron') && !sList.includes('desktop')) return false
      if (surface !== 'desktop' && !sList.includes(surface)) return false
    }
    return true
  })

  const results = []
  for (const spec of selected) {
    const res = await runTestCase(spec)
    results.push(res)
    if (!options.quiet) {
      const tag = res.status === 'passed' ? 'PASS' : 'FAIL'
      const detail = res.status === 'failed' ? ` — ${String(res.error).split('\n')[0]}` : ''
      console.log(`[${tag}] ${res.id} (${res.durationMs}ms): ${res.title}${detail}`)
    }
  }

  const passed = results.filter((r) => r.status === 'passed').length
  const failed = results.filter((r) => r.status === 'failed').length
  return {
    tier: tierName,
    total: results.length,
    passed,
    failed,
    skipped: 0,
    tests: results,
  }
}
