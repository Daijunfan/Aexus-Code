import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import { expect } from '@playwright/test'
import { WebSocketServer } from 'ws'
import { E2EChatsHarness } from './e2e-chats/fixtures/e2e-chats-harness.mjs'

const SCREENSHOT_DIR =
  process.env.AEXUS_BOARD_V2_SCREENSHOT_DIR ||
  '/Users/djf/.gemini/antigravity/brain/9a51563e-2a72-4c0a-9f35-cfeba2cab945/screenshots'

const PROMPT_MAIN = '对比快速排序、归并排序与堆排序的工程取舍'

const MOCK_DOUBAO_HTML = `<!doctype html>
<html>
<head><meta charset="utf-8"><title>豆包</title></head>
<body>
  <main id="transcript"></main>
  <input type="file" multiple hidden />
  <textarea data-testid="chat_input_input" placeholder="发消息" style="width:400px;height:40px"></textarea>
  <button type="button" data-testid="chat_input_send_button" aria-label="发送">发送</button>
  <span id="stop-slot"></span>
  <script>
    const transcript = document.getElementById('transcript');
    const input = document.querySelector('textarea[data-testid="chat_input_input"]');
    const sendBtn = document.querySelector('button[data-testid="chat_input_send_button"]');
    const stopSlot = document.getElementById('stop-slot');
    let turn = 0;

    async function dispatchPrompt(prompt) {
      turn += 1;
      stopSlot.innerHTML = '<button type="button" data-testid="chat_input_stop_button">停止</button>';
      const recv = document.createElement('div');
      recv.setAttribute('data-testid', 'receive_message');
      recv.setAttribute('data-status', 'streaming');
      const body = document.createElement('div');
      body.setAttribute('data-testid', 'message_text_content');
      body.className = 'markdown-body';
      recv.appendChild(body);
      transcript.appendChild(recv);

      await fetch('/samantha/chat/completion', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ prompt, turn }),
      });
      body.textContent = '豆包分析 (' + turn + ')：' + (prompt.includes('深入讲解堆排序')
        ? '堆排序建堆 O(n)、每次下滤 O(log n)，原地 O(1) 非常适合受限内存与实时 Top-K。'
        : '快排缓存局部性最好，归并稳定适合链表，堆排无最坏退化。');
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = '深入讲解堆排序';
      btn.onclick = () => dispatchPrompt('深入讲解堆排序');
      recv.appendChild(btn);
      recv.removeAttribute('data-status');
      stopSlot.innerHTML = '';
      history.replaceState({}, '', '/chat/38450452575288' + String(100 + turn));
    }

    sendBtn.onclick = () => {
      const p = (input.value || '').trim();
      if (!p) return;
      input.value = '';
      dispatchPrompt(p);
    };
  </script>
</body>
</html>`

const MOCK_DEEPSEEK_HTML = `<!doctype html>
<html>
<head><meta charset="utf-8"><title>DeepSeek</title></head>
<body>
  <main id="transcript"></main>
  <input type="file" multiple hidden />
  <textarea placeholder="给 DeepSeek 发送消息" style="width:400px;height:40px"></textarea>
  <div role="button" class="ds-button--primary ds-button--circle" aria-disabled="false" tabindex="0">发送</div>
  <span id="stop-slot"></span>
  <script>
    try { localStorage.setItem('userToken', JSON.stringify({ value: 'ds-board-v2-token-1234567890' })); } catch {}
    const transcript = document.getElementById('transcript');
    const input = document.querySelector('textarea');
    const sendBtn = document.querySelector('div[role="button"].ds-button--primary');
    const stopSlot = document.getElementById('stop-slot');
    let turn = 0;

    async function dispatchPrompt(prompt) {
      turn += 1;
      stopSlot.innerHTML = '<div role="button" aria-label="停止生成" class="ds-button--stop">停止</div>';
      const asst = document.createElement('div');
      asst.setAttribute('data-role', 'assistant');
      const md = document.createElement('div');
      md.className = 'ds-markdown ds-assistant-message-main-content ds-markdown--generating';
      asst.appendChild(md);
      transcript.appendChild(asst);

      await fetch('/api/v0/chat/completion', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ prompt, turn }),
      });
      md.className = 'ds-markdown ds-assistant-message-main-content';
      md.textContent = prompt.includes('最坏复杂度')
        ? 'DeepSeek 定向追问回复：堆排序无论最好、平均还是最坏情况，时间复杂度均严格为 O(n log n)，空间复杂度 O(1)。'
        : 'DeepSeek R1 回复：快排分区常数极低，归并稳定支持外部排序，堆排空间 O(1) 最坏时间严格 O(n log n)。';
      stopSlot.innerHTML = '';
      history.replaceState({}, '', '/a/chat/s/ds-v2-sess-' + turn + 'abcdef');
    }

    sendBtn.onclick = () => {
      const p = (input.value || '').trim();
      if (!p) return;
      input.value = '';
      dispatchPrompt(p);
    };
  </script>
</body>
</html>`

