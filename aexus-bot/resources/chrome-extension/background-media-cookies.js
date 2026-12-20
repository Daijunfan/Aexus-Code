/**
 * Aexus Bot Chats Relay — Hardened Image Fetching (SSRF Guard) & Cookie Export.
 */

const __aexusMediaState =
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

const MAX_FETCH_IMAGE_BYTES = 15 * 1024 * 1024;
const MIN_PAIRING_TOKEN_LEN = 32;

const ALLOWED_IMAGE_DOMAINS = [
  'chatgpt.com',
  'openai.com',
  'oaistatic.com',
  'oaiusercontent.com',
  'grok.com',
  'x.ai',
  'x.com',
  'twimg.com',
  'google.com',
  'googleusercontent.com',
  'gstatic.com',
  'ggpht.com',
  'claude.ai',
  'claude.com',
  'anthropic.com',
  'deepseek.com',
  'doubao.com',
  'bytedance.com',
  'byteimg.com',
  'ibytedtos.com',
  'qianwen.com',
  'qwen.ai',
  'alicdn.com',
  'aliyun.com',
  'aliyuncs.com',
  'kimi.com',
  'kimi.ai',
  'moonshot.cn',
  'perplexity.ai',
];

const ALLOWED_COOKIE_DOMAINS = [
  'chatgpt.com',
  'openai.com',
  'grok.com',
  'x.ai',
  'x.com',
  'gemini.google.com',
  'google.com',
  'googleusercontent.com',
  'cursor.com',
  'cursor.sh',
  'workos.com',
  'doubao.com',
  'bytedance.com',
  'qianwen.com',
  'tongyi.aliyun.com',
  'aliyun.com',
  'qwen.ai',
  'kimi.com',
  'kimi.ai',
  'moonshot.cn',
  'claude.ai',
  'claude.com',
  'anthropic.com',
  'deepseek.com',
  'chat.deepseek.com',
];

const SKIPPED_COOKIE_NAMES = new Set(['cf_clearance', '__cf_bm', '_cfuvid']);

function normalizeHostname(raw) {
  return String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.+$/, '');
}

function isBlockedOrIpHost(rawHost) {
  const host = normalizeHostname(rawHost);
  if (!host) return true;
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    return true;
  }
  // Reject all IPv6 literals (e.g. ::1, fe80::*, fc00::*, ::ffff:127.0.0.1)
  if (host.includes(':')) return true;
  // Reject dotted-quad, integer, octal, or hex IPv4 literals (covers 127.*, 10.*, 172.16-31.*, 192.168.*, 169.254.*, 0.0.0.0, and raw IPs)
  if (/^\d+(?:\.\d+){0,3}$/.test(host) || /^0x[0-9a-f]+$/i.test(host) || /\.[0-9]+$/.test(host)) {
    return true;
  }
  return false;
}

function isAllowedImageOrigin(rawHost) {
  const host = normalizeHostname(rawHost);
  if (!host || isBlockedOrIpHost(host) || !/^[a-z0-9.-]+$/.test(host)) return false;
  return ALLOWED_IMAGE_DOMAINS.some((allowed) => host === allowed || host.endsWith(`.${allowed}`));
}

function validateImageFetchUrl(rawUrl, tabId, managedTabs = __aexusMediaState.managedTabIds) {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) return { ok: false, error: 'Missing image URL' };

  if (trimmed.startsWith('blob:')) {
    const numericTabId = Number(tabId);
    if (!Number.isInteger(numericTabId) || !managedTabs.has(numericTabId)) {
      return { ok: false, error: 'Blob image URLs require an active managed relay tab' };
    }
    const inner = trimmed.slice(5);
    let innerUrl;
    try {
      innerUrl = new URL(inner);
    } catch {
      return { ok: false, error: 'Invalid blob image URL' };
    }
    if (innerUrl.protocol !== 'https:' || innerUrl.username || innerUrl.password || !isAllowedImageOrigin(innerUrl.hostname)) {
      return { ok: false, error: 'Untrusted blob image origin' };
    }
    return { ok: true, isBlob: true, href: trimmed };
  }

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: 'Invalid image URL' };
  }
  if (parsed.protocol !== 'https:') {
    return { ok: false, error: 'Only HTTPS provider image URLs are allowed' };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: 'Credentials in image URLs are not allowed' };
  }
  if (isBlockedOrIpHost(parsed.hostname)) {
    return { ok: false, error: 'Private, loopback, or IP-literal image hosts are blocked' };
  }
  if (!isAllowedImageOrigin(parsed.hostname)) {
    return { ok: false, error: 'Image host is not in the trusted provider/CDN allowlist' };
  }
  return { ok: true, isBlob: false, href: parsed.href };
}

