/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { spawn } from 'child_process';
import { closeSync, constants as fsConstants, existsSync, mkdirSync, openSync, promises as fs } from 'fs';
import * as http from 'http';
import * as net from 'net';
import * as os from 'os';
import * as path from '../../../base/common/path.js';
import { isMacintosh, isWindows } from '../../../base/common/platform.js';
import { createDecorator } from '../../instantiation/common/instantiation.js';
import { ILogService } from '../../log/common/log.js';

export interface IAntigravityHubState {
	readonly pid: number;
	readonly port: number;
	readonly serverUrl: string;
	readonly bootstrapToken: string;
	readonly binaryPath: string;
	readonly startedAt: number;
}

export const IAntigravityHubDaemonService = createDecorator<IAntigravityHubDaemonService>('antigravityHubDaemonService');

export interface IAntigravityHubDaemonService {
	readonly _serviceBrand: undefined;
	ensureRunning(baseEnv?: NodeJS.ProcessEnv): Promise<IAntigravityHubState | undefined>;
	getCurrentState(): IAntigravityHubState | undefined;
	isActive(): Promise<boolean>;
	isHubUrl(rawUrl: string): boolean;
	isHubRequestNeedingRecovery(rawUrl: string, resourceType: string): boolean;
	recoverAndGetBootstrapRedirect(rawUrl: string, resourceType: string): Promise<string | undefined>;
	getBootstrapRedirect(rawUrl: string, resourceType: string): string | undefined;
}

const BOOT_QUERY_PARAM = '_aexusBoot';
const HUB_URL_RE = /http:\/\/(?:localhost|127\.0\.0\.1):(\d+)\/#t=([A-Za-z0-9_-]+)/;
const STARTUP_TIMEOUT_MS = 10_000;
const HEALTH_TIMEOUT_MS = 1_200;
const WATCHDOG_INTERVAL_MS = 4_000;
const AUTO_RESTART_MIN_GAP_MS = 5_000;

const STRIP_CHILD_ENV_KEYS = [
	'ELECTRON_RUN_AS_NODE',
	'NODE_CHANNEL_FD',
	'NODE_CHANNEL_SERIALIZATION_MODE',
	'VSCODE_IPC_HOOK',
	'VSCODE_IPC_HOOK_EXTHOST',
	'VSCODE_AMD_ENTRYPOINT',
	'VSCODE_HANDLES_UNCAUGHT_ERRORS',
	'VSCODE_NLS_CONFIG',
	'VSCODE_PID',
	'VSCODE_CODE_CACHE_PATH',
	'ANTIGRAVITY_SERVER_URL',
	'ANTIGRAVITY_VSCODE_HOST',
	'AGY_REQUIRE_AUTHENTICATED_UI_BOOTSTRAP',
] as const;

export function isProcessAlive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 1) {
		return false;
	}
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		return (err as NodeJS.ErrnoException)?.code === 'EPERM';
	}
}

export function probeLoopbackHttp(port: number, timeoutMs = HEALTH_TIMEOUT_MS): Promise<boolean> {
	if (!Number.isInteger(port) || port <= 0 || port > 65535) {
		return Promise.resolve(false);
	}
	return new Promise<boolean>(resolve => {
		let settled = false;
		const finish = (ok: boolean) => {
			if (!settled) {
				settled = true;
				resolve(ok);
			}
		};
		const req = http.get({
			hostname: '127.0.0.1',
			port,
			path: '/',
			agent: false,
			timeout: timeoutMs,
		}, res => {
			const ok = res.statusCode === 200;
			res.resume();
			res.on('end', () => finish(ok));
			res.on('error', () => finish(false));
		});
		req.on('timeout', () => {
			req.destroy();
			finish(false);
		});
		req.on('error', () => finish(false));
	});
}

