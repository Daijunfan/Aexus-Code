/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { NativeSession } from './runtime';
import { codexPlan } from './codexProgress.ts';
import { ByteBoundedLruCache, estimateUtf8Bytes } from './lruCache.ts';
import { type LiveSession, openTurnActivity, type SessionProgress, STALE_MS } from './sessionActivity.ts';

const BLOCK = 256 * 1024;
// A tool's name can follow several kilobytes of metadata.
const PREFIX = 8 * 1024;

interface TurnState {
	// Undefined means finished. Zero is an open turn waiting for work.
	readonly progressAt?: number;
	readonly executing?: boolean;
	readonly progress?: SessionProgress;
}

interface RolloutState extends TurnState {
	readonly size: number;
	readonly mtimeMs: number;
}

type IndexedThread = NativeSession & { model?: string; agentName?: string };

export interface CodexIndexTitle {
	readonly label: string;
	readonly updatedAt: number;
}

interface SessionIndexCacheEntry {
	readonly size: number;
	readonly mtimeMs: number;
	readonly titles: Map<string, CodexIndexTitle>;
}

const sessionIndexCache = new Map<string, SessionIndexCacheEntry>();

export async function readCodexSessionIndex(home = process.env.CODEX_HOME || path.join(os.homedir(), '.codex')): Promise<Map<string, CodexIndexTitle>> {
	const file = path.join(home, 'session_index.jsonl');
	let stat;
	try {
		stat = await fs.stat(file);
	} catch {
		sessionIndexCache.delete(file);
		return new Map();
	}
	const cached = sessionIndexCache.get(file);
	if (cached && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs) {
		return cached.titles;
	}
	const titles = new Map<string, CodexIndexTitle>();
	try {
		const content = await fs.readFile(file, 'utf8');
		for (const line of content.split('\n')) {
			if (!line) { continue; }
			try {
				const entry = JSON.parse(line) as { id?: unknown; thread_name?: unknown; title?: unknown; updated_at?: unknown };
				const id = typeof entry.id === 'string' ? entry.id.trim() : '';
				const rawLabel = typeof entry.thread_name === 'string'
					? entry.thread_name.trim()
					: (typeof entry.title === 'string' ? entry.title.trim() : '');
				if (!id || !rawLabel) { continue; }
				const parsedAt = typeof entry.updated_at === 'string' ? Date.parse(entry.updated_at) : NaN;
				const updatedAt = Number.isFinite(parsedAt) && parsedAt > 0 ? parsedAt : stat.mtimeMs;
				titles.set(id, { label: rawLabel, updatedAt });
			} catch { /* Incomplete trailing JSONL append. */ }
		}
	} catch {
		return new Map();
	}
	sessionIndexCache.set(file, { size: stat.size, mtimeMs: stat.mtimeMs, titles });
	while (sessionIndexCache.size > 16) {
		const oldest = sessionIndexCache.keys().next().value;
		if (oldest === undefined) { break; }
		sessionIndexCache.delete(oldest);
	}
	return titles;
}

function recentThreads(home: string, since: number): IndexedThread[] {
	// Codex Desktop multiplexes threads over one app-server. Its local index
	// tracks writes to resumed threads even when they were created months ago.
	const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
	const db = new DatabaseSync(path.join(home, 'state_5.sqlite'), { readOnly: true });
	try {
		// Older indexes carry spawn metadata only in source. An open edge
		// describes parentage, not a running turn.
		const columns = db.prepare('PRAGMA table_info(threads)').all().map(c => c.name);
		const hasTitle = columns.includes('title');
		const edges = db.prepare(`SELECT 1 FROM sqlite_schema WHERE name = 'thread_spawn_edges'`).get();
		const rows = db.prepare(`
			SELECT id, cwd, rollout_path, name ${hasTitle ? ', title' : ''}, created_at, updated_at, source
				${columns.includes('updated_at_ms') ? ', updated_at_ms' : ''}
				${columns.includes('model') ? ', model' : ''}
				${columns.includes('agent_nickname') ? ', agent_nickname' : ''}
				${edges ? ', parent_thread_id' : ''}
			FROM threads
			${edges ? 'LEFT JOIN thread_spawn_edges ON child_thread_id = threads.id' : ''}
			WHERE updated_at >= ? AND archived <> 1
			ORDER BY updated_at DESC
		`).all(Math.floor(since / 1000));
		const threads: IndexedThread[] = [];
		for (const row of rows) {
			let parentId = row.parent_thread_id ? String(row.parent_thread_id) : undefined;
			let agentName = row.agent_nickname ? String(row.agent_nickname) : undefined;
			if (typeof row.source === 'string' && row.source.includes('subagent')) {
				try {
					const spawn = JSON.parse(row.source).subagent?.thread_spawn;
					parentId ??= spawn?.parent_thread_id;
					agentName ??= spawn?.agent_nickname;
				} catch { /* Plain-text sources have no spawn metadata. */ }
				if (!parentId) { continue; }
			}
			const id = String(row.id);
			const rawName = typeof row.name === 'string' ? row.name.trim() : '';
			const rawTitle = hasTitle && typeof row.title === 'string' ? row.title.trim() : '';
			const resolvedTitle = rawName || rawTitle;
			threads.push({
				id, cwd: String(row.cwd), file: String(row.rollout_path),
				parentId, agentName, model: row.model ? String(row.model) : undefined,
				label: resolvedTitle || agentName || `Codex Session ${id.slice(0, 8)}`,
				...(rawName && rawName !== id ? { customLabel: true } : {}),
				created: Number(row.created_at) * 1000, updated: Number(row.updated_at_ms) || Number(row.updated_at) * 1000,
			});
		}
		return threads;
	} finally {
		db.close();
	}
}

