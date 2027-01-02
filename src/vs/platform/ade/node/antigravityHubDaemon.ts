/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { spawn } from 'child_process';
import * as crypto from 'crypto';
import { constants as fsConstants, promises as fs } from 'fs';
import * as net from 'net';
import * as os from 'os';
import * as path from '../../../base/common/path.js';
import { isMacintosh, isWindows } from '../../../base/common/platform.js';
import { createDecorator } from '../../instantiation/common/instantiation.js';
import { ILogService } from '../../log/common/log.js';

export type AntigravityHubBackend = 'language_server' | 'agy';
export type AntigravityAppDataDir = 'antigravity' | 'antigravity-cli';

export interface IAntigravityHubGeneration {
	readonly hubKey: AntigravityAppDataDir;
	readonly generation: string;
}

export interface IAntigravityHubState {
	readonly pid: number;
	readonly port: number;
	readonly serverUrl: string;
	readonly bootstrapToken: string;
	readonly binaryPath: string;
	readonly startedAt: number;
	readonly backend?: AntigravityHubBackend;
	readonly sidecarsEnabled?: boolean;
}

interface IPersistedAntigravityHubState extends IAntigravityHubState {
	readonly csrfToken?: string;
}

export const IAntigravityHubDaemonService = createDecorator<IAntigravityHubDaemonService>('antigravityHubDaemonService');

export interface IAntigravityHubDaemonService {
	readonly _serviceBrand: undefined;
	ensureRunning(baseEnv?: NodeJS.ProcessEnv): Promise<IAntigravityHubState | undefined>;
	ensureRunningForAppDataDir(appDataDir: AntigravityAppDataDir, baseEnv?: NodeJS.ProcessEnv): Promise<string | undefined>;
	ensureRunningForUrl(rawUrl: string): Promise<void>;
	getCurrentState(appDataDir?: AntigravityAppDataDir): IAntigravityHubState | undefined;
	getHubGenerationForUrl?(rawUrl: string): IAntigravityHubGeneration | undefined;
	getHubGenerationByKey?(hubKey: string): string | undefined;
	isActive(): Promise<boolean>;
	isHubUrl(rawUrl: string): boolean;
	needsBootstrapRedirect(rawUrl: string, resourceType: string): boolean;
	mintBootstrapRedirect(rawUrl: string, resourceType: string): Promise<string | undefined>;
}

const BOOT_QUERY_PARAM = '_aexusBoot';
const HUB_URL_RE = /http:\/\/(?:localhost|127\.0\.0\.1):(\d+)\/#t=([A-Za-z0-9_-]+)/;
const STARTUP_TIMEOUT_MS = 10_000;
const HEALTH_TIMEOUT_MS = 1_200;
const WATCHDOG_INTERVAL_MS = 4_000;
const AUTO_RESTART_MIN_GAP_MS = 5_000;
const LS_API_SERVER_URL = 'https://generativelanguage.googleapis.com';
const LS_CLOUD_CODE_ENDPOINT = 'https://daily-cloudcode-pa.googleapis.com';
const DEFAULT_ANTIGRAVITY_IDE_VERSION = '2.43.1';
const RUNNING_CONVERSATION_STATUSES = new Set([
	'CASCADE_RUN_STATUS_RUNNING',
	'CASCADE_RUN_STATUS_BUSY',
	'RUN_STATE_RUNNING',
]);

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
	'ANTIGRAVITY_SERVER_CSRF_TOKEN',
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

