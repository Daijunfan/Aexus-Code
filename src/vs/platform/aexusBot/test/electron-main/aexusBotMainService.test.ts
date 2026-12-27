/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { EventEmitter, once } from 'events';
import { promises as fs } from 'fs';
import type { Server } from 'http';
import { tmpdir } from 'os';
import sinon from 'sinon';
import { Emitter, Event } from '../../../../base/common/event.js';
import { DisposableStore } from '../../../../base/common/lifecycle.js';
import { basename, join } from '../../../../base/common/path.js';
import { ProxyChannel } from '../../../../base/parts/ipc/common/ipc.js';
import { upcastPartial } from '../../../../base/test/common/mock.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../base/test/common/utils.js';
import { BrowserViewPresentation, BrowserViewStorageScope } from '../../../browserView/common/browserView.js';
import type { BrowserView } from '../../../browserView/electron-main/browserView.js';
import type { IBrowserViewMainService } from '../../../browserView/electron-main/browserViewMainService.js';
import type { IConfigurationService } from '../../../configuration/common/configuration.js';
import type { IEnvironmentMainService } from '../../../environment/electron-main/environmentMainService.js';
import { ILifecycleMainService, ShutdownEvent, ShutdownReason } from '../../../lifecycle/electron-main/lifecycleMainService.js';
import { NullLogService } from '../../../log/common/log.js';
import type { IAexusBotDownloadEvent, IAexusBotMainService } from '../../common/aexusBot.js';
import { AexusBotMainService } from '../../electron-main/aexusBotMainService.js';

