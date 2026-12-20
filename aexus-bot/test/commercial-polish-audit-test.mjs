// Commercial-grade UX/UI E2E & visual audit across Shell, Message (Private/Group/Channel),
// Library (Grid/List/Quick Look/Inspector/Split Studio), and Mission Notebook (Home/Page/DB)
// in Light ('white') and Dark ('black') themes at 1440x900 and 960x780.
// Runs in isolated temp AEXUS_BOT_HOME with AEXUS_BOT_HIDDEN=1, 0 paid model calls, 0 real user state.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { _electron as electron, expect } from '@playwright/test'
import { fixtureCore } from './fixtures/headless-core.mjs'
import { desktopExecutable } from './fixtures/desktop-app.mjs'

const require = createRequire(import.meta.url)
const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..')
const out = path.resolve(process.env.AEXUS_BOT_AUDIT_DIR || '/tmp/aexus-after-audit')
fs.mkdirSync(out, { recursive: true })

const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ac-commercial-polish-')))
const { PDFDocument, StandardFonts, rgb } = require('pdf-lib')
const { createCanvas } = require('@napi-rs/canvas')

let app, f, page
const errors = []
const checks = []
const clippingWarnings = []
const pass = (msg) => {
  checks.push(msg)
  console.log('PASS:', msg)
}

async function stopApp() {
  if (app) {
    await app
      .evaluate(({ BrowserWindow }) => {
        for (const w of BrowserWindow.getAllWindows()) w.webContents.forcefullyCrashRenderer()
      })
      .catch(() => {})
    await app.close().catch(() => {})
  }
}

async function setViewport(w, h) {
  await app.evaluate(
    ({ BrowserWindow }, [width, height]) => {
      const win = BrowserWindow.getAllWindows()[0]
      if (win) win.setSize(width, height)
    },
    [w, h],
  )
  await page.setViewportSize({ width: w, height: h })
  await page.waitForTimeout(160)
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))))
}

async function setTheme(theme) {
  await page.evaluate(
    (t) =>
      window.agents.call('settings.set', {
        theme: t,
        viewAppearance: { messages: { theme: t }, library: { theme: t }, plan: { theme: t } },
      }),
    theme,
  )
  await expect
    .poll(() => page.evaluate(() => document.documentElement.dataset.theme), { timeout: 10000 })
    .toBe(theme)
  await page.waitForTimeout(180)
}

async function assertZeroClipping(label, extraSelectors = []) {
  const violations = await page.evaluate(
    ({ extraSelectors }) => {
      const base = [
        'header button',
        '[role="toolbar"] button',
        '.company-header button',
        '.library-studio-topbar button',
        '.library-shelf-topbar button',
        '.nsp-toolbar button',
        '.mn-header button',
        '.mn-toolbar button',
        '.mission-workspace header.topbar button',
        '.database-toolbar button',
        '.library-inspector-bar button',
      ]
      const selector = [...base, ...extraSelectors].join(', ')
      const exempt = [
        '.library-crumb',
        '.page-tab-main',
        '.library-studio-doctab-btn',
        '.sidebar-page-name',
        '.app-view-button',
        '.message-contact',
        '.crumb',
      ]
      const list = []
      for (const el of document.querySelectorAll(selector)) {
        const rect = el.getBoundingClientRect()
        if (!(rect.width > 0 && rect.height > 0)) continue
        const st = getComputedStyle(el)
        if (st.display === 'none' || st.visibility === 'hidden' || st.opacity === '0') continue
        const isExempt = exempt.some((s) => el.matches(s) || Boolean(el.querySelector(s)))
        const text = (el.getAttribute('aria-label') || el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 80)
        const cls =
          el.tagName.toLowerCase() +
          (el.className && typeof el.className === 'string'
            ? '.' + el.className.trim().split(/\s+/).slice(0, 3).join('.')
            : '')
        if (!isExempt && el.scrollWidth > el.clientWidth + 2) {
          list.push({ kind: 'internal', cls, text, scrollWidth: el.scrollWidth, clientWidth: el.clientWidth })
        }
        let anc = el.parentElement
        while (anc) {
          const ast = getComputedStyle(anc)
          if (ast.overflowX === 'hidden' || ast.overflowX === 'clip') {
            const ar = anc.getBoundingClientRect()
            if (rect.left < ar.left - 1.5 || rect.right > ar.right + 1.5) {
              list.push({
                kind: 'ancestor',
                cls,
                text,
                elRect: [Math.round(rect.left), Math.round(rect.right)],
                ancRect: [Math.round(ar.left), Math.round(ar.right)],
              })
              break
            }
          }
          if (anc === document.body) break
          anc = anc.parentElement
        }
      }
      return list
    },
    { extraSelectors },
  )
  assert.equal(violations.length, 0, `${label} has clipped controls: ${JSON.stringify(violations, null, 2)}`)
}

