/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { additionalRates, deepSeekDiscount } from './adeAdditionalRates.js';

export interface OfficialRateTier {
	readonly input: number;
	readonly output: number;
	readonly read?: number;
	readonly write?: number;
	readonly write1h?: number;
	readonly write12h?: number;
	readonly threshold?: number;
	readonly long?: OfficialRateTier;
}

export interface OfficialRate extends OfficialRateTier {
	readonly url: string;
	readonly deepSeekPeak?: boolean;
}

// Standard on-demand text API rates, USD per million tokens. Verified 2026-12-12.
// The threshold is evaluated per API request, including cache reads and writes.
const openAI = 'https://developers.openai.com/api/docs/pricing';
const anthropic = 'https://platform.claude.com/docs/en/about-claude/pricing';
const google = 'https://ai.google.dev/gemini-api/docs/pricing';

function gpt(input: number, output: number, read?: number, writes = true): OfficialRate {
	const tier = (i: number, o: number, r?: number) => ({
		input: i, output: o, read: r,
		...(writes ? { write: i * 1.25, write12h: i * 2.5 } : {}),
	});
	return { url: openAI, ...tier(input, output, read), threshold: 272_000, long: tier(2 * input, 1.5 * output, read === undefined ? undefined : 2 * read) };
}

function claude(input: number, output: number, read: number): OfficialRate {
	return { url: anthropic, input, output, read, write: input * 1.25, write1h: input * 2 };
}

const rates: Record<string, OfficialRate> = {
	...additionalRates,
	'gpt-6.3-astra': gpt(8, 40, 0.4),
	'gpt-6.2-astra': gpt(8, 40, 0.4),
	'gpt-6.2-sol': gpt(2, 10, 0.1),
	'gpt-6.1-sol': gpt(2, 10, 0.1),
	'gpt-6.1-terra': gpt(1, 5, 0.05),
	'gpt-6-astra': gpt(10, 50, 1),
	'gpt-6-sol': gpt(2, 10, 0.2),
	'gpt-6-luna': gpt(0.1, 0.5, 0.01),
	'gpt-5.6': gpt(5, 30, 0.5), // Official alias for gpt-5.6-sol
	'gpt-5.6-sol': gpt(5, 30, 0.5),
	'gpt-5.6-terra': gpt(2, 12, 0.2),
	'gpt-5.6-luna': gpt(0.2, 1.2, 0.02),
	'gpt-5.5': gpt(5, 30, 0.5, false),
	'gpt-5.5-pro': gpt(30, 180, undefined, false),
	'gpt-5.4': gpt(2.5, 15, 0.25, false),
	'gpt-5.4-pro': gpt(30, 180, undefined, false),
	'claude-fable-5-2': claude(8, 40, 0.2),
	'claude-mythos-5-2': claude(8, 40, 0.2),
	'claude-fable-5-1': claude(10, 50, 0.25),
	'claude-mythos-5-1': claude(10, 50, 0.25),
	'claude-fable-5': claude(10, 50, 1),
	'claude-mythos-5': claude(10, 50, 1),
	'claude-opus-5-5': claude(4, 20, 0.2),
	'claude-opus-5': claude(5, 25, 0.5),
	'claude-opus-4-8': claude(5, 25, 0.5),
	'claude-opus-4-7': claude(5, 25, 0.5),
	'claude-opus-4-6': claude(5, 25, 0.5),
	'claude-opus-4-5': claude(5, 25, 0.5),
	'claude-opus-4-1': claude(15, 75, 1.5),
	'claude-opus-4': claude(15, 75, 1.5),
	'claude-sonnet-5-5': claude(2, 10, 0.1),
	'claude-sonnet-5': claude(2, 10, 0.2),
	'claude-sonnet-4-6': claude(3, 15, 0.3),
	'claude-sonnet-4-5': claude(3, 15, 0.3),
	'claude-sonnet-4': claude(3, 15, 0.3),
	'claude-haiku-5-5': { ...claude(0.1, 0.5, 0.01), threshold: 100_000, long: claude(0.5, 2.5, 0.05) },
	'claude-haiku-4-5': claude(1, 5, 0.1),
	'gemini-4-carbon': { url: google, input: 4, output: 20, read: 0.2 },
	'gemini-4-argon': { url: google, input: 4, output: 20, read: 0.2 },
	'gemini-4-neon': { url: google, input: 3, output: 15, read: 0.15 },
	'gemini-4-hydrogen': { url: google, input: 1.5, output: 7.5, read: 0.075 },
	'gemini-3.8-flash': { url: google, input: 0.75, output: 3.75, read: 0.075 },
	'gemini-3.6-flash': { url: google, input: 0.75, output: 3.75, read: 0.075 },
	'gemini-3.5-flash-lite': { url: google, input: 0.3, output: 2.5, read: 0.03 },
	'gemini-3.1-flash-lite': { url: google, input: 0.25, output: 1.5, read: 0.025 },
	'gemini-3.1-pro': { url: google, input: 2, output: 12, read: 0.2, threshold: 200_000, long: { input: 4, output: 18, read: 0.4 } },
	'gemini-2.5-pro': { url: google, input: 1.25, output: 10, read: 0.125, threshold: 200_000, long: { input: 2.5, output: 15, read: 0.25 } },
	'gemini-2.5-flash': { url: google, input: 0.3, output: 2.5, read: 0.03 },
	'gemini-2.5-flash-lite': { url: google, input: 0.1, output: 0.4, read: 0.01 },
};

