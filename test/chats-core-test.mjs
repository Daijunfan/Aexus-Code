import assert from 'node:assert/strict'
import { execFile, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { createHmac, randomUUID } from 'node:crypto'
import { promisify } from 'node:util'
import { WebSocket } from 'ws'
import { fixtureCore } from './fixtures/headless-core.mjs'

const require = createRequire(import.meta.url)
const { controlEndpoint } = require('../bin/platform.cjs')
const execFileAsync = promisify(execFile)
const root = path.resolve(import.meta.dirname, '..')

const portProbe = net.createServer()
await new Promise((r) => portProbe.listen(0, '127.0.0.1', r))
const webPort = portProbe.address().port
await new Promise((r) => portProbe.close(r))
const webUrl = `http://127.0.0.1:${webPort}`

const chromeMockDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aexus-chats-chrome-')))
fs.writeFileSync(
  path.join(chromeMockDir, 'Local State'),
  JSON.stringify({
    profile: {
      info_cache: {
        Default: { name: 'Isolated Test', user_name: 'isolated-test@example.com' },
      },
    },
  }),
)

// Start fixtureCore using isolated temp AEXUS_BOT_HOME, isolated Chrome dir, ephemeral ext port, and web server
const f = await fixtureCore({
  AEXUS_BOT_CHATS_EXT_PORT: '0',
  AEXUS_BOT_CHATS_CHROME_USER_DATA_DIR: chromeMockDir,
  AEXUS_BOT_WEB: '1',
  AEXUS_BOT_WEB_HOST: '127.0.0.1',
  AEXUS_BOT_WEB_PORT: String(webPort),
})

const sockets = []
let extWs = null
let checks = 0
const pass = (label) => {
  checks++
  console.log(`PASS ${label}`)
}

async function loginWeb() {
  const token = fs.readFileSync(path.join(f.env.AEXUS_BOT_HOME, 'control.token'), 'utf8').trim()
  const res = await fetch(`${webUrl}/api/login`, {
    method: 'POST',
    headers: { Origin: webUrl, 'content-type': 'application/json' },
    body: JSON.stringify({ token }),
  })
  const reply = await res.json()
  assert.equal(res.status, 200, JSON.stringify(reply))
  return {
    cookie: res.headers.get('set-cookie').split(';')[0],
    csrf: reply.data.csrf,
    client: randomUUID(),
    token,
  }
}

function connectSocketFollow(authToken, cmd, args) {
  return new Promise((resolve, reject) => {
    const endpoint = controlEndpoint(f.env.AEXUS_BOT_HOME)
    const sock = net.connect(endpoint)
    sock.setEncoding('utf8')
    let buf = ''
    let initial = null
    const events = []
    let done = false
    sock.on('connect', () => {
      sock.write(JSON.stringify({ auth: authToken, cmd, args }) + '\n')
    })
    sock.on('data', (chunk) => {
      buf += chunk
      const lines = buf.split('\n')
      buf = lines.pop() ?? ''
      for (const line of lines) {
        if (!line.trim()) continue
        const msg = JSON.parse(line)
        if (!initial) {
          initial = msg
        } else if (msg.type === 'event') {
          events.push(msg)
        } else if (msg.type === 'done') {
          done = true
          sock.end()
        }
      }
    })
    sock.on('close', () => resolve({ initial, events, done }))
    sock.on('error', reject)
  })
}

try {
  await f.until(() => fetch(`${webUrl}/api/health`).then((r) => r.ok).catch(() => false), 'web health')

  // 1. CLI parse-only contracts, including attachment-only sends and generated files.
  const cliCases = JSON.parse(fs.readFileSync(path.join(root, 'test/fixtures/cli-chats-cases.json'), 'utf8'))
  assert.equal(new Set(cliCases.map((c) => c.expected.cmd)).size, 23, 'Expected 23 Chats CLI command fixtures')
  for (const c of cliCases) {
    const parsed = spawnSync(process.execPath, [path.join(root, 'bin/agents'), ...c.args, '--json'], {
      cwd: root,
      env: { ...process.env, AEXUS_BOT_PARSE_ONLY: '1' },
      encoding: 'utf8',
    })
    assert.equal(parsed.status, 0, `${c.args.join(' ')}: ${parsed.stderr}`)
    const actual = JSON.parse(parsed.stdout)
    if (actual.cmd) actual.args ??= {}
    assert.deepEqual(actual, c.expected, c.args.join(' '))
  }
  pass('Chats CLI parse-only contracts match cli-chats-cases.json')

  // 2. Startup status & config isolation
  const status0 = await f.cli('chats', 'status')
  assert.ok(status0.extensionPort > 0, `Expected ephemeral bound extensionPort, got ${status0.extensionPort}`)
  assert.ok(status0.extensionDir.endsWith(path.join('resources', 'chrome-extension')))
  assert.equal(status0.accountEmail, 'isolated-test@example.com')
  assert.equal(status0.extensionConnected, false)
  pass('chats.status exposes ephemeral extensionPort, extensionDir, and auto-discovered isolated email')

  // 3. Connect Mock Chrome Extension WS and verify 1-character-per-tab concurrency on same provider!
  let nextTabId = 100
  const tabStates = new Map()
  const stopCalls = []
  let heldGeminiCatalog
  let holdGeminiCatalog = false

  const bridgePairingToken = JSON.parse(
    fs.readFileSync(path.join(f.env.AEXUS_BOT_HOME, 'chats-web', 'ext-bridge-token.json'), 'utf8'),
  ).token

  extWs = new WebSocket(`ws://127.0.0.1:${status0.extensionPort}/ext-ws`)
  sockets.push(extWs)

  const extWsAcked = new Promise((resolve, reject) => {
    extWs.once('error', reject)
    extWs.on('message', (raw) => {
      const msg = JSON.parse(raw.toString('utf8'))
      if (msg?.type === 'helloAck') resolve()
    })
  })

  extWs.on('message', (raw) => {
    const req = JSON.parse(raw.toString('utf8'))
    if (req?.type === 'challenge') {
      const clientNonce = randomUUID().replace(/-/g, '')
      const authProof = createHmac('sha256', bridgePairingToken)
        .update(`client:${req.serverNonce}:${clientNonce}`, 'utf8')
        .digest('hex')
      extWs.send(JSON.stringify({ type: 'hello', client: 'mock-ext', version: '1.0.0', clientNonce, authProof }))
      return
    }
    if (!req.id || !req.method) return
    const reply = (ok, resultOrErr) => {
      if (extWs.readyState === WebSocket.OPEN) {
        extWs.send(
          JSON.stringify(
            ok
              ? { id: req.id, ok: true, result: resultOrErr }
              : { id: req.id, ok: false, error: String(resultOrErr) },
          ),
        )
      }
    }

    switch (req.method) {
      case 'createTab': {
        const tabId = nextTabId++
        tabStates.set(tabId, {
          tabId,
          url: req.params.url || 'about:blank',
          prompt: '',
          count: 0,
          polls: 0,
          model: 'GPT-5',
          tools: [
            { id: 'think', name: '深度思考', icon: 'brain', active: false },
            { id: 'web_search', name: '联网搜索', icon: 'globe', active: false },
          ],
          slow: false,
          stopped: false,
        })
        reply(true, { tabId, windowId: 1 })
        break
      }
      case 'navigateTab': {
        const st = tabStates.get(req.params.tabId)
        if (st) st.url = req.params.url
        reply(true, { ok: true, url: req.params.url })
        break
      }
      case 'closeTab': {
        tabStates.delete(req.params.tabId)
        reply(true, { ok: true })
        break
      }
      case 'cleanupTabs': {
        tabStates.clear()
        reply(true, { ok: true })
        break
      }
      case 'tabOp': {
        const st = tabStates.get(req.params.tabId)
        const op = req.params.op
        const p = req.params.params || {}
        if (!st) {
          reply(true, { ok: false, error: 'Tab not found' })
          break
        }
        if (op === 'inspectPage') {
          reply(true, {
            ok: true,
            data: {
              url: st.url,
              title: p.adapter?.name || 'ChatGPT',
              bodyText: '',
              singleSubmit: true,
              hasTurnstile: false,
              hasInput: true,
              hasLoginPrompt: false,
              hasLoggedInMarker: true,
              hasLocalStorageAuth: true,
              readyState: 'complete',
            },
          })
        } else if (op === 'extractMeta') {
          const sendMeta = () => reply(true, {
            ok: true,
            data: {
              currentModel: st.model,
              tools: st.tools,
              conversations: [
                { id: `https://chatgpt.com/c/imported-${st.tabId}`, title: 'Imported Chrome Thread', url: `https://chatgpt.com/c/imported-${st.tabId}`, active: false },
              ],
              supportsUpload: true,
              supportsTempChat: true,
              currentUrl: st.url,
            },
          })
          if (holdGeminiCatalog && p.adapter?.id === 'gemini') heldGeminiCatalog = sendMeta
          else sendMeta()
        } else if (op === 'readModels') {
          reply(true, {
            ok: true,
            data: [
              { id: 'GPT-5', name: 'GPT-5', description: 'Flagship', selected: st.model === 'GPT-5' },
              { id: 'GPT-5-mini', name: 'GPT-5-mini', description: 'Fast', selected: st.model === 'GPT-5-mini' },
            ],
          })
        } else if (op === 'switchModel') {
          st.model = p.modelName
          reply(true, { ok: true, data: { ok: true, currentModel: st.model, matched: st.model, tools: st.tools } })
        } else if (op === 'toggleTool') {
          const t = st.tools.find((x) => x.id === p.toolIdOrName || x.name === p.toolIdOrName)
          if (t) t.active = !t.active
          reply(true, { ok: true, data: { ok: true, tool: t?.name || p.toolIdOrName, tools: st.tools, currentModel: st.model } })
        } else if (op === 'injectAndSubmit') {
          st.prompt = p.prompt || ''
          st.polls = 0
          st.count += 1
          st.slow = st.prompt.includes('[[slow]]')
          st.stopped = false
          st.url = `https://chatgpt.com/c/tab-${st.tabId}`
          reply(true, { ok: true, data: { ok: true, remainingTextLen: 0 } })
        } else if (op === 'responseSnapshot' || op === 'waitForResponse') {
          st.polls += 1
          let snap
          if (st.count === 0) {
            snap = { count: 0, lastText: '', isGenerating: false, url: st.url }
          } else if (st.stopped) {
            snap = { count: st.count, lastText: 'Partial stopped text', isGenerating: false, livePhase: '', url: st.url }
          } else if (st.slow) {
            snap = { count: st.count, lastText: `Slow partial ${st.polls}`, isGenerating: true, livePhase: '正在深度推理思考…', url: st.url }
          } else {
            const done = st.polls >= 15
            const partial = st.polls < 3 ? 'Working' : `Reply from tab ${st.tabId}: ${st.prompt}.`
            snap = {
              count: st.count,
              lastText: partial,
              isGenerating: !done,
              livePhase: done ? '' : '正在生成…',
              url: st.url,
            }
          }
          const payload =
            op === 'waitForResponse'
              ? { ok: true, data: { revision: `${st.count}:${st.polls}:${snap.lastText.length}`, snapshot: snap } }
              : { ok: true, data: snap }
          const delayMs =
            op === 'waitForResponse'
              ? !snap.isGenerating && p.after
                ? Math.min(120, Math.max(25, Number(p.waitMs) || 80))
                : st.slow && st.polls > 1
                  ? 40
                  : 0
              : 0
          if (delayMs > 0) setTimeout(() => reply(true, payload), delayMs).unref()
          else reply(true, payload)
        } else if (op === 'stopGenerating') {
          st.stopped = true
          stopCalls.push(st.tabId)
          reply(true, { ok: true, data: { stopped: true } })
        } else if (op === 'clickConversation') {
          st.url = 'https://chatgpt.com/c/clicked-by-title'
          reply(true, { ok: true, data: { clicked: true } })
        } else if (op === 'extractHistory') {
          reply(true, {
            ok: true,
            data: [
              { role: 'user', text: 'Imported user question' },
              { role: 'assistant', text: 'Imported assistant reply' },
            ],
          })
        } else if (op === 'getUrl') {
          reply(true, { ok: true, data: st.url })
        } else {
          reply(true, { ok: true, data: {} })
        }
        break
      }
      default:
        reply(true, { ok: true })
    }
  })

  await extWsAcked
  await f.until(async () => {
    const s = await f.cli('chats', 'status')
    return s.extensionConnected && s.providers.find((p) => p.id === 'chatgpt')?.status === 'unchecked'
  }, 'mock Chrome extension connected without visiting providers')
  assert.equal(tabStates.size, 0)
  const checkedProvider = await f.cli('chats', 'sync', '--provider-id', 'chatgpt')
  assert.equal(checkedProvider.providers.find((p) => p.id === 'chatgpt')?.status, 'ready')
  assert.equal(tabStates.size, 0)
  pass('Chrome connects without opening a tab; an explicit provider check closes its tab')

  // Create two characters sharing the SAME provider ('chatgpt')
  const charA = await f.cli('chats', 'create', '--name', 'Alpha', '--provider-id', 'chatgpt', '--avatar', 'fate-saber-chibi')
  const charB = await f.cli('chats', 'create', '--name', 'Beta', '--provider-id', 'chatgpt', '--avatar', 'fate-rin-chibi')
  assert.ok(charA.id.startsWith('cc_') && charB.id.startsWith('cc_'))
  assert.equal(charA.sessionUrl, null)

  // Concurrent send to BOTH same-provider characters
  const sendBoth = await f.cli('chats', 'send', '--characters', JSON.stringify([charA.id, charB.id]), '--prompt', 'Concurrent same-provider hello')
  assert.equal(sendBoth.results.length, 2)
  assert.ok(sendBoth.results.every((r) => r.ok), JSON.stringify(sendBoth.results))
  assert.notEqual(sendBoth.results[0].sessionUrl, sendBoth.results[1].sessionUrl, 'Same-provider characters must keep isolated sessionUrls & warm tabs')

  const getA = await f.cli('chats', 'get', charA.id)
  const getB = await f.cli('chats', 'get', charB.id)
  assert.ok(getA.sessionUrl && getB.sessionUrl && getA.sessionUrl !== getB.sessionUrl)
  assert.match(getA.rounds[0].assistantText, /Reply from tab/)
  assert.match(getB.rounds[0].assistantText, /Reply from tab/)
  pass('two characters sharing same provider execute concurrently with isolated tabs and sessionUrls')

  // Models, model-set (both currentModel and model), tool-toggle, chrome-sessions (both sessions and conversations), chrome-open + origin validation
  const modelsRes = await f.cli('chats', 'models', '--character-id', charA.id, '--refresh')
  assert.ok(modelsRes.models.some((m) => m.name === 'GPT-5-mini'))
  const modelSetRes = await f.cli('chats', 'model-set', charA.id, 'GPT-5-mini')
  assert.equal(modelSetRes.currentModel, 'GPT-5-mini')
  assert.equal(modelSetRes.model, 'GPT-5-mini')
  assert.equal((await f.cli('chats', 'get', charA.id)).model, 'GPT-5-mini')

  const toolRes = await f.cli('chats', 'tool-toggle', charA.id, 'think', '--enabled', 'true')
  assert.ok(toolRes.activeTools.includes('think'))
  assert.ok((await f.cli('chats', 'get', charA.id)).tools.includes('think'))

  const chromeSessions = await f.cli('chats', 'chrome-sessions', 'chatgpt', '--refresh')
  assert.ok(chromeSessions.conversations.length >= 1)
  assert.deepEqual(chromeSessions.sessions, chromeSessions.conversations)

  // Origin validation on chats.chrome-open
  const badOrigin = await f.raw(
    fs.readFileSync(path.join(f.env.AEXUS_BOT_HOME, 'control.token'), 'utf8').trim(),
    'chats',
    'chrome-open',
    'chatgpt',
    '--url',
    'https://evil.example.com/phish',
  )
  assert.equal(badOrigin.ok, false)
  assert.match(badOrigin.error, /Untrusted origin/i)
  const wrongProvider = await f.raw(
    fs.readFileSync(path.join(f.env.AEXUS_BOT_HOME, 'control.token'), 'utf8').trim(),
    'chats',
    'chrome-open',
    'chatgpt',
    '--url',
    'https://claude.ai/chat/123',
  )
  assert.equal(wrongProvider.ok, false)
  assert.match(wrongProvider.error, /Untrusted origin/i)

  const imported = await f.cli('chats', 'chrome-open', 'chatgpt', '--url', 'https://chatgpt.com/c/imported-100', '--name', 'Imported Char')
  assert.equal(imported.character.sessionUrl, 'https://chatgpt.com/c/imported-100')
  assert.equal(imported.character.rounds.length, 1)
  assert.equal(imported.character.rounds[0].prompt, 'Imported user question')
  assert.equal(imported.character.rounds[0].assistantText, 'Imported assistant reply')
  const remotePage = await f.cli('chats', 'chrome-history', 'chatgpt', '--url', imported.character.sessionUrl, '--limit', '1')
  assert.deepEqual(remotePage.messages, [{ role: 'assistant', text: 'Imported assistant reply' }])
  assert.equal(remotePage.nextBefore, 1)
  pass('models, model-set (model+currentModel), tool-toggle, chrome-sessions (sessions+conversations), and chrome-open origin validation work end-to-end')

  const geminiCatalog = await f.cli('chats', 'create', '--provider-id', 'gemini', '--name', 'Gemini catalog')
  holdGeminiCatalog = true
  const slowCatalog = f.cli('chats', 'models', '--character-id', geminiCatalog.id, '--refresh')
  await f.until(() => typeof heldGeminiCatalog === 'function', 'Gemini catalog entered native probe')
  const startedCatalog = performance.now()
  const otherCatalog = f.cli('chats', 'models', '--character-id', charA.id, '--refresh')
  let timer
  const responsiveCatalog = await Promise.race([
    otherCatalog.then(value => ({ value, ms: Math.round(performance.now() - startedCatalog) })),
    new Promise(resolve => { timer = setTimeout(() => resolve(null), 1800) }),
  ]).finally(() => {
    clearTimeout(timer)
    holdGeminiCatalog = false
    heldGeminiCatalog?.()
  })
  await Promise.all([slowCatalog, otherCatalog])
  assert.ok(responsiveCatalog?.value.models.length, 'ChatGPT catalog must finish while Gemini is still probing its menu')
  pass(`ChatGPT catalog finished in ${responsiveCatalog.ms}ms while Gemini menu inspection was held`)

  // Stop test on Chrome Extension mode
  const slowSend = await f.cli('chats', 'send', '--characters', JSON.stringify([charA.id]), '--prompt', '[[slow]] keep generating', '--async')
  await f.until(() => {
    for (const st of tabStates.values()) if (st.slow && st.polls >= 1) return true
    return false
  }, 'slow tab polling started')
  const stopRes = await f.cli('chats', 'stop', '--run-id', slowSend.runId)
  assert.ok(stopRes.stoppedCharacterIds.includes(charA.id))
  await f.until(async () => {
    const ch = await f.cli('chats', 'get', charA.id)
    return ch.rounds[ch.rounds.length - 1].status === 'interrupted'
  }, 'stopped round persisted as interrupted')
  assert.ok(stopCalls.length >= 1, 'stopGenerating tabOp invoked on remote tab')
  pass('chats.stop aborts polling and invokes stopGenerating on extension tab')

  // Delete charA & verify tab closed
  const tabCountBeforeDelete = tabStates.size
  await f.cli('chats', 'delete', charA.id)
  assert.ok(tabStates.size < tabCountBeforeDelete)
  pass('chats.delete closes character warm tab and removes character')

  // Mid-stream Chrome Extension half-open disconnect settles active round to 'error' promptly (<500ms)
  const slowExtSend = await f.cli('chats', 'send', '--characters', JSON.stringify([charB.id]), '--prompt', '[[slow]] disconnect midstream', '--async')
  await f.until(() => {
    for (const st of tabStates.values()) if (st.slow && st.polls >= 1) return true
    return false
  }, 'slow charB polling started before disconnect')
  const disconnectAt = Date.now()
  extWs.terminate()
  await f.until(async () => {
    const s = await f.request(null, 'chats.status', {})
    return s.ok && s.data.extensionConnected === false && s.data.mode === 'waiting_extension'
  }, 'chats.status reflects extension disconnect')
  await f.until(async () => {
    const ch = await f.request(null, 'chats.get', { id: charB.id })
    return ch.ok && ch.data.rounds.at(-1)?.status === 'error'
  }, 'active round settles to error on extension disconnect')
  const settleMs = Date.now() - disconnectAt
  assert.ok(settleMs < 500, `Expected <500ms disconnect settle, took ${settleMs}ms (run ${slowExtSend.runId})`)
  const charBAfterDisc = await f.cli('chats', 'get', charB.id)
  assert.equal(charBAfterDisc.rounds.at(-1).status, 'error')
  assert.match(charBAfterDisc.rounds.at(-1).error, /disconnected/i)
  pass(`half-open extension disconnect settles active round to error promptly (${settleMs}ms)`)

  // 4. Reconnect Mock Extension (ext2) and verify Fork, Parallel async send + chats.follow (Unix socket + Web /api/follow + WS /api/events), Attachments, Fast/Slow follow, Delegation & New Chat
  const ext2 = new WebSocket(`ws://127.0.0.1:${status0.extensionPort}/ext-ws`)
  sockets.push(ext2)
  let resolveExt2Ack
  const ext2Acked = new Promise((resolve, reject) => {
    resolveExt2Ack = resolve
    ext2.once('error', reject)
  })
  const tabs2 = new Map()
  let nextTab2 = 500
  ext2.on('message', (raw) => {
    const req = JSON.parse(raw.toString('utf8'))
    if (req?.type === 'challenge') {
      const clientNonce = randomUUID().replace(/-/g, '')
      const authProof = createHmac('sha256', bridgePairingToken)
        .update(`client:${req.serverNonce}:${clientNonce}`, 'utf8')
        .digest('hex')
      ext2.send(JSON.stringify({ type: 'hello', client: 'mock-ext-2', version: '1.0.0', clientNonce, authProof }))
      return
    }
    if (req?.type === 'helloAck') {
      resolveExt2Ack()
      return
    }
    if (!req.id || !req.method) return
    const reply = (ok, result) => {
      if (ext2.readyState === WebSocket.OPEN) ext2.send(JSON.stringify({ id: req.id, ok, result }))
    }
    if (req.method === 'createTab') {
      const tabId = nextTab2++
      tabs2.set(tabId, { tabId, url: req.params.url || 'about:blank', prompt: '', fileNames: [], count: 0, polls: 0, slow: false, urlSlow: false })
      reply(true, { tabId, windowId: 2 })
    } else if (req.method === 'navigateTab') {
      const st = tabs2.get(req.params.tabId)
      if (st) st.url = req.params.url
      reply(true, { ok: true, url: req.params.url })
    } else if (req.method === 'closeTab') {
      tabs2.delete(req.params.tabId)
      reply(true, { ok: true })
    } else if (req.method === 'cleanupTabs') {
      tabs2.clear()
      reply(true, { ok: true })
    } else if (req.method === 'tabOp') {
      const st = tabs2.get(req.params.tabId)
      const op = req.params.op
      const p = req.params.params || {}
      if (!st) return reply(true, { ok: false, error: 'Tab missing' })
      if (op === 'inspectPage') {
        const isGem = String(st.url || '').includes('gemini.google.com')
        reply(true, { ok: true, data: { url: st.url, title: isGem ? 'Google Gemini' : 'ChatGPT', bodyText: '', singleSubmit: true, ...(isGem ? { surfaceMode: 'chat' } : {}), hasTurnstile: false, hasInput: true, hasLoginPrompt: false, hasLoggedInMarker: true, hasLocalStorageAuth: true, readyState: 'complete' } })
      } else if (op === 'injectAndSubmit') {
        st.prompt = p.prompt || ''
        st.fileNames = Array.isArray(p.files) ? p.files.map((file) => file?.name).filter(Boolean) : []
        st.polls = 0
        st.count += 1
        st.urlSlow = st.url.includes('slow')
        st.slow = st.prompt.includes('[[slow]]') || st.urlSlow
        if (st.url === 'https://gemini.google.com/app' || st.url === 'https://gemini.google.com/app/') {
          st.url = `https://gemini.google.com/app/c/tab-${st.tabId}`
        }
        reply(true, { ok: true, data: { ok: true, remainingTextLen: 0 } })
      } else if (op === 'responseSnapshot' || op === 'waitForResponse') {
        st.polls += 1
        const snap =
          st.count === 0
            ? { count: 0, lastText: '', isGenerating: false, url: st.url }
            : (() => {
                const targetPolls = st.urlSlow ? 35 : st.slow ? 8 : 3
                const done = st.polls >= targetPolls
                const fileSuffix = st.fileNames.length ? ` [${st.fileNames.join(',')}]` : ''
                return {
                  count: st.count,
                  lastText: done ? `Done ${st.tabId}${fileSuffix}.` : `Part ${st.polls}`,
                  isGenerating: !done,
                  livePhase: done ? '' : '生成中…',
                  url: st.url,
                }
              })()
        const payload =
          op === 'waitForResponse'
            ? { ok: true, data: { revision: `${st.count}:${st.polls}:${snap.lastText.length}`, snapshot: snap } }
            : { ok: true, data: snap }
        const delayMs =
          op === 'waitForResponse'
            ? !snap.isGenerating && p.after
              ? Math.min(120, Math.max(25, Number(p.waitMs) || 80))
              : st.urlSlow
                ? 80
                : st.slow
                  ? 40
                  : 15
            : 0
        if (delayMs > 0) setTimeout(() => reply(true, payload), delayMs).unref()
        else reply(true, payload)
      } else if (op === 'getUrl') {
        reply(true, { ok: true, data: st.url })
      } else {
        reply(true, { ok: true, data: {} })
      }
    } else {
      reply(true, { ok: true })
    }
  })
  await ext2Acked
  await f.until(async () => (await f.cli('chats', 'status')).extensionConnected === true, 'ext2 connected')

  const fix1 = await f.cli('chats', 'create', '--name', 'Fix Prime', '--provider-id', 'gemini')
  await f.cli('chats', 'send', '--characters', JSON.stringify([fix1.id]), '--prompt', 'Round one prompt')
  await f.cli('chats', 'send', '--characters', JSON.stringify([fix1.id]), '--prompt', 'Round two prompt')
  const fix1Full = await f.cli('chats', 'get', fix1.id)
  assert.equal(fix1Full.rounds.length, 2)
  const round1Id = fix1Full.rounds[0].id
  const fix1OriginalUrl = fix1Full.sessionUrl
  assert.ok(fix1OriginalUrl)

  const forked = await f.cli('chats', 'fork', fix1.id, '--round-id', round1Id, '--name', 'Fix Clone')
  assert.notEqual(forked.id, fix1.id)
  assert.equal(forked.sessionUrl, null, 'Forked character must start with null sessionUrl')
  assert.equal(forked.forkedFromId, fix1.id)
  assert.equal(forked.forkedAtRoundId, round1Id)
  assert.equal(forked.rounds.length, 1)
  assert.equal((await f.cli('chats', 'get', fix1.id)).rounds.length, 2)
  assert.equal((await f.cli('chats', 'get', fix1.id)).sessionUrl, fix1OriginalUrl)
  pass('chats.fork clones character up to roundId into independent 1:1 character without mutating source')

  // Web login + WS /api/events subscription
  const webUser = await loginWeb()
  const wsEvents = []
  const webWs = new WebSocket(`${webUrl.replace('http', 'ws')}/api/events?client=${webUser.client}`, {
    headers: { Origin: webUrl, Cookie: webUser.cookie },
  })
  sockets.push(webWs)
  webWs.on('message', (d) => wsEvents.push(JSON.parse(d.toString('utf8'))))
  await new Promise((resolve, reject) => {
    webWs.once('open', resolve)
    webWs.once('error', reject)
  })

  // Upload attachment (including '..' filename, id resolution, malformed base64 rejection) & verify Web download + traversal protection
  const pngPayload = Buffer.from('FAKE_PNG_DATA').toString('base64')
  const uploaded = await f.cli('chats', 'attachment-upload', '--name', 'diagram.png', '--data-base64', pngPayload)
  assert.equal(uploaded.isImage, true)
  assert.equal(uploaded.mimeType, 'image/png')
  assert.ok(uploaded.url.startsWith('/api/chats-attachments/'))

  const doubleDotPayload = Buffer.from('DOUBLE_DOT_PAYLOAD').toString('base64')
  const uploadedDD = await f.cli('chats', 'attachment-upload', '--name', 'report..v2.txt', '--data-base64', doubleDotPayload)
  assert.equal(uploadedDD.name, 'report..v2.txt')

  const badB64 = await f.raw(webUser.token, 'chats', 'attachment-upload', '--name', 'bad.txt', '--data-base64', '!!!not-base64!!!')
  assert.equal(badB64.ok, false)
  assert.match(badB64.error, /base64/i)

  const attHttp = await fetch(`${webUrl}${uploaded.url}`, { headers: { Cookie: webUser.cookie, 'x-agents-client': webUser.client } })
  assert.equal(attHttp.status, 200)
  assert.equal(Buffer.from(await attHttp.arrayBuffer()).toString('base64'), pngPayload)
  const attByIdHttp = await fetch(`${webUrl}/api/chats-attachments/${uploadedDD.id}`, { headers: { Cookie: webUser.cookie, 'x-agents-client': webUser.client } })
  assert.equal(attByIdHttp.status, 200)
  assert.equal(await attByIdHttp.text(), 'DOUBLE_DOT_PAYLOAD')
  const attDDStoredHttp = await fetch(`${webUrl}${uploadedDD.url}`, { headers: { Cookie: webUser.cookie, 'x-agents-client': webUser.client } })
  assert.equal(attDDStoredHttp.status, 200)
  assert.equal((await fetch(`${webUrl}${uploaded.url}`, { headers: { 'x-agents-client': webUser.client } })).status, 401)
  assert.equal((await fetch(`${webUrl}/api/chats-attachments/..%2Fcontrol.token`, { headers: { Cookie: webUser.cookie, 'x-agents-client': webUser.client } })).status, 404)
  pass('chats.attachment-upload and authenticated /api/chats-attachments/ enforce base64 validation, id & .. filename resolution, auth, and traversal guards')

  // Attachment-only chats.send (no --prompt) using attachment id
  const attachOnlySend = await f.cli(
    'chats',
    'send',
    '--characters',
    JSON.stringify([fix1.id]),
    '--attachments',
    JSON.stringify([uploadedDD.id]),
  )
  assert.equal(attachOnlySend.results[0].ok, true)
  const fix1AttachOnly = await f.cli('chats', 'get', fix1.id)
  assert.ok(fix1AttachOnly.rounds.at(-1).assistantText.includes('report..v2.txt'))
  pass('attachment-only chats.send resolves attachment by id without requiring --prompt')

  // Parallel async send to fix1 & forked, then follow via BOTH Unix socket (full run + single-character) and Web /api/follow
  const asyncRun = await f.cli(
    'chats',
    'send',
    '--characters',
    JSON.stringify([fix1.id, forked.id]),
    '--prompt',
    '[[slow]] parallel fixture stream',
    '--attachments',
    JSON.stringify([uploaded.storedName]),
    '--async',
  )
  assert.ok(asyncRun.runId)
  assert.equal(asyncRun.results.length, 0)

  const [sockFollow, httpFollowRes] = await Promise.all([
    connectSocketFollow(webUser.token, 'chats.follow', { runId: asyncRun.runId }),
    fetch(`${webUrl}/api/follow`, {
      method: 'POST',
      headers: {
        Origin: webUrl,
        Cookie: webUser.cookie,
        'content-type': 'application/json',
        'x-agents-csrf': webUser.csrf,
        'x-agents-client': webUser.client,
      },
      body: JSON.stringify({ cmd: 'chats.follow', args: { runId: asyncRun.runId } }),
    }),
  ])
  assert.equal(httpFollowRes.status, 200)
  const httpFollowBody = await httpFollowRes.text()
  assert.ok(sockFollow.initial.ok)
  assert.ok(sockFollow.done)
  assert.ok(httpFollowBody.includes('"type":"done"'))
  assert.ok(httpFollowBody.includes('chats:stream'))

  await f.until(() => wsEvents.some((e) => e.channel === 'chats:stream' && e.payload?.runId === asyncRun.runId && e.payload?.event === 'complete'), 'WS chats:stream complete')
  const fix1After = await f.cli('chats', 'get', fix1.id)
  const forkedAfter = await f.cli('chats', 'get', forked.id)
  assert.notEqual(fix1After.sessionUrl, forkedAfter.sessionUrl)
  assert.ok(fix1After.rounds.at(-1).assistantText.includes('diagram.png'))
  pass('chats.send async streams chats:stream across Unix socket chats.follow, Web /api/follow, and WS /api/events')

  // True fast vs slow single-character chats.follow (--character without --run-id) using mock extension tabs
  {
    const cFast = await f.cli('chats', 'create', '--name', 'FastOne', '--provider-id', 'chatgpt', '--session-url', 'https://chatgpt.com/c/fast')
    const cSlow = await f.cli('chats', 'create', '--name', 'SlowOne', '--provider-id', 'chatgpt', '--session-url', 'https://chatgpt.com/c/slow')
    const batch = await f.cli('chats', 'send', '--characters', JSON.stringify([cFast.id, cSlow.id]), '--prompt', 'batch race', '--async')
    const charFollowRes = await connectSocketFollow(webUser.token, 'chats.follow', { characterId: cFast.id })
    assert.equal(charFollowRes.done, true)
    assert.ok(charFollowRes.events.some((e) => e.payload?.event === 'done' && e.payload?.characterId === cFast.id))
    assert.ok(!charFollowRes.events.some((e) => e.payload?.event === 'complete'), 'Single-character follow must not emit run-wide complete')
    const slowStateMid = await f.cli('chats', 'get', cSlow.id)
    assert.equal(slowStateMid.rounds.at(-1).status, 'streaming', 'cSlow must still be streaming when cFast single-character follow closed')
    await f.until(async () => (await f.cli('chats', 'get', cSlow.id)).rounds.at(-1).status === 'done', 'cSlow finishes')
    assert.ok(batch.runId)
    pass('chats.follow --character closes immediately on that character done without waiting for slower sibling or emitting complete')

    const relayEmployee = await f.create('Chrome conversation caller')
    const relayToken = await f.token(relayEmployee.id)
    await f.cli('chats', 'access', cFast.id, '--grants', JSON.stringify([{ employeeId: relayEmployee.id, level: 'send' }]), '--expected-revision', '0')
    const key = 'linked-chrome-demo'
    const prompt = 'Read this linked conversation'
    const accepted = await f.call(relayToken, 'chats', 'request', cFast.id, '--prompt', prompt, '--client-request-id', key)
    const answer = await f.call(relayToken, 'chats', 'request-status', cFast.id, '--client-request-id', key, '--wait-seconds', '8')
    assert.equal(answer.roundId, accepted.roundId)
    assert.equal(answer.status, 'done')
    assert.match(answer.reply, /^Done /)
    const matching = [...tabs2.values()].filter(tab => tab.prompt === prompt)
    assert.deepEqual(matching.map(tab => [tab.url, tab.count]), [['https://chatgpt.com/c/fast', 2]])
    pass('authorized employee sends and reads a reply through the Chrome extension protocol in the exact linked conversation')
  }

  // History & new-chat
  const hist = await f.cli('chats', 'history', fix1.id, '--limit', '1')
  assert.equal(hist.rounds.length, 1)
  const resetFix1 = await f.cli('chats', 'new-chat', fix1.id)
  assert.equal(resetFix1.sessionUrl, null)
  assert.equal(resetFix1.rounds.length, 0)
  pass('chats.history and chats.new-chat work cleanly')

  // 5. Authorization & Secretary parity (employee, manager, governor denied; operator & secretary full parity)
  const emp = await f.create('WorkerOne', 'employee')
  const mgr = await f.create('ManagerOne', 'manager')
  const gov = await f.create('GovOne', 'governor')
  const sec = await f.create('SecretaryOne', 'secretary')
  const empToken = await f.token(emp.id)
  const mgrToken = await f.token(mgr.id)
  const govToken = await f.token(gov.id)
  const secToken = await f.token(sec.id)

  for (const deniedToken of [empToken, mgrToken, govToken]) {
    const r1 = await f.raw(deniedToken, 'chats', 'status')
    assert.equal(r1.ok, false)
    assert.match(r1.error, /Secretary/i)
    const r2 = await f.raw(deniedToken, 'chats', 'create', '--name', 'Nope', '--provider-id', 'fixture')
    assert.equal(r2.ok, false)
  }

  const secStatus = await f.call(secToken, 'chats', 'status')
  assert.ok(secStatus.extensionPort > 0)
  const secChar = await f.call(secToken, 'chats', 'create', '--name', 'SecChar', '--provider-id', 'gemini')
  const secSend = await f.call(secToken, 'chats', 'send', '--characters', JSON.stringify([secChar.id]), '--prompt', 'Secretary run')
  assert.equal(secSend.results[0].ok, true)
  const secFork = await f.call(secToken, 'chats', 'fork', secChar.id, '--name', 'SecFork')
  assert.equal(secFork.forkedFromId, secChar.id)
  await f.call(secToken, 'chats', 'delete', secFork.id)
  await f.call(secToken, 'chats', 'delete', secChar.id)
  ext2.close()
  pass('Secretary and operator have parity on Chats administration, while other roles are denied')

  // 6. Startup recovery of interrupted 'streaming' round across Core restart
  const recChar = await f.cli('chats', 'create', '--name', 'RecoverMe', '--provider-id', 'fixture')
  const charFile = path.join(f.env.AEXUS_BOT_HOME, 'chats-web', `${recChar.id}.json`)
  await f.stop()
  const rawChar = JSON.parse(fs.readFileSync(charFile, 'utf8'))
  rawChar.rounds.push({
    id: 'cr_in_flight',
    prompt: 'crash mid-turn',
    attachments: [],
    assistantText: 'partial output before crash',
    status: 'streaming',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  })
  fs.writeFileSync(charFile, JSON.stringify(rawChar))
  await f.start()
  const recovered = await f.cli('chats', 'get', recChar.id)
  assert.equal(recovered.rounds[0].status, 'interrupted')
  assert.equal(recovered.rounds[0].assistantText, 'partial output before crash')
  pass('startup recovery transitions leftover streaming rounds to interrupted')

  // Verify remote CLI over AEXUS_BOT_URL works for chats.list
  const remoteCli = await execFileAsync(process.execPath, [path.join(root, 'bin/agents'), 'chats', 'list', '--json'], {
    env: { ...f.env, AEXUS_BOT_URL: webUrl, AEXUS_BOT_TOKEN: webUser.token },
    timeout: 15000,
  })
  assert.equal(JSON.parse(remoteCli.stdout).ok, true)
  pass(`remote HTTP CLI executes chats.list cleanly (${checks} checks passed)`)
} finally {
  for (const s of sockets) {
    try {
      s.terminate()
    } catch {}
  }
  await f.close()
  fs.rmSync(chromeMockDir, { recursive: true, force: true })
}
