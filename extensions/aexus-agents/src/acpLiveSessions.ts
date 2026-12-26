/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { zstdDecompress } from 'node:zlib';
import type { NativeSession } from './runtime';
import { type LiveSession, openTurnActivity, STALE_MS } from './sessionActivity.ts';

type Signal = { state: 'work' | 'wait' | 'end'; at: number; index: number };
const decompress = promisify(zstdDecompress);
const frameMagic = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);

function query<T>(file: string, sql: string, ...params: (string | number)[]): T[] {
	try {
		const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
		const db = new DatabaseSync(file, { readOnly: true });
		try { return db.prepare(sql).all(...params) as T[]; }
		finally { db.close(); }
	} catch {
		return []; // Optional local engine, or an index in the middle of a migration.
	}
}

// Only the local IDE index owns these turns. Reading one row avoids
// probing every engine or loading a transcript after a tab closes.
export function antigravityTurn(id: string) {
	const file = path.join(os.homedir(), '.gemini', 'antigravity', 'conversation_summaries.db');
	return query<{ turn: string; status: string; title: string; pending: number }>(file, `
		SELECT last_user_input_time AS turn, status, title, not_fully_idle AS pending
		FROM conversation_summaries WHERE conversation_id = ? AND app_data_dir = 'antigravity'
		AND COALESCE(killed, 0) = 0`, id)[0];
}

interface AgyStep {
	source: string; type: string; status: string; created_at: string; step_index: number; model?: string; content?: string;
	tool_calls?: { name: string; args?: { DurationSeconds?: number | string } }[];
}

function agySignal(step: AgyStep): Signal | undefined {
	const at = Date.parse(step.created_at);
	const index = step.step_index;
	if (['CANCELED', 'INTERRUPTED'].includes(step.status) || step.type === 'ERROR_MESSAGE') {
		return { state: 'end', at, index };
	}
	// A follow-up can be appended after newer tool results while the same
	// turn is still running. Its boundary comes from last_user_input_step_index.
	if (step.type === 'USER_INPUT') { return undefined; }
	if (['WAITING', 'PENDING', 'QUEUED', 'ERROR'].includes(step.status)) {
		return { state: 'wait', at, index };
	}
	if (step.source === 'MODEL' && ['GENERATING', 'RUNNING', 'DONE'].includes(step.status)) {
		return { state: 'work', at, index };
	}
	return undefined;
}

function dshSignal(event: { time: number; seq: number; type: string }): Signal | undefined {
	const { time: at, seq: index, type } = event;
	if (type === 'turn/end') { return { state: 'end', at, index }; }
	if (/^(turn\/start|user\/message|approval\/(asked|decided)|user-questions\/request|llm\/retry-started)$/.test(type)) {
		return { state: 'wait', at, index };
	}
	if (/^(assistant\/(message|chunk|attempt)|tool\/(call|result|code-dispatch|ptc-dispatch))$/.test(type)) {
		return { state: 'work', at, index };
	}
	return undefined;
}

async function lastDshSignal(bytes: Buffer, compressed: boolean): Promise<Signal | undefined> {
	// DSH appends independent zstd frames. Decode backwards until a decisive
	// event, ignoring a partial frame at either edge of the bounded window.
	while (bytes.length) {
		const start = compressed ? bytes.lastIndexOf(frameMagic) : 0;
		if (start < 0) { break; }
		const frame = bytes.subarray(start);
		bytes = bytes.subarray(0, start);
		const text = compressed ? (await decompress(frame).catch(() => undefined))?.toString() : frame.toString();
		for (const line of text?.split('\n').reverse() ?? []) {
			if (!line) { continue; }
			try {
				const event = JSON.parse(line);
				const signal = dshSignal(event);
				if (signal && Number.isFinite(signal.at)) { return signal; }
			} catch { /* Truncated JSONL record. */ }
		}
	}
	return undefined;
}

// Retain only engine metadata. Never cache command lines, prompts or task output.
interface Cascade {
	signal?: Signal;
	model?: string;
	mtimeMs?: number;
	userInputAt?: number;
	jobs?: Map<string, number>;
	timers?: Map<string, { started: number; wakeAt: number }>;
}

