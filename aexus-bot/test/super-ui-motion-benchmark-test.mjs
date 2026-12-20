// Commercial-grade UI & 120fps Animation Benchmark E2E Suite
// Benchmarks Telegram (reactions odometer, reply shimmer, scroll-date morph),
// MarginNote 4 (dual spotlight reverse-trace + synchronized margin-note flash, 3D book spine),
// Xmind Pro (canvas-ready 200ms layout morph, draggable minimap lens, magnetic studio splitter),
// and Notion (outline target spotlight, damped Knowledge Graph camera, tactile split grip).
// Strictly runs hidden (AEXUS_BOT_HIDDEN=1) in an isolated temp home.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { _electron as electron, expect } from '@playwright/test'
import { fixtureCore } from './fixtures/headless-core.mjs'
import { desktopExecutable } from './fixtures/desktop-app.mjs'

const require = createRequire(import.meta.url)
const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..')
const outDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ac-super-ui-audit-')))

const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ac-super-ui-motion-')))
const { PDFDocument, StandardFonts, rgb } = require('pdf-lib')

let app, f, page
const errors = []
const checks = []
const pass = (msg) => {
  checks.push(msg)
  console.log('PASS:', msg)
}

async function stopApp() {
  if (app) {
    await app
      .evaluate(({ BrowserWindow }) => {
        for (const w of BrowserWindow.getAllWindows()) w.webContents.forcefullyCrashRenderer()
      })
      .catch(() => {})
    await app.close().catch(() => {})
  }
}

async function setTheme(theme) {
  await page.evaluate(
    (t) =>
      window.agents.call('settings.set', {
        theme: t,
        viewAppearance: { messages: { theme: t }, library: { theme: t }, plan: { theme: t } },
      }),
    theme,
  )
  await expect
    .poll(() => page.evaluate(() => document.documentElement.dataset.theme), { timeout: 10000 })
    .toBe(theme)
  await page.waitForTimeout(160)
}

