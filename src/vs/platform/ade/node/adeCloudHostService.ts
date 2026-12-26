/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { spawn } from 'child_process';
import * as crypto from 'crypto';
import type { Database } from '@vscode/sqlite3';
import { promises as fs } from 'fs';
import * as net from 'net';
import * as os from 'os';
import { VSBuffer } from '../../../base/common/buffer.js';
import { Emitter } from '../../../base/common/event.js';
import { parse, ParseError, ParseOptions } from '../../../base/common/json.js';
import { Disposable } from '../../../base/common/lifecycle.js';
import * as path from '../../../base/common/path.js';
import { isMacintosh, isWindows } from '../../../base/common/platform.js';
import { ILogService } from '../../log/common/log.js';
import {
	AdeCloudHostOs,
	AdeCloudHostSource,
	IAdeCloudHost,
	IAdeCloudHostBackendService,
	IAdeCloudHostConnectionCheck,
	IAdeCloudHostImportResult,
	IAdeCloudHostUpsertInput,
	IAdeRemoteBatchProbeResult,
	IAdeRemoteBatchProbeSpec,
	IAdeRemoteDirEntry,
	IAdeRemoteFileChunk,
	IAdeRemoteFileStat,
	IAdeRemoteGitWorktree,
	IAdeRemoteGitWorktreeAddOptions,
	IAdeRemotePortForwardResult,
	IAdeRemoteScmStatusEntry,
	isShallowRemoteRootPath,
	normalizeRemoteProjectPath,
	sanitizeSshAlias,
	toRemoteNativePath,
} from '../common/adeCloudHosts.js';
import { stripAgentControlEnv } from '../common/adeEnv.js';
import { resolveDefaultVsCodePaths } from './vscodeConfigMigration.js';

export interface IAdeCloudHostNodeServiceOptions {
	readonly userDataPath?: string;
	readonly homedir?: string;
	readonly vsCodeUserDataDir?: string;
	readonly sshConfigPath?: string;
	readonly syncUserSshDir?: boolean;
	readonly autoImportOnFirstLoad?: boolean;
	readonly sshExecutable?: string;
	readonly logService?: ILogService;
	/** Max concurrent SSH child sessions per target host (default 4, safely below OpenSSH MaxSessions=10). */
	readonly maxConcurrentSshPerHost?: number;
	/** Micro-batch coalescing window (ms) for remote stat/readdir bursts (default 12ms; 0 disables delay). */
	readonly fsMicroBatchWindowMs?: number;
	/** Max unique paths coalesced into a single batched SSH stat/readdir invocation (default 32). */
	readonly fsMicroBatchMaxSize?: number;
}

export interface IAdeCloudHostSshPoolStats {
	readonly active: number;
	readonly queued: number;
	readonly peakActive: number;
	readonly totalExecuted: number;
	readonly maxConcurrent: number;
}

interface IHostSshPool {
	active: number;
	peakActive: number;
	totalExecuted: number;
	readonly waiters: Array<{ readonly resolve: () => void; readonly reject: (err: Error) => void }>;
}

interface IStatBatchItem {
	readonly normPath: string;
	readonly dedupeKey: string;
	readonly resolvers: Array<{ readonly resolve: (stat: IAdeRemoteFileStat) => void; readonly reject: (err: unknown) => void }>;
}

interface IStatBatchBucket {
	readonly key: string;
	readonly target: string;
	readonly hostOs: AdeCloudHostOs;
	readonly host?: IAdeCloudHost;
	readonly byPath: Map<string, IStatBatchItem>;
	timer: ReturnType<typeof setTimeout> | undefined;
}

interface IReadDirBatchItem {
	readonly normPath: string;
	readonly dedupeKey: string;
	readonly resolvers: Array<{ readonly resolve: (entries: readonly IAdeRemoteDirEntry[]) => void; readonly reject: (err: unknown) => void }>;
}

interface IReadDirBatchBucket {
	readonly key: string;
	readonly target: string;
	readonly hostOs: AdeCloudHostOs;
	readonly host?: IAdeCloudHost;
	readonly byPath: Map<string, IReadDirBatchItem>;
	timer: ReturnType<typeof setTimeout> | undefined;
}

interface IParsedSshHostRecord {
	readonly alias: string;
	hostName?: string;
	user?: string;
	port?: number;
	identityFile?: string;
	proxyJump?: string;
	hostKeyAlias?: string;
	knownHostsFile?: string;
	strictHostKeyChecking?: 'yes' | 'accept-new' | 'no';
}

export function parseGitWorktreePorcelain(raw: string, hostOs: AdeCloudHostOs = 'linux'): IAdeRemoteGitWorktree[] {
	const results: IAdeRemoteGitWorktree[] = [];
	const blocks = raw.split(/\r?\n\r?\n/);
	for (const block of blocks) {
		const lines = block.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
		if (lines.length === 0) {
			continue;
		}
		let wtPath: string | undefined;
		let head: string | undefined;
		let branch: string | undefined;
		let bare = false;
		let detached = false;
		let locked = false;
		let prunable = false;
		for (const line of lines) {
			if (line.startsWith('worktree ')) {
				wtPath = normalizeRemoteProjectPath(line.slice('worktree '.length).trim(), hostOs);
			} else if (line.startsWith('HEAD ')) {
				head = line.slice('HEAD '.length).trim();
			} else if (line.startsWith('branch ')) {
				const ref = line.slice('branch '.length).trim();
				branch = ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : ref;
			} else if (line === 'bare') {
				bare = true;
			} else if (line === 'detached') {
				detached = true;
			} else if (line === 'locked' || line.startsWith('locked ')) {
				locked = true;
			} else if (line === 'prunable' || line.startsWith('prunable ')) {
				prunable = true;
			}
		}
		if (wtPath) {
			results.push({
				path: wtPath,
				...(head ? { head } : {}),
				...(branch ? { branch } : {}),
				...(bare ? { bare } : {}),
				...(detached ? { detached } : {}),
				...(locked ? { locked } : {}),
				...(prunable ? { prunable } : {}),
			});
		}
	}
	return results;
}

function defaultAexusUserDataPath(homedir: string): string {
	if (isMacintosh) {
		return path.join(homedir, 'Library', 'Application Support', 'Aexus Code');
	}
	if (isWindows) {
		return path.join(process.env.APPDATA || path.join(homedir, 'AppData', 'Roaming'), 'Aexus Code');
	}
	return path.join(process.env.XDG_CONFIG_HOME || path.join(homedir, '.config'), 'Aexus Code');
}

function expandTildePath(rawPath: string, homedir: string): string {
	const trimmed = rawPath.trim().replace(/^"(.*)"$/, '$1').replace(/^'(.*)'$/, '$1');
	if (trimmed === '~') {
		return homedir;
	}
	if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
		return path.join(homedir, trimmed.slice(2));
	}
	return trimmed;
}

function splitSshConfigLine(line: string): { key: string; value: string } | undefined {
	let cleaned = line.trim();
	if (!cleaned || cleaned.startsWith('#')) {
		return undefined;
	}
	// Strip inline unquoted comments
	let inSingle = false;
	let inDouble = false;
	for (let i = 0; i < cleaned.length; i++) {
		const ch = cleaned[i];
		if (ch === '\'' && !inDouble) {
			inSingle = !inSingle;
		} else if (ch === '"' && !inSingle) {
			inDouble = !inDouble;
		} else if (ch === '#' && !inSingle && !inDouble && (i === 0 || /\s/.test(cleaned[i - 1]))) {
			cleaned = cleaned.slice(0, i).trim();
			break;
		}
	}
	if (!cleaned) {
		return undefined;
	}
	const match = /^([A-Za-z][A-Za-z0-9]*)\s*(?:=\s*|\s+)(.+)$/.exec(cleaned);
	if (!match) {
		return undefined;
	}
	return { key: match[1].toLowerCase(), value: match[2].trim() };
}

function tokenizeSshArgs(raw: string): string[] {
	const tokens: string[] = [];
	let current = '';
	let quote: '"' | '\'' | undefined;
	for (let i = 0; i < raw.length; i++) {
		const ch = raw[i];
		if (quote) {
			if (ch === quote) {
				quote = undefined;
			} else {
				current += ch;
			}
		} else if (ch === '"' || ch === '\'') {
			quote = ch;
		} else if (/\s/.test(ch)) {
			if (current) {
				tokens.push(current);
				current = '';
			}
		} else {
			current += ch;
		}
	}
	if (current) {
		tokens.push(current);
	}
	return tokens;
}

function globToRegExp(pattern: string): RegExp {
	const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
	return new RegExp(`^${escaped}$`);
}

async function expandIncludeGlob(rawPattern: string, sshDir: string, homedir: string): Promise<string[]> {
	const expanded = expandTildePath(rawPattern, homedir);
	const resolved = path.isAbsolute(expanded) ? expanded : path.join(sshDir, expanded);
	if (!resolved.includes('*') && !resolved.includes('?')) {
		try {
			const st = await fs.stat(resolved);
			return st.isFile() ? [resolved] : [];
		} catch {
			return [];
		}
	}
	const dir = path.dirname(resolved);
	const basePattern = path.basename(resolved);
	const rx = globToRegExp(basePattern);
	try {
		const entries = await fs.readdir(dir, { withFileTypes: true });
		return entries
			.filter(e => e.isFile() && rx.test(e.name))
			.map(e => path.join(dir, e.name))
			.sort();
	} catch {
		return [];
	}
}

export async function parseOpenSshConfigFiles(
	entryConfigPath: string,
	homedir = os.homedir(),
): Promise<Map<string, IParsedSshHostRecord>> {
	const hosts = new Map<string, IParsedSshHostRecord>();
	const globalDefaults: Partial<IParsedSshHostRecord> = {};
	const visited = new Set<string>();
	const sshDir = path.dirname(entryConfigPath);

	const parseFile = async (filePath: string): Promise<void> => {
		const canonical = path.resolve(filePath);
		if (visited.has(canonical)) {
			return;
		}
		visited.add(canonical);

		let raw: string;
		try {
			raw = await fs.readFile(canonical, 'utf8');
		} catch {
			return;
		}

		let activeTargets: IParsedSshHostRecord[] = [];
		let inWildcardStar = false;

		for (const rawLine of raw.split(/\r?\n/)) {
			const kv = splitSshConfigLine(rawLine);
			if (!kv) {
				continue;
			}

			if (kv.key === 'include') {
				for (const pat of tokenizeSshArgs(kv.value)) {
					const includedFiles = await expandIncludeGlob(pat, sshDir, homedir);
					for (const inc of includedFiles) {
						await parseFile(inc);
					}
				}
				continue;
			}

			if (kv.key === 'match') {
				activeTargets = [];
				inWildcardStar = false;
				continue;
			}

			if (kv.key === 'host') {
				const patterns = tokenizeSshArgs(kv.value);
				activeTargets = [];
				inWildcardStar = patterns.length === 1 && patterns[0] === '*';
				for (const pat of patterns) {
					if (!pat || pat.startsWith('!') || pat.includes('*') || pat.includes('?')) {
						continue;
					}
					let rec = hosts.get(pat);
					if (!rec) {
						rec = { alias: pat };
						hosts.set(pat, rec);
					}
					activeTargets.push(rec);
				}
				continue;
			}

			const val = tokenizeSshArgs(kv.value)[0] ?? kv.value;
			const applyOption = (target: Partial<IParsedSshHostRecord>) => {
				// OpenSSH first-seen wins!
				switch (kv.key) {
					case 'hostname':
						if (target.hostName === undefined) {
							target.hostName = val;
						}
						break;
					case 'user':
						if (target.user === undefined) {
							target.user = val;
						}
						break;
					case 'port': {
						const p = Number(val);
						if (target.port === undefined && Number.isInteger(p) && p > 0 && p <= 65535) {
							target.port = p;
						}
						break;
					}
					case 'identityfile':
						if (target.identityFile === undefined) {
							target.identityFile = expandTildePath(val, homedir);
						}
						break;
					case 'proxyjump':
						if (target.proxyJump === undefined && val.toLowerCase() !== 'none') {
							target.proxyJump = val;
						}
						break;
					case 'hostkeyalias':
						if (target.hostKeyAlias === undefined && val.toLowerCase() !== 'none') {
							target.hostKeyAlias = val;
						}
						break;
					case 'userknownhostsfile':
						if (target.knownHostsFile === undefined) {
							target.knownHostsFile = expandTildePath(val, homedir);
						}
						break;
					case 'stricthostkeychecking': {
						const norm = val.toLowerCase();
						if (target.strictHostKeyChecking === undefined && (norm === 'yes' || norm === 'no' || norm === 'accept-new')) {
							target.strictHostKeyChecking = norm;
						}
						break;
					}
				}
			};

			if (inWildcardStar) {
				applyOption(globalDefaults);
			}
			for (const target of activeTargets) {
				applyOption(target);
			}
		}
	};

	await parseFile(entryConfigPath);

	// Deduplicate redundant IP aliases when an identical named alias already points to that IP (keep named aliases crisp, but still preserve standalone IP hosts)
	for (const rec of hosts.values()) {
		if (!rec.hostName) {
			rec.hostName = rec.alias;
		}
		if (rec.user === undefined && globalDefaults.user) {
			rec.user = globalDefaults.user;
		}
		if (rec.port === undefined) {
			rec.port = globalDefaults.port ?? 22;
		}
		if (rec.identityFile === undefined && globalDefaults.identityFile) {
			rec.identityFile = globalDefaults.identityFile;
		}
	}

	return hosts;
}

function decodeVsCodeSshAuthority(rawAuthority: string): { aliasOrHost: string; user?: string; port?: number } | undefined {
	let body = rawAuthority.trim();
	try {
		body = decodeURIComponent(body);
	} catch {
		// keep raw
	}
	if (body.startsWith('ssh-remote+')) {
		body = body.slice('ssh-remote+'.length);
	}
	if (!body) {
		return undefined;
	}
	// VS Code sometimes hex-encodes JSON objects or user@host strings in authority
	if (/^[0-9a-f]{16,}$/i.test(body) && body.length % 2 === 0) {
		try {
			const decoded = Buffer.from(body, 'hex').toString('utf8');
			if (decoded.startsWith('{')) {
				const parsed = JSON.parse(decoded) as { hostName?: string; user?: string; port?: number };
				if (typeof parsed.hostName === 'string' && parsed.hostName.trim()) {
					return {
						aliasOrHost: parsed.hostName.trim(),
						user: typeof parsed.user === 'string' && parsed.user.trim() ? parsed.user.trim() : undefined,
						port: typeof parsed.port === 'number' ? parsed.port : undefined,
					};
				}
			} else if (/^[\x21-\x7e]+$/.test(decoded)) {
				body = decoded;
			}
		} catch {
			// not hex JSON
		}
	}
	let user: string | undefined;
	let port: number | undefined;
	const atIdx = body.lastIndexOf('@');
	if (atIdx > 0) {
		user = body.slice(0, atIdx);
		body = body.slice(atIdx + 1);
	}
	if (body.startsWith('[')) {
		const closeBracket = body.indexOf(']');
		if (closeBracket > 0) {
			const rest = body.slice(closeBracket + 1);
			if (rest.startsWith(':') && /^\d+$/.test(rest.slice(1))) {
				port = Number(rest.slice(1));
			}
			body = body.slice(1, closeBracket);
		}
	} else if (body.indexOf(':') === body.lastIndexOf(':')) {
		const colonIdx = body.lastIndexOf(':');
		if (colonIdx > 0 && /^\d+$/.test(body.slice(colonIdx + 1))) {
			port = Number(body.slice(colonIdx + 1));
			body = body.slice(0, colonIdx);
		}
	}
	return body ? { aliasOrHost: body, user, port } : undefined;
}

function parseJsoncSafe(raw: string): unknown {
	const errors: ParseError[] = [];
	const parsed = parse(raw, errors, ParseOptions.DEFAULT);
	return errors.length === 0 ? parsed : undefined;
}

