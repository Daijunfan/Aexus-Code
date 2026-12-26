/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
	buildOptionGroupsForSession,
	clampThinkingLevelForModel,
	foldAntigravityModelVariant,
	parseAgyModelsOutput,
	parseAgyModelsWithEfforts,
	readClaudeSettings,
	readCodexModelsCache,
	readPiModelsJson,
	resolveSupportedThinkingLevelsForModel,
} from '../src/capabilities.ts';
import {
	mapClaudeEffortArg,
	mapClaudeThinkingTokens,
	mapCodexReasoningEffort,
	resolveAcpThinkingForModel,
	resolveAntigravityModelId,
	resolvePiThinkingLevelForModel,
} from '../src/engineAdapterHelpers.ts';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const EXTENSION_ROOT = path.resolve(TEST_DIR, '..');

const tempDirs: string[] = [];
function createTempDir(prefix: string): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

function writeFileRel(root: string, rel: string, content: string): string {
	const full = path.join(root, rel);
	fs.mkdirSync(path.dirname(full), { recursive: true });
	fs.writeFileSync(full, content, 'utf8');
	return full;
}

function createExecutableNodeScript(dir: string, name: string, body: string): string {
	const scriptPath = path.join(dir, `${name}.cjs`);
	fs.writeFileSync(scriptPath, body, 'utf8');
	if (process.platform === 'win32') {
		const wrapperPath = path.join(dir, `${name}.cmd`);
		fs.writeFileSync(wrapperPath, `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`, 'utf8');
		return wrapperPath;
	}
	const wrapperPath = path.join(dir, name);
	fs.writeFileSync(wrapperPath, `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`, { mode: 0o755 });
	return wrapperPath;
}

const isolatedHome = createTempDir('aexus-per-model-home-');
const prevHome = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
process.env.HOME = isolatedHome;
process.env.USERPROFILE = isolatedHome;

after(() => {
	if (prevHome.HOME === undefined) {
		delete process.env.HOME;
	} else {
		process.env.HOME = prevHome.HOME;
	}
	if (prevHome.USERPROFILE === undefined) {
		delete process.env.USERPROFILE;
	} else {
		process.env.USERPROFILE = prevHome.USERPROFILE;
	}
	for (const d of tempDirs) {
		try {
			fs.rmSync(d, { recursive: true, force: true });
		} catch { /* ignore */ }
	}
});

describe('Antigravity variant folding & per-model thinking catalog', () => {
	const SAMPLE_AGY_MODELS_STDOUT = [
		'Fetching available models...',
		'',
		'gemini-4-carbon-low\tGemini 4 Carbon (Low)',
		'gemini-4-carbon-medium\tGemini 4 Carbon (Medium)',
		'gemini-4-carbon-high\tGemini 4 Carbon (High)',
		'gemini-4-neon-low\tGemini 4 Neon (Low)',
		'gemini-4-neon-medium\tGemini 4 Neon (Medium)',
		'gemini-4-neon-high\tGemini 4 Neon (High)',
		'gemini-4-neon-xhigh\tGemini 4 Neon (Extra High)',
		'gemini-4-argon-low\tGemini 4 Argon (Low)',
		'gemini-4-argon-medium\tGemini 4 Argon (Medium)',
		'gemini-4-argon-high\tGemini 4 Argon (High)',
		'gpt-oss-120b-medium\tGPT OSS 120B (Medium)',
		'claude-opus-5-5-low\tClaude Opus 5.5 (Low)',
		'claude-opus-5-5-medium\tClaude Opus 5.5 (Medium)',
		'claude-opus-5-5-high\tClaude Opus 5.5 (High)',
		'gemini-pro-orchestrator\tGemini Pro Orchestrator',
	].join('\n');

	test('foldAntigravityModelVariant extracts base model ID, clean display name, and thinking tier', () => {
		assert.deepStrictEqual(foldAntigravityModelVariant('gemini-4-carbon-high', 'Gemini 4 Carbon (High)'), {
			id: 'gemini-4-carbon',
			name: 'Gemini 4 Carbon',
			thinkingLevel: 'high',
		});
		assert.deepStrictEqual(foldAntigravityModelVariant('gemini-4-neon-xhigh', 'Gemini 4 Neon (Extra High)'), {
			id: 'gemini-4-neon',
			name: 'Gemini 4 Neon',
			thinkingLevel: 'xhigh',
		});
		assert.deepStrictEqual(foldAntigravityModelVariant('gpt-oss-120b-medium', 'GPT OSS 120B (Medium)'), {
			id: 'gpt-oss-120b',
			name: 'GPT OSS 120B',
			thinkingLevel: 'medium',
		});
		assert.deepStrictEqual(foldAntigravityModelVariant('gemini-pro-orchestrator', 'Gemini Pro Orchestrator'), {
			id: 'gemini-pro-orchestrator',
			name: 'Gemini Pro Orchestrator',
		});
	});

	test('parseAgyModelsWithEfforts preserves exact per-model supported thinking levels while parseAgyModelsOutput stays flat', () => {
		const catalog = parseAgyModelsWithEfforts(SAMPLE_AGY_MODELS_STDOUT);
		assert.deepStrictEqual(catalog.models.map(m => m.id), [
			'gemini-4-carbon',
			'gemini-4-neon',
			'gemini-4-argon',
			'gpt-oss-120b',
			'claude-opus-5-5',
			'gemini-pro-orchestrator',
		]);
		assert.deepStrictEqual(catalog.thinkingLevelsByModel['gemini-4-carbon'], ['low', 'medium', 'high']);
		assert.equal(catalog.thinkingLevelsByModel['gemini-4-carbon'].includes('xhigh'), false);
		assert.deepStrictEqual(catalog.thinkingLevelsByModel['gemini-4-neon'], ['low', 'medium', 'high', 'xhigh']);
		assert.deepStrictEqual(catalog.thinkingLevelsByModel['gemini-4-argon'], ['low', 'medium', 'high']);
		assert.deepStrictEqual(catalog.thinkingLevelsByModel['gpt-oss-120b'], ['medium']);
		assert.deepStrictEqual(catalog.thinkingLevelsByModel['claude-opus-5-5'], ['low', 'medium', 'high']);
		assert.deepStrictEqual(catalog.thinkingLevelsByModel['gemini-pro-orchestrator'], []);

		assert.deepStrictEqual(catalog.rawVariantIdsByModel['gemini-4-carbon'], [
			'gemini-4-carbon-low',
			'gemini-4-carbon-medium',
			'gemini-4-carbon-high',
		]);
		assert.deepStrictEqual(catalog.rawVariantIdsByModel['gemini-pro-orchestrator'], ['gemini-pro-orchestrator']);

		// Backward-compatible flat output shape
		const flat = parseAgyModelsOutput(SAMPLE_AGY_MODELS_STDOUT);
		assert.deepStrictEqual(flat[0], { id: 'gemini-4-carbon', name: 'Gemini 4 Carbon' });
		assert.equal(Object.keys(flat[0]).length, 2);
	});

	test('resolveAntigravityModelId never constructs nonexistent gemini-4-carbon-xhigh and clamps cleanly', () => {
		const probedValues = [
			'gemini-4-carbon-low',
			'gemini-4-carbon-medium',
			'gemini-4-carbon-high',
			'gemini-4-neon-low',
			'gemini-4-neon-medium',
			'gemini-4-neon-high',
			'gemini-4-neon-xhigh',
			'gpt-oss-120b-medium',
			'gemini-pro-orchestrator',
		];

		// Probed catalog clamping
		assert.deepStrictEqual(
			resolveAntigravityModelId('gemini-4-carbon', 'xhigh', { availableConfigValues: probedValues }),
			{ baseModelId: 'gemini-4-carbon', wireModelId: 'gemini-4-carbon-high', effectiveThinking: 'high', clampedFrom: 'xhigh' },
		);
		// Legacy stale suffixed ID saved in DB
		assert.deepStrictEqual(
			resolveAntigravityModelId('gemini-4-carbon-xhigh', undefined, { availableConfigValues: probedValues }),
			{ baseModelId: 'gemini-4-carbon', wireModelId: 'gemini-4-carbon-high', effectiveThinking: 'high', clampedFrom: 'xhigh' },
		);
		// Neon natively supports xhigh
		assert.deepStrictEqual(
			resolveAntigravityModelId('gemini-4-neon', 'xhigh', { availableConfigValues: probedValues }),
			{ baseModelId: 'gemini-4-neon', wireModelId: 'gemini-4-neon-xhigh', effectiveThinking: 'xhigh' },
		);
		// gpt-oss-120b only supports medium
		assert.deepStrictEqual(
			resolveAntigravityModelId('gpt-oss-120b', 'xhigh', { availableConfigValues: probedValues }),
			{ baseModelId: 'gpt-oss-120b', wireModelId: 'gpt-oss-120b-medium', effectiveThinking: 'medium', clampedFrom: 'xhigh' },
		);
		assert.deepStrictEqual(
			resolveAntigravityModelId('gpt-oss-120b', 'low', { availableConfigValues: probedValues }),
			{ baseModelId: 'gpt-oss-120b', wireModelId: 'gpt-oss-120b-medium', effectiveThinking: 'medium', clampedFrom: 'low' },
		);
		// Fixed-profile model never gets a thinking suffix
		assert.deepStrictEqual(
			resolveAntigravityModelId('gemini-pro-orchestrator', 'high', { availableConfigValues: probedValues }),
			{ baseModelId: 'gemini-pro-orchestrator', wireModelId: 'gemini-pro-orchestrator', clampedFrom: 'high' },
		);

		// Unprobed fallback clamping (cold start before agy models completes)
		assert.deepStrictEqual(
			resolveAntigravityModelId('gemini-4-carbon', 'xhigh'),
			{ baseModelId: 'gemini-4-carbon', wireModelId: 'gemini-4-carbon-high', effectiveThinking: 'high', clampedFrom: 'xhigh' },
		);
		assert.deepStrictEqual(
			resolveAntigravityModelId('gpt-oss-120b', 'high'),
			{ baseModelId: 'gpt-oss-120b', wireModelId: 'gpt-oss-120b-medium', effectiveThinking: 'medium', clampedFrom: 'high' },
		);
		assert.deepStrictEqual(
			resolveAntigravityModelId('gemini-pro-orchestrator', 'high'),
			{ baseModelId: 'gemini-pro-orchestrator', wireModelId: 'gemini-pro-orchestrator', clampedFrom: 'high' },
		);
	});
});

