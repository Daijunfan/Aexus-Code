import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { createServer as createHttpServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import { build } from 'esbuild';
import { URI, Utils } from 'vscode-uri';
import { createServer } from 'node:net';
import * as path from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { defaultSecretaryTemplate, secretaryPrompt, visiblePrompt } from '../src/secretaryPrompt.ts';

const cli = fileURLToPath(new URL('../bin/ade.cjs', import.meta.url));

test('ADE CLI forwards messages and page arguments to the requested window', { skip: process.platform === 'win32' }, async t => {
	const home = await mkdtemp('/tmp/ade-cli-');
	t.after(() => rm(home, { recursive: true }));
	const dir = path.join(home, '.aexus-code', 'run');
	await mkdir(dir, { recursive: true, mode: 0o700 });
	const server = createServer(connection => {
		let request = '';
		connection.setEncoding('utf8');
		connection.on('data', part => {
			request += part;
			if (request.endsWith('\n')) {
				connection.end(JSON.stringify({ ok: true, result: JSON.parse(request) }) + '\n');
			}
		});
	});
	await new Promise<void>((resolve, reject) => {
		server.once('error', reject);
		server.listen(path.join(dir, process.pid + '.sock'), resolve);
	});
	t.after(() => server.close());
	const run = async (args: string[], input?: string) => {
		const result = promisify(execFile)(process.execPath, [cli, '--window', String(process.pid), ...args],
			{ env: { ...process.env, HOME: home }, timeout: 5000, windowsHide: true });
		result.child.stdin!.end(input);
		return JSON.parse((await result).stdout);
	};
	const text = '第一行 "quoted"\n第二行 $()';
	assert.deepEqual(await run(['secretary', 'ask', 'codex', '-', '--wait'], text), { ok: true, result: ['secretary', 'ask', 'codex', text, '--wait'] });
	const first = 'aexus-codex:/one';
	const second = 'aexus-claude:/two';
	assert.deepEqual((await run(['page', 'move', 'Main', '-', second], first)).result, ['page', 'move', 'Main', first, second]);
	for (const args of [
		['session', 'send', 'URI', 'help', '--wait'], ['session', 'send', 'URI', 'help'], ['session', 'help', 'URI', 'text'],
		['page', 'move', 'help'],
		['page', 'move', '--create', 'New Page', first, '--from', 'Page 1', second, '--from', 'Page 2', '--switch'],
		['page', 'move', '--background', '任务 A', second, '--to', 'Main', first, '任务 B'],
		['page', 'move', 'Main', '--from', 'Page 1', '--from', 'Page 2'],
		['page', 'new', '--background'], ['page', 'new', '--background', 'New Page'], ['page', 'new', 'New Page', '--background'],
	]) {
		assert.deepEqual(await run(args), { ok: true, result: args });
	}
});

test('Build command list and run exclude Work commands, including nested batches', async () => {
	const blocked = [
		'workbench.action.aexus.switchToWork', 'workbench.action.aexus.switchToBuild', 'workbench.action.aexus.toggleBuildWork',
		'aexus.workView.open', 'extension.AexusBot.sync',
	];
	const allowed = ['runCommands', 'workbench.action.quit'];
	const executed: string[] = [];
	const commands = {
		getCommands: async () => [...blocked, ...allowed],
		executeCommand: (id: string) => executed.push(id),
	};
	const { outputFiles } = await build({
		entryPoints: [path.resolve(import.meta.dirname, '../src/adeCli.ts')],
		platform: 'node', format: 'cjs', write: false,
	});
	const require = createRequire(import.meta.url);
	const mod = { exports: {} as typeof import('../src/adeCli.ts') };
	new Function('module', 'require', outputFiles[0].text)(mod, (id: string) => id === 'vscode' ? { commands } : require(id));
	const { dispatch } = mod.exports;
	assert.deepEqual(await dispatch(['command', 'list']), allowed);
	assert.deepEqual(await dispatch(['command', 'list', 'workVIEW']), []);
	for (const id of blocked) {
		await assert.rejects(dispatch(['command', 'run', id]), /registered command/);
	}
	const nested = { commands: [{ command: 'runCommands', args: { commands: [blocked[0]] } }] };
	await assert.rejects(dispatch(['command', 'run', 'runCommands', JSON.stringify([nested])]), /registered command/);
	await dispatch(['command', 'run', 'runCommands', JSON.stringify([{ commands: [allowed[1]] }])]);
	await dispatch(['command', 'run', 'workbench.action.quit']);
	assert.deepEqual(executed, allowed);
});

test('secretary preview matches the complete instructions before the user input', () => {
	const message = '查看项目\n用户请求：\n保留本行';
	const root = "/tmp/Window's path";
	for (const template of [defaultSecretaryTemplate, '协调秘书\n{{CLI}}', '自定义职责', '{{CLI}} list']) {
		const prefix = secretaryPrompt(root, '', template);
		assert.match(prefix, /仅限本窗口的 Build.*Work（aexus-bot）.*禁止调用 agents CLI.*~\/\.aexus-bot\//);
		assert.equal(secretaryPrompt(root, message, template), prefix + message);
		assert.ok(prefix.endsWith('\n用户请求：\n'));
		assert.equal(visiblePrompt(prefix.replace(/--window \d+/, '--window 1') + message, template), message);
		assert.equal(visiblePrompt(prefix.trimEnd(), template), '');
	}
	assert.ok(secretaryPrompt(root, '').includes('--window ' + process.pid));
	assert.equal(visiblePrompt(message), message);
});

test('CLI help includes each documented API once with its arguments and description', async () => {
	const { readFile } = await import('node:fs/promises');
	const catalog = JSON.parse(await readFile(new URL('../bin/ade-api.json', import.meta.url), 'utf8'));
	const help = execFileSync(process.execPath, [cli, 'help'], { encoding: 'utf8' });
	const names = new Set<string>();
	for (const group of catalog.groups) {
		assert.ok(group.category && group.title);
		for (const [name, args, description] of group.commands) {
			assert.ok(!names.has(name) && description, name);
			names.add(name);
			assert.ok(help.includes([name, args].filter(Boolean).join(' ') + '  ·  ' + description), name);
		}
	}
	for (const name of ['secretary new', 'session waiting', 'category move', 'page list']) { assert.ok(names.has(name)); }
});

const help = (...args: string[]) => execFileSync(process.execPath, [cli, ...args], { env: { ...process.env, AEXUS_CODE_WINDOW: 'invalid' }, encoding: 'utf8', windowsHide: true });

test('ADE page help and page move --help render the local API catalog', () => {
	const { usage, groups } = createRequire(import.meta.url)('../bin/ade-api.json');
	const page = [usage];
	const move = [usage];
	for (const { title, commands } of groups) {
		const lines = [];
		for (const [name, params, description] of commands) {
			if (!name.startsWith('page ')) { continue; }
			const line = '  ' + [name, params].filter(Boolean).join(' ') + '  ·  ' + description;
			lines.push(line);
			if (name === 'page move') { move.push('', title, line); }
		}
		if (lines.length) { page.push('', title, ...lines); }
	}
	assert.ok(move.length > 1);
	assert.equal(help('help', 'page'), page.join('\n') + '\n');
	assert.equal(help('page', 'help'), page.join('\n') + '\n');
	assert.equal(help('page', 'move', '--help'), move.join('\n') + '\n');
});

test('ADE help is local and matches categories, titles and commands', () => {
	const full = help();
	for (const flag of ['help', '--help', '-h']) { assert.equal(help(flag), full); }
	const sessions = help('help', 'SeSsIoN');
	for (const flag of ['help', '--help', '-h']) { assert.equal(help('session', flag), sessions); }
	assert.match(sessions, /session attach /);
	assert.doesNotMatch(sessions, /  (?:page list|category sessions|billing session) /);
	assert.match(help('help', '系统'), /  windows /);
	assert.match(help('help', '导入与层级'), /session attach /);
	assert.doesNotMatch(help('help', 'ATTACH'), /  session send /);
	const { usage, notes } = createRequire(import.meta.url)('../bin/ade-api.json');
	assert.ok(full.endsWith(notes.join('\n') + '\n'));
	assert.ok(sessions.startsWith(usage + '\n'));
	assert.ok(notes.every((note: string) => !sessions.includes(note)));
	const children = help('help', 'children').trimEnd().split('\n');
	assert.deepEqual(children.slice(0, 3), [usage, '', '导入与层级']);
	assert.equal(children.length, 4);
	assert.match(children[3], /^  session children URI \[--all\]  ·  .+/);
});

test('native attach, persistence and resume', async t => {
	const home = await mkdtemp(path.join(tmpdir(), 'ade-attach-'));
	t.after(() => rm(home, { recursive: true, force: true }));
	for (const key of ['HOME', 'USERPROFILE', 'CLAUDE_CONFIG_DIR', 'PI_CODING_AGENT_DIR', 'CODEX_HOME', 'XDG_DATA_HOME', 'DSH_HOME']) {
		const old = process.env[key];
		process.env[key] = key === 'CODEX_HOME' ? path.join(home, '.codex') : home;
		t.after(() => { if (old === undefined) { delete process.env[key]; } else { process.env[key] = old; } });
	}
	const token = { isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }) };
	const commands = new Map();
	const participants = new Map();
	const vscode = {
		Uri: Object.assign(URI, { joinPath: Utils.joinPath }), EventEmitter: class { dispose() {} }, CancellationError: class extends Error {},
		CancellationTokenSource: class { token = token; dispose() {} },
		l10n: { t: (text: string, ...args: string[]) => text.replace(/\{(\d+)\}/g, (_, i) => args[i]) },
		workspace: { onDidChangeConfiguration() {}, getConfiguration: () => ({ get: (key: string, fallback: unknown) => key === 'cliPaths' ? { agy: process.execPath, opencode: process.execPath } : fallback }) },
		commands: { registerCommand: (key: string, fn: Function) => commands.set(key, fn), executeCommand: (key: string, ...args: unknown[]) => commands.get(key)?.(...args) },
		ChatSessionStatus: {}, chat: {
			createChatParticipant: (key: string, fn: Function) => { participants.set(key, fn); return {}; }, registerChatSessionContentProvider() {},
			createChatSessionItemController: () => ({ createChatSessionItem: () => ({}), items: { replace() {}, add() {} } }),
		},
	};
	const src = path.resolve(import.meta.dirname, '../src');
	const { outputFiles } = await build({
		stdin: { resolveDir: src, contents: 'export * from "./extension"; export * from "./extensionSessionHelpers";' },
		external: ['vscode', './adeCli', './secretaryDocs'], bundle: true, write: false, platform: 'node', format: 'cjs',
	});
	const require = createRequire(import.meta.url);
	const mocks = new Map<string, unknown>([['vscode', vscode], ['./adeCli', { listenForCli: async () => {} }], ['./secretaryDocs', { registerSecretaryDocs() {} }]]);
	const mod = { exports: {} as any };
	new Function('module', 'require', '__dirname', outputFiles[0].text)(mod, (id: string) => mocks.get(id) ?? require(id), home);
	const { activate, definitions, recordProjectUri, findSessionById, isEqualOrParent, belongsToProject } = mod.exports;
	const runtime = (id: string, command = 'unused', target?: object) => definitions.find((d: { id: string }) => d.id === id).create(command, target);
	const project = URI.file(path.join(home, 'project'));
	const cwd = path.join(project.fsPath, 'child');
	await mkdir(cwd, { recursive: true });
	const id = '5e420118-01f8-4569-b14f-ec969cb66111';
	const session = { id, cwd, provisional: false };

	const createContext = () => {
		const state = new Map<string, any>([['runtimeCapsCache', { antigravity: { models: [{}], thinkingLevelsByModel: { model: ['high'] } } }]]);
		const context = { extensionUri: URI.file(src), subscriptions: [], globalState: {
			get: (key: string, fallback: unknown) => state.get(key) ?? fallback,
			update: (key: string, data: unknown) => state.set(key, JSON.parse(JSON.stringify(data))),
		} };
		return { state, context };
	};

	const linkedProject = async (t: TestContext) => {
		const dir = process.platform === 'darwin' ? await mkdtemp('/tmp/ade-workspace-') : path.join(home, 'alias');
		if (process.platform === 'darwin') { t.after(() => rm(dir, { recursive: true })); }
		else {
			await symlink(project.fsPath, dir, 'junction');
			t.after(() => rm(dir));
		}
		const physical = await realpath(dir);
		assert.notEqual(physical, dir);
		return { alias: URI.file(dir), physical };
	};

	await t.test('OpenCode create and attach keep the selected symlink URI across reloads', async t => {
		const { alias, physical } = await linkedProject(t);
		const { state, context } = createContext();
		const proto = Object.getPrototypeOf(runtime('opencode'));
		t.mock.method(proto, 'request', async () => ({ id, directory: physical, title: 'child' }));
		await activate(context);
		const create = commands.get('aexus.agentEngines.create');
		const child = await create('aexus-opencode', alias);
		assert.equal(child.projectUri.toString(), alias.toString());
		const [saved] = Object.values<any>(state.get('nativeSessions'));
		assert.equal(saved.cwd, alias.fsPath);
		assert.equal(saved.attachedProjectUri, alias.toString());
		await activate(context);
		const [restored] = await commands.get('aexus.agentEngines.catalog')();
		assert.equal(restored.projectUri.toString(), alias.toString());
		t.mock.method(proto, 'list', async () => [{ ...session, cwd: physical }]);
		const attached = await commands.get('aexus.agentEngines.attach')('opencode', id, alias);
		assert.equal(attached.projectUri.toString(), alias.toString());
	});

	await t.test('OpenCode discovery keeps catalog and sessions on the same project alias', async t => {
		const { alias, physical } = await linkedProject(t);
		const nestedRoot = process.platform === 'darwin' || process.platform === 'win32' ? physical.toUpperCase() : physical;
		const entries = [
			{ ...session, cwd: physical },
			{ ...session, id: 'nested', cwd: path.join(nestedRoot, 'Child') },
			{ ...session, id: 'sibling', cwd: physical + '-other' },
		];
		t.mock.method(Object.getPrototypeOf(runtime('opencode')), 'list', async () => entries);
		const { context } = createContext();
		await activate(context);
		const [listed] = await commands.get('aexus.agentEngines.sessions')('opencode', alias);
		const catalog = await commands.get('aexus.agentEngines.catalog')();
		const projects = new Map(catalog.map((entry: { nativeId: string; projectUri: URI }) => [entry.nativeId, entry.projectUri.fsPath]));
		assert.equal(listed.projectUri.fsPath, alias.fsPath);
		assert.equal(projects.get(id), listed.projectUri.fsPath);
		assert.equal(projects.get('nested'), path.join(alias.fsPath, 'Child'));
		assert.equal(projects.get('sibling'), physical + '-other');
	});

	await t.test('cold OpenCode history reads ordered SQLite messages and empty sessions without spawning', async t => {
		const dir = path.join(home, 'opencode');
		await mkdir(dir);
		t.after(() => rm(dir, { recursive: true, force: true }));
		const db = new DatabaseSync(path.join(dir, 'opencode.db'));
		const image = 'data:image/png;base64,AQID';
		const file = path.join(cwd, 'file.txt');
		try {
			db.exec(`
				CREATE TABLE session (id TEXT PRIMARY KEY);
				CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT);
				CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, time_created INTEGER, data TEXT);
			`);
			db.prepare("INSERT INTO session VALUES (?), ('empty'), ('unrelated')").run(id);
			const message = db.prepare('INSERT INTO message VALUES (?, ?, ?, ?)');
			message.run('reply', id, 3, '{"role":"assistant"}');
			message.run('prompt', id, 1, '{"role":"user"}');
			message.run('system', id, 2, '{"role":"system"}');
			message.run('other', 'unrelated', 1, '{"role":"user"}');
			const part = db.prepare('INSERT INTO part VALUES (?, ?, ?, ?)');
			part.run('p2', 'prompt', 2, '{"type":"text","text":"second"}');
			part.run('p1', 'prompt', 1, '{"type":"text","text":"first"}');
			part.run('p3', 'prompt', 3, '{"type":"text","text":"hidden","synthetic":true}');
			part.run('p4', 'prompt', 4, JSON.stringify({ type: 'file', url: image }));
			part.run('p5', 'prompt', 5, JSON.stringify({ type: 'file', url: 'data:text/plain;base64,AQID', source: { path: file } }));
			part.run('p6', 'reply', 6, '{"type":"text","text":"done"}');
		} finally { db.close(); }

		const provider = runtime('opencode');
		const spawn = t.mock.method(createRequire(import.meta.url)('node:child_process'), 'spawn', () => assert.fail('unexpected child process'));
		const endpoint = t.mock.method(provider, 'getEndpoint', () => assert.fail('unexpected server startup'));
		const start = performance.now();
		assert.deepEqual(await provider.history(session, token), [
			{ id: 'prompt', role: 'user', text: 'first\nsecond', images: [image], files: [file] },
			{ id: 'reply', role: 'assistant', text: 'done' },
		]);
		assert.deepEqual(await provider.history({ ...session, id: 'empty' }, token), []);
		const elapsed = performance.now() - start;
		t.diagnostic('SQLite history + empty session: ' + elapsed.toFixed(1) + ' ms');
		assert.ok(elapsed < 1000);
		assert.equal(endpoint.mock.callCount(), 0);

		await t.test('an unknown ID in an existing database falls back to HTTP', async t => {
			assert.equal(provider.readLocalMessages('external'), undefined);
			const server = createHttpServer((req, res) => {
				if (!req.url?.startsWith('/session/external/message?')) { res.writeHead(404).end(); return; }
				res.end(JSON.stringify([{ info: { id: 'reply', role: 'assistant' }, parts: [{ type: 'text', text: 'from HTTP' }] }]));
			});
			await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
			t.after(() => server.close());
			const { port } = server.address() as { port: number };
			endpoint.mock.mockImplementation(async () => ({ url: 'http://127.0.0.1:' + port, password: '' }));
			assert.deepEqual(await provider.history({ ...session, id: 'external' }, token), [{ id: 'reply', role: 'assistant', text: 'from HTTP' }]);
		});
		assert.equal(spawn.mock.callCount(), 0);
	});

	await t.test('OpenCode uses the API for a live endpoint, a remote host or a missing database', async () => {
		const live = runtime('opencode');
		live.sessionServerKeys.set(id, 'live');
		live.servers.set('live', { endpoint: Promise.resolve({}) });
		const remote = runtime('opencode', 'unused', { os: 'linux' });
		for (const provider of [live, remote, runtime('opencode')]) {
			if (provider === live || provider === remote) { provider.readLocalMessages = () => assert.fail('unexpected local read'); }
			provider.request = async () => [{ info: { id, role: 'assistant' }, parts: [{ type: 'text', text: 'live' }] }];
			assert.deepEqual(await provider.history(session, token), [{ id, role: 'assistant', text: 'live' }]);
		}
	});

	await t.test('attach preserves the selected project and the CLI data root across state reloads', async t => {
		const dir = path.join(home, '.gemini', 'antigravity-cli');
		await mkdir(dir, { recursive: true });
		const db = new DatabaseSync(path.join(dir, 'conversation_summaries.db'));
		db.exec('CREATE TABLE conversation_summaries (conversation_id TEXT, title TEXT, workspace_uris TEXT, app_data_dir TEXT)');
		db.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?)').run(id, 'old', JSON.stringify([URI.file(cwd).toString()]), 'antigravity-cli');
		db.close();
		const { state, context } = createContext();
		await activate(context);
		const attach = (...args: unknown[]) => commands.get('aexus.agentEngines.attach')(...args);
		await assert.rejects(attach('antigravity', id, URI.file(project.fsPath.slice(0, -1))), /not found in this project/);
		assert.equal(state.has('nativeSessions'), false);
		const attached = await attach('aexus-antigravity', id, project);
		assert.equal(attached.projectUri.toString(), project.toString());
		const [record] = Object.values<any>(state.get('nativeSessions'));
		assert.equal(record.cwd, cwd);
		assert.equal(record.appDataDir, 'antigravity-cli');
		assert.equal(record.provisional, false);
		assert.equal(record.preserveSessionId, true);
		assert.equal(record.attachedProjectUri, project.toString());
		assert.equal(recordProjectUri(record).toString(), project.toString());
		await activate(context);
		const catalog = await commands.get('aexus.agentEngines.catalog')();
		assert.equal(catalog.find((item: { nativeId: string }) => item.nativeId === id)?.projectUri.toString(), project.toString());
		const prompt = 'help\n保留原文和空格  ';
		const send = t.mock.method(Object.getPrototypeOf(runtime('antigravity')), 'send', async () => { throw new Error('stop before dispatch'); });
		await assert.rejects(participants.get('aexus-antigravity')({ prompt, references: [] }, { chatSessionContext: { chatSessionItem: attached } }, {}, token), /stop before dispatch/);
		assert.equal(send.mock.calls[0].arguments[1], prompt);
		const ide = { ...session, id: 'ide-session', cwd: project.fsPath, appDataDir: 'antigravity', label: 'IDE', created: 1, updated: 1 };
		t.mock.method(Object.getPrototypeOf(runtime('antigravity')), 'list', async () => [ide]);
		const savedIde = () => Object.values<any>(state.get('nativeSessions')).find(entry => entry.id === ide.id);
		await attach('antigravity', ide.id);
		assert.equal(savedIde().preserveSessionId, true);
		assert.equal(savedIde().attachedProjectUri, undefined);
		await attach('antigravity', ide.id, project);
		assert.equal(savedIde().preserveSessionId, true);
		assert.equal(savedIde().attachedProjectUri, project.toString());
		assert.equal(Object.values<any>(state.get('nativeSessions')).find(entry => entry.id === id)?.appDataDir, 'antigravity-cli');
		assert.equal(isEqualOrParent('C:\\Root\\child', 'c:\\root', true), true);
		assert.equal(isEqualOrParent('C:\\Root2', 'C:\\Root', true), false);
	});

	await t.test('CLI and IDE use different ACP clients and never replace a missing session', { skip: process.platform === 'win32' }, async () => {
		await build({ entryPoints: [path.join(src, 'engineProcess.ts')], bundle: true, platform: 'node', outfile: path.join(home, 'engineProcess.js') });
		const fake = path.join(home, 'agy');
		await writeFile(fake, `#!/usr/bin/env node
			require('node:readline').createInterface({input:process.stdin}).on('line', line => {
				const {id,method} = JSON.parse(line);
				const result = method === 'initialize' ? {agentCapabilities:{loadSession:true}} : {sessionId:'replaced'};
				const error = {code:-32602,message:process.argv.slice(2).join(' ') + ' ' + method + ' not found'};
				console.log(JSON.stringify(method === 'session/load' ? {id,error} : {id,result}));
			});
		`, { mode: 0o700 });
		const agy = runtime('antigravity', fake);
		try {
			for (const binding of [{ preserveSessionId: true }, { attachedProjectUri: project.toString() }, { appDataDir: 'antigravity-cli' }]) {
				const appDataDir = binding.appDataDir ?? 'antigravity';
				const record = { ...session, ...binding };
				await assert.rejects(agy.send(record, 'test', {}, token), new RegExp('Cannot resume ACP session .*acp --app_data_dir=' + appDataDir + ' session/load'));
				assert.equal(record.id, id);
			}
		} finally { agy.dispose(); }
	});

	await t.test('Codex keeps bound thread IDs on resume failure', async () => {
		const codex = runtime('codex');
		for (const [binding, error] of [
			[{ preserveSessionId: true }, new Error('no rollout found')],
			[{ attachedProjectUri: project.toString() }, new Error('thread not found')],
			[{ appDataDir: 'antigravity-cli' }, Object.assign(new Error('invalid params'), { code: -32602 })],
		] as const) {
			const calls: string[] = [];
			codex.ensureSlot = async () => ({ loaded: new Set(), client: { request(method: string) { calls.push(method); throw error; } } });
			const record = { ...session, ...binding };
			await assert.rejects(codex.prepareSession(record, {}, token), /Cannot resume Codex thread/);
			assert.deepEqual(calls, ['thread/resume']);
			assert.equal(record.id, id);
		}
	});

	await t.test('Kilo and OpenCode never POST a replacement for a preserved ID without a project URI', async t => {
		const posts: string[] = [];
		const server = createHttpServer((req, res) => {
			const route = req.url!.split('?')[0];
			if (route === '/event') {
				res.writeHead(200, { 'Content-Type': 'text/event-stream' }).end(': connected\n\n');
				return;
			}
			if (req.method === 'POST') { posts.push(route); }
			res.writeHead(404, { 'Content-Type': 'application/json' }).end('{"message":"Session not found"}');
		});
		await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
		t.after(() => server.close());
		const { port } = server.address() as { port: number };
		for (const engine of ['kilo', 'opencode']) {
			const provider = runtime(engine);
			provider.getEndpoint = async () => ({ url: 'http://127.0.0.1:' + port, password: 'fixture' });
			const record = { ...session, preserveSessionId: true };
			await assert.rejects(provider.send(record, 'test', { progress() {} }, token), /Cannot resume session/);
			assert.deepEqual(posts.splice(0), ['/session/' + id + '/message'], engine);
			assert.equal(record.id, id);
		}
	});

	await t.test('Claude only uses --resume for a preserved ID without a project URI or transcript', async () => {
		const provider = runtime('claude');
		const calls: string[][] = [];
		provider.streamPersistentClaudeRun = async (_session: unknown, { args }: { args: string[] }) => {
			calls.push(args);
			throw new Error('No conversation found with session ID ' + id);
		};
		const record = { ...session, preserveSessionId: true };
		await assert.rejects(provider.send(record, 'test', {}, token), /No conversation found/);
		assert.equal(calls.length, 1);
		assert.deepEqual(calls[0].slice(-2), ['--resume', id]);
		assert.ok(!calls[0].includes('--session-id'));
		assert.equal(record.id, id);
		assert.equal(record.provisional, false);
	});

	await t.test('old native sessions survive recency limits and Pi send recovers a missing file', async () => {
		for (const [engine, group, name, header] of [
			['pi', 'sessions/pi', 'custom.jsonl', { type: 'session', id, cwd }],
			['codex', '.codex/sessions/codex', 'rollout-2026-' + id + '.jsonl', { type: 'session_meta', payload: { id, cwd } }],
			['claude', 'projects/claude', id + '.jsonl', { type: 'user', sessionId: id, cwd, message: { role: 'user', content: 'first' } }],
		] as const) {
			const dir = path.join(home, group);
			await mkdir(dir, { recursive: true });
			const file = path.join(dir, name);
			await writeFile(file, JSON.stringify(header) + '\n');
			await utimes(file, 1, 1);
			await Promise.all(Array.from({ length: 251 }, (_, i) => writeFile(path.join(dir, 'rollout-' + i + '.jsonl'), '')));
			const provider = runtime(engine);
			assert.equal((await findSessionById(provider, id, token, project.fsPath))?.file, file, engine);
			if (engine === 'pi') {
				provider.ensureDaemonSlot = async () => { throw new Error('stop before spawn'); };
				const record = { ...session, file: undefined };
				await assert.rejects(provider.send(record, 'test', {}, token), /stop before spawn/);
				assert.equal(record.file, file);
			}
		}
	});

	await t.test('Kilo, Cline and DSH look up the native ID outside recent results', { skip: process.platform === 'win32' }, async () => {
		const fake = path.join(home, 'list-cli');
		await writeFile(fake, `#!/usr/bin/env node
			const args = process.argv.slice(2);
			const all = args.includes('--all') || Number(args[args.indexOf('--limit') + 1]) > 500;
			console.log(JSON.stringify(all ? [${JSON.stringify({ id, sessionId: id, cwd, directory: cwd })}] : []));
		`, { mode: 0o700 });
		const dir = path.join(home, 'storages', 'session_projcache', 'sessions');
		await mkdir(dir, { recursive: true });
		await writeFile(path.join(dir, id + '.json'), JSON.stringify({ cwd, title: 'old' }));
		for (const engine of ['kilo', 'cline', 'dsh']) {
			assert.equal((await findSessionById(runtime(engine, fake), id, token, project.fsPath))?.cwd, cwd, engine);
		}
	});

	await t.test('SSH lookups resolve old subdirectory sessions against the remote root', { skip: process.platform === 'win32' }, async () => {
		const sshExecutable = path.join(home, 'ssh-fixture');
		await writeFile(sshExecutable, '#!/bin/sh\nfor arg do command=$arg; done\nexec sh -c "$command"\n', { mode: 0o700 });
		const target = { authority: 'fixture', alias: 'fixture', os: 'linux', remoteHome: home, sshExecutable };
		await mkdir(path.join(home, 'opencode'));
		const db = new DatabaseSync(path.join(home, 'opencode', 'opencode.db'));
		db.exec('CREATE TABLE session (id TEXT, directory TEXT, title TEXT, time_created INTEGER, time_updated INTEGER, time_archived INTEGER, parent_id TEXT)');
		const add = db.prepare("INSERT INTO session VALUES (?, ?, 'test', 0, ?, NULL, NULL)");
		add.run(id, cwd, 0);
		for (let i = 1; i <= 301; i++) { add.run(String(i), cwd, i); }
		db.close();
		for (const engine of ['antigravity', 'claude', 'codex', 'pi', 'opencode']) {
			const found = await findSessionById(runtime(engine, 'unused', target), id, token, project.fsPath);
			assert.equal(found?.cwd, cwd, engine);
			if (engine === 'antigravity') { assert.equal(found.appDataDir, 'antigravity-cli'); }
		}
		assert.equal(await belongsToProject(cwd, project.fsPath, token, target), true);
		assert.equal(await belongsToProject(cwd, project.fsPath.slice(0, -1), token, target), false);
	});
});
