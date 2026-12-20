/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { getPickerAnchor } from '../../../../../../base/browser/ui/contextview/contextview.js';
import './media/chatContextUsageWidget.css';
import * as dom from '../../../../../../base/browser/dom.js';
import { EventType, addDisposableListener } from '../../../../../../base/browser/dom.js';
import { StandardKeyboardEvent } from '../../../../../../base/browser/keyboardEvent.js';
import { AnchorAlignment } from '../../../../../../base/common/layout.js';
import { KeyCode } from '../../../../../../base/common/keyCodes.js';
import { Disposable, DisposableStore, MutableDisposable } from '../../../../../../base/common/lifecycle.js';
import { URI } from '../../../../../../base/common/uri.js';
import { localize } from '../../../../../../nls.js';
import {
	getAdeDailyBilling,
	getAdeSessionBilling,
	IAdeSessionBillingSummary,
	IAdeTurnBillingUsage,
	onDidUpdateAdeBilling,
} from '../../../../../../platform/ade/common/adeBillingStore.js';
import { IHoverService } from '../../../../../../platform/hover/browser/hover.js';
import { IChatRequestModel } from '../../../common/model/chatModel.js';

const $ = dom.$;
const money = (amount: number) => amount === 0 ? '$0.00' : '$' + amount.toFixed(12).replace(/0+$/, '').replace(/\.$/, '');

export function formatSessionCost(summary: IAdeSessionBillingSummary, compact = false): string {
	if (!summary.recognized) { return '—'; }
	if (summary.isLocalFree) { return localize('billingFree', "Free"); }
	const value = summary.totalCostUsd;
	// Never round a nonzero charge down to zero. The breakdown retains the
	// estimate marker and exact amount even when the footer reads "<$0.01".
	if (compact && value > 0 && value < 0.01 && !summary.unpricedTurns) { return '<$0.01'; }
	const amount = compact && value >= 0.01 ? '$' + value.toFixed(2) : money(value);
	return (summary.isEstimated ? '~' : '') + amount + (summary.unpricedTurns ? '+' : '');
}

