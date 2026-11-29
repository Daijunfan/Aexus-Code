/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/**
 * Curated per-node accent color palette & lossless normalization helpers shared across
 * Engineering Orchestration (Staff + Whiteboards) and Mission Task DAG views.
 */

export interface IAdeNodeColorPreset {
	readonly id: string;
	readonly labelEn: string;
	readonly labelZh: string;
	readonly hex: string;
}

export const ADE_NODE_COLOR_PRESETS: readonly IAdeNodeColorPreset[] = [
	{ id: 'gold', labelEn: 'Executive Gold', labelZh: '曜石金', hex: '#f59e0b' },
	{ id: 'cyan', labelEn: 'Quantum Cyan', labelZh: '量子青', hex: '#22d3ee' },
	{ id: 'sky', labelEn: 'Azure Sky', labelZh: '天穹蓝', hex: '#38bdf8' },
	{ id: 'indigo', labelEn: 'Electric Indigo', labelZh: '星云靛', hex: '#818cf8' },
	{ id: 'violet', labelEn: 'Nebula Violet', labelZh: '紫晶紫', hex: '#a78bfa' },
	{ id: 'rose', labelEn: 'Plasma Rose', labelZh: '绯红玫', hex: '#fb7185' },
	{ id: 'pink', labelEn: 'Neon Pink', labelZh: '霓虹粉', hex: '#f472b6' },
	{ id: 'emerald', labelEn: 'Matrix Emerald', labelZh: '翡翠绿', hex: '#34d399' },
	{ id: 'teal', labelEn: 'Cyber Teal', labelZh: '赛博碧', hex: '#2dd4bf' },
	{ id: 'amber', labelEn: 'Solar Amber', labelZh: '琥珀黄', hex: '#fbbf24' },
	{ id: 'orange', labelEn: 'Forge Orange', labelZh: '熔岩橙', hex: '#fb923c' },
	{ id: 'slate', labelEn: 'Titanium Slate', labelZh: '钛银灰', hex: '#94a3b8' },
];

const PRESET_BY_ID = new Map<string, IAdeNodeColorPreset>(
	ADE_NODE_COLOR_PRESETS.map(p => [p.id, p]),
);

const COLOR_ALIASES: Readonly<Record<string, string>> = {
	yellow: 'amber',
	blue: 'sky',
	purple: 'violet',
	green: 'emerald',
	red: 'rose',
	crimson: 'rose',
	magenta: 'pink',
	gray: 'slate',
	grey: 'slate',
	silver: 'slate',
};

const HEX3_RE = /^#([0-9a-f]{3})$/i;
const HEX6_RE = /^#([0-9a-f]{6})$/i;

/**
 * Normalizes a user- or code-supplied node color value into either a canonical preset ID
 * (e.g. `'gold'`, `'cyan'`) or a lowercase `#rrggbb` hex string.
 * Returns `undefined` for empty/reset/invalid values (`'default'`, `'auto'`, `'none'`, etc.).
 */
export function normalizeAdeNodeColor(raw: string | null | undefined): string | undefined {
	if (typeof raw !== 'string') {
		return undefined;
	}
	const trimmed = raw.trim().toLowerCase();
	if (!trimmed || trimmed === 'default' || trimmed === 'auto' || trimmed === 'none' || trimmed === 'reset') {
		return undefined;
	}
	if (PRESET_BY_ID.has(trimmed)) {
		return trimmed;
	}
	const aliased = COLOR_ALIASES[trimmed];
	if (aliased && PRESET_BY_ID.has(aliased)) {
		return aliased;
	}
	const m6 = HEX6_RE.exec(trimmed);
	if (m6) {
		return `#${m6[1].toLowerCase()}`;
	}
	const m3 = HEX3_RE.exec(trimmed);
	if (m3) {
		const [r, g, b] = m3[1].toLowerCase();
		return `#${r}${r}${g}${g}${b}${b}`;
	}
	return undefined;
}

/**
 * Resolves a preset ID or hex string into a concrete `#rrggbb` color hex for CSS custom properties and SVG.
 */
export function resolveAdeNodeColorHex(raw: string | null | undefined): string | undefined {
	const normalized = normalizeAdeNodeColor(raw);
	if (!normalized) {
		return undefined;
	}
	const preset = PRESET_BY_ID.get(normalized);
	if (preset) {
		return preset.hex;
	}
	return normalized;
}

export interface IAdeCardAccentPalette {
	readonly paletteId: string;
	readonly hex: string;
	readonly rgb: string;
	readonly isCustom: boolean;
}

export const ADE_CARD_TOP_ROLE_ACCENT: Readonly<Omit<IAdeCardAccentPalette, 'isCustom'>> = {
	paletteId: 'gold',
	hex: '#f59e0b',
	rgb: '245, 158, 11',
};

/**
 * Curated 7-hue vivid ring for non-L1 staff cards when no explicit custom color is set.
 * Sibling L2/L3 cards deterministically fan out across distinct hues so no tier looks monochrome.
 */