function validTimestamp(raw: string | undefined): number {
	if (!raw || raw.startsWith('0001-')) { return 0; }
	const ms = Date.parse(raw.includes('T') ? raw : raw.replace(' ', 'T'));
	return Number.isFinite(ms) && ms > 0 ? ms : 0;
}

function cascadeTail(bytes: Buffer, owner: string): Cascade {
	const result: Cascade = {};
	const scheduled = new Map<number, number>();
	for (const line of bytes.toString().split('\n')) {
		if (!line.startsWith('{')) { continue; }
		let step: AgyStep;
		try { step = JSON.parse(line); } catch { continue; }
		const signal = agySignal(step);
		if (signal && Number.isFinite(signal.at)) { result.signal = signal; }
		if (step.source === 'MODEL' && typeof step.model === 'string' && step.model) { result.model = step.model; }
		if (step.type === 'USER_INPUT') {
			const at = validTimestamp(step.created_at);
			if (at) { result.userInputAt = at; }
		}
		if (step.type === 'USER_INPUT' || signal?.state === 'end') {
			scheduled.clear();
			result.timers?.clear();
		}
		// Antigravity emits the planner call before its result. The timer
		// starts at the confirmed background task, not at planning time.
		if (step.source === 'MODEL' && step.type === 'PLANNER_RESPONSE' && step.status === 'DONE') {
			for (const [i, call] of (step.tool_calls ?? []).entries()) {
				if (call.name !== 'schedule') { continue; }
				const seconds = Number(call.args?.DurationSeconds);
				if (Number.isFinite(seconds) && seconds > 0) { scheduled.set(step.step_index + i + 1, seconds); }
			}
		}
		if (typeof step.content !== 'string') { continue; }
		const text = step.content;
		if (step.source === 'MODEL' && step.status === 'RUNNING' && step.type === 'GENERIC') {
			const task = `task-${step.step_index}`;
			if (!text.includes(`Tool is running as a background task with task id: ${owner}/${task}\n`)) { continue; }
			const started = Date.parse(step.created_at);
			const seconds = scheduled.get(step.step_index);
			if (seconds && /^Task Description: Timer: /m.test(text)) {
				(result.timers ??= new Map()).set(task, { started, wakeAt: started + seconds * 1000 });
			} else if (/^Task Description: (?:\S+\/)?codex exec .*?--ephemeral(?:\s|$)/m.test(text)) {
				(result.jobs ??= new Map()).set(task, started);
			}
		} else if (step.source === 'SYSTEM' && step.type === 'SYSTEM_MESSAGE' && (result.jobs?.size || result.timers?.size)) {
			const message = /^\[Message\] timestamp=(\S+) sender=(\S+) priority=\S+ content=(.*)$/m.exec(text);
			if (!message) { continue; }
			const [, timestamp, sender, content] = message;
			// Restart notices can arrive after a replacement task has started.
			if (sender === 'system' && content.startsWith('[Notice] All your background tasks have been stopped')) {
				const stopped = Date.parse(timestamp);
				// Scheduled wakes can still be delivered after a server restart.
				for (const [task, started] of result.jobs ?? []) {
					if (started <= stopped) { result.jobs?.delete(task); }
				}
			} else if (sender.startsWith(owner + '/')) {
				const end = /^Task id "([^"]+)" (?:finished|was cancelled|was canceled|failed)\b/.exec(content);
				const task = sender.slice(owner.length + 1);
				// Timer messages carry the scheduled prompt, not a fixed finish string.
				const timer = result.timers?.get(task);
				if (timer && timer.started <= Date.parse(timestamp)) { result.timers?.delete(task); }
				const started = result.jobs?.get(task);
				if (end?.[1] === sender && started !== undefined && started <= Date.parse(timestamp)) { result.jobs?.delete(task); }
			}
		}
	}
	return result;
}

