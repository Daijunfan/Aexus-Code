import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { chromium, expect } from '@playwright/test'
import { fixtureCore } from './fixtures/headless-core.mjs'

const stage = path.resolve(process.argv[2] ?? '.')
const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'embedded-home-')))

// Exercise the native Grok adapter, including a catalog failure before pairing.
let online = false
const agents = []
const provider = http.createServer(async (req, res) => {
  const method = req.url.split('/').pop()
  let body = ''
  for await (const part of req) body += part
  res.setHeader('content-type', 'application/json')
  if (!online) {
    res.writeHead(401)
    return res.end(JSON.stringify({ message: 'Sign in to Grok Bot' }))
  }
  if (method === 'CreateGrokBotAgent') {
    const agent = { ...JSON.parse(body), kind: 'GROK_BOT_AGENT_KIND_AGENT', viewerIsOwner: true, viewerCanManage: true }
    agents.push(agent)
    return res.end(JSON.stringify({ agent }))
  }
  if (method === 'WatchGrokBotTranscripts') {
    res.writeHead(200, { 'content-type': 'application/connect+json' })
    res.flushHeaders()
    return
  }
  res.end(JSON.stringify({ agents, statuses: [], entries: [] }))
})
await new Promise(resolve => provider.listen(0, '127.0.0.1', resolve))

