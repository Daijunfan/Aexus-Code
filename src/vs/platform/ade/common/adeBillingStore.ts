/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { Emitter, Event } from '../../../base/common/event.js';
import {
	AdeModelPricingOverrides,
	estimateTokenCostUsd,
	formatFinOpsUsd,
	IModelTokenPricingRate,
	normalizeNonCachedInputTokens,
	resolveModelContextWindowTokens,
} from './adeModelPricing.js';

export const ADE_SESSION_BILLING_STORAGE_KEY = 'aexus.ade.sessionBilling.v1';
export const ADE_DAILY_BILLING_STORAGE_KEY = 'aexus.ade.dailyBilling.v1';
const MAX_PERSISTED_BILLING_SESSIONS = 512;
const MAX_COMMITTED_TURN_IDS_PER_SESSION = 64;

export interface IAdeTurnBillingUsage {
	readonly inputTokens?: number;
	readonly outputTokens?: number;
	readonly cacheReadTokens?: number;
	readonly cacheWriteTokens?: number;
	readonly totalTokens?: number;
	readonly costUsd?: number;
	readonly estimated?: boolean;
	readonly model?: string;
}

export interface IAdeTurnBillingRecordInput {
	readonly sessionResource?: string;
	readonly projectId?: string;
	readonly agentId?: string;
	readonly nativeSessionId?: string | null;
	readonly engineId?: string;
	readonly model?: string;
	readonly reasoningEffort?: string;
	readonly turnId?: string;
	readonly isInterim?: boolean;
	readonly usage?: IAdeTurnBillingUsage;
	readonly overrides?: AdeModelPricingOverrides;
	readonly nowMs?: number;
}

export interface IAdeSessionBillingSummary {
	readonly sessionKey: string;
	readonly totalCostUsd: number;
	readonly committedCostUsd: number;
	readonly lastTurnCostUsd: number;
	readonly cacheSavedUsd: number;
	readonly totalInputTokens: number;
	readonly totalOutputTokens: number;
	readonly totalCacheReadTokens: number;
	readonly totalCacheWriteTokens: number;
	readonly latestContextTokens: number;
	readonly contextWindowTokens: number;
	readonly turnCount: number;
	readonly model?: string;
	readonly engineId?: string;
	readonly rate?: IModelTokenPricingRate;
	readonly costSource: 'provider' | 'catalog' | 'override' | 'local_free' | 'unrecognized';
	readonly recognized: boolean;
	readonly isLocalFree: boolean;
	readonly isEstimated: boolean;
	readonly isStreaming: boolean;
	readonly unrecognizedModel?: string;
	readonly updatedAt: number;
}

export interface IAdeDailyBillingSummary {
	readonly dateKey: string;
	readonly totalCostUsd: number;
	readonly cacheSavedUsd: number;
	readonly turnCount: number;
	readonly unrecognizedModels: readonly string[];
	readonly updatedAt: number;
}

export interface IAdeBillingUpdateEvent {
	readonly sessionKey: string;
	readonly projectId?: string;
	readonly agentId?: string;
	readonly isInterim: boolean;
}

interface IPendingTurnBilling {
	readonly turnId?: string;
	readonly costUsd: number;
	readonly cacheSavedUsd: number;
	readonly inputTokens: number;
	readonly outputTokens: number;
	readonly cacheReadTokens: number;
	readonly cacheWriteTokens: number;
	readonly contextTokens: number;
	readonly estimated: boolean;
}

interface IInternalSessionBillingEntry {
	sessionKey: string;
	agentKey?: string;
	committedCostUsd: number;
	lastTurnCostUsd: number;
	committedCacheSavedUsd: number;
	committedInputTokens: number;
	committedOutputTokens: number;
	committedCacheReadTokens: number;
	committedCacheWriteTokens: number;
	latestContextTokens: number;
	contextWindowTokens: number;
	turnCount: number;
	model?: string;
	engineId?: string;
	rate?: IModelTokenPricingRate;
	costSource: IAdeSessionBillingSummary['costSource'];
	recognized: boolean;
	isLocalFree: boolean;
	isEstimated: boolean;
	unrecognizedModel?: string;
	updatedAt: number;
	committedTurnIds: string[];
	pendingTurn?: IPendingTurnBilling;
}

