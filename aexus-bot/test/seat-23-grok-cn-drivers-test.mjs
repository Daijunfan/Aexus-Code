import assert from 'node:assert/strict'
import fsSync from 'node:fs'
import fs from 'node:fs/promises'
import http from 'node:http'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import vm from 'node:vm'
import { build as esbuild } from 'esbuild'

const require = createRequire(import.meta.url)
const root = path.resolve(import.meta.dirname, '..')
const tmpRoot = fsSync.realpathSync(
  fsSync.mkdtempSync(path.join(os.tmpdir(), 'aexus-seat-23-test-')),
)

// Strict isolated AEXUS_BOT_HOME: zero real user state touched, zero visible UI windows.
const isolatedHome = path.join(tmpRoot, 'home')
fsSync.mkdirSync(isolatedHome, { recursive: true })
process.env.AEXUS_BOT_HOME = isolatedHome
process.env.AEXUS_BOT_HEADLESS = '1'
process.env.AEXUS_BOT_DISABLE_LOCAL_APP_CREDS = '1'

const SEAT_23_FILES = [
  'grok-driver.ts',
  'grok-protocol.ts',
  'grok-send.ts',
  'grok-view-scripts.ts',
  'deepseek-driver.ts',
  'deepseek-protocol.ts',
  'deepseek-send.ts',
  'qwen-driver.ts',
  'qwen-protocol.ts',
  'claude-driver.ts',
  'claude-protocol.ts',
  'claude-code-driver.ts',
  'claude-code-protocol.ts',
  'kimi-driver.ts',
  'kimi-protocol.ts',
  'doubao-driver.ts',
  'doubao-protocol.ts',
]

