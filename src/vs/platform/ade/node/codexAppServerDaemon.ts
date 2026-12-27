/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { execFile, spawn } from 'child_process';
import * as crypto from 'crypto';
import { constants as fsConstants, promises as fs } from 'fs';
import * as net from 'net';
import * as os from 'os';
import * as path from '../../../base/common/path.js';
import { isMacintosh, isWindows } from '../../../base/common/platform.js';
import { InstantiationType, registerSingleton } from '../../instantiation/common/extensions.js';
import { createDecorator } from '../../instantiation/common/instantiation.js';
import { ILogService } from '../../log/common/log.js';

export interface ICodexAppServerState {
	readonly version: 1;
	readonly pid: number;
	readonly socketPath: string;
	readonly tokenFile: string;
	readonly binaryPath: string;
	readonly codexHome: string;
	readonly startedAt: number;
}

export const ICodexAppServerDaemonService = createDecorator<ICodexAppServerDaemonService>('codexAppServerDaemonService');

export interface ICodexAppServerDaemonService {
	readonly _serviceBrand: undefined;
	ensureRunning(baseEnv?: NodeJS.ProcessEnv): Promise<ICodexAppServerState | undefined>;
	getCurrentState(): ICodexAppServerState | undefined;
}

const STARTUP_TIMEOUT_MS = 10_000;
const PROBE_TIMEOUT_MS = 1_500;
const MAX_DAEMON_LOG_BYTES = 10 * 1024 * 1024;
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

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
	'AEXUS_CODEX_DAEMON_SOCK',
	'AEXUS_CODEX_DAEMON_TOKEN_FILE',
	'AEXUS_CODEX_PROXY_SCRIPT',
	'AEXUS_CODEX_REAL_BIN',
] as const;

