/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { after, test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const cwd = await mkdtemp(path.join(tmpdir(), 'ade-turn-work-'));
after(async () => {
	if (process.platform === 'win32') { await new Promise(resolve => setTimeout(resolve, 150)); }
	await rm(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});
for (const key of ['HOME', 'USERPROFILE', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'PI_CODING_AGENT_DIR']) {
	const previous = process.env[key];
	process.env[key] = cwd;
	after(() => { if (previous === undefined) { delete process.env[key]; } else { process.env[key] = previous; } });
}
const shim = path.join(cwd, 'vscode.cjs');
await writeFile(shim, `
	exports.EventEmitter = class { fire() {} dispose() {} };
	exports.CancellationError = class extends Error {};
	exports.window = { showQuickPick: async () => undefined };
	exports.workspace = { getConfiguration: () => ({ inspect: () => ({ globalValue: false }), get: (_, fallback) => fallback }) };
	exports.l10n = { t: s => s };
`);
const outfile = path.join(cwd, 'engines.cjs');
await build({
	stdin: {
		contents: "export * from './acp'; export * from './codex'; export * from './kilo'; export * from './claude'; export * from './pi'; export { toSendOptions } from './extensionSessionHelpers';",
		resolveDir: path.resolve(import.meta.dirname, '../src'),
	},
	alias: { vscode: shim }, platform: 'node', format: 'cjs', bundle: true, outfile,
});
const { AntigravityRuntime, DshRuntime, ClineRuntime, CodexRuntime, KiloRuntime, OpenCodeRuntime, ClaudeRuntime, PiRuntime, toSendOptions } = (await import(pathToFileURL(outfile).href)).default;
const token = { isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }) };
const stream = { markdown() {}, progress() {} };
const session = { id: 'test', cwd };

function track(engine: string) {
	const work: string[] = [];
	const waits: string[] = [];
	let packets = 0;
	const options = toSendOptions('aexus-' + engine, {}, {
		timeoutMs: 5000,
		onStreamActivity: () => packets++,
		onWorkProgress: () => work.push('work'),
		onWorkPaused: () => work.push('pause'),
		onExternalWaitStart: () => waits.push('+'),
		onExternalWaitEnd: () => waits.push('-'),
	});
	return { work, waits, options, get packets() { return packets; } };
}

test('Codex reports only native plan, turn start and active goal patches from the current thread', async t => {
	const engine = new CodexRuntime('fixture');
	t.after(() => engine.dispose());
	const patches: object[] = [];
	let notify: (packet: object) => void;
	const emit = (method: string, params: object = {}) => notify({ method, params: { threadId: session.id, ...params } });
	const client = {
		onPacket(fn: typeof notify) { notify = fn; return { dispose() {} }; },
		async request(method: string) {
			assert.equal(method, 'turn/start');
			const turn = { id: 'turn', startedAt: 1_800_000_000 };
			emit('turn/started', { turn });
			emit('thread/goal/updated', { turnId: null, goal: { objective: 'Ship', status: 'active' } });
			emit('turn/plan/updated', { threadId: 'child', plan: [] });
			emit('turn/plan/updated', { turnId: turn.id, explanation: 'private', plan: [{ step: 'Build', status: 'inProgress' }] });
			emit('item/plan/delta', { delta: 'private' });
			emit('thread/goal/updated', { goal: { objective: 'Ship', status: 'paused' } });
			emit('thread/goal/cleared');
			emit('turn/completed', { turn });
			return { turn };
		},
	};
	engine.ensureSlot = async () => ({ client, handledRequestIds: new Set(), loaded: new Set([session.id]) });
	await engine.send({ ...session }, 'prompt', stream, token, { onSessionProgress: (patch: object) => patches.push(patch) });
	assert.deepEqual(patches, [
		{ startedAt: 1_800_000_000_000 }, { goal: 'Ship' },
		{ focus: 'Build', steps: [{ title: 'Build', status: 'in_progress' }] },
		{ goal: undefined }, { goal: undefined },
	]);
});

