import assert from 'node:assert/strict'
import fsSync from 'node:fs'
import fs from 'node:fs/promises'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import { build as esbuild } from 'esbuild'

const require = createRequire(import.meta.url)
const root = path.resolve(import.meta.dirname, '..')
const tmpRoot = fsSync.realpathSync(
  fsSync.mkdtempSync(path.join(os.tmpdir(), 'aexus-seat-21-test-')),
)

// Isolated temporary AEXUS_BOT_HOME so real user data and credentials are never touched.
const isolatedHome = path.join(tmpRoot, 'home')
fsSync.mkdirSync(isolatedHome, { recursive: true })
process.env.AEXUS_BOT_HOME = isolatedHome
process.env.AEXUS_BOT_HEADLESS = '1'
process.env.AEXUS_BOT_HIDDEN = '1'
process.env.AEXUS_BOT_DISABLE_LOCAL_APP_CREDS = '1'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

try {
  fsSync.symlinkSync(path.join(root, 'node_modules'), path.join(tmpRoot, 'node_modules'), 'dir')

  const entryFile = path.join(tmpRoot, 'seat21-entry.ts')
  const bundleFile = path.join(tmpRoot, 'seat21-bundle.cjs')
  await fs.writeFile(
    entryFile,
    `
export * as SharedChats from ${JSON.stringify(path.join(root, 'src/shared/chats.ts'))}
export * as SharedCaps from ${JSON.stringify(path.join(root, 'src/shared/chats-capabilities.ts'))}
export * as MainChatsIndex from ${JSON.stringify(path.join(root, 'src/main/chats/index.ts'))}
export * as MainBoards from ${JSON.stringify(path.join(root, 'src/main/chats/boards.ts'))}
export { BoardEngines } from ${JSON.stringify(path.join(root, 'src/main/chats/board-engine.ts'))}
export { RelayEngine } from ${JSON.stringify(path.join(root, 'src/main/chats/relay-engine.ts'))}
export { ChatCharacterStore } from ${JSON.stringify(path.join(root, 'src/main/chats/store.ts'))}
export { getChatsConfig } from ${JSON.stringify(path.join(root, 'src/main/chats/config.ts'))}
export { getAutoSyncProviderIds } from ${JSON.stringify(path.join(root, 'src/main/chats/adapters/providers.ts'))}
export { setNativeWebHost } from ${JSON.stringify(path.join(root, 'src/main/bot-bridge/native-host.ts'))}
export { readStoreReadOnly, writeStore, readStore } from ${JSON.stringify(path.join(root, 'src/main/store.ts'))}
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
    SharedChats,
    SharedCaps,
    MainChatsIndex,
    MainBoards,
    BoardEngines,
    RelayEngine,
    ChatCharacterStore,
    getChatsConfig,
    getAutoSyncProviderIds,
    setNativeWebHost,
    readStoreReadOnly,
    writeStore,
    readStore,
  } = require(bundleFile)

  // ===========================================================================
  // 1. R2-WEB-01: Parallel RelayEngine.syncChromeAuth + Deferred deepseek:pool
  // ===========================================================================
  {
    const chatsRoot = path.join(tmpRoot, 'chats-parallel-sync')
    const config = getChatsConfig({ chatsRootDir: chatsRoot })
    const store = new ChatCharacterStore(config.chatsRootDir)
    const autoProviders = getAutoSyncProviderIds()
    assert.ok(autoProviders.length >= 8, `Expected >=8 auto-sync providers, got ${autoProviders.length}`)
    assert.ok(autoProviders.includes('deepseek'), 'auto-sync providers must include deepseek')

    const singleLatencyMs = 80
    let activeCookieReads = 0
    let maxConcurrentCookieReads = 0
    const ensureViewCalls = []
    const executeInViewCalls = []
    const warmViews = new Set()
    const rawDeepSeekToken = JSON.stringify({ value: 'ds-seat21-synced-bearer-token-1234567890' })

    const mockExtBridge = {
      connected: true,
      on: () => {},
      off: () => {},
      getCookies: async (domains) => {
        activeCookieReads += 1
        maxConcurrentCookieReads = Math.max(maxConcurrentCookieReads, activeCookieReads)
        await sleep(singleLatencyMs)
        activeCookieReads -= 1
        const isDeepSeek = domains.some((d) => d.includes('deepseek.com'))
        if (isDeepSeek) {
          return {
            cookies: [],
            count: 0,
            localStorage: { userToken: rawDeepSeekToken },
          }
        }
        return {
          cookies: [
            {
              name: '__Secure-1PSID',
              value: 'cookie-val',
              domain: domains[0],
              path: '/',
              secure: true,
            },
          ],
          count: 1,
        }
      },
    }

    const mockHost = {
      isAvailable: () => true,
      hasView: (key) => warmViews.has(key),
      getPartitionName: (pid) => `persist:chats-${pid}`,
      importCookies: async (_partitionId, cookies) => {
        await sleep(10)
        return { imported: cookies.length, skipped: 0, failed: 0, changed: cookies.length }
      },
      reloadProviderViews: async () => 0,
      ensureView: async (key, providerId, url) => {
        ensureViewCalls.push({ key, providerId, url })
        await sleep(300) // Heavy SPA navigation simulation if mistakenly awaited inline
        warmViews.add(key)
        return {
          key,
          providerId,
          url: url || 'https://chat.deepseek.com/',
          partition: `persist:chats-${providerId}`,
          attached: false,
          createdAt: new Date().toISOString(),
        }
      },
      executeInView: async (key, script) => {
        executeInViewCalls.push({ key, script })
        if (script.includes('models')) return { currentModel: 'DeepSeek V3', models: [], tools: [] }
        return null
      },
      fetchInSession: async (providerId, url, init) => {
        if (providerId === 'deepseek' && url.includes('/users/current')) {
          const authHeader = init?.headers?.authorization || ''
          const ok = authHeader === 'Bearer ds-seat21-synced-bearer-token-1234567890'
          return {
            ok,
            status: ok ? 200 : 401,
            statusText: ok ? 'OK' : 'Unauthorized',
            url,
            headers: {},
            bodyText: ok ? JSON.stringify({ code: 0, data: { biz_data: { email: 'test@example.com' } } }) : '{}',
          }
        }
        return { ok: true, status: 200, statusText: 'OK', url, headers: {}, bodyText: '{}' }
      },
      getAuthStatus: async (pid) => ({
        providerId: pid,
        authenticated: pid !== 'deepseek',
        state: pid !== 'deepseek' ? 'ready' : 'login_required',
        checkedAt: new Date().toISOString(),
      }),
      getActiveViewState: () => null,
    }

    setNativeWebHost(mockHost)
    const engine = new RelayEngine(config, store, {
      extBridge: mockExtBridge,
      emit: () => {},
    })

    const t0 = performance.now()
    const syncRes = await engine.syncChromeAuth()
    const elapsedMs = performance.now() - t0

    assert.equal(syncRes.ok, true, 'syncChromeAuth should succeed')
    assert.deepEqual(
      Object.keys(syncRes.results),
      autoProviders,
      'results keys must preserve exact targets order',
    )
    assert.ok(
      maxConcurrentCookieReads >= 4,
      `Expected parallel getCookies across providers (>=4 concurrent), got ${maxConcurrentCookieReads}`,
    )
    assert.ok(
      elapsedMs < 2.5 * singleLatencyMs + 120,
      `Expected parallel wall time well below serial ${autoProviders.length * singleLatencyMs}ms, took ${elapsedMs.toFixed(1)}ms`,
    )
    assert.equal(
      ensureViewCalls.some((c) => c.key === 'deepseek:pool'),
      false,
      'host.ensureView("deepseek:pool") must NOT be called inline during syncChromeAuth',
    )
    assert.equal(
      syncRes.results.deepseek?.authenticated,
      true,
      'DeepSeek must authenticate immediately via synced Bearer token without loading WebView',
    )

    // Verify lazy hydration when a DeepSeek WebView operation is actually requested later
    await engine.getModelsAndMeta({ providerId: 'deepseek' })
    assert.equal(
      ensureViewCalls.some((c) => c.key === 'deepseek:pool'),
      true,
      'Lazy hydration must ensure deepseek:pool when DeepSeek WebView metadata is actually queried',
    )
    assert.equal(
      executeInViewCalls.some((c) => c.key === 'deepseek:pool' && /localStorage\.setItem\(['"]userToken['"]/.test(c.script)),
      true,
      'Lazy hydration must write userToken into deepseek:pool localStorage before DeepSeek SPA runs',
    )

    // Verify warm-view non-blocking update when deepseek:pool already exists
    ensureViewCalls.length = 0
    executeInViewCalls.length = 0
    await engine.syncChromeAuth('deepseek')
    await sleep(20)
    assert.equal(
      ensureViewCalls.length,
      0,
      'Warm deepseek:pool view must not call ensureView during syncChromeAuth',
    )
    assert.equal(
      executeInViewCalls.some((c) => c.key === 'deepseek:pool' && /localStorage\.setItem\(['"]userToken['"]/.test(c.script)),
      true,
      'Warm deepseek:pool view must asynchronously receive updated userToken in localStorage',
    )

    await engine.stop()
    await store.flush()
    store.close()
    setNativeWebHost(null)
    console.log(
      `PASS R2-WEB-01 (1/2): RelayEngine.syncChromeAuth ran ${autoProviders.length} providers in parallel (${elapsedMs.toFixed(1)}ms, maxConcurrency=${maxConcurrentCookieReads}) with deferred deepseek:pool hydration`,
    )
  }

  // ===========================================================================
  // 2. R2-WEB-01: BoardEngines.tick() Stale Rule Guard
  // ===========================================================================
  {
    const boardRoot = path.join(tmpRoot, 'chats-board-engine')
    const config = getChatsConfig({ chatsRootDir: boardRoot, fixtureMode: true })
    const store = new ChatCharacterStore(config.chatsRootDir)
    const boards = new MainBoards.ChatBoardStore(config.chatsRootDir)
    const emitted = []
    const emit = (channel, payload) => emitted.push({ channel, payload })
    const engine = new RelayEngine(config, store, { emit })
    const boardEngines = new BoardEngines(config.chatsRootDir, emit)

    const char = await store.create({
      name: 'Fixture Target',
      providerId: 'fixture',
    })
    const board = boards.save({
      id: 'brd_seat21_schedule',
      name: 'Seat 21 Schedule Board',
      targetKeys: [`web:${char.id}`],
    })

    const rt = {
      config,
      store,
      boards,
      boardEngines,
      engine,
      skills: { resolveRefs: () => [] },
      categories: null,
      workflows: null,
      extBridge: { connected: false },
      boundExtPort: 0,
    }

    const nowMs = Date.now()
    const dueIso = new Date(nowMs - 2_000).toISOString()
    const engineFile = path.join(config.chatsRootDir, 'board-engines.json')
    const seededRecord = [
      {
        boardId: board.id,
        revision: 1,
        owner: {
          principal: { kind: 'operator', role: 'user' },
          requestId: 'req_seed_21',
        },
        savedAt: nowMs - 10_000,
        spec: {
          enabled: true,
          rules: [
            {
              id: 'valid_rule',
              enabled: true,
              trigger: { kind: 'interval', everySeconds: 300, anchor: dueIso },
              steps: [{ template: 'Ping scheduled check' }],
            },
          ],
        },
        counts: {},
        next: {
          stale_on_disk_rule: dueIso,
          valid_rule: dueIso,
        },
        runs: [],
      },
    ]
    await fs.writeFile(engineFile, JSON.stringify(seededRecord, null, 2), 'utf8')

    // Start BoardEngines (prunes stale_on_disk_rule on load without crashing)
    boardEngines.start(rt)
    clearTimeout(boardEngines.timer)

    // Inject a runtime stale due rule directly into live engine.next to exercise tick() directly
    const liveEngine = boardEngines.records.get(board.id)
    assert.ok(liveEngine, 'Board engine record must be loaded')
    assert.equal(
      Object.hasOwn(liveEngine.next, 'stale_on_disk_rule'),
      false,
      'Load normalization should prune stale rule key from engine.next',
    )
    liveEngine.next.stale_runtime_rule = dueIso
    liveEngine.next.valid_rule = dueIso

    // Invoke tick() directly — must NOT throw TypeError on undefined rule!
    assert.doesNotThrow(() => {
      boardEngines.tick()
    }, 'BoardEngines.tick() must not throw when engine.next holds a non-existent ruleId')

    assert.equal(
      Object.hasOwn(liveEngine.next, 'stale_runtime_rule'),
      false,
      'tick() must delete stale_runtime_rule from engine.next',
    )
    assert.ok(
      typeof liveEngine.next.valid_rule === 'string' && Date.parse(liveEngine.next.valid_rule) > nowMs,
      'Valid due rule must advance engine.next[valid_rule] to future timestamp',
    )
    assert.ok(boardEngines.timer, 'tick() must re-arm scheduler timer for valid rules')
    assert.equal(liveEngine.runs.length, 1, 'Valid due rule must enqueue/fire a run during tick()')
    assert.equal(liveEngine.runs[0].ruleId, 'valid_rule')

    const persistedEngines = JSON.parse(await fs.readFile(engineFile, 'utf8'))
    assert.equal(
      Object.hasOwn(persistedEngines[0].next, 'stale_runtime_rule'),
      false,
      'Deleted stale rule key must be persisted to board-engines.json',
    )
    assert.equal(
      Object.hasOwn(persistedEngines[0].next, 'stale_on_disk_rule'),
      false,
      'Load-pruned stale rule key must be absent from board-engines.json',
    )

    // Wait briefly for queued fixture job to drain cleanly, then close
    await boardEngines.close()
    await engine.stop()
    await store.flush()
    store.close()
    console.log('PASS R2-WEB-01 (2/2): BoardEngines.tick() self-heals stale engine.next rule keys, persists cleanup, fires valid rules, and re-arms timer')
  }

  // ===========================================================================
  // 3. R2-PRF-01: chats/store.ts uses readStoreReadOnly() & preserves frozen Store
  // ===========================================================================
  {
    const chatsStoreSrc = await fs.readFile(path.join(root, 'src/main/chats/store.ts'), 'utf8')
    assert.equal(
      chatsStoreSrc.includes('readStoreReadOnly'),
      true,
      'src/main/chats/store.ts must import and use readStoreReadOnly()',
    )
    assert.equal(
      /\breadStore\s*\(/.test(chatsStoreSrc),
      false,
      'src/main/chats/store.ts must not call mutable readStore()',
    )

    // Seed an active employee in Core store and verify recoverInterruptedRounds works against frozen readStoreReadOnly()
    const currentMutable = readStore()
    writeStore({
      ...currentMutable,
      sessions: [
        ...currentMutable.sessions,
        {
          id: 'emp_seat21_readonly',
          name: 'ReadOnly Tester',
          avatar: 'anime-01',
          engine: 'codex',
          cwd: tmpRoot,
          createdAt: Date.now(),
          updatedAt: Date.now(),
        },
      ],
    })
    const roBefore = readStoreReadOnly()

    const recoverRoot = path.join(tmpRoot, 'chats-recover-readonly')
    const setupStore = new ChatCharacterStore(recoverRoot)
    const ch = await setupStore.create({
      name: 'Streaming Char',
      providerId: 'chatgpt',
    })
    await setupStore.appendRound(ch.id, {
      id: 'round_stream_21',
      prompt: 'Test recovery',
      attachments: [],
      assistantText: 'Halfway...',
      status: 'streaming',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    })
    await setupStore.flush()
    setupStore.close()

    const reopenStore = new ChatCharacterStore(recoverRoot)
    const recovered = reopenStore.recoverInterruptedRounds()
    assert.equal(recovered, 1, 'recoverInterruptedRounds should recover 1 streaming round')
    assert.equal(reopenStore.get(ch.id).rounds[0].status, 'interrupted')
    const roAfter = readStoreReadOnly()
    assert.deepEqual(
      roAfter.sessions.map((s) => ({ id: s.id, avatar: s.avatar })),
      roBefore.sessions.map((s) => ({ id: s.id, avatar: s.avatar })),
      'recoverInterruptedRounds must not mutate Core store state',
    )
    await reopenStore.flush()
    reopenStore.close()
    console.log('PASS R2-PRF-01: chats/store.ts uses readStoreReadOnly() and recovers interrupted rounds without mutating Core store')
  }

  // ===========================================================================
  // 4. R2-BLT-01: Monolith LOC Bounds (<= 800 LOC) & Public Barrel Export Parity
  // ===========================================================================
  {
    const monolithTargets = [
      'src/main/chats/relay-engine.ts',
      'src/main/chats/relay-context.ts',
      'src/main/chats/relay-auth.ts',
      'src/main/chats/relay-composer.ts',
      'src/main/chats/relay-sessions.ts',
      'src/main/chats/relay-run-buffers.ts',
      'src/main/chats/relay-prompt-runner.ts',
      'src/main/chats/relay-research.ts',
      'src/main/chats/relay-dispatch.ts',
      'src/main/chats/boards.ts',
      'src/main/chats/board-normalization.ts',
      'src/main/chats/board-history.ts',
      'src/main/chats/board-access.ts',
      'src/main/chats/board-dispatch.ts',
      'src/shared/chats.ts',
      'src/shared/chats-types.ts',
      'src/shared/chats-session-commands.ts',
      'src/shared/chats-commands.ts',
      'src/shared/chats-capabilities.ts',
      'src/shared/chats-provider-profiles.ts',
      'src/shared/chats-mode-catalog.ts',
    ]

    for (const rel of monolithTargets) {
      const content = await fs.readFile(path.join(root, rel), 'utf8')
      const loc = content.split('\n').length
      assert.ok(loc <= 800, `Expected ${rel} <= 800 LOC, got ${loc} LOC`)
    }

    // Verify all required public barrel exports remain intact
    for (const key of [
      'CHAT_PROVIDER_IDS',
      'CHAT_AUTH_PROVIDER_IDS',
      'CHATS_COMMANDS',
      'EMPLOYEE_CHATS_COMMANDS',
      'CHATS_CATEGORY_SCOPES',
      'CHATS_CATEGORY_PRESETS',
      'isRetiredChatProvider',
      'replyDocumentsForRound',
      'replyTextWithCards',
      'mayHaveLateReply',
    ]) {
      assert.ok(key in SharedChats, `src/shared/chats.ts must export ${key}`)
    }
    assert.ok(Array.isArray(SharedChats.CHATS_COMMANDS) && SharedChats.CHATS_COMMANDS.length >= 60)

    for (const key of [
      'NATIVE_WEB_AI_PROVIDER_IDS',
      'UNIFIED_CAPABILITIES',
      'PROVIDER_CAPABILITY_PROFILES',
      'PROVIDER_MODE_CATALOG',
      'CHAT_BOARD_PRESETS',
      'QUICK_DISPATCH_PROVIDER_IDS',
      'getProviderProfile',
      'getProviderModes',
      'resolveProviderMode',
      'detectCharacterModeId',
      'buildProviderSlashCommands',
      'normalizeConnectorKey',
    ]) {
      assert.ok(key in SharedCaps, `src/shared/chats-capabilities.ts must export ${key}`)
    }

    for (const key of [
      'ChatBoardStore',
      'canUseBoard',
      'assertGrantedBoard',
      'readGrantedBoard',
      'boardAccess',
      'validateBoardTargetKeys',
      'resolveBoardTargets',
      'buildBoardView',
      'projectBoardForEmployee',
      'projectBoardTurnForEmployee',
      'syncBoardTurnLive',
      'sendBoardTurn',
      'submitBoardRequest',
      'getBoardRequest',
      'waitForBoardRequest',
      'stopBoardRuns',
      'synthesizeBoardTurn',
      'validateQuickSlots',
      'quickSendBoardTurn',
    ]) {
      assert.ok(key in MainBoards, `src/main/chats/boards.ts must export ${key}`)
    }

    for (const key of [
      'startChatsRuntime',
      'ensureChatsRuntime',
      'stopChatsRuntime',
      'getChatsRuntime',
      'ChatCharacterStore',
      'ChatBoardStore',
      'ChatCategoryStore',
      'RelayEngine',
    ]) {
      assert.ok(key in MainChatsIndex, `src/main/chats/index.ts must export ${key}`)
    }

    console.log('PASS R2-BLT-01: All decomposed Chats modules are <= 800 LOC and preserve 100% public barrel exports')
  }
} finally {
  fsSync.rmSync(tmpRoot, { recursive: true, force: true })
}
