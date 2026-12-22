/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { after, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const cwd = await mkdtemp(path.join(tmpdir(), 'ade-thinking-vis-'));
after(() => rm(cwd, { recursive: true, force: true }));
for (const key of ['HOME', 'USERPROFILE', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'PI_CODING_AGENT_DIR', 'DSH_HOME']) {
	const previous = process.env[key];
	process.env[key] = cwd;
	after(() => {
		if (previous === undefined) {
			delete process.env[key];
		} else {
			process.env[key] = previous;
		}
	});
}

const shim = path.join(cwd, 'vscode.cjs');
await writeFile(shim, `
	exports.EventEmitter = class { fire() {} dispose() {} };
	exports.CancellationError = class extends Error {};
	exports.MarkdownString = class { constructor(v = '') { this.value = v; } };
	exports.ChatResponseMarkdownPart = class { constructor(value) { this.value = value; } };
	exports.ChatResponseThinkingProgressPart = class { constructor(value, id, metadata) { this.value = value; this.id = id; this.metadata = metadata; } };
	exports.ChatToolInvocationPart = class { constructor(toolName, toolCallId) { this.toolName = toolName; this.toolCallId = toolCallId; } };
	exports.ChatRequestTurn2 = class { constructor(prompt, command, references, participant) { this.prompt = prompt; this.references = references; this.participant = participant; } };
	exports.ChatResponseTurn2 = class { constructor(response, result, participant) { this.response = response; this.result = result; this.participant = participant; } };
	exports.window = { showQuickPick: async () => undefined };
	exports.workspace = { getConfiguration: () => ({ inspect: () => ({ globalValue: false }), get: (_, fallback) => fallback }) };
	exports.l10n = { t: (s, ...args) => s.replace(/\\{(\\d+)\\}/g, (_, i) => String(args[Number(i)] ?? '')) };
`);

const outfile = path.join(cwd, 'bundle.cjs');
await build({
	stdin: {
		contents: `
			export * from './runtime';
			export * from './claude';
			export * from './codex';
			export * from './kilo';
			export * from './acp';
			export * from './pi';
			export { toSendOptions } from './extensionSessionHelpers';
		`,
		resolveDir: path.resolve(import.meta.dirname, '../src'),
	},
	alias: { vscode: shim },
	platform: 'node',
	format: 'cjs',
	bundle: true,
	outfile,
});

const bundle = (await import(pathToFileURL(outfile).href)).default;
const vscodeMock = (await import(pathToFileURL(shim).href)).default;
const {
	ClaudeRuntime,
	CodexRuntime,
	KiloRuntime,
	DshRuntime,
	ClineRuntime,
	PiRuntime,
	createThinkingSegmentTracker,
	emitThinkingProgress,
	normalizeHistoryThinkingBlocks,
	toSendOptions,
} = bundle;

const token = { isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }) };

test('createThinkingSegmentTracker rotates IDs only after interleaved non-thinking output', () => {
	const tracker = createThinkingSegmentTracker();
	assert.equal(tracker.nextId('claude-thinking'), 'claude-thinking#0');
	assert.equal(tracker.nextId('claude-thinking'), 'claude-thinking#0');
	tracker.markInterleavedOutput();
	assert.equal(tracker.nextId('claude-thinking'), 'claude-thinking#1');
	assert.equal(tracker.nextId('claude-thinking'), 'claude-thinking#1');
	tracker.markInterleavedOutput();
	assert.equal(tracker.nextId(undefined), 'thinking#2');
});

