/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { Disposable, MutableDisposable } from '../../../../base/common/lifecycle.js';
import { localize } from '../../../../nls.js';
import {
	ADE_DAILY_BILLING_STORAGE_KEY,
	ADE_SESSION_BILLING_STORAGE_KEY,
	getAdeDailyBilling,
	hydrateAdeBillingFromStorage,
	onDidUpdateAdeBilling,
} from '../../../../platform/ade/common/adeBillingStore.js';
import { IAdeCloudHost, IAdeCloudHostBackendService } from '../../../../platform/ade/common/adeCloudHosts.js';
import {
	ADE_MODEL_PRICING_OVERRIDES_CONFIG_KEY,
	AdeModelPricingOverrides,
	estimateTokenCostUsd,
	formatFinOpsUsd,
	resolveModelTokenPricingRate,
} from '../../../../platform/ade/common/adeModelPricing.js';
import { IConfigurationService } from '../../../../platform/configuration/common/configuration.js';
import { IStorageService, StorageScope } from '../../../../platform/storage/common/storage.js';
import { IWorkbenchContribution, registerWorkbenchContribution2, WorkbenchPhase } from '../../../common/contributions.js';
import { IStatusbarEntry, IStatusbarEntryAccessor, IStatusbarService, StatusbarAlignment } from '../../../services/statusbar/browser/statusbar.js';
import { IAdeProjectsService } from '../common/ade.js';
import { onDidUpdateAdeSessionUsage } from './adeContextUsageTracker.js';
import {
	AEXUS_COMPLETION_CHIME_CONFIG_KEY,
	AEXUS_NEXT_PENDING_SESSION_COMMAND_ID,
	AEXUS_TOGGLE_COMPLETION_CHIME_COMMAND_ID,
	playSoftCompletionChime,
} from './adeOmniJump.js';

export const ADE_TELEMETRY_HUD_CONTRIB_ID = 'workbench.contrib.adeTelemetryHud';
export const ADE_TELEMETRY_STATUS_ID = 'aexus.ade.telemetryHud';
export const ADE_PENDING_WORK_STATUS_ID = 'aexus.ade.pendingWorkPill';
const HOST_TELEMETRY_REFRESH_MS = 15_000;

export interface IAgentFinOpsCalculationInput {
	readonly model?: string;
	readonly engineId?: string;
	readonly reasoningEffort?: string;
	readonly overrides?: AdeModelPricingOverrides;
	readonly inputTokens?: number;
	readonly outputTokens?: number;
	readonly cacheReadTokens?: number;
	readonly cacheWriteTokens?: number;
}

export interface IAgentFinOpsMetrics {
	readonly costUsd: number;
	readonly cacheSavedUsd: number;
	readonly cacheHitPct: number;
	readonly recognized: boolean;
	readonly unrecognizedModel?: string;
}

/**
 * Computes spend, prompt-cache dollar savings, and cache hit ratio using the canonical
 * `estimateTokenCostUsd` pricing engine in `adeModelPricing.ts`.
 */
export function computeAgentFinOpsMetrics(input: IAgentFinOpsCalculationInput): IAgentFinOpsMetrics {
	const inputTokens = Math.max(0, Number.isFinite(input.inputTokens ?? 0) ? (input.inputTokens ?? 0) : 0);
	const outputTokens = Math.max(0, Number.isFinite(input.outputTokens ?? 0) ? (input.outputTokens ?? 0) : 0);
	const cacheReadTokens = Math.max(0, Number.isFinite(input.cacheReadTokens ?? 0) ? (input.cacheReadTokens ?? 0) : 0);
	const cacheWriteTokens = Math.max(0, Number.isFinite(input.cacheWriteTokens ?? 0) ? (input.cacheWriteTokens ?? 0) : 0);

	const actual = estimateTokenCostUsd({
		model: input.model,
		engineId: input.engineId,
		reasoningEffort: input.reasoningEffort,
		overrides: input.overrides,
		inputTokens,
		outputTokens,
		cacheReadTokens,
		cacheWriteTokens,
	});

	let cacheSavedUsd = 0;
	if (actual.recognized && !actual.isLocalFree && cacheReadTokens > 0) {
		const uncachedBaseline = estimateTokenCostUsd({
			model: input.model,
			engineId: input.engineId,
			reasoningEffort: input.reasoningEffort,
			overrides: input.overrides,
			inputTokens: inputTokens + cacheReadTokens,
			outputTokens,
			cacheReadTokens: 0,
			cacheWriteTokens,
		});
		cacheSavedUsd = Math.max(0, Math.round((uncachedBaseline.costUsd - actual.costUsd) * 1_000_000) / 1_000_000);
	}

	const denom = inputTokens + cacheReadTokens;
	const cacheHitPct = denom > 0 ? Math.min(100, Math.round((cacheReadTokens / denom) * 100)) : 0;

	return {
		costUsd: actual.costUsd,
		cacheSavedUsd,
		cacheHitPct,
		recognized: actual.recognized,
		unrecognizedModel: actual.unrecognizedModel,
	};
}

