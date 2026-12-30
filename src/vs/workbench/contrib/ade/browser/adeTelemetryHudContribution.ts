/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { RunOnceScheduler } from '../../../../base/common/async.js';
import { Disposable, MutableDisposable } from '../../../../base/common/lifecycle.js';
import { isMacintosh } from '../../../../base/common/platform.js';
import { localize } from '../../../../nls.js';
import {
	getAdeDailyBilling,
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
import { IWorkbenchContribution, registerWorkbenchContribution2, WorkbenchPhase } from '../../../common/contributions.js';
import { IStatusbarEntry, IStatusbarEntryAccessor, IStatusbarService, StatusbarAlignment } from '../../../services/statusbar/browser/statusbar.js';
import { IChatSessionsService } from '../../chat/common/chatSessionsService.js';
import { AdeChatBillingContribution } from './adeChatBilling.js';
import { onDidUpdateAdeSessionUsage } from './adeContextUsageTracker.js';
import {
	AEXUS_COMPLETION_CHIME_CONFIG_KEY,
	AEXUS_MUTE_ALL_AUDIO_CONFIG_KEY,
	AEXUS_NEXT_PENDING_SESSION_COMMAND_ID,
	AEXUS_TOGGLE_COMPLETION_CHIME_COMMAND_ID,
	pendingSessions,
} from './adeOmniJump.js';

export const ADE_TELEMETRY_HUD_CONTRIB_ID = 'workbench.contrib.adeTelemetryHud';
export const ADE_TELEMETRY_STATUS_ID = 'aexus.ade.telemetryHud';
export const ADE_PENDING_WORK_STATUS_ID = 'aexus.ade.pendingWorkPill';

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
	readonly unpricedTurns?: number;
	readonly estimatedTurns?: number;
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
	const amount = formatFinOpsUsd(snapshot.todaySpendUsd, { estimated: !!snapshot.estimatedTurns, compact: true });
	const spend = snapshot.unpricedTurns
		? snapshot.todaySpendUsd > 0 ? localize('adePartialTotal', "{0} (partial)", amount) : localize('adeUnknownTotal', "Rate unavailable")
		: amount;
	const cachePart = snapshot.cacheSavedUsd > 0
		? ` (Cache saved ${formatFinOpsUsd(snapshot.cacheSavedUsd)})`
		: '';
	const parts: string[] = [`Today ${spend}${cachePart}`];

	if (snapshot.unrecognizedModels && snapshot.unrecognizedModels.length > 0) {
		parts.push(localize('adeTelemetryUnrecognizedModelPill', "Unrecognized model"));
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

	private hostTelemetry: { readonly hostLabel?: string; readonly gpuUtilPct?: number; readonly rttMs?: number } = {};

	constructor(
		@IStatusbarService private readonly statusbarService: IStatusbarService,
		@IChatSessionsService sessions: IChatSessionsService,
		@IConfigurationService private readonly configurationService: IConfigurationService,
		@IAdeCloudHostBackendService private readonly cloudHostService: IAdeCloudHostBackendService,
	) {
		super();

		const midnight = this._register(new RunOnceScheduler(() => {
			this.updateStatusBar();
			scheduleMidnight();
		}, 0));
		const scheduleMidnight = () => midnight.schedule(new Date().setHours(24, 0, 0, 0) - Date.now());
		scheduleMidnight();

		this._register(sessions.onDidChangeSessionItems(() => this.updateStatusBar()));
		this._register(onDidUpdateAdeSessionUsage(() => this.updateStatusBar()));
		this._register(onDidUpdateAdeBilling(() => this.updateStatusBar()));
		this._register(this.configurationService.onDidChangeConfiguration(e => {
			if (
				e.affectsConfiguration(AEXUS_MUTE_ALL_AUDIO_CONFIG_KEY)
				|| e.affectsConfiguration(AEXUS_COMPLETION_CHIME_CONFIG_KEY)
				|| e.affectsConfiguration(ADE_MODEL_PRICING_OVERRIDES_CONFIG_KEY)
			) {
				this.updateStatusBar();
			}
		}));
		if (this.cloudHostService && typeof this.cloudHostService.onDidChangeHosts === 'function') {
			this._register(this.cloudHostService.onDidChangeHosts(() => {
				void this.refreshHostTelemetry();
			}));
		}

		this.updateStatusBar();
		void this.refreshHostTelemetry();
	}

	private getPricingOverrides(): AdeModelPricingOverrides | undefined {
		return this.configurationService.getValue<AdeModelPricingOverrides>(ADE_MODEL_PRICING_OVERRIDES_CONFIG_KEY);
	}

	private async refreshHostTelemetry(): Promise<void> {
		if (!this.cloudHostService || this._store.isDisposed) {
			return;
		}
		try {
			const hosts = await this.cloudHostService.listHosts();
			if (this._store.isDisposed) {
				return;
			}
			this.hostTelemetry = selectPrimaryHostTelemetry(hosts);
			this.updateStatusBar();
		} catch {
			// Ignore transient IPC errors
		}
	}

	private getUnrecognizedModels(): string[] {
		const overrides = this.getPricingOverrides();
		const found = new Set<string>();
		for (const model of getAdeDailyBilling().unrecognizedModels) {
			const resolved = resolveModelTokenPricingRate(model, undefined, overrides);
			if (!resolved.recognized && resolved.unrecognizedModel) {
				found.add(resolved.unrecognizedModel);
			}
		}
		return Array.from(found);
	}

	updateStatusBar(): void {
		const pendingCount = pendingSessions.size;
		const allAudioMuted = this.configurationService.getValue<boolean>(AEXUS_MUTE_ALL_AUDIO_CONFIG_KEY) !== false;
		const chimeMuted = allAudioMuted
			|| this.configurationService.getValue<boolean>(AEXUS_COMPLETION_CHIME_CONFIG_KEY) !== true;
		const unrecognizedModels = this.getUnrecognizedModels();
		const daily = getAdeDailyBilling();

		const snapshot: IAdeTelemetryHudSnapshot = {
			todaySpendUsd: daily.totalCostUsd,
			unpricedTurns: daily.unpricedTurns,
			estimatedTurns: daily.estimatedTurns,
			cacheSavedUsd: daily.cacheSavedUsd,
			hostLabel: this.hostTelemetry.hostLabel,
			gpuUtilPct: this.hostTelemetry.gpuUtilPct,
			rttMs: this.hostTelemetry.rttMs,
			pendingCount,
			chimeMuted,
			unrecognizedModels,
		};

		const hudText = formatTelemetryHudPillText(snapshot);
		const baseTooltip = allAudioMuted
			? localize('adeTelemetryHudAllAudioMutedTooltip', "Aexus Telemetry HUD — All audio muted (aexus.ade.muteAllAudio)")
			: localize(
				'adeTelemetryHudTooltip',
				"Aexus Telemetry HUD — Click to {0} completion chime",
				chimeMuted ? 'unmute' : 'mute',
			);
		const hudTooltip = [
			baseTooltip,
			daily.estimatedTurns ? localize('adeEstimatedTurnCount', "Estimated cost for {0} turn(s)", daily.estimatedTurns) : undefined,
			daily.unpricedTurns ? localize('adeUnpricedTurnCount', "The total excludes {0} turn(s) with unavailable prices.", daily.unpricedTurns) : undefined,
			unrecognizedModels.length ? localize('adeTelemetryUnrecognizedModelTip', "Unrecognized model(s): {0} (configure in aexus.ade.finOps.modelPricingOverrides)", unrecognizedModels.join(', ')) : undefined,
		].filter(Boolean).join('\n');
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
			const shortcutLabel = isMacintosh ? 'Cmd+Alt+U' : 'Ctrl+Alt+U';
			const pendingProps: IStatusbarEntry = {
				name: localize('adePendingWorkName', "Aexus Pending Work"),
				text: pendingText,
				ariaLabel: pendingText,
				tooltip: localize('adePendingWorkTooltip', "Click to jump to next pending agent session ({0})", shortcutLabel),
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
	registerWorkbenchContribution2(AdeChatBillingContribution.ID, AdeChatBillingContribution, WorkbenchPhase.BlockRestore);
	registerWorkbenchContribution2(AdeTelemetryHudContribution.ID, AdeTelemetryHudContribution, WorkbenchPhase.AfterRestored);
}