function posixQuote(value: string): string {
	return `'${value.replace(/'/g, `'\\''`)}'`;
}

function encodePowerShellScript(script: string): string {
	const withUtf8 = `$__utf8=[System.Text.UTF8Encoding]::new($false); $OutputEncoding=$__utf8; [Console]::OutputEncoding=$__utf8; [Console]::InputEncoding=$__utf8; ${script}`;
	return Buffer.from(withUtf8, 'utf16le').toString('base64');
}

async function resolveDefaultSshExecutable(): Promise<string> {
	if (!isWindows) {
		return 'ssh';
	}
	const sysRoot = process.env['SystemRoot'] || 'C:\\Windows';
	const progFiles = process.env['ProgramFiles'] || 'C:\\Program Files';
	const progFiles86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
	const candidates = [
		path.win32.join(sysRoot, 'System32', 'OpenSSH', 'ssh.exe'),
		path.win32.join(sysRoot, 'Sysnative', 'OpenSSH', 'ssh.exe'),
		path.win32.join(progFiles, 'OpenSSH', 'ssh.exe'),
		path.win32.join(progFiles, 'Git', 'usr', 'bin', 'ssh.exe'),
		path.win32.join(progFiles86, 'Git', 'usr', 'bin', 'ssh.exe'),
	];
	for (const candidate of candidates) {
		try {
			await fs.access(candidate);
			return candidate;
		} catch { /* ignore */ }
	}
	return 'ssh';
}

export class AdeCloudHostNodeService extends Disposable implements IAdeCloudHostBackendService {
	declare readonly _serviceBrand: undefined;

	private readonly _onDidChangeHosts = this._register(new Emitter<void>());
	readonly onDidChangeHosts = this._onDidChangeHosts.event;

	private readonly homedir: string;
	private readonly userDataPath: string;
	private readonly vsCodeUserDataDir: string;
	private readonly defaultSshConfigPath: string;
	private readonly syncUserSshDir: boolean;
	private readonly autoImportOnFirstLoad: boolean;
	private sshExecutable: string;
	private readonly hasExplicitSshExecutable: boolean;
	private readonly logService?: ILogService;
	private readonly maxConcurrentSshPerHost: number;
	private readonly fsMicroBatchWindowMs: number;
	private readonly fsMicroBatchMaxSize: number;

	private readonly storageFilePath: string;
	private managedSshConfPath: string;
	private effectiveSshConfPath: string;

	private hosts: IAdeCloudHost[] = [];
	private initPromise: Promise<void> | undefined;
	private writeQueue: Promise<void> = Promise.resolve();

	private static readonly MAX_CONCURRENT_SSH_GLOBAL = 6;
	private static readonly SSH_CIRCUIT_BACKOFF_STEPS_MS = [5_000, 15_000, 30_000, 60_000] as const;

	private readonly hostSshPools = new Map<string, IHostSshPool>();
	private activeGlobalSsh = 0;
	private readonly globalSshWaiters: Array<{ readonly resolve: () => void; readonly reject: (err: Error) => void }> = [];
	private sshCircuitOpenUntil = 0;
	private sshCircuitBackoffIndex = 0;
	private readonly statBatchBuckets = new Map<string, IStatBatchBucket>();
	private readonly readDirBatchBuckets = new Map<string, IReadDirBatchBucket>();
	private readonly inFlightStatByKey = new Map<string, Promise<IAdeRemoteFileStat>>();
	private readonly inFlightReadDirByKey = new Map<string, Promise<readonly IAdeRemoteDirEntry[]>>();
	private readonly activeSshOps = new Set<() => void>();
	private isServiceDisposed = false;

	constructor(options: IAdeCloudHostNodeServiceOptions = {}) {
		super();
		this.homedir = options.homedir ?? os.homedir();
		this.userDataPath = options.userDataPath ?? defaultAexusUserDataPath(this.homedir);
		this.vsCodeUserDataDir = options.vsCodeUserDataDir ?? resolveDefaultVsCodePaths(this.homedir).userDataDir;
		this.defaultSshConfigPath = options.sshConfigPath ?? path.join(this.homedir, '.ssh', 'config');
		this.syncUserSshDir = options.syncUserSshDir ?? false;
		this.autoImportOnFirstLoad = options.autoImportOnFirstLoad ?? true;
		this.hasExplicitSshExecutable = Boolean(options.sshExecutable);
		this.sshExecutable = options.sshExecutable ?? 'ssh';
		this.logService = options.logService;
		this.maxConcurrentSshPerHost = Math.max(1, Math.min(16, Math.floor(options.maxConcurrentSshPerHost ?? 3)));
		this.fsMicroBatchWindowMs = Math.max(0, Math.min(100, Math.floor(options.fsMicroBatchWindowMs ?? 12)));
		this.fsMicroBatchMaxSize = Math.max(1, Math.min(64, Math.floor(options.fsMicroBatchMaxSize ?? 32)));

		this.storageFilePath = path.join(this.userDataPath, 'cloud-hosts.json');
		const sshConfigDir = this.resolveInitialSshConfigDir();
		this.managedSshConfPath = path.join(sshConfigDir, 'aexus-managed-hosts.conf');
		this.effectiveSshConfPath = path.join(sshConfigDir, 'effective_ssh_config');
	}

	override dispose(): void {
		this.isServiceDisposed = true;
		for (const bucket of this.statBatchBuckets.values()) {
			if (bucket.timer !== undefined) {
				clearTimeout(bucket.timer);
				bucket.timer = undefined;
			}
			for (const item of bucket.byPath.values()) {
				for (const r of item.resolvers) {
					r.reject(new Error('AdeCloudHostNodeService disposed'));
				}
			}
		}
		this.statBatchBuckets.clear();
		for (const bucket of this.readDirBatchBuckets.values()) {
			if (bucket.timer !== undefined) {
				clearTimeout(bucket.timer);
				bucket.timer = undefined;
			}
			for (const item of bucket.byPath.values()) {
				for (const r of item.resolvers) {
					r.reject(new Error('AdeCloudHostNodeService disposed'));
				}
			}
		}
		this.readDirBatchBuckets.clear();
		this.inFlightStatByKey.clear();
		this.inFlightReadDirByKey.clear();
		for (const pool of this.hostSshPools.values()) {
			const pending = pool.waiters.splice(0, pool.waiters.length);
			for (const waiter of pending) {
				waiter.reject(new Error('AdeCloudHostNodeService disposed'));
			}
		}
		const pendingGlobal = this.globalSshWaiters.splice(0, this.globalSshWaiters.length);
		for (const waiter of pendingGlobal) {
			waiter.reject(new Error('AdeCloudHostNodeService disposed'));
		}
		const forwardsToCancel = [...this.activePortForwards.values()];
		this.activePortForwards.clear();
		for (const cancelOp of [...this.activeSshOps]) {
			try { cancelOp(); } catch { /* ignore */ }
		}
		this.activeSshOps.clear();
		if (forwardsToCancel.length > 0) {
			const muxDir = this.cachedMuxDir;
			if (muxDir) {
				for (const fwd of forwardsToCancel) {
					void this.runSshControlCommand(fwd.target, muxDir, 'cancel', fwd.localPort, fwd.remotePort, fwd.host).catch(() => undefined);
				}
			}
		}
		super.dispose();
	}

	getHostSshPoolStats(authority: string): IAdeCloudHostSshPoolStats {
		const key = authority.trim().toLowerCase();
		const pool = this.hostSshPools.get(key);
		return {
			active: pool?.active ?? 0,
			queued: pool?.waiters.length ?? 0,
			peakActive: pool?.peakActive ?? 0,
			totalExecuted: pool?.totalExecuted ?? 0,
			maxConcurrent: this.maxConcurrentSshPerHost,
		};
	}

	private acquireGlobalSshSlot(): Promise<() => void> {
		if (this.isServiceDisposed) {
			return Promise.reject(new Error('AdeCloudHostNodeService disposed'));
		}
		const makeRelease = (): (() => void) => {
			let released = false;
			return () => {
				if (released) {
					return;
				}
				released = true;
				const next = this.globalSshWaiters.shift();
				if (next) {
					if (this.isServiceDisposed) {
						this.activeGlobalSsh = Math.max(0, this.activeGlobalSsh - 1);
						next.reject(new Error('AdeCloudHostNodeService disposed'));
					} else {
						next.resolve();
					}
				} else {
					this.activeGlobalSsh = Math.max(0, this.activeGlobalSsh - 1);
				}
			};
		};
		if (this.activeGlobalSsh < AdeCloudHostNodeService.MAX_CONCURRENT_SSH_GLOBAL) {
			this.activeGlobalSsh += 1;
			return Promise.resolve(makeRelease());
		}
		return new Promise<() => void>((resolve, reject) => {
			this.globalSshWaiters.push({
				resolve: () => resolve(makeRelease()),
				reject,
			});
		});
	}

	private isForkResourceError(err: unknown): boolean {
		if (!err || typeof err !== 'object') {
			return false;
		}
		const code = (err as NodeJS.ErrnoException).code;
		if (code === 'EAGAIN' || code === 'ENOMEM') {
			return true;
		}
		const msg = err instanceof Error ? err.message : String(err);
		return /\b(?:EAGAIN|ENOMEM)\b|cannot allocate memory|resource temporarily unavailable/i.test(msg);
	}

	private tripSshCircuitBreaker(err: unknown): void {
		const steps = AdeCloudHostNodeService.SSH_CIRCUIT_BACKOFF_STEPS_MS;
		const delay = steps[Math.min(this.sshCircuitBackoffIndex, steps.length - 1)];
		this.sshCircuitBackoffIndex = Math.min(this.sshCircuitBackoffIndex + 1, steps.length - 1);
		this.sshCircuitOpenUntil = Date.now() + delay;
		this.logService?.warn(`[AdeCloudHostNodeService] SSH spawn resource limit (${err instanceof Error ? err.message : String(err)}); pausing SSH spawns for ${delay}ms`);
	}

	private resetSshCircuitBreaker(): void {
		this.sshCircuitBackoffIndex = 0;
		this.sshCircuitOpenUntil = 0;
	}

	private acquireHostSshSlot(target: string): Promise<() => void> {
		if (this.isServiceDisposed) {
			return Promise.reject(new Error('AdeCloudHostNodeService disposed'));
		}
		const key = target.trim().toLowerCase();
		let pool = this.hostSshPools.get(key);
		if (!pool) {
			pool = { active: 0, peakActive: 0, totalExecuted: 0, waiters: [] };
			this.hostSshPools.set(key, pool);
		}
		const makeRelease = (p: IHostSshPool): (() => void) => {
			let released = false;
			return () => {
				if (released) {
					return;
				}
				released = true;
				const next = p.waiters.shift();
				if (next) {
					if (this.isServiceDisposed) {
						p.active = Math.max(0, p.active - 1);
						next.reject(new Error('AdeCloudHostNodeService disposed'));
					} else {
						p.totalExecuted += 1;
						next.resolve();
					}
				} else {
					p.active = Math.max(0, p.active - 1);
				}
			};
		};
		if (pool.active < this.maxConcurrentSshPerHost) {
			pool.active += 1;
			pool.totalExecuted += 1;
			if (pool.active > pool.peakActive) {
				pool.peakActive = pool.active;
			}
			return Promise.resolve(makeRelease(pool));
		}
		const targetPool = pool;
		return new Promise<() => void>((resolve, reject) => {
			targetPool.waiters.push({
				resolve: () => {
					if (targetPool.active > targetPool.peakActive) {
						targetPool.peakActive = targetPool.active;
					}
					resolve(makeRelease(targetPool));
				},
				reject,
			});
		});
	}

	private flushPendingFsBatchesForHost(target: string): void {
		const prefix = `${target.trim().toLowerCase()}\0`;
		for (const key of [...this.statBatchBuckets.keys()]) {
			if (key.startsWith(prefix)) {
				this.flushStatBatch(key);
			}
		}
		for (const key of [...this.readDirBatchBuckets.keys()]) {
			if (key.startsWith(prefix)) {
				this.flushReadDirBatch(key);
			}
		}
		for (const key of [...this.inFlightStatByKey.keys()]) {
			if (key.startsWith(prefix)) {
				this.inFlightStatByKey.delete(key);
			}
		}
		for (const key of [...this.inFlightReadDirByKey.keys()]) {
			if (key.startsWith(prefix)) {
				this.inFlightReadDirByKey.delete(key);
			}
		}
	}

	private resolveInitialSshConfigDir(): string {
		const candidate = path.join(this.userDataPath, 'ssh');
		// OpenSSH ProxyJump internally invokes `ssh -F <config> -W ...` via shell without quoting whitespace.
		// Keep a space-free directory so ProxyJump hosts never fail with "Can't open user config file .../Application".
		if (!/\s/.test(candidate)) {
			return candidate;
		}
		const homeCandidate = path.join(this.homedir, '.aexus-code', 'ssh');
		if (!/\s/.test(homeCandidate)) {
			return homeCandidate;
		}
		return candidate;
	}

	private async resolveSafeSshConfigDir(): Promise<string> {
		const initial = this.resolveInitialSshConfigDir();
		if (!/\s/.test(initial)) {
			return initial;
		}
		if (process.platform !== 'win32') {
			const myUid = typeof process.getuid === 'function' ? process.getuid() : undefined;
			const uidTag = myUid !== undefined ? String(myUid) : 'u';
			const tmpCandidate = path.join('/tmp', `aexus-ssh-${uidTag}`);
			try {
				await fs.mkdir(tmpCandidate, { recursive: true, mode: 0o700 });
				const st = await fs.lstat(tmpCandidate);
				if (st.isDirectory() && !st.isSymbolicLink() && (myUid === undefined || st.uid === myUid)) {
					try { await fs.chmod(tmpCandidate, 0o700); } catch { /* ignore */ }
					return tmpCandidate;
				}
			} catch {
				// Fall through to private mkdtemp
			}
			try {
				return await fs.mkdtemp(path.join('/tmp', `aexus-ssh-${uidTag}-`));
			} catch {
				return initial;
			}
		}
		return initial;
	}

	private ensureInitialized(): Promise<void> {
		if (!this.initPromise) {
			this.initPromise = this.doInitialize().catch(err => {
				this.initPromise = undefined;
				throw err;
			});
		}
		return this.initPromise;
	}

	private async doInitialize(): Promise<void> {
		if (!this.hasExplicitSshExecutable && isWindows) {
			this.sshExecutable = await resolveDefaultSshExecutable();
		}
		const sshConfigDir = await this.resolveSafeSshConfigDir();
		this.managedSshConfPath = path.join(sshConfigDir, 'aexus-managed-hosts.conf');
		this.effectiveSshConfPath = path.join(sshConfigDir, 'effective_ssh_config');
		let loadedExisting = false;
		try {
			const raw = await fs.readFile(this.storageFilePath, 'utf8');
			const parsed = JSON.parse(raw);
			if (Array.isArray(parsed)) {
				this.hosts = parsed.filter((h): h is IAdeCloudHost => Boolean(h && typeof h === 'object' && typeof h.alias === 'string' && typeof h.hostName === 'string'));
				loadedExisting = true;
			}
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
				this.logService?.warn(`[AdeCloudHosts] Failed to read ${this.storageFilePath}: ${err}`);
				await fs.copyFile(this.storageFilePath, `${this.storageFilePath}.corrupt-${Date.now()}`).catch(() => undefined);
			}
		}

		if (this.autoImportOnFirstLoad) {
			try {
				await this.doImportFromVsCodeAndSshConfig(!loadedExisting);
			} catch (err) {
				this.logService?.warn(`[AdeCloudHosts] Startup VS Code / SSH host import warning: ${err}`);
			}
		}
		try {
			await this.syncSshConfigFiles();
		} catch (err) {
			this.logService?.warn(`[AdeCloudHosts] Failed to sync SSH config files on startup: ${err}`);
		}
	}

	private enqueuePersist(syncSshConfig = true): Promise<void> {
		const next = this.writeQueue.then(async () => {
			await fs.mkdir(path.dirname(this.storageFilePath), { recursive: true });
			const tmp = `${this.storageFilePath}.${process.pid}.${Date.now()}.${crypto.randomBytes(6).toString('hex')}.tmp`;
			await fs.writeFile(tmp, JSON.stringify(this.hosts, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
			await fs.rename(tmp, this.storageFilePath);
			if (syncSshConfig) {
				await this.syncSshConfigFiles();
			}
		});
		this.writeQueue = next.catch(err => {
			this.logService?.warn(`[AdeCloudHosts] Failed to persist cloud-hosts.json: ${err}`);
		});
		return next;
	}

	private async resolveUserSshConfigPath(): Promise<string> {
		// Check Aexus & VS Code settings for custom `remote.SSH.configFile`
		for (const baseDir of [this.userDataPath, this.vsCodeUserDataDir]) {
			try {
				const raw = await fs.readFile(path.join(baseDir, 'User', 'settings.json'), 'utf8');
				const parsed = parseJsoncSafe(raw);
				if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
					const cfg = (parsed as Record<string, unknown>)['remote.SSH.configFile'];
					if (typeof cfg === 'string' && cfg.trim()) {
						return expandTildePath(cfg, this.homedir);
					}
				}
			} catch {
				// ignore
			}
		}
		return this.defaultSshConfigPath;
	}

	private sanitizeSshDirectiveValue(raw: string): string {
		return raw.replace(/[\r\n\0"]+/g, '').trim();
	}

	private formatManagedHostBlock(host: IAdeCloudHost): string {
		const safeAlias = sanitizeSshAlias(this.sanitizeSshDirectiveValue(host.alias));
		const lowerAlias = safeAlias.toLowerCase();
		// URI.toString() lowercases aexus-ssh:// authorities per RFC 3986, while OpenSSH `Host` matching is
		// case-sensitive. Emit both the canonical alias and its lowercase form so mixed-case aliases always match.
		const hostPattern = lowerAlias !== safeAlias ? `${safeAlias} ${lowerAlias}` : safeAlias;
		const safeHostName = this.sanitizeSshDirectiveValue(host.hostName);
		const lines: string[] = [`Host ${hostPattern}`];
		lines.push(`    HostName ${safeHostName.includes(' ') ? `"${safeHostName}"` : safeHostName}`);
		if (host.user) {
			const safeUser = this.sanitizeSshDirectiveValue(host.user);
			if (safeUser) {
				lines.push(`    User ${safeUser.includes(' ') ? `"${safeUser}"` : safeUser}`);
			}
		}
		if (host.port && host.port !== 22) {
			lines.push(`    Port ${host.port}`);
		} else {
			lines.push('    Port 22');
		}
		if (host.identityFile) {
			const safeIdentity = this.sanitizeSshDirectiveValue(host.identityFile);
			if (safeIdentity) {
				lines.push(`    IdentityFile "${safeIdentity}"`);
				lines.push('    IdentitiesOnly yes');
			}
		}
		if (host.proxyJump) {
			const safeJump = this.sanitizeSshDirectiveValue(host.proxyJump);
			if (safeJump) {
				lines.push(`    ProxyJump ${safeJump.includes(' ') ? `"${safeJump}"` : safeJump}`);
			}
		}
		if (host.hostKeyAlias) {
			const safeKeyAlias = this.sanitizeSshDirectiveValue(host.hostKeyAlias);
			if (safeKeyAlias) {
				lines.push(`    HostKeyAlias ${safeKeyAlias.includes(' ') ? `"${safeKeyAlias}"` : safeKeyAlias}`);
			}
		}
		if (host.knownHostsFile) {
			const safeKh = this.sanitizeSshDirectiveValue(host.knownHostsFile);
			if (safeKh) {
				lines.push(`    UserKnownHostsFile "${safeKh}"`);
			}
		}
		if (host.strictHostKeyChecking === 'yes' || host.strictHostKeyChecking === 'accept-new' || host.strictHostKeyChecking === 'no') {
			lines.push(`    StrictHostKeyChecking ${host.strictHostKeyChecking}`);
		}
		lines.push('    ServerAliveInterval 15');
		lines.push('    ServerAliveCountMax 3');
		return lines.join('\n');
	}

	private async syncSshConfigFiles(): Promise<void> {
		await fs.mkdir(path.dirname(this.managedSshConfPath), { recursive: true, mode: 0o700 });
		const header = '# Managed by Aexus Code Cloud Hosts. Private keys and credentials are never stored in this file.\n\n';
		const blocks = this.hosts.map(h => this.formatManagedHostBlock(h)).join('\n\n');
		const managedContent = blocks ? `${header}${blocks}\n` : header;

		const tmpManaged = `${this.managedSshConfPath}.${process.pid}.${Date.now()}.${crypto.randomBytes(6).toString('hex')}.tmp`;
		await fs.writeFile(tmpManaged, managedContent, { encoding: 'utf8', mode: 0o600 });
		await fs.rename(tmpManaged, this.managedSshConfPath);

		const userSshCfg = await this.resolveUserSshConfigPath();
		const effectiveLines = [
			'# Effective SSH config generated by Aexus Code (Aexus managed hosts take precedence, then user ~/.ssh/config).',
			`Include "${this.managedSshConfPath}"`,
		];
		try {
			await fs.access(userSshCfg);
			effectiveLines.push(`Include "${userSshCfg}"`);
		} catch {
			// User ~/.ssh/config does not exist yet
		}
		// Fallback only when neither managed host config nor user ~/.ssh/config specifies StrictHostKeyChecking.
		// Because OpenSSH uses first-match-wins, any StrictHostKeyChecking or ControlMaster settings in user ~/.ssh/config take precedence.
		effectiveLines.push('', 'Host *', '    StrictHostKeyChecking accept-new');
		if (process.platform !== 'win32') {
			const muxDir = await this.resolveMuxDir();
			if (muxDir) {
				effectiveLines.push(
					'    ControlMaster auto',
					`    ControlPath ${muxDir}/%C`,
					'    ControlPersist 1800s',
				);
			}
		}
		const tmpEffective = `${this.effectiveSshConfPath}.${process.pid}.${Date.now()}.${crypto.randomBytes(6).toString('hex')}.tmp`;
		await fs.writeFile(tmpEffective, effectiveLines.join('\n') + '\n', { encoding: 'utf8', mode: 0o600 });
		await fs.rename(tmpEffective, this.effectiveSshConfPath);

		if (this.syncUserSshDir) {
			try {
				const sshDir = path.join(this.homedir, '.ssh');
				await fs.mkdir(sshDir, { recursive: true, mode: 0o700 });
				const userAexusConf = path.join(sshDir, 'aexus-code-hosts.conf');
				const userCreatedOrEdited = this.hosts.filter(h => h.source === 'user' || h.source === 'aexus-legacy');
				if (userCreatedOrEdited.length > 0) {
					const userBlocks = userCreatedOrEdited.map(h => this.formatManagedHostBlock(h)).join('\n\n');
					const tmpUser = `${userAexusConf}.${process.pid}.${Date.now()}.${crypto.randomBytes(6).toString('hex')}.tmp`;
					await fs.writeFile(tmpUser, `${header}${userBlocks}\n`, { encoding: 'utf8', mode: 0o600 });
					await fs.rename(tmpUser, userAexusConf);

					// Ensure ~/.ssh/config includes aexus-code-hosts.conf if ~/.ssh/config exists (preserving symlinks)
					try {
						const stat = await fs.lstat(userSshCfg);
						const targetCfgPath = stat.isSymbolicLink() ? await fs.realpath(userSshCfg) : userSshCfg;
						const existingMainCfg = await fs.readFile(targetCfgPath, 'utf8');
						if (!existingMainCfg.includes('aexus-code-hosts.conf')) {
							const includeLine = `Include "${userAexusConf}"\n\n`;
							const tmpCfg = `${targetCfgPath}.${process.pid}.${Date.now()}.${crypto.randomBytes(6).toString('hex')}.tmp`;
							await fs.writeFile(tmpCfg, includeLine + existingMainCfg, { encoding: 'utf8', mode: 0o600 });
							await fs.rename(tmpCfg, targetCfgPath);
						}
					} catch {
						// Do not create ~/.ssh/config from scratch unless needed
					}
				}
			} catch (err) {
				this.logService?.warn(`[AdeCloudHosts] Could not sync ~/.ssh/aexus-code-hosts.conf: ${err}`);
			}
		}
	}

	async getEffectiveSshConfigPath(): Promise<string> {
		await this.ensureInitialized();
		return this.effectiveSshConfPath;
	}

	async listHosts(): Promise<readonly IAdeCloudHost[]> {
		await this.ensureInitialized();
		return [...this.hosts];
	}

	async getHost(idOrAlias: string): Promise<IAdeCloudHost | undefined> {
		await this.ensureInitialized();
		const needle = idOrAlias.trim();
		return this.hosts.find(h => h.id === needle || h.alias === needle || h.name === needle)
			?? this.hosts.find(h => h.alias.toLowerCase() === needle.toLowerCase() || h.name.toLowerCase() === needle.toLowerCase());
	}

	async upsertHost(input: IAdeCloudHostUpsertInput): Promise<IAdeCloudHost> {
		await this.ensureInitialized();
		const rawName = input.name?.trim() || input.alias?.trim() || input.hostName?.trim();
		if (!rawName) {
			throw new Error('Cloud Host name is required.');
		}
		let hostName = this.sanitizeSshDirectiveValue(input.hostName ?? '');
		let user = input.user ? (this.sanitizeSshDirectiveValue(input.user) || undefined) : undefined;
		let port = input.port && Number.isInteger(input.port) && input.port > 0 && input.port <= 65535 ? input.port : 22;

		// Allow user@host:port shorthand in hostName
		if (hostName.includes('@') && !user) {
			const atIdx = hostName.lastIndexOf('@');
			user = hostName.slice(0, atIdx).trim() || undefined;
			hostName = hostName.slice(atIdx + 1).trim();
		}
		const bracketedIpv6Match = /^\[([^\]]+)\](?::(\d+))?$/.exec(hostName);
		if (bracketedIpv6Match) {
			hostName = bracketedIpv6Match[1].trim();
			if (bracketedIpv6Match[2] && !input.port) {
				const parsedPort = Number(bracketedIpv6Match[2]);
				if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
					throw new Error(`Invalid SSH port: ${bracketedIpv6Match[2]} (must be 1..65535)`);
				}
				port = parsedPort;
			}
		} else {
			const portMatch = /^([^:]+):(\d+)$/.exec(hostName);
			if (portMatch && !input.port) {
				hostName = portMatch[1].trim();
				const parsedPort = Number(portMatch[2]);
				if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
					throw new Error(`Invalid SSH port: ${portMatch[2]} (must be 1..65535)`);
				}
				port = parsedPort;
			}
		}
		if (!hostName) {
			throw new Error('Cloud Host address (HostName or IP) is required.');
		}

		const alias = sanitizeSshAlias(input.alias?.trim() || rawName);
		const existingIdx = this.hosts.findIndex(h =>
			(input.id && h.id === input.id) || h.alias.toLowerCase() === alias.toLowerCase(),
		);
		const now = Date.now();
		const prev = existingIdx >= 0 ? this.hosts[existingIdx] : undefined;
		const osKind: AdeCloudHostOs = input.os ?? prev?.os ?? 'linux';
		const defaultDir = input.defaultDirectory?.trim()
			? normalizeRemoteProjectPath(input.defaultDirectory.trim(), osKind)
			: prev?.defaultDirectory;
		const mergedRecents = Array.from(new Set([
			...(defaultDir ? [defaultDir] : []),
			...(input.recentDirectories ?? []),
			...(prev?.recentDirectories ?? []),
		].map(p => normalizeRemoteProjectPath(p, osKind))));

		const updated: IAdeCloudHost = {
			id: prev?.id ?? input.id ?? crypto.randomUUID(),
			name: rawName,
			alias,
			hostName,
			user,
			port,
			os: osKind,
			identityFile: input.identityFile !== undefined
				? (this.sanitizeSshDirectiveValue(input.identityFile) ? expandTildePath(this.sanitizeSshDirectiveValue(input.identityFile), this.homedir) : undefined)
				: prev?.identityFile,
			proxyJump: input.proxyJump !== undefined ? (this.sanitizeSshDirectiveValue(input.proxyJump) || undefined) : prev?.proxyJump,
			hostKeyAlias: input.hostKeyAlias !== undefined ? (this.sanitizeSshDirectiveValue(input.hostKeyAlias) || undefined) : prev?.hostKeyAlias,
			knownHostsFile: input.knownHostsFile !== undefined
				? (this.sanitizeSshDirectiveValue(input.knownHostsFile) ? expandTildePath(this.sanitizeSshDirectiveValue(input.knownHostsFile), this.homedir) : undefined)
				: prev?.knownHostsFile,
			strictHostKeyChecking: input.strictHostKeyChecking ?? prev?.strictHostKeyChecking,
			defaultDirectory: defaultDir,
			recentDirectories: mergedRecents.slice(0, 25),
			source: 'user',
			notes: input.notes !== undefined ? (input.notes.trim() || undefined) : prev?.notes,
			createdAt: prev?.createdAt ?? now,
			updatedAt: now,
			lastTestStatus: prev?.lastTestStatus,
		};

		if (existingIdx >= 0) {
			this.hosts[existingIdx] = updated;
		} else {
			this.hosts.push(updated);
		}
		await this.enqueuePersist();
		this._onDidChangeHosts.fire();
		return updated;
	}

	async deleteHost(idOrAlias: string): Promise<boolean> {
		await this.ensureInitialized();
		const before = this.hosts.length;
		const needle = idOrAlias.trim().toLowerCase();
		this.hosts = this.hosts.filter(h => h.id.toLowerCase() !== needle && h.alias.toLowerCase() !== needle && h.name.toLowerCase() !== needle);
		if (this.hosts.length === before) {
			return false;
		}
		await this.enqueuePersist();
		this._onDidChangeHosts.fire();
		return true;
	}

	async reorderHosts(orderedIdsOrAliases: readonly string[]): Promise<readonly IAdeCloudHost[]> {
		await this.ensureInitialized();
		if (this.hosts.length <= 1 || !orderedIdsOrAliases.length) {
			return [...this.hosts];
		}
		const remaining = [...this.hosts];
		const next: IAdeCloudHost[] = [];
		const takeMatch = (raw: string): IAdeCloudHost | undefined => {
			const trimmed = raw.trim();
			if (!trimmed) { return undefined; }
			const lower = trimmed.toLowerCase();
			let idx = remaining.findIndex(h => h.id === trimmed);
			if (idx < 0) { idx = remaining.findIndex(h => h.alias === trimmed); }
			if (idx < 0) { idx = remaining.findIndex(h => h.alias.toLowerCase() === lower || h.name.toLowerCase() === lower); }
			if (idx < 0) { return undefined; }
			return remaining.splice(idx, 1)[0];
		};
		for (const ref of orderedIdsOrAliases) {
			const matched = takeMatch(ref);
			if (matched) {
				next.push(matched);
			}
		}
		for (const rest of remaining) {
			next.push(rest);
		}
		const changed = next.some((h, i) => h.id !== this.hosts[i]?.id);
		if (!changed) {
			return [...this.hosts];
		}
		this.hosts = next;
		await this.enqueuePersist(false);
		this._onDidChangeHosts.fire();
		return [...this.hosts];
	}

	async recordRecentDirectory(idOrAlias: string, remotePath: string): Promise<IAdeCloudHost | undefined> {
		await this.ensureInitialized();
		const idx = this.hosts.findIndex(h => h.id === idOrAlias || h.alias === idOrAlias || h.alias.toLowerCase() === idOrAlias.toLowerCase());
		if (idx < 0) {
			return undefined;
		}
		const cur = this.hosts[idx];
		const norm = normalizeRemoteProjectPath(remotePath, cur.os);
		const nextRecents = [norm, ...cur.recentDirectories.filter(p => p !== norm)].slice(0, 25);
		const updated: IAdeCloudHost = {
			...cur,
			defaultDirectory: cur.defaultDirectory ?? norm,
			recentDirectories: nextRecents,
			updatedAt: Date.now(),
		};
		this.hosts[idx] = updated;
		await this.enqueuePersist();
		this._onDidChangeHosts.fire();
		return updated;
	}

	async importFromVsCodeAndSshConfig(): Promise<IAdeCloudHostImportResult> {
		await this.ensureInitialized();
		const res = await this.doImportFromVsCodeAndSshConfig(true);
		await this.enqueuePersist();
		this._onDidChangeHosts.fire();
		return res;
	}

	private async doImportFromVsCodeAndSshConfig(persistIfChanged: boolean): Promise<IAdeCloudHostImportResult> {
		const userSshCfg = await this.resolveUserSshConfigPath();
		const sshHosts = await parseOpenSshConfigFiles(userSshCfg, this.homedir);

		// 1. Read VS Code & Aexus `remote.SSH.remotePlatform`
		const platformByHost = new Map<string, AdeCloudHostOs>();
		for (const baseDir of [this.vsCodeUserDataDir, this.userDataPath]) {
			try {
				const raw = await fs.readFile(path.join(baseDir, 'User', 'settings.json'), 'utf8');
				const parsed = parseJsoncSafe(raw);
				if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
					const platforms = (parsed as Record<string, unknown>)['remote.SSH.remotePlatform'];
					if (platforms && typeof platforms === 'object' && !Array.isArray(platforms)) {
						for (const [k, v] of Object.entries(platforms as Record<string, unknown>)) {
							if (v === 'windows' || v === 'macos' || v === 'linux') {
								if (!platformByHost.has(k)) {
									platformByHost.set(k, v);
								}
							}
						}
					}
				}
			} catch {
				// ignore
			}
		}

		// 2. Collect recent remote project folders per authority from VS Code state.vscdb, storage.json, and project-manager
		const recentFoldersByAuthority = new Map<string, string[]>();
		const extraAuthorities = new Map<string, { aliasOrHost: string; user?: string; port?: number }>();
		const addRecentFolder = (rawAuth: string, rawFolderPath: string) => {
			const decoded = decodeVsCodeSshAuthority(rawAuth);
			if (!decoded || !rawFolderPath?.trim()) {
				return;
			}
			extraAuthorities.set(decoded.aliasOrHost, decoded);
			const list = recentFoldersByAuthority.get(decoded.aliasOrHost) ?? [];
			if (!list.includes(rawFolderPath.trim())) {
				list.push(rawFolderPath.trim());
				recentFoldersByAuthority.set(decoded.aliasOrHost, list);
			}
		};

		const harvestRemoteUri = (uriStr: string) => {
			if (typeof uriStr !== 'string' || !uriStr.startsWith('vscode-remote://')) {
				return;
			}
			try {
				const withoutScheme = uriStr.slice('vscode-remote://'.length);
				const slashIdx = withoutScheme.indexOf('/');
				if (slashIdx <= 0) {
					return;
				}
				const authPart = withoutScheme.slice(0, slashIdx);
				const pathPart = decodeURIComponent(withoutScheme.slice(slashIdx));
				if (decodeURIComponent(authPart).startsWith('ssh-remote+')) {
					addRecentFolder(authPart, pathPart);
				}
			} catch {
				// ignore malformed URI
			}
		};

		// 2a. VS Code storage.json
		try {
			const storageRaw = await fs.readFile(path.join(this.vsCodeUserDataDir, 'User', 'globalStorage', 'storage.json'), 'utf8');
			const storageObj = JSON.parse(storageRaw) as Record<string, unknown>;
			const profWorkspaces = (storageObj.profileAssociations as Record<string, unknown> | undefined)?.workspaces;
			if (profWorkspaces && typeof profWorkspaces === 'object') {
				for (const uriKey of Object.keys(profWorkspaces)) {
					harvestRemoteUri(uriKey);
				}
			}
			const backupFolders = (storageObj.backupWorkspaces as Record<string, unknown> | undefined)?.folders;
			if (Array.isArray(backupFolders)) {
				for (const entry of backupFolders) {
					if (entry && typeof entry === 'object' && typeof (entry as { folderUri?: unknown }).folderUri === 'string') {
						harvestRemoteUri((entry as { folderUri: string }).folderUri);
					}
				}
			}
		} catch {
			// ignore
		}

		// 2b. VS Code Project Manager `projects.json`
		try {
			const pmRaw = await fs.readFile(path.join(this.vsCodeUserDataDir, 'User', 'globalStorage', 'alefragnani.project-manager', 'projects.json'), 'utf8');
			const pmArr = parseJsoncSafe(pmRaw);
			if (Array.isArray(pmArr)) {
				for (const item of pmArr) {
					if (item && typeof item === 'object' && typeof (item as { rootPath?: unknown }).rootPath === 'string') {
						harvestRemoteUri((item as { rootPath: string }).rootPath);
					}
				}
			}
		} catch {
			// ignore
		}

		// 2c. VS Code `state.vscdb` (`ms-vscode-remote.remote-ssh` `folder.history.v1` + `__$__isNewStorageMarker.ssh-remote+*`)
		try {
			const vscdbPath = path.join(this.vsCodeUserDataDir, 'User', 'globalStorage', 'state.vscdb');
			await fs.access(vscdbPath);
			const sqlite3Mod = await import('@vscode/sqlite3');
			const sqlite3 = sqlite3Mod.default ?? sqlite3Mod;
			await new Promise<void>((resolve) => {
				const db: Database = new sqlite3.Database(vscdbPath, sqlite3.OPEN_READONLY, err => {
					if (err) {
						resolve();
						return;
					}
					db.all(
						`SELECT key, value FROM ItemTable WHERE key = 'ms-vscode-remote.remote-ssh' OR key LIKE '__$__isNewStorageMarker.ssh-remote+%'`,
						(qErr, rows: { key: string; value: string }[] | undefined) => {
							if (!qErr && Array.isArray(rows)) {
								for (const row of rows) {
									if (row.key === 'ms-vscode-remote.remote-ssh' && typeof row.value === 'string') {
										try {
											const stateJson = JSON.parse(row.value) as Record<string, unknown>;
											const hist = stateJson['folder.history.v1'];
											if (hist && typeof hist === 'object' && !Array.isArray(hist)) {
												for (const [authKey, folders] of Object.entries(hist as Record<string, unknown>)) {
													if (Array.isArray(folders)) {
														for (const f of folders) {
															if (typeof f === 'string') {
																addRecentFolder(authKey, f);
															} else if (f && typeof f === 'object' && typeof (f as { path?: unknown }).path === 'string') {
																addRecentFolder(authKey, (f as { path: string }).path);
															}
														}
													}
												}
											}
										} catch { /* ignore */ }
									} else if (row.key.startsWith('__$__isNewStorageMarker.')) {
										const decoded = decodeVsCodeSshAuthority(row.key.slice('__$__isNewStorageMarker.'.length));
										if (decoded) {
											extraAuthorities.set(decoded.aliasOrHost, decoded);
										}
									}
								}
							}
							db.close(() => resolve());
						},
					);
				});
			});
		} catch {
			// sqlite unavailable or locked
		}

		// 3. Legacy Aexus `<userDataPath>/hosts.json` & `workspaces.json` (strictly non-secret fields only!)
		const legacyByAlias = new Map<string, {
			id?: string;
			name: string;
			hostName: string;
			user?: string;
			port?: number;
			os?: AdeCloudHostOs;
			defaultDirectory?: string;
			identityFile?: string;
			knownHostsFile?: string;
		}>();
		const legacyById = new Map<string, string>();
		try {
			const legacyHostsRaw = await fs.readFile(path.join(this.userDataPath, 'hosts.json'), 'utf8');
			const legacyArr = JSON.parse(legacyHostsRaw);
			if (Array.isArray(legacyArr)) {
				for (const item of legacyArr) {
					if (!item || typeof item !== 'object') {
						continue;
					}
					const rec = item as Record<string, unknown>;
					const rawName = typeof rec.name === 'string' ? rec.name.trim() : '';
					const rawAlias = typeof rec.alias === 'string' && rec.alias.trim() ? rec.alias.trim() : rawName;
					const rawHost = typeof rec.host === 'string' ? rec.host.trim() : rawAlias;
					if (!rawAlias || !rawHost) {
						continue;
					}
					let user: string | undefined;
					let hostName = rawHost;
					if (rawHost.includes('@')) {
						const idx = rawHost.lastIndexOf('@');
						user = rawHost.slice(0, idx);
						hostName = rawHost.slice(idx + 1);
					}
					const alias = sanitizeSshAlias(rawAlias);
					if (typeof rec.id === 'string') {
						legacyById.set(rec.id, alias);
					}
					legacyByAlias.set(alias, {
						id: typeof rec.id === 'string' ? rec.id : undefined,
						name: rawName || alias,
						hostName,
						user,
						port: typeof rec.port === 'number' ? rec.port : undefined,
						os: rec.os === 'windows' || rec.os === 'macos' || rec.os === 'linux' ? rec.os : undefined,
						defaultDirectory: typeof rec.defaultDirectory === 'string' && rec.defaultDirectory.trim() ? rec.defaultDirectory.trim() : undefined,
						identityFile: typeof rec.identityFile === 'string' && rec.identityFile.trim() ? rec.identityFile.trim() : undefined,
						knownHostsFile: typeof rec.knownHosts === 'string' && rec.knownHosts.trim() ? rec.knownHosts.trim() : undefined,
					});
				}
			}
		} catch {
			// ignore
		}

		try {
			const legacyWsRaw = await fs.readFile(path.join(this.userDataPath, 'workspaces.json'), 'utf8');
			const legacyWs = JSON.parse(legacyWsRaw) as { entries?: Array<{ hostId?: string; directory?: string }> };
			if (Array.isArray(legacyWs?.entries)) {
				for (const entry of legacyWs.entries) {
					const alias = entry?.hostId ? legacyById.get(entry.hostId) : undefined;
					if (alias && typeof entry.directory === 'string' && entry.directory.trim()) {
						addRecentFolder(alias, entry.directory.trim());
					}
				}
			}
		} catch {
			// ignore
		}

		// 4. Merge all discovered hosts into `this.hosts`
		let importedCount = 0;
		let updatedCount = 0;
		let importedRecentFolders = 0;
		const now = Date.now();

		const candidateAliases = new Set<string>([
			...sshHosts.keys(),
			...legacyByAlias.keys(),
		]);
		// Also include hosts from `remote.SSH.remotePlatform` if they look like valid hostnames/IPs or have recent folders
		for (const key of platformByHost.keys()) {
			if (sshHosts.has(key) || legacyByAlias.has(key) || recentFoldersByAuthority.has(key) || /^\d+\.\d+\.\d+\.\d+$/.test(key)) {
				candidateAliases.add(key);
			}
		}

		// Skip duplicate raw IP alias if a named alias in sshHosts already has exact same HostName, User & Port AND the IP itself has no unique recent folders
		const namedAliases = [...candidateAliases].filter(a => !/^\d+\.\d+\.\d+\.\d+$/.test(a));

		for (const rawAlias of candidateAliases) {
			const sshRec = sshHosts.get(rawAlias);
			const legacyRec = legacyByAlias.get(rawAlias);
			const extraAuth = extraAuthorities.get(rawAlias);

			if (/^\d+\.\d+\.\d+\.\d+$/.test(rawAlias) && !recentFoldersByAuthority.has(rawAlias)) {
				const coveredByNamed = namedAliases.some(na => {
					const nSsh = sshHosts.get(na);
					return nSsh && nSsh.hostName === rawAlias && nSsh.user === sshRec?.user && (nSsh.port ?? 22) === (sshRec?.port ?? 22);
				});
				if (coveredByNamed) {
					continue;
				}
			}

			const alias = sanitizeSshAlias(rawAlias);
			const osKind: AdeCloudHostOs = platformByHost.get(rawAlias)
				?? platformByHost.get(alias)
				?? legacyRec?.os
				?? (/windows/i.test(rawAlias) ? 'windows' : 'linux');

			const rawRecents = [
				...(recentFoldersByAuthority.get(rawAlias) ?? []),
				...(sshRec?.hostName && sshRec.hostName !== rawAlias ? (recentFoldersByAuthority.get(sshRec.hostName) ?? []) : []),
				...(legacyRec?.defaultDirectory ? [legacyRec.defaultDirectory] : []),
			];
			const normRecents = Array.from(new Set(rawRecents.map(p => normalizeRemoteProjectPath(p, osKind)))).slice(0, 25);

			const existingIdx = this.hosts.findIndex(h => h.alias.toLowerCase() === alias.toLowerCase());
			if (existingIdx >= 0) {
				const prev = this.hosts[existingIdx];
				const combinedRecents = Array.from(new Set([...prev.recentDirectories, ...normRecents])).slice(0, 25);
				const addedFolders = combinedRecents.length - prev.recentDirectories.length;
				const shouldEnrichNonUser = prev.source !== 'user';
				const nextHost: IAdeCloudHost = {
					...prev,
					hostName: shouldEnrichNonUser ? (sshRec?.hostName ?? legacyRec?.hostName ?? prev.hostName) : prev.hostName,
					user: shouldEnrichNonUser ? (sshRec?.user ?? legacyRec?.user ?? extraAuth?.user ?? prev.user) : (prev.user ?? sshRec?.user),
					port: shouldEnrichNonUser ? (sshRec?.port ?? legacyRec?.port ?? extraAuth?.port ?? prev.port) : prev.port,
					os: prev.source === 'user' ? prev.os : osKind,
					identityFile: prev.identityFile ?? sshRec?.identityFile ?? legacyRec?.identityFile,
					proxyJump: prev.proxyJump ?? sshRec?.proxyJump,
					hostKeyAlias: prev.hostKeyAlias ?? sshRec?.hostKeyAlias,
					knownHostsFile: prev.knownHostsFile ?? sshRec?.knownHostsFile ?? legacyRec?.knownHostsFile,
					strictHostKeyChecking: prev.strictHostKeyChecking ?? sshRec?.strictHostKeyChecking,
					defaultDirectory: prev.defaultDirectory ?? (legacyRec?.defaultDirectory ? normalizeRemoteProjectPath(legacyRec.defaultDirectory, osKind) : normRecents[0]),
					recentDirectories: combinedRecents,
					updatedAt: addedFolders > 0 ? now : prev.updatedAt,
				};
				if (JSON.stringify(nextHost) !== JSON.stringify(prev)) {
					this.hosts[existingIdx] = nextHost;
					updatedCount++;
					importedRecentFolders += Math.max(0, addedFolders);
				}
			} else {
				const source: AdeCloudHostSource = platformByHost.has(rawAlias) || recentFoldersByAuthority.has(rawAlias)
					? 'vscode'
					: (sshRec ? 'ssh-config' : 'aexus-legacy');
				const created: IAdeCloudHost = {
					id: legacyRec?.id ?? crypto.randomUUID(),
					name: legacyRec?.name ?? rawAlias,
					alias,
					hostName: sshRec?.hostName ?? legacyRec?.hostName ?? extraAuth?.aliasOrHost ?? rawAlias,
					user: sshRec?.user ?? legacyRec?.user ?? extraAuth?.user,
					port: sshRec?.port ?? legacyRec?.port ?? extraAuth?.port ?? 22,
					os: osKind,
					identityFile: sshRec?.identityFile ?? legacyRec?.identityFile,
					proxyJump: sshRec?.proxyJump,
					hostKeyAlias: sshRec?.hostKeyAlias,
					knownHostsFile: sshRec?.knownHostsFile ?? legacyRec?.knownHostsFile,
					strictHostKeyChecking: sshRec?.strictHostKeyChecking,
					defaultDirectory: legacyRec?.defaultDirectory
						? normalizeRemoteProjectPath(legacyRec.defaultDirectory, osKind)
						: normRecents[0],
					recentDirectories: normRecents,
					source,
					createdAt: now,
					updatedAt: now,
				};
				this.hosts.push(created);
				importedCount++;
				importedRecentFolders += normRecents.length;
			}
		}

		if (persistIfChanged && (importedCount > 0 || updatedCount > 0)) {
			await this.enqueuePersist();
		}

		return {
			importedCount,
			updatedCount,
			totalHosts: this.hosts.length,
			importedRecentFolders,
			hosts: [...this.hosts],
		};
	}

	// =========================================================================
	// Multiplexed Non-Interactive SSH Transport (BatchMode=yes — ZERO popups!)
	// =========================================================================

	private async resolveHostTarget(authority: string): Promise<{ target: string; os: AdeCloudHostOs; host?: IAdeCloudHost }> {
		await this.ensureInitialized();
		const host = await this.getHost(authority);
		if (host) {
			return { target: host.alias, os: host.os, host };
		}
		return { target: authority, os: 'linux' };
	}

	private async runSshRaw(
		target: string,
		remoteCommand: string,
		options: { stdin?: Buffer; timeoutMs?: number; host?: IAdeCloudHost; maxOutputBytes?: number } = {},
	): Promise<{ code: number; stdout: Buffer; stderr: string }> {
		const remainingCircuitMs = this.sshCircuitOpenUntil - Date.now();
		if (remainingCircuitMs > 0) {
			throw new Error(`SSH temporarily paused due to host process/memory pressure (EAGAIN/ENOMEM circuit breaker open for ${Math.ceil(remainingCircuitMs / 1000)}s)`);
		}
		const releaseGlobal = await this.acquireGlobalSshSlot();
		let releaseHost: (() => void) | undefined;
		try {
			releaseHost = await this.acquireHostSshSlot(target);
			const res = await this.spawnSshRaw(target, remoteCommand, options);
			this.resetSshCircuitBreaker();
			// Transparently recover once from stale OpenSSH ControlMaster mux sockets after sleep/network drop.
			if (
				process.platform !== 'win32'
				&& res.code === 255
				&& /ControlSocket|mux_client|Broken pipe|Connection reset|Connection closed by remote/i.test(res.stderr)
			) {
				await this.clearStaleMuxControlSocket(target, options.host);
				return await this.spawnSshRaw(target, remoteCommand, options);
			}
			return res;
		} catch (err) {
			if (this.isForkResourceError(err)) {
				this.tripSshCircuitBreaker(err);
			}
			throw err;
		} finally {
			releaseHost?.();
			releaseGlobal();
		}
	}

	private cachedMuxDir: string | null | undefined;

	private async resolveMuxDir(): Promise<string | undefined> {
		if (process.platform === 'win32') {
			return undefined;
		}
		if (this.cachedMuxDir !== undefined) {
			return this.cachedMuxDir ?? undefined;
		}
		const myUid = typeof process.getuid === 'function' ? process.getuid() : undefined;
		const uidTag = myUid !== undefined ? String(myUid) : 'u';
		// Use /tmp instead of macOS's long /var/folders/... TMPDIR so ControlPath + %C + temp suffix stays well under the 104-byte sockaddr_un limit.
		const muxDir = `/tmp/aexus-cm-${uidTag}`;
		try {
			await fs.mkdir(muxDir, { recursive: true, mode: 0o700 });
			const st = await fs.lstat(muxDir);
			if (st.isDirectory() && !st.isSymbolicLink() && (myUid === undefined || st.uid === myUid)) {
				await fs.chmod(muxDir, 0o700).catch(() => undefined);
				this.cachedMuxDir = muxDir;
				return muxDir;
			}
		} catch {
			// Proceed without ControlMaster if private mux directory cannot be secured
		}
		this.cachedMuxDir = null;
		return undefined;
	}

	private async clearStaleMuxControlSocket(target: string, host?: IAdeCloudHost): Promise<void> {
		const normalizedTarget = target.trim().toLowerCase();
		const normalizedAlias = host?.alias?.trim().toLowerCase();
		for (const [fwdKey, fwd] of [...this.activePortForwards.entries()]) {
			if (
				fwd.target.trim().toLowerCase() === normalizedTarget
				|| (normalizedAlias && fwd.authority.trim().toLowerCase() === normalizedAlias)
			) {
				this.activePortForwards.delete(fwdKey);
			}
		}
		const muxDir = await this.resolveMuxDir();
		if (!muxDir) {
			return;
		}
		const exitArgs: string[] = [
			'-F', this.effectiveSshConfPath,
			'-o', 'BatchMode=yes',
			'-o', `ControlPath=${muxDir}/%C`,
			'-O', 'exit',
		];
		if (host?.strictHostKeyChecking === 'yes' || host?.strictHostKeyChecking === 'accept-new' || host?.strictHostKeyChecking === 'no') {
			exitArgs.push('-o', `StrictHostKeyChecking=${host.strictHostKeyChecking}`);
		}
		exitArgs.push('--', target);
		await new Promise<void>(resolve => {
			const child = spawn(this.sshExecutable, exitArgs, {
				windowsHide: true,
				stdio: 'ignore',
				env: { ...stripAgentControlEnv(process.env), SSH_ASKPASS_REQUIRE: 'never', DISPLAY: '' },
			});
			const timer = setTimeout(() => {
				try { child.kill('SIGKILL'); } catch { /* ignore */ }
				resolve();
			}, 2_000);
			if (typeof (timer as { unref?: () => void }).unref === 'function') {
				(timer as { unref?: () => void }).unref!();
			}
			child.once('error', () => { clearTimeout(timer); resolve(); });
			child.once('close', () => { clearTimeout(timer); resolve(); });
		});
	}

	private async spawnSshRaw(
		target: string,
		remoteCommand: string,
		options: { stdin?: Buffer; timeoutMs?: number; host?: IAdeCloudHost; maxOutputBytes?: number } = {},
	): Promise<{ code: number; stdout: Buffer; stderr: string }> {
		const timeoutMs = options.timeoutMs ?? 20_000;
		const maxOutputBytes = Math.max(64 * 1024, options.maxOutputBytes ?? 16 * 1024 * 1024);
		const maxStderrChars = 256 * 1024;
		const sshArgs: string[] = [
			'-F', this.effectiveSshConfPath,
			'-T',
			'-o', 'BatchMode=yes',
			'-o', 'ConnectTimeout=8',
		];
		const muxDir = await this.resolveMuxDir();
		if (muxDir) {
			sshArgs.push(
				'-o', 'ControlMaster=auto',
				'-o', `ControlPath=${muxDir}/%C`,
				'-o', 'ControlPersist=120s',
			);
		}
		if (options.host?.strictHostKeyChecking === 'yes' || options.host?.strictHostKeyChecking === 'accept-new' || options.host?.strictHostKeyChecking === 'no') {
			sshArgs.push('-o', `StrictHostKeyChecking=${options.host.strictHostKeyChecking}`);
		}
		sshArgs.push('--', target, remoteCommand);

		return new Promise((resolve, reject) => {
			if (this.isServiceDisposed) {
				reject(new Error('AdeCloudHostNodeService disposed'));
				return;
			}
			const child = spawn(this.sshExecutable, sshArgs, {
				windowsHide: true,
				stdio: ['pipe', 'pipe', 'pipe'],
				env: {
					...stripAgentControlEnv(process.env),
					SSH_ASKPASS_REQUIRE: 'never',
					DISPLAY: '',
				},
			});
			child.stdin.on('error', () => {
				// Prevent unhandled EPIPE if SSH exits before consuming stdin
			});

			const outChunks: Buffer[] = [];
			let totalOutBytes = 0;
			let stderr = '';
			let settled = false;

			const cleanupOp = () => {
				this.activeSshOps.delete(cancelOnDispose);
				clearTimeout(timer);
			};

			const cancelOnDispose = () => {
				if (!settled) {
					settled = true;
					cleanupOp();
					try { child.kill('SIGKILL'); } catch { /* ignore */ }
					reject(new Error('AdeCloudHostNodeService disposed'));
				}
			};

			const timer = setTimeout(() => {
				if (!settled) {
					settled = true;
					cleanupOp();
					try { child.kill('SIGKILL'); } catch { /* ignore */ }
					reject(new Error(`SSH operation timed out after ${timeoutMs}ms (${target})`));
				}
			}, timeoutMs);
			(timer as unknown as { unref?: () => void }).unref?.();
			this.activeSshOps.add(cancelOnDispose);

			child.stdout.on('data', (chunk: Buffer) => {
				if (settled) {
					return;
				}
				totalOutBytes += chunk.byteLength;
				if (totalOutBytes > maxOutputBytes) {
					settled = true;
					cleanupOp();
					try { child.kill('SIGKILL'); } catch { /* ignore */ }
					reject(new Error(`SSH output exceeded maximum buffer limit (${maxOutputBytes} bytes) on ${target}`));
					return;
				}
				outChunks.push(chunk);
			});
			child.stderr.setEncoding('utf8');
			child.stderr.on('data', (chunk: string) => {
				if (stderr.length < maxStderrChars) {
					stderr += chunk.slice(0, maxStderrChars - stderr.length);
				}
			});

			child.once('error', err => {
				if (!settled) {
					settled = true;
					cleanupOp();
					reject(err);
				}
			});

			child.once('close', code => {
				if (!settled) {
					settled = true;
					cleanupOp();
					resolve({
						code: code ?? 1,
						stdout: Buffer.concat(outChunks),
						stderr: stderr.trim(),
					});
				}
			});

			if (options.stdin) {
				child.stdin.end(options.stdin);
			} else {
				child.stdin.end();
			}
		});
	}

	async testConnection(idOrAlias: string): Promise<IAdeCloudHostConnectionCheck> {
		const startedAt = Date.now();
		const { target, os: declaredOs, host } = await this.resolveHostTarget(idOrAlias);
		const winProbeCmd = `powershell -NoProfile -NonInteractive -EncodedCommand ${encodePowerShellScript(`$ErrorActionPreference='Stop'; $g=''; try { $vals=(nvidia-smi --query-gpu=utilization.gpu --format=csv,noheader,nounits 2>$null | Out-String) -split '\\r?\\n' | ForEach-Object { $_.Trim() } | Where-Object { $_ -match '^[0-9.]+$' } | ForEach-Object { [double]$_ }; if ($vals) { $g=($vals | Measure-Object -Maximum).Maximum } } catch {}; Write-Output ('WINDOWS|' + $env:USERPROFILE + '|' + $g)`)}`;
		const posixProbeCmd = `sh -c 'u=$(uname -s 2>/dev/null || echo Linux); d=""; if [ -r /etc/os-release ]; then d=$(. /etc/os-release 2>/dev/null && printf "%s" "\${ID:-}"); fi; g=$(nvidia-smi --query-gpu=utilization.gpu --format=csv,noheader,nounits 2>/dev/null | awk "BEGIN{m=-1} /^[0-9.]+$/{if(\\$1+0>m)m=\\$1+0} END{if(m>=0)printf \\"%g\\",m}" || true); if [ -n "$d" ]; then printf "%s (%s)|%s|%s\\n" "$u" "$d" "$HOME" "$g"; else printf "%s|%s|%s\\n" "$u" "$HOME" "$g"; fi'`;
		try {
			const primaryCmd = declaredOs === 'windows' ? winProbeCmd : posixProbeCmd;
			let res = await this.runSshRaw(target, primaryCmd, { timeoutMs: 12_000, host });
			if (res.code !== 0 && !/permission denied|connection refused|timed out|could not resolve|no route to host|host key verification failed/i.test(res.stderr)) {
				const altCmd = declaredOs === 'windows' ? posixProbeCmd : winProbeCmd;
				const altRes = await this.runSshRaw(target, altCmd, { timeoutMs: 10_000, host });
				if (altRes.code === 0) {
					res = altRes;
				}
			}
			const latencyMs = Date.now() - startedAt;
			if (res.code !== 0) {
				const check: IAdeCloudHostConnectionCheck = {
					ok: false,
					checkedAt: Date.now(),
					latencyMs,
					error: res.stderr || `SSH exited with code ${res.code}`,
				};
				await this.saveHostTestStatus(host?.id, check);
				return check;
			}
			const line = res.stdout.toString('utf8').trim().split(/\r?\n/).pop() ?? '';
			const [unameRaw, homeRaw, gpuRaw] = line.split('|');
			const detectedOs: AdeCloudHostOs = /windows/i.test(unameRaw)
				? 'windows'
				: (/darwin/i.test(unameRaw) ? 'macos' : (/linux/i.test(unameRaw) ? 'linux' : declaredOs));
			const parsedGpu = gpuRaw?.trim() ? Number.parseFloat(gpuRaw.trim()) : NaN;
			const gpuUtilPct = Number.isFinite(parsedGpu) ? parsedGpu : undefined;
			const check: IAdeCloudHostConnectionCheck = {
				ok: true,
				checkedAt: Date.now(),
				remoteUname: unameRaw?.trim() || undefined,
				remoteHome: homeRaw?.trim() || undefined,
				os: detectedOs,
				latencyMs,
				...(gpuUtilPct !== undefined ? { gpuUtilPct } : {}),
			};
			await this.saveHostTestStatus(host?.id, check, homeRaw?.trim());
			return check;
		} catch (err) {
			const check: IAdeCloudHostConnectionCheck = {
				ok: false,
				checkedAt: Date.now(),
				latencyMs: Date.now() - startedAt,
				error: err instanceof Error ? err.message : String(err),
			};
			await this.saveHostTestStatus(host?.id, check);
			return check;
		}
	}

	private async saveHostTestStatus(hostId: string | undefined, status: IAdeCloudHostConnectionCheck, discoveredHome?: string): Promise<void> {
		if (!hostId) {
			return;
		}
		const idx = this.hosts.findIndex(h => h.id === hostId);
		if (idx < 0) {
			return;
		}
		const cur = this.hosts[idx];
		const nextOs = status.os ?? cur.os;
		const existingDefaultIncompatible = Boolean(
			cur.defaultDirectory && (
				(nextOs === 'windows' && !/^\/[A-Za-z]:/.test(cur.defaultDirectory))
				|| (nextOs !== 'windows' && /^\/[A-Za-z]:/.test(cur.defaultDirectory))
			),
		);
		const nextDefaultDir = (!cur.defaultDirectory || existingDefaultIncompatible || isShallowRemoteRootPath(cur.defaultDirectory, nextOs))
			? (discoveredHome ? normalizeRemoteProjectPath(discoveredHome, nextOs) : cur.defaultDirectory)
			: cur.defaultDirectory;
		this.hosts[idx] = {
			...cur,
			os: nextOs,
			defaultDirectory: nextDefaultDir,
			lastTestStatus: status,
		};
		await this.enqueuePersist(false);
		this._onDidChangeHosts.fire();
	}

	private throwMappedRemoteError(res: { code: number; stdout: Buffer; stderr: string }, target: string, remotePath: string): never {
		const combined = `${res.stdout.toString('utf8')}\n${res.stderr}`;
		if (combined.includes('__AEXUS_ERR__:ENOENT')) {
			throw new Error(`[ENOENT] File or directory not found on ${target}: ${remotePath}`);
		}
		if (combined.includes('__AEXUS_ERR__:EEXIST')) {
			throw new Error(`[EEXIST] Target already exists on ${target}: ${remotePath}`);
		}
		if (combined.includes('__AEXUS_ERR__:EISDIR')) {
			throw new Error(`[EISDIR] Target is a directory on ${target}: ${remotePath}`);
		}
		if (combined.includes('__AEXUS_ERR__:ENOTDIR')) {
			throw new Error(`[ENOTDIR] Target is not a directory on ${target}: ${remotePath}`);
		}
		if (combined.includes('__AEXUS_ERR__:EACCES') || /permission denied/i.test(res.stderr)) {
			throw new Error(`[EACCES] Permission denied on ${target}: ${res.stderr || remotePath}`);
		}
		throw new Error(`SSH command failed on ${target} (${remotePath}): ${res.stderr || `exit ${res.code}`}`);
	}

	async remoteStat(authority: string, remotePath: string): Promise<IAdeRemoteFileStat> {
		const { target, os: hostOs, host } = await this.resolveHostTarget(authority);
		const norm = normalizeRemoteProjectPath(remotePath, hostOs);
		if (hostOs === 'windows' && norm === '/') {
			return { type: 'directory', ctime: 0, mtime: 0, size: 0 };
		}
		if (this.isServiceDisposed) {
			throw new Error('AdeCloudHostNodeService disposed');
		}
		const normalizedTargetKey = target.trim().toLowerCase();
		const dedupeKey = `${normalizedTargetKey}\0${hostOs}\0${norm}`;
		const existingInFlight = this.inFlightStatByKey.get(dedupeKey);
		if (existingInFlight) {
			return existingInFlight;
		}
		if (this.fsMicroBatchMaxSize <= 1) {
			const singlePromise = this.remoteStatSingle(target, hostOs, host, norm);
			this.inFlightStatByKey.set(dedupeKey, singlePromise);
			singlePromise.finally(() => {
				if (this.inFlightStatByKey.get(dedupeKey) === singlePromise) {
					this.inFlightStatByKey.delete(dedupeKey);
				}
			}).catch(() => undefined);
			return singlePromise;
		}

		const bucketKey = `${normalizedTargetKey}\0${hostOs}`;
		let bucket = this.statBatchBuckets.get(bucketKey);
		if (!bucket) {
			bucket = {
				key: bucketKey,
				target,
				hostOs,
				host,
				byPath: new Map(),
				timer: undefined,
			};
			this.statBatchBuckets.set(bucketKey, bucket);
		}
		const promise = new Promise<IAdeRemoteFileStat>((resolve, reject) => {
			let item = bucket!.byPath.get(norm);
			if (!item) {
				item = { normPath: norm, dedupeKey, resolvers: [] };
				bucket!.byPath.set(norm, item);
			}
			item.resolvers.push({ resolve, reject });
		});
		this.inFlightStatByKey.set(dedupeKey, promise);
		promise.finally(() => {
			if (this.inFlightStatByKey.get(dedupeKey) === promise) {
				this.inFlightStatByKey.delete(dedupeKey);
			}
		}).catch(() => undefined);

		if (bucket.byPath.size >= this.fsMicroBatchMaxSize) {
			this.flushStatBatch(bucketKey);
		} else if (bucket.timer === undefined) {
			bucket.timer = setTimeout(() => {
				this.flushStatBatch(bucketKey);
			}, this.fsMicroBatchWindowMs);
		}
		return promise;
	}

	private flushStatBatch(bucketKey: string): void {
		const bucket = this.statBatchBuckets.get(bucketKey);
		if (!bucket) {
			return;
		}
		this.statBatchBuckets.delete(bucketKey);
		if (bucket.timer !== undefined) {
			clearTimeout(bucket.timer);
			bucket.timer = undefined;
		}
		const items = [...bucket.byPath.values()];
		if (items.length === 0) {
			return;
		}
		if (items.length === 1) {
			const only = items[0];
			void this.remoteStatSingle(bucket.target, bucket.hostOs, bucket.host, only.normPath).then(
				stat => {
					for (const r of only.resolvers) { r.resolve(stat); }
				},
				err => {
					for (const r of only.resolvers) { r.reject(err); }
				},
			);
			return;
		}
		void this.remoteStatBatch(bucket.target, bucket.hostOs, bucket.host, items);
	}

	private async remoteStatBatch(
		target: string,
		hostOs: AdeCloudHostOs,
		host: IAdeCloudHost | undefined,
		items: readonly IStatBatchItem[],
	): Promise<void> {
		try {
			if (hostOs === 'windows') {
				const psLines: string[] = [
					`$ErrorActionPreference='SilentlyContinue'`,
					`$utf8=[System.Text.UTF8Encoding]::new($false); [Console]::OutputEncoding=$utf8; $OutputEncoding=$utf8`,
				];
				for (let i = 0; i < items.length; i++) {
					const winPath = toRemoteNativePath(items[i].normPath, 'windows').replace(/['\u2018\u2019\u201a\u201b]/g, '$&$&');
					psLines.push(
						`$p='${winPath}'; if (-not (Test-Path -LiteralPath $p)) { Write-Output ('__AEXUS_STAT__' + [char]9 + '${i}' + [char]9 + 'ERR' + [char]9 + 'ENOENT') } else { $it = Get-Item -LiteralPath $p -Force; $t = if ($it.PSIsContainer) { 'directory' } else { 'file' }; $c = [int64]([DateTimeOffset]$it.CreationTimeUtc).ToUnixTimeMilliseconds(); $m = [int64]([DateTimeOffset]$it.LastWriteTimeUtc).ToUnixTimeMilliseconds(); $s = if ($it.PSIsContainer) { 0 } else { [int64]$it.Length }; Write-Output ('__AEXUS_STAT__' + [char]9 + '${i}' + [char]9 + 'OK' + [char]9 + $t + [char]9 + $c + [char]9 + $m + [char]9 + $s) }`,
					);
				}
				psLines.push('exit 0');
				const res = await this.runSshRaw(target, `powershell -NoProfile -NonInteractive -EncodedCommand ${encodePowerShellScript(psLines.join('; '))}`, { host });
				if (res.code !== 0) {
					this.throwMappedRemoteError(res, target, items[0].normPath);
				}
				const results = new Map<number, { readonly ok: true; readonly stat: IAdeRemoteFileStat } | { readonly ok: false; readonly errCode: string }>();
				for (const rawLine of res.stdout.toString('utf8').split(/\r?\n/)) {
					if (!rawLine.startsWith('__AEXUS_STAT__\t')) {
						continue;
					}
					const parts = rawLine.split('\t');
					const idx = Number.parseInt(parts[1] ?? '', 10);
					if (!Number.isInteger(idx) || idx < 0 || idx >= items.length) {
						continue;
					}
					if (parts[2] === 'OK') {
						results.set(idx, {
							ok: true,
							stat: {
								type: parts[3] === 'directory' ? 'directory' : 'file',
								ctime: Number(parts[4]) || Date.now(),
								mtime: Number(parts[5]) || Date.now(),
								size: Number(parts[6]) || 0,
							},
						});
					} else {
						results.set(idx, { ok: false, errCode: parts[3] || 'ENOENT' });
					}
				}
				for (let i = 0; i < items.length; i++) {
					const item = items[i];
					const entry = results.get(i);
					if (entry?.ok) {
						for (const r of item.resolvers) { r.resolve(entry.stat); }
					} else {
						const err = new Error(`[${entry && !entry.ok ? entry.errCode : 'ENOENT'}] File or directory not found on ${target}: ${item.normPath}`);
						for (const r of item.resolvers) { r.reject(err); }
					}
				}
				return;
			}

			// POSIX micro-batched stat: 1 SSH process for up to N paths
			const lines: string[] = [
				`_stat_one() {`,
				`  _idx="$1"; _p="$2"`,
				`  if [ ! -e "$_p" ] && [ ! -L "$_p" ]; then printf '__AEXUS_STAT__\\t%s\\tERR\\tENOENT\\n' "$_idx"; return; fi`,
				`  _is_link=0; if [ -L "$_p" ]; then _is_link=1; fi`,
				`  if [ -d "$_p" ]; then _kind="directory"; elif [ -f "$_p" ]; then _kind="file"; else _kind="unknown"; fi`,
				`  _meta=$(stat -c "%Y %s" "$_p" 2>/dev/null || stat -f "%m %z" "$_p" 2>/dev/null || echo "0 0")`,
				`  printf '__AEXUS_STAT__\\t%s\\tOK\\t%s\\t%s\\t%s\\n' "$_idx" "$_kind" "$_is_link" "$_meta"`,
				`}`,
			];
			for (let i = 0; i < items.length; i++) {
				lines.push(`_stat_one ${i} ${posixQuote(items[i].normPath)}`);
			}
			lines.push('exit 0');
			const res = await this.runSshRaw(target, `sh -c ${posixQuote(lines.join('\n'))}`, { host });
			if (res.code !== 0) {
				this.throwMappedRemoteError(res, target, items[0].normPath);
			}
			const results = new Map<number, { readonly ok: true; readonly stat: IAdeRemoteFileStat } | { readonly ok: false; readonly errCode: string }>();
			for (const rawLine of res.stdout.toString('utf8').split(/\r?\n/)) {
				if (!rawLine.startsWith('__AEXUS_STAT__\t')) {
					continue;
				}
				const parts = rawLine.split('\t');
				const idx = Number.parseInt(parts[1] ?? '', 10);
				if (!Number.isInteger(idx) || idx < 0 || idx >= items.length) {
					continue;
				}
				if (parts[2] === 'OK') {
					const kindRaw = parts[3];
					const [mtimeSecStr, sizeStr] = (parts[5] ?? '0 0').trim().split(/\s+/);
					const mtimeMs = (Number(mtimeSecStr) || 0) * 1000;
					results.set(idx, {
						ok: true,
						stat: {
							type: kindRaw === 'directory' ? 'directory' : (kindRaw === 'file' ? 'file' : 'unknown'),
							ctime: mtimeMs,
							mtime: mtimeMs,
							size: Number(sizeStr) || 0,
						},
					});
				} else {
					results.set(idx, { ok: false, errCode: parts[3] || 'ENOENT' });
				}
			}
			for (let i = 0; i < items.length; i++) {
				const item = items[i];
				const entry = results.get(i);
				if (entry?.ok) {
					for (const r of item.resolvers) { r.resolve(entry.stat); }
				} else {
					const err = new Error(`[${entry && !entry.ok ? entry.errCode : 'ENOENT'}] File or directory not found on ${target}: ${item.normPath}`);
					for (const r of item.resolvers) { r.reject(err); }
				}
			}
		} catch (err) {
			for (const item of items) {
				for (const r of item.resolvers) { r.reject(err); }
			}
		}
	}

	private async remoteStatSingle(
		target: string,
		hostOs: AdeCloudHostOs,
		host: IAdeCloudHost | undefined,
		norm: string,
	): Promise<IAdeRemoteFileStat> {
		if (hostOs === 'windows') {
			if (norm === '/') {
				return { type: 'directory', ctime: 0, mtime: 0, size: 0 };
			}
			const winPath = toRemoteNativePath(norm, 'windows').replace(/['\u2018\u2019\u201a\u201b]/g, '$&$&');
			const ps = [
				`$ErrorActionPreference='Stop';`,
				`$p='${winPath}';`,
				`if (-not (Test-Path -LiteralPath $p)) { Write-Output '__AEXUS_ERR__:ENOENT'; exit 2 }`,
				`$i = Get-Item -LiteralPath $p -Force;`,
				`$t = if ($i.PSIsContainer) { 'directory' } else { 'file' };`,
				`$m = [int64]([DateTimeOffset]$i.LastWriteTimeUtc).ToUnixTimeMilliseconds();`,
				`$c = [int64]([DateTimeOffset]$i.CreationTimeUtc).ToUnixTimeMilliseconds();`,
				`$s = if ($i.PSIsContainer) { 0 } else { [int64]$i.Length };`,
				`Write-Output "$t|$c|$m|$s"`,
			].join(' ');
			const res = await this.runSshRaw(target, `powershell -NoProfile -NonInteractive -EncodedCommand ${encodePowerShellScript(ps)}`, { host });
			if (res.code !== 0) {
				this.throwMappedRemoteError(res, target, norm);
			}
			const [kind, cStr, mStr, sStr] = res.stdout.toString('utf8').trim().split(/\r?\n/).pop()!.split('|');
			return {
				type: kind === 'directory' ? 'directory' : 'file',
				ctime: Number(cStr) || Date.now(),
				mtime: Number(mStr) || Date.now(),
				size: Number(sStr) || 0,
			};
		}

		const q = posixQuote(norm);
		const script = [
			`p=${q};`,
			`if [ ! -e "$p" ] && [ ! -L "$p" ]; then echo "__AEXUS_ERR__:ENOENT"; exit 2; fi;`,
			`is_link=0; if [ -L "$p" ]; then is_link=1; fi;`,
			`if [ -d "$p" ]; then kind="directory"; elif [ -f "$p" ]; then kind="file"; else kind="unknown"; fi;`,
			// Portable GNU stat (-c) & BSD/macOS stat (-f) fallback
			`meta=$(stat -c "%Y %s" "$p" 2>/dev/null || stat -f "%m %z" "$p" 2>/dev/null || echo "0 0");`,
			`printf "%s|%s|%s\\n" "$kind" "$is_link" "$meta"`,
		].join(' ');
		const res = await this.runSshRaw(target, `sh -c ${posixQuote(script)}`, { host });
		if (res.code !== 0) {
			this.throwMappedRemoteError(res, target, norm);
		}
		const line = res.stdout.toString('utf8').trim().split(/\r?\n/).pop() ?? '';
		const [kindRaw, , metaRaw] = line.split('|');
		const [mtimeSecStr, sizeStr] = (metaRaw ?? '0 0').trim().split(/\s+/);
		const mtimeMs = (Number(mtimeSecStr) || 0) * 1000;
		return {
			type: kindRaw === 'directory' ? 'directory' : (kindRaw === 'file' ? 'file' : 'unknown'),
			ctime: mtimeMs,
			mtime: mtimeMs,
			size: Number(sizeStr) || 0,
		};
	}

	async remoteReadDir(authority: string, remotePath: string): Promise<readonly IAdeRemoteDirEntry[]> {
		const { target, os: hostOs, host } = await this.resolveHostTarget(authority);
		const norm = normalizeRemoteProjectPath(remotePath, hostOs);
		if (this.isServiceDisposed) {
			throw new Error('AdeCloudHostNodeService disposed');
		}
		if (hostOs === 'windows' && norm === '/') {
			return this.remoteReadDirSingle(target, hostOs, host, norm);
		}
		const normalizedTargetKey = target.trim().toLowerCase();
		const dedupeKey = `${normalizedTargetKey}\0${hostOs}\0${norm}`;
		const existingInFlight = this.inFlightReadDirByKey.get(dedupeKey);
		if (existingInFlight) {
			return existingInFlight;
		}
		if (this.fsMicroBatchMaxSize <= 1) {
			const singlePromise = this.remoteReadDirSingle(target, hostOs, host, norm);
			this.inFlightReadDirByKey.set(dedupeKey, singlePromise);
			singlePromise.finally(() => {
				if (this.inFlightReadDirByKey.get(dedupeKey) === singlePromise) {
					this.inFlightReadDirByKey.delete(dedupeKey);
				}
			}).catch(() => undefined);
			return singlePromise;
		}

		const bucketKey = `${normalizedTargetKey}\0${hostOs}`;
		let bucket = this.readDirBatchBuckets.get(bucketKey);
		if (!bucket) {
			bucket = {
				key: bucketKey,
				target,
				hostOs,
				host,
				byPath: new Map(),
				timer: undefined,
			};
			this.readDirBatchBuckets.set(bucketKey, bucket);
		}
		const promise = new Promise<readonly IAdeRemoteDirEntry[]>((resolve, reject) => {
			let item = bucket!.byPath.get(norm);
			if (!item) {
				item = { normPath: norm, dedupeKey, resolvers: [] };
				bucket!.byPath.set(norm, item);
			}
			item.resolvers.push({ resolve, reject });
		});
		this.inFlightReadDirByKey.set(dedupeKey, promise);
		promise.finally(() => {
			if (this.inFlightReadDirByKey.get(dedupeKey) === promise) {
				this.inFlightReadDirByKey.delete(dedupeKey);
			}
		}).catch(() => undefined);

		if (bucket.byPath.size >= this.fsMicroBatchMaxSize) {
			this.flushReadDirBatch(bucketKey);
		} else if (bucket.timer === undefined) {
			bucket.timer = setTimeout(() => {
				this.flushReadDirBatch(bucketKey);
			}, this.fsMicroBatchWindowMs);
		}
		return promise;
	}

	private flushReadDirBatch(bucketKey: string): void {
		const bucket = this.readDirBatchBuckets.get(bucketKey);
		if (!bucket) {
			return;
		}
		this.readDirBatchBuckets.delete(bucketKey);
		if (bucket.timer !== undefined) {
			clearTimeout(bucket.timer);
			bucket.timer = undefined;
		}
		const items = [...bucket.byPath.values()];
		if (items.length === 0) {
			return;
		}
		if (items.length === 1) {
			const only = items[0];
			void this.remoteReadDirSingle(bucket.target, bucket.hostOs, bucket.host, only.normPath).then(
				entries => {
					for (const r of only.resolvers) { r.resolve(entries); }
				},
				err => {
					for (const r of only.resolvers) { r.reject(err); }
				},
			);
			return;
		}
		void this.remoteReadDirBatch(bucket.target, bucket.hostOs, bucket.host, items);
	}

	private makeMappedBatchError(errCode: string, target: string, remotePath: string): Error {
		if (errCode === 'ENOENT') {
			return new Error(`[ENOENT] File or directory not found on ${target}: ${remotePath}`);
		}
		if (errCode === 'ENOTDIR') {
			return new Error(`[ENOTDIR] Target is not a directory on ${target}: ${remotePath}`);
		}
		if (errCode === 'EACCES') {
			return new Error(`[EACCES] Permission denied on ${target}: ${remotePath}`);
		}
		return new Error(`SSH command failed on ${target} (${remotePath}): ${errCode}`);
	}

	private async remoteReadDirBatch(
		target: string,
		hostOs: AdeCloudHostOs,
		host: IAdeCloudHost | undefined,
		items: readonly IReadDirBatchItem[],
	): Promise<void> {
		try {
			if (hostOs === 'windows') {
				const psLines: string[] = [
					`$ErrorActionPreference='SilentlyContinue'`,
					`$utf8=[System.Text.UTF8Encoding]::new($false); [Console]::OutputEncoding=$utf8; $OutputEncoding=$utf8`,
				];
				for (let i = 0; i < items.length; i++) {
					const winPath = toRemoteNativePath(items[i].normPath, 'windows').replace(/['\u2018\u2019\u201a\u201b]/g, '$&$&');
					psLines.push(
						`$p='${winPath}'; if (-not (Test-Path -LiteralPath $p)) { Write-Output ('__AEXUS_RD_ERR__' + [char]9 + '${i}' + [char]9 + 'ENOENT') } else { $root = Get-Item -LiteralPath $p -Force; if (-not $root.PSIsContainer) { Write-Output ('__AEXUS_RD_ERR__' + [char]9 + '${i}' + [char]9 + 'ENOTDIR') } else { Write-Output ('__AEXUS_RD_OK__' + [char]9 + '${i}'); Get-ChildItem -LiteralPath $p -Force | ForEach-Object { $t = if ($_.PSIsContainer) { 'directory' } else { 'file' }; Write-Output ('__AEXUS_RD_ENT__' + [char]9 + '${i}' + [char]9 + $t + [char]9 + $_.Name) } } }`,
					);
				}
				psLines.push('exit 0');
				const res = await this.runSshRaw(target, `powershell -NoProfile -NonInteractive -EncodedCommand ${encodePowerShellScript(psLines.join('; '))}`, { host });
				if (res.code !== 0) {
					this.throwMappedRemoteError(res, target, items[0].normPath);
				}
				const entriesByIdx = new Map<number, IAdeRemoteDirEntry[]>();
				const errByIdx = new Map<number, string>();
				for (const rawLine of res.stdout.toString('utf8').split(/\r?\n/)) {
					if (rawLine.startsWith('__AEXUS_RD_OK__\t')) {
						const idx = Number.parseInt(rawLine.slice('__AEXUS_RD_OK__\t'.length), 10);
						if (Number.isInteger(idx) && !entriesByIdx.has(idx)) {
							entriesByIdx.set(idx, []);
						}
					} else if (rawLine.startsWith('__AEXUS_RD_ERR__\t')) {
						const parts = rawLine.split('\t');
						const idx = Number.parseInt(parts[1] ?? '', 10);
						if (Number.isInteger(idx)) {
							errByIdx.set(idx, parts[2] || 'ENOENT');
						}
					} else if (rawLine.startsWith('__AEXUS_RD_ENT__\t')) {
						const parts = rawLine.split('\t');
						const idx = Number.parseInt(parts[1] ?? '', 10);
						const kind = parts[2];
						const name = parts.slice(3).join('\t');
						if (Number.isInteger(idx) && name) {
							let list = entriesByIdx.get(idx);
							if (!list) {
								list = [];
								entriesByIdx.set(idx, list);
							}
							list.push({ name, type: kind === 'directory' ? 'directory' : 'file' });
						}
					}
				}
				for (let i = 0; i < items.length; i++) {
					const item = items[i];
					const errCode = errByIdx.get(i);
					const list = entriesByIdx.get(i);
					if (errCode) {
						const err = this.makeMappedBatchError(errCode, target, item.normPath);
						for (const r of item.resolvers) { r.reject(err); }
					} else if (list) {
						for (const r of item.resolvers) { r.resolve(list); }
					} else {
						const err = this.makeMappedBatchError('Missing batched directory listing response', target, item.normPath);
						for (const r of item.resolvers) { r.reject(err); }
					}
				}
				return;
			}

			// POSIX NUL-framed micro-batched readdir (binary-safe for spaces, tabs, quotes & newlines in filenames)
			const lines: string[] = [
				`printf '\\0'`,
				`_rd_one() {`,
				`  _idx="$1"; _p="$2"`,
				`  if [ ! -e "$_p" ]; then printf '__AEXUS_RD_ERR__\\0%s\\0ENOENT\\0' "$_idx"; return; fi`,
				`  if [ ! -d "$_p" ]; then printf '__AEXUS_RD_ERR__\\0%s\\0ENOTDIR\\0' "$_idx"; return; fi`,
				`  if ! (cd -- "$_p" 2>/dev/null); then printf '__AEXUS_RD_ERR__\\0%s\\0EACCES\\0' "$_idx"; return; fi`,
				`  printf '__AEXUS_RD_OK__\\0%s\\0' "$_idx"`,
				`  (`,
				`    cd -- "$_p" || exit 4`,
				`    for _f in * .[!.]* ..?*; do`,
				`      [ -e "$_f" ] || [ -L "$_f" ] || continue`,
				`      if [ -d "$_f" ]; then _t="directory"; elif [ -f "$_f" ]; then _t="file"; else _t="unknown"; fi`,
				`      printf '__AEXUS_RD_ENT__\\0%s\\0%s\\0%s\\0' "$_idx" "$_t" "$_f"`,
				`    done`,
				`  )`,
				`}`,
			];
			for (let i = 0; i < items.length; i++) {
				lines.push(`_rd_one ${i} ${posixQuote(items[i].normPath)}`);
			}
			lines.push('exit 0');
			const res = await this.runSshRaw(target, `sh -c ${posixQuote(lines.join('\n'))}`, { host });
			if (res.code !== 0) {
				this.throwMappedRemoteError(res, target, items[0].normPath);
			}
			const entriesByIdx = new Map<number, IAdeRemoteDirEntry[]>();
			const errByIdx = new Map<number, string>();
			const tokens = res.stdout.toString('utf8').split('\0');
			for (let pos = 0; pos < tokens.length;) {
				const tag = tokens[pos];
				if (tag === '__AEXUS_RD_OK__') {
					const idx = Number.parseInt(tokens[pos + 1] ?? '', 10);
					if (Number.isInteger(idx) && !entriesByIdx.has(idx)) {
						entriesByIdx.set(idx, []);
					}
					pos += 2;
				} else if (tag === '__AEXUS_RD_ERR__') {
					const idx = Number.parseInt(tokens[pos + 1] ?? '', 10);
					const code = tokens[pos + 2] || 'ENOENT';
					if (Number.isInteger(idx)) {
						errByIdx.set(idx, code);
					}
					pos += 3;
				} else if (tag === '__AEXUS_RD_ENT__') {
					const idx = Number.parseInt(tokens[pos + 1] ?? '', 10);
					const kind = tokens[pos + 2];
					const name = tokens[pos + 3];
					if (Number.isInteger(idx) && name && name !== '.' && name !== '..') {
						let list = entriesByIdx.get(idx);
						if (!list) {
							list = [];
							entriesByIdx.set(idx, list);
						}
						list.push({
							name,
							type: kind === 'directory' ? 'directory' : (kind === 'file' ? 'file' : 'unknown'),
						});
					}
					pos += 4;
				} else {
					pos += 1;
				}
			}
			for (let i = 0; i < items.length; i++) {
				const item = items[i];
				const errCode = errByIdx.get(i);
				const list = entriesByIdx.get(i);
				if (errCode) {
					const err = this.makeMappedBatchError(errCode, target, item.normPath);
					for (const r of item.resolvers) { r.reject(err); }
				} else if (list) {
					for (const r of item.resolvers) { r.resolve(list); }
				} else {
					const err = this.makeMappedBatchError('Missing batched directory listing response', target, item.normPath);
					for (const r of item.resolvers) { r.reject(err); }
				}
			}
		} catch (err) {
			for (const item of items) {
				for (const r of item.resolvers) { r.reject(err); }
			}
		}
	}

	private async remoteReadDirSingle(
		target: string,
		hostOs: AdeCloudHostOs,
		host: IAdeCloudHost | undefined,
		norm: string,
	): Promise<readonly IAdeRemoteDirEntry[]> {
		if (hostOs === 'windows') {
			if (norm === '/') {
				const drivePs = `$ErrorActionPreference='Stop'; [IO.DriveInfo]::GetDrives() | Where-Object { $_.IsReady } | ForEach-Object { Write-Output ('directory' + [char]9 + $_.Name.TrimEnd('\\').TrimEnd('/')) }`;
				const driveRes = await this.runSshRaw(target, `powershell -NoProfile -NonInteractive -EncodedCommand ${encodePowerShellScript(drivePs)}`, { host });
				if (driveRes.code !== 0) {
					this.throwMappedRemoteError(driveRes, target, norm);
				}
				return driveRes.stdout.toString('utf8').split(/\r?\n/).filter(Boolean).map(line => {
					const tabIdx = line.indexOf('\t');
					const name = tabIdx >= 0 ? line.slice(tabIdx + 1).trim() : line.trim();
					return { name, type: 'directory' as const };
				}).filter(e => /^[A-Za-z]:$/.test(e.name));
			}
			const winPath = toRemoteNativePath(norm, 'windows').replace(/['\u2018\u2019\u201a\u201b]/g, '$&$&');
			const ps = [
				`$ErrorActionPreference='Stop';`,
				`$p='${winPath}';`,
				`if (-not (Test-Path -LiteralPath $p)) { Write-Output '__AEXUS_ERR__:ENOENT'; exit 2 }`,
				`$root = Get-Item -LiteralPath $p -Force;`,
				`if (-not $root.PSIsContainer) { Write-Output '__AEXUS_ERR__:ENOTDIR'; exit 3 }`,
				`Get-ChildItem -LiteralPath $p -Force | ForEach-Object {`,
				`  $t = if ($_.PSIsContainer) { 'directory' } else { 'file' };`,
				`  Write-Output ($t + [char]9 + $_.Name)`,
				`}`,
			].join(' ');
			const res = await this.runSshRaw(target, `powershell -NoProfile -NonInteractive -EncodedCommand ${encodePowerShellScript(ps)}`, { host });
			if (res.code !== 0) {
				this.throwMappedRemoteError(res, target, norm);
			}
			return res.stdout.toString('utf8').split(/\r?\n/).filter(Boolean).flatMap(line => {
				const tabIdx = line.indexOf('\t');
				if (tabIdx <= 0) {
					return [];
				}
				const kind = line.slice(0, tabIdx);
				const name = line.slice(tabIdx + 1);
				if (!name) {
					return [];
				}
				return [{
					name,
					type: kind === 'directory' ? 'directory' as const : 'file' as const,
				}];
			});
		}

		const q = posixQuote(norm);
		const script = [
			`p=${q};`,
			`if [ ! -e "$p" ]; then echo "__AEXUS_ERR__:ENOENT"; exit 2; fi;`,
			`if [ ! -d "$p" ]; then echo "__AEXUS_ERR__:ENOTDIR"; exit 3; fi;`,
			`cd -- "$p" || { echo "__AEXUS_ERR__:EACCES"; exit 4; };`,
			`for f in * .[!.]* ..?*; do`,
			`  [ -e "$f" ] || [ -L "$f" ] || continue;`,
			`  if [ -d "$f" ]; then t="directory"; elif [ -f "$f" ]; then t="file"; else t="unknown"; fi;`,
			`  printf "%s\\t%s\\0" "$t" "$f";`,
			`done`,
		].join(' ');
		const res = await this.runSshRaw(target, `sh -c ${posixQuote(script)}`, { host });
		if (res.code !== 0) {
			this.throwMappedRemoteError(res, target, norm);
		}
		const entries: IAdeRemoteDirEntry[] = [];
		for (const rec of res.stdout.toString('utf8').split('\0')) {
			if (!rec) {
				continue;
			}
			const tabIdx = rec.indexOf('\t');
			if (tabIdx <= 0) {
				continue;
			}
			const kind = rec.slice(0, tabIdx);
			const name = rec.slice(tabIdx + 1);
			if (!name || name === '.' || name === '..') {
				continue;
			}
			entries.push({
				name,
				type: kind === 'directory' ? 'directory' : (kind === 'file' ? 'file' : 'unknown'),
			});
		}
		return entries;
	}

	async remoteReadFile(authority: string, remotePath: string): Promise<VSBuffer> {
		const { target, os: hostOs, host } = await this.resolveHostTarget(authority);
		const norm = normalizeRemoteProjectPath(remotePath, hostOs);

		if (hostOs === 'windows') {
			const winPath = toRemoteNativePath(norm, 'windows').replace(/['\u2018\u2019\u201a\u201b]/g, '$&$&');
			const ps = [
				`$ErrorActionPreference='Stop';`,
				`$p='${winPath}';`,
				`if (-not (Test-Path -LiteralPath $p)) { Write-Output '__AEXUS_ERR__:ENOENT'; exit 2 }`,
				`$i = Get-Item -LiteralPath $p -Force;`,
				`if ($i.PSIsContainer) { Write-Output '__AEXUS_ERR__:EISDIR'; exit 3 }`,
				`[Convert]::ToBase64String([IO.File]::ReadAllBytes($i.FullName))`,
			].join(' ');
			const res = await this.runSshRaw(target, `powershell -NoProfile -NonInteractive -EncodedCommand ${encodePowerShellScript(ps)}`, { timeoutMs: 45_000, host });
			if (res.code !== 0) {
				this.throwMappedRemoteError(res, target, norm);
			}
			const b64 = res.stdout.toString('utf8').replace(/\s+/g, '');
			return VSBuffer.wrap(Buffer.from(b64, 'base64'));
		}

		const q = posixQuote(norm);
		const script = `p=${q}; if [ ! -e "$p" ]; then echo "__AEXUS_ERR__:ENOENT" >&2; exit 2; fi; if [ -d "$p" ]; then echo "__AEXUS_ERR__:EISDIR" >&2; exit 3; fi; cat -- "$p"`;
		const res = await this.runSshRaw(target, `sh -c ${posixQuote(script)}`, { timeoutMs: 45_000, host });
		if (res.code !== 0) {
			this.throwMappedRemoteError(res, target, norm);
		}
		return VSBuffer.wrap(res.stdout);
	}

	async remoteReadFileChunk(authority: string, remotePath: string, offset: number, length: number): Promise<IAdeRemoteFileChunk> {
		const { target, os: hostOs, host } = await this.resolveHostTarget(authority);
		const norm = normalizeRemoteProjectPath(remotePath, hostOs);
		const safeOffset = Math.max(0, Math.floor(offset));
		const safeLength = Math.max(1, Math.min(4 * 1024 * 1024, Math.floor(length)));

		if (hostOs === 'windows') {
			const winPath = toRemoteNativePath(norm, 'windows').replace(/['\u2018\u2019\u201a\u201b]/g, '$&$&');
			const ps = [
				`$ErrorActionPreference='Stop';`,
				`$p='${winPath}';`,
				`if (-not (Test-Path -LiteralPath $p)) { Write-Output '__AEXUS_ERR__:ENOENT'; exit 2 }`,
				`$i = Get-Item -LiteralPath $p -Force;`,
				`if ($i.PSIsContainer) { Write-Output '__AEXUS_ERR__:EISDIR'; exit 3 }`,
				`$fs = [IO.File]::OpenRead($i.FullName);`,
				`try {`,
				`  if (${safeOffset} -ge $fs.Length) { Write-Output ''; exit 0 }`,
				`  $null = $fs.Seek(${safeOffset}, [IO.SeekOrigin]::Begin);`,
				`  $buf = New-Object byte[] ${safeLength};`,
				`  $n = $fs.Read($buf, 0, ${safeLength});`,
				`  if ($n -le 0) { Write-Output ''; exit 0 }`,
				`  [Convert]::ToBase64String($buf, 0, $n)`,
				`} finally { $fs.Dispose() }`,
			].join(' ');
			const res = await this.runSshRaw(target, `powershell -NoProfile -NonInteractive -EncodedCommand ${encodePowerShellScript(ps)}`, { timeoutMs: 30_000, host });
			if (res.code !== 0) {
				this.throwMappedRemoteError(res, target, norm);
			}
			const b64 = res.stdout.toString('utf8').replace(/\s+/g, '');
			const buf = b64 ? Buffer.from(b64, 'base64') : Buffer.alloc(0);
			return { data: VSBuffer.wrap(buf), eof: buf.byteLength < safeLength };
		}

		const q = posixQuote(norm);
		const startByte = safeOffset + 1;
		const script = `p=${q}; if [ ! -e "$p" ]; then echo "__AEXUS_ERR__:ENOENT" >&2; exit 2; fi; if [ -d "$p" ]; then echo "__AEXUS_ERR__:EISDIR" >&2; exit 3; fi; tail -c +${startByte} -- "$p" 2>/dev/null | head -c ${safeLength}`;
		const res = await this.runSshRaw(target, `sh -c ${posixQuote(script)}`, { timeoutMs: 30_000, host, maxOutputBytes: safeLength + 64 * 1024 });
		if (res.code !== 0) {
			this.throwMappedRemoteError(res, target, norm);
		}
		return { data: VSBuffer.wrap(res.stdout), eof: res.stdout.byteLength < safeLength };
	}

	async remoteWriteFile(
		authority: string,
		remotePath: string,
		content: VSBuffer,
		options: { readonly create: boolean; readonly overwrite: boolean },
	): Promise<void> {
		const { target, os: hostOs, host } = await this.resolveHostTarget(authority);
		this.flushPendingFsBatchesForHost(target);
		const norm = normalizeRemoteProjectPath(remotePath, hostOs);
		const rawBytes = Buffer.from(content.buffer);

		if (hostOs === 'windows') {
			const winPath = toRemoteNativePath(norm, 'windows').replace(/['\u2018\u2019\u201a\u201b]/g, '$&$&');
			const b64 = rawBytes.toString('base64');
			const ps = [
				`$ErrorActionPreference='Stop';`,
				`$p='${winPath}';`,
				`$exists = Test-Path -LiteralPath $p;`,
				`if (-not $exists -and -not $${options.create ? 'true' : 'false'}) { Write-Output '__AEXUS_ERR__:ENOENT'; exit 2 }`,
				`if ($exists -and -not $${options.overwrite ? 'true' : 'false'}) { Write-Output '__AEXUS_ERR__:EEXIST'; exit 3 }`,
				`$dir = Split-Path -Parent $p; if ($dir -and -not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }`,
				`$b64 = [Console]::In.ReadToEnd().Trim();`,
				`[IO.File]::WriteAllBytes($p, [Convert]::FromBase64String($b64))`,
			].join(' ');
			const res = await this.runSshRaw(
				target,
				`powershell -NoProfile -NonInteractive -EncodedCommand ${encodePowerShellScript(ps)}`,
				{ stdin: Buffer.from(b64, 'utf8'), timeoutMs: 45_000, host },
			);
			if (res.code !== 0) {
				this.throwMappedRemoteError(res, target, norm);
			}
			return;
		}

		const rawTrim = remotePath.trim();
		const q = rawTrim === '~'
			? '"$HOME"'
			: (rawTrim.startsWith('~/')
				? `"$HOME"/${posixQuote(path.posix.normalize(rawTrim.slice(2)).replace(/^\/+/, ''))}`
				: posixQuote(norm));
		const expectedBytes = rawBytes.byteLength;
		const expectedSha = crypto.createHash('sha256').update(rawBytes).digest('hex');
		const nonce = crypto.randomBytes(6).toString('hex');
		const script = [
			`set -e;`,
			`p=${q};`,
			`eb='${expectedBytes}'; es='${expectedSha}';`,
			`if [ -d "$p" ]; then echo "__AEXUS_ERR__:EISDIR" >&2; exit 4; fi;`,
			options.create ? '' : `if [ ! -e "$p" ]; then echo "__AEXUS_ERR__:ENOENT" >&2; exit 2; fi;`,
			options.overwrite ? '' : `if [ -e "$p" ]; then echo "__AEXUS_ERR__:EEXIST" >&2; exit 3; fi;`,
			`dir=$(dirname -- "$p"); mkdir -p -- "$dir" || { echo "__AEXUS_ERR__:EACCES" >&2; exit 5; };`,
			`tmp="$p.aexus-tmp.$$.${nonce}";`,
			`trap 'rm -f -- "$tmp"' EXIT INT TERM HUP;`,
			`cat > "$tmp";`,
			`sz=$(wc -c < "$tmp" | tr -d ' \\t\\r\\n');`,
			`sha=$( (sha256sum "$tmp" 2>/dev/null || shasum -a 256 "$tmp") | awk '{print $1}' );`,
			`if [ "$sz" = "$eb" ] && [ "$sha" = "$es" ]; then mv -f -- "$tmp" "$p"; printf 'OK\\n'; else rm -f -- "$tmp"; exit 9; fi`,
		].filter(Boolean).join(' ');
		const res = await this.runSshRaw(target, `sh -c ${posixQuote(script)}`, { stdin: rawBytes, timeoutMs: 45_000, host });
		if (res.code !== 0 || !res.stdout.toString('utf8').trim().endsWith('OK')) {
			this.throwMappedRemoteError(res, target, norm);
		}
	}

	async remoteMkdir(authority: string, remotePath: string): Promise<void> {
		const { target, os: hostOs, host } = await this.resolveHostTarget(authority);
		this.flushPendingFsBatchesForHost(target);
		const norm = normalizeRemoteProjectPath(remotePath, hostOs);
		if (hostOs === 'windows') {
			const winPath = toRemoteNativePath(norm, 'windows').replace(/['\u2018\u2019\u201a\u201b]/g, '$&$&');
			const ps = `$ErrorActionPreference='Stop'; [IO.Directory]::CreateDirectory('${winPath}') | Out-Null`;
			const res = await this.runSshRaw(target, `powershell -NoProfile -NonInteractive -EncodedCommand ${encodePowerShellScript(ps)}`, { host });
			if (res.code !== 0) {
				this.throwMappedRemoteError(res, target, norm);
			}
			return;
		}
		const res = await this.runSshRaw(target, `mkdir -p -- ${posixQuote(norm)}`, { host });
		if (res.code !== 0) {
			this.throwMappedRemoteError(res, target, norm);
		}
	}

	async remoteDelete(authority: string, remotePath: string, recursive: boolean): Promise<void> {
		const { target, os: hostOs, host } = await this.resolveHostTarget(authority);
		this.flushPendingFsBatchesForHost(target);
		const norm = normalizeRemoteProjectPath(remotePath, hostOs);
		if (norm === '/' || /^\/[A-Za-z]:\/?$/.test(norm)) {
			throw new Error(`[EACCES] Refusing to delete filesystem root: ${norm}`);
		}
		if (hostOs === 'windows') {
			const winPath = toRemoteNativePath(norm, 'windows').replace(/['\u2018\u2019\u201a\u201b]/g, '$&$&');
			const ps = `$ErrorActionPreference='Stop'; $p='${winPath}'; if (-not (Test-Path -LiteralPath $p)) { Write-Output '__AEXUS_ERR__:ENOENT'; exit 2 }; Remove-Item -LiteralPath $p -Force ${recursive ? '-Recurse' : ''}`;
			const res = await this.runSshRaw(target, `powershell -NoProfile -NonInteractive -EncodedCommand ${encodePowerShellScript(ps)}`, { host });
			if (res.code !== 0) {
				this.throwMappedRemoteError(res, target, norm);
			}
			return;
		}
		const q = posixQuote(norm);
		const script = recursive
			? `p=${q}; if [ ! -e "$p" ] && [ ! -L "$p" ]; then echo "__AEXUS_ERR__:ENOENT" >&2; exit 2; fi; rm -rf -- "$p"`
			: `p=${q}; if [ ! -e "$p" ] && [ ! -L "$p" ]; then echo "__AEXUS_ERR__:ENOENT" >&2; exit 2; fi; if [ -d "$p" ]; then rmdir -- "$p"; else rm -f -- "$p"; fi`;
		const res = await this.runSshRaw(target, `sh -c ${posixQuote(script)}`, { host });
		if (res.code !== 0) {
			this.throwMappedRemoteError(res, target, norm);
		}
	}

	async remoteRename(authority: string, fromPath: string, toPath: string, overwrite: boolean): Promise<void> {
		const { target, os: hostOs, host } = await this.resolveHostTarget(authority);
		this.flushPendingFsBatchesForHost(target);
		const src = normalizeRemoteProjectPath(fromPath, hostOs);
		const dst = normalizeRemoteProjectPath(toPath, hostOs);
		if (hostOs === 'windows') {
			const winSrc = toRemoteNativePath(src, 'windows').replace(/['\u2018\u2019\u201a\u201b]/g, '$&$&');
			const winDst = toRemoteNativePath(dst, 'windows').replace(/['\u2018\u2019\u201a\u201b]/g, '$&$&');
			const ps = `$ErrorActionPreference='Stop'; if (-not (Test-Path -LiteralPath '${winSrc}')) { Write-Output '__AEXUS_ERR__:ENOENT'; exit 2 }; if ((Test-Path -LiteralPath '${winDst}') -and -not $${overwrite ? 'true' : 'false'}) { Write-Output '__AEXUS_ERR__:EEXIST'; exit 3 }; Move-Item -LiteralPath '${winSrc}' -Destination '${winDst}' ${overwrite ? '-Force' : ''}`;
			const res = await this.runSshRaw(target, `powershell -NoProfile -NonInteractive -EncodedCommand ${encodePowerShellScript(ps)}`, { host });
			if (res.code !== 0) {
				this.throwMappedRemoteError(res, target, src);
			}
			return;
		}
		const qs = posixQuote(src);
		const qd = posixQuote(dst);
		const script = [
			`s=${qs}; d=${qd};`,
			`if [ ! -e "$s" ] && [ ! -L "$s" ]; then echo "__AEXUS_ERR__:ENOENT" >&2; exit 2; fi;`,
			overwrite ? '' : `if [ -e "$d" ]; then echo "__AEXUS_ERR__:EEXIST" >&2; exit 3; fi;`,
			`mkdir -p -- "$(dirname -- "$d")" && mv -f -- "$s" "$d"`,
		].filter(Boolean).join(' ');
		const res = await this.runSshRaw(target, `sh -c ${posixQuote(script)}`, { host });
		if (res.code !== 0) {
			this.throwMappedRemoteError(res, target, src);
		}
	}

	async remoteCopy(authority: string, fromPath: string, toPath: string, overwrite: boolean): Promise<void> {
		const { target, os: hostOs, host } = await this.resolveHostTarget(authority);
		this.flushPendingFsBatchesForHost(target);
		const src = normalizeRemoteProjectPath(fromPath, hostOs);
		const dst = normalizeRemoteProjectPath(toPath, hostOs);
		if (dst === '/' || /^\/?[A-Za-z]:[\\/]?$/.test(dst)) {
			throw new Error(`Refusing to overwrite root path on ${target}: ${dst}`);
		}
		const cmpSrc = hostOs === 'windows' ? src.toLowerCase() : src;
		const cmpDst = hostOs === 'windows' ? dst.toLowerCase() : dst;
		const srcPrefix = cmpSrc.endsWith('/') ? cmpSrc : `${cmpSrc}/`;
		const dstPrefix = cmpDst.endsWith('/') ? cmpDst : `${cmpDst}/`;
		if (cmpSrc === cmpDst || cmpSrc.startsWith(dstPrefix) || cmpDst.startsWith(srcPrefix)) {
			throw new Error(`Cannot copy overlapping paths on ${target}: ${src} -> ${dst}`);
		}
		if (hostOs === 'windows') {
			const winSrc = toRemoteNativePath(src, 'windows').replace(/['\u2018\u2019\u201a\u201b]/g, '$&$&');
			const winDst = toRemoteNativePath(dst, 'windows').replace(/['\u2018\u2019\u201a\u201b]/g, '$&$&');
			const ps = `$ErrorActionPreference='Stop'; if (-not (Test-Path -LiteralPath '${winSrc}')) { Write-Output '__AEXUS_ERR__:ENOENT'; exit 2 }; if ((Test-Path -LiteralPath '${winDst}') -and -not $${overwrite ? 'true' : 'false'}) { Write-Output '__AEXUS_ERR__:EEXIST'; exit 3 }; Copy-Item -LiteralPath '${winSrc}' -Destination '${winDst}' -Recurse ${overwrite ? '-Force' : ''}`;
			const res = await this.runSshRaw(target, `powershell -NoProfile -NonInteractive -EncodedCommand ${encodePowerShellScript(ps)}`, { host });
			if (res.code !== 0) {
				this.throwMappedRemoteError(res, target, src);
			}
			return;
		}
		const qs = posixQuote(src);
		const qd = posixQuote(dst);
		const script = [
			`s=${qs}; d=${qd};`,
			`if [ ! -e "$s" ] && [ ! -L "$s" ]; then echo "__AEXUS_ERR__:ENOENT" >&2; exit 2; fi;`,
			`_rs=$(cd -- "$(dirname -- "$s")" 2>/dev/null && printf '%s/%s' "$(pwd -P)" "$(basename -- "$s")" || printf '%s' "$s");`,
			`_rd=$(cd -- "$(dirname -- "$d")" 2>/dev/null && printf '%s/%s' "$(pwd -P)" "$(basename -- "$d")" || printf '%s' "$d");`,
			`if [ -d "$s" ]; then _rs=$(cd -- "$s" 2>/dev/null && pwd -P || printf '%s' "$_rs"); fi;`,
			`if [ -d "$d" ]; then _rd=$(cd -- "$d" 2>/dev/null && pwd -P || printf '%s' "$_rd"); fi;`,
			`_rs="\${_rs%/}"; _rd="\${_rd%/}";`,
			`case "$_rs/" in "$_rd/"*) echo "Cannot copy overlapping paths" >&2; exit 1 ;; esac;`,
			`case "$_rd/" in "$_rs/"*) echo "Cannot copy overlapping paths" >&2; exit 1 ;; esac;`,
			overwrite ? `rm -rf -- "$d";` : `if [ -e "$d" ]; then echo "__AEXUS_ERR__:EEXIST" >&2; exit 3; fi;`,
			`mkdir -p -- "$(dirname -- "$d")" && cp -R -- "$s" "$d"`,
		].join(' ');
		const res = await this.runSshRaw(target, `sh -c ${posixQuote(script)}`, { host });
		if (res.code !== 0) {
			this.throwMappedRemoteError(res, target, src);
		}
	}

	async remoteCrossHostCopy(
		fromAuthority: string,
		fromPath: string,
		toAuthority: string,
		toPath: string,
		overwrite: boolean,
	): Promise<void> {
		if (fromAuthority.trim().toLowerCase() === toAuthority.trim().toLowerCase()) {
			return this.remoteCopy(fromAuthority, fromPath, toPath, overwrite);
		}
		const srcResolved = await this.resolveHostTarget(fromAuthority);
		const dstResolved = await this.resolveHostTarget(toAuthority);
		if (
			srcResolved.target.toLowerCase() === dstResolved.target.toLowerCase()
			|| (srcResolved.host?.hostName && dstResolved.host?.hostName
				&& srcResolved.host.hostName.toLowerCase() === dstResolved.host.hostName.toLowerCase()
				&& (srcResolved.host.port || 22) === (dstResolved.host.port || 22)
				&& (srcResolved.host.user ?? '') === (dstResolved.host.user ?? ''))
		) {
			return this.remoteCopy(srcResolved.target, fromPath, toPath, overwrite);
		}
		this.flushPendingFsBatchesForHost(srcResolved.target);
		this.flushPendingFsBatchesForHost(dstResolved.target);

		const srcNorm = normalizeRemoteProjectPath(fromPath, srcResolved.os);
		const dstNorm = normalizeRemoteProjectPath(toPath, dstResolved.os);
		if (dstNorm === '/' || /^\/?[A-Za-z]:[\\/]?$/.test(dstNorm)) {
			throw new Error(`Refusing to overwrite root path on ${toAuthority}: ${dstNorm}`);
		}
		const srcStat = await this.remoteStat(fromAuthority, srcNorm);

		if (srcStat.type !== 'directory') {
			const bytes = await this.remoteReadFile(fromAuthority, srcNorm);
			await this.remoteWriteFile(toAuthority, dstNorm, bytes, { create: true, overwrite });
			return;
		}

		// Cross-host directory copy via main-process dual-SSH tar streaming pipe (avoids EISDIR & large memory buffers).
		if (srcResolved.os === 'windows' || dstResolved.os === 'windows') {
			throw new Error(`[EISDIR] Cross-host directory tar streaming is currently supported for POSIX hosts (${fromAuthority} -> ${toAuthority})`);
		}

		// Acquire SSH slots in canonical sorted order to prevent deadlocks on opposite-direction concurrent copies.
		const sortedTargets = [srcResolved.target, dstResolved.target].sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()));
		const releaseFirst = await this.acquireHostSshSlot(sortedTargets[0]);
		let releaseSecond: (() => void) | undefined;
		try {
			releaseSecond = sortedTargets[1].toLowerCase() === sortedTargets[0].toLowerCase()
				? undefined
				: await this.acquireHostSshSlot(sortedTargets[1]);

			const muxDir = await this.resolveMuxDir();
			const buildSshArgs = (target: string, host: IAdeCloudHost | undefined, remoteCmd: string): string[] => {
				const args: string[] = [
					'-F', this.effectiveSshConfPath,
					'-T',
					'-o', 'BatchMode=yes',
					'-o', 'ConnectTimeout=8',
				];
				if (muxDir) {
					args.push(
						'-o', 'ControlMaster=auto',
						'-o', `ControlPath=${muxDir}/%C`,
						'-o', 'ControlPersist=1800s',
					);
				}
				if (host?.strictHostKeyChecking === 'yes' || host?.strictHostKeyChecking === 'accept-new' || host?.strictHostKeyChecking === 'no') {
					args.push('-o', `StrictHostKeyChecking=${host.strictHostKeyChecking}`);
				}
				args.push('--', target, remoteCmd);
				return args;
			};

			const qs = posixQuote(srcNorm);
			const qd = posixQuote(dstNorm);
			const srcScript = `s=${qs}; if [ ! -e "$s" ]; then echo "__AEXUS_ERR__:ENOENT" >&2; exit 2; fi; if [ ! -d "$s" ]; then echo "__AEXUS_ERR__:ENOTDIR" >&2; exit 3; fi; tar -cf - -C "$s" .`;
			const dstScript = [
				`d=${qd};`,
				overwrite ? `rm -rf -- "$d";` : `if [ -e "$d" ]; then echo "__AEXUS_ERR__:EEXIST" >&2; exit 3; fi;`,
				`mkdir -p -- "$d" && tar -xf - -C "$d"`,
			].join(' ');

			const env = {
				...stripAgentControlEnv(process.env),
				SSH_ASKPASS_REQUIRE: 'never',
				DISPLAY: '',
			};

			await new Promise<void>((resolve, reject) => {
				if (this.isServiceDisposed) {
					reject(new Error('AdeCloudHostNodeService disposed'));
					return;
				}
				const srcChild = spawn(this.sshExecutable, buildSshArgs(srcResolved.target, srcResolved.host, `sh -c ${posixQuote(srcScript)}`), {
					windowsHide: true,
					stdio: ['ignore', 'pipe', 'pipe'],
					env,
				});
				const dstChild = spawn(this.sshExecutable, buildSshArgs(dstResolved.target, dstResolved.host, `sh -c ${posixQuote(dstScript)}`), {
					windowsHide: true,
					stdio: ['pipe', 'ignore', 'pipe'],
					env,
				});

				let srcStderr = '';
				let dstStderr = '';
				let srcCode: number | null = null;
				let dstCode: number | null = null;
				let settled = false;
				const timeoutMs = 120_000;

				const cleanupOp = () => {
					this.activeSshOps.delete(cancelOnDispose);
					clearTimeout(timer);
				};

				const finishErr = (err: Error) => {
					if (settled) {
						return;
					}
					settled = true;
					cleanupOp();
					try { srcChild.kill('SIGKILL'); } catch { /* ignore */ }
					try { dstChild.kill('SIGKILL'); } catch { /* ignore */ }
					reject(err);
				};

				const cancelOnDispose = () => finishErr(new Error('AdeCloudHostNodeService disposed'));

				const timer = setTimeout(() => {
					finishErr(new Error(`Cross-host tar copy timed out after ${timeoutMs}ms (${fromAuthority}:${srcNorm} -> ${toAuthority}:${dstNorm})`));
				}, timeoutMs);
				(timer as unknown as { unref?: () => void }).unref?.();
				this.activeSshOps.add(cancelOnDispose);

				srcChild.stderr.setEncoding('utf8');
				srcChild.stderr.on('data', (chunk: string) => {
					if (srcStderr.length < 32 * 1024) { srcStderr += chunk; }
				});
				dstChild.stderr.setEncoding('utf8');
				dstChild.stderr.on('data', (chunk: string) => {
					if (dstStderr.length < 32 * 1024) { dstStderr += chunk; }
				});

				dstChild.stdin.on('error', () => { /* ignore EPIPE if dst exits early (e.g. EEXIST) */ });
				srcChild.stdout.on('error', () => { /* ignore pipe error on kill */ });
				srcChild.stdout.pipe(dstChild.stdin);

				srcChild.once('error', err => finishErr(err));
				dstChild.once('error', err => finishErr(err));

				const checkDone = () => {
					if (settled || srcCode === null || dstCode === null) {
						return;
					}
					settled = true;
					cleanupOp();
					if (dstCode !== 0) {
						try {
							this.throwMappedRemoteError({ code: dstCode, stdout: Buffer.alloc(0), stderr: dstStderr.trim() }, dstResolved.target, dstNorm);
						} catch (e) {
							reject(e);
						}
						return;
					}
					if (srcCode !== 0) {
						try {
							this.throwMappedRemoteError({ code: srcCode, stdout: Buffer.alloc(0), stderr: srcStderr.trim() }, srcResolved.target, srcNorm);
						} catch (e) {
							reject(e);
						}
						return;
					}
					resolve();
				};

				srcChild.once('close', code => {
					srcCode = code ?? 1;
					checkDone();
				});
				dstChild.once('close', code => {
					dstCode = code ?? 1;
					if (dstCode !== 0 && srcCode === null) {
						try { srcChild.kill('SIGTERM'); } catch { /* ignore */ }
					}
					checkDone();
				});
			});
		} finally {
			releaseSecond?.();
			releaseFirst();
		}
	}

	async remoteGitStatus(authority: string, projectPath: string): Promise<readonly IAdeRemoteScmStatusEntry[]> {
		const { target, os: hostOs, host } = await this.resolveHostTarget(authority);
		const norm = normalizeRemoteProjectPath(projectPath, hostOs);
		let res: { code: number | null; stdout: Buffer; stderr: string };
		if (hostOs === 'windows') {
			const winPath = toRemoteNativePath(norm, 'windows').replace(/['\u2018\u2019\u201a\u201b]/g, '$&$&');
			const ps = `$utf8=[System.Text.UTF8Encoding]::new($false); [Console]::OutputEncoding=$utf8; $OutputEncoding=$utf8; Set-Location -LiteralPath '${winPath}' -ErrorAction SilentlyContinue; if ($?) { $pfx = (git rev-parse --show-prefix 2>$null | Out-String).Trim(); if ($LASTEXITCODE -eq 0) { [Console]::Out.Write($pfx + [char]0); git status --porcelain=v1 -z -- . 2>$null } }`;
			res = await this.runSshRaw(target, `powershell -NoProfile -NonInteractive -EncodedCommand ${encodePowerShellScript(ps)}`, { timeoutMs: 12_000, host });
		} else {
			const script = `cd -- ${posixQuote(norm)} 2>/dev/null || exit 0; pfx=$(git rev-parse --show-prefix 2>/dev/null) || exit 0; printf '%s\\0' "$pfx"; git status --porcelain=v1 -z -- . 2>/dev/null || true`;
			res = await this.runSshRaw(target, `sh -c ${posixQuote(script)}`, { timeoutMs: 12_000, host });
		}
		if (res.code !== 0 || res.stdout.length === 0) {
			return [];
		}
		const tokens = res.stdout.toString('utf8').split('\0');
		const rawPrefix = (tokens[0] ?? '').replace(/\\/g, '/').replace(/^\/+/, '');
		const subdirPrefix = rawPrefix && !rawPrefix.endsWith('/') ? `${rawPrefix}/` : rawPrefix;
		const items: IAdeRemoteScmStatusEntry[] = [];
		for (let i = 1; i < tokens.length; i++) {
			const entry = tokens[i];
			if (entry.length < 4) {
				continue;
			}
			const x = entry[0];
			const y = entry[1];
			let relPath = entry.slice(3).replace(/\\/g, '/');
			if (x === 'R' || x === 'C') {
				i++; // skip rename source token in -z format
			}
			if (subdirPrefix) {
				if (relPath.startsWith(subdirPrefix)) {
					relPath = relPath.slice(subdirPrefix.length);
				} else {
					continue;
				}
			}
			if (!relPath) {
				continue;
			}
			if (x === '?' || y === '?') {
				items.push({
					relativePath: relPath,
					status: 'U',
					staged: false,
				});
				continue;
			}
			if (x === '!' && y === '!') {
				continue;
			}
			const mapPorcelainCode = (ch: string): IAdeRemoteScmStatusEntry['status'] => {
				if (ch === 'A') {
					return 'A';
				}
				if (ch === 'D') {
					return 'D';
				}
				if (ch === 'R' || ch === 'C') {
					return 'R';
				}
				return 'M';
			};
			if (x !== ' ' && x !== '!') {
				items.push({
					relativePath: relPath,
					status: mapPorcelainCode(x),
					staged: true,
				});
			}
			if (y !== ' ' && y !== '!') {
				items.push({
					relativePath: relPath,
					status: mapPorcelainCode(y),
					staged: false,
				});
			}
		}
		return items;
	}

	async remoteGitShowHead(authority: string, projectPath: string, relativePath: string): Promise<string> {
		const { target, os: hostOs, host } = await this.resolveHostTarget(authority);
		const norm = normalizeRemoteProjectPath(projectPath, hostOs);
		const cleanRel = relativePath.replace(/\\/g, '/').replace(/^(?:\/+|\.\/)+/, '');
		if (hostOs === 'windows') {
			const winPath = toRemoteNativePath(norm, 'windows').replace(/['\u2018\u2019\u201a\u201b]/g, '$&$&');
			const escapedRel = cleanRel.replace(/['\u2018\u2019\u201a\u201b]/g, '$&$&');
			const ps = `$utf8=[System.Text.UTF8Encoding]::new($false); [Console]::OutputEncoding=$utf8; $OutputEncoding=$utf8; Set-Location -LiteralPath '${winPath}' -ErrorAction SilentlyContinue; if ($?) { git show ('HEAD:./' + '${escapedRel}') 2>$null }`;
			const res = await this.runSshRaw(target, `powershell -NoProfile -NonInteractive -EncodedCommand ${encodePowerShellScript(ps)}`, { timeoutMs: 12_000, host });
			return res.stdout.toString('utf8');
		}
		const script = `cd -- ${posixQuote(norm)} && git show ${posixQuote(`HEAD:./${cleanRel}`)} 2>/dev/null || true`;
		const res = await this.runSshRaw(target, `sh -c ${posixQuote(script)}`, { timeoutMs: 12_000, host });
		return res.stdout.toString('utf8');
	}

	private sanitizeRemoteGitRelativePaths(relativePaths: readonly string[]): string[] {
		const out: string[] = [];
		for (const raw of relativePaths) {
			if (typeof raw !== 'string' || /[\x00-\x1f]/.test(raw)) {
				throw new Error(`Invalid remote git path: ${String(raw)}`);
			}
			const norm = raw.replace(/\\/g, '/').replace(/^(?:\/+|\.\/)+/, '').trim();
			if (!norm) {
				continue;
			}
			if (/^[A-Za-z]:/.test(norm) || norm.startsWith('/')) {
				throw new Error(`Remote git path must be repository-relative: ${raw}`);
			}
			const segs = norm.split('/').filter(Boolean);
			if (segs.length === 0 || segs.some(s => s === '..' || s === '.')) {
				throw new Error(`Path traversal rejected in remote git operation: ${raw}`);
			}
			out.push(segs.join('/'));
		}
		return out;
	}

	async remoteGitStage(authority: string, projectPath: string, relativePaths: readonly string[]): Promise<void> {
		const paths = this.sanitizeRemoteGitRelativePaths(relativePaths);
		if (paths.length === 0) {
			return;
		}
		const { target, os: hostOs, host } = await this.resolveHostTarget(authority);
		const norm = normalizeRemoteProjectPath(projectPath, hostOs);
		if (hostOs === 'windows') {
			const winPath = toRemoteNativePath(norm, 'windows').replace(/['\u2018\u2019\u201a\u201b]/g, '$&$&');
			const psPaths = paths.map(p => `'${p.replace(/['\u2018\u2019\u201a\u201b]/g, '$&$&')}'`).join(', ');
			const ps = `$ErrorActionPreference='Stop'; Set-Location -LiteralPath '${winPath}'; git add '--' ${psPaths}`;
			const res = await this.runSshRaw(target, `powershell -NoProfile -NonInteractive -EncodedCommand ${encodePowerShellScript(ps)}`, { timeoutMs: 15_000, host });
			if (res.code !== 0) {
				throw new Error(`git add failed on ${authority}: ${res.stderr.trim() || `exit ${res.code}`}`);
			}
			return;
		}
		const quotedPaths = paths.map(p => posixQuote(p)).join(' ');
		const script = `cd -- ${posixQuote(norm)} && git add -- ${quotedPaths}`;
		const res = await this.runSshRaw(target, `sh -c ${posixQuote(script)}`, { timeoutMs: 15_000, host });
		if (res.code !== 0) {
			throw new Error(`git add failed on ${authority}: ${res.stderr.trim() || `exit ${res.code}`}`);
		}
	}

	async remoteGitUnstage(authority: string, projectPath: string, relativePaths: readonly string[]): Promise<void> {
		const paths = this.sanitizeRemoteGitRelativePaths(relativePaths);
		if (paths.length === 0) {
			return;
		}
		const { target, os: hostOs, host } = await this.resolveHostTarget(authority);
		const norm = normalizeRemoteProjectPath(projectPath, hostOs);
		if (hostOs === 'windows') {
			const winPath = toRemoteNativePath(norm, 'windows').replace(/['\u2018\u2019\u201a\u201b]/g, '$&$&');
			const psPaths = paths.map(p => `'${p.replace(/['\u2018\u2019\u201a\u201b]/g, '$&$&')}'`).join(', ');
			const ps = `$ErrorActionPreference='Stop'; Set-Location -LiteralPath '${winPath}'; $ErrorActionPreference='Continue'; git reset -q HEAD '--' ${psPaths} 2>$null; $rc=$LASTEXITCODE; $ErrorActionPreference='Stop'; if ($rc -ne 0) { git rm --cached -q '--' ${psPaths}; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE } }`;
			const res = await this.runSshRaw(target, `powershell -NoProfile -NonInteractive -EncodedCommand ${encodePowerShellScript(ps)}`, { timeoutMs: 15_000, host });
			if (res.code !== 0) {
				throw new Error(`git unstage failed on ${authority}: ${res.stderr.trim() || `exit ${res.code}`}`);
			}
			return;
		}
		const quotedPaths = paths.map(p => posixQuote(p)).join(' ');
		const script = `cd -- ${posixQuote(norm)} && (git reset -q HEAD -- ${quotedPaths} 2>/dev/null || git rm --cached -q -- ${quotedPaths})`;
		const res = await this.runSshRaw(target, `sh -c ${posixQuote(script)}`, { timeoutMs: 15_000, host });
		if (res.code !== 0) {
			throw new Error(`git unstage failed on ${authority}: ${res.stderr.trim() || `exit ${res.code}`}`);
		}
	}

	async remoteGitDiscard(authority: string, projectPath: string, relativePaths: readonly string[]): Promise<void> {
		const paths = this.sanitizeRemoteGitRelativePaths(relativePaths);
		if (paths.length === 0) {
			return;
		}
		const { target, os: hostOs, host } = await this.resolveHostTarget(authority);
		const norm = normalizeRemoteProjectPath(projectPath, hostOs);
		if (hostOs === 'windows') {
			const winPath = toRemoteNativePath(norm, 'windows').replace(/['\u2018\u2019\u201a\u201b]/g, '$&$&');
			const psPaths = paths.map(p => `'${p.replace(/['\u2018\u2019\u201a\u201b]/g, '$&$&')}'`).join(', ');
			const ps = `$ErrorActionPreference='Stop'; Set-Location -LiteralPath '${winPath}'; $root=[IO.Path]::GetFullPath((Get-Location).Path).TrimEnd('\\'); foreach ($p in @(${psPaths})) { $ErrorActionPreference='Continue'; git ls-files --error-unmatch '--' $p 2>$null | Out-Null; $tracked=($LASTEXITCODE -eq 0); $ErrorActionPreference='Stop'; if ($tracked) { git checkout '--' $p; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE } } else { $full=[IO.Path]::GetFullPath((Join-Path $root ($p -replace '/','\\'))); if (-not $full.StartsWith($root+'\\',[StringComparison]::OrdinalIgnoreCase)) { throw 'Path escapes repository root' }; $anc=[IO.Path]::GetDirectoryName($full); while ($anc -and $anc.Length -gt $root.Length) { if (Test-Path -LiteralPath $anc) { $ai=Get-Item -LiteralPath $anc -Force; if ($ai.LinkType -or (($ai.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0)) { throw 'Ancestor directory is a reparse point' } }; $nextAnc=[IO.Path]::GetDirectoryName($anc); if (-not $nextAnc -or $nextAnc -eq $anc) { break }; $anc=$nextAnc }; if (Test-Path -LiteralPath $full) { $it=Get-Item -LiteralPath $full -Force; if ($it.LinkType -or (($it.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0)) { Remove-Item -LiteralPath $full -Force -ErrorAction SilentlyContinue } else { Remove-Item -LiteralPath $full -Recurse -Force -ErrorAction SilentlyContinue } } } }`;
			const res = await this.runSshRaw(target, `powershell -NoProfile -NonInteractive -EncodedCommand ${encodePowerShellScript(ps)}`, { timeoutMs: 15_000, host });
			if (res.code !== 0) {
				throw new Error(`git discard failed on ${authority}: ${res.stderr.trim() || `exit ${res.code}`}`);
			}
			return;
		}
		const lines = [`set -e`, `cd -- ${posixQuote(norm)}`, `repo_real=$(pwd -P)`];
		for (const p of paths) {
			const qp = posixQuote(p);
			lines.push(`if git ls-files --error-unmatch -- ${qp} >/dev/null 2>&1; then git checkout -- ${qp}; else if [ -L ${qp} ]; then rm -f -- ${qp}; elif [ -e ${qp} ]; then dp=$(dirname -- ${qp}); rp_d=$(cd -- "$dp" && pwd -P); case "$rp_d/" in "$repo_real/"*) rm -rf -- ${qp} ;; *) echo "Path escapes repository root" >&2; exit 4 ;; esac; fi; fi`);
		}
		const res = await this.runSshRaw(target, `sh -c ${posixQuote(lines.join('; '))}`, { timeoutMs: 15_000, host });
		if (res.code !== 0) {
			throw new Error(`git discard failed on ${authority}: ${res.stderr.trim() || `exit ${res.code}`}`);
		}
	}

	async remoteGitCommit(authority: string, projectPath: string, message: string): Promise<string> {
		const trimmed = message.trim();
		if (!trimmed) {
			throw new Error('Commit message must not be empty');
		}
		const { target, os: hostOs, host } = await this.resolveHostTarget(authority);
		const norm = normalizeRemoteProjectPath(projectPath, hostOs);
		const stdinBuf = Buffer.from(message, 'utf8');
		if (hostOs === 'windows') {
			const winPath = toRemoteNativePath(norm, 'windows').replace(/['\u2018\u2019\u201a\u201b]/g, '$&$&');
			const ps = `$ErrorActionPreference='Stop'; Set-Location -LiteralPath '${winPath}'; $msg = [Console]::In.ReadToEnd(); $msg | git commit -F - | Out-Null; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }; git rev-parse HEAD`;
			const res = await this.runSshRaw(target, `powershell -NoProfile -NonInteractive -EncodedCommand ${encodePowerShellScript(ps)}`, { stdin: stdinBuf, timeoutMs: 20_000, host });
			if (res.code !== 0) {
				throw new Error(`git commit failed on ${authority}: ${res.stderr.trim() || res.stdout.toString('utf8').trim() || `exit ${res.code}`}`);
			}
			return res.stdout.toString('utf8').trim().split(/\r?\n/).pop() ?? '';
		}
		const script = `cd -- ${posixQuote(norm)} && git commit -F - >/dev/null && git rev-parse HEAD`;
		const res = await this.runSshRaw(target, `sh -c ${posixQuote(script)}`, { stdin: stdinBuf, timeoutMs: 20_000, host });
		if (res.code !== 0) {
			throw new Error(`git commit failed on ${authority}: ${res.stderr.trim() || res.stdout.toString('utf8').trim() || `exit ${res.code}`}`);
		}
		return res.stdout.toString('utf8').trim().split(/\r?\n/).pop() ?? '';
	}

	async remoteGitClone(authority: string, repoUrl: string, targetDir: string): Promise<string> {
		const trimmedUrl = repoUrl.trim();
		if (!trimmedUrl || trimmedUrl.startsWith('-')) {
			throw new Error('Invalid repository URL');
		}
		const { target, os: hostOs, host } = await this.resolveHostTarget(authority);
		const norm = normalizeRemoteProjectPath(targetDir, hostOs);
		if (hostOs === 'windows') {
			const winPath = toRemoteNativePath(norm, 'windows').replace(/['\u2018\u2019\u201a\u201b]/g, '$&$&');
			const escapedUrl = trimmedUrl.replace(/['\u2018\u2019\u201a\u201b]/g, '$&$&');
			const ps = `$ErrorActionPreference='Stop'; $parent = Split-Path -Parent '${winPath}'; if ($parent -and -not (Test-Path -LiteralPath $parent)) { New-Item -ItemType Directory -Path $parent -Force | Out-Null }; git clone '--' '${escapedUrl}' '${winPath}'`;
			const res = await this.runSshRaw(target, `powershell -NoProfile -NonInteractive -EncodedCommand ${encodePowerShellScript(ps)}`, { timeoutMs: 120_000, host });
			if (res.code !== 0) {
				throw new Error(`git clone failed on ${authority}: ${res.stderr.trim() || `exit ${res.code}`}`);
			}
			return norm;
		}
		const qd = posixQuote(norm);
		const script = `mkdir -p -- "$(dirname -- ${qd})" && git clone -- ${posixQuote(trimmedUrl)} ${qd}`;
		const res = await this.runSshRaw(target, `sh -c ${posixQuote(script)}`, { timeoutMs: 120_000, host });
		if (res.code !== 0) {
			throw new Error(`git clone failed on ${authority}: ${res.stderr.trim() || `exit ${res.code}`}`);
		}
		return norm;
	}

	async remoteGitWorktreeList(authority: string, projectPath: string): Promise<readonly IAdeRemoteGitWorktree[]> {
		const { target, os: hostOs, host } = await this.resolveHostTarget(authority);
		const norm = normalizeRemoteProjectPath(projectPath, hostOs);
		let res: { code: number; stdout: Buffer; stderr: string };
		if (hostOs === 'windows') {
			const winPath = toRemoteNativePath(norm, 'windows').replace(/['\u2018\u2019\u201a\u201b]/g, '$&$&');
			const ps = `Set-Location -LiteralPath '${winPath}' -ErrorAction SilentlyContinue; if ($?) { git worktree list --porcelain 2>$null }`;
			res = await this.runSshRaw(target, `powershell -NoProfile -NonInteractive -EncodedCommand ${encodePowerShellScript(ps)}`, { timeoutMs: 12_000, host });
		} else {
			const script = `cd -- ${posixQuote(norm)} 2>/dev/null && git worktree list --porcelain 2>/dev/null || true`;
			res = await this.runSshRaw(target, `sh -c ${posixQuote(script)}`, { timeoutMs: 12_000, host });
		}
		if (res.code !== 0 || res.stdout.length === 0) {
			return [];
		}
		return parseGitWorktreePorcelain(res.stdout.toString('utf8'), hostOs);
	}

	async remoteGitWorktreeAdd(
		authority: string,
		projectPath: string,
		options: IAdeRemoteGitWorktreeAddOptions,
	): Promise<IAdeRemoteGitWorktree> {
		const { target, os: hostOs, host } = await this.resolveHostTarget(authority);
		const repoNorm = normalizeRemoteProjectPath(projectPath, hostOs);
		const wtNorm = normalizeRemoteProjectPath(options.worktreePath, hostOs);
		const branch = options.branch.trim();
		if (!branch || branch.startsWith('-')) {
			throw new Error(`Invalid worktree branch name: ${branch}`);
		}
		const trimmedBaseRef = options.baseRef?.trim();
		if (trimmedBaseRef && trimmedBaseRef.startsWith('-')) {
			throw new Error(`Invalid worktree baseRef: ${trimmedBaseRef}`);
		}
		const linkDeps = options.linkDependencies !== false;
		const copyEnv = options.copyEnvFiles !== false;
		const createBranch = options.createBranch !== false;

		if (hostOs === 'windows') {
			const winRepo = toRemoteNativePath(repoNorm, 'windows').replace(/['\u2018\u2019\u201a\u201b]/g, '$&$&');
			const winWt = toRemoteNativePath(wtNorm, 'windows').replace(/['\u2018\u2019\u201a\u201b]/g, '$&$&');
			const safeBranch = branch.replace(/['\u2018\u2019\u201a\u201b]/g, '$&$&');
			const safeBase = trimmedBaseRef ? ` '${trimmedBaseRef.replace(/['\u2018\u2019\u201a\u201b]/g, '$&$&')}'` : '';
			const addCmd = createBranch
				? `git worktree add -b '${safeBranch}' '--' '${winWt}'${safeBase}`
				: `git worktree add '--' '${winWt}' '${safeBranch}'`;
			const ps = `$ErrorActionPreference='Stop'; Set-Location -LiteralPath '${winRepo}'; ${addCmd}`;
			const res = await this.runSshRaw(target, `powershell -NoProfile -NonInteractive -EncodedCommand ${encodePowerShellScript(ps)}`, { timeoutMs: 30_000, host });
			if (res.code !== 0) {
				throw new Error(`git worktree add failed on ${authority}: ${res.stderr.trim() || `exit ${res.code}`}`);
			}
			const list = await this.remoteGitWorktreeList(authority, repoNorm);
			return list.find(w => w.path === wtNorm) ?? { path: wtNorm, branch };
		}

		const qRepo = posixQuote(repoNorm);
		const qWt = posixQuote(wtNorm);
		const qBranch = posixQuote(branch);
		const addArgs = createBranch
			? (trimmedBaseRef ? `-b ${qBranch} -- ${qWt} ${posixQuote(trimmedBaseRef)}` : `-b ${qBranch} -- ${qWt}`)
			: `-- ${qWt} ${qBranch}`;
		const scriptLines = [
			'set -e',
			`cd -- ${qRepo}`,
			`mkdir -p -- "$(dirname -- ${qWt})"`,
			`git worktree add ${addArgs}`,
		];
		if (linkDeps) {
			scriptLines.push(
				`for _dep in node_modules .venv target; do`,
				`  if [ -e ${qRepo}"/$_dep" ] && [ ! -e ${qWt}"/$_dep" ] && [ ! -L ${qWt}"/$_dep" ]; then`,
				`    ln -sfn -- ${qRepo}"/$_dep" ${qWt}"/$_dep" || true`,
				`  fi`,
				`done`,
			);
		}
		if (copyEnv) {
			scriptLines.push(
				`for _env in ${qRepo}/.env ${qRepo}/.env.*; do`,
				`  [ -f "$_env" ] || continue`,
				`  _base=$(basename -- "$_env")`,
				`  [ -e ${qWt}"/$_base" ] || cp -p -- "$_env" ${qWt}"/$_base" || true`,
				`done`,
			);
		}
		const res = await this.runSshRaw(target, `sh -c ${posixQuote(scriptLines.join('\n'))}`, { timeoutMs: 30_000, host });
		if (res.code !== 0) {
			throw new Error(`git worktree add failed on ${authority}: ${res.stderr.trim() || `exit ${res.code}`}`);
		}
		const list = await this.remoteGitWorktreeList(authority, repoNorm);
		return list.find(w => w.path === wtNorm) ?? { path: wtNorm, branch };
	}

	async remoteGitWorktreeRemove(authority: string, projectPath: string, worktreePath: string, force = false): Promise<void> {
		const { target, os: hostOs, host } = await this.resolveHostTarget(authority);
		const repoNorm = normalizeRemoteProjectPath(projectPath, hostOs);
		const wtNorm = normalizeRemoteProjectPath(worktreePath, hostOs);
		if (!wtNorm || wtNorm === '/' || wtNorm.toLowerCase() === repoNorm.toLowerCase()) {
			throw new Error(`Refusing to remove main repository or invalid worktree path: ${worktreePath}`);
		}
		if (hostOs === 'windows') {
			const winRepo = toRemoteNativePath(repoNorm, 'windows').replace(/['\u2018\u2019\u201a\u201b]/g, '$&$&');
			const winWt = toRemoteNativePath(wtNorm, 'windows').replace(/['\u2018\u2019\u201a\u201b]/g, '$&$&');
			const forceFlag = force ? ' --force' : '';
			const ps = `$ErrorActionPreference='Stop'; Set-Location -LiteralPath '${winRepo}'; git worktree remove${forceFlag} '--' '${winWt}'`;
			const res = await this.runSshRaw(target, `powershell -NoProfile -NonInteractive -EncodedCommand ${encodePowerShellScript(ps)}`, { timeoutMs: 30_000, host });
			if (res.code !== 0) {
				throw new Error(`git worktree remove failed on ${authority}: ${res.stderr.trim() || `exit ${res.code}`}`);
			}
			return;
		}
		const forceFlag = force ? ' --force' : '';
		const script = `cd -- ${posixQuote(repoNorm)} && git worktree remove${forceFlag} -- ${posixQuote(wtNorm)}`;
		const res = await this.runSshRaw(target, `sh -c ${posixQuote(script)}`, { timeoutMs: 30_000, host });
		if (res.code !== 0) {
			throw new Error(`git worktree remove failed on ${authority}: ${res.stderr.trim() || `exit ${res.code}`}`);
		}
	}

	async remoteGitWorktreePrune(authority: string, projectPath: string): Promise<void> {
		const { target, os: hostOs, host } = await this.resolveHostTarget(authority);
		const norm = normalizeRemoteProjectPath(projectPath, hostOs);
		if (hostOs === 'windows') {
			const winPath = toRemoteNativePath(norm, 'windows').replace(/['\u2018\u2019\u201a\u201b]/g, '$&$&');
			const ps = `$ErrorActionPreference='Stop'; Set-Location -LiteralPath '${winPath}'; git worktree prune`;
			const res = await this.runSshRaw(target, `powershell -NoProfile -NonInteractive -EncodedCommand ${encodePowerShellScript(ps)}`, { timeoutMs: 15_000, host });
			if (res.code !== 0) {
				throw new Error(`git worktree prune failed on ${authority}: ${res.stderr.trim() || `exit ${res.code}`}`);
			}
			return;
		}
		const script = `cd -- ${posixQuote(norm)} && git worktree prune`;
		const res = await this.runSshRaw(target, `sh -c ${posixQuote(script)}`, { timeoutMs: 15_000, host });
		if (res.code !== 0) {
			throw new Error(`git worktree prune failed on ${authority}: ${res.stderr.trim() || `exit ${res.code}`}`);
		}
	}

	async remoteGitWorktreeDiskUsage(authority: string, worktreePath: string): Promise<number> {
		const { target, os: hostOs, host } = await this.resolveHostTarget(authority);
		const norm = normalizeRemoteProjectPath(worktreePath, hostOs);
		if (hostOs === 'windows') {
			const winPath = toRemoteNativePath(norm, 'windows').replace(/['\u2018\u2019\u201a\u201b]/g, '$&$&');
			const ps = `$sum=(Get-ChildItem -LiteralPath '${winPath}' -Recurse -File -Force -ErrorAction SilentlyContinue | Measure-Object -Property Length -Sum).Sum; if ($sum) { [int64]$sum } else { 0 }`;
			const res = await this.runSshRaw(target, `powershell -NoProfile -NonInteractive -EncodedCommand ${encodePowerShellScript(ps)}`, { timeoutMs: 20_000, host });
			const bytes = Number.parseInt(res.stdout.toString('utf8').trim(), 10);
			return Number.isFinite(bytes) && bytes >= 0 ? bytes : 0;
		}
		const script = `du -sk -- ${posixQuote(norm)} 2>/dev/null | awk '{print $1 * 1024}'`;
		const res = await this.runSshRaw(target, `sh -c ${posixQuote(script)}`, { timeoutMs: 20_000, host });
		const bytes = Number.parseInt(res.stdout.toString('utf8').trim(), 10);
		return Number.isFinite(bytes) && bytes >= 0 ? bytes : 0;
	}

	private readonly activePortForwards = new Map<string, {
		readonly authority: string;
		readonly target: string;
		readonly host?: IAdeCloudHost;
		readonly remotePort: number;
		readonly localPort: number;
	}>();

	private async findFreeLocalPort(preferred?: number): Promise<number> {
		const tryPort = (port: number) => new Promise<number | undefined>(resolve => {
			const srv = net.createServer();
			srv.unref();
			srv.once('error', () => resolve(undefined));
			srv.listen(port, '127.0.0.1', () => {
				const addr = srv.address();
				const assigned = typeof addr === 'object' && addr ? addr.port : undefined;
				srv.close(() => resolve(assigned));
			});
		});
		if (preferred && Number.isInteger(preferred) && preferred >= 1024 && preferred <= 65535) {
			const ok = await tryPort(preferred);
			if (ok !== undefined) {
				return ok;
			}
		}
		const ephemeral = await tryPort(0);
		if (ephemeral === undefined) {
			throw new Error('Could not allocate a free local TCP port on 127.0.0.1');
		}
		return ephemeral;
	}

	private async runSshControlCommand(
		target: string,
		muxDir: string,
		controlCmd: 'forward' | 'cancel' | 'check',
		localPort: number,
		remotePort: number,
		host?: IAdeCloudHost,
	): Promise<{ code: number; stderr: string }> {
		const args: string[] = [
			'-F', this.effectiveSshConfPath,
			'-o', 'BatchMode=yes',
			'-o', `ControlPath=${muxDir}/%C`,
			'-O', controlCmd,
		];
		if (controlCmd !== 'check') {
			args.push('-L', `127.0.0.1:${localPort}:127.0.0.1:${remotePort}`);
		}
		if (host?.strictHostKeyChecking === 'yes' || host?.strictHostKeyChecking === 'accept-new' || host?.strictHostKeyChecking === 'no') {
			args.push('-o', `StrictHostKeyChecking=${host.strictHostKeyChecking}`);
		}
		args.push('--', target);
		return new Promise((resolve, reject) => {
			const child = spawn(this.sshExecutable, args, {
				windowsHide: true,
				stdio: ['ignore', 'ignore', 'pipe'],
				env: { ...stripAgentControlEnv(process.env), SSH_ASKPASS_REQUIRE: 'never', DISPLAY: '' },
			});
			let stderr = '';
			child.stderr.setEncoding('utf8');
			child.stderr.on('data', (chunk: string) => { stderr += chunk; });
			const timer = setTimeout(() => {
				try { child.kill('SIGKILL'); } catch { /* ignore */ }
				reject(new Error(`SSH ControlMaster -O ${controlCmd} timed out for ${target}:${remotePort}`));
			}, 8_000);
			if (typeof (timer as { unref?: () => void }).unref === 'function') {
				(timer as { unref?: () => void }).unref!();
			}
			child.once('error', err => { clearTimeout(timer); reject(err); });
			child.once('close', code => { clearTimeout(timer); resolve({ code: code ?? 1, stderr: stderr.trim() }); });
		});
	}

	private readonly inFlightPortForwards = new Map<string, Promise<IAdeRemotePortForwardResult>>();

	async ensureRemotePortForward(
		authority: string,
		remotePort: number,
		preferredLocalPort?: number,
	): Promise<IAdeRemotePortForwardResult> {
		if (!Number.isInteger(remotePort) || remotePort < 1 || remotePort > 65535) {
			throw new Error(`Invalid remote port: ${remotePort}`);
		}
		const { target, host } = await this.resolveHostTarget(authority);
		const key = `${target.trim().toLowerCase()}:${remotePort}`;
		const inflight = this.inFlightPortForwards.get(key);
		if (inflight) {
			return inflight;
		}
		const task = (async (): Promise<IAdeRemotePortForwardResult> => {
			const muxDir = await this.resolveMuxDir();
			if (!muxDir) {
				throw new Error('ControlMaster port forwarding is unavailable on this platform');
			}
			const existing = this.activePortForwards.get(key);
			if (existing) {
				const checkRes = await this.runSshControlCommand(existing.target, muxDir, 'check', existing.localPort, existing.remotePort, existing.host).catch(() => ({ code: 1, stderr: '' }));
				if (checkRes.code === 0) {
					return { authority: existing.authority, remotePort, localPort: existing.localPort, reused: true };
				}
				this.activePortForwards.delete(key);
			}
			const localPort = await this.findFreeLocalPort(preferredLocalPort ?? (remotePort >= 1024 ? remotePort : undefined));
			let res = await this.runSshControlCommand(target, muxDir, 'forward', localPort, remotePort, host);
			if (res.code !== 0) {
				// Warm up the ControlMaster socket once if not yet running, then retry -O forward
				await this.runSshRaw(target, 'true', { timeoutMs: 10_000, host }).catch(() => undefined);
				res = await this.runSshControlCommand(target, muxDir, 'forward', localPort, remotePort, host);
			}
			if (res.code !== 0) {
				throw new Error(`SSH port forward failed for ${authority}:${remotePort} -> 127.0.0.1:${localPort}: ${res.stderr || `exit ${res.code}`}`);
			}
			if (this.isServiceDisposed) {
				void this.runSshControlCommand(target, muxDir, 'cancel', localPort, remotePort, host).catch(() => undefined);
				throw new Error('AdeCloudHostNodeService disposed');
			}
			this.activePortForwards.set(key, { authority, target, host, remotePort, localPort });
			return { authority, remotePort, localPort, reused: false };
		})().finally(() => {
			if (this.inFlightPortForwards.get(key) === task) {
				this.inFlightPortForwards.delete(key);
			}
		});
		this.inFlightPortForwards.set(key, task);
		return task;
	}

	async cancelRemotePortForward(authority: string, remotePort: number): Promise<boolean> {
		const { target } = await this.resolveHostTarget(authority).catch(() => ({ target: authority }));
		const key = `${target.trim().toLowerCase()}:${remotePort}`;
		const existing = this.activePortForwards.get(key) ?? this.activePortForwards.get(`${authority.trim().toLowerCase()}:${remotePort}`);
		if (!existing) {
			return false;
		}
		this.activePortForwards.delete(key);
		this.activePortForwards.delete(`${authority.trim().toLowerCase()}:${remotePort}`);
		const muxDir = await this.resolveMuxDir();
		if (muxDir) {
			await this.runSshControlCommand(existing.target, muxDir, 'cancel', existing.localPort, existing.remotePort, existing.host).catch(() => undefined);
		}
		return true;
	}

	async listRemotePortForwards(authority?: string): Promise<readonly IAdeRemotePortForwardResult[]> {
		const filter = authority?.trim().toLowerCase();
		const out: IAdeRemotePortForwardResult[] = [];
		for (const fwd of this.activePortForwards.values()) {
			if (!filter || fwd.authority.trim().toLowerCase() === filter) {
				out.push({ authority: fwd.authority, remotePort: fwd.remotePort, localPort: fwd.localPort, reused: true });
			}
		}
		return out;
	}

	async remoteIsPidAlive(authority: string, pid: number): Promise<boolean> {
		if (!Number.isInteger(pid) || pid <= 0) {
			return false;
		}
		const { target, os: hostOs, host } = await this.resolveHostTarget(authority);
		const cmd = hostOs === 'windows'
			? `powershell -NoProfile -NonInteractive -EncodedCommand ${encodePowerShellScript(`if (Get-Process -Id ${pid} -ErrorAction SilentlyContinue) { 'ALIVE' } else { 'DEAD' }`)}`
			: `sh -c ${posixQuote(`kill -0 ${pid} 2>/dev/null && printf ALIVE || printf DEAD`)}`;
		const res = await this.runSshRaw(target, cmd, { timeoutMs: 10_000, host });
		const out = res.stdout.toString('utf8').trim();
		if (res.code === 0 && out === 'ALIVE') {
			return true;
		}
		if (res.code === 0 && out === 'DEAD') {
			return false;
		}
		throw new Error(`Remote PID probe failed on ${authority} (exit ${res.code}): ${res.stderr.trim() || out || 'empty stdout'}`);
	}

	async remoteCheckPersistentSessions(
		authority: string,
		idPrefix: string,
	): Promise<{ readonly aliveCount: number; readonly exitedCodes: readonly number[] } | undefined> {
		const safePrefix = idPrefix.trim().replace(/[^A-Za-z0-9_.-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 64);
		if (safePrefix.length < 4) {
			return undefined;
		}
		const { target, os: hostOs, host } = await this.resolveHostTarget(authority);
		if (hostOs === 'windows') {
			return undefined;
		}
		const script = [
			`_aex_base="\${AEXUS_REMOTE_SESSION_DIR:-$HOME/.aexus-code/remote-sessions}"`,
			`[ -d "$_aex_base" ] || { printf 'NONE\\n'; exit 0; }`,
			`for _d in "$_aex_base/${safePrefix}" "$_aex_base/${safePrefix}"-*; do`,
			`  [ -d "$_d" ] || continue`,
			`  _pid=""`,
			`  _rc=""`,
			`  [ -f "$_d/agent.pid" ] && _pid=$(tr -d ' \\t\\r\\n' < "$_d/agent.pid" 2>/dev/null || true)`,
			`  [ -f "$_d/exit.code" ] && _rc=$(tr -d ' \\t\\r\\n' < "$_d/exit.code" 2>/dev/null || true)`,
			`  if [ -n "$_pid" ] && kill -0 "$_pid" 2>/dev/null; then`,
			`    printf 'ALIVE\\t%s\\n' "$_pid"`,
			`  elif [ -n "$_rc" ]; then`,
			`    printf 'EXITED\\t%s\\n' "$_rc"`,
			`  else`,
			`    printf 'DEAD\\t\\n'`,
			`  fi`,
			`done`,
		].join('\n');
		const res = await this.runSshRaw(target, `sh -c ${posixQuote(script)}`, { timeoutMs: 8_000, host });
		if (res.code !== 0) {
			throw new Error(`Remote persistent session probe failed on ${authority} (exit ${res.code}): ${res.stderr.trim()}`);
		}
		let aliveCount = 0;
		const exitedCodes: number[] = [];
		for (const line of res.stdout.toString('utf8').split(/\r?\n/)) {
			const trimmed = line.trim();
			if (!trimmed || trimmed === 'NONE') {
				continue;
			}
			const [kind, val] = trimmed.split('\t');
			if (kind === 'ALIVE') {
				aliveCount++;
			} else if (kind === 'EXITED' && val && /^-?\d+$/.test(val)) {
				exitedCodes.push(Number.parseInt(val, 10));
			}
		}
		return { aliveCount, exitedCodes };
	}

	/**
	 * Executes ALL Watchdog probes targeting a single SSH Cloud Host (`pids`, `filePaths`, `gitPaths`,
	 * `persistentPrefixes`, `checkGpu`, plus the remote host's own wall-clock `remoteNowMs`) in ONE
	 * single multiplexed SSH invocation per tick — eliminating per-token/per-trigger SSH storms.
	 */
	async remoteBatchProbe(
		authority: string,
		spec: IAdeRemoteBatchProbeSpec,
	): Promise<IAdeRemoteBatchProbeResult> {
		const pids = Array.from(new Set((spec.pids ?? []).filter(p => Number.isInteger(p) && p > 0)));
		const filePaths = Array.from(new Set((spec.filePaths ?? []).map(p => p.trim()).filter(Boolean)));
		const gitPaths = Array.from(new Set((spec.gitPaths ?? []).map(p => p.trim()).filter(Boolean)));
		const persistentPrefixEntries: Array<{ readonly raw: string; readonly safe: string }> = [];
		const seenPersistentRaw = new Set<string>();
		for (const raw of spec.persistentPrefixes ?? []) {
			const trimmed = raw.trim();
			if (!trimmed || seenPersistentRaw.has(trimmed)) {
				continue;
			}
			const safe = trimmed.replace(/[^A-Za-z0-9_.-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 64);
			if (safe.length >= 4) {
				seenPersistentRaw.add(trimmed);
				persistentPrefixEntries.push({ raw: trimmed, safe });
			}
		}
		const checkGpu = Boolean(spec.checkGpu);
		const checkPorts = Boolean(spec.checkPorts);

		const pidAlive: Record<number, boolean> = {};
		const fileMtime: Record<string, number | undefined> = {};
		const gitHead: Record<string, string | undefined> = {};
		const persistentSessions: Record<string, { aliveCount: number; exitedCodes: number[] }> = {};
		let remoteNowMs: number | undefined;
		let gpuUtilPct: number | undefined;

		if (pids.length === 0 && filePaths.length === 0 && gitPaths.length === 0 && persistentPrefixEntries.length === 0 && !checkGpu && !checkPorts) {
			return { pidAlive, fileMtime, gitHead, persistentSessions };
		}

		const { target, os: hostOs, host } = await this.resolveHostTarget(authority);
		if (hostOs === 'windows') {
			const psLines: string[] = [
				`$ErrorActionPreference='SilentlyContinue'`,
				`Write-Output ('NOW' + [char]9 + [int64]([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()))`,
			];
			for (const pid of pids) {
				psLines.push(`if (Get-Process -Id ${pid} -ErrorAction SilentlyContinue) { Write-Output ('PID' + [char]9 + '${pid}' + [char]9 + 'ALIVE') } else { Write-Output ('PID' + [char]9 + '${pid}' + [char]9 + 'DEAD') }`);
			}
			for (let i = 0; i < filePaths.length; i++) {
				const winP = toRemoteNativePath(normalizeRemoteProjectPath(filePaths[i], 'windows'), 'windows').replace(/['\u2018\u2019\u201a\u201b]/g, '$&$&');
				psLines.push(`if (Test-Path -LiteralPath '${winP}') { $it=Get-Item -LiteralPath '${winP}' -Force; $sz=if ($it.PSIsContainer) { 0 } else { [int64]$it.Length }; Write-Output ('FILE' + [char]9 + '${i}' + [char]9 + [int64]([DateTimeOffset]$it.LastWriteTimeUtc).ToUnixTimeMilliseconds() + ':' + $sz) } else { Write-Output ('FILE' + [char]9 + '${i}' + [char]9 + 'MISSING') }`);
			}
			for (let i = 0; i < gitPaths.length; i++) {
				const winG = toRemoteNativePath(normalizeRemoteProjectPath(gitPaths[i], 'windows'), 'windows').replace(/['\u2018\u2019\u201a\u201b]/g, '$&$&');
				psLines.push(`$sha=(git -C '${winG}' rev-parse HEAD 2>$null | Out-String).Trim(); if ($sha) { Write-Output ('GIT' + [char]9 + '${i}' + [char]9 + $sha) }`);
			}
			if (checkGpu) {
				psLines.push(`$g=(nvidia-smi --query-gpu=utilization.gpu --format=csv,noheader,nounits 2>$null | Out-String); foreach ($l in ($g -split '\\r?\\n')) { $t=$l.Trim(); if ($t) { Write-Output ('GPU' + [char]9 + $t) } }`);
			}
			if (checkPorts) {
				psLines.push(`Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue | Select-Object -ExpandProperty LocalPort -Unique | ForEach-Object { Write-Output ('PORT' + [char]9 + $_) }`);
			}
			psLines.push('exit 0');
			const res = await this.runSshRaw(target, `powershell -NoProfile -NonInteractive -EncodedCommand ${encodePowerShellScript(psLines.join('; '))}`, { timeoutMs: 10_000, host });
			if (res.code !== 0) {
				throw new Error(`Remote batch probe failed on ${authority} (exit ${res.code}): ${res.stderr.trim()}`);
			}
			const fileSignature: Record<string, string | undefined> = {};
			const gpuVals: number[] = [];
			const portSet = new Set<number>();
			for (const rawLine of res.stdout.toString('utf8').split(/\r?\n/)) {
				const parts = rawLine.trim().split('\t');
				if (parts[0] === 'NOW' && /^\d+$/.test(parts[1] ?? '')) {
					remoteNowMs = Number.parseInt(parts[1], 10);
				} else if (parts[0] === 'PID' && /^\d+$/.test(parts[1] ?? '')) {
					pidAlive[Number.parseInt(parts[1], 10)] = parts[2] === 'ALIVE';
				} else if (parts[0] === 'FILE' && /^\d+$/.test(parts[1] ?? '')) {
					const idx = Number.parseInt(parts[1], 10);
					const fp = filePaths[idx];
					const rawField = parts[2] ?? '';
					if (fp && rawField && rawField !== 'MISSING') {
						const fieldParts = rawField.split(':');
						const ms = /^\d+$/.test(fieldParts[0] ?? '') ? Number.parseInt(fieldParts[0], 10) : undefined;
						fileMtime[fp] = ms;
						if (ms !== undefined) {
							const sizePart = fieldParts[1] && /^\d+$/.test(fieldParts[1]) ? fieldParts[1] : undefined;
							fileSignature[fp] = sizePart !== undefined ? `${ms}:${sizePart}` : `${ms}`;
						}
					}
				} else if (parts[0] === 'GIT' && /^\d+$/.test(parts[1] ?? '')) {
					const idx = Number.parseInt(parts[1], 10);
					const gp = gitPaths[idx];
					if (gp && parts[2] && /^[0-9a-f]{7,64}$/i.test(parts[2])) {
						gitHead[gp] = parts[2];
					}
				} else if (parts[0] === 'GPU' && parts[1]) {
					const v = Number.parseFloat(parts[1]);
					if (Number.isFinite(v)) { gpuVals.push(v); }
				} else if (parts[0] === 'PORT' && /^\d+$/.test(parts[1] ?? '')) {
					const p = Number.parseInt(parts[1], 10);
					if (p >= 1 && p <= 65535) { portSet.add(p); }
				}
			}
			if (gpuVals.length > 0) {
				gpuUtilPct = Math.max(...gpuVals);
			}
			const listeningPorts = checkPorts ? [...portSet].sort((a, b) => a - b) : undefined;
			return {
				...(remoteNowMs !== undefined ? { remoteNowMs } : {}),
				pidAlive,
				fileMtime,
				fileSignature,
				gitHead,
				persistentSessions,
				...(gpuUtilPct !== undefined ? { gpuUtilPct } : {}),
				...(listeningPorts !== undefined ? { listeningPorts } : {}),
			};
		}

		// POSIX single-SSH batch probe
		const lines: string[] = [
			`printf 'NOW\\t%s\\n' "$(date +%s 2>/dev/null || echo 0)"`,
		];
		for (const pid of pids) {
			lines.push(`if kill -0 ${pid} 2>/dev/null; then printf 'PID\\t${pid}\\tALIVE\\n'; else printf 'PID\\t${pid}\\tDEAD\\n'; fi`);
		}
		for (let i = 0; i < filePaths.length; i++) {
			const q = posixQuote(normalizeRemoteProjectPath(filePaths[i], hostOs));
			lines.push(`_f=${q}; if [ -e "$_f" ] || [ -L "$_f" ]; then _m=$(stat -c "%.3Y:%s:%i" "$_f" 2>/dev/null || stat -c "%Y:%s:%i" "$_f" 2>/dev/null || stat -f "%Fm:%z:%i" "$_f" 2>/dev/null || stat -f "%m:%z:%i" "$_f" 2>/dev/null || echo MISSING); printf 'FILE\\t${i}\\t%s\\n' "$_m"; else printf 'FILE\\t${i}\\tMISSING\\n'; fi`);
		}
		for (let i = 0; i < gitPaths.length; i++) {
			const q = posixQuote(normalizeRemoteProjectPath(gitPaths[i], hostOs));
			lines.push(`_g=$(cd -- ${q} 2>/dev/null && git rev-parse HEAD 2>/dev/null || true); if [ -n "$_g" ]; then printf 'GIT\\t${i}\\t%s\\n' "$_g"; fi`);
		}
		if (persistentPrefixEntries.length > 0) {
			lines.push(`_aex_base="\${AEXUS_REMOTE_SESSION_DIR:-$HOME/.aexus-code/remote-sessions}"`);
			for (let i = 0; i < persistentPrefixEntries.length; i++) {
				const { raw, safe } = persistentPrefixEntries[i];
				persistentSessions[raw] = { aliveCount: 0, exitedCodes: [] };
				lines.push(
					`if [ -d "$_aex_base" ]; then`,
					`  for _d in "$_aex_base/${safe}" "$_aex_base/${safe}"-*; do`,
					`    [ -d "$_d" ] || continue`,
					`    _sp=""; _sr=""`,
					`    [ -f "$_d/agent.pid" ] && _sp=$(tr -d ' \\t\\r\\n' < "$_d/agent.pid" 2>/dev/null || true)`,
					`    [ -f "$_d/exit.code" ] && _sr=$(tr -d ' \\t\\r\\n' < "$_d/exit.code" 2>/dev/null || true)`,
					`    if [ -n "$_sp" ] && kill -0 "$_sp" 2>/dev/null; then printf 'SESS\\t${i}\\tALIVE\\n'; elif [ -n "$_sr" ]; then printf 'SESS\\t${i}\\tEXITED\\t%s\\n' "$_sr"; fi`,
					`  done`,
					`fi`,
				);
			}
		}
		if (checkGpu) {
			lines.push(`for _u in $(nvidia-smi --query-gpu=utilization.gpu --format=csv,noheader,nounits 2>/dev/null || true); do printf 'GPU\\t%s\\n' "$_u"; done`);
		}
		if (checkPorts) {
			lines.push(`_ports=$(if command -v ss >/dev/null 2>&1; then ss -lntH 2>/dev/null | awk '{print $4}'; elif command -v lsof >/dev/null 2>&1; then lsof -iTCP -sTCP:LISTEN -P -n 2>/dev/null | awk 'NR>1{print $9}'; else netstat -lnt 2>/dev/null | awk 'NR>2{print $4}'; fi | sed -n 's/.*[:.]\\([0-9][0-9]*\\)$/\\1/p' | sort -nu); for _p in $_ports; do printf 'PORT\\t%s\\n' "$_p"; done`);
		}
		lines.push('exit 0');
		const res = await this.runSshRaw(target, `sh -c ${posixQuote(lines.join('\n'))}`, { timeoutMs: 10_000, host });
		if (res.code !== 0) {
			throw new Error(`Remote batch probe failed on ${authority} (exit ${res.code}): ${res.stderr.trim()}`);
		}
		const fileSignature: Record<string, string | undefined> = {};
		const gpuVals: number[] = [];
		const portSet = new Set<number>();
		for (const rawLine of res.stdout.toString('utf8').split(/\r?\n/)) {
			const parts = rawLine.trim().split('\t');
			if (parts[0] === 'NOW' && /^\d+$/.test(parts[1] ?? '')) {
				const sec = Number.parseInt(parts[1], 10);
				if (sec > 0) { remoteNowMs = sec * 1000; }
			} else if (parts[0] === 'PID' && /^\d+$/.test(parts[1] ?? '')) {
				pidAlive[Number.parseInt(parts[1], 10)] = parts[2] === 'ALIVE';
			} else if (parts[0] === 'FILE' && /^\d+$/.test(parts[1] ?? '')) {
				const idx = Number.parseInt(parts[1], 10);
				const fp = filePaths[idx];
				const rawField = parts[2] ?? '';
				if (fp && rawField && rawField !== 'MISSING') {
					const fieldParts = rawField.split(':');
					const rawSec = fieldParts[0] ?? '';
					const parsedSec = /^\d+(?:\.\d+)?$/.test(rawSec) ? Number.parseFloat(rawSec) : 0;
					const ms = parsedSec > 0 ? Math.round(parsedSec * 1000) : undefined;
					fileMtime[fp] = ms;
					if (ms !== undefined) {
						const sizePart = fieldParts[1] && /^\d+$/.test(fieldParts[1]) ? fieldParts[1] : undefined;
						const inoPart = fieldParts[2] && /^\d+$/.test(fieldParts[2]) ? fieldParts[2] : undefined;
						fileSignature[fp] = sizePart !== undefined
							? (inoPart !== undefined ? `${ms}:${sizePart}:${inoPart}` : `${ms}:${sizePart}`)
							: `${ms}`;
					}
				}
			} else if (parts[0] === 'GIT' && /^\d+$/.test(parts[1] ?? '')) {
				const idx = Number.parseInt(parts[1], 10);
				const gp = gitPaths[idx];
				if (gp && parts[2] && /^[0-9a-f]{7,64}$/i.test(parts[2])) {
					gitHead[gp] = parts[2];
				}
			} else if (parts[0] === 'SESS' && /^\d+$/.test(parts[1] ?? '')) {
				const idx = Number.parseInt(parts[1], 10);
				const entry = persistentPrefixEntries[idx];
				const rec = entry ? persistentSessions[entry.raw] : undefined;
				if (rec) {
					if (parts[2] === 'ALIVE') {
						rec.aliveCount++;
					} else if (parts[2] === 'EXITED' && parts[3] && /^-?\d+$/.test(parts[3])) {
						rec.exitedCodes.push(Number.parseInt(parts[3], 10));
					}
				}
			} else if (parts[0] === 'GPU' && parts[1]) {
				const v = Number.parseFloat(parts[1]);
				if (Number.isFinite(v)) { gpuVals.push(v); }
			} else if (parts[0] === 'PORT' && /^\d+$/.test(parts[1] ?? '')) {
				const p = Number.parseInt(parts[1], 10);
				if (p >= 1 && p <= 65535) { portSet.add(p); }
			}
		}
		if (gpuVals.length > 0) {
			gpuUtilPct = Math.max(...gpuVals);
		}
		const listeningPorts = checkPorts ? [...portSet].sort((a, b) => a - b) : undefined;
		return {
			...(remoteNowMs !== undefined ? { remoteNowMs } : {}),
			pidAlive,
			fileMtime,
			fileSignature,
			gitHead,
			persistentSessions,
			...(gpuUtilPct !== undefined ? { gpuUtilPct } : {}),
			...(listeningPorts !== undefined ? { listeningPorts } : {}),
		};
	}

	async remoteFileStatMtime(authority: string, remotePath: string): Promise<number | undefined> {
		try {
			const stat = await this.remoteStat(authority, remotePath);
			return stat.mtime;
		} catch {
			return undefined;
		}
	}

	async remoteFileStatSignature(authority: string, remotePath: string): Promise<string | undefined> {
		const trimmed = remotePath.trim();
		if (!trimmed) {
			return undefined;
		}
		try {
			const batch = await this.remoteBatchProbe(authority, { filePaths: [trimmed] });
			return batch.fileSignature?.[trimmed];
		} catch {
			return undefined;
		}
	}

	async remoteGitHeadCommit(authority: string, projectPath: string): Promise<string | undefined> {
		const { target, os: hostOs, host } = await this.resolveHostTarget(authority);
		const norm = normalizeRemoteProjectPath(projectPath, hostOs);
		if (hostOs === 'windows') {
			const winPath = toRemoteNativePath(norm, 'windows').replace(/['\u2018\u2019\u201a\u201b]/g, '$&$&');
			const ps = `Set-Location -LiteralPath '${winPath}' -ErrorAction SilentlyContinue; if ($?) { git rev-parse HEAD 2>$null }`;
			const res = await this.runSshRaw(target, `powershell -NoProfile -NonInteractive -EncodedCommand ${encodePowerShellScript(ps)}`, { timeoutMs: 10_000, host });
			const sha = res.stdout.toString('utf8').trim();
			return res.code === 0 && /^[0-9a-f]{7,64}$/i.test(sha) ? sha : undefined;
		}
		const script = `cd -- ${posixQuote(norm)} && git rev-parse HEAD 2>/dev/null`;
		const res = await this.runSshRaw(target, `sh -c ${posixQuote(script)}`, { timeoutMs: 10_000, host });
		const sha = res.stdout.toString('utf8').trim();
		return res.code === 0 && /^[0-9a-f]{7,64}$/i.test(sha) ? sha : undefined;
	}

	async remoteGpuUtilizationPct(authority: string): Promise<number | undefined> {
		try {
			const batch = await this.remoteBatchProbe(authority, { checkGpu: true });
			return batch.gpuUtilPct;
		} catch {
			return undefined;
		}
	}

	async remoteExecCommand(
		authority: string,
		options: {
			readonly command: string;
			readonly cwd?: string;
			readonly timeoutMs?: number;
			readonly maxOutputChars?: number;
		},
	): Promise<{
		readonly exitCode: number;
		readonly outputTail: string;
		readonly timedOut: boolean;
		readonly durationMs: number;
		readonly error?: string;
	}> {
		const startedAt = Date.now();
		const timeoutMs = Math.max(1_000, Math.min(300_000, Math.round(options.timeoutMs ?? 120_000)));
		const maxOutputChars = Math.max(256, Math.min(262_144, Math.round(options.maxOutputChars ?? 2_400)));
		const { target, os: hostOs, host } = await this.resolveHostTarget(authority);
		const trimmedCmd = options.command.trim();
		const remoteCwd = options.cwd?.trim() ? normalizeRemoteProjectPath(options.cwd.trim(), hostOs) : undefined;

		let remoteScript: string;
		if (hostOs === 'windows') {
			const cdPrefix = remoteCwd
				? `Set-Location -LiteralPath '${toRemoteNativePath(remoteCwd, 'windows').replace(/['\u2018\u2019\u201a\u201b]/g, '$&$&')}'; if (-not $?) { exit 1 }; `
				: '';
			const ps = `$utf8=[System.Text.UTF8Encoding]::new($false); [Console]::OutputEncoding=$utf8; $OutputEncoding=$utf8; ${cdPrefix}${trimmedCmd}`;
			remoteScript = `powershell -NoProfile -NonInteractive -EncodedCommand ${encodePowerShellScript(ps)}`;
		} else {
			const script = remoteCwd
				? `cd -- ${posixQuote(remoteCwd)} && ${trimmedCmd}`
				: trimmedCmd;
			remoteScript = `sh -lc ${posixQuote(script)}`;
		}

		try {
			const res = await this.runSshRaw(target, remoteScript, { timeoutMs, host });
			const durationMs = Math.max(0, Date.now() - startedAt);
			const combined = [res.stdout.toString('utf8').trimEnd(), res.stderr.trimEnd()].filter(Boolean).join('\n');
			const outputTail = combined.length > maxOutputChars
				? `…[truncated ${combined.length - maxOutputChars} chars]\n${combined.slice(combined.length - maxOutputChars)}`
				: combined;
			return {
				exitCode: res.code,
				outputTail,
				timedOut: false,
				durationMs,
			};
		} catch (err) {
			const durationMs = Math.max(0, Date.now() - startedAt);
			const msg = err instanceof Error ? err.message : String(err);
			const timedOut = /timed out/i.test(msg);
			return {
				exitCode: timedOut ? 124 : 1,
				outputTail: msg.slice(0, maxOutputChars),
				timedOut,
				durationMs,
				error: msg,
			};
		}
	}
}