// Codex exec --ephemeral has no thread index entry. Use the native header
// to distinguish simultaneous workers of the same model within a project.
async function codexTask(dir: string, parent: LiveSession, task: string, created: number): Promise<LiveSession | undefined> {
	const handle = await fs.open(path.join(dir, 'tasks', task + '.log'), 'r');
	try {
		const bytes = Buffer.allocUnsafe(16 * 1024);
		const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
		const start = bytes.toString('utf8', 0, bytesRead);
		const header = start.slice(0, 2048);
		if (!header.startsWith('OpenAI Codex v')) { return; }
		const id = /^session id: ([a-f0-9-]{36})\r?$/m.exec(header)?.[1];
		if (!id) { return; }
		const model = /^model: ([\w.-]+)/m.exec(header)?.[1];
		const { size, mtimeMs: updated } = await handle.stat();
		// Large tool results can displace the latest exec marker from the
		// tail. Check both ends and never count a prompt echo by itself.
		const tail = size > bytesRead
			? bytes.toString('utf8', 0, (await handle.read(bytes, 0, bytes.length, size - bytes.length)).bytesRead)
			: start;
		if (/\ntokens used\r?\n[\d,]+\s*$/.test(tail)) { return; }
		const output = /\n(?:codex|exec|thinking)\r?\n/;
		const working = output.test(start) || output.test(tail);
		return {
			engine: 'codex', id, model, cwd: parent.cwd, created, updated, readOnly: true,
			parentEngine: parent.engine, parentId: parent.id, taskId: parent.id + '/' + task,
			label: `Codex · #${task.slice(5)}`, activity: working ? openTurnActivity(updated) : 'waiting',
		};
	} finally { await handle.close(); }
}

interface AgyRow {
	status: string; pending: number; parent_conversation_id: string; agent_name?: string;
	id: string; title: string; workspace_uris: string; last_modified_time: string;
	last_user_input_step_index: number; last_user_input_time: string;
}

function workspace(raw: string): string {
	try {
		const paths = (JSON.parse(raw) as string[]).map(uri => uri.startsWith('file:') ? fileURLToPath(uri) : uri).filter(p => path.isAbsolute(p));
		return paths.find(p => ![os.homedir(), '/tmp', '/private/tmp'].includes(p)) ?? paths[0] ?? os.homedir();
	} catch { return os.homedir(); }
}

interface DshRecord {
	identity: { createdAt: number; cwd: string; parentSessionId?: string };
	rows: {
		turnBoundary: { val: { openTurnStartSeq: number | null } };
		workingDirectory?: { val: string };
		title?: { val: string };
		subagent?: { val: { parentSessionId?: string; origin?: string } };
		userQuestions?: { val: { questions: { active: unknown[] } } };
	};
}

interface ClineRow {
	id: string; cwd: string; started_at: string; updated_at: string; status: string; messages_path: string; title: string; parent_session_id?: string;
}

async function clineSessions(since: number): Promise<LiveSession[]> {
	const dir = path.join(process.env.CLINE_DIR?.trim() || path.join(os.homedir(), '.cline'), 'data', 'db');
	const rows = query<ClineRow>(path.join(dir, 'sessions.db'), `
		SELECT session_id AS id, parent_session_id, cwd, started_at, updated_at, status, messages_path, json_extract(metadata_json, '$.title') AS title
		FROM sessions WHERE ended_at IS NULL AND status IN ('running', 'pending')
		ORDER BY updated_at DESC`);
	if (!rows.length) { return []; }
	const hubs = (await fs.readdir(dir)).filter(name => /^hub-events-.*\.db$/.test(name));
	const sessions: LiveSession[] = [];
	for (const row of rows) {
		const created = Date.parse(row.started_at);
		// Each owner has its own indexed event log. Skip heartbeats and UI changes.
		const latest = hubs.flatMap(name => query<{ event: string; created_at: number }>(path.join(dir, name), `
			SELECT event, created_at FROM hub_events WHERE session_id = ? AND created_at >= ? AND (
				event IN ('run.started', 'run.completed', 'run.aborted', 'run.failed', 'run.interrupted', 'agent.done')
				OR event GLOB 'assistant.*' OR event GLOB 'reasoning.*' OR event GLOB 'tool.*'
				OR event GLOB 'approval.*' OR event GLOB 'capability.*')
			ORDER BY sequence DESC LIMIT 1`, row.id, Math.max(created, since))).sort((a, b) => b.created_at - a.created_at)[0];
		if (latest && /^(run\.(completed|aborted|failed|interrupted)|agent\.done)$/.test(latest.event)) { continue; }
		const updated = Math.max(Date.parse(row.updated_at), latest?.created_at ?? 0);
		if (updated < since || !row.cwd) { continue; }
		const work = row.status === 'running' && latest && /^(assistant|reasoning|tool)\./.test(latest.event);
		sessions.push({
			engine: 'cline', id: row.id, parentId: row.parent_session_id || undefined, cwd: row.cwd, created, updated, file: row.messages_path || undefined,
			label: row.title || `Cline Session ${row.id.slice(0, 8)}`, activity: work ? 'running' : 'waiting',
		});
	}
	return sessions;
}