const openAIModels: Record<string, [number, number, number?]> = {
	'gpt-5.4-mini': [0.75, 4.5, 0.075], 'gpt-5.4-nano': [0.2, 1.25, 0.02],
	'gpt-5.3-codex': [1.75, 14, 0.175], 'gpt-5.2-codex': [1.75, 14, 0.175],
	'gpt-5.2': [1.75, 14, 0.175], 'gpt-5.2-pro': [21, 168],
	'gpt-5.1-codex': [1.25, 10, 0.125], 'gpt-5.1-codex-max': [1.25, 10, 0.125],
	'gpt-5.1-codex-mini': [0.25, 2, 0.025], 'gpt-5.1': [1.25, 10, 0.125],
	'gpt-5-codex': [1.25, 10, 0.125], 'gpt-5': [1.25, 10, 0.125],
	'gpt-5-mini': [0.25, 2, 0.025], 'gpt-5-nano': [0.05, 0.4, 0.005],
	'gpt-4.1': [2, 8, 0.5], 'gpt-4.1-mini': [0.4, 1.6, 0.1], 'gpt-4.1-nano': [0.1, 0.4, 0.025],
	'gpt-4o': [2.5, 10, 1.25], 'gpt-4o-mini': [0.15, 0.6, 0.075],
	'o4-mini': [1.1, 4.4, 0.275], 'o3': [2, 8, 0.5], 'o3-pro': [20, 80],
	'o1': [15, 60, 7.5], 'o1-pro': [150, 600], 'codex-mini-latest': [1.5, 6, 0.375],
};
for (const [model, [input, output, read]] of Object.entries(openAIModels)) {
	rates[model] = { input, output, read, url: 'https://developers.openai.com/api/docs/models/' + model };
}

export function lookupOfficialRate(stripped: string, canonical: string, promptTokens: number, nowMs: number) {
	const name = canonical.startsWith('claude-') ? canonical.replaceAll('.', '-') : canonical;
	const id = Object.hasOwn(rates, stripped) ? stripped : name;
	if (!Object.hasOwn(rates, id)) { return undefined; }
	const base = rates[id];
	let tier: OfficialRateTier = base;
	while (tier.long && tier.threshold !== undefined && promptTokens > tier.threshold) {
		tier = tier.long;
	}
	let multiplier = 1;
	if (base.deepSeekPeak) {
		const discount = deepSeekDiscount(nowMs);
		if (discount === undefined) { return undefined; }
		multiplier = discount;
	} else if ((id === 'gemini-3.8-flash' || id === 'gemini-3.6-flash') && nowMs >= Date.UTC(2027, 0, 1)) {
		multiplier = 2;
	}
	return { id, tier, url: base.url, long: tier !== base, multiplier };
}
