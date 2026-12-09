/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import './media/chatContextUsageWidget.css';
import * as dom from '../../../../../../base/browser/dom.js';
import { EventType, addDisposableListener } from '../../../../../../base/browser/dom.js';
import { StandardKeyboardEvent } from '../../../../../../base/browser/keyboardEvent.js';
import { KeyCode } from '../../../../../../base/common/keyCodes.js';
import { Disposable, DisposableStore, MutableDisposable } from '../../../../../../base/common/lifecycle.js';
import { URI } from '../../../../../../base/common/uri.js';
import { localize } from '../../../../../../nls.js';
import {
	getAdeDailyBilling,
	getAdeSessionBilling,
	IAdeSessionBillingSummary,
	onDidUpdateAdeBilling,
} from '../../../../../../platform/ade/common/adeBillingStore.js';
import {
	ADE_MODEL_PRICING_OVERRIDES_CONFIG_KEY,
	AdeModelPricingOverrides,
	estimateTokenCostUsd,
	formatFinOpsUsd,
	resolveModelContextWindowTokens,
	resolveModelTokenPricingRate,
} from '../../../../../../platform/ade/common/adeModelPricing.js';
import { IConfigurationService } from '../../../../../../platform/configuration/common/configuration.js';
import { IHoverService } from '../../../../../../platform/hover/browser/hover.js';
import { IChatRequestModel } from '../../../common/model/chatModel.js';

const $ = dom.$;
const SVG_NS = 'http://www.w3.org/2000/svg';

function createDollarCoinSvg(sizePx = 13): SVGSVGElement {
	const svg = document.createElementNS(SVG_NS, 'svg');
	svg.setAttribute('viewBox', '0 0 16 16');
	svg.setAttribute('width', String(sizePx));
	svg.setAttribute('height', String(sizePx));
	svg.setAttribute('fill', 'none');
	svg.setAttribute('aria-hidden', 'true');
	svg.setAttribute('focusable', 'false');

	const circle = document.createElementNS(SVG_NS, 'circle');
	circle.setAttribute('cx', '8');
	circle.setAttribute('cy', '8');
	circle.setAttribute('r', '6.25');
	circle.setAttribute('stroke', 'currentColor');
	circle.setAttribute('stroke-width', '1.35');
	svg.appendChild(circle);

	const stem = document.createElementNS(SVG_NS, 'path');
	stem.setAttribute('d', 'M8 4.1V11.9');
	stem.setAttribute('stroke', 'currentColor');
	stem.setAttribute('stroke-width', '1.25');
	stem.setAttribute('stroke-linecap', 'round');
	svg.appendChild(stem);

	const sCurve = document.createElementNS(SVG_NS, 'path');
	sCurve.setAttribute('d', 'M10.1 6.1C10.1 5.35 9.18 4.9 8 4.9C6.82 4.9 5.95 5.42 5.95 6.2C5.95 7.05 6.9 7.38 8 7.65C9.15 7.92 10.15 8.3 10.15 9.25C10.15 10.15 9.22 10.7 8 10.7C6.75 10.7 5.9 10.18 5.9 9.38');
	sCurve.setAttribute('stroke', 'currentColor');
	sCurve.setAttribute('stroke-width', '1.25');
	sCurve.setAttribute('stroke-linecap', 'round');
	svg.appendChild(sCurve);

	return svg;
}

function formatCompactCount(n: number): string {
	const safe = Math.max(0, Math.round(Number.isFinite(n) ? n : 0));
	if (safe >= 1_000_000) {
		return `${(safe / 1_000_000).toFixed(2).replace(/\.?0+$/, '')}M`;
	}
	if (safe >= 1_000) {
		return `${(safe / 1_000).toFixed(safe >= 100_000 ? 0 : 1).replace(/\.0$/, '')}K`;
	}
	return safe.toLocaleString();
}

export interface IAdeMetadataUsageSnapshot {
	readonly inputTokens?: number;
	readonly outputTokens?: number;
	readonly cacheReadTokens?: number;
	readonly cacheWriteTokens?: number;
	readonly totalTokens?: number;
	readonly model?: string;
	readonly engineId?: string;
	readonly reasoningEffort?: string;
}

