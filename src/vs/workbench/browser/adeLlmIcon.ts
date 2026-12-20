/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

const SVG_NS = 'http://www.w3.org/2000/svg';

export type AdeLlmProviderKind =
	| 'openai'
	| 'anthropic'
	| 'deepseek'
	| 'gemini'
	| 'qwen'
	| 'kimi'
	| 'glm'
	| 'grok'
	| 'meta'
	| 'mistral'
	| 'minimax'
	| 'generic';

export type AdeLlmPickerVendor =
	| 'openai'
	| 'anthropic'
	| 'deepseek'
	| 'gemini'
	| 'qwen'
	| 'kimi'
	| 'glm'
	| 'grok'
	| 'generic';

export type AdeModelCategoryOverrides = Readonly<Record<string, Readonly<Record<string, AdeLlmPickerVendor>>>>;

export const ADE_LLM_PROVIDER_LABELS: Readonly<Record<AdeLlmProviderKind, string>> = {
	openai: 'OpenAI GPT',
	anthropic: 'Anthropic Claude',
	deepseek: 'DeepSeek',
	gemini: 'Google Gemini',
	qwen: 'Alibaba Qwen',
	kimi: 'Moonshot Kimi',
	glm: 'Zhipu GLM',
	grok: 'xAI Grok',
	meta: 'Meta Llama',
	mistral: 'Mistral AI',
	minimax: 'MiniMax',
	generic: 'Other Models',
};

export interface IAdeLlmModelOption {
	readonly id: string;
	readonly label: string;
	readonly supported: boolean;
	readonly configured?: boolean;
	readonly customCategorized?: boolean;
}

export interface IAdeLlmVendorCatalogEntry {
	readonly vendor: AdeLlmPickerVendor;
	readonly shortLabel: string;
	readonly fullLabel: string;
	readonly supported: boolean;
	readonly supportedCount: number;
	readonly models: readonly IAdeLlmModelOption[];
}

export const ADE_LLM_PICKER_VENDORS: readonly { readonly vendor: AdeLlmPickerVendor; readonly shortLabel: string }[] = [
	{ vendor: 'openai', shortLabel: 'GPT' },
	{ vendor: 'anthropic', shortLabel: 'Claude' },
	{ vendor: 'deepseek', shortLabel: 'DeepSeek' },
	{ vendor: 'gemini', shortLabel: 'Gemini' },
	{ vendor: 'qwen', shortLabel: 'Qwen' },
	{ vendor: 'kimi', shortLabel: 'Kimi' },
	{ vendor: 'glm', shortLabel: 'GLM' },
	{ vendor: 'grok', shortLabel: 'Grok' },
	{ vendor: 'generic', shortLabel: 'Other' },
];

/**
 * Minimal baseline fallback models used ONLY before async dynamic probing resolves
 * or when no host models could be discovered. Zero fictional static models.
 */
export const ADE_ENGINE_NATIVE_MODELS: Readonly<Record<string, readonly string[]>> = {
	'aexus-claude': ['claude-sonnet-4-6', 'claude-opus-4-6', 'claude-haiku-4-5', 'claude-sonnet-4-5', 'sonnet', 'opus', 'haiku'],
	'aexus-codex': ['gpt-5.3-codex', 'gpt-5.2-codex', 'o4-mini'],
	'aexus-dsh': ['deepseek-reasoner', 'deepseek-chat'],
	'aexus-antigravity': ['gemini-2.5-pro', 'gemini-2.5-flash'],
	'aexus-kilo': ['claude-sonnet-4-5'],
	'aexus-opencode': ['claude-sonnet-4-5'],
	'aexus-cline': ['claude-sonnet-4-5'],
	'aexus-pi': ['claude-sonnet-4-5'],
};

const PICKER_VENDOR_SET = new Set<AdeLlmPickerVendor>(ADE_LLM_PICKER_VENDORS.map(v => v.vendor));

export function isAdeLlmPickerVendor(value: string | undefined): value is AdeLlmPickerVendor {
	return Boolean(value && PICKER_VENDOR_SET.has(value as AdeLlmPickerVendor));
}

export function normalizeAdeModelIdentityKey(rawId: string): string {
	const trimmed = rawId.trim();
	// DSH tuple format: ["deepseek-official","deepseek-reasoner"]
	if (trimmed.startsWith('[')) {
		try {
			const parsed = JSON.parse(trimmed);
			if (Array.isArray(parsed) && typeof parsed[1] === 'string') {
				return parsed[1].trim().toLowerCase();
			}
		} catch {
			// Fall through
		}
	}
	// Strip provider prefix like "openai/GPT-5" or "group-openai/DeepSeek-V4" for case-insensitive canonical identity
	const slashIdx = trimmed.lastIndexOf('/');
	const tail = slashIdx >= 0 ? trimmed.slice(slashIdx + 1) : trimmed;
	return tail.trim().toLowerCase();
}

export function lookupAdeModelCategoryOverride(
	overrides: AdeModelCategoryOverrides | undefined,
	engineId: string,
	modelId: string | undefined,
): AdeLlmPickerVendor | undefined {
	if (!overrides || !modelId?.trim()) {
		return undefined;
	}
	const engineMap = overrides[engineId];
	if (!engineMap) {
		return undefined;
	}
	const exactLower = modelId.trim().toLowerCase();
	const exactHit = engineMap[exactLower];
	if (isAdeLlmPickerVendor(exactHit)) {
		return exactHit;
	}
	const normKey = normalizeAdeModelIdentityKey(modelId);
	const normHit = engineMap[normKey];
	return isAdeLlmPickerVendor(normHit) ? normHit : undefined;
}