async function readStoredPairingToken() {
  try {
    const stored = await chrome.storage?.local?.get?.(['pairingToken']);
    const token = typeof stored?.pairingToken === 'string' ? stored.pairingToken.trim() : '';
    return token.length >= MIN_PAIRING_TOKEN_LEN ? token : '';
  } catch {
    return '';
  }
}

async function assertPrivilegedRelayAuth(authOpts = {}) {
  const token = await readStoredPairingToken();
  if (!token) {
    const err = new Error('CHROME_RELAY_AUTH_REQUIRED: Extension pairing token is not configured');
    err.code = 'CHROME_RELAY_AUTH_REQUIRED';
    throw err;
  }
  const socket = authOpts?.socket !== undefined ? authOpts.socket : __aexusMediaState.ws;
  if (!socket || !__aexusMediaState.authenticatedSockets.has(socket)) {
    const err = new Error('CHROME_RELAY_AUTH_REQUIRED: Mutual helloAck verification required');
    err.code = 'CHROME_RELAY_AUTH_REQUIRED';
    throw err;
  }
}

function arrayBufferToBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  const chunkSize = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

function fallbackSniffImageMime(bytes, contentType = '') {
  if (bytes && bytes.length >= 4) {
    if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png';
    if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
    if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) return 'image/gif';
    if (
      bytes.length >= 12 &&
      bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
      bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
    ) {
      return 'image/webp';
    }
  }
  const ct = String(contentType || '').split(';')[0].trim().toLowerCase();
  return ct.startsWith('image/') ? ct : '';
}

const sniffImageMime = (bytes, contentType = '') =>
  globalThis.aexusRelayDom?.sniffImageMime
    ? globalThis.aexusRelayDom.sniffImageMime(bytes, contentType)
    : fallbackSniffImageMime(bytes, contentType);

async function fetchImageDataUrl({ url, tabId } = {}, authOpts = {}) {
  const check = validateImageFetchUrl(url, tabId, __aexusMediaState.managedTabIds);
  if (!check.ok) return { ok: false, error: check.error };

  try {
    await assertPrivilegedRelayAuth(authOpts);
  } catch (err) {
    return { ok: false, code: 'CHROME_RELAY_AUTH_REQUIRED', error: err?.message || String(err) };
  }

  // 1. Direct fetch in MV3 Service Worker with session cookies (strict redirect: 'error' prevents cookie leakage)
  if (!check.isBlob) {
    try {
      const response = await fetch(check.href, { credentials: 'include', redirect: 'error' });
      if (response.ok) {
        const buf = await response.arrayBuffer();
        if (buf.byteLength > 0 && buf.byteLength <= MAX_FETCH_IMAGE_BYTES) {
          const mimeType = sniffImageMime(new Uint8Array(buf.slice(0, 16)), response.headers?.get?.('content-type') || '');
          if (mimeType) {
            const base64 = arrayBufferToBase64(buf);
            return { ok: true, dataUrl: `data:${mimeType};base64,${base64}`, mimeType };
          }
        } else if (buf.byteLength > MAX_FETCH_IMAGE_BYTES) {
          return { ok: false, error: 'Image exceeds 15MB limit' };
        }
      }
    } catch {}
  }

  // 2. Fallback: fetch inside the managed tab context (for blob: URLs or Referer-bound provider CDNs)
  const numericTabId = Number(tabId);
  if (Number.isInteger(numericTabId) && __aexusMediaState.managedTabIds.has(numericTabId) && chrome.scripting?.executeScript) {
    try {
      const results = await chrome.scripting.executeScript({
        target: { tabId: numericTabId },
        world: 'MAIN',
        args: [check.href, MAX_FETCH_IMAGE_BYTES],
        func: async (targetUrl, maxBytes) => {
          try {
            const res = await fetch(targetUrl, { credentials: 'include', redirect: 'error' });
            if (!res.ok) return { ok: false, error: `HTTP ${res.status}` };
            const blob = await res.blob();
            if (!blob.size) return { ok: false, error: 'Empty image body' };
            if (blob.size > maxBytes) return { ok: false, error: 'Image exceeds 15MB limit' };
            const dataUrl = await new Promise((resolve, reject) => {
              const reader = new FileReader();
              reader.onload = () => resolve(String(reader.result || ''));
              reader.onerror = () => reject(new Error('FileReader failed'));
              reader.readAsDataURL(blob);
            });
            const mimeMatch = dataUrl.match(/^data:([^;]+);base64,/i);
            const mimeType = (mimeMatch?.[1] || blob.type || '').toLowerCase();
            if (!mimeType.startsWith('image/')) return { ok: false, error: 'Not an image response' };
            return { ok: true, dataUrl, mimeType };
          } catch (err) {
            return { ok: false, error: err?.message || String(err) };
          }
        },
      });
      const out = results?.[0]?.result;
      if (out?.ok && out.dataUrl) return out;
      if (out?.error) return { ok: false, error: out.error };
    } catch (err) {
      return { ok: false, error: err?.message || String(err) };
    }
  }

  return { ok: false, error: 'Image URL is unreachable' };
}