async function readHubCsrfToken(port: number, timeoutMs: number): Promise<string | undefined> {
	const daemonJsonPath = path.join(os.homedir(), '.gemini', 'antigravity', 'daemon', `hub_${port}.json`);
	try {
		const raw = await fs.readFile(daemonJsonPath, 'utf8');
		const parsed = JSON.parse(raw) as { csrfToken?: unknown; csrf_token?: unknown };
		const token = typeof parsed.csrfToken === 'string' ? parsed.csrfToken : typeof parsed.csrf_token === 'string' ? parsed.csrf_token : '';
		if (token) {
			return token;
		}
	} catch { /* fall back to HTML probe */ }

	return new Promise<string | undefined>(resolve => {
		let settled = false;
		const finish = (token: string | undefined) => {
			if (!settled) {
				settled = true;
				resolve(token);
			}
		};
		const req = http.get({ hostname: '127.0.0.1', port, path: '/', agent: false, timeout: timeoutMs }, res => {
			if (res.statusCode !== 200) {
				res.resume();
				finish(undefined);
				return;
			}
			let body = '';
			res.setEncoding('utf8');
			res.on('data', chunk => {
				if (body.length < 16384) {
					body += chunk;
				}
			});
			res.on('end', () => {
				const match = /"csrfToken":"([^"]+)"/.exec(body);
				finish(match?.[1]);
			});
			res.on('error', () => finish(undefined));
		});
		req.on('timeout', () => { req.destroy(); finish(undefined); });
		req.on('error', () => finish(undefined));
	});
}

/**
 * Probes a running Antigravity hub's GetAuthStatus RPC.
 * Returns `true` if authenticated, `false` if explicitly unauthenticated (e.g. stale
 * detached hub that missed a fresh sign-in in the official Antigravity app), or
 * `undefined` if inconclusive (timeout/network error).
 */
export async function probeHubHasValidAuth(port: number, timeoutMs = 2500): Promise<boolean | undefined> {
	if (!Number.isInteger(port) || port <= 0 || port > 65535) {
		return undefined;
	}
	const csrf = await readHubCsrfToken(port, timeoutMs);
	if (!csrf) {
		return undefined;
	}
	const payload = '{}';
	return new Promise<boolean | undefined>(resolve => {
		let settled = false;
		const finish = (result: boolean | undefined) => {
			if (!settled) {
				settled = true;
				resolve(result);
			}
		};
		const req = http.request({
			hostname: '127.0.0.1',
			port,
			path: '/exa.language_server_pb.LanguageServerService/GetAuthStatus',
			method: 'POST',
			agent: false,
			timeout: timeoutMs,
			headers: {
				'Content-Type': 'application/json',
				'Content-Length': Buffer.byteLength(payload),
				'x-codeium-csrf-token': csrf,
			},
		}, res => {
			if (res.statusCode !== 200) {
				res.resume();
				finish(undefined);
				return;
			}
			let body = '';
			res.setEncoding('utf8');
			res.on('data', chunk => {
				if (body.length < 32768) {
					body += chunk;
				}
			});
			res.on('end', () => {
				try {
					const parsed = JSON.parse(body) as { authResult?: Record<string, unknown> };
					const ar = parsed?.authResult;
					if (!ar || typeof ar !== 'object') {
						finish(undefined);
						return;
					}
					const valid = ar['hasValidAuth'] === true
						|| Boolean(ar['unified'])
						|| (typeof ar['email'] === 'string' && ar['email'].length > 0)
						|| (typeof ar['apiKey'] === 'string' && ar['apiKey'].length > 0);
					finish(valid);
				} catch {
					finish(undefined);
				}
			});
			res.on('error', () => finish(undefined));
		});
		req.on('timeout', () => { req.destroy(); finish(undefined); });
		req.on('error', () => finish(undefined));
		req.end(payload);
	});
}

function isLoopbackPortFree(port: number): Promise<boolean> {
	if (!Number.isInteger(port) || port <= 0 || port > 65535) {
		return Promise.resolve(false);
	}
	return new Promise<boolean>(resolve => {
		const server = net.createServer();
		server.unref();
		server.once('error', () => resolve(false));
		server.listen(port, '127.0.0.1', () => {
			server.close(() => resolve(true));
		});
	});
}

function allocateLoopbackPort(preferredPort?: number): Promise<number> {
	return new Promise<number>((resolve, reject) => {
		const tryBind = (port: number, allowFallback: boolean) => {
			const server = net.createServer();
			server.unref();
			server.once('error', err => {
				if (allowFallback) {
					tryBind(0, false);
				} else {
					reject(err);
				}
			});
			server.listen(port, '127.0.0.1', () => {
				const addr = server.address();
				const bound = typeof addr === 'object' && addr ? addr.port : 0;
				server.close(err => {
					if (err || !bound) {
						reject(err ?? new Error('Failed to allocate loopback port'));
					} else {
						resolve(bound);
					}
				});
			});
		};
		if (preferredPort && Number.isInteger(preferredPort) && preferredPort > 0 && preferredPort <= 65535) {
			tryBind(preferredPort, true);
		} else {
			tryBind(0, false);
		}
	});
}

