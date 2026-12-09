/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const EXTENSION_ROOT = path.resolve(TEST_DIR, '..');

interface VscodeMockController {
	autonomousMode: boolean;
	cliPaths: Record<string, string>;
	quickPickHandler: (items: readonly unknown[], options?: Record<string, unknown>) => Promise<unknown>;
	readonly quickPickCalls: Array<{ readonly title?: string; readonly placeHolder?: string }>;
	readonly warningMessages: string[];
	readonly registeredCommands: Map<string, (...args: unknown[]) => unknown>;
	readonly contentProviders: Map<string, {
		readonly onDidChangeChatSessionOptions?: (listener: (e: unknown) => void) => { dispose(): void };
		readonly onDidChangeChatSessionProviderOptions?: (listener: () => void) => { dispose(): void };
		provideChatSessionContent(uri: unknown, token: unknown): Promise<{
			readonly title: string;
			readonly options?: Record<string, { readonly id: string; readonly name: string }>;
			readonly history: readonly unknown[];
			readonly requestHandler?: (
				request: { readonly prompt: string; readonly command?: string; readonly references: readonly unknown[] },
				chatContext: Record<string, unknown>,
				stream: Record<string, (...args: unknown[]) => void>,
				token: unknown,
			) => Promise<Record<string, unknown>>;
			dispose(): void;
		}>;
		provideHandleOptionsChange?(uri: unknown, updates: ReadonlyArray<{ optionId: string; value: string }>): void;
	}>;
	readonly itemControllers: Map<string, {
		readonly itemsMap: Map<string, { readonly resource: unknown; label: string; description?: string; metadata?: Record<string, unknown> }>;
	}>;
	createUri(raw: string): {
		readonly scheme: string;
		readonly authority: string;
		readonly path: string;
		readonly fsPath: string;
		with(change: { scheme?: string; authority?: string; path?: string }): unknown;
		toString(): string;
	};
	createCts(): {
		readonly token: {
			readonly isCancellationRequested: boolean;
			onCancellationRequested(fn: () => void): { dispose(): void };
		};
		cancel(): void;
		dispose(): void;
	};
	fireConfigChange(section: string): void;
	resetForActivation(): void;
}

interface BundledExtensionSuiteModules {
	readonly vscodeMock: VscodeMockController;
	readonly activateExtension: (context: unknown) => Promise<void>;
	readonly CodexRuntime: new (executable: string) => {
		send(session: Record<string, unknown>, text: string, stream: Record<string, (...args: unknown[]) => void>, token: unknown, options?: Record<string, unknown>): Promise<void>;
		killSession(session: Record<string, unknown>): Promise<void>;
		dispose(): void;
	};
	readonly KiloRuntime: new (executable: string) => {
		send(session: Record<string, unknown>, text: string, stream: Record<string, (...args: unknown[]) => void>, token: unknown, options?: Record<string, unknown>): Promise<void>;
		killSession(session: Record<string, unknown>): Promise<void>;
		dispose(): void;
	};
	readonly OpenCodeRuntime: new (executable: string) => {
		send(session: Record<string, unknown>, text: string, stream: Record<string, (...args: unknown[]) => void>, token: unknown, options?: Record<string, unknown>): Promise<void>;
		killSession(session: Record<string, unknown>): Promise<void>;
		dispose(): void;
	};
	readonly DshRuntime: new (executable: string) => {
		send(session: Record<string, unknown>, text: string, stream: Record<string, (...args: unknown[]) => void>, token: unknown, options?: Record<string, unknown>): Promise<void>;
		killSession(session: Record<string, unknown>): Promise<void>;
		dispose(): void;
	};
	readonly AntigravityRuntime: new (executable: string) => {
		send(session: Record<string, unknown>, text: string, stream: Record<string, (...args: unknown[]) => void>, token: unknown, options?: Record<string, unknown>): Promise<void>;
		killSession(session: Record<string, unknown>): Promise<void>;
		dispose(): void;
	};
	readonly ClineRuntime: new (executable: string) => {
		send(session: Record<string, unknown>, text: string, stream: Record<string, (...args: unknown[]) => void>, token: unknown, options?: Record<string, unknown>): Promise<void>;
		killSession(session: Record<string, unknown>): Promise<void>;
		dispose(): void;
	};
	readonly PiRuntime: new (executable: string) => {
		create(cwd: string): Promise<Record<string, unknown>>;
		getActiveDaemonPid(sessionId: string): number | undefined;
		prepareSteerPreemption(session: Record<string, unknown>, nextModel?: string): Promise<boolean>;
		interruptTurn(session: Record<string, unknown>): Promise<void>;
		send(session: Record<string, unknown>, text: string, stream: Record<string, (...args: unknown[]) => void>, token: unknown, options?: Record<string, unknown>): Promise<void>;
		killSession(session: Record<string, unknown>): Promise<void>;
		dispose(): void;
	};
}

