// Round 3 Seat 14 regression suite:
// 1. Static LOC, Public Exports, Snapshot-Free & Zero-Cycle Audit:
//    - Verify useGroupHistoryStream.ts, useGroupHistoryFetch.ts, useGroupHistoryActions.ts,
//      useSortableList.ts, sortableListGeometry.ts, and sortableListPointer.ts are each <= 600 LOC
//      (and satisfy per-module §3 bounds <= 300/340/230/260/180/380), contain 0 useStoreSnapshot usages,
//      preserve all required public named exports, and produce cycles: [] in architecture-boundaries-test.mjs.
// 2. Deterministic Component Harness (Headless Chromium, zero visible windows, zero billed model calls):
//    - Exercise useSortableList: pointer drag reorder (axis: 'y' and axis: 'x') commits save(nextOrder),
//      Alt+ArrowDown / Alt+ArrowRight keyboard reorder updates order + announces 'Moved ... to position ...',
//      and Escape cancels active drag cleanly while clearing data-sort-dragging / transform.
//    - Exercise useGroupHistoryStream with mocked api.call / api.onEvent: >150-message gap-bridging
//      (around + bridgeBackwardToSequence), scopeKey switch reset with stale-epoch cancellation, and
//      optimisticSend -> optimisticResult cleanup.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { build } from 'esbuild'
import { chromium, expect } from '@playwright/test'

const root = path.resolve(import.meta.dirname, '..')
const renderer = path.join(root, 'src/renderer/src')

const checks = []
const pass = (label) => {
  checks.push(label)
  console.log(`PASS [seat-r3-14] ${label}`)
}

function runStaticSplitAndBoundaryAudit() {
  const fileBudgets = [
    ['src/renderer/src/components/group/useGroupHistoryStream.ts', 300],
    ['src/renderer/src/components/group/useGroupHistoryFetch.ts', 340],
    ['src/renderer/src/components/group/useGroupHistoryActions.ts', 230],
    ['src/renderer/src/chat/useSortableList.ts', 260],
    ['src/renderer/src/chat/sortableListGeometry.ts', 180],
    ['src/renderer/src/chat/sortableListPointer.ts', 380],
  ]

  const locReport = {}
  for (const [relPath, tightBudget] of fileBudgets) {
    const abs = path.join(root, relPath)
    assert.ok(fs.existsSync(abs), `Expected Seat 14 module to exist: ${relPath}`)
    const src = fs.readFileSync(abs, 'utf8')
    const lines = src.replace(/\n$/, '').split('\n').length
    locReport[relPath] = lines
    assert.ok(lines <= 650, `Hard ceiling 650 LOC exceeded for ${relPath}: ${lines}`)
    assert.ok(lines <= 600, `Target ceiling 600 LOC exceeded for ${relPath}: ${lines}`)
    assert.ok(lines <= tightBudget, `SEAT-14 §3 module budget exceeded for ${relPath}: ${lines} > ${tightBudget}`)
    assert.equal(
      /\b(useStoreSnapshot|subscribeSnapshot|getStoreSnapshot)\b/.test(src),
      false,
      `${relPath} must not introduce full-snapshot store subscriptions`,
    )
  }

  const boundaryOut = execFileSync(process.execPath, [path.join(root, 'test/architecture-boundaries-test.mjs')], {
    cwd: root,
    encoding: 'utf8',
  })
  const parsedBoundary = JSON.parse(boundaryOut)
  assert.deepEqual(parsedBoundary?.after?.cycles, [], 'architecture-boundaries-test.mjs must report cycles: []')

  pass(
    `Static LOC & Zero-Cycle Audit: ${Object.entries(locReport)
      .map(([k, v]) => `${path.basename(k)}=${v}`)
      .join(', ')} (all <= §3 budgets & <= 600 LOC, cycles: [])`,
  )
}

