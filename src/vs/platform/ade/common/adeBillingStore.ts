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

export const ADE_SESSION_BILLING_STORAGE_KEY = 'aexus.ade.sessionBilling.v2';
export const ADE_DAILY_BILLING_STORAGE_KEY = 'aexus.ade.dailyBilling.v2';
const MAX_PERSISTED_BILLING_SESSIONS = 512;
const MAX_COMMITTED_TURN_IDS_PER_SESSION = 64;

export interface IAdeTurnBillingUsage {
	readonly inputTokens?: number;
	readonly outputTokens?: number;
	readonly cacheReadTokens?: number;
	readonly cacheWriteTokens?: number;
	readonly totalTokens?: number;
	readonly cacheWrite1hTokens?: number;
	readonly cacheWrite12hTokens?: number;
	readonly steps?: readonly IAdeTurnBillingUsage[];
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
	readonly unpricedTurns: number;
	readonly estimatedTurns: number;
	readonly lastTurnPriced: boolean;
	readonly lastTurnEstimated: boolean;
	readonly lastTurnModels: readonly string[];
	readonly sourceUrl?: string;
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
	readonly unpricedTurns: number;
	readonly estimatedTurns: number;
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
	unpricedTurns: number;
	estimatedTurns: number;
	lastTurnPriced: boolean;
	lastTurnModels: readonly string[];
	sourceUrl?: string;
	pendingTurn?: IPendingTurnBilling;
}

type IPersistedSessionBillingEntry = Omit<IInternalSessionBillingEntry, 'pendingTurn'>;

interface DailySubtotal {
	cost: number;
	saved: number;
	count: number;
	estimated: number;
	unpriced: number;
	unknown: string[];
	updatedAt: number;
}

const _onDidUpdateAdeBilling = new Emitter<IAdeBillingUpdateEvent>();
export const onDidUpdateAdeBilling: Event<IAdeBillingUpdateEvent> = _onDidUpdateAdeBilling.event;

const sessionEntries = new Map<string, IInternalSessionBillingEntry>();
const agentKeyToSessionKey = new Map<string, string>();
let dailyDate = '';
const dailySessions = new Map<string, DailySubtotal>();

