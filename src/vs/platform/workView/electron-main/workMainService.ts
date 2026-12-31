/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { existsSync, promises as fs, watch, FSWatcher } from 'fs';
import type { IncomingMessage } from 'http';
import { homedir } from 'os';
import { Emitter } from '../../../base/common/event.js';
import { Disposable } from '../../../base/common/lifecycle.js';
import { basename, join, parse, resolve } from '../../../base/common/path.js';
import { PermissionCategory } from '../../browserView/common/browserPermissions.js';
import { BrowserViewPresentation, BrowserViewStorageScope } from '../../browserView/common/browserView.js';
import type { IBrowserViewMainService } from '../../browserView/electron-main/browserViewMainService.js';
import type { ILogService } from '../../log/common/log.js';
import type { IWorkDownloadEvent, IWorkMainService, IWorkViewSync } from '../common/workView.js';

const COOKIE = 'aexus_bot_session';
const REFRESH_MS = 4 * 60 * 60 * 1000;
const PREFS_WATCH_DEBOUNCE_MS = 100;
const MAX_JSON_RESPONSE_BYTES = 64 * 1024;

/** Reads a small JSON response body, rejecting anything larger than {@link MAX_JSON_RESPONSE_BYTES}. */
function readJsonResponse(response: IncomingMessage): Promise<unknown> {
	return new Promise((resolve, reject) => {
		const chunks: Buffer[] = [];
		let size = 0;
		response.on('data', (chunk: Buffer) => {
			size += chunk.length;
			if (size > MAX_JSON_RESPONSE_BYTES) {
				response.destroy();
				reject(new Error('Nexus response is too large.'));
				return;
			}
			chunks.push(chunk);
		});
		response.on('end', () => {
			try {
				resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
			} catch (error) {
				reject(error);
			}
		});
		response.on('error', reject);
	});
}

/** Work is a client of the independent Nexus website. Only the local runtime can use automatic sign-in. */
export class WorkMainService extends Disposable implements IWorkMainService {
	private readonly _onDidDownload = this._register(new Emitter<IWorkDownloadEvent>());
	readonly onDidDownload = this._onDidDownload.event;
	private readonly _onDidRequestTheme = this._register(new Emitter<'light' | 'dark'>());
	readonly onDidRequestTheme = this._onDidRequestTheme.event;

	private readonly home = resolve(process.env.AEXUS_BOT_HOME || join(homedir(), '.aexus-bot'));
	private readonly views = new Map<string, { origin: string; dispose(): void }>();
	private prefsWatcher?: FSWatcher;
	private prefsDebounce?: ReturnType<typeof setTimeout>;
	private lastPrefsTheme?: 'light' | 'dark';
	private readonly sessions = new WeakSet<Electron.Session>();
	private readonly downloads = new Set<string>();

	constructor(
		private readonly browserViews: IBrowserViewMainService,
		private readonly logService: ILogService,
		private readonly downloadDirectory: string,
		private readonly address = process.env.AEXUS_WORK_URL,
	) {
		super();
	}

	override dispose(): void {
		for (const view of this.views.values()) {
			view.dispose();
		}
		this.#stopPreferencesWatcher();
		super.dispose();
	}

