/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { Disposable, DisposableStore } from '../../../../base/common/lifecycle.js';
import {
	ADE_DAILY_BILLING_STORAGE_KEY,
	ADE_SESSION_BILLING_STORAGE_KEY,
	hydrateAdeBillingFromStorage,
	recordAdeTurnBilling,
	serializeAdeDailyBilling,
	serializeAdeSessionBilling,
} from '../../../../platform/ade/common/adeBillingStore.js';
import { ADE_MODEL_PRICING_OVERRIDES_CONFIG_KEY, AdeModelPricingOverrides } from '../../../../platform/ade/common/adeModelPricing.js';
import { IConfigurationService } from '../../../../platform/configuration/common/configuration.js';
import { IStorageService, StorageScope, StorageTarget } from '../../../../platform/storage/common/storage.js';
import { IWorkbenchContribution } from '../../../common/contributions.js';
import { extractAexusUsageFromRequest } from '../../chat/browser/widgetHosts/viewPane/chatBillingUsdWidget.js';
import { IChatService } from '../../chat/common/chatService/chatService.js';
import { IChatSessionsService } from '../../chat/common/chatSessionsService.js';
import { IChatAgentService } from '../../chat/common/participants/chatAgents.js';
import { isStandaloneAgentSessionResource } from '../common/ade.js';

export class AdeChatBillingContribution extends Disposable implements IWorkbenchContribution {
	static readonly ID = 'workbench.contrib.adeChatBilling';

	constructor(
		@IChatAgentService agents: IChatAgentService,
		@IChatService chat: IChatService,
		@IChatSessionsService sessions: IChatSessionsService,
		@IConfigurationService configuration: IConfigurationService,
		@IStorageService private readonly storage: IStorageService,
	) {
		super();
		this.restore();
		this._register(storage.onDidChangeValue(StorageScope.APPLICATION, undefined, this._store)(event => {
			if (event.external && (event.key === ADE_SESSION_BILLING_STORAGE_KEY || event.key === ADE_DAILY_BILLING_STORAGE_KEY)) {
				this.restore();
				this.persist(event.key);
			}
		}));

		// Bind at dispatch, not submission or model creation. Queued requests may never run,
		// and loading a transcript can create and complete requests without invoking an engine.
		this._register(agents.onWillInvokeAgent(({ request }) => {
			const resource = request.sessionResource;
			if (request.subAgentInvocationId || !isStandaloneAgentSessionResource(resource)) {
				return;
			}
			const turn = chat.getSession(resource)?.getRequests().findLast(r => r.id === request.requestId);
			const response = turn?.response;
			if (!turn || !response || response.isComplete) {
				return;
			}
			const option = (id: string) => {
				const value = sessions.getSessionOption(resource, id);
				const selected = typeof value === 'string' ? value : value?.id;
				return selected === 'default' ? undefined : selected;
			};
			const model = option('model') ?? turn.modelId;
			const effort = option('thinking');
			const previousUsage = response.usage;
			const previousMetadata = extractAexusUsageFromRequest(turn);
			const listeners = this._register(new DisposableStore());
			listeners.add(turn.session.onDidDispose(() => this._store.delete(listeners)));
			listeners.add(response.onDidChange(event => {
				if (event.reason !== 'completedRequest') {
					return;
				}
				this._store.delete(listeners);
				const metadata = extractAexusUsageFromRequest(turn);
				const usage = response.usage;
				// A cancellation may only have a cumulative stream snapshot. It has no
				// cache split, so price it once as an estimate, never as provider cost.
				const final = metadata !== previousMetadata ? metadata : undefined;
				const snapshot = usage !== previousUsage ? usage : undefined;
				if (!final && !snapshot) {
					return;
				}
				const result = recordAdeTurnBilling({
					sessionResource: turn.session.sessionResource.toString(),
					turnId: `${request.requestId}:${request.attempt ?? 0}`,
					nowMs: turn.requestTimestamp ?? response.timestamp,
					engineId: final?.engineId ?? resource.scheme,
					model: final?.model ?? snapshot?.actualModelId ?? model,
					reasoningEffort: final?.reasoningEffort ?? effort,
					usage: final ?? { inputTokens: snapshot?.promptTokens, outputTokens: snapshot?.completionTokens, estimated: true },
					overrides: configuration.getValue<AdeModelPricingOverrides>(ADE_MODEL_PRICING_OVERRIDES_CONFIG_KEY),
				});
				if (result) {
					this.persist();
				}
			}));
		}));
	}

	private restore(): void {
		hydrateAdeBillingFromStorage(
			this.storage.get(ADE_SESSION_BILLING_STORAGE_KEY, StorageScope.APPLICATION),
			this.storage.get(ADE_DAILY_BILLING_STORAGE_KEY, StorageScope.APPLICATION),
		);
	}

	private persist(changedKey?: string): void {
		const scope = StorageScope.APPLICATION;
		const target = StorageTarget.MACHINE;
		const entries = [
			{ key: ADE_SESSION_BILLING_STORAGE_KEY, value: serializeAdeSessionBilling(), scope, target },
			{ key: ADE_DAILY_BILLING_STORAGE_KEY, value: serializeAdeDailyBilling(), scope, target },
		].filter(entry => (!changedKey || changedKey === entry.key) && this.storage.get(entry.key, scope) !== entry.value);
		if (entries.length) {
			this.storage.storeAll(entries, false);
		}
	}
}
