/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { CodexLiveSessions } from '../src/codexLiveSessions.ts';

function event(type: string) {
	return JSON.stringify({ timestamp: new Date().toISOString(), ordinal: 1, type: 'event_msg', payload: { type } }) + '\n';
}

function spawn(parent: string, nickname: string) {
	return JSON.stringify({ subagent: { thread_spawn: { parent_thread_id: parent, agent_nickname: nickname } } });
}

function fixture(t: TestContext) {
	const home = mkdtempSync(path.join(os.tmpdir(), 'ade-codex-live-'));
	const db = new DatabaseSync(path.join(home, 'state_5.sqlite'));
	t.after(() => { db.close(); rmSync(home, { recursive: true, force: true }); });
	db.exec('CREATE TABLE threads (id TEXT, cwd TEXT, rollout_path TEXT, name TEXT, created_at INTEGER, updated_at INTEGER, archived INTEGER, source TEXT)');
	const add = (id: string, source: string, events = '', age = 0) => {
		const file = path.join(home, id + '.jsonl');
		writeFileSync(file, event('task_started') + events);
		db.prepare('INSERT INTO threads (id, cwd, rollout_path, created_at, updated_at, archived, source) VALUES (?, ?, ?, 1, unixepoch() - ?, 0, ?)')
			.run(id, '/' + id, file, age, source);
		return file;
	};
	const live = new CodexLiveSessions();
	return { db, home, add, live, active: () => live.active(home) };
}

test('a turn completed between polls updates its project time without appearing as running', async t => {
	const { add, db, active, live } = fixture(t);
	add('root', 'vscode', event('task_complete'));
	add('worker', spawn('root', 'helper'), event('task_complete'));
	assert.deepEqual(await active(), []);
	const row = db.prepare("SELECT updated_at FROM threads WHERE id = 'root'").get()!;
	assert.deepEqual([...live.recentUpdates], [['root', Number(row.updated_at) * 1000]]);
	db.exec('UPDATE threads SET archived = 1');
	await active();
	assert.equal(live.recentUpdates.size, 0);
});

function planCall(status: string) {
	const args = { explanation: 'private', plan: [{ step: '检查', status: 'completed' }, { step: '部署 🚀', status }] };
	return JSON.stringify({ type: 'response_item', timestamp: new Date().toISOString(), payload: {
		type: 'function_call', name: 'update_plan', arguments: JSON.stringify(args), call_id: 'p',
	} }) + '\n';
}

test('Codex extracts only the current native plan across blocks, cached appends and turn changes', async t => {
	const { add, active } = fixture(t);
	const output = JSON.stringify({ type: 'response_item', payload: {
		type: 'function_call_output', output: 'x'.repeat(300_000) + planCall('pending'),
	} }) + '\n';
	const file = add('root', 'vscode', planCall('in_progress') + output + event('request_user_input'));
	const [row] = await active();
	const startedAt = row.progress!.startedAt!;
	assert.ok(Math.abs(Date.now() - startedAt) < 5000);
	assert.equal(row.activity, 'waiting');
	assert.deepEqual(row.progress, {
		startedAt, focus: '部署 🚀', steps: [{ title: '检查', status: 'done' }, { title: '部署 🚀', status: 'in_progress' }],
	});
	appendFileSync(file, event('agent_message'));
	assert.deepEqual((await active())[0].progress, row.progress);
	appendFileSync(file, planCall('completed') + planCall('invalid'));
	assert.deepEqual((await active())[0].progress, {
		startedAt, focus: undefined, steps: [{ title: '检查', status: 'done' }, { title: '部署 🚀', status: 'done' }],
	});
	appendFileSync(file, event('task_complete') + event('task_started') + output);
	assert.equal((await active())[0].progress?.steps, undefined);
});

test('Codex refreshes only active objectives even if the rollout is unchanged', async t => {
	const { home, db, add, active } = fixture(t);
	add('root', 'vscode', JSON.stringify({ type: 'event_msg', payload: {
		type: 'plan_update', plan: [{ step: 'Test', status: 'pending' }],
	} }) + '\n');
	const create = "CREATE TABLE thread_goals(thread_id TEXT PRIMARY KEY, status TEXT, objective TEXT)";
	db.exec(create + "; INSERT INTO thread_goals VALUES ('root', 'active', 'legacy')");
	assert.equal((await active())[0].progress?.goal, 'legacy');
	const goals = new DatabaseSync(path.join(home, 'goals_1.sqlite'));
	try {
		goals.exec(create + "; INSERT INTO thread_goals VALUES ('root', 'active', 'Deploy')");
		assert.equal((await active())[0].progress?.goal, 'Deploy');
		goals.exec("UPDATE thread_goals SET status = 'paused'");
		const [row] = await active();
		assert.equal(row.progress?.goal, undefined);
		assert.deepEqual(row.progress?.steps, [{ title: 'Test', status: 'pending' }]);
	} finally { goals.close(); }
});

test('Codex resolves native spawn edges and source metadata, preserving each child’s directory, model and nickname', async t => {
	const { db, add, active } = fixture(t);
	db.exec(`
		ALTER TABLE threads ADD COLUMN model TEXT;
		ALTER TABLE threads ADD COLUMN agent_nickname TEXT;
		CREATE TABLE thread_spawn_edges (parent_thread_id TEXT, child_thread_id TEXT PRIMARY KEY, status TEXT);
		INSERT INTO thread_spawn_edges VALUES ('parent', 'child', 'open');
	`);
	add('parent', 'vscode');
	add('child', 'subagent', event('agent_message'));
	add('nested', spawn('child', 'Grace'));
	db.exec("UPDATE threads SET model = 'native-model', agent_nickname = 'Ada', name = 'Review' WHERE id = 'child'");
	const rows = await active();
	const child = rows.find(r => r.id === 'child')!;
	assert.deepEqual([child.engine, child.parentId, child.cwd, child.label, child.agentName, child.model, child.activity],
		['codex', 'parent', '/child', 'Review', 'Ada', 'native-model', 'running']);
	const nested = rows.find(r => r.id === 'nested')!;
	assert.deepEqual([nested.parentId, nested.agentName, nested.label, nested.activity], ['child', 'Grace', 'Grace', 'waiting']);
});

