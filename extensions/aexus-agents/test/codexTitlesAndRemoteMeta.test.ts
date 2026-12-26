/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { build } from 'esbuild';

const execFileAsync = promisify(execFile);
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

let cachedFastScanBuilder: ((maxPerEngine: number) => string) | undefined;
async function getBuildRemoteFastScanPythonScript(): Promise<(maxPerEngine: number) => string> {
	if (cachedFastScanBuilder) { return cachedFastScanBuilder; }
	const { outputFiles } = await build({
		entryPoints: [path.join(repoRoot, 'extensions/aexus-agents/src/fastSessionScan.ts')],
		external: ['vscode'],
		bundle: true,
		write: false,
		platform: 'node',
		format: 'cjs',
	});
	const req = createRequire(import.meta.url);
	const mod: { exports: Record<string, unknown> } = { exports: {} };
	new Function('module', 'exports', 'require', outputFiles[0].text)(
		mod,
		mod.exports,
		(id: string) => id === 'vscode' ? {} : req(id),
	);
	cachedFastScanBuilder = mod.exports.buildRemoteFastScanPythonScript as (maxPerEngine: number) => string;
	return cachedFastScanBuilder;
}

async function hasPython3(): Promise<boolean> {
	try {
		await execFileAsync('python3', ['--version'], { timeout: 5000, windowsHide: true });
		return true;
	} catch {
		return false;
	}
}

interface ParsedFastScanRow {
	engine: string;
	id: string;
	cwd: string;
	label: string;
	created: number;
	updated: number;
	file: string;
}

function parseFastScanStdout(stdout: string): ParsedFastScanRow[] {
	const rows: ParsedFastScanRow[] = [];
	for (const line of stdout.split(/\r?\n/)) {
		if (!line.startsWith('__S__:')) { continue; }
		const row = JSON.parse(line.slice('__S__:'.length)) as Partial<ParsedFastScanRow>;
		if (!row.engine || !row.id) { continue; }
		rows.push({
			engine: row.engine,
			id: row.id,
			cwd: row.cwd || '',
			label: row.label || '',
			created: Number(row.created || 0),
			updated: Number(row.updated || 0),
			file: row.file || '',
		});
	}
	return rows;
}

