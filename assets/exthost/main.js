'use strict';

// Capture raw stdout writer BEFORE anything else so extension console.log calls
// never corrupt the NDJSON JSON-RPC 2.0 stream on stdout.
const rawStdoutWrite = process.stdout.write.bind(process.stdout);
process.stdout.write = (chunk, encoding, cb) => process.stderr.write(chunk, encoding, cb);

const util = require('node:util');
const safeFormatOne = (a) => {
  if (typeof a === 'string') return a;
  try {
    return util.inspect(a, { depth: 3, breakLength: 120, maxArrayLength: 32 });
  } catch (_) {
    try { return String(a); } catch (__) { return '[unprintable]'; }
  }
};
const formatArgs = (...args) => args.map(safeFormatOne).join(' ') + '\n';
console.log = (...args) => process.stderr.write(formatArgs(...args));
console.info = (...args) => process.stderr.write(formatArgs(...args));
console.debug = (...args) => process.stderr.write(formatArgs(...args));
console.warn = (...args) => process.stderr.write(formatArgs(...args));
console.error = (...args) => process.stderr.write(formatArgs(...args));

// Strip nested Claude Code env vars so Claude extension never refuses to spawn
delete process.env.CLAUDECODE;
delete process.env.CLAUDE_CODE_CHILD_SESSION;
delete process.env.TRACEPARENT;
delete process.env.TRACESTATE;

const fs = require('node:fs');
const readline = require('node:readline');
const childProcess = require('node:child_process');
const os = require('node:os');
const path = require('node:path');

function collectVersionedBinDirs(rootDir, binSubpath) {
  const out = [];
  let entries;
  try {
    entries = fs.readdirSync(rootDir, { withFileTypes: true });
  } catch (_) {
    return out;
  }
  const names = entries
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .sort()
    .reverse();
  for (const name of names) {
    const candidate = path.join(rootDir, name, binSubpath);
    try {
      if (fs.statSync(candidate).isDirectory()) out.push(candidate);
    } catch (_) {
      // ignore missing bin dir
    }
  }
  return out;
}

// Augment process.env.PATH so minimal-PATH invocations (e.g. macOS Finder launch
// or headless tests) still resolve user-installed CLIs (opencode, claude, codex,
// gemini, pi, kilo, agy, dsh, node).
(function augmentProcessPath() {
  const home = os.homedir();
  const extraDirs = [
    path.join(home, '.local', 'node-current', 'bin'),
    path.join(home, '.fnm', 'aliases', 'default', 'bin'),
    ...collectVersionedBinDirs(path.join(home, '.nvm', 'versions', 'node'), 'bin'),
    ...collectVersionedBinDirs(path.join(home, '.fnm', 'node-versions'), path.join('installation', 'bin')),
    path.join(home, '.gemini', 'bin'),
    '/Applications/Antigravity.app/Contents/Resources/bin',
    '/Applications/Visual Studio Code.app/Contents/Resources/app/bin',
    '/Applications/Cursor.app/Contents/Resources/app/bin',
    path.join(home, '.npm-global', 'bin'),
    path.join(home, '.local', 'bin'),
    path.join(home, '.gemini', 'bin'),
    '/Applications/Antigravity.app/Contents/Resources/bin',
    path.join(home, '.opencode', 'bin'),
    path.join(home, '.cargo', 'bin'),
    path.join(home, '.bun', 'bin'),
    path.join(home, 'go', 'bin'),
    '/opt/homebrew/bin',
    '/opt/homebrew/sbin',
    '/usr/local/bin',
    '/usr/local/sbin',
  ];
  const existing = String(process.env.PATH || '').split(path.delimiter).filter(Boolean);
  const merged = [];
  const seen = new Set();
  for (const dir of [...existing, ...extraDirs]) {
    if (!seen.has(dir)) {
      seen.add(dir);
      merged.push(dir);
    }
  }
  process.env.PATH = merged.join(path.delimiter);
})();

const { AssetServer } = require('./asset_server');
const { discoverExtensions, summarizeDiscovered } = require('./ext_discovery');
const { createVscodeShim } = require('./vscode_shim');
const { createEngineLaunchers } = require('./engine_launchers');

