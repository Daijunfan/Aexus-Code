/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { lookupOfficialRate } from './adeOfficialRates.js';

export const ADE_MODEL_PRICING_OVERRIDES_CONFIG_KEY = 'aexus.ade.finOps.modelPricingOverrides';

/**
 * Per-million-token USD pricing rates for a model.
 * All rates are in USD per 1,000,000 tokens.
 */
export interface IModelTokenPricingRate {
	/** USD per 1,000,000 non-cached input tokens. */
	readonly inputPerMillion: number;
	/** USD per 1,000,000 output tokens. */
	readonly outputPerMillion: number;
	/** USD per 1,000,000 cache-read input tokens. */
	readonly cacheReadPerMillion: number;
	/** USD per 1,000,000 cache-write / cache-creation input tokens. */
	readonly cacheWritePerMillion: number;
	readonly cacheWrite1hPerMillion?: number;
	readonly cacheWrite12hPerMillion?: number;
	readonly missingReadRate?: boolean;
	readonly missingWriteRate?: boolean;
	/** When true, marks a self-hosted / local zero-cost model ($0.00). */
	readonly local?: boolean;
}

/**
 * User-configurable override entry in `aexus.ade.finOps.modelPricingOverrides`.
 * Keys may be exact model IDs, glob patterns (`*`), or regex literals (`/pattern/flags`).
 * Partial rates inherit published rates only when the underlying model is known.
 */
export interface IModelPricingOverrideEntry {
	/** Exact public model ID behind a private gateway alias. */
	readonly officialModel?: string;
	readonly inputPerMillion?: number;
	readonly outputPerMillion?: number;
	readonly cacheReadPerMillion?: number;
	readonly cacheWritePerMillion?: number;
	/** Optional context window capacity override in tokens (e.g. 64000, 128000, 200000, 1000000). */
	readonly contextWindowTokens?: number;
	/** Mark this model or pattern as a local / self-hosted zero-cost model ($0.00). */
	readonly local?: boolean;
}

export type AdeModelPricingOverrides = Readonly<Record<string, IModelPricingOverrideEntry>>;

export type ModelPricingResolutionSource =
	| 'override'
	| 'override_local'
	| 'local_free'
	| 'catalog'
	| 'engine_default'
	| 'unrecognized'
	| 'fallback';

export interface IResolvedModelPricing {
	readonly rate: IModelTokenPricingRate;
	readonly isLocalFree: boolean;
	readonly recognized: boolean;
	readonly source: ModelPricingResolutionSource;
	readonly matchedPattern?: string;
	readonly matchRuleId?: string;
	readonly unrecognizedModel?: string;
	readonly appliedLongContextTier?: boolean;
	readonly sourceUrl?: string;
}

export type IResolvedModelTokenPricing = IResolvedModelPricing;

export interface ITokenCostEstimateInput {
	readonly inputTokens: number;
	readonly outputTokens: number;
	readonly cacheReadTokens?: number;
	readonly cacheWriteTokens?: number;
	readonly cacheWrite1hTokens?: number;
	readonly cacheWrite12hTokens?: number;
	readonly nowMs?: number;
	/** Optional total token count used to detect OpenAI-style inclusive `inputTokens` containing `cacheReadTokens`. */
	readonly totalTokens?: number;
	readonly model?: string;
	readonly engineId?: string;
	readonly reasoningEffort?: string;
	readonly overrides?: AdeModelPricingOverrides;
}

export interface ITokenCostEstimateResult extends IResolvedModelPricing {
	readonly costUsd: number;
	/** True whenever a non-local model cost was computed from the pricing catalog / override rather than a provider bill. */
	readonly estimated: boolean;
}

export const ADE_MODEL_PRICING_OVERRIDES_JSON_SCHEMA = {
	type: 'object',
	additionalProperties: {
		type: 'object',
		additionalProperties: false,
		properties: {
			officialModel: {
				type: 'string',
				description: 'Public API model ID used for this gateway alias. Includes cache and context tiers.',
			},
			inputPerMillion: {
				type: 'number',
				minimum: 0,
				description: 'USD per 1,000,000 non-cached input tokens.',
			},
			outputPerMillion: {
				type: 'number',
				minimum: 0,
				description: 'USD per 1,000,000 output tokens.',
			},
			cacheReadPerMillion: {
				type: 'number',
				minimum: 0,
				description: 'USD per 1,000,000 cache-read input tokens.',
			},
			cacheWritePerMillion: {
				type: 'number',
				minimum: 0,
				description: 'USD per 1,000,000 cache-write / cache-creation input tokens.',
			},
			contextWindowTokens: {
				type: 'integer',
				minimum: 4096,
				maximum: 10000000,
				description: 'Optional context window capacity in tokens (e.g. 64000, 128000, 200000, 1000000) used by the context indicator.',
			},
			local: {
				type: 'boolean',
				description: 'Set true to treat matching models as self-hosted / local zero-cost ($0.00).',
			},
		},
	},
} as const;

const ZERO_LOCAL_RATE: IModelTokenPricingRate = Object.freeze({
	inputPerMillion: 0,
	outputPerMillion: 0,
	cacheReadPerMillion: 0,
	cacheWritePerMillion: 0,
	local: true,
});

const ZERO_UNRECOGNIZED_RATE: IModelTokenPricingRate = Object.freeze({
	inputPerMillion: 0,
	outputPerMillion: 0,
	cacheReadPerMillion: 0,
	cacheWritePerMillion: 0,
	local: false,
});

// Context size hints only. Never infer a price from an engine name.
export const ADE_ENGINE_DEFAULT_PRICING_MODELS: Readonly<Record<string, string>> = Object.freeze({
	'aexus-claude': 'claude-opus-4-6',
	'claude': 'claude-opus-4-6',
	'aexus-codex': 'gpt-5.3-codex',
	'codex': 'gpt-5.3-codex',
	'aexus-kilo': 'claude-sonnet-4-6',
	'kilo': 'claude-sonnet-4-6',
	'aexus-opencode': 'qwen3-coder',
	'opencode': 'qwen3-coder',
	'aexus-dsh': 'deepseek-r1',
	'dsh': 'deepseek-r1',
	'aexus-antigravity': 'gemini-2.5-pro',
	'antigravity': 'gemini-2.5-pro',
	'aexus-cline': 'claude-sonnet-4-6',
	'cline': 'claude-sonnet-4-6',
	'aexus-pi': 'gpt-5.2',
	'pi': 'gpt-5.2',
});

