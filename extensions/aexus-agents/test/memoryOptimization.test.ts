/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { build } from 'esbuild';
import { URI, Utils } from 'vscode-uri';
import { CodexLiveSessions } from '../src/codexLiveSessions.ts';

const src = path.resolve(import.meta.dirname, '../src');
const token = { isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }) };
const commands = new Map();
const vscode = {
	Uri: Object.assign(URI, { joinPath: Utils.joinPath }),
	EventEmitter: class { dispose() {} },
	CancellationTokenSource: class { token = token; dispose() {} },
	l10n: { t: (text: string) => text },
	workspace: { getConfiguration: () => ({ get: (key: string, fallback: unknown) => key === 'cliPaths' ? { codex: process.execPath } : fallback }), onDidChangeConfiguration() {} },
	commands: { registerCommand: (name: string, handler: Function) => commands.set(name, handler), executeCommand: async () => undefined },
	ChatSessionStatus: {}, chat: {
		createChatParticipant: () => ({}), registerChatSessionContentProvider() {},
		createChatSessionItemController: () => ({ createChatSessionItem: () => ({}), items: { replace() {}, add() {} } }),
	},
};
const { outputFiles } = await build({
	stdin: { resolveDir: src, contents: 'export * from "./extension"; export * from "./codex"; export * from "./agentEnvIsolation";' },
	external: ['vscode', './adeCli', './secretaryDocs'], bundle: true, write: false, platform: 'node', format: 'cjs',
});
const require = createRequire(import.meta.url);
const mocks = new Map<string, unknown>([['vscode', vscode], ['./adeCli', { listenForCli: async () => {} }], ['./secretaryDocs', { registerSecretaryDocs() {} }]]);
const mod = { exports: {} as any };
new Function('module', 'require', '__dirname', outputFiles[0].text)(mod, (id: string) => mocks.get(id) ?? require(id), src);
const { activate, deactivate, CodexRuntime, SHARED_PURE_SCOPE_KEY } = mod.exports;

function fixture(t: TestContext) {
	const home = mkdtempSync(path.join(tmpdir(), 'ade-memory-'));
	const db = new DatabaseSync(path.join(home, 'state_5.sqlite'));
	t.after(() => { db.close(); rmSync(home, { recursive: true, force: true }); });
	const runtime = new CodexRuntime('unused');
	runtime.codexHome = home;
	const rollout = (id: string, filename = id, dir = 'sessions') => {
		mkdirSync(path.join(home, dir), { recursive: true });
		const file = path.join(home, dir, 'rollout-' + filename + '.jsonl');
		writeFileSync(file, JSON.stringify({ type: 'session_meta', payload: { id, cwd: home } }) + '\n');
		return file;
	};
	return { home, db, runtime, rollout };
}

test('only the 120 newest rollout IDs reach SQLite and larger lookups use bounded parameters', async t => {
	const { home, db, runtime, rollout } = fixture(t);
	db.exec('CREATE TABLE threads (id TEXT PRIMARY KEY, title TEXT)');
	const insert = db.prepare('INSERT INTO threads VALUES (?, ?)');
	const ids = Array.from({ length: 260 }, () => randomUUID());
	for (const id of ids) { insert.run(id, 'Title ' + id); }
	for (const id of ids.slice(0, 120)) { rollout(id); }
	const old = rollout(ids[120]);
	utimesSync(old, 1, 1);
	const prepare = t.mock.method(DatabaseSync.prototype, 'prepare');
	const sessions = await runtime.list(token);
	assert.equal(sessions.length, 120);
	for (const session of sessions) {
		assert.ok(ids.slice(0, 120).includes(session.id));
		assert.equal(session.label, 'Title ' + session.id);
	}
	assert.equal(runtime.readLocalSqliteTitles(home, ids).size, ids.length);
	const queries = prepare.mock.calls.map(c => c.arguments[0]).filter(sql => sql.includes('FROM threads'));
	assert.deepEqual(queries.map(sql => sql.match(/\?/g)?.length), [120, 128, 128, 4]);
	assert.ok(queries.every(sql => sql.includes('WHERE id IN (')));
});

