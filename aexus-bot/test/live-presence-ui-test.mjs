// Real-animation E2E & visual verification for Live Presence in Private & Group chats.
// Uses deterministic initialization-codex.cjs fixture: 0 paid model calls, isolated temp state, hidden window.
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { _electron as electron, chromium, expect } from '@playwright/test'
import { desktopExecutable } from './fixtures/desktop-app.mjs'
import { fixtureCore } from './fixtures/headless-core.mjs'

const root = path.resolve(import.meta.dirname, '..')
const require = createRequire(import.meta.url)
const webMode = process.argv.includes('--web')
const out = path.resolve(
  process.env.AEXUS_BOT_TEST_ARTIFACTS ||
    path.join(root, 'test-output', webMode ? 'live-presence-web' : 'live-presence-desktop')
)
fs.mkdirSync(out, { recursive: true })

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

  // Create 4 realistic deterministic employees with distinct active avatars
  const listed = await f.cli('avatar', 'list')
  const rawList = Array.isArray(listed) ? listed : listed?.items ?? listed?.avatars ?? []
  const activeAvatars = rawList.filter((a) => !a.archived).map((a) => a.id)
  const pickAvatar = (preferred, idx) =>
    activeAvatars.includes(preferred) ? preferred : activeAvatars[idx % Math.max(1, activeAvatars.length)]
  const specs = [
    ['Secretary', 'secretary', pickAvatar('fate-gilgamesh-chibi', 0)],
    ['科研工作者', 'employee', pickAvatar('fate-saber-chibi', 1)],
    ['新闻观察员', 'employee', pickAvatar('fate-rin-chibi', 2)],
    ['独立助手', 'employee', pickAvatar('fate-archer-chibi', 3)],
  ]
  const employees = []
  for (const [title, role, avatar] of specs) {
    const emp = await f.create(title, role)
    if (avatar) await f.cli('card', 'update', emp.id, '--avatar', avatar)
    employees.push(emp)
  }
  const [sec, sci, news, solo] = employees

  // Seed one completed private exchange so we can verify 0px scroll shift & 0px overlap
  await f.cli('direct', 'send', '--employee', sec.id, '--text', '先帮我确认一下今天的项目进度，谢谢！', '--client-message-id', 'lp-priv-seed-1')
  await f.until(async () => !(await f.status(sec.id)).busy, 'seed private idle')

  // Create two groups for multi-member & isolation checks
  const groupRes = await f.request(null, 'chat.create', { name: '产品研发讨论群', members: [sec.id, sci.id, news.id] })
  assert.ok(groupRes.ok, groupRes.error)
  const group = groupRes.data
  const otherRes = await f.request(null, 'chat.create', { name: '其他频道群', members: [sec.id] })
  assert.ok(otherRes.ok, otherRes.error)
  const otherGroup = otherRes.data

  await f.cli('settings', 'set', '--theme', 'white', '--language', 'zh-CN')

  if (webMode) {
    browser = await chromium.launch({
      headless: true,
      ...(process.platform === 'darwin' ? { channel: 'chrome' } : {}),
    })
    const context = await browser.newContext({
      viewport: { width: 1360, height: 880 },
      reducedMotion: 'no-preference',
    })
    page = await context.newPage()
    page.on('pageerror', (e) => errors.push(e.message))
    page.setDefaultTimeout(20000)
    await page.goto(`http://127.0.0.1:${port}`)
    await page.locator('.web-login input').fill(fs.readFileSync(path.join(f.env.AEXUS_BOT_HOME, 'control.token'), 'utf8').trim())
    await page.getByRole('button', { name: 'Enter workspace', exact: true }).click()
    await page.locator('.message-sidebar').waitFor({ state: 'visible', timeout: 20000 })
  } else {
    await f.stop()
    const env = {
      ...f.env,
      AEXUS_BOT_HIDDEN: '1',
      AEXUS_BOT_WIDTH: '1360',
      AEXUS_BOT_HEIGHT: '880',
    }
    delete env.ELECTRON_RUN_AS_NODE
    app = await electron.launch({
      executablePath: packaged ? desktopExecutable(packaged) : require('electron'),
      args: packaged ? [] : [root],
      env,
    })
    page = await app.firstWindow()
    page.on('pageerror', (e) => errors.push(e.message))
    page.setDefaultTimeout(20000)
    await page.emulateMedia({ reducedMotion: 'no-preference' })
    await page.locator('.message-sidebar').waitFor({ state: 'visible', timeout: 20000 })
  }

  const call = (cmd, args = {}) => page.evaluate(({ cmd, args }) => window.agents.call(cmd, args), { cmd, args })
  const status = async (id) => (await call('session.status', { employee: id }))[0]
  const control = f.control

  await expect(page.locator('.message-heading-title')).toHaveText('Bots')

  // =========================================================================
  // PART 1: PRIVATE CHAT — BEFORE EVER VISITING ANY GROUP OR CHANNEL!
  // Directly proves the blank-bubble bug (lazy CSS) can never happen again.
  // =========================================================================
  await call('view.open', { kind: 'messages', employee: sec.id })
  await expect(page.locator('.message-conversation .transcript')).toBeVisible()
  await expect(page.locator('.message-conversation .transcript [data-chat-item]').first()).toBeVisible()
  await page.waitForTimeout(250)

  // Hold Secretary's next turn so it remains actively thinking
  fs.writeFileSync(path.join(control, sec.id + '.hold-user'), '')
  await call('direct.send', {
    employee: sec.id,
    text: '再帮我深度整理一下本季度的关键目标与风险点。',
    clientMessageId: 'lp-priv-hold-2',
  })
  await expect.poll(async () => (await status(sec.id)).busy).toBe(true)

  // Verify ZERO fake bubble inside .transcript!
  await expect(page.locator('.message-conversation .transcript .private-working')).toHaveCount(0)
  await expect(page.locator('.message-conversation .transcript .group-typing-row')).toHaveCount(0)

  // Verify floating Liquid-Glass capsule is mounted cleanly inside .composer-floating-rail & settles at full opacity!
  const privatePill = page.locator('.message-conversation .composer .composer-floating-rail .private-working .live-presence-pill')
  await expect(privatePill).toBeVisible()
  await expect(privatePill).toContainText('Secretary')
  await expect
    .poll(() => page.locator('.private-working').evaluate((el) => parseFloat(getComputedStyle(el).opacity)), {
      timeout: 3000,
    })
    .toBeGreaterThan(0.95)

  // Verify all 3 dots are VISIBLE and styled BEFORE visiting any Group/Channel!
  const privateDots = page.locator('.private-working .group-typing-dots > i')
  await expect(privateDots).toHaveCount(3)
  const motionLive = await page.locator('.private-working').evaluate((el) => el.dataset.animate === 'true')
  const dotMetrics = await privateDots.evaluateAll((nodes) =>
    nodes.map((el) => {
      const cs = getComputedStyle(el)
      const r = el.getBoundingClientRect()
      return {
        w: r.width,
        h: r.height,
        animationName: cs.animationName,
        animationDelay: cs.animationDelay,
      }
    })
  )
  for (const d of dotMetrics) {
    assert.ok(d.w >= 3.2 && d.h >= 3.2, `Private dot must be visible, got ${d.w}x${d.h}`)
  }
  if (motionLive) {
    assert.deepEqual(
      dotMetrics.map((d) => d.animationDelay),
      ['0s', '0.16s', '0.32s']
    )
    for (const d of dotMetrics) {
      assert.equal(d.animationName, 'group-typing-dot', 'Private dots must be animated even before visiting a group')
    }
    await expect(page.locator('.private-working .live-presence-avatar .message-list-avatar')).toHaveAttribute(
      'data-avatar-playing',
      'true'
    )
  } else {
    // Hidden desktop window intentionally saves background CPU via html[data-window-hidden="true"];
    // still confirm the always-loaded @keyframes group-typing-dot exists BEFORE ever visiting a group!
    const hasKeyframes = await page.evaluate(() => {
      for (const sheet of document.styleSheets) {
        try {
          for (const rule of sheet.cssRules) {
            if (rule.type === CSSRule.KEYFRAMES_RULE && rule.name === 'group-typing-dot') return true
          }
        } catch {}
      }
      return false
    })
    assert.equal(hasKeyframes, true, 'group-typing-dot keyframes must be loaded eagerly before visiting any group')
  }

  // Verify ZERO overlap between the floating capsule, the last message bubble, and the composer box!
  await page.waitForTimeout(300)
  const privGeo = await page.evaluate(() => {
    const pill = document.querySelector('.private-working .live-presence-pill').getBoundingClientRect()
    const box = document.querySelector('.message-conversation .composer-box').getBoundingClientRect()
    const items = [...document.querySelectorAll('.message-conversation .transcript [data-chat-item]')]
    const last = items[items.length - 1]?.getBoundingClientRect()
    return {
      pillTop: pill.top,
      pillBottom: pill.bottom,
      pillHeight: pill.height,
      boxTop: box.top,
      lastBottom: last?.bottom ?? 0,
    }
  })
  assert.ok(privGeo.pillBottom <= privGeo.boxTop + 1, `Pill (${privGeo.pillBottom}) must sit above composer box (${privGeo.boxTop})`)
  assert.ok(
    privGeo.lastBottom <= privGeo.pillTop + 2,
    `Last message (${privGeo.lastBottom}) must not be covered by presence pill (${privGeo.pillTop})`
  )

  // Screenshot 1: Private chat thinking — Light theme (zh-CN)
  await page.screenshot({ path: path.join(out, 'private-thinking-light.png') })

  // Click capsule to open Frosted Live Activity Popover
  await privatePill.click()
  const popover = page.locator('.live-presence-popover')
  await expect(popover).toBeVisible()
  await expect(popover).toContainText('当前工作动态')
  await expect(popover).toContainText('Secretary')
  await expect(popover).toContainText('打开工作台')
  await page.waitForTimeout(220)
  const popoverGeo = await popover.evaluate((el) => {
    const titleStrong = el.querySelector('.live-presence-popover-title > strong')?.getBoundingClientRect()
    const phaseTag = el.querySelector('.live-presence-phase')?.getBoundingClientRect()
    const meta = el.querySelector('.live-presence-popover-meta')?.getBoundingClientRect()
    const actions = el.querySelector('.live-presence-popover-actions')?.getBoundingClientRect()
    const avatarWrap = el.querySelector('.live-presence-popover-avatar')
    const cs = avatarWrap ? getComputedStyle(avatarWrap) : null
    const overlaps = (a, b) =>
      Boolean(
        a &&
          b &&
          Math.min(a.right, b.right) - Math.max(a.left, b.left) > 1 &&
          Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 1
      )
    return {
      titleWidth: titleStrong?.width ?? 0,
      phaseWidth: phaseTag?.width ?? 0,
      metaBottom: meta?.bottom ?? 0,
      actionsTop: actions?.top ?? Infinity,
      phaseOverlapsActions: overlaps(phaseTag, actions),
      metaOverlapsActions: overlaps(meta, actions),
      avatarBg: cs?.backgroundColor ?? '',
      avatarShadow: cs?.boxShadow ?? '',
    }
  })
  assert.ok(popoverGeo.titleWidth >= 40, `Employee title must never collapse to 0px, got ${popoverGeo.titleWidth}`)
  assert.ok(popoverGeo.phaseWidth >= 28, `Phase badge must remain readable, got ${popoverGeo.phaseWidth}`)
  assert.equal(popoverGeo.phaseOverlapsActions, false, 'Phase badge must never be covered by action buttons')
  assert.equal(popoverGeo.metaOverlapsActions, false, 'Meta copy must never overlap action buttons')
  assert.ok(popoverGeo.metaBottom <= popoverGeo.actionsTop + 1, 'Actions row must sit cleanly below meta row')
  assert.equal(popoverGeo.avatarBg, 'rgba(0, 0, 0, 0)', 'Popover avatar wrapper must have transparent background')
  assert.equal(popoverGeo.avatarShadow, 'none', 'Popover avatar wrapper must have no white ring shadow')
  await page.screenshot({ path: path.join(out, 'private-popover-light.png') })

  // Switch to Dark theme & capture Private thinking + popover
  await call('settings.set', { theme: 'midnight' })
  await page.waitForTimeout(220)
  await page.screenshot({ path: path.join(out, 'private-popover-dark.png') })
  await page.keyboard.press('Escape')
  await expect(popover).toHaveCount(0)
  await page.screenshot({ path: path.join(out, 'private-thinking-dark.png') })
  await call('settings.set', { theme: 'white' })

  // Release Secretary -> pill disappears cleanly
  fs.unlinkSync(path.join(control, sec.id + '.hold-user'))
  await expect.poll(async () => (await status(sec.id)).busy).toBe(false)
  await expect(page.locator('.private-working')).toHaveCount(0)
  pass('Private Chat: floating Liquid-Glass Live Presence capsule renders with 3 live dots before visiting any group, 0px overlap, interactive popover, and clean exit')

  // =========================================================================
  // PART 2: GROUP CHAT — 3 MEMBERS SIMULTANEOUSLY THINKING!
  // =========================================================================
  // Hold solo on unrelated private work (must NOT appear in group presence!)
  fs.writeFileSync(path.join(control, solo.id + '.hold-user'), '')
  await call('direct.send', { employee: solo.id, text: '独立后台任务', clientMessageId: 'lp-solo-bg' })
  await expect.poll(async () => (await status(solo.id)).busy).toBe(true)

  // Hold all 3 group members during ack & user turn
  for (const emp of [sec, sci, news]) {
    fs.writeFileSync(path.join(control, emp.id + '.hold-user'), '')
    fs.writeFileSync(path.join(control, emp.id + '.hold-ack'), '')
  }

  await call('view.open', { kind: 'messages', chatId: group.id })
  await expect(page.locator('.group-transcript')).toBeVisible()
  await expect(page.locator('.group-thinking-members')).toHaveCount(0)

  // Send a group message mentioning all 3 members
  await call('chat.send', {
    id: group.id,
    text: '大家一起评估一下新的多智能体群聊状态方案，重点看美观度与信息密度！',
    mentions: [sec.id, sci.id, news.id],
    clientMessageId: 'lp-group-all-3',
  })

  // Wait for acknowledging phase on all 3
  for (const emp of [sec, sci, news]) {
    await expect.poll(async () => {
      const s = await status(emp.id)
      return s.acknowledging || s.busy
    }).toBe(true)
  }

  // Verify ZERO speech-bubble rows inside .group-transcript!
  await expect(page.locator('.group-transcript .group-typing-row')).toHaveCount(0)
  await expect(page.locator('.group-transcript .group-thinking-members')).toHaveCount(0)

  // Verify ONE single unified floating capsule inside .group-composer .composer-floating-rail!
  const groupWrap = page.locator('.group-composer .composer-floating-rail .group-thinking-members.live-presence-wrap')
  await expect(groupWrap).toHaveCount(1)
  await expect(groupWrap.locator('.live-presence-avatar[data-typing-employee]')).toHaveCount(3)
  await expect(page.locator(`[data-typing-employee="${solo.id}"]`)).toHaveCount(0)
  pass('Group Chat (ack phase): 3 waking members merge into 1 single floating capsule with 0 bubbles injected into transcript')

  // Release ack holds so all 3 transition to active thinking/working
  for (const emp of [sec, sci, news]) {
    fs.unlinkSync(path.join(control, emp.id + '.hold-ack'))
  }
  for (const emp of [sec, sci, news]) {
    await expect.poll(async () => {
      const s = await status(emp.id)
      return s.busy && s.currentTask?.chat?.groupId === group.id
    }).toBe(true)
  }

  await expect(groupWrap).toHaveCount(1)
  await expect(groupWrap.locator('.live-presence-avatar[data-typing-employee]')).toHaveCount(3)
  await expect(groupWrap.locator('.live-presence-pill')).toContainText('3 人正在思考')

  // Verify Group Header ambient live pulse & Sidebar group row thinking snippet!
  await expect(page.locator('.group-title .group-header-live')).toBeVisible()
  await expect(page.locator('.group-title .group-header-live')).toContainText('3 人思考中')
  const sidebarGroupRow = page.locator(`.message-contact[data-chat="${group.id}"] .message-snippet`)
  await expect(sidebarGroupRow).toHaveClass(/working/)
  await expect(sidebarGroupRow).toContainText('3 人思考中')
  await expect(sidebarGroupRow.locator('.message-typing > i')).toHaveCount(3)

  // Verify animated avatars & harmonic dots when window motion is active
  const groupDots = groupWrap.locator('.group-typing-dots > i')
  await expect(groupDots).toHaveCount(3)
  const groupMotionLive = await groupWrap.evaluate((el) => el.dataset.animate === 'true')
  if (groupMotionLive) {
    const gBefore = await groupDots.evaluateAll((nodes) => nodes.map((el) => getComputedStyle(el).transform))
    await page.waitForTimeout(220)
    const gAfter = await groupDots.evaluateAll((nodes) => nodes.map((el) => getComputedStyle(el).transform))
    assert.notDeepEqual(gAfter, gBefore, 'Group presence harmonic dots must visibly animate')
    await expect(groupWrap.locator(`[data-typing-employee="${sec.id}"] .message-list-avatar`)).toHaveAttribute(
      'data-avatar-playing',
      'true'
    )
  }

  // Verify 0px overlap between last group message, presence capsule, and composer box!
  const groupGeo = await page.evaluate(() => {
    const pill = document.querySelector('.group-thinking-members .live-presence-pill').getBoundingClientRect()
    const box = document.querySelector('.group-compose-box').getBoundingClientRect()
    const items = [...document.querySelectorAll('.group-transcript [data-chat-item]')]
    const last = items[items.length - 1]?.getBoundingClientRect()
    return { pillTop: pill.top, pillBottom: pill.bottom, boxTop: box.top, lastBottom: last?.bottom ?? 0 }
  })
  assert.ok(groupGeo.pillBottom <= groupGeo.boxTop + 1, 'Group capsule must sit above group composer')
  assert.ok(groupGeo.lastBottom <= groupGeo.pillTop + 2, 'Last group message must not be obscured by presence capsule')

  // Capture Group Chat 3-member thinking Light + Popover + Dark + Popover!
  await page.screenshot({ path: path.join(out, 'group-3-thinking-light.png') })
  await groupWrap.locator('.live-presence-pill').click()
  const groupPopover = page.locator('.live-presence-popover')
  await expect(groupPopover).toBeVisible()
  await expect(groupPopover.locator('.live-presence-popover-row')).toHaveCount(3)
  await page.waitForTimeout(200)
  await page.screenshot({ path: path.join(out, 'group-3-popover-light.png') })

  await call('settings.set', { theme: 'midnight' })
  await page.waitForTimeout(220)
  await page.screenshot({ path: path.join(out, 'group-3-popover-dark.png') })
  await page.keyboard.press('Escape')
  await expect(groupPopover).toHaveCount(0)
  await page.screenshot({ path: path.join(out, 'group-3-thinking-dark.png') })

  // Switch language to English and verify localization too!
  await call('settings.set', { theme: 'white', language: 'en' })
  await expect(groupWrap.locator('.live-presence-pill')).toContainText('3 thinking')
  await expect(page.locator('.group-title .group-header-live')).toContainText('3 thinking')
  await call('settings.set', { language: 'zh-CN' })

  // Verify group isolation: other group shows ZERO thinking indicators
  await call('view.open', { kind: 'messages', chatId: otherGroup.id })
  await expect(page.locator('.group-thinking-members')).toHaveCount(0)
  await expect(page.locator('.group-title .group-header-live')).toHaveCount(0)
  await call('view.open', { kind: 'messages', chatId: group.id })
  await expect(groupWrap.locator('.live-presence-avatar[data-typing-employee]')).toHaveCount(3)

  // Verify reduced-motion stops animation gracefully without disrupting live status
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await expect(groupWrap).toHaveAttribute('data-animate', 'false')
  await expect(groupDots.first()).toHaveCSS('animation-name', 'none')
  await expect(groupWrap.locator(`[data-typing-employee="${sec.id}"] .message-list-avatar`)).not.toHaveAttribute(
    'data-avatar-playing',
    'true'
  )
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  if (groupMotionLive) {
    await expect(groupWrap).toHaveAttribute('data-animate', 'true')
  }
  pass('Group Chat: 3 active members, header pulse, sidebar live snippet, frosted popover, Light/Dark & i18n, group isolation, and reduced-motion all verified')

  // Progressive completion: 3 -> 2 -> 1 -> 0 with ZERO scroll jump and ZERO fake persisted messages!
  const scrollBeforeRelease = await page.locator('.group-transcript').evaluate((el) => ({
    scrollTop: el.scrollTop,
    scrollHeight: el.scrollHeight,
  }))
  fs.unlinkSync(path.join(control, news.id + '.hold-user'))
  await expect.poll(async () => (await status(news.id)).busy).toBe(false)
  await expect(groupWrap.locator('.live-presence-avatar[data-typing-employee]')).toHaveCount(2)
  await expect(groupWrap.locator('.live-presence-pill')).toContainText('Secretary、科研工作者 正在思考')

  fs.unlinkSync(path.join(control, sci.id + '.hold-user'))
  await expect.poll(async () => (await status(sci.id)).busy).toBe(false)
  await expect(groupWrap.locator('.live-presence-avatar[data-typing-employee]')).toHaveCount(1)
  await expect(groupWrap.locator('.live-presence-pill')).toContainText('Secretary 正在思考')

  const scrollMidRelease = await page.locator('.group-transcript').evaluate((el) => ({
    scrollTop: el.scrollTop,
    scrollHeight: el.scrollHeight,
  }))
  assert.equal(
    scrollMidRelease.scrollHeight,
    scrollBeforeRelease.scrollHeight,
    'Presence transitions 3->2->1 must cause 0px transcript height shift'
  )

  await call('session.interrupt', { id: (await status(sec.id)).sessionId })
  await expect(page.locator('.group-thinking-members')).toHaveCount(0)
  await expect(page.locator('.group-title .group-header-live')).toHaveCount(0)
  assert.equal((await status(solo.id)).busy, true, 'Unrelated private worker must stay unaffected')
  assert.equal((await call('chat.history', { id: group.id })).messages.length, 1, 'No fake messages persisted')

  // Release solo cleanly
  fs.unlinkSync(path.join(control, solo.id + '.hold-user'))
  await expect.poll(async () => (await status(solo.id)).busy).toBe(false)
  pass('Progressive 3->2->1->0 transitions cause 0px layout shift and persist zero fake records')

  if (app) {
    assert.ok(
      await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().every((w) => !w.isVisible())),
      'All desktop windows must stay hidden during automated tests'
    )
  }
  assert.deepEqual(errors, [], `Zero renderer page errors expected, got: ${errors.join('; ')}`)

  fs.writeFileSync(
    path.join(out, 'result.json'),
    JSON.stringify(
      {
        passed: true,
        mode: webMode ? 'headless Web' : packaged ? 'installed macOS Desktop' : 'hidden macOS Desktop',
        checks,
        rendererErrors: errors,
        paidModelCalls: 0,
        productionDataUsed: false,
      },
      null,
      2
    ) + '\n'
  )
} catch (error) {
  await page?.screenshot({ path: path.join(out, 'failure.png') }).catch(() => {})
  throw error
} finally {
  await app?.close().catch(() => {})
  await page?.close({ runBeforeUnload: false }).catch(() => {})
  await browser?.close().catch(() => {})
  await f?.close().catch(() => {})
}