describe('Codex, Claude, DSH, Pi, Kilo, OpenCode & Cline per-model thinking filtering & clamping', () => {
	test('Codex preserves supported_reasoning_levels from models_cache.json and clamps unsupported efforts', () => {
		const cacheRaw = JSON.stringify({
			models: [
				{
					slug: 'gpt-5.6-terra',
					display_name: 'GPT-5.6 Terra',
					visibility: 'list',
					supported_reasoning_levels: [
						{ effort: 'low' }, { effort: 'medium' }, { effort: 'high' }, { effort: 'xhigh' }, { effort: 'max' }, { effort: 'ultra' },
					],
				},
				{
					slug: 'gpt-6-luna',
					display_name: 'GPT-6 Luna',
					visibility: 'list',
					supported_reasoning_levels: [
						{ effort: 'low' }, { effort: 'medium' }, { effort: 'high' }, { effort: 'xhigh' }, { effort: 'max' },
					],
				},
				{
					slug: 'gpt-4o',
					display_name: 'GPT-4o',
					visibility: 'list',
					supported_reasoning_levels: [],
				},
			],
		});
		const parsed = readCodexModelsCache(cacheRaw);
		assert.deepStrictEqual(parsed.thinkingLevelsByModel?.['gpt-5.6-terra'], ['low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
		assert.deepStrictEqual(parsed.thinkingLevelsByModel?.['gpt-6-luna'], ['low', 'medium', 'high', 'xhigh', 'max']);
		assert.deepStrictEqual(parsed.thinkingLevelsByModel?.['gpt-4o'], []);

		assert.equal(mapCodexReasoningEffort('ultra', 'gpt-5.6-terra', parsed.thinkingLevelsByModel), 'ultra');
		assert.equal(mapCodexReasoningEffort('ultra', 'gpt-6-luna', parsed.thinkingLevelsByModel), 'max');
		assert.equal(mapCodexReasoningEffort('high', 'gpt-4o', parsed.thinkingLevelsByModel), undefined);
		// Fallback rules without models_cache.json
		assert.equal(mapCodexReasoningEffort('xhigh', 'o4-mini'), 'high');
		assert.equal(mapCodexReasoningEffort('ultra', 'gpt-5.4'), 'xhigh');
		assert.equal(mapCodexReasoningEffort('high', 'gpt-4.1'), undefined);
	});

	test('Claude clamps Haiku/Sonnet vs Opus 4.6 and suppresses effort on non-thinking models', () => {
		assert.deepStrictEqual(resolveSupportedThinkingLevelsForModel('aexus-claude', 'claude-haiku-4-5'), ['low', 'medium', 'high']);
		assert.deepStrictEqual(resolveSupportedThinkingLevelsForModel('aexus-claude', 'claude-opus-4-6'), ['low', 'medium', 'high', 'max']);
		assert.deepStrictEqual(resolveSupportedThinkingLevelsForModel('aexus-claude', 'deepseek-chat'), []);
		assert.deepStrictEqual(resolveSupportedThinkingLevelsForModel('aexus-claude', 'claude-3-5-sonnet-20241022'), []);

		assert.equal(mapClaudeEffortArg('max', 'claude-haiku-4-5'), 'high');
		assert.equal(mapClaudeThinkingTokens('max', 'claude-haiku-4-5'), '31999');
		assert.equal(mapClaudeEffortArg('max', 'claude-opus-4-6'), 'max');
		assert.equal(mapClaudeThinkingTokens('max', 'claude-opus-4-6'), '64000');
		assert.equal(mapClaudeEffortArg('high', 'deepseek-chat'), undefined);
		assert.equal(mapClaudeThinkingTokens('high', 'deepseek-chat'), undefined);

		const settingsRead = readClaudeSettings(JSON.stringify({
			modelPicker: {
				options: [
					{ model: 'custom-fast', label: 'Custom Fast', supportsThinking: false },
					{ model: 'custom-pro', label: 'Custom Pro', supportedEfforts: ['low', 'medium'] },
				],
			},
		}));
		assert.deepStrictEqual(settingsRead.thinkingLevelsByModel?.['custom-fast'], []);
		assert.deepStrictEqual(settingsRead.thinkingLevelsByModel?.['custom-pro'], ['low', 'medium']);
		assert.equal(mapClaudeEffortArg('max', 'custom-pro', settingsRead.thinkingLevelsByModel), 'medium');
		assert.equal(mapClaudeEffortArg('high', 'custom-fast', settingsRead.thinkingLevelsByModel), undefined);
	});

	test('DSH ACP thinking resolution distinguishes deepseek-chat, deepseek-reasoner, and deepseek-flash', () => {
		assert.deepStrictEqual(resolveSupportedThinkingLevelsForModel('aexus-dsh', 'deepseek-chat'), []);
		assert.deepStrictEqual(resolveSupportedThinkingLevelsForModel('aexus-dsh', '["deepseek-official","deepseek-chat"]'), []);
		assert.deepStrictEqual(resolveSupportedThinkingLevelsForModel('aexus-dsh', 'deepseek-reasoner'), ['low', 'high', 'max']);
		assert.deepStrictEqual(resolveSupportedThinkingLevelsForModel('aexus-dsh', 'deepseek-flash'), ['off', 'low', 'high', 'max']);

		assert.equal(resolveAcpThinkingForModel('dsh', 'deepseek-chat', 'high'), undefined);
		assert.equal(resolveAcpThinkingForModel('dsh', 'deepseek-reasoner', 'xhigh'), 'high');
		assert.equal(resolveAcpThinkingForModel('dsh', 'deepseek-reasoner', 'max'), 'max');
		assert.equal(resolveAcpThinkingForModel('dsh', 'deepseek-reasoner', 'off'), 'low');
		assert.equal(resolveAcpThinkingForModel('dsh', 'deepseek-flash', 'off'), 'off');
	});

	test('Pi models.json parses reasoning:false and thinkingLevelMap and clamps accurately', () => {
		const piRead = readPiModelsJson(JSON.stringify({
			providers: {
				deepseek: {
					models: [
						{ id: 'deepseek-chat', name: 'DeepSeek Chat', reasoning: false },
						{
							id: 'deepseek-flash',
							name: 'DeepSeek Flash',
							reasoning: true,
							thinkingLevelMap: { minimal: null, low: 'low', medium: null, high: 'high', max: 'max' },
						},
					],
				},
			},
		}));
		assert.deepStrictEqual(piRead.thinkingLevelsByModel?.['deepseek/deepseek-chat'], []);
		assert.deepStrictEqual(piRead.thinkingLevelsByModel?.['deepseek/deepseek-flash'], ['low', 'high', 'xhigh']);

		assert.equal(resolvePiThinkingLevelForModel('high', 'deepseek/deepseek-chat', piRead.thinkingLevelsByModel), undefined);
		assert.equal(resolvePiThinkingLevelForModel('medium', 'deepseek/deepseek-flash', piRead.thinkingLevelsByModel), 'low');
		assert.equal(resolvePiThinkingLevelForModel('max', 'deepseek/deepseek-flash', piRead.thinkingLevelsByModel), 'xhigh');
	});

	test('clampThinkingLevelForModel never accidentally disables reasoning when stepping down', () => {
		assert.equal(clampThinkingLevelForModel('xhigh', ['low', 'medium', 'high']), 'high');
		assert.equal(clampThinkingLevelForModel('minimal', ['off', 'low', 'high']), 'low');
		assert.equal(clampThinkingLevelForModel('off', ['none', 'low', 'high']), 'none');
		assert.equal(clampThinkingLevelForModel('none', ['off', 'low', 'high']), 'off');
		assert.equal(clampThinkingLevelForModel('extra-high', ['low', 'medium', 'high', 'xhigh']), 'xhigh');
		assert.equal(clampThinkingLevelForModel('xhigh', ['low', 'medium', 'high', 'extra-high']), 'extra-high');
		assert.equal(clampThinkingLevelForModel('high', []), undefined);
	});
});

describe('IDE Chat buildOptionGroupsForSession per-model filtering', () => {
	test('filters thinking dropdown by active model and clamps stale saved selections across all engines', async () => {
		const cwd = createTempDir('aexus-options-filter-');
		const agyCatalog = parseAgyModelsWithEfforts([
			'gemini-4-carbon-low\tGemini 4 Carbon (Low)',
			'gemini-4-carbon-medium\tGemini 4 Carbon (Medium)',
			'gemini-4-carbon-high\tGemini 4 Carbon (High)',
			'gemini-4-neon-low\tGemini 4 Neon (Low)',
			'gemini-4-neon-medium\tGemini 4 Neon (Medium)',
			'gemini-4-neon-high\tGemini 4 Neon (High)',
			'gemini-4-neon-xhigh\tGemini 4 Neon (Extra High)',
			'gpt-oss-120b-medium\tGPT OSS 120B (Medium)',
			'gemini-pro-orchestrator\tGemini Pro Orchestrator',
		].join('\n'));

		const agyExtras = {
			models: agyCatalog.models,
			thinkingLevelsByModel: agyCatalog.thinkingLevelsByModel,
		};

		// Neon supports xhigh
		const neonGroups = await buildOptionGroupsForSession('aexus-antigravity', { model: 'gemini-4-neon', thinking: 'xhigh' }, cwd, agyExtras);
		const neonThinking = neonGroups.find(g => g.id === 'thinking')!;
		assert.deepStrictEqual(neonThinking.items.map(i => i.id), ['default', 'low', 'medium', 'high', 'xhigh']);
		assert.equal(neonThinking.selectedId, 'xhigh');

		// Carbon has NO xhigh -> stale xhigh clamps to high and is excluded from dropdown
		const carbonGroups = await buildOptionGroupsForSession('aexus-antigravity', { model: 'gemini-4-carbon', thinking: 'xhigh' }, cwd, agyExtras);
		const carbonThinking = carbonGroups.find(g => g.id === 'thinking')!;
		assert.deepStrictEqual(carbonThinking.items.map(i => i.id), ['default', 'low', 'medium', 'high']);
		assert.equal(carbonThinking.selectedId, 'high');

		// gpt-oss-120b only supports medium
		const ossGroups = await buildOptionGroupsForSession('aexus-antigravity', { model: 'gpt-oss-120b', thinking: 'xhigh' }, cwd, agyExtras);
		const ossThinking = ossGroups.find(g => g.id === 'thinking')!;
		assert.deepStrictEqual(ossThinking.items.map(i => i.id), ['default', 'medium']);
		assert.equal(ossThinking.selectedId, 'medium');

		// gemini-pro-orchestrator has no configurable levels -> only 'default'
		const orchGroups = await buildOptionGroupsForSession('aexus-antigravity', { model: 'gemini-pro-orchestrator', thinking: 'high' }, cwd, agyExtras);
		const orchThinking = orchGroups.find(g => g.id === 'thinking')!;
		assert.deepStrictEqual(orchThinking.items.map(i => i.id), ['default']);
		assert.equal(orchThinking.selectedId, 'default');

		// Codex with models_cache.json
		writeFileRel(cwd, '.codex/models_cache.json', JSON.stringify({
			models: [
				{
					slug: 'gpt-5.6-terra',
					display_name: 'GPT-5.6 Terra',
					visibility: 'list',
					supported_reasoning_levels: [{ effort: 'low' }, { effort: 'medium' }, { effort: 'high' }, { effort: 'xhigh' }, { effort: 'max' }, { effort: 'ultra' }],
				},
				{
					slug: 'gpt-6-luna',
					display_name: 'GPT-6 Luna',
					visibility: 'list',
					supported_reasoning_levels: [{ effort: 'low' }, { effort: 'medium' }, { effort: 'high' }, { effort: 'xhigh' }, { effort: 'max' }],
				},
			],
		}));
		const terraGroups = await buildOptionGroupsForSession('aexus-codex', { model: 'gpt-5.6-terra', thinking: 'ultra' }, cwd);
		assert.deepStrictEqual(terraGroups.find(g => g.id === 'thinking')!.items.map(i => i.id), ['default', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
		assert.equal(terraGroups.find(g => g.id === 'thinking')!.selectedId, 'ultra');

		const lunaGroups = await buildOptionGroupsForSession('aexus-codex', { model: 'gpt-6-luna', thinking: 'ultra' }, cwd);
		assert.deepStrictEqual(lunaGroups.find(g => g.id === 'thinking')!.items.map(i => i.id), ['default', 'low', 'medium', 'high', 'xhigh', 'max']);
		assert.equal(lunaGroups.find(g => g.id === 'thinking')!.selectedId, 'max');

		// Kilo & OpenCode variants filtering
		writeFileRel(cwd, 'kilo.json', JSON.stringify({
			provider: {
				demo: {
					models: {
						'fast-chat': { name: 'Fast Chat', reasoning: false },
						'deep-think': { name: 'Deep Think', variants: { low: {}, high: {} } },
					},
				},
			},
		}));
		const kiloFast = await buildOptionGroupsForSession('aexus-kilo', { model: 'demo/fast-chat', thinking: 'max' }, cwd);
		assert.deepStrictEqual(kiloFast.find(g => g.id === 'thinking')!.items.map(i => i.id), ['default']);
		assert.equal(kiloFast.find(g => g.id === 'thinking')!.selectedId, 'default');

		const kiloDeep = await buildOptionGroupsForSession('aexus-kilo', { model: 'demo/deep-think', thinking: 'max' }, cwd);
		assert.deepStrictEqual(kiloDeep.find(g => g.id === 'thinking')!.items.map(i => i.id), ['default', 'low', 'high']);
		assert.equal(kiloDeep.find(g => g.id === 'thinking')!.selectedId, 'high');

		// DSH deepseek-chat vs deepseek-reasoner
		const dshChat = await buildOptionGroupsForSession('aexus-dsh', { model: 'deepseek-chat', thinking: 'max' }, cwd);
		assert.deepStrictEqual(dshChat.find(g => g.id === 'thinking')!.items.map(i => i.id), ['default']);
		assert.equal(dshChat.find(g => g.id === 'thinking')!.selectedId, 'default');

		const dshReasoner = await buildOptionGroupsForSession('aexus-dsh', { model: 'deepseek-reasoner', thinking: 'max' }, cwd);
		assert.deepStrictEqual(dshReasoner.find(g => g.id === 'thinking')!.items.map(i => i.id), ['default', 'low', 'high', 'max']);
		assert.equal(dshReasoner.find(g => g.id === 'thinking')!.selectedId, 'max');
	});
});

interface MockVscodeCtrl {
	autonomousMode: boolean;
	cliPaths: Record<string, string>;
	readonly registeredCommands: Map<string, (...args: unknown[]) => unknown>;
	readonly executedCommands: Array<{ readonly id: string; readonly args: readonly unknown[] }>;
	readonly contentProviders: Map<string, {
		readonly onDidChangeChatSessionOptions?: (listener: (e: { resource: { toString(): string }; updates: ReadonlyArray<{ optionId: string; value: unknown }> }) => void) => { dispose(): void };
		provideChatSessionProviderOptions?(): Promise<{
			readonly optionGroups: ReadonlyArray<{
				readonly id: string;
				readonly items: ReadonlyArray<{ readonly id: string; readonly name: string }>;
				readonly selected?: { readonly id: string; readonly name: string };
			}>;
		}>;
		provideChatSessionContent(uri: unknown, token: unknown): Promise<{
			readonly title: string;
			readonly options?: Record<string, string | { readonly id: string }>;
			readonly requestHandler?: (
				request: { readonly prompt: string; readonly command?: string; readonly references: readonly unknown[] },
				chatContext: Record<string, unknown>,
				stream: Record<string, (...args: unknown[]) => void>,
				token: unknown,
			) => Promise<Record<string, unknown>>;
			dispose(): void;
		}>;
		provideHandleOptionsChange?(uri: unknown, updates: ReadonlyArray<{ optionId: string; value: string }>, token: unknown): Promise<void> | void;
	}>;
	createUri(raw: string): { readonly scheme: string; readonly path: string; toString(): string };
	createCts(): { readonly token: { readonly isCancellationRequested: boolean; onCancellationRequested(fn: () => void): { dispose(): void } }; dispose(): void };
	resetForActivation(): void;
}

interface RuntimeTestBundle {
	readonly vscodeMock: MockVscodeCtrl;
	readonly activateExtension: (context: unknown) => Promise<void>;
	readonly AntigravityRuntime: new (executable: string) => {
		getRuntimeCapabilities(cwd: string): Promise<{ defaultModel?: string; models?: Array<{ id: string; name: string }>; thinkingLevelsByModel?: Record<string, string[]> }>;
		send(session: Record<string, unknown>, text: string, stream: Record<string, (...args: unknown[]) => void>, token: unknown, options?: Record<string, unknown>): Promise<void>;
		dispose(): void;
	};
	readonly DshRuntime: new (executable: string) => {
		send(session: Record<string, unknown>, text: string, stream: Record<string, (...args: unknown[]) => void>, token: unknown, options?: Record<string, unknown>): Promise<void>;
		dispose(): void;
	};
	readonly CodexRuntime: new (executable: string) => {
		prepareSession(session: Record<string, unknown>, options: Record<string, unknown> | undefined, token: unknown): Promise<void>;
		getRuntimeCapabilities(cwd: string): Promise<{ defaultModel?: string; models?: Array<{ id: string; name: string }>; thinkingLevelsByModel?: Record<string, string[]> }>;
		send(session: Record<string, unknown>, text: string, stream: Record<string, (...args: unknown[]) => void>, token: unknown, options?: Record<string, unknown>): Promise<void>;
		dispose(): void;
	};
	readonly ClaudeRuntime: new (executable: string) => {
		send(session: Record<string, unknown>, text: string, stream: Record<string, (...args: unknown[]) => void>, token: unknown, options?: Record<string, unknown>): Promise<void>;
		dispose(): void;
	};
}

let cachedBundle: Promise<RuntimeTestBundle> | undefined;
function loadRuntimeBundle(): Promise<RuntimeTestBundle> {
	if (!cachedBundle) {
		cachedBundle = (async () => {
			const esbuild = await import('esbuild');
			const tmpDir = createTempDir('aexus-per-model-bundle-');
			const vscodeShimPath = path.join(tmpDir, 'vscode-mock.mjs');
			fs.writeFileSync(vscodeShimPath, `
import * as path from 'node:path';
class MockEventEmitter {
	constructor() {
		this._listeners = new Set();
		this.event = (listener) => {
			this._listeners.add(listener);
			return { dispose: () => this._listeners.delete(listener) };
		};
	}
	fire(data) { for (const fn of [...this._listeners]) fn(data); }
	dispose() { this._listeners.clear(); }
}
class MockCancellationError extends Error { constructor() { super('Canceled'); this.name = 'CancellationError'; } }
class MockCancellationTokenSource {
	constructor() {
		this._cancelled = false;
		this._listeners = new Set();
		const self = this;
		this.token = {
			get isCancellationRequested() { return self._cancelled; },
			onCancellationRequested(fn) {
				if (self._cancelled) { fn(); return { dispose() {} }; }
				self._listeners.add(fn);
				return { dispose: () => self._listeners.delete(fn) };
			},
		};
	}
	cancel() { if (this._cancelled) return; this._cancelled = true; for (const fn of [...this._listeners]) fn(); }
	dispose() { this._listeners.clear(); }
}
class MockUri {
	constructor(scheme, authority, uriPath) { this.scheme = scheme || 'file'; this.authority = authority || ''; this.path = uriPath || ''; }
	get fsPath() { return this.path; }
	with(change) { return new MockUri(change.scheme ?? this.scheme, change.authority ?? this.authority, change.path ?? this.path); }
	toString() {
		if (this.authority) return \`\${this.scheme}://\${this.authority}\${this.path}\`;
		if (this.scheme === 'file') return \`file://\${this.path}\`;
		return \`\${this.scheme}:\${this.path}\`;
	}
	static file(fsPath) {
		const resolved = path.resolve(fsPath).replace(/\\\\/g, '/');
		return new MockUri('file', '', resolved.startsWith('/') ? resolved : '/' + resolved);
	}
	static from(c) { return new MockUri(c.scheme, c.authority || '', c.path || ''); }
	static joinPath(base, ...segments) { return new MockUri(base.scheme, base.authority, path.posix.join(base.path || '/', ...segments)); }
	static parse(raw) {
		const m = /^([a-zA-Z0-9+.-]+):(?:\\/\\/([^/]*))?(.*)$/.exec(String(raw));
		if (!m) return MockUri.file(String(raw));
		let p = m[3] || '';
		if (!m[2] && p.startsWith('///')) p = p.slice(2);
		return new MockUri(m[1], m[2] || '', p);
	}
}
class MockThemeIcon { constructor(id) { this.id = id; } }
class MockMarkdownString { constructor(value = '') { this.value = value; } }
class MockLocation { constructor(uri, range) { this.uri = uri; this.range = range; } }
class MockChatRequestTurn2 { constructor(prompt, command, references, participant, _t, _e, id) { this.prompt = prompt; this.command = command; this.references = references; this.participant = participant; this.id = id; } }
class MockChatResponseMarkdownPart { constructor(value) { this.value = typeof value === 'string' ? new MockMarkdownString(value) : value; } }
class MockChatResponseTurn2 { constructor(response, result, participant) { this.response = response; this.result = result; this.participant = participant; } }

export const __controller = {
	autonomousMode: true,
	cliPaths: {},
	registeredCommands: new Map(),
	executedCommands: [],
	contentProviders: new Map(),
	createUri: (raw) => MockUri.parse(raw),
	createCts: () => new MockCancellationTokenSource(),
	resetForActivation: () => {
		__controller.registeredCommands.clear();
		__controller.executedCommands.length = 0;
		__controller.contentProviders.clear();
	},
};

export const EventEmitter = MockEventEmitter;
export const CancellationError = MockCancellationError;
export const CancellationTokenSource = MockCancellationTokenSource;
export const Uri = MockUri;
export const ThemeIcon = MockThemeIcon;
export const MarkdownString = MockMarkdownString;
export const Location = MockLocation;
export const ChatRequestTurn2 = MockChatRequestTurn2;
export const ChatResponseTurn2 = MockChatResponseTurn2;
export const ChatResponseMarkdownPart = MockChatResponseMarkdownPart;
export const ChatSessionStatus = { Completed: 1, InProgress: 2, Failed: 3 };
export const ChatSessionCustomizationType = { Skill: 1, Prompt: 2, Agent: 3, Instructions: 4, Hook: 5, Plugins: 6 };
export const env = { appRoot: ${JSON.stringify(EXTENSION_ROOT)} };
export const l10n = { t: (msg, ...args) => String(msg).replace(/\\{(\\d+)\\}/g, (_, i) => String(args[Number(i)] ?? '')) };
export const workspace = {
	workspaceFolders: [{ uri: MockUri.file(process.cwd()) }],
	getConfiguration: (section) => ({
		get: (key, defaultVal) => {
			if (section === 'aexus.ade' && key === 'autonomousMode') return __controller.autonomousMode;
			if (section === 'aexus.ade' && key === 'cliPaths') return { ...__controller.cliPaths };
			if (section === 'aexus.ade.cliPaths') return __controller.cliPaths[key] ?? defaultVal;
			return defaultVal;
		},
		inspect: () => undefined,
	}),
	onDidChangeConfiguration: () => ({ dispose() {} }),
};
export const window = {
	showWarningMessage: async () => undefined,
	showInformationMessage: async () => undefined,
	showErrorMessage: async () => undefined,
	showInputBox: async () => undefined,
	showQuickPick: async (items) => items[0],
};
export const commands = {
	registerCommand: (id, handler) => {
		__controller.registeredCommands.set(id, handler);
		return { dispose: () => { if (__controller.registeredCommands.get(id) === handler) __controller.registeredCommands.delete(id); } };
	},
	executeCommand: async (id, ...args) => {
		__controller.executedCommands.push({ id, args });
		const fn = __controller.registeredCommands.get(id);
		return fn ? await fn(...args) : undefined;
	},
};
export const chat = {
	createChatParticipant: (id, handler) => ({ id, requestHandler: handler, dispose() {} }),
	createChatSessionItemController: () => ({
		createChatSessionItem: (resource, label) => ({ resource, label, description: '', metadata: {} }),
		createChatSessionInputState: (groups) => ({ groups, sessionResource: undefined, onDidDispose: () => ({ dispose() {} }), dispose() {} }),
		items: { add() {}, delete() {}, replace() {} },
		dispose() {},
	}),
	registerChatSessionContentProvider: (scheme, provider) => {
		__controller.contentProviders.set(scheme, provider);
		return { dispose: () => { __controller.contentProviders.delete(scheme); } };
	},
};
`, 'utf8');

			const outPath = path.join(tmpDir, 'runtime-bundle.mjs');
			await esbuild.build({
				stdin: {
					contents: `
						export { __controller as vscodeMock } from 'vscode';
						export { activate as activateExtension } from './src/extension.ts';
						export { AntigravityRuntime, DshRuntime } from './src/acp.ts';
						export { CodexRuntime } from './src/codex.ts';
						export { ClaudeRuntime } from './src/claude.ts';
					`,
					resolveDir: EXTENSION_ROOT,
					loader: 'ts',
				},
				define: { __dirname: JSON.stringify(path.join(EXTENSION_ROOT, 'dist')) },
				bundle: true,
				platform: 'node',
				format: 'esm',
				outfile: outPath,
				plugins: [{
					name: 'mock-vscode',
					setup(build) {
						build.onResolve({ filter: /^vscode$/ }, () => ({ path: vscodeShimPath }));
					},
				}],
			});
			return await import(pathToFileURL(outPath).href) as RuntimeTestBundle;
		})();
	}
	return cachedBundle;
}

describe('Runtime execution safety clamping & IDE Chat auto-clamp integration', () => {
	test('AntigravityRuntime clamps gemini-4-carbon + xhigh -> gemini-4-carbon-high and skips thought_level on orchestrator', async () => {
		const bundle = await loadRuntimeBundle();
		const dir = createTempDir('aexus-agy-clamp-');
		const logPath = path.join(dir, 'acp-log.jsonl');
		const fakeAgy = createExecutableNodeScript(dir, 'agy', `
const fs = require('node:fs');
const readline = require('node:readline');
if (process.argv[2] === 'models') {
	process.stdout.write([
		'gemini-4-carbon-low\\tGemini 4 Carbon (Low)',
		'gemini-4-carbon-medium\\tGemini 4 Carbon (Medium)',
		'gemini-4-carbon-high\\tGemini 4 Carbon (High)',
		'gemini-4-neon-low\\tGemini 4 Neon (Low)',
		'gemini-4-neon-medium\\tGemini 4 Neon (Medium)',
		'gemini-4-neon-high\\tGemini 4 Neon (High)',
		'gemini-4-neon-xhigh\\tGemini 4 Neon (Extra High)',
		'gpt-oss-120b-medium\\tGPT OSS 120B (Medium)',
		'gemini-pro-orchestrator\\tGemini Pro Orchestrator',
	].join('\\n') + '\\n');
	process.exit(0);
}
const log = (entry) => fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify(entry) + '\\n');
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
	if (!line.trim()) return;
	const msg = JSON.parse(line);
	log(msg);
	if (msg.method === 'initialize') {
		send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: false } } });
	} else if (msg.method === 'session/new') {
		send({
			jsonrpc: '2.0',
			id: msg.id,
			result: {
				sessionId: 'agy-sess-1',
				configOptions: [
					{
						id: 'model',
						currentValue: 'gemini-4-carbon-medium',
						options: [
							{ value: 'gemini-4-carbon-low', name: 'Gemini 4 Carbon (Low)' },
							{ value: 'gemini-4-carbon-medium', name: 'Gemini 4 Carbon (Medium)' },
							{ value: 'gemini-4-carbon-high', name: 'Gemini 4 Carbon (High)' },
							{ value: 'gemini-4-neon-xhigh', name: 'Gemini 4 Neon (Extra High)' },
							{ value: 'gpt-oss-120b-medium', name: 'GPT OSS 120B (Medium)' },
							{ value: 'gemini-pro-orchestrator', name: 'Gemini Pro Orchestrator' },
						],
					},
					{
						id: 'thought_level',
						currentValue: 'medium',
						options: [
							{ value: 'low', name: 'Low' },
							{ value: 'medium', name: 'Medium' },
							{ value: 'high', name: 'High' },
							{ value: 'xhigh', name: 'Extra High' },
						],
					},
				],
			},
		});
	} else if (msg.method === 'session/load' || msg.method === 'session/set_config_option' || msg.method === 'session/set_mode') {
		send({ jsonrpc: '2.0', id: msg.id, result: {} });
	} else if (msg.method === 'session/prompt') {
		send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } } } });
		send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
	}
});
`);

		const runtime = new bundle.AntigravityRuntime(fakeAgy);
		const cts = bundle.vscodeMock.createCts();
		const stream = { markdown: () => { }, progress: () => { }, thinkingProgress: () => { }, push: () => { } };
		try {
			const caps = await runtime.getRuntimeCapabilities(dir);
			assert.deepStrictEqual(caps.thinkingLevelsByModel?.['gemini-4-carbon'], ['low', 'medium', 'high']);
			assert.deepStrictEqual(caps.thinkingLevelsByModel?.['gemini-4-neon'], ['low', 'medium', 'high', 'xhigh']);
			assert.deepStrictEqual(caps.thinkingLevelsByModel?.['gpt-oss-120b'], ['medium']);
			assert.deepStrictEqual(caps.thinkingLevelsByModel?.['gemini-pro-orchestrator'], []);

			const session = { id: 'agy-sess-1', cwd: dir, label: 'Test', created: Date.now(), updated: Date.now(), provisional: true };
			await runtime.send(session, 'hello', stream, cts.token, { model: 'gemini-4-carbon', thinking: 'xhigh' });
			await runtime.send(session, 'hello2', stream, cts.token, { model: 'gemini-pro-orchestrator', thinking: 'high' });

			const entries = fs.readFileSync(logPath, 'utf8').trim().split('\n').map(l => JSON.parse(l) as { method?: string; params?: Record<string, unknown> });
			const setConfigCalls = entries.filter(e => e.method === 'session/set_config_option').map(e => e.params);

			// First turn: gemini-4-carbon + xhigh MUST be clamped to gemini-4-carbon-high and thought_level=high
			assert.ok(setConfigCalls.some(p => p?.configId === 'model' && p?.value === 'gemini-4-carbon-high'));
			assert.equal(setConfigCalls.some(p => p?.value === 'gemini-4-carbon-xhigh'), false, 'must NEVER send nonexistent gemini-4-carbon-xhigh');
			assert.ok(setConfigCalls.some(p => p?.configId === 'thought_level' && p?.value === 'high'));
			assert.equal(setConfigCalls.some(p => p?.configId === 'thought_level' && p?.value === 'xhigh'), false, 'must NEVER send unsupported thought_level=xhigh');

			// Second turn: gemini-pro-orchestrator has no configurable thinking -> only 1 thought_level call total (from first turn)
			assert.ok(setConfigCalls.some(p => p?.configId === 'model' && p?.value === 'gemini-pro-orchestrator'));
			const thoughtCalls = setConfigCalls.filter(p => p?.configId === 'thought_level');
			assert.equal(thoughtCalls.length, 1, 'must NOT send thought_level for fixed-profile gemini-pro-orchestrator');
		} finally {
			cts.dispose();
			runtime.dispose();
		}
	});

	test('DshRuntime skips reasoning_effort on deepseek-chat and clamps xhigh -> high on deepseek-reasoner', async () => {
		const bundle = await loadRuntimeBundle();
		const dir = createTempDir('aexus-dsh-clamp-');
		const logPath = path.join(dir, 'dsh-log.jsonl');
		const fakeDsh = createExecutableNodeScript(dir, 'dsh', `
const fs = require('node:fs');
const readline = require('node:readline');
const log = (entry) => fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify(entry) + '\\n');
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
	if (!line.trim()) return;
	const msg = JSON.parse(line);
	log(msg);
	if (msg.method === 'initialize') {
		send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: false } } });
	} else if (msg.method === 'session/new') {
		send({
			jsonrpc: '2.0',
			id: msg.id,
			result: {
				sessionId: 'dsh-sess-1',
				configOptions: [
					{
						id: 'model',
						currentValue: '["deepseek-official","deepseek-chat"]',
						options: [
							{ value: '["deepseek-official","deepseek-chat"]', name: 'DeepSeek Chat' },
							{ value: '["deepseek-official","deepseek-reasoner"]', name: 'DeepSeek Reasoner' },
						],
					},
					{
						id: 'reasoning_effort',
						currentValue: 'high',
						options: [
							{ value: 'off', name: 'Off' },
							{ value: 'low', name: 'Low' },
							{ value: 'high', name: 'High' },
							{ value: 'max', name: 'Max' },
						],
					},
				],
			},
		});
	} else if (msg.method === 'session/set_config_option' || msg.method === 'session/set_mode') {
		send({ jsonrpc: '2.0', id: msg.id, result: {} });
	} else if (msg.method === 'session/prompt') {
		send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } } } });
		send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
	}
});
`);

		const runtime = new bundle.DshRuntime(fakeDsh);
		const cts = bundle.vscodeMock.createCts();
		const stream = { markdown: () => { }, progress: () => { }, thinkingProgress: () => { }, push: () => { } };
		try {
			const session = { id: 'dsh-sess-1', cwd: dir, label: 'DSH', created: Date.now(), updated: Date.now(), provisional: true };
			await runtime.send(session, 'turn1', stream, cts.token, { model: 'deepseek-chat', thinking: 'high' });
			await runtime.send(session, 'turn2', stream, cts.token, { model: 'deepseek-reasoner', thinking: 'xhigh' });

			const entries = fs.readFileSync(logPath, 'utf8').trim().split('\n').map(l => JSON.parse(l) as { method?: string; params?: Record<string, unknown> });
			const effortCalls = entries.filter(e => e.method === 'session/set_config_option' && e.params?.configId === 'reasoning_effort').map(e => e.params);
			assert.equal(effortCalls.length, 1, 'deepseek-chat must NOT send reasoning_effort; only deepseek-reasoner sends it');
			assert.equal(effortCalls[0]?.value, 'high', 'deepseek-reasoner xhigh must clamp to high');
		} finally {
			cts.dispose();
			runtime.dispose();
		}
	});

	test('Codex steers the existing thread and turn without interrupting or starting another turn', async () => {
		const bundle = await loadRuntimeBundle();
		const dir = createTempDir('aexus-codex-steer-');
		const logPath = path.join(dir, 'calls.jsonl');
		const executable = createExecutableNodeScript(dir, 'codex', `
const send = obj => process.stdout.write(JSON.stringify(obj) + '\\n');
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
	const { id, method, params } = JSON.parse(line);
	const reply = result => send({ id, result });
	if (method.startsWith('turn/')) require('node:fs').appendFileSync(${JSON.stringify(logPath)}, line + '\\n');
	if (method === 'initialize') reply({ codexHome: process.cwd() });
	else if (method === 'thread/start') reply({ thread: { id: 'active-thread', cwd: params.cwd } });
	else if (method === 'turn/start') reply({ turn: { id: 'active-turn', status: 'inProgress', items: [] } });
	else if (method === 'turn/steer') {
		reply({ turnId: 'active-turn' });
		send({ method: 'turn/completed', params: { threadId: 'active-thread', turn: { id: 'active-turn', status: 'completed', items: [] } } });
	} else if (id !== undefined) reply({ data: [] });
});
`);
		const runtime = new bundle.CodexRuntime(executable);
		const cts = bundle.vscodeMock.createCts();
		const session = { id: 'pending', cwd: dir, label: 'Codex', created: Date.now(), updated: Date.now(), provisional: true, unmaterialized: true };
		try {
			let steering: Promise<void> | undefined;
			await runtime.send(session, 'first', { markdown() { }, progress() { } }, cts.token, {
				onSteerReady: (send: (message: string, attachments: unknown[]) => Promise<void>) => {
					steering = send('clarification', [{ kind: 'image', filePath: '/fixture.png' }]);
				},
			});
			await steering;
			const calls = fs.readFileSync(logPath, 'utf8').trim().split('\n').map(line => JSON.parse(line));
			assert.deepEqual(calls.map(c => c.method), ['turn/start', 'turn/steer']);
			assert.deepEqual(calls[1].params, {
				threadId: 'active-thread', expectedTurnId: 'active-turn',
				input: [{ type: 'text', text: 'clarification', text_elements: [] }, { type: 'localImage', path: '/fixture.png' }],
			});
		} finally {
			runtime.dispose();
		}
	});

	test('CodexRuntime clamps unsupported effort from model/list BEFORE calling turn/start', async () => {
		const bundle = await loadRuntimeBundle();
		const dir = createTempDir('aexus-codex-clamp-');
		const logPath = path.join(dir, 'codex-log.jsonl');
		const fakeCodex = createExecutableNodeScript(dir, 'codex', `
const fs = require('node:fs');
const readline = require('node:readline');
const log = (entry) => fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify(entry) + '\\n');
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
	if (!line.trim()) return;
	const msg = JSON.parse(line);
	log(msg);
	if (msg.method === 'initialize') {
		send({ jsonrpc: '2.0', id: msg.id, result: {} });
	} else if (msg.method === 'model/list') {
		send({
			jsonrpc: '2.0',
			id: msg.id,
			result: {
				data: [
					{ id: 'gpt-6-luna', displayName: 'GPT-6 Luna', isDefault: true, supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'medium' }, { reasoningEffort: 'high' }, { reasoningEffort: 'xhigh' }, { reasoningEffort: 'max' }] },
					{ id: 'gpt-4o', displayName: 'GPT-4o', supportedReasoningEfforts: [] },
				],
			},
		});
	} else if (msg.method === 'skills/list') {
		send({ jsonrpc: '2.0', id: msg.id, result: { data: [] } });
	} else if (msg.method === 'thread/start') {
		send({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: 'codex-thread-1', cwd: msg.params.cwd } } });
	} else if (msg.method === 'turn/start') {
		const turnId = 'turn-' + Date.now();
		send({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: turnId, status: 'inProgress', items: [] } } });
		send({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: msg.params.threadId, turn: { id: turnId, status: 'completed', items: [{ type: 'agentMessage', text: 'done' }] } } });
	}
});
`);

		const runtime = new bundle.CodexRuntime(fakeCodex);
		const cts = bundle.vscodeMock.createCts();
		const stream = { markdown: () => { }, progress: () => { }, thinkingProgress: () => { }, push: () => { } };
		try {
			const caps = await runtime.getRuntimeCapabilities(dir);
			assert.deepStrictEqual(caps.thinkingLevelsByModel?.['gpt-6-luna'], ['low', 'medium', 'high', 'xhigh', 'max']);
			assert.deepStrictEqual(caps.thinkingLevelsByModel?.['gpt-4o'], []);

			const session: Record<string, unknown> = { id: 'pending', cwd: dir, label: 'Codex', created: Date.now(), updated: Date.now(), provisional: true, unmaterialized: true };
			await runtime.send(session, 'hi luna', stream, cts.token, { model: 'gpt-6-luna', thinking: 'ultra' });
			await runtime.send(session, 'hi 4o', stream, cts.token, { model: 'gpt-4o', thinking: 'high' });

			const entries = fs.readFileSync(logPath, 'utf8').trim().split('\n').map(l => JSON.parse(l) as { method?: string; params?: Record<string, unknown> });
			const turns = entries.filter(e => e.method === 'turn/start').map(e => e.params);
			assert.equal(turns.length, 2);
			assert.equal(turns[0]?.model, 'gpt-6-luna');
			assert.equal(turns[0]?.effort, 'max', 'ultra must clamp to max for gpt-6-luna');
			assert.equal(turns[1]?.model, 'gpt-4o');
			assert.equal(turns[1]?.effort, undefined, 'gpt-4o must omit effort');
		} finally {
			cts.dispose();
			runtime.dispose();
		}
	});

	test('ClaudeRuntime clamps --effort and MAX_THINKING_TOKENS per model before spawning CLI', async () => {
		const bundle = await loadRuntimeBundle();
		const dir = createTempDir('aexus-claude-clamp-');
		const logPath = path.join(dir, 'claude-calls.jsonl');
		const fakeClaude = createExecutableNodeScript(dir, 'claude', `
const fs = require('node:fs');
fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({
	argv: process.argv.slice(2),
	MAX_THINKING_TOKENS: process.env.MAX_THINKING_TOKENS ?? null,
}) + '\\n');
process.stdin.resume();
process.stdin.on('data', () => {
	process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', result: 'ok' }) + '\\n');
	process.exit(0);
});
`);

		const runtime = new bundle.ClaudeRuntime(fakeClaude);
		const cts = bundle.vscodeMock.createCts();
		const stream = { markdown: () => { }, progress: () => { }, thinkingProgress: () => { }, push: () => { } };
		try {
			await runtime.send(
				{ id: 'c-haiku-1', cwd: dir, label: 'Haiku', created: Date.now(), updated: Date.now(), provisional: true },
				'hello',
				stream,
				cts.token,
				{ model: 'claude-haiku-4-5', thinking: 'max' },
			);
			await runtime.send(
				{ id: 'c-chat-1', cwd: dir, label: 'DeepSeek Chat', created: Date.now(), updated: Date.now(), provisional: true },
				'hello',
				stream,
				cts.token,
				{ model: 'deepseek-chat', thinking: 'high' },
			);

			const calls = fs.readFileSync(logPath, 'utf8').trim().split('\n').map(l => JSON.parse(l) as { argv: string[]; MAX_THINKING_TOKENS: string | null });
			assert.equal(calls.length, 2);
			const haikuEffortIdx = calls[0].argv.indexOf('--effort');
			assert.ok(haikuEffortIdx >= 0);
			assert.equal(calls[0].argv[haikuEffortIdx + 1], 'high', 'Haiku max must clamp to --effort high');
			assert.equal(calls[0].MAX_THINKING_TOKENS, '31999');

			assert.equal(calls[1].argv.includes('--effort'), false, 'deepseek-chat must omit --effort');
			assert.equal(calls[1].MAX_THINKING_TOKENS, null, 'deepseek-chat must omit MAX_THINKING_TOKENS');
		} finally {
			cts.dispose();
			runtime.dispose();
		}
	});

	test('IDE Chat model switch auto-clamps thinking level and refreshes the standalone conversation', async () => {
		const bundle = await loadRuntimeBundle();
		const dir = createTempDir('aexus-ext-autoclamp-');
		const fakeAgy = createExecutableNodeScript(dir, 'agy', `
if (process.argv[2] === 'models') {
	process.stdout.write([
		'gemini-4-neon-low\\tGemini 4 Neon (Low)',
		'gemini-4-neon-medium\\tGemini 4 Neon (Medium)',
		'gemini-4-neon-high\\tGemini 4 Neon (High)',
		'gemini-4-neon-xhigh\\tGemini 4 Neon (Extra High)',
		'gemini-4-carbon-low\\tGemini 4 Carbon (Low)',
		'gemini-4-carbon-medium\\tGemini 4 Carbon (Medium)',
		'gemini-4-carbon-high\\tGemini 4 Carbon (High)',
		'gemini-pro-orchestrator\\tGemini Pro Orchestrator',
	].join('\\n') + '\\n');
	process.exit(0);
}
process.exit(0);
`);

		bundle.vscodeMock.resetForActivation();
		bundle.vscodeMock.cliPaths = { antigravity: fakeAgy };

		const storage = new Map<string, unknown>();
		const preSeededSessionId = 'model-preference-session';
		storage.set('nativeSessions', {
			[`antigravity:${preSeededSessionId}`]: {
				id: preSeededSessionId,
				resourceId: preSeededSessionId,
				engine: 'antigravity',
				cwd: dir,
				label: 'Antigravity Session',
				created: Date.now(),
				updated: Date.now(),
				provisional: true,
				sessionConfig: { model: 'gemini-4-neon', thinking: 'xhigh' },
			},
		});
		const agyCatalog = parseAgyModelsWithEfforts([
			'gemini-4-neon-low\tGemini 4 Neon (Low)',
			'gemini-4-neon-medium\tGemini 4 Neon (Medium)',
			'gemini-4-neon-high\tGemini 4 Neon (High)',
			'gemini-4-neon-xhigh\tGemini 4 Neon (Extra High)',
			'gemini-4-carbon-low\tGemini 4 Carbon (Low)',
			'gemini-4-carbon-medium\tGemini 4 Carbon (Medium)',
			'gemini-4-carbon-high\tGemini 4 Carbon (High)',
			'gemini-pro-orchestrator\tGemini Pro Orchestrator',
		].join('\n'));
		storage.set('runtimeCapsCache', {
			antigravity: {
				defaultModel: 'gemini-4-neon',
				models: agyCatalog.models,
				thinkingLevelsByModel: agyCatalog.thinkingLevelsByModel,
				updatedAt: Date.now(),
			},
		});

		const subscriptions: Array<{ dispose(): void }> = [];
		const mockContext = {
			extensionPath: EXTENSION_ROOT,
			subscriptions,
			globalState: {
				get: <T>(k: string, defaultVal?: T): T => (storage.has(k) ? (storage.get(k) as T) : (defaultVal as T)),
				update: async (k: string, v: unknown) => { storage.set(k, v); },
			},
			workspaceState: {
				get: <T>(k: string, defaultVal?: T): T => (storage.has(`ws:${k}`) ? (storage.get(`ws:${k}`) as T) : (defaultVal as T)),
				update: async (k: string, v: unknown) => { storage.set(`ws:${k}`, v); },
			},
			extensionUri: bundle.vscodeMock.createUri(`file://${EXTENSION_ROOT}`),
			asAbsolutePath: (p: string) => path.join(EXTENSION_ROOT, p),
		};

		await bundle.activateExtension(mockContext);
		const provider = bundle.vscodeMock.contentProviders.get('aexus-antigravity');
		assert.ok(provider, 'expected aexus-antigravity chat session content provider');

		const optionChangeEvents: Array<{ resource: string; updates: ReadonlyArray<{ optionId: string; value: unknown }> }> = [];
		provider.onDidChangeChatSessionOptions?.((e) => {
			optionChangeEvents.push({ resource: e.resource.toString(), updates: e.updates });
		});

		const sessionUri = bundle.vscodeMock.createUri(`aexus-antigravity:/${preSeededSessionId}`);
		const cts = bundle.vscodeMock.createCts();
		try {
			// Initial state: gemini-4-neon with xhigh
			const initialSession = await provider.provideChatSessionContent(sessionUri, cts.token);
			const initialThinking = initialSession.options?.thinking;
			assert.equal(typeof initialThinking === 'string' ? initialThinking : initialThinking?.id, 'xhigh');

			// Switch model in UI picker from gemini-4-neon -> gemini-4-carbon
			assert.ok(provider.provideHandleOptionsChange, 'expected provideHandleOptionsChange');
			await provider.provideHandleOptionsChange(sessionUri, [{ optionId: 'model', value: 'gemini-4-carbon' }], cts.token);

			// Verify optionChangeEvent fired with clamped thinking = 'high'
			const lastEvent = optionChangeEvents.at(-1);
			assert.ok(lastEvent, 'expected onDidChangeChatSessionOptions to fire when model switch clamps thinking');
			const thinkingUpdate = lastEvent.updates.find(u => u.optionId === 'thinking');
			const updatedThinkingId = typeof thinkingUpdate?.value === 'string'
				? thinkingUpdate.value
				: (thinkingUpdate?.value as { id?: string } | undefined)?.id;
			assert.equal(updatedThinkingId, 'high', 'switching gemini-4-neon (xhigh) -> gemini-4-carbon MUST auto-clamp thinking to high');

			// The lower maximum is local to Carbon. Switching back must recover
			// the choice for Neon, even after editing Carbon's own preference.
			await provider.provideHandleOptionsChange(sessionUri, [{ optionId: 'thinking', value: 'low' }], cts.token);
			for (const [model, expected] of [['gemini-4-neon', 'xhigh'], ['gemini-4-carbon', 'low']]) {
				await provider.provideHandleOptionsChange(sessionUri, [{ optionId: 'model', value: model }], cts.token);
				const reopened = await provider.provideChatSessionContent(sessionUri, cts.token);
				const thinking = reopened.options?.thinking;
				assert.equal(typeof thinking === 'string' ? thinking : thinking?.id, expected);
				reopened.dispose();
			}

			// Switch model to fixed-profile gemini-pro-orchestrator -> thinking auto-clamps to 'default'
			await provider.provideHandleOptionsChange(sessionUri, [{ optionId: 'model', value: 'gemini-pro-orchestrator' }], cts.token);

			const fixedSession = await provider.provideChatSessionContent(sessionUri, cts.token);
			const fixedThinking = fixedSession.options?.thinking;
			assert.equal(typeof fixedThinking === 'string' ? fixedThinking : fixedThinking?.id, 'default');
			fixedSession.dispose();

			// Running /thinking high on fixed-profile model reports fixed reasoning profile
			const mdChunks: string[] = [];
			const reloaded = await provider.provideChatSessionContent(sessionUri, cts.token);
			await reloaded.requestHandler?.(
				{ prompt: 'high', command: 'thinking', references: [] },
				{},
				{ markdown: (v: unknown) => mdChunks.push(String(v)), progress: () => { }, thinkingProgress: () => { }, push: () => { } },
				cts.token,
			);
			assert.match(mdChunks.join('\n'), /fixed reasoning profile/i);
			reloaded.dispose();
			initialSession.dispose();
		} finally {
			cts.dispose();
			for (const d of subscriptions) {
				try { d.dispose(); } catch { /* ignore */ }
			}
		}
	});
});
