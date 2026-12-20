/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { OfficialRate } from './adeOfficialRates.js';

const deepSeek = 'https://api-docs.deepseek.com/quick_start/pricing/';
const flash = { input: 0.30, read: 0.006, output: 1.20, deepSeekPeak: true, url: deepSeek };
const deepSeekPro = { input: 1.32, read: 0.044, output: 3.96, deepSeekPeak: true, url: deepSeek };

// Inclusive MMDD ranges published by the State Council. Even make-up workdays on weekends are off-peak.
const holidays: Readonly<Record<number, readonly [number, number][]>> = {
	// https://www.beijing.gov.cn/zhengce/zhengcefagui/202511/t20251104_4258873.html
	2026: [[101, 103], [215, 223], [404, 406], [501, 505], [619, 621], [925, 927], [1001, 1007]],
	// https://www.gov.cn/zhengce/content/202611/content_7085101.htm
	2027: [[101, 103], [205, 213], [403, 405], [501, 505], [609, 609], [915, 915], [1001, 1007]],
};

/** Multiplier for DeepSeek's posted peak price at the request time (Unix milliseconds). */
export function deepSeekDiscount(timestamp: number): number | undefined {
	const date = new Date(timestamp);
	const hour = date.getUTCHours();
	// Both UTC windows are on the same calendar day in Beijing.
	if (date.getUTCDay() === 0 || date.getUTCDay() === 6 || hour < 1 || (hour >= 4 && hour < 6) || hour >= 10) {
		return 0.5;
	}
	const ranges = holidays[date.getUTCFullYear()];
	if (!ranges) {
		return undefined;
	}
	const day = (date.getUTCMonth() + 1) * 100 + date.getUTCDate();
	return ranges.some(([start, end]) => day >= start && day <= end) ? 0.5 : 1;
}

const kimi = 'https://platform.kimi.ai/';
const miniMax = 'https://platform.minimax.io/docs/pricing/overview';
const zAi = 'https://docs.z.ai/guides/overview/pricing';
const glm5 = { input: 1.4, read: 0.26, output: 4.4, url: zAi };
const glm4 = { input: 0.6, read: 0.11, output: 2.2, url: zAi };
const glmFlash = { input: 0, read: 0, output: 0, url: zAi };

// Alibaba Cloud International (Singapore). Billing ranges use decimal K. Prefer implicit cache
// pricing where available. See https://www.alibabacloud.com/help/en/model-studio/context-cache
const qwen = 'https://www.alibabacloud.com/help/en/model-studio/model-pricing';
const qwen38Max = { input: 2, write: 2.5, output: 6, url: qwen };
const qwen37Max = { input: 2.5, read: 0.5, output: 7.5, write: 3.125, url: qwen };
const qwen37Plus = {
	input: 0.4, read: 0.08, write: 0.5, output: 1.6, url: qwen, threshold: 256_000,
	long: { input: 1.2, read: 0.24, write: 1.5, output: 4.8 },
};
const qwen37Flash = {
	input: 0.03, read: 0.006, write: 0.0375, output: 0.13, url: qwen, threshold: 32_000,
	long: {
		input: 0.1, read: 0.02, write: 0.125, output: 0.4, threshold: 256_000,
		long: { input: 0.2, read: 0.04, write: 0.25, output: 0.8 },
	},
};
const qwen35Plus = {
	input: 0.4, read: 0.04, write: 0.5, output: 2.4, url: qwen, threshold: 256_000,
	long: { input: 0.5, read: 0.05, write: 0.625, output: 3 },
};

const mistralLarge = { input: 0.7, read: 0.07, output: 2.1, url: 'https://docs.mistral.ai/models/mistral-large-4-0' };
const mistralSmall = { input: 0.15, output: 0.6, url: 'https://docs.mistral.ai/models/mistral-small-4-0-26-03' };

// Grok's long-context tier starts at 200,000 prompt tokens, inclusive.
const grok = 'https://docs.grok.com/developers/pricing';
const grok47 = { input: 2, read: 0.5, output: 6, url: grok, threshold: 199_999, long: { input: 4, read: 1, output: 12 } };
const grok45 = { input: 2, read: 0.3, output: 6, url: grok, threshold: 199_999, long: { input: 4, read: 0.6, output: 12 } };
const grok43 = { input: 1.25, read: 0.2, output: 2.5, url: grok, threshold: 199_999, long: { input: 2.5, read: 0.4, output: 5 } };

