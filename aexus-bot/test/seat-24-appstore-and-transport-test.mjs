// Seat 24 regression & architectural verification:
// - R2-WEB-01 (High): WebSocket `lastEventSeq` resets on Core server epoch restart (`ready.seq < lastEventSeq` & `store:changed { resync: true }`) and on `logoutWeb()`, preventing stuck `?since=` resync loops.
// - R2-WEB-01 (Medium): `useEmployeeById` (and `useSessionByCardId`) stabilize subscribe/getSnapshot via `useCallback`, subscribing once across unrelated parent re-renders; `useLastEmployeeTemplate` tracks template slice granularly.
// - R2-BLT-01 & SEAT-14 §4.1: `App.tsx` decomposed into `src/renderer/src/app/*` (<= 450 LOC, 0 `useStoreSnapshot()` in `App.tsx`, `app/*`, `HomeView.tsx`, and `home/*`), and mutating an unrelated employee in `appStore` triggers 0 re-renders of `AppContent` and `BotChannelConversationHost`.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import net from 'node:net'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { build } from 'esbuild'
import { chromium, _electron as electron, expect } from '@playwright/test'
import { fixtureCore } from './fixtures/headless-core.mjs'
import { desktopExecutable } from './fixtures/desktop-app.mjs'
import { forceCloseElectron } from './fixtures/e2e-harness.mjs'

const root = path.resolve(import.meta.dirname, '..')
const renderer = path.join(root, 'src/renderer/src')
const require = createRequire(import.meta.url)
const web = process.argv.includes('--web')
const mode = web ? 'web' : 'desktop'

const checks = []
const pass = (label) => {
  checks.push(label)
  console.log(`PASS [seat-24:${mode}] ${label}`)
}

async function freePort() {
  const probe = net.createServer()
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve))
  const port = probe.address().port
  await new Promise((resolve) => probe.close(resolve))
  return port
}

function verifyStaticSourceContracts() {
  const appPath = path.join(renderer, 'App.tsx')
  const appSrc = fs.readFileSync(appPath, 'utf8')
  const appLines = appSrc.split('\n').length
  assert.ok(appLines <= 450, `Expected App.tsx <= 450 LOC (and <= 550 LOC), got ${appLines} LOC`)
  assert.ok(!/\buseStoreSnapshot\b/.test(appSrc), 'App.tsx must not reference or call useStoreSnapshot')

  const submodules = [
    'app/AppPreferencesSync.tsx',
    'app/useAppSync.ts',
    'app/useAppNavigation.ts',
    'app/AppHosts.tsx',
  ]
  for (const rel of submodules) {
    const full = path.join(renderer, rel)
    assert.ok(fs.existsSync(full), `Expected decomposed module to exist: ${rel}`)
    const src = fs.readFileSync(full, 'utf8')
    const loc = src.split('\n').length
    assert.ok(loc <= 550, `Expected ${rel} <= 550 LOC, got ${loc} LOC`)
    assert.ok(!/\buseStoreSnapshot\b/.test(src), `${rel} must not call useStoreSnapshot`)
  }

  const homeModules = [
    'components/HomeView.tsx',
    'components/home/HomeWorkspaceRail.tsx',
    'components/home/HomeOverlays.tsx',
    'components/home/useHomeNavigationHistory.ts',
  ]
  for (const rel of homeModules) {
    const full = path.join(renderer, rel)
    assert.ok(fs.existsSync(full), `Expected surviving Home shell module to exist: ${rel}`)
    const src = fs.readFileSync(full, 'utf8')
    const loc = src.replace(/\n$/, '').split(/\r?\n/).length
    assert.ok(loc <= 750, `Expected ${rel} <= 750 LOC, got ${loc} LOC`)
    assert.ok(!/\buseStoreSnapshot\b/.test(src), `${rel} must not reference or call useStoreSnapshot`)
  }

  const homeViewSrc = fs.readFileSync(path.join(renderer, 'components/HomeView.tsx'), 'utf8')
  assert.ok(/\busePreferencesSlice\b/.test(homeViewSrc), 'HomeView.tsx must consume usePreferencesSlice()')
  assert.ok(/\buseEmployeesMap\b/.test(homeViewSrc), 'HomeView.tsx must consume useEmployeesMap()')
  assert.ok(/\buseLastEmployeeTemplate\b/.test(homeViewSrc), 'HomeView.tsx must consume useLastEmployeeTemplate()')

  const railSrc = fs.readFileSync(path.join(renderer, 'components/home/HomeWorkspaceRail.tsx'), 'utf8')
  assert.ok(railSrc.includes('className="company-header"'), 'HomeWorkspaceRail.tsx must render .company-header')
  assert.ok(railSrc.includes('<ApplicationLauncher'), 'HomeWorkspaceRail.tsx must render <ApplicationLauncher>')

  pass(`R2-BLT-01: App.tsx is ${appLines} LOC (<= 450) with 4 app/* & 4 Home shell modules and 0 useStoreSnapshot calls`)
}

