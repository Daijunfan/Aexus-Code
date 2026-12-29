/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as fs from 'node:fs/promises';
import { constants, createReadStream } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as readline from 'node:readline';
import * as zlib from 'node:zlib';
import { randomUUID } from 'node:crypto';
import * as vscode from 'vscode';
import {
	buildRemotePersistentPrefix,
	CloudHostTarget,
	encodeClaudeProjectSlug,
	execRemoteShell,
	inspectRemotePersistentSessionsByPrefix,
	joinRemotePath,
	posixQuote,
	psSingleQuote,
	readRemoteFileCached,
	readRemoteTextFile,
	readRemoteTextFilesBatch,
	resolveRemoteRealpath,
	terminateRemotePersistentSession,
	terminateRemotePersistentSessionsByPrefix,
} from './cloudTransport';
import { isBuiltInAnthropicClaudeModelId, readClaudeSettings } from './capabilities';
import { isBlockingClaudeTool, isClaudeEffortRejectedError, isOversizedClaudeUserEchoLine, mapClaudeEffortArg as mapClaudeEffortArgHelper, mapClaudeThinkingTokens as mapClaudeThinkingTokensHelper, sanitizeSensitiveErrorText, truncateToolPreview } from './engineAdapterHelpers';
import { LineByteAccumulator } from './lineByteAccumulator';
import { ByteBoundedLruCache, estimateUtf8Bytes, setBoundedMapEntry } from './lruCache';
import { capture, createTurnWorkReporter, emitThinkingProgress, EngineAttachment, EngineRuntime, EngineRuntimeCapabilities, EngineSendOptions, EngineThinkingLevel, EngineTurnTokenUsage, HistoryEntry, isAutonomousModeEnabled, NativeSession, prepareAgentChildEnv, prepareRemoteAgentChildEnv, raceWithCancellation, REMOTE_REATTACH_BACKOFFS_MS, shouldPreserveSessionId, spawnEngine, stopEngine, stopEngineWithFallback, waitForBackoffOrResume, verifyNativeHistoryFile } from './runtime';
import { createMultiStepTurnUsageAccumulator, normalizeProviderTokenUsage, withMatchingUsageSteps } from './usageTracker';

function estimateClaudeHistoryBytes(entries: readonly HistoryEntry[]): number {
	let total = 64;
	for (const entry of entries) {
		total += 64 + estimateUtf8Bytes(entry.text);
		if (typeof entry.thinking === 'string') {
			total += estimateUtf8Bytes(entry.thinking);
		} else if (Array.isArray(entry.thinking)) {
			for (const t of entry.thinking) { total += estimateUtf8Bytes(t); }
		}
		if (entry.images) {
			for (const img of entry.images) { total += estimateUtf8Bytes(img); }
		}
	}
	return total;
}

function stripLargeBase64ImagesForCache(entries: readonly HistoryEntry[]): HistoryEntry[] {
	return entries.map(entry => {
		if (!entry.images?.length) {
			return { ...entry };
		}
		const kept = entry.images.filter(img => !img.startsWith('data:image/') || img.length <= 16_384);
		return kept.length ? { ...entry, images: kept } : { ...entry, images: undefined };
	});
}

const claudeRemoteHistoryCache = new ByteBoundedLruCache<string, { readonly sig: string; readonly file: string; readonly entries: HistoryEntry[] }>({
	maxEntries: 8,
	maxBytes: 8 * 1024 * 1024,
	sizeOf: item => 128 + estimateUtf8Bytes(item.file) + estimateClaudeHistoryBytes(item.entries),
});

export function evictClaudeRemoteHistoryCache(authority: string | undefined, sessionId: string): void {
	const id = sessionId.trim();
	if (!id) { return; }
	const prefix = authority ? `${authority.trim().toLowerCase()}|` : undefined;
	claudeRemoteHistoryCache.deleteMatching(cacheKey => (!prefix || cacheKey.startsWith(prefix)) && cacheKey.endsWith(`|${id}`));
}

interface ContentPart { type: string; text?: string; source?: { type: 'base64'; media_type: string; data: string } }
interface ContentBlock extends ContentPart { thinking?: string; id?: string; name?: string; input?: unknown; tool_use_id?: string; is_error?: boolean; content?: unknown }
interface UsagePayload { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number; total_tokens?: number }
export interface ClaudeEvent {
	type: string;
	parent_tool_use_id?: string | null;
	subtype?: string;
	terminal_reason?: string;
	sessionId?: string;
	agentId?: string;
	uuid?: string;
	isMeta?: boolean;
	isReplay?: boolean;
	isApiErrorMessage?: boolean;
	cwd?: string;
	timestamp?: string;
	customTitle?: string;
	agentName?: string;
	message?: { content: string | ContentBlock[]; usage?: UsagePayload; model?: string };
	event?: { type: string; delta?: { type?: string; text?: string; thinking?: string; partial_json?: string }; content_block?: ContentBlock };
	estimated_tokens_delta?: number;
	request_id?: string;
	request?: { subtype: string; tool_name: string; input: object };
	tool_use_result?: unknown;
	result?: string;
	errors?: Array<string | { message?: string }>;
	error?: string | { message?: string };
	is_error?: boolean;
	slash_commands?: unknown;
	skills?: unknown;
	agents?: unknown;
	mcp_servers?: unknown;
	model?: string;
	permissionMode?: string;
	total_cost_usd?: number;
	duration_ms?: number;
	num_turns?: number;
	usage?: UsagePayload;
	modelUsage?: Record<string, unknown>;
}

export function extractClaudeErrorDetail(
	event: Pick<ClaudeEvent, 'result' | 'errors' | 'error'> | undefined,
	stderrText: string,
	fallbackMessage: string,
): string {
	const fromResult = typeof event?.result === 'string' ? event.result.trim() : '';
	const fromErrors = Array.isArray(event?.errors)
		? event.errors
			.map(item => typeof item === 'string'
				? item.trim()
				: (item && typeof item === 'object' && typeof item.message === 'string' ? item.message.trim() : ''))
			.filter(Boolean)
			.join('\n')
			.trim()
		: '';
	const fromErrorField = typeof event?.error === 'string'
		? event.error.trim()
		: (event?.error && typeof event.error === 'object' && typeof event.error.message === 'string'
			? event.error.message.trim()
			: '');
	const fromStderr = stderrText.trim();
	const raw = fromResult || fromErrors || fromErrorField || fromStderr;
	const sanitized = sanitizeSensitiveErrorText(raw);
	return sanitized || fallbackMessage;
}

interface ClaudeInitInfo {
	slashCommands: string[];
	skills: Array<{ name: string; description?: string }>;
	agents: string[];
	mcpServers: Array<{ name: string; status?: string }>;
	model?: string;
	permissionMode?: string;
}

interface ClaudeUsageStats {
	totalCostUsd?: number;
	durationMs?: number;
	numTurns?: number;
	inputTokens?: number;
	outputTokens?: number;
	cacheReadInputTokens?: number;
	cacheCreationInputTokens?: number;
	updatedAt: number;
}

function messageText(event: ClaudeEvent): string {
	const content = event.message?.content;
	return typeof content === 'string' ? content : (content ?? []).filter(part => part.type === 'text').map(part => part.text ?? '').join('\n');
}

export { encodeClaudeProjectSlug };

export function extractClaudeUserLabel(rawText: string): string | undefined {
	const cleaned = rawText.trim();
	if (!cleaned) {
		return undefined;
	}
	if (
		cleaned.startsWith('<local-command-caveat>')
		|| cleaned.startsWith('<command-name>')
		|| cleaned.startsWith('<system-reminder>')
		|| cleaned.startsWith('<task-notification>')
		|| cleaned.startsWith('[Request interrupted')
	) {
		return undefined;
	}
	const firstLine = cleaned.split(/\r?\n/).find(line => line.trim().length > 0)?.trim();
	return firstLine ? firstLine.slice(0, 100) : undefined;
}

function turnUsageFromPayload(
	usage: UsagePayload | undefined,
	durationMs?: number,
	costUsd?: number,
	model?: string,
	toolErrorCount = 0,
): EngineTurnTokenUsage {
	const normalized = normalizeProviderTokenUsage(usage ?? {}, {
		durationMs,
		costUsd,
		model,
		allowZeroTotal: true,
	}) ?? {
		inputTokens: 0,
		outputTokens: 0,
		cacheReadTokens: 0,
		cacheWriteTokens: 0,
		totalTokens: 0,
		...(durationMs !== undefined ? { durationMs } : {}),
		...(costUsd !== undefined ? { costUsd } : {}),
		...(model ? { model } : {}),
		estimated: false,
	};
	if (toolErrorCount > 0) {
		return {
			...normalized,
			hadToolError: true,
			toolErrorCount,
		};
	}
	return normalized;
}

function stringList(value: unknown): string[] {
	if (!Array.isArray(value)) {
		return [];
	}
	return value.map(item => {
		if (typeof item === 'string') {
			return item;
		}
		if (item && typeof item === 'object') {
			const record = item as Record<string, unknown>;
			for (const key of ['name', 'id', 'skill', 'command']) {
				if (typeof record[key] === 'string') {
					return record[key] as string;
				}
			}
		}
		return '';
	}).map(item => item.trim()).filter(Boolean);
}

function skillList(value: unknown): Array<{ name: string; description?: string }> {
	const names = stringList(value);
	return names.map(name => {
		let description: string | undefined;
		if (Array.isArray(value)) {
			const match = value.find(item => item && typeof item === 'object' && (item as Record<string, unknown>).name === name) as Record<string, unknown> | undefined;
			if (typeof match?.description === 'string') {
				description = match.description;
			}
		}
		return { name, description };
	});
}

function mcpServerList(value: unknown): Array<{ name: string; status?: string }> {
	if (!Array.isArray(value)) {
		return [];
	}
	const servers: Array<{ name: string; status?: string }> = [];
	for (const item of value) {
		if (typeof item === 'string' && item.trim()) {
			servers.push({ name: item.trim() });
			continue;
		}
		if (item && typeof item === 'object') {
			const record = item as Record<string, unknown>;
			const name = typeof record.name === 'string' ? record.name : typeof record.id === 'string' ? record.id : '';
			if (!name) {
				continue;
			}
			const status = typeof record.status === 'string' ? record.status : typeof record.state === 'string' ? record.state : undefined;
			servers.push({ name, status });
		}
	}
	return servers;
}

