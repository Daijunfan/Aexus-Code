/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { spawn } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from '../../../base/common/path.js';
import { isMacintosh, isWindows } from '../../../base/common/platform.js';
import { IConfigurationService } from '../../configuration/common/configuration.js';
import { IAdeCloudHostBackendService } from '../common/adeCloudHosts.js';
import { stripAgentControlEnv } from '../common/adeEnv.js';
import {
	ADE_ANTIGRAVITY_STATIC_EFFORTS_BY_MODEL,
	ADE_REGISTERED_ENGINES,
	AdeEffortLevel,
	AdeEngineId,
	EngineProbeArgumentError,
	canonicalizeAdeEffortList,
	IAdeModelProbeResult,
	isAdeEffortLevel,
	normalizeAdeEngineId,
	resolveSupportedEffortsForModel,
} from '../common/adeModels.js';

interface IEngineStaticMetadata {
	readonly binaries: readonly string[];
	readonly defaultModels: readonly string[];
	readonly efforts: readonly AdeEffortLevel[];
	readonly defaultEffort: AdeEffortLevel;
}

const CLAUDE_OFFICIAL_BUILTIN_MODELS: readonly string[] = [
	'claude-sonnet-4-6',
	'claude-opus-4-6',
	'claude-haiku-4-5',
	'claude-sonnet-4-5',
	'claude-opus-4-5',
	'sonnet',
	'opus',
	'haiku',
];

const ENGINE_METADATA: Readonly<Record<AdeEngineId, IEngineStaticMetadata>> = {
	claude: {
		binaries: ['claude'],
		defaultModels: CLAUDE_OFFICIAL_BUILTIN_MODELS,
		efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
		defaultEffort: 'medium',
	},
	codex: {
		binaries: ['codex'],
		defaultModels: ['gpt-5.3-codex', 'gpt-5.2-codex', 'gpt-5.2', 'o4-mini'],
		efforts: ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
		defaultEffort: 'medium',
	},
	kilo: {
		binaries: ['kilo', 'kilocode'],
		defaultModels: ['claude-sonnet-4-5'],
		efforts: ['none', 'low', 'high', 'max'],
		defaultEffort: 'high',
	},
	opencode: {
		binaries: ['opencode'],
		defaultModels: ['claude-sonnet-4-5'],
		efforts: ['low', 'medium', 'high', 'extra-high'],
		defaultEffort: 'medium',
	},
	dsh: {
		binaries: ['dsh'],
		defaultModels: ['deepseek-chat', 'deepseek-reasoner'],
		efforts: ['off', 'low', 'high', 'max'],
		defaultEffort: 'high',
	},
	antigravity: {
		binaries: ['agy', 'antigravity'],
		defaultModels: ['gemini-2.5-pro', 'gemini-2.5-flash'],
		efforts: ['low', 'medium', 'high', 'xhigh'],
		defaultEffort: 'medium',
	},
	cline: {
		binaries: ['cline'],
		defaultModels: ['claude-sonnet-4-5'],
		efforts: ['none', 'low', 'medium', 'high', 'xhigh'],
		defaultEffort: 'medium',
	},
	pi: {
		binaries: ['pi'],
		defaultModels: ['claude-sonnet-4-5'],
		efforts: ['off', 'minimal', 'low', 'medium', 'high', 'xhigh'],
		defaultEffort: 'medium',
	},
};

export interface IClaudeRuntimeEnvironmentHint {
	readonly needsClaudeDirCopy: boolean;
}

export interface IAdeProbedEngineMetadata extends IAdeModelProbeResult {
	readonly engine: AdeEngineId;
	readonly models: readonly string[];
	readonly efforts: readonly string[];
	readonly effortsByModel?: Readonly<Record<string, readonly string[]>>;
	readonly defaultEffort: string;
}

export interface IAdeEngineProbeServiceOptions {
	readonly cloudHostService?: IAdeCloudHostBackendService;
	readonly configurationService?: Pick<IConfigurationService, 'getValue'>;
	readonly cacheTtlMs?: number;
	readonly modelCacheTtlMs?: number;
	readonly cliProbeTimeoutMs?: number;
	readonly homedir?: string;
	/** Optional local JSON SWR cache path for 0ms cold-start engine/model dropdowns. */
	readonly swrCachePath?: string;
	/** Disable persistent disk SWR cache when set to true. */
	readonly disableSwrCache?: boolean;
	/** Optional override for deterministic unit tests. */
	readonly customLocalProber?: () => Promise<readonly AdeEngineId[]>;
}

interface ICachedEngineList {
	readonly engines: readonly AdeEngineId[];
	readonly expiresAt: number;
	readonly claudeNeedsSubdirCopy?: boolean;
}

interface ICachedModelProbe {
	readonly result: IAdeProbedEngineMetadata;
	readonly expiresAt: number;
}

interface ISwrEngineEntry {
	readonly engines: readonly AdeEngineId[];
	readonly claudeNeedsSubdirCopy?: boolean;
	readonly updatedAt: number;
}

interface ISwrModelEntry {
	readonly result: IAdeProbedEngineMetadata;
	readonly updatedAt: number;
}

interface IEngineProbeSwrDiskFile {
	readonly version: 1 | 2;
	readonly engines: Record<string, ISwrEngineEntry>;
	readonly models: Record<string, ISwrModelEntry>;
}

const SWR_CACHE_CURRENT_VERSION = 2 as const;

function buildEngineEffortsByModel(
	engine: AdeEngineId,
	models: readonly string[],
	engineEfforts: readonly string[],
	explicitByLower?: ReadonlyMap<string, readonly string[]>,
	seedStaticEntries?: Readonly<Record<string, readonly string[]>>,
): Readonly<Record<string, readonly string[]>> {
	const out: Record<string, readonly string[]> = {};
	const seenLower = new Set<string>();
	if (seedStaticEntries) {
		for (const [k, v] of Object.entries(seedStaticEntries)) {
			const low = k.trim().toLowerCase();
			if (!low) {
				continue;
			}
			out[k] = canonicalizeAdeEffortList(v);
			seenLower.add(low);
		}
	}
	for (const model of models) {
		const low = model.trim().toLowerCase();
		if (!low) {
			continue;
		}
		if (explicitByLower && explicitByLower.has(low)) {
			out[model] = canonicalizeAdeEffortList(explicitByLower.get(low)!);
			seenLower.add(low);
			continue;
		}
		if (!seenLower.has(low)) {
			out[model] = resolveSupportedEffortsForModel(engine, model, engineEfforts);
			seenLower.add(low);
		}
	}
	return out;
}

function sanitizeEffortsByModelRecord(raw: unknown): Readonly<Record<string, readonly string[]>> | undefined {
	const rec = asRecord(raw);
	if (!rec) {
		return undefined;
	}
	const out: Record<string, readonly string[]> = {};
	for (const [modelKey, val] of Object.entries(rec)) {
		const trimmedKey = modelKey.trim();
		if (!trimmedKey || !Array.isArray(val)) {
			continue;
		}
		const clean = val.filter((e): e is string => typeof e === 'string' && e.trim().length > 0);
		out[trimmedKey] = canonicalizeAdeEffortList(clean);
	}
	return out;
}

function compareSemver(a: [number, number, number], b: [number, number, number]): number {
	for (let i = 0; i < 3; i++) {
		if (a[i] !== b[i]) {
			return a[i] - b[i];
		}
	}
	return 0;
}

function parseSemverTuple(raw: string): [number, number, number] | undefined {
	const m = /(\d+)\.(\d+)\.(\d+)/.exec(raw);
	if (!m) {
		return undefined;
	}
	return [Number.parseInt(m[1], 10), Number.parseInt(m[2], 10), Number.parseInt(m[3], 10)];
}

function stripAnsiCodes(raw: string): string {
	return raw.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '');
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
		? value as Record<string, unknown>
		: undefined;
}

function nonEmptyString(value: unknown): string | undefined {
	return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

export function stripJsoncCommentsAndTrailingCommas(text: string): string {
	let result = '';
	let inString = false;
	let inLineComment = false;
	let inBlockComment = false;
	let escaped = false;
	const cleanBom = text.charCodeAt(0) === 0xFEFF ? text.slice(1) : text;

	for (let i = 0; i < cleanBom.length; i++) {
		const ch = cleanBom[i];
		const next = i + 1 < cleanBom.length ? cleanBom[i + 1] : '';
		if (inLineComment) {
			if (ch === '\n') {
				inLineComment = false;
				result += ch;
			}
			continue;
		}
		if (inBlockComment) {
			if (ch === '*' && next === '/') {
				inBlockComment = false;
				i++;
			} else if (ch === '\n') {
				result += ch;
			}
			continue;
		}
		if (inString) {
			result += ch;
			if (escaped) {
				escaped = false;
			} else if (ch === '\\') {
				escaped = true;
			} else if (ch === '"') {
				inString = false;
			}
			continue;
		}
		if (ch === '"') {
			inString = true;
			result += ch;
			continue;
		}
		if (ch === '/' && next === '/') {
			inLineComment = true;
			i++;
			continue;
		}
		if (ch === '/' && next === '*') {
			inBlockComment = true;
			i++;
			continue;
		}
		result += ch;
	}
	return result.replace(/,(\s*[}\]])/g, '$1');
}

export function parseJsonLoose(text: string | undefined): unknown {
	if (!text || !text.trim()) {
		return undefined;
	}
	try {
		return JSON.parse(stripJsoncCommentsAndTrailingCommas(text)) as unknown;
	} catch {
		return undefined;
	}
}

class OrderedModelCollector {
	private readonly list: string[] = [];
	private readonly indexByLower = new Map<string, number>();

	get size(): number {
		return this.list.length;
	}

	private isValidModelId(raw: string): boolean {
		const t = raw.trim();
		if (!t || t.length > 200 || /\s/.test(t)) {
			return false;
		}
		const low = t.toLowerCase();
		if (low === 'default' || low === 'none' || low === 'null' || low === 'undefined') {
			return false;
		}
		return true;
	}

	add(raw: unknown): void {
		const s = nonEmptyString(raw);
		if (!s || !this.isValidModelId(s)) {
			return;
		}
		const low = s.toLowerCase();
		if (this.indexByLower.has(low)) {
			return;
		}
		this.indexByLower.set(low, this.list.length);
		this.list.push(s);
	}

	promoteFirst(raw: unknown): void {
		const s = nonEmptyString(raw);
		if (!s || !this.isValidModelId(s)) {
			return;
		}
		const low = s.toLowerCase();
		const existingIdx = this.indexByLower.get(low);
		if (existingIdx === 0) {
			this.list[0] = s;
			return;
		}
		if (existingIdx !== undefined) {
			this.list.splice(existingIdx, 1);
		}
		this.list.unshift(s);
		this.indexByLower.clear();
		for (let i = 0; i < this.list.length; i++) {
			this.indexByLower.set(this.list[i].toLowerCase(), i);
		}
	}

	toArray(): string[] {
		return [...this.list];
	}
}

export function parseClaudeModelsFromSettings(settingsText: string | undefined): {
	readonly models: readonly string[];
	readonly replaceBuiltInOptions: boolean;
	readonly effortsByModel: Readonly<Record<string, readonly string[]>>;
} {
	const collector = new OrderedModelCollector();
	const explicitByLower = new Map<string, readonly string[]>();
	const parsed = asRecord(parseJsonLoose(settingsText));
	let replaceBuiltInOptions = false;

	const recordExplicitEfforts = (modelRaw: unknown, container: Record<string, unknown> | undefined) => {
		const mid = nonEmptyString(modelRaw);
		if (!mid || !container) {
			return;
		}
		const rawArr = Array.isArray(container.supportedEfforts)
			? container.supportedEfforts
			: Array.isArray(container.effortLevels)
				? container.effortLevels
				: Array.isArray(container.efforts)
					? container.efforts
					: undefined;
		if (!rawArr) {
			return;
		}
		const clean = rawArr.filter((e): e is string => typeof e === 'string' && e.trim().length > 0);
		explicitByLower.set(mid.toLowerCase(), canonicalizeAdeEffortList(clean));
	};

	if (parsed) {
		const topModelVal = parsed.model;
		let topModel: string | undefined;
		if (typeof topModelVal === 'string') {
			topModel = nonEmptyString(topModelVal);
		} else {
			const topRec = asRecord(topModelVal);
			topModel = nonEmptyString(topRec?.value) ?? nonEmptyString(topRec?.model) ?? nonEmptyString(topRec?.id);
			recordExplicitEfforts(topModel, topRec);
		}

		const picker = parsed.modelPicker;
		const pickerRec = asRecord(picker);
		replaceBuiltInOptions = pickerRec?.replaceBuiltInOptions === true;
		const pickerOptions = Array.isArray(picker)
			? picker
			: Array.isArray(pickerRec?.options) ? pickerRec.options : [];
		for (const opt of pickerOptions) {
			if (typeof opt === 'string') {
				collector.add(opt);
			} else {
				const optRec = asRecord(opt);
				if (optRec) {
					const optId = optRec.value ?? optRec.model ?? optRec.id;
					collector.add(optId);
					recordExplicitEfforts(optId, optRec);
				}
			}
		}

		const modelSettingsRec = asRecord(parsed.modelSettings);
		if (modelSettingsRec) {
			for (const [key, val] of Object.entries(modelSettingsRec)) {
				collector.add(key);
				recordExplicitEfforts(key, asRecord(val));
			}
		}

		const envRec = asRecord(parsed.env);
		if (envRec) {
			collector.add(envRec.ANTHROPIC_MODEL);
			collector.add(envRec.ANTHROPIC_DEFAULT_OPUS_MODEL);
			collector.add(envRec.ANTHROPIC_DEFAULT_SONNET_MODEL);
			collector.add(envRec.ANTHROPIC_DEFAULT_HAIKU_MODEL);
			collector.add(envRec.ANTHROPIC_DEFAULT_FABLE_MODEL);
			collector.add(envRec.ANTHROPIC_CUSTOM_MODEL_OPTION);
		}

		if (topModel) {
			collector.promoteFirst(topModel);
		} else if (envRec?.ANTHROPIC_MODEL) {
			collector.promoteFirst(envRec.ANTHROPIC_MODEL);
		}
	}

	if (!replaceBuiltInOptions || collector.size === 0) {
		for (const builtin of CLAUDE_OFFICIAL_BUILTIN_MODELS) {
			collector.add(builtin);
		}
	}

	const models = collector.toArray();
	return {
		models,
		replaceBuiltInOptions,
		effortsByModel: buildEngineEffortsByModel('claude', models, ENGINE_METADATA.claude.efforts, explicitByLower),
	};
}

