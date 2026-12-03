'use strict';

const path = require('node:path');
const { pathToFileURL, fileURLToPath } = require('node:url');

class Disposable {
  constructor(callOnDispose) {
    this._callOnDispose = typeof callOnDispose === 'function' ? callOnDispose : null;
    this._isDisposed = false;
  }
  dispose() {
    if (this._isDisposed) return;
    this._isDisposed = true;
    if (this._callOnDispose) {
      const fn = this._callOnDispose;
      this._callOnDispose = null;
      try { fn(); } catch (_) { /* ignore */ }
    }
  }
  static from(...disposables) {
    return new Disposable(() => {
      for (const d of disposables) {
        if (d && typeof d.dispose === 'function') {
          try { d.dispose(); } catch (_) { /* ignore */ }
        }
      }
    });
  }
}

class EventEmitter {
  constructor() {
    this._listeners = new Set();
    this._disposed = false;
    this.event = (listener, thisArgs, disposables) => {
      if (this._disposed || typeof listener !== 'function') {
        return new Disposable(() => {});
      }
      const entry = { listener, thisArgs };
      this._listeners.add(entry);
      const disp = new Disposable(() => {
        this._listeners.delete(entry);
      });
      if (Array.isArray(disposables)) {
        disposables.push(disp);
      }
      return disp;
    };
  }
  fire(data) {
    if (this._disposed) return;
    for (const entry of Array.from(this._listeners)) {
      try {
        entry.listener.call(entry.thisArgs, data);
      } catch (err) {
        process.stderr.write(`[exthost] EventEmitter listener error: ${err && err.stack ? err.stack : err}\n`);
      }
    }
  }
  hasListeners() {
    return !this._disposed && this._listeners.size > 0;
  }
  dispose() {
    this._disposed = true;
    this._listeners.clear();
  }
}

class CancellationError extends Error {
  constructor() {
    super('Canceled');
    this.name = 'Canceled';
  }
}

class CancellationToken {
  constructor(emitter) {
    this._isCancelled = false;
    this._emitter = emitter || new EventEmitter();
    this.onCancellationRequested = this._emitter.event;
  }
  get isCancellationRequested() {
    return this._isCancelled;
  }
  _cancel() {
    if (this._isCancelled) return;
    this._isCancelled = true;
    this._emitter.fire(undefined);
  }
}

class CancellationTokenSource {
  constructor() {
    this._emitter = new EventEmitter();
    this.token = new CancellationToken(this._emitter);
  }
  cancel() {
    this.token._cancel();
  }
  dispose() {
    this._emitter.dispose();
  }
}

class Uri {
  constructor(scheme, authority, uriPath, query, fragment) {
    this.scheme = scheme || '';
    this.authority = authority || '';
    this.path = uriPath || '';
    this.query = query || '';
    this.fragment = fragment || '';
  }

  get fsPath() {
    if (this.scheme === 'file') {
      return this.path || '/';
    }
    return this.path;
  }

  with(change) {
    if (!change) return this;
    return new Uri(
      change.scheme !== undefined ? change.scheme : this.scheme,
      change.authority !== undefined ? change.authority : this.authority,
      change.path !== undefined ? change.path : this.path,
      change.query !== undefined ? change.query : this.query,
      change.fragment !== undefined ? change.fragment : this.fragment,
    );
  }

