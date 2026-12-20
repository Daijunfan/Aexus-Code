import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import fsSync from 'node:fs'
import fs from 'node:fs/promises'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import vm from 'node:vm'
import { build as esbuild } from 'esbuild'
import { MockExtWsClient } from './e2e-chats/fixtures/mock-ext-ws.mjs'

const require = createRequire(import.meta.url)
const root = path.resolve(import.meta.dirname, '..')
const tmpRoot = fsSync.realpathSync(
  fsSync.mkdtempSync(path.join(os.tmpdir(), 'aexus-seat-r4-06-test-')),
)

const prevEnv = {
  AEXUS_BOT_HOME: process.env.AEXUS_BOT_HOME,
  AEXUS_BOT_HEADLESS: process.env.AEXUS_BOT_HEADLESS,
  AEXUS_BOT_HIDDEN: process.env.AEXUS_BOT_HIDDEN,
  AEXUS_BOT_DISABLE_LOCAL_APP_CREDS: process.env.AEXUS_BOT_DISABLE_LOCAL_APP_CREDS,
}

const isolatedHome = path.join(tmpRoot, 'home')
fsSync.mkdirSync(isolatedHome, { recursive: true })
process.env.AEXUS_BOT_HOME = isolatedHome
process.env.AEXUS_BOT_HEADLESS = '1'
process.env.AEXUS_BOT_HIDDEN = '1'
process.env.AEXUS_BOT_DISABLE_LOCAL_APP_CREDS = '1'

