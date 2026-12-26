/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { ChildProcess, spawn } from 'child_process';
import { app } from 'electron';
import { existsSync, promises as fs } from 'fs';
import { homedir } from 'os';
import { raceTimeout, timeout } from '../../../base/common/async.js';
import { Emitter, Event } from '../../../base/common/event.js';
import { Disposable } from '../../../base/common/lifecycle.js';
import { basename, join, parse, resolve } from '../../../base/common/path.js';
import { Promises } from '../../../base/node/pfs.js';
import { PermissionCategory } from '../../browserView/common/browserPermissions.js';
import { BrowserViewPresentation, BrowserViewStorageScope } from '../../browserView/common/browserView.js';
import { IBrowserViewMainService } from '../../browserView/electron-main/browserViewMainService.js';
import { IEnvironmentMainService } from '../../environment/electron-main/environmentMainService.js';
import { ILifecycleMainService } from '../../lifecycle/electron-main/lifecycleMainService.js';
import { ILogService } from '../../log/common/log.js';
import { IAexusBotDownloadEvent, IAexusBotMainService, IAexusBotStatus, IAexusBotWorkViewSync } from '../common/aexusBot.js';

const COOKIE = 'aexus_bot_session';
const REFRESH_MS = 4 * 60 * 60 * 1000;

function endpoint(port: number): IAexusBotStatus | undefined {
	// Never forward the control token to a URL supplied by runtime metadata.
	if (Number.isInteger(port) && port > 0 && port <= 65535) {
		return { state: 'ready', port, url: `http://127.0.0.1:${port}` };
	}
	return undefined;
}

export class AexusBotMainService extends Disposable implements IAexusBotMainService {
	declare readonly _serviceBrand: undefined;

	private readonly changes = this._register(new Emitter<IAexusBotStatus>());
	readonly onDidChangeStatus = this.changes.event;
	private readonly _onDidDownload = this._register(new Emitter<IAexusBotDownloadEvent>());
	readonly onDidDownload = this._onDidDownload.event;
	private readonly _onDidRequestTheme = this._register(new Emitter<'light' | 'dark'>());
	readonly onDidRequestTheme = this._onDidRequestTheme.event;
	private status: IAexusBotStatus = { state: 'stopped' };
	private readonly home = resolve(process.env.AEXUS_BOT_HOME || join(homedir(), '.aexus-bot'));
	private child?: ChildProcess;
	private starting?: Promise<IAexusBotStatus>;
	private stopping?: Promise<void>;
	private readonly sessions = new WeakSet<Electron.Session>();
	private readonly downloads = new Set<string>();
	private readonly views = new Map<string, () => void>();

	constructor(
		@IBrowserViewMainService private readonly browserViews: IBrowserViewMainService,
		@IEnvironmentMainService private readonly environment: IEnvironmentMainService,
		@ILifecycleMainService lifecycleMainService: ILifecycleMainService,
		@ILogService private readonly logService: ILogService,
	) {
		super();
		this._register(Event.once(lifecycleMainService.onWillShutdown)(e => e.join('aexusBot', this.shutdown().finally(() => this.dispose()))));
	}