test('fastSessionScan Python script reads Codex state_5.sqlite first, filters subagents, parses >24KB rollouts, and capitalizes fallback labels', async t => {
	if (!(await hasPython3())) {
		t.skip('python3 not available');
		return;
	}
	const home = await mkdtemp(path.join(os.tmpdir(), 'aexus-fast-codex-'));
	t.after(() => rm(home, { recursive: true, force: true }));

	const codexHome = path.join(home, '.codex');
	const sessionsDir = path.join(codexHome, 'sessions', '2026', '12', '26');
	await mkdir(sessionsDir, { recursive: true });

	// session_index.jsonl overrides state_5.sqlite title when present
	await writeFile(
		path.join(codexHome, 'session_index.jsonl'),
		JSON.stringify({ id: '019c0001-aaaa-7000-8000-000000000001', thread_name: 'Pinned Index Title' }) + '\n',
		'utf8',
	);

	// Populate state_5.sqlite with rich schema + thread_spawn_edges
	const db = new DatabaseSync(path.join(codexHome, 'state_5.sqlite'));
	try {
		db.exec(`
			CREATE TABLE threads (
				id TEXT PRIMARY KEY,
				cwd TEXT,
				rollout_path TEXT,
				name TEXT,
				title TEXT,
				agent_nickname TEXT,
				first_user_message TEXT,
				created_at INTEGER,
				updated_at INTEGER,
				updated_at_ms INTEGER,
				source TEXT,
				archived INTEGER,
				attached_thread_parent_id TEXT
			);
			CREATE TABLE thread_spawn_edges (
				parent_thread_id TEXT,
				child_thread_id TEXT PRIMARY KEY,
				status TEXT
			);
		`);
		const insert = db.prepare(`
			INSERT INTO threads (
				id, cwd, rollout_path, name, title, agent_nickname, first_user_message,
				created_at, updated_at, updated_at_ms, source, archived, attached_thread_parent_id
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		`);
		const nowSec = Math.floor(Date.now() / 1000);
		// 1. Both session_index and sqlite -> session_index wins
		insert.run('019c0001-aaaa-7000-8000-000000000001', '/proj/app', '', 'SQLite Name', 'SQLite Title', '', 'first msg', nowSec - 100, nowSec - 10, 0, 'vscode', 0, '');
		// 2. source='exec' not in session_index, name === id should be ignored so threads.title wins
		insert.run('019c0002-bbbb-7000-8000-000000000002', '/proj/worker', '', '019c0002-bbbb-7000-8000-000000000002', 'Implement auth refresh', '', 'fallback prompt', nowSec - 90, nowSec - 9, 0, 'exec', 0, '');
		// 3. threads.name (distinct from id) wins over threads.title
		insert.run('019c0003-cccc-7000-8000-000000000003', '/proj/api', '', 'Renamed Thread', 'Old Title', '', 'first msg', nowSec - 80, nowSec - 8, 0, 'cli', 0, '');
		// 4. Only first_user_message (multiline)
		insert.run('019c0004-dddd-7000-8000-000000000004', '/proj/web', '', '', '', '', 'Fix navbar overflow\nMore details here', nowSec - 70, nowSec - 7, 0, 'exec', 0, '');
		// 5. Empty metadata -> properly capitalized fallback "Codex Session 019c0005"
		insert.run('019c0005-eeee-7000-8000-000000000005', '/proj/empty', '', '', '', '', '<environment_context>hidden</environment_context>', nowSec - 60, nowSec - 6, 0, 'vscode', 0, '');
		// 6. Subagent via thread_spawn_edges -> skipped
		insert.run('019c0006-sub1-7000-8000-000000000006', '/proj/app', '', '', 'Spawned Child', 'Helper', '', nowSec - 50, nowSec - 5, 0, 'vscode', 0, '');
		db.prepare('INSERT INTO thread_spawn_edges VALUES (?, ?, ?)').run('019c0001-aaaa-7000-8000-000000000001', '019c0006-sub1-7000-8000-000000000006', 'open');
		// 7. Subagent via source JSON -> skipped
		insert.run('019c0007-sub2-7000-8000-000000000007', '/proj/app', '', '', 'Source Subagent', '', '', nowSec - 40, nowSec - 4, 0, '{"subagent":{"thread_spawn":{"parent_thread_id":"p1"}}}', 0, '');
		// 8. Subagent via attached_thread_parent_id -> skipped
		insert.run('019c0008-sub3-7000-8000-000000000008', '/proj/app', '', '', 'Attached Subagent', '', '', nowSec - 30, nowSec - 3, 0, 'vscode', 0, '019c0001-aaaa-7000-8000-000000000001');
		// 9. Archived thread -> skipped
		insert.run('019c0009-arch-7000-8000-000000000009', '/proj/app', '', '', 'Archived Thread', '', '', nowSec - 20, nowSec - 2, 0, 'vscode', 1, '');
	} finally {
		db.close();
	}

	// Unindexed rollout #1: >32KB prefix before event_msg.item_completed.UserMessage
	const largePadding = 'p'.repeat(32 * 1024);
	await writeFile(
		path.join(sessionsDir, 'rollout-2026-12-26T00-00-00-019c0010-1111-7000-8000-000000000010.jsonl'),
		[
			JSON.stringify({ type: 'session_meta', payload: { id: '019c0010-1111-7000-8000-000000000010', cwd: '/proj/large', instructions: largePadding } }),
			JSON.stringify({ type: 'event_msg', payload: { type: 'item_completed', item: { type: 'UserMessage', content: [{ type: 'text', text: 'Recover title after 32KB header' }] } } }),
		].join('\n') + '\n',
		'utf8',
	);

	// Unindexed rollout #2: response_item[role=user] with leading XML + markdown headers skipped
	await writeFile(
		path.join(sessionsDir, 'rollout-2026-12-26T00-00-01-019c0011-2222-7000-8000-000000000011.jsonl'),
		[
			JSON.stringify({ type: 'session_meta', payload: { id: '019c0011-2222-7000-8000-000000000011', cwd: '/proj/resp' } }),
			JSON.stringify({
				type: 'response_item',
				payload: {
					role: 'user',
					content: [
						{ type: 'input_text', text: '<environment_context><cwd>/proj/resp</cwd></environment_context>' },
						{ type: 'input_text', text: '# AGENTS.md instructions for /proj/resp' },
						{ type: 'input_text', text: 'Investigate remote tab label binding' },
					],
				},
			}),
		].join('\n') + '\n',
		'utf8',
	);

	// Unindexed rollout #3: subagent rollout -> skipped
	await writeFile(
		path.join(sessionsDir, 'rollout-2026-12-26T00-00-02-019c0012-3333-7000-8000-000000000012.jsonl'),
		JSON.stringify({ type: 'session_meta', payload: { id: '019c0012-3333-7000-8000-000000000012', cwd: '/proj/sub', parent_thread_id: '019c0001-aaaa-7000-8000-000000000001' } }) + '\n',
		'utf8',
	);

	const buildRemoteFastScanPythonScript = await getBuildRemoteFastScanPythonScript();
	const script = buildRemoteFastScanPythonScript(50);
	const { stdout } = await execFileAsync('python3', ['-c', script], {
		env: { ...process.env, HOME: home, CODEX_HOME: codexHome, XDG_DATA_HOME: path.join(home, '.local', 'share') },
		timeout: 10_000,
		windowsHide: true,
	});
	const byId = new Map(parseFastScanStdout(stdout).filter(r => r.engine === 'codex').map(r => [r.id, r]));

	assert.equal(byId.get('019c0001-aaaa-7000-8000-000000000001')?.label, 'Pinned Index Title');
	assert.equal(byId.get('019c0002-bbbb-7000-8000-000000000002')?.label, 'Implement auth refresh');
	assert.equal(byId.get('019c0003-cccc-7000-8000-000000000003')?.label, 'Renamed Thread');
	assert.equal(byId.get('019c0004-dddd-7000-8000-000000000004')?.label, 'Fix navbar overflow');
	assert.equal(byId.get('019c0005-eeee-7000-8000-000000000005')?.label, 'Codex Session 019c0005');
	assert.equal(byId.get('019c0010-1111-7000-8000-000000000010')?.label, 'Recover title after 32KB header');
	assert.equal(byId.get('019c0011-2222-7000-8000-000000000011')?.label, 'Investigate remote tab label binding');
	// Subagents & archived threads excluded
	assert.equal(byId.has('019c0006-sub1-7000-8000-000000000006'), false);
	assert.equal(byId.has('019c0007-sub2-7000-8000-000000000007'), false);
	assert.equal(byId.has('019c0008-sub3-7000-8000-000000000008'), false);
	assert.equal(byId.has('019c0009-arch-7000-8000-000000000009'), false);
	assert.equal(byId.has('019c0012-3333-7000-8000-000000000012'), false);
});

