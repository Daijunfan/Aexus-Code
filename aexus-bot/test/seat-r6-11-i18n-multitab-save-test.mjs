// Round 6 Seat 11 — Regression verification for R6-I18N-01 and R6-UI-04:
// 1. R6-I18N-01 (src/renderer/src/i18n/zh-CN.ts):
//    - Adds "Failed to save file": "保存文件失败" (and any uncovered literal uiText keys) so
//      test/language-coverage-test.mjs passes with 0 missing keys across the entire renderer.
// 2. R6-UI-04 (src/renderer/src/components/FileWorkspace.tsx & LibraryFileInspector.tsx):
//    - Flushes ALL dirty tabs in openTabs (both inactive background tabs and the active tab,
//      even when the currently active tab is clean or Conversations is selected) on both
//      onPluginFlush and component unmount / employee switch.
//    - Isolates per-tab save failures so healthy sibling dirty tabs still save while failed
//      saves surface visible localized ambient error feedback ("Failed to save file" / "保存文件失败")
//      and reject onPluginFlush without unhandled rejections on unmount.
//    - Prevents duplicate stale-hash writes when unmount immediately follows flushPlugins() or Back.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { build } from 'esbuild'
import { chromium, expect } from '@playwright/test'
import { zhCN as catalog } from '../src/renderer/src/i18n/zh-CN.ts'

const ROOT = path.resolve(import.meta.dirname, '..')
const RENDERER = path.join(ROOT, 'src/renderer/src')

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'aexus-seat-r6-11-'))
const isolatedHome = path.join(tempRoot, 'home')
fs.mkdirSync(isolatedHome, { recursive: true })
process.env.AEXUS_BOT_HOME = isolatedHome
process.env.AEXUS_BOT_HIDDEN = '1'

const passed = []
function pass(label) {
  passed.push(label)
  console.log(`PASS [seat-r6-11] ${label}`)
}

