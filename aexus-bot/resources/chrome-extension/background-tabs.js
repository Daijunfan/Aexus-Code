/**
 * Aexus Bot Chats Relay — Background Window/Tab Lifecycle & MAIN-World Composer Submission.
 */

const __aexusTabsState =
  globalThis.__aexusRelayState ||
  (globalThis.__aexusRelayState = {
    defaultWsPort: 19528,
    defaultWsPath: '/ext-ws',
    ws: null,
    connecting: false,
    reconnectTimer: null,
    pingTimer: null,
    relayWindowId: null,
    creatingRelayWindow: null,
    managedTabIds: new Set(),
    botTabs: new Map(),
    responseWatches: new Map(),
    overflowWindows: new Map(),
    interactiveTabs: new Map(),
    pendingSubmissions: new Map(),
    authenticatedSockets: new WeakSet(),
    socketStates: new WeakMap(),
  });

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

const providerOrigins = new Set(
  (chrome.runtime?.getManifest?.()?.content_scripts?.[0]?.matches || [])
    .map((pattern) => {
      try {
        return new URL(pattern).origin;
      } catch {
        return '';
      }
    })
    .filter(Boolean)
);

const relayWindowMarker = chrome.runtime?.getURL ? chrome.runtime.getURL('relay-window.html') : 'chrome-extension://relay/relay-window.html';
const restoreRelayTabs = chrome.storage?.session?.get
  ? chrome.storage.session
      .get('relayTabIds')
      .then(({ relayTabIds } = {}) => {
        for (const id of relayTabIds || []) __aexusTabsState.managedTabIds.add(id);
      })
      .catch(() => {})
  : Promise.resolve();

let relayPlacement = Promise.resolve();

function placeRelayTab(action) {
  const task = relayPlacement.then(action);
  relayPlacement = task.then(
    () => {},
    () => {}
  );
  return task;
}

const relayIsBusy = () => __aexusTabsState.interactiveTabs.size > 0 || __aexusTabsState.responseWatches.size > 0;

function activateRelayTab(tabId) {
  return placeRelayTab(async () => {
    const tab = await chrome.tabs.get(tabId);
    if (tab.active) return false;
    const [active] = await chrome.tabs.query({ windowId: tab.windowId, active: true });
    if (
      tab.windowId === __aexusTabsState.relayWindowId &&
      active?.id != null &&
      active.id !== tabId &&
      (__aexusTabsState.interactiveTabs.has(active.id) || __aexusTabsState.responseWatches.has(active.id))
    ) {
      const win = await chrome.windows.create({ tabId, type: 'normal', state: 'minimized' });
      __aexusTabsState.overflowWindows.set(tabId, win.id);
    } else {
      await chrome.tabs.update(tabId, { active: true });
    }
    return true;
  });
}

async function withRelayTabActivity(tabId, action, settleMs = 0) {
  __aexusTabsState.interactiveTabs.set(tabId, (__aexusTabsState.interactiveTabs.get(tabId) || 0) + 1);
  try {
    if ((await activateRelayTab(tabId)) && settleMs) await sleep(settleMs);
    return await action();
  } finally {
    const count = __aexusTabsState.interactiveTabs.get(tabId) || 0;
    if (count > 1) __aexusTabsState.interactiveTabs.set(tabId, count - 1);
    else __aexusTabsState.interactiveTabs.delete(tabId);
    if (!relayIsBusy() && __aexusTabsState.overflowWindows.size) void foldIdleRelayWindows().catch(() => {});
  }
}

function foldIdleRelayWindows() {
  return placeRelayTab(async () => {
    if (relayIsBusy() || __aexusTabsState.relayWindowId == null) return;
    for (const [tabId, windowId] of __aexusTabsState.overflowWindows) {
      const tab = await chrome.tabs.get(tabId).catch(() => null);
      if (relayIsBusy()) break;
      if (tab?.windowId === windowId && __aexusTabsState.managedTabIds.has(tabId)) {
        await chrome.tabs.move(tabId, { windowId: __aexusTabsState.relayWindowId, index: -1 }).catch(() => {});
      }
      __aexusTabsState.overflowWindows.delete(tabId);
    }
  });
}

function rememberRelayTabs() {
  return chrome.storage?.session?.set
    ? chrome.storage.session.set({ relayTabIds: [...__aexusTabsState.managedTabIds] }).catch(() => {})
    : Promise.resolve();
}

