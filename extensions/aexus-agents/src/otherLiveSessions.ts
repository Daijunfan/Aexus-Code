/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { watch, type FSWatcher } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { encodeClaudeProjectSlug } from './cloudTransport.ts';
import { isBlockingClaudeTool } from './engineAdapterHelpers.ts';
import { type LiveSession, openTurnActivity, STALE_MS } from './sessionActivity.ts';

type Signal = { updated: number; state: 'working' | 'waiting' | 'finished'; model?: string; cwd?: string };
type ClaudeChild = { sessionId: string; agentId: string };

async function readBlock(handle: fs.FileHandle, offset: number, length: number): Promise<string> {
	const buffer = Buffer.allocUnsafe(length);
	const { bytesRead } = await handle.read(buffer, 0, length, offset);
	return buffer.toString('utf8', 0, bytesRead);
}

// Only the last turn event counts. Titles, snapshots and API request metadata
// can keep changing even when a turn has stopped making progress.
function lastSignal(tail: string, engine: 'pi' | 'claude', child?: ClaudeChild): Signal | undefined {
	for (const line of tail.split('\n').reverse()) {
		if (!line.startsWith('{')) { continue; }
		let entry;
		try { entry = JSON.parse(line); } catch { continue; }
		const message = entry.message;
		const updated = Date.parse(entry.timestamp);
		if (!Number.isFinite(updated)) { continue; }
		if (engine === 'pi') {
			if (entry.type !== 'message') { continue; }
			if (message?.role === 'user') { return { updated, state: 'waiting' }; }
			if (message?.role === 'toolResult') { return { updated, state: 'working' }; }
			if (message?.role === 'assistant') {
				return { updated, state: message.stopReason === 'toolUse' ? 'working' : 'finished' };
			}
		} else {
			if (child ? !entry.isSidechain || entry.sessionId !== child.sessionId || entry.agentId !== child.agentId : entry.isSidechain) { continue; }
			const detail = { updated, cwd: entry.cwd, model: message?.model };
			if (entry.type === 'system') {
				if (entry.subtype === 'turn_duration') { return { updated, state: 'finished' }; }
				if (entry.subtype === 'api_retry') { return { ...detail, state: 'waiting' }; }
			}
			if (entry.type !== 'user' && entry.type !== 'assistant') { continue; }
			const parts: { type: string; name?: string; text?: string; input?: unknown }[] = Array.isArray(message?.content) ? message.content : [];
			if (entry.type === 'user') {
				const text = typeof message?.content === 'string' ? message.content : parts[0]?.text;
				if (text?.startsWith('[Request interrupted')) { return { updated, state: 'finished' }; }
				if (entry.isMeta) { continue; }
				return { ...detail, state: parts.some(p => p.type === 'tool_result') ? 'working' : 'waiting' };
			}
			if (entry.isApiErrorMessage || entry.is_error || entry.error || (message?.stop_reason && message.stop_reason !== 'tool_use')) {
				return { updated, state: 'finished' };
			}
			if (parts.some(p => p.type === 'tool_use' && isBlockingClaudeTool(p))) { return { ...detail, state: 'waiting' }; }
			if (parts.some(p => p.type === 'thinking' || p.type === 'tool_use' || (p.type === 'text' && p.text))) {
				return { ...detail, state: 'working' };
			}
		}
	}
	return undefined;
}

function lastClaudeCustomTitle(tail: string, child?: ClaudeChild): string | undefined {
	for (const line of tail.split('\n').reverse()) {
		if (!line.startsWith('{') || !line.includes('"custom-title"')) { continue; }
		try {
			const entry = JSON.parse(line) as { type?: unknown; customTitle?: unknown; isSidechain?: unknown; sessionId?: unknown; agentId?: unknown };
			if (entry.type !== 'custom-title' || typeof entry.customTitle !== 'string') { continue; }
			if (child ? !entry.isSidechain || entry.sessionId !== child.sessionId || entry.agentId !== child.agentId : entry.isSidechain) { continue; }
			const title = entry.customTitle.trim();
			if (title) { return title; }
		} catch { /* Truncated or malformed JSONL line. */ }
	}
	return undefined;
}