test('renamed files use metadata IDs, index names win and archived rows keep rollout fallback', async t => {
	const { db, runtime, home, rollout } = fixture(t);
	db.exec('CREATE TABLE threads (id TEXT PRIMARY KEY, name TEXT, title TEXT, archived INTEGER)');
	const insert = db.prepare('INSERT INTO threads VALUES (?, ?, ?, ?)');
	const id = "legacy'id";
	rollout(id, 'unknown');
	insert.run(id, 'Edited', 'Auto', null);
	const [legacy] = await runtime.list(token);
	assert.equal(legacy.label, 'Edited');
	assert.equal(legacy.customLabel, true);
	writeFileSync(path.join(home, 'session_index.jsonl'), JSON.stringify({ id, thread_name: 'Index' }));
	assert.equal((await runtime.list(token))[0].label, 'Index');
	const archived = randomUUID();
	rollout(archived, archived, 'archived_sessions');
	insert.run(archived, 'Archived', '', 1);
	const [session] = await runtime.list(token, home, archived);
	assert.equal(session.id, archived);
	assert.equal(session.customLabel, undefined);
	assert.notEqual(session.label, 'Archived');
});

test('local auto titles shrink once on load and on save, preserving protected titles and skipping identical writes', async t => {
	const { home } = fixture(t);
	for (const key of ['HOME', 'USERPROFILE', 'CODEX_HOME']) {
		const old = process.env[key];
		process.env[key] = home;
		t.after(() => { if (old === undefined) { delete process.env[key]; } else { process.env[key] = old; } });
	}
	const file = path.join(home, 'native-sessions-v1.json');
	const title = 'a'.repeat(239) + 'b'.repeat(1000);
	const base = { engine: 'codex', cwd: home, label: title, initialTitle: title, created: 1, updated: 1, provisional: false };
	const variants = [{}, { customLabel: true }, { pendingTitle: title }, { supersededLabels: ['old'] }, { secretary: true },
		{ provisional: true }, { unmaterialized: true }, { cloudProjectUri: 'aexus-ssh://host/project' },
		{ engine: 'claude', metadata: { value: title } }, { provisional: undefined }, { cwd: path.join(home, 'secretary') }];
	const records = Object.fromEntries(variants.map((v, i) => ['key' + i, { ...base, id: String(i), ...v }]));
	writeFileSync(file, JSON.stringify(records));
	const context = {
		extensionUri: URI.file(src), globalStorageUri: URI.file(home), subscriptions: [] as { dispose?(): void }[],
		globalState: { get: (_key: string, fallback: unknown) => fallback, update: async () => {} },
	};
	t.after(() => { for (const sub of context.subscriptions) { sub?.dispose?.(); } });
	await activate(context);
	const read = () => JSON.parse(readFileSync(file, 'utf8'));
	const stored = read();
	const expected = 'a'.repeat(239) + '…';
	assert.equal(stored.key0.label, expected);
	assert.equal(stored.key0.initialTitle, expected);
	for (let i = 1; i < variants.length; i++) {
		assert.equal(stored['key' + i].label, title, 'protected label ' + i);
		assert.equal(stored['key' + i].initialTitle, title);
	}
	assert.deepEqual(stored.key8.metadata, { value: title });
	t.mock.method(CodexRuntime.prototype, 'list', async () => [{ ...base, id: 'attached' }]);
	const attach = commands.get('aexus.agentEngines.attach');
	await attach('codex', 'attached', URI.file(home), { bindProject: true });
	assert.equal(read()['codex:attached'].label, expected);
	utimesSync(file, 1, 1);
	await attach('codex', 'attached', undefined, { bindProject: true });
	await deactivate();
	assert.equal(statSync(file).mtimeMs, 1000);
	await activate(context);
	assert.equal(statSync(file).mtimeMs, 1000);
});

