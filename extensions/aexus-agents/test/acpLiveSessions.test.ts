/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import * as path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';
import { zstdCompressSync } from 'node:zlib';
import { AcpLiveSessions } from '../src/acpLiveSessions.ts';
import { STALE_MS } from '../src/sessionActivity.ts';

// Exercise the production SQL and readers without touching a native session store.
function setup(t: TestContext, fileMtime = () => Date.now()) {
	t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
	const live = new AcpLiveSessions();
	const db = new DatabaseSync(':memory:');
	const files = new Map<string, Buffer>();
	const reads: number[] = [];
	const sqlite = process.getBuiltinModule('node:sqlite');
	t.mock.method(sqlite, 'DatabaseSync', function (_file: string, options: { readOnly: boolean }) {
		assert.ok(options.readOnly);
		return { prepare: db.prepare.bind(db), close() { } };
	});
	const content = (file: string) => {
		const data = files.get(path.basename(file));
		if (!data) { throw new Error('Missing file'); }
		return data;
	};
	t.mock.method(fs, 'stat', async (file: string) => ({
		mtimeMs: fileMtime(), size: path.basename(file) === 'sessions' ? 0 : content(file).length,
	}));
	t.mock.method(fs, 'open', async (file: string) => ({
		stat: async () => ({ size: content(file).length, mtimeMs: Date.now() }),
		read(buffer: Buffer, offset: number, length: number, position: number) {
			reads.push(length);
			return { bytesRead: content(file).copy(buffer, offset, position, position + length) };
		},
		close() { },
	}));
	t.mock.method(fs, 'readdir', async (dir: string) => {
		switch (path.basename(dir)) {
			case 'db': return ['hub-events-hub-production.db'];
			case 'sessions': return ['dsh.json'];
			case 'dsh': return ['session.v4.jsonl.zstd'];
			default: return [];
		}
	});
	t.mock.method(fs, 'readFile', async (file: string) => content(file).toString());
	syncBuiltinESMExports();
	t.after(() => {
		t.mock.restoreAll();
		syncBuiltinESMExports();
		db.close();
	});
	const states = async () => (await live.active()).map(s => [s.engine, s.id, s.activity]);
	return { db, files, states, reads, live };
}

