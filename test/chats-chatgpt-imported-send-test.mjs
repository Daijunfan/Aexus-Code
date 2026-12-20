/**
 * Real-Electron & Native Protocol Regression Test for Imported ChatGPT Sessions:
 * 1. ElectronNativeWebHost.executeInView immediately aborts with VIEW_NAVIGATED instead of hanging forever
 *    when a WebContentsView navigates mid-script (the exact root cause of imported ChatGPT forever-hang).
 * 2. ChatGptNativeDriver.sendPrompt recovers automatically on VIEW_NAVIGATED during `prepared`,
 *    handles `event: delta_encoding` / `data: "v1"` without crashing, resets stale `lastPath` across
 *    multi-message `gpt-6-2-thinking` turns (user -> thoughts -> status patch -> assistant text),
 *    matches raw imported model slug `gpt-6-2-thinking` against UI label `GPT-6.2 Thinking`,
 *    never clicks GenUI `<button type="submit">` or matches `<button aria-label="Stop">` inside old turns,
 *    falls back cleanly on empty HTTP 200 direct stream, isolates `getConnectors` DOM probe to `chatgpt:pool`,
 *    seeds `lastNodeByConversation` on `readConversation`, and infers `remoteConversationId` on `store.create`.
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { build as esbuild } from 'esbuild'

const require = createRequire(import.meta.url)
const electronPath = require('electron')
const root = path.resolve(import.meta.dirname, '..')

const tempDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ac-cgpt-imp-')))
const runnerTs = path.join(tempDir, 'run-imported-chatgpt-test.ts')
const runnerCjs = path.join(tempDir, 'run-imported-chatgpt-test.cjs')

const srv = http.createServer((req, res) => {
  const url = new URL(req.url || '/', 'http://127.0.0.1')
  if (url.pathname === '/nav-a') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end('<!doctype html><html><body><script>setTimeout(() => { location.href = "/nav-b"; }, 250)</script>nav-a</body></html>')
    return
  }
  if (url.pathname === '/nav-b') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end('<!doctype html><html><body>nav-b</body></html>')
    return
  }
  if (url.pathname === '/hang-sse') {
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
    res.write(': keepalive\n\n')
    return
  }
  if (url.pathname === '/c/6b1432c8-e0f8-83e8-8ac6-0d5d2e1450e0') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end(`<!doctype html>
<html>
<head><meta charset="utf-8"><title>Mac玩大型游戏方法</title></head>
<body>
  <header>
    <button data-testid="model-switcher-dropdown-button" aria-label="Model selector">ChatGPT 6.2 Thinking</button>
  </header>
  <main>
    <section data-turn="user"><div data-message-author-role="user">mac想玩大型游戏怎么办？比如荒野大镖客</div></section>
    <section data-turn="assistant">
      <div data-message-author-role="assistant">
        <div class="markdown">可以！先看你的 Mac 是什么配置。</div>
        <form onsubmit="window.__genUiFormClicked = (window.__genUiFormClicked || 0) + 1; return false;">
          <button type="submit">提交配置，帮我制定方案</button>
          <button type="button" aria-label="Stop preview">Stop</button>
        </form>
        <div class="shimmer-old" data-testid="image-gen-old"></div>
      </div>
    </section>
  </main>
  <form id="composer-form">
    <div id="prompt-textarea" class="ProseMirror" role="textbox" contenteditable="true" style="width:400px;height:48px;border:1px solid #ccc"><p><br></p></div>
    <button id="composer-submit-button" data-testid="send-button" type="submit" aria-label="Send prompt" style="width:64px;height:32px">Send</button>
    <button id="composer-stop-button" data-testid="stop-button" type="button" aria-label="Stop generating" style="display:none;width:64px;height:32px">Stop</button>
  </form>
  <script>
    window.__switcherClicks = 0;
    document.querySelector('[data-testid="model-switcher-dropdown-button"]').addEventListener('click', () => { window.__switcherClicks++; });
    const form = document.getElementById('composer-form');
    const editor = document.getElementById('prompt-textarea');
    const sendBtn = document.getElementById('composer-submit-button');
    const stopBtn = document.getElementById('composer-stop-button');
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const text = (editor.innerText || '').trim();
      if (!text) return;
      editor.innerHTML = '<p><br></p>';
      sendBtn.style.display = 'none';
      stopBtn.style.display = 'inline-block';
      const uSec = document.createElement('section');
      uSec.setAttribute('data-turn', 'user');
      uSec.innerHTML = '<div data-message-author-role="user"></div>';
      uSec.firstChild.textContent = text;
      document.querySelector('main').appendChild(uSec);
      const aSec = document.createElement('section');
      aSec.setAttribute('data-turn', 'assistant');
      aSec.innerHTML = '<div data-message-author-role="assistant"><div class="markdown"></div></div>';
      document.querySelector('main').appendChild(aSec);
      const resp = await fetch('/backend-api/f/conversation', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ prompt: text }),
      });
      const reader = resp.body.getReader();
      const dec = new TextDecoder();
      while (true) {
        const { done } = await reader.read();
        if (done) break;
      }
      aSec.querySelector('.markdown').textContent = '在的！我是实机 Chromium 里的回复。';
      stopBtn.style.display = 'none';
      sendBtn.style.display = 'inline-block';
    });
  </script>
</body>
</html>`)
    return
  }
  if (url.pathname === '/backend-api/f/conversation' && req.method === 'POST') {
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache' })
    const frames = [
      'event: delta_encoding\ndata: "v1"\n\n',
      'event: delta\ndata: ' + JSON.stringify({ p: '', o: 'add', v: { conversation_id: '6b1432c8-e0f8-83e8-8ac6-0d5d2e1450e0', message: { id: 'u-live', author: { role: 'user' }, recipient: 'all', content: { content_type: 'text', parts: ['还在吗'] } } } }) + '\n\n',
      'event: delta\ndata: ' + JSON.stringify({ o: 'patch', v: [{ p: '/message/status', o: 'replace', v: 'finished_successfully' }] }) + '\n\n',
      'event: delta\ndata: ' + JSON.stringify({ v: { message: { id: 't-live', author: { role: 'assistant' }, recipient: 'all', content: { content_type: 'thoughts', thoughts: [{ summary: 'Live check', content: 'Thinking in real WebContentsView.' }] } } } }) + '\n\n',
      'event: delta\ndata: ' + JSON.stringify({ o: 'patch', v: [{ p: '/message/status', o: 'replace', v: 'finished_successfully' }] }) + '\n\n',
      'event: delta\ndata: ' + JSON.stringify({ v: { message: { id: 'a-live', author: { role: 'assistant' }, recipient: 'all', content: { content_type: 'text', parts: [''] } } } }) + '\n\n',
      'event: delta\ndata: ' + JSON.stringify({ p: '/message/content/parts/0', o: 'append', v: '在的！' }) + '\n\n',
      'event: delta\ndata: ' + JSON.stringify({ p: '/message/content/parts/0', o: 'append', v: '我是实机 Chromium 里的回复。' }) + '\n\n',
      'data: [DONE]\n\n',
    ]
    let i = 0
    const iv = setInterval(() => {
      if (i >= frames.length) {
        clearInterval(iv)
        res.end()
        return
      }
      res.write(frames[i++])
    }, 20)
    return
  }
  res.writeHead(404)
  res.end('not found')
})

await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve))
const port = srv.address().port
const baseUrl = `http://127.0.0.1:${port}`

try {
  fs.writeFileSync(
    runnerTs,
    `
import assert from 'node:assert/strict'
import path from 'node:path'
import { app, BrowserWindow } from 'electron'
import { ElectronNativeWebHost } from ${JSON.stringify(path.join(root, 'src/main/bot-bridge/electron-host.ts'))}
import { ChatGptNativeDriver } from ${JSON.stringify(path.join(root, 'src/main/chats/native/chatgpt-driver.ts'))}
import { ChatCharacterStore } from ${JSON.stringify(path.join(root, 'src/main/chats/store.ts'))}
import type { NativeNetworkTapEvent, NativeWebHost } from ${JSON.stringify(path.join(root, 'src/main/bot-bridge/native-host.ts'))}

const BASE_URL = process.env.TEST_BASE_URL!
const TEMP_DIR = process.env.TEST_TEMP_DIR!

async function main() {
  const win = new BrowserWindow({ show: false, width: 960, height: 700 })
  const host = new ElectronNativeWebHost({
    getMainWindow: () => win,
    isHiddenMode: () => true,
  })

  try {
    // 1. Real Electron: executeInView MUST reject immediately with VIEW_NAVIGATED (not hang forever!)
    await host.ensureView('nav-test', 'claude_code', BASE_URL + '/nav-a')
    const startedAt = Date.now()
    let navErr: (Error & { code?: string }) | null = null
    try {
      await host.executeInView('nav-test', '(async () => { await new Promise(r => setTimeout(r, 10000)); return "never"; })()')
    } catch (err) {
      navErr = err as Error & { code?: string }
    }
    const elapsed = Date.now() - startedAt
    assert.ok(navErr, 'executeInView must reject when page navigates mid-script')
    assert.equal(navErr.code, 'VIEW_NAVIGATED', 'Expected VIEW_NAVIGATED code, got: ' + navErr.message)
    assert.ok(elapsed < 4000, 'VIEW_NAVIGATED must fail fast (<4s), took ' + elapsed + 'ms')
    console.log('PASS electron-executeInView-aborts-on-did-navigate (' + elapsed + 'ms)')

    // 2. Real Electron: streamFetchInSession aborts cleanly without hanging on open SSE
    const ac = new AbortController()
    setTimeout(() => ac.abort(), 350)
    const tStream = Date.now()
    try {
      await host.streamFetchInSession('claude_code', BASE_URL + '/hang-sse', { timeoutMs: 2000 }, () => {}, ac.signal)
    } catch {
      // Expected abort error or clean finish
    }
    assert.ok(Date.now() - tStream < 3000, 'streamFetchInSession must unblock quickly on abort')
    console.log('PASS electron-streamFetchInSession-unblocks-on-abort')

    // 3. ChatCharacterStore.create infers remoteConversationId from imported ChatGPT URL
    const store = new ChatCharacterStore(path.join(TEMP_DIR, 'chats-web'))
    const importedChar = await store.create({
      name: 'Mac玩大型游戏方法',
      providerId: 'chatgpt',
      model: 'gpt-6-2-thinking',
      sessionUrl: 'https://chatgpt.com/c/6b1432c8-e0f8-83e8-8ac6-0d5d2e1450e0',
    })
    assert.equal(importedChar.remoteConversationId, '6b1432c8-e0f8-83e8-8ac6-0d5d2e1450e0')
    console.log('PASS store-create-infers-remoteConversationId')

    // 4. ChatGptNativeDriver: imported GenUI conversation + VIEW_NAVIGATED recovery + delta_encoding: "v1" + stale lastPath
    const driver = new ChatGptNativeDriver()
    const ensuredKeys: string[] = []
    let prepCalls = 0
    let tapHandler: ((ev: NativeNetworkTapEvent) => void) | null = null
    let installedTapCount = 0
    let usedSendScript = ''
    let usedPollScript = ''
    let parentMsgInDirectPayload = ''

    const fakeHost: NativeWebHost = {
      isAvailable: () => true,
      getPartitionName: () => 'persist:chats-chatgpt',
      ensureView: async (key, providerId, url) => {
        ensuredKeys.push(key)
        return { key, providerId, url: url || 'https://chatgpt.com/', partition: 'persist:chats-chatgpt', attached: false, createdAt: new Date().toISOString() }
      },
      destroyView: async () => {},
      executeInView: async (_key, script) => {
        if (script.includes('wantModelCandidates')) {
          prepCalls += 1
          if (prepCalls === 1) {
            throw Object.assign(new Error('Native view navigated during script execution'), { code: 'VIEW_NAVIGATED' })
          }
          // Verify slug normalization & turn-scoped selectors exist in prepared script
          assert.ok(script.includes('isInsideTurn'), 'prepared script must scope stop button outside turns')
          assert.ok(script.includes('normModel'), 'prepared script must normalize raw model slugs')
          return {
            ok: true,
            url: 'https://chatgpt.com/c/6b1432c8-e0f8-83e8-8ac6-0d5d2e1450e0',
            beforeCount: 1,
            beforeLastText: '提交配置，帮我制定方案',
            beforeUserCount: 1,
            beforeArticleCount: 2,
            hasOpenMenu: false,
          } as any
        }
        if (script.includes('ensurePromptInComposer')) {
          usedSendScript = script
          assert.ok(script.includes('!isInsideTurn(b)'), 'send script must never click GenUI buttons inside conversation turns')
          // Simulate ChatGPT modern delta_encoding: "v1" multi-message thinking SSE stream:
          // Includes primitive \`data: "v1"\` (previously crashed with TypeError!), user echo,
          // thoughts + /message/status patch (stale lastPath), then final assistant text WITHOUT explicit \`p\`!
          setTimeout(() => {
            const sse = [
              'event: delta_encoding',
              'data: "v1"',
              '',
              'event: delta',
              'data: ' + JSON.stringify({
                p: '',
                o: 'add',
                v: {
                  conversation_id: '6b1432c8-e0f8-83e8-8ac6-0d5d2e1450e0',
                  message: { id: 'u2', author: { role: 'user' }, recipient: 'all', content: { content_type: 'text', parts: ['还在吗'] } },
                },
              }),
              '',
              'event: delta',
              'data: ' + JSON.stringify({
                o: 'patch',
                v: [{ p: '/message/status', o: 'replace', v: 'finished_successfully' }],
              }),
              '',
              'event: delta',
              'data: ' + JSON.stringify({
                v: {
                  message: { id: 't2', author: { role: 'assistant' }, recipient: 'all', content: { content_type: 'thoughts', thoughts: [{ summary: 'Checking', content: 'User asked if I am still here.' }] } },
                },
              }),
              '',
              'event: delta',
              'data: ' + JSON.stringify({
                o: 'patch',
                v: [{ p: '/message/status', o: 'replace', v: 'finished_successfully' }],
              }),
              '',
              'event: delta',
              'data: ' + JSON.stringify({
                v: {
                  message: { id: 'a2', author: { role: 'assistant' }, recipient: 'all', content: { content_type: 'text', parts: [''] } },
                },
              }),
              '',
              'event: delta',
              'data: ' + JSON.stringify({ p: '/message/content/parts/0', o: 'append', v: '在的！' }),
              '',
              'event: delta',
              'data: ' + JSON.stringify({ p: '/message/content/parts/0', o: 'append', v: '你的 Mac 是 M 系列还是 Intel？' }),
              '',
              'data: [DONE]',
              '',
            ].join('\\n')
            tapHandler?.({
              key: 'chatgpt:cc_imp',
              providerId: 'chatgpt',
              kind: 'response',
              requestId: 'ft_1',
              url: 'https://chatgpt.com/backend-api/f/conversation',
              method: 'POST',
              status: 200,
              timestamp: Date.now(),
            })
            tapHandler?.({
              key: 'chatgpt:cc_imp',
              providerId: 'chatgpt',
              kind: 'chunk',
              requestId: 'ft_1',
              url: 'https://chatgpt.com/backend-api/f/conversation',
              method: 'POST',
              chunk: sse,
              timestamp: Date.now(),
            })
            tapHandler?.({
              key: 'chatgpt:cc_imp',
              providerId: 'chatgpt',
              kind: 'finished',
              requestId: 'ft_1',
              url: 'https://chatgpt.com/backend-api/f/conversation',
              method: 'POST',
              timestamp: Date.now(),
            })
          }, 30)
          return { ok: true, url: 'https://chatgpt.com/c/6b1432c8-e0f8-83e8-8ac6-0d5d2e1450e0' } as any
        }
        if (script.includes('hasNewTurnContainer')) {
          usedPollScript = script
          assert.ok(script.includes('hasNewTurnContainer && scope'), 'imageGenShimmer must only inspect NEW turn containers')
          return {
            count: 2,
            articleCount: 4,
            text: '在的！你的 Mac 是 M 系列还是 Intel？',
            generating: false,
            imageGenerating: false,
            liveImages: [],
            url: 'https://chatgpt.com/c/6b1432c8-e0f8-83e8-8ac6-0d5d2e1450e0',
          } as any
        }
        return [] as any
      },
      replaceFocusedTextInView: async () => {},
      pressKeyInView: async () => {},
      fetchInSession: async (_pid, url) => {
        if (url.includes('/api/auth/session')) {
          return { ok: true, status: 200, statusText: 'OK', url, headers: {}, bodyText: JSON.stringify({ accessToken: 'tok_test', account: { id: 'acc1' } }) }
        }
        if (url.includes('/backend-api/conversation/6b1432c8-e0f8-83e8-8ac6-0d5d2e1450e0')) {
          return {
            ok: true,
            status: 200,
            statusText: 'OK',
            url,
            headers: {},
            bodyText: JSON.stringify({
              title: 'Mac玩大型游戏方法',
              current_node: 'node-genui-leaf',
              mapping: {
                'node-u1': { id: 'node-u1', parent: null, message: { id: 'u1', author: { role: 'user' }, content: { parts: ['mac想玩大型游戏怎么办？'] } } },
                'node-genui-leaf': { id: 'node-genui-leaf', parent: 'node-u1', message: { id: 'a1', author: { role: 'assistant' }, recipient: 'all', metadata: { model_slug: 'gpt-6-2-thinking' }, content: { parts: ['可以！<box><button>提交配置</button></box>'] } } },
              },
            }),
          }
        }
        return { ok: false, status: 404, statusText: 'Not Found', url, headers: {}, bodyText: '' }
      },
      fetchBinaryInSession: async () => ({ ok: false, status: 404, statusText: 'Not Found', url: '', headers: {}, data: new Uint8Array() }),
      streamFetchInSession: async (_pid, url, init) => {
        if (typeof init?.body === 'string') {
          try {
            parentMsgInDirectPayload = JSON.parse(init.body).parent_message_id || ''
          } catch {}
        }
        // Return empty HTTP 200 (like wss_url / empty body) to verify clean fallback to sendViaOfficialView!
        return { ok: true, status: 200, statusText: 'OK', url, headers: {} }
      },
      openWebSocketInView: async () => { throw new Error('unused') },
      installNetworkTap: async (_key, _filter, onEvent) => {
        installedTapCount += 1
        tapHandler = onEvent
        return () => { if (tapHandler === onEvent) tapHandler = null }
      },
      getCookies: async () => [],
      importCookies: async () => ({ imported: 0, skipped: 0, failed: 0 }),
      getAuthStatus: async (providerId) => ({ providerId, authenticated: true, state: 'ready', checkedAt: new Date().toISOString() }),
      attachView: async () => ({ key: '', providerId: 'chatgpt', url: '', bounds: { x: 0, y: 0, width: 0, height: 0 }, visible: false }),
      setBounds: async () => null,
      detachView: async () => ({ detached: true }),
      navigateView: async (key, url) => ({ key, url }),
      getActiveViewState: () => null,
      openAuthWindow: async (providerId, url) => ({ opened: false, providerId, url: url || '' }),
      dispose: () => {},
    }

    // Read imported conversation first -> must seed lastNodeByConversation!
    const history = await driver.readConversation(fakeHost, {
      url: 'https://chatgpt.com/c/6b1432c8-e0f8-83e8-8ac6-0d5d2e1450e0',
    })
    assert.equal(history.remoteConversationId, '6b1432c8-e0f8-83e8-8ac6-0d5d2e1450e0')

    // Ensure getConnectors uses 'chatgpt:pool', NOT 'chatgpt:cc_imp'
    await driver.getConnectors(fakeHost, { characterId: 'cc_imp', sessionUrl: history.url })
    assert.ok(!ensuredKeys.includes('chatgpt:cc_imp'), 'getConnectors must never touch active character view key: ' + JSON.stringify(ensuredKeys))
    console.log('PASS getConnectors-isolated-from-character-view')

    const streamedChunks: string[] = []
    const res = await driver.sendPrompt(
      fakeHost,
      {
        characterId: 'cc_imp',
        prompt: '还在吗',
        attachments: [],
        sessionUrl: history.url,
        remoteConversationId: history.remoteConversationId,
        newChat: false,
        model: 'gpt-6-2-thinking',
        tools: [],
        signal: new AbortController().signal,
      },
      {
        onStatus: () => {},
        onChunk: (delta) => { if (delta) streamedChunks.push(delta) },
      },
    )

    assert.equal(parentMsgInDirectPayload, 'node-genui-leaf', 'Direct send must reuse seeded current_node from readConversation')
    assert.equal(prepCalls, 2, 'sendViaOfficialView must retry prepared once after VIEW_NAVIGATED')
    assert.equal(installedTapCount, 2, 'Network tap must be re-installed after VIEW_NAVIGATED retry')
    assert.ok(usedSendScript.length > 0 && usedPollScript.length > 0, 'Send and poll scripts must execute cleanly')
    assert.equal(res.fullText, '在的！你的 Mac 是 M 系列还是 Intel？', 'Must parse full v1 assistant reply after data:"v1" and thinking patches')
    assert.ok((res.thinkingText || '').includes('User asked if I am still here.'), 'Must preserve thinkingText across v1 turns')
    assert.ok(streamedChunks.join('') === res.fullText, 'Streamed deltas must equal final fullText')
    console.log('PASS imported-chatgpt-v1-sse-and-nav-recovery-complete')

    // 5. REAL Chromium WebContentsView E2E: run real prepared + CDP replaceFocusedTextInView + real GenUI DOM + live fetch() SSE tap!
    const liveDriver = new ChatGptNativeDriver()
    const liveViewKey = 'chatgpt:cc_live_genui'
    const liveHost: NativeWebHost = {
      isAvailable: () => host.isAvailable(),
      getPartitionName: (pid) => host.getPartitionName(pid),
      ensureView: (k, pid) => host.ensureView(k, pid, BASE_URL + '/c/6b1432c8-e0f8-83e8-8ac6-0d5d2e1450e0'),
      destroyView: (k) => host.destroyView(k),
      executeInView: (k, s) => host.executeInView(k, s),
      replaceFocusedTextInView: (k, t, sel, o) => host.replaceFocusedTextInView(k, t, sel, o),
      pressKeyInView: (k, keyName, sel) => host.pressKeyInView(k, keyName, sel),
      clickInView: (k, sel) => host.clickInView(k, sel),
      fetchInSession: async (_pid, url) => {
        if (url.includes('/api/auth/session')) {
          return { ok: true, status: 200, statusText: 'OK', url, headers: {}, bodyText: JSON.stringify({ accessToken: 'tok_live' }) }
        }
        return { ok: false, status: 403, statusText: 'Forbidden', url, headers: {}, bodyText: '' }
      },
      fetchBinaryInSession: (pid, url, init) => host.fetchBinaryInSession(pid, url, init),
      streamFetchInSession: async (_pid, url) => ({ ok: false, status: 403, statusText: 'Forbidden', url, headers: {} }),
      openWebSocketInView: (k, u, o, cb) => host.openWebSocketInView(k, u, o, cb),
      installNetworkTap: (k, f, cb) => host.installNetworkTap(k, f, cb),
      getCookies: (pid, u) => host.getCookies(pid, u),
      importCookies: (pid, c) => host.importCookies(pid, c),
      getAuthStatus: (pid) => host.getAuthStatus(pid),
      attachView: (o) => host.attachView(o),
      setBounds: (b) => host.setBounds(b),
      detachView: (k) => host.detachView(k),
      navigateView: (k, u) => host.navigateView(k, u),
      getActiveViewState: () => host.getActiveViewState(),
      openAuthWindow: (pid, u) => host.openAuthWindow(pid, u),
      dispose: () => {},
    }
    const liveChunks: string[] = []
    const liveRes = await liveDriver.sendPrompt(
      liveHost,
      {
        characterId: 'cc_live_genui',
        prompt: '还在吗',
        attachments: [],
        sessionUrl: 'https://chatgpt.com/c/6b1432c8-e0f8-83e8-8ac6-0d5d2e1450e0',
        remoteConversationId: '6b1432c8-e0f8-83e8-8ac6-0d5d2e1450e0',
        newChat: false,
        model: 'gpt-6-2-thinking',
        tools: [],
        signal: new AbortController().signal,
      },
      {
        onStatus: () => {},
        onChunk: (delta) => { if (delta) liveChunks.push(delta) },
      },
    )
    const domAudit = await host.executeInView<{ genUiClicks: number; switcherClicks: number }>(
      liveViewKey,
      '({ genUiClicks: window.__genUiFormClicked || 0, switcherClicks: window.__switcherClicks || 0 })',
    )
    assert.equal(domAudit.genUiClicks, 0, 'Composer submit must NEVER click GenUI submit button inside an old assistant turn!')
    assert.equal(domAudit.switcherClicks, 0, 'Raw imported slug gpt-6-2-thinking must match "ChatGPT 6.2 Thinking" without opening switcher!')
    assert.equal(liveRes.fullText, '在的！我是实机 Chromium 里的回复。', 'Live WebContentsView SSE stream must deliver full assistant reply!')
    assert.ok((liveRes.thinkingText || '').includes('Thinking in real WebContentsView.'), 'Live WebContentsView must capture thinkingText!')
    assert.equal(liveChunks.join(''), liveRes.fullText, 'Live streamed chunks must match final text!')
    console.log('PASS live-chromium-webview-genui-imported-chatgpt-e2e')
  } finally {
    await host.dispose()
    if (!win.isDestroyed()) win.destroy()
  }
}

app.whenReady()
  .then(main)
  .then(() => app.exit(0))
  .catch((err) => {
    console.error(err)
    app.exit(1)
  })
`,
  )

  await esbuild({
    entryPoints: [runnerTs],
    outfile: runnerCjs,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    external: ['electron'],
  })

  await new Promise((resolve, reject) => {
    const child = spawn(electronPath, [runnerCjs], {
      stdio: 'inherit',
      env: {
        ...process.env,
        ELECTRON_RUN_AS_NODE: '',
        AEXUS_BOT_HOME: path.join(tempDir, 'home'),
        AEXUS_BOT_TEST_ALLOW_LOOPBACK_WEBVIEW: '1',
        TEST_BASE_URL: baseUrl,
        TEST_TEMP_DIR: tempDir,
      },
    })
    const killTimer = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new Error('chats-chatgpt-imported-send-test timed out after 30s'))
    }, 30_000)
    child.on('exit', (code) => {
      clearTimeout(killTimer)
      if (code === 0) resolve()
      else reject(new Error(`Electron runner exited with code ${code}`))
    })
  })
  console.log('ALL IMPORTED CHATGPT SEND CHECKS PASSED')
} finally {
  srv.close()
  fs.rmSync(tempDir, { recursive: true, force: true })
}
