/**
 * Aexus Bot Chats Relay MV3 Service Worker — Zero-Allow Forever Chrome Transport.
 * Connects to Aexus Bot's local WebSocket bridge (default ws://127.0.0.1:19528/ext-ws,
 * configurable via chrome.storage.local wsPort/wsUrl/pairingToken) with mutual HMAC
 * challenge-response authentication, and manages AI tabs inside minimized background windows.
 */

const DEFAULT_WS_PORT = 19528;
const DEFAULT_WS_PATH = '/ext-ws';
const KEEPALIVE_ALARM = 'aexus-chats-relay-keepalive';

const relayState =
  globalThis.__aexusRelayState ||
  (globalThis.__aexusRelayState = {
    defaultWsPort: DEFAULT_WS_PORT,
    defaultWsPath: DEFAULT_WS_PATH,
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

relayState.defaultWsPort = DEFAULT_WS_PORT;
relayState.defaultWsPath = DEFAULT_WS_PATH;

const CONTENT_SCRIPT_BUNDLE = [
  'dom-to-markdown.js',
  'copilot-conversation.js',
  'content-research.js',
  'content-model-picker.js',
  'content-composer.js',
  'content.js',
];

async function nativeComposerOptions(tabId, params) {
  if (!relayState.managedTabIds.has(tabId)) throw Error('Use an Aexus relay tab to open the native picker.');
  const tab = await chrome.tabs.get(tabId);
  if (tab.url !== params.expectedPageUrl) throw Error('The provider changed conversations.');
  return withRelayTabActivity(tabId, async () => {
    await chrome.scripting.executeScript({ target: { tabId }, world: 'MAIN', files: ['composer-options.js'] });
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      world: 'MAIN',
      func: async (input) => {
        try {
          return { ok: true, options: await globalThis.aexusNativeComposer.query(input) };
        } catch (error) {
          return { ok: false, error: error.message };
        }
      },
      args: [params],
    });
    const result = results?.[0]?.result;
    if (!result?.ok) throw Error(result?.error || 'The native composer did not answer.');
    return result.options;
  });
}

async function sendTabOp(tabId, op, params = {}) {
  await restoreRelayTabs;
  if (!relayState.managedTabIds.has(tabId)) throw Error('The relay tab is no longer available.');
  if (op === 'composerOptions') return { ok: true, data: await nativeComposerOptions(tabId, params) };
  if (op === 'chatgptResearchPanel') return { ok: true, data: await chatGptResearchPanel(tabId, params.url) };
  if (op === 'grokReplyDocument') {
    await chrome.scripting.executeScript({ target: { tabId }, world: 'MAIN', files: ['grok-documents.js'] });
    const [result] = await chrome.scripting.executeScript({
      target: { tabId },
      world: 'MAIN',
      func: async (request) => {
        try {
          return { ok: true, data: await globalThis.aexusGrokReplyDocument(request) };
        } catch (error) {
          return { ok: false, error: error.message };
        }
      },
      args: [params],
    });
    if (!result?.result) throw Error('Grok 网页未返回文档。');
    return result.result;
  }
  if (op === 'injectAndSubmit' || op === 'injectAndSubmitNative') {
    if (relayState.pendingSubmissions.has(tabId)) throw Error('此网页仍在准备上一条消息。');
    const pending = { id: crypto.randomUUID(), stopped: false };
    relayState.pendingSubmissions.set(tabId, pending);
    try {
      return await withRelayTabActivity(
        tabId,
        async () => {
          if (pending.stopped) throw Error('发送已停止');
          if (params.accountId) {
            if (params.adapter?.id !== 'claude_code') throw Error('Account selection requires the Claude portal.');
            await chrome.scripting.executeScript({ target: { tabId }, world: 'MAIN', files: ['claude-account.js'] });
          }
          if (
            params.selections?.length ||
            params.adapter?.toolButtons?.some((tool) => tool.inlineComposerSelector && params.tools?.includes(tool.id))
          ) {
            await chrome.scripting.executeScript({ target: { tabId }, world: 'MAIN', files: ['composer-options.js'] });
          }
          if (pending.stopped) throw Error('发送已停止');
          await chrome.scripting.executeScript({ target: { tabId }, world: 'MAIN', files: ['dom-to-markdown.js'] });
          const results = await chrome.scripting.executeScript({
            target: { tabId },
            world: 'MAIN',
            func: mainWorldInjectAndSubmit,
            args: [{ ...params, nativeReceipt: op === 'injectAndSubmitNative', submissionId: pending.id }],
          });
          const out = results?.[0]?.result;
          return out?.ok === false ? { ok: false, error: out.error || '提交失败' } : { ok: true, data: out || { ok: true } };
        },
        params.singleSubmit ? 0 : 20
      );
    } finally {
      await pending.stopping;
      relayState.pendingSubmissions.delete(tabId);
    }
  }
  if (op === 'stopGenerating') {
    const pending = relayState.pendingSubmissions.get(tabId);
    if (pending) {
      pending.stopped = true;
      pending.stopping ??= (async () => {
        const [result] = await chrome.scripting.executeScript({
          target: { tabId },
          world: 'MAIN',
          func: (id) => {
            globalThis.aexusStoppedSubmissionId = id;
            const submission = globalThis.aexusCurrentSubmission;
            if (submission?.id !== id) return false;
            const beforeDispatch = !submission.dispatched;
            submission.controller.abort(Error('发送已停止'));
            return beforeDispatch;
          },
          args: [pending.id],
        });
        if (!result?.result || !relayState.managedTabIds.has(tabId)) return false;
        await chrome.tabs.remove(tabId);
        return true;
      })().catch(() => false);
      if (await pending.stopping) return { ok: true, data: { stopped: true, retired: true } };
    }
  }

  let lastErr = null;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      return await chrome.tabs.sendMessage(tabId, { op, params });
    } catch (err) {
      lastErr = err;
      const tab = await chrome.tabs.get(tabId).catch(() => null);
      if (!tab) throw new Error('Tab closed');
      const url = String(tab.url || '');
      if (
        op === 'inspectPage' &&
        /accounts\.google\.com|\/sign_in|\/login|auth\.openai\.com|accounts\.x\.ai/i.test(url)
      ) {
        return {
          ok: true,
          data: {
            url,
            title: tab.title || '',
            bodyText: '',
            hasTurnstile: false,
            hasInput: false,
            hasLoginPrompt: true,
            hasLoggedInMarker: false,
            hasLocalStorageAuth: false,
          },
        };
      }
      await chrome.scripting.executeScript({ target: { tabId }, files: CONTENT_SCRIPT_BUNDLE }).catch(() => {});
      await sleep(45 + attempt * 85);
    }
  }
  throw lastErr || new Error('Failed to communicate with tab');
}

