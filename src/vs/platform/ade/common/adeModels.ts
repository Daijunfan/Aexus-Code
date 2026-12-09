/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/**
 * Authoritative domain models, closed-set error codes (28), and wire envelopes
 * for the refactored ADE lightweight multi-agent orchestration system.
 *
 * Strictly pure TypeScript (zero Node.js imports) to satisfy `valid-layers-check`.
 */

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

/**
 * Closed set of 28 standard error codes across Ticket (9), Orchestration (11), and Whiteboard (8).
 */
export type AdeErrorCode =
	// 1. Ticket (9)
	| 'ERR_UNAUTHORIZED'
	| 'ERR_TICKET_NOT_FOUND'
	| 'ERR_FORBIDDEN'
	| 'ERR_CROSS_PROJECT'
	| 'ERR_LEVEL_EXCEEDED'
	| 'ERR_NOT_HOLDER'
	| 'ERR_RETURN_REQUIRED'
	| 'ERR_DETAIL_NOT_FOUND'
	| 'ERR_INVALID_ARGS'
	// 2. Orchestration (11)
	| 'ERR_FORBIDDEN_HIERARCHY'
	| 'ERR_CROSS_DEPT'
	| 'ERR_AGENT_NOT_FOUND'
	| 'ERR_ENGINE_LOCKED'
	| 'ERR_HAS_SUBORDINATES'
	| 'ERR_NOT_IN_DEPT_TREE'
	| 'ERR_BOARD_NOT_OWNER'
	| 'ERR_BOARD_NOT_IN_DEPT'
	| 'ERR_PEER_TICKET_FORBIDDEN'
	| 'ERR_TICKET_FROZEN'
	| 'ERR_IS_DEPT_ROOT'
	// 3. White Board (8)
	| 'ERR_BOARD_NOT_FOUND'
	| 'ERR_WB_FORBIDDEN'
	| 'ERR_WB_NOT_OWNER'
	| 'ERR_DEPT_BOARD_EXISTS'
	| 'ERR_INVALID_TAG'
	| 'ERR_ITEM_NOT_AUTHOR'
	| 'ERR_FILE_NOT_READABLE'
	| 'ERR_NOTE_TARGET_INVALID';

export const ADE_ERROR_CODES: readonly AdeErrorCode[] = [
	'ERR_UNAUTHORIZED',
	'ERR_TICKET_NOT_FOUND',
	'ERR_FORBIDDEN',
	'ERR_CROSS_PROJECT',
	'ERR_LEVEL_EXCEEDED',
	'ERR_NOT_HOLDER',
	'ERR_RETURN_REQUIRED',
	'ERR_DETAIL_NOT_FOUND',
	'ERR_INVALID_ARGS',
	'ERR_FORBIDDEN_HIERARCHY',
	'ERR_CROSS_DEPT',
	'ERR_AGENT_NOT_FOUND',
	'ERR_ENGINE_LOCKED',
	'ERR_HAS_SUBORDINATES',
	'ERR_NOT_IN_DEPT_TREE',
	'ERR_BOARD_NOT_OWNER',
	'ERR_BOARD_NOT_IN_DEPT',
	'ERR_PEER_TICKET_FORBIDDEN',
	'ERR_TICKET_FROZEN',
	'ERR_IS_DEPT_ROOT',
	'ERR_BOARD_NOT_FOUND',
	'ERR_WB_FORBIDDEN',
	'ERR_WB_NOT_OWNER',
	'ERR_DEPT_BOARD_EXISTS',
	'ERR_INVALID_TAG',
	'ERR_ITEM_NOT_AUTHOR',
	'ERR_FILE_NOT_READABLE',
	'ERR_NOTE_TARGET_INVALID',
] as const;

export class AdeError extends Error {
	readonly code: AdeErrorCode;

	constructor(
		code: AdeErrorCode,
		message: string,
	) {
		super(message);
		this.code = code;
		this.name = 'AdeError';
	}
}

export function isAdeError(err: unknown): err is AdeError {
	return err instanceof AdeError || Boolean(
		err && typeof err === 'object' && Object.prototype.hasOwnProperty.call(err, 'code') && typeof (err as { code?: unknown }).code === 'string'
		&& (ADE_ERROR_CODES as readonly string[]).includes((err as { code: string }).code),
	);
}