suite('AexusBotMainService', () => {
	const disposables = ensureNoDisposablesAreLeakedInTestSuite();
	let root: string;
	let appRoot: string;
	let service: AexusBotMainService;
	let lifecycle: Emitter<ShutdownEvent>;
	let server: Server | undefined;
	let view: BrowserView | undefined;
	let savedEnv: NodeJS.ProcessEnv;

	setup(async () => {
		root = await fs.mkdtemp(join(tmpdir(), 'aexus-bot-service-'));
		appRoot = root;
		savedEnv = Object.fromEntries(['AEXUS_BOT_HOME', 'AEXUS_BOT_EMBEDDED_DIR', 'AEXUS_ADE_TOKEN', 'ade_control_socket', 'AEXUS_WORK_BUILD_API_GRANTED', 'AEXUS_DISABLE_PERSISTENT_WORK_DAEMON'].map(key => [key, process.env[key]]));
		process.env.AEXUS_BOT_HOME = root;
		process.env.AEXUS_BOT_EMBEDDED_DIR = root;
		process.env.AEXUS_DISABLE_PERSISTENT_WORK_DAEMON = '1';
		lifecycle = disposables.add(new Emitter<ShutdownEvent>());
		service = disposables.add(new AexusBotMainService(
			upcastPartial<IBrowserViewMainService>({ tryGetBrowserView: id => id === 'work' ? view : undefined }),
			upcastPartial<IEnvironmentMainService>({ get appRoot() { return appRoot; }, isBuilt: true }),
			upcastPartial<ILifecycleMainService>({ onWillShutdown: lifecycle.event }),
			new NullLogService(),
			upcastPartial<IConfigurationService>({ getValue: () => undefined }),
		));
	});

	teardown(async () => {
		await service.shutdown();
		view = undefined;
		if (server) {
			server.close();
			server.closeAllConnections();
			server = undefined;
		}
		for (const [key, value] of Object.entries(savedEnv)) {
			if (value === undefined) {
				delete process.env[key];
			} else {
				process.env[key] = value;
			}
		}
		await fs.rm(root, { recursive: true, force: true });
	});

	async function daemon(source: string): Promise<void> {
		await fs.mkdir(join(root, 'out', 'main'), { recursive: true });
		await fs.writeFile(join(root, 'package.json'), '{"type":"commonjs"}');
		await fs.writeFile(join(root, 'out', 'main', 'daemon.js'), source);
	}

	async function external(bootstrapStatus = 401): Promise<string> {
		const { createServer } = await import('http');
		await fs.writeFile(join(root, 'control.token'), 'test-token\n');
		server = createServer(async (req, res) => {
			const chunks: Buffer[] = [];
			for await (const chunk of req) {
				chunks.push(chunk);
			}
			const body = Buffer.concat(chunks).toString();
			if (req.url === '/api/health') {
				res.end('OK');
				return;
			}
			if (req.method === 'GET' && req.url === '/api/bootstrap') {
				res.writeHead(req.headers.cookie === 'aexus_bot_session=logged-in' ? bootstrapStatus : 401).end();
				return;
			}
			if (req.method === 'POST' && req.headers.origin === 'http://' + req.headers.host && req.url === '/api/login' && body === '{"token":"test-token"}') {
				res.setHeader('Set-Cookie', 'aexus_bot_session=logged-in; HttpOnly; SameSite=Strict; Path=/');
				res.end('{}');
				return;
			}
			res.writeHead(403).end();
		});
		server.listen(0, '127.0.0.1');
		await once(server, 'listening');
		const address = server.address();
		assert.ok(address && typeof address !== 'string');
		const port = address.port;
		await fs.writeFile(join(root, 'web-runtime.json'), JSON.stringify({ port, url: 'https://invalid.example', pid: process.pid }));
		return `http://127.0.0.1:${port}`;
	}

	test('concurrent starts own one daemon and lifecycle joins its IPC shutdown', async () => {
		await daemon(`
			const fs = require('fs'), env = process.env;
			fs.appendFileSync('starts', JSON.stringify([env.ELECTRON_RUN_AS_NODE, env.AEXUS_BOT_WEB, env.AEXUS_BOT_WEB_HOST,
				env.AEXUS_BOT_WEB_PORT, env.AEXUS_BOT_HOME, env.AEXUS_BOT_PACKAGE_ROOT, Object.keys(env).filter(k => /^(VSCODE_|NODE_CHANNEL_)/.test(k))]));
			process.on('message', message => {
				fs.writeFileSync('stop', message.type);
				process.exit(0);
			});
			process.send({type: 'aexus-bot:ready', url: 'http://127.0.0.1:32123', port: 32123, pid: process.pid});
		`);
		const states: string[] = [];
		const listener = service.onDidChangeStatus(status => states.push(status.state));
		const [first, second] = await Promise.all([service.ensureStarted(), service.ensureStarted()]);
		assert.deepStrictEqual(first, { state: 'ready', url: 'http://127.0.0.1:32123', port: 32123 });
		assert.deepStrictEqual(second, first);
		assert.deepStrictEqual(JSON.parse(await fs.readFile(join(root, 'starts'), 'utf8')), ['1', '1', '127.0.0.1', '0', root, root, []]);
		let joined: Promise<void> | undefined;
		lifecycle.fire({ reason: ShutdownReason.QUIT, join(id, promise) { assert.strictEqual(id, 'aexusBot'); joined = promise; } });
		assert.ok(joined);
		await joined;
		listener.dispose();
		assert.deepStrictEqual(states, ['starting', 'ready', 'stopped']);
		assert.strictEqual(await fs.readFile(join(root, 'stop'), 'utf8'), 'aexus-bot:shutdown');
	});

	test('forwards only light and dark daemon theme requests through the renderer proxy', async () => {
		await daemon(`
			process.on('message', () => process.exit(0));
			process.send({ type: 'aexus-bot:theme', theme: 'system' });
			process.send({ type: 'aexus-bot:theme', theme: 'light' });
			process.send({ type: 'aexus-bot:theme', theme: 'dark' });
			process.send({ type: 'aexus-bot:ready', port: 32123 });
		`);
		const channel = ProxyChannel.fromService(service, disposables.add(new DisposableStore()));
		const proxy = ProxyChannel.toService<IAexusBotMainService>({
			listen: (event, arg) => channel.listen(undefined, event, arg),
			call: (command, arg) => channel.call(undefined, command, arg)
		});
		const themes: string[] = [];
		disposables.add(proxy.onDidRequestTheme(theme => themes.push(theme)));
		assert.strictEqual((await service.ensureStarted()).state, 'ready');
		assert.deepStrictEqual(themes, ['light', 'dark']);
	});

	test('reports a conflicting runtime lock without deleting it and retries after release', async () => {
		await daemon('process.exit(1)');
		await fs.writeFile(join(root, 'runtime.lock'), 'standalone');
		assert.strictEqual((await service.ensureStarted()).state, 'lock-conflict');
		assert.strictEqual(await fs.readFile(join(root, 'runtime.lock'), 'utf8'), 'standalone');
		await fs.unlink(join(root, 'runtime.lock'));
		assert.strictEqual((await service.restart()).state, 'error');
	});

	test('accepts healthy runtime metadata without IPC ready and falls back to SIGTERM', async function () {
		this.timeout(6000);
		await daemon(`
			const fs = require('fs');
			const server = require('http').createServer((req, res) => res.writeHead(req.url === '/api/health' ? 200 : 404).end());
			server.listen(0, '127.0.0.1', () => fs.writeFileSync('web-runtime.json', JSON.stringify({ pid: process.pid, port: server.address().port })));
			process.on('SIGTERM', () => { fs.writeFileSync('signal', 'SIGTERM'); process.exit(0); });
		`);
		const status = await service.ensureStarted();
		assert.strictEqual(status.state, 'ready');
		assert.strictEqual(status.url, 'http://127.0.0.1:' + status.port);
		await service.shutdown();
		if (process.platform !== 'win32') {
			assert.strictEqual(await fs.readFile(join(root, 'signal'), 'utf8'), 'SIGTERM');
		}
	});

	test('passes Build discovery paths without control credentials or an employee grant', async () => {
		process.env.AEXUS_ADE_TOKEN = 'test-token';
		process.env.ade_control_socket = 'test-socket';
		process.env.AEXUS_WORK_BUILD_API_GRANTED = '1';
		await daemon(`
			const env = process.env;
			const keys = Object.keys(env).filter(key => /^(AEXUS_ADE_|ADE_|AEXUS_WORK_BUILD_API_GRANTED$)/i.test(key));
			require('fs').writeFileSync('inherited', JSON.stringify([keys, env.AEXUS_CODE_WINDOW,
				env.AEXUS_CODE_APP_ROOT, env.AEXUS_CODE_ADE_CLI, env.AEXUS_CODE_NODE_BIN]));
			process.on('message', () => process.exit(0));
			process.send({ type: 'aexus-bot:ready', port: 32123 });
		`);
		assert.strictEqual((await service.ensureStarted()).state, 'ready');
		assert.deepStrictEqual(JSON.parse(await fs.readFile(join(root, 'inherited'), 'utf8')), [
			[], String(process.pid), root, join(root, 'extensions/aexus-agents/bin/ade.cjs'), process.execPath
		]);
	});

	for (const folder of ['app.asar.unpacked', 'app']) {
		test('resolves the packaged ADE CLI in resources/' + folder, async () => {
			appRoot = join(root, 'resources', 'app.asar');
			const bin = join(root, 'resources', folder, 'extensions/aexus-agents/bin');
			await fs.mkdir(bin, { recursive: true });
			await fs.writeFile(join(bin, 'ade.cjs'), '');
			await daemon(`
				require('fs').writeFileSync('cli', process.env.AEXUS_CODE_ADE_CLI);
				process.on('message', () => process.exit(0));
				process.send({ type: 'aexus-bot:ready', port: 32123 });
			`);
			assert.strictEqual((await service.ensureStarted()).state, 'ready');
			assert.strictEqual(await fs.readFile(join(root, 'cli'), 'utf8'), join(bin, 'ade.cjs'));
		});
	}

	test('external attach uses loopback only and leaves the external owner running', async () => {
		const url = await external();
		assert.strictEqual((await service.ensureStarted()).url, url);
		await service.shutdown();
		assert.strictEqual((await service.ensureStarted()).url, url);
	});

	test('isolates authentication, grants, theme and zoom', async () => {
		const url = await external();
		const contents = Object.assign(new EventEmitter(), {
			isDestroyed: () => false,
			setZoomFactor: (value: number) => zoom = value,
			executeJavaScript: async (code: string) => { script = code; }
		});
		let zoom = 0;
		let script = '';
		let color = '';
		const cookies: Electron.CookiesSetDetails[] = [];
		let completed: ((details: { statusCode: number; url: string }) => void) | undefined;
		const session = Object.assign(new EventEmitter(), {
			cookies: { get: async () => cookies.slice(-1), set: async (details: Electron.CookiesSetDetails) => { cookies.push(details); contents.emit('cookie'); } },
			webRequest: { onCompleted(_filter: unknown, callback: typeof completed) { completed = callback; } }
		});
		let permissions: unknown;
		view = {
			presentation: BrowserViewPresentation.Unlisted,
			getWebContentsView: () => ({ webContents: contents, setBackgroundColor: (value: string) => color = value }),
			session: {
				storageScope: BrowserViewStorageScope.Ephemeral, electronSession: session,
				permissions: { set: (origin: string, grants: unknown) => permissions = [origin, grants] }
			}
		} as unknown as BrowserView;

		assert.strictEqual((await service.authenticateWorkView('missing')).state, 'error');
		assert.strictEqual((await service.authenticateWorkView('work')).state, 'ready');
		assert.strictEqual((await service.authenticateWorkView('work')).state, 'ready');
		assert.deepStrictEqual(cookies[0], { url, name: 'aexus_bot_session', value: 'logged-in', path: '/', httpOnly: true, sameSite: 'strict' });
		assert.deepStrictEqual(permissions, [url, [{ category: 'clipboard', state: 'allow' }, { category: 'microphone', state: 'allow' }]]);
		assert.strictEqual(session.listenerCount('will-download'), 1);
		const refreshed = once(contents, 'cookie');
		completed!({ statusCode: 401, url: url + '/api/bootstrap' });
		await refreshed;
		assert.strictEqual(cookies.length, 3);
		await service.syncWorkView('work', { theme: 'dark', visible: false, zoomFactor: 1.25 });
		assert.strictEqual(color, '#08090b');
		assert.strictEqual(zoom, 1.25);
		assert.ok(script.includes('setTheme("dark")') && script.includes('setVisible(false)'));
		contents.emit('destroyed');
		assert.strictEqual(contents.listenerCount('did-fail-load'), 0);
	});

	test('provider 401s and the four-hour check preserve a healthy Work cookie and CSRF token', async () => {
		const origin = await external(200);
		const requests: string[] = [];
		server!.on('request', req => requests.push(req.url!));
		const contents = Object.assign(new EventEmitter(), { isDestroyed: () => false });
		const cookies: Electron.CookiesSetDetails[] = [];
		let completed: ((details: { statusCode: number; url: string }) => void) | undefined;
		const session = Object.assign(new EventEmitter(), {
			cookies: { get: sinon.spy(async () => cookies.slice(-1)), set: async (details: Electron.CookiesSetDetails) => { cookies.push(details); } },
			webRequest: { onCompleted(_filter: unknown, callback: typeof completed) { completed = callback; } }
		});
		view = {
			presentation: BrowserViewPresentation.Unlisted,
			getWebContentsView: () => ({ webContents: contents }),
			session: { storageScope: BrowserViewStorageScope.Ephemeral, electronSession: session, permissions: { set() { } } }
		} as unknown as BrowserView;
		const intervals = sinon.spy(globalThis, 'setInterval');
		try {
			assert.strictEqual((await service.authenticateWorkView('work')).state, 'ready');
			for (const path of ['/api/rpc', '/api/follow', '/api/rpc?cmd=chat.send']) {
				completed!({ statusCode: 401, url: origin + path });
			}
			assert.strictEqual(session.cookies.get.callCount, 1, 'provider failures must not trigger refresh');
			const refresh = intervals.getCalls().find(call => call.args[1] === 4 * 60 * 60 * 1000)?.args[0];
			assert.ok(typeof refresh === 'function');
			await refresh();
			assert.deepStrictEqual(requests.filter(url => url !== '/api/health'), ['/api/login', '/api/bootstrap']);
			assert.strictEqual(cookies.length, 1);
		} finally {
			intervals.restore();
			contents.emit('destroyed');
		}
	});

	test('accepts Work, same-origin blob and data downloads, reports outcomes and blocks external URLs', async () => {
		const origin = await external();
		const session = Object.assign(new EventEmitter(), { cookies: { async get() { return []; }, async set() { } }, webRequest: { onCompleted() { } } });
		const contents = Object.assign(new EventEmitter(), { isDestroyed: () => false });
		view = {
			presentation: BrowserViewPresentation.Unlisted,
			getWebContentsView: () => ({ webContents: contents }),
			session: { storageScope: BrowserViewStorageScope.Ephemeral, electronSession: session, permissions: { set() { } } }
		} as unknown as BrowserView;
		assert.strictEqual((await service.authenticateWorkView('work')).state, 'ready');

		const events: IAexusBotDownloadEvent[] = [];
		disposables.add(service.onDidDownload(event => events.push(event)));
		const filename = basename(root) + '.txt';
		function download(url: string, name = filename) {
			let path = '';
			const item = Object.assign(new EventEmitter(), {
				getURL: () => url, getFilename: () => name,
				setSavePath: (file: string) => path = file, getSavePath: () => path
			});
			session.emit('will-download', { preventDefault: () => assert.fail(url) }, item);
			assert.ok(path);
			return item;
		}
		const direct = download(origin + '/api/download');
		const blob = download('blob:' + origin + '/abc');
		const data = download('data:text/plain,hello', '');
		assert.strictEqual(basename(direct.getSavePath()), filename);
		assert.strictEqual(basename(blob.getSavePath()), basename(root) + ' (1).txt');
		blob.emit('done', {}, 'completed');
		direct.emit('done', {}, 'interrupted');
		data.emit('done', {}, 'completed');
		assert.deepStrictEqual(events, [
			{ filename, state: 'completed', path: blob.getSavePath() },
			{ filename, state: 'failed', path: undefined },
			{ filename: basename(data.getSavePath()), state: 'completed', path: data.getSavePath() }
		]);

		for (const url of ['https://external.example/file', 'blob:https://external.example/abc', 'blob:' + origin + '0/abc']) {
			let blocked = false;
			session.emit('will-download', { preventDefault: () => blocked = true }, { getURL: () => url });
			assert.ok(blocked, url);
		}
		contents.emit('destroyed');
	});

	test('persistent mode spawns detached in home cwd, survives QUIT shutdown, reattaches, and syncs preferences.json theme', async function () {
		if (process.platform === 'win32') {
			this.skip();
		}
		this.timeout(8000);
		delete process.env.AEXUS_DISABLE_PERSISTENT_WORK_DAEMON;
		await fs.writeFile(join(root, 'control.token'), 'test-token\n');
		await daemon(`
			const fs = require('fs');
			const http = require('http');
			const path = require('path');
			const home = process.env.AEXUS_BOT_HOME;
			let busy = true;
			const server = http.createServer(async (req, res) => {
				if (req.url === '/api/health') { res.writeHead(200).end(JSON.stringify({ ok: true, data: { service: 'aexus-bot' } })); return; }
				if (req.url === '/api/login') {
					res.setHeader('Set-Cookie', 'aexus_bot_session=logged-in; HttpOnly; SameSite=Strict; Path=/');
					res.end('{}');
					return;
				}
				if (req.url === '/api/bootstrap') { res.writeHead(200).end('{}'); return; }
				if (req.url === '/api/rpc' && req.method === 'POST') {
					const chunks = [];
					for await (const c of req) chunks.push(c);
					const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
					if (body.cmd === 'session.list') {
						res.end(JSON.stringify({ ok: true, data: busy ? [{ id: 's1', busy: true }] : [] }));
						busy = false;
						return;
					}
					if (body.cmd === 'bot.list') {
						res.end(JSON.stringify({ ok: true, data: [{ bot: { liveState: 'idle' } }] }));
						return;
					}
				}
				res.writeHead(404).end();
			});
			server.listen(0, '127.0.0.1', () => {
				fs.writeFileSync(path.join(home, 'meta.json'), JSON.stringify({ cwd: process.cwd(), hasIpc: Boolean(process.send), pid: process.pid }));
				fs.writeFileSync(path.join(home, 'web-runtime.json'), JSON.stringify({ pid: process.pid, port: server.address().port }));
			});
			process.on('SIGTERM', () => process.exit(0));
		`);

		let spawnedPid = 0;
		try {
			const status = await service.ensureStarted();
			assert.strictEqual(status.state, 'ready');
			const meta = JSON.parse(await fs.readFile(join(root, 'meta.json'), 'utf8')) as { cwd: string; hasIpc: boolean; pid: number };
			spawnedPid = meta.pid;
			assert.strictEqual(await fs.realpath(meta.cwd), await fs.realpath(root));
			assert.strictEqual(meta.hasIpc, false);

			// Busy RPC check prevents hibernating an active Work daemon; once idle, hibernation succeeds only if called when idle
			assert.strictEqual(await service.hibernateIfIdle(), false);

			// Preferences.json watcher emits theme changes while a view is attached
			const themePromise = Event.toPromise(service.onDidRequestTheme);
			const contents = Object.assign(new EventEmitter(), { isDestroyed: () => false });
			const session = Object.assign(new EventEmitter(), {
				cookies: { async get() { return []; }, async set() { } },
				webRequest: { onCompleted() { } }
			});
			view = {
				presentation: BrowserViewPresentation.Unlisted,
				getWebContentsView: () => ({ webContents: contents }),
				session: { storageScope: BrowserViewStorageScope.Ephemeral, electronSession: session, permissions: { set() { } } }
			} as unknown as BrowserView;
			assert.strictEqual((await service.authenticateWorkView('work')).state, 'ready');
			await fs.writeFile(join(root, 'preferences.json'), JSON.stringify({ shellTheme: 'dark' }));
			const observedTheme = await themePromise;
			assert.strictEqual(observedTheme, 'dark');

			// onWillShutdown detaches cleanly WITHOUT killing the detached daemon
			let joined: Promise<void> | undefined;
			lifecycle.fire({ reason: ShutdownReason.QUIT, join(id, promise) { assert.strictEqual(id, 'aexusBot'); joined = promise; } });
			assert.ok(joined);
			await joined;
			// Daemon PID must STILL be alive after QUIT
			process.kill(spawnedPid, 0);

			// A fresh service instance reattaches to the surviving detached daemon transparently
			const lifecycle2 = disposables.add(new Emitter<ShutdownEvent>());
			const service2 = disposables.add(new AexusBotMainService(
				upcastPartial<IBrowserViewMainService>({ tryGetBrowserView: () => undefined }),
				upcastPartial<IEnvironmentMainService>({ get appRoot() { return appRoot; }, isBuilt: true }),
				upcastPartial<ILifecycleMainService>({ onWillShutdown: lifecycle2.event }),
				new NullLogService(),
				upcastPartial<IConfigurationService>({ getValue: () => undefined }),
			));
			const reattached = await service2.ensureStarted();
			assert.strictEqual(reattached.state, 'ready');
			assert.strictEqual(reattached.port, status.port);
			await service2.detach();
		} finally {
			if (spawnedPid > 1) {
				try { process.kill(spawnedPid, 'SIGTERM'); } catch { /* ignore */ }
			}
		}
	});
});
