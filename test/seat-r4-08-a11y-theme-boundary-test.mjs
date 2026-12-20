// Round 4 Seat 08 Regression Suite (`R4-UI-03`, `R4-UI-06`, `R4-UI-07`):
// 1. Static & Architectural Audit:
//    - `ErrorBoundary.tsx` exists, exports `ErrorBoundary`, and `AexusBotRoot.tsx` wraps `<App />` inside
//      `ErrorBoundary` while preserving `WebGate`, `CollaborationProvider`, and `.aexus-bot-root` (`main.tsx` renders `<AexusBotRoot>`).
//    - `channels.css` / `channel-posts.css` do not hide `.x-tweet-actions` / `.bot-channel-card-actions` with `visibility: hidden`.
//    - `HomeView.tsx` & `HomeWorkspaceRail.tsx` derive `isDarkTheme` from `preferences.shellTheme` without stale per-view
//      `viewAppearance.messages.theme === 'midnight'` dark override and without calling `useStoreSnapshot`.
//    - `architecture-boundaries-test.mjs` (`cycles: []`) and `language-coverage-test.mjs` pass cleanly.
// 2. Headless Chromium Behavioral Verification:
//    - `ErrorBoundary` catches a thrown child render error, displays a bilingual-capable `role="alert"` fallback
//      with error summary + Try again / Reload actions, and recovers cleanly on reset.
//    - Unhovered plain-text `BotMessageRow` (`BotChannelMessageCard`) exposes `.bot-channel-card-actions` buttons
//      to keyboard `Tab` (`visibility: visible`) and activates `Copy text` on `Enter`.
//    - `HomeView` + `HomeWorkspaceRail` theme toggle tracks `shellTheme` (`'light'` vs `'dark'`), ignoring stale
//      per-view `viewAppearance.messages.theme === 'midnight'`, and `useHomeNavigationHistory` shortcuts work cleanly.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { build } from 'esbuild'
import { chromium, expect } from '@playwright/test'

const root = path.resolve(import.meta.dirname, '..')
const renderer = path.join(root, 'src/renderer/src')

const checks = []
function pass(label) {
  checks.push(label)
  console.log(`PASS [seat-r4-08] ${label}`)
}