async function isExecutableFile(filePath: string): Promise<boolean> {
	try {
		const st = await fs.stat(filePath);
		if (!st.isFile()) {
			return false;
		}
		await fs.access(filePath, fsConstants.X_OK);
		return true;
	} catch {
		return false;
	}
}

export async function findAgyBinary(env?: NodeJS.ProcessEnv, homedir = os.homedir()): Promise<string | undefined> {
	const candidates: string[] = [
		path.join(homedir, '.gemini', 'bin', 'agy'),
	];
	if (isMacintosh) {
		candidates.push('/Applications/Gemini.app/Contents/Helpers/agy');
	}
	const rawPath = env?.PATH ?? process.env.PATH ?? '';
	for (const dir of rawPath.split(':')) {
		const trimmed = dir.trim();
		if (trimmed) {
			candidates.push(path.join(trimmed, 'agy'));
		}
	}
	const seen = new Set<string>();
	for (const candidate of candidates) {
		if (seen.has(candidate)) {
			continue;
		}
		seen.add(candidate);
		if (await isExecutableFile(candidate)) {
			return candidate;
		}
	}
	return undefined;
}

export function buildHubBootstrapRedirect(
	state: IAntigravityHubState | undefined,
	rawUrl: string,
	resourceType: string,
	retiredPorts?: ReadonlySet<number>,
): string | undefined {
	if (!state || !state.bootstrapToken) {
		return undefined;
	}
	if (resourceType !== 'subFrame' && resourceType !== 'mainFrame') {
		return undefined;
	}
	if (!rawUrl.startsWith('http://127.0.0.1:') && !rawUrl.startsWith('http://localhost:')) {
		return undefined;
	}
	try {
		const parsed = new URL(rawUrl);
		const reqPort = Number(parsed.port);
		const matchesCurrent = parsed.origin === state.serverUrl;
		const matchesRetired = !matchesCurrent && Boolean(retiredPorts && reqPort > 0 && retiredPorts.has(reqPort));
		if (!matchesCurrent && !matchesRetired) {
			return undefined;
		}
		const tokenTag = state.bootstrapToken.slice(0, 8);
		if (matchesCurrent && parsed.searchParams.get(BOOT_QUERY_PARAM) === tokenTag) {
			return undefined;
		}
		const target = new URL(state.serverUrl);
		target.pathname = parsed.pathname;
		target.search = parsed.search;
		target.searchParams.set(BOOT_QUERY_PARAM, tokenTag);
		target.hash = `t=${encodeURIComponent(state.bootstrapToken)}`;
		return target.toString();
	} catch {
		return undefined;
	}
}

export class AntigravityHubDaemonService implements IAntigravityHubDaemonService {

	declare readonly _serviceBrand: undefined;

	private _current: IAntigravityHubState | undefined;
	private _inFlight: Promise<IAntigravityHubState | undefined> | undefined;
	private _preferredPort: number | undefined;
	private readonly _retiredPorts = new Set<number>();
	private _lastBaseEnv: NodeJS.ProcessEnv | undefined;
	private _watchdog: ReturnType<typeof setInterval> | undefined;
	private _lastAutoRestartAt = 0;

	constructor(
		@ILogService private readonly _logService: ILogService,
		private readonly _stateDirOverride?: string,
	) { }

	getCurrentState(): IAntigravityHubState | undefined {
		return this._current;
	}

	async isActive(): Promise<boolean> {
		return Boolean(this._current && isProcessAlive(this._current.pid));
	}

	isHubUrl(rawUrl: string): boolean {
		if (!rawUrl.startsWith('http://127.0.0.1:') && !rawUrl.startsWith('http://localhost:')) {
			return false;
		}
		const port = this._extractLoopbackPort(rawUrl);
		if (!port) {
			return false;
		}
		return port === this._current?.port || port === this._preferredPort || this._retiredPorts.has(port);
	}

	isHubRequestNeedingRecovery(rawUrl: string, resourceType: string): boolean {
		if (resourceType !== 'subFrame' && resourceType !== 'mainFrame') {
			return false;
		}
		if (!this.isHubUrl(rawUrl)) {
			return false;
		}
		if (this._inFlight) {
			return true;
		}
		return !this._current || !isProcessAlive(this._current.pid);
	}