let browser
try {
  // =========================================================================
  // CHECK 1: R6-I18N-01 & Static Budgets
  // =========================================================================
  assert.equal(
    catalog['Failed to save file'],
    '保存文件失败',
    'zh-CN.ts must map "Failed to save file" to "保存文件失败"',
  )

  const inspectorSrc = fs.readFileSync(path.join(RENDERER, 'library/LibraryFileInspector.tsx'), 'utf8')
  const inspectorLoc = inspectorSrc.replace(/\n$/, '').split(/\r?\n/).length
  assert.ok(inspectorLoc <= 550, `LibraryFileInspector.tsx must remain <= 550 LOC (got ${inspectorLoc})`)

  const langOut = execFileSync(process.execPath, [path.join(ROOT, 'test/language-coverage-test.mjs')], {
    cwd: ROOT,
    encoding: 'utf8',
    env: { ...process.env, AEXUS_BOT_HOME: isolatedHome, AEXUS_BOT_HIDDEN: '1' },
  })
  assert.match(langOut, /^PASS interface copy:/m, 'language-coverage-test.mjs must pass cleanly')

  const archOut = execFileSync(process.execPath, [path.join(ROOT, 'test/architecture-boundaries-test.mjs')], {
    cwd: ROOT,
    encoding: 'utf8',
    env: { ...process.env, AEXUS_BOT_HOME: isolatedHome, AEXUS_BOT_HIDDEN: '1' },
  })
  const archJson = JSON.parse(archOut)
  assert.deepEqual(archJson.after?.cycles, [], 'architecture-boundaries-test.mjs must report 0 cycles')
  pass('R6-I18N-01: zh-CN translation coverage, LOC budget, and zero architecture cycles verified')

  // =========================================================================
  // Build Isolated Headless Renderer Harness (--web compatible)
  // =========================================================================
  const styles = [...fs.readFileSync(path.join(RENDERER, 'main.tsx'), 'utf8').matchAll(/import\s+(['"])([^'"]+\.css)\1/g)]
    .map(([, , file]) => 'import ' + JSON.stringify(file.startsWith('.') ? path.resolve(RENDERER, file) : file))
    .join('\n')

  const harnessSource = `
    import React, { useState } from 'react'
    import { createRoot } from 'react-dom/client'
    import { flushSync } from 'react-dom'
    import { setInterfaceLanguage } from './i18n'
    import { syncAppStore } from './state/appStore'
    import { sessionStore } from './state/sessionStore'
    import { clearAmbientFeedback, getAmbientFeedbackSnapshot } from './chat/ambientFeedback'
    import { flushPlugins } from './plugins'
    import { FileWorkspace } from './components/FileWorkspace'
    import { LibraryFileInspector } from './library/LibraryFileInspector'
    import './styles/library-native.css'
    import './styles/library-modals.css'
    import './styles/workbench.css'
    ${styles}

    setInterfaceLanguage('en')
    const EMP_1 = {
      id: 'emp-r6-11-a',
      title: 'Workspace Bot A',
      role: 'Engineer',
      managementRole: 'secretary',
      engine: 'codex',
      avatar: 'robot',
      color: 'ocean',
      cwd: '/tmp/r6-11-a',
      createdAt: 1700000001000,
    }
    const EMP_2 = {
      id: 'emp-r6-11-b',
      title: 'Workspace Bot B',
      role: 'Engineer',
      managementRole: 'secretary',
      engine: 'codex',
      avatar: 'robot',
      color: 'mint',
      cwd: '/tmp/r6-11-b',
      createdAt: 1700000002000,
    }
    syncAppStore({
      revision: 1,
      preferences: { language: 'en', theme: 'white', shellTheme: 'light', pageZoom: 1 },
      sessions: [EMP_1, EMP_2],
      lastEmployeeTemplate: EMP_1,
    })
    sessionStore.setSummaries([])

    function Harness() {
      const [activeEmp, setActiveEmp] = useState('emp-r6-11-a')
      const [wsMounted, setWsMounted] = useState(true)
      const [inspectorMounted, setInspectorMounted] = useState(true)

      window.__r611 = {
        setLangSync: (lang) => flushSync(() => setInterfaceLanguage(lang)),
        switchEmployeeSync: (empId) => flushSync(() => setActiveEmp(empId)),
        setWsMountedSync: (v) => flushSync(() => setWsMounted(v)),
        setInspectorMountedSync: (v) => flushSync(() => setInspectorMounted(v)),
        runFlushPlugins: () => flushPlugins(),
        getAmbient: () => getAmbientFeedbackSnapshot(),
        clearAmbient: () => clearAmbientFeedback(),
      }

      return (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 16, padding: 12 }}>
          <section id="ws-host" style={{ height: 380, width: 960, display: 'flex' }}>
            {wsMounted && (
              <FileWorkspace
                key={'files-' + activeEmp}
                employee={activeEmp}
                explorerWidth={230}
                explorerCollapsed={false}
                explorerTreeCollapsed={false}
              >
                <div data-testid="chat-slot">Active employee: {activeEmp}</div>
              </FileWorkspace>
            )}
          </section>

          <section id="inspector-host" style={{ height: 320, width: 960, display: 'flex' }}>
            {inspectorMounted && (
              <LibraryFileInspector
                target={{
                  assetRoot: 'asset-r6-11',
                  initialFile: 'inspector.ts',
                  initialFileName: 'inspector.ts',
                  title: 'inspector.ts',
                  folderName: 'src',
                  readOnly: false,
                  remote: false,
                }}
                parentTrail={[{ id: 'root', label: 'Project' }, { id: 'src', label: 'src' }]}
                onBack={() => setInspectorMounted(false)}
              />
            )}
          </section>
        </div>
      )
    }

    createRoot(document.getElementById('root')).render(<Harness />)
  `

  const outfile = path.join(tempRoot, 'harness.js')
  await build({
    stdin: { contents: harnessSource, resolveDir: RENDERER, loader: 'tsx' },
    bundle: true,
    outfile,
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
  const page = await browser.newPage({ viewport: { width: 1280, height: 960 } })
  const pageErrors = []
  page.on('pageerror', (err) => pageErrors.push(err.stack || err.message))

  await page.addInitScript(() => {
    let hashSeq = 10
    const nextHash = () => `sha-${++hashSeq}`
    window.__mockFs = {
      writeDelayMs: 35,
      failPaths: {},
      writes: [],
      filesByEmp: {
        'emp-r6-11-a': {
          'alpha.ts': { content: 'export const alpha = 1;\n', hash: 'sha-a1' },
          'beta.ts': { content: 'export const beta = 2;\n', hash: 'sha-b1' },
          'gamma.ts': { content: 'export const gamma = 3;\n', hash: 'sha-g1' },
        },
        'emp-r6-11-b': {
          'alpha.ts': { content: 'export const empB = true;\n', hash: 'sha-eb1' },
        },
      },
      assetFile: {
        content: 'export const note = "v1";\n',
        hash: 'asset-sha-1',
      },
      assetWrites: [],
    }

    window.agents = {
      mode: 'web',
      platform: 'macos',
      filePath: (f) => f?.name ?? '',
      rendererReady: () => {},
      openExternal: async () => {},
      onUiRequest: () => () => {},
      answerUi: () => {},
      onEvent: () => () => {},
      call: async (cmd, args = {}) => {
        if (cmd === 'workspace.list') {
          const empFiles = window.__mockFs.filesByEmp[args.employee] || {}
          return {
            entries: Object.entries(empFiles).map(([filePath, rec]) => ({
              name: filePath,
              path: filePath,
              directory: false,
              symlink: false,
              bytes: rec.content.length,
              modifiedAt: 1700000000000,
            })),
          }
        }
        if (cmd === 'workspace.read') {
          const rec = window.__mockFs.filesByEmp[args.employee]?.[args.path]
          if (!rec) throw new Error('ENOENT: ' + args.path)
          return {
            path: args.path,
            content: rec.content,
            bytes: rec.content.length,
            hash: rec.hash,
            binary: false,
          }
        }
        if (cmd === 'workspace.write') {
          await new Promise((r) => setTimeout(r, window.__mockFs.writeDelayMs))
          window.__mockFs.writes.push({
            employee: args.employee,
            path: args.path,
            content: args.content,
            hash: args.hash,
          })
          const failMsg = window.__mockFs.failPaths[args.path]
          if (failMsg) throw new Error(failMsg)
          const rec = window.__mockFs.filesByEmp[args.employee]?.[args.path]
          if (rec && args.hash && args.hash !== rec.hash) {
            throw new Error(`Hash conflict on ${args.path}: expected ${rec.hash}, got ${args.hash}`)
          }
          const updatedHash = nextHash()
          window.__mockFs.filesByEmp[args.employee][args.path] = {
            content: args.content,
            hash: updatedHash,
          }
          return { path: args.path, saved: true }
        }
        if (cmd === 'assets.file') {
          if (args.operation === 'read') {
            return {
              path: args.path,
              content: window.__mockFs.assetFile.content,
              bytes: window.__mockFs.assetFile.content.length,
              hash: window.__mockFs.assetFile.hash,
              binary: false,
            }
          }
          if (args.operation === 'write') {
            await new Promise((r) => setTimeout(r, window.__mockFs.writeDelayMs))
            window.__mockFs.assetWrites.push({
              path: args.path,
              content: args.content,
              hash: args.hash,
            })
            if (args.hash && args.hash !== window.__mockFs.assetFile.hash) {
              throw new Error(`Asset hash conflict: expected ${window.__mockFs.assetFile.hash}, got ${args.hash}`)
            }
            const newHash = nextHash()
            window.__mockFs.assetFile = { content: args.content, hash: newHash }
            return { saved: true }
          }
        }
        if (cmd === 'settings.set') return {}
        return {}
      },
    }
  })

  await page.route('https://seat-r6-11.test/', (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: '<!doctype html><html data-theme="white"><body><div id="root"></div></body></html>',
    }),
  )
  await page.goto('https://seat-r6-11.test/')
  const cssOut = outfile.replace(/\.js$/, '.css')
  if (fs.existsSync(cssOut)) {
    await page.addStyleTag({ content: fs.readFileSync(cssOut, 'utf8') })
  }
  await page.addScriptTag({ content: fs.readFileSync(outfile, 'utf8') })

  const wsTextarea = page.locator('#ws-host .file-preview textarea')

  // =========================================================================
  // CHECK 2: Multi-tab onPluginFlush saves BOTH background dirty File A and active dirty File B
  // =========================================================================
  await page.locator('#ws-host [data-file="alpha.ts"] .file-open').click()
  await expect(wsTextarea).toHaveValue('export const alpha = 1;\n')
  await wsTextarea.fill('export const alpha = 101;\n')

  await page.locator('#ws-host [data-file="beta.ts"] .file-open').click()
  await expect(wsTextarea).toHaveValue('export const beta = 2;\n')
  await wsTextarea.fill('export const beta = 202;\n')

  // Both tabs should show the dirty indicator before flush
  await expect(page.locator('#ws-host .workbench-file-tab .file-tab-dirty')).toHaveCount(2)

  await page.evaluate(() => window.__r611.runFlushPlugins())

  const afterFlush = await page.evaluate(() => ({
    alpha: window.__mockFs.filesByEmp['emp-r6-11-a']['alpha.ts'].content,
    beta: window.__mockFs.filesByEmp['emp-r6-11-a']['beta.ts'].content,
    writes: window.__mockFs.writes.map((w) => w.path),
  }))
  assert.equal(afterFlush.alpha, 'export const alpha = 101;\n', 'onPluginFlush must save dirty background tab alpha.ts')
  assert.equal(afterFlush.beta, 'export const beta = 202;\n', 'onPluginFlush must save dirty active tab beta.ts')
  assert.deepEqual(afterFlush.writes, ['alpha.ts', 'beta.ts'])
  await expect(page.locator('#ws-host .workbench-file-tab .file-tab-dirty')).toHaveCount(0)
  pass('R6-UI-04a: onPluginFlush flushes all dirty background and active openTabs')

  // =========================================================================
  // CHECK 3: Employee switch / unmount flushes multiple dirty background tabs even when active tab is clean
  // =========================================================================
  await page.evaluate(() => {
    window.__mockFs.writes.length = 0
    window.__r611.clearAmbient()
  })

  // Switch back to alpha.ts and edit dirty
  await page.locator('#ws-host .workbench-file-tab button[role="tab"][title="alpha.ts"]').click()
  await expect(wsTextarea).toHaveValue('export const alpha = 101;\n')
  await wsTextarea.fill('export const alpha = 303;\n')

  // Switch to beta.ts and edit dirty
  await page.locator('#ws-host .workbench-file-tab button[role="tab"][title="beta.ts"]').click()
  await expect(wsTextarea).toHaveValue('export const beta = 202;\n')
  await wsTextarea.fill('export const beta = 404;\n')

  // Now open gamma.ts and keep gamma.ts CLEAN (so active tab dirty === false while 2 background tabs are dirty!)
  await page.locator('#ws-host [data-file="gamma.ts"] .file-open').click()
  await expect(wsTextarea).toHaveValue('export const gamma = 3;\n')
  await expect(page.locator('#ws-host .workbench-file-tab .file-tab-dirty')).toHaveCount(2)

  // Switch employee (key="files-" + activeEmp unmounts emp-r6-11-a FileWorkspace)
  await page.evaluate(() => window.__r611.switchEmployeeSync('emp-r6-11-b'))

  await expect
    .poll(() =>
      page.evaluate(() => ({
        alpha: window.__mockFs.filesByEmp['emp-r6-11-a']['alpha.ts'].content,
        beta: window.__mockFs.filesByEmp['emp-r6-11-a']['beta.ts'].content,
        writes: window.__mockFs.writes.map((w) => w.path),
      })),
    )
    .toEqual({
      alpha: 'export const alpha = 303;\n',
      beta: 'export const beta = 404;\n',
      writes: ['alpha.ts', 'beta.ts'],
    })
  pass('R6-UI-04b: Unmount / employee-switch flushes all dirty background tabs even when active tab is clean')

  // =========================================================================
  // CHECK 4: Partial background save failure still saves healthy sibling tab & emits localized ambient error (en & zh-CN)
  // =========================================================================
  await page.evaluate(() => {
    window.__mockFs.writes.length = 0
    window.__r611.clearAmbient()
    window.__r611.switchEmployeeSync('emp-r6-11-a')
  })

  await page.locator('#ws-host [data-file="alpha.ts"] .file-open').click()
  await expect(wsTextarea).toHaveValue('export const alpha = 303;\n')
  await wsTextarea.fill('export const alpha = 505;\n')

  await page.locator('#ws-host [data-file="beta.ts"] .file-open').click()
  await expect(wsTextarea).toHaveValue('export const beta = 404;\n')
  await wsTextarea.fill('export const beta = 606;\n')

  // Confirm Cmd+S focus retention contract while saving beta.ts alone first
  await wsTextarea.focus()
  await page.keyboard.press('Meta+s')
  const midSaveFocus = await page.evaluate(() => {
    const ta = document.querySelector('#ws-host .file-preview textarea')
    return { focused: document.activeElement === ta, readOnly: ta?.readOnly, disabled: ta?.disabled }
  })
  assert.equal(midSaveFocus.focused, true, 'FileWorkspace textarea must keep focus during Cmd+S save')
  assert.equal(midSaveFocus.readOnly, true)
  assert.equal(midSaveFocus.disabled, false)
  await expect.poll(() => page.evaluate(() => window.__mockFs.filesByEmp['emp-r6-11-a']['beta.ts'].content)).toBe('export const beta = 606;\n')

  // Dirty beta.ts again and make alpha.ts fail on write
  await wsTextarea.fill('export const beta = 707;\n')
  await page.evaluate(() => {
    window.__r611.clearAmbient()
    window.__mockFs.failPaths['alpha.ts'] = 'EACCES: read-only disk block on alpha.ts'
  })

  const flushRejected = await page.evaluate(async () => {
    try {
      await window.__r611.runFlushPlugins()
      return false
    } catch {
      return true
    }
  })
  assert.equal(flushRejected, true, 'onPluginFlush must reject when any dirty background tab fails to save')
  const postFailureCheck = await page.evaluate(() => ({
    betaContent: window.__mockFs.filesByEmp['emp-r6-11-a']['beta.ts'].content,
    ambient: window.__r611.getAmbient().item,
  }))
  assert.equal(
    postFailureCheck.betaContent,
    'export const beta = 707;\n',
    'Healthy sibling tab beta.ts must still save even when alpha.ts fails',
  )
  assert.equal(postFailureCheck.ambient?.tone, 'error')
  assert.equal(postFailureCheck.ambient?.label, 'Failed to save file')
  assert.match(postFailureCheck.ambient?.detail ?? '', /alpha\.ts.*EACCES/)
  await expect(page.locator('#ws-host .workspace-error[role="alert"]')).toContainText('EACCES')

  // Switch to zh-CN and unmount while alpha.ts is still dirty & failing -> localized Chinese ambient feedback ("保存文件失败")
  await page.evaluate(() => {
    window.__r611.setLangSync('zh-CN')
    window.__r611.clearAmbient()
    window.__r611.setWsMountedSync(false)
  })
  await expect
    .poll(() => page.evaluate(() => window.__r611.getAmbient().item))
    .toMatchObject({
      tone: 'error',
      role: 'alert',
      label: '保存文件失败',
    })
  await page.evaluate(() => {
    delete window.__mockFs.failPaths['alpha.ts']
    window.__r611.setLangSync('en')
  })
  pass('R6-UI-04c & R6-I18N-01: Failed background save surfaces localized ambient alerts (en & zh-CN) while saving healthy sibling tabs')

  // =========================================================================
  // CHECK 5: LibraryFileInspector dirty Back / flush+unmount writes once without stale-hash duplicate error
  // =========================================================================
  await page.evaluate(() => window.__r611.clearAmbient())
  const inspectorTa = page.locator('#inspector-host textarea.library-code-textarea')
  await expect(inspectorTa).toHaveValue('export const note = "v1";\n')
  await inspectorTa.fill('export const note = "v2-saved-on-back";\n')

  await page.locator('#inspector-host').getByRole('button', { name: /Back/i }).first().click()
  await expect(page.locator('#inspector-host .library-inspect-shell')).toHaveCount(0)
  await page.waitForTimeout(90)

  const inspectorCheck = await page.evaluate(() => ({
    assetContent: window.__mockFs.assetFile.content,
    assetWriteCount: window.__mockFs.assetWrites.length,
    ambient: window.__r611.getAmbient().item,
  }))
  assert.equal(inspectorCheck.assetContent, 'export const note = "v2-saved-on-back";\n')
  assert.equal(inspectorCheck.assetWriteCount, 1, 'Dirty Back + unmount must write exactly once without duplicate stale-hash write')
  assert.notEqual(inspectorCheck.ambient?.tone, 'error', 'Dirty Back + unmount must not emit spurious save failure')
  pass('R6-UI-04d: LibraryFileInspector dirty Back + unmount writes once without duplicate stale-hash failure')

  assert.deepEqual(pageErrors, [], `Expected zero uncaught page errors, got: ${pageErrors.join('\n')}`)
  console.log(`\nALL ${passed.length} SEAT 11 CHECKS PASSED!`)
} finally {
  await browser?.close().catch(() => {})
  fs.rmSync(tempRoot, { recursive: true, force: true })
}
