/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { Emitter, Event } from '../../../../../base/common/event.js';
import { URI } from '../../../../../base/common/uri.js';
import { upcastPartial } from '../../../../../base/test/common/mock.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { ADE_DAILY_BILLING_STORAGE_KEY, ADE_SESSION_BILLING_STORAGE_KEY, getAdeDailyBilling, getAdeSessionBilling, resetAdeBillingStoreForTests } from '../../../../../platform/ade/common/adeBillingStore.js';
import { IAdeCloudHost } from '../../../../../platform/ade/common/adeCloudHosts.js';
import { estimateTokenCostUsd } from '../../../../../platform/ade/common/adeModelPricing.js';
import { TestConfigurationService } from '../../../../../platform/configuration/test/common/testConfigurationService.js';
import { InMemoryStorageService, StorageScope, StorageTarget } from '../../../../../platform/storage/common/storage.js';
import { IChatService, IChatUsage } from '../../../chat/common/chatService/chatService.js';
import { IChatSessionsService } from '../../../chat/common/chatSessionsService.js';
import { ChatResponseModelChangeReason, IChatModel, IChatRequestModel, IChatResponseModel } from '../../../chat/common/model/chatModel.js';
import { IChatAgentInvocationEvent, IChatAgentRequest, IChatAgentResult, IChatAgentService } from '../../../chat/common/participants/chatAgents.js';
import { AdeChatBillingContribution } from '../../browser/adeChatBilling.js';
import {
	computeAgentFinOpsMetrics,
	formatPendingWorkPillText,
	formatTelemetryHudPillText,
	selectPrimaryHostTelemetry,
} from '../../browser/adeTelemetryHudContribution.js';

