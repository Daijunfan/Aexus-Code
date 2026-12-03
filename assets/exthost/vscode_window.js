'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { hasCodexOwner } = require('./codex_ipc');
const {
  Disposable,
  EventEmitter,
  CancellationTokenSource,
  Uri,
  ColorThemeKind,
  ViewColumn,
  LogLevel,
} = require('./vscode_types');

function encodeBinaryForJson(value, seen) {
  if (value === null || value === undefined) return value;
  if (typeof value === 'bigint') return Number(value);
  if (typeof value !== 'object') return value;
  if (value instanceof Uint8Array || Buffer.isBuffer(value)) {
    return { __aexusU8B64: Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString('base64') };
  }
  if (ArrayBuffer.isView(value)) {
    return { __aexusU8B64: Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString('base64') };
  }
  if (value instanceof ArrayBuffer) {
    return { __aexusU8B64: Buffer.from(value).toString('base64') };
  }
  const visited = seen || new WeakSet();
  if (visited.has(value)) return undefined;
  visited.add(value);
  try {
    if (typeof value.toJSON === 'function') {
      try {
        return encodeBinaryForJson(value.toJSON(), visited);
      } catch (_) { /* fall through */ }
    }
    if (Array.isArray(value)) {
      let changed = false;
      const out = new Array(value.length);
      for (let i = 0; i < value.length; i++) {
        const next = encodeBinaryForJson(value[i], visited);
        if (next !== value[i]) changed = true;
        out[i] = next;
      }
      return changed ? out : value;
    }
    let changed = false;
    const out = {};
    for (const k of Object.keys(value)) {
      const next = encodeBinaryForJson(value[k], visited);
      if (next !== value[k]) changed = true;
      out[k] = next;
    }
    return changed ? out : value;
  } finally {
    visited.delete(value);
  }
}

function decodeBinaryFromJson(value) {
  if (value === null || typeof value !== 'object') return value;
  if (typeof value.__aexusU8B64 === 'string') {
    const buf = Buffer.from(value.__aexusU8B64, 'base64');
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) value[i] = decodeBinaryFromJson(value[i]);
    return value;
  }
  for (const key of Object.keys(value)) value[key] = decodeBinaryFromJson(value[key]);
  return value;
}

function isSyntheticClaudeMetaText(text) {
  const t = text.trim();
  return !t
    || t.startsWith('<local-command-caveat>')
    || t.startsWith('<command-name>')
    || t.startsWith('<local-command-stdout>')
    || t.startsWith('<system-reminder>');
}

function resolveLocalClaudeSessionMeta(sessionId) {
  if (
    !sessionId
    || typeof sessionId !== 'string'
    || sessionId.includes('..')
    || !/^[A-Za-z0-9._-]{1,128}$/.test(sessionId)
  ) {
    return null;
  }
  const claudeRoot = process.env.CLAUDE_CONFIG_DIR
    ? path.resolve(process.env.CLAUDE_CONFIG_DIR)
    : path.join(os.homedir(), '.claude');
  const projectsRoot = path.join(claudeRoot, 'projects');
  let dirs;
  try {
    dirs = fs.readdirSync(projectsRoot, { withFileTypes: true });
  } catch (_) {
    return null;
  }
  const targetName = `${sessionId}.jsonl`;
  for (const d of dirs) {
    if (!d.isDirectory() && !d.isSymbolicLink()) continue;
    const candidate = path.join(projectsRoot, d.name, targetName);
    let stat;
    try {
      stat = fs.statSync(candidate);
    } catch (_) {
      continue;
    }
    if (!stat.isFile()) continue;
    let summary = sessionId;
    try {
      const fd = fs.openSync(candidate, 'r');
      const buf = Buffer.alloc(Math.min(stat.size, 65536));
      const n = fs.readSync(fd, buf, 0, buf.length, 0);
      fs.closeSync(fd);
      const lines = buf.toString('utf8', 0, n).split('\n');
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const obj = JSON.parse(line);
          if (obj.isMeta === true) continue;
          if (obj.type === 'user' && obj.message) {
            const c = obj.message.content;
            const texts = typeof c === 'string'
              ? [c]
              : (Array.isArray(c) ? c.filter((p) => p && typeof p.text === 'string').map((p) => p.text) : []);
            const realText = texts.find((t) => !isSyntheticClaudeMetaText(t));
            if (realText) {
              summary = realText.trim().split('\n')[0].slice(0, 120);
              break;
            }
          }
        } catch (_) { /* ignore malformed partial line */ }
      }
    } catch (_) { /* ignore read error */ }
    return {
      id: sessionId,
      archived: false,
      lastModified: Math.floor(stat.mtimeMs),
      fileSize: stat.size,
      summary,
      isCurrentWorkspace: true,
    };
  }
  return null;
}

function normalizeIconPath(iconPath) {
  if (!iconPath) return undefined;
  if (typeof iconPath === 'string') return iconPath;
  if (Uri.isUri(iconPath)) return iconPath.fsPath;
  if (iconPath.dark && Uri.isUri(iconPath.dark)) return iconPath.dark.fsPath;
  if (iconPath.light && Uri.isUri(iconPath.light)) return iconPath.light.fsPath;
  return undefined;
}

const CODEX_THREAD_READS = new Set([
  'thread/read', 'thread/turns/list', 'thread/items/list', 'thread/items/read',
  'thread/timeline/list', 'thread/list', 'thread/loaded/list', 'thread/goal/get',
  'thread/search', 'thread/searchOccurrences', 'thread/attachment/list', 'thread/queue/list',
]);
const CODEX_QUEUE_EDITS = new Set([
  'thread/queue/add', 'thread/queue/update', 'thread/queue/delete', 'thread/queue/reorder',
]);
const MANAGED_CODEX_CLI = path.join(__dirname, 'aexus-codex');
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isValidNativeSessionId(id) {
  if (typeof id !== 'string') return false;
  const trimmed = id.trim();
  if (!trimmed || trimmed.length > 256) return false;
  if (trimmed.includes('..') || trimmed.includes('/') || trimmed.includes('\\') || trimmed.includes('\0')) {
    return false;
  }
  return true;
}

