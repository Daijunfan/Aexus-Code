/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'node:assert/strict';
import { appendFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { OtherLiveSessions } from '../src/otherLiveSessions.ts';
import { STALE_MS } from '../src/sessionActivity.ts';

async function setup(t: TestContext) {
	const root = await mkdtemp(path.join(os.tmpdir(), 'ade-other-live-'));
	const live = new OtherLiveSessions();
	const dirs = { CLAUDE_CONFIG_DIR: 'claude', PI_CODING_AGENT_DIR: 'pi', XDG_DATA_HOME: 'data' };
	for (const [key, dir] of Object.entries(dirs)) {
		const previous = process.env[key];
		process.env[key] = path.join(root, dir);
		t.after(() => { if (previous === undefined) { delete process.env[key]; } else { process.env[key] = previous; } });
	}
	const cleanups: Array<() => void> = [];
	t.after(async () => {
		for (const cleanup of cleanups.splice(0)) { cleanup(); }
		live.dispose();
		await rm(root, { force: true, recursive: true, maxRetries: 10, retryDelay: 50 });
	});
	const states = async () => Object.fromEntries((await live.active()).map(s => [s.id, s.activity]));
	return { root, states, live, cleanups };
}

function event(type: string, message: object, age = 0) {
	return JSON.stringify({ type, message, timestamp: new Date(Date.now() - age).toISOString() }) + '\n';
}

test('Claude requires work after submission, respects permission waits and removes finished or interrupted turns', async t => {
	const { root, states } = await setup(t);
	const pidDir = path.join(root, 'claude', 'sessions');
	const dir = path.join(root, 'claude', 'projects', '-demo');
	await mkdir(pidDir, { recursive: true });
	await mkdir(dir, { recursive: true });
	const file = path.join(dir, 'test.jsonl');
	const registration = (status: string) => writeFile(path.join(pidDir, process.pid + '.json'), JSON.stringify({
		sessionId: 'test', pid: process.pid, cwd: '/demo', startedAt: Date.now() - 120_000, statusUpdatedAt: Date.now() - 60_000, status,
	}));
	await registration('busy');
	assert.deepEqual(await states(), { test: 'waiting' });
	await writeFile(file, event('user', { role: 'user', content: 'prompt' }));
	assert.deepEqual(await states(), { test: 'waiting' });
	await appendFile(file, event('assistant', { content: [{ type: 'thinking' }] }));
	assert.deepEqual(await states(), { test: 'running' });
	await registration('waiting');
	assert.deepEqual(await states(), { test: 'waiting' });
	await registration('busy');
	await appendFile(file, event('assistant', { stop_reason: 'tool_use', content: [{ type: 'tool_use', name: 'AskUserQuestion' }] }));
	assert.deepEqual(await states(), { test: 'waiting' });
	for (const [name, input, state] of [
		['ExitPlanMode', {}, 'waiting'], ['Agent', {}, 'waiting'], ['Agent', { run_in_background: true }, 'running'],
		['TaskOutput', {}, 'waiting'], ['TaskOutput', { block: false }, 'running'],
	] as const) {
		await appendFile(file, event('assistant', { stop_reason: 'tool_use', content: [{ type: 'tool_use', name, input }] }));
		assert.deepEqual(await states(), { test: state });
	}
	await appendFile(file, JSON.stringify({ type: 'system', subtype: 'api_retry', timestamp: new Date().toISOString() }) + '\n');
	assert.deepEqual(await states(), { test: 'waiting' });
	await appendFile(file, event('user', { content: [{ type: 'tool_result' }] }));
	assert.deepEqual(await states(), { test: 'running' });
	await appendFile(file, event('assistant', { stop_reason: 'end_turn' }) + event('api-request-blob', { content: [{ type: 'tool_use' }] }));
	assert.deepEqual(await states(), {});
	await appendFile(file, event('user', { content: '[Request interrupted by user]' }));
	assert.deepEqual(await states(), {});
	await appendFile(file, event('assistant', { content: [{ type: 'thinking' }] }, 25_000) + event('api-request', {}));
	assert.deepEqual(await states(), { test: 'running' }, 'busy Claude can reason silently');
	await registration('idle');
	assert.deepEqual(await states(), {});
});

test('Claude tracks verified sidechains independently of a waiting parent and notices sidecar completion', async t => {
	const { root, live, states } = await setup(t);
	const pidDir = path.join(root, 'claude', 'sessions');
	const project = path.join(root, 'claude', 'projects', '-demo');
	const dir = path.join(project, 'parent', 'subagents');
	await mkdir(pidDir, { recursive: true });
	await mkdir(dir, { recursive: true });
	await writeFile(path.join(pidDir, process.pid + '.json'), JSON.stringify({
		sessionId: 'parent', pid: process.pid, cwd: '/demo', status: 'busy', statusUpdatedAt: Date.now() - 60_000,
	}));
	const sidechain = (agentId: string, message: object, fields = {}) => JSON.stringify({
		type: 'assistant', message, timestamp: new Date().toISOString(), sessionId: 'parent', agentId, cwd: '/demo', isSidechain: true, ...fields,
	}) + '\n';
	const working = { model: 'test-model', content: [{ type: 'thinking' }] };
	const file = path.join(dir, 'agent-a.jsonl');
	await writeFile(path.join(project, 'parent.jsonl'), event('assistant', { content: [{ type: 'tool_use', name: 'Agent' }] }) + sidechain('a', working));
	await writeFile(file, sidechain('a', working));
	await writeFile(path.join(dir, 'agent-a.meta.json'), JSON.stringify({ agentType: 'Explore' }));
	await writeFile(path.join(dir, 'agent-b.jsonl'), sidechain('b', working, { sessionId: 'unrelated' }));
	await writeFile(path.join(dir, 'agent-c.jsonl'), sidechain('a', working));
	await writeFile(path.join(dir, 'agent-d.jsonl'), sidechain('d', working, { isSidechain: false }));
	await writeFile(path.join(dir, 'agent-e.jsonl'), sidechain('e', working, { timestamp: new Date(Date.now() - STALE_MS - 1).toISOString() }));
	assert.deepEqual(await states(), { parent: 'waiting', 'parent/a': 'running' });
	const child = (await live.active()).find(s => s.id === 'parent/a')!;
	assert.deepEqual([child.parentId, child.model, child.agentName, child.readOnly, child.file], ['parent', 'test-model', 'Explore', true, file]);
	await appendFile(file, sidechain('a', { content: [{ type: 'tool_use', name: 'AskUserQuestion' }] }));
	const nested = path.join(dir, 'agent-sub.meta.json');
	await writeFile(nested, JSON.stringify({ parentAgentId: 'a' }));
	await writeFile(path.join(dir, 'agent-sub.jsonl'), sidechain('sub', working));
	assert.deepEqual(await states(), { parent: 'waiting', 'parent/a': 'waiting', 'parent/sub': 'running' });
	assert.equal((await live.active()).find(s => s.id === 'parent/sub')?.parentId, 'parent/a');
	await writeFile(nested, JSON.stringify({ parentAgentId: 'a', finished: true }));
	await appendFile(file, sidechain('a', { stop_reason: 'end_turn' }));
	assert.deepEqual(await states(), { parent: 'waiting' });
});

test('Pi preserves a quiet open turn, expires stale files and removes terminal turns', async t => {
	const { root, states } = await setup(t);
	const dir = path.join(root, 'pi', 'sessions', '--demo--');
	await mkdir(dir, { recursive: true });
	const file = path.join(dir, 'turn.jsonl');
	const header = JSON.stringify({ type: 'session', id: 'pi', cwd: '/demo', timestamp: new Date().toISOString() }) + '\n';
	const message = (role: string, stopReason?: string) => event('message', { role, stopReason });
	await writeFile(file, header + event('custom', { data: 'x'.repeat(160 * 1024) }) + message('user'));
	assert.deepEqual(await states(), { pi: 'waiting' });
	const change = async (line: string, expected: object) => {
		await appendFile(file, line);
		for (let i = 0; i < 100; i++) {
			await delay(20);
			const result = await states();
			if (JSON.stringify(result) === JSON.stringify(expected)) { return; }
		}
		assert.deepEqual(await states(), expected);
	};
	await change(message('assistant', 'toolUse'), { pi: 'running' });
	t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
	t.mock.timers.tick(60_000);
	assert.deepEqual(await states(), { pi: 'running' });
	await change(message('assistant', 'aborted'), {});
	await change(message('toolResult'), { pi: 'running' });
	await change(message('assistant', 'stop'), {});
	await change(message('user'), { pi: 'waiting' });
	await change(message('assistant', 'error'), {});
	await change(message('assistant', 'toolUse'), { pi: 'running' });
	t.mock.timers.tick(STALE_MS + 1);
	assert.deepEqual(await states(), {});
});

for (const engine of ['kilo', 'opencode']) {
	test(engine + ' uses the newest unfinished message per session and only treats assistant parts as work', async t => {
		const { root, states, live, cleanups } = await setup(t);
		const dir = path.join(root, 'data', engine);
		await mkdir(dir, { recursive: true });
		const db = new DatabaseSync(path.join(dir, engine + '.db'));
		cleanups.push(() => db.close());
		db.exec(`
			CREATE TABLE session (id TEXT, directory TEXT, title TEXT, time_created INTEGER, time_updated INTEGER, parent_id TEXT, time_archived INTEGER);
			CREATE TABLE message (id TEXT, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);
			CREATE TABLE part (id TEXT, message_id TEXT, time_updated INTEGER, data TEXT);
		`);
		const now = Date.now();
		const add = (id: string, message: object, part?: object, age = 0) => {
			db.prepare('INSERT INTO session VALUES (?, ?, ?, ?, ?, NULL, NULL)').run(id, '/demo', id, now, now);
			db.prepare('INSERT INTO message VALUES (?, ?, ?, ?, ?)').run(id, id, now, now, JSON.stringify(message));
			if (part) { db.prepare('INSERT INTO part VALUES (?, ?, ?, ?)').run(id, id, now - age, JSON.stringify(part)); }
		};
		const assistant = { role: 'assistant' };
		const reasoning = { type: 'reasoning' };
		add('submitted', { role: 'user' }, { type: 'text' });
		add('started', assistant, { type: 'step-start' });
		add('working', assistant, reasoning);
		add('quiet', assistant, reasoning, 60_000);
		add('tool', assistant, { type: 'tool', tool: 'bash', state: { status: 'running' } });
		add('approval', assistant, { type: 'tool', tool: 'bash', state: { status: 'pending' } });
		add('ask', assistant, { type: 'tool', tool: 'question', state: { status: 'running' } });
		add('childWait', assistant, { type: 'tool', tool: 'task', state: { status: 'running' } });
		add('done', { ...assistant, time: { completed: now } }, reasoning);
		add('error', { ...assistant, error: { name: 'MessageAbortedError' } }, reasoning);
		add('child', { ...assistant, agent: 'explore', modelID: 'test-model' }, reasoning);
		add('childSubmitted', { role: 'user', model: { modelID: 'test-model' } }, { type: 'text' });
		add('archived', assistant, reasoning);
		db.exec("UPDATE session SET parent_id='childWait' WHERE id IN ('child', 'childSubmitted', 'done', 'error', 'archived'); UPDATE session SET time_archived=1 WHERE id='archived'");
		assert.deepEqual(await states(), {
			submitted: 'waiting', started: 'waiting', working: 'running', quiet: 'running', tool: 'running', approval: 'waiting', ask: 'waiting', childWait: 'waiting',
			child: 'running', childSubmitted: 'waiting',
		});
		const sessions = await live.active();
		const child = sessions.find(s => s.id === 'child')!;
		assert.deepEqual([child.parentId, child.agentName, child.model], ['childWait', 'explore', 'test-model']);
		assert.equal(sessions.find(s => s.id === 'childSubmitted')?.model, 'test-model');
		db.prepare('UPDATE message SET data = ? WHERE id = ?').run(JSON.stringify({ ...assistant, time: { completed: now } }), 'child');
		assert.equal((await states()).child, undefined);
		db.prepare('INSERT INTO message VALUES (?, ?, ?, ?, ?)').run('newest', 'working', now + 1, now + 1, JSON.stringify({ ...assistant, finish: 'stop' }));
		assert.equal((await states()).working, undefined);
	});
}

test('Claude live sessions overlay jsonl custom-title and custom-title.json sidecar', async t => {
	const { root, live } = await setup(t);
	const pidDir = path.join(root, 'claude', 'sessions');
	const dir = path.join(root, 'claude', 'projects', '-demo');
	await mkdir(pidDir, { recursive: true });
	await mkdir(dir, { recursive: true });
	const file = path.join(dir, 'renamed-session.jsonl');
	await writeFile(path.join(pidDir, process.pid + '.json'), JSON.stringify({
		sessionId: 'renamed-session', pid: process.pid, cwd: '/demo', name: 'Original Name',
		startedAt: Date.now() - 60_000, statusUpdatedAt: Date.now() - 10_000, status: 'busy',
	}));
	await writeFile(file,
		event('user', { role: 'user', content: 'hello' })
		+ event('assistant', { content: [{ type: 'thinking' }] })
		+ JSON.stringify({ type: 'custom-title', sessionId: 'renamed-session', customTitle: 'JSONL Title' }) + '\n',
	);

	let rows = await live.active();
	assert.equal(rows[0]?.label, 'JSONL Title');
	assert.equal(rows[0]?.customLabel, true);

	await delay(25);
	const sidecarDir = path.join(dir, 'renamed-session');
	await mkdir(sidecarDir, { recursive: true });
	await writeFile(path.join(sidecarDir, 'custom-title.json'), JSON.stringify({ customTitle: 'Sidecar Title' }));

	rows = await live.active();
	assert.equal(rows[0]?.label, 'Sidecar Title');
	assert.equal(rows[0]?.customLabel, true);
});