try {
  fsSync.symlinkSync(path.join(root, 'node_modules'), path.join(tmpRoot, 'node_modules'), 'dir')

  const entryFile = path.join(tmpRoot, 'seat23-entry.ts')
  const bundleFile = path.join(tmpRoot, 'seat23-bundle.cjs')
  await fs.writeFile(
    entryFile,
    `
export {
  GrokNativeDriver,
  isCloudflareChallengeResponse,
  extractGrokConversationId,
  buildGrokUrl,
} from ${JSON.stringify(path.join(root, 'src/main/chats/native/grok-driver.ts'))}
export {
  buildGrokPrepareViewScript,
  buildGrokClickMentionScript,
  buildGrokRemoveTrailingDraftScript,
  buildGrokSubmitViewScript,
  buildGrokPollViewSnapshotScript,
  GROK_ACTION_RESPONSE_EVAL_SCRIPT,
} from ${JSON.stringify(path.join(root, 'src/main/chats/native/grok-view-scripts.ts'))}
export {
  DeepSeekNativeDriver,
  extractDeepSeekSessionId,
  buildDeepSeekUrl,
  parseDeepSeekUserToken,
  createDeepSeekSseStateParser,
} from ${JSON.stringify(path.join(root, 'src/main/chats/native/deepseek-driver.ts'))}
export {
  buildDeepSeekToggleToolsScript,
} from ${JSON.stringify(path.join(root, 'src/main/chats/native/deepseek-send.ts'))}
export {
  QwenNativeDriver,
  extractQwenSessionId,
  buildQwenUrl,
  parseQwenSsePayload,
} from ${JSON.stringify(path.join(root, 'src/main/chats/native/qwen-driver.ts'))}
export {
  ClaudeNativeDriver,
  extractClaudeConversationId,
  buildClaudeUrl,
  parseClaudeSsePayload,
} from ${JSON.stringify(path.join(root, 'src/main/chats/native/claude-driver.ts'))}
export {
  ClaudeCodeNativeDriver,
} from ${JSON.stringify(path.join(root, 'src/main/chats/native/claude-code-driver.ts'))}
export {
  KimiNativeDriver,
  extractKimiChatId,
  buildKimiUrl,
  parseKimiStreamPayload,
} from ${JSON.stringify(path.join(root, 'src/main/chats/native/kimi-driver.ts'))}
export {
  DoubaoNativeDriver,
  extractDoubaoConversationId,
  buildDoubaoUrl,
  parseDoubaoSsePayload,
} from ${JSON.stringify(path.join(root, 'src/main/chats/native/doubao-driver.ts'))}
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

  const mod = require(bundleFile)

  // =========================================================================
  // 1. R2-BLT-01: LOC Bounds (<= 700 / <= 800 LOC) & Backward-Compatible Exports
  // =========================================================================
  {
    const nativeDir = path.join(root, 'src/main/chats/native')
    for (const file of SEAT_23_FILES) {
      const fullPath = path.join(nativeDir, file)
      const src = await fs.readFile(fullPath, 'utf8')
      const lineCount = src.split('\n').length
      assert.ok(
        lineCount <= 700,
        `Expected ${file} <= 700 LOC (and <= 800 LOC), got ${lineCount} LOC`,
      )
      assert.equal(
        /\$\{JSON\.stringify\(/.test(src),
        false,
        `Expected zero raw \${JSON.stringify(...)} template interpolation in ${file}`,
      )
    }

    assert.equal(mod.isCloudflareChallengeResponse(403, { 'cf-mitigated': 'challenge' }, ''), true)
    assert.equal(mod.isCloudflareChallengeResponse(503, {}, 'Just a moment...'), true)
    assert.equal(mod.isCloudflareChallengeResponse(200, {}, 'Just a moment...'), false)
    assert.equal(mod.extractGrokConversationId('https://grok.com/c/conv_12345678'), 'conv_12345678')
    assert.equal(mod.buildGrokUrl('conv_12345678'), 'https://grok.com/c/conv_12345678')

    assert.equal(mod.extractDeepSeekSessionId('https://chat.deepseek.com/a/chat/s/ds_abcdef12'), 'ds_abcdef12')
    assert.equal(mod.buildDeepSeekUrl('ds_abcdef12'), 'https://chat.deepseek.com/a/chat/s/ds_abcdef12')
    assert.equal(mod.parseDeepSeekUserToken('{"value":"tok_xyz"}'), 'tok_xyz')

    assert.equal(mod.extractQwenSessionId('https://www.qianwen.com/chat/qw_12345678'), 'qw_12345678')
    assert.equal(mod.buildQwenUrl('qw_12345678'), 'https://www.qianwen.com/chat/qw_12345678')

    assert.equal(mod.extractClaudeConversationId('https://claude.ai/chat/11111111-2222-3333-4444-555555555555'), '11111111-2222-3333-4444-555555555555')
    assert.equal(mod.extractKimiChatId('https://www.kimi.com/chat/kimi_session_01'), 'kimi_session_01')
    assert.equal(mod.extractDoubaoConversationId('https://www.doubao.com/chat/38450452575299842'), '38450452575299842')

    const claudeSt = { text: '', thinking: '', citations: new Map(), done: false }
    mod.parseClaudeSsePayload(JSON.stringify({ type: 'content_block_delta', delta: { type: 'text_delta', text: 'ok' } }), claudeSt)
    assert.equal(claudeSt.text, 'ok')

    const kimiSt = { text: '', thinking: '', citations: new Map(), imageUrls: new Set(), done: false }
    mod.parseKimiStreamPayload(JSON.stringify({ event: 'cmpl', text: 'kimi-ok' }), kimiSt)
    assert.equal(kimiSt.text, 'kimi-ok')

    const doubaoSt = { text: '', thinking: '', citations: new Map(), imageUrls: new Set(), done: false }
    mod.parseDoubaoSsePayload(JSON.stringify({ delta: 'doubao-ok', is_finish: true }), doubaoSt)
    assert.equal(doubaoSt.text, 'doubao-ok')
    assert.equal(doubaoSt.done, true)

    console.log('PASS R2-BLT-01: All 17 Seat-23 driver/protocol modules are <= 700 LOC and preserve all exports')
  }

  // =========================================================================
  // 2. R2-SEC-08: Adversarial executeInView Safety Across All WebView Drivers
  // =========================================================================
  {
    const adversarialPrompt = [
      'Explain `template` literal breakout:',
      '${globalThis.__PWNED__ = (globalThis.__PWNED__ || 0) + 1}',
      '</script><script>globalThis.__PWNED__ = 999</script>',
      'LineSep:\u2028ParagraphSep:\u2029Quotes:"double" \'single\' \\backslash\\',
    ].join('\n')
    const adversarialToken = 'djf-mac`${globalThis.__PWNED__=1}`</script>\u2028\u2029'

    // 2a. Direct VM execution test on generated scripts: verify syntactic validity, zero breakout, and exact argument fidelity
    const sandboxSubmitted = { textValue: '' }
    const fakeInput = {
      tagName: 'TEXTAREA',
      isContentEditable: false,
      value: '',
      getBoundingClientRect: () => ({ width: 200, height: 48 }),
      focus: () => {},
      select: () => {},
      dispatchEvent: (ev) => {
        if (ev?.type === 'input') sandboxSubmitted.textValue = fakeInput.value
      },
      closest: () => null,
    }
    const fakeSendBtn = {
      disabled: false,
      innerText: 'Send',
      getBoundingClientRect: () => ({ width: 32, height: 32 }),
      getAttribute: () => '',
      click: () => {
        sandboxSubmitted.clicked = true
      },
    }
    const vmSandbox = {
      __PWNED__: 0,
      location: { href: 'https://grok.com/c/sec_test_1', pathname: '/c/sec_test_1' },
      window: {
        getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1', color: '', backgroundColor: '' }),
        getSelection: () => ({ removeAllRanges() {}, addRange() {} }),
      },
      HTMLTextAreaElement: { prototype: {} },
      HTMLInputElement: { prototype: {} },
      Event: class Event {
        constructor(type) { this.type = type }
      },
      KeyboardEvent: class KeyboardEvent {
        constructor(type, init) { this.type = type; this.key = init?.key }
      },
      setTimeout,
      clearTimeout,
      document: {
        title: 'Grok',
        body: { innerText: 'Ready' },
        dispatchEvent: () => {},
        querySelector: (sel) => (String(sel).includes('textarea') ? fakeInput : null),
        querySelectorAll: (sel) => {
          const s = String(sel)
          if (s.includes('submit') || s.includes('Send')) return [fakeSendBtn]
          return []
        },
      },
    }

    const submitScript = mod.buildGrokSubmitViewScript(adversarialPrompt, false)
    const prepScript = mod.buildGrokPrepareViewScript({
      wantModel: adversarialToken,
      wantEffort: adversarialToken,
      wantBuilder: false,
      wantTools: ['think', adversarialToken],
      connectors: [adversarialToken],
      nativeSkills: [adversarialToken],
      files: [],
    })
    const mentionScript = mod.buildGrokClickMentionScript(adversarialToken)
    const removeDraftScript = mod.buildGrokRemoveTrailingDraftScript('textarea', adversarialToken)
    const pollScript = mod.buildGrokPollViewSnapshotScript(0, 0)
    const dsToggleScript = mod.buildDeepSeekToggleToolsScript(true, false)

    for (const [name, script] of [
      ['buildGrokSubmitViewScript', submitScript],
      ['buildGrokPrepareViewScript', prepScript],
      ['buildGrokClickMentionScript', mentionScript],
      ['buildGrokRemoveTrailingDraftScript', removeDraftScript],
      ['buildGrokPollViewSnapshotScript', pollScript],
      ['GROK_ACTION_RESPONSE_EVAL_SCRIPT', mod.GROK_ACTION_RESPONSE_EVAL_SCRIPT],
      ['buildDeepSeekToggleToolsScript', dsToggleScript],
    ]) {
      assert.equal(/[\u2028\u2029]/.test(script), false, `${name} must escape U+2028/U+2029`)
      assert.equal(/<\/script/i.test(script), false, `${name} must escape </script`)
      // Must compile cleanly as an isolated VM Script
      new vm.Script(script)
    }

    const prepRes = await vm.runInNewContext(prepScript, vmSandbox)
    assert.equal(prepRes.ok, true)
    const subRes = await vm.runInNewContext(submitScript, vmSandbox)
    assert.equal(subRes.ok, true)
    assert.equal(vmSandbox.__PWNED__, 0, 'Adversarial prompt must NEVER execute injected JS expressions')
    assert.equal(fakeInput.value, adversarialPrompt, 'Textarea must receive exact uncorrupted adversarial prompt')
    await vm.runInNewContext(dsToggleScript, vmSandbox)
    assert.equal(vmSandbox.__PWNED__, 0)

    // 2b. Drive all 6 WebView drivers end-to-end with adversarialPrompt and verify every executeInView script
    const capturedScripts = []
    const sampleAttachmentPath = path.join(tmpRoot, 'sample.txt')
    await fs.writeFile(sampleAttachmentPath, 'hello attachment', 'utf8')

    function createAdversarialMockHost(providerUrl) {
      let pollCount = 0
      const taps = []
      return {
        isAvailable: () => true,
        getPartitionName: (pid) => `persist:chats-${pid}`,
        getAuthStatus: async (providerId) => ({
          providerId,
          authenticated: true,
          state: 'ready',
          checkedAt: new Date().toISOString(),
        }),
        getCookies: async () => [],
        ensureView: async (key, providerId, url) => ({
          key,
          providerId,
          url: url || providerUrl,
          partition: `persist:chats-${providerId}`,
          attached: false,
          createdAt: new Date().toISOString(),
        }),
        navigateView: async (key, url) => ({ key, url }),
        replaceFocusedTextInView: async () => true,
        pressKeyInView: async () => {},
        installNetworkTap: async (_key, _filter, cb) => {
          taps.push(cb)
          return () => {}
        },
        fetchInSession: async (_pid, url) => {
          if (url.includes('/api/organizations')) {
            return { ok: true, status: 200, headers: {}, bodyText: JSON.stringify([{ uuid: 'org-1', name: 'Test Org' }]) }
          }
          if (url.endsWith('/chat_conversations')) {
            return { ok: true, status: 200, headers: {}, bodyText: JSON.stringify({ uuid: 'conv-claude-1' }) }
          }
          return { ok: false, status: 403, headers: {}, bodyText: '{}' }
        },
        streamFetchInSession: async () => ({
          ok: false,
          status: 403,
          statusText: 'Forbidden',
          url: providerUrl,
          headers: {},
        }),
        executeInView: async (_key, script) => {
          capturedScripts.push(script)
          assert.equal(/[\u2028\u2029]/.test(script), false, 'Captured script must not contain raw U+2028/U+2029')
          assert.equal(/<\/script/i.test(script), false, 'Captured script must not contain raw </script')
          new vm.Script(script)

          if (script === 'location.href') return providerUrl
          if (script.includes('isTextArea:')) {
            return { found: true, selector: 'textarea', isTextArea: true }
          }
          if (script.includes('document.readyState !==')) {
            return true
          }
          if (script.includes('(sendSels) =>')) {
            return true
          }
          if (script.includes('const cleaned = raw.replace(')) {
            return ''
          }
          if (script.includes('beforeImgCount') && script.includes('activatedViaMenu')) {
            return { ok: true, url: providerUrl, beforeCount: 0, beforeImgCount: 0, activatedViaMenu: [] }
          }
          if (script.includes('Grok send button is not ready')) {
            return { ok: true, url: providerUrl }
          }
          if (script.includes('liveImages') && script.includes('imageGenerating')) {
            pollCount += 1
            return {
              count: 1,
              text: 'Safe Grok reply',
              generating: pollCount < 2,
              imageGenerating: false,
              challenge: false,
              loginWall: false,
              liveImages: [],
              url: providerUrl,
            }
          }
          if (script.includes('confirm_research') && script.includes('generic_action')) {
            return []
          }
          if (script.includes('const respSels =')) {
            pollCount += 1
            if (pollCount <= 1) {
              return { count: 0, text: '', streaming: false, imageUrls: [], url: providerUrl }
            }
            return {
              count: 1,
              text: 'Safe assistant reply',
              streaming: pollCount < 3,
              imageUrls: [],
              url: providerUrl,
            }
          }
          if (script.includes('signedIn:')) {
            return { signedIn: true, chatCount: 1 }
          }
          if (script.includes('userToken')) {
            return JSON.stringify({ value: 'ds-adv-tok' })
          }
          return true
        },
      }
    }

    const noopCallbacks = {
      onStatus: () => {},
      onChunk: () => {},
    }

    const driversToProbe = [
      ['grok', new mod.GrokNativeDriver(), 'https://grok.com/c/12345678', {
        composerSelections: [{ trigger: '@', query: '', label: adversarialToken, kind: 'skill' }],
      }],
      ['deepseek', new mod.DeepSeekNativeDriver(), 'https://chat.deepseek.com/a/chat/s/12345678', {
        tools: ['think', 'web_search'],
      }],
      ['qwen', new mod.QwenNativeDriver(), 'https://www.qianwen.com/chat/12345678', {
        model: adversarialToken,
        tools: ['think'],
      }],
      ['claude', new mod.ClaudeNativeDriver(), 'https://claude.ai/chat/11111111-2222-3333-4444-555555555555', {
        tools: ['web_search'],
      }],
      ['kimi', new mod.KimiNativeDriver(), 'https://www.kimi.com/chat/12345678', {
        tools: ['deep_research'],
      }],
      ['doubao', new mod.DoubaoNativeDriver(), 'https://www.doubao.com/chat/38450452575299842', {
        model: adversarialToken,
        tools: ['web_search'],
      }],
    ]

    const realSetTimeout = globalThis.setTimeout
    globalThis.setTimeout = ((cb, ms, ...args) =>
      realSetTimeout(cb, typeof ms === 'number' && ms >= 50 && ms <= 2000 ? 5 : ms, ...args))
    try {
      for (const [name, driver, url, extraReq] of driversToProbe) {
        const host = createAdversarialMockHost(url)
        if (name === 'doubao') {
          await driver.getMetaAndModels(host, { characterId: 'adv-doubao', fresh: true })
        }
        if (name === 'deepseek') {
          await driver.checkAuth(host, { force: true })
        }
        const res = await driver.sendPrompt(
          host,
          {
            characterId: `adv-${name}`,
            prompt: adversarialPrompt,
            attachments: [],
            signal: new AbortController().signal,
            ...extraReq,
          },
          noopCallbacks,
        )
        assert.ok(res.fullText.length > 0, `${name} should complete sendPrompt under adversarial input`)
        assert.equal(driver.getProtocolDiagnostics(host).activeStreams, 0, `${name} activeStreams must reset to 0`)
      }
    } finally {
      globalThis.setTimeout = realSetTimeout
    }

    assert.ok(capturedScripts.length >= 20, `Expected >= 20 captured executeInView scripts, got ${capturedScripts.length}`)
    console.log(`PASS R2-SEC-08: Verified ${capturedScripts.length} executeInView scripts across Grok, DeepSeek, Qwen, Claude, Kimi & Doubao with adversarial payloads`)
  }

  // =========================================================================
  // 3. Mocked NDJSON/SSE Stream Parsing + 0ms AbortSignal & activeStreams Invariants
  // =========================================================================
  {
    // 3a. Grok direct NDJSON streaming + binary document fetch + 0ms AbortSignal
    const grok = new mod.GrokNativeDriver()
    const grokChunks = []
    const grokTools = []
    const grokCites = []
    let grokThinking = ''
    const grokStreamHost = {
      isAvailable: () => true,
      fetchBinaryInSession: async (_pid, url) => ({
        ok: url === 'https://grok.com/rest/files/f-99',
        status: 200,
        headers: { 'content-type': 'application/pdf' },
        data: new Uint8Array(Buffer.from('GROK-PDF-BYTES')),
      }),
      streamFetchInSession: async (_pid, _url, _init, onChunk) => {
        const frames = [
          { result: { conversation: { conversationId: 'grok-conv-77778888' } } },
          { result: { response: { token: 'Step 1: analyze invariants. ', isThinking: true } } },
          {
            result: {
              response: {
                toolUsageCard: {
                  toolUsageCardId: 'tc-1',
                  connectorName: 'djf-mac',
                  toolName: 'search_notes',
                  completed: true,
                  output: 'Found 3 notes',
                },
              },
            },
          },
          {
            result: {
              response: {
                webSearchResults: [{ title: 'Spec', url: 'https://example.com/spec', preview: 'Spec details' }],
                token: 'Grok NDJSON ',
              },
            },
          },
          {
            result: {
              response: {
                fileAttachments: [
                  { fileId: 'f-99', fileName: 'spec.pdf', downloadUrl: 'https://grok.com/rest/files/f-99' },
                ],
                modelResponse: {
                  message: 'Grok NDJSON complete answer.',
                },
              },
            },
          },
        ]
        for (const f of frames) onChunk(`${JSON.stringify(f)}\n`)
        return { ok: true, status: 200, statusText: 'OK', url: 'https://grok.com/rest/app-chat/conversations/new', headers: {} }
      },
    }
    const grokRes = await grok.sendPrompt(
      grokStreamHost,
      {
        characterId: 'grok-stream-1',
        prompt: 'Verify Grok NDJSON stream',
        attachments: [],
        effort: 'think',
        signal: new AbortController().signal,
      },
      {
        onStatus: (_p, ex) => {
          if (ex?.thinkingText) grokThinking = ex.thinkingText
        },
        onChunk: (d, full) => grokChunks.push({ d, full }),
        onToolCall: (tc) => grokTools.push(...tc),
        onCitations: (c) => grokCites.push(...c),
      },
    )
    assert.equal(grokRes.remoteConversationId, 'grok-conv-77778888')
    assert.equal(grokRes.fullText, 'Grok NDJSON complete answer.')
    assert.ok(grokThinking.includes('analyze invariants'))
    assert.equal(grokTools.at(-1)?.connectorId, 'djf-mac')
    assert.equal(grokCites[0]?.url, 'https://example.com/spec')
    assert.equal(grokRes.replyDocuments?.[0]?.id, 'f-99')
    const downloadedDoc = await grok.fetchReplyDocument(grokStreamHost, {
      url: grokRes.currentUrl,
      fileId: 'f-99',
      name: 'spec.pdf',
    })
    assert.equal(Buffer.from(downloadedDoc.dataBase64, 'base64').toString('utf8'), 'GROK-PDF-BYTES')
    assert.equal(grok.getProtocolDiagnostics(grokStreamHost).activeStreams, 0)

    // Grok 0ms AbortSignal while polling in official view fallback
    let grokEnteredPoll = null
    const grokPollReady = new Promise((r) => { grokEnteredPoll = r })
    const grokAbortHost = {
      isAvailable: () => true,
      ensureView: async (key) => ({ key, providerId: 'grok', url: 'https://grok.com/', partition: 'persist:chats-grok', attached: false, createdAt: '' }),
      installNetworkTap: async () => () => {},
      streamFetchInSession: async () => ({ ok: false, status: 403, statusText: 'Forbidden', url: '', headers: {} }),
      executeInView: async (_key, script) => {
        if (script.includes('activatedViaMenu')) return { ok: true, beforeCount: 0, beforeImgCount: 0, activatedViaMenu: [] }
        if (script.includes('Grok send button is not ready')) return { ok: true, url: 'https://grok.com/c/abort1234' }
        grokEnteredPoll()
        return { count: 0, text: '', generating: true, imageGenerating: false, liveImages: [], url: 'https://grok.com/c/abort1234' }
      },
    }
    const grokAc = new AbortController()
    const grokAbortPromise = grok.sendPrompt(
      grokAbortHost,
      { characterId: 'grok-abort', prompt: 'Hold stream', attachments: [], signal: grokAc.signal },
      { onStatus: () => {}, onChunk: () => {} },
    )
    await grokPollReady
    assert.equal(grok.getProtocolDiagnostics(grokAbortHost).activeStreams, 1)
    const tGrokAbort = Date.now()
    grokAc.abort()
    await assert.rejects(grokAbortPromise, /Stopped by user|aborted/i)
    assert.ok(Date.now() - tGrokAbort < 150, 'Grok AbortSignal must cancel poll loop in ~0ms')
    assert.equal(grok.getProtocolDiagnostics(grokAbortHost).activeStreams, 0)

    // 3b. DeepSeek wire SSE streaming + 0ms AbortSignal / stop()
    const deepseek = new mod.DeepSeekNativeDriver()
    let dsTapCb = null
    const dsHost = {
      isAvailable: () => true,
      ensureView: async (key) => ({ key, providerId: 'deepseek', url: 'https://chat.deepseek.com/', partition: 'persist:chats-deepseek', attached: false, createdAt: '' }),
      installNetworkTap: async (_key, _filter, cb) => {
        dsTapCb = cb
        return () => {}
      },
      fetchInSession: async () => ({ ok: true, status: 200, headers: {}, bodyText: '{}' }),
      executeInView: async (_key, script) => {
        if (script.includes('userToken')) return JSON.stringify({ value: 'ds-tok-live' })
        if (script.includes('isTextArea:')) return { found: true, selector: 'textarea', isTextArea: true }
        if (script.includes('const cleaned = raw.replace(')) return ''
        if (script.includes('(sendSels) =>')) {
          setTimeout(() => {
            dsTapCb?.({ kind: 'response', status: 200, requestId: 'ds_req_1' })
            dsTapCb?.({
              kind: 'chunk',
              requestId: 'ds_req_1',
              chunk:
                `data: ${JSON.stringify({
                  chat_session_id: 'ds_sess_live_01',
                  v: {
                    response: {
                      message_id: 11,
                      fragments: [
                        { id: 0, type: 'THINK', content: 'Reasoning first.' },
                        { id: 1, type: 'SEARCH', results: [{ title: 'DS Ref', url: 'https://deepseek.com/ref' }] },
                        { id: 2, type: 'RESPONSE', content: 'DeepSeek SSE ' },
                      ],
                    },
                  },
                })}\n\n` +
                `data: ${JSON.stringify({ p: 'response/fragments/2/content', o: 'APPEND', v: 'verified!' })}\n\n` +
                `data: [DONE]\n\n`,
            })
            dsTapCb?.({ kind: 'finished', requestId: 'ds_req_1' })
          }, 10)
          return true
        }
        if (script.includes('confirm_research')) return []
        if (script.includes('const respSels =')) {
          return { count: 1, text: 'DeepSeek SSE verified!', streaming: false, imageUrls: [], url: 'https://chat.deepseek.com/a/chat/s/ds_sess_live_01' }
        }
        return true
      },
    }
    let dsThinking = ''
    const dsRes = await deepseek.sendPrompt(
      dsHost,
      { characterId: 'ds-stream-1', prompt: 'Hello DeepSeek', attachments: [], signal: new AbortController().signal },
      {
        onStatus: (_p, ex) => { if (ex?.thinkingText) dsThinking = ex.thinkingText },
        onChunk: () => {},
      },
    )
    assert.equal(dsRes.remoteConversationId, 'ds_sess_live_01')
    assert.equal(dsRes.fullText, 'DeepSeek SSE verified!')
    assert.equal(dsThinking, 'Reasoning first.')
    assert.equal(dsRes.citations?.[0]?.url, 'https://deepseek.com/ref')
    assert.equal(deepseek.getProtocolDiagnostics(dsHost).activeStreams, 0)

    // DeepSeek 0ms AbortSignal mid-stream
    let dsAbortEntered = null
    const dsAbortReady = new Promise((r) => { dsAbortEntered = r })
    const dsAbortHost = {
      ...dsHost,
      installNetworkTap: async () => () => {},
      executeInView: async (_key, script) => {
        if (script.includes('userToken')) return JSON.stringify({ value: 'ds-tok-live' })
        if (script.includes('isTextArea:')) return { found: true, selector: 'textarea', isTextArea: true }
        if (script.includes('const cleaned = raw.replace(')) return ''
        if (script.includes('(sendSels) =>')) return true
        if (script.includes('const respSels =')) {
          dsAbortEntered()
          return { count: 0, text: '', streaming: true, imageUrls: [], url: 'https://chat.deepseek.com/' }
        }
        return true
      },
    }
    const dsAc = new AbortController()
    const dsAbortPromise = deepseek.sendPrompt(
      dsAbortHost,
      { characterId: 'ds-abort-1', prompt: 'Wait forever', attachments: [], signal: dsAc.signal },
      { onStatus: () => {}, onChunk: () => {} },
    )
    await dsAbortReady
    assert.equal(deepseek.getProtocolDiagnostics(dsAbortHost).activeStreams, 1)
    const tDsAbort = Date.now()
    dsAc.abort()
    await assert.rejects(dsAbortPromise, /Stopped by user|aborted/i)
    assert.ok(Date.now() - tDsAbort < 150, 'DeepSeek AbortSignal must cancel poll loop in ~0ms')
    assert.equal(deepseek.getProtocolDiagnostics(dsAbortHost).activeStreams, 0)

    // 3c. Qwen wire SSE streaming + 0ms AbortSignal (even during 450ms cold-view hydration!)
    const qwen = new mod.QwenNativeDriver()
    let qwenTapCb = null
    const qwenHost = {
      isAvailable: () => true,
      getAuthStatus: async () => ({ providerId: 'qwen', authenticated: true, state: 'ready', checkedAt: new Date().toISOString() }),
      getCookies: async () => [{ name: 'cna', value: 'ut_seat23_123456' }],
      ensureView: async (key) => ({ key, providerId: 'qwen', url: 'https://www.qianwen.com/', partition: 'persist:chats-qwen', attached: false, createdAt: '' }),
      navigateView: async (key, url) => ({ key, url }),
      installNetworkTap: async (_key, _filter, cb) => {
        qwenTapCb = cb
        return () => {}
      },
      executeInView: async (_key, script) => {
        if (script === 'location.href') return 'https://www.qianwen.com/'
        if (script.includes('isTextArea:')) return { found: true, selector: 'textarea', isTextArea: true }
        if (script.includes('const cleaned = raw.replace(')) return ''
        if (script.includes('(sendSels) =>')) {
          setTimeout(() => {
            qwenTapCb?.({ kind: 'response', status: 200, requestId: 'qw_req_1' })
            qwenTapCb?.({
              kind: 'chunk',
              requestId: 'qw_req_1',
              chunk: `data: ${JSON.stringify({
                sessionId: 'qwen_live_88889999',
                msgStatus: 'finished',
                contents: [
                  { contentType: 'think', content: JSON.stringify({ thought: 'Qwen thinking step' }) },
                  { contentType: 'search', content: JSON.stringify([{ title: 'Qwen Doc', url: 'https://qianwen.com/doc' }]) },
                  { contentType: 'text', content: 'Qwen live SSE answer.' },
                ],
              })}\n\n`,
            })
            qwenTapCb?.({ kind: 'finished', requestId: 'qw_req_1' })
          }, 10)
          return true
        }
        if (script.includes('confirm_research')) return []
        if (script.includes('const respSels =')) {
          return { count: 1, text: 'Qwen live SSE answer.', streaming: false, imageUrls: [], url: 'https://www.qianwen.com/chat/qwen_live_88889999' }
        }
        return true
      },
    }
    const qwenRes = await qwen.sendPrompt(
      qwenHost,
      { characterId: 'qwen-stream-1', prompt: 'Hello Qwen', attachments: [], signal: new AbortController().signal },
      { onStatus: () => {}, onChunk: () => {} },
    )
    assert.equal(qwenRes.remoteConversationId, 'qwen_live_88889999')
    assert.equal(qwenRes.fullText, 'Qwen live SSE answer.')
    assert.equal(qwenRes.thinkingText, 'Qwen thinking step')
    assert.equal(qwenRes.citations?.[0]?.url, 'https://qianwen.com/doc')
    assert.equal(qwen.getProtocolDiagnostics(qwenHost).activeStreams, 0)

    // Qwen 0ms AbortSignal during cold-view 450ms hydration sleep
    const qwenAc = new AbortController()
    const qwenColdPromise = qwen.sendPrompt(
      { ...qwenHost, installNetworkTap: async () => () => {} },
      { characterId: 'qwen-cold-abort', prompt: 'Cold view abort', attachments: [], signal: qwenAc.signal },
      { onStatus: () => {}, onChunk: () => {} },
    )
    await new Promise((r) => setTimeout(r, 20))
    const tQwenAbort = Date.now()
    qwenAc.abort()
    await assert.rejects(qwenColdPromise, /Stopped by user|aborted/i)
    assert.ok(Date.now() - tQwenAbort < 150, `Qwen hydration sleep must wake in ~0ms on AbortSignal, took ${Date.now() - tQwenAbort}ms`)
    assert.equal(qwen.getProtocolDiagnostics(qwenHost).activeStreams, 0)

    // 3d. ClaudeCode isolated test home guard + in-flight driver.stop()
    const ccDriver = new mod.ClaudeCodeNativeDriver()
    const ccIsolatedAuth = await ccDriver.checkAuth(null)
    assert.equal(ccIsolatedAuth.authenticated, false, 'ClaudeCodeNativeDriver must block default local portal in isolated test home')

    let holdPortalStream = null
    const portalEntered = new Promise((r) => { holdPortalStream = r })
    let portalStoppedGen = null
    const portalServer = http.createServer((req, res) => {
      if (req.url === '/api/status') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ pools: [{ id: 'abc', connected: true }], models: [{ id: 'opus', name: 'Claude Opus 5.5' }] }))
        return
      }
      if (req.method === 'POST' && req.url === '/api/chats') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ id: 'cc-stop-chat', pool: 'abc', model: 'opus' }))
        return
      }
      if (req.method === 'POST' && req.url === '/api/chats/cc-stop-chat/messages') {
        res.writeHead(200, { 'content-type': 'application/x-ndjson', 'X-Generation-Id': '77' })
        res.write(`${JSON.stringify({ type: 'delta', text: 'Partial...' })}\n`)
        return
      }
      if (req.method === 'POST' && req.url === '/api/chats/cc-stop-chat/generation/77/stop') {
        portalStoppedGen = 77
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true }))
        return
      }
      res.writeHead(404)
      res.end()
    })
    await new Promise((r) => portalServer.listen(0, '127.0.0.1', r))
    const portalPort = portalServer.address().port
    process.env.AEXUS_BOT_CLAUDE_CODE_URL = `http://127.0.0.1:${portalPort}`
    try {
      const ccSend = ccDriver.sendPrompt(
        null,
        { characterId: 'cc-stop-char', prompt: 'Long task', attachments: [], signal: new AbortController().signal },
        {
          onStatus: () => {},
          onChunk: () => { holdPortalStream() },
        },
      )
      await portalEntered
      assert.equal(ccDriver.getProtocolDiagnostics().activeStreams, 1)
      const tCcStop = Date.now()
      const ccRejection = assert.rejects(ccSend, /Stopped by user|aborted/i)
      await ccDriver.stop(null, { characterId: 'cc-stop-char' })
      await ccRejection
      assert.ok(Date.now() - tCcStop < 200)
      assert.equal(portalStoppedGen, 77)
      assert.equal(ccDriver.getProtocolDiagnostics().activeStreams, 0)
    } finally {
      delete process.env.AEXUS_BOT_CLAUDE_CODE_URL
      await new Promise((r) => portalServer.close(r))
    }

    console.log('PASS Stream & Abort Regression: Grok, DeepSeek, Qwen & ClaudeCode parse wire frames, cancel in ~0ms, and reset activeStreams to 0')
  }

  console.log('\nALL SEAT-23 REGRESSION TESTS PASSED!')
} finally {
  fsSync.rmSync(tmpRoot, { recursive: true, force: true })
}
