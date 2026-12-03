'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const MIME_TYPES = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.cjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.wasm': 'application/wasm',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
});

function getMimeType(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  return MIME_TYPES[ext] || 'application/octet-stream';
}

function defaultThemeCss(themeKind) {
  const isLight = themeKind === 'light';
  const bg = isLight ? '#ffffff' : '#1e1e1e';
  const fg = isLight ? '#1f1f1f' : '#cccccc';
  const sideBg = isLight ? '#f3f3f3' : '#252526';
  const inputBg = isLight ? '#ffffff' : '#3c3c3c';
  const border = isLight ? '#e5e5e5' : '#3c3c3c';
  const accent = isLight ? '#005fb8' : '#007acc';
  return `:root{--vscode-editor-background:${bg};--vscode-foreground:${fg};--vscode-editor-foreground:${fg};--vscode-sideBar-background:${sideBg};--vscode-input-background:${inputBg};--vscode-input-foreground:${fg};--vscode-panel-border:${border};--vscode-focusBorder:${accent};--vscode-button-background:${accent};--vscode-button-foreground:#ffffff;--vscode-font-family:-apple-system,BlinkMacSystemFont,sans-serif;--vscode-font-size:13px;}html,body{background-color:var(--vscode-editor-background);color:var(--vscode-foreground);margin:0;padding:0;}`;
}

// The WKWebView JSON bridge must preserve the typed bytes used by the extension's RPC codec.
function encodeWebviewBytes(_key, value) {
  const bytes = ArrayBuffer.isView(value)
    ? new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
    : value instanceof ArrayBuffer ? new Uint8Array(value) : null;
  if (!bytes) return value;
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  }
  return { __aexusU8B64: btoa(binary) };
}