export function toAdePickerVendor(kind: AdeLlmProviderKind): AdeLlmPickerVendor {
	return isAdeLlmPickerVendor(kind) ? kind : 'generic';
}

function classifyModelTokenByName(raw: string): AdeLlmPickerVendor | undefined {
	const normalized = raw.trim().toLowerCase();
	if (!normalized || normalized === 'default') {
		return undefined;
	}
	if (/(^|[/:\s._-])(deepseek|ds-r1|ds-v3|ds-v4|ds_r1|ds_v3|ds_v4)/.test(normalized) || normalized.includes('deepseek')) {
		return 'deepseek';
	}
	if (/(^|[/:\s._-])(claude|sonnet|opus|haiku|fable|mythos|anthropic)/.test(normalized) || normalized.includes('claude')) {
		return 'anthropic';
	}
	if (/(^|[/:\s._-])(gpt|chatgpt|codex|openai|o1|o3|o4)($|[/:\s._-]|[\d])/.test(normalized) || normalized.includes('gpt')) {
		return 'openai';
	}
	if (/(^|[/:\s._-])(gemini|gemma|palm|argon|neon|carbon|hydrogen)($|[/:\s._-]|[\d])/.test(normalized) || normalized.includes('gemini')) {
		return 'gemini';
	}
	if (/(^|[/:\s._-])(qwen|qwq|qvq|dashscope|tongyi)/.test(normalized) || normalized.includes('qwen')) {
		return 'qwen';
	}
	if (/(^|[/:\s._-])(kimi|moonshot)/.test(normalized) || normalized.includes('kimi')) {
		return 'kimi';
	}
	if (/(^|[/:\s._-])(glm|chatglm|zhipu|bigmodel)/.test(normalized) || normalized.includes('glm')) {
		return 'glm';
	}
	if (/(^|[/:\s._-])(grok|xai|x-ai)/.test(normalized) || normalized.includes('grok')) {
		return 'grok';
	}
	return undefined;
}

/**
 * Classifies any model into one of the 8 brand icon categories by its model name, label,
 * or provider prefix (`provider/model`), falling back to `'generic'` (Other Models) when unrecognized.
 */
export function resolveAdePickerVendorByName(modelId: string | undefined, modelLabel?: string): AdeLlmPickerVendor {
	const idText = (modelId ?? '').trim();
	if (idText) {
		const tail = normalizeAdeModelIdentityKey(idText);
		const byTail = classifyModelTokenByName(tail);
		if (byTail) {
			return byTail;
		}
	}
	if (modelLabel?.trim()) {
		const byLabel = classifyModelTokenByName(modelLabel);
		if (byLabel) {
			return byLabel;
		}
	}
	if (idText.includes('/')) {
		const providerPrefix = idText.slice(0, idText.indexOf('/')).trim();
		const byProvider = classifyModelTokenByName(providerPrefix);
		if (byProvider) {
			return byProvider;
		}
	}
	return 'generic';
}

/**
 * Resolves the effective brand icon for a node/model, honoring user per-engine manual categorization first.
 */
export function resolveEffectiveAdeLlmProvider(
	model: string | undefined,
	engineId?: string,
	categoryOverrides?: AdeModelCategoryOverrides,
): AdeLlmProviderKind {
	if (engineId) {
		const manual = lookupAdeModelCategoryOverride(categoryOverrides, engineId, model);
		if (manual) {
			return manual;
		}
	}
	return resolveAdeLlmProvider(model, engineId);
}

/**
 * Resolves the 9 LLM vendor chips (8 brand icons + Other) and their concrete selectable model lists.
 * When non-empty `dynamicModels` (`configuredModels`) are provided, 100% ONLY those real discovered
 * models are grouped by vendor/provider — zero fictional static models and zero `supported: false` pseudo-entries!
 */
export function resolveAdeEngineModelCatalog(
	engineId: string,
	configuredModels?: readonly { readonly id: string; readonly label?: string }[],
	categoryOverrides?: AdeModelCategoryOverrides,
): readonly IAdeLlmVendorCatalogEntry[] {
	const discoveredValid = (configuredModels ?? []).filter(m => m.id && m.id.trim() && m.id.trim().toLowerCase() !== 'default');
	const sourceItems: readonly { readonly id: string; readonly label?: string; readonly isConfigured: boolean }[] = discoveredValid.length > 0
		? discoveredValid.map(m => ({ id: m.id, label: m.label, isConfigured: true }))
		: (ADE_ENGINE_NATIVE_MODELS[engineId] ?? []).map(id => ({ id, label: id, isConfigured: false }));

	const bucketModels = new Map<AdeLlmPickerVendor, IAdeLlmModelOption[]>();
	for (const { vendor } of ADE_LLM_PICKER_VENDORS) {
		bucketModels.set(vendor, []);
	}

	const seenIdLower = new Set<string>();
	for (const item of sourceItems) {
		const rawId = item.id.trim();
		const dedupKey = rawId.toLowerCase();
		if (!rawId || seenIdLower.has(dedupKey)) {
			continue;
		}
		seenIdLower.add(dedupKey);

		let cleanLabel = item.label?.trim() || rawId;
		const redundantSuffix = ` (${rawId})`;
		if (cleanLabel.toLowerCase().endsWith(redundantSuffix.toLowerCase()) && cleanLabel.length > redundantSuffix.length) {
			cleanLabel = cleanLabel.slice(0, -redundantSuffix.length).trim();
		}

		const manualVendor = lookupAdeModelCategoryOverride(categoryOverrides, engineId, rawId);
		const vendor = manualVendor ?? resolveAdePickerVendorByName(rawId, cleanLabel);
		bucketModels.get(vendor)!.push({
			id: rawId,
			label: cleanLabel,
			supported: true,
			...(item.isConfigured ? { configured: true } : {}),
			...(manualVendor ? { customCategorized: true } : {}),
		});
	}

	return ADE_LLM_PICKER_VENDORS.map(({ vendor, shortLabel }): IAdeLlmVendorCatalogEntry => {
		const models = bucketModels.get(vendor)!;
		return {
			vendor,
			shortLabel,
			fullLabel: ADE_LLM_PROVIDER_LABELS[vendor],
			supported: models.length > 0,
			supportedCount: models.length,
			models,
		};
	});
}

