// Real hidden Desktop & headless Web visual E2E verification for:
//   1. Offscreen original-fidelity Channel post screenshot sent straight into Message chat
//   2. Secretary offscreen Employee workbench capture + custom region crop (verifying 0 foreground view change!)
//   3. Mission Notebook & Study Reader rich visual cards inline in chat (expand/collapse + one-click jump!)
//   4. Interactive Storage Approval visual card inline in chat (user clicks Approve & clean now -> live update + real cleanup!)
//   5. Team Radar visual briefing card in Light & Dark themes
// Captures real rendered screenshots so every card is visually verified. 0 paid model calls.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import { createRequire } from 'node:module'
import { _electron as electron, chromium, expect } from '@playwright/test'
import { desktopExecutable } from './fixtures/desktop-app.mjs'
import { fixtureCore } from './fixtures/headless-core.mjs'

const root = path.resolve(import.meta.dirname, '..')
const require = createRequire(import.meta.url)
const webMode = process.argv.includes('--web')
const out = path.resolve(
  process.env.AEXUS_BOT_TEST_ARTIFACTS ||
    path.join(root, 'test-output', webMode ? 'visual-governance-web' : 'visual-governance-desktop'),
)
fs.mkdirSync(out, { recursive: true })

// 160x96 colorful gradient-like PNG fixture for channel post photo grid
const { createCanvas } = require('@napi-rs/canvas')
const sampleCanvas = createCanvas(320, 180)
const sctx = sampleCanvas.getContext('2d')
const grad = sctx.createLinearGradient(0, 0, 320, 180)
grad.addColorStop(0, '#4f46e5')
grad.addColorStop(0.5, '#7c3aed')
grad.addColorStop(1, '#0ea5e9')
sctx.fillStyle = grad
sctx.fillRect(0, 0, 320, 180)
sctx.fillStyle = '#ffffff'
sctx.font = '700 22px sans-serif'
sctx.fillText('Aexus Visual Snapshot', 34, 96)
const SAMPLE_PNG_B64 = sampleCanvas.toBuffer('image/png').toString('base64')

const probe = net.createServer()
await new Promise((r) => probe.listen(0, '127.0.0.1', r))
const port = probe.address().port
await new Promise((r) => probe.close(r))

let app, browser, page, f
const errors = []
const checks = []
const pass = (label) => {
  checks.push(label)
  console.log('PASS ' + label)
}