// Track spawned child processes so exthost.shutdown leaves zero orphans
const trackedChildren = new Set();
const EPHEMERAL_SYSTEM_BINS = new Set(['pbcopy', 'pbpaste', 'open', 'xdg-open', 'wl-copy', 'wl-paste', 'xclip']);
function isEphemeralSystemHelper(command) {
  if (typeof command !== 'string' || !command) return false;
  return EPHEMERAL_SYSTEM_BINS.has(path.basename(command));
}
function registerTrackedChild(child, detached = false, command = '') {
  if (isEphemeralSystemHelper(command)) return child;
  if (child && child.pid) {
    child._aexusDetached = Boolean(detached);
    trackedChildren.add(child);
    const remove = () => trackedChildren.delete(child);
    child.once('exit', remove);
    child.once('error', remove);
  }
  return child;
}
const origSpawn = childProcess.spawn;
childProcess.spawn = function trackedSpawn(command, args, options) {
  const opts = (args && !Array.isArray(args) && typeof args === 'object') ? args : options;
  return registerTrackedChild(origSpawn.apply(this, arguments), Boolean(opts && opts.detached), command);
};
const origFork = childProcess.fork;
childProcess.fork = function trackedFork(modulePath, args, options) {
  const opts = (args && !Array.isArray(args) && typeof args === 'object') ? args : options;
  return registerTrackedChild(origFork.apply(this, arguments), Boolean(opts && opts.detached), String(modulePath || ''));
};
const origExec = childProcess.exec;
childProcess.exec = function trackedExec(command) {
  return registerTrackedChild(origExec.apply(this, arguments), false, command);
};
const origExecFile = childProcess.execFile;
childProcess.execFile = function trackedExecFile(file) {
  return registerTrackedChild(origExecFile.apply(this, arguments), false, file);
};

function isChildStillRunning(child) {
  return Boolean(child && child.pid && child.exitCode === null && child.signalCode === null);
}

function signalTrackedChild(child, signal) {
  if (!isChildStillRunning(child)) return;
  if (process.platform !== 'win32' && child._aexusDetached && child.pid > 1) {
    try { process.kill(-child.pid, signal); } catch (_) { /* ignore */ }
  }
  try {
    child.kill(signal);
  } catch (_) { /* ignore */ }
}

async function killAllTrackedChildren(graceMs = 220) {
  const live = Array.from(trackedChildren).filter(isChildStillRunning);
  if (live.length === 0) {
    trackedChildren.clear();
    return;
  }
  for (const child of live) {
    signalTrackedChild(child, 'SIGTERM');
  }
  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline) {
    if (!Array.from(trackedChildren).some(isChildStillRunning)) {
      trackedChildren.clear();
      return;
    }
    await new Promise((r) => setTimeout(r, 20));
  }
  for (const child of Array.from(trackedChildren)) {
    signalTrackedChild(child, 'SIGKILL');
  }
  trackedChildren.clear();
}

// NDJSON JSON-RPC 2.0 transport
let outgoingSeq = 0;
const pendingRequests = new Map(); // id -> { resolve, timer }

function sendLine(obj) {
  try {
    rawStdoutWrite(JSON.stringify(obj) + '\n');
  } catch (err) {
    process.stderr.write(`[exthost] stdout write failed: ${err}\n`);
  }
}

const rpc = {
  notify(method, params) {
    sendLine({ jsonrpc: '2.0', method, params: params ?? {} });
  },
  request(method, params, timeoutMs = 5000) {
    const id = `n-${++outgoingSeq}`;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        pendingRequests.delete(id);
        resolve(undefined);
      }, timeoutMs);
      timer.unref();
      pendingRequests.set(id, { resolve, timer });
      sendLine({ jsonrpc: '2.0', id, method, params: params ?? {} });
    });
  },
  respond(id, result) {
    sendLine({ jsonrpc: '2.0', id, result: result ?? null });
  },
  respondError(id, code, message, data) {
    sendLine({
      jsonrpc: '2.0',
      id,
      error: { code, message: String(message || 'Internal error'), ...(data !== undefined ? { data } : {}) },
    });
  },
};

const assetServer = new AssetServer();

const hostState = {
  rpc,
  assetServer,
  discovered: new Map(),
  storageRoot: path.join(os.homedir(), '.aexus-code', 'exthost-storage'),
  themeKind: 'dark',
  locale: 'en',
  appName: 'Aexus Code',
  currentExtensionId: null,
  pendingTabId: null,
  pendingTabOwnerExtId: null,
  sessionToWebview: new Map(),
  _machineId: null,
  cleanupWebviewRefs(wvId) {
    if (!wvId) return;
    for (const [sid, id] of this.sessionToWebview.entries()) {
      if (id === wvId) this.sessionToWebview.delete(sid);
    }
  },
};

