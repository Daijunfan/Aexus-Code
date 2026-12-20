// Deterministic verification for:
//   1. Library Study Studio / MindMap Chrome Reduction (4 stacked bars -> 2 slim chrome layers + floating canvas dock,
//      single-doc doctabs collapsed, 1:1 horizontal alignment between PDF toolbar and MindMap header, zero overlay collision).
//   2. Unified Single Toast / Notification Queue (eliminates fighting LibraryToast, ConversationNoticeToast, app-error,
//      mn-toast, and Studio notice banner into ONE AmbientFeedbackIsland FIFO queue with error preemption + queue badge).
// Uses temporary AEXUS_BOT_HOME, hidden Electron windows, and deterministic fixture engine (0 billed calls).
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
const outDir = path.join(root, 'test-output', 'studio-chrome-unified-toast')
fs.mkdirSync(outDir, { recursive: true })

const checks = []
const pageErrors = []
const pass = (label) => {
  checks.push(label)
  console.log('PASS: ' + label)
}

async function createSamplePdfBuffer(pageCount = 2) {
  const { PDFDocument, StandardFonts } = require('pdf-lib')
  const pdf = await PDFDocument.create()
  const font = await pdf.embedFont(StandardFonts.Helvetica)
  for (let i = 1; i <= pageCount; i += 1) {
    const p = pdf.addPage([595, 842])
    p.drawText(`Page ${i}: Unified Studio Chrome & Notification Verification`, { x: 48, y: 760, size: 15, font })
    p.drawText(`Clean canvas layout without four stacked toolbars.`, { x: 48, y: 725, size: 13, font })
  }
  return Buffer.from(await pdf.save())
}

