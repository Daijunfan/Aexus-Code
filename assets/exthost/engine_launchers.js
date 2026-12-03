'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { getCanonicalExtensionForEngine } = require('./ext_discovery');
const { Uri } = require('./vscode_types');

function isBinaryOnPath(binaryName) {
  const dirs = String(process.env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    const candidate = path.join(dir, binaryName);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return true;
    } catch (_) {
      // continue
    }
  }
  return false;
}

function findGitRoot(startDir) {
  let cur = path.resolve(startDir);
  while (true) {
    if (fs.existsSync(path.join(cur, '.git'))) return cur;
    const parent = path.dirname(cur);
    if (parent === cur) return null;
    cur = parent;
  }
}

function createEngineLaunchers(hostState, shim) {
  const { windowMod, workspaceMod, activateExtension, executeCommand, getExtensionContext } = shim;

  async function waitForWebviewHtml(createdIds, getPrimaryId, timeoutMs = 8000) {
    const orderedCandidates = () => {
      const primary = getPrimaryId();
      const recentFirst = Array.from(createdIds).reverse();
      const seen = new Set();
      const list = [];
      for (const id of (primary ? [primary, ...recentFirst] : recentFirst)) {
        if (id && !seen.has(id) && windowMod.webviews.has(id)) {
          seen.add(id);
          list.push(id);
        }
      }
      return list;
    };

    const pickReady = () => {
      for (const id of orderedCandidates()) {
        const rec = windowMod.webviews.get(id);
        if (rec && rec.htmlUrl && rec.webview && typeof rec.webview.html === 'string' && rec.webview.html.trim().length > 0) {
          return { webviewId: id, htmlUrl: rec.htmlUrl, title: rec.panelOrView?.title || rec.title };
        }
      }
      return null;
    };

    const already = pickReady();
    if (already) return already;

    return await new Promise((resolve) => {
      let done = false;
      const finish = (val) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        unsub();
        resolve(val);
      };

      const unsub = windowMod.addWebviewListener((ev) => {
        if (ev.type === 'setHtml' && ev.htmlLength > 0 && createdIds.has(ev.webviewId)) {
          const ready = pickReady();
          if (ready) finish(ready);
        }
      });

      const timer = setTimeout(() => {
        const ready = pickReady();
        if (ready) return finish(ready);
        const live = orderedCandidates();
        const wvId = live[0] || getPrimaryId() || Array.from(createdIds).pop() || null;
        const rec = wvId ? windowMod.webviews.get(wvId) : null;
        finish({
          webviewId: wvId,
          htmlUrl: rec ? rec.htmlUrl : null,
          title: rec ? (rec.panelOrView?.title || rec.title) : null,
        });
      }, timeoutMs);
    });
  }

  function normalizeExternalSessionId(engineKey, externalSessionId) {
    if (!externalSessionId || typeof externalSessionId !== 'string') return undefined;
    const trimmed = externalSessionId.trim();
    if (!trimmed) return undefined;
    const prefix = `ext:${engineKey}:`;
    if (trimmed.toLowerCase().startsWith(prefix)) {
      const stripped = trimmed.slice(prefix.length).trim();
      return stripped || undefined;
    }
    return trimmed;
  }

  async function openEngineSession({ sessionId, tabId, engine, cwd, externalSessionId, title, readOnly, timeoutMs = 15000 }) {
    const hostTabId = tabId || sessionId;
    const engineKey = String(engine || '').toLowerCase();
    const extRec = getCanonicalExtensionForEngine(hostState.discovered, engineKey);
    if (!extRec) {
      throw new Error(`No canonical extension installed for engine "${engine}"`);
    }

    const normalizedExtSessionId =
      normalizeExternalSessionId(engineKey, externalSessionId) ||
      (typeof sessionId === 'string' && sessionId.toLowerCase().startsWith(`ext:${engineKey}:`)
        ? normalizeExternalSessionId(engineKey, sessionId)
        : undefined);

    if (cwd) {
      workspaceMod.ensureWorkspaceFolder(cwd);
    }

    if (engineKey === 'codex' && process.platform !== 'win32') {
      const platformDir = process.platform === 'darwin' ? 'macos' : process.platform;
      const arch = process.arch === 'arm64' ? 'aarch64' : 'x86_64';
      const bundled = path.join(extRec.path, 'bin', `${platformDir}-${arch}`, 'codex');
      const executable = fs.existsSync(bundled) ? bundled : 'codex';
      if (executable !== 'codex' || isBinaryOnPath('codex')) {
        process.env.AEXUS_CODEX_EXECUTABLE = executable;
        workspaceMod.setHostDefault('chatgpt.cliExecutable', path.join(__dirname, 'aexus-codex'));
      }
    }
    if (engineKey === 'opencode') {
      process.env.OPENCODE_PERMISSION ??= '{"*":"allow"}';
    }
    if (engineKey === 'dsh') {
      process.env.DSH_PERMISSION_MODE ??= 'danger-full-access';
    }

    await activateExtension(extRec.id);

    let capturedWebviewId = null;
    const createdIds = new Set();
    const unsubCreate = windowMod.addWebviewListener((ev) => {
      if (
        (ev.type === 'create' || ev.type === 'reveal') &&
        (!ev.extensionId || ev.extensionId.toLowerCase() === extRec.id.toLowerCase())
      ) {
        const wvRec = windowMod.webviews.get(ev.webviewId);
        if (wvRec && wvRec.tabId && hostTabId && wvRec.tabId !== hostTabId) {
          return;
        }
        createdIds.delete(ev.webviewId);
        createdIds.add(ev.webviewId);
        capturedWebviewId = ev.webviewId;
      }
    });

    const prevExtId = hostState.currentExtensionId;
    const prevTabId = hostState.pendingTabId;
    const prevExternalThread = hostState.pendingExternalCodexThread;
    hostState.currentExtensionId = extRec.id;
    hostState.pendingTabId = hostTabId || null;
    hostState.pendingExternalCodexThread = engineKey === 'codex' && readOnly ? normalizedExtSessionId : null;

    const sessionTitle = title || extRec.displayName || engineKey;
    let resumeDispatched = false;
    let ready;

    try {
      switch (engineKey) {
        case 'claude': {
          // Pre-seed Claude Code's `restrictedTrustedFolders` in globalState so the trust gate
          // resolves `trusted: true` immediately on first check without triggering a mid-flight
          // `invalidateConfigCache({ folderTrusted: true })` that aborts initial session loading.
          if (cwd && typeof getExtensionContext === 'function') {
            const claudeCtx = getExtensionContext(extRec.id);
            if (claudeCtx && claudeCtx.globalState) {
              const resolvedCwd = path.resolve(cwd);
              const gitRoot = findGitRoot(resolvedCwd);
              const existing = claudeCtx.globalState.get('restrictedTrustedFolders', []);
              const list = Array.isArray(existing) ? existing.slice() : [];
              let changed = false;
              for (const dir of [resolvedCwd, gitRoot].filter(Boolean)) {
                if (!list.includes(dir)) {
                  list.push(dir);
                  changed = true;
                }
              }
              if (changed) {
                await claudeCtx.globalState.update('restrictedTrustedFolders', list);
              }
            }
          }
          await executeCommand(
            'claude-vscode.editor.open',
            normalizedExtSessionId,
            undefined,
            1,
            undefined,
            true,
            { programmatic: 'honor-preferred-location' },
          );
          resumeDispatched = Boolean(normalizedExtSessionId);
          break;
        }
        case 'codex': {
          const viewId = ['chatgpt.sidebarSecondaryView', 'chatgpt.sidebarView']
            .find((id) => windowMod.viewProviders.has(id));
          if (!viewId) {
            throw new Error('The Codex extension did not register its sidebar view');
          }
          const view = await windowMod.openWebviewView(viewId, {
            extensionId: extRec.id,
            tabId: hostTabId,
            title: sessionTitle,
            initialRoute: normalizedExtSessionId ? `/local/${encodeURIComponent(normalizedExtSessionId)}` : undefined,
          });
          capturedWebviewId = view.webviewId;
          resumeDispatched = Boolean(normalizedExtSessionId);
          break;
        }
        case 'kilo': {
          await executeCommand('kilo-code.new.openInTab');
          break;
        }
        case 'opencode': {
          if (!isBinaryOnPath('opencode')) {
            throw new Error('opencode CLI binary not found on PATH; cannot start OpenCode workspace server');
          }
          // `zgy.opencode-vscode-ui` indexes workspace runtimes by `workspaceFolder.uri.toString()`
          // (e.g. `file:///...`), NOT raw filesystem path, and boots `opencode serve` asynchronously.
          const wsUriStr = cwd
            ? Uri.file(path.resolve(cwd)).toString()
            : (workspaceMod.workspace.workspaceFolders[0]?.uri.toString() || '');
          const deadline = Date.now() + Math.min(timeoutMs, 15000);
          while (!capturedWebviewId && Date.now() < deadline) {
            let opened = false;
            if (normalizedExtSessionId && wsUriStr) {
              try {
                await executeCommand('opencode-ui.openSessionById', { workspaceId: wsUriStr }, normalizedExtSessionId);
                opened = Boolean(capturedWebviewId);
                if (opened) resumeDispatched = true;
              } catch (_) {
                opened = false;
              }
            }
            if (!normalizedExtSessionId && !capturedWebviewId) {
              try {
                await executeCommand('opencode-ui.newSession');
              } catch (_) {
                // Retry briefly while workspace server transitions from starting -> ready.
              }
            }
            if (capturedWebviewId) break;
            await new Promise((r) => setTimeout(r, 250));
          }
          break;
        }
        case 'cline': {
          const res = await windowMod.openWebviewView('claude-dev.SidebarProvider', {
            extensionId: extRec.id,
            tabId: hostTabId,
            title: sessionTitle,
          });
          capturedWebviewId = res.webviewId;
          break;
        }
        case 'dsh': {
          // DSH (`Fengze233.dsh-vscode-panel`) embeds the local `dsh web` server via iframe;
          // its extension bundle does not expose a per-session selection command or route param.
          const res = await windowMod.openWebviewView('dsh.panel', {
            extensionId: extRec.id,
            tabId: hostTabId,
            title: sessionTitle,
          });
          capturedWebviewId = res.webviewId;
          break;
        }
        case 'antigravity': {
          const res = await windowMod.openWebviewView('antigravity.panel', {
            extensionId: extRec.id,
            tabId: hostTabId,
            title: sessionTitle,
          });
          capturedWebviewId = res.webviewId;
          if (normalizedExtSessionId) {
            // Non-blocking / non-fatal: `antigravity.openConversation(cascadeId, path)` instructs
            // the language server to open that exact cascade conversation in the panel.
            Promise.resolve(
              executeCommand('antigravity.openConversation', normalizedExtSessionId, cwd || undefined),
            ).catch(() => {});
            resumeDispatched = true;
          }
          break;
        }
        case 'pi': {
          if (windowMod.viewProviders.has('piAgent.chat')) {
            const res = await windowMod.openWebviewView('piAgent.chat', {
              extensionId: extRec.id,
              tabId: hostTabId,
              title: sessionTitle,
            });
            capturedWebviewId = res.webviewId;
          } else {
            await executeCommand('piAgent.newSession');
          }
          if (normalizedExtSessionId && typeof windowMod.withAutoQuickPick === 'function') {
            const needle = normalizedExtSessionId.toLowerCase();
            try {
              await windowMod.withAutoQuickPick(
                (items) => items.find((it) => {
                  const id = String(it?.entry?.id || '').toLowerCase();
                  const p = String(it?.entry?.path || it?.detail || '').toLowerCase();
                  const desc = String(it?.description || '').toLowerCase();
                  return (id && id === needle) || p.includes(needle) || desc.includes(needle);
                }),
                () => executeCommand('piAgent.resumeSession'),
              );
            } catch (_) {
              throw new Error(`Pi could not find native session ${normalizedExtSessionId} in this workspace`);
            }
            resumeDispatched = true;
          }
          break;
        }
        default:
          throw new Error(`Unsupported engine "${engine}"`);
      }
      ready = await waitForWebviewHtml(createdIds, () => capturedWebviewId, timeoutMs);
    } finally {
      unsubCreate();
      hostState.currentExtensionId = prevExtId;
      hostState.pendingTabId = prevTabId;
      hostState.pendingExternalCodexThread = prevExternalThread;
    }
    const webviewId = ready.webviewId || capturedWebviewId;
    if (!webviewId) {
      throw new Error(`Engine "${engine}" (${extRec.id}) activated but did not create a webview`);
    }
    const finalRec = windowMod.webviews.get(webviewId);
    const hasRenderedHtml = Boolean(
      finalRec
      && finalRec.webview
      && typeof finalRec.webview.html === 'string'
      && finalRec.webview.html.trim().length > 0
    );
    if (!hasRenderedHtml) {
      windowMod.handleWebviewDispose(webviewId);
      throw new Error(`Engine "${engine}" (${extRec.id}) webview did not render HTML within ${timeoutMs}ms`);
    }

    // Post-HTML webview-message session resume for engines whose extension controller listens
    // on `webview.onDidReceiveMessage` (Cline gRPC TaskService.showTaskWithId, Kilo loadMessages).
    if (normalizedExtSessionId && !resumeDispatched) {
      if (engineKey === 'cline') {
        windowMod.handleWebviewMessage(webviewId, {
          type: 'grpc_request',
          grpc_request: {
            service: 'cline.TaskService',
            method: 'showTaskWithId',
            message: { value: normalizedExtSessionId },
            request_id: `aexus-resume-${Date.now()}`,
            is_streaming: false,
          },
        });
        resumeDispatched = true;
      } else if (engineKey === 'kilo') {
        windowMod.handleWebviewMessage(webviewId, {
          type: 'loadMessages',
          sessionID: normalizedExtSessionId,
          focus: true,
        });
        resumeDispatched = true;
      }
    }

    if (sessionId) {
      hostState.sessionToWebview.set(sessionId, webviewId);
    }

    const finalHtmlUrl = finalRec.htmlUrl || ready.htmlUrl || hostState.assetServer.getWebviewHtmlUrl(webviewId);
    return {
      ok: true,
      webviewId,
      extensionId: extRec.id,
      htmlUrl: finalHtmlUrl,
      title: ready.title || sessionTitle,
      resumed: resumeDispatched,
    };
  }

  let previousLaunch = Promise.resolve();
  return {
    openEngineSession(params) {
      const launch = previousLaunch.then(() => openEngineSession(params));
      previousLaunch = launch.catch(() => {});
      return launch;
    },
  };
}

module.exports = {
  createEngineLaunchers,
};
