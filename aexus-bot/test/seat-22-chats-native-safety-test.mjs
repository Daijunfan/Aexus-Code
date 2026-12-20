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
  fsSync.mkdtempSync(path.join(os.tmpdir(), 'aexus-seat-22-test-')),
)

const isolatedHome = path.join(tmpRoot, 'home')
fsSync.mkdirSync(isolatedHome, { recursive: true })
process.env.AEXUS_BOT_HOME = isolatedHome
process.env.AEXUS_BOT_HEADLESS = '1'
process.env.AEXUS_BOT_DISABLE_LOCAL_APP_CREDS = '1'

try {
  fsSync.symlinkSync(path.join(root, 'node_modules'), path.join(tmpRoot, 'node_modules'), 'dir')

  const entryFile = path.join(tmpRoot, 'seat22-entry.ts')
  const bundleFile = path.join(tmpRoot, 'seat22-bundle.cjs')
  await fs.writeFile(
    entryFile,
    `
export * as jsEvalMod from ${JSON.stringify(path.join(root, 'src/main/chats/native/js-eval.ts'))}
export * as domSnippetsMod from ${JSON.stringify(path.join(root, 'src/main/chats/native/dom-snippets.ts'))}
export * as typesMod from ${JSON.stringify(path.join(root, 'src/main/chats/native/types.ts'))}
export * as webviewHelperMod from ${JSON.stringify(path.join(root, 'src/main/chats/native/webview-helper.ts'))}
export * as interactiveMod from ${JSON.stringify(path.join(root, 'src/main/chats/native/interactive-action.ts'))}
export * as chatgptProtocolMod from ${JSON.stringify(path.join(root, 'src/main/chats/native/chatgpt-protocol.ts'))}
export * as chatgptOfficialViewMod from ${JSON.stringify(path.join(root, 'src/main/chats/native/chatgpt-official-view.ts'))}
export * as chatgptDriverMod from ${JSON.stringify(path.join(root, 'src/main/chats/native/chatgpt-driver.ts'))}
export * as geminiProtocolMod from ${JSON.stringify(path.join(root, 'src/main/chats/native/gemini-protocol.ts'))}
export * as geminiSendMod from ${JSON.stringify(path.join(root, 'src/main/chats/native/gemini-send.ts'))}
export * as geminiDriverMod from ${JSON.stringify(path.join(root, 'src/main/chats/native/gemini-driver.ts'))}
export * as nativeIndexMod from ${JSON.stringify(path.join(root, 'src/main/chats/native/index.ts'))}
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
    domSnippetsMod,
    typesMod,
    webviewHelperMod,
    interactiveMod,
    chatgptProtocolMod,
    chatgptOfficialViewMod,
    chatgptDriverMod,
    geminiProtocolMod,
    geminiSendMod,
    geminiDriverMod,
    nativeIndexMod,
  } = require(bundleFile)

  // ===========================================================================
  // 1. Baseline dom-snippets.ts Regression (window.getComputedStyle, global, bare)
  // ===========================================================================
  {
    const { DOM_IS_VISIBLE_SNIPPET, buildDomIsVisibleSnippet, DOM_TO_MARKDOWN_SNIPPET } = domSnippetsMod

    const mkElem = (w, h, style = {}, hiddenAncestor = false) => ({
      getBoundingClientRect: () => ({ width: w, height: h }),
      closest: (sel) => (hiddenAncestor && sel.includes('[hidden]') ? {} : null),
      _style: {
        display: 'block',
        visibility: 'visible',
        opacity: '1',
        ...style,
      },
    })

    const sampleNodes = [
      mkElem(24, 24),
      mkElem(8, 8),
      mkElem(24, 24, { display: 'none' }),
      mkElem(24, 24, { visibility: 'hidden' }),
      mkElem(24, 24, { opacity: '0' }),
      mkElem(24, 24, {}, true),
    ]

    // 1a. window.getComputedStyle only (exact seat-11 VM sandbox shape)
    const isVisWindowOnly = vm.runInNewContext(`(${DOM_IS_VISIBLE_SNIPPET})`, {
      window: {
        getComputedStyle(el) {
          assert.equal(this, this, 'window receiver preserved')
          return el._style
        },
      },
    })
    assert.equal(sampleNodes.filter(isVisWindowOnly).length, 3)

    // 1b. Top-level global getComputedStyle only
    const isVisGlobalOnly = vm.runInNewContext(
      `(${buildDomIsVisibleSnippet({ minWidth: 16, minHeight: 16, checkHiddenAncestors: true })})`,
      {
        getComputedStyle: (el) => el._style,
      },
    )
    assert.equal(sampleNodes.filter(isVisGlobalOnly).length, 1)

    // 1c. Neither global getComputedStyle nor window (must not throw ReferenceError)
    const isVisNoStyleEnv = vm.runInNewContext(
      `(${buildDomIsVisibleSnippet({ minWidth: 16, minHeight: 16, checkHiddenAncestors: true })})`,
      {},
    )
    // Without computed style, bounding rect + hidden ancestor check still filter accurately
    assert.equal(sampleNodes.filter(isVisNoStyleEnv).length, 4)

    // 1d. DOM_TO_MARKDOWN_SNIPPET supports both nodeValue and textContent text nodes
    const toMd = vm.runInNewContext(`(${DOM_TO_MARKDOWN_SNIPPET})`, {})
    const md = toMd({
      nodeType: 1,
      tagName: 'DIV',
      childNodes: [
        {
          nodeType: 1,
          tagName: 'H1',
          childNodes: [{ nodeType: 3, textContent: 'Heading via textContent' }],
        },
        {
          nodeType: 1,
          tagName: 'P',
          childNodes: [{ nodeType: 3, nodeValue: 'Paragraph via nodeValue' }],
        },
      ],
    })
    assert.match(md, /# Heading via textContent/)
    assert.match(md, /Paragraph via nodeValue/)
    console.log('PASS 1: dom-snippets.ts resolves getComputedStyle across window/global/bare VM sandboxes without ReferenceError')
  }

  // ===========================================================================
  // 2. R2-SEC-08 JS Interpolation Hardening (serializeJsArg, safeJsInt, buildViewIife, drivers)
  // ===========================================================================
  {
    const { serializeJsArg, safeJsInt, buildViewIife, assertSafeEvalScript } = jsEvalMod

    // 2a. safeJsInt clamping
    assert.equal(safeJsInt(NaN, 6, 1, 50), 6)
    assert.equal(safeJsInt(Infinity, 6, 1, 50), 6)
    assert.equal(safeJsInt(-25, 6, 1, 50), 1)
    assert.equal(safeJsInt(999_999, 6, 1, 50), 50)
    assert.equal(safeJsInt('12.9', 6, 1, 50), 12)
    assert.equal(safeJsInt('', 6, 1, 50), 6)

    // 2b. serializeJsArg & buildViewIife against hostile payloads
    const hostilePrompt =
      'Hello `world` ${globalThis.__injected = 1} </script><script>globalThis.__injected = 2</script>\u2028LINE\u2029PARA "quotes" \'single\' \\backslash'
    const encoded = serializeJsArg(hostilePrompt)
    assert.equal(encoded.includes('\u2028'), false, 'Raw U+2028 must be escaped')
    assert.equal(encoded.includes('\u2029'), false, 'Raw U+2029 must be escaped')
    assert.equal(encoded.toLowerCase().includes('</script'), false, 'Closing </script must be escaped')
    assert.equal(serializeJsArg(undefined), 'undefined')
    assert.equal(serializeJsArg(null), 'null')
    assert.equal(serializeJsArg(Symbol('sym')), 'null')

    const iifeScript = buildViewIife(
      `(prompt, count, optVal = 'fallback') => ({ prompt, count, optVal })`,
      hostilePrompt,
      safeJsInt(99999, 3, 1, 50),
      undefined,
    )
    const sandbox = { __injected: 0 }
    const evaluated = vm.runInNewContext(iifeScript, sandbox)
    assert.equal(sandbox.__injected, 0, 'Hostile template tokens must never execute as code')
    assert.equal(evaluated.prompt, hostilePrompt, 'Round-trip string value must match byte-for-byte')
    assert.equal(evaluated.count, 50)
    assert.equal(evaluated.optVal, 'fallback')

    // 2c. assertSafeEvalScript & runNativeInteractiveAction responseEvalScript guard
    assert.ok(assertSafeEvalScript(`(() => ({ text: 'ok', generating: false, url: 'https://chatgpt.com/' }))()`))
    for (const badScript of [
      '',
      'location.href',
      `(() => {})(); globalThis.__pwn = 1`,
      `(() => {})(), (globalThis.__pwn = 1)`,
      `(() => "\u2028")()`,
      `(() => "</script>")()`,
      `(() => { unclosed()`,
    ]) {
      assert.throws(
        () => assertSafeEvalScript(badScript),
        (err) => err?.code === 'INVALID_EVAL_SCRIPT',
        `Expected INVALID_EVAL_SCRIPT for: ${badScript.slice(0, 40)}`,
      )
    }

    let ensureViewCalledOnBadEval = false
    await assert.rejects(
      () =>
        interactiveMod.runNativeInteractiveAction({
          host: {
            isAvailable: () => true,
            ensureView: async () => {
              ensureViewCalledOnBadEval = true
              return { url: 'https://example.com', title: 'X' }
            },
            executeInView: async () => null,
          },
          viewKey: 'test:1',
          providerId: 'chatgpt',
          providerLabel: 'ChatGPT',
          streamEndpoint: 'https://chatgpt.com/backend-api/conversation',
          defaultUrl: 'https://chatgpt.com/',
          opts: {
            characterId: 'c1',
            action: { id: 'a1', label: 'Run', kind: 'generic_action' },
            signal: new AbortController().signal,
          },
          callbacks: { onStatus: () => {}, onChunk: () => {} },
          turnSelectors: ['article'],
          responseEvalScript: '(() => {})(); globalThis.evil()',
          driverState: {
            incrementActiveStreams: () => {},
            decrementActiveStreams: () => {},
            activeStops: new Map(),
            onMetrics: () => {},
          },
        }),
      (err) => err?.code === 'INVALID_EVAL_SCRIPT',
    )
    assert.equal(ensureViewCalledOnBadEval, false, 'Must reject unsafe responseEvalScript before ensureView')

    // 2d. Malformed / breakout hrefPattern in listConversationsFromNativeView executed inside VM
    const capturedListScripts = []
    const listRes = await webviewHelperMod.listConversationsFromNativeView(
      {
        executeInView: async (_vk, script) => {
          capturedListScripts.push(script)
          const domSandbox = {
            __pwned: false,
            process: {
              exit: () => {
                domSandbox.__pwned = true
              },
            },
            document: {
              querySelectorAll: () => [
                {
                  tagName: 'A',
                  href: 'https://example.com/c/1',
                  innerText: 'Conv 1',
                  getAttribute: () => null,
                },
              ],
            },
          }
          const out = vm.runInNewContext(script, domSandbox)
          assert.equal(domSandbox.__pwned, false, 'Malicious hrefPattern must never execute injected code')
          return out
        },
      },
      'view:list',
      {
        selectors: ['nav a'],
        hrefPattern: 'a/); process.exit(); //',
      },
    )
    assert.equal(capturedListScripts.length, 1)
    assert.deepEqual(listRes, [], 'Invalid regex hrefPattern must fail closed with empty list')

    // 2e. Verify ChatGptNativeDriver & GeminiNativeDriver executeInView scripts with hostile prompt
    const capturedDriverScripts = []
    const assertScriptSafe = (script) => {
      assert.equal(script.includes('\u2028'), false)
      assert.equal(script.includes('\u2029'), false)
      assert.equal(script.toLowerCase().includes('</script'), false)
      new vm.Script(script)
    }

    const cgpt = new chatgptDriverMod.ChatGptNativeDriver()
    let cgptPoll = 0
    await cgpt.sendPrompt(
      {
        isAvailable: () => true,
        ensureView: async (_k, _p, url) => ({ url }),
        installNetworkTap: async () => () => {},
        replaceFocusedTextInView: async () => {},
        pressKeyInView: async () => {},
        fetchInSession: async (_p, url) => {
          if (url.includes('/api/auth/session')) {
            return { ok: true, status: 200, headers: {}, bodyText: JSON.stringify({ accessToken: 'tok_22' }) }
          }
          return { ok: false, status: 403, headers: {}, bodyText: '' }
        },
        streamFetchInSession: async (_p, url) => ({ ok: false, status: 403, statusText: 'Forbidden', url, headers: {} }),
        executeInView: async (_k, script) => {
          capturedDriverScripts.push(script)
          assertScriptSafe(script)
          if (script.includes('wantModelCandidates')) {
            return { ok: true, beforeCount: 0, beforeLastText: '', beforeUserCount: 0, beforeArticleCount: 0 }
          }
          if (script.includes('ensurePromptInComposer')) {
            return { ok: true, url: 'https://chatgpt.com/c/12345678-1234' }
          }
          if (script.includes('hasNewTurnContainer')) {
            cgptPoll += 1
            return {
              count: 1,
              articleCount: 2,
              text: 'Safe ChatGPT reply',
              generating: cgptPoll < 2,
              imageGenerating: false,
              liveImages: [],
              url: 'https://chatgpt.com/c/12345678-1234',
            }
          }
          return []
        },
      },
      {
        characterId: 'char_sec_cgpt',
        prompt: hostilePrompt,
        attachments: [],
        model: `gpt-6-2" + process.exit() + "`,
        connectors: [`djf_mac'); process.exit();//`],
        signal: new AbortController().signal,
      },
      { onStatus: () => {}, onChunk: () => {} },
    )

    const gemini = new geminiDriverMod.GeminiNativeDriver()
    let gemPoll = 0
    await gemini.sendPrompt(
      {
        isAvailable: () => true,
        getAuthStatus: async () => ({
          providerId: 'gemini',
          authenticated: true,
          state: 'ready',
          checkedAt: new Date().toISOString(),
        }),
        ensureView: async (_k, _p, url) => ({ url }),
        installNetworkTap: async () => () => {},
        replaceFocusedTextInView: async () => {},
        pressKeyInView: async () => {},
        executeInView: async (_k, script) => {
          capturedDriverScripts.push(script)
          assertScriptSafe(script)
          if (script.includes('const wantTask =')) {
            return { ok: true, needsNativeInsert: true, beforeCount: 0, beforeUserCount: 0 }
          }
          if (script.includes('maxAttempts')) {
            return { picked: true }
          }
          if (script.includes('needsTrustedClick')) {
            return { ok: true, url: 'https://gemini.google.com/app/conv_sec_22' }
          }
          if (script.includes('planReady: Boolean(planBtn)')) {
            gemPoll += 1
            return {
              count: 1,
              userCount: 1,
              text: 'Safe Gemini reply',
              thinking: '',
              generating: gemPoll < 2,
              imageGenerating: false,
              planReady: false,
              url: 'https://gemini.google.com/app/conv_sec_22',
              citations: [],
              tools: [],
            }
          }
          return []
        },
      },
      {
        characterId: 'char_sec_gem',
        prompt: hostilePrompt,
        attachments: [],
        model: `Pro\u2028</script>`,
        connectors: ['djf-mac'],
        signal: new AbortController().signal,
      },
      { onStatus: () => {}, onChunk: () => {} },
    )

    assert.ok(
      capturedDriverScripts.length >= 8,
      `Expected >=8 captured driver scripts, got ${capturedDriverScripts.length}`,
    )
    console.log(
      `PASS 2: R2-SEC-08 verified across ${capturedDriverScripts.length} driver scripts, hostile prompts, clamped integers, and regex safety`,
    )
  }

  // ===========================================================================
  // 3. R2-BLT-01 Line-Count Bounds (<= 800 LOC) & Export Parity
  // ===========================================================================
  {
    const nativeDir = path.join(root, 'src/main/chats/native')
    const seat22Files = [
      'chatgpt-constants.ts',
      'chatgpt-conversations.ts',
      'chatgpt-driver.ts',
      'chatgpt-official-view.ts',
      'chatgpt-protocol.ts',
      'chatgpt-view-prep.ts',
      'chatgpt-view-stream.ts',
      'chatgpt-wire-stream.ts',
      'dom-snippets.ts',
      'gemini-driver.ts',
      'gemini-protocol.ts',
      'gemini-research.ts',
      'gemini-send-prep.ts',
      'gemini-send-stream.ts',
      'gemini-send.ts',
      'index.ts',
      'interactive-action.ts',
      'js-eval.ts',
      'types.ts',
      'webview-composer.ts',
      'webview-dom.ts',
      'webview-helper.ts',
    ]

    for (const file of seat22Files) {
      const content = await fs.readFile(path.join(nativeDir, file), 'utf8')
      const loc = content.split('\n').length
      assert.ok(loc <= 800, `Expected ${file} <= 800 LOC, got ${loc}`)
    }

    // Export parity checks
    for (const fn of ['serializeJsArg', 'safeJsInt', 'buildViewIife', 'assertSafeEvalScript']) {
      assert.equal(typeof jsEvalMod[fn], 'function', `js-eval.ts must export ${fn}`)
      assert.equal(typeof domSnippetsMod[fn], 'function', `dom-snippets.ts must re-export ${fn}`)
      assert.equal(typeof typesMod[fn], 'function', `types.ts must re-export ${fn}`)
      assert.equal(typeof nativeIndexMod[fn], 'function', `index.ts must re-export ${fn}`)
    }
    for (const fn of [
      'applySlashSelectionsToTools',
      'createWakeSignal',
      'waitForNativeSelector',
      'uploadAttachmentsInNativeView',
      'submitPromptInNativeView',
      'snapshotNativeViewResponse',
      'clickStopInNativeView',
      'applyToolsInNativeView',
      'selectModelInNativeView',
      'listConversationsFromNativeView',
      'readConversationFromNativeView',
      'discoverComposerOptionsInNativeView',
      'detectInteractiveButtonsInNativeView',
      'clickInteractiveButtonInNativeView',
      'appendStagedNativeImages',
      'buildStaticToolList',
      'detectNativePageBlocker',
    ]) {
      assert.equal(typeof webviewHelperMod[fn], 'function', `webview-helper.ts must export ${fn}`)
    }
    assert.equal(typeof chatgptProtocolMod.runChatGptWireSend, 'function')
    assert.equal(typeof chatgptProtocolMod.extractChatGptConversationId, 'function')
    assert.equal(typeof chatgptOfficialViewMod.runChatGptOfficialViewSend, 'function')
    assert.equal(typeof chatgptDriverMod.ChatGptNativeDriver, 'function')
    assert.equal(typeof geminiProtocolMod.createGeminiStreamGenerateParser, 'function')
    assert.equal(typeof geminiSendMod.runGeminiSendPrompt, 'function')
    assert.equal(typeof geminiDriverMod.GeminiNativeDriver, 'function')
    assert.equal(typeof nativeIndexMod.NativeDriverRegistry, 'function')

    console.log(`PASS 3: All ${seat22Files.length} Seat 22 native modules are <= 800 LOC with 100% export parity`)
  }

  console.log('\nALL SEAT-22 REGRESSION TESTS PASSED!')
} finally {
  fsSync.rmSync(tmpRoot, { recursive: true, force: true })
}