/**
 * Exact system prefix head for Ticket delivery messages.
 * Full line 1 MUST be `"[系统提示词: 此消息是来自Agent {<from_id>}的Ticket] "` (note trailing single ASCII space!).
 */
export const ADE_TICKET_SYSTEM_PREFIX_HEAD = '[系统提示词: 此消息是来自Agent {';
export const ADE_TICKET_SYSTEM_PREFIX_TAIL = '}的Ticket] ';

export function buildAdeTicketSystemPrefix(fromAgentId: string): string {
	return `${ADE_TICKET_SYSTEM_PREFIX_HEAD}${fromAgentId}${ADE_TICKET_SYSTEM_PREFIX_TAIL}`;
}

export function collapseSingleLineSummary(raw: string): string {
	return raw.replace(/[\r\n]+/g, ' ').replace(/\s{2,}/g, ' ').trim();
}

export function formatAdeTicketDeliveryPayload(input: {
	readonly fromId: string;
	readonly ticketId: string;
	readonly taskId: string;
	readonly taskType: string;
	readonly needReturn: boolean;
	readonly hasDetailRef: boolean;
	readonly hasHistoryRef: boolean;
	readonly taskTitle: string;
	readonly summary: string;
}): string {
	const prefix = buildAdeTicketSystemPrefix(input.fromId);
	const cleanTitle = collapseSingleLineSummary(input.taskTitle);
	const cleanSummary = collapseSingleLineSummary(input.summary);
	return [
		prefix,
		`ticket_id: ${input.ticketId} | task_id: ${input.taskId} | task_type: ${input.taskType} | need_return: ${input.needReturn ? 'true' : 'false'}`,
		`has_detail_ref: ${input.hasDetailRef ? 'true' : 'false'} | has_history_ref: ${input.hasHistoryRef ? 'true' : 'false'}`,
		`task_title: ${cleanTitle}`,
		`summary: ${cleanSummary}`,
	].join('\n');
}

export function formatLevelLabel(level: number): string {
	return `L${Math.max(1, Math.floor(level))}`;
}

export function parseLevelInput(raw: string | number): number {
	if (typeof raw === 'number') {
		if (!Number.isInteger(raw) || raw < 1) {
			throw new AdeError('ERR_INVALID_ARGS', 'level 必须为大于等于 1 的正整数');
		}
		return raw;
	}
	const trimmed = raw.trim();
	const m = /^[Ll]?([1-9]\d*)$/.exec(trimmed);
	if (!m) {
		throw new AdeError('ERR_INVALID_ARGS', `非法的职级格式: ${raw}`);
	}
	return Number.parseInt(m[1], 10);
}

export function canonicalEdgePairKey(agentA: string, agentB: string): string {
	return agentA < agentB ? `${agentA}<->${agentB}` : `${agentB}<->${agentA}`;
}

export type AdeLayoutDirection = 'TD' | 'LR' | 'RADIAL' | 'GRID';
export type AdeSessionPhase = 'unstarted' | 'starting' | 'started';
export type AdeTicketDeliveryMode = 'queue' | 'steer';
export type AdeOutboxDeliveryState = 'pending' | 'claimed' | 'acked' | 'failed' | 'blocked_cli';
export type AdeTicketLifecycleStatus = 'active' | 'frozen_orphan' | 'destroyed';
export type AdeBoardPermission = 'read' | 'write' | 'read_write';
export type AdeEffectiveBoardPermission = 'owner' | AdeBoardPermission | 'none';
export type AdeMigrationState = 'idle' | 'transferring' | 'completed' | 'failed';

export interface IAdeBlobPointer {
	readonly blob_id: string;
	readonly storage_host: string; // 'local' or cloud host IP
	readonly storage_path: string;
	readonly size_bytes: number;
	readonly sha256: string;
	readonly content_rev: number;
}

export interface IAdeWorkspaceFolder {
	readonly folder_id: string;
	readonly folder_uri: string;
	readonly display_name: string;
	readonly host: string; // 'local' or cloud host IP
	readonly sort_order: number;
	readonly collapsed: boolean;
	readonly created_at: number;
	readonly updated_at: number;
}

export interface IAdeProjectSummaryItem {
	readonly project_id: string;
	readonly folder_id: string;
	readonly folder_uri: string;
	readonly name: string;
	readonly sort_order: number;
	readonly created_at: number;
	readonly updated_at: number;
}

