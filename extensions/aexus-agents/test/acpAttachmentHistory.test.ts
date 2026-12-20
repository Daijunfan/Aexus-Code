/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { zstdCompressSync } from 'node:zlib';
import { build } from 'esbuild';
import { addDshAttachments } from '../src/acpHistory.ts';

const root = await mkdtemp(path.join(os.tmpdir(), 'aexus-acp-images-'));
after(() => rm(root, { recursive: true, force: true }));
const shim = path.join(root, 'vscode.cjs');
await writeFile(shim, 'exports.EventEmitter = class { dispose() {} }; exports.CancellationError = Error; exports.l10n = { t: s => s };');
const outfile = path.join(root, 'adapters.cjs');
await build({
	stdin: { contents: "export * from './acp'; export * from './kilo'; export { restoreHistoryAttachments } from './extensionSessionHelpers';", resolveDir: path.resolve(import.meta.dirname, '../src') },
	alias: { vscode: shim }, platform: 'node', format: 'cjs', bundle: true, outfile,
});
const { AntigravityRuntime, ClineRuntime, DshRuntime, KiloRuntime, OpenCodeRuntime, restoreHistoryAttachments } = (await import(pathToFileURL(outfile).href)).default;
const token = { isCancellationRequested: false, onCancellationRequested: () => ({ dispose() { } }) };
const stream = { progress() { }, markdown() { } };
const session = { id: 'self-test', cwd: root };
const data = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
const image = 'data:image/png;base64,' + data;
const acpImage = { type: 'image', data, mimeType: 'image/png' };
const text = (text: string) => ({ type: 'text', text });

test('ACP sends image bytes and replays mixed chunks without merging consecutive requests', async () => {
	const filePath = path.join(root, 'pasted.png');
	await writeFile(filePath, data, 'base64');
	const engine = new AntigravityRuntime('unused', { os: 'linux' });
	const slot = { openSessions: new Set([session.id]), loadingSessions: new Set() };
	const prompts: object[][] = [];
	let notify: (packet: object) => void;
	const client = {
		onPacket(fn: typeof notify) { notify = fn; return { dispose() { } }; },
		async request(method: string, params: { prompt: object[] }) {
			if (method === 'session/prompt') { prompts.push(params.prompt); }
			if (method !== 'session/load') { return; }
			const emit = (messageId: string, content: object, sessionUpdate = 'user_message_chunk') =>
				notify({ method: 'session/update', params: { sessionId: session.id, update: { sessionUpdate, messageId, content } } });
			emit('one', prompts[0][0]);
			emit('two', prompts[1]);
			emit('two', { type: 'resource_link', uri: 'file:///C:/Demo/test%201.txt' });
			emit('two', { type: 'resource', resource: { mimeType: 'image/png', blob: data } });
			emit('two', text('文'));
			emit('answer', text('o'), 'agent_message_chunk');
			emit('answer', text('k'), 'agent_message_chunk');
		},
	};
	engine.agentCapabilities = { loadSession: true };
	engine.ensureClientSlot = async () => ({ client, slot });
	const options = { attachments: [{ kind: 'image', filePath, mimeType: 'image/png' }] };
	await engine.send(session, '', stream, token, options);
	await engine.send(session, '图', stream, token, options);
	assert.deepEqual(prompts, [[acpImage], [acpImage, text('图')]]);
	await rm(filePath);
	await assert.rejects(engine.send(session, '', stream, token, options), { code: 'ENOENT' });
	assert.deepEqual(await engine.history(session, token), [
		{ role: 'user', id: 'one', text: '', images: [image] },
		{ role: 'user', id: 'two', text: '图文', images: [image, image], files: ['C:\\Demo\\test 1.txt'] },
		{ role: 'assistant', id: 'answer', text: 'ok' },
	]);
});