test('wrappedStream-style Proxy calls lease.touchActivity, emitThrottledCloudRefresh, and rotates IDs across progress/markdown/push', () => {
	const emittedThinking: Array<{ text: string; id?: string }> = [];
	const pushed: unknown[] = [];
	let touchCount = 0;
	let cloudRefreshCount = 0;
	const rawStream = {
		markdown() {},
		progress() {},
		push(part: unknown) { pushed.push(part); },
		thinkingProgress(delta: { text: string; id?: string }) { emittedThinking.push(delta); },
	};
	const tracker = createThinkingSegmentTracker();
	const proxyTarget = Object.create(null);
	const wrapped = new Proxy(proxyTarget, {
		get(_dummy, prop) {
			if (prop === 'markdown') {
				return (value: string | { value: string }) => {
					const text = typeof value === 'string' ? value : value.value;
					if (text) {
						touchCount += 1;
						tracker.markInterleavedOutput();
					}
					rawStream.markdown();
				};
			}
			if (prop === 'progress') {
				return () => {
					touchCount += 1;
					cloudRefreshCount += 1;
					tracker.markInterleavedOutput();
					rawStream.progress();
				};
			}
			if (prop === 'push') {
				return (part: unknown) => {
					touchCount += 1;
					if (!(part instanceof vscodeMock.ChatResponseThinkingProgressPart)) {
						tracker.markInterleavedOutput();
					}
					rawStream.push(part);
				};
			}
			if (prop === 'thinkingProgress') {
				return (delta: { text: string; id?: string }) => {
					if (!delta?.text) { return; }
					touchCount += 1;
					cloudRefreshCount += 1;
					rawStream.thinkingProgress({ ...delta, id: tracker.nextId(delta.id) });
				};
			}
			const val = Reflect.get(rawStream, prop, rawStream);
			return typeof val === 'function' ? val.bind(rawStream) : val;
		},
	});

	emitThinkingProgress(wrapped, 'first ', 'codex-thinking');
	emitThinkingProgress(wrapped, 'chunk', 'codex-thinking');
	wrapped.progress('Running command');
	emitThinkingProgress(wrapped, 'after tool', 'codex-thinking');
	wrapped.push({ kind: 'tool' });
	emitThinkingProgress(wrapped, 'after push', 'codex-thinking');
	wrapped.markdown('partial answer');
	emitThinkingProgress(wrapped, 'after markdown', 'codex-thinking');

	assert.deepEqual(emittedThinking, [
		{ text: 'first ', id: 'codex-thinking#0' },
		{ text: 'chunk', id: 'codex-thinking#0' },
		{ text: 'after tool', id: 'codex-thinking#1' },
		{ text: 'after push', id: 'codex-thinking#2' },
		{ text: 'after markdown', id: 'codex-thinking#3' },
	]);
	assert.equal(touchCount, 8);
	assert.equal(cloudRefreshCount, 6);
	assert.equal(pushed.length, 1);
});

test('emitThinkingProgress warns instead of failing silently when host stream throws', () => {
	const warnings: unknown[][] = [];
	const origWarn = console.warn;
	console.warn = (...args: unknown[]) => { warnings.push(args); };
	try {
		emitThinkingProgress({
			markdown() {},
			progress() {},
			thinkingProgress() { throw new Error('host error'); },
		}, 'thought', 'id');
	} finally {
		console.warn = origWarn;
	}
	assert.equal(warnings.length, 1);
	assert.match(String(warnings[0]?.[0]), /failed to emit thinkingProgress/);
});