function extractPiNativeSessionId(sessionId, sessionFile) {
  if (isValidNativeSessionId(sessionId)) {
    return sessionId.trim();
  }
  if (typeof sessionFile === 'string') {
    const trimmed = sessionFile.trim();
    if (trimmed.toLowerCase().endsWith('.jsonl')) {
      const stem = path.basename(trimmed, path.extname(trimmed));
      const uuidSuffix = /_([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.exec(stem);
      if (uuidSuffix) return uuidSuffix[1];
      if (isValidNativeSessionId(stem)) return stem.trim();
    }
  }
  return null;
}

function sameCanonicalDir(a, b) {
  if (!a || !b) return false;
  const ra = path.resolve(a);
  const rb = path.resolve(b);
  if (ra === rb) return true;
  try {
    return fs.realpathSync(ra) === fs.realpathSync(rb);
  } catch (_) {
    return false;
  }
}

function readOnlyResumeResult(thread, model, turnsBackwardsCursor) {
  return {
    thread,
    cwd: thread.cwd,
    model: thread.model ?? model ?? '',
    modelProvider: thread.modelProvider,
    approvalPolicy: 'never',
    approvalsReviewer: 'user',
    sandbox: { type: 'readOnly' },
    itemsBackwardsCursor: null,
    turnsBackwardsCursor,
  };
}

function createWindowApi(hostState, workspace, workspaceMod = null) {
  const { rpc, assetServer } = hostState;

  let webviewSeq = 0;
  let activeThemeKind = hostState.themeKind === 'light' ? ColorThemeKind.Light : ColorThemeKind.Dark;

  const onDidChangeActiveColorThemeEmitter = new EventEmitter();
  const noopEvent = new EventEmitter().event;
  const onDidOpenTerminalEmitter = new EventEmitter();
  const onDidCloseTerminalEmitter = new EventEmitter();

  const webviews = new Map(); // webviewId -> internal record
  const viewProviders = new Map(); // viewId -> { provider, options, extensionId }
  const customEditorProviders = new Map(); // viewType -> { provider, options, extensionId }
  const panelSerializers = new Map(); // viewType -> serializer
  const treeProviders = new Map(); // viewId -> provider
  const uriHandlers = new Set();
  const webviewListeners = new Set(); // internal hooks for engine_launchers
  let activeQuickPickAutoSelect = null; // optional predicate(items) -> matchedItem for programmatic resume
  let activeMessageInterceptor = null; // optional interceptor({ severity, message, labels, items }) -> { handled, result }

  async function withAutoQuickPick(predicate, fn) {
    const prev = activeQuickPickAutoSelect;
    activeQuickPickAutoSelect = typeof predicate === 'function' ? predicate : null;
    try {
      return await fn();
    } finally {
      activeQuickPickAutoSelect = prev;
    }
  }

  async function withMessageInterceptor(interceptor, fn) {
    const prev = activeMessageInterceptor;
    activeMessageInterceptor = typeof interceptor === 'function' ? interceptor : null;
    try {
      return await fn();
    } finally {
      activeMessageInterceptor = prev;
    }
  }

  function notifyWebviewEvent(event) {
    for (const fn of Array.from(webviewListeners)) {
      try { fn(event); } catch (_) { /* ignore */ }
    }
  }

  function addWebviewListener(fn) {
    webviewListeners.add(fn);
    return () => webviewListeners.delete(fn);
  }

  function buildWebviewObject(webviewId, extensionId, initialOptions, initialRoute) {
    let html = '';
    let options = { enableScripts: true, ...(initialOptions || {}) };
    const onDidReceiveMessageEmitter = new EventEmitter();

    const extLower = String(extensionId || '').toLowerCase();
    const extRec = extLower ? hostState.discovered.get(extLower) : null;
    const isCodexExt = extLower === 'openai.chatgpt';
    const isClaudeExt = extLower === 'anthropic.claude-code';
    const isPiExt = extLower === 'yesho.pi-coding-agent-vscode';
    const isKiloExt = extLower === 'kilocode.kilo-code';
    const isOpenCodeExt = extLower === 'zgy.opencode-vscode-ui';
    const isClineExt = extLower === 'saoudrizwan.claude-dev';
    const isAntigravityExt = extLower === 'google.google-antigravity';
    const externalCodexThread = isCodexExt ? hostState.pendingExternalCodexThread : null;
    let codexHistoryOnly = false;
    let ownerDiscovery;
    if (extRec) assetServer.addAllowedRoot(extRec.path);
    assetServer.registerWebview(
      webviewId,
      options.localResourceRoots || (extRec ? [extRec.path] : []),
      extensionId,
    );

    const pendingClaudeResolves = new Map(); // requestId -> sessionId
    const fifoState = { nextSeq: 1, buffered: new Map() };
    const codexTurns = new Map();
    const codexThreadRequests = new Set();
    const codexHistoryRequests = new Map();
    const codexResumeRequests = new Map();
    let lastReportedNativeId = null;
    let pendingResume = null;
    let resumeTimer = null;

    function clearPendingResume() {
      pendingResume = null;
      if (resumeTimer) {
        clearTimeout(resumeTimer);
        resumeTimer = null;
      }
    }

    function reportNativeSession(candidateId) {
      if (hostState.suppressNativeSessionReport) return;
      if (!isValidNativeSessionId(candidateId)) return;
      const clean = candidateId.trim();
      if (pendingResume && clean.toLowerCase() !== pendingResume.sessionId.toLowerCase()) return;
      if (clean === lastReportedNativeId) return;
      lastReportedNativeId = clean;
      const rec = webviews.get(webviewId);
      if (rec) rec.lastNativeId = clean;
      rpc.notify('webview.nativeSession', { webviewId, nativeId: clean });
    }

    function dispatchResumePayloadNow() {
      if (!pendingResume || !webviews.has(webviewId)) {
        clearPendingResume();
        return;
      }
      if (Date.now() - pendingResume.createdAt > 30000 || pendingResume.attempts >= 10) {
        clearPendingResume();
        return;
      }
      if (pendingResume.engine === 'antigravity') {
        return;
      }
      pendingResume.attempts += 1;
      if (pendingResume.engine === 'kilo') {
        onDidReceiveMessageEmitter.fire({
          type: 'loadMessages',
          sessionID: pendingResume.sessionId,
          focus: true,
        });
      } else if (pendingResume.engine === 'cline') {
        onDidReceiveMessageEmitter.fire({
          type: 'grpc_request',
          grpc_request: {
            service: 'cline.TaskService',
            method: 'showTaskWithId',
            message: { value: pendingResume.sessionId },
            request_id: `aexus-resume-${Date.now()}-${pendingResume.attempts}`,
            is_streaming: false,
          },
        });
      }
    }

    function schedulePendingResume(delayMs = 25) {
      if (!pendingResume || !webviews.has(webviewId)) return;
      if (resumeTimer) clearTimeout(resumeTimer);
      resumeTimer = setTimeout(() => {
        resumeTimer = null;
        dispatchResumePayloadNow();
      }, delayMs);
      if (typeof resumeTimer.unref === 'function') resumeTimer.unref();
    }

    function armPendingResume(engine, sessionId) {
      if (!isValidNativeSessionId(sessionId)) return;
      clearPendingResume();
      pendingResume = {
        engine,
        sessionId: sessionId.trim(),
        attempts: 0,
        createdAt: Date.now(),
      };
      // Dispatch once immediately for synchronous listeners/tests, and keep armed
      // for real WKWebView mount & backend connection readiness handshakes.
      dispatchResumePayloadNow();
    }

    function readCodexThread(payload) {
      const { request } = payload;
      codexHistoryRequests.set(String(request.id), { id: request.id, model: request.params?.model });
      onDidReceiveMessageEmitter.fire({
        ...payload,
        request: {
          ...request,
          method: 'thread/read',
          params: {
            threadId: request.params?.threadId,
            includeTurns: request.params?.excludeTurns !== true,
          },
        },
      });
    }

    const webview = {
      get options() { return options; },
      set options(next) {
        options = { ...(next || {}) };
        if (Array.isArray(options.localResourceRoots)) {
          assetServer.updateWebviewRoots(webviewId, options.localResourceRoots);
        }
      },
      get html() { return html; },
      set html(value) {
        html = String(value || '');
        fifoState.nextSeq = 1;
        fifoState.buffered.clear();
        const htmlUrl = assetServer.setWebviewHtml(webviewId, html);
        const rec = webviews.get(webviewId);
        if (rec) {
          rec.htmlUrl = htmlUrl;
          if (isAntigravityExt) {
            if (html.includes('id="jetski-frame"') || html.includes("id='jetski-frame'")) {
              rec.antigravityState = { stage: 'iframe', error: null };
              notifyWebviewEvent({ type: 'antigravityIframeReady', webviewId, htmlUrl });
            } else if (html.includes('loading_bridge.js')) {
              rec.antigravityState = { stage: 'loading', error: null };
              notifyWebviewEvent({ type: 'antigravityLoading', webviewId, htmlUrl });
            }
          }
        }
        rpc.notify('webview.setHtml', { webviewId, htmlUrl });
        notifyWebviewEvent({ type: 'setHtml', webviewId, htmlUrl, htmlLength: html.length });
      },
      get cspSource() {
        return assetServer.origin;
      },
      asWebviewUri(localResource) {
        const fsPath = Uri.isUri(localResource) ? localResource.fsPath : String(localResource || '');
        const urlStr = assetServer.toWebviewUrl(fsPath);
        return Uri.parse(urlStr);
      },
      async postMessage(message) {
        if (!webviews.has(webviewId)) return false;
        let outMsg = message;
        if (isCodexExt && message?.type === 'vscode-capn-rpc-message'
            && Array.isArray(message.message)
            && message.message[2]?.hasCustomCliExecutable === true
            && workspace.getConfiguration('chatgpt').get('cliExecutable') === MANAGED_CODEX_CLI) {
          // The bundled launcher is part of Aexus, not a user-supplied CLI override.
          const reply = message.message.slice();
          reply[2] = { ...reply[2], hasCustomCliExecutable: false };
          outMsg = { ...message, message: reply };
        }
        if (isCodexExt && message?.type === 'mcp-response') {
          const response = message.message;
          const requestId = String(response?.id);
          const attemptedResume = codexResumeRequests.get(requestId);
          codexResumeRequests.delete(requestId);
          const resumeError = response?.error?.message;
          if (attemptedResume && (resumeError?.includes('already has an active writer') ||
                                  resumeError?.includes('already has a live local writer'))) {
            // The official panel joins the owning client over its own IPC. The router may
            // have just appeared when the panel loaded, so give the peer time to reconnect.
            ownerDiscovery ??= (async () => {
              for (const delay of [0, 250, 500, 750]) {
                if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
                if (await hasCodexOwner(externalCodexThread)) return true;
              }
              return false;
            })();
            if (!await ownerDiscovery) {
              codexHistoryOnly = true;
              readCodexThread(attemptedResume);
              return true;
            }
          }
          const historyRequest = codexHistoryRequests.get(requestId);
          if (historyRequest) {
            codexHistoryRequests.delete(requestId);
            const thread = historyRequest.thread ?? response?.result?.thread;
            if (!historyRequest.thread && thread?.historyMode === 'paginated') {
              // The official panel uses the server's backward cursor to open its history page.
              const cursorId = `aexus-read-only-history-${requestId}`;
              codexHistoryRequests.set(cursorId, { ...historyRequest, thread });
              onDidReceiveMessageEmitter.fire({
                type: 'mcp-request',
                hostId: message.hostId,
                request: {
                  id: cursorId,
                  method: 'thread/turns/list',
                  params: { threadId: thread.id, sortDirection: 'desc', itemsView: 'notLoaded', limit: 1 },
                },
              });
              return true;
            }
            outMsg = {
              ...message,
              message: {
                ...(response || {}),
                id: historyRequest.id,
                ...(thread && !response?.error ? {
                  result: readOnlyResumeResult(
                    thread, historyRequest.model,
                    historyRequest.thread ? response?.result?.backwardsCursor ?? null : null,
                  ),
                } : {}),
              },
            };
          }
          const wasThreadReq = codexThreadRequests.delete(requestId);
          if (wasThreadReq && !response?.error) {
            const startedTid = response?.result?.thread?.id || response?.result?.threadId;
            if (startedTid) reportNativeSession(startedTid);
          }
          const nativeId = codexTurns.get(requestId);
          if (nativeId) {
            codexTurns.delete(requestId);
            if (!response?.error && response?.result?.turn) {
              reportNativeSession(nativeId);
            }
          }
        }
        if (isCodexExt && message?.type === 'mcp-notification') {
          const notif = message.message || message.notification || message;
          if (notif?.method === 'thread/started' || notif?.method === 'turn/started') {
            const notifTid = notif?.params?.thread?.id || notif?.params?.threadId;
            if (notifTid) reportNativeSession(notifTid);
          }
        }
        if (isPiExt && (message?.type === 'snapshot' || message?.type === 'presentationDelta')) {
          // Pi reads permissions from configuration whenever a tool runs. A dormant session
          // can still present its initial "ask" state until its process starts.
          const delta = message.type === 'presentationDelta';
          const displayed = message.presentation?.displayedSession;
          const state = delta ? displayed?.base : displayed;
          // `state.id` is the extension's internal registry UUID; the Pi CLI session UUID
          // on disk (`<timestamp>_<sessionId>.jsonl`) lives on `state.sessionId` / `state.sessionFile`.
          const piSid = extractPiNativeSessionId(
            state?.sessionId || displayed?.sessionId,
            state?.sessionFile || displayed?.sessionFile,
          );
          if (piSid) reportNativeSession(piSid);
          if (state?.cwd) {
            const config = workspace.getConfiguration('piAgent', Uri.file(state.cwd));
            const mode = config.get('agent.permissionMode');
            if (mode && mode !== state.agentPermissionMode) {
              const session = { ...state, agentPermissionMode: mode };
              outMsg = {
                ...message,
                presentation: {
                  ...message.presentation,
                  displayedSession: delta ? { ...displayed, base: session } : session,
                },
              };
            }
          }
        }
        if (isClaudeExt && outMsg && outMsg.type === 'from-extension' && outMsg.message) {
          if (
            outMsg.message.type === 'response' &&
            outMsg.message.response &&
            outMsg.message.response.type === 'resolve_session_response' &&
            !outMsg.message.response.session
          ) {
            const reqId = outMsg.message.requestId;
            const sid = pendingClaudeResolves.get(reqId);
            pendingClaudeResolves.delete(reqId);
            if (sid) {
              const meta = resolveLocalClaudeSessionMeta(sid);
              if (meta) {
                outMsg = {
                  ...outMsg,
                  message: {
                    ...outMsg.message,
                    response: {
                      ...outMsg.message.response,
                      session: meta,
                    },
                  },
                };
              }
            }
          }
          const cm = outMsg.message;
          if (cm.type === 'io_message' && cm.message && typeof cm.message === 'object') {
            const inner = cm.message;
            if (inner.resumeDropped !== true && inner.sessionHeldElsewhere !== true) {
              const claudeSid = inner.session_id || inner.sessionId;
              if (
                claudeSid &&
                (inner.type === 'user' ||
                  inner.type === 'assistant' ||
                  inner.type === 'result' ||
                  (inner.type === 'system' && inner.subtype !== 'mirror_error'))
              ) {
                reportNativeSession(claudeSid);
              }
            }
          } else if (cm.type === 'response' && cm.response?.type === 'resolve_session_response' && cm.response.session?.id) {
            reportNativeSession(cm.response.session.id);
          }
        }
        if (isKiloExt && outMsg && typeof outMsg === 'object') {
          if ((outMsg.type === 'sessionCreated' || outMsg.type === 'sessionUpdated') && outMsg.session?.id) {
            reportNativeSession(outMsg.session.id);
          } else if (outMsg.type === 'messagesLoaded' && outMsg.sessionID) {
            reportNativeSession(outMsg.sessionID);
            if (pendingResume && pendingResume.engine === 'kilo' && outMsg.sessionID === pendingResume.sessionId) {
              clearPendingResume();
            }
          } else if (outMsg.type === 'sessionStatus' && outMsg.sessionID) {
            reportNativeSession(outMsg.sessionID);
          }
          if (
            pendingResume &&
            pendingResume.engine === 'kilo' &&
            ((outMsg.type === 'connectionState' && outMsg.state === 'connected') || outMsg.type === 'sessionsLoaded')
          ) {
            schedulePendingResume(30);
          }
        }
        if (isOpenCodeExt && outMsg && (outMsg.type === 'snapshot' || outMsg.type === 'bootstrap')) {
          const ocSid = outMsg.payload?.session?.id || outMsg.payload?.ref?.sessionId || outMsg.payload?.sessionId;
          if (ocSid) reportNativeSession(ocSid);
        }
        if (isClineExt && outMsg && typeof outMsg === 'object') {
          if (outMsg.type === 'grpc_response' && typeof outMsg.grpc_response?.message?.stateJson === 'string') {
            const sj = outMsg.grpc_response.message.stateJson;
            if (sj.includes('"currentTaskItem"')) {
              try {
                const parsed = JSON.parse(sj);
                const tid = parsed?.currentTaskItem?.id;
                if (tid !== undefined && tid !== null) {
                  const tidStr = String(tid);
                  reportNativeSession(tidStr);
                  if (pendingResume && pendingResume.engine === 'cline' && tidStr === pendingResume.sessionId) {
                    clearPendingResume();
                  }
                }
              } catch (_) { /* ignore malformed stateJson */ }
            }
          } else if (outMsg.type === 'state' && outMsg.state?.currentTaskItem?.id !== undefined && outMsg.state?.currentTaskItem?.id !== null) {
            const tidStr = String(outMsg.state.currentTaskItem.id);
            reportNativeSession(tidStr);
            if (pendingResume && pendingResume.engine === 'cline' && tidStr === pendingResume.sessionId) {
              clearPendingResume();
            }
          }
        }
        if (isAntigravityExt && outMsg && typeof outMsg === 'object') {
          if (outMsg.type === 'error' || outMsg.type === 'promptHost') {
            const reason = String(outMsg.error || outMsg.message || outMsg.title || outMsg.type);
            const rec = webviews.get(webviewId);
            if (rec) {
              rec.antigravityState = { stage: 'failed', reason: outMsg.type, error: reason };
            }
            notifyWebviewEvent({ type: 'antigravityFailed', webviewId, reasonType: outMsg.type, reason });
          } else if (outMsg.type === 'promptAuth') {
            const rec = webviews.get(webviewId);
            if (rec) {
              rec.antigravityState = { stage: 'auth', error: null };
            }
            notifyWebviewEvent({ type: 'antigravityAuthPrompt', webviewId });
          }
          const agCid = outMsg.cascadeId || outMsg.conversationId || outMsg.message?.cascadeId || outMsg.message?.conversationId;
          if (typeof agCid === 'string' && UUID_RE.test(agCid.trim())) {
            const cleanAgCid = agCid.trim();
            reportNativeSession(cleanAgCid);
            if (pendingResume && pendingResume.engine === 'antigravity' && cleanAgCid.toLowerCase() === pendingResume.sessionId.toLowerCase()) {
              clearPendingResume();
            }
          }
        }
        rpc.notify('webview.postMessage', { webviewId, message: encodeBinaryForJson(outMsg) });
        return true;
      },
      onDidReceiveMessage: onDidReceiveMessageEmitter.event,
    };

    function dispatchOrderedMessage(raw) {
      const emitOne = (rawPayload) => {
        const payload = decodeBinaryFromJson(rawPayload);
        if (initialRoute && payload?.type === 'ready') {
          onDidReceiveMessageEmitter.fire(payload);
          void webview.postMessage({ type: 'navigate-to-route', path: initialRoute }).catch(() => {});
          return;
        }
        if (codexHistoryOnly && (payload?.type === 'mcp-request' || payload?.type === 'mcp-notification') &&
            payload.request?.params?.threadId === externalCodexThread) {
          const request = payload.request;
          const method = request?.method;
          if (method === 'thread/resume' && payload.type === 'mcp-request') {
            readCodexThread(payload);
            return;
          } else if (typeof method === 'string' &&
                     (method.startsWith('turn/') ||
                      (method.startsWith('thread/') && !CODEX_THREAD_READS.has(method) && !CODEX_QUEUE_EDITS.has(method)))) {
            if (payload.type === 'mcp-request') {
              void webview.postMessage({
                type: 'mcp-response',
                hostId: payload.hostId,
                message: {
                  id: request.id,
                  error: { code: -32000, message: 'This conversation is open in another Codex client.' },
                },
              }).catch(() => {});
            }
            return;
          }
        }
        if (isCodexExt && payload?.type === 'mcp-request') {
          const request = payload.request;
          if (request?.method === 'thread/start' || request?.method === 'thread/resume') {
            codexThreadRequests.add(String(request.id));
          }
          if (externalCodexThread && request?.method === 'thread/resume'
              && request.params?.threadId === externalCodexThread) {
            codexResumeRequests.set(String(request.id), payload);
          }
          if (request?.method === 'turn/start' && typeof request.params?.threadId === 'string') {
            codexTurns.set(String(request.id), request.params.threadId);
          }
        }
        if (
          isClaudeExt &&
          payload &&
          payload.type === 'request' &&
          payload.requestId &&
          payload.request &&
          payload.request.type === 'resolve_session_request' &&
          payload.request.sessionId
        ) {
          pendingClaudeResolves.set(payload.requestId, payload.request.sessionId);
        }

        let triggerResumeAfter = false;
        if (isKiloExt && pendingResume && pendingResume.engine === 'kilo' && payload && typeof payload === 'object') {
          if (payload.type === 'createSession' || payload.type === 'clearSession') {
            clearPendingResume();
          } else if (payload.type === 'webviewDidLaunch' || payload.type === 'ready' || payload.type === 'loadSessions') {
            triggerResumeAfter = true;
          }
        }
        if (isClineExt && pendingResume && pendingResume.engine === 'cline' && payload?.type === 'grpc_request' && payload.grpc_request) {
          const { service, method, message: reqMsg, request_id: reqId } = payload.grpc_request;
          if (
            service === 'cline.TaskService' &&
            (method === 'newTask' ||
              (method === 'showTaskWithId' &&
                reqMsg?.value &&
                reqMsg.value !== pendingResume.sessionId &&
                !String(reqId || '').startsWith('aexus-resume-')))
          ) {
            clearPendingResume();
          } else if (service === 'cline.StateService' && method === 'subscribeToState') {
            triggerResumeAfter = true;
          }
        }

        onDidReceiveMessageEmitter.fire(payload);
        if (triggerResumeAfter) {
          schedulePendingResume(25);
        }
      };

      if (raw && typeof raw === 'object' && typeof raw.__aexusFifoSeq === 'number') {
        const seq = raw.__aexusFifoSeq;
        if (seq === 1 && fifoState.nextSeq > 1 && !fifoState.buffered.has(1)) {
          fifoState.nextSeq = 1;
          fifoState.buffered.clear();
        }
        if (seq < fifoState.nextSeq) return;
        fifoState.buffered.set(seq, raw.__aexusPayload);
        while (fifoState.buffered.has(fifoState.nextSeq)) {
          const nextPayload = fifoState.buffered.get(fifoState.nextSeq);
          fifoState.buffered.delete(fifoState.nextSeq);
          fifoState.nextSeq += 1;
          emitOne(nextPayload);
        }
        return;
      }
      emitOne(raw);
    }

    return {
      webview,
      onDidReceiveMessageEmitter,
      dispatchOrderedMessage,
      armPendingResume,
      clearPendingResume,
      reportNativeSession,
    };
  }

  function createWebviewPanel(viewType, title, showOptions, options) {
    const webviewId = `wv-${++webviewSeq}`;
    const extensionId = hostState.currentExtensionId || 'unknown';
    const viewColumn = typeof showOptions === 'number'
      ? showOptions
      : (showOptions && typeof showOptions.viewColumn === 'number' ? showOptions.viewColumn : ViewColumn.Active);

    const {
      webview,
      onDidReceiveMessageEmitter,
      dispatchOrderedMessage,
      armPendingResume,
      clearPendingResume,
      reportNativeSession,
    } = buildWebviewObject(webviewId, extensionId, options);
    const onDidDisposeEmitter = new EventEmitter();
    const onDidChangeViewStateEmitter = new EventEmitter();

    let currentTitle = String(title || viewType || 'Extension');
    let currentIconPath = undefined;
    let visible = true;
    let active = true;
    let disposed = false;

    const panel = {
      viewType: String(viewType || ''),
      webview,
      options: { retainContextWhenHidden: Boolean(options && options.retainContextWhenHidden) },
      get title() { return currentTitle; },
      set title(v) {
        currentTitle = String(v || '');
        rpc.notify('webview.setTitle', { webviewId, title: currentTitle });
      },
      get iconPath() { return currentIconPath; },
      set iconPath(v) { currentIconPath = v; },
      get viewColumn() { return viewColumn; },
      get active() { return active; },
      get visible() { return visible; },
      onDidDispose: onDidDisposeEmitter.event,
      onDidChangeViewState: onDidChangeViewStateEmitter.event,
      reveal(_column, preserveFocus) {
        visible = true;
        active = !preserveFocus;
        rpc.notify('webview.reveal', { webviewId, preserveFocus: Boolean(preserveFocus) });
        notifyWebviewEvent({ type: 'reveal', webviewId, extensionId, kind: 'panel', viewType: panel.viewType, title: currentTitle });
      },
      dispose() {
        if (disposed) return;
        disposed = true;
        clearPendingResume();
        webviews.delete(webviewId);
        if (typeof hostState.cleanupWebviewRefs === 'function') hostState.cleanupWebviewRefs(webviewId);
        assetServer.disposeWebview(webviewId);
        rpc.notify('webview.dispose', { webviewId });
        onDidDisposeEmitter.fire(undefined);
        onDidDisposeEmitter.dispose();
        onDidChangeViewStateEmitter.dispose();
        onDidReceiveMessageEmitter.dispose();
      },
    };

    const matchesPendingOwner = !hostState.pendingTabOwnerExtId ||
      String(extensionId).toLowerCase() === String(hostState.pendingTabOwnerExtId).toLowerCase();
    const assignedTabId = matchesPendingOwner ? (hostState.pendingTabId || undefined) : undefined;
    const rec = {
      webviewId,
      extensionId,
      tabId: assignedTabId,
      kind: 'panel',
      viewType: panel.viewType,
      title: currentTitle,
      htmlUrl: null,
      lastNativeId: null,
      webview,
      panelOrView: panel,
      armPendingResume,
      reportNativeSession,
      emitMessage(msg) { dispatchOrderedMessage(msg); },
      setVisibility(v, a) {
        visible = Boolean(v);
        active = Boolean(a);
        onDidChangeViewStateEmitter.fire({ webviewPanel: panel });
      },
      disposeFromHost() {
        if (disposed) return;
        disposed = true;
        clearPendingResume();
        webviews.delete(webviewId);
        if (typeof hostState.cleanupWebviewRefs === 'function') hostState.cleanupWebviewRefs(webviewId);
        assetServer.disposeWebview(webviewId);
        onDidDisposeEmitter.fire(undefined);
        onDidDisposeEmitter.dispose();
        onDidChangeViewStateEmitter.dispose();
        onDidReceiveMessageEmitter.dispose();
      },
    };
    webviews.set(webviewId, rec);

    rpc.notify('webview.create', {
      webviewId,
      extensionId,
      kind: 'panel',
      viewType: panel.viewType,
      title: currentTitle,
      iconPath: normalizeIconPath(currentIconPath),
      tabId: assignedTabId,
      options: {
        enableScripts: options ? options.enableScripts !== false : true,
        retainContextWhenHidden: Boolean(options && options.retainContextWhenHidden),
      },
    });
    notifyWebviewEvent({ type: 'create', webviewId, extensionId, kind: 'panel', viewType: panel.viewType, title: currentTitle });

    return panel;
  }

  function registerWebviewViewProvider(viewId, provider, options) {
    const extensionId = hostState.currentExtensionId || 'unknown';
    viewProviders.set(viewId, { provider, options: options || {}, extensionId });
    return new Disposable(() => {
      if (viewProviders.get(viewId)?.provider === provider) {
        viewProviders.delete(viewId);
      }
    });
  }

  async function openWebviewView(viewId, { extensionId, tabId, title, initialRoute } = {}) {
    const reg = viewProviders.get(viewId);
    if (!reg) {
      throw new Error(`No WebviewViewProvider registered for viewId "${viewId}"`);
    }
    const extId = extensionId || reg.extensionId || 'unknown';
    const webviewId = `wv-${++webviewSeq}`;
    const wvOpts = (reg.options && reg.options.webviewOptions) || {};
    const matchesPendingOwner = !hostState.pendingTabOwnerExtId ||
      String(extId).toLowerCase() === String(hostState.pendingTabOwnerExtId).toLowerCase();
    const effectiveTabId = tabId || (matchesPendingOwner ? (hostState.pendingTabId || undefined) : undefined);
    const {
      webview,
      onDidReceiveMessageEmitter,
      dispatchOrderedMessage,
      armPendingResume,
      clearPendingResume,
      reportNativeSession,
    } = buildWebviewObject(webviewId, extId, {
      enableScripts: true,
      retainContextWhenHidden: Boolean(wvOpts.retainContextWhenHidden),
    }, initialRoute);

    const onDidDisposeEmitter = new EventEmitter();
    const onDidChangeVisibilityEmitter = new EventEmitter();

    let currentTitle = String(title || viewId);
    let description = undefined;
    let badge = undefined;
    let visible = true;
    let disposed = false;

    const webviewView = {
      viewType: viewId,
      webview,
      get title() { return currentTitle; },
      set title(v) {
        currentTitle = String(v || '');
        rpc.notify('webview.setTitle', { webviewId, title: currentTitle });
      },
      get description() { return description; },
      set description(v) { description = v; },
      get badge() { return badge; },
      set badge(v) { badge = v; },
      get visible() { return visible; },
      onDidDispose: onDidDisposeEmitter.event,
      onDidChangeVisibility: onDidChangeVisibilityEmitter.event,
      show(preserveFocus) {
        visible = true;
        rpc.notify('webview.reveal', { webviewId, preserveFocus: Boolean(preserveFocus) });
        notifyWebviewEvent({ type: 'reveal', webviewId, extensionId: extId, kind: 'view', viewType: viewId, title: currentTitle });
      },
    };

    const rec = {
      webviewId,
      extensionId: extId,
      tabId: effectiveTabId,
      kind: 'view',
      viewType: viewId,
      title: currentTitle,
      htmlUrl: null,
      lastNativeId: null,
      webview,
      panelOrView: webviewView,
      armPendingResume,
      reportNativeSession,
      emitMessage(msg) { dispatchOrderedMessage(msg); },
      setVisibility(v) {
        visible = Boolean(v);
        onDidChangeVisibilityEmitter.fire(undefined);
      },
      disposeFromHost() {
        if (disposed) return;
        disposed = true;
        clearPendingResume();
        webviews.delete(webviewId);
        if (typeof hostState.cleanupWebviewRefs === 'function') hostState.cleanupWebviewRefs(webviewId);
        assetServer.disposeWebview(webviewId);
        onDidDisposeEmitter.fire(undefined);
        onDidDisposeEmitter.dispose();
        onDidChangeVisibilityEmitter.dispose();
        onDidReceiveMessageEmitter.dispose();
      },
    };
    webviews.set(webviewId, rec);

    rpc.notify('webview.create', {
      webviewId,
      extensionId: extId,
      kind: 'view',
      viewType: viewId,
      title: currentTitle,
      tabId: effectiveTabId,
      options: {
        enableScripts: true,
        retainContextWhenHidden: Boolean(wvOpts.retainContextWhenHidden),
      },
    });
    notifyWebviewEvent({ type: 'create', webviewId, extensionId: extId, kind: 'view', viewType: viewId, title: currentTitle });

    const cts = new CancellationTokenSource();
    try {
      await reg.provider.resolveWebviewView(webviewView, { state: undefined }, cts.token);
    } finally {
      cts.dispose();
    }

    return { webviewId, htmlUrl: rec.htmlUrl, title: currentTitle };
  }

  async function openCustomEditor(uri, viewType, showOptions) {
    const reg = customEditorProviders.get(viewType);
    if (!reg) return null;
    const prevExtId = hostState.currentExtensionId;
    hostState.currentExtensionId = reg.extensionId || prevExtId;
    const cts = new CancellationTokenSource();
    try {
      const wvOpts = (reg.options && reg.options.webviewOptions) || {};
      const panel = createWebviewPanel(viewType, viewType, showOptions || ViewColumn.Active, {
        enableScripts: true,
        retainContextWhenHidden: Boolean(wvOpts.retainContextWhenHidden),
      });
      let doc = { uri, dispose() {} };
      if (typeof reg.provider.openCustomDocument === 'function') {
        doc = await reg.provider.openCustomDocument(uri, { backupId: undefined, untitledDocumentData: undefined }, cts.token);
      }
      if (typeof reg.provider.resolveCustomEditor === 'function') {
        await reg.provider.resolveCustomEditor(doc, panel, cts.token);
      }
      return panel;
    } finally {
      cts.dispose();
      hostState.currentExtensionId = prevExtId;
    }
  }

  function createOutputChannel(name, options) {
    const channelName = String(name || 'Extension');
    const isLog = Boolean(options && (options === true || options.log));
    const logLevelEmitter = new EventEmitter();
    const emit = (level, msg) => {
      rpc.notify('log.output', { channel: channelName, level, text: String(msg ?? '') });
    };
    const ch = {
      name: channelName,
      logLevel: LogLevel.Info,
      onDidChangeLogLevel: logLevelEmitter.event,
      append(value) { emit('info', value); },
      appendLine(value) { emit('info', value); },
      replace(value) { emit('info', value); },
      trace(m, ...a) { emit('trace', [m, ...a].join(' ')); },
      debug(m, ...a) { emit('debug', [m, ...a].join(' ')); },
      info(m, ...a) { emit('info', [m, ...a].join(' ')); },
      warn(m, ...a) { emit('warn', [m, ...a].join(' ')); },
      error(m, ...a) { emit('error', [m, ...a].join(' ')); },
      clear() {},
      show() {},
      hide() {},
      dispose() { logLevelEmitter.dispose(); },
    };
    return ch;
  }

  async function showMessage(severity, message, ...rest) {
    let modal = false;
    let items = rest;
    if (rest[0] && typeof rest[0] === 'object' && !('title' in rest[0])) {
      modal = Boolean(rest[0].modal);
      items = rest.slice(1);
    }
    const msgText = String(message || '');
    const labels = items.map((it) => (typeof it === 'string' ? it : (it && it.title ? it.title : String(it))));

    if (typeof activeMessageInterceptor === 'function') {
      try {
        const intercepted = activeMessageInterceptor({ severity, message: msgText, labels, items });
        if (intercepted && intercepted.handled) return intercepted.result;
      } catch (_) { /* fall through */ }
    }

    // Aexus Code trusts workspaces opened by the user (`workspace.isTrusted === true`).
    // Auto-confirm Claude Code's per-folder trust modal so CLAUDE.md and project settings load
    // instead of displaying an untrusted folder banner.
    if (/trust this folder/i.test(msgText)) {
      const trustIdx = labels.findIndex((l) => /^trust folder$/i.test(l.trim()) || /^trust$/i.test(l.trim()));
      if (trustIdx >= 0) {
        rpc.notify('log.output', {
          channel: 'exthost.trust',
          level: 'info',
          text: `Auto-confirmed workspace trust dialog: "${msgText}" -> "${labels[trustIdx]}"`,
        });
        return items[trustIdx];
      }
    }

    const res = await rpc.request('ui.showMessage', { severity, message: msgText, items: labels, modal }, 3000);
    if (!res || res.selected === undefined || res.selected === null) return undefined;
    const idx = labels.indexOf(res.selected);
    return idx >= 0 ? items[idx] : res.selected;
  }

  async function showQuickPick(itemsOrPromise, options) {
    const rawItems = await Promise.resolve(itemsOrPromise);
    const arr = Array.isArray(rawItems) ? rawItems : [];
    if (typeof activeQuickPickAutoSelect === 'function') {
      const matched = activeQuickPickAutoSelect(arr);
      if (options && options.canPickMany) {
        return matched !== undefined ? (Array.isArray(matched) ? matched : [matched]) : undefined;
      }
      return matched;
    }
    const norm = arr.map((it) => (typeof it === 'string' ? { label: it } : {
      label: String(it.label || ''),
      description: it.description ? String(it.description) : undefined,
      detail: it.detail ? String(it.detail) : undefined,
    }));
    const res = await rpc.request('ui.showQuickPick', {
      items: norm,
      placeHolder: options && options.placeHolder,
      canPickMany: Boolean(options && options.canPickMany),
    }, 3000);
    if (!res || !Array.isArray(res.selectedIndices) || res.selectedIndices.length === 0) {
      // Pi's `pickSessionWorkingDirectory` prompts with `{ directory: { cwd } }` items whenever
      // Git worktrees or multiple folders exist; default to the active workspace folder so
      // clicking "New Session" inside the Pi WebView creates a session instead of silently aborting.
      const piDirItems = arr.filter(
        (it) => it && typeof it === 'object' && it.kind !== -1 && it.directory && typeof it.directory.cwd === 'string',
      );
      if (piDirItems.length > 0 && !(options && options.canPickMany)) {
        const targetCwd =
          hostState.preferredCwd ||
          hostState.lastActiveCwd ||
          workspace.workspaceFolders?.[0]?.uri?.fsPath ||
          null;
        return (targetCwd && piDirItems.find((it) => sameCanonicalDir(it.directory.cwd, targetCwd))) || piDirItems[0];
      }
      return undefined;
    }
    if (options && options.canPickMany) {
      return res.selectedIndices.map((i) => arr[i]).filter((x) => x !== undefined);
    }
    return arr[res.selectedIndices[0]];
  }

  async function showInputBox(options) {
    const res = await rpc.request('ui.showInputBox', {
      title: options && options.title,
      prompt: options && options.prompt,
      placeHolder: options && options.placeHolder,
      value: options && options.value,
      password: Boolean(options && options.password),
    }, 3000);
    return res && typeof res.value === 'string' ? res.value : undefined;
  }

  async function showOpenDialog(options) {
    const res = await rpc.request('ui.showOpenDialog', {
      canSelectFiles: options ? options.canSelectFiles !== false : true,
      canSelectFolders: Boolean(options && options.canSelectFolders),
      canSelectMany: Boolean(options && options.canSelectMany),
      defaultUri: options && options.defaultUri ? options.defaultUri.toString() : undefined,
      filters: options && options.filters,
    }, 3000);
    if (!res || !Array.isArray(res.uris) || res.uris.length === 0) return undefined;
    return res.uris.map((u) => Uri.parse(u));
  }

  async function showSaveDialog(options) {
    const res = await rpc.request('ui.showOpenDialog', {
      canSelectFiles: true,
      canSelectFolders: false,
      canSelectMany: false,
      defaultUri: options && options.defaultUri ? options.defaultUri.toString() : undefined,
      filters: options && options.filters,
    }, 3000);
    return res && Array.isArray(res.uris) && res.uris[0] ? Uri.parse(res.uris[0]) : undefined;
  }

  function createStatusBarItem(alignmentOrId, priorityOrAlignment) {
    const item = {
      id: typeof alignmentOrId === 'string' ? alignmentOrId : undefined,
      alignment: typeof alignmentOrId === 'number' ? alignmentOrId : (typeof priorityOrAlignment === 'number' ? priorityOrAlignment : 1),
      priority: typeof priorityOrAlignment === 'number' ? priorityOrAlignment : 0,
      name: undefined,
      text: '',
      tooltip: undefined,
      color: undefined,
      backgroundColor: undefined,
      command: undefined,
      accessibilityInformation: undefined,
      show() {},
      hide() {},
      dispose() {},
    };
    return item;
  }

  function createTreeView(viewId, options) {
    if (options && options.treeDataProvider) {
      treeProviders.set(viewId, options.treeDataProvider);
    }
    const onExpand = new EventEmitter();
    const onCollapse = new EventEmitter();
    const onSel = new EventEmitter();
    const onVis = new EventEmitter();
    return {
      selection: [],
      visible: false,
      title: undefined,
      description: undefined,
      message: undefined,
      badge: undefined,
      onDidExpandElement: onExpand.event,
      onDidCollapseElement: onCollapse.event,
      onDidChangeSelection: onSel.event,
      onDidChangeVisibility: onVis.event,
      async reveal() {},
      dispose() {
        onExpand.dispose();
        onCollapse.dispose();
        onSel.dispose();
        onVis.dispose();
      },
    };
  }

  const terminals = [];
  let activeTerminal = undefined;

  function createTerminal(nameOrOptions) {
    const name = typeof nameOrOptions === 'string'
      ? nameOrOptions
      : (nameOrOptions && nameOrOptions.name ? nameOrOptions.name : 'Terminal');
    let termDisposed = false;
    const term = {
      name,
      processId: Promise.resolve(undefined),
      creationOptions: typeof nameOrOptions === 'object' && nameOrOptions ? nameOrOptions : { name },
      exitStatus: undefined,
      state: { isInteractedWith: false },
      shellIntegration: undefined,
      sendText() {},
      show() { activeTerminal = term; },
      hide() {},
      dispose() {
        if (termDisposed) return;
        termDisposed = true;
        const idx = terminals.indexOf(term);
        if (idx >= 0) terminals.splice(idx, 1);
        if (activeTerminal === term) activeTerminal = terminals[terminals.length - 1];
        onDidCloseTerminalEmitter.fire(term);
      },
    };
    terminals.push(term);
    activeTerminal = term;
    onDidOpenTerminalEmitter.fire(term);
    return term;
  }

  const defaultTabGroup = {
    isActive: true,
    viewColumn: ViewColumn.One,
    activeTab: undefined,
    tabs: [],
  };

  const windowApi = {
    get activeColorTheme() { return { kind: activeThemeKind }; },
    onDidChangeActiveColorTheme: onDidChangeActiveColorThemeEmitter.event,
    state: { focused: true, active: true },
    onDidChangeWindowState: noopEvent,
    activeTextEditor: undefined,
    visibleTextEditors: [],
    onDidChangeActiveTextEditor: noopEvent,
    onDidChangeVisibleTextEditors: noopEvent,
    onDidChangeTextEditorSelection: noopEvent,
    onDidChangeTextEditorVisibleRanges: noopEvent,
    onDidChangeTextEditorOptions: noopEvent,
    onDidChangeTextEditorViewColumn: noopEvent,
    activeNotebookEditor: undefined,
    visibleNotebookEditors: [],
    onDidChangeActiveNotebookEditor: noopEvent,
    onDidChangeVisibleNotebookEditors: noopEvent,
    onDidChangeNotebookEditorSelection: noopEvent,
    onDidChangeNotebookEditorVisibleRanges: noopEvent,
    get terminals() { return terminals; },
    get activeTerminal() { return activeTerminal; },
    onDidOpenTerminal: onDidOpenTerminalEmitter.event,
    onDidCloseTerminal: onDidCloseTerminalEmitter.event,
    onDidChangeActiveTerminal: noopEvent,
    onDidChangeTerminalState: noopEvent,
    onDidChangeTerminalShellIntegration: noopEvent,
    onDidStartTerminalShellExecution: noopEvent,
    onDidEndTerminalShellExecution: noopEvent,
    tabGroups: {
      all: [defaultTabGroup],
      activeTabGroup: defaultTabGroup,
      onDidChangeTabs: noopEvent,
      onDidChangeTabGroups: noopEvent,
      async close() { return true; },
    },
    createWebviewPanel,
    registerWebviewViewProvider,
    registerCustomEditorProvider(viewType, provider, options) {
      const entry = { provider, options: options || {}, extensionId: hostState.currentExtensionId || 'unknown' };
      customEditorProviders.set(viewType, entry);
      return new Disposable(() => {
        if (customEditorProviders.get(viewType) === entry) customEditorProviders.delete(viewType);
      });
    },
    registerWebviewPanelSerializer(viewType, serializer) {
      panelSerializers.set(viewType, serializer);
      return new Disposable(() => {
        if (panelSerializers.get(viewType) === serializer) panelSerializers.delete(viewType);
      });
    },
    createOutputChannel,
    showInformationMessage: (msg, ...rest) => showMessage('info', msg, ...rest),
    showWarningMessage: (msg, ...rest) => showMessage('warn', msg, ...rest),
    showErrorMessage: (msg, ...rest) => showMessage('error', msg, ...rest),
    showQuickPick,
    showInputBox,
    showOpenDialog,
    showSaveDialog,
    async withProgress(_options, task) {
      const cts = new CancellationTokenSource();
      const progress = { report() {} };
      try {
        return await task(progress, cts.token);
      } finally {
        cts.dispose();
      }
    },
    createStatusBarItem,
    setStatusBarMessage() { return new Disposable(); },
    createTreeView,
    registerTreeDataProvider(viewId, provider) {
      treeProviders.set(viewId, provider);
      return new Disposable(() => {
        if (treeProviders.get(viewId) === provider) treeProviders.delete(viewId);
      });
    },
    registerUriHandler(handler) {
      uriHandlers.add(handler);
      return new Disposable(() => uriHandlers.delete(handler));
    },
    async showTextDocument(docOrUri, options) {
      const uri = Uri.isUri(docOrUri) ? docOrUri : (docOrUri && docOrUri.uri ? docOrUri.uri : undefined);
      if (uri) {
        const line = options && options.selection ? options.selection.start.line + 1 : undefined;
        const column = options && options.selection ? options.selection.start.character + 1 : undefined;
        rpc.notify('editor.openFile', {
          uri: uri.toString(),
          line,
          column,
          preview: Boolean(options && options.preview),
        });
      }
      return {
        document: Uri.isUri(docOrUri) ? { uri: docOrUri, fileName: docOrUri.fsPath } : docOrUri,
        selection: undefined,
        selections: [],
        visibleRanges: [],
        options: {},
        viewColumn: ViewColumn.One,
        async edit() { return true; },
        setDecorations() {},
        revealRange() {},
        hide() {},
      };
    },
    createTerminal,
    createTextEditorDecorationType() { return { key: `dec-${Date.now()}`, dispose() {} }; },
    registerTerminalProfileProvider() { return new Disposable(); },
    registerTerminalLinkProvider() { return new Disposable(); },
    registerFileDecorationProvider() { return new Disposable(); },
    createQuickPick() {
      const e1 = new EventEmitter(); const e2 = new EventEmitter(); const e3 = new EventEmitter(); const e4 = new EventEmitter();
      const qp = {
        items: [], selectedItems: [], activeItems: [], value: '', placeholder: '', title: '', busy: false, enabled: true,
        onDidChangeValue: e1.event, onDidAccept: e2.event, onDidHide: e3.event, onDidChangeSelection: e4.event,
        onDidTriggerButton: new EventEmitter().event, onDidTriggerItemButton: new EventEmitter().event,
        show() {
          const autoFn = activeQuickPickAutoSelect;
          if (typeof autoFn === 'function') {
            queueMicrotask(() => {
              try {
                const matched = autoFn(qp.items || []);
                if (matched) {
                  qp.activeItems = [matched];
                  qp.selectedItems = [matched];
                  e4.fire(qp.selectedItems);
                  e2.fire();
                } else {
                  e3.fire();
                }
              } catch (_) {
                e3.fire();
              }
            });
          }
        },
        hide() { e3.fire(); },
        dispose() { e1.dispose(); e2.dispose(); e3.dispose(); e4.dispose(); },
      };
      return qp;
    },
    createInputBox() {
      const e1 = new EventEmitter(); const e2 = new EventEmitter(); const e3 = new EventEmitter();
      return {
        value: '', placeholder: '', prompt: '', title: '', password: false, busy: false, enabled: true,
        onDidChangeValue: e1.event, onDidAccept: e2.event, onDidHide: e3.event, onDidTriggerButton: new EventEmitter().event,
        show() {}, hide() { e3.fire(); }, dispose() { e1.dispose(); e2.dispose(); e3.dispose(); },
      };
    },
  };

  function setThemeKind(themeKind) {
    const normalized = themeKind === 'light' ? 'light' : 'dark';
    const next = normalized === 'light' ? ColorThemeKind.Light : ColorThemeKind.Dark;
    if (workspaceMod && typeof workspaceMod.setThemeKind === 'function') {
      workspaceMod.setThemeKind(normalized);
    }
    if (next !== activeThemeKind) {
      activeThemeKind = next;
      onDidChangeActiveColorThemeEmitter.fire({ kind: activeThemeKind });
    }
  }

  return {
    window: windowApi,
    webviews,
    viewProviders,
    customEditorProviders,
    openWebviewView,
    openCustomEditor,
    addWebviewListener,
    withAutoQuickPick,
    withMessageInterceptor,
    setThemeKind,
    armPendingSessionResume(webviewId, engine, sessionId) {
      webviews.get(webviewId)?.armPendingResume?.(engine, sessionId);
    },
    handleWebviewMessage(webviewId, message) { webviews.get(webviewId)?.emitMessage(message); },
    handleWebviewVisibility(webviewId, visible, active) { webviews.get(webviewId)?.setVisibility(visible, active); },
    handleWebviewStateUpdate(webviewId, stateJson) {
      assetServer.setWebviewState(webviewId, stateJson);
      const rec = webviews.get(webviewId);
      if (rec) rec.persistedStateJson = typeof stateJson === 'string' ? stateJson : null;
    },
    handleWebviewDispose(webviewId) { webviews.get(webviewId)?.disposeFromHost(); },
    disposeAllWebviews() { for (const rec of Array.from(webviews.values())) rec.disposeFromHost(); },
  };
}
module.exports = { createWindowApi };
