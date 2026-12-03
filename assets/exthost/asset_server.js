'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { resolveCodiconAssets } = require('./ext_discovery');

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
  '.xml': 'application/xml; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.pdf': 'application/pdf',
  '.avif': 'image/avif',
  '.cur': 'image/x-icon',
  '.eot': 'application/vnd.ms-fontobject',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.m4a': 'audio/mp4',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
});

function getMimeType(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  return MIME_TYPES[ext] || 'application/octet-stream';
}

const FALLBACK_CODICON_RULES = [
  '.codicon[class*=codicon-]{font:16px/1 codicon;display:inline-block;text-decoration:none;text-rendering:auto;text-align:center;-webkit-font-smoothing:antialiased;-moz-osx-font-smoothing:grayscale;user-select:none;-webkit-user-select:none}',
  '@keyframes codicon-spin{to{transform:rotate(360deg)}}',
  '.codicon-sync.codicon-modifier-spin,.codicon-loading.codicon-modifier-spin,.codicon-gear.codicon-modifier-spin{animation:codicon-spin 1.5s steps(30) infinite}',
  '.codicon-add:before,.codicon-plus:before{content:"\\ea60"}',
  '.codicon-lightbulb:before{content:"\\ea61"}',
  '.codicon-chevron-right:before{content:"\\eab6"}',
  '.codicon-chevron-down:before{content:"\\eab4"}',
  '.codicon-chevron-up:before{content:"\\eab7"}',
  '.codicon-chevron-left:before{content:"\\eab5"}',
  '.codicon-close:before{content:"\\ea76"}',
  '.codicon-check:before{content:"\\eab2"}',
  '.codicon-copy:before{content:"\\ebcc"}',
  '.codicon-refresh:before,.codicon-sync:before{content:"\\ea77"}',
  '.codicon-loading:before{content:"\\eb19"}',
  '.codicon-terminal:before{content:"\\ea85"}',
  '.codicon-tools:before{content:"\\eb6d"}',
  '.codicon-file:before{content:"\\ea7b"}',
  '.codicon-file-code:before{content:"\\eae9"}',
  '.codicon-diff:before{content:"\\eae1"}',
  '.codicon-comment-discussion:before{content:"\\ea6b"}',
  '.codicon-link-external:before{content:"\\eb14"}',
  '.codicon-arrow-down:before{content:"\\ea9a"}',
  '.codicon-sparkle:before{content:"\\ec10"}',
  '.codicon-warning:before{content:"\\ea6c"}',
  '.codicon-error:before{content:"\\ea87"}',
  '.codicon-info:before{content:"\\ea74"}',
  '.codicon-gear:before,.codicon-settings-gear:before{content:"\\eb51"}',
  '.codicon-play:before{content:"\\eb2c"}',
  '.codicon-debug-stop:before{content:"\\ead7"}',
  '.codicon-history:before{content:"\\ea82"}',
  '.codicon-search:before{content:"\\ea6d"}',
  '.codicon-Send:before,.codicon-send:before{content:"\\eb0f"}',
].join('');