test('Codex requests reasoning summary when unset, streams deltas, and falls back to item/completed reasoning', async t => {
	const engine = new CodexRuntime('fixture');
	t.after(() => engine.dispose());
	let notify: (packet: object) => void;
	const startPayloads: Array<{ method: string; params: Record<string, unknown> }> = [];
	const session = { id: 'codex-thread-vis', cwd, provisional: true, unmaterialized: true };
	const emit = (method: string, params: object = {}) => notify({ method, params: { threadId: session.id, ...params } });
	const client = {
		onPacket(fn: typeof notify) { notify = fn; return { dispose() {} }; },
		async request(method: string, params: Record<string, unknown>) {
			startPayloads.push({ method, params });
			if (method === 'thread/start') {
				return { thread: { id: session.id, cwd } };
			}
			assert.equal(method, 'turn/start');
			const turn = { id: 'turn-1', startedAt: 1_800_000_000 };
			emit('turn/started', { turn });
			emit('item/started', { item: { id: 'r1', type: 'reasoning' } });
			emit('item/reasoning/summaryTextDelta', { itemId: 'r1', delta: 'streamed thought' });
			emit('item/completed', { item: { id: 'r1', type: 'reasoning', summary: ['duplicate summary should skip'] } });
			emit('item/started', { item: { id: 'r2', type: 'reasoning' } });
			emit('item/completed', { item: { id: 'r2', type: 'reasoning', summary: ['fallback summary'], content: [] } });
			emit('item/agentMessage/delta', { delta: 'Final reply' });
			emit('turn/completed', { turn });
			return { turn };
		},
	};
	Object.assign(engine, {
		ensureSlot: async () => ({ client, loaded: new Set(), handledRequestIds: new Set() }),
		hydrateLocalModelsCacheOnce: async () => {},
	});

	const thoughts: Array<{ text: string; id?: string }> = [];
	const md: string[] = [];
	await engine.send(session, 'Explain', {
		markdown(v: string) { md.push(v); },
		progress() {},
		thinkingProgress(delta: { text: string; id?: string }) { thoughts.push(delta); },
	}, token);

	const threadStart = startPayloads.find(p => p.method === 'thread/start');
	const turnStart = startPayloads.find(p => p.method === 'turn/start');
	assert.equal((threadStart?.params?.config as Record<string, unknown>)?.model_reasoning_summary, 'auto');
	assert.equal(turnStart?.params?.summary, 'auto');
	assert.deepEqual(thoughts.map(x => x.text), ['streamed thought', 'fallback summary']);
	assert.equal(md.join(''), 'Final reply');

	// Verify historyFromTurns extracts reasoning items onto assistant HistoryEntry.thinking
	const history = (engine as unknown as {
		historyFromTurns(turns: unknown[]): Array<{ role: string; text: string; thinking?: unknown }>;
	}).historyFromTurns([
		{
			id: 't1',
			status: 'completed',
			items: [
				{ type: 'userMessage', text: 'Hi' },
				{ type: 'reasoning', summary: ['Step 1'], content: [] },
				{ type: 'agentMessage', text: 'Hello' },
			],
		},
	]);
	assert.deepEqual(history.map(h => ({ role: h.role, text: h.text, thinking: h.thinking })), [
		{ role: 'user', text: 'Hi', thinking: undefined },
		{ role: 'assistant', text: 'Hello', thinking: ['Step 1'] },
	]);

	// Verify rollout JSONL parser extracts event_msg item_completed Reasoning with summary_text / raw_content
	const rolloutFile = path.join(cwd, 'rollout-codex-vis.jsonl');
	await writeFile(rolloutFile, [
		JSON.stringify({ type: 'session_meta', payload: { id: 'codex-rollout-1', cwd } }),
		JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'Check rollout' } }),
		JSON.stringify({ type: 'event_msg', payload: { type: 'item_completed', item: { id: 'rs-1', type: 'Reasoning', summary_text: ['Summary from rollout'], raw_content: ['Raw reasoning'] } } }),
		JSON.stringify({ type: 'event_msg', payload: { type: 'item_completed', item: { id: 'rs-2', type: 'Reasoning', summary_text: [], raw_content: ['Raw fallback reasoning'] } } }),
		JSON.stringify({ type: 'event_msg', payload: { type: 'item_completed', item: { id: 'am-1', type: 'AgentMessage', content: [{ type: 'Text', text: 'Rollout answer' }] } } }),
	].join('\n'), 'utf8');
	const rolloutHist = await engine.history({ id: 'codex-rollout-1', cwd, file: rolloutFile }, token);
	assert.deepEqual(rolloutHist.map(h => ({ role: h.role, text: h.text, thinking: h.thinking })), [
		{ role: 'user', text: 'Check rollout', thinking: undefined },
		{ role: 'assistant', text: 'Rollout answer', thinking: ['Summary from rollout', 'Raw fallback reasoning'] },
	]);
});