test('Cline text-only ACP retains a readable path, and a native image supersedes its fallback', async t => {
	const previous = process.env.CLINE_DIR;
	process.env.CLINE_DIR = root;
	t.after(() => { if (previous === undefined) { delete process.env.CLINE_DIR; } else { process.env.CLINE_DIR = previous; } });
	const engine = new ClineRuntime('unused');
	const file = path.join(root, 'text-only.messages.json');
	const filePath = path.join(root, 'clipboard image.png');
	await writeFile(filePath, data, 'base64');
	const messages: object[] = [];
	engine.ensureClientSlot = async () => ({
		slot: { openSessions: new Set([session.id]) },
		client: {
			onPacket: () => ({ dispose() { } }),
			async request(method: string, params: { prompt: { type: string; text?: string }[] }) {
				if (method !== 'session/prompt') { return; }
				assert.deepEqual(params.prompt[0], acpImage);
				const prompt = params.prompt.filter(part => part.type === 'text').map(part => part.text).join('\n');
				assert.ok(prompt.endsWith('Attached files:\n' + filePath));
				const content: object[] = [text('<user_input>' + prompt + '</user_input>')];
				if (messages.length) { content.push({ type: 'image', mediaType: 'image/png', data }); }
				messages.push({ role: 'user', content });
				return { usage: { inputTokens: 1, outputTokens: 1 } };
			},
		},
	});
	for (const prompt of ['', '描述']) {
		await engine.send(session, prompt, stream, token, { attachments: [{ kind: 'image', filePath, mimeType: 'image/png' }] });
	}
	await writeFile(file, JSON.stringify({ messages }));
	const turns = await engine.history({ ...session, file }, token);
	assert.deepEqual(turns.map(restoreHistoryAttachments), [
		{ id: 'msg-0', role: 'user', text: '', images: [filePath], files: [] },
		{ id: 'msg-1', role: 'user', text: '描述', images: [image], files: [] },
	]);
});

test('Cline keeps empty user text with inline images and ignores tool results', async () => {
	const file = path.join(root, 'self-test.messages.json');
	const img = { type: 'image', data, mediaType: 'image/png' };
	await writeFile(file, JSON.stringify({ messages: [
		{ role: 'user', content: [text(''), img] },
		{ role: 'user', content: [{ type: 'tool_result' }, img] },
		{ role: 'user', content: [text('<user_input>查看</user_input>'), img, { type: 'file', path: '/tmp/a.md' }, text('<environment_details>hidden</environment_details>')] },
		{ role: 'assistant', content: [text('ok')] },
	] }));
	assert.deepEqual(await new ClineRuntime('unused').history({ ...session, file }, token), [
		{ role: 'user', id: 'msg-0', text: '', images: [image] },
		{ role: 'user', id: 'msg-1', text: '查看', images: [image], files: ['/tmp/a.md'] },
		{ role: 'assistant', id: 'msg-2', text: 'ok' },
	]);
});

test('Antigravity restores native media with and without a USER_REQUEST wrapper', async () => {
	const dir = path.join(root, 'brain', session.id, '.system_generated', 'logs');
	await mkdir(dir, { recursive: true });
	const source = path.join(root, '原 图.png');
	await writeFile(source, data, 'base64');
	const step = { type: 'USER_INPUT', source: 'USER_EXPLICIT', media: [{ uri: source, mime_type: 'image/png' }] };
	await writeFile(path.join(dir, 'transcript_full.jsonl'), [
		{ ...step, step_index: 1 },
		{ ...step, step_index: 2, content: '<USER_REQUEST>描述</USER_REQUEST>hidden', media: [...step.media, { uri: 'file:///tmp/test%20one.md', mime_type: 'text/plain' }] },
		{ ...step, step_index: 3, source: 'SYSTEM' },
	].map(row => JSON.stringify(row)).join('\n'));
	const engine = new AntigravityRuntime('unused');
	engine.agyHomes = () => [root];
	assert.deepEqual(await engine.history(session, token), [
		{ role: 'user', id: 'step-1', text: '', images: [source] },
		{ role: 'user', id: 'step-2', text: '描述', images: [source], files: ['/tmp/test one.md'] },
	]);
});

