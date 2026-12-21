import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import assert from 'node:assert/strict'
import sharp from 'sharp'
import { chromium, expect } from '@playwright/test'
import { fixtureCore } from './fixtures/headless-core.mjs'

// Only upstream providers are simulated. Work, HTTP RPC, uploads and profile storage run against a disposable Core.
let rejected = false
const provider = http.createServer((req, res) => {
  req.resume()
  const u = req.url
  res.setHeader('content-type', 'application/json')
  if (rejected) {
    res.writeHead(401)
    res.end(JSON.stringify({ message: 'Sign in again' }))
    return
  }
  if (u.startsWith('/backend-api/tbo/primary'))
    return res.end(JSON.stringify({ selection: { messaging_room_id: 'dot-profile-1', name: 'Primary Dot' } }))
  if (u.startsWith('/backend-api/')) return res.end(JSON.stringify({ messages: [], items: [] }))
  if (u.endsWith('/ListGrokBotAgents'))
    return res.end(JSON.stringify({ agents: [{ agentId: 'grok-1', name: 'Grok', kind: 'GROK_BOT_AGENT_KIND_USER' }] }))
  res.end(JSON.stringify({ entries: [] }))
})
await new Promise((resolve) => provider.listen(0, '127.0.0.1', resolve))
provider.unref()
const origin = 'http://127.0.0.1:' + provider.address().port