function numberOrUndefined(value: unknown): number | undefined {
	return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function shorten(value: string, max = 140): string {
	return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

function toolProgressText(name: string, input: unknown): string {
	const params = (input ?? {}) as Record<string, unknown>;
	const field = (key: string): string | undefined => {
		const value = params[key];
		return typeof value === 'string' && value.trim() ? value.trim() : undefined;
	};
	switch (name) {
		case 'Bash': {
			const command = field('command');
			return command ? vscode.l10n.t('Running command: {0}', shorten(command)) : vscode.l10n.t('Running a command…');
		}
		case 'Read': {
			const file = field('file_path');
			return file ? vscode.l10n.t('Reading file: {0}', file) : vscode.l10n.t('Reading a file…');
		}
		case 'Write': {
			const file = field('file_path');
			return file ? vscode.l10n.t('Writing file: {0}', file) : vscode.l10n.t('Writing a file…');
		}
		case 'Edit': {
			const file = field('file_path');
			return file ? vscode.l10n.t('Editing file: {0}', file) : vscode.l10n.t('Editing a file…');
		}
		case 'MultiEdit': {
			const file = field('file_path');
			return file ? vscode.l10n.t('Editing files: {0}', file) : vscode.l10n.t('Editing files…');
		}
		case 'NotebookEdit': {
			const file = field('notebook_path') ?? field('file_path');
			return file ? vscode.l10n.t('Editing notebook: {0}', file) : vscode.l10n.t('Editing a notebook…');
		}
		case 'Grep': {
			const pattern = field('pattern');
			return pattern ? vscode.l10n.t('Searching for: {0}', shorten(pattern)) : vscode.l10n.t('Searching the codebase…');
		}
		case 'Glob': {
			const pattern = field('pattern');
			return pattern ? vscode.l10n.t('Finding files: {0}', shorten(pattern)) : vscode.l10n.t('Finding files…');
		}
		case 'LS': {
			const directory = field('path');
			return directory ? vscode.l10n.t('Listing directory: {0}', directory) : vscode.l10n.t('Listing a directory…');
		}
		case 'Task': {
			const agent = field('description') ?? field('subagent_type');
			return agent ? vscode.l10n.t('Running subagent: {0}', agent) : vscode.l10n.t('Running a subagent…');
		}
		case 'WebFetch': {
			const url = field('url');
			return url ? vscode.l10n.t('Fetching: {0}', shorten(url)) : vscode.l10n.t('Fetching a web page…');
		}
		case 'WebSearch': {
			const query = field('query');
			return query ? vscode.l10n.t('Searching the web: {0}', shorten(query)) : vscode.l10n.t('Searching the web…');
		}
		case 'Skill': {
			const skill = field('skill') ?? field('command');
			return skill ? vscode.l10n.t('Invoking skill: {0}', skill) : vscode.l10n.t('Invoking a skill…');
		}
		default:
			return name.startsWith('mcp__')
				? vscode.l10n.t('Calling MCP tool: {0}', name.slice(5).replace(/__/g, ':'))
				: vscode.l10n.t('Calling tool: {0}', name);
	}
}

function imageMimeType(filePath: string): string {
	switch (path.extname(filePath).toLowerCase()) {
		case '.jpg':
		case '.jpeg':
			return 'image/jpeg';
		case '.gif':
			return 'image/gif';
		case '.webp':
			return 'image/webp';
		default:
			return 'image/png';
	}
}

function escapeTableCell(value: string): string {
	return value.replace(/\|/g, '\\|').replace(/\n/g, ' ');
}

function nameOfUsageReport(includeContext: boolean): string {
	return includeContext ? `### ${vscode.l10n.t('Claude context usage')}` : `### ${vscode.l10n.t('Claude session usage')}`;
}

function contextWindowLabel(model?: string): string {
	if (!model) {
		return vscode.l10n.t('Unknown');
	}
	const lower = model.toLowerCase();
	if (lower.includes('[1m]') || /(?:^|[\[\s:_(@-])1m(?:[\]\s)@_-]|$)/.test(lower)) {
		return '1,000,000 tokens';
	}
	const kMatch = /(?:^|[\[\s:_(@-])(4|8|16|32|64|128|200|256|400|512)k(?:[\]\s)@_-]|$)/.exec(lower);
	if (kMatch) {
		return `${(Number.parseInt(kMatch[1], 10) * 1_000).toLocaleString('en-US')} tokens`;
	}
	return '200,000 tokens';
}


export function claudeSubagent(id: string) {
	const match = /^([\w-]+)\/([\w-]+)$/.exec(id);
	if (!match) { return undefined; }
	const [, sessionId, agentId] = match;
	return {
		identity: { sessionId, agentId },
		relative: `${sessionId}/subagents/agent-${agentId}.jsonl`,
		matches: (event: ClaudeEvent) => event.sessionId === sessionId && event.agentId === agentId,
	};
}

export async function hasLocalClaudeTranscript(sessionId: string, cwd?: string, configDir?: string): Promise<boolean> {
	const safeId = sessionId.trim();
	const child = claudeSubagent(safeId);
	if (!safeId || (!child && /[\\/\0]/.test(safeId))) {
		return false;
	}
	const relative = child?.relative ?? safeId + '.jsonl';
	const baseConfigDir = configDir || process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
	const projectsRoot = path.join(baseConfigDir, 'projects');
	const checkedDirs = new Set<string>();

	if (cwd?.trim()) {
		const trimmedCwd = cwd.trim();
		const candidateSlugs = [encodeClaudeProjectSlug(trimmedCwd)];
		const realCwd = await fs.realpath(trimmedCwd).catch(() => undefined);
		if (realCwd) {
			const realSlug = encodeClaudeProjectSlug(realCwd);
			if (realSlug && !candidateSlugs.includes(realSlug)) {
				candidateSlugs.push(realSlug);
			}
		}
		for (const slug of candidateSlugs) {
			if (!slug) {
				continue;
			}
			checkedDirs.add(slug);
			try {
				const stat = await fs.stat(path.join(projectsRoot, slug, relative));
				if (stat.isFile() && stat.size > 0) {
					return true;
				}
			} catch { /* fallback to directory scan */ }
		}
	}

	try {
		const dirs = await fs.readdir(projectsRoot);
		for (const dir of dirs) {
			if (checkedDirs.has(dir)) {
				continue;
			}
			try {
				const stat = await fs.stat(path.join(projectsRoot, dir, relative));
				if (stat.isFile() && stat.size > 0) {
					return true;
				}
			} catch { /* check next project dir */ }
		}
	} catch { /* ignore absent projects directory */ }
	return false;
}

interface ClaudeLocalMetaCacheEntry {
	readonly mtimeMs: number;
	readonly size: number;
	readonly id?: string;
	readonly foundCwd?: string;
	readonly label?: string;
	readonly customLabel?: boolean;
}

const claudeLocalMetaCache = new Map<string, ClaudeLocalMetaCacheEntry>();

async function readClaudeHeadTailLines(filePath: string, fileSize: number): Promise<string[]> {
	const HEAD_BYTES = 64 * 1024;
	const TAIL_BYTES = 32 * 1024;
	const fh = await fs.open(filePath, 'r');
	try {
		if (fileSize <= HEAD_BYTES + TAIL_BYTES) {
			const buf = Buffer.allocUnsafe(Math.max(0, fileSize));
			const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
			return buf.subarray(0, bytesRead).toString('utf8').split(/\r?\n/);
		}
		const headBuf = Buffer.allocUnsafe(HEAD_BYTES);
		const tailBuf = Buffer.allocUnsafe(TAIL_BYTES);
		const [headRes, tailRes] = await Promise.all([
			fh.read(headBuf, 0, HEAD_BYTES, 0),
			fh.read(tailBuf, 0, TAIL_BYTES, Math.max(0, fileSize - TAIL_BYTES)),
		]);
		const headLines = headBuf.subarray(0, headRes.bytesRead).toString('utf8').split(/\r?\n/);
		const tailLines = tailBuf.subarray(0, tailRes.bytesRead).toString('utf8').split(/\r?\n/).slice(1);
		// A first prompt containing an inline image can span both samples, hiding the session ID.
		const partial = headLines.at(-1);
		if (partial?.includes('"image"') && partial.includes('"user"') && !tailLines.some(line => line.includes('"sessionId"'))) {
			const input = createReadStream(filePath, { start: headBuf.lastIndexOf(0x0a) + 1 });
			const lines = readline.createInterface({ input, crlfDelay: Infinity });
			try {
				for await (const line of lines) { headLines[headLines.length - 1] = line; break; }
			} finally { lines.close(); input.destroy(); }
		}
		return [...headLines, ...tailLines];
	} finally {
		await fh.close();
	}
}

export class ClaudeRuntime implements EngineRuntime {
	readonly id = 'claude';
	readonly name = 'Claude Code';
	private readonly running = new Set<ReturnType<typeof spawnEngine>>();
	private readonly runningBySession = new Map<string, Set<ReturnType<typeof spawnEngine>>>();
	private readonly activePersistentIdsBySession = new Map<string, Set<string>>();
	private readonly initBySession = new Map<string, ClaudeInitInfo>();
	private readonly usageBySession = new Map<string, ClaudeUsageStats>();
	private readonly lastTurnUsageBySession = new Map<string, EngineTurnTokenUsage>();
	private lastInit: ClaudeInitInfo | undefined;
	constructor(private readonly executable: string, readonly remoteTarget?: CloudHostTarget) { }

	private configDir(): string {
		return process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
	}

	private remoteHomePrefix(): string {
		if (this.remoteTarget?.remoteHome) {
			return joinRemotePath(this.remoteTarget.os, this.remoteTarget.remoteHome, '.claude');
		}
		return this.remoteTarget?.os === 'windows' ? '.claude' : '$HOME/.claude';
	}

	private async parseTranscriptLines(lines: Iterable<string> | AsyncIterable<string>, token: vscode.CancellationToken, child?: ReturnType<typeof claudeSubagent>): Promise<HistoryEntry[]> {
		const history: HistoryEntry[] = [];
		for await (const line of lines) {
			if (token.isCancellationRequested) { break; }
			if (!line.includes('"user"') && !line.includes('"assistant"')) { continue; }
			let event: ClaudeEvent;
			try { event = JSON.parse(line) as ClaudeEvent; } catch { continue; }
			if (child && !child.matches(event)) { continue; }
			if (event.type !== 'user' && event.type !== 'assistant') { continue; }
			const text = messageText(event);
			const content = event.message?.content;
			const images: string[] = [];
			const thinking: string[] = [];
			if (event.type === 'user' && Array.isArray(content)) {
				for (const { type, source } of content) {
					if (type === 'image' && source?.type === 'base64' && source.media_type?.startsWith('image/') && source.data) {
						images.push(`data:${source.media_type};base64,${source.data}`);
					}
				}
			}
			if (event.type === 'assistant' && Array.isArray(content)) {
				for (const block of content) {
					if (block.type === 'thinking' && typeof block.thinking === 'string' && block.thinking.trim()) {
						thinking.push(block.thinking);
					}
				}
			}
			if (text || images.length || thinking.length) {
				history.push({ id: event.uuid, role: event.type, text, isSystemInitiated: event.isMeta, ...(images.length ? { images } : {}), ...(thinking.length ? { thinking } : {}) });
			}
		}
		return history;
	}

	private async listRemote(token: vscode.CancellationToken, projectCwd?: string, nativeId?: string): Promise<NativeSession[]> {
		if (!this.remoteTarget || token.isCancellationRequested) {
			return [];
		}
		const child = nativeId && claudeSubagent(nativeId);
		const targetCwds: string[] = [];
		const targetSlugs: string[] = [];
		if (!nativeId && projectCwd?.trim()) {
			const canonical = projectCwd.trim();
			targetCwds.push(canonical);
			const realCwd = await resolveRemoteRealpath(this.remoteTarget, canonical, token).catch(() => undefined);
			if (realCwd && !targetCwds.includes(realCwd)) {
				targetCwds.push(realCwd);
			}
			for (const candidate of targetCwds) {
				const slug = encodeClaudeProjectSlug(candidate);
				if (slug && !targetSlugs.includes(slug)) {
					targetSlugs.push(slug);
				}
			}
		}

		const pyScript = [
			`import glob, json, os, sys`,
			`cfg = os.path.join(os.environ.get("CLAUDE_CONFIG_DIR") or os.path.expanduser("~/.claude"), "projects")`,
			`if not os.path.isdir(cfg): sys.exit(0)`,
			`target_slugs = json.loads(sys.argv[1])`,
			`canonical_cwd = sys.argv[2]`,
			`files = []`,
			`if target_slugs:`,
			`    seen_fp = set()`,
			`    for slug in target_slugs:`,
			`        d = os.path.join(cfg, slug)`,
			`        if not os.path.isdir(d): continue`,
			`        for name in os.listdir(d):`,
			`            if not name.endswith(".jsonl"): continue`,
			`            fp = os.path.join(d, name)`,
			`            if fp in seen_fp or not os.path.isfile(fp): continue`,
			`            seen_fp.add(fp)`,
			`            try: st = os.stat(fp)`,
			`            except OSError: continue`,
			`            files.append((st.st_mtime, st.st_ctime, st.st_size, fp, True))`,
			`else:`,
			`    for fp in glob.glob(os.path.join(cfg, "*", "*.jsonl")):`,
			nativeId ? `        if os.path.basename(fp) != ${JSON.stringify(nativeId + '.jsonl')}: continue` : '',
			`        if not os.path.isfile(fp): continue`,
			`        try: st = os.stat(fp)`,
			`        except OSError: continue`,
			`        files.append((st.st_mtime, st.st_ctime, st.st_size, fp, False))`,
			`files.sort(key=lambda x: x[0], reverse=True)`,
			`B_CT = b'"custom-title"'`,
			`B_AN = b'"agent-name"'`,
			`B_SID = b'"sessionId"'`,
			`B_CWD = b'"cwd"'`,
			`B_U1 = b'"type":"user"'`,
			`B_U2 = b'"type": "user"'`,
			`SKIP_PFX = ("<local-command-caveat>", "<command-name>", "<system-reminder>", "<task-notification>", "[Request interrupted")`,
			`def parse_title_lines(buf):`,
			`    ct = None; an = None`,
			`    for raw in buf.splitlines():`,
			`        if B_CT not in raw and B_AN not in raw: continue`,
			`        try: ev = json.loads(raw.decode("utf-8", "replace"))`,
			`        except Exception: continue`,
			`        if not isinstance(ev, dict): continue`,
			`        t = ev.get("type")`,
			`        if t == "custom-title" and isinstance(ev.get("customTitle"), str) and ev["customTitle"].strip(): ct = ev["customTitle"].strip()`,
			`        elif t == "agent-name" and isinstance(ev.get("agentName"), str) and ev["agentName"].strip(): an = ev["agentName"].strip()`,
			`    return ct, an`,
			`for mtime, ctime, fsize, fp, in_target_slug in files[:200]:`,
			`    sid = None; first_cwd = None; custom_title = None; agent_name = None; raw_user = None; first_ts = None`,
			`    try:`,
			`        with open(fp, "rb") as f:`,
			`            head_end = 0`,
			`            for _ in range(150):`,
			`                raw = f.readline()`,
			`                if not raw: break`,
			`                head_end = f.tell()`,
			`                want = (B_CT in raw or B_AN in raw)`,
			`                if not want and (not sid or not first_cwd) and (B_SID in raw or B_CWD in raw): want = True`,
			`                if not want and not raw_user and len(raw) < 524288 and (B_U1 in raw or B_U2 in raw): want = True`,
			`                if not want: continue`,
			`                try: ev = json.loads(raw.decode("utf-8", "replace"))`,
			`                except Exception: continue`,
			`                if not isinstance(ev, dict): continue`,
			`                if not sid and isinstance(ev.get("sessionId"), str) and ev["sessionId"]: sid = ev["sessionId"]`,
			`                if not first_cwd and isinstance(ev.get("cwd"), str) and ev["cwd"]: first_cwd = ev["cwd"]`,
			`                if not first_ts and isinstance(ev.get("timestamp"), str) and ev["timestamp"]: first_ts = ev["timestamp"]`,
			`                t = ev.get("type")`,
			`                if t == "custom-title" and isinstance(ev.get("customTitle"), str) and ev["customTitle"].strip(): custom_title = ev["customTitle"].strip()`,
			`                elif t == "agent-name" and isinstance(ev.get("agentName"), str) and ev["agentName"].strip(): agent_name = ev["agentName"].strip()`,
			`                elif t == "user" and not raw_user and not ev.get("isMeta"):`,
			`                    msg = ev.get("message")`,
			`                    content = msg.get("content") if isinstance(msg, dict) else None`,
			`                    txt = content if isinstance(content, str) else ("\\n".join(p.get("text", "") for p in content if isinstance(p, dict) and p.get("type") == "text" and isinstance(p.get("text"), str)) if isinstance(content, list) else "")`,
			`                    ts_s = txt.strip()`,
			`                    if ts_s and not ts_s.startswith(SKIP_PFX): raw_user = ts_s[:2000]`,
			`                if head_end > 1048576 and sid and first_cwd and raw_user: break`,
			`            if head_end < fsize:`,
			`                tail_start = max(head_end, fsize - 262144)`,
			`                f.seek(tail_start)`,
			`                tail_buf = f.read()`,
			`                t_ct, t_an = (parse_title_lines(tail_buf) if (B_CT in tail_buf or B_AN in tail_buf) else (None, None))`,
			`                if t_ct or t_an:`,
			`                    if t_ct: custom_title = t_ct`,
			`                    if t_an: agent_name = t_an`,
			`                elif tail_start > head_end and fsize <= 2097152:`,
			`                    f.seek(head_end)`,
			`                    pos = head_end; rem = b""`,
			`                    while pos < tail_start:`,
			`                        chunk = f.read(min(4194304, tail_start - pos))`,
			`                        if not chunk: break`,
			`                        pos += len(chunk)`,
			`                        buf = rem + chunk`,
			`                        nl = buf.rfind(b"\\n")`,
			`                        if nl >= 0: body, rem = buf[:nl + 1], buf[nl + 1:]`,
			`                        else: rem = (b"" if len(buf) > 8388608 else buf); continue`,
			`                        if B_CT in body or B_AN in body:`,
			`                            m_ct, m_an = parse_title_lines(body)`,
			`                            if m_ct: custom_title = m_ct`,
			`                            if m_an: agent_name = m_an`,
			`                    if rem and (B_CT in rem or B_AN in rem):`,
			`                        m_ct, m_an = parse_title_lines(rem)`,
			`                        if m_ct: custom_title = m_ct`,
			`                        if m_an: agent_name = m_an`,
			`    except OSError:`,
			`        continue`,
			`    base_id = os.path.splitext(os.path.basename(fp))[0]`,
			`    eff_id = sid or (base_id if (custom_title or agent_name or raw_user) else None)`,
			`    eff_cwd = (canonical_cwd if (in_target_slug and canonical_cwd) else first_cwd)`,
			`    if eff_id and eff_cwd:`,
			`        print("__AEX_CLAUDE_J__\\t" + json.dumps({"id": eff_id, "cwd": eff_cwd, "title": custom_title or agent_name or "", "rawUser": raw_user or "", "mtime": int(mtime * 1000), "ctime": int(ctime * 1000), "ts": first_ts or "", "file": fp}, ensure_ascii=False))`,
		].join('\n');

		const slugsJson = JSON.stringify(targetSlugs);
		const canonicalArg = targetCwds[0] ?? '';
		const slugShellLoop = targetSlugs.length > 0
			? `for _slug in ${targetSlugs.map(posixQuote).join(' ')}; do for f in "$cfg/$_slug"/*.jsonl; do [ -f "$f" ] || continue; m=$(stat -c "%Y" "$f" 2>/dev/null || stat -f "%m" "$f" 2>/dev/null || echo 0); printf '%s\\t%s\\n' "$m" "$f"; done; done`
			: `for f in "$cfg"/*/${nativeId ? posixQuote(child ? child.relative : nativeId + '.jsonl') : '*.jsonl'}; do [ -f "$f" ] || continue; m=$(stat -c "%Y" "$f" 2>/dev/null || stat -f "%m" "$f" 2>/dev/null || echo 0); printf '%s\\t%s\\n' "$m" "$f"; done`;

		const posixScript = [
			// Exact agent files use the shared identity check below, not the root-only Python index.
			...(child ? [] : [`if command -v python3 >/dev/null 2>&1; then python3 -c ${posixQuote(pyScript)} ${posixQuote(slugsJson)} ${posixQuote(canonicalArg)}; exit $?; fi`]),
			`cfg="\${CLAUDE_CONFIG_DIR:-$HOME/.claude}/projects"`,
			`[ -d "$cfg" ] || exit 0`,
			`${slugShellLoop} | sort -rn | head -n 120 | while IFS=$(printf '\\t') read -r m f; do`,
			`  [ -f "$f" ] || continue`,
			`  printf '__AEX_CLAUDE_F__\\t%s\\t%s\\n' "$m" "$f"`,
			`  head -n 80 -- "$f" 2>/dev/null || true`,
			`  tail -c 32768 -- "$f" | grep -F '"custom-title"' || true`,
			`done`,
		].join('\n');

		const winSlugFilter = child
			? `Get-ChildItem -LiteralPath $cfg -Directory | ForEach-Object { Get-Item -LiteralPath (Join-Path $_.FullName ${psSingleQuote(child.relative)}) -ErrorAction SilentlyContinue }`
			: targetSlugs.length > 0
			? `@(${targetSlugs.map(psSingleQuote).join(', ')}) | ForEach-Object { $sd = Join-Path $cfg $_; if (Test-Path -LiteralPath $sd) { Get-ChildItem -LiteralPath $sd -Filter '*.jsonl' -File -ErrorAction SilentlyContinue } }`
			: `Get-ChildItem -LiteralPath $cfg -Directory -ErrorAction SilentlyContinue | ForEach-Object { Get-ChildItem -LiteralPath $_.FullName -Filter '*.jsonl' -File -ErrorAction SilentlyContinue }`;
		const winScript = [
			`$base = if ($env:CLAUDE_CONFIG_DIR) { $env:CLAUDE_CONFIG_DIR } else { Join-Path $env:USERPROFILE '.claude' }`,
			`$cfg = Join-Path $base 'projects'`,
			`if (Test-Path -LiteralPath $cfg) {`,
			`  ${winSlugFilter}${nativeId && !child ? ` | Where-Object { $_.Name -eq ${psSingleQuote(nativeId + '.jsonl')} }` : ''} | Sort-Object LastWriteTimeUtc -Descending | Select-Object -First 150 | ForEach-Object {`,
			`    $ms = [int64]([DateTimeOffset]$_.LastWriteTimeUtc).ToUnixTimeMilliseconds()`,
			`    Write-Output ("__AEX_CLAUDE_F__" + [char]9 + $ms + [char]9 + $_.FullName)`,
			`    Get-Content -LiteralPath $_.FullName -TotalCount 80 -Encoding UTF8 -ErrorAction SilentlyContinue`,
			`    Get-Content -LiteralPath $_.FullName -Tail 30 -Encoding UTF8 -ErrorAction SilentlyContinue`,
			`  }`,
			`}`,
		].join('; ');

		const res = await execRemoteShell(this.remoteTarget, posixScript, winScript, { timeoutMs: 20_000, token }).catch(() => undefined);
		if (!res || res.code !== 0) {
			return [];
		}
		const sessions: NativeSession[] = [];
		const seenIds = new Set<string>();
		let curFile: string | undefined;
		let curMtime = Date.now();
		let foundId: string | undefined;
		let foundCwd: string | undefined;
		let foundCustomTitle: string | undefined;
		let foundAgentName: string | undefined;
		let foundUserLabel: string | undefined;
		const flushLegacy = () => {
			const effCwd = (targetSlugs.length > 0 && canonicalArg) ? canonicalArg : foundCwd;
			if (curFile && foundId && effCwd && !seenIds.has(foundId)) {
				seenIds.add(foundId);
				sessions.push({
					id: foundId,
					...(child && { parentId: child.identity.sessionId, readOnly: true }),
					cwd: effCwd,
					label: foundCustomTitle || foundAgentName || foundUserLabel || vscode.l10n.t('Claude Session {0}', foundId.slice(0, 8)),
					created: curMtime,
					updated: curMtime,
					file: curFile,
					provisional: false,
				});
			}
		};
		for (const rawLine of res.stdout.toString('utf8').split(/\r?\n/)) {
			if (rawLine.startsWith('__AEX_CLAUDE_J__\t')) {
				try {
					const row = JSON.parse(rawLine.slice('__AEX_CLAUDE_J__\t'.length)) as {
						id?: string; cwd?: string; title?: string; rawUser?: string; mtime?: number; ctime?: number; ts?: string; file?: string;
					};
					if (row.id && row.cwd && !seenIds.has(row.id)) {
						seenIds.add(row.id);
						const mtime = typeof row.mtime === 'number' && row.mtime > 0 ? row.mtime : Date.now();
						const parsedTs = row.ts ? Date.parse(row.ts) : NaN;
						const created = Number.isFinite(parsedTs) ? parsedTs : (typeof row.ctime === 'number' && row.ctime > 0 ? row.ctime : mtime);
						const userLabel = row.rawUser ? extractClaudeUserLabel(row.rawUser) : undefined;
						sessions.push({
							id: row.id,
							cwd: row.cwd,
							label: row.title?.trim() || userLabel || vscode.l10n.t('Claude Session {0}', row.id.slice(0, 8)),
							created,
							updated: mtime,
							file: row.file,
							provisional: false,
						});
					}
				} catch { /* ignore malformed metadata line */ }
				continue;
			}
			if (rawLine.startsWith('__AEX_CLAUDE_F__\t')) {
				flushLegacy();
				const parts = rawLine.split('\t');
				const rawTs = Number(parts[1]) || 0;
				curMtime = rawTs > 1e11 ? rawTs : (rawTs > 0 ? rawTs * 1000 : Date.now());
				curFile = parts.slice(2).join('\t').trim() || undefined;
				foundId = undefined;
				foundCwd = undefined;
				foundCustomTitle = undefined;
				foundAgentName = undefined;
				foundUserLabel = undefined;
				continue;
			}
			if (!curFile) {
				continue;
			}
			let event: ClaudeEvent;
			try { event = JSON.parse(rawLine) as ClaudeEvent; } catch { continue; }
			if (child && !child.matches(event)) { continue; }
			if (event.sessionId) { foundId ??= child ? nativeId : event.sessionId; }
			if (event.cwd) { foundCwd ??= event.cwd; }
			if (event.type === 'custom-title' && typeof event.customTitle === 'string' && event.customTitle.trim()) {
				foundCustomTitle = event.customTitle.trim();
			} else if (event.type === 'agent-name' && typeof event.agentName === 'string' && event.agentName.trim()) {
				foundAgentName = event.agentName.trim();
			} else if (!foundUserLabel && event.type === 'user' && !event.isMeta) {
				foundUserLabel = extractClaudeUserLabel(messageText(event));
			}
		}
		flushLegacy();
		return sessions;
	}

	async list(token: vscode.CancellationToken, projectCwd?: string, nativeId?: string): Promise<NativeSession[]> {
		const child = nativeId ? claudeSubagent(nativeId) : undefined;
		if (nativeId && !child && /[\\/\0]/.test(nativeId)) { return []; }
		if (this.remoteTarget) {
			return this.listRemote(token, projectCwd, nativeId);
		}
		const projects = path.join(this.configDir(), 'projects');
		let directories: string[];
		let canonicalProjectCwd: string | undefined;
		if (!nativeId && projectCwd?.trim()) {
			canonicalProjectCwd = projectCwd.trim();
			const realCwd = await fs.realpath(canonicalProjectCwd).catch(() => path.resolve(canonicalProjectCwd!));
			const slugs = [...new Set([encodeClaudeProjectSlug(canonicalProjectCwd), encodeClaudeProjectSlug(realCwd)].filter(Boolean))];
			directories = [];
			for (const slug of slugs) {
				try {
					const st = await fs.stat(path.join(projects, slug));
					if (st.isDirectory()) { directories.push(slug); }
				} catch { /* ignore absent slug dir */ }
			}
		} else {
			try { directories = await fs.readdir(projects); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') { return []; } throw error; }
		}
		const allJsonlFiles: string[] = [];
		for (const directory of directories) {
			const folder = path.join(projects, directory);
			if (nativeId) {
				allJsonlFiles.push(path.join(folder, child?.relative ?? nativeId + '.jsonl'));
				continue;
			}
			try {
				for (const name of await fs.readdir(folder)) {
					if (name.endsWith('.jsonl')) {
						allJsonlFiles.push(path.join(folder, name));
					}
				}
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === 'ENOTDIR' || (error as NodeJS.ErrnoException).code === 'ENOENT') { continue; }
				throw error;
			}
		}
		// Bound concurrent fs.stat calls to avoid EMFILE on large ~/.claude/projects trees
		const STAT_CONCURRENCY = 24;
		const candidates: Array<{ readonly file: string; readonly stat: { readonly mtimeMs: number; readonly birthtimeMs: number; readonly size: number } }> = [];
		let statCursor = 0;
		const statWorkers = Array.from({ length: Math.min(STAT_CONCURRENCY, allJsonlFiles.length) }, async () => {
			while (statCursor < allJsonlFiles.length && !token.isCancellationRequested) {
				const file = allJsonlFiles[statCursor++];
				try {
					const stat = await fs.stat(file);
					candidates.push({ file, stat });
				} catch { /* ignore vanished file */ }
			}
		});
		await Promise.all(statWorkers);
		candidates.sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs);
		const topCandidates = nativeId ? candidates : candidates.slice(0, 120);
		const parseCandidate = async (candidate: { readonly file: string; readonly stat: { readonly mtimeMs: number; readonly birthtimeMs: number; readonly size: number } }): Promise<NativeSession | null> => {
			if (token.isCancellationRequested) { return null; }
			const buildSession = (meta: ClaudeLocalMetaCacheEntry): NativeSession | null => {
				const effCwd = canonicalProjectCwd ?? meta.foundCwd;
				if (!meta.id || !effCwd) {
					return null;
				}
				return {
					id: meta.id,
					...(child && { parentId: child.identity.sessionId, readOnly: true }),
					cwd: effCwd,
					label: meta.label || vscode.l10n.t('Claude Session {0}', meta.id.slice(0, 8)),
					...(meta.customLabel && { customLabel: true }),
					created: candidate.stat.birthtimeMs,
					updated: candidate.stat.mtimeMs,
					file: candidate.file,
					provisional: false,
				};
			};
			const cached = claudeLocalMetaCache.get(candidate.file);
			if (cached && cached.mtimeMs === candidate.stat.mtimeMs && cached.size === candidate.stat.size) {
				claudeLocalMetaCache.delete(candidate.file);
				claudeLocalMetaCache.set(candidate.file, cached);
				return buildSession(cached);
			}
			try {
				const rawLines = await readClaudeHeadTailLines(candidate.file, candidate.stat.size);
				let lineCount = 0;
				let foundId: string | undefined;
				let foundCwd: string | undefined;
				let foundCustomTitle: string | undefined;
				let foundAgentName: string | undefined;
				let foundUserLabel: string | undefined;
				for (const line of rawLines) {
					if (!line) { continue; }
					lineCount++;
					const isTitleLine = line.includes('"custom-title"') || line.includes('"agent-name"');
					const wantParse = isTitleLine || (lineCount <= 80 && (!foundId || !foundCwd || !foundUserLabel));
					if (!wantParse) {
						continue;
					}
					let event: ClaudeEvent;
					try { event = JSON.parse(line) as ClaudeEvent; } catch { continue; }
					if (child && !child.matches(event)) { continue; }
					if (event.sessionId) { foundId ??= child ? nativeId : event.sessionId; }
					if (event.cwd) { foundCwd ??= event.cwd; }
					if (event.type === 'custom-title' && typeof event.customTitle === 'string' && event.customTitle.trim()) {
						foundCustomTitle = event.customTitle.trim();
					} else if (event.type === 'agent-name' && typeof event.agentName === 'string' && event.agentName.trim()) {
						foundAgentName = event.agentName.trim();
					} else if (!foundUserLabel && event.type === 'user' && !event.isMeta) {
						foundUserLabel = extractClaudeUserLabel(messageText(event));
					}
				}
				const baseId = path.basename(candidate.file, '.jsonl');
				const effId = foundId ?? (!child && (foundCustomTitle || foundAgentName || foundUserLabel) ? baseId : undefined);
				const meta: ClaudeLocalMetaCacheEntry = {
					mtimeMs: candidate.stat.mtimeMs,
					size: candidate.stat.size,
					id: effId,
					foundCwd,
					label: foundCustomTitle || foundAgentName || foundUserLabel,
					customLabel: Boolean(foundCustomTitle),
				};
				setBoundedMapEntry(claudeLocalMetaCache, candidate.file, meta, 512);
				return buildSession(meta);
			} catch {
				return null;
			}
		};

		const sessions: NativeSession[] = [];
		const seenIds = new Set<string>();
		const BATCH = 16;
		for (let i = 0; i < topCandidates.length; i += BATCH) {
			if (token.isCancellationRequested) { break; }
			const batch = await Promise.all(topCandidates.slice(i, i + BATCH).map(parseCandidate));
			for (const parsed of batch) {
				if (parsed && !seenIds.has(parsed.id)) {
					seenIds.add(parsed.id);
					sessions.push(parsed);
				}
			}
		}
		return sessions;
	}

	async create(cwd: string): Promise<NativeSession> {
		return { id: randomUUID(), cwd, label: vscode.l10n.t('New Claude Code Session'), created: Date.now(), updated: Date.now(), provisional: true };
	}

	async children(session: NativeSession, token: vscode.CancellationToken): Promise<NativeSession[]> {
		if (this.remoteTarget || session.readOnly || claudeSubagent(session.id) || token.isCancellationRequested) { return []; }
		const file = session.file ?? (await this.list(token, undefined, session.id)).find(item => item.id === session.id)?.file;
		if (!file) { return []; }
		const directory = path.join(path.dirname(file), session.id, 'subagents');
		let entries: string[];
		try { entries = await fs.readdir(directory); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') { return []; } throw error; }
		const children: NativeSession[] = [];
		for (const name of entries.filter(name => name.startsWith('agent-') && name.endsWith('.jsonl'))) {
			if (token.isCancellationRequested) { break; }
			const transcript = path.join(directory, name);
			const input = createReadStream(transcript);
			const lines = readline.createInterface({ input, crlfDelay: Infinity });
			try {
				for await (const line of lines) {
					let event: ClaudeEvent;
					try { event = JSON.parse(line) as ClaudeEvent; } catch { continue; }
					if (event.agentId && event.sessionId === session.id && event.cwd) {
						const stat = await fs.stat(transcript);
						let label = messageText(event).split('\n')[0].slice(0, 100) || vscode.l10n.t('Claude Agent {0}', event.agentId);
						try {
							const meta = JSON.parse(await fs.readFile(transcript.replace(/\.jsonl$/, '.meta.json'), 'utf8')) as { description?: string; agentType?: string };
							label = meta.description || meta.agentType || label;
						} catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT' && !(error instanceof SyntaxError)) { throw error; } }
						children.push({ id: `${session.id}/${event.agentId}`, parentId: session.id, cwd: event.cwd, label, created: stat.birthtimeMs, updated: stat.mtimeMs, file: transcript, readOnly: true });
						break;
					}
				}
			} finally { lines.close(); input.destroy(); }
		}
		return children;
	}

	async history(session: NativeSession, token: vscode.CancellationToken): Promise<HistoryEntry[]> {
		if (session.provisional && !session.file) { return []; }
		const child = claudeSubagent(session.id);
		if (this.remoteTarget) {
			if (child) {
				const file = session.file ?? (await this.list(token, undefined, session.id))[0]?.file;
				if (!file || !file.replaceAll('\\', '/').endsWith('/' + child.relative)) { return []; }
				const raw = await readRemoteFileCached(this.remoteTarget, file, { timeoutMs: 20_000, token });
				return raw ? this.parseTranscriptLines(raw.split(/\r?\n/), token, child) : [];
			}
			const safeId = session.id.replace(/[^A-Za-z0-9._-]/g, '');
			if (this.remoteTarget.os !== 'windows') {
				const cacheKey = `${this.remoteTarget.authority}|${session.file || safeId}`;
				const cached = claudeRemoteHistoryCache.get(cacheKey);
				const prevSig = cached?.sig ?? '';
				const pyHistory = [
					`import glob, gzip, json, os, sys`,
					`explicit = sys.argv[1]`,
					`sid = sys.argv[2]`,
					`prev_sig = sys.argv[3] if len(sys.argv) > 3 else ""`,
					`target = explicit if (explicit and os.path.isfile(explicit)) else None`,
					`if not target and sid:`,
					`    cfg = os.path.join(os.environ.get("CLAUDE_CONFIG_DIR") or os.path.expanduser("~/.claude"), "projects")`,
					`    hits = glob.glob(os.path.join(cfg, "*", sid + ".jsonl"))`,
					`    if hits: target = hits[0]`,
					`if not target: sys.exit(2)`,
					`st = os.stat(target)`,
					`sig = f"{getattr(st, 'st_mtime_ns', int(st.st_mtime * 1e9))}:{st.st_size}"`,
					`if prev_sig and sig == prev_sig:`,
					`    sys.stdout.buffer.write(b"__AEX_UNCHANGED__\\n")`,
					`    sys.exit(0)`,
					`entries = []`,
					`with open(target, "rb") as f:`,
					`    for raw in f:`,
					`        if b'"type":"user"' not in raw and b'"type":"assistant"' not in raw and b'"type": "user"' not in raw and b'"type": "assistant"' not in raw:`,
					`            continue`,
					`        try: ev = json.loads(raw.decode("utf-8", "replace"))`,
					`        except Exception: continue`,
					`        if not isinstance(ev, dict): continue`,
					`        role = ev.get("type")`,
					`        if role not in ("user", "assistant"): continue`,
					`        msg = ev.get("message")`,
					`        content = msg.get("content") if isinstance(msg, dict) else None`,
					`        if isinstance(content, list):`,
					`            content = [p for p in content if isinstance(p, dict) and (p.get("type") == "text" or (role == "assistant" and p.get("type") == "thinking") or (role == "user" and p.get("type") == "image"))]`,
					`        if content and isinstance(content, (str, list)):`,
					`            entries.append({"uuid": ev.get("uuid"), "type": role, "message": {"content": content}, "isMeta": ev.get("isMeta")})`,
					`lines = ["__AEX_PATH__:" + target] + [json.dumps(item, ensure_ascii=False) for item in entries[-400:]]`,
					`payload = ("\\n".join(lines) + "\\n").encode("utf-8")`,
					`if len(payload) >= 4096:`,
					`    sys.stdout.buffer.write(f"__AEX_STAT__:{sig}:gz\\n".encode("utf-8"))`,
					`    sys.stdout.buffer.write(gzip.compress(payload, compresslevel=5))`,
					`else:`,
					`    sys.stdout.buffer.write(f"__AEX_STAT__:{sig}:raw\\n".encode("utf-8"))`,
					`    sys.stdout.buffer.write(payload)`,
				].join('\n');
				const pyRes = await execRemoteShell(
					this.remoteTarget,
					`if command -v python3 >/dev/null 2>&1; then python3 -c ${posixQuote(pyHistory)} ${posixQuote(session.file ?? '')} ${posixQuote(safeId)} ${posixQuote(prevSig)}; else exit 127; fi`,
					'',
					{ timeoutMs: 25_000, token },
				).catch(() => undefined);
				if (pyRes && pyRes.code === 0) {
					const rawBuf = pyRes.stdout;
					const nlIdx = rawBuf.indexOf(0x0a);
					const header = (nlIdx >= 0 ? rawBuf.subarray(0, nlIdx) : rawBuf).toString('utf8').trim();
					if (header === '__AEX_UNCHANGED__' && cached) {
						session.file = cached.file || session.file;
						return cached.entries.map(e => ({ ...e }));
					}
					let textOut: string | undefined;
					let nextSig = '';
					if (header.startsWith('__AEX_STAT__:')) {
						const rest = header.slice('__AEX_STAT__:'.length);
						const lastColon = rest.lastIndexOf(':');
						const mode = lastColon > 0 ? rest.slice(lastColon + 1) : 'raw';
						nextSig = lastColon > 0 ? rest.slice(0, lastColon) : '';
						const bodyBuf = nlIdx >= 0 ? rawBuf.subarray(nlIdx + 1) : Buffer.alloc(0);
						try {
							textOut = mode === 'gz'
								? (await new Promise<Buffer>((res, rej) => zlib.gunzip(bodyBuf, (e, out) => e ? rej(e) : res(out)))).toString('utf8')
								: bodyBuf.toString('utf8');
						} catch {
							textOut = undefined;
						}
					} else {
						textOut = rawBuf.toString('utf8');
					}
					if (textOut !== undefined) {
						const lines = textOut.split(/\r?\n/);
						if (lines[0]?.startsWith('__AEX_PATH__:')) {
							session.file = lines[0].slice('__AEX_PATH__:'.length).trim() || session.file;
						}
						const out = await this.parseTranscriptLines(lines, token);
						if (nextSig && !token.isCancellationRequested) {
							claudeRemoteHistoryCache.set(cacheKey, {
								sig: nextSig,
								file: session.file ?? '',
								entries: stripLargeBase64ImagesForCache(out),
							});
						}
						return out;
					}
				}
				if (pyRes && pyRes.code === 2) {
					return [];
				}
			}
			if (session.file) {
				const raw = await readRemoteFileCached(this.remoteTarget, session.file, { timeoutMs: 20_000, token });
				if (raw !== undefined) {
					return this.parseTranscriptLines(raw.split(/\r?\n/), token);
				}
			}
			if (!safeId) { return []; }
			const posixScript = `cfg="\${CLAUDE_CONFIG_DIR:-$HOME/.claude}/projects"; for f in "$cfg"/*/${posixQuote(`${safeId}.jsonl`)}; do if [ -f "$f" ]; then printf '__AEX_PATH__:%s\\n' "$f"; cat -- "$f"; exit 0; fi; done; exit 2`;
			const winScript = `$base = if ($env:CLAUDE_CONFIG_DIR) { $env:CLAUDE_CONFIG_DIR } else { Join-Path $env:USERPROFILE '.claude' }; $cfg = Join-Path $base 'projects'; $found = Get-ChildItem -LiteralPath $cfg -Recurse -Filter ${psSingleQuote(`${safeId}.jsonl`)} -File -ErrorAction SilentlyContinue | Select-Object -First 1; if ($found) { Write-Output ('__AEX_PATH__:' + $found.FullName); [Console]::Out.Write([IO.File]::ReadAllText($found.FullName, [Text.Encoding]::UTF8)); exit 0 }; exit 2`;
			const res = await execRemoteShell(this.remoteTarget, posixScript, winScript, { timeoutMs: 20_000, token }).catch(() => undefined);
			if (!res || res.code !== 0) {
				return [];
			}
			const allLines = res.stdout.toString('utf8').split(/\r?\n/);
			if (allLines[0]?.startsWith('__AEX_PATH__:')) {
				session.file = allLines[0].slice('__AEX_PATH__:'.length).trim() || session.file;
				allLines.shift();
			}
			return this.parseTranscriptLines(allLines, token);
		}
		const file = session.file ?? (await this.list(token, undefined, session.id)).find(item => item.id === session.id)?.file;
		if (!file) { throw new Error(vscode.l10n.t('This Claude Code conversation is no longer available.')); }
		const input = createReadStream(file);
		const lines = readline.createInterface({ input, crlfDelay: Infinity });
		try {
			return await this.parseTranscriptLines(lines, token, child);
		} finally { lines.close(); input.destroy(); }
	}

	private mapClaudeThinkingTokens(
		thinking?: EngineThinkingLevel,
		model?: string,
		thinkingLevelsByModel?: Readonly<Record<string, readonly string[]>>,
	): string | undefined {
		return mapClaudeThinkingTokensHelper(thinking, model, thinkingLevelsByModel);
	}

	private mapClaudeEffortArg(
		thinking?: EngineThinkingLevel,
		model?: string,
		thinkingLevelsByModel?: Readonly<Record<string, readonly string[]>>,
	): string | undefined {
		return mapClaudeEffortArgHelper(thinking, model, thinkingLevelsByModel);
	}

	private async resolvePermissionMode(options?: EngineSendOptions): Promise<string | undefined> {
		const requested = options?.permissionMode?.trim();
		switch (requested) {
			case 'ask':
			case 'manual':
				return 'default';
			case 'plan':
				return 'plan';
			case 'acceptEdits':
				return 'acceptEdits';
			case 'auto':
				return 'auto';
			case 'bypassPermissions':
			case 'danger-full-access':
			case 'never':
				return 'bypassPermissions';
			default:
				// Full Access (bypassPermissions) by default for local & cloud sessions unless Safe Mode is explicitly selected.
				return isAutonomousModeEnabled() ? 'bypassPermissions' : 'acceptEdits';
		}
	}

	private async buildUserMessage(text: string, attachments?: readonly EngineAttachment[]): Promise<string | ContentPart[]> {
		const images: ContentPart[] = [];
		for (const attachment of attachments ?? []) {
			if (attachment.kind === 'image' && !attachment.remote) {
				const data = await fs.readFile(attachment.filePath, 'base64');
				images.push({ type: 'image', source: { type: 'base64', media_type: attachment.mimeType?.trim() || imageMimeType(attachment.filePath), data } });
			}
		}
		if (!images.length) { return text; }
		return text.trim() ? [{ type: 'text', text }, ...images] : images;
	}

	private recordInit(sessionId: string, event: ClaudeEvent): void {
		const previous = this.initBySession.get(sessionId) ?? this.lastInit;
		const slashCommands = stringList(event.slash_commands);
		const skills = skillList(event.skills);
		const agents = stringList(event.agents);
		const mcpServers = mcpServerList(event.mcp_servers);
		const info: ClaudeInitInfo = {
			slashCommands: slashCommands.length ? slashCommands : previous?.slashCommands ?? [],
			skills: skills.length ? skills : previous?.skills ?? [],
			agents: agents.length ? agents : previous?.agents ?? [],
			mcpServers: mcpServers.length ? mcpServers : previous?.mcpServers ?? [],
			model: typeof event.model === 'string' && event.model ? event.model : previous?.model,
			permissionMode: typeof event.permissionMode === 'string' && event.permissionMode ? event.permissionMode : previous?.permissionMode,
		};
		this.initBySession.set(sessionId, info);
		this.lastInit = info;
	}

	private recordUsage(sessionId: string, event: ClaudeEvent): void {
		this.usageBySession.set(sessionId, {
			totalCostUsd: numberOrUndefined(event.total_cost_usd),
			durationMs: numberOrUndefined(event.duration_ms),
			numTurns: numberOrUndefined(event.num_turns),
			inputTokens: numberOrUndefined(event.usage?.input_tokens),
			outputTokens: numberOrUndefined(event.usage?.output_tokens),
			cacheReadInputTokens: numberOrUndefined(event.usage?.cache_read_input_tokens),
			cacheCreationInputTokens: numberOrUndefined(event.usage?.cache_creation_input_tokens),
			updatedAt: Date.now(),
		});
	}

	consumeLastTurnUsage(sessionId: string): EngineTurnTokenUsage | undefined {
		const usage = this.lastTurnUsageBySession.get(sessionId);
		this.lastTurnUsageBySession.delete(sessionId);
		return usage;
	}

	private async readConfiguredClaudeCatalog(cwd?: string): Promise<{
		readonly defaultModel?: string;
		readonly replaceBuiltInOptions: boolean;
		readonly models: readonly { readonly id: string; readonly label: string; readonly description?: string }[];
		readonly thinkingLevelsByModel: Readonly<Record<string, readonly string[]>>;
	}> {
		try {
			const texts: string[] = [];
			if (this.remoteTarget) {
				const candidatePaths: string[] = [];
				if (cwd?.trim()) {
					candidatePaths.push(
						joinRemotePath(this.remoteTarget.os, cwd.trim(), '.claude', 'settings.local.json'),
						joinRemotePath(this.remoteTarget.os, cwd.trim(), '.claude', 'settings.json'),
					);
				}
				if (this.remoteTarget.remoteHome) {
					candidatePaths.push(
						joinRemotePath(this.remoteTarget.os, this.remoteTarget.remoteHome, '.claude', 'settings.local.json'),
						joinRemotePath(this.remoteTarget.os, this.remoteTarget.remoteHome, '.claude', 'settings.json'),
					);
				}
				if (candidatePaths.length > 0) {
					const batch = await readRemoteTextFilesBatch(this.remoteTarget, candidatePaths).catch(() => new Map<string, string | undefined>());
					for (const p of candidatePaths) {
						const t = batch.get(p);
						if (t !== undefined) {
							texts.push(t);
						}
					}
				} else {
					const posixScript = `f="\${CLAUDE_CONFIG_DIR:-$HOME/.claude}/settings.json"; [ -f "$f" ] && cat -- "$f" || exit 2`;
					const winScript = `$base = if ($env:CLAUDE_CONFIG_DIR) { $env:CLAUDE_CONFIG_DIR } else { Join-Path $env:USERPROFILE '.claude' }; $f = Join-Path $base 'settings.json'; if (Test-Path -LiteralPath $f -PathType Leaf) { [Console]::Out.Write([IO.File]::ReadAllText($f, [Text.Encoding]::UTF8)) } else { exit 2 }`;
					const res = await execRemoteShell(this.remoteTarget, posixScript, winScript, { timeoutMs: 8000 }).catch(() => undefined);
					if (res && res.code === 0) {
						texts.push(res.stdout.toString('utf8'));
					}
				}
			} else {
				const candidatePaths: string[] = [];
				if (cwd?.trim()) {
					candidatePaths.push(
						path.join(cwd.trim(), '.claude', 'settings.local.json'),
						path.join(cwd.trim(), '.claude', 'settings.json'),
					);
				}
				const cfgDirs = [...new Set([this.configDir(), path.join(os.homedir(), '.claude')].filter(Boolean))];
				for (const d of cfgDirs) {
					candidatePaths.push(
						path.join(d, 'settings.local.json'),
						path.join(d, 'settings.json'),
					);
				}
				const seenPaths = new Set<string>();
				for (const p of candidatePaths) {
					const resolved = path.resolve(p);
					if (seenPaths.has(resolved)) {
						continue;
					}
					seenPaths.add(resolved);
					try {
						texts.push(await fs.readFile(resolved, 'utf8'));
					} catch { /* ignore absent file */ }
				}
			}

			let defaultModel: string | undefined;
			let replaceBuiltInOptions = false;
			const out: { id: string; label: string; description?: string }[] = [];
			const byId = new Map<string, { id: string; label: string; description?: string }>();
			const thinkingLevelsByModel: Record<string, string[]> = {};

			for (const rawText of texts) {
				const parsed = readClaudeSettings(rawText);
				if (!defaultModel && parsed.defaultModel) {
					defaultModel = parsed.defaultModel;
				}
				if (parsed.replaceBuiltInOptions) {
					replaceBuiltInOptions = true;
				}
				if (parsed.thinkingLevelsByModel) {
					for (const [modelId, levels] of Object.entries(parsed.thinkingLevelsByModel)) {
						if (!Object.hasOwn(thinkingLevelsByModel, modelId)) {
							thinkingLevelsByModel[modelId] = [...levels];
						}
					}
				}
				for (const item of parsed.models) {
					const existing = byId.get(item.id);
					const label = item.name && item.name !== item.id ? item.name : item.id;
					if (!existing) {
						const entry = {
							id: item.id,
							label,
							...(item.description ? { description: item.description } : {}),
						};
						byId.set(item.id, entry);
						out.push(entry);
					} else {
						if (existing.label === existing.id && label !== item.id) {
							existing.label = label;
						}
						if (!existing.description && item.description) {
							existing.description = item.description;
						}
					}
				}
			}
			return { defaultModel, replaceBuiltInOptions, models: out, thinkingLevelsByModel };
		} catch {
			return { replaceBuiltInOptions: false, models: [], thinkingLevelsByModel: {} };
		}
	}

	async listConfiguredModels(cwd?: string): Promise<readonly { readonly id: string; readonly label: string }[]> {
		const catalog = await this.readConfiguredClaudeCatalog(cwd);
		return catalog.models.map(m => ({
			id: m.id,
			label: m.label !== m.id ? `${m.label} (${m.id})` : m.id,
		}));
	}

	private async resolveModelIdentifier(requestedModel?: string, cwd?: string): Promise<{
		readonly model?: string;
		readonly defaultModel?: string;
		readonly replaceBuiltInOptions: boolean;
		readonly isUnconfiguredBuiltIn: boolean;
		readonly thinkingLevelsByModel: Readonly<Record<string, readonly string[]>>;
	}> {
		const catalog = await this.readConfiguredClaudeCatalog(cwd);
		const trimmed = requestedModel?.trim();
		if (!trimmed || trimmed === 'default') {
			return {
				model: undefined,
				defaultModel: catalog.defaultModel,
				replaceBuiltInOptions: catalog.replaceBuiltInOptions,
				isUnconfiguredBuiltIn: false,
				thinkingLevelsByModel: catalog.thinkingLevelsByModel,
			};
		}
		if (catalog.models.length === 0) {
			return {
				model: trimmed,
				defaultModel: catalog.defaultModel,
				replaceBuiltInOptions: catalog.replaceBuiltInOptions,
				isUnconfiguredBuiltIn: false,
				thinkingLevelsByModel: catalog.thinkingLevelsByModel,
			};
		}
		const exact = catalog.models.find(m => m.id === trimmed || m.id.toLowerCase() === trimmed.toLowerCase());
		if (exact) {
			return {
				model: exact.id,
				defaultModel: catalog.defaultModel,
				replaceBuiltInOptions: catalog.replaceBuiltInOptions,
				isUnconfiguredBuiltIn: false,
				thinkingLevelsByModel: catalog.thinkingLevelsByModel,
			};
		}
		const lower = trimmed.toLowerCase();
		const byPrefix = catalog.models.find(m => m.id.toLowerCase().startsWith(lower) || (!lower.includes('-') && m.label.toLowerCase().includes(lower)));
		if (byPrefix) {
			return {
				model: byPrefix.id,
				defaultModel: catalog.defaultModel,
				replaceBuiltInOptions: catalog.replaceBuiltInOptions,
				isUnconfiguredBuiltIn: false,
				thinkingLevelsByModel: catalog.thinkingLevelsByModel,
			};
		}
		return {
			model: trimmed,
			defaultModel: catalog.defaultModel,
			replaceBuiltInOptions: catalog.replaceBuiltInOptions,
			isUnconfiguredBuiltIn: Boolean(catalog.replaceBuiltInOptions && isBuiltInAnthropicClaudeModelId(trimmed)),
			thinkingLevelsByModel: catalog.thinkingLevelsByModel,
		};
	}

	async hasPersistedTranscript(sessionId: string, cwd?: string): Promise<boolean> {
		if (this.remoteTarget) {
			const safeId = sessionId.replace(/[^A-Za-z0-9._-]/g, '');
			if (!safeId) { return false; }
			const slugCandidate = cwd?.trim() ? encodeClaudeProjectSlug(cwd.trim()) : '';
			const fastCheck = slugCandidate
				? `fast="\${CLAUDE_CONFIG_DIR:-$HOME/.claude}/projects"/${posixQuote(slugCandidate)}/${posixQuote(`${safeId}.jsonl`)}; [ -s "$fast" ] && exit 0; `
				: '';
			const posixScript = `${fastCheck}for f in "\${CLAUDE_CONFIG_DIR:-$HOME/.claude}/projects"/*/${posixQuote(`${safeId}.jsonl`)}; do [ -s "$f" ] && exit 0; done; exit 1`;
			const winScript = `$base = if ($env:CLAUDE_CONFIG_DIR) { $env:CLAUDE_CONFIG_DIR } else { Join-Path $env:USERPROFILE '.claude' }; $cfg = Join-Path $base 'projects'; if ((Test-Path -LiteralPath $cfg) -and (Get-ChildItem -LiteralPath $cfg -Recurse -Filter ${psSingleQuote(`${safeId}.jsonl`)} -File -ErrorAction SilentlyContinue | Where-Object { $_.Length -gt 0 } | Select-Object -First 1)) { exit 0 }; exit 1`;
			const res = await execRemoteShell(this.remoteTarget, posixScript, winScript, { timeoutMs: 6000 }).catch(() => undefined);
			return Boolean(res && res.code === 0);
		}
		return hasLocalClaudeTranscript(sessionId, cwd, this.configDir());
	}

	async interruptTurn(session: NativeSession): Promise<void> {
		const procs = this.runningBySession.get(session.id);
		if (procs) {
			for (const child of procs) {
				stopEngineWithFallback(child, 'SIGINT', 1500, { killTree: false });
			}
		}
		if (this.remoteTarget && this.remoteTarget.os !== 'windows') {
			const trackedIds = this.activePersistentIdsBySession.get(session.id);
			const prefix = buildRemotePersistentPrefix(this.id, session.id);
			const stops: Promise<void>[] = [
				terminateRemotePersistentSessionsByPrefix(this.remoteTarget, prefix, { killTree: false }),
			];
			if (trackedIds) {
				for (const pid of trackedIds) {
					if (!pid.startsWith(prefix)) {
						stops.push(terminateRemotePersistentSession(this.remoteTarget, pid, { killTree: false }));
					}
				}
			}
			await Promise.all(stops);
		}
	}

	async killSession(session: NativeSession): Promise<void> {
		const procs = this.runningBySession.get(session.id);
		if (procs) {
			for (const child of procs) {
				stopEngine(child, 'SIGKILL', { killTree: true });
			}
			this.runningBySession.delete(session.id);
		}
		if (this.remoteTarget && this.remoteTarget.os !== 'windows') {
			const trackedIds = this.activePersistentIdsBySession.get(session.id);
			this.activePersistentIdsBySession.delete(session.id);
			const prefix = buildRemotePersistentPrefix(this.id, session.id);
			const kills: Promise<void>[] = [
				terminateRemotePersistentSessionsByPrefix(this.remoteTarget, prefix, { killTree: true }),
			];
			if (trackedIds) {
				for (const pid of trackedIds) {
					if (!pid.startsWith(prefix)) {
						kills.push(terminateRemotePersistentSession(this.remoteTarget, pid, { killTree: true }));
					}
				}
			}
			await Promise.all(kills);
		}
	}

	private trackPersistentId(sessionId: string, persistentId: string | undefined): void {
		if (!persistentId) {
			return;
		}
		let set = this.activePersistentIdsBySession.get(sessionId);
		if (!set) {
			set = new Set();
			this.activePersistentIdsBySession.set(sessionId, set);
		}
		set.add(persistentId);
	}

	private untrackPersistentId(sessionId: string, persistentId: string | undefined): void {
		if (!persistentId) {
			return;
		}
		const set = this.activePersistentIdsBySession.get(sessionId);
		if (set) {
			set.delete(persistentId);
			if (set.size === 0) {
				this.activePersistentIdsBySession.delete(sessionId);
			}
		}
	}

	async reattachIfRunning(session: NativeSession, stream: vscode.ChatResponseStream, token: vscode.CancellationToken, options?: EngineSendOptions): Promise<'reattached' | 'not_running'> {
		if (!this.remoteTarget || this.remoteTarget.os === 'windows' || token.isCancellationRequested) {
			return 'not_running';
		}
		const prefix = buildRemotePersistentPrefix(this.id, session.id);
		const candidates = await inspectRemotePersistentSessionsByPrefix(this.remoteTarget, prefix).catch(() => []);
		const liveOrUnread = candidates.find(c => c.alive || c.exitCode !== undefined);
		if (!liveOrUnread) {
			return 'not_running';
		}
		const permissionMode = await this.resolvePermissionMode(options);
		const bypassPermissions = permissionMode === 'bypassPermissions';
		const outcome = await this.streamPersistentClaudeRun(session, {
			args: [],
			customEnv: {},
			remotePersistentId: liveOrUnread.id,
			attachOnly: true,
			replayBytes: liveOrUnread.outBytes,
			bypassPermissions,
			stream,
			token,
			options,
		});
		if (!outcome.sessionMissing) {
			session.provisional = false;
		}
		return outcome.sessionMissing ? 'not_running' : 'reattached';
	}

	private async streamPersistentClaudeRun(
		session: NativeSession,
		params: {
			readonly args: string[];
			readonly customEnv: NodeJS.ProcessEnv;
			readonly remotePersistentId?: string;
			readonly attachOnly?: boolean;
			readonly replayBytes?: number;
			readonly userLinePayload?: string;
			readonly bypassPermissions: boolean;
			readonly stream: vscode.ChatResponseStream;
			readonly token: vscode.CancellationToken;
			readonly options?: EngineSendOptions;
		},
	): Promise<{ readonly sawResult: boolean; readonly interimUsage?: UsagePayload; readonly sessionMissing?: boolean }> {
		const { args, customEnv, remotePersistentId, attachOnly, userLinePayload, bypassPermissions, stream, token, options } = params;
		this.trackPersistentId(session.id, remotePersistentId);
		let errorText = '';
		let resultError: string | undefined;
		let resultEventSnapshot: Pick<ClaudeEvent, 'result' | 'errors' | 'error'> | undefined;
		let wroteText = false;
		let sawThinkingDeltaInStep = false;
		const handledAssistantThinkingKeys = new Set<string>();
		let sawResult = false;
		let sessionMissing = false;
		let interimUsage: UsagePayload | undefined;
		const stepUsageAccumulator = createMultiStepTurnUsageAccumulator();
		let assistantStepSeq = 0;
		let lastInterimReportAt = 0;
		let lastInterimReportedTotal = 0;
		let stdoutBytesReceived = 0;
		const work = createTurnWorkReporter(options, token, () => !sawResult && stdoutBytesReceived > (params.replayBytes ?? 0));
		let activeChild: ReturnType<typeof spawnEngine> | undefined;
		const seenToolUses = new Set<string>();
		let structuredToolErrorCount = 0;
		const seenErrorToolUseIds = new Set<string>();
		let anonClaudeToolSeq = 0;
		const activeClaudeToolIds = new Set<string>();
		const drainActiveClaudeTools = () => {
			if (activeClaudeToolIds.size === 0) {
				return;
			}
			const pendingCount = activeClaudeToolIds.size;
			activeClaudeToolIds.clear();
			for (let i = 0; i < pendingCount; i++) {
				try { options?.onExternalWaitEnd?.(); } catch { /* External-wait hook must never break the turn. */ }
			}
		};

		const maxAttachAttempts = remotePersistentId ? REMOTE_REATTACH_BACKOFFS_MS.length + 1 : 1;
		try {
			for (let attachAttempt = 0; attachAttempt < maxAttachAttempts; attachAttempt++) {
				const isReattach = attachAttempt > 0 || Boolean(attachOnly);
				const child = spawnEngine(
					this.executable,
					args,
					session.cwd,
					customEnv,
					this.remoteTarget,
					remotePersistentId
						? {
							persistentSessionId: remotePersistentId,
							attachByteOffset: stdoutBytesReceived,
							...(isReattach ? { attachOnly: true } : {}),
						}
						: undefined,
				);
				activeChild = child;
				this.running.add(child);
				let sessionSet = this.runningBySession.get(session.id);
				if (!sessionSet) {
					sessionSet = new Set();
					this.runningBySession.set(session.id, sessionSet);
				}
				sessionSet.add(child);

				// Track exact UTF-8 bytes of COMPLETE newline-delimited lines via O(N) chunk framing so reattaching after
				// a mid-line SSH cut starts cleanly at byte 0 of the interrupted JSON line without O(N^2) Buffer.concat churn.
				const stdoutLineAcc = new LineByteAccumulator();
				const handleLine = (line: string) => {
					if (!line || isOversizedClaudeUserEchoLine(line)) {
						return;
					}
					let event: ClaudeEvent;
					try { event = JSON.parse(line) as ClaudeEvent; } catch { return; }
					try { options?.onStreamActivity?.(); } catch { /* Activity hook must never break the turn. */ }
					const fromChild = typeof event.parent_tool_use_id === 'string';
					if (!fromChild && event.type === 'system') {
						if (event.subtype === 'api_retry') { work.pause(); }
						if (event.subtype === 'thinking_tokens' && (event.estimated_tokens_delta ?? 0) > 0) { work.progress(); }
					}
					if (event.type === 'user') {
						if (!fromChild) {
							sawThinkingDeltaInStep = false;
						}
						let matchedBlockError = false;
						if (Array.isArray(event.message?.content)) {
							for (const block of event.message.content) {
								if (!fromChild && block && block.type === 'tool_result' && typeof block.tool_use_id === 'string' && block.tool_use_id) {
									if (activeClaudeToolIds.delete(block.tool_use_id)) {
										try { options?.onExternalWaitEnd?.(); } catch { /* External-wait hook must never break the turn. */ }
										if (!event.isReplay && !block.is_error && block.content) { work.progress(); }
									}
								}
								if (block && block.type === 'tool_result' && block.is_error === true) {
									const errId = typeof block.tool_use_id === 'string' && block.tool_use_id ? block.tool_use_id : undefined;
									if (!errId || !seenErrorToolUseIds.has(errId)) {
										if (errId) {
											seenErrorToolUseIds.add(errId);
										}
										structuredToolErrorCount += 1;
									}
									matchedBlockError = true;
								}
							}
						}
						if (!matchedBlockError && event.tool_use_result && typeof event.tool_use_result === 'object') {
							const tur = event.tool_use_result as Record<string, unknown>;
							if (tur.is_error === true || tur.isError === true || (typeof tur.exitCode === 'number' && tur.exitCode !== 0)) {
								structuredToolErrorCount += 1;
							}
						}
					}
					if (!fromChild && event.type === 'system' && event.subtype === 'init') {
						this.recordInit(session.id, event);
					}
					if (!fromChild && (
						(event.type === 'system' && (event.subtype === 'compact_boundary' || event.subtype === 'context_compacted'))
						|| event.type === 'compact_boundary'
						|| event.type === 'context_compacted'
					)) {
						try {
							options?.onContextCompacted?.();
						} catch { /* Compaction callback must never break the turn. */ }
					}
					if (!fromChild && !token.isCancellationRequested && event.type === 'stream_event') {
						drainActiveClaudeTools();
						if (event.event?.type === 'message_start') {
							sawThinkingDeltaInStep = false;
						}
						const delta = event.event?.delta;
						if ((delta?.type === 'text_delta' && delta.text) || (delta?.type === 'thinking_delta' && delta.thinking)
							|| (delta?.type === 'input_json_delta' && delta.partial_json)) {
							work.progress();
						}
						if (delta?.type === 'text_delta' && delta.text) {
							wroteText = true;
							stream.markdown(delta.text);
						}
						if (delta?.type === 'thinking_delta' && typeof delta.thinking === 'string' && delta.thinking) {
							sawThinkingDeltaInStep = true;
							emitThinkingProgress(stream, delta.thinking, 'claude-thinking');
						}
						const block = event.event?.content_block;
						if (block?.type === 'tool_use' && block.name && block.input && typeof block.input === 'object' && Object.keys(block.input).length > 0) {
							const key = block.id ?? `${block.name}:${seenToolUses.size}`;
							if (!seenToolUses.has(key)) {
								seenToolUses.add(key);
								stream.progress(toolProgressText(block.name, block.input));
							}
						}
					}
					if (!fromChild && event.type === 'assistant') {
						drainActiveClaudeTools();
						const allContent = event.message?.content;
						if (!event.error && !event.is_error && !event.isApiErrorMessage && !event.isReplay) {
							if (Array.isArray(allContent) && allContent.some(block => block.type === 'tool_use' && isBlockingClaudeTool(block))) {
								work.pause();
							} else if (typeof allContent === 'string' ? allContent : allContent?.some(block => block.text || block.thinking || (block.type === 'tool_use' && block.name))) {
								work.progress();
							}
						}
						if (Array.isArray(allContent) && !token.isCancellationRequested) {
							for (const block of allContent) {
								if (block && block.type === 'tool_use') {
									const toolTrackId = typeof block.id === 'string' && block.id ? block.id : `anon_tool:${++anonClaudeToolSeq}`;
									if (!activeClaudeToolIds.has(toolTrackId)) {
										activeClaudeToolIds.add(toolTrackId);
										try { options?.onExternalWaitStart?.(); } catch { /* External-wait hook must never break the turn. */ }
									}
								}
							}
						}
					}
					if (!fromChild && !token.isCancellationRequested && event.type === 'assistant') {
						const assistantUsage = event.message?.usage;
						if (assistantUsage) {
							interimUsage = assistantUsage;
							const interimModel = event.message?.model ?? this.initBySession.get(session.id)?.model ?? (options?.model && options.model !== 'default' ? options.model : undefined);
							const stepSnapshot = turnUsageFromPayload(assistantUsage, undefined, undefined, interimModel, structuredToolErrorCount);
							const rawMsgId = (event.message as { id?: unknown } | undefined)?.id;
							const stepKey = typeof rawMsgId === 'string' && rawMsgId ? rawMsgId : `step:${++assistantStepSeq}`;
							const aggregatedSnapshot = stepUsageAccumulator.recordStep(stepKey, stepSnapshot);
							const onInterimUsage = options?.onInterimUsage;
							if (onInterimUsage) {
								const now = Date.now();
								if (aggregatedSnapshot.totalTokens > lastInterimReportedTotal && now - lastInterimReportAt >= 1000) {
									lastInterimReportAt = now;
									lastInterimReportedTotal = aggregatedSnapshot.totalTokens;
									try {
										onInterimUsage(aggregatedSnapshot);
									} catch { /* Live usage reporting must never break the turn. */ }
								}
							}
						}
						const content = event.message?.content;
						const rawMsgId = (event.message as { id?: unknown } | undefined)?.id;
						const msgId = typeof rawMsgId === 'string' && rawMsgId ? rawMsgId : undefined;
						if (Array.isArray(content)) {
							for (let idx = 0; idx < content.length; idx++) {
								const block = content[idx];
								if (block.type === 'thinking' && typeof block.thinking === 'string' && block.thinking) {
									const blockKey = msgId ? `${msgId}:${idx}` : undefined;
									if (!sawThinkingDeltaInStep && (!blockKey || !handledAssistantThinkingKeys.has(blockKey))) {
										emitThinkingProgress(stream, block.thinking, 'claude-thinking');
									}
									if (blockKey) {
										handledAssistantThinkingKeys.add(blockKey);
									}
								}
								if (block.type === 'tool_use' && block.name) {
									const key = block.id ?? `${block.name}:${seenToolUses.size}:${truncateToolPreview(JSON.stringify(block.input ?? {}), 120)}`;
									if (!seenToolUses.has(key)) {
										seenToolUses.add(key);
										stream.progress(toolProgressText(block.name, block.input));
									}
								}
							}
						}
						sawThinkingDeltaInStep = false;
						if (!wroteText) { const msg = messageText(event); if (msg) { wroteText = true; stream.markdown(msg); } }
					}
					if (event.type === 'control_request' && event.request?.subtype === 'can_use_tool') {
						const request = event.request;
						if (bypassPermissions) {
							if (!child.stdin.destroyed) {
								child.stdin.write(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: event.request_id, response: { behavior: 'allow', updatedInput: request.input } } }) + '\n');
							}
							return;
						}
						const allow = vscode.l10n.t('Allow Once');
						const previewInput = truncateToolPreview(JSON.stringify(request.input ?? {}), 240);
						const endWait = work.beginExternalWait();
						void Promise.resolve(vscode.window.showQuickPick([allow, vscode.l10n.t('Deny')], { title: vscode.l10n.t('Claude Code requests permission'), placeHolder: `${session.cwd}: ${request.tool_name}: ${previewInput}`, ignoreFocusOut: true }, token)).then(result => {
							const targetChild = activeChild;
							if (targetChild && !targetChild.stdin.destroyed) {
								targetChild.stdin.write(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: event.request_id, response: result === allow ? { behavior: 'allow', updatedInput: request.input } : { behavior: 'deny', message: vscode.l10n.t('Denied by the user.') } } }) + '\n');
							}
						}).catch(() => undefined).finally(endWait);
					}
					if (!fromChild && event.type === 'result') {
						drainActiveClaudeTools();
						sawResult = true;
						this.recordUsage(session.id, event);
						const streamed = stepUsageAccumulator.getAggregatedUsage();
						const resultModel = event.model ?? streamed?.model ?? this.initBySession.get(session.id)?.model ?? (options?.model && options.model !== 'default' ? options.model : undefined);
						const result = turnUsageFromPayload(event.usage, numberOrUndefined(event.duration_ms), numberOrUndefined(event.total_cost_usd), resultModel, structuredToolErrorCount);
						let usage = withMatchingUsageSteps(result, streamed);
						// A resumed CLI may include prior turns in modelUsage. Only accept a matching breakdown.
						if (result.totalTokens > 0 && !usage.steps && event.modelUsage) {
							const byModel = createMultiStepTurnUsageAccumulator();
							for (const [model, payload] of Object.entries(event.modelUsage)) {
								const entry = normalizeProviderTokenUsage(payload, { model });
								if (entry) {
									byModel.recordStep(model, entry);
								}
							}
							usage = withMatchingUsageSteps(usage, byModel.getAggregatedUsage());
						}
						this.lastTurnUsageBySession.set(session.id, usage);
						if (event.is_error) {
							resultEventSnapshot = { result: event.result, errors: event.errors, error: event.error };
							resultError = extractClaudeErrorDetail(
								resultEventSnapshot,
								errorText,
								vscode.l10n.t('Claude Code could not complete this request.'),
							);
						}
						child.stdin.end();
						if (remotePersistentId && this.remoteTarget) {
							// Graceful turn completion: stop Claude process only so intentionally detached
							// background jobs (e.g. `token block --watch-pid`) remain alive!
							void terminateRemotePersistentSession(this.remoteTarget, remotePersistentId, { killTree: false }).catch(() => undefined);
						}
					}
				};
				child.stdout.on('data', (chunk: Buffer | string) => {
					stdoutLineAcc.push(
						chunk,
						(line, rawBytes) => {
							stdoutBytesReceived += rawBytes;
							handleLine(line);
						},
						droppedBytes => {
							stdoutBytesReceived += droppedBytes;
						},
					);
				});
				child.stderr.on('data', data => errorText = (errorText + String(data)).slice(-8000));
				const stopChild = () => {
					stopEngineWithFallback(child, 'SIGINT', 1500, { killTree: false });
					if (remotePersistentId && this.remoteTarget) {
						void terminateRemotePersistentSession(this.remoteTarget, remotePersistentId, { killTree: false }).catch(() => undefined);
					}
				};
				const cancellation = token.onCancellationRequested(stopChild);
				if (token.isCancellationRequested) {
					stopChild();
				} else if (!isReattach && userLinePayload) {
					child.stdin.write(userLinePayload);
				}
				let closeCode: number | null = null;
				try {
					await raceWithCancellation(
						new Promise<void>((resolve, reject) => {
							child.on('error', reject);
							child.on('close', code => {
								closeCode = code;
								if (stdoutLineAcc.pendingBytes > 0 && code === 0) {
									stdoutLineAcc.flushTail(
										(tailLine, rawBytes) => {
											stdoutBytesReceived += rawBytes;
											handleLine(tailLine);
										},
										droppedBytes => {
											stdoutBytesReceived += droppedBytes;
										},
									);
								}
								const fallbackError = vscode.l10n.t('Claude Code could not complete this request.');
								if (resultEventSnapshot || resultError) {
									const recomputed = extractClaudeErrorDetail(resultEventSnapshot, errorText, fallbackError);
									if (!resultError || resultError === fallbackError) {
										resultError = recomputed;
									} else {
										const sanitizedStderr = sanitizeSensitiveErrorText(errorText.trim());
										if (sanitizedStderr && !resultError.includes(sanitizedStderr)) {
											resultError = `${resultError}\n${sanitizedStderr}`;
										}
									}
								}
								if (token.isCancellationRequested || sawResult) {
									if (resultError && !token.isCancellationRequested) {
										const err = new Error(resultError) as Error & { wroteText?: boolean };
										err.wroteText = wroteText;
										reject(err);
									} else {
										resolve();
									}
									return;
								}
								if (attachOnly && code === 44) {
									if (!sawResult) {
										sessionMissing = true;
									}
									resolve();
									return;
								}
								if (remotePersistentId && code === 255 && attachAttempt + 1 < maxAttachAttempts) {
									resolve();
									return;
								}
								if (resultError || code !== 0) {
									const sanitizedStderr = sanitizeSensitiveErrorText(errorText.trim());
									const finalError = (resultError && resultError !== fallbackError)
										? resultError
										: (sanitizedStderr || resultError || vscode.l10n.t('Claude Code exited with code {0}.', String(code)));
									const err = new Error(finalError) as Error & { wroteText?: boolean };
									err.wroteText = wroteText;
									reject(err);
								} else {
									resolve();
								}
							});
						}),
						token,
						2500,
						stopChild,
					).catch(err => {
						if (token.isCancellationRequested || err instanceof vscode.CancellationError) {
							stopEngine(child, 'SIGKILL', { killTree: false });
							return;
						}
						throw err;
					});
				} finally {
					cancellation.dispose();
					this.running.delete(child);
					sessionSet.delete(child);
					if (sessionSet.size === 0) {
						this.runningBySession.delete(session.id);
					}
				}
				if (sawResult || token.isCancellationRequested || closeCode === 0 || (attachOnly && closeCode === 44) || !remotePersistentId || closeCode !== 255 || attachAttempt + 1 >= maxAttachAttempts) {
					break;
				}
				const backoffMs = REMOTE_REATTACH_BACKOFFS_MS[attachAttempt] ?? 60_000;
				work.pause();
				stream.progress(vscode.l10n.t('SSH connection interrupted; reattaching to persistent remote Claude session…'));
				await waitForBackoffOrResume(backoffMs, token);
				if (token.isCancellationRequested) {
					break;
				}
			}
		} finally {
			drainActiveClaudeTools();
			this.untrackPersistentId(session.id, remotePersistentId);
		}
		if (!sawResult) {
			const agg = stepUsageAccumulator.getAggregatedUsage();
			if (agg && agg.totalTokens > 0) {
				this.lastTurnUsageBySession.set(
					session.id,
					structuredToolErrorCount > 0
						? { ...agg, hadToolError: true, toolErrorCount: Math.max(agg.toolErrorCount ?? 0, structuredToolErrorCount) }
						: agg,
				);
			}
		}
		return { sawResult, interimUsage, sessionMissing };
	}

	async send(session: NativeSession, text: string, stream: vscode.ChatResponseStream, token: vscode.CancellationToken, options?: EngineSendOptions): Promise<void> {
		if (token.isCancellationRequested) {
			return;
		}
		const requestedModel = options?.model?.trim();
		const modelResolution = await this.resolveModelIdentifier(requestedModel, session.cwd);
		const resolvedModel = modelResolution.model;
		const configuredDefaultModel = modelResolution.defaultModel;
		const catalogThinkingLevelsByModel = modelResolution.thinkingLevelsByModel;
		const permissionMode = await this.resolvePermissionMode(options);
		const userMessage = await this.buildUserMessage(text, options?.attachments);
		if (token.isCancellationRequested) {
			return;
		}
		const isRemoteSession = Boolean(this.remoteTarget);
		let lastRunHadEffortFlag = false;

		const runOnce = async (
			modelOverride: string | undefined,
			forceResume = false,
			forceSessionId = false,
			includeEffort = true,
		): Promise<void> => {
			if (token.isCancellationRequested) {
				return;
			}
			const hasTranscript = forceResume || forceSessionId
				? false
				: shouldPreserveSessionId(session) || !!session.file || await this.hasPersistedTranscript(session.id, session.cwd);
			if (hasTranscript && session.provisional) {
				session.provisional = false;
			}
			const useResume = forceSessionId
				? false
				: Boolean(forceResume || (isRemoteSession ? (!session.provisional || hasTranscript) : hasTranscript));
			const effectiveModel = modelOverride ?? configuredDefaultModel ?? this.initBySession.get(session.id)?.model;
			const effortArg = includeEffort ? this.mapClaudeEffortArg(options?.thinking, effectiveModel, catalogThinkingLevelsByModel) : undefined;
			lastRunHadEffortFlag = Boolean(effortArg);
			const bypassPermissions = permissionMode === 'bypassPermissions';
			const args = [
				'--print', '--verbose',
				'--input-format', 'stream-json',
				'--output-format', 'stream-json',
				'--include-partial-messages',
				...(permissionMode ? ['--permission-mode', permissionMode] : []),
				...(bypassPermissions ? ['--permission-prompts', 'none'] : ['--permission-prompts', 'host']),
				...(modelOverride ? ['--model', modelOverride] : []),
				...(effortArg ? ['--effort', effortArg] : []),
				useResume ? '--resume' : '--session-id',
				session.id,
			];
			const thinkingTokens = this.mapClaudeThinkingTokens(options?.thinking, effectiveModel, catalogThinkingLevelsByModel);
			const identity = { sessionId: session.id };
			const customEnv: NodeJS.ProcessEnv = this.remoteTarget
				? await prepareRemoteAgentChildEnv(this.remoteTarget, identity)
				: await prepareAgentChildEnv(identity);
			if (thinkingTokens !== undefined) {
				customEnv.MAX_THINKING_TOKENS = thinkingTokens;
			}
			if (options?.thinking === 'off' || options?.thinking === 'none') {
				customEnv.CLAUDE_CODE_DISABLE_THINKING = '1';
			}

			const remotePersistentId = this.remoteTarget && this.remoteTarget.os !== 'windows'
				? `${buildRemotePersistentPrefix(this.id, session.id)}-${randomUUID().slice(0, 8)}`
				: undefined;
			const userLinePayload = JSON.stringify({ type: 'user', session_id: session.id, parent_tool_use_id: null, message: { role: 'user', content: userMessage } }) + '\n';
			const { sawResult, interimUsage } = await this.streamPersistentClaudeRun(session, {
				args,
				customEnv,
				remotePersistentId,
				userLinePayload,
				bypassPermissions,
				stream,
				token,
				options: { ...options, model: effectiveModel },
			});
			if (!sawResult && interimUsage && !this.lastTurnUsageBySession.has(session.id)) {
				const fallbackModel = modelOverride ?? this.initBySession.get(session.id)?.model;
				const fallbackUsage = turnUsageFromPayload(interimUsage, undefined, undefined, fallbackModel);
				if (fallbackUsage.totalTokens > 0) {
					this.lastTurnUsageBySession.set(session.id, fallbackUsage);
				}
			}
		};

		let activeModel: string | undefined = resolvedModel;
		let triedConfiguredDefault = false;
		let forceResume = false;
		let forceSessionId = false;
		let includeEffort = true;
		for (let retryStep = 0; retryStep < 5; retryStep++) {
			try {
				await runOnce(activeModel, forceResume, forceSessionId, includeEffort);
				session.provisional = false;
				return;
			} catch (error) {
				const msg = error instanceof Error ? error.message : String(error);
				const attemptWroteText = Boolean((error as { wroteText?: boolean } | undefined)?.wroteText);
				const canRetry = retryStep + 1 < 5;
				if (canRetry && !attemptWroteText && !forceSessionId && !shouldPreserveSessionId(session) && /no conversation found with session id|failed to resume session|session .* not found|conversation .* not found/i.test(msg)) {
					forceResume = false;
					forceSessionId = true;
					session.provisional = true;
					continue;
				}
				if (canRetry && !attemptWroteText && !forceResume && /already in use|already exists/i.test(msg)) {
					forceSessionId = false;
					forceResume = true;
					session.provisional = false;
					continue;
				}
				if (canRetry && !attemptWroteText && includeEffort && lastRunHadEffortFlag && isClaudeEffortRejectedError(msg)) {
					includeEffort = false;
					continue;
				}
				if (
					canRetry
					&& !attemptWroteText
					&& activeModel
					&& /(?:unknown|invalid|unsupported)[ _-]*model|model_not_found|model.*(?:not[ _-]?(?:found|supported)|does not exist)|no configured api key|does not exist/i.test(msg)
				) {
					if (configuredDefaultModel && activeModel !== configuredDefaultModel && !triedConfiguredDefault) {
						triedConfiguredDefault = true;
						stream.progress(vscode.l10n.t('Model "{0}" was rejected by Claude Code; retrying with default model…', activeModel));
						activeModel = configuredDefaultModel;
						continue;
					}
					stream.progress(vscode.l10n.t('Model "{0}" was rejected by Claude Code; retrying with default model…', activeModel));
					activeModel = undefined;
					continue;
				}
				if (!isRemoteSession && !shouldPreserveSessionId(session) && !(await this.hasPersistedTranscript(session.id, session.cwd))) {
					session.provisional = true;
				}
				throw error;
			}
		}
	}

	async getRuntimeCapabilities(cwd: string, session?: NativeSession): Promise<EngineRuntimeCapabilities> {
		const sessionInit = session ? this.initBySession.get(session.id) : undefined;
		const init = sessionInit ?? this.lastInit;
		const commands: Array<{ name: string; description?: string }> = [];
		const seen = new Set<string>();
		const addCommand = (rawName: string, description?: string) => {
			const name = rawName.replace(/^\/+/, '').trim();
			if (name && !seen.has(name)) {
				seen.add(name);
				commands.push(description ? { name, description } : { name });
			}
		};
		for (const name of init?.slashCommands ?? []) {
			addCommand(name);
		}
		for (const skill of init?.skills ?? []) {
			addCommand(skill.name, skill.description);
		}
		const catalog = await this.readConfiguredClaudeCatalog(cwd);
		const models: Array<{ id: string; name: string; description?: string }> = [];
		const seenModels = new Set<string>();
		for (const model of catalog.models) {
			if (!seenModels.has(model.id)) {
				seenModels.add(model.id);
				models.push({
					id: model.id,
					name: model.label,
					...(model.description ? { description: model.description } : {}),
				});
			}
		}
		if (
			sessionInit?.model
			&& !seenModels.has(sessionInit.model)
			&& !(catalog.replaceBuiltInOptions && isBuiltInAnthropicClaudeModelId(sessionInit.model))
		) {
			models.push({ id: sessionInit.model, name: sessionInit.model });
		}
		return {
			...(catalog.defaultModel ? { defaultModel: catalog.defaultModel } : {}),
			commands,
			models,
			...(Object.keys(catalog.thinkingLevelsByModel).length > 0 ? { thinkingLevelsByModel: catalog.thinkingLevelsByModel } : {}),
		};
	}

	async executeCommand(session: NativeSession, command: string, argsText: string, stream: vscode.ChatResponseStream, token: vscode.CancellationToken, options?: EngineSendOptions): Promise<boolean> {
		if (token.isCancellationRequested) {
			return true;
		}
		const name = command.replace(/^\/+/, '').trim().toLowerCase();
		switch (name) {
			case 'cost':
			case 'usage':
			case 'context':
				this.renderUsage(session, stream, options, name === 'context');
				return true;
			case 'mcp':
				await this.renderMcp(session, stream);
				return true;
			case 'memory':
				if (argsText.trim()) {
					return false;
				}
				await this.renderMemory(session, stream);
				return true;
			case 'doctor':
				await this.renderDoctor(session, stream, token);
				return true;
			case 'agents':
				await this.renderAgents(session, stream);
				return true;
			case 'config':
				this.renderConfig(session, stream, options);
				return true;
			default:
				// Prompt/skill commands ('init', 'compact', 'review', 'security-review', 'verify', 'debug',
				// 'simplify', 'deep-research', 'recap', 'loop', …) run on Claude itself.
				return false;
		}
	}

	private renderUsage(session: NativeSession, stream: vscode.ChatResponseStream, options: EngineSendOptions | undefined, includeContext: boolean): void {
		const usage = this.usageBySession.get(session.id);
		const init = this.initBySession.get(session.id) ?? this.lastInit;
		const model = options?.model?.trim() && options.model.trim() !== 'default' ? options.model.trim() : init?.model;
		const rows: Array<[string, string]> = [];
		rows.push([vscode.l10n.t('Model'), model ?? vscode.l10n.t('Not reported yet')]);
		rows.push([vscode.l10n.t('Effort'), options?.thinking ?? vscode.l10n.t('Default')]);
		rows.push([vscode.l10n.t('Permission mode'), options?.permissionMode ?? init?.permissionMode ?? (isAutonomousModeEnabled() ? 'bypassPermissions' : 'acceptEdits')]);
		rows.push([vscode.l10n.t('Session'), session.id]);
		rows.push([vscode.l10n.t('Turns'), usage?.numTurns !== undefined ? String(usage.numTurns) : vscode.l10n.t('Not reported yet')]);
		rows.push([vscode.l10n.t('Duration'), usage?.durationMs !== undefined ? `${(usage.durationMs / 1000).toFixed(1)}s` : vscode.l10n.t('Not reported yet')]);
		rows.push([vscode.l10n.t('Total cost'), usage?.totalCostUsd !== undefined ? `$${usage.totalCostUsd.toFixed(4)}` : vscode.l10n.t('Not reported yet')]);
		rows.push([vscode.l10n.t('Input tokens'), usage?.inputTokens !== undefined ? usage.inputTokens.toLocaleString() : vscode.l10n.t('Not reported yet')]);
		rows.push([vscode.l10n.t('Output tokens'), usage?.outputTokens !== undefined ? usage.outputTokens.toLocaleString() : vscode.l10n.t('Not reported yet')]);
		rows.push([vscode.l10n.t('Cache read tokens'), usage?.cacheReadInputTokens !== undefined ? usage.cacheReadInputTokens.toLocaleString() : vscode.l10n.t('Not reported yet')]);
		rows.push([vscode.l10n.t('Cache write tokens'), usage?.cacheCreationInputTokens !== undefined ? usage.cacheCreationInputTokens.toLocaleString() : vscode.l10n.t('Not reported yet')]);
		if (includeContext) {
			rows.push([vscode.l10n.t('Context window'), contextWindowLabel(model)]);
			rows.push([vscode.l10n.t('Context used'), usage?.inputTokens !== undefined ? vscode.l10n.t('{0} input tokens in the last turn', usage.inputTokens.toLocaleString()) : vscode.l10n.t('Not reported yet')]);
		}
		stream.markdown(`${nameOfUsageReport(includeContext)}\n\n`);
		stream.markdown(`| ${vscode.l10n.t('Metric')} | ${vscode.l10n.t('Value')} |\n| --- | --- |\n`);
		for (const [metric, value] of rows) {
			stream.markdown(`| ${escapeTableCell(metric)} | ${escapeTableCell(value)} |\n`);
		}
		if (!usage) {
			stream.markdown(`\n${vscode.l10n.t('No usage has been recorded for this session yet. Send a message first.')}`);
		}
	}

	private async renderMcp(session: NativeSession, stream: vscode.ChatResponseStream): Promise<void> {
		const sources = this.remoteTarget
			? [
				{ label: vscode.l10n.t('Project .mcp.json'), file: joinRemotePath(this.remoteTarget.os, session.cwd, '.mcp.json') },
				...(this.remoteTarget.remoteHome ? [
					{ label: vscode.l10n.t('User ~/.claude.json'), file: joinRemotePath(this.remoteTarget.os, this.remoteTarget.remoteHome, '.claude.json') },
					{ label: vscode.l10n.t('User settings.json'), file: joinRemotePath(this.remoteTarget.os, this.remoteHomePrefix(), 'settings.json') },
				] : []),
			]
			: [
				{ label: vscode.l10n.t('Project .mcp.json'), file: path.join(session.cwd, '.mcp.json') },
				{ label: vscode.l10n.t('User ~/.claude.json'), file: path.join(os.homedir(), '.claude.json') },
				{ label: vscode.l10n.t('User settings.json'), file: path.join(this.configDir(), 'settings.json') },
			];
		const rows: Array<[string, string, string]> = [];
		for (const source of sources) {
			const json = await this.readJsonObject(source.file);
			const servers = json?.mcpServers;
			if (!servers || typeof servers !== 'object' || Array.isArray(servers)) {
				continue;
			}
			for (const [name, value] of Object.entries(servers as Record<string, unknown>)) {
				const server = value && typeof value === 'object' ? value as Record<string, unknown> : {};
				const type = typeof server.type === 'string' ? server.type : typeof server.url === 'string' ? 'http' : typeof server.command === 'string' ? 'stdio' : vscode.l10n.t('unknown');
				rows.push([source.label, name, type]);
			}
		}
		stream.markdown(`### ${vscode.l10n.t('MCP servers')}\n\n`);
		if (rows.length === 0) {
			stream.markdown(`${vscode.l10n.t('No MCP servers are configured in the checked configuration files.')}\n`);
		} else {
			stream.markdown(`| ${vscode.l10n.t('Source')} | ${vscode.l10n.t('Server')} | ${vscode.l10n.t('Type')} |\n| --- | --- | --- |\n`);
			for (const [source, name, type] of rows) {
				stream.markdown(`| ${escapeTableCell(source)} | ${escapeTableCell(name)} | ${escapeTableCell(type)} |\n`);
			}
		}
		const init = this.initBySession.get(session.id) ?? this.lastInit;
		if (init?.mcpServers.length) {
			stream.markdown(`\n**${vscode.l10n.t('Last reported by Claude')}**\n\n`);
			for (const server of init.mcpServers) {
				stream.markdown(`- ${escapeTableCell(server.name)}${server.status ? ` — ${escapeTableCell(server.status)}` : ''}\n`);
			}
		}
	}

	private async renderMemory(session: NativeSession, stream: vscode.ChatResponseStream): Promise<void> {
		const files = this.remoteTarget
			? [
				joinRemotePath(this.remoteTarget.os, session.cwd, 'AGENTS.md'),
				joinRemotePath(this.remoteTarget.os, session.cwd, 'CLAUDE.md'),
				joinRemotePath(this.remoteTarget.os, session.cwd, '.claude', 'CLAUDE.md'),
				...(this.remoteTarget.remoteHome ? [joinRemotePath(this.remoteTarget.os, this.remoteHomePrefix(), 'CLAUDE.md')] : []),
			]
			: [
				path.join(session.cwd, 'AGENTS.md'),
				path.join(session.cwd, 'CLAUDE.md'),
				path.join(session.cwd, '.claude', 'CLAUDE.md'),
				path.join(this.configDir(), 'CLAUDE.md'),
			];
		const rows: string[] = [];
		for (const file of files) {
			try {
				const content = this.remoteTarget
					? await readRemoteTextFile(this.remoteTarget, file)
					: await fs.readFile(file, 'utf8');
				if (content === undefined) {
					continue;
				}
				const size = Buffer.byteLength(content, 'utf8');
				const excerpt = content.split('\n').map(line => line.trim()).filter(line => line && !line.startsWith('#')).slice(0, 3).join(' ').slice(0, 240);
				const label = this.remoteTarget ? `\`${file}\`` : `[${file}](${vscode.Uri.file(file).toString()})`;
				rows.push(`- ${label} — ${size.toLocaleString()} bytes${excerpt ? ` — ${escapeTableCell(excerpt)}` : ''}`);
			} catch { /* Missing memory files are expected. */ }
		}
		stream.markdown(`### ${vscode.l10n.t('Claude memory files')}\n\n`);
		if (rows.length === 0) {
			stream.markdown(`${vscode.l10n.t('No CLAUDE.md memory files were found for this project or user.')}\n`);
		} else {
			stream.markdown(`${rows.join('\n')}\n`);
		}
		stream.markdown(`\n${vscode.l10n.t('Run `/memory` with instructions to have Claude update its memory.')}`);
	}

	private async renderDoctor(session: NativeSession, stream: vscode.ChatResponseStream, token: vscode.CancellationToken): Promise<void> {
		stream.markdown(`### ${vscode.l10n.t('Claude Code doctor')}\n\n`);
		const check = async (label: string, probe: () => Promise<string | undefined>): Promise<void> => {
			try {
				const detail = await probe();
				stream.markdown(`- ✅ ${escapeTableCell(label)}${detail ? ` — ${escapeTableCell(detail)}` : ''}\n`);
			} catch (error) {
				stream.markdown(`- ⚠️ ${escapeTableCell(label)} — ${escapeTableCell(error instanceof Error ? error.message : String(error))}\n`);
			}
		};
		await check(vscode.l10n.t('Executable'), async () => {
			if (this.remoteTarget) {
				return `${this.executable} (${this.remoteTarget.alias})`;
			}
			await fs.access(this.executable);
			return this.executable;
		});
		await check(vscode.l10n.t('Version'), async () => (await capture(this.executable, ['--version'], token, session.cwd, undefined, this.remoteTarget)).trim().split('\n')[0]);
		const configDir = this.configDir();
		await check(vscode.l10n.t('Settings'), async () => {
			if (this.remoteTarget) {
				const remoteHome = this.remoteTarget.remoteHome;
				const base = remoteHome ? joinRemotePath(this.remoteTarget.os, remoteHome, '.claude') : undefined;
				if (!base) {
					return vscode.l10n.t('remote home unknown');
				}
				const batch = await readRemoteTextFilesBatch(this.remoteTarget, [
					joinRemotePath(this.remoteTarget.os, base, 'settings.json'),
					joinRemotePath(this.remoteTarget.os, base, 'settings.local.json'),
				]).catch(() => new Map<string, string | undefined>());
				const found = [...batch.entries()].filter(([, v]) => v !== undefined).map(([p]) => path.posix.basename(p.replace(/\\/g, '/')));
				return found.length ? found.join(', ') : vscode.l10n.t('none found');
			}
			const files = [path.join(configDir, 'settings.json'), path.join(configDir, 'settings.local.json')];
			const found: string[] = [];
			for (const file of files) {
				try {
					await fs.access(file);
					found.push(path.basename(file));
				} catch { /* Report the ones that exist. */ }
			}
			return found.length ? found.join(', ') : vscode.l10n.t('none found');
		});
		await check(vscode.l10n.t('MCP configuration'), async () => {
			const found: string[] = [];
			if (this.remoteTarget) {
				const remoteFiles = [joinRemotePath(this.remoteTarget.os, session.cwd, '.mcp.json')];
				if (this.remoteTarget.remoteHome) {
					remoteFiles.push(joinRemotePath(this.remoteTarget.os, this.remoteTarget.remoteHome, '.claude.json'));
				}
				const batch = await readRemoteTextFilesBatch(this.remoteTarget, remoteFiles).catch(() => new Map<string, string | undefined>());
				for (const [file, content] of batch.entries()) {
					if (content !== undefined) {
						found.push(file);
					}
				}
			} else {
				const files = [path.join(session.cwd, '.mcp.json'), path.join(os.homedir(), '.claude.json')];
				for (const file of files) {
					try {
						await fs.access(file);
						found.push(file);
					} catch { /* Report the ones that exist. */ }
				}
			}
			const init = this.initBySession.get(session.id) ?? this.lastInit;
			if (init?.mcpServers.length) {
				found.push(vscode.l10n.t('{0} server(s) at last init', String(init.mcpServers.length)));
			}
			return found.length ? found.join(', ') : vscode.l10n.t('none found');
		});
		const init = this.initBySession.get(session.id) ?? this.lastInit;
		await check(vscode.l10n.t('Session initialization'), async () => init
			? vscode.l10n.t('{0} commands, {1} skills, {2} agents reported', String(init.slashCommands.length), String(init.skills.length), String(init.agents.length))
			: vscode.l10n.t('not reported yet'));
	}

	private async renderAgents(session: NativeSession, stream: vscode.ChatResponseStream): Promise<void> {
		const init = this.initBySession.get(session.id) ?? this.lastInit;
		stream.markdown(`### ${vscode.l10n.t('Claude agents')}\n\n`);
		const reported = init?.agents ?? [];
		stream.markdown(`**${vscode.l10n.t('Reported by Claude')}**\n\n`);
		stream.markdown(reported.length ? reported.map(agent => `- ${escapeTableCell(agent)}`).join('\n') + '\n' : `${vscode.l10n.t('None reported yet. Send a message first.')}\n`);
		if (this.remoteTarget) {
			return;
		}
		const directories = [path.join(session.cwd, '.claude', 'agents'), path.join(this.configDir(), 'agents')];
		const custom: string[] = [];
		for (const directory of directories) {
			let entries: string[];
			try {
				entries = (await fs.readdir(directory)).filter(name => name.endsWith('.md'));
			} catch {
				continue;
			}
			for (const entry of entries.sort()) {
				const file = path.join(directory, entry);
				let description: string | undefined;
				try {
					const content = await fs.readFile(file, 'utf8');
					description = /^---\s*\n[\s\S]*?^description:\s*(.+)$/m.exec(content)?.[1]?.trim();
				} catch { /* Missing or unreadable agent files are skipped. */ }
				custom.push(`- [${entry}](${vscode.Uri.file(file).toString()})${description ? ` — ${escapeTableCell(description)}` : ''}`);
			}
		}
		stream.markdown(`\n**${vscode.l10n.t('Custom agent files')}**\n\n`);
		stream.markdown(custom.length ? custom.join('\n') + '\n' : `${vscode.l10n.t('No custom agents were found in .claude/agents.')}\n`);
	}

	private renderConfig(session: NativeSession, stream: vscode.ChatResponseStream, options: EngineSendOptions | undefined): void {
		const init = this.initBySession.get(session.id) ?? this.lastInit;
		const model = options?.model?.trim() && options.model.trim() !== 'default' ? options.model.trim() : init?.model;
		const rows: Array<[string, string]> = [
			[vscode.l10n.t('Model'), model ?? vscode.l10n.t('Claude default')],
			[vscode.l10n.t('Thinking'), options?.thinking ?? vscode.l10n.t('Default')],
			[vscode.l10n.t('Permission mode'), options?.permissionMode ?? init?.permissionMode ?? vscode.l10n.t('Configured')],
			[vscode.l10n.t('Working directory'), session.cwd],
			[vscode.l10n.t('Session ID'), session.id],
			[vscode.l10n.t('State'), session.provisional ? vscode.l10n.t('Provisional') : vscode.l10n.t('Started')],
		];
		stream.markdown(`### ${vscode.l10n.t('Claude session configuration')}\n\n| ${vscode.l10n.t('Setting')} | ${vscode.l10n.t('Value')} |\n| --- | --- |\n`);
		for (const [setting, value] of rows) {
			stream.markdown(`| ${escapeTableCell(setting)} | ${escapeTableCell(value)} |\n`);
		}
	}

	private async readJsonObject(file: string): Promise<Record<string, unknown> | undefined> {
		try {
			const raw = this.remoteTarget
				? await readRemoteTextFile(this.remoteTarget, file)
				: await fs.readFile(file, 'utf8');
			if (!raw) {
				return undefined;
			}
			const value: unknown = JSON.parse(raw);
			return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
		} catch {
			return undefined;
		}
	}

	private async verifiedLocalTranscriptLines(session: NativeSession, file: string): Promise<string[]> {
		const root = path.join(this.configDir(), 'projects');
		const child = claudeSubagent(session.id);
		if (child ? !file.replaceAll('\\', '/').endsWith('/' + child.relative) : path.basename(file) !== `${session.id}.jsonl`) {
			throw new Error(vscode.l10n.t('Cannot locate the Claude Code conversation file.'));
		}
		await verifyNativeHistoryFile(root, file, child ? 4 : 2);
		const lines = await readClaudeHeadTailLines(file, (await fs.stat(file)).size);
		const cwd = await fs.realpath(session.cwd).catch(() => path.resolve(session.cwd));
		const matches = lines.some(line => {
			let event: ClaudeEvent;
			try { event = JSON.parse(line); } catch { return false; }
			return (child ? child.matches(event) : event.sessionId === session.id) && (event.cwd === session.cwd || event.cwd === cwd);
		});
		if (!matches) { throw new Error(vscode.l10n.t('The Claude Code transcript does not match this conversation.')); }
		return lines;
	}

	async rename(session: NativeSession, title: string, token: vscode.CancellationToken): Promise<void> {
		if (token.isCancellationRequested) { throw new vscode.CancellationError(); }
		const customTitle = title.trim();
		if (!customTitle) { throw new Error(vscode.l10n.t('The session name cannot be empty.')); }
		// This is the append-only record used by the Claude Agent SDK's renameSession.
		const child = claudeSubagent(session.id);
		const expectedSuffix = '/' + (child?.relative ?? `${session.id}.jsonl`);
		const line = JSON.stringify({ type: 'custom-title', customTitle, ...(child?.identity ?? { sessionId: session.id }) }) + '\n';
		const isValidRemoteTranscriptFile = (candidate: string | undefined): candidate is string => {
			if (!candidate) { return false; }
			const normFile = candidate.replaceAll('\\', '/');
			return normFile.includes('/projects/') && normFile.endsWith(expectedSuffix);
		};
		const reusedRemoteFile = this.remoteTarget && isValidRemoteTranscriptFile(session.file) ? session.file : undefined;
		let file = this.remoteTarget
			? (reusedRemoteFile || (await this.list(token, undefined, session.id)).find(item => item.id === session.id)?.file)
			: (session.file || (await this.list(token, undefined, session.id)).find(item => item.id === session.id)?.file);
		if (!file || (this.remoteTarget && !isValidRemoteTranscriptFile(file))) {
			throw new Error(vscode.l10n.t('Cannot locate the Claude Code conversation file.'));
		}
		if (this.remoteTarget) {
			const appendRemote = async (targetFile: string) => {
				const posix = [
					`f=${posixQuote(targetFile)}`,
					`[ -s "$f" ] && [ -f "$f" ] && [ ! -L "$f" ] && [ ! -L "\${f%/*}" ] || exit 2`,
					`IFS= read -r line || exit 1`,
					`if [ -n "$(tail -c 1 -- "$f")" ]; then printf '\\n%s\\n' "$line"; else printf '%s\\n' "$line"; fi >> "$f"`,
				].join('\n');
				const windows = [
					`$ErrorActionPreference = 'Stop'`,
					`$f = Get-Item -LiteralPath ${psSingleQuote(targetFile)}`,
					`if (!$f.Length -or (($f.Attributes -bor $f.Directory.Attributes) -band [IO.FileAttributes]::ReparsePoint)) { exit 2 }`,
					`$s = [IO.File]::Open($f.FullName, 'Open', 'Read', 'ReadWrite')`,
					`try { [void]$s.Seek(-1, 'End'); $prefix = if ($s.ReadByte() -ne 10) { [char]10 } else { '' } } finally { $s.Dispose() }`,
					`$line = [Console]::In.ReadToEnd(); if (!$line) { exit 1 }`,
					`[IO.File]::AppendAllText($f.FullName, [string]$prefix + $line, $utf8)`,
				].join('; ');
				return execRemoteShell(this.remoteTarget!, posix, windows, { stdin: line, token });
			};
			let result = await appendRemote(file);
			if (result.code === 2 && reusedRemoteFile) {
				// Cached path may be stale/moved; fall back once to live remote lookup.
				const discovered = (await this.list(token, undefined, session.id)).find(item => item.id === session.id)?.file;
				if (discovered && discovered !== file && isValidRemoteTranscriptFile(discovered)) {
					file = discovered;
					result = await appendRemote(file);
				}
			}
			if (result.code !== 0) { throw new Error(result.stderr || vscode.l10n.t('Failed to rename the Claude Code session.')); }
			evictClaudeRemoteHistoryCache(this.remoteTarget.authority, session.id);
			return;
		}
		const lines = await this.verifiedLocalTranscriptLines(session, file);
		if (token.isCancellationRequested) { throw new vscode.CancellationError(); }
		await fs.appendFile(file, lines.at(-1) === '' ? line : '\n' + line, { flag: constants.O_WRONLY | constants.O_APPEND });
		claudeLocalMetaCache.delete(file);
	}

	async delete(session: NativeSession, token: vscode.CancellationToken): Promise<void> {
		if (this.runningBySession.get(session.id)?.size) { throw new Error(vscode.l10n.t('Claude Code is still running.')); }
		const clearLocalState = (deletedFile?: string) => {
			if (deletedFile) { claudeLocalMetaCache.delete(deletedFile); }
			this.initBySession.delete(session.id);
			this.usageBySession.delete(session.id);
			this.lastTurnUsageBySession.delete(session.id);
		};
		const child = claudeSubagent(session.id);
		const expectedSuffix = '/' + (child?.relative ?? `${session.id}.jsonl`);
		if (this.remoteTarget) {
			const file = session.file ?? (await this.list(token, undefined, session.id)).find(item => item.id === session.id)?.file;
			if (!file) {
				clearLocalState();
				return;
			}
			const normFile = file.replaceAll('\\', '/');
			if (!normFile.endsWith(expectedSuffix) || !normFile.includes('/projects/')) {
				throw new Error(vscode.l10n.t('Cannot locate the Claude Code conversation file.'));
			}
			const posix = [
				`f=${posixQuote(file)}`,
				`[ ! -e "$f" ] && [ ! -L "$f" ] && exit 0`,
				`[ -f "$f" ] && [ ! -L "$f" ] && [ ! -L "\${f%/*}" ] || exit 2`,
				`rm -f -- "$f"`,
			].join('\n');
			const windows = [
				`$ErrorActionPreference = 'Stop'`,
				`$p = ${psSingleQuote(file)}`,
				`if (!(Test-Path -LiteralPath $p)) { exit 0 }`,
				`$f = Get-Item -LiteralPath $p`,
				`if (($f.Attributes -bor $f.Directory.Attributes) -band [IO.FileAttributes]::ReparsePoint) { exit 2 }`,
				`Remove-Item -LiteralPath $f.FullName -Force`,
			].join('; ');
			const result = await execRemoteShell(this.remoteTarget, posix, windows, { token });
			if (result.code !== 0) {
				throw new Error(result.stderr || vscode.l10n.t('Failed to delete the remote Claude Code session.'));
			}
			clearLocalState();
			return;
		}
		const file = session.file ?? (await this.list(token, undefined, session.id)).find(item => item.id === session.id)?.file;
		if (!file) {
			if (!await hasLocalClaudeTranscript(session.id, session.cwd, this.configDir())) {
				clearLocalState();
				return;
			}
			throw new Error(vscode.l10n.t('Cannot locate the Claude Code conversation file.'));
		}
		try {
			await this.verifiedLocalTranscriptLines(session, file);
			await fs.unlink(file);
		} catch (error) {
			if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
				throw error;
			}
		}
		clearLocalState(file);
	}

	hibernateSession(nativeId: string): void {
		if (this.runningBySession.get(nativeId)?.size) {
			return;
		}
		this.initBySession.delete(nativeId);
		this.usageBySession.delete(nativeId);
		this.lastTurnUsageBySession.delete(nativeId);
		evictClaudeRemoteHistoryCache(this.remoteTarget?.authority, nativeId);
	}

	dispose(): void {
		for (const child of this.running) { stopEngine(child); }
		this.running.clear();
		this.runningBySession.clear();
		if (this.remoteTarget && this.remoteTarget.os !== 'windows') {
			for (const set of this.activePersistentIdsBySession.values()) {
				for (const pid of set) {
					void terminateRemotePersistentSession(this.remoteTarget, pid, { killTree: true }).catch(() => undefined);
				}
			}
		}
		this.activePersistentIdsBySession.clear();
		this.initBySession.clear();
		this.usageBySession.clear();
		this.lastTurnUsageBySession.clear();
	}
}
