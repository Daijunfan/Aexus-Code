// Seat 25 regression & UI verification (Desktop hidden-window AEXUS_BOT_HIDDEN=1 & Headless --web):
// 1. R2-BLT-01 & SEAT-14 §4.1 Static + Selector Isolation:
//    - Verify PrivateConversation.tsx, GroupConversationCore.tsx, PrivateComposer.tsx, QuoteSelection.tsx,
//      MessageReceipt.tsx, and NewsView.tsx are each <= 650 LOC (<= 750 LOC hard budget), all new submodules <= 750 LOC,
//      and 0 useStoreSnapshot / subscribeSnapshot / getStoreSnapshot calls exist in Seat 25 owned files.
//    - Verify granular selector isolation (useEmployeeById, useEmployeeTitlesRecord, GroupAvatar, MessageAuthorAvatar)
//      and live PrivateConversation draft + scroll preservation across unrelated employee & preference store mutations.
// 2. R2-GRP-01 Crash-Interrupted Receipt UI:
//    - Seed a group message delivery settled to 'interrupted' (mid-turn crash, no deliveredAt/readAt) alongside
//      'completed'/'delivered' and 'reassignedTo' recipients; verify MessageReceipt displays warning attention + Retry
//      ONLY on the 'interrupted' recipient (never on 'reassignedTo' or 'completed'), and triggers chat.retry cleanly on click.
// 3. CAT1-14 & QuoteSelection End-to-End Integrity:
//    - Verify QuoteSelection toolbar works end-to-end in GroupConversationCore (0 subtree:true MutationObservers on document.body).
//    - Verify >150-message group history gap-bridging (around anchor -> latest tail, 0 sequence gaps) in hidden desktop & --web.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import net from 'node:net'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { build } from 'esbuild'
import { chromium, _electron as electron, expect } from '@playwright/test'
import { fixtureCore } from './fixtures/headless-core.mjs'
import { desktopExecutable } from './fixtures/desktop-app.mjs'

const root = path.resolve(import.meta.dirname, '..')
const renderer = path.join(root, 'src/renderer/src')
const require = createRequire(import.meta.url)
const web = process.argv.includes('--web')
const mode = web ? 'web' : 'desktop'
const out = path.resolve(process.env.AEXUS_BOT_TEST_ARTIFACTS || path.join(root, 'artifacts/seat-25', mode))
fs.mkdirSync(out, { recursive: true })

const checks = []
const pass = (label) => {
  checks.push(label)
  console.log(`PASS [seat-25:${mode}] ${label}`)
}

