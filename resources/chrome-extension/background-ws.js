/**
 * Aexus Bot Chats Relay — Mutual HMAC Challenge-Response WebSocket Transport.
 */

const __aexusWsState =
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

const WS_CHALLENGE_TIMEOUT_MS = 4000;
const WS_HEARTBEAT_MS = 18000;
const HEX_64_RE = /^[0-9a-f]{64}$/i;

const relayProtocolPromise = chrome.runtime?.getURL
  ? fetch(chrome.runtime.getURL('relay-protocol.json'))
      .then((response) => response.json())
      .catch(() => ({
        version: 1,
        implementation: 76,
        client: 'aexus-chats-chrome-extension',
        path: '/ext-ws',
        capabilities: ['responseWatch', 'responsePush', 'reuseBotTab', 'copilotConversation', 'cookieExport'],
        methods: {},
        tabOperations: {},
        botOperations: {},
      }))
  : Promise.resolve({
      version: 1,
      implementation: 76,
      client: 'aexus-chats-chrome-extension',
      path: '/ext-ws',
      capabilities: ['responseWatch', 'responsePush', 'reuseBotTab', 'copilotConversation', 'cookieExport'],
      methods: {},
      tabOperations: {},
      botOperations: {},
    });

function bytesToHex(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out;
}

function hexToBytes(hex) {
  if (typeof hex !== 'string' || !HEX_64_RE.test(hex)) return null;
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function randomHex32() {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return bytesToHex(bytes);
}

async function importPairingHmacKey(pairingToken) {
  const encoder = new TextEncoder();
  return await crypto.subtle.importKey(
    'raw',
    encoder.encode(pairingToken),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign', 'verify']
  );
}

async function signRelayChallenge(cryptoKey, serverNonce, clientNonce) {
  const encoder = new TextEncoder();
  const sig = await crypto.subtle.sign('HMAC', cryptoKey, encoder.encode(`client:${serverNonce}:${clientNonce}`));
  return bytesToHex(new Uint8Array(sig));
}

async function verifyRelayServerAck(cryptoKey, clientNonce, serverNonce, serverProofHex) {
  const proofBytes = hexToBytes(serverProofHex);
  if (!proofBytes) return false;
  const encoder = new TextEncoder();
  return await crypto.subtle.verify(
    'HMAC',
    cryptoKey,
    proofBytes,
    encoder.encode(`server:${clientNonce}:${serverNonce}`)
  );
}

function isSocketAuthenticated(socket) {
  return Boolean(socket && __aexusWsState.authenticatedSockets.has(socket));
}

async function resolveWsUrl() {
  const defaultPort = __aexusWsState.defaultWsPort || 19528;
  const defaultPath = __aexusWsState.defaultWsPath || '/ext-ws';
  try {
    const stored = await chrome.storage.local.get(['wsUrl', 'wsPort']);
    if (
      typeof stored.wsUrl === 'string' &&
      /^wss?:\/\/(127\.0\.0\.1|localhost)(:\d+)?\//i.test(stored.wsUrl)
    ) {
      return stored.wsUrl;
    }
    const port = Number(stored.wsPort);
    if (Number.isInteger(port) && port >= 1 && port <= 65535) {
      return `ws://127.0.0.1:${port}${defaultPath}`;
    }
  } catch {}
  return `ws://127.0.0.1:${defaultPort}${defaultPath}`;
}

async function saveWsConfig({ wsPort, wsUrl, pairingToken } = {}, { allowPairingToken = false } = {}) {
  const patch = {};
  if (wsUrl !== undefined) {
    if (wsUrl === null || wsUrl === '') {
      await chrome.storage.local.remove('wsUrl').catch(() => {});
    } else if (
      typeof wsUrl === 'string' &&
      /^wss?:\/\/(127\.0\.0\.1|localhost)(:\d+)?\//i.test(wsUrl)
    ) {
      patch.wsUrl = wsUrl;
    } else {
      throw new Error('Invalid wsUrl; must target localhost or 127.0.0.1');
    }
  }
  if (wsPort !== undefined) {
    if (wsPort === null || wsPort === '') {
      await chrome.storage.local.remove('wsPort').catch(() => {});
    } else {
      const port = Number(wsPort);
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        throw new Error('Invalid wsPort; must be 1..65535');
      }
      patch.wsPort = port;
    }
  }
  if (pairingToken !== undefined) {
    if (!allowPairingToken) {
      throw new Error('CHROME_RELAY_AUTH_REQUIRED: Pairing token cannot be updated over an unauthenticated channel');
    }
    if (pairingToken === null || pairingToken === '') {
      await chrome.storage.local.remove('pairingToken').catch(() => {});
    } else if (typeof pairingToken === 'string' && pairingToken.trim().length >= 32) {
      patch.pairingToken = pairingToken.trim();
    } else {
      throw new Error('Invalid pairingToken; must be at least 32 characters');
    }
  }
  if (Object.keys(patch).length > 0) {
    await chrome.storage.local.set(patch);
  }
}

