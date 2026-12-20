import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { build as esbuild } from 'esbuild'
import { fixtureCore } from './fixtures/headless-core.mjs'

const require = createRequire(import.meta.url)
const { controlEndpoint } = require('../bin/platform.cjs')
const root = path.resolve(import.meta.dirname, '..')

let checks = 0
const pass = (label) => {
  checks++
  console.log(`PASS ${label}`)
}

const state = {
  chatgpt: {
    sendPayloads: [],
    stoppedConversationIds: [],
    activeStreams: new Map(),
  },
  grok: {
    sendPayloads: [],
    documentDownloads: [],
  },
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = ''
    req.setEncoding('utf8')
    req.on('data', (chunk) => { raw += chunk })
    req.on('end', () => {
      if (!raw.trim()) return resolve({})
      try { resolve(JSON.parse(raw)) } catch (err) { reject(err) }
    })
    req.on('error', reject)
  })
}

const protocolServer = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', 'http://127.0.0.1')
  const pathname = url.pathname

  // =========================================================================
  // ChatGPT Wire Protocol Endpoints (/chatgpt/...)
  // =========================================================================
  if (pathname === '/chatgpt/api/auth/session' && req.method === 'GET') {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({
      accessToken: 'test-chatgpt-session-token',
      account: { id: 'acct-chatgpt-01' },
      user: { email: 'chatgpt-tester@example.com' },
    }))
    return
  }

  if (pathname === '/chatgpt/backend-api/models' && req.method === 'GET') {
    if (req.headers.authorization !== 'Bearer test-chatgpt-session-token') {
      res.writeHead(401, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'unauthorized' }))
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({
      models: [
        { slug: 'gpt-6-2', title: 'GPT-6.2', description: 'Flagship reasoning model' },
        { slug: 'o4-mini', title: 'o4-mini', description: 'Fast compact model' },
      ],
    }))
    return
  }

  if (pathname === '/chatgpt/backend-api/gizmos/bootstrap' && req.method === 'GET') {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({
      gizmos: [
        { resource: { gizmo: { id: 'g-djf-mac', display: { name: 'djf-mac', description: 'Mac local MCP' } } } },
        { resource: { gizmo: { id: 'g-djf-gpu', display: { name: 'djf-GPU', description: 'GPU cluster MCP' } } } },
      ],
    }))
    return
  }

  if (pathname === '/chatgpt/backend-api/conversations' && req.method === 'GET') {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({
      items: [
        { id: '67a1b2c3-4d5e-6f70-89ab-cdef01234567', title: '算法复杂度分析' },
        { id: '67a1b2c3-4d5e-6f70-89ab-cdef01234568', title: '图论最短路总结' },
      ],
    }))
    return
  }

  if (pathname === '/chatgpt/backend-api/conversation/67a1b2c3-4d5e-6f70-89ab-cdef01234567' && req.method === 'GET') {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({
      title: '算法复杂度分析',
      current_node: 'node-a1',
      mapping: {
        'node-root': { id: 'node-root', parent: null, message: null },
        'node-u1': {
          id: 'node-u1',
          parent: 'node-root',
          message: {
            id: 'msg-u1',
            author: { role: 'user' },
            create_time: 1730000100,
            content: { content_type: 'text', parts: ['计算机科学的算法有哪些？'] },
          },
        },
        'node-think': {
          id: 'node-think',
          parent: 'node-u1',
          message: {
            id: 'msg-th1',
            author: { role: 'assistant' },
            content: {
              content_type: 'thoughts',
              thoughts: [{ summary: '分类梳理', content: '按排序、图论、动态规划与贪心分类。' }],
            },
          },
        },
        'node-tool': {
          id: 'node-tool',
          parent: 'node-think',
          message: {
            id: 'msg-tool1',
            author: { role: 'tool', name: 'web.search' },
            content: { content_type: 'text', parts: ['CLRS 经典算法目录'] },
          },
        },
        'node-a1': {
          id: 'node-a1',
          parent: 'node-tool',
          message: {
            id: 'msg-a1',
            author: { role: 'assistant' },
            create_time: 1730000105,
            content: { content_type: 'text', parts: ['常见算法包括排序、图论最短路、动态规划和贪心算法。'] },
            metadata: {
              model_slug: 'gpt-6-2',
              citations: [
                { metadata: { title: 'CLRS Reference', url: 'https://example.org/clrs', text: 'Introduction to Algorithms' } },
              ],
            },
          },
        },
      },
    }))
    return
  }

  if (pathname.startsWith('/chatgpt/backend-api/conversation/') && req.method === 'GET') {
    const convId = pathname.split('/').pop()
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({
      title: 'Live ChatGPT Conversation',
      current_node: `node-latest-${convId}`,
      mapping: {},
    }))
    return
  }

  if (pathname === '/chatgpt/backend-api/stop_conversation' && req.method === 'POST') {
    const body = await readJsonBody(req)
    if (body.conversation_id) {
      state.chatgpt.stoppedConversationIds.push(body.conversation_id)
      const abortFn = state.chatgpt.activeStreams.get(body.conversation_id)
      if (abortFn) abortFn()
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: true }))
    return
  }

  if (pathname === '/chatgpt/backend-api/conversation' && req.method === 'POST') {
    const body = await readJsonBody(req)
    state.chatgpt.sendPayloads.push(body)
    const prompt = String(body?.messages?.[0]?.content?.parts?.[0] || '')
    const isSlow = prompt.includes('慢速流式测试')
    const isResearch = Array.isArray(body?.system_hints) && body.system_hints.includes('research')
    const convId = body.conversation_id || (isSlow ? '67a1b2c3-4d5e-6f70-89ab-000000000009' : '67a1b2c3-4d5e-6f70-89ab-000000000002')

    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
    })

    const sendSse = (obj) => {
      if (res.writableEnded) return
      res.write(`data: ${typeof obj === 'string' ? obj : JSON.stringify(obj)}\n\n`)
    }

    if (isSlow) {
      let stopped = false
      const finish = () => {
        if (stopped || res.writableEnded) return
        stopped = true
        state.chatgpt.activeStreams.delete(convId)
        sendSse('[DONE]')
        res.end()
      }
      state.chatgpt.activeStreams.set(convId, finish)
      req.on('close', finish)

      sendSse({
        conversation_id: convId,
        message: {
          id: 'msg-slow-1',
          author: { role: 'assistant' },
          content: { content_type: 'text', parts: ['慢速第一段：快速排序平均复杂度为 O(n log n)。'] },
          metadata: { model_slug: body.model || 'gpt-6-2' },
        },
      })
      const timer = setInterval(() => {
        if (stopped || res.writableEnded) {
          clearInterval(timer)
          return
        }
        sendSse({ o: 'append', p: '/message/content/parts/0', v: ' 持续输出中…' })
      }, 250)
      req.on('close', () => clearInterval(timer))
      return
    }

    // Standard / Deep Research ChatGPT SSE flow: thinking -> tool call -> tool result -> citations -> chunks -> [DONE]
    sendSse({
      conversation_id: convId,
      message: {
        id: 'msg-th-live',
        author: { role: 'assistant' },
        content: {
          content_type: 'thoughts',
          thoughts: [{ summary: '结构化分析', content: isResearch ? '正在执行深度研究检索与文献核对。' : '整理核心算法分类。' }],
        },
      },
    })
    sendSse({
      conversation_id: convId,
      message: {
        id: 'msg-tool-call',
        author: { role: 'assistant' },
        recipient: 'djf-mac.search',
        content: { content_type: 'text', parts: ['query: 红黑树 AVL 旋转对比'] },
      },
    })
    sendSse({
      conversation_id: convId,
      message: {
        id: 'msg-tool-call',
        author: { role: 'tool', name: 'djf-mac.search' },
        content: { content_type: 'text', parts: ['找到 2 篇数据结构讲义'] },
      },
    })
    const part1 = isResearch
      ? `【深度研究报告】针对「${prompt}」：计算机科学核心算法分为排序、图论、动态规划与字符串匹配四大类。`
      : `回答「${prompt}」：排序与搜索算法是基础，`
    const part2 = isResearch
      ? ' 本研究综合多篇教材得出复杂度对比结论。'
      : '动态规划与图论算法解决组合优化与路径问题。'
    sendSse({
      conversation_id: convId,
      message: {
        id: 'msg-ans-live',
        author: { role: 'assistant' },
        content: { content_type: 'text', parts: [part1] },
        metadata: {
          model_slug: body.model || 'gpt-6-2',
          citations: [
            { metadata: { title: 'MIT 6.006 Algorithms', url: 'https://example.org/mit-6006', text: 'Sorting and Trees' } },
          ],
        },
      },
    })
    setTimeout(() => {
      sendSse({ o: 'append', p: '/message/content/parts/0', v: part2 })
      sendSse('[DONE]')
      res.end()
    }, 25)
    return
  }

  // =========================================================================
  // Grok Wire Protocol Endpoints (/grok/...)
  // =========================================================================
  if (pathname === '/grok/rest/user-settings' && req.method === 'GET') {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ email: 'grok-tester@example.com', handle: 'grok_tester' }))
    return
  }

  if (pathname === '/grok/rest/models' && req.method === 'GET') {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({
      models: [
        { modelId: 'grok-3', displayName: 'Auto', description: 'Grok Auto' },
        { modelId: 'grok-3-reasoning', displayName: 'Expert', description: 'Grok Expert' },
      ],
    }))
    return
  }

  if (pathname === '/grok/rest/connectors' && req.method === 'GET') {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({
      connectors: [
        { id: 'djf-mac', name: 'djf-mac', description: 'Local Mac MCP', connected: true },
        { id: 'djf-GPU', name: 'djf-GPU', description: 'Remote GPU MCP', connected: true },
      ],
    }))
    return
  }

  if (pathname === '/grok/rest/mcp/servers' || pathname === '/grok/rest/tools') {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({}))
    return
  }

  if (pathname === '/grok/rest/app-chat/conversations' && req.method === 'GET') {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({
      conversations: [
        { conversationId: 'conv-grok-2001', title: '红黑树与AVL树对比' },
      ],
    }))
    return
  }

  if (pathname === '/grok/rest/app-chat/conversations/conv-grok-2001/response-node' && req.method === 'GET') {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({
      title: '红黑树与AVL树对比',
      responseNodes: [{ responseId: 'gr-u1' }, { responseId: 'gr-a1' }],
    }))
    return
  }

  if (pathname === '/grok/rest/app-chat/conversations/conv-grok-2001/load-responses' && req.method === 'POST') {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({
      responses: [
        { sender: 'human', message: '红黑树和AVL树的区别', createTime: '2026-12-01T10:00:00Z' },
        {
          sender: 'assistant',
          message: 'AVL树严格平衡，查询更快；红黑树插入删除旋转更少。',
          thinkingTrace: '比较两者的平衡因子与旋转上界。',
          model: 'grok-3-reasoning',
          webSearchResults: [{ title: 'Balanced BST Guide', url: 'https://example.org/bst-guide', preview: 'RBT vs AVL' }],
          createTime: '2026-12-01T10:00:05Z',
        },
      ],
    }))
    return
  }

  if (pathname === '/grok/rest/files/doc-grok-1' && req.method === 'GET') {
    state.grok.documentDownloads.push(pathname)
    res.writeHead(200, {
      'content-type': 'application/pdf',
      'content-disposition': 'attachment; filename="rbt-vs-avl.pdf"',
    })
    res.end(Buffer.from('%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\n%%EOF\n', 'latin1'))
    return
  }

  if (
    (pathname === '/grok/rest/app-chat/conversations/new' ||
      /^\/grok\/rest\/app-chat\/conversations\/[^/]+\/responses$/.test(pathname)) &&
    req.method === 'POST'
  ) {
    const body = await readJsonBody(req)
    state.grok.sendPayloads.push(body)
    const convId = pathname.includes('/new') ? 'conv-grok-live-1' : pathname.split('/')[5]
    const modeTag = body.deepsearchPreset === 'deeper'
      ? 'DeeperSearch'
      : body.deepsearchPreset === 'default'
        ? 'DeepSearch'
        : body.isReasoning
          ? 'Think'
          : 'Standard'

    res.writeHead(200, { 'content-type': 'application/x-ndjson; charset=utf-8' })
    const writeLine = (obj) => res.write(JSON.stringify(obj) + '\n')

    writeLine({ result: { conversation: { conversationId: convId } } })
    writeLine({ result: { response: { token: `正在使用 ${modeTag} 推理红黑树与AVL树特性…`, isThinking: true } } })
    writeLine({
      result: {
        response: {
          toolUsageCard: {
            toolUsageCardId: 'tc-grok-mac-1',
            connectorName: 'djf-mac',
            toolName: 'read_notes',
            input: { topic: 'balanced-trees' },
          },
        },
      },
    })
    setTimeout(() => {
      writeLine({
        result: {
          response: {
            toolUsageCard: {
              toolUsageCardId: 'tc-grok-mac-1',
              connectorName: 'djf-mac',
              toolName: 'read_notes',
              completed: true,
              output: '已读取本地数据结构笔记',
            },
          },
        },
      })
      writeLine({
        result: {
          response: {
            webSearchResults: [
              { title: 'Grok Algorithm Reference', url: 'https://example.org/grok-algo', preview: 'Tree rotations' },
            ],
          },
        },
      })
      const prefix = `[${modeTag}] `
      const fullReply = `${prefix}红黑树通过颜色约束保证近似平衡，插入删除最多 2-3 次旋转；AVL树严格保持高度差 <= 1，查找更快。`
      writeLine({ result: { response: { token: prefix } } })
      writeLine({
        result: {
          response: {
            fileAttachments: [
              { fileId: 'doc-grok-1', fileName: 'rbt-vs-avl.pdf', downloadUrl: 'https://grok.com/rest/files/doc-grok-1' },
            ],
            modelResponse: {
              message: fullReply,
              webSearchResults: [
                { title: 'Grok Algorithm Reference', url: 'https://example.org/grok-algo', preview: 'Tree rotations' },
              ],
            },
          },
        },
      })
      res.end()
    }, 25)
    return
  }

  res.writeHead(404, { 'content-type': 'application/json' })
  res.end(JSON.stringify({ error: `Unhandled route: ${req.method} ${pathname}` }))
})