function isProcessAlive(pid: number): boolean {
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

async function isExecutable(filePath: string): Promise<boolean> {
	try {
		await fs.access(filePath, fsConstants.X_OK);
		return true;
	} catch {
		return false;
	}
}

function compareSemverDesc(a: string, b: string): number {
	const parse = (v: string) => v.split(/[^0-9]+/).filter(Boolean).map(n => Number(n));
	const pa = parse(a);
	const pb = parse(b);
	const len = Math.max(pa.length, pb.length);
	for (let i = 0; i < len; i++) {
		const da = pa[i] ?? 0;
		const db = pb[i] ?? 0;
		if (da !== db) {
			return db - da;
		}
	}
	return b.localeCompare(a);
}

function platformCodexBinSubdir(): string | undefined {
	if (isMacintosh) {
		return process.arch === 'arm64' ? 'macos-aarch64' : 'macos-x86_64';
	}
	if (!isWindows) {
		return process.arch === 'arm64' ? 'linux-aarch64' : 'linux-x86_64';
	}
	return undefined;
}

export async function resolveCodexBinary(env: NodeJS.ProcessEnv = process.env): Promise<string | undefined> {
	if (isWindows) {
		return undefined;
	}
	const subdir = platformCodexBinSubdir();
	if (subdir) {
		const extRoots = [
			path.join(os.homedir(), '.aexus-code', 'extensions'),
			path.join(os.homedir(), '.vscode', 'extensions'),
		];
		for (const extRoot of extRoots) {
			try {
				const entries = await fs.readdir(extRoot, { withFileTypes: true });
				const candidates = entries
					.filter(e => e.isDirectory() && e.name.startsWith('openai.chatgpt-'))
					.map(e => ({ name: e.name, version: e.name.slice('openai.chatgpt-'.length) }))
					.sort((a, b) => compareSemverDesc(a.version, b.version));
				for (const item of candidates) {
					const bin = path.join(extRoot, item.name, 'bin', subdir, 'codex');
					if (await isExecutable(bin)) {
						return bin;
					}
				}
			} catch {
				// Extension directory may not exist.
			}
		}
	}
	const pathDirs = (env.PATH || '').split(path.delimiter).filter(Boolean);
	for (const dir of pathDirs) {
		const candidate = path.join(dir, 'codex');
		if (await isExecutable(candidate)) {
			return candidate;
		}
	}
	return undefined;
}

export async function supportsCodexWsUnixDaemon(binaryPath: string): Promise<boolean> {
	return new Promise<boolean>(resolve => {
		execFile(binaryPath, ['app-server', '--help'], { timeout: 4000, windowsHide: true }, (_err, stdout, stderr) => {
			const text = `${stdout ?? ''}\n${stderr ?? ''}`;
			resolve(text.includes('--listen') && text.includes('--ws-auth'));
		});
	});
}

export async function probeUnixSocket(socketPath: string, timeoutMs = PROBE_TIMEOUT_MS): Promise<boolean> {
	return new Promise<boolean>(resolve => {
		let settled = false;
		const finish = (ok: boolean) => {
			if (!settled) {
				settled = true;
				socket.destroy();
				resolve(ok);
			}
		};
		const socket = net.createConnection({ path: socketPath });
		socket.setTimeout(timeoutMs, () => finish(false));
		socket.once('connect', () => finish(true));
		socket.once('error', () => finish(false));
	});
}

function encodeClientFrame(opcode: number, payloadInput: Buffer | string): Buffer {
	const payload = Buffer.isBuffer(payloadInput) ? payloadInput : Buffer.from(payloadInput, 'utf8');
	const len = payload.length;
	const mask = crypto.randomBytes(4);
	let header: Buffer;
	const firstByte = 0x80 | (opcode & 0x0f);
	if (len < 126) {
		header = Buffer.alloc(2);
		header[0] = firstByte;
		header[1] = 0x80 | len;
	} else if (len < 65536) {
		header = Buffer.alloc(4);
		header[0] = firstByte;
		header[1] = 0x80 | 126;
		header.writeUInt16BE(len, 2);
	} else {
		header = Buffer.alloc(10);
		header[0] = firstByte;
		header[1] = 0x80 | 127;
		header.writeBigUInt64BE(BigInt(len), 2);
	}
	const masked = Buffer.allocUnsafe(len);
	for (let i = 0; i < len; i++) {
		masked[i] = payload[i] ^ mask[i & 3];
	}
	return Buffer.concat([header, mask, masked]);
}

function encodeClientTextFrame(text: string): Buffer {
	return encodeClientFrame(0x1, text);
}

export async function probeCodexDaemonActiveThreads(socketPath: string, tokenFile: string, timeoutMs = 2500): Promise<boolean> {
	let token = '';
	try {
		token = (await fs.readFile(tokenFile, 'utf8')).trim();
	} catch {
		return true; // Fail safe: assume busy if token unreadable.
	}
	if (!token) {
		return true;
	}
	const http = await import('http');
	return new Promise<boolean>(resolve => {
		let settled = false;
		let rawSocket: net.Socket | undefined;
		const finish = (busy: boolean) => {
			if (!settled) {
				settled = true;
				clearTimeout(timer);
				rawSocket?.destroy();
				resolve(busy);
			}
		};
		const timer = setTimeout(() => finish(true), timeoutMs);
		(timer as unknown as NodeJS.Timeout).unref?.();

		const key = crypto.randomBytes(16).toString('base64');
		const expectedAccept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
		const req = http.request({
			socketPath,
			path: '/',
			method: 'GET',
			headers: {
				Host: 'localhost',
				Connection: 'Upgrade',
				Upgrade: 'websocket',
				'Sec-WebSocket-Key': key,
				'Sec-WebSocket-Version': '13',
				Authorization: `Bearer ${token}`,
			},
		});
		req.on('error', () => finish(true));
		req.on('response', res => {
			res.resume();
			finish(true);
		});
		req.on('upgrade', (res, socket, head) => {
			rawSocket = socket;
			if (res.headers['sec-websocket-accept'] !== expectedAccept) {
				finish(true);
				return;
			}
			let buf = head.length ? Buffer.from(head) : Buffer.alloc(0);
			let fragOpcode = 0;
			let fragChunks: Buffer[] = [];
			const handleMessage = (text: string) => {
				try {
					const msg = JSON.parse(text) as { id?: number; result?: { data?: Array<{ status?: { type?: string } }> } };
					if (msg.id === 1) {
						socket.write(encodeClientTextFrame(JSON.stringify({ jsonrpc: '2.0', method: 'initialized' })));
						socket.write(encodeClientTextFrame(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'thread/list', params: { limit: 100 } })));
					} else if (msg.id === 2) {
						const threads = msg.result?.data;
						if (!Array.isArray(threads)) {
							finish(true);
							return;
						}
						const active = threads.some(t => t?.status?.type === 'active');
						finish(active);
					}
				} catch {
					// Ignore non-JSON or unrelated notifications.
				}
			};
			const processBuffer = () => {
				while (buf.length >= 2) {
					const fin = (buf[0] & 0x80) !== 0;
					const opcode = buf[0] & 0x0f;
					const masked = (buf[1] & 0x80) !== 0;
					let payloadLen = buf[1] & 0x7f;
					let offset = 2;
					if (payloadLen === 126) {
						if (buf.length < 4) { break; }
						payloadLen = buf.readUInt16BE(2);
						offset = 4;
					} else if (payloadLen === 127) {
						if (buf.length < 10) { break; }
						payloadLen = Number(buf.readBigUInt64BE(2));
						offset = 10;
					}
					const maskBytes = masked ? 4 : 0;
					if (buf.length < offset + maskBytes + payloadLen) { break; }
					const payload = Buffer.from(buf.subarray(offset + maskBytes, offset + maskBytes + payloadLen));
					if (masked) {
						const mask = buf.subarray(offset, offset + 4);
						for (let i = 0; i < payloadLen; i++) {
							payload[i] ^= mask[i & 3];
						}
					}
					const nextStart = offset + maskBytes + payloadLen;
					buf = nextStart < buf.length ? Buffer.from(buf.subarray(nextStart)) : Buffer.alloc(0);

					if (opcode >= 0x8) {
						if (opcode === 0x8) {
							finish(true);
							return;
						} else if (opcode === 0x9) {
							socket.write(encodeClientFrame(0xA, payload));
						}
						continue;
					}
					if (opcode !== 0x0) {
						if (fin) {
							if (opcode === 0x1) {
								handleMessage(payload.toString('utf8'));
							}
						} else {
							fragOpcode = opcode;
							fragChunks = [payload];
						}
					} else if (fragOpcode !== 0) {
						fragChunks.push(payload);
						if (fin) {
							const full = Buffer.concat(fragChunks);
							const op = fragOpcode;
							fragOpcode = 0;
							fragChunks = [];
							if (op === 0x1) {
								handleMessage(full.toString('utf8'));
							}
						}
					}
				}
			};
			socket.on('data', chunk => {
				buf = buf.length ? Buffer.concat([buf, chunk]) : Buffer.from(chunk);
				processBuffer();
			});
			socket.on('error', () => finish(true));
			socket.on('close', () => finish(true));
			if (buf.length > 0) {
				processBuffer();
			}
			socket.write(encodeClientTextFrame(JSON.stringify({
				jsonrpc: '2.0',
				id: 1,
				method: 'initialize',
				params: { clientInfo: { name: 'aexus-codex-probe', version: '0.1.0' } },
			})));
		});
		req.end();
	});
}