async function updateResponseWatch(socket, protocolVersion, tabId, op, params) {
  if (op === 'stopResponseWatch') {
    if (relayState.responseWatches.get(tabId)?.id !== params.watchId) return { ok: true };
    relayState.responseWatches.delete(tabId);
    const stopped = await sendTabOp(tabId, op, params);
    await foldIdleRelayWindows();
    return stopped;
  }
  const watch = { socket, protocolVersion, id: params.watchId, provider: params.adapter?.id };
  relayState.responseWatches.set(tabId, watch);
  try {
    const result = await sendTabOp(tabId, op, params);
    if (!result?.ok) throw Error(result?.error || 'Chrome could not watch the reply');
    return result;
  } catch (error) {
    if (relayState.responseWatches.get(tabId) === watch) relayState.responseWatches.delete(tabId);
    throw error;
  }
}

async function confirmResearchRpc({ tabId, providerId, adapter } = {}) {
  const numericTabId = Number(tabId);
  if (!relayState.managedTabIds.has(numericTabId)) {
    return { ok: false, confirmed: false, error: 'The relay tab is no longer available.' };
  }
  const res = await withRelayTabActivity(
    numericTabId,
    () => sendTabOp(numericTabId, 'confirmResearch', { providerId, adapter: adapter || { id: providerId } }),
    20
  );
  if (!res?.ok) {
    return { ok: false, confirmed: false, error: res?.error || 'Failed to confirm research plan' };
  }
  const data = res.data || {};
  return {
    ok: true,
    confirmed: Boolean(data.confirmed),
    ...(data.label ? { label: data.label } : {}),
    ...(data.error ? { error: data.error } : {}),
  };
}