export interface IAdeTelemetryHudSnapshot {
	readonly todaySpendUsd: number;
	readonly cacheSavedUsd: number;
	readonly hostLabel?: string;
	readonly gpuUtilPct?: number;
	readonly rttMs?: number;
	readonly pendingCount: number;
	readonly chimeMuted: boolean;
	readonly unrecognizedModels?: readonly string[];
}

/**
 * Formats the zero-noise Telemetry HUD status bar pill:
 * `Today $X.XX (Cache saved $Y.YY) · 无法识别该模型 · Host GPU% · RTT`
 */
export function formatTelemetryHudPillText(snapshot: IAdeTelemetryHudSnapshot): string {
	const spend = formatFinOpsUsd(snapshot.todaySpendUsd);
	const cachePart = snapshot.cacheSavedUsd > 0
		? ` (Cache saved ${formatFinOpsUsd(snapshot.cacheSavedUsd)})`
		: '';
	const parts: string[] = [`Today ${spend}${cachePart}`];

	if (snapshot.unrecognizedModels && snapshot.unrecognizedModels.length > 0) {
		parts.push('无法识别该模型');
	}
	if (typeof snapshot.gpuUtilPct === 'number' && Number.isFinite(snapshot.gpuUtilPct)) {
		const hostPrefix = snapshot.hostLabel ? `${snapshot.hostLabel} ` : '';
		parts.push(`${hostPrefix}GPU ${Math.round(snapshot.gpuUtilPct)}%`);
	}
	if (typeof snapshot.rttMs === 'number' && Number.isFinite(snapshot.rttMs) && snapshot.rttMs >= 0) {
		parts.push(`${Math.round(snapshot.rttMs)}ms`);
	}
	const chimeIcon = snapshot.chimeMuted ? '$(mute)' : '$(unmute)';
	return `${chimeIcon} ${parts.join(' · ')}`;
}

/**
 * Formats the clickable pending-work amber breathing pill: `● N pending`.
 */
export function formatPendingWorkPillText(pendingCount: number): string {
	const count = Math.max(0, Math.floor(pendingCount));
	if (count === 0) {
		return '';
	}
	return `● ${count} pending`;
}

/**
 * Picks the most relevant cloud host telemetry snapshot (preferring hosts with GPU stats or lowest RTT).
 */
export function selectPrimaryHostTelemetry(hosts: readonly IAdeCloudHost[]): {
	readonly hostLabel?: string;
	readonly gpuUtilPct?: number;
	readonly rttMs?: number;
} {
	let best: IAdeCloudHost | undefined;
	for (const h of hosts) {
		const st = h.lastTestStatus;
		if (!st) {
			continue;
		}
		const hasGpu = typeof st.gpuUtilPct === 'number' && Number.isFinite(st.gpuUtilPct);
		const hasRtt = typeof st.latencyMs === 'number' && Number.isFinite(st.latencyMs);
		if (!hasGpu && !hasRtt) {
			continue;
		}
		if (!best) {
			best = h;
			continue;
		}
		const bestHasGpu = typeof best.lastTestStatus?.gpuUtilPct === 'number';
		if (hasGpu && !bestHasGpu) {
			best = h;
		}
	}
	if (!best?.lastTestStatus) {
		return {};
	}
	return {
		hostLabel: best.name || best.alias,
		gpuUtilPct: best.lastTestStatus.gpuUtilPct,
		rttMs: best.lastTestStatus.latencyMs,
	};
}

/**
 * Telemetry Status Bar HUD Contribution:
 * - Zero-noise FinOps + Prompt Cache Savings + Host GPU% + RTT pill.
 * - Clickable pending-work amber breathing pill (`● N pending`) wired to `aexus.nextPendingSession`.
 * - Muteable Web Audio completion chime control (`aexus.ade.toggleCompletionChime`).
 */