const shim = createVscodeShim(hostState);
const launchers = createEngineLaunchers(hostState, shim);

// Synchronizes official VS Code Dark Modern / Light Modern theme state across `hostState`,
// `assetServer`, `workspace.getConfiguration('workbench')`, `vscode.window.activeColorTheme`,
// and any open built-in Aexus webviews.
function applyHostTheme(rawKind) {
  const kind = rawKind === 'light' ? 'light' : 'dark';
  const colorThemeName = kind === 'light' ? 'Default Light Modern' : 'Default Dark Modern';
  hostState.themeKind = kind;
  assetServer.setThemeKind(kind);
  if (shim.workspaceMod && typeof shim.workspaceMod.setHostDefault === 'function') {
    shim.workspaceMod.setHostDefault('workbench.colorTheme', colorThemeName);
    shim.workspaceMod.setHostDefault('workbench.preferredDarkColorTheme', 'Default Dark Modern');
    shim.workspaceMod.setHostDefault('workbench.preferredLightColorTheme', 'Default Light Modern');
  }
  shim.windowMod.setThemeKind(kind);

  // Notify open built-in Aexus session webviews without injecting unexpected frames into
  // strict schema-validated third-party extension protocols (WKWebView CSS vars handle those).
  if (shim.windowMod && shim.windowMod.webviews instanceof Map) {
    for (const [webviewId, rec] of shim.windowMod.webviews.entries()) {
      const extId = String((rec && rec.extensionId) || '').toLowerCase();
      if (extId.startsWith('aexus.')) {
        rpc.notify('webview.postMessage', {
          webviewId,
          message: {
            type: 'aexus.themeChanged',
            themeKind: kind,
            colorTheme: colorThemeName,
          },
        });
      }
    }
  }
  return kind;
}

let shuttingDown = false;
let initDone = false;
let initError = null;
let resolveInitWaiters = null;
const initReadyPromise = new Promise((resolve) => {
  resolveInitWaiters = resolve;
});

async function waitForInit(timeoutMs = 15000) {
  if (initDone) {
    if (initError) throw initError;
    return;
  }
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error('aexus-exthost timed out waiting for exthost.init to complete'));
    }, timeoutMs);
    timer.unref();
    initReadyPromise.then(() => {
      clearTimeout(timer);
      if (initError) reject(initError);
      else resolve();
    });
  });
}