export function parseAntigravityAnnotationTitle(text: string): string | undefined {
	const match = /^title\s*:\s*("(?:[^"\\\r\n]|\\.)*")/m.exec(text);
	if (!match) { return undefined; }
	try {
		const parsed = JSON.parse(match[1]);
		return typeof parsed === 'string' && parsed.trim() ? parsed.trim() : undefined;
	} catch {
		return undefined;
	}
}

const annotationTitleCache = new Map<string, { mtimeMs: number; size: number; title?: string }>();

export async function readAntigravityAnnotationTitle(home: string, id: string): Promise<{ readonly title?: string; readonly mtimeMs: number } | undefined> {
	const file = path.join(home, 'annotations', id + '.pbtxt');
	let stat;
	try {
		stat = await fs.stat(file);
	} catch {
		annotationTitleCache.delete(file);
		return undefined;
	}
	const cached = annotationTitleCache.get(file);
	if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
		return { title: cached.title, mtimeMs: stat.mtimeMs };
	}
	try {
		const text = await fs.readFile(file, 'utf8');
		const title = parseAntigravityAnnotationTitle(text);
		if (annotationTitleCache.has(file)) { annotationTitleCache.delete(file); }
		annotationTitleCache.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, title });
		while (annotationTitleCache.size > 512) {
			const oldest = annotationTitleCache.keys().next().value;
			if (oldest === undefined) { break; }
			annotationTitleCache.delete(oldest);
		}
		return { title, mtimeMs: stat.mtimeMs };
	} catch {
		annotationTitleCache.delete(file);
		return undefined;
	}
}

export class AcpLiveSessions {
	private readonly tails = new Map<string, { size: number; mtimeMs: number; seen: number; cascade: Cascade }>();
	private dshDirectoryTime = 0;
	private dshOpen: Array<NativeSession & { start: number; blocked: boolean }> = [];

	private readAnnotationTitle(home: string, id: string): Promise<{ readonly title?: string; readonly mtimeMs: number } | undefined> {
		return readAntigravityAnnotationTitle(home, id);
	}

	private async tail(file: string, owner?: string): Promise<Cascade> {
		const { size, mtimeMs } = await fs.stat(file);
		const old = this.tails.get(file);
		if (size === old?.size && mtimeMs === old.mtimeMs) { old.seen = Date.now(); return old.cascade; }
		const handle = await fs.open(file, 'r');
		try {
			const bytes = Buffer.allocUnsafe(Math.min(size, (owner ? 256 : 64) * 1024));
			const { bytesRead } = await handle.read(bytes, 0, bytes.length, size - bytes.length);
			const data = bytes.subarray(0, bytesRead);
			const cascade = owner ? cascadeTail(data, owner) : { signal: await lastDshSignal(data, file.endsWith('.zstd')) };
			cascade.mtimeMs = mtimeMs;
			this.tails.set(file, { size, mtimeMs, seen: Date.now(), cascade });
			return cascade;
		} finally { await handle.close(); }
	}