interface IPersistedSessionBillingEntry {
	readonly sessionKey: string;
	readonly agentKey?: string;
	readonly committedCostUsd: number;
	readonly lastTurnCostUsd: number;
	readonly committedCacheSavedUsd: number;
	readonly committedInputTokens: number;
	readonly committedOutputTokens: number;
	readonly committedCacheReadTokens: number;
	readonly committedCacheWriteTokens: number;
	readonly latestContextTokens: number;
	readonly contextWindowTokens: number;
	readonly turnCount: number;
	readonly model?: string;
	readonly engineId?: string;
	readonly costSource: IAdeSessionBillingSummary['costSource'];
	readonly recognized: boolean;
	readonly isLocalFree: boolean;
	readonly isEstimated: boolean;
	readonly unrecognizedModel?: string;
	readonly updatedAt: number;
}

interface IPersistedDailyBilling {
	dateKey: string;
	committedCostUsd: number;
	committedCacheSavedUsd: number;
	turnCount: number;
	unrecognizedModels: string[];
	updatedAt: number;
}

const _onDidUpdateAdeBilling = new Emitter<IAdeBillingUpdateEvent>();
export const onDidUpdateAdeBilling: Event<IAdeBillingUpdateEvent> = _onDidUpdateAdeBilling.event;

const sessionEntries = new Map<string, IInternalSessionBillingEntry>();
const agentKeyToSessionKey = new Map<string, string>();
let dailyState: IPersistedDailyBilling = {
	dateKey: '',
	committedCostUsd: 0,
	committedCacheSavedUsd: 0,
	turnCount: 0,
	unrecognizedModels: [],
	updatedAt: 0,
};

function roundUsd(amount: number): number {
	const safe = Number.isFinite(amount) && amount > 0 ? amount : 0;
	return Math.round(safe * 1_000_000) / 1_000_000;
}

function safeInt(value: unknown): number {
	const n = Number(value ?? 0);
	return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
}

export function normalizeBillingSessionKey(raw: string | undefined): string {
	return (raw ?? '').trim();
}

export function makeBillingAgentKey(projectId: string | undefined, agentId: string | undefined): string | undefined {
	const p = (projectId ?? '').trim();
	const a = (agentId ?? '').trim();
	return p && a ? `${p}::${a}` : undefined;
}

export function getLocalBillingDateKey(nowMs: number = Date.now()): string {
	const d = new Date(nowMs);
	const y = d.getFullYear();
	const m = String(d.getMonth() + 1).padStart(2, '0');
	const day = String(d.getDate()).padStart(2, '0');
	return `${y}-${m}-${day}`;
}

function ensureDailyBucket(nowMs: number): IPersistedDailyBilling {
	const today = getLocalBillingDateKey(nowMs);
	if (dailyState.dateKey !== today) {
		dailyState = {
			dateKey: today,
			committedCostUsd: 0,
			committedCacheSavedUsd: 0,
			turnCount: 0,
			unrecognizedModels: [],
			updatedAt: nowMs,
		};
	}
	return dailyState;
}

function toSummary(entry: IInternalSessionBillingEntry): IAdeSessionBillingSummary {
	const p = entry.pendingTurn;
	return {
		sessionKey: entry.sessionKey,
		totalCostUsd: roundUsd(entry.committedCostUsd + (p?.costUsd ?? 0)),
		committedCostUsd: roundUsd(entry.committedCostUsd),
		lastTurnCostUsd: roundUsd(p ? p.costUsd : entry.lastTurnCostUsd),
		cacheSavedUsd: roundUsd(entry.committedCacheSavedUsd + (p?.cacheSavedUsd ?? 0)),
		totalInputTokens: entry.committedInputTokens + (p?.inputTokens ?? 0),
		totalOutputTokens: entry.committedOutputTokens + (p?.outputTokens ?? 0),
		totalCacheReadTokens: entry.committedCacheReadTokens + (p?.cacheReadTokens ?? 0),
		totalCacheWriteTokens: entry.committedCacheWriteTokens + (p?.cacheWriteTokens ?? 0),
		latestContextTokens: p && p.contextTokens > 0 ? p.contextTokens : entry.latestContextTokens,
		contextWindowTokens: entry.contextWindowTokens,
		turnCount: entry.turnCount + (p ? 1 : 0),
		model: entry.model,
		engineId: entry.engineId,
		rate: entry.rate,
		costSource: entry.costSource,
		recognized: entry.recognized,
		isLocalFree: entry.isLocalFree,
		isEstimated: p ? p.estimated : entry.isEstimated,
		isStreaming: Boolean(p),
		unrecognizedModel: entry.unrecognizedModel,
		updatedAt: entry.updatedAt,
	};
}