export const buildVendorModelGroupsForEngine = resolveAdeEngineModelCatalog;

// Authentic vector paths reused from Aexus Code resources (claude-dark.svg, codex-dark.svg, dsh-dark.svg)
const CLAUDE_SUNBURST_D = 'M4.709 15.955l4.72-2.647.08-.23-.08-.128H9.2l-.79-.048-2.698-.073-2.339-.097-2.266-.122-.571-.121L0 11.784l.055-.352.48-.321.686.06 1.52.103 2.278.158 1.652.097 2.449.255h.389l.055-.157-.134-.098-.103-.097-2.358-1.596-2.552-1.688-1.336-.972-.724-.491-.364-.462-.158-1.008.656-.722.881.06.225.061.893.686 1.908 1.476 2.491 1.833.365.304.145-.103.019-.073-.164-.274-1.355-2.446-1.446-2.49-.644-1.032-.17-.619a2.97 2.97 0 01-.104-.729L6.283.134 6.696 0l.996.134.42.364.62 1.414 1.002 2.229 1.555 3.03.456.898.243.832.091.255h.158V9.01l.128-1.706.237-2.095.23-2.695.08-.76.376-.91.747-.492.584.28.48.685-.067.444-.286 1.851-.559 2.903-.364 1.942h.212l.243-.242.985-1.306 1.652-2.064.73-.82.85-.904.547-.431h1.033l.76 1.129-.34 1.166-1.064 1.347-.881 1.142-1.264 1.7-.79 1.36.073.11.188-.02 2.856-.606 1.543-.28 1.841-.315.833.388.091.395-.328.807-1.969.486-2.309.462-3.439.813-.042.03.049.061 1.549.146.662.036h1.622l3.02.225.79.522.474.638-.079.485-1.215.62-1.64-.389-3.829-.91-1.312-.329h-.182v.11l1.093 1.068 2.006 1.81 2.509 2.33.127.578-.322.455-.34-.049-2.205-1.657-.851-.747-1.926-1.62h-.128v.17l.444.649 2.345 3.521.122 1.08-.17.353-.608.213-.668-.122-1.374-1.925-1.415-2.167-1.143-1.943-.14.08-.674 7.254-.316.37-.729.28-.607-.461-.322-.747.322-1.476.389-1.924.315-1.53.286-1.9.17-.632-.012-.042-.14.018-1.434 1.967-2.18 2.945-1.726 1.845-.414.164-.717-.37.067-.662.401-.589 2.388-3.036 1.44-1.882.93-1.086-.006-.158h-.055L4.132 18.56l-1.13.146-.487-.456.061-.746.231-.243 1.908-1.312-.006.006z';

const OPENAI_BLOSSOM_D = 'M13.795 23.856q-1.188 0-2.256-.448a6.1 6.1 0 0 1-1.9-1.247 5.8 5.8 0 0 1-1.875.306 5.8 5.8 0 0 1-2.944-.777 6.1 6.1 0 0 1-2.184-2.12q-.807-1.34-.808-2.99 0-.682.19-1.482a6.3 6.3 0 0 1-1.472-2.002 5.76 5.76 0 0 1 .024-4.85q.546-1.177 1.52-2.024a5.5 5.5 0 0 1 2.303-1.2A5.55 5.55 0 0 1 5.485 2.62 6.06 6.06 0 0 1 7.575.925 5.85 5.85 0 0 1 10.21.313q1.187 0 2.255.447a6.1 6.1 0 0 1 1.9 1.248 5.8 5.8 0 0 1 1.875-.306q1.59 0 2.944.776a5.9 5.9 0 0 1 2.16 2.12q.832 1.34.832 2.99 0 .682-.19 1.483a6.2 6.2 0 0 1 1.472 2.024q.522 1.13.522 2.378 0 1.272-.546 2.449a6.1 6.1 0 0 1-1.543 2.048 5.45 5.45 0 0 1-2.28 1.177 5.4 5.4 0 0 1-1.115 2.402 5.8 5.8 0 0 1-2.066 1.695 5.85 5.85 0 0 1-2.635.612M7.93 20.913q1.188 0 2.066-.495l4.463-2.542a.52.52 0 0 0 .238-.448v-2.024L8.95 18.676a.97.97 0 0 1-1.044 0L3.419 16.11a.7.7 0 0 1-.024.165v.282q0 1.201.57 2.213.594.99 1.639 1.554 1.044.59 2.326.589m.238-3.838q.143.07.26.07a.46.46 0 0 0 .238-.07l1.781-1.012-5.722-3.296q-.522-.306-.522-.918v-5.11a4.27 4.27 0 0 0-1.9 1.602 4.13 4.13 0 0 0-.712 2.354q0 1.155.594 2.213.593 1.06 1.543 1.601zm5.627 5.227q1.258 0 2.279-.565a4.25 4.25 0 0 0 1.614-1.554q.594-.99.594-2.213v-5.085q0-.283-.237-.424l-1.805-1.036v6.568q0 .613-.522.919l-4.487 2.566q1.163.825 2.564.824m.902-8.617v-3.202l-2.683-1.507-2.707 1.507v3.202l2.707 1.507zm-6.933-7.51q0-.612.522-.918l4.488-2.567a4.34 4.34 0 0 0-2.564-.824q-1.26 0-2.28.565a4.25 4.25 0 0 0-1.614 1.554q-.57.99-.57 2.213v5.062q0 .283.237.447l1.781 1.036zm12.061 11.253a4.13 4.13 0 0 0 1.876-1.6 4.2 4.2 0 0 0 .712-2.355q0-1.154-.593-2.213-.594-1.06-1.544-1.6l-4.44-2.543q-.142-.095-.26-.071a.46.46 0 0 0-.238.07l-1.78.99 5.745 3.319q.26.141.38.377a.9.9 0 0 1 .142.518zm-4.772-11.96q.522-.33 1.045 0l4.51 2.614v-.424q0-1.13-.57-2.142a4.1 4.1 0 0 0-1.59-1.648q-1.02-.613-2.374-.613-1.187 0-2.066.495L9.545 6.292a.52.52 0 0 0-.238.448v2.025z';