export class AdeTelemetryHudContribution extends Disposable implements IWorkbenchContribution {
	static readonly ID = ADE_TELEMETRY_HUD_CONTRIB_ID;

	private readonly hudEntry = this._register(new MutableDisposable<IStatusbarEntryAccessor>());
	private readonly pendingEntry = this._register(new MutableDisposable<IStatusbarEntryAccessor>());

	private todaySpendUsd = 0;
	private todayCacheSavedUsd = 0;
	private readonly recordedUnrecognizedModels = new Set<string>();
	private hostTelemetry: { readonly hostLabel?: string; readonly gpuUtilPct?: number; readonly rttMs?: number } = {};
	private hostRefreshTimer: ReturnType<typeof setInterval> | undefined;

	constructor(
		@IStatusbarService private readonly statusbarService: IStatusbarService,
		@IAdeProjectsService private readonly projectsService: IAdeProjectsService,
		@IConfigurationService private readonly configurationService: IConfigurationService,
		@IAdeCloudHostBackendService private readonly cloudHostService: IAdeCloudHostBackendService,
		@IStorageService storageService: IStorageService,
	) {
		super();

		if (storageService) {
			hydrateAdeBillingFromStorage(
				storageService.get(ADE_SESSION_BILLING_STORAGE_KEY, StorageScope.APPLICATION),
				storageService.get(ADE_DAILY_BILLING_STORAGE_KEY, StorageScope.APPLICATION),
			);
		}

		this._register(this.projectsService.onDidChange(() => this.updateStatusBar()));
		this._register(onDidUpdateAdeSessionUsage(() => this.updateStatusBar()));
		this._register(onDidUpdateAdeBilling(() => this.updateStatusBar()));
		this._register(this.configurationService.onDidChangeConfiguration(e => {
			if (
				e.affectsConfiguration(AEXUS_COMPLETION_CHIME_CONFIG_KEY)
				|| e.affectsConfiguration(ADE_MODEL_PRICING_OVERRIDES_CONFIG_KEY)
			) {
				this.updateStatusBar();
			}
		}));

		this.updateStatusBar();
		void this.refreshHostTelemetry();
		this.hostRefreshTimer = setInterval(() => {
			void this.refreshHostTelemetry();
		}, HOST_TELEMETRY_REFRESH_MS);
	}

	private getPricingOverrides(): AdeModelPricingOverrides | undefined {
		return this.configurationService.getValue<AdeModelPricingOverrides>(ADE_MODEL_PRICING_OVERRIDES_CONFIG_KEY);
	}

	recordTurnFinOps(input: IAgentFinOpsCalculationInput): IAgentFinOpsMetrics {
		const overrides = input.overrides ?? this.getPricingOverrides();
		const metrics = computeAgentFinOpsMetrics({ ...input, overrides });
		if (!metrics.recognized && metrics.unrecognizedModel) {
			this.recordedUnrecognizedModels.add(metrics.unrecognizedModel);
		}
		this.todaySpendUsd += metrics.costUsd;
		this.todayCacheSavedUsd += metrics.cacheSavedUsd;
		this.updateStatusBar();
		return metrics;
	}

	triggerCompletionChimeIfEnabled(): boolean {
		const muted = this.configurationService.getValue<boolean>(AEXUS_COMPLETION_CHIME_CONFIG_KEY) === false;
		if (muted) {
			return false;
		}
		return playSoftCompletionChime();
	}

	private async refreshHostTelemetry(): Promise<void> {
		if (!this.cloudHostService) {
			return;
		}
		try {
			const hosts = await this.cloudHostService.listHosts();
			this.hostTelemetry = selectPrimaryHostTelemetry(hosts);
			this.updateStatusBar();
		} catch {
			// Ignore transient IPC errors
		}
	}

	private getPendingCount(): number {
		let count = 0;
		for (const agent of this.projectsService.agents) {
			if (agent.status === 'pending' || agent.unread) {
				count++;
			}
		}
		return count;
	}