// Official VS Code Dark Modern & Light Modern fallback palette + base WebView reset
function defaultThemeCss(themeKind, origin = '', includeCodiconFontFace = false) {
  const isLight = themeKind === 'light';
  const scheme = isLight ? 'light' : 'dark';
  const vars = isLight
    ? [
        `color-scheme:${scheme}`,
        '--vscode-font-family:-apple-system,BlinkMacSystemFont,"SF Pro Text","Segoe UI",sans-serif',
        '--vscode-font-weight:normal',
        '--vscode-font-size:13px',
        '--vscode-editor-font-family:ui-monospace,Menlo,Monaco,Consolas,"Courier New",monospace',
        '--vscode-editor-font-weight:normal',
        '--vscode-editor-font-size:13px',
        '--vscode-foreground:#3b3b3b',
        '--vscode-disabledForeground:rgba(97,97,97,0.5)',
        '--vscode-errorForeground:#f85149',
        '--vscode-descriptionForeground:#616161',
        '--vscode-icon-foreground:#3b3b3b',
        '--vscode-focusBorder:#005fb8',
        '--vscode-selection-background:#add6ff',
        '--vscode-textLink-foreground:#005fb8',
        '--vscode-textLink-activeForeground:#005fb8',
        '--vscode-textSeparator-foreground:#21262d',
        '--vscode-textPreformat-foreground:#3b3b3b',
        '--vscode-textPreformat-background:rgba(0,0,0,0.12)',
        '--vscode-textBlockQuote-background:#f8f8f8',
        '--vscode-textBlockQuote-border:#e5e5e5',
        '--vscode-textCodeBlock-background:#f8f8f8',
        '--vscode-widget-border:#e5e5e5',
        '--vscode-widget-shadow:rgba(0,0,0,0.16)',
        '--vscode-input-background:#ffffff',
        '--vscode-input-foreground:#3b3b3b',
        '--vscode-input-border:#cecece',
        '--vscode-input-placeholderForeground:#767676',
        '--vscode-inputOption-activeBackground:#bed6ed',
        '--vscode-inputOption-activeBorder:#005fb8',
        '--vscode-inputOption-activeForeground:#000000',
        '--vscode-dropdown-background:#ffffff',
        '--vscode-dropdown-foreground:#3b3b3b',
        '--vscode-dropdown-border:#cecece',
        '--vscode-button-background:#005fb8',
        '--vscode-button-foreground:#ffffff',
        '--vscode-button-hoverBackground:#0258a8',
        '--vscode-button-border:rgba(0,0,0,0.1)',
        '--vscode-button-secondaryBackground:#e5e5e5',
        '--vscode-button-secondaryForeground:#3b3b3b',
        '--vscode-button-secondaryHoverBackground:#cccccc',
        '--vscode-badge-background:#c4c4c4',
        '--vscode-badge-foreground:#333333',
        '--vscode-progressBar-background:#005fb8',
        '--vscode-scrollbar-shadow:#dddddd',
        '--vscode-scrollbarSlider-background:rgba(100,100,100,0.4)',
        '--vscode-scrollbarSlider-hoverBackground:rgba(100,100,100,0.7)',
        '--vscode-scrollbarSlider-activeBackground:rgba(0,0,0,0.6)',
        '--vscode-editor-background:#ffffff',
        '--vscode-editor-foreground:#3b3b3b',
        '--vscode-editorWidget-background:#f8f8f8',
        '--vscode-editorWidget-foreground:#3b3b3b',
        '--vscode-editorWidget-border:#c8c8c8',
        '--vscode-editor-selectionBackground:#add6ff',
        '--vscode-editor-inactiveSelectionBackground:#e5ebf1',
        '--vscode-sideBar-background:#f8f8f8',
        '--vscode-sideBar-foreground:#3b3b3b',
        '--vscode-sideBar-border:#e5e5e5',
        '--vscode-sideBarTitle-foreground:#3b3b3b',
        '--vscode-sideBarSectionHeader-border:#e5e5e5',
        '--vscode-tab-activeForeground:#3b3b3b',
        '--vscode-tab-inactiveForeground:#868686',
        '--vscode-tab-activeBorderTop:#005fb8',
        '--vscode-tab-hoverBackground:#ffffff',
        '--vscode-panel-background:#f8f8f8',
        '--vscode-panel-border:#e5e5e5',
        '--vscode-list-hoverBackground:#f2f2f2',
        '--vscode-list-activeSelectionBackground:#0060c0',
        '--vscode-list-activeSelectionForeground:#ffffff',
        '--vscode-list-inactiveSelectionBackground:#e4e6f1',
        '--vscode-menu-background:#ffffff',
        '--vscode-menu-foreground:#3b3b3b',
        '--vscode-menu-border:#cecece',
        '--vscode-menu-selectionBackground:#005fb8',
        '--vscode-menu-selectionForeground:#ffffff',
        '--vscode-chat-requestBackground:rgba(255,255,255,0.62)',
        '--vscode-chat-requestBorder:rgba(0,0,0,0.10)',
        '--vscode-chat-slashCommandBackground:rgba(173,206,255,0.48)',
        '--vscode-chat-slashCommandForeground:#26569e',
        '--vscode-chat-editedFileForeground:#895503',
        '--vscode-diffEditor-insertedTextBackground:rgba(156,204,44,0.25)',
        '--vscode-diffEditor-removedTextBackground:rgba(255,0,0,0.2)',
        '--vscode-diffEditor-insertedLineBackground:rgba(155,185,85,0.2)',
        '--vscode-diffEditor-removedLineBackground:rgba(255,0,0,0.2)',
        '--vscode-testing-iconPassed:#388a34',
        '--vscode-testing-iconFailed:#f14c4c',
        '--vscode-terminal-background:#f8f8f8',
        '--vscode-terminal-foreground:#3b3b3b',
        '--vscode-terminal-ansiBlack:#000000',
        '--vscode-terminal-ansiRed:#cd3131',
        '--vscode-terminal-ansiGreen:#107c10',
        '--vscode-terminal-ansiYellow:#949800',
        '--vscode-terminal-ansiBlue:#0451a5',
        '--vscode-terminal-ansiMagenta:#bc05bc',
        '--vscode-terminal-ansiCyan:#0598bc',
        '--vscode-terminal-ansiWhite:#555555',
        '--vscode-terminal-ansiBrightBlack:#666666',
        '--vscode-terminal-ansiBrightRed:#cd3131',
        '--vscode-terminal-ansiBrightGreen:#14ce14',
        '--vscode-terminal-ansiBrightYellow:#b5ba00',
        '--vscode-terminal-ansiBrightBlue:#0451a5',
        '--vscode-terminal-ansiBrightMagenta:#bc05bc',
        '--vscode-terminal-ansiBrightCyan:#0598bc',
        '--vscode-terminal-ansiBrightWhite:#a5a5a5',
      ]
    : [
        `color-scheme:${scheme}`,
        '--vscode-font-family:-apple-system,BlinkMacSystemFont,"SF Pro Text","Segoe UI",sans-serif',
        '--vscode-font-weight:normal',
        '--vscode-font-size:13px',
        '--vscode-editor-font-family:ui-monospace,Menlo,Monaco,Consolas,"Courier New",monospace',
        '--vscode-editor-font-weight:normal',
        '--vscode-editor-font-size:13px',
        '--vscode-foreground:#cccccc',
        '--vscode-disabledForeground:rgba(204,204,204,0.5)',
        '--vscode-errorForeground:#f85149',
        '--vscode-descriptionForeground:#9d9d9d',
        '--vscode-icon-foreground:#cccccc',
        '--vscode-focusBorder:#0078d4',
        '--vscode-selection-background:#264f78',
        '--vscode-textLink-foreground:#4daafc',
        '--vscode-textLink-activeForeground:#6bceff',
        '--vscode-textSeparator-foreground:#21262d',
        '--vscode-textPreformat-foreground:#d0d0d0',
        '--vscode-textPreformat-background:#3c3c3c',
        '--vscode-textBlockQuote-background:#2b2b2b',
        '--vscode-textBlockQuote-border:#616161',
        '--vscode-textCodeBlock-background:#2b2b2b',
        '--vscode-widget-border:#313131',
        '--vscode-widget-shadow:rgba(0,0,0,0.36)',
        '--vscode-input-background:#313131',
        '--vscode-input-foreground:#cccccc',
        '--vscode-input-border:#3c3c3c',
        '--vscode-input-placeholderForeground:#989898',
        '--vscode-inputOption-activeBackground:rgba(36,137,219,0.51)',
        '--vscode-inputOption-activeBorder:#2488db',
        '--vscode-inputOption-activeForeground:#ffffff',
        '--vscode-dropdown-background:#313131',
        '--vscode-dropdown-foreground:#cccccc',
        '--vscode-dropdown-border:#3c3c3c',
        '--vscode-button-background:#0078d4',
        '--vscode-button-foreground:#ffffff',
        '--vscode-button-hoverBackground:#026ec1',
        '--vscode-button-border:rgba(255,255,255,0.07)',
        '--vscode-button-secondaryBackground:#313131',
        '--vscode-button-secondaryForeground:#cccccc',
        '--vscode-button-secondaryHoverBackground:#3c3c3c',
        '--vscode-badge-background:#616161',
        '--vscode-badge-foreground:#f8f8f8',
        '--vscode-progressBar-background:#0078d4',
        '--vscode-scrollbar-shadow:#000000',
        '--vscode-scrollbarSlider-background:rgba(121,121,121,0.4)',
        '--vscode-scrollbarSlider-hoverBackground:rgba(100,100,100,0.7)',
        '--vscode-scrollbarSlider-activeBackground:rgba(191,191,191,0.4)',
        '--vscode-editor-background:#1f1f1f',
        '--vscode-editor-foreground:#cccccc',
        '--vscode-editorWidget-background:#202020',
        '--vscode-editorWidget-foreground:#cccccc',
        '--vscode-editorWidget-border:#454545',
        '--vscode-editor-selectionBackground:#264f78',
        '--vscode-editor-inactiveSelectionBackground:#3a3d41',
        '--vscode-sideBar-background:#181818',
        '--vscode-sideBar-foreground:#cccccc',
        '--vscode-sideBar-border:#2b2b2b',
        '--vscode-sideBarTitle-foreground:#cccccc',
        '--vscode-sideBarSectionHeader-border:#2b2b2b',
        '--vscode-tab-activeForeground:#ffffff',
        '--vscode-tab-inactiveForeground:#9d9d9d',
        '--vscode-tab-activeBorderTop:#0078d4',
        '--vscode-tab-hoverBackground:#1f1f1f',
        '--vscode-panel-background:#181818',
        '--vscode-panel-border:#2b2b2b',
        '--vscode-list-hoverBackground:#2a2d2e',
        '--vscode-list-activeSelectionBackground:#04395e',
        '--vscode-list-activeSelectionForeground:#ffffff',
        '--vscode-list-inactiveSelectionBackground:#37373d',
        '--vscode-menu-background:#1f1f1f',
        '--vscode-menu-foreground:#cccccc',
        '--vscode-menu-border:#454545',
        '--vscode-menu-selectionBackground:#0078d4',
        '--vscode-menu-selectionForeground:#ffffff',
        '--vscode-chat-requestBackground:rgba(31,31,31,0.62)',
        '--vscode-chat-requestBorder:rgba(255,255,255,0.10)',
        '--vscode-chat-slashCommandBackground:rgba(38,71,120,0.4)',
        '--vscode-chat-slashCommandForeground:#85b6ff',
        '--vscode-chat-editedFileForeground:#e2c08d',
        '--vscode-diffEditor-insertedTextBackground:rgba(156,204,44,0.2)',
        '--vscode-diffEditor-removedTextBackground:rgba(255,0,0,0.2)',
        '--vscode-diffEditor-insertedLineBackground:rgba(155,185,85,0.2)',
        '--vscode-diffEditor-removedLineBackground:rgba(255,0,0,0.2)',
        '--vscode-testing-iconPassed:#73c991',
        '--vscode-testing-iconFailed:#f14c4c',
        '--vscode-terminal-background:#181818',
        '--vscode-terminal-foreground:#cccccc',
        '--vscode-terminal-ansiBlack:#000000',
        '--vscode-terminal-ansiRed:#cd3131',
        '--vscode-terminal-ansiGreen:#0dbc79',
        '--vscode-terminal-ansiYellow:#e5e510',
        '--vscode-terminal-ansiBlue:#3e92ec',
        '--vscode-terminal-ansiMagenta:#bc3fbc',
        '--vscode-terminal-ansiCyan:#11a8cd',
        '--vscode-terminal-ansiWhite:#e5e5e5',
        '--vscode-terminal-ansiBrightBlack:#666666',
        '--vscode-terminal-ansiBrightRed:#f14c4c',
        '--vscode-terminal-ansiBrightGreen:#23d18b',
        '--vscode-terminal-ansiBrightYellow:#f5f543',
        '--vscode-terminal-ansiBrightBlue:#58a6ff',
        '--vscode-terminal-ansiBrightMagenta:#d670d6',
        '--vscode-terminal-ansiBrightCyan:#29b8db',
        '--vscode-terminal-ansiBrightWhite:#e5e5e5',
      ];

  const codiconFontFace = includeCodiconFontFace && origin
    ? `@font-face{font-family:"codicon";font-display:block;src:url("${origin}/_aexus/codicon.ttf") format("truetype");}`
    : '';

  const baseReset = [
    '@layer vscode-default{',
    'html,body{background-color:var(--vscode-editor-background);color:var(--vscode-foreground);margin:0;padding:0;-webkit-font-smoothing:antialiased;-moz-osx-font-smoothing:grayscale;text-rendering:optimizeLegibility;}',
    'a,a code{color:var(--vscode-textLink-foreground);text-decoration:none;}',
    'a:hover,a:active{color:var(--vscode-textLink-activeForeground);text-decoration:underline;}',
    'code{font-family:var(--vscode-editor-font-family);color:var(--vscode-textPreformat-foreground);background-color:var(--vscode-textPreformat-background);padding:1px 3px;border-radius:3px;}',
    'pre code{background-color:transparent;padding:0;}',
    'blockquote{margin:0 7px 0 5px;padding:0 16px 0 10px;border-left:5px solid var(--vscode-textBlockQuote-border);background:var(--vscode-textBlockQuote-background);}',
    'button:not(:disabled),[role="button"]:not([aria-disabled="true"]),a[href],summary,select:not(:disabled){cursor:pointer;}',
    '}',
  ].join('');

  return `${codiconFontFace}:root{${vars.join(';')};}${baseReset}`;
}

