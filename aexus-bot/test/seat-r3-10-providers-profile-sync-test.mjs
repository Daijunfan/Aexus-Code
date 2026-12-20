import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fsSync from 'node:fs'
import fs from 'node:fs/promises'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { build as esbuild } from 'esbuild'

const require = createRequire(import.meta.url)
const root = path.resolve(import.meta.dirname, '..')
const tmpRoot = fsSync.realpathSync(
  fsSync.mkdtempSync(path.join(os.tmpdir(), 'aexus-seat-r3-10-test-')),
)

const isolatedHome = path.join(tmpRoot, 'home')
fsSync.mkdirSync(isolatedHome, { recursive: true })
process.env.AEXUS_BOT_HOME = isolatedHome
process.env.AEXUS_BOT_HEADLESS = '1'
process.env.AEXUS_BOT_HIDDEN = '1'
process.env.AEXUS_BOT_DISABLE_LOCAL_APP_CREDS = '1'

function countLoc(relPath) {
  const raw = fsSync.readFileSync(path.join(root, relPath), 'utf8')
  const lines = raw.split('\n')
  return raw.endsWith('\n') ? lines.length - 1 : lines.length
}

try {
  fsSync.symlinkSync(path.join(root, 'node_modules'), path.join(tmpRoot, 'node_modules'), 'dir')

  // ===========================================================================
  // 1. Module LOC & Architecture Cycle Gate
  // ===========================================================================
  {
      const providerFiles = [
      'src/main/chats/adapters/providers.ts',
      'src/main/chats/adapters/providers-primary.ts',
      'src/main/chats/adapters/providers-global.ts',
      'src/main/chats/adapters/providers-cn.ts',
      'src/main/chats/profile-sync.ts',
      'src/main/chats/relay-auth.ts',
    ]
    for (const rel of providerFiles) {
      const loc = countLoc(rel)
      assert.ok(loc <= 600, `Expected ${rel} <= 600 LOC, got ${loc}`)
    }
    assert.ok(
      countLoc('src/main/chats/adapters/providers.ts') <= 120,
      `Expected providers.ts <= 120 LOC, got ${countLoc('src/main/chats/adapters/providers.ts')}`,
    )

    const archRes = spawnSync(
      process.execPath,
      [path.join(root, 'test/architecture-boundaries-test.mjs')],
      {
        cwd: root,
        env: { ...process.env },
        encoding: 'utf8',
      },
    )
    assert.equal(archRes.status, 0, `architecture-boundaries-test failed: ${archRes.stderr || archRes.stdout}`)
    const parsedArch = JSON.parse(archRes.stdout.trim())
    assert.deepEqual(parsedArch.after.cycles, [], 'Expected zero runtime cycles')
    console.log('PASS 1. providers*.ts <= 600 LOC and architecture-boundaries reports cycles: []')
  }

  // Bundle Seat 10 modules for unit & integration verification
  const entryFile = path.join(tmpRoot, 'seat-r3-10-entry.ts')
  const bundleFile = path.join(tmpRoot, 'seat-r3-10-bundle.cjs')
  await fs.writeFile(
    entryFile,
    `
export * as ProvidersMod from ${JSON.stringify(path.join(root, 'src/main/chats/adapters/providers.ts'))}
export * as AdaptersIndex from ${JSON.stringify(path.join(root, 'src/main/chats/adapters/index.ts'))}
export * as ProfileSync from ${JSON.stringify(path.join(root, 'src/main/chats/profile-sync.ts'))}
export * as RelayAuth from ${JSON.stringify(path.join(root, 'src/main/chats/relay-auth.ts'))}
export { RelayEngine } from ${JSON.stringify(path.join(root, 'src/main/chats/relay-engine.ts'))}
export { ChatCharacterStore } from ${JSON.stringify(path.join(root, 'src/main/chats/store.ts'))}
export { getChatsConfig } from ${JSON.stringify(path.join(root, 'src/main/chats/config.ts'))}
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
    ProvidersMod,
    AdaptersIndex,
    ProfileSync,
    RelayAuth,
    RelayEngine,
    ChatCharacterStore,
    getChatsConfig,
  } = require(bundleFile)

  // ===========================================================================
  // 2. Provider Order & Sync Config Parity
  // ===========================================================================
  {
    const expectedIds = [
      'gemini',
      'chatgpt',
      'grok',
      'deepseek',
      'doubao',
      'qwen',
      'claude_code',
      'claude',
      'kimi',
      'perplexity',
      'aistudio',
    ]
    assert.deepEqual(
      ProvidersMod.PROVIDERS.map((p) => p.id),
      expectedIds,
      'PROVIDERS array must preserve exact 11-item original sequence',
    )
    assert.deepEqual(
      AdaptersIndex.PROVIDERS.map((p) => p.id),
      expectedIds,
      'adapters/index.ts PROVIDERS re-export must match',
    )
    assert.deepEqual(
      AdaptersIndex.getProviderAdapters(null, false).map((p) => p.id),
      expectedIds.filter((id) => id !== 'perplexity' && id !== 'aistudio'),
      'getProviderAdapters(null, false) must return active non-retired providers in exact sequence',
    )

    const syncKeys = Object.keys(ProvidersMod.PROVIDER_SYNC_CONFIG)
    assert.equal(syncKeys.length, 10, `Expected 10 PROVIDER_SYNC_CONFIG keys, got ${syncKeys.length}`)
    assert.deepEqual(syncKeys, [
      'gemini',
      'chatgpt',
      'grok',
      'deepseek',
      'doubao',
      'qwen',
      'claude',
      'kimi',
      'dots',
      'grokbot',
    ])

    const dotsSync = ProvidersMod.getProviderCookieSyncConfig('dots')
    assert.ok(dotsSync, 'dots sync config must exist')
    assert.equal(dotsSync.providerId, 'dots')
    assert.equal(dotsSync.partitionId, 'chatgpt')
    assert.equal(dotsSync.autoSyncEnabled, false)
    assert.deepEqual(dotsSync.cookieSyncDomains, ['chatgpt.com', 'openai.com', 'auth.openai.com'])

    const autoIds = ProvidersMod.getAutoSyncProviderIds()
    assert.deepEqual(autoIds, [
      'gemini',
      'chatgpt',
      'grok',
      'deepseek',
      'doubao',
      'qwen',
      'claude',
      'kimi',
      'grokbot',
    ])
    console.log('PASS 2. PROVIDERS 11-item order and PROVIDER_SYNC_CONFIG parity verified')
  }

  // ===========================================================================
  // 3. parseChromeLocalStateProfiles & discoverChromeProfileSync Parity
  // ===========================================================================
  {
    const {
      parseChromeLocalStateProfiles,
      discoverChromeProfileSync,
      discoverChromeProfile,
    } = ProfileSync

    assert.equal(typeof parseChromeLocalStateProfiles, 'function')
    assert.equal(typeof discoverChromeProfileSync, 'function')

    // (a) Auto-discovered Default profile & (b) Explicit targetEmail matching Profile 2
    const chromeDirValid = path.join(tmpRoot, 'chrome-valid')
    await fs.mkdir(chromeDirValid, { recursive: true })
    const validRaw = JSON.stringify({
      profile: {
        info_cache: {
          Default: { name: 'Isolated Default', user_name: 'isolated-test@example.com', gaia_id: 'g-1' },
          'Profile 2': { name: 'Team Two', user_name: 'team2@example.com', gaia_id: 'g-2' },
        },
      },
    })
    await fs.writeFile(path.join(chromeDirValid, 'Local State'), validRaw, 'utf8')

    const syncAuto = discoverChromeProfileSync(chromeDirValid)
    const asyncAuto = await discoverChromeProfile(chromeDirValid)
    assert.deepEqual(syncAuto, asyncAuto)
    assert.equal(syncAuto.profileDir, 'Default')
    assert.equal(syncAuto.matchedEmail, 'isolated-test@example.com')
    assert.equal(syncAuto.foundExactMatch, false)
    assert.equal(syncAuto.profiles.length, 2)

    const syncTarget = discoverChromeProfileSync(chromeDirValid, 'TEAM2@EXAMPLE.COM')
    const asyncTarget = await discoverChromeProfile(chromeDirValid, 'TEAM2@EXAMPLE.COM')
    assert.deepEqual(syncTarget, asyncTarget)
    assert.equal(syncTarget.profileDir, 'Profile 2')
    assert.equal(syncTarget.matchedEmail, 'team2@example.com')
    assert.equal(syncTarget.foundExactMatch, true)
    assert.deepEqual(parseChromeLocalStateProfiles(validRaw, 'team2@example.com'), syncTarget)

    // (c) Missing Local State
    const chromeDirMissing = path.join(tmpRoot, 'chrome-missing')
    await fs.mkdir(chromeDirMissing, { recursive: true })
    const syncMissing = discoverChromeProfileSync(chromeDirMissing)
    const asyncMissing = await discoverChromeProfile(chromeDirMissing)
    assert.equal(syncMissing.profileDir, 'Default')
    assert.equal(syncMissing.matchedEmail, null)
    assert.deepEqual(syncMissing.profiles, [])
    assert.ok(syncMissing.error && syncMissing.error.includes('Unable to read Local State'))
    assert.equal(asyncMissing.matchedEmail, null)
    assert.deepEqual(asyncMissing.profiles, [])
    assert.ok(asyncMissing.error && asyncMissing.error.includes('Unable to read Local State'))

    // (d) Corrupt JSON & non-object root
    const chromeDirCorrupt = path.join(tmpRoot, 'chrome-corrupt')
    await fs.mkdir(chromeDirCorrupt, { recursive: true })
    await fs.writeFile(path.join(chromeDirCorrupt, 'Local State'), '{broken-json', 'utf8')
    const syncCorrupt = discoverChromeProfileSync(chromeDirCorrupt)
    const asyncCorrupt = await discoverChromeProfile(chromeDirCorrupt)
    assert.deepEqual(syncCorrupt, asyncCorrupt)
    assert.equal(syncCorrupt.matchedEmail, null)
    assert.deepEqual(syncCorrupt.profiles, [])
    assert.ok(syncCorrupt.error && syncCorrupt.error.includes('Invalid Local State JSON'))

    const nonObjectParsed = parseChromeLocalStateProfiles('null')
    assert.equal(nonObjectParsed.matchedEmail, null)
    assert.deepEqual(nonObjectParsed.profiles, [])
    assert.ok(nonObjectParsed.error && nonObjectParsed.error.includes('Invalid Local State JSON'))

    // (e) Empty chromeUserDataDir
    const syncEmptyDir = discoverChromeProfileSync('')
    const asyncEmptyDir = await discoverChromeProfile('')
    assert.deepEqual(syncEmptyDir, asyncEmptyDir)
    assert.equal(syncEmptyDir.matchedEmail, null)
    assert.deepEqual(syncEmptyDir.profiles, [])
    assert.ok(syncEmptyDir.error)

    console.log('PASS 3. parseChromeLocalStateProfiles & discoverChromeProfileSync match async discovery')
  }

  // ===========================================================================
  // 4. Synchronous Precedence Matrix in RelayEngine Status & Providers Snapshots
  // ===========================================================================
  {
    const chromeMatrixDir = path.join(tmpRoot, 'chrome-matrix')
    await fs.mkdir(chromeMatrixDir, { recursive: true })
    await fs.writeFile(
      path.join(chromeMatrixDir, 'Local State'),
      JSON.stringify({
        profile: {
          info_cache: {
            Default: { name: 'Primary', user_name: 'isolated-test@example.com' },
            'Profile 2': { name: 'Secondary', user_name: 'profile2@example.com' },
          },
        },
      }),
      'utf8',
    )

    const withEngine = async (configOverrides, fn) => {
      const chatsRootDir = fsSync.mkdtempSync(path.join(tmpRoot, 'chats-root-'))
      const baseCfg = getChatsConfig({
        chatsRootDir,
        chromeUserDataDir: chromeMatrixDir,
        accountEmail: '',
        chromeProfile: null,
        fixtureMode: true,
      })
      const cfg = { ...baseCfg, ...configOverrides }
      const store = new ChatCharacterStore(cfg.chatsRootDir)
      const engine = new RelayEngine(cfg, store)
      try {
        await fn(engine)
      } finally {
        await engine.stop().catch(() => {})
        await store.flush().catch(() => {})
        store.close()
      }
    }

    // Case A: Unset accountEmail & chromeProfile with valid Local State
    await withEngine({ accountEmail: '', chromeProfile: null }, async (engine) => {
      const status = engine.getStatusSnapshot()
      const providers = engine.getProvidersSnapshot()
      assert.equal(status.accountEmail, 'isolated-test@example.com')
      assert.equal(status.profileDir, 'Default')
      assert.equal(providers.accountEmail, 'isolated-test@example.com')
    })

    // Case B: Explicit accountEmail matching Profile 2 with unset chromeProfile
    await withEngine({ accountEmail: 'profile2@example.com', chromeProfile: null }, async (engine) => {
      const status = engine.getStatusSnapshot()
      const providers = engine.getProvidersSnapshot()
      assert.equal(status.accountEmail, 'profile2@example.com')
      assert.equal(status.profileDir, 'Profile 2')
      assert.equal(providers.accountEmail, 'profile2@example.com')
    })

    // Case C: Explicit chromeProfile: 'Profile 9' overrides profileDir
    await withEngine(
      { accountEmail: 'profile2@example.com', chromeProfile: 'Profile 9' },
      async (engine) => {
        const status = engine.getStatusSnapshot()
        const providers = engine.getProvidersSnapshot()
        assert.equal(status.accountEmail, 'profile2@example.com')
        assert.equal(status.profileDir, 'Profile 9')
        assert.equal(providers.accountEmail, 'profile2@example.com')
      },
    )

    // Case D: Missing Local State with unset overrides -> returns '' for both
    const emptyChromeDir = path.join(tmpRoot, 'chrome-no-local-state')
    await fs.mkdir(emptyChromeDir, { recursive: true })
    await withEngine(
      { chromeUserDataDir: emptyChromeDir, accountEmail: '', chromeProfile: null },
      async (engine) => {
        const status = engine.getStatusSnapshot()
        const providers = engine.getProvidersSnapshot()
        assert.equal(status.accountEmail, '')
        assert.equal(status.profileDir, '')
        assert.equal(providers.accountEmail, '')
      },
    )

    // Case E: Empty chromeUserDataDir ('') preserves explicit overrides or ''
    await withEngine(
      { chromeUserDataDir: '', accountEmail: '', chromeProfile: null },
      async (engine) => {
        const status = engine.getStatusSnapshot()
        const providers = engine.getProvidersSnapshot()
        assert.equal(status.accountEmail, '')
        assert.equal(status.profileDir, '')
        assert.equal(providers.accountEmail, '')
      },
    )
    await withEngine(
      { chromeUserDataDir: '', accountEmail: 'manual@example.com', chromeProfile: 'Profile 5' },
      async (engine) => {
        const status = engine.getStatusSnapshot()
        const providers = engine.getProvidersSnapshot()
        assert.equal(status.accountEmail, 'manual@example.com')
        assert.equal(status.profileDir, 'Profile 5')
        assert.equal(providers.accountEmail, 'manual@example.com')
      },
    )

    console.log('PASS 4. Synchronous RelayEngine status/providers profile precedence matrix verified')

    // Case F: refreshProviders(id) closes temporary 'info-' + id tab in finally block
    const closedTabs = []
    const openedTabs = []
    const mockExtBridge = {
      connected: true,
      boundPort: 19599,
      async createTab(url) {
        const tabId = 500 + openedTabs.length
        openedTabs.push({ tabId, url })
        return { tabId, windowId: 1 }
      },
      async closeTab(tabId) {
        closedTabs.push(tabId)
      },
      async tabOp(_tabId, op) {
        if (op === 'inspectPage') {
          return {
            url: 'https://chatgpt.com/',
            title: 'ChatGPT',
            bodyText: '',
            hasTurnstile: false,
            hasInput: true,
            hasLoginPrompt: false,
            hasLoggedInMarker: true,
            hasLocalStorageAuth: true,
            readyState: 'complete',
          }
        }
        return {}
      },
    }
    {
      const chatsRootDir = fsSync.mkdtempSync(path.join(tmpRoot, 'chats-refresh-close-'))
      const cfg = getChatsConfig({
        chatsRootDir,
        chromeUserDataDir: chromeMatrixDir,
        fixtureMode: false,
      })
      const store = new ChatCharacterStore(cfg.chatsRootDir)
      const engine = new RelayEngine(cfg, store, { extBridge: mockExtBridge })
      try {
        const snapBefore = engine.getStatusSnapshot()
        assert.equal(snapBefore.mode, 'chrome_extension')
        assert.equal(snapBefore.relayMode, 'chrome_extension')
        const snap = await engine.refreshProviders('chatgpt')
        assert.equal(snap.accountEmail, 'isolated-test@example.com')
        assert.equal(snap.providers.find((p) => p.id === 'chatgpt')?.status, 'ready')
        assert.equal(openedTabs.length, 1)
        assert.deepEqual(closedTabs, [openedTabs[0].tabId], 'refreshProviders must close info-chatgpt tab')
        mockExtBridge.connected = false
        const snapDisconnected = engine.getStatusSnapshot()
        assert.equal(snapDisconnected.mode, 'waiting_extension')
        assert.equal(snapDisconnected.relayMode, 'chrome_extension')
      } finally {
        await engine.stop().catch(() => {})
        await store.flush().catch(() => {})
        store.close()
      }
    }
    console.log('PASS 5. refreshProviders(id) closes temporary info-<id> inspection tab')

    // Case G: inspectPageWithState normalizes singleSubmit for non-Chrome-origin mock peers while failing closed for chrome-extension:// origins
    {
      const chatgptAdapter = ProvidersMod.PROVIDERS.find((p) => p.id === 'chatgpt')
      const baseInspect = {
        url: 'https://chatgpt.com/',
        title: 'ChatGPT',
        bodyText: '',
        hasTurnstile: false,
        hasInput: true,
        matchedInput: '#prompt-textarea',
        hasLoginPrompt: false,
        matchedLogin: null,
        hasLoggedInMarker: true,
        readyState: 'complete',
      }
      const makeCtx = (extBridge, inspectOverride = {}) => ({
        extBridge,
        states: new Map(),
        emitEvent: () => {},
        pages: {
          inspect: async () => ({ ...baseInspect, ...inspectOverride }),
        },
      })

      const mockPeerRes = await RelayAuth.inspectPageWithState(
        makeCtx({ connected: true }),
        async () => ({}),
        chatgptAdapter,
      )
      assert.equal(mockPeerRes.singleSubmit, true, 'Mock non-origin WS peer should default singleSubmit to true')

      const explicitFalseRes = await RelayAuth.inspectPageWithState(
        makeCtx({ connected: true }, { singleSubmit: false }),
        async () => ({}),
        chatgptAdapter,
      )
      assert.equal(explicitFalseRes.singleSubmit, false, 'Explicit singleSubmit: false must be preserved')

      const realChromeStaleRes = await RelayAuth.inspectPageWithState(
        makeCtx({ connected: true, peer: { origin: 'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' } }),
        async () => ({}),
        chatgptAdapter,
      )
      assert.equal(
        realChromeStaleRes.singleSubmit,
        undefined,
        'Real chrome-extension:// peer omitting singleSubmit must remain undefined (fail closed)',
      )
      console.log('PASS 6. inspectPageWithState preserves Chrome extension singleSubmit guard and mock WS compatibility')
    }
  }

  console.log('ALL SEAT-R3-10 CHECKS PASSED')
} finally {
  fsSync.rmSync(tmpRoot, { recursive: true, force: true })
}