await new Promise((resolve) => protocolServer.listen(0, '127.0.0.1', resolve))
const serverPort = protocolServer.address().port
const mockBase = `http://127.0.0.1:${serverPort}`

// Build a temporary Core daemon entry that injects our deterministic mock NativeWebHost
// pointing at our local HTTP/SSE/NDJSON protocol server + offline Gemini view state machine.
const buildTmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aexus-chats-proto-entry-')))
const wrapperTs = path.join(buildTmp, 'mock-daemon.ts')
const wrapperCjs = path.join(buildTmp, 'mock-daemon.cjs')

fs.writeFileSync(
  wrapperTs,
  `
import { setNativeWebHost, type NativeWebHost, type NativeAuthStatus, type NativeNetworkTapEvent } from ${JSON.stringify(path.join(root, 'src/main/bot-bridge/native-host.ts'))}
import { startRuntime } from ${JSON.stringify(path.join(root, 'src/main/runtime.ts'))}

const MOCK_BASE = process.env.TEST_PROTOCOL_BASE_URL || ''
const views = new Map<string, {
  providerId: string
  url: string
  prompt: string
  taskMode: boolean
  deepResearch: boolean
  planConfirmed: boolean
  pollTick: number
  taps: Array<(ev: NativeNetworkTapEvent) => void>
}>()

function mapUrl(url: string): string {
  if (url.startsWith('https://chatgpt.com')) return MOCK_BASE + '/chatgpt' + url.slice('https://chatgpt.com'.length)
  if (url.startsWith('https://grok.com')) return MOCK_BASE + '/grok' + url.slice('https://grok.com'.length)
  return url
}

let activeView: any = null

const mockHost: NativeWebHost = {
  isAvailable: () => true,
  getPartitionName: (pid) => \`persist:chats-\${pid}\`,
  async ensureView(key, providerId, url) {
    const existing = views.get(key)
    const nextUrl = url || existing?.url || \`https://\${providerId}.local/\`
    if (!existing) {
      views.set(key, {
        providerId,
        url: nextUrl,
        prompt: '',
        taskMode: false,
        deepResearch: false,
        planConfirmed: false,
        pollTick: 0,
        taps: [],
      })
    } else if (url) {
      existing.url = url
    }
    return {
      key,
      providerId,
      url: nextUrl,
      partition: \`persist:chats-\${providerId}\`,
      attached: activeView?.key === key,
      createdAt: new Date().toISOString(),
    }
  },
  async executeInView(key, script) {
    const view = views.get(key)
    if (!view) throw new Error('View not found: ' + key)

    // 1. Gemini listConversations
    if (script.includes('a[href*="/app/"]')) {
      return [
        { id: 'gem-conv-3001', title: 'Gemini 算法笔记', url: 'https://gemini.google.com/app/gem-conv-3001' },
      ] as any
    }

    // 2. Gemini readConversation
    if (script.includes('user-query, model-response')) {
      return {
        title: 'Gemini 算法笔记',
        url: view.url,
        messages: [
          { role: 'user', text: '计算机科学的算法有哪些？' },
          { role: 'assistant', text: '核心算法涵盖排序、搜索、图算法与动态规划。' },
        ],
      } as any
    }

    // 3. Gemini getMetaAndModels probe
    if (script.includes('bard-mode-menu-button')) {
      return { currentModel: '4 Neon', url: view.url } as any
    }

    // 4. Gemini getConnectors live DOM probe
    if (script.includes('data-extension-name')) {
      return [{ name: 'djf_mac' }, { name: 'djf_gpu' }] as any
    }

    // 5. Gemini confirmResearch
    if (script.includes('deep-research-confirmation-widget') && script.includes('btn.click()')) {
      view.planConfirmed = true
      return { confirmed: true } as any
    }

    // 6. Gemini sendPrompt prep
    if (script.includes('const wantTask =')) {
      const mPrompt = /const prompt = ("(?:\\\\.|[^"\\\\])*");/.exec(script)
      const mTask = /const wantTask = (true|false);/.exec(script)
      const mResearch = /const wantResearch = (true|false);/.exec(script)
      view.prompt = mPrompt ? JSON.parse(mPrompt[1]) : ''
      view.taskMode = mTask?.[1] === 'true'
      view.deepResearch = mResearch?.[1] === 'true'
      view.planConfirmed = false
      view.pollTick = 0
      view.url = 'https://gemini.google.com/app/gem-live-3002'
      setTimeout(() => {
        const thinkingInner = JSON.stringify([null, null, null, null, [['rc_1', [''], ...Array(35).fill(null), [['正在分析复杂度与本地插件上下文…']]]]])
        const thinkingOuter = JSON.stringify([['wrb.fr', null, thinkingInner]])
        const thinkingPayload = \`)]}'\\n\${Buffer.byteLength(thinkingOuter, 'utf8')}\\n\${thinkingOuter}\\n\`
        for (const cb of view.taps) {
          cb({
            key,
            providerId: 'gemini',
            kind: 'response',
            requestId: 'xhr_gem_1',
            url: 'https://gemini.google.com/_/BardChatUi/data/assistant.lamda.BardFrontendService/StreamGenerate',
            method: 'POST',
            status: 200,
            timestamp: Date.now(),
          })
          // Regression guard: emit a thinking-only StreamGenerate RPC frame (text='') like Gemini 4 Neon does;
          // GeminiNativeDriver MUST still stream the DOM reply instead of timing out with empty text!
          cb({
            key,
            providerId: 'gemini',
            kind: 'chunk',
            requestId: 'xhr_gem_1',
            url: 'https://gemini.google.com/_/BardChatUi/data/assistant.lamda.BardFrontendService/StreamGenerate',
            method: 'POST',
            status: 200,
            chunk: thinkingPayload,
            timestamp: Date.now(),
          })
          cb({
            key,
            providerId: 'gemini',
            kind: 'finished',
            requestId: 'xhr_gem_1',
            url: 'https://gemini.google.com/_/BardChatUi/data/assistant.lamda.BardFrontendService/StreamGenerate',
            method: 'POST',
            status: 200,
            timestamp: Date.now(),
          })
        }
      }, 40)
      return { ok: true, beforeCount: 0, taskModeActive: view.taskMode, url: view.url } as any
    }

    // 7. Gemini sendPrompt snapshot loop
    if (script.includes('planReady: Boolean(planBtn)')) {
      view.pollTick += 1
      if (view.deepResearch && !view.planConfirmed) {
        return {
          count: 1,
          text: '研究计划：1. 对比红黑树与AVL树高度上界；2. 分析插入删除旋转次数。',
          thinking: '正在生成 Deep Research 研究计划…',
          generating: false,
          planReady: true,
          url: view.url,
          citations: [],
          tools: [],
        } as any
      }
      const hasMac = view.prompt.includes('@djf_mac')
      const hasGpu = view.prompt.includes('@djf_gpu')
      const modeLabel = view.taskMode ? '[任务模式]' : view.deepResearch ? '[DeepResearch完成]' : '[Chat]'
      const pluginLabel = [hasMac ? '@djf_mac' : '', hasGpu ? '@djf_gpu' : ''].filter(Boolean).join(' ')
      return {
        count: 1,
        text: \`\${modeLabel} \${pluginLabel ? pluginLabel + ' ' : ''}已处理问题「\${view.prompt}」：归并排序稳定且最坏 O(n log n)，快速排序原地划分常数更小。\`,
        thinking: view.taskMode ? '任务模式拆解步骤并调用本地 MCP 工具。' : '分析时间与空间复杂度。',
        generating: view.pollTick < 2,
        planReady: false,
        url: view.url,
        citations: [{ title: 'Gemini CS Reference', url: 'https://example.org/gemini-cs' }],
        tools: hasMac ? [{ name: 'djf_mac', status: view.pollTick < 2 ? 'running' : 'done' }] : [],
      } as any
    }

    // 8. Stop button click
    if (script.includes('Stop response')) {
      return undefined as any
    }

    return null as any
  },
  async fetchInSession(_providerId, url, init) {
    const mapped = mapUrl(url)
    const res = await fetch(mapped, {
      method: init?.method || 'GET',
      headers: init?.headers,
      body: init?.body as any,
    })
    const bodyText = await res.text()
    const headers: Record<string, string> = {}
    res.headers.forEach((v, k) => { headers[k.toLowerCase()] = v })
    return {
      ok: res.ok,
      status: res.status,
      statusText: res.statusText,
      url: mapped,
      headers,
      bodyText,
    }
  },
  async streamFetchInSession(_providerId, url, init, onChunk, signal) {
    const mapped = mapUrl(url)
    const res = await fetch(mapped, {
      method: init?.method || 'POST',
      headers: init?.headers,
      body: init?.body as any,
      signal,
    })
    const headers: Record<string, string> = {}
    res.headers.forEach((v, k) => { headers[k.toLowerCase()] = v })
    if (res.body) {
      const reader = res.body.getReader()
      const decoder = new TextDecoder()
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        if (value) onChunk(decoder.decode(value, { stream: true }))
      }
      const tail = decoder.decode()
      if (tail) onChunk(tail)
    }
    return {
      ok: res.ok,
      status: res.status,
      statusText: res.statusText,
      url: mapped,
      headers,
    }
  },
  async openWebSocketInView() {
    throw new Error('openWebSocketInView not used in chats-native-protocol-test')
  },
  async installNetworkTap(key, _filter, onEvent) {
    const view = views.get(key)
    if (view) view.taps.push(onEvent)
    return () => {
      const v = views.get(key)
      if (!v) return
      const idx = v.taps.indexOf(onEvent)
      if (idx >= 0) v.taps.splice(idx, 1)
    }
  },
  async getCookies() {
    return []
  },
  async getAuthStatus(providerId): Promise<NativeAuthStatus> {
    return {
      providerId,
      authenticated: true,
      state: 'ready',
      accountLabel: \`\${providerId}-tester@example.com\`,
      checkedAt: new Date().toISOString(),
      detail: \`\${providerId} mock ready\`,
    }
  },
  async attachView(opts) {
    activeView = { ...opts, visible: true }
    return activeView
  },
  async setBounds(bounds) {
    if (!activeView) return null
    activeView = { ...activeView, bounds }
    return activeView
  },
  async detachView() {
    const key = activeView?.key
    activeView = null
    return { detached: Boolean(key), ...(key ? { key } : {}) }
  },
  async navigateView(key, url) {
    const v = views.get(key)
    if (v) v.url = url
    return { key, url }
  },
  getActiveViewState: () => activeView,
  async openAuthWindow(providerId, url) {
    return { opened: false, providerId, url: url || \`https://\${providerId}.local/\` }
  },
  dispose() {
    views.clear()
    activeView = null
  },
}

setNativeWebHost(mockHost)

let stopRuntime: (() => Promise<void>) | undefined
let stopping = false
async function shutdown() {
  if (stopping) return
  stopping = true
  try { await stopRuntime?.() } finally { process.exitCode = 0 }
}
stopRuntime = startRuntime()
const requestShutdown = () => { void shutdown().then(() => process.exit(0), () => process.exit(1)) }
for (const sig of ['SIGINT', 'SIGTERM'] as const) process.once(sig, requestShutdown)
if (process.send) {
  process.on('message', (msg: any) => {
    if (msg && typeof msg === 'object' && msg.type === 'aexus-bot:shutdown') requestShutdown()
  })
}
`,
)

