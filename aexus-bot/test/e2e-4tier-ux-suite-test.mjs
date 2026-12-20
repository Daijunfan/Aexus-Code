import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { expect } from '@playwright/test'
import {
  MOD_KEY,
  auditDarkLibraryThumbnails,
  auditViewportGeometry,
  installPerfObservers,
  launchIsolatedApp,
  seedStandardWorkspace,
  waitDoubleRaf,
} from './fixtures/e2e-harness.mjs'

const web = process.argv.includes('--web')
const rawArgs = process.argv.slice(2)
let tierValue = null
for (let i = 0; i < rawArgs.length; i++) {
  const arg = rawArgs[i]
  if (arg === '--tier') {
    const next = rawArgs[i + 1]
    if (!next || next.startsWith('-')) {
      throw new Error('Missing value for --tier. Expected one of: 1, 2, 3, 4')
    }
    tierValue = next
    i++
  } else if (arg.startsWith('--tier=')) {
    tierValue = arg.slice(7)
  }
}
if (tierValue !== null && !['1', '2', '3', '4'].includes(tierValue)) {
  throw new Error(`Invalid --tier value "${tierValue}". Expected one of: 1, 2, 3, 4`)
}
const selectedTier = tierValue ? Number(tierValue) : null
const shouldRunTier = (t) => !selectedTier || selectedTier === t

const checks = []
const pass = (tier, msg) => {
  const line = `[T${tier}] ${msg}`
  checks.push(line)
  console.log(`PASS ${line}`)
}

let ctx