	async recoverAndGetBootstrapRedirect(rawUrl: string, resourceType: string): Promise<string | undefined> {
		if (!this.isHubUrl(rawUrl)) {
			return undefined;
		}
		const state = await this.ensureRunning(this._lastBaseEnv);
		return buildHubBootstrapRedirect(state, rawUrl, resourceType, this._retiredPorts);
	}

	getBootstrapRedirect(rawUrl: string, resourceType: string): string | undefined {
		return buildHubBootstrapRedirect(this._current, rawUrl, resourceType, this._retiredPorts);
	}

	private _extractLoopbackPort(rawUrl: string): number | undefined {
		const m = /^http:\/\/(?:127\.0\.0\.1|localhost):(\d+)(?:[/?#]|$)/.exec(rawUrl);
		if (!m) {
			return undefined;
		}
		const port = Number(m[1]);
		return Number.isInteger(port) && port > 0 && port <= 65535 ? port : undefined;
	}

	private _ensureWatchdog(): void {
		if (this._watchdog || isWindows) {
			return;
		}
		this._watchdog = setInterval(() => {
			if (!this._current || this._inFlight) {
				return;
			}
			if (isProcessAlive(this._current.pid)) {
				return;
			}
			const now = Date.now();
			if (now - this._lastAutoRestartAt < AUTO_RESTART_MIN_GAP_MS) {
				return;
			}
			this._lastAutoRestartAt = now;
			this._logService.warn(`[AntigravityHubDaemon] Persistent hub (pid ${this._current.pid}, port ${this._current.port}) exited; auto-restarting to keep sessions alive.`);
			void this.ensureRunning(this._lastBaseEnv);
		}, WATCHDOG_INTERVAL_MS);
		(this._watchdog as unknown as { unref?(): void } | undefined)?.unref?.();
	}

	private _recordActiveState(state: IAntigravityHubState): void {
		const prevPort = this._current?.port ?? this._preferredPort;
		if (prevPort && prevPort !== state.port) {
			this._retiredPorts.add(prevPort);
		}
		this._retiredPorts.delete(state.port);
		if (!this._preferredPort) {
			this._preferredPort = state.port;
		}
		this._current = state;
		this._ensureWatchdog();
	}

	private _getStateDir(): string {
		const envDir = process.env['AEXUS_ANTIGRAVITY_HUB_STATE_DIR']?.trim();
		return this._stateDirOverride || envDir || path.join(os.homedir(), '.local', 'state', 'aexus-code');
	}

	private _getStateFilePath(): string {
		return path.join(this._getStateDir(), 'antigravity-hub.json');
	}

	private _getLogFilePath(): string {
		return path.join(this._getStateDir(), 'antigravity-hub.log');
	}

	async ensureRunning(baseEnv?: NodeJS.ProcessEnv): Promise<IAntigravityHubState | undefined> {
		if (isWindows) {
			return undefined;
		}
		if (baseEnv) {
			this._lastBaseEnv = baseEnv;
		}
		if (this._inFlight) {
			return this._inFlight;
		}
		const run = this._ensureRunningInternal(baseEnv ?? this._lastBaseEnv).finally(() => {
			if (this._inFlight === run) {
				this._inFlight = undefined;
			}
		});
		this._inFlight = run;
		return run;
	}

	private async _ensureRunningInternal(baseEnv?: NodeJS.ProcessEnv): Promise<IAntigravityHubState | undefined> {
		// 1. Fast-path: cached daemon still alive, responding, and not stuck unauthenticated.
		if (this._current && isProcessAlive(this._current.pid) && await probeLoopbackHttp(this._current.port, 800)) {
			const authOk = await probeHubHasValidAuth(this._current.port, 2000);
			if (authOk !== false) {
				this._ensureWatchdog();
				return this._current;
			}
			this._logService.warn(`[AntigravityHubDaemon] Cached hub at ${this._current.serverUrl} (pid ${this._current.pid}) is unauthenticated; restarting to reload credentials.`);
			await this._terminateStaleHub(this._current.pid);
		}
		const preferredPort = this._current?.port ?? this._preferredPort;
		if (preferredPort && !this._preferredPort) {
			this._preferredPort = preferredPort;
		}
		this._current = undefined;

		// 2. Reattach to an existing detached daemon persisted across restarts (only if authenticated).
		const persisted = await this._readHealthyPersistedState();
		if (persisted) {
			const authOk = await probeHubHasValidAuth(persisted.port, 2500);
			if (authOk !== false) {
				this._recordActiveState(persisted);
				this._logService.info(`[AntigravityHubDaemon] Reattached to persistent hub at ${persisted.serverUrl} (pid ${persisted.pid}).`);
				return persisted;
			}
			this._logService.warn(`[AntigravityHubDaemon] Persisted hub at ${persisted.serverUrl} (pid ${persisted.pid}) is unauthenticated; restarting fresh hub to pick up current login.`);
			await this._terminateStaleHub(persisted.pid);
		}

		// 3. Spawn a new detached agy --hub daemon (reclaiming the previous port whenever free so
		//    already-running extension hosts and webviews reconnect seamlessly after Antigravity updates).
		const binaryPath = await findAgyBinary(baseEnv);
		if (!binaryPath) {
			return undefined;
		}

		try {
			const reclaimPort = preferredPort && await isLoopbackPortFree(preferredPort) ? preferredPort : undefined;
			const spawned = await this._spawnDetachedHub(binaryPath, baseEnv, reclaimPort);
			this._recordActiveState(spawned);
			return spawned;
		} catch (err) {
			this._logService.warn(`[AntigravityHubDaemon] Failed to start persistent hub, falling back to extension-managed hub: ${err instanceof Error ? err.message : String(err)}`);
			return undefined;
		}
	}

	private async _readHealthyPersistedState(): Promise<IAntigravityHubState | undefined> {
		const statePath = this._getStateFilePath();
		if (!existsSync(statePath)) {
			return undefined;
		}
		try {
			const raw = await fs.readFile(statePath, 'utf8');
			const parsed = JSON.parse(raw) as Partial<IAntigravityHubState>;
			if (
				typeof parsed.pid !== 'number' ||
				typeof parsed.port !== 'number' ||
				typeof parsed.serverUrl !== 'string' ||
				typeof parsed.bootstrapToken !== 'string' ||
				!parsed.bootstrapToken ||
				parsed.serverUrl !== `http://127.0.0.1:${parsed.port}`
			) {
				return undefined;
			}
			if (!isProcessAlive(parsed.pid)) {
				return undefined;
			}
			if (!await probeLoopbackHttp(parsed.port)) {
				return undefined;
			}
			return {
				pid: parsed.pid,
				port: parsed.port,
				serverUrl: parsed.serverUrl,
				bootstrapToken: parsed.bootstrapToken,
				binaryPath: typeof parsed.binaryPath === 'string' ? parsed.binaryPath : '',
				startedAt: typeof parsed.startedAt === 'number' ? parsed.startedAt : Date.now(),
			};
		} catch {
			return undefined;
		}
	}

	private async _terminateStaleHub(pid: number): Promise<void> {
		try {
			process.kill(pid, 'SIGTERM');
		} catch { /* ignore */ }
		try {
			await fs.unlink(this._getStateFilePath());
		} catch { /* ignore */ }
	}

	private async _spawnDetachedHub(binaryPath: string, baseEnv?: NodeJS.ProcessEnv, preferredPort?: number): Promise<IAntigravityHubState> {
		const stateDir = this._getStateDir();
		mkdirSync(stateDir, { recursive: true, mode: 0o700 });

		const port = await allocateLoopbackPort(preferredPort);
		const logPath = this._getLogFilePath();
		const logFd = openSync(logPath, fsConstants.O_CREAT | fsConstants.O_WRONLY | fsConstants.O_TRUNC, 0o600);

		const childEnv: NodeJS.ProcessEnv = { ...(baseEnv ?? process.env) };
		for (const key of STRIP_CHILD_ENV_KEYS) {
			delete childEnv[key];
		}
		childEnv['HOME'] = os.homedir();
		childEnv['AGY_ENABLE_HUB'] = '1';
		// Do NOT set ANTIGRAVITY_VSCODE_HOST=1 for the detached hub: stdout is redirected to
		// antigravity-hub.log, so letting agy open the system browser natively avoids swallowing
		// ANTIGRAVITY_OPEN_URL into the log file if interactive sign-in is ever triggered.
		childEnv['ANTIGRAVITY_AUTH_SUCCESS_APP'] = 'aexus-code';
		if (isMacintosh && !childEnv['NODE_USE_SYSTEM_CA']) {
			childEnv['NODE_USE_SYSTEM_CA'] = '1';
		}

		let childExited = false;
		let exitCode: number | null = null;
		let child: ReturnType<typeof spawn>;
		try {
			child = spawn(binaryPath, ['--hub', `--hub-port=${port}`, '--app_data_dir=antigravity'], {
				cwd: os.homedir(),
				env: childEnv,
				detached: true,
				stdio: ['ignore', logFd, logFd],
			});
		} finally {
			closeSync(logFd);
		}

		child.on('exit', code => {
			childExited = true;
			exitCode = code;
		});
		child.on('error', () => {
			childExited = true;
		});
		child.unref();

		const pid = child.pid;
		if (!pid) {
			throw new Error('Spawned agy hub without a valid PID');
		}

		const deadline = Date.now() + STARTUP_TIMEOUT_MS;
		let bootstrapToken: string | undefined;
		while (Date.now() < deadline) {
			if (childExited) {
				throw new Error(`agy --hub exited prematurely (code=${exitCode ?? 'null'})`);
			}
			try {
				const text = await fs.readFile(logPath, 'utf8');
				const match = HUB_URL_RE.exec(text);
				if (match && Number(match[1]) === port && match[2]) {
					bootstrapToken = match[2];
					break;
				}
			} catch { /* log not flushed yet */ }
			await new Promise(resolve => setTimeout(resolve, 120));
		}

		if (!bootstrapToken) {
			try { process.kill(-pid, 'SIGTERM'); } catch { /* ignore */ }
			throw new Error(`Timed out waiting for agy --hub bootstrap token on port ${port}`);
		}

		let healthy = false;
		while (Date.now() < deadline) {
			if (await probeLoopbackHttp(port, 800)) {
				healthy = true;
				break;
			}
			await new Promise(resolve => setTimeout(resolve, 150));
		}
		if (!healthy) {
			try { process.kill(-pid, 'SIGTERM'); } catch { /* ignore */ }
			throw new Error(`agy --hub on port ${port} did not become healthy before timeout`);
		}

		const state: IAntigravityHubState = {
			pid,
			port,
			serverUrl: `http://127.0.0.1:${port}`,
			bootstrapToken,
			binaryPath,
			startedAt: Date.now(),
		};

		const statePath = this._getStateFilePath();
		const tmpPath = `${statePath}.${process.pid}.tmp`;
		await fs.writeFile(tmpPath, JSON.stringify(state, null, 2) + '\n', { mode: 0o600 });
		await fs.rename(tmpPath, statePath);

		this._logService.info(`[AntigravityHubDaemon] Started persistent detached hub at ${state.serverUrl} (pid ${state.pid}).`);
		this._warmAuthInBackground(port);
		return state;
	}

	/**
	 * Fire-and-forget warmup of the hub's Google auth & model cache right after spawn
	 * so the first Antigravity tab does not block ~3-5s on cold auth startup.
	 */
	private _warmAuthInBackground(port: number): void {
		const req = http.get({ hostname: '127.0.0.1', port, path: '/', agent: false, timeout: 4000 }, res => {
			if (res.statusCode !== 200) {
				res.resume();
				return;
			}
			let body = '';
			res.setEncoding('utf8');
			res.on('data', chunk => {
				if (body.length < 8192) {
					body += chunk;
				}
			});
			res.on('end', () => {
				const match = /"csrfToken":"([^"]+)"/.exec(body);
				if (!match?.[1]) {
					return;
				}
				const payload = '{}';
				const authReq = http.request({
					hostname: '127.0.0.1',
					port,
					path: '/exa.language_server_pb.LanguageServerService/GetAuthStatus',
					method: 'POST',
					agent: false,
					timeout: 15000,
					headers: {
						'Content-Type': 'application/json',
						'Content-Length': Buffer.byteLength(payload),
						'x-codeium-csrf-token': match[1],
					},
				}, authRes => {
					authRes.resume();
				});
				authReq.on('error', () => { /* best effort warmup */ });
				authReq.on('timeout', () => authReq.destroy());
				authReq.end(payload);
			});
		});
		req.on('error', () => { /* best effort warmup */ });
		req.on('timeout', () => req.destroy());
	}
}