export function hydrateAdeBillingFromStorage(
	sessionRaw: string | undefined,
	dailyRaw: string | undefined,
	nowMs: number = Date.now(),
): void {
	if (sessionRaw) {
		try {
			const parsed = JSON.parse(sessionRaw) as Record<string, IPersistedSessionBillingEntry>;
			if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
				for (const [k, raw] of Object.entries(parsed)) {
					if (!k || !raw || typeof raw !== 'object' || sessionEntries.has(k)) {
						continue;
					}
					const entry: IInternalSessionBillingEntry = {
						sessionKey: raw.sessionKey || k,
						agentKey: raw.agentKey,
						committedCostUsd: roundUsd(raw.committedCostUsd),
						lastTurnCostUsd: roundUsd(raw.lastTurnCostUsd),
						committedCacheSavedUsd: roundUsd(raw.committedCacheSavedUsd),
						committedInputTokens: safeInt(raw.committedInputTokens),
						committedOutputTokens: safeInt(raw.committedOutputTokens),
						committedCacheReadTokens: safeInt(raw.committedCacheReadTokens),
						committedCacheWriteTokens: safeInt(raw.committedCacheWriteTokens),
						latestContextTokens: safeInt(raw.latestContextTokens),
						contextWindowTokens: Math.max(4_096, safeInt(raw.contextWindowTokens) || 200_000),
						turnCount: safeInt(raw.turnCount),
						model: typeof raw.model === 'string' && raw.model.trim() ? raw.model.trim() : undefined,
						engineId: typeof raw.engineId === 'string' && raw.engineId.trim() ? raw.engineId.trim() : undefined,
						costSource: raw.costSource ?? 'catalog',
						recognized: raw.recognized !== false,
						isLocalFree: Boolean(raw.isLocalFree),
						isEstimated: Boolean(raw.isEstimated),
						unrecognizedModel: typeof raw.unrecognizedModel === 'string' ? raw.unrecognizedModel : undefined,
						updatedAt: typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt) ? raw.updatedAt : 0,
						committedTurnIds: [],
					};
					sessionEntries.set(entry.sessionKey, entry);
					if (entry.agentKey) {
						agentKeyToSessionKey.set(entry.agentKey, entry.sessionKey);
					}
				}
			}
		} catch {
			// Ignore malformed storage payload
		}
	}

	if (dailyRaw) {
		try {
			const parsed = JSON.parse(dailyRaw) as Partial<IPersistedDailyBilling>;
			const today = getLocalBillingDateKey(nowMs);
			if (parsed && typeof parsed === 'object' && parsed.dateKey === today) {
				const bucket = ensureDailyBucket(nowMs);
				bucket.committedCostUsd = Math.max(bucket.committedCostUsd, roundUsd(parsed.committedCostUsd ?? 0));
				bucket.committedCacheSavedUsd = Math.max(bucket.committedCacheSavedUsd, roundUsd(parsed.committedCacheSavedUsd ?? 0));
				bucket.turnCount = Math.max(bucket.turnCount, safeInt(parsed.turnCount));
				if (Array.isArray(parsed.unrecognizedModels)) {
					for (const m of parsed.unrecognizedModels) {
						if (typeof m === 'string' && m.trim() && !bucket.unrecognizedModels.includes(m.trim())) {
							bucket.unrecognizedModels.push(m.trim());
						}
					}
				}
				bucket.updatedAt = Math.max(bucket.updatedAt, typeof parsed.updatedAt === 'number' ? parsed.updatedAt : 0);
			}
		} catch {
			// Ignore malformed storage payload
		}
	}
}

