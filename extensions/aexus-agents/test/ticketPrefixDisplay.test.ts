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
import {
	ADE_TICKET_MESSAGE_PREFIX_START,
	buildAdeTicketSystemPrefixLiteral,
	formatRawTicketPromptForDisplay,
	formatSteerTicketStreamNoticeMarkdown,
	formatTicketMessageDisplayMarkdown,
	isAdeTicketDeliveryMessage,
	parseAdeTicketDeliveryMessage,
	parseAdeTicketDeliveryMessageForDisplay,
} from '../src/ticketMessageFormat.ts';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const EXTENSION_ROOT = path.resolve(TEST_DIR, '..');

const tempDirs: string[] = [];
after(() => {
	for (const d of tempDirs) {
		try {
			fs.rmSync(d, { recursive: true, force: true });
		} catch { /* ignore */ }
	}
});

function createTempDir(prefix: string): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

function createExecutableNodeScript(dir: string, name: string, body: string): string {
	const scriptPath = path.join(dir, `${name}.cjs`);
	fs.writeFileSync(scriptPath, body, 'utf8');
	const wrapperPath = path.join(dir, name);
	fs.writeFileSync(wrapperPath, `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`, { mode: 0o755 });
	return wrapperPath;
}

interface ExtensionTestBundle {
	readonly vscodeMock: {
		autonomousMode: boolean;
		cliPaths: Record<string, string>;
		readonly registeredCommands: Map<string, (...args: unknown[]) => unknown>;
		readonly contentProviders: Map<string, {
			provideChatSessionContent(uri: unknown, token: unknown): Promise<{
				readonly title: string;
				readonly options?: Record<string, unknown>;
				readonly history: ReadonlyArray<{ readonly prompt?: string; readonly response?: unknown }>;
				readonly onDidChangeHistory?: (fn: (items: ReadonlyArray<{ readonly prompt?: string }>) => void) => { dispose(): void };
				readonly activeResponseCallback?: (stream: Record<string, (...args: unknown[]) => void>, token: unknown) => Promise<void>;
				readonly requestHandler?: (
					request: { readonly prompt: string; readonly command?: string; readonly references: readonly unknown[] },
					chatContext: Record<string, unknown>,
					stream: Record<string, (...args: unknown[]) => void>,
					token: unknown,
				) => Promise<Record<string, unknown>>;
				dispose(): void;
			}>;
		}>;
		createUri(raw: string): {
			readonly scheme: string;
			readonly authority: string;
			readonly path: string;
			readonly fsPath: string;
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
		resetForActivation(): void;
	};
	readonly activateExtension: (context: unknown) => Promise<void>;
	readonly encodeClaudeProjectSlug: (cwd: string) => string;
}

let cachedBundle: Promise<ExtensionTestBundle> | undefined;
function loadExtensionBundle(): Promise<ExtensionTestBundle> {
	if (!cachedBundle) {
		cachedBundle = (async () => {
			const esbuild = await import('esbuild');
			const tmpDir = createTempDir(`ade-ticket-prefix-${process.pid}-`);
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
	get fsPath() { return this.path; }
	with(change) {
		return new MockUri(
			change.scheme ?? this.scheme,
			change.authority ?? this.authority,
			change.path ?? this.path,
		);
	}
	toString() {
		if (this.authority) return \`\${this.scheme}://\${this.authority}\${this.path}\`;
		if (this.scheme === 'file') return \`file://\${this.path}\`;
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
		return new MockUri(base.scheme, base.authority, path.posix.join(base.path || '/', ...segments));
	}
	static parse(raw) {
		const m = /^([a-zA-Z0-9+.-]+):(?:\\/\\/([^/]*))?(.*)$/.exec(String(raw));
		if (!m) return MockUri.file(String(raw));
		let p = m[3] || '';
		if (!m[2] && p.startsWith('///')) p = p.slice(2);
		return new MockUri(m[1], m[2] || '', p);
	}
}

class MockThemeIcon { constructor(id) { this.id = id; } }
class MockMarkdownString { constructor(value = '') { this.value = value; } }
class MockLocation { constructor(uri, range) { this.uri = uri; this.range = range; } }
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
	constructor(value) { this.value = typeof value === 'string' ? new MockMarkdownString(value) : value; }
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
	registeredCommands: new Map(),
	contentProviders: new Map(),
	createUri: (raw) => MockUri.parse(raw),
	createCts: () => new MockCancellationTokenSource(),
	resetForActivation: () => {
		__controller.registeredCommands.clear();
		__controller.contentProviders.clear();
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
export const env = { appRoot: ${JSON.stringify(EXTENSION_ROOT)} };
export const l10n = {
	t: (msg, ...args) => String(msg).replace(/\\{(\\d+)\\}/g, (_, i) => String(args[Number(i)] ?? '')),
};
export const workspace = {
	workspaceFolders: [{ uri: MockUri.file(process.cwd()) }],
	getConfiguration: (section) => ({
		get: (key, defaultVal) => {
			if (section === 'aexus.ade' && key === 'autonomousMode') return __controller.autonomousMode;
			if (section === 'aexus.ade' && key === 'cliPaths') return { ...__controller.cliPaths };
			if (section === 'aexus.ade.cliPaths') return __controller.cliPaths[key] ?? defaultVal;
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
	showWarningMessage: async () => undefined,
	showInformationMessage: async () => undefined,
	showErrorMessage: async () => undefined,
	showInputBox: async () => undefined,
	showQuickPick: async (items) => items[0],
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
		return fn ? await fn(...args) : undefined;
	},
};
export const chat = {
	createChatParticipant: (id, handler) => ({ id, requestHandler: handler, iconPath: undefined, dispose() {} }),
	createChatSessionItemController: () => ({
		createChatSessionItem: (resource, label) => ({ resource, label, description: '', metadata: {} }),
		createChatSessionInputState: (groups) => ({
			groups,
			sessionResource: undefined,
			onDidDispose: () => ({ dispose() {} }),
			dispose() {},
		}),
		items: { add() {}, delete() {}, replace() {} },
		dispose() {},
	}),
	registerChatSessionContentProvider: (scheme, provider) => {
		__controller.contentProviders.set(scheme, provider);
		return { dispose: () => { __controller.contentProviders.delete(scheme); } };
	},
};
`, 'utf8');

			const outPath = path.join(tmpDir, 'ext-test-bundle.mjs');
			await esbuild.build({
				stdin: {
					contents: `
						export { __controller as vscodeMock } from 'vscode';
						export { activate as activateExtension } from './src/extension.ts';
						export { encodeClaudeProjectSlug } from './src/claude.ts';
					`,
					resolveDir: EXTENSION_ROOT,
					loader: 'ts',
				},
				alias: { vscode: vscodeShimPath },
				define: { __dirname: JSON.stringify(path.join(EXTENSION_ROOT, 'dist')) },
				bundle: true,
				outfile: outPath,
				platform: 'node',
				format: 'esm',
			});
			return await import(pathToFileURL(outPath).href) as ExtensionTestBundle;
		})();
	}
	return cachedBundle;
}

function createExtensionContextStub(vscodeMock: ExtensionTestBundle['vscodeMock'], initialState: Record<string, unknown> = {}) {
	const store = new Map<string, unknown>(Object.entries(initialState));
	const subscriptions: Array<{ dispose(): void }> = [];
	return {
		extensionPath: EXTENSION_ROOT,
		extensionUri: vscodeMock.createUri(`file://${EXTENSION_ROOT}`),
		subscriptions,
		globalState: {
			get: <T>(k: string, defaultVal?: T): T => (store.has(k) ? (store.get(k) as T) : (defaultVal as T)),
			update: async (k: string, v: unknown) => {
				store.set(k, v);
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

describe('Ticket System Pre-Prompt Display & Fast Session Open (Track A)', () => {
	test('1. strict vs tolerant Ticket parsing, mandatory prefix on line 1, idempotency, legacy recovery & Steer stream notice', () => {
		const fromId = 'agent_l2_e10ebff2';
		const expectedPrefixLiteral = buildAdeTicketSystemPrefixLiteral(fromId);
		const expectedCodeLine1 = `\`${expectedPrefixLiteral}\``;

		const strictPayload = [
			expectedPrefixLiteral,
			'ticket_id: tk_a61cc0e2 | task_id: tsk_6f7fc4cb | task_type: ping | need_return: false',
			'has_detail_ref: false | has_history_ref: false',
			'task_title: Connectivity check',
			'summary: Verify worker heartbeat',
		].join('\n');

		assert.equal(isAdeTicketDeliveryMessage(strictPayload), true);
		const strictParsed = parseAdeTicketDeliveryMessage(strictPayload);
		assert.ok(strictParsed);
		assert.equal(strictParsed.fromAgentId, fromId);

		// Formatting MUST retain exact prefix literal wrapped in inline code on line 1
		const formatted = formatTicketMessageDisplayMarkdown(strictParsed);
		const formattedLines = formatted.split('\n');
		assert.equal(formattedLines[0], expectedCodeLine1);
		assert.equal(formattedLines[1], '');
		assert.equal(
			formattedLines[2],
			'**Ticket from `agent_l2_e10ebff2` · `tk_a61cc0e2` · `tsk_6f7fc4cb` · type: `ping` · need_return: `false`**',
		);
		assert.equal(formatted.includes('- **Title**: Connectivity check'), true);
		assert.equal(formatted.includes('- **Summary**: Verify worker heartbeat'), true);

		// Strict parser rejects trimmed trailing space on line 1, whereas display parser recovers it cleanly
		const trimmedLine1Payload = strictPayload.replace(`${expectedPrefixLiteral}\n`, `${expectedPrefixLiteral.trimEnd()}\n`);
		assert.equal(parseAdeTicketDeliveryMessage(trimmedLine1Payload), undefined);
		const displayParsed = parseAdeTicketDeliveryMessageForDisplay(trimmedLine1Payload);
		assert.ok(displayParsed);
		assert.equal(displayParsed.fromAgentId, fromId);
		assert.equal(formatRawTicketPromptForDisplay(trimmedLine1Payload), formatted);

		// Idempotency: calling formatRawTicketPromptForDisplay repeatedly never double-wraps
		assert.equal(formatRawTicketPromptForDisplay(formatted), formatted);
		assert.equal(formatRawTicketPromptForDisplay(formatRawTicketPromptForDisplay(strictPayload)), formatted);

		// Legacy unprefixed Ticket header fallback automatically prepends mandatory line 1 prefix
		const legacyPlain = 'Ticket from agent_l2_e10ebff2 · tk_a61cc0e2 · tsk_6f7fc4cb · type: ping · need_return: false';
		const healedPlain = formatRawTicketPromptForDisplay(legacyPlain);
		assert.equal(healedPlain.split('\n')[0], expectedCodeLine1);
		assert.equal(healedPlain.includes(legacyPlain), true);

		const legacyBold = '**Ticket from `agent_l2_e10ebff2` · `tk_a61cc0e2` · `tsk_6f7fc4cb` · type: `ping` · need_return: `false`**';
		const healedBold = formatRawTicketPromptForDisplay(legacyBold);
		assert.equal(healedBold.split('\n')[0], expectedCodeLine1);
		assert.equal(formatRawTicketPromptForDisplay(healedBold), healedBold);

		// Human message remains 100% untouched
		assert.equal(formatRawTicketPromptForDisplay('Please refactor the parser module.'), 'Please refactor the parser module.');

		// Steer Ticket stream notice retains mandatory prefix on line 1
		const steerNotice = formatSteerTicketStreamNoticeMarkdown({
			fromAgentId: fromId,
			ticketId: 'tk_steer_9',
			taskId: 'tsk_steer_9',
			taskType: 'steer',
			message: 'Switch priority to latency fix',
		});
		const steerLines = steerNotice.split('\n');
		assert.equal(steerLines[0], expectedCodeLine1);
		assert.equal(steerLines[1], '');
		assert.equal(
			steerLines[2],
			'> **Steer Ticket from `agent_l2_e10ebff2`** (`tk_steer_9` · `tsk_steer_9` · `steer`) — Switch priority to latency fix',
		);
		assert.equal(steerNotice.endsWith('\n\n'), true);

		// Gate 1 redline: extension.ts must contain zero raw occurrences of the restricted Chinese token
		const restrictedWord = ['系统', '提示词'].join('');
		const extSource = fs.readFileSync(path.join(EXTENSION_ROOT, 'src', 'extension.ts'), 'utf8');
		assert.equal(extSource.includes(restrictedWord), false, 'extension.ts must keep zero restricted prompt tokens outside ticketMessageFormat.ts');
	});

	test('2. end-to-end Path A publishHistory, Path B headless attach, .jsonl trimmed reopen, Pi native Steer & fast cold open', async () => {
		const bundle = await loadExtensionBundle();
		const { vscodeMock, activateExtension, encodeClaudeProjectSlug } = bundle;
		const tmpHome = fs.realpathSync(createTempDir('ade-tracka-home-'));
		const wsDir = fs.realpathSync(createTempDir('ade-tracka-ws-'));
		const binDir = fs.realpathSync(createTempDir('ade-tracka-bin-'));

		const savedHome = process.env.HOME;
		const savedClaudeCfg = process.env.CLAUDE_CONFIG_DIR;
		const savedPath = process.env.PATH;
		process.env.HOME = tmpHome;
		const claudeCfgDir = path.join(tmpHome, '.claude');
		process.env.CLAUDE_CONFIG_DIR = claudeCfgDir;
		process.env.PATH = '';

		const mockClaudeBin = createExecutableNodeScript(binDir, 'mock-claude', `
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const args = process.argv.slice(2);
if (args.includes('--version') || args.includes('-v')) {
	process.stdout.write('claude 2.0.0\\n');
	process.exit(0);
}
let sid = 'claude-sid-1';
for (let i = 0; i < args.length; i++) {
	if ((args[i] === '--session-id' || args[i] === '--resume') && args[i + 1]) {
		sid = args[i + 1];
	}
}
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', line => {
	if (!line.trim()) return;
	let promptText = line;
	try {
		const parsed = JSON.parse(line.trim());
		promptText = parsed?.message?.content ?? line;
	} catch {}
	const holdMatch = /\\[HOLD_MS:(\\d+)\\]/.exec(String(promptText));
	const holdMs = holdMatch ? Number(holdMatch[1]) : 0;
	const cfgDir = process.env.CLAUDE_CONFIG_DIR || path.join(process.env.HOME, '.claude');
	const slug = process.cwd().replace(/[^a-zA-Z0-9]/g, '-');
	const projDir = path.join(cfgDir, 'projects', slug);
	fs.mkdirSync(projDir, { recursive: true });
	// Deliberately trim line-1 trailing space when writing .jsonl to simulate CLI transcript normalization!
	const normalizedForJsonl = String(promptText).replace(/\\] \\r?\\n/, ']\\n');
	const jsonlFile = path.join(projDir, sid + '.jsonl');
	fs.appendFileSync(jsonlFile, JSON.stringify({ type: 'user', uuid: 'u1', sessionId: sid, cwd: process.cwd(), message: { role: 'user', content: normalizedForJsonl } }) + '\\n');
	setTimeout(() => {
		fs.appendFileSync(jsonlFile, JSON.stringify({ type: 'assistant', uuid: 'a1', sessionId: sid, cwd: process.cwd(), message: { role: 'assistant', content: [{ type: 'text', text: 'Ack:' + sid }] } }) + '\\n');
		process.stdout.write(JSON.stringify({ type: 'assistant', session_id: sid, message: { content: [{ type: 'text', text: 'Ack:' + sid }] } }) + '\\n');
		process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: sid, result: 'Ack:' + sid }) + '\\n');
		process.exit(0);
	}, holdMs);
});
`);

		const mockPiBin = createExecutableNodeScript(binDir, 'mock-pi', `
const readline = require('node:readline');
const args = process.argv.slice(2);
if (args.includes('--version')) {
	process.stdout.write('pi 1.0.0\\n');
	process.exit(0);
}
if (args.includes('--list-models')) {
	process.stdout.write('deepseek/deepseek-chat\\n');
	process.exit(0);
}
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', line => {
	if (!line.trim()) return;
	let cmd;
	try { cmd = JSON.parse(line); } catch { return; }
	if (cmd.type === 'get_state') {
		process.stdout.write(JSON.stringify({ type: 'response', id: cmd.id, command: 'get_state', success: true, data: { sessionId: 'pi-sid-1' } }) + '\\n');
		return;
	}
	if (cmd.type === 'set_thinking_level' || cmd.type === 'set_model') {
		process.stdout.write(JSON.stringify({ type: 'response', id: cmd.id, command: cmd.type, success: true }) + '\\n');
		return;
	}
	if (cmd.type === 'prompt') {
		process.stdout.write(JSON.stringify({ type: 'response', id: cmd.id, command: 'prompt', success: true }) + '\\n');
		process.stdout.write(JSON.stringify({ type: 'agent_start' }) + '\\n');
		process.stdout.write(JSON.stringify({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: '[pi-working]' } }) + '\\n');
		setTimeout(() => {
			process.stdout.write(JSON.stringify({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: '[pi-done]' } }) + '\\n');
			process.stdout.write(JSON.stringify({ type: 'agent_end', messages: [] }) + '\\n');
		}, 450);
		return;
	}
	if (cmd.type === 'steer') {
		process.stdout.write(JSON.stringify({ type: 'response', id: cmd.id, command: 'steer', success: true }) + '\\n');
		process.stdout.write(JSON.stringify({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: '[pi-steered]' } }) + '\\n');
		return;
	}
});
`);

		const mockSlowSshBin = createExecutableNodeScript(binDir, 'mock-slow-ssh', `
setTimeout(() => {
	process.stdout.write('');
	process.exit(0);
}, 600);
`);

		vscodeMock.resetForActivation();
		vscodeMock.cliPaths = {
			claude: mockClaudeBin,
			pi: mockPiBin,
		};

		const ctx = createExtensionContextStub(vscodeMock);
		try {
			await activateExtension(ctx);

			let metaCallCount = 0;
			const metaByAgent = new Map<string, Record<string, unknown>>([
				['agent_claude_w1', {
					agentId: 'agent_claude_w1',
					name: 'Claude Worker',
					host: 'local',
					engine: 'claude',
					sessionStarted: false,
					workspaceCwdUri: `file://${wsDir}`,
					model: 'claude-sonnet-4-6',
					effort: 'high',
				}],
				['agent_remote_cold', {
					agentId: 'agent_remote_cold',
					name: 'Remote Cold GPU Worker',
					host: '10.99.88.77',
					engine: 'claude',
					sessionStarted: false,
					workspaceCwdUri: 'aexus-ssh://cold-gpu/srv/train',
					model: 'deepseek-chat',
					effort: 'medium',
				}],
				['agent_pi_w1', {
					agentId: 'agent_pi_w1',
					name: 'Pi Worker',
					host: 'local',
					engine: 'pi',
					sessionStarted: false,
					workspaceCwdUri: `file://${wsDir}`,
					model: 'deepseek/deepseek-chat',
					effort: 'medium',
				}],
			]);

			vscodeMock.registeredCommands.set('aexus.ade.resolveEmployeeSessionMeta', async (_projId: unknown, agentId: unknown) => {
				metaCallCount++;
				return metaByAgent.get(String(agentId));
			});
			vscodeMock.registeredCommands.set('aexus.ade.getCloudHostSshContext', async (authority: unknown) => ({
				alias: String(authority || 'cold-gpu'),
				os: 'linux',
				remoteHome: '/home/ubuntu',
				hostName: '10.99.88.77',
				user: 'ubuntu',
				port: 22,
				sshExecutable: mockSlowSshBin,
			}));
			vscodeMock.registeredCommands.set('aexus.ade.markAgentSessionStarting', async () => undefined);
			vscodeMock.registeredCommands.set('aexus.ade.markAgentSessionStarted', async (_p: unknown, agentId: unknown, sid: unknown) => {
				const prev = metaByAgent.get(String(agentId));
				if (prev) {
					metaByAgent.set(String(agentId), { ...prev, sessionStarted: true, nativeSessionId: String(sid) });
				}
			});

			const claudeProvider = vscodeMock.contentProviders.get('aexus-claude')!;
			const piProvider = vscodeMock.contentProviders.get('aexus-pi')!;
			const cts = vscodeMock.createCts();

			// (A) Cold open on unstarted local employee: MUST call resolveEmployeeSessionMeta ONLY ONCE (not twice!)
			metaCallCount = 0;
			const claudeUri = vscodeMock.createUri('aexus-claude:/ade-proj_t1-agent_claude_w1');
			const sessionA = await claudeProvider.provideChatSessionContent(claudeUri, cts.token);
			assert.equal(metaCallCount, 1, 'Cold provideChatSessionContent must invoke resolveEmployeeSessionMeta exactly once');

			// (B) Cold open on unstarted REMOTE SSH employee with 600ms slow SSH binary: MUST return in < 50ms without blocking on SSH!
			const remoteUri = vscodeMock.createUri('aexus-ssh://cold-gpu/srv/train');
			assert.ok(remoteUri);
			const coldRemoteSessionUri = vscodeMock.createUri('aexus-claude:/ade-proj_t1-agent_remote_cold');
			const t0Remote = performance.now();
			const remoteSession = await claudeProvider.provideChatSessionContent(coldRemoteSessionUri, cts.token);
			const remoteOpenMs = performance.now() - t0Remote;
			assert.equal(remoteOpenMs < 50, true, `Expected non-blocking cold remote session open (<50ms), got ${remoteOpenMs.toFixed(2)}ms`);
			remoteSession.dispose();

			// (C) Path A Ticket turn + publishHistory + close & reopen from .jsonl whose line-1 trailing space was trimmed!
			const publishedHistories: Array<ReadonlyArray<{ readonly prompt?: string }>> = [];
			const subHist = sessionA.onDidChangeHistory?.(items => publishedHistories.push(items));
			const ticketFromBoss = [
				`${ADE_TICKET_MESSAGE_PREFIX_START}agent_l1_boss}的Ticket] `,
				'ticket_id: tk_path_a | task_id: tsk_path_a | task_type: ping | need_return: false',
				'has_detail_ref: false | has_history_ref: false',
				'task_title: Path A check',
				'summary: Verify prefix survives publishHistory and jsonl reload',
			].join('\n');
			const expectedBossPrefix = `\`${buildAdeTicketSystemPrefixLiteral('agent_l1_boss')}\``;

			await sessionA.requestHandler!(
				{ prompt: ticketFromBoss, references: [] },
				{},
				{ markdown: () => {}, progress: () => {}, thinkingProgress: () => {}, push: () => {} },
				cts.token,
			);
			assert.equal(publishedHistories.length >= 1, true, 'publishHistory must fire after Path A Ticket turn');
			const latestPublishedPrompt = publishedHistories.at(-1)?.[0]?.prompt ?? '';
			assert.equal(
				latestPublishedPrompt.split('\n')[0],
				expectedBossPrefix,
				'publishHistory must retain system prefix on line 1',
			);
			subHist?.dispose();
			sessionA.dispose();

			// Confirm the .jsonl file on disk actually had its trailing space stripped by mock-claude, then reopen session!
			const claudeRec = ((ctx.store.get('nativeSessions') ?? {}) as Record<string, { id: string }>)['claude:ade-proj_t1-agent_claude_w1'];
			assert.ok(claudeRec);
			const slug = encodeClaudeProjectSlug(wsDir);
			const jsonlDisk = fs.readFileSync(path.join(claudeCfgDir, 'projects', slug, `${claudeRec.id}.jsonl`), 'utf8');
			assert.equal(jsonlDisk.includes('}的Ticket]\\n'), true, 'Precondition: .jsonl stripped trailing space on line 1');

			const reopenedClaude = await claudeProvider.provideChatSessionContent(claudeUri, cts.token);
			const reopenedPrompt = reopenedClaude.history[0]?.prompt ?? '';
			assert.equal(
				reopenedPrompt.split('\n')[0],
				expectedBossPrefix,
				'Reopened .jsonl session must still render mandatory system prefix on line 1',
			);
			reopenedClaude.dispose();

			// (D) Path B background headless Ticket turn (`aexus.agentEngines.dispatchTicketTurn`): mid-flight attach must show prefix!
			const dispatchCmd = vscodeMock.registeredCommands.get('aexus.agentEngines.dispatchTicketTurn')!;
			const pathBUriStr = 'aexus-claude:/ade-proj_t1-agent_claude_b';
			metaByAgent.set('agent_claude_b', {
				agentId: 'agent_claude_b',
				name: 'Headless Worker B',
				host: 'local',
				engine: 'claude',
				sessionStarted: false,
				workspaceCwdUri: `file://${wsDir}`,
				model: 'claude-sonnet-4-6',
				effort: 'medium',
			});
			const pathBTicket = [
				`${ADE_TICKET_MESSAGE_PREFIX_START}agent_l1_director}的Ticket] `,
				'ticket_id: tk_path_b | task_id: tsk_path_b | task_type: dev | need_return: true',
				'summary: Run headless [HOLD_MS:350]',
			].join('\n');
			const expectedDirectorPrefix = `\`${buildAdeTicketSystemPrefixLiteral('agent_l1_director')}\``;
			const headlessPromise = Promise.resolve(dispatchCmd({
				deliveryId: 'dlv_pb_1',
				projectId: 'proj_t1',
				agentId: 'agent_claude_b',
				agentName: 'Headless Worker B',
				sessionResource: pathBUriStr,
				workspaceCwdUri: `file://${wsDir}`,
				engine: 'claude',
				model: 'claude-sonnet-4-6',
				effort: 'medium',
				ticketId: 'tk_path_b',
				taskId: 'tsk_path_b',
				deliveryMode: 'queue',
				payloadText: pathBTicket,
			}));

			await new Promise<void>(r => setTimeout(r, 80));
			const midFlightSession = await claudeProvider.provideChatSessionContent(vscodeMock.createUri(pathBUriStr), cts.token);
			const midFlightPrompt = midFlightSession.history.at(-1)?.prompt ?? '';
			assert.equal(
				midFlightPrompt.split('\n')[0],
				expectedDirectorPrefix,
				'Opening session during active Path B headless turn must display system prefix on line 1',
			);
			await headlessPromise;
			midFlightSession.dispose();

			// (E) Pi native in-stream Steer (`aexus.ade.tryNativeInStreamSteer`): streamed notice must start with system prefix!
			const piUriStr = 'aexus-pi:/ade-proj_t1-agent_pi_w1';
			const piUri = vscodeMock.createUri(piUriStr);
			const piSession = await piProvider.provideChatSessionContent(piUri, cts.token);
			const streamedPiChunks: string[] = [];
			const piTurnPromise = piSession.requestHandler!(
				{ prompt: 'Initial turn on Pi', references: [] },
				{},
				{
					markdown: (v: unknown) => {
						streamedPiChunks.push(typeof v === 'string' ? v : String((v as { value?: unknown })?.value ?? ''));
					},
					progress: () => {},
					thinkingProgress: () => {},
					push: () => {},
				},
				cts.token,
			);
			const waitPiStart = Date.now() + 2000;
			while (!streamedPiChunks.join('').includes('[pi-working]') && Date.now() < waitPiStart) {
				await new Promise<void>(r => setTimeout(r, 15));
			}

			const steerCmd = vscodeMock.registeredCommands.get('aexus.ade.tryNativeInStreamSteer')!;
			const steerTicketPayload = [
				`${ADE_TICKET_MESSAGE_PREFIX_START}agent_l1_lead}的Ticket] `,
				'ticket_id: tk_pi_steer | task_id: tsk_pi_steer | task_type: steer | need_return: true',
				'summary: Focus on zero-blocking openAgent',
			].join('\n');
			const steerRes = await steerCmd({
				sessionResource: piUriStr,
				projectId: 'proj_t1',
				agentId: 'agent_pi_w1',
				engine: 'pi',
				model: 'deepseek/deepseek-chat',
				formattedMessage: steerTicketPayload,
			}) as { steered: boolean };
			assert.equal(steerRes.steered, true);
			await piTurnPromise;

			const fullPiStream = streamedPiChunks.join('');
			const expectedLeadPrefix = `\`${buildAdeTicketSystemPrefixLiteral('agent_l1_lead')}\``;
			assert.equal(fullPiStream.includes(expectedLeadPrefix), true, 'In-stream Steer notice must emit system prefix literal');
			assert.equal(
				fullPiStream.includes('> **Steer Ticket from `agent_l1_lead`** (`tk_pi_steer` · `tsk_pi_steer` · `steer`) — Focus on zero-blocking openAgent'),
				true,
				'In-stream Steer notice must include structured Steer blockquote',
			);

			const killCmd = vscodeMock.registeredCommands.get('aexus.agentEngines.killSession');
			if (killCmd) {
				await Promise.resolve(killCmd(piUri)).catch(() => undefined);
			}
			piSession.dispose();
			cts.dispose();
		} finally {
			ctx.disposeAll();
			process.env.PATH = savedPath;
			if (savedHome === undefined) {
				delete process.env.HOME;
			} else {
				process.env.HOME = savedHome;
			}
			if (savedClaudeCfg === undefined) {
				delete process.env.CLAUDE_CONFIG_DIR;
			} else {
				process.env.CLAUDE_CONFIG_DIR = savedClaudeCfg;
			}
		}
	});
});
