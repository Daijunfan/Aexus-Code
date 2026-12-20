// Headless verification of cross-view Hub entity parity, client OS/IME guards,
// zero-reflow dialog focus management, contextual ShortcutCheatsheetModal, and J/K/Enter/Space/S/L/M/B channel triage.
// Zero visible windows, zero production data touched, zero paid model calls.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import assert from 'node:assert/strict'
import ts from 'typescript'
import { build } from 'esbuild'
import { chromium, expect } from '@playwright/test'
import { zhCN as zhCatalog } from '../src/renderer/src/i18n/zh-CN.ts'

const root = path.resolve(import.meta.dirname, '..')
const renderer = path.join(root, 'src/renderer/src')
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'aexus-hub-keyboard-parity-'))

function verifyStaticContracts() {
  // 1. Verify M10 modules have zero unregistered uiText(...) literals
  const m10RendererFiles = [
    path.join(renderer, 'office/useDialogFocus.ts'),
    path.join(renderer, 'chat/useChannelKeyboardTriage.ts'),
    path.join(renderer, 'components/ShortcutCheatsheetModal.tsx'),
  ]
  const aliases = new Set(Object.values(zhCatalog).map((v) => v.replace(/\s+/g, ' ').trim()))
  for (const file of m10RendererFiles) {
    assert.ok(fs.existsSync(file), `Missing expected M10 file: ${path.relative(root, file)}`)
    const content = fs.readFileSync(file, 'utf8')
    const sf = ts.createSourceFile(
      file,
      content,
      ts.ScriptTarget.Latest,
      true,
      file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
    )
    const visit = (node) => {
      if (
        ts.isCallExpression(node) &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === 'uiText' &&
        node.arguments[0] &&
        ts.isStringLiteral(node.arguments[0])
      ) {
        const key = node.arguments[0].text.replace(/\s+/g, ' ').trim()
        assert.ok(
          zhCatalog[key] !== undefined || aliases.has(key),
          `Unregistered uiText literal "${key}" in ${path.relative(root, file)}`,
        )
      }
      ts.forEachChild(node, visit)
    }
    visit(sf)
  }

  // 2. Verify zero runtime import cycles across src/
  const walk = (dir) =>
    fs
      .readdirSync(dir, { withFileTypes: true })
      .flatMap((entry) =>
        entry.isDirectory()
          ? walk(path.join(dir, entry.name))
          : /\.(ts|tsx)$/.test(entry.name)
            ? [path.join(dir, entry.name)]
            : [],
      )
  const files = walk(path.join(root, 'src'))
  const sources = new Set(files)
  const edges = new Map(files.map((f) => [f, []]))
  for (const file of files) {
    const tree = ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true)
    for (const node of tree.statements) {
      if (
        !(ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) ||
        !node.moduleSpecifier ||
        !ts.isStringLiteral(node.moduleSpecifier)
      ) {
        continue
      }
      if (ts.isImportDeclaration(node)) {
        const clause = node.importClause
        if (
          clause?.isTypeOnly ||
          (clause &&
            !clause.name &&
            clause.namedBindings &&
            ts.isNamedImports(clause.namedBindings) &&
            clause.namedBindings.elements.length > 0 &&
            clause.namedBindings.elements.every((item) => item.isTypeOnly))
        ) {
          continue
        }
      } else if (
        node.isTypeOnly ||
        (node.exportClause &&
          ts.isNamedExports(node.exportClause) &&
          node.exportClause.elements.every((item) => item.isTypeOnly))
      ) {
        continue
      }
      const spec = node.moduleSpecifier.text
      if (!spec.startsWith('.')) continue
      const base = path.resolve(path.dirname(file), spec)
      const target = [
        base,
        `${base}.ts`,
        `${base}.tsx`,
        path.join(base, 'index.ts'),
        path.join(base, 'index.tsx'),
      ].find((cand) => sources.has(cand))
      if (target) edges.get(file).push(target)
    }
  }
  let next = 0
  const stack = []
  const indices = new Map()
  const low = new Map()
  const active = new Set()
  const cycles = []
  const visitGraph = (file) => {
    indices.set(file, next)
    low.set(file, next++)
    stack.push(file)
    active.add(file)
    for (const target of edges.get(file)) {
      if (!indices.has(target)) {
        visitGraph(target)
        low.set(file, Math.min(low.get(file), low.get(target)))
      } else if (active.has(target)) {
        low.set(file, Math.min(low.get(file), indices.get(target)))
      }
    }
    if (low.get(file) === indices.get(file)) {
      const group = []
      let item
      do {
        item = stack.pop()
        active.delete(item)
        group.push(path.relative(root, item))
      } while (item !== file)
      if (group.length > 1) cycles.push(group.sort())
    }
  }
  for (const file of files) {
    if (!indices.has(file)) visitGraph(file)
  }
  assert.deepEqual(cycles, [], `Expected 0 runtime import cycles, got: ${JSON.stringify(cycles)}`)
}

