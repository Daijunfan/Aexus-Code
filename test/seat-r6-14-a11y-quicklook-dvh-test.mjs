// Round 6 Seat 14 Regression Suite — Nested Interactive A11y, QuickLook Media Auth & 100dvh/--web-vh/--aexus-vh Parity
// Covers: R6-UI-02 (LibraryQuickLookSidebar), R6-UI-03 (Library/BotChannel A11y), R6-UI-05 & R7-CSS-01/02 (100dvh / --web-vh / --aexus-vh)
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { build } from 'esbuild'
import { chromium, expect } from '@playwright/test'
import { WebSocketServer } from 'ws'

const ROOT = path.resolve(import.meta.dirname, '..')
const RENDERER = path.join(ROOT, 'src/renderer/src')

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'aexus-seat-r6-14-'))
const isolatedHome = path.join(tempRoot, 'home')
fs.mkdirSync(isolatedHome, { recursive: true })
process.env.AEXUS_BOT_HOME = isolatedHome
process.env.AEXUS_BOT_HIDDEN = '1'

const checks = []
function pass(label) {
  checks.push(label)
  console.log(`PASS [seat-r6-14] ${label}`)
}

function countLoc(relPath) {
  const full = path.join(ROOT, relPath)
  assert.ok(fs.existsSync(full), `Expected file to exist: ${relPath}`)
  const raw = fs.readFileSync(full, 'utf8')
  const parts = raw.split(/\r?\n/)
  return raw.endsWith('\n') ? parts.length - 1 : parts.length
}

async function freePort() {
  const probe = net.createServer()
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve))
  const port = probe.address().port
  await new Promise((resolve) => probe.close(resolve))
  return port
}

function verifyStaticContracts() {
  const budgets = [
    ['src/renderer/src/library/LibraryQuickLookSidebar.tsx', 750],
    ['src/renderer/src/library/LibraryShelfItems.tsx', 300],
    ['src/renderer/src/library/LibrarySubfolderItems.tsx', 320],
    ['src/renderer/src/components/bots/BotChannelBoardGrid.tsx', 750],
    ['src/renderer/src/components/bots/ChatSkillBadges.tsx', 750],
  ]
  for (const [relPath, maxLoc] of budgets) {
    const loc = countLoc(relPath)
    assert.ok(loc <= maxLoc, `${relPath} must remain <= ${maxLoc} LOC (got ${loc})`)
  }

  const qlSrc = fs.readFileSync(
    path.join(ROOT, 'src/renderer/src/library/LibraryQuickLookSidebar.tsx'),
    'utf8',
  )
  assert.doesNotMatch(qlSrc, /\bsessionStorage\b/, 'LibraryQuickLookSidebar.tsx must not read sessionStorage directly')
  assert.doesNotMatch(qlSrc, /\b62vh\b/, 'LibraryQuickLookSidebar.tsx must not use raw 62vh')
  assert.match(qlSrc, /\bbuildWebDownloadUrl\b/, 'LibraryQuickLookSidebar.tsx must use buildWebDownloadUrl')
  assert.match(qlSrc, /\bfetchWebAuthorized\b/, 'LibraryQuickLookSidebar.tsx must use fetchWebAuthorized')
  assert.match(
    qlSrc,
    /min\(62dvh,\s*calc\(var\(--web-vh,\s*100dvh\)\s*\*\s*0\.62\)\)/,
    'LibraryQuickLookSidebar.tsx video maxHeight must use min(62dvh, calc(var(--web-vh, 100dvh) * 0.62))',
  )

  const baseCssSrc = fs.readFileSync(path.join(ROOT, 'src/renderer/src/styles/base.css'), 'utf8')
  assert.doesNotMatch(baseCssSrc, /\b100vh\b/, 'src/renderer/src/styles/base.css must not contain raw 100vh')
  if (baseCssSrc.includes('--aexus-vh')) {
    assert.match(
      baseCssSrc,
      /var\(--web-vh,\s*100dvh\)/,
      'src/renderer/src/styles/base.css must derive standalone --aexus-vh from var(--web-vh, 100dvh)',
    )
  }

  const cssFiles = [
    'src/renderer/src/styles/workbench.css',
    'src/renderer/src/styles/panels.css',
    'src/renderer/src/styles/message-management.css',
    'src/renderer/src/styles/group-chat.css',
  ]
  for (const relCss of cssFiles) {
    const cssSrc = fs.readFileSync(path.join(ROOT, relCss), 'utf8')
    assert.doesNotMatch(cssSrc, /\b100vh\b/, `${relCss} must not contain raw 100vh`)
    assert.match(
      cssSrc,
      /var\(--(?:aexus|web)-vh(?:,\s*[^)]+)?\)/,
      `${relCss} must use var(--(aexus|web)-vh, 100dvh) viewport token`,
    )
  }

  const archOut = execFileSync(process.execPath, [path.join(ROOT, 'test/architecture-boundaries-test.mjs')], {
    cwd: ROOT,
    encoding: 'utf8',
  })
  const archJson = JSON.parse(archOut)
  assert.deepEqual(archJson.after?.cycles, [], 'architecture-boundaries-test.mjs must report cycles: []')

  pass('Static LOC budgets, QuickLook transport imports, zero raw 100vh/62vh, and zero cycles verified')
}

