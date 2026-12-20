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
const out = path.join(root, 'test-output', 'competitor-craft')
fs.mkdirSync(out, { recursive: true })

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agents-competitor-craft-'))
let app, f, page
const errors = []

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

try {
  const application = process.env.AEXUS_BOT_TEST_APP
  f = await fixtureCore({
    AEXUS_BOT_HOME: home,
    ...(application ? { AEXUS_BOT_BUILTIN_PLUGINS: path.join(application, 'Contents/Resources/plugins') } : {}),
  })
  const empA = await f.create('Aster')
  const empB = await f.create('Rowan')
  fs.writeFileSync(
    path.join(empA.cwd, 'spring_motion.py'),
    '"""GPU compositor motion helpers."""\n\ndef ease_out_quint(t: float) -> float:\n    return 1.0 - (1.0 - t) ** 5\n\nif __name__ == "__main__":\n    print(ease_out_quint(0.6))\n',
  )
  fs.writeFileSync(
    path.join(empA.cwd, 'release_notes.md'),
    '# Release Notes\n\n- Whisper-soft Telegram water ripple\n- macOS Spacebar Quick Look in Library\n- Raycast Spotlight with live Mission pages\n',
  )
  await f.stop()

  const env = {
    ...f.env,
    AEXUS_BOT_HOME: home,
    AEXUS_BOT_HIDDEN: '1',
    AEXUS_BOT_WIDTH: '1360',
    AEXUS_BOT_HEIGHT: '860',
  }
  delete env.ELECTRON_RUN_AS_NODE
  app = await electron.launch({
    executablePath: application ? desktopExecutable(application) : require('electron'),
    args: application ? [] : [root],
    env,
  })
  page = await app.firstWindow()
  page.setDefaultTimeout(20000)
  page.on('pageerror', (err) => errors.push(err.message))
  assert.equal(
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().every((w) => !w.isVisible())),
    true,
    'Desktop window must stay hidden',
  )

  const call = (cmd, args = {}) => page.evaluate(([c, a]) => window.agents.call(c, a), [cmd, args])
  await expect(page.locator('.company-navigation')).toBeVisible()
  await call('settings.set', { language: 'en', theme: 'violet' })
  await page.setViewportSize({ width: 1360, height: 860 })

  // Seed Mission Notebook page with multiple headings for Spotlight fuzzy jump, reading hairline & Copy MD
  const missionPage = await call('notebook.call', {
    method: 'page.create',
    params: { title: 'Q4 Launch Architecture', icon: '🚀', color: 'white' },
  })
  const longMarkdown = [
    '## Visual Language',
    'Liquid glass surfaces, whisper-soft neutral water ripples, and zero-jank compositor motion.',
    '',
    ...Array.from({ length: 16 }, (_, idx) => `Paragraph ${idx + 1}: Every interaction must feel calm, immediate, and physically grounded across light and dark appearances.`),
    '',
    '## Performance Budget',
    'All scroll listeners execute inside requestAnimationFrame with pure transform updates and zero layout thrash.',
    '',
    ...Array.from({ length: 14 }, (_, idx) => `Metric ${idx + 1}: Maintaining 120fps frame pacing on wide displays while keeping memory bounded.`),
    '',
    '## Keyboard Ergonomics',
    'Every destination is reachable within two keystrokes via Command Palette, Spacebar Quick Look, and Focus Mode.',
  ].join('\n\n')
  await call('notebook.call', {
    method: 'page.write-markdown',
    params: { pageId: missionPage.id, mode: 'replace', markdown: longMarkdown },
  })

  // Seed group, channel (multi-day posts), and rich code reply from Aster
  await call('chat.create', { name: 'Design Systems', members: [empA.id, empB.id] })
  const tgNews = await call('channel.source-add', {
    plugin: 'telegram',
    locator: 'tg_craft_dispatch',
    name: 'Product Craft Weekly',
  })
  const now = Date.now()
  for (let i = 0; i < 12; i++) {
    const dayOffset = i < 6 ? 86400000 : 0
    await call('channel.publish', {
      sourceId: tgNews.id,
      externalId: `craft-post-${i}`,
      publishedAt: now - dayOffset - (12 - i) * 300000,
      title: `Interface Craft #${i + 1}: Designing Above Native Standards`,
      body: `Issue ${i + 1}: Floating scroll-only date capsules, magnetic file drop overlays, and instant Spotlight navigation keep users in deep flow.`,
      authorName: 'Product Craft Weekly',
      telegram: {
        views: 15200 + i * 280,
        subscriberCount: 112000,
        reactions: [
          { emoji: '❤️', count: 31 + i },
          { emoji: '🔥', count: 14 + i },
        ],
      },
    })
  }

  await call('direct.send', {
    employee: empA.id,
    text: 'Show me a clean spring helper snippet.',
    clientMessageId: 'craft-q1',
  })
  await expect.poll(async () => (await call('session.status', { employee: empA.id }))[0].busy).toBe(false)
  const codeReply = [
    'Here is a crisp compositor-only spring helper:',
    '',
    '```javascript',
    'export function springGlide(el, dx) {',
    '  const easing = "cubic-bezier(0.22, 1.08, 0.36, 1)";',
    '  return el.animate([{ transform: `translate3d(${dx}px, 0, 0)` }, { transform: "none" }], { duration: 240, easing });',
    '}',
    '```',
  ].join('\n')
  const posted = await f.request(await f.token(empA.id), 'direct.post', {
    text: codeReply,
    clientMessageId: 'craft-a1',
  })
  assert.ok(posted.ok, posted.error)

  // 1. Raycast / Linear Universal Command Palette (Cmd/Ctrl+J) + Theme Switch + Employee Jump
  await page.locator('.company-navigation').getByRole('button', { name: 'Library', exact: true }).click()
  await expect(page.locator('.library-view')).toBeVisible()

  const spotlightTrigger = page.locator('.header-spotlight-trigger')
  await expect(spotlightTrigger).toBeVisible()
  await spotlightTrigger.click()
  const spotlight = page.locator('.spotlight-dialog')
  await expect(spotlight).toBeVisible()
  await page.screenshot({ path: path.join(out, '01-spotlight-light.png') })

  // Fuzzy search "black" -> switch Library theme to Black via Spotlight!
  const spotlightInput = spotlight.locator('input')
  await spotlightInput.fill('black')
  await expect(spotlight.locator('.spotlight-row').first()).toContainText('Black')
  await page.keyboard.press('Enter')
  await expect(spotlight).toHaveCount(0)
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'black')
  await expect(page.locator('.ambient-feedback-pill')).toContainText('Black')

  // Reopen via keyboard Cmd/Ctrl+K in Dark theme -> capture dark spotlight screenshot!
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+k' : 'Control+k')
  await expect(spotlight).toBeVisible()
  await page.screenshot({ path: path.join(out, '02-spotlight-dark.png') })

  // Restore Library to white then jump to Aster via Spotlight fuzzy search!
  await spotlightInput.fill('Theme · White')
  await page.keyboard.press('Enter')
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'white')

  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+k' : 'Control+k')
  await expect(spotlight).toBeVisible()
  await spotlightInput.fill('aster')
  await expect(spotlight.locator('.spotlight-row').first()).toContainText('Aster')
  await page.keyboard.press('Enter')
  await expect(page.locator('.message-view')).toBeVisible()
  const assistantBubble = page.locator('.message-conversation .turn.assistant').last()
  await expect(assistantBubble).toBeVisible()
  console.log('PASS 1: Raycast/Linear Universal Command Palette (trigger, Cmd/Ctrl+K, fuzzy theme switch & jump to Aster)')

  // 2. Linear / Craft Keyboard Shortcuts Cheatsheet (Cmd/Ctrl+/)
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+/' : 'Control+/')
  const shortcutsDialog = page.locator('.shortcuts-dialog')
  await expect(shortcutsDialog).toBeVisible()
  await expect(shortcutsDialog).toContainText('Global & Navigation')
  await expect(shortcutsDialog).toContainText('Messaging')
  await expect(shortcutsDialog).toContainText('Library & Mission')
  await page.screenshot({ path: path.join(out, '03-shortcuts-cheatsheet.png') })
  await page.keyboard.press('Escape')
  await expect(shortcutsDialog).toHaveCount(0)
  console.log('PASS 2: Liquid-Glass Keyboard Shortcuts Cheatsheet (Cmd/Ctrl+/ & Esc)')

  // 3. Zen Focus Mode (Cmd/Ctrl+Shift+\) + Exit pill & ambient Exit action
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+Shift+Backslash' : 'Control+Shift+Backslash')
  await expect(page.locator('.office-home')).toHaveAttribute('data-focus-mode', 'true')
  await expect(page.locator('.message-sidebar')).toBeHidden()
  await expect(assistantBubble).toBeVisible()
  const focusStageWidth = await page.locator('.message-stage').evaluate((el) => el.getBoundingClientRect().width)
  assert.ok(focusStageWidth >= 1280, `Focus mode should expand message stage full width, got ${focusStageWidth}`)
  await expect(page.locator('.header-focus-exit')).toBeVisible()
  await expect(page.locator('.ambient-feedback-pill')).toContainText('Focus mode on')
  await page.screenshot({ path: path.join(out, '04-zen-focus-mode.png') })
  await page.locator('.ambient-feedback-pill .ambient-feedback-action').click()
  await expect(page.locator('.office-home')).not.toHaveAttribute('data-focus-mode', 'true')
  await expect(page.locator('.message-sidebar')).toBeVisible()
  console.log(`PASS 3: Zen Focus Mode expands message stage to ${Math.round(focusStageWidth)}px & exits via ambient Exit action`)

  // 4. 1-Click Hover Emoji Quick-Reactions + Cherry Studio Code Block Line Count & Green Copy Pill
  await assistantBubble.hover()
  const quickCelebrate = assistantBubble.getByRole('button', { name: 'Quick react 🎉', exact: true })
  await expect(quickCelebrate).toBeVisible()
  await quickCelebrate.click()
  await expect(assistantBubble.locator('.message-reaction')).toContainText('🎉')
  await expect(quickCelebrate).toHaveAttribute('data-selected', 'true')

  const codeBlock = assistantBubble.locator('.rich-code-block').first()
  await expect(codeBlock.locator('.rich-code-lines')).toHaveText('4 lines')
  const copyCodeBtn = codeBlock.getByRole('button', { name: 'Copy code', exact: true })
  await copyCodeBtn.click()
  await expect(copyCodeBtn).toHaveAttribute('data-copied', 'true')
  await expect(page.locator('.ambient-feedback-pill')).toContainText('Copied code')
  await assistantBubble.hover()
  await page.screenshot({ path: path.join(out, '05-quick-react-and-code-polish.png') })
  console.log('PASS 4: 1-Click Hover Emoji Quick-Reactions + Code Block line count & emerald checkmark copy')

  // 5. Craft / Telegram Magnetic File Drag-and-Drop Overlay
  await page.locator('.conversation-dialog').evaluate((el) => {
    const dt = new DataTransfer()
    dt.items.add(new File(['demo'], 'architecture.png', { type: 'image/png' }))
    el.dispatchEvent(new DragEvent('dragenter', { bubbles: true, cancelable: true, dataTransfer: dt }))
  })
  const dropOverlay = page.locator('.chat-drop-overlay')
  await expect(dropOverlay).toBeVisible()
  await expect(dropOverlay).toContainText('Drop files to attach')
  await expect(dropOverlay).toContainText('Send directly to Aster')
  await page.screenshot({ path: path.join(out, '06-magnetic-drop-overlay.png') })
  await page.locator('.conversation-dialog').evaluate((el) => {
    const dt = new DataTransfer()
    dt.items.add(new File(['demo'], 'architecture.png', { type: 'image/png' }))
    el.dispatchEvent(new DragEvent('dragleave', { bubbles: true, cancelable: true, dataTransfer: dt }))
  })
  await expect(dropOverlay).toHaveCount(0)
  console.log('PASS 5: Magnetic Liquid-Glass File Drag-and-Drop Overlay appears & clears cleanly')

  // 6. Native Telegram Floating Scroll-Only Date Pill in Channel feed
  const channelRow = page.locator('.message-sidebar .message-contact', { hasText: 'Product Craft Weekly' }).first()
  await channelRow.click()
  const channelFeed = page.locator('.channel-feed')
  await expect(page.locator('.channel-news-card')).toHaveCount(12)
  await page.waitForTimeout(250)
  await channelFeed.evaluate((el) => {
    el.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))
    el.scrollTop = Math.round((el.scrollHeight - el.clientHeight) * 0.48)
    el.dispatchEvent(new Event('scroll'))
  })
  const floatingDate = page.locator('.channel-conversation .floating-scroll-date')
  await expect(floatingDate).toHaveAttribute('data-visible', 'true')
  const dateText = (await floatingDate.textContent())?.trim() ?? ''
  assert.ok(dateText.length > 0, `Floating scroll date should show date text, got "${dateText}"`)
  await page.screenshot({ path: path.join(out, '07-floating-scroll-date.png') })
  // Auto-fades out smoothly after scroll pauses (~1.1s)
  await expect(floatingDate).toHaveAttribute('data-visible', 'false', { timeout: 3000 })
  console.log(`PASS 6: Native Telegram Floating Scroll-Only Date Pill ("${dateText}") appears on scroll and auto-fades on pause`)

  // 7. Spotlight fuzzy subsequence match (<mark>) -> Mission page jump + 2px Reading Hairline + Copy MD
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+k' : 'Control+k')
  await expect(spotlight).toBeVisible()
  await spotlightInput.fill('q4launch')
  await expect(spotlight.locator('.spotlight-row').first()).toContainText('Q4 Launch Architecture')
  await expect(spotlight.locator('.spotlight-row').first().locator('mark.spotlight-match').first()).toBeVisible()
  await page.keyboard.press('Enter')
  await expect(page.locator('.mission-workspace')).toBeVisible()
  const pageTitle = page.locator('.mission-workspace .page-title')
  await expect(pageTitle).toHaveValue('Q4 Launch Architecture', { timeout: 15000 })
  const pageScroll = page.locator('.mission-workspace .page-scroll').first()
  await expect(pageScroll).toBeVisible()
  await pageScroll.evaluate((el) => {
    el.scrollTop = Math.round((el.scrollHeight - el.clientHeight) * 0.52)
    el.dispatchEvent(new Event('scroll'))
  })
  const missionProgress = pageScroll.locator('.mission-reading-progress')
  await expect(missionProgress).toHaveAttribute('data-active', 'true')
  const copyMdBtn = page.locator('.mission-workspace .page-stats-copy-btn')
  await expect(copyMdBtn).toBeVisible()
  await copyMdBtn.click()
  await expect(copyMdBtn).toHaveAttribute('data-copied', 'true')
  await expect(page.locator('.ambient-feedback-pill')).toContainText('Copied Markdown')
  await page.screenshot({ path: path.join(out, '08-mission-page-craft.png') })
  console.log('PASS 7: Spotlight fuzzy highlight -> Mission page jump, 2px GPU reading hairline, and 1-click Copy MD')

  // 8. macOS Finder / Eagle Spacebar Quick Look in Library + ArrowLeft/Right file stepping
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+1' : 'Control+1')
  await expect(page.locator('.library-view')).toBeVisible()
  await page.locator('.library-view .library-folder-card', { hasText: 'Aster' }).first().click()
  const pyCard = page.locator('.library-view .library-file-card[data-entry-name="spring_motion.py"]')
  await expect(pyCard).toBeVisible()
  await pyCard.focus()
  await page.keyboard.press('Space')
  const quickLook = page.locator('.quicklook-dialog')
  await expect(quickLook).toBeVisible()
  await expect(quickLook).toContainText('ease_out_quint')
  await expect(quickLook.locator('.quicklook-stepper')).toContainText('/ 2')
  await page.screenshot({ path: path.join(out, '09-library-quicklook.png') })
  await page.keyboard.press('ArrowLeft')
  await expect(quickLook).toContainText('Release Notes')
  await page.keyboard.press('Space')
  await expect(quickLook).toHaveCount(0)
  console.log('PASS 8: macOS Finder Spacebar Quick Look previews code/markdown, steps across sibling files, and closes on Space')

  // 9. Smart Long-Prompt Character Counter in Composer
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+2' : 'Control+2')
  await page.locator('.message-sidebar .message-contact', { hasText: 'Aster' }).first().click()
  const composerBox = page.locator('.composer textarea')
  await expect(composerBox).toBeVisible()
  await expect(page.locator('.composer-char-counter')).toHaveCount(0)
  await composerBox.fill('A'.repeat(260))
  await expect(page.locator('.composer-char-counter')).toHaveText('260')
  await composerBox.fill('')
  await expect(page.locator('.composer-char-counter')).toHaveCount(0)
  console.log('PASS 9: Smart Long-Prompt Character Counter appears smoothly at >= 240 chars and hides on short text')

  assert.deepEqual(errors, [], `Unexpected page errors: ${errors.join('; ')}`)
  console.log('ALL COMPETITOR-SURPASSING CRAFT CHECKS PASSED')
} finally {
  await stopApp()
  await f?.stop().catch(() => {})
  fs.rmSync(home, { recursive: true, force: true })
}
