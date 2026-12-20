import assert from 'node:assert/strict'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { chromium, _electron as electron, expect } from '@playwright/test'
import { fixtureCore } from './headless-core.mjs'
import { desktopExecutable } from './desktop-app.mjs'

const require = createRequire(import.meta.url)
export const REPO_ROOT = path.resolve(import.meta.dirname, '../..')
export const MOD_KEY = process.platform === 'darwin' ? 'Meta' : 'Control'
export const CANONICAL_THEMES = ['white', 'light', 'space', 'black', 'midnight', 'sage']
export const DARK_THEMES = new Set(['space', 'black', 'midnight', 'sage'])

export function defaultArtifactsDir(name) {
  const dir = process.env.AEXUS_BOT_TEST_ARTIFACTS
    ? path.resolve(process.env.AEXUS_BOT_TEST_ARTIFACTS)
    : path.join(os.tmpdir(), `aexus-e2e-${name}`)
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

export async function findFreePort() {
  const server = net.createServer()
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  await new Promise((resolve) => server.close(resolve))
  return port
}

export function withTimeout(promise, ms, label = 'operation') {
  let timer
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Timeout after ${ms}ms (${label})`)), ms)
  })
  return Promise.race([
    Promise.resolve(promise).finally(() => clearTimeout(timer)),
    timeoutPromise,
  ])
}

export function resolveBuiltinPluginsDir(application) {
  if (!application || typeof application !== 'string') return null
  const normalized = application.trim().replace(/\/+$/, '')
  if (!normalized) return null
  let bundleRoot = null
  if (normalized.endsWith('.app')) {
    bundleRoot = normalized
  } else {
    const appIdx = normalized.indexOf('.app/')
    if (appIdx >= 0) {
      bundleRoot = normalized.slice(0, appIdx + 4)
    }
  }
  if (!bundleRoot || !fs.existsSync(bundleRoot)) return null
  const pluginsDir = path.join(bundleRoot, 'Contents', 'Resources', 'plugins')
  return fs.existsSync(pluginsDir) ? pluginsDir : null
}

export async function forceCloseElectron(app, timeoutMs = 10_000) {
  if (!app) return
  let pid = null
  try {
    pid = app.process()?.pid ?? null
  } catch {}
  await withTimeout(
    app.evaluate(({ BrowserWindow }) => {
      for (const w of BrowserWindow.getAllWindows()) w.webContents.forcefullyCrashRenderer()
    }),
    3_000,
    'forcefullyCrashRenderer',
  ).catch(() => {})
  try {
    await withTimeout(app.close(), timeoutMs, 'electron app.close()')
  } catch {
    if (pid) {
      try {
        process.kill(pid, 'SIGKILL')
      } catch {}
    }
  }
}

export async function waitDoubleRaf(page, timeoutMs = 15_000) {
  await withTimeout(
    page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))),
    timeoutMs,
    'waitDoubleRaf',
  )
}

export async function createMinimalPdfBytes(title = 'Aexus Systems Review', pageCount = 2) {
  const { PDFDocument, StandardFonts, rgb } = require('pdf-lib')
  const pdf = await PDFDocument.create()
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold)
  const regular = await pdf.embedFont(StandardFonts.Helvetica)
  for (let p = 1; p <= pageCount; p++) {
    const sheet = pdf.addPage([595.28, 841.89])
    sheet.drawRectangle({ x: 0, y: 720, width: 595.28, height: 122, color: rgb(0.95, 0.96, 0.99) })
    sheet.drawText(title, { x: 42, y: 785, size: 20, font: bold, color: rgb(0.1, 0.12, 0.18) })
    sheet.drawText(`Page ${p} — Distributed Client Craft & Performance`, {
      x: 42,
      y: 752,
      size: 12,
      font: regular,
      color: rgb(0.28, 0.32, 0.4),
    })
    for (let i = 0; i < 16; i++) {
      sheet.drawLine({
        start: { x: 42, y: 680 - i * 26 },
        end: { x: 550, y: 680 - i * 26 },
        thickness: 0.6,
        color: rgb(0.82, 0.84, 0.88),
      })
    }
  }
  return Buffer.from(await pdf.save())
}

export function createMinimalPngBytes(width = 160, height = 100, fill = '#3b6fd4') {
  const { createCanvas } = require('@napi-rs/canvas')
  const canvas = createCanvas(width, height)
  const ctx = canvas.getContext('2d')
  ctx.fillStyle = fill
  ctx.fillRect(0, 0, width, height)
  ctx.fillStyle = '#ffffff'
  ctx.fillRect(16, 16, width - 32, height - 32)
  return canvas.toBuffer('image/png')
}

export function writeDirectMessages(homeDir, empId, entries) {
  const directDir = path.join(homeDir, 'direct')
  fs.mkdirSync(directDir, { recursive: true })
  const normalized = entries.map((entry, idx) => {
    const sequence = entry.sequence ?? idx + 1
    const createdAt = entry.createdAt ?? Date.now() - (entries.length - idx) * 60_000
    const clientMessageId = entry.clientMessageId ?? `seed-dm-${empId}-${sequence}`
    return {
      id: entry.id ?? `dm-${empId}-${sequence}`,
      sequence,
      createdAt,
      author: entry.author ?? (idx % 2 === 0 ? { kind: 'operator' } : { kind: 'agent', employeeId: empId }),
      text: entry.text ?? `Direct message #${sequence}`,
      attachments: entry.attachments ?? [],
      ...(entry.visualCards ? { visualCards: entry.visualCards } : {}),
      ...(entry.reply ? { reply: entry.reply } : {}),
      clientMessageId,
      fingerprint: entry.fingerprint ?? `fp-${empId}-${sequence}`,
    }
  })
  const payload = {
    version: 1,
    revision: 1,
    readSequence: Math.max(0, normalized.length - 2),
    entries: normalized,
  }
  fs.writeFileSync(path.join(directDir, `${empId}.json`), JSON.stringify(payload))
  return payload
}

export async function seedChannelPostsInPage(page, channelSeed, timeoutMs = 25_000) {
  const posts = channelSeed?.pendingPosts || []
  if (!posts.length) return
  await withTimeout(
    page.evaluate(async (items) => {
      for (const item of items) {
        await window.agents.call('channel.publish', item)
      }
    }, posts),
    timeoutMs,
    'seedChannelPostsInPage',
  )
}

