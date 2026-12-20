import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import { chromium, expect } from '@playwright/test'
import { findFreePort } from './fixtures/e2e-harness.mjs'
import { E2EChatsHarness, REPO_ROOT } from './e2e-chats/fixtures/e2e-chats-harness.mjs'

// Use the shipped MV3 worker and content script in a disposable Chrome profile.
// The provider page stays deterministic and receives no real account or model request.
const providerPage = `<!doctype html>
<html><body>
  <button data-testid="profile-button">Profile</button>
  <form id="composer" onsubmit="return false">
  <button type="button" id="effort" aria-label="Thinking effort: Low" aria-haspopup="menu">Low</button>
  <button type="button" id="research" aria-label="Deep research" aria-pressed="false">Deep research</button>
  <button type="button" id="image-tool" aria-label="Create image" aria-pressed="false">Create image</button>
  <div id="prompt-textarea" class="ProseMirror" contenteditable="true" role="textbox"
    style="display:block;width:400px;min-height:38px;border:1px solid"></div>
  <button id="composer-submit-button" type="button">Send prompt</button>
  </form><main></main>
  <script>
    const input = document.querySelector('#prompt-textarea')
    const effort = document.querySelector('#effort')
    effort.onclick = () => {
      const menu = document.createElement('div')
      menu.setAttribute('role', 'menu')
      for (const level of ['Low', 'High']) {
        const opt = document.createElement('button')
        opt.setAttribute('role', 'menuitemradio')
        opt.setAttribute('aria-checked', String(level === effort.textContent))
        opt.textContent = level
        opt.onclick = () => { effort.textContent = level; effort.setAttribute('aria-label', 'Thinking effort: ' + level); menu.remove() }
        menu.append(opt)
      }
      document.body.append(menu)
    }
    document.addEventListener('keydown', e => { if (e.key === 'Escape') document.querySelector('[role="menu"]')?.remove() })
    const research = document.querySelector('#research')
    const imageTool = document.querySelector('#image-tool')
    imageTool.onclick = () => {
      const active = imageTool.getAttribute('aria-pressed') !== 'true'
      imageTool.setAttribute('aria-pressed', String(active))
      imageTool.setAttribute('aria-label', active ? 'Remove Create image' : 'Create image')
    }
    research.onclick = () => {
      const on = research.getAttribute('aria-pressed') !== 'true'
      research.setAttribute('aria-pressed', String(on))
      research.setAttribute('aria-label', on ? 'Remove Deep research' : 'Deep research')
    }
    input.addEventListener('paste', e => {
      const file = e.clipboardData?.files[0]
      if (!file) return
      e.preventDefault()
      const img = new Image()
      img.src = URL.createObjectURL(file)
      img.alt = file.name
      document.querySelector('form').append(img)
      window.pastedImage = img
    })
    document.querySelector('#composer-submit-button').onclick = () => {
      const prompt = input.textContent.trim()
      if (!prompt) return
      if (prompt.startsWith('Spacing:')) window.recordSubmit(prompt, performance.timeOrigin + performance.now())
      input.textContent = ''
      const reply = document.createElement('article')
      reply.dataset.messageAuthorRole = 'assistant'
      const markdown = document.createElement('div')
      markdown.className = 'markdown'
      markdown.textContent = 'Browser relay reply: ' + prompt
      reply.append(markdown)
      document.querySelector('main').append(reply)
      history.replaceState({}, '', '/c/relay-fixture')
      if (prompt === 'Read the chart') {
        if (!window.pastedImage || effort.textContent !== 'High' || research.getAttribute('aria-pressed') !== 'true') return
        markdown.textContent = 'Reading the chart'
        reply.dataset.talvtTurnState = 'streaming'
        window.recordProviderReply(performance.timeOrigin + performance.now())
        window.finishQuestion = () => {
          markdown.remove()
          reply.dataset.talvtTurnState = 'complete'
          const picture = document.createElement('button')
          picture.append(window.pastedImage)
          reply.append(picture)
          const question = document.createElement('section')
          question.dataset.testid = 'research-clarification'
          question.innerHTML = '<p>Which period should the report cover?</p><div role="radiogroup"><button role="radio">One year</button><button role="radio">Five years</button></div>'
          document.body.append(question)
        }
      } else if (prompt === 'Draw a blue circle') {
        markdown.textContent = '正在创建您的图片'
        window.finishImage = async () => {
          const canvas = document.createElement('canvas')
          canvas.width = canvas.height = 128
          const context = canvas.getContext('2d')
          context.fillStyle = 'blue'
          context.beginPath()
          context.arc(64,64,40,0,Math.PI*2)
          context.fill()
          const img = new Image()
          img.alt = 'Blue circle'
          img.src = URL.createObjectURL(await new Promise(resolve=>canvas.toBlob(resolve)))
          const generated = document.createElement('generated-image')
          generated.className = 'conversation-avatar-layout'
          const visual = document.createElement('span')
          visual.setAttribute('aria-hidden','true')
          visual.append(img)
          generated.append(visual)
          markdown.replaceChildren(generated)
        }
      } else if (prompt === 'Pause here') {
        markdown.textContent = 'Still working'
        reply.dataset.talvtTurnState = 'streaming'
        const stop = document.createElement('button')
        stop.dataset.testid = 'stop-button'
        stop.setAttribute('aria-label', 'Stop generating')
        stop.textContent = 'Stop'
        stop.onclick = () => { stop.remove(); reply.dataset.talvtTurnState = 'complete' }
        document.body.append(stop)
      } else if (prompt === 'Five years') {
        document.querySelector('[data-testid="research-clarification"]')?.remove()
        markdown.textContent = '生成研究计划'
        setTimeout(() => { markdown.textContent = 'Starting Deep Research' }, 5200)
        window.finishReport = () => {
          const report = document.createElement('section')
          report.dataset.testid = 'deep-research-report'
          report.textContent = 'Five-year report complete.'
          document.body.append(report)
        }
      }
    }
  </script>
</body></html>`