	async #localOrigin(): Promise<string | undefined> {
		try {
			const { service, port, pid } = JSON.parse(await fs.readFile(join(this.home, 'web-runtime.json'), 'utf8'));
			if (service === 'nexus' && Number.isInteger(port) && port > 0 && port <= 65535 && Number.isInteger(pid) && pid > 0) {
				process.kill(pid, 0);
				// Never trust an origin supplied via runtime metadata with the local control token.
				return `http://127.0.0.1:${port}`;
			}
		} catch {
			// No local instance.
		}
		return undefined;
	}

	async getWorkURL(): Promise<string> {
		if (this.address) {
			const url = new URL(this.address);
			const loopback = url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
			if ((!loopback && url.protocol !== 'https:') || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
				throw new Error('AEXUS_WORK_URL must be an HTTPS or local origin without credentials.');
			}
			return url.origin;
		}
		const origin = await this.#localOrigin();
		if (!origin) {
			throw new Error('Nexus is offline. Start it with “nexus serve --web” and retry.');
		}
		return origin;
	}

	async #readPreferencesTheme(): Promise<'light' | 'dark' | undefined> {
		try {
			const { preferences } = JSON.parse(await fs.readFile(join(this.home, 'ui-preferences.json'), 'utf8'));
			const theme = preferences?.shellTheme;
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
				if (filename && filename !== 'ui-preferences.json') {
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

	// Only called for the discovered loopback service. Node HTTP never follows redirects.
	private async localRequest(url: string, headers: Record<string, string> = {}, body?: string): Promise<IncomingMessage> {
		const { request } = await import('http');
		return new Promise((resolve, reject) => {
			const req = request(url, { method: body ? 'POST' : 'GET', headers, signal: AbortSignal.timeout(5000) }, resolve);
			req.on('error', reject);
			req.end(body);
		});
	}

	async #ensureLogin(session: Electron.Session, origin: string): Promise<void> {
		if (origin !== await this.#localOrigin()) {
			throw new Error('Nexus has moved. Reconnect to Nexus.');
		}
		// A new login also rotates the renderer's CSRF token. Keep a valid session intact.
		const [cookie] = await session.cookies.get({ url: origin, name: COOKIE });
		if (cookie) {
			const check = await this.localRequest(origin + '/api/bootstrap', { Cookie: `${COOKIE}=${cookie.value}` });
			check.resume();
			if (check.statusCode === 200) {
				return;
			}
			if (check.statusCode !== 401) {
				throw new Error(`Nexus bootstrap failed (HTTP ${check.statusCode})`);
			}
		}
		const health = await this.localRequest(origin + '/api/health');
		const info = await readJsonResponse(health).catch(() => undefined) as { data?: { service?: string } } | undefined;
		if (health.statusCode !== 200 || info?.data?.service !== 'nexus') {
			throw new Error('Nexus is unavailable.');
		}
		const token = (await fs.readFile(join(this.home, 'control.token'), 'utf8')).trim();
		const response = await this.localRequest(origin + '/api/login', {
			Origin: origin, 'Content-Type': 'application/json'
		}, JSON.stringify({ token }));
		response.resume();
		const value = response.headers['set-cookie']?.find(line => line.startsWith(COOKIE + '='))?.split(';', 1)[0].slice(COOKIE.length + 1);
		if (response.statusCode !== 200 || !value) {
			throw new Error(`Nexus login failed (HTTP ${response.statusCode})`);
		}
		await session.cookies.set({ url: origin, name: COOKIE, value, path: '/', httpOnly: true, sameSite: 'strict' });
	}

	async attachWorkView(browserViewId: string): Promise<string> {
		const view = this.browserViews.tryGetBrowserView(browserViewId);
		if (!view || view.presentation !== BrowserViewPresentation.Unlisted || view.session.storageScope !== BrowserViewStorageScope.Ephemeral) {
			throw new Error('Missing or invalid Nexus view.');
		}
		const origin = await this.getWorkURL();
		const session = view.session.electronSession;
		const contents = view.getWebContentsView().webContents;
		const local = origin === await this.#localOrigin();
		if (local) {
			await this.#ensureLogin(session, origin);
		}
		if (contents.isDestroyed() || this._store.isDisposed) {
			throw new Error('Nexus view closed during authentication.');
		}
		view.session.permissions.set(origin, [
			{ category: PermissionCategory.Clipboard, state: 'allow' },
			{ category: PermissionCategory.Microphone, state: 'allow' }
		]);
		this.views.get(browserViewId)?.dispose();
		this.#installDownloads(session, browserViewId);
		let timer: ReturnType<typeof setInterval> | undefined;
		if (local) {
			let pending: Promise<void> | undefined;
			const refresh = () => pending ??= this.#ensureLogin(session, origin)
				.finally(() => pending = undefined);
			timer = setInterval(() => refresh().catch(error => this.logService.warn('[workView] Cookie refresh failed', error)), REFRESH_MS);
			(timer as unknown as NodeJS.Timeout).unref?.();
			session.webRequest.onCompleted({ urls: ['http://127.0.0.1/*'] }, details => {
				if (details.statusCode === 401 && details.url.split('?', 1)[0] === origin + '/api/bootstrap') {
					void refresh().then(async () => {
						if (!contents.isDestroyed() && contents.getURL().startsWith(origin + '/')) {
							await contents.executeJavaScript('window.__aexusHostControl?.reconnect?.()');
						}
					}).catch(error => this.logService.warn('[workView] Session refresh failed', error));
				}
			});
		}
		const dispose = () => {
			if (timer) {
				clearInterval(timer);
				session.webRequest.onCompleted(null);
			}
			contents.removeListener('destroyed', dispose);
			this.views.delete(browserViewId);
			if (this.views.size === 0) {
				this.#stopPreferencesWatcher();
			}
		};
		this.views.set(browserViewId, { origin, dispose });
		if (local) {
			this.#ensurePreferencesWatcher();
		}
		contents.once('destroyed', dispose);
		return origin;
	}

	#installDownloads(session: Electron.Session, browserViewId: string): void {
		if (this.sessions.has(session)) {
			return;
		}
		this.sessions.add(session);
		session.on('will-download', (event, item) => {
			const url = item.getURL();
			const origin = this.views.get(browserViewId)?.origin;
			if (!origin || !(url.startsWith(origin + '/') || url.startsWith('blob:' + origin + '/') || url.startsWith('data:'))) {
				event.preventDefault();
				return;
			}
			const dir = this.downloadDirectory;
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
				this.logService.info('[workView] Download', state, file);
				this._onDidDownload.fire({
					filename: item.getFilename() || basename(file),
					state: state === 'completed' ? 'completed' : 'failed',
					path: state === 'completed' ? item.getSavePath() : undefined
				});
			});
		});
	}

	async syncWorkView(browserViewId: string, state: IWorkViewSync): Promise<void> {
		const view = this.browserViews.tryGetBrowserView(browserViewId)?.getWebContentsView();
		const origin = this.views.get(browserViewId)?.origin;
		if (!view || !origin || view.webContents.isDestroyed() || !view.webContents.getURL().startsWith(origin + '/')) {
			return;
		}
		view.setBackgroundColor(state.theme === 'dark' ? '#08090b' : '#ffffff');
		view.webContents.setZoomFactor(state.zoomFactor);
		await view.webContents.executeJavaScript(`window.__aexusHostControl?.setTheme(${JSON.stringify(state.theme)}); window.__aexusHostControl?.setVisible(${!!state.visible})`)
			.catch(error => this.logService.debug('[workView] Work view navigating', error));
	}
}
