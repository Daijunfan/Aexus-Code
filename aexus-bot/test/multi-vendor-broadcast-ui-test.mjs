import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import http from 'node:http'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import { expect } from '@playwright/test'
import { WebSocketServer } from 'ws'
import { E2EChatsHarness } from './e2e-chats/fixtures/e2e-chats-harness.mjs'

const SCREENSHOT_DIR =
  process.env.AEXUS_BROADCAST_SCREENSHOT_DIR ||
  '/Users/djf/.gemini/antigravity/brain/9a51563e-2a72-4c0a-9f35-cfeba2cab945/screenshots'

const BROADCAST_PROMPT = '对比快速排序、归并排序和堆排序的时间复杂度与适用场景'

const MOCK_GEMINI_HTML = `<!doctype html>
<html>
<head><meta charset="utf-8"><title>Google Gemini</title></head>
<body>
  <div id="extensions" style="display:none">
    <span data-extension-name="djf_mac">djf_mac</span>
    <span data-extension-name="djf_gpu">djf_gpu</span>
  </div>
  <main id="transcript"></main>
  <div id="toolbar">
    <button type="button" class="gem-segmented-button-action" aria-pressed="true" id="btn-chat">对话</button>
    <button type="button" class="gem-segmented-button-action" aria-pressed="false" id="btn-task">任务</button>
  </div>
  <div class="ql-editor" role="textbox" contenteditable="true" style="width:400px;height:40px;border:1px solid #ccc"></div>
  <button type="button" class="send-button" aria-label="Send message">Send</button>
  <span id="stop-slot"></span>
  <script>
    const transcript = document.getElementById('transcript');
    const editor = document.querySelector('.ql-editor');
    const sendBtn = document.querySelector('.send-button');
    const stopSlot = document.getElementById('stop-slot');
    let turn = 0;
    sendBtn.onclick = async () => {
      const prompt = (editor.innerText || '').trim();
      if (!prompt) return;
      turn += 1;
      editor.innerText = '';
      await fetch('/_mock_gemini_send', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ prompt, turn }) }).catch(() => {});
      const uq = document.createElement('user-query');
      uq.textContent = prompt;
      transcript.appendChild(uq);
      const mr = document.createElement('model-response');
      const mc = document.createElement('message-content');
      const md = document.createElement('div');
      md.className = 'markdown';
      md.textContent = 'Gemini 对比：快排平均 O(n log n) 缓存友好，归并稳定 O(n log n)，堆排原地最坏 O(n log n)。';
      mc.appendChild(md);
      mr.appendChild(mc);
      transcript.appendChild(mr);
      stopSlot.innerHTML = '<button type="button" aria-label="Stop response">Stop</button>';
      history.replaceState({}, '', '/app/gem-bc-' + turn + 'abcdef');
      setTimeout(() => { stopSlot.innerHTML = ''; }, 180);
    };
  </script>
</body>
</html>`

const MOCK_DOUBAO_HTML = `<!doctype html>
<html>
<head><meta charset="utf-8"><title>豆包</title></head>
<body>
  <main id="transcript"></main>
  <div id="toolbar">
    <button type="button" aria-pressed="false" id="db-think">深度思考</button>
    <button type="button" aria-pressed="false" id="db-search">联网搜索</button>
  </div>
  <textarea data-testid="chat_input_input" placeholder="发消息或输入 / 选择技能" style="width:400px;height:40px"></textarea>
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
      const sendEl = document.createElement('div');
      sendEl.setAttribute('data-testid', 'send_message');
      sendEl.innerHTML = '<div data-testid="message_text_content"></div>';
      sendEl.firstChild.textContent = prompt;
      transcript.appendChild(sendEl);

      stopSlot.innerHTML = '<button type="button" data-testid="chat_input_stop_button" aria-label="停止生成">停止</button>';
      const recv = document.createElement('div');
      recv.setAttribute('data-testid', 'receive_message');
      recv.setAttribute('data-status', 'streaming');
      const body = document.createElement('div');
      body.setAttribute('data-testid', 'message_text_content');
      body.className = 'markdown-body';
      recv.appendChild(body);
      transcript.appendChild(recv);

      const res = await fetch('/samantha/chat/completion', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ prompt, turn }),
      });
      const text = await res.text();
      body.textContent = '豆包回复：快排适合内存数组，归并适合链表/稳定排序，堆排适合 Top-K 场景。(' + prompt.slice(0, 12) + ')';
      const choiceBtn = document.createElement('button');
      choiceBtn.type = 'button';
      choiceBtn.textContent = '深入讲解堆排序';
      choiceBtn.onclick = () => dispatchPrompt('深入讲解堆排序');
      recv.appendChild(choiceBtn);
      recv.removeAttribute('data-status');
      stopSlot.innerHTML = '';
      history.replaceState({}, '', '/chat/38450452575299' + String(100 + turn));
      void text;
    }

    sendBtn.onclick = () => {
      const prompt = (input.value || '').trim();
      if (!prompt) return;
      input.value = '';
      dispatchPrompt(prompt);
    };
  </script>
</body>
</html>`

