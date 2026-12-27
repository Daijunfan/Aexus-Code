/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { ChildProcess, spawn } from 'child_process';
import { app } from 'electron';
import { existsSync, promises as fs, watch, FSWatcher } from 'fs';
import { homedir } from 'os';
import { raceTimeout, timeout } from '../../../base/common/async.js';
import { Emitter, Event } from '../../../base/common/event.js';
import { Disposable } from '../../../base/common/lifecycle.js';
import { basename, join, parse, resolve } from '../../../base/common/path.js';
import { Promises } from '../../../base/node/pfs.js';
import { PermissionCategory } from '../../browserView/common/browserPermissions.js';
import { BrowserViewPresentation, BrowserViewStorageScope } from '../../browserView/common/browserView.js';
import { IBrowserViewMainService } from '../../browserView/electron-main/browserViewMainService.js';
import { IConfigurationService } from '../../configuration/common/configuration.js';
import { IEnvironmentMainService } from '../../environment/electron-main/environmentMainService.js';
import { ILifecycleMainService } from '../../lifecycle/electron-main/lifecycleMainService.js';
import { ILogService } from '../../log/common/log.js';
import { IAexusBotDownloadEvent, IAexusBotMainService, IAexusBotStatus, IAexusBotWorkViewSync } from '../common/aexusBot.js';