export function extractAexusUsageFromRequest(request: IChatRequestModel | undefined): IAdeMetadataUsageSnapshot | undefined {
	const meta = request?.response?.result?.metadata as Record<string, unknown> | undefined;
	const aexusUsage = meta?.aexusUsage;
	if (!aexusUsage || typeof aexusUsage !== 'object') {
		return undefined;
	}
	return aexusUsage as IAdeMetadataUsageSnapshot;
}

/**
 * Compact USD cost indicator placed directly beside {@link ChatContextUsageWidget}
 * in the chat composer toolbar. Displays a dollar-coin icon and real-time cumulative
 * session cost in USD with a rich hover breakdown.
 */
export class ChatBillingUsdWidget extends Disposable {

	readonly domNode: HTMLElement;

	private readonly valueLabel: HTMLElement;
	private readonly _responseListener = this._register(new MutableDisposable());
	private readonly _hoverDisposable = this._register(new MutableDisposable<DisposableStore>());

	private _sessionResource: URI | undefined;
	private _lastRequest: IChatRequestModel | undefined;
	private _lastSummary: IAdeSessionBillingSummary | undefined;
	private _lastDisplayText = '';

	private static readonly _HOVER_ID = 'chat.billingUsd';

	constructor(
		@IHoverService private readonly hoverService: IHoverService,
		@IConfigurationService private readonly configurationService: IConfigurationService,
	) {
		super();

		this.domNode = $('.chat-billing-usd-widget', {
			tabindex: '0',
			role: 'button',
			'data-aexus-usd-billing': 'true',
			'aria-label': localize('chatBillingUsdAria', "Session cost in USD"),
		});
		this.domNode.style.display = 'none';

		const iconEl = append(this.domNode, $('span.usd-icon', { 'aria-hidden': 'true' }));
		iconEl.appendChild(createDollarCoinSvg(13));
		this.valueLabel = append(this.domNode, $('span.usd-value', {}, '$0.00'));

		this._register(onDidUpdateAdeBilling(() => {
			this.refresh();
		}));

		this._register(this.configurationService.onDidChangeConfiguration(e => {
			if (e.affectsConfiguration(ADE_MODEL_PRICING_OVERRIDES_CONFIG_KEY)) {
				this.refresh();
			}
		}));

		this.setupHover();
	}

	update(sessionResource: URI | undefined, lastRequest: IChatRequestModel | undefined): void {
		this._sessionResource = sessionResource;
		this._lastRequest = lastRequest;
		this._responseListener.clear();
		if (lastRequest?.response) {
			this._responseListener.value = lastRequest.response.onDidChange(() => {
				this.refresh();
			});
		}
		this.refresh();
	}

	private getOverrides(): AdeModelPricingOverrides | undefined {
		return this.configurationService.getValue<AdeModelPricingOverrides>(ADE_MODEL_PRICING_OVERRIDES_CONFIG_KEY);
	}