test('Antigravity follows the owning cascade and requires work after the latest user step', async t => {
	const { db, files, states, reads, live } = setup(t);
	db.exec(`CREATE TABLE conversation_summaries (
		conversation_id TEXT, title TEXT, workspace_uris TEXT, last_modified_time TEXT, last_user_input_time TEXT,
		last_user_input_step_index INTEGER, status TEXT, killed INTEGER, parent_conversation_id TEXT, app_data_dir TEXT
	)`);
	const stamp = new Date().toISOString().replace('T', ' ');
	const add = db.prepare(`INSERT INTO conversation_summaries VALUES (?, '', ?, ?, ?, 4, ?, ?, ?, ?)`);
	const project = path.resolve('a project');
	const workspace = JSON.stringify([pathToFileURL(project).href]);
	add.run('active', workspace, stamp, stamp, 'CASCADE_RUN_STATUS_RUNNING', 0, '', 'antigravity-cli');
	add.run('idle', workspace, stamp, stamp, 'CASCADE_RUN_STATUS_IDLE', 0, '', 'antigravity');
	add.run('killed', workspace, stamp, stamp, 'CASCADE_RUN_STATUS_RUNNING', 1, '', 'antigravity');
	add.run('mirror', workspace, stamp, stamp, 'CASCADE_RUN_STATUS_RUNNING', 0, '', 'other');
	const waiting = [['antigravity', 'active', 'waiting']];
	assert.deepEqual(await states(), waiting);
	const append = (source: string, type: string, status: string, step_index: number) => {
		const record = JSON.stringify({ source, type, status, step_index, created_at: new Date().toISOString() });
		const file = 'transcript.jsonl';
		files.set(file, Buffer.concat([files.get(file) ?? Buffer.alloc(512 * 1024), Buffer.from('\n' + record)]));
	};
	append('MODEL', 'PLANNER_RESPONSE', 'DONE', 3);
	assert.deepEqual(await states(), waiting);
	append('USER_EXPLICIT', 'USER_INPUT', 'DONE', 4);
	assert.deepEqual(await states(), waiting);
	append('MODEL', 'GENERIC', 'RUNNING', 5);
	append('SYSTEM', 'SYSTEM_MESSAGE', 'DONE', 6);
	assert.deepEqual(await states(), [['antigravity', 'active', 'running']]);
	const before = reads.length;
	assert.equal((await live.active())[0].cwd, project);
	assert.equal(reads.length, before);
	assert.ok(reads.every(length => length <= 256 * 1024));
	t.mock.timers.tick(36_000);
	assert.deepEqual(await states(), [['antigravity', 'active', 'running']], 'a silent command remains active');
	append('MODEL', 'PLANNER_RESPONSE', 'GENERATING', 7);
	t.mock.timers.tick(366_000);
	assert.deepEqual(await states(), [['antigravity', 'active', 'running']]);
	append('USER_EXPLICIT', 'USER_INPUT', 'DONE', 8);
	assert.deepEqual(await states(), [['antigravity', 'active', 'running']], 'a queued follow-up does not pause the current turn');
	db.exec('UPDATE conversation_summaries SET last_user_input_step_index=8');
	assert.deepEqual(await states(), waiting, 'a new turn cannot inherit the previous turn’s work');
	append('MODEL', 'GENERIC', 'WAITING', 9);
	assert.deepEqual(await states(), waiting);
	append('MODEL', 'PLANNER_RESPONSE', 'CANCELED', 10);
	assert.deepEqual(await states(), []);
	db.exec('UPDATE conversation_summaries SET last_user_input_step_index=11');
	assert.deepEqual(await states(), waiting);
	db.exec(`UPDATE conversation_summaries SET status='CASCADE_RUN_STATUS_IDLE'`);
	assert.deepEqual(await states(), []);
	db.exec(`ALTER TABLE conversation_summaries ADD COLUMN not_fully_idle INTEGER DEFAULT 0;
		UPDATE conversation_summaries SET status='CASCADE_RUN_STATUS_RUNNING', not_fully_idle=1 WHERE conversation_id='active'`);
	append('MODEL', 'PLANNER_RESPONSE', 'GENERATING', 12);
	t.mock.timers.tick(STALE_MS + 1);
	assert.deepEqual(await states(), [['antigravity', 'active', 'running']], 'native running and outstanding work survive a long silence');
	db.exec('UPDATE conversation_summaries SET killed=1');
	assert.deepEqual(await states(), []);
});