await esbuild({
  entryPoints: [wrapperTs],
  outfile: wrapperCjs,
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node22',
  packages: 'external',
  define: { __AGENTS_PROJECT_ROOT__: 'undefined' },
  logLevel: 'silent',
})

function connectSocketFollow(homeDir, cmd, args) {
  return new Promise((resolve, reject) => {
    const token = fs.readFileSync(path.join(homeDir, 'control.token'), 'utf8').trim()
    const sock = net.connect(controlEndpoint(homeDir))
    sock.setEncoding('utf8')
    let buf = ''
    let initial = null
    const events = []
    let done = false
    sock.on('connect', () => {
      sock.write(JSON.stringify({ auth: token, cmd, args }) + '\n')
    })
    sock.on('data', (chunk) => {
      buf += chunk
      const lines = buf.split('\n')
      buf = lines.pop() ?? ''
      for (const line of lines) {
        if (!line.trim()) continue
        const msg = JSON.parse(line)
        if (!initial) initial = msg
        else if (msg.type === 'event') events.push(msg)
        else if (msg.type === 'done') {
          done = true
          sock.end()
        }
      }
    })
    sock.on('close', () => resolve({ initial, events, done }))
    sock.on('error', reject)
  })
}

const f = await fixtureCore(
  {
    AEXUS_BOT_CHATS_EXT_PORT: '0',
    TEST_PROTOCOL_BASE_URL: mockBase,
    NODE_PATH: path.join(root, 'node_modules'),
  },
  wrapperCjs,
)