test('Claude emits multi-round thinking across tool calls when round 2 arrives only via assistant block', async t => {
	const engineProcessPath = path.join(cwd, 'engineProcess.js');
	await writeFile(engineProcessPath, `
		const send = obj => console.log(JSON.stringify(obj));
		require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
			if (!line.trim()) return;
			send({ type: 'system', subtype: 'init', session_id: 'claude-s1' });
			send({ type: 'stream_event', event: { type: 'message_start' } });
			send({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 'round 1 thought' } } });
			send({ type: 'assistant', message: { id: 'm1', content: [{ type: 'thinking', thinking: 'round 1 thought' }, { type: 'tool_use', id: 'tu1', name: 'Read', input: { file_path: 'a.ts' } }] } });
			send({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu1', content: 'ok' }] } });
			send({ type: 'assistant', message: { id: 'm2', content: [{ type: 'thinking', thinking: 'round 2 fallback thought' }, { type: 'text', text: 'Done!' }] } });
			send({ type: 'result', subtype: 'success', is_error: false, result: 'Done!' });
			process.stdin.destroy();
		});
	`, 'utf8');

	const engine = new ClaudeRuntime('fixture');
	t.after(() => engine.dispose());
	const thoughts: string[] = [];
	const progress: string[] = [];
	const md: string[] = [];
	const session = { id: 'claude-s1', cwd, provisional: true, unmaterialized: true };
	await engine.send(session, 'Check a.ts', {
		markdown(v: string) { md.push(v); },
		progress(v: string) { progress.push(v); },
		thinkingProgress(d: { text: string }) { thoughts.push(d.text); },
	}, token);

	assert.deepEqual(thoughts, ['round 1 thought', 'round 2 fallback thought']);
	assert.equal(progress.length >= 1, true);
	assert.equal(md.join(''), 'Done!');

	const transcript = [
		JSON.stringify({ uuid: 'u1', type: 'user', message: { content: [{ type: 'text', text: 'Q' }] } }),
		JSON.stringify({ uuid: 'a1', type: 'assistant', message: { content: [{ type: 'thinking', thinking: 'Reasoning trace' }, { type: 'text', text: 'Answer' }] } }),
	];
	const parsed = await (engine as unknown as {
		parseTranscriptLines(lines: Iterable<string>, tok: typeof token): Promise<Array<{ role: string; text: string; thinking?: unknown }>>;
	}).parseTranscriptLines(transcript, token);
	assert.deepEqual(parsed.map(p => ({ role: p.role, text: p.text, thinking: p.thinking })), [
		{ role: 'user', text: 'Q', thinking: undefined },
		{ role: 'assistant', text: 'Answer', thinking: ['Reasoning trace'] },
	]);
});

test('Kilo emitReasoningDelta triggers work.progress() and history preserves reasoning parts', async t => {
	let sse: ServerResponse | undefined;
	let done: ServerResponse | undefined;
	const server = createServer((req, res) => {
		if (req.url?.startsWith('/event?')) {
			res.writeHead(200, { 'Content-Type': 'text/event-stream' }).flushHeaders();
			sse = res;
			return;
		}
		if (req.url?.startsWith('/session/k1/message') && req.method === 'GET') {
			res.writeHead(200, { 'Content-Type': 'application/json' });
			res.end(JSON.stringify([
				{ info: { id: 'u1', role: 'user' }, parts: [{ type: 'text', text: 'Hello' }] },
				{ info: { id: 'a1', role: 'assistant' }, parts: [{ type: 'reasoning', text: 'Kilo plan' }, { type: 'text', text: 'Hi' }] },
			]));
			return;
		}
		if (req.url?.startsWith('/session/k1/message') && req.method === 'POST') {
			done = res;
			sse?.write(`data: ${JSON.stringify({ type: 'message.updated', properties: { sessionID: 'k1', info: { id: 'a1', role: 'assistant' } } })}\n\n`);
			sse?.write(`data: ${JSON.stringify({ type: 'message.part.delta', properties: { sessionID: 'k1', messageID: 'a1', partID: 'r1', field: 'text', partType: 'reasoning', delta: 'delta-thought' } })}\n\n`);
			sse?.write(`data: ${JSON.stringify({ type: 'message.part.updated', properties: { part: { id: 'r1', sessionID: 'k1', messageID: 'a1', type: 'reasoning', text: 'delta-thought' } } })}\n\n`);
			sse?.write(`data: ${JSON.stringify({ type: 'message.part.updated', properties: { part: { id: 't1', sessionID: 'k1', messageID: 'a1', type: 'text' } } })}\n\n`);
			sse?.write(`data: ${JSON.stringify({ type: 'message.part.delta', properties: { sessionID: 'k1', messageID: 'a1', partID: 't1', field: 'text', delta: 'done' } })}\n\n`);
			return;
		}
		res.writeHead(404).end();
	});
	await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
	t.after(() => { server.close(); server.closeAllConnections(); });
	const address = server.address();
	assert.ok(address && typeof address === 'object');
	const endpoint = `http://127.0.0.1:${address.port}`;

	const engine = new KiloRuntime('fixture');
	t.after(() => engine.dispose());
	Object.assign(engine, { getEndpoint: async () => ({ url: endpoint, password: '' }) });

	let workProgressCount = 0;
	const thoughts: string[] = [];
	const sendOpts = toSendOptions('aexus-kilo', {}, {
		timeoutMs: 5000,
		onWorkProgress: () => { workProgressCount += 1; },
	});
	await engine.send({ id: 'k1', cwd }, 'Prompt', {
		markdown() {
			done?.end(JSON.stringify({ info: { id: 'a1', role: 'assistant' }, parts: [] }));
		},
		progress() {},
		thinkingProgress(d: { text: string }) { thoughts.push(d.text); },
	}, token, sendOpts);

	assert.deepEqual(thoughts, ['delta-thought']);
	assert.equal(workProgressCount >= 1, true);

	const hist = await engine.history({ id: 'k1', cwd }, token);
	assert.deepEqual(hist.map(h => ({ role: h.role, text: h.text, thinking: h.thinking })), [
		{ role: 'user', text: 'Hello', thinking: undefined },
		{ role: 'assistant', text: 'Hi', thinking: ['Kilo plan'] },
	]);
});

