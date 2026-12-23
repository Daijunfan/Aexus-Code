/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/* Domain types shared by the engine catalog and standalone IDE sessions. */

export const ADE_REGISTERED_ENGINES = [
	'claude',
	'codex',
	'kilo',
	'opencode',
	'dsh',
	'antigravity',
	'cline',
	'pi',
] as const;

export type AdeEngineId = (typeof ADE_REGISTERED_ENGINES)[number];

export const ADE_ENABLED_ENGINES_CONFIG_KEY = 'aexus.ade.enabledEngines';

export const DEFAULT_ENABLED_ADE_ENGINES: readonly AdeEngineId[] = [
	'codex',
	'antigravity',
	'claude',
];

export const ADE_ENGINE_DISPLAY_NAMES: Readonly<Record<AdeEngineId, string>> = {
	codex: 'Codex',
	antigravity: 'Antigravity',
	claude: 'Claude Code',
	opencode: 'OpenCode',
	kilo: 'Kilo Code',
	cline: 'Cline',
	dsh: 'DeepSeek Harness',
	pi: 'Pi',
};

export function normalizeShortAdeEngineIdOrUndefined(raw: string): AdeEngineId | undefined {
	const trimmed = raw.trim().toLowerCase().replace(/^aexus-/, '');
	if (trimmed === 'claude-code' || trimmed === 'claudecode') {
		return 'claude';
	}
	return (ADE_REGISTERED_ENGINES as readonly string[]).includes(trimmed) ? (trimmed as AdeEngineId) : undefined;
}

export function normalizeEnabledAdeEngines(raw: unknown): readonly AdeEngineId[] {
	if (!Array.isArray(raw)) {
		return DEFAULT_ENABLED_ADE_ENGINES;
	}
	const seen = new Set<AdeEngineId>();
	const out: AdeEngineId[] = [];
	for (const entry of raw) {
		if (typeof entry !== 'string') { continue; }
		const id = normalizeShortAdeEngineIdOrUndefined(entry);
		if (id && !seen.has(id)) {
			seen.add(id);
			out.push(id);
		}
	}
	return out.length > 0 ? out : DEFAULT_ENABLED_ADE_ENGINES;
}

export function isAdeEngineEnabled(engineId: string, enabled: readonly AdeEngineId[]): boolean {
	const shortId = normalizeShortAdeEngineIdOrUndefined(engineId);
	if (!shortId) {
		return true;
	}
	return enabled.includes(shortId);
}

export const ADE_ENGINE_EXTENSIONS: Readonly<Record<AdeEngineId, string>> = {
	codex: 'openai.chatgpt',
	antigravity: 'google.google-antigravity',
	claude: 'anthropic.claude-code',
	opencode: 'zgy.opencode-vscode-ui',
	kilo: 'kilocode.kilo-code',
	cline: 'saoudrizwan.claude-dev',
	dsh: 'fengze233.dsh-vscode-panel',
	pi: 'yesho.pi-coding-agent-vscode',
};

export class EngineProbeArgumentError extends Error {
	readonly code = 'ERR_INVALID_ARGS';
}

export function normalizeAdeEngineId(raw: string): AdeEngineId {
	const id = raw.trim().toLowerCase();
	if (id === 'claude-code') {
		return 'claude';
	}
	const found = ADE_REGISTERED_ENGINES.find(engine => engine === id);
	if (!found) {
		throw new EngineProbeArgumentError(`Unsupported engine: ${raw} (available: ${ADE_REGISTERED_ENGINES.join(', ')})`);
	}
	return found;
}

export const ADE_EFFORT_LEVELS = [
	'none',
	'off',
	'minimal',
	'low',
	'medium',
	'high',
	'xhigh',
	'extra-high',
	'max',
	'ultra',
] as const;

export type AdeEffortLevel = (typeof ADE_EFFORT_LEVELS)[number];

export function isAdeEffortLevel(value: string): value is AdeEffortLevel {
	return (ADE_EFFORT_LEVELS as readonly string[]).includes(value);
}

export interface IAdeModelProbeResult {
	readonly models: readonly string[];
	readonly efforts: readonly string[];
	readonly effortsByModel?: Readonly<Record<string, readonly string[]>>;
}