function runStaticMonolithAndSelectorAudit() {
  const monolithBudgets = [
    ['src/renderer/src/components/PrivateConversation.tsx', 650],
    ['src/renderer/src/components/GroupConversationCore.tsx', 650],
    ['src/renderer/src/components/PrivateComposer.tsx', 650],
    ['src/renderer/src/chat/QuoteSelection.tsx', 600],
    ['src/renderer/src/chat/MessageReceipt.tsx', 550],
    ['src/renderer/src/components/NewsView.tsx', 550],
  ]

  const locReport = {}
  for (const [relPath, budget] of monolithBudgets) {
    const abs = path.join(root, relPath)
    assert.ok(fs.existsSync(abs), `Expected Seat 25 target file to exist: ${relPath}`)
    const lines = fs.readFileSync(abs, 'utf8').split('\n').length
    locReport[relPath] = lines
    assert.ok(lines <= 750, `R2-BLT-01 hard cap exceeded for ${relPath}: ${lines} > 750`)
    assert.ok(lines <= budget, `SEAT-25 §5.2 target budget exceeded for ${relPath}: ${lines} > ${budget}`)
  }

  const submoduleDirs = [
    path.join(renderer, 'components/private'),
    path.join(renderer, 'components/group'),
  ]
  const extraSubmodules = [
    'src/renderer/src/chat/MessageReceiptPopover.tsx',
    'src/renderer/src/chat/quoteSelectionPlacement.ts',
    'src/renderer/src/chat/QuoteSelectionToolbar.tsx',
    'src/renderer/src/components/NewsSidebarList.tsx',
    'src/renderer/src/components/NewsViewChannelRow.tsx',
    'src/renderer/src/components/NewsViewDirectoryModel.ts',
    'src/renderer/src/components/NewsViewMenusAndModals.tsx',
  ]
  for (const dir of submoduleDirs) {
    for (const entry of fs.readdirSync(dir)) {
      if (/\.(ts|tsx)$/.test(entry)) {
        extraSubmodules.push(path.relative(root, path.join(dir, entry)))
      }
    }
  }
  for (const relPath of extraSubmodules) {
    const abs = path.join(root, relPath)
    assert.ok(fs.existsSync(abs), `Expected Seat 25 submodule to exist: ${relPath}`)
    const lines = fs.readFileSync(abs, 'utf8').split('\n').length
    locReport[relPath] = lines
    assert.ok(lines <= 750, `Seat 25 extracted submodule must remain <= 750 LOC (${relPath}: ${lines})`)
  }

  // Scan all Seat 25 owned files for forbidden full-snapshot store subscriptions
  const seat25OwnedTopComponents = new Set([
    'AgentApproval.tsx',
    'AgentWorkbenchHost.tsx',
    'ChatQuestions.tsx',
    'ComposerActions.tsx',
    'ComposerTools.tsx',
    'ConversationBody.tsx',
    'ConversationControls.tsx',
    'ConversationDownload.tsx',
    'ConversationFolders.tsx',
    'ConversationNotice.tsx',
    'ConversationSharedFiles.tsx',
    'ConversationWorkspace.tsx',
    'EmployeeDeleteDialog.tsx',
    'EmployeeInitialization.tsx',
    'EmployeeProfile.tsx',
    'EmployeeTerminal.tsx',
    'EmployeeWorkbench.tsx',
    'FileWorkspace.tsx',
    'ForwardMessageDialog.tsx',
    'GroupAvatar.tsx',
    'GroupCards.tsx',
    'GroupConversation.tsx',
    'GroupConversationCore.tsx',
    'GroupEditor.tsx',
    'GroupHub.tsx',
    'GroupPolicySettings.tsx',
    'GroupStickerPicker.tsx',
    'GroupThread.tsx',
    'GroupTopicSettings.tsx',
    'MessageEmployeesDialog.tsx',
    'MessageIdentity.tsx',
    'MessageLibrary.tsx',
    'MessageListAvatar.tsx',
    'MessageMenu.tsx',
    'MessageProfileEditor.tsx',
    'MessageSelectionBar.tsx',
    'MessageSessionSettings.tsx',
    'MessageView.tsx',
    'MessageWorkspace.tsx',
    'NewsSidebarList.tsx',
    'NewsView.tsx',
    'NewsViewChannelRow.tsx',
    'NewsViewDirectoryModel.ts',
    'NewsViewMenusAndModals.tsx',
    'PinnedMessages.tsx',
    'PrivateComposer.tsx',
    'PrivateConversation.tsx',
    'PrivateConversationFiles.tsx',
    'PrivateTranscriptStage.tsx',
    'SharedFileEditor.tsx',
  ])

  const filesToScan = []
  for (const name of fs.readdirSync(path.join(renderer, 'chat'))) {
    if (/\.(ts|tsx)$/.test(name)) filesToScan.push(path.join(renderer, 'chat', name))
  }
  for (const name of seat25OwnedTopComponents) {
    filesToScan.push(path.join(renderer, 'components', name))
  }
  for (const dir of submoduleDirs) {
    for (const name of fs.readdirSync(dir)) {
      if (/\.(ts|tsx)$/.test(name)) filesToScan.push(path.join(dir, name))
    }
  }

  const offenders = []
  for (const abs of filesToScan) {
    const src = fs.readFileSync(abs, 'utf8')
    if (/\b(useStoreSnapshot|subscribeSnapshot|getStoreSnapshot)\b/.test(src)) {
      offenders.push(path.relative(root, abs))
    }
  }
  assert.deepEqual(
    offenders,
    [],
    `Seat 25 owned files must contain 0 useStoreSnapshot/subscribeSnapshot/getStoreSnapshot usages, found: ${offenders.join(', ')}`,
  )

  const groupCoreSrc = fs.readFileSync(path.join(renderer, 'components/GroupConversationCore.tsx'), 'utf8')
  for (const sym of ['GroupConversationCore', 'GroupConversationProps', 'GroupDraft', 'BotConversationAdapter']) {
    assert.ok(groupCoreSrc.includes(sym), `GroupConversationCore.tsx must preserve cross-seat export ${sym}`)
  }

  pass(
    `R2-BLT-01 & SEAT-14 §4.1: All 6 target monoliths <= 650 LOC (${Object.entries(locReport)
      .slice(0, 6)
      .map(([k, v]) => `${path.basename(k)}=${v}`)
      .join(', ')}), all submodules <= 750 LOC, and 0 snapshot subscriptions across ${filesToScan.length} Seat 25 files`,
  )
  return locReport
}

