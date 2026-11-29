/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { spawn } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import { Event } from '../../../../base/common/event.js';
import * as path from '../../../../base/common/path.js';
import { isWindows } from '../../../../base/common/platform.js';
import { URI } from '../../../../base/common/uri.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../base/test/common/utils.js';
import { IAdeCloudHost, IAdeCloudHostBackendService } from '../../common/adeCloudHosts.js';
import { AdeControlCenterChannel, AdeControlCenterChannelClient } from '../../common/adeControlCenterIpc.js';
import {
	ADE_EFFORT_LEVELS,
	clampEffortForModel,
	isAdeEffortLevel,
	resolveSupportedEffortsForModel,
} from '../../common/adeModels.js';
import { AdeControlCenterService } from '../../node/adeControlCenterService.js';
import {
	AdeEngineProbeService,
	foldAntigravityTierSuffix,
	parseAntigravityCatalogFromSources,
	parseAntigravityModelsFromSources,
	parseClaudeModelsFromSettings,
	parseClineCatalogFromSources,
	parseClineModelsFromSources,
	parseCodexModelsFromSources,
	parseDshCatalogFromSources,
	parseDshModelsFromSources,
	parseKiloCatalogFromSources,
	parseKiloModelsFromSources,
	parseOpenCodeCatalogFromSources,
	parseOpenCodeModelsFromSources,
	parsePiCatalogFromSources,
	parsePiModelsFromSources,
} from '../../node/adeEngineProbeService.js';

function execLocalSh(script: string, envHome: string): Promise<{ readonly exitCode: number; readonly outputTail: string }> {
	return new Promise((resolve, reject) => {
		const child = spawn('/bin/sh', ['-c', script], {
			stdio: ['ignore', 'pipe', 'pipe'],
			env: { ...process.env, HOME: envHome },
		});
		child.stdout.setEncoding('utf8');
		child.stderr.setEncoding('utf8');
		let out = '';
		child.stdout.on('data', (c: string) => { out += c; });
		child.stderr.on('data', (c: string) => { out += c; });
		child.once('error', reject);
		child.once('close', code => resolve({ exitCode: code ?? 1, outputTail: out }));
	});
}