function scheduleReconnect(delay = 2000) {
  clearTimeout(__aexusWsState.reconnectTimer);
  __aexusWsState.reconnectTimer = setTimeout(() => {
    void connectWs();
  }, delay);
}

async function handleWsAuthMessage(socket, contract, msg) {
  const sockState = __aexusWsState.socketStates.get(socket);
  if (!sockState) return false;

  if (msg?.type === 'challenge') {
    if (sockState.challenged || sockState.authenticated) return true;
    const serverNonce = typeof msg.serverNonce === 'string' ? msg.serverNonce.trim() : '';
    if (serverNonce.length < 32) {
      socket.close(1008, 'Invalid server challenge');
      return true;
    }
    sockState.challenged = true;
    const pairingToken = await globalThis.readStoredPairingToken();
    if (!pairingToken) {
      sockState.missingToken = true;
      socket.close(1008, 'CHROME_RELAY_AUTH_REQUIRED');
      return true;
    }
    try {
      const cryptoKey = await importPairingHmacKey(pairingToken);
      const clientNonce = randomHex32();
      const authProof = await signRelayChallenge(cryptoKey, serverNonce, clientNonce);
      sockState.serverNonce = serverNonce;
      sockState.clientNonce = clientNonce;
      sockState.cryptoKey = cryptoKey;

      const canExportCookies = Boolean(chrome.cookies?.getAll);
      const capabilities = Array.isArray(contract.capabilities)
        ? contract.capabilities.filter((cap) => cap !== 'cookieExport' || canExportCookies)
        : [];
      if (canExportCookies && !capabilities.includes('cookieExport')) {
        capabilities.push('cookieExport');
      }
      if (__aexusWsState.ws === socket && socket.readyState === WebSocket.OPEN) {
        socket.send(
          JSON.stringify({
            type: 'hello',
            client: contract.client,
            version: chrome.runtime?.getManifest?.()?.version || '1.2.81',
            protocolVersion: contract.version,
            implementation: contract.implementation || 76,
            capabilities,
            clientNonce,
            authProof,
          })
        );
      }
    } catch {
      socket.close(1008, 'Relay authentication error');
    }
    return true;
  }

  if (msg?.type === 'helloAck') {
    if (!sockState.challenged || sockState.authenticated || !sockState.cryptoKey) {
      socket.close(1008, 'Unexpected helloAck');
      return true;
    }
    const serverProof = typeof msg.serverProof === 'string' ? msg.serverProof.trim() : '';
    const verified = await verifyRelayServerAck(
      sockState.cryptoKey,
      sockState.clientNonce,
      sockState.serverNonce,
      serverProof
    ).catch(() => false);
    if (!verified) {
      socket.close(1008, 'CHROME_RELAY_AUTH_REQUIRED: Server proof mismatch');
      return true;
    }
    clearTimeout(sockState.handshakeTimer);
    sockState.authenticated = true;
    sockState.wasAuthenticated = true;
    __aexusWsState.authenticatedSockets.add(socket);

    clearInterval(__aexusWsState.pingTimer);
    __aexusWsState.pingTimer = setInterval(() => {
      if (__aexusWsState.ws === socket && socket.readyState === WebSocket.OPEN && isSocketAuthenticated(socket)) {
        socket.send(JSON.stringify({ type: 'heartbeat' }));
      }
    }, WS_HEARTBEAT_MS);
    return true;
  }

  return false;
}

