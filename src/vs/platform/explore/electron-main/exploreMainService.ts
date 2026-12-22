/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { spawn } from 'child_process';
import { promises as fs } from 'fs';
import { createServer } from 'net';
import { homedir } from 'os';
import { promisify } from 'util';
import { raceTimeout } from '../../../base/common/async.js';
import { Emitter, Event } from '../../../base/common/event.js';
import { Disposable } from '../../../base/common/lifecycle.js';
import { join } from '../../../base/common/path.js';
import { BrowserViewPresentation, BrowserViewStorageScope } from '../../browserView/common/browserView.js';
import type { IBrowserViewMainService } from '../../browserView/electron-main/browserViewMainService.js';
import type { ILogService } from '../../log/common/log.js';
import type { IExploreMainService, IExploreStatus, IExploreViewSync } from '../common/explore.js';

interface ExploreOptions {
	readonly remoteHost?: string;
	readonly remotePort?: number;
	readonly sshExecutable?: string;
	readonly healthPath?: string;
	readonly authConfigPath?: string;
}

const SESSION_COOKIE = 'sm_session';

const delay = promisify(setTimeout);
const retryDelays = [1000, 2000, 5000, 10000, 10000];

function loopbackPort(port = 0): Promise<number> {
	return new Promise((resolve, reject) => {
		const server = createServer();
		server.once('error', reject);
		server.listen(port, '127.0.0.1', () => {
			const address = server.address();
			server.close(() => {
				if (address && typeof address !== 'string') {
					resolve(address.port);
				} else {
					reject(new Error('Cannot allocate Explore loopback port'));
				}
			});
		});
	});
}

export class ExploreMainService extends Disposable implements IExploreMainService {
	private readonly changes = this._register(new Emitter<IExploreStatus>());
	readonly onDidChangeStatus = this.changes.event;
	private readonly remoteHost: string;
	private readonly remotePort: number;
	private readonly authConfigPath: string;
	private localPort?: number;
	private status: IExploreStatus = { state: 'stopped' };
	private controller?: AbortController;
	private done = Promise.resolve();

	constructor(
		private readonly browserViews: IBrowserViewMainService,
		private readonly logService: ILogService,
		private readonly options: ExploreOptions = {},
	) {
		super();
		this.remoteHost = options.remoteHost ?? (process.env.AEXUS_EXPLORE_HOST || 'bupt208');
		this.remotePort = options.remotePort ?? (Number(process.env.AEXUS_EXPLORE_PORT) || 38800);
		this.authConfigPath = options.authConfigPath ?? (process.env.AEXUS_EXPLORE_AUTH_FILE || join(homedir(), '.config', 'aexus-code', 'explore-auth.json'));
	}

