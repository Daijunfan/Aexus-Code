import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import http from 'node:http'
import { performance } from 'node:perf_hooks'
import { expect } from '@playwright/test'
import { WebSocketServer } from 'ws'
import { E2EChatsHarness } from './e2e-chats/fixtures/e2e-chats-harness.mjs'

const SCREENSHOT_DIR =
  process.env.AEXUS_BOARD_6CARD_SCREENSHOT_DIR ||
  '/Users/djf/.gemini/antigravity/brain/9a51563e-2a72-4c0a-9f35-cfeba2cab945/screenshots'

const BROADCAST_PROMPT = 'Hello, everyone.'

function encodeConnectFrame(obj, flag = 0x00) {
  const payload = Buffer.from(JSON.stringify(obj), 'utf8')
  const head = Buffer.alloc(5)
  head[0] = flag
  head.writeUInt32BE(payload.length, 1)
  return Buffer.concat([head, payload])
}

function decodeConnectRequest(buf) {
  if (buf.length < 5) return {}
  const len = buf.readUInt32BE(1)
  try {
    return JSON.parse(buf.subarray(5, 5 + len).toString('utf8'))
  } catch {
    return {}
  }
}

function b64Json(obj) {
  return Buffer.from(JSON.stringify(obj), 'utf8').toString('base64')
}

const MOCK_GEMINI_HTML = `<!doctype html>
<html>
<head><meta charset="utf-8"><title>Google Gemini</title></head>
<body>
  <main id="transcript"></main>
  <div class="input-area-container">
    <bard-mode-switcher>
      <button type="button" data-test-id="bard-mode-menu-button">4 Neon</button>
    </bard-mode-switcher>
    <div class="ql-editor" role="textbox" contenteditable="true" style="width:420px;height:44px;border:1px solid #ccc"></div>
    <button type="button" class="send-button" aria-label="Send message">Send</button>
    <span id="stop-slot"></span>
  </div>
  <script>
    const transcript = document.getElementById('transcript');
    const editor = document.querySelector('.ql-editor');
    const sendBtn = document.querySelector('.send-button');
    const stopSlot = document.getElementById('stop-slot');
    let turn = 0;
    const submit = async () => {
      const prompt = (editor.innerText || '').trim();
      if (!prompt) return;
      turn += 1;
      editor.innerText = '';
      const uq = document.createElement('user-query');
      uq.textContent = prompt;
      transcript.appendChild(uq);
      stopSlot.innerHTML = '<button type="button" aria-label="Stop response">Stop</button>';
      await fetch('/_/BardChatUi/data/assistant.lamda.BardFrontendService/StreamGenerate', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: 'f.req=' + encodeURIComponent(prompt),
      }).catch(() => {});
      const mr = document.createElement('model-response');
      const mc = document.createElement('message-content');
      const md = document.createElement('div');
      md.className = 'markdown';
      md.textContent = 'Gemini 4 Neon reply: Hello! Ready and synchronized in 3-column Board mode.';
      mc.appendChild(md);
      mr.appendChild(mc);
      transcript.appendChild(mr);
      history.replaceState({}, '', '/app/gem-6card-' + turn + 'abcdef');
      setTimeout(() => { stopSlot.innerHTML = ''; }, 160);
    };
    sendBtn.onclick = submit;
    editor.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        submit();
      }
    });
  </script>
</body>
</html>`