test('Codex separates dispatch, child waits and approvals from reasoning, execution and assistant output', async t => {
	const engine = new CodexRuntime('fixture');
	t.after(() => engine.dispose());
	const log = track(engine.id);
	let notify: (packet: object) => void;
	const emit = (method: string, params: object = {}) => notify({ method, params: { threadId: session.id, ...params } });
	const client = {
		onPacket(fn: typeof notify) { notify = fn; return { dispose() {} }; },
		write() {},
		async request(method: string) {
			assert.equal(method, 'turn/start');
			emit('turn/started');
			emit('item/started', { item: { type: 'userMessage' } });
			emit('thread/tokenUsage/updated');
			emit('item/agentMessage/delta', { threadId: 'other', delta: 'other' });
			emit('item/agentMessage/delta', { delta: '' });
			assert.equal(log.packets, 4);
			assert.deepEqual(log.work, []);
			emit('item/reasoning/textDelta', { delta: 'thinking' });
			const item = { type: 'commandExecution', id: 'cmd', status: 'inProgress' };
			emit('item/started', { item });
			emit('item/commandExecution/outputDelta', { delta: 'output' });
			emit('item/completed', { item: { ...item, status: 'completed' } });
			emit('item/started', { item: { type: 'collabAgentToolCall', id: 'child', tool: 'wait' } });
			notify({ id: 10, method: 'item/commandExecution/requestApproval', params: { threadId: session.id } });
			emit('item/commandExecution/outputDelta', { delta: 'during approval' });
			await setImmediate();
			assert.deepEqual(log.work, ['work', 'work', 'work', 'work', 'pause', 'pause']);
			emit('item/completed', { item: { type: 'collabAgentToolCall', id: 'child', tool: 'wait' } });
			emit('item/agentMessage/delta', { delta: 'ok' });
			emit('turn/completed', { turn: { id: 'turn' } });
			return { turn: { id: 'turn' } };
		},
	};
	engine.ensureSlot = async () => ({ client, handledRequestIds: new Set(), loaded: new Set([session.id]) });
	await engine.send({ ...session }, 'prompt', stream, token, log.options);
	assert.deepEqual(log.work, ['work', 'work', 'work', 'work', 'pause', 'pause', 'work']);
	assert.deepEqual(log.waits, ['+', '-', '+', '+', '-', '-']);
});

for (const Engine of [AntigravityRuntime, ClineRuntime, DshRuntime]) {
	test(Engine.name + ' ignores history, metadata and pending calls, then reports live chunks and execution', async t => {
		const engine = new Engine('fixture', { os: 'linux' });
		t.after(() => engine.dispose());
		const log = track(engine.id);
		const slot = { openSessions: new Set([session.id]), loadingSessions: new Set<string>(), handledRequestIds: new Set() };
		let notify: (packet: object) => void;
		const emit = (sessionUpdate: string, data: object) => notify({ method: 'session/update', params: { sessionId: session.id, update: { sessionUpdate, ...data } } });
		const client = {
			onPacket(fn: typeof notify) { notify = fn; return { dispose() {} }; },
			write() {},
			async request(method: string) {
				if (method !== 'session/prompt') { return; }
				slot.loadingSessions.add(session.id);
				emit('agent_message_chunk', { text: 'old' });
				slot.loadingSessions.clear();
				emit('user_message_chunk', { text: 'user' });
				emit('session_info_update', { title: 'title' });
				emit('agent_message_chunk', { text: '' });
				assert.deepEqual(log.work, []);
				emit('agent_thought_chunk', { text: 'thinking' });
				emit('tool_call', { status: 'pending' });
				notify({ id: 1, method: 'elicitation/create', params: { sessionId: session.id } });
				emit('tool_call_update', { status: 'in_progress' });
				await setImmediate();
				assert.deepEqual(log.work, ['work', 'pause', 'pause']);
				emit('tool_call_update', { status: 'in_progress' });
				emit('agent_message_chunk', { text: 'reply' });
				return { usage: { inputTokens: 1, outputTokens: 1 } };
			},
		};
		engine.ensureClientSlot = async () => ({ client, slot });
		await engine.send({ ...session }, 'prompt', stream, token, log.options);
		assert.deepEqual(log.work, ['work', 'pause', 'pause', 'work', 'work']);
		assert.deepEqual(log.waits, ['+', '-']);
	});
}