// Inspect only event envelopes. Quoted tool output and nested messages must
// never change the parent's state. A user submission doesn't advance a turn.
function progressSignal(type: string, detail: string): 'work' | 'wait' | undefined {
	switch (type) {
		case 'exec_approval_request': case 'apply_patch_approval_request':
		case 'request_user_input': case 'elicitation_request': case 'stream_error':
			return 'wait';
		case 'function_call': case 'custom_tool_call':
			return /"name":"(?:wait|wait_agent|request_user_input)"/.test(detail) ? 'wait' : 'work';
		case 'reasoning': case 'agent_reasoning': case 'agent_message': case 'plan_update':
		case 'exec_command_begin': case 'exec_command_end': case 'exec_command_output_delta':
		case 'function_call_output': case 'custom_tool_call_output': case 'web_search_call':
			return 'work';
		case 'message':
			return /"role":"assistant"/.test(detail) ? 'work' : undefined;
		case 'item_completed': case 'item_started':
			return /"item":\{"type":"(?:AgentMessage|Reasoning|CommandExecution|McpToolCall|FileChange|WebSearch|ImageView)"/.test(detail) ? 'work' : undefined;
	}
	return undefined;
}

function readPlan(line: string): SessionProgress | undefined {
	try {
		const { type, payload } = JSON.parse(line);
		if (type === 'event_msg' && payload.type === 'plan_update') { return codexPlan(payload.plan); }
		if (type === 'response_item' && payload.type === 'function_call' && payload.name === 'update_plan') {
			return codexPlan(JSON.parse(payload.arguments).plan);
		}
	} catch { /* Incomplete or truncated plan. */ }
	return undefined;
}

async function readTurnState(file: string, size: number, mtimeMs: number, previous?: RolloutState): Promise<TurnState> {
	const start = previous ? Math.max(0, previous.size - PREFIX) : 0;
	const buffer = Buffer.allocUnsafe(Math.min(size - start, BLOCK + PREFIX));
	const handle = await fs.open(file, 'r');
	let latest: number | undefined;
	let latestPlan: SessionProgress | undefined;
	let executing: boolean | undefined;
	try {
		for (let end = size; end > start; end -= BLOCK) {
			const pos = Math.max(start, end - BLOCK);
			const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, size - pos), pos);
			const block = buffer.toString('latin1', 0, bytesRead);
			// Metadata order differs across writers. Restrict the match to
			// top-level scalar fields before the payload, never arbitrary text.
			const events = block.matchAll(/^\{((?:"(?:timestamp|type)":"[^"\n]+",|"ordinal":\d+,){1,3})"payload":\{"type":"([^"\n]+)"/gm);
			let boundary: 'start' | 'end' | undefined;
			let progress: number | undefined;
			let toolActive: boolean | undefined;
			let startedAt: number | undefined;
			let plan: SessionProgress | undefined;
			for (const event of events) {
				if (event.index + pos >= end) { break; }
				if (!/"type":"(?:event_msg|response_item)"/.test(event[1])) { continue; }
				const type = event[2];
				if (type === 'task_started' || type === 'task_complete' || type === 'turn_aborted') {
					boundary = type === 'task_started' ? 'start' : 'end';
					const timestamp = /"timestamp":"([^"]+)"/.exec(event[1])?.[1];
					startedAt = timestamp ? Date.parse(timestamp) : undefined;
					progress = undefined;
					toolActive = undefined;
					plan = undefined;
					continue;
				}
				const mayHavePlan = !latestPlan && (type === 'plan_update' || type === 'function_call');
				if (latest !== undefined && !mayHavePlan) { continue; }
				const lineEnd = block.indexOf('\n', event.index);
				const detail = block.slice(event.index, Math.min(event.index + PREFIX, lineEnd < 0 ? block.length : lineEnd));
				if (mayHavePlan && (type === 'plan_update' || detail.includes('"name":"update_plan"'))) {
					plan = readPlan(buffer.toString('utf8', event.index, event.index + detail.length)) ?? plan;
				}
				if (latest !== undefined) { continue; }
				const signal = progressSignal(type, detail);
				if (signal) {
					const timestamp = /"timestamp":"([^"]+)"/.exec(event[1])?.[1];
					const fallback = previous && event.index + pos < previous.size ? previous.progressAt : mtimeMs;
					// A long running command can be silent until its result arrives.
					toolActive = type === 'exec_command_begin' || type === 'exec_command_output_delta' || type === 'web_search_call';
					progress = signal === 'wait' ? 0 : (timestamp ? Date.parse(timestamp) : fallback);
				}
			}
			executing ??= toolActive;
			latest ??= progress;
			latestPlan ??= plan;
			if (boundary === 'end') { return {}; }
			if (boundary === 'start') { return { progressAt: latest ?? 0, executing, progress: { startedAt, ...latestPlan } }; }
		}
		return previous?.progressAt === undefined ? {} : {
			progressAt: latest ?? previous.progressAt, executing: executing ?? previous.executing,
			progress: { ...previous.progress, ...latestPlan },
		};
	} finally {
		await handle.close();
	}
}