function relayMarkers() {
  return chrome.tabs.query({ url: relayWindowMarker });
}

function ensureRelayWindow() {
  if (__aexusTabsState.creatingRelayWindow) return __aexusTabsState.creatingRelayWindow;
  __aexusTabsState.creatingRelayWindow = (async () => {
    if (__aexusTabsState.relayWindowId !== null) {
      const existing = await chrome.windows.get(__aexusTabsState.relayWindowId).catch(() => null);
      if (existing?.id !== undefined) return existing.id;
      __aexusTabsState.relayWindowId = null;
    }
    const marker = (await relayMarkers())[0];
    if (marker) {
      __aexusTabsState.relayWindowId = marker.windowId;
    } else {
      const win = await chrome.windows.create({ url: relayWindowMarker, type: 'normal', state: 'minimized' });
      __aexusTabsState.relayWindowId = win.id;
    }
    return __aexusTabsState.relayWindowId;
  })().finally(() => {
    __aexusTabsState.creatingRelayWindow = null;
  });
  return __aexusTabsState.creatingRelayWindow;
}

function relayPageUrl(value) {
  if (value === 'about:blank') return value;
  const url = new URL(value);
  if (!providerOrigins.has(url.origin) || url.username || url.password) {
    throw Error('Only supported provider webpages can be opened by the relay.');
  }
  return url.href;
}

async function createRelayTab(url = 'about:blank') {
  url = relayPageUrl(url);
  await restoreRelayTabs;
  const windowId = await ensureRelayWindow();
  const tab = await placeRelayTab(() => chrome.tabs.create({ windowId, url, active: !relayIsBusy() }));
  __aexusTabsState.managedTabIds.add(tab.id);
  await rememberRelayTabs();
  return { tabId: tab.id, windowId };
}

async function cleanupRelayTabs() {
  await restoreRelayTabs;
  await __aexusTabsState.creatingRelayWindow?.catch(() => {});
  const markerIds = (await relayMarkers()).map((tab) => tab.id);
  await Promise.all([...__aexusTabsState.managedTabIds, ...markerIds].map((id) => chrome.tabs.remove(id).catch(() => {})));
  __aexusTabsState.managedTabIds.clear();
  __aexusTabsState.botTabs.clear();
  __aexusTabsState.relayWindowId = null;
  await rememberRelayTabs();
  return { ok: true };
}

async function waitForTabComplete(tabId, maxWaitMs = 5000) {
  try {
    const cur = await chrome.tabs.get(tabId);
    if (cur.status === 'complete' && cur.url && cur.url !== 'about:blank') return;
  } catch {
    return;
  }
  await new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(onUpdate);
      resolve();
    };
    const timer = setTimeout(finish, maxWaitMs);
    const onUpdate = (id, info) => {
      if (id === tabId && info.status === 'complete') finish();
    };
    chrome.tabs.onUpdated.addListener(onUpdate);
  });
}

async function navigateRelayTab(tabId, url, { waitMs = 900, maxLoadWaitMs } = {}) {
  await restoreRelayTabs;
  if (!__aexusTabsState.managedTabIds.has(tabId)) throw Error('The relay tab is no longer available.');
  await chrome.tabs.update(tabId, { url: relayPageUrl(url) });
  const loadCap = typeof maxLoadWaitMs === 'number' ? maxLoadWaitMs : waitMs === 0 ? 2200 : 5000;
  await waitForTabComplete(tabId, loadCap);
  if (waitMs > 0) await sleep(waitMs);
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  return { ok: true, url: tab?.url || url };
}

async function closeRelayTab(tabId) {
  await restoreRelayTabs;
  if (__aexusTabsState.managedTabIds.delete(tabId)) {
    await chrome.tabs.remove(tabId).catch(() => {});
    await rememberRelayTabs();
  }
  return { ok: true };
}

function officialBotUrl(provider, value) {
  const host = provider === 'dots' ? 'chatgpt.com' : provider === 'grok' ? 'grok.com' : '';
  const url = new URL(value);
  const first = decodeURIComponent(url.pathname).split('/').filter(Boolean)[0] || '';
  if (
    !host ||
    url.origin !== 'https://' + host ||
    url.username ||
    url.password ||
    /^(api|backend-api|backend-anon|auth|oauth|login|rest|rpc|grpc|twirp)(?:$|[-_.])/i.test(first) ||
    [...url.searchParams.keys()].some((key) => /^(?:access_token|refresh_token|id_token|token|code|key|password)$/i.test(key))
  ) {
    throw new Error('Only official Dot or Grok webpages can be opened.');
  }
  return url.href;
}

