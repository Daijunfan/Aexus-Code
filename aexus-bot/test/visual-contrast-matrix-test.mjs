import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { expect } from '@playwright/test'
import { openApplicationSettings } from './fixtures/application-menu.mjs'
import {
  CANONICAL_THEMES,
  DARK_THEMES,
  MOD_KEY,
  auditDarkLibraryThumbnails,
  auditViewportGeometry,
  auditWcagContrast,
  launchIsolatedApp,
  seedStandardWorkspace,
  waitDoubleRaf,
} from './fixtures/e2e-harness.mjs'

const web = process.argv.includes('--web')
const auditOnly = process.argv.includes('--audit-only')
const VIEWPORTS = [
  [1440, 900],
  [960, 780],
  [740, 780],
]
const VIEWS = ['messages', 'library', 'plan']

const outPath = process.env.AEXUS_BOT_TEST_ARTIFACTS
  ? path.join(path.resolve(process.env.AEXUS_BOT_TEST_ARTIFACTS), 'visual-contrast-matrix.json')
  : path.join(os.tmpdir(), 'aexus-visual-contrast-matrix.json')

const findings = []
const categoryCounts = {
  geometry: { pass: 0, fail: 0 },
  wcagContrast: { pass: 0, fail: 0 },
  darkThumbnails: { pass: 0, fail: 0 },
  libraryListTable: { pass: 0, fail: 0 },
  missionNarrowDb: { pass: 0, fail: 0 },
  headerActivityPill: { pass: 0, fail: 0 },
  ambientIslandCenter: { pass: 0, fail: 0 },
  uiThemeRoundTrip: { pass: 0, fail: 0 },
}

function recordCheck(category, ok, label, detail = null) {
  if (ok) {
    categoryCounts[category].pass++
  } else {
    categoryCounts[category].fail++
    findings.push({ category, label, detail })
    console.log(`FAIL [${category}] ${label}: ${JSON.stringify(detail)}`)
  }
}

let ctx