// Broad family matches are appropriate only for the context meter. The billing
// catalog requires an exact model or a known, normalized snapshot identifier.
const contextWindows: readonly [RegExp, number][] = [
	[/(?:^|[-/.])deepseek[-_.\s]?v?4(?:[._-]1)?[-_.\s]?flash(?=$|[-_.\s/:])/i, 1_000_000],
	[/(?:^|[-/.])deepseek[-_.\s]?v?4(?:[-_.\s]?(?:pro|chat))?(?=$|[-_.\s/:])/i, 1_000_000],
	[/(?:^|[-/.])deepseek[-_.\s]?(?:r1|reasoner|r1[-_.\s]?distill|r1[-_.\s]?zero)(?=$|[-_.\s/:])/i, 64_000],
	[/(?:^|[-/.])deepseek[-_.\s]?v?3[._-]2(?:[-_.\s]?(?:speciale|exp|chat|reasoner))?(?=$|[-_.\s/:])/i, 128_000],
	[/(?:^|[-/.])deepseek[-_.\s]?v?3[._-]1(?=$|[-_.\s/:])/i, 128_000],
	[/(?:^|[-/.])deepseek[-_.\s]?v?3(?=$|[-_.\s/:])/i, 64_000],
	[/(?:^|[-/.])deepseek[-_.\s]?chat(?=$|[-_.\s/:])/i, 64_000],
	[/(?:^|[-/.])deepseek[-_.\s]?coder[-_.\s]?v?2(?=$|[-_.\s/:])/i, 128_000],
	[/(?:^|[-/.])deepseek[-_.\s]?coder(?=$|[-_.\s/:])/i, 64_000],
	[/(?:^|[-/.])deepseek[-_.\s]?flash(?=$|[-_.\s/:])/i, 1_000_000],
	[/(?:^|[-/.])deepseek(?=$|[-_.\s/:])/i, 64_000],
	[/(?:^|[-/.])claude[-_.\s]?(?:fable|mythos)(?:[-_.\s]?5(?:[._-]2)?)?(?=$|[-_.\s/:])/i, 1_000_000],
	[/(?:^|[-/.])claude[-_.\s]?opus[-_.\s]?5(?:[._-]5)?(?=$|[-_.\s/:])/i, 1_000_000],
	[/(?:^|[-/.])claude[-_.\s]?sonnet[-_.\s]?5(?:[._-]5)?(?=$|[-_.\s/:])/i, 1_000_000],
	[/(?:^|[-/.])claude[-_.\s]?haiku[-_.\s]?5(?:[._-]5)?(?=$|[-_.\s/:])/i, 500_000],
	[/(?:^|[-/.])claude[-_.\s]?(?:opus[-_.\s]?4[._-][5-9]|4[._-][5-9][-_.\s]?opus)(?=$|[-_.\s/:])/i, 200_000],
	[/(?:^|[-/.])claude[-_.\s]?(?:opus[-_.\s]?4(?:[._-][0-4])?|4(?:[._-][0-4])?[-_.\s]?opus|3[-_.\s]?opus)(?=$|[-_.\s/:])/i, 200_000],
	[/(?:^|[-/.])claude[-_.\s]?(?:sonnet[-_.\s]?[34](?:[._-][0-9])?|[34](?:[._-][0-9])?[-_.\s]?sonnet)(?=$|[-_.\s/:])/i, 200_000],
	[/(?:^|[-/.])claude[-_.\s]?(?:haiku[-_.\s]?4(?:[._-][5-9])?|4(?:[._-][5-9])?[-_.\s]?haiku)(?=$|[-_.\s/:])/i, 200_000],
	[/(?:^|[-/.])claude[-_.\s]?(?:3[._-]5[-_.\s]?haiku|haiku[-_.\s]?3[._-]5)(?=$|[-_.\s/:])/i, 200_000],
	[/(?:^|[-/.])claude[-_.\s]?(?:3[-_.\s]?haiku|haiku[-_.\s]?3)(?=$|[-_.\s/:])/i, 200_000],
	[/(?:^|[-/.])(?:claude[-_.\s]?)?opus(?=$|[-_.\s/:])/i, 200_000],
	[/(?:^|[-/.])(?:claude[-_.\s]?)?sonnet(?=$|[-_.\s/:])/i, 200_000],
	[/(?:^|[-/.])(?:claude[-_.\s]?)?haiku(?=$|[-_.\s/:])/i, 200_000],
	[/(?:^|[-/.])gpt[-_.\s]?6(?:[._-]2)?[-_.\s]?astra(?=$|[-_.\s/:])/i, 1_000_000],
	[/(?:^|[-/.])gpt[-_.\s]?(?:6(?:[._-]1)?|5[._-]6)[-_.\s]?sol(?=$|[-_.\s/:])/i, 1_000_000],
	[/(?:^|[-/.])gpt[-_.\s]?(?:6(?:[._-]1)?|5[._-]6)[-_.\s]?terra(?=$|[-_.\s/:])/i, 1_000_000],
	[/(?:^|[-/.])gpt[-_.\s]?6[-_.\s]?luna(?=$|[-_.\s/:])/i, 500_000],
	[/(?:^|[-/.])gpt[-_.\s]?6(?:[._-]\d+)?(?=$|[-_.\s/:])/i, 1_000_000],
	[/(?:^|[-/.])gpt[-_.\s]?5[._-]6(?=$|[-_.\s/:])/i, 1_000_000],
	[/(?:^|[-/.])gpt[-_.\s]?5[._-]5(?=$|[-_.\s/:])/i, 1_000_000],
	[/(?:^|[-/.])gpt[-_.\s]?oss(?:[-_.\s]?\d+b)?(?=$|[-_.\s/:])/i, 128_000],
	[/(?:^|[-/.])gpt[-_.\s]?5[._-]4[-_.\s]?pro(?=$|[-_.\s/:])/i, 1_000_000],
	[/(?:^|[-/.])gpt[-_.\s]?5[._-]4[-_.\s]?mini(?=$|[-_.\s/:])/i, 400_000],
	[/(?:^|[-/.])gpt[-_.\s]?5[._-]4[-_.\s]?nano(?=$|[-_.\s/:])/i, 400_000],
	[/(?:^|[-/.])gpt[-_.\s]?5[._-]4(?=$|[-_.\s/:])/i, 1_000_000],
	[/(?:^|[-/.])gpt[-_.\s]?5[._-]3[-_.\s]?codex[-_.\s]?spark(?=$|[-_.\s/:])/i, 128_000],
	[/(?:^|[-/.])gpt[-_.\s]?5[._-]3(?:[-_.\s]?codex)?(?=$|[-_.\s/:])/i, 400_000],
	[/(?:^|[-/.])gpt[-_.\s]?5[._-]2[-_.\s]?pro(?=$|[-_.\s/:])/i, 400_000],
	[/(?:^|[-/.])gpt[-_.\s]?5[._-]2(?:[-_.\s]?codex)?(?=$|[-_.\s/:])/i, 400_000],
	[/(?:^|[-/.])gpt[-_.\s]?5[._-]1[-_.\s]?(?:codex[-_.\s]?)?mini(?=$|[-_.\s/:])/i, 400_000],
	[/(?:^|[-/.])gpt[-_.\s]?5[._-]1(?:[-_.\s]?codex)?(?=$|[-_.\s/:])/i, 400_000],
	[/(?:^|[-/.])gpt[-_.\s]?5[-_.\s]?pro(?=$|[-_.\s/:])/i, 400_000],
	[/(?:^|[-/.])gpt[-_.\s]?5[-_.\s]?mini(?=$|[-_.\s/:])/i, 400_000],
	[/(?:^|[-/.])gpt[-_.\s]?5[-_.\s]?nano(?=$|[-_.\s/:])/i, 400_000],
	[/(?:^|[-/.])gpt[-_.\s]?5(?:[-_.\s]?codex)?(?=$|[-_.\s/:])/i, 400_000],
	[/(?:^|[-/.])codex[-_.\s]?mini(?=$|[-_.\s/:])/i, 200_000],
	[/(?:^|[-/.])gpt[-_.\s]?4[._-]1[-_.\s]?mini(?=$|[-_.\s/:])/i, 1_000_000],
	[/(?:^|[-/.])gpt[-_.\s]?4[._-]1[-_.\s]?nano(?=$|[-_.\s/:])/i, 1_000_000],
	[/(?:^|[-/.])gpt[-_.\s]?4[._-]1(?=$|[-_.\s/:])/i, 1_000_000],
	[/(?:^|[-/.])gpt[-_.\s]?4o[-_.\s]?mini(?=$|[-_.\s/:])/i, 128_000],
	[/(?:^|[-/.])gpt[-_.\s]?4o(?=$|[-_.\s/:])/i, 128_000],
	[/(?:^|[-/.])gpt[-_.\s]?4[-_.\s]?turbo(?=$|[-_.\s/:])/i, 128_000],
	[/(?:^|[-/.])gpt[-_.\s]?4[-_.\s]?32k(?=$|[-_.\s/:])/i, 32_768],
	[/(?:^|[-/.])gpt[-_.\s]?4(?=$|[-_.\s/:])/i, 8_192],
	[/(?:^|[-/.])gpt[-_.\s]?3[._-]5(?=$|[-_.\s/:])/i, 16_384],
	[/(?:^|[-/.])o4[-_.\s]?mini(?=$|[-_.\s/:])/i, 200_000],
	[/(?:^|[-/.])o3[-_.\s]?pro(?=$|[-_.\s/:])/i, 200_000],
	[/(?:^|[-/.])o3[-_.\s]?mini(?=$|[-_.\s/:])/i, 200_000],
	[/(?:^|[-/.])o3(?=$|[-_.\s/:])/i, 200_000],
	[/(?:^|[-/.])o1[-_.\s]?pro(?=$|[-_.\s/:])/i, 200_000],
	[/(?:^|[-/.])o1[-_.\s]?mini(?=$|[-_.\s/:])/i, 128_000],
	[/(?:^|[-/.])o1[-_.\s]?preview(?=$|[-_.\s/:])/i, 128_000],
	[/(?:^|[-/.])o1(?=$|[-_.\s/:])/i, 200_000],
	[/(?:^|[-/.])gemini[-_.\s]?pro[-_.\s]?orchestrator(?:[-_.\s]?(?:neon|argon|carbon|hydrogen))?(?=$|[-_.\s/:])/i, 1_000_000],
	[/(?:^|[-/.])gemini[-_.\s]?4[-_.\s]?(?:argon|neon)(?=$|[-_.\s/:])/i, 1_000_000],
	[/(?:^|[-/.])gemini[-_.\s]?4[-_.\s]?carbon(?=$|[-_.\s/:])/i, 1_000_000],
	[/(?:^|[-/.])gemini[-_.\s]?4[-_.\s]?hydrogen(?=$|[-_.\s/:])/i, 1_000_000],
	[/(?:^|[-/.])gemini[-_.\s]?4(?:[._-]\d+)?[-_.\s]?flash(?=$|[-_.\s/:])/i, 1_000_000],
	[/(?:^|[-/.])gemini[-_.\s]?4(?=$|[-_.\s/:])/i, 1_000_000],
	[/(?:^|[-/.])gemini[-_.\s]?3(?:[._-]\d+)?[-_.\s]?pro(?=$|[-_.\s/:])/i, 1_000_000],
	[/(?:^|[-/.])gemini[-_.\s]?3(?:[._-]\d+)?[-_.\s]?flash(?=$|[-_.\s/:])/i, 1_000_000],
	[/(?:^|[-/.])gemini[-_.\s]?2[._-]5[-_.\s]?pro(?=$|[-_.\s/:])/i, 1_000_000],
	[/(?:^|[-/.])gemini[-_.\s]?2[._-]5[-_.\s]?flash[-_.\s]?lite(?=$|[-_.\s/:])/i, 1_000_000],
	[/(?:^|[-/.])gemini[-_.\s]?2[._-]5[-_.\s]?flash(?=$|[-_.\s/:])/i, 1_000_000],
	[/(?:^|[-/.])gemini[-_.\s]?2(?:[._-]0)?[-_.\s]?flash[-_.\s]?lite(?=$|[-_.\s/:])/i, 1_000_000],
	[/(?:^|[-/.])gemini[-_.\s]?2(?:[._-]0)?[-_.\s]?flash(?=$|[-_.\s/:])/i, 1_000_000],
	[/(?:^|[-/.])gemini[-_.\s]?1[._-]5[-_.\s]?pro(?=$|[-_.\s/:])/i, 2_000_000],
	[/(?:^|[-/.])gemini[-_.\s]?1[._-]5[-_.\s]?flash(?=$|[-_.\s/:])/i, 1_000_000],
	[/(?:^|[-/.])gemini[-_.\s]?pro(?=$|[-_.\s/:])/i, 1_000_000],
	[/(?:^|[-/.])gemini[-_.\s]?flash(?=$|[-_.\s/:])/i, 1_000_000],
	[/(?:^|[-/.])qwen[-_.\s]?4[-_.\s]?max(?=$|[-_.\s/:])/i, 1_000_000],
	[/(?:^|[-/.])qwen[-_.\s]?4[-_.\s]?coder(?=$|[-_.\s/:])/i, 1_000_000],
	[/(?:^|[-/.])qwen[-_.\s]?3[._-]8[-_.\s]?max(?=$|[-_.\s/:])/i, 1_000_000],
	[/(?:^|[-/.])qwen[-_.\s]?4(?=$|[-_.\s/:])/i, 1_000_000],
	[/(?:^|[-/.])qwen[-_.\s]?long(?=$|[-_.\s/:])/i, 1_000_000],
	[/(?:^|[-/.])qwen[-_.\s]?3[-_.\s]?coder(?:[-_.\s]?(?:plus|flash|\d+b))?(?=$|[-_.\s/:])/i, 256_000],
	[/(?:^|[-/.])qwen[-_.\s]?3[-_.\s]?max(?=$|[-_.\s/:])/i, 256_000],
	[/(?:^|[-/.])qwen[-_.\s]?3[-_.\s]?235b(?:[-_.\s]?a22b)?(?=$|[-_.\s/:])/i, 128_000],
	[/(?:^|[-/.])qwen[-_.\s]?3[-_.\s]?32b(?=$|[-_.\s/:])/i, 128_000],
	[/(?:^|[-/.])qwen[-_.\s]?2[._-]5[-_.\s]?coder(?=$|[-_.\s/:])/i, 128_000],
	[/(?:^|[-/.])qwen[-_.\s]?coder(?=$|[-_.\s/:])/i, 128_000],
	[/(?:^|[-/.])qwen[-_.\s]?max(?=$|[-_.\s/:])/i, 128_000],
	[/(?:^|[-/.])qwen[-_.\s]?plus(?=$|[-_.\s/:])/i, 128_000],
	[/(?:^|[-/.])qwen[-_.\s]?turbo(?=$|[-_.\s/:])/i, 1_000_000],
	[/(?:^|[-/.])qwq(?:[-_.\s]?(?:32b|plus))?(?=$|[-_.\s/:])/i, 128_000],
	[/(?:^|[-/.])qwen[-_.\s]?3(?=$|[-_.\s/:])/i, 128_000],
	[/(?:^|[-/.])qwen[-_.\s]?2[._-]5(?=$|[-_.\s/:])/i, 128_000],
	[/(?:^|[-/.])qwen(?=$|[-_.\s/:])/i, 128_000],
	[/(?:^|[-/.])glm[-_.\s]?5(?:[-_.\s]?plus)?(?=$|[-_.\s/:])/i, 500_000],
	[/(?:^|[-/.])glm[-_.\s]?4[._-]7(?=$|[-_.\s/:])/i, 200_000],
	[/(?:^|[-/.])glm[-_.\s]?4[._-]6(?=$|[-_.\s/:])/i, 200_000],
	[/(?:^|[-/.])glm[-_.\s]?4[._-]5[-_.\s]?air(?=$|[-_.\s/:])/i, 128_000],
	[/(?:^|[-/.])glm[-_.\s]?4[._-]5(?=$|[-_.\s/:])/i, 128_000],
	[/(?:^|[-/.])glm[-_.\s]?4[-_.\s]?plus(?=$|[-_.\s/:])/i, 128_000],
	[/(?:^|[-/.])glm[-_.\s]?4[-_.\s]?flash(?=$|[-_.\s/:])/i, 128_000],
	[/(?:^|[-/.])glm[-_.\s]?4(?=$|[-_.\s/:])/i, 128_000],
	[/(?:^|[-/.])glm(?=$|[-_.\s/:])/i, 128_000],
	[/(?:^|[-/.])kimi[-_.\s]?k3(?:[._-]1)?(?:[-_.\s]?pro)?(?=$|[-_.\s/:])/i, 1_000_000],
	[/(?:^|[-/.])kimi[-_.\s]?k2(?:[._-]5)?[-_.\s]?thinking(?=$|[-_.\s/:])/i, 256_000],
	[/(?:^|[-/.])kimi[-_.\s]?k2[._-]5(?=$|[-_.\s/:])/i, 256_000],
	[/(?:^|[-/.])kimi[-_.\s]?k2(?=$|[-_.\s/:])/i, 128_000],
	[/(?:^|[-/.])moonshot[-_.\s]?v1[-_.\s]?128k(?=$|[-_.\s/:])/i, 128_000],
	[/(?:^|[-/.])moonshot[-_.\s]?v1[-_.\s]?32k(?=$|[-_.\s/:])/i, 32_000],
	[/(?:^|[-/.])moonshot[-_.\s]?v1[-_.\s]?8k(?=$|[-_.\s/:])/i, 8_000],
	[/(?:^|[-/.])moonshot(?:[-_.\s]?v1)?(?=$|[-_.\s/:])/i, 128_000],
	[/(?:^|[-/.])minimax[-_.\s]?m2[._-]5(?=$|[-_.\s/:])/i, 200_000],
	[/(?:^|[-/.])minimax[-_.\s]?m2(?=$|[-_.\s/:])/i, 200_000],
	[/(?:^|[-/.])minimax[-_.\s]?m1(?=$|[-_.\s/:])/i, 1_000_000],
	[/(?:^|[-/.])minimax(?=$|[-_.\s/:])/i, 200_000],
	[/(?:^|[-/.])grok[-_.\s]?4[._-]5[-_.\s]?fast(?=$|[-_.\s/:])/i, 2_000_000],
	[/(?:^|[-/.])grok[-_.\s]?4[._-]5(?=$|[-_.\s/:])/i, 1_000_000],
	[/(?:^|[-/.])grok[-_.\s]?code(?:[-_.\s]?fast(?:[-_.\s]?1)?)?(?=$|[-_.\s/:])/i, 256_000],
	[/(?:^|[-/.])grok[-_.\s]?4[-_.\s]?fast(?=$|[-_.\s/:])/i, 2_000_000],
	[/(?:^|[-/.])grok[-_.\s]?4(?=$|[-_.\s/:])/i, 256_000],
	[/(?:^|[-/.])grok[-_.\s]?3[-_.\s]?mini(?=$|[-_.\s/:])/i, 128_000],
	[/(?:^|[-/.])grok[-_.\s]?3(?=$|[-_.\s/:])/i, 128_000],
	[/(?:^|[-/.])grok(?=$|[-_.\s/:])/i, 128_000],
	[/(?:^|[-/.])codestral(?=$|[-_.\s/:])/i, 256_000],
	[/(?:^|[-/.])devstral(?=$|[-_.\s/:])/i, 128_000],
	[/(?:^|[-/.])mistral[-_.\s]?large(?=$|[-_.\s/:])/i, 128_000],
	[/(?:^|[-/.])mistral[-_.\s]?small(?=$|[-_.\s/:])/i, 128_000],
	[/(?:^|[-/.])mixtral(?=$|[-_.\s/:])/i, 32_768],
	[/(?:^|[-/.])mistral[-_.\s]?7b(?=$|[-_.\s/:])/i, 32_768],
	[/(?:^|[-/.])llama[-_.\s]?4(?=$|[-_.\s/:])/i, 1_000_000],
	[/(?:^|[-/.])llama[-_.\s]?3[._-]3(?:[-_.\s]?70b)?(?=$|[-_.\s/:])/i, 128_000],
	[/(?:^|[-/.])llama[-_.\s]?3[._-]2(?=$|[-_.\s/:])/i, 128_000],
	[/(?:^|[-/.])llama[-_.\s]?3[._-]1(?=$|[-_.\s/:])/i, 128_000],
	[/(?:^|[-/.])llama[-_.\s]?3(?=$|[-_.\s/:])/i, 8_192],
	[/(?:^|[-/.])gemma[-_.\s]?3(?=$|[-_.\s/:])/i, 128_000],
	[/(?:^|[-/.])gemma[-_.\s]?2(?=$|[-_.\s/:])/i, 8_192],
	[/(?:^|[-/.])phi[-_.\s]?4(?=$|[-_.\s/:])/i, 16_384],
	[/(?:^|[-/.])phi[-_.\s]?3(?=$|[-_.\s/:])/i, 128_000],
];