async function transcript(file: string, engine: 'pi' | 'claude', size: number, child?: ClaudeChild) {
	const handle = await fs.open(file, 'r');
	try {
		const start = Math.max(0, size - 128 * 1024);
		const tail = await readBlock(handle, start, size - start);
		const slice = start ? tail.slice(tail.indexOf('\n') + 1) : tail;
		const signal = lastSignal(slice, engine, child);
		if (engine === 'claude') {
			return { signal, customTitle: lastClaudeCustomTitle(slice, child) };
		}
		if (!signal || signal.state === 'finished') { return { signal }; }
		const head = start ? await readBlock(handle, 0, 4096) : tail;
		return { signal, header: JSON.parse(head.split('\n', 1)[0]) };
	} finally {
		await handle.close();
	}
}

// Both engines store messages in the same SQLite schema. Read only the last
// message of recent sessions, never message text, tool input or output.
function databaseSessions(engine: 'kilo' | 'opencode', since: number): LiveSession[] {
	const data = process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share');
	const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
	const db = new DatabaseSync(path.join(data, engine, engine + '.db'), { readOnly: true });
	try {
		const rows = db.prepare(`
			SELECT s.id, s.parent_id, s.directory, s.title, s.time_created, m.time_updated,
				coalesce(json_extract(m.data, '$.modelID'), json_extract(m.data, '$.model.modelID')) AS model,
				json_extract(m.data, '$.agent') AS agent,
				json_extract(m.data, '$.role') AS role, p.time_updated AS progress,
				json_extract(p.data, '$.type') AS kind, json_extract(p.data, '$.state.status') AS status,
				json_extract(p.data, '$.tool') AS tool
			FROM (SELECT id, parent_id, directory, title, time_created FROM session WHERE time_archived IS NULL
				AND time_updated >= ?) s
			JOIN message m ON m.id = (SELECT id FROM message WHERE session_id = s.id ORDER BY time_created DESC, id DESC LIMIT 1)
			LEFT JOIN part p ON p.id = (SELECT id FROM part WHERE message_id = m.id ORDER BY time_updated DESC, id DESC LIMIT 1)
			WHERE json_extract(m.data, '$.error') IS NULL AND json_extract(m.data, '$.time.completed') IS NULL
				AND json_extract(m.data, '$.finish') IS NULL
		`).all(since);
		const sessions: LiveSession[] = [];
		for (const row of rows) {
			const updated = Math.max(Number(row.time_updated), Number(row.progress));
			if (updated < since || (row.role !== 'assistant' && row.role !== 'user')) { continue; }
			const tool = row.kind === 'tool' && (row.status === 'completed'
				|| (row.status === 'running' && row.tool !== 'question' && row.tool !== 'task'));
			const working = row.role === 'assistant' && (tool || row.kind === 'reasoning' || row.kind === 'text');
			sessions.push({
				engine, id: String(row.id), cwd: String(row.directory), label: String(row.title),
				parentId: row.parent_id ? String(row.parent_id) : undefined,
				model: typeof row.model === 'string' ? row.model : undefined,
				agentName: typeof row.agent === 'string' ? row.agent : undefined,
				created: Number(row.time_created), updated, activity: working ? (row.status === 'running' ? 'running' : openTurnActivity(Number(row.progress))) : 'waiting',
			});
		}
		return sessions;
	} finally {
		db.close();
	}
}

export class OtherLiveSessions {
	private readonly claudeCache = new Map<string, { size: number; mtime: number; signal?: Signal; customTitle?: string }>();
	private readonly claudeTitleSidecarCache = new Map<string, { size: number; mtimeMs: number; title?: string }>();
	private readonly piChanged = new Set<string>();
	private readonly piActive = new Map<string, LiveSession>();
	private piWatcher?: FSWatcher;

	dispose(): void {
		this.piWatcher?.close();
		this.piWatcher = undefined;
		this.piActive.clear();
		this.piChanged.clear();
		this.claudeCache.clear();
		this.claudeTitleSidecarCache.clear();
	}