// The WKWebView JSON bridge must preserve the typed bytes used by the extension's RPC codec.
function encodeWebviewBytes(_key, value) {
  if (typeof value === 'bigint') return Number(value);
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
  return `(function(){var _seq=0;function _reviveU8(v){if(!v||typeof v!=='object')return v;if(typeof v.__aexusU8B64==='string'){var bin=atob(v.__aexusU8B64);var arr=new Uint8Array(bin.length);for(var i=0;i<bin.length;i++)arr[i]=bin.charCodeAt(i);return arr;}if(Array.isArray(v)){for(var j=0;j<v.length;j++)v[j]=_reviveU8(v[j]);return v;}var ks=Object.keys(v);for(var k=0;k<ks.length;k++)v[ks[k]]=_reviveU8(v[ks[k]]);return v;}if(typeof window.__aexusDeliverHostMessage==='function'&&!window.__aexusDeliverHostMessage.__u8Wrapped){var _origDeliver=window.__aexusDeliverHostMessage;var _wrappedDeliver=function(jsonStr){var data=typeof jsonStr==='string'?JSON.parse(jsonStr):jsonStr;_origDeliver(_reviveU8(data));};_wrappedDeliver.__u8Wrapped=true;window.__aexusDeliverHostMessage=_wrappedDeliver;window.__aexusDispatchMessage=_wrappedDeliver;}if(!JSON.__aexusFifoWrapped){var _origStringify=JSON.stringify;JSON.stringify=function(val,rep,sp){if(val&&typeof val==='object'&&!Array.isArray(val)&&val.type==='postMessage'&&Object.prototype.hasOwnProperty.call(val,'payload')&&!(val.payload&&typeof val.payload.__aexusFifoSeq==='number')){var keys=Object.keys(val);if(keys.length===2){return _origStringify.call(JSON,{type:'postMessage',payload:{__aexusFifoSeq:++_seq,__aexusPayload:val.payload}},(${encodeWebviewBytes}),sp);}}return _origStringify.call(JSON,val,rep,sp);};JSON.__aexusFifoWrapped=true;}if(typeof window.acquireVsCodeApi!=='function'){var _s=${initStateExpr},_api=null;window.acquireVsCodeApi=function(){if(_api)return _api;_api={postMessage:function(m){try{if(window.webkit&&window.webkit.messageHandlers&&window.webkit.messageHandlers.aexusVscode){window.webkit.messageHandlers.aexusVscode.postMessage(JSON.stringify({type:'postMessage',payload:m}));}else if(window.webkit&&window.webkit.messageHandlers&&window.webkit.messageHandlers.aexusBridge){window.webkit.messageHandlers.aexusBridge.postMessage(JSON.stringify({type:'webview.postMessage',webviewId:${safeId},message:{__aexusFifoSeq:++_seq,__aexusPayload:m}}));}}catch(_){}},getState:function(){return _s;},setState:function(st){_s=st;try{if(window.webkit&&window.webkit.messageHandlers&&window.webkit.messageHandlers.aexusVscode){window.webkit.messageHandlers.aexusVscode.postMessage(JSON.stringify({type:'setState',payload:st===undefined?null:st},(${encodeWebviewBytes})));}}catch(_){}return st;}};return _api;};}function _applyDocCls(doc){if(!doc)return;if(doc.documentElement){doc.documentElement.setAttribute('data-vscode-theme-kind','${themeClass}');}if(doc.body&&!doc.body.classList.contains('vscode-dark')&&!doc.body.classList.contains('vscode-light')){doc.body.classList.add('${themeClass}');doc.body.setAttribute('data-vscode-theme-kind','${themeClass}');}}function _applyCls(){_applyDocCls(document);try{var ifs=document.querySelectorAll('iframe');for(var i=0;i<ifs.length;i++){try{if(ifs[i].contentDocument)_applyDocCls(ifs[i].contentDocument);}catch(_){}}}catch(_){}}if(document.readyState==='loading'){document.addEventListener('DOMContentLoaded',_applyCls);}else{_applyCls();}})();`;
}