const EFFORT_CANONICAL_RANK: Readonly<Record<string, number>> = {
	none: 0,
	off: 1,
	minimal: 2,
	low: 3,
	medium: 4,
	high: 5,
	xhigh: 6,
	'extra-high': 7,
	max: 8,
	ultra: 9,
};

const ENGINE_DEFAULT_EFFORTS: Readonly<Record<AdeEngineId, readonly string[]>> = {
	claude: ['low', 'medium', 'high', 'xhigh', 'max'],
	codex: ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
	kilo: ['none', 'low', 'high', 'max'],
	opencode: ['low', 'medium', 'high', 'extra-high'],
	dsh: ['off', 'low', 'high', 'max'],
	antigravity: ['low', 'medium', 'high', 'xhigh'],
	cline: ['none', 'low', 'medium', 'high', 'xhigh'],
	pi: ['off', 'minimal', 'low', 'medium', 'high', 'xhigh'],
};

/**
 * Known static per-model effort catalog for Google Antigravity (`agy`),
 * shared between probe fallbacks and pure model effort resolution.
 */
export const ADE_ANTIGRAVITY_STATIC_EFFORTS_BY_MODEL: Readonly<Record<string, readonly string[]>> = {
	'gemini-4-neon': ['low', 'medium', 'high', 'xhigh'],
	'gemini-4-hydrogen': ['low', 'medium', 'high', 'xhigh'],
	'gemini-4-carbon': ['low', 'medium', 'high'],
	'gemini-4-argon': ['low', 'medium', 'high'],
	'gemini-3.8-flash': ['low', 'medium', 'high'],
	'claude-opus-5-5': ['low', 'medium', 'high'],
	'claude-sonnet-5-5': ['low', 'medium', 'high'],
	'gpt-oss-120b': ['medium'],
	'gemini-pro-orchestrator': [],
	'gemini-pro-orchestrator-neon': [],
	'gemini-pro-orchestrator-argon': [],
	'gemini-2.5-pro': ['low', 'medium', 'high'],
	'gemini-2.5-flash': ['low', 'medium', 'high'],
};

/**
 * Deduplicates and orders effort tier strings in canonical ascending intensity order.
 */
export function canonicalizeAdeEffortList(efforts: Iterable<string>): readonly string[] {
	const seen = new Set<string>();
	const items: string[] = [];
	for (const raw of efforts) {
		const norm = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
		if (!norm || norm === 'default' || seen.has(norm)) {
			continue;
		}
		seen.add(norm);
		items.push(norm);
	}
	return items.sort((a, b) => {
		const ra = Object.prototype.hasOwnProperty.call(EFFORT_CANONICAL_RANK, a) ? EFFORT_CANONICAL_RANK[a] : 100;
		const rb = Object.prototype.hasOwnProperty.call(EFFORT_CANONICAL_RANK, b) ? EFFORT_CANONICAL_RANK[b] : 100;
		return ra - rb;
	});
}

function normalizeEngineKeyForEfforts(engineId: string | undefined): string {
	const low = (engineId ?? '').trim().toLowerCase();
	if (!low) {
		return '';
	}
	if (low === 'claude-code' || low === 'aexus-claude') {
		return 'claude';
	}
	if (low === 'agy' || low === 'aexus-antigravity') {
		return 'antigravity';
	}
	if (low === 'deepseek' || low === 'aexus-dsh') {
		return 'dsh';
	}
	if (low === 'kilocode' || low === 'aexus-kilo') {
		return 'kilo';
	}
	if (low.startsWith('aexus-')) {
		return low.slice('aexus-'.length);
	}
	return low;
}

function unwrapModelIdentity(rawModel: string): { readonly unwrapped: string; readonly slashForm?: string } {
	const trimmed = rawModel.trim();
	if (trimmed.startsWith('[')) {
		try {
			const parsed = JSON.parse(trimmed) as unknown;
			if (Array.isArray(parsed) && typeof parsed[1] === 'string' && parsed[1].trim()) {
				const prov = typeof parsed[0] === 'string' && parsed[0].trim() ? parsed[0].trim() : undefined;
				const mod = parsed[1].trim();
				return { unwrapped: mod, slashForm: prov ? `${prov}/${mod}` : undefined };
			}
		} catch {
			// Keep raw value
		}
	}
	return { unwrapped: trimmed };
}

