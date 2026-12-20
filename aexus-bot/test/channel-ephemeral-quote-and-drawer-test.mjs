/**
 * Deterministic verification for:
 *  1. Unsaved channel posts can be forwarded and quoted directly to AI employees/groups
 *     WITHOUT forcing permanent Bookmark/Save (zero Saved pollution, zero disk write to channels.sqlite).
 *  2. Quoting/forwarding grants scoped, RAM-only ephemeral read access to THAT exact post
 *     (channel.post, conversation.entry, channel.image) for the targeted recipients only,
 *     while strictly denying unrelated posts, channel-wide reads, and un-targeted employees.
 *  3. In Board waterfall view with an active author filter, clicking a quoted channel post jump
 *     opens the in-place right-hand slide-over context drawer WITHOUT clearing selected authors
 *     or yanking the user out of Board view; closing the drawer returns to the intact filtered stream.
 *
 * Uses isolated temporary AEXUS_BOT_HOME, hidden Electron window, and deterministic fixture engine (0 billed calls).
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { DatabaseSync } from 'node:sqlite'
import { _electron as electron } from '@playwright/test'
import { fixtureCore } from './fixtures/headless-core.mjs'

const require = createRequire(import.meta.url)

const root = path.resolve(import.meta.dirname, '..')
const f = await fixtureCore()
const rpc = async (cmd, args = {}, token = null) => {
  const res = await f.request(token, cmd, args)
  assert.ok(res.ok, `${cmd} failed: ${res.error}`)
  return res.data
}
const deny = async (cmd, args = {}, token = null) => {
  const res = await f.request(token, cmd, args)
  assert.equal(res.ok, false, `${cmd} should be denied`)
  return res
}

const checks = []
const pass = (label) => {
  checks.push(label)
  console.log('PASS:', label)
}

const TINY_PNG_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

let app
try {
  // Create two employees (neither has blanket channel.access) and a group
  const analyst = await f.create('FactChecker')
  const bystander = await f.create('Bystander')
  const analystToken = await f.token(analyst.id)
  const bystanderToken = await f.token(bystander.id)
  const group = await rpc('chat.create', { name: 'IntelRoom', members: [analyst.id, bystander.id] })

  // Create an X channel with 2 authors and publish UNSAVED posts (one with an image)
  const srcA = await rpc('channel.source-add', { plugin: 'x', locator: '@alpha_author', name: 'Alpha Author' })
  const srcB = await rpc('channel.source-add', {
    plugin: 'x',
    locator: '@beta_author',
    name: 'Beta Author',
    channelId: srcA.channelId,
  })
  const channelId = srcA.channelId
  const convKey = 'channel:' + channelId
  const now = Date.now()

  const mediaA = await rpc('channel.media-put', {
    sourceId: srcA.id,
    externalId: 'post-a-1',
    publishedAt: now - 3000,
    mediaKey: 'img1',
    name: 'chart.png',
    mimeType: 'image/png',
    data: TINY_PNG_B64,
  })
  const postA = await rpc('channel.publish', {
    sourceId: srcA.id,
    externalId: 'post-a-1',
    publishedAt: now - 3000,
    title: 'Breaking rumor A',
    body: 'Unverified breaking headline from Alpha with image attachment https://example.test/rumor-a',
    mediaIds: [mediaA.media.id],
  })
  const postB = await rpc('channel.publish', {
    sourceId: srcB.id,
    externalId: 'post-b-1',
    publishedAt: now - 2000,
    title: 'Deep thread B',
    body: 'Beta analysis thread body that should stay readable in slide-over drawer https://example.test/thread-b',
  })
  const postSecret = await rpc('channel.publish', {
    sourceId: srcB.id,
    externalId: 'post-b-secret',
    publishedAt: now - 1000,
    title: 'Unshared post C',
    body: 'This third unsaved post was never quoted or forwarded to anyone.',
  })

  // Confirm none of the posts are bookmarked/saved
  assert.equal((await rpc('channel.post', { id: postA.id })).saved, false)
  assert.equal((await rpc('channel.post', { id: postB.id })).saved, false)

  // Before sharing, analyst has NO access to any post in the channel
  await deny('channel.post', { id: postA.id }, analystToken)
  await deny('conversation.entry', { conversation: convKey, id: postA.id }, analystToken)
  await deny('channel.image', { channelId, postId: postA.id, mediaId: mediaA.media.id }, analystToken)

  // ── Core 1 & 2: Forward UNSAVED postA (with image) directly to FactChecker without saving! ──
  const fwdClientId = randomUUID()
  await rpc('messenger.forward-draft', {
    value: {
      clientMessageId: fwdClientId,
      messages: [{ conversation: convKey, id: postA.id }],
      to: 'employee:' + analyst.id,
      comment: '核实一下这条快讯真假',
      textOnly: false,
      preview: { text: 'Breaking rumor A', images: 1 },
      attempted: false,
    },
  })
  const fwdResult = await rpc('messenger.forward', {
    messages: [{ conversation: convKey, id: postA.id }],
    to: 'employee:' + analyst.id,
    comment: '核实一下这条快讯真假',
    textOnly: false,
    clientMessageId: fwdClientId,
  })
  assert.equal(fwdResult.to, 'employee:' + analyst.id)
  assert.equal(fwdResult.count, 1)

  // Post MUST remain unsaved (zero Bookmark pollution!)
  assert.equal((await rpc('channel.post', { id: postA.id })).saved, false, 'forwarding must NOT bookmark the channel post')
  assert.equal((await rpc('messenger.search', { conversation: convKey, filter: 'saved' })).total, 0, 'Saved collection remains clean')

  // FactChecker now has ephemeral read access to postA (text, links, full entry, and image)!
  const fetchedByAnalyst = await rpc('channel.post', { id: postA.id }, analystToken)
  assert.equal(fetchedByAnalyst.id, postA.id)
  assert.ok(fetchedByAnalyst.body.includes('Unverified breaking headline'))
  const entryByAnalyst = await rpc('conversation.entry', { conversation: convKey, id: postA.id }, analystToken)
  assert.equal(entryByAnalyst.kind, 'news')
  assert.ok(entryByAnalyst.links.includes('https://example.test/rumor-a'))
  const imgByAnalyst = await rpc('channel.image', { channelId, postId: postA.id, mediaId: mediaA.media.id }, analystToken)
  assert.equal(imgByAnalyst.data, TINY_PNG_B64)
  pass('Core 1 & 2: Unsaved channel post forwards directly without bookmarking and grants ephemeral read access (post + entry + image)')

  // ── Core 3: Strict ACL isolation — unrelated posts, channel-wide fetch, and bystander stay denied ──
  await deny('channel.post', { id: postSecret.id }, analystToken)
  await deny('conversation.entry', { conversation: convKey, id: postSecret.id }, analystToken)
  await deny('channel.fetch-text', { id: channelId, limit: 10 }, analystToken)
  await deny('channel.search', { id: channelId, query: 'Breaking' }, analystToken)
  await deny('channel.post', { id: postA.id }, bystanderToken)
  await deny('conversation.entry', { conversation: convKey, id: postA.id }, bystanderToken)
  pass('Core 3: Ephemeral grant is strictly scoped to the shared post & recipients (no blanket channel leak)')

  // ── Core 4: Quote UNSAVED postB directly into private chat & group chat via messenger.reference + direct.send / chat.send ──
  const refB = await rpc('messenger.reference', { conversation: convKey, id: postB.id })
  assert.equal(refB.conversation, convKey)
  assert.equal(refB.id, postB.id)
  assert.ok(refB.text.includes('Beta analysis thread body'))

  await rpc('direct.send', {
    employee: analyst.id,
    text: '总结一下这条帖子核心观点',
    replyConversation: convKey,
    replyTo: postB.id,
    clientMessageId: randomUUID(),
  })
  // Analyst now has ephemeral read access to postB; bystander still does not
  assert.equal((await rpc('channel.post', { id: postB.id }, analystToken)).id, postB.id)
  await deny('channel.post', { id: postB.id }, bystanderToken)

  // Now quote postB into IntelRoom group -> bystander (a group member) also receives ephemeral access!
  await rpc('chat.send', {
    id: group.id,
    text: '大家一起核实这条消息',
    mentions: [],
    replyConversation: convKey,
    replyTo: postB.id,
    clientMessageId: randomUUID(),
  })
  assert.equal((await rpc('channel.post', { id: postB.id }, bystanderToken)).id, postB.id)
  assert.equal((await rpc('channel.post', { id: postB.id })).saved, false, 'quoting never bookmarks the post')

  // Verify channels.sqlite disk DB does NOT have postA/postB written as saved posts
  const diskDb = new DatabaseSync(path.join(f.env.AEXUS_BOT_HOME, 'channels', 'channels.sqlite'), { readOnly: true })
  const savedOnDisk = diskDb.prepare('SELECT COUNT(*) AS n FROM posts WHERE saved_at IS NOT NULL').get().n
  diskDb.close()
  assert.equal(savedOnDisk, 0, 'zero saved posts written on disk')
  pass('Core 4: Quoting unsaved post into private/group chat works without saving and grants exact recipients ephemeral read access')

  // Wait for background turns to settle, then stop headless Core before launching hidden Electron Core
  await f.until(async () => !(await f.status(analyst.id)).busy, 'analyst idle')
  await f.stop()

  // ── UI 5: Hidden Electron Window — Board + Author filter + Quote Jump opens in-place slide-over drawer ──
  const pageErrors = []
  const launchEnv = {
    ...f.env,
    AEXUS_BOT_HIDDEN: '1',
    AEXUS_BOT_WIDTH: '1440',
    AEXUS_BOT_HEIGHT: '960',
  }
  delete launchEnv.ELECTRON_RUN_AS_NODE
  app = await electron.launch({
    executablePath: require('electron'),
    args: [root],
    env: launchEnv,
  })
  const page = await app.firstWindow()
  page.on('pageerror', (err) => pageErrors.push(err.message))
  await page.waitForSelector('.message-view', { timeout: 20000 })

  // Publish live UNSAVED posts into Electron's running Core (memory-only, zero saved_at!)
  // and quote Beta's unsaved post into FactChecker private chat
  const uiPosts = await page.evaluate(
    async ({ cid, sa, sb, eid }) => {
      const api = window.agents
      const ts = Date.now()
      const pA = await api.call('channel.publish', {
        sourceId: sa,
        externalId: 'ui-post-a-1',
        publishedAt: ts - 2000,
        title: 'UI Alpha Headline',
        body: 'Alpha waterfall card content in Board view',
      })
      const pB = await api.call('channel.publish', {
        sourceId: sb,
        externalId: 'ui-post-b-1',
        publishedAt: ts - 1000,
        title: 'UI Beta Deep Thread',
        body: 'Beta analysis body rendered inside the in-place slide-over context drawer',
      })
      await api.call('direct.send', {
        employee: eid,
        text: '请核实这条 Beta 帖子',
        replyConversation: 'channel:' + cid,
        replyTo: pB.id,
        clientMessageId: 'ui-quote-' + ts,
      })
      await api.call('view.open', { kind: 'messages', channelId: cid })
      return { pA, pB }
    },
    { cid: channelId, sa: srcA.id, sb: srcB.id, eid: analyst.id },
  )
  await page.waitForSelector('.channel-conversation', { timeout: 10000 })

  // Switch to Board waterfall view and filter to Alpha Author only
  await page.click('.channel-view-switch button[aria-label="Board view"], .channel-view-switch button[aria-label="看板视图"]')
  await page.waitForSelector('.channel-conversation[data-feed-view="board"]', { timeout: 5000 })

  const alphaChip = page.locator('.channel-source-chip', { hasText: 'Alpha Author' }).locator('.channel-source-select')
  await alphaChip.click()
  await page.waitForSelector('.channel-source-chip[data-selected="true"]', { timeout: 5000 })

  // Confirm Board shows Alpha post and does NOT show Beta post under Alpha filter
  await page.waitForSelector(`.channel-post-card[data-news-id="${uiPosts.pA.id}"]`, { timeout: 5000 })
  assert.equal(await page.locator(`.channel-post-card[data-news-id="${uiPosts.pB.id}"]`).count(), 0, 'Board filter shows only Alpha posts')

  // Open FactChecker private chat, click the quoted reply to Beta's unsaved post, and jump back to channel!
  await page.evaluate(
    async ({ eid }) => {
      await window.agents.call('view.open', { kind: 'messages', employee: eid })
    },
    { eid: analyst.id },
  )
  await page.waitForSelector(`.message-reply-link[data-reply-to="${uiPosts.pB.id}"]`, { timeout: 10000 })
  await page.click(`.message-reply-link[data-reply-to="${uiPosts.pB.id}"]`)

  // Verify the in-place right-hand slide-over context drawer opens with Beta's unsaved post
  // WHILE preserving Board view AND Alpha Author filter!
  await page.waitForSelector('.channel-post-detail[data-presentation="drawer"]', { timeout: 10000 })
  const drawerText = await page.locator('.channel-post-detail[data-presentation="drawer"]').textContent()
  assert.ok(drawerText.includes('UI Beta Deep Thread'), 'Slide-over context drawer renders the quoted post title')
  assert.ok(drawerText.includes('Beta analysis body rendered inside the in-place slide-over context drawer'), 'Slide-over context drawer renders the quoted post body')

  const feedViewAfterJump = await page.locator('.channel-conversation').getAttribute('data-feed-view')
  assert.equal(feedViewAfterJump, 'board', 'Quote jump MUST keep Board waterfall view instead of switching to conversation')
  const selectedChipText = await page.locator('.channel-source-chip[data-selected="true"]').textContent()
  assert.ok(selectedChipText.includes('Alpha Author'), 'Quote jump MUST preserve selected Alpha Author filter chip')

  // Verify quick-forward button inside the drawer opens Forward dialog on unsaved post without bookmarking
  const quickFwdBtn = page.locator(`.channel-post-detail[data-presentation="drawer"] [data-channel-quick-forward="${uiPosts.pB.id}"]`)
  assert.equal(await quickFwdBtn.count(), 1, 'Quick forward action button renders on channel card')
  await quickFwdBtn.click()
  await page.waitForSelector('.message-forward-dialog', { timeout: 5000 })
  await page.click('.message-forward-dialog button:has-text("Discard setup"), .message-forward-dialog button:has-text("放弃配置"), .message-forward-dialog button:has-text("Close"), .message-forward-dialog button:has-text("关闭")')
  await page.waitForSelector('.message-forward-dialog', { state: 'detached', timeout: 5000 })

  // Close the drawer via Escape -> underlying Alpha Author Board view is completely intact!
  await page.locator('.channel-post-detail[data-presentation="drawer"] .channel-post-detail-close').focus()
  await page.keyboard.press('Escape')
  await page.waitForSelector('.channel-post-detail[data-presentation="drawer"]', { state: 'detached', timeout: 5000 })
  assert.equal(await page.locator('.channel-conversation').getAttribute('data-feed-view'), 'board')
  assert.ok((await page.locator('.channel-source-chip[data-selected="true"]').textContent()).includes('Alpha Author'))
  assert.equal(await page.locator(`.channel-post-card[data-news-id="${uiPosts.pA.id}"]`).count(), 1, 'Filtered Alpha Board card remains intact after closing drawer')

  // Confirm neither UI post was bookmarked
  const uiPostBSaved = await page.evaluate(async (id) => (await window.agents.call('channel.post', { id })).saved, uiPosts.pB.id)
  assert.equal(uiPostBSaved, false, 'UI quoted post remains unsaved (zero bookmark pollution)')

  // Verify window stayed hidden and zero pageerrors
  const visible = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().some((w) => w.isVisible()))
  assert.equal(visible, false, 'Electron window stayed hidden during verification')
  assert.deepEqual(pageErrors, [], 'Zero runtime pageerrors')
  pass('UI 5: Hidden Electron Board + Author filter quote jump opens in-place right slide-over drawer without clearing filter or view (0 errors)')

  console.log(`\nALL ${checks.length} EPHEMERAL QUOTE & CONTEXT DRAWER CHECKS PASSED!`)
} finally {
  if (app) await app.close().catch(() => {})
  await f.close()
}