test('Antigravity keeps a native pending owner, workers and ephemeral IDs distinct across completion and wake', async t => {
	const { db, files, live } = setup(t);
	db.exec(`CREATE TABLE conversation_summaries (
		conversation_id TEXT, title TEXT, workspace_uris TEXT, last_modified_time TEXT, last_user_input_time TEXT,
		last_user_input_step_index INTEGER, status TEXT, killed INTEGER, parent_conversation_id TEXT, app_data_dir TEXT,
		not_fully_idle INTEGER, agent_name TEXT
	)`);
	const old = new Date(Date.now() - STALE_MS * 3).toISOString();
	const add = db.prepare(`INSERT INTO conversation_summaries VALUES (?, '', '["/workspace"]', ?, ?, 1, ?, 0, ?, 'antigravity', ?, ?)`);
	add.run('owner', old, old, 'CASCADE_RUN_STATUS_IDLE', '', 1, '');
	add.run('done', old, old, 'CASCADE_RUN_STATUS_IDLE', '', 0, '');
	assert.deepEqual((await live.active()).map(s => [s.id, s.activity, s.nativePending]), [['owner', 'waiting', true]]);
	const now = new Date().toISOString();
	add.run('child', now, now, 'CASCADE_RUN_STATUS_RUNNING', 'owner', 1, 'research');
	const append = (source: string, type: string, status: string, content: string) => {
		const step = { source, type, status, content, step_index: 2, created_at: now, model: 'gemini' };
		files.set('transcript.jsonl', Buffer.concat([files.get('transcript.jsonl') ?? Buffer.alloc(0), Buffer.from(JSON.stringify(step) + '\n')]));
	};
	const id = '12345678-abcd-1234-abcd-123456789abc';
	files.set('task-2.log', Buffer.from(`OpenAI Codex v0.177.3\r\nmodel: gpt-6.3-astra\r\nsession id: ${id}\r\n${'x'.repeat(2256)}`));
	const start = 'Tool is running as a background task with task id: owner/task-2\nTask Description: codex exec --ephemeral -m gpt-6.3-astra';
	append('USER_EXPLICIT', 'USER_INPUT', 'DONE', start);
	assert.equal((await live.active()).length, 2);
	append('MODEL', 'GENERIC', 'RUNNING', start);
	const all = await live.active();
	assert.equal(all.length, 3);
	assert.equal(all.find(s => s.id === 'owner')?.activity, 'waiting');
	assert.equal(all.find(s => s.id === 'child')?.parentId, 'owner');
	const job = all.find(s => s.id === id);
	assert.equal(job?.taskId, 'owner/task-2');
	assert.equal(job?.parentEngine, 'antigravity');
	assert.equal(job?.activity, 'waiting'); // An echoed prompt alone is not work.
	files.set('task-2.log', Buffer.concat([files.get('task-2.log')!, Buffer.from('\r\ncodex\r\nChecking\r\nexec\r\n' + 'result'.repeat(5000))]));
	assert.equal((await live.active()).find(s => s.id === id)?.activity, 'running');
	const end = (text: string, sender = 'owner/task-2', timestamp = now) => append('SYSTEM', 'SYSTEM_MESSAGE', 'DONE',
		`[Message] timestamp=${timestamp} sender=${sender} priority=MESSAGE_PRIORITY_HIGH content=${text}`);
	end('[Notice] All your background tasks have been stopped due to server restart.', 'system', old);
	assert.equal((await live.active()).length, 3);
	end('Task id "owner/task-2" finished with result:', 'other/task-2');
	assert.equal((await live.active()).length, 3);
	for (const reason of ['finished', 'was canceled']) {
		end(`Task id "owner/task-2" ${reason} with result:`);
		assert.equal((await live.active()).length, 2);
		append('MODEL', 'GENERIC', 'RUNNING', start);
	}
	end('[Notice] All your background tasks have been stopped due to server restart.', 'system');
	assert.equal((await live.active()).length, 2);
	db.exec("UPDATE conversation_summaries SET status='CASCADE_RUN_STATUS_RUNNING' WHERE conversation_id='owner'");
	assert.equal((await live.active()).find(s => s.id === 'owner')?.activity, 'running');
	db.exec("UPDATE conversation_summaries SET status='CASCADE_RUN_STATUS_IDLE', not_fully_idle=0");
	assert.deepEqual(await live.active(), []);
});

test('Antigravity counts only confirmed automatic timers during the scheduled interval', async t => {
	const fileMtime = Date.now();
	const { db, files, live, reads } = setup(t, () => fileMtime);
	db.exec(`CREATE TABLE conversation_summaries (
		conversation_id TEXT, title TEXT, workspace_uris TEXT, last_modified_time TEXT, last_user_input_time TEXT,
		last_user_input_step_index INTEGER, status TEXT, killed INTEGER, parent_conversation_id TEXT, app_data_dir TEXT,
		not_fully_idle INTEGER
	)`);
	const now = () => new Date().toISOString();
	const date = now().replace('T', ' ');
	db.prepare(`INSERT INTO conversation_summaries VALUES ('owner', '', '["/workspace"]', ?, ?, 1,
		'CASCADE_RUN_STATUS_IDLE', 0, '', 'antigravity', 0)`).run(date, date);
	const file = 'transcript.jsonl';
	const emit = (step: object) => {
		const line = { source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: now(), ...step };
		files.set(file, Buffer.concat([files.get(file) ?? Buffer.alloc(0), Buffer.from(JSON.stringify(line) + '\n')]));
	};
	const arm = (index: number) => emit({
		step_index: index, tool_calls: [{ name: 'read_file' }, { name: 'schedule', args: { DurationSeconds: '45' } }],
	});
	const accepted = (index: number, owner = 'owner') => emit({
		step_index: index, type: 'GENERIC', status: 'RUNNING',
		content: `Tool is running as a background task with task id: ${owner}/task-${index}\nTask Description: Timer: 45s, Prompt: test`,
	});
	const notify = (sender: string, content: string) => emit({
		step_index: 9, source: 'SYSTEM', type: 'SYSTEM_MESSAGE',
		content: `[Message] timestamp=${now()} sender=${sender} priority=HIGH content=${content}`,
	});
	arm(2);
	assert.deepEqual(await live.active(), [], 'the call alone is not an accepted timer');
	accepted(4, 'other');
	assert.deepEqual(await live.active(), []);
	t.mock.timers.tick(9000);
	accepted(4);
	emit({ step_index: 5, content: 'finished for now' });
	const deadline = Date.now() + 45_000;
	t.mock.timers.tick(21_000);
	notify('system', '[Notice] All your background tasks have been stopped due to server restart.');
	notify('other/task-4', 'another session');
	t.mock.timers.tick(19_000);
	const [timer] = await live.active();
	assert.equal(timer.activity, 'running');
	assert.equal(timer.wakeAt, deadline);
	db.exec('UPDATE conversation_summaries SET not_fully_idle=1');
	assert.equal((await live.active())[0].activity, 'running');
	db.exec("UPDATE conversation_summaries SET status='CASCADE_RUN_STATUS_RUNNING'");
	assert.equal((await live.active())[0].activity, 'running');
	db.exec("UPDATE conversation_summaries SET status='CASCADE_RUN_STATUS_IDLE', not_fully_idle=0");
	const readCount = reads.length;
	t.mock.timers.tick(5000);
	assert.deepEqual(await live.active(), [], 'expiry must not require another transcript write');
	assert.equal(reads.length, readCount);
	arm(10); accepted(12);
	assert.equal((await live.active())[0].activity, 'running');
	notify('owner/task-12', 'time to resume');
	assert.deepEqual(await live.active(), []);
	arm(14); accepted(16);
	emit({ step_index: 17, type: 'USER_INPUT', source: 'USER_EXPLICIT' });
	assert.deepEqual(await live.active(), []);
	arm(18); accepted(20);
	db.exec('UPDATE conversation_summaries SET killed=1');
	assert.deepEqual(await live.active(), []);
});

