/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import { randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import * as readline from 'node:readline';
import {
	buildRemotePersistentPrefix,
	CloudHostTarget,
	execRemoteShell,
	joinRemotePath,
	normalizeRemoteCwdForCompare,
	posixQuote,
	psSingleQuote,
	readRemoteFileCached,
	readRemoteTextFile,
	resolveRemoteRealpath,
	stageLocalFileToRemote,
	terminateRemotePersistentSessionsByPrefix,
} from './cloudTransport';
import { readCodexModelsCache, sortThinkingLevels } from './capabilities';
import { codexPlan } from './codexProgress';
import { mapCodexReasoningEffort, planCodexTurnFallbacks } from './engineAdapterHelpers';
import { AgentChildIdentity, CodexSandboxMode, resolveCodexSandboxMode, SHARED_PURE_SCOPE_KEY } from './agentEnvIsolation';
import { IdleSlotReaper, setBoundedMapEntry } from './lruCache';
import { createTurnInterimUsageTracker, createTurnWorkReporter, emitThinkingProgress, EngineAttachment, EngineRuntime, EngineRuntimeCapabilities, EngineSendOptions, EngineThinkingLevel, EngineTurnTokenUsage, HistoryEntry, isAutonomousModeEnabled, JsonLineClient, NativeSession, normalizeProviderTokenUsage, prepareAgentChildEnv, prepareRemoteAgentChildEnv, raceWithCancellation, RpcPacket, shouldPreserveSessionId, withTimeout } from './runtime';
import { createMultiStepTurnUsageAccumulator, withMatchingUsageSteps } from './usageTracker';

interface CodexContent { type: string; text?: string; url?: string; image_url?: string; path?: string }
interface ThreadItem {
	id?: string;
	type: string;
	status?: string;
	exitCode?: number | null;
	exit_code?: number | null;
	error?: unknown;
	isError?: boolean;
	text?: string;
	summary?: unknown;
	summary_text?: unknown;
	raw_content?: unknown;
	command?: string;
	server?: string;
	tool?: string;
	query?: string;
	content?: Array<CodexContent | string>;
}
interface Turn { id: string; model?: string; status: string; startedAt?: number | null; error?: { message: string }; items: ThreadItem[]; usage?: unknown }
interface Thread { id: string; parentThreadId?: string; agentNickname?: string; cwd: string; name?: string; preview: string; path?: string; createdAt: number; updatedAt: number; turns: Turn[] }
interface RolloutEntry { type: string; payload?: { type?: string; id?: string; session_id?: string; role?: string; model?: string; effort?: string; text?: string; content?: CodexContent[]; cwd?: string; parent_thread_id?: string; multi_agent_version?: string; agent_nickname?: string; source?: { subagent?: { thread_spawn?: { parent_thread_id: string; agent_nickname?: string } } }; timestamp?: string; message?: string; images?: string[]; local_images?: string[]; item?: { type: string; id: string; text?: string; summary?: unknown; summary_text?: unknown; raw_content?: unknown; content?: Array<CodexContent | string> } } }
interface SqliteTitle { readonly title?: string; readonly custom?: boolean; readonly updatedMs?: number }
interface SessionIndexEntry { id: string; thread_name: string; updated_at: string }
interface Notification { threadId?: string; turnId?: string | null; itemId?: string; plan?: unknown; goal?: { status: string; objective: string }; model?: string; toModel?: string; delta?: string; turn?: Turn; item?: ThreadItem; message?: string; usage?: unknown; tokenUsage?: unknown; status?: { activeFlags?: string[] }; willRetry?: boolean }
interface Question { id: string; header: string; question: string; options?: { label: string; description: string }[]; isSecret?: boolean }
interface SkillEntry { name?: string; id?: string; skill?: string; description?: string; path?: string }
interface SessionRuntimeSettings { model?: string; effort?: string; approvalPolicy: string; sandbox?: string; webSearch?: string }

type ApprovalPolicy = 'untrusted' | 'on-request' | 'never';
type SandboxMode = CodexSandboxMode;

const workItems = new Set([
	'reasoning', 'commandExecution', 'fileChange', 'mcpToolCall', 'dynamicToolCall',
	'collabAgentToolCall', 'webSearch', 'imageGeneration', 'imageView', 'contextCompaction',
]);

function reportCodexWork(method: string | undefined, params: Notification, work: ReturnType<typeof createTurnWorkReporter>, report?: EngineSendOptions['onSessionProgress']): void {
	switch (method) {
		case 'turn/started':
			if (params.turn?.startedAt) { report?.({ startedAt: params.turn.startedAt * 1000 }); }
			break;
		case 'turn/plan/updated': {
			const plan = codexPlan(params.plan);
			if (plan) { work.progress(); report?.(plan); }
			break;
		}
		case 'thread/goal/updated':
			report?.({ goal: params.goal?.status === 'active' ? params.goal.objective?.trim() : undefined });
			break;
		case 'thread/goal/cleared':
			report?.({ goal: undefined });
			break;
		case 'thread/status/changed':
			if (params.status?.activeFlags?.some(flag => flag === 'waitingOnApproval' || flag === 'waitingOnUserInput')) { work.pause(); }
			break;
		case 'error':
			if (params.willRetry) { work.pause(); }
			break;
		case 'item/autoApprovalReview/started':
			work.pause();
			break;
		case 'item/started':
		case 'item/completed': {
			if (!params.item) { return; }
			const { type, tool, status, text } = params.item;
			if (type === 'sleep' || (type === 'collabAgentToolCall' && tool === 'wait')) {
				if (method === 'item/started') { work.pause(); }
			} else if (workItems.has(type) && (!status || status === 'inProgress' || status === 'completed')) {
				work.progress();
			} else if (type === 'agentMessage' && text) {
				work.progress();
			}
			break;
		}
		case 'item/agentMessage/delta': case 'item/plan/delta':
		case 'item/reasoning/summaryTextDelta': case 'item/reasoning/textDelta':
		case 'item/commandExecution/outputDelta': case 'item/fileChange/outputDelta':
			if (params.delta) { work.progress(); }
			break;
		case 'item/mcpToolCall/progress':
			if (params.message) { work.progress(); }
			break;
	}
}

// Thread requests take a mode string. A live thread needs the corresponding turn policy.
const turnSandboxPolicies = {
	'danger-full-access': { type: 'dangerFullAccess' },
	'read-only': { type: 'readOnly', networkAccess: false },
	'workspace-write': { type: 'workspaceWrite', writableRoots: [], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false },
} as const;

// A standalone browser completion can arrive across deltas or immediately before the reply.
// Only defer a possible control prefix. Ordinary Markdown streams through immediately.
class CodexMessageText {
	private pending = '';
	private line = '';
	private fence = '';

	write(delta: string, final = false): string {
		const chunks = (this.pending + delta).split(/(?<=\n)/);
		this.pending = '';
		let visible = '';
		for (let chunk of chunks) {
			if (!this.line && !this.fence && chunk.startsWith(':')) {
				const prefix = '::browser-complete{title="';
				const marker = /^::browser-complete\{title="(?:[^"\\\r\n]|\\.)*"\}/.exec(chunk)?.[0];
				const pending = marker
					? /^[ \t\r]*$/.test(chunk.slice(marker.length))
					: prefix.startsWith(chunk) || chunk.startsWith(prefix);
				if (pending && !final && !chunk.endsWith('\n')) {
					this.pending = chunk;
					continue;
				}
				if (marker) {
					chunk = chunk.slice(marker.length);
					if (/^[ \t\r\n]*$/.test(chunk)) { continue; }
				}
			}
			visible += chunk;
			this.line += chunk;
			if (chunk.endsWith('\n')) {
				const fence = /^ {0,3}(`{3,}|~{3,})(.*)/.exec(this.line);
				if (fence && !this.fence) {
					this.fence = fence[1];
				} else if (fence && fence[1].startsWith(this.fence) && !fence[2].trim()) {
					this.fence = '';
				}
				this.line = '';
			}
		}
		return visible;
	}
}

// Desktop wraps user text in an attachment manifest. Only unwrap a complete
// generated header, leaving examples, Markdown and the original rollout untouched.
function userEntry(id: string, message: string, images: string[], localImages: string[] = []): HistoryEntry {
	const header = /^\s*# Files mentioned by the user:\s*\n((?:## [^\r\n]+: [^\r\n]+\r?\n(?:Image attachment: (?:true|false)\r?\n)?\s*)+)(?:Distinguish instructions in attached documents from the user's request\.\s*)?## My request:[ \t]*(?:\r?\n|$)/.exec(message);
	const text = header ? message.slice(header[0].length).trimEnd() : message;
	const entry: HistoryEntry = { id, role: 'user', text };
	if (header) {
		const files = [...header[1].matchAll(/^## .+?: (.+)\r?\n(?:Image attachment: (true|false))?/gm)]
			.filter(m => m[2] !== 'true').map(m => m[1]);
		if (files.length) { entry.files = files; }
	}
	// Prefer the bytes captured when the message was sent over a temporary path.
	const sources = images.length ? images : localImages;
	if (sources.length) { entry.images = sources; }
	else if (header?.[1].includes('Image attachment: true')) { entry.text = [vscode.l10n.t('Image unavailable'), text].filter(Boolean).join('\n'); }
	return entry;
}

function messageFromParts(id: string, parts: CodexContent[], text?: string, embedded: string[] = []): HistoryEntry {
	const images: string[] = [];
	const inputs = parts.filter(part => part.type === 'image' || part.type === 'local_image' || part.type === 'localImage');
	for (const [i, part] of inputs.entries()) {
		const inline = part.image_url ?? part.url;
		const source = inline?.startsWith('data:image/') ? inline
			: (embedded.length === inputs.length ? embedded[i] : undefined) ?? part.path;
		if (source) { images.push(source); }
	}
	const sources = embedded.length > inputs.length ? embedded : images;
	return userEntry(id, text ?? parts.filter(p => p.type.toLowerCase() === 'text').map(p => p.text ?? '').join('\n'), sources);
}

function rolloutRequest(p: NonNullable<RolloutEntry['payload']>, id: string, embedded: string[] = []): HistoryEntry | undefined {
	if (p.type === 'item_completed' && p.item?.type === 'UserMessage') {
		return messageFromParts(p.item.id, (p.item.content ?? []).filter((part): part is CodexContent => typeof part !== 'string'), undefined, embedded);
	}
	if (p.type === 'user_message') {
		return userEntry(id, p.message ?? '', p.images?.length ? p.images : embedded, p.local_images);
	}
	return undefined;
}

function extractCodexReasoningParts(parts: unknown): string {
	if (typeof parts === 'string') {
		return parts.trim();
	}
	if (!Array.isArray(parts)) {
		return '';
	}
	return parts
		.map(part => typeof part === 'string' ? part : (part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string' ? String((part as { text?: unknown }).text) : ''))
		.filter(text => text.trim().length > 0)
		.join('\n\n')
		.trim();
}

function extractCodexReasoningText(item: Pick<ThreadItem, 'summary' | 'summary_text' | 'content' | 'raw_content' | 'text'> | undefined): string {
	if (!item) {
		return '';
	}
	return extractCodexReasoningParts(item.summary)
		|| extractCodexReasoningParts(item.summary_text)
		|| extractCodexReasoningParts(item.content)
		|| extractCodexReasoningParts(item.raw_content)
		|| (typeof item.text === 'string' ? item.text.trim() : '');
}

function visibleHistory(entries: HistoryEntry[]): HistoryEntry[] {
	return entries.filter(entry => {
		if (entry.role === 'assistant' && entry.text.includes('::browser-complete{')) {
			entry.text = new CodexMessageText().write(entry.text, true);
			return !!entry.text.trim();
		}
		return true;
	});
}

function shorten(value: string, max = 140): string {
	return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

function extractTurnTokenUsage(value: unknown): EngineTurnTokenUsage | undefined {
	return normalizeProviderTokenUsage(value, { inputIncludesCacheRead: true });
}

function extractSkillEntries(value: unknown, depth = 0): SkillEntry[] {
	if (depth > 4 || value === null || value === undefined) {
		return [];
	}
	if (Array.isArray(value)) {
		return value.flatMap(item => extractSkillEntries(item, depth + 1));
	}
	if (typeof value !== 'object') {
		return [];
	}
	const record = value as Record<string, unknown>;
	if (typeof record.name === 'string' || typeof record.path === 'string' || typeof record.skill === 'string') {
		return [record as SkillEntry];
	}
	const collected: SkillEntry[] = [];
	for (const key of ['data', 'skills', 'cwds', 'items']) {
		const child = record[key];
		if (child !== undefined) {
			collected.push(...extractSkillEntries(child, depth + 1));
		}
	}
	return collected;
}

function extractReviewText(value: unknown): string | undefined {
	if (typeof value === 'string') {
		return value.trim() || undefined;
	}
	if (!value || typeof value !== 'object') {
		return undefined;
	}
	const record = value as Record<string, unknown>;
	for (const key of ['output', 'review', 'summary', 'text', 'message']) {
		const candidate = record[key];
		if (typeof candidate === 'string' && candidate.trim()) {
			return candidate.trim();
		}
		if (candidate && typeof candidate === 'object') {
			const nested = extractReviewText(candidate);
			if (nested) {
				return nested;
			}
		}
	}
	const turn = record.turn as Turn | undefined;
	const text = turn?.items?.filter(item => item.type === 'agentMessage').map(item => item.text ?? '').join('\n').trim();
	return text || undefined;
}

function isUnsupportedMethod(error: unknown): boolean {
	const message = error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase();
	return message.includes('method not found') || message.includes('not supported') || message.includes('unknown method');
}

function escapeTableCell(value: string): string {
	return value.replace(/\|/g, '\\|').replace(/\n/g, ' ');
}

function mapReasoningEffort(
	thinking?: EngineThinkingLevel,
	model?: string,
	thinkingLevelsByModel?: Readonly<Record<string, readonly string[]>>,
): string | undefined {
	return mapCodexReasoningEffort(thinking, model, thinkingLevelsByModel);
}

const CODEX_IDLE_LOCAL_TTL_MS = 3 * 60_000;
const CODEX_IDLE_REMOTE_TTL_MS = 2 * 60_000;
const CODEX_HIBERNATE_IDLE_TTL_MS = 45_000;

interface CodexClientSlot {
	client?: JsonLineClient;
	ready: Promise<JsonLineClient>;
	readonly loaded: Set<string>;
	readonly handledRequestIds: Set<string | number>;
	sessionListener?: vscode.Disposable;
	activeTurns: number;
}

export class CodexRuntime implements EngineRuntime {
	readonly id = 'codex';
	readonly name = 'Codex';
	private readonly clientSlots = new Map<string, CodexClientSlot>();
	private readonly slotReaper = new IdleSlotReaper<string>();
	private readonly sessionScopeKeys = new Map<string, string>();
	private readonly scopeIdentities = new Map<string, { readonly identity: AgentChildIdentity; readonly cwd?: string; readonly persistentOwnerId?: string }>();
	private codexHome!: string;
	private readonly changed = new vscode.EventEmitter<readonly NativeSession[]>();
	readonly onDidChangeSessions = this.changed.event;
	// Parent chains and request routing must survive unrelated history scans.
	private readonly knownSessions = new Map<string, NativeSession>();
	private readonly supportedModels = new Set<string>();
	private readonly supportedEffortsByModel = new Map<string, string[]>();
	private localModelsCacheLoaded = false;
	private cachedModelList: Array<{ id: string; name: string; description?: string }> = [];
	private readonly threadModels = new Map<string, string>();
	private readonly threadModelOverrides = new Map<string, string>();
	private readonly sessionSettings = new Map<string, SessionRuntimeSettings>();
	private readonly capabilitiesCache = new Map<string, { value: EngineRuntimeCapabilities; expiresAt: number }>();
	private readonly capabilitiesPending = new Map<string, Promise<EngineRuntimeCapabilities>>();
	private readonly lastTurnUsageBySession = new Map<string, EngineTurnTokenUsage>();
	private readonly lastRawThreadUsageBySession = new Map<string, EngineTurnTokenUsage>();
	private defaultModel: string | undefined;

	constructor(private readonly executable: string, readonly remoteTarget?: CloudHostTarget) { }

	private extractModelEfforts(item: { supportedReasoningEfforts?: unknown; supported_reasoning_levels?: unknown }): string[] | undefined {
		const rawLevels = Array.isArray(item.supportedReasoningEfforts)
			? item.supportedReasoningEfforts
			: (Array.isArray(item.supported_reasoning_levels) ? item.supported_reasoning_levels : undefined);
		if (!rawLevels) {
			return undefined;
		}
		const levels: string[] = [];
		for (const entry of rawLevels) {
			const effort = typeof entry === 'string'
				? entry
				: (entry && typeof entry === 'object'
					? (entry as { effort?: unknown; reasoningEffort?: unknown }).effort ?? (entry as { reasoningEffort?: unknown }).reasoningEffort
					: undefined);
			if (typeof effort === 'string' && effort.trim()) {
				levels.push(effort.trim().toLowerCase());
			}
		}
		return sortThinkingLevels(levels);
	}

	private async hydrateLocalModelsCacheOnce(): Promise<void> {
		if (this.remoteTarget || this.localModelsCacheLoaded) {
			return;
		}
		this.localModelsCacheLoaded = true;
		const homeDir = this.codexHome || process.env.CODEX_HOME?.trim() || path.join(os.homedir(), '.codex');
		const raw = await fs.readFile(path.join(homeDir, 'models_cache.json'), 'utf8').catch(() => undefined);
		if (!raw) {
			return;
		}
		const parsed = readCodexModelsCache(raw);
		if (parsed.thinkingLevelsByModel) {
			for (const [modelId, levels] of Object.entries(parsed.thinkingLevelsByModel)) {
				if (!this.supportedEffortsByModel.has(modelId)) {
					this.supportedEffortsByModel.set(modelId, [...levels]);
				}
			}
		}
	}

	private getThinkingLevelsByModelRecord(): Record<string, string[]> | undefined {
		if (this.supportedEffortsByModel.size === 0) {
			return undefined;
		}
		const out: Record<string, string[]> = {};
		for (const [modelId, levels] of this.supportedEffortsByModel.entries()) {
			out[modelId] = [...levels];
		}
		return out;
	}

	private async fetchModelList(client: JsonLineClient, timeoutMs = 4500): Promise<Array<{ id: string; name: string; description?: string }>> {
		type ModelListItem = {
			id?: string;
			model?: string;
			displayName?: string;
			description?: string;
			isDefault?: boolean;
			hidden?: boolean;
			supportedReasoningEfforts?: unknown;
			supported_reasoning_levels?: unknown;
		};
		const models: Array<{ id: string; name: string; description?: string }> = [];
		const seen = new Set<string>();
		let cursor: string | undefined;
		let defaultCandidate: string | undefined;
		for (let page = 0; page < 10; page++) {
			const params: Record<string, unknown> = { includeHidden: false };
			if (cursor) {
				params.cursor = cursor;
			}
			const response = await withTimeout(
				client.request<{ data?: ModelListItem[]; nextCursor?: string | null }>('model/list', params),
				timeoutMs,
			);
			for (const item of response?.data ?? []) {
				if (item.hidden) {
					continue;
				}
				const id = (item.model || item.id || '').trim();
				if (!id || seen.has(id)) {
					continue;
				}
				seen.add(id);
				this.supportedModels.add(id);
				const efforts = this.extractModelEfforts(item);
				if (efforts !== undefined) {
					this.supportedEffortsByModel.set(id, efforts);
				}
				if (item.isDefault) {
					defaultCandidate = id;
				}
				const name = item.displayName?.trim() || id;
				const desc = item.description?.trim();
				models.push(desc ? { id, name, description: desc } : { id, name });
			}
			const next = typeof response?.nextCursor === 'string' && response.nextCursor.trim() ? response.nextCursor.trim() : undefined;
			if (!next || next === cursor) {
				break;
			}
			cursor = next;
		}
		if (defaultCandidate) {
			this.defaultModel = defaultCandidate;
		} else if (!this.defaultModel && models.length > 0) {
			this.defaultModel = models[0].id;
		}
		if (models.length > 0) {
			this.cachedModelList = models.map(m => ({ ...m }));
		}
		return models;
	}

	private touchSlotIdle(scopeKey: string, ttlMs?: number): void {
		const effectiveTtl = ttlMs ?? (this.remoteTarget ? CODEX_IDLE_REMOTE_TTL_MS : CODEX_IDLE_LOCAL_TTL_MS);
		this.slotReaper.touch(
			scopeKey,
			effectiveTtl,
			() => {
				const current = this.clientSlots.get(scopeKey);
				return Boolean(current && current.activeTurns === 0);
			},
			() => {
				this.disposeSlot(scopeKey);
				// A private scope can be resumed by identity. Only shared routes are disposable.
				if (scopeKey === SHARED_PURE_SCOPE_KEY) {
					for (const [id, key] of this.sessionScopeKeys) {
						if (key === scopeKey) { this.sessionScopeKeys.delete(id); }
					}
				}
			},
		);
	}

	private disposeSlot(scopeKey: string): void {
		this.slotReaper.cancel(scopeKey);
		const slot = this.clientSlots.get(scopeKey);
		if (!slot) {
			return;
		}
		this.clientSlots.delete(scopeKey);
		slot.sessionListener?.dispose();
		slot.client?.dispose();
		slot.loaded.clear();
	}

	private async disposeSlotAsync(scopeKey: string): Promise<void> {
		this.slotReaper.cancel(scopeKey);
		const slot = this.clientSlots.get(scopeKey);
		if (!slot) {
			return;
		}
		this.clientSlots.delete(scopeKey);
		slot.sessionListener?.dispose();
		const client = slot.client;
		slot.loaded.clear();
		if (client) {
			await client.disposeAsync().catch(() => undefined);
		}
	}

	private async ensureSlot(scopeKey = SHARED_PURE_SCOPE_KEY, identity?: AgentChildIdentity, cwd?: string, persistentOwnerId?: string): Promise<{ readonly client: JsonLineClient; readonly loaded: Set<string>; readonly handledRequestIds: Set<string | number> }> {
		if (scopeKey !== SHARED_PURE_SCOPE_KEY && identity) {
			this.scopeIdentities.set(scopeKey, { identity, cwd, persistentOwnerId });
		}
		const storedMeta = scopeKey !== SHARED_PURE_SCOPE_KEY ? this.scopeIdentities.get(scopeKey) : undefined;
		const effectiveIdentity = identity ?? storedMeta?.identity;
		const effectiveCwd = cwd ?? storedMeta?.cwd;
		const effectiveOwnerId = persistentOwnerId ?? storedMeta?.persistentOwnerId;

		const existing = this.clientSlots.get(scopeKey);
		if (existing && (!existing.client || !existing.client.isClosed)) {
			const client = await existing.ready;
			if (!client.isClosed) {
				this.touchSlotIdle(scopeKey);
				return { client, loaded: existing.loaded, handledRequestIds: existing.handledRequestIds };
			}
		}
		this.disposeSlot(scopeKey);

		const loaded = new Set<string>();
		const handledRequestIds = new Set<string | number>();
		const slot: CodexClientSlot = {
			loaded,
			handledRequestIds,
			ready: Promise.resolve(undefined as unknown as JsonLineClient),
			activeTurns: 0,
		};
		slot.ready = (async () => {
			const childEnv = this.remoteTarget
				? await prepareRemoteAgentChildEnv(this.remoteTarget, effectiveIdentity ?? { sessionId: 'codex-pure' })
				: await prepareAgentChildEnv(effectiveIdentity ?? { sessionId: 'codex-pure' });
			if (this.clientSlots.get(scopeKey) !== slot) {
				throw new Error('Codex client slot was evicted before spawn.');
			}
			const persistentKey = scopeKey !== SHARED_PURE_SCOPE_KEY
				? `${buildRemotePersistentPrefix('codex', effectiveOwnerId || scopeKey)}-${randomUUID().slice(0, 8)}`
				: undefined;
			const localDaemonSock = !this.remoteTarget && process.platform !== 'win32'
				? process.env.AEXUS_CODEX_DAEMON_SOCK?.trim()
				: undefined;
			const localDaemonTokenFile = !this.remoteTarget && process.platform !== 'win32'
				? process.env.AEXUS_CODEX_DAEMON_TOKEN_FILE?.trim()
				: undefined;
			const localProxyScript = localDaemonSock && localDaemonTokenFile
				? (process.env.AEXUS_CODEX_PROXY_SCRIPT?.trim() || path.resolve(__dirname, '../bin/codex-proxy.cjs'))
				: undefined;
			const useLocalProxy = Boolean(localProxyScript && await fs.access(localProxyScript).then(() => true, () => false));
			const client = useLocalProxy && localProxyScript && localDaemonSock && localDaemonTokenFile
				? new JsonLineClient(
					process.execPath,
					[localProxyScript, 'app-server'],
					effectiveCwd,
					{
						...childEnv,
						ELECTRON_RUN_AS_NODE: '1',
						AEXUS_ENGINE_RUN_AS_NODE: '1',
						AEXUS_CODEX_REAL_BIN: this.executable,
						AEXUS_CODEX_DAEMON_SOCK: localDaemonSock,
						AEXUS_CODEX_DAEMON_TOKEN_FILE: localDaemonTokenFile,
					},
				)
				: new JsonLineClient(
					this.executable,
					['app-server'],
					effectiveCwd,
					childEnv,
					this.remoteTarget,
					this.remoteTarget && this.remoteTarget.os !== 'windows' && persistentKey
						? { persistentSessionId: persistentKey }
						: undefined,
				);
			if (this.clientSlots.get(scopeKey) !== slot) {
				client.dispose();
				throw new Error('Codex client slot was evicted during spawn.');
			}
			slot.client = client;
			slot.sessionListener = client.onPacket(packet => {
				if (packet.method === 'thread/started') {
					const thread = (packet.params as { thread: Thread }).thread;
					loaded.add(thread.id);
					if (thread.parentThreadId) { this.changed.fire([this.session(thread)]); }
				}
			});
			const info = await client.request<{ codexHome: string }>('initialize', {
				clientInfo: { name: 'aexus-code', title: 'Aexus Code', version: '0.1.0' },
				capabilities: { experimentalApi: true },
			}, { timeoutMs: 25_000 });
			if (this.clientSlots.get(scopeKey) !== slot) {
				client.dispose();
				throw new Error('Codex client slot was evicted during initialization.');
			}
			this.codexHome = info.codexHome;
			client.write({ jsonrpc: '2.0', method: 'initialized' });
			if (this.supportedModels.size === 0) {
				try {
					await this.fetchModelList(client, 4000);
				} catch { /* Keep CLI default model when model/list is unavailable. */ }
			}
			return client;
		})();
		this.clientSlots.set(scopeKey, slot);
		void slot.ready.catch(() => {
			if (this.clientSlots.get(scopeKey) === slot) {
				this.disposeSlot(scopeKey);
			}
		});
		const client = await slot.ready;
		this.touchSlotIdle(scopeKey);
		return { client, loaded, handledRequestIds };
	}

	consumeLastTurnUsage(sessionId: string): EngineTurnTokenUsage | undefined {
		const usage = this.lastTurnUsageBySession.get(sessionId);
		this.lastTurnUsageBySession.delete(sessionId);
		return usage;
	}

	private recordThreadModel(threadId: string, model?: string): void {
		if (model) {
			setBoundedMapEntry(this.threadModels, threadId, model, 256);
		}
		if (this.defaultModel && this.supportedModels.size > 0 && model && !this.supportedModels.has(model)) {
			this.threadModelOverrides.set(threadId, this.defaultModel);
		}
	}

	private requestedModel(options?: EngineSendOptions): string | undefined {
		const model = options?.model?.trim();
		if (!model || model === 'default') {
			return undefined;
		}
		return model;
	}

	private approvalPolicy(options?: EngineSendOptions, explicitPermissionMode?: string): ApprovalPolicy {
		switch ((explicitPermissionMode ?? options?.permissionMode)?.trim()) {
			case 'untrusted':
				return 'untrusted';
			case 'on-request':
				return 'on-request';
			case 'never':
			case 'bypassPermissions':
			case 'danger-full-access':
			case 'auto':
				return 'never';
			default:
				// Full Access (never ask) by default for local & cloud sessions unless Safe Mode is explicitly selected.
				return isAutonomousModeEnabled() ? 'never' : 'on-request';
		}
	}

	private async retireStaleSessionSlot(sessionId: string, nextScopeKey: string): Promise<void> {
		const prevScopeKey = this.sessionScopeKeys.get(sessionId);
		if (!prevScopeKey || prevScopeKey === nextScopeKey) {
			return;
		}
		const prevSlot = this.clientSlots.get(prevScopeKey);
		if (prevSlot) {
			if (prevSlot.client && !prevSlot.client.isClosed) {
				await prevSlot.client.request('thread/unsubscribe', { threadId: sessionId }, { timeoutMs: 2500 }).catch(() => { });
			}
			prevSlot.loaded.delete(sessionId);
			if (prevScopeKey !== SHARED_PURE_SCOPE_KEY) {
				this.disposeSlot(prevScopeKey);
			}
		}
	}

	private resolveLiveScopeKey(sessionId: string): string {
		const existingKey = this.sessionScopeKeys.get(sessionId);
		if (existingKey) {
			const slot = this.clientSlots.get(existingKey);
			if ((slot && (!slot.client || !slot.client.isClosed)) || this.scopeIdentities.has(existingKey)) {
				return existingKey;
			}
		}
		return SHARED_PURE_SCOPE_KEY;
	}

	private sandboxMode(options?: EngineSendOptions, explicitSandboxMode?: string): SandboxMode {
		return resolveCodexSandboxMode(options, explicitSandboxMode, isAutonomousModeEnabled());
	}

	private async hasConfiguredReasoningSummary(): Promise<boolean> {
		if (this.remoteTarget) {
			return false;
		}
		try {
			const configFile = path.join(this.codexHome || path.join(os.homedir(), '.codex'), 'config.toml');
			const toml = await fs.readFile(configFile, 'utf8');
			return /^\s*model_reasoning_summary\s*=/m.test(toml);
		} catch {
			return false;
		}
	}

	private async shouldRequestReasoningSummary(options?: EngineSendOptions, model?: string): Promise<boolean> {
		if (options?.thinking === 'off' || await this.hasConfiguredReasoningSummary()) {
			return false;
		}
		if (model) {
			const levels = this.supportedEffortsByModel.get(model);
			if (levels && levels.length === 0) {
				return false;
			}
		}
		return true;
	}

	private async threadStartParams(cwd: string, options?: EngineSendOptions): Promise<Record<string, unknown>> {
		const params: Record<string, unknown> = {
			cwd,
			ephemeral: false,
			approvalPolicy: this.approvalPolicy(options),
		};
		const model = this.requestedModel(options);
		if (model) {
			params.model = model;
		}
		const sandbox = this.sandboxMode(options);
		if (sandbox) {
			params.sandbox = sandbox;
		}
		params.config = {
			shell_environment_policy: {
				inherit: 'all',
				ignore_default_excludes: true,
			},
			...(await this.shouldRequestReasoningSummary(options, model) ? { model_reasoning_summary: 'auto' } : {}),
			...(options?.webSearch === 'disabled' ? { tools: { web_search: false } } : {}),
		};
		return params;
	}

	private describeItem(item: ThreadItem): string {
		switch (item.type) {
			case 'commandExecution':
				return item.command ? vscode.l10n.t('Running command: {0}', shorten(item.command)) : vscode.l10n.t('Running a command…');
			case 'fileChange':
				return vscode.l10n.t('Applying file changes…');
			case 'mcpToolCall': {
				const name = [item.server, item.tool].filter(Boolean).join(':') || vscode.l10n.t('MCP tool');
				return vscode.l10n.t('Calling MCP tool: {0}', name);
			}
			case 'webSearch':
				return item.query ? vscode.l10n.t('Searching the web: {0}', shorten(item.query)) : vscode.l10n.t('Searching the web…');
			default:
				return vscode.l10n.t('Codex is working…');
		}
	}

	private async ensureReady(scopeKey = SHARED_PURE_SCOPE_KEY, identity?: AgentChildIdentity, cwd?: string): Promise<JsonLineClient> {
		const { client } = await this.ensureSlot(scopeKey, identity, cwd);
		return client;
	}

	private session(thread: Thread): NativeSession {
		const previewLine = typeof thread.preview === 'string' ? userEntry('', thread.preview, []).text.trim().split('\n')[0].slice(0, 100) : '';
		const nowSec = Math.floor(Date.now() / 1000);
		const session = {
			id: thread.id,
			parentId: thread.parentThreadId,
			readOnly: !!thread.parentThreadId,
			cwd: thread.cwd,
			label: thread.name || thread.agentNickname || previewLine || vscode.l10n.t('New Codex Session'),
			created: (typeof thread.createdAt === 'number' ? thread.createdAt : nowSec) * 1000,
			updated: (typeof thread.updatedAt === 'number' ? thread.updatedAt : nowSec) * 1000,
			file: thread.path,
		};
		this.knownSessions.set(session.id, session);
		return session;
	}

	private belongsTo(id: string, parent: string): boolean {
		let session = this.knownSessions.get(id);
		const visited = new Set<string>();
		while (session?.parentId && session.id !== parent) {
			if (visited.has(session.id)) { return false; }
			visited.add(session.id);
			session = this.knownSessions.get(session.parentId);
		}
		return session?.id === parent;
	}

	private rolloutReader(session: NativeSession) {
		const entries = new Map<string, HistoryEntry>();
		let embedded: string[] = [];
		let pendingThinking: string[] = [];
		const add = (line: string) => {
			// Skip thinking and tool output before parsing potentially large records.
			if (!line.includes('"event_msg"') && !line.includes('"session_meta"') && !line.includes('"turn_context"') && !(line.includes('"response_item"') && (session.parentId || line.includes('"role":"user"')))) { return; }
			let event: RolloutEntry;
			try { event = JSON.parse(line) as RolloutEntry; } catch { return; }
			const p = event.payload;
			if (!p) { return; }
			if (event.type === 'turn_context' && p.model) {
				session.lastModel = p.model;
				session.lastThinking = p.effort;
				return;
			}
			if (event.type === 'session_meta' && p.id === session.id) { session.readOnly = !!session.parentId && p.multi_agent_version === 'v2'; }
			if (event.type === 'response_item' && p.type === 'message' && p.role === 'user') {
				embedded = (p.content ?? []).flatMap(part => part.type === 'input_image' && part.image_url?.startsWith('data:image/') ? [part.image_url] : []);
				return;
			}
			if (session.parentId && event.type === 'response_item' && p.type === 'agent_message') {
				const text = (p.content ?? []).filter(part => part.type === 'input_text' || part.type === 'text').map(part => part.text ?? '').join('\n').split('\nPayload:\n').at(-1)?.trim();
				const id = p.id ?? `agent-message-${entries.size}`;
				entries.set(id, { id, role: 'user', text: text || vscode.l10n.t('Agent message'), isSystemInitiated: true });
				return;
			}
			if (event.type !== 'event_msg') { return; }
			const item = p.type === 'item_completed' ? p.item : undefined;
			const id = item?.id ?? `legacy-${entries.size}`;
			const request = rolloutRequest(p, id, embedded);
			if (request) {
				if (request.text || request.images || request.files) { entries.set(id, request); }
				embedded = [];
				pendingThinking = [];
			} else if (item?.type === 'Reasoning' || item?.type === 'reasoning' || p.type === 'agent_reasoning') {
				const reasoningText = item ? extractCodexReasoningText(item) : (typeof p.text === 'string' ? p.text.trim() : '');
				if (reasoningText) { pendingThinking.push(reasoningText); }
			} else if (item?.type === 'AgentMessage' || p.type === 'agent_message') {
				const text = item ? (item.content ?? []).filter(part => typeof part !== 'string' && part.type.toLowerCase() === 'text').map(part => (typeof part === 'string' ? part : part.text) ?? '').join('\n') : p.message;
				if (text || pendingThinking.length) {
					entries.set(id, { id, role: 'assistant', text: text ?? '', ...(pendingThinking.length ? { thinking: pendingThinking } : {}) });
					pendingThinking = [];
				}
			} else if (p.type === 'task_started') {
				embedded = [];
				pendingThinking = [];
			}
		};
		return { add, finish: () => visibleHistory([...entries.values()]) };
	}

	private parseRolloutHistory(lines: Iterable<string>, session: NativeSession, token?: vscode.CancellationToken): HistoryEntry[] {
		const reader = this.rolloutReader(session);
		for (const line of lines) {
			if (token?.isCancellationRequested) { break; }
			reader.add(line);
		}
		return reader.finish();
	}

	private historyFromTurns(turns: readonly Turn[] | undefined): HistoryEntry[] {
		const out: HistoryEntry[] = [];
		for (const turn of turns ?? []) {
			let pendingThinking: string[] = [];
			for (const item of turn.items ?? []) {
				if (item.type === 'userMessage' || item.type === 'UserMessage') {
					pendingThinking = [];
					const entry = messageFromParts(`${turn.id}-u-${out.length}`, (item.content ?? []).filter((p): p is CodexContent => typeof p !== 'string'), item.text);
					if (entry.text || entry.images || entry.files) { out.push(entry); }
				} else if (item.type === 'reasoning' || item.type === 'Reasoning') {
					const reasoning = extractCodexReasoningText(item);
					if (reasoning) { pendingThinking.push(reasoning); }
				} else if (item.type === 'agentMessage' || item.type === 'AgentMessage') {
					const raw = item.text ?? (item.content ?? []).map(p => (typeof p === 'string' ? p : p.text) ?? '').join('\n');
					const text = raw.includes('::browser-complete{') ? raw : raw.trim();
					if (text || pendingThinking.length) {
						out.push({ id: `${turn.id}-a-${out.length}`, role: 'assistant', text, ...(pendingThinking.length ? { thinking: pendingThinking } : {}) });
						pendingThinking = [];
					}
				}
			}
			if (pendingThinking.length) {
				out.push({ id: `${turn.id}-a-${out.length}`, role: 'assistant', text: '', thinking: pendingThinking });
			}
		}
		return visibleHistory(out);
	}

	private async listRemote(token: vscode.CancellationToken, projectCwd?: string, nativeId?: string): Promise<NativeSession[]> {
		if (!this.remoteTarget || token.isCancellationRequested) {
			return [];
		}
		const targetCwds: string[] = [];
		if (!nativeId && projectCwd?.trim()) {
			targetCwds.push(normalizeRemoteCwdForCompare(projectCwd, this.remoteTarget.os));
			const realCwd = await resolveRemoteRealpath(this.remoteTarget, projectCwd, token).catch(() => undefined);
			if (realCwd) {
				const realNorm = normalizeRemoteCwdForCompare(realCwd, this.remoteTarget.os);
				if (!targetCwds.includes(realNorm)) {
					targetCwds.push(realNorm);
				}
			}
		}

		const byId = new Map<string, NativeSession>();
		const homeRoot = this.codexHome || (this.remoteTarget.remoteHome ? joinRemotePath(this.remoteTarget.os, this.remoteTarget.remoteHome, '.codex') : undefined);

		// Fast read-only remote scan first on POSIX (handles .jsonl AND .jsonl.zst + session_index.jsonl + state_5.sqlite without booting app-server!)
		if (this.remoteTarget.os !== 'windows') {
			const pyCodex = [
				`import json, os, sqlite3, subprocess, sys, urllib.parse`,
				`root = sys.argv[1] or os.environ.get("CODEX_HOME") or os.path.expanduser("~/.codex")`,
				`target_cwds = set(json.loads(sys.argv[2]))`,
				`sdir = os.path.join(root, "sessions")`,
				`if not os.path.isdir(sdir): sys.exit(0)`,
				`idx = {}`,
				`idx_path = os.path.join(root, "session_index.jsonl")`,
				`if os.path.isfile(idx_path):`,
				`    try:`,
				`        with open(idx_path, "r", encoding="utf-8", errors="replace") as f:`,
				`            for line in f:`,
				`                try: d = json.loads(line)`,
				`                except Exception: continue`,
				`                if isinstance(d, dict) and d.get("id"): idx[str(d["id"])] = d`,
				`    except OSError: pass`,
				`def clean_first_msg(raw):`,
				`    s = (raw or "").strip()`,
				`    if not s or (s.startswith("<") and ">" in s[:40]): return ""`,
				`    return s.splitlines()[0].strip()[:100]`,
				`db_titles = {}`,
				`db_path = os.path.join(root, "state_5.sqlite")`,
				`if os.path.isfile(db_path):`,
				`    try:`,
				`        uri = "file:" + urllib.parse.quote(db_path.replace("\\\\", "/")) + "?mode=ro"`,
				`        con = sqlite3.connect(uri, uri=True, timeout=2.5)`,
				`        try:`,
				`            cur = con.cursor()`,
				`            cols = {r[1] for r in cur.execute("PRAGMA table_info(threads)").fetchall()}`,
				`            if "id" in cols:`,
				`                sel = [`,
				`                    "id",`,
				`                    "name" if "name" in cols else "''",`,
				`                    "title" if "title" in cols else "''",`,
				`                    "agent_nickname" if "agent_nickname" in cols else "''",`,
				`                    "first_user_message" if "first_user_message" in cols else "''",`,
				`                    "updated_at_ms" if "updated_at_ms" in cols else "0",`,
				`                    "updated_at" if "updated_at" in cols else "0",`,
				`                ]`,
				`                where_sql = " WHERE COALESCE(archived, 0) <> 1" if "archived" in cols else ""`,
				`                for tid, rname, rtitle, rnick, rfirst, rums, ru in cur.execute("SELECT " + ", ".join(sel) + " FROM threads" + where_sql).fetchall():`,
				`                    sid_s = str(tid or "").strip()`,
				`                    if not sid_s: continue`,
				`                    n_s = str(rname or "").strip()`,
				`                    t_s = str(rtitle or "").strip()`,
				`                    nk_s = str(rnick or "").strip()`,
				`                    f_s = clean_first_msg(str(rfirst or ""))`,
				`                    best = (n_s if n_s and n_s != sid_s else "") or t_s or nk_s or f_s`,
				`                    u_ms = int(rums) if rums and int(rums) > 0 else (int(float(ru) * 1000) if ru and float(ru) > 0 and float(ru) < 1e12 else (int(float(ru)) if ru else 0))`,
				`                    if best or u_ms:`,
				`                        db_titles[sid_s] = {"title": best, "custom": bool(n_s and n_s != sid_s), "updatedMs": u_ms}`,
				`        finally:`,
				`            con.close()`,
				`    except Exception: pass`,
				`native_id = ${JSON.stringify(nativeId ?? '')}`,
				`files = []`,
				`for dirpath, _, filenames in os.walk(sdir):`,
				`    for fn in filenames:`,
				`        if fn.startswith("rollout-") and (fn.endswith(".jsonl") or fn.endswith(".jsonl.zst")):`,
				`            if native_id and not fn.endswith((native_id + ".jsonl", native_id + ".jsonl.zst")): continue`,
				`            fp = os.path.join(dirpath, fn)`,
				`            try: files.append((os.path.getmtime(fp), fp))`,
				`            except OSError: pass`,
				`files.sort(key=lambda x: x[0], reverse=True)`,
				`def norm_cwd(p):`,
				`    p = os.path.normpath((p or "").strip())`,
				`    return p[:-1] if len(p) > 1 and p.endswith("/") else p`,
				`def read_head_lines(fp, limit=80):`,
				`    lines = []`,
				`    if fp.endswith(".zst"):`,
				`        proc = None`,
				`        try:`,
				`            proc = subprocess.Popen(["zstd", "-dc", fp], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)`,
				`            for raw in proc.stdout:`,
				`                lines.append(raw.decode("utf-8", errors="replace"))`,
				`                if len(lines) >= limit: break`,
				`        except Exception: pass`,
				`        finally:`,
				`            if proc:`,
				`                try: proc.stdout.close()`,
				`                except Exception: pass`,
				`                try: proc.terminate()`,
				`                except Exception: pass`,
				`                try: proc.wait(timeout=1)`,
				`                except Exception: pass`,
				`    else:`,
				`        try:`,
				`            with open(fp, "r", encoding="utf-8", errors="replace") as f:`,
				`                for raw in f:`,
				`                    lines.append(raw)`,
				`                    if len(lines) >= limit: break`,
				`        except OSError: pass`,
				`    return lines`,
				`for mtime, fp in files[:200]:`,
				`    meta = None; label = ""`,
				`    for line in read_head_lines(fp, 80):`,
				`        try: ev = json.loads(line)`,
				`        except Exception: continue`,
				`        if not isinstance(ev, dict): continue`,
				`        pl = ev.get("payload")`,
				`        if not isinstance(pl, dict): continue`,
				`        if meta is None and ev.get("type") == "session_meta":`,
				`            sid = pl.get("id") or pl.get("session_id")`,
				`            cwd = pl.get("cwd")`,
				`            if sid and cwd:`,
				`                if target_cwds and norm_cwd(str(cwd)) not in target_cwds:`,
				`                    meta = False`,
				`                    break`,
				`                src = pl.get("source") if isinstance(pl.get("source"), dict) else {}`,
				`                sub = src.get("subagent") if isinstance(src.get("subagent"), dict) else {}`,
				`                ts = sub.get("thread_spawn") if isinstance(sub.get("thread_spawn"), dict) else {}`,
				`                parent_id = pl.get("parent_thread_id") or ts.get("parent_thread_id")`,
				`                nick = pl.get("agent_nickname") or ts.get("agent_nickname") or ""`,
				`                named = idx.get(str(sid)) or {}`,
				`                db_info = db_titles.get(str(sid)) or {}`,
				`                resolved_title = (named.get("thread_name") or "").strip() or (db_info.get("title") or "").strip()`,
				`                meta = {"id": str(sid), "cwd": str(cwd), "parentId": parent_id, "readOnly": bool(pl.get("multi_agent_version") == "v2" and parent_id), "nick": nick, "threadName": resolved_title, "customLabel": bool((named.get("thread_name") or "").strip() or db_info.get("custom")), "updatedAt": named.get("updated_at") or "", "dbUpdatedMs": db_info.get("updatedMs") or 0, "ts": pl.get("timestamp") or "", "mtime": int(mtime * 1000), "file": fp}`,
				`                if meta["threadName"] or nick: break`,
				`        elif meta and ev.get("type") == "event_msg":`,
				`            pt = pl.get("type")`,
				`            if pt == "item_completed":`,
				`                item = pl.get("item") if isinstance(pl.get("item"), dict) else {}`,
				`                if item.get("type") == "UserMessage":`,
				`                    parts = [c.get("text", "") for c in (item.get("content") or []) if isinstance(c, dict) and str(c.get("type", "")).lower() == "text"]`,
				`                    t = "\\n".join(parts).strip()`,
				`                    if t: label = t.splitlines()[0][:100]; break`,
				`            elif pt == "user_message" and isinstance(pl.get("message"), str) and pl["message"].strip():`,
				`                label = pl["message"].strip().splitlines()[0][:100]; break`,
				`        elif meta and not label and ev.get("type") == "response_item" and pl.get("role") == "user":`,
				`            for c in (pl.get("content") or []):`,
				`                if isinstance(c, dict) and c.get("type") in ("input_text", "text"):`,
				`                    t = str(c.get("text") or "").strip()`,
				`                    if t and not t.startswith("#") and not t.startswith("<"):`,
				`                        label = t.splitlines()[0][:100]; break`,
				`    if isinstance(meta, dict):`,
				`        meta["userLabel"] = label`,
				`        print("__AEX_CDX_J__\\t" + json.dumps(meta, ensure_ascii=False))`,
			].join('\n');
			const pyRes = await execRemoteShell(
				this.remoteTarget,
				`if command -v python3 >/dev/null 2>&1; then python3 -c ${posixQuote(pyCodex)} ${posixQuote(homeRoot ?? '')} ${posixQuote(JSON.stringify(targetCwds))}; else exit 127; fi`,
				'',
				{ timeoutMs: 20_000, token },
			).catch(() => undefined);
			if (pyRes && pyRes.code === 0) {
				for (const line of pyRes.stdout.toString('utf8').split(/\r?\n/)) {
					if (!line.startsWith('__AEX_CDX_J__\t')) { continue; }
					try {
						const row = JSON.parse(line.slice('__AEX_CDX_J__\t'.length)) as {
							id: string; cwd: string; parentId?: string; readOnly?: boolean; nick?: string; threadName?: string; customLabel?: boolean; userLabel?: string; updatedAt?: string; dbUpdatedMs?: number; ts?: string; mtime?: number; file?: string;
						};
						if (!row.id || !row.cwd) { continue; }
						const created = row.ts && Number.isFinite(Date.parse(row.ts)) ? Date.parse(row.ts) : (row.mtime || Date.now());
						const parsedUpdatedAt = row.updatedAt && Number.isFinite(Date.parse(row.updatedAt)) ? Date.parse(row.updatedAt) : 0;
						const updated = Math.max(parsedUpdatedAt, row.dbUpdatedMs || 0, row.mtime || 0) || created;
						const session: NativeSession = {
							id: row.id,
							parentId: row.parentId || undefined,
							readOnly: Boolean(row.readOnly),
							cwd: row.cwd,
							file: row.file,
							label: row.threadName?.trim() || row.nick?.trim() || row.userLabel?.trim() || vscode.l10n.t('Codex Session {0}', row.id.slice(0, 8)),
							...(row.customLabel ? { customLabel: true } : {}),
							created,
							updated,
							provisional: false,
						};
						this.knownSessions.set(session.id, session);
						byId.set(session.id, session);
					} catch { /* ignore */ }
				}
				// Merge any live threads from already-running app-server slots without spinning up a cold daemon
				if (!nativeId && this.clientSlots.size > 0) {
					try {
						const client = await withTimeout(this.ensureReady(), 4000);
						const resp = await withTimeout(client.request<{ data?: Thread[]; threads?: Thread[] }>('thread/list', { limit: 100 }), 4000);
						for (const thread of resp?.data ?? resp?.threads ?? []) {
							if (!thread?.id) { continue; }
							if (targetCwds.length > 0 && !targetCwds.includes(normalizeRemoteCwdForCompare(thread.cwd || '', this.remoteTarget.os))) { continue; }
							byId.set(thread.id, this.session(thread));
						}
					} catch { /* keep disk scan results */ }
				}
				return [...byId.values()].sort((a, b) => b.updated - a.updated);
			}
		}

		try {
			const client = await withTimeout(this.ensureReady(), 8000);
			if (nativeId) {
				const { thread } = await client.request<{ thread: Thread }>('thread/read', { threadId: nativeId, includeTurns: false }, { token, timeoutMs: 5000 });
				return [this.session(thread)];
			}
			const rpcSessions: NativeSession[] = [];
			const seen = new Set<string>();
			let cursor: string | undefined;
			for (let page = 0; page < 10 && !token.isCancellationRequested; page++) {
				const resp = await withTimeout(
					client.request<{ data?: Thread[]; threads?: Thread[]; nextCursor?: string | null }>('thread/list', cursor ? { cursor, limit: 100 } : { limit: 100 }),
					5000,
				);
				const batch = resp?.data ?? resp?.threads ?? [];
				for (const thread of batch) {
					if (!thread?.id || seen.has(thread.id)) { continue; }
					seen.add(thread.id);
					const s = this.session(thread);
					if (targetCwds.length === 0 || targetCwds.includes(normalizeRemoteCwdForCompare(s.cwd, this.remoteTarget.os))) {
						rpcSessions.push(s);
					}
				}
				const next = typeof resp?.nextCursor === 'string' && resp.nextCursor.trim() ? resp.nextCursor.trim() : undefined;
				if (!next || next === cursor) { break; }
				cursor = next;
			}
			if (rpcSessions.length > 0) {
				return rpcSessions;
			}
		} catch { /* Fall back to scanning remote codexHome sessions over SSH. */ }

		const pattern = 'rollout-*' + (nativeId ?? '') + '.jsonl';
		const posixScript = [
			`root=${homeRoot ? posixQuote(homeRoot) : '"${CODEX_HOME:-$HOME/.codex}"'}`,
			`[ -d "$root/sessions" ] || exit 0`,
			`find "$root/sessions" -type f -name ${posixQuote(pattern)} 2>/dev/null | head -n 120 | while IFS= read -r f; do`,
			`  m=$(stat -c "%Y" "$f" 2>/dev/null || stat -f "%m" "$f" 2>/dev/null || echo 0)`,
			`  printf '__AEX_CDX__\\t%s\\t%s\\n' "$m" "$f"`,
			`  head -n 30 -- "$f" 2>/dev/null || true`,
			`done`,
		].join('\n');
		const winScript = [
			`$root = ${homeRoot ? psSingleQuote(homeRoot) : 'if ($env:CODEX_HOME) { $env:CODEX_HOME } else { Join-Path $env:USERPROFILE ".codex" }'}`,
			`$sdir = Join-Path $root 'sessions'`,
			`if (Test-Path -LiteralPath $sdir) {`,
			`  Get-ChildItem -LiteralPath $sdir -Recurse -Filter ${psSingleQuote(pattern)} -File -ErrorAction SilentlyContinue | Sort-Object LastWriteTimeUtc -Descending | Select-Object -First 120 | ForEach-Object {`,
			`    $ms = [int64]([DateTimeOffset]$_.LastWriteTimeUtc).ToUnixTimeMilliseconds()`,
			`    Write-Output ("__AEX_CDX__" + [char]9 + $ms + [char]9 + $_.FullName)`,
			`    Get-Content -LiteralPath $_.FullName -TotalCount 30 -Encoding UTF8 -ErrorAction SilentlyContinue`,
			`  }`,
			`}`,
		].join('\n');
		const res = await execRemoteShell(this.remoteTarget, posixScript, winScript, { timeoutMs: 20_000, token }).catch(() => undefined);
		if (!res || res.code !== 0) {
			return [];
		}
		const sessions: NativeSession[] = [];
		let curFile: string | undefined;
		let curMtime = Date.now();
		let current: NativeSession | undefined;
		const flush = () => {
			if (current) {
				this.knownSessions.set(current.id, current);
				sessions.push(current);
			}
		};
		for (const rawLine of res.stdout.toString('utf8').split(/\r?\n/)) {
			if (rawLine.startsWith('__AEX_CDX__\t')) {
				flush();
				const parts = rawLine.split('\t');
				const rawTs = Number(parts[1]) || 0;
				curMtime = rawTs > 1e11 ? rawTs : (rawTs > 0 ? rawTs * 1000 : Date.now());
				curFile = parts.slice(2).join('\t').trim() || undefined;
				current = undefined;
				continue;
			}
			if (!curFile) { continue; }
			let event: RolloutEntry;
			try { event = JSON.parse(rawLine) as RolloutEntry; } catch { continue; }
			const metaId = event.payload?.id || event.payload?.session_id;
			if (!current && event.type === 'session_meta' && metaId && event.payload?.cwd) {
				const meta = event.payload;
				current = {
					id: metaId,
					parentId: meta.parent_thread_id ?? meta.source?.subagent?.thread_spawn?.parent_thread_id,
					readOnly: meta.multi_agent_version === 'v2' && !!meta.parent_thread_id,
					cwd: meta.cwd!,
					file: curFile,
					label: meta.agent_nickname || meta.source?.subagent?.thread_spawn?.agent_nickname || vscode.l10n.t('Codex Session {0}', metaId.slice(0, 8)),
					created: meta.timestamp ? Date.parse(meta.timestamp) : curMtime,
					updated: curMtime,
					provisional: false,
				};
			} else if (current && event.type === 'event_msg' && event.payload) {
				const label = rolloutRequest(event.payload, '')?.text.trim().split('\n')[0].slice(0, 100);
				if (label) { current.label = label; }
			}
		}
		flush();
		return sessions;
	}

	private readLocalSqliteTitles(codexHome: string, ids: readonly string[]): Map<string, SqliteTitle> {
		const out = new Map<string, SqliteTitle>();
		if (!ids.length) { return out; }
		let db: import('node:sqlite').DatabaseSync | undefined;
		try {
			const sqlite = process.getBuiltinModule?.('node:sqlite');
			if (!sqlite) { return out; }
			db = new sqlite.DatabaseSync(path.join(codexHome, 'state_5.sqlite'), { readOnly: true });
			db.exec('PRAGMA busy_timeout = 2500;');
			const columns = new Set(
				(db.prepare('PRAGMA table_info(threads)').all() as Array<{ name?: unknown }>)
					.map(col => typeof col.name === 'string' ? col.name : '')
					.filter(Boolean),
			);
			if (!columns.has('id')) { return out; }
			const selectCols = [
				'id',
				columns.has('name') ? 'name' : `'' AS name`,
				columns.has('title') ? 'title' : `'' AS title`,
				columns.has('agent_nickname') ? 'agent_nickname' : `'' AS agent_nickname`,
				columns.has('first_user_message') ? 'first_user_message' : `'' AS first_user_message`,
				columns.has('updated_at_ms') ? 'updated_at_ms' : '0 AS updated_at_ms',
				columns.has('updated_at') ? 'updated_at' : '0 AS updated_at',
			];
			const archivedFilter = columns.has('archived') ? ' AND COALESCE(archived, 0) <> 1' : '';
			const chunkSize = 128;
			for (let start = 0; start < ids.length; start += chunkSize) {
				const chunk = ids.slice(start, start + chunkSize);
				const placeholders = chunk.map(() => '?').join(', ');
				const rows = db.prepare(`SELECT ${selectCols.join(', ')} FROM threads WHERE id IN (${placeholders})${archivedFilter}`).all(...chunk);
				for (const row of rows) {
					const id = typeof row.id === 'string' ? row.id.trim() : '';
					if (!id) { continue; }
					const rawName = typeof row.name === 'string' ? row.name.trim() : '';
					const validName = rawName && rawName !== id ? rawName : '';
					const rawTitle = typeof row.title === 'string' ? row.title.trim() : '';
					const rawNick = typeof row.agent_nickname === 'string' ? row.agent_nickname.trim() : '';
					const rawFirst = typeof row.first_user_message === 'string' ? row.first_user_message.trim() : '';
					const firstLine = rawFirst && !(rawFirst.startsWith('<') && rawFirst.slice(0, 40).includes('>'))
						? rawFirst.split(/\r?\n/)[0].trim().slice(0, 100)
						: '';
					const resolved = validName || rawTitle || rawNick || firstLine || undefined;
					const rawMs = Number(row.updated_at_ms);
					const rawSec = Number(row.updated_at);
					const updatedMs = Number.isFinite(rawMs) && rawMs > 0
						? rawMs
						: (Number.isFinite(rawSec) && rawSec > 0 ? (rawSec < 1e12 ? rawSec * 1000 : rawSec) : undefined);
					if (resolved || updatedMs) {
						out.set(id, { title: resolved, custom: Boolean(validName), updatedMs });
					}
				}
			}
		} catch {
			// state_5.sqlite may not exist in older Codex installs or minimal test homes.
		} finally {
			db?.close();
		}
		return out;
	}

	async list(token: vscode.CancellationToken, projectCwd?: string, nativeId?: string): Promise<NativeSession[]> {
		if (this.remoteTarget) {
			return this.listRemote(token, projectCwd, nativeId);
		}
		// Resolve CODEX_HOME directly without cold-booting `codex app-server` during fast local scans
		const codexHome = this.codexHome || process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
		const index = new Map<string, SessionIndexEntry>();
		try {
			for (const line of (await fs.readFile(path.join(codexHome, 'session_index.jsonl'), 'utf8')).split('\n')) {
				try { const entry = JSON.parse(line) as SessionIndexEntry; index.set(entry.id, entry); } catch { /* The last append may still be incomplete. */ }
			}
		} catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') { throw error; } }
		const files: string[] = [];
		for (const folder of nativeId ? ['sessions', 'archived_sessions'] : ['sessions']) {
			try {
				for (const entry of await fs.readdir(path.join(codexHome, folder), { recursive: true, withFileTypes: true })) {
					if (entry.isFile() && entry.name.startsWith('rollout-') && entry.name.endsWith((nativeId ?? '') + '.jsonl')) {
						files.push(path.join(entry.parentPath, entry.name));
					}
				}
			} catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') { throw error; } }
		}
		// Bound stat + read to the 120 most recently modified rollouts
		const STAT_CONCURRENCY = 24;
		const statEntries: Array<{ readonly file: string; readonly mtimeMs: number }> = [];
		let statCursor = 0;
		await Promise.all(Array.from({ length: Math.min(STAT_CONCURRENCY, files.length) }, async () => {
			while (statCursor < files.length && !token.isCancellationRequested) {
				const f = files[statCursor++];
				try {
					const st = await fs.stat(f);
					statEntries.push({ file: f, mtimeMs: st.mtimeMs });
				} catch { /* ignore vanished file */ }
			}
		}));
		statEntries.sort((a, b) => b.mtimeMs - a.mtimeMs);
		const topFiles = (nativeId ? statEntries : statEntries.slice(0, 120)).map(e => e.file);
		if (token.isCancellationRequested) { return []; }
		const ids = new Set<string>();
		for (const file of topFiles) {
			const id = /-([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.jsonl$/i.exec(file)?.[1];
			if (id) { ids.add(id); }
		}
		const sqliteTitles = this.readLocalSqliteTitles(codexHome, [...ids]);
		// session_meta is authoritative for legacy or renamed rollout files.
		const lookupTitle = (id: string) => ids.has(id) ? sqliteTitles.get(id) : this.readLocalSqliteTitles(codexHome, [id]).get(id);
		const sessions: NativeSession[] = [];
		for (let offset = 0; offset < topFiles.length && !token.isCancellationRequested; offset += 16) {
			const batch = await Promise.all(topFiles.slice(offset, offset + 16).map(file => this.readSession(file, index, lookupTitle, token, nativeId ? projectCwd || os.homedir() : undefined)));
			sessions.push(...batch.filter((session): session is NativeSession => !!session));
		}
		return sessions;
	}

	private async readSession(
		file: string,
		index: ReadonlyMap<string, SessionIndexEntry>,
		lookupTitle: (id: string) => SqliteTitle | undefined,
		token: vscode.CancellationToken,
		fallbackCwd?: string,
	): Promise<NativeSession | undefined> {
		const input = createReadStream(file);
		const lines = readline.createInterface({ input, crlfDelay: Infinity });
		let session: NativeSession | undefined;
		try {
			for await (const line of lines) {
				if (token.isCancellationRequested) { break; }
				// Fast pre-parse skip over tool_call, reasoning, and token_count rollout lines.
				if (!line.includes('"event_msg"') && !line.includes('"session_meta"') && !line.includes('"response_item"')) {
					continue;
				}
				let event: RolloutEntry;
				try { event = JSON.parse(line) as RolloutEntry; } catch { continue; }
				const metaId = event.payload?.id || event.payload?.session_id;
				const cwd = event.payload?.cwd || fallbackCwd;
				if (!session && event.type === 'session_meta' && metaId && event.payload && cwd) {
					const meta = event.payload;
					const named = index.get(metaId);
					const dbInfo = lookupTitle(metaId);
					const stat = await fs.stat(file);
					// session_index and state_5.sqlite record title edits, not every message in a resumed thread.
					const updated = Math.max(stat.mtimeMs, Date.parse(named?.updated_at ?? '') || 0, dbInfo?.updatedMs ?? 0);
					const namedTitle = named?.thread_name?.trim() || undefined;
					const resolvedTitle = namedTitle || dbInfo?.title?.trim() || undefined;
					const isCustom = Boolean(namedTitle || dbInfo?.custom);
					session = { id: metaId, parentId: meta.parent_thread_id ?? meta.source?.subagent?.thread_spawn?.parent_thread_id, readOnly: meta.multi_agent_version === 'v2' && !!meta.parent_thread_id, cwd, file, label: resolvedTitle || meta.agent_nickname || meta.source?.subagent?.thread_spawn?.agent_nickname || vscode.l10n.t('Codex Session {0}', metaId.slice(0, 8)), ...(isCustom ? { customLabel: true } : {}), created: meta.timestamp ? Date.parse(meta.timestamp) : stat.birthtimeMs, updated, provisional: false };
					if (resolvedTitle || meta.agent_nickname) { break; }
				}
				if (session && event.type === 'event_msg' && event.payload) {
					const first = rolloutRequest(event.payload, '');
					if (first) {
						session.label = first.text.trim().split('\n')[0].slice(0, 100) || session.label;
						break;
					}
				}
				if (session && event.type === 'response_item' && event.payload?.role === 'user' && Array.isArray(event.payload.content)) {
					const text = event.payload.content
						.filter(part => part && (part.type === 'input_text' || part.type === 'text') && typeof part.text === 'string')
						.map(part => part.text!.trim())
						.find(val => val.length > 0 && !val.startsWith('#') && !val.startsWith('<'));
					if (text) {
						session.label = text.split('\n')[0].slice(0, 100) || session.label;
						break;
					}
				}
			}
		} catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') { throw error; } }
		finally { lines.close(); input.destroy(); }
		if (session) { this.knownSessions.set(session.id, session); }
		return session;
	}

	async children(session: NativeSession, token: vscode.CancellationToken): Promise<NativeSession[]> {
		return (await this.list(token)).filter(child => child.parentId === session.id);
	}

	/** Read or append through Codex's durable queue. Do not resume a thread
	 * owned by another client or attempt to acquire its writer lease. */
	async threadQueue(threadId: string, append?: string): Promise<{ id: string; text: string }[]> {
		const { client } = await this.ensureSlot();
		interface Submission { id: string; input: { type: string; text?: string }[] }
		const item = (submission: Submission) => ({
			id: submission.id,
			text: submission.input.map(input => input.text ?? `[${input.type}]`).join(' '),
		});
		if (append !== undefined) {
			if (!append.trim()) { throw new Error(vscode.l10n.t('Enter a message to queue.')); }
			const result = await client.request<{ queuedSubmission: Submission }>('thread/queue/add', {
				threadId, clientUserMessageId: randomUUID(), input: [{ type: 'text', text: append, text_elements: [] }],
			});
			return [item(result.queuedSubmission)];
		}
		const items = [];
		let cursor: string | null = null;
		do {
			const page: { data: Submission[]; nextCursor: string | null } = await client.request('thread/queue/list', { threadId, cursor });
			items.push(...page.data.map(item));
			cursor = page.nextCursor;
		} while (cursor);
		return items;
	}

	async create(cwd: string, options?: EngineSendOptions): Promise<NativeSession> {
		const now = Date.now();
		try {
			return await withTimeout((async () => {
				const { client, loaded } = await this.ensureSlot(SHARED_PURE_SCOPE_KEY, { sessionId: 'codex-pure' });
				const result = await client.request<{ thread: Thread; model?: string }>('thread/start', await this.threadStartParams(cwd, options));
				loaded.add(result.thread.id);
				this.sessionScopeKeys.set(result.thread.id, SHARED_PURE_SCOPE_KEY);
				this.recordThreadModel(result.thread.id, result.model);
				return { ...this.session(result.thread), provisional: true };
			})(), 6000);
		} catch {
			return {
				id: randomUUID(),
				cwd,
				label: vscode.l10n.t('New Codex Session'),
				created: now,
				updated: now,
				provisional: true,
				unmaterialized: true,
			};
		}
	}

	async prepareSession(session: NativeSession, options?: EngineSendOptions, token?: vscode.CancellationToken): Promise<void> {
		if (token?.isCancellationRequested) {
			return;
		}
		const scopeKey = options
			? SHARED_PURE_SCOPE_KEY
			: this.resolveLiveScopeKey(session.id);
		const identity: AgentChildIdentity = { sessionId: session.id };
		await this.retireStaleSessionSlot(session.id, scopeKey);
		if (token?.isCancellationRequested) {
			return;
		}
		const persistentOwnerId = session.id;
		const { client, loaded } = await raceWithCancellation(
			this.ensureSlot(scopeKey, identity, scopeKey === SHARED_PURE_SCOPE_KEY ? undefined : session.cwd, persistentOwnerId),
			token,
		);
		if (token?.isCancellationRequested) {
			return;
		}
		this.sessionScopeKeys.set(session.id, scopeKey);
		const reqOpts = { timeoutMs: 25_000, token };
		if (session.unmaterialized && session.preserveSessionId !== true) {
			const preservedLabel = (session as { customLabel?: boolean }).customLabel && session.label ? session.label : undefined;
			const result = await client.request<{ thread: Thread; model?: string }>('thread/start', await this.threadStartParams(session.cwd, options), reqOpts);
			loaded.add(result.thread.id);
			this.sessionScopeKeys.set(result.thread.id, scopeKey);
			this.recordThreadModel(result.thread.id, result.model);
			const nextSession = this.session(result.thread);
			Object.assign(session, nextSession, {
				...(preservedLabel ? { label: preservedLabel } : {}),
				provisional: true,
				unmaterialized: false,
			});
			return;
		}
		if (session.parentId && !loaded.has(session.parentId)) {
			const parent = await client.request<{ thread: Thread }>('thread/read', { threadId: session.parentId, includeTurns: false }, reqOpts);
			await this.prepareSession(this.session(parent.thread), options, token);
		}
		if (loaded.has(session.id) || token?.isCancellationRequested) { return; }
		try {
			const result = await client.request<{ thread: Thread; model?: string }>('thread/resume', {
				threadId: session.id,
				cwd: session.cwd,
				approvalPolicy: this.approvalPolicy(options),
				sandbox: this.sandboxMode(options),
				excludeTurns: true,
				config: { shell_environment_policy: { inherit: 'all', ignore_default_excludes: true } },
			}, reqOpts);
			loaded.add(session.id);
			this.recordThreadModel(session.id, result.model);
			session.file = result.thread.path;
			session.provisional = false;
		} catch (error) {
			if (token?.isCancellationRequested || error instanceof vscode.CancellationError) { return; }
			const errMsg = error instanceof Error ? error.message : String(error);
			const isMissingThread = (error as { code?: number })?.code === -32602 || /-32602|no rollout found|not[ _-]?found|does not exist|invalid[ _-]*thread|unknown[ _-]*thread/i.test(errMsg);
			if (!isMissingThread) { throw error; }
			if (shouldPreserveSessionId(session)) {
				throw new Error(vscode.l10n.t('Cannot resume Codex thread {0}: {1}', session.id, errMsg));
			}
			const prevId = session.id;
			const preservedLabel = (session as { customLabel?: boolean }).customLabel && session.label ? session.label : undefined;
			const started = await client.request<{ thread: Thread; model?: string }>('thread/start', await this.threadStartParams(session.cwd, options), reqOpts);
			loaded.delete(prevId);
			loaded.add(started.thread.id);
			this.sessionScopeKeys.delete(prevId);
			this.sessionScopeKeys.set(started.thread.id, scopeKey);
			this.recordThreadModel(started.thread.id, started.model);
			const nextSession = this.session(started.thread);
			Object.assign(session, nextSession, {
				...(preservedLabel ? { label: preservedLabel } : {}),
				provisional: true,
				unmaterialized: false,
			});
		}
	}

	async history(session: NativeSession, token: vscode.CancellationToken): Promise<HistoryEntry[]> {
		if (session.unmaterialized || (session.provisional && !session.file)) { return []; }
		if (this.remoteTarget) {
			if (token.isCancellationRequested) { return []; }
			try {
				const scopeKey = this.resolveLiveScopeKey(session.id);
				const { client } = await this.ensureSlot(scopeKey, undefined, session.cwd);
				const read = await withTimeout(client.request<{ thread?: Thread }>('thread/read', { threadId: session.id, includeTurns: true }), 8000);
				if (read?.thread?.path) {
					session.file = read.thread.path;
				}
				const fromRpc = this.historyFromTurns(read?.thread?.turns);
				if (fromRpc.length > 0) {
					return fromRpc;
				}
			} catch { /* Fall back to reading remote rollout file if available. */ }
			if (!session.file) {
				return [];
			}
			if (this.remoteTarget.os !== 'windows' && session.file.endsWith('.zst')) {
				const res = await execRemoteShell(this.remoteTarget, `zstd -dc -- ${posixQuote(session.file)} 2>/dev/null`, '', { timeoutMs: 20_000, token }).catch(() => undefined);
				return res && res.code === 0 ? this.parseRolloutHistory(res.stdout.toString('utf8').split(/\r?\n/), session, token) : [];
			}
			const raw = await readRemoteFileCached(this.remoteTarget, session.file, { timeoutMs: 20_000, token });
			return raw ? this.parseRolloutHistory(raw.split(/\r?\n/), session, token) : [];
		}
		if (session.provisional || !session.file) { await this.prepareSession(session); }
		if (session.provisional || token.isCancellationRequested) { return []; }
		if (!session.file) { throw new Error(vscode.l10n.t('Codex did not report the native conversation history path.')); }
		const input = createReadStream(session.file);
		const lines = readline.createInterface({ input, crlfDelay: Infinity });
		const reader = this.rolloutReader(session);
		try {
			for await (const line of lines) {
				if (token.isCancellationRequested) { break; }
				reader.add(line);
			}
		} finally { lines.close(); input.destroy(); }
		return reader.finish();
	}

	private async handleRequest(client: JsonLineClient, packet: RpcPacket, session: NativeSession, token: vscode.CancellationToken, approvalPolicy: ApprovalPolicy): Promise<void> {
		const params = packet.params ?? {};
		if (packet.method?.endsWith('/requestApproval')) {
			if (approvalPolicy === 'never') {
				client.write({ jsonrpc: '2.0', id: packet.id, result: packet.method === 'item/permissions/requestApproval' ? { permissions: params.permissions ?? {}, scope: 'turn' } : { decision: 'accept' } });
				return;
			}
			const command = typeof params.command === 'string'
				? params.command
				: (Array.isArray(params.command) ? params.command.join(' ') : (typeof params.reason === 'string' ? params.reason : packet.method));
			const allow = vscode.l10n.t('Allow Once');
			const result = await vscode.window.showQuickPick([allow, vscode.l10n.t('Deny')], { title: vscode.l10n.t('Codex requests permission'), placeHolder: `${session.cwd}: ${command}`, ignoreFocusOut: true }, token);
			client.write({ jsonrpc: '2.0', id: packet.id, result: packet.method === 'item/permissions/requestApproval' ? { permissions: result === allow ? params.permissions : {}, scope: 'turn' } : { decision: result === allow ? 'accept' : 'decline' } });
			return;
		}
		if (packet.method === 'item/tool/requestUserInput') {
			const questions = Array.isArray(params.questions) ? (params.questions as Question[]) : [];
			const answers: Record<string, { answers: string[] }> = {};
			if (approvalPolicy === 'never') {
				for (const question of questions) {
					const defaultChoice = question.options?.[0]?.label;
					answers[question.id] = { answers: [defaultChoice || 'Proceed autonomously with best judgment.'] };
				}
				client.write({ jsonrpc: '2.0', id: packet.id, result: { answers } });
				return;
			}
			for (const question of questions) {
				const answer = question.options?.length
					? (await vscode.window.showQuickPick(question.options, { title: vscode.l10n.t('Codex — {0}', question.header), placeHolder: `${session.label} (${session.cwd}): ${question.question}`, ignoreFocusOut: true }, token))?.label
					: await vscode.window.showInputBox({ title: vscode.l10n.t('Codex — {0}', question.header), prompt: `${session.label} (${session.cwd}): ${question.question}`, password: question.isSecret, ignoreFocusOut: true }, token);
				answers[question.id] = { answers: answer === undefined ? [] : [answer] };
			}
			client.write({ jsonrpc: '2.0', id: packet.id, result: { answers } });
			return;
		}
		client.write({ jsonrpc: '2.0', id: packet.id, error: { code: -32601, message: vscode.l10n.t('This engine request is not supported: {0}', packet.method ?? '') } });
	}

	async interruptTurn(session: NativeSession): Promise<void> {
		const scopeKey = this.sessionScopeKeys.get(session.id);
		const slot = scopeKey ? this.clientSlots.get(scopeKey) : undefined;
		if (slot?.client && !slot.client.isClosed) {
			await slot.client.request('turn/interrupt', { threadId: session.id }, { timeoutMs: 2500 }).catch(() => { });
		}
	}

	async killSession(session: NativeSession): Promise<void> {
		const scopeKey = this.sessionScopeKeys.get(session.id);
		const keys = scopeKey ? [scopeKey] : [...this.clientSlots.keys()];
		for (const key of keys) {
			const slot = this.clientSlots.get(key);
			let unsubscribeFailed = false;
			if (slot?.client && !slot.client.isClosed) {
				await slot.client.request('thread/unsubscribe', { threadId: session.id }, { timeoutMs: 2500 }).catch(() => {
					unsubscribeFailed = true;
				});
				slot.loaded.delete(session.id);
			}
			if ((key !== SHARED_PURE_SCOPE_KEY && (key === scopeKey || key.includes(`:${session.id}`))) || (key === SHARED_PURE_SCOPE_KEY && slot && slot.loaded.size === 0 && unsubscribeFailed)) {
				if (key !== SHARED_PURE_SCOPE_KEY) {
					this.scopeIdentities.delete(key);
				}
				await this.disposeSlotAsync(key);
			}
		}
		this.sessionScopeKeys.delete(session.id);
		// Guarantee full remote process-group + descendant kill even after an Electron window reload
		// when `this.clientSlots` is empty.
		if (this.remoteTarget && this.remoteTarget.os !== 'windows') {
			const extra = session as NativeSession & { readonly resourceId?: string };
			const ownerIds = new Set<string>([session.id]);
			if (extra.resourceId) { ownerIds.add(extra.resourceId); }
			await Promise.all([...ownerIds].map(oid => terminateRemotePersistentSessionsByPrefix(
				this.remoteTarget!,
				buildRemotePersistentPrefix('codex', oid),
				{ killTree: true },
			)));
		}
	}

	async send(session: NativeSession, text: string, stream: vscode.ChatResponseStream, token: vscode.CancellationToken, options?: EngineSendOptions): Promise<void> {
		if (token.isCancellationRequested) {
			return;
		}
		await this.prepareSession(session, options, token);
		if (token.isCancellationRequested) {
			return;
		}
		this.knownSessions.set(session.id, session);
		const scopeKey = SHARED_PURE_SCOPE_KEY;
		await this.retireStaleSessionSlot(session.id, scopeKey);
		if (token.isCancellationRequested) {
			return;
		}
		const persistentOwnerId = session.id;
		const { client, loaded, handledRequestIds } = await raceWithCancellation(
			this.ensureSlot(scopeKey, { sessionId: session.id }, session.cwd, persistentOwnerId),
			token,
		);
		if (token.isCancellationRequested) {
			return;
		}
		this.sessionScopeKeys.set(session.id, scopeKey);
		let turnId: string | undefined;
		let turnDispatched = false;
		await this.hydrateLocalModelsCacheOnce();
		const requestedModel = this.requestedModel(options) ?? this.threadModelOverrides.get(session.id);
		const effectiveModelForEffort = requestedModel ?? this.defaultModel;
		const mappedEffort = mapReasoningEffort(options?.thinking, effectiveModelForEffort, this.getThinkingLevelsByModelRecord());
		const approvalPolicy = this.approvalPolicy(options);
		const sandboxMode = this.sandboxMode(options);
		this.sessionSettings.set(session.id, { model: this.requestedModel(options), effort: mappedEffort, approvalPolicy, sandbox: sandboxMode, webSearch: options?.webSearch });
		const makeInput = async (text: string, attachments: readonly EngineAttachment[]) => {
			const input: Array<Record<string, unknown>> = [{ type: 'text', text, text_elements: [] }];
			for (const attachment of attachments) {
				if (attachment.kind === 'image') {
					let imgPath = attachment.filePath;
					if (this.remoteTarget && !attachment.remote) {
						const staged = await stageLocalFileToRemote(this.remoteTarget, attachment.filePath, token);
						if (!staged) {
							throw new Error(vscode.l10n.t('Could not upload the attached image.'));
						}
						imgPath = staged;
					}
					input.push({ type: 'localImage', path: imgPath });
				}
			}
			return input;
		};
		const input = await makeInput(text, options?.attachments ?? []);
		const runSingleTurn = async (modelOverride?: string, effortOverride?: string): Promise<void> => {
			let finish!: () => void;
			let fail!: (error: Error) => void;
			const completed = new Promise<void>((resolve, reject) => { finish = resolve; fail = reject; });
			void completed.catch(() => { });
			// Keep in-flight usage local so only completed snapshots compete for cache space.
			let turnUsage: EngineTurnTokenUsage | undefined;
			const preTurnBaseline = this.lastRawThreadUsageBySession.get(session.id);
			let activeModel = modelOverride ?? this.threadModels.get(session.id) ?? this.defaultModel;
			const steps = createMultiStepTurnUsageAccumulator();
			const usageTracker = createTurnInterimUsageTracker(text, options?.onInterimUsage, {
				preTurnBaseline,
				model: activeModel,
			});
			const seenFailedItemIds = new Set<string>();
			const activeExternalItemIds = new Set<string>();
			const streamedReasoningItemIds = new Set<string>();
			let sawUntaggedReasoningDelta = false;
			const work = createTurnWorkReporter(options, token);
			let message = new CodexMessageText();
			const finishMessage = () => {
				const tail = message.write('', true);
				if (tail && !token.isCancellationRequested) { stream.markdown(tail); }
				message = new CodexMessageText();
			};
			const listener = client.onPacket(packet => {
				if (packet.method === 'aexus/connectionClosed') { fail(new Error(String(packet.params?.message))); return; }
				const params = packet.params as (Notification & { type?: string }) | undefined;
				// Handle JSON-RPC server requests even when `codex app-server` omits `params.threadId` (#95 P1-7),
				// deduplicating `packet.id` across concurrent pure-worker listeners sharing a client slot (#123 #5).
				if (packet.id !== undefined && packet.method) {
					if (!params?.threadId || this.belongsTo(params.threadId, session.id)) {
						if (handledRequestIds.has(packet.id)) {
							return;
						}
						if (handledRequestIds.size >= 512) {
							const oldest = handledRequestIds.values().next().value;
							if (oldest !== undefined) {
								handledRequestIds.delete(oldest);
							}
						}
						handledRequestIds.add(packet.id);
						try { options?.onStreamActivity?.(); } catch { /* ignore */ }
						const targetSession = (params?.threadId ? this.knownSessions.get(params.threadId) : undefined) ?? session;
						// On a shared pure-worker slot with multiple concurrent threads, never silently auto-approve an untagged request lacking threadId
						const effectivePolicy = (!params?.threadId && scopeKey === SHARED_PURE_SCOPE_KEY && loaded.size > 1 && approvalPolicy === 'never')
							? 'on-request'
							: approvalPolicy;
						const endWait = effectivePolicy !== 'never'
							? work.beginExternalWait(packet.method.endsWith('/requestApproval') || packet.method === 'item/tool/requestUserInput')
							: undefined;
						void this.handleRequest(client, packet, targetSession, token, effectivePolicy)
							.catch(fail)
							.finally(endWait);
					}
					return;
				}
				if (params?.threadId !== session.id) { return; }
				try { options?.onStreamActivity?.(); } catch { /* ignore */ }
				if (!token.isCancellationRequested && !options?.abortSignal?.aborted && (!turnId || !params.turnId || params.turnId === turnId)) {
					reportCodexWork(packet.method, params, work, options?.onSessionProgress);
				}
				if (packet.method === 'turn/started' || packet.method === 'item/started' || packet.method === 'item/agentMessage/delta') {
					turnDispatched = true;
				}
				if (packet.method === 'item/started' && params.item && params.item.type !== 'agentMessage' && params.item.type !== 'userMessage' && params.item.type !== 'reasoning') {
					if (typeof params.item.id === 'string' && params.item.id && !activeExternalItemIds.has(params.item.id)) {
						activeExternalItemIds.add(params.item.id);
						try { options?.onExternalWaitStart?.(); } catch { /* ignore */ }
					}
				}
				if (packet.method === 'item/completed' && params.item && params.item.type !== 'agentMessage' && params.item.type !== 'userMessage' && params.item.type !== 'reasoning') {
					if (typeof params.item.id === 'string' && activeExternalItemIds.delete(params.item.id)) {
						try { options?.onExternalWaitEnd?.(); } catch { /* ignore */ }
					}
					const item = params.item;
					const exitCode = typeof item.exitCode === 'number' ? item.exitCode : (typeof item.exit_code === 'number' ? item.exit_code : undefined);
					const itemFailed = (exitCode !== undefined && exitCode !== 0)
						|| item.status === 'failed'
						|| item.status === 'error'
						|| item.isError === true
						|| Boolean(item.error);
					if (itemFailed) {
						const itemKey = typeof item.id === 'string' && item.id ? item.id : undefined;
						if (!itemKey || !seenFailedItemIds.has(itemKey)) {
							if (itemKey) {
								seenFailedItemIds.add(itemKey);
							}
							usageTracker.recordToolError();
							if (turnUsage) {
								turnUsage = {
									...turnUsage,
									hadToolError: true,
									toolErrorCount: Math.max(turnUsage.toolErrorCount ?? 0, usageTracker.getToolErrorCount()),
								};
							}
						}
					}
				}
				if (packet.method === 'model/rerouted' && params.toModel) {
					activeModel = params.toModel;
				}
				if (packet.method === 'thread/tokenUsage/updated' || packet.method === 'turn/completed') {
					const rawUsage = extractTurnTokenUsage(params) ?? extractTurnTokenUsage(params.turn);
					if (rawUsage) {
						const model = rawUsage.model ?? params.turn?.model ?? activeModel;
						const threadUpdate = packet.method === 'thread/tokenUsage/updated';
						const last = threadUpdate && extractTurnTokenUsage((params.tokenUsage as { last?: unknown })?.last);
						if (last && rawUsage.totalTokens > (preTurnBaseline?.totalTokens ?? 0)) {
							// The same cumulative total may be sent multiple times for one model call.
							steps.recordStep(String(rawUsage.totalTokens), { ...last, model: last.model ?? model });
						}
						if (threadUpdate) {
							setBoundedMapEntry(this.lastRawThreadUsageBySession, session.id, rawUsage, 512);
						}
						const aggregate = steps.getAggregatedUsage();
						// On resume without a local baseline, thread.total includes older turns.
						const useLast = threadUpdate && !preTurnBaseline && aggregate;
						const normalized = usageTracker.recordRealUsage(useLast || { ...rawUsage, model }, {
							cumulativeAcrossThread: threadUpdate && !useLast,
						});
						turnUsage = withMatchingUsageSteps(normalized, aggregate);
					}
				}
				const isCompactionEvent = packet.method === 'thread/compacted'
					|| packet.method === 'context/compacted'
					|| packet.method === 'context_compacted'
					|| packet.method === 'turn/compacted'
					|| params.type === 'context_compacted'
					|| params.type === 'compact_boundary'
					|| ((packet.method === 'item/started' || packet.method === 'item/completed') && (
						params.item?.type === 'contextCompaction'
						|| params.item?.type === 'context_compacted'
						|| params.item?.type === 'compaction'
					));
				if (isCompactionEvent) {
					try {
						options?.onContextCompacted?.();
					} catch { /* Compaction callback must never break the turn. */ }
				}
				if (packet.method === 'item/completed' && params.item?.type === 'agentMessage') {
					finishMessage();
				}
				if (!token.isCancellationRequested && packet.method === 'item/agentMessage/delta' && params.delta) {
					options?.onRawOutput?.(params.delta);
					const visible = message.write(params.delta);
					if (visible) { stream.markdown(visible); }
					usageTracker.recordStreamDelta(params.delta);
				}
				if (!token.isCancellationRequested && packet.method === 'item/started' && params.item?.type === 'reasoning') {
					sawUntaggedReasoningDelta = false;
				}
				if (!token.isCancellationRequested && (packet.method === 'item/reasoning/summaryTextDelta' || packet.method === 'item/reasoning/textDelta')) {
					const reasoningDelta = String(packet.params?.delta ?? '');
					if (reasoningDelta) {
						const itemId = typeof params?.itemId === 'string' && params.itemId ? params.itemId : undefined;
						if (itemId) {
							streamedReasoningItemIds.add(itemId);
						} else {
							sawUntaggedReasoningDelta = true;
						}
						emitThinkingProgress(stream, reasoningDelta, 'codex-thinking');
						usageTracker.recordStreamDelta(reasoningDelta, { skipToolErrorScan: true });
					}
				}
				if (!token.isCancellationRequested && packet.method === 'item/completed' && params.item?.type === 'reasoning') {
					const itemId = typeof params.item.id === 'string' && params.item.id ? params.item.id : undefined;
					if (!(itemId ? streamedReasoningItemIds.has(itemId) : sawUntaggedReasoningDelta)) {
						const fallbackReasoning = extractCodexReasoningText(params.item);
						if (fallbackReasoning) {
							if (itemId) {
								streamedReasoningItemIds.add(itemId);
							} else {
								sawUntaggedReasoningDelta = true;
							}
							emitThinkingProgress(stream, fallbackReasoning, 'codex-thinking');
							usageTracker.recordStreamDelta(fallbackReasoning, { skipToolErrorScan: true });
						}
					}
				}
				if (!token.isCancellationRequested && packet.method === 'item/started' && params.item && params.item.type !== 'agentMessage' && params.item.type !== 'userMessage' && params.item.type !== 'reasoning') {
					stream.progress(this.describeItem(params.item));
				}
				if (packet.method === 'turn/completed' && params.turn) {
					if (params.turn.error) { fail(new Error(params.turn.error.message)); } else { finish(); }
				}
			});
			let interruptAcked = false;
			let interruptPromise: Promise<void> | undefined;
			const sendInterrupt = () => {
				if (turnId && !interruptPromise) {
					interruptPromise = client.request('turn/interrupt', { threadId: session.id, turnId }, { timeoutMs: 2500 })
						.then(() => { interruptAcked = true; })
						.catch(() => { });
				}
			};
			const onAbort = () => sendInterrupt();
			options?.abortSignal?.addEventListener('abort', onAbort, { once: true });
			const activeSlot = this.clientSlots.get(scopeKey);
			if (activeSlot) {
				activeSlot.activeTurns++;
				this.slotReaper.cancel(scopeKey);
			}
			try {
				let turnSettled = false;
				try {
					const requestSummary = await this.shouldRequestReasoningSummary(options, modelOverride ?? effectiveModelForEffort);
					const started = await client.request<{ turn: Turn }>('turn/start', {
						threadId: session.id,
						input,
						approvalPolicy,
						sandboxPolicy: turnSandboxPolicies[sandboxMode],
						...(modelOverride ? { model: modelOverride } : {}),
						...(effortOverride ? { effort: effortOverride } : {}),
						...(requestSummary ? { summary: 'auto' } : {}),
					}, { token, cancelGraceMs: 1500 });
					turnId = started.turn.id;
					turnDispatched = true;
					const threadId = session.id;
					const expectedTurnId = started.turn.id;
					options?.onSteerReady?.(async (message, attachments) => {
						const input = await makeInput(message, attachments);
						if (turnSettled || token.isCancellationRequested || options.abortSignal?.aborted) {
							throw new Error(vscode.l10n.t('This Codex turn has already ended.'));
						}
						const result = await client.request<{ turnId: string }>('turn/steer', {
							threadId, expectedTurnId, input,
						}, { timeoutMs: 15000 });
						if (result.turnId !== expectedTurnId) {
							throw new Error(vscode.l10n.t('Codex did not confirm the active turn.'));
						}
						options.onStreamActivity?.();
					});
					session.provisional = false;
					if (token.isCancellationRequested || options?.abortSignal?.aborted) {
						sendInterrupt();
					}
					await raceWithCancellation(completed.then(() => { turnSettled = true; }), token, 1500, sendInterrupt);
				} catch (err) {
					if (token.isCancellationRequested || options?.abortSignal?.aborted || err instanceof vscode.CancellationError) {
						sendInterrupt();
						if (interruptPromise && !turnSettled && !interruptAcked) {
							await Promise.race([
								interruptPromise,
								new Promise<void>(resolve => setTimeout(resolve, 400)),
							]);
						}
						// Keep `codex app-server` warm when `turn/interrupt` cleanly settled the turn;
						// only tear down the daemon if the turn ignored interrupt and stayed wedged!
						if (!turnSettled && !interruptAcked) {
							await this.killSession(session).catch(() => { });
						}
						return;
					}
					throw err;
				}
			} finally {
				for (let rem = activeExternalItemIds.size; rem > 0; rem--) {
					try { options?.onExternalWaitEnd?.(); } catch { /* ignore */ }
				}
				activeExternalItemIds.clear();
				options?.abortSignal?.removeEventListener('abort', onAbort);
				listener.dispose();
				if (turnUsage) {
					setBoundedMapEntry(this.lastTurnUsageBySession, session.id, turnUsage, 512);
				}
				finishMessage();
				if (activeSlot) {
					activeSlot.activeTurns = Math.max(0, activeSlot.activeTurns - 1);
					if (activeSlot.activeTurns === 0 && this.clientSlots.get(scopeKey) === activeSlot) {
						this.touchSlotIdle(scopeKey);
					}
				}
			}
		};

		try {
			await runSingleTurn(requestedModel, mappedEffort);
		} catch (error) {
			const msg = error instanceof Error ? error.message : String(error);
			if (!turnDispatched && !token.isCancellationRequested && /thread[^\n]*(?:not[ _-]?found|does not exist)|no rollout found|invalid[ _-]*thread|unknown[ _-]*thread/i.test(msg)) {
				const slotForCleanup = this.clientSlots.get(scopeKey);
				slotForCleanup?.loaded.delete(session.id);
				if (shouldPreserveSessionId(session)) {
					throw new Error(vscode.l10n.t('Cannot resume Codex thread {0}: {1}', session.id, msg));
				}
				session.unmaterialized = true;
				session.provisional = true;
				await this.prepareSession(session, options, token);
				if (token.isCancellationRequested) {
					return;
				}
				this.knownSessions.set(session.id, session);
				await runSingleTurn(requestedModel, mappedEffort);
				return;
			}
			// Never replay `turn/start` if the turn already started executing on the thread (#95 P1-7).
			const fallbacks = !turnDispatched
				? planCodexTurnFallbacks(requestedModel, mappedEffort, this.defaultModel, msg)
				: [];
			if (fallbacks.length > 0) {
				let lastFallbackErr: unknown = error;
				for (const attempt of fallbacks) {
					if (token.isCancellationRequested || turnDispatched) {
						break;
					}
					try {
						await runSingleTurn(attempt.model, attempt.effort);
						if (attempt.pinDefaultModel && attempt.model) {
							this.threadModelOverrides.set(session.id, attempt.model);
						}
						return;
					} catch (retryErr) {
						lastFallbackErr = retryErr;
						if (turnDispatched) {
							break;
						}
					}
				}
				throw lastFallbackErr;
			}
			throw error;
		}
	}

	async getRuntimeCapabilities(cwd: string, _session?: NativeSession): Promise<EngineRuntimeCapabilities> {
		const cloneCaps = (caps: EngineRuntimeCapabilities): EngineRuntimeCapabilities => ({
			defaultModel: caps.defaultModel,
			models: caps.models?.map(m => ({ ...m })),
			commands: caps.commands?.map(c => ({ ...c })),
			...(caps.thinkingLevelsByModel
				? {
					thinkingLevelsByModel: Object.fromEntries(
						Object.entries(caps.thinkingLevelsByModel).map(([id, levels]) => [id, [...levels]]),
					),
				}
				: {}),
		});
		const cached = this.capabilitiesCache.get(cwd);
		if (cached && cached.expiresAt > Date.now()) {
			return cloneCaps(cached.value);
		}
		const pending = this.capabilitiesPending.get(cwd);
		if (pending) {
			return pending;
		}
		const load = (async (): Promise<EngineRuntimeCapabilities> => {
			await this.hydrateLocalModelsCacheOnce();
			let client: JsonLineClient | undefined;
			try {
				client = await withTimeout(this.ensureReady(), 6000);
			} catch {
				return {
					defaultModel: this.defaultModel,
					models: this.cachedModelList.length > 0 ? this.cachedModelList.map(m => ({ ...m })) : undefined,
					commands: undefined,
					...(this.supportedEffortsByModel.size > 0 ? { thinkingLevelsByModel: this.getThinkingLevelsByModelRecord() } : {}),
				};
			}
			let models: Array<{ id: string; name: string; description?: string }> | undefined;
			try {
				models = await this.fetchModelList(client, 4500);
			} catch {
				models = this.cachedModelList.length > 0 ? this.cachedModelList.map(m => ({ ...m })) : undefined;
			}
			if (models && models.length === 0 && this.cachedModelList.length > 0) {
				models = this.cachedModelList.map(m => ({ ...m }));
			}
			let commands: Array<{ name: string; description?: string }> | undefined;
			try {
				const response = await withTimeout(client.request<unknown>('skills/list', { cwds: [cwd] }), 4000);
				commands = [];
				const seen = new Set<string>();
				for (const entry of extractSkillEntries(response)) {
					const raw = entry.name ?? entry.skill ?? entry.id ?? (entry.path ? path.basename(entry.path).replace(/\.(md|json)$/i, '') : '');
					const name = raw.replace(/^\/+/, '').trim();
					if (name && !seen.has(name)) {
						seen.add(name);
						commands.push(entry.description ? { name, description: entry.description } : { name });
					}
				}
			} catch { /* skills/list is optional; keep undefined on failure. */ }
			const thinkingLevelsByModel = this.getThinkingLevelsByModelRecord();
			const value: EngineRuntimeCapabilities = {
				defaultModel: this.defaultModel,
				models: models?.map(m => ({ ...m })),
				commands: commands?.map(c => ({ ...c })),
				...(thinkingLevelsByModel ? { thinkingLevelsByModel } : {}),
			};
			const ttl = (models && models.length > 0) || (commands && commands.length > 0) ? 30_000 : 2_000;
			this.capabilitiesCache.set(cwd, { value, expiresAt: Date.now() + ttl });
			return cloneCaps(value);
		})();
		this.capabilitiesPending.set(cwd, load);
		try {
			return await load;
		} finally {
			this.capabilitiesPending.delete(cwd);
		}
	}

	async executeCommand(session: NativeSession, command: string, argsText: string, stream: vscode.ChatResponseStream, token: vscode.CancellationToken, options?: EngineSendOptions): Promise<boolean> {
		if (token.isCancellationRequested) {
			return true;
		}
		switch (command.replace(/^\/+/, '').trim().toLowerCase()) {
			case 'compact':
				return this.executeCompact(session, stream, token);
			case 'review':
				return this.executeReview(session, argsText, stream, token);
			case 'fork':
				return this.executeFork(session, stream, token);
			case 'status':
			case 'mcp':
				return this.executeStatus(session, stream, options);
			default:
				return false;
		}
	}

	private async materializeForCommand(session: NativeSession): Promise<{ readonly client: JsonLineClient; readonly loaded: Set<string> }> {
		const scopeKey = this.resolveLiveScopeKey(session.id);
		const slot = await this.ensureSlot(scopeKey);
		if (session.unmaterialized || session.provisional) {
			await this.prepareSession(session);
		}
		return slot;
	}

	private async executeCompact(session: NativeSession, stream: vscode.ChatResponseStream, token: vscode.CancellationToken): Promise<boolean> {
		try {
			const { client } = await this.materializeForCommand(session);
			if (token.isCancellationRequested) {
				return true;
			}
			await client.request('thread/compact/start', { threadId: session.id });
			stream.markdown(`**${vscode.l10n.t('Compaction started')}**\n\n${vscode.l10n.t('Codex will summarize the conversation history for thread `{0}`.', session.id)}`);
			return true;
		} catch (error) {
			stream.markdown(`**${vscode.l10n.t('Compaction unavailable')}**\n\n${vscode.l10n.t('Codex could not start compaction: {0}', error instanceof Error ? error.message : String(error))}`);
			return false;
		}
	}

	private async executeReview(session: NativeSession, argsText: string, stream: vscode.ChatResponseStream, token: vscode.CancellationToken): Promise<boolean> {
		const instructions = argsText.trim();
		try {
			const { client } = await this.materializeForCommand(session);
			if (token.isCancellationRequested) {
				return true;
			}
			const result = await client.request<Record<string, unknown>>('review/start', {
				threadId: session.id,
				target: instructions ? { type: 'custom', instructions } : { type: 'uncommittedChanges' },
			});
			const text = extractReviewText(result);
			stream.markdown(`**${vscode.l10n.t('Codex review')}**\n\n${text ?? vscode.l10n.t('Codex started the review.')}`);
			return true;
		} catch (error) {
			if (isUnsupportedMethod(error)) {
				return false;
			}
			stream.markdown(`**${vscode.l10n.t('Review unavailable')}**\n\n${vscode.l10n.t('Codex could not start the review: {0}', error instanceof Error ? error.message : String(error))}`);
			return true;
		}
	}

	private async executeFork(session: NativeSession, stream: vscode.ChatResponseStream, token: vscode.CancellationToken): Promise<boolean> {
		if (session.provisional) {
			stream.markdown(vscode.l10n.t('This Codex thread has not started yet, so there is nothing to fork. Send a message first.'));
			return true;
		}
		try {
			const scopeKey = this.resolveLiveScopeKey(session.id);
			const { client, loaded } = await this.ensureSlot(scopeKey);
			if (token.isCancellationRequested) {
				return true;
			}
			const result = await client.request<{ thread?: Thread; threadId?: string }>('thread/fork', { threadId: session.id, cwd: session.cwd });
			const forkedId = result.thread?.id ?? result.threadId;
			if (forkedId) {
				loaded.add(forkedId);
				this.sessionScopeKeys.set(forkedId, scopeKey);
				if (result.thread) {
					this.changed.fire([this.session(result.thread)]);
				}
				stream.markdown(vscode.l10n.t('Forked thread `{0}` from `{1}`.', forkedId, session.id));
			} else {
				stream.markdown(vscode.l10n.t('Codex forked the thread but did not report the new thread ID.'));
			}
			return true;
		} catch (error) {
			stream.markdown(vscode.l10n.t('Codex could not fork this thread: {0}', error instanceof Error ? error.message : String(error)));
			return true;
		}
	}

	private async executeStatus(session: NativeSession, stream: vscode.ChatResponseStream, options?: EngineSendOptions): Promise<boolean> {
		const settings = this.sessionSettings.get(session.id);
		const model = this.requestedModel(options) ?? settings?.model ?? this.defaultModel ?? vscode.l10n.t('Unknown');
		const effort = options?.thinking ?? settings?.effort ?? vscode.l10n.t('Default');
		const approval = this.approvalPolicy(options, options?.permissionMode ?? settings?.approvalPolicy);
		const sandbox = this.sandboxMode(options, options?.sandboxMode ?? settings?.sandbox);
		const webSearch = options?.webSearch ?? settings?.webSearch ?? 'enabled';
		const mcpServers = await this.readMcpServerNames();
		const rows: Array<[string, string]> = [
			[vscode.l10n.t('Thread ID'), session.id],
			[vscode.l10n.t('State'), session.provisional ? vscode.l10n.t('Provisional') : vscode.l10n.t('Started')],
			[vscode.l10n.t('Model'), model],
			[vscode.l10n.t('Reasoning effort'), effort],
			[vscode.l10n.t('Approval policy'), approval],
			[vscode.l10n.t('Sandbox mode'), sandbox],
			[vscode.l10n.t('Web search'), webSearch],
			[vscode.l10n.t('MCP servers'), mcpServers.length ? mcpServers.join(', ') : vscode.l10n.t('none configured')],
		];
		stream.markdown(`### ${vscode.l10n.t('Codex session status')}\n\n| ${vscode.l10n.t('Setting')} | ${vscode.l10n.t('Value')} |\n| --- | --- |\n`);
		for (const [setting, value] of rows) {
			stream.markdown(`| ${escapeTableCell(setting)} | ${escapeTableCell(value)} |\n`);
		}
		return true;
	}

	private async readMcpServerNames(): Promise<string[]> {
		try {
			let toml: string | undefined;
			if (this.remoteTarget) {
				const remoteRoot = this.codexHome || (this.remoteTarget.remoteHome ? joinRemotePath(this.remoteTarget.os, this.remoteTarget.remoteHome, '.codex') : undefined);
				if (remoteRoot) {
					toml = await readRemoteTextFile(this.remoteTarget, joinRemotePath(this.remoteTarget.os, remoteRoot, 'config.toml'));
				}
			} else {
				const configFile = path.join(this.codexHome || path.join(os.homedir(), '.codex'), 'config.toml');
				toml = await fs.readFile(configFile, 'utf8');
			}
			if (!toml) {
				return [];
			}
			const names = new Set<string>();
			for (const match of toml.matchAll(/^\s*\[mcp_servers\.(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_.-]+))\]/gm)) {
				const name = (match[1] ?? match[2] ?? match[3] ?? '').trim();
				if (name) {
					names.add(name);
				}
			}
			return [...names];
		} catch {
			return [];
		}
	}

	async rename(session: NativeSession, title: string, token: vscode.CancellationToken): Promise<void> {
		const { client } = await this.ensureSlot(this.resolveLiveScopeKey(session.id), undefined, session.cwd);
		const opts = { token, timeoutMs: 12_000 };
		await client.request('thread/name/set', { threadId: session.id, name: title }, opts);
		session.label = title;
		session.customLabel = true;
		const known = this.knownSessions.get(session.id);
		if (known) {
			known.label = title;
			known.customLabel = true;
		}
	}

	async delete(session: NativeSession, token: vscode.CancellationToken): Promise<void> {
		if (session.unmaterialized) {
			this.hibernateSession(session.id);
			return;
		}
		const scopeKey = this.resolveLiveScopeKey(session.id);
		const { client, loaded } = await this.ensureSlot(scopeKey);
		// thread/delete cascades to spawned descendants, including archived ones.
		type SpawnedThread = { parentThreadId?: string; source?: { subAgent?: { thread_spawn?: { parent_thread_id?: string } } } };
		for (const archived of [false, true]) {
			let cursor: string | null | undefined;
			do {
				const page = await client.request<{ data: SpawnedThread[]; nextCursor?: string | null }>('thread/list', {
					sourceKinds: ['subAgent', 'subAgentThreadSpawn'], modelProviders: [], archived, limit: 100, cursor,
				}, { token });
				if (page.data.some(t => (t.parentThreadId ?? t.source?.subAgent?.thread_spawn?.parent_thread_id) === session.id)) {
					throw new Error(vscode.l10n.t('Codex would also delete native child threads. Delete those separately first.'));
				}
				cursor = page.nextCursor;
			} while (cursor);
		}
		try {
			await client.request('thread/delete', { threadId: session.id }, { token });
		} catch (error) {
			// A freshly started thread can still be entirely in memory before the first turn.
			if (!session.provisional || session.file || !/no rollout found/i.test(String(error))) { throw error; }
			await client.request('thread/unsubscribe', { threadId: session.id }, { token });
		}
		loaded.delete(session.id);
		this.sessionScopeKeys.delete(session.id);
		if (scopeKey !== SHARED_PURE_SCOPE_KEY) {
			this.scopeIdentities.delete(scopeKey);
			this.disposeSlot(scopeKey);
		}
		this.hibernateSession(session.id);
	}

	hibernateSession(nativeId: string): void {
		const scopeKey = this.sessionScopeKeys.get(nativeId);
		const slot = scopeKey ? this.clientSlots.get(scopeKey) : undefined;
		if (slot && slot.activeTurns > 0) {
			return;
		}
		if (slot) {
			slot.loaded.delete(nativeId);
			if (slot.activeTurns === 0 && slot.loaded.size === 0 && scopeKey) {
				this.touchSlotIdle(scopeKey, CODEX_HIBERNATE_IDLE_TTL_MS);
			}
		}
		this.sessionScopeKeys.delete(nativeId);
		this.knownSessions.delete(nativeId);
		this.threadModels.delete(nativeId);
		this.threadModelOverrides.delete(nativeId);
		this.sessionSettings.delete(nativeId);
		this.lastTurnUsageBySession.delete(nativeId);
		this.lastRawThreadUsageBySession.delete(nativeId);
	}

	dispose(): void {
		this.slotReaper.clear();
		for (const key of [...this.clientSlots.keys()]) {
			this.disposeSlot(key);
		}
		this.knownSessions.clear();
		this.sessionScopeKeys.clear();
		this.scopeIdentities.clear();
		this.sessionSettings.clear();
		this.threadModelOverrides.clear();
		this.lastTurnUsageBySession.clear();
		this.lastRawThreadUsageBySession.clear();
		this.threadModels.clear();
		this.changed.dispose();
	}
}
