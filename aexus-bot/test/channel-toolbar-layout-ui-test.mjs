import assert from 'node:assert/strict'
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { chromium, _electron as electron, expect } from '@playwright/test'
import { desktopExecutable } from './fixtures/desktop-app.mjs'
import { fixtureCore } from './fixtures/headless-core.mjs'

// Populate a disposable Core with the same scale and metadata as the reported YouTube channel.
function populate(home, source) {
  const db = new DatabaseSync(path.join(home, 'channels', 'channels.sqlite'))
  const authors = ['Andrej Karpathy', '李宏毅 Hung-yi Lee', 'Yannic Kilcher']
  const now = Date.now()
  try {
    db.exec('BEGIN')
    const addAuthor = db.prepare('INSERT INTO sources SELECT ?,plugin,?,?,?,enabled,poll_seconds,channel_id,?,? FROM sources WHERE id=?')
    const addPost = db.prepare(`INSERT INTO posts (id,source_id,external_id,state,title,body,published_at,received_at,updated_at,expires_at,content_hash,payload_hash)
      VALUES (?,?,?,'active',?,?,?,?,?,9007199254740991,?,?)`)
    const read = db.prepare('INSERT INTO channel_user_reads(entry_id,read_at) VALUES (?,?)')
    const ids = [source.id]
    for (let i = 1; i < 100; i++) {
      const id = 'toolbar-author-' + i
      addAuthor.run(id, id, '@author' + i, authors[i] ?? 'Author ' + i, now + i, now + i, source.id)
      ids.push(id)
    }
    for (let i = 0; i < 2194; i++) {
      const id = 'toolbar-post-' + i
      addPost.run(id, ids[i % ids.length], id, 'Research notes ' + i, 'Notes from the latest video.', now - i * 1000, now, now, id, id)
      read.run(id, now)
    }
    db.prepare('INSERT OR REPLACE INTO channel_storage VALUES (?,?,?)').run(source.channelId, JSON.stringify({
      kind: 'remote', hostName: 'bupt208', directory: '/fixture/youtube', storageVersion: 1,
    }), now)
    db.exec('COMMIT')
  } finally {
    db.close()
  }
}

