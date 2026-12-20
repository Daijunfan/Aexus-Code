// Seat 28 regression, architecture & UI verification (Desktop hidden-window AEXUS_BOT_HIDDEN=1 & Headless --web):
// 1. R2-BLT-01: Verify surviving Markdown & Bot streaming modules (`RichMessageText.tsx`, `MessageRichBody.tsx`,
//    `MessageCodeBlock.tsx`, `MathFormula.tsx`, `MessageViewport.tsx`, `BotChannelConversation.tsx`,
//    `DotGrokConversation.tsx`, `BotMessageRow.tsx`) are <= 750 LOC.
// 2. R2-WEB-01 / R6-UI-01: `RichMessageText` `aexus://` in-app link matching (`.aexus-inline-link.is-inapp`,
//    `data-link-kind="inapp"`), external link interception via `api.openExternal` (zero `target="_blank"`,
//    zero `external.open` RPCs, zero popups), and stream-completion parse cache retention (`streaming: true -> false`
//    performs 0 full re-parses).
// 3. CAT4-10: Preserve `MessageViewport` 1,000-message O(N) scaling (< 500ms render, virtualized DOM subset).
// 4. Live Full-App E2E (AEXUS_BOT_HIDDEN=1 desktop & --web headless Chromium) against real `BotChannelConversation`
//    & `RichMessageText` / `BotMessageRow`.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { build } from 'esbuild'
import { chromium, expect } from '@playwright/test'
import { launchIsolatedApp } from './fixtures/e2e-harness.mjs'

const root = path.resolve(import.meta.dirname, '..')
const renderer = path.join(root, 'src/renderer/src')
const web = process.argv.includes('--web')
const mode = web ? 'web' : 'desktop'
const out = path.resolve(process.env.AEXUS_BOT_TEST_ARTIFACTS || path.join(root, 'artifacts/seat-28', mode))
fs.mkdirSync(out, { recursive: true })

const checks = []
const pass = (label) => {
  checks.push(label)
  console.log(`PASS [seat-28:${mode}] ${label}`)
}

function verifyLineBounds() {
  const survivingFiles = [
    'src/renderer/src/chat/RichMessageText.tsx',
    'src/renderer/src/chat/MessageRichBody.tsx',
    'src/renderer/src/chat/MessageCodeBlock.tsx',
    'src/renderer/src/chat/MathFormula.tsx',
    'src/renderer/src/chat/MessageViewport.tsx',
    'src/renderer/src/components/BotChannelConversation.tsx',
    'src/renderer/src/components/bots/DotGrokConversation.tsx',
    'src/renderer/src/components/bots/BotMessageRow.tsx',
  ]

  const counts = {}
  for (const rel of survivingFiles) {
    const abs = path.join(root, rel)
    assert.ok(fs.existsSync(abs), `Expected surviving file to exist: ${rel}`)
    const rawContent = fs.readFileSync(abs, 'utf8')
    const lines = rawContent.split('\n').length
    const loc = rawContent.endsWith('\n') ? lines - 1 : lines
    counts[path.basename(rel)] = loc
    assert.ok(loc <= 750, `R2-BLT-01: ${rel} has ${loc} LOC (must be <= 750 LOC)`)
  }
  pass(`R2-BLT-01: All 8 surviving Markdown & Bot streaming modules are <= 750 LOC (${JSON.stringify(counts)})`)
}

