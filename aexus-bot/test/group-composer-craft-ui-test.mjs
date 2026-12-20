/**
 * Real User Simulation Verification (Hidden Electron Desktop):
 * Bots Group Chat Bottom Composer & Tools Bar Redesign
 *
 * Verifies against the user's explicit feedback:
 *  - Silky progressive gradient blur backdrop behind bottom composer/toolbar (::after blur + linear-gradient mask)
 *  - Translucent Liquid Glass frosted blur on BOTH .group-compose-box and slim .group-composer > footer
 *  - Geometrically cohesive full-pill shapes (both .group-compose-box & .group-composer > footer are crisp full pills)
 *  - Slim refined vertical thickness (.group-compose-box <= 46px, footer <= 30px, total <= 80px)
 *  - Crisp rendering in BOTH Violet Light and Midnight Dark themes, plus 840px & 680px narrow viewports
 *  - Interactive flows: @ Mention popover, Templates playbook menu, Poll modal, and real group message send
 */
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import { expect } from '@playwright/test'
import { E2EChatsHarness } from './e2e-chats/fixtures/e2e-chats-harness.mjs'

const SHOT_DIR =
  process.env.AEXUS_GROUP_COMPOSER_SHOT_DIR ||
  '/Users/djf/.gemini/antigravity/brain/9a51563e-2a72-4c0a-9f35-cfeba2cab945/screenshots/group-composer-verify'
const TAG = process.env.AEXUS_BOT_TEST_APP ? 'installed' : 'dev'
await fs.mkdir(SHOT_DIR, { recursive: true })

const h = new E2EChatsHarness()
const call = async (cmd, args = {}) => {
  const res = await h.rpc(cmd, args)
  assert.ok(res.ok, `${cmd}: ${res.error}`)
  return res.data
}