export function parseCodexTomlConfig(tomlText: string | undefined): {
	readonly defaultModel?: string;
	readonly profileModels: readonly string[];
	readonly defaultEffort?: string;
} {
	if (!tomlText) {
		return { profileModels: [] };
	}
	let currentSection = '';
	let defaultModel: string | undefined;
	let defaultEffort: string | undefined;
	const profileModels: string[] = [];

	for (const rawLine of tomlText.split(/\r?\n/)) {
		const stripped = rawLine.replace(/#.*$/, '').trim();
		if (!stripped) {
			continue;
		}
		const secMatch = /^\[([^\]]+)\]$/.exec(stripped);
		if (secMatch) {
			currentSection = secMatch[1].trim();
			continue;
		}
		const kvMatch = /^([A-Za-z0-9_.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')$/.exec(stripped);
		if (!kvMatch) {
			continue;
		}
		const key = kvMatch[1];
		const val = (kvMatch[2] ?? kvMatch[3] ?? '').trim();
		if (!val) {
			continue;
		}
		if (!currentSection) {
			if (key === 'model' && !defaultModel) {
				defaultModel = val;
			} else if (key === 'model_reasoning_effort' && !defaultEffort) {
				defaultEffort = val.toLowerCase();
			}
		} else if (/^profiles\./i.test(currentSection) && key === 'model') {
			profileModels.push(val);
		}
	}
	return { defaultModel, profileModels, defaultEffort };
}

export function parseCodexModelsFromSources(input: {
	readonly configToml?: string;
	readonly modelsCacheJson?: string;
	readonly appServerListData?: readonly unknown[];
}): {
	readonly models: readonly string[];
	readonly efforts: readonly string[];
	readonly effortsByModel: Readonly<Record<string, readonly string[]>>;
	readonly defaultEffort: string;
} {
	const collector = new OrderedModelCollector();
	const parsedToml = parseCodexTomlConfig(input.configToml);
	const discoveredEfforts = new Set<string>(ENGINE_METADATA.codex.efforts);
	const rpcEffortsByLower = new Map<string, readonly string[]>();
	const cacheEffortsByLower = new Map<string, readonly string[]>();

	if (Array.isArray(input.appServerListData)) {
		for (const item of input.appServerListData) {
			const rec = asRecord(item);
			if (!rec) {
				continue;
			}
			const vis = nonEmptyString(rec.visibility)?.toLowerCase();
			if (rec.hidden === true || vis === 'hide' || vis === 'hidden') {
				continue;
			}
			const modelId = nonEmptyString(rec.id ?? rec.model ?? rec.slug);
			collector.add(modelId);
			if (Array.isArray(rec.supportedReasoningEfforts)) {
				const perModel: string[] = [];
				for (const effEntry of rec.supportedReasoningEfforts) {
					if (typeof effEntry === 'string' && effEntry.trim()) {
						const norm = effEntry.trim().toLowerCase();
						discoveredEfforts.add(norm);
						perModel.push(norm);
					} else {
						const effRec = asRecord(effEntry);
						const effVal = nonEmptyString(effRec?.reasoningEffort ?? effRec?.effort);
						if (effVal) {
							const norm = effVal.toLowerCase();
							discoveredEfforts.add(norm);
							perModel.push(norm);
						}
					}
				}
				if (modelId) {
					rpcEffortsByLower.set(modelId.toLowerCase(), canonicalizeAdeEffortList(perModel));
				}
			}
		}
	}

	const cacheParsed = asRecord(parseJsonLoose(input.modelsCacheJson));
	const cacheList = Array.isArray(cacheParsed?.models)
		? cacheParsed.models
		: Array.isArray(cacheParsed?.data) ? cacheParsed.data : [];
	for (const entry of cacheList) {
		const rec = asRecord(entry);
		if (!rec) {
			continue;
		}
		const vis = nonEmptyString(rec.visibility)?.toLowerCase();
		if (rec.hidden === true || vis === 'hide' || vis === 'hidden') {
			continue;
		}
		const modelId = nonEmptyString(rec.slug ?? rec.model ?? rec.id);
		collector.add(modelId);
		if (Array.isArray(rec.supported_reasoning_levels)) {
			const perModel: string[] = [];
			for (const effEntry of rec.supported_reasoning_levels) {
				if (typeof effEntry === 'string' && effEntry.trim()) {
					const norm = effEntry.trim().toLowerCase();
					discoveredEfforts.add(norm);
					perModel.push(norm);
				} else {
					const effRec = asRecord(effEntry);
					const effVal = nonEmptyString(effRec?.effort ?? effRec?.reasoningEffort);
					if (effVal) {
						const norm = effVal.toLowerCase();
						discoveredEfforts.add(norm);
						perModel.push(norm);
					}
				}
			}
			if (modelId) {
				cacheEffortsByLower.set(modelId.toLowerCase(), canonicalizeAdeEffortList(perModel));
			}
		}
	}

	for (const pm of parsedToml.profileModels) {
		collector.add(pm);
	}
	if (parsedToml.defaultModel) {
		collector.promoteFirst(parsedToml.defaultModel);
	}

	if (collector.size === 0) {
		for (const fb of ENGINE_METADATA.codex.defaultModels) {
			collector.add(fb);
		}
	}

	const orderedEfforts: string[] = [...ENGINE_METADATA.codex.efforts];
	for (const eff of discoveredEfforts) {
		if (!orderedEfforts.includes(eff)) {
			orderedEfforts.push(eff);
		}
	}
	const defaultEffort = parsedToml.defaultEffort && orderedEfforts.includes(parsedToml.defaultEffort)
		? parsedToml.defaultEffort
		: ENGINE_METADATA.codex.defaultEffort;

	const explicitByLower = new Map<string, readonly string[]>(cacheEffortsByLower);
	for (const [k, v] of rpcEffortsByLower) {
		explicitByLower.set(k, v);
	}

	const models = collector.toArray();
	return {
		models,
		efforts: orderedEfforts,
		effortsByModel: buildEngineEffortsByModel('codex', models, orderedEfforts, explicitByLower),
		defaultEffort,
	};
}

function collectProviderConfigModels(
	parsed: Record<string, unknown>,
	collector: OrderedModelCollector,
	explicitEffortsByLower?: Map<string, readonly string[]>,
): void {
	const providerMap = asRecord(parsed.provider);
	if (!providerMap) {
		return;
	}
	const recordModelEfforts = (fullId: string, mRec: Record<string, unknown> | undefined) => {
		if (!explicitEffortsByLower || !mRec) {
			return;
		}
		const low = fullId.toLowerCase();
		if (explicitEffortsByLower.has(low)) {
			return;
		}
		if (mRec.reasoning === false) {
			explicitEffortsByLower.set(low, []);
			return;
		}
		const variants = asRecord(mRec.variants);
		if (variants) {
			const keys: string[] = [];
			for (const [vk, vv] of Object.entries(variants)) {
				const normKey = vk.trim().toLowerCase();
				if (!normKey || vv === null || vv === false) {
					continue;
				}
				keys.push(normKey);
			}
			if (keys.length > 0) {
				explicitEffortsByLower.set(low, canonicalizeAdeEffortList(keys));
			}
		}
	};

	for (const [providerId, provVal] of Object.entries(providerMap)) {
		const provRec = asRecord(provVal);
		if (!provRec) {
			continue;
		}
		const whitelist = Array.isArray(provRec.whitelist) ? provRec.whitelist : [];
		for (const w of whitelist) {
			const wid = nonEmptyString(w);
			if (wid) {
				collector.add(wid.includes('/') ? wid : `${providerId}/${wid}`);
			}
		}
		const rawModels = provRec.models;
		if (Array.isArray(rawModels)) {
			for (const entry of rawModels) {
				if (typeof entry === 'string') {
					const mid = nonEmptyString(entry);
					if (mid) {
						collector.add(mid.includes('/') ? mid : `${providerId}/${mid}`);
					}
				} else {
					const mRec = asRecord(entry);
					const mid = nonEmptyString(mRec?.id ?? mRec?.model ?? mRec?.name);
					if (mid) {
						const fullId = mid.includes('/') ? mid : `${providerId}/${mid}`;
						collector.add(fullId);
						recordModelEfforts(fullId, mRec);
					}
				}
			}
		} else {
			const modelsObj = asRecord(rawModels);
			if (modelsObj) {
				for (const [modelKey, modelVal] of Object.entries(modelsObj)) {
					const mRec = asRecord(modelVal);
					const mid = nonEmptyString(mRec?.id) ?? modelKey;
					if (mid) {
						const fullId = mid.includes('/') ? mid : `${providerId}/${mid}`;
						collector.add(fullId);
						recordModelEfforts(fullId, mRec);
					}
				}
			}
		}
	}
}

function collectProviderSlashModelLines(cliOutput: string | undefined, collector: OrderedModelCollector): void {
	if (!cliOutput) {
		return;
	}
	const clean = stripAnsiCodes(cliOutput);
	for (const rawLine of clean.split(/\r?\n/)) {
		const line = rawLine.trim();
		if (!line || line.startsWith('#')) {
			continue;
		}
		const token = line.split(/\s+/)[0] ?? '';
		if (/^[A-Za-z0-9._-]+\/[A-Za-z0-9._:/[\]-]+$/.test(token)) {
			collector.add(token);
		}
	}
}

export function parseKiloCatalogFromSources(
	configTexts: readonly (string | undefined)[],
	cliOutput?: string,
): { readonly models: readonly string[]; readonly effortsByModel: Readonly<Record<string, readonly string[]>> } {
	const collector = new OrderedModelCollector();
	const explicitByLower = new Map<string, readonly string[]>();
	let firstDefault: string | undefined;
	collectProviderSlashModelLines(cliOutput, collector);
	for (const txt of configTexts) {
		const parsed = asRecord(parseJsonLoose(txt));
		if (!parsed) {
			continue;
		}
		const defModel = nonEmptyString(parsed.model);
		if (defModel && !firstDefault) {
			firstDefault = defModel;
		}
		collectProviderConfigModels(parsed, collector, explicitByLower);
		if (defModel) {
			collector.add(defModel);
		}
	}
	if (firstDefault) {
		collector.promoteFirst(firstDefault);
	}
	if (collector.size === 0) {
		for (const fb of ENGINE_METADATA.kilo.defaultModels) {
			collector.add(fb);
		}
	}
	const models = collector.toArray();
	return {
		models,
		effortsByModel: buildEngineEffortsByModel('kilo', models, ENGINE_METADATA.kilo.efforts, explicitByLower),
	};
}

export function parseKiloModelsFromSources(configTexts: readonly (string | undefined)[], cliOutput?: string): readonly string[] {
	return parseKiloCatalogFromSources(configTexts, cliOutput).models;
}

export function parseOpenCodeCatalogFromSources(
	configTexts: readonly (string | undefined)[],
	cliOutput?: string,
): { readonly models: readonly string[]; readonly effortsByModel: Readonly<Record<string, readonly string[]>> } {
	const collector = new OrderedModelCollector();
	const explicitByLower = new Map<string, readonly string[]>();
	let firstDefault: string | undefined;
	collectProviderSlashModelLines(cliOutput, collector);
	for (const txt of configTexts) {
		const parsed = asRecord(parseJsonLoose(txt));
		if (!parsed) {
			continue;
		}
		const defModel = nonEmptyString(parsed.model);
		if (defModel && !firstDefault) {
			firstDefault = defModel;
		}
		const smallModel = nonEmptyString(parsed.small_model);
		collectProviderConfigModels(parsed, collector, explicitByLower);
		if (defModel) {
			collector.add(defModel);
		}
		if (smallModel) {
			collector.add(smallModel);
		}
	}
	if (firstDefault) {
		collector.promoteFirst(firstDefault);
	}
	if (collector.size === 0) {
		for (const fb of ENGINE_METADATA.opencode.defaultModels) {
			collector.add(fb);
		}
	}
	const models = collector.toArray();
	return {
		models,
		effortsByModel: buildEngineEffortsByModel('opencode', models, ENGINE_METADATA.opencode.efforts, explicitByLower),
	};
}

export function parseOpenCodeModelsFromSources(configTexts: readonly (string | undefined)[], cliOutput?: string): readonly string[] {
	return parseOpenCodeCatalogFromSources(configTexts, cliOutput).models;
}

const PI_REASONING_BASE_EFFORTS: readonly string[] = ['off', 'minimal', 'low', 'medium', 'high'];

function collectPiProviderJsonModels(
	jsonText: string | undefined,
	collector: OrderedModelCollector,
	explicitEffortsByLower?: Map<string, readonly string[]>,
): void {
	const parsed = asRecord(parseJsonLoose(jsonText));
	if (!parsed) {
		return;
	}
	const providersContainer = asRecord(parsed.providers) ?? parsed;
	for (const [providerId, provEntry] of Object.entries(providersContainer)) {
		if (providerId === 'version' || providerId === '$schema') {
			continue;
		}
		const provRec = asRecord(provEntry);
		const modelsArr = Array.isArray(provRec?.models) ? provRec.models : undefined;
		if (!modelsArr) {
			continue;
		}
		for (const m of modelsArr) {
			if (typeof m === 'string') {
				const mid = nonEmptyString(m);
				if (mid) {
					collector.add(mid.includes('/') ? mid : `${providerId}/${mid}`);
				}
			} else {
				const mRec = asRecord(m);
				const mid = nonEmptyString(mRec?.id ?? mRec?.model);
				if (mid) {
					const fullId = mid.includes('/') ? mid : `${providerId}/${mid}`;
					collector.add(fullId);
					if (explicitEffortsByLower && mRec) {
						const low = fullId.toLowerCase();
						if (!explicitEffortsByLower.has(low)) {
							if (mRec.reasoning === false) {
								explicitEffortsByLower.set(low, []);
							} else if (mRec.reasoning === true || asRecord(mRec.thinkingLevelMap)) {
								const levels = new Set<string>(PI_REASONING_BASE_EFFORTS);
								const mapRec = asRecord(mRec.thinkingLevelMap);
								if (mapRec) {
									for (const [k, v] of Object.entries(mapRec)) {
										const normKey = k.trim().toLowerCase();
										if (!normKey) {
											continue;
										}
										if (v === null || v === false || (typeof v === 'string' && v.trim() === '')) {
											levels.delete(normKey);
										} else if (typeof v === 'string' && v.trim().length > 0) {
											levels.add(normKey);
										}
									}
								}
								explicitEffortsByLower.set(low, canonicalizeAdeEffortList(levels));
							}
						}
					}
				}
			}
		}
	}
}

export function parsePiCatalogFromSources(input: {
	readonly settingsJson?: string;
	readonly modelsJson?: string;
	readonly modelsStoreJson?: string;
	readonly listModelsCliOutput?: string;
}): { readonly models: readonly string[]; readonly effortsByModel: Readonly<Record<string, readonly string[]>> } {
	const collector = new OrderedModelCollector();
	const explicitByLower = new Map<string, readonly string[]>();
	let defaultFullId: string | undefined;

	const settingsRec = asRecord(parseJsonLoose(input.settingsJson));
	if (settingsRec) {
		const defProv = nonEmptyString(settingsRec.defaultProvider);
		const defMod = nonEmptyString(settingsRec.defaultModel);
		if (defMod) {
			defaultFullId = defProv && !defMod.includes('/') ? `${defProv}/${defMod}` : defMod;
		}
	}

	if (input.listModelsCliOutput) {
		const clean = stripAnsiCodes(input.listModelsCliOutput);
		let thinkingColIdx = -1;
		for (const rawLine of clean.split(/\r?\n/)) {
			const line = rawLine.trim();
			if (!line || /^[-=]{3,}/.test(line)) {
				continue;
			}
			if (/^provider\s+model\b/i.test(line)) {
				const headerCols = line.toLowerCase().split(/\s+/);
				thinkingColIdx = headerCols.indexOf('thinking');
				continue;
			}
			if (
				/^(?:no\s+models\b|error\b|warning\b|usage\b|fetching\b|loading\b|see:)/i.test(line)
				|| line.startsWith('/')
			) {
				continue;
			}
			if (/^[A-Za-z0-9._-]+\/[A-Za-z0-9._:/[\]-]+$/.test(line)) {
				collector.add(line);
				continue;
			}
			const cols = line.split(/\s+/);
			if (
				cols.length >= 2
				&& /^[A-Za-z0-9._-]+$/.test(cols[0])
				&& /^[A-Za-z0-9._:/[\]-]+$/.test(cols[1])
				&& !(cols.length >= 3 && /\.$/.test(cols[2]))
			) {
				const fullId = `${cols[0]}/${cols[1]}`;
				collector.add(fullId);
				if (thinkingColIdx >= 2 && cols[thinkingColIdx]?.toLowerCase() === 'no') {
					explicitByLower.set(fullId.toLowerCase(), []);
				}
			}
		}
	}

	collectPiProviderJsonModels(input.modelsJson, collector, explicitByLower);
	collectPiProviderJsonModels(input.modelsStoreJson, collector, explicitByLower);

	if (defaultFullId) {
		collector.promoteFirst(defaultFullId);
	}
	if (collector.size === 0) {
		for (const fb of ENGINE_METADATA.pi.defaultModels) {
			collector.add(fb);
		}
	}
	const models = collector.toArray();
	return {
		models,
		effortsByModel: buildEngineEffortsByModel('pi', models, ENGINE_METADATA.pi.efforts, explicitByLower),
	};
}

export function parsePiModelsFromSources(input: {
	readonly settingsJson?: string;
	readonly modelsJson?: string;
	readonly modelsStoreJson?: string;
	readonly listModelsCliOutput?: string;
}): readonly string[] {
	return parsePiCatalogFromSources(input).models;
}

export function foldAntigravityTierSuffix(rawModelId: string): string {
	return rawModelId.trim().replace(/-(?:low|medium|high|xhigh)$/i, '');
}

export function parseAntigravityCatalogFromSources(
	cliOutput?: string,
	settingsTexts: readonly (string | undefined)[] = [],
): { readonly models: readonly string[]; readonly effortsByModel: Readonly<Record<string, readonly string[]>> } {
	const collector = new OrderedModelCollector();
	const observedSuffixesByLower = new Map<string, Set<string>>();
	let configuredDefault: string | undefined;

	for (const txt of settingsTexts) {
		const rec = asRecord(parseJsonLoose(txt));
		if (!rec) {
			continue;
		}
		const def = nonEmptyString(rec.model ?? rec.defaultModel);
		if (def && !configuredDefault) {
			configuredDefault = foldAntigravityTierSuffix(def);
		}
	}

	if (cliOutput) {
		const clean = stripAnsiCodes(cliOutput);
		for (const rawLine of clean.split(/\r?\n/)) {
			const line = rawLine.trim();
			if (!line || /^fetching\b/i.test(line) || /^loading\b/i.test(line)) {
				continue;
			}
			let rawId: string | undefined;
			const tabIdx = line.indexOf('\t');
			if (tabIdx > 0) {
				rawId = line.slice(0, tabIdx).trim();
			} else {
				const m = /^([A-Za-z0-9._:/-]+)(?:\s{2,}.*)?$/.exec(line);
				rawId = m?.[1]?.trim();
			}
			if (rawId && /^[A-Za-z0-9._-]+$/.test(rawId)) {
				const tierMatch = /^(.+)-(low|medium|high|xhigh)$/i.exec(rawId);
				const baseId = tierMatch ? tierMatch[1] : rawId;
				const suffix = tierMatch ? tierMatch[2].toLowerCase() : undefined;
				collector.add(baseId);
				const baseLower = baseId.toLowerCase();
				let set = observedSuffixesByLower.get(baseLower);
				if (!set) {
					set = new Set<string>();
					observedSuffixesByLower.set(baseLower, set);
				}
				if (suffix) {
					set.add(suffix);
				}
			}
		}
	}

	if (configuredDefault) {
		collector.promoteFirst(configuredDefault);
	}
	if (collector.size === 0) {
		for (const fb of ENGINE_METADATA.antigravity.defaultModels) {
			collector.add(fb);
		}
	}

	const explicitByLower = new Map<string, readonly string[]>();
	for (const [baseLower, suffixSet] of observedSuffixesByLower) {
		explicitByLower.set(baseLower, canonicalizeAdeEffortList(suffixSet));
	}

	const models = collector.toArray();
	return {
		models,
		effortsByModel: buildEngineEffortsByModel(
			'antigravity',
			models,
			ENGINE_METADATA.antigravity.efforts,
			explicitByLower,
			observedSuffixesByLower.size === 0 ? ADE_ANTIGRAVITY_STATIC_EFFORTS_BY_MODEL : undefined,
		),
	};
}

export function parseAntigravityModelsFromSources(cliOutput?: string, settingsTexts: readonly (string | undefined)[] = []): readonly string[] {
	return parseAntigravityCatalogFromSources(cliOutput, settingsTexts).models;
}

function unwrapPossibleProviderTuple(raw: string): string {
	const trimmed = raw.trim();
	if (trimmed.startsWith('[')) {
		try {
			const parsed = JSON.parse(trimmed) as unknown;
			if (Array.isArray(parsed) && typeof parsed[1] === 'string' && parsed[1].trim()) {
				return parsed[1].trim();
			}
		} catch {
			// Keep raw value
		}
	}
	return trimmed;
}

function extractAcpSessionNewModels(sessionNewResult: unknown, collector: OrderedModelCollector): string | undefined {
	const resRec = asRecord(sessionNewResult);
	if (!resRec) {
		return undefined;
	}
	let currentDefault: string | undefined;
	const modelsBlock = asRecord(resRec.models);
	if (modelsBlock) {
		const curId = nonEmptyString(modelsBlock.currentModelId);
		if (curId) {
			currentDefault = unwrapPossibleProviderTuple(curId);
		}
		const avail = Array.isArray(modelsBlock.availableModels) ? modelsBlock.availableModels : [];
		for (const m of avail) {
			const mRec = asRecord(m);
			const id = nonEmptyString(mRec?.modelId ?? mRec?.id);
			if (id) {
				collector.add(unwrapPossibleProviderTuple(id));
			}
		}
	}
	const configOpts = Array.isArray(resRec.configOptions) ? resRec.configOptions : [];
	for (const opt of configOpts) {
		const optRec = asRecord(opt);
		if (nonEmptyString(optRec?.id) !== 'model') {
			continue;
		}
		const curVal = nonEmptyString(optRec?.currentValue);
		if (curVal && !currentDefault) {
			currentDefault = unwrapPossibleProviderTuple(curVal);
		}
		const rawOptions = Array.isArray(optRec?.options) ? optRec.options : [];
		for (const entry of rawOptions) {
			const entryRec = asRecord(entry);
			const nested = Array.isArray(entryRec?.options) ? entryRec.options : [entry];
			for (const leaf of nested) {
				const leafRec = asRecord(leaf);
				const val = nonEmptyString(leafRec?.value ?? leafRec?.id);
				if (val) {
					collector.add(unwrapPossibleProviderTuple(val));
				}
			}
		}
	}
	return currentDefault;
}

function extractAcpSessionNewEfforts(sessionNewResult: unknown): readonly string[] | undefined {
	const resRec = asRecord(sessionNewResult);
	if (!resRec) {
		return undefined;
	}
	const configOpts = Array.isArray(resRec.configOptions) ? resRec.configOptions : [];
	for (const opt of configOpts) {
		const optRec = asRecord(opt);
		const id = nonEmptyString(optRec?.id)?.toLowerCase();
		const category = nonEmptyString(optRec?.category)?.toLowerCase();
		if (id !== 'reasoning_effort' && id !== 'thought_level' && category !== 'thought_level') {
			continue;
		}
		const rawOptions = Array.isArray(optRec?.options) ? optRec.options : [];
		const values: string[] = [];
		for (const entry of rawOptions) {
			const entryRec = asRecord(entry);
			const nested = Array.isArray(entryRec?.options) ? entryRec.options : [entry];
			for (const leaf of nested) {
				const leafRec = asRecord(leaf);
				const val = nonEmptyString(leafRec?.value ?? leafRec?.id ?? (typeof leaf === 'string' ? leaf : undefined));
				if (val) {
					values.push(val.toLowerCase());
				}
			}
		}
		if (values.length > 0) {
			return canonicalizeAdeEffortList(values);
		}
	}
	return undefined;
}

export function parseDshCatalogFromSources(input: {
	readonly yamlTexts?: readonly (string | undefined)[];
	readonly jsonTexts?: readonly (string | undefined)[];
	readonly acpSessionNewResult?: unknown;
}): {
	readonly models: readonly string[];
	readonly efforts: readonly string[];
	readonly effortsByModel: Readonly<Record<string, readonly string[]>>;
} {
	const collector = new OrderedModelCollector();
	let defaultModel: string | undefined;

	for (const yml of input.yamlTexts ?? []) {
		if (!yml) {
			continue;
		}
		for (const m of yml.matchAll(/^\s*model\s*:\s*["']?([^"'\r\n#]+)["']?\s*(?:#.*)?$/gm)) {
			const id = m[1]?.trim();
			if (id) {
				if (!defaultModel) {
					defaultModel = id;
				}
				collector.add(id);
			}
		}
	}
	for (const jt of input.jsonTexts ?? []) {
		const rec = asRecord(parseJsonLoose(jt));
		const id = nonEmptyString(rec?.model ?? rec?.defaultModel ?? rec?.modelId);
		if (id) {
			if (!defaultModel) {
				defaultModel = id;
			}
			collector.add(id);
		}
	}

	const acpDefault = extractAcpSessionNewModels(input.acpSessionNewResult, collector);
	if (!defaultModel && acpDefault) {
		defaultModel = acpDefault;
	}

	collector.add('deepseek-chat');
	collector.add('deepseek-reasoner');

	if (defaultModel) {
		collector.promoteFirst(defaultModel);
	}
	const models = collector.toArray();
	const acpEfforts = extractAcpSessionNewEfforts(input.acpSessionNewResult);
	const efforts = acpEfforts && acpEfforts.length > 0 ? acpEfforts : [...ENGINE_METADATA.dsh.efforts];
	return {
		models,
		efforts,
		effortsByModel: buildEngineEffortsByModel('dsh', models, efforts),
	};
}

export function parseDshModelsFromSources(input: {
	readonly yamlTexts?: readonly (string | undefined)[];
	readonly jsonTexts?: readonly (string | undefined)[];
	readonly acpSessionNewResult?: unknown;
}): readonly string[] {
	return parseDshCatalogFromSources(input).models;
}

export function parseClineCatalogFromSources(input: {
	readonly modelsJson?: string;
	readonly providersJson?: string;
	readonly globalStateJsons?: readonly (string | undefined)[];
	readonly acpSessionNewResult?: unknown;
}): {
	readonly models: readonly string[];
	readonly efforts: readonly string[];
	readonly effortsByModel: Readonly<Record<string, readonly string[]>>;
} {
	const collector = new OrderedModelCollector();
	const explicitByLower = new Map<string, readonly string[]>();
	let defaultModel: string | undefined;

	for (const gsText of input.globalStateJsons ?? []) {
		const gs = asRecord(parseJsonLoose(gsText));
		if (!gs) {
			continue;
		}
		const actApi = nonEmptyString(gs.actModeApiModelId);
		const planApi = nonEmptyString(gs.planModeApiModelId);
		const actOai = nonEmptyString(gs.actModeOpenAiModelId);
		const planOai = nonEmptyString(gs.planModeOpenAiModelId);
		const genModel = nonEmptyString(gs.model);
		defaultModel ??= actApi ?? planApi ?? actOai ?? planOai ?? genModel;
		for (const candidate of [actApi, planApi, actOai, planOai, genModel]) {
			if (candidate) {
				collector.add(candidate);
			}
		}
	}

	const provDoc = asRecord(parseJsonLoose(input.providersJson));
	if (provDoc) {
		const lastUsed = nonEmptyString(provDoc.lastUsedProvider);
		const providers = asRecord(provDoc.providers);
		if (providers) {
			const entries = lastUsed && providers[lastUsed]
				? [[lastUsed, providers[lastUsed]] as const, ...Object.entries(providers).filter(([k]) => k !== lastUsed)]
				: Object.entries(providers);
			for (const [pid, pEntry] of entries) {
				const settings = asRecord(asRecord(pEntry)?.settings);
				const m = nonEmptyString(settings?.model);
				if (m) {
					if (pid === lastUsed && !defaultModel) {
						defaultModel = m;
					}
					collector.add(m);
				}
			}
		}
	}

	const modelsDoc = asRecord(parseJsonLoose(input.modelsJson));
	const mProviders = asRecord(modelsDoc?.providers);
	if (mProviders) {
		for (const pEntry of Object.values(mProviders)) {
			const pRec = asRecord(pEntry);
			const metaRec = asRecord(pRec?.provider);
			const pDefault = nonEmptyString(metaRec?.defaultModelId);
			defaultModel ??= pDefault;
			if (pDefault) {
				collector.add(pDefault);
			}
			const modelsMap = asRecord(pRec?.models);
			if (modelsMap) {
				for (const [mKey, mVal] of Object.entries(modelsMap)) {
					const mRec = asRecord(mVal);
					const id = nonEmptyString(mRec?.id) ?? mKey;
					collector.add(id);
					if (id && mRec) {
						const low = id.toLowerCase();
						if (mRec.supportsReasoningEffort === false || mRec.reasoning === false) {
							explicitByLower.set(low, []);
						} else {
							const rawArr = Array.isArray(mRec.supportedReasoningEfforts)
								? mRec.supportedReasoningEfforts
								: Array.isArray(mRec.reasoningEfforts)
									? mRec.reasoningEfforts
									: undefined;
							if (rawArr) {
								const clean = rawArr.filter((e): e is string => typeof e === 'string' && e.trim().length > 0);
								explicitByLower.set(low, canonicalizeAdeEffortList(clean));
							}
						}
					}
				}
			}
		}
	}

	const acpDefault = extractAcpSessionNewModels(input.acpSessionNewResult, collector);
	defaultModel ??= acpDefault;

	if (defaultModel) {
		collector.promoteFirst(defaultModel);
	}
	if (collector.size === 0) {
		for (const fb of ENGINE_METADATA.cline.defaultModels) {
			collector.add(fb);
		}
	}
	const models = collector.toArray();
	const acpEfforts = extractAcpSessionNewEfforts(input.acpSessionNewResult);
	const efforts = acpEfforts && acpEfforts.length > 0 ? acpEfforts : [...ENGINE_METADATA.cline.efforts];
	return {
		models,
		efforts,
		effortsByModel: buildEngineEffortsByModel('cline', models, efforts, explicitByLower),
	};
}

export function parseClineModelsFromSources(input: {
	readonly modelsJson?: string;
	readonly providersJson?: string;
	readonly globalStateJsons?: readonly (string | undefined)[];
	readonly acpSessionNewResult?: unknown;
}): readonly string[] {
	return parseClineCatalogFromSources(input).models;
}

export class AdeEngineProbeService {
	private readonly cloudHosts?: IAdeCloudHostBackendService;
	private readonly configurationService?: Pick<IConfigurationService, 'getValue'>;
	private readonly cacheTtlMs: number;
	private readonly modelCacheTtlMs: number;
	private readonly cliProbeTimeoutMs: number;
	private readonly homeDir: string;
	private readonly swrCachePath: string | undefined;
	private readonly customLocalProber?: () => Promise<readonly AdeEngineId[]>;
	private readonly cache = new Map<string, ICachedEngineList>();
	private readonly engineInflight = new Map<string, Promise<readonly AdeEngineId[]>>();
	private readonly modelCache = new Map<string, ICachedModelProbe>();
	private readonly modelInflight = new Map<string, Promise<IAdeProbedEngineMetadata>>();
	private readonly swrEngines = new Map<string, ISwrEngineEntry>();
	private readonly swrModels = new Map<string, ISwrModelEntry>();
	private swrLoaded = false;
	private swrPersistChain: Promise<void> = Promise.resolve();
	private cachedProxyLookup?: { readonly proxyUrl: string | undefined; readonly expiresAt: number };

	constructor(options?: IAdeEngineProbeServiceOptions) {
		this.cloudHosts = options?.cloudHostService;
		this.configurationService = options?.configurationService;
		this.cacheTtlMs = Math.max(1_000, options?.cacheTtlMs ?? 60_000);
		this.modelCacheTtlMs = Math.max(1_000, options?.modelCacheTtlMs ?? 30_000);
		this.cliProbeTimeoutMs = Math.max(500, options?.cliProbeTimeoutMs ?? 4_500);
		this.homeDir = options?.homedir ?? os.homedir();
		this.swrCachePath = options?.disableSwrCache
			? undefined
			: (options?.swrCachePath ?? path.join(this.homeDir, '.aexus-code', 'cache', 'engine-probe-swr.json'));
		this.customLocalProber = options?.customLocalProber;
	}

	private swrLoadPromise: Promise<void> | undefined;
	private readonly invalidatedBeforeSwrLoad = new Set<string>();
	private invalidatedAllBeforeSwrLoad = false;

	private ensureSwrLoaded(): Promise<void> {
		if (this.swrLoaded) {
			return Promise.resolve();
		}
		if (!this.swrLoadPromise) {
			this.swrLoadPromise = this.loadSwrFromDisk().finally(() => {
				this.swrLoaded = true;
			});
		}
		return this.swrLoadPromise;
	}

	private async loadSwrFromDisk(): Promise<void> {
		if (!this.swrCachePath || this.invalidatedAllBeforeSwrLoad) {
			return;
		}
		try {
			const raw = await fs.promises.readFile(this.swrCachePath, 'utf8');
			if (this.invalidatedAllBeforeSwrLoad) {
				return;
			}
			const parsed = asRecord(JSON.parse(raw));
			if (!parsed || (parsed.version !== 1 && parsed.version !== SWR_CACHE_CURRENT_VERSION)) {
				return;
			}
			const enginesRec = asRecord(parsed.engines);
			if (enginesRec) {
				for (const [k, v] of Object.entries(enginesRec)) {
					const rec = asRecord(v);
					if (!rec || !Array.isArray(rec.engines)) {
						continue;
					}
					const validEngines = rec.engines.filter(
						(e): e is AdeEngineId => typeof e === 'string' && (ADE_REGISTERED_ENGINES as readonly string[]).includes(e),
					);
					if (validEngines.length > 0 && !this.invalidatedBeforeSwrLoad.has(k.toLowerCase())) {
						this.swrEngines.set(k, {
							engines: validEngines,
							claudeNeedsSubdirCopy: rec.claudeNeedsSubdirCopy === true,
							updatedAt: typeof rec.updatedAt === 'number' ? rec.updatedAt : 0,
						});
					}
				}
			}
			const modelsRec = asRecord(parsed.models);
			if (modelsRec) {
				for (const [k, v] of Object.entries(modelsRec)) {
					const rec = asRecord(v);
					const resRec = asRecord(rec?.result);
					if (!rec || !resRec) {
						continue;
					}
					const engineStr = nonEmptyString(resRec.engine);
					if (!engineStr || !(ADE_REGISTERED_ENGINES as readonly string[]).includes(engineStr)) {
						continue;
					}
					const models = Array.isArray(resRec.models) ? resRec.models.filter((m): m is string => typeof m === 'string' && m.trim().length > 0) : [];
					const efforts = Array.isArray(resRec.efforts) ? resRec.efforts.filter((e): e is string => typeof e === 'string' && e.trim().length > 0) : [];
					const effortsByModel = sanitizeEffortsByModelRecord(resRec.effortsByModel);
					const defaultEffort = nonEmptyString(resRec.defaultEffort);
					// Invalidate legacy v1 SWR entries that lack per-model `effortsByModel` so they immediately revalidate.
					const modelHost = k.split('::')[0].toLowerCase();
					if (models.length > 0 && efforts.length > 0 && defaultEffort && effortsByModel && Object.keys(effortsByModel).length > 0 && !this.invalidatedBeforeSwrLoad.has(modelHost)) {
						this.swrModels.set(k, {
							result: {
								engine: engineStr as AdeEngineId,
								models,
								efforts,
								effortsByModel,
								defaultEffort,
							},
							updatedAt: typeof rec.updatedAt === 'number' ? rec.updatedAt : 0,
						});
					}
				}
			}
		} catch {
			// Ignore missing or corrupt SWR cache file
		} finally {
			this.invalidatedBeforeSwrLoad.clear();
		}
	}

	private scheduleSwrPersist(): void {
		if (!this.swrCachePath) {
			return;
		}
		const targetPath = this.swrCachePath;
		const payload: IEngineProbeSwrDiskFile = {
			version: SWR_CACHE_CURRENT_VERSION,
			engines: Object.fromEntries(this.swrEngines.entries()),
			models: Object.fromEntries(this.swrModels.entries()),
		};
		const serialized = JSON.stringify(payload);
		this.swrPersistChain = this.swrPersistChain.then(async () => {
			try {
				await fs.promises.mkdir(path.dirname(targetPath), { recursive: true, mode: 0o700 });
				const tmpPath = `${targetPath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`;
				await fs.promises.writeFile(tmpPath, serialized, { encoding: 'utf8', mode: 0o600 });
				await fs.promises.rename(tmpPath, targetPath);
			} catch {
				// Best-effort cache persistence
			}
		});
	}

	/** Wait for any pending disk SWR persistence (useful for deterministic tests). */
	flushSwrCache(): Promise<void> {
		return this.swrPersistChain;
	}

	private cacheGeneration = 0;

	invalidateCache(host?: string): void {
		this.cacheGeneration++;
		this.cachedProxyLookup = undefined;
		if (!host) {
			this.invalidatedAllBeforeSwrLoad = true;
			this.cache.clear();
			this.modelCache.clear();
			this.swrEngines.clear();
			this.swrModels.clear();
			return;
		}
		const normHost = host.trim().toLowerCase();
		if (!this.swrLoaded) {
			this.invalidatedBeforeSwrLoad.add(normHost);
		}
		const keysToClear = new Set<string>([normHost]);
		// Also invalidate any mapped canonical IP / alias entry if present
		for (const k of [...this.cache.keys()]) {
			if (k === normHost) {
				keysToClear.add(k);
			}
		}
		for (const key of keysToClear) {
			this.cache.delete(key);
			this.swrEngines.delete(key);
			for (const k of [...this.modelCache.keys()]) {
				if (k.startsWith(`${key}::`)) {
					this.modelCache.delete(k);
				}
			}
			for (const k of [...this.swrModels.keys()]) {
				if (k.startsWith(`${key}::`)) {
					this.swrModels.delete(k);
				}
			}
		}
	}

	getDefaultMetadata(engineRaw: string): IAdeProbedEngineMetadata {
		const engine = normalizeAdeEngineId(engineRaw);
		const meta = ENGINE_METADATA[engine];
		const models = [...meta.defaultModels];
		const efforts = [...meta.efforts];
		return {
			engine,
			models,
			efforts,
			effortsByModel: buildEngineEffortsByModel(
				engine,
				models,
				efforts,
				undefined,
				engine === 'antigravity' ? ADE_ANTIGRAVITY_STATIC_EFFORTS_BY_MODEL : undefined,
			),
			defaultEffort: meta.defaultEffort,
		};
	}

	isCompatibleEffort(engineRaw: string, effortRaw: string): boolean {
		const engine = normalizeAdeEngineId(engineRaw);
		const norm = effortRaw.trim().toLowerCase();
		if (!norm) {
			return false;
		}
		const meta = ENGINE_METADATA[engine];
		return (meta.efforts as readonly string[]).includes(norm) || isAdeEffortLevel(norm);
	}

	async resolveCloudAuthority(hostIpOrAlias: string): Promise<{ readonly ip: string; readonly alias: string; readonly os: 'linux' | 'macos' | 'windows' }> {
		if (!this.cloudHosts) {
			throw new EngineProbeArgumentError(`Unknown remote host: ${hostIpOrAlias}`);
		}
		const needle = hostIpOrAlias.trim();
		const all = await this.cloudHosts.listHosts();
		const matched = all.find(h =>
			h.hostName === needle
			|| h.alias === needle
			|| h.id === needle
			|| h.hostName.toLowerCase() === needle.toLowerCase()
			|| h.alias.toLowerCase() === needle.toLowerCase(),
		);
		if (!matched) {
			throw new EngineProbeArgumentError(`Unknown remote host: ${hostIpOrAlias}`);
		}
		return { ip: matched.hostName, alias: matched.alias, os: matched.os };
	}

	private runEngineProbe(cacheKey: string, isLocal: boolean, trimmedHost: string): Promise<readonly AdeEngineId[]> {
		const inflight = this.engineInflight.get(cacheKey);
		if (inflight) {
			return inflight;
		}
		const startGen = this.cacheGeneration;
		const task = (async (): Promise<readonly AdeEngineId[]> => {
			const res = isLocal
				? await this.probeLocalEngines()
				: await (async () => {
					const { alias, os: hostOs } = await this.resolveCloudAuthority(trimmedHost);
					return this.probeRemoteEngines(alias, hostOs);
				})();
			if (this.cacheGeneration === startGen) {
				const updatedAt = Date.now();
				this.cache.set(cacheKey, {
					engines: res.engines,
					claudeNeedsSubdirCopy: res.claudeNeedsSubdirCopy,
					expiresAt: updatedAt + this.cacheTtlMs,
				});
				if (res.engines.length > 0) {
					this.swrEngines.set(cacheKey, {
						engines: res.engines,
						claudeNeedsSubdirCopy: res.claudeNeedsSubdirCopy,
						updatedAt,
					});
					this.scheduleSwrPersist();
				}
			}
			return res.engines;
		})().finally(() => {
			if (this.engineInflight.get(cacheKey) === task) {
				this.engineInflight.delete(cacheKey);
			}
		});
		this.engineInflight.set(cacheKey, task);
		return task;
	}

	async probeEngines(hostRaw: string): Promise<readonly AdeEngineId[]> {
		const trimmed = hostRaw.trim();
		if (!trimmed) {
			throw new EngineProbeArgumentError('Missing required --host <local|ip> flag');
		}
		const isLocal = trimmed === 'local';
		let canonicalKey = 'local';
		if (!isLocal) {
			const resolved = await this.resolveCloudAuthority(trimmed).catch(() => undefined);
			canonicalKey = (resolved?.ip || trimmed).toLowerCase();
		}
		const cacheKey = canonicalKey;
		const now = Date.now();
		const hit = this.cache.get(cacheKey);
		if (hit && hit.expiresAt > now) {
			return hit.engines;
		}

		await this.ensureSwrLoaded();
		const swrHit = this.swrEngines.get(cacheKey);
		if (swrHit && swrHit.engines.length > 0) {
			this.cache.set(cacheKey, {
				engines: swrHit.engines,
				claudeNeedsSubdirCopy: swrHit.claudeNeedsSubdirCopy,
				expiresAt: now + this.cacheTtlMs,
			});
			void this.runEngineProbe(cacheKey, isLocal, trimmed).catch(() => undefined);
			return swrHit.engines;
		}

		return this.runEngineProbe(cacheKey, isLocal, trimmed);
	}

	async doesHostClaudeNeedSubdirCopy(hostRaw: string): Promise<boolean> {
		const trimmed = hostRaw.trim();
		let key = 'local';
		if (trimmed !== 'local') {
			const resolved = await this.resolveCloudAuthority(trimmed).catch(() => undefined);
			key = (resolved?.ip || trimmed).toLowerCase();
		}
		let hit = this.cache.get(key);
		if (!hit || hit.expiresAt <= Date.now()) {
			await this.probeEngines(hostRaw).catch(() => undefined);
			hit = this.cache.get(key);
		}
		return hit?.claudeNeedsSubdirCopy ?? false;
	}

	private runModelProbe(
		fullKey: string,
		isLocal: boolean,
		resolvedRemote: { readonly ip: string; readonly alias: string; readonly os: 'linux' | 'macos' | 'windows' } | undefined,
		engine: AdeEngineId,
	): Promise<IAdeProbedEngineMetadata> {
		const inflight = this.modelInflight.get(fullKey);
		if (inflight) {
			return inflight;
		}

		const startGen = this.cacheGeneration;
		const task = (async (): Promise<IAdeProbedEngineMetadata> => {
			const probed = isLocal
				? await this.probeLocalEngineModels(engine)
				: await this.probeRemoteEngineModels(resolvedRemote!.alias, resolvedRemote!.os, engine);
			if (this.cacheGeneration === startGen) {
				const updatedAt = Date.now();
				this.modelCache.set(fullKey, {
					result: probed,
					expiresAt: updatedAt + this.modelCacheTtlMs,
				});
				if (probed.models.length > 0) {
					this.swrModels.set(fullKey, {
						result: probed,
						updatedAt,
					});
					this.scheduleSwrPersist();
				}
			}
			return probed;
		})().finally(() => {
			if (this.modelInflight.get(fullKey) === task) {
				this.modelInflight.delete(fullKey);
			}
		});

		this.modelInflight.set(fullKey, task);
		return task;
	}

	async probeModels(hostRaw: string, engineRaw: string): Promise<IAdeProbedEngineMetadata> {
		const trimmedHost = hostRaw.trim();
		if (!trimmedHost) {
			throw new EngineProbeArgumentError('Missing required --host <local|ip> flag');
		}
		const engine = normalizeAdeEngineId(engineRaw);
		const isLocal = trimmedHost === 'local';
		let resolvedRemote: { readonly ip: string; readonly alias: string; readonly os: 'linux' | 'macos' | 'windows' } | undefined;
		if (!isLocal) {
			resolvedRemote = await this.resolveCloudAuthority(trimmedHost);
		}

		const hostCacheKey = isLocal ? 'local' : (resolvedRemote?.ip || trimmedHost).toLowerCase();
		const fullKey = `${hostCacheKey}::${engine}`;
		const now = Date.now();
		const cached = this.modelCache.get(fullKey);
		if (cached && cached.expiresAt > now) {
			return cached.result;
		}

		await this.ensureSwrLoaded();
		const swrHit = this.swrModels.get(fullKey);
		if (swrHit && swrHit.result.models.length > 0) {
			this.modelCache.set(fullKey, {
				result: swrHit.result,
				expiresAt: now + this.modelCacheTtlMs,
			});
			void this.runModelProbe(fullKey, isLocal, resolvedRemote, engine).catch(() => undefined);
			return swrHit.result;
		}

		return this.runModelProbe(fullKey, isLocal, resolvedRemote, engine);
	}

	async collectLocalBinSearchDirs(): Promise<string[]> {
		const rawPath = process.env.PATH || process.env.Path || '';
		const sep = isWindows ? ';' : ':';
		const home = this.homeDir;
		const nvmBins = await this.scanNvmNodeBinDirs(home);

		const priorityExtras = isWindows
			? [
				path.join(home, '.gemini', 'bin'),
				path.join(home, '.local', 'node-current', 'bin'),
				path.join(home, '.local', 'bin'),
				path.join(home, '.bun', 'bin'),
				path.join(home, '.volta', 'bin'),
				path.join(home, '.npm-global', 'bin'),
				...nvmBins,
				path.join(home, 'AppData', 'Roaming', 'npm'),
				path.join(home, '.opencode', 'bin'),
				path.join(home, '.cargo', 'bin'),
			]
			: [
				path.join(home, '.gemini', 'bin'),
				path.join(home, '.local', 'node-current', 'bin'),
				path.join(home, '.local', 'bin'),
				path.join(home, '.bun', 'bin'),
				path.join(home, '.volta', 'bin'),
				path.join(home, '.npm-global', 'bin'),
				...nvmBins,
				path.join(home, '.opencode', 'bin'),
				path.join(home, '.cargo', 'bin'),
				'/opt/homebrew/bin',
				'/usr/local/bin',
				'/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin',
			];

		return Array.from(new Set([
			...priorityExtras,
			...rawPath.split(sep).filter(Boolean),
		]));
	}

	private async scanNvmNodeBinDirs(home: string): Promise<string[]> {
		const versionsRoot = path.join(home, '.nvm', 'versions', 'node');
		try {
			const entries = await fs.promises.readdir(versionsRoot, { withFileTypes: true });
			const dirs = entries
				.filter(e => e.isDirectory())
				.map(e => e.name)
				.sort((a, b) => {
					const va = parseSemverTuple(a) ?? [0, 0, 0];
					const vb = parseSemverTuple(b) ?? [0, 0, 0];
					return compareSemver(vb, va) || b.localeCompare(a);
				});
			return dirs.map(d => path.join(versionsRoot, d, 'bin'));
		} catch {
			return [];
		}
	}

	private async resolveConfiguredHttpProxy(): Promise<string | undefined> {
		const fromConfig = nonEmptyString(this.configurationService?.getValue<string>('http.proxy'));
		if (fromConfig) {
			const support = nonEmptyString(this.configurationService?.getValue<string>('http.proxySupport'));
			if (support?.toLowerCase() !== 'off') {
				return fromConfig;
			}
		}

		const now = Date.now();
		if (this.cachedProxyLookup && this.cachedProxyLookup.expiresAt > now) {
			return this.cachedProxyLookup.proxyUrl;
		}

		const home = this.homeDir;
		const candidates: string[] = [
			path.join(home, '.aexus-code', 'settings.json'),
			path.join(home, '.aexus-code', 'User', 'settings.json'),
		];
		if (isMacintosh) {
			candidates.unshift(
				path.join(home, 'Library', 'Application Support', 'Aexus Code', 'User', 'settings.json'),
				path.join(home, 'Library', 'Application Support', 'Aexus', 'User', 'settings.json'),
			);
			candidates.push(
				path.join(home, 'Library', 'Application Support', 'Code', 'User', 'settings.json'),
			);
		} else if (isWindows) {
			const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
			candidates.unshift(
				path.join(appData, 'Aexus Code', 'User', 'settings.json'),
				path.join(appData, 'Aexus', 'User', 'settings.json'),
			);
			candidates.push(
				path.join(appData, 'Code', 'User', 'settings.json'),
			);
		} else {
			const xdgConfig = process.env.XDG_CONFIG_HOME || path.join(home, '.config');
			candidates.unshift(
				path.join(xdgConfig, 'Aexus Code', 'User', 'settings.json'),
				path.join(xdgConfig, 'Aexus', 'User', 'settings.json'),
			);
			candidates.push(
				path.join(xdgConfig, 'Code', 'User', 'settings.json'),
			);
		}

		let resolved: string | undefined;
		for (const filePath of candidates) {
			const txt = await this.readTextFileSafe(filePath);
			if (!txt) {
				continue;
			}
			const rec = asRecord(parseJsonLoose(txt));
			if (!rec) {
				continue;
			}
			const support = nonEmptyString(rec['http.proxySupport'])?.toLowerCase();
			if (support === 'off') {
				continue;
			}
			const proxy = nonEmptyString(rec['http.proxy']);
			if (proxy && /^https?:\/\/|^socks5h?:\/\//i.test(proxy)) {
				resolved = proxy;
				break;
			}
		}

		this.cachedProxyLookup = { proxyUrl: resolved, expiresAt: now + 30_000 };
		return resolved;
	}

	async buildSubprocessEnv(): Promise<NodeJS.ProcessEnv> {
		const env = stripAgentControlEnv(process.env);
		const sep = isWindows ? ';' : ':';
		const joinedPath = (await this.collectLocalBinSearchDirs()).join(sep);

		if (isWindows) {
			const pathKey = Object.keys(env).find(k => k.toLowerCase() === 'path') ?? 'Path';
			env[pathKey] = joinedPath;
		} else {
			env.PATH = joinedPath;
		}

		let proxyActive = Boolean(
			nonEmptyString(env.HTTP_PROXY)
			|| nonEmptyString(env.http_proxy)
			|| nonEmptyString(env.HTTPS_PROXY)
			|| nonEmptyString(env.https_proxy)
			|| nonEmptyString(env.ALL_PROXY)
			|| nonEmptyString(env.all_proxy),
		);
		if (!proxyActive) {
			const proxyUrl = await this.resolveConfiguredHttpProxy();
			if (proxyUrl) {
				env.HTTP_PROXY = proxyUrl;
				env.HTTPS_PROXY = proxyUrl;
				env.ALL_PROXY = proxyUrl;
				proxyActive = true;
			}
		}
		if (proxyActive) {
			const mergedNoProxy = this.mergeLoopbackNoProxy(env.NO_PROXY, env.no_proxy);
			env.NO_PROXY = mergedNoProxy;
			env.no_proxy = mergedNoProxy;
		}
		return env;
	}

	private mergeLoopbackNoProxy(...rawValues: readonly (string | undefined)[]): string {
		const out: string[] = [];
		const seenLower = new Set<string>();
		const pushToken = (raw: string) => {
			const trimmed = raw.trim();
			if (!trimmed) {
				return;
			}
			const key = trimmed.toLowerCase();
			if (!seenLower.has(key)) {
				seenLower.add(key);
				out.push(trimmed);
			}
		};
		for (const raw of rawValues) {
			if (!raw) {
				continue;
			}
			for (const part of raw.split(',')) {
				pushToken(part);
			}
		}
		for (const loopback of ['127.0.0.1', 'localhost', '::1']) {
			pushToken(loopback);
		}
		return out.join(',');
	}

	private async readTextFileSafe(filePath: string): Promise<string | undefined> {
		try {
			return await fs.promises.readFile(filePath, 'utf8');
		} catch {
			return undefined;
		}
	}

	private async findEngineBinary(engine: AdeEngineId): Promise<string | undefined> {
		const dirs = await this.collectLocalBinSearchDirs();
		for (const binName of ENGINE_METADATA[engine].binaries) {
			const found = await this.findExecutableInDirs(binName, dirs);
			if (found) {
				return found;
			}
		}
		return undefined;
	}

	private async probeLocalEngines(): Promise<{ readonly engines: readonly AdeEngineId[]; readonly claudeNeedsSubdirCopy: boolean }> {
		if (this.customLocalProber) {
			const engines = await this.customLocalProber();
			return { engines, claudeNeedsSubdirCopy: false };
		}
		const searchDirs = await this.collectLocalBinSearchDirs();
		const found: AdeEngineId[] = [];
		let claudePath: string | undefined;

		for (const engine of ADE_REGISTERED_ENGINES) {
			const meta = ENGINE_METADATA[engine];
			let matchedBin: string | undefined;
			for (const binName of meta.binaries) {
				matchedBin = await this.findExecutableInDirs(binName, searchDirs);
				if (matchedBin) {
					break;
				}
			}
			if (matchedBin) {
				found.push(engine);
				if (engine === 'claude') {
					claudePath = matchedBin;
				}
			}
		}

		let claudeNeedsSubdirCopy = Boolean(
			process.env.CLAUDE_CODE_USE_BEDROCK === '1'
			|| process.env.CLAUDE_CODE_USE_VERTEX === '1',
		);
		if (claudePath && !claudeNeedsSubdirCopy) {
			const verOut = await this.execCapture(claudePath, ['--version'], 2_500);
			const ver = parseSemverTuple(verOut);
			if (!ver || compareSemver(ver, [2, 1, 277]) < 0) {
				claudeNeedsSubdirCopy = true;
			}
		}

		return { engines: found, claudeNeedsSubdirCopy };
	}

	private async probeLocalEngineModels(engine: AdeEngineId): Promise<IAdeProbedEngineMetadata> {
		const home = this.homeDir;
		const staticMeta = ENGINE_METADATA[engine];

		switch (engine) {
			case 'claude': {
				const settingsText = await this.readTextFileSafe(path.join(home, '.claude', 'settings.json'));
				const parsed = parseClaudeModelsFromSettings(settingsText);
				return {
					engine,
					models: parsed.models,
					efforts: [...staticMeta.efforts],
					effortsByModel: parsed.effortsByModel,
					defaultEffort: staticMeta.defaultEffort,
				};
			}
			case 'codex': {
				const [configToml, modelsCacheJson, codexBin] = await Promise.all([
					this.readTextFileSafe(path.join(home, '.codex', 'config.toml')),
					this.readTextFileSafe(path.join(home, '.codex', 'models_cache.json')),
					this.findEngineBinary('codex'),
				]);
				let appServerListData: readonly unknown[] | undefined;
				if (codexBin) {
					const rpcRes = await this.probeJsonRpcStdio(
						codexBin,
						['app-server'],
						[
							{ jsonrpc: '2.0', id: 1, method: 'initialize', params: { clientInfo: { name: 'aexus-code-probe', version: '1.0.0' } } },
							{ jsonrpc: '2.0', method: 'initialized', params: {} },
							{ jsonrpc: '2.0', id: 2, method: 'model/list', params: {} },
						],
						2,
						this.cliProbeTimeoutMs,
					);
					const resRec = asRecord(asRecord(rpcRes)?.result);
					if (Array.isArray(resRec?.data)) {
						appServerListData = resRec.data;
					} else if (Array.isArray(resRec?.models)) {
						appServerListData = resRec.models;
					}
				}
				const parsed = parseCodexModelsFromSources({ configToml, modelsCacheJson, appServerListData });
				return {
					engine,
					models: parsed.models,
					efforts: parsed.efforts,
					effortsByModel: parsed.effortsByModel,
					defaultEffort: parsed.defaultEffort,
				};
			}
			case 'kilo': {
				const kiloDir = path.join(home, '.config', 'kilo');
				const [kiloJsonc, kiloJson, kiloOpencodeJson, kiloBin] = await Promise.all([
					this.readTextFileSafe(path.join(kiloDir, 'kilo.jsonc')),
					this.readTextFileSafe(path.join(kiloDir, 'kilo.json')),
					this.readTextFileSafe(path.join(kiloDir, 'opencode.json')),
					this.findEngineBinary('kilo'),
				]);
				const cliOut = kiloBin ? await this.execCapture(kiloBin, ['models'], this.cliProbeTimeoutMs) : undefined;
				const parsed = parseKiloCatalogFromSources([kiloJsonc, kiloJson, kiloOpencodeJson], cliOut);
				return {
					engine,
					models: parsed.models,
					efforts: [...staticMeta.efforts],
					effortsByModel: parsed.effortsByModel,
					defaultEffort: staticMeta.defaultEffort,
				};
			}
			case 'opencode': {
				const ocDir = path.join(home, '.config', 'opencode');
				const [ocJsonc, ocJson, ocBin] = await Promise.all([
					this.readTextFileSafe(path.join(ocDir, 'opencode.jsonc')),
					this.readTextFileSafe(path.join(ocDir, 'opencode.json')),
					this.findEngineBinary('opencode'),
				]);
				const cliOut = ocBin ? await this.execCapture(ocBin, ['models'], this.cliProbeTimeoutMs) : undefined;
				const parsed = parseOpenCodeCatalogFromSources([ocJsonc, ocJson], cliOut);
				return {
					engine,
					models: parsed.models,
					efforts: [...staticMeta.efforts],
					effortsByModel: parsed.effortsByModel,
					defaultEffort: staticMeta.defaultEffort,
				};
			}
			case 'pi': {
				const piAgentDir = path.join(home, '.pi', 'agent');
				const [settingsJson, modelsJson, modelsStoreJson, piBin] = await Promise.all([
					this.readTextFileSafe(path.join(piAgentDir, 'settings.json')),
					this.readTextFileSafe(path.join(piAgentDir, 'models.json')),
					this.readTextFileSafe(path.join(piAgentDir, 'models-store.json')),
					this.findEngineBinary('pi'),
				]);
				const cliOut = piBin ? await this.execCapture(piBin, ['--list-models'], this.cliProbeTimeoutMs) : undefined;
				const parsed = parsePiCatalogFromSources({
					settingsJson,
					modelsJson,
					modelsStoreJson,
					listModelsCliOutput: cliOut,
				});
				return {
					engine,
					models: parsed.models,
					efforts: [...staticMeta.efforts],
					effortsByModel: parsed.effortsByModel,
					defaultEffort: staticMeta.defaultEffort,
				};
			}
			case 'antigravity': {
				const gemDir = path.join(home, '.gemini');
				const [s1, s2, s3, agyBin] = await Promise.all([
					this.readTextFileSafe(path.join(gemDir, 'antigravity', 'settings.json')),
					this.readTextFileSafe(path.join(gemDir, 'antigravity-cli', 'settings.json')),
					this.readTextFileSafe(path.join(gemDir, 'settings.json')),
					this.findEngineBinary('antigravity'),
				]);
				const cliOut = agyBin ? await this.execCapture(agyBin, ['models'], this.cliProbeTimeoutMs) : undefined;
				const parsed = parseAntigravityCatalogFromSources(cliOut, [s1, s2, s3]);
				return {
					engine,
					models: parsed.models,
					efforts: [...staticMeta.efforts],
					effortsByModel: parsed.effortsByModel,
					defaultEffort: staticMeta.defaultEffort,
				};
			}
			case 'dsh': {
				const dshDir = path.join(home, '.dsh');
				const [patchYml, cordisYml, cfgJson, settingsJson, dshBin] = await Promise.all([
					this.readTextFileSafe(path.join(dshDir, 'cordis.patch.yml')),
					this.readTextFileSafe(path.join(dshDir, 'cordis.yml')),
					this.readTextFileSafe(path.join(dshDir, 'config.json')),
					this.readTextFileSafe(path.join(dshDir, 'settings.json')),
					this.findEngineBinary('dsh'),
				]);
				let acpSessionNewResult: unknown;
				if (dshBin) {
					const rpcRes = await this.probeJsonRpcStdio(
						dshBin,
						['acp'],
						[
							{ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: {} } },
							{ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: os.tmpdir(), mcpServers: [] } },
						],
						2,
						this.cliProbeTimeoutMs,
					);
					acpSessionNewResult = asRecord(rpcRes)?.result;
				}
				const parsed = parseDshCatalogFromSources({
					yamlTexts: [patchYml, cordisYml],
					jsonTexts: [cfgJson, settingsJson],
					acpSessionNewResult,
				});
				return {
					engine,
					models: parsed.models,
					efforts: parsed.efforts,
					effortsByModel: parsed.effortsByModel,
					defaultEffort: staticMeta.defaultEffort,
				};
			}
			case 'cline': {
				const clineDataDir = path.join(home, '.cline', 'data');
				const [modelsJson, providersJson, gs1, gs2, gs3, clineBin] = await Promise.all([
					this.readTextFileSafe(path.join(clineDataDir, 'settings', 'models.json')),
					this.readTextFileSafe(path.join(clineDataDir, 'settings', 'providers.json')),
					this.readTextFileSafe(path.join(clineDataDir, 'settings', 'globalState.json')),
					this.readTextFileSafe(path.join(clineDataDir, 'globalState.json')),
					this.readTextFileSafe(path.join(home, '.cline', 'globalState.json')),
					this.findEngineBinary('cline'),
				]);
				let acpSessionNewResult: unknown;
				if (clineBin) {
					const rpcRes = await this.probeJsonRpcStdio(
						clineBin,
						['--acp'],
						[
							{ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: {} } },
							{ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: os.tmpdir(), mcpServers: [] } },
						],
						2,
						this.cliProbeTimeoutMs,
					);
					acpSessionNewResult = asRecord(rpcRes)?.result;
				}
				const parsed = parseClineCatalogFromSources({
					modelsJson,
					providersJson,
					globalStateJsons: [gs1, gs2, gs3],
					acpSessionNewResult,
				});
				return {
					engine,
					models: parsed.models,
					efforts: parsed.efforts,
					effortsByModel: parsed.effortsByModel,
					defaultEffort: staticMeta.defaultEffort,
				};
			}
		}
	}

	private async findExecutableInDirs(binName: string, dirs: readonly string[]): Promise<string | undefined> {
		const exts = isWindows ? ['.cmd', '.exe', '.bat', ''] : [''];
		for (const dir of dirs) {
			for (const ext of exts) {
				const candidate = path.join(dir, `${binName}${ext}`);
				try {
					await fs.promises.access(candidate, fs.constants.X_OK);
					const st = await fs.promises.stat(candidate);
					if (st.isFile()) {
						return candidate;
					}
				} catch {
					// continue
				}
			}
		}
		return undefined;
	}

	private buildSafeSubprocessLaunch(cmd: string, args: readonly string[]): { readonly exec: string; readonly execArgs: string[]; readonly windowsVerbatimArguments?: boolean } {
		if (process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(cmd)) {
			// Quote cmd.exe /d /s /c invocation safely so paths with spaces work without shell:true metachar issues
			const quoteCmdArg = (s: string) => `"${s.replace(/"/g, '""')}"`;
			const comspec = process.env.ComSpec || 'cmd.exe';
			const line = [quoteCmdArg(cmd), ...args.map(quoteCmdArg)].join(' ');
			return {
				exec: comspec,
				execArgs: ['/d', '/s', '/c', `"${line}"`],
				windowsVerbatimArguments: true,
			};
		}
		return { exec: cmd, execArgs: [...args] };
	}

	private killSubprocessTree(child: ReturnType<typeof spawn>): void {
		if (process.platform === 'win32' && child.pid) {
			try {
				const tk = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
				tk.unref();
			} catch {
				// Fallback to direct kill below
			}
		}
		try { child.kill('SIGKILL'); } catch { /* ignore */ }
	}

	private async execCapture(cmd: string, args: readonly string[], timeoutMs: number): Promise<string> {
		const env = await this.buildSubprocessEnv();
		const launch = this.buildSafeSubprocessLaunch(cmd, args);
		return new Promise(resolve => {
			let out = '';
			let settled = false;
			let child: ReturnType<typeof spawn>;
			try {
				child = spawn(launch.exec, launch.execArgs, {
					windowsHide: true,
					windowsVerbatimArguments: launch.windowsVerbatimArguments,
					stdio: ['ignore', 'pipe', 'ignore'],
					env,
				});
			} catch {
				resolve('');
				return;
			}
			child.stdout?.setEncoding('utf8');
			const finish = (killChild: boolean) => {
				if (settled) {
					return;
				}
				settled = true;
				clearTimeout(timer);
				if (killChild) {
					this.killSubprocessTree(child);
				}
				resolve(out);
			};
			const timer = setTimeout(() => finish(true), timeoutMs);
			if (typeof (timer as { unref?: () => void }).unref === 'function') {
				(timer as { unref?: () => void }).unref!();
			}
			child.stdout?.on('data', (chunk: string) => {
				if (out.length < 262_144) {
					out += chunk;
				}
			});
			child.once('error', () => finish(false));
			child.once('close', () => finish(false));
		});
	}

	private async probeJsonRpcStdio(
		cmd: string,
		args: readonly string[],
		requests: readonly Record<string, unknown>[],
		targetResponseId: number,
		timeoutMs: number,
	): Promise<unknown> {
		const env = await this.buildSubprocessEnv();
		const launch = this.buildSafeSubprocessLaunch(cmd, args);
		return new Promise(resolve => {
			let settled = false;
			let matchedMessage: unknown;
			let lineBuf = '';
			let totalBytesRead = 0;
			const MAX_JSONRPC_BYTES = 2 * 1024 * 1024;

			let child: ReturnType<typeof spawn>;
			try {
				child = spawn(launch.exec, launch.execArgs, {
					windowsHide: true,
					windowsVerbatimArguments: launch.windowsVerbatimArguments,
					stdio: ['pipe', 'pipe', 'ignore'],
					env,
				});
			} catch {
				resolve(undefined);
				return;
			}
			child.stdout?.setEncoding('utf8');
			child.stdin?.on('error', () => { /* ignore broken pipe */ });

			const terminateAndResolve = () => {
				if (settled) {
					return;
				}
				settled = true;
				clearTimeout(timer);
				try { child.stdin?.end(); } catch { /* ignore */ }
				this.killSubprocessTree(child);

				if (child.exitCode !== null || child.killed) {
					const reapTimer = setTimeout(() => resolve(matchedMessage), 120);
					if (typeof (reapTimer as { unref?: () => void }).unref === 'function') {
						(reapTimer as { unref?: () => void }).unref!();
					}
					child.once('close', () => {
						clearTimeout(reapTimer);
						resolve(matchedMessage);
					});
					return;
				}
				resolve(matchedMessage);
			};

			const timer = setTimeout(() => terminateAndResolve(), timeoutMs);
			if (typeof (timer as { unref?: () => void }).unref === 'function') {
				(timer as { unref?: () => void }).unref!();
			}

			if (!child.stdout || !child.stdin) {
				terminateAndResolve();
				return;
			}
			child.stdout.on('data', (chunk: string) => {
				if (settled) {
					return;
				}
				totalBytesRead += chunk.length;
				if (totalBytesRead > MAX_JSONRPC_BYTES) {
					terminateAndResolve();
					return;
				}
				lineBuf += chunk;
				if (lineBuf.length > 512 * 1024 && !lineBuf.includes('\n')) {
					terminateAndResolve();
					return;
				}
				let nlIdx = lineBuf.indexOf('\n');
				while (nlIdx >= 0) {
					const line = lineBuf.slice(0, nlIdx).trim();
					lineBuf = lineBuf.slice(nlIdx + 1);
					if (line.startsWith('{')) {
						try {
							const parsed = JSON.parse(line) as Record<string, unknown>;
							if (parsed.id === targetResponseId) {
								matchedMessage = parsed;
								terminateAndResolve();
								return;
							}
						} catch {
							// ignore non-JSON line
						}
					}
					nlIdx = lineBuf.indexOf('\n');
				}
			});

			child.once('error', () => terminateAndResolve());
			child.once('close', () => {
				if (!settled) {
					settled = true;
					clearTimeout(timer);
					resolve(matchedMessage);
				}
			});

			try {
				for (const req of requests) {
					child.stdin.write(`${JSON.stringify(req)}\n`);
				}
			} catch {
				terminateAndResolve();
			}
		});
	}

	private buildRemotePosixPathBootstrap(): string {
		return [
			`for _d in /usr/local/bin /opt/homebrew/bin "$HOME/.cargo/bin" "$HOME/.opencode/bin" "$HOME/.npm-global/bin" "$HOME/.volta/bin" "$HOME/.bun/bin" "$HOME/.local/bin" "$HOME/.local/node-current/bin" "$HOME/.gemini/bin"; do if [ -d "$_d" ]; then PATH="$_d:$PATH"; fi; done`,
			`if [ -d "$HOME/.nvm/versions/node" ]; then for _nv in $(ls -1d "$HOME"/.nvm/versions/node/*/bin 2>/dev/null | awk -F/ '{v=$(NF-1); sub(/^v/,"",v); split(v,a,"."); printf "%06d.%06d.%06d %s\\n",a[1],a[2],a[3],$0}' | sort | cut -d' ' -f2-); do PATH="$_nv:$PATH"; done; fi`,
			`export PATH`,
			`if [ -n "\${HTTP_PROXY:-}\${HTTPS_PROXY:-}\${ALL_PROXY:-}\${http_proxy:-}\${https_proxy:-}\${all_proxy:-}" ]; then _np="\${NO_PROXY:-\${no_proxy:-}}"; for _h in 127.0.0.1 localhost ::1; do case ",$_np," in *,"$_h",*) ;; *) _np="\${_np:+$_np,}$_h" ;; esac; done; NO_PROXY="$_np"; no_proxy="$_np"; export NO_PROXY no_proxy; fi`,
		].join('; ');
	}

	private async probeRemoteEngines(alias: string, hostOs: 'linux' | 'macos' | 'windows' = 'linux'): Promise<{ readonly engines: readonly AdeEngineId[]; readonly claudeNeedsSubdirCopy: boolean }> {
		const svc = this.cloudHosts as (IAdeCloudHostBackendService & {
			remoteExecCommand?: (authority: string, opts: { command: string; timeoutMs?: number; maxOutputChars?: number }) => Promise<{ exitCode: number; outputTail: string }>;
		}) | undefined;
		if (!svc?.remoteExecCommand) {
			return { engines: [], claudeNeedsSubdirCopy: false };
		}
		const probeScript = hostOs === 'windows'
			? [
				`$ErrorActionPreference='SilentlyContinue'`,
				`$_dirs = @((Join-Path $env:USERPROFILE '.gemini\\bin'), (Join-Path $env:USERPROFILE '.local\\node-current\\bin'), (Join-Path $env:USERPROFILE '.bun\\bin'), (Join-Path $env:USERPROFILE '.volta\\bin'), (Join-Path $env:USERPROFILE '.npm-global\\bin'), (Join-Path $env:APPDATA 'npm'), (Join-Path $env:USERPROFILE '.local\\bin'), (Join-Path $env:USERPROFILE '.cargo\\bin'), (Join-Path $env:LOCALAPPDATA 'Microsoft\\WinGet\\Links'), (Join-Path $env:LOCALAPPDATA 'Programs\\claude'), (Join-Path $env:ProgramFiles 'nodejs')) | Where-Object { $_ -and (Test-Path -LiteralPath $_) }`,
				`if ($_dirs.Count -gt 0) { $env:Path = (($_dirs -join ';') + ';' + $env:Path) }`,
				`foreach ($pair in @('claude:claude','codex:codex','kilo:kilo','kilo:kilocode','opencode:opencode','dsh:dsh','antigravity:agy','antigravity:antigravity','cline:cline','pi:pi')) { $p=$pair -split ':',2; if (Get-Command $p[1] -ErrorAction SilentlyContinue) { Write-Output ('ENG' + [char]9 + $p[0]) } }`,
				`if (Get-Command claude -ErrorAction SilentlyContinue) { $v=(claude --version 2>$null | Select-Object -First 1); if ($v) { Write-Output ('CLAUDE_VER' + [char]9 + $v) } }`,
				`if ($env:CLAUDE_CODE_USE_BEDROCK -eq '1' -or $env:CLAUDE_CODE_USE_VERTEX -eq '1') { Write-Output ('CLAUDE_BEDROCK' + [char]9 + '1') }`,
				`exit 0`,
			].join('; ')
			: [
				this.buildRemotePosixPathBootstrap(),
				`for pair in "claude:claude" "codex:codex" "kilo:kilo" "kilo:kilocode" "opencode:opencode" "dsh:dsh" "antigravity:agy" "antigravity:antigravity" "cline:cline" "pi:pi"; do eng="\${pair%%:*}"; bin="\${pair#*:}"; if command -v "$bin" >/dev/null 2>&1; then printf 'ENG\\t%s\\n' "$eng"; fi; done`,
				`if command -v claude >/dev/null 2>&1; then printf 'CLAUDE_VER\\t%s\\n' "$(claude --version 2>/dev/null | head -n 1)"; fi`,
				`if [ "\${CLAUDE_CODE_USE_BEDROCK:-}" = "1" ] || [ "\${CLAUDE_CODE_USE_VERTEX:-}" = "1" ]; then printf 'CLAUDE_BEDROCK\\t1\\n'; fi`,
			].join('; ');
		const res = await svc.remoteExecCommand(alias, { command: probeScript, timeoutMs: 10_000, maxOutputChars: 4_000 });
		if (res.exitCode !== 0) {
			return { engines: [], claudeNeedsSubdirCopy: false };
		}
		const foundSet = new Set<AdeEngineId>();
		let claudeVerTuple: [number, number, number] | undefined;
		let claudeBedrock = false;
		for (const line of res.outputTail.split(/\r?\n/)) {
			const [tag, val] = line.trim().split('\t');
			if (tag === 'ENG' && val && (ADE_REGISTERED_ENGINES as readonly string[]).includes(val)) {
				foundSet.add(val as AdeEngineId);
			} else if (tag === 'CLAUDE_VER' && val) {
				claudeVerTuple = parseSemverTuple(val);
			} else if (tag === 'CLAUDE_BEDROCK') {
				claudeBedrock = true;
			}
		}
		const ordered = ADE_REGISTERED_ENGINES.filter(e => foundSet.has(e));
		const claudeNeedsSubdirCopy = claudeBedrock || (foundSet.has('claude') && (!claudeVerTuple || compareSemver(claudeVerTuple, [2, 1, 277]) < 0));
		return { engines: ordered, claudeNeedsSubdirCopy };
	}

	private async probeRemoteEngineModels(
		alias: string,
		hostOs: 'linux' | 'macos' | 'windows',
		engine: AdeEngineId,
	): Promise<IAdeProbedEngineMetadata> {
		const fallback = this.getDefaultMetadata(engine);
		const svc = this.cloudHosts as (IAdeCloudHostBackendService & {
			remoteExecCommand?: (authority: string, opts: { command: string; timeoutMs?: number; maxOutputChars?: number }) => Promise<{ exitCode: number; outputTail: string }>;
		}) | undefined;
		if (!svc?.remoteExecCommand) {
			return fallback;
		}

		const relFilesByEngine: Readonly<Record<AdeEngineId, readonly [string, string][]>> = {
			claude: [
				['claude_settings', '.claude/settings.json'],
			],
			codex: [
				['codex_toml', '.codex/config.toml'],
				['codex_cache', '.codex/models_cache.json'],
			],
			kilo: [
				['kilo_jsonc', '.config/kilo/kilo.jsonc'],
				['kilo_json', '.config/kilo/kilo.json'],
				['kilo_oc', '.config/kilo/opencode.json'],
			],
			opencode: [
				['oc_jsonc', '.config/opencode/opencode.jsonc'],
				['oc_json', '.config/opencode/opencode.json'],
			],
			pi: [
				['pi_settings', '.pi/agent/settings.json'],
				['pi_models', '.pi/agent/models.json'],
				['pi_store', '.pi/agent/models-store.json'],
			],
			antigravity: [
				['agy_s1', '.gemini/antigravity/settings.json'],
				['agy_s2', '.gemini/antigravity-cli/settings.json'],
				['agy_s3', '.gemini/settings.json'],
			],
			dsh: [
				['dsh_patch', '.dsh/cordis.patch.yml'],
				['dsh_yml', '.dsh/cordis.yml'],
				['dsh_cfg', '.dsh/config.json'],
				['dsh_set', '.dsh/settings.json'],
			],
			cline: [
				['cline_models', '.cline/data/settings/models.json'],
				['cline_provs', '.cline/data/settings/providers.json'],
				['cline_gs1', '.cline/data/settings/globalState.json'],
				['cline_gs2', '.cline/data/globalState.json'],
				['cline_gs3', '.cline/globalState.json'],
			],
		};

		const filesToRead = relFilesByEngine[engine];
		let script: string;
		if (hostOs === 'windows') {
			const psFileReads = filesToRead.map(([key, rel]) => {
				const winRel = rel.replace(/\//g, '\\');
				return `$_p = Join-Path $env:USERPROFILE '${winRel}'; if (Test-Path -LiteralPath $_p) { $_b = [Convert]::ToBase64String([IO.File]::ReadAllBytes($_p)); Write-Output ('B64' + [char]9 + '${key}' + [char]9 + $_b) }`;
			});
			const psCli = engine === 'kilo'
				? `if (Get-Command kilo -ErrorAction SilentlyContinue) { $_o = (kilo models 2>$null | Out-String); if ($_o) { Write-Output ('B64' + [char]9 + 'cli_out' + [char]9 + [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($_o))) } }`
				: engine === 'opencode'
					? `if (Get-Command opencode -ErrorAction SilentlyContinue) { $_o = (opencode models 2>$null | Out-String); if ($_o) { Write-Output ('B64' + [char]9 + 'cli_out' + [char]9 + [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($_o))) } }`
					: engine === 'pi'
						? `if (Get-Command pi -ErrorAction SilentlyContinue) { $_o = (pi --list-models 2>$null | Out-String); if ($_o) { Write-Output ('B64' + [char]9 + 'cli_out' + [char]9 + [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($_o))) } }`
						: engine === 'antigravity'
							? `if (Get-Command agy -ErrorAction SilentlyContinue) { $_o = (agy models 2>$null | Out-String); if ($_o) { Write-Output ('B64' + [char]9 + 'cli_out' + [char]9 + [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($_o))) } }`
							: '';
			script = [
				`$ErrorActionPreference='SilentlyContinue'`,
				`$_dirs = @((Join-Path $env:USERPROFILE '.gemini\\bin'), (Join-Path $env:USERPROFILE '.local\\node-current\\bin'), (Join-Path $env:USERPROFILE '.bun\\bin'), (Join-Path $env:USERPROFILE '.volta\\bin'), (Join-Path $env:USERPROFILE '.npm-global\\bin'), (Join-Path $env:APPDATA 'npm'), (Join-Path $env:USERPROFILE '.local\\bin')) | Where-Object { $_ -and (Test-Path -LiteralPath $_) }`,
				`if ($_dirs.Count -gt 0) { $env:Path = (($_dirs -join ';') + ';' + $env:Path) }`,
				`if ($env:HTTP_PROXY -or $env:HTTPS_PROXY -or $env:ALL_PROXY -or $env:http_proxy -or $env:https_proxy -or $env:all_proxy) { $_np = @((($env:NO_PROXY, $env:no_proxy) -join ',') -split ',' | ForEach-Object { $_.Trim() } | Where-Object { $_ }); foreach ($_h in @('127.0.0.1','localhost','::1')) { if ($_np -notcontains $_h) { $_np += $_h } }; $env:NO_PROXY = ($_np -join ','); $env:no_proxy = $env:NO_PROXY }`,
				...psFileReads,
				...(psCli ? [psCli] : []),
				`exit 0`,
			].join('; ');
		} else {
			const shFileReads = filesToRead.map(([key, rel]) =>
				`if [ -f "$HOME/${rel}" ]; then printf 'B64\\t${key}\\t%s\\n' "$(base64 < "$HOME/${rel}" 2>/dev/null | tr -d '\\r\\n')"; fi`,
			);
			const runBoundedPosix = (cmdExpr: string) =>
				`_out="$(if command -v timeout >/dev/null 2>&1; then timeout 4 ${cmdExpr}; elif command -v python3 >/dev/null 2>&1; then python3 -c 'import subprocess,sys; p=subprocess.run(sys.argv[1:], capture_output=True, timeout=4); sys.stdout.buffer.write(p.stdout)' ${cmdExpr}; else ${cmdExpr}; fi 2>/dev/null)"; if [ -n "$_out" ]; then printf 'B64\\tcli_out\\t%s\\n' "$(printf '%s' "$_out" | base64 2>/dev/null | tr -d '\\r\\n')"; fi`;
			const shCli = engine === 'kilo'
				? `if command -v kilo >/dev/null 2>&1; then ${runBoundedPosix('kilo models')}; elif command -v kilocode >/dev/null 2>&1; then ${runBoundedPosix('kilocode models')}; fi`
				: engine === 'opencode'
					? `if command -v opencode >/dev/null 2>&1; then ${runBoundedPosix('opencode models')}; fi`
					: engine === 'pi'
						? `if command -v pi >/dev/null 2>&1; then ${runBoundedPosix('pi --list-models')}; fi`
						: engine === 'antigravity'
							? `if command -v agy >/dev/null 2>&1; then ${runBoundedPosix('agy models')}; elif command -v antigravity >/dev/null 2>&1; then ${runBoundedPosix('antigravity models')}; fi`
							: '';
			script = [
				this.buildRemotePosixPathBootstrap(),
				...shFileReads,
				...(shCli ? [shCli] : []),
				`exit 0`,
			].join('; ');
		}

		const res = await svc.remoteExecCommand(alias, {
			command: script,
			timeoutMs: 12_000,
			maxOutputChars: 131_072,
		}).catch(() => ({ exitCode: 1, outputTail: '' }));
		if (res.exitCode !== 0 || !res.outputTail) {
			return fallback;
		}

		const blobs = new Map<string, string>();
		for (const rawLine of res.outputTail.split(/\r?\n/)) {
			const parts = rawLine.trim().split('\t');
			if (parts[0] === 'B64' && parts[1] && parts[2]) {
				try {
					blobs.set(parts[1], Buffer.from(parts[2], 'base64').toString('utf8'));
				} catch {
					// ignore malformed b64
				}
			}
		}

		switch (engine) {
			case 'claude': {
				const parsed = parseClaudeModelsFromSettings(blobs.get('claude_settings'));
				return {
					engine,
					models: parsed.models,
					efforts: fallback.efforts,
					effortsByModel: parsed.effortsByModel,
					defaultEffort: fallback.defaultEffort,
				};
			}
			case 'codex': {
				const parsed = parseCodexModelsFromSources({
					configToml: blobs.get('codex_toml'),
					modelsCacheJson: blobs.get('codex_cache'),
				});
				return {
					engine,
					models: parsed.models,
					efforts: parsed.efforts,
					effortsByModel: parsed.effortsByModel,
					defaultEffort: parsed.defaultEffort,
				};
			}
			case 'kilo': {
				const parsed = parseKiloCatalogFromSources([blobs.get('kilo_jsonc'), blobs.get('kilo_json'), blobs.get('kilo_oc')], blobs.get('cli_out'));
				return {
					engine,
					models: parsed.models,
					efforts: fallback.efforts,
					effortsByModel: parsed.effortsByModel,
					defaultEffort: fallback.defaultEffort,
				};
			}
			case 'opencode': {
				const parsed = parseOpenCodeCatalogFromSources([blobs.get('oc_jsonc'), blobs.get('oc_json')], blobs.get('cli_out'));
				return {
					engine,
					models: parsed.models,
					efforts: fallback.efforts,
					effortsByModel: parsed.effortsByModel,
					defaultEffort: fallback.defaultEffort,
				};
			}
			case 'pi': {
				const parsed = parsePiCatalogFromSources({
					settingsJson: blobs.get('pi_settings'),
					modelsJson: blobs.get('pi_models'),
					modelsStoreJson: blobs.get('pi_store'),
					listModelsCliOutput: blobs.get('cli_out'),
				});
				return {
					engine,
					models: parsed.models,
					efforts: fallback.efforts,
					effortsByModel: parsed.effortsByModel,
					defaultEffort: fallback.defaultEffort,
				};
			}
			case 'antigravity': {
				const parsed = parseAntigravityCatalogFromSources(blobs.get('cli_out'), [blobs.get('agy_s1'), blobs.get('agy_s2'), blobs.get('agy_s3')]);
				return {
					engine,
					models: parsed.models,
					efforts: fallback.efforts,
					effortsByModel: parsed.effortsByModel,
					defaultEffort: fallback.defaultEffort,
				};
			}
			case 'dsh': {
				const parsed = parseDshCatalogFromSources({
					yamlTexts: [blobs.get('dsh_patch'), blobs.get('dsh_yml')],
					jsonTexts: [blobs.get('dsh_cfg'), blobs.get('dsh_set')],
				});
				return {
					engine,
					models: parsed.models,
					efforts: parsed.efforts,
					effortsByModel: parsed.effortsByModel,
					defaultEffort: fallback.defaultEffort,
				};
			}
			case 'cline': {
				const parsed = parseClineCatalogFromSources({
					modelsJson: blobs.get('cline_models'),
					providersJson: blobs.get('cline_provs'),
					globalStateJsons: [blobs.get('cline_gs1'), blobs.get('cline_gs2'), blobs.get('cline_gs3')],
				});
				return {
					engine,
					models: parsed.models,
					efforts: parsed.efforts,
					effortsByModel: parsed.effortsByModel,
					defaultEffort: fallback.defaultEffort,
				};
			}
		}
	}
}
