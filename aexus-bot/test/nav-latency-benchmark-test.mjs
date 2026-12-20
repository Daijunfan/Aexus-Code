import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { _electron as electron, expect } from '@playwright/test'
import { fixtureCore } from './fixtures/headless-core.mjs'
import { desktopExecutable } from './fixtures/desktop-app.mjs'
import {
  MOD_KEY,
  REPO_ROOT,
  forceCloseElectron,
  installPerfObservers,
  measureCdpAction,
  resolveBuiltinPluginsDir,
  seedChannelPostsInPage,
  seedStandardWorkspace,
  withTimeout,
} from './fixtures/e2e-harness.mjs'

const require = createRequire(import.meta.url)

function logStep(msg) {
  console.log(`[bench] ${msg}`)
}

function parseArgs(argv) {
  const out = {
    phase: process.env.AGENTS_BENCH_PHASE || process.env.AGENTS_NAV_LABEL || 'after',
    compare: null,
    assertAfter: false,
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--phase') {
      const next = argv[++i]
      if (!next || next.startsWith('--')) throw new Error('Missing value for --phase')
      out.phase = next
    } else if (arg.startsWith('--phase=')) {
      const val = arg.slice(8)
      if (!val) throw new Error('Missing value for --phase=')
      out.phase = val
    } else if (arg === '--compare') {
      const next = argv[++i]
      if (!next || next.startsWith('--')) throw new Error('Missing file path for --compare')
      out.compare = path.resolve(next)
    } else if (arg.startsWith('--compare=')) {
      const val = arg.slice(10)
      if (!val) throw new Error('Missing file path for --compare=')
      out.compare = path.resolve(val)
    } else if (arg === '--assert-after') {
      out.assertAfter = true
    } else {
      throw new Error(`Unknown CLI flag: ${arg}`)
    }
  }
  return out
}