export async function probeLoopbackHttp(port: number, timeoutMs = HEALTH_TIMEOUT_MS): Promise<boolean> {
	if (!Number.isInteger(port) || port <= 0 || port > 65535) {
		return false;
	}
	const http = await import('http');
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

async function readHubCsrfToken(port: number, timeoutMs: number, daemonDir?: string): Promise<string | undefined> {
	const resolvedDaemonDir = daemonDir || path.join(os.homedir(), '.gemini', 'antigravity', 'daemon');
	const daemonJsonPath = path.join(resolvedDaemonDir, `hub_${port}.json`);
	try {
		const raw = await fs.readFile(daemonJsonPath, 'utf8');
		const parsed = JSON.parse(raw) as { csrfToken?: unknown; csrf_token?: unknown };
		const token = typeof parsed.csrfToken === 'string' ? parsed.csrfToken : typeof parsed.csrf_token === 'string' ? parsed.csrf_token : '';
		if (token) {
			return token;
		}
	} catch { /* fall back to HTML probe */ }

	const http = await import('http');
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

interface IHubRpcResponse {
	readonly statusCode: number;
	readonly body: string;
}

async function postHubRpc(
	port: number,
	rpcPath: string,
	csrfToken: string,
	payloadObj: Record<string, unknown>,
	timeoutMs: number,
	maxBytes = 32768,
): Promise<IHubRpcResponse | undefined> {
	if (!Number.isInteger(port) || port <= 0 || port > 65535 || !csrfToken) {
		return undefined;
	}
	const payload = JSON.stringify(payloadObj);
	const http = await import('http');
	return new Promise<IHubRpcResponse | undefined>(resolve => {
		let settled = false;
		const finish = (result: IHubRpcResponse | undefined) => {
			if (!settled) {
				settled = true;
				resolve(result);
			}
		};
		const req = http.request({
			hostname: '127.0.0.1',
			port,
			path: rpcPath,
			method: 'POST',
			agent: false,
			timeout: timeoutMs,
			headers: {
				'Content-Type': 'application/json',
				'Content-Length': Buffer.byteLength(payload),
				'x-codeium-csrf-token': csrfToken,
			},
		}, res => {
			const statusCode = res.statusCode ?? 0;
			const chunks: Buffer[] = [];
			let totalBytes = 0;
			let exceeded = false;
			res.on('data', (chunk: Buffer | string) => {
				if (exceeded) {
					return;
				}
				const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
				totalBytes += buf.length;
				if (totalBytes > maxBytes) {
					exceeded = true;
					req.destroy();
					finish(undefined);
					return;
				}
				chunks.push(buf);
			});
			res.on('end', () => {
				if (exceeded) {
					finish(undefined);
					return;
				}
				finish({ statusCode, body: Buffer.concat(chunks).toString('utf8') });
			});
			res.on('error', () => finish(undefined));
		});
		req.on('timeout', () => { req.destroy(); finish(undefined); });
		req.on('error', () => finish(undefined));
		req.end(payload);
	});
}

/**
 * Probes a running Antigravity hub's GetAuthStatus RPC.
 * Returns `true` if authenticated, `false` if explicitly unauthenticated (e.g. stale
 * detached hub that missed a fresh sign-in in the official Antigravity app), or
 * `undefined` if inconclusive (timeout/network error).
 */
export async function probeHubHasValidAuth(port: number, timeoutMs = 2500, csrfToken?: string, daemonDir?: string): Promise<boolean | undefined> {
	if (!Number.isInteger(port) || port <= 0 || port > 65535) {
		return undefined;
	}
	const csrf = csrfToken || await readHubCsrfToken(port, timeoutMs, daemonDir);
	if (!csrf) {
		return undefined;
	}
	const res = await postHubRpc(port, '/exa.language_server_pb.LanguageServerService/GetAuthStatus', csrf, {}, timeoutMs, 32768);
	if (!res || res.statusCode !== 200) {
		return undefined;
	}
	try {
		const parsed = JSON.parse(res.body) as { authResult?: Record<string, unknown> };
		const ar = parsed?.authResult;
		if (!ar || typeof ar !== 'object') {
			return undefined;
		}
		return ar.hasValidAuth === true
			|| Boolean(ar.unified)
			|| (typeof ar.email === 'string' && ar.email.length > 0)
			|| (typeof ar.apiKey === 'string' && ar.apiKey.length > 0);
	} catch {
		return undefined;
	}
}

/**
 * Probes a running Antigravity hub's GetServerConfiguration RPC to check whether
 * sidecars are enabled (`config.sidecars.enabled === true`).
 */
export async function probeHubServerConfiguration(port: number, csrfToken?: string, timeoutMs = 2000, daemonDir?: string): Promise<{ sidecarsEnabled: boolean } | undefined> {
	if (!Number.isInteger(port) || port <= 0 || port > 65535) {
		return undefined;
	}
	const csrf = csrfToken || await readHubCsrfToken(port, timeoutMs, daemonDir);
	if (!csrf) {
		return undefined;
	}
	const res = await postHubRpc(port, '/exa.language_server_pb.LanguageServerService/GetServerConfiguration', csrf, {}, timeoutMs, 65536);
	if (!res || res.statusCode !== 200) {
		return undefined;
	}
	try {
		const parsed = JSON.parse(res.body) as { config?: { sidecars?: { enabled?: unknown } } };
		return { sidecarsEnabled: parsed?.config?.sidecars?.enabled === true };
	} catch {
		return undefined;
	}
}

/**
 * Probes a running Antigravity hub's GetAllCascadeTrajectories RPC to determine
 * whether any conversation is actively running.
 * Returns `true` if any trajectory is running/busy, `false` if confirmed zero running,
 * or `undefined` if inconclusive (caller must treat `undefined` as unsafe to kill).
 */
export async function probeHubHasRunningConversations(port: number, csrfToken?: string, timeoutMs = 2500, daemonDir?: string): Promise<boolean | undefined> {
	if (!Number.isInteger(port) || port <= 0 || port > 65535) {
		return undefined;
	}
	const csrf = csrfToken || await readHubCsrfToken(port, timeoutMs, daemonDir);
	if (!csrf) {
		return undefined;
	}
	const res = await postHubRpc(port, '/exa.language_server_pb.LanguageServerService/GetAllCascadeTrajectories', csrf, {}, timeoutMs, 8 * 1024 * 1024);
	if (!res || res.statusCode !== 200) {
		return undefined;
	}
	try {
		const parsed = JSON.parse(res.body) as unknown;
		if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
			return undefined;
		}
		const summaries = (parsed as { trajectorySummaries?: Record<string, { status?: unknown }> }).trajectorySummaries;
		if (summaries === undefined) {
			return false;
		}
		if (!summaries || typeof summaries !== 'object' || Array.isArray(summaries)) {
			return undefined;
		}
		for (const summary of Object.values(summaries)) {
			if (typeof summary?.status === 'string' && RUNNING_CONVERSATION_STATUSES.has(summary.status)) {
				return true;
			}
		}
		return false;
	} catch {
		return undefined;
	}
}

/**
 * Mints a fresh single-use UI bootstrap token via `POST /auth/mint` using the hub's
 * CSRF token (no Origin header).
 */
export async function mintHubBootstrapToken(port: number, allowedOrigin: string, csrfToken?: string, timeoutMs = 2500, daemonDir?: string): Promise<string | undefined> {
	if (!Number.isInteger(port) || port <= 0 || port > 65535) {
		return undefined;
	}
	const csrf = csrfToken || await readHubCsrfToken(port, timeoutMs, daemonDir);
	if (!csrf) {
		return undefined;
	}
	const res = await postHubRpc(port, '/auth/mint', csrf, { allowedOrigin }, timeoutMs, 8192);
	if (!res || res.statusCode !== 200) {
		return undefined;
	}
	try {
		const parsed = JSON.parse(res.body) as { bootstrapToken?: unknown };
		return typeof parsed?.bootstrapToken === 'string' && parsed.bootstrapToken.length > 0
			? parsed.bootstrapToken
			: undefined;
	} catch {
		return undefined;
	}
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

export async function findAntigravityLanguageServerBinary(env?: NodeJS.ProcessEnv, homedir = os.homedir()): Promise<string | undefined> {
	const candidates: string[] = [];
	const envOverride = env?.AEXUS_ANTIGRAVITY_LS_PATH?.trim() || process.env['AEXUS_ANTIGRAVITY_LS_PATH']?.trim();
	if (envOverride) {
		candidates.push(envOverride);
	}
	if (isMacintosh) {
		candidates.push(
			'/Applications/Antigravity.app/Contents/Resources/bin/language_server',
			path.join(homedir, 'Applications', 'Antigravity.app', 'Contents', 'Resources', 'bin', 'language_server'),
		);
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

async function readAntigravityIdeVersion(lsBinaryPath: string): Promise<string> {
	try {
		// .../Contents/Resources/bin/language_server -> .../Contents/Info.plist
		const contentsDir = path.dirname(path.dirname(path.dirname(lsBinaryPath)));
		const plistPath = path.join(contentsDir, 'Info.plist');
		const raw = await fs.readFile(plistPath, 'utf8');
		const match = /<key>CFBundleShortVersionString<\/key>\s*<string>([^<]+)<\/string>/.exec(raw);
		if (match?.[1]?.trim()) {
			return match[1].trim();
		}
	} catch { /* fall back to default */ }
	return DEFAULT_ANTIGRAVITY_IDE_VERSION;
}

async function ensureNodeOnPath(childEnv: NodeJS.ProcessEnv, stateDir: string, homedir = os.homedir()): Promise<void> {
	const rawPath = childEnv.PATH ?? '';
	const dirs = rawPath.split(path.delimiter).map(d => d.trim()).filter(Boolean);
	for (const dir of dirs) {
		if (await isExecutableFile(path.join(dir, 'node'))) {
			return;
		}
	}
	const fallbackDirs = [
		'/opt/homebrew/bin',
		'/usr/local/bin',
		path.join(homedir, '.volta', 'bin'),
		path.join(homedir, '.fnm', 'current', 'bin'),
		path.join(homedir, '.nodenv', 'shims'),
		path.join(homedir, '.asdf', 'shims'),
	];
	for (const dir of fallbackDirs) {
		if (await isExecutableFile(path.join(dir, 'node'))) {
			childEnv.PATH = rawPath ? `${dir}${path.delimiter}${rawPath}` : dir;
			return;
		}
	}
	if ((process.versions as NodeJS.ProcessVersions & { electron?: string }).electron && process.execPath) {
		const binDir = path.join(stateDir, 'bin');
		const wrapperPath = path.join(binDir, 'node');
		const tmpWrapperPath = `${wrapperPath}.${process.pid}.tmp`;
		const escapedExec = process.execPath.replace(/'/g, `'\\''`);
		const script = `#!/bin/sh\nexport ELECTRON_RUN_AS_NODE=1\nexec '${escapedExec}' "$@"\n`;
		await fs.mkdir(binDir, { recursive: true, mode: 0o700 });
		await fs.writeFile(tmpWrapperPath, script, { mode: 0o700 });
		await fs.chmod(tmpWrapperPath, 0o700);
		await fs.rename(tmpWrapperPath, wrapperPath);
		childEnv.PATH = rawPath ? `${binDir}${path.delimiter}${rawPath}` : binDir;
	}
}

export function extractLoopbackOrigin(rawUrl: string): string | undefined {
	if (!rawUrl.startsWith('http://localhost:') && !rawUrl.startsWith('http://127.0.0.1:')) {
		return undefined;
	}
	try {
		const parsed = new URL(rawUrl);
		if (parsed.protocol !== 'http:' || (parsed.hostname !== 'localhost' && parsed.hostname !== '127.0.0.1') || !parsed.port) {
			return undefined;
		}
		return parsed.origin;
	} catch {
		return undefined;
	}
}

export function matchesWebRequestUrlPattern(pattern: string, url: string): boolean {
	if (pattern === '<all_urls>') {
		return true;
	}
	const schemeEnd = pattern.indexOf('://');
	if (schemeEnd <= 0) {
		return false;
	}
	const patternScheme = pattern.slice(0, schemeEnd);
	const rest = pattern.slice(schemeEnd + 3);
	const pathStart = rest.indexOf('/');
	if (pathStart < 0) {
		return false;
	}
	const patternHost = rest.slice(0, pathStart);
	const patternPath = rest.slice(pathStart);
	try {
		const parsed = new URL(url);
		if (patternScheme !== '*' && parsed.protocol !== `${patternScheme}:`) {
			return false;
		}
		const targetHost = parsed.port ? `${parsed.hostname}:${parsed.port}` : parsed.hostname;
		if (patternHost !== '*') {
			if (patternHost.startsWith('*.')) {
				const suffix = patternHost.slice(2);
				if (parsed.hostname !== suffix && !parsed.hostname.endsWith(`.${suffix}`)) {
					return false;
				}
			} else if (targetHost !== patternHost && parsed.hostname !== patternHost) {
				return false;
			}
		}
		if (patternPath === '/*') {
			return true;
		}
		const escaped = patternPath.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
		return new RegExp(`^${escaped}$`).test(`${parsed.pathname}${parsed.search}`);
	} catch {
		return false;
	}
}

const MAX_SIDECAR_ORIGINS_PER_WEBCONTENTS = 32;

interface ISidecarTokenEntry {
	readonly token: string;
	readonly hubKey: string;
	readonly generation: string | undefined;
	readonly seq: number;
}

export type SidecarTokenHubService =
	Pick<IAntigravityHubDaemonService, 'isHubUrl' | 'getCurrentState'>
	& Partial<Pick<IAntigravityHubDaemonService, 'getHubGenerationForUrl' | 'getHubGenerationByKey'>>;

/**
 * Tracks per-WebContents loopback sidecar gateway auth tokens observed from
 * hub-parented `subFrame` navigations (`?token=<tok>`), so Electron main can
 * inject `X-Sidecar-Token` on same-origin subresource/API requests inside
 * cross-site nested iframes where Chromium blocks `SameSite=Lax` cookies.
 *
 * Storage is keyed by `(webContentsId, hubKey)` -> `Map<sidecarOrigin, entry>`
 * so IDE (`antigravity`) and CLI (`antigravity-cli`) hubs have independent
 * origin maps and independent capacity caps; starting, restarting, or filling
 * one hub's sidecar origins can never overwrite or evict the other hub's tokens.
 */
export class AntigravitySidecarTokenStore {
	private readonly _tokens = new Map<number, Map<string, Map<string, ISidecarTokenEntry>>>();
	private _seq = 0;

	recordFromSubFrameRequest(
		webContentsId: number,
		rawUrl: string,
		parentUrl: string | undefined,
		hubService: SidecarTokenHubService,
	): boolean {
		if (!parentUrl || !hubService.isHubUrl(parentUrl) || hubService.isHubUrl(rawUrl)) {
			return false;
		}
		const origin = extractLoopbackOrigin(rawUrl);
		if (!origin) {
			return false;
		}
		let token: string | null = null;
		try {
			token = new URL(rawUrl).searchParams.get('token');
		} catch {
			return false;
		}
		if (!token) {
			return false;
		}
		const hubGen = this._resolveHubGenerationForUrl(parentUrl, hubService);
		if (!hubGen) {
			return false;
		}
		this._evictStaleTokensForHub(hubGen.hubKey, hubGen.generation);
		let perWc = this._tokens.get(webContentsId);
		const isNewWebContents = !perWc;
		if (!perWc) {
			perWc = new Map<string, Map<string, ISidecarTokenEntry>>();
			this._tokens.set(webContentsId, perWc);
		}
		let perHub = perWc.get(hubGen.hubKey);
		if (!perHub) {
			perHub = new Map<string, ISidecarTokenEntry>();
			perWc.set(hubGen.hubKey, perHub);
		} else if (!perHub.has(origin) && perHub.size >= MAX_SIDECAR_ORIGINS_PER_WEBCONTENTS) {
			const oldest = perHub.keys().next().value;
			if (oldest !== undefined) {
				perHub.delete(oldest);
			}
		}
		perHub.set(origin, {
			token,
			hubKey: hubGen.hubKey,
			generation: hubGen.generation,
			seq: ++this._seq,
		});
		return isNewWebContents;
	}

	getToken(
		webContentsId: number,
		rawUrl: string,
		hubService: SidecarTokenHubService,
		parentHubUrl?: string,
	): { origin: string; token: string } | undefined {
		const perWc = this._tokens.get(webContentsId);
		if (!perWc || perWc.size === 0) {
			return undefined;
		}
		const origin = extractLoopbackOrigin(rawUrl);
		if (!origin) {
			return undefined;
		}
		if (parentHubUrl) {
			const hubGen = this._resolveHubGenerationForUrl(parentHubUrl, hubService);
			if (!hubGen) {
				return undefined;
			}
			const entry = perWc.get(hubGen.hubKey)?.get(origin);
			if (!entry) {
				return undefined;
			}
			if (hubGen.generation !== entry.generation) {
				this._evictStaleTokensForHub(entry.hubKey, hubGen.generation);
				return undefined;
			}
			return { origin, token: entry.token };
		}
		let bestEntry: ISidecarTokenEntry | undefined;
		const staleHubs: Array<{ hubKey: string; currentGeneration: string | undefined }> = [];
		for (const [hubKey, perHub] of perWc) {
			const entry = perHub.get(origin);
			if (!entry) {
				continue;
			}
			const currentGeneration = this._resolveCurrentGeneration(hubKey, hubService);
			if (currentGeneration !== entry.generation) {
				staleHubs.push({ hubKey, currentGeneration });
				continue;
			}
			if (!bestEntry || entry.seq > bestEntry.seq) {
				bestEntry = entry;
			}
		}
		for (const stale of staleHubs) {
			this._evictStaleTokensForHub(stale.hubKey, stale.currentGeneration);
		}
		return bestEntry ? { origin, token: bestEntry.token } : undefined;
	}

	deleteWebContents(webContentsId: number): void {
		this._tokens.delete(webContentsId);
	}

	clear(): void {
		this._tokens.clear();
	}

	private _resolveHubGenerationForUrl(
		parentUrl: string,
		hubService: SidecarTokenHubService,
	): { hubKey: string; generation: string | undefined } | undefined {
		if (hubService.getHubGenerationForUrl) {
			return hubService.getHubGenerationForUrl(parentUrl);
		}
		const state = hubService.getCurrentState();
		return {
			hubKey: 'antigravity',
			generation: state ? `${state.pid}:${state.port}` : undefined,
		};
	}

	private _resolveCurrentGeneration(
		hubKey: string,
		hubService: SidecarTokenHubService,
	): string | undefined {
		if (hubService.getHubGenerationByKey) {
			return hubService.getHubGenerationByKey(hubKey);
		}
		const state = hubService.getCurrentState();
		return state ? `${state.pid}:${state.port}` : undefined;
	}

	private _evictStaleTokensForHub(hubKey: string, currentGeneration: string | undefined): void {
		for (const [wcId, perWc] of this._tokens) {
			const perHub = perWc.get(hubKey);
			if (!perHub) {
				continue;
			}
			for (const [origin, entry] of perHub) {
				if (entry.generation !== currentGeneration) {
					perHub.delete(origin);
				}
			}
			if (perHub.size === 0) {
				perWc.delete(hubKey);
			}
			if (perWc.size === 0) {
				this._tokens.delete(wcId);
			}
		}
	}
}

export function needsHubBootstrapRedirect(
	state: IAntigravityHubState | undefined,
	rawUrl: string,
	resourceType: string,
	retiredPorts?: ReadonlySet<number>,
): boolean {
	if (!state) {
		return false;
	}
	if (resourceType !== 'subFrame' && resourceType !== 'mainFrame') {
		return false;
	}
	if (!rawUrl.startsWith('http://127.0.0.1:') && !rawUrl.startsWith('http://localhost:')) {
		return false;
	}
	try {
		const parsed = new URL(rawUrl);
		const reqPort = Number(parsed.port);
		const matchesCanonicalOrigin = parsed.origin === state.serverUrl;
		const matchesCurrentPort = reqPort > 0 && reqPort === state.port;
		const matchesRetired = !matchesCurrentPort && Boolean(retiredPorts && reqPort > 0 && retiredPorts.has(reqPort));
		if (!matchesCurrentPort && !matchesRetired) {
			return false;
		}
		if (!state.bootstrapToken) {
			return true;
		}
		const tokenTag = state.bootstrapToken.slice(0, 8);
		if (matchesCanonicalOrigin && parsed.searchParams.get(BOOT_QUERY_PARAM) === tokenTag) {
			return false;
		}
		return true;
	} catch {
		return false;
	}
}

export function buildHubBootstrapRedirect(
	state: IAntigravityHubState | undefined,
	rawUrl: string,
	resourceType: string,
	retiredPorts?: ReadonlySet<number>,
	overrideToken?: string,
): string | undefined {
	const effectiveToken = overrideToken || state?.bootstrapToken;
	if (!state || !effectiveToken) {
		return undefined;
	}
	if (!needsHubBootstrapRedirect(state, rawUrl, resourceType, retiredPorts)) {
		return undefined;
	}
	try {
		const parsed = new URL(rawUrl);
		const tokenTag = (state.bootstrapToken || effectiveToken).slice(0, 8);
		const target = new URL(state.serverUrl);
		target.pathname = parsed.pathname;
		target.search = parsed.search;
		target.searchParams.set(BOOT_QUERY_PARAM, tokenTag);
		target.hash = `t=${encodeURIComponent(effectiveToken)}`;
		return target.toString();
	} catch {
		return undefined;
	}
}

export class AntigravityHubDaemonService implements IAntigravityHubDaemonService {

	declare readonly _serviceBrand: undefined;

	private _current: IAntigravityHubState | undefined;
	private _csrfToken: string | undefined;
	private _inFlight: Promise<IAntigravityHubState | undefined> | undefined;
	private _preferredPort: number | undefined;
	private readonly _retiredPorts = new Set<number>();
	private _lastBaseEnv: NodeJS.ProcessEnv | undefined;
	private _watchdog: ReturnType<typeof setInterval> | undefined;
	private _lastAutoRestartAt = 0;
	private _cliHub: AntigravityHubDaemonService | undefined;

	constructor(
		@ILogService private readonly _logService: ILogService,
		private readonly _stateDirOverride?: string,
		private readonly _daemonDiscoveryDirOverride?: string,
		private readonly _appDataDir: AntigravityAppDataDir = 'antigravity',
		private readonly _cliDaemonDiscoveryDirOverride?: string,
	) { }

	dispose(): void {
		if (this._watchdog) {
			clearInterval(this._watchdog);
			this._watchdog = undefined;
		}
		this._cliHub?.dispose();
		this._cliHub = undefined;
	}

	private _getOrCreateCliHub(): AntigravityHubDaemonService {
		if (this._appDataDir === 'antigravity-cli') {
			return this;
		}
		if (!this._cliHub) {
			this._cliHub = new AntigravityHubDaemonService(
				this._logService,
				this._stateDirOverride,
				this._cliDaemonDiscoveryDirOverride,
				'antigravity-cli',
			);
		}
		return this._cliHub;
	}

	getCurrentState(appDataDir?: AntigravityAppDataDir): IAntigravityHubState | undefined {
		if (appDataDir === 'antigravity-cli' && this._appDataDir !== 'antigravity-cli') {
			return this._cliHub?.getCurrentState();
		}
		return this._current;
	}

	async isActive(): Promise<boolean> {
		if (this._current && isProcessAlive(this._current.pid)) {
			return true;
		}
		return Boolean(await this._cliHub?.isActive());
	}

	private _isOwnHubUrl(rawUrl: string): boolean {
		if (!rawUrl.startsWith('http://127.0.0.1:') && !rawUrl.startsWith('http://localhost:')) {
			return false;
		}
		const port = this._extractLoopbackPort(rawUrl);
		if (!port) {
			return false;
		}
		return port === this._current?.port || port === this._preferredPort || this._retiredPorts.has(port);
	}

	private _resolveTargetHubForUrl(rawUrl: string): AntigravityHubDaemonService | undefined {
		if (!rawUrl.startsWith('http://127.0.0.1:') && !rawUrl.startsWith('http://localhost:')) {
			return undefined;
		}
		const port = this._extractLoopbackPort(rawUrl);
		if (!port) {
			return undefined;
		}
		if (port === this._current?.port) {
			return this;
		}
		if (this._cliHub && port === this._cliHub._current?.port) {
			return this._cliHub;
		}
		if (this._isOwnHubUrl(rawUrl)) {
			return this;
		}
		if (this._cliHub?._isOwnHubUrl(rawUrl)) {
			return this._cliHub;
		}
		return undefined;
	}

	isHubUrl(rawUrl: string): boolean {
		return Boolean(this._resolveTargetHubForUrl(rawUrl));
	}

	getHubGenerationForUrl(rawUrl: string): IAntigravityHubGeneration | undefined {
		const target = this._resolveTargetHubForUrl(rawUrl);
		if (!target || !target._current) {
			return undefined;
		}
		return {
			hubKey: target._appDataDir,
			generation: `${target._current.pid}:${target._current.port}`,
		};
	}

	getHubGenerationByKey(hubKey: string): string | undefined {
		if (hubKey === this._appDataDir) {
			return this._current ? `${this._current.pid}:${this._current.port}` : undefined;
		}
		if (hubKey === 'antigravity-cli' && this._cliHub) {
			return this._cliHub._current ? `${this._cliHub._current.pid}:${this._cliHub._current.port}` : undefined;
		}
		return undefined;
	}

	private _isOwnHubRequestNeedingRecovery(rawUrl: string, resourceType: string): boolean {
		if (resourceType !== 'subFrame' && resourceType !== 'mainFrame') {
			return false;
		}
		if (!this._isOwnHubUrl(rawUrl)) {
			return false;
		}
		if (this._inFlight) {
			return true;
		}
		return !this._current || !isProcessAlive(this._current.pid);
	}

	needsBootstrapRedirect(rawUrl: string, resourceType: string): boolean {
		if (resourceType !== 'subFrame' && resourceType !== 'mainFrame') {
			return false;
		}
		const target = this._resolveTargetHubForUrl(rawUrl);
		if (!target) {
			return false;
		}
		if (target !== this) {
			return target.needsBootstrapRedirect(rawUrl, resourceType);
		}
		if (this._isOwnHubRequestNeedingRecovery(rawUrl, resourceType)) {
			return true;
		}
		return needsHubBootstrapRedirect(this._current, rawUrl, resourceType, this._retiredPorts);
	}

	async mintBootstrapRedirect(rawUrl: string, resourceType: string): Promise<string | undefined> {
		if (resourceType !== 'subFrame' && resourceType !== 'mainFrame') {
			return undefined;
		}
		const target = this._resolveTargetHubForUrl(rawUrl);
		if (!target) {
			return undefined;
		}
		if (target !== this) {
			return target.mintBootstrapRedirect(rawUrl, resourceType);
		}
		if (this._isOwnHubRequestNeedingRecovery(rawUrl, resourceType)) {
			await this.ensureRunning(this._lastBaseEnv);
		}
		const state = this._current;
		if (!state) {
			return undefined;
		}
		// Avoid calling /auth/mint if the frame is already bootstrapped for the current hub.
		if (!needsHubBootstrapRedirect(state, rawUrl, resourceType, this._retiredPorts)) {
			return undefined;
		}
		const mintedToken = await this._mintFreshBootstrapToken(state);
		if (!mintedToken) {
			if (state.backend === 'language_server') {
				this._logService.warn(`[AntigravityHubDaemon] Failed to mint single-use bootstrap token for ${state.serverUrl}.`);
				return undefined;
			}
			// Legacy agy --hub fallback: reuse static startup bootstrap token.
			return buildHubBootstrapRedirect(state, rawUrl, resourceType, this._retiredPorts);
		}
		let activeState = state;
		if (!state.bootstrapToken && this._current?.pid === state.pid && this._current?.port === state.port) {
			activeState = { ...state, bootstrapToken: mintedToken };
			this._current = activeState;
			void this._persistState({ ...activeState, csrfToken: this._csrfToken }).catch(() => { /* best effort */ });
		}
		return buildHubBootstrapRedirect(activeState, rawUrl, resourceType, this._retiredPorts, mintedToken);
	}

	private async _mintFreshBootstrapToken(state: IAntigravityHubState): Promise<string | undefined> {
		const daemonDir = this._getDaemonDiscoveryDir();
		const cachedCsrf = this._csrfToken;
		const csrf = cachedCsrf || await readHubCsrfToken(state.port, HEALTH_TIMEOUT_MS, daemonDir);
		if (csrf) {
			this._csrfToken = csrf;
			const token = await mintHubBootstrapToken(state.port, state.serverUrl, csrf, 2500, daemonDir);
			if (token) {
				return token;
			}
		}
		// If cached CSRF token was stale, re-read from daemon discovery JSON and retry once.
		if (cachedCsrf) {
			const freshCsrf = await readHubCsrfToken(state.port, HEALTH_TIMEOUT_MS, daemonDir);
			if (freshCsrf && freshCsrf !== cachedCsrf) {
				this._csrfToken = freshCsrf;
				return mintHubBootstrapToken(state.port, state.serverUrl, freshCsrf, 2500, daemonDir);
			}
		}
		return undefined;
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

	private _recordActiveState(state: IAntigravityHubState, csrfToken?: string, previousPort?: number): void {
		const prevPort = previousPort ?? this._current?.port ?? this._preferredPort;
		if (prevPort && prevPort !== state.port) {
			this._retiredPorts.add(prevPort);
		}
		if (this._preferredPort && this._preferredPort !== state.port) {
			this._retiredPorts.add(this._preferredPort);
		}
		this._retiredPorts.delete(state.port);
		if (!this._preferredPort) {
			this._preferredPort = state.port;
		}
		this._current = state;
		if (csrfToken !== undefined) {
			this._csrfToken = csrfToken;
		}
		this._ensureWatchdog();
	}

	private _getStateDir(): string {
		const envDir = process.env['AEXUS_ANTIGRAVITY_HUB_STATE_DIR']?.trim();
		return this._stateDirOverride || envDir || path.join(os.homedir(), '.local', 'state', 'aexus-code');
	}

	private _getDaemonDiscoveryDir(): string {
		if (this._daemonDiscoveryDirOverride) {
			return this._daemonDiscoveryDirOverride;
		}
		const envDir = this._appDataDir === 'antigravity-cli'
			? process.env['AEXUS_ANTIGRAVITY_CLI_DAEMON_DIR']?.trim()
			: process.env['AEXUS_ANTIGRAVITY_DAEMON_DIR']?.trim();
		if (envDir) {
			return envDir;
		}
		if (this._stateDirOverride) {
			return path.join(this._stateDirOverride, this._appDataDir === 'antigravity-cli' ? 'daemon-cli' : 'daemon');
		}
		return path.join(os.homedir(), '.gemini', this._appDataDir, 'daemon');
	}

	private _getStateFilePath(): string {
		return path.join(
			this._getStateDir(),
			this._appDataDir === 'antigravity-cli' ? 'antigravity-cli-hub.json' : 'antigravity-hub.json',
		);
	}

	private _getLogFilePath(): string {
		return path.join(
			this._getStateDir(),
			this._appDataDir === 'antigravity-cli' ? 'antigravity-cli-hub.log' : 'antigravity-hub.log',
		);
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

	async ensureRunningForAppDataDir(appDataDir: AntigravityAppDataDir, baseEnv?: NodeJS.ProcessEnv): Promise<string | undefined> {
		if (appDataDir !== 'antigravity' && appDataDir !== 'antigravity-cli') {
			return undefined;
		}
		if (appDataDir === 'antigravity-cli') {
			const cliHub = this._getOrCreateCliHub();
			const state = await cliHub.ensureRunning(baseEnv ?? this._lastBaseEnv);
			return state?.serverUrl;
		}
		const state = await this.ensureRunning(baseEnv);
		return state?.serverUrl;
	}

	async ensureRunningForUrl(rawUrl: string): Promise<void> {
		const target = this._resolveTargetHubForUrl(rawUrl);
		if (!target) {
			return;
		}
		await target.ensureRunning(target._lastBaseEnv ?? this._lastBaseEnv);
	}

	private _toPublicState(persisted: IPersistedAntigravityHubState): IAntigravityHubState {
		return {
			pid: persisted.pid,
			port: persisted.port,
			serverUrl: persisted.serverUrl,
			bootstrapToken: persisted.bootstrapToken,
			binaryPath: persisted.binaryPath,
			startedAt: persisted.startedAt,
			backend: persisted.backend,
			sidecarsEnabled: persisted.sidecarsEnabled,
		};
	}

	private async _waitForPortFree(port: number, timeoutMs = 1500): Promise<boolean> {
		const deadline = Date.now() + timeoutMs;
		while (Date.now() < deadline) {
			if (await isLoopbackPortFree(port)) {
				return true;
			}
			await new Promise(resolve => setTimeout(resolve, 100));
		}
		return isLoopbackPortFree(port);
	}

	private async _ensureRunningInternal(baseEnv?: NodeJS.ProcessEnv): Promise<IAntigravityHubState | undefined> {
		const lsBinaryPath = await findAntigravityLanguageServerBinary(baseEnv);
		const daemonDir = this._getDaemonDiscoveryDir();
		let fallbackHealthyHub: { state: IAntigravityHubState; csrfToken?: string } | undefined;
		let avoidReclaimingPort: number | undefined;
		let reclaimCandidatePort: number | undefined;

		// 1. Fast-path: cached daemon still alive, responding, authenticated, and sidecar-capable when language_server is installed.
		if (this._current && isProcessAlive(this._current.pid) && await probeLoopbackHttp(this._current.port, 800)) {
			const authOk = await probeHubHasValidAuth(this._current.port, 2000, this._csrfToken, daemonDir);
			if (authOk === false) {
				const hasRunning = await probeHubHasRunningConversations(this._current.port, this._csrfToken, 2500, daemonDir);
				if (hasRunning === false) {
					this._logService.warn(`[AntigravityHubDaemon] Cached hub at ${this._current.serverUrl} (pid ${this._current.pid}, app_data_dir=${this._appDataDir}) is unauthenticated and idle; restarting to reload credentials.`);
					await this._terminateStaleHub(this._current.pid);
				} else {
					this._logService.warn(`[AntigravityHubDaemon] Cached hub at ${this._current.serverUrl} (pid ${this._current.pid}, app_data_dir=${this._appDataDir}) failed auth probe but has active/indeterminate conversations; keeping it alive.`);
					this._ensureWatchdog();
					return this._current;
				}
			} else {
				let sidecarsEnabled = this._current.sidecarsEnabled;
				const isLegacyBackend = this._current.backend !== 'language_server';
				if (lsBinaryPath && isLegacyBackend && sidecarsEnabled !== true) {
					const cfg = await probeHubServerConfiguration(this._current.port, this._csrfToken, 2000, daemonDir);
					if (cfg) {
						sidecarsEnabled = cfg.sidecarsEnabled;
						if (sidecarsEnabled) {
							this._current = { ...this._current, sidecarsEnabled: true };
						}
					}
				}
				// Only migrate when a legacy non-language_server hub is confirmed to lack sidecars.
				// Never churn an already-running language_server hub or an inconclusive RPC timeout.
				if (!lsBinaryPath || !isLegacyBackend || sidecarsEnabled !== false) {
					this._ensureWatchdog();
					return this._current;
				}
				// Upgrade legacy sidecar-less hub to language_server --enable_sidecars safely.
				const hasRunning = await probeHubHasRunningConversations(this._current.port, this._csrfToken, 2500, daemonDir);
				if (hasRunning === false) {
					this._logService.info(`[AntigravityHubDaemon] Upgrading idle legacy hub at ${this._current.serverUrl} (pid ${this._current.pid}, app_data_dir=${this._appDataDir}) to language_server --enable_sidecars.`);
					await this._terminateStaleHub(this._current.pid);
					await this._waitForPortFree(this._current.port);
				} else {
					this._logService.info(`[AntigravityHubDaemon] Legacy hub at ${this._current.serverUrl} (pid ${this._current.pid}, app_data_dir=${this._appDataDir}) has active/unknown conversations; leaving it running and starting language_server --enable_sidecars on a fresh port.`);
					this._retiredPorts.add(this._current.port);
					avoidReclaimingPort = this._current.port;
					fallbackHealthyHub = { state: this._current, csrfToken: this._csrfToken };
				}
			}
		}
		const previousPort = this._current?.port;
		const preferredPort = previousPort ?? this._preferredPort;
		if (preferredPort && !this._preferredPort) {
			this._preferredPort = preferredPort;
		}
		this._current = undefined;
		this._csrfToken = undefined;

		// 2. Reattach to an existing detached daemon persisted across restarts (only if authenticated and no sidecar upgrade needed).
		if (!fallbackHealthyHub) {
			const persisted = await this._readHealthyPersistedState();
			if (persisted) {
				const authOk = await probeHubHasValidAuth(persisted.port, 2500, persisted.csrfToken, daemonDir);
				if (authOk === false) {
					const hasRunning = await probeHubHasRunningConversations(persisted.port, persisted.csrfToken, 2500, daemonDir);
					if (hasRunning === false) {
						this._logService.warn(`[AntigravityHubDaemon] Persisted hub at ${persisted.serverUrl} (pid ${persisted.pid}, app_data_dir=${this._appDataDir}) is unauthenticated and idle; restarting fresh hub to pick up current login.`);
						await this._terminateStaleHub(persisted.pid);
					} else {
						this._logService.warn(`[AntigravityHubDaemon] Persisted hub at ${persisted.serverUrl} (pid ${persisted.pid}, app_data_dir=${this._appDataDir}) failed auth probe but has active/indeterminate conversations; keeping it alive.`);
						const publicState = this._toPublicState(persisted);
						this._recordActiveState(publicState, persisted.csrfToken, previousPort);
						return publicState;
					}
				} else {
					let sidecarsEnabled = persisted.sidecarsEnabled;
					const isLegacyBackend = persisted.backend !== 'language_server';
					if (lsBinaryPath && isLegacyBackend && sidecarsEnabled !== true) {
						const cfg = await probeHubServerConfiguration(persisted.port, persisted.csrfToken, 2000, daemonDir);
						if (cfg) {
							sidecarsEnabled = cfg.sidecarsEnabled;
						}
					}
					const publicState: IAntigravityHubState = {
						...this._toPublicState(persisted),
						sidecarsEnabled: sidecarsEnabled ?? persisted.sidecarsEnabled,
					};
					// Only migrate when a legacy non-language_server hub is confirmed to lack sidecars.
					// Never churn an already-running language_server hub or an inconclusive RPC timeout.
					if (!lsBinaryPath || !isLegacyBackend || sidecarsEnabled !== false) {
						this._recordActiveState(publicState, persisted.csrfToken, previousPort);
						this._logService.info(`[AntigravityHubDaemon] Reattached to persistent hub at ${publicState.serverUrl} (pid ${publicState.pid}, app_data_dir=${this._appDataDir}, backend=${publicState.backend ?? 'agy'}, sidecars=${String(publicState.sidecarsEnabled ?? false)}).`);
						return publicState;
					}
					// Persisted hub is a legacy sidecar-less agy --hub while language_server is installed.
					const hasRunning = await probeHubHasRunningConversations(persisted.port, persisted.csrfToken, 2500, daemonDir);
					if (hasRunning === false) {
						this._logService.info(`[AntigravityHubDaemon] Persisted legacy hub at ${persisted.serverUrl} (pid ${persisted.pid}) has zero running conversations; stopping and upgrading to language_server --enable_sidecars.`);
						await this._terminateStaleHub(persisted.pid);
						await this._waitForPortFree(persisted.port);
						reclaimCandidatePort = persisted.port;
					} else {
						this._logService.info(`[AntigravityHubDaemon] Persisted legacy hub at ${persisted.serverUrl} (pid ${persisted.pid}) has active/unknown conversations; keeping it alive and launching language_server --enable_sidecars on a fresh port.`);
						this._retiredPorts.add(persisted.port);
						avoidReclaimingPort = persisted.port;
						fallbackHealthyHub = { state: publicState, csrfToken: persisted.csrfToken };
					}
				}
			}
		}

		// 2.5. Discover and adopt an already-running compatible peer Antigravity hub before spawning a duplicate daemon.
		const adoptedPeer = await this._discoverAdoptablePeerHub(Boolean(lsBinaryPath), lsBinaryPath, avoidReclaimingPort);
		if (adoptedPeer) {
			this._recordActiveState(adoptedPeer.state, adoptedPeer.csrfToken, previousPort);
			return adoptedPeer.state;
		}

		// 3. Spawn a new detached hub: prefer Antigravity's language_server --enable_sidecars, falling back to agy --hub.
		const targetReclaimPort = reclaimCandidatePort ?? preferredPort;
		const canReclaimPort = targetReclaimPort && targetReclaimPort !== avoidReclaimingPort && await isLoopbackPortFree(targetReclaimPort)
			? targetReclaimPort
			: undefined;

		if (lsBinaryPath) {
			try {
				const { state, csrfToken } = await this._spawnLanguageServerHub(lsBinaryPath, baseEnv, canReclaimPort);
				this._recordActiveState(state, csrfToken, previousPort);
				return state;
			} catch (err) {
				this._logService.warn(`[AntigravityHubDaemon] Failed to start language_server hub, falling back: ${err instanceof Error ? err.message : String(err)}`);
			}
		}

		if (fallbackHealthyHub) {
			this._recordActiveState(fallbackHealthyHub.state, fallbackHealthyHub.csrfToken, previousPort);
			return fallbackHealthyHub.state;
		}

		const agyBinaryPath = await findAgyBinary(baseEnv);
		if (!agyBinaryPath) {
			return undefined;
		}

		try {
			const { state, csrfToken } = await this._spawnAgyHub(agyBinaryPath, baseEnv, canReclaimPort);
			this._recordActiveState(state, csrfToken, previousPort);
			return state;
		} catch (err) {
			this._logService.warn(`[AntigravityHubDaemon] Failed to start persistent hub, falling back to extension-managed hub: ${err instanceof Error ? err.message : String(err)}`);
			return undefined;
		}
	}

	private async _readHealthyPersistedState(): Promise<IPersistedAntigravityHubState | undefined> {
		const statePath = this._getStateFilePath();
		try {
			const raw = await fs.readFile(statePath, 'utf8');
			const parsed = JSON.parse(raw) as Partial<IPersistedAntigravityHubState>;
			const hasValidBootstrapOrAdoptedCsrf = typeof parsed.bootstrapToken === 'string' && (
				parsed.bootstrapToken.length > 0
				|| (parsed.backend === 'language_server' && typeof parsed.csrfToken === 'string' && parsed.csrfToken.length > 0)
			);
			if (
				typeof parsed.pid !== 'number' ||
				typeof parsed.port !== 'number' ||
				typeof parsed.serverUrl !== 'string' ||
				typeof parsed.bootstrapToken !== 'string' ||
				!hasValidBootstrapOrAdoptedCsrf ||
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
			const backend: AntigravityHubBackend | undefined = parsed.backend === 'language_server' || parsed.backend === 'agy'
				? parsed.backend
				: undefined;
			return {
				pid: parsed.pid,
				port: parsed.port,
				serverUrl: parsed.serverUrl,
				bootstrapToken: parsed.bootstrapToken,
				binaryPath: typeof parsed.binaryPath === 'string' ? parsed.binaryPath : '',
				startedAt: typeof parsed.startedAt === 'number' ? parsed.startedAt : Date.now(),
				backend,
				sidecarsEnabled: typeof parsed.sidecarsEnabled === 'boolean' ? parsed.sidecarsEnabled : undefined,
				csrfToken: typeof parsed.csrfToken === 'string' && parsed.csrfToken.length > 0 ? parsed.csrfToken : undefined,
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

	private async _persistState(persisted: IPersistedAntigravityHubState): Promise<void> {
		const statePath = this._getStateFilePath();
		const tmpPath = `${statePath}.${process.pid}.tmp`;
		await fs.writeFile(tmpPath, JSON.stringify(persisted, null, 2) + '\n', { mode: 0o600 });
		await fs.rename(tmpPath, statePath);
	}

	private async _spawnLanguageServerHub(
		binaryPath: string,
		baseEnv?: NodeJS.ProcessEnv,
		preferredPort?: number,
	): Promise<{ state: IAntigravityHubState; csrfToken: string }> {
		const stateDir = this._getStateDir();
		await fs.mkdir(stateDir, { recursive: true, mode: 0o700 });

		const port = await allocateLoopbackPort(preferredPort);
		const csrfToken = crypto.randomUUID();
		const ideVersion = await readAntigravityIdeVersion(binaryPath);
		const logPath = this._getLogFilePath();
		const logHandle = await fs.open(logPath, fsConstants.O_CREAT | fsConstants.O_WRONLY | fsConstants.O_TRUNC, 0o600);

		const childEnv: NodeJS.ProcessEnv = { ...(baseEnv ?? process.env) };
		for (const key of STRIP_CHILD_ENV_KEYS) {
			delete childEnv[key];
		}
		childEnv.HOME = os.homedir();
		childEnv.ANTIGRAVITY_SERVER_CSRF_TOKEN = csrfToken;
		childEnv.AGY_REQUIRE_AUTHENTICATED_UI_BOOTSTRAP = '1';
		childEnv.ANTIGRAVITY_AUTH_SUCCESS_APP = 'aexus-code';
		if (isMacintosh && !childEnv.NODE_USE_SYSTEM_CA) {
			childEnv.NODE_USE_SYSTEM_CA = '1';
		}
		await ensureNodeOnPath(childEnv, stateDir);

		const args = [
			'--standalone',
			'--override_ide_name', 'antigravity',
			'--subclient_type', 'hub',
			'--override_ide_version', ideVersion,
			'--override_user_agent_name', 'antigravity',
			'--https_server_port', '0',
			'--http_server_port', String(port),
			'--app_data_dir', this._appDataDir,
			'--api_server_url', LS_API_SERVER_URL,
			'--cloud_code_endpoint', LS_CLOUD_CODE_ENDPOINT,
			'--enable_sidecars',
		];

		let childExited = false;
		let exitCode: number | null = null;
		let child: ReturnType<typeof spawn>;
		try {
			child = spawn(binaryPath, args, {
				cwd: os.homedir(),
				env: childEnv,
				detached: true,
				stdio: ['ignore', logHandle.fd, logHandle.fd],
			});
		} finally {
			await logHandle.close();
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
			throw new Error('Spawned Antigravity language_server hub without a valid PID');
		}

		const serverUrl = `http://127.0.0.1:${port}`;
		const deadline = Date.now() + STARTUP_TIMEOUT_MS;
		let healthy = false;
		while (Date.now() < deadline) {
			if (childExited) {
				throw new Error(`language_server --enable_sidecars exited prematurely (code=${exitCode ?? 'null'})`);
			}
			if (await probeLoopbackHttp(port, 800)) {
				healthy = true;
				break;
			}
			await new Promise(resolve => setTimeout(resolve, 120));
		}
		if (!healthy) {
			try { process.kill(-pid, 'SIGTERM'); } catch { /* ignore */ }
			throw new Error(`language_server hub on port ${port} did not become healthy before timeout`);
		}

		const daemonDir = this._getDaemonDiscoveryDir();
		let bootstrapToken: string | undefined;
		while (Date.now() < deadline) {
			if (childExited) {
				throw new Error(`language_server --enable_sidecars exited before /auth/mint ready (code=${exitCode ?? 'null'})`);
			}
			bootstrapToken = await mintHubBootstrapToken(port, serverUrl, csrfToken, 1500, daemonDir);
			if (bootstrapToken) {
				break;
			}
			await new Promise(resolve => setTimeout(resolve, 120));
		}
		if (!bootstrapToken) {
			try { process.kill(-pid, 'SIGTERM'); } catch { /* ignore */ }
			throw new Error(`Timed out waiting for language_server /auth/mint readiness on port ${port}`);
		}

		const cfg = await probeHubServerConfiguration(port, csrfToken, 2000, daemonDir);
		const sidecarsEnabled = cfg?.sidecarsEnabled ?? true;

		const state: IAntigravityHubState = {
			pid,
			port,
			serverUrl,
			bootstrapToken,
			binaryPath,
			startedAt: Date.now(),
			backend: 'language_server',
			sidecarsEnabled,
		};
		await this._persistState({ ...state, csrfToken });

		this._logService.info(`[AntigravityHubDaemon] Started persistent language_server hub at ${state.serverUrl} (pid ${state.pid}, sidecars=${sidecarsEnabled}).`);
		this._warmAuthInBackground(port, csrfToken);
		void this._logPeerHubInstances(port, pid);
		return { state, csrfToken };
	}

	private async _spawnAgyHub(
		binaryPath: string,
		baseEnv?: NodeJS.ProcessEnv,
		preferredPort?: number,
	): Promise<{ state: IAntigravityHubState; csrfToken?: string }> {
		const stateDir = this._getStateDir();
		await fs.mkdir(stateDir, { recursive: true, mode: 0o700 });

		const port = await allocateLoopbackPort(preferredPort);
		const logPath = this._getLogFilePath();
		const logHandle = await fs.open(logPath, fsConstants.O_CREAT | fsConstants.O_WRONLY | fsConstants.O_TRUNC, 0o600);

		const childEnv: NodeJS.ProcessEnv = { ...(baseEnv ?? process.env) };
		for (const key of STRIP_CHILD_ENV_KEYS) {
			delete childEnv[key];
		}
		childEnv.HOME = os.homedir();
		childEnv.AGY_ENABLE_HUB = '1';
		// Do NOT set ANTIGRAVITY_VSCODE_HOST=1 for the detached hub: stdout is redirected to
		// antigravity-hub.log, so letting agy open the system browser natively avoids swallowing
		// ANTIGRAVITY_OPEN_URL into the log file if interactive sign-in is ever triggered.
		childEnv.ANTIGRAVITY_AUTH_SUCCESS_APP = 'aexus-code';
		if (isMacintosh && !childEnv.NODE_USE_SYSTEM_CA) {
			childEnv.NODE_USE_SYSTEM_CA = '1';
		}

		let childExited = false;
		let exitCode: number | null = null;
		let child: ReturnType<typeof spawn>;
		try {
			child = spawn(binaryPath, ['--hub', `--hub-port=${port}`, `--app_data_dir=${this._appDataDir}`], {
				cwd: os.homedir(),
				env: childEnv,
				detached: true,
				stdio: ['ignore', logHandle.fd, logHandle.fd],
			});
		} finally {
			await logHandle.close();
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

		const daemonDir = this._getDaemonDiscoveryDir();
		const csrfToken = await readHubCsrfToken(port, HEALTH_TIMEOUT_MS, daemonDir);
		const cfg = await probeHubServerConfiguration(port, csrfToken, 2000, daemonDir);
		const state: IAntigravityHubState = {
			pid,
			port,
			serverUrl: `http://127.0.0.1:${port}`,
			bootstrapToken,
			binaryPath,
			startedAt: Date.now(),
			backend: 'agy',
			sidecarsEnabled: cfg?.sidecarsEnabled ?? false,
		};
		await this._persistState({ ...state, csrfToken });

		this._logService.info(`[AntigravityHubDaemon] Started persistent detached agy hub at ${state.serverUrl} (pid ${state.pid}).`);
		this._warmAuthInBackground(port, csrfToken);
		return { state, csrfToken };
	}

	private async _discoverAdoptablePeerHub(
		requireSidecars: boolean,
		lsBinaryPath?: string,
		avoidPort?: number,
	): Promise<{ state: IAntigravityHubState; csrfToken?: string } | undefined> {
		const daemonDir = this._getDaemonDiscoveryDir();
		let entries: string[];
		try {
			entries = await fs.readdir(daemonDir);
		} catch {
			return undefined;
		}

		const candidates: Array<{ filePath: string; filenamePort: number; mtimeMs: number }> = [];
		for (const entry of entries) {
			const match = /^hub_(\d+)\.json$/.exec(entry);
			if (!match) {
				continue;
			}
			const filenamePort = Number(match[1]);
			if (!Number.isInteger(filenamePort) || filenamePort <= 0 || filenamePort > 65535) {
				continue;
			}
			const filePath = path.join(daemonDir, entry);
			try {
				const stat = await fs.stat(filePath);
				candidates.push({ filePath, filenamePort, mtimeMs: stat.mtimeMs });
			} catch {
				// Ignore disappeared discovery files.
			}
		}

		// Prefer the most recently updated peer hub file first.
		candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);

		for (const candidate of candidates) {
			let parsed: { pid?: unknown; httpPort?: unknown; port?: unknown; csrfToken?: unknown; csrf_token?: unknown };
			try {
				parsed = JSON.parse(await fs.readFile(candidate.filePath, 'utf8')) as {
					pid?: unknown;
					httpPort?: unknown;
					port?: unknown;
					csrfToken?: unknown;
					csrf_token?: unknown;
				};
			} catch {
				continue;
			}

			const pid = typeof parsed.pid === 'number' ? parsed.pid : 0;
			const port = typeof parsed.httpPort === 'number'
				? parsed.httpPort
				: typeof parsed.port === 'number'
					? parsed.port
					: candidate.filenamePort;
			if (!Number.isInteger(port) || port <= 0 || port > 65535 || port === avoidPort) {
				continue;
			}
			if (!isProcessAlive(pid)) {
				continue;
			}
			if (!await probeLoopbackHttp(port, 800)) {
				continue;
			}

			const rawCsrf = typeof parsed.csrfToken === 'string'
				? parsed.csrfToken
				: typeof parsed.csrf_token === 'string'
					? parsed.csrf_token
					: undefined;
			const csrfToken = rawCsrf || await readHubCsrfToken(port, HEALTH_TIMEOUT_MS, daemonDir);
			const authOk = await probeHubHasValidAuth(port, 2000, csrfToken, daemonDir);
			if (authOk === false) {
				this._logService.info(`[AntigravityHubDaemon] Skipping unauthenticated peer hub at http://127.0.0.1:${port} (pid ${pid}); leaving peer untouched.`);
				continue;
			}

			const cfg = await probeHubServerConfiguration(port, csrfToken, 2000, daemonDir);
			const sidecarsEnabled = cfg?.sidecarsEnabled;
			if (requireSidecars && sidecarsEnabled !== true) {
				this._logService.info(`[AntigravityHubDaemon] Skipping legacy sidecar-less peer hub at http://127.0.0.1:${port} (pid ${pid}, sidecars=${String(sidecarsEnabled ?? 'unknown')}); leaving standalone peer untouched.`);
				continue;
			}

			const serverUrl = `http://127.0.0.1:${port}`;
			const mintedToken = await mintHubBootstrapToken(port, serverUrl, csrfToken, 2000, daemonDir);
			const backend: AntigravityHubBackend = sidecarsEnabled === true ? 'language_server' : 'agy';
			const state: IAntigravityHubState = {
				pid,
				port,
				serverUrl,
				bootstrapToken: mintedToken ?? '',
				binaryPath: lsBinaryPath ?? '',
				startedAt: Math.round(candidate.mtimeMs) || Date.now(),
				backend,
				sidecarsEnabled: sidecarsEnabled ?? false,
			};

			try {
				await fs.mkdir(this._getStateDir(), { recursive: true, mode: 0o700 });
				await this._persistState({ ...state, csrfToken });
			} catch (err) {
				this._logService.warn(`[AntigravityHubDaemon] Failed to persist adopted peer hub state: ${err instanceof Error ? err.message : String(err)}`);
			}

			this._logService.info(`[AntigravityHubDaemon] Adopted healthy peer Antigravity hub at ${state.serverUrl} (pid ${state.pid}, backend=${backend}, sidecars=${String(state.sidecarsEnabled)}).`);
			return { state, csrfToken };
		}

		return undefined;
	}

	private async _logPeerHubInstances(ownPort: number, ownPid: number): Promise<void> {
		try {
			const daemonDir = this._getDaemonDiscoveryDir();
			const entries = await fs.readdir(daemonDir);
			const livePeers: string[] = [];
			for (const entry of entries) {
				if (!/^hub_\d+\.json$/.test(entry) || entry === `hub_${ownPort}.json`) {
					continue;
				}
				try {
					const parsed = JSON.parse(await fs.readFile(path.join(daemonDir, entry), 'utf8')) as { pid?: unknown; httpPort?: unknown; port?: unknown };
					const peerPid = typeof parsed.pid === 'number' ? parsed.pid : 0;
					if (peerPid > 1 && peerPid !== ownPid && isProcessAlive(peerPid)) {
						livePeers.push(`${entry}(pid=${peerPid})`);
					}
				} catch { /* ignore unreadable peer file */ }
			}
			if (livePeers.length > 0) {
				this._logService.info(`[AntigravityHubDaemon] Detected peer Antigravity hub instance(s) sharing app_data_dir=${this._appDataDir}: ${livePeers.join(', ')}.`);
			}
		} catch { /* ignore */ }
	}

	/**
	 * Fire-and-forget warmup of the hub's Google auth & model cache right after spawn
	 * so the first Antigravity tab does not block ~3-5s on cold auth startup.
	 */
	private _warmAuthInBackground(port: number, csrfToken?: string): void {
		const daemonDir = this._getDaemonDiscoveryDir();
		void (async () => {
			const csrf = csrfToken || await readHubCsrfToken(port, 4000, daemonDir);
			if (!csrf) {
				return;
			}
			await postHubRpc(port, '/exa.language_server_pb.LanguageServerService/GetAuthStatus', csrf, {}, 15000, 32768);
		})().catch(() => { /* best effort warmup */ });
	}
}