/** Official standard API text rates, USD per million tokens. Keys are lower-case model IDs. */
export const additionalRates: Readonly<Record<string, OfficialRate>> = {
	'deepseek-flash': flash,
	'deepseek-flash[1m]': flash, // https://api-docs.deepseek.com/quick_start/agent_integrations/claude_code/
	'deepseek-v4-flash': flash,
	'deepseek-v4-flash-vision-exp': flash,
	'deepseek-v4.1-flash-1017': flash,
	'deepseek-v4-pro': deepSeekPro,
	'deepseek-v4-pro-0813': deepSeekPro,

	// TTL-specific charges: https://platform.kimi.ai/docs/guide/context-caching
	'kimi-k3.1-pro': { input: 2, read: 0.2, write: 2, write1h: 4, output: 10, url: kimi },
	'kimi-k3.1-pro-highspeed': { input: 4, read: 0.2, write: 4, output: 20, url: kimi },
	'kimi-k3': { input: 3, read: 0.3, write: 3, output: 15, url: kimi },
	'kimi-k2.7-code': { input: 0.95, read: 0.19, output: 4, url: 'https://platform.kimi.ai/docs/pricing/chat' },
	'kimi-k2.6': { input: 0.95, read: 0.16, output: 4, url: 'https://platform.kimi.ai/docs/pricing/chat' },

	'minimax-m4': { input: 0.8, read: 0.05, output: 3.1, url: miniMax },
	'minimax-m3.1-flash': { input: 0.15, read: 0.015, output: 0.6, url: miniMax },
	'minimax-m3': {
		input: 0.3, read: 0.06, output: 1.2, url: miniMax, threshold: 512_000,
		long: { input: 0.6, read: 0.12, output: 2.4 },
	},

	'glm-5.4': glm5,
	'glm-5.3': glm5,
	'glm-5.3-flash': { input: 0.15, read: 0.03, output: 0.5, url: zAi },
	'glm-5.3-flashx': { input: 0.37, read: 0.075, output: 1.25, url: zAi },
	'glm-5.3-flashx-legal': { input: 0.37, read: 0.075, output: 1.25, url: zAi },
	'glm-5.2': glm5,
	'glm-5.1': glm5,
	'glm-5': { input: 1, read: 0.2, output: 3.2, url: zAi },
	'glm-4.7': glm4,
	'glm-4.7-flashx': { input: 0.07, read: 0.01, output: 0.4, url: zAi },
	'glm-4.7-flash': glmFlash,
	'glm-4.6': glm4,
	'glm-4.5': glm4,
	'glm-4.5-x': { input: 2.2, read: 0.45, output: 8.9, url: zAi },
	'glm-4.5-air': { input: 0.2, read: 0.03, output: 1.1, url: zAi },
	'glm-4.5-airx': { input: 1.1, read: 0.22, output: 4.5, url: zAi },
	'glm-4.5-flash': glmFlash,
	'glm-4-32b-0414-128k': { input: 0.1, output: 0.1, url: zAi },

	'qwen4-max': { input: 1.5, output: 4.5, url: qwen },
	'qwen4-35b-a3b': { input: 0.06, output: 0.36, url: qwen },
	'qwen3.8-max': qwen38Max,
	'qwen3.8-max-0902': qwen38Max,
	'qwen3.8-2.4t-a95b': qwen38Max,
	'qwen3.8-27b': { input: 0.5, read: 0.1, write: 0.625, output: 3, url: qwen },
	'qwen3.8-flash': { input: 0.15, output: 0.47, url: qwen },
	'qwen3.7-max': qwen37Max,
	'qwen3.7-max-2026-05-20': qwen37Max,
	'qwen3.7-max-2026-06-08': qwen37Max,
	'qwen3.7-plus': qwen37Plus,
	'qwen3.7-plus-2026-05-26': qwen37Plus,
	'qwen3.7-flash': qwen37Flash,
	'qwen3.7-flash-2026-07-15': qwen37Flash,
	'qwen3.6-plus': {
		input: 0.5, read: 0.05, write: 0.625, output: 3, url: qwen, threshold: 256_000,
		long: { input: 2, read: 0.2, write: 2.5, output: 6 },
	},
	'qwen3.6-flash': {
		input: 0.25, read: 0.025, write: 0.3125, output: 1.5, url: qwen, threshold: 256_000,
		long: { input: 1, read: 0.1, write: 1.25, output: 4 },
	},
	'qwen3.6-35b-a3b': { input: 0.375, output: 2.25, url: qwen },
	'qwen3.6-27b': { input: 0.6, output: 3.6, url: qwen },
	'qwen3.5-plus': qwen35Plus,
	'qwen3.5-plus-2026-04-20': qwen35Plus,
	'qwen3.5-flash': { input: 0.1, read: 0.01, write: 0.125, output: 0.4, url: qwen },
	'qwen3-coder-flash': {
		input: 0.3, read: 0.06, write: 0.375, output: 1.5, url: qwen, threshold: 32_000,
		long: {
			input: 0.5, read: 0.1, write: 0.625, output: 2.5, threshold: 128_000,
			long: {
				input: 0.8, read: 0.16, write: 1, output: 4, threshold: 256_000,
				long: { input: 1.6, read: 0.32, write: 2, output: 9.6 },
			},
		},
	},
	'qwen-max': { input: 1.6, read: 0.32, output: 6.4, url: qwen },
	'qwen-flash': {
		input: 0.05, read: 0.01, write: 0.0625, output: 0.4, url: qwen, threshold: 256_000,
		long: { input: 0.25, read: 0.05, write: 0.3125, output: 2 },
	},

	'mistral-large': mistralLarge,
	'mistral-large-4-0': mistralLarge,
	'mistral-small-latest': mistralSmall,
	'mistral-small-2603': mistralSmall,
	'mistral-small-4-0-26-03': mistralSmall,
	'grok-4.7': grok47,
	'grok-4.7-latest': grok47,
	'grok-4.6': grok47,
	'grok-4.6-latest': grok47,
	'grok-4.5': grok45,
	'grok-4.5-latest': grok45,
	'grok-build-latest': grok45,
	'grok-4.3': grok43,
	'grok-4.3-latest': grok43,
};