try {
  let seed
  ctx = await launchIsolatedApp({
    web,
    width: 1440,
    height: 900,
    prepareSeed: async ({ f }) => {
      seed = await seedStandardWorkspace(f, {
        employeeNames: ['Aster', 'Rowan', 'Lyra'],
        directMessagesPerEmployee: 44,
        groups: [
          { name: 'Product Room', messageCount: 16 },
          { name: 'Topics Float Room', messageCount: 44 },
        ],
        telegramPosts: 65,
        telegramSources: [
          { locator: 'tg_eng_main', name: 'Systems Dispatch' },
          { locator: 'tg_design_sub', name: 'Interface Notes' },
        ],
        extraChannelPosts: { x: 4, youtube: 2 },
        libraryFileCount: 72,
        includeHeavyInspectorFile: true,
        includeBinaryLibraryFile: true,
        studyTitle: 'E2E Study Set',
        missionPages: 5,
        missionDbRows: 10,
      })

      // Seed additional group conversations concurrently in chunks of 8 (0 LLM calls) so Message sidebar > 60 rows
      const tokenA = await f.token(seed.employees[0].id)
      const memberIds = seed.employees.map((e) => e.id)
      const CHUNK_SIZE = 8
      for (let start = 1; start <= 58; start += CHUNK_SIZE) {
        const end = Math.min(58, start + CHUNK_SIZE - 1)
        await Promise.all(
          Array.from({ length: end - start + 1 }, async (_, offset) => {
            const i = start + offset
            const res = await f.request(null, 'chat.create', {
              name: `Scale Room ${String(i).padStart(2, '0')}`,
              members: memberIds,
            })
            assert.ok(res.ok, `chat.create scale room failed: ${res.error}`)
            if (i <= 3) {
              await f.request(tokenA, 'chat.post', {
                id: res.data.id,
                text: `Scale verification post in room ${i}`,
                clientMessageId: `scale-room-msg-${i}`,
              })
            }
          }),
        )
      }

      // Enable topics on Topics Float Room so .group-topic-bar renders in Tier 3 floating-date checks
      const topicGroup = seed.groups[1]
      const topicDetailsRes = await f.request(null, 'chat.details', { id: topicGroup.id })
      assert.ok(topicDetailsRes.ok, `chat.details failed: ${topicDetailsRes.error}`)
      const topicEnableRes = await f.request(null, 'chat.details-update', {
        id: topicGroup.id,
        patch: { topicsEnabled: true, permissions: { topics: true } },
        expectedRevision: topicDetailsRes.data.details.revision,
      })
      assert.ok(topicEnableRes.ok, `chat.details-update failed: ${topicEnableRes.error}`)
      const topicDesignRes = await f.request(null, 'chat.topic-create', {
        id: topicGroup.id,
        name: 'Design',
        color: 'teal',
        clientRequestId: 'e2e-topic-design',
      })
      assert.ok(topicDesignRes.ok, `chat.topic-create Design failed: ${topicDesignRes.error}`)
      const topicReleaseRes = await f.request(null, 'chat.topic-create', {
        id: topicGroup.id,
        name: 'Release',
        color: 'rose',
        clientRequestId: 'e2e-topic-release',
      })
      assert.ok(topicReleaseRes.ok, `chat.topic-create Release failed: ${topicReleaseRes.error}`)

      // Create an empty subfolder + a disabled schedule for scheduleLabel preservation check
      fs.mkdirSync(path.join(seed.library.empAFolder, 'empty-folder-probe'), { recursive: true })
      const schedRes = await f.request(null, 'schedule.create', {
        spec: {
          name: 'Weekly Architecture Review',
          enabled: false,
          action: { type: 'agent', employeeId: seed.employees[0].id, prompt: 'Disabled fixture.' },
          rule: { kind: 'weekly', time: '09:30', days: [1, 3, 5], timezone: 'UTC' },
          plan: { priority: 'normal', tags: ['e2e'] },
        },
      })
      assert.ok(schedRes.ok, `schedule.create failed: ${schedRes.error}`)
      return seed
    },
  })

  const { page, call, notebookCall, setViewport, setTheme, assertHiddenWindows, errors } = ctx
  const empA = seed.employees[0]
  const tgChannelId = seed.channels.tgSources[0].channelId

  const scrollToSidebarContact = async (selector) => {
    const sidebar = page.locator('aside.message-sidebar')
    await expect(sidebar).toBeVisible()
    const contacts = sidebar.locator('.message-contacts')
    const target = sidebar.locator(selector).first()
    if (!(await target.count())) {
      const maxTop = await contacts.evaluate((el) => el.scrollHeight)
      for (let top = 0; top <= maxTop; top += 280) {
        await contacts.evaluate((el, y) => {
          el.scrollTop = y
          el.dispatchEvent(new Event('scroll'))
        }, top)
        await waitDoubleRaf(page)
        if (await target.count()) break
      }
    }
    await target.scrollIntoViewIfNeeded().catch(() => {})
    await expect(target).toBeVisible({ timeout: 10_000 })
    return target
  }

  const scrollToLibraryCard = async (entryName) => {
    const shelf = page.locator('.library-view')
    const scroll = shelf.locator('.library-shelf-scroll')
    const card = shelf.locator(`.library-file-card[data-entry-name="${entryName}"]`).first()
    await waitDoubleRaf(page)
    if (!(await card.count())) {
      const maxTop = await scroll.evaluate((el) => el.scrollHeight)
      for (let top = 0; top <= maxTop; top += 320) {
        await scroll.evaluate((el, y) => {
          el.scrollTop = y
          el.dispatchEvent(new Event('scroll'))
        }, top)
        await waitDoubleRaf(page)
        if (await card.count()) break
      }
    }
    // Center the card inside .library-shelf-scroll so Playwright won't auto-scroll across a virtualizer boundary
    await page.evaluate((name) => {
      const sc = document.querySelector('.library-view .library-shelf-scroll')
      const el = document.querySelector(`.library-view .library-file-card[data-entry-name="${CSS.escape(name)}"]`)
      if (!sc || !el) return
      const sr = sc.getBoundingClientRect()
      const er = el.getBoundingClientRect()
      const delta = er.top - sr.top - sr.height / 2 + er.height / 2
      if (Math.abs(delta) > 40) {
        sc.scrollTop += delta
        sc.dispatchEvent(new Event('scroll'))
      }
    }, entryName)
    await waitDoubleRaf(page)
    await expect(card).toBeVisible({ timeout: 10_000 })
    return card
  }

  const ensureDatabaseTableView = async (mission) => {
    const inlineDb = mission.locator('.inline-database')
    await expect(inlineDb).toBeVisible({ timeout: 15_000 })
    const tableWrap = inlineDb.locator('.database-table-wrap')
    if (await tableWrap.isVisible().catch(() => false)) return
    const tableTab = inlineDb
      .locator('.view-tabs button[data-view-id]')
      .filter({ hasText: /Table|表格/i })
      .first()
    const targetTab = (await tableTab.count())
      ? tableTab
      : inlineDb.locator('.view-tabs button[data-view-id]').first()
    await targetTab.scrollIntoViewIfNeeded().catch(() => {})
    const isActive = await targetTab.evaluate((el) => el.classList.contains('active')).catch(() => false)
    if (!isActive) {
      await targetTab.click()
    }
    await expect(tableWrap).toBeVisible({ timeout: 15_000 })
  }

  // =========================================================================
  // TIER 1: Isolated Feature Coverage across Shell, Message, Library, Mission
  // =========================================================================
  if (shouldRunTier(1)) {
    // --- Shell (5+ assertions) ---
    const nav = page.locator('.company-navigation')
    await expect(nav).toBeVisible()
    await page.keyboard.press(`${MOD_KEY}+1`)
    await expect(nav.locator('.library-view-trigger')).toHaveClass(/\bactive\b/)
    await expect(nav.locator('.message-selection-glider')).toHaveCount(1)
    await page.keyboard.press(`${MOD_KEY}+2`)
    await expect(nav.locator('.messages-view-trigger')).toHaveClass(/\bactive\b/)
    await page.keyboard.press(`${MOD_KEY}+3`)
    await expect(nav.locator('.plan-view-trigger')).toHaveClass(/\bactive\b/)
    pass(1, 'Shell: Mod+1/2/3 view switching and selection glider active')

    // Spotlight Command Palette + fuzzy highlight + Esc
    await page.keyboard.press(`${MOD_KEY}+k`)
    const spotlight = page.locator('.spotlight-dialog[role="dialog"]')
    await expect(spotlight).toBeVisible()
    await spotlight.locator('input').fill('q4launch')
    await expect(spotlight.locator('.spotlight-row').first()).toContainText('Q4 Launch Architecture')
    await expect(spotlight.locator('mark.spotlight-match').first()).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(spotlight).toHaveCount(0)
    pass(1, 'Shell: Spotlight Cmd/Ctrl+K fuzzy highlight and Escape dismiss')

    // Shortcut Cheatsheet (Mod+/)
    await page.keyboard.press(`${MOD_KEY}+/`)
    const cheatsheet = page.locator('.shortcuts-dialog[role="dialog"]')
    await expect(cheatsheet).toBeVisible()
    await expect(cheatsheet).toContainText(/Global|Navigation|Messaging/i)
    await page.keyboard.press('Escape')
    await expect(cheatsheet).toHaveCount(0)
    pass(1, 'Shell: Shortcut Cheatsheet Mod+/ and Escape dismiss')

    // Zen Focus Mode (Mod+Shift+\) + Ambient Exit
    await page.keyboard.press(`${MOD_KEY}+2`)
    await (await scrollToSidebarContact(`.message-contact[data-employee="${empA.id}"]`)).click()
    await page.keyboard.press(`${MOD_KEY}+Shift+Backslash`)
    await expect(page.locator('.office-home')).toHaveAttribute('data-focus-mode', 'true')
    await expect(page.locator('.header-focus-exit')).toBeVisible()
    await expect(page.locator('.ambient-feedback-pill')).toContainText(/Focus mode on/i)
    await page.locator('.ambient-feedback-pill .ambient-feedback-action').click()
    await expect(page.locator('.office-home')).not.toHaveAttribute('data-focus-mode', 'true')
    pass(1, 'Shell: Zen Focus Mode and Ambient Island Exit action')

    // Back/Forward history + GlobalActivityPill live indicator
    await page.keyboard.press(`${MOD_KEY}+1`)
    await expect(page.locator('.library-view')).toBeVisible()
    await waitDoubleRaf(page)
    await expect(page.locator('.header-history-btn[aria-label="Navigate back"]')).toBeEnabled({ timeout: 5_000 })
    await page.keyboard.press(`${MOD_KEY}+[`)
    await expect(page.locator('.message-view')).toBeVisible()
    await waitDoubleRaf(page)
    await expect(page.locator('.header-history-btn[aria-label="Navigate forward"]')).toBeEnabled({ timeout: 5_000 })
    await page.keyboard.press(`${MOD_KEY}+]`)
    await expect(page.locator('.library-view')).toBeVisible()
    const holdFile = path.join(ctx.f.control, `${empA.id}.hold-user`)
    fs.writeFileSync(holdFile, '')
    try {
      await call('direct.send', {
        employee: empA.id,
        text: 'Tier 1 activity pill probe.',
        clientMessageId: 't1-pill-probe',
      })
      const pill = page.locator('.global-activity-pill')
      await expect(pill).toBeVisible({ timeout: 15_000 })
      await pill.click()
      await expect(page.locator('.global-activity-popover')).toBeVisible()
    } finally {
      fs.rmSync(holdFile, { force: true })
      await expect(page.locator('.global-activity-pill')).toHaveCount(0, { timeout: 20_000 }).catch(() => {})
    }
    pass(1, 'Shell: Back/Forward history navigation and GlobalActivityPill popover')

    // --- Message (5 assertions) ---
    await page.keyboard.press(`${MOD_KEY}+2`)
    const sidebar = page.locator('aside.message-sidebar')
    await expect(sidebar).toBeVisible()
    await expect(sidebar.locator('.message-sidebar-footer')).toHaveCount(0)

    const tgRow = await scrollToSidebarContact(`.message-contact[data-channel="${tgChannelId}"]`)
    const tgBox = await tgRow.boundingBox()
    await page.mouse.move(tgBox.x + tgBox.width * 0.65, tgBox.y + tgBox.height * 0.45)
    await page.mouse.down()
    await expect(tgRow.locator('.tg-ripple-layer > .tg-ripple-wave')).toHaveCount(1)
    await page.mouse.up()
    await expect(tgRow).toHaveClass(/selected/)
    await expect(tgRow.locator('.tg-ripple-layer')).toHaveCount(0, { timeout: 3_000 })
    pass(1, 'Message: Telegram sidebar ripple fires & cleans up with 0 .message-sidebar-footer')

    // Channel feed + Floating Scroll-Only Date Pill
    const channelFeed = page.locator('.channel-feed')
    await expect(channelFeed.locator('.channel-news-card').first()).toBeVisible({ timeout: 15_000 })
    await page.waitForTimeout(200)
    await channelFeed.evaluate((el) => {
      el.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))
      el.scrollTop = Math.round((el.scrollHeight - el.clientHeight) * 0.45)
      el.dispatchEvent(new Event('scroll'))
    })
    const floatingDate = page.locator('.channel-conversation .floating-scroll-date')
    await expect(floatingDate).toHaveAttribute('data-visible', 'true')
    await expect(floatingDate).toHaveAttribute('data-visible', 'false', { timeout: 3_500 })
    pass(1, 'Message: Channel feed Floating Scroll-Only Date Pill activates and auto-fades')

    // Group switch & Private DM switch
    await (await scrollToSidebarContact(`.message-contact[data-chat="${seed.groups[0].id}"]`)).click()
    await expect(page.locator(`.group-conversation[data-group-id="${seed.groups[0].id}"] .group-message-row`).first()).toBeVisible()
    await (await scrollToSidebarContact(`.message-contact[data-employee="${empA.id}"]`)).click()
    const assistantTurn = page.locator('.message-conversation .turn.assistant').last()
    await expect(assistantTurn).toBeVisible()
    pass(1, 'Message: Private, Group, and Channel switching renders cleanly')

    // Magnetic File Drop Overlay
    await page.locator('.conversation-dialog').evaluate((el) => {
      const dt = new DataTransfer()
      dt.items.add(new File(['demo'], 'drop-check.png', { type: 'image/png' }))
      el.dispatchEvent(new DragEvent('dragenter', { bubbles: true, cancelable: true, dataTransfer: dt }))
    })
    await expect(page.locator('.chat-drop-overlay')).toBeVisible()
    await page.locator('.conversation-dialog').evaluate((el) => {
      const dt = new DataTransfer()
      dt.items.add(new File(['demo'], 'drop-check.png', { type: 'image/png' }))
      el.dispatchEvent(new DragEvent('dragleave', { bubbles: true, cancelable: true, dataTransfer: dt }))
    })
    await expect(page.locator('.chat-drop-overlay')).toHaveCount(0)
    pass(1, 'Message: ChatDropOverlay appears on file dragenter and clears on dragleave')

    // Emoji quick-reaction + Undo Hide
    await assistantTurn.hover()
    const reactBtn = assistantTurn.getByRole('button', { name: 'Quick react 🎉', exact: true })
    await expect(reactBtn).toBeVisible()
    await reactBtn.click()
    await expect(assistantTurn.locator('.message-reaction')).toContainText('🎉')
    await assistantTurn.locator('.message-options-trigger').click()
    await page.getByRole('menuitem', { name: /Hide for me/i }).click()
    await expect(page.locator('.message-hidden').last()).toBeVisible()
    await page.locator('.message-hidden').last().getByRole('button', { name: /Show message/i }).click()
    await expect(page.locator('.message-hidden')).toHaveCount(0)
    pass(1, 'Message: Emoji Quick-Reactions and Hide/Show undo flow')

    // --- Library (5 assertions) ---
    await page.keyboard.press(`${MOD_KEY}+1`)
    const shelf = page.locator('.library-view')
    await expect(shelf).toBeVisible()
    await shelf.locator('[data-tree-id="root"]').click()
    await shelf.locator('.library-folder-card', { hasText: 'Aster' }).first().click()
    await expect(shelf.locator('.library-file-card[data-entry-name="architecture_brief.md"]')).toBeVisible({ timeout: 20_000 })

    // External .md opens in single-pane editable reader (data-study-mode="false")
    await shelf.locator('.library-file-card[data-entry-name="architecture_brief.md"]').click()
    const studio = page.locator('.library-studio-root')
    await expect(studio).toBeVisible({ timeout: 20_000 })
    await expect(studio).toHaveAttribute('data-study-mode', 'false')
    await expect(studio.locator('[data-studio-layout]')).toHaveCount(0)
    await expect(studio.locator('.library-studio-map')).toHaveCount(0)
    await studio.locator('[data-studio-edit="true"]').click()
    const mdTextarea = studio.locator('.library-studio-editor-textarea')
    await expect(mdTextarea).toBeVisible()
    await mdTextarea.fill('# Q4 Architecture & Motion Spec\n\nEdited cleanly in single-pane mode.\n')
    await studio.locator('[data-studio-editor-save="true"]').click()
    await expect(studio.locator('[data-studio-preview="true"]')).toBeVisible()
    await studio.getByRole('button', { name: /^(Back to Library|返回资源库)$/ }).click()
    await expect(studio).toHaveCount(0)
    pass(1, 'Library: External .md opens in single-pane reader (0 studio-layout/map) and edits/saves inline')

    // Quick Look (Space) + Arrow stepping
    const pyCard = shelf.locator('.library-file-card[data-entry-name="spring_physics.ts"]')
    await pyCard.focus()
    await page.keyboard.press('Space')
    const ql = page.locator('.quicklook-dialog[role="dialog"]')
    await expect(ql).toBeVisible()
    await expect(ql).toContainText('SpringConfig')
    await page.keyboard.press('Space')
    await expect(ql).toHaveCount(0)
    pass(1, 'Library: Spacebar Quick Look opens and closes cleanly')

    // LibraryFileInspector on .ts
    await pyCard.click()
    const inspect = page.locator('.library-inspect-shell')
    await expect(inspect).toBeVisible({ timeout: 20_000 })
    const legacyHidden = await page.evaluate(() => {
      const tb = document.querySelector('.library-inspect-workspace .file-toolbar')
      const ls = document.querySelector('.library-inspect-workspace .file-list')
      return getComputedStyle(tb).display === 'none' && getComputedStyle(ls).display === 'none'
    })
    assert.equal(legacyHidden, true, 'Legacy explorer chrome must be hidden in LibraryFileInspector')
    await inspect.getByRole('button', { name: /^(Back to Folder|返回目录)$/ }).click()
    await expect(inspect).toHaveCount(0)
    pass(1, 'Library: LibraryFileInspector hides legacy chrome and returns to folder')

    // Grid/List toggle + Back/Forward shelf navigation
    await shelf.locator('.library-view-toggle button').nth(1).click()
    await expect(shelf.locator('.library-list-table')).toBeVisible()
    await shelf.locator('.library-view-toggle button').nth(0).click()
    await expect(shelf.locator('.library-shelf-grid')).toBeVisible()
    await shelf.locator('[data-shelf-back="true"]').click()
    await expect(shelf.locator('.library-folder-card', { hasText: 'Aster' }).first()).toBeVisible()
    await shelf.locator('[data-shelf-forward="true"]').click()
    await expect(shelf.locator('.library-file-card[data-entry-name="Q4_Systems_Review.pdf"]')).toBeVisible()
    pass(1, 'Library: Grid/List toggle and Back/Forward shelf history')

    // MarginNote Study Library 3-view studio + CardInspectorDrawer Esc auto-save
    await shelf.locator('[data-tree-id="reader:library"]').click()
    await shelf.locator('.library-file-card[data-entry-name="StudyPaper.pdf"]').click()
    await expect(studio).toBeVisible({ timeout: 20_000 })
    await expect(studio).toHaveAttribute('data-study-mode', 'true')
    await expect(studio.locator('[data-studio-layout="reader"]')).toBeVisible({ timeout: 20_000 })
    await expect(studio.locator('[data-studio-layout="split"]')).toBeVisible()
    await expect(studio.locator('[data-studio-layout="map"]')).toBeVisible()
    await studio.locator('[data-studio-layout="split"]').click()
    const openStudyBtn = studio.locator('button', { hasText: 'E2E Study Set' }).first()
    if (await openStudyBtn.isVisible().catch(() => false)) {
      await openStudyBtn.click()
    } else {
      const createForm = studio.locator('.mn-create-form')
      if (await createForm.isVisible().catch(() => false)) {
        await createForm.locator('input[name="title"]').fill('Tier 1 Study')
        await createForm.locator('button[type="submit"]').click()
      }
    }
    await expect(studio.locator('.mn-submodes [role="tab"]')).toHaveCount(4, { timeout: 15_000 })
    const rootNoteBtn = studio.locator('.mn-toolbar').getByRole('button', { name: /Root Note|新建根节点/i }).first()
    await rootNoteBtn.click()
    await studio.locator('[data-qb-inspect="true"]').click()
    const cardInspector = page.locator('.mn-inspector')
    await expect(cardInspector).toBeVisible({ timeout: 10_000 })
    await cardInspector.locator('label.mn-field input').first().fill('Tier 1 Esc Saved Card')
    await cardInspector.locator('label.mn-field input').first().press('Escape')
    await expect(cardInspector).toHaveCount(0)
    await studio.getByRole('button', { name: /^(Back to Library|返回资源库)$/ }).click()
    await expect(studio).toHaveCount(0)
    pass(1, 'Library: MarginNote Study retains 3-view studio and CardInspectorDrawer Escape auto-save')

    // --- Mission (5 assertions) ---
    await page.keyboard.press(`${MOD_KEY}+3`)
    const mission = page.locator('.mission-workspace')
    await expect(mission).toBeVisible({ timeout: 20_000 })
    await expect(mission.locator('.app-shell')).toBeVisible({ timeout: 20_000 })
    await expect(page.locator('.plan-view')).toHaveCount(0)
    await expect(page.locator('iframe')).toHaveCount(0)
    pass(1, 'Mission: Native zero-iframe workspace opens with 0 legacy .plan-view')

    // Schedule label formatting preserved in Agent Tasks Hub
    await mission.locator('[data-mission-tasks="true"]').click()
    const hub = mission.locator('.agent-tasks-hub-modal')
    await expect(hub).toBeVisible()
    await expect(hub).toContainText('Weekly Architecture Review')
    await expect(hub).toContainText(/09:30|Weekly|Mon/i)
    await page.keyboard.press('Escape')
    await expect(hub).toHaveCount(0)
    pass(1, 'Mission: Agent Tasks Hub preserves schedule recurrence labels')

    // Rich Page + Outline Rail + Reading Progress + Copy MD
    await notebookCall('page.open', { pageId: seed.mission.mainPage.id })
    await expect(mission.locator('.page-title')).toHaveValue('Q4 Launch Architecture', { timeout: 15_000 })
    const pageScroll = mission.locator('.page-scroll').first()
    await pageScroll.evaluate((el) => {
      el.scrollTop = Math.round((el.scrollHeight - el.clientHeight) * 0.5)
      el.dispatchEvent(new Event('scroll'))
    })
    await expect(pageScroll.locator('.mission-reading-progress')).toHaveAttribute('data-active', 'true')
    await expect(mission.locator('aside.mission-outline-rail[data-mission-outline="true"]')).toBeVisible()
    await mission.locator('.page-stats-copy-btn').click()
    await expect(mission.locator('.page-stats-copy-btn')).toHaveAttribute('data-copied', 'true')
    pass(1, 'Mission: Rich Page Outline Rail, 2px reading progress hairline, and Copy MD')

    // Multi-View Database (10 views)
    await notebookCall('page.open', { pageId: seed.mission.dbHostPage.id })
    await expect(mission.locator('.inline-database')).toBeVisible({ timeout: 15_000 })
    await expect(mission.locator('.inline-database .view-tabs button[data-view-id]')).toHaveCount(10)
    const boardTab = mission.locator('.inline-database .view-tabs button').filter({ hasText: /Board/i }).first()
    await boardTab.click()
    await expect(mission.locator('.inline-database .board-view')).toBeVisible()
    await ensureDatabaseTableView(mission)
    pass(1, 'Mission: Multi-View Database exposes all 10 views and switches cleanly to Board')

    // Side Peek + Search modal
    await notebookCall('page.open', { pageId: seed.mission.mainPage.id, mode: 'side' })
    const peek = page.locator('.peek-panel[role="dialog"]')
    await expect(peek).toBeVisible({ timeout: 15_000 })
    await page.keyboard.press('Escape')
    await expect(peek).toHaveCount(0)
    await page.keyboard.press(`${MOD_KEY}+k`)
    const mSearch = mission.locator('.search-modal')
    await expect(mSearch).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(mSearch).toHaveCount(0)
    pass(1, 'Mission: Side Peek and Cmd/Ctrl+K Search modal open and close cleanly')
  }

  // =========================================================================
  // TIER 2: Boundary, Error, Scale (>60 items), IME & Reduced Motion
  // =========================================================================
  if (shouldRunTier(2)) {
    // 1. Message >60 sidebar rows + invalid/empty search + >60 Channel posts + Group composer 239 vs 240 char boundary
    await page.locator('.company-navigation .messages-view-trigger').click()
    const sidebar = page.locator('aside.message-sidebar')
    await expect(sidebar).toBeVisible()
    const sidebarMetrics = await sidebar.locator('.message-contacts').evaluate((el) => ({
      domCount: el.querySelectorAll('.message-contact-wrap').length,
      scrollHeight: el.scrollHeight,
    }))
    assert.ok(
      sidebarMetrics.domCount >= 60 || sidebarMetrics.scrollHeight >= 60 * 52,
      `Expected >=60 sidebar contacts (dom=${sidebarMetrics.domCount}, scrollHeight=${sidebarMetrics.scrollHeight})`,
    )
    await sidebar.locator('.message-contacts').evaluate((el) => {
      el.scrollTop = el.scrollHeight
      el.dispatchEvent(new Event('scroll'))
    })
    await waitDoubleRaf(page)
    await sidebar.locator('.message-contacts').evaluate((el) => {
      el.scrollTop = 0
      el.dispatchEvent(new Event('scroll'))
    })
    pass(2, `Message scale: sidebar dom=${sidebarMetrics.domCount}, scrollHeight=${sidebarMetrics.scrollHeight}px (>=60 contacts)`)

    // Invalid/empty search query in .message-search input
    const msgSearch = sidebar.locator('.message-search input')
    await msgSearch.fill('__no_such_contact_xyz__')
    await expect(sidebar.locator('.message-no-results')).toBeVisible({ timeout: 10_000 })
    await msgSearch.fill('')
    await expect(sidebar.locator('.message-no-results')).toHaveCount(0)
    await expect(sidebar.locator('.message-contact-wrap').first()).toBeVisible()
    pass(2, 'Message boundary: invalid sidebar search shows empty state cleanly and clearing restores contacts')

    // Filter sidebar via search to locate Telegram & Product Room even when sidebar is virtualized
    await msgSearch.fill('Telegram')
    const tgScaleRow = sidebar.locator(`.message-contact[data-channel="${tgChannelId}"]`).first()
    await expect(tgScaleRow).toBeVisible({ timeout: 10_000 })
    await tgScaleRow.click()
    await msgSearch.fill('')
    const channelConv = page.locator('.channel-conversation')
    const channelFeed = page.locator('.channel-feed')
    await expect(channelFeed).toHaveAttribute('aria-busy', 'false', { timeout: 15_000 })
    const postCount = await channelFeed.locator('.channel-news-card').count()
    assert.ok(postCount >= 24, `Expected >=24 paginated channel posts in feed, got ${postCount}`)
    await expect(channelFeed.locator('.channel-load-more')).toBeVisible({ timeout: 10_000 })
    await channelConv.locator('.channel-source-tabs .channel-source-select[data-source-key]').first().click()
    await expect(channelFeed).toHaveAttribute('aria-busy', 'false', { timeout: 15_000 })
    await channelConv.locator('.channel-source-tabs .channel-all-sources').click()
    pass(2, `Message scale: ${postCount} visible channel posts (+ load-more for 65 total) and source-tab filter boundary`)

    await msgSearch.fill('Product Room')
    const grpScaleRow = sidebar.locator(`.message-contact[data-chat="${seed.groups[0].id}"]`).first()
    await expect(grpScaleRow).toBeVisible({ timeout: 10_000 })
    await grpScaleRow.click()
    await msgSearch.fill('')
    const groupComposer = page.locator('.group-composer textarea')
    await expect(groupComposer).toBeVisible()
    await groupComposer.fill('X'.repeat(239))
    await expect(page.locator('.composer-char-counter')).toHaveCount(0)
    await groupComposer.fill('X'.repeat(240))
    await expect(page.locator('.composer-char-counter')).toHaveText('240')
    // '?' inside composer must NOT open Shortcut Cheatsheet (Shell + Message isolation)
    await groupComposer.focus()
    await page.keyboard.type('?')
    await expect(page.locator('.shortcuts-dialog')).toHaveCount(0)
    await groupComposer.fill('')
    pass(2, 'Message boundary: 239 vs 240 char counter threshold')
    pass(2, 'Shell boundary: "?" inside editable composer input does not open ShortcutCheatsheetModal')

    // SharedDrawer + AmbientFeedbackIsland coexistence (Shell Tier 2)
    await (await scrollToSidebarContact(`.message-contact[data-employee="${empA.id}"]`)).click()
    await expect(page.locator('.message-conversation .transcript')).toBeVisible({ timeout: 10_000 })
    await call('view.shared', { enabled: true })
    const sharedDrawer = page.locator('.shared-drawer')
    await expect(sharedDrawer).toBeVisible({ timeout: 10_000 })
    const quickCopyBtn = page.locator('.message-conversation .turn.assistant .message-quick-btn[aria-label="Quick copy"]').last()
    await page.locator('.message-conversation .turn.assistant').last().hover()
    await quickCopyBtn.click()
    const islandPill = page.locator('.ambient-feedback-pill').first()
    await expect(islandPill).toBeVisible({ timeout: 8_000 })
    const islandMetrics = await page.evaluate(() => {
      const p = document.querySelector('.ambient-feedback-pill')?.getBoundingClientRect()
      const d = document.querySelector('.shared-drawer')?.getBoundingClientRect()
      const s = document.querySelector('.message-view .message-stage')?.getBoundingClientRect()
      if (!p || !d || !s) return null
      const overlapDrawer = p.right > d.left + 2 && p.left < d.right - 2 && p.bottom > d.top + 2 && p.top < d.bottom - 2
      return { overlapDrawer, insideStage: p.left >= s.left && p.right <= s.right }
    })
    assert.ok(islandMetrics && !islandMetrics.overlapDrawer && islandMetrics.insideStage, `Island overlapped drawer or escaped stage: ${JSON.stringify(islandMetrics)}`)
    await call('view.shared', { enabled: false })
    pass(2, 'Shell boundary: SharedDrawer + AmbientFeedbackIsland coexist inside stage without overlap')

    // 2. Library >60 files + revisit cache (0 skeleton flash) + 400-line File Inspector gutter + empty folder + binary Quick Look + dirty-edit guard
    await page.locator('.company-navigation .library-view-trigger').click()
    const shelf = page.locator('.library-view')
    await expect(shelf).toBeVisible()
    await shelf.locator('[data-tree-id="root"]').click()
    await shelf.locator('.library-folder-card', { hasText: 'Aster' }).first().click()
    await expect(shelf.locator('.library-file-card').first()).toBeVisible({ timeout: 15_000 })
    const gridMetrics = await shelf.locator('.library-shelf-scroll').evaluate((el) => ({
      domCards: el.querySelectorAll('.library-file-card').length,
      scrollHeight: el.scrollHeight,
    }))
    assert.ok(
      gridMetrics.domCards >= 60 || gridMetrics.scrollHeight >= 1800,
      `Expected >=60 Library file cards or tall virtualized shelf (dom=${gridMetrics.domCards}, scrollH=${gridMetrics.scrollHeight})`,
    )

    // Revisit cache: step into empty folder then back with 0 .library-skeleton-grid flashes
    await installPerfObservers(page)
    const emptyFolderCard = shelf.locator('.library-folder-card[data-entry-name="empty-folder-probe"]')
    await emptyFolderCard.scrollIntoViewIfNeeded()
    await emptyFolderCard.click()
    await expect(shelf.locator('.library-empty-folder')).toBeVisible({ timeout: 15_000 })
    await page.evaluate(() => window.__benchResetFlashes?.())
    await shelf.locator('[data-shelf-back="true"]').click()
    await scrollToLibraryCard('large_inspector_400.ts')
    const revisitFlashes = await page.evaluate(() => window.__benchReadFlashes?.() || {})
    assert.equal(revisitFlashes.libraryFolderSkeletonCount || 0, 0, 'Library folder revisit must emit 0 .library-skeleton-grid flashes')
    pass(2, `Library scale & empty boundary: dom=${gridMetrics.domCards}, scrollH=${gridMetrics.scrollHeight}px and empty-folder state`)
    pass(2, 'Library cache boundary: folder revisit renders with 0 .library-skeleton-grid flashes')

    // Binary Quick Look boundary
    const binCard = await scrollToLibraryCard('archive_bundle.bin')
    await binCard.focus()
    await page.keyboard.press('Space')
    const ql = page.locator('.quicklook-dialog')
    await expect(ql).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(ql).toHaveCount(0)
    pass(2, 'Library boundary: binary Quick Look opens and closes cleanly on Escape')

    // 400-line File Inspector virtualized gutter sync
    const bigTs = await scrollToLibraryCard('large_inspector_400.ts')
    await bigTs.click()
    const inspect = page.locator('.library-inspect-shell')
    await expect(inspect).toBeVisible({ timeout: 20_000 })
    await expect(inspect.locator('.library-inspect-stats')).toContainText(/401L|400L|401 行|400 行/)
    await inspect.evaluate(() => {
      const ta = document.querySelector('.library-code-textarea')
      if (!ta) return
      ta.scrollTop = 240
      ta.dispatchEvent(new Event('scroll'))
    })
    await waitDoubleRaf(page)
    const gutterSync = await inspect.evaluate(() => {
      const ta = document.querySelector('.library-code-textarea')
      const gutter = document.querySelector('.library-code-gutter')
      if (!ta || !gutter) return null
      const track = gutter.querySelector('.library-code-gutter-track')
      const pre = gutter.querySelector('.library-code-gutter-pre')
      const nums = pre
        ? pre.textContent
            .trim()
            .split(/\s+/)
            .map(Number)
            .filter(Number.isFinite)
        : []
      return {
        taTop: ta.scrollTop,
        gutterTop: gutter.scrollTop,
        hasPre: Boolean(pre),
        trackHeight: track ? parseFloat(track.style.height || '0') || track.getBoundingClientRect().height : 0,
        maxLine: nums.length ? Math.max(...nums) : 0,
        legacyLines: gutter.children.length,
      }
    })
    assert.ok(gutterSync, 'Expected .library-code-textarea and .library-code-gutter')
    assert.ok(
      Math.abs(gutterSync.gutterTop - gutterSync.taTop) <= 2,
      `Expected gutter scrollTop synced with textarea (${JSON.stringify(gutterSync)})`,
    )
    if (gutterSync.hasPre) {
      assert.ok(
        gutterSync.trackHeight >= 400 * 18 && gutterSync.maxLine > 10,
        `Expected virtualized gutter track >= 7200px and shifted line numbers > 10, got ${JSON.stringify(gutterSync)}`,
      )
    } else {
      assert.ok(gutterSync.legacyLines >= 400, `Expected >=400 gutter lines, got ${JSON.stringify(gutterSync)}`)
    }
    await inspect.getByRole('button', { name: /^(Back to Folder|返回目录)$/ }).click()
    await expect(inspect).toHaveCount(0)
    pass(2, `Library boundary: 400-line File Inspector virtualized gutter sync (${JSON.stringify(gutterSync)})`)

    // Dirty-edit reload discard + Back auto-save guard in LibraryFileInspector
    const pyCard = await scrollToLibraryCard('spring_physics.ts')
    await pyCard.click()
    await expect(inspect).toBeVisible({ timeout: 20_000 })
    const codeTa = inspect.locator('.library-code-textarea')
    await expect(codeTa).toBeEnabled({ timeout: 10_000 })
    const originalTs = await codeTa.inputValue()
    await codeTa.fill(originalTs + '\n// dirty-guard-probe\n')
    await expect(inspect.locator('.library-studio-editor-dot')).toHaveAttribute('data-state', 'dirty')
    await expect(inspect.locator('.library-inspect-save-btn')).toBeEnabled()
    await inspect.locator('button[aria-label="Reload file"]').click()
    await expect(inspect.locator('.library-studio-editor-dot')).toHaveAttribute('data-state', 'saved', { timeout: 10_000 })
    assert.equal(await codeTa.inputValue(), originalTs, 'Reload file must discard unsaved dirty edits')
    // Now edit dirty and click Back to Folder -> auto-save guard persists edit cleanly
    await codeTa.fill(originalTs + '\n// dirty-back-autosave\n')
    await expect(inspect.locator('.library-studio-editor-dot')).toHaveAttribute('data-state', 'dirty')
    await inspect.getByRole('button', { name: /^(Back to Folder|返回目录)$/ }).click()
    await expect(inspect).toHaveCount(0)
    await (await scrollToLibraryCard('spring_physics.ts')).click()
    await expect(inspect).toBeVisible({ timeout: 20_000 })
    await expect(codeTa).toHaveValue(/dirty-back-autosave/, { timeout: 10_000 })
    await codeTa.fill(originalTs)
    await inspect.locator('.library-inspect-save-btn').click()
    await expect(inspect.locator('.library-studio-editor-dot')).toHaveAttribute('data-state', 'saved', { timeout: 10_000 })
    await inspect.getByRole('button', { name: /^(Back to Folder|返回目录)$/ }).click()
    await expect(inspect).toHaveCount(0)
    pass(2, 'Library boundary: LibraryFileInspector dirty-edit Reload discard and Back auto-save guard')

    // 3. Shell Tier 2: Spotlight empty-result, Esc modal precedence, live theme preview restore on Esc
    await page.keyboard.press(`${MOD_KEY}+k`)
    const spotlight = page.locator('.spotlight-dialog')
    await expect(spotlight).toBeVisible()
    await spotlight.locator('input').fill('zzzzz_nonexistent_query_xyz')
    await expect(spotlight.locator('.spotlight-row')).toHaveCount(0)
    await page.keyboard.press('Escape')
    await expect(spotlight).toHaveCount(0)
    pass(2, 'Shell boundary: Spotlight 0-match query shows 0 options and Escape closes cleanly')

    // Esc modal precedence: Cheatsheet modal blocks Mod+K Spotlight, and Escape dismisses Cheatsheet preserving view
    await page.keyboard.press(`${MOD_KEY}+/`)
    const cheatsheet = page.locator('.shortcuts-dialog[role="dialog"]')
    await expect(cheatsheet).toBeVisible()
    await page.keyboard.press(`${MOD_KEY}+k`)
    await expect(page.locator('.spotlight-dialog')).toHaveCount(0)
    await page.keyboard.press('Escape')
    await expect(cheatsheet).toHaveCount(0)
    await expect(shelf).toBeVisible()
    pass(2, 'Shell boundary: Esc modal precedence blocks Spotlight behind Cheatsheet and restores view cleanly')

    // Spotlight live theme preview reverts cleanly on Escape without persisting
    const themeBeforeEsc = await page.evaluate(() => document.documentElement.dataset.theme)
    await page.keyboard.press(`${MOD_KEY}+k`)
    await expect(spotlight).toBeVisible()
    await spotlight.locator('input').fill('Theme · Midnight')
    await expect(spotlight.locator('.spotlight-row').first()).toContainText(/Midnight/i)
    await page.keyboard.press('Escape')
    await expect(spotlight).toHaveCount(0)
    await expect.poll(() => page.evaluate(() => document.documentElement.dataset.theme), { timeout: 5_000 }).toBe(themeBeforeEsc)
    pass(2, 'Shell boundary: Spotlight Escape dismiss restores previewed theme and view state')

    // 4. Mission Tier 2: Empty Search, Outline Rail click-scroll, FindBar IME Esc, Narrow <=760px sidebar toggle + horizontal DB scroll
    await page.locator('.company-navigation .plan-view-trigger').click()
    const mission = page.locator('.mission-workspace')
    await expect(mission).toBeVisible()
    await expect(mission.locator('.app-shell')).toBeVisible({ timeout: 20_000 })
    await notebookCall('page.open', { pageId: seed.mission.mainPage.id })
    await expect(mission.locator('.page-title')).toHaveValue('Q4 Launch Architecture', { timeout: 15_000 })

    // Empty search in .search-modal
    await page.keyboard.press(`${MOD_KEY}+k`)
    const mSearch = mission.locator('.search-modal')
    await expect(mSearch).toBeVisible()
    await mSearch.locator('.search-input-wrap input').fill('__nonexistent_mission_page_xyz__')
    await expect(mSearch.locator('.search-result')).toHaveCount(0)
    await expect(mSearch.locator('.empty-state')).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(mSearch).toHaveCount(0)
    pass(2, 'Mission boundary: empty search in .search-modal renders EmptyState and Escape closes')

    // DocumentOutlineRail click-to-scroll heading navigation
    const pageScroll = mission.locator('.page-scroll').first()
    await pageScroll.evaluate((el) => {
      el.scrollTop = 0
    })
    const outlineRail = mission.locator('aside.mission-outline-rail[data-mission-outline="true"]')
    await expect(outlineRail).toBeVisible({ timeout: 10_000 })
    await outlineRail.hover()
    const outlineTarget = outlineRail.locator('.mission-outline-item', { hasText: /Keyboard Ergonomics/i }).first()
    await expect(outlineTarget).toBeVisible({ timeout: 10_000 })
    await outlineTarget.click()
    await expect
      .poll(() => pageScroll.evaluate((el) => el.scrollTop), { timeout: 5_000 })
      .toBeGreaterThan(20)
    pass(2, 'Mission boundary: DocumentOutlineRail click-to-scroll navigates to lower heading')

    // FindBar IME Escape isolation
    await mission.locator('.main-pane').click({ position: { x: 24, y: 120 } })
    await page.keyboard.press(`${MOD_KEY}+f`)
    await page.waitForTimeout(250)
    const findBar = mission.locator('.find-bar')
    if (!(await findBar.count())) {
      await page.evaluate((darwin) => {
        window.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'f', metaKey: darwin, ctrlKey: !darwin, bubbles: true, cancelable: true }),
        )
      }, process.platform === 'darwin')
    }
    await expect(findBar).toBeVisible({ timeout: 10_000 })
    await findBar.locator('input').evaluate((el) => {
      el.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', keyCode: 229, isComposing: true, bubbles: true, cancelable: true }),
      )
    })
    await page.waitForTimeout(150)
    await expect(findBar).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(findBar).toHaveCount(0)
    pass(2, 'Mission boundary: IME Escape (keyCode 229) keeps FindBar open; normal Escape closes it')

    // Narrow <=760px Mission sidebar toggle click + horizontal DB scroll
    await setViewport(740, 780)
    await notebookCall('page.open', { pageId: seed.mission.dbHostPage.id })
    await ensureDatabaseTableView(mission)
    const dbScrollMetrics = await mission.evaluate(() => {
      const main = document.querySelector('.mission-workspace .main-pane')
      const wrap = document.querySelector('.mission-workspace .database-table-wrap')
      const table = document.querySelector('.mission-workspace table.database-table')
      if (!main || !wrap || !table) return null
      const prev = wrap.scrollLeft
      wrap.scrollLeft = 100
      const moved = wrap.scrollLeft
      wrap.scrollLeft = prev
      return {
        mainOverflow: main.scrollWidth > main.clientWidth + 2,
        fontSize: parseFloat(getComputedStyle(table).fontSize || '0'),
        overflowX: getComputedStyle(wrap).overflowX,
        canScroll: wrap.scrollWidth <= wrap.clientWidth || moved > 0,
      }
    })
    assert.ok(
      dbScrollMetrics &&
        !dbScrollMetrics.mainOverflow &&
        dbScrollMetrics.fontSize >= 12 &&
        ['auto', 'scroll'].includes(dbScrollMetrics.overflowX) &&
        dbScrollMetrics.canScroll,
      `Wide DB horizontal scroll failed at 740x780: ${JSON.stringify(dbScrollMetrics)}`,
    )
    pass(2, 'Mission boundary: wide Database scrolls horizontally at 740x780 with fontSize >= 12 and 0 main overflow')

    const narrowToggle = mission
      .locator('header.topbar button[aria-label*="sidebar" i], header.topbar button[aria-label*="侧边栏"]')
      .first()
    await expect(narrowToggle).toBeVisible()
    await narrowToggle.click()
    await expect(mission.locator('.app-shell.drawer-open aside.sidebar.mission-sidebar-drawer')).toBeVisible({
      timeout: 10_000,
    })
    const collapseNarrowBtn = mission
      .locator('aside.sidebar.mission-sidebar-drawer button[aria-label*="Collapse sidebar" i], aside.sidebar.mission-sidebar-drawer button[aria-label*="收起侧边栏"]')
      .first()
    await collapseNarrowBtn.click()
    await expect(mission.locator('.app-shell.drawer-open')).toHaveCount(0, { timeout: 10_000 })
    await setViewport(1440, 900)
    pass(2, 'Mission boundary: <=760px narrow sidebar toggle opens and closes drawer cleanly')

    // 5. Reduced-motion ripple suppression (Message Tier 2 #5)
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await page.locator('.company-navigation .messages-view-trigger').click()
    const empRow = await scrollToSidebarContact(`.message-contact[data-employee="${empA.id}"]`)
    const box = await empRow.boundingBox()
    await page.mouse.move(box.x + box.width * 0.5, box.y + box.height * 0.5)
    await page.mouse.down()
    await expect(empRow.locator('.tg-ripple-wave')).toHaveCount(0)
    await page.mouse.up()
    await page.emulateMedia({ reducedMotion: 'no-preference' })
    pass(2, 'Message boundary: prefers-reduced-motion suppresses Telegram ripple wave')
  }

  // =========================================================================
  // TIER 3: Cross-Feature Pairwise Combinations
  // =========================================================================
  if (shouldRunTier(3)) {
    // 1. Dark ('black') × Narrow (740x780) × Zen Focus Mode × Back/Forward history
    await setTheme('black')
    await setViewport(740, 780)
    await call('view.open', { kind: 'messages', employee: empA.id })
    await expect(page.locator('.message-conversation .transcript')).toBeVisible({ timeout: 10_000 })
    await page.keyboard.press(`${MOD_KEY}+Shift+Backslash`)
    await expect(page.locator('.office-home')).toHaveAttribute('data-focus-mode', 'true')
    const focusGeom = await auditViewportGeometry(page, 'tier3-black-740-focus')
    assert.equal(focusGeom.documentOverflow, null, 'Tier 3 narrow dark Focus Mode must have zero document overflow')
    await page.keyboard.press(`${MOD_KEY}+Shift+Backslash`)
    await expect(page.locator('.office-home')).not.toHaveAttribute('data-focus-mode', 'true')
    pass(3, 'Pairwise: black theme × 740x780 × Zen Focus Mode toggle preserves zero overflow')

    // 2. Study Library (data-study-mode="true") <-> External Single-Pane (data-study-mode="false") without state leakage
    await setTheme('white')
    await setViewport(1440, 900)
    await page.keyboard.press(`${MOD_KEY}+1`)
    const shelf = page.locator('.library-view')
    await shelf.locator('[data-tree-id="reader:library"]').click()
    await shelf.locator('.library-file-card[data-entry-name="StudyPaper.pdf"]').click()
    const studio = page.locator('.library-studio-root')
    await expect(studio).toHaveAttribute('data-study-mode', 'true', { timeout: 20_000 })
    await studio.getByRole('button', { name: /^(Back to Library|返回资源库)$/ }).click()
    await shelf.locator('[data-tree-id="root"]').click()
    await shelf.locator('.library-folder-card', { hasText: 'Aster' }).first().click()
    await expect(shelf.locator('.library-file-card').first()).toBeVisible({ timeout: 15_000 })
    await (await scrollToLibraryCard('Q4_Systems_Review.pdf')).click()
    await expect(studio).toHaveAttribute('data-study-mode', 'false', { timeout: 20_000 })
    await expect(studio.locator('[data-studio-layout]')).toHaveCount(0)
    await expect(studio.locator('.library-studio-map')).toHaveCount(0)
    await studio.getByRole('button', { name: /^(Back to Library|返回资源库)$/ }).click()
    pass(3, 'Pairwise: Study Library multi-view <-> External PDF single-pane has zero state leakage')

    // 3. Mission Midnight × Compact (960x780) × Database Table/Calendar + Side Peek
    await setTheme('midnight')
    await setViewport(960, 780)
    await page.keyboard.press(`${MOD_KEY}+3`)
    const mission = page.locator('.mission-workspace')
    await expect(mission.locator('.app-shell')).toBeVisible({ timeout: 20_000 })
    await notebookCall('page.open', { pageId: seed.mission.dbHostPage.id })
    await ensureDatabaseTableView(mission)
    await mission.locator('.inline-database .view-tabs button').filter({ hasText: /Calendar/i }).first().click()
    await expect(mission.locator('.inline-database .calendar-weekdays')).toBeVisible()
    await ensureDatabaseTableView(mission)
    await notebookCall('page.open', { pageId: seed.mission.mainPage.id, mode: 'side' })
    await expect(mission.locator('.peek-panel')).toBeVisible()
    await page.keyboard.press('Escape')
    await setTheme('white')
    await setViewport(1440, 900)
    pass(3, 'Pairwise: midnight × 960x780 × Mission Database Calendar/Table + Side Peek')

    // 4. FloatingScrollDate geometric non-overlap across Channel, Group (.group-topic-bar + search), and Private chat (header + search) at 1440x900, 960x780, and 760x780
    const topicGroupId = seed.groups[1].id
    const chromeStripSelectors = [
      '.channel-reader-header',
      '.message-thread-header',
      '.message-header',
      '.chat-header',
      '.channel-source-tabs',
      '.group-topic-bar',
      '.conversation-search',
      '.channel-feed-search',
      '.channel-earlier-unread',
      '.channel-inline-error',
      '.message-pin-strip',
      '.message-selection-bar',
      '.group-context-note',
      '.pending-questions',
      '.agent-requests',
    ]

    const measureFloatingDateClearance = async ({
      label,
      paneSelector,
      scrollSelector,
      requiredSelectors = [],
    }) => {
      const pane = page.locator(paneSelector).first()
      await expect(pane).toBeVisible({ timeout: 15_000 })
      const scroller = pane.locator(scrollSelector).first()
      await expect(scroller).toBeVisible({ timeout: 15_000 })
      for (const reqSel of requiredSelectors) {
        await expect(pane.locator(reqSel).first(), `${label}: expected ${reqSel} to be visible`).toBeVisible({
          timeout: 10_000,
        })
      }

      await expect
        .poll(
          () => scroller.evaluate((el) => el.scrollHeight - el.clientHeight),
          { timeout: 15_000, message: `${label}: expected scrollable history >= 140px` },
        )
        .toBeGreaterThanOrEqual(140)

      // Allow any MotionStrip (e.g. .conversation-search) height animation to settle before measuring
      await page.waitForTimeout(200)

      // Sync FloatingScrollDate width metric after any viewport resize, then scroll up until data-visible="true"
      await scroller.evaluate((el) => {
        el.scrollTop = Math.max(0, el.scrollHeight - el.clientHeight)
        el.dispatchEvent(new Event('scroll'))
      })
      await waitDoubleRaf(page)

      const floatingDate = pane.locator('.floating-scroll-date').first()
      const fractions = [0.45, 0.35, 0.55, 0.25, 0.65, 0.15]
      for (const frac of fractions) {
        await scroller.evaluate((el, f) => {
          const maxScroll = Math.max(0, el.scrollHeight - el.clientHeight)
          el.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))
          el.scrollTop = Math.max(40, Math.round(maxScroll * f))
          el.dispatchEvent(new Event('scroll'))
        }, frac)
        await waitDoubleRaf(page)
        await page.waitForTimeout(40)
        const visibleAttr = await floatingDate.getAttribute('data-visible').catch(() => null)
        if (visibleAttr === 'true') break
      }

      await expect(
        floatingDate,
        `${label}: .floating-scroll-date must become data-visible="true" on scroll`,
      ).toHaveAttribute('data-visible', 'true', { timeout: 5_000 })
      await expect(floatingDate, `${label}: .floating-scroll-date must be visible`).toBeVisible({ timeout: 5_000 })

      const geom = await page.evaluate(
        ({ paneSel, stripSelectors, reqSelectors }) => {
          const root = document.querySelector(paneSel)
          const pill = root?.querySelector('.floating-scroll-date')
          if (!root || !pill) return null
          const pillSpan = pill.querySelector('span') ?? pill
          const dateRect = pillSpan.getBoundingClientRect()
          const pillRect = pill.getBoundingClientRect()
          const measuredTop = Math.min(dateRect.top, pillRect.top)
          const measuredBottom = Math.max(dateRect.bottom, pillRect.bottom)

          const strips = []
          for (const sel of stripSelectors) {
            for (const el of root.querySelectorAll(sel)) {
              const cs = getComputedStyle(el)
              if (cs.display === 'none' || cs.visibility === 'hidden') continue
              const r = el.getBoundingClientRect()
              if (r.width <= 0 || r.height <= 0) continue
              strips.push({
                selector: sel,
                top: Math.round(r.top * 100) / 100,
                bottom: Math.round(r.bottom * 100) / 100,
                height: Math.round(r.height * 100) / 100,
              })
            }
          }

          const requiredBoxes = {}
          for (const sel of reqSelectors) {
            const el = root.querySelector(sel)
            if (el) {
              const r = el.getBoundingClientRect()
              requiredBoxes[sel] = {
                top: Math.round(r.top * 100) / 100,
                bottom: Math.round(r.bottom * 100) / 100,
                width: Math.round(r.width * 100) / 100,
                height: Math.round(r.height * 100) / 100,
              }
            }
          }

          const headerBottom = strips.length ? Math.max(...strips.map((s) => s.bottom)) : 0
          return {
            dataVisible: pill.getAttribute('data-visible'),
            dateTop: Math.round(measuredTop * 100) / 100,
            dateBottom: Math.round(measuredBottom * 100) / 100,
            dateHeight: Math.round(dateRect.height * 100) / 100,
            headerBottom: Math.round(headerBottom * 100) / 100,
            clearance: Math.round((measuredTop - headerBottom) * 100) / 100,
            strips,
            requiredBoxes,
          }
        },
        { paneSel: paneSelector, stripSelectors: chromeStripSelectors, reqSelectors: requiredSelectors },
      )

      assert.ok(geom && geom.dateHeight > 0 && geom.strips.length > 0, `${label}: invalid floating-date geometry: ${JSON.stringify(geom)}`)
      for (const reqSel of requiredSelectors) {
        const box = geom.requiredBoxes[reqSel]
        assert.ok(box && box.width > 0 && box.height > 0, `${label}: missing bounding rect for ${reqSel}: ${JSON.stringify(geom)}`)
      }
      return geom
    }

    const floatingDateFailures = []
    const floatingDateSummary = []
    const viewportsToCheck = [
      [1440, 900],
      [960, 780],
      [760, 780],
    ]

    for (const [vpW, vpH] of viewportsToCheck) {
      await setViewport(vpW, vpH)

      // 4a. Channel (.channel-reader-header + .channel-source-tabs)
      await call('view.open', { kind: 'messages', channelId: tgChannelId })
      await expect(page.locator('.channel-conversation .channel-feed')).toHaveAttribute('aria-busy', 'false', {
        timeout: 15_000,
      })
      await expect(page.locator('.channel-conversation .channel-news-card').first()).toBeVisible({ timeout: 15_000 })
      const chGeom = await measureFloatingDateClearance({
        label: `Channel@${vpW}x${vpH}`,
        paneSelector: '.channel-conversation',
        scrollSelector: '.channel-feed',
        requiredSelectors: ['.channel-reader-header', '.channel-reader-header .message-thread-header', '.channel-source-tabs'],
      })
      floatingDateSummary.push(`Channel@${vpW}x${vpH}: dateTop=${chGeom.dateTop} vs headerBottom=${chGeom.headerBottom} (clearance=${chGeom.clearance}px)`)
      if (chGeom.dateTop < chGeom.headerBottom + 4) {
        floatingDateFailures.push(
          `Channel@${vpW}x${vpH}: dateRect.top=${chGeom.dateTop} < headerBottom+4=${chGeom.headerBottom + 4} (headerBottom=${chGeom.headerBottom}, clearance=${chGeom.clearance}px, strips=${JSON.stringify(chGeom.strips)})`,
        )
      }

      // 4b. Group with .group-topic-bar visible, and again with .conversation-search strip open
      await call('view.open', { kind: 'messages', chatId: topicGroupId })
      await expect(page.locator(`.group-conversation[data-group-id="${topicGroupId}"] .group-transcript`)).toHaveAttribute(
        'aria-busy',
        'false',
        { timeout: 15_000 },
      )
      await expect(
        page.locator(`.group-conversation[data-group-id="${topicGroupId}"] .group-message-row`).first(),
      ).toBeVisible({ timeout: 15_000 })
      const grpGeom = await measureFloatingDateClearance({
        label: `Group+Topics@${vpW}x${vpH}`,
        paneSelector: `.group-conversation[data-group-id="${topicGroupId}"]`,
        scrollSelector: '.group-transcript',
        requiredSelectors: ['.message-thread-header', '.group-topic-bar'],
      })
      floatingDateSummary.push(`Group+Topics@${vpW}x${vpH}: dateTop=${grpGeom.dateTop} vs headerBottom=${grpGeom.headerBottom} (clearance=${grpGeom.clearance}px)`)
      if (grpGeom.dateTop < grpGeom.headerBottom + 4) {
        floatingDateFailures.push(
          `Group+Topics@${vpW}x${vpH}: dateRect.top=${grpGeom.dateTop} < headerBottom+4=${grpGeom.headerBottom + 4} (headerBottom=${grpGeom.headerBottom}, clearance=${grpGeom.clearance}px, strips=${JSON.stringify(grpGeom.strips)})`,
        )
      }

      await page.locator(`.group-conversation[data-group-id="${topicGroupId}"] [data-message-search-trigger]`).click()
      const grpSearchGeom = await measureFloatingDateClearance({
        label: `Group+Topics+Search@${vpW}x${vpH}`,
        paneSelector: `.group-conversation[data-group-id="${topicGroupId}"]`,
        scrollSelector: '.group-transcript',
        requiredSelectors: ['.message-thread-header', '.group-topic-bar', '.conversation-search'],
      })
      floatingDateSummary.push(`Group+Topics+Search@${vpW}x${vpH}: dateTop=${grpSearchGeom.dateTop} vs headerBottom=${grpSearchGeom.headerBottom} (clearance=${grpSearchGeom.clearance}px)`)
      if (grpSearchGeom.dateTop < grpSearchGeom.headerBottom + 4) {
        floatingDateFailures.push(
          `Group+Topics+Search@${vpW}x${vpH}: dateRect.top=${grpSearchGeom.dateTop} < headerBottom+4=${grpSearchGeom.headerBottom + 4} (headerBottom=${grpSearchGeom.headerBottom}, clearance=${grpSearchGeom.clearance}px, strips=${JSON.stringify(grpSearchGeom.strips)})`,
        )
      }
      await page
        .locator(`.group-conversation[data-group-id="${topicGroupId}"] .conversation-search button[aria-label="Close conversation search"]`)
        .click()
      await expect(page.locator(`.group-conversation[data-group-id="${topicGroupId}"] .conversation-search`)).toHaveCount(0)

      // 4c. Private chat with header bar, and again with .conversation-search strip open
      await call('view.open', { kind: 'messages', employee: empA.id })
      await expect(page.locator('.message-conversation:not(.channel-conversation) .transcript')).toHaveAttribute('aria-busy', 'false', {
        timeout: 15_000,
      })
      await expect(page.locator('.message-conversation:not(.channel-conversation) .turn').first()).toBeVisible({ timeout: 15_000 })
      const privGeom = await measureFloatingDateClearance({
        label: `Private@${vpW}x${vpH}`,
        paneSelector: '.message-conversation:not(.channel-conversation)',
        scrollSelector: '.transcript',
        requiredSelectors: ['.message-thread-header'],
      })
      floatingDateSummary.push(`Private@${vpW}x${vpH}: dateTop=${privGeom.dateTop} vs headerBottom=${privGeom.headerBottom} (clearance=${privGeom.clearance}px)`)
      if (privGeom.dateTop < privGeom.headerBottom + 4) {
        floatingDateFailures.push(
          `Private@${vpW}x${vpH}: dateRect.top=${privGeom.dateTop} < headerBottom+4=${privGeom.headerBottom + 4} (headerBottom=${privGeom.headerBottom}, clearance=${privGeom.clearance}px, strips=${JSON.stringify(privGeom.strips)})`,
        )
      }

      await page.locator('.message-conversation:not(.channel-conversation) [data-message-search-trigger]').click()
      const privSearchGeom = await measureFloatingDateClearance({
        label: `Private+Search@${vpW}x${vpH}`,
        paneSelector: '.message-conversation:not(.channel-conversation)',
        scrollSelector: '.transcript',
        requiredSelectors: ['.message-thread-header', '.conversation-search'],
      })
      floatingDateSummary.push(`Private+Search@${vpW}x${vpH}: dateTop=${privSearchGeom.dateTop} vs headerBottom=${privSearchGeom.headerBottom} (clearance=${privSearchGeom.clearance}px)`)
      if (privSearchGeom.dateTop < privSearchGeom.headerBottom + 4) {
        floatingDateFailures.push(
          `Private+Search@${vpW}x${vpH}: dateRect.top=${privSearchGeom.dateTop} < headerBottom+4=${privSearchGeom.headerBottom + 4} (headerBottom=${privSearchGeom.headerBottom}, clearance=${privSearchGeom.clearance}px, strips=${JSON.stringify(privSearchGeom.strips)})`,
        )
      }
      await page.locator('.message-conversation:not(.channel-conversation) .conversation-search button[aria-label="Close conversation search"]').click()
      await expect(page.locator('.message-conversation:not(.channel-conversation) .conversation-search')).toHaveCount(0)
    }

    await setTheme('white')
    await setViewport(1440, 900)
    assert.equal(
      floatingDateFailures.length,
      0,
      `FloatingScrollDate overlapped top chrome strips (requires dateRect.top >= headerBottom + 4):\n- ${floatingDateFailures.join('\n- ')}`,
    )
    pass(3, `FloatingScrollDate >=4px below top chrome across 1440x900, 960x780, 760x780 for Channel, Group+Topics(+Search), and Private(+Search): ${floatingDateSummary.join(' | ')}`)
  }

  // =========================================================================
  // TIER 4: Realistic End-to-End Cross-View User Workflows (Scenarios 1-5)
  // =========================================================================
  if (shouldRunTier(4)) {
    // Workflow 1: Cross-View Research Synthesis (Message -> Library Quick Look -> Single-Pane PDF Save Copy -> MarginNote Study Studio -> Mission Page & DB -> Back History)
    await setViewport(1440, 900)
    await setTheme('light')
    await call('view.open', { kind: 'messages', employee: empA.id })
    await expect(page.locator('.message-conversation .transcript')).toBeVisible({ timeout: 10_000 })
    const codeCopyBtn = page.locator('.message-conversation .rich-code-block button.rich-code-copy').first()
    if (await codeCopyBtn.isVisible().catch(() => false)) {
      await codeCopyBtn.click()
      await expect(codeCopyBtn).toHaveAttribute('data-copied', 'true')
    } else {
      const turn = page.locator('.message-conversation .turn.assistant').last()
      await turn.hover()
      await turn.locator('.message-quick-btn[aria-label="Quick copy"]').click()
    }
    await page.keyboard.press(`${MOD_KEY}+1`)
    const shelf = page.locator('.library-view')
    await shelf.locator('[data-tree-id="root"]').click()
    await shelf.locator('.library-folder-card', { hasText: 'Aster' }).first().click()
    await expect(shelf.locator('.library-file-card').first()).toBeVisible({ timeout: 15_000 })

    // Quick Look (Space) on Q4_Systems_Review.pdf before opening single-pane PDF reader
    const extPdf = await scrollToLibraryCard('Q4_Systems_Review.pdf')
    await extPdf.focus()
    await page.keyboard.press('Space')
    const qlDialog = page.locator('.quicklook-dialog[role="dialog"]')
    await expect(qlDialog).toBeVisible({ timeout: 10_000 })
    await page.keyboard.press('Escape')
    await expect(qlDialog).toHaveCount(0)

    // Open single-pane PDF & Save Copy to Study Library
    await extPdf.click()
    const studio = page.locator('.library-studio-root')
    await expect(studio).toHaveAttribute('data-study-mode', 'false', { timeout: 20_000 })
    const saveCopyBtn = studio.locator('.library-studio-topbar button', { hasText: /Save Copy|Saved/i }).first()
    await expect(saveCopyBtn).toBeVisible({ timeout: 10_000 })
    if (await saveCopyBtn.isEnabled()) {
      await saveCopyBtn.click()
    }
    await expect(saveCopyBtn).toBeDisabled({ timeout: 20_000 })
    await expect(saveCopyBtn).toContainText(/Saved/i, { timeout: 20_000 })
    await studio.getByRole('button', { name: /^(Back to Library|返回资源库)$/ }).click()
    await expect(studio).toHaveCount(0)

    // MarginNote 3-view Study Studio + Root Note
    await shelf.locator('[data-tree-id="reader:library"]').click()
    await shelf.locator('.library-file-card[data-entry-name="StudyPaper.pdf"]').click()
    await expect(studio).toHaveAttribute('data-study-mode', 'true', { timeout: 20_000 })
    await expect(studio.locator('[data-studio-layout="split"]')).toBeVisible({ timeout: 20_000 })
    await studio.locator('[data-studio-layout="split"]').click()
    const openStudyBtn = studio.locator('button', { hasText: 'E2E Study Set' }).first()
    if (await openStudyBtn.isVisible().catch(() => false)) {
      await openStudyBtn.click()
    } else {
      const createForm = studio.locator('.mn-create-form')
      if (await createForm.isVisible().catch(() => false)) {
        await createForm.locator('input[name="title"]').fill('Tier 4 Study')
        await createForm.locator('button[type="submit"]').click()
      }
    }
    const rootNoteBtn = studio.locator('.mn-toolbar').getByRole('button', { name: /Root Note|新建根节点/i }).first()
    await expect(rootNoteBtn).toBeVisible({ timeout: 15_000 })
    await rootNoteBtn.click()
    await studio.locator('[data-qb-inspect="true"]').click()
    const cardInspector = page.locator('.mn-inspector')
    await expect(cardInspector).toBeVisible({ timeout: 10_000 })
    await cardInspector.locator('label.mn-field input').first().fill('Tier 4 Synthesis Card')
    await cardInspector.locator('label.mn-field input').first().press('Escape')
    await expect(cardInspector).toHaveCount(0)
    await studio.getByRole('button', { name: /^(Back to Library|返回资源库)$/ }).click()
    await expect(studio).toHaveCount(0)

    // Jump via Spotlight to Mission Page, verify Outline Rail, inspect DB, and navigate back via global header history
    await page.keyboard.press(`${MOD_KEY}+k`)
    const wfSpotlight = page.locator('.spotlight-dialog[role="dialog"]')
    await expect(wfSpotlight).toBeVisible()
    await wfSpotlight.locator('input').fill('q4launch')
    await expect(wfSpotlight.locator('.spotlight-row').first()).toContainText('Q4 Launch Architecture')
    await page.keyboard.press('Enter')
    await expect(wfSpotlight).toHaveCount(0)
    await expect(page.locator('.mission-workspace .page-title')).toHaveValue('Q4 Launch Architecture', { timeout: 15_000 })
    await expect(page.locator('.mission-workspace aside.mission-outline-rail')).toBeVisible({ timeout: 10_000 })
    // Guard against GlobalCommandPalette's delayed `act('view.select').then(() => notebook.call('page.open'))` clobbering dbHostPage
    await expect(async () => {
      const titleLoc = page.locator('.mission-workspace .page-title')
      if ((await titleLoc.inputValue().catch(() => '')) !== 'Delivery Tracker Hub') {
        await notebookCall('page.open', { pageId: seed.mission.dbHostPage.id })
      }
      await expect(titleLoc).toHaveValue('Delivery Tracker Hub', { timeout: 2_000 })
      await ensureDatabaseTableView(page.locator('.mission-workspace'))
      await page.waitForTimeout(250)
      await expect(titleLoc).toHaveValue('Delivery Tracker Hub', { timeout: 1_000 })
      await expect(page.locator('.mission-workspace .database-table')).toBeVisible({ timeout: 1_000 })
    }).toPass({ timeout: 15_000 })
    await waitDoubleRaf(page)
    await expect(page.locator('.header-history-btn[aria-label="Navigate back"]')).toBeEnabled({ timeout: 5_000 })
    await page.locator('.header-history-btn[aria-label="Navigate back"]').click()
    await expect(page.locator('.library-view:not([hidden])')).toBeVisible()
    pass(4, 'Workflow 1: Cross-View Research Synthesis (Message -> Quick Look -> Single-Pane Save Copy -> Study Studio -> Mission Page & DB -> Back)')

    // Workflow 2: High-Volume Workspace Navigation & Virtualized Browse
    await page.keyboard.press(`${MOD_KEY}+2`)
    const sidebar = page.locator('aside.message-sidebar')
    const msgSearch = sidebar.locator('.message-search input')
    await msgSearch.fill('Scale Room 01')
    const scaleRoomBtn = sidebar.locator('.message-contact', { hasText: 'Scale Room 01' }).first()
    await expect(scaleRoomBtn).toBeVisible({ timeout: 10_000 })
    await scaleRoomBtn.click()
    await expect(page.locator('.group-conversation .group-message-row').first()).toBeVisible({ timeout: 10_000 })
    await msgSearch.fill('Telegram')
    await sidebar.locator(`.message-contact[data-channel="${tgChannelId}"]`).first().click()
    await msgSearch.fill('')
    const chFeed = page.locator('.channel-feed')
    await expect(chFeed).toHaveAttribute('aria-busy', 'false', { timeout: 15_000 })
    const initialPostCount = await chFeed.locator('.channel-news-card').count()
    assert.ok(initialPostCount >= 24, `Expected >=24 initial channel posts, got ${initialPostCount}`)
    const loadMoreBtn = chFeed.locator('.channel-load-more').first()
    await expect(loadMoreBtn).toBeVisible({ timeout: 10_000 })
    await expect(async () => {
      const currentCount = await chFeed.locator('.channel-news-card').count()
      if (currentCount > initialPostCount) return
      if (await loadMoreBtn.isVisible().catch(() => false)) {
        await chFeed.evaluate((el) => {
          el.scrollTop = 0
          el.dispatchEvent(new Event('scroll'))
        })
        await waitDoubleRaf(page)
        if ((await loadMoreBtn.isVisible().catch(() => false)) && (await loadMoreBtn.isEnabled().catch(() => false))) {
          await loadMoreBtn.click({ timeout: 2_000 }).catch(() => {})
        }
      }
      await expect
        .poll(() => chFeed.locator('.channel-news-card').count(), { timeout: 5_000 })
        .toBeGreaterThan(initialPostCount)
    }).toPass({ timeout: 20_000 })
    await page.locator('.channel-source-tabs .channel-source-select[data-source-key]').first().click()
    await expect(chFeed).toHaveAttribute('aria-busy', 'false', { timeout: 15_000 })
    await page.locator('.channel-source-tabs .channel-all-sources').click()

    await page.keyboard.press(`${MOD_KEY}+1`)
    await shelf.locator('[data-tree-id="root"]').click()
    await shelf.locator('.library-folder-card', { hasText: 'Aster' }).first().click()
    await expect(shelf.locator('.library-file-card').first()).toBeVisible({ timeout: 15_000 })
    const designDir = shelf.locator('.library-folder-card[data-entry-name="design-specs"]')
    await designDir.click()
    await expect(shelf.locator('.library-file-card[data-entry-name="spec_01.md"]')).toBeVisible({ timeout: 15_000 })
    await shelf.locator('[data-shelf-back="true"]').click()
    await expect(shelf.locator('.library-folder-card[data-entry-name="design-specs"]')).toBeVisible({ timeout: 15_000 })
    await waitDoubleRaf(page)
    await expect(async () => {
      const inspectShell = page.locator('.library-inspect-shell')
      if (!(await inspectShell.isVisible().catch(() => false))) {
        if (await shelf.locator('.library-shelf-scroll').isVisible().catch(() => false)) {
          const bigFile = await scrollToLibraryCard('large_inspector_400.ts')
          await bigFile.click()
        }
      }
      await expect(inspectShell).toBeVisible({ timeout: 4_000 })
    }).toPass({ timeout: 20_000 })
    await page.locator('.library-inspect-shell').getByRole('button', { name: /^(Back to Folder|返回目录)$/ }).click()
    pass(4, 'Workflow 2: High-Volume Workspace Navigation & Virtualized Browse (>60 contacts/posts/files + 400L inspector)')

    // Workflow 3: Narrow-Viewport Multi-Theme Triage (740x780 Light + Dark)
    await setViewport(740, 780)
    await setTheme('light')
    await call('view.open', { kind: 'messages' })
    await expect(page.locator('.message-sidebar')).toBeVisible()
    const narrowMsgGeom = await auditViewportGeometry(page, 'wf3-light-740-messages')
    assert.equal(narrowMsgGeom.sidebarTimeMenuOverlaps.length, 0, '740x780 Message sidebar must have 0 time/menu overlaps')
    assert.equal(narrowMsgGeom.documentOverflow, null, '740x780 light Message must have 0 document overflow')

    await setTheme('sage')
    await page.keyboard.press(`${MOD_KEY}+1`)
    await shelf.locator('.library-view-toggle button').nth(1).click()
    await expect(shelf.locator('.library-list-table')).toBeVisible()
    const darkThumbs = await auditDarkLibraryThumbnails(page)
    assert.equal(darkThumbs.ok, true, `740x780 sage dark list thumbnails must pass: ${JSON.stringify(darkThumbs.failures)}`)
    await shelf.locator('.library-view-toggle button').nth(0).click()

    await page.keyboard.press(`${MOD_KEY}+3`)
    await expect(page.locator('.mission-workspace .app-shell')).toBeVisible({ timeout: 20_000 })
    await notebookCall('page.open', { pageId: seed.mission.dbHostPage.id })
    await ensureDatabaseTableView(page.locator('.mission-workspace'))
    await expect(page.locator('.mission-workspace .database-table')).toBeVisible({ timeout: 15_000 })
    const narrowMissionToggle = page
      .locator('.mission-workspace header.topbar button[aria-label*="sidebar" i], .mission-workspace header.topbar button[aria-label*="侧边栏"]')
      .first()
    await narrowMissionToggle.click()
    await expect(page.locator('.mission-workspace .app-shell.drawer-open aside.sidebar.mission-sidebar-drawer')).toBeVisible()
    await page
      .locator('.mission-workspace aside.sidebar.mission-sidebar-drawer button[aria-label*="Collapse sidebar" i], .mission-workspace aside.sidebar.mission-sidebar-drawer button[aria-label*="收起侧边栏"]')
      .first()
      .click()
    await expect(page.locator('.mission-workspace .app-shell.drawer-open')).toHaveCount(0)
    await setViewport(1440, 900)
    await setTheme('white')
    pass(4, 'Workflow 3: Narrow 740x780 Light & Dark (sage) triage across Message, Library List, and Mission DB')

    // Workflow 4: Keyboard-First Power Workflow & Modal Precedence
    await page.keyboard.press(`${MOD_KEY}+1`)
    await expect(page.locator('.library-view:not([hidden])')).toBeVisible()
    await page.keyboard.press(`${MOD_KEY}+2`)
    await expect(page.locator('.message-view:not([hidden])')).toBeVisible()
    await page.keyboard.press(`${MOD_KEY}+3`)
    await expect(page.locator('.mission-workspace:not([hidden])')).toBeVisible()
    await page.keyboard.press(`${MOD_KEY}+k`)
    const spot = page.locator('.spotlight-dialog')
    await expect(spot).toBeVisible()
    await spot.locator('input').fill('Q4 Launch Architecture')
    await expect(spot.locator('.spotlight-row').first()).toContainText('Q4 Launch Architecture')
    await page.keyboard.press('Enter')
    await expect(spot).toHaveCount(0)
    await expect(page.locator('.mission-workspace .page-title')).toHaveValue('Q4 Launch Architecture', { timeout: 15_000 })
    await page.keyboard.press(`${MOD_KEY}+/`)
    await expect(page.locator('.shortcuts-dialog')).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(page.locator('.shortcuts-dialog')).toHaveCount(0)
    await page.keyboard.press(`${MOD_KEY}+Shift+Backslash`)
    await expect(page.locator('.office-home')).toHaveAttribute('data-focus-mode', 'true')
    await page.locator('.ambient-feedback-pill .ambient-feedback-action').click()
    await expect(page.locator('.office-home')).not.toHaveAttribute('data-focus-mode', 'true')
    await page.locator('.mission-workspace .main-pane').click({ position: { x: 24, y: 120 } })
    await page.keyboard.press(`${MOD_KEY}+f`)
    const wfFindBar = page.locator('.mission-workspace .find-bar')
    if (!(await wfFindBar.count())) {
      await page.evaluate((darwin) => {
        window.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'f', metaKey: darwin, ctrlKey: !darwin, bubbles: true, cancelable: true }),
        )
      }, process.platform === 'darwin')
    }
    await expect(wfFindBar).toBeVisible({ timeout: 10_000 })
    await wfFindBar.locator('input').evaluate((el) => {
      el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', keyCode: 229, isComposing: true, bubbles: true, cancelable: true }))
    })
    await expect(wfFindBar).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(wfFindBar).toHaveCount(0)
    pass(4, 'Workflow 4: Keyboard-First Power Workflow & Modal Precedence (Mod+1/2/3, Spotlight, Cheatsheet, Zen Focus, IME Esc)')

    // Workflow 5: Multi-Modal Communication & Drag-Drop Media Flow
    await page.keyboard.press(`${MOD_KEY}+2`)
    await (await scrollToSidebarContact(`.message-contact[data-employee="${empA.id}"]`)).click()
    await expect(page.locator('.message-conversation .transcript')).toBeVisible({ timeout: 10_000 })
    await page.locator('.conversation-dialog').evaluate((el) => {
      const dt = new DataTransfer()
      dt.items.add(new File(['wf5'], 'wf5-drop.png', { type: 'image/png' }))
      el.dispatchEvent(new DragEvent('dragenter', { bubbles: true, cancelable: true, dataTransfer: dt }))
    })
    await expect(page.locator('.chat-drop-overlay')).toBeVisible()
    await page.locator('.conversation-dialog').evaluate((el) => {
      const dt = new DataTransfer()
      dt.items.add(new File(['wf5'], 'wf5-drop.png', { type: 'image/png' }))
      el.dispatchEvent(new DragEvent('dragleave', { bubbles: true, cancelable: true, dataTransfer: dt }))
    })
    await expect(page.locator('.chat-drop-overlay')).toHaveCount(0)

    const wfTurn = page.locator('.message-conversation .turn.assistant').last()
    await wfTurn.hover()
    await wfTurn.getByRole('button', { name: 'Quick react 👍', exact: true }).click()
    await expect(wfTurn.locator('.message-reaction')).toContainText('👍')
    await wfTurn.locator('.message-options-trigger').click()
    await page.getByRole('menuitem', { name: /Hide for me/i }).click()
    await expect(page.locator('.message-hidden').last()).toBeVisible()
    await page.locator('.message-hidden').last().getByRole('button', { name: /Show message/i }).click()
    await expect(page.locator('.message-hidden')).toHaveCount(0)

    await msgSearch.fill('Product Room')
    await sidebar.locator(`.message-contact[data-chat="${seed.groups[0].id}"]`).first().click()
    await msgSearch.fill('')
    const wfGroupTa = page.locator('.group-composer textarea')
    await wfGroupTa.fill('Y'.repeat(245))
    await expect(page.locator('.composer-char-counter')).toHaveText('245')
    await wfGroupTa.fill('')

    await msgSearch.fill('Telegram')
    await sidebar.locator(`.message-contact[data-channel="${tgChannelId}"]`).first().click()
    await msgSearch.fill('')
    await expect(chFeed.locator('.channel-news-card').first()).toBeVisible({ timeout: 15_000 })
    await page.locator('.channel-source-tabs .channel-source-select[data-source-key]').first().click()
    await page.locator('.channel-source-tabs .channel-all-sources').click()
    await chFeed.evaluate((el) => {
      el.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))
      el.scrollTop = Math.round((el.scrollHeight - el.clientHeight) * 0.4)
      el.dispatchEvent(new Event('scroll'))
    })
    await expect(page.locator('.channel-conversation .floating-scroll-date')).toHaveAttribute('data-visible', 'true')
    pass(4, 'Workflow 5: Multi-Modal Communication & Drag-Drop Media Flow (DM -> Drop Overlay -> React/Undo -> Group 240+ -> Channel Float Date)')
  }

  await assertHiddenWindows()
  assert.deepEqual(errors, [], `Unexpected page errors: ${errors.join('; ')}`)
  console.log(`\nALL ${checks.length} 4-TIER E2E UX SUITE CHECKS PASSED (${web ? 'web' : 'desktop'})`)
} finally {
  await ctx?.cleanClose().catch(() => {})
}
