/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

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
	/** When true, marks a self-hosted / local zero-cost model ($0.00). */
	readonly local?: boolean;
}

/**
 * User-configurable override entry in `aexus.ade.finOps.modelPricingOverrides`.
 * Keys may be exact model IDs, glob patterns (`*`), or regex literals (`/pattern/flags`).
 * Partial rates inherit remaining cache rates from the matched built-in rate (or standard ratios).
 */
export interface IModelPricingOverrideEntry {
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
}

export type IResolvedModelTokenPricing = IResolvedModelPricing;

export interface ITokenCostEstimateInput {
	readonly inputTokens: number;
	readonly outputTokens: number;
	readonly cacheReadTokens?: number;
	readonly cacheWriteTokens?: number;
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

export interface IModelPricingRegexRule {
	readonly id: string;
	readonly pattern: RegExp;
	readonly rate: IModelTokenPricingRate;
	/** Optional rate applied when reasoning/thinking effort is high/xhigh/max/thinking or inline thinking tag is present. */
	readonly reasoningRate?: IModelTokenPricingRate;
	/** Optional rate applied when reasoning/thinking effort is explicitly disabled (`none`/`off`). */
	readonly nonReasoningRate?: IModelTokenPricingRate;
	/** Optional prompt token threshold above which `longContextRate` applies (e.g. 200_000 for Claude / Gemini). */
	readonly longContextThresholdTokens?: number;
	/** Optional per-million rate applied when prompt tokens exceed `longContextThresholdTokens`. */
	readonly longContextRate?: IModelTokenPricingRate;
	/** True maximum context window capacity in tokens for this model family. */
	readonly contextWindowTokens: number;
}

export const ADE_MODEL_PRICING_OVERRIDES_JSON_SCHEMA = {
	type: 'object',
	additionalProperties: {
		type: 'object',
		additionalProperties: false,
		properties: {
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
				description: 'Optional context window capacity in tokens (e.g. 64000, 128000, 200000, 1000000) used by the Mission context heatbar.',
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

/**
 * Legacy conservative cloud fallback rate kept for backwards compatibility when neither
 * model nor engine is specified. Named unrecognized models NEVER use this rate.
 */
export const DEFAULT_FALLBACK_CLOUD_RATE: IModelTokenPricingRate = Object.freeze({
	inputPerMillion: 2.0,
	outputPerMillion: 8.0,
	cacheReadPerMillion: 0.2,
	cacheWritePerMillion: 2.5,
});

/**
 * Default representative model per Aexus Agent engine used ONLY when an engine
 * emits token counts without reporting any active model ID.
 */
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

function r(
	inputPerMillion: number,
	outputPerMillion: number,
	cacheReadPerMillion: number,
	cacheWritePerMillion: number,
): IModelTokenPricingRate {
	return Object.freeze({ inputPerMillion, outputPerMillion, cacheReadPerMillion, cacheWritePerMillion });
}

const DEEPSEEK_REASONER_RATE = r(0.55, 2.19, 0.14, 0.55);
const DEEPSEEK_V32_RATE = r(0.28, 0.42, 0.028, 0.28);
const DEEPSEEK_V3_CHAT_RATE = r(0.27, 1.1, 0.07, 0.27);
const CLAUDE_SONNET_STD_RATE = r(3.0, 15.0, 0.3, 3.75);
const CLAUDE_SONNET_LONG_RATE = r(6.0, 22.5, 0.6, 7.5);
const GEMINI_PRO_STD_RATE = r(1.25, 10.0, 0.3125, 1.25);
const GEMINI_PRO_LONG_RATE = r(2.5, 15.0, 0.625, 2.5);

/**
 * Ordered declarative Regex Rule Table for official real-API per-million-token pricing.
 * More specific variants MUST appear before broader family rules.
 * All patterns are case-insensitive and tested against normalized canonical model IDs.
 */
export const ADE_MODEL_PRICING_REGEX_RULES: readonly IModelPricingRegexRule[] = Object.freeze([
	// ── DeepSeek (case-insensitive, variant + reasoning/thinking effort aware) ──────────
	{
		id: 'deepseek-v4.1-flash',
		pattern: /(?:^|[-/.])deepseek[-_.\s]?v?4(?:[._-]1)?[-_.\s]?flash(?=$|[-_.\s/:])/i,
		rate: r(0.14, 0.56, 0.035, 0.14),
		contextWindowTokens: 1_000_000,
	},
	{
		id: 'deepseek-v4',
		pattern: /(?:^|[-/.])deepseek[-_.\s]?v?4(?:[-_.\s]?(?:pro|chat))?(?=$|[-_.\s/:])/i,
		rate: r(0.4, 1.6, 0.08, 0.4),
		reasoningRate: DEEPSEEK_REASONER_RATE,
		contextWindowTokens: 1_000_000,
	},
	{
		id: 'deepseek-r1-reasoner',
		pattern: /(?:^|[-/.])deepseek[-_.\s]?(?:r1|reasoner|r1[-_.\s]?distill|r1[-_.\s]?zero)(?=$|[-_.\s/:])/i,
		rate: DEEPSEEK_REASONER_RATE,
		contextWindowTokens: 64_000,
	},
	{
		id: 'deepseek-v3.2',
		pattern: /(?:^|[-/.])deepseek[-_.\s]?v?3[._-]2(?:[-_.\s]?(?:speciale|exp|chat|reasoner))?(?=$|[-_.\s/:])/i,
		rate: DEEPSEEK_V32_RATE,
		contextWindowTokens: 128_000,
	},
	{
		id: 'deepseek-v3.1',
		pattern: /(?:^|[-/.])deepseek[-_.\s]?v?3[._-]1(?=$|[-_.\s/:])/i,
		rate: DEEPSEEK_V3_CHAT_RATE,
		reasoningRate: DEEPSEEK_REASONER_RATE,
		contextWindowTokens: 128_000,
	},
	{
		id: 'deepseek-v3',
		pattern: /(?:^|[-/.])deepseek[-_.\s]?v?3(?=$|[-_.\s/:])/i,
		rate: DEEPSEEK_V3_CHAT_RATE,
		reasoningRate: DEEPSEEK_REASONER_RATE,
		contextWindowTokens: 64_000,
	},
	{
		id: 'deepseek-chat',
		pattern: /(?:^|[-/.])deepseek[-_.\s]?chat(?=$|[-_.\s/:])/i,
		rate: DEEPSEEK_V3_CHAT_RATE,
		reasoningRate: DEEPSEEK_REASONER_RATE,
		contextWindowTokens: 64_000,
	},
	{
		id: 'deepseek-coder-v2',
		pattern: /(?:^|[-/.])deepseek[-_.\s]?coder[-_.\s]?v?2(?=$|[-_.\s/:])/i,
		rate: DEEPSEEK_V3_CHAT_RATE,
		contextWindowTokens: 128_000,
	},
	{
		id: 'deepseek-coder',
		pattern: /(?:^|[-/.])deepseek[-_.\s]?coder(?=$|[-_.\s/:])/i,
		rate: DEEPSEEK_V3_CHAT_RATE,
		contextWindowTokens: 64_000,
	},
	{
		id: 'deepseek-flash',
		pattern: /(?:^|[-/.])deepseek[-_.\s]?flash(?=$|[-_.\s/:])/i,
		rate: r(0.14, 0.56, 0.035, 0.14),
		contextWindowTokens: 128_000,
	},
	{
		id: 'deepseek-generic',
		pattern: /(?:^|[-/.])deepseek(?=$|[-_.\s/:])/i,
		rate: DEEPSEEK_V3_CHAT_RATE,
		reasoningRate: DEEPSEEK_REASONER_RATE,
		contextWindowTokens: 64_000,
	},

	// ── Anthropic Claude (with 0.1x cacheRead, 1.25x cacheWrite & >200k long-context tier) ──
	{
		id: 'claude-fable-mythos',
		pattern: /(?:^|[-/.])claude[-_.\s]?(?:fable|mythos)(?:[-_.\s]?5(?:[._-]2)?)?(?=$|[-_.\s/:])/i,
		rate: r(6.0, 30.0, 0.6, 7.5),
		contextWindowTokens: 1_000_000,
	},
	{
		id: 'claude-opus-5',
		pattern: /(?:^|[-/.])claude[-_.\s]?opus[-_.\s]?5(?:[._-]5)?(?=$|[-_.\s/:])/i,
		rate: r(5.0, 25.0, 0.5, 6.25),
		contextWindowTokens: 1_000_000,
	},
	{
		id: 'claude-sonnet-5',
		pattern: /(?:^|[-/.])claude[-_.\s]?sonnet[-_.\s]?5(?:[._-]5)?(?=$|[-_.\s/:])/i,
		rate: CLAUDE_SONNET_STD_RATE,
		longContextThresholdTokens: 200_000,
		longContextRate: CLAUDE_SONNET_LONG_RATE,
		contextWindowTokens: 1_000_000,
	},
	{
		id: 'claude-haiku-5',
		pattern: /(?:^|[-/.])claude[-_.\s]?haiku[-_.\s]?5(?:[._-]5)?(?=$|[-_.\s/:])/i,
		rate: r(0.8, 4.0, 0.08, 1.0),
		contextWindowTokens: 500_000,
	},
	{
		id: 'claude-opus-4.5-4.9',
		pattern: /(?:^|[-/.])claude[-_.\s]?(?:opus[-_.\s]?4[._-][5-9]|4[._-][5-9][-_.\s]?opus)(?=$|[-_.\s/:])/i,
		rate: r(5.0, 25.0, 0.5, 6.25),
		contextWindowTokens: 200_000,
	},
	{
		id: 'claude-opus-4-4.1',
		pattern: /(?:^|[-/.])claude[-_.\s]?(?:opus[-_.\s]?4(?:[._-][0-4])?|4(?:[._-][0-4])?[-_.\s]?opus|3[-_.\s]?opus)(?=$|[-_.\s/:])/i,
		rate: r(15.0, 75.0, 1.5, 18.75),
		contextWindowTokens: 200_000,
	},
	{
		id: 'claude-sonnet-4-3.x',
		pattern: /(?:^|[-/.])claude[-_.\s]?(?:sonnet[-_.\s]?[34](?:[._-][0-9])?|[34](?:[._-][0-9])?[-_.\s]?sonnet)(?=$|[-_.\s/:])/i,
		rate: CLAUDE_SONNET_STD_RATE,
		longContextThresholdTokens: 200_000,
		longContextRate: CLAUDE_SONNET_LONG_RATE,
		contextWindowTokens: 200_000,
	},
	{
		id: 'claude-haiku-4.5-4.9',
		pattern: /(?:^|[-/.])claude[-_.\s]?(?:haiku[-_.\s]?4(?:[._-][5-9])?|4(?:[._-][5-9])?[-_.\s]?haiku)(?=$|[-_.\s/:])/i,
		rate: r(1.0, 5.0, 0.1, 1.25),
		contextWindowTokens: 200_000,
	},
	{
		id: 'claude-haiku-3.5',
		pattern: /(?:^|[-/.])claude[-_.\s]?(?:3[._-]5[-_.\s]?haiku|haiku[-_.\s]?3[._-]5)(?=$|[-_.\s/:])/i,
		rate: r(0.8, 4.0, 0.08, 1.0),
		contextWindowTokens: 200_000,
	},
	{
		id: 'claude-haiku-3',
		pattern: /(?:^|[-/.])claude[-_.\s]?(?:3[-_.\s]?haiku|haiku[-_.\s]?3)(?=$|[-_.\s/:])/i,
		rate: r(0.25, 1.25, 0.025, 0.3125),
		contextWindowTokens: 200_000,
	},
	{
		id: 'claude-opus-alias',
		pattern: /(?:^|[-/.])(?:claude[-_.\s]?)?opus(?=$|[-_.\s/:])/i,
		rate: r(5.0, 25.0, 0.5, 6.25),
		contextWindowTokens: 200_000,
	},
	{
		id: 'claude-sonnet-alias',
		pattern: /(?:^|[-/.])(?:claude[-_.\s]?)?sonnet(?=$|[-_.\s/:])/i,
		rate: CLAUDE_SONNET_STD_RATE,
		longContextThresholdTokens: 200_000,
		longContextRate: CLAUDE_SONNET_LONG_RATE,
		contextWindowTokens: 200_000,
	},
	{
		id: 'claude-haiku-alias',
		pattern: /(?:^|[-/.])(?:claude[-_.\s]?)?haiku(?=$|[-_.\s/:])/i,
		rate: r(1.0, 5.0, 0.1, 1.25),
		contextWindowTokens: 200_000,
	},

	// ── OpenAI / Codex ──────────────────────────────────────────────────────────────────
	{
		id: 'gpt-6-astra',
		pattern: /(?:^|[-/.])gpt[-_.\s]?6(?:[._-]2)?[-_.\s]?astra(?=$|[-_.\s/:])/i,
		rate: r(3.0, 15.0, 0.3, 3.0),
		contextWindowTokens: 1_000_000,
	},
	{
		id: 'gpt-6-sol',
		pattern: /(?:^|[-/.])gpt[-_.\s]?(?:6(?:[._-]1)?|5[._-]6)[-_.\s]?sol(?=$|[-_.\s/:])/i,
		rate: r(2.0, 12.0, 0.2, 2.0),
		contextWindowTokens: 1_000_000,
	},
	{
		id: 'gpt-6-terra',
		pattern: /(?:^|[-/.])gpt[-_.\s]?(?:6(?:[._-]1)?|5[._-]6)[-_.\s]?terra(?=$|[-_.\s/:])/i,
		rate: r(1.25, 8.0, 0.125, 1.25),
		contextWindowTokens: 1_000_000,
	},
	{
		id: 'gpt-6-luna',
		pattern: /(?:^|[-/.])gpt[-_.\s]?6[-_.\s]?luna(?=$|[-_.\s/:])/i,
		rate: r(0.6, 3.0, 0.06, 0.6),
		contextWindowTokens: 500_000,
	},
	{
		id: 'gpt-6',
		pattern: /(?:^|[-/.])gpt[-_.\s]?6(?:[._-]\d+)?(?=$|[-_.\s/:])/i,
		rate: r(2.0, 12.0, 0.2, 2.0),
		contextWindowTokens: 1_000_000,
	},
	{
		id: 'gpt-5.6',
		pattern: /(?:^|[-/.])gpt[-_.\s]?5[._-]6(?=$|[-_.\s/:])/i,
		rate: r(2.0, 12.0, 0.2, 2.0),
		contextWindowTokens: 1_000_000,
	},
	{
		id: 'gpt-5.5',
		pattern: /(?:^|[-/.])gpt[-_.\s]?5[._-]5(?=$|[-_.\s/:])/i,
		rate: r(2.0, 12.0, 0.2, 2.0),
		contextWindowTokens: 1_000_000,
	},
	{
		id: 'gpt-oss',
		pattern: /(?:^|[-/.])gpt[-_.\s]?oss(?:[-_.\s]?\d+b)?(?=$|[-_.\s/:])/i,
		rate: r(0.15, 0.6, 0.0375, 0.15),
		contextWindowTokens: 128_000,
	},
	{
		id: 'gpt-5.4-pro',
		pattern: /(?:^|[-/.])gpt[-_.\s]?5[._-]4[-_.\s]?pro(?=$|[-_.\s/:])/i,
		rate: r(15.0, 120.0, 1.5, 15.0),
		contextWindowTokens: 1_000_000,
	},
	{
		id: 'gpt-5.4-mini',
		pattern: /(?:^|[-/.])gpt[-_.\s]?5[._-]4[-_.\s]?mini(?=$|[-_.\s/:])/i,
		rate: r(0.75, 4.5, 0.075, 0.75),
		contextWindowTokens: 400_000,
	},
	{
		id: 'gpt-5.4-nano',
		pattern: /(?:^|[-/.])gpt[-_.\s]?5[._-]4[-_.\s]?nano(?=$|[-_.\s/:])/i,
		rate: r(0.2, 1.25, 0.02, 0.2),
		contextWindowTokens: 400_000,
	},
	{
		id: 'gpt-5.4',
		pattern: /(?:^|[-/.])gpt[-_.\s]?5[._-]4(?=$|[-_.\s/:])/i,
		rate: r(2.5, 15.0, 0.25, 2.5),
		contextWindowTokens: 1_000_000,
	},
	{
		id: 'gpt-5.3-codex-spark',
		pattern: /(?:^|[-/.])gpt[-_.\s]?5[._-]3[-_.\s]?codex[-_.\s]?spark(?=$|[-_.\s/:])/i,
		rate: r(0.5, 3.0, 0.05, 0.5),
		contextWindowTokens: 128_000,
	},
	{
		id: 'gpt-5.3-codex',
		pattern: /(?:^|[-/.])gpt[-_.\s]?5[._-]3(?:[-_.\s]?codex)?(?=$|[-_.\s/:])/i,
		rate: r(1.75, 14.0, 0.175, 1.75),
		contextWindowTokens: 400_000,
	},
	{
		id: 'gpt-5.2-pro',
		pattern: /(?:^|[-/.])gpt[-_.\s]?5[._-]2[-_.\s]?pro(?=$|[-_.\s/:])/i,
		rate: r(15.0, 120.0, 1.5, 15.0),
		contextWindowTokens: 400_000,
	},
	{
		id: 'gpt-5.2',
		pattern: /(?:^|[-/.])gpt[-_.\s]?5[._-]2(?:[-_.\s]?codex)?(?=$|[-_.\s/:])/i,
		rate: r(1.75, 14.0, 0.175, 1.75),
		contextWindowTokens: 400_000,
	},
	{
		id: 'gpt-5.1-codex-mini',
		pattern: /(?:^|[-/.])gpt[-_.\s]?5[._-]1[-_.\s]?(?:codex[-_.\s]?)?mini(?=$|[-_.\s/:])/i,
		rate: r(0.25, 2.0, 0.025, 0.25),
		contextWindowTokens: 400_000,
	},
	{
		id: 'gpt-5.1',
		pattern: /(?:^|[-/.])gpt[-_.\s]?5[._-]1(?:[-_.\s]?codex)?(?=$|[-_.\s/:])/i,
		rate: r(1.25, 10.0, 0.125, 1.25),
		contextWindowTokens: 400_000,
	},
	{
		id: 'gpt-5-pro',
		pattern: /(?:^|[-/.])gpt[-_.\s]?5[-_.\s]?pro(?=$|[-_.\s/:])/i,
		rate: r(15.0, 120.0, 1.5, 15.0),
		contextWindowTokens: 400_000,
	},
	{
		id: 'gpt-5-mini',
		pattern: /(?:^|[-/.])gpt[-_.\s]?5[-_.\s]?mini(?=$|[-_.\s/:])/i,
		rate: r(0.25, 2.0, 0.025, 0.25),
		contextWindowTokens: 400_000,
	},
	{
		id: 'gpt-5-nano',
		pattern: /(?:^|[-/.])gpt[-_.\s]?5[-_.\s]?nano(?=$|[-_.\s/:])/i,
		rate: r(0.05, 0.4, 0.005, 0.05),
		contextWindowTokens: 400_000,
	},
	{
		id: 'gpt-5',
		pattern: /(?:^|[-/.])gpt[-_.\s]?5(?:[-_.\s]?codex)?(?=$|[-_.\s/:])/i,
		rate: r(1.25, 10.0, 0.125, 1.25),
		contextWindowTokens: 400_000,
	},
	{
		id: 'codex-mini',
		pattern: /(?:^|[-/.])codex[-_.\s]?mini(?=$|[-_.\s/:])/i,
		rate: r(1.5, 6.0, 0.375, 1.5),
		contextWindowTokens: 200_000,
	},
	{
		id: 'gpt-4.1-mini',
		pattern: /(?:^|[-/.])gpt[-_.\s]?4[._-]1[-_.\s]?mini(?=$|[-_.\s/:])/i,
		rate: r(0.4, 1.6, 0.1, 0.4),
		contextWindowTokens: 1_000_000,
	},
	{
		id: 'gpt-4.1-nano',
		pattern: /(?:^|[-/.])gpt[-_.\s]?4[._-]1[-_.\s]?nano(?=$|[-_.\s/:])/i,
		rate: r(0.1, 0.4, 0.025, 0.1),
		contextWindowTokens: 1_000_000,
	},
	{
		id: 'gpt-4.1',
		pattern: /(?:^|[-/.])gpt[-_.\s]?4[._-]1(?=$|[-_.\s/:])/i,
		rate: r(2.0, 8.0, 0.5, 2.0),
		contextWindowTokens: 1_000_000,
	},
	{
		id: 'gpt-4o-mini',
		pattern: /(?:^|[-/.])gpt[-_.\s]?4o[-_.\s]?mini(?=$|[-_.\s/:])/i,
		rate: r(0.15, 0.6, 0.075, 0.15),
		contextWindowTokens: 128_000,
	},
	{
		id: 'gpt-4o',
		pattern: /(?:^|[-/.])gpt[-_.\s]?4o(?=$|[-_.\s/:])/i,
		rate: r(2.5, 10.0, 1.25, 2.5),
		contextWindowTokens: 128_000,
	},
	{
		id: 'gpt-4-turbo',
		pattern: /(?:^|[-/.])gpt[-_.\s]?4[-_.\s]?turbo(?=$|[-_.\s/:])/i,
		rate: r(10.0, 30.0, 5.0, 10.0),
		contextWindowTokens: 128_000,
	},
	{
		id: 'gpt-4-32k',
		pattern: /(?:^|[-/.])gpt[-_.\s]?4[-_.\s]?32k(?=$|[-_.\s/:])/i,
		rate: r(60.0, 120.0, 30.0, 60.0),
		contextWindowTokens: 32_768,
	},
	{
		id: 'gpt-4',
		pattern: /(?:^|[-/.])gpt[-_.\s]?4(?=$|[-_.\s/:])/i,
		rate: r(30.0, 60.0, 15.0, 30.0),
		contextWindowTokens: 8_192,
	},
	{
		id: 'gpt-3.5',
		pattern: /(?:^|[-/.])gpt[-_.\s]?3[._-]5(?=$|[-_.\s/:])/i,
		rate: r(0.5, 1.5, 0.25, 0.5),
		contextWindowTokens: 16_384,
	},
	{
		id: 'o4-mini',
		pattern: /(?:^|[-/.])o4[-_.\s]?mini(?=$|[-_.\s/:])/i,
		rate: r(1.1, 4.4, 0.275, 1.1),
		contextWindowTokens: 200_000,
	},
	{
		id: 'o3-pro',
		pattern: /(?:^|[-/.])o3[-_.\s]?pro(?=$|[-_.\s/:])/i,
		rate: r(20.0, 80.0, 5.0, 20.0),
		contextWindowTokens: 200_000,
	},
	{
		id: 'o3-mini',
		pattern: /(?:^|[-/.])o3[-_.\s]?mini(?=$|[-_.\s/:])/i,
		rate: r(1.1, 4.4, 0.275, 1.1),
		contextWindowTokens: 200_000,
	},
	{
		id: 'o3',
		pattern: /(?:^|[-/.])o3(?=$|[-_.\s/:])/i,
		rate: r(2.0, 8.0, 0.5, 2.0),
		contextWindowTokens: 200_000,
	},
	{
		id: 'o1-pro',
		pattern: /(?:^|[-/.])o1[-_.\s]?pro(?=$|[-_.\s/:])/i,
		rate: r(150.0, 600.0, 75.0, 150.0),
		contextWindowTokens: 200_000,
	},
	{
		id: 'o1-mini',
		pattern: /(?:^|[-/.])o1[-_.\s]?mini(?=$|[-_.\s/:])/i,
		rate: r(1.1, 4.4, 0.55, 1.1),
		contextWindowTokens: 128_000,
	},
	{
		id: 'o1-preview',
		pattern: /(?:^|[-/.])o1[-_.\s]?preview(?=$|[-_.\s/:])/i,
		rate: r(15.0, 60.0, 7.5, 15.0),
		contextWindowTokens: 128_000,
	},
	{
		id: 'o1',
		pattern: /(?:^|[-/.])o1(?=$|[-_.\s/:])/i,
		rate: r(15.0, 60.0, 7.5, 15.0),
		contextWindowTokens: 200_000,
	},

	// ── Google Gemini (with >200k long-context tier on Pro models) ───────────────────────
	{
		id: 'gemini-pro-orchestrator',
		pattern: /(?:^|[-/.])gemini[-_.\s]?pro[-_.\s]?orchestrator(?:[-_.\s]?(?:neon|argon|carbon|hydrogen))?(?=$|[-_.\s/:])/i,
		rate: r(2.0, 12.0, 0.2, 2.0),
		longContextThresholdTokens: 200_000,
		longContextRate: r(4.0, 18.0, 0.4, 4.0),
		contextWindowTokens: 1_000_000,
	},
	{
		id: 'gemini-4-argon-neon',
		pattern: /(?:^|[-/.])gemini[-_.\s]?4[-_.\s]?(?:argon|neon)(?=$|[-_.\s/:])/i,
		rate: r(2.0, 12.0, 0.2, 2.0),
		longContextThresholdTokens: 200_000,
		longContextRate: r(4.0, 18.0, 0.4, 4.0),
		contextWindowTokens: 1_000_000,
	},
	{
		id: 'gemini-4-carbon',
		pattern: /(?:^|[-/.])gemini[-_.\s]?4[-_.\s]?carbon(?=$|[-_.\s/:])/i,
		rate: r(1.5, 9.0, 0.15, 1.5),
		contextWindowTokens: 1_000_000,
	},
	{
		id: 'gemini-4-hydrogen',
		pattern: /(?:^|[-/.])gemini[-_.\s]?4[-_.\s]?hydrogen(?=$|[-_.\s/:])/i,
		rate: r(0.5, 2.5, 0.05, 0.5),
		contextWindowTokens: 1_000_000,
	},
	{
		id: 'gemini-4-flash',
		pattern: /(?:^|[-/.])gemini[-_.\s]?4(?:[._-]\d+)?[-_.\s]?flash(?=$|[-_.\s/:])/i,
		rate: r(0.5, 2.5, 0.05, 0.5),
		contextWindowTokens: 1_000_000,
	},
	{
		id: 'gemini-4',
		pattern: /(?:^|[-/.])gemini[-_.\s]?4(?=$|[-_.\s/:])/i,
		rate: r(2.0, 12.0, 0.2, 2.0),
		contextWindowTokens: 1_000_000,
	},
	{
		id: 'gemini-3-pro',
		pattern: /(?:^|[-/.])gemini[-_.\s]?3(?:[._-]\d+)?[-_.\s]?pro(?=$|[-_.\s/:])/i,
		rate: GEMINI_PRO_STD_RATE,
		longContextThresholdTokens: 200_000,
		longContextRate: GEMINI_PRO_LONG_RATE,
		contextWindowTokens: 1_000_000,
	},
	{
		id: 'gemini-3-flash',
		pattern: /(?:^|[-/.])gemini[-_.\s]?3(?:[._-]\d+)?[-_.\s]?flash(?=$|[-_.\s/:])/i,
		rate: r(0.3, 2.5, 0.075, 0.3),
		nonReasoningRate: r(0.15, 0.6, 0.0375, 0.15),
		contextWindowTokens: 1_000_000,
	},
	{
		id: 'gemini-2.5-pro',
		pattern: /(?:^|[-/.])gemini[-_.\s]?2[._-]5[-_.\s]?pro(?=$|[-_.\s/:])/i,
		rate: GEMINI_PRO_STD_RATE,
		longContextThresholdTokens: 200_000,
		longContextRate: GEMINI_PRO_LONG_RATE,
		contextWindowTokens: 1_000_000,
	},
	{
		id: 'gemini-2.5-flash-lite',
		pattern: /(?:^|[-/.])gemini[-_.\s]?2[._-]5[-_.\s]?flash[-_.\s]?lite(?=$|[-_.\s/:])/i,
		rate: r(0.1, 0.4, 0.025, 0.1),
		contextWindowTokens: 1_000_000,
	},
	{
		id: 'gemini-2.5-flash',
		pattern: /(?:^|[-/.])gemini[-_.\s]?2[._-]5[-_.\s]?flash(?=$|[-_.\s/:])/i,
		rate: r(0.3, 2.5, 0.075, 0.3),
		nonReasoningRate: r(0.15, 0.6, 0.0375, 0.15),
		contextWindowTokens: 1_000_000,
	},
	{
		id: 'gemini-2.0-flash-lite',
		pattern: /(?:^|[-/.])gemini[-_.\s]?2(?:[._-]0)?[-_.\s]?flash[-_.\s]?lite(?=$|[-_.\s/:])/i,
		rate: r(0.075, 0.3, 0.01875, 0.075),
		contextWindowTokens: 1_000_000,
	},
	{
		id: 'gemini-2.0-flash',
		pattern: /(?:^|[-/.])gemini[-_.\s]?2(?:[._-]0)?[-_.\s]?flash(?=$|[-_.\s/:])/i,
		rate: r(0.1, 0.4, 0.025, 0.1),
		contextWindowTokens: 1_000_000,
	},
	{
		id: 'gemini-1.5-pro',
		pattern: /(?:^|[-/.])gemini[-_.\s]?1[._-]5[-_.\s]?pro(?=$|[-_.\s/:])/i,
		rate: r(1.25, 5.0, 0.3125, 1.25),
		longContextThresholdTokens: 128_000,
		longContextRate: r(2.5, 10.0, 0.625, 2.5),
		contextWindowTokens: 2_000_000,
	},
	{
		id: 'gemini-1.5-flash',
		pattern: /(?:^|[-/.])gemini[-_.\s]?1[._-]5[-_.\s]?flash(?=$|[-_.\s/:])/i,
		rate: r(0.075, 0.3, 0.01875, 0.075),
		longContextThresholdTokens: 128_000,
		longContextRate: r(0.15, 0.6, 0.0375, 0.15),
		contextWindowTokens: 1_000_000,
	},
	{
		id: 'gemini-pro',
		pattern: /(?:^|[-/.])gemini[-_.\s]?pro(?=$|[-_.\s/:])/i,
		rate: GEMINI_PRO_STD_RATE,
		longContextThresholdTokens: 200_000,
		longContextRate: GEMINI_PRO_LONG_RATE,
		contextWindowTokens: 1_000_000,
	},
	{
		id: 'gemini-flash',
		pattern: /(?:^|[-/.])gemini[-_.\s]?flash(?=$|[-_.\s/:])/i,
		rate: r(0.3, 2.5, 0.075, 0.3),
		contextWindowTokens: 1_000_000,
	},

	// ── Qwen / Alibaba ──────────────────────────────────────────────────────────────────
	{
		id: 'qwen4-max',
		pattern: /(?:^|[-/.])qwen[-_.\s]?4[-_.\s]?max(?=$|[-_.\s/:])/i,
		rate: r(0.8, 3.2, 0.16, 0.8),
		contextWindowTokens: 1_000_000,
	},
	{
		id: 'qwen4-coder',
		pattern: /(?:^|[-/.])qwen[-_.\s]?4[-_.\s]?coder(?=$|[-_.\s/:])/i,
		rate: r(0.3, 1.2, 0.06, 0.3),
		contextWindowTokens: 1_000_000,
	},
	{
		id: 'qwen3.8-max',
		pattern: /(?:^|[-/.])qwen[-_.\s]?3[._-]8[-_.\s]?max(?=$|[-_.\s/:])/i,
		rate: r(0.8, 3.2, 0.16, 0.8),
		contextWindowTokens: 1_000_000,
	},
	{
		id: 'qwen4',
		pattern: /(?:^|[-/.])qwen[-_.\s]?4(?=$|[-_.\s/:])/i,
		rate: r(0.5, 2.0, 0.1, 0.5),
		contextWindowTokens: 1_000_000,
	},
	{
		id: 'qwen-long',
		pattern: /(?:^|[-/.])qwen[-_.\s]?long(?=$|[-_.\s/:])/i,
		rate: r(0.2, 0.8, 0.05, 0.2),
		contextWindowTokens: 1_000_000,
	},
	{
		id: 'qwen3-coder',
		pattern: /(?:^|[-/.])qwen[-_.\s]?3[-_.\s]?coder(?:[-_.\s]?(?:plus|flash|\d+b))?(?=$|[-_.\s/:])/i,
		rate: r(0.3, 1.2, 0.06, 0.3),
		contextWindowTokens: 256_000,
	},
	{
		id: 'qwen3-max',
		pattern: /(?:^|[-/.])qwen[-_.\s]?3[-_.\s]?max(?=$|[-_.\s/:])/i,
		rate: r(1.2, 6.0, 0.24, 1.2),
		contextWindowTokens: 256_000,
	},
	{
		id: 'qwen3-235b',
		pattern: /(?:^|[-/.])qwen[-_.\s]?3[-_.\s]?235b(?:[-_.\s]?a22b)?(?=$|[-_.\s/:])/i,
		rate: r(0.7, 2.8, 0.14, 0.7),
		contextWindowTokens: 128_000,
	},
	{
		id: 'qwen3-32b',
		pattern: /(?:^|[-/.])qwen[-_.\s]?3[-_.\s]?32b(?=$|[-_.\s/:])/i,
		rate: r(0.2, 0.6, 0.05, 0.2),
		contextWindowTokens: 128_000,
	},
	{
		id: 'qwen2.5-coder',
		pattern: /(?:^|[-/.])qwen[-_.\s]?2[._-]5[-_.\s]?coder(?=$|[-_.\s/:])/i,
		rate: r(0.3, 1.2, 0.06, 0.3),
		contextWindowTokens: 128_000,
	},
	{
		id: 'qwen-coder',
		pattern: /(?:^|[-/.])qwen[-_.\s]?coder(?=$|[-_.\s/:])/i,
		rate: r(0.3, 1.2, 0.06, 0.3),
		contextWindowTokens: 128_000,
	},
	{
		id: 'qwen-max',
		pattern: /(?:^|[-/.])qwen[-_.\s]?max(?=$|[-_.\s/:])/i,
		rate: r(1.2, 6.0, 0.24, 1.2),
		contextWindowTokens: 128_000,
	},
	{
		id: 'qwen-plus',
		pattern: /(?:^|[-/.])qwen[-_.\s]?plus(?=$|[-_.\s/:])/i,
		rate: r(0.4, 1.2, 0.08, 0.4),
		contextWindowTokens: 128_000,
	},
	{
		id: 'qwen-turbo',
		pattern: /(?:^|[-/.])qwen[-_.\s]?turbo(?=$|[-_.\s/:])/i,
		rate: r(0.1, 0.3, 0.02, 0.1),
		contextWindowTokens: 1_000_000,
	},
	{
		id: 'qwq',
		pattern: /(?:^|[-/.])qwq(?:[-_.\s]?(?:32b|plus))?(?=$|[-_.\s/:])/i,
		rate: r(0.2, 0.6, 0.05, 0.2),
		contextWindowTokens: 128_000,
	},
	{
		id: 'qwen3',
		pattern: /(?:^|[-/.])qwen[-_.\s]?3(?=$|[-_.\s/:])/i,
		rate: r(0.4, 1.2, 0.08, 0.4),
		contextWindowTokens: 128_000,
	},
	{
		id: 'qwen2.5',
		pattern: /(?:^|[-/.])qwen[-_.\s]?2[._-]5(?=$|[-_.\s/:])/i,
		rate: r(0.3, 0.9, 0.06, 0.3),
		contextWindowTokens: 128_000,
	},
	{
		id: 'qwen-generic',
		pattern: /(?:^|[-/.])qwen(?=$|[-_.\s/:])/i,
		rate: r(0.4, 1.2, 0.08, 0.4),
		contextWindowTokens: 128_000,
	},

	// ── Zhipu GLM ───────────────────────────────────────────────────────────────────────
	{
		id: 'glm-5',
		pattern: /(?:^|[-/.])glm[-_.\s]?5(?:[-_.\s]?plus)?(?=$|[-_.\s/:])/i,
		rate: r(0.5, 2.0, 0.1, 0.5),
		contextWindowTokens: 500_000,
	},
	{
		id: 'glm-4.7',
		pattern: /(?:^|[-/.])glm[-_.\s]?4[._-]7(?=$|[-_.\s/:])/i,
		rate: r(0.6, 2.2, 0.11, 0.6),
		contextWindowTokens: 200_000,
	},
	{
		id: 'glm-4.6',
		pattern: /(?:^|[-/.])glm[-_.\s]?4[._-]6(?=$|[-_.\s/:])/i,
		rate: r(0.6, 2.2, 0.11, 0.6),
		contextWindowTokens: 200_000,
	},
	{
		id: 'glm-4.5-air',
		pattern: /(?:^|[-/.])glm[-_.\s]?4[._-]5[-_.\s]?air(?=$|[-_.\s/:])/i,
		rate: r(0.2, 1.1, 0.03, 0.2),
		contextWindowTokens: 128_000,
	},
	{
		id: 'glm-4.5',
		pattern: /(?:^|[-/.])glm[-_.\s]?4[._-]5(?=$|[-_.\s/:])/i,
		rate: r(0.6, 2.2, 0.11, 0.6),
		contextWindowTokens: 128_000,
	},
	{
		id: 'glm-4-plus',
		pattern: /(?:^|[-/.])glm[-_.\s]?4[-_.\s]?plus(?=$|[-_.\s/:])/i,
		rate: r(0.7, 0.7, 0.14, 0.7),
		contextWindowTokens: 128_000,
	},
	{
		id: 'glm-4-flash',
		pattern: /(?:^|[-/.])glm[-_.\s]?4[-_.\s]?flash(?=$|[-_.\s/:])/i,
		rate: r(0.01, 0.01, 0.002, 0.01),
		contextWindowTokens: 128_000,
	},
	{
		id: 'glm-4',
		pattern: /(?:^|[-/.])glm[-_.\s]?4(?=$|[-_.\s/:])/i,
		rate: r(0.6, 2.2, 0.11, 0.6),
		contextWindowTokens: 128_000,
	},
	{
		id: 'glm-generic',
		pattern: /(?:^|[-/.])glm(?=$|[-_.\s/:])/i,
		rate: r(0.6, 2.2, 0.11, 0.6),
		contextWindowTokens: 128_000,
	},

	// ── Kimi / Moonshot ─────────────────────────────────────────────────────────────────
	{
		id: 'kimi-k3',
		pattern: /(?:^|[-/.])kimi[-_.\s]?k3(?:[._-]1)?(?:[-_.\s]?pro)?(?=$|[-_.\s/:])/i,
		rate: r(0.6, 2.4, 0.12, 0.6),
		contextWindowTokens: 1_000_000,
	},
	{
		id: 'kimi-k2-thinking',
		pattern: /(?:^|[-/.])kimi[-_.\s]?k2(?:[._-]5)?[-_.\s]?thinking(?=$|[-_.\s/:])/i,
		rate: r(0.6, 2.5, 0.15, 0.6),
		contextWindowTokens: 256_000,
	},
	{
		id: 'kimi-k2.5',
		pattern: /(?:^|[-/.])kimi[-_.\s]?k2[._-]5(?=$|[-_.\s/:])/i,
		rate: r(0.6, 2.5, 0.15, 0.6),
		contextWindowTokens: 256_000,
	},
	{
		id: 'kimi-k2',
		pattern: /(?:^|[-/.])kimi[-_.\s]?k2(?=$|[-_.\s/:])/i,
		rate: r(0.6, 2.5, 0.15, 0.6),
		contextWindowTokens: 128_000,
	},
	{
		id: 'moonshot-v1-128k',
		pattern: /(?:^|[-/.])moonshot[-_.\s]?v1[-_.\s]?128k(?=$|[-_.\s/:])/i,
		rate: r(0.84, 0.84, 0.21, 0.84),
		contextWindowTokens: 128_000,
	},
	{
		id: 'moonshot-v1-32k',
		pattern: /(?:^|[-/.])moonshot[-_.\s]?v1[-_.\s]?32k(?=$|[-_.\s/:])/i,
		rate: r(0.34, 0.34, 0.085, 0.34),
		contextWindowTokens: 32_000,
	},
	{
		id: 'moonshot-v1-8k',
		pattern: /(?:^|[-/.])moonshot[-_.\s]?v1[-_.\s]?8k(?=$|[-_.\s/:])/i,
		rate: r(0.17, 0.17, 0.0425, 0.17),
		contextWindowTokens: 8_000,
	},
	{
		id: 'moonshot-generic',
		pattern: /(?:^|[-/.])moonshot(?:[-_.\s]?v1)?(?=$|[-_.\s/:])/i,
		rate: r(0.6, 2.5, 0.15, 0.6),
		contextWindowTokens: 128_000,
	},

	// ── MiniMax ─────────────────────────────────────────────────────────────────────────
	{
		id: 'minimax-m2.5',
		pattern: /(?:^|[-/.])minimax[-_.\s]?m2[._-]5(?=$|[-_.\s/:])/i,
		rate: r(0.3, 1.2, 0.03, 0.375),
		contextWindowTokens: 200_000,
	},
	{
		id: 'minimax-m2',
		pattern: /(?:^|[-/.])minimax[-_.\s]?m2(?=$|[-_.\s/:])/i,
		rate: r(0.3, 1.2, 0.03, 0.375),
		contextWindowTokens: 200_000,
	},
	{
		id: 'minimax-m1',
		pattern: /(?:^|[-/.])minimax[-_.\s]?m1(?=$|[-_.\s/:])/i,
		rate: r(0.4, 2.2, 0.04, 0.5),
		contextWindowTokens: 1_000_000,
	},
	{
		id: 'minimax-generic',
		pattern: /(?:^|[-/.])minimax(?=$|[-_.\s/:])/i,
		rate: r(0.3, 1.2, 0.03, 0.375),
		contextWindowTokens: 200_000,
	},

	// ── xAI Grok ────────────────────────────────────────────────────────────────────────
	{
		id: 'grok-4.5-fast',
		pattern: /(?:^|[-/.])grok[-_.\s]?4[._-]5[-_.\s]?fast(?=$|[-_.\s/:])/i,
		rate: r(0.2, 0.6, 0.05, 0.2),
		contextWindowTokens: 2_000_000,
	},
	{
		id: 'grok-4.5',
		pattern: /(?:^|[-/.])grok[-_.\s]?4[._-]5(?=$|[-_.\s/:])/i,
		rate: r(2.5, 12.0, 0.5, 2.5),
		contextWindowTokens: 1_000_000,
	},
	{
		id: 'grok-code-fast',
		pattern: /(?:^|[-/.])grok[-_.\s]?code(?:[-_.\s]?fast(?:[-_.\s]?1)?)?(?=$|[-_.\s/:])/i,
		rate: r(0.2, 1.5, 0.02, 0.2),
		contextWindowTokens: 256_000,
	},
	{
		id: 'grok-4-fast',
		pattern: /(?:^|[-/.])grok[-_.\s]?4[-_.\s]?fast(?=$|[-_.\s/:])/i,
		rate: r(0.2, 0.5, 0.05, 0.2),
		contextWindowTokens: 2_000_000,
	},
	{
		id: 'grok-4',
		pattern: /(?:^|[-/.])grok[-_.\s]?4(?=$|[-_.\s/:])/i,
		rate: r(3.0, 15.0, 0.75, 3.0),
		contextWindowTokens: 256_000,
	},
	{
		id: 'grok-3-mini',
		pattern: /(?:^|[-/.])grok[-_.\s]?3[-_.\s]?mini(?=$|[-_.\s/:])/i,
		rate: r(0.3, 0.5, 0.075, 0.3),
		contextWindowTokens: 128_000,
	},
	{
		id: 'grok-3',
		pattern: /(?:^|[-/.])grok[-_.\s]?3(?=$|[-_.\s/:])/i,
		rate: r(3.0, 15.0, 0.75, 3.0),
		contextWindowTokens: 128_000,
	},
	{
		id: 'grok-generic',
		pattern: /(?:^|[-/.])grok(?=$|[-_.\s/:])/i,
		rate: r(3.0, 15.0, 0.75, 3.0),
		contextWindowTokens: 128_000,
	},

	// ── Mistral ─────────────────────────────────────────────────────────────────────────
	{
		id: 'codestral',
		pattern: /(?:^|[-/.])codestral(?=$|[-_.\s/:])/i,
		rate: r(0.3, 0.9, 0.075, 0.3),
		contextWindowTokens: 256_000,
	},
	{
		id: 'devstral',
		pattern: /(?:^|[-/.])devstral(?=$|[-_.\s/:])/i,
		rate: r(0.4, 2.0, 0.1, 0.4),
		contextWindowTokens: 128_000,
	},
	{
		id: 'mistral-large',
		pattern: /(?:^|[-/.])mistral[-_.\s]?large(?=$|[-_.\s/:])/i,
		rate: r(2.0, 6.0, 0.5, 2.0),
		contextWindowTokens: 128_000,
	},
	{
		id: 'mistral-small',
		pattern: /(?:^|[-/.])mistral[-_.\s]?small(?=$|[-_.\s/:])/i,
		rate: r(0.1, 0.3, 0.025, 0.1),
		contextWindowTokens: 128_000,
	},
	{
		id: 'mixtral',
		pattern: /(?:^|[-/.])mixtral(?=$|[-_.\s/:])/i,
		rate: r(0.24, 0.24, 0.06, 0.24),
		contextWindowTokens: 32_768,
	},
	{
		id: 'mistral-7b',
		pattern: /(?:^|[-/.])mistral[-_.\s]?7b(?=$|[-_.\s/:])/i,
		rate: r(0.1, 0.1, 0.025, 0.1),
		contextWindowTokens: 32_768,
	},

	// ── Meta Llama / Google Gemma / Microsoft Phi ───────────────────────────────────────
	{
		id: 'llama-4',
		pattern: /(?:^|[-/.])llama[-_.\s]?4(?=$|[-_.\s/:])/i,
		rate: r(0.2, 0.6, 0.05, 0.2),
		contextWindowTokens: 1_000_000,
	},
	{
		id: 'llama-3.3',
		pattern: /(?:^|[-/.])llama[-_.\s]?3[._-]3(?:[-_.\s]?70b)?(?=$|[-_.\s/:])/i,
		rate: r(0.2, 0.6, 0.05, 0.2),
		contextWindowTokens: 128_000,
	},
	{
		id: 'llama-3.2',
		pattern: /(?:^|[-/.])llama[-_.\s]?3[._-]2(?=$|[-_.\s/:])/i,
		rate: r(0.2, 0.6, 0.05, 0.2),
		contextWindowTokens: 128_000,
	},
	{
		id: 'llama-3.1',
		pattern: /(?:^|[-/.])llama[-_.\s]?3[._-]1(?=$|[-_.\s/:])/i,
		rate: r(0.2, 0.6, 0.05, 0.2),
		contextWindowTokens: 128_000,
	},
	{
		id: 'llama-3',
		pattern: /(?:^|[-/.])llama[-_.\s]?3(?=$|[-_.\s/:])/i,
		rate: r(0.2, 0.6, 0.05, 0.2),
		contextWindowTokens: 8_192,
	},
	{
		id: 'gemma-3',
		pattern: /(?:^|[-/.])gemma[-_.\s]?3(?=$|[-_.\s/:])/i,
		rate: r(0.1, 0.2, 0.025, 0.1),
		contextWindowTokens: 128_000,
	},
	{
		id: 'gemma-2',
		pattern: /(?:^|[-/.])gemma[-_.\s]?2(?=$|[-_.\s/:])/i,
		rate: r(0.1, 0.2, 0.025, 0.1),
		contextWindowTokens: 8_192,
	},
	{
		id: 'phi-4',
		pattern: /(?:^|[-/.])phi[-_.\s]?4(?=$|[-_.\s/:])/i,
		rate: r(0.1, 0.2, 0.025, 0.1),
		contextWindowTokens: 16_384,
	},
	{
		id: 'phi-3',
		pattern: /(?:^|[-/.])phi[-_.\s]?3(?=$|[-_.\s/:])/i,
		rate: r(0.1, 0.2, 0.025, 0.1),
		contextWindowTokens: 128_000,
	},
]);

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

function isHighReasoningEffort(reasoningEffort: string | undefined, inlineThinking: boolean): boolean {
	if (inlineThinking) {
		return true;
	}
	const norm = (reasoningEffort ?? '').trim().toLowerCase();
	return norm === 'high'
		|| norm === 'xhigh'
		|| norm === 'max'
		|| norm === 'thinking'
		|| norm === 'deep'
		|| norm === 'reason'
		|| norm === 'reasoning'
		|| norm === 'enabled';
}

function isDisabledReasoningEffort(reasoningEffort: string | undefined): boolean {
	const norm = (reasoningEffort ?? '').trim().toLowerCase();
	return norm === 'none' || norm === 'off' || norm === 'disabled' || norm === 'minimal';
}

function matchBuiltInRegexRule(model: string | undefined): {
	readonly rule: IModelPricingRegexRule;
	readonly inlineThinking: boolean;
} | undefined {
	const { raw, stripped, canonical, inlineThinking } = normalizePricingModelCandidates(model);
	if (!raw) {
		return undefined;
	}
	const candidates = Array.from(new Set([canonical, stripped, raw].filter(Boolean)));
	for (const rule of ADE_MODEL_PRICING_REGEX_RULES) {
		for (const candidate of candidates) {
			if (rule.pattern.test(candidate)) {
				return { rule, inlineThinking };
			}
		}
	}
	return undefined;
}

function selectEffectiveRuleRate(
	rule: IModelPricingRegexRule,
	reasoningEffort: string | undefined,
	inlineThinking: boolean,
	promptTokens?: number,
): { readonly rate: IModelTokenPricingRate; readonly appliedLongContextTier: boolean; readonly ruleId: string } {
	if (
		rule.longContextRate
		&& typeof rule.longContextThresholdTokens === 'number'
		&& typeof promptTokens === 'number'
		&& promptTokens > rule.longContextThresholdTokens
	) {
		return {
			rate: rule.longContextRate,
			appliedLongContextTier: true,
			ruleId: `${rule.id}:long-context`,
		};
	}
	if (rule.reasoningRate && isHighReasoningEffort(reasoningEffort, inlineThinking)) {
		return {
			rate: rule.reasoningRate,
			appliedLongContextTier: false,
			ruleId: `${rule.id}:reasoning`,
		};
	}
	if (rule.nonReasoningRate && isDisabledReasoningEffort(reasoningEffort)) {
		return {
			rate: rule.nonReasoningRate,
			appliedLongContextTier: false,
			ruleId: `${rule.id}:non-reasoning`,
		};
	}
	return {
		rate: rule.rate,
		appliedLongContextTier: false,
		ruleId: rule.id,
	};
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
	const fallbackModel = !raw && engineId ? ADE_ENGINE_DEFAULT_PRICING_MODELS[engineId.trim().toLowerCase()] : undefined;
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

/**
 * Resolves effective per-million-token pricing for a given `(model, engineId, overrides, reasoningEffort, promptTokens)`:
 * 1. User settings overrides (`aexus.ade.finOps.modelPricingOverrides`) — exact, `/regex/flags`, or glob, including `local: true`.
 * 2. Built-in local / self-hosted / `:free` zero-cost detection (`ollama/*`, `lmstudio/*`, `vllm/*`, `localhost:*`, `*:free`, etc.).
 * 3. Built-in declarative Regex Rule Table (`ADE_MODEL_PRICING_REGEX_RULES`) with reasoning-effort & `>200k` long-context tiers.
 * 4. **Unrecognized Model Honesty**: When a non-empty `model` string does NOT match any override, local-free pattern, or built-in rule,
 *    returns `recognized: false, source: 'unrecognized', rate: 0, unrecognizedModel: rawModel` instead of fabricating a fake price!
 * 5. Engine default model pricing fallback (ONLY when `model` is omitted / empty / `'default'`).
 */
export function resolveModelTokenPricingRate(
	model?: string,
	engineId?: string,
	overrides?: AdeModelPricingOverrides,
	reasoningEffort?: string,
	promptTokens?: number,
): IResolvedModelPricing {
	const userMatch = matchUserOverride(model, engineId, overrides);
	if (userMatch) {
		const entry = userMatch.entry;
		const inRate = finiteNonNegative(entry.inputPerMillion);
		const outRate = finiteNonNegative(entry.outputPerMillion);
		const crRate = finiteNonNegative(entry.cacheReadPerMillion);
		const cwRate = finiteNonNegative(entry.cacheWritePerMillion);
		const hasExplicitRate = inRate !== undefined || outRate !== undefined || crRate !== undefined || cwRate !== undefined;
		const allExplicitZero = entry.local === true
			|| (
				entry.local !== false
				&& hasExplicitRate
				&& (inRate ?? 0) === 0
				&& (outRate ?? 0) === 0
				&& (crRate ?? 0) === 0
				&& (cwRate ?? 0) === 0
			);
		if (allExplicitZero) {
			return {
				rate: ZERO_LOCAL_RATE,
				isLocalFree: true,
				recognized: true,
				source: 'override_local',
				matchedPattern: userMatch.pattern,
				matchRuleId: userMatch.pattern,
			};
		}
		if (!hasExplicitRate && entry.local !== false && isBuiltInLocalZeroCostModel(model)) {
			// Context-window-only overrides (e.g. `{ "ollama/*": { contextWindowTokens: 65536 } }`)
			// must preserve built-in local zero-cost detection instead of falling back to cloud pricing.
			return {
				rate: ZERO_LOCAL_RATE,
				isLocalFree: true,
				recognized: true,
				source: 'local_free',
				matchedPattern: model?.trim() || userMatch.pattern,
				matchRuleId: 'local-free',
			};
		}
		const builtinMatch = matchBuiltInRegexRule(model);
		const baseCatalog = builtinMatch
			? selectEffectiveRuleRate(builtinMatch.rule, reasoningEffort, builtinMatch.inlineThinking, promptTokens).rate
			: DEFAULT_FALLBACK_CLOUD_RATE;
		const inputPerMillion = inRate ?? baseCatalog.inputPerMillion;
		const outputPerMillion = outRate ?? baseCatalog.outputPerMillion;
		const cacheReadPerMillion = crRate ?? (inRate !== undefined ? Math.round(inRate * 0.1 * 10_000) / 10_000 : baseCatalog.cacheReadPerMillion);
		const cacheWritePerMillion = cwRate ?? (inRate !== undefined ? Math.round(inRate * 1.25 * 10_000) / 10_000 : baseCatalog.cacheWritePerMillion);
		return {
			rate: { inputPerMillion, outputPerMillion, cacheReadPerMillion, cacheWritePerMillion },
			isLocalFree: false,
			recognized: true,
			source: 'override',
			matchedPattern: userMatch.pattern,
			matchRuleId: userMatch.pattern,
		};
	}

	if (isBuiltInLocalZeroCostModel(model)) {
		return {
			rate: ZERO_LOCAL_RATE,
			isLocalFree: true,
			recognized: true,
			source: 'local_free',
			matchedPattern: model?.trim(),
			matchRuleId: 'local-free',
		};
	}

	const catalogMatch = matchBuiltInRegexRule(model);
	if (catalogMatch) {
		const effective = selectEffectiveRuleRate(
			catalogMatch.rule,
			reasoningEffort,
			catalogMatch.inlineThinking,
			promptTokens,
		);
		return {
			rate: effective.rate,
			isLocalFree: false,
			recognized: true,
			source: 'catalog',
			matchedPattern: catalogMatch.rule.id,
			matchRuleId: effective.ruleId,
			appliedLongContextTier: effective.appliedLongContextTier || undefined,
		};
	}

	// CRITICAL — Unrecognized Model Honesty: never fabricate a fake fallback price for an explicit unknown model ID!
	const trimmedModel = (model ?? '').trim();
	const { raw } = normalizePricingModelCandidates(model);
	if (raw) {
		return {
			rate: ZERO_UNRECOGNIZED_RATE,
			isLocalFree: false,
			recognized: false,
			source: 'unrecognized',
			unrecognizedModel: trimmedModel,
		};
	}

	// Only when no explicit model ID was provided, use the engine's representative default model
	const normalizedEngine = engineId?.trim().toLowerCase();
	if (normalizedEngine && ADE_ENGINE_DEFAULT_PRICING_MODELS[normalizedEngine]) {
		const engineDefaultModel = ADE_ENGINE_DEFAULT_PRICING_MODELS[normalizedEngine];
		const engineCatalogMatch = matchBuiltInRegexRule(engineDefaultModel);
		if (engineCatalogMatch) {
			const effective = selectEffectiveRuleRate(
				engineCatalogMatch.rule,
				reasoningEffort,
				engineCatalogMatch.inlineThinking,
				promptTokens,
			);
			return {
				rate: effective.rate,
				isLocalFree: false,
				recognized: true,
				source: 'engine_default',
				matchedPattern: engineCatalogMatch.rule.id,
				matchRuleId: effective.ruleId,
				appliedLongContextTier: effective.appliedLongContextTier || undefined,
			};
		}
	}

	return {
		rate: DEFAULT_FALLBACK_CLOUD_RATE,
		isLocalFree: false,
		recognized: false,
		source: 'fallback',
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

/**
 * Computes estimated USD cost for a token usage delta / turn using the unified regex pricing engine,
 * reasoning-effort tier selection, `>200k` long-context tier detection, and optional user overrides.
 * Automatically avoids double-billing cached input tokens when a provider reports OpenAI-style inclusive `inputTokens`.
 * For unrecognized explicit models, returns `recognized: false, source: 'unrecognized', costUsd: 0`.
 */
export function estimateTokenCostUsd(params: ITokenCostEstimateInput): ITokenCostEstimateResult {
	const inputTokens = Math.max(0, Number.isFinite(params.inputTokens) ? params.inputTokens : 0);
	const outputTokens = Math.max(0, Number.isFinite(params.outputTokens) ? params.outputTokens : 0);
	const cacheReadTokens = Math.max(0, Number.isFinite(params.cacheReadTokens ?? 0) ? (params.cacheReadTokens ?? 0) : 0);
	const cacheWriteTokens = Math.max(0, Number.isFinite(params.cacheWriteTokens ?? 0) ? (params.cacheWriteTokens ?? 0) : 0);
	const totalTokens = Math.max(0, Number.isFinite(params.totalTokens ?? 0) ? (params.totalTokens ?? 0) : 0);

	const normalized = normalizeNonCachedInputTokens({
		inputTokens,
		outputTokens,
		cacheReadTokens,
		cacheWriteTokens,
		totalTokens,
		model: params.model,
		engineId: params.engineId,
	});
	const billableNonCachedInput = normalized.inputTokens;
	const promptTokens = billableNonCachedInput + cacheReadTokens + cacheWriteTokens;

	const resolved = resolveModelTokenPricingRate(
		params.model,
		params.engineId,
		params.overrides,
		params.reasoningEffort,
		promptTokens,
	);
	if (resolved.isLocalFree || !resolved.recognized) {
		return {
			...resolved,
			costUsd: 0,
			estimated: false,
		};
	}

	const rawCost = (
		billableNonCachedInput * resolved.rate.inputPerMillion
		+ outputTokens * resolved.rate.outputPerMillion
		+ cacheReadTokens * resolved.rate.cacheReadPerMillion
		+ cacheWriteTokens * resolved.rate.cacheWritePerMillion
	) / 1_000_000;

	const costUsd = Math.round(Math.max(0, rawCost) * 1_000_000) / 1_000_000;
	return {
		...resolved,
		costUsd,
		estimated: true,
	};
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

	const catalogMatch = matchBuiltInRegexRule(model);
	if (catalogMatch) {
		return catalogMatch.rule.contextWindowTokens;
	}

	if (isBuiltInLocalZeroCostModel(model)) {
		return DEFAULT_UNKNOWN_LOCAL_CONTEXT_WINDOW_TOKENS;
	}

	const { raw } = normalizePricingModelCandidates(model);
	const normalizedEngine = engineId?.trim().toLowerCase();
	if (!raw && normalizedEngine && ADE_ENGINE_DEFAULT_PRICING_MODELS[normalizedEngine]) {
		const engineCatalogMatch = matchBuiltInRegexRule(ADE_ENGINE_DEFAULT_PRICING_MODELS[normalizedEngine]);
		if (engineCatalogMatch) {
			return engineCatalogMatch.rule.contextWindowTokens;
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
	if (options?.compact && safe > 0 && safe < 0.01) {
		return `${prefix}${safe.toFixed(3)}`;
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
		return options?.locale === 'en' ? 'Unrecognized model' : '无法识别该模型';
	}
	if (est.isLocalFree) {
		return 'Free';
	}
	return formatFinOpsUsd(est.costUsd, {
		compact: options?.compact,
		estimated: options?.estimated,
	});
}