export interface ICodexAppServerDaemonOptions {
	readonly stateDir?: string;
	readonly maxLogBytes?: number;
	readonly resolveBinary?: (env: NodeJS.ProcessEnv) => Promise<string | undefined>;
	readonly checkCapabilities?: (binaryPath: string) => Promise<boolean>;
	readonly probeSocket?: (socketPath: string) => Promise<boolean>;
	readonly probeActiveThreads?: (socketPath: string, tokenFile: string) => Promise<boolean>;
}

export class CodexAppServerDaemonService implements ICodexAppServerDaemonService {
	declare readonly _serviceBrand: undefined;

	private stateDir: string;
	private maxLogBytes: number;
	private resolveBinaryFn: (env: NodeJS.ProcessEnv) => Promise<string | undefined>;
	private checkCapabilitiesFn: (binaryPath: string) => Promise<boolean>;
	private probeSocketFn: (socketPath: string) => Promise<boolean>;
	private probeActiveThreadsFn: (socketPath: string, tokenFile: string) => Promise<boolean>;
	private readonly capabilityCache = new Map<string, boolean>();
	private currentState: ICodexAppServerState | undefined;
	private inflight: Promise<ICodexAppServerState | undefined> | undefined;

	constructor(
		@ILogService private readonly logService: ILogService,
	) {
		this.stateDir = process.env['AEXUS_CODEX_DAEMON_STATE_DIR']
			|| path.join(os.homedir(), '.local', 'state', 'aexus-code', 'codex-daemon');
		this.maxLogBytes = MAX_DAEMON_LOG_BYTES;
		this.resolveBinaryFn = resolveCodexBinary;
		this.checkCapabilitiesFn = supportsCodexWsUnixDaemon;
		this.probeSocketFn = probeUnixSocket;
		this.probeActiveThreadsFn = probeCodexDaemonActiveThreads;
	}

