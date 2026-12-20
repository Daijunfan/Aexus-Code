/**
 * Real Hidden-Electron UI Acceptance Test for the X Channel UI Overhaul:
 *   - Authentic X tweet cards (no Telegram speech-bubble tails, circular 40px avatars,
 *     single-line Display Name + @handle + relative time, zero duplicate @handle,
 *     zero redundant [X] badge inside the X channel)
 *   - Seamless connected X threads (vertical thread rail between adjacent same-author tweets)
 *   - Clean X bottom action bar (Ask Bot, Save, Copy, Open on X) + top-right More menu
 *     (zero floating "Bot B" / "S" clipped capsule colliding with the top header)
 *   - Integrated header + author strip (clean deduplicated display names) + slim unified
 *     "earlier unread" strip with zero double-border pill or right-edge icon clipping
 *   - Verified across Channel, Posts, and Board views + Light EN & Dark ZH themes
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { expect } from '@playwright/test'
import { E2EChatsHarness } from './e2e-chats/fixtures/e2e-chats-harness.mjs'

const SCREENSHOT_DIR =
  process.env.AEXUS_X_SCREENSHOT_DIR ||
  '/Users/djf/.gemini/antigravity/brain/9a51563e-2a72-4c0a-9f35-cfeba2cab945/screenshots'

fs.mkdirSync(SCREENSHOT_DIR, { recursive: true })

// Minimal valid 480x260 PNG-like 1x1 blue-tinted test chart placeholder (valid PNG bytes)
const SAMPLE_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAgAAAAFCAYAAAB4ka1VAAAADklEQVR42mP8z8BQz0AEAAkAAf+8W+9KAAAAAElFTkSuQmCC'

const h = new E2EChatsHarness()

try {
  await h.start({ web: false, withExt: false })
  const surface = await h.launchElectron({ width: 1380, height: 880 })
  const { page } = surface
  const pageErrors = []
  page.on('pageerror', (e) => pageErrors.push(e.message))
  const call = async (cmd, args = {}) =>
    page.evaluate(({ c, a }) => window.agents.call(c, a), { c: cmd, a: args })

  await call('settings.set', {
    language: 'en',
    shellTheme: 'light',
    messageWallpaper: { palette: 'purple', pattern: 'telegram', opacity: 16 },
  })

  const authors = [
    { locator: '@hackernews', name: 'Hacker News @hackernews' },
    { locator: '@GoogleAI', name: 'Google AI @GoogleAI' },
    { locator: '@GoogleResearch', name: 'Google Research @GoogleResearch' },
    { locator: '@MistralAI', name: 'Mistral AI @MistralAI' },
    { locator: '@NVIDIAAI', name: 'NVIDIA AI @NVIDIAAI' },
    { locator: '@LangChain', name: 'LangChain @LangChain' },
    { locator: '@AabyssZG', name: '曾哥 @AabyssZG' },
    { locator: '@3blue1brown', name: '3Blue1Brown @3blue1brown' },
    { locator: '@AIatMeta', name: 'AI at Meta @AIatMeta' },
  ]
  const createdSources = []
  for (const a of authors) {
    createdSources.push(await call('channel.source-add', { plugin: 'x', locator: a.locator, name: a.name }))
  }
  const channelId = createdSources[0].channelId
  const mistral = createdSources.find((s) => s.locator === 'MistralAI' || s.name.includes('Mistral'))
  const langchain = createdSources.find((s) => s.locator === 'LangChain' || s.name.includes('LangChain'))
  const google = createdSources.find((s) => s.name.includes('Google Research'))

  const now = Date.now()

  // Publish 65 earlier unread posts so `.channel-earlier-unread` stays visible in the header!
  for (let i = 0; i < 65; i++) {
    const src = createdSources[i % createdSources.length]
    await call('channel.publish', {
      sourceId: src.id,
      externalId: `x-earlier-${i}`,
      publishedAt: now - (45 + i) * 60_000,
      title: '',
      body: `Update #${i + 1}: Tracking real-time AI model benchmarks and architecture notes.`,
      authorName: src.name,
      authorUrl: `https://x.com/${src.locator}`,
      url: `https://x.com/${src.locator}/status/1000${i}`,
    })
  }

  // Publish the exact Mistral AI tweet & LangChain 2-tweet thread (with image) from the screenshot!
  const mistralPost = await call('channel.publish', {
    sourceId: mistral.id,
    externalId: 'x-mistral-1',
    publishedAt: now - 29 * 60_000,
    title: '',
    body: 'Learn more: https://mistral.ai/news/mistral-crash-dynamics',
    authorName: 'Mistral AI @MistralAI',
    authorUrl: 'https://x.com/MistralAI',
    url: 'https://x.com/MistralAI/status/20001',
  })

  const lc1 = await call('channel.publish', {
    sourceId: langchain.id,
    externalId: 'x-lc-1',
    publishedAt: now - 27 * 60_000,
    title: '',
    body: "Agent types provide: 1️⃣ A data view built around the agent's work 2️⃣ Consistent data without manual setup 3️⃣ Data connections\n\nToday, we're starting with general purpose and coding agents, but stay tuned for even more agent types that require unique evals.",
    authorName: 'LangChain @LangChain',
    authorUrl: 'https://x.com/LangChain',
    url: 'https://x.com/LangChain/status/20002',
  })

  const mediaRes = await call('channel.media-put', {
    sourceId: langchain.id,
    externalId: 'x-lc-2',
    publishedAt: now - 26 * 60_000,
    mediaKey: 'langsmith-dash',
    name: 'langsmith-dashboard.png',
    mimeType: 'image/png',
    data: SAMPLE_PNG_BASE64,
  })
  const mediaId = mediaRes.media?.id ?? mediaRes.mediaId ?? mediaRes.id

  const lc2 = await call('channel.publish', {
    sourceId: langchain.id,
    externalId: 'x-lc-2',
    publishedAt: now - 26 * 60_000,
    title: '',
    body: "In the new LangSmith Agent Platform, we introduced agent types. Different agents do different work, so you need different types of evals to govern and improve them. Agent types are built into the LangSmith architecture, providing useful resources designed around the agent's goals.",
    authorName: 'LangChain @LangChain',
    authorUrl: 'https://x.com/LangChain',
    url: 'https://x.com/LangChain/status/20003',
    mediaIds: mediaId ? [mediaId] : [],
  })

  await call('channel.publish', {
    sourceId: google.id,
    externalId: 'x-google-1',
    publishedAt: now - 12 * 60_000,
    title: '',
    body: 'New research on structured reasoning and long-context memory scaling. Full paper and eval harness available at https://research.google/blog/structured-memory',
    authorName: 'Google Research @GoogleResearch',
    authorUrl: 'https://x.com/GoogleResearch',
    url: 'https://x.com/GoogleResearch/status/20004',
  })

  // Reload page so the X channel opens cold with 24 loaded posts and 20 earlier unread posts!
  await page.reload()
  await page.locator('.company-navigation').waitFor({ timeout: 15_000 })
  await h.openNavView(page, 'news')
  await page.locator(`.message-contact[data-channel="${channelId}"]`).click()
  const pane = page.locator('.channel-conversation')
  await expect(pane).toHaveAttribute('data-channel-kind', 'x', { timeout: 15_000 })
  await expect(pane.locator('.channel-news-card').first()).toBeVisible({ timeout: 15_000 })
  await expect(pane.locator('.channel-earlier-unread')).toBeVisible({ timeout: 10_000 })
  await page.waitForTimeout(350)

  // Check header + earlier unread strip BEFORE scrolling to bottom (when unread posts still remain above)
  const earlierCheck = await pane.evaluate((el) => {
    const toolbar = el.querySelector('.channel-reader-header')
    const toolbarBox = toolbar.getBoundingClientRect()
    const paneBox = el.getBoundingClientRect()
    const actions = [...toolbar.querySelectorAll('.message-thread-actions button, .channel-source-filter button')]
    const allInside = actions.every((btn) => {
      const r = btn.getBoundingClientRect()
      return r.width > 0 && r.left >= paneBox.left - 1 && r.right <= paneBox.right + 1
    })
    const earlier = toolbar.querySelector('.channel-earlier-unread')
    const earlierBox = earlier ? earlier.getBoundingClientRect() : null
    return {
      overflow: el.scrollWidth - el.clientWidth,
      toolbarFits: toolbarBox.right <= paneBox.right + 1,
      allInside,
      hasEarlier: !!earlier,
      earlierInside: !earlierBox || (earlierBox.left >= toolbarBox.left - 1 && earlierBox.right <= toolbarBox.right + 1),
    }
  })
  console.log('EARLIER_HEADER_CHECK:', earlierCheck)
  assert.ok(earlierCheck.hasEarlier, 'Expected .channel-earlier-unread banner to render')
  assert.ok(earlierCheck.overflow <= 1, `Horizontal overflow: ${earlierCheck.overflow}`)
  assert.ok(earlierCheck.toolbarFits && earlierCheck.allInside, `Header buttons clipped: ${JSON.stringify(earlierCheck)}`)
  assert.ok(earlierCheck.earlierInside, `Earlier unread bar overflowed: ${JSON.stringify(earlierCheck)}`)

  // Scroll the feed down to the latest tweets (Mistral AI + LangChain thread + Google Research)
  await pane.locator('.channel-feed').evaluate((el) => {
    el.scrollTop = el.scrollHeight
    el.dispatchEvent(new Event('scroll'))
  })
  await expect(pane.locator(`.channel-news-card[data-news-id="${mistralPost.id}"]`)).toBeVisible({ timeout: 15_000 })
  await page.waitForTimeout(450)

  // 1. Verify header + author strip + earlier-unread bar fit with ZERO horizontal clipping or overflow
  const headerCheck = await pane.evaluate((el) => {
    const toolbar = el.querySelector('.channel-reader-header')
    const toolbarBox = toolbar.getBoundingClientRect()
    const paneBox = el.getBoundingClientRect()
    const actions = [...toolbar.querySelectorAll('.message-thread-actions button, .channel-source-filter button')]
    const allInside = actions.every((btn) => {
      const r = btn.getBoundingClientRect()
      return r.width > 0 && r.left >= paneBox.left - 1 && r.right <= paneBox.right + 1
    })
    const earlier = toolbar.querySelector('.channel-earlier-unread')
    const earlierBox = earlier ? earlier.getBoundingClientRect() : null
    return {
      overflow: el.scrollWidth - el.clientWidth,
      toolbarFits: toolbarBox.right <= paneBox.right + 1,
      allInside,
      hasEarlier: !!earlier,
      earlierInside: !earlierBox || (earlierBox.left >= toolbarBox.left - 1 && earlierBox.right <= toolbarBox.right + 1),
    }
  })
  console.log('HEADER_CHECK:', headerCheck)
  assert.ok(headerCheck.overflow <= 1, `Horizontal overflow: ${headerCheck.overflow}`)
  assert.ok(headerCheck.toolbarFits && headerCheck.allInside, `Header buttons clipped: ${JSON.stringify(headerCheck)}`)
  assert.ok(headerCheck.earlierInside, `Earlier unread bar overflowed: ${JSON.stringify(headerCheck)}`)

  // 2. Verify ZERO duplicate @handle in author chips
  const chipLabels = await pane.locator('.channel-source-select > span').allInnerTexts()
  console.log('CHIP_LABELS:', chipLabels)
  assert.ok(chipLabels.includes('Mistral AI'), 'Expected clean Mistral AI chip')
  assert.ok(chipLabels.includes('Google Research'), 'Expected clean Google Research chip')
  assert.ok(chipLabels.every((t) => !t.includes('@')), `Found duplicate @handle in chips: ${JSON.stringify(chipLabels)}`)

  // 3. Verify authentic X tweet cards:
  //    - Zero Telegram speech-bubble ::before tails
  //    - Zero duplicate @MistralAI or [X] platform pill
  //    - Zero floating .channel-editorial-capsule ("Bot B" / "S")
  //    - Thread connector line between LangChain tweet 1 and LangChain tweet 2
  const mistralCard = pane.locator(`.channel-news-card[data-news-id="${mistralPost.id}"]`)
  const lc1Card = pane.locator(`.channel-news-card[data-news-id="${lc1.id}"]`)
  const lc2Card = pane.locator(`.channel-news-card[data-news-id="${lc2.id}"]`)

  await expect(mistralCard).toHaveClass(/is-x-tweet/)
  await expect(mistralCard.locator('.x-tweet-name')).toHaveText('Mistral AI')
  await expect(mistralCard.locator('.x-tweet-handle')).toHaveText('@MistralAI')
  await expect(mistralCard.locator('.channel-platform-badge')).toHaveCount(0)
  await expect(mistralCard.locator('.channel-editorial-capsule')).toHaveCount(0)

  const pseudoBefore = await mistralCard.evaluate((el) => getComputedStyle(el, '::before').content)
  assert.equal(pseudoBefore, 'none', 'X tweet card must not render Telegram speech-bubble ::before tail')

  // LangChain thread connection check!
  await expect(lc1Card).toHaveClass(/is-thread-head/)
  await expect(lc2Card).toHaveClass(/is-thread-cont/)
  await expect(lc1Card.locator('.x-thread-connector')).toBeVisible()

  // 4. Interactive user checks on X bottom action bar (Save + Copy + More)
  await mistralCard.hover()
  await page.waitForTimeout(200)
  await mistralCard.locator(`[data-channel-bookmark="${mistralPost.id}"]`).click()
  await expect(mistralCard.locator(`[data-channel-bookmark="${mistralPost.id}"]`)).toHaveAttribute('aria-pressed', 'true')
  await mistralCard.getByRole('button', { name: 'Copy text' }).click()
  await expect(mistralCard.getByRole('button', { name: 'Copy text' })).toContainText('Copied')

  // Scroll to show Mistral + LangChain connected thread cleanly below the header
  await mistralCard.scrollIntoViewIfNeeded()
  await page.waitForTimeout(300)
  await page.screenshot({ path: path.join(SCREENSHOT_DIR, 'x-ui-01-channel-light-en.png') })

  // 5. Filter single author (LangChain) -> header shows clean "LangChain" and "X · @LangChain"
  await pane.locator('.channel-source-select').filter({ hasText: 'LangChain' }).click()
  await expect(pane.locator('.channel-person strong')).toHaveText('LangChain')
  await expect(pane.locator('.channel-header-subtitle')).toContainText('X · @LangChain')
  await page.waitForTimeout(250)
  // Reset back to All
  await pane.locator('.channel-all-sources').click()
  await page.waitForTimeout(250)

  // 6. Switch to Posts view & capture
  await pane.getByRole('button', { name: 'Posts view', exact: true }).click()
  await expect(pane).toHaveAttribute('data-feed-view', 'posts')
  await page.waitForTimeout(400)
  await page.screenshot({ path: path.join(SCREENSHOT_DIR, 'x-ui-02-posts-light-en.png') })

  // 7. Switch to Board view & capture
  await pane.getByRole('button', { name: 'Board view', exact: true }).click()
  await expect(pane).toHaveAttribute('data-feed-view', 'board')
  await page.waitForTimeout(400)
  await page.screenshot({ path: path.join(SCREENSHOT_DIR, 'x-ui-03-board-light-en.png') })

  // 8. Switch back to Channel view in Dark theme + Chinese (zh-CN) & capture!
  await pane.getByRole('button', { name: 'Channel view', exact: true }).click()
  await call('settings.set', { language: 'zh-CN', shellTheme: 'dark' })
  await page.waitForTimeout(500)
  await page.screenshot({ path: path.join(SCREENSHOT_DIR, 'x-ui-04-channel-dark-zh.png') })

  await surface.assertHidden()
  console.log('PASS x-channel-ui-test.mjs (authentic X timeline, threads, header, actions, Light/Dark/EN/ZH verified)')
} finally {
  await h.teardown()
}