test('DSH uses open turns, compressed frame order, approvals and turn/end', async t => {
	const { files, states } = setup(t);
	const checkpoint = (openTurnStartSeq: number | null) => {
		files.set('dsh.json', Buffer.from(JSON.stringify({ record: {
			identity: { cwd: '/workspace', createdAt: Date.now() },
			rows: { turnBoundary: { val: { openTurnStartSeq } } },
		} })));
		t.mock.timers.tick(1);
	};
	const log = 'session.v4.jsonl.zstd';
	const append = (seq: number, type: string) => files.set(log, Buffer.concat([
		files.get(log) ?? Buffer.alloc(0), zstdCompressSync(JSON.stringify({ seq, type, time: Date.now() }) + '\n'),
	]));
	const waiting = [['dsh', 'dsh', 'waiting']];
	checkpoint(10);
	append(9, 'assistant/message');
	assert.deepEqual(await states(), waiting);
	append(10, 'turn/start');
	append(11, 'user/message');
	assert.deepEqual(await states(), waiting);
	append(12, 'assistant/message');
	append(13, 'session/title');
	assert.deepEqual(await states(), [['dsh', 'dsh', 'running']]);
	append(14, 'approval/asked');
	assert.deepEqual(await states(), waiting);
	append(15, 'tool/result');
	assert.deepEqual(await states(), [['dsh', 'dsh', 'running']]);
	append(16, 'turn/end');
	assert.deepEqual(await states(), []);
	checkpoint(null);
	assert.deepEqual(await states(), []);
});

test('Cline uses Hub work events, ignores heartbeats, and drops terminal sessions', async t => {
	const { db, states } = setup(t);
	db.exec(`
		CREATE TABLE sessions (session_id TEXT, cwd TEXT, started_at TEXT, updated_at TEXT, status TEXT,
			messages_path TEXT, metadata_json TEXT, ended_at TEXT, is_subagent INTEGER, parent_session_id TEXT);
		CREATE TABLE hub_events (sequence INTEGER PRIMARY KEY, session_id TEXT, event TEXT, created_at INTEGER)`);
	const now = new Date().toISOString();
	db.prepare(`INSERT INTO sessions VALUES ('s', '/workspace', ?, ?, 'running', '', '{}', NULL, 0, '')`).run(now, now);
	const event = (name: string) => db.prepare(`INSERT INTO hub_events VALUES (NULL, 's', ?, ?)`).run(name, Date.now());
	const waiting = [['cline', 's', 'waiting']];
	const running = [['cline', 's', 'running']];
	event('run.started');
	event('run.heartbeat');
	assert.deepEqual(await states(), waiting);
	event('reasoning.delta');
	assert.deepEqual(await states(), running);
	event('approval.requested');
	event('run.heartbeat');
	assert.deepEqual(await states(), waiting);
	event('tool.started');
	assert.deepEqual(await states(), running);
	t.mock.timers.tick(60_000);
	event('run.heartbeat');
	assert.deepEqual(await states(), running, 'no new tokens are needed while a tool is running');
	event('run.completed');
	assert.deepEqual(await states(), []);
	event('run.started');
	event('assistant.delta');
	assert.deepEqual(await states(), running);
	db.exec(`UPDATE sessions SET status='pending'`);
	assert.deepEqual(await states(), waiting);
	db.exec(`UPDATE sessions SET status='failed'`);
	assert.deepEqual(await states(), []);
	db.exec(`UPDATE sessions SET status='running'`);
	t.mock.timers.tick(STALE_MS + 1);
	assert.deepEqual(await states(), []);
});