const DEEPSEEK_WHALE_D = 'M23.748 4.651c-.254-.124-.364.113-.512.233-.051.04-.094.09-.137.137-.372.397-.806.657-1.373.626-.829-.046-1.537.214-2.163.848-.133-.782-.575-1.248-1.247-1.548-.352-.155-.708-.311-.955-.65-.172-.24-.219-.509-.305-.774-.055-.16-.11-.323-.293-.35-.2-.031-.278.136-.356.276-.313.572-.434 1.202-.422 1.84.027 1.436.633 2.58 1.838 3.393.137.094.172.187.129.323-.082.28-.18.553-.266.833-.055.179-.137.218-.328.14a5.5 5.5 0 0 1-1.737-1.179c-.857-.828-1.631-1.743-2.597-2.46a12 12 0 0 0-.689-.47c-.985-.957.13-1.743.387-1.836.27-.098.094-.433-.778-.428-.872.003-1.67.295-2.687.685a3 3 0 0 1-.465.136 9.6 9.6 0 0 0-2.883-.101c-1.885.21-3.39 1.1-4.497 2.622C.082 8.776-.231 10.854.152 13.02c.403 2.284 1.568 4.175 3.36 5.653 1.857 1.533 3.997 2.284 6.438 2.14 1.482-.085 3.132-.284 4.994-1.86.47.234.962.328 1.78.398.629.058 1.235-.031 1.705-.129.735-.155.684-.836.418-.961-2.155-1.004-1.682-.595-2.112-.926 1.095-1.295 2.768-3.598 3.284-6.733.05-.346.115-.834.108-1.114-.004-.171.035-.238.23-.257a4.2 4.2 0 0 0 1.545-.475c1.397-.763 1.96-2.016 2.093-3.517.02-.23-.004-.467-.247-.588M11.58 18.168c-2.088-1.642-3.101-2.183-3.52-2.16-.39.024-.32.472-.234.763.09.288.207.487.371.74.114.167.192.416-.113.603-.673.416-1.842-.14-1.897-.168-1.361-.801-2.5-1.86-3.301-3.306-.775-1.393-1.225-2.888-1.299-4.482-.02-.385.094-.522.477-.592a4.7 4.7 0 0 1 1.53-.038c2.131.311 3.946 1.264 5.467 2.774.868.86 1.525 1.887 2.202 2.89.72 1.066 1.494 2.082 2.48 2.915.348.291.626.513.892.677-.802.09-2.14.109-3.055-.615zm1.001-6.44a.306.306 0 0 1 .415-.287.3.3 0 0 1 .113.074.3.3 0 0 1 .086.214c0 .17-.136.307-.308.307a.303.303 0 0 1-.306-.307m3.11 1.596c-.2.081-.4.151-.591.16a1.25 1.25 0 0 1-.798-.254c-.274-.23-.47-.358-.551-.758a1.7 1.7 0 0 1 .015-.588c.07-.327-.007-.537-.238-.727-.188-.156-.426-.199-.689-.199a.6.6 0 0 1-.254-.078.253.253 0 0 1-.114-.358 1 1 0 0 1 .192-.21c.356-.202.767-.136 1.146.016.352.144.618.408 1.001.782.392.451.462.576.685.915.176.264.336.536.446.848.066.194-.02.353-.25.45';

const GEMINI_SPARKLE_D = 'M12 1.2C12.7 7.1 16.9 11.3 22.8 12C16.9 12.7 12.7 16.9 12 22.8C11.3 16.9 7.1 12.7 1.2 12C7.1 11.3 11.3 7.1 12 1.2Z';

const QWEN_STAR_D = 'M12 1.5L15.1 6.7L21.1 6.7L18.1 12L21.1 17.3L15.1 17.3L12 22.5L8.9 17.3L2.9 17.3L5.9 12L2.9 6.7L8.9 6.7Z';

const META_INFINITY_D = 'M6.8 6.5C4.1 6.5 2 9.1 2 12.2C2 15.1 3.7 17.5 6.1 17.5C8.1 17.5 9.6 16.1 11.4 13.1L12.6 10.9C14.1 8.4 15.4 7.5 16.9 7.5C18.8 7.5 20 9.4 20 12C20 14.5 18.7 16.2 17 16.2C15.5 16.2 14.4 15.1 13.2 13.2';

