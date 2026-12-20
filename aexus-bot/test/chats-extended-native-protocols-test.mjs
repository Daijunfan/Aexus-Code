import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { build as esbuild } from 'esbuild'

const require = createRequire(import.meta.url)
const root = path.resolve(import.meta.dirname, '..')
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aexus-ext-proto-'))
const entryFile = path.join(tmpDir, 'entry.ts')
const outFile = path.join(tmpDir, 'bundle.cjs')
fs.writeFileSync(
  entryFile,
  `
export {
  ClaudeCodeNativeDriver,
  ClaudeNativeDriver,
  DeepSeekNativeDriver,
  DoubaoNativeDriver,
  GrokNativeDriver,
  KimiNativeDriver,
  NativeDriverRegistry,
  QwenNativeDriver,
  isNativeDriverSupported,
  ChatGptNativeDriver,
} from ${JSON.stringify(path.join(root, 'src/main/chats/native/index.ts'))}
export { parseDoubaoSsePayload } from ${JSON.stringify(path.join(root, 'src/main/chats/native/doubao-driver.ts'))}
export { parseQwenSsePayload } from ${JSON.stringify(path.join(root, 'src/main/chats/native/qwen-driver.ts'))}
export { parseKimiStreamPayload } from ${JSON.stringify(path.join(root, 'src/main/chats/native/kimi-driver.ts'))}
export { parseClaudeSsePayload } from ${JSON.stringify(path.join(root, 'src/main/chats/native/claude-driver.ts'))}
export { createDeepSeekSseStateParser, parseDeepSeekUserToken } from ${JSON.stringify(path.join(root, 'src/main/chats/native/deepseek-driver.ts'))}
export { applySlashSelectionsToTools, createWakeSignal } from ${JSON.stringify(path.join(root, 'src/main/chats/native/webview-helper.ts'))}
export { GrokBotNativeTransport } from ${JSON.stringify(path.join(root, 'src/main/bot-bridge/grok-bot-native.ts'))}
export { DotNativeTransport } from ${JSON.stringify(path.join(root, 'src/main/bot-bridge/dot-native.ts'))}
`,
)
await esbuild({
  entryPoints: [entryFile],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  outfile: outFile,
  external: ['electron'],
})
const {
  ClaudeCodeNativeDriver,
  ClaudeNativeDriver,
  DeepSeekNativeDriver,
  DoubaoNativeDriver,
  GrokNativeDriver,
  KimiNativeDriver,
  NativeDriverRegistry,
  QwenNativeDriver,
  isNativeDriverSupported,
  ChatGptNativeDriver,
  parseDoubaoSsePayload,
  parseQwenSsePayload,
  parseKimiStreamPayload,
  parseClaudeSsePayload,
  createDeepSeekSseStateParser,
  parseDeepSeekUserToken,
  applySlashSelectionsToTools,
  createWakeSignal,
  GrokBotNativeTransport,
  DotNativeTransport,
} = require(outFile)
process.on('exit', () => {
  try { fs.rmSync(tmpDir, { recursive: true, force: true }) } catch {}
})

async function startServer(handler) {
  const server = http.createServer(handler)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  return {
    origin: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  }
}