const LOCAL_ZERO_COST_PREFIXES = [
	'ollama/',
	'ollama:',
	'local/',
	'local:',
	'lmstudio/',
	'lmstudio:',
	'lm-studio/',
	'lm-studio:',
	'vllm/',
	'vllm:',
	'llamacpp/',
	'llama.cpp/',
	'mlx/',
	'mlx-community/',
	'localhost/',
	'localhost:',
	'127.0.0.1/',
	'127.0.0.1:',
	'self-hosted/',
	'selfhosted/',
	'sglang/',
];

const LOCAL_ZERO_COST_SUFFIXES = [
	':local',
	':free',
	'@local',
	'(local)',
	'[local]',
];

const GATEWAY_PREFIX_RE = /^(?:(?:accounts\/fireworks\/models|publishers\/(?:google|anthropic)\/models|models|openrouter|volcengine|siliconflow|bailian|bedrock|vertex(?:_ai|-ai)?|anthropic|openai|google|deepseek|x-ai|xai|moonshot|zhipu(?:ai)?|minimax|qwen|alibaba|aliyun|dashscope|azure|together|fireworks|groq|perplexity|mistralai|meta-llama|nvidia|cloudflare|github|proxy|gateway)\/|(?:us|eu|apac)\.anthropic\.|anthropic\.)/i;