export async function seedStandardWorkspace(f, opts = {}) {
  const {
    employeeNames = ['Aster', 'Rowan', 'Lyra'],
    directMessagesPerEmployee = 14,
    groups: groupSpecs = [{ name: 'Product Room', messageCount: 16 }],
    telegramPosts = 14,
    telegramSources = [
      { locator: 'tg_eng_dispatch', name: 'Systems Dispatch' },
      { locator: 'tg_design_notes', name: 'Interface Notes' },
    ],
    extraChannelPosts = { x: 4, youtube: 2 },
    publishChannelsToCore = false,
    libraryFileCount = 12,
    includeHeavyInspectorFile = true,
    includeBinaryLibraryFile = true,
    studyTitle = 'E2E Systems Study',
    missionPages = 6,
    missionDbRows = 12,
  } = opts

  const coreCall = async (cmd, args = {}) => {
    const res = await f.request(null, cmd, args)
    assert.ok(res.ok, `${cmd}: ${res.error}`)
    return res.data
  }

  await coreCall('settings.set', { language: 'en', theme: 'white' })

  const employees = []
  for (const name of employeeNames) {
    employees.push(await f.create(name))
  }
  const empA = employees[0]
  const empB = employees[1] ?? empA
  const tokenA = await f.token(empA.id)
  const tokenB = await f.token(empB.id)

  // Groups via chat.create + agent-token chat.post (zero LLM calls)
  const groups = []
  const memberIds = employees.map((e) => e.id)
  for (let gIdx = 0; gIdx < groupSpecs.length; gIdx++) {
    const spec = groupSpecs[gIdx]
    const group = await coreCall('chat.create', {
      name: spec.name,
      members: memberIds,
    })
    const count = spec.messageCount ?? 10
    for (let m = 0; m < count; m++) {
      const tok = m % 2 === 0 ? tokenA : tokenB
      const res = await f.request(tok, 'chat.post', {
        id: group.id,
        text: `${spec.name} update #${m + 1}: compositor motion and state cache verification.`,
        clientMessageId: `seed-grp-${gIdx}-${m + 1}`,
      })
      assert.ok(res.ok, `chat.post failed: ${res.error}`)
    }
    groups.push(group)
  }

  // Channels via channel.source-add + pending channel.publish specs
  // Note: channel-persistence.ts clears unsaved posts across Core restarts, so
  // launchIsolatedApp (or seedChannelPostsInPage) publishes pendingPosts inside
  // the active Core session after launch.
  const now = Date.now()
  const tgSources = []
  const pendingPosts = []
  for (const src of telegramSources) {
    tgSources.push(
      await coreCall('channel.source-add', {
        plugin: 'telegram',
        locator: src.locator,
        name: src.name,
      }),
    )
  }
  for (let i = 0; i < telegramPosts; i++) {
    const src = tgSources[i % tgSources.length]
    const dayOffset = i < Math.floor(telegramPosts / 2) ? 86_400_000 : 0
    pendingPosts.push({
      sourceId: src.id,
      externalId: `tg-seed-${i}`,
      publishedAt: now - dayOffset - (telegramPosts - i) * 180_000,
      title:
        i === telegramPosts - 1
          ? 'Dates Are Context · Distributed UI Architecture'
          : `Systems Dispatch #${i + 1}: Zero-Jank Scroll & Compositor Craft`,
      body:
        i === telegramPosts - 1
          ? '> Keep date boundaries explicit and stay strictly within an 8.3ms frame budget.\n\nPractical compositor and caching patterns for desktop clients.'
          : `Dispatch ${i + 1}: Deterministic layout stability and crisp visual contrast across light and dark appearances.`,
      authorName: telegramSources[i % telegramSources.length].name,
      telegram: {
        views: 18400 + i * 210,
        subscriberCount: 124000,
        reactions: [
          { emoji: '❤️', count: 20 + i },
          { emoji: '🔥', count: 7 + (i % 5) },
        ],
      },
    })
  }

  const xSource = await coreCall('channel.source-add', {
    plugin: 'x',
    locator: 'x_design_craft',
    name: 'Design Craft',
  })
  for (let i = 0; i < (extraChannelPosts.x ?? 0); i++) {
    pendingPosts.push({
      sourceId: xSource.id,
      externalId: `x-seed-${i}`,
      publishedAt: now - (i + 1) * 240_000,
      title: `Design Note #${i + 1}`,
      body: 'Micro-interactions that feel physically grounded without blocking clicks.',
      authorName: 'Design Craft',
    })
  }

  const ytSource = await coreCall('channel.source-add', {
    plugin: 'youtube',
    locator: 'https://www.youtube.com/@IndieSystems',
    name: 'Indie Systems',
  })
  for (let i = 0; i < (extraChannelPosts.youtube ?? 0); i++) {
    pendingPosts.push({
      sourceId: ytSource.id,
      externalId: `yt-seed-${i}`,
      publishedAt: now - (i + 1) * 360_000,
      title: `Architecture Walkthrough #${i + 1}`,
      body: 'Walking through persistent view mounting and optimistic navigation.',
      authorName: 'Indie Systems',
    })
  }
  if (publishChannelsToCore) {
    for (const post of pendingPosts) {
      await coreCall('channel.publish', post)
    }
  }

  // Library files in empA.cwd + subfolders + Study Library
  const specDir = path.join(empA.cwd, 'design-specs')
  const archiveDir = path.join(empA.cwd, 'archive')
  fs.mkdirSync(specDir, { recursive: true })
  fs.mkdirSync(archiveDir, { recursive: true })

  fs.writeFileSync(
    path.join(empA.cwd, 'architecture_brief.md'),
    `# Q4 Architecture & Motion Spec\n\n> Every surface should feel calm and immediate.\n\n## Principles\n\n- Optical alignment\n- Zero layout thrash\n`,
  )
  fs.writeFileSync(
    path.join(empA.cwd, 'spring_physics.ts'),
    `export interface SpringConfig {\n  stiffness: number\n  damping: number\n}\n\nexport const SNAPPY: SpringConfig = { stiffness: 420, damping: 32 }\n`,
  )
  if (includeHeavyInspectorFile) {
    const lines = Array.from(
      { length: 400 },
      (_, idx) => `export const line_${String(idx + 1).padStart(3, '0')} = ${idx + 1} // inspector gutter sync check`,
    ).join('\n')
    fs.writeFileSync(path.join(empA.cwd, 'large_inspector_400.ts'), lines + '\n')
  }
  if (includeBinaryLibraryFile) {
    fs.writeFileSync(path.join(empA.cwd, 'archive_bundle.bin'), Buffer.from([0x00, 0x01, 0x7f, 0xff, 0x89, 0x50, 0x4e, 0x47, 0x00, 0x10]))
  }
  const pdfBytes = await createMinimalPdfBytes('QUARTERLY SYSTEMS REVIEW', 2)
  fs.writeFileSync(path.join(empA.cwd, 'Q4_Systems_Review.pdf'), pdfBytes)
  fs.writeFileSync(path.join(empA.cwd, 'preview_card.png'), createMinimalPngBytes(200, 120, '#3b6fd4'))

  const extraCount = Math.max(0, libraryFileCount - 6)
  for (let i = 0; i < extraCount; i++) {
    const ext = i % 3 === 0 ? '.md' : i % 3 === 1 ? '.ts' : '.json'
    const name = `artifact_${String(i + 1).padStart(3, '0')}${ext}`
    const body =
      ext === '.md'
        ? `# Artifact ${i + 1}\n\nSeeded markdown document for virtualization and cache checks.\n`
        : ext === '.ts'
          ? `export const artifact_${i + 1} = ${i + 1}\n`
          : JSON.stringify({ id: i + 1, label: `artifact_${i + 1}` }, null, 2)
    fs.writeFileSync(path.join(empA.cwd, name), body)
  }
  for (let i = 0; i < 8; i++) {
    fs.writeFileSync(path.join(specDir, `spec_${String(i + 1).padStart(2, '0')}.md`), `# Design Spec ${i + 1}\n\nDetails.\n`)
  }
  for (let i = 0; i < 4; i++) {
    fs.writeFileSync(path.join(archiveDir, `legacy_${String(i + 1).padStart(2, '0')}.txt`), `Legacy archive note ${i + 1}\n`)
  }

  const readerStatus = await coreCall('reader.status')
  fs.mkdirSync(readerStatus.root, { recursive: true })
  fs.writeFileSync(path.join(readerStatus.root, 'StudyPaper.pdf'), pdfBytes)
  await coreCall('reader.call', { method: 'library.index', params: {} })
  const study = await coreCall('reader.call', {
    method: 'study.create',
    params: { title: studyTitle, description: 'Seeded MarginNote study set' },
  })

  // Mission pages + multi-view DB
  const mainPage = await coreCall('notebook.call', {
    method: 'page.create',
    params: { title: 'Q4 Launch Architecture', icon: '🚀', color: 'white' },
  })
  const longMarkdown = [
    '## Executive Summary',
    'Consistent navigation speed, tactile responsiveness, and readable typography across every surface.',
    '',
    ...Array.from({ length: 14 }, (_, i) => `Section note ${i + 1}: Keeping first-open readiness instant and scroll listeners rAF-throttled.`),
    '',
    '## Performance Budget',
    'Target zero spinner flash on warm Mission open and minimal layout recalculations per view switch.',
    '',
    '```ts',
    'export const FRAME_BUDGET_MS = 8.3',
    '```',
    '',
    '## Keyboard Ergonomics',
    'Instant navigation across views, spotlight, outline rail, and database tables.',
  ].join('\n\n')
  await coreCall('notebook.call', {
    method: 'page.write-markdown',
    params: { pageId: mainPage.id, mode: 'replace', markdown: longMarkdown },
  })

  if (missionPages > 1) {
    const ops = []
    for (let i = 2; i <= missionPages; i++) {
      ops.push({
        method: 'page.create',
        params: {
          title: `Architecture Note ${String(i).padStart(2, '0')}`,
          icon: '📄',
          color: 'white',
        },
      })
    }
    const createdBatch = await coreCall('notebook.call', { method: 'batch', params: { operations: ops } })
    const secondPageId = createdBatch?.results?.[0]?.id
    if (secondPageId) {
      await coreCall('notebook.call', {
        method: 'page.write-markdown',
        params: {
          pageId: secondPageId,
          mode: 'replace',
          markdown: '## Linked Context\n\nSee [[Q4 Launch Architecture]] for launch metrics.\n',
        },
      })
    }
  }

  const dbHostPage = await coreCall('notebook.call', {
    method: 'page.create',
    params: { title: 'Delivery Tracker Hub', icon: '📊', color: 'white' },
  })
  const embedded = await coreCall('notebook.call', {
    method: 'database.embed',
    params: { pageId: dbHostPage.id, title: 'Delivery Tracker', color: 'white' },
  })
  const db = { id: embedded.databaseId, title: 'Delivery Tracker' }
  const viewTypes = ['table', 'board', 'gallery', 'list', 'calendar', 'timeline', 'chart', 'feed', 'form', 'plan']
  const initialViews = await coreCall('notebook.call', { method: 'view.list', params: { databaseId: db.id } })
  const existingViews = new Set(initialViews.map((v) => v.type))
  for (const vt of viewTypes) {
    if (!existingViews.has(vt)) {
      await coreCall('notebook.call', {
        method: 'view.create',
        params: { databaseId: db.id, type: vt, name: vt[0].toUpperCase() + vt.slice(1) },
      })
    }
  }
  const tableView = initialViews.find((v) => v.type === 'table')
  if (tableView) {
    await coreCall('notebook.call', {
      method: 'view.select',
      params: { databaseId: db.id, viewId: tableView.id },
    })
  }
  const extraCols = ['Owner', 'Priority', 'Component', 'Target Release', 'Metric Delta', 'Verification']
  for (const colName of extraCols) {
    await coreCall('notebook.call', {
      method: 'property.add',
      params: { databaseId: db.id, name: colName, type: 'text' },
    })
  }
  if (missionDbRows > 0) {
    const rowOps = []
    for (let r = 1; r <= missionDbRows; r++) {
      rowOps.push({
        method: 'record.create',
        params: {
          databaseId: db.id,
          title: `Deliverable ${String(r).padStart(3, '0')} — End-to-End Polish Verification`,
          color: 'white',
        },
      })
    }
    await coreCall('notebook.call', { method: 'batch', params: { operations: rowOps } })
  }

  // Write direct/<empId>.json entries
  const homeDir = f.env.AEXUS_BOT_HOME
  for (let eIdx = 0; eIdx < employees.length; eIdx++) {
    const emp = employees[eIdx]
    const entries = []
    for (let m = 0; m < directMessagesPerEmployee; m++) {
      const isUser = m % 2 === 0
      const isLast = m === directMessagesPerEmployee - 1
      entries.push({
        author: isUser ? { kind: 'operator' } : { kind: 'agent', employeeId: emp.id },
        text: isLast
          ? [
              `Here is the latest summary from ${emp.title}:`,
              '',
              '```javascript',
              'export function springGlide(el, dx) {',
              '  return el.animate([{ transform: `translate3d(${dx}px, 0, 0)` }, { transform: "none" }], { duration: 220 });',
              '}',
              '```',
            ].join('\n')
          : `${isUser ? 'Please check' : 'Verified'} ${emp.title} status checkpoint #${m + 1}.`,
      })
    }
    writeDirectMessages(homeDir, emp.id, entries)
  }

  return {
    employees,
    groups,
    channels: { tgSources, xSource, ytSource, pendingPosts },
    library: { empAFolder: empA.cwd, study },
    mission: { mainPage, dbHostPage, db },
  }
}