let svgGradientUid = 0;

function createSvgElement(doc: Document, tag: string, attrs: Record<string, string>): SVGElement {
	const el = doc.createElementNS(SVG_NS, tag);
	for (const [k, v] of Object.entries(attrs)) {
		el.setAttribute(k, v);
	}
	return el;
}

/**
 * Maps any LLM model identifier (e.g. `gpt-5.3-codex`, `claude-opus-4-6`, `deepseek-r1`,
 * `gemini-2.5-pro`, `qwen3-coder-plus`, `o4-mini`, `kimi-k2`, `glm-4.7`, `grok-3`, `llama-4`,
 * `mistral-large`, `minimax-m1`) to its underlying LLM brand icon kind.
 */
export function resolveAdeLlmProvider(model: string | undefined, fallbackEngineId?: string): AdeLlmProviderKind {
	const normalized = (model ?? '').trim().toLowerCase();
	if (normalized && normalized !== 'default') {
		if (/(^|[/:\s._-])(deepseek|ds-r1|ds-v3|ds-v4|ds_r1|ds_v3|ds_v4)/.test(normalized) || normalized.includes('deepseek')) {
			return 'deepseek';
		}
		if (/(^|[/:\s._-])(claude|sonnet|opus|haiku|fable|mythos|anthropic)/.test(normalized) || normalized.includes('claude')) {
			return 'anthropic';
		}
		if (/(^|[/:\s._-])(gpt|chatgpt|codex|openai|o1|o3|o4)($|[/:\s._-]|[\d])/.test(normalized) || normalized.includes('openai') || normalized.includes('gpt')) {
			return 'openai';
		}
		if (/(^|[/:\s._-])(gemini|gemma|google|palm|argon|neon|carbon|hydrogen)($|[/:\s._-]|[\d])/.test(normalized) || normalized.includes('gemini')) {
			return 'gemini';
		}
		if (/(^|[/:\s._-])(qwen|qwq|alibaba|dashscope|tongyi)/.test(normalized) || normalized.includes('qwen')) {
			return 'qwen';
		}
		if (/(^|[/:\s._-])(kimi|moonshot)/.test(normalized) || normalized.includes('kimi')) {
			return 'kimi';
		}
		if (/(^|[/:\s._-])(glm|chatglm|zhipu|bigmodel)/.test(normalized) || normalized.includes('glm')) {
			return 'glm';
		}
		if (/(^|[/:\s._-])(grok|xai|x-ai)/.test(normalized) || normalized.includes('grok')) {
			return 'grok';
		}
		if (/(^|[/:\s._-])(llama|meta-llama|meta\/)/.test(normalized) || normalized.includes('llama')) {
			return 'meta';
		}
		if (/(^|[/:\s._-])(mistral|mixtral|codestral|devstral|pixtral|ministral)/.test(normalized) || normalized.includes('mistral')) {
			return 'mistral';
		}
		if (/(^|[/:\s._-])(minimax|abab)/.test(normalized) || normalized.includes('minimax')) {
			return 'minimax';
		}
	}

	switch (fallbackEngineId) {
		case 'aexus-claude':
			return 'anthropic';
		case 'aexus-codex':
			return 'openai';
		case 'aexus-dsh':
			return 'deepseek';
		case 'aexus-antigravity':
			return 'gemini';
		default:
			return 'generic';
	}
}