	#update(status: IAexusBotStatus): IAexusBotStatus {
		this.status = status;
		this.changes.fire(status);
		return status;
	}

	async #findServer(owner?: number): Promise<IAexusBotStatus | undefined> {
		try {
			const { pid, port } = JSON.parse(await fs.readFile(join(this.home, 'web-runtime.json'), 'utf8'));
			const candidate = endpoint(port);
			if (!candidate || !Number.isInteger(pid) || pid <= 0 || (owner && pid !== owner)) {
				return undefined;
			}
			process.kill(pid, 0);
			const health = await fetch(`${candidate.url}/api/health`, { signal: AbortSignal.timeout(500), redirect: 'error' });
			await health.body?.cancel();
			return health.status === 200 ? candidate : undefined;
		} catch {
			return undefined;
		}
	}

	ensureStarted(): Promise<IAexusBotStatus> {
		if (this.stopping) {
			return this.stopping.then(() => this.status);
		}
		if (this.child && this.status.state === 'ready') {
			return Promise.resolve(this.status);
		}
		return this.starting ??= this.#start().catch(error => ({ state: 'error' as const, error: error.message }))
			.then(status => this.stopping ? this.status : this.#update(status))
			.finally(() => this.starting = undefined);
	}

	async #start(): Promise<IAexusBotStatus> {
		const external = await this.#findServer();
		if (external || this.stopping) {
			return external ?? this.status;
		}
		this.#update({ state: 'starting' });
		const { appRoot, isBuilt } = this.environment;
		const packaged = join(appRoot, 'resources', 'aexus-bot');
		const root = resolve(process.env.AEXUS_BOT_EMBEDDED_DIR || (isBuilt || await Promises.exists(packaged) ? packaged : join(appRoot, '.build', 'aexus-bot')));
		const daemon = join(root, 'out', 'main', 'daemon.js');
		if (!await Promises.exists(daemon)) {
			throw new Error(`Aexus Bot daemon missing: ${daemon}`);
		}
		await fs.mkdir(this.home, { recursive: true, mode: 0o700 });

		const cli = 'extensions/aexus-agents/bin/ade.cjs';
		const appDir = appRoot.replace(/\.asar$/i, '');
		const unpacked = resolve(appDir + '.asar.unpacked', cli);
		const adeCli = isBuilt && await Promises.exists(unpacked) ? unpacked : resolve(appDir, cli);
		const env = { ...process.env };
		delete env.AEXUS_WORK_BUILD_API_GRANTED;
		for (const name of Object.keys(env)) {
			if (/^(VSCODE_|NODE_CHANNEL_|AEXUS_ADE_|ADE_)/i.test(name)) {
				delete env[name];
			}
		}
		const logFd = await Promises.open(join(this.home, 'embedded-daemon.log'), 'a', 0o600);
		let child: ChildProcess;
		try {
			if (this.stopping) {
				return this.status;
			}
			this.child = child = spawn(process.execPath, [daemon], {
				cwd: root, windowsHide: true, detached: false, stdio: ['ignore', logFd, logFd, 'ipc'],
				env: {
					...env, ELECTRON_RUN_AS_NODE: '1', AEXUS_BOT_WEB: '1', AEXUS_BOT_WEB_HOST: '127.0.0.1',
					AEXUS_CODE_WINDOW: String(process.pid), AEXUS_CODE_APP_ROOT: appRoot,
					AEXUS_CODE_ADE_CLI: adeCli, AEXUS_CODE_NODE_BIN: process.execPath,
					AEXUS_BOT_WEB_PORT: '0', AEXUS_BOT_PACKAGE_ROOT: root, AEXUS_BOT_HOME: this.home
				}
			});
		} finally {
			// spawn duplicates the descriptors for the child.
			Promises.close(logFd).catch(error => this.logService.warn('[aexusBot] Failed to close log', error));
		}

		let ready: IAexusBotStatus | undefined;
		let failure: string | undefined;
		child.on('error', error => { failure = error.message; this.logService.error('[aexusBot]', error); });
		child.on('message', (message: { type: 'aexus-bot:ready'; port: number } | { type: 'aexus-bot:theme'; theme: unknown }) => {
			if (message?.type === 'aexus-bot:ready') {
				ready = endpoint(message.port);
			} else if (message?.type === 'aexus-bot:theme' && (message.theme === 'light' || message.theme === 'dark')) {
				this._onDidRequestTheme.fire(message.theme);
			}
		});
		child.once('close', code => {
			if (this.child === child) {
				this.child = undefined;
				failure ??= `Aexus Bot exited (${code}). See embedded-daemon.log.`;
				if (!this.stopping && this.status.state === 'ready') {
					this.#update({ state: 'error', error: failure });
				}
			}
		});

		const deadline = Date.now() + 30000;
		while (this.child === child && !this.stopping && Date.now() < deadline) {
			const candidate = ready ?? await this.#findServer(child.pid);
			if (candidate && this.child === child) {
				return candidate;
			}
			await timeout(100);
		}
		if (this.stopping) {
			return this.status;
		}
		if (this.child === child) {
			await this.#stopChild();
			throw new Error('Aexus Bot startup timed out. See embedded-daemon.log.');
		}

		// A standalone owner may have acquired the lock while we were starting.
		const owner = await this.#findServer();
		if (owner) {
			return owner;
		}
		if (await Promises.exists(join(this.home, 'runtime.lock'))) {
			return { state: 'lock-conflict', error: 'Aexus Bot is already running without a reachable web server. Quit it or run agents serve --web, then retry.' };
		}
		throw new Error(failure);
	}

	async #ensureLogin(session: Electron.Session, origin: string): Promise<void> {
		// A new login also rotates the renderer's CSRF token. Keep a valid session intact.
		const [cookie] = await session.cookies.get({ url: origin, name: COOKIE });
		if (cookie) {
			const check = await fetch(`${origin}/api/bootstrap`, {
				headers: { Cookie: `${COOKIE}=${cookie.value}` }, signal: AbortSignal.timeout(5000), redirect: 'error'
			});
			await check.body?.cancel();
			if (check.ok) {
				return;
			}
			if (check.status !== 401) {
				throw new Error(`Aexus Bot bootstrap failed (HTTP ${check.status})`);
			}
		}
		const token = (await fs.readFile(join(this.home, 'control.token'), 'utf8')).trim();
		const response = await fetch(`${origin}/api/login`, {
			method: 'POST', signal: AbortSignal.timeout(5000), redirect: 'error',
			headers: { Origin: origin, 'Content-Type': 'application/json' },
			body: JSON.stringify({ token })
		});
		await response.body?.cancel();
		const value = response.headers.get('set-cookie')?.match(/(?:^|,\s*)aexus_bot_session=([^;]+)/)?.[1];
		if (!response.ok || !value) {
			throw new Error(`Aexus Bot login failed (HTTP ${response.status})`);
		}
		await session.cookies.set({ url: origin, name: COOKIE, value, path: '/', httpOnly: true, sameSite: 'strict' });
	}

	async authenticateWorkView(browserViewId: string): Promise<IAexusBotStatus> {
		const view = this.browserViews.tryGetBrowserView(browserViewId);
		if (!view || view.presentation !== BrowserViewPresentation.Unlisted || view.session.storageScope !== BrowserViewStorageScope.Ephemeral) {
			return { state: 'error', error: 'Missing or invalid Work view.' };
		}
		const status = await this.ensureStarted();
		const origin = status.url;
		if (!origin) {
			return status;
		}
		const session = view.session.electronSession;
		const contents = view.getWebContentsView().webContents;
		try {
			await this.#ensureLogin(session, origin);
		} catch (error) {
			return { state: 'error', error: error.message };
		}
		if (contents.isDestroyed() || this.status.url !== origin || this.stopping) {
			return { state: 'error', error: 'Work view closed during authentication.' };
		}
		view.session.permissions.set(origin, [
			{ category: PermissionCategory.Clipboard, state: 'allow' },
			{ category: PermissionCategory.Microphone, state: 'allow' }
		]);
		this.#installDownloads(session);
		this.views.get(browserViewId)?.();
		let pending: Promise<void> | undefined;
		const refresh = () => {
			if (this.status.url === origin) {
				pending ??= this.#ensureLogin(session, origin).catch(error => this.logService.warn('[aexusBot] Cookie refresh failed', error)).finally(() => pending = undefined);
			}
			return pending;
		};
		const timer = setInterval(refresh, REFRESH_MS) as unknown as NodeJS.Timeout;
		timer.unref?.();
		session.webRequest.onCompleted({ urls: ['http://127.0.0.1/*'] }, details => {
			// RPC and follow may forward an upstream provider's 401.
			if (details.statusCode === 401 && details.url.split('?', 1)[0] === origin + '/api/bootstrap') {
				refresh();
			}
		});
		const failed = (_event: Electron.Event, code: number, _description: string, url: string, mainFrame: boolean) => {
			if (mainFrame && code !== -3 && url.startsWith(origin + '/')) {
				refresh();
			}
		};
		const dispose = () => {
			clearInterval(timer);
			session.webRequest.onCompleted(null);
			contents.removeListener('did-fail-load', failed);
			contents.removeListener('destroyed', dispose);
			this.views.delete(browserViewId);
		};
		this.views.set(browserViewId, dispose);
		contents.on('did-fail-load', failed);
		contents.once('destroyed', dispose);
		return status;
	}

	#installDownloads(session: Electron.Session): void {
		if (this.sessions.has(session)) {
			return;
		}
		this.sessions.add(session);
		session.on('will-download', (event, item) => {
			const url = item.getURL();
			const origin = this.status.url;
			if (!origin || !(url.startsWith(origin + '/') || url.startsWith('blob:' + origin + '/') || url.startsWith('data:'))) {
				event.preventDefault();
				return;
			}
			const dir = app.getPath('downloads');
			const { name, ext } = parse(item.getFilename().replace(/[\\/:]/g, '_'));
			const base = name.replace(/^\.+$/, '') || 'download';
			let file = join(dir, base + ext);
			// eslint-disable-next-line local/code-no-sync-fs -- Electron requires setSavePath before will-download returns to suppress the native dialog.
			for (let i = 1; this.downloads.has(file) || existsSync(file); i++) {
				file = join(dir, `${base} (${i})${ext}`);
			}
			item.setSavePath(file);
			this.downloads.add(file);
			item.once('done', (_event, state) => {
				this.downloads.delete(file);
				this.logService.info('[aexusBot] Download', state, file);
				this._onDidDownload.fire({
					filename: item.getFilename() || basename(file),
					state: state === 'completed' ? 'completed' : 'failed',
					path: state === 'completed' ? item.getSavePath() : undefined
				});
			});
		});
	}

	async syncWorkView(browserViewId: string, state: IAexusBotWorkViewSync): Promise<void> {
		const view = this.browserViews.tryGetBrowserView(browserViewId)?.getWebContentsView();
		if (!view || view.webContents.isDestroyed()) {
			return;
		}
		view.setBackgroundColor(state.theme === 'dark' ? '#08090b' : '#ffffff');
		view.webContents.setZoomFactor(state.zoomFactor);
		await view.webContents.executeJavaScript(`window.__aexusHostControl?.setTheme(${JSON.stringify(state.theme)}); window.__aexusHostControl?.setVisible(${!!state.visible})`)
			.catch(error => this.logService.debug('[aexusBot] Work view navigating', error));
	}

	async restart(): Promise<IAexusBotStatus> {
		await this.shutdown();
		return this.ensureStarted();
	}

	async hibernateIfIdle(): Promise<boolean> {
		if (this.views.size > 0 || !this.child || this.starting || this.stopping) {
			return false;
		}
		const origin = this.status.url;
		if (origin) {
			try {
				const res = await fetch(`${origin}/api/health`, { signal: AbortSignal.timeout(1000), redirect: 'error' });
				if (res.ok) {
					const body = await res.json().catch(() => undefined) as Record<string, unknown> | undefined;
					if (body && typeof body === 'object') {
						const busy = body.busy === true
							|| (typeof body.activeRuns === 'number' && body.activeRuns > 0)
							|| (typeof body.activeTurns === 'number' && body.activeTurns > 0)
							|| (typeof body.running === 'number' && body.running > 0)
							|| (typeof body.activeSchedules === 'number' && body.activeSchedules > 0);
						if (busy) {
							return false;
						}
					}
				} else {
					await res.body?.cancel();
				}
			} catch {
				// Proceed with idle teardown if health probe fails while 0 views are attached.
			}
		}
		if (this.views.size > 0 || !this.child || this.starting || this.stopping) {
			return false;
		}
		await this.shutdown();
		return true;
	}

	async #stopChild(): Promise<void> {
		const child = this.child;
		if (!child) {
			return;
		}
		const closed = new Promise<boolean>(resolve => child.once('close', () => resolve(true)));
		if (child.connected) {
			child.send({ type: 'aexus-bot:shutdown' }, error => { if (error) { child.kill('SIGTERM'); } });
		} else {
			child.kill('SIGTERM');
		}
		if (!await raceTimeout(closed, 2000)) {
			child.kill('SIGTERM');
			if (!await raceTimeout(closed, 2000)) {
				child.kill('SIGKILL');
			}
		}
	}

	shutdown(): Promise<void> {
		for (const dispose of this.views.values()) {
			dispose();
		}
		return this.stopping ??= Promise.all([this.#stopChild(), this.starting]).then(() => {
			this.#update({ state: 'stopped' });
		}).finally(() => this.stopping = undefined);
	}
}
