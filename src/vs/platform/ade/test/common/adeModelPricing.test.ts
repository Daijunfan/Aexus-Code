/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../base/test/common/utils.js';
import {
	estimateTokenCostUsd,
	formatFinOpsCostOrUnrecognized,
	formatFinOpsUsd,
	isBuiltInLocalZeroCostModel,
	resolveModelContextWindowTokens,
	resolveModelTokenPricingRate,
} from '../../common/adeModelPricing.js';

suite('ADE official API token pricing', () => {

	ensureNoDisposablesAreLeakedInTestSuite();
	const peak = Date.parse('2026-12-11T01:00:00Z');

	test('Provider paths, tuples, context tags and snapshots resolve to the official text rates', () => {
		// USD per million uncached input, cached input and output tokens.
		const cases: ReadonlyArray<readonly [string, number, number, number]> = [
			['openai/GPT-6.3-Astra', 8, 0.4, 40],
			['["openai","gpt-6.2-sol"]', 2, 0.1, 10],
			['openai/GPT-5.4-2026-03', 2.5, 0.25, 15],
			['azure/gpt-5.3-codex', 1.75, 0.175, 14],
			['gpt-5-mini', 0.25, 0.025, 2],
			['gpt-4o-mini', 0.15, 0.075, 0.6],
			['o4-mini', 1.1, 0.275, 4.4],
			['bedrock/us.anthropic.claude-opus-4-6-20260115-v1:0', 5, 0.5, 25],
			['anthropic/claude-opus-4-1-20250805', 15, 1.5, 75],
			['openrouter/anthropic/Claude-Sonnet-4.5[1m]', 3, 0.3, 15],
			['claude-opus-5-5', 4, 0.2, 20],
			['publishers/google/models/gemini-4-carbon', 4, 0.2, 20],
			['google/gemini-2.5-pro-preview-06-05', 1.25, 0.125, 10],
			['gemini-2.5-flash-lite', 0.1, 0.01, 0.4],
			['["deepseek-official","deepseek-flash[1m]"]', 0.3, 0.006, 1.2],
			['openrouter/deepseek/DEEPSEEK-V4-FLASH', 0.3, 0.006, 1.2],
			['deepseek-v4-flash-vision-exp', 0.3, 0.006, 1.2],
			['deepseek-v4-pro', 1.32, 0.044, 3.96],
			['alibaba/Qwen3-Coder-Flash', 0.3, 0.06, 1.5],
			['zhipu/GLM-5.4', 1.4, 0.26, 4.4],
			['zhipu/glm-4.5-air', 0.2, 0.03, 1.1],
			['moonshot/Kimi-K3.1-Pro', 2, 0.2, 10],
			['minimax/MiniMax-M4', 0.8, 0.05, 3.1],
			['x-ai/grok-4.7', 2, 0.5, 6],
			['mistralai/mistral-large-4-0', 0.7, 0.07, 2.1],
		];
		for (const [model, input, read, output] of cases) {
			const result = resolveModelTokenPricingRate(model, undefined, undefined, undefined, 0, peak);
			assert.strictEqual(result.source, 'catalog', model);
			assert.ok(result.sourceUrl?.startsWith('https://'), model);
			const { inputPerMillion, cacheReadPerMillion, outputPerMillion } = result.rate;
			assert.deepStrictEqual([inputPerMillion, cacheReadPerMillion, outputPerMillion], [input, read, output], model);
		}
	});

	test('The selected model determines each request price across engine, plan and effort changes', () => {
		const usage = { engineId: 'aexus-codex', inputTokens: 100_000, outputTokens: 10_000 };
		for (const [model, cost] of [
			['gpt-6.3-astra', 1.2], ['gpt-6.2-sol', 0.3], ['openrouter/openai/gpt-5-mini:free', 0.045],
			['ollama/gpt-5-mini', 0.045], ['gpt-6.3-astra', 1.2],
		] as const) {
			const est = estimateTokenCostUsd({ ...usage, model });
			assert.strictEqual(est.source, 'catalog', model);
			assert.strictEqual(est.estimated, true);
			assert.strictEqual(est.costUsd, cost, model);
		}
		for (const reasoningEffort of ['none', 'high']) {
			const est = estimateTokenCostUsd({ ...usage, model: 'gemini-2.5-flash', reasoningEffort });
			assert.strictEqual(est.costUsd, 0.055);
		}
	});

	test('GPT-6.3 Astra counts cache hits once, splits 30m and 12h writes, and switches above 272k input', () => {
		// https://developers.openai.com/api/docs/models/gpt-6.3-astra
		const usage = {
			model: 'gpt-6.3-astra', inputTokens: 262_000, cacheReadTokens: 62_000,
			cacheWriteTokens: 10_000, cacheWrite12hTokens: 2_000, outputTokens: 10_000, totalTokens: 282_000,
		};
		const standard = estimateTokenCostUsd(usage);
		assert.strictEqual(standard.appliedLongContextTier, undefined);
		assert.strictEqual(standard.costUsd, 2.1448); // 200k × 8 + 62k × 0.4 + 8k × 10 + 2k × 20 + 10k × 40 per million
		const exclusive = estimateTokenCostUsd({ ...usage, inputTokens: 200_000 });
		assert.strictEqual(exclusive.costUsd, standard.costUsd);

		const long = estimateTokenCostUsd({ ...usage, cacheWriteTokens: 10_001, totalTokens: 282_001 });
		assert.strictEqual(long.appliedLongContextTier, true);
		assert.strictEqual(long.costUsd, 4.08962); // Long rates apply to the entire request.
	});

	test('Claude and Kimi split 5m and 1h writes without charging the 1h portion twice', () => {
		const usage = {
			inputTokens: 150_000, cacheReadTokens: 100_000, cacheWriteTokens: 10_000,
			cacheWrite1hTokens: 4_000, outputTokens: 10_000, totalTokens: 270_000,
		};
		const sonnet = estimateTokenCostUsd({ ...usage, model: 'anthropic/claude-sonnet-4-6[1m]' });
		assert.strictEqual(sonnet.appliedLongContextTier, undefined);
		assert.strictEqual(sonnet.costUsd, 0.6765);
		assert.strictEqual(estimateTokenCostUsd({ ...usage, model: 'kimi-k3.1-pro' }).costUsd, 0.448);
	});

	test('Prompt thresholds include cache reads and exclude output, including multi-tier pricing', () => {
		const cases: ReadonlyArray<readonly [string, number, number, number]> = [
			['claude-haiku-5-5', 100_000, 0.1, 0.5],
			['google/gemini-2.5-pro', 200_000, 1.25, 2.5],
			['grok-4.7', 199_999, 2, 4],
			['qwen3-coder-flash', 32_000, 0.3, 0.5],
			['qwen3-coder-flash', 128_000, 0.5, 0.8],
			['qwen3-coder-flash', 256_000, 0.8, 1.6],
			['minimax-m3', 512_000, 0.3, 0.6],
		];
		for (const [model, threshold, before, after] of cases) {
			const usage = { model, inputTokens: threshold - 1_000, cacheReadTokens: 1_000, outputTokens: 500 };
			const at = estimateTokenCostUsd({ ...usage, totalTokens: threshold + 500 });
			const above = estimateTokenCostUsd({ ...usage, cacheReadTokens: 1_001, totalTokens: threshold + 501 });
			assert.strictEqual(at.rate.inputPerMillion, before, model);
			assert.strictEqual(above.rate.inputPerMillion, after, model);
			assert.strictEqual(above.appliedLongContextTier, true, model);
		}
		const gemini = estimateTokenCostUsd({ model: 'google/gemini-2.5-pro', inputTokens: 250_000, outputTokens: 100_000 });
		assert.strictEqual(gemini.costUsd, 2.125);
	});

	test('DeepSeek peak pricing follows UTC windows, weekends and Chinese holidays', () => {
		const usage = { model: 'deepseek-flash[1m]', inputTokens: 100_000, cacheReadTokens: 50_000, outputTokens: 10_000, totalTokens: 110_000 };
		for (const [when, expected] of [
			['2026-12-11T00:59:59Z', 0.01365], ['2026-12-11T01:00:00Z', 0.0273],
			['2026-12-11T04:00:00Z', 0.01365], ['2026-12-11T06:00:00Z', 0.0273],
			['2026-12-11T10:00:00Z', 0.01365], ['2026-12-12T06:00:00Z', 0.01365],
			['2026-10-01T06:00:00Z', 0.01365], ['2027-09-15T06:00:00Z', 0.01365],
		] as const) {
			assert.strictEqual(estimateTokenCostUsd({ ...usage, nowMs: Date.parse(when) }).costUsd, expected, when);
		}
	});

	test('Gemini Flash uses the price on the date of the request', () => {
		const usage = { model: 'gemini-3.8-flash', inputTokens: 100_000, cacheReadTokens: 50_000, outputTokens: 10_000, totalTokens: 110_000 };
		assert.strictEqual(estimateTokenCostUsd({ ...usage, nowMs: Date.UTC(2026, 11, 31) }).costUsd, 0.07875);
		assert.strictEqual(estimateTokenCostUsd({ ...usage, nowMs: Date.UTC(2027, 0, 1) }).costUsd, 0.1575);
	});

	test('a gateway alias requires an explicit model mapping and inherits its official tiers', () => {
		const query = { model: 'example/assistant', inputTokens: 300_000, outputTokens: 10_000 };
		assert.strictEqual(estimateTokenCostUsd(query).recognized, false);
		const mapped = estimateTokenCostUsd({ ...query, overrides: { 'example/assistant': { officialModel: 'gpt-6.3-astra' } } });
		assert.strictEqual(mapped.costUsd, 5.4);
		assert.strictEqual(mapped.source, 'catalog');
		assert.strictEqual(mapped.appliedLongContextTier, true);
		assert.strictEqual(formatFinOpsUsd(0.0112, { compact: true }), '$0.0112');
	});

	test('Missing cache rates and totals without a token breakdown stay unpriced', () => {
		for (const details of [
			{ model: 'qwen4-max', cacheReadTokens: 20 },
			{ model: 'gpt-5.4', cacheWriteTokens: 10 },
			{ model: 'claude-sonnet-4-6', cacheWriteTokens: 10, cacheWrite12hTokens: 10 },
			{ model: 'gpt-6.3-astra', totalTokens: 1_000 },
		]) {
			const est = estimateTokenCostUsd({ inputTokens: 100, outputTokens: 20, ...details });
			assert.strictEqual(est.recognized, false, details.model);
			assert.strictEqual(est.estimated, false, details.model);
			assert.strictEqual(est.isLocalFree, false, details.model);
		}
	});

	test('Context-only overrides preserve official prices and cannot assign a price to an unknown model', () => {
		const overrides = { '*': { contextWindowTokens: 64_000 } };
		const usage = { inputTokens: 10_000, outputTokens: 1_000, overrides };
		const known = estimateTokenCostUsd({ ...usage, model: 'gpt-6.2-sol' });
		assert.strictEqual(known.source, 'catalog');
		assert.strictEqual(known.costUsd, 0.03);
		assert.strictEqual(resolveModelContextWindowTokens('my-model', undefined, overrides), 64_000);
		assert.strictEqual(estimateTokenCostUsd({ ...usage, model: 'my-model' }).recognized, false);

		const custom = { 'my-model': { inputPerMillion: 1 } };
		assert.strictEqual(estimateTokenCostUsd({ ...usage, model: 'my-model', overrides: custom }).recognized, false);
		const partial = estimateTokenCostUsd({ ...usage, model: 'gpt-6.2-sol', overrides: { 'gpt-*': { inputPerMillion: 1 } } });
		assert.strictEqual(partial.source, 'override');
		assert.strictEqual(partial.sourceUrl, undefined);
		assert.strictEqual(partial.costUsd, 0.02);
	});

	test('Custom /regex/flags user overrides in aexus.ade.finOps.modelPricingOverrides', () => {
		const overrides = {
			'/^corp-llm-v\\d+/i': {
				inputPerMillion: 1.5,
				outputPerMillion: 6.0,
			},
			'/internal-free/i': {
				local: true,
			},
		};

		const est = estimateTokenCostUsd({
			model: 'CORP-LLM-V4-turbo',
			inputTokens: 1_000_000,
			outputTokens: 500_000,
			overrides,
		});
		assert.strictEqual(est.recognized, true);
		assert.strictEqual(est.source, 'override');
		assert.strictEqual(est.matchRuleId, '/^corp-llm-v\\d+/i');
		assert.strictEqual(est.costUsd, 4.5); // 1.5 + 3.0

		const freeEst = estimateTokenCostUsd({
			model: 'my-internal-free-model',
			inputTokens: 500_000,
			outputTokens: 500_000,
			overrides,
		});
		assert.strictEqual(freeEst.recognized, true);
		assert.strictEqual(freeEst.isLocalFree, true);
		assert.strictEqual(freeEst.costUsd, 0);
		assert.strictEqual(formatFinOpsCostOrUnrecognized(freeEst), 'Free');
	});

	test('Local and free models without an official API rate remain free', () => {
		for (const model of [
			'ollama/deepseek-r1:70b',
			'lmstudio/qwen3-32b',
			'vllm/llama-3.3-70b',
			'localhost:11434/my-model',
			'openrouter/deepseek/deepseek-r1:free',
		]) {
			assert.strictEqual(isBuiltInLocalZeroCostModel(model), true, `Expected local/free for ${model}`);
			const est = estimateTokenCostUsd({
				model,
				inputTokens: 500_000,
				outputTokens: 100_000,
			});
			assert.strictEqual(est.recognized, true);
			assert.strictEqual(est.isLocalFree, true);
			assert.strictEqual(est.source, 'local_free');
			assert.strictEqual(est.costUsd, 0);
			assert.strictEqual(formatFinOpsCostOrUnrecognized(est), 'Free');
		}
	});

	test('An engine or family name alone cannot supply a missing model price', () => {
		for (const model of [undefined, '', 'auto', 'default', 'gpt-6.3-unknown', 'claude-sonnet-9', 'deepseek-v4-super', 'qwen3-coder-unlisted']) {
			const unknown = estimateTokenCostUsd({ model, engineId: 'aexus-codex', inputTokens: 10_000, outputTokens: 1_000 });
			assert.strictEqual(unknown.recognized, false, model);
			assert.strictEqual(unknown.source, 'unrecognized', model);
			assert.strictEqual(unknown.sourceUrl, undefined, model);
		}
		const est = estimateTokenCostUsd({
			model: 'my-weird-custom-model-9000',
			engineId: 'claude',
			inputTokens: 1_000_000,
			outputTokens: 500_000,
		});
		assert.strictEqual(est.recognized, false);
		assert.strictEqual(est.isLocalFree, false);
		assert.strictEqual(est.source, 'unrecognized');
		assert.strictEqual(est.costUsd, 0);
		assert.strictEqual(est.estimated, false);
		assert.strictEqual(est.unrecognizedModel, 'my-weird-custom-model-9000');

		assert.strictEqual(formatFinOpsCostOrUnrecognized(est, { locale: 'zh' }), '无法识别该模型');
		assert.strictEqual(formatFinOpsCostOrUnrecognized(est, { locale: 'en' }), 'Unrecognized model');

		assert.strictEqual(resolveModelContextWindowTokens('my-weird-custom-model-9000'), 128_000);
		assert.strictEqual(resolveModelContextWindowTokens('my-weird-custom-model-9000-256k'), 256_000);
	});

	test('Small token costs retain their value and display separately from zero and free usage', () => {
		const tiny = estimateTokenCostUsd({ model: 'gpt-6-luna', inputTokens: 1, outputTokens: 0 });
		assert.strictEqual(tiny.costUsd, 0.0000001);
		assert.strictEqual(formatFinOpsCostOrUnrecognized(tiny), '<$0.000001');
		assert.strictEqual(formatFinOpsUsd(0.0001), '$0.0001');
		assert.strictEqual(formatFinOpsUsd(0.0001, { estimated: true, compact: true }), '~$0.0001');
		assert.strictEqual(formatFinOpsUsd(0), '$0.00');
		assert.strictEqual(formatFinOpsUsd(1.234), '$1.23');
		const free = estimateTokenCostUsd({ model: 'glm-4.7-flash', inputTokens: 10, outputTokens: 5 });
		assert.strictEqual(free.source, 'catalog');
		assert.strictEqual(formatFinOpsCostOrUnrecognized(free), 'Free');
	});
});