	private getUnrecognizedModels(): string[] {
		const overrides = this.getPricingOverrides();
		const found = new Set<string>();
		for (const agent of this.projectsService.agents) {
			const model = (agent.model ?? '').trim();
			if (!model) {
				continue;
			}
			const resolved = resolveModelTokenPricingRate(model, agent.engine, overrides, agent.effort);
			if (!resolved.recognized && resolved.unrecognizedModel) {
				found.add(resolved.unrecognizedModel);
			}
		}
		for (const model of this.recordedUnrecognizedModels) {
			const resolved = resolveModelTokenPricingRate(model, undefined, overrides);
			if (!resolved.recognized && resolved.unrecognizedModel) {
				found.add(resolved.unrecognizedModel);
			}
		}
		for (const model of getAdeDailyBilling().unrecognizedModels) {
			const resolved = resolveModelTokenPricingRate(model, undefined, overrides);
			if (!resolved.recognized && resolved.unrecognizedModel) {
				found.add(resolved.unrecognizedModel);
			}
		}
		return Array.from(found);
	}

	updateStatusBar(): void {
		const pendingCount = this.getPendingCount();
		const chimeMuted = this.configurationService.getValue<boolean>(AEXUS_COMPLETION_CHIME_CONFIG_KEY) === false;
		const unrecognizedModels = this.getUnrecognizedModels();
		const daily = getAdeDailyBilling();

		const snapshot: IAdeTelemetryHudSnapshot = {
			todaySpendUsd: this.todaySpendUsd + daily.totalCostUsd,
			cacheSavedUsd: this.todayCacheSavedUsd + daily.cacheSavedUsd,
			hostLabel: this.hostTelemetry.hostLabel,
			gpuUtilPct: this.hostTelemetry.gpuUtilPct,
			rttMs: this.hostTelemetry.rttMs,
			pendingCount,
			chimeMuted,
			unrecognizedModels,
		};

		const hudText = formatTelemetryHudPillText(snapshot);
		const baseTooltip = localize(
			'adeTelemetryHudTooltip',
			"Aexus Telemetry HUD — Click to {0} completion chime",
			chimeMuted ? 'unmute' : 'mute',
		);
		const hudTooltip = unrecognizedModels.length > 0
			? `${baseTooltip}\n无法识别该模型: ${unrecognizedModels.join(', ')}\n(可在 adeModelPricing.ts 或设置 aexus.ade.finOps.modelPricingOverrides 中补充规则)`
			: baseTooltip;
		const hudProps: IStatusbarEntry = {
			name: localize('adeTelemetryHudName', "Aexus Telemetry HUD"),
			text: hudText,
			ariaLabel: hudText,
			tooltip: hudTooltip,
			command: AEXUS_TOGGLE_COMPLETION_CHIME_COMMAND_ID,
		};
		if (this.hudEntry.value) {
			this.hudEntry.value.update(hudProps);
		} else {
			this.hudEntry.value = this.statusbarService.addEntry(hudProps, ADE_TELEMETRY_STATUS_ID, StatusbarAlignment.RIGHT, 100);
		}

		if (pendingCount > 0) {
			const pendingText = formatPendingWorkPillText(pendingCount);
			const pendingProps: IStatusbarEntry = {
				name: localize('adePendingWorkName', "Aexus Pending Work"),
				text: pendingText,
				ariaLabel: pendingText,
				tooltip: localize('adePendingWorkTooltip', "Click to jump to next pending agent session (Cmd+Alt+U)"),
				command: AEXUS_NEXT_PENDING_SESSION_COMMAND_ID,
				kind: 'warning',
			};
			if (this.pendingEntry.value) {
				this.pendingEntry.value.update(pendingProps);
			} else {
				this.pendingEntry.value = this.statusbarService.addEntry(pendingProps, ADE_PENDING_WORK_STATUS_ID, StatusbarAlignment.RIGHT, 101);
			}
		} else {
			this.pendingEntry.clear();
		}
	}

	override dispose(): void {
		if (this.hostRefreshTimer !== undefined) {
			clearInterval(this.hostRefreshTimer);
			this.hostRefreshTimer = undefined;
		}
		super.dispose();
	}
}

let telemetryHudRegistered = false;

/**
 * Clean 1-line registration hook for `ade.contribution.ts`.
 */
export function registerAdeTelemetryHudContribution(): void {
	if (telemetryHudRegistered) {
		return;
	}
	telemetryHudRegistered = true;
	registerWorkbenchContribution2(AdeTelemetryHudContribution.ID, AdeTelemetryHudContribution, WorkbenchPhase.AfterRestored);
}