function lookupEffortsByModel(
	engine: string,
	rawModel: string,
	effortsByModel: Readonly<Record<string, readonly string[]>>,
): readonly string[] | undefined {
	if (Object.prototype.hasOwnProperty.call(effortsByModel, rawModel)) {
		return canonicalizeAdeEffortList(effortsByModel[rawModel]);
	}

	const byLower = new Map<string, readonly string[]>();
	for (const [k, v] of Object.entries(effortsByModel)) {
		const normKey = k.trim().toLowerCase();
		if (normKey && !byLower.has(normKey)) {
			byLower.set(normKey, v);
		}
	}

	const { unwrapped, slashForm } = unwrapModelIdentity(rawModel);
	const candidates: string[] = [];
	const pushCandidate = (c: string | undefined) => {
		const low = c?.trim().toLowerCase();
		if (low && !candidates.includes(low)) {
			candidates.push(low);
		}
	};

	pushCandidate(rawModel);
	pushCandidate(unwrapped);
	pushCandidate(slashForm);

	const noCtx = unwrapped.replace(/\[\d+[mk]\]$/i, '').trim();
	pushCandidate(noCtx);

	if (engine === 'antigravity' || /-(?:low|medium|high|xhigh)$/i.test(noCtx)) {
		pushCandidate(noCtx.replace(/-(?:low|medium|high|xhigh)$/i, ''));
	}

	const slashIdx = unwrapped.indexOf('/');
	if (slashIdx > 0 && slashIdx < unwrapped.length - 1) {
		const bare = unwrapped.slice(slashIdx + 1);
		pushCandidate(bare);
		pushCandidate(bare.replace(/\[\d+[mk]\]$/i, ''));
	}

	for (const candidate of candidates) {
		const hit = byLower.get(candidate);
		if (hit !== undefined) {
			return canonicalizeAdeEffortList(hit);
		}
	}
	return undefined;
}

