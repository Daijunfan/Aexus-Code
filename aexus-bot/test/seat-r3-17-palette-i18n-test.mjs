// Round 3 Seat 17 Regression Suite:
// 1. LOC, Public Exports, Zero-Cycle Architecture & i18n Parity (`R3-BLD-06`, `R3-BLT-02`):
//    - GlobalCommandPalette.tsx (<= 480 LOC), usePaletteKeyboardAndPreview.ts (<= 270 LOC),
//      paletteSources.ts (<= 300 LOC), paletteHubSearch.ts (<= 230 LOC), paletteCommandItems.ts (<= 290 LOC)
//      all <= 600 LOC target / <= 650 LOC ceiling.
//    - All public named & type exports preserved on GlobalCommandPalette.tsx and paletteSources.ts.
//    - zh-CN.ts includes the exact translation for MessageView.tsx:608 without modifying MessageView.tsx.
//    - architecture-boundaries-test.mjs and language-coverage-test.mjs pass cleanly.
// 2. Headless Chromium Behavioral Regression:
//    - GlobalCommandPalette previews dataset.theme & dataset.shellTheme on keyboard/hover navigation
//      to theme:* items and restores original dataset.theme / dataset.shellTheme on Escape and closing phase.
//    - Tab and Shift+Tab cycle SCOPE_OPTIONS cleanly.
//    - queryHubSearchWithFallback falls back cleanly to library.search + messenger.search when hub.search is unsupported.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import ts from 'typescript'
import { build } from 'esbuild'
import { chromium, expect } from '@playwright/test'
import { zhCN as catalog } from '../src/renderer/src/i18n/zh-CN.ts'

const root = path.resolve(import.meta.dirname, '..')
const renderer = path.join(root, 'src/renderer/src')

const checks = []
const pass = (label) => {
  checks.push(label)
  console.log(`PASS [seat-r3-17] ${label}`)
}

function countLines(relPath) {
  return fs.readFileSync(path.join(root, relPath), 'utf8').split('\n').length
}

function collectExportedNames(relPath) {
  const fullPath = path.join(root, relPath)
  const srcText = fs.readFileSync(fullPath, 'utf8')
  const sf = ts.createSourceFile(
    fullPath,
    srcText,
    ts.ScriptTarget.Latest,
    true,
    fullPath.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  )
  const exported = new Set()
  const hasExportModifier = (node) =>
    Boolean(node.modifiers?.some((mod) => mod.kind === ts.SyntaxKind.ExportKeyword))

  for (const stmt of sf.statements) {
    if (
      (ts.isFunctionDeclaration(stmt) ||
        ts.isTypeAliasDeclaration(stmt) ||
        ts.isInterfaceDeclaration(stmt) ||
        ts.isClassDeclaration(stmt)) &&
      hasExportModifier(stmt) &&
      stmt.name
    ) {
      exported.add(stmt.name.text)
    } else if (ts.isVariableStatement(stmt) && hasExportModifier(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (ts.isIdentifier(decl.name)) exported.add(decl.name.text)
      }
    } else if (ts.isExportDeclaration(stmt) && stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
      for (const elem of stmt.exportClause.elements) {
        exported.add(elem.name.text)
      }
    }
  }
  return exported
}