try {
  let seed
  ctx = await launchIsolatedApp({
    web,
    width: 1440,
    height: 900,
    prepareSeed: async ({ f }) => {
      seed = await seedStandardWorkspace(f, {
        employeeNames: ['Aster', 'Rowan', 'Lyra'],
        directMessagesPerEmployee: 12,
        groups: [{ name: 'Product Room', messageCount: 10 }],
        telegramPosts: 10,
        libraryFileCount: 10,
        missionPages: 4,
        missionDbRows: 8,
      })
      return seed
    },
  })

  const { page, call, setViewport, setTheme, assertHiddenWindows, errors } = ctx
  const empA = seed.employees[0]

  // Helper to switch view quickly and deterministically
  const openView = async (viewId, opts = {}) => {
    if (viewId === 'messages') {
      if (opts.clearConversation) {
        await call('view.open', { kind: 'messages' })
      } else {
        await page.locator('.company-navigation .messages-view-trigger').click()
        if (opts.openEmpId) {
          const empBtn = page.locator(`.message-sidebar .message-contact[data-employee="${opts.openEmpId}"]`).first()
          if (await empBtn.isVisible().catch(() => false)) {
            await empBtn.click()
            await page.locator('.message-conversation .transcript').waitFor({ state: 'visible', timeout: 10_000 })
          }
        }
      }
      await expect(page.locator('.message-view:not([hidden])')).toBeVisible()
    } else if (viewId === 'library') {
      await page.locator('.company-navigation .library-view-trigger').click()
      await expect(page.locator('.library-view:not([hidden])')).toBeVisible()
    } else if (viewId === 'plan') {
      await page.locator('.company-navigation .plan-view-trigger').click()
      await expect(page.locator('.mission-workspace:not([hidden]) .app-shell')).toBeVisible({ timeout: 20_000 })
    }
    await waitDoubleRaf(page)
  }

  // Ensure Library has Aster folder open so file thumbnails & list-table exist during matrix checks
  await openView('library')
  const shelf = page.locator('.library-view')
  const empFolderCard = shelf.locator('.library-folder-card', { hasText: 'Aster' }).first()
  await expect(empFolderCard).toBeVisible({ timeout: 20_000 })
  await empFolderCard.click()
  await expect(shelf.locator('.library-file-card[data-entry-name="Q4_Systems_Review.pdf"]')).toBeVisible({ timeout: 20_000 })

  // Ensure Mission opens Delivery Tracker Hub page so DB + sidebar + page content are active
  await openView('plan')
  const dbNav = page.locator('.mission-workspace .sidebar .sidebar-page').filter({ hasText: 'Delivery Tracker Hub' }).first()
  if (await dbNav.count()) {
    await dbNav.click()
    await expect(page.locator('.mission-workspace .database-table')).toBeVisible({ timeout: 15_000 })
  }

  // -------------------------------------------------------------------------
  // 1. UI Theme-Switch Round-Trips via Settings UI & Spotlight UI
  // -------------------------------------------------------------------------
  await openView('library')
  await openApplicationSettings(page)
  const settings = page.locator('.view-preferences-panel')
  await expect(settings).toBeVisible()
  await settings.locator('[data-theme-option="light"]').click()
  await expect.poll(() => page.evaluate(() => document.documentElement.dataset.theme), { timeout: 10_000 }).toBe('light')
  await settings.getByRole('button', { name: /^(Close settings|关闭设置)$/ }).click()
  await expect(settings).toHaveCount(0)
  recordCheck(
    'uiThemeRoundTrip',
    (await page.locator('section.library-view').getAttribute('data-tone')) === 'light',
    'Settings UI theme switch to light updates html[data-theme] and library data-tone',
  )

  await page.keyboard.press(`${MOD_KEY}+k`)
  const spotlight = page.locator('.spotlight-dialog')
  await expect(spotlight).toBeVisible()
  await spotlight.locator('input').fill('Theme · Sage')
  await expect(spotlight.locator('.spotlight-row').first()).toContainText(/Sage/i)
  await page.keyboard.press('Enter')
  await expect(spotlight).toHaveCount(0)
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'sage')
  await expect(page.locator('.ambient-feedback-pill')).toBeVisible()
  recordCheck(
    'uiThemeRoundTrip',
    (await page.locator('section.library-view').getAttribute('data-tone')) === 'dark',
    'Spotlight UI theme switch to Sage updates html[data-theme] and library data-tone',
  )

  // -------------------------------------------------------------------------
  // 2. Full 6 Themes × 3 Viewports × 3 Views Matrix
  // -------------------------------------------------------------------------
  for (const theme of CANONICAL_THEMES) {
    const expectedTone = DARK_THEMES.has(theme) ? 'dark' : 'light'
    await setTheme(theme)

    for (const [w, h] of VIEWPORTS) {
      await setViewport(w, h)

      for (const viewId of VIEWS) {
        const label = `${theme}@${w}x${h}:${viewId}`
        if (viewId === 'messages') {
          // At <=760px check sidebar with NO conversation selected so sidebar is visible!
          await openView('messages', w <= 760 ? { clearConversation: true } : { openEmpId: empA.id })
          if (w <= 760) {
            await page.mouse.move(0, 0)
            await page.evaluate(() => (document.activeElement instanceof HTMLElement ? document.activeElement.blur() : null))
            await waitDoubleRaf(page)
          }
        } else {
          await openView(viewId)
        }

        if (viewId === 'library') {
          const tone = await page.locator('section.library-view').getAttribute('data-tone')
          recordCheck('geometry', tone === expectedTone, `${label} data-tone`, { expectedTone, actual: tone })
        } else if (viewId === 'plan') {
          const tone = await page.locator('section.mission-workspace').getAttribute('data-tone')
          recordCheck('geometry', tone === expectedTone, `${label} data-tone`, { expectedTone, actual: tone })
        }

        const geom = await auditViewportGeometry(page, label)
        recordCheck('geometry', geom.ok, label, geom.ok ? null : {
          clippedControls: geom.clippedControls,
          documentOverflow: geom.documentOverflow,
          stageOverflows: geom.stageOverflows,
          headerIssues: geom.headerIssues,
          sidebarTimeMenuOverlaps: geom.sidebarTimeMenuOverlaps,
        })

        // Run WCAG contrast once per theme × view at 1440x900
        if (w === 1440) {
          const wcag = await auditWcagContrast(page, `${theme}:${viewId}`, { minNormal: 4.5, minLarge: 3.0 })
          recordCheck('wcagContrast', wcag.ok, `${theme}:${viewId}`, wcag.ok ? null : {
            tokenFailures: wcag.tokenFailures,
            domFailures: wcag.domFailures,
          })
        }

        // Dark-mode Library thumbnail check (grid + list) at 1440x900
        if (DARK_THEMES.has(theme) && viewId === 'library' && w === 1440) {
          const gridThumbAudit = await auditDarkLibraryThumbnails(page)
          recordCheck('darkThumbnails', gridThumbAudit.ok, `${theme}:grid-thumbnails`, gridThumbAudit.ok ? null : gridThumbAudit.failures)

          // Switch to List view & check list thumbnails + responsive table at 960 & 740
          const listToggle = shelf.locator('.library-view-toggle button').nth(1)
          if (await listToggle.isVisible().catch(() => false)) {
            await listToggle.click()
            await expect(shelf.locator('.library-list-table')).toBeVisible()
            const listThumbAudit = await auditDarkLibraryThumbnails(page)
            recordCheck('darkThumbnails', listThumbAudit.ok, `${theme}:list-thumbnails`, listThumbAudit.ok ? null : listThumbAudit.failures)
            // Switch back to Grid
            await shelf.locator('.library-view-toggle button').nth(0).click()
            await expect(shelf.locator('.library-shelf-grid')).toBeVisible()
          }
        }
      }
    }
  }

  // -------------------------------------------------------------------------
  // 3. Responsive .library-list-table at 960x780 & 740x780
  // -------------------------------------------------------------------------
  await setTheme('white')
  await openView('library')
  await shelf.locator('.library-view-toggle button').nth(1).click()
  await expect(shelf.locator('.library-list-table')).toBeVisible()

  for (const [w, h] of [
    [960, 780],
    [740, 780],
  ]) {
    await setViewport(w, h)
    const tableMetrics = await page.evaluate((vw) => {
      const scroll = document.querySelector('.library-list-scroll')
      const table = document.querySelector('.library-list-table')
      if (!scroll || !table) return { missing: true }
      const sr = scroll.getBoundingClientRect()
      const tr = table.getBoundingClientRect()
      const ths = [...table.querySelectorAll('thead th')]
      const visibleThs = ths
        .filter((th) => getComputedStyle(th).display !== 'none' && th.getBoundingClientRect().width > 0)
        .map((th) => ({ text: th.textContent?.trim() || '', width: Math.round(th.getBoundingClientRect().width) }))
      const nameWidth = ths[0]?.getBoundingClientRect().width ?? 0
      return {
        missing: false,
        tableOverflow: tr.width > sr.width + 2 || scroll.scrollWidth > scroll.clientWidth + 2,
        tableWidth: Math.round(tr.width),
        scrollWidth: scroll.scrollWidth,
        clientWidth: scroll.clientWidth,
        nameWidth: Math.round(nameWidth),
        minNameWidth: vw >= 900 ? 220 : 150,
        crushedCols: visibleThs.filter((c) => c.width < 48),
      }
    }, w)
    const listGeom = await auditViewportGeometry(page, `library-list@${w}x${h}`)
    const ok =
      !tableMetrics.missing &&
      !tableMetrics.tableOverflow &&
      tableMetrics.nameWidth >= tableMetrics.minNameWidth &&
      tableMetrics.crushedCols.length === 0 &&
      listGeom.ok
    recordCheck('libraryListTable', ok, `library-list@${w}x${h}`, ok ? null : { tableMetrics, listGeom })
  }
  await shelf.locator('.library-view-toggle button').nth(0).click()

  // -------------------------------------------------------------------------
  // 4. Mission <=760px Sidebar & Horizontal .database-table Scroll
  // -------------------------------------------------------------------------
  await setViewport(740, 780)
  await openView('plan')
  const missionMetrics = await page.evaluate(() => {
    const ws = document.querySelector('.mission-workspace')
    const main = ws?.querySelector('.main-pane')
    const sidebar = ws?.querySelector('aside.sidebar')
    const wrap = ws?.querySelector('.database-table-wrap')
    const table = ws?.querySelector('table.database-table')
    if (!ws || !main || !wrap || !table) return { missing: true }
    const mr = main.getBoundingClientRect()
    const sr = sidebar ? sidebar.getBoundingClientRect() : null
    const tableFs = parseFloat(getComputedStyle(table).fontSize || '0')
    const wrapOverflowX = getComputedStyle(wrap).overflowX
    const prevScroll = wrap.scrollLeft
    wrap.scrollLeft = 100
    const scrolled = wrap.scrollLeft
    wrap.scrollLeft = prevScroll
    const headerCells = [...table.querySelectorAll('thead th')].filter((th) => {
      const r = th.getBoundingClientRect()
      return r.width > 0 && !th.classList.contains('add-property-cell') && !th.querySelector('input[type="checkbox"]')
    })
    const narrowCols = headerCells
      .filter((th) => th.getBoundingClientRect().width < 80)
      .map((th) => ({ text: th.textContent?.trim(), width: Math.round(th.getBoundingClientRect().width) }))
    return {
      missing: false,
      mainWidth: Math.round(mr.width),
      mainOverflow: main.scrollWidth > main.clientWidth + 2,
      sidebarVisibleWidth: sr ? Math.round(sr.width) : 0,
      tableFontSize: tableFs,
      wrapOverflowX,
      wrapScrollWidth: wrap.scrollWidth,
      wrapClientWidth: wrap.clientWidth,
      canScrollHorizontally: wrap.scrollWidth <= wrap.clientWidth || scrolled > 0,
      narrowCols,
    }
  })
  const missionOk =
    !missionMetrics.missing &&
    missionMetrics.mainWidth >= 500 &&
    !missionMetrics.mainOverflow &&
    missionMetrics.tableFontSize >= 12 &&
    ['auto', 'scroll'].includes(missionMetrics.wrapOverflowX) &&
    missionMetrics.canScrollHorizontally &&
    missionMetrics.narrowCols.length === 0
  recordCheck('missionNarrowDb', missionOk, 'mission-narrow-db@740x780', missionOk ? null : missionMetrics)

  // Narrow <=760px Mission sidebar drawer toggle interaction
  const narrowSidebarToggle = page
    .locator('.mission-workspace header.topbar button[aria-label*="sidebar" i], .mission-workspace header.topbar button[aria-label*="侧边栏"]')
    .first()
  if (await narrowSidebarToggle.isVisible().catch(() => false)) {
    await narrowSidebarToggle.click()
    await expect(page.locator('.mission-workspace .app-shell.drawer-open aside.sidebar.mission-sidebar-drawer')).toBeVisible({
      timeout: 10_000,
    })
    const drawerWidth = await page
      .locator('.mission-workspace aside.sidebar.mission-sidebar-drawer')
      .evaluate((el) => Math.round(el.getBoundingClientRect().width))
    const collapseBtn = page
      .locator('.mission-workspace aside.sidebar.mission-sidebar-drawer button[aria-label*="Collapse sidebar" i], .mission-workspace aside.sidebar.mission-sidebar-drawer button[aria-label*="收起侧边栏"]')
      .first()
    if (await collapseBtn.isVisible().catch(() => false)) {
      await collapseBtn.click()
    } else {
      await page.keyboard.press('Escape')
    }
    await expect(page.locator('.mission-workspace .app-shell.drawer-open')).toHaveCount(0, { timeout: 10_000 })
    recordCheck(
      'missionNarrowDb',
      drawerWidth >= 180,
      'mission-narrow-sidebar-toggle@740x780',
      drawerWidth >= 180 ? null : { drawerWidth },
    )
  } else {
    recordCheck('missionNarrowDb', false, 'mission-narrow-sidebar-toggle@740x780', { missingToggle: true })
  }

  // -------------------------------------------------------------------------
  // 5. Header 601-780px (740x780) with GlobalActivityPill active
  // -------------------------------------------------------------------------
  await openView('messages', { openEmpId: empA.id })
  const holdFile = path.join(ctx.f.control, `${empA.id}.hold-user`)
  fs.writeFileSync(holdFile, '')
  try {
    await call('direct.send', {
      employee: empA.id,
      text: 'Hold turn briefly to verify 740x780 header layout with GlobalActivityPill.',
      clientMessageId: 'matrix-pill-hold',
    })
    await expect(page.locator('.global-activity-pill')).toBeVisible({ timeout: 15_000 })
    const pillHeaderGeom = await auditViewportGeometry(page, 'header-with-activity-pill@740x780')
    const pillOk = pillHeaderGeom.ok && pillHeaderGeom.headerIssues.length === 0 && !pillHeaderGeom.documentOverflow
    recordCheck(
      'headerActivityPill',
      pillOk,
      'header-with-activity-pill@740x780',
      pillOk
        ? null
        : {
            headerIssues: pillHeaderGeom.headerIssues,
            clippedControls: pillHeaderGeom.clippedControls,
            documentOverflow: pillHeaderGeom.documentOverflow,
            stageOverflows: pillHeaderGeom.stageOverflows,
          },
    )
  } finally {
    fs.rmSync(holdFile, { force: true })
    await expect(page.locator('.global-activity-pill')).toHaveCount(0, { timeout: 20_000 }).catch(() => {})
  }

  // -------------------------------------------------------------------------
  // 6. AmbientFeedbackIsland Stage Centering (with & without SharedDrawer)
  // -------------------------------------------------------------------------
  await setViewport(1440, 900)
  // Build history: Library -> Message (empA) -> Mission so header Back/Forward emits AmbientFeedbackIsland with sidebars open
  await openView('library')
  await call('view.open', { kind: 'messages', employee: empA.id })
  await expect(page.locator('.message-view:not([hidden]) .message-conversation .transcript')).toBeVisible({ timeout: 10_000 })
  await openView('plan')

  const checkIslandCenter = async (viewLabel, expectedViewSel, stageSelector, triggerFn) => {
    await triggerFn()
    await expect(page.locator(expectedViewSel)).toBeVisible({ timeout: 8_000 })
    const pill = page.locator('.ambient-feedback-pill').first()
    await expect(pill).toBeVisible({ timeout: 8_000 })
    const metrics = await page.evaluate((sel) => {
      const pillEl = document.querySelector('.ambient-feedback-pill')
      const stageEl = document.querySelector(sel)
      if (!pillEl || !stageEl) return { missing: true, sel }
      const pr = pillEl.getBoundingClientRect()
      const sr = stageEl.getBoundingClientRect()
      const pillCx = (pr.left + pr.right) / 2
      const stageCx = (sr.left + sr.right) / 2
      return {
        missing: false,
        deltaCx: +Math.abs(pillCx - stageCx).toFixed(1),
        pillLeft: Math.round(pr.left),
        pillRight: Math.round(pr.right),
        stageLeft: Math.round(sr.left),
        stageRight: Math.round(sr.right),
        insideStage: pr.left >= sr.left + 4 && pr.right <= sr.right - 4,
      }
    }, stageSelector)
    const ok = !metrics.missing && metrics.deltaCx <= 24 && metrics.insideStage
    recordCheck('ambientIslandCenter', ok, viewLabel, ok ? null : metrics)
  }

  const navBackBtn = page.locator('.header-history-btn[aria-label="Navigate back"]')
  const navFwdBtn = page.locator('.header-history-btn[aria-label="Navigate forward"]')

  // Back to Message
  await checkIslandCenter('island-messages-1440', '.message-view:not([hidden])', '.message-view .message-stage', () =>
    navBackBtn.click(),
  )
  // Back to Library
  await checkIslandCenter('island-library-1440', '.library-view:not([hidden])', '.library-view .library-content', () =>
    navBackBtn.click(),
  )
  // Forward to Message, then Forward to Mission
  await navFwdBtn.click()
  await expect(page.locator('.message-view:not([hidden])')).toBeVisible()
  await checkIslandCenter('island-mission-1440', '.mission-workspace:not([hidden])', '.mission-workspace .main-pane', () =>
    navFwdBtn.click(),
  )

  // Also test Message with SharedDrawer open
  await openView('messages', { openEmpId: empA.id })
  await call('view.shared', { enabled: true })
  await expect(page.locator('.shared-drawer')).toBeVisible({ timeout: 10_000 })
  await checkIslandCenter('island-messages-shared-drawer-1440', '.message-view:not([hidden])', '.message-view .message-stage', async () => {
    const copyCodeBtn = page.locator('.message-conversation .rich-code-block button.rich-code-copy').first()
    if (await copyCodeBtn.isVisible().catch(() => false)) {
      await copyCodeBtn.click()
    } else {
      const turn = page.locator('.message-conversation .turn.assistant').last()
      await turn.hover()
      await turn.locator('.message-quick-btn[aria-label="Quick copy"]').click()
    }
  })
  await call('view.shared', { enabled: false })

  await assertHiddenWindows()
  assert.deepEqual(errors, [], `Unexpected page errors: ${errors.join('; ')}`)

  const summary = {
    passed: findings.length === 0,
    auditOnly,
    mode: web ? 'web' : 'desktop',
    themes: CANONICAL_THEMES,
    viewports: VIEWPORTS,
    views: VIEWS,
    categoryCounts,
    failureCount: findings.length,
    findings,
    errors,
  }
  fs.mkdirSync(path.dirname(outPath), { recursive: true })
  fs.writeFileSync(outPath, JSON.stringify(summary, null, 2) + '\n')

  console.log('\n=== Visual & Contrast Matrix Summary ===')
  for (const [cat, c] of Object.entries(categoryCounts)) {
    console.log(`  ${cat.padEnd(22)} pass=${c.pass}  fail=${c.fail}`)
  }
  console.log(`VISUAL_MATRIX_JSON=${outPath}`)

  if (!auditOnly) {
    assert.equal(findings.length, 0, `Visual/contrast matrix failed with ${findings.length} violation(s). See ${outPath}`)
  }
  console.log(`PASS visual-contrast-matrix-test (auditOnly=${auditOnly}, violations=${findings.length})`)
} finally {
  await ctx?.cleanClose().catch(() => {})
}
