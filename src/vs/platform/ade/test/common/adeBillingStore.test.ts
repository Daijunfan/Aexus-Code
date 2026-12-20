/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../base/test/common/utils.js';
import { getAdeDailyBilling, getAdeSessionBilling, hydrateAdeBillingFromStorage, recordAdeTurnBilling, resetAdeBillingStoreForTests, serializeAdeDailyBilling, serializeAdeSessionBilling } from '../../common/adeBillingStore.js';

suite('Aexus API cost accounting', () => {
	ensureNoDisposablesAreLeakedInTestSuite();
	setup(resetAdeBillingStoreForTests);
	teardown(resetAdeBillingStoreForTests);
	const sessionResource = 'aexus-codex:/test';
	const nowMs = new Date(2026, 11, 12, 18).getTime();
	const input = { sessionResource, nowMs };
	const step = { model: 'gpt-6.3-astra', inputTokens: 180_000, outputTokens: 500, totalTokens: 180_500 };

	test('applies the context tier per call inside a tool loop, including reroutes', () => {
		const bill = recordAdeTurnBilling({
			...input, turnId: 'tool-loop', model: 'gpt-6-sol',
			usage: { inputTokens: 360_000, outputTokens: 1000, totalTokens: 361_000, costUsd: 99, steps: [step, { ...step, model: 'gpt-6.2-sol' }] },
		})!;
		assert.strictEqual(bill.totalCostUsd, 1.825);
		assert.deepStrictEqual(bill.lastTurnModels, ['gpt-6.3-astra', 'gpt-6.2-sol']);
		assert.strictEqual(bill.turnCount, 1);
		assert.strictEqual(bill.isEstimated, false);
	});

	test('unknown prices never erase known costs, and estimates stay marked', () => {
		recordAdeTurnBilling({ ...input, turnId: 'one', usage: { ...step, estimated: true } });
		const mixed = recordAdeTurnBilling({ ...input, turnId: 'two', usage: { ...step, model: 'alias/unknown', costUsd: 10 } })!;
		assert.strictEqual(mixed.totalCostUsd, 1.46);
		assert.strictEqual(mixed.unpricedTurns, 1);
		assert.strictEqual(mixed.lastTurnPriced, false);
		assert.strictEqual(mixed.isEstimated, true);
		assert.strictEqual(getAdeDailyBilling(nowMs).totalCostUsd, 1.46);
	});

	test('a repeated stream update or completed turn never counts twice after restart', () => {
		const req = { ...input, turnId: 'once', usage: step };
		for (let i = 0; i < 2; i++) { recordAdeTurnBilling({ ...req, isInterim: true }); }
		assert.strictEqual(getAdeSessionBilling(sessionResource)?.totalCostUsd, 1.46);
		recordAdeTurnBilling(req);
		const sessions = serializeAdeSessionBilling();
		const today = serializeAdeDailyBilling(nowMs);
		resetAdeBillingStoreForTests();
		hydrateAdeBillingFromStorage(sessions, today, nowMs);
		recordAdeTurnBilling({ ...req, usage: { ...step, model: 'unregistered' } });
		assert.strictEqual(getAdeDailyBilling(nowMs).turnCount, 1);
		assert.strictEqual(getAdeSessionBilling(sessionResource)?.model, step.model);
		assert.strictEqual(getAdeSessionBilling(sessionResource)?.totalCostUsd, 1.46);
	});

	test('independent windows merge and a late prior-day response cannot reset today', () => {
		recordAdeTurnBilling({ ...input, turnId: 'one', usage: step });
		const sessions = serializeAdeSessionBilling();
		const today = serializeAdeDailyBilling(nowMs);
		resetAdeBillingStoreForTests();
		recordAdeTurnBilling({ ...input, sessionResource: 'aexus-pi:/other', turnId: 'two', usage: step });
		hydrateAdeBillingFromStorage(sessions, today, nowMs);
		hydrateAdeBillingFromStorage(sessions, today, nowMs);
		recordAdeTurnBilling({ ...input, nowMs: nowMs - 86_400_000, turnId: 'late', usage: step });
		assert.strictEqual(getAdeDailyBilling(nowMs).totalCostUsd, 2.92);
		assert.strictEqual(getAdeDailyBilling(nowMs + 86_400_000).totalCostUsd, 0);
	});
});