	private async readClaudeTitleSidecar(file: string): Promise<{ readonly title?: string; readonly mtimeMs: number } | undefined> {
		const stat = await fs.stat(file).catch(() => undefined);
		if (!stat || !stat.isFile()) {
			this.claudeTitleSidecarCache.delete(file);
			return undefined;
		}
		const cached = this.claudeTitleSidecarCache.get(file);
		if (cached && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs) {
			return { title: cached.title, mtimeMs: stat.mtimeMs };
		}
		try {
			const parsed = JSON.parse(await fs.readFile(file, 'utf8')) as unknown;
			const raw = typeof parsed === 'string'
				? parsed
				: (parsed && typeof parsed === 'object'
					? ((parsed as { customTitle?: unknown; title?: unknown; name?: unknown }).customTitle
						?? (parsed as { title?: unknown }).title
						?? (parsed as { name?: unknown }).name)
					: undefined);
			const title = typeof raw === 'string' && raw.trim() ? raw.trim() : undefined;
			this.claudeTitleSidecarCache.set(file, { size: stat.size, mtimeMs: stat.mtimeMs, title });
			while (this.claudeTitleSidecarCache.size > 256) {
				const oldest = this.claudeTitleSidecarCache.keys().next().value;
				if (oldest === undefined) { break; }
				this.claudeTitleSidecarCache.delete(oldest);
			}
			return { title, mtimeMs: stat.mtimeMs };
		} catch {
			this.claudeTitleSidecarCache.delete(file);
			return undefined;
		}
	}

	private async claudeTranscript(file: string, current: Set<string>, since: number, child?: ClaudeChild) {
		const stat = await fs.stat(file).catch(() => undefined);
		if (!stat || stat.mtimeMs < since) { return undefined; }
		current.add(file);
		let cached = this.claudeCache.get(file);
		if (cached?.size !== stat.size || cached.mtime !== stat.mtimeMs) {
			const { signal, customTitle } = await transcript(file, 'claude', stat.size, child);
			cached = { size: stat.size, mtime: stat.mtimeMs, signal, customTitle };
			this.claudeCache.set(file, cached);
		}
		return { signal: cached.signal, customTitle: cached.customTitle, mtimeMs: stat.mtimeMs, created: stat.birthtimeMs };
	}

	private async claudeChildren(dir: string, sessionId: string, current: Set<string>, since: number): Promise<LiveSession[]> {
		const children: LiveSession[] = [];
		for (const name of await fs.readdir(dir).catch(() => [])) {
			const agentId = /^agent-([\w-]+)\.jsonl$/.exec(name)?.[1];
			if (!agentId) { continue; }
			const file = path.join(dir, name);
			const data = await this.claudeTranscript(file, current, since, { sessionId, agentId }).catch(() => undefined);
			if (!data?.signal?.cwd || data.signal.state === 'finished' || data.signal.updated < since) { continue; }
			const { signal, created } = data;
			// The sidecar can mark completion without another transcript write.
			const meta = await fs.readFile(file.replace(/\.jsonl$/, '.meta.json'), 'utf8').then(text => JSON.parse(text)).catch(() => undefined);
			if (meta?.finished) { continue; }
			children.push({
				engine: 'claude', id: `${sessionId}/${agentId}`, parentId: meta?.parentAgentId ? `${sessionId}/${meta.parentAgentId}` : sessionId,
				file, cwd: data.signal.cwd, readOnly: true, label: meta?.description || meta?.agentType || `Claude Agent ${agentId}`,
				model: signal.model || meta?.model, agentName: meta?.agentType, created, updated: signal.updated,
				activity: signal.state === 'working' ? 'running' : 'waiting',
			});
		}
		return children;
	}