for (const Engine of [KiloRuntime, OpenCodeRuntime]) {
	test(Engine.name + ' ignores initial progress, busy, user echo and duplicate tool snapshots over SSE', async t => {
		const engine = new Engine('fixture');
		t.after(() => engine.dispose());
		const log = track(engine.id);
		let events: ServerResponse;
		let done: ServerResponse;
		const server = createServer((req, res) => {
			if (req.url?.startsWith('/event?')) {
				events = res;
				events.writeHead(200, { 'Content-Type': 'text/event-stream' }).flushHeaders();
				return;
			}
			if (!req.url?.startsWith('/session/test/message?')) { res.writeHead(404).end(); return; }
			done = res;
			const emit = (type: string, data: object) => events.write('data: ' + JSON.stringify({ type, properties: { sessionID: session.id, ...data } }) + '\n\n');
			emit('session.status', { status: { type: 'busy' } });
			emit('message.updated', { info: { id: 'u', role: 'user' } });
			emit('message.part.updated', { part: { id: 'user', messageID: 'u', type: 'text', text: 'prompt' } });
			emit('message.updated', { info: { id: 'a', role: 'assistant' } });
			emit('message.part.updated', { part: { id: 'reason', messageID: 'a', type: 'reasoning', text: 'thinking' } });
			const tool = (status: string) => emit('message.part.updated', { part: { id: 'tool', messageID: 'a', type: 'tool', tool: 'read', state: { status } } });
			tool('pending');
			tool('running');
			tool('running');
			tool('completed');
			tool('completed');
			emit('session.status', { status: { type: 'retry' } });
			emit('message.part.updated', { part: { id: 'txt', messageID: 'a', type: 'text' } });
			emit('message.part.delta', { messageID: 'a', partID: 'txt', field: 'text', delta: 'reply' });
		});
		await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
		t.after(() => { server.close(); server.closeAllConnections(); });
		const address = server.address();
		assert.ok(address && typeof address === 'object');
		engine.getEndpoint = async () => ({ url: 'http://127.0.0.1:' + address.port, password: '' });
		await engine.send({ ...session }, 'prompt', { ...stream, markdown() {
			done.end(JSON.stringify({ info: { id: 'a', role: 'assistant' }, parts: [] }));
		} }, token, log.options);
		assert.deepEqual(log.work, ['work', 'pause', 'work', 'work', 'pause', 'work']);
		assert.ok(log.packets > log.work.length);
	});
}

await writeFile(path.join(cwd, 'engineProcess.js'), `
	process.on('message', msg => { if (msg && msg.type === 'terminate') { process.exit(0); } });
	process.on('disconnect', () => process.exit(0));
	process.channel?.unref();
	const send = obj => console.log(JSON.stringify(obj));
	require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
		const packet = JSON.parse(line);
		if (packet.type === 'user') {
			send({ type: 'system', subtype: 'init' });
			send({ type: 'tool_progress', heartbeat: true });
			send({ type: 'stream_event', event: { type: 'message_start' } });
			send({ type: 'stream_event', event: { delta: { type: 'thinking_delta', thinking: 'thinking' } } });
			send({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't', name: 'Read' }] } });
			send({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't' }] } });
			send({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'a', name: 'Agent' }] } });
			send({ type: 'assistant', parent_tool_use_id: 'a', message: { content: 'child' } });
			send({ type: 'system', subtype: 'api_retry' });
			send({ type: 'stream_event', event: { delta: { type: 'text_delta', text: 'reply' } } });
			send({ type: 'result', subtype: 'success', result: 'reply' });
			process.stdin.destroy();
		} else {
			send({ type: 'response', command: packet.type, id: packet.id, success: true, data: {} });
			if (packet.type !== 'prompt') { return; }
			send({ type: 'agent_start' });
			send({ type: 'turn_start' });
			send({ type: 'message_start' });
			send({ type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', delta: 'thinking' } });
			send({ type: 'tool_execution_start', toolName: 'read' });
			send({ type: 'tool_execution_update', partialResult: { content: 'data' } });
			send({ type: 'tool_execution_end' });
			send({ type: 'auto_retry_start' });
			send({ type: 'auto_retry_end', success: true });
			send({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'reply' } });
			send({ type: 'agent_end', messages: [] });
			send({ type: 'agent_settled' });
		}
	});
`);

for (const Engine of [ClaudeRuntime, PiRuntime]) {
	test(Engine.name + ' distinguishes live work from initialization, child output and retry waits', async t => {
		const engine = new Engine('fixture');
		t.after(() => engine.dispose());
		const log = track(engine.id);
		await engine.send({ ...await engine.create(cwd), file: path.join(cwd, engine.id + '.jsonl') }, 'prompt', stream, token, log.options);
		const claude = Engine === ClaudeRuntime;
		assert.deepEqual(log.work, claude ? ['work', 'work', 'pause', 'pause', 'work'] : ['work', 'work', 'work', 'pause', 'work']);
		assert.deepEqual(log.waits, claude ? ['+', '-', '+', '-'] : ['+', '-']);
		assert.ok(log.packets > log.work.length);
	});
}