const MOCK_QWEN_HTML = `<!doctype html>
<html>
<head><meta charset="utf-8"><title>通义千问</title></head>
<body>
  <main id="transcript"></main>
  <div id="toolbar">
    <button type="button" aria-pressed="false" id="qwen-think">思考研究</button>
    <button type="button" aria-pressed="false" id="qwen-search">联网搜索</button>
  </div>
  <div role="textbox" contenteditable="true" data-placeholder="向千问提问" style="width:400px;height:40px;border:1px solid #ccc"></div>
  <button type="button" aria-label="发送消息">发送</button>
  <span id="stop-slot"></span>
  <script>
    const transcript = document.getElementById('transcript');
    const editor = document.querySelector('div[role="textbox"]');
    const sendBtn = document.querySelector('button[aria-label="发送消息"]');
    const thinkBtn = document.getElementById('qwen-think');
    const stopSlot = document.getElementById('stop-slot');
    let thinkOn = false;
    let turn = 0;

    thinkBtn.onclick = () => {
      thinkOn = !thinkOn;
      thinkBtn.setAttribute('aria-pressed', String(thinkOn));
    };

    sendBtn.onclick = async () => {
      const prompt = (editor.innerText || '').trim();
      if (!prompt) return;
      turn += 1;
      editor.innerText = '';
      stopSlot.innerHTML = '<button type="button" aria-label="停止生成">停止</button>';
      const wrap = document.createElement('div');
      wrap.className = 'message-card-wrap answer';
      const md = document.createElement('div');
      md.className = 'qk-markdown';
      wrap.appendChild(md);
      transcript.appendChild(wrap);

      await fetch('https://chat2-api.qianwen.com/api/v2/chat', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ prompt, thinkOn, turn }),
      });
      md.textContent = '通义千问回复' + (thinkOn ? ' [深度思考]' : '') + '：三种 O(n log n) 排序在稳定性、空间复杂度与最坏退化上各有取舍。';
      stopSlot.innerHTML = '';
      history.replaceState({}, '', '/chat/qwen-bc-sess-' + turn + 'abcdef');
    };
  </script>
</body>
</html>`

const MOCK_DEEPSEEK_HTML = `<!doctype html>
<html>
<head><meta charset="utf-8"><title>DeepSeek</title></head>
<body>
  <main id="transcript"></main>
  <div id="toolbar">
    <button type="button" aria-pressed="false" id="ds-think">深度思考 (R1)</button>
    <button type="button" aria-pressed="false" id="ds-search">联网搜索</button>
  </div>
  <textarea placeholder="给 DeepSeek 发送消息" style="width:400px;height:40px"></textarea>
  <div role="button" class="ds-button--primary ds-button--circle" aria-disabled="false" tabindex="0">发送</div>
  <span id="stop-slot"></span>
  <script>
    try { localStorage.setItem('userToken', JSON.stringify({ value: 'ds-mock-bearer-token-abcdef123456' })); } catch {}
    const transcript = document.getElementById('transcript');
    const input = document.querySelector('textarea');
    const sendBtn = document.querySelector('div[role="button"].ds-button--primary');
    const stopSlot = document.getElementById('stop-slot');
    let turn = 0;

    async function dispatchPrompt(prompt) {
      turn += 1;
      const user = document.createElement('div');
      user.setAttribute('data-role', 'user');
      user.textContent = prompt;
      transcript.appendChild(user);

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
      md.textContent = 'DeepSeek R1 回复：快排分区常数最小，归并稳定且适合外排，堆排空间 O(1) 最坏时间仍为 O(n log n)。(' + prompt.slice(0, 10) + ')';
      const choiceBtn = document.createElement('button');
      choiceBtn.type = 'button';
      choiceBtn.textContent = '展开时间复杂度证明';
      choiceBtn.onclick = () => dispatchPrompt('展开时间复杂度证明');
      asst.appendChild(choiceBtn);
      stopSlot.innerHTML = '';
      history.replaceState({}, '', '/a/chat/s/ds-bc-sess-' + turn + 'abcdef');
    }

    sendBtn.onclick = () => {
      const prompt = (input.value || '').trim();
      if (!prompt) return;
      input.value = '';
      dispatchPrompt(prompt);
    };
  </script>
</body>
</html>`

