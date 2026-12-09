/** Browser-safe daemon protocol used by the native Aexus-Code Chat provider. */
export interface NativeTarget {
	readonly projectId: string;
	readonly unitId: string;
	readonly title: string;
	readonly engine: string;
	readonly wsUrl: string;
}
export interface NativeSessionTransport {
	request(path: string, init: { method: 'GET' | 'POST'; body?: unknown }, signal: AbortSignal): Promise<unknown>;
	subscribe(path: string, onMessage: (value: unknown) => void, onDisconnect: (error: Error) => void,
		signal: AbortSignal): Promise<{ dispose(): void }>;
}

type EventFields =
	| { type: 'turn.started'; source: 'human' | 'dispatch' | 'steer'; ts_ms: number; prompt?: string }
	| { type: 'markdown.delta' | 'thinking.delta'; text: string }
	| { type: 'tool.started'; call_id: string; name: string; input_preview: string }
	| { type: 'tool.output'; call_id: string; chunk: string }
	| { type: 'tool.finished'; call_id: string; status: 'ok' | 'error'; exit_code?: number | null }
	| { type: 'file.diff'; path: string; added: number; removed: number }
	| { type: 'subagent.activity'; sub_id: string; label: string; status: 'running' | 'done' | 'error' }
	| { type: 'approval.request'; req_id: string; title: string; detail: string }
	| { type: 'usage.updated'; in_tokens: number; out_tokens: number; cost_usd_micros: number }
	| { type: 'turn.finished'; status: 'completed' | 'interrupted' | 'error'; error?: string | null };
export type SessionStreamEvent = { turn_id: string; unit_id: string; ts_ms?: number } & EventFields;

const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const natural = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;

export function isSessionEvent(v: unknown): v is SessionStreamEvent {
	if (!record(v) || typeof v.turn_id !== 'string' || !v.turn_id || typeof v.unit_id !== 'string' || !v.unit_id) { return false; }
	const strings = (...keys: string[]) => keys.every(key => typeof v[key] === 'string');
	switch (v.type) {
		case 'turn.started': return natural(v.ts_ms) && ['dispatch', 'human', 'steer'].includes(String(v.source)) && (v.prompt === undefined || typeof v.prompt === 'string');
		case 'markdown.delta': case 'thinking.delta': return strings('text');
		case 'tool.started': return strings('call_id', 'name', 'input_preview');
		case 'tool.output': return strings('call_id', 'chunk');
		case 'tool.finished': return strings('call_id') && ['ok', 'error'].includes(String(v.status)) && (v.exit_code == null || Number.isSafeInteger(v.exit_code));
		case 'file.diff': return strings('path') && natural(v.added) && natural(v.removed);
		case 'subagent.activity': return strings('sub_id', 'label') && ['running', 'done', 'error'].includes(String(v.status));
		case 'approval.request': return strings('req_id', 'title', 'detail');
		case 'usage.updated': return natural(v.in_tokens) && natural(v.out_tokens) && natural(v.cost_usd_micros);
		case 'turn.finished': return ['completed', 'interrupted', 'error'].includes(String(v.status)) && (v.error == null || typeof v.error === 'string');
		default: return false;
	}
}

export interface SessionListener {
	/** Replace the transcript after a cold open or an expired daemon event ring. */
	reset(history: readonly SessionStreamEvent[]): void;
	event(event: SessionStreamEvent): void;
	unavailable(error: Error): void;
	connected?(): void;
}
export interface SessionSelection { model?: string; effort?: string }
function segment(id: string) {
	if (!id || id === '.' || id === '..' || /[\/\\\u0000-\u001f]/u.test(id)) { throw new Error('Invalid Aether session identity'); }
	return encodeURIComponent(id);
}
function asError(reason: unknown): Error { return reason instanceof Error ? reason : new Error(String(reason)); }

