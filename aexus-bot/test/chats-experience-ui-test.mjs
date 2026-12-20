import assert from 'node:assert/strict'
import { expect } from '@playwright/test'
import { E2EChatsHarness } from './e2e-chats/fixtures/e2e-chats-harness.mjs'

const desktop = process.argv.includes('--desktop')
const h = new E2EChatsHarness()
const call = async (cmd, args = {}) => {
  const result = await h.rpc(cmd, args)
  assert.ok(result.ok, `${cmd}: ${result.error}`)
  return result.data
}

try {
  await h.start({
    web: !desktop, withExt: true, strictExt: true, withBots: true,
    envOverrides: {
      AEXUS_BOT_CHATS_CHROME_USER_DATA_DIR: h.makeTempDir('aexus-chats-profile-'),
    },
  })
  await call('settings.set', { language: 'en' })
  await call('avatar.update', { id: 'rocky', enabled: true })
  await call('avatar.update', { id: 'codex', enabled: true })
  const alpha = await call('chats.create', { name: 'Alpha', providerId: 'gemini', avatar: 'fate-saber-chibi' })
  const beta = await call('chats.create', { name: 'Beta', providerId: 'chatgpt', avatar: 'codex' })
  const dot = await call('bot.connect', { provider: 'dots', nativeId: 'dot-profile-one' })
  const surface = desktop ? await h.launchElectron() : await h.launchWeb()
  const { page } = surface
  const input = page.locator('#prompt-input')
  const open = (id) => page.locator(`[data-character-id="${id}"] .chats-character-open`).click()
  const stop = page.getByRole('button', { name: 'Stop', exact: true })
  const rows = page.locator('.chats-focus-scroll [data-round-status]')

  await h.openNavView(page, 'chats')
  await expect(page.locator('[data-chats-mode="focus"]')).toHaveAttribute('aria-pressed', 'true')
  await open(alpha.id)
  // Web AI always renders native official provider avatars and never exposes an anime character avatar switcher.
  await expect(page.locator('.chats-header-provider-avatar [data-provider-avatar="gemini"]')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Change avatar' })).toHaveCount(0)
  await input.fill('Draft for Alpha')
  await open(beta.id)
  await expect(input).toHaveValue('')
  await input.fill('Draft for Beta')
  await page.evaluate(() => { window.__AEXUS_VIEW_HIBERNATE_MS = 200 })
  await h.openNavView(page, 'news')
  await expect(page.locator('.chats-view')).toBeHidden()
  await page.waitForTimeout(250)
  await h.openNavView(page, 'chats')
  await expect(input).toHaveValue('Draft for Beta')
  await open(alpha.id)
  await expect(input).toHaveValue('Draft for Alpha')
  await expect(input).toBeEditable()
  await input.evaluate((el) => {
    el.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }))
    el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true, cancelable: true }))
    el.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }))
  })
  await expect(input).toHaveValue('Draft for Alpha')
  await expect(rows).toHaveCount(0)

  if (!desktop) {
    const longReply = Array.from({ length: 60 }, (_, index) => `Reading paragraph ${index + 1}`).join('\n\n')
    h.mockExt.setReplyFactory(() => ({ text: `${longReply}\n\n\`\`\`ts with additional info\nconsole.log(42)\n\`\`\`\n\nEnd of Alpha reply.` }))
  }
  await input.press('Enter')
  await expect(rows).toHaveCount(1, { timeout: 12_000 })
  await expect(rows.last()).toHaveAttribute('data-round-status', 'done', { timeout: 12_000 })
  await expect(rows.last()).toContainText('Draft for Alpha')
  for (const surface of [page.locator('.chats-header-provider-avatar'), page.locator(`[data-character-id="${alpha.id}"]`), rows.last()]) {
    await expect(surface.locator('[data-provider-avatar="gemini"]')).toBeVisible()
    await expect(surface.locator('[data-portrait]')).toHaveCount(0)
  }
  await open(beta.id)
  await expect(rows).toHaveCount(0)
  await expect(input).toHaveValue('Draft for Beta')
  await open(alpha.id)

  if (!desktop) {
    await expect(rows.last().locator('pre')).toContainText('console.log(42)')
    const scroll = page.locator('.chats-focus-scroll')
    const distance = () => scroll.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop)
    await expect.poll(distance).toBeLessThan(32)
    await scroll.evaluate((el) => { el.scrollTop = 0 })
    const latest = page.getByRole('button', { name: 'Latest messages' })
    await expect(latest).toBeVisible()
    await open(beta.id)
    await open(alpha.id)
    await expect(latest).toBeVisible()
    await expect.poll(() => scroll.evaluate((el) => el.scrollTop)).toBeLessThan(24)
    await latest.click()
    await expect.poll(distance).toBeLessThan(32)

    // Reject before Core accepts a send. Both the text and attachment remain editable.
    await page.route('**/api/rpc', async (route) => {
      const { cmd, args } = route.request().postDataJSON()
      if (cmd === 'chats.send' && args.prompt === 'Rejected draft') {
        await route.fulfill({ status: 409, json: { ok: false, error: 'Fixture declined send' } })
      } else {
        await route.continue()
      }
    })
    await page.locator('.chats-composer input[type=file]').setInputFiles({
      name: 'evidence.txt', mimeType: 'text/plain', buffer: Buffer.from('fixture'),
    })
    await expect(page.locator('[data-attachment-name="evidence.txt"]')).toBeVisible()
    await input.fill('Rejected draft')
    await input.press('Enter')
    await expect(page.getByRole('alert').filter({ hasText: 'Fixture declined send' })).toBeVisible()
    await expect(input).toHaveValue('Rejected draft')
    await expect(page.locator('[data-attachment-name="evidence.txt"]')).toBeVisible()
    await page.reload({ waitUntil: 'domcontentloaded' })
    await h.openNavView(page, 'chats')
    await open(alpha.id)
    await expect(page.locator('.chats-header-provider-avatar [data-provider-avatar="gemini"]')).toBeVisible()
    await expect(input).toHaveValue('Rejected draft')
    await expect(page.locator('[data-attachment-name="evidence.txt"]')).toBeVisible()
    await page.locator('[data-remove-attachment]').click()
    await page.unroute('**/api/rpc')

    // Hold the HTTP acknowledgement until after the event stream delivers completion.
    h.mockExt.setReplyFactory(() => 'Reply before acknowledgement')
    let acknowledge
    const ackGate = new Promise((resolve) => { acknowledge = resolve })
    await page.route('**/api/rpc', async (route) => {
      const { cmd, args } = route.request().postDataJSON()
      if (cmd === 'chats.send' && args.prompt === 'Slow acknowledgement') {
        const response = await route.fetch()
        await ackGate
        await route.fulfill({ response })
      } else {
        await route.continue()
      }
    })
    try {
      await input.fill('Slow acknowledgement')
      await input.press('Enter')
      await expect(rows.last()).toContainText('Reply before acknowledgement', { timeout: 12_000 })
      await expect(rows.last()).toHaveAttribute('data-round-status', 'done')
    } finally {
      acknowledge()
    }
    await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeVisible()
    await page.unroute('**/api/rpc')

    const release = h.mockExt.holdProviderStream('gemini')
    try {
      h.mockExt.setReplyFactory(({ providerId }) => ({
        text: 'Finished elsewhere',
        chunks: [providerId === 'gemini' ? 'Partial text stays in history' : 'Finished elsewhere'],
      }))
      await input.fill('Hold this run')
      await input.press('Enter')
      await expect(rows.last()).toContainText('Partial text stays in history', { timeout: 12_000 })
      await input.fill('Next draft while streaming')
      await input.press('Enter')
      await expect(input).toHaveValue('Next draft while streaming')
      const other = await call('chats.send', { characterIds: [beta.id], prompt: 'Another client run' })
      assert.ok(other.results[0].ok)
      await expect(stop).toBeEnabled()
      await stop.click()
      await expect(rows.last()).toHaveAttribute('data-round-status', 'interrupted', { timeout: 12_000 })
      await expect(rows.last()).toContainText('Partial text stays in history')
      await expect(input).toHaveValue('Next draft while streaming')
    } finally {
      release()
    }
  }

  await page.getByRole('button', { name: 'Choose model' }).click()
  await expect(page.locator('#chats-focus-options')).toBeVisible()
  await page.keyboard.press('Escape')
  const beforeReset = await rows.count()
  await page.getByRole('button', { name: 'New Chat', exact: true }).click()
  await expect(page.getByText('History is preserved.', { exact: false })).toBeVisible()
  await expect(rows).toHaveCount(beforeReset)

  await page.locator('[data-chats-mode="grid"]').click()
  await input.fill('Send only to checked recipients')
  await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeDisabled()
  await page.getByRole('checkbox', { name: 'Select Alpha' }).check()
  await page.getByRole('checkbox', { name: 'Select Beta' }).check()
  await page.getByRole('checkbox', { name: 'Select Alpha' }).uncheck()
  await expect(page.locator('.chats-target-chip')).toHaveText(['Beta'])
  await input.press('Enter')
  await expect(page.locator(`[data-character-card="${beta.id}"]`)).toHaveAttribute('data-round-status', 'done', { timeout: 12_000 })
  await expect(page.locator(`[data-character-card="${beta.id}"]`)).toContainText('Send only to checked recipients')
  await expect(page.locator(`[data-character-card="${beta.id}"] [data-provider-avatar="chatgpt"]`)).toBeVisible()

  await page.locator('[data-chats-new-character]').click()
  const create = page.locator('[data-chats-character-dialog]')
  await expect(create.getByRole('button', { name: 'Choose avatar' })).toHaveCount(0)
  await expect(create.locator('[data-chats-create-tab="import"]')).toBeVisible()
  await create.locator('input[name=name]').fill('New native role')
  await create.getByRole('button', { name: 'Create', exact: true }).click()
  await expect(page.locator('.chats-header-provider-avatar [data-provider-avatar="gemini"]')).toBeVisible()

  await h.switchChatsSubpage(page, 'dot-grok')
  await page.locator(`.dot-grok-sidebar [data-chat="${dot.id}"]`).click()
  const dotTitle = page.locator('.dot-grok-stage .group-title')
  await expect(dotTitle).toContainText('Primary Dot')
  const dotInput = page.locator('.dot-grok-stage .group-compose-box textarea')
  await dotInput.fill('Native Dot message from Chats')
  await dotInput.press('Enter')
  await expect(page.locator('.dot-grok-stage .group-transcript')).toContainText('Native Dot message from Chats')
  await expect(dotInput).toHaveValue('')
  await h.switchChatsSubpage(page, 'web')
  await h.switchChatsSubpage(page, 'dot-grok')
  await expect(dotTitle).toContainText('Primary Dot')

  if (desktop) {
    await surface.assertHidden()
  } else {
    let returnConnection
    const connectionGate = new Promise((resolve) => { returnConnection = resolve })
    const lateNavigation = []
    const rememberNavigation = (request) => {
      if (!request.url().endsWith('/api/rpc')) return
      const body = request.postDataJSON()
      if (body?.cmd === 'view.open' && body.args?.chatsSubpage === 'dot-grok') lateNavigation.push(body.args.chatId)
    }
    page.on('request', rememberNavigation)
    await page.route('**/api/rpc', async (route) => {
      const { cmd, args } = route.request().postDataJSON()
      if (cmd === 'bot.connect' && args.nativeId === 'dot-profile-two') {
        await connectionGate
        await route.continue()
      } else {
        await route.continue()
      }
    })
    const nativeRow = page.locator('.dot-grok-sidebar button[data-native-id="dot-profile-two"]')
    const connected = page.waitForResponse((response) =>
      response.url().endsWith('/api/rpc') && response.request().postDataJSON()?.cmd === 'bot.connect',
    )
    try {
      await nativeRow.click()
      await expect(nativeRow).toBeDisabled()
      await h.switchChatsSubpage(page, 'web')
    } finally {
      returnConnection()
    }
    assert.ok((await connected).ok())
    await page.evaluate(() => new Promise(requestAnimationFrame))
    await expect(page.locator('.chats-web-subpage')).toBeVisible()
    await h.switchChatsSubpage(page, 'dot-grok')
    await expect(dotTitle).toContainText('Primary Dot')
    assert.deepEqual(lateNavigation, [])
    page.off('request', rememberNavigation)
    await page.unroute('**/api/rpc')

    await page.setViewportSize({ width: 390, height: 760 })
    await page.getByRole('button', { name: 'Back to conversations' }).click()
    await expect(page.locator('.dot-grok-sidebar')).toBeVisible()
    await h.switchChatsSubpage(page, 'web')
    await page.getByRole('button', { name: 'Chats', exact: true }).last().click()
    await open(beta.id)
    await expect(input).toBeInViewport()
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1), false)
  }

  assert.deepEqual(h.pageErrors, [])
  console.log(`PASS ${desktop ? 'hidden desktop' : 'headless Web'} Chats interaction and recovery`)
} finally {
  await h.teardown()
}