/**
 * Unwraps raw model strings (including DSH JSON tuple IDs like `["deepseek-official","deepseek-r1"]`)
 * into normalized lowercase candidate keys for pricing lookup.
 */
export function normalizePricingModelCandidates(model: string | undefined): {
	readonly raw: string;
	readonly stripped: string;
	readonly canonical: string;
	readonly inlineThinking: boolean;
} {
	let trimmed = (model ?? '').trim();
	const lowTrimmed = trimmed.toLowerCase();
	if (!trimmed || lowTrimmed === 'default' || lowTrimmed === 'auto') {
		return { raw: '', stripped: '', canonical: '', inlineThinking: false };
	}
	// Handle DSH tuple format `["provider", "model"]`
	if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
		try {
			const parsed = JSON.parse(trimmed) as unknown;
			if (Array.isArray(parsed)) {
				const parts = parsed.map(p => (typeof p === 'string' ? p.trim() : '')).filter(Boolean);
				if (parts.length >= 2) {
					trimmed = `${parts[0]}/${parts[1]}`;
				} else if (parts.length === 1) {
					trimmed = parts[0];
				}
			}
		} catch {
			// Keep original trimmed value if not valid JSON
		}
	}
	const raw = trimmed.toLowerCase();

	// Strip stacked gateway/provider prefixes (e.g. `openrouter/deepseek/deepseek-r1`, `us.anthropic.claude-sonnet-4-5`)
	let unprefixed = raw;
	for (let i = 0; i < 4; i++) {
		const next = unprefixed.replace(GATEWAY_PREFIX_RE, '');
		if (next === unprefixed) {
			break;
		}
		unprefixed = next;
	}

	const lastSlash = unprefixed.lastIndexOf('/');
	const stripped = lastSlash >= 0 ? unprefixed.slice(lastSlash + 1) : unprefixed;

	const inlineThinking = /(?:^|[:_./\s(\[-])(?:thinking|think|reasoner|reasoning)(?:$|[:_./\s)\]-])/i.test(stripped);

	// Canonical form: normalize whitespace/underscores to hyphens, strip context tags, date stamps, version tags, and trailing effort/thinking tags
	let canonical = stripped
		.replace(/[\s_]+/g, '-')
		.replace(/\[[0-9.]+[km]\]/gi, '')
		.replace(/:(?:thinking|high|xhigh|medium|low|none|latest|beta|free|local)$/i, '')
		.replace(/-v\d+(?::\d+)?$/i, '')
		.replace(/@\d{6,8}$/i, '')
		.replace(/-20\d{2}-?\d{2}(?:-?\d{2})?(?=$|[-:])/g, '')
		.replace(/-(?:24|25|26|27)\d{4}(?=$|[-:])/g, '')
		.replace(/-(?:thinking|high|xhigh|medium|low|none)$/i, '')
		.replace(/-(?:preview|exp)(?:-\d{2,4}(?:-\d{2})?)?$/i, '')
		.replace(/-instruct$/i, '')
		.replace(/-+/g, '-')
		.replace(/^-+|-+$/g, '');

	// Strip standalone context-size suffixes except for models where it identifies the pricing tier (gpt-4-32k, moonshot-v1-*)
	if (!/^gpt-4-32k$/i.test(canonical) && !/^moonshot-v1-/i.test(canonical)) {
		canonical = canonical
			.replace(/-(?:4|8|16|24|32|48|64|96|128|160|200|256|300|400|512)k$/i, '')
			.replace(/-(?:1|2)m$/i, '')
			.replace(/-+/g, '-')
			.replace(/^-+|-+$/g, '');
	}

	return { raw, stripped, canonical, inlineThinking };
}