/** Read project-filtered envelopes. Sequence numbers are global; gaps are normal. */
export class NativeSessionAdapter {
	private readonly base: string;
	private readonly socketPath: string;
	private readonly life = new AbortController();
	private generation = 0;
	private connection?: { dispose(): void };
	private timer?: ReturnType<typeof setTimeout>;
	private cursor: number | undefined;
	private retries = 0;
	private dbCursor?: number;

	constructor(readonly target: NativeTarget, private readonly transport: NativeSessionTransport, private readonly sink: SessionListener) {
		this.base = '/api/v1/projects/' + segment(target.projectId) + '/units/' + segment(target.unitId);
		this.socketPath = '/api/v1/ws?project_id=' + encodeURIComponent(target.projectId);
	}
	async start(): Promise<void> { await this.connect(true); }

	// Core commits SQLite rows before emitting the corresponding WS frame. Those sequences and
	// the WS ring's sequence belong to different domains. On this backend use the WS as the
	// wake-up and SQLite as the authoritative delta source, even at the history/live boundary.
	private async historyPage(since: number) {
		return this.transport.request(this.base + '/session/history?since=' + since + '&limit=5000', {method:'GET'}, this.life.signal);
	}
	private async readRows(first: unknown[], since: number, current: () => boolean, consume: (e: SessionStreamEvent) => void, commit?: (seq: number) => void) {
		let rows = first;
		for (;;) {
			if (!current()) { throw new Error('Stale Aether subscription'); }
			for (const row of rows) {
				if (!record(row) || !natural(row.event_seq) || row.event_seq <= since) { throw new Error('Invalid Aether history sequence'); }
				const raw = row.event ?? row.event_json;
				const event: unknown = typeof raw === 'string' ? JSON.parse(raw) : raw;
				// The core persists {} for core.reserved and core.accepted internal ledger entries.
				if (!(record(event) && Object.keys(event).length === 0)) {
					if (!isSessionEvent(event) || event.unit_id !== this.target.unitId) { throw new Error('Invalid or cross-unit Aether history'); }
					consume(event);
				}
				since = row.event_seq;
				commit?.(since);
			}
			if (rows.length < 5000) { return since; }
			const page = await this.historyPage(since);
			if (!record(page) || !Array.isArray(page.events)) { throw new Error('Missing Aether history page'); }
			rows = page.events;
		}
	}
	private async connect(loadHistory: boolean): Promise<void> {
		const version = ++this.generation;
		this.connection?.dispose();
		this.connection = undefined;
		const current = () => !this.life.signal.aborted && version === this.generation;
		let ready = !loadHistory;
		const backlog: unknown[] = [];
		const fail = (reason: unknown, resync = false) => {
			if (!current()) { return; }
			this.generation++;
			this.connection?.dispose();
			this.connection = undefined;
			this.sink.unavailable(asError(reason));
			this.timer = setTimeout(() => { void this.connect(resync || this.cursor === undefined).catch(error => {
				// An initial history failure during recovery is retried by connect().
				if (!this.life.signal.aborted) { this.sink.unavailable(asError(error)); }
			}); }, Math.min(10_000, 250 * 2 ** Math.min(this.retries++, 6)));
		};
		let draining = false;
		let dirty = false;
		const drain = async () => {
			dirty = true;
			if (draining || this.dbCursor === undefined) { return; }
			draining = true;
			try {
				while (dirty && current()) {
					dirty = false;
					const since: number = this.dbCursor!;
					const page = await this.historyPage(since);
					if (!record(page) || !Array.isArray(page.events)) { throw new Error('Invalid Aether history page'); }
					const next = await this.readRows(page.events, since, current, event => this.sink.event(event), seq => { this.dbCursor = seq; });
					if (current()) { this.dbCursor = next; }
				}
			} catch (error) { fail(error, true); }
			finally { draining = false; }
		};
		const receive = (value: unknown) => {
			if (!current()) { return; }
			if (!ready) { if (backlog.length >= 16384) { fail(new Error('Aether history snapshot overran its WS buffer'), true); } else { backlog.push(value); } return; }
			if (record(value) && value.type === 'resync_required') { fail(new Error('Refreshing expired Aether event cursor'), true); return; }
			try {
				if (!record(value) || !natural(value.seq) || !['graph','session'].includes(String(value.channel))) { throw new Error('Invalid Aether WS envelope'); }
				if (this.cursor !== undefined && value.seq <= this.cursor) { return; }
				if (value.channel === 'session') {
					if (!isSessionEvent(value.event)) { throw new Error('Invalid Aether session stream event'); }
					if (value.event.unit_id === this.target.unitId) {
						if (this.dbCursor !== undefined) { void drain(); } else { this.sink.event(value.event); }
					}
				}
				this.cursor = value.seq;
				this.retries = 0;
			} catch (error) { fail(error, true); }
		};
		try {
			const path = this.socketPath + (!loadHistory && this.cursor !== undefined ? '&last_event_seq=' + this.cursor : '');
			const sub = await this.transport.subscribe(path, receive, error => fail(error, loadHistory && !ready), this.life.signal);
			if (!current()) { sub.dispose(); throw new Error('Aether subscription closed'); }
			this.connection = sub;
			if (loadHistory) {
				const payload = await this.historyPage(this.dbCursor ?? 0);
				if (!current()) { throw new Error('Aether subscription closed during history load'); }
				const events = Array.isArray(payload) ? payload : record(payload) ? payload.events : undefined;
				if (!Array.isArray(events)) { throw new Error('Aether history must contain an events array'); }
				const watermark = record(payload) && natural(payload.last_event_seq) ? payload.last_event_seq : undefined;
				const history: SessionStreamEvent[] = [];
				const database = record(payload) && watermark === undefined && (this.dbCursor !== undefined || events.length === 0 || (record(events[0]) && 'event_seq' in events[0]));
				if (database) {
					const cold = this.dbCursor === undefined;
					const next = await this.readRows(events, this.dbCursor ?? 0, current, e => cold ? history.push(e) : this.sink.event(e), cold ? undefined : seq => { this.dbCursor = seq; });
					if (!current()) { throw new Error('Aether subscription changed during snapshot'); }
					this.dbCursor = next;
					if (cold) { this.sink.reset(history); }
					ready = true;
					this.cursor = undefined;
					for (const frame of backlog) { receive(frame); }
					this.sink.connected?.();
					return;
				}
				for (const item of events) {
					const event = record(item) && item.channel === 'session' ? item.event : item;
					if (!isSessionEvent(event) || event.unit_id !== this.target.unitId) { throw new Error('Invalid or cross-unit Aether history'); }
					history.push(event);
				}
				if (watermark === undefined && backlog.some(item => record(item) && item.channel === 'session' && record(item.event) && item.event.unit_id === this.target.unitId)) {
					throw new Error('Concurrent history and stream require an atomic last_event_seq watermark');
				}
				this.cursor = watermark;
				this.sink.reset(history);
				ready = true;
				for (const frame of backlog) { receive(frame); }
			} else if (this.dbCursor !== undefined) { await drain(); }
			if (current()) { this.sink.connected?.(); }
		} catch (error) {
			fail(error, loadHistory);
			throw error;
		}
	}
	private async send(route: string, body: unknown): Promise<unknown> {
		if (this.life.signal.aborted) { throw new Error('Aether session is closed'); }
		const result = await this.transport.request(this.base + '/' + route, {method: 'POST', body}, this.life.signal);
		if (record(result) && result.ok === false) { throw new Error(String(result.error ?? result.code ?? 'Aether request failed')); }
		return result;
	}
	async message(text: string, selection: SessionSelection = {}): Promise<string | undefined> {
		const result = await this.send('message', { text, ...selection });
		return record(result) && typeof result.turn_id === 'string' ? result.turn_id : undefined;
	}
	async steer(text: string): Promise<void> { await this.send('steer', { text }); }
	async cancelTurn(): Promise<void> { await this.send('cancel-turn', {}); }
	dispose(): void {
		this.generation++;
		this.life.abort();
		clearTimeout(this.timer);
		this.connection?.dispose();
		this.connection = undefined;
	}
}