	private async antigravity(source: string, since: number): Promise<LiveSession[]> {
		const home = path.join(os.homedir(), '.gemini', source);
		// IDE and CLI mirror one another's conversations with stale or idle status.
		// Only the owning index can report the live cascade.
		const file = path.join(home, 'conversation_summaries.db');
		const columns = query<{ name: string }>(file, 'PRAGMA table_info(conversation_summaries)').map(c => c.name);
		if (!columns.length) { return []; }
		const pending = columns.includes('not_fully_idle') ? 'not_fully_idle = 1' : '0';
		const rows = query<AgyRow>(file, `
			SELECT conversation_id AS id, title, workspace_uris, last_modified_time, status, (${pending}) AS pending, parent_conversation_id,
				last_user_input_step_index, last_user_input_time ${columns.includes('agent_name') ? ', agent_name' : ''}
			FROM conversation_summaries WHERE app_data_dir = ? AND COALESCE(killed, 0) = 0
			AND (
				status IN ('CASCADE_RUN_STATUS_RUNNING', 'CASCADE_RUN_STATUS_BUSY')
				OR (last_modified_time >= '1970-01-01' AND status = 'CASCADE_RUN_STATUS_IDLE' AND (${pending} OR last_modified_time >= ?)))
			ORDER BY last_modified_time DESC`, source, new Date(since).toISOString().slice(0, 19).replace('T', ' '));
		const sessions: LiveSession[] = [];
		for (const row of rows) {
			if (!/^[\w-]+$/.test(row.id)) { continue; }
			const dir = path.join(home, 'brain', row.id, '.system_generated');
			const read = (name: string) => this.tail(path.join(dir, 'logs', name), row.id);
			const { signal, model, jobs, timers, mtimeMs, userInputAt }: Cascade = await read('transcript.jsonl')
				.catch(() => read('transcript_full.jsonl')).catch(() => ({}));
			const idle = row.status === 'CASCADE_RUN_STATUS_IDLE';
			const nativePending = idle && !!row.pending;
			const modifiedAt = validTimestamp(row.last_modified_time);
			const userInputRowAt = validTimestamp(row.last_user_input_time);
			// Evaluate time at each snapshot even when the transcript hasn't changed.
			// An idle index row alone never counts as an active session.
			const now = Date.now();
			let wakeAt: number | undefined;
			for (const timer of timers?.values() ?? []) {
				if (timer.started <= now && now < timer.wakeAt && timer.started >= Math.floor(userInputRowAt / 1000) * 1000) {
					wakeAt = Math.min(wakeAt ?? Infinity, timer.wakeAt);
				}
			}
			if (idle && !nativePending && !wakeAt) { continue; }
			// Brand-new CLI/print-mode conversations start with zero Go timestamps (0001-01-01)
			// until their first turn completes; derive real recency from transcript or conversation db.
			const fallbackMtime = !modifiedAt && !userInputRowAt && !mtimeMs
				? await fs.stat(path.join(home, 'conversations', row.id + '.db')).then(st => st.mtimeMs, () => 0)
				: 0;
			// Transcript timestamps have second precision. Use the step index as
			// the turn boundary when available, including two turns in one second.
			const current = signal && (row.last_user_input_step_index >= 0
				? signal.index > row.last_user_input_step_index
				: signal.at >= Math.floor(userInputRowAt / 1000) * 1000);
			const updated = Math.max(modifiedAt, userInputRowAt, signal?.at ?? 0, userInputAt ?? 0, mtimeMs ?? 0, fallbackMtime);
			// A pending cascade can sleep past the activity window. Only the owning
			// engine may assert that an otherwise idle conversation is outstanding.
			if (current && signal.state === 'end') { continue; }
			if (!modifiedAt && updated < since) { continue; }
			if (!row.pending && !wakeAt && updated < since) { continue; }
			const initialTurnRunning = !idle && !modifiedAt && row.last_user_input_step_index < 0 && updated >= since;
			const annotation = await this.readAnnotationTitle(home, row.id);
			const dbTitle = typeof row.title === 'string' ? row.title.trim() : '';
			const resolvedTitle = annotation?.title || dbTitle;
			const finalUpdated = Math.max(updated, annotation?.mtimeMs ?? 0);
			const parent: LiveSession = {
				engine: 'antigravity', id: row.id, cwd: workspace(row.workspace_uris), created: updated, updated: finalUpdated,
				parentId: row.parent_conversation_id || undefined, agentName: row.agent_name || undefined, model, nativePending,
				label: resolvedTitle || `${row.agent_name || model || 'Antigravity'} · ${row.id.slice(0, 8)}`,
				...(annotation?.title ? { customLabel: true } : {}),
				wakeAt,
				activity: wakeAt || (!idle && ((current && signal.state === 'work') || (initialTurnRunning && (!current || signal.state !== 'wait')))) ? 'running' : 'waiting',
			};
			sessions.push(parent);
			for (const [task, created] of jobs ?? []) {
				const worker = await codexTask(dir, parent, task, created).catch(() => undefined);
				if (worker) { sessions.push(worker); }
			}
		}
		return sessions;
	}