export function buildAdeLlmIconSvg(doc: Document, kind: AdeLlmProviderKind): SVGElement {
	if (kind === 'openai') {
		const svg = createSvgElement(doc, 'svg', { viewBox: '-0.6 -0.6 25.2 25.2', preserveAspectRatio: 'xMidYMid meet', 'aria-hidden': 'true' });
		svg.appendChild(createSvgElement(doc, 'path', { class: 'ade-llm-openai-ink', d: OPENAI_BLOSSOM_D, fill: '#FFFFFF' }));
		return svg;
	}
	if (kind === 'anthropic') {
		const svg = createSvgElement(doc, 'svg', { viewBox: '-0.6 -0.6 25.2 25.2', preserveAspectRatio: 'xMidYMid meet', 'aria-hidden': 'true' });
		svg.appendChild(createSvgElement(doc, 'path', { class: 'ade-llm-anthropic-ink', d: CLAUDE_SUNBURST_D, fill: '#E07A5F' }));
		return svg;
	}
	if (kind === 'deepseek') {
		const svg = createSvgElement(doc, 'svg', { viewBox: '-1 -0.5 25.8 25', preserveAspectRatio: 'xMidYMid meet', 'aria-hidden': 'true' });
		svg.appendChild(createSvgElement(doc, 'path', { class: 'ade-llm-deepseek-ink', d: DEEPSEEK_WHALE_D, fill: '#5B7BFF' }));
		return svg;
	}
	if (kind === 'gemini') {
		const gradId = `ade-llm-gem-${++svgGradientUid}`;
		const svg = createSvgElement(doc, 'svg', { viewBox: '0 0 24 24', 'aria-hidden': 'true' });
		const defs = createSvgElement(doc, 'defs', {});
		const grad = createSvgElement(doc, 'linearGradient', { id: gradId, x1: '2', y1: '2', x2: '22', y2: '22', gradientUnits: 'userSpaceOnUse' });
		grad.appendChild(createSvgElement(doc, 'stop', { class: 'ade-llm-gemini-stop-0', offset: '0%', 'stop-color': '#38BDF8' }));
		grad.appendChild(createSvgElement(doc, 'stop', { class: 'ade-llm-gemini-stop-1', offset: '52%', 'stop-color': '#4F8BFF' }));
		grad.appendChild(createSvgElement(doc, 'stop', { class: 'ade-llm-gemini-stop-2', offset: '100%', 'stop-color': '#A855F7' }));
		defs.appendChild(grad);
		svg.appendChild(defs);
		svg.appendChild(createSvgElement(doc, 'path', { class: 'ade-llm-gemini-star', d: GEMINI_SPARKLE_D, fill: `url(#${gradId})` }));
		return svg;
	}
	if (kind === 'qwen') {
		const gradId = `ade-llm-qwen-${++svgGradientUid}`;
		const svg = createSvgElement(doc, 'svg', { viewBox: '0 0 24 24', 'aria-hidden': 'true' });
		const defs = createSvgElement(doc, 'defs', {});
		const grad = createSvgElement(doc, 'linearGradient', { id: gradId, x1: '3', y1: '2', x2: '21', y2: '22', gradientUnits: 'userSpaceOnUse' });
		grad.appendChild(createSvgElement(doc, 'stop', { class: 'ade-llm-qwen-stop-0', offset: '0%', 'stop-color': '#8B5CF6' }));
		grad.appendChild(createSvgElement(doc, 'stop', { class: 'ade-llm-qwen-stop-1', offset: '55%', 'stop-color': '#6366F1' }));
		grad.appendChild(createSvgElement(doc, 'stop', { class: 'ade-llm-qwen-stop-2', offset: '100%', 'stop-color': '#38BDF8' }));
		defs.appendChild(grad);
		svg.appendChild(defs);
		svg.appendChild(createSvgElement(doc, 'path', { class: 'ade-llm-qwen-star', d: QWEN_STAR_D, fill: `url(#${gradId})` }));
		svg.appendChild(createSvgElement(doc, 'circle', { class: 'ade-llm-qwen-core', cx: '12', cy: '12', r: '3.2', fill: '#0b1020' }));
		svg.appendChild(createSvgElement(doc, 'path', { class: 'ade-llm-qwen-ray', d: 'M13.5 13.5L17.2 17.2', stroke: '#E0E7FF', 'stroke-width': '2', 'stroke-linecap': 'round' }));
		return svg;
	}
	if (kind === 'kimi') {
		const svg = createSvgElement(doc, 'svg', { viewBox: '0 0 24 24', 'aria-hidden': 'true' });
		svg.appendChild(createSvgElement(doc, 'circle', { class: 'ade-llm-kimi-ring', cx: '12', cy: '12', r: '9.5', fill: 'none', stroke: '#38BDF8', 'stroke-width': '2' }));
		svg.appendChild(createSvgElement(doc, 'path', { class: 'ade-llm-mono-ink', d: 'M8.5 7.5V16.5M8.5 12L15.2 7.5M11.2 10.6L15.8 16.5', fill: 'none', stroke: '#F8FAFC', 'stroke-width': '2.1', 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }));
		svg.appendChild(createSvgElement(doc, 'circle', { class: 'ade-llm-kimi-dot', cx: '17.6', cy: '6.2', r: '1.9', fill: '#38BDF8' }));
		return svg;
	}
	if (kind === 'glm') {
		const svg = createSvgElement(doc, 'svg', { viewBox: '0 0 24 24', 'aria-hidden': 'true' });
		svg.appendChild(createSvgElement(doc, 'rect', { class: 'ade-llm-glm-box', x: '2.5', y: '2.5', width: '19', height: '19', rx: '5', fill: '#2563EB', 'fill-opacity': '0.24', stroke: '#60A5FA', 'stroke-width': '1.6' }));
		svg.appendChild(createSvgElement(doc, 'path', { class: 'ade-llm-glm-mark', d: 'M7 7.5H17L7 16.5H17', fill: 'none', stroke: '#93C5FD', 'stroke-width': '2.3', 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }));
		return svg;
	}
	if (kind === 'grok') {
		const svg = createSvgElement(doc, 'svg', { viewBox: '0 0 24 24', 'aria-hidden': 'true' });
		svg.appendChild(createSvgElement(doc, 'circle', { class: 'ade-llm-mono-ring', cx: '12', cy: '12', r: '8.5', fill: 'none', stroke: '#E2E8F0', 'stroke-width': '2.1' }));
		svg.appendChild(createSvgElement(doc, 'path', { class: 'ade-llm-mono-ink', d: 'M4.5 19.5L19.5 4.5', stroke: '#F8FAFC', 'stroke-width': '2.4', 'stroke-linecap': 'round' }));
		return svg;
	}
	if (kind === 'meta') {
		const svg = createSvgElement(doc, 'svg', { viewBox: '0 0 24 24', 'aria-hidden': 'true' });
		svg.appendChild(createSvgElement(doc, 'path', {
			class: 'ade-llm-meta-ink',
			d: `${META_INFINITY_D}M17.2 6.5C19.9 6.5 22 9.1 22 12.2C22 15.1 20.3 17.5 17.9 17.5C15.9 17.5 14.4 16.1 12.6 13.1L11.4 10.9C9.9 8.4 8.6 7.5 7.1 7.5C5.2 7.5 4 9.4 4 12C4 14.5 5.3 16.2 7 16.2`,
			fill: 'none',
			stroke: '#38BDF8',
			'stroke-width': '2.1',
			'stroke-linecap': 'round',
			'stroke-linejoin': 'round',
		}));
		return svg;
	}
	if (kind === 'mistral') {
		const svg = createSvgElement(doc, 'svg', { viewBox: '0 0 24 24', 'aria-hidden': 'true' });
		const blocks: readonly [string, string, string, string, string, string?][] = [
			['3', '4', '4', '3.2', '#FFD800', 'ade-llm-mistral-top'],
			['17', '4', '4', '3.2', '#FFD800', 'ade-llm-mistral-top'],
			['3', '7.6', '7.5', '3.2', '#FFAF00', 'ade-llm-mistral-mid'],
			['13.5', '7.6', '7.5', '3.2', '#FFAF00', 'ade-llm-mistral-mid'],
			['3', '11.2', '18', '3.2', '#FF8205', 'ade-llm-mistral-center'],
			['3', '14.8', '4', '3.2', '#FA520F', 'ade-llm-mistral-low'],
			['10', '14.8', '4', '3.2', '#FA520F', 'ade-llm-mistral-low'],
			['17', '14.8', '4', '3.2', '#FA520F', 'ade-llm-mistral-low'],
			['3', '18.4', '4', '2.8', '#E10500', 'ade-llm-mistral-bot'],
			['17', '18.4', '4', '2.8', '#E10500', 'ade-llm-mistral-bot'],
		];
		for (const [x, y, width, height, fill, cls] of blocks) {
			svg.appendChild(createSvgElement(doc, 'rect', cls ? { class: cls, x, y, width, height, rx: '0.6', fill } : { x, y, width, height, rx: '0.6', fill }));
		}
		return svg;
	}
	if (kind === 'minimax') {
		const gradId = `ade-llm-mm-${++svgGradientUid}`;
		const svg = createSvgElement(doc, 'svg', { viewBox: '0 0 24 24', 'aria-hidden': 'true' });
		const defs = createSvgElement(doc, 'defs', {});
		const grad = createSvgElement(doc, 'linearGradient', { id: gradId, x1: '2', y1: '18', x2: '22', y2: '6', gradientUnits: 'userSpaceOnUse' });
		grad.appendChild(createSvgElement(doc, 'stop', { class: 'ade-llm-minimax-stop-0', offset: '0%', 'stop-color': '#FB7185' }));
		grad.appendChild(createSvgElement(doc, 'stop', { class: 'ade-llm-minimax-stop-1', offset: '100%', 'stop-color': '#A855F7' }));
		defs.appendChild(grad);
		svg.appendChild(defs);
		svg.appendChild(createSvgElement(doc, 'path', { class: 'ade-llm-minimax-wave', d: 'M3.5 16.5V7.5L8.2 13L12 8.2L15.8 13L20.5 7.5V16.5', fill: 'none', stroke: `url(#${gradId})`, 'stroke-width': '2.4', 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }));
		return svg;
	}

	const svg = createSvgElement(doc, 'svg', { viewBox: '0 0 24 24', 'aria-hidden': 'true' });
	svg.appendChild(createSvgElement(doc, 'rect', { class: 'ade-llm-generic-tile-strong', x: '3', y: '3', width: '7.5', height: '7.5', rx: '2', fill: '#94A3B8', 'fill-opacity': '0.92' }));
	svg.appendChild(createSvgElement(doc, 'rect', { class: 'ade-llm-generic-tile-soft', x: '13.5', y: '3', width: '7.5', height: '7.5', rx: '2', fill: '#94A3B8', 'fill-opacity': '0.62' }));
	svg.appendChild(createSvgElement(doc, 'rect', { class: 'ade-llm-generic-tile-soft', x: '3', y: '13.5', width: '7.5', height: '7.5', rx: '2', fill: '#94A3B8', 'fill-opacity': '0.62' }));
	svg.appendChild(createSvgElement(doc, 'rect', { class: 'ade-llm-generic-tile-strong', x: '13.5', y: '13.5', width: '7.5', height: '7.5', rx: '2', fill: '#94A3B8', 'fill-opacity': '0.92' }));
	return svg;
}

