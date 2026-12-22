/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { once } from 'events';
import { promises as fs } from 'fs';
import { createServer } from 'net';
import { tmpdir } from 'os';
import sinon from 'sinon';
import { Event } from '../../../../base/common/event.js';
import { DisposableStore } from '../../../../base/common/lifecycle.js';
import { join } from '../../../../base/common/path.js';
import { isWindows } from '../../../../base/common/platform.js';
import { ProxyChannel } from '../../../../base/parts/ipc/common/ipc.js';
import { upcastPartial } from '../../../../base/test/common/mock.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../base/test/common/utils.js';
import { BrowserViewPresentation, BrowserViewStorageScope } from '../../../browserView/common/browserView.js';
import type { BrowserView } from '../../../browserView/electron-main/browserView.js';
import type { IBrowserViewMainService } from '../../../browserView/electron-main/browserViewMainService.js';
import { NullLogService } from '../../../log/common/log.js';
import type { IExploreMainService, IExploreStatus } from '../../common/explore.js';
import { ExploreMainService } from '../../electron-main/exploreMainService.js';

(isWindows ? suite.skip : suite)('ExploreMainService', function () {
	this.timeout(10000);
	const store = ensureNoDisposablesAreLeakedInTestSuite();
	let root: string;
	let service: ExploreMainService;
	let view: BrowserView | undefined;

	setup(async () => {
		root = await fs.mkdtemp(join(tmpdir(), 'explore-ssh-'));
		const sshExecutable = join(root, 'ssh');
		// Simulate the local end of -L without contacting any remote host.
		await fs.writeFile(sshExecutable, `#!/usr/bin/env node
			const args = process.argv.slice(2);
			const port = Number(args[args.indexOf('-L') + 1].split(':')[1]);
			require('http').createServer((req, res) => {
				if (req.url === '/ignore-term') process.on('SIGTERM', () => {});
				if (req.url === '/api/v1/healthz') return res.end('OK');
				if (req.url === '/api/v1/auth/login' && req.method === 'POST') {
					let raw = '';
					req.on('data', chunk => raw += chunk);
					req.on('end', () => {
						const body = JSON.parse(raw || '{}');
						if (body.handle === 'demo' && body.password === 'secret') {
							res.setHeader('Set-Cookie', 'sm_session=sms_test_token; Path=/; HttpOnly; SameSite=Lax');
							res.setHeader('Content-Type', 'application/json');
							return res.end(JSON.stringify({ token: 'sms_test_token' }));
						}
						res.statusCode = 401;
						res.end('Unauthorized');
					});
					return;
				}
				res.end(JSON.stringify({ pid: process.pid, args }));
			}).listen(port, '127.0.0.1');
		`, { mode: 0o700 });
		service = store.add(new ExploreMainService(
			upcastPartial<IBrowserViewMainService>({ tryGetBrowserView: id => id === 'explore' ? view : undefined }),
			store.add(new NullLogService()),
			{ sshExecutable, remoteHost: 'test-host', remotePort: 39876, authConfigPath: join(root, 'explore-auth.json') }
		));
	});

	teardown(async () => {
		await service.shutdown();
		view = undefined;
		await fs.rm(root, { recursive: true, force: true });
	});

	async function inspect(status: IExploreStatus, path = '/inspect'): Promise<{ pid: number; args: string[] }> {
		assert.strictEqual(status.state, 'ready', status.error);
		assert.strictEqual(status.url, 'http://127.0.0.1:' + status.localPort);
		const response = await fetch(status.url + path);
		return response.json();
	}

	function next(state: IExploreStatus['state']) {
		return Event.toPromise(Event.filter(service.onDidChangeStatus, status => status.state === state));
	}

	test('concurrent IPC starts share one loopback forward and manual reconnect preserves its origin', async () => {
		const channel = ProxyChannel.fromService(service, store.add(new DisposableStore()));
		const proxy = ProxyChannel.toService<IExploreMainService>({
			listen: (event, arg) => channel.listen(undefined, event, arg),
			call: (command, arg) => channel.call(undefined, command, arg)
		});
		const states: string[] = [];
		store.add(proxy.onDidChangeStatus(status => states.push(status.state)));
		const [first, second] = await Promise.all([proxy.ensureStarted(), proxy.ensureStarted()]);
		assert.deepStrictEqual(first, second);
		assert.deepStrictEqual(states, ['connecting', 'ready']);
		const { pid, args } = await inspect(first);
		assert.strictEqual(args.at(-1), 'test-host');
		assert.strictEqual(args[args.indexOf('-L') + 1], `127.0.0.1:${first.localPort}:127.0.0.1:39876`);
		for (const flag of ['-N', '-T', 'BatchMode=yes', 'ExitOnForwardFailure=yes', 'ServerAliveInterval=15', 'ServerAliveCountMax=3', 'ConnectTimeout=10']) {
			assert.ok(args.includes(flag), flag);
		}
		const reconnected = await proxy.reconnect();
		assert.strictEqual(reconnected.url, first.url);
		assert.notStrictEqual((await inspect(reconnected)).pid, pid);
		assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
	});

	test('unexpected SSH exit backs off before recovering on the same port', async () => {
		const initial = await service.ensureStarted();
		const { pid } = await inspect(initial);
		const retry = next('reconnecting');
		const ready = next('ready');
		process.kill(pid, 'SIGTERM');
		assert.strictEqual((await retry).attempt, 1);
		const start = Date.now();
		const recovered = await ready;
		assert.ok(Date.now() - start >= 950);
		assert.strictEqual(recovered.url, initial.url);
		assert.notStrictEqual((await inspect(recovered)).pid, pid);
	});

	test('an occupied pinned port is replaced without probing the unrelated listener', async () => {
		const first = await service.ensureStarted();
		await service.shutdown();
		const occupied = createServer(socket => { socket.destroy(); assert.fail('foreign listener contacted'); });
		occupied.listen(first.localPort, '127.0.0.1');
		await once(occupied, 'listening');
		try {
			const ready = await service.ensureStarted();
			assert.strictEqual(ready.state, 'ready');
			assert.notStrictEqual(ready.localPort, first.localPort);
		} finally {
			occupied.close();
		}
	});

	test('disposal terminates even an SSH child ignoring SIGTERM', async () => {
		const { pid } = await inspect(await service.ensureStarted(), '/ignore-term');
		service.dispose();
		await service.shutdown();
		assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
		assert.strictEqual((await service.ensureStarted()).state, 'stopped');
	});

	test('shutdown cancels an in-flight start and a missing executable can be retried manually', async () => {
		const starting = service.ensureStarted();
		await service.shutdown();
		assert.strictEqual((await starting).state, 'stopped');
		await fs.rename(join(root, 'ssh'), join(root, 'saved'));
		const failed = await service.ensureStarted();
		assert.strictEqual(failed.state, 'reconnecting');
		assert.match(failed.error!, /ENOENT/);
		await fs.rename(join(root, 'saved'), join(root, 'ssh'));
		assert.strictEqual((await service.reconnect()).state, 'ready');
	});

	test('sync updates only the ephemeral view at the current Explore origin', async () => {
		const { url } = await service.ensureStarted();
		const setBackgroundColor = sinon.spy();
		const setZoomFactor = sinon.spy();
		const executeJavaScript = sinon.stub().resolves();
		const getURL = sinon.stub().returns(url + '/?embed=1');
		view = {
			presentation: BrowserViewPresentation.Unlisted,
			session: { storageScope: BrowserViewStorageScope.Ephemeral },
			getWebContentsView: () => ({ setBackgroundColor, webContents: { isDestroyed: () => false, getURL, setZoomFactor, executeJavaScript } })
		} as unknown as BrowserView;
		await service.syncExploreView('explore', { theme: 'dark', visible: true, zoomFactor: 1.25 });
		await service.syncExploreView('explore', { theme: 'light', visible: false, zoomFactor: 1 });
		getURL.returns('https://example.com/');
		await service.syncExploreView('explore', { theme: 'dark', visible: true, zoomFactor: 2 });
		assert.deepStrictEqual(setBackgroundColor.args, [['#08090b'], ['#ffffff']]);
		assert.deepStrictEqual(setZoomFactor.args, [[1.25], [1]]);
		assert.match(executeJavaScript.firstCall.args[0], /setTheme.*"dark".*setVisible.*true/);
		assert.match(executeJavaScript.lastCall.args[0], /setTheme.*"light".*setVisible.*false/);
	});

	test('authenticateExploreView skips without config and seeds cookie and localStorage when configured', async () => {
		const { url } = await service.ensureStarted();
		let currentUrl = 'about:blank';
		const setCookie = sinon.stub().resolves();
		const loadURL = sinon.stub().callsFake(async (nextUrl: string) => { currentUrl = nextUrl; });
		const executeJavaScript = sinon.stub().resolves();
		view = {
			presentation: BrowserViewPresentation.Unlisted,
			session: {
				storageScope: BrowserViewStorageScope.Ephemeral,
				electronSession: { cookies: { set: setCookie } }
			},
			getWebContentsView: () => ({
				webContents: {
					isDestroyed: () => false,
					getURL: () => currentUrl,
					loadURL,
					executeJavaScript
				}
			})
		} as unknown as BrowserView;

		assert.strictEqual((await service.authenticateExploreView('missing')).state, 'error');
		assert.strictEqual((await service.authenticateExploreView('explore')).state, 'ready');
		assert.strictEqual(setCookie.callCount, 0);

		await fs.writeFile(join(root, 'explore-auth.json'), JSON.stringify({ handle: 'demo', password: 'secret' }), { mode: 0o600 });
		assert.strictEqual((await service.authenticateExploreView('explore')).state, 'ready');
		assert.deepStrictEqual(setCookie.firstCall.args[0], {
			url,
			name: 'sm_session',
			value: 'sms_test_token',
			path: '/',
			httpOnly: true,
			sameSite: 'lax'
		});
		assert.deepStrictEqual(loadURL.args, [[url + '/api/v1/healthz']]);
		assert.match(executeJavaScript.firstCall.args[0], /aexus\.auth\.token.*sms_test_token.*aexus\.auth\.has_session/);
	});
});
