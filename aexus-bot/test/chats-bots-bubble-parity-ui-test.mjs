import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import { expect } from '@playwright/test'
import { E2EChatsHarness } from './e2e-chats/fixtures/e2e-chats-harness.mjs'

const SHOT_DIR =
  process.env.AEXUS_BOT_TEST_ARTIFACTS ||
  '/Users/djf/.gemini/antigravity/brain/9a51563e-2a72-4c0a-9f35-cfeba2cab945/screenshots/chats-bubble-parity'
const TAG = process.env.AEXUS_BOT_TEST_APP ? 'installed' : 'dev'
await fs.mkdir(SHOT_DIR, { recursive: true })

const h = new E2EChatsHarness()
const call = async (cmd, args = {}) => {
  const res = await h.rpc(cmd, args)
  assert.ok(res.ok, `${cmd}: ${res.error}`)
  return res.data
}

const checks = []
const pageErrors = []

try {
  await h.start({
    web: true,
    withExt: true,
    withBots: true,
    strictExt: true,
    envOverrides: {
      AEXUS_BOT_CHATS_CHROME_USER_DATA_DIR: h.makeTempDir('aexus-bubble-parity-profile-'),
      AEXUS_BOT_CHATS_DISABLE_NATIVE: '1',
    },
  })

  await call('settings.set', {
    language: 'zh-CN',
    theme: 'violet',
    shellTheme: 'light',
    messageWallpaper: {
      pattern: 'telegram',
      layout: 'scattered',
      density: 145,
      opacity: 37.5,
      palette: 'purple-gradient',
    },
    viewAppearance: { messages: { theme: 'violet' }, news: { theme: 'violet' }, chats: { theme: 'violet' } },
  })

  // Set a recognizable anime avatar for the user's own profile ("我的头像")!
  const avatars = await call('avatar.list')
  const pickedAvatar = (Array.isArray(avatars) ? avatars : avatars?.items ?? []).find((a) => String(a?.id || a).endsWith('-chibi'))
  const avatarId = typeof pickedAvatar === 'string' ? pickedAvatar : pickedAvatar?.id
  if (avatarId) await call('messenger.profile', { avatar: avatarId })

  // Seed Web AI 1:1 conversations (ChatGPT + Gemini) + 1 Web AI Group
  const createWebChat = async (name, providerId) => {
    const res = await call('chats.create', { name, providerId, transport: 'chrome_extension' })
    return res.session ?? res
  }
  const gptChat = await createWebChat('ChatGPT 助手', 'chatgpt')
  const gemChat = await createWebChat('Gemini 助手', 'gemini')
  const webGroupRes = await call('chats.group-save', {
    name: 'GPT + Gemini 讨论组',
    memberIds: [gptChat.id, gemChat.id],
  })
  const webGroup = webGroupRes.group ?? webGroupRes

  // Seed a Cloud Bot (Grok) with a live message exchange for Cloud Bots Dark-mode parity check
  const grokRes = await call('bot.connect', { provider: 'grok', nativeId: 'grok-one' })
  const grokGroup = grokRes?.group ?? grokRes
  await call('chat.send', {
    id: grokGroup.id,
    text: '检查一下深色模式下 Cloud Bots 气泡边框和指向角！',
    clientMessageId: 'bubble-parity-grok-1',
  })
  await expect
    .poll(async () => (await call('chat.history', { id: grokGroup.id, limit: 20 })).messages?.length ?? 0, {
      timeout: 10_000,
    })
    .toBeGreaterThanOrEqual(2)

  // Program deterministic replies: Turn 1 = short conversational reply, Turn 2 = rich markdown reply
  let turnIdx = 0
  h.mockExt.setReplyFactory(async ({ providerId }) => {
    turnIdx++
    if (turnIdx === 1) {
      return { text: '在的！刚刚收到你的消息，随时可以开始聊 👋' }
    }
    if (providerId === 'gemini') {
      return { text: 'Gemini 视角：指向角、双侧头像和磨砂玻璃气泡统一后，和 Bots 几乎一模一样。' }
    }
    return {
      text: [
        '这里是一个结构化的对比说明：',
        '',
        '- **消息指向角**：与 Bots 使用同一套 `clip-path: shape(...)` 连续玻璃轮廓与 1px 描边。',
        '- **双方头像**：左侧展示 AI 头像，右侧展示你的个人头像（与 Bots 资料同步）。',
        '',
        '```ts',
        'const parity = { tail: true, assistantAvatar: true, userAvatar: true }',
        '```',
      ].join('\n'),
    }
  })

  // Seed Web AI 1:1 (2 turns) + Web AI Group (1 turn) via headless Core before Web & Desktop passes
  await call('chats.send', { characterIds: [gptChat.id], prompt: '还在吗？' })
  await expect
    .poll(async () => (await call('chats.get', { id: gptChat.id })).rounds?.at(-1)?.status, { timeout: 10_000 })
    .toBe('done')

  await call('chats.send', {
    characterIds: [gptChat.id],
    prompt: '帮我确认一下 Chats 的气泡样式、指向角和头像是否跟 Bots 完全一致？',
  })
  await expect
    .poll(async () => (await call('chats.get', { id: gptChat.id })).rounds?.length, { timeout: 10_000 })
    .toBe(2)
  await expect
    .poll(async () => (await call('chats.get', { id: gptChat.id })).rounds?.at(-1)?.status, { timeout: 10_000 })
    .toBe('done')

  await call('chats.group-send', { id: webGroup.id, prompt: '大家一起评价一下这个新的对话气泡风格！' })
  const groupSessionId = webGroup.sessions?.[0]?.sessionId ?? webGroup.conversations?.[0]?.id
  if (groupSessionId) {
    await expect
      .poll(async () => (await call('chats.get', { id: groupSessionId })).rounds?.at(-1)?.status, { timeout: 10_000 })
      .toBe('done')
  }

  const measureBubbles = async (targetPage) =>
    targetPage.evaluate(() => {
      const outgoingRow = document.querySelector('.chats-focus-scroll .chats-outgoing')
      const outgoingBubble = outgoingRow?.querySelector('.chats-prompt-bubble')
      const outgoingTail = outgoingBubble?.querySelector('.message-bubble-tail')
      const outgoingAvatar = outgoingRow?.querySelector('.chats-message-avatar.is-outgoing')

      const incomingRow = document.querySelector('.chats-focus-scroll .chats-incoming')
      const incomingBubble = incomingRow?.querySelector('.chats-assistant-reply')
      const incomingTail = incomingBubble?.querySelector('.message-bubble-tail')
      const incomingAvatar = incomingRow?.querySelector('.chats-message-avatar.is-incoming')
      const dupHeaderAvatar = incomingBubble?.querySelector('.reply-card-header .web-ai-provider-avatar')

      const outBox = outgoingBubble?.getBoundingClientRect()
      const outAvBox = outgoingAvatar?.getBoundingClientRect()
      const inBox = incomingBubble?.getBoundingClientRect()
      const inAvBox = incomingAvatar?.getBoundingClientRect()

      const outTailStyle = outgoingTail ? getComputedStyle(outgoingTail) : null
      const inTailStyle = incomingTail ? getComputedStyle(incomingTail) : null
      const inBubbleStyle = incomingBubble ? getComputedStyle(incomingBubble) : null
      const outAvStyle = outgoingAvatar ? getComputedStyle(outgoingAvatar) : null
      const inAvStyle = incomingAvatar ? getComputedStyle(incomingAvatar) : null

      return {
        hasOutgoingTail: Boolean(outgoingTail),
        hasIncomingTail: Boolean(incomingTail),
        hasOutgoingAvatar: Boolean(outgoingAvatar),
        hasIncomingAvatar: Boolean(incomingAvatar),
        hasDupHeaderAvatar: Boolean(dupHeaderAvatar),
        outgoingAvatarRightOfBubble: Boolean(outBox && outAvBox && outAvBox.left >= outBox.right),
        incomingAvatarLeftOfBubble: Boolean(inBox && inAvBox && inBox.left >= inAvBox.right),
        incomingOverflow: inBubbleStyle?.overflow ?? '',
        outgoingAvatarBorderWidth: outAvStyle?.borderTopWidth ?? '',
        outgoingAvatarOverflow: outAvStyle?.overflow ?? '',
        incomingAvatarBorderWidth: inAvStyle?.borderTopWidth ?? '',
        incomingAvatarBg: inAvStyle?.backgroundColor ?? '',
        incomingAvatarShadow: inAvStyle?.boxShadow ?? '',
        incomingAvatarRadius: inAvStyle?.borderRadius ?? '',
        incomingAvatarOverflow: inAvStyle?.overflow ?? '',
        shortReplyWidth: Math.round(inBox?.width ?? 0),
        outTailClipPath: outTailStyle?.clipPath ?? '',
        inTailClipPath: inTailStyle?.clipPath ?? '',
        outTimeCount: document.querySelectorAll('.chats-focus-scroll .chats-prompt-bubble .chats-bubble-time').length,
        inTimeCount: document.querySelectorAll('.chats-focus-scroll .chats-assistant-reply > .chats-bubble-time').length,
      }
    })

  const assertBubbleMetrics = (metrics, label) => {
    assert.equal(metrics.hasOutgoingTail, true, `${label}: Outgoing prompt bubble must render MessageBubbleTail`)
    assert.equal(metrics.hasIncomingTail, true, `${label}: Incoming AI bubble must render MessageBubbleTail`)
    assert.equal(metrics.hasOutgoingAvatar, true, `${label}: Outgoing prompt must render user avatar on right`)
    assert.equal(metrics.hasIncomingAvatar, true, `${label}: Incoming AI reply must render AI avatar on left`)
    assert.equal(metrics.hasDupHeaderAvatar, false, `${label}: Conversational AI bubble must NOT duplicate avatar inside header`)
    assert.equal(metrics.outgoingAvatarRightOfBubble, true, `${label}: User avatar must sit to the right of outgoing bubble`)
    assert.equal(metrics.incomingAvatarLeftOfBubble, true, `${label}: AI avatar must sit to the left of incoming bubble`)
    assert.equal(metrics.incomingOverflow, 'visible', `${label}: Incoming AI bubble must use overflow:visible so tail is never clipped`)
    assert.equal(metrics.outgoingAvatarBorderWidth, '0px', `${label}: Anime chibi user avatar should be unframed like Bots`)
    assert.equal(metrics.outgoingAvatarOverflow, 'visible', `${label}: Anime chibi user avatar should not be clipped`)
    assert.equal(metrics.incomingAvatarBorderWidth, '0px', `${label}: Incoming AI avatar must NOT have circular border wrapper`)
    assert.equal(metrics.incomingAvatarShadow, 'none', `${label}: Incoming AI avatar must NOT have circular shadow plate`)
    assert.equal(metrics.incomingAvatarBg, 'rgba(0, 0, 0, 0)', `${label}: Incoming AI avatar must have transparent background`)
    assert.equal(metrics.incomingAvatarOverflow, 'visible', `${label}: Incoming AI avatar must use native overflow:visible`)
    assert.ok(metrics.shortReplyWidth > 140 && metrics.shortReplyWidth < 560, `${label}: Short reply should hug content like a chat bubble, got ${metrics.shortReplyWidth}px`)
    assert.ok(metrics.outTailClipPath.includes('shape(') || metrics.outTailClipPath.includes('path('), `${label}: Expected tail clip-path, got ${metrics.outTailClipPath}`)
    assert.ok(metrics.inTailClipPath.includes('shape(') || metrics.inTailClipPath.includes('path('), `${label}: Expected tail clip-path, got ${metrics.inTailClipPath}`)
    assert.equal(metrics.outTimeCount, 2, `${label}: Outgoing bubbles must display timestamps`)
    assert.equal(metrics.inTimeCount, 2, `${label}: Incoming bubbles must display timestamps`)
  }

  // Pass 1: Web (headless Chromium) verification
  const web = await h.launchWeb({ width: 1320, height: 880 })
  web.page.on('pageerror', (err) => pageErrors.push(`web: ${err.message}`))
  await h.openNavView(web.page, 'chats')
  await web.page.locator('.chats-sidebar .chats-character-item', { hasText: 'ChatGPT 助手' }).click({ timeout: 10_000 })
  await expect(web.page.locator('.chats-focus-scroll [data-round-status="done"]')).toHaveCount(2, { timeout: 10_000 })
  const webMetrics = await measureBubbles(web.page)
  assertBubbleMetrics(webMetrics, 'Web')
  await web.page.waitForTimeout(250)
  await web.page.screenshot({ path: path.join(SHOT_DIR, `${TAG}-06-web-browser-1on1-light-zh.png`) })
  await web.browser.close()
  h.browser = null
  checks.push('Web Chromium (Light ZH): tails, both avatars outside bubbles, unclipped chibi, fit-content short bubble verified')

  // Pass 2: Desktop (hidden Electron) verification
  const desktop = await h.launchElectron({ width: 1320, height: 880 })
  const page = desktop.page
  page.on('pageerror', (err) => pageErrors.push(`desktop: ${err.message}`))
  const dCall = (cmd, args = {}) => page.evaluate(({ c, a }) => window.agents.call(c, a), { c: cmd, a: args })

  await h.openNavView(page, 'chats')
  await page.locator('.chats-sidebar .chats-character-item', { hasText: 'ChatGPT 助手' }).click({ timeout: 10_000 })
  await expect(page.locator('.chats-focus-scroll [data-round-status="done"]')).toHaveCount(2, { timeout: 10_000 })

  const bubbleMetrics = await measureBubbles(page)
  assertBubbleMetrics(bubbleMetrics, 'Desktop')
  checks.push('Desktop Web AI 1:1 Light: tails, both avatars outside bubbles, unclipped chibi, fit-content short bubble, rich markdown bubble, timestamps verified')

  await page.waitForTimeout(300)
  await page.screenshot({ path: path.join(SHOT_DIR, `${TAG}-01-web-ai-1on1-light-zh.png`) })

  // Switch to Dark mode and capture Web AI 1:1 Dark!
  await dCall('settings.set', {
    language: 'zh-CN',
    shellTheme: 'dark',
    theme: 'space',
    viewAppearance: { messages: { theme: 'space' }, news: { theme: 'space' }, chats: { theme: 'space' } },
  })
  await page.waitForTimeout(350)
  await page.screenshot({ path: path.join(SHOT_DIR, `${TAG}-02-web-ai-1on1-dark-zh.png`) })

  // Open Web AI Group in Dark + Light and verify tails + avatars!
  await page.locator('.chats-sidebar .chats-group-row', { hasText: 'GPT + Gemini 讨论组' }).click()
  await expect(page.locator('.chats-group-turn .chats-prompt-bubble .message-bubble-tail')).toHaveCount(1, { timeout: 10_000 })
  await expect(page.locator('.chats-group-turn .chats-outgoing .chats-message-avatar.is-outgoing')).toHaveCount(1)
  await expect(page.locator('.chats-group-turn .chats-incoming .chats-message-avatar.is-incoming')).toHaveCount(2)
  await expect(page.locator('.chats-group-turn .chats-assistant-reply > .message-bubble-tail')).toHaveCount(2)
  await page.waitForTimeout(250)
  await page.screenshot({ path: path.join(SHOT_DIR, `${TAG}-03-web-ai-group-dark-zh.png`) })

  await dCall('settings.set', {
    language: 'en',
    shellTheme: 'light',
    theme: 'violet',
    viewAppearance: { messages: { theme: 'violet' }, news: { theme: 'violet' }, chats: { theme: 'violet' } },
  })
  await page.waitForTimeout(300)
  await page.screenshot({ path: path.join(SHOT_DIR, `${TAG}-04-web-ai-group-light-en.png`) })
  checks.push('Desktop Web AI Group (Light & Dark): outgoing tail + user avatar and per-AI left avatar + tail verified')

  // Check Cloud Bots Dark mode bubble border + tails fix!
  await dCall('settings.set', {
    language: 'zh-CN',
    shellTheme: 'dark',
    theme: 'space',
    viewAppearance: { messages: { theme: 'space' }, news: { theme: 'space' }, chats: { theme: 'space' } },
  })
  await dCall('view.open', { kind: 'chats', chatsSubpage: 'dot-grok', chatId: grokGroup.id })
  await expect(page.locator('.dot-grok-stage .group-message').first()).toBeVisible({ timeout: 10_000 })
  const cloudDarkBorder = await page.evaluate(() => {
    const incoming = document.querySelector('.dot-grok-stage .group-message:not(.from-user)')
    const outgoing = document.querySelector('.dot-grok-stage .group-message.from-user')
    return {
      incomingEdge: incoming ? getComputedStyle(incoming).getPropertyValue('--bubble-edge').trim() : '',
      outgoingEdge: outgoing ? getComputedStyle(outgoing).getPropertyValue('--bubble-edge').trim() : '',
      tailCount: document.querySelectorAll('.dot-grok-stage .group-message .message-bubble-tail').length,
    }
  })
  assert.ok(cloudDarkBorder.tailCount >= 2, `Expected Cloud Bots tails, got ${cloudDarkBorder.tailCount}`)
  assert.ok(!cloudDarkBorder.incomingEdge.includes('0.6'), `Cloud Bots Dark mode must not leak light 60% white edge, got ${cloudDarkBorder.incomingEdge}`)
  await page.waitForTimeout(250)
  await page.screenshot({ path: path.join(SHOT_DIR, `${TAG}-05-cloud-bots-dark-zh.png`) })
  checks.push(`Desktop Cloud Bots Dark mode bubble border (${cloudDarkBorder.incomingEdge}) & ${cloudDarkBorder.tailCount} tails verified`)

  assert.deepEqual(pageErrors, [], `Unexpected page errors: ${pageErrors.join('; ')}`)
  console.log('\nALL BUBBLE PARITY CHECKS PASSED:', JSON.stringify(bubbleMetrics, null, 2))
  for (const c of checks) console.log('  PASS:', c)
} catch (error) {
  console.error('BUBBLE PARITY FAILURE:', error)
  throw error
} finally {
  await h.teardown()
}