export function renderAdeLlmIcon(
	container: HTMElementOrSvgTarget,
	kind: AdeLlmProviderKind,
	options: { readonly baseClass: string; readonly prefix: string; readonly tooltip?: string },
): void {
	const el = container as HTMLElement;
	const label = options.tooltip || ADE_LLM_PROVIDER_LABELS[kind];
	el.title = label;
	el.setAttribute('aria-label', label);
	const expectedClass = `${options.baseClass} ${options.prefix}-${kind}`;
	if (el.dataset.llmProvider === kind && el.className === expectedClass && el.firstChild) {
		return;
	}
	el.dataset.llmProvider = kind;
	el.className = expectedClass;
	el.style.backgroundImage = '';
	el.replaceChildren(buildAdeLlmIconSvg(el.ownerDocument, kind));
}

/**
 * Creates the iconic Aexus Agent Sessions Magician Single-Emblem Fusion on a 24x24 viewBox:
 *  - Unified Circular Head/Orb (`cx=12, cy=15.6, r=6.6`):
 *      - Left Semicircle: Codex (OpenAI) geometric blossom clipped along `x = 12`
 *      - Right Semicircle: Claude Code (Anthropic) radiant starburst clipped along `x = 12`
 *  - Top: Antigravity sculpted into a sleek Magician's Hat (tapered 'A' crown + levitation arch + hatband + sweeping curved brim)
 */
