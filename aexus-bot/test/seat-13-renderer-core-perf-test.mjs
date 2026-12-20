// Seat 13 regression & performance verification:
// - CAT1-14: >150-message group with historical `around` saved reading anchor bridges contiguously to latest tail (0 gaps) with exact `unreadAfter` divider placement.
// - CAT1-01: `MessageReceipt` pre-send retry affordance (`retryableChatDelivery`), `reassignedTo`/`reassignedFrom`/`steeredAt` state handling, and live receipt updates.
// - CAT4-10: No `subtree: true` `MutationObserver` on `document.body`, delta `store:changed` fast-paths in `appStore`, `useCatalog` canonical empty-args fast-path, and `RichMessageText` incremental streaming split + zero full-message re-parse on `streaming -> !streaming`.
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
const out = path.resolve(process.env.AEXUS_BOT_TEST_ARTIFACTS || path.join(root, 'artifacts/seat-13', mode))
fs.mkdirSync(out, { recursive: true })

const checks = []
const pass = (label) => {
  checks.push(label)
  console.log(`PASS [seat-13:${mode}] ${label}`)
}

async function runUnitAndDomHarness() {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-seat13-dom-'))
  let browser
  try {
    const styles = [...fs.readFileSync(path.join(renderer, 'main.tsx'), 'utf8').matchAll(/import\s+(['"])([^'"]+\.css)\1/g)]
      .map(([, , file]) => 'import ' + JSON.stringify(file.startsWith('.') ? path.resolve(renderer, file) : file))
      .join('\n')

    const harnessSource = `
      import React, { useRef, useState } from 'react'
      import { createRoot } from 'react-dom/client'
      import { AppExternalStore, useEmployeeIds, useEmployeeEngines, useSessionSlice, useStoreSnapshot, usePreferencesSlice, useEmployeesMap, useEmployeeById, useAvatarCatalog } from './state/appStore'
      import { canonicalCatalogQuery } from './components/useCatalog'
      import { QuoteSelection } from './chat/QuoteSelection'
      import { MessageReceipt } from './chat/MessageReceipt'
      import { RichMessageText, splitStreamingMarkdown, createStreamSplitCursor, getRichMarkdownPerfStats, resetRichMarkdownPerfStats } from './chat/RichMessageText'
      import { selectedQuote, highlightQuote } from './chat/quoteTextRange'
      import { quoteText } from '../../shared/message-quotes'
      import { setInterfaceLanguage } from './i18n'
      ${styles}

      setInterfaceLanguage('en')

      window.__seat13Exports = {
        AppExternalStore,
        canonicalCatalogQuery,
        splitStreamingMarkdown,
        createStreamSplitCursor,
        getRichMarkdownPerfStats,
        resetRichMarkdownPerfStats,
        selectedQuote,
        highlightQuote,
        quoteText,
        hooks: {
          useEmployeeIds,
          useEmployeeEngines,
          useSessionSlice,
          useStoreSnapshot,
          usePreferencesSlice,
          useEmployeesMap,
          useEmployeeById,
          useAvatarCatalog,
        },
      }

      function HarnessApp() {
        const quoteContainer = useRef(null)
        const [streamState, setStreamState] = useState({ text: 'Initial paragraph.', streaming: true })
        const [receiptState, setReceiptState] = useState({
          deliveries: [
            {
              employeeId: 'emp-pre',
              mode: 'work',
              status: 'failed',
              error: 'Engine socket closed before send',
            },
            {
              employeeId: 'emp-started',
              mode: 'work',
              status: 'failed',
              taskId: 'task-9',
              deliveredAt: 1700000001000,
              readAt: 1700000001000,
              error: 'Turn aborted mid-stream',
            },
          ],
          members: [
            { id: 'emp-pre', title: 'Mira', ready: true, busy: false },
            { id: 'emp-started', title: 'Rowan', ready: true, busy: false },
            { id: 'emp-backup', title: 'Sora', ready: true, busy: false },
          ],
        })

        window.__setStreamState = setStreamState
        window.__setReceiptState = setReceiptState
        window.__retryCalls = []
        window.__reassignCalls = []

        return (
          <main style={{ padding: 24 }}>
            <div ref={quoteContainer} className="group-transcript" style={{ position: 'relative', minHeight: 220 }}>
              <article className="group-message from-employee" data-chat-item="m-stream">
                <RichMessageText
                  text={streamState.text}
                  streaming={streamState.streaming}
                  quoteText
                  stateKey="stream-msg"
                />
              </article>
            </div>
            <QuoteSelection
              container={quoteContainer}
              messages={[{ id: 'm-stream', source: streamState.text, authorName: 'Mira' }]}
              onQuote={(id, quote) => { window.__lastQuote = { id, quote } }}
            />
            <section id="receipt-stage" className="group-message from-user" style={{ marginTop: 24 }}>
              <MessageReceipt
                deliveries={receiptState.deliveries}
                members={receiptState.members}
                memberName={(id) => receiptState.members.find((m) => m.id === id)?.title ?? 'Former member'}
                onRetry={async (ids) => { window.__retryCalls.push(ids) }}
                onReassign={async (fromId, toId) => { window.__reassignCalls.push({ fromId, toId }) }}
              />
            </section>
          </main>
        )
      }

      createRoot(document.getElementById('root')).render(<HarnessApp />)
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
    const page = await browser.newPage({ viewport: { width: 1200, height: 900 } })
    const pageErrors = []
    page.on('pageerror', (err) => pageErrors.push(err.message))

    await page.route('https://seat13-fixture.test/', (route) =>
      route.fulfill({
        contentType: 'text/html',
        body: `<!doctype html><html data-theme="white"><body><div id="root"></div></body></html>`,
      }),
    )
    await page.goto('https://seat13-fixture.test/')

    // Install MutationObserver spy BEFORE mounting React tree to catch every observer registration.
    await page.evaluate(() => {
      window.__bodySubtreeObservers = []
      window.__allObserverRegistrations = []
      window.agents = {
        call: async () => ({}),
        onEvent: () => () => {},
      }
      const origObserve = MutationObserver.prototype.observe
      MutationObserver.prototype.observe = function (target, options) {
        const isBody = target === document.body || target === document.documentElement
        window.__allObserverRegistrations.push({
          tag: target?.nodeName,
          isBody: target === document.body,
          subtree: Boolean(options?.subtree),
          childList: Boolean(options?.childList),
          attributes: Boolean(options?.attributes),
        })
        if (isBody && options?.subtree) {
          window.__bodySubtreeObservers.push({ tag: target?.nodeName, options })
        }
        return origObserve.call(this, target, options)
      }
    })

    await page.addStyleTag({ content: fs.readFileSync(path.join(temp, 'harness.css'), 'utf8') })
    await page.addScriptTag({ content: fs.readFileSync(path.join(temp, 'harness.js'), 'utf8') })

    // 1A. Select text inside [data-chat-item="m-stream"] to activate QuoteSelection's SelectionToolbar + overlay observer!
    await page.evaluate(() => {
      const p = document.querySelector('[data-chat-item="m-stream"] p')
      const range = document.createRange()
      range.selectNodeContents(p)
      const sel = window.getSelection()
      sel.removeAllRanges()
      sel.addRange(range)
      document.dispatchEvent(new Event('selectionchange'))
    })
    await expect(page.getByRole('button', { name: 'Quote selected text', exact: true })).toBeVisible()
    const bodySubtreeCount = await page.evaluate(() => window.__bodySubtreeObservers.length)
    assert.equal(bodySubtreeCount, 0, 'QuoteSelection must NEVER attach a subtree:true MutationObserver on document.body')
    // Clear selection cleanly
    await page.evaluate(() => window.getSelection()?.removeAllRanges())
    pass('CAT4-10: QuoteSelection activates toolbar with 0 subtree:true MutationObservers on document.body')

    // 1B. Verify appStore delta `store:changed` fast-paths & useCatalog canonical args
    const storeDeltaResult = await page.evaluate(async () => {
      const { AppExternalStore, canonicalCatalogQuery, hooks } = window.__seat13Exports
      for (const name of [
        'useEmployeeIds',
        'useEmployeeEngines',
        'useSessionSlice',
        'useStoreSnapshot',
        'usePreferencesSlice',
        'useEmployeesMap',
        'useEmployeeById',
        'useAvatarCatalog',
      ]) {
        if (typeof hooks[name] !== 'function') throw new Error('Missing selector hook: ' + name)
      }

      const emptyQ = canonicalCatalogQuery({})
      const canonicalQ = canonicalCatalogQuery({ b: 2, a: 1, ignored: undefined })

      const store = new AppExternalStore()
      let prefNotifies = 0
      let mapNotifies = 0
      let empANotifies = 0
      let empBNotifies = 0
      store.subscribePreferences(() => { prefNotifies++ })
      store.subscribeEmployeesMap(() => { mapNotifies++ })
      store.subscribeEmployee('emp-a', () => { empANotifies++ })
      store.subscribeEmployee('emp-b', () => { empBNotifies++ })

      store.sync({
        revision: 10,
        preferences: { language: 'en', shellTheme: 'light', pageZoom: 1 },
        sessions: [
          { id: 'emp-a', title: 'Mira', role: 'Engineer', managementRole: 'employee', engine: 'codex', createdAt: 1 },
          { id: 'emp-b', title: 'Rowan', role: 'Designer', managementRole: 'employee', engine: 'claude', createdAt: 2 },
        ],
      })
      prefNotifies = 0
      mapNotifies = 0
      empANotifies = 0
      empBNotifies = 0

      const rpcCalls = []
      const transport = {
        async call(cmd, args) {
          rpcCalls.push({ cmd, args })
          if (cmd === 'settings.get') {
            return { language: 'en', shellTheme: 'dark', pageZoom: 1.1 }
          }
          if (cmd === 'session.status') {
            return [
              {
                id: args.employee,
                title: 'Mira Updated',
                role: 'Lead Engineer',
                managementRole: 'employee',
                engine: 'codex',
                lastReply: { id: 'r1', text: 'Done', createdAt: 100 },
              },
            ]
          }
          if (cmd === 'session.list') {
            return {
              revision: 13,
              preferences: { language: 'en', shellTheme: 'dark', pageZoom: 1.1 },
              sessions: [
                { id: 'emp-a', title: 'Mira Updated', role: 'Lead Engineer', managementRole: 'employee', engine: 'codex', createdAt: 1 },
                { id: 'emp-b', title: 'Rowan', role: 'Designer', managementRole: 'employee', engine: 'claude', createdAt: 2 },
                { id: 'emp-c', title: 'Sora', role: 'QA', managementRole: 'employee', engine: 'codex', createdAt: 3 },
              ],
            }
          }
          throw new Error('Unexpected RPC: ' + cmd)
        },
      }

      // Stale revision <= 10 -> skipped with 0 RPCs
      const rStale = await store.refreshFromEvent({ revision: 10 }, transport)
      const callsAfterStale = rpcCalls.length

      // Preferences-only delta -> settings.get only, 0 session.list, 0 employee notifications
      const rPrefs = await store.refreshFromEvent(
        {
          revision: 11,
          changes: {
            baseRevision: 10,
            revision: 11,
            fields: ['preferences'],
            employeeIds: [],
            authority: false,
            members: false,
            inbox: false,
          },
        },
        transport,
      )
      const snapshotAfterPrefs = {
        prefNotifies,
        mapNotifies,
        empANotifies,
        empBNotifies,
        shellTheme: store.getPreferences().shellTheme,
        calls: rpcCalls.map((c) => c.cmd),
      }

      // Single-employee reply/visual delta -> session.status({ employee: 'emp-a' }) only, 0 session.list, 0 emp-b notify
      const rEmp = await store.refreshFromEvent(
        {
          revision: 12,
          changes: {
            baseRevision: 11,
            revision: 12,
            fields: ['sessions'],
            employeeIds: ['emp-a'],
            authority: false,
            members: false,
            inbox: true,
          },
        },
        transport,
      )
      const snapshotAfterEmp = {
        prefNotifies,
        mapNotifies,
        empANotifies,
        empBNotifies,
        empATitle: store.getEmployeeById('emp-a')?.title,
        empALastReply: store.getEmployeeById('emp-a')?.lastReply?.id,
        calls: rpcCalls.map((c) => c.cmd),
      }

      // Explicit resync -> full session.list
      const rFull = await store.refreshFromEvent({ revision: 13, resync: true }, transport)

      return {
        emptyQ,
        canonicalQ,
        rStale,
        callsAfterStale,
        rPrefs,
        snapshotAfterPrefs,
        rEmp,
        snapshotAfterEmp,
        rFull,
        finalIds: [...store.getEmployeeIds()],
      }
    })

    assert.equal(storeDeltaResult.emptyQ, '')
    assert.equal(storeDeltaResult.canonicalQ, '{"a":1,"b":2}')
    assert.equal(storeDeltaResult.rStale.skipped, true)
    assert.equal(storeDeltaResult.callsAfterStale, 0)
    assert.equal(storeDeltaResult.rPrefs.targeted, 'preferences')
    assert.deepEqual(storeDeltaResult.snapshotAfterPrefs.calls, ['settings.get'])
    assert.equal(storeDeltaResult.snapshotAfterPrefs.prefNotifies, 1)
    assert.equal(storeDeltaResult.snapshotAfterPrefs.mapNotifies, 0)
    assert.equal(storeDeltaResult.snapshotAfterPrefs.empANotifies, 0)
    assert.equal(storeDeltaResult.snapshotAfterPrefs.empBNotifies, 0)
    assert.equal(storeDeltaResult.snapshotAfterPrefs.shellTheme, 'dark')
    assert.equal(storeDeltaResult.rEmp.targeted, 'employees')
    assert.deepEqual(storeDeltaResult.snapshotAfterEmp.calls, ['settings.get', 'session.status'])
    assert.equal(storeDeltaResult.snapshotAfterEmp.empANotifies, 1)
    assert.equal(storeDeltaResult.snapshotAfterEmp.empBNotifies, 0)
    assert.equal(storeDeltaResult.snapshotAfterEmp.empATitle, 'Mira Updated')
    assert.equal(storeDeltaResult.snapshotAfterEmp.empALastReply, 'r1')
    assert.equal(storeDeltaResult.rFull.targeted, 'full')
    assert.deepEqual(storeDeltaResult.finalIds, ['emp-a', 'emp-b', 'emp-c'])
    pass('CAT4-10: appStore applies delta store:changed fast-paths (0 session.list on stale/preferences/employee-reply deltas) and exposes all granular selectors')

    // 1C. RichMessageText incremental streaming cursor & streaming -> !streaming 0 full-reparse check
    const richPerfResult = await page.evaluate(async () => {
      const {
        splitStreamingMarkdown,
        createStreamSplitCursor,
        getRichMarkdownPerfStats,
        resetRichMarkdownPerfStats,
        selectedQuote,
        highlightQuote,
        quoteText,
      } = window.__seat13Exports

      const blocks = [
        '# Architecture Performance Report\n\nStreaming blocks settle incrementally without O(N^2) rescans.',
        'Paragraph two introduces **precise target quote** and inline math \\(a^2 + b^2 = c^2\\) for verification.',
        '```ts\nexport function computeDelta(rev: number): number {\n  return rev + 1\n}\n```',
        '| Metric | Before | After |\n| --- | --- | --- |\n| Re-parses | O(N^2) | O(N) |\n| Full re-parse on end | 1 | 0 |',
        '- Loose item alpha\n\n- Loose item beta\n\n- Loose item gamma',
        '$$\n\\sum_{k=1}^{n} k = \\frac{n(n+1)}{2}\n$$',
        '> Quoted engineering invariant one.\n>\n> Quoted engineering invariant two.',
        'Paragraph eight adds additional prose so total streaming payload exceeds 1,200 characters cleanly and exercises multiple settled segments across dozens of incremental token chunks.',
        'Paragraph nine confirms **final settled anchor** works identically with precise quote highlighting.',
      ]
      const fullDoc = blocks.join('\n\n')
      resetRichMarkdownPerfStats()

      // Unit check: incremental cursor matches fresh full split on every 35-char chunk while scanning O(totalLines) instead of O(chunks * totalLines)
      const incCursor = createStreamSplitCursor()
      let chunkSteps = 0
      for (let len = 40; len <= fullDoc.length; len += 35) {
        chunkSteps++
        const slice = fullDoc.slice(0, len)
        const inc = splitStreamingMarkdown(slice, incCursor)
        const fresh = splitStreamingMarkdown(slice, createStreamSplitCursor())
        if (JSON.stringify(inc) !== JSON.stringify(fresh)) {
          throw new Error(`Incremental split mismatch at len=${len}`)
        }
      }
      // Reset and measure ONLY incremental cursor line scans across 40 chunks
      resetRichMarkdownPerfStats()
      const benchCursor = createStreamSplitCursor()
      for (let len = 40; len <= fullDoc.length; len += 35) {
        splitStreamingMarkdown(fullDoc.slice(0, len), benchCursor)
      }
      splitStreamingMarkdown(fullDoc, benchCursor)
      const incrementalScanStats = getRichMarkdownPerfStats()

      resetRichMarkdownPerfStats()
      for (let len = 40; len <= fullDoc.length; len += 35) {
        splitStreamingMarkdown(fullDoc.slice(0, len), createStreamSplitCursor())
      }
      splitStreamingMarkdown(fullDoc, createStreamSplitCursor())
      const uncachedScanStats = getRichMarkdownPerfStats()

      // Now drive the live React <RichMessageText> component across streaming chunks -> streaming=false completion!
      resetRichMarkdownPerfStats()
      const waitFrames = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
      for (let len = 120; len < fullDoc.length; len += 180) {
        window.__setStreamState({ text: fullDoc.slice(0, len), streaming: true })
        await waitFrames()
      }
      window.__setStreamState({ text: fullDoc, streaming: true })
      await waitFrames()
      const beforeCompletion = getRichMarkdownPerfStats()

      // Flip streaming: true -> false with text unchanged!
      window.__setStreamState({ text: fullDoc, streaming: false })
      await waitFrames()
      const afterCompletion = getRichMarkdownPerfStats()

      // Verify precise quote extraction & highlighting on finalized DOM!
      const row = document.querySelector('[data-chat-item="m-stream"]')
      const strong = [...row.querySelectorAll('strong')].find((el) => el.textContent === 'final settled anchor')
      const range = document.createRange()
      range.selectNodeContents(strong)
      const extracted = selectedQuote(row, fullDoc, range)
      const expectedOffset = quoteText(fullDoc).indexOf('final settled anchor')
      const clearHighlight = highlightQuote(row, fullDoc, extracted)
      const highlightedText = [...CSS.highlights.get('agents-message-quote')][0]?.toString() ?? ''
      clearHighlight()

      return {
        fullDocLength: fullDoc.length,
        incrementalLinesScanned: incrementalScanStats.splitLinesScanned,
        uncachedLinesScanned: uncachedScanStats.splitLinesScanned,
        beforeCompletion,
        afterCompletion,
        extracted,
        expectedOffset,
        highlightedText,
      }
    })

    assert.ok(
      richPerfResult.incrementalLinesScanned * 2 < richPerfResult.uncachedLinesScanned,
      `Expected incremental split line scans (${richPerfResult.incrementalLinesScanned}) to be >2x lower than uncached (${richPerfResult.uncachedLinesScanned})`,
    )
    assert.equal(
      richPerfResult.afterCompletion.fullParses,
      richPerfResult.beforeCompletion.fullParses,
      'streaming -> !streaming transition must perform 0 full-message Markdown() re-parses',
    )
    assert.equal(
      richPerfResult.afterCompletion.segmentParses,
      richPerfResult.beforeCompletion.segmentParses,
      'streaming -> !streaming transition with unchanged text must perform 0 segment Markdown() re-parses',
    )
    assert.equal(
      richPerfResult.afterCompletion.mathParses,
      richPerfResult.beforeCompletion.mathParses,
      'streaming -> !streaming transition with unchanged text must perform 0 mathMarkdown() re-parses',
    )
    assert.equal(richPerfResult.extracted?.text, 'final settled anchor')
    assert.equal(richPerfResult.extracted?.offset, richPerfResult.expectedOffset)
    assert.equal(richPerfResult.highlightedText, 'final settled anchor')
    pass(
      `CAT4-10: RichMessageText incremental cursor cut line scans ${richPerfResult.uncachedLinesScanned} -> ${richPerfResult.incrementalLinesScanned} and performed 0 re-parses on streaming -> !streaming`,
    )

    // 2. CAT1-01: MessageReceipt pre-send retry affordance, post-send non-retry guard, reassignedTo handoff & live update
    const receiptStage = page.locator('#receipt-stage')
    const badge = receiptStage.locator('.message-receipt')
    await expect(badge).toHaveAttribute('data-receipt-state', 'read')
    await expect(badge).toHaveAttribute('data-receipt-attention', '2')
    await expect(receiptStage.locator('[data-receipt-retry-one="emp-pre"]')).toBeVisible()
    await expect(receiptStage.locator('[data-receipt-capsule="emp-pre"]')).toHaveAttribute('data-delivery-retryable', 'true')
    // Post-send failed delivery (has taskId + deliveredAt + readAt) must NOT expose duplicate Retry, only Reassign
    await expect(receiptStage.locator('[data-receipt-retry-one="emp-started"]')).toHaveCount(0)
    await expect(receiptStage.locator('[data-receipt-reassign-trigger="emp-started"]')).toBeVisible()

    // Click Retry on pre-send failed recipient
    await receiptStage.locator('[data-receipt-retry-one="emp-pre"]').click()
    const retryCalls = await page.evaluate(() => window.__retryCalls)
    assert.deepEqual(retryCalls, [['emp-pre']])

    // Click Reassign on emp-started -> emp-backup
    await receiptStage.locator('[data-receipt-reassign-trigger="emp-started"]').click()
    await page.locator('[data-receipt-reassign-to="emp-backup"]').click()
    const reassignCalls = await page.evaluate(() => window.__reassignCalls)
    assert.deepEqual(reassignCalls, [{ fromId: 'emp-started', toId: 'emp-backup' }])

    // Simulate live Core receipt update after retry + reassign settle
    await page.evaluate(() => {
      const now = Date.now()
      window.__setReceiptState((prev) => ({
        ...prev,
        deliveries: [
          {
            employeeId: 'emp-pre',
            mode: 'work',
            status: 'completed',
            taskId: 'task-retried',
            deliveredAt: now,
            readAt: now,
            retry: { at: now, by: { kind: 'operator' }, attempt: 1 },
          },
          {
            employeeId: 'emp-started',
            mode: 'work',
            status: 'failed',
            error: 'Turn aborted mid-stream',
            reassignedTo: 'emp-backup',
            reassignedAt: now,
          },
          {
            employeeId: 'emp-backup',
            mode: 'work',
            status: 'completed',
            taskId: 'task-handoff',
            deliveredAt: now,
            readAt: now,
            reassignedFrom: 'emp-started',
            reassignedAt: now,
            steeredAt: now,
          },
        ],
      }))
    })

    await expect(badge).toHaveAttribute('data-receipt-state', 'read')
    await expect(badge).not.toHaveAttribute('data-receipt-attention')
    await expect(receiptStage.locator('[data-receipt-retry-one="emp-pre"]')).toHaveCount(0)
    await expect(receiptStage.locator('[data-receipt-retry-one="emp-started"]')).toHaveCount(0)
    await expect(receiptStage.locator('[data-receipt-reassign-trigger="emp-started"]')).toHaveCount(0)
    await expect(receiptStage.locator('[data-receipt-capsule="emp-started"]')).toHaveAttribute(
      'data-delivery-reassigned-to',
      'emp-backup',
    )
    await expect(receiptStage.locator('[data-receipt-capsule="emp-backup"]')).toHaveAttribute(
      'data-delivery-reassigned-from',
      'emp-started',
    )
    await expect(receiptStage.locator('[data-receipt-capsule="emp-backup"]')).toHaveAttribute(
      'data-delivery-steered',
      'true',
    )

    assert.deepEqual(pageErrors, [])
    pass('CAT1-01: MessageReceipt renders pre-send retry control, suppresses retry/attention on reassigned source, and updates live')
  } finally {
    await browser?.close()
    fs.rmSync(temp, { recursive: true, force: true })
  }
}

async function runGroupGapAndUnreadE2E() {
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
    const mira = await f.create('Mira', 'Continuity Lab')
    const rowan = await f.create('Rowan', 'Continuity Lab')
    const miraToken = await f.token(mira.id)
    const rowanToken = await f.token(rowan.id)

    const group = await core('chat.create', {
      name: 'High-Volume Continuity',
      members: [mira.id, rowan.id],
      ownerId: mira.id,
    })
    const groupId = group.id

    // Publish 260 deterministic agent messages with anchor at Seq-045:
    // aroundPage=[1..100], tailPage=[161..260], leaving a 60-message gap [101..160] that MUST be bridged by bridgeBackwardToSequence!
    const TOTAL_MESSAGES = 260
    const ANCHOR_INDEX = 45 // 1-based sequence 45; 215 newer unread messages (46..260) follow!
    const posted = []
    for (let i = 1; i <= TOTAL_MESSAGES; i++) {
      const padded = String(i).padStart(3, '0')
      const tok = i % 2 === 1 ? miraToken : rowanToken
      const msg = await core(
        'chat.post',
        {
          id: groupId,
          text: `Continuity checkpoint Seq-${padded}: deterministic payload for gap-free history verification.`,
          clientMessageId: `seat13-msg-${padded}`,
        },
        tok,
      )
      posted.push(msg)
    }

    await f.until(async () => (await core('session.status')).every((row) => !row.busy), 'fixture idle')
    for (const row of await core('session.status')) {
      if (row.sessionId) await core('session.close', { id: row.sessionId })
    }

    const anchorMsg = posted[ANCHOR_INDEX - 1]
    const firstUnreadMsg = posted[ANCHOR_INDEX] // sequence 56

    // Acknowledge through Seq-055 via authenticated Core CLI socket so readSequence === 55 and 56..185 (130 msgs) remain unread!
    const ackRes = await core('chat.acknowledge', { id: groupId, messageId: anchorMsg.id })
    assert.equal(ackRes.acknowledged, true)
    assert.equal((await core('chat.get', { id: groupId })).readSequence, anchorMsg.sequence)

    if (web) {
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
      await f.stop()
      const env = { ...f.env, AEXUS_BOT_HIDDEN: '1', AEXUS_BOT_WIDTH: '1360', AEXUS_BOT_HEIGHT: '920' }
      delete env.ELECTRON_RUN_AS_NODE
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

    // Verify hidden window invariant on desktop
    if (app) {
      const windows = await app.evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows().map((w) => ({ visible: w.isVisible(), focused: w.isFocused() })),
      )
      assert.ok(windows.every((w) => !w.visible && !w.focused), 'Desktop test window must stay hidden and unfocused')
    }

    // Seed saved reading position (`following: false` anchored at message #55) in localStorage BEFORE switching to the group
    // and spy on `window.agents.call('chat.history', ...)` to prove the `around` anchor fetch + tail bridge executed!
    await page.evaluate(
      ({ groupId, anchorId, isWeb }) => {
        const webClientId = isWeb ? sessionStorage.getItem('aexus-bot-client') || 'web' : 'desktop'
        const storageKey = `aexus-reading-position-${webClientId}:group:${groupId}`
        localStorage.setItem(storageKey, JSON.stringify({ messageId: anchorId, offset: 0, following: false }))
        window.__chatHistoryCalls = []
        try {
          const origCall = window.agents.call.bind(window.agents)
          window.agents.call = async (cmd, args) => {
            if (cmd === 'chat.history') {
              window.__chatHistoryCalls.push(args ? { ...args } : {})
            }
            return origCall(cmd, args)
          }
        } catch {
          // Electron contextBridge freezes window.agents; desktop verifies around+bridge via loaded sequence range 5..185 (181 msgs > 100-item page limit).
        }
      },
      { groupId, anchorId: anchorMsg.id, isWeb: web },
    )

    // Double-check exact storage key used by `readingPosition` by inspecting it or reading `useReadingPosition.ts`
    const groupState = await page.evaluate(
      ({ groupId }) => window.agents.call('chat.get', { id: groupId }),
      { groupId },
    )
    assert.equal(groupState.readSequence, anchorMsg.sequence)
    assert.equal(groupState.unread, true)

    // Switch to the group!
    await page.evaluate(({ groupId }) => window.agents.call('view.open', { kind: 'messages', chatId: groupId }), {
      groupId,
    })
    const groupView = page.locator('.group-conversation')
    await expect(groupView.locator('.group-title')).toContainText('High-Volume Continuity')

    // Wait for initial bridged load to finish (`aria-busy="false"`)
    const transcript = groupView.locator('.group-transcript')
    await expect(transcript).toHaveAttribute('aria-busy', 'false', { timeout: 15000 })

    // Verify total loaded message count in MessageViewport (`data-message-count`):
    // `around: msg55` loads ~[seq 5 .. seq 104], `tailPage` loads [seq 86 .. seq 185] (or bridged seamlessly) ->
    // contiguous from start of `aroundPage` all the way to `Seq-185` (0 gaps)!
    const viewportEl = groupView.locator('.message-viewport')
    await expect
      .poll(async () => Number((await viewportEl.getAttribute('data-message-count')) || '0'), { timeout: 15000 })
      .toBeGreaterThanOrEqual(TOTAL_MESSAGES - 10)

    if (web) {
      const historyRpcCalls = await page.evaluate(() => window.__chatHistoryCalls || [])
      assert.ok(
        historyRpcCalls.some((args) => args.around === anchorMsg.id),
        `Expected chat.history around anchor (${anchorMsg.id}), got: ${JSON.stringify(historyRpcCalls)}`,
      )
      assert.ok(
        historyRpcCalls.some((args) => typeof args.before === 'number'),
        `Expected chat.history bridge call with before cursor across 260-msg gap, got: ${JSON.stringify(historyRpcCalls)}`,
      )
    }

    // Verify exact UnreadDivider placement: must sit immediately before firstUnreadMsg (`Seq-056`)!
    const unreadPlacement = await page.evaluate(
      ({ firstUnreadId, anchorId }) => {
        const scroller = document.querySelector('.group-transcript')
        const divider = scroller?.querySelector('[data-unread-boundary]')
        if (!divider) return { foundDivider: false }
        const nextRow = divider.nextElementSibling
        const nextMsgEl = nextRow?.matches('[data-group-message]')
          ? nextRow
          : nextRow?.querySelector('[data-group-message]')
        const prevRow = divider.previousElementSibling
        const prevMsgEl = prevRow?.matches('[data-group-message]')
          ? prevRow
          : prevRow?.querySelector('[data-group-message]')
        return {
          foundDivider: true,
          nextMessageId: nextMsgEl?.getAttribute('data-group-message') ?? null,
          prevMessageId: prevMsgEl?.getAttribute('data-group-message') ?? null,
          matchesFirstUnread: nextMsgEl?.getAttribute('data-group-message') === firstUnreadId,
          afterAnchor: prevMsgEl?.getAttribute('data-group-message') === anchorId,
        }
      },
      { firstUnreadId: firstUnreadMsg.id, anchorId: anchorMsg.id },
    )
    assert.equal(unreadPlacement.foundDivider, true, 'UnreadDivider ([data-unread-boundary]) must be rendered')
    assert.equal(
      unreadPlacement.nextMessageId,
      firstUnreadMsg.id,
      `UnreadDivider must precede Seq-046 (${firstUnreadMsg.id}), got ${unreadPlacement.nextMessageId}`,
    )

    // Walk downward through the virtualized transcript from the anchor all the way to the latest tail (`Seq-185`)
    // collecting every rendered `Seq-NNN` checkpoint to prove ZERO missing sequence numbers!
    const seenSequences = await page.evaluate(async () => {
      const scroller = document.querySelector('.group-transcript')
      if (!scroller) return []
      const seen = new Set()
      const harvest = () => {
        for (const node of scroller.querySelectorAll('[data-group-message]')) {
          const text = node.textContent || ''
          const m = /Seq-(\d{3})/.exec(text)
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

    assert.ok(
      seenSequences[0] <= 10,
      `around(Seq-055) must load historical prefix <= Seq-010 (plain tail fetch would start at Seq-086), got min=${seenSequences[0]}`,
    )
    assert.ok(seenSequences.includes(ANCHOR_INDEX), `Must include anchor Seq-055 (got min=${seenSequences[0]})`)
    assert.equal(
      seenSequences.at(-1),
      TOTAL_MESSAGES,
      `Must reach latest tail Seq-${TOTAL_MESSAGES} (got max=${seenSequences.at(-1)})`,
    )
    const gaps = []
    for (let i = 1; i < seenSequences.length; i++) {
      if (seenSequences[i] !== seenSequences[i - 1] + 1) {
        gaps.push([seenSequences[i - 1], seenSequences[i]])
      }
    }
    assert.deepEqual(
      gaps,
      [],
      `Expected 0 sequence gaps from Seq-${seenSequences[0]}..Seq-${seenSequences.at(-1)}, found gaps: ${JSON.stringify(gaps)}`,
    )

    if (web) {
      const liveBodySubtree = await page.evaluate(() => window.__liveBodySubtreeObservers || 0)
      assert.equal(liveBodySubtree, 0, 'Live Web app must attach 0 subtree:true MutationObservers on document.body')
    }

    assert.deepEqual(errors, [])
    pass(
      `CAT1-14: Group with ${TOTAL_MESSAGES} messages & around anchor Seq-045 bridged contiguously (${seenSequences[0]}..${seenSequences.at(-1)}, 0 gaps) with exact UnreadDivider before Seq-046`,
    )
  } finally {
    try {
      await app?.close()
      await browser?.close()
    } finally {
      await f?.close()
    }
  }
}

await runUnitAndDomHarness()
await runGroupGapAndUnreadE2E()

fs.writeFileSync(
  path.join(out, 'result.json'),
  JSON.stringify(
    {
      passed: true,
      seat: '13',
      mode,
      checks,
      modelCalls: 0,
      productionDataUsed: false,
    },
    null,
    2,
  ),
)
console.log(`ALL SEAT-13 CHECKS PASSED (${mode})`)