	static createWithOptions(logService: ILogService, options: ICodexAppServerDaemonOptions): CodexAppServerDaemonService {
		const service = new CodexAppServerDaemonService(logService);
		if (options.stateDir) { service.stateDir = options.stateDir; }
		if (options.maxLogBytes !== undefined) { service.maxLogBytes = options.maxLogBytes; }
		if (options.resolveBinary) { service.resolveBinaryFn = options.resolveBinary; }
		if (options.checkCapabilities) { service.checkCapabilitiesFn = options.checkCapabilities; }
		if (options.probeSocket) { service.probeSocketFn = options.probeSocket; }
		if (options.probeActiveThreads) { service.probeActiveThreadsFn = options.probeActiveThreads; }
		return service;
	}

	getCurrentState(): ICodexAppServerState | undefined {
		return this.currentState;
	}

	async ensureRunning(baseEnv: NodeJS.ProcessEnv = process.env): Promise<ICodexAppServerState | undefined> {
		if (isWindows || baseEnv.AEXUS_DISABLE_PERSISTENT_CODEX_DAEMON === '1') {
			return undefined;
		}
		if (this.inflight) {
			return this.inflight;
		}
		this.inflight = this._ensureRunningInternal(baseEnv).finally(() => {
			this.inflight = undefined;
		});
		return this.inflight;
	}

	private get daemonJsonPath(): string {
		return path.join(this.stateDir, 'daemon.json');
	}

	private get socketPath(): string {
		return path.join(this.stateDir, 'app-server.sock');
	}

	private get tokenFilePath(): string {
		return path.join(this.stateDir, 'ws.token');
	}

	private get logFilePath(): string {
		return path.join(this.stateDir, 'daemon.log');
	}

	private async _readHealthyState(expectedCodexHome: string): Promise<ICodexAppServerState | undefined> {
		try {
			const raw = JSON.parse(await fs.readFile(this.daemonJsonPath, 'utf8')) as Partial<ICodexAppServerState>;
			if (
				raw?.version !== 1 ||
				typeof raw.pid !== 'number' ||
				typeof raw.socketPath !== 'string' ||
				typeof raw.tokenFile !== 'string' ||
				typeof raw.binaryPath !== 'string' ||
				typeof raw.codexHome !== 'string' ||
				typeof raw.startedAt !== 'number'
			) {
				return undefined;
			}
			if (raw.codexHome !== expectedCodexHome) {
				return undefined;
			}
			if (!isProcessAlive(raw.pid)) {
				return undefined;
			}
			await fs.access(raw.tokenFile, fsConstants.R_OK);
			if (!await this.probeSocketFn(raw.socketPath)) {
				return undefined;
			}
			return raw as ICodexAppServerState;
		} catch {
			return undefined;
		}
	}