try {
  fsSync.symlinkSync(path.join(root, 'node_modules'), path.join(tmpRoot, 'node_modules'), 'dir')

  // ===========================================================================
  // 1. Static Source Audit & MockExtWsClient Self-Test Gate
  // ===========================================================================
  {
    const relayAuthSrc = fsSync.readFileSync(path.join(root, 'src/main/chats/relay-auth.ts'), 'utf8')
    const loc = relayAuthSrc.endsWith('\n')
      ? relayAuthSrc.split('\n').length - 1
      : relayAuthSrc.split('\n').length
    assert.ok(loc <= 600, `Expected relay-auth.ts <= 600 LOC, got ${loc}`)
    assert.match(relayAuthSrc, /import\s+\{\s*buildViewIife\s*\}\s+from\s+'\.\/native\/js-eval'/)
    assert.doesNotMatch(
      relayAuthSrc,
      /localStorage\.setItem\('userToken',\s*\$\{/,
      'relay-auth.ts must not interpolate rawUserToken via template strings',
    )
    const iifeMatches = relayAuthSrc.match(/buildViewIife\(/g) || []
    assert.equal(iifeMatches.length, 2, `Expected 2 buildViewIife call sites in relay-auth.ts, got ${iifeMatches.length}`)

    const selfTestRes = spawnSync(
      process.execPath,
      [path.join(root, 'test/e2e-chats/fixtures/mock-ext-ws.mjs'), '--self-test'],
      {
        cwd: root,
        env: { ...process.env },
        encoding: 'utf8',
      },
    )
    assert.equal(
      selfTestRes.status,
      0,
      `mock-ext-ws --self-test failed: ${selfTestRes.stderr || selfTestRes.stdout}`,
    )
    assert.match(selfTestRes.stdout, /PASS mock-ext-ws self-test/)
    console.log('PASS 1. relay-auth.ts static buildViewIife audit & mock-ext-ws --self-test passed')
  }

  // Bundle Seat 06 target modules for direct unit & protocol verification
  const entryFile = path.join(tmpRoot, 'seat-r4-06-entry.ts')
  const bundleFile = path.join(tmpRoot, 'seat-r4-06-bundle.cjs')
  await fs.writeFile(
    entryFile,
    `
export { ExtensionBridgeServer, computeRelayClientProof } from ${JSON.stringify(path.join(root, 'src/main/bot-bridge/ext-ws-server.ts'))}
export { setNativeWebHost, getNativeWebHost } from ${JSON.stringify(path.join(root, 'src/main/bot-bridge/native-host.ts'))}
export { hydratePendingDeepSeekToken, syncChromeAuthImpl } from ${JSON.stringify(path.join(root, 'src/main/chats/relay-auth.ts'))}
export { assertSafeEvalScript, buildViewIife } from ${JSON.stringify(path.join(root, 'src/main/chats/native/js-eval.ts'))}
export { getProviderCookieSyncConfig, getAutoSyncProviderIds } from ${JSON.stringify(path.join(root, 'src/main/chats/adapters/providers.ts'))}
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
    ExtensionBridgeServer,
    setNativeWebHost,
    hydratePendingDeepSeekToken,
    syncChromeAuthImpl,
    assertSafeEvalScript,
    getProviderCookieSyncConfig,
    getAutoSyncProviderIds,
  } = require(bundleFile)

  // ===========================================================================
  // 2. MockExtWsClient HMAC Challenge/Ack Handshake vs ExtensionBridgeServer
  // ===========================================================================
  {
    const tokenFile = path.join(tmpRoot, 'bridge', 'ext-bridge-token.json')
    const silentLogger = { log: () => {}, error: () => {} }
    const bridge = new ExtensionBridgeServer({ logger: silentLogger, tokenFile })
    const port = await bridge.listen('127.0.0.1', 0)
    assert.ok(port > 0, `Expected ephemeral port > 0, got ${port}`)

    // (a) Negative test: wrong authToken must NOT mark mockExt.connected = true and must reject before helloAck
    const badClient = new MockExtWsClient({
      port,
      autoReconnect: false,
      authToken: 'f'.repeat(64),
    })
    try {
      await assert.rejects(
        () => badClient.connect({ timeoutMs: 2_000 }),
        /closed before helloAck|failed to connect/i,
      )
      assert.equal(badClient.connected, false, 'Rejected client must never set connected = true')
      assert.equal(bridge.connected, false, 'Bridge must remain disconnected on bad HMAC proof')
      assert.equal(bridge.lastAuthError, 'CHROME_RELAY_AUTH_REQUIRED')
    } finally {
      await badClient.close()
    }

    // (b) Positive test: valid tokenFile authenticates via challenge -> HMAC hello -> helloAck
    const validClient = new MockExtWsClient({
      port,
      autoReconnect: true,
      reconnectDelayMs: 40,
      tokenFile,
    })
    try {
      await validClient.connect({ timeoutMs: 3_000 })
      assert.equal(validClient.connected, true)
      assert.equal(bridge.connected, true)
      assert.equal(bridge.lastAuthError, null)

      // Exercise tab lifecycle, surfaceMode toggle ('task'), injectAndSubmit, and waitForResponse stable epoch
      const created = await bridge.createTab('https://gemini.google.com/app')
      assert.ok(created.tabId >= 100)

      const inspected0 = await bridge.tabOp(created.tabId, 'inspectPage', { adapter: { id: 'gemini' } })
      assert.equal(inspected0.singleSubmit, true)
      assert.equal(inspected0.surfaceMode, 'chat')

      const modeSwitched = await bridge.tabOp(created.tabId, 'toggleTool', {
        adapter: { id: 'gemini' },
        toolIdOrName: 'task',
        enabled: true,
      })
      assert.equal(modeSwitched.surfaceMode, 'task')
      const inspected1 = await bridge.tabOp(created.tabId, 'inspectPage', { adapter: { id: 'gemini' } })
      assert.equal(inspected1.surfaceMode, 'task')

      await bridge.tabOp(created.tabId, 'injectAndSubmit', {
        adapter: { id: 'gemini' },
        prompt: 'Verify HMAC relay bridge',
        files: [],
      })

      const w1 = await bridge.tabOp(created.tabId, 'waitForResponse', {
        adapter: { id: 'gemini' },
      })
      const w2 = await bridge.tabOp(created.tabId, 'waitForResponse', {
        adapter: { id: 'gemini' },
        after: w1.revision,
        waitMs: 50,
      })
      assert.ok(w1.revision && w2.revision)
      assert.equal(
        w1.revision.split(':')[0],
        w2.revision.split(':')[0],
        'waitForResponse revision epoch before first colon must remain stable across polls on the same tab',
      )
      assert.equal(w2.snapshot.isGenerating, false)
      assert.match(w2.snapshot.lastText, /Verify HMAC relay bridge/)

      // Verify disconnect & reconnect re-runs full HMAC handshake
      await validClient.disconnectTemporarily()
      assert.equal(validClient.connected, false)
      await validClient.reconnectNow({ timeoutMs: 3_000 })
      assert.equal(validClient.connected, true)
      assert.equal(bridge.connected, true)
    } finally {
      await validClient.close()
      bridge.close()
    }
    console.log('PASS 2. MockExtWsClient HMAC challenge/helloAck auth, surfaceMode, stable waitForResponse epoch & reconnect verified')
  }

  // ===========================================================================
  // 3. DeepSeek Token Hydration via buildViewIife (hydratePendingDeepSeekToken & syncChromeAuthImpl)
  // ===========================================================================
  {
    const adversarialToken = JSON.stringify({
      value: `ds-tok-"quote"-'single'-\\slash-\nnewline-\u2028LS-\u2029PS-</script><script>throw new Error("breakout")</script>`,
      __version: 1,
    })

    const evalInSandbox = (viewKey, script, storageMap) => {
      assertSafeEvalScript(script)
      assert.equal(script.includes('\u2028'), false, 'Script must escape U+2028')
      assert.equal(script.includes('\u2029'), false, 'Script must escape U+2029')
      assert.equal(/<\/script/i.test(script), false, 'Script must escape </script closing tags')

      let bucket = storageMap.get(viewKey)
      if (!bucket) {
        bucket = new Map()
        storageMap.set(viewKey, bucket)
      }
      const sandbox = vm.createContext({
        localStorage: {
          setItem: (k, v) => bucket.set(String(k), String(v)),
          getItem: (k) => bucket.get(String(k)) ?? null,
        },
      })
      vm.runInContext(script, sandbox)
    }

    // (a) hydratePendingDeepSeekToken on both character-scoped view and pool view
    const executedScripts = []
    const storageByView = new Map()
    const mockHost = {
      isAvailable: () => true,
      hasView: (key) => key === 'deepseek:pool',
      ensureView: async (key, providerId, url) => ({
        key,
        providerId,
        url,
        partition: 'persist:deepseek',
        attached: false,
        createdAt: new Date().toISOString(),
      }),
      executeInView: async (key, script) => {
        executedScripts.push({ key, script })
        evalInSandbox(key, script, storageByView)
        return undefined
      },
      importCookies: async (_pid, cookies) => ({
        imported: cookies.length,
        skipped: 0,
        failed: 0,
        changed: cookies.length,
      }),
      reloadProviderViews: async () => 1,
      getAuthStatus: async (providerId) => ({
        providerId,
        authenticated: true,
        state: 'ready',
        checkedAt: new Date().toISOString(),
      }),
      getActiveViewState: () => null,
    }

    const ctxHydrate = {
      pendingDeepSeekPoolTokenSync: adversarialToken,
    }
    await hydratePendingDeepSeekToken(ctxHydrate, mockHost, 'char_1')
    assert.equal(
      ctxHydrate.pendingDeepSeekPoolTokenSync,
      adversarialToken,
      'Character-scoped hydration must keep pendingDeepSeekPoolTokenSync until pool view hydrates',
    )
    assert.equal(storageByView.get('deepseek:char_1')?.get('userToken'), adversarialToken)

    await hydratePendingDeepSeekToken(ctxHydrate, mockHost)
    assert.equal(
      ctxHydrate.pendingDeepSeekPoolTokenSync,
      null,
      'Pool hydration must clear pendingDeepSeekPoolTokenSync',
    )
    assert.equal(storageByView.get('deepseek:pool')?.get('userToken'), adversarialToken)

    // (b) syncChromeAuthImpl when deepseek:pool view is active
    storageByView.clear()
    executedScripts.length = 0
    let syncedDriverToken = null
    setNativeWebHost(mockHost)
    try {
      const syncCtx = {
        _bindAuthListeners: () => {},
        resolveAutoSyncProviderIds: () => getAutoSyncProviderIds(),
        resolveCookieSyncConfig: (pid) => getProviderCookieSyncConfig(pid),
        chromeAuthSyncFlights: new Map(),
        chromeAuthSyncLastAt: new Map(),
        nativeAuthCache: new Map(),
        states: new Map(),
        nativeDrivers: new Map([
          [
            'deepseek',
            {
              clearAuthCache: () => {},
              setSyncedToken: (tok) => {
                syncedDriverToken = tok
              },
              checkAuth: async () => ({
                providerId: 'deepseek',
                authenticated: true,
                state: 'ready',
                checkedAt: new Date().toISOString(),
              }),
            },
          ],
        ]),
        extBridge: {
          connected: true,
          getCookies: async () => ({
            cookies: [
              {
                name: 'ds_session_id',
                value: 'sess_123',
                domain: '.deepseek.com',
                path: '/',
                secure: true,
                httpOnly: true,
                sameSite: 'Lax',
                hostOnly: false,
                session: false,
              },
            ],
            count: 1,
            localStorage: {
              userToken: adversarialToken,
            },
          }),
        },
        emitEvent: () => {},
      }

      const syncRes = await syncChromeAuthImpl(syncCtx, 'deepseek', { auto: false })
      // Wait a microtask tick for the fire-and-forget void host.executeInView(...).then(...)
      await new Promise((r) => setTimeout(r, 20))
      assert.equal(syncRes.ok, true)
      assert.equal(syncRes.results.deepseek.authenticated, true)
      assert.equal(syncedDriverToken, adversarialToken)
      assert.equal(storageByView.get('deepseek:pool')?.get('userToken'), adversarialToken)
      assert.equal(syncCtx.pendingDeepSeekPoolTokenSync, null)
      assert.equal(executedScripts.length, 1)
    } finally {
      setNativeWebHost(null)
    }
    console.log('PASS 3. DeepSeek token hydration via buildViewIife escapes quotes/newlines/U+2028/U+2029/</script> cleanly')
  }

  // ===========================================================================
  // 4. 10x Stress Runs of runtime-lock Contender Race (0 Unhandled EPIPE)
  // ===========================================================================
  {
    const lockWorkerBundle = path.join(tmpRoot, 'lock-worker-r4-06.cjs')
    await esbuild({
      stdin: {
        resolveDir: root,
        loader: 'ts',
        contents: `
          import { acquireRuntimeLock, acquireRuntimeLockAsync } from './src/main/runtime-lock'
          const mode = process.argv[2]
          const homeDir = process.argv[3]
          const socketPath = process.argv[4]
          ;(async () => {
            try {
              const release = mode === 'async'
                ? await acquireRuntimeLockAsync({ homeDir, socketPath, probeTimeoutMs: 300 })
                : acquireRuntimeLock({ homeDir, socketPath, probeTimeoutMs: 300 })
              process.stdout.write('ACQUIRED\\n')
              process.stdin.resume()
              process.stdin.once('data', () => {
                release()
                process.exit(0)
              })
            } catch (err: any) {
              process.stdout.write('REJECTED:' + String(err?.message ?? err) + '\\n')
              process.exit(2)
            }
          })()
        `,
      },
      outfile: lockWorkerBundle,
      bundle: true,
      platform: 'node',
      format: 'cjs',
      external: ['electron'],
      define: { __AGENTS_PROJECT_ROOT__: JSON.stringify(root) },
      logLevel: 'silent',
    })

    let uncaughtErrors = 0
    const onUncaught = () => {
      uncaughtErrors += 1
    }
    process.on('uncaughtException', onUncaught)

    const runContender = (mode, homeDir, socketPath) =>
      new Promise((resolve) => {
        const child = spawn(process.execPath, [lockWorkerBundle, mode, homeDir, socketPath], {
          env: { ...process.env, AEXUS_BOT_HOME: homeDir },
          stdio: ['pipe', 'pipe', 'pipe'],
        })
        child.stdin.on('error', () => {})
        let out = ''
        let err = ''
        child.stdout.on('data', (d) => {
          out += d.toString('utf8')
          if (out.includes('\n')) {
            resolve({ child, line: out.split('\n')[0].trim(), stderr: () => err })
          }
        })
        child.stderr.on('data', (d) => {
          err += d.toString('utf8')
        })
        child.on('exit', (code) => {
          if (!out.includes('\n')) {
            resolve({ child, line: `EXIT:${code}:${err.trim()}`, stderr: () => err })
          }
        })
      })

    try {
      for (const mode of ['sync', 'async']) {
        for (let round = 0; round < 10; round++) {
          const raceHome = path.join(tmpRoot, `lock-stress-${mode}-${round}`)
          const raceSock = path.join(raceHome, 'agents.sock')
          fsSync.mkdirSync(raceHome, { recursive: true, mode: 0o700 })
          fsSync.writeFileSync(
            path.join(raceHome, 'runtime.lock'),
            JSON.stringify({ pid: 999991, host: os.hostname(), nonce: `stale-${mode}-${round}` }),
            { mode: 0o600 },
          )

          const results = await Promise.all([
            runContender(mode, raceHome, raceSock),
            runContender(mode, raceHome, raceSock),
            runContender(mode, raceHome, raceSock),
          ])
          const winners = results.filter((r) => r.line === 'ACQUIRED')
          const losers = results.filter((r) => r.line.startsWith('REJECTED:'))
          try {
            assert.equal(winners.length, 1, `[${mode} round ${round}] Expected 1 winner, got ${results.map((r) => r.line).join(' | ')}`)
            assert.equal(losers.length, 2)
          } finally {
            for (const r of results) {
              r.child.stdin.on('error', () => {})
              if (r.line === 'ACQUIRED' && r.child.exitCode === null) {
                r.child.stdin.write('release\n')
              }
              if (r.child.exitCode === null) {
                await new Promise((res) => r.child.once('exit', res))
              }
            }
          }
          assert.equal(fsSync.existsSync(path.join(raceHome, 'runtime.lock')), false)
        }
      }
      assert.equal(uncaughtErrors, 0, 'Expected 0 EPIPE / uncaught errors across 20 stress rounds')
    } finally {
      process.off('uncaughtException', onUncaught)
    }
    console.log('PASS 4. 20x (10 sync + 10 async, 3 contenders each) runtime-lock stress runs passed with 0 EPIPE')
  }

  console.log('ALL SEAT-R4-06 CHECKS PASSED')
} finally {
  for (const [k, v] of Object.entries(prevEnv)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  fsSync.rmSync(tmpRoot, { recursive: true, force: true })
}
