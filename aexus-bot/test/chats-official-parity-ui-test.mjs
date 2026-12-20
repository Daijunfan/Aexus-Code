import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import http from 'node:http'
import path from 'node:path'
import { expect } from '@playwright/test'
import { WebSocketServer } from 'ws'
import { E2EChatsHarness } from './e2e-chats/fixtures/e2e-chats-harness.mjs'

const PROMPT_ALGO = '计算机科学的算法有哪些？'
const PROMPT_QUEUE = '红黑树和AVL树的区别'
const PROMPT_EDIT = '计算机科学的排序算法有哪些？'

const SCREENSHOT_DIR =
  process.env.AEXUS_PARITY_SCREENSHOT_DIR ||
  '/Users/djf/.gemini/antigravity/brain/1fd11a44-47d7-4ec4-a32e-720c3d2516c9/screenshots'

const MOCK_GEMINI_HTML = `<!doctype html>
<html>
<head><meta charset="utf-8"><title>Google Gemini</title></head>
<body>
  <nav id="history-nav">
    <a href="https://gemini.google.com/app/gem-hist-12345678">算法复习笔记</a>
    <a href="https://gemini.google.com/app/gem-hist-87654321">动态规划总结</a>
  </nav>
  <div id="extensions" style="display:none">
    <span data-extension-name="djf_mac">djf_mac</span>
    <span data-extension-name="djf_gpu">djf_gpu</span>
  </div>
  <main id="transcript"></main>
  <div id="active-chips"></div>
  <div id="toolbar">
    <button type="button" class="gem-segmented-button-action" aria-pressed="true" id="btn-chat">对话</button>
    <button type="button" class="gem-segmented-button-action" aria-pressed="false" id="btn-task">任务</button>
    <button type="button" id="btn-research">Deep Research</button>
    <button type="button" id="btn-canvas">Canvas</button>
  </div>
  <div class="ql-editor" role="textbox" contenteditable="true" style="width:400px;height:40px;border:1px solid #ccc"></div>
  <button type="button" class="send-button" aria-label="Send message">Send</button>
  <span id="stop-slot"></span>
  <script>
    const transcript = document.getElementById('transcript');
    const chips = document.getElementById('active-chips');
    const editor = document.querySelector('.ql-editor');
    const sendBtn = document.querySelector('.send-button');
    const stopSlot = document.getElementById('stop-slot');
    let taskActive = false;
    let researchActive = false;
    let turn = 0;

    function renderChips() {
      chips.innerHTML = '';
      if (taskActive) {
        const b = document.createElement('button');
        b.type = 'button';
        b.setAttribute('aria-label', 'Deselect Task');
        b.textContent = '任务模式 ×';
        b.onclick = () => { taskActive = false; renderChips(); };
        chips.appendChild(b);
      }
      if (researchActive) {
        const b = document.createElement('button');
        b.type = 'button';
        b.setAttribute('aria-label', 'Deselect Deep Research');
        b.textContent = 'Deep Research ×';
        b.onclick = () => { researchActive = false; renderChips(); };
        chips.appendChild(b);
      }
    }

    const btnChat = document.getElementById('btn-chat');
    const btnTask = document.getElementById('btn-task');
    btnChat.onclick = () => {
      taskActive = false;
      btnChat.setAttribute('aria-pressed', 'true');
      btnTask.setAttribute('aria-pressed', 'false');
      renderChips();
    };
    btnTask.onclick = () => {
      taskActive = !taskActive;
      btnTask.setAttribute('aria-pressed', String(taskActive));
      btnChat.setAttribute('aria-pressed', String(!taskActive));
      renderChips();
    };
    document.getElementById('btn-research').onclick = () => { researchActive = !researchActive; renderChips(); };

    sendBtn.onclick = () => {
      const prompt = (editor.innerText || '').trim();
      if (!prompt) return;
      turn += 1;
      editor.innerText = '';
      const uq = document.createElement('user-query');
      uq.textContent = prompt;
      transcript.appendChild(uq);

      const mr = document.createElement('model-response');
      const thoughts = document.createElement('model-thoughts');
      thoughts.textContent = '正在梳理计算机科学核心算法体系：排序、图论、动态规划与贪心策略。';
      mr.appendChild(thoughts);

      const toolChip = document.createElement('div');
      toolChip.className = 'tool-use-chip';
      toolChip.textContent = 'djf_mac';
      mr.appendChild(toolChip);

      const mc = document.createElement('message-content');
      const md = document.createElement('div');
      md.className = 'markdown';
      md.textContent = '计算机科学的核心算法主要包括排序算法（快速排序、归并排序）';
      mc.appendChild(md);
      mr.appendChild(mc);

      const cite1 = document.createElement('a');
      cite1.href = 'https://en.wikipedia.org/wiki/Algorithm';
      cite1.textContent = 'Algorithm - Wikipedia';
      const cite2 = document.createElement('a');
      cite2.href = 'https://ocw.mit.edu/courses/6-006';
      cite2.textContent = 'MIT 6.006 Algorithms';
      mr.appendChild(cite1);
      mr.appendChild(cite2);

      transcript.appendChild(mr);
      stopSlot.innerHTML = '<button type="button" aria-label="Stop response">Stop</button>';
      history.replaceState({}, '', '/app/gem-live-' + turn + 'abcdef');

      setTimeout(() => {
        md.textContent = '计算机科学的核心算法主要包括排序算法（快速排序、归并排序）、图论算法（Dijkstra、BFS/DFS）、动态规划与贪心算法。[' + turn + ']';
      }, 140);
      setTimeout(() => {
        stopSlot.innerHTML = '';
      }, 320);
    };
  </script>
</body>
</html>`

