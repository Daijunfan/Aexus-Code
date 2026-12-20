// Hidden-window Desktop UI test for Library file viewer up-level navigation:
// 1. NativeStudyStudio topbar renders an unmistakable Back-to-parent button (← Back / 返回上一级)
//    preserving the Back to Library accessible name + clickable parent-folder breadcrumbs.
// 2. Clicking the up-level button, clicking any parent/ancestor breadcrumb, or clicking the top-left
//    window Back (<) / pressing Mod+[ steps back inside Library first (closing the file back to its
//    parent folder with dirty-edit auto-save, then stepping up folders) before falling back to cross-view history.
// 3. LibraryFileInspector also renders clickable parent-folder breadcrumbs and integrates with top-left <.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { _electron as electron, expect } from '@playwright/test'
import { fixtureCore } from './fixtures/headless-core.mjs'
import { desktopExecutable } from './fixtures/desktop-app.mjs'

const out = path.resolve('test-output', 'library-file-up-navigation')
fs.rmSync(out, { recursive: true, force: true })
fs.mkdirSync(out, { recursive: true })

const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ac-lib-up-nav-')))
let f, app, page
const errors = []
const checks = []
const pass = (msg) => {
  checks.push(msg)
  console.log('PASS ' + msg)
}

try {
  const application = process.env.AEXUS_BOT_TEST_APP
  f = await fixtureCore({
    ...(application ? { AEXUS_BOT_BUILTIN_PLUGINS: path.join(application, 'Contents/Resources/plugins') } : {}),
  })
  const core = async (cmd, args = {}) => {
    const res = await f.request(null, cmd, args)
    assert.ok(res.ok, `${cmd}: ${res.error}`)
    return res.data
  }
  await core('settings.set', { language: 'en', theme: 'light' })

  const emp = await core('card.create', {
    title: 'Researcher',
    folderName: 'researcher',
    engine: 'codex',
    model: 'gpt-6-luna',
    effort: 'low',
  })
  await f.ready(emp.id)

  const reportsDir = path.join(emp.cwd, 'reports')
  fs.mkdirSync(reportsDir, { recursive: true })
  const apiMdPath = path.join(reportsDir, 'api.md')
  fs.writeFileSync(apiMdPath, '# API Notes\n\nInitial gateway configuration notes.\n', 'utf8')
  const helperPyPath = path.join(reportsDir, 'helper.py')
  fs.writeFileSync(helperPyPath, 'def greet(name: str) -> str:\n    return f"Hello, {name}"\n', 'utf8')

  await f.stop()

  const env = { ...f.env, AEXUS_BOT_HIDDEN: '1', AEXUS_BOT_WIDTH: '1360', AEXUS_BOT_HEIGHT: '840' }
  delete env.ELECTRON_RUN_AS_NODE
  app = await electron.launch({
    ...(application ? { executablePath: desktopExecutable(application) } : {}),
    args: application ? [] : [path.resolve('.')],
    env,
  })
  page = await app.firstWindow()
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`))
  await page.waitForSelector('.office-home', { timeout: 20000 })

  const MOD_KEY = process.platform === 'darwin' ? 'Meta' : 'Control'
  // Start in Messages (Bots) so cross-view history has [Messages, Library]
  await page.keyboard.press(`${MOD_KEY}+2`)
  await expect(page.locator('.message-view:not([hidden])')).toBeVisible({ timeout: 10000 })

  // Switch to Library
  await page.keyboard.press(`${MOD_KEY}+1`)
  const shelf = page.locator('.library-view')
  await expect(shelf).toBeVisible({ timeout: 15000 })

  // Drill into Researcher -> reports -> open api.md
  await shelf.locator('.library-nav-leaf').filter({ hasText: 'Researcher' }).first().click()
  const reportsCard = shelf.locator('[data-entry-name="reports"]')
  await expect(reportsCard).toBeVisible({ timeout: 15000 })
  await reportsCard.click()

  const apiCard = shelf.locator('[data-entry-name="api.md"]')
  await expect(apiCard).toBeVisible({ timeout: 15000 })
  await apiCard.click()

  // 1. Verify NativeStudyStudio up-level back button + clickable breadcrumbs + topbar height
  const studio = page.locator('.library-studio-root')
  await expect(studio).toBeVisible({ timeout: 20000 })
  await expect(studio).toContainText('Initial gateway configuration notes.', { timeout: 20000 })

  const backParentBtn = studio.locator('[data-studio-back-parent="true"]')
  await expect(backParentBtn).toBeVisible()
  await expect(backParentBtn).toHaveAttribute('aria-label', 'Back to Library')
  await expect(backParentBtn).toHaveAttribute('title', /reports/)
  await expect(backParentBtn).toContainText('Back')

  const studioCrumbs = studio.locator('.library-studio-breadcrumbs .library-crumb')
  await expect(studioCrumbs).toHaveCount(3)
  await expect(studioCrumbs.nth(0)).toHaveText('All Spaces')
  await expect(studioCrumbs.nth(1)).toHaveText('Researcher')
  await expect(studioCrumbs.nth(2)).toHaveText('reports')

  const topbarHeight = await studio.locator('.library-studio-topbar').evaluate((el) => el.getBoundingClientRect().height)
  assert.ok(topbarHeight <= 42, `Studio topbar height ${topbarHeight}px must remain <= 42px`)

  await page.screenshot({ path: path.join(out, '01-studio-file-up-nav-light.png'), animations: 'disabled' })
  await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'))
  await page.waitForTimeout(120)
  await page.screenshot({ path: path.join(out, '02-studio-file-up-nav-dark.png'), animations: 'disabled' })
  await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'light'))
  pass('NativeStudyStudio renders clear Back button, clickable parent breadcrumbs, and <=42px topbar')

  // 2. Clicking the up-level Back button returns to immediate parent folder (reports)
  await backParentBtn.click()
  await expect(studio).toHaveCount(0)
  await expect(shelf.locator('[data-entry-name="api.md"]')).toBeVisible({ timeout: 10000 })
  await expect(shelf.locator('.library-breadcrumbs .library-crumb.is-current')).toHaveText('reports')
  pass('Up-level Back button returns directly to parent folder "reports"')

  // 3. Reopen api.md -> test top-left window Back (<) stepping inside Library first
  const navBack = page.locator('.header-history-btn[aria-label="Navigate back"]')
  const navForward = page.locator('.header-history-btn[aria-label="Navigate forward"]')
  await apiCard.click()
  await expect(studio).toBeVisible({ timeout: 15000 })
  await expect(navBack).toBeEnabled()

  // First < (via Mod+[ hotkey!) closes api.md back to reports (must stay in Library!)
  await page.keyboard.press(`${MOD_KEY}+[`)
  await expect(studio).toHaveCount(0)
  await expect(shelf).toBeVisible()
  await expect(shelf.locator('.library-breadcrumbs .library-crumb.is-current')).toHaveText('reports')

  // Second < (via button click!) goes up to Researcher (must stay in Library!)
  await navBack.click()
  await expect(shelf.locator('.library-breadcrumbs .library-crumb.is-current')).toHaveText('Researcher')

  // Forward > steps back into reports!
  await expect(navForward).toBeEnabled()
  await navForward.click()
  await expect(shelf.locator('.library-breadcrumbs .library-crumb.is-current')).toHaveText('reports')
  pass('Top-left window Back (<), Forward (>), and Mod+[ step through Library file & folder history first')

  // 4. Dirty inline edit auto-save guard when navigating back via top-left <
  await shelf.locator('[data-entry-name="api.md"]').click()
  await expect(studio).toBeVisible({ timeout: 15000 })
  await studio.locator('[data-studio-edit="true"]').click()
  const editor = studio.locator('.library-studio-editor-textarea')
  await expect(editor).toBeVisible({ timeout: 10000 })
  await editor.fill('# API Notes\n\nUpdated and auto-saved on top-bar Back.\n')
  await navBack.click()
  await expect(studio).toHaveCount(0, { timeout: 10000 })
  assert.match(fs.readFileSync(apiMdPath, 'utf8'), /Updated and auto-saved on top-bar Back/)
  await expect(shelf.locator('.library-breadcrumbs .library-crumb.is-current')).toHaveText('reports')
  pass('Top-left Back (<) auto-saves dirty inline edits before returning to parent folder')

  // 5. Clicking ancestor breadcrumb inside NativeStudyStudio jumps directly to that ancestor
  await shelf.locator('[data-entry-name="api.md"]').click()
  await expect(studio).toBeVisible({ timeout: 15000 })
  await studio.locator('[data-studio-crumb-index="1"]').click()
  await expect(studio).toHaveCount(0)
  await expect(shelf.locator('.library-breadcrumbs .library-crumb.is-current')).toHaveText('Researcher')
  await expect(shelf.locator('[data-entry-name="reports"]')).toBeVisible()
  pass('Clicking ancestor breadcrumb in NativeStudyStudio jumps straight to Researcher')

  // 6. LibraryFileInspector clickable breadcrumbs + top-left <
  await shelf.locator('[data-entry-name="reports"]').click()
  await shelf.locator('[data-entry-name="helper.py"]').click()
  const inspect = page.locator('.library-inspect-shell')
  await expect(inspect).toBeVisible({ timeout: 15000 })
  const inspectCrumbs = inspect.locator('.library-breadcrumbs button.library-crumb')
  await expect(inspectCrumbs).toHaveCount(3)
  await expect(inspectCrumbs.nth(2)).toHaveText('reports')
  await page.screenshot({ path: path.join(out, '03-inspector-file-up-nav-light.png'), animations: 'disabled' })
  // Click top-left < -> returns to reports
  await navBack.click()
  await expect(inspect).toHaveCount(0)
  await expect(shelf.locator('.library-breadcrumbs .library-crumb.is-current')).toHaveText('reports')
  // Open helper.py again and click ancestor crumb Researcher
  await shelf.locator('[data-entry-name="helper.py"]').click()
  await expect(inspect).toBeVisible({ timeout: 15000 })
  await inspect.locator('[data-inspector-crumb-index="1"]').click()
  await expect(inspect).toHaveCount(0)
  await expect(shelf.locator('.library-breadcrumbs .library-crumb.is-current')).toHaveText('Researcher')
  pass('LibraryFileInspector renders clickable breadcrumbs and integrates with top-left Back (<)')

  // 7. Exhausting Library internal history falls back cleanly to cross-view Bots <-> Library
  await shelf.locator('[data-tree-id="root"]').click()
  await expect(shelf.locator('.library-breadcrumbs .library-crumb.is-current')).toHaveText('All Spaces')
  // Step back through Library folder stack until cross-view back returns to Bots
  for (let i = 0; i < 12; i += 1) {
    if (await page.locator('.message-view:not([hidden])').isVisible().catch(() => false)) break
    await navBack.click()
    await page.waitForTimeout(80)
  }
  await expect(page.locator('.message-view:not([hidden])')).toBeVisible({ timeout: 10000 })
  await expect(navForward).toBeEnabled()
  await navForward.click()
  await expect(page.locator('.library-view:not([hidden])')).toBeVisible({ timeout: 10000 })
  pass('Exhausting Library history falls back seamlessly to cross-view Bots <-> Library navigation')

  assert.equal(errors.length, 0, 'Unexpected page errors:\n' + errors.join('\n'))
  console.log(`\nALL ${checks.length} LIBRARY UP-NAVIGATION CHECKS PASSED`)
} finally {
  if (app) await app.close().catch(() => {})
  if (f) await f.stop().catch(() => {})
  fs.rmSync(temp, { recursive: true, force: true })
}
