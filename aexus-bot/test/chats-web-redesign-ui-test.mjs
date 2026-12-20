import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import { chromium, expect } from '@playwright/test'
import { findFreePort } from './fixtures/e2e-harness.mjs'
import { E2EChatsHarness, REPO_ROOT } from './e2e-chats/fixtures/e2e-chats-harness.mjs'

// Realistic Gemini DOM that intentionally has NO Deep Research and NO Image Gen —
// only Canvas inside its Tools drawer (creating a real "Deselect Canvas" active chip when toggled ON),
// Temp Chat directly visible, and a 2-model picker.
const geminiPageWithoutDeepResearch = `<!doctype html>
<html>
<head><meta charset="utf-8"><title>Google Gemini</title></head>
<body>
  <a aria-label="Google Account: test@example.com" href="#acct">Account</a>
  <div class="top-bar">
    <button id="temp-chat-btn" type="button" aria-label="Temporary chat" aria-pressed="false">Temp chat</button>
  </div>
  <button type="button" aria-label="Stop listening"><i class="stop-icon">mic</i></button>
  <main id="chat-history"></main>
  <form id="composer">
    <div id="active-chips"></div>
    <button type="button" data-test-id="bard-mode-menu-button" aria-label="Open mode picker: Gemini 2.5 Flash">Gemini 2.5 Flash</button>
    <button type="button" class="toolbox-drawer-button" aria-label="Tools" aria-expanded="false">Tools</button>
    <div class="ql-editor" role="textbox" contenteditable="true" style="display:block;width:420px;min-height:42px;border:1px solid #ccc"></div>
    <button type="button" class="send-button" aria-label="Send message">Send</button>
  </form>
  <div class="cdk-overlay-container" id="overlay"></div>
  <script>
    const overlay = document.getElementById('overlay')
    const activeChips = document.getElementById('active-chips')
    const modeBtn = document.querySelector('[data-test-id="bard-mode-menu-button"]')
    const toolsBtn = document.querySelector('.toolbox-drawer-button')
    const tempBtn = document.getElementById('temp-chat-btn')
    const editor = document.querySelector('.ql-editor')
    const sendBtn = document.querySelector('.send-button')
    const historyEl = document.getElementById('chat-history')

    let currentModel = 'Gemini 2.5 Flash'
    let canvasActive = false
    window.__canvasToggles = 0

    const renderChips = () => {
      activeChips.innerHTML = ''
      if (canvasActive) {
        const chip = document.createElement('button')
        chip.type = 'button'
        chip.setAttribute('aria-label', 'Deselect Canvas')
        chip.textContent = 'Canvas ×'
        chip.onclick = () => {
          canvasActive = false
          window.__canvasToggles += 1
          renderChips()
        }
        activeChips.appendChild(chip)
      }
    }

    const closeOverlay = () => {
      overlay.innerHTML = ''
      toolsBtn.setAttribute('aria-expanded', 'false')
    }
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') closeOverlay()
    })

    tempBtn.onclick = () => {
      const next = tempBtn.getAttribute('aria-pressed') !== 'true'
      tempBtn.setAttribute('aria-pressed', String(next))
    }

    modeBtn.onclick = () => {
      overlay.innerHTML = ''
      const menu = document.createElement('div')
      menu.setAttribute('role', 'menu')
      for (const m of [
        { name: 'Gemini 2.5 Flash', desc: 'Fast everyday help' },
        { name: 'Gemini 2.5 Pro', desc: 'Reasoning, math & code' },
      ]) {
        const item = document.createElement('button')
        item.type = 'button'
        item.className = 'bard-mode-list-button'
        item.setAttribute('role', 'menuitemradio')
        item.setAttribute('aria-checked', String(m.name === currentModel))
        item.innerText = m.name + '\\n' + m.desc
        item.onclick = () => {
          currentModel = m.name
          modeBtn.textContent = m.name
          modeBtn.setAttribute('aria-label', 'Open mode picker: ' + m.name)
          closeOverlay()
        }
        menu.appendChild(item)
      }
      overlay.appendChild(menu)
    }

    toolsBtn.onclick = () => {
      if (overlay.innerHTML) {
        closeOverlay()
        return
      }
      toolsBtn.setAttribute('aria-expanded', 'true')
      const drawer = document.createElement('div')
      drawer.className = 'cdk-overlay-pane'
      // Deliberately ONLY Canvas — NO Deep Research, NO Create image!
      const canvasBtn = document.createElement('button')
      canvasBtn.type = 'button'
      canvasBtn.className = 'toolbox-drawer-item-list-button'
      canvasBtn.setAttribute('aria-selected', String(canvasActive))
      canvasBtn.textContent = 'Canvas'
      canvasBtn.onclick = () => {
        canvasActive = !canvasActive
        window.__canvasToggles += 1
        renderChips()
        closeOverlay()
      }
      drawer.appendChild(canvasBtn)
      overlay.appendChild(drawer)
    }

    sendBtn.onclick = () => {
      const prompt = (editor.innerText || '').trim()
      if (!prompt) return
      // Gemini may leave a filled editor in place after the provider has already posted the user turn.
      setTimeout(() => { editor.innerText = '' }, 2800)
      const sent = document.createElement('user-query')
      sent.textContent = prompt
      historyEl.append(sent)
      const resp = document.createElement('model-response')
      const mc = document.createElement('message-content')
      const md = document.createElement('div')
      md.className = 'markdown'
      md.textContent = 'Live Gemini (' + currentModel + ', canvas=' + canvasActive + '): ' + prompt + '.'
      mc.appendChild(md)
      resp.appendChild(mc)
      historyEl.appendChild(resp)
      history.replaceState({}, '', '/app/live-session-1')
    }
  </script>
</body>
</html>`