export function createAexusAgentFusionIconSvg(size = 18, doc: Document = document): SVGSVGElement {
	const uid = ++svgGradientUid;
	const hatGradId = `aexus-fusion-agy-${uid}`;
	const codexClipId = `aexus-fusion-codex-clip-${uid}`;
	const claudeClipId = `aexus-fusion-claude-clip-${uid}`;

	const svg = createSvgElement(doc, 'svg', {
		class: 'aexus-agent-fusion-icon',
		width: String(size),
		height: String(size),
		viewBox: '0 0 24 24',
		fill: 'none',
		preserveAspectRatio: 'xMidYMid meet',
		'aria-hidden': 'true',
	}) as SVGSVGElement;

	const defs = createSvgElement(doc, 'defs', {});

	const grad = createSvgElement(doc, 'linearGradient', {
		id: hatGradId,
		x1: '3',
		y1: '10',
		x2: '21',
		y2: '1.5',
		gradientUnits: 'userSpaceOnUse',
	});
	grad.appendChild(createSvgElement(doc, 'stop', { class: 'aexus-fusion-agy-stop-0', offset: '0%', 'stop-color': '#38BDF8' }));
	grad.appendChild(createSvgElement(doc, 'stop', { class: 'aexus-fusion-agy-stop-1', offset: '52%', 'stop-color': '#6366F1' }));
	grad.appendChild(createSvgElement(doc, 'stop', { class: 'aexus-fusion-agy-stop-2', offset: '100%', 'stop-color': '#A855F7' }));
	defs.appendChild(grad);

	const codexClip = createSvgElement(doc, 'clipPath', { id: codexClipId });
	codexClip.appendChild(createSvgElement(doc, 'rect', { x: '0', y: '8.5', width: '12', height: '15.5' }));
	defs.appendChild(codexClip);

	const claudeClip = createSvgElement(doc, 'clipPath', { id: claudeClipId });
	claudeClip.appendChild(createSvgElement(doc, 'rect', { x: '12', y: '8.5', width: '12', height: '15.5' }));
	defs.appendChild(claudeClip);

	svg.appendChild(defs);

	// Unified circular head/orb backdrop so left Codex & right Claude read as ONE cohesive circle
	svg.appendChild(createSvgElement(doc, 'circle', {
		class: 'aexus-fusion-orb-bg',
		cx: '12',
		cy: '15.6',
		r: '6.6',
		fill: '#0F172A',
		'fill-opacity': '0.32',
	}));

	// Left Semicircle: Authentic Codex (OpenAI) circular blossom centered at (12, 15.6), clipped cleanly at x = 12
	const codexGroup = createSvgElement(doc, 'g', {
		class: 'aexus-fusion-codex',
		'data-fusion-part': 'codex',
		'clip-path': `url(#${codexClipId})`,
	});
	codexGroup.appendChild(createSvgElement(doc, 'path', {
		class: 'aexus-fusion-codex-path',
		d: OPENAI_BLOSSOM_D,
		fill: '#FFFFFF',
		transform: 'translate(5.52, 9.12) scale(0.54)',
	}));
	svg.appendChild(codexGroup);

	// Right Semicircle: Authentic Claude Code (Anthropic) circular starburst centered at (12, 15.6), clipped cleanly at x = 12
	const claudeGroup = createSvgElement(doc, 'g', {
		class: 'aexus-fusion-claude',
		'data-fusion-part': 'claude',
		'clip-path': `url(#${claudeClipId})`,
	});
	claudeGroup.appendChild(createSvgElement(doc, 'path', {
		class: 'aexus-fusion-claude-path',
		d: CLAUDE_SUNBURST_D,
		fill: '#E07A5F',
		transform: 'translate(5.52, 9.12) scale(0.54)',
	}));
	svg.appendChild(claudeGroup);

	// Subtle crisp circular rim unifying the split Codex + Claude orb
	svg.appendChild(createSvgElement(doc, 'circle', {
		class: 'aexus-fusion-orb-rim',
		cx: '12',
		cy: '15.6',
		r: '6.6',
		fill: 'none',
		stroke: 'rgba(148, 163, 184, 0.38)',
		'stroke-width': '0.7',
	}));

	// Top: Antigravity sculpted into a sleek Magician's Hat perched gracefully on the unified orb
	const agyGroup = createSvgElement(doc, 'g', {
		class: 'aexus-fusion-antigravity',
		'data-fusion-part': 'antigravity',
	});
	agyGroup.appendChild(createSvgElement(doc, 'path', {
		class: 'aexus-fusion-agy-crown',
		d: 'M6.5 9.1L9.4 2.6Q12 0.7 14.6 2.6L17.5 9.1Q12 7.8 6.5 9.1Z',
		fill: `url(#${hatGradId})`,
	}));
	agyGroup.appendChild(createSvgElement(doc, 'path', {
		class: 'aexus-fusion-agy-arch',
		d: 'M8.8 6.9Q12 4.1 15.2 6.9',
		fill: 'none',
		stroke: '#E0F2FE',
		'stroke-opacity': '0.92',
		'stroke-width': '1.25',
		'stroke-linecap': 'round',
	}));
	agyGroup.appendChild(createSvgElement(doc, 'path', {
		class: 'aexus-fusion-agy-band',
		d: 'M6.8 8.4Q12 7.1 17.2 8.4',
		fill: 'none',
		stroke: '#7DD3FC',
		'stroke-width': '1.05',
		'stroke-linecap': 'round',
	}));
	agyGroup.appendChild(createSvgElement(doc, 'path', {
		class: 'aexus-fusion-agy-brim',
		d: 'M2.6 9.8Q12 7.4 21.4 9.8Q12 11.2 2.6 9.8Z',
		fill: `url(#${hatGradId})`,
	}));
	svg.appendChild(agyGroup);

	return svg;
}

type HTMElementOrSvgTarget = HTMLElement;