export function serializeAdeSessionBilling(): string {
	const sorted = [...sessionEntries.values()]
		.sort((a, b) => b.updatedAt - a.updatedAt)
		.slice(0, MAX_PERSISTED_BILLING_SESSIONS);
	const out: Record<string, IPersistedSessionBillingEntry> = {};
	for (const entry of sorted) {
		out[entry.sessionKey] = {
			sessionKey: entry.sessionKey,
			...(entry.agentKey ? { agentKey: entry.agentKey } : {}),
			committedCostUsd: roundUsd(entry.committedCostUsd),
			lastTurnCostUsd: roundUsd(entry.lastTurnCostUsd),
			committedCacheSavedUsd: roundUsd(entry.committedCacheSavedUsd),
			committedInputTokens: entry.committedInputTokens,
			committedOutputTokens: entry.committedOutputTokens,
			committedCacheReadTokens: entry.committedCacheReadTokens,
			committedCacheWriteTokens: entry.committedCacheWriteTokens,
			latestContextTokens: entry.latestContextTokens,
			contextWindowTokens: entry.contextWindowTokens,
			turnCount: entry.turnCount,
			...(entry.model ? { model: entry.model } : {}),
			...(entry.engineId ? { engineId: entry.engineId } : {}),
			costSource: entry.costSource,
			recognized: entry.recognized,
			isLocalFree: entry.isLocalFree,
			isEstimated: entry.isEstimated,
			...(entry.unrecognizedModel ? { unrecognizedModel: entry.unrecognizedModel } : {}),
			updatedAt: entry.updatedAt,
		};
	}
	return JSON.stringify(out);
}

export function serializeAdeDailyBilling(nowMs: number = Date.now()): string {
	const bucket = ensureDailyBucket(nowMs);
	return JSON.stringify({
		dateKey: bucket.dateKey,
		committedCostUsd: roundUsd(bucket.committedCostUsd),
		committedCacheSavedUsd: roundUsd(bucket.committedCacheSavedUsd),
		turnCount: bucket.turnCount,
		unrecognizedModels: bucket.unrecognizedModels,
		updatedAt: bucket.updatedAt,
	});
}