function roundUsd(amount: number): number {
	const safe = Number.isFinite(amount) && amount > 0 ? amount : 0;
	return Math.round(safe * 1e12) / 1e12;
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

function ensureDailyBucket(nowMs: number): void {
	const date = getLocalBillingDateKey(nowMs);
	if (!dailyDate || date > dailyDate) {
		dailyDate = date;
		dailySessions.clear();
	}
}

function toSummary(entry: IInternalSessionBillingEntry): IAdeSessionBillingSummary {
	const p = entry.pendingTurn;
	const turnCount = entry.turnCount + (p ? 1 : 0);
	const unpricedTurns = entry.unpricedTurns + (p && !entry.lastTurnPriced ? 1 : 0);
	const totalCostUsd = roundUsd(entry.committedCostUsd + (p?.costUsd ?? 0));
	return {
		sessionKey: entry.sessionKey,
		totalCostUsd,
		committedCostUsd: roundUsd(entry.committedCostUsd),
		lastTurnCostUsd: roundUsd(p ? p.costUsd : entry.lastTurnCostUsd),
		cacheSavedUsd: roundUsd(entry.committedCacheSavedUsd + (p?.cacheSavedUsd ?? 0)),
		totalInputTokens: entry.committedInputTokens + (p?.inputTokens ?? 0),
		totalOutputTokens: entry.committedOutputTokens + (p?.outputTokens ?? 0),
		totalCacheReadTokens: entry.committedCacheReadTokens + (p?.cacheReadTokens ?? 0),
		totalCacheWriteTokens: entry.committedCacheWriteTokens + (p?.cacheWriteTokens ?? 0),
		latestContextTokens: p && p.contextTokens > 0 ? p.contextTokens : entry.latestContextTokens,
		contextWindowTokens: entry.contextWindowTokens,
		turnCount,
		model: entry.model,
		engineId: entry.engineId,
		rate: entry.rate,
		costSource: entry.costSource,
		recognized: turnCount > unpricedTurns || totalCostUsd > 0,
		isLocalFree: entry.isLocalFree && !entry.committedCostUsd && !entry.unpricedTurns && !p?.costUsd,
		isEstimated: entry.estimatedTurns > 0 || !!p?.estimated,
		estimatedTurns: entry.estimatedTurns + (p?.estimated ? 1 : 0),
		unpricedTurns,
		lastTurnPriced: entry.lastTurnPriced,
		lastTurnEstimated: p?.estimated ?? entry.isEstimated,
		lastTurnModels: entry.lastTurnModels,
		sourceUrl: entry.sourceUrl,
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
	let changed = false;
	if (sessionRaw) {
		try {
			const sessions = JSON.parse(sessionRaw) as Record<string, IPersistedSessionBillingEntry>;
			for (const [key, saved] of Object.entries(sessions)) {
				const current = sessionEntries.get(key);
				if (!key || saved?.sessionKey !== key || !Array.isArray(saved.committedTurnIds)
					|| (current && current.turnCount >= saved.turnCount)) {
					continue;
				}
				sessionEntries.set(key, { ...saved, pendingTurn: current?.pendingTurn });
				if (saved.agentKey) { agentKeyToSessionKey.set(saved.agentKey, key); }
				changed = true;
			}
		} catch { /* Ignore malformed local state. */ }
	}

	ensureDailyBucket(nowMs);
	if (dailyRaw) {
		try {
			const saved = JSON.parse(dailyRaw) as { dateKey: string; sessions: Record<string, DailySubtotal> };
			if (saved.dateKey === dailyDate) {
				for (const [key, subtotal] of Object.entries(saved.sessions)) {
					if (subtotal?.count > (dailySessions.get(key)?.count ?? 0) && Array.isArray(subtotal.unknown)) {
						dailySessions.set(key, subtotal);
						changed = true;
					}
				}
			}
		} catch { /* Ignore malformed local state. */ }
	}
	if (changed) { _onDidUpdateAdeBilling.fire({ sessionKey: '', isInterim: false }); }
}

export function serializeAdeSessionBilling(): string {
	const sessions = [...sessionEntries.values()]
		.filter(entry => entry.turnCount > 0)
		.sort((a, b) => b.updatedAt - a.updatedAt || a.sessionKey.localeCompare(b.sessionKey))
		.slice(0, MAX_PERSISTED_BILLING_SESSIONS);
	return JSON.stringify(Object.fromEntries(sessions.map(entry => [entry.sessionKey, { ...entry, pendingTurn: undefined }])));
}

export function serializeAdeDailyBilling(nowMs: number = Date.now()): string {
	ensureDailyBucket(nowMs);
	return JSON.stringify({ dateKey: dailyDate, sessions: Object.fromEntries([...dailySessions].sort(([a], [b]) => a.localeCompare(b))) });
}

// A turn can make several API calls. Long-context pricing and model changes
// apply to each call separately, even when the chat displays a single answer.
function priceAdeTurn(input: IAdeTurnBillingRecordInput, usage: IAdeTurnBillingUsage) {
	const model = usage.model || input.model;
	const steps = usage.steps?.length ? usage.steps : [usage];
	const models = new Set<string>();
	let cost = 0;
	let saved = 0;
	let estimated = !!usage.estimated;
	let unpriced = false;
	let unknown: string | undefined;
	let last;
	for (const step of steps) {
		const actual = step.model || model;
		if (actual) { models.add(actual); }
		const counts = normalizeNonCachedInputTokens({
			...step, inputTokens: safeInt(step.inputTokens), outputTokens: safeInt(step.outputTokens),
			model: actual, engineId: input.engineId,
		});
		const estimate = estimateTokenCostUsd({
			...counts, cacheWrite1hTokens: step.cacheWrite1hTokens, cacheWrite12hTokens: step.cacheWrite12hTokens,
			model: actual, engineId: input.engineId, overrides: input.overrides, nowMs: input.nowMs,
		});
		last = estimate;
		if (!estimate.recognized || !counts.totalTokens) {
			unpriced = true;
			unknown ??= estimate.unrecognizedModel;
			continue;
		}
		estimated ||= !!step.estimated;
		cost += estimate.costUsd;
		saved += counts.cacheReadTokens * Math.max(0, estimate.rate.inputPerMillion - estimate.rate.cacheReadPerMillion) / 1e6;
	}
	return { cost: roundUsd(cost), saved: roundUsd(saved), models: [...models], estimated, unpriced, unknown, last: last! };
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
	if (!contextTokens && !usage.steps?.length && !usage.costUsd) { return undefined; }
	const bill = priceAdeTurn(input, usage);
	const est = bill.last;
	const turnCostUsd = bill.cost;
	const turnCacheSavedUsd = bill.saved;
	const isEstimated = bill.estimated;
	const unrecognizedModel = bill.unknown;
	const recognized = !bill.unpriced;
	const isLocalFree = recognized && est.isLocalFree && !turnCostUsd;
	const costSource = !recognized ? 'unrecognized' : isLocalFree ? 'local_free' : est.source === 'override' ? 'override' : 'catalog';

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
			unpricedTurns: 0,
			estimatedTurns: 0,
			lastTurnPriced: recognized,
			lastTurnModels: bill.models,
		};
		sessionEntries.set(sessionKey, entry);
	}

	if (agentKey) {
		entry.agentKey = agentKey;
		agentKeyToSessionKey.set(agentKey, sessionKey);
	}
	const turnId = input.turnId?.trim();
	if (turnId && entry.committedTurnIds.includes(turnId)) { return toSummary(entry); }
	entry.model = bill.models.at(-1) ?? effectiveModel;
	entry.lastTurnPriced = recognized;
	entry.lastTurnModels = bill.models;
	entry.sourceUrl = est.sourceUrl;
	entry.engineId = engineId ?? entry.engineId;
	entry.contextWindowTokens = contextWindowTokens;
	entry.rate = est.recognized ? est.rate : undefined;
	entry.costSource = costSource;
	entry.recognized = recognized;
	entry.isLocalFree = isLocalFree;
	entry.unrecognizedModel = unrecognizedModel;
	entry.updatedAt = nowMs;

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
		entry.pendingTurn = undefined;
		if (isEstimated && (recognized || turnCostUsd > 0)) { entry.estimatedTurns++; }
		if (!recognized) { entry.unpricedTurns++; }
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

		ensureDailyBucket(nowMs);
		if (dailyDate !== getLocalBillingDateKey(nowMs)) {
			// A request that started yesterday can finish after today's first turn.
			_onDidUpdateAdeBilling.fire({ sessionKey, projectId: input.projectId, agentId: input.agentId, isInterim: false });
			return toSummary(entry);
		}
		let subtotal = dailySessions.get(sessionKey);
		if (!subtotal) {
			subtotal = { cost: 0, saved: 0, count: 0, estimated: 0, unpriced: 0, unknown: [], updatedAt: nowMs };
			dailySessions.set(sessionKey, subtotal);
		}
		subtotal.cost = roundUsd(subtotal.cost + turnCostUsd);
		subtotal.saved = roundUsd(subtotal.saved + turnCacheSavedUsd);
		subtotal.count++;
		subtotal.updatedAt = nowMs;
		if (isEstimated && (recognized || turnCostUsd > 0)) { subtotal.estimated++; }
		if (!recognized) { subtotal.unpriced++; }
		if (unrecognizedModel && !subtotal.unknown.includes(unrecognizedModel)) { subtotal.unknown.push(unrecognizedModel); }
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
	ensureDailyBucket(nowMs);
	let cost = 0, saved = 0, turnCount = 0, updatedAt = 0, unpricedTurns = 0, estimatedTurns = 0;
	const unrecognizedModels = new Set<string>();
	for (const item of dailySessions.values()) {
		cost += item.cost;
		saved += item.saved;
		turnCount += item.count;
		unpricedTurns += item.unpriced;
		estimatedTurns += item.estimated;
		updatedAt = Math.max(updatedAt, item.updatedAt);
		for (const id of item.unknown) { unrecognizedModels.add(id); }
	}
	for (const entry of sessionEntries.values()) {
		if (entry.pendingTurn && getLocalBillingDateKey(entry.updatedAt) === dailyDate) {
			cost += entry.pendingTurn.costUsd;
			saved += entry.pendingTurn.cacheSavedUsd;
		}
	}
	return {
		dateKey: dailyDate, totalCostUsd: roundUsd(cost), cacheSavedUsd: roundUsd(saved),
		turnCount, unpricedTurns, estimatedTurns, updatedAt, unrecognizedModels: [...unrecognizedModels],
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
	dailyDate = '';
	dailySessions.clear();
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