async function runUnitAndReactIsolationHarness() {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-seat24-dom-'))
  let browser
  try {
    const styles = [...fs.readFileSync(path.join(renderer, 'main.tsx'), 'utf8').matchAll(/import\s+(['"])([^'"]+\.css)\1/g)]
      .map(([, , file]) => 'import ' + JSON.stringify(file.startsWith('.') ? path.resolve(renderer, file) : file))
      .join('\n')

    const harnessSource = `
      import React, { memo, useState } from 'react'
      import { createRoot } from 'react-dom/client'
      import App from './App'
      import { BotChannelConversationHost } from './app/AppHosts'
      import { mergeStoreChangedDelta } from './app/useAppSync'
      import { sameViewExceptRevision } from './app/useAppNavigation'
      import {
        AppExternalStore,
        appStore,
        useAvatarCatalog,
        useEmployeeById,
        useEmployeeEngines,
        useEmployeeIds,
        useEmployeesMap,
        useLastEmployeeTemplate,
        usePreferencesSlice,
        useStoreSnapshot,
      } from './state/appStore'
      import {
        sessionStore,
        useSessionByCardId,
        useSessionById,
        useSessionSlice,
        useSessionSummaries,
      } from './state/sessionStore'
      import { nextEventSeqOnMessage } from './web/transport'
      import { setInterfaceLanguage } from './i18n'
      ${styles}

      setInterfaceLanguage('en')

      window.__seat24 = {
        appStore,
        sessionStore,
        AppExternalStore,
        nextEventSeqOnMessage,
        mergeStoreChangedDelta,
        sameViewExceptRevision,
        hooks: {
          useStoreSnapshot,
          usePreferencesSlice,
          useEmployeesMap,
          useEmployeeIds,
          useEmployeeEngines,
          useEmployeeById,
          useAvatarCatalog,
          useLastEmployeeTemplate,
          useSessionSummaries,
          useSessionByCardId,
          useSessionById,
          useSessionSlice,
        },
        counts: {
          empWatcherRenders: 0,
          templateWatcherRenders: 0,
          botHostChildRenders: 0,
          appContentRenders: 0,
        },
      }

      function EmployeeAndSessionWatcher({ empId, tick }) {
        window.__seat24.counts.empWatcherRenders++
        const emp = useEmployeeById(empId)
        const sess = useSessionByCardId(empId)
        return (
          <div data-testid="emp-watcher" data-tick={tick}>
            {emp?.title ?? 'none'}:{sess?.id ?? 'no-sess'}
          </div>
        )
      }

      const TemplateWatcher = memo(function TemplateWatcher() {
        window.__seat24.counts.templateWatcherRenders++
        const tpl = useLastEmployeeTemplate()
        return <div data-testid="tpl-watcher">{tpl?.role ?? 'no-tpl'}</div>
      })

      const ProbeBotChannelComp = memo(function ProbeBotChannelComp({ group }) {
        window.__seat24.counts.botHostChildRenders++
        return <div data-testid="bot-host-probe">{group.name}</div>
      })

      const STABLE_BOT_GROUP = {
        id: 'grp-bot-1',
        name: 'Probe Bot Channel',
        kind: 'bot-channel',
        members: [],
        memberIds: [],
        unread: false,
      }
      const NOOP = () => {}

      function IsolationBenchmarkStage() {
        const [parentState, setParentState] = useState({ empId: 'emp-alpha', tick: 0 })
        window.__setParentState = setParentState
        return (
          <div>
            <EmployeeAndSessionWatcher empId={parentState.empId} tick={parentState.tick} />
            <TemplateWatcher />
            <BotChannelConversationHost
              Comp={ProbeBotChannelComp}
              group={STABLE_BOT_GROUP}
              onBack={NOOP}
              onPrivate={NOOP}
            />
          </div>
        )
      }

      createRoot(document.getElementById('bench-root')).render(<IsolationBenchmarkStage />)
      createRoot(document.getElementById('app-root')).render(
        <div className="aexus-bot-root" data-host-mode="standalone" style={{ height: '760px' }}>
          <App />
          <div className="aexus-bot-portal-host" />
        </div>,
      )
    `

    const countAppContentPlugin = {
      name: 'count-app-content-renders',
      setup(b) {
        b.onResolve({ filter: /\?(url|worker)/ }, (args) => ({
          path: args.path,
          namespace: 'asset-url',
        }))
        b.onLoad({ filter: /.*/, namespace: 'asset-url' }, () => ({
          contents: 'export default "data:text/javascript,"',
          loader: 'js',
        }))
        b.onResolve({ filter: /\?raw$/ }, (args) => ({
          path: path.resolve(args.resolveDir, args.path.replace(/\?raw$/, '')),
          namespace: 'raw-text',
        }))
        b.onLoad({ filter: /.*/, namespace: 'raw-text' }, (args) => ({
          contents: fs.readFileSync(args.path, 'utf8'),
          loader: 'text',
        }))
        b.onLoad({ filter: /src\/renderer\/src\/app\/useAppNavigation\.ts$/ }, (args) => {
          const raw = fs.readFileSync(args.path, 'utf8')
          const instrumented = raw.replace(
            'export function useViewController(): ViewController {',
            'export function useViewController(): ViewController { if (typeof window !== "undefined" && (window as any).__seat24) (window as any).__seat24.counts.appContentRenders++;',
          )
          return { contents: instrumented, loader: 'ts' }
        })
      },
    }

    await build({
      stdin: { contents: harnessSource, resolveDir: renderer, loader: 'tsx' },
      bundle: true,
      outfile: path.join(temp, 'harness.js'),
      jsx: 'automatic',
      define: { __APP_VERSION__: JSON.stringify('0.58.1') },
      plugins: [countAppContentPlugin],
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
    const pageErrors = []
    page.on('pageerror', (err) => pageErrors.push(err.message))

    await page.route('https://seat24-fixture.test/', (route) =>
      route.fulfill({
        contentType: 'text/html',
        body: '<!doctype html><html data-theme="white"><body><div id="bench-root"></div><div id="app-root"></div></body></html>',
      }),
    )
    await page.goto('https://seat24-fixture.test/')

    await page.evaluate(() => {
      const initialStore = {
        revision: 5,
        preferences: { language: 'en', shellTheme: 'light', pageZoom: 1 },
        lastEmployeeTemplate: { engine: 'codex', role: 'Initial Architect' },
        sessions: [
          { id: 'emp-alpha', title: 'Alpha', role: 'Engineer', managementRole: 'employee', engine: 'codex', createdAt: 10 },
          { id: 'emp-beta', title: 'Beta', role: 'Reviewer', managementRole: 'employee', engine: 'claude', createdAt: 20 },
        ],
      }
      window.__seat24ViewOpenCalls = []
      window.agents = {
        platform: 'macos',
        filePath: () => '',
        rendererReady: () => {},
        snapshot: async () => undefined,
        onEvent: () => () => {},
        onUiRequest: () => () => {},
        answerUi: () => {},
        openExternal: async () => {},
        call: async (cmd, args) => {
          if (cmd === 'view.open') {
            window.__seat24ViewOpenCalls.push(args)
            return { kind: 'messages', revision: 2 }
          }
          if (cmd === 'view.get') return { kind: 'messages', revision: 1 }
          if (cmd === 'session.list') return args?.live ? [] : initialStore
          if (cmd === 'chat.list' || cmd === 'channel.list' || cmd === 'session.inbox' || cmd === 'plugin.list') return []
          if (cmd === 'messenger.state') {
            return {
              profile: { name: 'User' },
              channelViews: {},
              pinnedConversations: [],
              drafts: {},
              categories: [],
            }
          }
          if (cmd === 'bot.webview-status') return { nativeWebViewAvailable: false }
          return {}
        },
      }
    })

    await page.addStyleTag({ content: fs.readFileSync(path.join(temp, 'harness.css'), 'utf8') })
    await page.addScriptTag({ content: fs.readFileSync(path.join(temp, 'harness.js'), 'utf8') })
    if (pageErrors.length) throw new Error('Harness runtime error: ' + pageErrors.join('\n'))
    await expect(page.locator('[data-testid="emp-watcher"]')).toContainText('Alpha')

    // 1. Verify nextEventSeqOnMessage unit transitions
    const seqCheck = await page.evaluate(() => {
      const { nextEventSeqOnMessage, hooks } = window.__seat24
      for (const key of [
        'useStoreSnapshot',
        'usePreferencesSlice',
        'useEmployeesMap',
        'useEmployeeIds',
        'useEmployeeEngines',
        'useEmployeeById',
        'useAvatarCatalog',
        'useLastEmployeeTemplate',
        'useSessionSummaries',
        'useSessionByCardId',
      ]) {
        if (typeof hooks[key] !== 'function') throw new Error('Missing contract hook: ' + key)
      }
      let seq = 0
      seq = nextEventSeqOnMessage(seq, { type: 'ready', seq: 12 })
      const afterInitialReady = seq
      seq = nextEventSeqOnMessage(seq, { type: 'event', channel: 'chat:changed', seq: 45 })
      const afterEvents = seq
      seq = nextEventSeqOnMessage(seq, { type: 'event', channel: 'chat:changed', seq: 19 })
      const afterOutOfOrderRegular = seq
      seq = nextEventSeqOnMessage(seq, { type: 'ready', seq: 0 })
      const afterEpochZeroReady = seq
      seq = nextEventSeqOnMessage(seq, { type: 'event', channel: 'chat:changed', seq: 38 })
      seq = nextEventSeqOnMessage(seq, { type: 'ready', seq: 2 })
      const afterEpochLowReady = seq
      seq = nextEventSeqOnMessage(seq, { type: 'event', channel: 'chat:changed', seq: 25 })
      seq = nextEventSeqOnMessage(seq, {
        type: 'event',
        channel: 'store:changed',
        payload: { resync: true },
        seq: 1,
      })
      const afterResyncStoreChanged = seq
      return {
        afterInitialReady,
        afterEvents,
        afterOutOfOrderRegular,
        afterEpochZeroReady,
        afterEpochLowReady,
        afterResyncStoreChanged,
      }
    })

    assert.equal(seqCheck.afterInitialReady, 12)
    assert.equal(seqCheck.afterEvents, 45)
    assert.equal(seqCheck.afterOutOfOrderRegular, 45)
    assert.equal(seqCheck.afterEpochZeroReady, 0)
    assert.equal(seqCheck.afterEpochLowReady, 2)
    assert.equal(seqCheck.afterResyncStoreChanged, 1)
    pass('R2-WEB-01: nextEventSeqOnMessage resets lastEventSeq on ready/resync server epoch restarts without rewinding normal events')

    // 2. Spy on appStore.subscribeEmployee & sessionStore.subscribeCard across 10 unrelated parent re-renders
    const subStability = await page.evaluate(async () => {
      const { appStore, sessionStore } = window.__seat24
      const waitFrames = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
      await waitFrames()

      let empSubCalls = 0
      let cardSubCalls = 0
      const origSubEmp = appStore.subscribeEmployee
      const origSubCard = sessionStore.subscribeCard
      appStore.subscribeEmployee = (id, listener) => {
        if (id === 'emp-alpha' || id === 'emp-beta') empSubCalls++
        return origSubEmp(id, listener)
      }
      sessionStore.subscribeCard = (id, listener) => {
        if (id === 'emp-alpha' || id === 'emp-beta') cardSubCalls++
        return origSubCard(id, listener)
      }

      const rendersBefore = window.__seat24.counts.empWatcherRenders
      for (let tick = 1; tick <= 10; tick++) {
        window.__setParentState({ empId: 'emp-alpha', tick })
        await waitFrames()
      }
      const rendersAfterSameId = window.__seat24.counts.empWatcherRenders - rendersBefore
      const empSubCallsDuring10Renders = empSubCalls
      const cardSubCallsDuring10Renders = cardSubCalls

      window.__setParentState({ empId: 'emp-beta', tick: 11 })
      await waitFrames()
      const empSubCallsAfterIdChange = empSubCalls
      const cardSubCallsAfterIdChange = cardSubCalls

      appStore.subscribeEmployee = origSubEmp
      sessionStore.subscribeCard = origSubCard

      return {
        rendersAfterSameId,
        empSubCallsDuring10Renders,
        cardSubCallsDuring10Renders,
        empSubCallsAfterIdChange,
        cardSubCallsAfterIdChange,
      }
    })

    assert.equal(subStability.rendersAfterSameId, 10, 'Expected 10 parent-triggered renders of EmployeeAndSessionWatcher')
    assert.equal(
      subStability.empSubCallsDuring10Renders,
      0,
      `useEmployeeById must NOT re-subscribe when id is unchanged across 10 re-renders (got ${subStability.empSubCallsDuring10Renders})`,
    )
    assert.equal(
      subStability.cardSubCallsDuring10Renders,
      0,
      `useSessionByCardId must NOT re-subscribe when cardId is unchanged across 10 re-renders (got ${subStability.cardSubCallsDuring10Renders})`,
    )
    assert.equal(subStability.empSubCallsAfterIdChange, 1, 'Changing id must re-subscribe useEmployeeById once')
    assert.equal(subStability.cardSubCallsAfterIdChange, 1, 'Changing cardId must re-subscribe useSessionByCardId once')
    pass('R2-WEB-01: useEmployeeById and useSessionByCardId maintain stable useCallback subscriptions (0 re-subscribes across 10 parent re-renders)')

    // 3. Verify 0 re-renders of AppContent, BotChannelConversationHost, and TemplateWatcher on unrelated employee updates
    const isolationResult = await page.evaluate(async () => {
      const { appStore, counts } = window.__seat24
      const waitFrames = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
      await waitFrames()
      await new Promise((r) => setTimeout(r, 150))
      await waitFrames()

      const baseAppRenders = counts.appContentRenders
      const baseBotHostRenders = counts.botHostChildRenders
      const baseTplRenders = counts.templateWatcherRenders

      for (let i = 1; i <= 5; i++) {
        appStore.patchEmployeesFromStatus(
          [
            {
              id: 'emp-alpha',
              title: `Alpha v${i}`,
              lastReply: { id: `r-${i}`, text: `Reply ${i}`, createdAt: 100 + i },
            },
          ],
          10 + i,
        )
        await waitFrames()
      }
      appStore.patchPreferences({ shellTheme: 'dark', pageZoom: 1.1 }, 20)
      await waitFrames()

      const appRendersDelta = counts.appContentRenders - baseAppRenders
      const botHostRendersDelta = counts.botHostChildRenders - baseBotHostRenders
      const tplRendersOnUnrelated = counts.templateWatcherRenders - baseTplRenders

      appStore.sync({
        ...appStore.getStoreSnapshot(),
        revision: 21,
        lastEmployeeTemplate: { engine: 'claude', role: 'Staff Security Lead' },
      })
      await waitFrames()

      const tplText = document.querySelector('[data-testid="tpl-watcher"]')?.textContent
      const tplRendersAfterUpdate = counts.templateWatcherRenders - baseTplRenders
      const appRendersAfterTpl = counts.appContentRenders - baseAppRenders
      const botHostRendersAfterTpl = counts.botHostChildRenders - baseBotHostRenders

      return {
        appRendersDelta,
        botHostRendersDelta,
        tplRendersOnUnrelated,
        tplText,
        tplRendersAfterUpdate,
        appRendersAfterTpl,
        botHostRendersAfterTpl,
      }
    })

    assert.equal(isolationResult.appRendersDelta, 0, 'AppContent must re-render 0 times on unrelated employee/preference updates')
    assert.equal(isolationResult.botHostRendersDelta, 0, 'BotChannelConversationHost must re-render 0 times on store updates')
    assert.equal(isolationResult.tplRendersOnUnrelated, 0, 'useLastEmployeeTemplate must re-render 0 times when template is unchanged')
    assert.equal(isolationResult.tplText, 'Staff Security Lead')
    assert.equal(isolationResult.tplRendersAfterUpdate, 1)
    assert.equal(isolationResult.appRendersAfterTpl, 0)
    assert.equal(isolationResult.botHostRendersAfterTpl, 0)
    assert.deepEqual(pageErrors, [])
    pass('R2-BLT-01: Updating unrelated employees/preferences triggers 0 re-renders of AppContent, BotChannelConversationHost, and useLastEmployeeTemplate')

    // 4. Verify HomeWorkspaceRail mounts .company-header + .company-launcher + .message-view and handles Cmd/Ctrl+Shift+L shortcuts with input/modal suppression
    await expect(page.locator('#app-root .company-header')).toBeVisible()
    await expect(page.locator('#app-root .company-launcher')).toBeVisible()
    await expect(page.locator('#app-root .office-layout[data-active-view="messages"]')).toBeVisible()
    await expect(page.locator('#app-root .message-view')).toBeVisible()

    const navAndShortcutResult = await page.evaluate(async () => {
      const waitFrames = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
      await waitFrames()

      const rootHost = document.querySelector('#app-root .aexus-bot-root') || document.body
      window.__seat24ViewOpenCalls.length = 0

      // Meta+Shift+L and Control+Shift+L when no input/modal is open -> MUST dispatch view.open { kind: 'settings', settings: 'library' }
      const metaEvt = new KeyboardEvent('keydown', {
        key: 'L',
        metaKey: true,
        shiftKey: true,
        bubbles: true,
        cancelable: true,
      })
      rootHost.dispatchEvent(metaEvt)
      const metaPrevented = metaEvt.defaultPrevented
      await waitFrames()

      const ctrlEvt = new KeyboardEvent('keydown', {
        key: 'L',
        ctrlKey: true,
        shiftKey: true,
        bubbles: true,
        cancelable: true,
      })
      rootHost.dispatchEvent(ctrlEvt)
      const ctrlPrevented = ctrlEvt.defaultPrevented
      await waitFrames()
      const callsAfterNormalShortcuts = window.__seat24ViewOpenCalls.slice()

      // Focused <input>, <textarea>, <select>, and [contenteditable] targets MUST suppress Cmd/Ctrl+Shift+L
      for (const tag of ['input', 'textarea', 'select']) {
        const field = document.createElement(tag)
        rootHost.appendChild(field)
        const fieldEvt = new KeyboardEvent('keydown', {
          key: 'L',
          metaKey: true,
          shiftKey: true,
          bubbles: true,
          cancelable: true,
        })
        field.dispatchEvent(fieldEvt)
        field.remove()
      }
      const editable = document.createElement('div')
      editable.contentEditable = 'true'
      const editableChild = document.createElement('span')
      editable.appendChild(editableChild)
      rootHost.appendChild(editable)
      editable.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'L',
          metaKey: true,
          shiftKey: true,
          bubbles: true,
          cancelable: true,
        }),
      )
      editable.remove()

      // IME composition (isComposing: true / keyCode: 229) MUST suppress shortcuts
      rootHost.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'L',
          metaKey: true,
          shiftKey: true,
          isComposing: true,
          bubbles: true,
          cancelable: true,
        }),
      )
      const ime229Evt = new KeyboardEvent('keydown', {
        key: 'L',
        metaKey: true,
        shiftKey: true,
        keyCode: 229,
        bubbles: true,
        cancelable: true,
      })
      rootHost.dispatchEvent(ime229Evt)
      await waitFrames()
      const callsAfterInputTargets = window.__seat24ViewOpenCalls.length

      // Visible modal dialog ([aria-modal="true"]) MUST suppress Cmd/Ctrl+Shift+L
      const modal = document.createElement('div')
      modal.setAttribute('role', 'dialog')
      modal.setAttribute('aria-modal', 'true')
      modal.style.cssText = 'position:fixed;left:20px;top:20px;width:240px;height:120px;display:block;z-index:9999;'
      modal.textContent = 'Modal guard'
      rootHost.appendChild(modal)
      const modalEvt = new KeyboardEvent('keydown', {
        key: 'L',
        metaKey: true,
        shiftKey: true,
        bubbles: true,
        cancelable: true,
      })
      rootHost.dispatchEvent(modalEvt)
      const modalPrevented = modalEvt.defaultPrevented
      await waitFrames()
      const callsDuringModal = window.__seat24ViewOpenCalls.length
      modal.remove()

      // After modal removal, Meta+Shift+L works again
      const postModalEvt = new KeyboardEvent('keydown', {
        key: 'L',
        metaKey: true,
        shiftKey: true,
        bubbles: true,
        cancelable: true,
      })
      rootHost.dispatchEvent(postModalEvt)
      await waitFrames()
      const callsAfterModalRemoved = window.__seat24ViewOpenCalls.length

      return {
        metaPrevented,
        ctrlPrevented,
        callsAfterNormalShortcuts,
        callsAfterInputTargets,
        modalPrevented,
        callsDuringModal,
        callsAfterModalRemoved,
      }
    })

    assert.equal(navAndShortcutResult.metaPrevented, true, 'Meta+Shift+L must preventDefault when handled')
    assert.equal(navAndShortcutResult.ctrlPrevented, true, 'Ctrl+Shift+L must preventDefault when handled')
    assert.deepEqual(navAndShortcutResult.callsAfterNormalShortcuts, [
      { kind: 'settings', settings: 'library' },
      { kind: 'settings', settings: 'library' },
    ])
    assert.equal(navAndShortcutResult.callsAfterInputTargets, 2, 'Cmd/Ctrl+Shift+L must be suppressed inside input/textarea/select/IME')
    assert.equal(navAndShortcutResult.modalPrevented, false, 'Cmd/Ctrl+Shift+L must not preventDefault while modal is open')
    assert.equal(navAndShortcutResult.callsDuringModal, 2, 'Cmd/Ctrl+Shift+L must be suppressed while visible modal dialog is open')
    assert.equal(navAndShortcutResult.callsAfterModalRemoved, 3, 'Cmd/Ctrl+Shift+L must resume after modal closes')
    assert.deepEqual(pageErrors, [])
    pass('R3-WEB-01: HomeWorkspaceRail mounts .company-header + .company-launcher and handles shortcuts with input/modal suppression')
  } finally {
    await browser?.close()
    fs.rmSync(temp, { recursive: true, force: true })
  }
}