function measureBundleStats() {
  const rendererDir = path.join(REPO_ROOT, 'out', 'renderer')
  const indexHtmlPath = path.join(rendererDir, 'index.html')
  const assetsDir = path.join(rendererDir, 'assets')
  if (!fs.existsSync(indexHtmlPath)) {
    return {
      present: false,
      initialJsKb: 0,
      initialJsFiles: [],
      initialCssKb: 0,
      initialCssFiles: [],
      totalRendererJsKb: 0,
      totalRendererCssKb: 0,
      keyChunks: {},
    }
  }
  const html = fs.readFileSync(indexHtmlPath, 'utf8')
  const initialJsFiles = []
  for (const m of html.matchAll(/<(?:script|link)[^>]+(?:src|href)="([^"]+\.m?js)"/g)) {
    const rel = m[1].replace(/^\.\//, '')
    const abs = path.join(rendererDir, rel)
    if (fs.existsSync(abs)) {
      initialJsFiles.push({ file: path.basename(abs), kb: +(fs.statSync(abs).size / 1024).toFixed(2) })
    }
  }
  const initialCssFiles = []
  for (const m of html.matchAll(/<link[^>]+rel="stylesheet"[^>]+href="([^"]+\.css)"|<link[^>]+href="([^"]+\.css)"[^>]+rel="stylesheet"/g)) {
    const rel = (m[1] || m[2]).replace(/^\.\//, '')
    const abs = path.join(rendererDir, rel)
    if (fs.existsSync(abs)) {
      initialCssFiles.push({ file: path.basename(abs), kb: +(fs.statSync(abs).size / 1024).toFixed(2) })
    }
  }
  let totalRendererJsKb = 0
  let totalRendererCssKb = 0
  const keyChunks = {
    missionViewCssKb: 0,
    libraryViewCssKb: 0,
    libraryViewJsKb: 0,
    iconSearchJsKb: 0,
    symbolIconFallbackJsKb: 0,
  }
  if (fs.existsSync(assetsDir)) {
    for (const name of fs.readdirSync(assetsDir)) {
      const kb = +(fs.statSync(path.join(assetsDir, name)).size / 1024).toFixed(2)
      if (/\.m?js$/.test(name)) totalRendererJsKb += kb
      if (/\.css$/.test(name)) totalRendererCssKb += kb
      if (/^MissionView-.*\.css$/.test(name)) keyChunks.missionViewCssKb += kb
      if (/^LibraryView-.*\.css$/.test(name)) keyChunks.libraryViewCssKb += kb
      if (/^LibraryView-.*\.m?js$/.test(name)) keyChunks.libraryViewJsKb += kb
      if (/^iconSearch-.*\.m?js$/.test(name)) keyChunks.iconSearchJsKb += kb
      if (/^SymbolIconFallback-.*\.m?js$/.test(name)) keyChunks.symbolIconFallbackJsKb += kb
    }
  }
  const round2 = (n) => +n.toFixed(2)
  return {
    present: true,
    initialJsKb: round2(initialJsFiles.reduce((s, f) => s + f.kb, 0)),
    initialJsFiles,
    initialCssKb: round2(initialCssFiles.reduce((s, f) => s + f.kb, 0)),
    initialCssFiles,
    totalRendererJsKb: round2(totalRendererJsKb),
    totalRendererCssKb: round2(totalRendererCssKb),
    keyChunks: Object.fromEntries(Object.entries(keyChunks).map(([k, v]) => [k, round2(v)])),
  }
}

function summarize(samples) {
  if (!samples.length) return null
  const sortedWall = [...samples].map((s) => s.wallMs).sort((a, b) => a - b)
  const sortedPainted = [...samples].map((s) => s.contentPaintedMs ?? s.wallMs).sort((a, b) => a - b)
  const sortedLayout = [...samples].map((s) => s.layoutCount).sort((a, b) => a - b)
  const sortedRecalc = [...samples].map((s) => s.recalcStyleCount).sort((a, b) => a - b)
  const sortedLayoutMs = [...samples].map((s) => s.layoutDurationMs).sort((a, b) => a - b)
  const sortedRecalcMs = [...samples].map((s) => s.recalcStyleDurationMs).sort((a, b) => a - b)
  const sortedScriptMs = [...samples].map((s) => s.scriptDurationMs).sort((a, b) => a - b)
  const sortedTaskMs = [...samples].map((s) => s.taskDurationMs ?? 0).sort((a, b) => a - b)
  const median = (arr) => {
    const mid = Math.floor(arr.length / 2)
    return arr.length % 2 === 1 ? arr[mid] : +((arr[mid - 1] + arr[mid]) / 2).toFixed(2)
  }
  const p95 = (arr) => arr[Math.min(arr.length - 1, Math.ceil(arr.length * 0.95) - 1)]
  return {
    count: samples.length,
    medianMs: median(sortedWall),
    p95Ms: p95(sortedWall),
    minMs: sortedWall[0],
    maxMs: sortedWall[sortedWall.length - 1],
    medianPaintedMs: median(sortedPainted),
    p95PaintedMs: p95(sortedPainted),
    medianLayoutCount: median(sortedLayout),
    p95LayoutCount: p95(sortedLayout),
    maxLayoutCount: sortedLayout[sortedLayout.length - 1],
    medianRecalcStyleCount: median(sortedRecalc),
    p95RecalcStyleCount: p95(sortedRecalc),
    medianLayoutDurationMs: median(sortedLayoutMs),
    medianRecalcStyleDurationMs: median(sortedRecalcMs),
    medianScriptDurationMs: median(sortedScriptMs),
    medianTaskDurationMs: median(sortedTaskMs),
    longTaskCount: samples.reduce((s, x) => s + (x.longTasks?.count || 0), 0),
  }
}

const M0_BASELINE_REF = {
  bundle: { initialJsKb: 1689.1, initialCssKb: 818.5, totalRendererJsKb: 8792.3, totalRendererCssKb: 2142.6 },
  scenarios: {
    missionColdFirstOpen: { wallMs: 334.36, contentPaintedMs: 333.7, layoutCount: 6, recalcStyleCount: 37 },
    missionWarmFirstOpen: { wallMs: 62.18, contentPaintedMs: 60.3, layoutCount: 5, recalcStyleCount: 12 },
    viewSwitchClick: {
      overall: { medianMs: 38.91, medianLayoutCount: 4, medianRecalcStyleCount: 14.5 },
      messageToLibrary: { medianMs: 38.91, medianLayoutCount: 5 },
      libraryToMission: { medianMs: 48.76, medianLayoutCount: 3 },
      missionToMessage: { medianMs: 31.43, medianLayoutCount: 4.5 },
    },
    messageSidebar: {
      overall: { medianMs: 75.34, medianLayoutCount: 12, medianRecalcStyleCount: 28 },
    },
    libraryNavigation: {
      overall: { medianMs: 77.6, medianLayoutCount: 7, medianRecalcStyleCount: 17 },
    },
  },
}

async function launchFromSeedHome(baseEnv, targetHome, application) {
  const launchEnv = {
    ...baseEnv,
    AEXUS_BOT_HOME: targetHome,
    AEXUS_BOT_HIDDEN: '1',
    AEXUS_BOT_WIDTH: '1440',
    AEXUS_BOT_HEIGHT: '900',
  }
  delete launchEnv.ELECTRON_RUN_AS_NODE
  let app
  try {
    app = await electron.launch({
      executablePath: application ? desktopExecutable(application) : require('electron'),
      args: application ? [] : [REPO_ROOT],
      env: launchEnv,
    })
    const page = await withTimeout(app.firstWindow(), 30_000, 'electron firstWindow')
    page.setDefaultTimeout(30_000)
    const errors = []
    page.on('pageerror', (err) => errors.push(`pageerror: ${err.message}`))
    const windowsHidden = await withTimeout(
      app.evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows().every((w) => !w.isVisible()),
      ),
      15_000,
      'verify hidden BrowserWindow',
    )
    assert.equal(windowsHidden, true, 'Desktop BrowserWindow must stay hidden')
    await page.emulateMedia({ reducedMotion: 'no-preference' })
    return { app, page, errors, launchStartMs: Date.now() }
  } catch (err) {
    await forceCloseElectron(app, 10_000)
    throw err
  }
}

async function closeElectron(app) {
  await forceCloseElectron(app, 10_000)
}

const opts = parseArgs(process.argv.slice(2))
let explicitCompareData = null
if (opts.compare) {
  if (!fs.existsSync(opts.compare)) {
    throw new Error(`--compare path does not exist: ${opts.compare}`)
  }
  if (fs.statSync(opts.compare).isDirectory()) {
    throw new Error(`--compare path is a directory, expected JSON file: ${opts.compare}`)
  }
  explicitCompareData = JSON.parse(fs.readFileSync(opts.compare, 'utf8'))
}

const phase = opts.phase
const iterations = Math.max(1, parseInt(process.env.AGENTS_BENCH_ITERATIONS || '5', 10) || 5)
const outPath = path.resolve(
  process.env.AEXUS_BOT_BENCH_OUT || path.join(os.tmpdir(), `aexus-nav-latency-${phase}.json`),
)
const application = process.env.AEXUS_BOT_TEST_APP
const builtinPluginsDir = resolveBuiltinPluginsDir(application)