function buildInitialStateJsExpr(persistedStateJson) {
  if (!persistedStateJson || typeof persistedStateJson !== 'string') return 'undefined';
  const trimmed = persistedStateJson.trim();
  if (!trimmed || trimmed === 'undefined') return 'undefined';
  try {
    JSON.parse(trimmed);
    const safeLit = JSON.stringify(trimmed)
      .replace(/\u2028/g, '\\u2028')
      .replace(/\u2029/g, '\\u2029')
      .replace(/<\//g, '<\\/');
    return `JSON.parse(${safeLit})`;
  } catch (_) {
    return 'undefined';
  }
}

function buildFallbackBootstrap(webviewId, themeKind, persistedStateJson) {
  const themeClass = themeKind === 'light' ? 'vscode-light' : 'vscode-dark';
  const safeId = JSON.stringify(String(webviewId));
  const initStateExpr = buildInitialStateJsExpr(persistedStateJson);
  return `(function(){var _seq=0;function _reviveU8(v){if(!v||typeof v!=='object')return v;if(typeof v.__aexusU8B64==='string'){var bin=atob(v.__aexusU8B64);var arr=new Uint8Array(bin.length);for(var i=0;i<bin.length;i++)arr[i]=bin.charCodeAt(i);return arr;}if(Array.isArray(v)){for(var j=0;j<v.length;j++)v[j]=_reviveU8(v[j]);return v;}var ks=Object.keys(v);for(var k=0;k<ks.length;k++)v[ks[k]]=_reviveU8(v[ks[k]]);return v;}if(typeof window.__aexusDeliverHostMessage==='function'&&!window.__aexusDeliverHostMessage.__u8Wrapped){var _origDeliver=window.__aexusDeliverHostMessage;var _wrappedDeliver=function(jsonStr){var data=typeof jsonStr==='string'?JSON.parse(jsonStr):jsonStr;_origDeliver(_reviveU8(data));};_wrappedDeliver.__u8Wrapped=true;window.__aexusDeliverHostMessage=_wrappedDeliver;window.__aexusDispatchMessage=_wrappedDeliver;}if(!JSON.__aexusFifoWrapped){var _origStringify=JSON.stringify;JSON.stringify=function(val,rep,sp){if(val&&typeof val==='object'&&!Array.isArray(val)&&val.type==='postMessage'&&Object.prototype.hasOwnProperty.call(val,'payload')&&!(val.payload&&typeof val.payload.__aexusFifoSeq==='number')){var keys=Object.keys(val);if(keys.length===2){return _origStringify.call(JSON,{type:'postMessage',payload:{__aexusFifoSeq:++_seq,__aexusPayload:val.payload}},(${encodeWebviewBytes}),sp);}}return _origStringify.call(JSON,val,rep,sp);};JSON.__aexusFifoWrapped=true;}if(typeof window.acquireVsCodeApi!=='function'){var _s=${initStateExpr},_api=null;window.acquireVsCodeApi=function(){if(_api)return _api;_api={postMessage:function(m){try{if(window.webkit&&window.webkit.messageHandlers&&window.webkit.messageHandlers.aexusVscode){window.webkit.messageHandlers.aexusVscode.postMessage(JSON.stringify({type:'postMessage',payload:m}));}else if(window.webkit&&window.webkit.messageHandlers&&window.webkit.messageHandlers.aexusBridge){window.webkit.messageHandlers.aexusBridge.postMessage(JSON.stringify({type:'webview.postMessage',webviewId:${safeId},message:{__aexusFifoSeq:++_seq,__aexusPayload:m}}));}}catch(_){}},getState:function(){return _s;},setState:function(st){_s=st;try{if(window.webkit&&window.webkit.messageHandlers&&window.webkit.messageHandlers.aexusVscode){window.webkit.messageHandlers.aexusVscode.postMessage(JSON.stringify({type:'setState',payload:st===undefined?null:st}));}}catch(_){}return st;}};return _api;};}function _applyCls(){if(document.body&&!document.body.classList.contains('vscode-dark')&&!document.body.classList.contains('vscode-light')){document.body.classList.add('${themeClass}');document.body.setAttribute('data-vscode-theme-kind','${themeClass}');}}if(document.readyState==='loading'){document.addEventListener('DOMContentLoaded',_applyCls);}else{_applyCls();}})();`;
}

const CSP_META_RE = /<meta\b[^>]*http-equiv\s*=\s*(?:"Content-Security-Policy"|'Content-Security-Policy'|Content-Security-Policy)\b[^>]*>/gi;

function extractMetaContentAttr(metaTag) {
  const dq = /\bcontent\s*=\s*"([^"]*)"/i.exec(metaTag);
  if (dq) return { quote: '"', value: dq[1], fullMatch: dq[0] };
  const sq = /\bcontent\s*=\s*'([^']*)'/i.exec(metaTag);
  if (sq) return { quote: "'", value: sq[1], fullMatch: sq[0] };
  return null;
}

function extractCspNonces(html) {
  let scriptNonce = null;
  let styleNonce = null;
  let match;
  CSP_META_RE.lastIndex = 0;
  while ((match = CSP_META_RE.exec(html)) !== null) {
    const attr = extractMetaContentAttr(match[0]);
    if (!attr) continue;
    const directives = attr.value.split(';');
    for (const rawDir of directives) {
      const dir = rawDir.trim();
      if (!dir) continue;
      const nonceMatch = /'nonce-([^']+)'/i.exec(dir);
      if (!nonceMatch) continue;
      if (/^script-src\b/i.test(dir) && !scriptNonce) scriptNonce = nonceMatch[1];
      else if (/^style-src\b/i.test(dir) && !styleNonce) styleNonce = nonceMatch[1];
      else if (/^default-src\b/i.test(dir)) {
        if (!scriptNonce) scriptNonce = nonceMatch[1];
        if (!styleNonce) styleNonce = nonceMatch[1];
      }
    }
  }
  return { scriptNonce, styleNonce };
}

function appendTokens(dirBody, extraTokens) {
  const baseTokens = String(dirBody || '')
    .split(/\s+/)
    .filter((tok) => tok && tok.toLowerCase() !== "'none'");
  const existing = new Set(baseTokens);
  const merged = baseTokens.slice();
  for (const tok of extraTokens) {
    if (tok && !existing.has(tok)) {
      existing.add(tok);
      merged.push(tok);
    }
  }
  return merged.join(' ');
}