const web = process.argv.includes('--web')
const out = path.resolve(process.env.AEXUS_BOT_TEST_ARTIFACTS ?? 'artifacts/channel-toolbar')
fs.mkdirSync(out, { recursive: true })
const socket = net.createServer()
await new Promise(resolve => socket.listen(0, '127.0.0.1', resolve))
const port = socket.address().port
await new Promise(resolve => socket.close(resolve))
const fixture = await fixtureCore(web ? { AEXUS_BOT_WEB: '1', AEXUS_BOT_WEB_PORT: String(port) } : {})
const rpc = async (op, args) => {
  const result = await fixture.request(null, op, args)
  assert.ok(result.ok, result.error)
  return result.data
}
let app, browser, page
try {
  await rpc('settings.set', { language: 'en', shellTheme: 'light', messageWallpaper: { palette: 'purple', pattern: 'telegram', opacity: 16 } })
  const source = await rpc('channel.source-add', { plugin: 'youtube', locator: '@toolbarfirst', name: 'Andrej Karpathy' })
  await fixture.stop()
  populate(fixture.env.AEXUS_BOT_HOME, source)
  if (web) {
    await fixture.start()
    browser = await chromium.launch({ headless: true, ...(process.platform === 'darwin' ? { channel: 'chrome' } : {}) })
    page = await browser.newPage({ viewport: { width: 1400, height: 850 } })
    await page.goto('http://127.0.0.1:' + port)
    await page.locator('.web-login input').fill(fs.readFileSync(path.join(fixture.env.AEXUS_BOT_HOME, 'control.token'), 'utf8').trim())
    await page.getByRole('button', { name: 'Enter workspace', exact: true }).click()
  } else {
    const env = { ...fixture.env, AEXUS_BOT_HIDDEN: '1', AEXUS_BOT_WIDTH: '1400', AEXUS_BOT_HEIGHT: '850' }
    delete env.ELECTRON_RUN_AS_NODE
    app = await electron.launch({ executablePath: desktopExecutable(process.env.AEXUS_BOT_TEST_APP ?? '/Applications/Aexus Bot.app'), args: [], env })
    page = await app.firstWindow()
  }
  const resize = width => web ? page.setViewportSize({ width, height: 850 }) :
    app.evaluate(({ BrowserWindow }, size) => BrowserWindow.getAllWindows()[0].setSize(size, 850), width)
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await page.locator('.company-navigation').waitFor()
  await page.getByRole('button', { name: /^Channels(?:\s|$)/ }).first().click()
  await page.locator(`.message-contact[data-channel="${source.channelId}"]`).click()
  const pane = page.locator('.channel-conversation')
  const toolbar = pane.locator('.channel-reader-header')
  const button = name => toolbar.getByRole('button', { name, exact: true })
  const host = toolbar.locator('.channel-header-host-pill')
  const title = toolbar.locator('.channel-person strong')
  await expect(host).toHaveText('bupt208')
  await expect(toolbar).toContainText('100 authors')
  await expect(toolbar).toContainText(/2,?194 posts/)
  await expect(title).toHaveText('YouTube')
  await button('Posts view').click()
  const measurements = []
  for (const width of [1400, 1000, 880, 720, ...(web ? [390, 320] : [])]) {
    await resize(width)
    await page.mouse.move(1, 1)
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
    await toolbar.screenshot({ path: path.join(out, 'youtube-' + width + '.png'), animations: 'disabled' })
    const data = await toolbar.evaluate(el => {
      const pane = el.closest('.channel-conversation')
      const title = el.querySelector('.channel-person strong'), host = el.querySelector('.channel-header-host-pill')
      const controls = [title, host, ...el.querySelectorAll('.channel-view-switch button,.message-thread-actions button')]
      const viewport = el.getBoundingClientRect()
      const boxes = controls.map(node => node.getBoundingClientRect())
      return {
        pane: pane.clientWidth, height: viewport.height, text: host.innerText,
        visible: boxes.every(box => box.width > 0 && box.left >= viewport.left - 1 && box.right <= viewport.right + 1),
        clipped: [title, host.lastElementChild].some(node => {
          const range = document.createRange()
          range.selectNodeContents(node)
          return range.getBoundingClientRect().width > node.getBoundingClientRect().width + .1
        }),
        overlaps: boxes.some((box, index) => boxes.slice(index + 1).some(other =>
          Math.min(box.right, other.right) - Math.max(box.left, other.left) > 1 &&
          Math.min(box.bottom, other.bottom) - Math.max(box.top, other.top) > 1)),
        overflow: pane.scrollWidth - pane.clientWidth,
        labels: [...el.querySelectorAll('.channel-view-switch button')].map(node => node.innerText.trim()),
        wrapped: boxes[2].top >= boxes[0].bottom,
      }
    })
    measurements.push({ width, ...data })
    assert.ok(data.visible && !data.overlaps && !data.clipped && data.overflow <= 1, JSON.stringify(measurements.at(-1)))
    assert.deepEqual(data.labels, ['Channel', 'Board', 'Posts'])
    assert.equal(data.wrapped, data.pane <= 620)
  }
  for (const [label, value] of [['Channel', 'conversation'], ['Board', 'board'], ['Posts', 'posts']]) {
    await button(label + ' view').click()
    await expect(pane).toHaveAttribute('data-feed-view', value)
    await expect(button(label + ' view')).toHaveAttribute('aria-pressed', 'true')
    if (value === 'board') {
      await toolbar.locator('.board-columns-trigger').click()
      await pane.locator('.board-columns-presets').getByRole('button', { name: '2', exact: true }).click()
      await expect(toolbar.locator('.board-columns-trigger')).toContainText('2')
    }
  }
  await button('Search sources').click()
  await toolbar.getByRole('searchbox', { name: 'Search sources' }).fill('Hung-yi')
  await toolbar.locator('.channel-source-select').filter({ hasText: '李宏毅' }).click()
  await expect(title).toHaveText('李宏毅 Hung-yi Lee')
  await button('All sources').click()
  await expect(title).toHaveText('YouTube')
  await button('Search channel').click()
  await expect(toolbar.getByRole('textbox', { name: 'Search channel articles' })).toBeFocused()
  await page.keyboard.press('Escape')
  await button('Saved articles').click()
  await expect(button('Saved articles')).toHaveAttribute('aria-pressed', 'true')
  await button('Saved articles').click()
  await button('Channel options').click()
  await expect(page.getByRole('menu', { name: 'Channel options' })).toBeVisible()
  await page.keyboard.press('Escape')
  await pane.locator('.channel-feed').hover()
  await page.mouse.wheel(0, 500)
  const progress = toolbar.locator('.reading-progress-track')
  await expect(progress).toHaveAttribute('data-active', 'true')
  const line = await progress.boundingBox(), header = await toolbar.boundingBox()
  assert.equal(line.height, 1)
  assert.ok(Math.abs(line.y + line.height - header.y - header.height) <= 1)
  await rpc('settings.set', { shellTheme: 'dark', viewAppearance: { news: { theme: 'midnight' } } })
  await expect(page.locator('html')).toHaveAttribute('data-shell-theme', 'dark')
  await resize(1100)
  await toolbar.screenshot({ path: path.join(out, 'youtube-dark.png'), animations: 'disabled' })
  await rpc('settings.set', { language: 'zh-CN' })
  await expect(toolbar.locator('.channel-view-label').first()).toHaveText('频道')
  await expect(host).toHaveText('bupt208')
  assert.deepEqual(errors, [])
  if (app) assert.ok(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().every(window => !window.isVisible())))
  fs.writeFileSync(path.join(out, 'result.json'), JSON.stringify({ mode: web ? 'web' : 'desktop', measurements, errors }, null, 2))
  console.log('PASS YouTube toolbar, 100 authors, 2,194 posts, cloud host, all three views, search, filters, columns and actions', measurements.map(m => m.pane))
} catch (error) {
  await page?.screenshot({ path: path.join(out, 'failure.png'), animations: 'disabled' }).catch(() => {})
  throw error
} finally {
  await app?.close()
  await browser?.close()
  await fixture.close()
}
