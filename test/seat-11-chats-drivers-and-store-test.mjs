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
  fsSync.mkdtempSync(path.join(os.tmpdir(), 'aexus-seat-11-test-')),
)

// Ensure strict isolated AEXUS_BOT_HOME so no real user data or credentials are touched.
const isolatedHome = path.join(tmpRoot, 'home')
fsSync.mkdirSync(isolatedHome, { recursive: true })
process.env.AEXUS_BOT_HOME = isolatedHome
process.env.AEXUS_BOT_HEADLESS = '1'
process.env.AEXUS_BOT_DISABLE_LOCAL_APP_CREDS = '1'

try {
  fsSync.symlinkSync(path.join(root, 'node_modules'), path.join(tmpRoot, 'node_modules'), 'dir')

  const entryFile = path.join(tmpRoot, 'seat11-entry.ts')
  const bundleFile = path.join(tmpRoot, 'seat11-bundle.cjs')
  await fs.writeFile(
    entryFile,
    `
export { ChatCharacterStore } from ${JSON.stringify(path.join(root, 'src/main/chats/store.ts'))}
export { RelayEngine } from ${JSON.stringify(path.join(root, 'src/main/chats/relay-engine.ts'))}
export { getChatsConfig } from ${JSON.stringify(path.join(root, 'src/main/chats/config.ts'))}
export {
  PROVIDER_SYNC_CONFIG,
  getAutoSyncProviderIds,
  getProviderCookieSyncConfig,
} from ${JSON.stringify(path.join(root, 'src/main/chats/adapters/providers.ts'))}
export {
  DOM_IS_VISIBLE_SNIPPET,
  buildDomIsVisibleSnippet,
  DOM_TO_MARKDOWN_SNIPPET,
} from ${JSON.stringify(path.join(root, 'src/main/chats/native/dom-snippets.ts'))}
export {
  runNativeInteractiveAction,
  sleepWithSignal,
} from ${JSON.stringify(path.join(root, 'src/main/chats/native/interactive-action.ts'))}
export {
  ChatGptNativeDriver,
  GeminiNativeDriver,
  GrokNativeDriver,
  DeepSeekNativeDriver,
  QwenNativeDriver,
  ClaudeNativeDriver,
  KimiNativeDriver,
  DoubaoNativeDriver,
} from ${JSON.stringify(path.join(root, 'src/main/chats/native/index.ts'))}
export {
  setNativeWebHost,
} from ${JSON.stringify(path.join(root, 'src/main/bot-bridge/native-host.ts'))}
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
    ChatCharacterStore,
    RelayEngine,
    getChatsConfig,
    PROVIDER_SYNC_CONFIG,
    getAutoSyncProviderIds,
    getProviderCookieSyncConfig,
    DOM_IS_VISIBLE_SNIPPET,
    buildDomIsVisibleSnippet,
    DOM_TO_MARKDOWN_SNIPPET,
    sleepWithSignal,
    ChatGptNativeDriver,
    GeminiNativeDriver,
    GrokNativeDriver,
    DeepSeekNativeDriver,
    QwenNativeDriver,
    ClaudeNativeDriver,
    KimiNativeDriver,
    DoubaoNativeDriver,
    setNativeWebHost,
  } = require(bundleFile)

  // Speed up 300ms / 400ms / 1500ms driver poll timers so unit tests finish in <2s deterministically
  const realSetTimeout = globalThis.setTimeout
  const withFastPollTimers = async (fn) => {
    globalThis.setTimeout = ((cb, ms, ...args) =>
      realSetTimeout(cb, ms === 300 || ms === 400 || ms === 1500 ? 10 : ms, ...args))
    try {
      return await fn()
    } finally {
      globalThis.setTimeout = realSetTimeout
    }
  }

  // =========================================================================
  // 1. CAT6-01: sleepWithSignal 0ms abort + All 8 Drivers triggerInteractiveAction
  // =========================================================================
  await withFastPollTimers(async () => {
    const ac = new AbortController()
    const t0 = Date.now()
    realSetTimeout(() => ac.abort(), 15)
    const aborted = await sleepWithSignal(10_000, ac.signal)
    const elapsed = Date.now() - t0
    assert.equal(aborted, true)
    assert.ok(elapsed < 250, `Expected immediate abort wakeup, got ${elapsed}ms`)

    const driverClasses = [
      ['chatgpt', ChatGptNativeDriver],
      ['gemini', GeminiNativeDriver],
      ['grok', GrokNativeDriver],
      ['deepseek', DeepSeekNativeDriver],
      ['qwen', QwenNativeDriver],
      ['claude', ClaudeNativeDriver],
      ['kimi', KimiNativeDriver],
      ['doubao', DoubaoNativeDriver],
    ]

    for (const [providerName, DriverCtor] of driverClasses) {
      const driver = new DriverCtor()
      assert.equal(
        driver.getProtocolDiagnostics(null).activeStreams,
        0,
        `${providerName} initial activeStreams`,
      )

      // 1a. Normal interactive action completion tracks activeStreams & lastMetrics
      let observedInFlightStreams = 0
      let snapCalls = 0
      const normalHost = {
        isAvailable: () => true,
        ensureView: async () => ({ url: 'https://example.com/c/123', title: 'Test' }),
        fetchInSession: async () => ({ ok: false, status: 404, headers: {}, bodyText: '' }),
        executeInView: async (_key, script) => {
          observedInFlightStreams = Math.max(
            observedInFlightStreams,
            driver.getProtocolDiagnostics(null).activeStreams,
          )
          if (script === 'location.href') {
            return 'https://example.com/c/123'
          }
          // clickInteractiveButtonInNativeView
          if (script.includes('const target =') && script.includes('const extraSels =')) {
            return true
          }
          // detectInteractiveButtonsInNativeView
          if (script.includes('confirm_research') && script.includes('generic_action')) {
            return []
          }
          // snapshotNativeViewResponse (used by qwen, claude, kimi, doubao)
          if (script.includes('const respSels =')) {
            snapCalls += 1
            if (snapCalls === 1) {
              // beforeSnap
              return { text: 'Initial prompt reply', streaming: false, count: 1, url: 'https://example.com/c/123' }
            }
            const done = snapCalls >= 3
            return {
              text: done ? 'Interactive reply completed' : 'Interactive reply...',
              streaming: !done,
              count: 2,
              url: 'https://example.com/c/123',
            }
          }
          // Custom responseEvalScript (used by chatgpt, gemini, grok, deepseek)
          snapCalls += 1
          const done = snapCalls >= 2
          return {
            text: done ? 'Interactive reply completed' : 'Interactive reply...',
            generating: !done,
            url: 'https://example.com/c/123',
          }
        },
      }

      const chunks = []
      const runSignal = new AbortController().signal
      const res = await driver.triggerInteractiveAction(
        normalHost,
        {
          characterId: `char_${providerName}`,
          action: { id: 'act_1', label: 'Continue', kind: 'generic_action' },
          signal: runSignal,
        },
        {
          onChunk: (d, full) => chunks.push({ d, full }),
        },
      )
      assert.equal(res.triggered, true, `${providerName} should trigger interactive action`)
      assert.equal(observedInFlightStreams, 1, `${providerName} activeStreams must be 1 while in flight`)
      const diagAfter = driver.getProtocolDiagnostics(null)
      assert.equal(diagAfter.activeStreams, 0, `${providerName} activeStreams must reset to 0`)
      assert.ok(diagAfter.lastMetrics, `${providerName} lastMetrics must be recorded`)
      assert.ok(diagAfter.lastUpdatedAt, `${providerName} lastUpdatedAt must be recorded`)
      assert.ok(chunks.length >= 1, `${providerName} should emit chunk during interactive action`)

      // 1b. Cancellation via driver.stop() (verifies activeStops on all 8 drivers including claude/doubao/kimi/qwen)
      let stopEnteredPoll = null
      const notifyPoll = new Promise((resolve) => {
        stopEnteredPoll = resolve
      })
      let stopSnapCalls = 0
      const stopHost = {
        isAvailable: () => true,
        ensureView: async () => ({ url: 'https://example.com/c/123', title: 'Test' }),
        fetchInSession: async () => ({ ok: true, status: 200, headers: {}, bodyText: '{}' }),
        executeInView: async (_key, script) => {
          if (script === 'location.href') return 'https://example.com/c/123'
          if (script.includes('const target =') && script.includes('const extraSels =')) {
            return true
          }
          if (script.includes('const respSels =')) {
            stopSnapCalls += 1
            if (stopSnapCalls === 1) {
              return { text: 'Before', streaming: false, count: 1, url: 'https://example.com/c/123' }
            }
            stopEnteredPoll()
            return { text: 'Still generating...', streaming: true, count: 2, url: 'https://example.com/c/123' }
          }
          stopEnteredPoll()
          return { text: 'Still generating...', generating: true, url: 'https://example.com/c/123' }
        },
      }

      const stopCharId = `char_stop_${providerName}`
      const pendingAction = driver.triggerInteractiveAction(
        stopHost,
        {
          characterId: stopCharId,
          action: { id: 'act_stop', label: 'Run', kind: 'generic_action' },
          signal: new AbortController().signal,
        },
        { onChunk: () => {} },
      )
      await notifyPoll
      assert.equal(
        driver.getProtocolDiagnostics(null).activeStreams,
        1,
        `${providerName} in-flight before stop()`,
      )
      const stopStart = Date.now()
      await driver.stop(stopHost, { characterId: stopCharId })
      const stopRes = await pendingAction
      const stopLatency = Date.now() - stopStart
      assert.equal(stopRes.triggered, false, `${providerName} stop() must return triggered: false`)
      assert.equal(stopRes.aborted, true, `${providerName} stop() must return aborted: true`)
      assert.equal(
        driver.getProtocolDiagnostics(null).activeStreams,
        0,
        `${providerName} activeStreams 0 after stop()`,
      )
      assert.ok(stopLatency < 500, `${providerName} stop() should wake loop quickly, took ${stopLatency}ms`)
    }
    console.log('PASS CAT6-01: All 8 native drivers track activeStreams/metrics and support 0ms stop()/AbortSignal in triggerInteractiveAction')
  })

  // =========================================================================
  // 2. CAT6-01: GeminiNativeDriver.confirmResearch abort & transient null snapshots
  // =========================================================================
  await withFastPollTimers(async () => {
    const gemini = new GeminiNativeDriver()

    // 2a. Abort during confirmResearch must NEVER emit stage: 'completed' and must return confirmed: false, aborted: true
    const researchStates = []
    let enteredResearchLoop = null
    const researchStarted = new Promise((resolve) => {
      enteredResearchLoop = resolve
    })
    const abortHost = {
      isAvailable: () => true,
      ensureView: async () => ({ url: 'https://gemini.google.com/app/abc123', title: 'Gemini' }),
      executeInView: async (_key, script) => {
        if (script === 'location.href') return 'https://gemini.google.com/app/abc123'
        if (script.includes('deep-research-confirmation-widget') && script.includes('btn.click()')) {
          return { confirmed: true, beforeCount: 1, initialPlanText: 'Plan', hadPanel: false }
        }
        enteredResearchLoop()
        return {
          count: 1,
          hasPanel: false,
          processing: true,
          stepText: '正在检索来源...',
          text: 'Plan',
          generating: true,
          url: 'https://gemini.google.com/app/abc123',
          citations: [],
        }
      },
    }

    const ac = new AbortController()
    const confirmPromise = gemini.confirmResearch(
      abortHost,
      {
        characterId: 'gem_abort_1',
        sessionUrl: 'https://gemini.google.com/app/abc123',
        signal: ac.signal,
      },
      {
        onChunk: (_d, _f, meta) => {
          if (meta?.researchState) researchStates.push(meta.researchState)
        },
        onStatus: (_st, meta) => {
          if (meta?.researchState) researchStates.push(meta.researchState)
        },
      },
    )
    await researchStarted
    assert.equal(gemini.getProtocolDiagnostics(null).activeStreams, 1)
    ac.abort()
    const abortRes = await confirmPromise
    assert.equal(abortRes.confirmed, false)
    assert.equal(abortRes.aborted, true)
    assert.equal(gemini.getProtocolDiagnostics(null).activeStreams, 0)
    assert.equal(
      researchStates.some((s) => s.stage === 'completed'),
      false,
      'Aborted confirmResearch must NEVER mark researchState as completed',
    )

    // 2b. Transient < 5 null snapshots + gem-processing-card.processing slow start do NOT exit early with empty text
    const transientStates = []
    const chunks = []
    const statusUpdates = []
    let snapIdx = 0
    const sequence = [
      null,
      null,
      null, // 3 transient nulls during navigation/hydration (< 5 threshold)
      {
        count: 1,
        hasPanel: false,
        processing: true,
        stepText: '拆解研究子问题...',
        text: 'Initial Plan',
        generating: true,
        url: 'https://gemini.google.com/app/res123',
        citations: [],
      },
      null, // transient null mid-research — must NOT increment quietTicks!
      {
        count: 2,
        hasPanel: true,
        processing: false,
        stepText: '',
        text: '# 深度研究报告\n\n第一部分结论。',
        generating: false,
        url: 'https://gemini.google.com/app/res123',
        citations: [{ url: 'https://example.org/paper', title: 'Paper' }],
      },
      ...Array.from({ length: 5 }, () => ({
        count: 2,
        hasPanel: true,
        processing: false,
        stepText: '',
        text: '# 深度研究报告\n\n第一部分结论。',
        generating: false,
        url: 'https://gemini.google.com/app/res123',
        citations: [{ url: 'https://example.org/paper', title: 'Paper' }],
      })),
    ]

    const resilientHost = {
      isAvailable: () => true,
      ensureView: async () => ({ url: 'https://gemini.google.com/app/res123', title: 'Gemini' }),
      executeInView: async (_key, script) => {
        if (script === 'location.href') return 'https://gemini.google.com/app/res123'
        if (script.includes('deep-research-confirmation-widget') && script.includes('btn.click()')) {
          return { confirmed: true, beforeCount: 1, initialPlanText: 'Initial Plan', hadPanel: false }
        }
        const item = sequence[Math.min(snapIdx, sequence.length - 1)]
        snapIdx += 1
        return item
      },
    }

    const okRes = await gemini.confirmResearch(
      resilientHost,
      {
        characterId: 'gem_resilient_1',
        sessionUrl: 'https://gemini.google.com/app/res123',
        signal: new AbortController().signal,
      },
      {
        onChunk: (d, full, meta) => {
          chunks.push({ d, full })
          if (meta?.researchState) transientStates.push(meta.researchState)
        },
        onStatus: (st, meta) => {
          statusUpdates.push(st)
          if (meta?.researchState) transientStates.push(meta.researchState)
        },
      },
    )
    assert.equal(okRes.confirmed, true)
    assert.equal(gemini.getProtocolDiagnostics(null).activeStreams, 0)
    assert.ok(statusUpdates.includes('拆解研究子问题...'))
    assert.ok(chunks.some((x) => x.full.includes('深度研究报告')))
    assert.equal(okRes.result?.researchState?.stage, 'completed')
    console.log('PASS CAT6-01: GeminiNativeDriver.confirmResearch survives transient null snapshots & processing card and never completes on abort')
  })

  // =========================================================================
  // 3. CAT6-02: RelayEngine.confirmCharacterResearch pre-check, lock abort, confirmed:false & runBuffers
  // =========================================================================
  {
    const relayRoot = path.join(tmpRoot, 'chats-relay')
    const config = getChatsConfig({ chatsRootDir: relayRoot })
    const store = new ChatCharacterStore(config.chatsRootDir)
    const emitted = []
    const mockExtBridge = {
      connected: false,
      on: () => {},
      off: () => {},
      once: () => {},
    }
    const engine = new RelayEngine(config, store, {
      extBridge: mockExtBridge,
      emit: (ev) => emitted.push(ev),
    })

    // Install mock NativeWebHost so _shouldUseNative returns true
    const dummyHost = {
      isAvailable: () => true,
      ensureView: async () => ({ url: 'https://gemini.google.com/app/1', title: 'Gemini' }),
      executeInView: async () => null,
      fetchInSession: async () => ({ ok: false, status: 404, headers: {}, bodyText: '' }),
      importChromeCookies: async () => ({ imported: 0, matchedDomains: [] }),
    }
    setNativeWebHost(dummyHost)

    // 3a. Character with 0 rounds rejects immediately before allocating activeRuns / runBuffers
    const emptyChar = await store.create({
      name: 'Empty Researcher',
      providerId: 'gemini',
      transport: 'native_webview',
    })
    await assert.rejects(
      () => engine.confirmCharacterResearch(emptyChar.id),
      /当前没有待确认的研究计划/,
    )
    assert.equal(engine.activeRuns.size, 0, 'Must not leak activeRuns when character has 0 rounds')
    assert.equal(engine.runBuffers.size, 0, 'Must not allocate runBuffers when character has 0 rounds')
    assert.equal(store.get(emptyChar.id).rounds.length, 0, 'Must not create phantom round')

    // 3b. Pre-lock stopRun while queued behind _withCharacterLock skips driver.confirmResearch and restores plan_ready
    const char2 = await store.create({
      name: 'Queued Researcher',
      providerId: 'gemini',
      transport: 'native_webview',
      sessionUrl: 'https://gemini.google.com/app/queued1',
    })
    const initialPlanState = {
      stage: 'plan_ready',
      planText: '1. Literature review\n2. Empirical synthesis',
      confirmLabel: '开始研究',
    }
    await store.appendRound(char2.id, {
      id: 'round_plan_1',
      prompt: 'Research distributed consensus',
      attachments: [],
      assistantText: initialPlanState.planText,
      status: 'done',
      createdAt: new Date().toISOString(),
      researchState: initialPlanState,
    })

    let driverConfirmCalls = 0
    const geminiDriver = engine.nativeDrivers.get('gemini')
    const origConfirmResearch = geminiDriver.confirmResearch.bind(geminiDriver)
    geminiDriver.confirmResearch = async () => {
      driverConfirmCalls += 1
      return { confirmed: true }
    }

    let releaseLock = null
    const lockGate = new Promise((resolve) => {
      releaseLock = resolve
    })
    const heldLock = engine._withCharacterLock(char2.id, () => lockGate)

    const queuedAck = await engine.confirmCharacterResearch(char2.id)
    assert.ok(queuedAck.runId)
    assert.equal(engine.activeRuns.has(queuedAck.runId), true)

    // Abort BEFORE releasing the character lock!
    const stopQueuedRes = engine.stopRun({ runId: queuedAck.runId })
    assert.equal(stopQueuedRes.ok, true)
    assert.deepEqual(stopQueuedRes.stoppedRunIds, [queuedAck.runId])
    releaseLock()
    await heldLock
    await new Promise((r) => setTimeout(r, 40))

    assert.equal(driverConfirmCalls, 0, 'driver.confirmResearch must be skipped when aborted pre-lock')
    assert.equal(engine.activeRuns.has(queuedAck.runId), false, 'activeRuns must be cleaned up')
    assert.equal(engine.runBuffers.get(queuedAck.runId)?.status, 'aborted')
    const afterQueuedRound = store.get(char2.id).rounds[0]
    assert.equal(afterQueuedRound.status, 'interrupted')
    assert.equal(afterQueuedRound.researchState?.stage, 'plan_ready')

    // 3c. driver.confirmResearch returning { confirmed: false } transitions round to 'error' (never 'done')
    geminiDriver.confirmResearch = async () => ({
      confirmed: false,
      error: 'Confirm widget disappeared',
    })
    const failAck = await engine.confirmCharacterResearch(char2.id)
    await new Promise((r) => setTimeout(r, 40))

    assert.equal(engine.activeRuns.has(failAck.runId), false, 'activeRuns cleaned up on confirmed:false')
    const failBuf = engine.runBuffers.get(failAck.runId)
    assert.equal(failBuf?.status, 'completed')
    assert.ok(failBuf?.events.some((e) => e.event === 'error' && /Confirm widget disappeared/.test(e.error)))
    assert.ok(failBuf?.events.some((e) => e.event === 'complete' && e.failedCount === 1 && e.completedCount === 0))
    const afterFailRound = store.get(char2.id).rounds[0]
    assert.equal(afterFailRound.status, 'error', 'Round must be marked error when confirmed:false')
    assert.match(String(afterFailRound.error || ''), /Confirm widget disappeared/)

    // 3d. In-flight stopRun invokes driver.stop() via nativeSending registration
    let inFlightStopCalled = false
    let releaseInFlight = null
    const inFlightEntered = new Promise((resolve) => {
      geminiDriver.confirmResearch = async (_host, opts) => {
        resolve()
        await new Promise((r) => {
          releaseInFlight = r
          opts.signal?.addEventListener('abort', r, { once: true })
        })
        return { confirmed: false, aborted: true, error: 'Aborted' }
      }
    })
    const origStop = geminiDriver.stop.bind(geminiDriver)
    geminiDriver.stop = async (...args) => {
      inFlightStopCalled = true
      if (releaseInFlight) releaseInFlight()
      return origStop(...args)
    }

    const inflightAck = await engine.confirmCharacterResearch(char2.id)
    await inFlightEntered
    await engine.stopRun({ characterId: char2.id })
    await new Promise((r) => setTimeout(r, 40))
    assert.equal(inFlightStopCalled, true, 'stopRun must invoke driver.stop() during confirmResearch')
    assert.equal(engine.activeRuns.has(inflightAck.runId), false)
    assert.equal(store.get(char2.id).rounds[0].status, 'interrupted')

    geminiDriver.confirmResearch = origConfirmResearch
    geminiDriver.stop = origStop
    await store.flush()
    store.close()
    setNativeWebHost(null)
    console.log('PASS CAT6-02: RelayEngine.confirmCharacterResearch guards 0-round characters, pre-lock abort, in-flight stopRun, and confirmed:false errors without leaks')
  }

  // =========================================================================
  // 4. CAT4-05: ChatCharacterStore non-blocking persistence, coalesced index writes & flushSync
  // =========================================================================
  {
    const storeRoot = path.join(tmpRoot, 'chats-store-perf')
    await fs.mkdir(storeRoot, { recursive: true })

    // Seed 5 streaming characters on disk via a setup store instance, then close it
    const setupStore = new ChatCharacterStore(storeRoot)
    const seededIds = []
    for (let i = 1; i <= 5; i += 1) {
      const created = await setupStore.create({
        name: `Seed ${i}`,
        providerId: 'chatgpt',
        transport: 'native_webview',
      })
      seededIds.push(created.id)
      await setupStore.appendRound(created.id, {
        id: `r_${i}`,
        prompt: `Prompt ${i}`,
        attachments: [],
        assistantText: 'Partial...',
        status: 'streaming',
        createdAt: new Date().toISOString(),
      })
    }
    await setupStore.flush()
    setupStore.close()

    const indexPath = path.join(storeRoot, 'index.json')
    const nodeFs = require('node:fs')
    let indexRenameCount = 0
    const origRename = nodeFs.promises.rename.bind(nodeFs.promises)
    nodeFs.promises.rename = async (oldP, newP) => {
      if (String(newP) === indexPath) {
        indexRenameCount += 1
      }
      return origRename(oldP, newP)
    }

    const store = new ChatCharacterStore(storeRoot)
    try {
      const recoveredCount = store.recoverInterruptedRounds()
      assert.equal(recoveredCount, 5, 'All 5 streaming characters should be recovered')
      for (const summary of store.list()) {
        assert.equal(summary.lastRoundStatus, 'interrupted')
      }
      await store.flush()
    } finally {
      nodeFs.promises.rename = origRename
    }

    assert.equal(
      indexRenameCount,
      1,
      `Expected index.json to be written at most once during recoverInterruptedRounds(), got ${indexRenameCount}`,
    )

    for (const id of seededIds) {
      const diskChar = JSON.parse(await fs.readFile(path.join(storeRoot, `${id}.json`), 'utf8'))
      assert.equal(diskChar.rounds[0].status, 'interrupted')
    }

    const tStart = performance.now()
    for (let step = 1; step <= 30; step += 1) {
      const idx = (step - 1) % 5
      const targetId = seededIds[idx]
      const roundId = `r_${idx + 1}`
      void store.updateRound(targetId, roundId, {
        status: step <= 25 ? 'streaming' : 'done',
        assistantText: `Chunk ${step}`,
      })
    }
    const syncMutationMs = performance.now() - tStart
    assert.ok(
      syncMutationMs < 80,
      `30 synchronous updateRound mutations should not block event loop, took ${syncMutationMs.toFixed(2)}ms`,
    )
    await store.flush()

    const char5Id = seededIds[4]
    const char5Path = path.join(storeRoot, `${char5Id}.json`)
    const char5Disk = JSON.parse(await fs.readFile(char5Path, 'utf8'))
    assert.equal(char5Disk.rounds[0].assistantText, 'Chunk 30')
    assert.equal(char5Disk.rounds[0].status, 'done')
    const prevRaw = await fs.readFile(`${char5Path}.previous`, 'utf8')
    assert.equal(JSON.parse(prevRaw).id, char5Id)
    if (process.platform !== 'win32') {
      const mode = (await fs.stat(char5Path)).mode & 0o777
      assert.equal(mode, 0o600, `Expected 0o600 permissions on character JSON, got 0o${mode.toString(8)}`)
    }

    const createdGroup = await store.saveGroup({
      name: 'Shutdown Sync Group',
      memberIds: [seededIds[0], seededIds[1]],
    })
    void store.updateRound(seededIds[0], 'r_1', {
      status: 'done',
      assistantText: 'Flushed synchronously at shutdown',
    })
    store.flushSync()
    store.close()

    const storeReloaded = new ChatCharacterStore(storeRoot)
    assert.equal(
      storeReloaded.get(seededIds[0])?.rounds[0]?.assistantText,
      'Flushed synchronously at shutdown',
    )
    assert.equal(
      storeReloaded.list().find((c) => c.id === seededIds[0])?.lastAssistantPreview,
      'Flushed synchronously at shutdown',
    )
    assert.equal(storeReloaded.getGroup(createdGroup.id)?.name, 'Shutdown Sync Group')
    storeReloaded.close()
    console.log('PASS CAT4-05: ChatCharacterStore coalesces index writes (1 write for 5 recoveries), persists asynchronously with 0o600 + .previous, and supports synchronous flushSync()')
  }

  // =========================================================================
  // 5. CAT5-02: Provider Cookie Sync Single Source of Truth, DOM Snippets & LOC Bounds
  // =========================================================================
  {
    const autoIds = getAutoSyncProviderIds()
    assert.deepEqual(
      [...autoIds].sort(),
      ['chatgpt', 'claude', 'deepseek', 'doubao', 'gemini', 'grok', 'grokbot', 'kimi', 'qwen'],
    )
    const dotsSync = getProviderCookieSyncConfig('dots')
    assert.ok(dotsSync)
    assert.equal(dotsSync.partitionId, 'chatgpt')
    assert.equal(dotsSync.autoSyncEnabled, false)
    assert.ok(dotsSync.cookieSyncDomains.includes('chatgpt.com'))
    assert.ok(dotsSync.authCookieNames.includes('__Secure-next-auth.session-token'))
    assert.equal(Object.keys(PROVIDER_SYNC_CONFIG).length, 10)

    // Verify custom adapter list override support in getProviderCookieSyncConfig & getAutoSyncProviderIds
    const customCfg = getProviderCookieSyncConfig('custom_ai', [
      {
        id: 'custom_ai',
        name: 'Custom AI',
        url: 'https://custom.example.com',
        cookieSyncDomains: ['custom.example.com'],
        authCookieNames: ['custom_sess'],
        autoSyncEnabled: true,
      },
    ])
    assert.deepEqual(customCfg, {
      providerId: 'custom_ai',
      partitionId: 'custom_ai',
      cookieSyncDomains: ['custom.example.com'],
      authCookieNames: ['custom_sess'],
      autoSyncEnabled: true,
    })

    const relayEngineSrc = await fs.readFile(
      path.join(root, 'src/main/chats/relay-engine.ts'),
      'utf8',
    )
    assert.equal(relayEngineSrc.includes('DEFAULT_CHROME_SYNC_PROVIDERS'), false)
    assert.equal(relayEngineSrc.includes('CHROME_COOKIE_SYNC_DOMAINS'), false)
    assert.equal(relayEngineSrc.includes('CHROME_SYNC_AUTH_COOKIE_NAMES'), false)
    assert.equal(relayEngineSrc.includes('getProviderCookieSyncConfig'), true)
    assert.equal(relayEngineSrc.includes('getAutoSyncProviderIds'), true)

    const isVisFn = vm.runInNewContext(`(${DOM_IS_VISIBLE_SNIPPET})`, {
      window: {
        getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
      },
    })
    const fakeButtons = Array.from({ length: 25 }, (_, i) => ({
      id: `btn_${i}`,
      getBoundingClientRect: () => ({ width: 12, height: 12 }),
    }))
    const filtered = fakeButtons.filter(isVisFn)
    assert.equal(
      filtered.length,
      25,
      'DOM_IS_VISIBLE_SNIPPET must not misinterpret Array.filter index as minWidth threshold',
    )

    const strictIsVisFn = vm.runInNewContext(
      `(${buildDomIsVisibleSnippet({ minWidth: 16, minHeight: 16 })})`,
      {
        window: {
          getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
        },
      },
    )
    assert.equal(fakeButtons.filter(strictIsVisFn).length, 0)

    const toMd = vm.runInNewContext(`(${DOM_TO_MARKDOWN_SNIPPET})`, {
      Node: { TEXT_NODE: 3, ELEMENT_NODE: 1 },
      window: {
        getComputedStyle: (el) => ({
          display: el._hidden ? 'none' : 'block',
          visibility: 'visible',
        }),
      },
    })
    const mkText = (textContent) => ({ nodeType: 3, textContent })
    const mkEl = (tagName, children = [], extra = {}) => {
      const node = {
        nodeType: 1,
        tagName: tagName.toUpperCase(),
        childNodes: children,
        attributes: [],
        className: extra.className || '',
        textContent: children.map((c) => c.textContent || '').join(''),
        getAttribute: (k) => extra.attrs?.[k] ?? null,
        querySelector: (sel) => (sel === 'code' ? extra.codeEl ?? null : null),
        querySelectorAll: (sel) => (sel === 'tr' ? extra.rows ?? [] : sel === 'th, td' ? extra.cells ?? [] : []),
        closest: () => null,
        ...extra,
      }
      for (const c of children) c.parentElement = node
      return node
    }
    const mdOut = toMd(
      mkEl('div', [
        mkEl('h2', [mkText('Section Title')]),
        mkEl('p', [
          mkText('Read '),
          mkEl('a', [mkText('Docs')], { attrs: { href: 'https://example.com/docs' } }),
        ]),
        mkEl('button', [mkText('Copy')], { attrs: { 'aria-label': 'Copy' } }),
      ]),
    )
    assert.match(mdOut, /## Section Title/)
    assert.match(mdOut, /\[Docs\]\(https:\/\/example\.com\/docs\)/)
    assert.equal(mdOut.includes('Copy'), false, 'Buttons must be omitted from markdown output')

    const nativeDir = path.join(root, 'src/main/chats/native')
    const decomposedFiles = [
      'chatgpt-driver.ts',
      'chatgpt-protocol.ts',
      'chatgpt-official-view.ts',
      'gemini-driver.ts',
      'gemini-protocol.ts',
      'gemini-research.ts',
      'gemini-send.ts',
    ]
    for (const file of decomposedFiles) {
      const lines = (await fs.readFile(path.join(nativeDir, file), 'utf8')).split('\n').length
      assert.ok(lines < 1800, `Expected ${file} < 1800 LOC, got ${lines}`)
    }
    console.log('PASS CAT5-02: Single-source PROVIDER_SYNC_CONFIG, array-safe DOM snippets, and <1800 LOC decomposed ChatGPT/Gemini driver modules verified')
  }

  console.log('\nALL SEAT-11 REGRESSION TESTS PASSED!')
} finally {
  fsSync.rmSync(tmpRoot, { recursive: true, force: true })
}
