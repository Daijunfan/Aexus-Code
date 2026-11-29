/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { $, append } from '../../../../../base/browser/dom.js';
import { mainWindow } from '../../../../../base/browser/window.js';
import { DisposableStore } from '../../../../../base/common/lifecycle.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import {
	ADE_CARD_MULTI_HUE_RING,
	ADE_CARD_TOP_ROLE_ACCENT,
	hexToRgbTriplet,
	resolveAdeAutoCardAccent,
} from '../../../../../platform/ade/common/adeNodeColors.js';
import { IAdeProjectSnapshot } from '../../../../../platform/ade/common/adeModels.js';
import {
	buildProjectOrchestrationGraph,
	IMissionNodePosition,
} from '../../../../../platform/ade/common/adeOrchestrationLayout.js';
import { ConfigurationTarget } from '../../../../../platform/configuration/common/configuration.js';
import { InMemoryStorageService } from '../../../../../platform/storage/common/storage.js';
import { ColorScheme } from '../../../../../platform/theme/common/theme.js';
import {
	AEXUS_DEFAULT_DARK_THEME,
	AEXUS_DEFAULT_LIGHT_THEME,
	computeNextAexusColorTheme,
	createAexusThemeToggleIconSvg,
	IAexusThemeToggleMemory,
	toggleAexusColorTheme,
} from '../../../../browser/parts/titlebar/aexusThemeToggle.js';
import { AdeMissionCanvasRenderer } from '../../browser/adeMissionCanvasRenderer.js';
import { AdeMissionHostCatalog } from '../../browser/adeMissionHostCatalog.js';