export async function launchIsolatedApp({
  web = false,
  width = 1440,
  height = 900,
  env: envOverrides = {},
  prepareSeed = null,
  homeDir = null,
  application = process.env.AEXUS_BOT_TEST_APP,
  reducedMotion = 'no-preference',
} = {}) {
  const ownsTemp = !homeDir
  const tempDir = ownsTemp ? fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ac-e2e-app-'))) : null
  const home = homeDir ? path.resolve(homeDir) : path.join(tempDir, 'home')
  fs.mkdirSync(home, { recursive: true })
  const port = web ? await findFreePort() : 0

  let f, app, browser, page
  const errors = []
  let seedResult = null
  const builtinPluginsDir = !web ? resolveBuiltinPluginsDir(application) : null

  try {
    f = await fixtureCore({
      AEXUS_BOT_HOME: home,
      ...(builtinPluginsDir ? { AEXUS_BOT_BUILTIN_PLUGINS: builtinPluginsDir } : {}),
      ...(web ? { AEXUS_BOT_WEB: '1', AEXUS_BOT_WEB_PORT: String(port) } : {}),
      ...envOverrides,
    })

    if (prepareSeed) {
      seedResult = await prepareSeed({ f, home, port, web })
    }

    if (web) {
      browser = await chromium.launch({
        headless: true,
        ...(process.env.AGENTS_BROWSER_CHANNEL
          ? { channel: process.env.AGENTS_BROWSER_CHANNEL }
          : process.platform === 'darwin'
            ? { channel: 'chrome' }
            : {}),
      })
      page = await browser.newPage({ viewport: { width, height } })
      await page.goto(`http://127.0.0.1:${port}`)
      await page.locator('.web-login input').fill(fs.readFileSync(path.join(home, 'control.token'), 'utf8').trim())
      await page.getByRole('button', { name: 'Enter workspace', exact: true }).click()
    } else {
      await withTimeout(f.stop(), 15_000, 'fixtureCore stop before electron.launch')
      const launchEnv = {
        ...f.env,
        AEXUS_BOT_HOME: home,
        AEXUS_BOT_HIDDEN: '1',
        AEXUS_BOT_WIDTH: String(width),
        AEXUS_BOT_HEIGHT: String(height),
        ...envOverrides,
      }
      delete launchEnv.ELECTRON_RUN_AS_NODE
      app = await electron.launch({
        executablePath: application ? desktopExecutable(application) : require('electron'),
        args: application ? [] : [REPO_ROOT],
        env: launchEnv,
      })
      page = await withTimeout(app.firstWindow(), 30_000, 'electron firstWindow')
      const hidden = await withTimeout(
        app.evaluate(({ BrowserWindow }) =>
          BrowserWindow.getAllWindows().every((w) => !w.isVisible()),
        ),
        15_000,
        'verify initial hidden BrowserWindow',
      )
      assert.equal(hidden, true, 'Desktop BrowserWindow must stay hidden (AEXUS_BOT_HIDDEN=1)')
    }

    page.setDefaultTimeout(30_000)
    page.on('pageerror', (err) => errors.push(`pageerror: ${err.message}`))
    await page.emulateMedia({ reducedMotion })
    await page.locator('.company-header').waitFor({ state: 'visible', timeout: 30_000 })
    await page.locator('.office-layout').waitFor({ state: 'visible', timeout: 30_000 })
    if (seedResult?.channels?.pendingPosts?.length) {
      await seedChannelPostsInPage(page, seedResult.channels)
    }

    const call = (cmd, args = {}) =>
      withTimeout(page.evaluate(([c, a]) => window.agents.call(c, a), [cmd, args]), 20_000, `agents.call(${cmd})`)
    const readerCall = (method, params = {}) => call('reader.call', { method, params })
    const notebookCall = (method, params = {}) => call('notebook.call', { method, params })

    const setViewport = async (w, h) => {
      if (!web && app) {
        await withTimeout(
          app.evaluate(
            ({ BrowserWindow }, [vw, vh]) => {
              const win = BrowserWindow.getAllWindows()[0]
              if (win) win.setSize(vw, vh)
            },
            [w, h],
          ),
          15_000,
          `setViewport(${w}x${h})`,
        )
      }
      await page.setViewportSize({ width: w, height: h })
      await page.waitForTimeout(160)
      await waitDoubleRaf(page)
    }

    const setTheme = async (theme) => {
      await call('settings.set', {
        theme,
        viewAppearance: { messages: { theme }, library: { theme }, plan: { theme } },
      })
      await expect
        .poll(() => withTimeout(page.evaluate(() => document.documentElement.dataset.theme), 10_000, 'poll theme'), {
          timeout: 10_000,
        })
        .toBe(theme)
      await page.waitForTimeout(180)
      await waitDoubleRaf(page)
    }

    const assertHiddenWindows = async () => {
      if (web || !app) return true
      const hidden = await withTimeout(
        app.evaluate(({ BrowserWindow }) =>
          BrowserWindow.getAllWindows().every((w) => !w.isVisible()),
        ),
        15_000,
        'assertHiddenWindows',
      )
      assert.equal(hidden, true, 'Desktop BrowserWindow became visible unexpectedly')
      return hidden
    }

    const getCdp = async () => {
      const cdp = await withTimeout(page.context().newCDPSession(page), 15_000, 'newCDPSession')
      await withTimeout(cdp.send('Performance.enable'), 15_000, 'Performance.enable')
      return cdp
    }

    const cleanClose = async () => {
      await forceCloseElectron(app, 10_000)
      await withTimeout(browser?.close(), 10_000, 'browser.close').catch(() => {})
      await withTimeout(f?.close(), 10_000, 'fixtureCore.close').catch(() => {})
      if (f?.temp) {
        fs.rmSync(f.temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
      }
      if (tempDir) {
        fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
      }
    }

    return {
      root: REPO_ROOT,
      tempDir,
      home,
      f,
      app,
      browser,
      page,
      web,
      errors,
      seedResult,
      call,
      readerCall,
      notebookCall,
      setViewport,
      setTheme,
      assertHiddenWindows,
      getCdp,
      cleanClose,
    }
  } catch (err) {
    await forceCloseElectron(app, 10_000)
    await withTimeout(browser?.close(), 10_000, 'browser.close on error').catch(() => {})
    await withTimeout(f?.close(), 10_000, 'fixtureCore.close on error').catch(() => {})
    if (f?.temp) {
      fs.rmSync(f.temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    }
    if (tempDir) {
      fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    }
    throw err
  }
}

export async function auditViewportGeometry(page, label, extraSelectors = []) {
  const report = await page.evaluate(
    ({ extraSelectors }) => {
      const base = [
        'header button',
        '[role="toolbar"] button',
        '.company-header button',
        '.company-launcher button',
        '.company-header-right button',
        '.library-studio-topbar button',
        '.library-shelf-topbar button',
        '.library-list-table .library-card-actions button',
        '.nsp-toolbar button',
        '.mn-header button',
        '.mn-toolbar button',
        '.mission-workspace header.topbar button',
        '.database-toolbar button',
        '.library-inspector-bar button',
        '.message-list-heading button',
        '.message-thread-actions button',
      ]
      const selector = [...base, ...extraSelectors].join(', ')
      const exempt = [
        '.library-crumb',
        '.page-tab-main',
        '.library-studio-doctab-btn',
        '.sidebar-page-name',
        '.app-view-button',
        '.message-contact',
        '.crumb',
      ]

      const isVisibleEl = (el) => {
        if (!el) return false
        const rect = el.getBoundingClientRect()
        if (!(rect.width > 0 && rect.height > 0)) return false
        const st = getComputedStyle(el)
        if (st.display === 'none' || st.visibility === 'hidden' || parseFloat(st.opacity || '1') <= 0.01) return false
        return true
      }

      const clippedControls = []
      for (const el of document.querySelectorAll(selector)) {
        if (!isVisibleEl(el)) continue
        const rect = el.getBoundingClientRect()
        const isExempt = exempt.some((s) => el.matches(s) || Boolean(el.querySelector(s)))
        const text = (el.getAttribute('aria-label') || el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 80)
        const cls =
          el.tagName.toLowerCase() +
          (el.className && typeof el.className === 'string'
            ? '.' + el.className.trim().split(/\s+/).slice(0, 3).join('.')
            : '')
        if (!isExempt) {
          if (el.scrollWidth > el.clientWidth + 2) {
            clippedControls.push({
              kind: 'internal',
              cls,
              text,
              scrollWidth: el.scrollWidth,
              clientWidth: el.clientWidth,
            })
          } else {
            for (const child of el.querySelectorAll('span, strong, .label')) {
              if (!isVisibleEl(child)) continue
              const cst = getComputedStyle(child)
              if (
                (cst.overflowX === 'hidden' || cst.overflowX === 'clip') &&
                cst.textOverflow === 'ellipsis' &&
                child.scrollWidth > child.clientWidth + 2
              ) {
                clippedControls.push({
                  kind: 'internal-child',
                  cls,
                  text,
                  scrollWidth: child.scrollWidth,
                  clientWidth: child.clientWidth,
                })
                break
              }
            }
          }
        }
        let anc = el.parentElement
        while (anc) {
          const ast = getComputedStyle(anc)
          if (ast.overflowX === 'hidden' || ast.overflowX === 'clip') {
            const ar = anc.getBoundingClientRect()
            if (rect.left < ar.left - 1.5 || rect.right > ar.right + 1.5) {
              clippedControls.push({
                kind: 'ancestor',
                cls,
                text,
                elRect: [Math.round(rect.left), Math.round(rect.right)],
                ancRect: [Math.round(ar.left), Math.round(ar.right)],
              })
              break
            }
          }
          if (anc === document.body) break
          anc = anc.parentElement
        }
      }

      const documentOverflow =
        document.documentElement.scrollWidth > window.innerWidth + 1
          ? { scrollWidth: document.documentElement.scrollWidth, innerWidth: window.innerWidth }
          : null

      const stageSelectors = [
        '.library-view',
        '.library-content',
        '.library-shelf-scroll',
        '.message-view',
        '.message-sidebar',
        '.message-stage',
        '.transcript',
        '.group-transcript',
        '.channel-feed',
        '.mission-workspace',
        '.mission-workspace .main-pane',
        '.mission-workspace .page-scroll',
      ]
      const stageOverflows = []
      for (const sel of stageSelectors) {
        const el = document.querySelector(sel)
        if (!el || !isVisibleEl(el)) continue
        if (el.scrollWidth > el.clientWidth + 2) {
          stageOverflows.push({
            selector: sel,
            scrollWidth: el.scrollWidth,
            clientWidth: el.clientWidth,
          })
        }
      }

      // Header integrity (especially 601–780px)
      const headerIssues = []
      const header = document.querySelector('.company-header')
      if (isVisibleEl(header)) {
        const hr = header.getBoundingClientRect()
        const regions = [
          ['.company-launcher', document.querySelector('.company-launcher')],
          ['.company-header-right', document.querySelector('.company-header-right')],
        ].filter(([, el]) => isVisibleEl(el))

        for (const [name, el] of regions) {
          const r = el.getBoundingClientRect()
          if (r.left < hr.left - 1.5 || r.right > hr.right + 1.5 || r.top < hr.top - 1.5 || r.bottom > hr.bottom + 1.5) {
            headerIssues.push({ kind: 'region-outside-header', name, rect: r.toJSON(), header: hr.toJSON() })
          }
        }
        const overlaps = (a, b) =>
          a.right > b.left + 1 && a.left < b.right - 1 && a.bottom > b.top + 1 && a.top < b.bottom - 1
        for (let i = 0; i < regions.length; i++) {
          for (let j = i + 1; j < regions.length; j++) {
            const r1 = regions[i][1].getBoundingClientRect()
            const r2 = regions[j][1].getBoundingClientRect()
            if (overlaps(r1, r2)) {
              headerIssues.push({
                kind: 'header-region-overlap',
                a: regions[i][0],
                b: regions[j][0],
                aRect: [Math.round(r1.left), Math.round(r1.right)],
                bRect: [Math.round(r2.left), Math.round(r2.right)],
              })
            }
          }
        }

        const launcherBtns = [...document.querySelectorAll('.company-launcher button')].filter(isVisibleEl)
        for (let i = 0; i < launcherBtns.length; i++) {
          const b = launcherBtns[i]
          const r = b.getBoundingClientRect()
          if (r.width < 20) headerIssues.push({ kind: 'launcher-btn-too-narrow', width: r.width })
          for (let j = i + 1; j < launcherBtns.length; j++) {
            if (overlaps(r, launcherBtns[j].getBoundingClientRect())) {
              headerIssues.push({ kind: 'launcher-btn-overlap' })
            }
          }
        }

        const pill = document.querySelector('.global-activity-pill')
        if (isVisibleEl(pill)) {
          const pr = pill.getBoundingClientRect()
          if (pr.width < 36) headerIssues.push({ kind: 'activity-pill-too-narrow', width: pr.width })
          if (pr.right > window.innerWidth - 2) headerIssues.push({ kind: 'activity-pill-overflow', right: pr.right })
        }
      }

      // Message sidebar <time> vs .message-row-menu overlap check
      const sidebarTimeMenuOverlaps = []
      const msgView = document.querySelector('.message-view')
      if (msgView && isVisibleEl(msgView) && !msgView.classList.contains('has-conversation')) {
        const wraps = document.querySelectorAll('.message-sidebar .message-contacts .message-contact-wrap')
        for (const wrap of wraps) {
          if (!isVisibleEl(wrap)) continue
          const wr = wrap.getBoundingClientRect()
          const timeEl = wrap.querySelector('.message-contact-line time')
          const menuEl = wrap.querySelector('.message-row-menu')
          const titleEl = wrap.querySelector('.message-contact-line strong')
          if (!timeEl || !menuEl) continue
          const tr = timeEl.getBoundingClientRect()
          const mr = menuEl.getBoundingClientRect()
          const tOpacity = parseFloat(getComputedStyle(timeEl).opacity || '1')
          const mOpacity = parseFloat(getComputedStyle(menuEl).opacity || '1')
          const separated = (a, b) =>
            a.right <= b.left + 0.5 || b.right <= a.left + 0.5 || a.bottom <= b.top + 0.5 || b.bottom <= a.top + 0.5

          if (tr.width > 0 && tr.height > 0 && tOpacity > 0.05 && mr.width > 0 && mr.height > 0 && mOpacity > 0.05) {
            if (!separated(tr, mr)) {
              sidebarTimeMenuOverlaps.push({
                kind: 'time-menu-overlap',
                title: titleEl?.textContent?.trim() || '',
                timeText: timeEl.textContent?.trim() || '',
                tr: [Math.round(tr.left), Math.round(tr.right), Math.round(tr.top), Math.round(tr.bottom)],
                mr: [Math.round(mr.left), Math.round(mr.right), Math.round(mr.top), Math.round(mr.bottom)],
              })
            }
          }
          if (mr.width > 0 && mOpacity > 0.05 && mr.right > wr.right + 1.5) {
            sidebarTimeMenuOverlaps.push({ kind: 'menu-outside-wrap', right: mr.right, wrapRight: wr.right })
          }
          if (tr.width > 0 && timeEl.scrollWidth > timeEl.clientWidth + 1.5) {
            sidebarTimeMenuOverlaps.push({ kind: 'time-clipped', text: timeEl.textContent?.trim() || '' })
          }
        }
      }

      return {
        clippedControls,
        documentOverflow,
        stageOverflows,
        headerIssues,
        sidebarTimeMenuOverlaps,
      }
    },
    { extraSelectors },
  )

  const ok =
    report.clippedControls.length === 0 &&
    report.documentOverflow === null &&
    report.stageOverflows.length === 0 &&
    report.headerIssues.length === 0 &&
    report.sidebarTimeMenuOverlaps.length === 0

  return { label, ok, ...report }
}

export async function auditWcagContrast(page, label, options = {}) {
  const minNormal = options.minNormal ?? 4.5
  const minLarge = options.minLarge ?? 3.0
  const data = await withTimeout(
    page.evaluate(
      ({ minNormal, minLarge }) => {
        const canvas = document.createElement('canvas')
        canvas.width = 1
        canvas.height = 1
        const ctx = canvas.getContext('2d')

        const toRgbaNorm = (cssColor) => {
          if (!cssColor || cssColor === 'transparent') return [0, 0, 0, 0]
          const m = cssColor.match(/^rgba?\(\s*([\d.]+)\s*[,\s]\s*([\d.]+)\s*[,\s]\s*([\d.]+)(?:\s*[,/]\s*([\d.]+%?))?\s*\)$/i)
          if (m) {
            let a = 1
            if (m[4] !== undefined) {
              a = m[4].endsWith('%') ? parseFloat(m[4]) / 100 : parseFloat(m[4])
            }
            return [Math.round(parseFloat(m[1])), Math.round(parseFloat(m[2])), Math.round(parseFloat(m[3])), Math.max(0, Math.min(1, a))]
          }
          ctx.clearRect(0, 0, 1, 1)
          ctx.fillStyle = cssColor
          ctx.fillRect(0, 0, 1, 1)
          const d = ctx.getImageData(0, 0, 1, 1).data
          return [d[0], d[1], d[2], d[3] / 255]
        }

        const over = (top, bot) => {
          const ta = top[3]
          const ba = bot[3]
          const outA = ta + ba * (1 - ta)
          if (outA <= 0) return [0, 0, 0, 0]
          return [
            (top[0] * ta + bot[0] * ba * (1 - ta)) / outA,
            (top[1] * ta + bot[1] * ba * (1 - ta)) / outA,
            (top[2] * ta + bot[2] * ba * (1 - ta)) / outA,
            outA,
          ]
        }

        const parseBgImageAvg = (bgImage) => {
          if (!bgImage || bgImage === 'none' || !/gradient\(/i.test(bgImage)) return null
          const matches = bgImage.match(/rgba?\([^)]+\)|hsla?\([^)]+\)|color\([^)]+\)|#[0-9a-fA-F]{3,8}\b/g)
          if (!matches || !matches.length) return null
          const stops = matches
            .filter((tok) => typeof CSS === 'undefined' || !CSS.supports || CSS.supports('color', tok))
            .map(toRgbaNorm)
          if (!stops.length) return null
          let r = 0
          let g = 0
          let b = 0
          let a = 0
          for (const s of stops) {
            r += s[0]
            g += s[1]
            b += s[2]
            a += s[3]
          }
          return [r / stops.length, g / stops.length, b / stops.length, a / stops.length]
        }

        const resolveVars = (fgCss, bgCss) => {
          const probe = document.createElement('span')
          probe.style.position = 'fixed'
          probe.style.visibility = 'hidden'
          probe.style.pointerEvents = 'none'
          probe.style.color = fgCss
          probe.style.backgroundColor = bgCss
          const tokenHost = document.querySelector('.aexus-bot-root') || document.documentElement
          tokenHost.appendChild(probe)
          const cs = getComputedStyle(probe)
          const fg = toRgbaNorm(cs.color)
          const bg = toRgbaNorm(cs.backgroundColor)
          probe.remove()
          return { fg, bg }
        }

        const luminance = (rgb) => {
          const lin = (c) => {
            const s = c / 255
            return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
          }
          return 0.2126 * lin(rgb[0]) + 0.7152 * lin(rgb[1]) + 0.0722 * lin(rgb[2])
        }

        const ratio = (a, b) => {
          const l1 = luminance(a)
          const l2 = luminance(b)
          return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)
        }

        const rootBgRaw = resolveVars('var(--fg)', 'var(--bg)').bg
        const rootBg = rootBgRaw[3] >= 1 ? rootBgRaw : over(rootBgRaw, [255, 255, 255, 1])

        const tokenPairs = [
          ['--fg-faint', '--bg'],
          ['--fg-faint', '--bg-alt'],
          ['--fg-faint', '--bg-elev'],
          ['--accent', '--bg'],
          ['--accent', '--bg-alt'],
          ['--accent', '--bg-elev'],
          ['--button-ink', '--accent'],
        ]

        const tokenResults = []
        const tokenFailures = []
        for (const [fgVar, bgVar] of tokenPairs) {
          const { fg, bg } = resolveVars(`var(${fgVar})`, `var(${bgVar})`)
          const solidBg = bg[3] >= 1 ? bg : over(bg, rootBg)
          const solidFg = fg[3] >= 1 ? fg : over(fg, solidBg)
          const cr = +ratio(solidFg, solidBg).toFixed(2)
          const row = {
            pair: `${fgVar} on ${bgVar}`,
            ratio: cr,
            fg: solidFg.slice(0, 3).map(Math.round),
            bg: solidBg.slice(0, 3).map(Math.round),
          }
          tokenResults.push(row)
          if (cr < minNormal) tokenFailures.push(row)
        }

        const resolveFgAndBg = (el) => {
          const chain = []
          let cur = el
          while (cur && cur.nodeType === 1) {
            const cs = getComputedStyle(cur)
            const op = Math.max(0, Math.min(1, parseFloat(cs.opacity || '1')))
            const bgCol = toRgbaNorm(cs.backgroundColor)
            const bgImg = parseBgImageAvg(cs.backgroundImage)
            const layerBg = bgImg ? over(bgImg, bgCol) : bgCol
            chain.push({ bg: layerBg, opacity: op })
            cur = cur.parentElement
          }
          let fgAcc = toRgbaNorm(getComputedStyle(el).color)
          let bgAcc = [0, 0, 0, 0]
          for (let i = 0; i < chain.length; i++) {
            const { bg, opacity } = chain[i]
            fgAcc = over(fgAcc, bg)
            bgAcc = over(bgAcc, bg)
            fgAcc = [fgAcc[0], fgAcc[1], fgAcc[2], fgAcc[3] * opacity]
            bgAcc = [bgAcc[0], bgAcc[1], bgAcc[2], bgAcc[3] * opacity]
          }
          const finalBg = over(bgAcc, rootBg)
          const finalFg = over(fgAcc, rootBg)
          return { fg: finalFg, bg: finalBg }
        }

        const domSelectors = [
          // Message
          '.message-heading-title',
          '.message-contact-line strong',
          '.message-contact-line time',
          '.message-snippet',
          '.message-contact.selected .message-contact-line strong',
          '.message-contact.selected .message-snippet',
          '.turn.assistant .markdown p',
          '.turn.user .bubble',
          // Library
          '.library-page-header h1',
          '.library-page-header p',
          '.library-nav-row',
          '.library-card-title',
          '.library-card-subtitle',
          '.library-card-meta',
          '.library-list-table tbody td',
          // Mission
          '.mission-workspace .mission-home-hero h1',
          '.mission-workspace .recent-card',
          '.mission-workspace .sidebar-page',
          '.mission-workspace .page-title',
          '.mission-workspace .database-table tbody td',
          '.mission-workspace .tag',
        ]

        const domResults = []
        const domFailures = []
        for (const sel of domSelectors) {
          const els = [...document.querySelectorAll(sel)]
          let seen = 0
          for (const el of els) {
            if (seen >= 5) break
            const rect = el.getBoundingClientRect()
            if (!(rect.width > 0 && rect.height > 0)) continue
            const st = getComputedStyle(el)
            if (st.display === 'none' || st.visibility === 'hidden' || parseFloat(st.opacity || '1') <= 0.05) continue
            const isFormControl =
              el instanceof HTMLInputElement ||
              el instanceof HTMLTextAreaElement ||
              el instanceof HTMLSelectElement
            const text = (isFormControl ? el.value : el.textContent || '').trim()
            if (!text) continue
            seen++
            const { fg, bg } = resolveFgAndBg(el)
            const fontSize = parseFloat(st.fontSize || '14')
            const fontWeight = parseInt(st.fontWeight || '400', 10) || 400
            const isLarge = fontSize >= 24 || (fontSize >= 18.66 && fontWeight >= 700)
            const threshold = isLarge ? minLarge : minNormal
            const cr = +ratio(fg, bg).toFixed(2)
            const item = { selector: sel, ratio: cr, threshold, text: text.slice(0, 40) }
            domResults.push(item)
            if (cr < threshold) domFailures.push(item)
          }
        }

        return {
          theme: document.documentElement.dataset.theme || '',
          tokenResults,
          tokenFailures,
          domResults,
          domFailures,
        }
      },
      { minNormal, minLarge },
    ),
    20_000,
    `auditWcagContrast(${label})`,
  )

  return {
    label,
    ok: data.tokenFailures.length === 0 && data.domFailures.length === 0,
    ...data,
  }
}