suite('Telemetry HUD', () => {
	const store = ensureNoDisposablesAreLeakedInTestSuite();

	test('marks incomplete and estimated daily totals without calling unknown costs zero', () => {
		const base = { todaySpendUsd: 0, cacheSavedUsd: 0, pendingCount: 0, chimeMuted: true, unpricedTurns: 1 };
		assert.strictEqual(formatTelemetryHudPillText(base), '$(mute) Today Rate unavailable');
		assert.strictEqual(formatTelemetryHudPillText({ ...base, todaySpendUsd: 1, estimatedTurns: 1 }), '$(mute) Today ~$1.00 (partial)');
	});

	test('settles only dispatched Aexus turns, including hidden and cancelled requests, across windows and reload', () => {
		resetAdeBillingStoreForTests();
		store.add({ dispose: resetAdeBillingStoreForTests });
		const storage = store.add(new InMemoryStorageService());
		const dispatch = store.add(new Emitter<IChatAgentInvocationEvent>());
		const models = new Map<string, IChatModel>();
		const mount = () => store.add(new AdeChatBillingContribution(
			upcastPartial<IChatAgentService>({ onWillInvokeAgent: dispatch.event }),
			upcastPartial<IChatService>({ getSession: uri => models.get(uri.toString()) }),
			upcastPartial<IChatSessionsService>({ getSessionOption: (_, id) => id === 'model' ? 'claude-sonnet-4-5' : undefined }),
			new TestConfigurationService(), storage,
		));
		const run = (uri: string, id: string, costUsd?: number, cancel = false, model = 'gpt-5.2') => {
			const sessionResource = URI.parse(uri);
			const change = store.add(new Emitter<ChatResponseModelChangeReason>());
			let usage: IChatUsage | undefined;
			let result: IChatAgentResult | undefined;
			const response = upcastPartial<IChatResponseModel>({
				onDidChange: change.event, get usage() { return usage; }, get result() { return result; },
				get isCanceled() { return cancel; }, completedAt: Date.now(),
			});
			const session: IChatModel = upcastPartial<IChatModel>({
				sessionResource, getRequests: () => [turn], onDidDispose: Event.None,
			});
			const turn = upcastPartial<IChatRequestModel>({ id, session, response, requestTimestamp: Date.now(), isHiddenFromTranscript: true });
			models.set(uri, session);
			dispatch.fire({ agentId: sessionResource.scheme, request: upcastPartial<IChatAgentRequest>({ sessionResource, requestId: id }) });
			if (costUsd !== undefined || cancel) {
				usage = { kind: 'usage', promptTokens: 1000, completionTokens: 100 };
				change.fire({ reason: 'other' });
			}
			if (costUsd !== undefined) {
				result = { metadata: { aexusUsage: { model, inputTokens: 900, cacheReadTokens: 100, outputTokens: 100, totalTokens: 1100, costUsd } } };
			}
			change.fire({ reason: 'completedRequest' });
			change.fire({ reason: 'completedRequest' });
		};
		const one = 'aexus-codex:/project-a';
		const two = 'aexus-claude:/secretary-b';
		const first = mount();
		run(one, 'first', 0.25);
		run(one, 'queued', 0.5);
		run(one, 'no-usage');
		run('other:/unrelated', 'other', 9);
		const price = estimateTokenCostUsd({ model: 'gpt-5.2', engineId: 'aexus-codex', inputTokens: 900, cacheReadTokens: 100, outputTokens: 100, totalTokens: 1100 }).costUsd;
		assert.ok(price > 0);
		assert.strictEqual(getAdeDailyBilling().totalCostUsd, 2 * price, 'catalog rate replaces reported engine amounts');
		assert.strictEqual(getAdeSessionBilling(one)?.totalCacheReadTokens, 200);
		assert.strictEqual(getAdeSessionBilling(one)?.model, 'gpt-5.2');
		const scope = StorageScope.APPLICATION;
		const target = StorageTarget.MACHINE;
		const fromFirst = [ADE_SESSION_BILLING_STORAGE_KEY, ADE_DAILY_BILLING_STORAGE_KEY].map(key => ({ key, value: storage.get(key, scope), scope, target }));
		first.dispose();
		resetAdeBillingStoreForTests();
		const second = mount();
		assert.strictEqual(getAdeDailyBilling().turnCount, 2);
		run(one, 'queued', 0.5);
		assert.strictEqual(getAdeDailyBilling().turnCount, 2);
		run('aexus-codex:/unpriced', 'unknown', 15, false, 'unpublished-architecture');
		assert.strictEqual(getAdeDailyBilling().totalCostUsd, 2 * price);
		assert.strictEqual(getAdeDailyBilling().unpricedTurns, 1);
		const beforeCancel = getAdeDailyBilling().estimatedTurns;
		run(two, 'cancelled', undefined, true);
		const today = getAdeDailyBilling();
		assert.strictEqual(today.turnCount, 4);
		assert.ok(today.totalCostUsd > 2 * price);
		assert.strictEqual(today.estimatedTurns, beforeCancel + 1);
		assert.strictEqual(getAdeSessionBilling(two)?.model, 'claude-sonnet-4-5');
		storage.storeAll(fromFirst, true);
		second.dispose();
		resetAdeBillingStoreForTests();
		mount();
		assert.strictEqual(getAdeDailyBilling().totalCostUsd, today.totalCostUsd);
		assert.strictEqual(getAdeDailyBilling().turnCount, 4);
	});

	test('Telemetry HUD computes FinOps cache savings and formats status bar & pending pills', () => {
		const metrics = computeAgentFinOpsMetrics({
			model: 'claude-sonnet-4-5',
			engineId: 'claude',
			inputTokens: 100_000,
			outputTokens: 10_000,
			cacheReadTokens: 400_000,
		});
		assert.ok(metrics.costUsd > 0);
		assert.ok(metrics.cacheSavedUsd > 0);
		assert.strictEqual(metrics.cacheHitPct, 80);

		const pill = formatTelemetryHudPillText({
			todaySpendUsd: 1.26,
			cacheSavedUsd: 4.10,
			hostLabel: 'bupt208',
			gpuUtilPct: 94.4,
			rttMs: 16.2,
			pendingCount: 2,
			chimeMuted: false,
		});
		assert.strictEqual(pill, '$(unmute) Today $1.26 (Cache saved $4.10) · bupt208 GPU 94% · 16ms');

		const mutedPill = formatTelemetryHudPillText({
			todaySpendUsd: 0.5,
			cacheSavedUsd: 0,
			pendingCount: 0,
			chimeMuted: true,
		});
		assert.strictEqual(mutedPill, '$(mute) Today $0.50');

		assert.strictEqual(formatPendingWorkPillText(0), '');
		assert.strictEqual(formatPendingWorkPillText(3), '● 3 pending');

		const hosts: IAdeCloudHost[] = [
			{
				id: 'h1',
				name: 'cpu-box',
				alias: 'cpu-box',
				hostName: '10.0.0.1',
				port: 22,
				os: 'linux',
				recentDirectories: [],
				source: 'user',
				createdAt: 1,
				updatedAt: 1,
				lastTestStatus: { ok: true, checkedAt: 1, latencyMs: 25 },
			},
			{
				id: 'h2',
				name: 'gpu-node',
				alias: 'gpu-node',
				hostName: '10.0.0.2',
				port: 22,
				os: 'linux',
				recentDirectories: [],
				source: 'user',
				createdAt: 1,
				updatedAt: 1,
				lastTestStatus: { ok: true, checkedAt: 1, latencyMs: 14, gpuUtilPct: 88 },
			},
		];
		assert.deepStrictEqual(selectPrimaryHostTelemetry(hosts), {
			hostLabel: 'gpu-node',
			gpuUtilPct: 88,
			rttMs: 14,
		});
	});
});