export function recordAdeTurnBilling(input: IAdeTurnBillingRecordInput): IAdeSessionBillingSummary | undefined {
	const usage = input.usage;
	if (!usage) {
		return undefined;
	}
	const agentKey = makeBillingAgentKey(input.projectId, input.agentId);
	const sessionKey = normalizeBillingSessionKey(input.sessionResource) || (agentKey ? `ade-agent://${agentKey}` : '');
	if (!sessionKey) {
		return undefined;
	}

	const nowMs = input.nowMs ?? Date.now();
	const rawInput = safeInt(usage.inputTokens);
	const outputTokens = safeInt(usage.outputTokens);
	const cacheReadTokens = safeInt(usage.cacheReadTokens);
	const cacheWriteTokens = safeInt(usage.cacheWriteTokens);
	const reportedTotal = safeInt(usage.totalTokens);
	const effectiveModel = (usage.model ?? input.model ?? '').trim() || undefined;
	const engineId = (input.engineId ?? '').trim() || undefined;

	const normalized = normalizeNonCachedInputTokens({
		inputTokens: rawInput,
		outputTokens,
		cacheReadTokens,
		cacheWriteTokens,
		totalTokens: reportedTotal,
		model: effectiveModel,
		engineId,
	});
	const contextTokens = normalized.totalTokens;
	const providerCostUsd = typeof usage.costUsd === 'number' && Number.isFinite(usage.costUsd) && usage.costUsd > 0
		? roundUsd(usage.costUsd)
		: undefined;

	if (contextTokens <= 0 && providerCostUsd === undefined) {
		return undefined;
	}

	const est = estimateTokenCostUsd({
		inputTokens: normalized.inputTokens,
		outputTokens: normalized.outputTokens,
		cacheReadTokens: normalized.cacheReadTokens,
		cacheWriteTokens: normalized.cacheWriteTokens,
		totalTokens: contextTokens,
		model: effectiveModel,
		engineId,
		reasoningEffort: input.reasoningEffort,
		overrides: input.overrides,
	});

	let turnCostUsd = est.costUsd;
	let costSource: IAdeSessionBillingSummary['costSource'] = est.isLocalFree
		? 'local_free'
		: (!est.recognized
			? 'unrecognized'
			: (est.source === 'override' ? 'override' : 'catalog'));
	let recognized = est.recognized;
	let isLocalFree = est.isLocalFree;
	let isEstimated = Boolean(usage.estimated) || est.estimated;
	let unrecognizedModel = !est.recognized ? est.unrecognizedModel : undefined;

	if (providerCostUsd !== undefined) {
		turnCostUsd = providerCostUsd;
		costSource = 'provider';
		recognized = true;
		isLocalFree = false;
		isEstimated = Boolean(usage.estimated);
		unrecognizedModel = undefined;
	}

	let turnCacheSavedUsd = 0;
	if (est.recognized && !est.isLocalFree && normalized.cacheReadTokens > 0) {
		const uncached = estimateTokenCostUsd({
			inputTokens: normalized.inputTokens + normalized.cacheReadTokens,
			outputTokens: normalized.outputTokens,
			cacheReadTokens: 0,
			cacheWriteTokens: normalized.cacheWriteTokens,
			model: effectiveModel,
			engineId,
			reasoningEffort: input.reasoningEffort,
			overrides: input.overrides,
		});
		turnCacheSavedUsd = roundUsd(Math.max(0, uncached.costUsd - est.costUsd));
	}

	const contextWindowTokens = resolveModelContextWindowTokens(effectiveModel, engineId, input.overrides);

	let entry = sessionEntries.get(sessionKey);
	if (!entry && agentKey) {
		const mappedKey = agentKeyToSessionKey.get(agentKey);
		if (mappedKey) {
			entry = sessionEntries.get(mappedKey);
			if (entry && mappedKey !== sessionKey) {
				sessionEntries.delete(mappedKey);
				entry.sessionKey = sessionKey;
				sessionEntries.set(sessionKey, entry);
			}
		}
	}
	if (!entry) {
		entry = {
			sessionKey,
			agentKey,
			committedCostUsd: 0,
			lastTurnCostUsd: 0,
			committedCacheSavedUsd: 0,
			committedInputTokens: 0,
			committedOutputTokens: 0,
			committedCacheReadTokens: 0,
			committedCacheWriteTokens: 0,
			latestContextTokens: 0,
			contextWindowTokens,
			turnCount: 0,
			model: effectiveModel,
			engineId,
			rate: est.recognized ? est.rate : undefined,
			costSource,
			recognized,
			isLocalFree,
			isEstimated,
			unrecognizedModel,
			updatedAt: nowMs,
			committedTurnIds: [],
		};
		sessionEntries.set(sessionKey, entry);
	}

	if (agentKey) {
		entry.agentKey = agentKey;
		agentKeyToSessionKey.set(agentKey, sessionKey);
	}
	entry.model = effectiveModel ?? entry.model;
	entry.engineId = engineId ?? entry.engineId;
	entry.contextWindowTokens = contextWindowTokens;
	entry.rate = est.recognized ? est.rate : entry.rate;
	entry.costSource = costSource;
	entry.recognized = recognized;
	entry.isLocalFree = isLocalFree;
	entry.unrecognizedModel = unrecognizedModel;
	entry.updatedAt = nowMs;

	const turnId = (input.turnId ?? '').trim() || undefined;
	if (input.isInterim) {
		entry.pendingTurn = {
			turnId,
			costUsd: turnCostUsd,
			cacheSavedUsd: turnCacheSavedUsd,
			inputTokens: normalized.inputTokens,
			outputTokens: normalized.outputTokens,
			cacheReadTokens: normalized.cacheReadTokens,
			cacheWriteTokens: normalized.cacheWriteTokens,
			contextTokens,
			estimated: isEstimated,
		};
	} else {
		if (turnId && entry.committedTurnIds.includes(turnId)) {
			// Idempotent replay: clear any stale pending turn without double-billing.
			if (entry.pendingTurn?.turnId === turnId) {
				entry.pendingTurn = undefined;
			}
			return toSummary(entry);
		}
		entry.pendingTurn = undefined;
		entry.committedCostUsd = roundUsd(entry.committedCostUsd + turnCostUsd);
		entry.lastTurnCostUsd = turnCostUsd;
		entry.committedCacheSavedUsd = roundUsd(entry.committedCacheSavedUsd + turnCacheSavedUsd);
		entry.committedInputTokens += normalized.inputTokens;
		entry.committedOutputTokens += normalized.outputTokens;
		entry.committedCacheReadTokens += normalized.cacheReadTokens;
		entry.committedCacheWriteTokens += normalized.cacheWriteTokens;
		entry.latestContextTokens = contextTokens > 0 ? contextTokens : entry.latestContextTokens;
		entry.turnCount += 1;
		entry.isEstimated = isEstimated;
		if (turnId) {
			entry.committedTurnIds.push(turnId);
			if (entry.committedTurnIds.length > MAX_COMMITTED_TURN_IDS_PER_SESSION) {
				entry.committedTurnIds.splice(0, entry.committedTurnIds.length - MAX_COMMITTED_TURN_IDS_PER_SESSION);
			}
		}

		const bucket = ensureDailyBucket(nowMs);
		bucket.committedCostUsd = roundUsd(bucket.committedCostUsd + turnCostUsd);
		bucket.committedCacheSavedUsd = roundUsd(bucket.committedCacheSavedUsd + turnCacheSavedUsd);
		bucket.turnCount += 1;
		bucket.updatedAt = nowMs;
		if (unrecognizedModel && !bucket.unrecognizedModels.includes(unrecognizedModel)) {
			bucket.unrecognizedModels.push(unrecognizedModel);
		}
	}

	_onDidUpdateAdeBilling.fire({
		sessionKey,
		projectId: input.projectId,
		agentId: input.agentId,
		isInterim: Boolean(input.isInterim),
	});

	return toSummary(entry);
}