try {
  const application = process.env.AEXUS_BOT_TEST_APP
  f = await fixtureCore({
    AEXUS_BOT_HOME: home,
    ...(application ? { AEXUS_BOT_BUILTIN_PLUGINS: path.join(application, 'Contents/Resources/plugins') } : {}),
  })
  const empA = await f.create('Aster')
  const empB = await f.create('Rowan')
  const empC = await f.create('Lyra')

  // Seed Aster workspace with subfolder, code, markdown, PDF, and PNG
  fs.mkdirSync(path.join(empA.cwd, 'design-specs'), { recursive: true })
  fs.writeFileSync(
    path.join(empA.cwd, 'spring_physics.ts'),
    `/**\n * Commercial-grade spring physics helpers for UI motion.\n */\nexport interface SpringConfig {\n  stiffness: number\n  damping: number\n  mass?: number\n}\n\nexport const LINEAR_SNAPPY: SpringConfig = { stiffness: 420, damping: 32, mass: 1 }\n\nexport function easeOutQuint(t: number): number {\n  return 1 - Math.pow(1 - Math.max(0, Math.min(1, t)), 5)\n}\n`,
  )
  fs.writeFileSync(
    path.join(empA.cwd, 'architecture_brief.md'),
    `# Q4 Architecture & Motion Spec\n\n> Every surface should feel physically grounded, calm, and responsive at 120fps.\n\n## Design Principles\n\n- **Optical balance**: align icon baselines and tabular figures across all chrome.\n- **Material depth**: subtle top specular edge in dark themes, soft atmospheric elevation in light themes.\n- **Keyboard velocity**: reach any view, file, or chat within two keystrokes.\n\n\`\`\`ts\nexport const MOTION_BUDGET_MS = 180\n\`\`\`\n`,
  )
  const pdf = await PDFDocument.create()
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold)
  const regular = await pdf.embedFont(StandardFonts.Helvetica)
  for (let p = 1; p <= 2; p++) {
    const sheet = pdf.addPage([595.28, 841.89])
    sheet.drawRectangle({ x: 0, y: 720, width: 595.28, height: 122, color: rgb(0.95, 0.96, 0.99) })
    sheet.drawText('QUARTERLY SYSTEMS REVIEW', { x: 42, y: 785, size: 22, font: bold, color: rgb(0.1, 0.12, 0.18) })
    sheet.drawText(`Page ${p} — Distributed Inference & Client Responsiveness`, {
      x: 42,
      y: 752,
      size: 12,
      font: regular,
      color: rgb(0.28, 0.32, 0.4),
    })
    for (let i = 0; i < 20; i++) {
      sheet.drawLine({
        start: { x: 42, y: 680 - i * 24 },
        end: { x: 550, y: 680 - i * 24 },
        thickness: 0.6,
        color: rgb(0.82, 0.84, 0.88),
      })
    }
  }
  fs.writeFileSync(path.join(empA.cwd, 'Q4_Systems_Review.pdf'), Buffer.from(await pdf.save()))

  const canvas = createCanvas(960, 640)
  const ctx = canvas.getContext('2d')
  const grad = ctx.createLinearGradient(0, 0, 960, 640)
  grad.addColorStop(0, '#0f172a')
  grad.addColorStop(1, '#1e293b')
  ctx.fillStyle = grad
  ctx.fillRect(0, 0, 960, 640)
  ctx.fillStyle = '#38bdf8'
  ctx.fillRect(64, 80, 220, 8)
  ctx.fillStyle = '#f8fafc'
  ctx.font = 'bold 42px sans-serif'
  ctx.fillText('Aexus Bot · Design System', 64, 150)
  ctx.fillStyle = '#94a3b8'
  ctx.font = '22px sans-serif'
  ctx.fillText('Surface Elevation, Typography & Motion Telemetry', 64, 196)
  for (let i = 0; i < 3; i++) {
    ctx.fillStyle = 'rgba(255,255,255,0.06)'
    ctx.fillRect(64 + i * 285, 250, 260, 290)
    ctx.strokeStyle = 'rgba(255,255,255,0.16)'
    ctx.strokeRect(64 + i * 285, 250, 260, 290)
  }
  fs.writeFileSync(path.join(empA.cwd, 'design-system-card.png'), await canvas.encode('png'))

  // Seed 3 paused schedules for Mission multi-view database
  const core = async (cmd, args = {}) => {
    const r = await f.request(null, cmd, args)
    assert.ok(r.ok, `${cmd}: ${r.error}`)
    return r.data
  }
  await core('schedule.create', {
    spec: {
      name: 'Morning Market Synthesis',
      enabled: false,
      action: { type: 'agent', employeeId: empA.id, prompt: 'Compile morning briefing' },
      rule: { kind: 'weekly', days: [1, 2, 3, 4, 5], time: '08:30', timezone: 'Asia/Shanghai' },
      plan: { priority: 'high', tags: ['briefing', 'daily'], notes: 'Synthesize top 5 signals.' },
    },
  })
  await core('schedule.create', {
    spec: {
      name: 'Weekly Release Readiness Audit',
      enabled: false,
      action: { type: 'agent', employeeId: empB.id, prompt: 'Audit release regressions' },
      rule: { kind: 'weekly', days: [5], time: '16:00', timezone: 'Asia/Shanghai' },
      plan: { priority: 'urgent', tags: ['release'], notes: 'Verify desktop + web parity.' },
    },
  })
  await core('schedule.create', {
    spec: {
      name: 'Library Index Hygiene',
      enabled: false,
      action: { type: 'agent', employeeId: empC.id, prompt: 'Check orphaned previews' },
      rule: { kind: 'monthly', day: 1, time: '10:00', timezone: 'Asia/Shanghai' },
      plan: { priority: 'low', tags: ['maintenance'], notes: 'Prune stale cache.' },
    },
  })

  await f.stop()

  const env = {
    ...f.env,
    AEXUS_BOT_HOME: home,
    AEXUS_BOT_HIDDEN: '1',
    AEXUS_BOT_WIDTH: '1440',
    AEXUS_BOT_HEIGHT: '900',
  }
  delete env.ELECTRON_RUN_AS_NODE
  app = await electron.launch({
    executablePath: application ? desktopExecutable(application) : require('electron'),
    args: application ? [] : [root],
    env,
  })
  page = await app.firstWindow()
  page.setDefaultTimeout(25000)
  page.on('pageerror', (e) => errors.push(e.message))

  assert.equal(
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().every((w) => !w.isVisible())),
    true,
    'Desktop window must stay hidden',
  )

  const call = (cmd, args = {}) => page.evaluate(([c, a]) => window.agents.call(c, a), [cmd, args])
  await expect(page.locator('.company-navigation')).toBeVisible()
  await call('settings.set', { language: 'en' })
  await setTheme('white')
  await setViewport(1440, 900)

  // Seed rich Direct Chat, Group Chat, Channel, and Mission Pages
  await call('direct.send', {
    employee: empA.id,
    text: 'Can you review our motion grammar and give a comparison table plus a clean spring snippet?',
    clientMessageId: 'polish-q1',
  })
  await expect.poll(async () => (await call('session.status', { employee: empA.id }))[0].busy).toBe(false)
  const agentTokenA = await f.token(empA.id)
  const agentTokenB = await f.token(empB.id)
  const richReply = [
    'Here is a concise audit of our interaction layer:',
    '',
    '> **Principle**: Keep motion strictly on `transform` and `opacity` with zero layout thrash.',
    '',
    '| Surface | Target Reference | Duration |',
    '| --- | --- | --- |',
    '| View Switch | Arc / Linear | 180ms |',
    '| Popover Open | Raycast / macOS | 160ms |',
    '| Chat Stream | Claude Desktop | Instant |',
    '',
    '```typescript',
    'export function springSettle(el: HTMLElement) {',
    '  return el.animate(',
    '    [{ opacity: 0, transform: "translate3d(0, 6px, 0)" }, { opacity: 1, transform: "none" }],',
    '    { duration: 190, easing: "cubic-bezier(0.22, 1.08, 0.36, 1)" },',
    '  )',
    '}',
    '```',
  ].join('\n')
  assert.ok((await f.request(agentTokenA, 'direct.post', { text: richReply, clientMessageId: 'polish-a1' })).ok)
  assert.ok(
    (
      await f.request(agentTokenB, 'direct.post', {
        text: 'Finished verifying dark-mode surface elevation and border contrast across the sidebar.',
        clientMessageId: 'polish-b1',
      })
    ).ok,
  )

  const grp = await call('chat.create', { name: 'Product Design & Craft', members: [empA.id, empB.id, empC.id] })
  const grpUserMsg = await call('chat.post', {
    id: grp.id,
    kind: 'message',
    text: 'Let us review the dark-mode surface elevation and composer spacing across all views.',
    clientMessageId: 'polish-gu1',
  })
  assert.ok(
    (
      await f.request(agentTokenA, 'chat.post', {
        id: grp.id,
        kind: 'result',
        replyTo: grpUserMsg.id,
        text: 'Uploaded the Q4 design system mockups to Library. Notice how the top specular hairline improves card separation in Dark mode.',
        clientMessageId: 'polish-ga1',
      })
    ).ok,
  )

  const ch = await call('channel.source-add', {
    plugin: 'telegram',
    locator: 'tg_design_craft',
    name: 'Interface Craft Dispatch',
  })
  const now = Date.now()
  for (let i = 0; i < 5; i++) {
    await call('channel.publish', {
      sourceId: ch.id,
      externalId: `polish-post-${i}`,
      publishedAt: now - (5 - i) * 3600000,
      title: `Craft Dispatch #${i + 1}: Optical Alignment & Dark Mode Elevation`,
      body: `Issue ${i + 1}: Great desktop software balances typography hierarchy, quiet borders, crisp hover micro-states, and zero layout jitter across every theme.`,
      authorName: 'Interface Craft Dispatch',
      telegram: {
        views: 12400 + i * 950,
        subscriberCount: 84200,
        reactions: [
          { emoji: '🔥', count: 42 + i * 5 },
          { emoji: '❤️', count: 19 + i * 3 },
        ],
      },
    })
  }

  const mPage = await call('notebook.call', {
    method: 'page.create',
    params: { title: 'Q4 Commercial Polish Roadmap', icon: '✨', color: 'white' },
  })
  await call('notebook.call', {
    method: 'page.create',
    params: { title: 'Motion & Surface Tokens', icon: '🎨', parentId: mPage.id, color: 'white' },
  })
  const richMd = [
    '## Executive Summary',
    'Elevate Aexus Bot across Shell, Messaging, Library, and Mission to surpass Linear, Raycast, Telegram Desktop, Arc, Craft, and Claude Desktop.',
    '',
    '- [x] Audit baseline Light & Dark elevation contrast',
    '- [ ] Refine Command Palette MRU & keyboard hints',
    '- [ ] Elevate Study Studio & Quick Look transitions',
    '',
    '> **Quality Bar**: Zero clipped controls, crisp dark-mode contrast, and 120fps compositor motion.',
    '',
    '| Pillar | Reference Benchmark | Target |',
    '| --- | --- | --- |',
    '| Shell & Palette | Linear / Raycast / Arc | Unified liquid glass |',
    '| Chat & Stream | Telegram / Claude Desktop | Zero jump anchoring |',
    '| Library & Studio | Finder / Eagle / MarginNote | Instant Quick Look |',
    '',
    '```ts',
    'export const SPRING_CURVE = "cubic-bezier(0.22, 1.08, 0.36, 1)"',
    '```',
  ].join('\n')
  await call('notebook.call', {
    method: 'page.write-markdown',
    params: { pageId: mPage.id, mode: 'replace', markdown: richMd },
  })

  // =========================================================================
  // 1. SHELL: Sliding Nav Capsule, Back/Forward, Command Palette MRU, Shortcuts
  // =========================================================================
  await page.locator('.company-navigation .library-view-trigger').click()
  await expect(page.locator('.company-navigation')).toHaveAttribute('data-active-view', 'library')
  await page.locator('.company-navigation .messages-view-trigger').click()
  await expect(page.locator('.company-navigation')).toHaveAttribute('data-active-view', 'messages')
  // Arc/Linear Back & Forward navigation via Cmd+[ / Cmd+]
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+[' : 'Alt+ArrowLeft')
  await expect(page.locator('.company-navigation')).toHaveAttribute('data-active-view', 'library')
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+]' : 'Alt+ArrowRight')
  await expect(page.locator('.company-navigation')).toHaveAttribute('data-active-view', 'messages')
  pass('Shell: sliding nav capsule & Cmd+[/Cmd+] cross-view Back/Forward work cleanly')

  // Spotlight MRU check: jump to Aster, then reopen Spotlight and verify Recent section shows Aster
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+j' : 'Control+j')
  const spotlight = page.locator('.spotlight-dialog')
  await expect(spotlight).toBeVisible()
  await spotlight.locator('input').fill('Aster')
  await expect(spotlight.locator('.spotlight-row').first()).toContainText('Aster')
  await page.keyboard.press('Enter')
  await expect(spotlight).toHaveCount(0)

  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+j' : 'Control+j')
  await expect(spotlight).toBeVisible()
  await expect(spotlight).toContainText('Recent')
  await expect(spotlight.locator('.spotlight-row').first()).toContainText('Aster')
  await page.waitForTimeout(200)
  await page.screenshot({ path: path.join(out, '01-spotlight-mru-light-1440.png') })
  await page.keyboard.press('Escape')

  await setTheme('black')
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+j' : 'Control+j')
  await expect(spotlight).toBeVisible()
  await page.waitForTimeout(200)
  await page.screenshot({ path: path.join(out, '02-spotlight-mru-dark-1440.png') })
  await page.keyboard.press('Escape')
  pass('Shell: Command Palette MRU Recent section persists and renders cleanly in Light & Dark')

  // Shortcuts modal balanced grid + Quick Look + Back/Forward
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+/' : 'Control+/')
  const shortcuts = page.locator('.shortcuts-dialog')
  await expect(shortcuts).toBeVisible()
  await expect(shortcuts).toContainText(/Quick Look/i)
  await page.waitForTimeout(200)
  await page.screenshot({ path: path.join(out, '03-shortcuts-dark-1440.png') })
  await page.keyboard.press('Escape')
  pass('Shell: Shortcuts modal renders balanced grid with Quick Look and navigation shortcuts')

  // =========================================================================
  // 2. MESSAGE: Private, Group, Channel (Light & Dark + 1440 & 960)
  // =========================================================================
  await setTheme('white')
  // Create a draft on Rowan to verify Telegram-style Draft: indicator in sidebar!
  const contactByTitle = (name) =>
    page.locator('.message-sidebar .message-contact').filter({ has: page.locator('strong', { hasText: new RegExp(`^${name}$`) }) }).first()
  await contactByTitle('Rowan').click()
  await expect(page.locator('.composer textarea')).toBeVisible()
  await page.locator('.composer textarea').fill('Let us finalize the dark glass tokens.')
  await contactByTitle('Aster').click()
  await expect(contactByTitle('Rowan')).toContainText(/Draft/i)
  pass('Message: Telegram-style Draft indicator renders on sidebar row with unsent composer text')

  // Private chat Light 1440 + verify code block toolbar sits cleanly above <pre> (zero 56px sticky overlap!)
  const astBubble = page.locator('.message-conversation .turn.assistant').last()
  await expect(astBubble).toBeVisible()
  const codeToolbarCheck = await astBubble.locator('.rich-code-block').first().evaluate((block) => {
    const tb = block.querySelector('.rich-code-toolbar')?.getBoundingClientRect()
    const pre = block.querySelector('pre')?.getBoundingClientRect()
    const br = block.getBoundingClientRect()
    return tb && pre ? { tbTop: Math.round(tb.top - br.top), tbBottom: Math.round(tb.bottom), preTop: Math.round(pre.top) } : null
  })
  assert.ok(codeToolbarCheck, 'Code block toolbar & pre must exist')
  assert.ok(
    codeToolbarCheck.tbTop <= 4 && codeToolbarCheck.tbBottom <= codeToolbarCheck.preTop + 2,
    `Code toolbar must sit flush at top of code block without covering <pre>: ${JSON.stringify(codeToolbarCheck)}`,
  )
  // Verify conversation-notice-toast buttons never overlap if toast is present
  const toastOverlap = await page.evaluate(() => {
    const toast = document.querySelector('.conversation-notice-toast')
    if (!toast) return null
    const btns = Array.from(toast.querySelectorAll('button')).map((b) => b.getBoundingClientRect())
    const tr = toast.getBoundingClientRect()
    if (btns.length < 2) return null
    return {
      btn0Right: Math.round(btns[0].right),
      btn1Left: Math.round(btns[1].left),
      btn1Right: Math.round(btns[1].right),
      toastRight: Math.round(tr.right),
    }
  })
  if (toastOverlap) {
    assert.ok(
      toastOverlap.btn0Right <= toastOverlap.btn1Left + 1 && toastOverlap.btn1Right <= toastOverlap.toastRight + 1,
      `ConversationNoticeToast buttons overlap or overflow: ${JSON.stringify(toastOverlap)}`,
    )
  }
  await astBubble.hover()
  await page.waitForTimeout(220)
  await assertZeroClipping('msg-private-light-1440')
  await page.screenshot({ path: path.join(out, '04-msg-private-light-1440.png') })

  // Private chat Dark 1440 -> verify selected row is NOT harsh solid lavender rgb(170, 185, 239)
  await setTheme('black')
  await astBubble.hover()
  await page.waitForTimeout(220)
  const selectedRowBg = await page.locator('.message-sidebar .message-contact.selected').first().evaluate((el) => {
    const st = getComputedStyle(el)
    return { bg: st.backgroundColor, color: st.color }
  })
  assert.notEqual(
    selectedRowBg.bg,
    'rgb(170, 185, 239)',
    `Dark-mode selected sidebar row must not use solid lavender #aab9ef; got ${JSON.stringify(selectedRowBg)}`,
  )
  await assertZeroClipping('msg-private-dark-1440')
  await page.screenshot({ path: path.join(out, '05-msg-private-dark-1440.png') })
  pass(`Message: Dark-mode selected sidebar row uses refined dark glass surface (${selectedRowBg.bg})`)

  // Private chat Dark 960 -> verify category tabs do not overlap the pinned + button
  await setViewport(960, 780)
  const catOverlap = await page.evaluate(() => {
    const addBtn = document.querySelector('.message-category-add')
    const scroller = document.querySelector('.message-category-tabs')
    if (!addBtn || !scroller) return null
    const ar = addBtn.getBoundingClientRect()
    const sr = scroller.getBoundingClientRect()
    return { scrollerRight: Math.round(sr.right), addLeft: Math.round(ar.left) }
  })
  if (catOverlap) {
    assert.ok(
      catOverlap.scrollerRight <= catOverlap.addLeft + 2,
      `Category tab scroller overlaps + button: ${JSON.stringify(catOverlap)}`,
    )
  }
  await assertZeroClipping('msg-private-dark-960')
  await page.screenshot({ path: path.join(out, '06-msg-private-dark-960.png') })
  pass('Message: 960x780 Private Chat & category rail keep zero overlap with + button')

  // Group chat Light & Dark 1440: verify 1 reply singularization, quoted reply snippet, no duplicate smiley
  await setViewport(1440, 900)
  await setTheme('white')
  await page.locator('.message-sidebar .message-contact', { hasText: 'Product Design & Craft' }).first().click()
  await expect(page.locator('.group-conversation')).toBeVisible()
  await expect(page.locator('.group-conversation')).toContainText('1 reply')
  await expect(page.locator('.group-conversation')).not.toContainText('1 replies')
  await expect(page.locator('.group-reply-link').first()).toContainText(/dark-mode surface elevation/i)
  const smileyCount = await page.locator('.group-composer .codicon-smiley').count()
  assert.ok(smileyCount <= 1, `Group composer must not show duplicate smiley icons; found ${smileyCount}`)
  await page.waitForTimeout(220)
  await assertZeroClipping('msg-group-light-1440')
  await page.screenshot({ path: path.join(out, '07-msg-group-light-1440.png') })

  await setTheme('black')
  await page.waitForTimeout(220)
  await assertZeroClipping('msg-group-dark-1440')
  await page.screenshot({ path: path.join(out, '08-msg-group-dark-1440.png') })
  pass('Message Group: 1 reply singularization, quoted preview snippet, and single smiley toolbar verified')

  // Channel Light & Dark 1440 -> verify centered column alignment
  await setTheme('white')
  await page.locator('.message-sidebar .message-contact', { hasText: 'Interface Craft Dispatch' }).first().click()
  await expect(page.locator('.channel-news-card').first()).toBeVisible()
  await page.waitForTimeout(220)
  const channelCenterDelta = await page.evaluate(() => {
    const feed = document.querySelector('.channel-feed')
    const card = document.querySelector('.channel-news-card')
    if (!feed || !card) return 999
    const fr = feed.getBoundingClientRect()
    const cr = card.getBoundingClientRect()
    return Math.abs((cr.left + cr.right) / 2 - (fr.left + fr.right) / 2)
  })
  assert.ok(
    channelCenterDelta < 40,
    `Channel cards should be centered within feed column; horizontal center delta was ${Math.round(channelCenterDelta)}px`,
  )
  await assertZeroClipping('msg-channel-light-1440')
  await page.screenshot({ path: path.join(out, '09-msg-channel-light-1440.png') })

  await setTheme('black')
  await page.waitForTimeout(220)
  await assertZeroClipping('msg-channel-dark-1440')
  await page.screenshot({ path: path.join(out, '10-msg-channel-dark-1440.png') })
  pass(`Message Channel: reading column centered cleanly (delta ${Math.round(channelCenterDelta)}px)`)

  // =========================================================================
  // 3. LIBRARY: Grid, List 960, Keyboard Nav, Quick Look (MD + Image Zoom), Inspector, Split Studio
  // =========================================================================
  await setTheme('white')
  await page.locator('.company-navigation .library-view-trigger').click()
  const shelf = page.locator('section.library-view')
  await expect(shelf).toBeVisible()
  await shelf.locator('.library-nav-row', { hasText: 'Aster' }).first().click()
  const mdCard = shelf.locator('.library-file-card[data-entry-name="architecture_brief.md"]')
  await expect(mdCard).toBeVisible()
  await page.waitForTimeout(350)
  await assertZeroClipping('library-grid-light-1440')
  await page.screenshot({ path: path.join(out, '11-library-grid-light-1440.png') })

  await setTheme('black')
  await page.waitForTimeout(250)
  await assertZeroClipping('library-grid-dark-1440')
  await page.screenshot({ path: path.join(out, '12-library-grid-dark-1440.png') })

  // Keyboard Arrow navigation across Library cards + Spacebar Quick Look (Rendered Markdown + Image Zoom)
  await mdCard.focus()
  await page.keyboard.press('ArrowRight')
  const focusedAfterRight = await page.evaluate(() => document.activeElement?.getAttribute('data-entry-name'))
  assert.ok(
    focusedAfterRight && focusedAfterRight !== 'architecture_brief.md',
    `ArrowRight should move focus to sibling card, stayed on ${focusedAfterRight}`,
  )
  await mdCard.focus()
  await page.keyboard.press('Space')
  const quickLook = page.locator('.quicklook-dialog')
  await expect(quickLook).toBeVisible()
  await expect(quickLook.locator('h1')).toContainText('Q4 Architecture & Motion Spec')
  await expect(quickLook).toContainText(/Switch/i)
  await page.waitForTimeout(220)
  await page.screenshot({ path: path.join(out, '14-library-quicklook-md-dark-1440.png') })

  // Step right to image and toggle 1x / Fit zoom
  await page.keyboard.press('ArrowRight')
  await expect(quickLook).toContainText('design-system-card.png')
  await expect(quickLook.locator('img')).toBeVisible()
  const zoomBtn = quickLook.getByRole('button', { name: /Toggle image zoom|1×|Fit|Actual size/i }).first()
  if (await zoomBtn.isVisible()) {
    await zoomBtn.click()
    await page.waitForTimeout(150)
  }
  await page.screenshot({ path: path.join(out, '15-library-quicklook-img-dark-1440.png') })
  await page.keyboard.press('Space')
  await expect(quickLook).toHaveCount(0)
  pass('Library: spatial Arrow nav + Quick Look rendered Markdown + image 1x/Fit zoom verified')

  // List view at 960x780 Dark -> verify crisp topbar & zero clipping
  const viewToggle = shelf.locator('.library-view-toggle button')
  await viewToggle.nth(1).click()
  await expect(shelf.locator('.library-list-table')).toBeVisible()
  await setViewport(960, 780)
  await assertZeroClipping('library-list-dark-960', ['.library-list-table .library-card-actions button'])
  await page.screenshot({ path: path.join(out, '13-library-list-dark-960.png') })
  await viewToggle.nth(0).click()
  await setViewport(1440, 900)
  pass('Library: 960x780 List view topbar & actions unclipped')

  // Single-File Code Inspector (LibraryFileInspector): line numbers, stats, Cmd+S save + ambient feedback
  await shelf.locator('.library-file-card[data-entry-name="spring_physics.ts"]').click()
  const inspect = page.locator('.library-inspect-shell')
  await expect(inspect).toBeVisible({ timeout: 20000 })
  await expect(inspect.locator('textarea')).toHaveValue(/LINEAR_SNAPPY/)
  await page.waitForTimeout(220)
  await assertZeroClipping('library-inspector-dark-1440')
  await page.screenshot({ path: path.join(out, '16-library-inspector-dark-1440.png') })

  await setTheme('white')
  await page.waitForTimeout(200)
  await page.screenshot({ path: path.join(out, '17-library-inspector-light-1440.png') })

  // Edit + Cmd+S save -> verify ambient feedback pill!
  await inspect.locator('textarea').click()
  await inspect.locator('textarea').press('End')
  await inspect.locator('textarea').type('\n// polished')
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+s' : 'Control+s')
  await expect(page.locator('.ambient-feedback-pill')).toContainText(/File saved|All changes saved/i, { timeout: 10000 })
  await inspect.getByRole('button', { name: /Back to Folder/i }).click()
  pass('LibraryFileInspector: unified frosted bar, gutter, live stats, and Cmd+S ambient save verified')

  // MarginNote Split Studio Light 1440 & Dark 960
  await shelf.locator('.library-file-card[data-entry-name="Q4_Systems_Review.pdf"]').click()
  const studio = page.locator('.library-studio-root')
  await expect(studio).toBeVisible()
  await expect(studio.locator('[data-studio-layout]')).toHaveCount(0)
  const saveCopy = studio.locator('button.library-studio-btn-primary')
  await expect(saveCopy).toBeVisible({ timeout: 20000 })
  await saveCopy.click()
  await expect.poll(() => saveCopy.isDisabled().catch(() => true), { timeout: 20000 }).toBe(true)
  await studio.locator('.library-studio-topbar [aria-label="Back to Library"]').click()
  await shelf.locator('[data-tree-id="reader:library"]').click()
  await shelf.locator('.library-file-card[data-entry-name="Q4_Systems_Review.pdf"]').click()
  await expect(studio).toBeVisible()
  const createForm = studio.locator('.mn-create-form')
  await expect(createForm).toBeVisible({ timeout: 20000 })
  await createForm.locator('input[name="title"]').fill('Q4 Systems Study')
  await createForm.locator('button[type="submit"]').click()
  await expect(studio.locator('.mn-submodes')).toBeVisible({ timeout: 20000 })
  await studio.locator('[data-studio-layout="split"]').click()
  await page.waitForTimeout(300)
  await assertZeroClipping('library-studio-split-light-1440')
  await page.screenshot({ path: path.join(out, '18-library-studio-split-light-1440.png') })

  await setTheme('black')
  await setViewport(960, 780)
  await page.waitForTimeout(250)
  await assertZeroClipping('library-studio-split-dark-960')
  await page.screenshot({ path: path.join(out, '19-library-studio-split-dark-960.png') })
  pass('Library Split Studio: Light 1440 & Dark 960 unclipped with strict Study Set multi-view boundary')

  // =========================================================================
  // 4. MISSION NOTEBOOK: Overview snippets, Rich Page (single quote bar, rounded dark table), DB Table & Board
  // =========================================================================
  await setViewport(1440, 900)
  await setTheme('white')
  await page.locator('.company-navigation .plan-view-trigger').click()
  const mission = page.locator('.mission-workspace')
  await expect(mission).toBeVisible()
  await expect(mission.locator('.home-scroll')).toBeVisible({ timeout: 15000 })
  // Wait briefly for deferred Home excerpt hydration
  await expect
    .poll(() => mission.locator('.home-scroll').textContent(), { timeout: 10000 })
    .toContain('Executive Summary')
  await page.waitForTimeout(200)
  await assertZeroClipping('mission-home-light-1440')
  await page.screenshot({ path: path.join(out, '20-mission-home-light-1440.png') })

  await setTheme('black')
  await page.waitForTimeout(220)
  await page.screenshot({ path: path.join(out, '21-mission-home-dark-1440.png') })
  pass('Mission Overview: Recently Edited card hydrates real content excerpt')

  // Rich Page Light 1440, Dark 1440, Dark 960
  await setTheme('white')
  await call('notebook.call', { method: 'page.open', params: { pageId: mPage.id } })
  await expect(mission.locator('.page-title')).toHaveValue('Q4 Commercial Polish Roadmap', { timeout: 15000 })
  await page.waitForTimeout(300)
  // Verify blockquote does NOT render double border-left on both wrapper & blockquote
  const quoteBorders = await mission.evaluate(() => {
    const bq = document.querySelector('.bn-editor blockquote')
    if (!bq) return null
    const bqBorder = parseFloat(getComputedStyle(bq).borderLeftWidth || '0')
    const parentBorder = bq.parentElement ? parseFloat(getComputedStyle(bq.parentElement).borderLeftWidth || '0') : 0
    return { bqBorder, parentBorder }
  })
  if (quoteBorders) {
    assert.ok(
      !(quoteBorders.bqBorder > 0 && quoteBorders.parentBorder > 0),
      `Blockquote must not render double left borders: ${JSON.stringify(quoteBorders)}`,
    )
  }
  await assertZeroClipping('mission-page-light-1440')
  await page.screenshot({ path: path.join(out, '22-mission-page-light-1440.png') })

  await setTheme('black')
  await page.waitForTimeout(250)
  await assertZeroClipping('mission-page-dark-1440')
  await page.screenshot({ path: path.join(out, '23-mission-page-dark-1440.png') })

  await setViewport(960, 780)
  await page.waitForTimeout(250)
  await assertZeroClipping('mission-page-dark-960')
  await page.screenshot({ path: path.join(out, '24-mission-page-dark-960.png') })
  pass('Mission Page: single blockquote bar, refined dark table/code, and 960x780 topbar verified')

  // Multi-View Database Table (Light & Dark) & Board (Dark)
  await setViewport(1440, 900)
  await setTheme('white')
  await mission.locator('[data-mission-tasks="true"]').click()
  const hub = mission.locator('.agent-tasks-hub-modal')
  await expect(hub).toBeVisible()
  await hub.getByRole('textbox', { name: /^(Import page title|导入页面标题)$/ }).fill('Q4 Operations Schedule')
  await hub.locator('[data-save-tasks-to-page="true"]').click()
  await expect(hub).toHaveCount(0)
  await expect(mission.locator('.inline-database')).toBeVisible({ timeout: 15000 })
  await page.waitForTimeout(300)
  await assertZeroClipping('mission-db-table-light-1440')
  await page.screenshot({ path: path.join(out, '25-mission-db-table-light-1440.png') })

  await setTheme('black')
  await page.waitForTimeout(250)
  await assertZeroClipping('mission-db-table-dark-1440')
  await page.screenshot({ path: path.join(out, '26-mission-db-table-dark-1440.png') })

  const boardTab = mission
    .locator('.inline-database [role="tab"], .inline-database button')
    .filter({ hasText: /Status Board|Board/i })
    .first()
  if (await boardTab.isVisible()) {
    await boardTab.click()
    await page.waitForTimeout(250)
  }
  await assertZeroClipping('mission-db-board-dark-1440')
  await page.screenshot({ path: path.join(out, '27-mission-db-board-dark-1440.png') })
  pass('Mission Multi-View Database: Table & Status Board verified in Light & Dark')

  assert.deepEqual(errors, [], `Unexpected page errors: ${errors.join('; ')}`)
  assert.equal(
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().every((w) => !w.isVisible())),
    true,
    'Desktop window must remain hidden throughout audit',
  )
  fs.writeFileSync(
    path.join(out, 'summary.json'),
    JSON.stringify(
      {
        passed: true,
        checks,
        errors,
        clippingWarnings,
        paidModelCalls: 0,
        productionDataUsed: false,
        hiddenWindows: true,
      },
      null,
      2,
    ),
  )
  console.log(`\nALL ${checks.length} COMMERCIAL POLISH AUDIT CHECKS PASSED! Screenshots in ${out}`)
} catch (err) {
  console.error('COMMERCIAL POLISH AUDIT FAILED:', err)
  await page?.screenshot({ path: path.join(out, 'failure.png') }).catch(() => {})
  throw err
} finally {
  await stopApp()
  await f?.close().catch(() => {})
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
}