test('fastSessionScan Python script tolerates minimal state_5.sqlite schema without thread_spawn_edges', async t => {
	if (!(await hasPython3())) {
		t.skip('python3 not available');
		return;
	}
	const home = await mkdtemp(path.join(os.tmpdir(), 'aexus-fast-codex-min-'));
	t.after(() => rm(home, { recursive: true, force: true }));

	const codexHome = path.join(home, '.codex');
	await mkdir(codexHome, { recursive: true });
	const db = new DatabaseSync(path.join(codexHome, 'state_5.sqlite'));
	try {
		db.exec('CREATE TABLE threads (id TEXT PRIMARY KEY, cwd TEXT, title TEXT, updated_at INTEGER)');
		db.prepare('INSERT INTO threads VALUES (?, ?, ?, ?)').run('019cmin1-0000-7000-8000-000000000001', '/proj/min', 'Minimal Schema Title', Math.floor(Date.now() / 1000));
	} finally {
		db.close();
	}

	const buildRemoteFastScanPythonScript = await getBuildRemoteFastScanPythonScript();
	const script = buildRemoteFastScanPythonScript(20);
	const { stdout } = await execFileAsync('python3', ['-c', script], {
		env: { ...process.env, HOME: home, CODEX_HOME: codexHome, XDG_DATA_HOME: path.join(home, '.local', 'share') },
		timeout: 10_000,
		windowsHide: true,
	});
	const rows = parseFastScanStdout(stdout).filter(r => r.engine === 'codex');
	assert.equal(rows.length, 1);
	assert.equal(rows[0].label, 'Minimal Schema Title');
});

