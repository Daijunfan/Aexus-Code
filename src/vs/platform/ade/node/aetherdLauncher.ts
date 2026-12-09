/* Electron main / node layer only. Import this module from the process that owns the
 * daemon, once per user. The Workbench receives scoped IPC, never the host credential. */
import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { access, lstat, open, stat } from 'node:fs/promises';
import { request } from 'node:http';
import { homedir } from 'node:os';
import { delimiter, isAbsolute, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

export interface DaemonDescriptor {
    readonly endpoint: string;
    readonly pid: number;
    readonly version: string;
}

export interface DaemonConnection {
    readonly endpoint: string;
    readonly descriptor: DaemonDescriptor;
    readonly owned: boolean;
    /** Fresh single-use bootstrap credential for the exact daemon origin. */
    issueSessionNonce(): Promise<string>;
    /** Main-process REST / WebSocket credential. Never serialize it over Workbench IPC. */
    issueAccessToken(): Promise<string>;
}

export interface LauncherOptions {
    /** Trusted installed binary. An explicit path is authoritative. */
    executable?: string;
    /** Optional trusted prebuilt SPA assets, passed as one --dev-web-dir argument. */
    devWebDirectory?: string;
    /** Custom discovery for a borrowed daemon. Launching the stock CLI requires its default run directory. */
    runDirectory?: string;
    startupTimeoutMs?: number;
    shutdownTimeoutMs?: number;
    /** Trusted in-process broker for an already-running daemon. Called for every new nonce.
     * The descriptor contains no credential. A standalone daemon must supply an explicit
     * pairing grant or an existing bootstrap provider for this path to authenticate. */
    issueAttachedNonce?: (descriptor: DaemonDescriptor) => Promise<string>;
}

function errorCode(error: unknown): string | undefined {
    return (error as NodeJS.ErrnoException | null)?.code;
}

function checkedDescriptor(raw: unknown): DaemonDescriptor {
    if (!raw || typeof raw !== 'object') { throw new Error('Invalid daemon descriptor'); }
    const d = raw as Record<string, unknown>;
    if (Object.keys(d).sort().join(',') !== 'endpoint,pid,version' ||
        typeof d.endpoint !== 'string' || !/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(d.endpoint) ||
        Number(d.endpoint.slice(d.endpoint.lastIndexOf(':') + 1)) > 65535 ||
        typeof d.pid !== 'number' || !Number.isSafeInteger(d.pid) || d.pid < 1 ||
        typeof d.version !== 'string' || !d.version || d.version.length > 128) {
        throw new Error('Invalid daemon descriptor');
    }
    return Object.freeze({ endpoint: d.endpoint, pid: d.pid, version: d.version });
}

const descriptorLimit = 8192;

/** Mirrors aether-server/daemon.rs. Only ENOENT is interpreted as absent. */
export async function readDaemonDescriptor(runDirectory: string): Promise<DaemonDescriptor | undefined> {
    try {
        const directory = await lstat(runDirectory);
        const uid = process.getuid?.();
        if (!directory.isDirectory() || (uid !== undefined && (directory.uid !== uid || (directory.mode & 0o077) !== 0))) {
            throw new Error('Daemon run directory must be private and owned by the current user');
        }
        const path = join(runDirectory, 'daemon.json');
        if (!(await lstat(path)).isFile()) { throw new Error('Daemon descriptor must be a regular file'); }
        const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
        try {
            const info = await file.stat();
            if (!info.isFile() || info.size > descriptorLimit ||
                (uid !== undefined && (info.uid !== uid || (info.mode & 0o777) !== 0o600))) {
                throw new Error('Invalid daemon descriptor permissions, type or size');
            }
            const bytes = Buffer.alloc(descriptorLimit + 1);
            const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
            if (bytesRead > descriptorLimit) { throw new Error('Oversized daemon descriptor'); }
            let parsed: unknown;
            try { parsed = JSON.parse(bytes.toString('utf8', 0, bytesRead)); }
            catch { throw new Error('Malformed daemon descriptor'); }
            return checkedDescriptor(parsed);
        } finally { await file.close(); }
    } catch (error) {
        if (errorCode(error) === 'ENOENT') { return undefined; }
        throw error;
    }
}

async function locateExecutable(explicit?: string): Promise<string> {
    if (explicit && !isAbsolute(explicit)) { throw new Error('aether executable must be absolute'); }
    const win = process.platform === 'win32';
    const executable = win ? 'aether.exe' : 'aether';
    const home = homedir();
    const roots = [
        join(home, '.local', 'bin'), join(home, '.cargo', 'bin'),
        ...(win ? (process.env.LOCALAPPDATA ? [join(process.env.LOCALAPPDATA, 'Programs', 'Aether')] : []) :
            ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin']),
        ...(process.env.PATH ?? '').split(delimiter).filter(isAbsolute),
    ];
    for (const path of explicit ? [explicit] : new Set(roots.map(dir => join(dir, executable)))) {
        try {
            if (!(await stat(path)).isFile()) { continue; }
            await access(path, win ? constants.F_OK : constants.X_OK);
            return path;
        } catch (error) {
            if (errorCode(error) !== 'ENOENT' && errorCode(error) !== 'ENOTDIR' && errorCode(error) !== 'EACCES') { throw error; }
        }
    }
    throw new Error('Could not find an installed aether executable');
}

// Direct loopback socket, fixed paths, no HTTP proxies, redirects, or secret-bearing diagnostics.
async function rpc(d: DaemonDescriptor, path: string, options: { post?: boolean; bearer?: string; body?: string } = {}): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
        const req = request(d.endpoint + '/api/v1/' + path, {
            method: options.post ? 'POST' : 'GET',
            agent: false,
            signal: AbortSignal.timeout(1800),
            headers: {
                ...(options.bearer ? { Authorization: 'Bearer ' + options.bearer } : {}),
                ...(options.body ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(options.body) } : {}),
            },
        }, res => {
            res.once('error', reject);
            if (res.statusCode !== 200) {
                reject(new Error('aetherd ' + path + ' returned HTTP ' + res.statusCode));
                res.destroy();
                return;
            }
            const chunks: Buffer[] = [];
            let size = 0;
            res.on('data', (chunk: Buffer) => {
                size += chunk.length;
                if (size > descriptorLimit) { req.destroy(new Error('Oversized aetherd response')); return; }
                chunks.push(chunk);
            });
            res.once('end', () => {
                try {
                    const data: unknown = JSON.parse(Buffer.concat(chunks).toString());
                    if (!data || typeof data !== 'object' || (data as Record<string, unknown>).ok !== true) {
                        throw new Error();
                    }
                    resolve(data as Record<string, unknown>);
                } catch { reject(new Error('Invalid aetherd response for ' + path)); }
            });
        });
        req.once('error', reject);
        req.end(options.body);
    });
}