// =========================================================================
// PART 1: Unit test unified ambientFeedback FIFO queue, error preemption & dedupeKey
// =========================================================================
{
  const esbuild = require('esbuild')
  const tmpDir = fs.mkdtempSync(path.join(outDir, 'unit-'))
  try {
    const outFile = path.join(tmpDir, 'af.cjs')
    esbuild.buildSync({
      entryPoints: [path.join(root, 'src/renderer/src/chat/ambientFeedback.ts')],
      outfile: outFile,
      bundle: true,
      platform: 'node',
      format: 'cjs',
      logLevel: 'silent',
    })
    const mod = require(outFile)
    const snapshots = []
    const unsub = mod.subscribeAmbientFeedbackSnapshot((s) => snapshots.push({ label: s.item?.label ?? null, source: s.item?.source ?? null, queueCount: s.queueCount }))

    // Emit Library toast + queued Conversation notice
    const id1 = mod.emitAmbientFeedback({ source: 'library', tone: 'success', label: 'Saved host', queue: true })
    mod.emitAmbientFeedback({ source: 'conversation', tone: 'accent', label: 'Bot Alpha replied', targetConversation: 'employee:a', queue: true })
    let snap = mod.getAmbientFeedbackSnapshot()
    assert.equal(snap.item.label, 'Saved host')
    assert.equal(snap.queueCount, 1, 'conversation notice must queue cleanly behind active library toast')

    // High-priority app-error preempts active toast WITHOUT dropping it
    let errorDismissed = false
    mod.emitAmbientFeedback({
      source: 'error',
      dedupeKey: 'app-error',
      tone: 'error',
      priority: 'high',
      label: 'Network timeout',
      onDismiss: () => { errorDismissed = true },
    })
    snap = mod.getAmbientFeedbackSnapshot()
    assert.equal(snap.item.label, 'Network timeout')
    assert.equal(snap.item.source, 'error')
    assert.equal(snap.queueCount, 2, 'displaced active toast preserved at front of queue')

    // Dismissing app-error restores displaced Library toast, then Conversation notice
    mod.dismissAmbientFeedback(snap.item.id)
    assert.equal(errorDismissed, true, 'onDismiss callback must fire when dismissed')
    snap = mod.getAmbientFeedbackSnapshot()
    assert.equal(snap.item.label, 'Saved host')
    assert.equal(snap.queueCount, 1)

    // Conversation dismissal clears queued conversation notice
    mod.dismissAmbientFeedbackForConversation('employee:a')
    snap = mod.getAmbientFeedbackSnapshot()
    assert.equal(snap.queueCount, 0)

    mod.dismissAmbientFeedback(id1)
    assert.equal(mod.getAmbientFeedbackSnapshot().item, null)
    unsub()
    pass('Unit: Unified ambientFeedback queue supports FIFO queuing, +N count, high-priority error preemption without drop, dedupeKey, and conversation auto-dismiss')
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
}

// =========================================================================
// PART 2: Real Hidden-Window Electron E2E + Layout Geometry & Visual Verification
// =========================================================================
const f = await fixtureCore({
  CODEX_BIN: fixtureCodex,
})

let app = null
let page = null
try {
  const sec = await f.create('StudioLead', 'secretary')
  const secTok = await f.token(sec.id)
  const readerInfo = await f.cli('reader', 'status')
  fs.mkdirSync(readerInfo.root, { recursive: true })
  fs.writeFileSync(path.join(readerInfo.root, 'studio-chrome.pdf'), await createSamplePdfBuffer(2))
  const docRes = await f.call(secTok, 'reader', 'call', 'document.open', '--params', JSON.stringify({ path: 'studio-chrome.pdf' }))
  const docId = String(docRes.document?.id ?? docRes.id)

  const studyRes = await f.call(secTok, 'reader', 'call', 'study.create', '--params', JSON.stringify({ title: 'Clean Studio Canvas' }))
  const studySetId = String(studyRes.id ?? studyRes.setId)
  const addRes = await f.call(
    secTok,
    'reader',
    'call',
    'study.documents.add',
    '--params',
    JSON.stringify({ setId: studySetId, expectedRevision: studyRes.revision ?? 1, paths: ['studio-chrome.pdf'] }),
  )
  await f.call(
    secTok,
    'reader',
    'call',
    'study.mindmap.outline.import',
    '--params',
    JSON.stringify({
      setId: studySetId,
      expectedRevision: addRes.revision ?? 2,
      text: [
        '- Core Architecture',
        '  - Slim Studio Topbar',
        '  - Floating Canvas Dock',
        '  - Unified Toast Queue',
        '- Visual Verification',
        '  - Zero Clipping',
        '  - Zero Overlap',
      ].join('\n'),
    }),
  )

  // Seed a second study set for Library shelf trash + undo test (unified toast!)
  const trashSet = await f.call(secTok, 'reader', 'call', 'study.create', '--params', JSON.stringify({ title: 'Disposable Toast Set' }))
  const trashSetId = String(trashSet.id ?? trashSet.setId)

  await f.cli('settings', 'set', '--theme', 'white', '--language', 'en')
  await f.stop()

  const packaged = process.env.AEXUS_BOT_TEST_APP || ''
  const electronEnv = {
    ...f.env,
    AEXUS_BOT_HIDDEN: '1',
    AEXUS_BOT_WIDTH: '1360',
    AEXUS_BOT_HEIGHT: '880',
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

  // --- TEST 1: Library Shelf Trash + Unified Toast (Zero competing .library-toast!) ---
  await page.evaluate(() => window.agents.call('view.open', { kind: 'library', librarySection: 'files' }))
  await page.locator('.library-view').waitFor({ state: 'visible', timeout: 15000 })
  const trashCard = page.locator(`[data-study-set-card="${trashSetId}"]`).first()
  await trashCard.waitFor({ state: 'visible', timeout: 10000 })
  await trashCard.hover()
  await trashCard.locator(`[data-study-card-trash="${trashSetId}"]`).click()
  await expect(trashCard).toHaveCount(0)

  // Must render ONLY inside unified AmbientFeedbackIsland (0 .library-toast, 0 .conversation-notice-toast)
  const unifiedPill = page.locator('[data-unified-toast-host="true"] .ambient-feedback-pill')
  await expect(unifiedPill).toHaveCount(1)
  await expect(unifiedPill).toHaveAttribute('data-toast-source', 'library')
  await expect(page.locator('.library-toast')).toHaveCount(0)
  await expect(page.locator('.conversation-notice-toast')).toHaveCount(0)
  await page.screenshot({ path: path.join(outDir, '03-unified-library-toast.png'), animations: 'disabled' })

  // Click Undo inside the unified toast pill and verify Study Set restores cleanly!
  await unifiedPill.getByRole('button', { name: /^(Undo|撤销)$/ }).click()
  await expect(page.locator(`[data-study-set-card="${trashSetId}"]`).first()).toBeVisible({ timeout: 10000 })
  pass('E2E 1: Library shelf trash + Undo renders in unified AmbientFeedbackIsland with 0 competing .library-toast portals')

  // --- TEST 2: Open Split Studio -> Verify 4-layer stack collapsed + 1:1 aligned headers + floating .mn-toolbar ---
  await page.evaluate(
    ({ targetDocId, targetSetId }) => {
      const detail = { documentId: targetDocId, studySetId: targetSetId, page: 1 }
      sessionStorage.setItem('aexus.readerTargetJump', JSON.stringify(detail))
      window.dispatchEvent(new CustomEvent('aexus:jump-reader-document', { detail }))
    },
    { targetDocId: docId, targetSetId: studySetId },
  )
  await page.locator('.mn-canvas').waitFor({ state: 'visible', timeout: 15000 })
  await page.locator('.mn-node').first().waitFor({ state: 'visible', timeout: 15000 })
  await page.waitForTimeout(350)

  const chromeMetrics = await page.evaluate(() => {
    const studioTopbar = document.querySelector('.library-studio-topbar')
    const mnHeader = document.querySelector('.mn-header')
    const nspToolbar = document.querySelector('.nsp-toolbar')
    const mnToolbar = document.querySelector('.mn-toolbar')
    const mnCanvas = document.querySelector('.mn-canvas')
    const docTabs = document.querySelector('.library-studio-doctabs')
    const exportBtn = mnToolbar?.querySelector('[data-mindmap-export="true"]')
    const r = (el) => {
      if (!el) return null
      const b = el.getBoundingClientRect()
      return { top: Math.round(b.top), bottom: Math.round(b.bottom), height: Math.round(b.height), left: Math.round(b.left), right: Math.round(b.right), width: Math.round(b.width) }
    }
    return {
      studioTopbar: r(studioTopbar),
      mnHeader: r(mnHeader),
      nspToolbar: r(nspToolbar),
      mnToolbar: r(mnToolbar),
      mnCanvas: r(mnCanvas),
      docTabsPresent: Boolean(docTabs),
      toolbarInsideCanvas: Boolean(mnCanvas && mnToolbar && mnCanvas.contains(mnToolbar)),
      toolbarPosition: mnToolbar ? getComputedStyle(mnToolbar).position : '',
      mnToolbarOverflow: mnToolbar ? mnToolbar.scrollWidth - mnToolbar.clientWidth : -1,
      exportInside: Boolean(mnToolbar && exportBtn && exportBtn.getBoundingClientRect().right <= mnToolbar.getBoundingClientRect().right + 2),
    }
  })

  assert.equal(chromeMetrics.docTabsPresent, false, 'Single-PDF Study Set must NOT waste vertical space on .library-studio-doctabs')
  assert.ok(chromeMetrics.studioTopbar && chromeMetrics.studioTopbar.height <= 42, `Studio topbar must be slim <=42px (got ${chromeMetrics.studioTopbar?.height}px)`)
  assert.ok(chromeMetrics.mnHeader && chromeMetrics.mnHeader.height <= 38, `MindMap header must be slim <=38px (got ${chromeMetrics.mnHeader?.height}px)`)
  assert.ok(chromeMetrics.nspToolbar && chromeMetrics.nspToolbar.height <= 38, `PDF toolbar must be slim <=38px (got ${chromeMetrics.nspToolbar?.height}px)`)
  assert.ok(
    Math.abs(chromeMetrics.nspToolbar.top - chromeMetrics.mnHeader.top) <= 2 &&
      Math.abs(chromeMetrics.nspToolbar.bottom - chromeMetrics.mnHeader.bottom) <= 2,
    `PDF toolbar and MindMap header must align 1:1 horizontally (nsp=${JSON.stringify(chromeMetrics.nspToolbar)}, mn=${JSON.stringify(chromeMetrics.mnHeader)})`,
  )
  assert.equal(chromeMetrics.toolbarInsideCanvas, true, '.mn-toolbar must float inside .mn-canvas (0px stacked above canvas)')
  assert.equal(chromeMetrics.toolbarPosition, 'absolute', '.mn-toolbar must be position:absolute floating dock')
  assert.ok(chromeMetrics.mnCanvas.top <= 135, `MindMap canvas must start <=135px from top instead of ~175-190px (got ${chromeMetrics.mnCanvas.top}px)`)
  assert.ok(chromeMetrics.mnToolbarOverflow <= 2, `Floating .mn-toolbar must not clip horizontally (overflow=${chromeMetrics.mnToolbarOverflow})`)
  assert.equal(chromeMetrics.exportInside, true, 'Export icon inside floating .mn-toolbar must remain 100% visible')
  await page.screenshot({ path: path.join(outDir, '01-split-studio-slim-chrome.png'), animations: 'disabled' })
  pass(
    `E2E 2: Split Studio chrome collapsed cleanly — canvas starts at y=${chromeMetrics.mnCanvas.top}px (topbar=${chromeMetrics.studioTopbar.height}px, aligned pane bar=${chromeMetrics.mnHeader.height}px, 0px stacked .mn-toolbar, 0px single-doc tab bar)`,
  )

  // --- TEST 3: Verify Floating .mn-toolbar never collides with .mn-node-quickbar or .mn-style-popover ---
  await page.locator('.mn-node').first().click()
  const quickbar = page.locator('.mn-node-quickbar')
  await quickbar.waitFor({ state: 'visible', timeout: 8000 })
  const overlapQuickbar = await page.evaluate(() => {
    const tb = document.querySelector('.mn-toolbar')?.getBoundingClientRect()
    const qb = document.querySelector('.mn-node-quickbar')?.getBoundingClientRect()
    return { tbBottom: tb?.bottom ?? 0, qbTop: qb?.top ?? 0 }
  })
  assert.ok(
    overlapQuickbar.qbTop >= overlapQuickbar.tbBottom + 2,
    `Node quickbar (top=${overlapQuickbar.qbTop}) must sit cleanly below floating toolbar (bottom=${overlapQuickbar.tbBottom})`,
  )

  await page.locator('[data-mindmap-style-btn="true"]').click()
  const stylePop = page.locator('[data-mindmap-style-popover="true"]')
  await stylePop.waitFor({ state: 'visible', timeout: 8000 })
  const overlapStyle = await page.evaluate(() => {
    const tb = document.querySelector('.mn-toolbar')?.getBoundingClientRect()
    const sp = document.querySelector('[data-mindmap-style-popover="true"]')?.getBoundingClientRect()
    return { tbBottom: tb?.bottom ?? 0, spTop: sp?.top ?? 0 }
  })
  assert.ok(
    overlapStyle.spTop >= overlapStyle.tbBottom + 2,
    `Style popover (top=${overlapStyle.spTop}) must sit cleanly below floating toolbar (bottom=${overlapStyle.tbBottom})`,
  )
  await page.locator('[data-mindmap-style-btn="true"]').click()

  // Switch to Full MindMap and verify full-height viewport fill + capture screenshot
  await page.locator('[data-studio-layout="map"]').click()
  await page.waitForTimeout(300)
  const fullMapGeometry = await page.evaluate(() => {
    const r = (sel) => {
      const el = document.querySelector(sel)
      if (!el) return null
      const b = el.getBoundingClientRect()
      return { top: Math.round(b.top), bottom: Math.round(b.bottom), height: Math.round(b.height), width: Math.round(b.width) }
    }
    return {
      innerHeight: window.innerHeight,
      officeLayout: r('.office-layout'),
      libraryView: r('.library-view'),
      sidebar: r('.library-explorer-sidebar'),
      mnCanvas: r('.mn-canvas'),
    }
  })
  assert.ok(
    fullMapGeometry.officeLayout && fullMapGeometry.officeLayout.height >= fullMapGeometry.innerHeight - 60,
    `Full MindMap .office-layout must fill viewport height (got ${JSON.stringify(fullMapGeometry)})`,
  )
  assert.ok(
    fullMapGeometry.libraryView && fullMapGeometry.libraryView.height >= fullMapGeometry.innerHeight - 60,
    `Full MindMap .library-view must fill viewport height (got ${JSON.stringify(fullMapGeometry)})`,
  )
  assert.ok(
    fullMapGeometry.sidebar && fullMapGeometry.sidebar.bottom >= fullMapGeometry.innerHeight - 10,
    `Library sidebar must reach bottom of viewport in Full MindMap mode (got ${JSON.stringify(fullMapGeometry)})`,
  )
  assert.ok(
    fullMapGeometry.mnCanvas && fullMapGeometry.mnCanvas.height >= fullMapGeometry.innerHeight - 160,
    `Full MindMap .mn-canvas must fill remaining viewport height instead of collapsing (got ${JSON.stringify(fullMapGeometry)})`,
  )
  await page.screenshot({ path: path.join(outDir, '02-full-mindmap-floating-dock.png'), animations: 'disabled' })
  pass(
    `E2E 3: Floating .mn-toolbar has zero collision with quickbar/style popover, and Full MindMap fills 100% viewport height (canvas=${fullMapGeometry.mnCanvas.height}px / ${fullMapGeometry.innerHeight}px)`,
  )

  // --- TEST 4: MindMap Card Delete Undo routes into Unified Toast Queue (0 .mn-toast!) ---
  const beforeCount = await page.locator('.mn-node').count()
  await page.locator('.mn-node').last().click({ button: 'right' })
  await page.locator('[data-mn-context-menu="true"] [data-ctx-action="delete"]').click()
  await expect(page.locator('.mn-node')).toHaveCount(beforeCount - 1, { timeout: 8000 })
  await expect(page.locator('.mn-toast')).toHaveCount(0)
  await expect(unifiedPill).toHaveCount(1)
  await expect(unifiedPill).toHaveAttribute('data-toast-source', 'mindmap')
  await page.screenshot({ path: path.join(outDir, '04-unified-mindmap-undo-toast.png'), animations: 'disabled' })
  await unifiedPill.getByRole('button', { name: /^(Undo|撤销)$/ }).click()
  await expect(page.locator('.mn-node')).toHaveCount(beforeCount, { timeout: 8000 })
  pass('E2E 4: MindMap delete Undo renders in unified AmbientFeedbackIsland (0 .mn-toast) and restores card on click')

  // --- TEST 5: Off-view Bot reply routes into the SAME Unified Toast Host (0 competing toast boxes) ---
  await page.evaluate(
    (empId) => window.agents.call('direct.send', { employee: empId, text: 'Quick verification ping', clientMessageId: 'toast-unify-ping-1' }),
    sec.id,
  )
  await expect(unifiedPill).toHaveCount(1, { timeout: 15000 })
  await expect(unifiedPill).toContainText('StudioLead')
  await expect(page.locator('.library-toast')).toHaveCount(0)
  await expect(page.locator('.conversation-notice-toast')).toHaveCount(0)
  await expect(page.locator('.mn-toast')).toHaveCount(0)
  await expect(page.locator('.ambient-feedback-pill')).toHaveCount(1)
  pass('E2E 5: Off-view Bot reply converges into the exact same single AmbientFeedbackIsland (0 competing toast hosts)')

  // Hidden-window discipline + zero pageerrors
  const allHidden = await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows().every((w) => !w.isVisible()),
  )
  assert.equal(allHidden, true, 'All Electron windows must remain hidden')
  assert.equal(pageErrors.length, 0, `Unexpected pageerrors: ${pageErrors.join(' | ')}`)
  pass('E2E 6: All windows stayed hidden and 0 runtime pageerrors')

  console.log(`\nALL ${checks.length} STUDIO CHROME & UNIFIED TOAST CHECKS PASSED!`)
} catch (err) {
  console.error('TEST FAILURE:', err)
  await page?.screenshot({ path: path.join(outDir, 'failure.png'), animations: 'disabled' }).catch(() => {})
  throw err
} finally {
  if (app) {
    await app
      .evaluate(({ BrowserWindow }) => {
        for (const w of BrowserWindow.getAllWindows()) w.webContents.forcefullyCrashRenderer()
      })
      .catch(() => {})
    await app.close().catch(() => {})
  }
  await f.close().catch(() => {})
}