const COOKIE = 'aexus_bot_session';
const REFRESH_MS = 4 * 60 * 60 * 1000;
const PREFS_WATCH_DEBOUNCE_MS = 100;
const PERSISTENT_WORK_DAEMON_CONFIG_KEY = 'aexus.ade.persistentWorkDaemon';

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
	private ownedPid?: number;
	private attachedPid?: number;
	private starting?: Promise<IAexusBotStatus>;
	private stopping?: Promise<void>;
	private prefsWatcher?: FSWatcher;
	private prefsDebounce?: ReturnType<typeof setTimeout>;
	private lastPrefsTheme?: 'light' | 'dark';
	private readonly sessions = new WeakSet<Electron.Session>();
	private readonly downloads = new Set<string>();
	private readonly views = new Map<string, () => void>();

	constructor(
		@IBrowserViewMainService private readonly browserViews: IBrowserViewMainService,
		@IEnvironmentMainService private readonly environment: IEnvironmentMainService,
		@ILifecycleMainService lifecycleMainService: ILifecycleMainService,
		@ILogService private readonly logService: ILogService,
		@IConfigurationService private readonly configurationService: IConfigurationService,
	) {
		super();
		this._register(Event.once(lifecycleMainService.onWillShutdown)(e => {
			if (this.#isPersistentWorkDaemonEnabled()) {
				e.join('aexusBot', this.detach().finally(() => this.dispose()));
			} else {
				e.join('aexusBot', this.shutdown().finally(() => this.dispose()));
			}
		}));
	}

	#isPersistentWorkDaemonEnabled(): boolean {
		if (process.platform === 'win32') {
			return false;
		}
		if (process.env['AEXUS_DISABLE_PERSISTENT_WORK_DAEMON'] === '1') {
			return false;
		}
		return this.configurationService?.getValue<boolean>(PERSISTENT_WORK_DAEMON_CONFIG_KEY) !== false;
	}

	override dispose(): void {
		this.#stopPreferencesWatcher();
		super.dispose();
	}

	#update(status: IAexusBotStatus): IAexusBotStatus {
		this.status = status;
		this.changes.fire(status);
		return status;
	}

	async #readPreferencesTheme(): Promise<'light' | 'dark' | undefined> {
		try {
			const raw = JSON.parse(await fs.readFile(join(this.home, 'preferences.json'), 'utf8')) as Record<string, unknown>;
			const theme = raw?.shellTheme ?? raw?.theme;
			return theme === 'light' || theme === 'dark' ? theme : undefined;
		} catch {
			return undefined;
		}
	}

	#ensurePreferencesWatcher(): void {
		if (this.prefsWatcher || this.views.size === 0) {
			return;
		}
		void this.#readPreferencesTheme().then(initial => {
			if (this.lastPrefsTheme === undefined && initial) {
				this.lastPrefsTheme = initial;
			}
		});
		try {
			const watcher = watch(this.home, (_eventType, filename) => {
				if (filename && filename !== 'preferences.json') {
					return;
				}
				if (this.prefsDebounce) {
					clearTimeout(this.prefsDebounce);
				}
				this.prefsDebounce = setTimeout(() => {
					this.prefsDebounce = undefined;
					if (this.views.size === 0) {
						return;
					}
					void this.#readPreferencesTheme().then(next => {
						if (next && next !== this.lastPrefsTheme) {
							this.lastPrefsTheme = next;
							this._onDidRequestTheme.fire(next);
						}
					});
				}, PREFS_WATCH_DEBOUNCE_MS);
				(this.prefsDebounce as unknown as NodeJS.Timeout).unref?.();
			});
			watcher.on('error', () => {
				this.#stopPreferencesWatcher();
			});
			watcher.unref?.();
			this.prefsWatcher = watcher;
		} catch {
			// Home directory may not exist yet or platform watch unavailable.
		}
	}

	#stopPreferencesWatcher(): void {
		if (this.prefsDebounce) {
			clearTimeout(this.prefsDebounce);
			this.prefsDebounce = undefined;
		}
		if (this.prefsWatcher) {
			try { this.prefsWatcher.close(); } catch { /* ignore */ }
			this.prefsWatcher = undefined;
		}
		this.lastPrefsTheme = undefined;
	}

	async #findServer(owner?: number): Promise<{ status: IAexusBotStatus; pid: number } | undefined> {
		try {
			const { pid, port } = JSON.parse(await fs.readFile(join(this.home, 'web-runtime.json'), 'utf8'));
			const candidate = endpoint(port);
			if (!candidate || !Number.isInteger(pid) || pid <= 0 || (owner && pid !== owner)) {
				return undefined;
			}
			process.kill(pid, 0);
			const health = await fetch(`${candidate.url}/api/health`, { signal: AbortSignal.timeout(500), redirect: 'error' });
			await health.body?.cancel();
			return health.status === 200 ? { status: candidate, pid } : undefined;
		} catch {
			return undefined;
		}
	}

	ensureStarted(): Promise<IAexusBotStatus> {
		if (this.stopping) {
			return this.stopping.then(() => this.status);
		}
		if ((this.child || this.attachedPid) && this.status.state === 'ready') {
			return Promise.resolve(this.status);
		}
		return this.starting ??= this.#start().catch(error => ({ state: 'error' as const, error: error.message }))
			.then(status => this.stopping ? this.status : this.#update(status))
			.finally(() => this.starting = undefined);
	}

	async #start(): Promise<IAexusBotStatus> {
		const external = await this.#findServer();
		if (external || this.stopping) {
			if (external) {
				this.attachedPid = external.pid;
			}
			return external?.status ?? this.status;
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
		const persistent = this.#isPersistentWorkDaemonEnabled();
		const logFd = await Promises.open(join(this.home, 'embedded-daemon.log'), 'a', 0o600);
		let child: ChildProcess;
		try {
			if (this.stopping) {
				return this.status;
			}
			this.child = child = spawn(process.execPath, [daemon], {
				cwd: persistent ? this.home : root,
				windowsHide: true,
				detached: persistent,
				stdio: persistent ? ['ignore', logFd, logFd] : ['ignore', logFd, logFd, 'ipc'],
				env: {
					...env, ELECTRON_RUN_AS_NODE: '1', AEXUS_BOT_WEB: '1', AEXUS_BOT_WEB_HOST: '127.0.0.1',
					AEXUS_CODE_WINDOW: String(process.pid), AEXUS_CODE_APP_ROOT: appRoot,
					AEXUS_CODE_ADE_CLI: adeCli, AEXUS_CODE_NODE_BIN: process.execPath,
					AEXUS_BOT_WEB_PORT: '0', AEXUS_BOT_PACKAGE_ROOT: root, AEXUS_BOT_HOME: this.home
				}
			});
			if (persistent) {
				child.unref();
			}
			this.ownedPid = child.pid;
			this.attachedPid = child.pid;
		} finally {
			// spawn duplicates the descriptors for the child.
			Promises.close(logFd).catch(error => this.logService.warn('[aexusBot] Failed to close log', error));
		}

		let ready: IAexusBotStatus | undefined;
		let failure: string | undefined;
		child.on('error', error => { failure = error.message; this.logService.error('[aexusBot]', error); });
		if (!persistent) {
			child.on('message', (message: { type: 'aexus-bot:ready'; port: number } | { type: 'aexus-bot:theme'; theme: unknown }) => {
				if (message?.type === 'aexus-bot:ready') {
					ready = endpoint(message.port);
				} else if (message?.type === 'aexus-bot:theme' && (message.theme === 'light' || message.theme === 'dark')) {
					this._onDidRequestTheme.fire(message.theme);
				}
			});
		}
		child.once('close', code => {
			if (this.child === child) {
				this.child = undefined;
				if (this.ownedPid === child.pid) {
					this.ownedPid = undefined;
				}
				if (this.attachedPid === child.pid) {
					this.attachedPid = undefined;
				}
				failure ??= `Aexus Bot exited (${code}). See embedded-daemon.log.`;
				if (!this.stopping && this.status.state === 'ready') {
					this.#update({ state: 'error', error: failure });
				}
			}
		});

		const deadline = Date.now() + 30000;
		while (this.child === child && !this.stopping && Date.now() < deadline) {
			const found = ready ? { status: ready, pid: child.pid ?? 0 } : await this.#findServer(child.pid);
			if (found && this.child === child) {
				this.attachedPid = found.pid || child.pid;
				return found.status;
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
			this.attachedPid = owner.pid;
			return owner.status;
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
			if (this.views.size === 0) {
				this.#stopPreferencesWatcher();
			}
		};
		this.views.set(browserViewId, dispose);
		this.#ensurePreferencesWatcher();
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
		const attached = !this.child && this.attachedPid && this.attachedPid !== process.pid ? this.attachedPid : undefined;
		await this.shutdown();
		if (attached) {
			await this.#stopPid(attached);
		}
		return this.ensureStarted();
	}

	async #isWorkDaemonBusy(origin: string): Promise<boolean> {
		try {
			const token = (await fs.readFile(join(this.home, 'control.token'), 'utf8')).trim();
			if (!token) {
				return true;
			}
			const rpc = async (payload: Record<string, unknown>): Promise<unknown[]> => {
				const res = await fetch(`${origin}/api/rpc`, {
					method: 'POST',
					signal: AbortSignal.timeout(2000),
					redirect: 'error',
					headers: {
						Authorization: `Bearer ${token}`,
						'Content-Type': 'application/json',
						Origin: origin,
					},
					body: JSON.stringify(payload),
				});
				if (!res.ok) {
					await res.body?.cancel();
					throw new Error(`Work RPC HTTP ${res.status}`);
				}
				const json = await res.json() as { ok?: unknown; data?: unknown };
				if (json?.ok !== true || !Array.isArray(json.data)) {
					throw new Error('Invalid Work RPC response');
				}
				return json.data;
			};
			const [sessions, bots] = await Promise.all([
				rpc({ cmd: 'session.list', args: { live: true } }),
				rpc({ cmd: 'bot.list' }),
			]);
			const hasBusySession = sessions.some(s => Boolean(s && typeof s === 'object' && (s as { busy?: unknown }).busy));
			const hasBusyBot = bots.some(g => {
				const bot = g && typeof g === 'object' ? (g as { bot?: { liveState?: unknown } }).bot : undefined;
				const state = typeof bot?.liveState === 'string' ? bot.liveState : 'idle';
				return state !== 'idle';
			});
			return hasBusySession || hasBusyBot;
		} catch {
			// Fail safe: never tear down a daemon whose live busy state cannot be verified.
			return true;
		}
	}

	async hibernateIfIdle(): Promise<boolean> {
		if (this.views.size > 0 || !this.child || this.starting || this.stopping) {
			return false;
		}
		const origin = this.status.url;
		if (!origin || await this.#isWorkDaemonBusy(origin)) {
			return false;
		}
		if (this.views.size > 0 || !this.child || this.starting || this.stopping) {
			return false;
		}
		await this.shutdown();
		return true;
	}

	async #stopPid(pid: number): Promise<void> {
		if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid) {
			return;
		}
		const isAlive = () => {
			try {
				process.kill(pid, 0);
				return true;
			} catch (err) {
				return (err as NodeJS.ErrnoException)?.code === 'EPERM';
			}
		};
		if (!isAlive()) {
			return;
		}
		try { process.kill(pid, 'SIGTERM'); } catch { return; }
		const deadline = Date.now() + 2500;
		while (isAlive() && Date.now() < deadline) {
			await timeout(50);
		}
		if (isAlive()) {
			try { process.kill(pid, 'SIGKILL'); } catch { /* ignore */ }
		}
	}

	async #stopChild(): Promise<void> {
		const child = this.child;
		const ownedPid = this.ownedPid;
		if (!child) {
			if (ownedPid) {
				this.ownedPid = undefined;
				await this.#stopPid(ownedPid);
			}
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
		this.ownedPid = undefined;
	}

	detach(): Promise<void> {
		for (const dispose of [...this.views.values()]) {
			dispose();
		}
		this.#stopPreferencesWatcher();
		this.child = undefined;
		this.ownedPid = undefined;
		this.attachedPid = undefined;
		this.#update({ state: 'stopped' });
		return Promise.resolve();
	}

	shutdown(): Promise<void> {
		for (const dispose of [...this.views.values()]) {
			dispose();
		}
		this.#stopPreferencesWatcher();
		return this.stopping ??= Promise.all([this.#stopChild(), this.starting]).then(() => {
			this.attachedPid = undefined;
			this.#update({ state: 'stopped' });
		}).finally(() => this.stopping = undefined);
	}
}