async function runSelectorAndCrashReceiptComponentHarness() {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-seat25-dom-'))
  let browser
  try {
    const styles = [...fs.readFileSync(path.join(renderer, 'main.tsx'), 'utf8').matchAll(/import\s+(['"])([^'"]+\.css)\1/g)]
      .map(([, , file]) => 'import ' + JSON.stringify(file.startsWith('.') ? path.resolve(renderer, file) : file))
      .join('\n')

    const harnessSource = `
      import React, { useRef, useState } from 'react'
      import { createRoot } from 'react-dom/client'
      import { appStore, syncAppStore, useEmployeeById } from './state/appStore'
      import { useEmployeeTitlesRecord } from './components/private/usePrivateSessionLifecycle'
      import { GroupAvatar } from './components/GroupAvatar'
      import { MessageAuthorAvatar } from './components/MessageIdentity'
      import { MessageReceipt } from './chat/MessageReceipt'
      import { QuoteSelection } from './chat/QuoteSelection'
      import { RichMessageText } from './chat/RichMessageText'
      import { setInterfaceLanguage } from './i18n'
      ${styles}

      setInterfaceLanguage('en')

      const baseEmployees = [
        { id: 'mira', title: 'Mira', engine: 'codex', cwd: '/tmp/mira', createdAt: 1000, avatar: 'marmalade', color: '#4f46e5' },
        { id: 'rowan', title: 'Rowan', engine: 'codex', cwd: '/tmp/rowan', createdAt: 1000, avatar: 'byte', color: '#0891b2' },
        { id: 'sora', title: 'Sora', engine: 'codex', cwd: '/tmp/sora', createdAt: 1000, avatar: 'robot', color: '#ea580c' },
        { id: 'kestrel', title: 'Kestrel', engine: 'codex', cwd: '/tmp/kestrel', createdAt: 1000, avatar: 'cat', color: '#16a34a' },
      ]
      syncAppStore({ revision: 1, sessions: baseEmployees, preferences: { language: 'en' }, avatarCatalog: { characters: [], styles: [] } })

      window.__renderCounts = { miraTarget: 0, titlesConsumer: 0 }
      window.__retryCalls = []

      function MiraTargetProbe() {
        const emp = useEmployeeById('mira')
        window.__renderCounts.miraTarget++
        return <div data-probe="mira">{emp?.title ?? 'missing'}:{emp?.model ?? 'default'}</div>
      }

      function TitlesRecordProbe() {
        const titles = useEmployeeTitlesRecord()
        window.__renderCounts.titlesConsumer++
        window.__latestTitlesRef = titles
        return <div data-probe="titles">{Object.values(titles).join(',')}</div>
      }

      function Harness() {
        const quoteRef = useRef(null)
        const now = 1700000000000
        const [deliveries, setDeliveries] = useState([
          {
            employeeId: 'mira',
            mode: 'work',
            status: 'interrupted',
            error: 'Engine process crashed mid-turn (SIGKILL)',
          },
          {
            employeeId: 'rowan',
            mode: 'work',
            status: 'completed',
            taskId: 'task-rowan',
            deliveredAt: now + 500,
            readAt: now + 900,
          },
          {
            employeeId: 'sora',
            mode: 'work',
            status: 'failed',
            error: 'Handed off before crash',
            reassignedTo: 'kestrel',
            reassignedAt: now + 700,
          },
          {
            employeeId: 'kestrel',
            mode: 'work',
            status: 'completed',
            taskId: 'task-kestrel',
            deliveredAt: now + 800,
            readAt: now + 1100,
            reassignedFrom: 'sora',
            reassignedAt: now + 700,
          },
        ])
        const members = [
          { id: 'mira', title: 'Mira', ready: true, busy: false },
          { id: 'rowan', title: 'Rowan', ready: true, busy: false },
          { id: 'sora', title: 'Sora', ready: true, busy: false },
          { id: 'kestrel', title: 'Kestrel', ready: true, busy: false },
        ]
        window.__mutateUnrelatedInStore = () => {
          syncAppStore({
            revision: 2,
            sessions: [
              baseEmployees[0],
              {
                ...baseEmployees[1],
                model: 'gpt-6-updated',
                effort: 'high',
                lastReply: { id: 'r-99', itemId: 'i-99', text: 'Unrelated reply', createdAt: now + 2000 },
              },
              baseEmployees[2],
              baseEmployees[3],
            ],
            preferences: { language: 'en' },
            avatarCatalog: { characters: [], styles: [] },
          })
        }
        window.__mutatePreferenceInStore = () => {
          appStore.patchPreferences({ language: 'en', soundEffects: false }, 3)
        }
        return (
          <main style={{ padding: 24 }}>
            <MiraTargetProbe />
            <TitlesRecordProbe />
            <div data-no-store-avatars="true">
              <GroupAvatar
                group={{
                  id: 'cg_00000000-0000-0000-0000-000000000025',
                  name: 'Seat 25 Squad',
                  memberIds: ['mira', 'rowan'],
                  members: [{ id: 'mira', title: 'Mira' }, { id: 'rowan', title: 'Rowan' }],
                  createdAt: now,
                  updatedAt: now,
                  revision: 1,
                  readSequence: 0,
                  lastIncomingSequence: 0,
                  unread: false,
                }}
              />
              <MessageAuthorAvatar author={{ kind: 'agent', employeeId: 'mira' }} fallbackName="Mira" />
            </div>
            <section id="crash-receipt-stage" className="group-message from-user" style={{ marginTop: 16 }}>
              <MessageReceipt
                deliveries={deliveries}
                members={members}
                memberName={(id) => members.find((m) => m.id === id)?.title ?? 'Former member'}
                onRetry={async (ids) => {
                  window.__retryCalls.push(ids)
                  setDeliveries((prev) =>
                    prev.map((d) =>
                      ids.includes(d.employeeId)
                        ? { ...d, status: 'completed', taskId: 'task-retried', deliveredAt: now + 3000, readAt: now + 3100, error: undefined, retry: { at: now + 2900, by: { kind: 'operator' }, attempt: 1 } }
                        : d,
                    ),
                  )
                }}
              />
            </section>
            <div ref={quoteRef} className="group-transcript" style={{ marginTop: 16 }}>
              <article className="group-message from-employee" data-chat-item="q-1">
                <RichMessageText text="Decomposed QuoteSelection toolbar check for Seat 25." quoteText stateKey="q-1" />
              </article>
            </div>
            <QuoteSelection
              container={quoteRef}
              messages={[{ id: 'q-1', source: 'Decomposed QuoteSelection toolbar check for Seat 25.', authorName: 'Mira' }]}
              onQuote={(id, quote) => { window.__quoted = { id, quote } }}
            />
          </main>
        )
      }

      createRoot(document.getElementById('root')).render(<Harness />)
    `

    await build({
      stdin: { contents: harnessSource, resolveDir: renderer, loader: 'tsx' },
      bundle: true,
      outfile: path.join(temp, 'harness.js'),
      jsx: 'automatic',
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

    browser = await chromium.launch({
      headless: true,
      ...(process.platform === 'darwin' ? { channel: 'chrome' } : {}),
    })
    const page = await browser.newPage({ viewport: { width: 1200, height: 860 } })
    const pageErrors = []
    page.on('pageerror', (err) => pageErrors.push(err.message))
    await page.route('https://seat25-fixture.test/', (route) =>
      route.fulfill({
        contentType: 'text/html',
        body: '<!doctype html><html data-theme="white"><body><div id="root"></div></body></html>',
      }),
    )
    await page.goto('https://seat25-fixture.test/')
    await page.evaluate(() => {
      window.__bodySubtreeObservers = 0
      window.agents = { call: async () => ({}), onEvent: () => () => {} }
      const orig = MutationObserver.prototype.observe
      MutationObserver.prototype.observe = function (target, options) {
        if ((target === document.body || target === document.documentElement) && options?.subtree) {
          window.__bodySubtreeObservers++
        }
        return orig.call(this, target, options)
      }
    })
    await page.addStyleTag({ content: fs.readFileSync(path.join(temp, 'harness.css'), 'utf8') })
    await page.addScriptTag({ content: fs.readFileSync(path.join(temp, 'harness.js'), 'utf8') })

    await expect(page.locator('[data-probe="mira"]')).toHaveText('Mira:default')
    await expect(page.locator('[data-no-store-avatars="true"] .group-avatar')).toBeVisible()

    // Verify selector isolation when mutating unrelated employee & unrelated preference
    const isolation = await page.evaluate(async () => {
      const before = { ...window.__renderCounts }
      const beforeTitlesRef = window.__latestTitlesRef
      window.__mutateUnrelatedInStore()
      window.__mutatePreferenceInStore()
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
      return {
        before,
        after: { ...window.__renderCounts },
        sameTitlesRef: beforeTitlesRef === window.__latestTitlesRef,
      }
    })
    assert.equal(
      isolation.after.miraTarget,
      isolation.before.miraTarget,
      'useEmployeeById("mira") must perform 0 re-renders on unrelated employee & preference deltas',
    )
    assert.equal(
      isolation.after.titlesConsumer,
      isolation.before.titlesConsumer,
      'useEmployeeTitlesRecord must perform 0 re-renders when non-title employee fields mutate',
    )
    assert.equal(isolation.sameTitlesRef, true, 'useEmployeeTitlesRecord must retain exact object reference via retainEqual')

    // Verify R2-GRP-01 crash-interrupted receipt UI in component harness
    const stage = page.locator('#crash-receipt-stage')
    const trigger = stage.locator('.message-receipt')
    await expect(trigger).toHaveText('Read 2 of 3')
    await expect(trigger).toHaveAttribute('data-receipt-attention', '1')
    await expect(trigger.locator('.message-receipt-attention')).toBeVisible()

    await expect(stage.locator('[data-receipt-capsule="mira"]')).toHaveAttribute('data-delivery-status', 'interrupted')
    await expect(stage.locator('[data-receipt-capsule="mira"]')).toHaveAttribute('data-delivery-retryable', 'true')
    await expect(stage.locator('[data-receipt-retry-one="mira"]')).toBeVisible()
    // Delivered ('rowan') and reassigned ('sora', 'kestrel') recipients must NOT show Retry
    await expect(stage.locator('[data-receipt-retry-one="rowan"]')).toHaveCount(0)
    await expect(stage.locator('[data-receipt-retry-one="sora"]')).toHaveCount(0)
    await expect(stage.locator('[data-receipt-retry-one="kestrel"]')).toHaveCount(0)

    // Open popover to verify error detail & row retry control on crashed recipient
    await trigger.click()
    const dialog = page.getByRole('dialog', { name: 'Message delivery details', exact: true })
    await expect(dialog).toBeVisible()
    await expect(dialog).toContainText('Engine process crashed mid-turn (SIGKILL)')
    await expect(dialog.locator('[data-receipt-row-retry="mira"]')).toBeVisible()
    await expect(dialog.locator('[data-receipt-row-retry="rowan"]')).toHaveCount(0)
    await expect(dialog.locator('[data-receipt-row-retry="sora"]')).toHaveCount(0)
    await dialog.locator('[data-receipt-row-retry="mira"]').click()

    assert.deepEqual(await page.evaluate(() => window.__retryCalls), [['mira']])
    await expect(trigger).toHaveText('Read')
    await expect(trigger).not.toHaveAttribute('data-receipt-attention')
    await expect(stage.locator('[data-receipt-retry-one="mira"]')).toHaveCount(0)
    await page.keyboard.press('Escape')

    // Verify decomposed QuoteSelection + QuoteSelectionToolbar
    await page.evaluate(() => {
      const p = document.querySelector('[data-chat-item="q-1"] p')
      const range = document.createRange()
      range.selectNodeContents(p)
      const sel = window.getSelection()
      sel.removeAllRanges()
      sel.addRange(range)
      document.dispatchEvent(new Event('selectionchange'))
    })
    await page.locator('[data-quote-action="quote"]').click()
    const quoted = await page.evaluate(() => window.__quoted)
    assert.equal(quoted?.id, 'q-1')
    assert.equal(quoted?.quote?.text, 'Decomposed QuoteSelection toolbar check for Seat 25.')
    assert.equal(await page.evaluate(() => window.__bodySubtreeObservers), 0)
    assert.deepEqual(pageErrors, [])

    pass(
      'SEAT-14 §4.1 & R2-GRP-01 Component Harness: 0 extra renders on unrelated store deltas, crash-interrupted delivery exposes retry ONLY on interrupted recipient, and decomposed QuoteSelectionToolbar quotes with 0 body subtree observers',
    )
  } finally {
    await browser?.close()
    fs.rmSync(temp, { recursive: true, force: true })
  }
}

async function runLiveAppEndToEnd() {
  const probe = net.createServer()
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve))
  const port = probe.address().port
  await new Promise((resolve) => probe.close(resolve))

  let f, app, browser, page
  const errors = []
  try {
    f = await fixtureCore(web ? { AEXUS_BOT_WEB: '1', AEXUS_BOT_WEB_PORT: String(port) } : {})
    const core = async (cmd, args = {}, token = null) => {
      const r = await f.request(token, cmd, args)
      assert.ok(r.ok, `${cmd}: ${r.error}`)
      return r.data
    }

    await core('settings.set', { language: 'en' })
    const mira = await f.create('Mira', 'employee')
    const rowan = await f.create('Rowan', 'employee')
    const sora = await f.create('Sora', 'employee')
    const kestrel = await f.create('Kestrel', 'employee')
    const unrelated = await f.create('UnrelatedPeer', 'employee')

    const miraToken = await f.token(mira.id)
    const rowanToken = await f.token(rowan.id)
    const unrelatedToken = await f.token(unrelated.id)

    // Pre-configure deterministic fast replies for Mira so both session.open and chat.retry settle cleanly with 0 paid model calls
    fs.writeFileSync(path.join(f.control, mira.id + '.reply.txt'), 'Mira recovered after mid-turn crash retry.')
    fs.writeFileSync(path.join(f.control, rowan.id + '.reply.txt'), 'Rowan steady.')
    fs.writeFileSync(path.join(f.control, sora.id + '.reply.txt'), 'Sora steady.')
    fs.writeFileSync(path.join(f.control, kestrel.id + '.reply.txt'), 'Kestrel steady.')

    // Seed 45 private messages from Mira so PrivateConversation has a scrollable transcript
    for (let i = 1; i <= 45; i++) {
      const padded = String(i).padStart(2, '0')
      await core(
        'direct.post',
        {
          text: `Private check-in #${padded}: deterministic direct ledger line for scroll and draft isolation.`,
          clientMessageId: `seat25-dm-${padded}`,
        },
        miraToken,
      )
    }

    // Create group and seed 155 agent messages for CAT1-14 gap-bridging + QuoteSelection, plus 1 operator broadcast for R2-GRP-01
    const group = await core('chat.create', {
      name: 'Seat25 Continuity & Crash Group',
      members: [mira.id, rowan.id, sora.id, kestrel.id],
      ownerId: mira.id,
    })
    const groupId = group.id

    const TOTAL_AGENT_MESSAGES = 155
    const ANCHOR_INDEX = 35
    const posted = []
    for (let i = 1; i <= TOTAL_AGENT_MESSAGES; i++) {
      const padded = String(i).padStart(3, '0')
      const tok = i % 2 === 1 ? miraToken : rowanToken
      const suffix = i === TOTAL_AGENT_MESSAGES ? ' [deterministic quote target]' : ''
      const msg = await core(
        'chat.post',
        {
          id: groupId,
          text: `Seat25 checkpoint Seq-${padded}: bridged history payload${suffix}`,
          clientMessageId: `seat25-grp-${padded}`,
        },
        tok,
      )
      posted.push(msg)
    }

    const anchorMsg = posted[ANCHOR_INDEX - 1]
    const firstUnreadMsg = posted[ANCHOR_INDEX]
    const quoteSourceMsg = posted[TOTAL_AGENT_MESSAGES - 1]
    await core('chat.acknowledge', { id: groupId, messageId: anchorMsg.id })

    // Send 1 operator broadcast message (Seq-156), let it settle, then stop Core and rewrite its deliveries on disk
    // to match Seat 06's R2-GRP-01 crash-interrupted settlement ('interrupted' with no deliveredAt/readAt + 'completed' + 'reassignedTo')
    const crashMsgSent = await core('chat.send', {
      id: groupId,
      text: '@all Execute crash-recovery verification task.',
      mentions: 'all',
      clientMessageId: 'seat25-crash-broadcast',
    })

    await f.until(async () => (await core('session.status')).every((row) => !row.busy && !row.acknowledging), 'fixture idle')
    for (const row of await core('session.status')) {
      if (row.sessionId) await core('session.close', { id: row.sessionId })
    }

    await f.stop()

    // Patch Seq-156 deliveries in isolated AEXUS_BOT_HOME/chats/<groupId>.json
    const groupHistoryPath = path.join(f.env.AEXUS_BOT_HOME, 'chats', `${groupId}.json`)
    const storedMessages = JSON.parse(fs.readFileSync(groupHistoryPath, 'utf8'))
    const now = Date.now()
    const targetIdx = storedMessages.findIndex((m) => m.id === crashMsgSent.id)
    assert.ok(targetIdx >= 0, 'Expected operator broadcast message in group history JSON')
    storedMessages[targetIdx] = {
      ...storedMessages[targetIdx],
      deliveries: [
        {
          employeeId: mira.id,
          mode: 'work',
          status: 'interrupted',
          error: 'Worker exited unexpectedly mid-turn',
        },
        {
          employeeId: rowan.id,
          mode: 'work',
          status: 'completed',
          taskId: 'task-rowan-ok',
          deliveredAt: now - 2000,
          readAt: now - 1500,
        },
        {
          employeeId: sora.id,
          mode: 'work',
          status: 'failed',
          error: 'Handed off to Kestrel',
          reassignedTo: kestrel.id,
          reassignedAt: now - 1800,
        },
        {
          employeeId: kestrel.id,
          mode: 'work',
          status: 'completed',
          taskId: 'task-kestrel-ok',
          deliveredAt: now - 1700,
          readAt: now - 1200,
          reassignedFrom: sora.id,
          reassignedAt: now - 1800,
        },
      ],
    }
    fs.writeFileSync(groupHistoryPath, JSON.stringify(storedMessages) + '\n')

    if (web) {
      await f.start()
      browser = await chromium.launch({
        headless: true,
        ...(process.platform === 'darwin' ? { channel: 'chrome' } : {}),
      })
      page = await browser.newPage({ viewport: { width: 1360, height: 920 } })
      await page.addInitScript(() => {
        window.__liveBodySubtreeObservers = 0
        const orig = MutationObserver.prototype.observe
        MutationObserver.prototype.observe = function (target, options) {
          if (target === document.body && options?.subtree) window.__liveBodySubtreeObservers++
          return orig.call(this, target, options)
        }
      })
      await page.goto(`http://127.0.0.1:${port}`)
      await page
        .locator('.web-login input')
        .fill(fs.readFileSync(path.join(f.env.AEXUS_BOT_HOME, 'control.token'), 'utf8').trim())
      await page.getByRole('button', { name: 'Enter workspace', exact: true }).click()
    } else {
      // Desktop hidden window mode: AEXUS_BOT_HIDDEN=1 (NEVER AEXUS_BOT_HEADLESS=1 so BrowserWindow is created hidden & unfocused)
      const env = { ...f.env, AEXUS_BOT_HIDDEN: '1', AEXUS_BOT_WIDTH: '1360', AEXUS_BOT_HEIGHT: '920' }
      delete env.ELECTRON_RUN_AS_NODE
      delete env.AEXUS_BOT_HEADLESS
      const application = process.env.AEXUS_BOT_TEST_APP
      app = await electron.launch({
        executablePath: application ? desktopExecutable(application) : require('electron'),
        args: application ? [] : [root],
        env,
      })
      page = await app.firstWindow()
    }

    page.setDefaultTimeout(20000)
    page.on('pageerror', (err) => errors.push(err.message))
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await expect(page.locator('.company-header')).toBeVisible({ timeout: 20000 })

    if (app) {
      const windows = await app.evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows().map((w) => ({ visible: w.isVisible(), focused: w.isFocused() })),
      )
      assert.ok(windows.length > 0 && windows.every((w) => !w.visible && !w.focused), 'Desktop BrowserWindow must stay hidden and unfocused')
    }

    const call = (cmd, args = {}) => page.evaluate(({ cmd, args }) => window.agents.call(cmd, args), { cmd, args })

    // === 1. Live SEAT-14 §4.1: PrivateConversation draft & scroll preservation across unrelated store mutations ===
    await call('view.open', { kind: 'messages', employee: mira.id })
    const privateConvo = page.locator('.message-conversation')
    await expect(privateConvo).toBeVisible()
    const privateComposer = privateConvo.locator('.task-composer textarea')
    await expect(privateComposer).toBeEnabled({ timeout: 15000 })

    const privateTranscript = privateConvo.locator('.transcript')
    await expect(privateTranscript).toHaveAttribute('aria-busy', 'false', { timeout: 15000 })
    await expect
      .poll(async () => privateTranscript.evaluate((el) => el.scrollHeight > el.clientHeight + 100), { timeout: 15000 })
      .toBe(true)

    const draftText = 'Seat 25 private draft survives unrelated employee and preference updates'
    await privateComposer.fill(draftText)
    const targetScrollTop = await privateTranscript.evaluate(async (el) => {
      el.scrollTop = el.scrollHeight
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
      el.dispatchEvent(new WheelEvent('wheel', { deltaY: -240, bubbles: true }))
      el.scrollTop = Math.max(80, Math.floor((el.scrollHeight - el.clientHeight) * 0.4))
      el.dispatchEvent(new Event('scroll'))
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
      return el.scrollTop
    })
    assert.ok(targetScrollTop >= 60, `Expected non-zero private scrollTop, got ${targetScrollTop}`)

    // Mutate an unrelated employee + unrelated preference + unrelated direct inbox
    await call('card.update', { id: unrelated.id, patch: { profession: 'Updated Unrelated Specialist' } })
    await call('settings.set', { viewAppearance: { library: { theme: 'black' } } })
    if (web) {
      await core('direct.post', { text: 'Unrelated peer ping', clientMessageId: 'seat25-unrel-ping' }, unrelatedToken)
    }
    await page.waitForTimeout(250)

    await expect(privateComposer).toHaveValue(draftText)
    const afterScrollTop = await privateTranscript.evaluate((el) => el.scrollTop)
    assert.ok(
      Math.abs(afterScrollTop - targetScrollTop) <= 4,
      `PrivateConversation scrollTop must remain stable across unrelated store mutations (${targetScrollTop} -> ${afterScrollTop})`,
    )
    pass(
      `SEAT-14 §4.1 Live E2E: PrivateConversation preserved draft & scrollTop (${Math.round(targetScrollTop)}px -> ${Math.round(afterScrollTop)}px) across unrelated employee & preference mutations`,
    )

    // === 2. Live CAT1-14: Seed reading position at Seq-035 and open Seat25 Continuity & Crash Group ===
    await page.evaluate(
      ({ groupId, anchorId, isWeb }) => {
        const clientId = isWeb ? sessionStorage.getItem('aexus-bot-client') || 'web' : 'desktop'
        localStorage.setItem(
          `aexus-reading-position-${clientId}:group:${groupId}`,
          JSON.stringify({ messageId: anchorId, offset: 0, following: false }),
        )
      },
      { groupId, anchorId: anchorMsg.id, isWeb: web },
    )

    await call('view.open', { kind: 'messages', chatId: groupId })
    const groupView = page.locator('.group-conversation')
    await expect(groupView.locator('.group-title')).toContainText('Seat25 Continuity & Crash Group')
    const groupTranscript = groupView.locator('.group-transcript')
    await expect(groupTranscript).toHaveAttribute('aria-busy', 'false', { timeout: 15000 })

    const viewportEl = groupView.locator('.message-viewport')
    await expect
      .poll(async () => Number((await viewportEl.getAttribute('data-message-count')) || '0'), { timeout: 15000 })
      .toBeGreaterThanOrEqual(TOTAL_AGENT_MESSAGES + 1 - 10)

    // Walk downward to harvest all Seq-NNN checkpoints and confirm 0 gaps + unread boundary before Seq-036
    const unreadNextId = await page.evaluate(() => {
      const divider = document.querySelector('.group-transcript [data-unread-boundary]')
      const nextRow = divider?.nextElementSibling
      const msgEl = nextRow?.matches('[data-group-message]') ? nextRow : nextRow?.querySelector('[data-group-message]')
      return msgEl?.getAttribute('data-group-message') ?? null
    })
    assert.equal(unreadNextId, firstUnreadMsg.id, 'UnreadDivider must sit immediately before Seq-036')

    const seenSequences = await page.evaluate(async () => {
      const scroller = document.querySelector('.group-transcript')
      if (!scroller) return []
      const seen = new Set()
      const harvest = () => {
        for (const node of scroller.querySelectorAll('[data-group-message]')) {
          const m = /Seq-(\d{3})/.exec(node.textContent || '')
          if (m) seen.add(Number(m[1]))
        }
      }
      scroller.scrollTop = 0
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
      harvest()
      const step = Math.max(240, Math.floor(scroller.clientHeight * 0.65))
      while (scroller.scrollTop + scroller.clientHeight < scroller.scrollHeight - 2) {
        scroller.scrollTop = Math.min(scroller.scrollHeight, scroller.scrollTop + step)
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
        harvest()
      }
      scroller.scrollTop = scroller.scrollHeight
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
      harvest()
      return [...seen].sort((a, b) => a - b)
    })
    assert.ok(seenSequences[0] <= 10, `Expected around(Seq-035) prefix <= 10, got ${seenSequences[0]}`)
    assert.equal(seenSequences.at(-1), TOTAL_AGENT_MESSAGES)
    const gaps = []
    for (let i = 1; i < seenSequences.length; i++) {
      if (seenSequences[i] !== seenSequences[i - 1] + 1) gaps.push([seenSequences[i - 1], seenSequences[i]])
    }
    assert.deepEqual(gaps, [], `Expected 0 gaps across bridged group history, found: ${JSON.stringify(gaps)}`)
    pass(`CAT1-14 Live E2E: Bridged ${TOTAL_AGENT_MESSAGES + 1} group messages (${seenSequences[0]}..${seenSequences.at(-1)}, 0 gaps) with exact UnreadDivider`)

    // === 3. Live QuoteSelection End-to-End in GroupConversationCore ===
    const quoteRow = groupView.locator(`[data-group-message="${quoteSourceMsg.id}"]`)
    await quoteRow.scrollIntoViewIfNeeded()
    await expect(quoteRow).toBeVisible()
    await page.evaluate(({ msgId }) => {
      const p = document.querySelector(`[data-group-message="${msgId}"] .markdown p`)
      if (!p || !p.firstChild) throw new Error('Missing quote target paragraph')
      const full = p.textContent || ''
      const needle = 'deterministic quote target'
      const start = full.indexOf(needle)
      let cursor = 0
      const walker = document.createTreeWalker(p, NodeFilter.SHOW_TEXT)
      let node
      const range = document.createRange()
      while ((node = walker.nextNode())) {
        const len = node.nodeValue.length
        if (start >= cursor && start + needle.length <= cursor + len) {
          range.setStart(node, start - cursor)
          range.setEnd(node, start - cursor + needle.length)
          break
        }
        cursor += len
      }
      const sel = window.getSelection()
      sel.removeAllRanges()
      sel.addRange(range)
      document.dispatchEvent(new Event('selectionchange'))
    }, { msgId: quoteSourceMsg.id })

    const quoteActionBtn = page.locator('[data-quote-action="quote"]')
    await expect(quoteActionBtn).toBeVisible()
    await quoteActionBtn.click()
    await expect(groupView.locator('.group-replying')).toContainText('deterministic quote target')
    await groupView.getByRole('button', { name: 'Cancel group reply', exact: true }).click()
    pass('QuoteSelection Live E2E: Selected excerpt inside group transcript opened QuoteSelectionToolbar and attached exact quote reply')

    // === 4. Live R2-GRP-01: Crash-Interrupted Receipt UI & Real chat.retry Execution ===
    const crashRow = groupView.locator(`[data-group-message="${crashMsgSent.id}"]`)
    await crashRow.scrollIntoViewIfNeeded()
    await expect(crashRow).toBeVisible()

    const receiptBtn = crashRow.locator('.message-receipt')
    await expect(receiptBtn).toHaveAttribute('data-receipt-attention', '1')
    await expect(receiptBtn.locator('.message-receipt-attention')).toBeVisible()
    await expect(receiptBtn).toHaveText('Read 2 of 3')

    // Interrupted recipient (Mira) MUST display retry button; completed (Rowan) & reassigned (Sora, Kestrel) MUST NOT
    await expect(crashRow.locator(`[data-receipt-capsule="${mira.id}"]`)).toHaveAttribute('data-delivery-status', 'interrupted')
    await expect(crashRow.locator(`[data-receipt-retry-one="${mira.id}"]`)).toBeVisible()
    await expect(crashRow.locator(`[data-receipt-retry-one="${rowan.id}"]`)).toHaveCount(0)
    await expect(crashRow.locator(`[data-receipt-retry-one="${sora.id}"]`)).toHaveCount(0)
    await expect(crashRow.locator(`[data-receipt-retry-one="${kestrel.id}"]`)).toHaveCount(0)

    // Click Retry on crashed Mira delivery -> triggers real Core `chat.retry` RPC and settles Mira to completed!
    await crashRow.locator(`[data-receipt-retry-one="${mira.id}"]`).click()
    await expect
      .poll(
        async () => crashRow.locator(`[data-receipt-capsule="${mira.id}"]`).getAttribute('data-delivery-status'),
        { timeout: 15000 },
      )
      .toBe('completed')
    await expect(crashRow.locator(`[data-receipt-retry-one="${mira.id}"]`)).toHaveCount(0)
    await expect(receiptBtn).toHaveText('Read')
    await expect(receiptBtn).not.toHaveAttribute('data-receipt-attention')

    if (web) {
      assert.equal(await page.evaluate(() => window.__liveBodySubtreeObservers || 0), 0)
    }
    if (app) {
      const endWindows = await app.evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows().map((w) => ({ visible: w.isVisible(), focused: w.isFocused() })),
      )
      assert.ok(endWindows.every((w) => !w.visible && !w.focused), 'Desktop BrowserWindow remained hidden and unfocused throughout test')
    }
    assert.deepEqual(errors, [])
    pass('R2-GRP-01 Live E2E: Crash-interrupted delivery displayed Retry ONLY on interrupted recipient and completed real chat.retry recovery')
  } finally {
    try {
      await app?.close()
      await browser?.close()
    } finally {
      await f?.close()
    }
  }
}

const locReport = runStaticMonolithAndSelectorAudit()
await runSelectorAndCrashReceiptComponentHarness()
await runLiveAppEndToEnd()

fs.writeFileSync(
  path.join(out, 'result.json'),
  JSON.stringify(
    {
      passed: true,
      seat: '25',
      mode,
      locReport,
      checks,
      modelCalls: 0,
      productionDataUsed: false,
    },
    null,
    2,
  ) + '\n',
)
console.log(`ALL SEAT-25 CHECKS PASSED (${mode})`)