function resolveStaticEffortsForModel(
	engine: string,
	rawModel: string,
	fallbackEngineEfforts: readonly string[],
): readonly string[] | undefined {
	const { unwrapped } = unwrapModelIdentity(rawModel);
	const clean = unwrapped.replace(/\[\d+[mk]\]$/i, '').trim().toLowerCase();
	if (!clean) {
		return undefined;
	}
	const slashIdx = clean.indexOf('/');
	const bare = slashIdx >= 0 && slashIdx < clean.length - 1 ? clean.slice(slashIdx + 1) : clean;
	const vendorDashIdx = bare.indexOf('--');
	const bareNoVendor = vendorDashIdx >= 0 && vendorDashIdx + 2 < bare.length ? bare.slice(vendorDashIdx + 2) : bare;

	if (engine === 'antigravity') {
		const agyBase = bareNoVendor.replace(/-(?:low|medium|high|xhigh)$/i, '');
		if (Object.prototype.hasOwnProperty.call(ADE_ANTIGRAVITY_STATIC_EFFORTS_BY_MODEL, agyBase)) {
			return [...ADE_ANTIGRAVITY_STATIC_EFFORTS_BY_MODEL[agyBase]];
		}
		if (/^gemini-pro-orchestrator(?:$|-)/.test(agyBase)) {
			return [];
		}
		if (/^gpt-oss(?:$|-)/.test(agyBase)) {
			return ['medium'];
		}
		if (/^claude-3[.-]5(?:-|$)/.test(agyBase) || /^claude-3-(?:opus|sonnet|haiku)(?:-|$)/.test(agyBase)) {
			return [];
		}
		if (/^claude-(?:opus|sonnet|haiku)-(?:4|5)(?:[.-]|$)/.test(agyBase)) {
			return ['low', 'medium', 'high'];
		}
		if (/^gemini-(?:1\.5|2\.0)-/.test(agyBase) && !agyBase.includes('thinking')) {
			return [];
		}
		if (/^gemini-(?:2\.5|3(?:\.\d+)?)-/.test(agyBase)) {
			return ['low', 'medium', 'high'];
		}
		return undefined;
	}

	if (engine === 'codex') {
		if (
			/^gpt-4o(?:$|-)/.test(bareNoVendor)
			|| /^gpt-4\.1(?:$|-)/.test(bareNoVendor)
			|| /^gpt-4(?:$|-(?:turbo|0|1|3))/.test(bareNoVendor)
			|| /^gpt-3\.5(?:$|-)/.test(bareNoVendor)
			|| /^chatgpt-4o(?:$|-)/.test(bareNoVendor)
			|| /^gpt-5-chat(?:$|-)/.test(bareNoVendor)
		) {
			return [];
		}
		if (/^gpt-5\.1-codex-mini(?:$|-)/.test(bareNoVendor)) {
			return ['medium', 'high'];
		}
		if (/^(?:o1|o3|o4-mini|codex-mini)(?:$|-)/.test(bareNoVendor)) {
			return ['low', 'medium', 'high'];
		}
		if (/^gpt-5(?:-(?:mini|nano|codex))?$/.test(bareNoVendor) || /^gpt-5-(?:mini|nano|codex)-/.test(bareNoVendor)) {
			return ['minimal', 'low', 'medium', 'high'];
		}
		if (/^gpt-5\.1-codex-max(?:$|-)/.test(bareNoVendor)) {
			return ['low', 'medium', 'high', 'xhigh'];
		}
		if (/^gpt-5\.1(?:$|-)/.test(bareNoVendor)) {
			return ['low', 'medium', 'high'];
		}
		if (/^gpt-5\.[2345](?:$|-)/.test(bareNoVendor)) {
			return ['low', 'medium', 'high', 'xhigh'];
		}
		if (/^gpt-5\.6-terra(?:$|-)/.test(bareNoVendor) || /^gpt-6\.1(?:$|-)/.test(bareNoVendor)) {
			return ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
		}
		if (/^gpt-(?:5\.6|6)(?:$|-)/.test(bareNoVendor)) {
			return ['low', 'medium', 'high', 'xhigh', 'max'];
		}
		return undefined;
	}

	if (engine === 'claude') {
		if (
			/^claude-3[.-]5(?:-|$)/.test(bareNoVendor)
			|| /^claude-3-(?:opus|sonnet|haiku)(?:-|$)/.test(bareNoVendor)
			|| /^claude-2(?:$|[.-])/.test(bareNoVendor)
			|| /^gpt-4o(?:$|-)/.test(bareNoVendor)
			|| /^gpt-4\.1(?:$|-)/.test(bareNoVendor)
			|| bareNoVendor === 'deepseek-chat'
		) {
			return [];
		}
		if (bareNoVendor === 'haiku' || /^claude-haiku-/.test(bareNoVendor)) {
			return ['low', 'medium', 'high'];
		}
		if (
			bareNoVendor === 'opus'
			|| bareNoVendor === 'sonnet'
			|| /^claude-(?:opus|sonnet)-(?:4[.-][6789]|5(?:[.-]|$))/.test(bareNoVendor)
		) {
			return ['low', 'medium', 'high', 'max'];
		}
		if (
			/^claude-(?:opus|sonnet)-(?:4(?:$|[.-][012345](?:$|-))|3[.-]7(?:$|-))/.test(bareNoVendor)
			|| /^claude-4-(?:opus|sonnet)(?:-|$)/.test(bareNoVendor)
		) {
			return ['low', 'medium', 'high'];
		}
		return undefined;
	}

	if (engine === 'dsh') {
		if (bareNoVendor === 'deepseek-chat' || /^deepseek-v3(?:\.\d+)?(?:-chat)?$/.test(bareNoVendor)) {
			return [];
		}
		if (bareNoVendor === 'deepseek-reasoner' || /^deepseek-r1(?:$|-)/.test(bareNoVendor)) {
			return ['low', 'high', 'max'];
		}
		if (/^deepseek-(?:v4-)?(?:flash|pro)(?:$|-)/.test(bareNoVendor) || /^deepseek-v4(?:$|-)/.test(bareNoVendor)) {
			return ['off', 'low', 'high', 'max'];
		}
		return undefined;
	}

	if (engine === 'kilo' || engine === 'opencode' || engine === 'cline' || engine === 'pi') {
		if (
			/^gpt-4o(?:$|-)/.test(bareNoVendor)
			|| /^gpt-4\.1(?:$|-)/.test(bareNoVendor)
			|| /^gpt-4(?:$|-(?:turbo|0|1|3))/.test(bareNoVendor)
			|| /^gpt-3\.5(?:$|-)/.test(bareNoVendor)
			|| /^chatgpt-4o(?:$|-)/.test(bareNoVendor)
			|| /^gpt-5-chat(?:$|-)/.test(bareNoVendor)
			|| /^claude-3[.-]5(?:-|$)/.test(bareNoVendor)
			|| /^claude-3-(?:opus|sonnet|haiku)(?:-|$)/.test(bareNoVendor)
			|| /^claude-2(?:$|[.-])/.test(bareNoVendor)
			|| bareNoVendor === 'deepseek-chat'
			|| /^deepseek-v3(?:\.\d+)?(?:-chat)?$/.test(bareNoVendor)
			|| (/^gemini-(?:1\.5|2\.0)-/.test(bareNoVendor) && !bareNoVendor.includes('thinking'))
			|| /^gemini-pro-orchestrator(?:$|-)/.test(bareNoVendor)
		) {
			return [];
		}
		if (
			bareNoVendor === 'haiku'
			|| /^claude-haiku-/.test(bareNoVendor)
			|| /^claude-(?:opus|sonnet)-(?:4(?:$|[.-][012345](?:$|-))|3[.-]7(?:$|-))/.test(bareNoVendor)
		) {
			const capped = fallbackEngineEfforts.filter(e => e !== 'xhigh' && e !== 'extra-high' && e !== 'max' && e !== 'ultra');
			return capped.length > 0 ? capped : ['low', 'medium', 'high'];
		}
		if (/^gpt-5\.1-codex-mini(?:$|-)/.test(bareNoVendor)) {
			const filtered = fallbackEngineEfforts.filter(e => e === 'medium' || e === 'high');
			return filtered.length > 0 ? filtered : ['medium', 'high'];
		}
		if (/^(?:o1|o3|o4-mini|codex-mini)(?:$|-)/.test(bareNoVendor)) {
			const filtered = fallbackEngineEfforts.filter(e => e === 'low' || e === 'medium' || e === 'high');
			return filtered.length > 0 ? filtered : ['low', 'medium', 'high'];
		}
		if (bareNoVendor === 'deepseek-reasoner' || /^deepseek-r1(?:$|-)/.test(bareNoVendor)) {
			const filtered = fallbackEngineEfforts.filter(e => e !== 'off' && e !== 'none');
			return filtered.length > 0 ? filtered : ['low', 'high', 'max'];
		}
		return undefined;
	}

	return undefined;
}