async function connectWs() {
  if (__aexusWsState.connecting) return;
  if (
    __aexusWsState.ws &&
    (__aexusWsState.ws.readyState === WebSocket.OPEN || __aexusWsState.ws.readyState === WebSocket.CONNECTING)
  ) {
    return;
  }
  __aexusWsState.connecting = true;
  clearTimeout(__aexusWsState.reconnectTimer);

  let socket, contract;
  try {
    const [targetUrl, definition] = await Promise.all([resolveWsUrl(), relayProtocolPromise]);
    contract = definition;
    socket = new WebSocket(targetUrl);
    __aexusWsState.ws = socket;
  } catch {
    __aexusWsState.connecting = false;
    scheduleReconnect();
    return;
  }

  const sockState = {
    challenged: false,
    authenticated: false,
    wasAuthenticated: false,
    missingToken: false,
    serverNonce: '',
    clientNonce: '',
    cryptoKey: null,
    handshakeTimer: null,
  };
  __aexusWsState.socketStates.set(socket, sockState);

  socket.onopen = () => {
    if (__aexusWsState.ws !== socket) return socket.close();
    __aexusWsState.connecting = false;
    sockState.handshakeTimer = setTimeout(() => {
      if (!isSocketAuthenticated(socket)) {
        try {
          socket.close(1008, 'CHROME_RELAY_AUTH_REQUIRED: Mutual handshake timeout');
        } catch {}
      }
    }, WS_CHALLENGE_TIMEOUT_MS);
  };

  socket.onmessage = (event) => {
    if (__aexusWsState.ws !== socket) return;
    let msg;
    try {
      msg = JSON.parse(event.data);
    } catch {
      return;
    }
    if (msg?.type === 'challenge' || msg?.type === 'helloAck') {
      void handleWsAuthMessage(socket, contract, msg);
      return;
    }
    if (Number.isSafeInteger(msg?.id) && typeof msg?.method === 'string') {
      if (!isSocketAuthenticated(socket)) {
        if (socket.readyState === WebSocket.OPEN) {
          socket.send(
            JSON.stringify({
              id: msg.id,
              ok: false,
              ...(msg.protocolVersion === undefined ? {} : { protocolVersion: contract.version }),
              error: {
                code: 'CHROME_RELAY_AUTH_REQUIRED',
                message: 'Chrome relay mutual authentication required before executing RPCs',
              },
            })
          );
        }
        return;
      }
      if (typeof globalThis.handleRpc === 'function') {
        void globalThis.handleRpc(socket, contract, msg);
      }
    }
  };

  socket.onclose = (ev) => {
    clearTimeout(sockState.handshakeTimer);
    __aexusWsState.authenticatedSockets.delete(socket);
    for (const [tabId, watch] of __aexusWsState.responseWatches) {
      if (watch.socket !== socket) continue;
      __aexusWsState.responseWatches.delete(tabId);
      void chrome.tabs?.sendMessage?.(tabId, { op: 'stopResponseWatch', params: { watchId: watch.id } }).catch(() => {});
    }
    if (__aexusWsState.ws !== socket) return;
    __aexusWsState.connecting = false;
    clearInterval(__aexusWsState.pingTimer);
    __aexusWsState.ws = null;
    const authRejected = sockState.missingToken || ev?.code === 1008;
    scheduleReconnect(authRejected ? 5000 : sockState.wasAuthenticated ? 180 : 2000);
  };

  socket.onerror = () => {
    if (__aexusWsState.ws === socket) {
      try {
        socket.close();
      } catch {}
    }
  };
}

Object.assign(globalThis, {
  relayProtocolPromise,
  bytesToHex,
  hexToBytes,
  randomHex32,
  importPairingHmacKey,
  signRelayChallenge,
  verifyRelayServerAck,
  isSocketAuthenticated,
  handleWsAuthMessage,
  resolveWsUrl,
  saveWsConfig,
  scheduleReconnect,
  connectWs,
});
