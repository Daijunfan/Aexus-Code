import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { PDFDocument } from 'pdf-lib'
import { chromium } from '@playwright/test'
import { fixtureCore } from './fixtures/headless-core.mjs'

const root = path.resolve(import.meta.dirname, '..')
const stage = path.resolve(process.argv[2] ?? root)
const nodeBin = process.argv[3] ?? process.execPath
const f = await fixtureCore()
const home = f.env.AEXUS_BOT_HOME
const metadata = path.join(home, 'web-runtime.json')
const lock = path.join(home, 'runtime.lock')
const token = fs.readFileSync(path.join(home, 'control.token'), 'utf8').trim()

function request(url, cmd, args = {}, authenticated = true) {
  return new Promise((resolve, reject) => {
    const req = http.request(url + (cmd ? '/api/rpc' : '/api/health'), {
      method: cmd ? 'POST' : 'GET',
      headers: cmd ? { 'content-type': 'application/json', ...(authenticated && { authorization: 'Bearer ' + token }) } : {},
    }, (res) => {
      let body = ''
      res.setEncoding('utf8')
      res.on('data', (chunk) => { body += chunk })
      res.on('end', () => {
        const reply = JSON.parse(body)
        if (reply.ok) resolve(reply.data)
        else reject(Error(reply.error))
      })
    })
    req.on('error', reject)
    req.end(cmd ? JSON.stringify({ cmd, args }) : undefined)
  })
}

async function verifyBrowser(url) {
  const browser = await chromium.launch({ headless: true, channel: !fs.existsSync(chromium.executablePath()) ? 'chrome' : undefined, args: ['--mute-audio'] })
  try {
    const page = await browser.newPage()
    page.setDefaultTimeout(8000)
    const errors = []
    page.on('pageerror', e => errors.push(e.message))
    await page.addInitScript(() => {
      window.WebSocket = class extends WebSocket {
        constructor(...args) { super(...args); window.testSocket = this }
      }
    })
    const address = url + '/?embed=1&theme=dark'
    const status = () => page.evaluate(() => window.__aexusHostControl.getStatus())
    await page.goto(address)
    await page.waitForSelector('.web-login')
    assert.deepEqual(await status(), { ready: false, dirty: false, url: address })
    assert.equal(await page.locator('html').getAttribute('data-theme'), 'black')
    const login = await page.request.post(url + '/api/login', { headers: { origin: url }, data: { token } })
    assert.ok(login.ok())
    const html = await (await page.goto(address)).text()
    assert.match(html, /data-shell-theme="dark" data-theme="black"/)
    const root = page.locator('.aexus-bot-root[data-host-mode=embedded]')
    const search = root.locator('.company-header[data-embedded-toolbar=true] .header-spotlight-trigger')
    await search.waitFor()
    await page.waitForSelector('.web-connection[data-connected=true]', { state: 'attached' })
    assert.equal(await page.locator('.web-signout-btn, [data-traffic-lights=true]').count(), 0)
    assert.deepEqual(await status(), { ready: true, dirty: false, url: address })
    const key = (value) => search.evaluate((el, key) =>
      !el.dispatchEvent(new KeyboardEvent('keydown', { key, ctrlKey: true, cancelable: true, bubbles: true })), value)
    assert.equal(await key('='), false)
    assert.equal(await key('['), true)
    assert.equal(await key('k'), true)
    await page.waitForSelector('.header-spotlight-trigger[aria-expanded=true]')
    await page.locator('.spotlight-backdrop input').first().press('Escape')
    await page.waitForSelector('.spotlight-backdrop', { state: 'detached' })
    await page.waitForSelector('.header-spotlight-trigger[aria-expanded=false]')
    assert.equal(await key(','), true)
    await page.waitForSelector('.view-preferences-panel')
    await key(',')
    await page.waitForSelector('.view-preferences-panel', { state: 'hidden' })
    await page.locator('.message-contact', { hasText: 'Embedded fixture' }).click()
    const composer = page.locator('.task-composer textarea').first()
    await composer.fill('Unsent draft')
    await page.waitForFunction(() => window.__aexusHostControl.getStatus().dirty)
    await composer.fill('')
    await page.waitForFunction(() => !window.__aexusHostControl.getStatus().dirty)
    await page.locator('.message-directory-create').click()
    await page.locator('.message-create-menu [role=menuitem]', { hasText: 'New group' }).click()
    const draft = page.locator('input[name=chat-name]')
    await draft.fill('Unsent')
    await page.waitForFunction(() => window.__aexusHostControl.getStatus().dirty)
    await page.evaluate(() => {
      window.__aexusHostControl.setVisible(false)
      window.__aexusHostControl.setTheme('light')
    })
    await page.waitForSelector('.aexus-bot-root[data-host-visible=false][data-theme=white]', { state: 'attached' })
    assert.equal(await page.locator('html').getAttribute('data-shell-theme'), 'light')
    assert.equal((await status()).dirty, true)
    await page.evaluate(() => window.__aexusHostControl.setVisible(true))
    await page.waitForSelector('[data-host-visible=true]')
    assert.equal(await draft.inputValue(), 'Unsent')
    await page.locator('.group-creation-dialog button', { hasText: 'Cancel' }).click()
    await page.waitForFunction(() => !window.__aexusHostControl.getStatus().dirty)
    await page.context().setOffline(true)
    await page.evaluate(() => window.testSocket.close())
    await page.waitForSelector('.web-connection[data-connected=false] button.web-connection-pill')
    assert.equal(await page.locator('.web-signout-btn').count(), 0)
    await page.context().setOffline(false)
    await page.goto(url + '/?theme=light')
    await page.waitForSelector('.web-signout-btn', { state: 'attached' })
    assert.equal(await page.evaluate(() => typeof window.__aexusHostControl), 'undefined')
    assert.deepEqual(errors, [])
    console.log('PASS embedded chrome, keyboard, reconnect, dirty state, theme, visibility and standalone mode')
  } finally {
    await browser.close()
  }
}