	#update(status: IExploreStatus): void {
		this.status = { remoteHost: this.remoteHost, remotePort: this.remotePort, localPort: this.localPort, ...status };
		this.changes.fire(this.status);
	}

	async ensureStarted(): Promise<IExploreStatus> {
		return this.controller && this.status.state !== 'connecting' ? this.status : this.reconnect();
	}

	async reconnect(): Promise<IExploreStatus> {
		if (this._store.isDisposed) {
			return this.status;
		}
		const result = Event.toPromise(Event.filter(this.onDidChangeStatus, status => status.state !== 'connecting'));
		if (this.status.state !== 'connecting') {
			this.controller?.abort();
			const controller = this.controller = new AbortController();
			// Release the previous listener before trying to reuse the browser origin.
			this.done = this.done.then(() => this.#run(controller.signal));
			this.#update({ state: 'connecting' });
		}
		return result;
	}

	async #run(signal: AbortSignal): Promise<void> {
		let attempt = 0;
		while (!signal.aborted) {
			try {
				await this.#forward(signal);
			} catch (error) {
				if (signal.aborted) {
					return;
				}
				if (this.status.state === 'ready') {
					attempt = 0;
				}
				if (attempt === retryDelays.length) {
					this.#update({ state: 'error', attempt, error: error.message });
					return;
				}
				this.#update({ state: 'reconnecting', attempt: ++attempt, error: error.message });
				await delay(retryDelays[attempt - 1], undefined, { signal, ref: false }).catch(() => {});
			}
		}
	}

	async #healthy(url: string, signal: AbortSignal): Promise<boolean> {
		try {
			const response = await fetch(url + (this.options.healthPath ?? '/api/v1/healthz'), {
				signal: AbortSignal.any([signal, AbortSignal.timeout(800)]), redirect: 'error'
			});
			await response.body?.cancel();
			return response.status === 200;
		} catch {
			return false;
		}
	}

	async #forward(signal: AbortSignal): Promise<void> {
		// Never mistake another process listening on the old port for a healthy tunnel.
		this.localPort = await loopbackPort(this.localPort).catch(error => {
			if (error.code === 'EADDRINUSE') {
				return loopbackPort();
			}
			throw error;
		});
		signal.throwIfAborted();
		const url = `http://127.0.0.1:${this.localPort}`;
		const child = spawn(this.options.sshExecutable ?? '/usr/bin/ssh', [
			'-N', '-T', '-S', 'none', '-o', 'BatchMode=yes', '-o', 'ExitOnForwardFailure=yes',
			'-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=3', '-o', 'ConnectTimeout=10',
			'-L', `127.0.0.1:${this.localPort}:127.0.0.1:${this.remotePort}`, '--', this.remoteHost
		], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
		const exit = new AbortController();
		const active = AbortSignal.any([signal, exit.signal]);
		let message = '';
		child.stderr.setEncoding('utf8').on('data', chunk => message = (message + chunk).slice(-1024));
		child.once('error', error => exit.abort(error));
		const closed = new Promise<boolean>(resolve => child.once('close', code => {
			exit.abort(new Error(message.trim() || `Explore SSH exited (${code})`));
			resolve(true);
		}));

		try {
			const startup = AbortSignal.any([active, AbortSignal.timeout(15000)]);
			while (!await this.#healthy(url, startup)) {
				await delay(200, undefined, { signal: startup, ref: false });
			}
			active.throwIfAborted();
			this.#update({ state: 'ready', url });
			let failures = 0;
			while (failures < 2) {
				await delay(15000, undefined, { signal: active, ref: false });
				failures = await this.#healthy(url, active) ? 0 : failures + 1;
			}
			throw new Error('Explore health check failed');
		} catch (error) {
			if (/address already in use|cannot listen to port|could not request local forwarding/i.test(message)) {
				this.localPort = undefined;
			}
			throw active.reason ?? (error.name === 'AbortError' ? new Error('Explore connection timed out') : error);
		} finally {
			if (child.pid && child.exitCode === null && child.signalCode === null) {
				child.kill('SIGTERM');
				if (!await raceTimeout(closed, 1500)) {
					child.kill('SIGKILL');
					await closed;
				}
			}
		}
	}

	async #readAuthCredentials(): Promise<{ handle: string; password: string } | undefined> {
		let raw: string;
		try {
			raw = await fs.readFile(this.authConfigPath, 'utf8');
		} catch (error) {
			if (error?.code !== 'ENOENT') {
				this.logService.warn('[explore] Unable to read Explore auth config', error);
			}
			return undefined;
		}
		try {
			const parsed = JSON.parse(raw) as { handle?: unknown; password?: unknown };
			const handle = typeof parsed?.handle === 'string' ? parsed.handle.trim() : '';
			const password = typeof parsed?.password === 'string' ? parsed.password : '';
			return handle && password ? { handle, password } : undefined;
		} catch (error) {
			this.logService.warn('[explore] Invalid Explore auth config', error);
			return undefined;
		}
	}

	async authenticateExploreView(browserViewId: string): Promise<IExploreStatus> {
		const browser = this.browserViews.tryGetBrowserView(browserViewId);
		if (!browser || browser.presentation !== BrowserViewPresentation.Unlisted || browser.session.storageScope !== BrowserViewStorageScope.Ephemeral) {
			return { state: 'error', error: 'Missing or invalid Explore view.' };
		}
		const status = await this.ensureStarted();
		const origin = status.url;
		if (status.state !== 'ready' || !origin) {
			return status;
		}
		const creds = await this.#readAuthCredentials();
		if (!creds) {
			return status;
		}
		const contents = browser.getWebContentsView().webContents;
		try {
			const response = await fetch(`${origin}/api/v1/auth/login`, {
				method: 'POST',
				signal: AbortSignal.timeout(5000),
				redirect: 'error',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify(creds)
			});
			const cookieValue = response.headers.get('set-cookie')?.match(/(?:^|,\s*)sm_session=([^;]+)/)?.[1];
			let bodyToken: string | undefined;
			if (response.ok) {
				const data = await response.json().catch(() => undefined) as { token?: unknown } | undefined;
				bodyToken = typeof data?.token === 'string' ? data.token.trim() : undefined;
			} else {
				await response.body?.cancel();
			}
			const token = bodyToken || cookieValue;
			if (!response.ok || !token) {
				this.logService.warn('[explore] Auto-login failed', response.status);
				return status;
			}
			if (contents.isDestroyed() || this.status.url !== origin) {
				return status;
			}
			await browser.session.electronSession.cookies.set({
				url: origin,
				name: SESSION_COOKIE,
				value: token,
				path: '/',
				httpOnly: true,
				sameSite: 'lax'
			});
			if (!contents.getURL().startsWith(origin + '/')) {
				await contents.loadURL(origin + (this.options.healthPath ?? '/api/v1/healthz'));
			}
			if (!contents.isDestroyed() && this.status.url === origin && contents.getURL().startsWith(origin + '/')) {
				await contents.executeJavaScript(
					`localStorage.setItem('aexus.auth.token', ${JSON.stringify(token)}); localStorage.setItem('aexus.auth.has_session', '1'); sessionStorage.removeItem('aexus.explicit_logout');`
				);
			}
		} catch (error) {
			this.logService.warn('[explore] Auto-login failed', error);
		}
		return status;
	}

	async syncExploreView(browserViewId: string, state: IExploreViewSync): Promise<void> {
		const browser = this.browserViews.tryGetBrowserView(browserViewId);
		if (!browser || browser.presentation !== BrowserViewPresentation.Unlisted || browser.session.storageScope !== BrowserViewStorageScope.Ephemeral) {
			return;
		}
		const view = browser.getWebContentsView();
		const contents = view.webContents;
		if (contents.isDestroyed() || !this.status.url || !contents.getURL().startsWith(this.status.url + '/')) {
			return;
		}
		view.setBackgroundColor(state.theme === 'dark' ? '#08090b' : '#ffffff');
		contents.setZoomFactor(state.zoomFactor);
		await contents.executeJavaScript(`window.__aexusHostControl?.setTheme?.(${JSON.stringify(state.theme)}); window.__aexusHostControl?.setVisible?.(${!!state.visible})`)
			.catch(error => this.logService.debug('[explore] View navigating', error));
	}

	shutdown(): Promise<void> {
		if (this.controller) {
			this.controller.abort();
			this.controller = undefined;
			this.#update({ state: 'stopped' });
		}
		return this.done;
	}

	override dispose(): void {
		void this.shutdown();
		super.dispose();
	}
}
