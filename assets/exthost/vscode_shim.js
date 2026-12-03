'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const Module = require('node:module');
const { execFile } = require('node:child_process');

const types = require('./vscode_types');
const { createWorkspaceApi } = require('./vscode_workspace');
const { createWindowApi } = require('./vscode_window');
const { loadExtensionModule } = require('./ext_discovery');

const { Disposable, EventEmitter, Uri, UIKind, ExtensionKind, LogLevel } = types;

function loadOrCreateMachineId(storageRoot) {
  const root = storageRoot || path.join(os.homedir(), '.aexus-code', 'exthost-storage');
  const filePath = path.join(root, 'machine-id.txt');
  try {
    const existing = fs.readFileSync(filePath, 'utf8').trim();
    if (existing) return existing;
  } catch (_) { /* create below */ }
  const id = crypto.randomUUID();
  try {
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(filePath, id, 'utf8');
  } catch (_) { /* ignore */ }
  return id;
}

function createVscodeShim(hostState) {
  const workspaceMod = createWorkspaceApi(hostState);
  const windowMod = createWindowApi(hostState, workspaceMod.workspace);

  const commandsMap = new Map(); // id -> { callback, thisArg }
  const contextValues = new Map();
  const activeExtensions = new Map(); // lowerId -> { record, context, exports, module, isActive }
  const activatingPromises = new Map(); // lowerId -> Promise
  const onDidChangeExtensionsEmitter = new EventEmitter();
  const onDidChangeDiagnosticsEmitter = new EventEmitter();
  const onDidChangeSessionsEmitter = new EventEmitter();
  const onDidChangeTelemetryEmitter = new EventEmitter();
  const onDidChangeLogLevelEmitter = new EventEmitter();
  const onDidChangeShellEmitter = new EventEmitter();

  let clipboardFallback = '';

  const clipboard = {
    readText() {
      return new Promise((resolve) => {
        execFile('/usr/bin/pbpaste', [], { timeout: 1500 }, (err, stdout) => {
          resolve(err ? clipboardFallback : String(stdout || ''));
        });
      });
    },
    writeText(value) {
      clipboardFallback = String(value ?? '');
      return new Promise((resolve) => {
        const child = execFile('/usr/bin/pbcopy', [], { timeout: 1500 }, () => resolve());
        if (child.stdin) {
          child.stdin.end(clipboardFallback);
        }
      });
    },
  };

  const env = {
    get appName() { return hostState.appName || 'Aexus Code'; },
    appRoot: process.cwd(),
    appHost: 'desktop',
    uriScheme: 'aexus-code',
    get language() { return hostState.locale || 'en'; },
    clipboard,
    get machineId() {
      if (!hostState._machineId) {
        hostState._machineId = loadOrCreateMachineId(hostState.storageRoot);
      }
      return hostState._machineId;
    },
    sessionId: crypto.randomUUID(),
    isNewAppInstall: false,
    isTelemetryEnabled: false,
    onDidChangeTelemetryEnabled: onDidChangeTelemetryEmitter.event,
    remoteName: undefined,
    shell: process.env.SHELL || '/bin/zsh',
    uiKind: UIKind.Desktop,
    logLevel: LogLevel.Info,
    onDidChangeLogLevel: onDidChangeLogLevelEmitter.event,
    onDidChangeShell: onDidChangeShellEmitter.event,
    async openExternal(target) {
      const uriStr = Uri.isUri(target) ? target.toString() : String(target || '');
      hostState.rpc.notify('env.openExternal', { uri: uriStr });
      return true;
    },
    async asExternalUri(target) {
      return Uri.isUri(target) ? target : Uri.parse(String(target || ''));
    },
  };

  async function materializeVirtualUri(target, roleHint = 'doc') {
    if (!target) return '';
    const uriObj = Uri.isUri(target) ? target : Uri.parse(String(target));
    if (!uriObj.scheme || uriObj.scheme === 'file') {
      return uriObj.toString();
    }
    try {
      const doc = await workspaceMod.workspace.openTextDocument(uriObj);
      const content = doc ? doc.getText() : '';
      const root = path.join(
        hostState.storageRoot || path.join(os.homedir(), '.aexus-code', 'exthost-storage'),
        'diff-preview',
      );
      fs.mkdirSync(root, { recursive: true });
      const rawBase = path.basename(uriObj.path || uriObj.fsPath || roleHint) || roleHint;
      const safeBase = rawBase.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 64) || roleHint;
      const hash = crypto.createHash('sha1').update(uriObj.toString()).digest('hex').slice(0, 12);
      const previewPath = path.join(root, `${hash}-${roleHint}-${safeBase}`);
      fs.writeFileSync(previewPath, content, 'utf8');
      return Uri.file(previewPath).toString();
    } catch (_) {
      return uriObj.toString();
    }
  }

  function extractOpenOptions(arg1, arg2) {
    const opts = (arg1 && typeof arg1 === 'object' && !Uri.isUri(arg1))
      ? arg1
      : ((arg2 && typeof arg2 === 'object' && !Uri.isUri(arg2)) ? arg2 : null);
    if (!opts) return {};
    const sel = opts.selection;
    const start = sel && sel.start ? sel.start : null;
    const line = start && typeof start.line === 'number' ? start.line + 1 : undefined;
    const column = start && typeof start.character === 'number' ? start.character + 1 : undefined;
    return {
      line,
      column,
      preview: opts.preview !== undefined ? Boolean(opts.preview) : undefined,
    };
  }

  async function executeCommand(commandId, ...args) {
    const id = String(commandId || '');
    if (id === 'setContext') {
      contextValues.set(args[0], args[1]);
      return undefined;
    }
    if (id === 'vscode.open') {
      const target = args[0];
      const { line, column, preview } = extractOpenOptions(args[1], args[2]);
      const uri = await materializeVirtualUri(target, 'open');
      hostState.rpc.notify('editor.openFile', { uri, line, column, preview });
      return undefined;
    }
    if (id === 'vscode.diff') {
      const leftUri = await materializeVirtualUri(args[0], 'left');
      const rightUri = await materializeVirtualUri(args[1], 'right');
      const title = args[2] ? String(args[2]) : undefined;
      hostState.rpc.notify('editor.openDiff', { leftUri, rightUri, title });
      return undefined;
    }
    if (id === 'vscode.openWith') {
      const target = args[0];
      const viewType = args[1];
      const options = args[2];
      const uriObj = Uri.isUri(target) ? target : Uri.parse(String(target || ''));
      if (viewType && windowMod.customEditorProviders.has(viewType)) {
        return await windowMod.openCustomEditor(uriObj, viewType, options);
      }
      const { line, column, preview } = extractOpenOptions(options, args[3]);
      const uri = await materializeVirtualUri(uriObj, 'open');
      hostState.rpc.notify('editor.openFile', { uri, line, column, preview });
      return undefined;
    }

    const entry = commandsMap.get(id);
    if (entry) {
      return await entry.callback.apply(entry.thisArg, args);
    }

    // Handle <viewId>.focus for registered WebviewViewProviders:
    // Focus an existing live view belonging to the same tab, or spawn a dedicated view for a new tab.
    if (id.endsWith('.focus')) {
      const viewId = id.slice(0, -'.focus'.length);
      if (windowMod.viewProviders.has(viewId)) {
        const targetTabId = hostState.pendingTabId || undefined;
        for (const rec of windowMod.webviews.values()) {
          if (rec.kind === 'view' && rec.viewType === viewId && rec.panelOrView) {
            if (targetTabId && rec.tabId !== targetTabId) {
              continue;
            }
            if (typeof rec.panelOrView.show === 'function') {
              rec.panelOrView.show(false);
            }
            return undefined;
          }
        }
        return await windowMod.openWebviewView(viewId, { tabId: targetTabId });
      }
    }

    // Benign workbench commands degrade cleanly
    if (id.startsWith('workbench.') || id.startsWith('_') || id.startsWith('editor.')) {
      return undefined;
    }
    process.stderr.write(`[exthost] Unregistered command executed: ${id}\n`);
    return undefined;
  }

  const commands = {
    registerCommand(id, callback, thisArg) {
      commandsMap.set(id, { callback, thisArg });
      return new Disposable(() => {
        if (commandsMap.get(id)?.callback === callback) commandsMap.delete(id);
      });
    },
    registerTextEditorCommand(id, callback, thisArg) {
      return commands.registerCommand(id, (...args) => callback.apply(thisArg, [windowMod.window.activeTextEditor, {}, ...args]));
    },
    executeCommand,
    async getCommands(filterInternal = false) {
      const all = Array.from(commandsMap.keys());
      return filterInternal ? all.filter((c) => !c.startsWith('_')) : all;
    },
  };

  function makeExtensionHandle(rec) {
    const lower = rec.lowerId;
    return {
      id: rec.id,
      extensionUri: Uri.file(rec.path),
      extensionPath: rec.path,
      extensionKind: ExtensionKind.UI,
      packageJSON: rec.packageJSON,
      get isActive() {
        const st = activeExtensions.get(lower);
        return Boolean(st && st.isActive);
      },
      get exports() {
        const st = activeExtensions.get(lower);
        return st ? st.exports : undefined;
      },
      async activate() {
        return await activateExtension(rec.id);
      },
    };
  }

  const extensions = {
    getExtension(id) {
      if (!id) return undefined;
      const rec = hostState.discovered.get(String(id).toLowerCase());
      return rec ? makeExtensionHandle(rec) : undefined;
    },
    get all() {
      return Array.from(hostState.discovered.values()).map((rec) => makeExtensionHandle(rec));
    },
    onDidChange: onDidChangeExtensionsEmitter.event,
  };

  const languages = {
    getDiagnostics() { return []; },
    onDidChangeDiagnostics: onDidChangeDiagnosticsEmitter.event,
    createDiagnosticCollection(name) {
      const store = new Map();
      return {
        name: name || 'default',
        set(uri, diags) { if (uri) store.set(uri.toString(), diags || []); },
        delete(uri) { if (uri) store.delete(uri.toString()); },
        clear() { store.clear(); },
        forEach(cb, thisArg) { store.forEach((v, k) => cb.call(thisArg, Uri.parse(k), v, this)); },
        get(uri) { return uri ? store.get(uri.toString()) : undefined; },
        has(uri) { return uri ? store.has(uri.toString()) : false; },
        dispose() { store.clear(); },
        [Symbol.iterator]() { return store.entries(); },
      };
    },
    registerCodeActionsProvider() { return new Disposable(); },
    registerCodeLensProvider() { return new Disposable(); },
    registerInlineCompletionItemProvider() { return new Disposable(); },
    registerCompletionItemProvider() { return new Disposable(); },
    registerHoverProvider() { return new Disposable(); },
    registerDefinitionProvider() { return new Disposable(); },
    registerDocumentFormattingEditProvider() { return new Disposable(); },
    registerDocumentSymbolProvider() { return new Disposable(); },
    registerReferenceProvider() { return new Disposable(); },
    match() { return 0; },
    async getLanguages() { return ['plaintext', 'javascript', 'typescript', 'rust', 'python', 'json', 'markdown']; },
  };

  const authentication = {
    async getSession() { return undefined; },
    onDidChangeSessions: onDidChangeSessionsEmitter.event,
    registerAuthenticationProvider() { return new Disposable(); },
  };

  const l10n = {
    t(message, ...args) {
      let str = typeof message === 'string' ? message : (message && message.message ? message.message : '');
      const params = (typeof message === 'object' && message && message.args) ? message.args : args;
      if (Array.isArray(params)) {
        params.forEach((v, i) => { str = str.replace(new RegExp(`\\{${i}\\}`, 'g'), String(v)); });
      } else if (params && typeof params === 'object') {
        for (const [k, v] of Object.entries(params)) {
          str = str.replace(new RegExp(`\\{${k}\\}`, 'g'), String(v));
        }
      }
      return str;
    },
    bundle: undefined,
    uri: undefined,
  };

  const comments = {
    createCommentController(id, label) {
      return {
        id,
        label,
        options: {},
        commentingRangeProvider: undefined,
        createCommentThread(uri, range, list) {
          return { uri, range, comments: list || [], collapsibleState: 0, label: '', dispose() {} };
        },
        dispose() {},
      };
    },
  };

  const scm = {
    createSourceControl(id, label, rootUri) {
      return {
        id, label, rootUri, inputBox: { value: '', placeholder: '' },
        createResourceGroup(gid, glabel) { return { id: gid, label: glabel, resourceStates: [], dispose() {} }; },
        dispose() {},
      };
    },
  };

  const debug = {
    activeDebugSession: undefined,
    activeDebugConsole: { append() {}, appendLine() {} },
    breakpoints: [],
    onDidStartDebugSession: new EventEmitter().event,
    onDidTerminateDebugSession: new EventEmitter().event,
    onDidChangeActiveDebugSession: new EventEmitter().event,
    onDidChangeBreakpoints: new EventEmitter().event,
    registerDebugConfigurationProvider() { return new Disposable(); },
    registerDebugAdapterDescriptorFactory() { return new Disposable(); },
    async startDebugging() { return false; },
  };

  const tasks = {
    taskExecutions: [],
    onDidStartTask: new EventEmitter().event,
    onDidEndTask: new EventEmitter().event,
    onDidStartTaskProcess: new EventEmitter().event,
    onDidEndTaskProcess: new EventEmitter().event,
    registerTaskProvider() { return new Disposable(); },
    async fetchTasks() { return []; },
    async executeTask() { return { task: null, terminate() {} }; },
  };

  const notebooks = {
    registerNotebookCellStatusBarItemProvider() { return new Disposable(); },
    createNotebookController() { return { dispose() {} }; },
  };

  const vscodeApi = {
    version: '1.106.0',
    ...types,
    window: windowMod.window,
    workspace: workspaceMod.workspace,
    commands,
    env,
    extensions,
    languages,
    authentication,
    l10n,
    comments,
    scm,
    debug,
    tasks,
    notebooks,
  };

  // Install Module._resolveFilename / Module._load interceptor for require("vscode")
  const origResolve = Module._resolveFilename;
  const origLoad = Module._load;
  Module._resolveFilename = function patchedResolve(request, parent, isMain, options) {
    if (request === 'vscode') return 'vscode';
    return origResolve.call(this, request, parent, isMain, options);
  };
  Module._load = function patchedLoad(request, parent, isMain) {
    if (request === 'vscode') return vscodeApi;
    return origLoad.call(this, request, parent, isMain);
  };

  async function activateExtension(extensionId) {
    const lower = String(extensionId || '').toLowerCase();
    const existing = activeExtensions.get(lower);
    if (existing && existing.isActive) return existing.exports;
    if (activatingPromises.has(lower)) return await activatingPromises.get(lower);

    const rec = hostState.discovered.get(lower);
    if (!rec) {
      throw new Error(`Extension "${extensionId}" not found in discovered extensions`);
    }

    const promise = (async () => {
      hostState.assetServer.addAllowedRoot(rec.path);
      workspaceMod.registerExtensionDefaults(rec.packageJSON);
      const extHandle = makeExtensionHandle(rec);
      const context = workspaceMod.createExtensionContext(rec, extHandle);
      const prevExtId = hostState.currentExtensionId;
      hostState.currentExtensionId = rec.id;
      try {
        const mod = loadExtensionModule(rec);
        let exportsObj;
        if (mod && typeof mod.activate === 'function') {
          exportsObj = await mod.activate(context);
        }
        activeExtensions.set(lower, { record: rec, context, exports: exportsObj, module: mod, isActive: true });
        return exportsObj;
      } finally {
        hostState.currentExtensionId = prevExtId;
        activatingPromises.delete(lower);
      }
    })();

    activatingPromises.set(lower, promise);
    return await promise;
  }

  async function deactivateAllExtensions() {
    for (const st of activeExtensions.values()) {
      try {
        if (st.module && typeof st.module.deactivate === 'function') {
          await Promise.resolve(st.module.deactivate());
        }
      } catch (_) { /* ignore */ }
      if (st.context && Array.isArray(st.context.subscriptions)) {
        for (const d of st.context.subscriptions) {
          if (d && typeof d.dispose === 'function') {
            try { d.dispose(); } catch (_) { /* ignore */ }
          }
        }
      }
    }
    activeExtensions.clear();
    windowMod.disposeAllWebviews();
    workspaceMod.disposeAllWatchers();
  }

  function getExtensionContext(extensionId) {
    if (!extensionId) return undefined;
    return activeExtensions.get(String(extensionId).toLowerCase())?.context;
  }

  return {
    vscodeApi,
    workspaceMod,
    windowMod,
    activateExtension,
    deactivateAllExtensions,
    executeCommand,
    getExtensionContext,
  };
}

module.exports = {
  createVscodeShim,
};