export const ADE_CARD_MULTI_HUE_RING: readonly Readonly<Omit<IAdeCardAccentPalette, 'isCustom'>>[] = [
	{ paletteId: 'cyan', hex: '#06b6d4', rgb: '6, 182, 212' },
	{ paletteId: 'indigo', hex: '#6366f1', rgb: '99, 102, 241' },
	{ paletteId: 'emerald', hex: '#10b981', rgb: '16, 185, 129' },
	{ paletteId: 'rose', hex: '#f43f5e', rgb: '244, 63, 94' },
	{ paletteId: 'violet', hex: '#a855f7', rgb: '168, 85, 247' },
	{ paletteId: 'sky', hex: '#0ea5e9', rgb: '14, 165, 233' },
	{ paletteId: 'tangerine', hex: '#f97316', rgb: '249, 115, 22' },
];

const CARD_ROLE_KEYWORD_MATCHERS: readonly { readonly pattern: RegExp; readonly ringIndex: number }[] = [
	{ pattern: /\b(ai|ml|llm|kernel|model|neural|data|vision|quant|algorithm)\b|算法|模型|内核|数据/i, ringIndex: 0 }, // cyan
	{ pattern: /\b(be|backend|distributed|api|server|core|runtime|rpc|service|engine)\b|后端|分布式|服务端|核心/i, ringIndex: 1 }, // indigo
	{ pattern: /\b(sec|secops|security|kali|red[- ]?team|sre|audit|qa|test|testing|verify|guard)\b|安全|审计|测试/i, ringIndex: 2 }, // emerald
	{ pattern: /\b(fe|frontend|ui|ux|design|web|mobile|ios|android|client|product|visual)\b|前端|设计|交互|产品/i, ringIndex: 3 }, // rose
	{ pattern: /\b(doc|docs|knowledge|review|research|strategy|governance|pm|planner|writer|spec)\b|文档|研究|评审|策略/i, ringIndex: 4 }, // violet
	{ pattern: /\b(infra|cloud|network|net|platform|storage|db|database|k8s|docker|cluster)\b|基础设施|云|网络|存储|平台/i, ringIndex: 5 }, // sky
	{ pattern: /\b(build|release|perf|compiler|gpu|cuda|h100|hardware|ci|cd|deploy|forge)\b|构建|发布|性能|编译|硬件/i, ringIndex: 6 }, // tangerine
];

/**
 * Converts a `#rrggbb` hex color into a comma-separated RGB triplet (`r, g, b`) for CSS `rgba(var(--...), alpha)`.
 */
export function hexToRgbTriplet(hex: string): string {
	const m = HEX6_RE.exec(hex.trim());
	if (!m) {
		return '6, 182, 212';
	}
	const n = parseInt(m[1], 16);
	return `${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}`;
}

function stableHash32(seed: string): number {
	let h = 2166136261;
	for (let i = 0; i < seed.length; i++) {
		h ^= seed.charCodeAt(i);
		h = Math.imul(h, 16777619);
	}
	return h >>> 0;
}

export interface IAdeAutoCardAccentInput {
	readonly customColor?: string | null;
	readonly isTopRole?: boolean;
	readonly level?: number;
	readonly agentId?: string;
	readonly departmentId?: string | null;
	readonly department?: string | null;
	readonly roleLabel?: string | null;
	readonly roleSummary?: string | null;
}

/**
 * Deterministically assigns a vibrant accent palette to a staff card:
 * 1. Explicit custom color (`oNode.color`) always wins.
 * 2. L1 / Top-Role / Lead / CEO / Chief Architect -> Warm Amber/Gold (`#f59e0b`).
 * 3. Non-L1 agents -> curated 7-hue ring by role/department keywords or stable FNV-1a hash of `(departmentId || agentId)`.
 */
export function resolveAdeAutoCardAccent(input: IAdeAutoCardAccentInput): IAdeCardAccentPalette {
	const customHex = resolveAdeNodeColorHex(input.customColor);
	if (customHex) {
		const norm = normalizeAdeNodeColor(input.customColor) ?? 'custom';
		return {
			paletteId: norm.startsWith('#') ? 'custom' : norm,
			hex: customHex,
			rgb: hexToRgbTriplet(customHex),
			isCustom: true,
		};
	}

	const levelNum = typeof input.level === 'number' && Number.isFinite(input.level) ? Math.floor(input.level) : 2;
	const labelStr = (input.roleLabel ?? '').trim();
	const isExecutiveRole = Boolean(input.isTopRole)
		|| levelNum === 1
		|| /\b(ceo|cto|chief\s+architect)\b/i.test(labelStr);
	if (isExecutiveRole) {
		return { ...ADE_CARD_TOP_ROLE_ACCENT, isCustom: false };
	}

	const keywordHaystack = [input.department ?? '', labelStr, input.roleSummary ?? ''].join(' ').trim();
	if (keywordHaystack) {
		for (const matcher of CARD_ROLE_KEYWORD_MATCHERS) {
			if (matcher.pattern.test(keywordHaystack)) {
				const pick = ADE_CARD_MULTI_HUE_RING[matcher.ringIndex];
				return { ...pick, isCustom: false };
			}
		}
	}

	const hashSeed = (input.departmentId || input.agentId || labelStr || 'agent').trim();
	const idx = stableHash32(hashSeed) % ADE_CARD_MULTI_HUE_RING.length;
	return { ...ADE_CARD_MULTI_HUE_RING[idx], isCustom: false };
}