async function runDomAndPerfHarness() {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-seat28-dom-'))
  let browser
  try {
    const styles = [...fs.readFileSync(path.join(renderer, 'main.tsx'), 'utf8').matchAll(/import\s+(['"])([^'"]+\.css)\1/g)]
      .map(([, , file]) => 'import ' + JSON.stringify(file.startsWith('.') ? path.resolve(renderer, file) : file))
      .join('\n')

    const harnessSource = `
      import React, { useRef, useState } from 'react'
      import { createRoot } from 'react-dom/client'
      import {
        RichMessageText,
        getRichMarkdownPerfStats,
        resetRichMarkdownPerfStats,
      } from './chat/RichMessageText'
      import { MessageViewport } from './chat/MessageViewport'
      import { installGlobalHubEntityEventListener } from './navigation/hubRouter'
      import { setInterfaceLanguage } from './i18n'
      import './styles/rich-message-text.css'
      import './styles/math-formula.css'
      import './styles/message-viewport.css'
      ${styles}

      setInterfaceLanguage('en')
      if (typeof installGlobalHubEntityEventListener === 'function') {
        installGlobalHubEntityEventListener()
      }

      window.__seat28 = {
        getRichMarkdownPerfStats,
        resetRichMarkdownPerfStats,
      }

      function HarnessApp() {
        const [mdState, setMdState] = useState({
          text: 'Links: [Open View](aexus://messages/inbox) | [Docs](https://example.com) | https://example.org | [Blocked](javascript:alert(1)) | Math: $E = mc^2$',
          streaming: false,
        })
        const [txItems, setTxItems] = useState([])
        const scrollRef = useRef(null)
        const viewportApiRef = useRef(null)
        window.__setMdState = setMdState
        window.__setTxItems = setTxItems

        return (
          <div className="aexus-bot-root" data-host-mode="standalone" style={{ minHeight: '100%', height: 'auto', overflow: 'visible' }}>
            <main style={{ padding: 20, height: '820px', display: 'flex', flexDirection: 'column', gap: 16 }}>
              <section id="md-stage">
                <RichMessageText stateKey="seat28-md" text={mdState.text} streaming={mdState.streaming} />
              </section>
              <section
                id="tx-stage"
                ref={scrollRef}
                style={{ flex: 1, minHeight: 420, height: 420, overflowY: 'auto', position: 'relative' }}
              >
                {txItems.length > 0 && (
                  <MessageViewport
                    items={txItems}
                    scrollRef={scrollRef}
                    apiRef={viewportApiRef}
                    following={() => false}
                    onProgrammaticScroll={() => {}}
                    renderItem={(item) => (
                      <div className="seat28-tx-row" data-tx-id={item.id} style={{ padding: '8px 12px' }}>
                        <RichMessageText stateKey={item.id} text={item.text} />
                      </div>
                    )}
                  />
                )}
              </section>
            </main>
            <div className="aexus-bot-portal-host" />
          </div>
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
      ...(process.platform === 'darwin' && !fs.existsSync(chromium.executablePath()) ? { channel: 'chrome' } : {}),
    })
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
    const pageErrors = []
    const popups = []
    page.on('pageerror', (err) => pageErrors.push(err.message))
    page.on('popup', (p) => popups.push(p.url()))

    await page.route('https://seat28-fixture.test/', (route) =>
      route.fulfill({
        contentType: 'text/html',
        body: '<!doctype html><html data-theme="white"><body><div id="root"></div></body></html>',
      }),
    )
    await page.goto('https://seat28-fixture.test/')

    await page.evaluate(() => {
      window.__openExternalCalls = []
      window.__rpcCalls = []
      window.agents = {
        mode: 'desktop',
        platform: 'macos',
        filePath: () => '',
        rendererReady: () => {},
        openExternal: async (url) => {
          window.__openExternalCalls.push(url)
        },
        onUiRequest: () => () => {},
        answerUi: () => {},
        onEvent: () => () => {},
        call: async (cmd, args) => {
          window.__rpcCalls.push({ cmd, args })
          return {}
        },
      }
    })

    if (fs.existsSync(path.join(temp, 'harness.css'))) {
      await page.addStyleTag({ content: fs.readFileSync(path.join(temp, 'harness.css'), 'utf8') })
    }
    await page.addScriptTag({ content: fs.readFileSync(path.join(temp, 'harness.js'), 'utf8') })

    // 1. Verify R2-WEB-01 / R6-UI-01 link rendering & click interception
    const inAppLink = page.locator('#md-stage a.aexus-inline-link.is-inapp[data-link-kind="inapp"]')
    await expect(inAppLink).toHaveCount(1)
    await expect(inAppLink).toHaveText('Open View')
    assert.equal(await inAppLink.getAttribute('href'), 'aexus://messages/inbox')
    assert.equal(await inAppLink.getAttribute('target'), null, 'In-app link must NOT set target="_blank"')

    const extLinks = page.locator('#md-stage a.aexus-inline-link.is-external[data-link-kind="external"]')
    await expect(extLinks).toHaveCount(2)
    assert.equal(await extLinks.nth(0).getAttribute('href'), 'https://example.com')
    assert.equal(await extLinks.nth(0).getAttribute('target'), null, 'External markdown link must NOT set target="_blank"')
    assert.equal(await extLinks.nth(1).getAttribute('href'), 'https://example.org')
    assert.equal(await extLinks.nth(1).getAttribute('target'), null, 'Bare auto-link must NOT set target="_blank"')
    assert.equal(await page.locator('#md-stage a[href^="javascript:"]').count(), 0, 'javascript: links must be rejected')

    await page.evaluate(() => {
      window.__openExternalCalls.length = 0
      window.__rpcCalls.length = 0
    })
    await extLinks.nth(0).click()
    await extLinks.nth(1).click()
    await inAppLink.click()

    await expect
      .poll(() => page.evaluate(() => window.__rpcCalls.some((c) => c.cmd === 'view.open' || c.cmd === 'view.select')))
      .toBe(true)

    const linkAudit = await page.evaluate(() => ({
      openExternal: window.__openExternalCalls.slice(),
      rpcs: window.__rpcCalls.slice(),
    }))
    assert.equal(popups.length, 0, 'Clicking links in RichMessageText must never spawn popup windows')
    assert.deepEqual(linkAudit.openExternal, ['https://example.com', 'https://example.org'])
    assert.equal(
      linkAudit.rpcs.some((c) => c.cmd === 'external.open'),
      false,
      'RichMessageText must call api.openExternal, NOT Core external.open RPC',
    )
    pass('R2-WEB-01 / R6-UI-01: RichMessageText renders aexus:// in-app links, blocks javascript:, and routes external links via api.openExternal with 0 popups & 0 external.open RPCs')

    // 2. Verify streaming incremental commit & 0 full re-parse on streaming: true -> false
    const streamPerf = await page.evaluate(async () => {
      const { getRichMarkdownPerfStats, resetRichMarkdownPerfStats } = window.__seat28
      const nextFrame = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))

      const blocks = []
      for (let i = 1; i <= 40; i++) {
        if (i % 5 === 0) {
          blocks.push('```ts\nconst block' + i + ' = ' + i + '\n```')
        } else {
          blocks.push(`### Heading ${i}\nParagraph ${i} with **bold**, \`code_${i}\`, and [Ref](https://example.com/${i}).`)
        }
      }

      resetRichMarkdownPerfStats()
      let acc = ''
      for (let i = 0; i < blocks.length; i++) {
        acc += (i > 0 ? '\n\n' : '') + blocks[i]
        window.__setMdState({ text: acc, streaming: true })
        await nextFrame()
      }

      const containerSelector = '#md-stage .rich-message-text, #md-stage > div'
      const firstBlockBefore = document.querySelector(containerSelector)?.firstElementChild
      const statsBeforeFinish = getRichMarkdownPerfStats()

      // Flip streaming: true -> false with identical finalized text
      window.__setMdState({ text: acc, streaming: false })
      await nextFrame()

      const statsAfterIdenticalFinish = getRichMarkdownPerfStats()
      const firstBlockAfter = document.querySelector(containerSelector)?.firstElementChild

      // Stream another 30-block message and append a final tail phrase right as streaming flips true -> false
      resetRichMarkdownPerfStats()
      let acc2 = ''
      for (let i = 0; i < 30; i++) {
        acc2 += (i > 0 ? '\n\n' : '') + `Paragraph ${i}: incremental streaming verification block with **emphasis**.`
        window.__setMdState({ text: acc2, streaming: true })
        await nextFrame()
      }
      const prefixElBefore = document.querySelector(containerSelector)?.firstElementChild
      const statsBeforeTailFinish = getRichMarkdownPerfStats()

      window.__setMdState({ text: acc2 + ' Final trailing token.', streaming: false })
      await nextFrame()
      const statsAfterTailFinish = getRichMarkdownPerfStats()
      const prefixElAfter = document.querySelector(containerSelector)?.firstElementChild

      return {
        identicalDeltaFullParses: statsAfterIdenticalFinish.fullParses - statsBeforeFinish.fullParses,
        identicalDeltaSegmentParses: statsAfterIdenticalFinish.segmentParses - statsBeforeFinish.segmentParses,
        sameFirstNode: Boolean(firstBlockBefore && firstBlockBefore === firstBlockAfter),
        tailFinishDeltaFullParses: statsAfterTailFinish.fullParses - statsBeforeTailFinish.fullParses,
        tailFinishDeltaSegmentParses: statsAfterTailFinish.segmentParses - statsBeforeTailFinish.segmentParses,
        samePrefixNodeOnTailFinish: Boolean(prefixElBefore && prefixElBefore === prefixElAfter),
      }
    })

    assert.equal(streamPerf.identicalDeltaFullParses, 0, 'Flipping streaming true -> false on identical text must perform 0 full parses')
    assert.equal(streamPerf.identicalDeltaSegmentParses, 0, 'Flipping streaming true -> false on identical text must perform 0 segment parses')
    assert.equal(streamPerf.sameFirstNode, true, 'Committed prefix DOM nodes must be reused across stream completion')
    assert.equal(streamPerf.tailFinishDeltaFullParses, 0, 'Tail completion must perform 0 full parses')
    assert.equal(streamPerf.tailFinishDeltaSegmentParses, 1, 'Final chunk on completion must parse only the un-committed tail segment once')
    assert.equal(streamPerf.samePrefixNodeOnTailFinish, true, 'Committed prefix DOM nodes must remain untouched on tail completion')
    pass('R2-WEB-01: RichMessageText retains committed prefix & tail cache across streaming: true -> false (0 full re-parses)')

    // 3. Verify CAT4-10 preservation: 1,000-message MessageViewport O(N) scaling
    const cat410Result = await page.evaluate(async () => {
      const nextFrame = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
      const makeItems = (count) =>
        Array.from({ length: count }, (_, i) => ({
          id: `msg_${count}_${i}`,
          text: i % 5 === 0 ? `Resolved answer #${i} with **markdown** and \`code_${i}\`.` : `Deterministic plain prose response #${i} for linear O(N) verification.`,
        }))

      window.__setTxItems(makeItems(40))
      await nextFrame()

      const items1000 = makeItems(1000)
      const tStart = performance.now()
      window.__setTxItems(items1000)
      await nextFrame()
      const ms1000 = performance.now() - tStart
      const mountedRows = document.querySelectorAll('#tx-stage .seat28-tx-row').length

      return { ms1000, mountedRows }
    })

    assert.ok(cat410Result.mountedRows > 0 && cat410Result.mountedRows < 120, `Expected virtualized subset (<120 of 1000 rows), got ${cat410Result.mountedRows}`)
    assert.ok(
      cat410Result.ms1000 < 500,
      `1,000 MessageViewport items must render in < 500ms (got ${cat410Result.ms1000.toFixed(1)}ms)`,
    )
    assert.deepEqual(pageErrors, [], `Unexpected page errors in DOM harness: ${JSON.stringify(pageErrors)}`)
    pass(
      `CAT4-10: MessageViewport + RichMessageText rendered 1,000 items in ${cat410Result.ms1000.toFixed(1)}ms (${cat410Result.mountedRows} mounted rows)`,
    )
  } finally {
    await browser?.close()
    fs.rmSync(temp, { recursive: true, force: true })
  }
}