async function runA11yAndDvhComponentSuite(browser) {
  const bundleDir = path.join(tempRoot, 'a11y-bundle')
  fs.mkdirSync(bundleDir, { recursive: true })

  const mainCssImports = [
    ...fs.readFileSync(path.join(RENDERER, 'main.tsx'), 'utf8').matchAll(/import\s+(['"])([^'"]+\.css)\1/g),
  ]
    .map(([, , file]) => `import ${JSON.stringify(file.startsWith('.') ? path.resolve(RENDERER, file) : file)}`)
    .join('\n')

  const harnessSource = `
    import React, { useRef, useState } from 'react'
    import { createRoot } from 'react-dom/client'
    import { setInterfaceLanguage } from './i18n'
    import { syncAppStore } from './state/appStore'
    import { RootFolderCardItem, SubfolderEntryCardItem } from './library/LibraryShelfItems'
    import { LibraryQuickLookStageBody, LibraryQuickLookFooter } from './library/LibraryQuickLookSidebar'
    import { BotChannelBoardGrid } from './components/bots/BotChannelBoardGrid'
    import { ChatSkillBadges, ChatSkillChips } from './components/bots/ChatSkillBadges'
    ${mainCssImports}
    import './styles/library-native.css'
    import './styles/library-modals.css'
    import './styles/settings-library-craft.css'
    import './styles/channel-posts.css'
    import './styles/channels.css'
    import './styles/chats-skills.css'
    import './styles/workbench.css'
    import './styles/panels.css'
    import './styles/message-management.css'
    import './styles/group-chat.css'

    setInterfaceLanguage('en')

    const SAMPLE_EMP = {
      id: 'emp-architect',
      title: 'Claude Architect',
      role: 'Staff Reviewer',
      engine: 'claude',
      avatar: 'cat',
      color: 'ocean',
      cwd: '/tmp/architect',
      createdAt: 1700000000000,
    }

    syncAppStore({
      revision: 1,
      sessions: [SAMPLE_EMP],
      preferences: { language: 'en', theme: 'white', shellTheme: 'light', pageZoom: 1 },
    })

    const SAMPLE_HOST = {
      id: 'host-gpu-1',
      name: 'A100 Node 01',
      host: '10.0.1.10',
      port: 22,
      username: 'ubuntu',
      os: 'linux',
      status: { connected: true },
    }

    const HOST_CARD = {
      id: 'host:host-gpu-1',
      section: 'hosts',
      variety: 'host',
      title: 'A100 Node 01',
      subtitle: '10.0.1.10',
      host: SAMPLE_HOST,
      count: 14,
    }

    const DIR_ENTRY = {
      id: 'dir:reports',
      name: 'reports',
      title: 'reports',
      kind: 'folder',
      directory: true,
      fileCount: 6,
      modifiedAt: Date.now() - 30_000,
      storage: 'local',
      location: { asset: 'shared', path: 'reports' },
    }

    const VIDEO_ENTRY = {
      id: 'file:demo.mp4',
      name: 'demo.mp4',
      title: 'demo.mp4',
      kind: 'video',
      directory: false,
      bytes: 4096,
      modifiedAt: Date.now() - 10_000,
      storage: 'local',
      location: { asset: 'shared', path: 'demo.mp4' },
    }

    const BOT_GROUP = {
      id: 'grp-a11y-1',
      name: 'Architecture Review Channel',
      kind: 'channel',
      ownerId: SAMPLE_EMP.id,
      memberIds: [SAMPLE_EMP.id],
      members: [{ id: SAMPLE_EMP.id, title: SAMPLE_EMP.title, conversationRole: 'owner' }],
      unread: false,
      readSequence: 2,
      revision: 1,
      createdAt: 1700000000000,
      updatedAt: 1700000010000,
    }

    const BOT_MESSAGES = [
      {
        id: 'bot-post-1',
        sequence: 1,
        createdAt: 1700000005000,
        author: { kind: 'agent', employeeId: SAMPLE_EMP.id },
        authorName: SAMPLE_EMP.title,
        text: '# A11y Audit Summary\\n\\nAll interactive controls are non-nested sibling buttons.',
        attachments: [],
      },
      {
        id: 'bot-post-2',
        sequence: 2,
        createdAt: 1700000008000,
        author: { kind: 'agent', employeeId: SAMPLE_EMP.id },
        authorName: SAMPLE_EMP.title,
        text: '# Viewport Tokens\\n\\nModals respond cleanly to dynamic viewport height tokens.',
        attachments: [],
      },
    ]

    const SAMPLE_SKILLS = [
      {
        id: 'sk-a11y',
        slug: 'a11y-audit',
        name: 'A11y Audit',
        accent: 'indigo',
        instructions: 'Verify zero button-in-button or button-in-option.',
      },
    ]

    function Harness() {
      const [events, setEvents] = useState([])
      const [selectedId, setSelectedId] = useState(HOST_CARD.id)
      const lastNavRef = useRef(0)
      const scrollRef = useRef(null)

      const record = (ev) => setEvents((prev) => [...prev, ev])
      window.__r6Seat14 = {
        getEvents: () => events,
        clearEvents: () => setEvents([]),
      }

      return (
        <div className="aexus-bot-root" data-host-mode="standalone" style={{ minHeight: '100%', height: 'auto', overflow: 'visible' }}>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 16, padding: 16 }}>
            <section className="library-view" data-tone="light">
              <div className="library-shelf-grid is-root-shelf" id="root-shelf-host">
                <RootFolderCardItem
                  card={HOST_CARD}
                  isSelected={selectedId === HOST_CARD.id}
                  onSelect={(id) => { setSelectedId(id); record('selectRoot:' + id) }}
                  onOpen={(c) => record('openRoot:' + c.id)}
                  onKeyDown={(e, c) => {
                    if (e.target !== e.currentTarget) return
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault()
                      record('keyOpenRoot:' + c.id)
                    }
                  }}
                  onEditHost={(h) => record('editHost:' + h.id)}
                  onHostPermissions={(h) => record('permHost:' + h.id)}
                />
              </div>

              <div className="library-shelf-grid" id="subfolder-shelf-host" style={{ marginTop: 12 }}>
                <SubfolderEntryCardItem
                  entry={DIR_ENTRY}
                  index={0}
                  isSelected={selectedId === DIR_ENTRY.id}
                  ownerEmp={null}
                  remoteHostForChip={null}
                  lastFolderNavAtRef={lastNavRef}
                  onSelect={(id) => setSelectedId(id)}
                  onOpenEntry={(e) => record('openSub:' + e.id)}
                  onQuickLookEntry={(e) => record('qlSub:' + e.id)}
                  onKeyDown={(ev, e) => {
                    if (ev.target !== ev.currentTarget) return
                    if (ev.key === 'Enter') {
                      ev.preventDefault()
                      record('keyOpenSub:' + e.id)
                    }
                  }}
                  onRenameEntry={(e) => record('renameSub:' + e.id)}
                  onTrashEntry={(e) => record('trashSub:' + e.id)}
                  showToast={() => {}}
                />
                <SubfolderEntryCardItem
                  entry={VIDEO_ENTRY}
                  index={1}
                  isSelected={selectedId === VIDEO_ENTRY.id}
                  ownerEmp={null}
                  remoteHostForChip={null}
                  lastFolderNavAtRef={lastNavRef}
                  onSelect={(id) => setSelectedId(id)}
                  onOpenEntry={(e) => record('openSub:' + e.id)}
                  onQuickLookEntry={(e) => record('qlSub:' + e.id)}
                  onKeyDown={(ev, e) => {
                    if (ev.target !== ev.currentTarget) return
                    if (ev.key === ' ') {
                      ev.preventDefault()
                      record('keyQlSub:' + e.id)
                    } else if (ev.key === 'Enter') {
                      ev.preventDefault()
                      record('keyOpenSub:' + e.id)
                    }
                  }}
                  onRenameEntry={(e) => record('renameSub:' + e.id)}
                  onTrashEntry={(e) => record('trashSub:' + e.id)}
                  showToast={() => {}}
                />
              </div>
            </section>

            <section id="quicklook-host" className="quicklook-dialog" style={{ position: 'relative', width: 520 }}>
              <LibraryQuickLookStageBody
                entry={VIDEO_ENTRY}
                preview={{ kind: 'video', src: 'blob:synthetic-preview', ownedBlob: true }}
                isPhotoEntry={false}
                isMarkdownEntry={false}
                isTextEntry={false}
                imageZoom="fit"
                fullPath="demo.mp4"
                onToggleImageZoom={() => {}}
                onImageDimensions={() => {}}
              />
              <LibraryQuickLookFooter
                entry={VIDEO_ENTRY}
                fileCount={2}
                previewKind="video"
                copiedContent={false}
                copiedPath={false}
                onOpenFull={() => record('qlOpenFull')}
                onCopyContent={() => {}}
                onCopyPath={() => {}}
              />
            </section>

            <section id="bot-board-host" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              <div id="skill-badges-host">
                <ChatSkillChips
                  skills={SAMPLE_SKILLS}
                  isZh={false}
                  onInspect={(s) => record('inspectChip:' + s.slug)}
                  onRemove={(s) => record('removeChip:' + s.slug)}
                />
                <ChatSkillBadges skills={SAMPLE_SKILLS} isZh={false} theme="light" />
              </div>

              <div ref={scrollRef} className="channel-feed" style={{ maxHeight: 380, overflowY: 'auto' }}>
                <BotChannelBoardGrid
                  messages={BOT_MESSAGES}
                  group={BOT_GROUP}
                  conversation={'group:' + BOT_GROUP.id}
                  savedIds={new Set(['bot-post-1'])}
                  columns={2}
                  scrollRef={scrollRef}
                  onOpen={(m) => record('openPost:' + m.id)}
                  onFilterAuthor={(empId) => record('filterAuthor:' + empId)}
                />
              </div>
            </section>

            <div id="dvh-probe-host" style={{ display: 'flex', gap: 8 }}>
              <div id="probe-group-base" className="group-editor" />
              <div id="probe-group-editor" className="group-editor group-creation-dialog" />
              <div id="probe-conv-dialog" className="conversation-dialog" />
              <div id="probe-conv-controls" className="conversation-controls-dialog" />
            </div>
          </div>
          <div className="aexus-bot-portal-host" />
        </div>
      )
    }

    createRoot(document.getElementById('root')).render(<Harness />)
  `

  const outfile = path.join(bundleDir, 'harness.js')
  await build({
    stdin: { contents: harnessSource, resolveDir: RENDERER, loader: 'tsx' },
    bundle: true,
    outfile,
    jsx: 'automatic',
    define: { __APP_VERSION__: '"0.58.1"' },
    loader: {
      '.woff': 'dataurl',
      '.woff2': 'dataurl',
      '.ttf': 'dataurl',
      '.svg': 'dataurl',
      '.png': 'dataurl',
      '.jpg': 'dataurl',
      '.jpeg': 'dataurl',
      '.webp': 'dataurl',
    },
    logLevel: 'silent',
  })

  const page = await browser.newPage({ viewport: { width: 1360, height: 860 } })
  const pageErrors = []
  page.on('pageerror', (err) => pageErrors.push(err.message))

  try {
    await page.route('https://seat-r6-14-a11y.test/', (route) =>
      route.fulfill({
        contentType: 'text/html',
        body: '<!doctype html><html data-client-mode="web" data-theme="white"><body><div id="root"></div></body></html>',
      }),
    )
    await page.goto('https://seat-r6-14-a11y.test/')
    await page.evaluate(() => {
      window.agents = {
        mode: 'web',
        platform: 'macos',
        filePath: () => '',
        rendererReady: () => {},
        openExternal: async () => {},
        onUiRequest: () => () => {},
        answerUi: () => {},
        onEvent: () => () => {},
        call: async () => ({}),
      }
    })
    const cssOut = outfile.replace(/\.js$/, '.css')
    if (fs.existsSync(cssOut)) {
      await page.addStyleTag({ path: cssOut })
    }
    await page.addScriptTag({ path: outfile })

    await expect(page.locator('#root-shelf-host .library-folder-card')).toBeVisible()
    await expect(page.locator('#bot-board-host .bot-channel-board-card').first()).toBeVisible()

    // 1. Verify ZERO nested interactive elements across all Library + BotChannel + ChatSkill components
    const nestedAudit = await page.evaluate(() => {
      const selectors = [
        '[role="button"] button',
        '[role="option"] button',
        'button button',
        'button [role="button"]',
      ]
      const violations = []
      for (const sel of selectors) {
        for (const el of document.querySelectorAll(sel)) {
          violations.push({ selector: sel, html: el.outerHTML.slice(0, 160) })
        }
      }
      const rootCard = document.querySelector('#root-shelf-host .library-folder-card')
      const directChildClasses = rootCard
        ? Array.from(rootCard.children).map((c) => c.className)
        : []
      return { violations, directChildClasses }
    })
    assert.deepEqual(
      nestedAudit.violations,
      [],
      `Expected 0 nested interactive elements, found: ${JSON.stringify(nestedAudit.violations)}`,
    )
    for (const expectedCls of [
      'library-card-primary-btn',
      'library-folder-stage',
      'library-host-dot',
      'library-card-actions',
      'library-card-title',
      'library-card-subtitle',
      'library-card-meta',
    ]) {
      assert.ok(
        nestedAudit.directChildClasses.some((cls) => String(cls).includes(expectedCls)),
        `Expected .library-folder-card direct child .${expectedCls}, got ${JSON.stringify(nestedAudit.directChildClasses)}`,
      )
    }

    // 2. Verify RootFolderCardItem click-to-open, sibling action button isolation, and keyboard activation
    await page.locator('#root-shelf-host .library-folder-card').click()
    let events = await page.evaluate(() => window.__r6Seat14.getEvents())
    assert.equal(
      events.filter((e) => e === 'openRoot:host:host-gpu-1').length,
      1,
      `Clicking .library-folder-card must fire onOpen exactly once: ${JSON.stringify(events)}`,
    )

    await page.evaluate(() => window.__r6Seat14.clearEvents())
    const rootPrimaryBtn = page.locator('#root-shelf-host .library-folder-card > button.library-card-primary-btn')
    await rootPrimaryBtn.focus()
    await page.keyboard.press('Enter')
    await page.locator('#root-shelf-host .library-card-actions button[aria-label="Edit Host"]').click({ force: true })
    events = await page.evaluate(() => window.__r6Seat14.getEvents())
    assert.ok(events.includes('keyOpenRoot:host:host-gpu-1'), 'Keyboard Enter on root card primary button must activate')
    assert.ok(events.includes('editHost:host-gpu-1'), 'Clicking sibling Edit Host button must fire onEditHost')
    assert.ok(!events.includes('openRoot:host:host-gpu-1'), 'Edit Host button must not trigger outer card open')

    // 3. Verify SubfolderEntryCardItem keyboard QuickLook / Open and sibling EntryActions isolation
    await page.evaluate(() => window.__r6Seat14.clearEvents())
    const subVideoBtn = page.locator(
      '#subfolder-shelf-host .library-file-card[data-entry-name="demo.mp4"] > button.library-card-primary-btn',
    )
    await subVideoBtn.focus()
    await page.keyboard.press(' ')
    await page
      .locator('#subfolder-shelf-host .library-file-card[data-entry-name="demo.mp4"] .library-card-actions button[aria-label="Rename"]')
      .click({ force: true })
    events = await page.evaluate(() => window.__r6Seat14.getEvents())
    assert.ok(events.includes('keyQlSub:file:demo.mp4'), 'Space on subfolder file primary button must trigger Quick Look')
    assert.ok(events.includes('renameSub:file:demo.mp4'), 'Rename action button must fire onRenameEntry')
    assert.ok(!events.includes('openSub:file:demo.mp4'), 'Rename action button must not trigger file open')

    // 4. Verify ChatSkillBadges & ChatSkillChips keyboard modal dialog + sibling remove button independence
    await page.evaluate(() => window.__r6Seat14.clearEvents())
    const skillPillBtn = page.locator('#skill-badges-host .chats-sent-skill-pill').first()
    await skillPillBtn.focus()
    await page.keyboard.press('Enter')
    await expect(page.locator('.chats-skill-inspect-card[role="dialog"]')).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(page.locator('.chats-skill-inspect-card[role="dialog"]')).toHaveCount(0)

    const chipRemoveBtn = page.locator('#skill-badges-host [data-skill-chip-remove="a11y-audit"]')
    await chipRemoveBtn.focus()
    await page.keyboard.press('Enter')
    events = await page.evaluate(() => window.__r6Seat14.getEvents())
    assert.ok(events.includes('removeChip:a11y-audit'), 'Enter on sibling remove button must fire onRemove')
    assert.ok(!events.includes('inspectChip:a11y-audit'), 'Remove button must not fire sibling inspect button')

    // 5. Verify BotChannelBoardGrid sibling post-open vs author-filter buttons keyboard independence
    await page.evaluate(() => window.__r6Seat14.clearEvents())
    const card1 = page.locator('#bot-board-host .bot-channel-board-card[data-news-id="bot-post-1"]')
    const postOpenBtn = card1.locator('button.channel-post-open')
    const authorBtn = card1.locator('button.channel-post-author')
    await postOpenBtn.focus()
    await page.keyboard.press('Enter')
    await authorBtn.focus()
    await page.keyboard.press('Enter')
    events = await page.evaluate(() => window.__r6Seat14.getEvents())
    assert.equal(events.filter((e) => e === 'openPost:bot-post-1').length, 1, 'Enter on .channel-post-open must open post once')
    assert.equal(
      events.filter((e) => e === 'filterAuthor:emp-architect').length,
      1,
      'Enter on sibling .channel-post-author must filter author without re-opening post',
    )

    // 6. Verify --web-vh / --aexus-vh CSS & QuickLook video maxHeight responsiveness
    const computedHeights = await page.evaluate(() => {
      document.documentElement.style.setProperty('--web-vh', '500px')
      const rootEl = document.querySelector('.aexus-bot-root')
      if (rootEl && !getComputedStyle(rootEl).getPropertyValue('--aexus-vh').trim()) {
        rootEl.style.setProperty('--aexus-vh', 'var(--web-vh, 100dvh)')
      }
      const video = document.querySelector('#quicklook-host video')
      const groupBase = document.getElementById('probe-group-base')
      const groupEditor = document.getElementById('probe-group-editor')
      const convDialog = document.getElementById('probe-conv-dialog')
      const convControls = document.getElementById('probe-conv-controls')
      return {
        videoMaxH: video ? getComputedStyle(video).maxHeight : '',
        groupBaseMaxH: groupBase ? getComputedStyle(groupBase).maxHeight : '',
        groupEditorMaxH: groupEditor ? getComputedStyle(groupEditor).maxHeight : '',
        convDialogH: convDialog ? getComputedStyle(convDialog).height : '',
        convControlsH: convControls ? getComputedStyle(convControls).height : '',
      }
    })
    assert.equal(computedHeights.videoMaxH, '310px', `Expected QuickLook video maxHeight 500*0.62=310px, got ${computedHeights.videoMaxH}`)
    assert.equal(computedHeights.groupBaseMaxH, '452px', `Expected .group-editor maxHeight 452px, got ${computedHeights.groupBaseMaxH}`)
    assert.equal(computedHeights.groupEditorMaxH, '460px', `Expected .group-creation-dialog maxHeight 460px, got ${computedHeights.groupEditorMaxH}`)
    assert.ok(
      computedHeights.convDialogH === '460px' || computedHeights.convDialogH === '430px',
      `Expected .conversation-dialog height 460px or 430px at 500px viewport, got ${computedHeights.convDialogH}`,
    )
    assert.equal(computedHeights.convControlsH, '452px', `Expected .conversation-controls-dialog clamped height 452px, got ${computedHeights.convControlsH}`)

    assert.deepEqual(pageErrors, [], `Unexpected page errors: ${pageErrors.join('\n')}`)
    pass('R6-UI-03 & R6-UI-05: Zero nested interactive elements, keyboard/pointer parity, and --web-vh/--aexus-vh CSS sizing verified')
  } finally {
    await page.close().catch(() => {})
  }
}

async function runQuickLookWebMediaAuthAndRotationSuite(browser) {
  const bundleDir = path.join(tempRoot, 'ql-auth-bundle')
  fs.mkdirSync(bundleDir, { recursive: true })

  const port = await freePort()
  let sessionValid = true
  let bootstrapCalls = 0
  const downloadHits = []
  const wsSocketsByClient = new Map()

  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url || '/', `http://127.0.0.1:${port}`)
    if (reqUrl.pathname === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end('<!doctype html><html data-client-mode="web"><body><div id="root"></div></body></html>')
      return
    }
    if (reqUrl.pathname === '/api/bootstrap') {
      bootstrapCalls += 1
      if (!sessionValid) {
        res.writeHead(401, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: false, error: 'Session expired' }))
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          ok: true,
          data: { csrf: 'csrf-r6-14', server: { os: 'macos', hostname: 'r6-14-host' } },
        }),
      )
      return
    }
    if (reqUrl.pathname === '/api/download') {
      const client = reqUrl.searchParams.get('client') || ''
      const from = reqUrl.searchParams.get('from') || ''
      downloadHits.push({ client, from, sessionValid })
      if (!sessionValid) {
        res.writeHead(401, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: false, error: 'Unauthorized' }))
        return
      }
      res.writeHead(404, { 'content-type': 'text/plain' })
      res.end('fixture-no-media-body')
      return
    }
    res.writeHead(404)
    res.end()
  })

  const wss = new WebSocketServer({ server, path: '/api/events' })
  wss.on('connection', (ws, req) => {
    const reqUrl = new URL(req.url || '/', `http://127.0.0.1:${port}`)
    const cid = reqUrl.searchParams.get('client') || ''
    wsSocketsByClient.set(cid, ws)
    ws.send(JSON.stringify({ type: 'ready', seq: 1, epoch: 'ep-r6-14' }))
  })

  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve))

  try {
    const harnessSource = `
      import React, { useState } from 'react'
      import { createRoot } from 'react-dom/client'
      import { createWebApi, getWebTransportDebugState, initializeWeb, onWebState } from './web/transport'
      import { setInterfaceLanguage } from './i18n'

      setInterfaceLanguage('en')
      window.agents = createWebApi()

      async function boot() {
        await initializeWeb()
        const ql = await import('./library/LibraryQuickLookSidebar')

        function MediaHarness() {
          const [mode, setMode] = useState('idle')
          const [entry, setEntry] = useState(null)
          const [preview, setPreview] = useState({ kind: 'loading' })
          const [, setTick] = useState(0)

          window.__qlAuth = {
            getTransportState: () => getWebTransportDebugState(),
            onWebState,
            loadPreview: (e) => ql.loadQuickLookPreview(e),
            peekPreview: (e) => ql.peekQuickLookPreview(e),
            mountMedia: (nextEntry, nextPreview) => {
              setEntry(nextEntry)
              setPreview(nextPreview)
              setMode('mounted')
            },
            rerender: () => setTick((n) => n + 1),
          }

          if (mode !== 'mounted' || !entry) return <div data-ql-idle="true" />
          return (
            <ql.LibraryQuickLookStageBody
              entry={entry}
              preview={preview}
              isPhotoEntry={false}
              isMarkdownEntry={false}
              isTextEntry={false}
              imageZoom="fit"
              fullPath={entry.name}
              onToggleImageZoom={() => {}}
              onImageDimensions={() => {}}
            />
          )
        }

        createRoot(document.getElementById('root')).render(<MediaHarness />)
      }
      void boot()
    `

    const outfile = path.join(bundleDir, 'ql-auth.js')
    await build({
      stdin: { contents: harnessSource, resolveDir: RENDERER, loader: 'tsx' },
      bundle: true,
      outfile,
      jsx: 'automatic',
      define: { __APP_VERSION__: '"0.58.1"' },
      loader: {
        '.woff': 'dataurl',
        '.woff2': 'dataurl',
        '.ttf': 'dataurl',
        '.svg': 'dataurl',
        '.png': 'dataurl',
        '.jpg': 'dataurl',
        '.jpeg': 'dataurl',
        '.webp': 'dataurl',
      },
      logLevel: 'silent',
    })

    const page = await browser.newPage()
    try {
      await page.goto(`http://127.0.0.1:${port}/`)
      await page.addScriptTag({ path: outfile })

      await expect
        .poll(() =>
          page.evaluate(() => {
            const st = window.__qlAuth?.getTransportState?.()
            return Boolean(st?.authenticated && st?.connected)
          }),
        )
        .toBe(true)

      const initialClientId = await page.evaluate(() => window.__qlAuth.getTransportState().clientId)
      assert.ok(initialClientId, 'Expected initial web clientId')

      // Load video preview & mount <video>, even when sessionStorage.getItem throws SecurityError
      const preRotateCheck = await page.evaluate(async () => {
        const origGetItem = Storage.prototype.getItem
        Storage.prototype.getItem = () => {
          throw new DOMException('Blocked sessionStorage', 'SecurityError')
        }
        try {
          const videoEntry = {
            id: 'file:clip-rotate.mp4',
            name: 'clip-rotate.mp4',
            title: 'clip-rotate.mp4',
            kind: 'video',
            directory: false,
            bytes: 8192,
            modifiedAt: 1700000001000,
            storage: 'local',
            location: { asset: 'shared', path: 'clip-rotate.mp4' },
          }
          const loaded = await window.__qlAuth.loadPreview(videoEntry)
          window.__qlAuth.mountMedia(videoEntry, loaded)
          return { loaded }
        } finally {
          Storage.prototype.getItem = origGetItem
        }
      })

      assert.equal(preRotateCheck.loaded.kind, 'video')
      assert.ok(
        preRotateCheck.loaded.src.includes(`client=${encodeURIComponent(initialClientId)}`),
        `Expected initial clientId in preview URL: ${preRotateCheck.loaded.src}`,
      )
      await expect(page.locator('video')).toBeVisible()

      // Force WS 4000 client conflict rotation from server -> clientId rotates!
      const initialWs = wsSocketsByClient.get(initialClientId)
      assert.ok(initialWs, 'Expected active WS connection for initialClientId')
      initialWs.close(4000, 'Duplicate client id')

      await expect
        .poll(() =>
          page.evaluate(() => {
            const st = window.__qlAuth.getTransportState()
            return st.connected && st.clientId !== '' ? st.clientId : ''
          }),
        )
        .not.toBe(initialClientId)

      const rotatedClientId = await page.evaluate(() => window.__qlAuth.getTransportState().clientId)
      assert.notEqual(rotatedClientId, initialClientId, 'WS 4000 must rotate clientId')

      // Verify neither quickLookPreviewCache nor rendered <video> freezes stale pre-rotation ?client= token!
      const postRotateCheck = await page.evaluate(() => {
        window.__qlAuth.rerender()
        const videoEntry = {
          id: 'file:clip-rotate.mp4',
          name: 'clip-rotate.mp4',
          title: 'clip-rotate.mp4',
          kind: 'video',
          directory: false,
          bytes: 8192,
          modifiedAt: 1700000001000,
          storage: 'local',
          location: { asset: 'shared', path: 'clip-rotate.mp4' },
        }
        const peeked = window.__qlAuth.peekPreview(videoEntry)
        return {
          peekedSrc: peeked?.src || '',
        }
      })
      await expect
        .poll(() => page.locator('video').evaluate((el) => el.getAttribute('src') || ''))
        .toContain(`client=${encodeURIComponent(rotatedClientId)}`)
      assert.ok(
        postRotateCheck.peekedSrc.includes(`client=${encodeURIComponent(rotatedClientId)}`),
        `peekQuickLookPreview must refresh rotated clientId instead of freezing stale token: ${postRotateCheck.peekedSrc}`,
      )

      // Now expire the session (HTTP 401) and mount an <audio> preview -> media onError probes /api/bootstrap via fetchWebAuthorized -> drops authenticated to false!
      const bootstrapBeforeExpire = bootstrapCalls
      sessionValid = false

      await page.evaluate(async () => {
        const audioEntry = {
          id: 'file:expired-voice.mp3',
          name: 'expired-voice.mp3',
          title: 'expired-voice.mp3',
          kind: 'audio',
          directory: false,
          bytes: 2048,
          modifiedAt: 1700000002000,
          storage: 'local',
          location: { asset: 'shared', path: 'expired-voice.mp3' },
        }
        const loadedAudio = await window.__qlAuth.loadPreview(audioEntry)
        window.__qlAuth.mountMedia(audioEntry, loadedAudio)
      })

      await expect
        .poll(() => page.evaluate(() => window.__qlAuth.getTransportState().authenticated), { timeout: 10_000 })
        .toBe(false)
      assert.ok(
        bootstrapCalls > bootstrapBeforeExpire,
        `Media 401 error must probe /api/bootstrap via fetchWebAuthorized (before=${bootstrapBeforeExpire}, after=${bootstrapCalls})`,
      )

      pass('R6-UI-02: QuickLook <video>/<audio> buildWebDownloadUrl rotation & 401 fetchWebAuthorized re-auth drop verified')
    } finally {
      await page.close().catch(() => {})
    }
  } finally {
    for (const ws of wss.clients) {
      try {
        ws.terminate()
      } catch {}
    }
    await new Promise((resolve) => wss.close(resolve))
    await new Promise((resolve) => server.close(resolve))
  }
}

let browser
try {
  verifyStaticContracts()
  browser = await chromium.launch({
    headless: true,
    ...(process.env.AGENTS_BROWSER_CHANNEL
      ? { channel: process.env.AGENTS_BROWSER_CHANNEL }
      : process.platform === 'darwin' && !fs.existsSync(chromium.executablePath())
        ? { channel: 'chrome' }
        : {}),
  })
  await runA11yAndDvhComponentSuite(browser)
  await runQuickLookWebMediaAuthAndRotationSuite(browser)
  console.log(`ALL SEAT R6-14 CHECKS PASSED (${checks.length} checks)`)
} finally {
  await browser?.close().catch(() => {})
  fs.rmSync(tempRoot, { recursive: true, force: true })
}