test('Codex removes completed and interrupted children immediately, even when spawn edges stay open', async t => {
	const { db, add, active } = fixture(t);
	db.exec(`
		CREATE TABLE thread_spawn_edges (parent_thread_id TEXT, child_thread_id TEXT PRIMARY KEY, status TEXT);
		INSERT INTO thread_spawn_edges VALUES ('parent', 'a', 'open'), ('parent', 'b', 'open');
	`);
	const a = add('a', spawn('parent', 'Ada'), event('agent_message'));
	const b = add('b', spawn('parent', 'Grace'));
	add('done', spawn('parent', 'Lin'), event('agent_message') + event('task_complete') + event('token_count'));
	add('aborted', spawn('parent', 'Alan'), event('turn_aborted'));
	assert.deepEqual((await active()).map(s => s.id).sort(), ['a', 'b']);
	appendFileSync(a, event('task_complete') + event('token_count'));
	appendFileSync(b, event('turn_aborted'));
	assert.deepEqual(await active(), []);
	appendFileSync(a, event('task_started') + event('exec_command_begin'));
	assert.deepEqual((await active()).map(s => [s.id, s.activity]), [['a', 'running']]);
});

test('Codex keeps three roots visible through a burst of newer children on a source-only index', async t => {
	const { add, active } = fixture(t);
	for (let i = 0; i < 3; i++) { add('root-' + i, 'vscode', event('agent_message'), 60); }
	for (let i = 0; i < 33; i++) { add('review-' + i, spawn('root-' + i % 3, 'Reviewer ' + i)); }
	add('unlinked', '{"subagent":{"thread_spawn":{}}}');
	add('guardian', '{"subagent":{"other":"guardian"}}');
	const rows = await active();
	assert.deepEqual(rows.filter(s => !s.parentId).map(s => s.id).sort(), ['root-0', 'root-1', 'root-2']);
	for (let i = 0; i < 33; i++) {
		assert.equal(rows.find(s => s.id === 'review-' + i)?.parentId, 'root-' + i % 3);
	}
});

test('Codex finds older roots behind more than 32 completions and tracks a long running command', async t => {
	const { add, active } = fixture(t);
	const command = JSON.stringify({ timestamp: new Date(Date.now() - 40000).toISOString(), type: 'event_msg', payload: { type: 'exec_command_begin' } }) + '\n';
	const running = add('older-root', 'vscode', command, 45);
	for (let i = 0; i < 48; i++) { add('finished-' + i, 'vscode', event('task_complete')); }
	assert.deepEqual((await active()).map(s => [s.id, s.activity]), [['older-root', 'running']]);
	appendFileSync(running, event('request_user_input'));
	assert.equal((await active())[0].activity, 'waiting');
	appendFileSync(running, event('task_complete'));
	assert.deepEqual(await active(), []);
});

test('Codex stays running between reasoning events but yields to a real input request', async t => {
	const { add, active } = fixture(t);
	const file = add('reasoning', 'vscode', event('reasoning'));
	t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
	for (const ms of [16_000, 35_000, 360_000]) {
		t.mock.timers.tick(ms);
		assert.equal((await active())[0]?.activity, 'running');
	}
	appendFileSync(file, event('request_user_input'));
	assert.equal((await active())[0]?.activity, 'waiting');
	appendFileSync(file, event('agent_message'));
	assert.equal((await active())[0]?.activity, 'running');
	appendFileSync(file, event('task_complete'));
	assert.deepEqual(await active(), []);
});

test('Codex falls back to sqlite title and overlays session_index.jsonl renames', async t => {
	const { db, home, add, active, live } = fixture(t);
	db.exec('ALTER TABLE threads ADD COLUMN title TEXT');
	add('game-pm', 'vscode', event('agent_message'));
	add('idle-thread', 'vscode', event('task_complete'));
	db.exec("UPDATE threads SET name = NULL, title = 'Game-PM' WHERE id = 'game-pm'");
	let [row] = await active();
	assert.equal(row.label, 'Game-PM');
	assert.equal(row.customLabel, undefined);
	assert.equal(live.recentTitles.get('game-pm')?.label, 'Game-PM');

	const indexFile = path.join(home, 'session_index.jsonl');
	const nowIso = new Date(Date.now() + 2000).toISOString();
	writeFileSync(indexFile, [
		JSON.stringify({ id: 'game-pm', thread_name: 'Game-PM Renamed', updated_at: nowIso }),
		JSON.stringify({ id: 'idle-thread', thread_name: 'Idle Renamed', updated_at: nowIso }),
	].join('\n') + '\n');
	[row] = await active();
	assert.equal(row.label, 'Game-PM Renamed');
	assert.equal(row.customLabel, true);
	assert.equal(live.recentTitles.get('game-pm')?.label, 'Game-PM Renamed');
	assert.equal(live.recentTitles.get('game-pm')?.custom, true);
	assert.equal(live.recentTitles.get('idle-thread')?.label, 'Idle Renamed');
	assert.equal(live.recentTitles.get('idle-thread')?.custom, true);
});