	private resolveBillingSummary(): IAdeSessionBillingSummary | undefined {
		const sessionKey = this._sessionResource?.toString();
		if (sessionKey) {
			const stored = getAdeSessionBilling(sessionKey);
			if (stored) {
				return stored;
			}
		}

		const metaUsage = extractAexusUsageFromRequest(this._lastRequest);
		const respUsage = this._lastRequest?.response?.usage;
		if (!metaUsage && !respUsage) {
			return undefined;
		}
		const overrides = this.getOverrides();
		const model = metaUsage?.model || this._lastRequest?.modelId;
		const engineId = metaUsage?.engineId || this._sessionResource?.scheme;
		const inputTokens = Math.max(0, Number(metaUsage?.inputTokens ?? respUsage?.promptTokens ?? 0) || 0);
		const outputTokens = Math.max(0, Number(metaUsage?.outputTokens ?? respUsage?.completionTokens ?? 0) || 0);
		const cacheReadTokens = Math.max(0, Number(metaUsage?.cacheReadTokens ?? 0) || 0);
		const cacheWriteTokens = Math.max(0, Number(metaUsage?.cacheWriteTokens ?? 0) || 0);
		const totalTokens = Math.max(0, Number(metaUsage?.totalTokens ?? 0) || (inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens));
		if (totalTokens <= 0) {
			return undefined;
		}

		const est = estimateTokenCostUsd({
			model,
			engineId,
			reasoningEffort: metaUsage?.reasoningEffort,
			overrides,
			inputTokens,
			outputTokens,
			cacheReadTokens,
			cacheWriteTokens,
			totalTokens,
		});
		let cacheSavedUsd = 0;
		if (est.recognized && !est.isLocalFree && cacheReadTokens > 0) {
			const uncached = estimateTokenCostUsd({
				model,
				engineId,
				reasoningEffort: metaUsage?.reasoningEffort,
				overrides,
				inputTokens: inputTokens + cacheReadTokens,
				outputTokens,
				cacheReadTokens: 0,
				cacheWriteTokens,
			});
			cacheSavedUsd = Math.max(0, Math.round((uncached.costUsd - est.costUsd) * 1_000_000) / 1_000_000);
		}
		return {
			sessionKey: sessionKey ?? 'ephemeral',
			engineId,
			model,
			rate: est.rate,
			costSource: !est.recognized ? 'unrecognized' : (est.isLocalFree ? 'local_free' : 'catalog'),
			totalCostUsd: est.costUsd,
			committedCostUsd: est.costUsd,
			lastTurnCostUsd: est.costUsd,
			cacheSavedUsd,
			totalInputTokens: inputTokens,
			totalOutputTokens: outputTokens,
			totalCacheReadTokens: cacheReadTokens,
			totalCacheWriteTokens: cacheWriteTokens,
			latestContextTokens: totalTokens,
			contextWindowTokens: resolveModelContextWindowTokens(model, engineId, overrides),
			turnCount: 1,
			recognized: est.recognized,
			isLocalFree: est.isLocalFree,
			isEstimated: est.estimated,
			isStreaming: false,
			unrecognizedModel: est.unrecognizedModel,
			updatedAt: Date.now(),
		};
	}

	private refresh(): void {
		const isAexusSession = Boolean(this._sessionResource?.scheme?.startsWith('aexus-'));
		const summary = this.resolveBillingSummary();
		this._lastSummary = summary;

		if (!isAexusSession && !summary) {
			this.domNode.style.display = 'none';
			return;
		}

		let displayText = '$0.00';
		let isUnrecognized = false;
		let isFree = false;
		let isActiveCost = false;

		if (summary) {
			if (!summary.recognized) {
				isUnrecognized = true;
				displayText = localize('aexusChatPriceUnavailable', "Rate unavailable");
			} else if (summary.isLocalFree) {
				isFree = true;
				displayText = 'Free';
			} else {
				displayText = formatFinOpsUsd(summary.totalCostUsd, { compact: true });
				isActiveCost = summary.totalCostUsd > 0;
			}
		}

		this.domNode.style.display = '';
		if (this._lastDisplayText !== displayText) {
			this._lastDisplayText = displayText;
			this.valueLabel.textContent = displayText;
		}
		this.domNode.classList.toggle('is-unrecognized', isUnrecognized);
		this.domNode.classList.toggle('is-free', isFree);
		this.domNode.classList.toggle('has-cost', isActiveCost);
		if (isUnrecognized) {
			this.domNode.removeAttribute('data-usd-cost');
		} else {
			this.domNode.setAttribute('data-usd-cost', summary ? summary.totalCostUsd.toFixed(6) : '0');
		}
		this.domNode.setAttribute('aria-label', localize('chatBillingUsdAriaValue', "Session cost: {0}", displayText));
	}