function createMockProtocolServer() {
  const state = {
    dotRoomId: 'room-dot-parity',
    dotMessages: [
      {
        id: 'dot-msg-welcome',
        account_user_id: 'calpico-member-dot',
        author_name: 'Dot',
        content: { text: 'Dot 原生直连已就绪，随时可以提问。' },
        created_at: new Date(Date.now() - 60_000).toISOString(),
      },
    ],
    dotWsClients: new Set(),
    chatgptCount: 0,
    grokCount: 0,
    grokLastConnectors: [],
  }

  const server = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url || '/', 'http://127.0.0.1')
    const pathname = reqUrl.pathname

    const readBody = async () => {
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      return Buffer.concat(chunks).toString('utf8')
    }

    // ── Direct Dot Bot endpoints (via AEXUS_BOT_DOT_ORIGIN) ──
    if (pathname === '/api/auth/session' || pathname === '/mock/chatgpt.com/api/auth/session') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        accessToken: 'test-chatgpt-access-token',
        user: { id: 'user-parity-1', email: 'parity@example.com', name: 'Parity User' },
        expires: new Date(Date.now() + 3600_000).toISOString(),
      }))
      return
    }

    if (pathname === '/backend-api/tbo/primary' || pathname === '/mock/chatgpt.com/backend-api/tbo/primary') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        selection: {
          messaging_room_id: state.dotRoomId,
          name: 'Dot Parity',
        },
        room_id: state.dotRoomId,
        id: state.dotRoomId,
        name: 'Dot Parity',
      }))
      return
    }

    if (pathname === '/backend-api/celsius/ws/user' || pathname === '/mock/chatgpt.com/backend-api/celsius/ws/user') {
      const addr = server.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ websocket_url: `ws://127.0.0.1:${port}/dot-ws` }))
      return
    }

    if (pathname.startsWith('/backend-api/messaging/rooms/') || pathname.startsWith('/mock/chatgpt.com/backend-api/messaging/rooms/')) {
      if (req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ messages: state.dotMessages, has_more: false }))
        return
      }
      if (req.method === 'POST') {
        const raw = await readBody()
        const body = JSON.parse(raw || '{}')
        const userText = body?.content?.text || ''
        const reqId = body?.request_id || `req-${Date.now()}`
        const userMsg = {
          id: `dot-user-${Date.now()}`,
          account_user_id: 'user-parity-1',
          author_name: 'Parity User',
          request_id: reqId,
          content: { text: userText },
          created_at: new Date().toISOString(),
        }
        state.dotMessages.push(userMsg)
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ id: userMsg.id, ok: true }))

        // Broadcast live thinking heartbeat immediately, then assistant reply after 650ms
        const broadcast = (frame) => {
          const payload = JSON.stringify(frame)
          for (const ws of state.dotWsClients) {
            if (ws.readyState === 1) ws.send(payload)
          }
        }
        setTimeout(() => {
          broadcast({
            type: 'message',
            payload: {
              type: 'calpico-is-responding-heartbeat',
              payload: { room_id: state.dotRoomId, typing: true },
            },
          })
        }, 80)
        setTimeout(() => {
          const replyMsg = {
            id: `dot-reply-${Date.now()}`,
            account_user_id: 'calpico-member-dot',
            author_name: 'Dot',
            content: { text: `Dot 原生实时回复：计算机科学常见算法包括快速排序、Dijkstra 最短路、动态规划与红黑树。` },
            created_at: new Date().toISOString(),
          }
          state.dotMessages.push(replyMsg)
          broadcast({
            type: 'message',
            payload: {
              type: 'calpico-message-add',
              payload: { room_id: state.dotRoomId, message: replyMsg },
            },
          })
        }, 700)
        return
      }
    }

    // ── Mock ChatGPT Web AI endpoints ──
    if (pathname === '/mock/chatgpt.com/backend-api/models') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        models: [
          { slug: 'gpt-4o', title: 'GPT-4o', description: 'Great for most tasks' },
          { slug: 'o3-pro', title: 'o3-pro', description: 'Deep reasoning model' },
          { slug: 'gpt-5', title: 'GPT-5', description: 'Flagship reasoning & coding' },
        ],
      }))
      return
    }

    if (pathname === '/mock/chatgpt.com/backend-api/conversations') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        items: [
          { id: 'cgpt-hist-11111111', title: 'ChatGPT 算法复杂度分析', update_time: Date.now() / 1000 },
        ],
      }))
      return
    }

    if (pathname.startsWith('/mock/chatgpt.com/backend-api/conversation/') && req.method === 'GET') {
      const convId = pathname.split('/').pop()
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        title: 'ChatGPT 算法复杂度分析',
        current_node: 'node-2',
        mapping: {
          'node-1': {
            id: 'node-1',
            message: { author: { role: 'user' }, content: { content_type: 'text', parts: [PROMPT_ALGO] } },
          },
          'node-2': {
            id: 'node-2',
            parent: 'node-1',
            message: { author: { role: 'assistant' }, content: { content_type: 'text', parts: ['包含排序、搜索、图论与动态规划。'] } },
          },
        },
        conversation_id: convId,
      }))
      return
    }

    if (pathname === '/mock/chatgpt.com/backend-api/conversation' && req.method === 'POST') {
      const raw = await readBody()
      const body = JSON.parse(raw || '{}')
      state.chatgptCount += 1
      const count = state.chatgptCount
      const convId = body.conversation_id || `cgpt-conv-${count}abcdef`
      const prompt = body?.messages?.[0]?.content?.parts?.[0] || PROMPT_ALGO

      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache',
      })
      const sendSse = (obj) => {
        res.write(`data: ${typeof obj === 'string' ? obj : JSON.stringify(obj)}\n\n`)
      }

      sendSse({
        conversation_id: convId,
        v: [{ o: 'append', p: '/message/content/thoughts', v: '先按数据结构与算法范式分类整理。' }],
      })
      await new Promise((r) => setTimeout(r, 150))
      sendSse({
        conversation_id: convId,
        message: {
          id: `cgpt-msg-${count}`,
          author: { role: 'assistant' },
          content: { content_type: 'text', parts: [`ChatGPT 回复 (${count})：针对「${prompt}」，核心算法分为分治、动态规划`] },
          metadata: {
            citations: [
              { title: 'Introduction to Algorithms (CLRS)', url: 'https://mitpress.mit.edu/9780262046305' },
              { title: 'CP-Algorithms', url: 'https://cp-algorithms.com/' },
            ],
          },
        },
      })
      // Keep stream open ~950ms on first ChatGPT turn so test can press Enter mid-stream to verify Outbox auto-queue!
      await new Promise((r) => setTimeout(r, count === 1 ? 950 : 180))
      sendSse({
        conversation_id: convId,
        message: {
          id: `cgpt-msg-${count}`,
          author: { role: 'assistant' },
          content: {
            content_type: 'text',
            parts: [`ChatGPT 回复 (${count})：针对「${prompt}」，核心算法分为分治、动态规划、贪心、图论（Dijkstra/Floyd）以及字符串匹配（KMP）。`],
          },
          metadata: {
            citations: [
              { title: 'Introduction to Algorithms (CLRS)', url: 'https://mitpress.mit.edu/9780262046305' },
              { title: 'CP-Algorithms', url: 'https://cp-algorithms.com/' },
            ],
          },
        },
      })
      sendSse('[DONE]')
      res.end()
      return
    }

    if (pathname.startsWith('/mock/chatgpt.com/')) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end('<!doctype html><html><head><title>ChatGPT</title></head><body><h1>ChatGPT Official WebView Mock</h1></body></html>')
      return
    }

    // ── Mock Grok Web AI endpoints ──
    if (pathname === '/mock/grok.com/rest/user-settings') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ email: 'grok-parity@example.com', subscription: 'SuperGrok' }))
      return
    }

    if (pathname === '/mock/grok.com/rest/models') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        models: [
          { modelId: 'grok-3', name: 'Auto', description: 'Grok automatic routing' },
          { modelId: 'grok-3-fast', name: 'Fast', description: 'Fast everyday responses' },
          { modelId: 'grok-3-reasoning', name: 'Expert', description: 'Deep reasoning' },
          { modelId: 'grok-3-heavy', name: 'Heavy', description: 'Maximum capability' },
        ],
      }))
      return
    }

    if (pathname === '/mock/grok.com/rest/connectors' || pathname === '/mock/grok.com/rest/mcp/connectors') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        connectors: [
          { id: 'djf-mac', name: 'djf-mac', description: 'macOS 本地 MCP 连接器', available: true, connected: true },
          { id: 'djf-GPU', name: 'djf-GPU', description: 'GPU 算力节点 MCP 连接器', available: true, connected: true },
        ],
      }))
      return
    }

    if (pathname === '/mock/grok.com/rest/app-chat/conversations') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        conversations: [
          { conversationId: 'grok-hist-99999999', title: 'Grok 并发算法笔记', modifyTime: new Date().toISOString() },
        ],
      }))
      return
    }

    if (
      (pathname === '/mock/grok.com/rest/app-chat/conversations/new' ||
        pathname.endsWith('/responses')) &&
      pathname.startsWith('/mock/grok.com/') &&
      req.method === 'POST'
    ) {
      const raw = await readBody()
      const body = JSON.parse(raw || '{}')
      state.grokCount += 1
      state.grokLastConnectors = body.connectorIds || body.toolOverrides?.connectors || []
      const convId = `grok-conv-${state.grokCount}abcdef`

      res.writeHead(200, { 'content-type': 'application/x-ndjson; charset=utf-8' })
      const sendNdjson = (obj) => res.write(JSON.stringify(obj) + '\n')

      sendNdjson({ result: { conversation: { conversationId: convId } } })
      sendNdjson({
        result: {
          response: {
            token: '分析用户请求并调用 djf-mac / djf-GPU 插件校验本地算法基准。',
            isThinking: true,
          },
        },
      })
      await new Promise((r) => setTimeout(r, 80))
      sendNdjson({
        result: {
          response: {
            toolUsageCard: {
              toolUsageCardId: 'grok-tool-djf-mac',
              toolName: 'djf-mac',
              connectorName: 'djf-mac',
              input: { query: body.message || PROMPT_ALGO },
              output: 'macOS M-series benchmark ready',
              completed: true,
            },
          },
        },
      })
      sendNdjson({
        result: {
          response: {
            toolUsageCard: {
              toolUsageCardId: 'grok-tool-djf-gpu',
              toolName: 'djf-GPU',
              connectorName: 'djf-GPU',
              input: { query: 'CUDA parallel sort' },
              output: 'GPU radix sort verified',
              completed: true,
            },
          },
        },
      })
      await new Promise((r) => setTimeout(r, 80))
      const finalText = 'Grok 原生协议回复：计算机科学算法涵盖排序（快排/归并/基数排序）、图论（Dijkstra/A*）、动态规划、回溯与并行 GPU 算法。'
      sendNdjson({
        result: {
          response: {
            token: finalText,
            webSearchResults: [
              { title: 'Grok Algorithm Reference', url: 'https://x.ai/research/algorithms', preview: 'Algorithm taxonomy overview' },
              { title: 'Algorithms 4th Edition', url: 'https://algs4.cs.princeton.edu/', preview: 'Sedgewick & Wayne textbook' },
            ],
            modelResponse: {
              message: finalText,
              webSearchResults: [
                { title: 'Grok Algorithm Reference', url: 'https://x.ai/research/algorithms', preview: 'Algorithm taxonomy overview' },
                { title: 'Algorithms 4th Edition', url: 'https://algs4.cs.princeton.edu/', preview: 'Sedgewick & Wayne textbook' },
              ],
            },
          },
        },
      })
      res.end()
      return
    }

    if (pathname.startsWith('/mock/grok.com/')) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end('<!doctype html><html><head><title>Grok</title></head><body><h1>Grok Official WebView Mock</h1></body></html>')
      return
    }

    // ── Mock Gemini Web AI endpoints ──
    if (pathname.startsWith('/mock/gemini.google.com/')) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(MOCK_GEMINI_HTML)
      return
    }

    res.writeHead(404, { 'content-type': 'text/plain' })
    res.end(`Not mocked: ${pathname}`)
  })

  const wss = new WebSocketServer({ server, path: '/dot-ws' })
  wss.on('connection', (ws) => {
    state.dotWsClients.add(ws)
    ws.on('close', () => state.dotWsClients.delete(ws))
  })

  return {
    state,
    start: () =>
      new Promise((resolve) => {
        server.listen(0, '127.0.0.1', () => {
          const addr = server.address()
          resolve({ port: typeof addr === 'object' && addr ? addr.port : 0 })
        })
      }),
    close: () =>
      new Promise((resolve) => {
        for (const ws of state.dotWsClients) {
          try { ws.close() } catch {}
        }
        wss.close(() => server.close(() => resolve()))
      }),
  }
}