export interface IAdeMetadataUsageSnapshot extends IAdeTurnBillingUsage {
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
 * Compact session cost with the precise USD amount in its breakdown.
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
	) {
		super();

		this.domNode = $('.chat-billing-usd-widget', {
			tabindex: '0',
			role: 'button',
			'data-aexus-usd-billing': 'true',
			'aria-label': localize('chatBillingUsdAria', "Session cost in USD"),
		});
		this.domNode.style.display = 'none';

		this.valueLabel = append(this.domNode, $('span.usd-value', {}, '$0.00'));

		this._register(onDidUpdateAdeBilling(() => {
			this.refresh();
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

	private refresh(): void {
		const isAexusSession = Boolean(this._sessionResource?.scheme?.startsWith('aexus-'));
		const summary = getAdeSessionBilling(this._sessionResource?.toString());
		this._lastSummary = summary;

		if (!isAexusSession && !summary) {
			this.domNode.style.display = 'none';
			return;
		}

		const displayText = summary ? formatSessionCost(summary, true) : this._lastRequest?.response?.isComplete ? '—' : '$0.00';
		const isUnrecognized = displayText === '—';
		this.domNode.style.display = '';
		if (this._lastDisplayText !== displayText) {
			this._lastDisplayText = displayText;
			this.valueLabel.textContent = isUnrecognized ? localize('chatBillingUnavailable', "Cost —") : displayText;
		}
		this.domNode.classList.toggle('is-unrecognized', isUnrecognized);
		if (isUnrecognized) {
			this.domNode.removeAttribute('data-usd-cost');
		} else {
			this.domNode.setAttribute('data-usd-cost', summary ? String(summary.totalCostUsd) : '0');
		}
		this.domNode.setAttribute('aria-label', localize('chatBillingUsdAriaValue', "Session cost: {0}", summary ? formatSessionCost(summary) : displayText));
	}

	private buildHoverContent(): HTMLElement {
		const root = $('.chat-billing-usd-hover');
		const inputWidth = this.domNode.closest('.interactive-input-part')?.clientWidth;
		if (inputWidth) { root.style.maxWidth = Math.min(280, inputWidth - 40) + 'px'; }
		const summary = this._lastSummary;
		const daily = getAdeDailyBilling();

		const header = append(root, $('.billing-hover-header'));
		append(header, $('span.billing-hover-title', {}, localize('chatBillingHoverTitle', "Session Cost (USD)")));
		const totalEl = append(header, $('span.billing-hover-total'));
		const total = summary ? formatSessionCost(summary) : this._lastDisplayText;
		totalEl.textContent = total;
		totalEl.classList.toggle('is-unrecognized', total === '—');
		const addRow = (label: string, value: string, extraClass?: string) => {
			const row = append(root, $('.billing-hover-row'));
			append(row, $('span.billing-hover-label', {}, label));
			const valEl = append(row, $('span.billing-hover-value', {}, value));
			valEl.title = value;
			if (extraClass) {
				valEl.classList.add(extraClass);
			}
		};

		const note = (value: string) => append(root, $('.billing-hover-note', {}, value));
		if (summary) {
			addRow(localize('billingTurns', "Turns"), String(summary.turnCount));
			addRow(localize('chatBillingLastTurn', "Last turn"), summary.lastTurnPriced ? (summary.lastTurnEstimated ? '~' : '') + money(summary.lastTurnCostUsd) : '—');
			addRow(localize('chatBillingModel', "Last model"), summary.lastTurnModels.join(', ') || localize('billingUnknown', "Unknown"));
			const rate = summary.rate;
			if (rate && summary.lastTurnModels.length === 1 && !summary.isLocalFree) {
				addRow(localize('billingRate', "In / out per 1M"), '$' + rate.inputPerMillion + ' / $' + rate.outputPerMillion);
				if (!rate.missingReadRate) {
					addRow(localize('billingRead', "Cache read per 1M"), '$' + rate.cacheReadPerMillion);
				}
			}
			append(root, $('.billing-hover-divider'));
			addRow(localize('chatBillingTokens', "Session in / out"), summary.totalInputTokens.toLocaleString() + ' / ' + summary.totalOutputTokens.toLocaleString());
			if (summary.totalCacheReadTokens || summary.totalCacheWriteTokens) {
				addRow(localize('chatBillingCache', "Cache read / write"), summary.totalCacheReadTokens.toLocaleString() + ' / ' + summary.totalCacheWriteTokens.toLocaleString());
			}
			if (summary.cacheSavedUsd > 0) {
				addRow(localize('chatBillingCacheSaved', "Cache savings"), money(summary.cacheSavedUsd), 'is-saved');
			}
			if (summary.unpricedTurns) {
				note(summary.unpricedTurns === 1
					? localize('billingMissingOne', "Incomplete total. One turn lacks a published rate or a token breakdown.")
					: localize('billingMissing', "Incomplete total. {0} turns lack a published rate or a token breakdown.", summary.unpricedTurns));
			}
			if (summary.estimatedTurns) {
				note(summary.estimatedTurns === 1
					? localize('billingApproxOne', "Estimated token counts for one turn.")
					: localize('billingApprox', "Estimated token counts for {0} turns.", summary.estimatedTurns));
			}
			if (summary.costSource === 'override') {
				note(localize('billingOverride', "Custom model rates applied."));
			} else if (!summary.isLocalFree && summary.recognized) {
				note(localize('billingOfficial', "Standard API token prices. Subscription charges and tool fees are excluded."));
			}
		} else {
			note(this._lastRequest?.response?.isComplete
				? localize('chatBillingNoUsage', "No usage breakdown is available for this conversation.")
				: localize('chatBillingNoTurnsYet', "The cost updates after each reply."));
		}
		append(root, $('.billing-hover-divider'));
		const today = (daily.estimatedTurns ? '~' : '') + money(daily.totalCostUsd);
		addRow(localize('chatBillingTodayTotal', "Today · all sessions"), daily.unpricedTurns ? (daily.totalCostUsd ? today + '+' : '—') : today);
		return root;
	}

	private showDetails(): void {
		this.hoverService.showInstantHover({
			id: ChatBillingUsdWidget._HOVER_ID,
			content: this.buildHoverContent(),
			target: this.domNode,
			appearance: { showPointer: true, compact: true },
			position: { anchorElement: getPickerAnchor(this.domNode), anchorAlignment: AnchorAlignment.RIGHT },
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
			position: { anchorElement: getPickerAnchor(this.domNode), anchorAlignment: AnchorAlignment.RIGHT },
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