suite('ADE Multi-Hue Card Palette & Titlebar Light/Dark Theme Toggle', () => {
	const store = new DisposableStore();
	let hostContainer: HTMLElement | undefined;

	teardown(() => {
		store.clear();
		if (hostContainer) {
			hostContainer.remove();
			hostContainer = undefined;
		}
	});

	ensureNoDisposablesAreLeakedInTestSuite();

	test('1. Deterministic 8-palette card accent system assigns gold to L1/Lead and distinct vivid hues to sibling L2/L3 agents', () => {
		const l1 = resolveAdeAutoCardAccent({ isTopRole: true, level: 1, agentId: 'ag_ceo', roleLabel: 'Chief Architect' });
		assert.strictEqual(l1.hex, ADE_CARD_TOP_ROLE_ACCENT.hex);
		assert.strictEqual(l1.rgb, '245, 158, 11');
		assert.strictEqual(l1.paletteId, 'gold');
		assert.strictEqual(l1.isCustom, false);

		const ai = resolveAdeAutoCardAccent({ level: 2, agentId: 'ag_ai', department: 'AI Kernel', roleLabel: 'AI Kernel Lead' });
		const be = resolveAdeAutoCardAccent({ level: 2, agentId: 'ag_be', department: 'Backend Core', roleLabel: 'Distributed Lead' });
		const sec = resolveAdeAutoCardAccent({ level: 2, agentId: 'ag_sec', department: 'Security & SRE', roleLabel: 'Kali Red-Team Lead' });
		const fe = resolveAdeAutoCardAccent({ level: 2, agentId: 'ag_fe', department: 'Frontend UI', roleLabel: 'Design Engineer' });
		const docs = resolveAdeAutoCardAccent({ level: 3, agentId: 'ag_doc', department: 'Research', roleLabel: 'Spec Reviewer' });
		const infra = resolveAdeAutoCardAccent({ level: 3, agentId: 'ag_infra', department: 'Cloud Infra', roleLabel: 'Storage Ops' });
		const gpu = resolveAdeAutoCardAccent({ level: 3, agentId: 'ag_gpu', department: 'Build', roleLabel: 'H100 Perf' });

		const hues = new Set([l1.hex, ai.hex, be.hex, sec.hex, fe.hex, docs.hex, infra.hex, gpu.hex]);
		assert.strictEqual(hues.size, 8, 'All 8 palette slots must be distinct');
		assert.strictEqual(ai.paletteId, 'cyan');
		assert.strictEqual(be.paletteId, 'indigo');
		assert.strictEqual(sec.paletteId, 'emerald');
		assert.strictEqual(fe.paletteId, 'rose');
		assert.strictEqual(docs.paletteId, 'violet');
		assert.strictEqual(infra.paletteId, 'sky');
		assert.strictEqual(gpu.paletteId, 'tangerine');

		// Explicit custom color overrides auto palette
		const custom = resolveAdeAutoCardAccent({ level: 2, agentId: 'ag_ai', customColor: '#ec4899' });
		assert.strictEqual(custom.hex, '#ec4899');
		assert.strictEqual(custom.rgb, hexToRgbTriplet('#ec4899'));
		assert.strictEqual(custom.isCustom, true);

		// Stable hash fallback for generic agents without keywords
		const genericHues = new Set<string>();
		for (let i = 0; i < 10; i++) {
			const pick = resolveAdeAutoCardAccent({ level: 2, agentId: `worker_${i}`, roleLabel: `Member ${i}` });
			assert.ok(ADE_CARD_MULTI_HUE_RING.some(h => h.hex === pick.hex));
			genericHues.add(pick.hex);
		}
		assert.ok(genericHues.size >= 4, 'Generic L2 siblings must fan out across multiple hues');
	});

	test('2. AdeMissionCanvasRenderer applies --ade-card-accent and --ade-card-accent-rgb to rendered staff cards', () => {
		hostContainer = append(mainWindow.document.body, $('.monaco-workbench'));
		const worldEl = append(hostContainer, $('.ade-mission-world.ade-eng-world'));
		const emptyEl = append(hostContainer, $('.ade-mission-empty-hint'));

		const storage = store.add(new InMemoryStorageService());
		const catalog = store.add(new AdeMissionHostCatalog(storage, undefined, undefined, undefined, undefined));
		const renderer = store.add(new AdeMissionCanvasRenderer(worldEl, emptyEl, catalog, {
			onHoverNode: () => { },
			onOpenModelPopover: () => { },
			onOpenEnginePopover: () => { },
			onOpenAgentSession: () => { },
			onStartNodeDrag: () => { },
			onDragNodeMove: () => { },
			onEndNodeDrag: () => { },
			getNodePosition: () => undefined,
			getZoom: () => 1,
		}));

		const snap: IAdeProjectSnapshot = {
			meta: {
				project_id: 'proj_hue',
				folder_id: 'fld_hue',
				folder_uri: 'file:///workspace/hue',
				name: 'Hue Suite',
				cross_host_ticket_storage: 'local',
				ticket_migration_epoch: 0,
				ticket_migration_state: 'idle',
				layout_direction: 'TD',
				created_at: 1,
				updated_at: 2,
			},
			hosts: [],
			agents: [
				{
					agent_id: 'ag_ceo',
					project_id: 'proj_hue',
					name: 'Chief Architect',
					role_summary: 'Top lead',
					parent_id: null,
					level: 1,
					is_top_role: true,
					host: 'local',
					engine: 'claude',
					model: 'claude-opus-4-6',
					effort: 'max',
					session_started: true,
					session_phase: 'started',
					excluded_dept_ids: [],
					last_read_doc_rev: 1,
					token_gen: 1,
					created_at: 1,
					updated_at: 2,
				},
				{
					agent_id: 'ag_ai',
					project_id: 'proj_hue',
					name: 'AI Kernel Lead',
					role_summary: 'FlashAttn kernel',
					parent_id: 'ag_ceo',
					level: 2,
					is_top_role: false,
					host: 'local',
					engine: 'claude',
					model: 'claude-sonnet-4-5',
					effort: 'high',
					session_started: true,
					session_phase: 'started',
					excluded_dept_ids: [],
					last_read_doc_rev: 1,
					token_gen: 1,
					created_at: 1,
					updated_at: 2,
				},
				{
					agent_id: 'ag_sec',
					project_id: 'proj_hue',
					name: 'Kali Red-Team Lead',
					role_summary: 'Security audit',
					parent_id: 'ag_ceo',
					level: 2,
					is_top_role: false,
					host: 'local',
					engine: 'codex',
					model: 'gpt-5',
					effort: 'xhigh',
					session_started: true,
					session_phase: 'started',
					excluded_dept_ids: [],
					last_read_doc_rev: 1,
					token_gen: 1,
					created_at: 1,
					updated_at: 2,
				},
			],
			deleted_agents: [],
			departments: [],
			whiteboards: [],
			board_grants: [],
			tickets: [],
			edge_latest_transfer_at: {},
		};
		const graph = buildProjectOrchestrationGraph(snap, {});
		const positions = new Map<string, IMissionNodePosition>([
			['ag_ceo', { x: 400, y: 120 }],
			['ag_ai', { x: 200, y: 400 }],
			['ag_sec', { x: 600, y: 400 }],
		]);

		renderer.syncGraph({
			direction: 'TD',
			layoutMode: 'td',
			nodes: graph.nodes,
			edges: graph.edges,
			departments: graph.departments,
			positions,
			agentNodesById: new Map(snap.agents.map(a => [a.agent_id, a])),
			whiteboardsById: new Map(),
			tickets: [],
		}, true);

		const ceoNode = renderer.getCardElement('ag_ceo')!.parentElement!;
		const aiNode = renderer.getCardElement('ag_ai')!.parentElement!;
		const secNode = renderer.getCardElement('ag_sec')!.parentElement!;

		assert.strictEqual(ceoNode.style.getPropertyValue('--ade-card-accent'), '#f59e0b');
		assert.strictEqual(aiNode.style.getPropertyValue('--ade-card-accent'), '#06b6d4');
		assert.strictEqual(secNode.style.getPropertyValue('--ade-card-accent'), '#10b981');
		assert.notStrictEqual(aiNode.style.getPropertyValue('--ade-card-accent'), secNode.style.getPropertyValue('--ade-card-accent'));
	});

	test('3. Light <-> Dark theme toggle remembers last-used dark/light themes, writes USER config, and renders Sun/Moon icons', async () => {
		const storage = store.add(new InMemoryStorageService());
		const memory: IAexusThemeToggleMemory = {};

		// First toggle from custom dark theme -> defaults to Default Light Modern
		const d1 = computeNextAexusColorTheme(ColorScheme.DARK, 'Aexus Obsidian Dark', storage, memory);
		assert.strictEqual(d1.targetKind, 'light');
		assert.strictEqual(d1.nextTheme, AEXUS_DEFAULT_LIGHT_THEME);

		// Toggle back from custom light theme -> restores remembered dark theme
		const d2 = computeNextAexusColorTheme(ColorScheme.LIGHT, 'Solarized Light', storage, memory);
		assert.strictEqual(d2.targetKind, 'dark');
		assert.strictEqual(d2.nextTheme, 'Aexus Obsidian Dark');

		// Toggle again from dark -> restores Solarized Light
		const d3 = computeNextAexusColorTheme(ColorScheme.DARK, 'Aexus Obsidian Dark', storage, memory);
		assert.strictEqual(d3.targetKind, 'light');
		assert.strictEqual(d3.nextTheme, 'Solarized Light');

		// toggleAexusColorTheme updates workbench.colorTheme with ConfigurationTarget.USER
		let activeScheme = ColorScheme.LIGHT;
		let configuredTheme = AEXUS_DEFAULT_LIGHT_THEME;
		const updates: { key: string; value: unknown; target: ConfigurationTarget }[] = [];
		const res = await toggleAexusColorTheme(
			{ getColorTheme: () => ({ type: activeScheme } as ReturnType<Parameters<typeof toggleAexusColorTheme>[0]['getColorTheme']>) },
			{
				getValue: <T>() => configuredTheme as unknown as T,
				updateValue: (async (key: string, value: unknown, target?: ConfigurationTarget) => {
					updates.push({ key, value, target: target ?? ConfigurationTarget.USER });
					configuredTheme = String(value);
					activeScheme = configuredTheme.includes('Light') ? ColorScheme.LIGHT : ColorScheme.DARK;
				}) as Parameters<typeof toggleAexusColorTheme>[1]['updateValue'],
			},
			undefined,
			{},
		);
		assert.strictEqual(res.nextTheme, AEXUS_DEFAULT_DARK_THEME);
		assert.strictEqual(updates.length, 1);
		assert.strictEqual(updates[0].key, 'workbench.colorTheme');
		assert.strictEqual(updates[0].value, AEXUS_DEFAULT_DARK_THEME);
		assert.strictEqual(updates[0].target, ConfigurationTarget.USER);

		// Sun vs Moon SVG rendering
		const sunSvg = createAexusThemeToggleIconSvg(true);
		const moonSvg = createAexusThemeToggleIconSvg(false);
		assert.strictEqual(sunSvg.querySelectorAll('circle').length, 1);
		assert.strictEqual(sunSvg.querySelectorAll('line').length, 8);
		assert.strictEqual(moonSvg.querySelectorAll('path').length, 1);
	});
});