// Realistic 2026 live-parity ChatGPT DOM:
// - Composer '+' menu lazily hydrates "Web search" ~130ms after "Add photos & files" (no aria-selected on menuitem)
// - Composer "Select ChatGPT model" button shows effort/shorthand text ("Extra High", "6.2 Extra High", "6 Extra High")
// - Model menu mixes non-model ViewToggle ("Extra High") & SliderKeyboardControl ("Power") with real menuitemradio models
// - Send button has aria-label="Send prompt" and NO data-testid (matching 2026 chatgpt.com)
// - Transcript uses 2026 [data-chatgpt-search-unit-key$=":user" / ":assistant"], nested h4.sr-only > span, and [data-response-body]
const chatgptPageWithSearchTool = `<!doctype html>
<html>
<head><title>ChatGPT</title></head>
<body>
  <button data-testid="profile-button">Profile</button>
  <main id="thread"></main>
  <form id="composer">
    <div id="chatgpt-active-chips"></div>
    <button type="button" data-testid="composer-plus-btn" aria-label="Add files and more" aria-expanded="false">+</button>
    <button type="button" id="chatgpt-model-btn" aria-label="Select ChatGPT model" aria-haspopup="menu" aria-expanded="false">Extra High</button>
    <div id="prompt-textarea" class="ProseMirror" contenteditable="true" role="textbox" style="display:block;width:400px;min-height:38px;border:1px solid #ccc"></div>
    <button type="submit" aria-label="Send prompt">Send</button>
  </form>
  <div id="radix-portal" data-radix-popper-content-wrapper=""></div>
  <script>
    const plusBtn = document.querySelector('[data-testid="composer-plus-btn"]')
    const modelBtn = document.getElementById('chatgpt-model-btn')
    const portal = document.getElementById('radix-portal')
    const input = document.getElementById('prompt-textarea')
    const sendBtn = document.querySelector('button[aria-label="Send prompt"]')
    const thread = document.getElementById('thread')
    const form = document.getElementById('composer')
    let searchActive = false
    let activeModel = 'Latest'
    let turnCounter = 0

    const triggerLabelFor = (model) => {
      if (model === 'GPT-6.2') return '6.2 Extra High'
      if (model === 'GPT-6') return '6 Extra High'
      if (model === 'GPT-5.6 Sol') return '5.6 Extra High'
      return 'Extra High'
    }

    const closeMenu = () => {
      portal.innerHTML = ''
      document.querySelectorAll('.Flyout-bP61lc').forEach((n) => n.remove())
      plusBtn.setAttribute('aria-expanded', 'false')
      modelBtn.setAttribute('aria-expanded', 'false')
    }
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') closeMenu()
    })

    const isObfuscatedPlusMode = location.pathname.startsWith('/c/chatgpt-late-hydrate')
    let plusOpenedOnce = false
    let coldPlusMissDone = !isObfuscatedPlusMode
    plusBtn.onclick = () => {
      if (!coldPlusMissDone) {
        // Simulate live 2026 cold chatgpt.com hydration race: first '+' click fires before React attaches menu
        // while a new composer button ("Start Voice") mounts inside <form> 60ms later!
        coldPlusMissDone = true
        setTimeout(() => {
          const voiceBtn = document.createElement('button')
          voiceBtn.type = 'button'
          voiceBtn.setAttribute('aria-label', 'Start Voice')
          voiceBtn.textContent = 'Start Voice'
          form.appendChild(voiceBtn)
        }, 60)
        return
      }
      if (portal.innerHTML || document.querySelector('.Flyout-bP61lc')) { closeMenu(); return }
      plusBtn.setAttribute('aria-expanded', 'true')
      const menu = document.createElement('div')
      if (isObfuscatedPlusMode) {
        // Match real 2026 chatgpt.com body-level obfuscated flyout with NO role="menu" and NO role="menuitem"
        menu.className = 'Flyout-bP61lc'
      } else {
        menu.setAttribute('role', 'menu')
      }
      // Match live chatgpt.com cold-start behavior: "Add photos & files" mounts synchronously,
      // while lazy tools ("Web search") hydrate ~130ms later on first open.
      const uploadItem = document.createElement('button')
      uploadItem.type = 'button'
      if (!isObfuscatedPlusMode) uploadItem.setAttribute('role', 'menuitem')
      uploadItem.innerText = 'Add photos & files'
      menu.appendChild(uploadItem)
      const appendSearch = () => {
        if (!menu.isConnected) return
        const searchItem = document.createElement('button')
        searchItem.type = 'button'
        if (!isObfuscatedPlusMode) searchItem.setAttribute('role', 'menuitem')
        // Deliberately omit aria-selected on the menuitem (matching live ChatGPT) to verify toggle OFF works!
        searchItem.innerText = 'Web search\\nFind real-time news and info'
        searchItem.onclick = () => {
          searchActive = !searchActive
          closeMenu()
        }
        menu.appendChild(searchItem)
      }
      if (isObfuscatedPlusMode) {
        // Match real 2026 chatgpt.com: obfuscated flyout mounted inside <form> with no ARIA menu roles
        form.appendChild(menu)
      } else {
        portal.appendChild(menu)
      }
      if (!plusOpenedOnce) {
        plusOpenedOnce = true
        setTimeout(appendSearch, 130)
      } else {
        appendSearch()
      }
    }

    modelBtn.onclick = () => {
      if (portal.innerHTML) { closeMenu(); return }
      modelBtn.setAttribute('aria-expanded', 'true')
      const menu = document.createElement('div')
      menu.setAttribute('role', 'menu')
      const viewToggle = document.createElement('div')
      viewToggle.className = 'ViewToggle-pjFOrG'
      viewToggle.setAttribute('role', 'menuitem')
      viewToggle.textContent = 'Extra High'
      menu.appendChild(viewToggle)
      const sliderRow = document.createElement('div')
      sliderRow.className = 'SliderKeyboardControl-wao2b'
      sliderRow.setAttribute('role', 'menuitem')
      sliderRow.innerHTML = '<span>Power</span><input type="range" min="0" max="3" value="3" />'
      menu.appendChild(sliderRow)
      for (const itemCfg of [
        { name: 'Latest', desc: '' },
        { name: 'GPT-6.2', desc: '' },
        { name: 'GPT-6', desc: '' },
        { name: 'GPT-5.6 Sol', desc: 'Leaving on December 23' },
      ]) {
        const opt = document.createElement('button')
        opt.type = 'button'
        opt.setAttribute('role', 'menuitemradio')
        opt.setAttribute('aria-checked', String(itemCfg.name === activeModel))
        opt.innerText = itemCfg.desc ? itemCfg.name + '\\n' + itemCfg.desc : itemCfg.name
        opt.onclick = () => {
          activeModel = itemCfg.name
          modelBtn.textContent = triggerLabelFor(activeModel)
          closeMenu()
        }
        menu.appendChild(opt)
      }
      portal.appendChild(menu)
    }

    const appendTurn = (promptText, replyText) => {
      turnCounter += 1
      const userTurn = document.createElement('div')
      userTurn.setAttribute('data-chatgpt-search-unit-key', 'turn-' + turnCounter + ':user')
      userTurn.className = 'group/user-message'
      userTurn.textContent = promptText
      thread.appendChild(userTurn)

      const assistantTurn = document.createElement('div')
      assistantTurn.setAttribute('data-chatgpt-search-unit-key', 'turn-' + turnCounter + ':assistant')
      assistantTurn.setAttribute('data-talvt-turn-state', 'complete')
      assistantTurn.innerHTML =
        '<h4 class="sr-only" data-conversation-role="assistant"><span class="sr-only">ChatGPT said:</span><span>ChatGPT</span></h4>' +
        '<div data-response-body=""><div data-markdown-copy="contents" class="markdown"></div></div>'
      assistantTurn.querySelector('[data-markdown-copy="contents"]').textContent = replyText
      thread.appendChild(assistantTurn)
    }

    if (location.pathname.startsWith('/c/chatgpt-live-1')) {
      appendTurn(
        'Quick question before scan',
        'ChatGPT reply (Latest, search=false): Quick question before scan.',
      )
    } else if (location.pathname.startsWith('/c/chatgpt-late-hydrate')) {
      // Simulate live 2026 chatgpt.com cold thread hydration: outer shell mounts with "ChatGPT said:" first,
      // and [data-response-body] hydrates ~220ms after composer paints.
      turnCounter += 1
      const userTurn = document.createElement('div')
      userTurn.setAttribute('data-chatgpt-search-unit-key', 'turn-1:user')
      userTurn.className = 'group/user-message'
      userTurn.textContent = 'Previous question'
      thread.appendChild(userTurn)
      const shell = document.createElement('div')
      shell.setAttribute('data-chatgpt-search-unit-key', 'turn-1:assistant')
      shell.setAttribute('data-talvt-turn-state', 'complete')
      shell.innerHTML = '<h4 class="sr-only" data-conversation-role="assistant"><span class="sr-only">ChatGPT said:</span><span>ChatGPT</span></h4>'
      thread.appendChild(shell)
      setTimeout(() => {
        const body = document.createElement('div')
        body.setAttribute('data-response-body', '')
        body.innerHTML = '<div data-markdown-copy="contents" class="markdown">OLD STALE STORY THAT MUST NOT BE RETURNED AS NEW REPLY.</div>'
        shell.appendChild(body)
      }, 220)
    }

    const handleSend = (ev) => {
      if (ev) ev.preventDefault()
      const prompt = (input.innerText || '').trim()
      if (!prompt) return
      input.innerText = ''
      appendTurn(prompt, 'ChatGPT reply (' + activeModel + ', search=' + searchActive + '): ' + prompt + '.')
      history.replaceState({}, '', '/c/chatgpt-live-1')
    }
    form.addEventListener('submit', handleSend)
    sendBtn.onclick = handleSend
  </script>
</body>
</html>`

