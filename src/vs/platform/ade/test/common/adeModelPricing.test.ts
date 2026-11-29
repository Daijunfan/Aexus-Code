/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import {
	ADE_MODEL_PRICING_REGEX_RULES,
	estimateTokenCostUsd,
	formatFinOpsCostOrUnrecognized,
	formatFinOpsUsd,
	isBuiltInLocalZeroCostModel,
	resolveModelContextWindowTokens,
	resolveModelTokenPricingRate,
} from '../../common/adeModelPricing.js';

suite('ADE Real-API Token Pricing Engine (Regex + Reasoning Effort + Unrecognized Honesty)', () => {

	test('DeepSeek messy variants, case-insensitivity, proxy prefixes, date suffixes & reasoning effort tiers', () => {
		// DeepSeek-R1 & deepseek-reasoner ($0.55 in / $0.14 cache / $2.19 out)
		for (const model of [
			'DeepSeek-R1',
			'deepseek-reasoner',
			'openrouter/deepseek/DEEPSEEK-R1-0528',
			'volcengine/DeepSeek_R1-250120',
			'siliconflow/deepseek-r1:thinking',
			'["deepseek-official","DeepSeek-R1"]',
		]) {
			const res = resolveModelTokenPricingRate(model);
			assert.strictEqual(res.recognized, true, `Expected recognized for ${model}`);
			assert.strictEqual(res.source, 'catalog');
			assert.strictEqual(res.rate.inputPerMillion, 0.55, `Expected $0.55 input for ${model}`);
			assert.strictEqual(res.rate.cacheReadPerMillion, 0.14, `Expected $0.14 cacheRead for ${model}`);
			assert.strictEqual(res.rate.outputPerMillion, 2.19, `Expected $2.19 output for ${model}`);
		}

		// DeepSeek V3.2 / Speciale ($0.28 in / $0.028 cache / $0.42 out)
		for (const model of ['DEEPSEEK_V3.2', 'deepseek-v3.2-speciale', 'bailian/DeepSeek-V3-2']) {
			const res = resolveModelTokenPricingRate(model);
			assert.strictEqual(res.recognized, true, `Expected recognized for ${model}`);
			assert.strictEqual(res.rate.inputPerMillion, 0.28);
			assert.strictEqual(res.rate.cacheReadPerMillion, 0.028);
			assert.strictEqual(res.rate.outputPerMillion, 0.42);
		}

		// DeepSeek V3 / V3.1 / chat: standard ($0.27 / $0.07 / $1.10) vs high reasoning effort ($0.55 / $0.14 / $2.19)
		const v3Std = resolveModelTokenPricingRate('volcengine/Deepseek-V3-250324', undefined, undefined, 'none');
		assert.strictEqual(v3Std.recognized, true);
		assert.strictEqual(v3Std.rate.inputPerMillion, 0.27);
		assert.strictEqual(v3Std.rate.cacheReadPerMillion, 0.07);
		assert.strictEqual(v3Std.rate.outputPerMillion, 1.1);

		const chatNone = estimateTokenCostUsd({
			model: 'deepseek-chat',
			reasoningEffort: 'none',
			inputTokens: 1_000_000,
			outputTokens: 1_000_000,
		});
		const chatHigh = estimateTokenCostUsd({
			model: 'deepseek-chat',
			reasoningEffort: 'high',
			inputTokens: 1_000_000,
			outputTokens: 1_000_000,
		});
		assert.strictEqual(chatNone.recognized, true);
		assert.strictEqual(chatHigh.recognized, true);
		assert.strictEqual(chatNone.costUsd, 1.37); // 0.27 + 1.10
		assert.strictEqual(chatHigh.costUsd, 2.74); // 0.55 + 2.19
		assert.ok(chatHigh.matchRuleId?.endsWith(':reasoning'));

		const chatInlineThink = resolveModelTokenPricingRate('deepseek-v3.1:thinking');
		assert.strictEqual(chatInlineThink.recognized, true);
		assert.strictEqual(chatInlineThink.rate.inputPerMillion, 0.55);
		assert.strictEqual(chatInlineThink.rate.outputPerMillion, 2.19);
	});

	test('Anthropic Claude families, cache discounts (0.1x / 1.25x) and >200k long-context tier', () => {
		const opus46 = resolveModelTokenPricingRate('bedrock/us.anthropic.claude-opus-4-6-20260115-v1:0');
		assert.strictEqual(opus46.recognized, true);
		assert.strictEqual(opus46.rate.inputPerMillion, 5.0);
		assert.strictEqual(opus46.rate.outputPerMillion, 25.0);
		assert.strictEqual(opus46.rate.cacheReadPerMillion, 0.5);
		assert.strictEqual(opus46.rate.cacheWritePerMillion, 6.25);

		const opus41 = resolveModelTokenPricingRate('anthropic/claude-opus-4-1-20250805');
		assert.strictEqual(opus41.recognized, true);
		assert.strictEqual(opus41.rate.inputPerMillion, 15.0);
		assert.strictEqual(opus41.rate.outputPerMillion, 75.0);

		// Sonnet standard <=200k ($3/$15) vs >200k long-context ($6/$22.5)
		const sonnetStd = estimateTokenCostUsd({
			model: 'openrouter/anthropic/Claude-Sonnet-4.5[1m]',
			inputTokens: 100_000,
			outputTokens: 10_000,
			cacheReadTokens: 50_000,
			cacheWriteTokens: 10_000,
		});
		assert.strictEqual(sonnetStd.recognized, true);
		assert.strictEqual(sonnetStd.appliedLongContextTier, undefined);
		// 0.1*3 + 0.01*15 + 0.05*0.3 + 0.01*3.75 = 0.3 + 0.15 + 0.015 + 0.0375 = 0.5025
		assert.strictEqual(sonnetStd.costUsd, 0.5025);

		const sonnetLong = estimateTokenCostUsd({
			model: 'anthropic/claude-sonnet-4-6[1m]',
			inputTokens: 150_000,
			cacheReadTokens: 100_000, // total prompt = 250_000 > 200_000
			outputTokens: 10_000,
		});
		assert.strictEqual(sonnetLong.recognized, true);
		assert.strictEqual(sonnetLong.appliedLongContextTier, true);
		// 0.15*6 + 0.1*0.6 + 0.01*22.5 = 0.9 + 0.06 + 0.225 = 1.185
		assert.strictEqual(sonnetLong.costUsd, 1.185);

		const haiku45 = resolveModelTokenPricingRate('claude-haiku-4-5');
		const haiku35 = resolveModelTokenPricingRate('claude-3-5-haiku-20241022');
		const haiku3 = resolveModelTokenPricingRate('claude-3-haiku-20240307');
		assert.strictEqual(haiku45.rate.inputPerMillion, 1.0);
		assert.strictEqual(haiku35.rate.inputPerMillion, 0.8);
		assert.strictEqual(haiku3.rate.inputPerMillion, 0.25);
	});

	test('OpenAI / Codex, Google Gemini (>200k & non-thinking Flash), Qwen, GLM, Kimi, MiniMax, Grok, Mistral & Llama', () => {
		const cases: ReadonlyArray<readonly [string, number, number]> = [
			['openai/GPT-5.4-2026-03', 2.5, 15.0],
			['azure/gpt-5.3-codex', 1.75, 14.0],
			['gpt-5-mini', 0.25, 2.0],
			['gpt-5-nano', 0.05, 0.4],
			['gpt-4.1-mini', 0.4, 1.6],
			['gpt-4o-mini', 0.15, 0.6],
			['o4-mini', 1.1, 4.4],
			['o3-pro', 20.0, 80.0],
			['o1-pro', 150.0, 600.0],
			['codex-mini', 1.5, 6.0],
			['vertex/google/gemini-3-pro', 1.25, 10.0],
			['google/gemini-2.5-pro-preview-06-05', 1.25, 10.0],
			['gemini-2.5-flash-lite', 0.1, 0.4],
			['alibaba/Qwen3-Coder-480B', 0.3, 1.2],
			['bailian/qwen3-235b-a22b', 0.7, 2.8],
			['qwen-turbo', 0.1, 0.3],
			['qwq-32b', 0.2, 0.6],
			['zhipu/GLM-4.7', 0.6, 2.2],
			['zhipu/glm-4.5-air', 0.2, 1.1],
			['glm-4-flash', 0.01, 0.01],
			['moonshot/Kimi-K2-Thinking', 0.6, 2.5],
			['moonshot/moonshot-v1-128k', 0.84, 0.84],
			['minimax/MiniMax-M2.5', 0.3, 1.2],
			['x-ai/grok-4', 3.0, 15.0],
			['x-ai/grok-code-fast-1', 0.2, 1.5],
			['mistralai/codestral-2501', 0.3, 0.9],
			['together/meta-llama/Llama-3.3-70B-Instruct', 0.2, 0.6],
		];

		for (const [model, expectedIn, expectedOut] of cases) {
			const res = resolveModelTokenPricingRate(model);
			assert.strictEqual(res.recognized, true, `Expected recognized for ${model}`);
			assert.strictEqual(res.rate.inputPerMillion, expectedIn, `Input mismatch for ${model} (rule=${res.matchRuleId})`);
			assert.strictEqual(res.rate.outputPerMillion, expectedOut, `Output mismatch for ${model} (rule=${res.matchRuleId})`);
		}

		// Gemini 2.5 Pro >200k long-context tier ($2.50 / $15.00)
		const geminiLong = estimateTokenCostUsd({
			model: 'google/gemini-2.5-pro',
			inputTokens: 250_000,
			outputTokens: 100_000,
		});
		assert.strictEqual(geminiLong.recognized, true);
		assert.strictEqual(geminiLong.appliedLongContextTier, true);
		// 0.25*2.5 + 0.1*15 = 0.625 + 1.5 = 2.125
		assert.strictEqual(geminiLong.costUsd, 2.125);

		// Gemini 2.5 Flash thinking vs non-thinking (`none`)
		const flashThink = resolveModelTokenPricingRate('gemini-2.5-flash', undefined, undefined, 'high');
		const flashNoThink = resolveModelTokenPricingRate('gemini-2.5-flash', undefined, undefined, 'none');
		assert.strictEqual(flashThink.rate.inputPerMillion, 0.3);
		assert.strictEqual(flashThink.rate.outputPerMillion, 2.5);
		assert.strictEqual(flashNoThink.rate.inputPerMillion, 0.15);
		assert.strictEqual(flashNoThink.rate.outputPerMillion, 0.6);

		assert.ok(ADE_MODEL_PRICING_REGEX_RULES.length >= 60, 'Expected comprehensive regex rule table');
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

	test('Local and :free models resolve as recognized free ($0.00)', () => {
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

	test('CRITICAL — Unrecognized Model Honesty: unknown model never fabricates fallback price', () => {
		const est = estimateTokenCostUsd({
			model: 'my-weird-custom-model-9000',
			engineId: 'claude', // even with a known engineId, explicit unknown model must NOT fall back to Claude pricing!
			inputTokens: 1_000_000,
			outputTokens: 500_000,
		});
		assert.strictEqual(est.recognized, false);
		assert.strictEqual(est.isLocalFree, false);
		assert.strictEqual(est.source, 'unrecognized');
		assert.strictEqual(est.costUsd, 0);
		assert.strictEqual(est.estimated, false);
		assert.strictEqual(est.unrecognizedModel, 'my-weird-custom-model-9000');

		assert.strictEqual(formatFinOpsCostOrUnrecognized(est), '无法识别该模型');
		assert.strictEqual(formatFinOpsCostOrUnrecognized(est, { locale: 'en' }), 'Unrecognized model');
		assert.strictEqual(formatFinOpsUsd(1.234), '$1.23');

		// Context window resolution still works gracefully for unknown models
		assert.strictEqual(resolveModelContextWindowTokens('my-weird-custom-model-9000'), 128_000);
		assert.strictEqual(resolveModelContextWindowTokens('my-weird-custom-model-9000-256k'), 256_000);
	});
});