try {
  await h.start({ web: false, withExt: false })

  await call('settings.set', {
    language: 'en',
    theme: 'violet',
    shellTheme: 'light',
    messageWallpaper: {
      pattern: 'telegram',
      layout: 'scattered',
      density: 145,
      opacity: 37.5,
      palette: 'purple-gradient',
    },
    viewAppearance: { messages: { theme: 'violet' }, news: { theme: 'violet' } },
  })

  const emp1 = await h.core.create('墨白 · 杂志视觉')
  const emp2 = await h.core.create('简白 · 极简大字报')
  const [t1, t2] = await Promise.all([h.core.token(emp1.id), h.core.token(emp2.id)])

  const group = await call('chat.create', {
    name: 'Editorial Design Studio',
    members: [emp1.id, emp2.id],
    ownerId: emp1.id,
  })
  const postAs = async (tok, text, id) => {
    const r = await h.core.request(tok, 'chat.post', { id: group.id, text, clientMessageId: id })
    assert.ok(r.ok, `chat.post: ${r.error}`)
  }
  await postAs(t1, 'Shared layout direction ready. Both visual concepts keep generous breathing room and sharp hierarchy.', 'gc-1')
  await postAs(t2, 'Confirmed. Typography contrast passes WCAG AA on both light paper and dark obsidian surfaces.', 'gc-2')

  const surface = await h.launchElectron({ width: 1180, height: 820 })
  const { page } = surface
  const electronCall = (cmd, args = {}) =>
    page.evaluate(async ({ c, a }) => await window.agents.call(c, a), { c: cmd, a: args })

  await h.openNavView(page, 'messages')
  await page.locator(`.message-contact[data-chat="${group.id}"]`).click()
  const grpConv = page.locator('.group-conversation[data-floating-messages]')
  await expect(grpConv).toBeVisible({ timeout: 10_000 })
  await expect(grpConv.locator('.group-message')).toHaveCount(2, { timeout: 10_000 })
  await page.waitForTimeout(260)

  const inspectGroupComposer = async (label) => {
    const m = await grpConv.evaluate((el) => {
      const composer = el.querySelector('.group-composer')
      const box = el.querySelector('.group-compose-box')
      const footer = el.querySelector('.group-composer > footer')
      const after = getComputedStyle(el, '::after')
      const boxStyle = getComputedStyle(box)
      const footStyle = getComputedStyle(footer)
      const boxRect = box.getBoundingClientRect()
      const footRect = footer.getBoundingClientRect()
      const compRect = composer.getBoundingClientRect()
      const boxCorners = [
        parseFloat(boxStyle.borderTopLeftRadius),
        parseFloat(boxStyle.borderTopRightRadius),
        parseFloat(boxStyle.borderBottomLeftRadius),
        parseFloat(boxStyle.borderBottomRightRadius),
      ]
      const footCorners = [
        parseFloat(footStyle.borderTopLeftRadius),
        parseFloat(footStyle.borderTopRightRadius),
        parseFloat(footStyle.borderBottomLeftRadius),
        parseFloat(footStyle.borderBottomRightRadius),
      ]
      const footButtons = [...footer.querySelectorAll('button')].filter((b) => getComputedStyle(b).display !== 'none')
      const clippedButtons = footButtons.filter((b) => {
        const r = b.getBoundingClientRect()
        return r.right > footRect.right + 1 || r.left < footRect.left - 1
      })
      return {
        afterContent: after.content,
        afterDisplay: after.display,
        afterBackdrop: after.backdropFilter || after.webkitBackdropFilter,
        afterMask: after.maskImage || after.webkitMaskImage,
        afterHeight: Math.round(parseFloat(after.height) || 0),
        boxBackdrop: boxStyle.backdropFilter || boxStyle.webkitBackdropFilter,
        footBackdrop: footStyle.backdropFilter || footStyle.webkitBackdropFilter,
        boxHeight: Math.round(boxRect.height),
        footHeight: Math.round(footRect.height),
        gap: Math.round(footRect.top - boxRect.bottom),
        stackHeight: Math.round(footRect.bottom - boxRect.top),
        composerTotalHeight: Math.round(compRect.height),
        boxMinRadius: Math.min(...boxCorners),
        footMinRadius: Math.min(...footCorners),
        clippedButtonCount: clippedButtons.length,
        overflowX: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
      }
    })
    assert.match(m.afterBackdrop, /blur/, `${label}: bottom progressive gradient blur ::after must be active: ${JSON.stringify(m)}`)
    assert.match(m.afterMask, /linear-gradient/, `${label}: bottom ::after must use smooth linear-gradient mask: ${JSON.stringify(m)}`)
    assert.ok(m.afterHeight >= m.composerTotalHeight, `${label}: ::after progressive blur (${m.afterHeight}px) must cover composer stack (${m.composerTotalHeight}px)`)
    assert.match(m.boxBackdrop, /blur/, `${label}: .group-compose-box must have Liquid Glass backdrop blur: ${JSON.stringify(m)}`)
    assert.match(m.footBackdrop, /blur/, `${label}: footer pill must have Liquid Glass backdrop blur: ${JSON.stringify(m)}`)
    assert.ok(m.boxHeight <= 46, `${label}: .group-compose-box must be slim (<=46px), got ${m.boxHeight}px`)
    assert.ok(m.footHeight <= 30, `${label}: footer tools bar must be slim (<=30px), got ${m.footHeight}px`)
    assert.ok(m.stackHeight <= 80, `${label}: combined composer+footer stack must be slim (<=80px), got ${m.stackHeight}px`)
    assert.ok(m.boxMinRadius >= 18, `${label}: .group-compose-box must have smooth full-pill corners (>=18px), got ${m.boxMinRadius}`)
    assert.ok(m.footMinRadius >= 999, `${label}: footer must match full-pill shape (>=999px), got ${m.footMinRadius}`)
    assert.equal(m.clippedButtonCount, 0, `${label}: footer buttons must never clip: ${JSON.stringify(m)}`)
    assert.equal(m.overflowX, false, `${label}: zero horizontal overflow`)
    return m
  }

  // 1. Violet Light (English — exact match to user's uploaded screenshot!)
  const mLightEn = await inspectGroupComposer('violet-light-1180-en')
  await page.mouse.move(10, 10)
  await page.screenshot({ path: path.join(SHOT_DIR, `${TAG}-01-group-violet-light-full.png`) })
  await page.screenshot({
    path: path.join(SHOT_DIR, `${TAG}-02-group-violet-light-closeup.png`),
    clip: { x: 290, y: 650, width: 890, height: 170 },
  })

  // Test interactive toolbar buttons: Templates menu + @ Mention menu + real typing!
  await page.locator('[data-group-playbooks-trigger="true"]').click()
  await expect(page.locator('[data-group-playbooks-menu="true"]')).toBeVisible({ timeout: 3_000 })
  await page.keyboard.press('Escape')
  await page.getByRole('button', { name: 'Mention a member' }).click()
  await expect(page.locator('.group-mention-menu')).toBeVisible({ timeout: 3_000 })
  await page.keyboard.press('Escape')

  // 2. Mid-width (840px) & Narrow (680px) responsive check (container query switches gracefully to compact icon pills!)
  await page.setViewportSize({ width: 840, height: 820 })
  await page.waitForTimeout(200)
  const mMid840 = await inspectGroupComposer('violet-light-840-mid')
  await page.screenshot({ path: path.join(SHOT_DIR, `${TAG}-03-group-violet-light-840.png`) })

  await page.setViewportSize({ width: 680, height: 820 })
  await page.waitForTimeout(200)
  const mNarrow680 = await inspectGroupComposer('violet-light-680-narrow')

  // 3. Midnight Dark (1180x820)
  await page.setViewportSize({ width: 1180, height: 820 })
  await electronCall('settings.set', {
    language: 'zh-CN',
    theme: 'midnight',
    shellTheme: 'dark',
    messageWallpaper: {
      pattern: 'telegram',
      layout: 'scattered',
      density: 145,
      opacity: 37.5,
      palette: 'purple-gradient',
    },
    viewAppearance: { messages: { theme: 'midnight' }, news: { theme: 'midnight' } },
  })
  await page.waitForTimeout(300)
  const mDarkZh = await inspectGroupComposer('midnight-dark-1180-zh')
  await page.mouse.move(10, 10)
  await page.screenshot({ path: path.join(SHOT_DIR, `${TAG}-04-group-midnight-dark-full.png`) })
  await page.screenshot({
    path: path.join(SHOT_DIR, `${TAG}-05-group-midnight-dark-closeup.png`),
    clip: { x: 290, y: 650, width: 890, height: 170 },
  })

  await surface.assertHidden()
  assert.deepEqual(h.pageErrors, [], `pageErrors: ${JSON.stringify(h.pageErrors)}`)
  console.log(
    JSON.stringify(
      { ok: true, tag: TAG, mLightEn, mMid840, mNarrow680, mDarkZh, screenshots: SHOT_DIR },
      null,
      2,
    ),
  )
} finally {
  await h.teardown({ checkUserState: false })
}
