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
import { basename, join } from '../../../../base/common/path.js';
import { upcastPartial } from '../../../../base/test/common/mock.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../base/test/common/utils.js';
import { BrowserViewPresentation, BrowserViewStorageScope } from '../../../browserView/common/browserView.js';
import type { BrowserView } from '../../../browserView/electron-main/browserView.js';
import type { IBrowserViewMainService } from '../../../browserView/electron-main/browserViewMainService.js';
import { NullLogService } from '../../../log/common/log.js';
import type { IWorkDownloadEvent } from '../../common/workView.js';
import { WorkMainService } from '../../electron-main/workMainService.js';

suite('WorkMainService', () => {
	const disposables = ensureNoDisposablesAreLeakedInTestSuite();
	let root: string;
	let service: WorkMainService;
	let server: Server | undefined;
	let view: BrowserView | undefined;
	let savedHome: string | undefined;

	function create(address = '') {
		return disposables.add(new WorkMainService(
			upcastPartial<IBrowserViewMainService>({ tryGetBrowserView: id => id === 'work' ? view : undefined }),
			new NullLogService(), root, address,
		));
	}

	setup(async () => {
		root = await fs.mkdtemp(join(tmpdir(), 'nexus-work-'));
		savedHome = process.env.AEXUS_BOT_HOME;
		process.env.AEXUS_BOT_HOME = root;
		service = create();
	});

	teardown(async () => {
		service.dispose();
		view = undefined;
		if (server) {
			server.close();
			server.closeAllConnections();
			server = undefined;
		}
		if (savedHome === undefined) {
			delete process.env.AEXUS_BOT_HOME;
		} else {
			process.env.AEXUS_BOT_HOME = savedHome;
		}
		await fs.rm(root, { recursive: true, force: true });
	});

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
				res.end(JSON.stringify({ ok: true, data: { service: 'nexus' } }));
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
		await fs.writeFile(join(root, 'web-runtime.json'), JSON.stringify({ service: 'nexus', port, url: 'https://invalid.example', pid: process.pid }));
		return `http://127.0.0.1:${port}`;
	}

	test('reads only the loopback port of a live Nexus service and never owns its lifecycle', async () => {
		await assert.rejects(service.getWorkURL(), /nexus serve/);
		const url = await external();
		assert.strictEqual(await service.getWorkURL(), url);
		service.dispose();
		assert.strictEqual(await create().getWorkURL(), url);
		assert.strictEqual(server!.listening, true);
		await fs.writeFile(join(root, 'web-runtime.json'), JSON.stringify({ port: 5151, pid: process.pid }));
		await assert.rejects(create().getWorkURL(), /offline/);
	});

	test('accepts local or HTTPS origins, without sending credentials to a configured website', async () => {
		await external();
		for (const url of ['http://example.org', 'https://user@example.org', 'file:///tmp/work', 'https://example.org/path', 'https://example.org/?q=1']) {
			await assert.rejects(create(url).getWorkURL(), /AEXUS_WORK_URL/);
		}
		assert.strictEqual(await create('http://localhost:5001/').getWorkURL(), 'http://localhost:5001');
		const remote = create('https://example.org');
		assert.strictEqual(await remote.getWorkURL(), 'https://example.org');
		const contents = Object.assign(new EventEmitter(), { isDestroyed: () => false });
		const session = new EventEmitter();
		view = {
			presentation: BrowserViewPresentation.Unlisted,
			getWebContentsView: () => ({ webContents: contents }),
			session: { storageScope: BrowserViewStorageScope.Ephemeral, electronSession: session, permissions: { set() { } } }
		} as unknown as BrowserView;
		assert.strictEqual(await remote.attachWorkView('work'), 'https://example.org');
		assert.strictEqual(session.listenerCount('will-download'), 1);
		contents.emit('destroyed');
	});

	test('isolates authentication, grants, theme and zoom', async () => {
		const url = await external();
		const contents = Object.assign(new EventEmitter(), {
			isDestroyed: () => false, getURL: () => url + '/',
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

		await assert.rejects(service.attachWorkView('missing'), /invalid Nexus view/);
		await service.attachWorkView('work');
		await service.attachWorkView('work');
		assert.deepStrictEqual(cookies[0], { url, name: 'aexus_bot_session', value: 'logged-in', path: '/', httpOnly: true, sameSite: 'strict' });
		assert.deepStrictEqual(permissions, [url, [{ category: 'clipboard', state: 'allow' }, { category: 'microphone', state: 'allow' }]]);
		assert.strictEqual(session.listenerCount('will-download'), 1);
		const changed = new Promise<string>(resolve => disposables.add(service.onDidRequestTheme(resolve)));
		await fs.writeFile(join(root, 'ui-preferences.json'), '{"version":1,"revision":2,"preferences":{"shellTheme":"light"}}');
		assert.strictEqual(await changed, 'light');
		const refreshed = once(contents, 'cookie');
		completed!({ statusCode: 401, url: url + '/api/bootstrap' });
		await refreshed;
		assert.strictEqual(cookies.length, 3);
		await service.syncWorkView('work', { theme: 'dark', visible: false, zoomFactor: 1.25 });
		assert.strictEqual(color, '#08090b');
		assert.strictEqual(zoom, 1.25);
		assert.ok(script.includes('setTheme("dark")') && script.includes('setVisible(false)'));
		contents.emit('destroyed');
		assert.strictEqual(contents.listenerCount('destroyed'), 0);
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
			await service.attachWorkView('work');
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
		await service.attachWorkView('work');

		const events: IWorkDownloadEvent[] = [];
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
});