	private async claude(since: number): Promise<LiveSession[]> {
		const home = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
		const root = path.join(home, 'sessions');
		const sessions: LiveSession[] = [];
		const current = new Set<string>();
		for (const name of await fs.readdir(root)) {
			if (!/^\d+\.json$/.test(name)) { continue; }
			try {
				const info = JSON.parse(await fs.readFile(path.join(root, name), 'utf8'));
				const { sessionId: id, cwd, status, statusUpdatedAt, startedAt, pid } = info;
				if (!id || !cwd || !/^[\w-]+$/.test(id) || pid <= 0 || name !== `${pid}.json`) { continue; }
				if (status && status !== 'busy' && status !== 'waiting') { continue; }
				process.kill(pid, 0); // Ignore stale registrations left behind by a terminated writer.
				const project = path.join(home, 'projects', encodeClaudeProjectSlug(cwd));
				const file = path.join(project, id + '.jsonl');
				sessions.push(...await this.claudeChildren(path.join(project, id, 'subagents'), id, current, since));
				const transcriptData = await this.claudeTranscript(file, current, since);
				const signal = transcriptData?.signal;
				const newTurn = status && statusUpdatedAt > (signal?.updated ?? 0);
				if (!newTurn && (!signal || signal.state === 'finished')) { continue; }
				const sidecar = await this.readClaudeTitleSidecar(path.join(project, id, 'custom-title.json'));
				const updated = Math.max(signal?.updated ?? 0, statusUpdatedAt || 0, sidecar?.mtimeMs ?? 0);
				if (updated < since) { continue; }
				const customTitle = sidecar?.title && (!transcriptData?.customTitle || sidecar.mtimeMs >= transcriptData.mtimeMs)
					? sidecar.title
					: (transcriptData?.customTitle || sidecar?.title);
				const infoName = typeof info.name === 'string' ? info.name.trim() : '';
				const working = !newTurn && status !== 'waiting' && !info.waitingFor && info.tempo !== 'blocked' && signal?.state === 'working';
				sessions.push({
					engine: 'claude', id, cwd, file,
					label: customTitle || infoName || `Claude Session ${id.slice(0, 8)}`,
					...(customTitle ? { customLabel: true } : {}),
					model: signal?.model,
					created: startedAt || updated, updated, activity: working ? 'running' : 'waiting',
				});
			} catch { /* The session may have exited while its registration was being read. */ }
		}
		for (const file of this.claudeCache.keys()) { if (!current.has(file)) { this.claudeCache.delete(file); } }
		return sessions;
	}

	private async pi(since: number): Promise<LiveSession[]> {
		const root = path.join(process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), '.pi', 'agent'), 'sessions');
		if (!this.piWatcher) {
			// Pi has no session index. Watch before listing to catch concurrent
			// appends, including resumptions inside an old project directory.
			this.piWatcher = watch(root, { recursive: true, persistent: false }, (_, name) => {
				if (name?.endsWith('.jsonl')) { this.piChanged.add(path.join(root, name)); }
			});
			this.piWatcher.on('error', () => this.dispose());
			for (const entry of await fs.readdir(root, { recursive: true, withFileTypes: true })) {
				if (entry.isFile() && entry.name.endsWith('.jsonl')) { this.piChanged.add(path.join(entry.parentPath, entry.name)); }
			}
		}
		const files = [...this.piChanged];
		this.piChanged.clear();
		for (const file of files) {
			this.piActive.delete(file);
			try {
				const { size, mtimeMs } = await fs.stat(file);
				if (mtimeMs < since) { continue; }
				const { signal, header } = await transcript(file, 'pi', size);
				if (header?.type !== 'session' || !header.id || !header.cwd || !signal || signal.updated < since) { continue; }
				this.piActive.set(file, {
					engine: 'pi', id: header.id, cwd: header.cwd, file, label: `Pi Session ${header.id.slice(0, 8)}`,
					created: Date.parse(header.timestamp), updated: signal.updated, activity: signal.state === 'working' ? 'running' : 'waiting',
				});
			} catch { /* Deleted or partially written. */ }
		}
		for (const [file, session] of this.piActive) {
			if (session.updated < since) { this.piActive.delete(file); }
		}
		return [...this.piActive.values()];
	}

	async active(): Promise<LiveSession[]> {
		const since = Date.now() - STALE_MS;
		const sessions = (await Promise.all([this.claude(since).catch(() => []), this.pi(since).catch(() => [])])).flat();
		for (const engine of ['kilo', 'opencode'] as const) {
			try { sessions.push(...databaseSessions(engine, since)); } catch { /* Optional local database. */ }
		}
		return sessions;
	}
}