const savedThreadUrl = 'https://chatgpt.com/c/saved-web-history'
const savedThreadPage = `<!doctype html><title>Saved web conversation</title><main>
  <article data-turn="user">Why do clouds look gray before it rains?</article>
  <article data-turn="assistant"><div data-response-body>Thicker clouds transmit less sunlight.</div></article>
</main>`

const desktop = process.argv.includes('--desktop')
const h = new E2EChatsHarness()
let chrome
try {
  await h.start({
    withExt: false,
    web: !desktop,
    envOverrides: { AEXUS_BOT_CHATS_CHROME_USER_DATA_DIR: h.makeTempDir() },
  })
  const call = async (cmd, args = {}) => {
    const reply = await h.rpc(cmd, args)
    assert.ok(reply.ok, `${cmd}: ${reply.error}`)
    return reply.data
  }
  await call('settings.set', { language: 'en' })
  const character = await call('chats.create', { providerId: 'chatgpt', name: 'Relay test' })
  const surface = desktop ? await h.launchElectron() : await h.launchWeb()
  const { page } = surface
  await h.openNavView(page, 'chats')
  const prompt = page.locator('#prompt-input')
  const setup = page.getByRole('button', { name: 'Set up Chrome' })
  await expect(setup).toBeVisible()
  await prompt.fill('/mo')
  await expect(page.getByRole('option', { name: /^\/model / })).toHaveAttribute('aria-selected', 'true')
  await prompt.press('Enter')
  await expect(prompt).toHaveValue('')
  await expect(page.getByRole('button', { name: 'Choose model' })).toHaveAttribute('aria-expanded', 'true')
  await expect(page.getByText('Connect Chrome to read model and tool options.')).toBeVisible()
  await page.getByRole('button', { name: 'Choose model' }).click()

  const message = 'Draft retained until relay connects'
  await prompt.fill(message)
  await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeDisabled()
  await prompt.press('Enter')
  await expect(prompt).toHaveValue(message)
  await expect(page.locator('#chats-relay-setup')).toBeVisible()
  const offline = await h.rpc('chats.send', { characterIds: [character.id], prompt: 'Must not create a round' })
  assert.equal(offline.ok, false)
  assert.equal(offline.code, 'CHATS_RELAY_OFFLINE')
  assert.equal((await call('chats.get', { id: character.id })).rounds.length, 0)

  const extension = h.makeTempDir()
  const source = process.env.AEXUS_BOT_TEST_EXTENSION_DIR || path.join(REPO_ROOT, 'resources/chrome-extension')
  await fs.cp(source, extension, { recursive: true })
  // The first connection attempt must not target a concurrently running production Core.
  const background = path.join(extension, 'background.js')
  const defaultPort = 'const DEFAULT_WS_PORT = 19528;'
  const script = await fs.readFile(background, 'utf8')
  assert.ok(script.includes(defaultPort))
  await fs.writeFile(background, script.replace(defaultPort, `const DEFAULT_WS_PORT = ${await findFreePort()};`))
  chrome = await chromium.launchPersistentContext(h.makeTempDir(), {
    channel: 'chromium', headless: true,
    args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`],
  })
  let providerReplyAt, rendererReplyAt
  await chrome.exposeFunction('recordProviderReply', time => { providerReplyAt = time })
  await page.exposeFunction('recordRendererReply', time => { rendererReplyAt = time })
  const submits = []
  await chrome.exposeFunction('recordSubmit', (prompt, time) => submits.push({ prompt, time }))
  await chrome.route('https://**/*', (route) => route.fulfill({
    contentType: 'text/html; charset=utf-8',
    body: route.request().url() === savedThreadUrl ? savedThreadPage : route.request().url() === 'https://chatgpt.com/c/temporary-load-limit'
      ? '<!doctype html><main>A temporary limit is preventing this chat from loading. Try again later.</main>'
      : new URL(route.request().url()).hostname === 'chatgpt.com' ? providerPage : '<!doctype html><p>Sign in</p>',
  }))
  const worker = chrome.serviceWorkers()[0] ?? await chrome.waitForEvent('serviceworker', { timeout: 15_000 })
  await worker.evaluate(async (port) => { await chrome.storage.local.set({ wsPort: port }) }, h.extPort)
  await expect.poll(async () => (await call('chats.status')).extensionConnected, { timeout: 20_000 }).toBe(true)
  await expect(setup).toBeHidden()
  await expect(prompt).toHaveValue(message)
  let releaseAcknowledgement
  const receivedReply = new Promise(resolve => { releaseAcknowledgement = resolve })
  if (!desktop) await page.route('**/api/rpc', async route => {
    const body = route.request().postDataJSON()
    if (body.cmd !== 'chats.send' || body.args.prompt !== message) return route.continue()
    const response = await route.fetch()
    await receivedReply
    await route.fulfill({ response })
  })
  await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeEnabled()
  await prompt.press('Enter')
  await expect(page.locator('.chats-focus-scroll [data-round-status="done"]'))
    .toContainText(`Browser relay reply: ${message}`, { timeout: 25_000 })
  releaseAcknowledgement()
  const saved = await call('chats.get', { id: character.id })
  assert.equal(saved.rounds.length, 1)
  assert.equal(saved.rounds[0].status, 'done')
  const effortButton = page.getByRole('button', { name: 'Adjust thinking effort' })
  await effortButton.click()
  await page.locator('#chats-effort-options').getByRole('radio', { name: 'High' }).click({ timeout: 12000 })
  await expect(effortButton).toContainText('High')
  const research = page.locator('.chats-cap-inline-strip [data-tool-id="deep_research"]')
  await research.click()
  await expect(research).toHaveAttribute('aria-pressed', 'true')
  await prompt.fill('Read the chart')
  await prompt.evaluate(async el => {
    const canvas = document.createElement('canvas')
    canvas.width = canvas.height = 64
    const ctx = canvas.getContext('2d')
    ctx.fillStyle = 'royalblue'
    ctx.fillRect(0, 0, 64, 64)
    const png = await new Promise(resolve => canvas.toBlob(resolve))
    const clipboardData = new DataTransfer()
    clipboardData.items.add(new File([png], 'chart.png', { type: 'image/png' }))
    clipboardData.setData('text/plain', 'Chart caption')
    el.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData }))
  })
  await expect(page.locator('[data-attachment-name="chart.png"] img')).toBeVisible()
  await page.evaluate(() => {
    const observer = new MutationObserver(() => {
      if (![...document.querySelectorAll('.chats-focus-scroll .chats-markdown')].some(node => node.textContent.trim() === 'Reading the chart')) return
      observer.disconnect()
      window.recordRendererReply(performance.timeOrigin + performance.now())
    })
    observer.observe(document.body, {subtree: true, childList: true, characterData: true})
  })
  await page.getByRole('button', { name: 'Send', exact: true }).click()
  const row = page.locator('.chats-focus-scroll [data-round-status]').last()
  await expect(row.locator('.chats-markdown')).toHaveText('Reading the chart', { timeout: 14000 })
  await expect(row).toHaveAttribute('data-round-status', 'streaming')
  await expect.poll(() => Number.isFinite(providerReplyAt) && Number.isFinite(rendererReplyAt)).toBe(true)
  const relayToUiMs = rendererReplyAt - providerReplyAt
  assert.ok(relayToUiMs >= 0 && relayToUiMs < 1500, `First visible chunk took ${relayToUiMs.toFixed(1)} ms to cross the relay`)
  console.log('Provider DOM to Chats first visible chunk (ms):', Math.round(relayToUiMs))
  await page.reload()
  await expect(row.locator('.chats-markdown')).toHaveText('Reading the chart')
  await expect(page.getByRole('button', { name: 'Stop', exact: true })).toBeEnabled()
  const provider = chrome.pages().find(p => p.url().endsWith('/c/relay-fixture'))
  await provider.evaluate(() => window.finishQuestion())
  await expect(row).toHaveAttribute('data-round-status', 'done', { timeout: 10000 })
  await expect(row).toContainText('Which period should the report cover?')
  await expect(row.locator('.chats-markdown li')).toHaveText(['One year', 'Five years'])
  const image = row.locator('[data-chats-image-preview]')
  await expect.poll(() => image.evaluate(img => img.naturalWidth)).toBe(64)
  const sentImage = row.locator('[data-chats-sent-image]')
  await expect.poll(() => sentImage.evaluate(img=>img.naturalWidth)).toBe(64)
  await sentImage.click()
  await expect(page.locator('[data-chats-lightbox] img')).toHaveAttribute('alt','chart.png')
  await page.keyboard.press('Escape')
  await image.click()
  await expect(page.locator('[data-chats-lightbox] img')).toBeVisible()
  await page.keyboard.press('Escape')
  await prompt.fill('Five years')
  await prompt.press('Enter')
  await expect(row).toContainText('Research in progress', { timeout: 12000 })
  await expect(row.locator('.chats-markdown')).toContainText('Starting Deep Research', { timeout: 12000 })
  await provider.evaluate(() => window.finishReport())
  await expect(row).toHaveAttribute('data-round-status', 'done', { timeout: 12000 })
  await expect(row.locator('.chats-markdown')).toHaveText('Five-year report complete.')
  await page.reload()
  await expect(page.locator('.chats-focus-scroll [data-round-status="done"]')).toHaveCount(3)
  await expect.poll(() => page.locator('[data-chats-image-preview]').evaluate(img => img.naturalWidth)).toBe(64)
  await prompt.fill('Pause here')
  await prompt.press('Enter')
  await expect(row.locator('.chats-markdown')).toHaveText('Still working')
  await page.reload()
  await page.getByRole('button', { name: 'Stop', exact: true }).click()
  await expect(row).toHaveAttribute('data-round-status', 'interrupted')
  await expect(row).toContainText('Still working')
  const artwork = await call('chats.create',{providerId:'chatgpt',name:'Artwork',tools:['image']})
  await page.locator(`[data-character-id="${artwork.id}"] .chats-character-open`).click()
  await prompt.fill('Draw a blue circle')
  await prompt.press('Enter')
  await expect(row).toContainText('Provider is creating the image', {timeout:15000})
  await page.waitForTimeout(2800)
  await expect(row).toHaveAttribute('data-round-status','streaming')
  const drawingTab = chrome.pages().findLast(p=>p.url().endsWith('/c/relay-fixture'))
  await drawingTab.evaluate(()=>window.finishImage())
  await expect(row).toHaveAttribute('data-round-status','done',{timeout:15000})
  const generated = row.locator('[data-chats-image-preview]')
  await expect.poll(()=>generated.evaluate(img=>img.naturalWidth)).toBe(128)
  await generated.click()
  await expect(page.locator('[data-chats-lightbox] img')).toBeVisible()
  await page.keyboard.press('Escape')
  // Exercise the Board broadcast and a separate simultaneous Core send. Measure the
  // provider button clicks across tabs, after all browser preparation has completed.
  const [first, second, independent] = await Promise.all(['Panel A', 'Panel B', 'Single'].map(name =>
    call('chats.create', { providerId: 'chatgpt', name })))
  await page.locator('[data-chats-subpage="board"]').click()
  await page.locator('[data-board-create]').click()
  await expect(page.locator('.chats-board-modal')).toHaveCount(0)
  await page.locator('[data-board-empty-add="true"]').click()
  const dialog = page.locator('.chats-board-modal')
  for (const target of [first, second]) {
    await dialog.locator('label.chats-board-target-row').filter({ hasText: target.name }).click()
  }
  await dialog.getByRole('button', { name: 'Save Changes' }).click()
  await page.locator('.chats-board-composer-input').fill('Spacing: board')
  await Promise.all([
    page.getByRole('button', { name: 'Broadcast', exact: true }).click(),
    call('chats.send', { characterIds: [independent.id], prompt: 'Spacing: single', async: true }),
  ])
  await expect.poll(() => submits.length, { timeout: 20000 }).toBe(3)
  assert.deepEqual(submits.map(s => s.prompt).sort(), ['Spacing: board', 'Spacing: board', 'Spacing: single'])
  const times = submits.map(s => s.time).sort((a, b) => a - b)
  const gaps = times.slice(1).map((time, i) => time - times[i])
  assert.ok(gaps.every(gap => gap >= 300), 'Same-provider clicks too close: ' + gaps)
  for (const target of [first, second, independent]) {
    await expect.poll(async () => (await call('chats.get', { id: target.id })).rounds.at(-1)?.status).toBe('done')
  }
  console.log('PASS same-provider Board and standalone submit gaps (ms):', gaps.map(Math.round).join(', '))
  const limited = await h.rpc('chats.chrome-history', {
    providerId: 'chatgpt', url: 'https://chatgpt.com/c/temporary-load-limit', limit: 5,
  })
  assert.equal(limited.ok, false)
  assert.match(limited.error, /ChatGPT 官网暂时限制载入这条会话/)

  await page.locator('[data-chats-subpage="web"]').click()
  await page.locator(`[data-character-id="${character.id}"] .chats-character-open`).click()
  await prompt.fill('Draft in my current conversation')
  const openDirectory = () => page.getByRole('button', { name: 'Import Web History', exact: true }).click()
  const openLink = page.getByRole('button', { name: 'Open link', exact: true })
  const historyLink = page.getByRole('textbox', { name: 'Conversation link' })
  await openDirectory()
  await expect(page.locator('.chats-chrome-provider-select .app-select-trigger')).toHaveText('ChatGPT')
  await historyLink.fill(savedThreadUrl)
  await openLink.click()
  await expect(page.locator('.chats-focus-scroll')).toContainText('Thicker clouds transmit less sunlight.', {timeout: 16000})
  const matching = async () => (await call('chats.list')).characters.filter(chat => chat.sessionUrl === savedThreadUrl)
  const [imported] = await matching()
  assert.equal(imported.name, 'Saved web conversation')
  await page.locator(`[data-character-id="${character.id}"] .chats-character-open`).click()
  await expect(prompt).toHaveValue('Draft in my current conversation')
  const openCalls = () => page.evaluate(() => window.__aexusRpcStats.counts['chats.chrome-open'] ?? 0)
  const callsBeforeReopen = await openCalls()
  await openDirectory()
  await historyLink.fill(savedThreadUrl)
  await openLink.click()
  await expect(page.locator('.chats-focus-scroll')).toContainText('Thicker clouds transmit less sunlight.')
  assert.deepEqual((await matching()).map(chat => chat.id), [imported.id])
  assert.equal(await openCalls(), callsBeforeReopen)
  console.log('PASS web history link import, original tab draft and local reopening without another import')

  if (desktop) await surface.assertHidden()
  assert.deepEqual(h.pageErrors, [])
  for (const providerId of ['perplexity', 'aistudio']) {
    const retired = await h.rpc('chats.create', { providerId, name: 'Retired provider' })
    assert.equal(retired.ok, false)
  }
  console.log('PASS ' + (desktop ? 'hidden Electron' : 'Web') + ' + shipped Chrome relay: offline draft, model/effort controls, image paste and delivery, streaming across reload, image lightbox, research clarification, follow-up and report history')
} finally {
  await chrome?.close()
  await h.teardown()
}
