'use strict';

// Capture raw stdout writer BEFORE anything else so extension console.log calls
// never corrupt the NDJSON JSON-RPC 2.0 stream on stdout.
const rawStdoutWrite = process.stdout.write.bind(process.stdout);
process.stdout.write = (chunk, encoding, cb) => process.stderr.write(chunk, encoding, cb);

const formatArgs = (...args) => args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ') + '\n';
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

const readline = require('node:readline');
const childProcess = require('node:child_process');
const os = require('node:os');
const path = require('node:path');

// Augment process.env.PATH so minimal-PATH invocations (e.g. macOS Finder launch
// or headless tests) still resolve user-installed CLIs (opencode, claude, codex,
// pi, kilo, agy, dsh, node).
(function augmentProcessPath() {
  const home = os.homedir();
  const extraDirs = [
    path.join(home, '.local', 'node-current', 'bin'),
    path.join(home, '.fnm', 'aliases', 'default', 'bin'),
    path.join(home, '.npm-global', 'bin'),
    path.join(home, '.local', 'bin'),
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
const origSpawn = childProcess.spawn;
childProcess.spawn = function trackedSpawn(...args) {
  const child = origSpawn.apply(this, args);
  if (child && child.pid) {
    trackedChildren.add(child);
    child.once('exit', () => trackedChildren.delete(child));
  }
  return child;
};
const origFork = childProcess.fork;
childProcess.fork = function trackedFork(...args) {
  const child = origFork.apply(this, args);
  if (child && child.pid) {
    trackedChildren.add(child);
    child.once('exit', () => trackedChildren.delete(child));
  }
  return child;
};

function killAllTrackedChildren() {
  for (const child of Array.from(trackedChildren)) {
    try {
      if (!child.killed && child.pid) {
        child.kill('SIGTERM');
      }
    } catch (_) { /* ignore */ }
  }
  setTimeout(() => {
    for (const child of Array.from(trackedChildren)) {
      try {
        if (!child.killed && child.pid) {
          child.kill('SIGKILL');
        }
      } catch (_) { /* ignore */ }
    }
    trackedChildren.clear();
  }, 300).unref();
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
  sessionToWebview: new Map(),
  _machineId: null,
};

const shim = createVscodeShim(hostState);
const launchers = createEngineLaunchers(hostState, shim);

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
        if (params.themeKind) {
          hostState.themeKind = params.themeKind === 'light' ? 'light' : 'dark';
          assetServer.setThemeKind(hostState.themeKind);
          shim.windowMod.setThemeKind(hostState.themeKind);
        }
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
      return await launchers.openEngineSession(params);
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
      const kind = params.themeKind === 'light' ? 'light' : 'dark';
      hostState.themeKind = kind;
      assetServer.setThemeKind(kind);
      shim.windowMod.setThemeKind(kind);
      return { ok: true };
    }

    case 'exthost.disposeWebview': {
      const wvId = params.webviewId || (params.sessionId ? hostState.sessionToWebview.get(params.sessionId) : null);
      if (wvId) {
        shim.windowMod.handleWebviewDispose(wvId);
        for (const [sid, id] of hostState.sessionToWebview.entries()) {
          if (id === wvId) hostState.sessionToWebview.delete(sid);
        }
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
      return { ok: true };
    }

    case 'exthost.shutdown': {
      shuttingDown = true;
      await shim.deactivateAllExtensions();
      killAllTrackedChildren();
      await assetServer.close();
      setTimeout(() => process.exit(0), 50).unref();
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
  handleMessage(parsed);
});

rl.on('close', async () => {
  if (!shuttingDown) {
    shuttingDown = true;
    try { await shim.deactivateAllExtensions(); } catch (_) { /* ignore */ }
    killAllTrackedChildren();
    try { await assetServer.close(); } catch (_) { /* ignore */ }
    process.exit(0);
  }
});