const tempArtifactsToClean: string[] = [];
after(() => {
	for (const p of tempArtifactsToClean) {
		try {
			fs.rmSync(p, { recursive: true, force: true });
		} catch { /* ignore */ }
	}
});

let cachedSuiteBundlePromise: Promise<BundledExtensionSuiteModules> | undefined;

function loadWave5SuiteBundle(): Promise<BundledExtensionSuiteModules> {
	if (!cachedSuiteBundlePromise) {
		cachedSuiteBundlePromise = (async () => {
			const esbuild = await import('esbuild');
			const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `ade-w5-trackb-${process.pid}-`));
			tempArtifactsToClean.push(tmpDir);

			const vscodeShimPath = path.join(tmpDir, 'vscode-mock.mjs');
			fs.writeFileSync(vscodeShimPath, `
import * as path from 'node:path';

class MockEventEmitter {
	constructor() {
		this._listeners = new Set();
		this.event = (listener) => {
			this._listeners.add(listener);
			return { dispose: () => this._listeners.delete(listener) };
		};
	}
	fire(data) {
		for (const fn of [...this._listeners]) {
			fn(data);
		}
	}
	dispose() {
		this._listeners.clear();
	}
}

class MockCancellationError extends Error {
	constructor() {
		super('Canceled');
		this.name = 'CancellationError';
	}
}

class MockCancellationTokenSource {
	constructor() {
		this._cancelled = false;
		this._listeners = new Set();
		const self = this;
		this.token = {
			get isCancellationRequested() { return self._cancelled; },
			onCancellationRequested(fn) {
				if (self._cancelled) {
					fn();
					return { dispose() {} };
				}
				self._listeners.add(fn);
				return { dispose: () => self._listeners.delete(fn) };
			},
		};
	}
	cancel() {
		if (this._cancelled) return;
		this._cancelled = true;
		for (const fn of [...this._listeners]) {
			fn();
		}
	}
	dispose() {
		this._listeners.clear();
	}
}

class MockUri {
	constructor(scheme, authority, uriPath) {
		this.scheme = scheme || 'file';
		this.authority = authority || '';
		this.path = uriPath || '';
	}
	get fsPath() {
		return this.path;
	}
	with(change) {
		return new MockUri(
			change.scheme ?? this.scheme,
			change.authority ?? this.authority,
			change.path ?? this.path,
		);
	}
	toString() {
		if (this.authority) {
			return \`\${this.scheme}://\${this.authority}\${this.path}\`;
		}
		if (this.scheme === 'file') {
			return \`file://\${this.path}\`;
		}
		return \`\${this.scheme}:\${this.path}\`;
	}
	static file(fsPath) {
		const resolved = path.resolve(fsPath).replace(/\\\\/g, '/');
		return new MockUri('file', '', resolved.startsWith('/') ? resolved : '/' + resolved);
	}
	static from(components) {
		return new MockUri(components.scheme, components.authority || '', components.path || '');
	}
	static joinPath(base, ...segments) {
		const joined = path.posix.join(base.path || '/', ...segments);
		return new MockUri(base.scheme, base.authority, joined);
	}
	static parse(raw) {
		const m = /^([a-zA-Z0-9+.-]+):(?:\\/\\/([^/]*))?(.*)$/.exec(String(raw));
		if (!m) {
			return MockUri.file(String(raw));
		}
		const scheme = m[1];
		const authority = m[2] || '';
		let p = m[3] || '';
		if (!authority && p.startsWith('///')) {
			p = p.slice(2);
		}
		return new MockUri(scheme, authority, p);
	}
}

class MockThemeIcon {
	constructor(id) { this.id = id; }
}
class MockMarkdownString {
	constructor(value = '') { this.value = value; }
}
class MockLocation {
	constructor(uri, range) { this.uri = uri; this.range = range; }
}
class MockChatRequestTurn2 {
	constructor(prompt, command, references, participant, toolReferences, editedFileEvents, id, modelId, modeInstructions2, isSystemInitiated) {
		this.prompt = prompt;
		this.command = command;
		this.references = references;
		this.participant = participant;
		this.id = id;
		this.isSystemInitiated = isSystemInitiated;
	}
}
class MockChatResponseMarkdownPart {
	constructor(value) {
		this.value = typeof value === 'string' ? new MockMarkdownString(value) : value;
	}
}
class MockChatResponseTurn2 {
	constructor(response, result, participant) {
		this.response = response;
		this.result = result;
		this.participant = participant;
	}
}

const configListeners = new Set();

export const __controller = {
	autonomousMode: true,
	cliPaths: {},
	quickPickCalls: [],
	warningMessages: [],
	registeredCommands: new Map(),
	contentProviders: new Map(),
	itemControllers: new Map(),
	quickPickHandler: async (items) => {
		const deny = items.find(i => (typeof i === 'string' ? /deny|reject|cancel/i.test(i) : /deny|reject|cancel/i.test(String(i?.label ?? ''))));
		return deny ?? items[1] ?? items[0];
	},
	createUri: (raw) => MockUri.parse(raw),
	createCts: () => new MockCancellationTokenSource(),
	fireConfigChange: (section) => {
		const evt = {
			affectsConfiguration: (prefix) => section === prefix || section.startsWith(prefix + '.') || prefix.startsWith(section + '.'),
		};
		for (const fn of [...configListeners]) {
			fn(evt);
		}
	},
	resetForActivation: () => {
		__controller.quickPickCalls.length = 0;
		__controller.warningMessages.length = 0;
		__controller.registeredCommands.clear();
		__controller.contentProviders.clear();
		__controller.itemControllers.clear();
		configListeners.clear();
	},
};

export const EventEmitter = MockEventEmitter;
export const CancellationError = MockCancellationError;
export const CancellationTokenSource = MockCancellationTokenSource;
export const Uri = MockUri;
export const ThemeIcon = MockThemeIcon;
export const MarkdownString = MockMarkdownString;
export const Location = MockLocation;
export const ChatRequestTurn2 = MockChatRequestTurn2;
export const ChatResponseTurn2 = MockChatResponseTurn2;
export const ChatResponseMarkdownPart = MockChatResponseMarkdownPart;
export const ChatSessionStatus = { Completed: 1, InProgress: 2, Failed: 3 };
export const ChatSessionCustomizationType = { Skill: 1, Prompt: 2, Agent: 3, Instructions: 4, Hook: 5, Plugins: 6 };

export const env = {
	appRoot: ${JSON.stringify(EXTENSION_ROOT)},
};

export const l10n = {
	t: (msg, ...args) => String(msg).replace(/\\{(\\d+)\\}/g, (_, i) => String(args[Number(i)] ?? '')),
};

export const workspace = {
	workspaceFolders: [{ uri: MockUri.file(process.cwd()) }],
	getConfiguration: (section) => ({
		get: (key, defaultVal) => {
			if (section === 'aexus.ade' && key === 'autonomousMode') {
				return __controller.autonomousMode;
			}
			if (section === 'aexus.ade' && key === 'cliPaths') {
				return { ...__controller.cliPaths };
			}
			if (section === 'aexus.ade.cliPaths') {
				return __controller.cliPaths[key] ?? defaultVal;
			}
			return defaultVal;
		},
		inspect: (key) => {
			if (section === 'aexus.ade' && key === 'autonomousMode') {
				return { globalValue: __controller.autonomousMode, defaultValue: true };
			}
			if (section === 'aexus.ade' && key === 'cliPaths') {
				return { globalValue: { ...__controller.cliPaths } };
			}
			return undefined;
		},
	}),
	onDidChangeConfiguration: (fn) => {
		configListeners.add(fn);
		return { dispose: () => configListeners.delete(fn) };
	},
};

export const window = {
	showWarningMessage: async (msg) => {
		__controller.warningMessages.push(String(msg));
		return undefined;
	},
	showInformationMessage: async () => undefined,
	showErrorMessage: async () => undefined,
	showInputBox: async () => undefined,
	showQuickPick: async (items, options) => {
		__controller.quickPickCalls.push({
			title: options?.title,
			placeHolder: options?.placeHolder,
		});
		return __controller.quickPickHandler(items, options);
	},
};

export const commands = {
	registerCommand: (id, handler) => {
		__controller.registeredCommands.set(id, handler);
		return {
			dispose: () => {
				if (__controller.registeredCommands.get(id) === handler) {
					__controller.registeredCommands.delete(id);
				}
			},
		};
	},
	executeCommand: async (id, ...args) => {
		const fn = __controller.registeredCommands.get(id);
		if (!fn) {
			return undefined;
		}
		return await fn(...args);
	},
};

export const chat = {
	createChatParticipant: (id, handler) => ({
		id,
		requestHandler: handler,
		iconPath: undefined,
		dispose() {},
	}),
	createChatSessionItemController: (type) => {
		const itemsMap = new Map();
		const ctrl = {
			itemsMap,
			createChatSessionItem: (resource, label) => ({
				resource,
				label,
				description: '',
				metadata: {},
			}),
			createChatSessionInputState: (groups) => {
				const disposeEmitter = new MockEventEmitter();
				return {
					groups,
					sessionResource: undefined,
					onDidDispose: disposeEmitter.event,
					dispose: () => disposeEmitter.fire(),
				};
			},
			items: {
				add: (it) => { itemsMap.set(it.resource.toString(), it); },
				delete: (uri) => { itemsMap.delete(uri.toString()); },
				replace: (arr) => {
					itemsMap.clear();
					for (const it of arr) {
						itemsMap.set(it.resource.toString(), it);
					}
				},
			},
			dispose() {},
		};
		__controller.itemControllers.set(type, ctrl);
		return ctrl;
	},
	registerChatSessionContentProvider: (scheme, provider) => {
		__controller.contentProviders.set(scheme, provider);
		return {
			dispose: () => {
				if (__controller.contentProviders.get(scheme) === provider) {
					__controller.contentProviders.delete(scheme);
				}
			},
		};
	},
};
`);

			const extOutPath = path.join(tmpDir, 'ext-suite-bundle.mjs');
			await esbuild.build({
				stdin: {
					contents: `
						export { __controller as vscodeMock } from 'vscode';
						export { activate as activateExtension } from './src/extension.ts';
						export { CodexRuntime } from './src/codex.ts';
						export { KiloRuntime, OpenCodeRuntime } from './src/kilo.ts';
						export { DshRuntime, AntigravityRuntime, ClineRuntime } from './src/acp.ts';
						export { PiRuntime } from './src/pi.ts';
					`,
					resolveDir: EXTENSION_ROOT,
					loader: 'ts',
				},
				alias: {
					vscode: vscodeShimPath,
				},
				define: {
					__dirname: JSON.stringify(path.join(EXTENSION_ROOT, 'dist')),
				},
				bundle: true,
				outfile: extOutPath,
				platform: 'node',
				format: 'esm',
			});

			return await import(pathToFileURL(extOutPath).href) as BundledExtensionSuiteModules;
		})();
	}
	return cachedSuiteBundlePromise;
}