const out = process.env.AEXUS_BOT_TEST_ARTIFACTS ?? 'artifacts/message-work-ui'
fs.mkdirSync(out, { recursive: true })
const f = await fixtureCore({
  AEXUS_BOT_DOT_ORIGIN: origin,
  AEXUS_BOT_DOT_API_BASE: origin + '/backend-api',
  AEXUS_BOT_DOT_TOKEN: 'test-only',
  AEXUS_BOT_GROK_RPC_BASE: origin + '/aiserver.v1.GrokBotService',
  AEXUS_BOT_GROK_TOKEN: 'test-only',
  AEXUS_BOT_GROKBOT_TOKEN: '',
  AEXUS_BOT_WEB: '1',
  AEXUS_BOT_WEB_PORT: '0',
})
let browser, page
try {
  const core = async (cmd, args = {}) => {
    const r = await f.request(null, cmd, args)
    assert.ok(r.ok, cmd + ': ' + r.error)
    return r.data
  }
  await core('settings.set', { language: 'en', shellTheme: 'dark' })
  const employee = await f.create('Tester')
  const group = await core('chat.create', { name: 'Room', members: [employee.id], ownerId: employee.id })
  await core('bot.sync')
  const bots = await core('bot.list')
  assert.equal(bots.length, 2)
  await core('messenger.conversation', { conversations: bots.map((b) => 'group:' + b.id), patch: { unread: true } })
  const { url } = JSON.parse(fs.readFileSync(path.join(f.env.AEXUS_BOT_HOME, 'web-runtime.json')))
  browser = await chromium.launch({ headless: true, channel: 'chrome', args: ['--mute-audio'] })
  page = await browser.newPage({ viewport: { width: 1440, height: 865 }, reducedMotion: 'reduce' })
  page.setDefaultTimeout(10000)
  const by = (s) => page.locator(s),
    btn = (name) => page.getByRole('button', { name, exact: true }),
    rpc = (cmd, args = {}) => page.evaluate(({ cmd, args }) => window.agents.call(cmd, args), { cmd, args })
  const token = fs.readFileSync(path.join(f.env.AEXUS_BOT_HOME, 'control.token'), 'utf8').trim()
  const login = async () => {
    const response = await page.request.post(url + '/api/login', { headers: { origin: url }, data: { token } })
    assert.ok(response.ok())
    return (await response.json()).data.csrf
  }
  const initialCsrf = await login()
  await page.goto(url + '/?embed=1&theme=dark')
  await by('.message-view').waitFor()
  const shot = (name) => page.screenshot({ path: path.join(out, name + '.png'), animations: 'disabled' })
  const composer = by('.group-composer'),
    input = by('.group-compose-box textarea'),
    send = by('.group-send')
  const errors = [],
    uploads = []
  page.on('pageerror', (e) => errors.push(e.message))
  page.on('response', (res) => {
    if (!res.url().endsWith('/api/rpc')) return
    const { cmd } = res.request().postDataJSON()
    if (cmd.includes('upload')) uploads.push([cmd, res.status()])
  })
  const picture = sharp({ create: { width: 400, height: 250, channels: 3, background: '#52b1aa' } })
  const details = page.getByRole('dialog', { name: 'Employee details', exact: true })
  const surface = details.locator('.employee-profile-page[data-profile-view="edit"]')
  const openSidebarEditor = async () => {
    const actions = btn('Actions for Tester')
    await actions.locator('..').hover()
    await actions.click()
    await page.getByRole('menuitem', { name: 'Edit employee', exact: true }).click()
    await details.getByRole('button', { name: 'Edit profile', exact: true }).click()
    await expect(surface).toBeFocused()
  }
  for (const theme of ['dark', 'light']) {
    await page.evaluate((v) => window.__aexusHostControl.setTheme(v), theme)
    await expect(by('.aexus-bot-root')).toHaveAttribute('data-shell-theme', theme)
    await rpc('view.open', { kind: 'messages', employee: employee.id })
    await openSidebarEditor()
    if (theme === 'light') {
      await surface.blur()
      assert.equal(await page.evaluate(() => document.activeElement === document.body), true)
    }
    await page.keyboard.press('Escape')
    await expect(by('.employee-profile-panel')).toHaveCount(0)
    await expect(btn('Employee profile')).toBeVisible()
    console.log('PASS', theme, 'sidebar Escape closes Edit employee from', theme === 'light' ? 'BODY' : 'the editor')
    if (theme === 'dark') {
      await openSidebarEditor()
      await surface.dispatchEvent('keydown', { key: 'Escape', isComposing: true, keyCode: 229 })
      await surface.locator('[data-employee-form-migrate]').click()
      await expect(by('.storage-migration-modal')).toBeVisible()
      await page.keyboard.press('Escape')
      await expect(by('.storage-migration-modal')).toHaveCount(0)
      const name = surface.locator('input[name=title]')
      await name.fill('Unsaved')
      await page.keyboard.press('Escape')
      await btn('Keep editing').click()
      await expect(name).toHaveValue('Unsaved')
      await page.keyboard.press('Escape')
      await btn('Discard changes').click()
      await expect(by('.employee-profile-panel')).toHaveCount(0)
      console.log('PASS sidebar Escape respects IME, nested migration and unsaved changes')
    }
    await btn('Employee profile').click()
    // A host shortcut can consume bubbled keys before they reach window.
    if (theme === 'dark') {
      await page.evaluate(() => {
        const stop = (e) => e.stopPropagation()
        document.addEventListener('keydown', stop)
        document.addEventListener('keyup', () => document.removeEventListener('keydown', stop), { once: true })
      })
    }
    await btn('Edit profile').click()
    const editor = by('.message-profile .profile-edit')
    await expect(editor).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(by('.message-profile')).toHaveCount(0)
    console.log('PASS', theme, 'immediate Escape closes Edit employee')
    await btn('Employee profile').click()
    await btn('Edit profile').click()
    await editor.dispatchEvent('keydown', { key: 'Escape', isComposing: true, keyCode: 229 })
    await expect(editor).toBeVisible()
    const save = btn('Save changes')
    await expect(save).toBeEnabled()
    const [color, background] = await save.evaluate((el) => [
      getComputedStyle(el).color,
      getComputedStyle(el).backgroundColor,
    ])
    const luminance = (rgb) =>
      rgb
        .match(/\d+/g)
        .map((x) => x / 255)
        .reduce(
          (sum, v, i) => sum + [0.2126, 0.7152, 0.0722][i] * (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4),
          0,
        )
    const [lo, hi] = [color, background].map(luminance).sort((a, b) => a - b)
    const ratio = (hi + 0.05) / (lo + 0.05)
    assert.ok(ratio > 4.5, JSON.stringify({ color, background, ratio }))
    const footer = by('.profile-edit .form-footer')
    const top = (await footer.boundingBox()).y
    await by('.workspace-contract').evaluate((el) => el.scrollIntoView({ block: 'center' }))
    for (const selector of ['[data-employee-form-migrate]', '[data-employee-form-clone]']) {
      const action = by(selector)
      await expect(action).toBeInViewport({ ratio: 1 })
      const box = await action.boundingBox()
      assert.ok(box.y + box.height <= top)
    }
    assert.equal((await footer.boundingBox()).y, top)
    await shot(theme + '-employee')
    if (theme === 'dark') {
      await by('[data-employee-form-migrate]').click()
      await expect(by('.storage-migration-modal')).toBeVisible()
      await page.keyboard.press('Escape')
      await expect(by('.storage-migration-modal')).toHaveCount(0)
      await expect(editor).toBeVisible()
      const title = by('.profile-edit input[name=title]')
      await title.fill('Unsaved')
      await page.keyboard.press('Escape')
      await btn('Keep editing').click()
      await expect(title).toHaveValue('Unsaved')
      await title.fill('Tester')
      await expect(by('.message-workspace-progress')).toHaveCount(0)
      console.log('PASS Escape respects IME composition, nested migration and unsaved employee changes')
    }
    await page.keyboard.press('Escape')
    await expect(by('.message-profile')).toHaveCount(0)
    console.log(
      'PASS',
      theme,
      'employee save contrast',
      color,
      background,
      ratio.toFixed(2),
      'workspace actions and Escape',
    )
    for (const format of theme === 'dark' ? ['webp', 'png'] : ['jpeg', 'gif']) {
      await by('.message-profile-open').click()
      const picker = by('.message-profile-editor input[type=file]')
      const file = {
        name: 'avatar.' + format,
        mimeType: 'image/' + format,
        buffer: await picture.clone().toFormat(format).toBuffer(),
      }
      await expect(save).toBeDisabled()
      await picker.setInputFiles(file)
      await expect(save).toBeEnabled()
      const crop = by('.message-profile-crop img')
      await expect(crop).toBeVisible()
      if (format === 'webp') {
        // A repeated file has the same data URL. The DOM preview need not fire a second load.
        await page.getByLabel('Avatar zoom').fill('1.5')
        await picker.setInputFiles(file)
        await expect(page.getByLabel('Avatar zoom')).toHaveValue('1')
        await expect(save).toBeEnabled()
        await shot(theme + '-avatar')
      }
      if (format === 'gif') {
        await page.getByLabel('Avatar zoom').fill('1.5')
        await shot(theme + '-avatar')
      }
      await save.click()
      await expect(by('.message-profile-editor')).toHaveCount(0)
      const { profile } = await core('messenger.state')
      const stored = await core('messenger.profile-image', { sha256: profile.image.sha256 })
      if (format === 'gif') {
        const { width, height, format: kind } = await sharp(Buffer.from(stored.data, 'base64')).metadata()
        assert.deepEqual([width, height, kind], [512, 512, 'png'])
      } else assert.equal(stored.data, file.buffer.toString('base64'))
      console.log('PASS', theme, format, 'avatar saved and read back')
    }
    await rpc('view.open', { kind: 'messages', chatId: group.id })
    await expect(by('.group-empty p')).toHaveText(/teammate\. Everyone stays informed\./)
    await expect(by('.message-sidebar')).toHaveCSS('width', '308px')
    const tabs = by('.message-sidebar .message-category-tabs')
    await expect(by('.message-category-all .message-category-badge')).toHaveText('2')
    await expect(tabs.locator('.message-category-badge')).toHaveText('2')
    await expect(tabs).not.toHaveAttribute('data-overflow-right', 'true')
    const widths = await tabs.evaluate((el) => [el.clientWidth, el.scrollWidth])
    assert.equal(widths[0], widths[1])
    await expect(tabs.locator('.message-category-select span')).toHaveText(['Local', 'Cloud', 'Groups', 'Channels'])
    await expect(tabs.locator('[aria-label=Channels]')).toBeInViewport({ ratio: 1 })
    await shot(theme + '-empty')
    await input.fill('@nomatch')
    await expect(by('.group-mention-menu')).toContainText('No matching members.')
    for (let n = 0; n < 2; n++) {
      await send.click()
      await expect(composer.getByRole('alert')).toContainText('Choose a member')
      await expect(by('.group-mention-menu')).toHaveCount(0)
      await expect(input).toHaveValue('@nomatch')
    }
    await shot(theme + '-mention')
    await input.fill('@Tes')
    await expect(composer.getByRole('alert')).toHaveCount(0)
    await expect(by('.group-mention-menu')).toContainText('Tester')
    await input.fill('')
    console.log('PASS', theme, 'mention retry, empty copy and sidebar with badges', widths)
  }
  for (const bot of bots) {
    const label = bot.bot.provider === 'dots' ? 'Dot' : 'Grok'
    await page.evaluate((theme) => window.__aexusHostControl.setTheme(theme), label === 'Dot' ? 'dark' : 'light')
    await rpc('view.open', { kind: 'messages', chatId: bot.id })
    await expect(input).toHaveAttribute('placeholder', new RegExp(bot.name))
    uploads.length = 0
    await composer.locator('input[type=file]').setInputFiles([
      { name: 'test.png', mimeType: 'image/png', buffer: await picture.clone().png().toBuffer() },
      { name: 'test.txt', mimeType: 'text/plain', buffer: Buffer.from('fixture') },
    ])
    await input.fill('Please review')
    await expect(send).toBeEnabled()
    for (const cmd of ['messenger.upload-begin', 'transfer.upload-chunk', 'transfer.upload-commit']) {
      assert.deepEqual(
        uploads.filter(([c]) => c === cmd).map(([, s]) => s),
        [200, 200],
      )
    }
    rejected = true
    const sent = page.waitForResponse(
      (r) => r.url().endsWith('/api/rpc') && r.request().postDataJSON().cmd === 'chat.send',
    )
    await send.click()
    const response = await sent
    assert.equal(response.status(), 401)
    assert.equal((await response.json()).code, 'BOT_AUTH_REQUIRED')
    await expect(composer.getByRole('alert')).toHaveText('Sign in to ' + label + ' and try sending again.')
    await expect(input).toHaveValue('Please review')
    await expect(composer).toContainText('test.png')
    await expect(composer).toContainText('test.txt')
    await expect(by('.web-login-overlay')).toHaveCount(0)
    await expect(by('.bot-connection-note')).not.toContainText('401')
    await shot(label + '-signed-out')
    rejected = false
    if (bot === bots[0]) {
      // Rotate the HttpOnly session behind the renderer, as a host login would.
      const conversation = 'group:' + bot.id
      const text = 'Draft after cookie rotation'
      const attempts = []
      const record = (res) => {
        if (res.url().endsWith('/api/bootstrap')) attempts.push(res)
        if (res.url().endsWith('/api/rpc') && res.request().postDataJSON().args?.text === text) attempts.push(res)
      }
      page.on('response', record)
      const rotatedCsrf = await login()
      await rpc('messenger.draft', { conversation, text, clientMessageId: 'rotated-draft' })
      page.off('response', record)
      assert.deepEqual(attempts.map((r) => [r.request().method(), r.status()]), [['POST', 403], ['GET', 200], ['POST', 200]])
      const [first, bootstrap, retry] = attempts
      assert.equal((await first.json()).error, 'Invalid CSRF token')
      assert.equal(first.request().headers()['x-agents-csrf'], initialCsrf)
      assert.equal((await bootstrap.json()).data.csrf, rotatedCsrf)
      assert.equal(retry.request().headers()['x-agents-csrf'], rotatedCsrf)
      assert.equal(retry.request().headers()['x-request-id'], first.request().headers()['x-request-id'])
      assert.equal(retry.request().postData(), first.request().postData())
      assert.equal((await core('messenger.state')).drafts[conversation]?.text, text)
      await expect(by('body')).not.toContainText('Invalid CSRF token')
      await expect(by('.web-login-overlay')).toHaveCount(0)
      console.log('PASS session rotation recovers the draft via one bootstrap and one RPC retry')
    }
    await rpc('view.open', { kind: 'messages', chatId: group.id })
    await expect(by('.group-empty p')).toBeVisible()
    await expect(composer.getByRole('alert')).toHaveCount(0)
    console.log('PASS', label, uploads, 'chat.send 401 BOT_AUTH_REQUIRED stays in chat, draft restored')
  }
  // Also exercise an upload-stage provider 401 without involving an external account.
  await page.route('**/api/rpc', (route) => {
    if (route.request().postDataJSON().cmd !== 'messenger.upload-begin') return route.continue()
    return route.fulfill({
      status: 401,
      json: { ok: false, code: 'BOT_AUTH_REQUIRED', error: 'Sign in before uploading.' },
    })
  })
  await rpc('view.open', { kind: 'messages', chatId: bots[0].id })
  await expect(input).toHaveAttribute('placeholder', new RegExp(bots[0].name))
  await composer
    .locator('input[type=file]')
    .setInputFiles({ name: 'upload.txt', mimeType: 'text/plain', buffer: Buffer.from('fixture') })
  await expect(composer.locator('.attachment-transfer.failed')).toContainText('Sign in before uploading.')
  await expect(by('.web-login-overlay')).toHaveCount(0)
  await rpc('messenger.state')
  console.log('PASS simulated upload-begin provider 401 stays in the attachment row')
  await page.context().clearCookies()
  await assert.rejects(rpc('messenger.state'))
  await expect(by('.web-login-overlay')).toBeVisible()
  console.log('PASS genuine Core session expiry still requires login')
  assert.deepEqual(errors, [])
} catch (e) {
  await page?.screenshot({ path: path.join(out, 'failure.png') }).catch(() => {})
  throw e
} finally {
  await browser?.close()
  await f.close()
  provider.close()
}