test('Antigravity detects brand-new CLI print-mode turns with zero timestamps as running and drops stale zombies', async t => {
	let mtime = Date.now();
	const { db, files, live } = setup(t, () => mtime);
	db.exec(`CREATE TABLE conversation_summaries (
		conversation_id TEXT, title TEXT, workspace_uris TEXT, last_modified_time TEXT, last_user_input_time TEXT,
		last_user_input_step_index INTEGER, status TEXT, killed INTEGER, parent_conversation_id TEXT, app_data_dir TEXT,
		not_fully_idle INTEGER
	)`);
	const zero = '0001-01-01 00:00:00+00:00';
	const workspace = JSON.stringify([pathToFileURL('/Users/djf/Library/Application Support/OldGames/PVZ-Agents').href]);
	db.prepare(`INSERT INTO conversation_summaries VALUES (?, '', ?, ?, ?, -1, ?, 0, '', 'antigravity-cli', 1)`)
		.run('pvz-1', workspace, zero, zero, 'CASCADE_RUN_STATUS_RUNNING');
	// Abandoned idle row with zero timestamp must still be ignored.
	db.prepare(`INSERT INTO conversation_summaries VALUES (?, '', ?, ?, ?, -1, ?, 0, '', 'antigravity-cli', 0)`)
		.run('abandoned-idle', workspace, zero, zero, 'CASCADE_RUN_STATUS_IDLE');
	const step0 = JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: new Date().toISOString(), content: 'play pvz' });
	files.set('transcript.jsonl', Buffer.from(step0 + '\n'));

	const active = await live.active();
	assert.equal(active.length, 1);
	assert.equal(active[0].id, 'pvz-1');
	assert.equal(active[0].activity, 'running');
	assert.ok(active[0].updated >= mtime - 1000, 'updated timestamp must reflect real transcript time, not 1970');

	// If a zero-mtime running row crashes and goes stale beyond STALE_MS, drop it cleanly.
	t.mock.timers.tick(STALE_MS + 5_000);
	assert.deepEqual(await live.active(), []);
});

test('Antigravity overlays annotations/<id>.pbtxt title over conversation_summaries.db', async t => {
	let mtime = Date.now();
	const { db, files, live } = setup(t, () => mtime);
	db.exec(`CREATE TABLE conversation_summaries (
		conversation_id TEXT, title TEXT, workspace_uris TEXT, last_modified_time TEXT, last_user_input_time TEXT,
		last_user_input_step_index INTEGER, status TEXT, killed INTEGER, parent_conversation_id TEXT, app_data_dir TEXT
	)`);
	const stamp = new Date(mtime - 5000).toISOString().replace('T', ' ');
	const workspace = JSON.stringify([pathToFileURL(path.resolve('demo-proj')).href]);
	db.prepare(`INSERT INTO conversation_summaries VALUES (?, 'Stale DB Title', ?, ?, ?, 1, 'CASCADE_RUN_STATUS_RUNNING', 0, '', 'antigravity')`)
		.run('conv-1', workspace, stamp, stamp);

	let rows = await live.active();
	assert.equal(rows[0]?.label, 'Stale DB Title');
	assert.equal(rows[0]?.customLabel, undefined);

	files.set('conv-1.pbtxt', Buffer.from('title: "Native Renamed \\"Title\\""\nlast_user_view_time {\n  seconds: 1\n}\n'));
	rows = await live.active();
	assert.equal(rows[0]?.label, 'Native Renamed "Title"');
	assert.equal(rows[0]?.customLabel, true);

	mtime += 2000;
	files.set('conv-1.pbtxt', Buffer.from('title: "Second Rename"\n'));
	rows = await live.active();
	assert.equal(rows[0]?.label, 'Second Rename');
	assert.equal(rows[0]?.customLabel, true);
});