function createSixCardMockServer() {
  const ARCHER_ID = 'archer-agent-54aa5ebc'
  const KING_ID = 'king-agent-9b293264'
  const DOT_ROOM_ID = 'room-dot-6card'

  const state = {
    openaiArrivals: [],
    xaiArrivals: [],
    geminiArrivals: [],
    grokSeq: 100,
    grokEntries: {
      [ARCHER_ID]: [
        {
          seq: '90',
          updatedSeq: '90',
          entryId: 't256s1581',
          entryKind: 'send-message',
          body: b64Json({
            timestampMs: Date.now() - 120_000,
            message: { content: 'Archer prior turn.' },
          }),
        },
      ],
      [KING_ID]: [
        {
          seq: '40',
          updatedSeq: '40',
          entryId: 't63s375',
          entryKind: 'send-message',
          body: b64Json({
            timestampMs: Date.now() - 120_000,
            message: { content: 'King prior turn.' },
          }),
        },
      ],
    },
    grokWatchers: new Set(),
    dotMessages: [
      {
        id: 'dot-old-8h-ago',
        account_user_id: 'calpico-member-dot',
        author_name: 'Dot',
        content: { text: 'OLD 8-HOUR HISTORICAL MESSAGE THAT MUST NOT STEAL REPLY' },
        created_at: new Date(Date.now() - 8 * 3600_000).toISOString(),
      },
    ],
    dotWsClients: new Set(),
    chatgptCount: 0,
  }

  // Deliberately broadcast EVERY Grok Bot rows batch to ALL open watchers (reproducing real Cursor cross-agent push!),
  // tagged with `rows.agentId` so our client MUST filter strictly by agentId!
  const broadcastGrokRowsToAllWatchers = (agentId, entries) => {
    const frame = encodeConnectFrame({ rows: { agentId, entries } }, 0x00)
    for (const watcher of state.grokWatchers) {
      try {
        watcher.res.write(frame)
      } catch {
        // ignore closed watcher
      }
    }
  }

  const server = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url || '/', 'http://127.0.0.1')
    const pathname = reqUrl.pathname
    const readBuf = async () => {
      const chunks = []
      for await (const c of req) chunks.push(c)
      return Buffer.concat(chunks)
    }

    // ── ChatGPT + Dot Session ──
    if (pathname === '/api/auth/session' || pathname === '/mock/chatgpt.com/api/auth/session') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        accessToken: 'mock-openai-6card-token',
        user: { id: 'user-6card-001', email: 'board6@example.com', name: 'Board User' },
        expires: new Date(Date.now() + 3600_000).toISOString(),
      }))
      return
    }

    if (pathname === '/mock/chatgpt.com/backend-api/models') {
      // Intentionally return model names that differ from stale character model names (`GPT-6`, `GPT-6.2`)
      // — previously this caused the broken empty `( ⌄)` <select> dropdown in BoardCard!
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        models: [
          { slug: 'gpt-5-6', title: 'GPT-5.6 Sol', description: 'Latest model' },
          { slug: 'gpt-5-6-pro', title: 'GPT-5.6 Pro', description: 'Pro model' },
        ],
      }))
      return
    }

    if (pathname === '/mock/chatgpt.com/backend-api/conversation' && req.method === 'POST') {
      const arrivedAt = performance.now()
      const raw = (await readBuf()).toString('utf8')
      const body = JSON.parse(raw || '{}')
      state.chatgptCount += 1
      const n = state.chatgptCount
      state.openaiArrivals.push({ surface: `chatgpt-${n}`, at: arrivedAt })
      const model = body.model || 'auto'
      const convId = `6card-cgpt-${n}-1111-2222-3333-44445555666${n}`
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache' })
      res.write(`data: ${JSON.stringify({
        conversation_id: convId,
        message: {
          id: `msg-cgpt-${n}`,
          author: { role: 'assistant' },
          recipient: 'all',
          content: { content_type: 'text', parts: [`ChatGPT #${n} (${model}) reply: Hello! Board card #${n} received your broadcast.`] },
        },
      })}\n\n`)
      await new Promise((r) => setTimeout(r, 350))
      res.write('data: [DONE]\n\n')
      res.end()
      return
    }

    if (pathname === '/mock/chatgpt.com/robots.txt') {
      res.writeHead(200, { 'content-type': 'text/plain' })
      res.end('User-agent: *\n')
      return
    }

    // ── Gemini Mock WebView + StreamGenerate ──
    if (pathname.startsWith('/mock/gemini.google.com/_/BardChatUi/data/assistant.lamda.BardFrontendService/StreamGenerate') && req.method === 'POST') {
      state.geminiArrivals.push({ surface: 'gemini', at: performance.now() })
      await readBuf()
      const inner = JSON.stringify([
        null,
        null,
        null,
        null,
        [['rc_6card', ['Gemini 4 Neon reply: Hello! Ready and synchronized in 3-column Board mode.']]],
      ])
      const outer = JSON.stringify([['wrb.fr', null, inner]])
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' })
      res.end(`)]}'\n${Buffer.byteLength(outer, 'utf8')}\n${outer}\n`)
      return
    }

    if (pathname.startsWith('/mock/gemini.google.com/')) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(MOCK_GEMINI_HTML)
      return
    }

    // ── Dot Native API (OpenAI canonical vendor) ──
    if (pathname === '/backend-api/tbo/primary') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ selection: { messaging_room_id: DOT_ROOM_ID, name: 'Dot' } }))
      return
    }

    if (pathname === '/backend-api/celsius/ws/user') {
      const port = server.address().port
      // Simulate slight WS handshake latency so wake() / non-blocking send is exercised!
      await new Promise((r) => setTimeout(r, 400))
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ websocket_url: `ws://127.0.0.1:${port}/dot-ws` }))
      return
    }

    if (pathname === `/backend-api/messaging/rooms/${DOT_ROOM_ID}/messages` && req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ messages: state.dotMessages }))
      return
    }

    if (pathname === `/backend-api/messaging/rooms/${DOT_ROOM_ID}/messages` && req.method === 'POST') {
      const arrivedAt = performance.now()
      const body = JSON.parse((await readBuf()).toString('utf8') || '{}')
      state.openaiArrivals.push({ surface: 'dot', at: arrivedAt })
      const userId = `dot-u-${Date.now()}`
      const userMsg = {
        id: userId,
        account_user_id: 'user-6card-001',
        request_id: body.request_id,
        content: { text: body?.content?.text || BROADCAST_PROMPT },
        created_at: new Date().toISOString(),
      }
      state.dotMessages.push(userMsg)
      // Inject an ancient 8-hour-old backfilled message right after user send (like the user's real Dot bug!)
      const staleBackfill = {
        id: `dot-stale-backfill-${Date.now()}`,
        account_user_id: 'calpico-member-dot',
        author_name: 'Dot',
        content: { text: 'STALE 8-HOUR BACKFILL MUST BE IGNORED BY BOARD' },
        created_at: new Date(Date.now() - 8 * 3600_000).toISOString(),
      }
      state.dotMessages.push(staleBackfill)
      const replyMsg = {
        id: `dot-a-${Date.now()}`,
        account_user_id: 'calpico-member-dot',
        author_name: 'Dot',
        content: { text: 'Dot native reply: Hello everyone! Delivered promptly without stalling.' },
        created_at: new Date(Date.now() + 250).toISOString(),
      }
      setTimeout(() => {
        state.dotMessages.push(replyMsg)
        const frame = JSON.stringify({
          type: 'message',
          payload: {
            type: 'calpico-message-add',
            payload: { room_id: DOT_ROOM_ID, message: replyMsg },
          },
        })
        for (const ws of state.dotWsClients) {
          try { ws.send(frame) } catch {}
        }
      }, 280)
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ id: userId }))
      return
    }

    // ── Grok Bot Connect RPC (Archer + King, deliberately cross-pushing rows across watchers!) ──
    if (pathname.endsWith('/ListGrokBotAgents') && req.method === 'POST') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        agents: [
          {
            agentId: ARCHER_ID,
            name: 'Archer',
            title: 'Research Specialist',
            avatarShape: 'star',
            avatarColor: 'blue',
            kind: 'GROK_BOT_AGENT_KIND_AGENT',
            viewerIsOwner: true,
            viewerCanManage: true,
            updatedAtMs: Date.now(),
          },
          {
            agentId: KING_ID,
            name: 'King',
            title: 'Systems Specialist',
            avatarShape: 'diamond',
            avatarColor: 'purple',
            kind: 'GROK_BOT_AGENT_KIND_AGENT',
            viewerIsOwner: true,
            viewerCanManage: true,
            updatedAtMs: Date.now(),
          },
        ],
      }))
      return
    }

    if (pathname.endsWith('/ListGrokBotAgentStatuses') && req.method === 'POST') {
      const body = JSON.parse((await readBuf()).toString('utf8') || '{}')
      const ids = Array.isArray(body.agentIds) ? body.agentIds : []
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        statuses: ids.map((id) => ({ agentId: id, isRunning: false, live: { agentId: id, isRunning: false } })),
      }))
      return
    }

    if (pathname.endsWith('/ListGrokBotTranscriptEntries') && req.method === 'POST') {
      const body = JSON.parse((await readBuf()).toString('utf8') || '{}')
      const entries = state.grokEntries[body.agentId] || []
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ entries }))
      return
    }

    if (pathname.endsWith('/WatchGrokBotTranscripts') && req.method === 'POST') {
      const raw = await readBuf()
      const decoded = decodeConnectRequest(raw)
      const watchAgentId = decoded?.cursors?.[0]?.agentId || ARCHER_ID
      res.writeHead(200, { 'content-type': 'application/connect+json', 'cache-control': 'no-cache' })
      res.write(encodeConnectFrame({ connected: {} }, 0x00))
      const entry = { agentId: watchAgentId, res }
      state.grokWatchers.add(entry)
      req.on('close', () => state.grokWatchers.delete(entry))
      return
    }

    if (pathname.endsWith('/SendGrokBotUserMessage') && req.method === 'POST') {
      const arrivedAt = performance.now()
      const body = JSON.parse((await readBuf()).toString('utf8') || '{}')
      state.xaiArrivals.push({ surface: body.agentId, at: arrivedAt })
      const targetAgent = body.agentId
      const isArcher = targetAgent === ARCHER_ID
      const turnPrefix = isArcher ? 't257' : 't64'
      const userEntryId = `${turnPrefix}u`
      const replyEntryId = `${turnPrefix}s1`
      const now = Date.now()
      state.grokSeq += 1
      const userEntry = {
        seq: String(state.grokSeq),
        updatedSeq: String(state.grokSeq),
        entryId: userEntryId,
        entryKind: 'message',
        body: b64Json({
          role: 'user',
          content: body.text,
          requestId: body.messageId,
          timestampMs: now,
        }),
      }
      state.grokEntries[targetAgent] = [...(state.grokEntries[targetAgent] || []), userEntry]

      // 1. Immediately push a cross-agent King user echo onto ALL watchers (the EXACT real-world bug!)
      //    AND push a duplicate identical user echo on Archer without requestId!
      setTimeout(() => {
        state.grokSeq += 1
        const kingCrossLeak = {
          seq: String(state.grokSeq),
          updatedSeq: String(state.grokSeq),
          entryId: 't64u-cross-leak',
          entryKind: 'message',
          body: b64Json({
            role: 'user',
            content: 'Unrelated King message that MUST NOT touch Archer!',
            requestId: 'king-other-req-id',
            timestampMs: now + 10,
          }),
        }
        broadcastGrokRowsToAllWatchers(KING_ID, [kingCrossLeak])

        // Also push user's own echo back to targetAgent (without requestId, testing echo dedup!)
        broadcastGrokRowsToAllWatchers(targetAgent, [
          {
            ...userEntry,
            entryId: `${userEntryId}-echo`,
            body: b64Json({
              role: 'user',
              content: body.text,
              timestampMs: now + 15,
            }),
          },
        ])
      }, 60)

      // 2. Push King's reply onto ALL watchers (tagged KING_ID) AND Archer's real reply (tagged ARCHER_ID)
      setTimeout(() => {
        state.grokSeq += 1
        const kingReply = {
          seq: String(state.grokSeq),
          updatedSeq: String(state.grokSeq),
          entryId: 't64s999',
          entryKind: 'send-message',
          body: b64Json({
            timestampMs: now + 200,
            message: { content: 'KING_LEAK_MUST_NEVER_APPEAR_ON_ARCHER' },
          }),
        }
        broadcastGrokRowsToAllWatchers(KING_ID, [kingReply])

        state.grokSeq += 1
        const realReply = {
          seq: String(state.grokSeq),
          updatedSeq: String(state.grokSeq),
          entryId: replyEntryId,
          entryKind: 'send-message',
          body: b64Json({
            timestampMs: now + 260,
            message: {
              content: isArcher
                ? 'Archer Grok reply: Hello! Zero cross-agent leak and matched cleanly.'
                : 'King Grok reply: Hello!',
            },
          }),
        }
        state.grokEntries[targetAgent].push(realReply)
        broadcastGrokRowsToAllWatchers(targetAgent, [realReply])
      }, 320)

      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ messageId: userEntryId, dispatched: true }))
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
    ARCHER_ID,
    KING_ID,
    start: () =>
      new Promise((resolve) => {
        server.listen(0, '127.0.0.1', () => {
          const addr = server.address()
          resolve({ port: typeof addr === 'object' && addr ? addr.port : 0 })
        })
      }),
    close: () =>
      new Promise((resolve) => {
        for (const w of state.grokWatchers) {
          try { w.res.end() } catch {}
        }
        for (const ws of state.dotWsClients) {
          try { ws.close() } catch {}
        }
        wss.close(() => server.close(() => resolve()))
      }),
  }
}

