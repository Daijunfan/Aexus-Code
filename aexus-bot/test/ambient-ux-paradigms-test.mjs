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
const out = path.join(root, 'test-output', 'ambient-ux')
fs.mkdirSync(out, { recursive: true })

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agents-ambient-ux-home-'))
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

  // Seed channel with 10 posts for reading-progress hairline & quick-action checks
  const tgNews = await call('channel.source-add', {
    plugin: 'telegram',
    locator: 'tg_ambient_demo',
    name: 'Design Systems Dispatch',
  })
  const now = Date.now()
  for (let i = 0; i < 10; i++) {
    await call('channel.publish', {
      sourceId: tgNews.id,
      externalId: `ambient-post-${i}`,
      publishedAt: now - (10 - i) * 300000,
      title: `Craft Note #${i + 1}: Fluid Liquid-Glass Micro-Interactions`,
      body: `Post ${i + 1}: Designing human-centered tactile ripples, whisper-thin reading progress indicators, and ambient feedback capsules that never interrupt focus.`,
      authorName: 'Design Systems Dispatch',
      telegram: {
        views: 12400 + i * 320,
        subscriberCount: 84200,
        reactions: [
          { emoji: '❤️', count: 24 + i },
          { emoji: '✨', count: 9 + i },
        ],
      },
    })
  }

  // 1. Top Nav Glider + Water Ripple + Cmd/Ctrl+1/2/3 shortcuts
  const nav = page.locator('.company-navigation')
  await nav.getByRole('button', { name: 'Library', exact: true }).click()
  await expect(nav.locator('.library-view-trigger')).toHaveClass(/\bactive\b/)
  await expect(nav.locator('.message-selection-glider')).toHaveCount(1)
  const gliderLibX = await nav.locator('.message-selection-glider').evaluate((el) => el.getBoundingClientRect().left)

  // Keyboard shortcut Cmd/Ctrl+2 -> Message
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+2' : 'Control+2')
  await expect(nav.locator('.messages-view-trigger')).toHaveClass(/\bactive\b/)
  await page.waitForTimeout(260)
  const gliderMsgX = await nav.locator('.message-selection-glider').evaluate((el) => el.getBoundingClientRect().left)
  assert.ok(gliderMsgX > gliderLibX + 20, `Top nav glider should glide right (${gliderLibX} -> ${gliderMsgX})`)

  // Keyboard shortcut Cmd/Ctrl+3 -> Mission, then Cmd/Ctrl+1 -> Library
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+3' : 'Control+3')
  await expect(nav.locator('.plan-view-trigger')).toHaveClass(/\bactive\b/)
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+1' : 'Control+1')
  await expect(nav.locator('.library-view-trigger')).toHaveClass(/\bactive\b/)

  // Verify clicking a nav button spawns Telegram water ripple and cleans up cleanly
  const msgNavBtn = nav.locator('.messages-view-trigger')
  const msgNavBox = await msgNavBtn.boundingBox()
  await page.mouse.move(msgNavBox.x + msgNavBox.width * 0.5, msgNavBox.y + msgNavBox.height * 0.5)
  await page.mouse.down()
  await expect(msgNavBtn.locator('.tg-ripple-layer > .tg-ripple-wave')).toHaveCount(1)
  await page.mouse.up()
  await expect(nav.locator('.messages-view-trigger')).toHaveClass(/\bactive\b/)
  await expect(msgNavBtn.locator('.tg-ripple-layer')).toHaveCount(0)
  console.log('PASS 1: Top nav gliding indicator, Telegram water ripple, and Cmd/Ctrl+1/2/3 shortcuts')

  // 2. Global Ambient Live-Activity Pill while in Library + Popover + Cross-view completion island
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+1' : 'Control+1')
  await expect(page.locator('.library-view')).toBeVisible()
  await expect(page.locator('.global-activity-pill')).toHaveCount(0)

  const holdFile = path.join(f.control, `${empA.id}.hold-user`)
  fs.writeFileSync(holdFile, '')
  await call('direct.send', {
    employee: empA.id,
    text: 'Please summarize the micro-interaction architecture.',
    clientMessageId: 'ambient-q1',
  })

  const activityPill = page.locator('.global-activity-pill')
  await expect(activityPill).toBeVisible()
  await expect(activityPill).toContainText('Aster')

  // Verify zero overlap with .company-navigation and within viewport
  const headerGeom = await page.evaluate(() => {
    const navRect = document.querySelector('.company-navigation')?.getBoundingClientRect()
    const pillRect = document.querySelector('.global-activity-pill')?.getBoundingClientRect()
    return {
      navRight: navRect?.right ?? 0,
      pillLeft: pillRect?.left ?? 0,
      pillRight: pillRect?.right ?? 0,
      viewportWidth: window.innerWidth,
    }
  })
  assert.ok(headerGeom.pillLeft >= headerGeom.navRight + 4, `Activity pill overlaps nav: ${JSON.stringify(headerGeom)}`)
  assert.ok(headerGeom.pillRight <= headerGeom.viewportWidth, `Activity pill overflows right: ${JSON.stringify(headerGeom)}`)
  await page.screenshot({ path: path.join(out, '01-global-activity-pill-in-library.png') })

  await activityPill.click()
  const popover = page.locator('.global-activity-popover')
  await expect(popover).toBeVisible()
  await expect(popover).toContainText('Active employees')
  await expect(popover.locator('.global-activity-row')).toContainText('Aster')
  await page.screenshot({ path: path.join(out, '02-global-activity-popover.png') })

  await page.keyboard.press('Escape')
  await expect(popover).toHaveCount(0)

  // Post Aster's private reply and release Aster while user stays in Library -> Completion island announces with Open chat!
  const posted = await f.request(await f.token(empA.id), 'direct.post', {
    text: 'Here is the fluid micro-interaction architecture:\n\n- Liquid-glass ambient feedback island\n- Cross-view live activity capsule\n- Hover quick-action pill with instant green checkmark\n- Whisper-thin 2px reading progress hairline',
    clientMessageId: 'ambient-a1',
  })
  assert.ok(posted.ok, posted.error)
  fs.rmSync(holdFile, { force: true })
  await expect(activityPill).toHaveCount(0)
  const completionIsland = page.locator('.ambient-feedback-pill')
  await expect(completionIsland).toBeVisible()
  await expect(completionIsland).toContainText('Aster finished replying')
  await expect(completionIsland.locator('.ambient-feedback-action')).toContainText('Open chat')
  await page.screenshot({ path: path.join(out, '03-ambient-completion-pill-in-library.png') })

  await completionIsland.locator('.ambient-feedback-action').click()
  await expect(page.locator('.message-view')).toBeVisible()
  const assistantBubble = page.locator('.message-conversation .turn.assistant').last()
  await expect(assistantBubble).toBeVisible()
  await expect(assistantBubble).toContainText('fluid micro-interaction architecture')
  console.log('PASS 2: Global Ambient Live-Activity Pill, Popover, and cross-view Completion Island + Open chat jump')

  // 3. Message Hover Liquid-Glass Quick-Action Pill + Checkmark Morph + Double-click Quick Reply + Undo Hide
  await assistantBubble.hover()
  const actionsPill = assistantBubble.locator('.message-actions')
  await expect(actionsPill).toHaveCSS('opacity', '1')
  const quickCopyBtn = actionsPill.getByRole('button', { name: 'Quick copy', exact: true })
  const quickSaveBtn = actionsPill.getByRole('button', { name: 'Quick save', exact: true })
  const quickReplyBtn = actionsPill.getByRole('button', { name: 'Quick reply', exact: true })
  await expect(quickCopyBtn).toBeVisible()
  await expect(quickSaveBtn).toBeVisible()
  await expect(quickReplyBtn).toBeVisible()

  // Verify zero clipping on the hover quick-action pill
  const pillGeom = await actionsPill.evaluate((el) => {
    const rect = el.getBoundingClientRect()
    const scroll = el.closest('.transcript')?.getBoundingClientRect()
    return {
      top: rect.top,
      bottom: rect.bottom,
      left: rect.left,
      right: rect.right,
      scrollTop: scroll?.top ?? 0,
      scrollRight: scroll?.right ?? window.innerWidth,
    }
  })
  assert.ok(pillGeom.top >= pillGeom.scrollTop - 2, `Quick action pill clipped at top: ${JSON.stringify(pillGeom)}`)
  assert.ok(pillGeom.right <= pillGeom.scrollRight + 2, `Quick action pill clipped at right: ${JSON.stringify(pillGeom)}`)
  await page.screenshot({ path: path.join(out, '04-message-hover-quick-pill.png') })

  await quickCopyBtn.click()
  await expect(quickCopyBtn).toHaveAttribute('data-copied', 'true')
  await expect(page.locator('.ambient-feedback-pill')).toContainText('Copied to clipboard')
  await page.screenshot({ path: path.join(out, '05-quick-copy-checkmark-and-island.png') })

  await quickSaveBtn.click()
  await expect(quickSaveBtn).toHaveAttribute('data-active', 'true')
  await expect(page.locator('.ambient-feedback-pill')).toContainText('Saved')

  // Double-click bubble padding area (away from words/buttons) -> Quick reply opens!
  const bubbleBox = await assistantBubble.boundingBox()
  await page.mouse.dblclick(bubbleBox.x + 8, bubbleBox.y + bubbleBox.height - 6)
  await expect(page.locator('.message-replying')).toBeVisible()
  await page.locator('.message-replying .message-reply-cancel').click()
  await expect(page.locator('.message-replying')).toHaveCount(0)

  // Hide message -> Ambient Feedback Island with Undo -> click Undo restores message immediately
  await assistantBubble.hover()
  await actionsPill.getByRole('button', { name: 'Message options', exact: true }).click()
  await page.getByRole('menuitem', { name: 'Hide for me', exact: true }).click()
  await expect(page.locator('.message-hidden')).toBeVisible()
  await expect(page.locator('.ambient-feedback-pill')).toContainText('Message hidden')
  await expect(page.locator('.ambient-feedback-pill .ambient-feedback-action')).toContainText('Undo')
  await page.screenshot({ path: path.join(out, '06-ambient-undo-pill.png') })
  await page.locator('.ambient-feedback-pill .ambient-feedback-action').click()
  await expect(page.locator('.message-hidden')).toHaveCount(0)
  await expect(assistantBubble).toBeVisible()
  console.log('PASS 3: Message Hover Quick-Action Pill, Green Checkmark Morph, Double-Click Reply, and Ambient Undo')

  // 4. Channel Reading Progress Hairline + Channel Card Quick Save/Copy + Dark Theme audit
  const channelRow = page.locator('.message-sidebar .message-contact', { hasText: 'Design Systems Dispatch' }).first()
  await channelRow.click()
  const channelFeed = page.locator('.channel-feed')
  await expect(channelFeed).toBeVisible()
  await expect(page.locator('.channel-news-card')).toHaveCount(10)
  // Wait for initial unread positioning to settle, then scroll like a user halfway down the feed
  await page.waitForTimeout(250)
  await channelFeed.evaluate((el) => {
    el.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))
    el.scrollTop = Math.round((el.scrollHeight - el.clientHeight) * 0.55)
    el.dispatchEvent(new Event('scroll'))
  })
  const progressTrack = page.locator('.channel-reader-header .reading-progress-track')
  await expect(progressTrack).toHaveAttribute('data-active', 'true')
  await expect
    .poll(async () => {
      return progressTrack.locator('.reading-progress-fill').evaluate((el) => {
        const transform = getComputedStyle(el).transform
        const match = /matrix\(([-\d.]+),/.exec(transform)
        return match ? Number(match[1]) : 0
      })
    })
    .toBeGreaterThan(0.25)
  const scaleX = await progressTrack.locator('.reading-progress-fill').evaluate((el) => {
    const transform = getComputedStyle(el).transform
    const match = /matrix\(([-\d.]+),/.exec(transform)
    return match ? Number(match[1]) : 0
  })
  assert.ok(scaleX > 0.25 && scaleX < 0.95, `Expected reading progress scaleX between 0.25 and 0.95, got ${scaleX}`)

  const visibleCard = page.locator('.channel-news-card').nth(4)
  await visibleCard.scrollIntoViewIfNeeded()
  await visibleCard.hover()
  const cardSaveBtn = visibleCard.getByRole('button', { name: 'Quick save article', exact: true })
  const cardCopyBtn = visibleCard.getByRole('button', { name: 'Quick copy article', exact: true })
  await expect(cardSaveBtn).toBeVisible()
  await expect(cardCopyBtn).toBeVisible()
  await cardSaveBtn.click()
  await expect(cardSaveBtn).toHaveAttribute('data-active', 'true')
  await expect(page.locator('.ambient-feedback-pill')).toContainText('Saved article')
  await page.screenshot({ path: path.join(out, '07-channel-reading-hairline-and-quick-actions.png') })

  // Dark theme visual verification
  await call('settings.set', { theme: 'black', viewAppearance: { messages: { theme: 'black' } } })
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'black')
  await visibleCard.hover()
  await cardCopyBtn.click()
  await expect(cardCopyBtn).toHaveAttribute('data-copied', 'true')
  await expect(page.locator('.ambient-feedback-pill')).toContainText('Copied to clipboard')
  await page.screenshot({ path: path.join(out, '08-dark-theme-ambient-pill.png') })
  console.log(`PASS 4: 2px Reading Progress Hairline (scaleX=${scaleX.toFixed(2)}), Channel Quick Save/Copy, and Dark Theme`)

  // 5. Unified Library Telegram Water Ripple
  await call('settings.set', { theme: 'violet', viewAppearance: { messages: { theme: 'violet' } } })
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+1' : 'Control+1')
  const navRow = page.locator('.library-view .library-nav-row').first()
  await expect(navRow).toBeVisible()
  const navRowBox = await navRow.boundingBox()
  await page.mouse.move(navRowBox.x + navRowBox.width * 0.4, navRowBox.y + navRowBox.height * 0.5)
  await page.mouse.down()
  await expect(navRow.locator('.tg-ripple-layer > .tg-ripple-wave')).toHaveCount(1)
  await page.mouse.up()
  console.log('PASS 5: Unified Library Telegram Water Ripple')

  assert.deepEqual(errors, [], `Unexpected page errors: ${errors.join('; ')}`)
  console.log('ALL AMBIENT UX PARADIGMS PASSED')
} finally {
  await stopApp()
  await f?.stop().catch(() => {})
  fs.rmSync(home, { recursive: true, force: true })
}