function createBoardV2MockServer() {
  const state = {
    arrivals: { openai: [], xai: [], doubao: [], deepseek: [] },
    chatgptPrompts: [],
    chatgptCount: 0,
    grokCount: 0,
    dotRoomId: 'room-dot-v2',
    dotMessages: [
      {
        id: 'dot-v2-welcome',
        account_user_id: 'calpico-member-dot',
        author_name: 'Dot',
        content: { text: 'Dot Board v2 就绪。' },
        created_at: new Date(Date.now() - 60_000).toISOString(),
      },
    ],
    dotWsClients: new Set(),
  }

  const server = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url || '/', 'http://127.0.0.1')
    const pathname = reqUrl.pathname
    const readBody = async () => {
      const chunks = []
      for await (const c of req) chunks.push(c)
      return Buffer.concat(chunks).toString('utf8')
    }

    // OpenAI ChatGPT
    if (pathname === '/api/auth/session' || pathname === '/mock/chatgpt.com/api/auth/session') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        accessToken: 'mock-openai-v2-token',
        user: { id: 'u-v2', email: 'boardv2@example.com', name: 'Board V2' },
        expires: new Date(Date.now() + 3600_000).toISOString(),
      }))
      return
    }
    if (pathname === '/mock/chatgpt.com/backend-api/models') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        models: [
          { slug: 'gpt-5', title: 'GPT-5', description: 'Flagship reasoning' },
          { slug: 'o3-pro', title: 'o3-pro', description: 'Deep reasoning' },
          { slug: 'gpt-4o', title: 'GPT-4o', description: 'Fast everyday' },
        ],
      }))
      return
    }
    if ((pathname === '/backend-api/files' || pathname === '/mock/chatgpt.com/backend-api/files') && req.method === 'POST') {
      await readBody()
      const addr = server.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      const isDirect = pathname === '/backend-api/files'
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        status: 'success',
        upload_url: isDirect ? `http://127.0.0.1:${port}/upload-blob/file-v2-1` : 'https://chatgpt.com/upload-blob/file-v2-1',
        file_id: 'file-v2-1',
      }))
      return
    }
    if ((pathname.startsWith('/upload-blob/') || pathname.startsWith('/mock/chatgpt.com/upload-blob/')) && req.method === 'PUT') {
      await readBody()
      res.writeHead(201, { 'content-type': 'text/plain' })
      res.end('ok')
      return
    }
    if ((/^\/backend-api\/files\/[^/]+\/uploaded$/.test(pathname) || /^\/mock\/chatgpt\.com\/backend-api\/files\/[^/]+\/uploaded$/.test(pathname)) && req.method === 'POST') {
      await readBody()
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ status: 'success', download_url: 'https://chatgpt.com/files/file-v2-1' }))
      return
    }
    if (pathname === '/mock/chatgpt.com/backend-api/conversation' && req.method === 'POST') {
      const arrivedAt = performance.now()
      const raw = await readBody()
      const body = JSON.parse(raw || '{}')
      state.chatgptCount += 1
      const count = state.chatgptCount
      const prompt = body?.messages?.[0]?.content?.parts?.[0] || ''
      state.arrivals.openai.push({ surface: 'chatgpt', seq: count, at: arrivedAt })
      state.chatgptPrompts.push(prompt)
      const convId = body.conversation_id || `cgpt-v2-${count}abcdef`
      const isSynthesis = prompt.includes('【各 AI 回答】') || prompt.includes('[AI Responses]')

      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache' })
      const sendSse = (obj) => res.write(`data: ${typeof obj === 'string' ? obj : JSON.stringify(obj)}\n\n`)
      sendSse({
        conversation_id: convId,
        v: [{ o: 'append', p: '/message/content/thoughts', v: isSynthesis ? '逐项比对所有 AI 回答中的共识、差异与性能结论。' : '从时间复杂度、缓存局部性与稳定性对比三种排序。' }],
      })
      await new Promise((r) => setTimeout(r, 70))
      const reply = isSynthesis
        ? '### 综合对比结论\n\n1. **核心共识**：所有 AI 一致认可快排平均最快、归并稳定且适合外部排序、堆排空间 O(1) 且无最坏 O(n²) 退化。\n2. **工程推荐**：内存数组优先 Introsort（快排+堆排兜底），稳定排序优先 Timsort/归并，实时 Top-K 选堆排。'
        : `ChatGPT (#${count}) 深度解析：快排均值最优、归并稳定 O(n log n)、堆排原地 O(1) 最坏 O(n log n)。`
      sendSse({
        conversation_id: convId,
        message: {
          id: `cgpt-v2-msg-${count}`,
          author: { role: 'assistant' },
          content: { content_type: 'text', parts: [reply] },
          metadata: {
            citations: [
              { title: 'CLRS Introduction to Algorithms', url: 'https://mitpress.mit.edu/9780262046305' },
              { title: 'CP-Algorithms Sorting', url: 'https://cp-algorithms.com/' },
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
      res.end('<!doctype html><html><body>ChatGPT V2 Mock</body></html>')
      return
    }

    // Dot Bot (OpenAI)
    if (pathname === '/backend-api/tbo/primary') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ selection: { messaging_room_id: state.dotRoomId, name: 'Dot' }, room_id: state.dotRoomId, id: state.dotRoomId, name: 'Dot' }))
      return
    }
    if (pathname === '/backend-api/celsius/ws/user') {
      const addr = server.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ websocket_url: `ws://127.0.0.1:${port}/dot-ws` }))
      return
    }
    if (pathname.startsWith('/backend-api/messaging/rooms/')) {
      if (req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ messages: state.dotMessages, has_more: false }))
        return
      }
      if (req.method === 'POST') {
        const arrivedAt = performance.now()
        const raw = await readBody()
        const body = JSON.parse(raw || '{}')
        state.arrivals.openai.push({ surface: 'dots', seq: state.arrivals.openai.length + 1, at: arrivedAt })
        const userMsg = {
          id: `dot-v2-u-${Date.now()}`,
          account_user_id: 'u-v2',
          author_name: 'Board V2',
          request_id: body?.request_id || `req-${Date.now()}`,
          content: { text: body?.content?.text || '' },
          created_at: new Date().toISOString(),
        }
        state.dotMessages.push(userMsg)
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ id: userMsg.id, ok: true }))

        setTimeout(() => {
          const replyMsg = {
            id: `dot-v2-r-${Date.now()}`,
            account_user_id: 'calpico-member-dot',
            author_name: 'Dot',
            content: { text: 'Dot 回复：快排适合内存数组，归并适合稳定排序，堆排适合实时 Top-K。' },
            created_at: new Date().toISOString(),
          }
          state.dotMessages.push(replyMsg)
          const payload = JSON.stringify({
            type: 'message',
            payload: { type: 'calpico-message-add', payload: { room_id: state.dotRoomId, message: replyMsg } },
          })
          for (const ws of state.dotWsClients) if (ws.readyState === 1) ws.send(payload)
        }, 160)
        return
      }
    }

    // Grok (with djf-mac MCP ToolCallCard + Thinking + Citations!)
    if (pathname === '/mock/grok.com/rest/user-settings') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ email: 'grok-v2@example.com', subscription: 'SuperGrok' }))
      return
    }
    if (pathname === '/mock/grok.com/rest/models') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        models: [
          { modelId: 'grok-3', name: 'Auto', description: 'Grok Auto' },
          { modelId: 'grok-3-reasoning', name: 'Expert', description: 'Deep Reasoning' },
        ],
      }))
      return
    }
    if (pathname === '/mock/grok.com/rest/connectors' || pathname === '/mock/grok.com/rest/mcp/connectors') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        connectors: [
          { id: 'djf-mac', name: 'djf-mac', available: true, connected: true },
          { id: 'djf-GPU', name: 'djf-GPU', available: true, connected: true },
        ],
      }))
      return
    }
    if (pathname === '/mock/grok.com/rest/app-chat/upload-file' && req.method === 'POST') {
      await readBody()
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ fileMetadataId: 'grok-file-v2-1', fileUri: 'grok://file-v2-1' }))
      return
    }
    if ((pathname === '/mock/grok.com/rest/app-chat/conversations/new' || pathname.endsWith('/responses')) && pathname.startsWith('/mock/grok.com/') && req.method === 'POST') {
      const arrivedAt = performance.now()
      await readBody()
      state.grokCount += 1
      state.arrivals.xai.push({ surface: 'grok', seq: state.grokCount, at: arrivedAt })
      const convId = `grok-v2-${state.grokCount}abcdef`
      res.writeHead(200, { 'content-type': 'application/x-ndjson; charset=utf-8' })
      const sendNdjson = (obj) => res.write(JSON.stringify(obj) + '\n')
      sendNdjson({ result: { conversation: { conversationId: convId } } })
      sendNdjson({ result: { response: { token: '调用 djf-mac 实测排序吞吐基准。', isThinking: true } } })
      await new Promise((r) => setTimeout(r, 60))
      sendNdjson({
        result: {
          response: {
            toolUsageCard: {
              toolUsageCardId: 'tc-djf-mac-v2',
              toolName: 'djf-mac',
              connectorName: 'djf-mac',
              input: { benchmark: 'quicksort_vs_mergesort_vs_heapsort' },
              output: '1M ints: quicksort 42ms, mergesort 61ms, heapsort 89ms',
              completed: true,
            },
          },
        },
      })
      const text = 'Grok 回复：实测 100 万整数排序，快排 42ms 最快，归并 61ms 稳定，堆排 89ms 原地 O(1)。'
      sendNdjson({
        result: {
          response: {
            token: text,
            webSearchResults: [{ title: 'xAI Sorting Benchmark', url: 'https://x.ai/bench/sort' }],
            modelResponse: {
              message: text,
              webSearchResults: [{ title: 'xAI Sorting Benchmark', url: 'https://x.ai/bench/sort' }],
            },
          },
        },
      })
      res.end()
      return
    }

    // Doubao
    if (pathname === '/mock/www.doubao.com/samantha/chat/completion' && req.method === 'POST') {
      const arrivedAt = performance.now()
      const raw = await readBody()
      const body = JSON.parse(raw || '{}')
      state.arrivals.doubao.push({ surface: 'doubao', seq: state.arrivals.doubao.length + 1, at: arrivedAt })
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache' })
      const isFollowup = String(body?.prompt || '').includes('深入讲解堆排序')
      res.write(
        `data: ${JSON.stringify({
          event_type: 2001,
          event_data: JSON.stringify({
            conversation_id: `38450452575288${100 + state.arrivals.doubao.length}`,
            message: {
              content_type: 2001,
              content: JSON.stringify({
                thinking: isFollowup ? '展开堆排序建堆与下滤复杂度分析' : '梳理快排、归并、堆排工程差异',
                text: isFollowup
                  ? '豆包分析 (2)：堆排序建堆 O(n)、每次下滤 O(log n)，原地 O(1) 非常适合受限内存与实时 Top-K。'
                  : '豆包分析 (1)：快排缓存局部性最好，归并稳定适合链表，堆排无最坏退化。',
              }),
            },
          }),
        })}\n\n`,
      )
      res.write(`data: ${JSON.stringify({ event_type: 2003 })}\n\n`)
      res.end()
      return
    }
    if (pathname.startsWith('/mock/www.doubao.com/')) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(MOCK_DOUBAO_HTML)
      return
    }

    // DeepSeek
    if (pathname === '/mock/chat.deepseek.com/api/v0/users/current') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ code: 0, data: { biz_data: { email: 'ds-v2@example.com' } } }))
      return
    }
    if (pathname === '/mock/chat.deepseek.com/api/v0/chat/completion' && req.method === 'POST') {
      const arrivedAt = performance.now()
      const raw = await readBody()
      const body = JSON.parse(raw || '{}')
      state.arrivals.deepseek.push({ surface: 'deepseek', seq: state.arrivals.deepseek.length + 1, at: arrivedAt })
      const isTargeted = String(body?.prompt || '').includes('最坏复杂度')
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache' })
      res.write(
        `data: ${JSON.stringify({
          v: {
            response: {
              fragments: [
                { type: 'THINK', content: isTargeted ? '确认堆排序最坏情况上界' : '分析三种排序的渐近界与缓存特性' },
                {
                  type: 'RESPONSE',
                  content: isTargeted
                    ? 'DeepSeek 定向追问回复：堆排序无论最好、平均还是最坏情况，时间复杂度均严格为 O(n log n)，空间复杂度 O(1)。'
                    : 'DeepSeek R1 回复：快排分区常数极低，归并稳定支持外部排序，堆排空间 O(1) 最坏时间严格 O(n log n)。',
                },
              ],
            },
          },
        })}\n\n`,
      )
      res.write('data: [DONE]\n\n')
      res.end()
      return
    }
    if (pathname.startsWith('/mock/chat.deepseek.com/')) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(MOCK_DEEPSEEK_HTML)
      return
    }

    res.writeHead(404)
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
        for (const ws of state.dotWsClients) try { ws.close() } catch {}
        wss.close(() => server.close(() => resolve()))
      }),
  }
}