async function openBotPage(provider, value) {
  const url = new URL(officialBotUrl(provider, value));
  const existing = (await chrome.tabs.query({ url: url.origin + '/*' })).find(
    (tab) => !tab.incognito && !__aexusTabsState.managedTabIds.has(tab.id) && tab.url === url.href
  );
  const tab = existing
    ? await chrome.tabs.update(existing.id, { active: true })
    : await chrome.tabs.create({ url: url.href, active: true });
  await chrome.windows.update(tab.windowId, { focused: true });
  return { opened: true };
}

async function onBotPage({ provider, url: value, operation, args = {} }) {
  const url = officialBotUrl(provider, value);
  await restoreRelayTabs;
  let tabId = __aexusTabsState.botTabs.get(url);
  if (tabId === undefined) {
    tabId = (await chrome.tabs.query({ url: new URL(url).origin + '/*' })).find(
      (tab) => __aexusTabsState.managedTabIds.has(tab.id) && tab.url === url
    )?.id;
    if (tabId !== undefined) __aexusTabsState.botTabs.set(url, tabId);
  }
  const tab = tabId === undefined ? undefined : await chrome.tabs.get(tabId).catch(() => null);
  const directory = operation === 'directory';
  const discovery = directory || operation === 'inspect';
  if (!tab || !__aexusTabsState.managedTabIds.has(tabId) || (!discovery && tab.url !== url)) {
    if (args.reuseOnly === true) throw Error('The open Bot tab is no longer available.');
    if (tab && __aexusTabsState.managedTabIds.has(tabId)) await closeRelayTab(tabId);
    ({ tabId } = await createRelayTab());
    __aexusTabsState.botTabs.set(url, tabId);
    await navigateRelayTab(tabId, url, { waitMs: discovery ? 850 : 250, maxLoadWaitMs: 9000 });
  }
  const perform = async (op, input = {}) => {
    const current = await chrome.tabs.get(tabId);
    const loadedUrl = discovery ? officialBotUrl(provider, current.url) : url;
    if (current.url !== loadedUrl) {
      throw Error('Chrome did not open the selected Bot page. Check sign-in, access and the saved URL.');
    }
    await chrome.scripting.executeScript({ target: { tabId }, files: ['dom-to-markdown.js', 'native-bots.js'] });
    const reply = await chrome.tabs.sendMessage(tabId, {
      botOperation: op,
      provider,
      url: loadedUrl,
      args: { ...input, confirmedLink: args.confirmedLink === true },
    });
    if (!reply?.ok) throw Error(reply?.error || 'The official Bot page did not answer.');
    return reply.data;
  };
  if (directory) {
    let items = await perform('directory').catch(async (cause) => {
      if (!String(cause.message).includes('page changed')) throw cause;
      await sleep(400);
      return perform('directory');
    });
    if (!items.length) {
      const revealed = await perform('revealDirectory').catch((cause) => {
        if (/port closed|message channel closed|receiving end does not exist/i.test(cause.message)) return true;
        throw cause;
      });
      if (revealed) {
        await waitForTabComplete(tabId, 6000);
        await sleep(550);
        items = await perform('directory', { revealed: true });
      }
    }
    if (!items.length) throw Error('No linkable Dot or Grok Bot entries are visible in the signed-in Chrome profile.');
    return items;
  }
  if (operation === 'inspect') {
    return await perform(operation, args).catch(async (cause) => {
      if (!String(cause.message).includes('page changed')) throw cause;
      await sleep(400);
      return perform(operation, args);
    });
  }
  if (operation === 'composerOptions') {
    const target = await perform('composerTarget');
    return await globalThis.nativeComposerOptions(tabId, {
      ...args,
      adapter: { inputSelectors: [target.selector] },
      expectedPageUrl: url,
    });
  }
  if (operation !== 'send') return await perform(operation, args);
  return withRelayTabActivity(tabId, async () => {
    const target = await perform('prepareSend');
    const sendSelectors =
      target.hasSendButton !== false
        ? ['[data-aexus-bot-send]']
        : provider === 'grok'
          ? [
              'button[type="submit"]:not([disabled])',
              'button[data-composer-action="submit"]:not([disabled])',
              'button[data-composer-action="send"]:not([disabled])',
              'button[aria-label*="Submit" i]:not([disabled])',
              'button[aria-label*="Send" i]:not([disabled])',
              'button[aria-label*="发送"]:not([disabled])',
              'button[aria-label*="提交"]:not([disabled])',
            ]
          : ['[data-aexus-bot-send]'];
    const submitted = await globalThis.sendTabOp(tabId, 'injectAndSubmit', {
      adapter: {
        inputSelectors: ['[data-aexus-bot-input]'],
        sendSelectors,
        submitMode: provider === 'grok' && !target.hasSendButton ? 'button_or_enter' : 'button_only',
        expectedPageUrl: url,
      },
      prompt: args.text,
      files: args.files,
      expectedPageUrl: url,
      singleSubmit: true,
      selections: args.selections,
    });
    if (!submitted?.ok) throw Error(submitted?.error || 'Chrome could not submit the message.');
    for (let index = 0; index < 12; index++) {
      const receipt = await perform('findSent', {
        before: target.before,
        text: args.text,
        hasFiles: Boolean(args.files?.length),
      });
      if (receipt) return receipt;
      await sleep(350);
    }
    throw Error('Chrome did not confirm delivery. Check the official conversation before sending again.');
  });
}