test('local CodexRuntime.list reads state_5.sqlite titles and response_item user fallback', async t => {
	const home = await mkdtemp(path.join(os.tmpdir(), 'aexus-codex-local-'));
	t.after(() => rm(home, { recursive: true, force: true }));

	const codexHome = path.join(home, '.codex');
	const sessionsDir = path.join(codexHome, 'sessions', '2026', '12', '26');
	await mkdir(sessionsDir, { recursive: true });

	await writeFile(
		path.join(codexHome, 'session_index.jsonl'),
		JSON.stringify({ id: '019loc01-aaaa-7000-8000-000000000001', thread_name: 'Index Wins Local' }) + '\n',
		'utf8',
	);

	const db = new DatabaseSync(path.join(codexHome, 'state_5.sqlite'));
	try {
		db.exec('CREATE TABLE threads (id TEXT PRIMARY KEY, name TEXT, title TEXT, agent_nickname TEXT, first_user_message TEXT, updated_at INTEGER, archived INTEGER)');
		const ins = db.prepare('INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, 0)');
		const nowSec = Math.floor(Date.now() / 1000);
		ins.run('019loc01-aaaa-7000-8000-000000000001', 'SQLite Name', 'SQLite Title', '', '', nowSec);
		ins.run('019loc02-bbbb-7000-8000-000000000002', '019loc02-bbbb-7000-8000-000000000002', 'SQLite Local Title', '', 'ignored first msg', nowSec);
	} finally {
		db.close();
	}

	await writeFile(
		path.join(sessionsDir, 'rollout-2026-12-26-019loc01-aaaa-7000-8000-000000000001.jsonl'),
		JSON.stringify({ type: 'session_meta', payload: { id: '019loc01-aaaa-7000-8000-000000000001', cwd: '/proj/local' } }) + '\n',
		'utf8',
	);
	await writeFile(
		path.join(sessionsDir, 'rollout-2026-12-26-019loc02-bbbb-7000-8000-000000000002.jsonl'),
		JSON.stringify({ type: 'session_meta', payload: { id: '019loc02-bbbb-7000-8000-000000000002', cwd: '/proj/local' } }) + '\n',
		'utf8',
	);
	await writeFile(
		path.join(sessionsDir, 'rollout-2026-12-26-019loc03-cccc-7000-8000-000000000003.jsonl'),
		[
			JSON.stringify({ type: 'session_meta', payload: { id: '019loc03-cccc-7000-8000-000000000003', cwd: '/proj/local' } }),
			JSON.stringify({
				type: 'response_item',
				payload: {
					role: 'user',
					content: [
						{ type: 'input_text', text: '# AGENTS.md system block' },
						{ type: 'input_text', text: '<environment_context>skip</environment_context>' },
						{ type: 'input_text', text: 'Local response_item title\nsecond line' },
					],
				},
			}),
		].join('\n') + '\n',
		'utf8',
	);

	const { outputFiles } = await build({
		entryPoints: [path.join(repoRoot, 'extensions/aexus-agents/src/codex.ts')],
		external: ['vscode'],
		bundle: true,
		write: false,
		platform: 'node',
		format: 'cjs',
	});
	const vscodeMock = {
		EventEmitter: class {
			event = () => ({ dispose() {} });
			fire() {}
			dispose() {}
		},
		l10n: { t: (msg: string, ...args: unknown[]) => msg.replace(/\{(\d+)\}/g, (_, i) => String(args[Number(i)] ?? '')) },
		workspace: { getConfiguration: () => ({ get: () => undefined }) },
	};
	const req = createRequire(import.meta.url);
	const mod: { exports: Record<string, unknown> } = { exports: {} };
	new Function('module', 'exports', 'require', outputFiles[0].text)(
		mod,
		mod.exports,
		(id: string) => id === 'vscode' ? vscodeMock : req(id),
	);
	const CodexRuntime = mod.exports.CodexRuntime as new (
		executable: string,
		remoteTarget?: undefined,
	) => { list: (token: { isCancellationRequested: boolean }) => Promise<Array<{ id: string; label: string; customLabel?: boolean }>> };

	const prevCodexHome = process.env.CODEX_HOME;
	process.env.CODEX_HOME = codexHome;
	t.after(() => {
		if (prevCodexHome === undefined) { delete process.env.CODEX_HOME; }
		else { process.env.CODEX_HOME = prevCodexHome; }
	});
	const runtime = new CodexRuntime('codex');
	const list = await runtime.list({ isCancellationRequested: false });
	const byId = new Map(list.map(s => [s.id, s]));

	assert.equal(byId.get('019loc01-aaaa-7000-8000-000000000001')?.label, 'Index Wins Local');
	assert.equal(byId.get('019loc01-aaaa-7000-8000-000000000001')?.customLabel, true);
	assert.equal(byId.get('019loc02-bbbb-7000-8000-000000000002')?.label, 'SQLite Local Title');
	assert.equal(byId.get('019loc02-bbbb-7000-8000-000000000002')?.customLabel, undefined);
	assert.equal(byId.get('019loc03-cccc-7000-8000-000000000003')?.label, 'Local response_item title');
});