try {
  // 1. chats.auth-status & chats.protocol-status
  const authAll = await f.cli('chats', 'auth-status', '--refresh')
  assert.equal(authAll.available, true)
  assert.equal(authAll.providers.chatgpt.authenticated, true)
  assert.equal(authAll.providers.chatgpt.email, 'chatgpt-tester@example.com')
  assert.equal(authAll.providers.grok.authenticated, true)
  assert.equal(authAll.providers.gemini.authenticated, true)
  pass('chats.auth-status returns authenticated state for ChatGPT, Grok, and Gemini')

  const protoAll = await f.cli('chats', 'protocol-status')
  assert.equal(protoAll.nativeWebViewAvailable, true)
  assert.equal(protoAll.diagnostics.chatgpt.available, true)
  assert.equal(protoAll.diagnostics.grok.available, true)
  assert.equal(protoAll.diagnostics.gemini.available, true)
  pass('chats.protocol-status reports nativeWebViewAvailable and per-provider diagnostics')

  // 2. Create native characters for ChatGPT, Grok, Gemini
  const cgpt = await f.cli('chats', 'create', '--name', 'ChatGPT Algo', '--provider-id', 'chatgpt', '--transport', 'native_webview')
  const grok = await f.cli('chats', 'create', '--name', 'Grok Algo', '--provider-id', 'grok', '--transport', 'native_webview')
  const gemini = await f.cli('chats', 'create', '--name', 'Gemini Algo', '--provider-id', 'gemini', '--transport', 'native_webview')
  assert.ok(cgpt.id && grok.id && gemini.id)
  pass('chats.create creates native_webview characters for ChatGPT, Grok, and Gemini')

  // 3. chats.mode-set & chats.pin
  const gemTask = await f.cli('chats', 'mode-set', gemini.id, 'task')
  assert.equal(gemTask.providerMode, 'task')
  const pinnedCgpt = await f.cli('chats', 'pin', cgpt.id, '--pinned', 'true')
  assert.equal(pinnedCgpt.pinned, true)
  const unpinnedCgpt = await f.cli('chats', 'pin', cgpt.id, '--pinned', 'false')
  assert.equal(Boolean(unpinnedCgpt.pinned), false)
  pass('chats.mode-set and chats.pin persist providerMode and pinned flags')

  // 4. chats.connectors & chats.connector-toggle (including djf_mac / djf_gpu alias matching!)
  const grokConns = await f.cli('chats', 'connectors', '--provider-id', 'grok', '--character-id', grok.id, '--refresh')
  const grokConnIds = grokConns.connectors.map((c) => c.id)
  assert.ok(grokConnIds.includes('djf-mac'), `Expected djf-mac in ${grokConnIds}`)
  assert.ok(grokConnIds.includes('djf-GPU'), `Expected djf-GPU in ${grokConnIds}`)
  assert.equal(grokConns.connectors.find((c) => c.id === 'djf-mac').available, true)
  assert.equal(grokConns.connectors.find((c) => c.id === 'djf-GPU').available, true)

  const toggleMac = await f.cli('chats', 'connector-toggle', grok.id, 'djf_mac', '--enabled', 'true')
  assert.equal(toggleMac.connector, 'djf-mac')
  assert.equal(toggleMac.enabled, true)
  assert.ok(toggleMac.connectors.includes('djf-mac'))

  const toggleGpu = await f.cli('chats', 'connector-toggle', grok.id, 'djf_gpu', '--enabled', 'true')
  assert.equal(toggleGpu.connector, 'djf-GPU')
  assert.equal(toggleGpu.enabled, true)
  assert.deepEqual(toggleGpu.connectors.sort(), ['djf-GPU', 'djf-mac'])

  const toggleMacOff = await f.cli('chats', 'connector-toggle', grok.id, 'djf-mac', '--enabled', 'false')
  assert.equal(toggleMacOff.enabled, false)
  assert.deepEqual(toggleMacOff.connectors, ['djf-GPU'])
  pass('chats.connectors and chats.connector-toggle normalize djf_mac/djf-mac and djf_gpu/djf-GPU aliases')

  // 5. ChatGPT SSE send: thinking + toolCalls + citations + Deep Research
  const cgptSend = await f.cli(
    'chats',
    'send',
    '--characters',
    JSON.stringify([cgpt.id]),
    '--prompt',
    '计算机科学的算法有哪些？',
    '--tools',
    JSON.stringify(['deep_research']),
    '--connectors',
    JSON.stringify(['djf_mac']),
  )
  assert.equal(cgptSend.results.length, 1)
  assert.equal(cgptSend.results[0].ok, true, cgptSend.results[0].error)
  assert.ok(cgptSend.results[0].fullText.includes('深度研究报告'))
  const cgptDetail = await f.cli('chats', 'get', cgpt.id)
  const cgptRound = cgptDetail.rounds.at(-1)
  assert.ok(cgptRound.thinkingText?.includes('深度研究'), 'ChatGPT thinkingText persisted')
  assert.ok(cgptRound.toolCalls?.some((t) => t.name === 'djf-mac.search' && t.status === 'done'), 'ChatGPT toolCalls persisted')
  assert.ok(cgptRound.citations?.some((c) => c.url === 'https://example.org/mit-6006'), 'ChatGPT citations persisted')
  assert.ok(cgptRound.protocolMetrics?.chunks >= 1, 'ChatGPT protocolMetrics persisted')
  assert.ok(state.chatgpt.sendPayloads.at(-1)?.system_hints?.includes('research'), 'ChatGPT Deep Research hint sent')
  assert.ok(
    state.chatgpt.sendPayloads.at(-1)?.messages?.[0]?.metadata?.selected_connectors?.includes('djf-mac'),
    'ChatGPT selected_connectors sent',
  )
  pass('ChatGPT native SSE send streams thinking, toolCalls, citations, Deep Research, and [DONE]')

  // 6. Grok NDJSON send: Think, DeepSearch, DeeperSearch, connector ChatToolCall, citations, document download
  const grokThink = await f.cli(
    'chats',
    'send',
    '--characters',
    JSON.stringify([grok.id]),
    '--prompt',
    '红黑树和AVL树的区别',
    '--effort',
    'think',
    '--connectors',
    JSON.stringify(['djf-mac', 'djf-GPU']),
  )
  assert.equal(grokThink.results[0].ok, true, grokThink.results[0].error)
  assert.ok(grokThink.results[0].fullText.includes('[Think]'))
  assert.equal(state.grok.sendPayloads.at(-1).isReasoning, true)
  assert.deepEqual(state.grok.sendPayloads.at(-1).connectorIds.sort(), ['djf-GPU', 'djf-mac'])

  const grokDetail = await f.cli('chats', 'get', grok.id)
  const grokRound = grokDetail.rounds.at(-1)
  assert.ok(grokRound.thinkingText?.includes('Think'), 'Grok thinking trace persisted')
  assert.ok(grokRound.toolCalls?.some((t) => t.connectorId === 'djf-mac' && t.status === 'done'), 'Grok connector ChatToolCall persisted')
  assert.ok(grokRound.citations?.some((c) => c.url === 'https://example.org/grok-algo'), 'Grok citations persisted')
  assert.ok(grokRound.replyDocuments?.some((d) => d.id === 'doc-grok-1'), 'Grok replyDocuments persisted')

  // Download the Grok artifact document via chats.reply-document
  const downloadedDoc = await f.cli('chats', 'reply-document', grok.id, '--round-id', grokRound.id, '--file-id', 'doc-grok-1')
  assert.ok(downloadedDoc?.attachment?.id || downloadedDoc?.id, 'Grok reply-document saved local attachment')
  assert.ok(state.grok.documentDownloads.includes('/grok/rest/files/doc-grok-1'), 'Grok document download endpoint hit')

  // Grok DeepSearch & DeeperSearch
  const grokDs = await f.cli(
    'chats',
    'send',
    '--characters',
    JSON.stringify([grok.id]),
    '--prompt',
    '红黑树在数据库索引中的应用',
    '--effort',
    'deep_search',
  )
  assert.ok(grokDs.results[0].fullText.includes('[DeepSearch]'))
  assert.equal(state.grok.sendPayloads.at(-1).deepsearchPreset, 'default')

  const grokDeeper = await f.cli(
    'chats',
    'send',
    '--characters',
    JSON.stringify([grok.id]),
    '--prompt',
    'B+树与红黑树并发性能对比',
    '--effort',
    'deeper_search',
  )
  assert.ok(grokDeeper.results[0].fullText.includes('[DeeperSearch]'))
  assert.equal(state.grok.sendPayloads.at(-1).deepsearchPreset, 'deeper')
  pass('Grok native NDJSON send covers Think, DeepSearch, DeeperSearch, djf-mac/djf-GPU toolCalls, citations, and document download')

  // 7. Gemini: Task mode (`任务模式`), `@djf_mac`/`@djf_gpu`, and Deep Research plan -> confirm -> completed
  const gemTaskSend = await f.cli(
    'chats',
    'send',
    '--characters',
    JSON.stringify([gemini.id]),
    '--prompt',
    '比较归并排序和快速排序的时间复杂度',
    '--mode',
    'task',
    '--connectors',
    JSON.stringify(['djf-mac', 'djf-GPU']),
  )
  assert.equal(gemTaskSend.results[0].ok, true, gemTaskSend.results[0].error)
  assert.ok(gemTaskSend.results[0].fullText.includes('[任务模式]'), 'Gemini Task mode active')
  assert.ok(gemTaskSend.results[0].fullText.includes('@djf_mac'), 'Gemini @djf_mac connector formatted')
  assert.ok(gemTaskSend.results[0].fullText.includes('@djf_gpu'), 'Gemini @djf_gpu connector formatted')
  const gemAfterTask = await f.cli('chats', 'get', gemini.id)
  assert.ok(
    gemAfterTask.rounds.at(-1).thinkingText?.includes('正在分析复杂度与本地插件上下文'),
    'Gemini thinking-only StreamGenerate RPC frame captured without blocking DOM reply',
  )
  assert.ok(gemAfterTask.rounds.at(-1).toolCalls?.some((t) => t.connectorId === 'djf-mac'), 'Gemini toolCall normalized to djf-mac')

  // Gemini Deep Research plan -> confirm-research
  await f.cli('chats', 'mode-set', gemini.id, 'default')
  const gemResearchSend = await f.cli(
    'chats',
    'send',
    '--characters',
    JSON.stringify([gemini.id]),
    '--prompt',
    '红黑树和AVL树的区别',
    '--tools',
    JSON.stringify(['deep_research']),
  )
  assert.equal(gemResearchSend.results[0].ok, true, gemResearchSend.results[0].error)
  assert.ok(gemResearchSend.results[0].fullText.includes('研究计划'))
  const gemBeforeConfirm = await f.cli('chats', 'get', gemini.id)
  assert.equal(gemBeforeConfirm.rounds.at(-1).researchState?.stage, 'plan_ready')
  const confirmed = await f.cli('chats', 'confirm-research', gemini.id)
  assert.ok(confirmed, 'chats.confirm-research succeeded on Gemini Deep Research plan')
  pass('Gemini native driver covers Task mode (任务模式), @djf_mac/@djf_gpu plugins, and Deep Research plan -> confirm')

  // 8. Remote sessions, remote history, remote open
  const cgptSessions = await f.cli('chats', 'remote-sessions', 'chatgpt', '--refresh')
  assert.ok(cgptSessions.conversations.some((c) => c.id === '67a1b2c3-4d5e-6f70-89ab-cdef01234567'))
  const cgptHistory = await f.cli('chats', 'remote-history', 'chatgpt', '--remote-id', '67a1b2c3-4d5e-6f70-89ab-cdef01234567')
  assert.equal(cgptHistory.messages.length, 2)
  assert.equal(cgptHistory.messages[1].thinkingText, '分类梳理\n按排序、图论、动态规划与贪心分类。')
  assert.ok(cgptHistory.messages[1].text.includes('排序、图论最短路'))

  const openedGrokRes = await f.cli('chats', 'remote-open', 'grok', '--remote-id', 'conv-grok-2001', '--name', 'Imported Grok')
  const openedGrok = openedGrokRes.character ?? openedGrokRes
  assert.equal(openedGrok.name, 'Imported Grok')
  assert.ok(openedGrok.rounds.length >= 1)
  assert.ok(openedGrok.rounds[0].assistantText.includes('AVL树严格平衡'))
  pass('chats.remote-sessions, chats.remote-history, and chats.remote-open work over native protocol')

  // 9. chats.regenerate & chats.round-edit
  const cgptBeforeRegen = await f.cli('chats', 'get', cgpt.id)
  const firstRoundId = cgptBeforeRegen.rounds[0].id
  const regen = await f.cli('chats', 'regenerate', cgpt.id, '--round-id', firstRoundId)
  assert.equal(regen.results[0].ok, true, regen.results[0].error)
  const cgptAfterRegen = await f.cli('chats', 'get', cgpt.id)
  assert.equal(cgptAfterRegen.rounds.at(-1).regeneratedFromRoundId, firstRoundId)

  const edited = await f.cli(
    'chats',
    'round-edit',
    cgpt.id,
    '--round-id',
    firstRoundId,
    '--prompt',
    '动态规划和贪心算法的区别是什么？',
  )
  assert.equal(edited.results[0].ok, true, edited.results[0].error)
  assert.ok(edited.results[0].fullText.includes('动态规划和贪心算法的区别是什么？'))
  const cgptAfterEdit = await f.cli('chats', 'get', cgpt.id)
  assert.equal(cgptAfterEdit.rounds.at(-1).editedFromRoundId, firstRoundId)
  pass('chats.regenerate and chats.round-edit persist regeneratedFromRoundId and editedFromRoundId')

  // 10. chats.follow + chats.stop on live streaming ChatGPT SSE
  const asyncSend = await f.cli(
    'chats',
    'send',
    '--characters',
    JSON.stringify([cgpt.id]),
    '--prompt',
    '慢速流式测试：快速排序原理',
    '--new-chat',
    '--async',
  )
  assert.ok(asyncSend.runId)
  const followPromise = connectSocketFollow(f.env.AEXUS_BOT_HOME, 'chats.follow', { runId: asyncSend.runId })
  await f.until(() => state.chatgpt.activeStreams.has('67a1b2c3-4d5e-6f70-89ab-000000000009'), 'slow SSE stream active')
  const stopResult = await f.cli('chats', 'stop', '--run-id', asyncSend.runId)
  assert.ok(stopResult)
  const followResult = await followPromise
  assert.ok(followResult.initial?.ok, 'chats.follow attached cleanly')
  assert.ok(followResult.done, 'chats.follow terminated cleanly after chats.stop')
  assert.ok(state.chatgpt.stoppedConversationIds.includes('67a1b2c3-4d5e-6f70-89ab-000000000009'), 'ChatGPT /backend-api/stop_conversation called')
  pass('chats.follow streams live events and chats.stop invokes /backend-api/stop_conversation')

  console.log(`\nALL ${checks} CHECKS PASSED in test/chats-native-protocol-test.mjs`)
} finally {
  await f.close()
  protocolServer.close()
  fs.rmSync(buildTmp, { recursive: true, force: true })
}