export function getAdeSessionBilling(sessionKey: string | undefined): IAdeSessionBillingSummary | undefined {
	const norm = normalizeBillingSessionKey(sessionKey);
	if (!norm) {
		return undefined;
	}
	const entry = sessionEntries.get(norm);
	return entry ? toSummary(entry) : undefined;
}

export function getAdeAgentBilling(
	projectId: string | undefined,
	agentId: string | undefined,
	sessionResource?: string | null,
): IAdeSessionBillingSummary | undefined {
	const normRes = normalizeBillingSessionKey(sessionResource ?? undefined);
	if (normRes) {
		const byRes = sessionEntries.get(normRes);
		if (byRes) {
			return toSummary(byRes);
		}
	}
	const agentKey = makeBillingAgentKey(projectId, agentId);
	if (agentKey) {
		const mapped = agentKeyToSessionKey.get(agentKey);
		if (mapped) {
			const entry = sessionEntries.get(mapped);
			if (entry) {
				return toSummary(entry);
			}
		}
		const fallback = sessionEntries.get(`ade-agent://${agentKey}`);
		if (fallback) {
			return toSummary(fallback);
		}
	}
	return undefined;
}

export function getAdeDailyBilling(nowMs: number = Date.now()): IAdeDailyBillingSummary {
	const bucket = ensureDailyBucket(nowMs);
	let pendingCost = 0;
	let pendingCacheSaved = 0;
	for (const entry of sessionEntries.values()) {
		if (entry.pendingTurn) {
			pendingCost += entry.pendingTurn.costUsd;
			pendingCacheSaved += entry.pendingTurn.cacheSavedUsd;
		}
	}
	return {
		dateKey: bucket.dateKey,
		totalCostUsd: roundUsd(bucket.committedCostUsd + pendingCost),
		cacheSavedUsd: roundUsd(bucket.committedCacheSavedUsd + pendingCacheSaved),
		turnCount: bucket.turnCount,
		unrecognizedModels: [...bucket.unrecognizedModels],
		updatedAt: bucket.updatedAt,
	};
}

export function clearAdeSessionBilling(sessionKey?: string, projectId?: string, agentId?: string): void {
	const norm = normalizeBillingSessionKey(sessionKey);
	const agentKey = makeBillingAgentKey(projectId, agentId);
	let removedKey: string | undefined;
	if (norm && sessionEntries.delete(norm)) {
		removedKey = norm;
	}
	if (agentKey) {
		const mapped = agentKeyToSessionKey.get(agentKey);
		if (mapped) {
			sessionEntries.delete(mapped);
			removedKey ??= mapped;
		}
		agentKeyToSessionKey.delete(agentKey);
		if (sessionEntries.delete(`ade-agent://${agentKey}`)) {
			removedKey ??= `ade-agent://${agentKey}`;
		}
	}
	if (removedKey) {
		_onDidUpdateAdeBilling.fire({ sessionKey: removedKey, projectId, agentId, isInterim: false });
	}
}

export function resetAdeBillingStoreForTests(): void {
	sessionEntries.clear();
	agentKeyToSessionKey.clear();
	dailyState = {
		dateKey: '',
		committedCostUsd: 0,
		committedCacheSavedUsd: 0,
		turnCount: 0,
		unrecognizedModels: [],
		updatedAt: 0,
	};
}

/**
 * Formats a compact USD billing label suitable for displaying right next to Context usage:
 * - `$0.00` when 0
 * - `$0.004` for sub-cent non-zero costs
 * - `$0.14` / `$1.28` for >= $0.01
 */
export function formatCompactBillingUsd(costUsd: number): string {
	return formatFinOpsUsd(costUsd, { compact: true });
}