test('aexus-remote normalizeSessionMetaPayload validates sessionId, trims/truncates label, and ignores empty payloads', async () => {
	const extPath = path.join(repoRoot, 'extensions/aexus-remote/extension.js');
	const src = await readFile(extPath, 'utf8');
	const req = createRequire(extPath);
	const mod: { exports: Record<string, unknown> } = { exports: {} };
	new Function('module', 'exports', 'require', '__filename', '__dirname', src)(
		mod,
		mod.exports,
		(id: string) => id === 'vscode' ? {} : req(id),
		extPath,
		path.dirname(extPath),
	);
	const normalize = mod.exports._normalizeSessionMetaPayload as (body: unknown) => {
		engine?: string; folderPath?: string; sessionId?: string; label?: string; custom: boolean;
	} | undefined;

	assert.equal(typeof normalize, 'function');
	// Valid full payload
	assert.deepEqual(
		normalize({ engine: 'codex', folderPath: '/home/u/proj', sessionId: '019c0001-aaaa-7000-8000-000000000001', label: 'Fix login\nbug', custom: true }),
		{ engine: 'codex', folderPath: '/home/u/proj', sessionId: '019c0001-aaaa-7000-8000-000000000001', label: 'Fix login bug', custom: true },
	);
	// SessionId-only and label-only payloads both accepted
	assert.deepEqual(
		normalize({ engine: 'codex', sessionId: 'ses_abc:1/2' }),
		{ engine: 'codex', folderPath: undefined, sessionId: 'ses_abc:1/2', label: undefined, custom: false },
	);
	assert.deepEqual(
		normalize({ engine: 'codex', label: '  ' + 'x'.repeat(250) + '  ' }),
		{ engine: 'codex', folderPath: undefined, sessionId: undefined, label: 'x'.repeat(200), custom: false },
	);
	// Empty / no-op payloads rejected
	assert.equal(normalize(null), undefined);
	assert.equal(normalize({ engine: 'codex', folderPath: '/proj' }), undefined);
	assert.equal(normalize({ sessionId: '   ', label: '  \n\t ' }), undefined);
	// Unsafe sessionIds rejected (path traversal, spaces, shell metacharacters, >128 chars)
	assert.equal(normalize({ sessionId: '../etc/passwd', label: 'safe' }), undefined);
	assert.equal(normalize({ sessionId: 'abc;rm -rf /', label: 'safe' }), undefined);
	assert.equal(normalize({ sessionId: 'a'.repeat(129), label: 'safe' }), undefined);
});