async function isHealthy(d: DaemonDescriptor): Promise<boolean> {
    try {
        const body = await rpc(d, 'health');
        return body.pid === d.pid && body.version === d.version;
    } catch { return false; }
}

function credential(value: unknown): string {
    if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{24,512}$/.test(value)) {
        throw new Error('Malformed session credential');
    }
    return value;
}

function same(a: DaemonDescriptor | undefined, b: DaemonDescriptor): boolean {
    return a?.pid === b.pid && a.endpoint === b.endpoint && a.version === b.version;
}

interface OwnedDaemon {
    child: ChildProcess;
    exited: Promise<void>;
    ended: boolean;
    token: string;
    descriptor?: DaemonDescriptor;
}

function startChild(executable: string, devWebDirectory?: string): OwnedDaemon {
    // fd 0 is an anonymous pipe on POSIX and Windows. No shell, token argv, disk, or environment.
    const token = randomBytes(32).toString('hex');
    const args = ['serve', '--host-token-fd', '0'];
    if (devWebDirectory) { args.push('--dev-web-dir', devWebDirectory); }
    const child = spawn(executable, args, {
        stdio: ['pipe', 'ignore', 'ignore'], shell: false, windowsHide: true,
    });
    let finished!: () => void;
    const state: OwnedDaemon = {
        child, token, ended: false, exited: new Promise<void>(resolve => { finished = resolve; }),
    };
    const end = () => { state.ended = true; state.token = ''; finished(); };
    child.once('error', end);
    child.once('exit', end);
    child.stdin.on('error', () => { /* spawn errors and early exit are handled by the owning lifecycle */ });
    child.stdin.end(token + '\n');
    return state;
}

function defaultRunDirectory(): string {
    const stateHome = process.env.AETHER_HOME;
    if (stateHome !== undefined && !isAbsolute(stateHome)) {
        throw new Error('AETHER_HOME must be an absolute directory');
    }
    return join(stateHome ?? join(homedir(), '.aexus-aether'), 'run');
}

export class AetherdLauncher {
    private readonly directory: string;
    private pending?: Promise<DaemonConnection>;
    private current?: DaemonConnection;
    private owner?: OwnedDaemon;
    private closed = false;
    private closing?: Promise<void>;

    constructor(private readonly options: LauncherOptions = {}) {
        this.directory = options.runDirectory ?? defaultRunDirectory();
        if (options.devWebDirectory !== undefined && !isAbsolute(options.devWebDirectory)) {
            throw new Error('Development Web directory must be absolute');
        }
        if (!isAbsolute(this.directory)) { throw new Error('Daemon run directory must be absolute'); }
    }

    connect(): Promise<DaemonConnection> {
        if (this.closed) { return Promise.reject(new Error('Launcher is disposed')); }
        if (!this.pending) {
            this.pending = this.ensureConnected().finally(() => { this.pending = undefined; });
        }
        return this.pending;
    }