async function auditBoardCardsGeometry(page, label) {
  const report = await page.evaluate(() => {
    const cards = [...document.querySelectorAll('[data-board-card]')]
    const selectCount = document.querySelectorAll('[data-board-card] select').length
    const issues = []
    const rectsOverlap = (a, b) =>
      a.width > 0 && b.width > 0 && a.height > 0 && b.height > 0 &&
      !(a.right <= b.left + 1 || b.right <= a.left + 1 || a.bottom <= b.top + 1 || b.bottom <= a.top + 1)

    const summary = cards.map((card) => {
      const key = card.getAttribute('data-board-card')
      const nameEl = card.querySelector('.chats-board-card-name')
      const actionsEl = card.querySelector('.chats-board-card-actions')
      const subrowEl = card.querySelector('.chats-board-card-subrow')
      const statusEl = card.querySelector('.chats-board-status-pill')
      const nameRect = nameEl?.getBoundingClientRect()
      const actionsRect = actionsEl?.getBoundingClientRect()
      const subrowRect = subrowEl?.getBoundingClientRect()
      const statusRect = statusEl?.getBoundingClientRect()
      const nameText = (nameEl?.textContent || '').trim()

      if (!nameRect || nameRect.width < 10) {
        issues.push(`${key}: card name "${nameText}" squished to width=${nameRect?.width ?? 0}`)
      }
      if (nameEl && nameEl.scrollWidth > nameEl.clientWidth + 2 && nameText.length <= 10) {
        issues.push(`${key}: short card name "${nameText}" truncated (${nameEl.scrollWidth} > ${nameEl.clientWidth})`)
      }
      if (nameRect && actionsRect && rectsOverlap(nameRect, actionsRect)) {
        issues.push(`${key}: name overlaps actions`)
      }
      if (nameRect && statusRect && rectsOverlap(nameRect, statusRect)) {
        issues.push(`${key}: name overlaps status pill`)
      }
      if (subrowRect && statusRect && rectsOverlap(subrowRect, statusRect)) {
        issues.push(`${key}: vendor/model subrow overlaps status pill`)
      }
      return {
        key,
        name: nameText,
        nameWidth: Math.round(nameRect?.width ?? 0),
        statusText: (statusEl?.textContent || '').trim(),
      }
    })
    return {
      cardCount: cards.length,
      selectCount,
      issues,
      summary,
      horizontalOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
    }
  })

  assert.equal(report.selectCount, 0, `[${label}] Found ${report.selectCount} <select> dropdown(s) inside Board cards!`)
  assert.equal(report.horizontalOverflow, false, `[${label}] Horizontal overflow detected!`)
  assert.deepEqual(report.issues, [], `[${label}] Board card header geometry issues: ${JSON.stringify(report.issues)} | summary=${JSON.stringify(report.summary)}`)
  return report
}