function relaxCspPolicyContent(policy, origin) {
  const parts = policy.split(';').map((s) => s.trim()).filter(Boolean);
  if (parts.length === 0) return policy;
  const seen = new Set();
  const rewritten = parts.map((part) => {
    const sp = part.search(/\s/);
    const name = (sp < 0 ? part : part.slice(0, sp)).toLowerCase();
    const rest = sp < 0 ? '' : part.slice(sp + 1).trim();
    seen.add(name);
    switch (name) {
      case 'script-src':
      case 'script-src-elem': {
        const hasNonceOrHash = /'(?:nonce-|sha(?:256|384|512)-)/i.test(rest);
        const extras = [origin, 'http://127.0.0.1:*', 'http://localhost:*', "'wasm-unsafe-eval'", 'blob:'];
        if (!hasNonceOrHash) extras.push("'unsafe-inline'");
        return `${name} ${appendTokens(rest, extras)}`;
      }
      case 'style-src':
      case 'style-src-elem': {
        const hasNonceOrHash = /'(?:nonce-|sha(?:256|384|512)-)/i.test(rest);
        const extras = [origin, 'http://127.0.0.1:*', 'http://localhost:*'];
        if (!hasNonceOrHash) extras.push("'unsafe-inline'");
        return `${name} ${appendTokens(rest, extras)}`;
      }
      case 'connect-src':
        return `${name} ${appendTokens(rest, [origin, 'http://127.0.0.1:*', 'http://localhost:*', 'ws://127.0.0.1:*', 'ws://localhost:*', 'https:', 'wss:', 'data:', 'blob:'])}`;
      case 'img-src':
        return `${name} ${appendTokens(rest, [origin, 'http://127.0.0.1:*', 'http://localhost:*', 'data:', 'blob:', 'https:'])}`;
      case 'font-src':
        return `${name} ${appendTokens(rest, [origin, 'http://127.0.0.1:*', 'http://localhost:*', 'data:', 'https:'])}`;
      case 'media-src':
        return `${name} ${appendTokens(rest, [origin, 'http://127.0.0.1:*', 'data:', 'blob:'])}`;
      case 'frame-src':
      case 'child-src':
        return `${name} ${appendTokens(rest, [origin, 'http://127.0.0.1:*', 'http://localhost:*', 'blob:', 'data:'])}`;
      case 'worker-src':
        return `${name} ${appendTokens(rest, [origin, 'http://127.0.0.1:*', 'blob:'])}`;
      default:
        return part;
    }
  });
  if (seen.has('default-src')) {
    if (!seen.has('connect-src')) {
      rewritten.push(`connect-src 'self' ${origin} http://127.0.0.1:* http://localhost:* ws://127.0.0.1:* ws://localhost:* https: wss: data: blob:`);
    }
    if (!seen.has('style-src')) {
      rewritten.push(`style-src 'self' ${origin} 'unsafe-inline'`);
    }
    if (!seen.has('img-src')) {
      rewritten.push(`img-src 'self' ${origin} http://127.0.0.1:* data: blob: https:`);
    }
    if (!seen.has('font-src')) {
      rewritten.push(`font-src 'self' ${origin} http://127.0.0.1:* data: https:`);
    }
    if (!seen.has('frame-src')) {
      rewritten.push(`frame-src 'self' ${origin} http://127.0.0.1:* http://localhost:* blob: data:`);
    }
    if (!seen.has('worker-src')) {
      rewritten.push(`worker-src 'self' ${origin} blob:`);
    }
  }
  return rewritten.join('; ');
}

