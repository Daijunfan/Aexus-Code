import WebSocket from 'ws';
import { CancellationToken } from '../../../base/common/cancellation.js';
import { Emitter, Event } from '../../../base/common/event.js';
import type { IServerChannel } from '../../../base/parts/ipc/common/ipc.js';
import type { IAdeCloudHostBackendService } from '../common/adeCloudHosts.js';
import { AetherdLauncher } from './aetherdLauncher.js';
import { remoteRevision } from './aetherRevision.js';

const rpcRoutes = {
	PATCH: [/^\/api\/v1\/projects\/[^/]+$/],
	DELETE: [/^\/api\/v1\/projects\/[^/]+$/],
	GET: [/^\/api\/v1\/projects$/, /^\/api\/v1\/projects\/[^/]+\/(snapshot|decisions|hosts)$/, /^\/api\/v1\/projects\/[^/]+\/units\/[^/]+\/session\/history$/, /^\/api\/v1\/hosts\/[^/]+\/probe$/],
	POST: [/^\/api\/v1\/projects$/, /^\/api\/v1\/projects\/[^/]+\/units\/[^/]+\/session\/(options|approvals\/[^/]+\/resolve)$/, /^\/api\/v1\/projects\/[^/]+\/units\/[^/]+\/(message|steer|cancel-turn)$/, /^\/api\/v1\/projects\/[^/]+\/decisions\/[^/]+\/resolve$/]
};
function destination(path: string, endpoint: string, method: 'GET' | 'POST' | 'PATCH' | 'DELETE' | 'WS') {
	if (typeof path !== 'string' || path.length > 8192 || !path.startsWith('/api/v1/') || /[\\#\x00-\x1f]/.test(path)) { throw new Error('Invalid API path'); }
	const url = new URL(path, endpoint);
	if (url.origin !== endpoint || url.pathname !== path.split('?')[0] || url.pathname.split('/').some(p => /[/\\\x00-\x1f]/.test(decodeURIComponent(p)))) { throw new Error('Invalid route'); }
	if (method === 'WS') {
		if (url.pathname !== '/api/v1/ws' || url.searchParams.getAll('project_id').length !== 1 || !url.searchParams.get('project_id') ||
			[...url.searchParams.keys()].some(k => k !== 'project_id' && k !== 'last_event_seq') ||
			url.searchParams.getAll('last_event_seq').length > 1 || !/^\d{1,16}$/.test(url.searchParams.get('last_event_seq') ?? '0')) { throw new Error('Invalid project subscription'); }
		url.protocol = 'ws:';
	} else {
		const history = method === 'GET' && url.pathname.endsWith('/session/history');
		if (!rpcRoutes[method].some(pattern => pattern.test(url.pathname)) ||
			(url.search && (!history || [...url.searchParams].some(([k, v]) =>
				!['since', 'limit'].includes(k) || url.searchParams.getAll(k).length !== 1 || !/^\d{1,16}$/.test(v) ||
				(k === 'limit' && (+v < 1 || +v > 5000)))))) { throw new Error('Unsupported native API route'); }
	}
	return url;
}
type Frame = { type: 'open' } | { type: 'frame'; value: unknown } | { type: 'close'; reason: string };

export class AetherMainChannel implements IServerChannel<string> {
	private token?: { endpoint: string; pid: number; expires: number; value: Promise<string> };
	private readonly sockets = new Set<() => void>();
	private stopped = false;
	constructor(private readonly launcher: AetherdLauncher, private readonly cloud: IAdeCloudHostBackendService) {}
	private check(ctx: string) {
		if (this.stopped || !/^window:\d+$/.test(ctx)) { throw new Error('Aether IPC requires an active Workbench window'); }
	}
	private async auth() {
		const connection = await this.launcher.connect();
		if (!this.token || this.token.endpoint !== connection.endpoint || this.token.pid !== connection.descriptor.pid || this.token.expires <= Date.now()) {
			const entry = { endpoint: connection.endpoint, pid: connection.descriptor.pid, expires: Date.now() + 10 * 3600000, value: connection.issueAccessToken() };
			this.token = entry;
			void entry.value.catch(() => { if (this.token === entry) { this.token = undefined; } });
		}
		return { endpoint: connection.endpoint, token: await this.token.value };
	}
	async call<T>(ctx: string, command: string, args?: unknown, cancellation = CancellationToken.None): Promise<T> {
		this.check(ctx);
		const abort = new AbortController();
		const cancel = cancellation.onCancellationRequested(() => abort.abort());
		if (cancellation.isCancellationRequested) { abort.abort(); }
		try {
			if (command === 'endpoint') { return (await this.launcher.connect()).endpoint as T; }
			if (command === 'nonce') {
				const connection = await this.launcher.connect();
				if (connection.endpoint !== args) { throw new Error('Daemon changed. Reopen Engineering.'); }
				return await connection.issueSessionNonce() as T;
			}
			if (command === 'revision') { return await remoteRevision(this.cloud, args, abort.signal) as T; }
			if (command !== 'request' || !args || typeof args !== 'object') { throw new Error('Unsupported Aether IPC command'); }
			const p = args as { path: string; method: 'GET' | 'POST' | 'PATCH' | 'DELETE'; body?: unknown };
			if (p.method !== 'GET' && p.method !== 'POST' && p.method !== 'DELETE' && p.method !== 'PATCH') { throw new Error('Invalid method'); }
			const auth = await this.auth();
			const url = destination(p.path, auth.endpoint, p.method);
			const body = p.method === 'POST' || p.method === 'PATCH' ? JSON.stringify(p.body ?? {}) : undefined;
			if (body && body.length > 1024 * 1024) { throw new Error('Session request too large'); }
			const response = await fetch(url, { method: p.method, headers: { Authorization: 'Bearer ' + auth.token, 'Content-Type': 'application/json' },
				body, redirect: 'error', signal: AbortSignal.any([abort.signal, AbortSignal.timeout(30000)]) });
			if (!response.ok) {
				if (response.status === 401) { this.token = undefined; }
				const failure = await response.json().catch(() => ({})) as {code?:string;error?:string};
				throw new Error('Aether ' + response.status + (failure.code ? ' ' + failure.code : '') + (failure.error ? ': ' + failure.error.slice(0, 300) : ''));
			}
			return await response.json() as T;
		} finally { cancel.dispose(); }
	}
	listen<T>(ctx: string, name: string, path?: unknown): Event<T> {
		this.check(ctx);
		if (name !== 'stream' || typeof path !== 'string') { throw new Error('Invalid Aether event'); }
		// The IPC subscription owns the socket. Removing a window also removes its listeners.
		return (listener, thisArgs, disposables) => {
			let ended = false, ws: WebSocket | undefined;
			const stop = () => { ended = true; this.sockets.delete(stop); ws?.terminate(); };
			const fail = (reason: string) => { if (!ended) { bus.fire({ type: 'close', reason }); stop(); } };
			const connect = async () => {
				this.sockets.add(stop);
				const auth = await this.auth();
				if (ended) { return; }
				ws = new WebSocket(destination(path, auth.endpoint, 'WS'), {
					headers: { Authorization: 'Bearer ' + auth.token }, followRedirects: false, maxPayload: 8 * 1024 * 1024, handshakeTimeout: 10000
				});
				ws.on('error', () => fail('Aether WebSocket failed'));
				ws.on('close', () => fail('Aether WebSocket closed'));
				ws.on('open', () => bus.fire({ type: 'open' }));
				ws.on('message', (data, binary) => {
					try {
						if (binary) { throw new Error(); }
						bus.fire({ type: 'frame', value: JSON.parse(data.toString()) });
					} catch { fail('Invalid Aether WebSocket frame'); }
				});
			};
			const bus = new Emitter<Frame>({ onDidAddFirstListener: () => { void connect().catch(() => fail('Cannot subscribe to Aether')); },
				onDidRemoveLastListener: stop });
			return (bus.event as Event<T>)(listener, thisArgs, disposables);
		};
	}
	async shutdown(): Promise<void> {
		this.stopped = true;
		for (const stop of this.sockets) { stop(); }
		this.token = undefined;
		await this.launcher.dispose();
	}
}