function verifyStaticContracts() {
  const boundaryPath = path.join(renderer, 'components/ErrorBoundary.tsx')
  assert.ok(fs.existsSync(boundaryPath), 'ErrorBoundary.tsx must exist')
  const boundarySrc = fs.readFileSync(boundaryPath, 'utf8')
  const boundaryLoc = boundarySrc.split('\n').length
  assert.ok(boundaryLoc <= 600, `ErrorBoundary.tsx must stay <= 600 LOC (got ${boundaryLoc})`)
  assert.match(boundarySrc, /export class ErrorBoundary\b/)
  assert.match(boundarySrc, /getDerivedStateFromError/)
  assert.match(boundarySrc, /componentDidCatch/)
  assert.match(boundarySrc, /role="alert"/)

  const mainSrc = fs.readFileSync(path.join(renderer, 'main.tsx'), 'utf8')
  assert.match(mainSrc, /import\s*\{[^}]*\bAexusBotRoot\b[^}]*\}\s*from\s*['"]\.\/runtime\/AexusBotRoot['"]/)
  assert.match(mainSrc, /<AexusBotRoot\b/, 'main.tsx must render <AexusBotRoot>')

  const rootSrc = fs.readFileSync(path.join(renderer, 'runtime/AexusBotRoot.tsx'), 'utf8')
  assert.match(rootSrc, /\bErrorBoundary\b/, 'AexusBotRoot.tsx must import and render ErrorBoundary')
  assert.match(rootSrc, /\bCollaborationProvider\b/, 'AexusBotRoot.tsx must preserve CollaborationProvider')
  assert.match(rootSrc, /\bWebGate\b/, 'AexusBotRoot.tsx must preserve WebGate')
  assert.match(rootSrc, /className="aexus-bot-root"/, 'AexusBotRoot.tsx must render .aexus-bot-root')
  assert.match(
    rootSrc,
    /<ErrorBoundary[\s\S]*?>\s*<App\s*\/>\s*<\/ErrorBoundary>/,
    'AexusBotRoot.tsx must wrap <App /> inside <ErrorBoundary>',
  )

  const channelsCss = fs.readFileSync(path.join(renderer, 'styles/channels.css'), 'utf8')
  const tweetActionsMatch = channelsCss.match(/\.x-tweet-actions\s*\{([^}]*)\}/)
  assert.ok(tweetActionsMatch, 'Expected .x-tweet-actions rule in channels.css')
  assert.doesNotMatch(
    tweetActionsMatch[1],
    /visibility\s*:\s*hidden/,
    '.x-tweet-actions must not hide action buttons from keyboard focus with visibility: hidden',
  )

  const homeViewSrc = fs.readFileSync(path.join(renderer, 'components/HomeView.tsx'), 'utf8')
  const railSrc = fs.readFileSync(path.join(renderer, 'components/home/HomeWorkspaceRail.tsx'), 'utf8')
  assert.doesNotMatch(homeViewSrc, /\buseStoreSnapshot\b/, 'HomeView.tsx must not call useStoreSnapshot')
  assert.doesNotMatch(railSrc, /\buseStoreSnapshot\b/, 'HomeWorkspaceRail.tsx must not call useStoreSnapshot')
  assert.doesNotMatch(homeViewSrc, /\bprefDark\b/, 'HomeView.tsx must not retain stale prefDark override')
  assert.ok(railSrc.includes('className="company-header"'), 'HomeWorkspaceRail.tsx must preserve .company-header')

  const archOut = execFileSync(process.execPath, [path.join(root, 'test/architecture-boundaries-test.mjs')], {
    cwd: root,
    encoding: 'utf8',
  })
  const archJson = JSON.parse(archOut)
  assert.deepEqual(archJson.after?.cycles, [], `Expected 0 architecture cycles, got ${JSON.stringify(archJson.after?.cycles)}`)

  const langOut = execFileSync(process.execPath, [path.join(root, 'test/language-coverage-test.mjs')], {
    cwd: root,
    encoding: 'utf8',
  })
  assert.match(langOut, /^PASS interface copy:/m)

  pass('Static contracts, AexusBotRoot ErrorBoundary wrapping, zero cycles, and i18n coverage verified')
}