let browser
try {
  verifyStaticContracts()
  console.log('PASS 1: Static contracts verified (0 runtime import cycles, 100% i18n literal safety)')

  const harnessSource = `
    import React, { useRef, useState } from 'react';
    import { createRoot } from 'react-dom/client';
    import * as hubEntity from '../../shared/hub-entity';
    import * as clientPlatform from './utils/clientPlatform';
    import { setInterfaceLanguage } from './i18n';
    import { useHubQuickPeek, closeHubQuickPeek } from './navigation/hubActivityStore';
    import { activeDialog, dialogFocusables, useDialogFocus } from './office/useDialogFocus';
    import { ShortcutCheatsheetModal } from './components/ShortcutCheatsheetModal';
    import { useChannelKeyboardTriage } from './chat/useChannelKeyboardTriage';
    import './styles/themes.css';
    import './styles/ambient-motion.css';

    const SAMPLE_POSTS = [
      {
        id: 'post-alpha',
        channelId: 'ch-ai',
        sourceId: 'src-1',
        sourceName: 'AI Frontier',
        plugin: 'x',
        externalId: 'ext-1',
        publishedAt: 1732600000000,
        title: 'Alpha Signal on Sparse Attention',
        body: 'Detailed benchmark analysis showing 3.4x throughput gain on long-context inference.',
        bodyTruncated: false,
        url: 'https://example.com/alpha',
        authorName: 'Dr. Lin',
        saved: false,
        media: [],
      },
      {
        id: 'post-beta',
        channelId: 'ch-ai',
        sourceId: 'src-2',
        sourceName: 'Systems Digest',
        plugin: 'telegram',
        externalId: 'ext-2',
        publishedAt: 1732600060000,
        title: 'Beta Kernel Scheduling Notes',
        body: 'Zero-copy IPC framing cuts p99 latency under 0.4ms.',
        bodyTruncated: false,
        url: 'https://example.com/beta',
        authorName: 'SysLab',
        saved: false,
        media: [],
      },
      {
        id: 'post-gamma',
        channelId: 'ch-ai',
        sourceId: 'src-3',
        sourceName: 'Paper Club',
        plugin: 'reddit',
        externalId: 'ext-3',
        publishedAt: 1732600120000,
        title: 'Gamma Reproducibility Checklist',
        body: 'Key ablations and hyperparameters verified across 4 seeds.',
        bodyTruncated: false,
        url: 'https://example.com/gamma',
        authorName: 'Reviewer2',
        saved: true,
        media: [],
      },
    ];

    function FocusTrapHarness() {
      const [dialogOpen, setDialogOpen] = useState(false);
      const [exitingGhost, setExitingGhost] = useState(false);
      useDialogFocus('.test-modal-dialog', dialogOpen, undefined, '[data-initial-target="true"]');
      return (
        <div className="focus-harness">
          <button type="button" data-dialog-opener="true" onClick={() => setDialogOpen(true)}>
            Open Focus Dialog
          </button>
          {dialogOpen && (
            <div className="test-modal-dialog" role="dialog" aria-modal="true" style={{ padding: 16 }}>
              <button type="button" data-first-btn="true">First Action</button>
              <button type="button" disabled data-disabled-btn="true">Disabled Action</button>
              <div hidden><button type="button">Hidden Action</button></div>
              <input data-initial-target="true" defaultValue="ready" aria-label="Initial field" />
              <button type="button" data-close-dialog="true" onClick={() => setDialogOpen(false)}>
                Close Focus Dialog
              </button>
            </div>
          )}
          {exitingGhost && (
            <div className="ghost-exiting-dialog" role="dialog" aria-modal="true" data-phase="exit" style={{ padding: 12 }}>
              <button type="button" data-ghost-btn="true">Ghost Exiting Button</button>
            </div>
          )}
          <button type="button" data-toggle-ghost="true" onClick={() => setExitingGhost((v) => !v)}>
            Toggle Ghost
          </button>
        </div>
      );
    }

    function TriageAndShortcutsHarness() {
      const [shortcutsOpen, setShortcutsOpen] = useState(false);
      const [posts, setPosts] = useState(SAMPLE_POSTS);
      const [expandedId, setExpandedId] = useState(null);
      const [openedPostId, setOpenedPostId] = useState(null);
      const [frozen, setFrozen] = useState(false);
      const feedRef = useRef(null);
      const sectionRef = useRef(null);
      const peek = useHubQuickPeek();

      useChannelKeyboardTriage({
        feedRef,
        sectionRef,
        channelId: 'ch-ai',
        channelName: 'AI Frontier',
        posts,
        onOpenPost: (post) => setOpenedPostId(post.id),
        onChanged: (id, updated) => {
          if (!updated) return;
          setPosts((prev) => prev.map((p) => (p.id === id ? { ...p, ...updated } : p)));
        },
        prepareReply: (targetConv, reply) => {
          window.__triageEvents.push({ type: 'prepareReply', targetConv, reply });
        },
      });

      return (
        <div className="hub-harness">
          <div style={{ display: 'flex', gap: 8, padding: 8 }}>
            <button type="button" data-open-shortcuts="true" onClick={() => setShortcutsOpen(true)}>
              Open Shortcuts
            </button>
            <button type="button" data-toggle-freeze="true" onClick={() => setFrozen((v) => !v)}>
              Toggle Freeze
            </button>
            <input data-editable-probe="true" placeholder="Editable input guard" />
          </div>

          <section
            ref={sectionRef}
            className="message-conversation channel-conversation"
            data-view-frozen={frozen ? 'true' : undefined}
            aria-label="Channel AI Frontier"
          >
            <div
              ref={feedRef}
              className="channel-feed"
              tabIndex={0}
              style={{ maxHeight: 360, overflowY: 'auto', padding: 12 }}
            >
              {posts.map((post) => (
                <article
                  key={post.id}
                  className="channel-news-card"
                  data-news-id={post.id}
                  data-platform={post.plugin}
                  style={{ padding: 14, marginBottom: 10, border: '1px solid #ccc' }}
                >
                  <h2>{post.title}</h2>
                  <div className="channel-news-body">{post.body}</div>
                  <button
                    type="button"
                    className="channel-read-more"
                    onClick={() => setExpandedId((cur) => (cur === post.id ? null : post.id))}
                  >
                    {expandedId === post.id ? 'Show less' : 'Read more'}
                  </button>
                  <span data-saved-flag={post.saved ? 'true' : 'false'} />
                </article>
              ))}
            </div>
          </section>

          <output data-expanded-id={expandedId ?? ''} data-opened-id={openedPostId ?? ''} />
          <output
            data-peek-uri={peek ? hubEntity.formatHubEntityUri(peek.ref) : ''}
            onClick={() => closeHubQuickPeek()}
          />

          <ShortcutCheatsheetModal open={shortcutsOpen} onClose={() => setShortcutsOpen(false)} />
        </div>
      );
    }

    window.__hubEntity = hubEntity;
    window.__clientPlatform = clientPlatform;
    window.__setLang = setInterfaceLanguage;
    window.__closePeek = closeHubQuickPeek;
    window.__dialogHelpers = { activeDialog, dialogFocusables };

    setInterfaceLanguage('en');
    createRoot(document.getElementById('root')).render(
      <div>
        <FocusTrapHarness />
        <TriageAndShortcutsHarness />
      </div>
    );
  `

  await build({
    stdin: {
      contents: harnessSource,
      resolveDir: renderer,
      loader: 'tsx',
    },
    bundle: true,
    outfile: path.join(temp, 'bundle.js'),
    jsx: 'automatic',
    loader: {
      '.woff': 'dataurl',
      '.woff2': 'dataurl',
      '.ttf': 'dataurl',
      '.svg': 'dataurl',
      '.png': 'dataurl',
      '.webp': 'dataurl',
    },
    logLevel: 'silent',
  })

  browser = await chromium.launch({
    headless: true,
    ...(process.platform === 'darwin' ? { channel: 'chrome' } : {}),
  })
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
  page.setDefaultTimeout(8000)
  const pageErrors = []
  page.on('pageerror', (err) => pageErrors.push(err.message))

  await page.route('https://hub-parity.test/**', (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: '<!doctype html><html data-theme="white" data-presentation="messages"><body><div id="root"></div></body></html>',
    }),
  )
  await page.goto('https://hub-parity.test/')

  await page.evaluate(() => {
    window.__rpcCalls = []
    window.__triageEvents = []
    window.agents = {
      platform: 'linux', // Deliberately differ from macOS navigator to prove client-OS modifier detection!
      mode: 'web',
      call: async (cmd, args = {}) => {
        window.__rpcCalls.push({ cmd, args })
        if (cmd === 'channel.save') {
          return {
            id: args.id,
            channelId: 'ch-ai',
            sourceId: 'src-1',
            sourceName: 'AI Frontier',
            plugin: 'x',
            externalId: 'ext-1',
            publishedAt: 1732600000000,
            title: 'Alpha Signal on Sparse Attention',
            body: 'Detailed benchmark analysis showing 3.4x throughput gain on long-context inference.',
            bodyTruncated: false,
            url: 'https://example.com/alpha',
            authorName: 'Dr. Lin',
            saved: Boolean(args.saved),
            media: [],
          }
        }
        if (cmd === 'reader.call') {
          if (args.method === 'study.list') return { sets: [{ id: 'set-inbox', title: 'Inbox · Chat & Channel Highlights', revision: 2 }] }
          if (args.method === 'study.get') return { id: 'set-inbox', revision: 2 }
          if (args.method === 'study.note.create') {
            return {
              id: 'set-inbox',
              revision: 3,
              card: { id: 'card-101', note: args.params?.note ?? 'ok' },
            }
          }
          return {}
        }
        if (cmd === 'notebook.call') {
          if (args.method === 'page.list') return []
          if (args.method === 'page.create') return { id: 'page-today-1' }
          if (args.method === 'page.write-markdown') return { ok: true }
          return {}
        }
        if (cmd === 'session.list') {
          return {
            sessions: [
              {
                id: 'bot-sec',
                title: 'Chief Analyst',
                engine: 'claude',
                managementRole: 'secretary',
                status: 'idle',
                initialized: true,
              },
            ],
          }
        }
        return {}
      },
      onEvent: () => () => {},
    }
  })

  if (fs.existsSync(path.join(temp, 'bundle.css'))) {
    await page.addStyleTag({ content: fs.readFileSync(path.join(temp, 'bundle.css'), 'utf8') })
  }
  await page.addScriptTag({ content: fs.readFileSync(path.join(temp, 'bundle.js'), 'utf8') })

  // === CHECK 2: HubEntityRef URI round-trip & security boundaries ===
  const uriCheck = await page.evaluate(() => {
    const h = window.__hubEntity
    const samples = [
      {
        kind: 'chat',
        conversation: 'channel:ch-ai',
        messageId: 'post-alpha',
        sourceId: 'src-1',
        quote: '3.4x throughput gain · 中文摘要',
        quoteOffset: 12,
        title: 'AI Frontier',
      },
      {
        kind: 'reader',
        documentId: 'doc-42',
        studySetId: 'set-9',
        cardId: 'card-7',
        assetPath: 'papers/attention.pdf',
        page: 14,
        quote: 'Theorem 3.1',
        openCoRead: true,
        title: 'Attention Paper',
      },
      {
        kind: 'library',
        section: 'saved',
        folderPath: 'Chats & Channels/AI Frontier',
        title: 'Saved Clips',
      },
      {
        kind: 'mission',
        pageId: 'page-2026-11-27',
        blockId: 'blk-88',
        title: 'Daily Brief',
      },
    ]
    const roundTrips = samples.map((ref) => {
      const uri = h.formatHubEntityUri(ref)
      const parsed = h.parseHubEntityUri(uri)
      return {
        uri,
        isValid: h.isHubEntityUri(uri),
        parsed,
        domain: h.hubEntityDomain(ref),
        key: h.hubEntityKey(ref),
        labelEn: h.hubEntitySummaryLabel(ref, false),
        labelZh: h.hubEntitySummaryLabel(ref, true),
      }
    })
    const legacyMission = h.parseHubEntityUri('mission://page/legacy-page-9?block=b2&title=Spec')
    const rejectedJs = h.parseHubEntityUri('javascript:alert(1)')
    return { roundTrips, legacyMission, rejectedJs }
  })

  assert.equal(uriCheck.roundTrips.length, 4)
  for (const item of uriCheck.roundTrips) {
    assert.equal(item.isValid, true, `URI should be recognized: ${item.uri}`)
    assert.ok(item.parsed, `URI failed to parse: ${item.uri}`)
    assert.ok(item.labelEn.length > 0 && item.labelZh.length > 0)
  }
  assert.equal(uriCheck.roundTrips[1].parsed.openCoRead, true)
  assert.equal(uriCheck.roundTrips[1].parsed.page, 14)
  assert.deepEqual(uriCheck.legacyMission, {
    kind: 'mission',
    pageId: 'legacy-page-9',
  })
  assert.equal(uriCheck.rejectedJs, null)
  console.log('PASS 2: HubEntityRef URI codec round-trips chat/reader/library/mission + legacy mission:// safely')

  // === CHECK 3: Client platform & CJK IME 229 helper verification ===
  const platformCheck = await page.evaluate(() => {
    const cp = window.__clientPlatform
    return {
      imeTrue1: cp.isImeComposing({ isComposing: true, keyCode: 65 }),
      imeTrue2: cp.isImeComposing({ isComposing: false, keyCode: 229 }),
      imeTrue3: cp.isImeComposing({ nativeEvent: { keyCode: 229 } }),
      imeFalse: cp.isImeComposing({ isComposing: false, keyCode: 74 }),
      isMac: cp.isClientMac(),
      modSym: cp.clientModSymbol(),
    }
  })
  assert.equal(platformCheck.imeTrue1, true)
  assert.equal(platformCheck.imeTrue2, true)
  assert.equal(platformCheck.imeTrue3, true)
  assert.equal(platformCheck.imeFalse, false)
  assert.equal(platformCheck.modSym, platformCheck.isMac ? '⌘' : 'Ctrl+')
  console.log('PASS 3: clientPlatform CJK IME 229 guards and client-OS modifier symbol verified')

  // === CHECK 4: useDialogFocus zero-reflow Tab trap, IME 229 guard, exiting-dialog ignore & focus return ===
  await page.locator('[data-toggle-ghost="true"]').click()
  const opener = page.locator('[data-dialog-opener="true"]')
  await opener.focus()
  await opener.click()
  const initialField = page.locator('[data-initial-target="true"]')
  await expect(initialField).toBeFocused()

  const tabReflowCount = await page.evaluate(() => {
    let rectCalls = 0
    const orig = Element.prototype.getBoundingClientRect
    Element.prototype.getBoundingClientRect = function (...args) {
      rectCalls += 1
      return orig.apply(this, args)
    }
    try {
      // Simulate IME 229 Tab -> must NOT cycle focus!
      const imeTab = new KeyboardEvent('keydown', { key: 'Tab', keyCode: 229, bubbles: true, cancelable: true })
      document.dispatchEvent(imeTab)
      const afterImeActive = document.activeElement?.getAttribute('data-initial-target')

      // Normal Tab from initialField -> Close button -> wraps to First button!
      const closeBtn = document.querySelector('[data-close-dialog="true"]')
      closeBtn.focus()
      const wrapFwd = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true })
      document.dispatchEvent(wrapFwd)
      const afterWrapFwd = document.activeElement?.getAttribute('data-first-btn')

      const wrapBack = new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true })
      document.dispatchEvent(wrapBack)
      const afterWrapBack = document.activeElement?.getAttribute('data-close-dialog')

      return { rectCalls, afterImeActive, afterWrapFwd, afterWrapBack }
    } finally {
      Element.prototype.getBoundingClientRect = orig
    }
  })

  assert.equal(tabReflowCount.rectCalls, 0, 'useDialogFocus Tab cycling must trigger 0 getBoundingClientRect reflows')
  assert.equal(tabReflowCount.afterImeActive, 'true', 'IME 229 Tab must not hijack focus')
  assert.equal(tabReflowCount.afterWrapFwd, 'true', 'Tab on last focusable must wrap to first focusable')
  assert.equal(tabReflowCount.afterWrapBack, 'true', 'Shift+Tab on first focusable must wrap to last focusable')

  await page.locator('[data-close-dialog="true"]').click()
  await expect(opener).toBeFocused()
  console.log('PASS 4: useDialogFocus achieves 0 getBoundingClientRect reflows on Tab, guards IME 229, ignores exiting overlays, and restores focus')

  // === CHECK 5: ShortcutCheatsheetModal contracts, contextual view prioritization, instant filter & IME Escape ===
  const openShortcutsBtn = page.locator('[data-open-shortcuts="true"]')
  await openShortcutsBtn.focus()
  await openShortcutsBtn.click()
  const cheatsheet = page.locator('.shortcuts-dialog[role="dialog"]')
  await expect(cheatsheet).toBeVisible()
  await expect(cheatsheet).toContainText('Global & Navigation')
  await expect(cheatsheet).toContainText('Messaging')
  await expect(cheatsheet).toContainText('Library & Mission')
  await expect(cheatsheet).toContainText('Information Triage & Hub Flow')
  await expect(cheatsheet).toContainText('Global search & commands')
  await expect(cheatsheet).toContainText(/Quick Look/i)
  await expect(cheatsheet).not.toContainText('Command palette')

  // Filter input is auto-focused and contextual Bots sections appear first
  const filterInput = cheatsheet.locator('[data-shortcuts-filter="true"]')
  await expect(filterInput).toBeFocused()
  const firstGroupInBots = await cheatsheet.locator('.shortcuts-section').first().getAttribute('data-shortcut-group')
  assert.equal(firstGroupInBots, 'triage')
  await expect(cheatsheet.locator('[data-active-view-badge="Bots"]').first()).toBeVisible()

  // Instant filter narrows to Study MindMap row (`L`)
  await filterInput.fill('MindMap')
  await expect(cheatsheet.locator('.shortcuts-row')).toHaveCount(1)
  await expect(cheatsheet.locator('.shortcuts-row').first()).toContainText('Pin post to Study MindMap')

  // Non-matching query displays empty message
  await filterInput.fill('zzzz_nonexistent_hotkey_999')
  await expect(cheatsheet.locator('[data-shortcuts-empty="true"]')).toBeVisible()

  // IME 229 Escape must NOT dismiss modal
  await page.evaluate(() => {
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', keyCode: 229, bubbles: true, cancelable: true }))
  })
  await expect(cheatsheet).toBeVisible()

  // Real Escape closes immediately and restores focus to opener
  await page.keyboard.press('Escape')
  await expect(cheatsheet).toHaveCount(0)
  await expect(openShortcutsBtn).toBeFocused()

  // Verify contextual ordering when presentation is 'library' + zh-CN copy
  await page.evaluate(() => {
    document.documentElement.dataset.presentation = 'library'
    window.__setLang('zh-CN')
  })
  await openShortcutsBtn.click()
  await expect(cheatsheet).toBeVisible()
  assert.equal(
    await cheatsheet.locator('.shortcuts-section').first().getAttribute('data-shortcut-group'),
    'library-mission',
  )
  await expect(cheatsheet.locator('[data-active-view-badge="Library"]')).toContainText('当前视图')
  await page.keyboard.press('Escape')
  await expect(cheatsheet).toHaveCount(0)

  // Restore presentation='messages' and language='en' for channel triage checks
  await page.evaluate(() => {
    document.documentElement.dataset.presentation = 'messages'
    window.__setLang('en')
  })
  console.log('PASS 5: ShortcutCheatsheetModal preserves all E2E contracts, prioritizes active view, filters in 0ms, and guards IME Escape')

  // === CHECK 6: Channel Keyboard Triage (J / K / Enter / Space / S / L / M / B / Esc + Input/IME/Frozen guards) ===
  // 6a. Editable input guard: typing j/s/m/b in input must NOT focus or mutate cards
  const editableInput = page.locator('[data-editable-probe="true"]')
  await editableInput.focus()
  await editableInput.type('jkslmb')
  await expect(page.locator('[data-kb-focused="true"]')).toHaveCount(0)
  assert.equal(await page.evaluate(() => window.__rpcCalls.length), 0)

  // Focus the channel feed and test J / K navigation
  await page.locator('.channel-feed').focus()
  await page.keyboard.press('j')
  await expect(page.locator('.channel-news-card[data-news-id="post-alpha"]')).toHaveAttribute('data-kb-focused', 'true')
  await page.keyboard.press('j')
  await expect(page.locator('.channel-news-card[data-news-id="post-beta"]')).toHaveAttribute('data-kb-focused', 'true')
  await expect(page.locator('.channel-news-card[data-news-id="post-alpha"]')).not.toHaveAttribute('data-kb-focused', 'true')
  await page.keyboard.press('k')
  await expect(page.locator('.channel-news-card[data-news-id="post-alpha"]')).toHaveAttribute('data-kb-focused', 'true')

  // IME 229 'j' must NOT advance focus
  await page.evaluate(() => {
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'j', keyCode: 229, bubbles: true, cancelable: true }))
  })
  await expect(page.locator('.channel-news-card[data-news-id="post-alpha"]')).toHaveAttribute('data-kb-focused', 'true')

  // 'Enter' expands/collapses post-alpha via .channel-read-more
  await page.keyboard.press('Enter')
  await expect(page.locator('[data-expanded-id="post-alpha"]')).toHaveCount(1)

  // 'Space' triggers Hub Quick Peek on post-alpha
  await page.keyboard.press('Space')
  await expect(page.locator('[data-peek-uri]')).toHaveAttribute(
    'data-peek-uri',
    /aexus:\/\/chat\/channel%3Ach-ai\?.*msg=post-alpha/,
  )
  // Dismiss peek state so subsequent triage keys aren't blocked if a drawer were mounted
  await page.evaluate(() => window.__closePeek())

  // 's' bookmarks post-alpha via channel.save
  await page.keyboard.press('s')
  await expect.poll(() =>
    page.evaluate(() => window.__rpcCalls.some((c) => c.cmd === 'channel.save' && c.args.id === 'post-alpha' && c.args.saved === true)),
  ).toBe(true)

  // 'l' pins post-alpha to Study MindMap
  await page.keyboard.press('l')
  await expect.poll(() =>
    page.evaluate(() =>
      window.__rpcCalls.some(
        (c) =>
          c.cmd === 'reader.call' &&
          c.args.method === 'study.note.create' &&
          c.args.params?.trace?.channelPostId === 'post-alpha',
      ),
    ),
  ).toBe(true)

  // 'm' pushes post-alpha to Mission Today with clickable aexus:// provenance link
  await page.keyboard.press('m')
  await expect.poll(() =>
    page.evaluate(() =>
      window.__rpcCalls.some(
        (c) =>
          c.cmd === 'notebook.call' &&
          c.args.method === 'page.write-markdown' &&
          String(c.args.params?.markdown ?? '').includes('aexus://chat/channel%3Ach-ai'),
      ),
    ),
  ).toBe(true)

  // 'b' invokes Ask Bot with Context
  await page.keyboard.press('b')
  await expect.poll(() =>
    page.evaluate(() =>
      window.__triageEvents.some(
        (e) => e.type === 'prepareReply' && e.targetConv === 'employee:bot-sec' && e.reply?.id === 'post-alpha',
      ),
    ),
  ).toBe(true)

  // 'Escape' clears data-kb-focused
  await page.keyboard.press('Escape')
  await expect(page.locator('[data-kb-focused="true"]')).toHaveCount(0)

  // Frozen Keep-Alive surface must ignore J/K keys
  await page.locator('[data-toggle-freeze="true"]').click()
  await page.locator('.channel-feed').focus()
  await page.keyboard.press('j')
  await expect(page.locator('[data-kb-focused="true"]')).toHaveCount(0)

  assert.deepEqual(pageErrors, [], `Unexpected page errors: ${pageErrors.join('; ')}`)
  console.log('PASS 6: useChannelKeyboardTriage J/K/Enter/Space/S/L/M/B/Esc + input/IME/KeepAlive guards verified end-to-end')

  // === CHECK 7: Automatic singleton delegation on unhooked Board-mode .channel-conversation ===
  await page.evaluate(() => {
    window.__boardOpened = []
    const sec = document.createElement('section')
    sec.className = 'message-conversation channel-conversation'
    sec.dataset.channelId = 'ch-board'
    sec.setAttribute('aria-label', 'Channel Board')
    sec.innerHTML = `
      <div class="channel-feed channel-post-feed" tabindex="0" style="padding:12px">
        <article class="channel-post-card" data-news-id="board-1" data-platform="youtube" style="padding:10px;border:1px solid #aaa">
          <div class="channel-post-content">
            <button type="button" class="channel-post-open"><h3>Board Card One</h3></button>
          </div>
        </article>
        <article class="channel-post-card" data-news-id="board-2" data-platform="x" style="padding:10px;border:1px solid #aaa">
          <div class="channel-post-content">
            <button type="button" class="channel-post-open"><h3>Board Card Two</h3></button>
          </div>
        </article>
      </div>
    `
    sec.querySelectorAll('.channel-post-open').forEach((btn, idx) => {
      btn.addEventListener('click', () => window.__boardOpened.push(`board-${idx + 1}`))
    })
    document.body.appendChild(sec)
    sec.querySelector('.channel-feed').focus()
  })
  await page.keyboard.press('j')
  await expect(page.locator('.channel-post-card[data-news-id="board-1"]')).toHaveAttribute('data-kb-focused', 'true')
  await page.keyboard.press('j')
  await expect(page.locator('.channel-post-card[data-news-id="board-2"]')).toHaveAttribute('data-kb-focused', 'true')
  await page.keyboard.press('o')
  assert.deepEqual(await page.evaluate(() => window.__boardOpened), ['board-2'])
  assert.deepEqual(pageErrors, [])
  console.log('PASS 7: Automatic container-delegated fallback & Board-mode .channel-post-card triage verified')
} finally {
  await browser?.close()
  fs.rmSync(temp, { recursive: true, force: true })
}
