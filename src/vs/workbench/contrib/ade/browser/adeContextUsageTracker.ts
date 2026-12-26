/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { Emitter, Event } from '../../../../base/common/event.js';
import { Disposable, DisposableStore, IDisposable } from '../../../../base/common/lifecycle.js';
import { URI } from '../../../../base/common/uri.js';
import {
	onDidUpdateAdeBilling,
} from '../../../../platform/ade/common/adeBillingStore.js';
import {
	AdeModelPricingOverrides,
	resolveModelContextWindowTokens,
} from '../../../../platform/ade/common/adeModelPricing.js';
import { ICommandService } from '../../../../platform/commands/common/commands.js';
import { IStorageService, StorageScope, StorageTarget } from '../../../../platform/storage/common/storage.js';
import { IChatService } from '../../chat/common/chatService/chatService.js';
import { IChatModel } from '../../chat/common/model/chatModel.js';
import { isStandaloneAgentSessionResource, normalizeAdeShortEngineId } from '../common/ade.js';

export interface IAdeTurnTokenUsagePayload {
	readonly inputTokens?: number;
	readonly outputTokens?: number;
	readonly cacheReadTokens?: number;
	readonly cacheWriteTokens?: number;
	readonly totalTokens?: number;
}

export interface IAdeCardLiveChatPreview {
	readonly isWorking: boolean;
	readonly previewText: string;
	readonly activeToolLabel?: string;
	readonly lastUserPrompt?: string;
	readonly turnCount: number;
	readonly lastRole: 'assistant' | 'user' | 'tool' | 'none';
}

export interface IAdeAgentContextUsage {
	readonly usedTokens: number;
	readonly contextWindowTokens: number;
	readonly ratio: number;
	readonly percent: number;
	readonly severity: 'normal' | 'warn' | 'critical';
	readonly isEstimated: boolean;
	readonly isStreaming: boolean;
	readonly inputTokens?: number;
	readonly outputTokens?: number;
	readonly cacheReadTokens?: number;
	readonly cacheWriteTokens?: number;
	readonly updatedAt: number;
	readonly livePreview?: IAdeCardLiveChatPreview;
}

interface IPersistedAgentUsageEntry {
	readonly sessionKey: string;
	readonly usedTokens: number;
	readonly isEstimated: boolean;
	readonly inputTokens?: number;
	readonly outputTokens?: number;
	readonly cacheReadTokens?: number;
	readonly cacheWriteTokens?: number;
	readonly updatedAt: number;
}

const ADE_CONTEXT_USAGE_STORAGE_KEY = 'aexus.ade.contextUsageByAgent.v1';
const MAX_PERSISTED_USAGE_ENTRIES = 512;
const EXT_AGENT_HISTORY_CMD = 'aexus.agentEngines.history';

export interface IAdeSessionUsageUpdateEvent {
	readonly projectId: string;
	readonly agentId: string;
}

const _onDidUpdateAdeSessionUsage = new Emitter<IAdeSessionUsageUpdateEvent>();
export const onDidUpdateAdeSessionUsage: Event<IAdeSessionUsageUpdateEvent> = _onDidUpdateAdeSessionUsage.event;

const memoryUsageStore = new Map<string, IPersistedAgentUsageEntry>();
let sharedPersistTimer: ReturnType<typeof setTimeout> | undefined;
let sharedPersistStorage: IStorageService | undefined;

function setBoundedMemoryUsage(key: string, entry: IPersistedAgentUsageEntry): void {
	if (memoryUsageStore.has(key)) {
		memoryUsageStore.delete(key);
	}
	memoryUsageStore.set(key, entry);
	while (memoryUsageStore.size > MAX_PERSISTED_USAGE_ENTRIES) {
		const oldestKey = memoryUsageStore.keys().next().value;
		if (oldestKey === undefined) {
			break;
		}
		memoryUsageStore.delete(oldestKey);
	}
}