export async function auditDarkLibraryThumbnails(page) {
  return withTimeout(
    page.evaluate(() => {
      const view = document.querySelector('section.library-view[data-tone="dark"]')
      if (!view) return { ok: true, skipped: true, checkedCount: 0, failures: [] }
      const canvas = document.createElement('canvas')
      canvas.width = 1
      canvas.height = 1
      const ctx = canvas.getContext('2d')
      const toRgbaNorm = (c) => {
        if (!c || c === 'transparent') return [0, 0, 0, 0]
        const m = c.match(/^rgba?\(\s*([\d.]+)\s*[,\s]\s*([\d.]+)\s*[,\s]\s*([\d.]+)(?:\s*[,/]\s*([\d.]+%?))?\s*\)$/i)
        if (m) {
          let a = 1
          if (m[4] !== undefined) {
            a = m[4].endsWith('%') ? parseFloat(m[4]) / 100 : parseFloat(m[4])
          }
          return [Math.round(parseFloat(m[1])), Math.round(parseFloat(m[2])), Math.round(parseFloat(m[3])), Math.max(0, Math.min(1, a))]
        }
        ctx.clearRect(0, 0, 1, 1)
        ctx.fillStyle = c
        ctx.fillRect(0, 0, 1, 1)
        const d = ctx.getImageData(0, 0, 1, 1).data
        return [d[0], d[1], d[2], d[3] / 255]
      }
      const over = (top, bot) => {
        const ta = top[3]
        const ba = bot[3]
        const outA = ta + ba * (1 - ta)
        if (outA <= 0) return [0, 0, 0, 0]
        return [
          (top[0] * ta + bot[0] * ba * (1 - ta)) / outA,
          (top[1] * ta + bot[1] * ba * (1 - ta)) / outA,
          (top[2] * ta + bot[2] * ba * (1 - ta)) / outA,
          outA,
        ]
      }
      const parseGradientStops = (bgImage) => {
        if (!bgImage || bgImage === 'none' || !/gradient\(/i.test(bgImage)) return []
        const matches = bgImage.match(/rgba?\([^)]+\)|hsla?\([^)]+\)|color\([^)]+\)|#[0-9a-fA-F]{3,8}\b/g)
        if (!matches || !matches.length) return []
        return matches
          .filter((tok) => typeof CSS === 'undefined' || !CSS.supports || CSS.supports('color', tok))
          .map(toRgbaNorm)
      }
      const luminance = (rgb) => {
        const lin = (c) => {
          const s = c / 255
          return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
        }
        return 0.2126 * lin(rgb[0]) + 0.7152 * lin(rgb[1]) + 0.0722 * lin(rgb[2])
      }

      const targets = view.querySelectorAll(
        '.library-file-thumb.is-document .library-file-thumb-sheet, .library-file-thumb-ruled, .library-file-thumb.is-document .library-file-thumb-img, .library-list-cell-thumb .library-file-thumb-img',
      )
      let checkedCount = 0
      const failures = []
      for (const el of targets) {
        const rect = el.getBoundingClientRect()
        if (!(rect.width > 0 && rect.height > 0)) continue
        const st = getComputedStyle(el)
        if (st.display === 'none' || st.visibility === 'hidden') continue
        checkedCount++

        const chain = []
        let cur = el
        while (cur && cur.nodeType === 1) {
          const cst = getComputedStyle(cur)
          const bgCol = toRgbaNorm(cst.backgroundColor)
          const stops = parseGradientStops(cst.backgroundImage)
          chain.push({ bgCol, stops })
          if (cur === view) break
          cur = cur.parentElement
        }
        let acc = [24, 24, 28, 1]
        let worstRgb = null
        let worstLum = -1
        for (let i = chain.length - 1; i >= 0; i--) {
          const { bgCol, stops } = chain[i]
          if (bgCol[3] > 0) acc = over(bgCol, acc)
          if (stops.length > 0) {
            let avg = [0, 0, 0, 0]
            for (const s of stops) {
              const comp = over(s, acc)
              const l = luminance(comp)
              if (l > worstLum) {
                worstLum = l
                worstRgb = comp
              }
              avg = [avg[0] + s[0], avg[1] + s[1], avg[2] + s[2], avg[3] + s[3]]
            }
            const avgStop = [avg[0] / stops.length, avg[1] / stops.length, avg[2] / stops.length, avg[3] / stops.length]
            acc = over(avgStop, acc)
          }
        }
        const effectiveRgb = worstLum > luminance(acc) && worstRgb ? worstRgb : acc
        const lum = +luminance(effectiveRgb).toFixed(4)
        const isStarkWhite = effectiveRgb[0] >= 245 && effectiveRgb[1] >= 245 && effectiveRgb[2] >= 245
        if (lum >= 0.15 || isStarkWhite) {
          failures.push({
            cls: el.className,
            rgb: effectiveRgb.slice(0, 3).map(Math.round),
            luminance: lum,
          })
        }
      }
      return {
        ok: failures.length === 0,
        skipped: false,
        checkedCount,
        failures,
      }
    }),
    20_000,
    'auditDarkLibraryThumbnails',
  )
}