export interface IAdeCatalogSnapshot {
	readonly folders: readonly IAdeWorkspaceFolder[];
	readonly projects: readonly IAdeProjectSummaryItem[];
}

export interface IAdeProjectHostEntry {
	readonly host_id: string;
	readonly ip: string;
	readonly name: string;
	readonly ssh_alias: string;
	readonly os_kind: 'linux' | 'macos' | 'windows';
	readonly remote_home?: string;
}

export interface IAdeProjectMeta {
	readonly project_id: string;
	readonly folder_id: string;
	readonly folder_uri: string;
	readonly name: string;
	readonly cross_host_ticket_storage: string;
	readonly ticket_migration_epoch: number;
	readonly ticket_migration_state: AdeMigrationState;
	readonly layout_direction: AdeLayoutDirection;
	readonly created_at: number;
	readonly updated_at: number;
}

export interface IAdeAgentNode {
	readonly agent_id: string;
	readonly project_id: string;
	readonly level: number;
	readonly is_top_role: boolean;
	readonly parent_id: string | null;
	readonly name: string;
	readonly role_summary: string;
	readonly host: string;
	readonly engine: string;
	readonly model: string;
	readonly effort: string;
	readonly session_phase: AdeSessionPhase;
	readonly session_started: boolean;
	readonly excluded_dept_ids: readonly string[];
	readonly session_resource?: string;
	readonly native_session_id?: string;
	readonly last_read_doc_rev: number;
	readonly token_gen: number;
	readonly canvas_x?: number;
	readonly canvas_y?: number;
	readonly color_token?: string;
	readonly created_at: number;
	readonly updated_at: number;
}

export interface IAdeDeletedAgentArchive {
	readonly agent_id: string;
	readonly project_id: string;
	readonly name: string;
	readonly level: number;
	readonly role_summary: string;
	readonly host: string;
	readonly deleted_at: number;
}

export interface IAdeDepartment {
	readonly dept_id: string;
	readonly project_id: string;
	readonly name: string;
	readonly root_agent_id: string;
	readonly parent_dept_id: string | null;
	readonly board_permissions: Readonly<Record<string, AdeBoardPermission>>;
	readonly created_by: string;
	readonly created_at: number;
	readonly updated_at: number;
}

export interface IAdeBoardGrant {
	readonly board_id: string;
	readonly agent_id: string;
	readonly permission: AdeBoardPermission;
	readonly granted_by: string;
	readonly updated_at: number;
}

export interface IAdeWhiteboard {
	readonly board_id: string;
	readonly project_id: string;
	readonly name: string;
	readonly owner_id: string | null;
	readonly dept_id: string | null;
	readonly storage_host: string;
	readonly tag_categories: readonly string[];
	readonly migration_epoch: number;
	readonly migration_state: AdeMigrationState;
	readonly migration_progress?: {
		readonly total_items: number;
		readonly completed_items: number;
		readonly last_error?: string;
	};
	readonly canvas_x?: number;
	readonly canvas_y?: number;
	readonly created_at: number;
	readonly updated_at: number;
}

export interface IAdeBoardItemPublicSummary {
	readonly item_id: string;
	readonly item_type: 'msg' | 'file';
	readonly author_id: string;
	readonly summary: string;
	readonly stars: 1 | 2 | 3 | 4 | 5;
	readonly tags: readonly string[];
	readonly is_pinned: boolean;
	readonly has_detail: boolean;
	readonly file_meta: { readonly filename: string; readonly size_bytes: number } | null;
	readonly created_at: number;
}

export interface IAdeBoardNotePublicItem {
	readonly note_id: string;
	readonly from_id: string;
	readonly content_preview: string;
	readonly has_detail: boolean;
	readonly created_at: number;
}

export interface IAdeTicketTaskPublic {
	readonly task_id: string;
	readonly task_type: string;
	readonly task_title: string;
	readonly task_comment: {
		readonly summary: string;
		readonly has_detail_ref: boolean;
	};
}

/**
 * Exact 10-field public Ticket view mandated by Rebuild/Ticket.md (`ade_get`).
 */