function flushSharedPersistStorage(): void {
	const storage = sharedPersistStorage;
	if (!storage) {
		return;
	}
	try {
		const entries = [...memoryUsageStore.entries()]
			.sort((a, b) => (b[1].updatedAt ?? 0) - (a[1].updatedAt ?? 0))
			.slice(0, MAX_PERSISTED_USAGE_ENTRIES);
		const serializable: Record<string, IPersistedAgentUsageEntry> = {};
		for (const [k, v] of entries) {
			serializable[k] = v;
		}
		storage.store(
			ADE_CONTEXT_USAGE_STORAGE_KEY,
			JSON.stringify(serializable),
			StorageScope.APPLICATION,
			StorageTarget.MACHINE,
		);
	} catch {
		// Ignore quota errors
	}
}

function scheduleSharedPersistStorage(storage: IStorageService): void {
	sharedPersistStorage = storage;
	if (sharedPersistTimer !== undefined) {
		return;
	}
	sharedPersistTimer = setTimeout(() => {
		sharedPersistTimer = undefined;
		flushSharedPersistStorage();
	}, 1_500);
}

function makeAgentKey(projectId: string, agentId: string): string {
	return `${projectId.trim()}::${agentId.trim()}`;
}

export function formatCompactContextTokens(tokens: number): string {
	const safe = Math.max(0, Math.round(Number.isFinite(tokens) ? tokens : 0));
	if (safe === 0) {
		return '0';
	}
	if (safe >= 1_000_000) {
		const m = safe / 1_000_000;
		return Number.isInteger(m) ? `${m}M` : `${m.toFixed(m >= 10 ? 0 : 1).replace(/\.0$/, '')}M`;
	}
	if (safe >= 1_000) {
		const k = safe / 1_000;
		if (k >= 100 || Number.isInteger(k)) {
			return `${Math.round(k)}K`;
		}
		return `${k.toFixed(1).replace(/\.0$/, '')}K`;
	}
	return String(safe);
}

export function estimateTextTokens(text: string): number {
	if (!text) {
		return 0;
	}
	let cjkCount = 0;
	let otherCount = 0;
	for (let i = 0; i < text.length; i++) {
		const code = text.charCodeAt(i);
		if (
			(code >= 0x4E00 && code <= 0x9FFF)
			|| (code >= 0x3400 && code <= 0x4DBF)
			|| (code >= 0x3000 && code <= 0x303F)
			|| (code >= 0xFF00 && code <= 0xFFEF)
			|| (code >= 0xAC00 && code <= 0xD7AF)
		) {
			cjkCount++;
		} else {
			otherCount++;
		}
	}
	return Math.ceil(cjkCount * 1.15 + otherCount / 4);
}

/**
 * Records exact single-turn context window occupancy reported by `aexus-agents` CLI engines
 * (never accumulated across turns — `totalTokens` on the latest turn reflects live context occupancy).
 */
export function recordAdeTurnContextUsage(params: {
	readonly projectId: string;
	readonly agentId: string;
	readonly nativeSessionId?: string | null;
	readonly usage?: IAdeTurnTokenUsagePayload;
}): void {
	const { projectId, agentId, nativeSessionId, usage } = params;
	if (!projectId || !agentId || !usage) {
		return;
	}
	const inputTokens = Math.max(0, Number(usage.inputTokens ?? 0) || 0);
	const outputTokens = Math.max(0, Number(usage.outputTokens ?? 0) || 0);
	const cacheReadTokens = Math.max(0, Number(usage.cacheReadTokens ?? 0) || 0);
	const cacheWriteTokens = Math.max(0, Number(usage.cacheWriteTokens ?? 0) || 0);
	const explicitTotal = Math.max(0, Number(usage.totalTokens ?? 0) || 0);
	const usedTokens = explicitTotal > 0
		? explicitTotal
		: (inputTokens + cacheReadTokens + cacheWriteTokens + outputTokens);
	if (usedTokens <= 0) {
		return;
	}
	const key = makeAgentKey(projectId, agentId);
	setBoundedMemoryUsage(key, {
		sessionKey: (nativeSessionId ?? '').trim() || 'started',
		usedTokens,
		isEstimated: false,
		inputTokens,
		outputTokens,
		cacheReadTokens,
		cacheWriteTokens,
		updatedAt: Date.now(),
	});
	_onDidUpdateAdeSessionUsage.fire({ projectId, agentId });
}