async function runDeterministicHooksHarness() {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-seat-r3-14-'))
  let browser
  try {
    const harnessSource = `
      import React, { useRef, useState } from 'react'
      import { createRoot } from 'react-dom/client'
      import * as GroupStreamMod from './components/group/useGroupHistoryStream'
      import * as SortableMod from './chat/useSortableList'
      import { setInterfaceLanguage } from './i18n'

      setInterfaceLanguage('en')

      window.__exportsCheck = {
        groupStreamKeys: Object.keys(GroupStreamMod).sort(),
        sortableKeys: Object.keys(SortableMod).sort(),
      }

      const LABELS_Y = { a: 'Alpha', b: 'Bravo', c: 'Charlie' }
      const LABELS_X = { t1: 'Tab One', t2: 'Tab Two', t3: 'Tab Three' }

      function SortableDemo() {
        const [yKeys, setYKeys] = useState(['a', 'b', 'c'])
        const [xKeys, setXKeys] = useState(['t1', 't2', 't3'])
        const sortY = SortableMod.useSortableList({
          keys: yKeys,
          identity: 'demo-y',
          axis: 'y',
          animate: false,
          label: (k) => LABELS_Y[k] || k,
          save: async (next) => {
            window.__savedY.push(next)
            setYKeys(next)
            return true
          },
        })
        const sortX = SortableMod.useSortableList({
          keys: xKeys,
          identity: 'demo-x',
          axis: 'x',
          animate: false,
          label: (k) => LABELS_X[k] || k,
          save: async (next) => {
            window.__savedX.push(next)
            setXKeys(next)
            return true
          },
        })

        window.__sortReturnKeys = Object.keys(sortY).sort()

        return (
          <section>
            <div data-phase-y={sortY.phase} data-announce-y={sortY.announcement} data-order-y={sortY.keys.join(',')}>
              <div
                id="list-y"
                ref={sortY.root}
                {...sortY.bindings}
                style={{ display: 'flex', flexDirection: 'column', gap: '8px', width: '260px', padding: '4px' }}
              >
                {sortY.keys.map((k) => (
                  <div
                    key={k}
                    tabIndex={0}
                    data-sort-key={k}
                    style={{ height: '44px', display: 'flex', alignItems: 'center', padding: '0 12px', background: '#eee', userSelect: 'none' }}
                  >
                    {LABELS_Y[k]}
                  </div>
                ))}
              </div>
            </div>

            <div data-phase-x={sortX.phase} data-announce-x={sortX.announcement} data-order-x={sortX.keys.join(',')}>
              <div
                id="list-x"
                ref={sortX.root}
                {...sortX.bindings}
                style={{ display: 'flex', flexDirection: 'row', gap: '8px', width: '420px', padding: '4px', marginTop: '16px' }}
              >
                {sortX.keys.map((k) => (
                  <div
                    key={k}
                    tabIndex={0}
                    data-sort-key={k}
                    style={{ width: '110px', height: '38px', display: 'flex', alignItems: 'center', justifyContent: 'center', background: '#dde', userSelect: 'none' }}
                  >
                    {LABELS_X[k]}
                  </div>
                ))}
              </div>
            </div>
          </section>
        )
      }

      function GroupStreamDemo() {
        const [topicId, setTopicId] = useState('all')
        const [groupId, setGroupId] = useState('cg-seat14')
        const [savedReading, setSavedReading] = useState({ messageId: 'msg-35', offset: 0, following: false })
        const transcript = useRef(null)
        const viewport = useRef({
          managed: false,
          scrollToEnd: () => {
            window.__scrollToEndCount = (window.__scrollToEndCount || 0) + 1
          },
        })

        const group = {
          id: groupId,
          name: 'Seat 14 Split Group',
          memberIds: ['mira'],
          members: [{ id: 'mira', title: 'Mira' }],
          createdAt: 1700000000000,
          updatedAt: 1700000000000,
          revision: 1,
          readSequence: 35,
          lastIncomingSequence: 240,
          unread: true,
        }

        const actions = {
          conversations: async () => true,
        }

        const scopeKey = groupId + ':' + topicId
        const s = GroupStreamMod.useGroupHistoryStream({
          group,
          topicId,
          scopeKey,
          conversation: 'group:' + groupId,
          botMode: false,
          savedReading,
          transcript,
          viewport,
          actions,
          onScopeResetUi: (kind) => {
            window.__scopeResets.push({ kind, scopeKey })
          },
        })

        window.__groupStreamApi = {
          stream: s,
          switchScope: (nextTopic, nextReading = null) => {
            setSavedReading(nextReading)
            setTopicId(nextTopic)
          },
          switchGroup: (nextGroupId) => {
            setSavedReading(null)
            setGroupId(nextGroupId)
          },
        }

        return (
          <section
            id="group-probe"
            data-scope={scopeKey}
            data-loading={String(s.loading)}
            data-count={String(s.history.length)}
            data-first-seq={String(s.history[0]?.sequence ?? '')}
            data-last-seq={String(s.history.at(-1)?.sequence ?? '')}
            data-unread-after={String(s.unreadAfter ?? 'null')}
            data-optimistic-count={String(s.optimisticMessages.length)}
            data-topics-count={String(s.topics.length)}
            data-error={s.loadError}
          >
            <div ref={transcript} style={{ height: '160px', overflow: 'auto' }}>
              {s.history.map((m) => (
                <div key={m.id} data-chat-item={m.id}>
                  {m.sequence}:{m.text}
                </div>
              ))}
            </div>
          </section>
        )
      }

      createRoot(document.getElementById('root')).render(
        <main style={{ padding: 20 }}>
          <SortableDemo />
          <GroupStreamDemo />
        </main>,
      )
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
      },
      logLevel: 'silent',
    })

    browser = await chromium.launch({
      headless: true,
      ...(process.platform === 'darwin' ? { channel: 'chrome' } : {}),
    })
    const page = await browser.newPage({ viewport: { width: 1100, height: 800 } })
    const pageErrors = []
    page.on('pageerror', (err) => pageErrors.push(err.message))
    await page.emulateMedia({ reducedMotion: 'reduce' })

    await page.route('https://seat14-fixture.test/', (route) =>
      route.fulfill({
        contentType: 'text/html',
        body: '<!doctype html><html><body><div id="root"></div></body></html>',
      }),
    )
    await page.goto('https://seat14-fixture.test/')

    // Install deterministic mock window.agents BEFORE harness.js initializes api.ts
    await page.evaluate(() => {
      window.__savedY = []
      window.__savedX = []
      window.__scopeResets = []
      window.__rpcLog = []
      window.__eventListeners = new Set()
      window.__pendingDeferred = {}

      const makeMessages = (start, end, prefix = 'msg') => {
        const list = []
        for (let seq = start; seq <= end; seq++) {
          list.push({
            id: `${prefix}-${seq}`,
            sequence: seq,
            kind: 'message',
            author: { kind: 'agent', employeeId: 'mira' },
            authorName: 'Mira',
            text: `Bridged message #${seq}`,
            mentions: [],
            deliveries: [],
            fingerprint: `fp-${prefix}-${seq}`,
            createdAt: 1700000000000 + seq * 1000,
          })
        }
        return list
      }

      const fullAllMessages = makeMessages(1, 240, 'msg')
      const topicBMessages = makeMessages(1, 8, 'topicB')

      window.agents = {
        mode: 'desktop',
        platform: 'macos',
        filePath: () => '',
        rendererReady: () => {},
        onUiRequest: () => () => {},
        answerUi: () => {},
        openExternal: async () => {},
        onEvent: (fn) => {
          window.__eventListeners.add(fn)
          return () => window.__eventListeners.delete(fn)
        },
        call: async (cmd, args = {}) => {
          window.__rpcLog.push({ cmd, args })
          if (cmd === 'chat.topic-list') {
            return [
              { id: 'general', name: 'General', createdAt: 1 },
              { id: 'topic-b', name: 'Topic B', createdAt: 2 },
            ]
          }
          if (cmd === 'chat.get') {
            return {
              id: args.id,
              readSequence: 35,
              lastIncomingSequence: 240,
              unread: true,
            }
          }
          if (cmd === 'chat.acknowledge') {
            return { acknowledged: true }
          }
          if (cmd === 'chat.history') {
            if (args.topicId === 'slow-stale-topic') {
              return new Promise((resolve) => {
                window.__pendingDeferred.slowStale = () =>
                  resolve({
                    messages: makeMessages(1, 5, 'stale'),
                    nextBefore: null,
                  })
              })
            }
            const dataset = args.topicId === 'topic-b' ? topicBMessages : fullAllMessages
            const limit = args.limit ?? 100
            if (args.around) {
              const idx = dataset.findIndex((m) => m.id === args.around)
              if (idx < 0) throw new Error('Unknown group message')
              const half = Math.floor(limit / 2)
              const from = Math.max(0, idx - half)
              const to = Math.min(dataset.length, from + limit)
              const slice = dataset.slice(from, to)
              return {
                messages: slice,
                nextBefore: from > 0 ? slice[0].sequence : null,
              }
            }
            if (typeof args.before === 'number') {
              const older = dataset.filter((m) => m.sequence < args.before)
              const from = Math.max(0, older.length - limit)
              const slice = older.slice(from)
              return {
                messages: slice,
                nextBefore: from > 0 ? slice[0].sequence : null,
              }
            }
            const from = Math.max(0, dataset.length - limit)
            const slice = dataset.slice(from)
            return {
              messages: slice,
              nextBefore: from > 0 ? slice[0].sequence : null,
            }
          }
          return {}
        },
      }
    })

    if (fs.existsSync(path.join(temp, 'harness.css'))) {
      await page.addStyleTag({ content: fs.readFileSync(path.join(temp, 'harness.css'), 'utf8') })
    }
    await page.addScriptTag({ content: fs.readFileSync(path.join(temp, 'harness.js'), 'utf8') })

    // 1. Verify runtime named exports & hook return shape
    const exp = await page.evaluate(() => ({
      exportsCheck: window.__exportsCheck,
      sortReturnKeys: window.__sortReturnKeys,
      groupStreamKeys: Object.keys(window.__groupStreamApi.stream).sort(),
    }))
    assert.deepEqual(exp.exportsCheck.groupStreamKeys, [
      'readGroupCache',
      'readStoredTopic',
      'readTopicCache',
      'useGroupHistoryStream',
      'writeGroupCache',
      'writeTopicCache',
    ])
    assert.deepEqual(exp.exportsCheck.sortableKeys, ['useSortableList'])
    assert.deepEqual(exp.sortReturnKeys, ['announcement', 'bindings', 'keys', 'phase', 'root'])
    assert.deepEqual(
      exp.groupStreamKeys,
      [
        'awayFromLatest',
        'before',
        'beforeRef',
        'botGraceTick',
        'follow',
        'handleOptimisticResult',
        'handleOptimisticSend',
        'handleSavedEdit',
        'hasLatestTailRef',
        'history',
        'jumpToLatestMessages',
        'latestBotOutgoingIdRef',
        'liveBotStream',
        'loadError',
        'loadOlder',
        'loadedHistory',
        'loading',
        'markLatestRead',
        'mergeHistory',
        'older',
        'optimisticMessages',
        'positioned',
        'readOrder',
        'replaceHistoryWindow',
        'scopeReadSequence',
        'scopeUnread',
        'scrollTarget',
        'sendingRef',
        'setAwayFromLatest',
        'setBefore',
        'setBotGraceTick',
        'setHistory',
        'setLiveBotStream',
        'setLoadError',
        'setSettledBotOutgoingId',
        'settledBotOutgoingId',
        'topics',
        'unreadAfter',
        'unreadAfterRef',
        'unseenBelow',
      ],
    )
    pass('Public Exports & Return Shape Contract: exact named exports and 40-key stream / 5-key sortable shapes verified')

    // 2. Verify useGroupHistoryStream >150-message gap-bridging (240 messages, anchor at msg-35)
    const probe = page.locator('#group-probe')
    await expect(probe).toHaveAttribute('data-loading', 'false')
    await expect(probe).toHaveAttribute('data-count', '240')
    await expect(probe).toHaveAttribute('data-first-seq', '1')
    await expect(probe).toHaveAttribute('data-last-seq', '240')
    await expect(probe).toHaveAttribute('data-unread-after', '35')
    await expect(probe).toHaveAttribute('data-topics-count', '2')

    const bridgedIntegrity = await page.evaluate(() => {
      const msgs = window.__groupStreamApi.stream.history
      const gaps = []
      for (let i = 1; i < msgs.length; i++) {
        if (msgs[i].sequence !== msgs[i - 1].sequence + 1) {
          gaps.push([msgs[i - 1].sequence, msgs[i].sequence])
        }
      }
      const historyCalls = window.__rpcLog.filter((entry) => entry.cmd === 'chat.history').map((entry) => entry.args)
      return {
        gaps,
        hasLatestTail: window.__groupStreamApi.stream.hasLatestTailRef.current,
        usedAround: historyCalls.some((a) => a.around === 'msg-35'),
        usedBackwardBridge: historyCalls.some((a) => typeof a.before === 'number'),
      }
    })
    assert.deepEqual(bridgedIntegrity.gaps, [], 'Expected 0 sequence gaps across 240 bridged messages')
    assert.equal(bridgedIntegrity.hasLatestTail, true)
    assert.equal(bridgedIntegrity.usedAround, true)
    assert.equal(bridgedIntegrity.usedBackwardBridge, true)
    pass('useGroupHistoryStream Gap-Bridging: bridged 240 messages (around msg-35 + bridgeBackwardToSequence) with 0 gaps')

    // 3. Verify optimisticSend -> optimisticResult lifecycle & scopeKey switch stale-epoch cancellation
    await page.evaluate(() => {
      window.__groupStreamApi.stream.handleOptimisticSend({
        clientMessageId: 'opt-1',
        text: 'Optimistic hello',
        files: [],
        mentions: [],
      })
    })
    await expect(probe).toHaveAttribute('data-optimistic-count', '1')

    await page.evaluate(() => {
      window.__groupStreamApi.stream.handleOptimisticResult('opt-1', {
        id: 'msg-241',
        sequence: 241,
        kind: 'message',
        author: { kind: 'operator' },
        authorName: 'You',
        text: 'Optimistic hello',
        mentions: [],
        deliveries: [],
        fingerprint: 'opt-1',
        createdAt: 1700000300000,
        clientMessageId: 'opt-1',
      })
    })
    await expect(probe).toHaveAttribute('data-optimistic-count', '0')
    await expect(probe).toHaveAttribute('data-count', '241')
    await expect(probe).toHaveAttribute('data-last-seq', '241')

    // Switch to slow-stale-topic (leaves request pending), then immediately switch to topic-b, then resolve stale response
    await page.evaluate(() => {
      window.__groupStreamApi.switchScope('slow-stale-topic')
    })
    await expect(probe).toHaveAttribute('data-scope', 'cg-seat14:slow-stale-topic')
    await page.evaluate(() => {
      window.__groupStreamApi.switchScope('topic-b')
    })
    await expect(probe).toHaveAttribute('data-scope', 'cg-seat14:topic-b')
    await expect(probe).toHaveAttribute('data-loading', 'false')
    await expect(probe).toHaveAttribute('data-count', '8')

    // Now resolve the delayed slow-stale-topic fetch and confirm scopeEpochRef rejects stale writes
    await page.evaluate(async () => {
      window.__pendingDeferred.slowStale?.()
      await new Promise((r) => setTimeout(r, 50))
    })
    await expect(probe).toHaveAttribute('data-scope', 'cg-seat14:topic-b')
    await expect(probe).toHaveAttribute('data-count', '8')
    const resets = await page.evaluate(() => window.__scopeResets)
    assert.ok(resets.some((r) => r.kind === 'scope'), 'Expected onScopeResetUi("scope") on scopeKey switch')
    pass('useGroupHistoryStream Actions & Epoch Safety: optimisticSend/Result & scopeKey switch stale-response cancellation verified')

    // 4. Verify useSortableList pointer drag reorder (axis: 'y' and axis: 'x'), keyboard Alt+Arrow, and Escape cancel
    // 4a. Pointer drag on axis: 'y' ('a' below 'b' -> ['b', 'a', 'c'])
    const rowA = page.locator('#list-y [data-sort-key="a"]')
    const rowB = page.locator('#list-y [data-sort-key="b"]')
    const boxA = await rowA.boundingBox()
    const boxB = await rowB.boundingBox()
    await page.mouse.move(boxA.x + boxA.width / 2, boxA.y + boxA.height / 2)
    await page.mouse.down()
    await page.mouse.move(boxA.x + boxA.width / 2, boxB.y + boxB.height - 2, { steps: 8 })
    await page.mouse.up()

    await expect(page.locator('[data-order-y]')).toHaveAttribute('data-order-y', 'b,a,c')
    await expect(page.locator('[data-announce-y]')).toHaveAttribute('data-announce-y', 'Moved Alpha to position 2 of 3')
    assert.deepEqual(await page.evaluate(() => window.__savedY), [['b', 'a', 'c']])

    // 4b. Pointer drag on axis: 'x' ('t1' past 't2' -> ['t2', 't1', 't3'])
    const tab1 = page.locator('#list-x [data-sort-key="t1"]')
    const tab2 = page.locator('#list-x [data-sort-key="t2"]')
    const tBox1 = await tab1.boundingBox()
    const tBox2 = await tab2.boundingBox()
    await page.mouse.move(tBox1.x + tBox1.width / 2, tBox1.y + tBox1.height / 2)
    await page.mouse.down()
    await page.mouse.move(tBox2.x + tBox2.width - 4, tBox1.y + tBox1.height / 2, { steps: 8 })
    await page.mouse.up()

    await expect(page.locator('[data-order-x]')).toHaveAttribute('data-order-x', 't2,t1,t3')
    await expect(page.locator('[data-announce-x]')).toHaveAttribute('data-announce-x', 'Moved Tab One to position 2 of 3')
    assert.deepEqual(await page.evaluate(() => window.__savedX), [['t2', 't1', 't3']])

    // 4c. Keyboard reorder: Alt+ArrowDown on 'a' (currently index 1 in ['b','a','c'] -> ['b','c','a'])
    await rowA.focus()
    await page.keyboard.press('Alt+ArrowDown')
    await expect(page.locator('[data-order-y]')).toHaveAttribute('data-order-y', 'b,c,a')
    await expect(page.locator('[data-announce-y]')).toHaveAttribute('data-announce-y', 'Moved Alpha to position 3 of 3')

    // And Alt+ArrowRight on 't1' (currently index 1 in ['t2','t1','t3'] -> ['t2','t3','t1'])
    await tab1.focus()
    await page.keyboard.press('Alt+ArrowRight')
    await expect(page.locator('[data-order-x]')).toHaveAttribute('data-order-x', 't2,t3,t1')
    await expect(page.locator('[data-announce-x]')).toHaveAttribute('data-announce-x', 'Moved Tab One to position 3 of 3')

    // 4d. Escape cancellation during active drag clears data-sort-dragging, data-sorting, and inline transform
    const rowBNow = page.locator('#list-y [data-sort-key="b"]')
    const rowCNow = page.locator('#list-y [data-sort-key="c"]')
    const bNowBox = await rowBNow.boundingBox()
    const cNowBox = await rowCNow.boundingBox()
    const savedYCountBeforeEscape = await page.evaluate(() => window.__savedY.length)

    await page.mouse.move(bNowBox.x + bNowBox.width / 2, bNowBox.y + bNowBox.height / 2)
    await page.mouse.down()
    await page.mouse.move(bNowBox.x + bNowBox.width / 2, cNowBox.y + cNowBox.height - 2, { steps: 6 })
    await expect(page.locator('[data-phase-y]')).toHaveAttribute('data-phase-y', 'dragging')
    await expect(rowBNow).toHaveAttribute('data-sort-dragging', 'true')

    await page.keyboard.press('Escape')
    await page.mouse.up()

    await expect(page.locator('[data-phase-y]')).toHaveAttribute('data-phase-y', 'idle')
    await expect(page.locator('[data-order-y]')).toHaveAttribute('data-order-y', 'b,c,a')
    await expect(page.locator('[data-announce-y]')).toHaveAttribute('data-announce-y', 'Reordering cancelled')

    const cleanDom = await page.evaluate(() => {
      const list = document.getElementById('list-y')
      const items = [...list.querySelectorAll('[data-sort-key]')]
      return {
        savedCount: window.__savedY.length,
        listSorting: list.dataset.sorting ?? null,
        bodySorting: document.body.dataset.messageSorting ?? null,
        anyDraggingAttr: items.some((el) => el.dataset.sortDragging || el.dataset.sortSettling),
        anyTransform: items.some((el) => el.style.transform !== ''),
      }
    })
    assert.equal(cleanDom.savedCount, savedYCountBeforeEscape, 'Escape cancellation must not invoke save()')
    assert.equal(cleanDom.listSorting, null)
    assert.equal(cleanDom.bodySorting, null)
    assert.equal(cleanDom.anyDraggingAttr, false)
    assert.equal(cleanDom.anyTransform, false)
    assert.deepEqual(pageErrors, [])

    pass('useSortableList Pointer (x/y), Alt+Arrow Keyboard & Escape Cancel: commits, announcements, and DOM style cleanup verified')
  } finally {
    await browser?.close()
    fs.rmSync(temp, { recursive: true, force: true })
  }
}

runStaticSplitAndBoundaryAudit()
await runDeterministicHooksHarness()
console.log(`ALL ${checks.length} SEAT-R3-14 CHECKS PASSED`)