async function createEpochSwitchProxy(initialBackendPort) {
  const proxyPort = await freePort()
  let targetPort = initialBackendPort
  let overrideCookie = null
  let overrideCsrf = null
  const wsUpgradeUrls = []
  const activeWsSockets = new Set()

  const rewriteHeaders = (headers) => {
    const out = { ...headers, host: `127.0.0.1:${targetPort}` }
    if (out.origin) out.origin = `http://127.0.0.1:${targetPort}`
    if (out.referer) out.referer = `http://127.0.0.1:${targetPort}/`
    if (overrideCookie) out.cookie = overrideCookie
    if (overrideCsrf && out['x-agents-csrf']) out['x-agents-csrf'] = overrideCsrf
    return out
  }

  const server = http.createServer((clientReq, clientRes) => {
    const upstreamReq = http.request(
      {
        hostname: '127.0.0.1',
        port: targetPort,
        method: clientReq.method,
        path: clientReq.url,
        headers: rewriteHeaders(clientReq.headers),
      },
      (upstreamRes) => {
        if (clientReq.url === '/api/logout' && upstreamRes.statusCode === 200) {
          overrideCookie = null
          overrideCsrf = null
        }
        clientRes.writeHead(upstreamRes.statusCode || 502, upstreamRes.headers)
        upstreamRes.pipe(clientRes)
      },
    )
    upstreamReq.on('error', () => {
      if (!clientRes.headersSent) clientRes.writeHead(502, { 'content-type': 'application/json' })
      clientRes.end(JSON.stringify({ ok: false, error: 'Upstream unavailable' }))
    })
    clientReq.pipe(upstreamReq)
  })

  server.on('upgrade', (req, clientSocket, head) => {
    wsUpgradeUrls.push(req.url || '')
    const upstreamSocket = net.connect(targetPort, '127.0.0.1', () => {
      const hdrs = rewriteHeaders(req.headers)
      const lines = [`GET ${req.url} HTTP/1.1`]
      for (const [k, v] of Object.entries(hdrs)) {
        if (v === undefined) continue
        if (Array.isArray(v)) {
          for (const item of v) lines.push(`${k}: ${item}`)
        } else {
          lines.push(`${k}: ${v}`)
        }
      }
      lines.push('', '')
      upstreamSocket.write(lines.join('\r\n'))
      if (head && head.length) upstreamSocket.write(head)
      upstreamSocket.pipe(clientSocket)
      clientSocket.pipe(upstreamSocket)
    })

    const track = { clientSocket, upstreamSocket }
    activeWsSockets.add(track)
    const cleanup = () => {
      activeWsSockets.delete(track)
      clientSocket.destroy()
      upstreamSocket.destroy()
    }
    clientSocket.on('error', cleanup)
    upstreamSocket.on('error', cleanup)
    clientSocket.on('close', () => activeWsSockets.delete(track))
    upstreamSocket.on('close', () => activeWsSockets.delete(track))
  })

  await new Promise((resolve) => server.listen(proxyPort, '127.0.0.1', resolve))

  return {
    proxyPort,
    wsUpgradeUrls,
    dropActiveWebSockets() {
      for (const pair of [...activeWsSockets]) {
        pair.upstreamSocket.destroy()
        pair.clientSocket.destroy()
      }
      activeWsSockets.clear()
    },
    async switchToRestartedBackend(newBackendPort, newControlToken) {
      const loginRes = await fetch(`http://127.0.0.1:${newBackendPort}/api/login`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: `http://127.0.0.1:${newBackendPort}`,
        },
        body: JSON.stringify({ token: newControlToken }),
      })
      assert.equal(loginRes.status, 200, 'Expected backend #2 login to succeed')
      const setCookie = loginRes.headers.get('set-cookie') || ''
      const cookiePair = setCookie.split(';')[0]
      const body = await loginRes.json()
      overrideCookie = cookiePair
      overrideCsrf = body.data?.csrf || null
      targetPort = newBackendPort
      this.dropActiveWebSockets()
    },
    async close() {
      this.dropActiveWebSockets()
      await new Promise((resolve) => server.close(resolve))
    },
  }
}