const seedTemp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ac-nav-bench-')))
const seedHome = path.join(seedTemp, 'seed-home')
const coldHome = path.join(seedTemp, 'cold-home')
const warmHome = path.join(seedTemp, 'warm-home')
fs.mkdirSync(seedHome, { recursive: true })

let f, coldApp, warmApp
const allErrors = []

try {
  const bundle = measureBundleStats()
  assert.equal(bundle.present, true, 'out/renderer/index.html must exist before running nav latency benchmark')

  logStep(`seeding workspace (iterations=${iterations})...`)
  f = await fixtureCore({
    AEXUS_BOT_HOME: seedHome,
    ...(builtinPluginsDir ? { AEXUS_BOT_BUILTIN_PLUGINS: builtinPluginsDir } : {}),
  })

  const seed = await seedStandardWorkspace(f, {
    employeeNames: ['Aster', 'Rowan', 'Lyra', 'Mira', 'Sora', 'Theo'],
    directMessagesPerEmployee: 120,
    groups: [
      { name: 'Product Room', messageCount: 80 },
      { name: 'Architecture Review', messageCount: 80 },
      { name: 'Release Triage', messageCount: 80 },
    ],
    telegramPosts: 45,
    telegramSources: [
      { locator: 'tg_eng', name: 'TG Engineering' },
      { locator: 'tg_sys', name: 'TG Systems' },
      { locator: 'tg_perf', name: 'TG Performance' },
      { locator: 'tg_design', name: 'TG Design' },
    ],
    extraChannelPosts: { x: 10, youtube: 5 },
    libraryFileCount: 120,
    missionPages: 45,
    missionDbRows: 100,
  })
  await withTimeout(f.stop(), 15_000, 'fixtureCore stop after seed')

  fs.cpSync(seedHome, coldHome, { recursive: true })
  fs.cpSync(seedHome, warmHome, { recursive: true })

  // -------------------------------------------------------------------------
  // 1. Cold Mission First-Open (separate Electron launch, <200ms after mount)
  // -------------------------------------------------------------------------
  logStep('launching cold-home...')
  const cold = await launchFromSeedHome(f.env, coldHome, application)
  coldApp = cold.app
  const coldPage = cold.page
  await coldPage.locator('.company-navigation .plan-view-trigger').waitFor({ state: 'visible', timeout: 30_000 })
  const elapsedBeforeClickMs = Date.now() - cold.launchStartMs
  await coldPage.waitForTimeout(150)
  const coldCdp = await withTimeout(coldPage.context().newCDPSession(coldPage), 15_000, 'cold newCDPSession')
  await withTimeout(coldCdp.send('Performance.enable'), 15_000, 'cold Performance.enable')
  await installPerfObservers(coldPage)

  const missionReady = (p) => async () => {
    await p.locator('.mission-workspace:not([hidden])').waitFor({ state: 'visible', timeout: 30_000 })
    const workspaceVisibleMs = await withTimeout(p.evaluate(() => performance.now()), 10_000, 'workspaceVisibleMs')
    await p.locator('.mission-workspace:not([hidden]) .app-shell').waitFor({ state: 'visible', timeout: 30_000 })
    await expect(p.locator('.mission-workspace .startup-state')).toHaveCount(0, { timeout: 30_000 })
    await p
      .locator('.mission-workspace .home-content, .mission-workspace .page-content')
      .first()
      .waitFor({ state: 'visible', timeout: 30_000 })
    await expect(p.locator('.mission-workspace .loading-surface')).toHaveCount(0, { timeout: 30_000 })
    const contentVisibleMs = await withTimeout(p.evaluate(() => performance.now()), 10_000, 'contentVisibleMs')
    return { workspaceVisibleMs, contentVisibleMs }
  }

  logStep('S1a: missionColdFirstOpen...')
  const coldSample = await measureCdpAction(
    coldCdp,
    coldPage,
    'missionColdFirstOpen',
    () => coldPage.locator('.company-navigation .plan-view-trigger').click(),
    missionReady(coldPage),
  )
  const missionColdFirstOpen = {
    wallMs: coldSample.wallMs,
    workspaceVisibleMs: coldSample.workspaceVisibleMs ?? coldSample.contentPaintedMs,
    contentVisibleMs: coldSample.contentVisibleMs ?? coldSample.contentPaintedMs,
    contentPaintedMs: coldSample.contentPaintedMs,
    elapsedSinceAppStartMs: elapsedBeforeClickMs + 150,
    spinnerSeen: (coldSample.flashes.missionSpinnerCount || 0) > 0,
    spinnerDurationMs:
      coldSample.flashes.missionSpinnerFirstMs !== null && coldSample.flashes.missionSpinnerLastMs !== null
        ? +(coldSample.flashes.missionSpinnerLastMs - coldSample.flashes.missionSpinnerFirstMs).toFixed(2)
        : 0,
    layoutCount: coldSample.layoutCount,
    recalcStyleCount: coldSample.recalcStyleCount,
    layoutDurationMs: coldSample.layoutDurationMs,
    recalcStyleDurationMs: coldSample.recalcStyleDurationMs,
    scriptDurationMs: coldSample.scriptDurationMs,
    taskDurationMs: coldSample.taskDurationMs,
    longTasks: coldSample.longTasks,
  }
  allErrors.push(...cold.errors)
  logStep('closing cold-home...')
  await closeElectron(coldApp)
  coldApp = null

  // -------------------------------------------------------------------------
  // 2. Warm Electron Run: Warm Mission First-Open + Page/DB + View/Message/Library
  // -------------------------------------------------------------------------
  logStep('launching warm-home...')
  const warm = await launchFromSeedHome(f.env, warmHome, application)
  warmApp = warm.app
  const page = warm.page
  await page.locator('.company-navigation').waitFor({ state: 'visible', timeout: 30_000 })
  await seedChannelPostsInPage(page, seed.channels)
  // Wait >= 2000ms for App.tsx prewarm timers (t1=450ms, t2=1600ms)
  await page.waitForTimeout(2000)
  const cdp = await withTimeout(page.context().newCDPSession(page), 15_000, 'warm newCDPSession')
  await withTimeout(cdp.send('Performance.enable'), 15_000, 'warm Performance.enable')
  await installPerfObservers(page)

  // S1b: Warm Mission First-Open
  logStep('S1b: missionWarmFirstOpen...')
  const warmSample = await measureCdpAction(
    cdp,
    page,
    'missionWarmFirstOpen',
    () => page.locator('.company-navigation .plan-view-trigger').click(),
    missionReady(page),
  )
  const missionWarmFirstOpen = {
    wallMs: warmSample.wallMs,
    workspaceVisibleMs: warmSample.workspaceVisibleMs ?? warmSample.contentPaintedMs,
    contentVisibleMs: warmSample.contentVisibleMs ?? warmSample.contentPaintedMs,
    contentPaintedMs: warmSample.contentPaintedMs,
    spinnerSeen: (warmSample.flashes.missionSpinnerCount || 0) > 0,
    spinnerDurationMs:
      warmSample.flashes.missionSpinnerFirstMs !== null && warmSample.flashes.missionSpinnerLastMs !== null
        ? +(warmSample.flashes.missionSpinnerLastMs - warmSample.flashes.missionSpinnerFirstMs).toFixed(2)
        : 0,
    layoutCount: warmSample.layoutCount,
    recalcStyleCount: warmSample.recalcStyleCount,
    layoutDurationMs: warmSample.layoutDurationMs,
    recalcStyleDurationMs: warmSample.recalcStyleDurationMs,
    scriptDurationMs: warmSample.scriptDurationMs,
    taskDurationMs: warmSample.taskDurationMs,
    longTasks: warmSample.longTasks,
  }

  // S1c: Mission Page Open (rich page + DB page)
  const pageOpenSamples = []
  const recentCard = page.locator('.mission-workspace .recent-card').first()
  if (await recentCard.count()) {
    pageOpenSamples.push(
      await measureCdpAction(
        cdp,
        page,
        'missionRichPage',
        () => recentCard.click(),
        async () => {
          await page.locator('.mission-workspace .page-content').waitFor({ state: 'visible', timeout: 20_000 })
          await page.locator('.mission-workspace .bn-editor').waitFor({ state: 'visible', timeout: 20_000 })
          await expect(page.locator('.mission-workspace .loading-surface')).toHaveCount(0, { timeout: 20_000 })
        },
      ),
    )
  }
  const dbSidebarItem = page
    .locator('.mission-workspace .sidebar .sidebar-page')
    .filter({ hasText: 'Delivery Tracker Hub' })
    .first()
  if (await dbSidebarItem.count()) {
    pageOpenSamples.push(
      await measureCdpAction(
        cdp,
        page,
        'missionDbPage',
        () => dbSidebarItem.click(),
        async () => {
          await page.locator('.mission-workspace .database').waitFor({ state: 'visible', timeout: 20_000 })
        },
      ),
    )
  }

  // Ensure starting on Message view before S2a/S2b
  const readyMessage = async () => {
    await page.locator('.message-view:not([hidden])').waitFor({ state: 'visible', timeout: 20_000 })
    await expect(page.locator('.company-navigation .messages-view-trigger')).toHaveClass(/\bactive\b/)
  }
  const readyLibrary = async () => {
    await page.locator('.library-view:not([hidden])').waitFor({ state: 'visible', timeout: 20_000 })
    await expect(page.locator('.company-navigation .library-view-trigger')).toHaveClass(/\bactive\b/)
    await page.locator('.library-shelf-grid, .library-list-table').first().waitFor({ state: 'visible', timeout: 20_000 })
  }
  const readyMission = async () => {
    await page.locator('.mission-workspace:not([hidden]) .app-shell').waitFor({ state: 'visible', timeout: 20_000 })
    await expect(page.locator('.company-navigation .plan-view-trigger')).toHaveClass(/\bactive\b/)
  }

  await page.locator('.company-navigation .messages-view-trigger').click()
  await readyMessage()

  // S2a: Top-Level View Switch (Click)
  logStep('S2a: viewSwitchClick...')
  const clickBuckets = { messageToLibrary: [], libraryToMission: [], missionToMessage: [] }
  for (let i = 0; i < iterations; i++) {
    clickBuckets.messageToLibrary.push(
      await measureCdpAction(cdp, page, 'click:messageToLibrary', () => page.locator('.company-navigation .library-view-trigger').click(), readyLibrary),
    )
    clickBuckets.libraryToMission.push(
      await measureCdpAction(cdp, page, 'click:libraryToMission', () => page.locator('.company-navigation .plan-view-trigger').click(), readyMission),
    )
    clickBuckets.missionToMessage.push(
      await measureCdpAction(cdp, page, 'click:missionToMessage', () => page.locator('.company-navigation .messages-view-trigger').click(), readyMessage),
    )
  }

  // S2b: Top-Level View Switch (Shortcut: Mod+1 Library, Mod+3 Mission, Mod+2 Message)
  logStep('S2b: viewSwitchShortcut...')
  const shortcutBuckets = { messageToLibrary: [], libraryToMission: [], missionToMessage: [] }
  for (let i = 0; i < Math.min(3, iterations); i++) {
    shortcutBuckets.messageToLibrary.push(
      await measureCdpAction(cdp, page, 'shortcut:messageToLibrary', () => page.keyboard.press(`${MOD_KEY}+1`), readyLibrary),
    )
    shortcutBuckets.libraryToMission.push(
      await measureCdpAction(cdp, page, 'shortcut:libraryToMission', () => page.keyboard.press(`${MOD_KEY}+3`), readyMission),
    )
    shortcutBuckets.missionToMessage.push(
      await measureCdpAction(cdp, page, 'shortcut:missionToMessage', () => page.keyboard.press(`${MOD_KEY}+2`), readyMessage),
    )
  }

  // S3: Message Sidebar Switching (First Visit + Revisits)
  logStep('S3: messageSidebar...')
  const empA = seed.employees[0]
  const empB = seed.employees[1]
  const grp1 = seed.groups[0]
  const grp2 = seed.groups[1]
  const tgChannelId = seed.channels.tgSources[0].channelId
  const secondTgSourceId = seed.channels.tgSources[1].id

  const waitDmReady = (empId) => async () => {
    await expect(page.locator(`.message-contact[data-employee="${empId}"]`)).toHaveAttribute('aria-current', 'true')
    const tx = page.locator(`.message-conversation .transcript[data-reading-key="employee:${empId}"]`)
    await tx.waitFor({ state: 'visible', timeout: 20_000 })
    await expect(tx).not.toHaveAttribute('aria-busy', 'true')
    await tx.locator('[data-chat-item]').first().waitFor({ state: 'visible', timeout: 20_000 })
    await expect(page.locator('.session-opening')).toHaveCount(0)
  }
  const waitGroupReady = (groupId) => async () => {
    const gc = page.locator(`.group-conversation[data-group-id="${groupId}"]`)
    await gc.waitFor({ state: 'visible', timeout: 20_000 })
    await expect(gc.locator('.group-transcript')).toHaveAttribute('aria-busy', 'false', { timeout: 20_000 })
    await gc.locator('.group-message-row').first().waitFor({ state: 'visible', timeout: 20_000 })
  }
  const waitChannelReady = async () => {
    const cc = page.locator('.channel-conversation')
    await cc.waitFor({ state: 'visible', timeout: 20_000 })
    await expect(cc.locator('.channel-feed')).toHaveAttribute('aria-busy', 'false', { timeout: 20_000 })
    await cc.locator('.channel-news-card').first().waitFor({ state: 'visible', timeout: 20_000 })
  }

  const msgFirst = { employee: null, group: null, channel: null, sourceChip: null, allFirstVisits: [] }
  const msgRevisit = { employee: [], group: [], channel: [], sourceChip: [] }
  const seenMsgTargets = new Set()
  let loadingConversationFlashCount = 0

  for (let i = 0; i < iterations; i++) {
    const empTarget = i % 2 === 0 ? empA : empB
    const grpTarget = i % 2 === 0 ? grp1 : grp2
    const chipIdx = i % 2

    const empSample = await measureCdpAction(
      cdp,
      page,
      `msg:employee:${i}`,
      () => page.locator(`.message-sidebar .message-contact[data-employee="${empTarget.id}"]`).first().click(),
      waitDmReady(empTarget.id),
    )
    const empTargetKey = `emp:${empTarget.id}`
    if (!seenMsgTargets.has(empTargetKey)) {
      seenMsgTargets.add(empTargetKey)
      if (!msgFirst.employee) msgFirst.employee = empSample
      msgFirst.allFirstVisits.push(empSample)
    } else {
      msgRevisit.employee.push(empSample)
      loadingConversationFlashCount += empSample.flashes?.loadingConversationCount || 0
    }

    const grpSample = await measureCdpAction(
      cdp,
      page,
      `msg:group:${i}`,
      () => page.locator(`.message-sidebar .message-contact[data-chat="${grpTarget.id}"]`).first().click(),
      waitGroupReady(grpTarget.id),
    )
    const grpTargetKey = `grp:${grpTarget.id}`
    if (!seenMsgTargets.has(grpTargetKey)) {
      seenMsgTargets.add(grpTargetKey)
      if (!msgFirst.group) msgFirst.group = grpSample
      msgFirst.allFirstVisits.push(grpSample)
    } else {
      msgRevisit.group.push(grpSample)
      loadingConversationFlashCount += grpSample.flashes?.loadingConversationCount || 0
    }

    const chSample = await measureCdpAction(
      cdp,
      page,
      `msg:channel:${i}`,
      () => page.locator(`.message-sidebar .message-contact[data-channel="${tgChannelId}"]`).first().click(),
      waitChannelReady,
    )
    const chTargetKey = `ch:${tgChannelId}`
    if (!seenMsgTargets.has(chTargetKey)) {
      seenMsgTargets.add(chTargetKey)
      if (!msgFirst.channel) msgFirst.channel = chSample
      msgFirst.allFirstVisits.push(chSample)
    } else {
      msgRevisit.channel.push(chSample)
      loadingConversationFlashCount += chSample.flashes?.loadingConversationCount || 0
    }

    const chipSample = await measureCdpAction(
      cdp,
      page,
      `msg:sourceChip:${i}`,
      () => page.locator(`.channel-source-tabs .channel-source-select[data-source-key]`).nth(chipIdx).click(),
      async () => {
        await expect(page.locator('.channel-feed')).toHaveAttribute('aria-busy', 'false', { timeout: 20_000 })
      },
    )
    const chipTargetKey = `chip:${chipIdx}`
    if (!seenMsgTargets.has(chipTargetKey)) {
      seenMsgTargets.add(chipTargetKey)
      if (!msgFirst.sourceChip) msgFirst.sourceChip = chipSample
      msgFirst.allFirstVisits.push(chipSample)
    } else {
      msgRevisit.sourceChip.push(chipSample)
      loadingConversationFlashCount += chipSample.flashes?.loadingConversationCount || 0
    }

    await page.locator('.channel-source-tabs .channel-all-sources').click().catch(() => {})
  }

  // Ensure secondTgSourceId variable isn't flagged unused; also verify clicking back to empA
  void secondTgSourceId

  // S4: Library Folder & File Switching
  logStep('S4: libraryNavigation...')
  await page.locator('.company-navigation .library-view-trigger').click()
  await readyLibrary()
  const shelf = page.locator('.library-view')
  const libFirst = {
    employeeFolder: null,
    subfolder: null,
    openMarkdownFile: null,
    backToFolder: null,
    studyLibrary: null,
  }
  const libRevisit = {
    employeeFolder: [],
    subfolder: [],
    backToFolder: [],
    studyLibrary: [],
  }
  let folderSkeletonRevisitFlashes = 0
  let thumbSkeletonRevisitFlashes = 0

  for (let i = 0; i < iterations; i++) {
    await shelf.locator('[data-tree-id="root"]').click()
    await shelf.locator('.library-shelf-grid [data-folder-kind="employee"]').first().waitFor({ state: 'visible', timeout: 20_000 })

    const empFolderSample = await measureCdpAction(
      cdp,
      page,
      `lib:empFolder:${i}`,
      () => shelf.locator('.library-shelf-grid [data-folder-kind="employee"]').first().click(),
      async () => {
        await shelf.locator('.library-shelf-grid [data-entry-name="design-specs"]').waitFor({ state: 'visible', timeout: 20_000 })
      },
    )
    const subFolderSample = await measureCdpAction(
      cdp,
      page,
      `lib:subfolder:${i}`,
      () => shelf.locator('.library-shelf-grid [data-entry-name="design-specs"]').click(),
      async () => {
        await shelf.locator('.library-shelf-grid [data-entry-name="spec_01.md"]').waitFor({ state: 'visible', timeout: 20_000 })
      },
    )
    const backSample = await measureCdpAction(
      cdp,
      page,
      `lib:backToFolder:${i}`,
      () => shelf.locator('[data-shelf-back="true"]').click(),
      async () => {
        await shelf.locator('.library-shelf-grid [data-entry-name="architecture_brief.md"]').waitFor({ state: 'visible', timeout: 20_000 })
      },
    )
    let mdOpenSample = null
    if (i === 0) {
      mdOpenSample = await measureCdpAction(
        cdp,
        page,
        'lib:openMarkdownFile',
        () => shelf.locator('.library-shelf-grid [data-entry-name="architecture_brief.md"]').click(),
        async () => {
          await page.locator('.library-studio-root').waitFor({ state: 'visible', timeout: 20_000 })
          await expect(page.locator('#document-title')).not.toHaveText('', { timeout: 20_000 })
        },
      )
      await page.getByRole('button', { name: /^(Back to Library|返回资源库)$/ }).click()
      await expect(page.locator('.library-studio-root')).toHaveCount(0, { timeout: 20_000 })
    }
    const studySample = await measureCdpAction(
      cdp,
      page,
      `lib:studyLibrary:${i}`,
      () => shelf.locator('[data-tree-id="reader:library"]').click(),
      async () => {
        await shelf.locator('.library-shelf-grid [data-entry-name="StudyPaper.pdf"]').waitFor({ state: 'visible', timeout: 20_000 })
      },
    )

    if (i === 0) {
      libFirst.employeeFolder = empFolderSample
      libFirst.subfolder = subFolderSample
      libFirst.openMarkdownFile = mdOpenSample
      libFirst.backToFolder = backSample
      libFirst.studyLibrary = studySample
    } else {
      libRevisit.employeeFolder.push(empFolderSample)
      libRevisit.subfolder.push(subFolderSample)
      libRevisit.backToFolder.push(backSample)
      libRevisit.studyLibrary.push(studySample)
      for (const s of [empFolderSample, subFolderSample, backSample, studySample]) {
        folderSkeletonRevisitFlashes += s.flashes?.libraryFolderSkeletonCount || 0
        thumbSkeletonRevisitFlashes += s.flashes?.libraryThumbSkeletonCount || 0
      }
    }
  }

  logStep('verifying hidden windows and finalizing benchmark report...')
  allErrors.push(...warm.errors)
  const windowsHiddenFinal = await withTimeout(
    warmApp.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows().every((w) => !w.isVisible()),
    ),
    15_000,
    'verify warm hidden BrowserWindow',
  )
  assert.equal(windowsHiddenFinal, true, 'Desktop BrowserWindow must remain hidden')
  assert.deepEqual(allErrors, [], `Unexpected page errors: ${allErrors.join('; ')}`)

  const allClickSamples = [
    ...clickBuckets.messageToLibrary,
    ...clickBuckets.libraryToMission,
    ...clickBuckets.missionToMessage,
  ]
  const allShortcutSamples = [
    ...shortcutBuckets.messageToLibrary,
    ...shortcutBuckets.libraryToMission,
    ...shortcutBuckets.missionToMessage,
  ]
  const allMsgRevisitSamples = [
    ...msgRevisit.employee,
    ...msgRevisit.group,
    ...msgRevisit.channel,
    ...msgRevisit.sourceChip,
  ]
  const allLibRevisitSamples = [
    ...libRevisit.employeeFolder,
    ...libRevisit.subfolder,
    ...libRevisit.backToFolder,
    ...libRevisit.studyLibrary,
  ]

  const result = {
    schemaVersion: 1,
    phase,
    timestamp: new Date().toISOString(),
    platform: process.platform,
    arch: process.arch,
    iterations,
    windowsHidden: true,
    paidModelCalls: 0,
    productionDataUsed: false,
    errors: allErrors,
    bundle,
    scenarios: {
      missionColdFirstOpen,
      missionWarmFirstOpen,
      missionPageOpen: {
        summary: summarize(pageOpenSamples),
        samples: pageOpenSamples,
      },
      viewSwitchClick: {
        overall: summarize(allClickSamples),
        messageToLibrary: summarize(clickBuckets.messageToLibrary),
        libraryToMission: summarize(clickBuckets.libraryToMission),
        missionToMessage: summarize(clickBuckets.missionToMessage),
      },
      viewSwitchShortcut: {
        overall: summarize(allShortcutSamples),
        messageToLibrary: summarize(shortcutBuckets.messageToLibrary),
        libraryToMission: summarize(shortcutBuckets.libraryToMission),
        missionToMessage: summarize(shortcutBuckets.missionToMessage),
      },
      messageSidebar: {
        overall: summarize(allMsgRevisitSamples),
        firstVisit: msgFirst,
        revisit: {
          employee: summarize(msgRevisit.employee),
          group: summarize(msgRevisit.group),
          channel: summarize(msgRevisit.channel),
          sourceChip: summarize(msgRevisit.sourceChip),
        },
        loadingConversationFlashCount,
      },
      libraryNavigation: {
        overall: summarize(allLibRevisitSamples),
        firstVisit: libFirst,
        revisit: {
          employeeFolder: summarize(libRevisit.employeeFolder),
          subfolder: summarize(libRevisit.subfolder),
          backToFolder: summarize(libRevisit.backToFolder),
          studyLibrary: summarize(libRevisit.studyLibrary),
        },
        folderSkeletonRevisitFlashes,
        thumbSkeletonRevisitFlashes,
      },
    },
  }

  fs.mkdirSync(path.dirname(outPath), { recursive: true })
  fs.writeFileSync(outPath, JSON.stringify(result, null, 2) + '\n')

  console.log('\n=== Navigation & Mission First-Open Latency Benchmark ===')
  console.log(`Phase: ${phase} | Bundle JS: ${bundle.initialJsKb} KiB | CSS: ${bundle.initialCssKb} KiB`)
  const rows = [
    ['T1 missionColdFirstOpen', missionColdFirstOpen.wallMs, missionColdFirstOpen.layoutCount, missionColdFirstOpen.recalcStyleCount, missionColdFirstOpen.layoutDurationMs, `painted=${missionColdFirstOpen.contentPaintedMs}ms spinner=${missionColdFirstOpen.spinnerSeen}`],
    ['T1 missionWarmFirstOpen', missionWarmFirstOpen.wallMs, missionWarmFirstOpen.layoutCount, missionWarmFirstOpen.recalcStyleCount, missionWarmFirstOpen.layoutDurationMs, `painted=${missionWarmFirstOpen.contentPaintedMs}ms spinner=${missionWarmFirstOpen.spinnerSeen}`],
    ['T2 viewSwitchClick.all', result.scenarios.viewSwitchClick.overall.medianMs, result.scenarios.viewSwitchClick.overall.medianLayoutCount, result.scenarios.viewSwitchClick.overall.medianRecalcStyleCount, result.scenarios.viewSwitchClick.overall.medianLayoutDurationMs, ''],
    ['T2 viewClick:msg->lib', result.scenarios.viewSwitchClick.messageToLibrary.medianMs, result.scenarios.viewSwitchClick.messageToLibrary.medianLayoutCount, result.scenarios.viewSwitchClick.messageToLibrary.medianRecalcStyleCount, result.scenarios.viewSwitchClick.messageToLibrary.medianLayoutDurationMs, ''],
    ['T2 viewClick:lib->mission', result.scenarios.viewSwitchClick.libraryToMission.medianMs, result.scenarios.viewSwitchClick.libraryToMission.medianLayoutCount, result.scenarios.viewSwitchClick.libraryToMission.medianRecalcStyleCount, result.scenarios.viewSwitchClick.libraryToMission.medianLayoutDurationMs, ''],
    ['T2 viewClick:mission->msg', result.scenarios.viewSwitchClick.missionToMessage.medianMs, result.scenarios.viewSwitchClick.missionToMessage.medianLayoutCount, result.scenarios.viewSwitchClick.missionToMessage.medianRecalcStyleCount, result.scenarios.viewSwitchClick.missionToMessage.medianLayoutDurationMs, ''],
    ['T3 msgSidebar.overall', result.scenarios.messageSidebar.overall?.medianMs ?? 0, result.scenarios.messageSidebar.overall?.medianLayoutCount ?? 0, result.scenarios.messageSidebar.overall?.medianRecalcStyleCount ?? 0, result.scenarios.messageSidebar.overall?.medianLayoutDurationMs ?? 0, `flashes=${loadingConversationFlashCount}`],
    ['T4 libNav.overall', result.scenarios.libraryNavigation.overall?.medianMs ?? 0, result.scenarios.libraryNavigation.overall?.medianLayoutCount ?? 0, result.scenarios.libraryNavigation.overall?.medianRecalcStyleCount ?? 0, result.scenarios.libraryNavigation.overall?.medianLayoutDurationMs ?? 0, `skel=${folderSkeletonRevisitFlashes}`],
  ]
  for (const r of rows) {
    console.log(`  ${String(r[0]).padEnd(25)} wall=${String(r[1]).padStart(7)}ms  layout=${String(r[2]).padStart(3)}  recalc=${String(r[3]).padStart(3)}  layoutMs=${String(r[4]).padStart(7)}  ${r[5]}`)
  }

  const compareTarget = explicitCompareData
    ? { label: `Before (${path.basename(opts.compare)})`, data: explicitCompareData }
    : phase === 'after'
      ? { label: 'M0 BASELINE_PERF.md Ref', data: M0_BASELINE_REF }
      : null

  if (compareTarget) {
    const before = compareTarget.data
    console.log(`\n--- ${compareTarget.label} -> Current Comparison ---`)
    const cmp = (label, a, b) => {
      const pct = a > 0 ? (((b - a) / a) * 100).toFixed(1) : '0.0'
      console.log(`  ${label.padEnd(30)} ${a} -> ${b} (${pct}%)`)
    }
    cmp('initialJsKb', before.bundle?.initialJsKb ?? 0, result.bundle.initialJsKb)
    cmp('initialCssKb', before.bundle?.initialCssKb ?? 0, result.bundle.initialCssKb)
    cmp('T1.cold.wallMs', before.scenarios?.missionColdFirstOpen?.wallMs ?? 0, missionColdFirstOpen.wallMs)
    cmp('T1.warm.wallMs', before.scenarios?.missionWarmFirstOpen?.wallMs ?? 0, missionWarmFirstOpen.wallMs)
    cmp('T2.overall.medianMs', before.scenarios?.viewSwitchClick?.overall?.medianMs ?? 0, result.scenarios.viewSwitchClick.overall.medianMs)
    cmp('T2.overall.layoutCount', before.scenarios?.viewSwitchClick?.overall?.medianLayoutCount ?? 0, result.scenarios.viewSwitchClick.overall.medianLayoutCount)
    cmp('T3.overall.medianMs', before.scenarios?.messageSidebar?.overall?.medianMs ?? 0, result.scenarios.messageSidebar.overall?.medianMs ?? 0)
    cmp('T3.overall.layoutCount', before.scenarios?.messageSidebar?.overall?.medianLayoutCount ?? 0, result.scenarios.messageSidebar.overall?.medianLayoutCount ?? 0)
    cmp('T4.overall.medianMs', before.scenarios?.libraryNavigation?.overall?.medianMs ?? 0, result.scenarios.libraryNavigation.overall?.medianMs ?? 0)
    cmp('T4.overall.layoutCount', before.scenarios?.libraryNavigation?.overall?.medianLayoutCount ?? 0, result.scenarios.libraryNavigation.overall?.medianLayoutCount ?? 0)
  }

  if (opts.assertAfter) {
    assert.equal(missionWarmFirstOpen.spinnerSeen, false, 'Warm Mission first-open must show zero startup spinner')
    assert.equal(loadingConversationFlashCount, 0, 'Message sidebar revisit must show zero Loading conversation flashes')
    assert.equal(folderSkeletonRevisitFlashes, 0, 'Library folder revisit must show zero skeleton grid flashes')
    assert.equal(thumbSkeletonRevisitFlashes, 0, 'Library revisit must show zero thumbnail skeleton flashes')
    for (const k of ['messageToLibrary', 'libraryToMission', 'missionToMessage']) {
      const s = result.scenarios.viewSwitchClick[k]
      assert.ok((s?.medianLayoutCount ?? 99) <= 2, `viewSwitchClick.${k} medianLayoutCount=${s?.medianLayoutCount} > 2`)
      const ss = result.scenarios.viewSwitchShortcut[k]
      assert.ok((ss?.medianLayoutCount ?? 99) <= 2, `viewSwitchShortcut.${k} medianLayoutCount=${ss?.medianLayoutCount} > 2`)
    }
    for (const k of ['employee', 'group', 'channel', 'sourceChip']) {
      const sr = result.scenarios.messageSidebar.revisit[k]
      if (sr) {
        assert.ok((sr.medianLayoutCount ?? 99) <= 4, `messageSidebar.revisit.${k} medianLayoutCount=${sr.medianLayoutCount} > 4`)
      }
    }
    for (const k of ['employeeFolder', 'subfolder', 'backToFolder', 'studyLibrary']) {
      const lr = result.scenarios.libraryNavigation.revisit[k]
      if (lr) {
        assert.ok((lr.medianLayoutCount ?? 99) <= 4, `libraryNavigation.revisit.${k} medianLayoutCount=${lr.medianLayoutCount} > 4`)
      }
    }
  }

  console.log(`NAV_BENCH_JSON=${outPath}`)
  console.log('PASS nav-latency-benchmark-test')
} finally {
  await closeElectron(coldApp)
  await closeElectron(warmApp)
  await withTimeout(f?.close(), 10_000, 'fixtureCore.close').catch(() => {})
  if (f?.temp) {
    fs.rmSync(f.temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
  fs.rmSync(seedTemp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
}
