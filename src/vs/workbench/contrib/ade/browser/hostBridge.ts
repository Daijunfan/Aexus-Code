/** Shared by the embedded SPA and the Workbench. This module has no Node or VS Code dependencies. */
export interface Theme { kind: 'light' | 'dark'; cssVars: Record<string, string> }
export interface CloudHost { id: string; name: string; ip: string; sshAlias: string; os: string }
export interface NativeSession { projectId: string; unitId: string; title: string; engine: string; wsUrl: string }
export interface FileTarget { host: string; path: string; line?: number }
export interface DiffTarget { host: string; repoPath: string; filePath: string; baseRef?: string }
export interface TerminalTarget { host: string; cwd: string }
export interface AetherHostBridge {
	readonly hostName: string;
	getTheme(): Theme;
	onThemeChange(cb: (theme: Theme) => void): () => void;
	getCloudHosts(): Promise<CloudHost[]>;
	openNativeSession(params: NativeSession): Promise<void>;
	openFileInEditor(params: FileTarget): Promise<void>;
	openDiffInEditor(params: DiffTarget): Promise<void>;
	openTerminal(params: TerminalTarget): Promise<void>;
	switchToIdeMode(): void;
}

export const wire = 'aether.workbench.v1';
export interface Disposable { dispose(): void }
export interface Peer {
	post(message: unknown): void;
	listen(cb: (message: unknown) => void): Disposable;
}
export function record(v: unknown): Record<string, unknown> {
	return v !== null && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {};
}
function field(o: Record<string, unknown>, key: string, max = 4096): string {
	const value = o[key];
	if (typeof value !== 'string' || !value.trim() || value.length > max || /[\x00-\x1f\x7f]/.test(value)) {
		throw new Error('Invalid field: ' + key);
	}
	return value;
}
export function safeId(value: string): string {
	if (!value.trim() || value.length > 256 || value === '.' || value === '..' || /[\\/#?%\x00-\x1f\x7f]/.test(value)) {
		throw new Error('Invalid resource identifier');
	}
	return value;
}
export function daemonOrigin(endpoint: string): string {
	const url = new URL(endpoint);
	if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port || url.origin !== endpoint) {
		throw new Error('Invalid daemon origin');
	}
	return url.origin;
}
export interface WorkbenchHost extends Omit<AetherHostBridge, 'switchToIdeMode'> {
	switchToIdeMode(): Promise<void> | void;
	issueNonce(): Promise<string>;
	subscribe(path: string, message: (value: unknown) => void, closed: (error: Error) => void, signal: AbortSignal): Promise<Disposable>;
}
export function validatedWs(input: string, endpoint: string, project: string): URL {
	const url = new URL(input);
	const expected = new URL('/api/v1/ws', daemonOrigin(endpoint));
	expected.protocol = 'ws:';
	if (url.origin !== expected.origin || url.pathname !== expected.pathname || url.hash || url.username || url.password ||
		url.searchParams.getAll('project_id').length !== 1 || url.searchParams.get('project_id') !== project ||
		[...url.searchParams.keys()].some(key => key !== 'project_id' && key !== 'last_event_seq') ||
		url.searchParams.getAll('last_event_seq').length > 1 || !/^\d{1,16}$/.test(url.searchParams.get('last_event_seq') ?? '0')) {
		throw new Error('WebSocket is outside this project');
	}
	return url;
}

/** A fresh instance and channel per EditorPane input. Late results cannot cross a project change. */
export function bindWorkbench(peer: Peer, host: WorkbenchHost, endpoint: string, project: string): Disposable {
	daemonOrigin(endpoint);
	safeId(project);
	let disposed = false;
	const streams = new Map<string, AbortController>();
	const inFlight = new Set<string>();
	const post = (msg: Record<string, unknown>) => { if (!disposed) { peer.post({ wire, ...msg }); } };
	const theme = host.onThemeChange(value => post({ type: 'theme', value }));
	async function dispatch(method: string, p: Record<string, unknown>): Promise<unknown> {
		switch (method) {
			case 'bootstrap': return { projectId: project, theme: host.getTheme(), nonce: await host.issueNonce() };
			case 'getCloudHosts': return host.getCloudHosts();
			case 'switchToIdeMode': return host.switchToIdeMode();
			case 'openFileInEditor': {
				const line = p.line;
				if (line !== undefined && (typeof line !== 'number' || !Number.isSafeInteger(line) || line < 1)) { throw new Error('Invalid line'); }
				return host.openFileInEditor({ host: field(p, 'host'), path: field(p, 'path'), line });
			}
			case 'openDiffInEditor': return host.openDiffInEditor({ host: field(p, 'host'), repoPath: field(p, 'repoPath'),
				filePath: field(p, 'filePath'), baseRef: p.baseRef === undefined ? undefined : field(p, 'baseRef', 255) });
			case 'openTerminal': return host.openTerminal({ host: field(p, 'host'), cwd: field(p, 'cwd') });
			case 'openNativeSession': {
				if (field(p, 'projectId') !== project) { throw new Error('Session belongs to a different project'); }
				return host.openNativeSession({ projectId: project, unitId: safeId(field(p, 'unitId')), title: field(p, 'title', 512),
					engine: field(p, 'engine', 128), wsUrl: validatedWs(field(p, 'wsUrl'), endpoint, project).href });
			}
			case 'stream.open': {
				const id = safeId(field(p, 'id'));
				if (streams.has(id) || streams.size >= 16) { throw new Error('Stream limit reached'); }
				const url = validatedWs(field(p, 'url'), endpoint, project);
				const controller = new AbortController();
				streams.set(id, controller);
				const finish = () => { if (streams.get(id) === controller) { streams.delete(id); } };
				try {
					const connection = await host.subscribe(url.pathname + url.search,
						value => post({ type: 'frame', id, value }),
						err => { finish(); post({ type: 'closed', id, error: err.message }); }, controller.signal);
					if (controller.signal.aborted) { connection.dispose(); }
					else { controller.signal.addEventListener('abort', () => connection.dispose(), { once: true }); }
				} catch (e) { finish(); throw e; }
				return;
			}
			case 'stream.close': {
				const id = field(p, 'id');
				streams.get(id)?.abort(); streams.delete(id); return;
			}
			default: throw new Error('Unknown Aether operation');
		}
	}
	const listener = peer.listen(raw => {
		const m = record(raw);
		if (disposed || m.wire !== wire || m.type !== 'call' || typeof m.id !== 'string' ||
			m.id.length > 80 || typeof m.method !== 'string' || inFlight.has(m.id)) { return; }
		const id = m.id;
		if (inFlight.size >= 64) { post({ type: 'reply', id, error: 'Too many pending operations' }); return; }
		inFlight.add(id);
		void dispatch(m.method, record(m.params)).then(
			value => post({ type: 'reply', id, value }),
			(e: unknown) => post({ type: 'reply', id, error: e instanceof Error ? e.message.slice(0, 400) : 'Workbench operation failed' })
		).finally(() => inFlight.delete(id));
	});
	return { dispose() {
		disposed = true; listener.dispose(); theme();
		for (const c of streams.values()) { c.abort(); }
		streams.clear();
	} };
}