/**
 * Resolves the exact list of thinking effort tiers supported by `(engineId, modelId)`.
 *
 * Precedence:
 * 1. Live probed `effortsByModel` entry (including explicit `[]` for fixed/non-reasoning models).
 * 2. Static per-engine & model-family rules.
 * 3. Engine-wide `engineEfforts` or built-in engine defaults.
 */
export function resolveSupportedEffortsForModel(
	engineId: string | undefined,
	modelId: string | undefined,
	engineEfforts?: readonly string[],
	effortsByModel?: Readonly<Record<string, readonly string[]>>,
): readonly string[] {
	const engine = normalizeEngineKeyForEfforts(engineId);
	const fallbackEngineEfforts = (engineEfforts && engineEfforts.length > 0)
		? canonicalizeAdeEffortList(engineEfforts)
		: (engine && Object.prototype.hasOwnProperty.call(ENGINE_DEFAULT_EFFORTS, engine)
			? [...ENGINE_DEFAULT_EFFORTS[engine as AdeEngineId]]
			: ['low', 'medium', 'high']);

	const rawModel = (modelId ?? '').trim();
	if (!rawModel || rawModel.toLowerCase() === 'default') {
		return fallbackEngineEfforts;
	}

	if (effortsByModel) {
		const probed = lookupEffortsByModel(engine, rawModel, effortsByModel);
		if (probed !== undefined) {
			return probed;
		}
	}

	const staticMatch = resolveStaticEffortsForModel(engine, rawModel, fallbackEngineEfforts);
	if (staticMatch !== undefined) {
		return staticMatch;
	}

	return fallbackEngineEfforts;
}