export function clearAdeAgentContextUsage(projectId: string, agentId: string): void {
	if (!projectId || !agentId) {
		return;
	}
	const key = makeAgentKey(projectId, agentId);
	if (memoryUsageStore.delete(key)) {
		_onDidUpdateAdeSessionUsage.fire({ projectId, agentId });
	}
}

export function buildContextUsageSnapshot(params: {
	readonly usedTokens: number;
	readonly model?: string;
	readonly engine?: string;
	readonly overrides?: AdeModelPricingOverrides;
	readonly isEstimated?: boolean;
	readonly isStreaming?: boolean;
	readonly inputTokens?: number;
	readonly outputTokens?: number;
	readonly cacheReadTokens?: number;
	readonly cacheWriteTokens?: number;
	readonly updatedAt?: number;
	readonly livePreview?: IAdeCardLiveChatPreview;
}): IAdeAgentContextUsage {
	const shortEngine = params.engine ? normalizeAdeShortEngineId(params.engine) : undefined;
	const contextWindowTokens = Math.max(1_024, resolveModelContextWindowTokens(params.model, shortEngine, params.overrides));
	const usedTokens = Math.max(0, Math.round(Number.isFinite(params.usedTokens) ? params.usedTokens : 0));
	const ratio = contextWindowTokens > 0 ? Math.max(0, Math.min(1, usedTokens / contextWindowTokens)) : 0;
	const rawPct = contextWindowTokens > 0 ? (usedTokens / contextWindowTokens) * 100 : 0;
	const percent = usedTokens === 0 ? 0 : Math.min(100, Math.max(1, Math.round(rawPct)));
	const severity: 'normal' | 'warn' | 'critical' = rawPct >= 90 ? 'critical' : (rawPct >= 70 ? 'warn' : 'normal');
	return {
		usedTokens,
		contextWindowTokens,
		ratio,
		percent,
		severity,
		isEstimated: Boolean(params.isEstimated),
		isStreaming: Boolean(params.isStreaming),
		inputTokens: params.inputTokens,
		outputTokens: params.outputTokens,
		cacheReadTokens: params.cacheReadTokens,
		cacheWriteTokens: params.cacheWriteTokens,
		updatedAt: params.updatedAt ?? 0,
		livePreview: params.livePreview,
	};
}

function extractMarkdownStringValue(val: unknown): string {
	if (typeof val === 'string') {
		return val;
	}
	if (val && typeof val === 'object' && Object.prototype.hasOwnProperty.call(val, 'value') && typeof (val as { readonly value?: unknown }).value === 'string') {
		return (val as { readonly value: string }).value;
	}
	return '';
}