async function runWebEpochResetE2E() {
  const backendPort1 = await freePort()
  const backendPort2 = await freePort()
  let f1, f2, f1Temp, f2Temp, proxy, browser
  const pageErrors = []
  try {
    f1 = await fixtureCore({
      AEXUS_BOT_WEB: '1',
      AEXUS_BOT_WEB_HOST: '127.0.0.1',
      AEXUS_BOT_WEB_PORT: String(backendPort1),
    })
    f1Temp = f1.temp
    const core1 = async (cmd, args = {}) => {
      const r = await f1.request(null, cmd, args)
      assert.ok(r.ok, `${cmd}: ${r.error}`)
      return r.data
    }
    await core1('settings.set', { language: 'en' })
    const mira1 = await f1.create('Mira', 'Transport Lab')

    proxy = await createEpochSwitchProxy(backendPort1)
    browser = await chromium.launch({
      headless: true,
      ...(process.platform === 'darwin' ? { channel: 'chrome' } : {}),
    })
    const page = await browser.newPage({ viewport: { width: 1320, height: 880 } })
    page.on('pageerror', (err) => pageErrors.push(err.message))

    await page.goto(`http://127.0.0.1:${proxy.proxyPort}`)
    const token1 = fs.readFileSync(path.join(f1.env.AEXUS_BOT_HOME, 'control.token'), 'utf8').trim()
    await page.locator('.web-login input').fill(token1)
    await page.getByRole('button', { name: 'Enter workspace', exact: true }).click()
    await expect(page.locator('.company-header')).toBeVisible({ timeout: 20000 })
    await expect(page.locator('.company-launcher')).toBeVisible({ timeout: 20000 })
    await expect(page.locator('.office-layout[data-active-view="messages"]')).toBeVisible({ timeout: 20000 })
    await expect
      .poll(async () => page.evaluate(() => Boolean(window.__aexusWebTransportDebug?.().connected)), {
        timeout: 10000,
      })
      .toBe(true)

    const miraTok1 = await f1.token(mira1.id)
    const grp1 = await core1('chat.create', { name: 'Epoch Test Group', members: [mira1.id], ownerId: mira1.id })
    for (let i = 1; i <= 14; i++) {
      const r = await f1.request(miraTok1, 'chat.post', {
        id: grp1.id,
        text: `Epoch event checkpoint #${i}`,
        clientMessageId: `epoch-m-${i}`,
      })
      assert.ok(r.ok, `chat.post #${i}: ${r.error}`)
    }
    await expect
      .poll(async () => (await page.evaluate(() => window.__aexusWebTransportDebug?.().lastEventSeq ?? 0)), {
        timeout: 10000,
      })
      .toBeGreaterThanOrEqual(14)

    const seqBeforeRestart = await page.evaluate(() => window.__aexusWebTransportDebug().lastEventSeq)
    assert.ok(seqBeforeRestart >= 14, `Expected seqBeforeRestart >= 14, got ${seqBeforeRestart}`)

    await f1.close()
    f1 = null
    f2 = await fixtureCore({
      AEXUS_BOT_WEB: '1',
      AEXUS_BOT_WEB_HOST: '127.0.0.1',
      AEXUS_BOT_WEB_PORT: String(backendPort2),
    })
    f2Temp = f2.temp
    const core2 = async (cmd, args = {}) => {
      const r = await f2.request(null, cmd, args)
      assert.ok(r.ok, `${cmd}: ${r.error}`)
      return r.data
    }
    await core2('settings.set', { language: 'en' })
    const token2 = fs.readFileSync(path.join(f2.env.AEXUS_BOT_HOME, 'control.token'), 'utf8').trim()

    const upgradesBeforeRestart = proxy.wsUpgradeUrls.length
    await proxy.switchToRestartedBackend(backendPort2, token2)
    await page.evaluate(() => window.dispatchEvent(new Event('online')))

    await expect
      .poll(
        async () =>
          page.evaluate(() => {
            const st = window.__aexusWebTransportDebug?.()
            return Boolean(st?.connected) && st.lastEventSeq < 10
          }),
        { timeout: 15000 },
      )
      .toBe(true)

    const seqAfterEpochReset = await page.evaluate(() => window.__aexusWebTransportDebug().lastEventSeq)
    assert.ok(
      seqAfterEpochReset < seqBeforeRestart && seqAfterEpochReset <= 5,
      `Expected lastEventSeq to reset from ${seqBeforeRestart} to new server epoch (<= 5), got ${seqAfterEpochReset}`,
    )
    assert.ok(
      proxy.wsUpgradeUrls.slice(upgradesBeforeRestart).some((u) => u.includes(`since=${seqBeforeRestart}`)),
      `Expected first post-restart WS reconnect to have sent old since=${seqBeforeRestart}`,
    )

    for (let i = 0; i < 3; i++) {
      await core2('settings.set', { shellTheme: i % 2 === 0 ? 'dark' : 'light' })
      await new Promise((r) => setTimeout(r, 25))
    }
    await expect
      .poll(async () => page.evaluate(() => window.__aexusWebTransportDebug().lastEventSeq), { timeout: 10000 })
      .toBeGreaterThanOrEqual(3)
    const newEpochCursor = await page.evaluate(() => window.__aexusWebTransportDebug().lastEventSeq)
    assert.ok(newEpochCursor < seqBeforeRestart, `Expected newEpochCursor (${newEpochCursor}) < old (${seqBeforeRestart})`)

    const upgradesBeforeBlip = proxy.wsUpgradeUrls.length
    proxy.dropActiveWebSockets()
    await expect
      .poll(async () => page.evaluate(() => window.__aexusWebTransportDebug().connected), { timeout: 5000 })
      .toBe(false)

    await core2('settings.set', { pageZoom: 1.25 })
    await page.evaluate(() => window.dispatchEvent(new Event('online')))

    await expect
      .poll(async () => page.evaluate(() => window.__aexusWebTransportDebug().connected), { timeout: 10000 })
      .toBe(true)
    await expect
      .poll(async () => page.evaluate(() => document.documentElement.style.getPropertyValue('--page-zoom')), {
        timeout: 10000,
      })
      .toBe('1.25')

    const blipUpgradeUrls = proxy.wsUpgradeUrls.slice(upgradesBeforeBlip)
    assert.ok(
      blipUpgradeUrls.some((u) => u.includes(`since=${newEpochCursor}`)),
      `Expected post-epoch-reset reconnect to send ?since=${newEpochCursor}, got ${JSON.stringify(blipUpgradeUrls)}`,
    )

    await page.evaluate(() => window.dispatchEvent(new Event('aexus:web-logout')))
    await expect(page.locator('.web-login input')).toBeVisible({ timeout: 10000 })
    const seqAfterLogout = await page.evaluate(() => window.__aexusWebTransportDebug().lastEventSeq)
    assert.equal(seqAfterLogout, 0, 'logoutWeb() must reset lastEventSeq to 0')

    const upgradesBeforeRelogin = proxy.wsUpgradeUrls.length
    await page.locator('.web-login input').fill(token2)
    await page.getByRole('button', { name: 'Enter workspace', exact: true }).click()
    await expect(page.locator('.company-header')).toBeVisible({ timeout: 15000 })
    await expect(page.locator('.company-launcher')).toBeVisible({ timeout: 20000 })
    await expect(page.locator('.office-layout[data-active-view="messages"]')).toBeVisible({ timeout: 20000 })
    await expect
      .poll(async () => page.evaluate(() => Boolean(window.__aexusWebTransportDebug?.().connected)), {
        timeout: 10000,
      })
      .toBe(true)
    const reloginUpgrades = proxy.wsUpgradeUrls.slice(upgradesBeforeRelogin)
    assert.ok(
      reloginUpgrades.length >= 1 && !reloginUpgrades[0].includes('since='),
      `Expected fresh login WS upgrade to omit stale since=, got ${JSON.stringify(reloginUpgrades)}`,
    )

    assert.deepEqual(pageErrors, [])
    pass(
      `R2-WEB-01 (--web E2E): Core server restart reset lastEventSeq ${seqBeforeRestart} -> ${seqAfterEpochReset}, subsequent reconnect used ?since=${newEpochCursor}, and logout reset cursor to 0`,
    )
  } finally {
    await browser?.close()
    await proxy?.close()
    await f1?.close()
    await f2?.close()
    if (f1Temp) fs.rmSync(f1Temp, { recursive: true, force: true })
    if (f2Temp) fs.rmSync(f2Temp, { recursive: true, force: true })
  }
}