function relaxCspMetaTags(html, origin) {
  if (!origin) return html;
  CSP_META_RE.lastIndex = 0;
  return html.replace(CSP_META_RE, (metaTag) => {
    const attr = extractMetaContentAttr(metaTag);
    if (!attr) return metaTag;
    const updated = relaxCspPolicyContent(attr.value, origin);
    const safeVal = attr.quote === '"' ? updated.replace(/"/g, '&quot;') : updated;
    return metaTag.replace(attr.fullMatch, `content=${attr.quote}${safeVal}${attr.quote}`);
  });
}

const CHATGPT_ICON_URL = `data:image/png;base64,${fs.readFileSync(path.join(__dirname, 'chatgpt-icon.png')).toString('base64')}`;
const PI_BRAND_CSS = `
  .model-brand-avatar {
    background: transparent !important;
    border-radius: 0 !important;
    box-shadow: none !important;
  }
  .model-brand-avatar > svg { width: 82%; height: 82%; fill: var(--vscode-foreground); }
  .model-brand-avatar[title="Anthropic"] > svg { fill: #d97757; }
  .model-brand-avatar[title="Google"] > svg { fill: #4285f4; }
  .model-brand-avatar[title="OpenAI"] {
    background: center / contain no-repeat url("${CHATGPT_ICON_URL}") !important;
  }
  .model-brand-avatar[title="OpenAI"] > svg { display: none; }
`;
// WebKit can pause the iframe's opacity transition while its window is hidden.
const ANTIGRAVITY_PANEL_CSS = '#jetski-frame { transition: none !important; }';
// The native model picker reads this limit when it switches from the effort slider to its list.
const CODEX_PANEL_CSS = `
  @media (max-height: 460px) {
    [data-model-picker-view="advanced"] {
      --app-menu-max-height: min(160px, 38dvh);
    }
    [data-model-picker-view="advanced"] ::-webkit-scrollbar {
      width: 8px;
    }
    [data-model-picker-view="advanced"] ::-webkit-scrollbar-thumb {
      background: var(--vscode-scrollbarSlider-background, #7778);
      border: 2px solid transparent;
      border-radius: 4px;
      background-clip: padding-box;
    }
    .select-none[role="status"][aria-live="polite"] > [class^="_container_"] [class^="_surface_"] {
      padding: 8px 10px;
      gap: 6px;
    }
    .select-none[role="status"][aria-live="polite"] > [class^="_container_"] [class^="_body_"] {
      flex-direction: row;
      align-items: flex-start;
      gap: 6px;
    }
    .select-none[role="status"][aria-live="polite"] > [class^="_container_"] [class^="_visual_"] {
      width: 16px;
      min-height: 20px;
    }
  }
`;

function injectHtmlBootstrap(rawHtml, webviewId, themeKind, bootstrapSrc, extensionId, origin, persistedStateJson) {
  const raw = String(rawHtml || '');
  const { scriptNonce, styleNonce } = extractCspNonces(raw);
  const html = relaxCspMetaTags(raw, origin);
  const scriptNonceAttr = scriptNonce ? ` nonce="${scriptNonce}"` : '';
  const styleNonceAttr = styleNonce ? ` nonce="${styleNonce}"` : '';
  let extensionCss = '';
  if (extensionId === 'yesho.pi-coding-agent-vscode') extensionCss = PI_BRAND_CSS;
  if (extensionId === 'google.google-antigravity') extensionCss = ANTIGRAVITY_PANEL_CSS;
  if (extensionId === 'openai.chatgpt') extensionCss = CODEX_PANEL_CSS;
  const styleTag = `<style id="aexus-theme-fallback"${styleNonceAttr}>${defaultThemeCss(themeKind)}${extensionCss}</style>`;
  const scriptTag = bootstrapSrc
    ? `<script id="aexus-vscode-bootstrap" src="${bootstrapSrc}"${scriptNonceAttr}></script>`
    : `<script id="aexus-vscode-bootstrap"${scriptNonceAttr}>${buildFallbackBootstrap(webviewId, themeKind, persistedStateJson)}</script>`;
  const injection = `${styleTag}${scriptTag}`;

  if (/<head[^>]*>/i.test(html)) {
    return html.replace(/<head[^>]*>/i, (match) => `${match}${injection}`);
  }
  if (/<html[^>]*>/i.test(html)) {
    return html.replace(/<html[^>]*>/i, (match) => `${match}<head>${injection}</head>`);
  }
  return `<!DOCTYPE html><html><head><meta charset="utf-8">${injection}</head><body class="${themeKind === 'light' ? 'vscode-light' : 'vscode-dark'}">${html}</body></html>`;
}

function encodeFsPathSegments(absPath) {
  const normalized = path.resolve(absPath).replace(/\\/g, '/');
  const trimmed = normalized.startsWith('/') ? normalized.slice(1) : normalized;
  return trimmed.split('/').map((seg) => encodeURIComponent(seg)).join('/');
}

class AssetServer {
  constructor() {
    this.token = crypto.randomBytes(16).toString('hex');
    this.port = 0;
    this.themeKind = 'dark';
    this._server = null;
    this._webviews = new Map(); // webviewId -> { html, roots: Set<string> }
    this._globalRoots = new Set(); // canonicalized extension roots
  }

  get origin() {
    return `http://127.0.0.1:${this.port}`;
  }

  setThemeKind(themeKind) {
    this.themeKind = themeKind === 'light' ? 'light' : 'dark';
  }

  addAllowedRoot(dirPath) {
    if (!dirPath) return;
    try {
      const real = fs.realpathSync(dirPath);
      this._globalRoots.add(real);
    } catch (_) {
      this._globalRoots.add(path.resolve(dirPath));
    }
  }

  registerWebview(webviewId, localResourceRoots = [], extensionId = '') {
    const roots = new Set();
    for (const r of localResourceRoots) {
      const p = typeof r === 'string' ? r : (r && r.fsPath ? r.fsPath : '');
      if (!p) continue;
      try {
        roots.add(fs.realpathSync(p));
      } catch (_) {
        roots.add(path.resolve(p));
      }
    }
    const existing = this._webviews.get(webviewId);
    if (existing) {
      for (const r of roots) existing.roots.add(r);
      if (extensionId && !existing.extensionId) existing.extensionId = extensionId.toLowerCase();
      return existing;
    }
    const entry = {
      html: '',
      rev: 0,
      persistedStateJson: null,
      roots,
      extensionId: extensionId ? extensionId.toLowerCase() : '',
    };
    this._webviews.set(webviewId, entry);
    return entry;
  }

  updateWebviewRoots(webviewId, localResourceRoots = []) {
    const entry = this.registerWebview(webviewId, localResourceRoots);
    return entry;
  }

  setWebviewState(webviewId, stateJson) {
    const entry = this._webviews.get(webviewId);
    if (entry) {
      entry.persistedStateJson = typeof stateJson === 'string' ? stateJson : null;
    }
  }

  setWebviewHtml(webviewId, html) {
    const entry = this.registerWebview(webviewId);
    const nextHtml = String(html || '');
    if (entry.html !== nextHtml || entry.rev === 0) {
      entry.rev = (entry.rev || 0) + 1;
    }
    entry.html = nextHtml;
    return this.getWebviewHtmlUrl(webviewId);
  }

  disposeWebview(webviewId) {
    this._webviews.delete(webviewId);
  }

  getWebviewHtmlUrl(webviewId) {
    const entry = this._webviews.get(webviewId);
    const revSuffix = entry && entry.rev > 0 ? `?v=${entry.rev}` : '';
    return `${this.origin}/webview/${this.token}/${encodeURIComponent(webviewId)}/index.html${revSuffix}`;
  }

  toWebviewUrl(fsPath) {
    return `${this.origin}/fs/${this.token}/${encodeFsPathSegments(fsPath)}`;
  }

  _isPathAllowed(realTarget) {
    const checkSet = (roots) => {
      for (const root of roots) {
        if (realTarget === root) return true;
        const prefix = root.endsWith(path.sep) ? root : root + path.sep;
        if (realTarget.startsWith(prefix)) return true;
      }
      return false;
    };
    if (checkSet(this._globalRoots)) return true;
    for (const entry of this._webviews.values()) {
      if (checkSet(entry.roots)) return true;
    }
    return false;
  }

  async start() {
    if (this._server) return { port: this.port, token: this.token };
    this._server = http.createServer((req, res) => this._handleRequest(req, res));
    await new Promise((resolve, reject) => {
      this._server.once('error', reject);
      this._server.listen(0, '127.0.0.1', () => {
        const addr = this._server.address();
        this.port = addr && typeof addr === 'object' ? addr.port : 0;
        resolve();
      });
    });
    return { port: this.port, token: this.token };
  }

  async close() {
    if (!this._server) return;
    const srv = this._server;
    this._server = null;
    await new Promise((resolve) => {
      srv.close(() => resolve());
      if (typeof srv.closeAllConnections === 'function') {
        srv.closeAllConnections();
      }
    });
  }

  _handleRequest(req, res) {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', '*');

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405);
      res.end('Method Not Allowed');
      return;
    }

    let urlObj;
    try {
      urlObj = new URL(req.url || '/', `http://127.0.0.1:${this.port}`);
    } catch (_) {
      res.writeHead(400);
      res.end('Bad Request');
      return;
    }

    const pathname = urlObj.pathname || '/';
    const webviewPrefix = `/webview/${this.token}/`;
    const fsPrefix = `/fs/${this.token}/`;

    if (pathname.startsWith(webviewPrefix)) {
      const rest = pathname.slice(webviewPrefix.length);
      const slashIdx = rest.indexOf('/');
      const rawId = slashIdx >= 0 ? rest.slice(0, slashIdx) : rest;
      const rawSubpath = slashIdx >= 0 ? rest.slice(slashIdx) : '';
      let webviewId;
      try {
        webviewId = decodeURIComponent(rawId);
      } catch (_) {
        res.writeHead(400);
        res.end('Bad webviewId');
        return;
      }
      const entry = this._webviews.get(webviewId);
      if (!entry) {
        res.writeHead(404);
        res.end('Webview Not Found');
        return;
      }

      if (rawSubpath === '/__aexus_bootstrap.js') {
        const js = buildFallbackBootstrap(webviewId, this.themeKind, entry.persistedStateJson);
        const buf = Buffer.from(js, 'utf8');
        res.writeHead(200, {
          'Content-Type': 'application/javascript; charset=utf-8',
          'Content-Length': buf.length,
          'Cache-Control': 'no-store',
        });
        if (req.method === 'HEAD') {
          res.end();
        } else {
          res.end(buf);
        }
        return;
      }

      if (rawSubpath === '' || rawSubpath === '/' || rawSubpath === '/index.html') {
        const bootstrapSrc = `${this.origin}/webview/${this.token}/${encodeURIComponent(webviewId)}/__aexus_bootstrap.js`;
        const body = injectHtmlBootstrap(
          entry.html,
          webviewId,
          this.themeKind,
          bootstrapSrc,
          entry.extensionId,
          this.origin,
          entry.persistedStateJson,
        );
        const buf = Buffer.from(body, 'utf8');
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Length': buf.length,
          'Cache-Control': 'no-store',
        });
        if (req.method === 'HEAD') {
          res.end();
        } else {
          res.end(buf);
        }
        return;
      }

      let decodedSubpath;
      try {
        decodedSubpath = decodeURIComponent(rawSubpath);
      } catch (_) {
        res.writeHead(400);
        res.end('Invalid path encoding');
        return;
      }
      if (decodedSubpath.includes('\0') || decodedSubpath.split('/').some((seg) => seg === '..')) {
        res.writeHead(403);
        res.end('Forbidden');
        return;
      }
      const relSub = decodedSubpath.replace(/^\/+/, '');
      const resolvedFile = this._resolveWebviewSubpath(entry, relSub);
      if (!resolvedFile) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Not Found');
        return;
      }
      this._serveFile(req, res, resolvedFile);
      return;
    }

    if (pathname.startsWith(fsPrefix)) {
      const rest = pathname.slice(fsPrefix.length);
      let decoded;
      try {
        decoded = decodeURIComponent(rest);
      } catch (_) {
        res.writeHead(400);
        res.end('Invalid path encoding');
        return;
      }
      const absPath = decoded.startsWith('/') ? decoded : '/' + decoded;
      let realTarget;
      try {
        realTarget = fs.realpathSync(absPath);
      } catch (_) {
        res.writeHead(404);
        res.end('Not Found');
        return;
      }

      if (!this._isPathAllowed(realTarget)) {
        res.writeHead(403);
        res.end('Forbidden');
        return;
      }

      this._serveFile(req, res, realTarget);
      return;
    }

    res.writeHead(403);
    res.end('Forbidden');
  }

  _resolveWebviewSubpath(entry, relSub) {
    if (!relSub) return null;
    const candidateRoots = [];
    const seen = new Set();
    const pushRoot = (r) => {
      if (!r || seen.has(r)) return;
      seen.add(r);
      candidateRoots.push(r);
    };
    const commonSubdirs = ['webview', 'dist', 'media', 'out', 'resources'];
    for (const r of entry.roots) {
      pushRoot(r);
      for (const sub of commonSubdirs) {
        pushRoot(path.join(r, sub));
      }
    }
    for (const r of this._globalRoots) {
      pushRoot(r);
      for (const sub of commonSubdirs) {
        pushRoot(path.join(r, sub));
      }
    }

    for (const root of candidateRoots) {
      let realRoot;
      try {
        realRoot = fs.realpathSync(root);
      } catch (_) {
        continue;
      }
      const candidate = path.resolve(realRoot, relSub);
      const prefix = realRoot.endsWith(path.sep) ? realRoot : realRoot + path.sep;
      if (candidate !== realRoot && !candidate.startsWith(prefix)) {
        continue;
      }
      let realTarget;
      try {
        realTarget = fs.realpathSync(candidate);
      } catch (_) {
        continue;
      }
      if (realTarget !== realRoot && !realTarget.startsWith(prefix)) {
        continue;
      }
      if (!this._isPathAllowed(realTarget)) {
        continue;
      }
      try {
        if (fs.statSync(realTarget).isFile()) {
          return realTarget;
        }
      } catch (_) {
        continue;
      }
    }
    return null;
  }

  _serveFile(req, res, realTarget) {
    let stat;
    try {
      stat = fs.statSync(realTarget);
    } catch (_) {
      res.writeHead(404);
      res.end('Not Found');
      return;
    }
    if (!stat.isFile()) {
      res.writeHead(404);
      res.end('Not a File');
      return;
    }

    const mime = getMimeType(realTarget);
    const totalSize = stat.size;
    const rangeHeader = req.headers.range;

    if (rangeHeader && typeof rangeHeader === 'string' && rangeHeader.startsWith('bytes=')) {
      const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
      if (!match) {
        res.writeHead(416, { 'Content-Range': `bytes */${totalSize}` });
        res.end();
        return;
      }
      let start = match[1] ? Number.parseInt(match[1], 10) : 0;
      let end = match[2] ? Number.parseInt(match[2], 10) : totalSize - 1;
      if (!match[1] && match[2]) {
        start = Math.max(0, totalSize - Number.parseInt(match[2], 10));
        end = totalSize - 1;
      }
      if (start >= totalSize || end >= totalSize || start > end) {
        res.writeHead(416, { 'Content-Range': `bytes */${totalSize}` });
        res.end();
        return;
      }
      const chunkLen = end - start + 1;
      res.writeHead(206, {
        'Content-Type': mime,
        'Content-Length': chunkLen,
        'Content-Range': `bytes ${start}-${end}/${totalSize}`,
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'no-cache',
      });
      if (req.method === 'HEAD') {
        res.end();
      } else {
        fs.createReadStream(realTarget, { start, end }).pipe(res);
      }
      return;
    }

    res.writeHead(200, {
      'Content-Type': mime,
      'Content-Length': totalSize,
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'no-cache',
    });
    if (req.method === 'HEAD') {
      res.end();
    } else {
      fs.createReadStream(realTarget).pipe(res);
    }
  }
}

module.exports = {
  AssetServer,
  getMimeType,
  encodeFsPathSegments,
};