export async function installPerfObservers(page) {
  await withTimeout(
    page.evaluate(() => {
      if (window.__benchInstalled) return
      window.__benchInstalled = true
      window.__benchLongTasks = []
      try {
        const po = new PerformanceObserver((list) => {
          for (const entry of list.getEntries()) {
            window.__benchLongTasks.push({
              startTime: +entry.startTime.toFixed(2),
              duration: +entry.duration.toFixed(2),
            })
          }
        })
        po.observe({ entryTypes: ['longtask'] })
      } catch {}

      const makeFlashes = () => ({
        missionSpinnerCount: 0,
        missionSpinnerFirstMs: null,
        missionSpinnerLastMs: null,
        loadingSurfaceCount: 0,
        loadingConversationCount: 0,
        libraryFolderSkeletonCount: 0,
        libraryThumbSkeletonCount: 0,
      })

      window.__benchFlashes = makeFlashes()
      window.__benchResetFlashes = () => {
        window.__benchFlashes = makeFlashes()
      }
      window.__benchReadFlashes = () => ({ ...window.__benchFlashes })

      const scanFlashes = () => {
        const f = window.__benchFlashes
        const now = performance.now()
        const startup = document.querySelector('.mission-workspace .startup-state')
        if (startup && startup.offsetParent !== null) {
          f.missionSpinnerCount++
          if (f.missionSpinnerFirstMs === null) f.missionSpinnerFirstMs = now
          f.missionSpinnerLastMs = now
        }
        const loadingSurf = document.querySelector('.mission-workspace .loading-surface')
        if (loadingSurf && loadingSurf.offsetParent !== null) f.loadingSurfaceCount++

        const convHeaders = document.querySelectorAll('.group-empty h2, .channel-feed-empty h2')
        for (const h of convHeaders) {
          const txt = h.textContent || ''
          if (/Loading conversation|正在加载对话|Loading articles|正在加载/.test(txt) && h.offsetParent !== null) {
            f.loadingConversationCount++
          }
        }
        const sessionOpening = document.querySelector('.session-opening')
        if (sessionOpening && sessionOpening.offsetParent !== null) f.loadingConversationCount++
        const libSkel = document.querySelector('.library-skeleton-grid, .library-skeleton-list')
        if (libSkel && libSkel.offsetParent !== null) f.libraryFolderSkeletonCount++
        const thumbSkels = [...document.querySelectorAll('.library-file-thumb-skeleton')].filter(
          (el) => el.offsetParent !== null,
        ).length
        if (thumbSkels > 0) f.libraryThumbSkeletonCount = Math.max(f.libraryThumbSkeletonCount, thumbSkels)
      }

      const mo = new MutationObserver(() => scanFlashes())
      mo.observe(document.body, {
        childList: true,
        subtree: true,
        characterData: true,
        attributes: true,
        attributeFilter: ['hidden', 'style', 'class'],
      })
    }),
    15_000,
    'installPerfObservers',
  )
}