async function auditLayout(page, label) {
  const report = await page.evaluate(() => {
    const doc = document.documentElement
    const horizontalOverflow = doc.scrollWidth > doc.clientWidth + 1

    const headerPills = [...document.querySelectorAll('.chats-mode-switch button, .chats-header button, .chats-top-controls button')]
      .filter((el) => {
        const s = getComputedStyle(el)
        if (s.display === 'none' || s.visibility === 'hidden' || s.opacity === '0') return false
        const r = el.getBoundingClientRect()
        return r.width > 0 && r.height > 0
      })
      .map((el) => {
        const r = el.getBoundingClientRect()
        return { text: (el.textContent || el.getAttribute('aria-label') || '').trim().slice(0, 30), x: r.x, y: r.y, w: r.width, h: r.height, right: r.right, bottom: r.bottom }
      })

    const overlappingHeaderPills = []
    for (let i = 0; i < headerPills.length; i++) {
      for (let j = i + 1; j < headerPills.length; j++) {
        const a = headerPills[i]
        const b = headerPills[j]
        const overlapX = Math.min(a.right, b.right) - Math.max(a.x, b.x)
        const overlapY = Math.min(a.bottom, b.bottom) - Math.max(a.y, b.y)
        if (overlapX > 2 && overlapY > 2) {
          overlappingHeaderPills.push({ a: a.text, b: b.text, overlapX, overlapY })
        }
      }
    }

    const zeroSizeButtons = [...document.querySelectorAll('.chats-view button')]
      .filter((el) => {
        if (el.closest('[hidden], [inert], [aria-hidden="true"], [data-view-frozen="true"]')) return false
        if (typeof el.checkVisibility === 'function' && !el.checkVisibility()) return false
        const s = getComputedStyle(el)
        if (s.display === 'none' || s.visibility === 'hidden' || s.opacity === '0') return false
        const r = el.getBoundingClientRect()
        return r.width < 4 || r.height < 4
      })
      .map((el) => (el.textContent || el.getAttribute('aria-label') || el.className).trim().slice(0, 40))

    return {
      scrollWidth: doc.scrollWidth,
      clientWidth: doc.clientWidth,
      horizontalOverflow,
      overlappingHeaderPills,
      zeroSizeButtons,
    }
  })

  assert.equal(
    report.horizontalOverflow,
    false,
    `[${label}] Horizontal overflow detected: scrollWidth=${report.scrollWidth} > clientWidth=${report.clientWidth}`,
  )
  assert.deepEqual(
    report.overlappingHeaderPills,
    [],
    `[${label}] Overlapping header pills detected: ${JSON.stringify(report.overlappingHeaderPills)}`,
  )
  assert.deepEqual(
    report.zeroSizeButtons,
    [],
    `[${label}] Zero-size interactive buttons detected: ${JSON.stringify(report.zeroSizeButtons)}`,
  )
}