async function auditLayout(page, label) {
  const report = await page.evaluate(() => {
    const doc = document.documentElement
    const horizontalOverflow = doc.scrollWidth > doc.clientWidth + 1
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
    return { scrollWidth: doc.scrollWidth, clientWidth: doc.clientWidth, horizontalOverflow, zeroSizeButtons }
  })
  assert.equal(report.horizontalOverflow, false, `[${label}] Horizontal overflow: ${report.scrollWidth} > ${report.clientWidth}`)
  assert.deepEqual(report.zeroSizeButtons, [], `[${label}] Zero-size buttons: ${JSON.stringify(report.zeroSizeButtons)}`)
}

async function main() {
  await fs.mkdir(SCREENSHOT_DIR, { recursive: true })
  const mockServer = createBoardV2MockServer()
  const { port: mockPort } = await mockServer.start()
  const harness = new E2EChatsHarness()
  const tmpFile = path.join(os.tmpdir(), `board-v2-sample-${Date.now()}.ts`)
  await fs.writeFile(tmpFile, 'export const sortKinds = ["quicksort", "mergesort", "heapsort"] as const;\n', 'utf8')

  try {
    await harness.start({
      withExt: false,
      withBots: false,
      envOverrides: {
        AEXUS_BOT_DOT_ORIGIN: `http://127.0.0.1:${mockPort}`,
        AEXUS_BOT_DOT_TOKEN: 'mock-dot-v2',
      },
    })

    const { app, page, assertHidden } = await harness.launchElectron({
      width: 1440,
      height: 920,
      extraEnv: {
        AEXUS_BOT_DOT_ORIGIN: `http://127.0.0.1:${mockPort}`,
        AEXUS_BOT_DOT_TOKEN: 'mock-dot-v2',
      },
    })

    await app.evaluate(async ({ session }, { localPort }) => {
      const specs = [
        { partition: 'persist:chats-chatgpt', cookies: [{ url: 'https://chatgpt.com', name: '__Secure-next-auth.session-token', value: 'v2-cgpt', secure: true }] },
        { partition: 'persist:chats-grok', cookies: [{ url: 'https://grok.com', name: 'sso', value: 'v2-grok', secure: true }] },
        { partition: 'persist:chats-doubao', cookies: [{ url: 'https://www.doubao.com', name: 'sessionid', value: 'v2-doubao', secure: true }] },
        { partition: 'persist:chats-deepseek', cookies: [{ url: 'https://chat.deepseek.com', name: 'ds_session_id', value: 'v2-ds', secure: true }] },
      ]
      const hosts = new Set(['chatgpt.com', 'grok.com', 'www.doubao.com', 'chat.deepseek.com'])
      for (const spec of specs) {
        const ses = session.fromPartition(spec.partition)
        for (const c of spec.cookies) await ses.cookies.set(c)
        ses.protocol.handle('https', async (request) => {
          const parsed = new URL(request.url)
          if (!hosts.has(parsed.hostname)) return new Response('Blocked', { status: 403 })
          const target = `http://127.0.0.1:${localPort}/mock/${parsed.hostname}${parsed.pathname}${parsed.search}`
          const init = { method: request.method, headers: Object.fromEntries(request.headers.entries()) }
          if (request.method !== 'GET' && request.method !== 'HEAD') init.body = await request.arrayBuffer()
          const upstream = await fetch(target, init)
          return new Response(upstream.body, { status: upstream.status, statusText: upstream.statusText, headers: upstream.headers })
        })
      }
    }, { localPort: mockPort })

    const call = async (cmd, args = {}) => {
      const r = await harness.rpc(cmd, args)
      assert.ok(r.ok, `RPC ${cmd} failed: ${r.error}`)
      return r.data
    }

    // Create 5 members including 2 ChatGPT + Dot Bot (3 OpenAI targets sharing 500ms lock!) + Grok + Doubao + DeepSeek -> 6 total!
    const cgpt1 = await call('chats.create', { providerId: 'chatgpt', name: 'ChatGPT 主审' })
    const cgpt2 = await call('chats.create', { providerId: 'chatgpt', name: 'ChatGPT 副审' })
    const grok = await call('chats.create', { providerId: 'grok', name: 'Grok 基准' })
    const doubao = await call('chats.create', { providerId: 'doubao', name: '豆包助手' })
    const deepseek = await call('chats.create', { providerId: 'deepseek', name: 'DeepSeek R1' })
    await call('bot.sync')

    await call('settings.set', { language: 'zh-CN' })
    await page.waitForTimeout(250)
    await harness.openNavView(page, 'chats')
    await page.locator('[data-chats-subpage="board"]').click()
    await page.locator('[data-board-create]').click()
    await expect(page.locator('.chats-board-modal')).toHaveCount(0)
    await page.locator('[data-board-empty-add="true"]').click()
    const modal = page.locator('.chats-board-modal')
    await modal.locator('input[type="text"], input:not([type])').first().fill('旗舰智囊团 Board')
    await modal.getByRole('button', { name: /全选|Select All/i }).first().click()
    await modal.getByRole('button', { name: /保存|Save Changes/i }).first().click()
    await expect(modal).toBeHidden({ timeout: 6_000 })

    // Verify clean member-count badge carries ≥0.5s shared-vendor tooltip (no noisy engineering shield pill in toolbar!)
    const memberCountBadge = page.locator('.chats-board-count-badge').first()
    await expect(memberCountBadge).toBeVisible({ timeout: 5_000 })
    await expect(memberCountBadge).toHaveAttribute('title', /0\.5/)
    await expect(page.locator('[data-board-ratelimit-pill="true"]')).toHaveCount(0)

    // 1. Broadcast with a non-image TypeScript file attached!
    const fileInput = page.locator('.chats-board-composer input[type="file"]')
    await fileInput.setInputFiles(tmpFile)
    await expect(page.locator(`.chats-board-draft-images [data-attachment-name="${path.basename(tmpFile)}"]`)).toBeVisible({ timeout: 6_000 })
    const composer = page.locator('.chats-board-composer-input')
    await composer.fill(PROMPT_MAIN)
    await composer.press('Enter')

    // Wait for all 6 cards to finish
    await expect(page.locator('[data-board-card]')).toHaveCount(6, { timeout: 12_000 })
    try {
      await expect(page.locator('[data-board-card] .chats-board-status-pill.is-done')).toHaveCount(6, { timeout: 25_000 })
    } catch (e) {
      const diag = await page.evaluate(() =>
        [...document.querySelectorAll('[data-board-card]')].map((el) => ({
          key: el.getAttribute('data-board-card'),
          status: el.getAttribute('data-status'),
          err: el.querySelector('.chats-board-error-banner')?.textContent?.trim(),
          pill: el.querySelector('.chats-board-status-pill')?.textContent?.trim(),
        })),
      )
      console.error('CARD_DIAG:', JSON.stringify(diag))
      throw e
    }

    // Verify wire-level OpenAI 500ms lock across ChatGPT-1 + ChatGPT-2 + Dot
    const openaiTimes = [...mockServer.state.arrivals.openai].sort((a, b) => a.at - b.at)
    assert.equal(openaiTimes.length, 3, `Expected 3 OpenAI arrivals, got ${JSON.stringify(openaiTimes)}`)
    for (let i = 1; i < openaiTimes.length; i++) {
      const gap = openaiTimes[i].at - openaiTimes[i - 1].at
      assert.ok(gap >= 500.0, `OpenAI gap ${gap.toFixed(1)}ms < 500ms!`)
    }
    console.log(`PASS Check 1: 6-card Board broadcast + non-image .ts attachment succeeded with OpenAI gaps >= 500ms (${(openaiTimes[1].at - openaiTimes[0].at).toFixed(1)}ms, ${(openaiTimes[2].at - openaiTimes[1].at).toFixed(1)}ms)`)

    // 2. Verify Rich Card Parity directly inside Board Cards (ThinkingBlock, ToolCallCard djf-mac, CitationsBar, InteractiveActionsBar)!
    const cgptCard = page.locator(`[data-board-card="web:${cgpt1.id}"]`)
    const grokCard = page.locator(`[data-board-card="web:${grok.id}"]`)
    const doubaoCard = page.locator(`[data-board-card="web:${doubao.id}"]`)
    const dsCard = page.locator(`[data-board-card="web:${deepseek.id}"]`)

    await expect(cgptCard.locator('[data-chats-thinking="true"]')).toBeVisible({ timeout: 5_000 })
    await expect(cgptCard.locator('[data-chats-citations="true"]')).toBeVisible({ timeout: 5_000 })
    await expect(grokCard.locator('[data-chats-tool-calls="true"]')).toContainText('djf-mac', { timeout: 5_000 })
    await expect(grokCard.locator('[data-chats-citations="true"]')).toBeVisible({ timeout: 5_000 })
    await expect(dsCard.locator('[data-chats-thinking="true"]')).toBeVisible({ timeout: 5_000 })
    await expect(doubaoCard.locator('[data-chats-interactive-actions="true"]')).toContainText('深入讲解堆排序', { timeout: 5_000 })

    // Click the interactive button right inside the Doubao Board card!
    await doubaoCard.locator('[data-chats-interactive-actions="true"] button').filter({ hasText: '深入讲解堆排序' }).click()
    await expect(doubaoCard.locator('.chats-board-turn-reply')).toContainText('建堆 O(n)', { timeout: 12_000 })
    console.log('PASS Check 2: Rich Board card parity verified (ThinkingBlock, djf-mac ToolCallCard, CitationsBar, & inline clickable Doubao button!)')

    // 3. Cross-AI Synthesis Engine!
    await page.locator('[data-board-synthesize="true"]').click()
    const synthModal = page.locator('[data-board-synth-modal="true"]')
    await expect(synthModal).toBeVisible({ timeout: 5_000 })
    await page.screenshot({ path: path.join(SCREENSHOT_DIR, 'board-v2-04-synth-modal-light.png') })
    await synthModal.locator('[data-synth-mode="compare"]').click()
    await synthModal.locator(`[data-synth-ai="web:${cgpt1.id}"]`).click()
    await synthModal.locator('[data-synth-start="true"]').click()
    await expect(synthModal).toBeHidden({ timeout: 5_000 })

    const synthPanel = page.locator('[data-board-synthesis-panel="true"]')
    await expect(synthPanel).toBeVisible({ timeout: 5_000 })
    await expect(synthPanel).toContainText('综合对比结论', { timeout: 12_000 })
    await expect(synthPanel).toContainText('汇总完成', { timeout: 12_000 })
    console.log('PASS Check 3: Cross-AI Synthesis panel streamed live consensus & comparison verdict!')

    // Capture Light & Dark screenshots with live Synthesis Panel + Rich Cards!
    await auditLayout(page, 'board-v2-light')
    await page.screenshot({ path: path.join(SCREENSHOT_DIR, 'board-v2-01-synthesis-and-rich-cards-light.png') })

    await page.locator('[data-chats-theme-toggle="true"]').click()
    await page.waitForTimeout(350)
    await auditLayout(page, 'board-v2-dark')
    await page.screenshot({ path: path.join(SCREENSHOT_DIR, 'board-v2-02-synthesis-and-rich-cards-dark.png') })

    // 4. Focus / Fullscreen Card Reader Modal + Next AI navigation!
    await page.locator(`[data-board-card-expand="web:${grok.id}"]`).click()
    const focusModal = page.locator(`[data-board-focus-modal="web:${grok.id}"]`)
    await expect(focusModal).toBeVisible({ timeout: 5_000 })
    await expect(focusModal).toContainText('djf-mac')
    await expect(focusModal).toContainText('100 万整数排序')
    await page.screenshot({ path: path.join(SCREENSHOT_DIR, 'board-v2-03-focus-reader-dark.png') })
    await page.keyboard.press('Escape')
    await expect(focusModal).toBeHidden({ timeout: 5_000 })
    console.log('PASS Check 4: Focus / Fullscreen Card Reader Modal verified & Dark/Light screenshots captured!')

    // 5. Member Mute + @ Targeted Follow-up Mention!
    await page.locator(`[data-board-card-mute="web:${cgpt2.id}"]`).click()
    await expect(page.locator(`[data-board-card="web:${cgpt2.id}"]`)).toHaveAttribute('data-muted', 'true')

    const beforeCgptCount = mockServer.state.chatgptCount
    const beforeDsCount = mockServer.state.arrivals.deepseek.length
    await page.locator('[data-board-mention-btn="true"]').click()
    const mentionPicker = page.locator('[data-board-mention-picker="true"]')
    await expect(mentionPicker).toBeVisible({ timeout: 5_000 })
    await mentionPicker.getByRole('option').filter({ hasText: 'DeepSeek R1' }).click()
    await expect(page.locator('[data-board-mention-strip="true"]')).toContainText('@DeepSeek R1')
    await composer.fill('仅追问：堆排序最坏复杂度是多少？')
    await composer.press('Enter')

    await expect(dsCard.locator('.chats-board-turn-reply').last()).toContainText('严格为 O(n log n)', { timeout: 15_000 })
    assert.equal(mockServer.state.arrivals.deepseek.length, beforeDsCount + 1, 'Expected DeepSeek to receive targeted @ follow-up')
    assert.equal(mockServer.state.chatgptCount, beforeCgptCount, 'ChatGPT must NOT receive DeepSeek-only @ targeted turn')
    console.log('PASS Check 5: Member Mute & @ targeted follow-up sent ONLY to @DeepSeek R1!')

    // 6. Turn Search, Markdown Export, New Chat All, & Jump to Web AI Chat!
    await page.locator('[data-board-search-toggle="true"]').click()
    const searchInput = page.locator('[data-board-turn-search="true"] input')
    await searchInput.fill('最坏复杂度')
    await expect(page.locator('[data-board-turn-search="true"]')).toContainText('1/2')
    await page.keyboard.press('Escape')

    await page.locator('[data-board-more-menu="true"]').click()
    await page.locator('[data-board-export="true"]').click()
    await expect(page.locator('.chats-board-toast')).toContainText(/Markdown|复制/i, { timeout: 5_000 })

    await page.locator('[data-board-more-menu="true"]').click()
    await page.locator('[data-board-new-chat="true"]').click()
    await page.locator('[data-board-new-chat="true"]').click()
    await expect(page.locator('.chats-board-toast')).toContainText(/新对话|fresh chat/i, { timeout: 5_000 })

    await page.locator(`[data-board-card-menu="web:${cgpt1.id}"]`).click()
    await page.locator(`[data-board-card-open="web:${cgpt1.id}"]`).click()
    await expect(page.locator('[data-chats-subpage="web"]')).toHaveAttribute('aria-selected', 'true', { timeout: 5_000 })
    console.log('PASS Check 6: Turn Search, Markdown Export, New Chat All, and Jump-to-Chat all verified!')

    await assertHidden()
    assert.deepEqual(harness.pageErrors, [], `Unexpected pageErrors: ${JSON.stringify(harness.pageErrors)}`)
    console.log('\nPASS board-flagship-ui-test: ALL FLAGSHIP BOARD V2 CAPABILITIES VERIFIED END-TO-END!')
  } finally {
    await fs.rm(tmpFile, { force: true }).catch(() => {})
    await harness.teardown()
    await mockServer.close()
  }
}

main().catch((err) => {
  console.error('FAIL board-flagship-ui-test:', err)
  process.exit(1)
})