	private buildHoverContent(): HTMLElement {
		const root = $('.chat-billing-usd-hover');
		const summary = this._lastSummary;
		const daily = getAdeDailyBilling();

		const header = append(root, $('.billing-hover-header'));
		append(header, $('span.billing-hover-title', {}, localize('chatBillingHoverTitle', "Session Cost (USD)")));
		const totalEl = append(header, $('span.billing-hover-total'));
		if (summary && !summary.recognized) {
			totalEl.textContent = localize('aexusChatPriceUnavailableDetail', "No model rate is available for this estimate.");
			totalEl.classList.add('is-unrecognized');
		} else if (summary?.isLocalFree) {
			totalEl.textContent = '$0.00 (Free)';
		} else {
			totalEl.textContent = formatFinOpsUsd(summary?.totalCostUsd ?? 0);
		}

		const addRow = (label: string, value: string, extraClass?: string) => {
			const row = append(root, $('.billing-hover-row'));
			append(row, $('span.billing-hover-label', {}, label));
			const valEl = append(row, $('span.billing-hover-value', {}, value));
			if (extraClass) {
				valEl.classList.add(extraClass);
			}
		};

		if (summary) {
			if (summary.model) {
				const resolved = resolveModelTokenPricingRate(summary.model, summary.engineId, this.getOverrides());
				const rateObj = summary.rate ?? resolved.rate;
				const rateSuffix = resolved.recognized && !resolved.isLocalFree && rateObj
					? ` ($${rateObj.inputPerMillion}/$${rateObj.outputPerMillion})`
					: '';
				addRow(localize('chatBillingModel', "Model"), `${summary.model}${rateSuffix}`);
			}
			if (summary.recognized && !summary.isLocalFree) {
				addRow(localize('chatBillingLastTurn', "Last Turn"), formatFinOpsUsd(summary.lastTurnCostUsd));
			}
			addRow(
				localize('chatBillingTokens', "Tokens (In / Out)"),
				`${formatCompactCount(summary.totalInputTokens)} / ${formatCompactCount(summary.totalOutputTokens)}`,
			);
			if (summary.totalCacheReadTokens > 0 || summary.totalCacheWriteTokens > 0) {
				addRow(
					localize('chatBillingCache', "Cache (Read / Write)"),
					`${formatCompactCount(summary.totalCacheReadTokens)} / ${formatCompactCount(summary.totalCacheWriteTokens)}`,
				);
			}
			if (summary.cacheSavedUsd > 0) {
				addRow(localize('chatBillingCacheSaved', "Prompt Cache Saved"), formatFinOpsUsd(summary.cacheSavedUsd), 'is-saved');
			}
			if (!summary.recognized && summary.unrecognizedModel) {
				const note = append(root, $('.billing-hover-note'));
				note.textContent = localize(
					'chatBillingUnrecognizedNote',
					"Unrecognized model \"{0}\". Configure aexus.ade.finOps.modelPricingOverrides to customize pricing.",
					summary.unrecognizedModel,
				);
			}
		} else {
			const note = append(root, $('.billing-hover-note'));
			note.textContent = localize('chatBillingNoTurnsYet', "Send a message to calculate live USD usage for this session.");
		}

		const divider = append(root, $('.billing-hover-divider'));
		divider.setAttribute('aria-hidden', 'true');
		addRow(localize('chatBillingTodayTotal', "Today Total (All Sessions)"), formatFinOpsUsd(daily.totalCostUsd));
		if (daily.cacheSavedUsd > 0) {
			addRow(localize('chatBillingTodaySaved', "Today Cache Saved"), formatFinOpsUsd(daily.cacheSavedUsd), 'is-saved');
		}
		return root;
	}

	private showDetails(): void {
		this.hoverService.showInstantHover({
			id: ChatBillingUsdWidget._HOVER_ID,
			content: this.buildHoverContent(),
			target: this.domNode,
			appearance: { showPointer: true, compact: true },
			persistence: { hideOnHover: false, sticky: true },
			trapFocus: false,
		}, true);
	}

	private setupHover(): void {
		this._hoverDisposable.clear();
		const store = new DisposableStore();
		this._hoverDisposable.value = store;

		store.add(this.hoverService.setupDelayedHover(this.domNode, () => ({
			id: ChatBillingUsdWidget._HOVER_ID,
			content: this.buildHoverContent(),
			appearance: { showPointer: true, compact: true },
			persistence: { hideOnHover: false },
		})));

		store.add(addDisposableListener(this.domNode, EventType.CLICK, e => {
			e.stopPropagation();
			this.showDetails();
		}));

		store.add(addDisposableListener(this.domNode, EventType.KEY_DOWN, e => {
			const evt = new StandardKeyboardEvent(e);
			if (evt.equals(KeyCode.Space) || evt.equals(KeyCode.Enter)) {
				e.preventDefault();
				this.showDetails();
			}
		}));
	}
}

function append<T extends HTMLElement>(parent: HTMLElement, child: T): T {
	return dom.append(parent, child);
}