async function runHeadlessChromiumVerification() {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'aexus-seat-r4-08-'))
  let browser
  try {
    const styles = [...fs.readFileSync(path.join(renderer, 'main.tsx'), 'utf8').matchAll(/import\s+(['"])([^'"]+\.css)\1/g)]
      .map(([, , file]) => 'import ' + JSON.stringify(file.startsWith('.') ? path.resolve(renderer, file) : file))
      .join('\n')

    const harnessSource = `
      import React, { useState } from 'react'
      import { createRoot } from 'react-dom/client'
      import { DEFAULT_PREFERENCES } from '../../shared/preferences'
      import { AppPreferencesSync } from './app/AppPreferencesSync'
      import { CollaborationProvider } from './components/ChatQuestions'
      import { ErrorBoundary } from './components/ErrorBoundary'
      import { HomeView } from './components/HomeView'
      import { BotMessageRow } from './components/bots/BotMessageRow'
      import { GroupMessageRow } from './components/group/GroupMessageRow'
      import { MessengerProvider } from './components/useMessenger'
      import { setInterfaceLanguage } from './i18n'
      import { syncAppStore } from './state/appStore'
      import './styles/channels.css'
      import './styles/channel-posts.css'
      import './styles/group-message-layout.css'
      ${styles}

      setInterfaceLanguage('en')

      const SAMPLE_EMP = {
        id: 'emp-r4-08',
        title: 'ChatGPT Publisher',
        role: 'Analyst',
        engine: 'codex',
        avatar: 'robot',
        color: 'ocean',
        cwd: '/tmp/emp-r4-08',
        createdAt: 1700000000000,
      }

      const basePreferences = {
        ...DEFAULT_PREFERENCES,
        language: 'en',
        theme: 'white',
        shellTheme: 'light',
        viewAppearance: {
          chats: { theme: 'black', themeColor: '#526dc3' },
          library: { theme: 'space', themeColor: '#526dc3' },
          messages: { theme: 'midnight', themeColor: '#526dc3' },
          news: { theme: 'sage', themeColor: '#526dc3' },
        },
      }

      syncAppStore({
        revision: 1,
        sessions: [SAMPLE_EMP],
        preferences: basePreferences,
      })

      window.__updateShellTheme = (shellTheme) => {
        syncAppStore({
          revision: Date.now(),
          sessions: [SAMPLE_EMP],
          preferences: {
            ...basePreferences,
            shellTheme,
            theme: shellTheme === 'dark' ? 'black' : 'white',
          },
        })
      }

      window.__setLang = (lang) => setInterfaceLanguage(lang)
      window.__reloadCount = 0
      window.__resetCount = 0
      window.__actCalls = []

      function CrashableChild({ shouldThrow }) {
        if (shouldThrow) {
          throw new Error('Synthetic view render crash R4-UI-07')
        }
        return <div data-recovered-child="true">Healthy child surface</div>
      }

      function BoundarySection() {
        const [shouldThrow, setShouldThrow] = useState(false)
        window.__triggerRenderCrash = () => setShouldThrow(true)
        return (
          <section id="boundary-section">
            <ErrorBoundary
              onReset={() => {
                window.__resetCount += 1
                setShouldThrow(false)
              }}
              onReload={() => {
                window.__reloadCount += 1
              }}
            >
              <CrashableChild shouldThrow={shouldThrow} />
            </ErrorBoundary>
          </section>
        )
      }

      const SAMPLE_GROUP = {
        id: 'grp-r4-08',
        name: 'A11y Dispatch',
        kind: 'channel',
        ownerId: SAMPLE_EMP.id,
        memberIds: [SAMPLE_EMP.id],
        members: [{ id: SAMPLE_EMP.id, title: SAMPLE_EMP.title, conversationRole: 'owner' }],
        unread: false,
        readSequence: 1,
        revision: 1,
        createdAt: 1700000000000,
        updatedAt: 1700000005000,
      }

      const PLAIN_MSG = {
        id: 'msg-plain-1',
        kind: 'message',
        sequence: 1,
        createdAt: 1700000005000,
        author: { kind: 'agent', employeeId: SAMPLE_EMP.id },
        authorName: SAMPLE_EMP.title,
        text: 'Plain text reply with zero inline links or buttons inside the body.',
        mentions: [],
        attachments: [],
      }

      function MessageRowA11ySection() {
        return (
          <section id="bot-row-a11y-section" style={{ padding: '16px' }}>
            <button id="tab-start" type="button">Before message card</button>
            <BotMessageRow
              message={PLAIN_MSG}
              group={SAMPLE_GROUP}
              conversation={'group:' + SAMPLE_GROUP.id}
              onFilterAuthor={() => {}}
              onPrivate={() => {}}
              onWithdraw={() => {}}
            />
            <div style={{ marginTop: 12 }}>
              <GroupMessageRow
                message={PLAIN_MSG}
                group={{ ...SAMPLE_GROUP, kind: 'group' }}
                conversation={'group:' + SAMPLE_GROUP.id}
                botMode={false}
                bot={undefined}
                isBotReplyFlag={false}
                hidden={false}
                selecting={false}
                selected={false}
                isNewest={true}
                showDate={false}
                isFirstUnread={false}
                hasEarlierUnread={false}
                older={false}
                names={{ [SAMPLE_EMP.id]: SAMPLE_EMP.title }}
                canEdit={false}
                canReply={true}
                onLoadOlder={() => {}}
                onUnhide={() => {}}
                onToggleSelection={() => {}}
                onNavigateReply={() => {}}
                onJumpReply={() => {}}
                onOpenThread={() => {}}
                onWithdraw={() => {}}
                onChooseReply={() => {}}
                onStartEdit={() => {}}
                onPrivate={() => {}}
                deliveryMembers={[]}
                memberName={(id) => id}
                onRetryDeliveries={async () => {}}
                onReassignDelivery={async () => {}}
              />
            </div>
          </section>
        )
      }

      function HeaderThemeSection() {
        const [view, setView] = useState({ kind: 'messages', revision: 1 })
        window.__setView = setView
        const act = async (cmd, args) => {
          window.__actCalls.push({ cmd, args })
          return {}
        }
        return (
          <section id="home-header-section" style={{ height: 180, position: 'relative', overflow: 'hidden', flex: 'none' }}>
            <AppPreferencesSync presentation="messages" act={act} />
            <HomeView view={view} act={act} groups={[SAMPLE_GROUP]} channels={[]}>
              <div data-testid="home-stage-probe">Workspace body</div>
            </HomeView>
          </section>
        )
      }

      function Harness() {
        return (
          <div className="aexus-bot-root" data-host-mode="standalone" style={{ minHeight: '100%', height: 'auto', overflow: 'visible' }}>
            <CollaborationProvider>
              <MessengerProvider enabled={false}>
                <div style={{ display: 'flex', flexDirection: 'column', gap: '24px' }}>
                  <HeaderThemeSection />
                  <MessageRowA11ySection />
                  <BoundarySection />
                </div>
              </MessengerProvider>
            </CollaborationProvider>
            <div className="aexus-bot-portal-host" />
          </div>
        )
      }

      createRoot(document.getElementById('root')).render(<Harness />)
    `

    const viteQueryPlugin = {
      name: 'vite-query-loaders',
      setup(b) {
        b.onResolve({ filter: /\?raw$/ }, (args) => ({
          path: path.resolve(args.resolveDir, args.path.replace(/\?raw$/, '')),
          namespace: 'vite-raw',
        }))
        b.onLoad({ filter: /.*/, namespace: 'vite-raw' }, (args) => ({
          contents: fs.readFileSync(args.path, 'utf8'),
          loader: 'text',
        }))
        b.onResolve({ filter: /\?(url|worker)\b/ }, (args) => ({
          path: args.path,
          namespace: 'vite-url',
        }))
        b.onLoad({ filter: /.*/, namespace: 'vite-url' }, () => ({
          contents: 'export default "about:blank";',
          loader: 'js',
        }))
      },
    }

    await build({
      stdin: { contents: harnessSource, resolveDir: renderer, loader: 'tsx' },
      bundle: true,
      outfile: path.join(temp, 'harness.js'),
      jsx: 'automatic',
      plugins: [viteQueryPlugin],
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
    await page.emulateMedia({ reducedMotion: 'reduce', colorScheme: 'light' })
    const pageErrors = []
    const consoleErrors = []
    page.on('pageerror', (err) => pageErrors.push(err.stack || err.message))
    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text())
    })

    await page.addInitScript(() => {
      window.__copiedTexts = []
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: {
          writeText: async (txt) => {
            window.__copiedTexts.push(txt)
          },
        },
      })
    })

    await page.route('https://seat-r4-08.test/', (route) =>
      route.fulfill({
        contentType: 'text/html',
        body: '<!doctype html><html data-theme="white" data-shell-theme="light"><body><div id="root"></div></body></html>',
      }),
    )
    await page.goto('https://seat-r4-08.test/')
    await page.evaluate(() => {
      window.agents = {
        mode: 'desktop',
        platform: 'macos',
        filePath: () => '',
        rendererReady: () => {},
        openExternal: async () => {},
        onUiRequest: () => () => {},
        answerUi: () => {},
        onEvent: () => () => {},
        call: async (cmd) => {
          if (cmd === 'session.inbox' || cmd === 'plugin.list' || cmd === 'host.list') return []
          return {}
        },
      }
    })

    if (fs.existsSync(path.join(temp, 'harness.css'))) {
      await page.addStyleTag({ content: fs.readFileSync(path.join(temp, 'harness.css'), 'utf8') })
    }
    await page.addScriptTag({ content: fs.readFileSync(path.join(temp, 'harness.js'), 'utf8') })
    if (pageErrors.length > 0) {
      throw new Error(`seat-r4-08 harness mount pageerror: ${pageErrors.join(' | ')}`)
    }

    try {
      await expect(page.locator('[data-recovered-child="true"]')).toBeVisible({ timeout: 3000 })
    } catch (err) {
      throw new Error(`Mount failed. pageErrors=${JSON.stringify(pageErrors)} consoleErrors=${JSON.stringify(consoleErrors)} html=${(await page.innerHTML('#root')).slice(0, 400)}`)
    }
    await expect(page.locator('.company-header')).toBeVisible()

    // -------------------------------------------------------------------------
    // 1. Verify R4-UI-07: ErrorBoundary catches thrown render error & recovers
    // -------------------------------------------------------------------------
    await page.evaluate(() => window.__triggerRenderCrash())
    const alertPanel = page.locator('#boundary-section [role="alert"][data-error-boundary="fallback"]')
    await expect(alertPanel).toBeVisible()
    await expect(alertPanel.locator('[data-error-boundary-message="true"]')).toContainText(
      'Synthetic view render crash R4-UI-07',
    )
    await expect(alertPanel.locator('[data-error-boundary-action="reset"]')).toHaveText('Try again')
    await expect(alertPanel.locator('[data-error-boundary-action="reload"]')).toHaveText('Reload')

    // Verify bilingual reactivity while in error fallback state
    await page.evaluate(() => window.__setLang('zh-CN'))
    await expect(alertPanel.locator('[data-error-boundary-action="reset"]')).toHaveText('重试')
    await expect(alertPanel.locator('[data-error-boundary-action="reload"]')).toHaveText('重新加载')
    await page.evaluate(() => window.__setLang('en'))
    await expect(alertPanel.locator('[data-error-boundary-action="reset"]')).toHaveText('Try again')

    // Verify Reload button invokes handler and Reset button recovers child cleanly
    await alertPanel.locator('[data-error-boundary-action="reload"]').click()
    assert.equal(await page.evaluate(() => window.__reloadCount), 1, 'Reload button must invoke reload handler')

    await alertPanel.locator('[data-error-boundary-action="reset"]').click()
    await expect(alertPanel).toHaveCount(0)
    try {
      await expect(page.locator('[data-recovered-child="true"]')).toBeVisible({ timeout: 3000 })
    } catch (err) {
      throw new Error(`Mount failed. pageErrors=${JSON.stringify(pageErrors)} consoleErrors=${JSON.stringify(consoleErrors)} html=${(await page.innerHTML('#root')).slice(0, 400)}`)
    }
    assert.equal(await page.evaluate(() => window.__resetCount), 1, 'Try again button must reset ErrorBoundary')
    pass('R4-UI-07: ErrorBoundary catches thrown child render error, renders bilingual role="alert" fallback, and recovers on reset')

    // -------------------------------------------------------------------------
    // 2. Verify R4-UI-03: BotMessageRow keyboard Tab reachability on unhovered card
    // -------------------------------------------------------------------------
    await page.mouse.move(5, 5)
    const restingStyles = await page.evaluate(() => {
      const actions = document.querySelector('#bot-row-a11y-section .bot-channel-card-actions')
      const style = actions ? getComputedStyle(actions) : null
      return style ? { visibility: style.visibility, display: style.display } : null
    })
    assert.equal(restingStyles?.visibility, 'visible', 'Resting .bot-channel-card-actions must keep visibility: visible')

    await page.locator('#tab-start').focus()
    await page.keyboard.press('Tab')
    const firstTabFocus = await page.evaluate(() => {
      const active = document.activeElement
      return {
        isAuthorBtn: Boolean(active?.classList.contains('channel-author')),
        tagName: active?.tagName,
      }
    })
    assert.equal(firstTabFocus.isAuthorBtn, true, 'First Tab must focus .channel-author header button')
    assert.equal(firstTabFocus.tagName, 'BUTTON')

    let reachedCopyAction = false
    for (let i = 0; i < 6; i += 1) {
      await page.keyboard.press('Tab')
      const isCopy = await page.evaluate(
        () =>
          Boolean(document.activeElement?.closest('.bot-channel-card-actions')) &&
          document.activeElement?.getAttribute('aria-label') === 'Copy text',
      )
      if (isCopy) {
        reachedCopyAction = true
        break
      }
    }
    assert.equal(
      reachedCopyAction,
      true,
      'Keyboard Tab must reach Copy text button inside unhovered plain-text BotMessageRow',
    )

    await page.keyboard.press('Enter')
    await expect
      .poll(() => page.evaluate(() => window.__copiedTexts))
      .toEqual(['Plain text reply with zero inline links or buttons inside the body.'])
    pass('R4-UI-03: Keyboard Tab focuses author & action toolbar buttons in unhovered plain-text BotMessageRow and activates Copy via Enter')

    // -------------------------------------------------------------------------
    // 3. Verify R4-UI-06: HomeWorkspaceRail theme ignores stale per-view dark theme on light shell
    // -------------------------------------------------------------------------
    const initialThemeState = await page.evaluate(() => {
      const toggle = document.querySelector('.company-header [data-theme-toggle="true"]')
      return {
        rootTheme: document.documentElement.dataset.theme,
        rootShellTheme: document.documentElement.dataset.shellTheme,
        headerToggleTheme: toggle?.getAttribute('data-current-theme') ?? null,
      }
    })
    assert.deepEqual(
      initialThemeState,
      { rootTheme: 'white', rootShellTheme: 'light', headerToggleTheme: 'light' },
      'HomeWorkspaceRail theme must be "light" when shellTheme === "light" even if viewAppearance.messages.theme === "midnight"',
    )

    // Switch shellTheme -> dark: header toggle must become 'dark'
    await page.evaluate(() => window.__updateShellTheme('dark'))
    await expect
      .poll(() => page.evaluate(() => document.querySelector('.company-header [data-theme-toggle="true"]')?.getAttribute('data-current-theme')))
      .toBe('dark')

    // Switch shellTheme -> light (with viewAppearance.messages.theme still 'midnight'): header toggle must return to 'light'
    await page.evaluate(() => window.__updateShellTheme('light'))
    await expect
      .poll(() => page.evaluate(() => document.querySelector('.company-header [data-theme-toggle="true"]')?.getAttribute('data-current-theme')))
      .toBe('light')

    // Verify useHomeNavigationHistory Cmd/Ctrl+, shortcut dispatches view.open { kind: 'settings' }
    await page.locator('#tab-start').blur()
    await page.keyboard.press(process.platform === 'darwin' ? 'Meta+,' : 'Control+,')
    const actCalls = await page.evaluate(() => window.__actCalls)
    assert.ok(
      actCalls.some((c) => c.cmd === 'view.open' && c.args?.kind === 'settings'),
      'useHomeNavigationHistory Cmd/Ctrl+, shortcut must dispatch view.open { kind: "settings" }',
    )
    pass('R4-UI-06: HomeWorkspaceRail theme tracks resolved shellTheme without stale per-view dark override and preserves shortcuts')

    assert.deepEqual(pageErrors, [], `Expected 0 uncaught page errors, got ${JSON.stringify(pageErrors)}`)
  } finally {
    await browser?.close()
    fs.rmSync(temp, { recursive: true, force: true })
  }
}

verifyStaticContracts()
await runHeadlessChromiumVerification()
console.log(`ALL SEAT-R4-08 CHECKS PASSED (${checks.length} checks)`)