test('Pi, DSH, and Cline history parsers preserve thinking blocks and normalizeHistoryThinkingBlocks normalizes values', async t => {
	assert.deepEqual(normalizeHistoryThinkingBlocks('single'), ['single']);
	assert.deepEqual(normalizeHistoryThinkingBlocks(['a', '  ', 'b']), ['a', 'b']);

	const piDir = path.join(cwd, 'sessions', '--test--');
	await mkdir(piDir, { recursive: true });
	const piFile = path.join(piDir, 'pi-1.jsonl');
	await writeFile(piFile, [
		JSON.stringify({ type: 'session', id: 'pi-1', cwd }),
		JSON.stringify({ type: 'message', id: 'm1', message: { role: 'user', content: 'Hi' } }),
		JSON.stringify({ type: 'message', id: 'm2', message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'Pi thought' }, { type: 'text', text: 'Pi reply' }] } }),
	].join('\n'), 'utf8');
	const piEngine = new PiRuntime('fixture');
	t.after(() => piEngine.dispose());
	const piHist = await piEngine.history({ id: 'pi-1', cwd, file: piFile }, token);
	assert.deepEqual(piHist.map(h => ({ role: h.role, text: h.text, thinking: h.thinking })), [
		{ role: 'user', text: 'Hi', thinking: undefined },
		{ role: 'assistant', text: 'Pi reply', thinking: ['Pi thought'] },
	]);

	const dshDir = path.join(cwd, 'sessions', 'slug', 'dsh-1');
	await mkdir(dshDir, { recursive: true });
	const dshFile = path.join(dshDir, 'log.jsonl');
	await writeFile(dshFile, [
		JSON.stringify({ type: 'user/message', data: { id: 'u1', source: { kind: 'user' }, content: [{ type: 'text', text: 'Hi DSH' }] } }),
		JSON.stringify({ type: 'assistant/message', data: { id: 'a1', content: [{ type: 'thinking', thinking: 'DSH thought' }, { type: 'text', text: 'DSH reply' }] } }),
	].join('\n'), 'utf8');
	const dshEngine = new DshRuntime('fixture');
	t.after(() => dshEngine.dispose());
	const dshHist = await dshEngine.history({ id: 'dsh-1', cwd, file: dshFile }, token);
	assert.deepEqual(dshHist.map(h => ({ role: h.role, text: h.text, thinking: h.thinking })), [
		{ role: 'user', text: 'Hi DSH', thinking: undefined },
		{ role: 'assistant', text: 'DSH reply', thinking: ['DSH thought'] },
	]);

	const clineDir = path.join(cwd, '.cline', 'data', 'sessions', 'cline-1');
	await mkdir(clineDir, { recursive: true });
	const clineFile = path.join(clineDir, 'cline-1.messages.json');
	await writeFile(clineFile, JSON.stringify([
		{ role: 'user', content: [{ type: 'text', text: '<user_input>Hi Cline</user_input>' }] },
		{ role: 'assistant', content: [{ type: 'thinking', thinking: 'Cline thought' }, { type: 'text', text: 'Cline reply' }] },
	]), 'utf8');
	const clineEngine = new ClineRuntime('fixture');
	t.after(() => clineEngine.dispose());
	const clineHist = await clineEngine.history({ id: 'cline-1', cwd, file: clineFile }, token);
	assert.deepEqual(clineHist.map(h => ({ role: h.role, text: h.text, thinking: h.thinking })), [
		{ role: 'user', text: 'Hi Cline', thinking: undefined },
		{ role: 'assistant', text: 'Cline reply', thinking: ['Cline thought'] },
	]);
});