function runStaticAndI18nAudit() {
  const fileBounds = [
    ['src/renderer/src/components/GlobalCommandPalette.tsx', 480],
    ['src/renderer/src/components/command-palette/usePaletteKeyboardAndPreview.ts', 270],
    ['src/renderer/src/components/command-palette/paletteSources.ts', 300],
    ['src/renderer/src/components/command-palette/paletteHubSearch.ts', 230],
    ['src/renderer/src/components/command-palette/paletteCommandItems.ts', 290],
  ]

  for (const [rel, specBound] of fileBounds) {
    assert.ok(fs.existsSync(path.join(root, rel)), `Expected ${rel} to exist`)
    const loc = countLines(rel)
    assert.ok(loc <= 650, `${rel} exceeded 650 LOC ceiling (${loc} LOC)`)
    assert.ok(loc <= 600, `${rel} exceeded 600 LOC target (${loc} LOC)`)
    assert.ok(loc <= specBound, `${rel} exceeded SEAT-17 bound ${specBound} LOC (${loc} LOC)`)
  }

  const paletteExports = collectExportedNames('src/renderer/src/components/GlobalCommandPalette.tsx')
  for (const required of ['warmCommandPaletteIndexes', 'GlobalCommandPaletteProps', 'GlobalCommandPalette']) {
    assert.ok(paletteExports.has(required), `GlobalCommandPalette.tsx missing export ${required}`)
  }

  const sourcesExports = collectExportedNames('src/renderer/src/components/command-palette/paletteSources.ts')
  for (const required of [
    'localizeHubSubtitle',
    'extractHttpUrl',
    'mapPaletteScopeToHubScope',
    'mapFallbackLibraryItem',
    'mapFallbackMessage',
    'queryHubSearchWithFallback',
    'buildPeopleAndChannelItems',
    'buildContextActionItems',
    'buildHubSearchCommandItems',
    'buildCommandAndThemeItems',
  ]) {
    assert.ok(sourcesExports.has(required), `paletteSources.ts missing export ${required}`)
  }

  // Keep telegram-omni-bridge-test.mjs static source contract intact on GlobalCommandPalette.tsx
  const cmdkSrc = fs.readFileSync(path.join(root, 'src/renderer/src/components/GlobalCommandPalette.tsx'), 'utf8')
  assert.match(cmdkSrc, /data-spotlight-tab-hint="true"/)
  assert.match(cmdkSrc, /lastCompositionEndRef/)
  assert.match(cmdkSrc, /wasClosingRef/)
  assert.match(cmdkSrc, /scopeRafRef/)

  // Verify R3-BLD-06 translation parity and MessageView.tsx LOC & uiText coverage
  const targetKey =
    'Talk privately with an AI employee, collaborate in a group, follow Bot channels, or chat with OpenAI Dot & Grok Cloud Bots.'
  const expectedZh =
    '与 AI 员工私聊、在团队群组中协作、通过频道接收定时推送，或直接对话 OpenAI Dot 与 Grok 云端机器人。'
  assert.equal(catalog[targetKey], expectedZh, 'zh-CN.ts must retain exact Chinese translation for welcome copy')
  assert.ok(
    typeof catalog['Create your first Bot'] === 'string' && catalog['Create your first Bot'].length > 0,
    'zh-CN.ts must provide translation for Create your first Bot',
  )

  const messageViewRaw = fs.readFileSync(path.join(root, 'src/renderer/src/components/MessageView.tsx'), 'utf8')
  const messageViewLoc = messageViewRaw.endsWith('\n')
    ? messageViewRaw.split(/\r?\n/).length - 1
    : messageViewRaw.split(/\r?\n/).length
  assert.ok(messageViewLoc <= 750, `MessageView.tsx must stay <= 750 LOC (got ${messageViewLoc})`)
  assert.match(
    messageViewRaw,
    /\buiText\(\s*['"]Create your first Bot['"]\s*\)/,
    'MessageView.tsx must call uiText("Create your first Bot")',
  )

  // Verify architecture-boundaries-test.mjs reports cycles: []
  const archOut = execFileSync(process.execPath, [path.join(root, 'test/architecture-boundaries-test.mjs')], {
    cwd: root,
    encoding: 'utf8',
  })
  const archJson = JSON.parse(archOut)
  assert.deepEqual(archJson.after?.cycles, [], 'architecture-boundaries-test.mjs must report 0 cycles')

  // Verify language-coverage-test.mjs passes 100%
  const langOut = execFileSync(process.execPath, [path.join(root, 'test/language-coverage-test.mjs')], {
    cwd: root,
    encoding: 'utf8',
  })
  assert.match(langOut, /^PASS interface copy:/m)

  pass('LOC bounds, preserved exports, zero cycles, and zh-CN.ts translation parity verified')
}

async function runPaletteHeadlessRegression() {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-seat-r3-17-'))
  let browser
  try {
    const styles = [...fs.readFileSync(path.join(renderer, 'main.tsx'), 'utf8').matchAll(/import\s+(['"])([^'"]+\.css)\1/g)]
      .map(([, , file]) => 'import ' + JSON.stringify(file.startsWith('.') ? path.resolve(renderer, file) : file))
      .join('\n')

    const harnessSource = `
      import React, { useState } from 'react'
      import { createRoot } from 'react-dom/client'
      import { syncAppStore } from './state/appStore'
      import { GlobalCommandPalette, warmCommandPaletteIndexes } from './components/GlobalCommandPalette'
      import * as paletteSources from './components/command-palette/paletteSources'
      import { setInterfaceLanguage } from './i18n'
      ${styles}

      setInterfaceLanguage('en')
      warmCommandPaletteIndexes()
      window.__paletteSources = paletteSources

      syncAppStore({
        revision: 1,
        sessions: [
          {
            id: 'emp-1',
            title: 'Atlas',
            engine: 'codex',
            kind: 'worker',
            cwd: '/tmp/atlas',
            createdAt: 1700000000000,
          },
        ],
        preferences: {
          theme: 'white',
          shellTheme: 'light',
          language: 'en',
          keepBackgroundTasksRunning: true,
        },
      })

      function Harness() {
        const [open, setOpen] = useState(true)
        const [closing, setClosing] = useState(false)
        window.__setOpen = setOpen
        window.__setClosing = setClosing

        return (
          <GlobalCommandPalette
            open={open}
            closing={closing}
            onClose={() => {
              window.__closeCount = (window.__closeCount || 0) + 1
              setOpen(false)
            }}
            groups={[
              {
                id: 'bot-ch-1',
                kind: 'channel',
                name: 'Engineering Digest',
                members: [],
                memberIds: [],
                revision: 1,
                readSequence: 0,
                lastIncomingSequence: 0,
                unread: false,
                createdAt: 1700000000000,
                updatedAt: 1700000000000,
              },
            ]}
            channels={[]}
            view={{ kind: 'messages', revision: 1 }}
            focusMode={false}
            onToggleFocusMode={() => {}}
            onOpenShortcuts={() => {}}
            onRefreshHosts={() => {}}
            act={async (cmd, args) => {
              window.__actCalls.push({ cmd, args })
              return {}
            }}
          />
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
    const page = await browser.newPage({ viewport: { width: 1280, height: 860 } })
    await page.emulateMedia({ reducedMotion: 'reduce' })
    const pageErrors = []
    page.on('pageerror', (err) => pageErrors.push(err.message))

    await page.route('https://seat-r3-17.test/', (route) =>
      route.fulfill({
        contentType: 'text/html',
        body: '<!doctype html><html data-theme="white" data-shell-theme="light"><body><div id="root"></div></body></html>',
      }),
    )
    await page.goto('https://seat-r3-17.test/')

    await page.evaluate(() => {
      window.__rpcCalls = []
      window.__actCalls = []
      window.agents = {
        onEvent: () => () => {},
        call: (cmd, args = {}) => {
          window.__rpcCalls.push({ cmd, args })
          if (cmd === 'hub.search') {
            return Promise.reject(new Error('Unknown API command: hub.search'))
          }
          if (cmd === 'library.search') {
            return Promise.resolve({
              items: [
                {
                  id: 'file-1',
                  domain: 'files',
                  title: 'architecture-plan.md',
                  subtitle: 'Shared Workspace',
                  snippet: 'Command palette decomposition',
                  assetId: 'asset-root',
                  assetPath: 'docs/architecture-plan.md',
                  modifiedAt: 1700000050000,
                  score: 96,
                },
                {
                  id: 'host-1',
                  domain: 'hosts',
                  hostId: 'gpu-box',
                  title: 'GPU Cluster Alpha',
                  subtitle: 'ubuntu@10.0.0.9',
                  modifiedAt: 1700000040000,
                  score: 88,
                },
              ],
            })
          }
          if (cmd === 'messenger.search') {
            return Promise.resolve({
              messages: [
                {
                  id: 'm-priv-1',
                  conversation: 'employee:emp-1',
                  conversationTitle: 'Atlas',
                  author: 'Atlas',
                  text: 'Palette fallback search matched private message',
                  createdAt: 1700000060000,
                },
                {
                  id: 'm-chan-1',
                  conversation: 'group:bot-ch-1',
                  conversationTitle: 'Engineering Digest',
                  author: 'Atlas',
                  text: 'Palette fallback search matched bot channel post',
                  createdAt: 1700000070000,
                },
              ],
            })
          }
          return Promise.resolve({})
        },
      }
    })

    await page.addStyleTag({ content: fs.readFileSync(path.join(temp, 'harness.css'), 'utf8') })
    await page.addScriptTag({ content: fs.readFileSync(path.join(temp, 'harness.js'), 'utf8') })

    const dialog = page.locator('.spotlight-dialog')
    await expect(dialog).toBeVisible()

    // (a) Tab & Shift+Tab scope cycling across SCOPE_OPTIONS
    await expect(dialog.locator('[data-spotlight-scope="all"]')).toHaveAttribute('aria-selected', 'true')
    await page.keyboard.press('Tab')
    await expect(dialog.locator('[data-spotlight-scope="files"]')).toHaveAttribute('aria-selected', 'true')
    await page.keyboard.press('Tab')
    await expect(dialog.locator('[data-spotlight-scope="messages"]')).toHaveAttribute('aria-selected', 'true')
    await page.keyboard.press('Shift+Tab')
    await expect(dialog.locator('[data-spotlight-scope="files"]')).toHaveAttribute('aria-selected', 'true')
    await page.keyboard.press('Shift+Tab')
    await expect(dialog.locator('[data-spotlight-scope="all"]')).toHaveAttribute('aria-selected', 'true')
    pass('Tab and Shift+Tab cycle SCOPE_OPTIONS cleanly')

    // (b) Live theme preview via keyboard navigation & clean restore on Escape + closing phase
    const input = dialog.locator('input[role="combobox"]')
    await input.fill('Theme · Black')
    await expect(dialog.locator('[data-spotlight-item="theme:black"]')).toBeVisible()
    // First item is active automatically (or via ArrowDown if multiple) -> check preview
    const activeItemId = await dialog
      .locator('.spotlight-row[data-active="true"]')
      .getAttribute('data-spotlight-item')
    if (activeItemId !== 'theme:black') {
      await page.keyboard.press('ArrowDown')
    }
    await expect.poll(() => page.evaluate(() => document.documentElement.dataset.theme)).toBe('black')
    await expect.poll(() => page.evaluate(() => document.documentElement.dataset.shellTheme)).toBe('dark')

    // Test 135ms exit-animation `closing={true}` rollback and rapid reopen (`closing: true -> false`)
    await page.evaluate(() => window.__setClosing(true))
    await expect.poll(() => page.evaluate(() => document.documentElement.dataset.theme)).toBe('white')
    await expect.poll(() => page.evaluate(() => document.documentElement.dataset.shellTheme)).toBe('light')
    await page.evaluate(() => window.__setClosing(false))
    await expect.poll(() => page.evaluate(() => document.documentElement.dataset.theme)).toBe('black')

    // Dismiss via Escape -> restores original white/light theme
    await page.keyboard.press('Escape')
    await expect(dialog).toHaveCount(0)
    assert.deepEqual(
      await page.evaluate(() => ({
        theme: document.documentElement.dataset.theme,
        shellTheme: document.documentElement.dataset.shellTheme,
      })),
      { theme: 'white', shellTheme: 'light' },
      'Escape must restore original dataset.theme and dataset.shellTheme',
    )
    pass('Live theme preview updates on theme:* selection and restores cleanly on closing & Escape')

    // (c) Fallback search via queryHubSearchWithFallback when hub.search is unsupported
    // During step (b), typing 'Theme · Black' triggered the initial hub.search attempt + fallback
    await expect
      .poll(() => page.evaluate(() => window.__rpcCalls.map((c) => c.cmd)))
      .toEqual(expect.arrayContaining(['hub.search', 'library.search', 'messenger.search']))

    await page.evaluate(() => {
      window.__rpcCalls = []
      window.__setOpen(true)
    })
    await expect(dialog).toBeVisible()
    await dialog.locator('input[role="combobox"]').fill('Palette')

    await expect(dialog.locator('[data-spotlight-section="files"] [data-spotlight-item="hub:lib:file-1"]')).toBeVisible()
    await expect(dialog.locator('[data-spotlight-section="hosts"] [data-spotlight-item="hub:host-1"]')).toBeVisible()
    await expect(
      dialog.locator('[data-spotlight-section="messages"] [data-spotlight-item="hub:msg:employee:emp-1:m-priv-1"]'),
    ).toBeVisible()
    await expect(
      dialog.locator('[data-spotlight-section="channels"] [data-spotlight-item="hub:msg:group:bot-ch-1:m-chan-1"]'),
    ).toBeVisible()

    // Second query should skip hub.search once cached as unavailable and call library.search + messenger.search directly
    const secondCmds = await page.evaluate(() => window.__rpcCalls.map((c) => c.cmd))
    assert.equal(secondCmds.includes('hub.search'), false, 'Cached unavailable hub.search should not be retried')
    assert.ok(secondCmds.includes('library.search'), 'Should fall back to library.search')
    assert.ok(secondCmds.includes('messenger.search'), 'Should fall back to messenger.search')

    // Verify re-exported helper functions directly in runtime
    const helperAudit = await page.evaluate(() => {
      const s = window.__paletteSources
      return {
        url: s.extractHttpUrl('https://github.com/Daijunfan/Aexus-Bot'),
        subZh: s.localizeHubSubtitle('Shared · Line 42', true),
        scopeMap: [
          s.mapPaletteScopeToHubScope('files'),
          s.mapPaletteScopeToHubScope('hosts'),
          s.mapPaletteScopeToHubScope('messages'),
          s.mapPaletteScopeToHubScope('channels'),
          s.mapPaletteScopeToHubScope('commands'),
        ],
      }
    })
    assert.equal(helperAudit.url?.label, 'GitHub')
    assert.ok(helperAudit.subZh?.includes('第 42 行'))
    assert.deepEqual(helperAudit.scopeMap, ['library', 'library', 'messages', 'channels', 'all'])

    assert.deepEqual(pageErrors, [])
    pass('queryHubSearchWithFallback & paletteSources barrel exports verified in headless Chromium with 0 errors')
  } finally {
    await browser?.close()
    fs.rmSync(temp, { recursive: true, force: true })
  }
}

runStaticAndI18nAudit()
await runPaletteHeadlessRegression()
console.log(`ALL SEAT-R3-17 CHECKS PASSED (${checks.length} checks)`)