async function verifyDaemon(employee, mode) {
  const cli = mode === 'SIGTERM'
  const child = spawn(nodeBin, cli ? ['bin/agents', 'serve', '--web', '--port', '0'] : ['out/main/daemon.js'], {
    cwd: stage, stdio: ['ignore', 'ignore', 'inherit', 'ipc'], windowsHide: true,
    env: { ...f.env, NODE_PATH: '', SHELL: '/bin/sh', HOME: f.temp, ELECTRON_RUN_AS_NODE: '1', AEXUS_BOT_WEB: '1', AEXUS_BOT_WEB_HOST: '127.0.0.1',
      AEXUS_BOT_WEB_PORT: '0', AEXUS_BOT_PACKAGE_ROOT: stage, AEXUS_BOT_BUILTIN_PLUGINS: path.join(stage, 'build/plugins') },
  })
  const ended = once(child, 'exit')
  try {
    const [ready] = await Promise.race([once(child, 'message', { signal: AbortSignal.timeout(15000) }),
      ended.then(() => { throw Error('Exited before ready') })])
    const { url, port } = ready
    assert.deepEqual(ready, { type: 'aexus-bot:ready', url: 'http://127.0.0.1:' + port, port, pid: child.pid })
    const info = JSON.parse(fs.readFileSync(metadata, 'utf8'))
    assert.deepEqual(info, { pid: child.pid, port, url, epoch: info.epoch, startedAt: info.startedAt })
    assert.ok(info.epoch && info.startedAt > Date.now() - 15000 && fs.existsSync(lock))
    if (process.platform !== 'win32') assert.equal(fs.statSync(metadata).mode & 0o777, 0o600)
    const rpc = (cmd, args) => request(url, cmd, args)
    for (const cmd of [undefined, 'session.status', 'session.list']) {
      const times = []
      for (let i = 0; i < 31; i++) {
        const start = performance.now()
        const data = await rpc(cmd, cmd === 'session.list' ? { live: true } : {})
        times.push(performance.now() - start)
        if (cmd) assert.ok(Array.isArray(data))
        else assert.equal(data.service, 'aexus-bot')
      }
      const cold = times.shift()
      times.sort((a,b) => a-b)
      console.log(cmd ?? 'health', 'first', cold.toFixed(3), 'p95', times[28].toFixed(3), 'ms')
      assert.ok(times[28] < 5)
    }
    await assert.rejects(request(url, 'session.status', {}, false))
    assert.ok((await rpc('session.status')).some(item => item.id === employee))
    const descendants = []
    if (mode === 'ipc') {
      const index = await rpc('api.docs', { document: 'index' })
      const ids = Array.from(index.markdown.matchAll(/^- `(core\/[^`]+)`$/gm), match => match[1])
      assert.ok(ids.length >= 20)
      for (const document of ids) {
        const doc = await rpc('api.docs', { document })
        const file = path.relative(path.join(doc.catalogRoot, 'core'), doc.path)
        assert.equal(doc.document, document)
        assert.equal(doc.markdown, fs.readFileSync(path.join(root, file), 'utf8'), document)
      }
      const page = await rpc('workspace.pdf', { employee, path: 'probe.pdf', operation: 'page', page: 1, width: 800 })
      assert.equal(page.mimeType, 'image/png')
      assert.deepEqual([page.width, page.height], [800, 500])
      assert.equal(Buffer.from(page.data, 'base64').readUInt32BE(0), 0x89504e47)
      assert.match(page.text, /Work PDF/)
      console.log('PASS', ids.length, 'Core documents and preview worker PDF rendering')
      await verifyBrowser(url)
      fs.writeFileSync(path.join(f.control, employee + '.hold-user'), '')
      await rpc('session.open', { cardId: employee })
      const { sessionId } = (await rpc('session.status')).find(item => item.id === employee)
      await rpc('session.send', { id: sessionId, text: 'Fixture only' })
      await f.until(async () => (await rpc('session.status')).some(item => item.busy), 'busy session')
      assert.ok((await rpc('session.list', { live: true })).some(item => item.busy && item.cardId === employee))
      console.log('PASS live turn')
    }
    if (mode !== 'foreign' && process.platform !== 'win32') {
      const workspace = path.join(f.temp, 'notes')
      fs.mkdirSync(workspace, { recursive: true })
      await rpc('plugin.call', { id: 'workspace-notes', workspace, method: 'notes.list' })
      assert.equal((await rpc('workspace.pdf', { employee, path: 'probe.pdf' })).pageCount, 1)
      const terminal = await rpc('terminal.open', { employee })
      await rpc('terminal.input', { id: terminal.id, data: 'echo M1-$$\n' })
      await f.until(async () => /M1-\d+/.test(JSON.stringify(await rpc('terminal.read', { id: terminal.id }))), 'PTY')
      const ps = execFileSync('ps', ['-axo', 'pid=,ppid=,command='], { encoding: 'utf8' })
      const rows = ps.trim().split('\n').map(line => line.trim().split(/\s+/))
      const children = rows.filter(row => +row[1] === child.pid)
      for (const file of ['terminal.py', 'plugin-worker.js']) assert.ok(children.some(row => row.join(' ').includes(file)), file)
      descendants.push(...children.map(row => +row[0]))
      descendants.push(...rows.filter(row => descendants.includes(+row[1])).map(row => +row[0]))
    }
    if (mode === 'foreign') fs.writeFileSync(metadata, JSON.stringify({ pid: process.pid }))
    if (cli) child.kill('SIGTERM')
    else child.send({ type: 'aexus-bot:shutdown' })
    assert.deepEqual(await Promise.race([ended, new Promise((_, reject) =>
      setTimeout(() => reject(Error('Shutdown timeout')), 15000).unref())]), [0, null])
    assert.equal(fs.existsSync(lock), false)
    assert.equal(fs.existsSync(metadata), mode === 'foreign')
    await assert.rejects(rpc())
    for (const pid of descendants) assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
    console.log('PASS daemon', mode, 'reaped', descendants.length)
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM')
    await ended
  }
}

try {
  const card = await f.create('Embedded fixture')
  const pdf = await PDFDocument.create()
  pdf.addPage([320, 200]).drawText('Work PDF', { x: 30, y: 100, size: 20 })
  assert.ok(card.cwd.startsWith(f.temp + path.sep))
  fs.writeFileSync(path.join(card.cwd, 'probe.pdf'), await pdf.save())
  await f.cli('settings', 'set', '--language', 'en')
  const plugin = path.join(f.temp, 'plugin')
  fs.cpSync(path.join(root, 'examples/plugin-starter'), plugin, { recursive: true })
  fs.renameSync(path.join(plugin, 'agents-company.plugin.json'), path.join(plugin, 'aexus-bot.plugin.json'))
  await f.cli('plugin', 'install', plugin)
  await f.stop()
  for (const mode of ['ipc', 'SIGTERM', 'foreign']) await verifyDaemon(card.id, mode)
} finally {
  await f.close()
}