async function runLiveAppMarkdownE2E() {
  const popups = []
  const ui = await launchIsolatedApp({
    web,
    prepareSeed: async ({ f }) => {
      await f.cli('settings', 'set', '--language', 'en')
    },
  })

  try {
    ui.page.on('popup', (p) => popups.push(p.url()))

    if (!web && ui.app) {
      const windows = await ui.app.evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows().map((w) => ({ visible: w.isVisible(), focused: w.isFocused() })),
      )
      assert.ok(
        windows.every((w) => !w.visible && !w.focused),
        `Desktop test window must stay hidden and unfocused: ${JSON.stringify(windows)}`,
      )
    }

    const workDir = path.join(ui.tempDir, 'ws-seat28')
    fs.mkdirSync(workDir, { recursive: true })
    const emp = await ui.call('card.create', {
      title: 'Seat28 Markdown Bot',
      role: 'Publisher',
      engine: 'codex',
      cwd: workDir,
    })
    const botChannel = await ui.call('chat.create', {
      name: 'Seat28 Rich Markdown Channel',
      kind: 'channel',
      members: [emp.id],
      ownerId: emp.id,
      storage: { mode: 'create' },
    })

    const richText = [
      '# Markdown Parity Check',
      '',
      'Check links: [Open View](aexus://messages/inbox) and [Docs](https://example.com/docs) and https://example.org/guide',
      '',
      '```ts',
      'export const ready = true',
      '```',
    ].join('\n')

    const empTok = await ui.f.token(emp.id)
    const posted = await ui.f.request(empTok, 'chat.post', {
      id: botChannel.id,
      text: richText,
      clientMessageId: 's28-rich-1',
    })
    assert.ok(posted.ok, `chat.post failed: ${posted.error}`)

    await ui.call('view.open', { kind: 'messages', chatId: botChannel.id })
    const conv = ui.page.locator(`.bot-channel-conversation[data-bot-channel-id="${botChannel.id}"]`)
    await conv.waitFor({ state: 'visible', timeout: 15_000 })

    // Switch to Channel (stream) view so full RichMessageText links & code blocks render
    await conv.getByRole('button', { name: 'Channel view' }).click()

    const liveInApp = conv.locator('a.aexus-inline-link.is-inapp[data-link-kind="inapp"]')
    const liveExt = conv.locator('a.aexus-inline-link.is-external[data-link-kind="external"]')
    await expect(liveInApp).toHaveCount(1)
    await expect(liveInApp).toHaveAttribute('href', 'aexus://messages/inbox')
    await expect(liveExt).toHaveCount(2)
    await expect(liveExt.nth(0)).toHaveAttribute('href', 'https://example.com/docs')
    await expect(liveExt.nth(1)).toHaveAttribute('href', 'https://example.org/guide')

    // Intercept external link opening cleanly without opening real OS/browser windows
    if (!web && ui.app) {
      await ui.app.evaluate(({ ipcMain }) => {
        globalThis.__seat28OpenedUrls = []
        ipcMain.removeHandler('shell:openExternal')
        ipcMain.handle('shell:openExternal', async (_event, url) => {
          globalThis.__seat28OpenedUrls.push(url)
        })
      })
    } else {
      await ui.page.evaluate(() => {
        window.__seat28OpenedUrls = []
        window.open = (u) => {
          window.__seat28OpenedUrls.push(String(u))
          return null
        }
      })
    }

    await liveExt.nth(0).click()
    await liveExt.nth(1).click()
    const openedUrls =
      !web && ui.app
        ? await ui.app.evaluate(() => globalThis.__seat28OpenedUrls)
        : await ui.page.evaluate(() => window.__seat28OpenedUrls)
    assert.deepEqual(openedUrls, ['https://example.com/docs', 'https://example.org/guide'])
    assert.equal(popups.length, 0, 'Clicking external links in live BotChannel bubble must not spawn popup tabs')

    // Click in-app aexus://messages link -> navigates in-app to messages root
    await liveInApp.click()
    await expect
      .poll(async () => {
        const v = await ui.call('view.get')
        return `${v.kind}:${v.chatId ?? ''}`
      }, { timeout: 8_000 })
      .toBe('messages:')
    assert.equal(popups.length, 0, 'Clicking aexus:// link must not spawn popup tabs')

    if (!web && ui.app) {
      const windowsAfter = await ui.app.evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows().map((w) => ({ visible: w.isVisible(), focused: w.isFocused() })),
      )
      assert.ok(
        windowsAfter.every((w) => !w.visible && !w.focused),
        `Desktop test window must remain hidden after link clicks: ${JSON.stringify(windowsAfter)}`,
      )
    }

    await ui.assertHiddenWindows()
    assert.deepEqual(ui.errors, [], `Unexpected page errors in live E2E (${mode}): ${JSON.stringify(ui.errors)}`)
    pass(
      `Live E2E (${mode}): BotChannelConversation + RichMessageText api.openExternal & aexus://messages link navigation verified with 0 visible windows/popups`,
    )
  } finally {
    await ui.cleanClose()
  }
}

try {
  verifyLineBounds()
  await runDomAndPerfHarness()
  await runLiveAppMarkdownE2E()

  fs.mkdirSync(out, { recursive: true })
  fs.writeFileSync(
    path.join(out, 'result.json'),
    JSON.stringify(
      {
        passed: true,
        seat: '28',
        mode,
        checks,
        modelCalls: 0,
        productionDataUsed: false,
      },
      null,
      2,
    ),
  )
  console.log(`ALL SEAT-28 CHECKS PASSED (${mode})`)
} catch (err) {
  fs.mkdirSync(out, { recursive: true })
  fs.writeFileSync(
    path.join(out, 'failure.json'),
    JSON.stringify(
      {
        passed: false,
        seat: '28',
        mode,
        checks,
        error: err instanceof Error ? err.stack || err.message : String(err),
      },
      null,
      2,
    ),
  )
  throw err
}
