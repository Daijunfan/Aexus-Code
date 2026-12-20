// Round 4 Seat 10 / Round 5 Seat 14 UI Parity Smoke Test (`R4-TST-03`, `R5-TST-01`):
// Verifies in an isolated temporary AEXUS_BOT_HOME (`AEXUS_BOT_HIDDEN=1` Desktop & `--web` headless Chromium) that:
// 1. `view.open { kind: 'news' }` (with and without `chatId`) and `view.open { kind: 'chats' }` redirect cleanly
//    to `messages` with 0 `pageerror`s (`useAppNavigation.ts:468-474`).
// 2. `settings.set { shellTheme: 'dark', theme: 'black' }` and `{ shellTheme: 'light', theme: 'white' }`
//    update `document.documentElement.dataset.theme` (`'black'` / `'white'`) and `dataset.shellTheme` (`'dark'` / `'light'`)
//    cleanly (`AppPreferencesSync.tsx:56, 77-86`).
// 3. Desktop `BrowserWindow` remains strictly hidden and unfocused (`!isVisible() && !isFocused()`), and static
//    contracts for `seat-28` (`mkdirSync` before `result.json`/`failure.json`) and `seat-21` (`buildViewIife` quote regex) hold.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { expect } from '@playwright/test'
import { launchIsolatedApp } from './fixtures/e2e-harness.mjs'

const root = path.resolve(import.meta.dirname, '..')
const web = process.argv.includes('--web')
const mode = web ? 'web' : 'desktop'

const checks = []
function pass(label) {
  checks.push(label)
  console.log(`PASS [seat-r4-10:${mode}] ${label}`)
}

function verifyStaticTestContracts() {
  const seat28Src = fs.readFileSync(path.join(root, 'test/seat-28-webai-markdown-ui-test.mjs'), 'utf8')
  assert.match(
    seat28Src,
    /fs\.mkdirSync\(out,\s*\{\s*recursive:\s*true\s*\}\)\s*\n\s*fs\.writeFileSync\(\s*path\.join\(out,\s*['"]result\.json['"]\)/,
    'seat-28 must call fs.mkdirSync(out, { recursive: true }) immediately before writing result.json',
  )
  assert.match(
    seat28Src,
    /fs\.mkdirSync\(out,\s*\{\s*recursive:\s*true\s*\}\)\s*\n\s*fs\.writeFileSync\(\s*path\.join\(out,\s*['"]failure\.json['"]\)/,
    'seat-28 catch block must call fs.mkdirSync(out, { recursive: true }) immediately before writing failure.json',
  )

  const seat21Src = fs.readFileSync(path.join(root, 'test/seat-21-relay-and-board-engine-test.mjs'), 'utf8')
  assert.doesNotMatch(
    seat21Src,
    /c\.script\.includes\("localStorage\.setItem\('userToken'"\)/,
    'seat-21 must not assert single-quote-only localStorage.setItem(\'userToken\' against esbuild buildViewIife output',
  )
  const expectedRegexLiteral = `/localStorage\\.setItem\\(['"]userToken['"]/`
  const quoteRegexCount = seat21Src.split(expectedRegexLiteral).length - 1
  assert.equal(
    quoteRegexCount,
    2,
    `Expected 2 quote-agnostic userToken regex assertions in seat-21, found ${quoteRegexCount}`,
  )

  pass('Static contracts for seat-28 mkdirSync and seat-21 buildViewIife quote regex verified')
}

async function runIsolatedParitySmokeTest() {
  const ui = await launchIsolatedApp({
    web,
    prepareSeed: async ({ f }) => {
      await f.cli('settings', 'set', '--language', 'en')
    },
  })

  try {
    if (!web && ui.app) {
      const initialHidden = await ui.app.evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows().every((w) => !w.isVisible() && !w.isFocused()),
      )
      assert.equal(initialHidden, true, 'Desktop BrowserWindow must start hidden and unfocused')
    }

    await expect(ui.page.locator('.aexus-bot-root .company-header')).toBeVisible()
    await expect(ui.page.locator('.aexus-bot-root .company-launcher')).toBeVisible()

    const workDir = path.join(ui.tempDir, 'ws-smoke')
    fs.mkdirSync(workDir, { recursive: true })
    const emp = await ui.call('card.create', {
      title: 'Parity Smoke Publisher',
      role: 'Release Verifier',
      engine: 'codex',
      cwd: workDir,
    })
    const botChannel = await ui.call('chat.create', {
      name: 'Parity Smoke Channel',
      kind: 'channel',
      members: [emp.id],
      ownerId: emp.id,
      storage: { mode: 'create' },
    })

    // 1. Verify legacy `news` and `chats` views redirect cleanly to `messages`
    await ui.call('view.open', { kind: 'news' })
    await expect
      .poll(async () => (await ui.call('view.get')).kind, { timeout: 10_000 })
      .toBe('messages')

    await ui.call('view.open', { kind: 'chats' })
    await expect
      .poll(async () => (await ui.call('view.get')).kind, { timeout: 10_000 })
      .toBe('messages')

    await ui.call('view.open', { kind: 'news', chatId: botChannel.id })
    await expect
      .poll(
        async () => {
          const v = await ui.call('view.get')
          return `${v.kind}:${v.chatId ?? ''}`
        },
        { timeout: 10_000 },
      )
      .toBe(`messages:${botChannel.id}`)
    await ui.page
      .locator(`.bot-channel-conversation[data-bot-channel-id="${botChannel.id}"]`)
      .waitFor({ state: 'visible' })
    pass(`Legacy 'news', 'chats', and 'news' + chatId routes redirect cleanly to 'messages' (${mode})`)

    // 2. Verify monochrome shellTheme / theme switching updates dataset.theme & dataset.shellTheme
    await ui.call('settings.set', { shellTheme: 'dark', theme: 'black' })
    await expect
      .poll(
        () =>
          ui.page.evaluate(() => ({
            theme: document.documentElement.dataset.theme,
            shellTheme: document.documentElement.dataset.shellTheme,
          })),
        { timeout: 10_000 },
      )
      .toEqual({ theme: 'black', shellTheme: 'dark' })

    await ui.call('settings.set', { shellTheme: 'light', theme: 'white' })
    await expect
      .poll(
        () =>
          ui.page.evaluate(() => ({
            theme: document.documentElement.dataset.theme,
            shellTheme: document.documentElement.dataset.shellTheme,
          })),
        { timeout: 10_000 },
      )
      .toEqual({ theme: 'white', shellTheme: 'light' })
    pass(`Monochrome shellTheme ('dark' -> 'black', 'light' -> 'white') updates documentElement dataset cleanly (${mode})`)

    if (!web && ui.app) {
      const endHidden = await ui.app.evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows().every((w) => !w.isVisible() && !w.isFocused()),
      )
      assert.equal(endHidden, true, 'Desktop BrowserWindow must remain hidden and unfocused at test end')
    }
    await ui.assertHiddenWindows()
    assert.deepEqual(ui.errors, [], `Expected 0 pageerror events in ${mode} smoke test, got: ${ui.errors.join('; ')}`)
    pass(`Zero pageerror events and strict hidden-window invariants preserved (${mode})`)
  } finally {
    await ui.cleanClose()
  }
}

verifyStaticTestContracts()
await runIsolatedParitySmokeTest()
console.log(`ALL ${checks.length} SEAT-R4-10 UI PARITY SMOKE CHECKS PASSED (${mode})`)