test('rollout cache eviction preserves all live sessions and rebuilds evicted state', async t => {
	const { home, db, rollout } = fixture(t);
	db.exec('CREATE TABLE threads (id TEXT, cwd TEXT, rollout_path TEXT, name TEXT, created_at INTEGER, updated_at INTEGER, archived INTEGER, source TEXT)');
	const insert = db.prepare("INSERT INTO threads VALUES (?, ?, ?, '', 1, unixepoch(), 0, 'cli')");
	for (let i = 0; i < 513; i++) {
		const file = rollout(String(i));
		writeFileSync(file, JSON.stringify({ type: 'event_msg', payload: { type: 'task_started' } }) + '\n');
		insert.run(String(i), home, file);
	}
	const live = new CodexLiveSessions();
	assert.equal((await live.active(home)).length, 513);
	assert.equal(live['cache'].size, 512);
	assert.equal((await live.active(home)).length, 513);
	db.exec('UPDATE threads SET archived = 1');
	await live.active(home);
	assert.equal(live['cache'].size, 0);
});

test('active slots retain subtask routing and model pins until safe hibernation', () => {
	const runtime = new CodexRuntime('unused');
	runtime.session({ id: 'root', cwd: '/' });
	runtime.session({ id: 'child', parentThreadId: 'root', cwd: '/' });
	for (let i = 0; i < 600; i++) { runtime.session({ id: String(i), cwd: '/' }); }
	const slot = { loaded: new Set(['child', 'root']), activeTurns: 1 };
	runtime.clientSlots.set(SHARED_PURE_SCOPE_KEY, slot);
	runtime.sessionScopeKeys.set('root', SHARED_PURE_SCOPE_KEY);
	runtime.threadModelOverrides.set('root', 'fallback');
	runtime.hibernateSession('root');
	assert.equal(runtime.belongsTo('child', 'root'), true);
	assert.equal(runtime.threadModelOverrides.get('root'), 'fallback');
	slot.activeTurns = 0;
	runtime.hibernateSession('root');
	assert.equal(runtime.threadModelOverrides.has('root'), false);
	assert.equal(runtime.knownSessions.has('root'), false);
});

test('completed usage is bounded, consumable once, and retains in-flight tool errors', async () => {
	const runtime = new CodexRuntime('unused');
	runtime.prepareSession = runtime.hydrateLocalModelsCacheOnce = async () => {};
	runtime.shouldRequestReasoningSummary = async () => false;
	let packet: (event: unknown) => void;
	const client = {
		onPacket(listener: typeof packet) { packet = listener; return { dispose() {} }; },
		async request(_method: string, { threadId }: { threadId: string }) {
			const turn = { id: 'turn' };
			packet({ method: 'thread/tokenUsage/updated', params: { threadId, tokenUsage: { total: { inputTokens: 20, outputTokens: 10, totalTokens: 30 } } } });
			packet({ method: 'item/completed', params: { threadId, item: { id: 'tool', type: 'commandExecution', exitCode: 1 } } });
			packet({ method: 'turn/completed', params: { threadId, turn } });
			return { turn };
		},
	};
	runtime.ensureSlot = async () => ({ client, loaded: new Set(), handledRequestIds: new Set() });
	for (let i = 0; i < 513; i++) {
		await runtime.send({ id: String(i), cwd: '/' }, 'hello', {}, token);
	}
	assert.equal(runtime.lastTurnUsageBySession.size, 512);
	assert.equal(runtime.lastRawThreadUsageBySession.size, 512);
	const last = runtime.consumeLastTurnUsage('512');
	assert.equal(last.totalTokens, 30);
	assert.equal(last.hadToolError, true);
	assert.equal(runtime.consumeLastTurnUsage('512'), undefined);
	assert.equal(runtime.consumeLastTurnUsage('0'), undefined);
});