async function getCdpMetricsMap(cdp) {
  const { metrics } = await withTimeout(cdp.send('Performance.getMetrics'), 15_000, 'CDP Performance.getMetrics')
  const map = Object.create(null)
  for (const m of metrics) map[m.name] = m.value
  return map
}

export async function measureCdpAction(cdp, page, name, actionFn, readyFn) {
  await installPerfObservers(page)
  const ltStart = await withTimeout(
    page.evaluate(() => {
      window.__benchResetFlashes?.()
      return (window.__benchLongTasks || []).length
    }),
    15_000,
    `benchResetFlashes(${name})`,
  )
  const m0 = await getCdpMetricsMap(cdp)
  const wallStart = performance.now()
  const t0 = await withTimeout(page.evaluate(() => performance.now()), 15_000, `t0(${name})`)

  await withTimeout(actionFn(), 25_000, `actionFn(${name})`)
  const readyMeta = (readyFn ? await withTimeout(readyFn(), 30_000, `readyFn(${name})`) : null) || {}
  await waitDoubleRaf(page)

  const t1 = await withTimeout(page.evaluate(() => performance.now()), 15_000, `t1(${name})`)
  const wallEnd = performance.now()
  const m1 = await getCdpMetricsMap(cdp)
  const extra = await withTimeout(
    page.evaluate((idx) => {
      const allLt = window.__benchLongTasks || []
      const slice = allLt.slice(idx)
      const flashes = window.__benchReadFlashes ? window.__benchReadFlashes() : {}
      return { longTasks: slice, flashes }
    }, ltStart),
    15_000,
    `readFlashes(${name})`,
  )

  const ltCount = extra.longTasks.length
  const ltMax = ltCount ? Math.max(...extra.longTasks.map((x) => x.duration)) : 0
  const ltTotal = extra.longTasks.reduce((s, x) => s + x.duration, 0)

  return {
    name,
    wallMs: +Math.max(0, wallEnd - wallStart).toFixed(2),
    contentPaintedMs: +Math.max(0, t1 - t0).toFixed(2),
    ...(typeof readyMeta.workspaceVisibleMs === 'number'
      ? { workspaceVisibleMs: +Math.max(0, readyMeta.workspaceVisibleMs - t0).toFixed(2) }
      : {}),
    ...(typeof readyMeta.contentVisibleMs === 'number'
      ? { contentVisibleMs: +Math.max(0, readyMeta.contentVisibleMs - t0).toFixed(2) }
      : {}),
    layoutCount: Math.round((m1.LayoutCount ?? 0) - (m0.LayoutCount ?? 0)),
    recalcStyleCount: Math.round((m1.RecalcStyleCount ?? 0) - (m0.RecalcStyleCount ?? 0)),
    layoutDurationMs: +(((m1.LayoutDuration ?? 0) - (m0.LayoutDuration ?? 0)) * 1000).toFixed(3),
    recalcStyleDurationMs: +(((m1.RecalcStyleDuration ?? 0) - (m0.RecalcStyleDuration ?? 0)) * 1000).toFixed(3),
    scriptDurationMs: +(((m1.ScriptDuration ?? 0) - (m0.ScriptDuration ?? 0)) * 1000).toFixed(3),
    taskDurationMs: +(((m1.TaskDuration ?? 0) - (m0.TaskDuration ?? 0)) * 1000).toFixed(3),
    longTasks: {
      count: ltCount,
      maxMs: +ltMax.toFixed(2),
      totalMs: +ltTotal.toFixed(2),
    },
    flashes: extra.flashes,
  }
}