async function handleRpc(socket, contract, msg) {
  const { id, method, params = {} } = msg;
  const reply = (payload) => {
    if (socket === relayState.ws && socket.readyState === WebSocket.OPEN) {
      socket.send(
        JSON.stringify({
          id,
          ...payload,
          ...(msg.protocolVersion === undefined ? {} : { protocolVersion: contract.version }),
        })
      );
    }
  };

  try {
    await assertPrivilegedRelayAuth({ socket });
    if (msg.protocolVersion !== undefined && msg.protocolVersion !== contract.version) {
      throw Error('Unsupported Chrome relay protocol version.');
    }
    if (!Object.hasOwn(contract.methods, method)) throw Error(`Unknown RPC method: ${method}`);
    if (method === 'tabOp' && !Object.hasOwn(contract.tabOperations, params.op)) {
      throw Error('Unknown Chrome tab operation.');
    }
    if (method === 'botPage' && !Object.hasOwn(contract.botOperations, params.operation)) {
      throw Error('Unknown Chrome Bot operation.');
    }
    await restoreRelayTabs;
    let result;
    switch (method) {
      case 'ping':
        result = {
          ok: true,
          ts: Date.now(),
          wsUrl: await resolveWsUrl(),
          managedTabs: relayState.managedTabIds.size,
          relayWindows: (await relayMarkers()).length + relayState.overflowWindows.size,
        };
        break;
      case 'setConfig': {
        await saveWsConfig(params, { allowPairingToken: isSocketAuthenticated(socket) });
        reply({ ok: true, result: { ok: true } });
        setTimeout(() => {
          if (relayState.ws !== socket) return;
          socket.close();
          relayState.ws = null;
          void connectWs();
        }, 50);
        return;
      }
      case 'createTab':
        result = await createRelayTab(params.url || 'about:blank');
        break;
      case 'openBotPage':
        result = await openBotPage(params.provider, params.url);
        break;
      case 'botPage':
        result = await onBotPage(params);
        break;
      case 'navigateTab':
        result = await navigateRelayTab(Number(params.tabId), params.url, params);
        break;
      case 'closeTab':
        result = await closeRelayTab(Number(params.tabId));
        break;
      case 'cleanupTabs':
        result = await cleanupRelayTabs();
        break;
      case 'fetchImageDataUrl':
        result = await fetchImageDataUrl(params, { socket });
        break;
      case 'confirmResearch':
        result = await confirmResearchRpc(params);
        break;
      case 'getCookies':
        result = await handleGetCookies(params, { socket });
        break;
      case 'tabOp': {
        const tabId = Number(params.tabId);
        if (!relayState.managedTabIds.has(tabId)) throw Error('The relay tab is no longer available.');
        const run = () => sendTabOp(tabId, params.op, params.params || {});
        if (['startResponseWatch', 'stopResponseWatch'].includes(params.op)) {
          result = await updateResponseWatch(socket, contract.version, tabId, params.op, params.params || {});
        } else if (
          params.op === 'readModels' ||
          params.op === 'switchModel' ||
          params.op === 'readEfforts' ||
          params.op === 'switchEffort' ||
          params.op === 'toggleTool' ||
          params.op === 'grokReplyDocument' ||
          params.op === 'confirmResearch' ||
          (params.op === 'extractMeta' && params.params?.probeToolMenu)
        ) {
          result = await withRelayTabActivity(tabId, run, 20);
        } else {
          result = await run();
        }
        break;
      }
      case 'reloadExtension':
        reply({ ok: true, result: { reloading: true } });
        setTimeout(() => chrome.runtime.reload(), 150);
        return;
      default:
        throw new Error(`Unknown RPC method: ${method}`);
    }
    reply({ ok: true, result });
  } catch (err) {
    const code = err?.code === 'CHROME_RELAY_AUTH_REQUIRED' ? 'CHROME_RELAY_AUTH_REQUIRED' : 'CHROME_RELAY_OPERATION_FAILED';
    const message = err?.message || String(err);
    reply({ ok: false, error: msg.protocolVersion === undefined ? message : { code, message } });
  }
}

Object.assign(globalThis, {
  nativeComposerOptions,
  sendTabOp,
  updateResponseWatch,
  confirmResearchRpc,
  handleRpc,
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg?.type === 'responseUpdate') {
    const tabId = sender.tab?.id;
    const watch = relayState.responseWatches.get(tabId);
    const ok =
      sender.id === chrome.runtime.id &&
      sender.frameId === 0 &&
      relayState.managedTabIds.has(tabId) &&
      watch &&
      watch.id === msg.watchId &&
      watch.socket === relayState.ws &&
      isSocketAuthenticated(relayState.ws) &&
      relayState.ws?.readyState === WebSocket.OPEN;
    if (ok) relayState.ws.send(JSON.stringify({ ...msg, tabId, protocolVersion: watch.protocolVersion }));
    sendResponse({ ok });
    return false;
  }
  if (msg?.type === 'setWsConfig') {
    if (sender?.id !== chrome.runtime.id || sender?.tab) {
      sendResponse({ ok: false, error: 'Unauthorized setWsConfig sender' });
      return false;
    }
    (async () => {
      try {
        await saveWsConfig(msg, { allowPairingToken: true });
        try {
          relayState.ws?.close();
        } catch {}
        relayState.ws = null;
        await connectWs();
        sendResponse({ ok: true });
      } catch (err) {
        sendResponse({ ok: false, error: err?.message || String(err) });
      }
    })();
    return true;
  }
  return false;
});

chrome.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === KEEPALIVE_ALARM) {
    void connectWs();
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  relayState.overflowWindows.delete(tabId);
  relayState.responseWatches.delete(tabId);
  if (relayState.managedTabIds.delete(tabId)) {
    void rememberRelayTabs();
    if (relayState.ws?.readyState === WebSocket.OPEN && isSocketAuthenticated(relayState.ws)) {
      relayState.ws.send(JSON.stringify({ type: 'tabClosed', tabId }));
    }
  }
  for (const [url, id] of relayState.botTabs) if (id === tabId) relayState.botTabs.delete(url);
});

chrome.windows.onRemoved.addListener((winId) => {
  if (winId === relayState.relayWindowId) {
    relayState.relayWindowId = null;
  }
});

chrome.runtime.onStartup.addListener(connectWs);
chrome.runtime.onInstalled.addListener(connectWs);
void connectWs();