  toString(skipEncoding = false) {
    const enc = (s) => (skipEncoding ? s : encodeURI(s).replace(/#/g, '%23').replace(/\?/g, '%3F'));
    let out = '';
    if (this.scheme) out += `${this.scheme}:`;
    if (this.authority || this.scheme === 'file' || this.scheme === 'http' || this.scheme === 'https') {
      out += `//${this.authority}`;
    }
    if (this.path) {
      let p = this.path;
      if (this.authority && !p.startsWith('/')) p = '/' + p;
      out += skipEncoding ? p : enc(p);
    }
    if (this.query) out += `?${this.query}`;
    if (this.fragment) out += `#${this.fragment}`;
    return out;
  }

  toJSON() {
    return {
      $mid: 1,
      scheme: this.scheme,
      authority: this.authority,
      path: this.path,
      query: this.query,
      fragment: this.fragment,
      external: this.toString(),
      fsPath: this.fsPath,
    };
  }

  static file(fsPath) {
    let p = String(fsPath || '');
    if (!p.startsWith('/')) {
      p = path.resolve(p);
    }
    p = p.replace(/\\/g, '/');
    return new Uri('file', '', p, '', '');
  }

  static parse(value, _strict = false) {
    const safeDecode = (s) => {
      try { return decodeURIComponent(s); } catch (_) { return s; }
    };
    const str = String(value || '');
    if (!str) return new Uri('', '', '', '', '');
    try {
      const u = new URL(str);
      if (u.protocol === 'file:') {
        let fp = '';
        try { fp = fileURLToPath(u); } catch (_) { fp = safeDecode(u.pathname); }
        return new Uri('file', u.hostname || '', fp, u.search ? u.search.slice(1) : '', u.hash ? u.hash.slice(1) : '');
      }
      const scheme = u.protocol.replace(/:$/, '');
      const authority = u.host || '';
      const uriPath = safeDecode(u.pathname || '');
      const query = u.search ? u.search.slice(1) : '';
      const fragment = u.hash ? u.hash.slice(1) : '';
      return new Uri(scheme, authority, uriPath, query, fragment);
    } catch (_) {
      const m = /^([a-zA-Z][a-zA-Z0-9+.-]*):(?:\/\/([^/?#]*))?([^?#]*)(?:\?([^#]*))?(?:#(.*))?$/.exec(str);
      if (m) {
        return new Uri(m[1] || '', m[2] || '', m[3] || '', m[4] || '', m[5] || '');
      }
      return Uri.file(str);
    }
  }

  static from(components) {
    if (!components) return new Uri('', '', '', '', '');
    return new Uri(
      components.scheme || '',
      components.authority || '',
      components.path || '',
      components.query || '',
      components.fragment || '',
    );
  }

  static joinPath(base, ...pathSegments) {
    const baseUri = base instanceof Uri ? base : Uri.from(base);
    const joined = path.posix.join(baseUri.path || '/', ...pathSegments.map((s) => String(s).replace(/\\/g, '/')));
    return baseUri.with({ path: joined });
  }

  static isUri(thing) {
    return thing instanceof Uri || (thing && typeof thing === 'object' && typeof thing.scheme === 'string' && typeof thing.path === 'string');
  }
}

class Position {
  constructor(line, character) {
    this.line = Math.max(0, Number(line) || 0);
    this.character = Math.max(0, Number(character) || 0);
  }
  isBefore(other) {
    return this.line < other.line || (this.line === other.line && this.character < other.character);
  }
  isBeforeOrEqual(other) {
    return this.isBefore(other) || this.isEqual(other);
  }
  isAfter(other) {
    return !this.isBeforeOrEqual(other);
  }
  isAfterOrEqual(other) {
    return !this.isBefore(other);
  }
  isEqual(other) {
    return Boolean(other) && this.line === other.line && this.character === other.character;
  }
  compareTo(other) {
    if (this.line < other.line) return -1;
    if (this.line > other.line) return 1;
    if (this.character < other.character) return -1;
    if (this.character > other.character) return 1;
    return 0;
  }
  translate(lineDeltaOrChange, characterDelta = 0) {
    if (lineDeltaOrChange && typeof lineDeltaOrChange === 'object') {
      return new Position(
        this.line + (lineDeltaOrChange.lineDelta || 0),
        this.character + (lineDeltaOrChange.characterDelta || 0),
      );
    }
    return new Position(this.line + (lineDeltaOrChange || 0), this.character + (characterDelta || 0));
  }
  with(lineOrChange, character) {
    if (lineOrChange && typeof lineOrChange === 'object') {
      return new Position(
        lineOrChange.line !== undefined ? lineOrChange.line : this.line,
        lineOrChange.character !== undefined ? lineOrChange.character : this.character,
      );
    }
    return new Position(
      lineOrChange !== undefined ? lineOrChange : this.line,
      character !== undefined ? character : this.character,
    );
  }
}

class Range {
  constructor(a, b, c, d) {
    let start, end;
    if (typeof a === 'number') {
      start = new Position(a, b);
      end = new Position(c, d);
    } else {
      start = a instanceof Position ? a : new Position(a?.line, a?.character);
      end = b instanceof Position ? b : new Position(b?.line, b?.character);
    }
    if (start.isAfter(end)) {
      this.start = end;
      this.end = start;
    } else {
      this.start = start;
      this.end = end;
    }
  }
  get isEmpty() { return this.start.isEqual(this.end); }
  get isSingleLine() { return this.start.line === this.end.line; }
  contains(posOrRange) {
    if (posOrRange && posOrRange.start && posOrRange.end) {
      return this.contains(posOrRange.start) && this.contains(posOrRange.end);
    }
    return !posOrRange.isBefore(this.start) && !posOrRange.isAfter(this.end);
  }
  isEqual(other) {
    return Boolean(other) && this.start.isEqual(other.start) && this.end.isEqual(other.end);
  }
  intersection(other) {
    const start = this.start.isAfter(other.start) ? this.start : other.start;
    const end = this.end.isBefore(other.end) ? this.end : other.end;
    if (start.isAfter(end)) return undefined;
    return new Range(start, end);
  }
  union(other) {
    const start = this.start.isBefore(other.start) ? this.start : other.start;
    const end = this.end.isAfter(other.end) ? this.end : other.end;
    return new Range(start, end);
  }
  with(startOrChange, end) {
    if (startOrChange && typeof startOrChange === 'object' && !(startOrChange instanceof Position)) {
      return new Range(startOrChange.start || this.start, startOrChange.end || this.end);
    }
    return new Range(startOrChange || this.start, end || this.end);
  }
}

class Selection extends Range {
  constructor(a, b, c, d) {
    let anchor, active;
    if (typeof a === 'number') {
      anchor = new Position(a, b);
      active = new Position(c, d);
    } else {
      anchor = a instanceof Position ? a : new Position(a?.line, a?.character);
      active = b instanceof Position ? b : new Position(b?.line, b?.character);
    }
    super(anchor, active);
    this.anchor = anchor;
    this.active = active;
  }
  get isReversed() {
    return this.anchor.isAfter(this.active);
  }
}

class Location {
  constructor(uri, rangeOrPosition) {
    this.uri = uri;
    this.range = rangeOrPosition instanceof Position
      ? new Range(rangeOrPosition, rangeOrPosition)
      : rangeOrPosition;
  }
}

class WorkspaceEdit {
  constructor() {
    this._edits = [];
    this._fileOps = [];
  }
  replace(uri, range, newText, metadata) {
    this._edits.push({ uri, range, newText, metadata });
  }
  insert(uri, position, newText, metadata) {
    this._edits.push({ uri, range: new Range(position, position), newText, metadata });
  }
  delete(uri, range, metadata) {
    this._edits.push({ uri, range, newText: '', metadata });
  }
  set(uri, edits) {
    for (const e of edits || []) {
      this._edits.push({ uri, range: e.range, newText: e.newText });
    }
  }
  get(uri) {
    const key = uri.toString();
    return this._edits.filter((e) => e.uri.toString() === key);
  }
  has(uri) {
    const key = uri.toString();
    return this._edits.some((e) => e.uri.toString() === key);
  }
  entries() {
    const map = new Map();
    for (const e of this._edits) {
      const k = e.uri.toString();
      if (!map.has(k)) map.set(k, [e.uri, []]);
      map.get(k)[1].push(e);
    }
    return Array.from(map.values());
  }
  createFile(uri, options, metadata) {
    this._fileOps.push({ op: 'create', uri, options, metadata });
  }
  deleteFile(uri, options, metadata) {
    this._fileOps.push({ op: 'delete', uri, options, metadata });
  }
  renameFile(oldUri, newUri, options, metadata) {
    this._fileOps.push({ op: 'rename', oldUri, newUri, options, metadata });
  }
  get size() {
    return this.entries().length + this._fileOps.length;
  }
}

class TextEdit {
  constructor(range, newText) {
    this.range = range;
    this.newText = newText;
  }
  static replace(range, newText) { return new TextEdit(range, newText); }
  static insert(position, newText) { return new TextEdit(new Range(position, position), newText); }
  static delete(range) { return new TextEdit(range, ''); }
}

class RelativePattern {
  constructor(base, pattern) {
    if (typeof base === 'string') {
      this.baseUri = Uri.file(base);
      this.base = base;
    } else if (base && base.uri) {
      this.baseUri = base.uri;
      this.base = base.uri.fsPath;
    } else if (base instanceof Uri) {
      this.baseUri = base;
      this.base = base.fsPath;
    } else {
      this.baseUri = Uri.file(process.cwd());
      this.base = process.cwd();
    }
    this.pattern = String(pattern || '');
  }
}

class ThemeColor {
  constructor(id) { this.id = id; }
}

class ThemeIcon {
  constructor(id, color) {
    this.id = id;
    this.color = color;
  }
}
ThemeIcon.File = new ThemeIcon('file');
ThemeIcon.Folder = new ThemeIcon('folder');

class MarkdownString {
  constructor(value = '', supportThemeIcons = false) {
    this.value = value;
    this.isTrusted = false;
    this.supportThemeIcons = supportThemeIcons;
    this.supportHtml = false;
  }
  appendText(value) { this.value += String(value); return this; }
  appendMarkdown(value) { this.value += String(value); return this; }
  appendCodeblock(value, language = '') {
    this.value += `\n\`\`\`${language}\n${value}\n\`\`\`\n`;
    return this;
  }
}

class TreeItem {
  constructor(labelOrUri, collapsibleState = 0) {
    if (Uri.isUri(labelOrUri)) {
      this.resourceUri = labelOrUri;
      this.label = path.basename(labelOrUri.fsPath);
    } else {
      this.label = labelOrUri;
    }
    this.collapsibleState = collapsibleState;
  }
}

class FileSystemError extends Error {
  constructor(messageOrUri, code = 'Unknown') {
    const msg = Uri.isUri(messageOrUri) ? messageOrUri.toString() : String(messageOrUri || code);
    super(msg);
    this.name = 'FileSystemError';
    this.code = code;
  }
  static FileNotFound(msgOrUri) { return new FileSystemError(msgOrUri, 'FileNotFound'); }
  static FileExists(msgOrUri) { return new FileSystemError(msgOrUri, 'FileExists'); }
  static FileNotADirectory(msgOrUri) { return new FileSystemError(msgOrUri, 'FileNotADirectory'); }
  static FileIsADirectory(msgOrUri) { return new FileSystemError(msgOrUri, 'FileIsADirectory'); }
  static NoPermissions(msgOrUri) { return new FileSystemError(msgOrUri, 'NoPermissions'); }
  static Unavailable(msgOrUri) { return new FileSystemError(msgOrUri, 'Unavailable'); }
}

class Diagnostic {
  constructor(range, message, severity = 0) {
    this.range = range;
    this.message = message;
    this.severity = severity;
  }
}

class CodeActionKind {
  constructor(value) { this.value = value; }
  append(parts) { return new CodeActionKind(this.value ? `${this.value}.${parts}` : parts); }
  intersects(other) { return this.contains(other) || other.contains(this); }
  contains(other) { return this.value === other.value || other.value.startsWith(this.value + '.'); }
}
CodeActionKind.Empty = new CodeActionKind('');
CodeActionKind.QuickFix = new CodeActionKind('quickfix');
CodeActionKind.Refactor = new CodeActionKind('refactor');
CodeActionKind.RefactorExtract = new CodeActionKind('refactor.extract');
CodeActionKind.RefactorInline = new CodeActionKind('refactor.inline');
CodeActionKind.RefactorRewrite = new CodeActionKind('refactor.rewrite');
CodeActionKind.Source = new CodeActionKind('source');
CodeActionKind.SourceOrganizeImports = new CodeActionKind('source.organizeImports');
CodeActionKind.SourceFixAll = new CodeActionKind('source.fixAll');

class CodeAction {
  constructor(title, kind) { this.title = title; this.kind = kind; }
}
class CodeLens {
  constructor(range, command) { this.range = range; this.command = command; }
}
class Hover {
  constructor(contents, range) { this.contents = Array.isArray(contents) ? contents : [contents]; this.range = range; }
}
class CompletionItem {
  constructor(label, kind) { this.label = label; this.kind = kind; }
}
class SnippetString {
  constructor(value = '') { this.value = value; }
}
class TabInputText { constructor(uri) { this.uri = uri; } }
class TabInputTextDiff { constructor(original, modified) { this.original = original; this.modified = modified; } }
class TabInputCustom { constructor(uri, viewType) { this.uri = uri; this.viewType = viewType; } }
class TabInputWebview { constructor(viewType) { this.viewType = viewType; } }
class TabInputNotebook { constructor(uri, notebookType) { this.uri = uri; this.notebookType = notebookType; } }
class TabInputTerminal {}
class NotebookRange { constructor(s, e) { this.start = s; this.end = e; } get isEmpty() { return this.start === this.end; } }
class NotebookCellOutputItem {
  constructor(data, mime) { this.data = data; this.mime = mime; }
  static text(v, m = 'text/plain') { return new NotebookCellOutputItem(Buffer.from(String(v ?? '')), m); }
  static json(v, m = 'text/x-json') { return new NotebookCellOutputItem(Buffer.from(JSON.stringify(v)), m); }
  static stdout(v) { return NotebookCellOutputItem.text(v, 'application/vnd.code.notebook.stdout'); }
  static stderr(v) { return NotebookCellOutputItem.text(v, 'application/vnd.code.notebook.stderr'); }
  static error(e) { return new NotebookCellOutputItem(Buffer.from(JSON.stringify({ name: e?.name || 'Error', message: e?.message || String(e || ''), stack: e?.stack || '' })), 'application/vnd.code.notebook.error'); }
}
class NotebookCellOutput { constructor(items, metadata) { this.items = items || []; this.metadata = metadata; } }
class NotebookCellData { constructor(kind, value, languageId) { this.kind = kind; this.value = value; this.languageId = languageId; this.outputs = []; } }
class NotebookData { constructor(cells) { this.cells = cells || []; } }
class NotebookEdit {
  constructor(range, newCells) { this.range = range; this.newCells = newCells; }
  static replaceCells(r, c) { return new NotebookEdit(r, c); }
  static insertCells(i, c) { return new NotebookEdit(new NotebookRange(i, i), c); }
  static deleteCells(r) { return new NotebookEdit(r, []); }
}
const NotebookCellKind = { Markup: 1, Code: 2 };
class DataTransferItem { constructor(value) { this.value = value; } asString() { return Promise.resolve(String(this.value ?? '')); } asFile() { return undefined; } }
class DataTransfer {
  constructor() { this._map = new Map(); }
  get(mimeType) { return this._map.get(mimeType); }
  set(mimeType, item) { this._map.set(mimeType, item); }
  forEach(cb, thisArg) { this._map.forEach((v, k) => cb.call(thisArg, v, k, this)); }
  [Symbol.iterator]() { return this._map.entries(); }
}

// Enums
const TreeItemCollapsibleState = { None: 0, Collapsed: 1, Expanded: 2 };
const ViewColumn = { Active: -1, Beside: -2, One: 1, Two: 2, Three: 3, Four: 4, Five: 5, Six: 6, Seven: 7, Eight: 8, Nine: 9 };
const ColorThemeKind = { Light: 1, Dark: 2, HighContrast: 3, HighContrastLight: 4 };
const ConfigurationTarget = { Global: 1, Workspace: 2, WorkspaceFolder: 3 };
const FileType = { Unknown: 0, File: 1, Directory: 2, SymbolicLink: 64 };
const DiagnosticSeverity = { Error: 0, Warning: 1, Information: 2, Hint: 3 };
const ProgressLocation = { SourceControl: 1, Window: 10, Notification: 15 };
const StatusBarAlignment = { Left: 1, Right: 2 };
const ExtensionMode = { Production: 1, Development: 2, Test: 3 };
const ExtensionKind = { UI: 1, Workspace: 2 };
const UIKind = { Desktop: 1, Web: 2 };
const QuickPickItemKind = { Separator: -1, Default: 0 };
const EndOfLine = { LF: 1, CRLF: 2 };
const TextEditorRevealType = { Default: 0, InCenter: 1, InCenterIfOutsideViewport: 2, AtTop: 3 };
const OverviewRulerLane = { Left: 1, Center: 2, Right: 4, Full: 7 };
const LogLevel = { Off: 0, Trace: 1, Debug: 2, Info: 3, Warning: 4, Error: 5 };
const CommentMode = { Editing: 0, Preview: 1 };
const CommentThreadCollapsibleState = { Collapsed: 0, Expanded: 1 };
const DecorationRangeBehavior = { OpenOpen: 0, ClosedClosed: 1, OpenClosed: 2, ClosedOpen: 3 };
const FileChangeType = { Changed: 1, Created: 2, Deleted: 3 };
const TextDocumentSaveReason = { Manual: 1, AfterDelay: 2, FocusOut: 3 };
const TerminalLocation = { Panel: 1, Editor: 2 };
const CompletionItemKind = {
  Text: 0, Method: 1, Function: 2, Constructor: 3, Field: 4, Variable: 5, Class: 6, Interface: 7,
  Module: 8, Property: 9, Unit: 10, Value: 11, Enum: 12, Keyword: 13, Snippet: 14, Color: 15,
  File: 16, Reference: 17, Folder: 18, EnumMember: 19, Constant: 20, Struct: 21, Event: 22,
  Operator: 23, TypeParameter: 24, User: 25, Issue: 26,
};
const SymbolKind = {
  File: 0, Module: 1, Namespace: 2, Package: 3, Class: 4, Method: 5, Property: 6, Field: 7,
  Constructor: 8, Enum: 9, Interface: 10, Function: 11, Variable: 12, Constant: 13, String: 14,
  Number: 15, Boolean: 16, Array: 17, Object: 18, Key: 19, Null: 20, EnumMember: 21, Struct: 22,
  Event: 23, Operator: 24, TypeParameter: 25,
};
const TaskScope = { Global: 1, Workspace: 2 };
const TaskRevealKind = { Always: 1, Silent: 2, Never: 3 };
const TaskPanelKind = { Shared: 1, Dedicated: 2, New: 3 };
const EnvironmentVariableMutatorType = { Replace: 1, Append: 2, Prepend: 3 };
const CommentThreadState = { Unresolved: 0, Resolved: 1 };
const TextEditorSelectionChangeKind = { Keyboard: 1, Mouse: 2, Command: 3 };
const TextDocumentChangeReason = { Undo: 1, Redo: 2 };
const CodeActionTriggerKind = { Invoke: 1, Automatic: 2 };
const NotebookEditorRevealType = { Default: 0, InCenter: 1, InCenterIfOutsideViewport: 2, AtTop: 3 };
const InlineCompletionTriggerKind = { Invoke: 0, Automatic: 1 };
const LanguageModelChatMessageRole = { User: 1, Assistant: 2 };
const LanguageModelChatToolMode = { Auto: 1, Required: 2 };
const QuickInputButtons = Object.freeze({
  Back: Object.freeze({ iconPath: new ThemeIcon('arrow-left'), tooltip: 'Back' }),
});

class InlineCompletionItem {
  constructor(insertText, range, command) {
    this.insertText = insertText;
    this.range = range;
    this.command = command;
  }
}
class InlineCompletionList {
  constructor(items = []) { this.items = items; }
}

class ShellExecution {
  constructor(commandLineOrCommand, argsOrOptions, options) {
    if (Array.isArray(argsOrOptions)) {
      this.command = commandLineOrCommand;
      this.args = argsOrOptions;
      this.options = options;
    } else {
      this.commandLine = commandLineOrCommand;
      this.options = argsOrOptions;
    }
  }
}
class ProcessExecution {
  constructor(processName, argsOrOptions, options) {
    this.process = processName;
    if (Array.isArray(argsOrOptions)) {
      this.args = argsOrOptions;
      this.options = options;
    } else {
      this.args = [];
      this.options = argsOrOptions;
    }
  }
}
class CustomExecution {
  constructor(callback) { this.callback = callback; }
}
class TaskGroup {
  constructor(id, label) {
    this.id = id;
    this.label = label;
    this.isDefault = false;
  }
}
TaskGroup.Clean = new TaskGroup('clean', 'Clean');
TaskGroup.Build = new TaskGroup('build', 'Build');
TaskGroup.Rebuild = new TaskGroup('rebuild', 'Rebuild');
TaskGroup.Test = new TaskGroup('test', 'Test');

class Task {
  constructor(taskDefinition, scope, name, source, execution, problemMatchers) {
    this.definition = taskDefinition;
    this.scope = scope ?? TaskScope.Workspace;
    this.name = name || '';
    this.source = source || '';
    this.execution = execution;
    this.problemMatchers = Array.isArray(problemMatchers) ? problemMatchers : (problemMatchers ? [problemMatchers] : []);
    this.presentationOptions = {};
    this.runOptions = {};
    this.isBackground = false;
  }
}

class LanguageModelTextPart {
  constructor(value = '') { this.value = String(value); }
}
class LanguageModelToolCallPart {
  constructor(callId, name, input) {
    this.callId = callId;
    this.name = name;
    this.input = input ?? {};
  }
}
class LanguageModelToolResultPart {
  constructor(callId, content = []) {
    this.callId = callId;
    this.content = content;
  }
}
class LanguageModelDataPart {
  constructor(data, mimeType) {
    this.data = data;
    this.mimeType = mimeType;
  }
  static image(data, mimeType) { return new LanguageModelDataPart(data, mimeType); }
  static json(value, mimeType = 'application/json') {
    return new LanguageModelDataPart(Buffer.from(JSON.stringify(value), 'utf8'), mimeType);
  }
  static text(value, mimeType = 'text/plain') {
    return new LanguageModelDataPart(Buffer.from(String(value ?? ''), 'utf8'), mimeType);
  }
}
class LanguageModelChatMessage {
  constructor(role, content, name) {
    this.role = role;
    this.content = Array.isArray(content) ? content : [new LanguageModelTextPart(String(content ?? ''))];
    this.name = name;
  }
  static User(content, name) { return new LanguageModelChatMessage(LanguageModelChatMessageRole.User, content, name); }
  static Assistant(content, name) { return new LanguageModelChatMessage(LanguageModelChatMessageRole.Assistant, content, name); }
}
class LanguageModelError extends Error {
  constructor(message, code) {
    super(message || 'LanguageModelError');
    this.name = 'LanguageModelError';
    this.code = code || 'Unknown';
  }
  static NotFound(msg) { return new LanguageModelError(msg, 'NotFound'); }
  static NoPermissions(msg) { return new LanguageModelError(msg, 'NoPermissions'); }
  static Blocked(msg) { return new LanguageModelError(msg, 'Blocked'); }
}

module.exports = {
  Disposable, EventEmitter, CancellationError, CancellationToken, CancellationTokenSource,
  Uri, Position, Range, Selection, Location, WorkspaceEdit, TextEdit,
  RelativePattern, ThemeColor, ThemeIcon, MarkdownString, TreeItem, FileSystemError,
  Diagnostic, CodeActionKind, CodeAction, CodeLens, Hover, CompletionItem, SnippetString,
  InlineCompletionItem, InlineCompletionList, InlineCompletionTriggerKind,
  ShellExecution, ProcessExecution, CustomExecution, Task, TaskGroup,
  LanguageModelTextPart, LanguageModelToolCallPart, LanguageModelToolResultPart, LanguageModelDataPart,
  LanguageModelChatMessage, LanguageModelChatMessageRole, LanguageModelChatToolMode, LanguageModelError,
  QuickInputButtons,
  TabInputText, TabInputTextDiff, TabInputCustom, TabInputWebview, TabInputNotebook, TabInputTerminal,
  NotebookRange, NotebookCellOutputItem, NotebookCellOutput, NotebookCellData, NotebookData, NotebookEdit, NotebookCellKind,
  DataTransferItem, DataTransfer, TreeItemCollapsibleState, ViewColumn, ColorThemeKind,
  ConfigurationTarget, FileType, DiagnosticSeverity, ProgressLocation, StatusBarAlignment,
  ExtensionMode, ExtensionKind, UIKind, QuickPickItemKind, EndOfLine, TextEditorRevealType,
  OverviewRulerLane, LogLevel, CommentMode, CommentThreadCollapsibleState, CommentThreadState,
  TextEditorSelectionChangeKind, TextDocumentChangeReason, CodeActionTriggerKind, NotebookEditorRevealType,
  DecorationRangeBehavior, FileChangeType, TextDocumentSaveReason, TerminalLocation, CompletionItemKind, SymbolKind,
  TaskScope, TaskRevealKind, TaskPanelKind, EnvironmentVariableMutatorType,
};