/**
 * Returns true if the model string matches a well-known local / self-hosted / free zero-cost pattern.
 */
export function isBuiltInLocalZeroCostModel(model: string | undefined): boolean {
	const { raw, stripped } = normalizePricingModelCandidates(model);
	if (!raw) {
		return false;
	}
	for (const prefix of LOCAL_ZERO_COST_PREFIXES) {
		if (raw.startsWith(prefix)) {
			return true;
		}
	}
	for (const suffix of LOCAL_ZERO_COST_SUFFIXES) {
		if (raw.endsWith(suffix) || stripped.endsWith(suffix)) {
			return true;
		}
	}
	return false;
}

function wildcardMatches(pattern: string, text: string): boolean {
	if (!pattern || !text) {
		return false;
	}
	if (pattern === '*') {
		return true;
	}
	if (!pattern.includes('*')) {
		return text === pattern;
	}
	const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
	try {
		return new RegExp(`^${escaped}$`, 'i').test(text);
	} catch {
		return false;
	}
}

function parseOverrideRegex(key: string): RegExp | undefined {
	const trimmed = key.trim();
	const m = /^\/(.+)\/([gimsuy]*)$/.exec(trimmed);
	if (!m) {
		return undefined;
	}
	// Strip stateful `g`/`y` flags so repeated `.test()` calls are deterministic
	const safeFlags = m[2].replace(/[gy]/g, '');
	try {
		return new RegExp(m[1], safeFlags);
	} catch {
		return undefined;
	}
}