function createExecutableNodeScript(dir: string, name: string, jsBody: string): string {
	const scriptPath = path.join(dir, process.platform === 'win32' ? `${name}.cmd` : name);
	if (process.platform === 'win32') {
		const innerPath = path.join(dir, `${name}.cjs`);
		fs.writeFileSync(innerPath, `'use strict';\n${jsBody}\n`, 'utf8');
		fs.writeFileSync(scriptPath, `@echo off\r\n"${process.execPath}" "${innerPath}" %*\r\n`, 'utf8');
	} else {
		fs.writeFileSync(scriptPath, `#!${process.execPath}\n'use strict';\n${jsBody}\n`, { mode: 0o755 });
	}
	return scriptPath;
}

function createExtensionContextStub(vscodeMock: VscodeMockController) {
	const store = new Map<string, unknown>();
	const subscriptions: Array<{ dispose(): void }> = [];
	return {
		subscriptions,
		extensionPath: EXTENSION_ROOT,
		extensionUri: vscodeMock.createUri(`file://${EXTENSION_ROOT}`),
		globalState: {
			get: <T>(key: string, defaultVal?: T): T => (store.has(key) ? (store.get(key) as T) : (defaultVal as T)),
			update: async (key: string, val: unknown): Promise<void> => {
				store.set(key, structuredClone(val));
			},
		},
		store,
		disposeAll: () => {
			for (const sub of subscriptions.splice(0)) {
				try { sub.dispose(); } catch { /* ignore */ }
			}
		},
	};
}