async function contrast(button) {
  await expect(button).toBeVisible()
  const result = await button.evaluate(el => {
    const style = getComputedStyle(el)
    const luminance = rgb => {
      const [r, g, b] = rgb.match(/\d+/g).map(value => {
        const c = Number(value) / 255
        return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
      })
      return 0.2126 * r + 0.7152 * g + 0.0722 * b
    }
    const a = luminance(style.color), b = luminance(style.backgroundColor)
    return { label: el.innerText, fg: style.color, bg: style.backgroundColor, ratio: (Math.max(a, b) + .05) / (Math.min(a, b) + .05) }
  })
  assert.match(result.bg, /^rgb\(/)
  assert.ok(result.ratio > 4.5, JSON.stringify(result))
  console.log(result.label, result.fg, result.bg, result.ratio.toFixed(2))
}

let f, browser
try {
  f = await fixtureCore({
    HOME: home, NODE_PATH: '', ELECTRON_RUN_AS_NODE: '1',
    AEXUS_BOT_TEST_CORE_EXECUTABLE: process.argv[3] ?? process.execPath,
    AEXUS_BOT_WEB: '1', AEXUS_BOT_WEB_HOST: '127.0.0.1', AEXUS_BOT_WEB_PORT: '0',
    AEXUS_BOT_PACKAGE_ROOT: stage, AEXUS_BOT_BUILTIN_PLUGINS: path.join(stage, 'build/plugins'),
    AEXUS_BOT_GROK_TOKEN: 'fixture-only-not-real', AEXUS_BOT_GROKBOT_TOKEN: '', AEXUS_BOT_DOT_TOKEN: '',
    AEXUS_BOT_GROK_RPC_BASE: 'http://127.0.0.1:' + provider.address().port + '/aiserver.v1.GrokBotService',
  }, path.join(stage, 'out/main/daemon.js'))
  await f.cli('settings', 'set', '--language', 'en')
  assert.deepEqual(await f.cli('session', 'status'), [])
  const { url } = JSON.parse(fs.readFileSync(path.join(f.env.AEXUS_BOT_HOME, 'web-runtime.json')))
  const token = fs.readFileSync(path.join(f.env.AEXUS_BOT_HOME, 'control.token'), 'utf8').trim()
  browser = await chromium.launch({ headless: true, channel: !fs.existsSync(chromium.executablePath()) ? 'chrome' : undefined, args: ['--mute-audio'] })
  const page = await browser.newPage({ viewport: { width: 800, height: 820 } })
  page.setDefaultTimeout(6000)
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  page.on('response', async res => {
    if (res.url().endsWith('/api/rpc') && res.request().postDataJSON()?.cmd === 'system.directories') {
      const data = await res.json()
      if (!data.ok) errors.push(data.error)
    }
  })
  const by = selector => page.locator(selector)
  const noLogout = async () => {
    await expect(page.getByText('Sign out', { exact: true })).toHaveCount(0)
    await expect(by('.web-signout-btn, .codicon-sign-out, .web-login')).toHaveCount(0)
  }
  const theme = async value => {
    await page.evaluate(theme => window.__aexusHostControl.setTheme(theme), value)
    await expect(by('.aexus-bot-root')).toHaveAttribute('data-shell-theme', value)
  }
  const menu = async label => {
    await by('.message-directory-create').click()
    await by('.message-create-menu [role=menuitem]').filter({ hasText: label }).click()
  }
  const welcome = label => by('.team-overview-actions button').filter({ hasText: label })
  const login = await page.request.post(url + '/api/login', { headers: { origin: url }, data: { token } })
  assert.ok(login.ok())
  // Simulate preload-browserView.ts bubble-phase Meta+K listener registered before React mounts.
  await page.addInitScript(() => {
    window.__preloadStoleK = 0
    window.addEventListener('keydown', (event) => {
      if ((event.metaKey || event.ctrlKey) && !event.altKey && event.key.toLowerCase() === 'k') {
        event.preventDefault()
        event.stopPropagation()
        window.__preloadStoleK += 1
      }
    })
  })
  await page.goto(url + '/?embed=1&theme=dark')
  await expect(welcome('Add Employee')).toBeVisible()
  // Verify capture-phase Meta+K opens Command Palette on body focus despite preload bubble thief, and Escape dismisses.
  const kShortcut = process.platform === 'darwin' ? 'Meta+k' : 'Control+k'
  await page.evaluate(() => (document.activeElement)?.blur?.())
  await page.keyboard.press(kShortcut)
  await expect(by('.spotlight-dialog')).toBeVisible()
  assert.equal(await page.evaluate(() => window.__preloadStoleK), 0)
  await page.keyboard.press('Escape')
  await expect(by('.spotlight-dialog')).toHaveCount(0)
  await noLogout()
  const tabs = by('.message-category-tabs')
  assert.ok(await tabs.evaluate(el => el.scrollWidth <= el.clientWidth))
  const channels = await by('.message-category-select[aria-label=Channels]').boundingBox()
  const add = await by('.message-category-add').boundingBox()
  assert.ok(channels.width > 0 && channels.x + channels.width < add.x)
  await page.getByRole('button', { name: 'Saved messages', exact: true }).click()
  const back = by('.message-library .message-workspace-back')
  await expect(back.locator('svg')).toHaveCSS('color', 'rgb(244, 244, 245)')
  assert.ok((await back.locator('svg').boundingBox()).width >= 14)
  await back.click()
  await by('.application-settings-trigger').click()
  const active = by('.settings-mono-theme-card.is-active[aria-pressed=true]')
  await expect(active).toHaveAttribute('data-shell-theme-option', 'dark')
  await noLogout()
  for (const value of ['light', 'dark']) {
    await theme(value)
    await expect(active).toHaveAttribute('data-shell-theme-option', value)
  }
  await page.keyboard.press('Escape')
  await expect(by('.view-preferences-panel')).toBeHidden()
  fs.mkdirSync(f.env.AEXUS_BOT_SHARED_DIR, { recursive: true })
  fs.writeFileSync(path.join(f.env.AEXUS_BOT_SHARED_DIR, 'line1-link.md'), '[First line link](https://example.org/)\n\nSecond paragraph.\n')
  await by('.application-library-trigger').click()
  await expect(by('#settings-library-panel')).toBeVisible()
  await noLogout()
  const library = by('#settings-library-panel section.library-view')
  await expect(library).toBeVisible()
  await library.locator('.library-folder-card[data-folder-kind="shared"]').click()
  const mdCard = library.locator('.library-file-card[data-entry-name="line1-link.md"]')
  await expect(mdCard).toBeVisible()
  await mdCard.click()
  await mdCard.press('Enter')
  const inspect = library.locator('.library-inspect-shell')
  await expect(inspect).toBeVisible()
  const backToFolder = inspect.locator('[data-inspector-back-parent="true"]')
  const mdPreview = inspect.locator('[data-inspector-md-preview="true"]')
  const line1Link = mdPreview.locator('a', { hasText: 'First line link' })
  await expect(backToFolder).toBeVisible()
  await expect(line1Link).toBeVisible()
  const backBox = await backToFolder.boundingBox()
  const linkBox = await line1Link.boundingBox()
  assert.ok(backBox && linkBox, 'Missing bounding boxes for Back to Folder or line-1 Markdown link')
  console.log('Library inspector boxes:', JSON.stringify({ backToFolder: backBox, line1Link: linkBox }))
  assert.ok(
    linkBox.y >= backBox.y + backBox.height,
    `Line-1 Markdown link overlaps Back to Folder toolbar: link.top=${linkBox.y}, back.bottom=${backBox.y + backBox.height}`,
  )
  const hitIsLink = await page.evaluate(({ x, y }) => {
    const el = document.elementFromPoint(x, y)
    return Boolean(el?.closest('[data-inspector-md-preview="true"] a'))
  }, { x: linkBox.x + linkBox.width / 2, y: linkBox.y + linkBox.height / 2 })
  assert.equal(hitIsLink, true, 'Center of line-1 Markdown link must be hit-testable (not covered by Back to Folder toolbar)')
  await line1Link.click()
  await expect(inspect).toBeVisible()
  await expect(mdPreview).toBeVisible()
  await inspect.locator('[data-inspector-md-toggle="true"]').click()
  const codeTextarea = inspect.locator('textarea.library-code-textarea')
  await expect(codeTextarea).toBeVisible()
  const codeBox = await codeTextarea.boundingBox()
  assert.ok(codeBox && codeBox.y >= backBox.y + backBox.height, `Source textarea overlaps toolbar: code.top=${codeBox?.y}, back.bottom=${backBox.y + backBox.height}`)
  await backToFolder.click()
  await expect(inspect).toHaveCount(0)
  await page.keyboard.press('Escape')
  await expect(by('.view-preferences-panel')).toBeHidden()
  console.log('PASS 800px tabs, Saved messages, embedded Settings, Appearance and Library (line-1 Markdown link non-occluded & clickable)')

  const creation = by('.group-creation-dialog')
  const chatName = by('input[name=chat-name]')
  for (const kind of ['group', 'channel']) {
    await welcome('New ' + kind).click()
    await expect(chatName).toBeVisible()
    if (kind === 'channel') {
      assert.ok(!fs.existsSync(f.env.AEXUS_BOT_EMPLOYEE_WORKSPACES))
      await creation.getByText('Storage folder', { exact: true }).first().click()
      await creation.getByText('Browse', { exact: true }).click()
      await expect(by('.web-folder-confirm')).toBeEnabled()
      await expect(by('.web-folder-bar input')).toHaveValue(home)
      await expect(by('.web-folder-error')).toBeEmpty()
      await by('.web-folder-cancel').click()
    }
    await page.keyboard.press('Escape')
    await expect(creation).toBeHidden()
  }
  console.log('PASS fresh workspace Browse and Escape in both creation dialogs')

  const bothThemes = async button => {
    await button.hover()
    for (const value of ['light', 'dark']) {
      await theme(value)
      await expect(button).toHaveCSS('color', value === 'light' ? 'rgb(255, 255, 255)' : 'rgb(17, 17, 19)')
      await contrast(button)
    }
  }
  await bothThemes(by('.team-overview-actions .is-primary'))
  const employee = by('input[name=title]')
  for (const entry of [by('.message-no-results button').filter({ hasText: 'Add Employee' }), welcome('Add Employee')]) {
    await entry.click()
    await expect(employee).toBeVisible()
    await by('.creation-cancel').click()
    await expect(employee).toBeHidden()
  }
  await menu('Add Employee')
  await employee.fill('Bright')
  await by('.save-employee').click()
  const composer = by('.task-composer textarea').first()
  await expect(composer).toBeEditable({ timeout: 15000 })
  const [card] = await f.cli('session', 'status')
  await f.ready(card.id)
  await composer.fill('Hello Bright')
  await composer.press('Enter')
  await f.received(card.id, 'Hello Bright')
  const reply = await f.request(await f.token(card.id), 'direct.post', { text: 'Hello from Bright', clientMessageId: 'embedded-reply' })
  assert.ok(reply.ok, reply.error)
  await expect(page.getByText('Hello from Bright', { exact: true }).last()).toBeVisible()
  console.log('PASS all Add Employee entry points, creation, initialization, send and employee reply')

  for (const kind of ['group', 'channel']) {
    await menu('New ' + kind)
    const name = 'Bright ' + kind
    await chatName.fill(name)
    await by('.group-creation-members input').first().check()
    const submit = creation.locator('.message-workspace-footer .primary')
    await expect(submit).toBeEnabled()
    await bothThemes(submit)
    await submit.click()
    await expect(creation).toBeHidden()
    await expect(by('.message-contact.selected')).toContainText(name)
    await expect(page.getByText('Welcome to ' + name, { exact: true })).toBeVisible()
    if (kind === 'group') {
      const composerBox = by('[aria-label="Group message"]').first()
      await expect(composerBox).toBeVisible()
      await composerBox.click()
      await page.keyboard.press(kShortcut)
      await expect(by('.spotlight-dialog')).toBeVisible()
      assert.equal(await page.evaluate(() => window.__preloadStoleK), 0)
      await page.keyboard.press('Escape')
      await expect(by('.spotlight-dialog')).toHaveCount(0)
    }
  }
  console.log('PASS group/channel creation and embedded Cmd+K capture from body and Group message composer')

  await menu('Cloud Bots')
  await expect(by('.native-provider-error').filter({ hasText: 'Grok' })).toBeVisible()
  const newBot = by('[data-native-new-bot]')
  await expect(newBot).toBeEnabled()
  await bothThemes(newBot)
  await newBot.click()
  await by('.native-create-form input[aria-label=Name]').fill('Skylark')
  online = true
  await by('[data-native-create-submit]').click()
  await expect(by('.message-cloud-bot-contact.selected')).toContainText('Skylark')
  assert.deepEqual(agents.map(agent => agent.name), ['Skylark'])
  await noLogout()
  assert.deepEqual(errors, [])
  console.log('PASS New bot with unavailable directory, then native creation and auto-connect via loopback')
} finally {
  await browser?.close()
  await f?.close()
  provider.closeAllConnections()
  provider.close()
  fs.rmSync(home, { recursive: true, force: true })
}