const CSP_META_RE = /<meta\b[^>]*http-equiv\s*=\s*(?:"\s*Content-Security-Policy\s*"|'\s*Content-Security-Policy\s*'|Content-Security-Policy(?=\s|>|\/))[^>]*>/gi;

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
  let defaultSrcRest = '';
  const rewritten = parts.map((part) => {
    const sp = part.search(/\s/);
    const name = (sp < 0 ? part : part.slice(0, sp)).toLowerCase();
    const rest = sp < 0 ? '' : part.slice(sp + 1).trim();
    seen.add(name);
    if (name === 'default-src') defaultSrcRest = rest;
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
        // Strip nonce/hash tokens from style-src so WebKit CSP3 honors 'unsafe-inline'
        // for WKUserScript theme styles and runtime framework inline styles while keeping
        // script-src nonces untouched.
        const strippedStyleRest = rest
          .split(/\s+/)
          .filter((tok) => tok && !/^'(?:nonce-|sha(?:256|384|512)-)/i.test(tok))
          .join(' ');
        const extras = ["'self'", origin, 'http://127.0.0.1:*', 'http://localhost:*', "'unsafe-inline'"];
        return `${name} ${appendTokens(strippedStyleRest, extras)}`;
      }
      case 'style-src-attr':
        return "style-src-attr 'unsafe-inline'";
      case 'connect-src':
        return `${name} ${appendTokens(rest, [origin, 'http://127.0.0.1:*', 'http://localhost:*', 'ws://127.0.0.1:*', 'ws://localhost:*', 'https:', 'wss:', 'data:', 'blob:'])}`;
      case 'img-src':
        return `${name} ${appendTokens(rest, [origin, 'http://127.0.0.1:*', 'http://localhost:*', 'data:', 'blob:', 'https:'])}`;
      case 'font-src':
        return `${name} ${appendTokens(rest, [origin, 'http://127.0.0.1:*', 'http://localhost:*', 'data:', 'https:'])}`;
      case 'media-src':
        return `${name} ${appendTokens(rest, [origin, 'http://127.0.0.1:*', 'http://localhost:*', 'data:', 'blob:'])}`;
      case 'frame-src':
      case 'child-src':
        return `${name} ${appendTokens(rest, [origin, 'http://127.0.0.1:*', 'http://localhost:*', 'blob:', 'data:'])}`;
      case 'worker-src':
        return `${name} ${appendTokens(rest, [origin, 'http://127.0.0.1:*', 'http://localhost:*', 'blob:'])}`;
      default:
        return part;
    }
  });
  if (seen.has('default-src')) {
    const nonceOrHashTokens = (defaultSrcRest.match(/'(?:nonce-|sha(?:256|384|512)-)[^']+'/gi) || []);
    if (!seen.has('script-src')) {
      const inlineOrNonce = nonceOrHashTokens.length > 0 ? nonceOrHashTokens.join(' ') : "'unsafe-inline'";
      rewritten.push(`script-src 'self' ${origin} http://127.0.0.1:* http://localhost:* 'wasm-unsafe-eval' blob: ${inlineOrNonce}`);
    }
    if (!seen.has('connect-src')) {
      rewritten.push(`connect-src 'self' ${origin} http://127.0.0.1:* http://localhost:* ws://127.0.0.1:* ws://localhost:* https: wss: data: blob:`);
    }
    if (!seen.has('style-src')) {
      rewritten.push(`style-src 'self' ${origin} http://127.0.0.1:* http://localhost:* 'unsafe-inline'`);
    }
    if (!seen.has('img-src')) {
      rewritten.push(`img-src 'self' ${origin} http://127.0.0.1:* http://localhost:* data: blob: https:`);
    }
    if (!seen.has('font-src')) {
      rewritten.push(`font-src 'self' ${origin} http://127.0.0.1:* http://localhost:* data: https:`);
    }
    if (!seen.has('frame-src')) {
      rewritten.push(`frame-src 'self' ${origin} http://127.0.0.1:* http://localhost:* blob: data:`);
    }
    if (!seen.has('worker-src')) {
      rewritten.push(`worker-src 'self' ${origin} http://127.0.0.1:* http://localhost:* blob:`);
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
    const safeVal = attr.quote === '"' ? updated.replace(/"/g, '&quot;') : updated.replace(/'/g, '&#39;');
    return metaTag.replace(attr.fullMatch, () => `content=${attr.quote}${safeVal}${attr.quote}`);
  });
}

let CHATGPT_ICON_URL = '';
try {
  CHATGPT_ICON_URL = `data:image/png;base64,${fs.readFileSync(path.join(__dirname, 'chatgpt-icon.png')).toString('base64')}`;
} catch (_) {
  CHATGPT_ICON_URL = '';
}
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

function htmlDeclaresCodiconFontFace(rawHtml) {
  return /@font-face\s*\{[^}]*font-family\s*:\s*['"]?codicon\b/i.test(rawHtml);
}

function htmlIncludesCodiconStylesheet(rawHtml) {
  return /codicon[^"'>]*\.css/i.test(rawHtml) || /\.codicon-[a-z0-9-]+\s*::?before/i.test(rawHtml);
}

function injectHtmlBootstrap(rawHtml, webviewId, themeKind, bootstrapSrc, extensionId, origin, persistedStateJson) {
  const raw = String(rawHtml || '');
  const { scriptNonce, styleNonce } = extractCspNonces(raw);
  const html = relaxCspMetaTags(raw, origin);
  const scriptNonceAttr = scriptNonce ? ` nonce="${scriptNonce}"` : '';
  const styleNonceAttr = styleNonce ? ` nonce="${styleNonce}"` : '';
  const needsCodiconFontFace = Boolean(origin) && !htmlDeclaresCodiconFontFace(raw);
  const needsCodiconCssLink = Boolean(origin) && !htmlIncludesCodiconStylesheet(raw);

  let extensionCss = '';
  if (extensionId === 'yesho.pi-coding-agent-vscode') extensionCss = PI_BRAND_CSS;
  if (extensionId === 'google.google-antigravity') extensionCss = ANTIGRAVITY_PANEL_CSS;
  if (extensionId === 'openai.chatgpt') extensionCss = CODEX_PANEL_CSS;

  const codiconLinkTag = needsCodiconCssLink
    ? `<link id="aexus-codicon-stylesheet" rel="stylesheet" href="${origin}/_aexus/codicon.css"${styleNonceAttr}>`
    : '';
  const styleTag = `<style id="aexus-theme-fallback"${styleNonceAttr}>${defaultThemeCss(themeKind, origin, needsCodiconFontFace)}${extensionCss}</style>`;
  const scriptTag = bootstrapSrc
    ? `<script id="aexus-vscode-bootstrap" src="${bootstrapSrc}"${scriptNonceAttr}></script>`
    : `<script id="aexus-vscode-bootstrap"${scriptNonceAttr}>${buildFallbackBootstrap(webviewId, themeKind, persistedStateJson)}</script>`;
  const injection = `${codiconLinkTag}${styleTag}${scriptTag}`;

  if (/<head[^>]*>/i.test(html)) {
    return html.replace(/<head[^>]*>/i, (match) => `${match}${injection}`);
  }
  if (/<html[^>]*>/i.test(html)) {
    return html.replace(/<html[^>]*>/i, (match) => `${match}<head>${injection}</head>`);
  }
  return `<!DOCTYPE html><html><head><meta charset="utf-8">${injection}</head><body class="${themeKind === 'light' ? 'vscode-light' : 'vscode-dark'}">${html}</body></html>`;
}

function injectSubframeHtmlSupport(rawHtml, themeKind, origin) {
  const raw = String(rawHtml || '');
  if (!raw || raw.includes('id="aexus-theme-fallback"')) return raw;
  const { styleNonce } = extractCspNonces(raw);
  const html = relaxCspMetaTags(raw, origin);
  const styleNonceAttr = styleNonce ? ` nonce="${styleNonce}"` : '';
  const needsCodiconFontFace = Boolean(origin) && !htmlDeclaresCodiconFontFace(raw);
  const needsCodiconCssLink = Boolean(origin) && !htmlIncludesCodiconStylesheet(raw);
  const codiconLinkTag = needsCodiconCssLink
    ? `<link id="aexus-codicon-stylesheet" rel="stylesheet" href="${origin}/_aexus/codicon.css"${styleNonceAttr}>`
    : '';
  const styleTag = `<style id="aexus-theme-fallback"${styleNonceAttr}>${defaultThemeCss(themeKind, origin, needsCodiconFontFace)}</style>`;
  const injection = `${codiconLinkTag}${styleTag}`;
  if (/<head[^>]*>/i.test(html)) {
    return html.replace(/<head[^>]*>/i, (match) => `${match}${injection}`);
  }
  if (/<html[^>]*>/i.test(html)) {
    return html.replace(/<html[^>]*>/i, (match) => `${match}<head>${injection}</head>`);
  }
  return html;
}

function extractCodiconRulesOnly(rawCss) {
  if (!rawCss || typeof rawCss !== 'string') return FALLBACK_CODICON_RULES;
  // Strip embedded @font-face (which may carry a 130KB base64 data URI or broken relative path)
  const stripped = rawCss.replace(/@font-face\s*\{[^}]*\}/gi, '').trim();
  return stripped || FALLBACK_CODICON_RULES;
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
    this._workspaceRoots = new Set(); // canonicalized open workspace roots
    this._codiconResolved = false;
    this._codiconTtfBuf = null;
    this._codiconRulesCss = null;
  }

  get origin() {
    return `http://127.0.0.1:${this.port}`;
  }

  setThemeKind(themeKind) {
    this.themeKind = themeKind === 'light' ? 'light' : 'dark';
  }

  addAllowedRoot(dirPath) {
    if (!dirPath) return;
    let added = false;
    try {
      const real = fs.realpathSync(dirPath);
      if (!this._globalRoots.has(real)) {
        this._globalRoots.add(real);
        added = true;
      }
    } catch (_) {
      const resolved = path.resolve(dirPath);
      if (!this._globalRoots.has(resolved)) {
        this._globalRoots.add(resolved);
        added = true;
      }
    }
    if (added && (!this._codiconTtfBuf || !this._codiconRulesCss)) {
      this._codiconResolved = false;
    }
  }

  _ensureCodiconLoaded() {
    if (this._codiconResolved) return;
    this._codiconResolved = true;
    const { ttfPath, cssPath } = resolveCodiconAssets(Array.from(this._globalRoots));
    if (ttfPath && !this._codiconTtfBuf) {
      try {
        this._codiconTtfBuf = fs.readFileSync(ttfPath);
      } catch (_) {
        this._codiconTtfBuf = null;
      }
    }
    if (cssPath && !this._codiconRulesCss) {
      try {
        const rawCss = fs.readFileSync(cssPath, 'utf8');
        this._codiconRulesCss = extractCodiconRulesOnly(rawCss);
        if (!this._codiconTtfBuf) {
          const b64Match = /data:(?:font\/ttf|application\/x-font-ttf);base64,([A-Za-z0-9+/=]+)/i.exec(rawCss);
          if (b64Match && b64Match[1]) {
            this._codiconTtfBuf = Buffer.from(b64Match[1], 'base64');
          }
        }
      } catch (_) {
        this._codiconRulesCss = null;
      }
    }
    if (!this._codiconRulesCss) {
      this._codiconRulesCss = FALLBACK_CODICON_RULES;
    }
  }

  setWorkspaceRoots(dirPaths = []) {
    const next = new Set();
    for (const dirPath of (Array.isArray(dirPaths) ? dirPaths : [])) {
      if (!dirPath || typeof dirPath !== 'string') continue;
      try {
        next.add(fs.realpathSync(dirPath));
      } catch (_) {
        next.add(path.resolve(dirPath));
      }
    }
    this._workspaceRoots = next;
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
    if (checkSet(this._workspaceRoots)) return true;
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
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');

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

    if (pathname === '/_aexus/codicon.ttf') {
      this._ensureCodiconLoaded();
      if (!this._codiconTtfBuf) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('codicon.ttf not found');
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'font/ttf',
        'Content-Length': this._codiconTtfBuf.length,
        'Cache-Control': 'public, max-age=86400',
      });
      if (req.method === 'HEAD') res.end();
      else res.end(this._codiconTtfBuf);
      return;
    }

    if (pathname === '/_aexus/codicon.css') {
      this._ensureCodiconLoaded();
      const fontFaceRule = this._codiconTtfBuf
        ? `@font-face{font-family:"codicon";font-display:block;src:url("${this.origin}/_aexus/codicon.ttf") format("truetype");}\n`
        : '';
      const cssBody = `${fontFaceRule}${this._codiconRulesCss || FALLBACK_CODICON_RULES}\n`;
      const buf = Buffer.from(cssBody, 'utf8');
      res.writeHead(200, {
        'Content-Type': 'text/css; charset=utf-8',
        'Content-Length': buf.length,
        'Cache-Control': 'public, max-age=86400',
      });
      if (req.method === 'HEAD') res.end();
      else res.end(buf);
      return;
    }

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
      if (decoded.includes('\0')) {
        res.writeHead(403);
        res.end('Forbidden');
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

    // Inject VS Code theme variables, CSP font/style relaxation, and codicon stylesheet into
    // subframe HTML files (< 2 MB, non-Range requests) served from disk.
    if (!rangeHeader && mime === 'text/html; charset=utf-8' && totalSize > 0 && totalSize < 2 * 1024 * 1024) {
      try {
        const rawHtml = fs.readFileSync(realTarget, 'utf8');
        const enhanced = injectSubframeHtmlSupport(rawHtml, this.themeKind, this.origin);
        const buf = Buffer.from(enhanced, 'utf8');
        res.writeHead(200, {
          'Content-Type': mime,
          'Content-Length': buf.length,
          'Cache-Control': 'no-store',
        });
        if (req.method === 'HEAD') res.end();
        else res.end(buf);
        return;
      } catch (_) {
        // Fall back to direct file stream below
      }
    }

    if (rangeHeader && typeof rangeHeader === 'string' && rangeHeader.startsWith('bytes=')) {
      const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
      if (!match || (!match[1] && !match[2]) || totalSize === 0) {
        res.writeHead(416, { 'Content-Range': `bytes */${totalSize}` });
        res.end();
        return;
      }
      let start;
      let end;
      if (!match[1] && match[2]) {
        const suffixLen = Number.parseInt(match[2], 10);
        if (!Number.isFinite(suffixLen) || suffixLen <= 0) {
          res.writeHead(416, { 'Content-Range': `bytes */${totalSize}` });
          res.end();
          return;
        }
        start = Math.max(0, totalSize - suffixLen);
        end = totalSize - 1;
      } else {
        start = Number.parseInt(match[1], 10);
        const requestedEnd = match[2] ? Number.parseInt(match[2], 10) : totalSize - 1;
        if (!Number.isFinite(start) || !Number.isFinite(requestedEnd) || start >= totalSize || start > requestedEnd) {
          res.writeHead(416, { 'Content-Range': `bytes */${totalSize}` });
          res.end();
          return;
        }
        end = Math.min(requestedEnd, totalSize - 1);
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
        this._pipeFileStream(res, realTarget, { start, end });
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
      this._pipeFileStream(res, realTarget);
    }
  }

  _pipeFileStream(res, realTarget, opts) {
    const stream = opts ? fs.createReadStream(realTarget, opts) : fs.createReadStream(realTarget);
    const cleanup = () => {
      try { stream.destroy(); } catch (_) { /* ignore */ }
    };
    res.on('close', cleanup);
    stream.on('error', () => {
      cleanup();
      if (!res.headersSent) {
        try {
          res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('Read Error');
        } catch (_) { /* ignore */ }
      } else {
        try { res.destroy(); } catch (_) { /* ignore */ }
      }
    });
    stream.pipe(res);
  }
}

module.exports = {
  AssetServer,
  getMimeType,
  encodeFsPathSegments,
  relaxCspPolicyContent,
  injectHtmlBootstrap,
  defaultThemeCss,
};