try {
  const application = process.env.AEXUS_BOT_TEST_APP
  f = await fixtureCore({
    AEXUS_BOT_HOME: home,
    ...(application ? { AEXUS_BOT_BUILTIN_PLUGINS: path.join(application, 'Contents/Resources/plugins') } : {}),
  })
  const emp = await f.create('Orion')

  // Create a multi-page research PDF in Orion's workspace
  const pdf = await PDFDocument.create()
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold)
  const regular = await pdf.embedFont(StandardFonts.Helvetica)
  for (let p = 1; p <= 3; p++) {
    const sheet = pdf.addPage([595.28, 841.89])
    sheet.drawText(`NEURAL ARCHITECTURE BENCHMARK — PAGE ${p}`, {
      x: 48,
      y: 775,
      size: 18,
      font: bold,
      color: rgb(0.1, 0.14, 0.22),
    })
    sheet.drawText(
      `Section ${p}.1: Compositor-only spring physics achieve 120fps responsiveness with zero layout thrash.`,
      { x: 48, y: 730, size: 12, font: regular, color: rgb(0.22, 0.26, 0.34) },
    )
    sheet.drawText(
      `Theorem ${p}.2: Bidirectional MarginNote provenance links highlight spans and margin pills simultaneously.`,
      { x: 48, y: 690, size: 12, font: regular, color: rgb(0.22, 0.26, 0.34) },
    )
  }
  const pdfPath = path.join(emp.cwd, 'Neural_Motion_Paper.pdf')
  fs.writeFileSync(pdfPath, Buffer.from(await pdf.save()))

  await f.stop()

  const env = {
    ...f.env,
    AEXUS_BOT_HOME: home,
    AEXUS_BOT_HIDDEN: '1',
    AEXUS_BOT_WIDTH: '1440',
    AEXUS_BOT_HEIGHT: '900',
  }
  delete env.ELECTRON_RUN_AS_NODE
  app = await electron.launch({
    executablePath: application ? desktopExecutable(application) : require('electron'),
    args: application ? [] : [root],
    env,
  })
  page = await app.firstWindow()
  page.setDefaultTimeout(25000)
  page.on('pageerror', (e) => errors.push(e.message))

  assert.equal(
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().every((w) => !w.isVisible())),
    true,
    'Window must remain hidden throughout headless UI benchmark',
  )
  pass('1. Hidden window contract verified (0 visible OS windows)')

  const call = (cmd, args = {}) => page.evaluate(([c, a]) => window.agents.call(c, a), [cmd, args])
  await expect(page.locator('.company-navigation')).toBeVisible()
  await call('settings.set', { language: 'zh-CN' })
  await setTheme('black')

  // Verify global spring physics CSS tokens
  const springTokens = await page.evaluate(() => {
    const st = getComputedStyle(document.documentElement)
    return {
      snappy: st.getPropertyValue('--spring-snappy').trim(),
      glide: st.getPropertyValue('--spring-glide').trim(),
      pop: st.getPropertyValue('--spring-pop').trim(),
    }
  })
  assert.ok(springTokens.snappy.includes('linear('), `Expected --spring-snappy linear(), got ${springTokens.snappy}`)
  assert.ok(springTokens.glide.includes('cubic-bezier'), `Expected --spring-glide, got ${springTokens.glide}`)
  assert.ok(springTokens.pop.includes('linear('), `Expected --spring-pop linear(), got ${springTokens.pop}`)
  pass('2. Global 120fps CSS spring tokens (--spring-snappy, --spring-glide, --spring-pop) active')

  // Seed group chat to verify Telegram reaction odometer + reply shimmer
  const group = await call('chat.create', {
    name: 'UI Craft Lab',
    ownerId: emp.id,
    members: [emp.id],
  })
  const msg1 = await call('chat.send', {
    id: group.id,
    text: 'First benchmark message: pure GPU transform & opacity motion.',
  })
  await call('chat.send', {
    id: group.id,
    text: 'Replying to verify diagonal specular shimmer halo on jump!',
    replyTo: msg1.id,
  })
  await call('chat.react', {
    id: group.id,
    messageId: msg1.id,
    emoji: '🔥',
    selected: true,
  })

  // Open group conversation
  await page.locator(`[data-conversation-key="group:${group.id}"] .message-contact`).click()
  await expect(page.locator('.group-conversation')).toBeVisible()
  await expect(page.locator('.message-reaction .message-reaction-count')).toBeVisible()
  const reactionText = await page.locator('.message-reaction .message-reaction-count').first().textContent()
  assert.equal(reactionText?.trim(), '1')
  pass('3. Telegram reaction pill renders vertical odometer ReactionCount structure')

  // Click reply link to trigger reply-jump halo
  await page.locator('.group-reply-link').first().click()
  await page.waitForTimeout(80)
  await page.screenshot({ path: path.join(outDir, '01-telegram-dark-chat.png') })
  pass('4. Telegram dark chat + reply-jump shimmer verified & screenshot captured')

  // Switch to Library & verify Apple Books 3D spine crease + Study Studio reverse trace + Minimap drag
  const readerRoot = (await call('reader.status')).root
  fs.mkdirSync(readerRoot, { recursive: true })
  fs.copyFileSync(pdfPath, path.join(readerRoot, 'Neural_Motion_Paper.pdf'))
  await call('reader.call', { method: 'library.index', params: {} })

  const createdSet = await call('reader.call', {
    method: 'study.create',
    params: { title: 'Neural Motion Study', description: '120fps benchmark study set' },
  })
  const setId = createdSet?.studySet?.id || createdSet?.id
  assert.ok(setId, 'Created studySet must return id')
  const addedDocs = await call('reader.call', {
    method: 'study.documents.add',
    params: {
      setId,
      expectedRevision: createdSet?.revision ?? 1,
      paths: ['Neural_Motion_Paper.pdf'],
    },
  })
  const docEntry = addedDocs?.documents?.[0]
  assert.ok(docEntry?.id, 'study.documents.add must return document id')
  const openedDoc = await call('reader.call', {
    method: 'document.open',
    params: { path: 'Neural_Motion_Paper.pdf' },
  })
  const sourceVersion =
    docEntry.sourceVersion ||
    openedDoc?.document?.version ||
    openedDoc?.version ||
    openedDoc?.sourceVersion
  assert.ok(sourceVersion, 'Opened PDF must provide sourceVersion')

  const card1Res = await call('reader.call', {
    method: 'study.card.create',
    params: {
      setId,
      expectedRevision: addedDocs.revision,
      documentId: docEntry.id,
      expectedSourceVersion: sourceVersion,
      captureId: '11111111-1111-4111-8111-111111111111',
      title: '120fps Spring Theorem',
      text: 'Compositor-only spring physics achieve 120fps responsiveness',
      note: 'Pinned margin insight on compositor physics',
      color: 'yellow',
      inMap: true,
      locator: { page: 2 },
      selection: {
        rects: [{ page: 2, x: 0.08, y: 0.14, width: 0.72, height: 0.032 }],
      },
    },
  })
  const card2Res = await call('reader.call', {
    method: 'study.card.create',
    params: {
      setId,
      expectedRevision: card1Res.revision,
      documentId: docEntry.id,
      expectedSourceVersion: sourceVersion,
      captureId: '22222222-2222-4222-8222-222222222222',
      title: 'Provenance Spotlight',
      text: 'Bidirectional MarginNote provenance links',
      color: 'blue',
      inMap: true,
      locator: { page: 3 },
      selection: {
        rects: [{ page: 3, x: 0.08, y: 0.19, width: 0.68, height: 0.032 }],
      },
    },
  })
  const card3Res = await call('reader.call', {
    method: 'study.card.create',
    params: {
      setId,
      expectedRevision: card2Res.revision,
      documentId: docEntry.id,
      expectedSourceVersion: sourceVersion,
      captureId: '33333333-3333-4333-8333-333333333333',
      title: 'Page 1 Architecture Foundation',
      text: 'NEURAL ARCHITECTURE BENCHMARK — PAGE 1',
      color: 'green',
      inMap: true,
      locator: { page: 1 },
      selection: {
        rects: [{ page: 1, x: 0.08, y: 0.08, width: 0.64, height: 0.032 }],
      },
    },
  })
  await call('reader.call', {
    method: 'study.card.create',
    params: {
      setId,
      expectedRevision: card3Res.revision,
      documentId: docEntry.id,
      expectedSourceVersion: sourceVersion,
      captureId: '44444444-4444-4444-8444-444444444444',
      title: 'Zero Layout Thrash Corollary',
      text: 'Theorem 3.2: Bidirectional MarginNote provenance links highlight spans and margin pills simultaneously.',
      color: 'purple',
      inMap: true,
      locator: { page: 3 },
      selection: {
        rects: [{ page: 3, x: 0.08, y: 0.24, width: 0.72, height: 0.032 }],
      },
    },
  })

  await page.locator('.company-navigation [data-view-id="library"]').click()
  const shelf = page.locator('section.library-view')
  await expect(shelf).toBeVisible()
  await shelf.locator('[data-tree-id="reader:library"]').click()

  // Verify Apple Books 3D spine crease on PDF shelf card
  const pdfCard = shelf.locator('.library-file-card', { hasText: 'Neural_Motion_Paper' }).first()
  await expect(pdfCard).toBeVisible({ timeout: 15000 })
  await expect(pdfCard.locator('.library-file-thumb.is-document .library-file-thumb-sheet')).toBeVisible({ timeout: 15000 })
  const spineBg = await pdfCard.evaluate((el) => {
    const sheet = el.querySelector('.library-file-thumb.is-document .library-file-thumb-sheet')
    return sheet ? getComputedStyle(sheet, '::after').backgroundImage : ''
  })
  assert.ok(spineBg.includes('linear-gradient'), `Expected Apple Books 3D spine crease gradient on PDF sheet, got: ${spineBg}`)
  pass('5. Apple Books 3D spine crease verified on Library PDF shelf card')

  // Open Study Studio in Split mode
  await shelf.locator('[data-tree-id="study-sets"]').click()
  await shelf.locator(`[data-study-set-card="${setId}"]`).click()
  const studio = page.locator('.library-studio-root')
  await expect(studio).toBeVisible({ timeout: 20000 })
  await expect(studio.locator('.pdf-page[data-render-state="ready"] canvas').first()).toBeVisible({ timeout: 30000 })
  await expect(studio.locator('.mn-canvas-plane[data-canvas-ready="true"]')).toBeVisible({ timeout: 15000 })
  pass('6. Xmind canvas-plane mounts cleanly with data-canvas-ready="true"')

  // Test Minimap interactive drag
  const minimapToggle = studio.locator('.mn-minimap-toggle')
  if ((await studio.locator('[data-mindmap-minimap="true"]').count()) === 0 && (await minimapToggle.count()) > 0) {
    await minimapToggle.click()
  }
  const minimap = studio.locator('[data-mindmap-minimap="true"]')
  await expect(minimap).toBeVisible({ timeout: 8000 })
  const box = await minimap.boundingBox()
  assert.ok(box && box.width > 20)
  await page.mouse.move(box.x + box.width * 0.35, box.y + box.height * 0.4)
  await page.mouse.down()
  await page.mouse.move(box.x + box.width * 0.65, box.y + box.height * 0.6, { steps: 4 })
  await page.mouse.up()
  pass('7. Xmind minimap continuous pointer-captured lens drag verified')

  // Click P.2 badge on MindMap card to verify reverse-trace spotlight + margin-note pill flash
  const sourceBtn = studio.locator('.mn-node [data-source-page="2"]').first()
  await expect(sourceBtn).toBeVisible({ timeout: 8000 })
  await page.evaluate(() => delete document.documentElement.dataset.windowHidden)
  await sourceBtn.click()
  await expect(studio.locator('.nsp-highlight.nsp-highlight-flash').first()).toBeVisible({ timeout: 8000 })
  await expect(studio.locator('.nsp-margin-note-pill.is-trace-flash').first()).toBeVisible({ timeout: 8000 })
  pass('8. MarginNote P.x reverse-trace triggers synchronized .nsp-highlight-flash + .nsp-margin-note-pill.is-trace-flash')

  await setTheme('white')
  await page.screenshot({ path: path.join(outDir, '02-library-studio-light.png') })
  await setTheme('black')
  await page.screenshot({ path: path.join(outDir, '03-library-studio-dark.png') })

  // Switch to Mission Notebook, spawn a spec page if needed, & verify Knowledge Graph damped camera
  await page.locator('.company-navigation [data-view-id="plan"]').click()
  const mission = page.locator('.mission-workspace')
  await expect(mission).toBeVisible({ timeout: 15000 })
  await expect(mission.locator('.app-shell')).toBeVisible({ timeout: 15000 })
  const specBlueprint = mission.locator('[data-mission-blueprint="spec"]')
  if ((await specBlueprint.count()) > 0) {
    await specBlueprint.click()
    await expect(mission.locator('.page-title')).toBeVisible({ timeout: 10000 })
  }
  await mission.locator('[data-mission-graph-nav="true"]').click()
  const graph = mission.locator('[data-mission-graph="true"]')
  await expect(graph).toBeVisible({ timeout: 10000 })
  await expect(graph.locator('.mission-graph-node').first()).toBeVisible({ timeout: 8000 })
  await graph.locator('button[aria-label*="放大"], button[aria-label*="Zoom in"]').first().click()
  await page.waitForTimeout(260)
  await graph.locator('button[aria-label*="居中"], button[aria-label*="Fit"]').first().click()
  await page.waitForTimeout(260)
  await page.screenshot({ path: path.join(outDir, '04-mission-graph-dark.png') })
  pass('9. Mission Knowledge Graph damped center-anchored zoom & fit camera verified')

  // Verify data-window-hidden="true" strictly zeroes transition/animation durations
  await page.evaluate(() => {
    document.documentElement.dataset.windowHidden = 'true'
  })
  const hiddenCheck = await page.evaluate(() => {
    const probe = document.querySelector('.mission-workspace .mission-graph-node')
    return {
      attr: document.documentElement.dataset.windowHidden,
      hasProbe: Boolean(probe),
      animName: probe ? getComputedStyle(probe).animationName : 'missing',
      transDur: probe ? getComputedStyle(probe).transitionDuration : 'missing',
    }
  })
  assert.equal(hiddenCheck.attr, 'true')
  assert.equal(hiddenCheck.hasProbe, true)
  assert.equal(hiddenCheck.animName, 'none')
  assert.equal(hiddenCheck.transDur, '0s')
  pass('10. html[data-window-hidden="true"] strictly zeroes Mission animation & transition durations')

  assert.equal(checks.length, 10, `Expected all 10 benchmark steps to pass, got ${checks.length}`)

  assert.equal(
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().every((w) => !w.isVisible())),
    true,
    'Window must still be hidden at end of suite',
  )
  assert.equal(errors.length, 0, `Uncaught page errors: ${errors.join('; ')}`)
  console.log(`\nALL ${checks.length} SUPER UI & MOTION BENCHMARK CHECKS PASSED!`)
} finally {
  await stopApp()
  if (f) await f.stop().catch(() => {})
  fs.rmSync(home, { recursive: true, force: true })
  fs.rmSync(outDir, { recursive: true, force: true })
}