async function main() {
  await fs.mkdir(SCREENSHOT_DIR, { recursive: true })
  const mock = createSixCardMockServer()
  const { port } = await mock.start()
  const harness = new E2EChatsHarness()

  try {
    const envOverrides = {
      AEXUS_BOT_DOT_ORIGIN: `http://127.0.0.1:${port}`,
      AEXUS_BOT_DOT_TOKEN: 'mock-dot-6card-token',
      AEXUS_BOT_GROK_RPC_BASE: `http://127.0.0.1:${port}/aiserver.v1.GrokBotService`,
      AEXUS_BOT_GROKBOT_TOKEN: 'mock-grokbot-6card-token',
    }
    await harness.start({ withExt: false, withBots: false, envOverrides })
    const { app, page, assertHidden } = await harness.launchElectron({
      width: 1280,
      height: 860,
      extraEnv: envOverrides,
    })

    // Seed ChatGPT + Gemini cookies & intercept HTTPS requests offline inside hidden Electron!
    await app.evaluate(async ({ session }, { localPort }) => {
      const specs = [
        {
          partition: 'persist:chats-chatgpt',
          cookies: [{ url: 'https://chatgpt.com', name: '__Secure-next-auth.session-token', value: 'mock-cgpt-6card', secure: true }],
        },
        {
          partition: 'persist:chats-gemini',
          cookies: [
            { url: 'https://gemini.google.com', name: '__Secure-1PSID', value: 'mock-gem-6card', secure: true },
            { url: 'https://gemini.google.com', domain: '.google.com', name: 'SID', value: 'mock-g-6card', secure: true },
          ],
        },
      ]
      const mockedHosts = new Set(['chatgpt.com', 'gemini.google.com'])
      for (const spec of specs) {
        const ses = session.fromPartition(spec.partition)
        for (const c of spec.cookies) await ses.cookies.set(c)
        ses.protocol.handle('https', async (request) => {
          const parsed = new URL(request.url)
          if (!mockedHosts.has(parsed.hostname)) {
            return new Response('Blocked external network call in offline test', { status: 403 })
          }
          const target = `http://127.0.0.1:${localPort}/mock/${parsed.hostname}${parsed.pathname}${parsed.search}`
          const init = { method: request.method, headers: Object.fromEntries(request.headers.entries()) }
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
    }, { localPort: port })

    const call = async (cmd, args = {}) => {
      const r = await harness.rpc(cmd, args)
      assert.ok(r.ok, `RPC ${cmd} failed: ${r.error}`)
      return r.data
    }

    // Create the EXACT 6 cards from the user's screenshot:
    //   3 ChatGPT (`cc` GPT-6.2, `冲冲冲`, `hi` GPT-6) + 1 Gemini (`gemini!` 4 Neon / 高) + Archer (Grok Bot) + Dot (Dot Bot)
    const cgpt1 = await call('chats.create', { providerId: 'chatgpt', name: 'cc' })
    await call('chats.model-set', { characterId: cgpt1.id, model: 'GPT-6.2' })
    const cgpt2 = await call('chats.create', { providerId: 'chatgpt', name: '冲冲冲' })
    const cgpt3 = await call('chats.create', { providerId: 'chatgpt', name: 'hi' })
    await call('chats.model-set', { characterId: cgpt3.id, model: 'GPT-6' })
    const gem = await call('chats.create', { providerId: 'gemini', name: 'gemini!' })
    await call('chats.model-set', { characterId: gem.id, model: '4 Neon' })
    await call('chats.effort-set', { characterId: gem.id, effort: '高' })

    await call('bot.sync')
    const botsRes = await call('bot.list')
    const botList = Array.isArray(botsRes) ? botsRes : botsRes?.items || botsRes?.bots || []
    const archerBot = botList.find((b) => b.name === 'Archer')
    const dotBot = botList.find((b) => b.provider === 'dots' || /dot/i.test(b.name || ''))
    assert.ok(archerBot && dotBot, `Expected Archer & Dot bots, got ${JSON.stringify(botList)}`)

    // Open English + Light theme (matching user's exact screenshot!), navigate to Chats -> Board
    await call('settings.set', { language: 'en' })
    await page.waitForTimeout(200)
    await harness.openNavView(page, 'chats')
    await page.locator('.chats-view').waitFor({ state: 'visible', timeout: 10_000 })
    await page.locator('[data-chats-subpage="board"]').click()
    await page.locator('[data-board-create]').waitFor({ state: 'visible', timeout: 8_000 })
    await assertHidden()

    // Create a 3-column Board with the exact 6 targets (excluding King so we explicitly verify King never leaks into Archer!)
    await page.locator('[data-board-create]').click()
    await expect(page.locator('.chats-board-modal')).toHaveCount(0)
    await page.locator('[data-board-empty-add="true"]').click()
    const modal = page.locator('.chats-board-modal')
    await expect(modal).toBeVisible({ timeout: 5_000 })
    await modal.locator('input[type="text"], input:not([type])').first().fill('6-Card Broadcast Check')
    for (const label of ['cc', '冲冲冲', 'hi', 'gemini!', 'Archer', 'Dot']) {
      await modal.locator('.chats-board-target-row').filter({ has: page.locator('.chats-board-target-name', { hasText: new RegExp(`^${label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`) }) }).first().click()
    }
    await modal.getByRole('button', { name: /Save Changes|Create Board|保存|创建/i }).first().click()
    await expect(modal).toBeHidden({ timeout: 6_000 })

    // Switch grid explicitly to 3 columns (`3×`) to test the EXACT narrow 3-column layout from the user's screenshot!
    const cols3Btn = page.locator('.chats-board-cols-btn', { hasText: '3×' }).first()
    await cols3Btn.click()
    await expect(page.locator('.chats-board-grid')).toHaveAttribute('data-cols', '3', { timeout: 5_000 })
    await expect(page.locator('[data-board-card]')).toHaveCount(6, { timeout: 8_000 })

    // Audit idle 3-column geometry BEFORE sending
    const idleGeom = await auditBoardCardsGeometry(page, '3-col idle light')
    console.log('PASS Check 1: Zero <select> dropdowns & crisp 3-col card header geometry (idle):', JSON.stringify(idleGeom.summary))

    // Broadcast "Hello, everyone." to ALL 6 cards simultaneously!
    const composer = page.locator('.chats-board-composer-input')
    await composer.fill(BROADCAST_PROMPT)
    await composer.press('Enter')

    // Capture a mid-flight screenshot (180ms after broadcast while cards are Waiting for reply / Sending / Streaming)
    await page.waitForTimeout(220)
    await auditBoardCardsGeometry(page, '3-col mid-flight light')
    const shotMid = `${SCREENSHOT_DIR}/board-6card-01-midflight-light.png`
    await page.screenshot({ path: shotMid })
    console.log('Saved mid-flight screenshot:', shotMid)

    // Wait for ALL 6 cards to reach `is-done`!
    await expect(page.locator('[data-board-card] .chats-board-status-pill.is-done')).toHaveCount(6, { timeout: 30_000 })

    // Verify ZERO error cards and every single card has its OWN genuine reply!
    assert.equal(await page.locator('[data-board-card] .chats-board-status-pill.is-error').count(), 0, 'Expected ZERO error cards!')
    await expect(page.locator(`[data-board-card="web:${cgpt1.id}"] .chats-board-turn-reply`)).toContainText('ChatGPT #')
    await expect(page.locator(`[data-board-card="web:${cgpt2.id}"] .chats-board-turn-reply`)).toContainText('ChatGPT #')
    await expect(page.locator(`[data-board-card="web:${cgpt3.id}"] .chats-board-turn-reply`)).toContainText('ChatGPT #')
    await expect(page.locator(`[data-board-card="web:${gem.id}"] .chats-board-turn-reply`)).toContainText('Gemini 4 Neon reply')

    const archerReply = await page.locator(`[data-board-card="bot:${archerBot.id}"] .chats-board-turn-reply`).innerText()
    assert.ok(archerReply.includes('Archer Grok reply'), `Expected Archer reply, got: ${archerReply}`)
    assert.ok(!archerReply.includes('KING_LEAK'), `Cross-agent leak detected on Archer: ${archerReply}`)
    assert.ok(!archerReply.includes('Another message was sent'), `Spurious match error on Archer: ${archerReply}`)

    const dotReply = await page.locator(`[data-board-card="bot:${dotBot.id}"] .chats-board-turn-reply`).innerText()
    assert.ok(dotReply.includes('Dot native reply'), `Expected Dot reply, got: ${dotReply}`)
    assert.ok(!dotReply.includes('STALE 8-HOUR BACKFILL'), `Stale backfill contaminated Dot: ${dotReply}`)
    console.log('PASS Check 2: All 6 cards (3 ChatGPT + Gemini + Archer Grok + Dot) completed with authentic isolated replies!')

    // Verify hard OpenAI >= 500ms spacing across ALL 4 OpenAI targets (3 ChatGPT + Dot)!
    const openai = [...mock.state.openaiArrivals].sort((a, b) => a.at - b.at)
    assert.equal(openai.length, 4, `Expected 4 OpenAI dispatches (3 ChatGPT + 1 Dot), got ${JSON.stringify(openai)}`)
    const gaps = []
    for (let i = 1; i < openai.length; i += 1) {
      const gap = openai[i].at - openai[i - 1].at
      gaps.push(Number(gap.toFixed(1)))
      assert.ok(gap >= 500.0, `OpenAI rate-limit violation (${openai[i - 1].surface} -> ${openai[i].surface}): ${gap.toFixed(2)}ms < 500ms`)
    }
    console.log(`PASS Check 3: OpenAI 4-way (3 ChatGPT + Dot) spacing strictly >= 500ms: ${JSON.stringify(gaps)}ms (${openai.map((x) => x.surface).join(' -> ')})`)

    // Audit completed Light mode & capture screenshot
    await auditBoardCardsGeometry(page, '3-col done light')
    const shotDoneLight = `${SCREENSHOT_DIR}/board-6card-02-done-light.png`
    await page.screenshot({ path: shotDoneLight })
    console.log('Saved done light screenshot:', shotDoneLight)

    // Switch to Dark theme + zh-CN, audit & capture screenshot!
    await call('settings.set', { language: 'zh-CN' })
    const themeToggle = page.locator('[data-chats-theme-toggle], button[aria-label*="深色"], button[aria-label*="Dark"]').first()
    if (await themeToggle.count()) {
      await themeToggle.click()
    } else {
      await page.evaluate(() => document.querySelector('.chats-view')?.setAttribute('data-theme', 'dark'))
    }
    await page.waitForTimeout(300)
    await auditBoardCardsGeometry(page, '3-col done dark')
    const shotDoneDark = `${SCREENSHOT_DIR}/board-6card-03-done-dark-zh.png`
    await page.screenshot({ path: shotDoneDark })
    console.log('Saved done dark screenshot:', shotDoneDark)

    await assertHidden()
    console.log('\nALL CHECKS PASSED in test/board-concurrent-6card-ui-test.mjs')
  } finally {
    await harness.teardown().catch(() => {})
    await mock.close().catch(() => {})
  }
}

main().catch((err) => {
  console.error('FAILED test/board-concurrent-6card-ui-test.mjs:', err)
  process.exit(1)
})