	private async dsh(since: number): Promise<LiveSession[]> {
		const home = process.env.DSH_HOME?.trim() || path.join(os.homedir(), '.dsh');
		const dir = path.join(home, 'storages', 'session_projcache', 'sessions');
		// DSH atomically renames a checkpoint on each flush (including turn/end).
		const { mtimeMs } = await fs.stat(dir);
		if (mtimeMs !== this.dshDirectoryTime) {
			const open: typeof this.dshOpen = [];
			const names = (await fs.readdir(dir)).filter(name => name.endsWith('.json'));
			const readCheckpoint = async (name: string) => {
				const file = path.join(dir, name);
				const updated = (await fs.stat(file)).mtimeMs;
				if (updated < since) { return; }
				const { identity, rows } = JSON.parse(await fs.readFile(file, 'utf8')).record as DshRecord;
				const start = rows.turnBoundary.val.openTurnStartSeq;
				const child = rows.subagent?.val;
				if (typeof start !== 'number') { return; }
				const id = name.slice(0, -5);
				if (!/^[\w-]+$/.test(id)) { return; }
				// Use the same project key as beginDshTurnUsage.
				const key = identity.cwd.replace(/[\\/:]+/g, '-').replace(/^-+/, '')
					.replace(/[^A-Za-z0-9._-]/g, c => '~' + c.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')) || 'root';
				const root = path.join(home, 'sessions', `--${key.slice(0, 251)}--`, id);
				const log = (await fs.readdir(root).catch(() => [])).find(f => /^session(?:\.v\d+)?\.jsonl(?:\.zstd)?$/.test(f));
				open.push({
					id, parentId: identity.parentSessionId || child?.parentSessionId, cwd: rows.workingDirectory?.val || identity.cwd, created: identity.createdAt, updated,
					label: rows.title?.val || `DeepSeek Harness ${id.slice(0, 8)}`, file: log && path.join(root, log),
					start, blocked: !!rows.userQuestions?.val.questions.active.length,
				});
			};
			await Promise.all(names.map(name => readCheckpoint(name).catch(() => undefined)));
			this.dshOpen = open;
			this.dshDirectoryTime = mtimeMs;
		}
		const sessions: LiveSession[] = [];
		for (const { start, blocked, ...row } of this.dshOpen) {
			const signal = row.file ? await this.tail(row.file).then(tail => tail.signal, () => undefined) : undefined;
			const current = signal && signal.index >= start;
			const updated = Math.max(row.updated, signal?.at ?? 0);
			if (updated < since || (current && signal.state === 'end')) { continue; }
			sessions.push({
				...row, engine: 'dsh', updated,
				activity: !blocked && current && signal.state === 'work' ? 'running' : 'waiting',
			});
		}
		return sessions;
	}

	async active(): Promise<LiveSession[]> {
		const since = Date.now() - STALE_MS;
		for (const [file, entry] of this.tails) {
			if (entry.seen < since) { this.tails.delete(file); }
		}
		const sources = [this.antigravity('antigravity', since), this.antigravity('antigravity-cli', since), this.dsh(since), clineSessions(since)];
		return (await Promise.all(sources.map(source => source.catch(() => [])))).flat();
	}
}