/**
 * Executed directly inside the page's MAIN world (100% CSP-safe, zero eval).
 */
async function mainWorldInjectAndSubmit(params) {
  let submission;
  try {
    const dom = globalThis.aexusRelayDom;
    const { adapter = {}, prompt = '', files = [], expectedPageUrl, singleSubmit = false, selections = [], nativeReceipt = false } = params || {};
    const gemini = adapter.id === 'gemini';
    if (expectedPageUrl && location.href !== expectedPageUrl) throw Error('The Bot page changed before sending.');
    const id = params?.submissionId;
    if (id && globalThis.aexusStoppedSubmissionId === id) throw Error('发送已停止');
    submission = { id, controller: new AbortController(), dispatched: false };
    if (id) globalThis.aexusCurrentSubmission = submission;
    const signal = submission.controller.signal;
    const sleep = (ms) => dom.abortableSleep(ms, signal);
    const waitUntil = (check, maxMs = 450) => dom.waitForDomCondition(check, maxMs, signal, { booleanResult: true, throwOnAbort: true });
    const { isVisible, geminiControlVisible, readInputText, realisticClick } = dom;
    const findFirstVisible = (selectors = []) => dom.findFirstVisible(selectors, { gemini });

    const findEnabledSendBtn = () => {
      const editor = gemini ? findFirstVisible(adapter.inputSelectors)?.el : null;
      const scope = editor?.closest('input-container') || editor?.closest('form') || document;
      for (const sel of adapter.sendSelectors || []) {
        try {
          for (const btn of scope.querySelectorAll(sel)) {
            const disabled = Boolean(btn.disabled) || btn.getAttribute('aria-disabled') === 'true' || /ds-button--disabled|\bdisabled\b/i.test(String(btn.className || ''));
            if (gemini && (!geminiControlVisible(btn) || /stop|microphone|voice|dictat|停止|话筒|麦克风|语音/i.test(btn.getAttribute('aria-label') || ''))) continue;
            if (isVisible(btn) && !disabled) return btn;
          }
        } catch {}
      }
      return null;
    };

    if (adapter.id === 'aistudio') {
      try {
        const dismissBtn = Array.from(document.querySelectorAll('button[aria-label="关闭对话框"], mat-dialog-container button.ms-button-primary'))
          .find((b) => isVisible(b) && /^(继续|Continue|Got it|知道了|确定)$/i.test((b.innerText || '').trim()));
        if (dismissBtn) { realisticClick(dismissBtn); await sleep(300); }
      } catch {}
    }

    const verifyAccount = params.accountId ? await globalThis.aexusBindClaudeAccount(params.accountId, !params.explicitModel) : null;
    signal.throwIfAborted();

    if (Array.isArray(files) && files.length > 0) {
      const { dt, allImages } = dom.buildFileDataTransfer(files);
      const foundInput = findFirstVisible(adapter.inputSelectors);
      const composerForm = foundInput?.el?.closest('form') || foundInput?.el?.closest('input-container, [class*="composer"], footer') || foundInput?.el?.parentElement;
      const getComposerText = () => ((composerForm || document.body)?.innerText || '').slice(0, 1500);
      const COMPOSER_ATTACH_SEL = 'img, ms-image-chunk, ms-media-chunk, ms-file-chunk, [data-testid*="attachment"], [data-testid*="file-tile"], [class*="attachment"], [class*="upload-item"], [class*="file-card"], [class*="upload" i] img, [class*="preview" i] img, button[aria-label*="Remove file" i], button[aria-label*="移除"], button[aria-label*="删除图片"], button[aria-label*="Remove image" i]';
      const DOC_ATTACH_SEL = 'img[src^="blob:"], img[src^="data:image"], [data-testid*="attachment"], [data-testid*="file-tile"], [class*="upload" i] img, [class*="preview" i] img, ms-image-chunk, ms-media-chunk, ms-file-chunk';
      const countAttachments = () => (composerForm || document).querySelectorAll(COMPOSER_ATTACH_SEL).length + document.querySelectorAll(DOC_ATTACH_SEL).length;
      const prevAttachCount = countAttachments();
      const firstFileName = (files[0]?.name || '').slice(0, 14);
      const hasAttached = () => countAttachments() > prevAttachCount || (firstFileName && getComposerText().includes(firstFileName));
      const checkQuotaAlert = () => {
        const alerts = Array.from(document.querySelectorAll('[role="alert"], [role="status"], form')).map((a) => (a.innerText || '').trim()).join('\n');
        const m = alerts.match(/(你已达到文件附件数量限制[^\n]*|You(?:'ve| have) reached (?:your|the) (?:file|image|attachment) (?:upload )?limit[^\n]*|上传数量已达上限[^\n]*)/i);
        return m ? m[1].trim() : '';
      };
      let attached = false;

      const tryPasteFiles = async () => {
        signal.throwIfAborted();
        if (!foundInput?.el) return false;
        foundInput.el.focus();
        foundInput.el.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt }));
        await waitUntil(hasAttached, 1500);
        const quotaErr = checkQuotaAlert();
        if (quotaErr) throw new Error(`${adapter.name} 附件上传受限：${quotaErr}`);
        return hasAttached();
      };

      const tryFileInput = async () => {
        if (!document.querySelector('input[type="file"]')) await dom.mountLazyFileInput(adapter, { signal, interceptNativePicker: true });
        const formInputs = Array.from(document.querySelectorAll('form input[type="file"]'));
        const allInputs = formInputs.length > 0 ? formInputs : Array.from(document.querySelectorAll('input[type="file"]'));
        if (!allInputs.length) return false;
        const scored = allInputs.map((inp, idx) => {
          const acc = String(inp.accept || '').toLowerCase();
          let score = (!acc || acc === '*') ? 10 : (allImages && acc.includes('image')) ? 8 : (!allImages && !acc.includes('image')) ? 6 : 0;
          if (inp.closest('form, [class*="composer"], [class*="input"], footer')) score += 5;
          return { inp, score, idx };
        }).sort((a, b) => b.score - a.score || b.idx - a.idx);

        for (const { inp } of scored) {
          signal.throwIfAborted();
          try {
            inp.files = dt.files;
            inp.dispatchEvent(new Event('input', { bubbles: true }));
            inp.dispatchEvent(new Event('change', { bubbles: true }));
            await waitUntil(hasAttached, 1800);
            const quotaErr = checkQuotaAlert();
            if (quotaErr) throw new Error(`${adapter.name} 附件上传受限：${quotaErr}`);
            if (hasAttached()) return true;
          } catch (e) {
            if (String(e?.message || '').includes('附件上传受限')) throw e;
          }
        }
        return false;
      };

      const portalChips = adapter.id === 'claude_code' && document.getElementById('attachment-chips');
      const portalFiles = portalChips && document.querySelector('#composer input[type="file"]');
      if (portalFiles) {
        const previousCount = portalChips.childElementCount;
        portalFiles.files = dt.files;
        portalFiles.dispatchEvent(new Event('change', { bubbles: true }));
        attached = await waitUntil(() => portalChips.childElementCount >= previousCount + files.length &&
          files.every((file) => [...portalChips.children].some((chip) => chip.textContent.includes(file.name))), 15000);
        if (!attached) throw Error(`${adapter.name} 网页未确认接收附件，请检查网页后重试。`);
      } else if (adapter.id === 'perplexity') {
        const root = foundInput?.el?.closest('main');
        const input = root?.querySelector('input[type="file"]');
        if (!input) throw Error(`${adapter.name} 网页的附件入口未就绪`);
        const expected = new Map();
        for (const file of dt.files) {
          const selector = `[title="${CSS.escape(file.name)}"]`;
          expected.set(selector, (expected.get(selector) ?? root.querySelectorAll(selector).length) + 1);
        }
        input.files = dt.files;
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.dispatchEvent(new Event('change', { bubbles: true }));
        attached = await waitUntil(() => [...expected].every(([sel, cnt]) => root.querySelectorAll(sel).length >= cnt), 10000);
        if (!attached) throw Error(checkQuotaAlert() || `${adapter.name} 网页未确认接收附件，请检查网页后重试。`);
      } else if (singleSubmit) {
        if (!composerForm || !foundInput?.el) throw Error('Chrome has no verified Bot attachment composer.');
        await tryPasteFiles();
        const confirmed = await waitUntil(() => {
          const text = getComposerText();
          const labels = [...composerForm.querySelectorAll('img[alt], [title], [aria-label]')]
            .filter(isVisible).flatMap((node) => [node.getAttribute('alt'), node.title, node.getAttribute('aria-label')]);
          return files.every((file) => text.includes(file.name) || labels.some((label) => label === file.name || label?.endsWith(' ' + file.name)));
        }, 3500);
        if (!confirmed) throw Error('Chrome did not confirm the attachments in this Bot composer.');
        attached = true;
      } else {
        attached = await tryFileInput();
        if (!attached) attached = await tryPasteFiles();
      }

      if (!attached && foundInput?.el) {
        signal.throwIfAborted();
        const dropTarget = foundInput.el.closest('form, [class*="composer"], [class*="input"], main') || document.body;
        for (const target of dropTarget === document.body ? [dropTarget] : [dropTarget, document.body]) {
          target.dispatchEvent(new DragEvent('dragenter', { bubbles: true, cancelable: true, dataTransfer: dt }));
          target.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt }));
          target.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
          await waitUntil(hasAttached, 1500);
          if (hasAttached()) break;
        }
        const quotaErr = checkQuotaAlert();
        if (quotaErr) throw new Error(`${adapter.name} 附件上传受限：${quotaErr}`);
        attached = hasAttached();
      }
      if (!attached) throw Error(`${adapter.name} 网页未确认接收附件，请检查网页后重试。`);
    }

    let composerUrl = expectedPageUrl;
    if (verifyAccount && files.length && location.href !== expectedPageUrl) {
      const from = new URL(expectedPageUrl), to = new URL(location.href), chatId = to.searchParams.get('chat');
      if (from.origin === to.origin && from.pathname === '/' && to.pathname === '/' && !from.search && chatId) {
        verifyAccount();
        const response = await fetch('/api/chats/' + encodeURIComponent(chatId), { redirect: 'error' });
        const chat = response.ok ? await response.json() : null;
        if (chat?.id === chatId && chat.pool === params.accountId && chat.messages?.length === 0 &&
            files.every((file) => chat.files?.some((saved) => saved.name === file.name))) composerUrl = to.href;
      }
    }
    const verifyPortalSend = () => {
      signal.throwIfAborted();
      if (verifyAccount) {
        if (location.href !== composerUrl) throw Error('Claude 工作台会话已切换，已停止发送');
        verifyAccount();
      }
      submission.dispatched = true;
    };

    signal.throwIfAborted();
    const found = findFirstVisible(adapter.inputSelectors);
    if (!found?.el || (composerUrl && location.href !== composerUrl)) throw new Error(`${adapter.name || 'Bot'} 输入框未就绪`);
    const el = found.el;
    const isCE = el.getAttribute('contenteditable') === 'true' || el.isContentEditable;
    const inlineTools = adapter.id === 'chatgpt' && el.hasAttribute('data-composer-markdown')
      ? (adapter.toolButtons || []).filter((tool) => tool.inlineComposerSelector && params.tools?.includes(tool.id)) : [];
    const confirmInlineTools = () => {
      if (!inlineTools.length) return;
      const editor = findFirstVisible(adapter.inputSelectors)?.el;
      if (inlineTools.some((tool) => !editor?.querySelector(tool.inlineComposerSelector))) {
        throw Error('ChatGPT 输入框未保留选定的工具。消息尚未发送。');
      }
    };
    confirmInlineTools();

    if (document.activeElement !== el) {
      realisticClick(el);
      el.focus();
      if (!singleSubmit) await sleep(35);
    }

    if (selections.length) {
      await globalThis.aexusNativeComposer.apply({ el, selections, expectedPageUrl, prompt });
    } else if (prompt && inlineTools.length) {
      const editableText = () => {
        const tree = document.createTreeWalker(el, NodeFilter.SHOW_TEXT, {
          acceptNode: (node) => node.parentElement?.closest('[contenteditable="false"]') ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT,
        });
        const nodes = [];
        while (tree.nextNode()) nodes.push(tree.currentNode);
        return nodes;
      };
      const plainText = () => editableText().map((node) => node.textContent).join('').trim();
      if (plainText() !== prompt.trim()) {
        for (const node of editableText().reverse()) {
          if (!node.isConnected || !node.textContent.trim()) continue;
          const range = document.createRange();
          range.selectNodeContents(node);
          const selection = window.getSelection();
          selection.removeAllRanges();
          selection.addRange(range);
          document.execCommand('delete', false);
        }
        if (plainText()) throw Error('ChatGPT 未准备好替换网页输入框中的文字，消息尚未发送。');
        confirmInlineTools();
        await globalThis.aexusNativeComposer.appendPrompt(el, prompt);
      }
    } else if (prompt) {
      await dom.injectPromptValue(el, prompt, {
        signal, preferPasteFirst: true, waitAfterNativeMs: 180,
        isReady: () => Boolean((!isCE || readInputText(el)) && findEnabledSendBtn()),
      });
    }

    if (Array.isArray(files) && files.length > 0) await dom.waitForUploadsSettled(9000, signal);

    const snippet = prompt.trim().slice(0, 8);
    const stillHasPrompt = () => {
      const current = findFirstVisible(adapter.inputSelectors)?.el;
      const txt = current ? readInputText(current) : '';
      return Boolean(txt.length > 0 && (!snippet || txt.includes(snippet)));
    };
    const tryClickSend = async (maxWaitMs = 2400) => {
      const deadline = Date.now() + maxWaitMs;
      while (Date.now() < deadline) {
        const btn = findEnabledSendBtn();
        if (btn) {
          verifyPortalSend();
          realisticClick(btn);
          await waitUntil(() => !stillHasPrompt(), 360);
          return true;
        }
        await sleep(75);
      }
      return false;
    };
    const dispatchEnter = (metaKey = false) => { verifyPortalSend(); dom.dispatchEnter(el, metaKey); };

    const inlineSubmit = inlineTools.length > 0 && !selections.length;
    if (singleSubmit || selections.length || gemini || inlineTools.length) {
      const richGemini = selections.length && adapter.id === 'gemini';
      const deadline = Date.now() + 3000;
      let triggered = false, nativeSelections;
      const normalize = (v) => String(v || '').replace(/[\u200b\ufeff]/g, '').replace(/\s+/g, ' ').trim();
      const targetText = normalize(prompt);
      const matchesTargetPrompt = (rowText) => !targetText || rowText.includes(targetText) ||
        (targetText.length > 140 && rowText.includes(targetText.slice(0, 48)) && rowText.includes(targetText.slice(-48)));
      const postedMatches = () => {
        for (const selector of adapter.userMessageSelectors || []) {
          const rows = [...document.querySelectorAll(selector)];
          if (rows.length) return rows.filter((row) => matchesTargetPrompt(normalize(row.innerText || row.textContent))).length;
        }
        return 0;
      };
      const beforePosted = nativeReceipt || gemini ? postedMatches() : 0;
      const confirmSelections = () => {
        const current = findFirstVisible(adapter.inputSelectors)?.el;
        if (!current) throw Error('The native composer changed before sending.');
        return globalThis.aexusNativeComposer.confirm(current, selections);
      };
      const hasStopVisible = () => (adapter.stopSelectors || []).some((sel) => {
        try { return Array.from(document.querySelectorAll(sel)).some((s) => isVisible(s)); } catch { return false; }
      });
      while (Date.now() < deadline) {
        if (location.href !== expectedPageUrl) throw Error('发送前网页会话已切换');
        const button = findEnabledSendBtn();
        if (button && (!prompt || stillHasPrompt())) {
          verifyPortalSend();
          confirmInlineTools();
          if (inlineSubmit) {
            const before = postedMatches();
            button.click();
            return { ok: true, accepted: postedMatches() > before, currentUrl: location.href, awaitingInlineReceipt: true };
          }
          if (!selections.length && gemini) { realisticClick(button); triggered = true; break; }
          if (!selections.length) {
            realisticClick(button);
            const sentFast = await waitUntil(() => !stillHasPrompt() || hasStopVisible() || location.href !== expectedPageUrl, 1600);
            return { ok: true, remainingTextLen: sentFast ? 0 : readInputText(el).length };
          }
          nativeSelections = confirmSelections();
          realisticClick(button);
          triggered = true;
          break;
        }
        await sleep(75);
      }
      if (!triggered && richGemini && location.href === expectedPageUrl && stillHasPrompt()) {
        nativeSelections = confirmSelections(); dispatchEnter(); triggered = true;
      }
      if (!triggered && !inlineSubmit && adapter.submitMode === 'button_or_enter' && !selections.length && location.href === expectedPageUrl && stillHasPrompt()) {
        confirmInlineTools(); dispatchEnter(); triggered = true;
      }
      if (!triggered) throw Error(`${adapter.name || 'Chrome'} 发送按钮尚未就绪`);
      if (nativeReceipt || gemini) {
        const accepted = await waitUntil(() => postedMatches() > beforePosted, 6500);
        if (!accepted && nativeReceipt) throw Error('网页尚未确认收到带原生选项的消息，请检查该网页会话后再重试。');
        if (gemini && !accepted && stillHasPrompt() && !hasStopVisible() && location.href === expectedPageUrl) {
          throw Error('Gemini 网页仍保留这条草稿，尚未确认送达。');
        }
        return { ok: true, accepted, currentUrl: location.href, nativeSelections };
      }
      const confirmed = () => {
        const current = findFirstVisible(adapter.inputSelectors)?.el;
        return !current || !readInputText(current).includes(snippet) || location.href !== expectedPageUrl;
      };
      if (!confirmed()) {
        await new Promise((resolve) => {
          const stop = () => { observer.disconnect(); clearTimeout(timer); resolve(); };
          const observer = new MutationObserver(() => { if (confirmed()) stop(); });
          const timer = setTimeout(stop, 3500);
          observer.observe(document.body, { subtree: true, childList: true, characterData: true });
        });
      }
      if (!confirmed()) throw Error('Chrome still shows the unsent message. The native selection was retained in the draft.');
      return { ok: true, nativeSelections };
    }
    const mode = adapter.submitMode || 'button_or_enter';
    if (mode === 'cmd_enter_or_button') {
      if (!(await tryClickSend(1800))) { dispatchEnter(true); await waitUntil(() => !stillHasPrompt(), 280); }
    } else if (mode === 'enter_or_button') {
      dispatchEnter(false);
      await waitUntil(() => !stillHasPrompt(), 300 + Math.floor(Math.random() * 401));
      if (stillHasPrompt()) await tryClickSend(1500);
    } else if (!(await tryClickSend(2400))) {
      dispatchEnter(false);
      await waitUntil(() => !stillHasPrompt(), 280);
    }
    if (stillHasPrompt()) await waitUntil(() => !stillHasPrompt(), 1400);
    return { ok: true, remainingTextLen: readInputText(el).length };
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  } finally {
    if (submission && globalThis.aexusCurrentSubmission === submission) delete globalThis.aexusCurrentSubmission;
  }
}

Object.assign(globalThis, {
  sleep,
  restoreRelayTabs,
  placeRelayTab,
  relayIsBusy,
  activateRelayTab,
  withRelayTabActivity,
  foldIdleRelayWindows,
  rememberRelayTabs,
  relayMarkers,
  ensureRelayWindow,
  relayPageUrl,
  createRelayTab,
  cleanupRelayTabs,
  waitForTabComplete,
  navigateRelayTab,
  closeRelayTab,
  officialBotUrl,
  openBotPage,
  onBotPage,
  mainWorldInjectAndSubmit,
});
