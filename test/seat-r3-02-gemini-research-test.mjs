import assert from 'node:assert/strict'
import fsSync from 'node:fs'
import fs from 'node:fs/promises'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import vm from 'node:vm'
import { build as esbuild } from 'esbuild'

const require = createRequire(import.meta.url)
const root = path.resolve(import.meta.dirname, '..')
const tmpRoot = fsSync.realpathSync(
  fsSync.mkdtempSync(path.join(os.tmpdir(), 'aexus-seat-r3-02-test-')),
)

const isolatedHome = path.join(tmpRoot, 'home')
fsSync.mkdirSync(isolatedHome, { recursive: true })
process.env.AEXUS_BOT_HOME = isolatedHome
process.env.AEXUS_BOT_HEADLESS = '1'
process.env.AEXUS_BOT_DISABLE_LOCAL_APP_CREDS = '1'

try {
  fsSync.symlinkSync(path.join(root, 'node_modules'), path.join(tmpRoot, 'node_modules'), 'dir')

  const entryFile = path.join(tmpRoot, 'seat-r3-02-entry.ts')
  const bundleFile = path.join(tmpRoot, 'seat-r3-02-bundle.cjs')
  await fs.writeFile(
    entryFile,
    `
export * as jsEvalMod from ${JSON.stringify(path.join(root, 'src/main/chats/native/js-eval.ts'))}
export * as geminiProtocolMod from ${JSON.stringify(path.join(root, 'src/main/chats/native/gemini-protocol.ts'))}
export * as geminiResearchMod from ${JSON.stringify(path.join(root, 'src/main/chats/native/gemini-research.ts'))}
export * as geminiDriverMod from ${JSON.stringify(path.join(root, 'src/main/chats/native/gemini-driver.ts'))}
`,
    'utf8',
  )

  await esbuild({
    entryPoints: [entryFile],
    outfile: bundleFile,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    packages: 'external',
    define: { __AGENTS_PROJECT_ROOT__: JSON.stringify(root) },
    logLevel: 'silent',
  })

  const {
    jsEvalMod,
    geminiProtocolMod,
    geminiResearchMod,
    geminiDriverMod,
  } = require(bundleFile)

  const { assertSafeEvalScript } = jsEvalMod
  const { GEMINI_STOP_BUTTON_SELECTORS, createGeminiStreamGenerateParser } = geminiProtocolMod
  const { runGeminiConfirmResearch } = geminiResearchMod
  const { GeminiNativeDriver } = geminiDriverMod

  assert.equal(
    geminiDriverMod.createGeminiStreamGenerateParser,
    createGeminiStreamGenerateParser,
    'gemini-driver.ts must preserve re-exported createGeminiStreamGenerateParser',
  )

  const assertValidViewScript = (script, label) => {
    assert.equal(typeof script, 'string', `${label}: script must be a string`)
    assert.equal(script.includes('\u2028'), false, `${label}: must not contain raw U+2028`)
    assert.equal(script.includes('\u2029'), false, `${label}: must not contain raw U+2029`)
    assert.equal(script.toLowerCase().includes('</script'), false, `${label}: must not contain </script`)
    new vm.Script(script)
    assertSafeEvalScript(script)
  }

  const realSetTimeout = globalThis.setTimeout
  const withFastPollTimers = async (fn) => {
    globalThis.setTimeout = ((cb, ms, ...args) =>
      realSetTimeout(cb, ms === 300 || ms === 400 ? 8 : ms, ...args))
    try {
      return await fn()
    } finally {
      globalThis.setTimeout = realSetTimeout
    }
  }

  // ===========================================================================
  // Test 1: R3-BLD-01 stopFn without driverState.onStop + AbortSignal path
  // ===========================================================================
  await withFastPollTimers(async () => {
    let activeStreams = 0
    let recordedMetrics = null
    const activeStops = new Map()
    const capturedScripts = []
    let stopClicked = false
    let notifyPollingStarted = null
    const pollingStarted = new Promise((resolve) => {
      notifyPollingStarted = resolve
    })

    const mockHost = {
      isAvailable: () => true,
      ensureView: async (_vk, _pid, url) => ({ url, title: 'Gemini' }),
      executeInView: async (_vk, script) => {
        if (script === 'location.href') {
          return 'https://gemini.google.com/app/r302stopconv'
        }
        capturedScripts.push(script)
        assertValidViewScript(script, 'Test 1 executeInView')

        if (script.includes('deep-research-confirmation-widget') && script.includes('btn.click()')) {
          return {
            confirmed: true,
            beforeCount: 1,
            initialPlanText: 'Research plan outline',
            hadPanel: false,
          }
        }
        if (script.includes(JSON.stringify(GEMINI_STOP_BUTTON_SELECTORS))) {
          vm.runInNewContext(script, {
            document: {
              querySelector: (sel) => {
                assert.equal(sel, GEMINI_STOP_BUTTON_SELECTORS)
                return {
                  click: () => {
                    stopClicked = true
                  },
                }
              },
            },
          })
          return undefined
        }
        notifyPollingStarted()
        return {
          count: 1,
          hasPanel: false,
          processing: true,
          stepText: 'Searching academic papers...',
          text: 'Research plan outline',
          generating: true,
          url: 'https://gemini.google.com/app/r302stopconv',
          citations: [],
        }
      },
    }

    const pending = runGeminiConfirmResearch({
      host: mockHost,
      viewKey: 'gemini:char_r3_stop',
      opts: {
        characterId: 'char_r3_stop',
        sessionUrl: 'https://gemini.google.com/app/r302stopconv',
        signal: new AbortController().signal,
      },
      callbacks: {
        onStatus: () => {},
        onChunk: () => {},
      },
      driverState: {
        incrementActiveStreams: () => {
          activeStreams += 1
        },
        decrementActiveStreams: () => {
          activeStreams -= 1
        },
        activeStops,
        onMetrics: (m) => {
          recordedMetrics = m
        },
        // Intentionally omit onStop to exercise gemini-research.ts fallback stopFn!
      },
    })

    await pollingStarted
    assert.equal(activeStreams, 1)
    const stopFn = activeStops.get('char_r3_stop')
    assert.equal(typeof stopFn, 'function', 'activeStops must register stopFn for characterId')

    // Invoke stopFn directly — previously threw ReferenceError: buildViewIife is not defined
    await stopFn()
    const stopResult = await pending

    assert.equal(stopClicked, true, 'Fallback stopFn must execute buildViewIife and click stop button')
    assert.equal(stopResult.confirmed, false)
    assert.equal(stopResult.aborted, true)
    assert.equal(activeStreams, 0)
    assert.equal(activeStops.has('char_r3_stop'), false)
    assert.equal(recordedMetrics?.errorCode, 'ABORTED')
    assert.ok(
      capturedScripts.some((s) => s.includes(JSON.stringify(GEMINI_STOP_BUTTON_SELECTORS))),
      'Stop script must serialize GEMINI_STOP_BUTTON_SELECTORS via buildViewIife',
    )

    // 1b. External opts.signal abort path
    const ac = new AbortController()
    let enteredSignalLoop = null
    const signalLoopReady = new Promise((resolve) => {
      enteredSignalLoop = resolve
    })
    const signalPending = runGeminiConfirmResearch({
      host: {
        ...mockHost,
        executeInView: async (_vk, script) => {
          if (script === 'location.href') return 'https://gemini.google.com/app/r302sigconv'
          assertValidViewScript(script, 'Test 1b executeInView')
          if (script.includes('deep-research-confirmation-widget')) {
            return { confirmed: true, beforeCount: 1, initialPlanText: 'Plan', hadPanel: false }
          }
          enteredSignalLoop()
          return {
            count: 1,
            hasPanel: false,
            processing: true,
            stepText: 'Reading sources...',
            text: 'Plan',
            generating: true,
            url: 'https://gemini.google.com/app/r302sigconv',
            citations: [],
          }
        },
      },
      viewKey: 'gemini:char_r3_sig',
      opts: {
        characterId: 'char_r3_sig',
        sessionUrl: 'https://gemini.google.com/app/r302sigconv',
        signal: ac.signal,
      },
      callbacks: { onStatus: () => {}, onChunk: () => {} },
      driverState: {
        incrementActiveStreams: () => {
          activeStreams += 1
        },
        decrementActiveStreams: () => {
          activeStreams -= 1
        },
        activeStops,
        onMetrics: () => {},
      },
    })
    await signalLoopReady
    ac.abort()
    const sigRes = await signalPending
    assert.equal(sigRes.confirmed, false)
    assert.equal(sigRes.aborted, true)
    assert.equal(activeStreams, 0)

    console.log('PASS 1: R3-BLD-01 stopFn (without driverState.onStop) and AbortSignal abort cleanly via buildViewIife without ReferenceError')
  })

  // ===========================================================================
  // Test 2: runGeminiConfirmResearch Happy-Path & buildViewIife Script Hygiene
  // ===========================================================================
  await withFastPollTimers(async () => {
    const executedScripts = []
    const statuses = []
    const chunks = []
    const citationBatches = []
    let pollIdx = 0

    const pollSnapshots = [
      {
        count: 1,
        hasPanel: true,
        processing: true,
        stepText: 'Analyzing 14 sources...',
        text: '# Deep Research Report\n\nSection 1: Background.',
        generating: true,
        url: 'https://gemini.google.com/app/conv_happy_r302',
        citations: [{ title: 'Benchmark Paper', url: 'https://arxiv.org/abs/2501.00001' }],
      },
      {
        count: 2,
        hasPanel: true,
        processing: false,
        stepText: '',
        text: '# Deep Research Report\n\nSection 1: Background.\n\nSection 2: Synthesis.',
        generating: false,
        url: 'https://gemini.google.com/app/conv_happy_r302',
        citations: [
          { title: 'Benchmark Paper', url: 'https://arxiv.org/abs/2501.00001' },
          { title: 'Systems Spec', url: 'https://example.org/spec' },
        ],
      },
      ...Array.from({ length: 5 }, () => ({
        count: 2,
        hasPanel: true,
        processing: false,
        stepText: '',
        text: '# Deep Research Report\n\nSection 1: Background.\n\nSection 2: Synthesis.',
        generating: false,
        url: 'https://gemini.google.com/app/conv_happy_r302',
        citations: [
          { title: 'Benchmark Paper', url: 'https://arxiv.org/abs/2501.00001' },
          { title: 'Systems Spec', url: 'https://example.org/spec' },
        ],
      })),
    ]

    const happyRes = await runGeminiConfirmResearch({
      host: {
        isAvailable: () => true,
        ensureView: async (_vk, _pid, url) => ({ url, title: 'Gemini' }),
        executeInView: async (_vk, script) => {
          if (script === 'location.href') return 'https://gemini.google.com/app/conv_happy_r302'
          executedScripts.push(script)
          assertValidViewScript(script, 'Test 2 executeInView')

          if (script.includes('deep-research-confirmation-widget') && script.includes('btn.click()')) {
            // Also verify confirm click IIFE runs cleanly inside a simulated DOM VM
            let clickedWidgetBtn = false
            const vmClicked = vm.runInNewContext(script, {
              document: {
                querySelectorAll: (sel) => {
                  if (sel.includes('deep-research-confirmation-widget')) {
                    return [
                      {
                        innerText: 'Edit plan',
                        getAttribute: () => 'Edit plan',
                        click: () => {
                          throw new Error('Must skip Edit button')
                        },
                      },
                      {
                        innerText: 'Start research',
                        getAttribute: () => 'Start research',
                        click: () => {
                          clickedWidgetBtn = true
                        },
                      },
                    ]
                  }
                  if (sel === 'model-response') {
                    return [{ innerText: 'Initial Plan Text', querySelector: () => null }]
                  }
                  return []
                },
                querySelector: () => null,
              },
            })
            assert.equal(clickedWidgetBtn, true)
            assert.equal(vmClicked.confirmed, true)
            assert.equal(vmClicked.beforeCount, 1)
            assert.equal(vmClicked.initialPlanText, 'Initial Plan Text')
            return vmClicked
          }

          const snap = pollSnapshots[Math.min(pollIdx, pollSnapshots.length - 1)]
          pollIdx += 1
          return snap
        },
      },
      viewKey: 'gemini:char_happy',
      opts: {
        characterId: 'char_happy',
        sessionUrl: 'https://gemini.google.com/app/conv_happy_r302',
        signal: new AbortController().signal,
      },
      callbacks: {
        onStatus: (st) => statuses.push(st),
        onChunk: (delta, full) => chunks.push({ delta, full }),
        onCitations: (cites) => citationBatches.push(cites),
      },
      driverState: {
        incrementActiveStreams: () => {},
        decrementActiveStreams: () => {},
        activeStops: new Map(),
        onMetrics: () => {},
      },
    })

    assert.equal(happyRes.confirmed, true)
    assert.equal(happyRes.result?.researchState?.stage, 'completed')
    assert.equal(happyRes.result?.researchState?.canConfirm, false)
    assert.equal(happyRes.result?.researchState?.sourcesCount, 2)
    assert.equal(happyRes.result?.remoteConversationId, 'conv_happy_r302')
    assert.equal(happyRes.result?.citations?.length, 2)
    assert.ok(happyRes.result?.fullText.includes('Section 2: Synthesis.'))
    assert.deepEqual(statuses, ['Analyzing 14 sources...'])
    assert.equal(chunks.length, 2)
    assert.ok(citationBatches.length >= 2)
    assert.ok(executedScripts.length >= 6)

    console.log('PASS 2: runGeminiConfirmResearch happy-path completes with citations, chunks, remoteConversationId, and 100% buildViewIife script hygiene')
  })

  // ===========================================================================
  // Test 3: GeminiNativeDriver buildViewIife Hardening across all view methods
  // ===========================================================================
  await withFastPollTimers(async () => {
    const driver = new GeminiNativeDriver()
    const driverScripts = []

    const driverHost = {
      isAvailable: () => true,
      getAuthStatus: async () => ({
        providerId: 'gemini',
        authenticated: true,
        state: 'ready',
        checkedAt: new Date().toISOString(),
      }),
      ensureView: async (_vk, _pid, url) => ({ url, title: 'Gemini' }),
      fetchInSession: async () => ({ ok: false, status: 404, headers: {}, bodyText: '' }),
      executeInView: async (_vk, script) => {
        if (script === 'location.href') {
          return 'https://gemini.google.com/app/conv_drv_r302'
        }
        driverScripts.push(script)
        assertValidViewScript(script, 'Test 3 GeminiNativeDriver executeInView')

        // 1) checkAuth
        if (script.includes('signedOut: Boolean(') && !script.includes('bard-mode-menu-button')) {
          const out = vm.runInNewContext(script, {
            location: { href: 'https://gemini.google.com/app' },
            document: {
              querySelector: (sel) => (sel.includes('Google Account') ? {} : null),
              querySelectorAll: () => [],
              body: { innerText: '' },
            },
          })
          return out
        }

        // 2) getMetaAndModels
        if (script.includes('bard-mode-menu-button')) {
          return {
            currentModel: 'Pro',
            models: [
              { id: 'fast', name: 'Fast', description: 'Quick', selected: false },
              { id: 'pro', name: 'Pro', description: 'Reasoning', selected: true },
            ],
            url: 'https://gemini.google.com/app',
            signedOut: false,
          }
        }

        // 3) discoverComposerOptionsInNativeView & getConnectors
        if (script.includes('[data-extension-name], [data-app-name]')) {
          return vm.runInNewContext(script, {
            document: {
              querySelectorAll: () => [
                {
                  getAttribute: (attr) => (attr === 'data-extension-name' ? 'Google Workspace' : null),
                  textContent: '',
                },
              ],
            },
          })
        }

        // 4) listConversations
        if (script.includes('a[href*="/app/"]')) {
          return await vm.runInNewContext(script, {
            document: {
              querySelectorAll: () => [
                {
                  href: 'https://gemini.google.com/app/conv_drv_r302',
                  innerText: 'Architecture Audit\nYesterday',
                  getAttribute: () => null,
                },
              ],
              querySelector: () => null,
            },
          })
        }

        // 5) readConversation
        if (script.includes('user-query, model-response') && script.includes('const toMarkdown =')) {
          return {
            title: 'Architecture Audit',
            url: 'https://gemini.google.com/app/conv_drv_r302',
            messages: [
              { role: 'user', text: 'Audit buildViewIife' },
              { role: 'assistant', text: 'All scripts verified.' },
            ],
          }
        }

        // 6) interactive action helpers & responseEvalScript
        if (script.includes('const target =') && script.includes('const extraSels =')) {
          return true
        }
        if (script.includes('confirm_research') && script.includes('generic_action')) {
          return []
        }
        if (script.includes('deep-research-confirmation-widget') && script.includes('btn.click()')) {
          return { confirmed: true, beforeCount: 0, initialPlanText: '', hadPanel: true }
        }
        if (script.includes('deep-research-immersive-panel')) {
          return {
            count: 1,
            hasPanel: true,
            processing: false,
            stepText: '',
            text: 'Confirmed research result via triggerInteractiveAction',
            generating: false,
            url: 'https://gemini.google.com/app/conv_drv_r302',
            citations: [],
          }
        }

        // triggerInteractiveAction generic_action responseEvalScript
        return {
          text: 'Generic interactive action reply',
          generating: false,
          url: 'https://gemini.google.com/app/conv_drv_r302',
        }
      },
    }

    const authRes = await driver.checkAuth(driverHost)
    assert.equal(authRes.authenticated, true)

    const meta = await driver.getMetaAndModels(driverHost, { fresh: true })
    assert.equal(meta.currentModel, 'Pro')
    assert.equal(meta.models.find((m) => m.id === 'pro')?.selected, true)
    assert.ok(meta.connectors.some((c) => c.name === 'Google Workspace'))

    const convs = await driver.listConversations(driverHost, { limit: 10, offset: 0 })
    assert.equal(convs.length, 1)
    assert.equal(convs[0].id, 'conv_drv_r302')
    assert.equal(convs[0].title, 'Architecture Audit')

    const history = await driver.readConversation(driverHost, { remoteConversationId: 'conv_drv_r302' })
    assert.equal(history.remoteConversationId, 'conv_drv_r302')
    assert.equal(history.messages.length, 2)

    const genericActionRes = await driver.triggerInteractiveAction(
      driverHost,
      {
        characterId: 'char_drv_act',
        sessionUrl: 'https://gemini.google.com/app/conv_drv_r302',
        action: { id: 'act_gen', label: 'Approve', kind: 'generic_action' },
        signal: new AbortController().signal,
      },
      { onStatus: () => {}, onChunk: () => {} },
    )
    assert.equal(genericActionRes.triggered, true)
    assert.equal(genericActionRes.result?.fullText, 'Generic interactive action reply')

    const confirmActionRes = await driver.triggerInteractiveAction(
      driverHost,
      {
        characterId: 'char_drv_res',
        sessionUrl: 'https://gemini.google.com/app/conv_drv_r302',
        action: { id: 'act_res', label: 'Start research', kind: 'confirm_research' },
        signal: new AbortController().signal,
      },
      { onStatus: () => {}, onChunk: () => {} },
    )
    assert.equal(confirmActionRes.triggered, true)
    assert.equal(confirmActionRes.result?.researchState?.stage, 'completed')

    await driver.stop(driverHost, { characterId: 'char_idle_stop' })

    // Static source audit: ensure zero raw `(() =>` or `(async () =>` template IIFEs remain in Seat 02 files
    for (const relPath of [
      'src/main/chats/native/gemini-research.ts',
      'src/main/chats/native/gemini-driver.ts',
    ]) {
      const src = await fs.readFile(path.join(root, relPath), 'utf8')
      assert.ok(src.includes("from './js-eval'"), `${relPath} must import buildViewIife from ./js-eval`)
      assert.equal(
        /`\(\s*(?:async\s*)?\(\)\s*=>/.test(src),
        false,
        `${relPath} must not contain raw unguarded IIFE template literals`,
      )
      assert.ok(src.split('\n').length <= 800, `${relPath} must stay <= 800 LOC`)
    }

    assert.ok(driverScripts.length >= 10, `Expected >=10 driver scripts, got ${driverScripts.length}`)
    console.log(`PASS 3: GeminiNativeDriver verified across ${driverScripts.length} buildViewIife scripts and static source audit`)
  })

  console.log('\nALL SEAT-R3-02 GEMINI RESEARCH & DRIVER HARDENING TESTS PASSED!')
} finally {
  fsSync.rmSync(tmpRoot, { recursive: true, force: true })
}