// Realistic Gemini 4 zh-CN DOM matching live gemini.google.com/app:
// - Trigger aria-label: "打开模式选择器，当前模式为“Neon”", text: "Neon"
// - Inverted model menu lines: "日常帮助\n4 Hydrogen", "更深入的分析\n4 Neon", "代码和复杂工作\n4 Carbon", plus "自动\n根据需求调整回答"
// - Unified "上传和工具" button with top-level "在 Google 上搜索", "制作图片", and "更多工具" submenu containing "Canvas" & "Deep Research"!
const gemini4ZhLiveParityPage = `<!doctype html>
<html>
<head><meta charset="utf-8"><title>Google Gemini</title></head>
<body>
  <a aria-label="Google 账号: test@example.com" href="#acct">账号</a>
  <button id="temp-chat-btn" type="button" aria-label="开启临时对话">临时</button>
  <form id="composer">
    <div id="active-chips"></div>
    <button type="button" aria-label="上传和工具" aria-haspopup="menu" aria-expanded="false">+</button>
    <button type="button" data-test-id="bard-mode-menu-button" aria-label="打开模式选择器，当前模式为“Neon”">Neon</button>
    <div class="ql-editor" role="textbox" contenteditable="true" style="display:block;width:420px;min-height:42px;border:1px solid #ccc"></div>
    <button type="button" class="send-button" aria-label="发送消息">发送</button>
  </form>
  <div class="cdk-overlay-container" id="overlay"></div>
  <script>
    const overlay = document.getElementById('overlay')
    const activeChips = document.getElementById('active-chips')
    const modeBtn = document.querySelector('[data-test-id="bard-mode-menu-button"]')
    const toolsBtn = document.querySelector('button[aria-label="上传和工具"]')
    let currentShort = 'Neon'
    let deepResearchActive = false

    const renderChips = () => {
      activeChips.innerHTML = ''
      if (deepResearchActive) {
        const chip = document.createElement('button')
        chip.type = 'button'
        chip.setAttribute('aria-label', '取消选择 Deep Research')
        chip.textContent = 'Deep Research ×'
        chip.onclick = () => { deepResearchActive = false; renderChips() }
        activeChips.appendChild(chip)
      }
    }

    const closeOverlay = () => {
      overlay.innerHTML = ''
      toolsBtn.setAttribute('aria-expanded', 'false')
    }
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeOverlay() })

    modeBtn.onclick = () => {
      overlay.innerHTML = ''
      const menu = document.createElement('div')
      menu.setAttribute('role', 'menu')
      for (const m of [
        { short: '自动', line0: '自动', line1: '根据需求调整回答' },
        { short: 'Hydrogen', line0: '日常帮助', line1: '4 Hydrogen' },
        { short: 'Neon', line0: '更深入的分析', line1: '4 Neon' },
        { short: 'Carbon', line0: '代码和复杂工作', line1: '4 Carbon' },
      ]) {
        const item = document.createElement('button')
        item.type = 'button'
        item.className = 'bard-mode-list-button'
        item.setAttribute('role', 'menuitemradio')
        item.innerHTML = '<div style="display:flex;flex-direction:column"><span>' + m.line0 + '</span><span>' + m.line1 + '</span></div>' +
          (m.short === currentShort ? '<mat-icon fonticon="check_circle">check_circle</mat-icon>' : '')
        item.onclick = () => {
          currentShort = m.short
          modeBtn.textContent = m.short
          modeBtn.setAttribute('aria-label', '打开模式选择器，当前模式为“' + m.short + '”')
          closeOverlay()
        }
        menu.appendChild(item)
      }
      overlay.appendChild(menu)
    }

    toolsBtn.onclick = () => {
      if (overlay.innerHTML) { closeOverlay(); return }
      toolsBtn.setAttribute('aria-expanded', 'true')
      const pane = document.createElement('div')
      pane.className = 'cdk-overlay-pane'
      const menu = document.createElement('div')
      menu.setAttribute('role', 'menu')
      const addItem = (icon, label, onClick) => {
        const btn = document.createElement('button')
        btn.type = 'button'
        btn.setAttribute('role', 'menuitem')
        btn.innerHTML = '<mat-icon>' + icon + '</mat-icon><span>' + label + '</span>'
        btn.onclick = onClick
        menu.appendChild(btn)
      }
      addItem('public', '在 Google 上搜索', () => closeOverlay())
      addItem('image', '制作图片', () => closeOverlay())
      addItem('upload', '上传文件', () => closeOverlay())
      addItem('widgets', '更多工具', () => {
        const sub = document.createElement('div')
        sub.setAttribute('role', 'menu')
        const addSub = (icon, label, onClick) => {
          const b = document.createElement('button')
          b.type = 'button'
          b.setAttribute('role', 'menuitem')
          b.innerHTML = '<mat-icon>' + icon + '</mat-icon><span>' + label + '</span>'
          b.onclick = onClick
          sub.appendChild(b)
        }
        addSub('draw', 'Canvas', () => closeOverlay())
        addSub('biotech', 'Deep Research', () => {
          deepResearchActive = !deepResearchActive
          renderChips()
          closeOverlay()
        })
        pane.appendChild(sub)
      })
      pane.appendChild(menu)
      overlay.appendChild(pane)
    }
  </script>
</body>
</html>`