test('DSH resolves local immutable objects, file references and remote Windows paths', async t => {
	const previous = process.env.DSH_HOME;
	process.env.DSH_HOME = root;
	t.after(() => { if (previous === undefined) { delete process.env.DSH_HOME; } else { process.env.DSH_HOME = previous; } });
	const hash = createHash('sha256').update(data, 'base64').digest('hex');
	const attachmentId = 'sha256:' + hash;
	const dir = path.join(root, 'attachments', 'v1', 'objects', hash.slice(0, 2));
	await mkdir(dir, { recursive: true });
	await writeFile(path.join(dir, hash), data, 'base64');
	const file = path.join(root, 'session.jsonl.zstd');
	const img = { type: 'image', attachment: { attachmentId, mediaType: 'image/png' } };
	const doc = { type: 'file', attachment: { attachmentId, name: 'test.md' } };
	const row = (id: string, content: object[]) => JSON.stringify({ type: 'user/message', data: { id, source: { kind: 'user' }, content } }) + '\n';
	await writeFile(file, zstdCompressSync(row('one', [img]) + row('two', [text('test'), img, doc])));
	const docPath = path.join(root, 'attachments', 'v1', 'files', hash.slice(0, 2), hash, 'test.md');
	assert.deepEqual(await new DshRuntime('unused').history({ ...session, file }, token), [
		{ role: 'user', id: 'one', text: '', images: [image] },
		{ role: 'user', id: 'two', text: 'test', images: [image], files: [docPath] },
	]);
	const remote = { role: 'user' as const, text: '' };
	await addDshAttachments(remote, [img], 'C:\\DSH', true);
	assert.deepEqual(remote, { role: 'user', text: '', images: [path.win32.join('C:\\DSH', 'attachments', 'v1', 'objects', hash.slice(0, 2), hash)] });
});

for (const Engine of [KiloRuntime, OpenCodeRuntime]) {
	test(`${Engine.name} sends inline images and reads them after source deletion over local HTTP`, async t => {
		const engine = new Engine('unused');
		const filePath = path.join(root, engine.id + '.png');
		await writeFile(filePath, data, 'base64');
		const doc = path.join(root, 'file 1.md');
		const messages: object[] = [];
		const server = createServer(async (req, res) => {
			if (req.url?.startsWith('/event?')) { res.writeHead(200, { 'Content-Type': 'text/event-stream' }).end(); return; }
			if (!req.url?.startsWith('/session/self-test/message?')) { res.writeHead(404).end(); return; }
			if (req.method === 'POST') {
				let body = '';
				for await (const chunk of req) { body += chunk; }
				const { parts } = JSON.parse(body);
				messages.push({ info: { role: 'user', id: String(messages.length) }, parts: [...parts, { ...text('synthetic file contents'), synthetic: true }] });
				res.end(JSON.stringify({ info: { role: 'assistant' }, parts: [text('ok')] }));
			} else { res.end(JSON.stringify(messages)); }
		});
		await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
		t.after(() => { server.close(); });
		const address = server.address();
		assert.ok(address && typeof address !== 'string');
		engine.getEndpoint = async () => ({ url: 'http://127.0.0.1:' + address.port, password: '' });
		const img = { kind: 'image', mimeType: 'image/png', filePath };
		await engine.send(session, '', stream, token, { attachments: [img] });
		await engine.send(session, 'hello', stream, token, { attachments: [img, { kind: 'file', filePath: doc }] });
		await rm(filePath);
		assert.deepEqual(await engine.history(session, token), [
			{ role: 'user', id: '0', text: '', images: [image] },
			{ role: 'user', id: '1', text: 'hello', images: [image], files: [doc] },
		]);
	});
}