function finiteNonNegative(value: unknown): number | undefined {
	return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function modelWindow(model: string | undefined): number | undefined {
	const { raw, stripped, canonical } = normalizePricingModelCandidates(model);
	return contextWindows.find(([pattern]) => pattern.test(canonical) || pattern.test(stripped) || pattern.test(raw))?.[1];
}

function matchUserOverride(
	model: string | undefined,
	engineId: string | undefined,
	overrides: AdeModelPricingOverrides | undefined,
): { readonly pattern: string; readonly entry: IModelPricingOverrideEntry } | undefined {
	if (!overrides || typeof overrides !== 'object') {
		return undefined;
	}
	const trimmedOriginal = (model ?? '').trim();
	const { raw, stripped, canonical } = normalizePricingModelCandidates(model);
	const fallbackModel = !raw && engineId ? engineId : undefined;
	const candidates = Array.from(new Set([raw, stripped, canonical, fallbackModel?.toLowerCase() ?? ''].filter(Boolean)));
	const regexCandidates = Array.from(new Set([trimmedOriginal, raw, stripped, canonical, fallbackModel ?? ''].filter(Boolean)));
	if (candidates.length === 0) {
		return undefined;
	}

	const entries: Array<{
		readonly key: string;
		readonly normalized: string;
		readonly regex?: RegExp;
		readonly entry: IModelPricingOverrideEntry;
	}> = [];
	for (const [key, entry] of Object.entries(overrides)) {
		if (!entry || typeof entry !== 'object') {
			continue;
		}
		const normalized = key.trim().toLowerCase();
		if (normalized) {
			entries.push({ key, normalized, regex: parseOverrideRegex(key), entry });
		}
	}
	if (entries.length === 0) {
		return undefined;
	}

	// 1. Exact matches first (raw model ID beats stripped/canonical ID)
	for (const candidate of candidates) {
		const exact = entries.find(e => !e.regex && !e.normalized.includes('*') && e.normalized === candidate);
		if (exact) {
			return { pattern: exact.key, entry: exact.entry };
		}
	}

	// 2. Custom `/regex/flags` overrides
	for (const item of entries) {
		if (!item.regex) {
			continue;
		}
		for (const candidate of regexCandidates) {
			if (item.regex.test(candidate)) {
				return { pattern: item.key, entry: item.entry };
			}
		}
	}

	// 3. Wildcard / glob matches sorted by literal specificity descending
	const wildcardEntries = entries
		.filter(e => !e.regex && e.normalized.includes('*'))
		.sort((a, b) => b.normalized.replace(/\*/g, '').length - a.normalized.replace(/\*/g, '').length);
	for (const item of wildcardEntries) {
		for (const candidate of candidates) {
			if (wildcardMatches(item.normalized, candidate)) {
				return { pattern: item.key, entry: item.entry };
			}
		}
	}

	return undefined;
}

export function resolveModelTokenPricingRate(
	model?: string,
	engineId?: string,
	overrides?: AdeModelPricingOverrides,
	_reasoningEffort?: string,
	promptTokens = 0,
	nowMs = Date.now(),
): IResolvedModelPricing {
	const user = matchUserOverride(model, engineId, overrides);
	const custom = user?.entry;
	const { stripped, canonical } = normalizePricingModelCandidates(custom?.officialModel || model);
	const official = lookupOfficialRate(stripped, canonical, promptTokens, nowMs);
	const tier = official?.tier;
	const factor = official?.multiplier ?? 1;
	const input = finiteNonNegative(custom?.inputPerMillion);
	const output = finiteNonNegative(custom?.outputPerMillion);
	const read = finiteNonNegative(custom?.cacheReadPerMillion);
	const write = finiteNonNegative(custom?.cacheWritePerMillion);
	const overridden = input !== undefined || output !== undefined || read !== undefined || write !== undefined;
	if (custom?.local || (!tier && !overridden && isBuiltInLocalZeroCostModel(model))) {
		return { rate: ZERO_LOCAL_RATE, isLocalFree: true, recognized: true, source: custom?.local ? 'override_local' : 'local_free', matchedPattern: user?.pattern };
	}
	if (!tier && (input === undefined || output === undefined)) {
		return { rate: ZERO_UNRECOGNIZED_RATE, isLocalFree: false, recognized: false, source: 'unrecognized', unrecognizedModel: model?.trim() || undefined };
	}

	const inputPerMillion = input ?? tier!.input * factor;
	const outputPerMillion = output ?? tier!.output * factor;
	const rate: IModelTokenPricingRate = {
		inputPerMillion, outputPerMillion,
		cacheReadPerMillion: read ?? (tier?.read ?? 0) * factor,
		cacheWritePerMillion: write ?? (tier?.write ?? 0) * factor,
		cacheWrite1hPerMillion: write ?? (tier?.write1h === undefined ? undefined : tier.write1h * factor),
		cacheWrite12hPerMillion: write ?? (tier?.write12h === undefined ? undefined : tier.write12h * factor),
		missingReadRate: read === undefined && tier?.read === undefined,
		missingWriteRate: write === undefined && tier?.write === undefined,
	};
	const free = !inputPerMillion && !outputPerMillion && !rate.cacheReadPerMillion && !rate.cacheWritePerMillion;
	const rule = overridden ? user?.pattern : official?.id;
	return {
		rate, recognized: true, isLocalFree: free, source: overridden ? 'override' : 'catalog',
		matchedPattern: rule, matchRuleId: rule, sourceUrl: overridden ? undefined : official?.url,
		appliedLongContextTier: official?.long || undefined,
	};
}

/**
 * Canonicalizes provider token usage into non-cached `inputTokens` + `cacheReadTokens` + `cacheWriteTokens` + `outputTokens`:
 * - OpenAI/Codex/Gemini/DeepSeek payloads frequently report `inputTokens` INCLUSIVE of `cacheReadTokens`.
 * - Detects inclusive payloads when `(input + output + cacheWrite) <= totalTokens < (input + output + cacheRead + cacheWrite)`
 *   OR when `totalTokens === 0` on OpenAI/Codex/Gemini/DeepSeek families with `inputTokens >= cacheReadTokens`.
 */
export function normalizeNonCachedInputTokens(params: {
	readonly inputTokens: number;
	readonly outputTokens: number;
	readonly cacheReadTokens?: number;
	readonly cacheWriteTokens?: number;
	readonly totalTokens?: number;
	readonly model?: string;
	readonly engineId?: string;
}): {
	readonly inputTokens: number;
	readonly outputTokens: number;
	readonly cacheReadTokens: number;
	readonly cacheWriteTokens: number;
	readonly totalTokens: number;
	readonly inputIncludedCacheRead: boolean;
} {
	const rawInput = Math.max(0, Number.isFinite(params.inputTokens) ? params.inputTokens : 0);
	const outputTokens = Math.max(0, Number.isFinite(params.outputTokens) ? params.outputTokens : 0);
	const cacheReadTokens = Math.max(0, Number.isFinite(params.cacheReadTokens ?? 0) ? (params.cacheReadTokens ?? 0) : 0);
	const cacheWriteTokens = Math.max(0, Number.isFinite(params.cacheWriteTokens ?? 0) ? (params.cacheWriteTokens ?? 0) : 0);
	const reportedTotal = Math.max(0, Number.isFinite(params.totalTokens ?? 0) ? (params.totalTokens ?? 0) : 0);

	const normalizedEngine = (params.engineId ?? '').trim().toLowerCase();
	const normalizedModel = (params.model ?? '').trim().toLowerCase();
	const isOpenAiInclusiveFamily = /^(?:aexus-)?(?:codex|openai)$/.test(normalizedEngine)
		|| /(?:^|[/:_.-])(?:gpt-|codex|o[134](?:$|[/:_.-]))/.test(normalizedModel);
	const inputIncludedCacheRead = cacheReadTokens > 0
		&& rawInput >= cacheReadTokens
		&& (
			(reportedTotal > 0
				&& (rawInput + outputTokens + cacheWriteTokens) <= reportedTotal
				&& (rawInput + outputTokens + cacheReadTokens + cacheWriteTokens) > reportedTotal)
			|| (reportedTotal === 0 && isOpenAiInclusiveFamily)
		);
	const inputTokens = inputIncludedCacheRead
		? Math.max(0, rawInput - cacheReadTokens)
		: rawInput;
	const canonicalSum = inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens;
	const totalTokens = reportedTotal > 0 ? Math.max(reportedTotal, canonicalSum) : canonicalSum;
	return {
		inputTokens,
		outputTokens,
		cacheReadTokens,
		cacheWriteTokens,
		totalTokens,
		inputIncludedCacheRead,
	};
}

// Usage is normalized before tier selection. Neither the CLI subscription price
// nor a reasoning-effort selector changes the public text-token unit prices.
export function estimateTokenCostUsd(params: ITokenCostEstimateInput): ITokenCostEstimateResult {
	const usage = normalizeNonCachedInputTokens(params);
	const { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens } = usage;
	const prompt = inputTokens + cacheReadTokens + cacheWriteTokens;
	const resolved = resolveModelTokenPricingRate(params.model, params.engineId, params.overrides, params.reasoningEffort, prompt, params.nowMs);
	const { rate } = resolved;
	if (resolved.isLocalFree || !resolved.recognized) {
		return { ...resolved, costUsd: 0, estimated: false };
	}
	const hour = Math.min(cacheWriteTokens, Math.max(0, params.cacheWrite1hTokens ?? 0));
	const twelveHours = Math.min(cacheWriteTokens - hour, Math.max(0, params.cacheWrite12hTokens ?? 0));
	const short = cacheWriteTokens - hour - twelveHours;
	if ((cacheReadTokens && rate.missingReadRate) || (short && rate.missingWriteRate)
		|| (hour && rate.cacheWrite1hPerMillion === undefined) || (twelveHours && rate.cacheWrite12hPerMillion === undefined)
		|| usage.totalTokens > prompt + outputTokens) {
		return { ...resolved, recognized: false, source: 'unrecognized', costUsd: 0, estimated: false };
	}
	const amount = inputTokens * rate.inputPerMillion + outputTokens * rate.outputPerMillion
		+ cacheReadTokens * rate.cacheReadPerMillion + short * rate.cacheWritePerMillion
		+ hour * (rate.cacheWrite1hPerMillion ?? 0) + twelveHours * (rate.cacheWrite12hPerMillion ?? 0);
	return { ...resolved, costUsd: Math.round(amount * 1e6) / 1e12, estimated: true };
}

const DEFAULT_UNSPECIFIED_CONTEXT_WINDOW_TOKENS = 200_000;
const DEFAULT_UNKNOWN_CLOUD_CONTEXT_WINDOW_TOKENS = 128_000;
const DEFAULT_UNKNOWN_LOCAL_CONTEXT_WINDOW_TOKENS = 32_768;

function clampContextWindowTokens(tokens: number): number {
	return Math.max(4_096, Math.min(10_000_000, Math.round(tokens)));
}

/**
 * Parses explicit context-window size tags embedded in model IDs such as
 * `[1m]`, `-1m`, `:2m`, `-64k`, `-128k`, `-32k`, `[256k]`, `moonshot-v1-8k`.
 */
export function parseExplicitModelContextWindowTag(model: string | undefined): number | undefined {
	const { raw, stripped } = normalizePricingModelCandidates(model);
	if (!raw) {
		return undefined;
	}
	for (const candidate of [stripped, raw]) {
		const mMatch = /(?:^|[\[\s:_(@-])(\d+(?:\.\d+)?)m(?:[\]\s)@_-]|$)/i.exec(candidate);
		if (mMatch) {
			const val = Number.parseFloat(mMatch[1]);
			if (Number.isFinite(val) && val >= 0.5 && val <= 10) {
				return clampContextWindowTokens(val * 1_000_000);
			}
		}
		const kMatch = /(?:^|[\[\s:_(@-])(4|8|16|24|32|48|64|96|128|160|200|256|300|400|512)k(?:[\]\s)@_-]|$)/i.exec(candidate);
		if (kMatch) {
			const val = Number.parseInt(kMatch[1], 10);
			if (Number.isFinite(val) && val >= 4) {
				return clampContextWindowTokens(val * 1_000);
			}
		}
	}
	return undefined;
}

/**
 * Resolves the real context window capacity (in tokens) for a model across all vendors & engines:
 * 1. User settings override (`aexus.ade.finOps.modelPricingOverrides.<pattern>.contextWindowTokens`).
 * 2. Explicit size tag embedded in model ID (`[1m]`, `-64k`, `-128k`, `-32k`, etc.).
 * 3. Unified multi-vendor regex model catalog (works for both cloud models and local mirrors like `ollama/deepseek-r1`).
 * 4. Conservative local/self-hosted fallback (`32,768`) when model is local and family is unknown.
 * 5. Engine representative default model catalog lookup (e.g. `dsh` -> 64k, `codex` -> 400k, `antigravity` -> 1M).
 * 6. Realistic cloud fallback (`128,000`) for unrecognized named cloud models, or `200,000` when both model and engine are omitted.
 */
export function resolveModelContextWindowTokens(
	model?: string,
	engineId?: string,
	overrides?: AdeModelPricingOverrides,
): number {
	const userMatch = matchUserOverride(model, engineId, overrides);
	if (userMatch && typeof userMatch.entry.contextWindowTokens === 'number' && Number.isFinite(userMatch.entry.contextWindowTokens) && userMatch.entry.contextWindowTokens > 0) {
		return clampContextWindowTokens(userMatch.entry.contextWindowTokens);
	}

	const explicitTag = parseExplicitModelContextWindowTag(model);
	if (explicitTag !== undefined) {
		return explicitTag;
	}

	const catalogMatch = modelWindow(model);
	if (catalogMatch) {
		return catalogMatch;
	}

	if (isBuiltInLocalZeroCostModel(model)) {
		return DEFAULT_UNKNOWN_LOCAL_CONTEXT_WINDOW_TOKENS;
	}

	const { raw } = normalizePricingModelCandidates(model);
	const normalizedEngine = engineId?.trim().toLowerCase();
	if (!raw && normalizedEngine && ADE_ENGINE_DEFAULT_PRICING_MODELS[normalizedEngine]) {
		const engineCatalogMatch = modelWindow(ADE_ENGINE_DEFAULT_PRICING_MODELS[normalizedEngine]);
		if (engineCatalogMatch) {
			return engineCatalogMatch;
		}
	}
	if (raw) {
		return DEFAULT_UNKNOWN_CLOUD_CONTEXT_WINDOW_TOKENS;
	}
	return DEFAULT_UNSPECIFIED_CONTEXT_WINDOW_TOKENS;
}

/**
 * Formats a USD amount with an optional `~` prefix when the figure includes token-estimated spend.
 */
export function formatFinOpsUsd(costUsd: number, options?: { readonly estimated?: boolean; readonly compact?: boolean }): string {
	const safe = Math.max(0, Number.isFinite(costUsd) ? costUsd : 0);
	const prefix = options?.estimated && safe > 0 ? '~$' : '$';
	if (safe > 0 && safe < 1 && (options?.compact || safe < 0.01)) {
		if (safe < 0.000001) { return '<' + prefix + '0.000001'; }
		return prefix + safe.toFixed(6).replace(/(\.\d{2}\d*?)0+$/, '$1');
	}
	return `${prefix}${safe.toFixed(2)}`;
}

/**
 * Formats a FinOps estimate result into a user-facing cost label:
 * - `'无法识别该模型'` (or `'Unrecognized model'` when `locale === 'en'`) when `!est.recognized`
 * - `'Free'` when `est.isLocalFree`
 * - `formatFinOpsUsd(est.costUsd, ...)` otherwise.
 */
export function formatFinOpsCostOrUnrecognized(
	est: ITokenCostEstimateResult,
	options?: { readonly compact?: boolean; readonly locale?: 'zh' | 'en'; readonly estimated?: boolean },
): string {
	if (!est.recognized) {
		return options?.locale === 'zh' ? '无法识别该模型' : 'Unrecognized model';
	}
	if (est.isLocalFree) {
		return 'Free';
	}
	return formatFinOpsUsd(est.costUsd, {
		compact: options?.compact,
		estimated: options?.estimated,
	});
}