export interface IAdeTicketPublicView {
	readonly ticket_id: string;
	readonly project_id: string;
	readonly creator_id: string;
	readonly ticket_level: number;
	readonly from_id: string;
	readonly to_id: string;
	readonly delivery_mode: AdeTicketDeliveryMode;
	readonly need_return: boolean;
	readonly current_task: IAdeTicketTaskPublic;
	readonly has_history_ref: boolean;
}

export interface IAdeTicketSummaryCard {
	readonly ticket_id: string;
	readonly creator_id: string;
	readonly peer_id: string;
	readonly ticket_level: number;
	readonly from_id: string;
	readonly to_id: string;
	readonly holder_id: string | null;
	readonly delivery_mode: AdeTicketDeliveryMode;
	readonly need_return: boolean;
	readonly current_task_id: string;
	readonly current_task_type: string;
	readonly current_task_title: string;
	readonly current_task_summary: string;
	readonly current_has_detail_ref: boolean;
	readonly has_history_ref: boolean;
	readonly status: AdeTicketLifecycleStatus;
	readonly created_at: number;
	readonly updated_at: number;
}

export interface IAdeProjectSnapshot {
	readonly meta: IAdeProjectMeta;
	readonly hosts: readonly IAdeProjectHostEntry[];
	readonly agents: readonly IAdeAgentNode[];
	readonly deleted_agents: readonly IAdeDeletedAgentArchive[];
	readonly departments: readonly IAdeDepartment[];
	readonly whiteboards: readonly IAdeWhiteboard[];
	readonly board_grants: readonly IAdeBoardGrant[];
	readonly tickets: readonly IAdeTicketSummaryCard[];
	readonly completed_tickets?: readonly IAdeTicketSummaryCard[];
	readonly edge_latest_transfer_at: Readonly<Record<string, number>>;
}

export interface IAdeTicketTransferHop {
	readonly edge_pair_key: string;
	readonly hop_from_id: string;
	readonly hop_to_id: string;
	readonly hop_seq: number;
	readonly total_hops: number;
}

export interface IAdeTicketTransferAnimationEvent {
	readonly transfer_group_id: string;
	readonly project_id: string;
	readonly ticket_id: string;
	readonly task_id: string;
	readonly origin_from_id: string;
	readonly target_to_id: string;
	readonly transferred_at: number;
	readonly hops: readonly IAdeTicketTransferHop[];
}

export interface IAdeEdgeTransferRecord {
	readonly transfer_id: string;
	readonly project_id: string;
	readonly edge_pair_key: string;
	readonly hop_from_id: string;
	readonly hop_to_id: string;
	readonly hop_seq: number;
	readonly total_hops: number;
	readonly origin_from_id: string;
	readonly origin_from_name: string;
	readonly target_to_id: string;
	readonly target_to_name: string;
	readonly ticket_id: string;
	readonly task_id: string;
	readonly action_kind: 'create' | 'edit';
	readonly task_type: string;
	readonly task_title: string;
	readonly summary: string;
	readonly has_detail_ref: boolean;
	readonly ticket_status: AdeTicketLifecycleStatus;
	readonly transferred_at: number;
}

export interface IAdeUiTicketTaskRecord {
	readonly task_id: string;
	readonly seq: number;
	readonly is_archived: boolean;
	readonly from_id: string;
	readonly from_name: string;
	readonly to_id: string;
	readonly to_name: string;
	readonly delivery_mode: AdeTicketDeliveryMode;
	readonly need_return: boolean;
	readonly task_type: string;
	readonly task_title: string;
	readonly summary: string;
	readonly has_detail_ref: boolean;
	readonly detail_truncated: boolean;
	readonly created_at: number;
}

export interface IAdeUiCanvasLayoutPatch {
	readonly layoutDirection?: AdeLayoutDirection;
	readonly nodePositions?: Readonly<Record<string, { readonly x: number; readonly y: number; readonly color?: string }>>;
	readonly resetPinnedPositions?: boolean;
}

export interface IAdeUiTicketFullInspection {
	readonly public_ticket: IAdeTicketPublicView;
	readonly status: AdeTicketLifecycleStatus;
	readonly creator_name: string;
	readonly peer_id: string;
	readonly peer_name: string;
	readonly created_at: number;
	readonly updated_at: number;
	readonly frozen_at?: number;
	readonly destroyed_at?: number;
	readonly all_tasks: readonly IAdeUiTicketTaskRecord[];
}