	private async _writeStateAtomic(state: ICodexAppServerState): Promise<void> {
		const tmp = path.join(this.stateDir, `.daemon.${process.pid}.${Date.now()}.tmp`);
		await fs.writeFile(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
		await fs.rename(tmp, this.daemonJsonPath);
	}

	private async _stopDaemonPid(pid: number): Promise<void> {
		if (!isProcessAlive(pid)) {
			return;
		}
		try { process.kill(pid, 'SIGTERM'); } catch { return; }
		const deadline = Date.now() + 3000;
		while (isProcessAlive(pid) && Date.now() < deadline) {
			await new Promise(r => setTimeout(r, 50));
		}
	}

	private async _ensureRunningInternal(baseEnv: NodeJS.ProcessEnv): Promise<ICodexAppServerState | undefined> {
		const codexHome = baseEnv.CODEX_HOME?.trim() || path.join(os.homedir(), '.codex');
		const binaryPath = await this.resolveBinaryFn(baseEnv);

		const existing = await this._readHealthyState(codexHome);
		if (existing) {
			// If a newer bundled binary is available, recycle ONLY when 0 active threads are running.
			if (binaryPath && existing.binaryPath !== binaryPath) {
				const supported = await this._isBinarySupported(binaryPath);
				if (supported) {
					const hasActive = await this.probeActiveThreadsFn(existing.socketPath, existing.tokenFile);
					if (!hasActive) {
						this.logService.info(`[codexDaemon] Recycling idle daemon (pid=${existing.pid}) for updated binary ${binaryPath}`);
						await this._stopDaemonPid(existing.pid);
					} else {
						this.logService.info(`[codexDaemon] Keeping active daemon (pid=${existing.pid}) alive despite binary update`);
						this.currentState = existing;
						return existing;
					}
				} else {
					this.currentState = existing;
					return existing;
				}
			} else {
				this.currentState = existing;
				return existing;
			}
		}

		if (!binaryPath) {
			this.logService.debug('[codexDaemon] No codex binary found; skipping persistent daemon');
			return undefined;
		}
		if (!await this._isBinarySupported(binaryPath)) {
			this.logService.info(`[codexDaemon] Binary ${binaryPath} lacks --listen/--ws-auth support; falling back to direct spawn`);
			return undefined;
		}

		await fs.mkdir(this.stateDir, { recursive: true, mode: 0o700 });
		try { await fs.chmod(this.stateDir, 0o700); } catch { /* ignore */ }
		try { await fs.unlink(this.socketPath); } catch { /* ignore */ }

		const token = crypto.randomBytes(32).toString('hex');
		const tokenTmp = path.join(this.stateDir, `.ws.token.${process.pid}.${Date.now()}.tmp`);
		await fs.writeFile(tokenTmp, token + '\n', { mode: 0o600 });
		await fs.rename(tokenTmp, this.tokenFilePath);

		const childEnv: NodeJS.ProcessEnv = { ...baseEnv };
		for (const key of STRIP_CHILD_ENV_KEYS) {
			delete childEnv[key];
		}
		childEnv.RUST_LOG ??= 'warn';
		childEnv.CODEX_INTERNAL_ORIGINATOR_OVERRIDE ??= 'codex_vscode';
		const binDir = path.dirname(binaryPath);
		childEnv.PATH = childEnv.PATH ? `${binDir}${path.delimiter}${childEnv.PATH}` : binDir;

		try {
			const logStat = await fs.stat(this.logFilePath);
			if (logStat.size > this.maxLogBytes) {
				await fs.rename(this.logFilePath, `${this.logFilePath}.1`);
			}
		} catch {
			// Log file may not exist yet.
		}
		const logHandle = await fs.open(this.logFilePath, 'a', 0o600);
		let pid: number | undefined;
		try {
			const child = spawn(
				binaryPath,
				[
					'-c', 'features.code_mode_host=true',
					'-c', 'features.windows_sandbox_service=true',
					'app-server',
					'--analytics-default-enabled',
					'--listen', `unix://${this.socketPath}`,
					'--ws-auth', 'capability-token',
					'--ws-token-file', this.tokenFilePath,
				],
				{
					cwd: this.stateDir,
					detached: true,
					stdio: ['ignore', logHandle.fd, logHandle.fd],
					windowsHide: true,
					env: childEnv,
				},
			);
			child.on('error', err => {
				this.logService.warn('[codexDaemon] Failed to spawn persistent codex app-server', err);
			});
			child.unref();
			pid = child.pid;
		} finally {
			await logHandle.close().catch(() => { });
		}

		if (!pid) {
			return undefined;
		}

		const deadline = Date.now() + STARTUP_TIMEOUT_MS;
		while (Date.now() < deadline) {
			if (!isProcessAlive(pid)) {
				this.logService.warn(`[codexDaemon] Detached codex app-server (pid=${pid}) exited during startup`);
				return undefined;
			}
			if (await this.probeSocketFn(this.socketPath)) {
				try { await fs.chmod(this.socketPath, 0o600); } catch { /* ignore */ }
				const state: ICodexAppServerState = {
					version: 1,
					pid,
					socketPath: this.socketPath,
					tokenFile: this.tokenFilePath,
					binaryPath,
					codexHome,
					startedAt: Date.now(),
				};
				await this._writeStateAtomic(state);
				this.currentState = state;
				this.logService.info(`[codexDaemon] Started persistent codex app-server (pid=${pid}, sock=${this.socketPath})`);
				return state;
			}
			await new Promise(r => setTimeout(r, 80));
		}

		this.logService.warn(`[codexDaemon] Timed out waiting for ${this.socketPath}; stopping pid=${pid}`);
		await this._stopDaemonPid(pid);
		return undefined;
	}

	private async _isBinarySupported(binaryPath: string): Promise<boolean> {
		const cached = this.capabilityCache.get(binaryPath);
		if (cached !== undefined) {
			return cached;
		}
		const ok = await this.checkCapabilitiesFn(binaryPath).catch(() => false);
		this.capabilityCache.set(binaryPath, ok);
		return ok;
	}
}

registerSingleton(ICodexAppServerDaemonService, CodexAppServerDaemonService, InstantiationType.Delayed);