test('Antigravity restores the last planner model, including metadata-only turns and fixed models', async () => {
	const current = { id: 'native-session', cwd: root, lastModel: 'previous', lastThinking: 'low' };
	const dir = path.join(root, 'brain', current.id, '.system_generated', 'logs');
	await mkdir(dir, { recursive: true });
	const log = path.join(dir, 'transcript.jsonl');
	const engine = new AntigravityRuntime('unused');
	engine.agyHomes = () => [root];
	const rows = [
		{ type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-medium', content: 'ok' },
		{ type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-xhigh', content: '' },
		{ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'next', model: 'gemini-4-carbon-low' },
	];
	await writeFile(log, rows.map(row => JSON.stringify(row)).join('\n'));
	await engine.history(current, token);
	assert.equal(current.lastModel, 'gemini-4-neon');
	assert.equal(current.lastThinking, 'xhigh');
	await writeFile(log, JSON.stringify({ type: 'PLANNER_RESPONSE', model: 'gemini-pro-orchestrator' }));
	await engine.history(current, token);
	assert.equal(current.lastModel, 'gemini-pro-orchestrator');
	assert.equal(current.lastThinking, undefined);
});

test('Antigravity isolates loaded model and effort from new-session defaults and applies the new model’s own tiers', async () => {
	const engine = new AntigravityRuntime('unused', { os: 'linux' });
	const current = { ...session, lastModel: '', lastThinking: '' };
	const slot = { openSessions: new Set(), loadingSessions: new Set() };
	const availableModels = ['gemini-4-neon-high', 'gemini-4-neon-xhigh', 'gemini-4-carbon-low', 'gemini-4-carbon-medium', 'gemini-4-carbon-high'].map(modelId => ({ modelId }));
	const setup = {
		models: { currentModelId: 'gemini-4-carbon-low', availableModels },
		configOptions: [
			{ id: 'model', currentValue: 'gemini-4-carbon' },
			{ id: 'thought_level', currentValue: 'low', options: ['low', 'medium', 'high'].map(value => ({ value })) },
		],
	};
	const changes: string[] = [];
	const client = {
		onPacket() { return { dispose() { } }; },
		async request(method: string, params: { configId: string; value: string }) {
			if (method === 'session/new') { return { sessionId: 'fresh', ...setup }; }
			if (method === 'session/load') { return { ...setup, configOptions: [{ id: 'model', currentValue: 'gemini-4-carbon' }, { id: 'thought_level', currentValue: 'medium' }] }; }
			if (method === 'session/set_config_option') { changes.push(params.configId + '=' + params.value); }
		},
	};
	engine.fetchCliModels = async () => { };
	engine.agentCapabilities = { loadSession: true };
	engine.ensureClientSlot = async () => ({ slot, client });
	const caps = await engine.getRuntimeCapabilities(root);
	assert.equal(caps.defaultModel, 'gemini-4-carbon');
	assert.equal(caps.defaultThinking, 'low');
	await engine.history(current, token);
	assert.equal(current.lastModel, 'gemini-4-carbon');
	assert.equal(current.lastThinking, 'medium');
	engine.ingestSessionUpdateMetadata({ sessionUpdate: 'config_option_update', configOptions: [{ id: 'model', currentValue: 'gemini-4-neon-xhigh' }] });
	const defaults = await engine.getRuntimeCapabilities(root, current);
	assert.equal(defaults.defaultModel, 'gemini-4-carbon');
	assert.equal(defaults.defaultThinking, 'low');
	await engine.send(current, 'demo', stream, token, { model: 'gemini-4-neon', thinking: 'xhigh' });
	assert.deepEqual(changes, ['model=gemini-4-neon-xhigh', 'thought_level=xhigh']);
	engine.ingestSessionSetup({ models: { currentModelId: 'gemini-4-neon-xhigh' }, configOptions: [{ id: 'model', currentValue: 'gemini-4-neon' }] }, current);
	assert.equal(current.lastThinking, 'xhigh');
	engine.ingestSessionSetup({ models: { currentModelId: 'gemini-pro-orchestrator' } }, current);
	assert.equal(current.lastModel, 'gemini-pro-orchestrator');
	assert.equal(current.lastThinking, undefined);
});