async function runDesktopHiddenWindowE2E() {
  let f, app
  const pageErrors = []
  try {
    f = await fixtureCore({})
    const core = async (cmd, args = {}) => {
      const r = await f.request(null, cmd, args)
      assert.ok(r.ok, `${cmd}: ${r.error}`)
      return r.data
    }
    await core('settings.set', { language: 'en' })
    const mira = await f.create('Mira', 'Desktop Shell')
    const rowan = await f.create('Rowan', 'Desktop Shell')
    await f.stop()

    const env = { ...f.env, AEXUS_BOT_HIDDEN: '1', AEXUS_BOT_WIDTH: '1320', AEXUS_BOT_HEIGHT: '880' }
    delete env.AEXUS_BOT_HEADLESS
    delete env.ELECTRON_RUN_AS_NODE
    const application = process.env.AEXUS_BOT_TEST_APP
    app = await electron.launch({
      executablePath: application ? desktopExecutable(application) : require('electron'),
      args: application ? [] : [root],
      env,
    })
    const page = await app.firstWindow()
    page.setDefaultTimeout(20000)
    page.on('pageerror', (err) => pageErrors.push(err.message))
    await expect(page.locator('.company-header')).toBeVisible({ timeout: 20000 })
    await expect(page.locator('.company-launcher')).toBeVisible({ timeout: 20000 })
    await expect(page.locator('.office-layout[data-active-view="messages"]')).toBeVisible({ timeout: 20000 })

    const windows = await app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows().map((w) => ({ visible: w.isVisible(), focused: w.isFocused() })),
    )
    assert.ok(
      windows.length > 0 && windows.every((w) => !w.visible && !w.focused),
      `Desktop windows must remain strictly hidden and unfocused: ${JSON.stringify(windows)}`,
    )

    await page.evaluate(() => window.agents.call('settings.set', { shellTheme: 'dark', pageZoom: 1.1 }))
    await expect
      .poll(async () => page.evaluate(() => document.documentElement.dataset.shellTheme), { timeout: 10000 })
      .toBe('dark')
    await expect
      .poll(async () => page.evaluate(() => document.documentElement.style.getPropertyValue('--page-zoom')), {
        timeout: 10000,
      })
      .toBe('1.1')

    await page.evaluate(({ id }) => window.agents.call('view.open', { kind: 'messages', employee: id }), {
      id: mira.id,
    })
    await page.evaluate(
      ({ id }) => window.agents.call('card.update', { id, patch: { profession: 'Principal Architect' } }),
      { id: rowan.id },
    )

    const postCheckWindows = await app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows().map((w) => ({ visible: w.isVisible(), focused: w.isFocused() })),
    )
    assert.ok(postCheckWindows.every((w) => !w.visible && !w.focused))
    assert.deepEqual(pageErrors, [])
    pass('R2-BLT-01 (desktop hidden-window E2E): Decomposed App shell renders and syncs deltas cleanly with 0 visible/focused windows')
  } finally {
    await forceCloseElectron(app, 10_000).catch(() => {})
    await f?.close()
    if (f?.temp) fs.rmSync(f.temp, { recursive: true, force: true })
  }
}

verifyStaticSourceContracts()
await runUnitAndReactIsolationHarness()
if (web) {
  await runWebEpochResetE2E()
} else {
  await runDesktopHiddenWindowE2E()
}
console.log(`ALL ${checks.length} SEAT-24 CHECKS PASSED (${mode})`)