const EFFORT_CLAMP_LADDER: Readonly<Record<string, readonly string[]>> = {
	ultra: ['max', 'xhigh', 'extra-high', 'high', 'medium', 'low', 'minimal', 'off', 'none'],
	max: ['xhigh', 'extra-high', 'high', 'medium', 'low', 'minimal', 'off', 'none'],
	xhigh: ['extra-high', 'high', 'medium', 'low', 'minimal', 'max', 'ultra', 'off', 'none'],
	'extra-high': ['xhigh', 'high', 'medium', 'low', 'minimal', 'max', 'ultra', 'off', 'none'],
	high: ['medium', 'low', 'minimal', 'xhigh', 'extra-high', 'max', 'ultra', 'off', 'none'],
	medium: ['high', 'low', 'minimal', 'xhigh', 'extra-high', 'max', 'ultra', 'off', 'none'],
	low: ['minimal', 'medium', 'high', 'off', 'none', 'xhigh', 'extra-high', 'max', 'ultra'],
	minimal: ['low', 'off', 'none', 'medium', 'high', 'xhigh', 'extra-high', 'max', 'ultra'],
	off: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'extra-high', 'max', 'ultra'],
	none: ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'extra-high', 'max', 'ultra'],
};

const DEFAULT_EFFORT_FALLBACK_ORDER: readonly string[] = [
	'medium',
	'high',
	'low',
	'minimal',
	'xhigh',
	'extra-high',
	'max',
	'ultra',
	'off',
	'none',
];

/**
 * Clamps `currentEffort` to a valid tier in `supportedEfforts`.
 *
 * - Returns `''` when `supportedEfforts` is empty (model has no configurable thinking effort).
 * - Returns the canonical supported entry on case-insensitive exact match.
 * - Otherwise steps cleanly to the nearest supported tier (e.g. `ultra`/`max`/`xhigh` -> `high` -> `medium` -> `low`;
 *   `off`/`none`/`minimal` -> `low` -> `medium`), never returning a nonexistent tier.
 */
export function clampEffortForModel(
	currentEffort: string | undefined,
	supportedEfforts: readonly string[],
	fallbackOrder?: readonly string[],
): string {
	const supported: string[] = [];
	const byLower = new Map<string, string>();
	for (const raw of supportedEfforts) {
		const trimmed = typeof raw === 'string' ? raw.trim() : '';
		if (!trimmed) {
			continue;
		}
		const low = trimmed.toLowerCase();
		if (!byLower.has(low)) {
			byLower.set(low, trimmed);
			supported.push(trimmed);
		}
	}

	if (supported.length === 0) {
		return '';
	}

	const cur = (currentEffort ?? '').trim().toLowerCase();
	if (cur && cur !== 'default') {
		const exact = byLower.get(cur);
		if (exact !== undefined) {
			return exact;
		}

		const ladder = Object.prototype.hasOwnProperty.call(EFFORT_CLAMP_LADDER, cur)
			? EFFORT_CLAMP_LADDER[cur]
			: undefined;
		if (ladder) {
			for (const candidate of ladder) {
				const hit = byLower.get(candidate);
				if (hit !== undefined) {
					return hit;
				}
			}
		}
	}

	if (fallbackOrder) {
		for (const candidate of fallbackOrder) {
			const hit = byLower.get(candidate.trim().toLowerCase());
			if (hit !== undefined) {
				return hit;
			}
		}
	}

	for (const candidate of DEFAULT_EFFORT_FALLBACK_ORDER) {
		const hit = byLower.get(candidate);
		if (hit !== undefined) {
			return hit;
		}
	}

	return supported[0];
}