    private async ensureConnected(): Promise<DaemonConnection> {
        const initial = await readDaemonDescriptor(this.directory);
        if (initial && await isHealthy(initial)) {
            if (this.current && same(initial, this.current.descriptor) && (!this.current.owned || !this.owner?.ended)) {
                return this.current;
            }
            if (this.owner && !this.owner.ended) { throw new Error('Live daemon ownership changed'); }
            return this.attach(initial);
        }
        if (this.owner && !this.owner.ended) { throw new Error('Owned daemon is temporarily unavailable'); }
        this.current = undefined;
        if (this.directory !== defaultRunDirectory()) {
            throw new Error('The installed CLI can only launch in its default per-user run directory');
        }
        const executable = await locateExecutable(this.options.executable);
        if (this.closed) { throw new Error('Launcher disposed during discovery'); }
        const owner = startChild(executable, this.options.devWebDirectory);
        this.owner = owner;
        try {
            const deadline = Date.now() + (this.options.startupTimeoutMs ?? 12000);
            do {
                if (this.closed) { throw new Error('Launcher disposed during startup'); }
                const descriptor = await readDaemonDescriptor(this.directory);
                if (descriptor && await isHealthy(descriptor)) {
                    if (descriptor.pid === owner.child.pid && !owner.ended) {
                        owner.descriptor = descriptor;
                        return this.attach(descriptor, owner);
                    }
                    // Another main process won the daemon lock. Clean up only our child.
                    await this.stopOwned(owner);
                    return this.attach(descriptor);
                }
                if (owner.ended) { throw new Error('aether serve exited before a healthy descriptor was published'); }
                await delay(80);
            } while (Date.now() < deadline);
            throw new Error('Timed out waiting for aether serve');
        } catch (error) {
            await this.stopOwned(owner);
            throw error;
        }
    }

    private attach(d: DaemonDescriptor, owner?: OwnedDaemon): DaemonConnection {
        const ensureCurrent = async () => {
            if (this.closed || this.current !== connection || owner?.ended ||
                !same(await readDaemonDescriptor(this.directory), d) || !await isHealthy(d)) {
                throw new Error('Stale daemon connection');
            }
        };
        const issueSessionNonce = async () => {
            await ensureCurrent();
            if (owner) {
                const result = await rpc(d, 'session/handshake', { post: true, bearer: owner.token });
                return credential(result.session_nonce);
            }
            if (!this.options.issueAttachedNonce) {
                throw new Error('The discovered daemon requires a trusted pairing grant to open a session');
            }
            return credential(await this.options.issueAttachedNonce(d));
        };
        const connection: DaemonConnection = Object.freeze({
            endpoint: d.endpoint, descriptor: d, owned: !!owner, issueSessionNonce,
            issueAccessToken: async () => {
                const session_nonce = await issueSessionNonce();
                await ensureCurrent();
                const body = await rpc(d, 'session/exchange', { post: true, body: JSON.stringify({ session_nonce }) });
                return credential(body.token);
            },
        });
        this.current = connection;
        return connection;
    }

    private async stopOwned(owner: OwnedDaemon): Promise<void> {
        owner.token = '';
        const wait = async (ms: number) => {
            if (owner.ended) { return; }
            let timer: ReturnType<typeof setTimeout> | undefined;
            try { await Promise.race([owner.exited, new Promise<void>(resolve => { timer = setTimeout(resolve, ms); })]); }
            finally { clearTimeout(timer); }
        };
        if (!owner.ended) {
            const d = owner.descriptor;
            let requested = false;
            if (d && owner.child.pid === d.pid) {
                // Same cross-platform control path as "aether stop". Pin PID AND port so a
                // concurrently restarted daemon cannot receive this instance's stop request.
                try {
                    if (same(await readDaemonDescriptor(this.directory), d)) {
                        const port = d.endpoint.slice(d.endpoint.lastIndexOf(':') + 1);
                        const marker = await open(join(this.directory, 'stop-' + d.pid + '-' + port), 'wx', 0o600);
                        await marker.close();
                        requested = true;
                    }
                } catch (error) { requested = errorCode(error) === 'EEXIST'; }
            }
            if (!requested && !owner.ended) { owner.child.kill('SIGTERM'); }
            await wait(this.options.shutdownTimeoutMs ?? 4000);
            if (!owner.ended) {
                owner.child.kill('SIGKILL');
                await wait(2000);
                if (!owner.ended) { throw new Error('aether serve did not exit after forced shutdown'); }
            }
        }
        if (this.owner === owner) { this.owner = undefined; }
    }

    dispose(): Promise<void> {
        this.closed = true;
        this.closing ??= (async () => {
            try { await this.pending; } catch { /* ensureConnected already cleaned up a failed spawn */ }
            this.current = undefined;
            if (this.owner) { await this.stopOwned(this.owner); }
        })();
        return this.closing;
    }
}