async function main() {
  await fs.mkdir(SCREENSHOT_DIR, { recursive: true })
  const mockServer = createMockProtocolServer()
  const { port: mockPort } = await mockServer.start()
  const harness = new E2EChatsHarness()
  const consoleErrors = []

  try {
    await harness.start({
      withExt: false,
      withBots: false,
      envOverrides: {
        AEXUS_BOT_DOT_ORIGIN: `http://127.0.0.1:${mockPort}`,
        AEXUS_BOT_DOT_TOKEN: 'test-dot-token',
      },
    })

    const { app, page, assertHidden } = await harness.launchElectron({
      width: 1440,
      height: 900,
      extraEnv: {
        AEXUS_BOT_DOT_ORIGIN: `http://127.0.0.1:${mockPort}`,
        AEXUS_BOT_DOT_TOKEN: 'test-dot-token',
      },
    })

    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text())
    })

    // Seed auth cookies and intercept https:// requests in Electron native partitions to our deterministic local server!
    await app.evaluate(async ({ session }, { localPort }) => {
      const partitionSpecs = [
        {
          partition: 'persist:chats-gemini',
          cookies: [
            { url: 'https://gemini.google.com', name: '__Secure-1PSID', value: 'mock-gemini-sid', secure: true },
            { url: 'https://gemini.google.com', domain: '.google.com', name: 'SID', value: 'mock-google-sid', secure: true },
          ],
        },
        {
          partition: 'persist:chats-chatgpt',
          cookies: [{ url: 'https://chatgpt.com', name: '__Secure-next-auth.session-token', value: 'mock-cgpt-token', secure: true }],
        },
        {
          partition: 'persist:chats-grok',
          cookies: [{ url: 'https://grok.com', name: 'sso', value: 'mock-grok-sso', secure: true }],
        },
      ]

      const mockedHosts = new Set(['gemini.google.com', 'chatgpt.com', 'grok.com'])

      for (const spec of partitionSpecs) {
        const ses = session.fromPartition(spec.partition)
        for (const c of spec.cookies) {
          await ses.cookies.set(c)
        }
        ses.protocol.handle('https', async (request) => {
          const parsed = new URL(request.url)
          if (!mockedHosts.has(parsed.hostname)) {
            return new Response('Blocked external network call in offline test', { status: 403 })
          }
          const target = `http://127.0.0.1:${localPort}/mock/${parsed.hostname}${parsed.pathname}${parsed.search}`
          const init = {
            method: request.method,
            headers: Object.fromEntries(request.headers.entries()),
          }
          if (request.method !== 'GET' && request.method !== 'HEAD') {
            init.body = await request.arrayBuffer()
          }
          const upstream = await fetch(target, init)
          return new Response(upstream.body, {
            status: upstream.status,
            statusText: upstream.statusText,
            headers: upstream.headers,
          })
        })
      }
    }, { localPort: mockPort })

    // Spy on real Electron WebContentsView attach / detach / bounds on the primary BrowserWindow
    await app.evaluate(({ BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows()[0]
      globalThis.__webviewHostEvents = []
      if (win && win.contentView && !win.contentView.__aexusSpied) {
        win.contentView.__aexusSpied = true
        const origAdd = win.contentView.addChildView.bind(win.contentView)
        const origRemove = win.contentView.removeChildView.bind(win.contentView)
        win.contentView.addChildView = (view, ...rest) => {
          const origSetBounds = view.setBounds.bind(view)
          view.setBounds = (b) => {
            globalThis.__webviewHostEvents.push({ type: 'bounds', bounds: b, at: Date.now() })
            return origSetBounds(b)
          }
          globalThis.__webviewHostEvents.push({ type: 'attach', bounds: view.getBounds(), at: Date.now() })
          return origAdd(view, ...rest)
        }
        win.contentView.removeChildView = (view, ...rest) => {
          globalThis.__webviewHostEvents.push({ type: 'detach', at: Date.now() })
          return origRemove(view, ...rest)
        }
      }
    })

    // Ensure Chinese locale and light theme first for consistent checks
    await page.evaluate(async () => {
      await window.agents.call('preferences.set', { language: 'zh-CN', theme: 'light' }).catch(() => {})
    })
    await page.waitForTimeout(350)

    // 1. Open Chats View -> Web AI
    await harness.openNavView(page, 'chats')
    await page.locator('.chats-view').waitFor({ state: 'visible', timeout: 10_000 })
    await harness.switchChatsSubpage(page, 'web')
    await page.waitForTimeout(400)
    await assertHidden()

    // Assert ZERO chrome://extensions banner when native engine active
    const pageText = await page.locator('.chats-view').innerText()
    assert.ok(!pageText.includes('chrome://extensions'), 'chrome://extensions banner must NOT appear when native engine is active')

    // Helper to create a Web AI character via UI
    const createCharacter = async (providerId, name) => {
      const addBtn = page.locator('[data-chats-new-character="true"]').first()
      await addBtn.click()
      const dialog = page.locator('.chats-modal-backdrop form, .chats-modal-backdrop [role="dialog"]').first()
      await dialog.waitFor({ state: 'visible', timeout: 5_000 })
      const providerBtn = dialog.locator(`[data-provider-option="${providerId}"]`).first()
      await providerBtn.click()
      const nameInput = dialog.locator('input[type="text"], input:not([type])').first()
      await nameInput.fill(name)
      const submitBtn = dialog.locator('button[type="submit"]').first()
      await submitBtn.click()
      await dialog.waitFor({ state: 'hidden', timeout: 6_000 })
    }

    // Create Gemini, ChatGPT, Grok chats
    await createCharacter('gemini', 'Gemini 助手')
    await createCharacter('chatgpt', 'ChatGPT 助手')
    await createCharacter('grok', 'Grok 助手')

    // Sidebar: Pin / Unpin conversation via character menu
    const geminiItem = page.locator('.chats-character-item').filter({ hasText: 'Gemini 助手' }).first()
    await expect(geminiItem).toBeVisible({ timeout: 5_000 })
    await geminiItem.click({ button: 'right' })
    const pinMenuItem = page.locator('.messenger-menu [role="menuitem"]').filter({ hasText: /置顶|Pin/i }).first()
    await pinMenuItem.waitFor({ state: 'visible', timeout: 4_000 })
    await pinMenuItem.click()
    await page.waitForTimeout(300)
    // Verify pinned indicator appears, then unpin
    await expect(geminiItem.locator('.lucide-pin')).toBeVisible({ timeout: 4_000 })
    await geminiItem.click({ button: 'right' })
    const unpinMenuItem = page.locator('.messenger-menu [role="menuitem"]').filter({ hasText: /取消置顶|Unpin/i }).first()
    await unpinMenuItem.waitFor({ state: 'visible', timeout: 4_000 })
    await unpinMenuItem.click()
    await page.waitForTimeout(200)

    // Sidebar: Check Remote History tab
    const remoteTab = page.locator('[data-chats-sidebar-tab]').first()
    if (await remoteTab.count()) {
      await remoteTab.click()
      await page.waitForTimeout(500)
      // Switch back to characters tab
      await remoteTab.click()
      await page.waitForTimeout(250)
    }

    // ── 2. GEMINI REAL-USER PATH ──
    await geminiItem.click()
    await page.waitForTimeout(400)

    // Verify model selector, thinking effort, Task Mode pill, Deep Research
    const modelPill = page.locator('.chats-model-pill').first()
    await expect(modelPill).toBeVisible({ timeout: 5_000 })
    const effortPill = page.locator('[data-chats-effort-trigger="true"]').first()
    await expect(effortPill).toBeVisible({ timeout: 5_000 })
    const taskPill = page.locator('[data-chats-mode-toggle="task"]').first()
    await expect(taskPill).toBeVisible({ timeout: 5_000 })
    const deepResearchPill = page.locator('[data-chats-deep-research="true"]').first()
    await expect(deepResearchPill).toBeVisible({ timeout: 5_000 })

    // Click Task Mode pill & assert active state
    await taskPill.click()
    await expect(taskPill).toHaveAttribute('aria-pressed', 'true', { timeout: 6_000 })

    // Toggle Deep Research ON
    await deepResearchPill.click()
    await expect(deepResearchPill).toHaveAttribute('aria-pressed', 'true', { timeout: 6_000 })

    // Verify @ picker shows djf_mac / djf_gpu
    const composer = page.locator('.chats-composer textarea, .chats-input textarea').first()
    await composer.click()
    await composer.fill('@djf')
    const picker = page.locator('.native-composer-options').first()
    await expect(picker).toBeVisible({ timeout: 6_000 })
    await expect(picker).toContainText(/djf[_-]mac/i, { timeout: 4_000 })
    await expect(picker).toContainText(/djf[_-]gpu/i, { timeout: 4_000 })
    await page.keyboard.press('Escape')

    // Send plain prompt
    await composer.fill(PROMPT_ALGO)
    await page.keyboard.press('Enter')

    // Verify streaming reply + ToolCallCard + CitationsBar + completed Deep Research card
    await expect(page.locator('.reply-card').first()).toContainText('快速排序', { timeout: 15_000 })
    await expect(page.locator('[data-chats-tool-calls="true"]').first()).toBeVisible({ timeout: 10_000 })
    await expect(page.locator('[data-chats-citations="true"]').first()).toBeVisible({ timeout: 10_000 })
    await expect(page.locator('[data-research-stage="completed"]').first()).toBeVisible({ timeout: 10_000 })

    await page.screenshot({ path: path.join(SCREENSHOT_DIR, '01-light-gemini-task-tools-citations.png') })
    await auditLayout(page, 'light-1440-gemini')

    // Verify Regenerate button works
    const regenBtn = page.locator('button[title*="重新生成"], button[aria-label*="重新生成"], button[title*="Regenerate"], button[aria-label*="Regenerate"]').first()
    await expect(regenBtn).toBeVisible({ timeout: 5_000 })
    await regenBtn.click()
    await expect(page.locator('.reply-card').last()).toContainText('[2]', { timeout: 15_000 })
    await expect(page.locator('.reply-card').last()).toHaveAttribute('data-round-status', 'done', { timeout: 10_000 })

    // Verify inline Edit & Resend works
    const editBtn = page.locator('[data-chats-edit-round="true"]').last()
    await expect(editBtn).toBeVisible({ timeout: 5_000 })
    await editBtn.click()
    const editInput = page.locator('.chats-inline-edit-input').first()
    await expect(editInput).toBeVisible({ timeout: 4_000 })
    await editInput.fill(PROMPT_EDIT)
    await page.locator('.chats-inline-edit-form button[type="submit"]').first().click()
    await expect(page.locator('.reply-card').last()).toContainText('[3]', { timeout: 15_000 })

    // ── 3. CHATGPT REAL-USER PATH ──
    const chatgptItem = page.locator('.chats-character-item').filter({ hasText: 'ChatGPT 助手' }).first()
    await chatgptItem.click()
    await page.waitForTimeout(400)

    await expect(page.locator('.chats-model-pill').first()).toBeVisible({ timeout: 5_000 })
    await expect(page.locator('[data-chats-effort-trigger="true"]').first()).toBeVisible({ timeout: 5_000 })
    await expect(page.locator('[data-chats-deep-research="true"]').first()).toBeVisible({ timeout: 5_000 })
    await expect(page.locator('[data-tool-id="web_search"]').first()).toBeVisible({ timeout: 5_000 })
    await expect(page.locator('[data-tool-id="image"]').first()).toBeVisible({ timeout: 5_000 })
    await expect(page.locator('[data-tool-id="canvas"]').first()).toBeVisible({ timeout: 5_000 })

    // Send prompt, then press Enter while streaming to verify Outbox auto-queue!
    await composer.fill(PROMPT_ALGO)
    await page.keyboard.press('Enter')
    await page.waitForTimeout(200)
    await composer.fill(PROMPT_QUEUE)
    await page.keyboard.press('Enter')

    // Assert Outbox queued indicator appeared or queued prompt dispatched cleanly
    await expect(page.locator('.reply-card').first()).toContainText('ChatGPT 回复 (1)', { timeout: 15_000 })
    await expect(page.locator('[data-chats-thinking="true"]').first()).toBeVisible({ timeout: 8_000 })
    await expect(page.locator('[data-chats-citations="true"]').first()).toBeVisible({ timeout: 8_000 })
    // Second queued message should automatically drain and complete!
    await expect(page.locator('.reply-card').last()).toContainText('ChatGPT 回复 (2)', { timeout: 15_000 })

    await page.screenshot({ path: path.join(SCREENSHOT_DIR, '02-light-chatgpt-thinking-citations.png') })
    await auditLayout(page, 'light-1440-chatgpt')

    // ── 4. GROK REAL-USER PATH ──
    const grokItem = page.locator('.chats-character-item').filter({ hasText: 'Grok 助手' }).first()
    await grokItem.click()
    await page.waitForTimeout(400)

    await expect(page.locator('.chats-model-pill').first()).toBeVisible({ timeout: 5_000 })
    await expect(page.locator('[data-chats-effort-trigger="true"]').first()).toBeVisible({ timeout: 5_000 })
    await expect(page.locator('[data-chats-deep-research="true"]').first()).toContainText('DeepSearch', { timeout: 5_000 })

    // Click djf-mac and djf-GPU quick-toggle plugin chips ON -> OFF -> ON
    const macChip = page.locator('[data-chats-connector="djf-mac"]').first()
    const gpuChip = page.locator('[data-chats-connector="djf-GPU"]').first()
    await expect(macChip).toBeVisible({ timeout: 5_000 })
    await expect(gpuChip).toBeVisible({ timeout: 5_000 })

    await macChip.click()
    await expect(macChip).toHaveAttribute('aria-pressed', 'true', { timeout: 5_000 })
    await gpuChip.click()
    await expect(gpuChip).toHaveAttribute('aria-pressed', 'true', { timeout: 5_000 })
    await gpuChip.click()
    await expect(gpuChip).toHaveAttribute('aria-pressed', 'false', { timeout: 5_000 })
    await gpuChip.click()
    await expect(gpuChip).toHaveAttribute('aria-pressed', 'true', { timeout: 5_000 })

    // Send prompt and verify ToolCallCard for djf-mac / djf-GPU + CitationsBar!
    await composer.fill(PROMPT_ALGO)
    await page.keyboard.press('Enter')

    await expect(page.locator('.reply-card').first()).toContainText('Grok 原生协议回复', { timeout: 15_000 })
    await expect(page.locator('[data-chats-tool-calls="true"]').first()).toContainText('djf-mac', { timeout: 8_000 })
    await expect(page.locator('[data-chats-tool-calls="true"]').first()).toContainText('djf-GPU', { timeout: 8_000 })
    await expect(page.locator('[data-chats-citations="true"]').first()).toBeVisible({ timeout: 8_000 })

    await page.screenshot({ path: path.join(SCREENSHOT_DIR, '03-light-grok-plugins-tools.png') })
    await auditLayout(page, 'light-1440-grok')

    // ── 5. EMBEDDED OFFICIAL WEBVIEW (网页端) + Z-INDEX HYGIENE ──
    await app.evaluate(() => { globalThis.__webviewHostEvents = [] })
    const webviewModePill = page.locator('[data-chats-mode="webview"]').first()
    await expect(webviewModePill).toBeVisible({ timeout: 5_000 })
    await webviewModePill.click()

    const embeddedView = page.locator('[data-chats-embedded-view="true"]').first()
    await expect(embeddedView).toBeVisible({ timeout: 5_000 })
    await page.waitForTimeout(600)

    const attachEvents = await app.evaluate(() => globalThis.__webviewHostEvents || [])
    const attachCall = attachEvents.find((e) => e.type === 'attach')
    assert.ok(attachCall, `Expected native WebContentsView attach to fire, got: ${JSON.stringify(attachEvents)}`)
    const statusWhileAttached = await page.evaluate(() => window.agents.call('chats.status'))
    assert.ok(statusWhileAttached?.activeWebView?.visible, `Expected activeWebView.visible=true, got: ${JSON.stringify(statusWhileAttached?.activeWebView)}`)
    const activeBounds = statusWhileAttached.activeWebView.bounds
    assert.ok(activeBounds?.width >= 200 && activeBounds?.height >= 200, `Expected valid attach bounds, got: ${JSON.stringify(activeBounds)}`)

    await page.screenshot({ path: path.join(SCREENSHOT_DIR, '04-light-embedded-webview.png') })

    // Open a modal/popover while in WebView mode -> verify chats.webview-detach fires IMMEDIATELY!
    const addBtnForOverlay = page.locator('[data-chats-new-character="true"]').first()
    await addBtnForOverlay.click()
    await page.locator('.chats-modal-backdrop').first().waitFor({ state: 'visible', timeout: 4_000 })
    await page.waitForTimeout(300)

    const eventsAfterModal = await app.evaluate(() => globalThis.__webviewHostEvents || [])
    assert.ok(
      eventsAfterModal.some((e) => e.type === 'detach'),
      `Expected native WebContentsView detach IMMEDIATELY when modal opened, got: ${JSON.stringify(eventsAfterModal)}`,
    )
    await page.keyboard.press('Escape')
    await page.waitForTimeout(200)

    // Switch back to 单聊
    const singleModePill = page.locator('[data-chats-mode="focus"], button').filter({ hasText: /^单聊$|^Single$|^Focus$/ }).first()
    await singleModePill.click()
    await expect(embeddedView).toBeHidden({ timeout: 5_000 })

    // ── 6. DOT BOT & GROK BOT (DotGrokSubpage) ──
    await harness.switchChatsSubpage(page, 'dot-grok')
    await page.waitForTimeout(500)

    // Discover & import Dot Parity bot via native DotNativeTransport (`bot.sync`)
    const syncRes = await page.evaluate(async () => {
      return await window.agents.call('bot.sync', {})
    })
    assert.ok(syncRes, `bot.sync returned empty: ${JSON.stringify(syncRes)}`)
    await page.waitForTimeout(500)

    const dotRow = page.locator('.chats-view button:has(.message-contact-content)').filter({ hasText: /Dot/i }).first()
    await expect(dotRow).toBeVisible({ timeout: 6_000 })
    await dotRow.click()
    await page.waitForTimeout(400)

    const botTextarea = page.locator('textarea:visible').first()
    await expect(botTextarea).toBeVisible({ timeout: 6_000 })
    await botTextarea.click()
    await botTextarea.fill(PROMPT_ALGO)
    await page.keyboard.press('Enter')

    // Assert 0ms optimistic user bubble renders IMMEDIATELY inside .group-transcript, textarea clears & stays enabled/focused!
    const dotTranscript = page.locator('.group-transcript:visible').first()
    await expect(dotTranscript).toContainText(PROMPT_ALGO, { timeout: 1_000 })
    await expect(botTextarea).toHaveValue('', { timeout: 1_000 })
    await expect(botTextarea).toBeEnabled()
    const isFocusedAfterSend = await botTextarea.evaluate((el) => document.activeElement === el)
    assert.equal(isFocusedAfterSend, true, 'Dot Bot textarea must stay focused after optimistic send (never frozen)')

    // Assert live bot:stream reply arrives cleanly INSIDE .group-transcript
    await expect(dotTranscript).toContainText('Dot 原生实时回复', { timeout: 10_000 })
    await page.screenshot({ path: path.join(SCREENSHOT_DIR, '05-light-dot-bot-native-stream.png') })
    await auditLayout(page, 'light-1440-dot-bot')

    // Verify "网页端" toggle button works in DotGrokConversation header AND returning preserves transcript & empty composer!
    const botWebviewBtn = page.locator('button:visible').filter({ hasText: /^网页端$|^Web(?: View)?$/ }).first()
    await expect(botWebviewBtn).toBeVisible({ timeout: 5_000 })
    await botWebviewBtn.click()
    await expect(page.locator('[data-chats-embedded-view="true"]:visible').first()).toBeVisible({ timeout: 5_000 })
    await page.locator('[data-chats-embedded-view="true"]:visible .chats-embedded-return-btn').first().click()
    await expect(page.locator('[data-chats-embedded-view="true"]:visible')).toHaveCount(0, { timeout: 5_000 })
    await expect(page.locator('.group-transcript:visible').first()).toContainText('Dot 原生实时回复', { timeout: 5_000 })
    await expect(page.locator('textarea:visible').first()).toHaveValue('', { timeout: 2_000 })

    // ── 7. DARK THEME & 1280×800 PIXEL & LAYOUT AUDIT ──
    await harness.switchChatsSubpage(page, 'web')
    await page.waitForTimeout(300)
    const themeToggleBtn = page.locator('button[aria-label="Toggle theme"]:visible, button[aria-label="切换明暗主题"]:visible').first()
    await expect(themeToggleBtn).toBeVisible({ timeout: 5_000 })
    await themeToggleBtn.click()
    await page.waitForTimeout(450)
    const isDarkNow = await page.evaluate(() => {
      const chatsEl = document.querySelector('[data-chats-view="true"]')
      return chatsEl?.getAttribute('data-theme') === 'dark'
    })
    assert.equal(isDarkNow, true, 'Expected clicking theme toggle to switch app into dark theme')
    await page.screenshot({ path: path.join(SCREENSHOT_DIR, '06-dark-1440-web-ai.png') })
    await auditLayout(page, 'dark-1440-web-ai')

    await page.setViewportSize({ width: 1280, height: 800 })
    await page.waitForTimeout(300)
    await auditLayout(page, 'dark-1280-web-ai')

    await themeToggleBtn.click()
    await page.waitForTimeout(350)
    await auditLayout(page, 'light-1280-web-ai')

    await assertHidden()
    assert.deepEqual(harness.pageErrors, [], `Uncaught pageerrors detected: ${JSON.stringify(harness.pageErrors)}`)
    assert.deepEqual(consoleErrors, [], `Console errors detected: ${JSON.stringify(consoleErrors)}`)

    console.log('PASS chats-official-parity-ui-test: ALL real-user Web AI, Embedded WebView, Dot Bot, and Light/Dark layout checks passed!')
  } finally {
    await harness.teardown().catch(() => {})
    await mockServer.close().catch(() => {})
  }
}

await main()