suite('Track B1: AdeEngineProbeService Real 8-Engine Model & Effort Probing, Singleflight Cache & Pure Dynamic Vendor Catalog', function () {
	ensureNoDisposablesAreLeakedInTestSuite();

	let tempDir: string;

	setup(async () => {
		const baseTmp = isWindows ? os.tmpdir() : '/tmp';
		tempDir = await fs.promises.mkdtemp(path.join(baseTmp, 'ade-probe-b1-'));
	});

	teardown(async () => {
		if (tempDir) {
			await fs.promises.rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
		}
	});

	test('1. collectLocalBinSearchDirs orders nvm descending, includes ~/.gemini/bin & App dsh, prepends env.PATH, and injects http.proxy when unset', async () => {
		const fakeHome = path.join(tempDir, 'home-bins');
		await fs.promises.mkdir(path.join(fakeHome, '.nvm', 'versions', 'node', 'v20.11.0', 'bin'), { recursive: true });
		await fs.promises.mkdir(path.join(fakeHome, '.nvm', 'versions', 'node', 'v24.2.0', 'bin'), { recursive: true });
		await fs.promises.mkdir(path.join(fakeHome, '.nvm', 'versions', 'node', 'v22.9.1', 'bin'), { recursive: true });
		await fs.promises.mkdir(path.join(fakeHome, '.aexus-code'), { recursive: true });
		await fs.promises.writeFile(
			path.join(fakeHome, '.aexus-code', 'settings.json'),
			'// JSONC comment\n{\n  "http.proxy": "http://127.0.0.1:7890",\n}\n',
			'utf8',
		);

		const prober = new AdeEngineProbeService({ homedir: fakeHome });
		const dirs = await prober.collectLocalBinSearchDirs();

		assert.strictEqual(dirs.includes(path.join(fakeHome, '.gemini', 'bin')), true);
		assert.strictEqual(dirs.includes(path.join(fakeHome, '.local', 'node-current', 'bin')), true);
		assert.strictEqual(dirs.includes(path.join(fakeHome, '.bun', 'bin')), true);
		assert.strictEqual(dirs.includes(path.join(fakeHome, '.volta', 'bin')), true);
		assert.strictEqual(dirs.includes(path.join(fakeHome, '.npm-global', 'bin')), true);
		if (!isWindows) {
			assert.strictEqual(dirs.includes('/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin'), true);
		}

		const idx24 = dirs.indexOf(path.join(fakeHome, '.nvm', 'versions', 'node', 'v24.2.0', 'bin'));
		const idx22 = dirs.indexOf(path.join(fakeHome, '.nvm', 'versions', 'node', 'v22.9.1', 'bin'));
		const idx20 = dirs.indexOf(path.join(fakeHome, '.nvm', 'versions', 'node', 'v20.11.0', 'bin'));
		assert.strictEqual(idx24 >= 0 && idx24 < idx22 && idx22 < idx20, true, 'nvm node bin directories must be sorted in descending semver order');

		const savedHttp = process.env.HTTP_PROXY;
		const savedHttps = process.env.HTTPS_PROXY;
		const savedAll = process.env.ALL_PROXY;
		const savedLowerHttp = process.env.http_proxy;
		const savedLowerHttps = process.env.https_proxy;
		const savedLowerAll = process.env.all_proxy;
		const savedNoProxy = process.env.NO_PROXY;
		const savedLowerNoProxy = process.env.no_proxy;
		try {
			delete process.env.HTTP_PROXY;
			delete process.env.HTTPS_PROXY;
			delete process.env.ALL_PROXY;
			delete process.env.http_proxy;
			delete process.env.https_proxy;
			delete process.env.all_proxy;
			delete process.env.NO_PROXY;
			delete process.env.no_proxy;

			const subEnv = await prober.buildSubprocessEnv();
			const pathVal = subEnv.PATH ?? subEnv.Path ?? '';
			assert.strictEqual(pathVal.startsWith(path.join(fakeHome, '.gemini', 'bin')), true);
			assert.strictEqual(subEnv.HTTP_PROXY, 'http://127.0.0.1:7890');
			assert.strictEqual(subEnv.HTTPS_PROXY, 'http://127.0.0.1:7890');
			assert.strictEqual(subEnv.ALL_PROXY, 'http://127.0.0.1:7890');
			assert.strictEqual(subEnv.NO_PROXY, '127.0.0.1,localhost,::1');
			assert.strictEqual(subEnv.no_proxy, '127.0.0.1,localhost,::1');

			process.env.NO_PROXY = '10.0.0.0/8, LocalHost ';
			process.env.no_proxy = '::1,corp.internal';
			const mergedEnv = await prober.buildSubprocessEnv();
			assert.strictEqual(mergedEnv.NO_PROXY, '10.0.0.0/8,LocalHost,::1,corp.internal,127.0.0.1');
			assert.strictEqual(mergedEnv.no_proxy, '10.0.0.0/8,LocalHost,::1,corp.internal,127.0.0.1');
		} finally {
			if (savedHttp !== undefined) { process.env.HTTP_PROXY = savedHttp; } else { delete process.env.HTTP_PROXY; }
			if (savedHttps !== undefined) { process.env.HTTPS_PROXY = savedHttps; } else { delete process.env.HTTPS_PROXY; }
			if (savedAll !== undefined) { process.env.ALL_PROXY = savedAll; } else { delete process.env.ALL_PROXY; }
			if (savedLowerHttp !== undefined) { process.env.http_proxy = savedLowerHttp; } else { delete process.env.http_proxy; }
			if (savedLowerHttps !== undefined) { process.env.https_proxy = savedLowerHttps; } else { delete process.env.https_proxy; }
			if (savedLowerAll !== undefined) { process.env.all_proxy = savedLowerAll; } else { delete process.env.all_proxy; }
			if (savedNoProxy !== undefined) { process.env.NO_PROXY = savedNoProxy; } else { delete process.env.NO_PROXY; }
			if (savedLowerNoProxy !== undefined) { process.env.no_proxy = savedLowerNoProxy; } else { delete process.env.no_proxy; }
		}
	});

	test('2. Claude replaceBuiltInOptions === true strictly excludes claude-sonnet-4-6 & built-ins while promoting top-level model first', () => {
		const customJsonc = `
		{
			// Custom proxy gateway config with trailing commas
			"model": "deepseek-flash[1m]",
			"env": {
				"ANTHROPIC_DEFAULT_HAIKU_MODEL": "deepseek-flash",
				"ANTHROPIC_DEFAULT_SONNET_MODEL": "deepseek-flash[1m]",
				"ANTHROPIC_DEFAULT_OPUS_MODEL": "deepseek-flash[1m]",
				"ANTHROPIC_DEFAULT_FABLE_MODEL": "deepseek-flash[1m]",
				"ANTHROPIC_CUSTOM_MODEL_OPTION": "Qwen3.8-Flash-Next-Uncensored-Q5_K_M",
			},
			"modelPicker": {
				"replaceBuiltInOptions": true,
				"options": [
					{ "model": "gpt-6.1-sol", "label": "GPT-6.1 Sol" },
					{ "value": "deepseek-v4-pro[1m]", "label": "DeepSeek Pro" },
					{ "model": "deepseek-flash[1m]", "label": "DeepSeek Flash" },
				],
			},
			"modelSettings": {
				"deepseek-flash": { "effortLevel": "medium" },
				"deepseek-v4-pro": { "effortLevel": "high" },
			},
		}`;
		const replaced = parseClaudeModelsFromSettings(customJsonc);
		assert.strictEqual(replaced.replaceBuiltInOptions, true);
		assert.strictEqual(replaced.models[0], 'deepseek-flash[1m]');
		assert.strictEqual(replaced.models.includes('claude-sonnet-4-6'), false, 'Must NEVER mix claude-sonnet-4-6 when replaceBuiltInOptions === true');
		assert.strictEqual(replaced.models.includes('sonnet'), false);
		assert.strictEqual(replaced.models.includes('gpt-6.1-sol'), true);
		assert.strictEqual(replaced.models.includes('deepseek-v4-pro[1m]'), true);
		assert.strictEqual(replaced.models.includes('Qwen3.8-Flash-Next-Uncensored-Q5_K_M'), true);

		const additive = parseClaudeModelsFromSettings(JSON.stringify({
			model: 'custom-gateway-sonnet',
			modelPicker: { replaceBuiltInOptions: false, options: [{ value: 'custom-gateway-sonnet' }] },
		}));
		assert.strictEqual(additive.models[0], 'custom-gateway-sonnet');
		assert.strictEqual(additive.models.includes('claude-sonnet-4-6'), true);
		assert.strictEqual(additive.models.includes('opus'), true);
	});

	test('3. Codex, Kilo, OpenCode, Pi (models.json + models-store.json), Antigravity, DSH & Cline parsers extract real models and exact effort sets', () => {
		const codexRes = parseCodexModelsFromSources({
			configToml: `model = "gpt-6-luna"\nmodel_reasoning_effort = "high"\n\n[profiles.fast]\nmodel = "gpt-5.5"\n`,
			modelsCacheJson: JSON.stringify({
				models: [
					{ slug: 'gpt-reserve', visibility: 'hide' },
					{ slug: 'gpt-6-luna', visibility: 'list', supported_reasoning_levels: [{ effort: 'xhigh' }] },
				],
			}),
			appServerListData: [
				{ id: 'gpt-6.1-sol', hidden: false, supportedReasoningEfforts: [{ reasoningEffort: 'ultra' }] },
				{ id: 'codex-auto-review', hidden: true },
			],
		});
		assert.deepStrictEqual(codexRes.models, ['gpt-6-luna', 'gpt-6.1-sol', 'gpt-5.5']);
		assert.strictEqual(codexRes.models.includes('gpt-reserve'), false);
		assert.strictEqual(codexRes.models.includes('codex-auto-review'), false);
		assert.deepStrictEqual(codexRes.efforts, ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
		assert.strictEqual(codexRes.defaultEffort, 'high');

		const kiloModels = parseKiloModelsFromSources(
			[`{ "model": "deepseek-official/deepseek-flash", "provider": { "deepseek-official": { "models": { "deepseek-v4-pro": {} } } } }`],
			'\x1b[32mdeepseek-official/deepseek-v4-pro\x1b[0m\ndeepseek-official/deepseek-flash\n',
		);
		assert.deepStrictEqual(kiloModels, ['deepseek-official/deepseek-flash', 'deepseek-official/deepseek-v4-pro']);

		const ocModels = parseOpenCodeModelsFromSources(
			[`{ "model": "group-openai/gpt-6", "small_model": "group-openai/gpt-5.6-luna" }`],
			'group-openai/gpt-5.2\ngroup-openai/gpt-6\n',
		);
		assert.strictEqual(ocModels[0], 'group-openai/gpt-6');
		assert.strictEqual(ocModels.includes('group-openai/gpt-5.6-luna'), true);

		const piModels = parsePiModelsFromSources({
			settingsJson: JSON.stringify({ defaultProvider: 'group-openai', defaultModel: 'gpt-6' }),
			modelsJson: JSON.stringify({ providers: { 'group-openai': { models: [{ id: 'gpt-5.2' }, { id: 'gpt-6' }] } } }),
			modelsStoreJson: JSON.stringify({
				deepseek: { models: [{ id: 'deepseek-flash' }, { id: 'deepseek-v4-pro' }] },
				anthropic: { models: [{ id: 'claude-sonnet-4-6' }] },
			}),
			listModelsCliOutput: 'provider  model  context\ngroup-openai  gpt-6.1-sol  400K\n',
		});
		assert.deepStrictEqual(piModels, [
			'group-openai/gpt-6',
			'group-openai/gpt-6.1-sol',
			'group-openai/gpt-5.2',
			'deepseek/deepseek-flash',
			'deepseek/deepseek-v4-pro',
			'anthropic/claude-sonnet-4-6',
		]);

		assert.strictEqual(foldAntigravityTierSuffix('gemini-4-neon-xhigh'), 'gemini-4-neon');
		assert.strictEqual(foldAntigravityTierSuffix('gemini-pro-orchestrator-neon'), 'gemini-pro-orchestrator-neon');
		const agyModels = parseAntigravityModelsFromSources(
			[
				'gemini-4-neon-high\tGemini 4 Neon (High)',
				'gemini-4-neon-low\tGemini 4 Neon (Low)',
				'gemini-pro-orchestrator-neon\tOrchestrator (Neon)',
				'claude-opus-5-5-high\tClaude Opus 5.5 (High)',
				'gpt-oss-120b-medium\tGPT-OSS 120B (Medium)',
			].join('\n'),
		);
		assert.deepStrictEqual(agyModels, [
			'gemini-4-neon',
			'gemini-pro-orchestrator-neon',
			'claude-opus-5-5',
			'gpt-oss-120b',
		]);

		const dshModels = parseDshModelsFromSources({
			yamlTexts: ['- id: agent-default-model\n  config:\n    provider: deepseek-official\n    model: deepseek-flash\n'],
			acpSessionNewResult: {
				configOptions: [{
					id: 'model',
					currentValue: '["deepseek-official","deepseek-v4-flash"]',
					options: [{
						group: 'deepseek-official',
						options: [
							{ value: '["deepseek-official","deepseek-v4-flash"]' },
							{ value: '["deepseek-official","deepseek-v4-pro"]' },
						],
					}],
				}],
			},
		});
		assert.deepStrictEqual(dshModels, [
			'deepseek-flash',
			'deepseek-v4-flash',
			'deepseek-v4-pro',
			'deepseek-chat',
			'deepseek-reasoner',
		]);

		const clineModels = parseClineModelsFromSources({
			globalStateJsons: [JSON.stringify({ actModeApiModelId: 'deepseek-v4-pro', actModeOpenAiModelId: 'deepseek-v4-flash' })],
			providersJson: JSON.stringify({ lastUsedProvider: 'deepseek', providers: { sapaicore: { settings: { model: 'anthropic--claude-3.5-sonnet' } } } }),
			modelsJson: JSON.stringify({ providers: { deepseek: { models: { 'deepseek-flash': { id: 'deepseek-flash' } } } } }),
		});
		assert.deepStrictEqual(clineModels, [
			'deepseek-v4-pro',
			'deepseek-v4-flash',
			'anthropic--claude-3.5-sonnet',
			'deepseek-flash',
		]);
	});

	test('4. Singleflight + 30s TTL cache coalesces concurrent remote SSH probeModels calls and enforces effort sets', async function () {
		if (isWindows) {
			this.skip();
		}
		const remoteHome = path.join(tempDir, 'remote-ssh-home');
		await fs.promises.mkdir(path.join(remoteHome, '.claude'), { recursive: true });
		await fs.promises.mkdir(path.join(remoteHome, '.pi', 'agent'), { recursive: true });
		await fs.promises.mkdir(path.join(remoteHome, '.gemini', 'bin'), { recursive: true });

		const agyStub = path.join(remoteHome, '.gemini', 'bin', 'agy');
		await fs.promises.writeFile(
			agyStub,
			'#!/bin/sh\nif [ "$1" = "models" ]; then printf "gemini-4-neon-high\\tNeon\\ngemini-4-argon-low\\tArgon\\n"; fi\n',
			{ mode: 0o755 },
		);
		await fs.promises.writeFile(
			path.join(remoteHome, '.claude', 'settings.json'),
			JSON.stringify({
				model: 'deepseek-flash[1m]',
				modelPicker: { replaceBuiltInOptions: true, options: [{ model: 'deepseek-flash[1m]' }, { model: 'gpt-6.1-sol' }] },
			}),
			'utf8',
		);
		await fs.promises.writeFile(
			path.join(remoteHome, '.pi', 'agent', 'models-store.json'),
			JSON.stringify({ deepseek: { models: [{ id: 'deepseek-flash' }] } }),
			'utf8',
		);

		let sshCalls = 0;
		const mockCloud: Partial<IAdeCloudHostBackendService> & {
			remoteExecCommand: (alias: string, opts: { command: string }) => Promise<{ exitCode: number; outputTail: string }>;
		} = {
			onDidChangeHosts: Event.None,
			listHosts: async (): Promise<IAdeCloudHost[]> => [{
				id: 'h_rem', name: 'RemoteBox', alias: 'rem-box', hostName: '10.99.0.1', port: 22,
				os: 'linux', recentDirectories: [], source: 'user', createdAt: 1, updatedAt: 1,
			}],
			remoteExecCommand: async (_alias, opts) => {
				sshCalls++;
				await new Promise<void>(r => setTimeout(r, 20));
				return execLocalSh(opts.command, remoteHome);
			},
		};

		const prober = new AdeEngineProbeService({
			cloudHostService: mockCloud as unknown as IAdeCloudHostBackendService,
			homedir: path.join(tempDir, 'local-probe-home'),
			disableSwrCache: true,
			modelCacheTtlMs: 30_000,
		});

		const remoteEngines = await prober.probeEngines('rem-box');
		assert.strictEqual(remoteEngines.includes('antigravity'), true, 'Remote ~/.gemini/bin/agy must be detected');

		sshCalls = 0;
		const [c1, c2, c3, c4] = await Promise.all([
			prober.probeModels('rem-box', 'claude'),
			prober.probeModels('10.99.0.1', 'claude'),
			prober.probeModels('rem-box', 'claude'),
			prober.probeModels('10.99.0.1', 'claude'),
		]);
		assert.strictEqual(sshCalls, 1, 'Concurrent alias/IP probeModels must coalesce via singleflight & 30s cache');
		assert.deepStrictEqual(c1.models, ['deepseek-flash[1m]', 'gpt-6.1-sol']);
		assert.deepStrictEqual(c2.models, c1.models);
		assert.deepStrictEqual(c3.models, c1.models);
		assert.deepStrictEqual(c4.models, c1.models);
		assert.deepStrictEqual(c1.efforts, ['low', 'medium', 'high', 'xhigh', 'max']);

		// Cached follow-up within 30s hits memory cache with 0 SSH calls
		await prober.probeModels('rem-box', 'claude');
		assert.strictEqual(sshCalls, 1);

		const remoteAgy = await prober.probeModels('rem-box', 'antigravity');
		assert.deepStrictEqual(remoteAgy.models, ['gemini-4-neon', 'gemini-4-argon']);
		assert.deepStrictEqual(remoteAgy.efforts, ['low', 'medium', 'high', 'xhigh']);
		assert.deepStrictEqual(remoteAgy.effortsByModel, {
			'gemini-4-neon': ['high'],
			'gemini-4-argon': ['low'],
		});

		const remotePi = await prober.probeModels('rem-box', 'pi');
		assert.deepStrictEqual(remotePi.models, ['deepseek/deepseek-flash']);
		assert.deepStrictEqual(remotePi.efforts, ['off', 'minimal', 'low', 'medium', 'high', 'xhigh']);
	});

	test('5. AdeEffortLevel covers all 10 tiers and AdeControlCenterService auto-falls back unsupported effort on engine switch', async () => {
		for (const tier of ['none', 'off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'extra-high', 'max', 'ultra']) {
			assert.strictEqual(isAdeEffortLevel(tier), true);
			assert.strictEqual((ADE_EFFORT_LEVELS as readonly string[]).includes(tier), true);
		}
		assert.strictEqual(isAdeEffortLevel('extreme'), false);

		const wsDir = path.join(tempDir, 'ws-cc');
		await fs.promises.mkdir(wsDir, { recursive: true });
		const svc = new AdeControlCenterService({
			adeHomeDir: path.join(tempDir, 'cc-home'),
			socketPath: path.join(tempDir, 'cc.sock'),
			persistIdempotencyLedger: false,
			customLocalEngineProber: async () => ['claude', 'kilo', 'opencode', 'codex'],
		});
		try {
			await svc.whenReady();
			const proj = await svc.createProject({ folderUri: URI.file(wsDir).toString(), name: 'B1EffortProj' });
			const l1 = await svc.uiCreateAgent({
				projectId: proj.meta.project_id,
				parentId: null,
				level: 1,
				name: 'L1',
				roleSummary: 'Lead',
				host: 'local',
				engine: 'opencode',
				model: 'group-openai/gpt-6',
				effort: 'extra-high',
			});
			assert.strictEqual(l1.effort, 'extra-high');

			// Switch opencode(extra-high) -> kilo without explicit effort -> falls back to kilo default ('high')
			const rebound = await svc.uiEditAgent({
				projectId: proj.meta.project_id,
				agentId: l1.agent_id,
				engine: 'kilo',
				model: 'deepseek-official/deepseek-flash',
			});
			assert.strictEqual(rebound.engine, 'kilo');
			assert.strictEqual(rebound.effort, 'high');
		} finally {
			await svc.gracefulShutdown();
		}
	});

	test('6. Antigravity per-model effort extraction groups observed suffixes per base model and sets [] for unsuffixed orchestrators', () => {
		const liveAgyOutput = [
			'gemini-4-neon-high\tGemini 4 Neon (High)',
			'gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)',
			'gemini-4-neon-medium\tGemini 4 Neon (Medium)',
			'gemini-4-neon-low\tGemini 4 Neon (Low)',
			'gemini-4-carbon-medium\tGemini 4 Carbon (Medium)',
			'gemini-4-carbon-high\tGemini 4 Carbon (High)',
			'gemini-4-carbon-low\tGemini 4 Carbon (Low)',
			'gemini-4-argon-medium\tGemini 4 Argon (Medium)',
			'gemini-4-argon-high\tGemini 4 Argon (High)',
			'gemini-4-argon-low\tGemini 4 Argon (Low)',
			'gemini-4-hydrogen-high\tGemini 4 Hydrogen (High)',
			'gemini-4-hydrogen-xhigh\tGemini 4 Hydrogen (XHigh)',
			'gemini-4-hydrogen-medium\tGemini 4 Hydrogen (Medium)',
			'gemini-4-hydrogen-low\tGemini 4 Hydrogen (Low)',
			'gemini-pro-orchestrator-neon\tOrchestrator (Neon)',
			'gemini-pro-orchestrator\tOrchestrator (Carbon)',
			'gemini-pro-orchestrator-argon\tOrchestrator (Argon)',
			'gemini-3.8-flash-high\tGemini 3.8 Flash (High)',
			'gemini-3.8-flash-medium\tGemini 3.8 Flash (Medium)',
			'gemini-3.8-flash-low\tGemini 3.8 Flash (Low)',
			'claude-opus-5-5-low\tClaude Opus 5.5 (Low)',
			'claude-opus-5-5-medium\tClaude Opus 5.5 (Medium)',
			'claude-opus-5-5-high\tClaude Opus 5.5 (High)',
			'claude-sonnet-5-5-low\tClaude Sonnet 5.5 (Low)',
			'claude-sonnet-5-5-medium\tClaude Sonnet 5.5 (Medium)',
			'claude-sonnet-5-5-high\tClaude Sonnet 5.5 (High)',
			'gpt-oss-120b-medium\tGPT-OSS 120B (Medium)',
		].join('\n');

		const parsed = parseAntigravityCatalogFromSources(liveAgyOutput, [JSON.stringify({ model: 'gemini-4-carbon-high' })]);
		assert.strictEqual(parsed.models[0], 'gemini-4-carbon');
		assert.deepStrictEqual(parsed.effortsByModel['gemini-4-carbon'], ['low', 'medium', 'high']);
		assert.strictEqual(parsed.effortsByModel['gemini-4-carbon'].includes('xhigh'), false, 'gemini-4-carbon must NEVER advertise xhigh');
		assert.deepStrictEqual(parsed.effortsByModel['gemini-4-argon'], ['low', 'medium', 'high']);
		assert.deepStrictEqual(parsed.effortsByModel['gemini-3.8-flash'], ['low', 'medium', 'high']);
		assert.deepStrictEqual(parsed.effortsByModel['claude-opus-5-5'], ['low', 'medium', 'high']);
		assert.deepStrictEqual(parsed.effortsByModel['claude-sonnet-5-5'], ['low', 'medium', 'high']);
		assert.deepStrictEqual(parsed.effortsByModel['gpt-oss-120b'], ['medium']);
		assert.deepStrictEqual(parsed.effortsByModel['gemini-4-neon'], ['low', 'medium', 'high', 'xhigh']);
		assert.deepStrictEqual(parsed.effortsByModel['gemini-4-hydrogen'], ['low', 'medium', 'high', 'xhigh']);
		assert.deepStrictEqual(parsed.effortsByModel['gemini-pro-orchestrator'], []);
		assert.deepStrictEqual(parsed.effortsByModel['gemini-pro-orchestrator-neon'], []);
		assert.deepStrictEqual(parsed.effortsByModel['gemini-pro-orchestrator-argon'], []);

		// Offline static catalog fallback also provides accurate per-model efforts
		const offline = parseAntigravityCatalogFromSources(undefined);
		assert.deepStrictEqual(offline.effortsByModel['gemini-4-carbon'], ['low', 'medium', 'high']);
		assert.deepStrictEqual(offline.effortsByModel['gemini-4-neon'], ['low', 'medium', 'high', 'xhigh']);
		assert.deepStrictEqual(offline.effortsByModel['gpt-oss-120b'], ['medium']);
		assert.deepStrictEqual(offline.effortsByModel['gemini-pro-orchestrator'], []);

		const prober = new AdeEngineProbeService({ homedir: tempDir, disableSwrCache: true });
		const staticAgy = prober.getDefaultMetadata('antigravity');
		assert.deepStrictEqual(staticAgy.effortsByModel?.['gemini-4-carbon'], ['low', 'medium', 'high']);
		assert.deepStrictEqual(staticAgy.effortsByModel?.['gemini-4-hydrogen'], ['low', 'medium', 'high', 'xhigh']);
		assert.deepStrictEqual(staticAgy.effortsByModel?.['gpt-oss-120b'], ['medium']);
		assert.deepStrictEqual(staticAgy.effortsByModel?.['gemini-pro-orchestrator'], []);
	});

	test('7. Codex, Claude, DSH, Pi, Kilo, OpenCode & Cline parsers extract accurate per-model effortsByModel', () => {
		const codex = parseCodexModelsFromSources({
			modelsCacheJson: JSON.stringify({
				models: [
					{ slug: 'gpt-5.3-codex', visibility: 'list', supported_reasoning_levels: [{ effort: 'high' }, { effort: 'low' }, { effort: 'xhigh' }, { effort: 'medium' }] },
					{ slug: 'gpt-5.6-terra', visibility: 'list', supported_reasoning_levels: [{ effort: 'low' }, { effort: 'medium' }, { effort: 'high' }, { effort: 'xhigh' }, { effort: 'max' }, { effort: 'ultra' }] },
					{ slug: 'gpt-5.1-codex-mini', visibility: 'list', supported_reasoning_levels: [{ effort: 'medium' }, { effort: 'high' }] },
					{ slug: 'gpt-4o', visibility: 'list', supported_reasoning_levels: [] },
				],
			}),
			appServerListData: [
				{ id: 'gpt-6-luna', hidden: false, supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'max' }] },
			],
		});
		assert.deepStrictEqual(codex.effortsByModel['gpt-5.3-codex'], ['low', 'medium', 'high', 'xhigh']);
		assert.deepStrictEqual(codex.effortsByModel['gpt-5.6-terra'], ['low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
		assert.deepStrictEqual(codex.effortsByModel['gpt-5.1-codex-mini'], ['medium', 'high']);
		assert.deepStrictEqual(codex.effortsByModel['gpt-4o'], []);
		assert.deepStrictEqual(codex.effortsByModel['gpt-6-luna'], ['low', 'max']);

		const claude = parseClaudeModelsFromSettings(JSON.stringify({
			model: 'claude-opus-4-6',
			modelPicker: {
				replaceBuiltInOptions: false,
				options: [
					{ model: 'claude-opus-4-7' },
					{ model: 'claude-3-5-sonnet-20241022' },
				],
			},
		}));
		assert.deepStrictEqual(claude.effortsByModel['claude-opus-4-6'], ['low', 'medium', 'high', 'max']);
		assert.deepStrictEqual(claude.effortsByModel['claude-opus-4-7'], ['low', 'medium', 'high', 'max']);
		assert.deepStrictEqual(claude.effortsByModel['claude-sonnet-4-6'], ['low', 'medium', 'high', 'max']);
		assert.deepStrictEqual(claude.effortsByModel['claude-sonnet-4-5'], ['low', 'medium', 'high']);
		assert.deepStrictEqual(claude.effortsByModel['claude-haiku-4-5'], ['low', 'medium', 'high']);
		assert.deepStrictEqual(claude.effortsByModel['haiku'], ['low', 'medium', 'high']);
		assert.deepStrictEqual(claude.effortsByModel['claude-3-5-sonnet-20241022'], []);

		const dsh = parseDshCatalogFromSources({
			acpSessionNewResult: {
				configOptions: [
					{
						id: 'model',
						currentValue: '["deepseek-official","deepseek-v4-pro"]',
						options: [{ group: 'deepseek-official', options: [{ value: '["deepseek-official","deepseek-v4-pro"]' }] }],
					},
					{
						id: 'reasoning_effort',
						category: 'thought_level',
						options: [{ value: 'off' }, { value: 'low' }, { value: 'high' }, { value: 'max' }],
					},
				],
			},
		});
		assert.deepStrictEqual(dsh.effortsByModel['deepseek-v4-pro'], ['off', 'low', 'high', 'max']);
		assert.deepStrictEqual(dsh.effortsByModel['deepseek-reasoner'], ['low', 'high', 'max']);
		assert.deepStrictEqual(dsh.effortsByModel['deepseek-chat'], []);

		const pi = parsePiCatalogFromSources({
			modelsStoreJson: JSON.stringify({
				deepseek: {
					models: [
						{ id: 'deepseek-flash', reasoning: true, thinkingLevelMap: { minimal: null, low: 'low', medium: null, high: 'high', max: 'max' } },
						{ id: 'deepseek-v4-pro', reasoning: true, thinkingLevelMap: { minimal: null, low: null, medium: null, high: 'high', max: 'max' } },
						{ id: 'deepseek-chat', reasoning: false },
					],
				},
				anthropic: {
					models: [
						{ id: 'claude-opus-4-6', reasoning: true, thinkingLevelMap: { max: 'max' } },
						{ id: 'claude-haiku-4-5', reasoning: true },
					],
				},
			}),
		});
		assert.deepStrictEqual(pi.effortsByModel['deepseek/deepseek-flash'], ['off', 'low', 'high', 'max']);
		assert.deepStrictEqual(pi.effortsByModel['deepseek/deepseek-v4-pro'], ['off', 'high', 'max']);
		assert.deepStrictEqual(pi.effortsByModel['deepseek/deepseek-chat'], []);
		assert.deepStrictEqual(pi.effortsByModel['anthropic/claude-opus-4-6'], ['off', 'minimal', 'low', 'medium', 'high', 'max']);
		assert.deepStrictEqual(pi.effortsByModel['anthropic/claude-haiku-4-5'], ['off', 'minimal', 'low', 'medium', 'high']);

		const kilo = parseKiloCatalogFromSources([JSON.stringify({
			provider: {
				'deepseek-official': {
					models: {
						'deepseek-flash': { reasoning: true, variants: { none: {}, low: {}, high: {}, max: {} } },
						'gpt-4o': { reasoning: false },
					},
				},
			},
		})]);
		assert.deepStrictEqual(kilo.effortsByModel['deepseek-official/deepseek-flash'], ['none', 'low', 'high', 'max']);
		assert.deepStrictEqual(kilo.effortsByModel['deepseek-official/gpt-4o'], []);

		const opencode = parseOpenCodeCatalogFromSources([JSON.stringify({
			provider: {
				'group-openai': {
					models: {
						'gpt-6': { reasoning: true, variants: { low: {}, medium: {}, high: {}, 'extra-high': {}, ultra: {} } },
					},
				},
			},
		})]);
		assert.deepStrictEqual(opencode.effortsByModel['group-openai/gpt-6'], ['low', 'medium', 'high', 'extra-high', 'ultra']);

		const cline = parseClineCatalogFromSources({
			modelsJson: JSON.stringify({
				providers: {
					openai: {
						models: {
							'gpt-4o': { id: 'gpt-4o', supportsReasoningEffort: false },
							'o4-mini': { id: 'o4-mini', supportedReasoningEfforts: ['low', 'medium', 'high'] },
						},
					},
				},
			}),
		});
		assert.deepStrictEqual(cline.effortsByModel['gpt-4o'], []);
		assert.deepStrictEqual(cline.effortsByModel['o4-mini'], ['low', 'medium', 'high']);
	});

	test('8. resolveSupportedEffortsForModel and clampEffortForModel enforce per-model caps and intelligent tier clamping', () => {
		// Antigravity: gemini-4-carbon never exposes xhigh even when flat engineEfforts includes xhigh
		assert.deepStrictEqual(
			resolveSupportedEffortsForModel('antigravity', 'gemini-4-carbon', ['low', 'medium', 'high', 'xhigh']),
			['low', 'medium', 'high'],
		);
		assert.deepStrictEqual(
			resolveSupportedEffortsForModel('aexus-antigravity', 'gemini-4-carbon-xhigh', ['low', 'medium', 'high', 'xhigh']),
			['low', 'medium', 'high'],
		);
		assert.deepStrictEqual(
			resolveSupportedEffortsForModel('antigravity', 'gemini-4-neon', ['low', 'medium', 'high', 'xhigh']),
			['low', 'medium', 'high', 'xhigh'],
		);
		assert.deepStrictEqual(
			resolveSupportedEffortsForModel('antigravity', 'gpt-oss-120b', ['low', 'medium', 'high', 'xhigh']),
			['medium'],
		);
		assert.deepStrictEqual(
			resolveSupportedEffortsForModel('antigravity', 'gemini-pro-orchestrator', ['low', 'medium', 'high', 'xhigh']),
			[],
		);

		// Live effortsByModel takes precedence over static rules (including explicit [])
		assert.deepStrictEqual(
			resolveSupportedEffortsForModel('antigravity', 'gemini-4-carbon', ['low', 'medium', 'high', 'xhigh'], {
				'gemini-4-carbon': ['low', 'high'],
			}),
			['low', 'high'],
		);
		assert.deepStrictEqual(
			resolveSupportedEffortsForModel('codex', 'custom-fixed-model', ['low', 'medium', 'high'], {
				'custom-fixed-model': [],
			}),
			[],
		);

		// Codex family fallback rules
		assert.deepStrictEqual(resolveSupportedEffortsForModel('codex', 'gpt-5.3-codex'), ['low', 'medium', 'high', 'xhigh']);
		assert.deepStrictEqual(resolveSupportedEffortsForModel('codex', 'gpt-5.4'), ['low', 'medium', 'high', 'xhigh']);
		assert.deepStrictEqual(resolveSupportedEffortsForModel('codex', 'gpt-5.2'), ['low', 'medium', 'high', 'xhigh']);
		assert.deepStrictEqual(resolveSupportedEffortsForModel('codex', 'gpt-5.1-codex-mini'), ['medium', 'high']);
		assert.deepStrictEqual(resolveSupportedEffortsForModel('codex', 'o4-mini'), ['low', 'medium', 'high']);
		assert.deepStrictEqual(resolveSupportedEffortsForModel('codex', 'gpt-4o'), []);
		assert.deepStrictEqual(resolveSupportedEffortsForModel('codex', 'gpt-4.1'), []);

		// Claude family fallback rules
		assert.deepStrictEqual(resolveSupportedEffortsForModel('claude', 'claude-opus-4-6'), ['low', 'medium', 'high', 'max']);
		assert.deepStrictEqual(resolveSupportedEffortsForModel('claude', 'claude-opus-4-7'), ['low', 'medium', 'high', 'max']);
		assert.deepStrictEqual(resolveSupportedEffortsForModel('claude', 'claude-sonnet-4-6[1m]'), ['low', 'medium', 'high', 'max']);
		assert.deepStrictEqual(resolveSupportedEffortsForModel('claude', 'claude-sonnet-4-5'), ['low', 'medium', 'high']);
		assert.deepStrictEqual(resolveSupportedEffortsForModel('claude', 'claude-haiku-4-5'), ['low', 'medium', 'high']);
		assert.deepStrictEqual(resolveSupportedEffortsForModel('claude', 'claude-3-5-sonnet-20241022'), []);

		// DSH tuple & model family rules
		assert.deepStrictEqual(resolveSupportedEffortsForModel('dsh', '["deepseek-official","deepseek-chat"]'), []);
		assert.deepStrictEqual(resolveSupportedEffortsForModel('dsh', 'deepseek-reasoner'), ['low', 'high', 'max']);
		assert.deepStrictEqual(resolveSupportedEffortsForModel('dsh', 'deepseek-v4-pro'), ['off', 'low', 'high', 'max']);

		// clampEffortForModel semantics
		assert.strictEqual(clampEffortForModel('xhigh', []), '');
		assert.strictEqual(clampEffortForModel('HIGH', ['low', 'medium', 'high']), 'high');
		assert.strictEqual(clampEffortForModel('xhigh', ['low', 'medium', 'high']), 'high');
		assert.strictEqual(clampEffortForModel('max', ['low', 'medium', 'high']), 'high');
		assert.strictEqual(clampEffortForModel('ultra', ['low', 'medium', 'high', 'xhigh']), 'xhigh');
		assert.strictEqual(clampEffortForModel('ultra', ['low', 'medium', 'high']), 'high');
		assert.strictEqual(clampEffortForModel('xhigh', ['medium']), 'medium');
		assert.strictEqual(clampEffortForModel('low', ['medium']), 'medium');
		assert.strictEqual(clampEffortForModel('off', ['low', 'medium', 'high']), 'low');
		assert.strictEqual(clampEffortForModel('none', ['low', 'medium', 'high']), 'low');
		assert.strictEqual(clampEffortForModel('minimal', ['low', 'medium', 'high']), 'low');
		assert.strictEqual(clampEffortForModel('extra-high', ['low', 'medium', 'high', 'xhigh']), 'xhigh');
		assert.strictEqual(clampEffortForModel('off', ['none', 'low', 'high']), 'none');
		assert.strictEqual(clampEffortForModel(undefined, ['low', 'medium', 'high'], ['high', 'medium']), 'high');
		assert.strictEqual(clampEffortForModel('', ['low', 'medium', 'high']), 'medium');
	});

	test('9. SWR cache invalidates legacy v1 entries lacking effortsByModel and persists upgraded v2 entries with effortsByModel', async function () {
		if (isWindows) {
			this.skip();
		}
		const fakeHome = path.join(tempDir, 'swr-upgrade-home');
		const swrPath = path.join(tempDir, 'swr-upgrade', 'engine-probe-swr.json');
		await fs.promises.mkdir(path.join(fakeHome, '.gemini', 'bin'), { recursive: true });
		await fs.promises.mkdir(path.dirname(swrPath), { recursive: true });

		const agyStub = path.join(fakeHome, '.gemini', 'bin', 'agy');
		await fs.promises.writeFile(
			agyStub,
			'#!/bin/sh\nif [ "$1" = "models" ]; then printf "gemini-4-carbon-low\\tCarbon (Low)\\ngemini-4-carbon-medium\\tCarbon (Medium)\\ngemini-4-carbon-high\\tCarbon (High)\\ngemini-4-neon-low\\tNeon (Low)\\ngemini-4-neon-xhigh\\tNeon (XHigh)\\ngemini-pro-orchestrator\\tOrchestrator\\n"; fi\n',
			{ mode: 0o755 },
		);

		// Write legacy v1 SWR file WITHOUT effortsByModel (stale model list)
		await fs.promises.writeFile(swrPath, JSON.stringify({
			version: 1,
			engines: { local: { engines: ['antigravity'], updatedAt: Date.now() } },
			models: {
				'local::antigravity': {
					result: {
						engine: 'antigravity',
						models: ['stale-legacy-model'],
						efforts: ['low', 'medium', 'high', 'xhigh'],
						defaultEffort: 'medium',
					},
					updatedAt: Date.now(),
				},
			},
		}), 'utf8');

		const prober1 = new AdeEngineProbeService({ homedir: fakeHome, swrCachePath: swrPath });
		const upgraded = await prober1.probeModels('local', 'antigravity');
		assert.strictEqual(upgraded.models.includes('stale-legacy-model'), false, 'Legacy v1 SWR entry lacking effortsByModel must be invalidated');
		assert.deepStrictEqual(upgraded.effortsByModel?.['gemini-4-carbon'], ['low', 'medium', 'high']);
		assert.deepStrictEqual(upgraded.effortsByModel?.['gemini-4-neon'], ['low', 'xhigh']);
		assert.deepStrictEqual(upgraded.effortsByModel?.['gemini-pro-orchestrator'], []);
		await prober1.flushSwrCache();

		// Disk file is upgraded to v2 and preserves effortsByModel
		const rawDisk = JSON.parse(await fs.promises.readFile(swrPath, 'utf8')) as { version: number; models: Record<string, { result: { effortsByModel?: Record<string, string[]> } }> };
		assert.strictEqual(rawDisk.version, 2);
		assert.deepStrictEqual(rawDisk.models['local::antigravity']?.result.effortsByModel?.['gemini-4-carbon'], ['low', 'medium', 'high']);
		assert.deepStrictEqual(rawDisk.models['local::antigravity']?.result.effortsByModel?.['gemini-pro-orchestrator'], []);

		// Fresh prober instance immediately reads upgraded v2 SWR entry with effortsByModel intact
		const prober2 = new AdeEngineProbeService({ homedir: fakeHome, swrCachePath: swrPath });
		const coldHit = await prober2.probeModels('local', 'antigravity');
		assert.deepStrictEqual(coldHit.effortsByModel?.['gemini-4-carbon'], ['low', 'medium', 'high']);
		assert.deepStrictEqual(coldHit.effortsByModel?.['gemini-4-neon'], ['low', 'xhigh']);
		assert.deepStrictEqual(coldHit.effortsByModel?.['gemini-pro-orchestrator'], []);
	});

	test('10. AdeControlCenterChannel IPC probeModels passes effortsByModel intact without stripping', async () => {
		const svc = new AdeControlCenterService({
			adeHomeDir: path.join(tempDir, 'ipc-cc-home'),
			socketPath: path.join(tempDir, 'ipc-cc.sock'),
			persistIdempotencyLedger: false,
			customLocalEngineProber: async () => ['antigravity'],
		});
		svc.engineProber.probeModels = async () => ({
			engine: 'antigravity',
			models: ['gemini-4-carbon', 'gemini-4-neon', 'gpt-oss-120b', 'gemini-pro-orchestrator'],
			efforts: ['low', 'medium', 'high', 'xhigh'],
			effortsByModel: {
				'gemini-4-carbon': ['low', 'medium', 'high'],
				'gemini-4-neon': ['low', 'medium', 'high', 'xhigh'],
				'gpt-oss-120b': ['medium'],
				'gemini-pro-orchestrator': [],
			},
			defaultEffort: 'medium',
		});

		try {
			await svc.whenReady();
			const serverChannel = new AdeControlCenterChannel(svc);
			const client = new AdeControlCenterChannelClient({
				call: <T>(command: string, arg?: unknown) => serverChannel.call<T>('test-ctx', command, arg),
				listen: <T>(event: string) => serverChannel.listen<T>('test-ctx', event),
			});

			const probed = await client.probeModels('local', 'antigravity');
			assert.deepStrictEqual(probed.models, ['gemini-4-carbon', 'gemini-4-neon', 'gpt-oss-120b', 'gemini-pro-orchestrator']);
			assert.deepStrictEqual(probed.efforts, ['low', 'medium', 'high', 'xhigh']);
			assert.deepStrictEqual(probed.effortsByModel, {
				'gemini-4-carbon': ['low', 'medium', 'high'],
				'gemini-4-neon': ['low', 'medium', 'high', 'xhigh'],
				'gpt-oss-120b': ['medium'],
				'gemini-pro-orchestrator': [],
			});
		} finally {
			await svc.gracefulShutdown();
		}
	});
});