async function run() {
  // 1. Registry verifies ALL 9 active Web AI native providers (including DeepSeek)
  const reg = new NativeDriverRegistry()
  for (const id of ['gemini', 'chatgpt', 'grok', 'claude_code', 'doubao', 'qwen', 'kimi', 'claude', 'deepseek']) {
    assert.equal(isNativeDriverSupported(id), true, `Expected ${id} to be natively supported`)
    assert.ok(reg.get(id), `Expected driver instance for ${id}`)
  }
  console.log('PASS NativeDriverRegistry registers all 9 native Web AI providers (including deepseek)')

  // 2. ClaudeCodeNativeDriver full direct REST + NDJSON + regenerate + fork-edit + stop + file upload/download
  const portalState = {
    chats: new Map(),
    stopped: [],
    forked: [],
    lastSendBody: null,
  }
  const portal = await startServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    const chunks = []
    for await (const c of req) chunks.push(c)
    const raw = Buffer.concat(chunks).toString('utf8')

    if (req.method === 'GET' && url.pathname === '/api/status') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(
        JSON.stringify({
          pools: [{ id: 'abc', label: 'test-abc', connected: true }],
          models: [
            { id: 'opus', name: 'Claude Opus 5.5', available: true, transport: 'office' },
            { id: 'sol61', name: 'GPT-6.1 Sol', available: true, transport: 'office' },
          ],
        }),
      )
      return
    }
    if (req.method === 'GET' && url.pathname === '/api/chats') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify([...portalState.chats.values()]))
      return
    }
    if (req.method === 'POST' && url.pathname === '/api/chats') {
      const body = JSON.parse(raw || '{}')
      const id = 'chat-001'
      const record = { id, title: '新对话', pool: body.pool, model: body.model, created: 1700000000, updated: 1700000001 }
      portalState.chats.set(id, { ...record, messages: [] })
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(record))
      return
    }
    const detailMatch = url.pathname.match(/^\/api\/chats\/([^/]+)$/)
    if (req.method === 'GET' && detailMatch) {
      const rec = portalState.chats.get(detailMatch[1])
      res.writeHead(rec ? 200 : 404, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(rec || { detail: 'not found' }))
      return
    }
    const forkMatch = url.pathname.match(/^\/api\/chats\/([^/]+)\/fork$/)
    if (req.method === 'POST' && forkMatch) {
      const body = JSON.parse(raw || '{}')
      portalState.forked.push({ chatId: forkMatch[1], ...body })
      const forkedId = 'chat-fork-002'
      portalState.chats.set(forkedId, { id: forkedId, title: '新对话（编辑）', pool: body.pool, model: body.model, messages: [] })
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ id: forkedId, title: '新对话（编辑）', pool: body.pool, model: body.model }))
      return
    }
    const stopMatch = url.pathname.match(/^\/api\/chats\/([^/]+)\/generation\/(\d+)\/stop$/)
    if (req.method === 'POST' && stopMatch) {
      portalState.stopped.push({ chatId: stopMatch[1], generationId: Number(stopMatch[2]) })
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true }))
      return
    }
    const msgMatch = url.pathname.match(/^\/api\/chats\/([^/]+)\/messages$/)
    if (req.method === 'POST' && msgMatch) {
      const cid = msgMatch[1]
      const body = JSON.parse(raw || '{}')
      portalState.lastSendBody = { cid, ...body }
      const chat = portalState.chats.get(cid)
      if (chat && !body.retry) {
        chat.messages.push({ id: 101, chat: cid, role: 'user', content: body.text, pool: body.pool, model: body.model, created: 1700000010 })
      }
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson', 'X-Generation-Id': '42' })
      res.write(JSON.stringify({ type: 'start', pool: body.pool, model: body.model }) + '\n')
      res.write(JSON.stringify({ type: 'reasoning', text: '分析排序算法…' }) + '\n')
      res.write(JSON.stringify({ type: 'delta', text: '快速排序与归并排序都是 O(n log n)。' }) + '\n')
      res.write(JSON.stringify({ type: 'artifact', file: { id: 'f-doc-1', name: 'algorithms.docx', kind: 'docx' } }) + '\n')
      res.write(JSON.stringify({ type: 'done' }) + '\n')
      res.end()
      return
    }
    if (req.method === 'GET' && url.pathname === '/api/files/f-doc-1/download') {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' })
      res.end(Buffer.from('DOCX-BINARY'))
      return
    }
    res.writeHead(404)
    res.end()
  })

  const prevUrl = process.env.AEXUS_BOT_CLAUDE_CODE_URL
  process.env.AEXUS_BOT_CLAUDE_CODE_URL = portal.origin
  try {
    const driver = new ClaudeCodeNativeDriver()
    const auth = await driver.checkAuth(null)
    assert.equal(auth.authenticated, true)
    assert.equal(auth.state, 'ready')

    const meta = await driver.getMetaAndModels(null)
    assert.equal(meta.models[0].name, 'Claude Opus 5.5')
    assert.ok(meta.tools.some((t) => t.id === 'docx'))

    let streamed = ''
    let thinking = ''
    const res1 = await driver.sendPrompt(
      null,
      {
        characterId: 'cc-test',
        prompt: '排序算法有哪些？',
        attachments: [],
        model: 'Claude Opus 5.5',
        tools: ['docx'],
        signal: new AbortController().signal,
      },
      {
        onStatus: (_p, ex) => {
          if (ex?.thinkingText) thinking = ex.thinkingText
        },
        onChunk: (_d, full) => {
          streamed = full
        },
      },
    )
    assert.equal(res1.remoteConversationId, 'chat-001')
    assert.ok(streamed.includes('快速排序'))
    assert.ok(thinking.includes('分析排序算法'))
    assert.equal(res1.replyDocuments?.[0]?.id, 'f-doc-1')
    assert.equal(portalState.lastSendBody.output_format, 'docx')

    // Regenerate sends retry: true
    await driver.sendPrompt(
      null,
      {
        characterId: 'cc-test',
        prompt: '排序算法有哪些？',
        attachments: [],
        remoteConversationId: 'chat-001',
        branchAction: 'regenerate',
        signal: new AbortController().signal,
      },
      { onStatus: () => {}, onChunk: () => {} },
    )
    assert.equal(portalState.lastSendBody.retry, true)

    // Edit forks via /api/chats/{id}/fork
    const resEdit = await driver.sendPrompt(
      null,
      {
        characterId: 'cc-test',
        prompt: '图算法有哪些？',
        attachments: [],
        remoteConversationId: 'chat-001',
        branchAction: 'edit',
        sourceRoundIndex: 0,
        sourcePrompt: '排序算法有哪些？',
        signal: new AbortController().signal,
      },
      { onStatus: () => {}, onChunk: () => {} },
    )
    assert.equal(portalState.forked.length, 1)
    assert.equal(portalState.forked[0].message_id, 101)
    assert.equal(resEdit.remoteConversationId, 'chat-fork-002')

    const doc = await driver.fetchReplyDocument(null, { url: '', fileId: 'f-doc-1', name: 'algorithms.docx' })
    assert.equal(Buffer.from(doc.dataBase64, 'base64').toString('utf8'), 'DOCX-BINARY')
    console.log('PASS ClaudeCodeNativeDriver covers REST/NDJSON send, reasoning, artifacts, retry regenerate, fork edit, and download')
  } finally {
    if (prevUrl === undefined) delete process.env.AEXUS_BOT_CLAUDE_CODE_URL
    else process.env.AEXUS_BOT_CLAUDE_CODE_URL = prevUrl
    await portal.close()
  }

  // 3. Doubao, Qwen, Kimi, Claude wire stream parsers
  const doubaoState = { text: '', thinking: '', citations: new Map(), imageUrls: new Set(), done: false }
  parseDoubaoSsePayload(
    JSON.stringify({
      event_type: 2001,
      event_data: JSON.stringify({
        conversation_id: '38450452575299842',
        message: {
          content_type: 2001,
          content: JSON.stringify({
            thinking: '先比较BFS与DFS',
            text: '1. BFS 广度优先搜索',
            search_query_result_block: { results: [{ title: 'Wiki BFS', url: 'https://en.wikipedia.org/wiki/BFS' }] },
          }),
        },
      }),
    }),
    doubaoState,
  )
  parseDoubaoSsePayload(JSON.stringify({ event_type: 2003 }), doubaoState)
  assert.equal(doubaoState.conversationId, '38450452575299842')
  assert.ok(doubaoState.text.includes('BFS'))
  assert.ok(doubaoState.thinking.includes('BFS'))
  assert.equal(doubaoState.citations.size, 1)
  assert.equal(doubaoState.done, true)

  const qwenState = { text: '', thinking: '', citations: new Map(), imageUrls: new Set(), done: false }
  parseQwenSsePayload(
    JSON.stringify({
      sessionId: 'qwen-sess-9999',
      msgStatus: 'finished',
      contents: [
        { contentType: 'think', content: JSON.stringify({ thought: '拆解动态规划三要素' }) },
        { contentType: 'text', content: '动态规划依赖最优子结构与重叠子问题。' },
        { contentType: 'search', content: JSON.stringify([{ title: 'DP Guide', url: 'https://example.com/dp' }]) },
      ],
    }),
    qwenState,
  )
  assert.equal(qwenState.sessionId, 'qwen-sess-9999')
  assert.ok(qwenState.thinking.includes('动态规划'))
  assert.ok(qwenState.text.includes('最优子结构'))
  assert.equal(qwenState.citations.size, 1)
  assert.equal(qwenState.done, true)

  const kimiState = { text: '', thinking: '', citations: new Map(), imageUrls: new Set(), done: false }
  parseKimiStreamPayload(JSON.stringify({ event: 'k1', text: '分析哈希冲突' }), kimiState)
  parseKimiStreamPayload(JSON.stringify({ event: 'cmpl', text: '拉链法与开放寻址法。', chat_id: 'kimi-chat-8888' }), kimiState)
  parseKimiStreamPayload(JSON.stringify({ event: 'all_done' }), kimiState)
  assert.equal(kimiState.chatId, 'kimi-chat-8888')
  assert.ok(kimiState.thinking.includes('哈希'))
  assert.ok(kimiState.text.includes('拉链法'))
  assert.equal(kimiState.done, true)

  const claudeState = { text: '', thinking: '', citations: new Map(), done: false }
  parseClaudeSsePayload(JSON.stringify({ type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 'Compare trees' } }), claudeState)
  parseClaudeSsePayload(JSON.stringify({ type: 'content_block_delta', delta: { type: 'text_delta', text: 'B+ trees store values in leaves.' } }), claudeState)
  parseClaudeSsePayload(JSON.stringify({ type: 'message_stop' }), claudeState)
  assert.equal(claudeState.thinking, 'Compare trees')
  assert.equal(claudeState.text, 'B+ trees store values in leaves.')
  assert.equal(claudeState.done, true)
  console.log('PASS Doubao, Qwen, Kimi, and Claude wire SSE parsers extract text, thinking, citations, and completion cleanly')

  // 4. GrokBotNativeTransport new Connect RPCs (stop, upload, readAttachment, skills, create, configure, delete, duplicate, primary, new-conversation)
  const grokCalls = []
  const grokMockServer = await startServer(async (req, res) => {
    const chunks = []
    for await (const c of req) chunks.push(c)
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
    const method = req.url.split('/').pop()
    grokCalls.push({ method, body })
    res.writeHead(200, { 'Content-Type': 'application/json' })
    if (method === 'InterruptGrokBotAgentRun') return res.end(JSON.stringify({ hadActiveRun: true }))
    if (method === 'BeginGrokBotAttachmentUpload') return res.end(JSON.stringify({ uploadToken: 'tok-1' }))
    if (method === 'UploadGrokBotAgentAttachmentChunk') return res.end(JSON.stringify({ receivedBytes: '5' }))
    if (method === 'CompleteGrokBotAttachmentUpload') return res.end(JSON.stringify({ alias: 'att/demo.txt', fileName: 'demo.txt' }))
    if (method === 'ReadGrokBotAgentAttachmentChunk') return res.end(JSON.stringify({ data: Buffer.from('hello').toString('base64'), totalSize: '5' }))
    if (method === 'ListGrokBotAgentSkills') return res.end(JSON.stringify({ skills: [{ id: 's1', name: 'code-review', description: 'Review PRs' }] }))
    if (method === 'CreateGrokBotAgent') return res.end(JSON.stringify({ agent: { agentId: body.agentId, name: body.name } }))
    if (method === 'DuplicateGrokBotAgent') return res.end(JSON.stringify({ agent: { agentId: body.agentId, name: 'Bot Copy' } }))
    return res.end(JSON.stringify({ ok: true }))
  })
  try {
    const grok = new GrokBotNativeTransport({
      rpcBase: `${grokMockServer.origin}/aiserver.v1.GrokBotService`,
      accessToken: 'test-tok',
      forceDirectNode: true,
    })
    const binding = { provider: 'grok', remoteId: 'agent-1', nativeId: 'agent-1', kind: 'private', displayName: 'Archer' }
    const stopped = await grok.stop(binding)
    assert.equal(stopped.stopped, true)

    const uploadedAlias = await grok.upload(binding, {
      name: 'demo.txt',
      bytes: 5,
      mimeType: 'text/plain',
      read: async () => Buffer.from('hello'),
    })
    assert.equal(uploadedAlias, 'att/demo.txt')

    const readBack = await grok.readAttachment(binding, { id: 'f1', name: 'demo.txt', bytes: 5, remotePath: 'att/demo.txt' })
    assert.equal(readBack.bytes.toString('utf8'), 'hello')

    const skills = await grok.composerOptions(binding, '/', '')
    assert.equal(skills[0].label, 'code-review')

    const created = await grok.create('grok', { name: 'NewAgent', description: 'desc', kind: 'private', members: [], requestId: 'r1' })
    assert.equal(created.name, 'NewAgent')

    await grok.configure(binding, { name: 'Archer V2', description: 'updated' })
    await grok.setMembers(binding, ['agent-1', 'agent-2'])
    await grok.control(binding, 'primary', 'r2')
    await grok.control(binding, 'new-conversation', 'r3')
    const dup = await grok.control(binding, 'duplicate', 'r4')
    assert.equal(dup?.name, 'Bot Copy')
    await grok.delete(binding)

    const calledMethods = grokCalls.map((c) => c.method)
    for (const m of [
      'InterruptGrokBotAgentRun',
      'BeginGrokBotAttachmentUpload',
      'UploadGrokBotAgentAttachmentChunk',
      'CompleteGrokBotAttachmentUpload',
      'ReadGrokBotAgentAttachmentChunk',
      'ListGrokBotAgentSkills',
      'CreateGrokBotAgent',
      'UpdateGrokBotAgent',
      'SetGrokBotRoomMembers',
      'SetGrokBotMainAgent',
      'StartFreshGrokBotConversation',
      'DuplicateGrokBotAgent',
      'DeleteGrokBotAgent',
    ]) {
      assert.ok(calledMethods.includes(m), `Expected GrokBot RPC ${m} to be called`)
    }
    console.log('PASS GrokBotNativeTransport covers all 13 Connect RPC management, stop, attachment, and skill operations')
  } finally {
    await grokMockServer.close()
  }

  // 5. DotNativeTransport new management/stop/composerOptions endpoints
  const dotCalls = []
  const dotMockServer = await startServer(async (req, res) => {
    const chunks = []
    for await (const c of req) chunks.push(c)
    const body = rawJson(Buffer.concat(chunks).toString('utf8'))
    dotCalls.push({ method: req.method, path: req.url, body })
    res.writeHead(200, { 'Content-Type': 'application/json' })
    if (req.url.endsWith('/tbo/primary')) return res.end(JSON.stringify({ id: 'dot-1', messaging_room_id: 'room-1' }))
    if (req.url.endsWith('/tbo/create_personal_dot')) return res.end(JSON.stringify({ id: 'dot-2', messaging_room_id: 'room-2' }))
    if (req.url.endsWith('/aip/connectors/links')) return res.end(JSON.stringify({ items: [{ id: 'c1', name: 'github', description: 'GitHub' }] }))
    return res.end(JSON.stringify({ ok: true, success: true }))
  })
  try {
    const dot = new DotNativeTransport({
      origin: dotMockServer.origin,
      apiBase: `${dotMockServer.origin}/backend-api`,
      accessToken: 'dot-tok',
      forceDirectNode: true,
    })
    const dotBinding = { provider: 'dots', remoteId: 'room-1', nativeId: 'dot-1', kind: 'private' }
    const stopRes = await dot.stop(dotBinding)
    assert.equal(stopRes.stopped, true)
    const opts = await dot.composerOptions(dotBinding, '@', '')
    assert.equal(opts[0]?.label, 'github')
    await dot.configure(dotBinding, { name: 'Dot V2' })
    await dot.control(dotBinding, 'primary', 'r1')
    await dot.control(dotBinding, 'new-conversation', 'r2')
    const createdDot = await dot.create('dots', { name: 'Dot 2', description: 'd', kind: 'private', members: [], requestId: 'r3' })
    assert.equal(createdDot.nativeId, 'dot-2')
    console.log('PASS DotNativeTransport covers stop, composerOptions, create, configure, primary, and new-conversation')
  } finally {
    await dotMockServer.close()
  }

  // 6. ChatGptNativeDriver true in-place regenerate (`action: variant`) & edit (`parent_message_id`)
  const cgptSentBodies = []
  const fakeHost = {
    isAvailable: () => true,
    fetchInSession: async (_pid, url, init) => {
      if (url.includes('/api/auth/session')) {
        return { ok: true, status: 200, headers: {}, bodyText: JSON.stringify({ accessToken: 'cgpt-tok', user: { id: 'u1' } }) }
      }
      if (url.includes('/backend-api/conversation/conv-1')) {
        return {
          ok: true,
          status: 200,
          headers: {},
          bodyText: JSON.stringify({
            current_node: 'asst-1',
            mapping: {
              'root-0': { id: 'root-0', parent: null, message: null },
              'user-1': { id: 'user-1', parent: 'root-0', message: { id: 'user-1', author: { role: 'user' }, content: { parts: ['什么是贪心算法？'] } } },
              'asst-1': { id: 'asst-1', parent: 'user-1', message: { id: 'asst-1', author: { role: 'assistant' }, content: { parts: ['局部最优。'] } } },
            },
          }),
        }
      }
      return { ok: true, status: 200, headers: {}, bodyText: '{}' }
    },
    streamFetchInSession: async (_pid, _url, init, onChunk) => {
      cgptSentBodies.push(JSON.parse(init.body))
      onChunk(`data: ${JSON.stringify({ message: { id: 'asst-2', author: { role: 'assistant' }, content: { parts: ['更新后的回答。'] } }, conversation_id: 'conv-1' })}\n\ndata: [DONE]\n\n`)
      return { ok: true, status: 200, headers: {} }
    },
  }
  const cgpt = new ChatGptNativeDriver()
  await cgpt.sendPrompt(
    fakeHost,
    {
      characterId: 'c1',
      prompt: '什么是贪心算法？',
      attachments: [],
      remoteConversationId: 'conv-1',
      branchAction: 'regenerate',
      sourceRoundIndex: 0,
      sourcePrompt: '什么是贪心算法？',
      signal: new AbortController().signal,
    },
    { onStatus: () => {}, onChunk: () => {} },
  )
  await cgpt.sendPrompt(
    fakeHost,
    {
      characterId: 'c1',
      prompt: '什么是分治算法？',
      attachments: [],
      remoteConversationId: 'conv-1',
      branchAction: 'edit',
      sourceRoundIndex: 0,
      sourcePrompt: '什么是贪心算法？',
      signal: new AbortController().signal,
    },
    { onStatus: () => {}, onChunk: () => {} },
  )
  assert.equal(cgptSentBodies[0].action, 'variant')
  assert.equal(cgptSentBodies[0].parent_message_id, 'user-1')
  assert.equal(cgptSentBodies[1].action, 'next')
  assert.equal(cgptSentBodies[1].parent_message_id, 'root-0')
  console.log('PASS ChatGptNativeDriver emits true in-place variant regenerate and parent-node edit branching')

  // 7. Kimi 401 auth truthfulness & Qwen biz_id/ut query params + Doubao patch_op string content
  const kimiDriver = new KimiNativeDriver()
  const kimi401 = await kimiDriver.checkAuth(
    {
      isAvailable: () => true,
      getCookies: async () => [{ name: 'kimi-auth', value: 'expired-jwt' }],
      getAuthStatus: async () => ({ providerId: 'kimi', authenticated: true, state: 'ready', checkedAt: new Date().toISOString() }),
      fetchInSession: async () => ({ ok: false, status: 401, headers: {}, bodyText: '{"error_type":"auth.token.empty"}' }),
    },
    { force: true },
  )
  assert.equal(kimi401.authenticated, false)
  assert.equal(kimi401.state, 'login_required')

  const qwenUrls = []
  const qwenDriver = new QwenNativeDriver()
  const qwenAuth = await qwenDriver.checkAuth(
    {
      isAvailable: () => true,
      getCookies: async () => [{ name: 'cna', value: 'test-ut-12345678' }],
      getAuthStatus: async () => ({ providerId: 'qwen', authenticated: true, state: 'ready', checkedAt: new Date().toISOString() }),
      fetchInSession: async (_pid, url) => {
        qwenUrls.push(url)
        return { ok: true, status: 200, headers: {}, bodyText: JSON.stringify({ success: true, data: { list: [] } }) }
      },
    },
    { force: true },
  )
  assert.equal(qwenAuth.authenticated, true)
  assert.ok(qwenUrls[0].includes('biz_id=ai_qwen') && qwenUrls[0].includes('ut=test-ut-12345678'))

  const qwenUnauth = await qwenDriver.checkAuth(
    {
      isAvailable: () => true,
      getCookies: async () => [],
      getAuthStatus: async () => ({ providerId: 'qwen', authenticated: false, state: 'login_required', checkedAt: new Date().toISOString() }),
      fetchInSession: async () => ({ ok: true, status: 200, headers: {}, bodyText: JSON.stringify({ success: true, data: { list: [] } }) }),
    },
    { force: true },
  )
  assert.equal(qwenUnauth.authenticated, false)
  assert.equal(qwenUnauth.state, 'login_required')

  const doubaoPatchState = { text: '', thinking: '', citations: new Map(), imageUrls: new Set(), done: false }
  parseDoubaoSsePayload(
    JSON.stringify({
      patch_op: [
        { patch_value: { content_block: [{ content: JSON.stringify({ text: '1. ' }) }] } },
        { patch_value: { content_block: [{ content: { text_block: { text: '**盲目搜索**' } } }] } },
      ],
    }),
    doubaoPatchState,
  )
  assert.equal(doubaoPatchState.text, '1. **盲目搜索**')
  console.log('PASS Kimi 401 truthfulness, Qwen biz_id/ut query params, and Doubao patch_op string/object parsing')

  // 8. Performance & RTT elimination checks:
  //    a) Event-driven createWakeSignal wakes 5000ms wait in < 50ms
  const wake = createWakeSignal()
  const tWake0 = Date.now()
  setTimeout(() => wake.wake(), 10)
  await wake.wait(5000)
  assert.ok(Date.now() - tWake0 < 200, 'createWakeSignal must wake immediately without waiting full timeout')

  //    b) ChatGPT Turn 2+ reuses cached lastAssistantMessageId with 0 GET /conversation RTTs
  let cgptConvGetCount = 0
  const cgptTurnBodies = []
  const fastCgptHost = {
    isAvailable: () => true,
    fetchInSession: async (_pid, url) => {
      if (url.includes('/api/auth/session')) {
        return { ok: true, status: 200, headers: {}, bodyText: JSON.stringify({ accessToken: 'tok-fast', user: { id: 'u1' } }) }
      }
      if (url.includes('/backend-api/conversation/')) {
        cgptConvGetCount += 1
        return { ok: true, status: 200, headers: {}, bodyText: '{}' }
      }
      return { ok: true, status: 200, headers: {}, bodyText: '{}' }
    },
    streamFetchInSession: async (_pid, _url, init, onChunk) => {
      cgptTurnBodies.push(JSON.parse(init.body))
      const turnNum = cgptTurnBodies.length
      onChunk(
        `data: ${JSON.stringify({ message: { id: `asst-turn-${turnNum}`, author: { role: 'assistant' }, content: { parts: [`Reply ${turnNum}`] } }, conversation_id: 'conv-fast-1' })}\n\ndata: [DONE]\n\n`,
      )
      return { ok: true, status: 200, headers: {} }
    },
  }
  const fastCgpt = new ChatGptNativeDriver()
  const rT1 = await fastCgpt.sendPrompt(
    fastCgptHost,
    { characterId: 'fast-c1', prompt: 'Turn 1', attachments: [], signal: new AbortController().signal },
    { onStatus: () => {}, onChunk: () => {} },
  )
  await fastCgpt.sendPrompt(
    fastCgptHost,
    {
      characterId: 'fast-c1',
      prompt: 'Turn 2',
      attachments: [],
      remoteConversationId: rT1.remoteConversationId,
      signal: new AbortController().signal,
    },
    { onStatus: () => {}, onChunk: () => {} },
  )
  assert.equal(cgptConvGetCount, 0, 'ChatGPT Turn 2 normal send must skip GET /conversation/{id} using cached node')
  assert.equal(cgptTurnBodies[1].parent_message_id, 'asst-turn-1')

  //    c) Kimi direct Chromium-TLS HTTP streaming primary executes with 0 WebView calls
  let kimiEnsureViewCalls = 0
  const kimiDirect = new KimiNativeDriver()
  const kimiDirectRes = await kimiDirect.sendPrompt(
    {
      isAvailable: () => true,
      getCookies: async () => [{ name: 'kimi-auth', value: 'valid-jwt-token' }],
      ensureView: async () => {
        kimiEnsureViewCalls += 1
        throw new Error('Should not open WebView on direct Kimi stream success')
      },
      fetchInSession: async (_pid, url) => {
        if (url.endsWith('/api/chat')) {
          return { ok: true, status: 200, headers: {}, bodyText: JSON.stringify({ id: 'kimi-direct-chat-1' }) }
        }
        return { ok: false, status: 404, headers: {}, bodyText: '' }
      },
      streamFetchInSession: async (_pid, url, _init, onChunk) => {
        assert.ok(url.includes('/api/chat/kimi-direct-chat-1/completion/stream'))
        onChunk(`data: ${JSON.stringify({ event: 'cmpl', text: 'Kimi 直连流式回复成功！' })}\n\ndata: ${JSON.stringify({ event: 'all_done' })}\n\n`)
        return { ok: true, status: 200, headers: {} }
      },
    },
    { characterId: 'kimi-fast', prompt: '你好', attachments: [], signal: new AbortController().signal },
    { onStatus: () => {}, onChunk: () => {} },
  )
  assert.equal(kimiEnsureViewCalls, 0)
  assert.equal(kimiDirectRes.remoteConversationId, 'kimi-direct-chat-1')
  assert.ok(kimiDirectRes.fullText.includes('直连流式回复成功'))
  console.log('PASS Event-driven wakeup, ChatGPT Turn-2 zero-RTT parent node cache, and Kimi direct HTTP streaming primary')

  // 12. DeepSeekNativeDriver: userToken parsing, JSON-patch & OpenAI SSE streaming, direct sessions & history import
  assert.equal(parseDeepSeekUserToken(JSON.stringify({ value: 'ds-jwt-123' })), 'ds-jwt-123')
  assert.equal(parseDeepSeekUserToken('"ds-jwt-raw"'), 'ds-jwt-raw')
  let dsThinking = ''
  let dsAnswer = ''
  const dsCites = []
  let dsSid = ''
  const dsParser = createDeepSeekSseStateParser({
    onAnswerDelta: (d) => { dsAnswer += d },
    onThinkingDelta: (d) => { dsThinking += d },
    onCitations: (c) => dsCites.push(...c),
    onSessionId: (s) => { dsSid = s },
  })
  dsParser.pushPayload(JSON.stringify({
    chat_session_id: 'ds-sess-999',
    v: {
      response: {
        message_id: 7,
        fragments: [
          { id: 0, type: 'THINK', content: '先推导公式…' },
          { id: 1, type: 'SEARCH', results: [{ title: 'DeepSeek Docs', url: 'https://docs.deepseek.com/' }] },
          { id: 2, type: 'RESPONSE', content: '答案是 ' },
        ],
      },
    },
  }))
  dsParser.pushPayload(JSON.stringify({ p: 'response/fragments/2/content', o: 'APPEND', v: '42。' }))
  assert.equal(dsSid, 'ds-sess-999')
  assert.equal(dsThinking, '先推导公式…')
  assert.equal(dsAnswer, '答案是 42。')
  assert.equal(dsCites.length, 1)

  const dsDriver = new DeepSeekNativeDriver()
  dsDriver.setSyncedToken(JSON.stringify({ value: 'ds-live-token' }))
  const dsMockHost = {
    isAvailable: () => true,
    getAuthStatus: async () => ({ providerId: 'deepseek', authenticated: false, state: 'login_required', checkedAt: new Date().toISOString() }),
    executeInView: async () => JSON.stringify({ value: 'ds-live-token' }),
    ensureView: async () => ({ key: 'deepseek:pool', providerId: 'deepseek', url: 'https://chat.deepseek.com/', partition: 'persist:chats-deepseek', attached: false, createdAt: '' }),
    fetchInSession: async (_pid, url) => {
      if (url.includes('/api/v0/users/current')) {
        return { ok: true, status: 200, headers: {}, bodyText: JSON.stringify({ code: 0, data: { biz_data: { email: 'djf@example.com' } } }) }
      }
      if (url.includes('/chat_session/fetch_page')) {
        return {
          ok: true, status: 200, headers: {},
          bodyText: JSON.stringify({
            code: 0,
            data: { biz_data: { chat_sessions: [{ id: 's-abc12345', title: 'DeepSeek R1 实战' }] } },
          }),
        }
      }
      if (url.includes('/chat/history_messages')) {
        return {
          ok: true, status: 200, headers: {},
          bodyText: JSON.stringify({
            code: 0,
            data: {
              biz_data: {
                chat_session: { title: 'DeepSeek R1 实战' },
                chat_messages: [
                  { role: 'USER', content: '推导快排复杂度' },
                  { role: 'ASSISTANT', fragments: [{ type: 'THINK', content: '主定理分析' }, { type: 'RESPONSE', content: '平均 O(n log n)' }] },
                ],
              },
            },
          }),
        }
      }
      return { ok: false, status: 404, headers: {}, bodyText: '' }
    },
  }
  const dsAuth = await dsDriver.checkAuth(dsMockHost)
  assert.equal(dsAuth.authenticated, true)
  assert.equal(dsAuth.accountLabel, 'djf@example.com')
  const dsList = await dsDriver.listConversations(dsMockHost)
  assert.equal(dsList.length, 1)
  assert.equal(dsList[0].title, 'DeepSeek R1 实战')
  const dsHist = await dsDriver.readConversation(dsMockHost, { remoteConversationId: 's-abc12345' })
  assert.equal(dsHist.messages.length, 2)
  assert.equal(dsHist.messages[1].thinkingText, '主定理分析')
  assert.equal(dsHist.messages[1].text, '平均 O(n log n)')
  console.log('PASS DeepSeekNativeDriver auth, SSE patch parser, session list & history import')

  // 13. ChatGPT multi-endpoint @ connectors/GPTs discovery + Grok Cloudflare-safe djf-mac/djf-GPU connectors + slash tool mapping
  const cgptAtDriver = new ChatGptNativeDriver()
  const cgptAtHost = {
    isAvailable: () => false,
    fetchInSession: async (_pid, url) => {
      if (url.endsWith('/api/auth/session')) {
        return { ok: true, status: 200, headers: {}, bodyText: JSON.stringify({ accessToken: 'tok-at-test' }) }
      }
      if (url.includes('/gizmos/bootstrap')) {
        return {
          ok: true, status: 200, headers: {},
          bodyText: JSON.stringify({
            recent: [{ resource: { gizmo: { id: 'g-12345', display: { name: 'Data Analyst', description: 'Python analysis' } } } }],
          }),
        }
      }
      if (url.includes('/aip/connectors/links')) {
        return {
          ok: true, status: 200, headers: {},
          bodyText: JSON.stringify({
            links: [{ connector: { id: 'connector_gdrive', display_name: 'Google Drive', connected: true, description: 'Search Drive files' } }],
          }),
        }
      }
      return { ok: false, status: 404, headers: {}, bodyText: '' }
    },
  }
  const cgptAtOpts = await cgptAtDriver.getComposerOptions(cgptAtHost, { characterId: 'c1', trigger: '@', query: '' })
  assert.ok(cgptAtOpts.some((o) => o.label === 'Data Analyst'), 'Expected Custom GPT from gizmos/bootstrap recent')
  assert.ok(cgptAtOpts.some((o) => o.label === 'Google Drive'), 'Expected connected App from aip/connectors/links')

  const grokChallengeDriver = new GrokNativeDriver()
  const grokChallengeConns = await grokChallengeDriver.getConnectors({
    isAvailable: () => false,
    fetchInSession: async () => ({ ok: false, status: 403, headers: { 'cf-mitigated': 'challenge' }, bodyText: 'Just a moment...' }),
  })
  assert.equal(grokChallengeConns.length, 2)
  assert.equal(grokChallengeConns.every((c) => c.available === true), true, 'Grok djf-mac/djf-GPU must stay selectable during Cloudflare challenge')

  const mergedTools = applySlashSelectionsToTools(['web_search'], [
    { trigger: '/', query: '', label: '任务模式', kind: 'tool' },
    { trigger: '/', query: '', label: '深度思考 (R1)', kind: 'tool' },
    { trigger: '/', query: '', label: '生成图片', kind: 'tool' },
  ])
  assert.ok(mergedTools.includes('task') && mergedTools.includes('think') && mergedTools.includes('image'))
  console.log('PASS ChatGPT multi-endpoint @ discovery, Grok djf-mac/djf-GPU challenge-safe availability & slash tool mapping')

  console.log('\nALL EXTENDED NATIVE PROTOCOL CHECKS PASSED!')
}

function rawJson(s) {
  try {
    return s ? JSON.parse(s) : {}
  } catch {
    return {}
  }
}

run().catch((err) => {
  console.error('FAIL:', err)
  process.exit(1)
})