export function formatLiveCardPreviewText(raw: string, preferTail: boolean, maxChars = 220): string {
	if (!raw) {
		return '';
	}
	const cleaned = raw
		.replace(/```[^\n]*\n?/g, ' ')
		.replace(/`([^`]+)`/g, '$1')
		.replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
		.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
		.replace(/^\s{0,3}#{1,6}\s+/gm, '')
		.replace(/^\s*[-*+]\s+/gm, '· ')
		.replace(/\*\*([^*]+)\*\*/g, '$1')
		.replace(/__([^_]+)__/g, '$1')
		.replace(/\r\n?/g, '\n')
		.replace(/[ \t]+/g, ' ')
		.replace(/\n{2,}/g, ' · ')
		.replace(/\n/g, ' ')
		.trim();
	if (!cleaned || cleaned.length <= maxChars) {
		return cleaned;
	}
	if (preferTail) {
		const slice = cleaned.slice(cleaned.length - maxChars).trimStart();
		const firstSpace = slice.indexOf(' ');
		const trimmed = (firstSpace > 0 && firstSpace < 24) ? slice.slice(firstSpace + 1) : slice;
		return `…${trimmed}`;
	}
	const head = cleaned.slice(0, maxChars).trimEnd();
	return `${head}…`;
}

/**
 * Pure frontend Context Window Usage Coordinator for ADE session view:
 * - Combines Tier 1 exact CLI turn usage, Tier 2 live open `IChatService` streaming deltas,
 *   and Tier 3 lazy cold-start history estimation with `IStorageService` persistence.
 * - Zero backend (`platform/ade/node`) modifications.
 */
export class AdeProjectContextUsageTracker extends Disposable {
	private readonly _onDidChange = this._register(new Emitter<void>());
	readonly onDidChange: Event<void> = this._onDidChange.event;

	private readonly watchedModels = new Map<string, { readonly model: IChatModel; readonly sub: IDisposable }>();
	private readonly modelDisposables = this._register(new DisposableStore());
	private readonly coldStartProbedKeys = new Set<string>();
	private throttleTimer: ReturnType<typeof setTimeout> | undefined;

	constructor(
		private readonly storageService: IStorageService,
		private readonly chatService: IChatService | undefined,
		private readonly commandService: ICommandService | undefined,
	) {
		super();
		this.hydrateFromStorage();

		this._register(onDidUpdateAdeSessionUsage(() => {
			scheduleSharedPersistStorage(this.storageService);
			this.scheduleNotify();
		}));
		this._register(onDidUpdateAdeBilling(() => {
			this.scheduleNotify();
		}));

		if (this.chatService?.onDidCreateModel) {
			this._register(this.chatService.onDidCreateModel(() => {
				this.scheduleNotify();
			}));
		}

		this._register({
			dispose: () => {
				if (this.throttleTimer !== undefined) {
					clearTimeout(this.throttleTimer);
					this.throttleTimer = undefined;
				}
				this.watchedModels.clear();
				if (sharedPersistStorage === this.storageService && sharedPersistTimer !== undefined) {
					clearTimeout(sharedPersistTimer);
					sharedPersistTimer = undefined;
					flushSharedPersistStorage();
				}
			},
		});
	}

	private hydrateFromStorage(): void {
		try {
			const raw = this.storageService.get(ADE_CONTEXT_USAGE_STORAGE_KEY, StorageScope.APPLICATION);
			if (!raw) {
				return;
			}
			const parsed = JSON.parse(raw) as Record<string, IPersistedAgentUsageEntry>;
			if (!parsed || typeof parsed !== 'object') {
				return;
			}
			for (const [k, v] of Object.entries(parsed)) {
				if (v && typeof v.usedTokens === 'number' && v.usedTokens > 0 && !memoryUsageStore.has(k)) {
					setBoundedMemoryUsage(k, v);
				}
			}
		} catch {
			// Ignore malformed cache
		}
	}

	private persistToStorage(): void {
		scheduleSharedPersistStorage(this.storageService);
	}

	private scheduleNotify(): void {
		if (this.throttleTimer !== undefined) {
			return;
		}
		this.throttleTimer = setTimeout(() => {
			this.throttleTimer = undefined;
			if (!this._store.isDisposed) {
				this._onDidChange.fire();
			}
		}, 180);
	}

	resolveAgentUsage(params: {
		readonly projectId: string;
		readonly agentId: string;
		readonly engine: string;
		readonly model: string;
		readonly sessionStarted: boolean;
		readonly sessionResource?: string | null;
		readonly nativeSessionId?: string | null;
		readonly liveChatState?: 'idle' | 'working' | 'pending';
		readonly overrides?: AdeModelPricingOverrides;
		readonly allowColdHistoryProbe?: boolean;
	}): IAdeAgentContextUsage {
		const {
			projectId,
			agentId,
			engine,
			model,
			sessionStarted,
			sessionResource,
			nativeSessionId,
			liveChatState,
			overrides,
			allowColdHistoryProbe,
		} = params;

		const sessionUri = this.resolveSessionUri(sessionResource);
		const chatModel = sessionUri ? this.chatService?.getSession(sessionUri) : undefined;
		const hasLiveChatActivity = Boolean(chatModel && chatModel.getRequests().length > 0);

		if (!sessionStarted && !hasLiveChatActivity && liveChatState !== 'working') {
			const key = makeAgentKey(projectId, agentId);
			if (memoryUsageStore.has(key)) {
				memoryUsageStore.delete(key);
				this.persistToStorage();
			}
			if (chatModel && sessionUri) {
				this.ensureWatchingChatModel(sessionUri.toString(), chatModel);
			}
			return buildContextUsageSnapshot({
				usedTokens: 0,
				model,
				engine,
				overrides,
				isStreaming: false,
			});
		}

		const key = makeAgentKey(projectId, agentId);
		const currentSessionKey = (nativeSessionId ?? '').trim() || 'started';
		let stored = sessionStarted ? memoryUsageStore.get(key) : undefined;
		if (stored && stored.sessionKey !== 'started' && nativeSessionId && stored.sessionKey !== nativeSessionId.trim()) {
			memoryUsageStore.delete(key);
			stored = undefined;
		}

		let usedTokens = stored?.usedTokens ?? 0;
		let isEstimated = stored?.isEstimated ?? false;
		let isStreaming = liveChatState === 'working';
		let livePreview: IAdeCardLiveChatPreview | undefined;

		// Tier 2: Inspect live open/background ChatModel for real-time streaming output, tools, and token deltas
		if (chatModel && sessionUri) {
			this.ensureWatchingChatModel(sessionUri.toString(), chatModel);
			const fromModel = this.extractUsageFromChatModel(chatModel);
			livePreview = this.extractLivePreviewFromChatModel(chatModel);
			if (fromModel.inProgress || livePreview.isWorking) {
				isStreaming = true;
			}
			if (fromModel.exactTokens > 0) {
				usedTokens = fromModel.exactTokens;
				isEstimated = false;
			} else if (fromModel.estimatedTokens > 0) {
				if (usedTokens === 0 || isEstimated || fromModel.inProgress) {
					usedTokens = Math.max(usedTokens, fromModel.estimatedTokens);
					if (!stored || stored.isEstimated) {
						isEstimated = true;
					}
				}
			}
		} else if (allowColdHistoryProbe && usedTokens === 0 && sessionStarted && sessionUri && this.commandService && isStandaloneAgentSessionResource(sessionUri)) {
			// Tier 3: Cold-start lazy estimation from persisted session history (opt-in only; never eagerly probe cold sidebar rows)
			const probeKey = `${key}::${currentSessionKey}`;
			if (!this.coldStartProbedKeys.has(probeKey)) {
				this.coldStartProbedKeys.add(probeKey);
				void this.probeColdStartHistory(projectId, agentId, currentSessionKey, sessionUri);
			}
		}

		return buildContextUsageSnapshot({
			usedTokens,
			model,
			engine,
			overrides,
			isEstimated,
			isStreaming,
			inputTokens: stored?.inputTokens,
			outputTokens: stored?.outputTokens,
			cacheReadTokens: stored?.cacheReadTokens,
			cacheWriteTokens: stored?.cacheWriteTokens,
			updatedAt: stored?.updatedAt,
			livePreview,
		});
	}

	private resolveSessionUri(
		sessionResource?: string | null,
	): URI | undefined {
		if (sessionResource && sessionResource.trim()) {
			try {
				return URI.parse(sessionResource.trim());
			} catch {
				// Fall through
			}
		}
		return undefined;
	}

	private ensureWatchingChatModel(uriKey: string, model: IChatModel): void {
		const existing = this.watchedModels.get(uriKey);
		if (existing?.model === model) {
			return;
		}
		if (existing) {
			this.modelDisposables.delete(existing.sub);
			this.watchedModels.delete(uriKey);
		}
		const group = new DisposableStore();
		group.add(model.onDidChange(() => {
			this.scheduleNotify();
		}));
		if (typeof model.onDidDispose === 'function') {
			group.add(model.onDidDispose(() => {
				const cur = this.watchedModels.get(uriKey);
				if (cur?.model === model) {
					this.watchedModels.delete(uriKey);
					this.modelDisposables.delete(cur.sub);
				}
			}));
		}
		this.modelDisposables.add(group);
		this.watchedModels.set(uriKey, { model, sub: group });
	}

	private readonly completedReqCache = new WeakMap<object, { readonly charsTokens: number; readonly exactTokens: number }>();

	private extractUsageFromChatModel(model: IChatModel): {
		readonly exactTokens: number;
		readonly estimatedTokens: number;
		readonly inProgress: boolean;
	} {
		const requests = model.getRequests();
		if (requests.length === 0) {
			return { exactTokens: 0, estimatedTokens: 0, inProgress: false };
		}
		let exactTokens = 0;
		let totalCharsTokens = 1_150; // Base ADE system prompt + tool definitions baseline
		let inProgress = false;

		for (const req of requests) {
			const resp = req.response;
			const isReqComplete = Boolean(resp && resp.isComplete);
			if (isReqComplete) {
				const cached = this.completedReqCache.get(req);
				if (cached) {
					totalCharsTokens += cached.charsTokens;
					if (cached.exactTokens > 0) {
						exactTokens = cached.exactTokens;
					}
					continue;
				}
			}

			const promptText = req.message?.text ?? '';
			let reqCharsTokens = estimateTextTokens(promptText) + 18;
			let reqExactTokens = 0;
			if (resp) {
				if (!resp.isComplete) {
					inProgress = true;
				}
				const respText = typeof resp.response?.toString === 'function' ? resp.response.toString() : '';
				reqCharsTokens += estimateTextTokens(respText) + 24;
				const meta = resp.result?.metadata as Record<string, unknown> | undefined;
				const usageObj = (meta?.usage ?? (resp.result as unknown as { usage?: Record<string, unknown> } | undefined)?.usage) as Record<string, unknown> | undefined;
				if (usageObj && typeof usageObj === 'object') {
					const tot = Number(usageObj.totalTokens ?? usageObj.total_tokens ?? 0);
					const inp = Number(usageObj.promptTokens ?? usageObj.inputTokens ?? usageObj.input_tokens ?? 0);
					const out = Number(usageObj.completionTokens ?? usageObj.outputTokens ?? usageObj.output_tokens ?? 0);
					const cacheR = Number(usageObj.cacheReadTokens ?? usageObj.cache_read_input_tokens ?? 0);
					const cacheW = Number(usageObj.cacheWriteTokens ?? usageObj.cache_creation_input_tokens ?? 0);
					const resolved = tot > 0 ? tot : (inp + out + cacheR + cacheW);
					if (resolved > 0) {
						reqExactTokens = resolved;
					}
				}
			}

			totalCharsTokens += reqCharsTokens;
			if (reqExactTokens > 0) {
				exactTokens = reqExactTokens;
			}
			if (isReqComplete) {
				this.completedReqCache.set(req, { charsTokens: reqCharsTokens, exactTokens: reqExactTokens });
			}
		}
		return {
			exactTokens,
			estimatedTokens: requests.length > 0 ? totalCharsTokens : 0,
			inProgress,
		};
	}

	private extractLivePreviewFromChatModel(model: IChatModel): IAdeCardLiveChatPreview {
		const requests = model.getRequests();
		if (requests.length === 0) {
			return {
				isWorking: Boolean(model.requestInProgress?.get?.()),
				previewText: '',
				turnCount: 0,
				lastRole: 'none',
			};
		}

		const lastReq = requests[requests.length - 1];
		const lastUserPrompt = formatLiveCardPreviewText(lastReq.message?.text ?? '', false, 120);
		const resp = lastReq.response;
		const isWorking = Boolean(
			(resp && !resp.isComplete && !resp.isCanceled)
			|| model.requestInProgress?.get?.(),
		);

		let activeToolLabel: string | undefined;
		let rawRespText = '';

		if (resp?.response) {
			const parts = Array.isArray(resp.response.value) ? resp.response.value : [];
			// Scan backwards to find the most recent active tool invocation or progress indicator
			for (let i = parts.length - 1; i >= 0; i--) {
				const part = parts[i] as unknown as Record<string, unknown> | undefined;
				if (!part || typeof part !== 'object') {
					continue;
				}
				const kind = typeof part.kind === 'string' ? part.kind : '';
				if (kind === 'toolInvocation' || kind === 'toolInvocationSerialized') {
					const invocationMsg = extractMarkdownStringValue(part.invocationMessage).trim();
					const pastMsg = extractMarkdownStringValue(part.pastTenseMessage).trim();
					const toolId = typeof part.toolId === 'string' ? part.toolId.trim() : '';
					const label = (isWorking ? (invocationMsg || toolId || pastMsg) : (pastMsg || invocationMsg || toolId));
					if (label) {
						activeToolLabel = formatLiveCardPreviewText(label, false, 72);
						break;
					}
				} else if (kind === 'progressMessage' && isWorking) {
					const content = extractMarkdownStringValue(part.content).trim();
					if (content) {
						activeToolLabel = formatLiveCardPreviewText(content, false, 72);
						break;
					}
				}
			}

			if (typeof resp.response.toString === 'function') {
				rawRespText = resp.response.toString();
			}
			if (!rawRespText && parts.length > 0) {
				const mdChunks: string[] = [];
				for (const part of parts) {
					const rec = part as unknown as Record<string, unknown> | undefined;
					if (rec && (rec.kind === 'markdownContent' || rec.kind === 'markdownVuln')) {
						const txt = extractMarkdownStringValue(rec.content);
						if (txt) {
							mdChunks.push(txt);
						}
					}
				}
				rawRespText = mdChunks.join('\n');
			}
		}

		const formattedResp = formatLiveCardPreviewText(rawRespText, isWorking, 220);
		if (formattedResp) {
			return {
				isWorking,
				previewText: formattedResp,
				activeToolLabel: isWorking ? activeToolLabel : undefined,
				lastUserPrompt: lastUserPrompt || undefined,
				turnCount: requests.length,
				lastRole: 'assistant',
			};
		}
		if (activeToolLabel) {
			return {
				isWorking,
				previewText: activeToolLabel,
				activeToolLabel,
				lastUserPrompt: lastUserPrompt || undefined,
				turnCount: requests.length,
				lastRole: 'tool',
			};
		}
		if (lastUserPrompt) {
			return {
				isWorking,
				previewText: lastUserPrompt,
				lastUserPrompt,
				turnCount: requests.length,
				lastRole: 'user',
			};
		}
		return {
			isWorking,
			previewText: '',
			turnCount: requests.length,
			lastRole: 'none',
		};
	}

	private async probeColdStartHistory(
		projectId: string,
		agentId: string,
		sessionKey: string,
		sessionUri: URI,
	): Promise<void> {
		if (!this.commandService || this._store.isDisposed || !isStandaloneAgentSessionResource(sessionUri)) {
			return;
		}
		try {
			const raw = await this.commandService.executeCommand<readonly unknown[] | { readonly messages?: readonly unknown[] } | undefined>(EXT_AGENT_HISTORY_CMD, sessionUri);
			const items = Array.isArray(raw)
				? raw
				: (raw && typeof raw === 'object' && Array.isArray((raw as { readonly messages?: unknown }).messages)
					? (raw as { readonly messages: readonly unknown[] }).messages
					: undefined);
			if (this._store.isDisposed || !items || items.length === 0) {
				return;
			}
			const key = makeAgentKey(projectId, agentId);
			if (memoryUsageStore.has(key)) {
				return;
			}
			let tokens = 1_150;
			for (const entry of items) {
				if (!entry || typeof entry !== 'object') {
					continue;
				}
				const rec = entry as Record<string, unknown>;
				if (typeof rec.prompt === 'string') {
					tokens += estimateTextTokens(rec.prompt);
				}
				if (typeof rec.text === 'string') {
					tokens += estimateTextTokens(rec.text);
				}
				if (typeof rec.content === 'string') {
					tokens += estimateTextTokens(rec.content);
				}
				if (Array.isArray(rec.parts)) {
					for (const part of rec.parts) {
						if (part && typeof part === 'object' && typeof (part as Record<string, unknown>).value === 'string') {
							tokens += estimateTextTokens((part as Record<string, unknown>).value as string);
						}
					}
				}
			}
			if (tokens > 1_150) {
				setBoundedMemoryUsage(key, {
					sessionKey,
					usedTokens: tokens,
					isEstimated: true,
					updatedAt: Date.now(),
				});
				this.persistToStorage();
				this.scheduleNotify();
			}
		} catch {
			// Best-effort history estimation
		}
	}
}