function makeCollectStream(): {
	readonly stream: Record<string, (...args: unknown[]) => void>;
	readonly getMarkdown: () => string;
} {
	const chunks: string[] = [];
	return {
		stream: {
			markdown: (val: unknown) => {
				if (typeof val === 'string') {
					chunks.push(val);
				} else if (val && typeof val === 'object' && Object.hasOwn(val, 'value')) {
					chunks.push(String((val as { value: unknown }).value));
				}
			},
			progress: () => { },
			thinkingProgress: () => { },
			push: () => { },
		},
		getMarkdown: () => chunks.join(''),
	};
}

describe('Pi standalone session lifecycle', () => {

	test('[Item 5 - P2] keeps persistent pi --mode rpc daemon alive across turns (same OS PID), sends native {"type":"steer"} when active with same model, and aborts+flushes+set_model on hot model switch', async () => {
		const suite = await loadWave5SuiteBundle();
		const { vscodeMock, PiRuntime } = suite;

		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ade-w5-item5-pi-'));
		tempArtifactsToClean.push(tmpDir);
		const rpcLogPath = path.join(tmpDir, 'pi-rpc-events.jsonl');
		const sessionJsonlPath = path.join(tmpDir, 'pi-session.jsonl');

		const mockPiBin = createExecutableNodeScript(tmpDir, 'mock-pi', `
const fs = require('node:fs');
const readline = require('node:readline');
const logEvent = (ev) => fs.appendFileSync(${JSON.stringify(rpcLogPath)}, JSON.stringify({ pid: process.pid, ts: Date.now(), ...ev }) + '\\n');
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');

let currentModel = 'default';
const modelIdx = process.argv.indexOf('--model');
if (modelIdx >= 0 && process.argv[modelIdx + 1]) {
	currentModel = process.argv[modelIdx + 1];
}
logEvent({ event: 'spawn', argv: process.argv.slice(2), initialModel: currentModel });

let activeHoldTimer = null;

const finishTurn = (textOut) => {
	if (activeHoldTimer) {
		clearTimeout(activeHoldTimer);
		activeHoldTimer = null;
	}
	send({
		type: 'message_update',
		assistantMessageEvent: { type: 'text_delta', delta: textOut },
	});
	send({
		type: 'agent_end',
		messages: [{ role: 'assistant', model: currentModel, usage: { input_tokens: 10, output_tokens: 5 } }],
	});
	send({ type: 'agent_settled' });
};

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
	if (!line.trim()) return;
	const cmd = JSON.parse(line);
	logEvent({ event: 'rpc', type: cmd.type, message: cmd.message, provider: cmd.provider, modelId: cmd.modelId });

	if (cmd.type === 'get_state') {
		send({ type: 'response', id: cmd.id, command: 'get_state', success: true, data: { sessionFile: ${JSON.stringify(sessionJsonlPath)}, model: currentModel } });
		return;
	}
	if (cmd.type === 'get_available_models') {
		send({
			type: 'response',
			id: cmd.id,
			command: 'get_available_models',
			success: true,
			data: {
				models: [
					{ provider: 'anthropic', id: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6' },
					{ provider: 'anthropic', id: 'claude-opus-4-6', name: 'Claude Opus 4.6' },
					{ provider: 'openai', id: 'gpt-5.4', name: 'GPT-5.4' },
				],
			},
		});
		return;
	}
	if (cmd.type === 'set_model') {
		currentModel = cmd.provider ? (cmd.provider + '/' + cmd.modelId) : cmd.modelId;
		send({ type: 'response', id: cmd.id, command: 'set_model', success: true, data: { model: currentModel } });
		return;
	}
	if (cmd.type === 'set_thinking_level' || cmd.type === 'clear_queue') {
		send({ type: 'response', id: cmd.id, command: cmd.type, success: true, data: {} });
		return;
	}
	if (cmd.type === 'abort') {
		if (activeHoldTimer) {
			clearTimeout(activeHoldTimer);
			activeHoldTimer = null;
			// Simulate <=2000ms disk flush before emitting agent_settled
			setTimeout(() => {
				logEvent({ event: 'abort_flushed' });
				send({ type: 'agent_end', messages: [] });
				send({ type: 'agent_settled' });
			}, 60);
		}
		send({ type: 'response', id: cmd.id, command: 'abort', success: true, data: {} });
		return;
	}
	if (cmd.type === 'prompt') {
		send({ type: 'response', id: cmd.id, command: 'prompt', success: true, data: {} });
		send({ type: 'agent_start' });
		const holdMatch = /\\[HOLD_MS:(\\d+)\\]/.exec(String(cmd.message || ''));
		if (holdMatch) {
			const ms = Number(holdMatch[1]);
			send({
				type: 'message_update',
				assistantMessageEvent: { type: 'text_delta', delta: '[started:' + process.pid + ':' + currentModel + ']' },
			});
			activeHoldTimer = setTimeout(() => {
				activeHoldTimer = null;
				finishTurn('[completed-hold:' + process.pid + ':' + currentModel + ']');
			}, ms);
		} else {
			finishTurn('[reply:' + process.pid + ':' + currentModel + ':' + cmd.message + ']');
		}
		return;
	}
	if (cmd.type === 'steer') {
		if (!activeHoldTimer) {
			send({ type: 'response', id: cmd.id, command: 'steer', success: false, error: 'Agent is not currently streaming' });
			return;
		}
		send({ type: 'response', id: cmd.id, command: 'steer', success: true, data: {} });
		clearTimeout(activeHoldTimer);
		activeHoldTimer = setTimeout(() => {
			activeHoldTimer = null;
			finishTurn('[steered:' + process.pid + ':' + currentModel + ':' + cmd.message + ']');
		}, 30);
		return;
	}
	send({ type: 'response', id: cmd.id, command: cmd.type, success: true, data: {} });
});
`);

		const piRuntime = new PiRuntime(mockPiBin);
		const cts = vscodeMock.createCts();
		const isPidAlive = (pid: number): boolean => {
			try {
				process.kill(pid, 0);
				return true;
			} catch {
				return false;
			}
		};

		try {
			const session = await piRuntime.create(tmpDir);
			const baseOpts = {
			};

			// 1. Turn 1 & Turn 2 sequential -> must keep daemon alive and reuse exact same inner `pi` OS PID!
			const s1 = makeCollectStream();
			await piRuntime.send(session, 'turn-1', s1.stream, cts.token, {
				...baseOpts,
				model: 'anthropic/claude-sonnet-4-6',
				thinking: 'medium',
			});
			const m1 = /^\[reply:(\d+):([^:]+):turn-1\]$/.exec(s1.getMarkdown());
			assert.ok(m1, `Unexpected Turn 1 output: ${s1.getMarkdown()}`);
			const innerPiPid = Number(m1[1]);
			assert.equal(m1[2], 'anthropic/claude-sonnet-4-6');
			const wrapperPidAfterT1 = piRuntime.getActiveDaemonPid(String(session.id));
			assert.equal(typeof wrapperPidAfterT1, 'number');
			assert.equal(isPidAlive(innerPiPid), true, 'Inner pi --mode rpc daemon MUST remain alive after Turn 1 completes');

			const s2 = makeCollectStream();
			await piRuntime.send(session, 'turn-2', s2.stream, cts.token, {
				...baseOpts,
				model: 'anthropic/claude-sonnet-4-6',
				thinking: 'medium',
			});
			assert.equal(s2.getMarkdown(), `[reply:${innerPiPid}:anthropic/claude-sonnet-4-6:turn-2]`, 'Turn 2 must reuse exact same pi OS PID');
			assert.equal(piRuntime.getActiveDaemonPid(String(session.id)), wrapperPidAfterT1);

			// 2. Idle model change on Turn 3 -> sends `set_model` directly on same PID without `abort`!
			const s3 = makeCollectStream();
			await piRuntime.send(session, 'turn-3-idle-switch', s3.stream, cts.token, {
				...baseOpts,
				model: 'openai/gpt-5.4',
				thinking: 'high',
			});
			assert.equal(s3.getMarkdown(), `[reply:${innerPiPid}:openai/gpt-5.4:turn-3-idle-switch]`, 'Idle model switch must apply set_model on same PID');

			// 3. Active turn + UNCHANGED model -> sends native `{"type": "steer", "message": ...}` directly to stdin!
			const s4 = makeCollectStream();
			const turn4Promise = piRuntime.send(session, 'turn-4 [HOLD_MS:800]', s4.stream, cts.token, {
				...baseOpts,
				model: 'openai/gpt-5.4',
			});
			// Wait until Turn 4 has started streaming on the daemon
			const waitDeadline1 = Date.now() + 3000;
			while (!s4.getMarkdown().includes(`[started:${innerPiPid}:openai/gpt-5.4]`) && Date.now() < waitDeadline1) {
				await new Promise<void>(r => setTimeout(r, 15));
			}
			assert.equal(s4.getMarkdown().includes(`[started:${innerPiPid}:openai/gpt-5.4]`), true);

			const s5 = makeCollectStream();
			const turn5Promise = piRuntime.send(session, 'steer-same-model-now', s5.stream, cts.token, {
				...baseOpts,
				model: 'openai/gpt-5.4',
			});
			await Promise.all([turn4Promise, turn5Promise]);
			assert.equal(s5.getMarkdown(), `[steered:${innerPiPid}:openai/gpt-5.4:steer-same-model-now]`);

			// 4. Active turn + HOT MODEL SWITCH -> sends `{"type": "abort"}`, waits <=2000ms for `abort_flushed`, sends `set_model`, then `prompt` on SAME PID!
			const s6 = makeCollectStream();
			const turn6Promise = piRuntime.send(session, 'turn-6 [HOLD_MS:800]', s6.stream, cts.token, {
				...baseOpts,
				model: 'openai/gpt-5.4',
			});
			const waitDeadline2 = Date.now() + 3000;
			while (!s6.getMarkdown().includes(`[started:${innerPiPid}:openai/gpt-5.4]`) && Date.now() < waitDeadline2) {
				await new Promise<void>(r => setTimeout(r, 15));
			}
			assert.equal(s6.getMarkdown().includes(`[started:${innerPiPid}:openai/gpt-5.4]`), true);

			const s7 = makeCollectStream();
			const turn7Promise = piRuntime.send(session, 'turn-7-hot-opus', s7.stream, cts.token, {
				...baseOpts,
				model: 'claude-opus-4-6', // bare model ID resolved via `get_available_models` -> provider `anthropic`!
			});
			await Promise.all([turn6Promise, turn7Promise]);
			assert.equal(s7.getMarkdown(), `[reply:${innerPiPid}:anthropic/claude-opus-4-6:turn-7-hot-opus]`);

			// Inspect RPC event log: verify exact 1 process spawn, native `steer`, and `abort -> abort_flushed -> set_model -> prompt` order!
			const rpcLog = fs.readFileSync(rpcLogPath, 'utf8')
				.trim()
				.split('\n')
				.map(l => JSON.parse(l) as { pid: number; event: string; type?: string; message?: string; provider?: string; modelId?: string });

			const spawns = rpcLog.filter(e => e.event === 'spawn');
			assert.equal(spawns.length, 1, 'Pi daemon MUST be spawned ONCE across all 7 turns');
			assert.equal(rpcLog.every(e => e.pid === innerPiPid), true, 'Every RPC command across all 7 turns must hit the exact same PID');

			const steerIdx = rpcLog.findIndex(e => e.event === 'rpc' && e.type === 'steer' && e.message === 'steer-same-model-now');
			assert.ok(steerIdx > 0, 'Must send native {"type": "steer"} when active with unchanged model');

			const abortIdx = rpcLog.findIndex((e, idx) => idx > steerIdx && e.event === 'rpc' && e.type === 'abort');
			const flushIdx = rpcLog.findIndex((e, idx) => idx > abortIdx && e.event === 'abort_flushed');
			const hotSetModelIdx = rpcLog.findIndex((e, idx) => idx > flushIdx && e.event === 'rpc' && e.type === 'set_model' && e.provider === 'anthropic' && e.modelId === 'claude-opus-4-6');
			const hotPromptIdx = rpcLog.findIndex((e, idx) => idx > hotSetModelIdx && e.event === 'rpc' && e.type === 'prompt' && e.message === 'turn-7-hot-opus');
			assert.ok(abortIdx > steerIdx, 'Hot model switch must send {"type": "abort"}');
			assert.ok(flushIdx > abortIdx, 'Hot model switch must wait for <=2000ms abort flush convergence before set_model');
			assert.ok(hotSetModelIdx > flushIdx, 'Hot model switch must send {"type": "set_model"} after abort flush');
			assert.ok(hotPromptIdx > hotSetModelIdx, 'Hot model switch must dispatch new {"type": "prompt"} after set_model');

			// 5. Verify `killSession` cleanly reaps the persistent daemon process!
			await piRuntime.killSession(session);
			const killDeadline = Date.now() + 3000;
			while (isPidAlive(innerPiPid) && Date.now() < killDeadline) {
				await new Promise<void>(r => setTimeout(r, 25));
			}
			assert.equal(isPidAlive(innerPiPid), false, 'killSession must terminate persistent pi --mode rpc daemon');
			assert.equal(piRuntime.getActiveDaemonPid(String(session.id)), undefined);
		} finally {
			piRuntime.dispose();
			cts.dispose();
		}

	});
});