export function createClient(peer: Peer, onError: (error: Error) => void, timeout = 30000) {
	let closed = false;
	let current: Theme | undefined;
	const watchers = new Set<(value: Theme) => void>();
	const streams = new Map<string, { message: (value: unknown) => void; close: (e: Error) => void }>();
	const pending = new Map<string, { resolve(v: unknown): void; reject(e: Error): void; timer: ReturnType<typeof setTimeout> }>();
	const subscription = peer.listen(raw => {
		const m = record(raw);
		if (m.wire !== wire) { return; }
		if (m.type === 'theme') {
			current = m.value as Theme;
			for (const cb of watchers) { try { cb(current); } catch (e) { onError(e instanceof Error ? e : new Error('Theme listener failed')); } }
		}
		if (typeof m.id !== 'string') { return; }
		if (m.type === 'frame') { streams.get(m.id)?.message(m.value); }
		if (m.type === 'closed') { const stream = streams.get(m.id); streams.delete(m.id); stream?.close(new Error(String(m.error))); }
		const waiter = pending.get(m.id);
		if (m.type !== 'reply' || !waiter) { return; }
		clearTimeout(waiter.timer); pending.delete(m.id);
		if (typeof m.error === 'string') { waiter.reject(new Error(m.error)); } else { waiter.resolve(m.value); }
	});
	function call<T>(method: string, params?: unknown): Promise<T> {
		if (closed) { return Promise.reject(new Error('Bridge closed')); }
		return new Promise<T>((resolve, reject) => {
			const id = crypto.randomUUID();
			const timer = setTimeout(() => { pending.delete(id); reject(new Error('Workbench timeout: ' + method)); }, timeout);
			pending.set(id, { resolve: v => resolve(v as T), reject, timer });
			try { peer.post({ wire, type: 'call', id, method, params }); }
			catch (e) { pending.delete(id); clearTimeout(timer); reject(e); }
		});
	}
	const host: AetherHostBridge = {
		hostName: 'aexus-code',
		getTheme: () => { if (!current) { throw new Error('Theme not initialized'); } return current; },
		onThemeChange(cb) { watchers.add(cb); return () => { watchers.delete(cb); }; },
		getCloudHosts: () => call('getCloudHosts'),
		openNativeSession: p => call('openNativeSession', p), openFileInEditor: p => call('openFileInEditor', p),
		openDiffInEditor: p => call('openDiffInEditor', p), openTerminal: p => call('openTerminal', p),
		switchToIdeMode() { void call('switchToIdeMode').catch(onError); }
	};
	return { host,
		async bootstrap() {
			const data = await call<{ projectId: string; theme: Theme; nonce: string }>('bootstrap');
			current ??= data.theme;
			return data;
		},
		async subscribe(url: string, message: (value: unknown) => void, close: (e: Error) => void): Promise<Disposable> {
			const id = crypto.randomUUID();
			streams.set(id, { message, close });
			try { await call('stream.open', { id, url }); } catch (e) { streams.delete(id); void call('stream.close', { id }).catch(() => {}); throw e; }
			return { dispose() { if (streams.delete(id)) { void call('stream.close', { id }).catch(onError); } } };
		},
		dispose() {
			const error = new Error('Bridge closed');
			for (const id of streams.keys()) { peer.post({ wire, type: 'call', id: crypto.randomUUID(), method: 'stream.close', params: { id } }); }
			closed = true; subscription.dispose(); watchers.clear(); streams.clear();
			for (const p of pending.values()) { clearTimeout(p.timer); p.reject(error); }
			pending.clear();
		}
	};
}