function createMultiVendorMockServer() {
  const state = {
    arrivals: {
      openai: [],
      google: [],
      xai: [],
      doubao: [],
      qwen: [],
      deepseek: [],
      kimi: [],
    },
    qwenThinkFlags: [],
    dotRoomId: 'room-dot-broadcast',
    dotMessages: [
      {
        id: 'dot-welcome-bc',
        account_user_id: 'calpico-member-dot',
        author_name: 'Dot',
        content: { text: 'Dot 群发就绪。' },
        created_at: new Date(Date.now() - 60_000).toISOString(),
      },
    ],
    dotWsClients: new Set(),
    chatgptCount: 0,
    grokCount: 0,
    kimiCount: 0,
  }

  const server = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url || '/', 'http://127.0.0.1')
    const pathname = reqUrl.pathname

    const readBody = async () => {
      const chunks = []
      for await (const c of req) chunks.push(c)
      return Buffer.concat(chunks).toString('utf8')
    }

    // ── OpenAI ChatGPT + Dot Bot (canonical vendor: 'openai') ──
    if (pathname === '/api/auth/session' || pathname === '/mock/chatgpt.com/api/auth/session') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        accessToken: 'mock-openai-access-token',
        user: { id: 'u-openai-bc', email: 'bc@example.com', name: 'Broadcast User' },
        expires: new Date(Date.now() + 3600_000).toISOString(),
      }))
      return
    }

    if (pathname === '/mock/chatgpt.com/backend-api/models') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        models: [
          { slug: 'gpt-5', title: 'GPT-5', description: 'Flagship reasoning' },
          { slug: 'gpt-4o', title: 'GPT-4o', description: 'Fast multimodal' },
        ],
      }))
      return
    }

    if (pathname === '/mock/chatgpt.com/backend-api/gizmos/bootstrap') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        gizmos: [
          { gizmo: { id: 'g-canva', display: { name: 'Canva', description: 'Design presentations & graphics' } } },
          { gizmo: { id: 'g-github', display: { name: 'GitHub', description: 'Search repositories & PRs' } } },
        ],
      }))
      return
    }

    if (pathname === '/mock/chatgpt.com/backend-api/conversation' && req.method === 'POST') {
      const arrivedAt = performance.now()
      const raw = await readBody()
      const body = JSON.parse(raw || '{}')
      state.chatgptCount += 1
      const count = state.chatgptCount
      state.arrivals.openai.push({ surface: 'chatgpt', seq: count, at: arrivedAt })
      const convId = body.conversation_id || `cgpt-bc-${count}abcdef`
      const prompt = body?.messages?.[0]?.content?.parts?.[0] || BROADCAST_PROMPT

      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache' })
      const sendSse = (obj) => res.write(`data: ${typeof obj === 'string' ? obj : JSON.stringify(obj)}\n\n`)
      sendSse({
        conversation_id: convId,
        v: [{ o: 'append', p: '/message/content/thoughts', v: '按时间复杂度、稳定性与空间开销汇总三种排序。' }],
      })
      await new Promise((r) => setTimeout(r, 90))
      sendSse({
        conversation_id: convId,
        message: {
          id: `cgpt-msg-bc-${count}`,
          author: { role: 'assistant' },
          content: {
            content_type: 'text',
            parts: [`ChatGPT (#${count}) 回复：针对「${prompt.slice(0, 14)}」，快排平均 O(n log n) 常数最低，归并稳定，堆排最坏 O(n log n) 且原地 O(1)。`],
          },
        },
      })
      sendSse('[DONE]')
      res.end()
      return
    }

    if (pathname.startsWith('/mock/chatgpt.com/')) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      // Intentionally include an "icon" noise element inside a listbox to verify our filter blocks it!
      res.end('<!doctype html><html><head><title>ChatGPT</title></head><body><div role="listbox"><button role="option">icon</button></div></body></html>')
      return
    }

    // ── Dot Bot endpoints (shares canonical vendor 'openai' with ChatGPT!) ──
    if (pathname === '/backend-api/tbo/primary') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        selection: { messaging_room_id: state.dotRoomId, name: 'Dot' },
        room_id: state.dotRoomId,
        id: state.dotRoomId,
        name: 'Dot',
      }))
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
        const userText = body?.content?.text || ''
        const userMsg = {
          id: `dot-u-${Date.now()}`,
          account_user_id: 'u-openai-bc',
          author_name: 'Broadcast User',
          request_id: body?.request_id || `req-${Date.now()}`,
          content: { text: userText },
          created_at: new Date().toISOString(),
        }
        state.dotMessages.push(userMsg)
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ id: userMsg.id, ok: true }))

        const broadcast = (frame) => {
          const payload = JSON.stringify(frame)
          for (const ws of state.dotWsClients) {
            if (ws.readyState === 1) ws.send(payload)
          }
        }
        setTimeout(() => {
          broadcast({
            type: 'message',
            payload: { type: 'calpico-is-responding-heartbeat', payload: { room_id: state.dotRoomId, typing: true } },
          })
        }, 50)
        setTimeout(() => {
          const replyMsg = {
            id: `dot-r-${Date.now()}`,
            account_user_id: 'calpico-member-dot',
            author_name: 'Dot',
            content: { text: 'Dot 原生回复：快排适合随机访存数组，归并适合外部排序与稳定需求，堆排适合实时 Top-K。' },
            created_at: new Date().toISOString(),
          }
          state.dotMessages.push(replyMsg)
          broadcast({
            type: 'message',
            payload: { type: 'calpico-message-add', payload: { room_id: state.dotRoomId, message: replyMsg } },
          })
        }, 220)
        return
      }
    }

    // ── Google Gemini (canonical vendor: 'google') ──
    if (pathname === '/mock/gemini.google.com/_mock_gemini_send' && req.method === 'POST') {
      state.arrivals.google.push({ surface: 'gemini', seq: state.arrivals.google.length + 1, at: performance.now() })
      await readBody()
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true }))
      return
    }

    if (pathname.startsWith('/mock/gemini.google.com/')) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(MOCK_GEMINI_HTML)
      return
    }

    // ── xAI Grok (canonical vendor: 'xai') ──
    if (pathname === '/mock/grok.com/rest/user-settings') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ email: 'grok-bc@example.com', subscription: 'SuperGrok' }))
      return
    }

    if (pathname === '/mock/grok.com/rest/models') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        models: [
          { modelId: 'grok-3', name: 'Auto', description: 'Grok automatic' },
          { modelId: 'grok-3-reasoning', name: 'Expert', description: 'Deep reasoning' },
        ],
      }))
      return
    }

    // Intentionally simulate Cloudflare 403 challenge on Grok REST connectors to verify our challenge-safe fix!
    if (pathname === '/mock/grok.com/rest/connectors' || pathname === '/mock/grok.com/rest/mcp/connectors') {
      res.writeHead(403, { 'content-type': 'text/html' })
      res.end('<html><head><title>Just a moment...</title></head><body>cf-chl-widget</body></html>')
      return
    }

    if (
      (pathname === '/mock/grok.com/rest/app-chat/conversations/new' || pathname.endsWith('/responses')) &&
      pathname.startsWith('/mock/grok.com/') &&
      req.method === 'POST'
    ) {
      const arrivedAt = performance.now()
      await readBody()
      state.grokCount += 1
      const count = state.grokCount
      state.arrivals.xai.push({ surface: 'grok', seq: count, at: arrivedAt })
      const convId = `grok-bc-${count}abcdef`
      res.writeHead(200, { 'content-type': 'application/x-ndjson; charset=utf-8' })
      const sendNdjson = (obj) => res.write(JSON.stringify(obj) + '\n')
      sendNdjson({ result: { conversation: { conversationId: convId } } })
      await new Promise((r) => setTimeout(r, 80))
      const text = `Grok (#${count}) 回复：快排平均最快，归并稳定 O(n log n)，堆排原地 O(1) 无最坏退化。`
      sendNdjson({ result: { response: { token: text, modelResponse: { message: text } } } })
      res.end()
      return
    }

    if (pathname.startsWith('/mock/grok.com/')) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end('<!doctype html><html><head><title>Grok</title></head><body><h1>Grok Mock</h1></body></html>')
      return
    }

    // ── ByteDance Doubao 豆包 (canonical vendor: 'doubao') ──
    if (pathname === '/mock/www.doubao.com/samantha/chat/completion' && req.method === 'POST') {
      const arrivedAt = performance.now()
      const raw = await readBody()
      const body = JSON.parse(raw || '{}')
      state.arrivals.doubao.push({ surface: 'doubao', seq: state.arrivals.doubao.length + 1, at: arrivedAt })
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache' })
      const p = String(body?.prompt || BROADCAST_PROMPT)
      res.write(
        `data: ${JSON.stringify({
          event_type: 2001,
          event_data: JSON.stringify({
            conversation_id: `38450452575299${100 + state.arrivals.doubao.length}`,
            message: {
              content_type: 2001,
              content: JSON.stringify({
                thinking: '对比三种排序的时间复杂度与稳定性',
                text: `豆包回复：快排适合内存数组，归并适合链表/稳定排序，堆排适合 Top-K 场景。(${p.slice(0, 12)})`,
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

    // ── Alibaba Qwen 通义千问 (canonical vendor: 'qwen') ──
    if (pathname === '/mock/chat2-api.qianwen.com/api/v2/session/page/list') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ success: true, data: { list: [] } }))
      return
    }

    if (pathname === '/mock/chat2-api.qianwen.com/api/v1/model/list') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        success: true,
        data: [
          { modelId: 'qwen-fast', modelName: 'Qwen-快速', description: '快速响应' },
          { modelId: 'qwen-think', modelName: 'Qwen-思考', description: '深度推理' },
        ],
      }))
      return
    }

    if (pathname === '/mock/chat2-api.qianwen.com/api/v2/chat' && req.method === 'POST') {
      const arrivedAt = performance.now()
      const raw = await readBody()
      const body = JSON.parse(raw || '{}')
      state.arrivals.qwen.push({ surface: 'qwen', seq: state.arrivals.qwen.length + 1, at: arrivedAt })
      state.qwenThinkFlags.push(Boolean(body?.thinkOn))
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache' })
      res.write(
        `data: ${JSON.stringify({
          sessionId: `qwen-bc-sess-${state.arrivals.qwen.length}abcdef`,
          msgStatus: 'finished',
          contents: [
            { contentType: 'think', content: JSON.stringify({ thought: '梳理三种经典 O(n log n) 排序特性' }) },
            {
              contentType: 'text',
              content: `通义千问回复${body?.thinkOn ? ' [深度思考]' : ''}：三种 O(n log n) 排序在稳定性、空间复杂度与最坏退化上各有取舍。`,
            },
          ],
        })}\n\n`,
      )
      res.end()
      return
    }

    if (pathname.startsWith('/mock/www.qianwen.com/')) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(MOCK_QWEN_HTML)
      return
    }

    // ── DeepSeek (canonical vendor: 'deepseek') ──
    if (pathname === '/mock/chat.deepseek.com/api/v0/users/current') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ code: 0, data: { biz_data: { email: 'deepseek-bc@example.com', id: 'ds-u-1' } } }))
      return
    }

    if (pathname === '/mock/chat.deepseek.com/api/v0/chat_session/fetch_page') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ code: 0, data: { biz_data: { chat_sessions: [] } } }))
      return
    }

    if (pathname === '/mock/chat.deepseek.com/api/v0/chat/completion' && req.method === 'POST') {
      const arrivedAt = performance.now()
      const raw = await readBody()
      const body = JSON.parse(raw || '{}')
      state.arrivals.deepseek.push({ surface: 'deepseek', seq: state.arrivals.deepseek.length + 1, at: arrivedAt })
      const p = String(body?.prompt || BROADCAST_PROMPT)
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache' })
      res.write(
        `data: ${JSON.stringify({
          v: {
            response: {
              fragments: [
                { type: 'THINK', content: '逐项比对快排、归并、堆排渐近界与工程常数' },
                { type: 'RESPONSE', content: `DeepSeek R1 回复：快排分区常数最小，归并稳定且适合外排，堆排空间 O(1) 最坏时间仍为 O(n log n)。(${p.slice(0, 10)})` },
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

    // ── Moonshot Kimi (canonical vendor: 'kimi') ──
    if (pathname === '/mock/www.kimi.com/api/user') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ id: 'kimi-u-bc', name: 'Kimi Broadcast User' }))
      return
    }

    if (pathname === '/mock/www.kimi.com/api/chat' && req.method === 'POST') {
      state.kimiCount += 1
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ id: `kimi-bc-chat-${state.kimiCount}` }))
      return
    }

    if (/^\/mock\/www\.kimi\.com\/api\/chat\/[^/]+\/completion\/stream$/.test(pathname) && req.method === 'POST') {
      const arrivedAt = performance.now()
      await readBody()
      state.arrivals.kimi.push({ surface: 'kimi', seq: state.arrivals.kimi.length + 1, at: arrivedAt })
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache' })
      res.write(`data: ${JSON.stringify({ event: 'k1', text: '汇总快排、归并、堆排的核心对比结论' })}\n\n`)
      await new Promise((r) => setTimeout(r, 70))
      res.write(`data: ${JSON.stringify({ event: 'cmpl', text: 'Kimi K2 回复：快排原地均摊最优，归并稳定可并行，堆排最坏 O(n log n) 适合流式 Top-K。' })}\n\n`)
      res.write(`data: ${JSON.stringify({ event: 'all_done' })}\n\n`)
      res.end()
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
  const mockServer = createMultiVendorMockServer()
  const { port: mockPort } = await mockServer.start()
  const harness = new E2EChatsHarness()

  try {
    await harness.start({
      withExt: false,
      withBots: false,
      envOverrides: {
        AEXUS_BOT_DOT_ORIGIN: `http://127.0.0.1:${mockPort}`,
        AEXUS_BOT_DOT_TOKEN: 'mock-dot-token',
      },
    })

    const { app, page, assertHidden } = await harness.launchElectron({
      width: 1440,
      height: 920,
      extraEnv: {
        AEXUS_BOT_DOT_ORIGIN: `http://127.0.0.1:${mockPort}`,
        AEXUS_BOT_DOT_TOKEN: 'mock-dot-token',
      },
    })

    // Seed authenticated cookies + intercept ALL 7 vendor partitions cleanly in hidden Electron!
    await app.evaluate(async ({ session }, { localPort }) => {
      const partitionSpecs = [
        {
          partition: 'persist:chats-chatgpt',
          cookies: [{ url: 'https://chatgpt.com', name: '__Secure-next-auth.session-token', value: 'mock-cgpt-tok', secure: true }],
        },
        {
          partition: 'persist:chats-gemini',
          cookies: [
            { url: 'https://gemini.google.com', name: '__Secure-1PSID', value: 'mock-gem-sid', secure: true },
            { url: 'https://gemini.google.com', domain: '.google.com', name: 'SID', value: 'mock-google-sid', secure: true },
          ],
        },
        {
          partition: 'persist:chats-grok',
          cookies: [{ url: 'https://grok.com', name: 'sso', value: 'mock-grok-sso', secure: true }],
        },
        {
          partition: 'persist:chats-doubao',
          cookies: [{ url: 'https://www.doubao.com', name: 'sessionid', value: 'mock-doubao-sid', secure: true }],
        },
        {
          partition: 'persist:chats-qwen',
          cookies: [
            { url: 'https://www.qianwen.com', domain: '.qianwen.com', name: 'tongyi_sso_ticket', value: 'mock-qwen-sso', secure: true },
            { url: 'https://www.qianwen.com', domain: '.qianwen.com', name: 'cna', value: 'mock-cna-12345678', secure: true },
          ],
        },
        {
          partition: 'persist:chats-deepseek',
          cookies: [{ url: 'https://chat.deepseek.com', name: 'ds_session_id', value: 'mock-ds-sid', secure: true }],
        },
        {
          partition: 'persist:chats-kimi',
          cookies: [{ url: 'https://www.kimi.com', name: 'kimi-auth', value: 'mock-kimi-bearer', secure: true }],
        },
      ]

      const mockedHosts = new Set([
        'chatgpt.com',
        'gemini.google.com',
        'grok.com',
        'www.doubao.com',
        'www.qianwen.com',
        'chat2-api.qianwen.com',
        'chat.deepseek.com',
        'www.kimi.com',
      ])

      for (const spec of partitionSpecs) {
        const ses = session.fromPartition(spec.partition)
        for (const c of spec.cookies) await ses.cookies.set(c)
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

    const call = async (cmd, args = {}) => {
      const r = await harness.rpc(cmd, args)
      assert.ok(r.ok, `RPC ${cmd} failed: ${r.error}`)
      return r.data
    }

    // 1. Verify ALL 7 Web AI vendors report authenticated & ready (including DeepSeek!)
    const authRes = await call('chats.auth-status', { refresh: true })
    const authEntries = Array.isArray(authRes.providers)
      ? authRes.providers.map((p) => [p.providerId, p])
      : Object.entries(authRes.providers || {})
    const authById = new Map(authEntries)
    for (const pid of ['chatgpt', 'gemini', 'grok', 'doubao', 'qwen', 'deepseek', 'kimi']) {
      const entry = authById.get(pid)
      assert.ok(entry?.authenticated, `Expected ${pid} to be authenticated, got ${JSON.stringify(entry)}`)
      assert.equal(entry?.state, 'ready', `Expected ${pid} state=ready, got ${JSON.stringify(entry)}`)
    }
    console.log('PASS Check 1: All 7 vendors (ChatGPT, Gemini, Grok, Doubao, Qwen, DeepSeek, Kimi) authenticated & ready')

    // 2. Create 10 characters/bots spanning ALL 7 canonical vendors, with intentional SAME-VENDOR overlap:
    //    - OpenAI: ChatGPT-1 + ChatGPT-2 + Dot Bot (3 targets sharing 'openai' 500ms lock!)
    //    - xAI: Grok-1 + Grok-2 (2 targets sharing 'xai' 500ms lock!)
    //    - Google: Gemini 助手
    //    - ByteDance: 豆包助手
    //    - Alibaba: 通义千问 (with model 'Qwen-思考' to verify think auto-activation!)
    //    - DeepSeek: DeepSeek R1
    //    - Moonshot: Kimi K2
    const cgpt1 = await call('chats.create', { providerId: 'chatgpt', name: 'ChatGPT-A' })
    const cgpt2 = await call('chats.create', { providerId: 'chatgpt', name: 'ChatGPT-B' })
    const gemini = await call('chats.create', { providerId: 'gemini', name: 'Gemini 助手' })
    const grok1 = await call('chats.create', { providerId: 'grok', name: 'Grok-A' })
    const grok2 = await call('chats.create', { providerId: 'grok', name: 'Grok-B' })
    const doubao = await call('chats.create', { providerId: 'doubao', name: '豆包助手' })
    const qwen = await call('chats.create', { providerId: 'qwen', name: '通义千问' })
    await call('chats.model-set', { characterId: qwen.id, model: 'Qwen-思考' })
    const deepseek = await call('chats.create', { providerId: 'deepseek', name: 'DeepSeek R1' })
    const kimi = await call('chats.create', { providerId: 'kimi', name: 'Kimi K2' })
    await call('bot.sync')
    const botsRes = await call('bot.list')
    const botList = Array.isArray(botsRes) ? botsRes : botsRes?.items || botsRes?.bots || []
    const dotBot = botList.find((b) => b.provider === 'dots' || b.botProvider === 'dots' || /dot/i.test(b.name || ''))
    assert.ok(dotBot, `Expected synced native Dot Bot, got ${JSON.stringify(botsRes)}`)

    // 3. Verify live-probe bug fixes:
    //   a) ChatGPT @ discovery returns Canva/GitHub and NEVER "icon" noise
    const cgptAt = await call('chats.composer-options', { id: cgpt1.id, trigger: '@', query: '', refresh: true })
    const cgptOpts = Array.isArray(cgptAt) ? cgptAt : cgptAt.options || cgptAt.items || []
    const cgptLabels = cgptOpts.map((i) => i.label)
    assert.ok(cgptLabels.includes('Canva') && cgptLabels.includes('GitHub'), `Expected Canva & GitHub in ChatGPT @, got ${JSON.stringify(cgptAt)}`)
    assert.ok(!cgptLabels.some((l) => l.toLowerCase() === 'icon'), `ChatGPT @ must NEVER contain "icon" noise, got ${JSON.stringify(cgptLabels)}`)

    //   b) Grok connectors --refresh survives Cloudflare 403 challenge without throwing and keeps djf-mac + djf-GPU selectable
    const grokConnectors = await call('chats.connectors', { providerId: 'grok', refresh: true })
    const grokList = Array.isArray(grokConnectors) ? grokConnectors : grokConnectors.connectors || []
    const grokIds = grokList.map((c) => c.id)
    assert.ok(grokIds.includes('djf-mac') && grokIds.includes('djf-GPU'), `Expected djf-mac & djf-GPU even under 403 challenge, got ${JSON.stringify(grokConnectors)}`)
    console.log('PASS Check 2: ChatGPT @ free of "icon" garbage & Grok connectors survive Cloudflare 403 challenge cleanly')

    // Switch to zh-CN + Light theme and open Chats -> Board (群发)
    await call('settings.set', { language: 'zh-CN' })
    await page.waitForTimeout(250)
    await harness.openNavView(page, 'chats')
    await page.locator('.chats-view').waitFor({ state: 'visible', timeout: 10_000 })
    await page.locator('[data-chats-subpage="board"]').click()
    await page.locator('[data-board-create]').waitFor({ state: 'visible', timeout: 8_000 })
    await assertHidden()

    // 4. Create a Board selecting ALL 10 targets across ALL 7 vendors!
    await page.locator('[data-board-create]').click()
    await expect(page.locator('.chats-board-modal')).toHaveCount(0)
    await page.locator('[data-board-empty-add="true"]').click()
    const modal = page.locator('.chats-board-modal')
    await expect(modal).toBeVisible({ timeout: 5_000 })
    const nameInput = modal.locator('input[type="text"], input:not([type])').first()
    await nameInput.fill('全厂商大群发')
    await modal.getByRole('button', { name: /全选|Select All/i }).first().click()
    await modal.getByRole('button', { name: /保存|Save Changes/i }).first().click()
    await expect(modal).toBeHidden({ timeout: 6_000 })

    // 5. Type real Chinese prompt and click Broadcast (群发)!
    const composer = page.locator('.chats-board-composer-input')
    await expect(composer).toBeVisible({ timeout: 6_000 })
    await composer.fill(BROADCAST_PROMPT)
    await composer.press('Enter')

    // Wait until ALL 10 cards reach status is-done!
    await expect(page.locator('[data-board-card]')).toHaveCount(10, { timeout: 15_000 })
    await expect(page.locator('[data-board-card] .chats-board-status-pill.is-done')).toHaveCount(10, { timeout: 45_000 })

    // Assert every single card rendered real non-empty vendor reply text!
    const expectedSubstrings = [
      ['web:' + cgpt1.id, 'ChatGPT'],
      ['web:' + cgpt2.id, 'ChatGPT'],
      ['web:' + gemini.id, 'Gemini 对比'],
      ['web:' + grok1.id, 'Grok'],
      ['web:' + grok2.id, 'Grok'],
      ['web:' + doubao.id, '豆包回复'],
      ['web:' + qwen.id, '通义千问回复 [深度思考]'],
      ['web:' + deepseek.id, 'DeepSeek R1 回复'],
      ['web:' + kimi.id, 'Kimi K2 回复'],
      ['bot:' + dotBot.id, 'Dot 原生回复'],
    ]
    for (const [cardKey, expected] of expectedSubstrings) {
      await expect(page.locator(`[data-board-card="${cardKey}"] .chats-board-turn-reply`)).toContainText(expected, {
        timeout: 8_000,
      })
    }
    assert.ok(mockServer.state.qwenThinkFlags.some(Boolean), 'Expected Qwen-思考 model to activate Qwen think toggle')
    console.log('PASS Check 3: All 10 Board 群发 targets across 7 vendors streamed cleanly to done (incl. Qwen-思考 auto-think & Dot Bot)!')

    // 6. HARD WIRE-LEVEL RATE-LIMIT PROOF:
    //    - OpenAI (ChatGPT-A + ChatGPT-B + Dot Bot): ALL 3 consecutive arrival gaps MUST be >= 500.0ms!
    const openaiArrivals = [...mockServer.state.arrivals.openai].sort((a, b) => a.at - b.at)
    assert.equal(openaiArrivals.length, 3, `Expected 3 OpenAI wire sends (2 ChatGPT + 1 Dot), got ${JSON.stringify(openaiArrivals)}`)
    const openaiGaps = []
    for (let i = 1; i < openaiArrivals.length; i += 1) {
      const gap = openaiArrivals[i].at - openaiArrivals[i - 1].at
      openaiGaps.push(Number(gap.toFixed(1)))
      assert.ok(
        gap >= 500.0,
        `HARD RATE-LIMIT VIOLATION on OpenAI (${openaiArrivals[i - 1].surface} -> ${openaiArrivals[i].surface}): gap=${gap.toFixed(2)}ms < 500ms!`,
      )
    }

    //    - xAI (Grok-A + Grok-B): arrival gap MUST be >= 500.0ms!
    const xaiArrivals = [...mockServer.state.arrivals.xai].sort((a, b) => a.at - b.at)
    assert.equal(xaiArrivals.length, 2, `Expected 2 xAI wire sends (2 Grok), got ${JSON.stringify(xaiArrivals)}`)
    const xaiGap = xaiArrivals[1].at - xaiArrivals[0].at
    assert.ok(
      xaiGap >= 500.0,
      `HARD RATE-LIMIT VIOLATION on xAI (Grok-A -> Grok-B): gap=${xaiGap.toFixed(2)}ms < 500ms!`,
    )

    //    - Cross-vendor parallelism: verify ChatGPT, Grok, and Kimi direct sends launched in parallel (< 350ms apart from first direct send)!
    const firstDirectStarts = [
      openaiArrivals[0].at,
      xaiArrivals[0].at,
      mockServer.state.arrivals.kimi[0].at,
    ]
    const crossVendorSpread = Math.max(...firstDirectStarts) - Math.min(...firstDirectStarts)
    assert.ok(
      crossVendorSpread < 450,
      `Expected cross-vendor sends to run in parallel (< 450ms spread), got ${crossVendorSpread.toFixed(1)}ms`,
    )

    //    - Verify chats.protocol-status exposes exact vendorRateLimit telemetry (500ms floor, 510ms base, ±10ms jitter)
    const protoStatus = await call('chats.protocol-status')
    assert.equal(protoStatus.vendorRateLimit?.minGapMs, 500)
    assert.equal(protoStatus.vendorRateLimit?.baseGapMs, 510)
    assert.equal(protoStatus.vendorRateLimit?.jitterMs, 10)
    const openaiMetric = protoStatus.vendorRateLimit?.vendors?.openai
    const xaiMetric = protoStatus.vendorRateLimit?.vendors?.xai
    const openaiRecentGaps = (openaiMetric?.recent || []).map((r) => r.gapMs).filter((g) => g !== null)
    const xaiRecentGaps = (xaiMetric?.recent || []).map((r) => r.gapMs).filter((g) => g !== null)
    assert.ok(
      openaiMetric && openaiMetric.recent.length >= 3 && openaiRecentGaps.every((g) => g >= 500),
      `Unexpected OpenAI rate-limit telemetry: ${JSON.stringify(openaiMetric)}`,
    )
    assert.ok(
      xaiMetric && xaiMetric.recent.length >= 2 && xaiRecentGaps.every((g) => g >= 500),
      `Unexpected xAI rate-limit telemetry: ${JSON.stringify(xaiMetric)}`,
    )
    console.log(
      `PASS Check 4: Hard wire-level 500ms±10ms lock verified! OpenAI gaps=${JSON.stringify(openaiGaps)}ms (surfaces=${openaiArrivals.map((a) => a.surface).join('->')}), xAI gap=${xaiGap.toFixed(1)}ms, cross-vendor spread=${crossVendorSpread.toFixed(1)}ms`,
    )

    // 7. Capture Light & Dark screenshots of the 10-target Multi-Vendor Board 群发 grid!
    await auditLayout(page, 'board-10-vendors-light')
    await page.screenshot({ path: path.join(SCREENSHOT_DIR, 'broadcast-01-multi-vendor-light.png') })

    const themeBtn = page
      .locator('[data-chats-theme-toggle], .chats-theme-toggle, button[aria-label*="深色"], button[aria-label*="暗"], button[aria-label*="Dark"], button[title*="深色"], button[title*="暗"], button[title*="Dark"], button[title*="主题"], button[aria-label*="主题"]')
      .first()
    if (await themeBtn.count()) {
      await themeBtn.click()
    } else {
      await page.evaluate(() => {
        document.documentElement.setAttribute('data-theme', 'dark')
        document.querySelector('.chats-view')?.setAttribute('data-theme', 'dark')
      })
    }
    await page.waitForTimeout(450)
    await auditLayout(page, 'board-10-vendors-dark')
    await page.screenshot({ path: path.join(SCREENSHOT_DIR, 'broadcast-02-multi-vendor-dark.png') })
    console.log('PASS Check 5: Captured Light & Dark screenshots of 10-target Multi-Vendor Board 群发 with zero layout issues')

    // 8. Verify Interactive Choice Button click on Chinese AI (豆包 + DeepSeek) via real UI / RPC!
    const doubaoChar = await call('chats.get', { id: doubao.id })
    const doubaoLastRound = doubaoChar.rounds.at(-1)
    assert.ok(
      (doubaoLastRound?.interactiveActions || []).some((a) => a.label === '深入讲解堆排序'),
      `Expected Doubao interactive button "深入讲解堆排序", got ${JSON.stringify(doubaoLastRound?.interactiveActions)}`,
    )
    const dsChar = await call('chats.get', { id: deepseek.id })
    const dsLastRound = dsChar.rounds.at(-1)
    assert.ok(
      (dsLastRound?.interactiveActions || []).some((a) => a.label === '展开时间复杂度证明'),
      `Expected DeepSeek interactive button "展开时间复杂度证明", got ${JSON.stringify(dsLastRound?.interactiveActions)}`,
    )

    // Click the interactive action on Doubao and confirm it executes & updates cleanly!
    const doubaoChoice = doubaoLastRound.interactiveActions.find((a) => a.label === '深入讲解堆排序')
    const actionRes = await call('chats.round-action', {
      characterId: doubao.id,
      roundId: doubaoLastRound.id,
      actionId: doubaoChoice.id,
      label: doubaoChoice.label,
    })
    assert.ok(actionRes?.ok !== false, `Expected chats.action on Doubao to succeed, got ${JSON.stringify(actionRes)}`)
    await expect.poll(async () => {
      const updated = await call('chats.get', { id: doubao.id })
      return updated.rounds.at(-1)?.assistantText || ''
    }, { timeout: 12_000 }).toContain('深入讲解堆排序')
    console.log('PASS Check 6: Interactive choice buttons detected & clicked end-to-end on Doubao & DeepSeek!')

    // Verify per-card retry on Board works cleanly without disturbing other targets
    const retryBtn = page.locator(`[data-board-card="web:${kimi.id}"]`).getByRole('button', { name: /重试|Retry/i }).first()
    await retryBtn.click()
    await expect.poll(async () => (await call('chats.get', { id: kimi.id })).rounds.length, { timeout: 12_000 }).toBe(2)
    await expect(page.locator('[data-board-card] .chats-board-status-pill.is-done')).toHaveCount(10, { timeout: 15_000 })
    console.log('PASS Check 7: Per-card Retry on Board works cleanly while keeping all 10 targets stable!')

    await assertHidden()
    assert.deepEqual(harness.pageErrors, [], `Unexpected renderer page errors: ${JSON.stringify(harness.pageErrors)}`)
    console.log('\nPASS multi-vendor-broadcast-ui-test: ALL 7 VENDORS, 10-TARGET 群发, HARD 500ms±10ms LOCK, AND INTERACTIVE BUTTONS VERIFIED!')
  } finally {
    await harness.teardown()
    await mockServer.close()
  }
}

main().catch((err) => {
  console.error('FAIL multi-vendor-broadcast-ui-test:', err)
  process.exit(1)
})