const screenshotDir = process.env.AEXUS_CHATS_SCREENSHOT_DIR || ''
const h = new E2EChatsHarness()
let chrome

try {
  if (screenshotDir) await fs.mkdir(screenshotDir, { recursive: true })
  await h.start({
    withExt: false,
    web: true,
    envOverrides: { AEXUS_BOT_CHATS_CHROME_USER_DATA_DIR: h.makeTempDir() },
  })
  const call = async (cmd, args = {}) => {
    const reply = await h.rpc(cmd, args)
    assert.ok(reply.ok, `${cmd}: ${reply.error}`)
    return reply.data
  }
  await call('settings.set', { language: 'en' })
  const gemini = await call('chats.create', { providerId: 'gemini', name: 'Gemini' })
  const geminiB = await call('chats.create', { providerId: 'gemini', name: 'Gemini B' })
  const chatgpt = await call('chats.create', { providerId: 'chatgpt', name: 'ChatGPT' })

  // Launch real shipped MV3 Chrome extension against deterministic local Gemini & ChatGPT pages
  const extension = h.makeTempDir()
  await fs.cp(path.join(REPO_ROOT, 'resources/chrome-extension'), extension, { recursive: true })
  const backgroundPath = path.join(extension, 'background.js')
  const bgSource = await fs.readFile(backgroundPath, 'utf8')
  await fs.writeFile(
    backgroundPath,
    bgSource.replace('const DEFAULT_WS_PORT = 19528;', `const DEFAULT_WS_PORT = ${await findFreePort()};`),
  )
  chrome = await chromium.launchPersistentContext(h.makeTempDir(), {
    channel: 'chromium',
    headless: true,
    args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`],
  })
  await chrome.route('https://**/*', (route) => {
    const parsed = new URL(route.request().url())
    const host = parsed.hostname
    const body =
      host === 'gemini.google.com'
        ? parsed.pathname.includes('gemini4-zh')
          ? gemini4ZhLiveParityPage
          : geminiPageWithoutDeepResearch
        : host === 'chatgpt.com'
          ? chatgptPageWithSearchTool
          : '<!doctype html><p>Other site</p>'
    return route.fulfill({ contentType: 'text/html; charset=utf-8', body })
  })
  const worker = chrome.serviceWorkers()[0] ?? (await chrome.waitForEvent('serviceworker', { timeout: 15_000 }))
  await worker.evaluate(async (port) => {
    await chrome.storage.local.set({ wsPort: port })
  }, h.extPort)
  await expect.poll(async () => (await call('chats.status')).extensionConnected, { timeout: 20_000 }).toBe(true)

  const { page } = await h.launchWeb()
  await page.setViewportSize({ width: 1360, height: 860 })

  // Track chats.models RPC invocations to prove zero duplicate/cascading fetches!
  let modelsRpcCount = 0
  page.on('request', (req) => {
    if (req.url().endsWith('/api/rpc') && req.method() === 'POST') {
      try {
        const body = req.postDataJSON()
        if (body?.cmd === 'chats.models') modelsRpcCount += 1
      } catch {}
    }
  })

  // Seed poisoned legacy v1 localStorage cache with fake deep_research to prove v2 purges it cleanly!
  await page.evaluate(() => {
    localStorage.setItem(
      'aexus.web-ai-provider-options-v1',
      JSON.stringify({
        gemini: {
          models: [],
          currentModel: '',
          tools: [{ id: 'deep_research', name: 'Deep Research', icon: 'search', active: false }],
          updatedAt: Date.now(),
        },
      }),
    )
  })
  await page.reload({ waitUntil: 'domcontentloaded' })
  await h.openNavView(page, 'chats')
  await page.locator(`[data-character-id="${gemini.id}"] .chats-character-open`).click()

  // 1. Opening a new conversation never scans native menus before the first send.
  await expect(page.locator('[data-chats-empty-hero]')).toBeVisible()
  await expect(page.locator('.chats-sidebar-footer')).toContainText('Chrome connected')
  assert.equal(modelsRpcCount, 0, 'Opening a conversation must not queue live menu inspection')
  await page.getByRole('button', { name: 'Choose model' }).click()
  await expect(page.locator('#chats-focus-options .chats-model-list')).toBeVisible({ timeout: 12_000 })
  assert.equal(modelsRpcCount, 1)
  await page.keyboard.press('Escape')
  await expect(page.locator('.chats-view [data-tool-id="deep_research"]')).toHaveCount(1)
  await expect(page.locator('.chats-view [data-tool-id="image"]')).toHaveCount(0)
  await expect(page.locator('.chats-sidebar')).not.toContainText('4 capabilities')
  await expect(page.locator('.chats-sidebar-footer')).not.toContainText('0/2 ready')
  await expect(page.locator('.chats-sidebar-footer')).toContainText('Chrome connected')
  assert.equal(await page.evaluate(() => localStorage.getItem('aexus.web-ai-provider-options-v1')), null, 'Legacy v1 cache must be purged')

  if (screenshotDir) {
    await page.screenshot({ path: path.join(screenshotDir, '01-light-empty-truthful.png') })
  }

  // 2. Check toolbar & composer geometry (no right-edge clipping!)
  const assertNoClipping = async (label, { checkToolbarButtons = true } = {}) => {
    const metrics = await page.evaluate(() => {
      const toolbar = document.querySelector('.chats-stage-toolbar')?.getBoundingClientRect()
      const newChat = document.querySelector('.chats-new-chat-pill')?.getBoundingClientRect()
      const moreBtn = document.querySelector('.chats-stage-toolbar [aria-label="More chat actions"]')?.getBoundingClientRect()
      const sendBtn = document.querySelector('.chats-send-controls .chats-new-btn')?.getBoundingClientRect()
      return {
        overflowX: document.documentElement.scrollWidth > window.innerWidth + 1,
        viewportW: window.innerWidth,
        toolbarRight: toolbar?.right ?? 0,
        newChatRight: newChat?.right ?? 0,
        moreRight: moreBtn?.right ?? 0,
        sendRight: sendBtn?.right ?? 0,
      }
    })
    assert.equal(metrics.overflowX, false, `${label}: horizontal overflow detected`)
    if (checkToolbarButtons) {
      assert.ok(metrics.newChatRight <= metrics.toolbarRight + 1, `${label}: New Chat button clipped toolbar right edge`)
      assert.ok(metrics.moreRight <= metrics.toolbarRight + 1, `${label}: More button clipped toolbar right edge`)
    }
    assert.ok(metrics.sendRight <= metrics.viewportW + 1, `${label}: Send button clipped viewport right edge`)
  }
  await assertNoClipping('1360x860 light')

  // 3. Open Choose model -> real MV3 extension probed live Gemini DOM & Tools menu!
  await page.getByRole('button', { name: 'Choose model' }).click()
  const modelList = page.locator('#chats-focus-options .chats-model-list')
  await expect(modelList).toBeVisible({ timeout: 12_000 })
  await expect(modelList.locator('[data-model-id="Gemini 2.5 Pro"]')).toHaveCount(1)
  await expect(page.locator('#chats-focus-options')).not.toContainText('@ Native @ Apps')
  // Verify NO 4-point sparkle star icon is used for AI / Model
  const sparkleCount = await page.locator('.chats-view .lucide-sparkles').count()
  assert.equal(sparkleCount, 0, 'Must never render 4-point Sparkles icon for AI')
  const countBeforeSync = modelsRpcCount

  // Click Sync -> must call chats.models ONCE more (never double-fired!)
  const syncBtn = page.locator('#chats-focus-options .chats-cap-refresh-btn')
  const syncResponse = page.waitForResponse((res) => {
    if (!res.url().endsWith('/api/rpc')) return false
    try {
      return res.request().postDataJSON()?.cmd === 'chats.models'
    } catch {
      return false
    }
  })
  await syncBtn.click()
  await syncResponse
  await expect(syncBtn).toHaveText(/Sync/, { timeout: 10_000 })
  await expect(syncBtn).toBeEnabled({ timeout: 10_000 })
  await page.waitForTimeout(200)
  assert.equal(modelsRpcCount, countBeforeSync + 1, 'Clicking Sync must call chats.models exactly once without re-triggering')

  // Real verified capabilities + built-in Deep Research live cleanly on the inline toolbar (never duplicated in Model picker!).
  await expect(page.locator('#chats-focus-options')).not.toContainText('Thinking Effort')
  await expect(page.locator('#chats-focus-options')).not.toContainText('Available on this page')
  await expect(page.locator('.chats-cap-inline-strip [data-tool-id="canvas"]')).toBeVisible()
  await expect(page.locator('.chats-cap-inline-strip [data-tool-id="temp_chat"]')).toBeVisible()
  await expect(page.locator('.chats-view [data-tool-id="deep_research"]')).toHaveCount(1)
  await expect(page.locator('.chats-view [data-tool-id="image"]')).toHaveCount(0)

  if (screenshotDir) {
    await page.screenshot({ path: path.join(screenshotDir, '02-light-model-popover.png') })
  }

  // 4. Switch model & toggle Canvas ON -> then OFF via "Deselect Canvas" chip -> then ON again!
  //    AND verify zero cascading chats.models calls during model switch & tool toggles!
  await modelList.locator('[data-model-id="Gemini 2.5 Pro"]').click()
  await expect(page.locator('.chats-model-pill')).toContainText('Gemini 2.5 Pro', { timeout: 10_000 })
  await expect(modelList.locator('[data-model-id="Gemini 2.5 Pro"]')).toHaveAttribute('aria-checked', 'true')
  await page.getByRole('button', { name: 'Choose model' }).click()

  const canvasRow = page.locator('.chats-cap-inline-strip [data-tool-id="canvas"]')
  await canvasRow.click()
  await expect(canvasRow).toHaveAttribute('aria-pressed', 'true', { timeout: 10_000 })

  // Regression test for Bug #2: turning OFF an inMenu tool via its "Deselect Canvas" chip MUST clear active state!
  await canvasRow.click()
  await expect(canvasRow).toHaveAttribute('aria-pressed', 'false', { timeout: 10_000 })
  assert.deepEqual((await call('chats.get', { id: gemini.id })).tools, [], 'Canvas OFF must clear character.tools')

  // Turn Canvas back ON for the live message send
  await canvasRow.click()
  await expect(canvasRow).toHaveAttribute('aria-pressed', 'true', { timeout: 10_000 })
  await page.waitForTimeout(200)
  assert.equal(modelsRpcCount, countBeforeSync + 1, 'Switching model & toggling tools must NOT re-trigger chats.models')

  // Each conversation owns its observed tool catalog. The active selections come from Core.
  const cachedTools = await page.evaluate(id => JSON.parse(localStorage.getItem('aexus.web-ai-session-options-v1'))[id]?.tools, gemini.id)
  assert.ok(cachedTools?.some(t => t.id === 'canvas'))
  assert.equal(cachedTools.some(t => t.active), false)
  await page.locator(`[data-character-id="${geminiB.id}"] .chats-character-open`).click()
  await expect(page.locator('.chats-cap-inline-strip [data-tool-id="canvas"]')).toHaveAttribute('aria-pressed', 'false')
  const gemBState = await call('chats.get', { id: geminiB.id })
  assert.deepEqual(gemBState.tools, [], 'Gemini B must never inherit Gemini A active Canvas')
  await page.locator(`[data-character-id="${gemini.id}"] .chats-character-open`).click()

  // Footer honestly reflects verified readiness now!
  await expect(page.locator('.chats-sidebar-footer')).toContainText(/[12] ready/, { timeout: 8_000 })

  // 5. Non-destructive `/` button + Slash palette ONLY exposes verified capabilities (/canvas ON)!
  //    AND regression for `/` vs NativeComposerPicker collision: /goal, /boost, read /tmp/a.txt must NOT open .native-composer-options!
  const prompt = page.locator('#prompt-input')
  await prompt.fill('/goal')
  await page.waitForTimeout(120)
  await expect(page.locator('.native-composer-options')).toHaveCount(0)
  await expect(page.locator('[data-chats-slash-palette="true"]')).toHaveCount(0)
  await prompt.fill('/boost')
  await page.waitForTimeout(120)
  await expect(page.locator('.native-composer-options')).toHaveCount(0)
  await prompt.fill('read /tmp/a.txt')
  await page.waitForTimeout(120)
  await expect(page.locator('.native-composer-options')).toHaveCount(0)
  await prompt.fill('/mo')
  await expect(page.locator('[data-chats-slash-palette="true"]')).toBeVisible()
  await expect(page.locator('[data-chats-slash-palette="true"]')).toContainText('/model')
  await expect(page.locator('.native-composer-options')).toHaveCount(0)
  await prompt.fill('Keep my typed draft')
  await page.locator('[data-chats-slash-trigger="true"]').click()
  const palette = page.locator('[data-chats-slash-palette="true"]')
  await expect(palette).toBeVisible()
  await expect(prompt).toHaveValue('Keep my typed draft')
  await expect(palette.locator('#chats-command-canvas')).toContainText('ON')
  await expect(palette.locator('#chats-command-temp')).toHaveCount(1)
  await expect(palette.locator('#chats-command-research')).toHaveCount(1)
  await expect(palette.locator('#chats-command-image')).toHaveCount(0)
  if (screenshotDir) {
    await page.screenshot({ path: path.join(screenshotDir, '02b-light-slash-palette.png') })
  }
  await prompt.press('Escape')
  await expect(palette).toBeHidden()
  await expect(prompt).toHaveValue('Keep my typed draft')
  await prompt.fill('')

  // 5b. Whole-stage drag-and-drop attaches files onto the composer
  await page.evaluate(() => {
    const dt = new DataTransfer()
    dt.items.add(new File(['stage drop ok'], 'stage-note.txt', { type: 'text/plain' }))
    const stage = document.querySelector('.chats-stage')
    stage?.dispatchEvent(new DragEvent('dragenter', { bubbles: true, cancelable: true, dataTransfer: dt }))
    stage?.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }))
  })
  await expect(page.locator('[data-attachment-name="stage-note.txt"]')).toBeVisible({ timeout: 5_000 })
  await page.locator('[data-attachment-name="stage-note.txt"] [data-remove-attachment]').click()
  await expect(page.locator('[data-attachment-name="stage-note.txt"]')).toHaveCount(0)

  // 6. Send a real message through fast direct dispatch -> instant answer with latency pill!
  // Existing persisted conversations can carry an effort a later provider model no longer offers.
  await call('chats.update', { id: gemini.id, effort: '低' })
  const t0 = Date.now()
  await prompt.fill('Hello fast truthful Gemini')
  await prompt.press('Enter')
  const doneCard = page.locator('.chats-focus-scroll [data-round-status="done"]')
  await expect(doneCard).toContainText('Live Gemini (Gemini 2.5 Pro, canvas=true): Hello fast truthful Gemini.', { timeout: 15_000 })
  const delivered = (await call('chats.get', { id: gemini.id })).rounds.at(-1)
  assert.equal(delivered.requestedEffort, '低')
  assert.equal(delivered.effort, undefined)
  const elapsedMs = Date.now() - t0
  await expect(doneCard.locator('.chats-latency-tag')).toBeVisible()
  console.log(`Live MV3 send-to-reply round-trip: ${elapsedMs}ms`)

  // 8. Live-parity 2026 ChatGPT regression:
  //    - Send a message (using send button WITHOUT data-testid & 2026 [data-response-body] + nested h4.sr-only > span DOM)
  //    - Verify chats.chrome-history extracts BOTH user AND assistant replies cleanly (zero "ChatGPT said:ChatGPT" junk)
  //    - Verify Model & tools filters out ViewToggle ("Extra High") & SliderKeyboardControl ("Power") and exposes ONLY the 4 real menuitemradio models with Latest selected
  //    - Switch to GPT-6.2 (trigger becomes "6.2 Extra High") -> must resolve to GPT-6.2 without snapping back!
  //    - Toggle menu-only Web search ON and OFF (menuitem has NO aria-selected) -> proves stuck-ON bug is fixed!
  await page.locator(`[data-character-id="${chatgpt.id}"] .chats-character-open`).click()
  await page.waitForTimeout(300)
  await prompt.fill('Quick question before scan')
  await prompt.press('Enter')
  await expect(page.locator('.chats-focus-scroll [data-round-status="done"]')).toContainText('ChatGPT reply (Latest, search=false): Quick question before scan.', { timeout: 15_000 })

  const chatgptHistory = await call('chats.chrome-history', { providerId: 'chatgpt', characterId: chatgpt.id, limit: 10 })
  assert.equal(chatgptHistory.messages.length, 2, '2026 ChatGPT history must extract both user and assistant messages')
  assert.equal(chatgptHistory.messages[0].role, 'user')
  assert.equal(chatgptHistory.messages[0].text, 'Quick question before scan')
  assert.equal(chatgptHistory.messages[1].role, 'assistant')
  assert.match(chatgptHistory.messages[1].text, /ChatGPT reply \(Latest, search=false\): Quick question before scan\./)

  await page.getByRole('button', { name: 'Choose model' }).click()
  const chatgptModelList = page.locator('#chats-focus-options .chats-model-list')
  await expect(chatgptModelList.locator('[data-model-id="Latest"]')).toHaveAttribute('aria-checked', 'true', { timeout: 10_000 })
  const chatgptOptionValues = await chatgptModelList.locator('.chats-model-option').evaluateAll((els) => els.map((el) => el.getAttribute('data-model-id')))
  assert.deepEqual(
    chatgptOptionValues,
    ['Latest', 'GPT-6.2', 'GPT-6', 'GPT-5.6 Sol'],
    'ChatGPT model menu must filter out ViewToggle (Extra High) & SliderKeyboardControl (Power) and expose only the 4 real models',
  )
  await expect(chatgptModelList.locator('[data-model-id="GPT-5.6 Sol"]')).toContainText('Leaving on December 23')
  await chatgptModelList.locator('[data-model-id="GPT-6.2"]').click()
  await expect(page.locator('.chats-model-pill')).toContainText('GPT-6.2', { timeout: 10_000 })
  await expect(chatgptModelList.locator('[data-model-id="GPT-6.2"]')).toHaveAttribute('aria-checked', 'true')
  // Refresh models after trigger updated to shorthand "6.2 Extra High" -> must still resolve cleanly to GPT-6.2!
  const refreshedChatgptMeta = await call('chats.models', { characterId: chatgpt.id, refresh: true })
  assert.equal(refreshedChatgptMeta.currentModel, 'GPT-6.2', 'Shorthand trigger "6.2 Extra High" must resolve to "GPT-6.2"')
  assert.equal(refreshedChatgptMeta.models.find((m) => m.name === 'GPT-6.2')?.selected, true)
  await page.getByRole('button', { name: 'Choose model' }).click()

  // Toggle Web search ON then OFF via inline composer pill (without aria-selected on menuitem) -> must NOT get stuck ON!
  const chatgptSearchRow = page.locator('.chats-cap-inline-strip [data-tool-id="web_search"]')
  await expect(chatgptSearchRow).toBeVisible({ timeout: 12_000 })
  await chatgptSearchRow.click()
  await expect(chatgptSearchRow).toHaveAttribute('aria-pressed', 'true', { timeout: 10_000 })
  assert.deepEqual((await call('chats.get', { id: chatgpt.id })).tools, ['web_search'])
  await chatgptSearchRow.click()
  await expect(chatgptSearchRow).toHaveAttribute('aria-pressed', 'false', { timeout: 10_000 })
  assert.deepEqual((await call('chats.get', { id: chatgpt.id })).tools, [], 'ChatGPT Web search toggle OFF must clear character.tools even without aria-selected on menuitem')

  // 8a. Live-parity regression: cold resumed ChatGPT thread where [data-response-body] hydrates 220ms after composer!
  //     Must wait for existing history baseline and NEVER return the stale prior turn as the new reply!
  const chatgptResumed = await call('chats.create', {
    providerId: 'chatgpt',
    name: 'ChatGPT Late Hydrate',
    sessionUrl: 'https://chatgpt.com/c/chatgpt-late-hydrate',
  })
  const resumedSend = await call('chats.send', {
    characterIds: [chatgptResumed.id],
    prompt: 'Fresh follow-up prompt',
    async: false,
  })
  const resumedAfter = await call('chats.get', { id: chatgptResumed.id })
  const latestResumedRound = resumedAfter.rounds[resumedAfter.rounds.length - 1]
  assert.ok(resumedSend?.runId, 'Expected send runId for resumed ChatGPT thread')
  assert.equal(latestResumedRound?.status, 'done')
  assert.match(
    latestResumedRound?.assistantText || '',
    /ChatGPT reply \(Latest, search=false\): Fresh follow-up prompt\./,
    'Resumed ChatGPT thread must return the new reply, never the late-hydrating stale prior turn',
  )
  // Also prove cold SPA "Start Voice" composer button hydration cannot fool tool probing into caching tools:[]!
  const coldToolsMeta = await call('chats.models', { characterId: chatgptResumed.id, refresh: true })
  assert.equal(coldToolsMeta.toolsVerified, true)
  assert.deepEqual(
    coldToolsMeta.tools.map((t) => t.id),
    ['web_search'],
    'Cold SPA composer button ("Start Voice") mounting during first + click must be ignored and retry must find web_search',
  )
  await call('chats.delete', { id: chatgptResumed.id })

  // 8b. Round 2 Live-Parity Regression: Gemini 4 zh-CN inverted model names + "上传和工具" -> "更多工具" submenu!
  const gemini4 = await call('chats.create', {
    providerId: 'gemini',
    name: 'Gemini 4 Live Parity',
    sessionUrl: 'https://gemini.google.com/app/gemini4-zh',
  })
  const gem4Meta = await call('chats.models', { characterId: gemini4.id, refresh: true })
  assert.equal(gem4Meta.currentModel, '4 Neon', 'Gemini 4 trigger "Neon" must resolve to full model name "4 Neon"')
  assert.deepEqual(
    gem4Meta.models.map((m) => ({ name: m.name, description: m.description, selected: m.selected })),
    [
      { name: '自动', description: '根据需求调整回答', selected: false },
      { name: '4 Hydrogen', description: '日常帮助', selected: false },
      { name: '4 Neon', description: '更深入的分析', selected: true },
      { name: '4 Carbon', description: '代码和复杂工作', selected: false },
    ],
    'Gemini 4 inverted tagline/model lines must be normalized with 4 Neon selected',
  )
  const gem4ToolIds = gem4Meta.tools.map((t) => t.id).sort()
  assert.deepEqual(
    gem4ToolIds,
    ['canvas', 'deep_research', 'image', 'temp_chat', 'web_search'],
    'Gemini 4 unified "上传和工具" + "更多工具" submenu must discover all 5 real tools and zero absent tools',
  )
  // Toggle Deep Research ON via nested "更多工具" submenu, then OFF via active chip!
  const drOn = await call('chats.tool-toggle', { characterId: gemini4.id, tool: 'deep_research', enabled: true })
  assert.ok(drOn.activeTools.includes('deep_research'), 'Deep Research must activate via nested 更多工具 submenu')
  const drOff = await call('chats.tool-toggle', { characterId: gemini4.id, tool: 'deep_research', enabled: false })
  assert.equal(drOff.activeTools.includes('deep_research'), false, 'Deep Research must deactivate cleanly via chip')
  // Switch model from 4 Neon -> 4 Carbon!
  const switchedGem4 = await call('chats.model-set', { characterId: gemini4.id, model: '4 Carbon' })
  assert.equal(switchedGem4.currentModel, '4 Carbon', 'Switching Gemini 4 model must resolve to 4 Carbon')
  await call('chats.delete', { id: gemini4.id })

  await page.locator(`[data-character-id="${gemini.id}"] .chats-character-open`).click()

  if (screenshotDir) {
    await page.screenshot({ path: path.join(screenshotDir, '03-light-chat-and-toast.png') })
  }

  // 9. Dark theme + narrow 960px desktop viewport + mobile 390px viewport check (no clipping, crisp contrast, active tool prioritized first)
  await page.locator('[data-chats-theme-toggle="true"]').click()
  await expect(page.locator('.chats-view')).toHaveAttribute('data-theme', 'dark')
  await page.setViewportSize({ width: 960, height: 720 })
  await assertNoClipping('960x720 dark')
  if (screenshotDir) {
    await page.screenshot({ path: path.join(screenshotDir, '04-dark-narrow-chat.png') })
  }

  await page.setViewportSize({ width: 390, height: 760 })
  await page.locator(`[data-character-id="${gemini.id}"] .chats-character-open`).click().catch(() => {})
  await assertNoClipping('390x760 dark mobile', { checkToolbarButtons: false })
  const mobilePillMetrics = await page.evaluate(() => {
    const strip = document.querySelector('.chats-cap-pills-scroll')
    const pills = Array.from(strip?.querySelectorAll('[data-tool-id]') || [])
    const first = pills[0]
    const stripRect = strip?.getBoundingClientRect()
    const firstRect = first?.getBoundingClientRect()
    return {
      firstToolId: first?.getAttribute('data-tool-id') || '',
      firstActive: first?.getAttribute('aria-pressed') === 'true',
      visibleInStrip: Boolean(stripRect && firstRect && firstRect.left >= stripRect.left - 1 && firstRect.right <= stripRect.right + 1),
    }
  })
  await expect(page.locator('.chats-cap-inline-strip [data-tool-id="deep_research"]')).toHaveCount(1)
  assert.equal(mobilePillMetrics.firstToolId, 'canvas', 'Active Canvas tool must be prioritized first in mobile inline strip')
  assert.equal(mobilePillMetrics.firstActive, true)
  assert.equal(mobilePillMetrics.visibleInStrip, true, 'Active tool pill must be fully visible inside 390px inline strip')
  if (screenshotDir) {
    await page.screenshot({ path: path.join(screenshotDir, '05-dark-mobile-390.png') })
  }

  // The directory rail must not cover the service picker at phone width.
  await page.locator('.chats-stage .chats-mobile-nav').click()
  await page.locator('[data-chats-new-character]').click()
  const providerPicker = page.locator('[data-chats-character-dialog]')
  await expect(providerPicker.getByRole('radio')).toHaveCount(7)
  await expect(providerPicker.getByRole('radio', { name: /Perplexity|AI Studio|DeepSeek/i })).toHaveCount(0)
  const geminiChoice = providerPicker.getByRole('radio', { name: /^Gemini/ })
  await geminiChoice.check()
  await expect(providerPicker.locator('.chats-create-cap-tags')).toContainText('Uploads')
  await expect.poll(() => providerPicker.locator('[data-provider-avatar="gemini"] img').first().evaluate(img => img.naturalWidth)).toBeGreaterThan(0)
  await geminiChoice.press('ArrowRight')
  await expect(providerPicker.getByRole('radio', { name: /^ChatGPT/ })).toBeChecked()
  await providerPicker.getByRole('button', { name: 'Close', exact: true }).click()
  await expect(providerPicker).toBeHidden()
  await page.locator(`[data-character-id="${gemini.id}"] .chats-character-open`).click()

  // 10. Chinese (zh-CN) + Telegram doodle wallpaper parity check (matches user's desktop setup!)
  await call('settings.set', {
    language: 'zh-CN',
    messageWallpaper: { pattern: 'telegram', palette: 'purple-gradient', opacity: 0.25 },
  })
  await page.setViewportSize({ width: 1360, height: 860 })
  await page.locator('[data-chats-theme-toggle="true"]').click()
  await expect(page.locator('.chats-view')).toHaveAttribute('data-theme', 'light')
  await expect(page.locator('.chats-sidebar-footer')).toContainText('Chrome 已连接', { timeout: 8_000 })
  await assertNoClipping('1360x860 zh-CN wallpaper', { checkToolbarButtons: false })
  if (screenshotDir) {
    await page.screenshot({ path: path.join(screenshotDir, '06-zh-wallpaper-light.png') })
  }

  assert.deepEqual(h.pageErrors, [])
  console.log('PASS chats-web-redesign-ui-test: truthful live discovery, 2026 ChatGPT DOM/model/history/toggle-OFF, Gemini 4 parity, slash vs native picker isolation, cross-char cache sanitization, mobile active-tool priority & desktop/mobile geometry verified')
} finally {
  await chrome?.close()
  await h.teardown()
}