async function handleMethod(method, params = {}) {
  if (method !== 'exthost.init' && method !== 'exthost.shutdown') {
    await waitForInit();
  }

  switch (method) {
    case 'exthost.init': {
      try {
        if (params.storageRoot) hostState.storageRoot = path.resolve(params.storageRoot);
        applyHostTheme(params.themeKind || hostState.themeKind);
        if (params.locale) hostState.locale = String(params.locale);
        if (params.appName) hostState.appName = String(params.appName);
        if (Array.isArray(params.workspaceFolders)) {
          shim.workspaceMod.setWorkspaceFolders(params.workspaceFolders);
        }

        const { port, token } = await assetServer.start();
        hostState.discovered = discoverExtensions(params.extensionDirs || []);
        for (const rec of hostState.discovered.values()) {
          shim.workspaceMod.registerExtensionDefaults(rec.packageJSON);
        }
        // Re-assert official VS Code Dark/Light Modern theme defaults after extension defaults load.
        applyHostTheme(hostState.themeKind);

        initError = null;
        initDone = true;
        if (resolveInitWaiters) resolveInitWaiters();

        return {
          assetPort: port,
          assetToken: token,
          discoveredExtensions: summarizeDiscovered(hostState.discovered),
        };
      } catch (err) {
        initError = err;
        initDone = true;
        if (resolveInitWaiters) resolveInitWaiters();
        throw err;
      }
    }

    case 'exthost.activateExtension': {
      try {
        await shim.activateExtension(params.extensionId);
        return { ok: true };
      } catch (err) {
        return { ok: false, error: err && err.message ? err.message : String(err) };
      }
    }

    case 'exthost.openEngineSession': {
      try {
        return await launchers.openEngineSession(params);
      } catch (err) {
        const msg = err && err.message ? err.message : String(err);
        process.stderr.write(`[exthost] openEngineSession failed: ${err && err.stack ? err.stack : msg}\n`);
        return { ok: false, error: msg };
      }
    }

    case 'exthost.openView': {
      if (params.extensionId) {
        await shim.activateExtension(params.extensionId);
      }
      const res = await shim.windowMod.openWebviewView(params.viewId, {
        extensionId: params.extensionId,
        tabId: params.tabId || params.sessionId,
        title: params.title,
      });
      return { webviewId: res.webviewId, htmlUrl: res.htmlUrl };
    }

    case 'exthost.executeCommand': {
      if (params.extensionId) {
        await shim.activateExtension(params.extensionId);
      }
      const args = Array.isArray(params.args) ? params.args : [];
      const result = await shim.executeCommand(params.command, ...args);
      return { result: result === undefined ? null : result };
    }

    case 'exthost.setWorkspaceFolders': {
      shim.workspaceMod.setWorkspaceFolders(params.workspaceFolders || []);
      return { ok: true };
    }

    case 'exthost.setTheme': {
      applyHostTheme(params.themeKind);
      return { ok: true };
    }

    case 'exthost.disposeWebview': {
      const wvId = params.webviewId || (params.sessionId ? hostState.sessionToWebview.get(params.sessionId) : null);
      if (wvId) {
        shim.windowMod.handleWebviewDispose(wvId);
        hostState.cleanupWebviewRefs(wvId);
      }
      if (params.sessionId) {
        hostState.sessionToWebview.delete(params.sessionId);
      }
      return { ok: true };
    }

    case 'webview.didReceiveMessage': {
      shim.windowMod.handleWebviewMessage(params.webviewId, params.message);
      return { ok: true };
    }

    case 'webview.didChangeVisibility': {
      shim.windowMod.handleWebviewVisibility(params.webviewId, params.visible, params.active);
      return { ok: true };
    }

    case 'webview.didUpdateState': {
      shim.windowMod.handleWebviewStateUpdate(params.webviewId, params.stateJson);
      return { ok: true };
    }

    case 'webview.didDispose': {
      shim.windowMod.handleWebviewDispose(params.webviewId);
      hostState.cleanupWebviewRefs(params.webviewId);
      return { ok: true };
    }

    case 'exthost.shutdown': {
      shuttingDown = true;
      await shim.deactivateAllExtensions();
      await killAllTrackedChildren(220);
      await assetServer.close();
      setTimeout(() => process.exit(0), 25).unref();
      return { ok: true };
    }

    default:
      throw Object.assign(new Error(`Method not found: ${method}`), { rpcCode: -32601 });
  }
}

async function handleMessage(msg) {
  if (!msg || typeof msg !== 'object') return;

  // Incoming response to a Node -> Rust request
  if (msg.id !== undefined && msg.method === undefined) {
    const pending = pendingRequests.get(msg.id);
    if (pending) {
      clearTimeout(pending.timer);
      pendingRequests.delete(msg.id);
      pending.resolve(msg.error ? undefined : msg.result);
    }
    return;
  }

  // Incoming request or notification from Rust -> Node
  if (typeof msg.method === 'string') {
    const hasId = msg.id !== undefined && msg.id !== null;
    try {
      const result = await handleMethod(msg.method, msg.params || {});
      if (hasId) rpc.respond(msg.id, result);
    } catch (err) {
      const code = err && typeof err.rpcCode === 'number' ? err.rpcCode : -32603;
      const message = err && err.message ? err.message : String(err);
      process.stderr.write(`[exthost] Error in ${msg.method}: ${err && err.stack ? err.stack : message}\n`);
      if (hasId) rpc.respondError(msg.id, code, message);
    }
  }
}

process.on('uncaughtException', (err) => {
  process.stderr.write(`[exthost] uncaughtException: ${err && err.stack ? err.stack : err}\n`);
});

process.on('unhandledRejection', (reason) => {
  process.stderr.write(`[exthost] unhandledRejection: ${reason && reason.stack ? reason.stack : reason}\n`);
});

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch (err) {
    process.stderr.write(`[exthost] Invalid JSON-RPC line: ${err.message}\n`);
    return;
  }
  void handleMessage(parsed).catch((err) => {
    process.stderr.write(`[exthost] handleMessage error: ${err && err.stack ? err.stack : err}\n`);
  });
});

rl.on('close', () => {
  if (!shuttingDown) {
    shuttingDown = true;
    void (async () => {
      try { await shim.deactivateAllExtensions(); } catch (_) { /* ignore */ }
      try { await killAllTrackedChildren(220); } catch (_) { /* ignore */ }
      try { await assetServer.close(); } catch (_) { /* ignore */ }
      process.exit(0);
    })();
  }
});