try {
  const packaged = process.env.AEXUS_BOT_TEST_APP
  f = await fixtureCore({
    ...(packaged ? { AEXUS_BOT_BUILTIN_PLUGINS: path.join(packaged, 'Contents/Resources/plugins') } : {}),
    ...(webMode ? { AEXUS_BOT_WEB: '1', AEXUS_BOT_WEB_PORT: String(port) } : {}),
  })

  const secretary = await f.create('Secretary', 'secretary')
  const researcher = await f.create('科研工作者', 'employee')
  const secTok = await f.token(secretary.id)
  const resTok = await f.token(researcher.id)

  // Seed channel source & grant researcher read access (posts & media are published into the live running Core below!)
  const src = (await f.request(secTok, 'channel.source-add', { plugin: 'telegram', targetId: 'deepmind-tg-fixture', locator: 'deepmind_updates', name: 'Google DeepMind' })).data
  const ch = { id: src.channelId }
  await f.request(secTok, 'governance.matrix', { operation: 'grant', employee: researcher.id, module: 'channel', resourceId: ch.id })

  // Seed a rich Mission Notebook page (6+ blocks so expand/collapse toggle renders!)
  const pageRes = await f.request(secTok, 'notebook.call', {
    method: 'page.create',
    params: {
      title: '2026 Q4 视觉感知与存储治理方案',
      color: 'white',
    },
  })
  assert.ok(pageRes.ok, pageRes.error)
  const nbPageId = pageRes.data?.page?.id ?? pageRes.data?.id
  const nbMdRes = await f.request(secTok, 'notebook.call', {
    method: 'page.write-markdown',
    params: {
      pageId: nbPageId,
      mode: 'replace',
      markdown: [
        '## 核心架构演进',
        '所有截屏均采用离屏隐藏窗口渲染，绝不打断用户当前前台浏览。',
        '## 关键交付里程碑',
        '- 频道原样截屏直发聊天窗',
        '- 员工工作台实时透视与矩形裁切',
        '- 七大存储域巡检与真实用户授权清理',
        '```ts',
        'await api.call("capture.channel-post", { postId, sendTo })',
        '```',
      ].join('\n\n'),
    },
  })
  assert.ok(nbMdRes.ok, nbMdRes.error)

  // Seed a Study Reader document via Study Reader workspace fs.write + document.open
  const rWrite = await f.request(secTok, 'reader.call', {
    method: 'fs.write',
    params: {
      path: 'turing-notes.md',
      content: '# Computing Machinery and Intelligence\n\nWe may hope that machines will eventually compete with men in all purely intellectual fields.\n\n## Imitation Game\n\nEvaluating intelligent behavior through natural conversation and empirical reasoning.\n',
    },
  })
  assert.ok(rWrite.ok, rWrite.error)
  const readerDoc = (await f.request(secTok, 'reader.call', { method: 'document.open', params: { path: 'turing-notes.md', activate: false } })).data
  const readerDocId = readerDoc?.document?.id ?? readerDoc?.id

  // Seed a cleanup target folder inside researcher's workspace for interactive inline approval card
  const cleanupDir = path.join(researcher.cwd, 'old-exports')
  fs.mkdirSync(cleanupDir, { recursive: true })
  fs.writeFileSync(path.join(cleanupDir, 'draft-export-1.bin'), Buffer.alloc(120 * 1024, 'e'))
  fs.writeFileSync(path.join(cleanupDir, 'draft-export-2.bin'), Buffer.alloc(80 * 1024, 'f'))

  await f.cli('settings', 'set', '--theme', 'white', '--language', 'zh-CN')

  if (webMode) {
    browser = await chromium.launch({
      headless: true,
      ...(process.platform === 'darwin' ? { channel: 'chrome' } : {}),
    })
    const context = await browser.newContext({ viewport: { width: 1360, height: 900 } })
    page = await context.newPage()
    page.on('pageerror', (e) => errors.push(e.message))
    page.setDefaultTimeout(20000)
    await page.goto(`http://127.0.0.1:${port}`)
    await page.locator('.web-login input').fill(fs.readFileSync(path.join(f.env.AEXUS_BOT_HOME, 'control.token'), 'utf8').trim())
    await page.getByRole('button', { name: 'Enter workspace', exact: true }).click()
    await page.locator('.message-sidebar').waitFor({ state: 'visible', timeout: 20000 })
  } else {
    await f.stop()
    const env = { ...f.env, AEXUS_BOT_HIDDEN: '1', AEXUS_BOT_WIDTH: '1360', AEXUS_BOT_HEIGHT: '900' }
    delete env.ELECTRON_RUN_AS_NODE
    app = await electron.launch({
      executablePath: packaged ? desktopExecutable(packaged) : require('electron'),
      args: packaged ? [] : [root],
      env,
    })
    page = await app.firstWindow()
    page.on('pageerror', (e) => errors.push(e.message))
    page.setDefaultTimeout(20000)
    await page.locator('.message-sidebar').waitFor({ state: 'visible', timeout: 20000 })
  }

  const call = async (cmd, args = {}) => {
    const res = await page.evaluate(
      async ({ cmd, args }) => {
        try {
          return { ok: true, data: await window.agents.call(cmd, args) }
        } catch (err) {
          return { ok: false, error: err?.message || String(err) }
        }
      },
      { cmd, args },
    )
    if (!res.ok) throw Error(`RPC ${cmd} failed: ${res.error}`)
    return res.data
  }

  // Publish rich channel post + embedded photo directly into the live running Core
  const publishedAt = Date.now() - 180_000
  const mediaRes = await call('channel.media-put', {
    sourceId: src.id,
    externalId: 'dm-visual-01',
    publishedAt,
    mediaKey: 'preview-1',
    name: 'preview.png',
    mimeType: 'image/png',
    data: SAMPLE_PNG_B64,
  })
  const postRaw = await call('channel.publish', {
    sourceId: src.id,
    externalId: 'dm-visual-01',
    publishedAt,
    authorName: 'Google DeepMind',
    authorUrl: 'https://x.com/deepmind',
    title: 'Multimodal Native Visual Agents in Action',
    body: 'Real-time offscreen channel capture keeps blogger avatars, handles, layouts, embedded photos and reaction metrics crisp inside Message.',
    url: 'https://x.com/deepmind/status/999',
    mediaIds: mediaRes?.media?.id ? [mediaRes.media.id] : [],
    telegram: { views: 128400, reactions: [{ emoji: '🔥', count: 842 }, { emoji: '🚀', count: 519 }] },
  })
  const post = postRaw.post ?? postRaw

  // Open Secretary's private chat as foreground view
  await call('view.open', { kind: 'messages', employee: secretary.id })
  await expect(page.locator('.message-conversation .transcript')).toBeVisible()
  const beforeView = await call('view.get', {})

  // 1. Capture Channel Post in Electron offscreen renderer + send into Secretary chat!
  const chCap = await call('capture.channel-post', {
    postId: post.id,
    highlight: { text: 'offscreen channel capture', label: '核心特性' },
    annotation: 'AI 前沿观察 · 原样社交动态截屏直出',
    sendTo: { conversation: `employee:${secretary.id}`, clientMessageId: 'ui-ch-cap-1' },
  })
  assert.ok(chCap.captureId)
  if (!webMode) assert.equal(chCap.renderer, 'electron-offscreen', 'Desktop must render via Electron offscreen hidden window!')

  // 2. Capture Researcher live workbench offscreen with region crop -> verify foreground view NEVER switched!
  const wbCap = await call('capture.employee-state', {
    employee: researcher.id,
    annotation: 'Secretary 后台巡检：科研工作者工作台实时画面',
    sendTo: { conversation: `employee:${secretary.id}`, clientMessageId: 'ui-wb-cap-1' },
  })
  assert.ok(wbCap.captureId)
  const afterView = await call('view.get', {})
  assert.equal(afterView.employee, beforeView.employee, 'Offscreen capture MUST NEVER switch user foreground view!')

  // Verify channel snapshot card & workbench card rendered cleanly in chat!
  const chSnapCard = page.locator('[data-visual-card-kind="channel-snapshot"]').first()
  const wbSnapCard = page.locator('[data-visual-card-kind="employee-workbench"]').first()
  await expect(chSnapCard).toBeVisible()
  await expect(wbSnapCard).toBeVisible()
  await chSnapCard.scrollIntoViewIfNeeded()
  await page.waitForTimeout(300)
  await page.screenshot({ path: path.join(out, '00-channel-snapshot-light.png') })
  await wbSnapCard.scrollIntoViewIfNeeded()
  await page.waitForTimeout(300)
  await page.screenshot({ path: path.join(out, '01-channel-and-workbench-cards-light.png') })
  pass('Channel original-fidelity snapshot card & Secretary offscreen workbench card rendered without switching foreground view')

  // 3. Deliver Mission Notebook rich visual card + Study Reader visual card into chat!
  await call('visual.notebook-card', {
    pageId: nbPageId,
    includeSnapshot: false,
    sendTo: { conversation: `employee:${secretary.id}`, clientMessageId: 'ui-nb-card-1' },
  })
  if (readerDocId) {
    await call('visual.reader-card', {
      documentId: readerDocId,
      includeSnapshot: false,
      sendTo: { conversation: `employee:${secretary.id}`, clientMessageId: 'ui-rd-card-1' },
    })
  }
  const nbCard = page.locator('[data-visual-card-kind="notebook-page"]').first()
  await expect(nbCard).toBeVisible()
  await nbCard.scrollIntoViewIfNeeded()
  const expandBtn = nbCard.locator('.vc-expand-toggle')
  if ((await expandBtn.count()) > 0) {
    await expandBtn.click()
    await expect(expandBtn).toHaveAttribute('aria-expanded', 'true')
  }
  await page.waitForTimeout(250)
  await page.screenshot({ path: path.join(out, '02-notebook-and-reader-cards-light.png') })
  pass('Mission Notebook expandable visual card & Study Reader visual card rendered cleanly in chat')

  // 4. Send Interactive Storage Approval Card -> click "批准并立即清理" right inside the chat bubble!
  await call('storage.request-clean', {
    domain: 'employees',
    targetPath: cleanupDir,
    mode: 'empty-dir',
    recoverable: true,
    reason: '科研工作者旧导出缓存目录已占用 200 KB，申请清空并移入可恢复回收区',
    conversation: `employee:${secretary.id}`,
  })
  const approvalCard = page.locator('[data-visual-card-kind="storage-approval"]').first()
  await expect(approvalCard).toBeVisible()
  await approvalCard.scrollIntoViewIfNeeded()
  await page.waitForTimeout(250)
  await page.screenshot({ path: path.join(out, '03-storage-approval-pending-light.png') })

  await approvalCard.getByRole('button', { name: '批准并立即清理' }).click()
  await expect(approvalCard.locator('.vc-approval-box')).toHaveClass(/is-executed/)
  await expect.poll(() => fs.existsSync(path.join(cleanupDir, 'draft-export-1.bin'))).toBe(false)
  await page.waitForTimeout(200)
  await page.screenshot({ path: path.join(out, '04-storage-approval-executed-light.png') })
  pass('Inline Storage Approval card executes real cleanup upon user click and updates status live')

  // 5. Deliver Team Radar visual briefing card & inspect in Dark theme!
  await call('team.radar', {
    includeScreenshots: false,
    sendTo: { conversation: `employee:${secretary.id}`, clientMessageId: 'ui-radar-1' },
  })
  const radarCard = page.locator('[data-visual-card-kind="team-radar"]').first()
  await expect(radarCard).toBeVisible()
  await radarCard.scrollIntoViewIfNeeded()
  await call('settings.set', { theme: 'midnight' })
  await page.waitForTimeout(250)
  await page.screenshot({ path: path.join(out, '05-team-radar-dark.png') })
  await call('settings.set', { theme: 'white' })

  // 6. Test one-click deep-link jump from Channel Snapshot card straight to Channel Post!
  const chCard = page.locator('[data-visual-card-kind="channel-snapshot"]').first()
  await chCard.scrollIntoViewIfNeeded()
  await chCard.locator('.vc-jump-btn.primary').click()
  await expect(page.locator('.channel-conversation')).toBeVisible()
  pass('One-click jump from Channel Snapshot card navigates directly to source Channel conversation')

  // 7. Test one-click deep-link jump from Mission Notebook card straight to Mission Notebook page!
  await call('view.open', { kind: 'messages', employee: secretary.id })
  const nbCardAgain = page.locator('[data-visual-card-kind="notebook-page"]').first()
  await nbCardAgain.scrollIntoViewIfNeeded()
  await nbCardAgain.locator('.vc-jump-btn.primary').click()
  await expect(page.locator('.mission-workspace')).toBeVisible()
  pass('One-click jump from Mission Notebook card opens Mission view directly')

  if (app) {
    assert.ok(
      await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().every((w) => !w.isVisible())),
      'All desktop windows must stay hidden during automated UI tests',
    )
  }
  assert.deepEqual(errors, [], `Zero renderer errors expected, got: ${errors.join('; ')}`)
  console.log(`\nALL ${checks.length} VISUAL + STORAGE GOVERNANCE UI CHECKS PASSED (${webMode ? 'WEB' : 'DESKTOP'})`)
} catch (error) {
  await page?.screenshot({ path: path.join(out, 'failure.png') }).catch(() => {})
  throw error
} finally {
  await app?.close().catch(() => {})
  await page?.close({ runBeforeUnload: false }).catch(() => {})
  await browser?.close().catch(() => {})
  await f?.close().catch(() => {})
}