function normalizeCookieDomain(raw) {
  return String(raw || '').trim().toLowerCase().replace(/^\.+/, '').replace(/\.+$/, '');
}

function isAllowedCookieDomain(domain) {
  if (!domain || !/^[a-z0-9.-]+$/.test(domain)) return false;
  return ALLOWED_COOKIE_DOMAINS.some((allowed) => domain === allowed || domain.endsWith(`.${allowed}`));
}

async function handleGetCookies({ domains } = {}, authOpts = {}) {
  await assertPrivilegedRelayAuth(authOpts);
  if (!chrome.cookies?.getAll) {
    throw new Error('Chrome cookies API is unavailable; reload the extension.');
  }
  const safeDomains = [];
  const seenDomains = new Set();
  for (const raw of Array.isArray(domains) ? domains : []) {
    const normalized = normalizeCookieDomain(raw);
    if (!isAllowedCookieDomain(normalized) || seenDomains.has(normalized)) continue;
    seenDomains.add(normalized);
    safeDomains.push(normalized);
  }

  const cookies = [];
  const seenKeys = new Set();
  const absorbCookies = (list) => {
    for (const c of list || []) {
      if (!c || typeof c.name !== 'string' || SKIPPED_COOKIE_NAMES.has(c.name)) continue;
      if (!isAllowedCookieDomain(normalizeCookieDomain(c.domain))) continue;
      const key = `${c.domain}|${c.path}|${c.name}`;
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      cookies.push({
        name: c.name,
        value: c.value,
        domain: c.domain,
        path: c.path,
        secure: Boolean(c.secure),
        httpOnly: Boolean(c.httpOnly),
        sameSite: String(c.sameSite || 'unspecified'),
        ...(typeof c.expirationDate === 'number' ? { expirationDate: c.expirationDate } : {}),
        hostOnly: Boolean(c.hostOnly),
        session: Boolean(c.session),
      });
    }
  };
  for (const domain of safeDomains) {
    absorbCookies(await chrome.cookies.getAll({ domain }).catch(() => []));
    absorbCookies(await chrome.cookies.getAll({ url: `https://${domain}/` }).catch(() => []));
  }
  const localStorageOut = {};
  if (safeDomains.some((d) => d === 'deepseek.com' || d === 'chat.deepseek.com') && chrome.tabs?.query) {
    try {
      const dsTabs = await chrome.tabs.query({ url: 'https://chat.deepseek.com/*' });
      let tabId = dsTabs?.[0]?.id;
      let tempTabId = null;
      if (tabId == null && typeof globalThis.createRelayTab === 'function') {
        const created = await globalThis.createRelayTab('https://chat.deepseek.com/');
        tempTabId = created?.tabId ?? null;
        tabId = tempTabId;
        if (tabId != null && typeof globalThis.waitForTabComplete === 'function') {
          await globalThis.waitForTabComplete(tabId, 4500);
        }
      }
      if (tabId != null && chrome.scripting?.executeScript) {
        const res = await chrome.scripting
          .executeScript({
            target: { tabId },
            func: () => {
              try {
                return localStorage.getItem('userToken') || '';
              } catch {
                return '';
              }
            },
          })
          .catch(() => []);
        const val = res?.[0]?.result;
        if (typeof val === 'string' && val.trim()) {
          localStorageOut.userToken = val.trim();
        }
      }
      if (tempTabId != null && typeof globalThis.closeRelayTab === 'function') {
        await globalThis.closeRelayTab(tempTabId).catch(() => {});
      }
    } catch {}
  }
  return {
    cookies,
    count: cookies.length,
    ...(Object.keys(localStorageOut).length ? { localStorage: localStorageOut } : {}),
  };
}

Object.assign(globalThis, {
  MAX_FETCH_IMAGE_BYTES,
  ALLOWED_IMAGE_DOMAINS,
  ALLOWED_COOKIE_DOMAINS,
  isBlockedOrIpHost,
  isAllowedImageOrigin,
  validateImageFetchUrl,
  readStoredPairingToken,
  assertPrivilegedRelayAuth,
  fetchImageDataUrl,
  normalizeCookieDomain,
  isAllowedCookieDomain,
  handleGetCookies,
});