// Goals outlive turns and can change without a rollout write. Look up only
// active threads by primary key, including on older single-database installs.
async function addActiveGoals(home: string, sessions: LiveSession[]): Promise<void> {
	if (!sessions.length) { return; }
	try {
		const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
		const goals = path.join(home, 'goals_1.sqlite');
		const hasGoalsDb = await fs.access(goals).then(() => true, () => false);
		const db = new DatabaseSync(hasGoalsDb ? goals : path.join(home, 'state_5.sqlite'), { readOnly: true });
		try {
			const query = db.prepare(`SELECT objective FROM thread_goals WHERE thread_id = ? AND status = 'active'`);
			for (const session of sessions) {
				const goal = query.get(session.id)?.objective;
				if (typeof goal === 'string' && goal.trim()) { session.progress = { ...session.progress, goal: goal.trim() }; }
			}
		} finally { db.close(); }
	} catch { /* Goals are optional. */ }
}

export class CodexLiveSessions {
	private readonly cache = new ByteBoundedLruCache<string, RolloutState>({
		maxEntries: 512,
		maxBytes: 8 * 1024 * 1024,
		sizeOf: state => 32 + (state.progress ? estimateUtf8Bytes(JSON.stringify(state.progress)) : 0),
	});
	// Include completed threads even when an entire reply fell between polls.
	readonly recentUpdates = new Map<string, number>();
	// Track native/custom titles seen across recent threads and session_index.jsonl.
	readonly recentTitles = new Map<string, { readonly label: string; readonly updatedAt: number; readonly custom: boolean }>();

	async active(home = process.env.CODEX_HOME || path.join(os.homedir(), '.codex')): Promise<LiveSession[]> {
		const since = Date.now() - STALE_MS;
		this.recentUpdates.clear();
		this.recentTitles.clear();
		const indexTitles = await readCodexSessionIndex(home);
		for (const [id, entry] of indexTitles) {
			this.recentTitles.set(id, { label: entry.label, updatedAt: entry.updatedAt, custom: true });
		}
		let threads: IndexedThread[];
		try {
			threads = recentThreads(home, since);
		} catch {
			return [];
		}
		for (const thread of threads) {
			const indexed = indexTitles.get(thread.id);
			if (indexed) {
				thread.label = indexed.label;
				thread.customLabel = true;
				thread.updated = Math.max(thread.updated, indexed.updatedAt);
			}
			if (!thread.parentId) {
				this.recentUpdates.set(thread.id, thread.updated);
				if (indexed) {
					this.recentTitles.set(thread.id, { label: indexed.label, updatedAt: Math.max(thread.updated, indexed.updatedAt), custom: true });
				} else if (thread.label && !thread.label.startsWith('Codex Session ')) {
					this.recentTitles.set(thread.id, { label: thread.label, updatedAt: thread.updated, custom: Boolean(thread.customLabel) });
				}
			}
		}
		const files = new Set(threads.map(thread => thread.file));
		this.cache.deleteMatching(file => !files.has(file));
		const inspect = async (thread: IndexedThread) => {
			const file = thread.file!;
			try {
				const { size, mtimeMs } = await fs.stat(file);
				if (mtimeMs < since) { return undefined; }
				const old = this.cache.get(file);
				const state = old?.size === size && old.mtimeMs === mtimeMs
					? old
					: await readTurnState(file, size, mtimeMs, old && old.size < size ? old : undefined);
				if (state !== old) { this.cache.set(file, { size, mtimeMs, ...state }); }
				return state.progressAt === undefined ? undefined : { updated: Math.max(thread.updated, state.progressAt), activity: state.executing ? 'running' as const : openTurnActivity(state.progressAt), progress: state.progress };
			} catch {
				return undefined;
			}
		};
		// Bound simultaneous file descriptors and buffers, not the number of
		// sessions we can identify during a burst of activity.
		const sessions: LiveSession[] = [];
		for (let start = 0; start < threads.length; start += 8) {
			const batch = threads.slice(start, start + 8);
			const states = await Promise.all(batch.map(inspect));
			states.forEach((state, i) => {
				if (state) { sessions.push({ ...batch[i], engine: 'codex', ...state }); }
			});
		}
		await addActiveGoals(home, sessions);
		return sessions;
	}
}
