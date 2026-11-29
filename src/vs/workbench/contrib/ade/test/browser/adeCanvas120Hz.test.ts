/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { $, append } from '../../../../../base/browser/dom.js';
import { mainWindow } from '../../../../../base/browser/window.js';
import { DisposableStore } from '../../../../../base/common/lifecycle.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { IAdeProjectSnapshot } from '../../../../../platform/ade/common/adeModels.js';
import {
	buildProjectOrchestrationGraph,
	IMissionNodePosition,
} from '../../../../../platform/ade/common/adeOrchestrationLayout.js';
import { InMemoryStorageService } from '../../../../../platform/storage/common/storage.js';
import { buildContextUsageSnapshot } from '../../browser/adeContextUsageTracker.js';
import {
	buildCanvasExportSvgString,
	computeAlignedNodePositions,
	stepCriticallyDampedSpring,
} from '../../browser/adeEngineeringEditorPane.js';
import { AdeEngineeringGraphActions } from '../../browser/adeEngineeringGraphActions.js';
import { EngineeringHistoryStore } from '../../browser/adeEngineeringViewLinkage.js';
import {
	buildPolylineArcLengthLut,
	sampleArcLengthLut,
} from '../../browser/adeMissionCanvasEdgeRouter.js';
import {
	AdeMissionCanvasRenderer,
	ORCH_STAFF_CARD_HEIGHT,
	ORCH_STAFF_CARD_WIDTH,
} from '../../browser/adeMissionCanvasRenderer.js';
import { AdeMissionHostCatalog } from '../../browser/adeMissionHostCatalog.js';
import { AdeMissionMinimap } from '../../browser/adeMissionMinimap.js';
import '../../browser/media/adeMissionCanvas.css';
import '../../browser/media/adeMissionEdges.css';
import '../../browser/media/adeMissionCards.css';

suite('ADE 120Hz Canvas Rendering, Spring Camera, Anchor Pool, LUT & Alignment', () => {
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

	function createSnapshot(includeThirdAgent = false): IAdeProjectSnapshot {
		const agents: IAdeProjectSnapshot['agents'][number][] = [
			{
				agent_id: 'ag_1',
				project_id: 'proj_120hz',
				name: 'Lead One',
				role_summary: 'Root architect',
				parent_id: null,
				level: 1,
				is_top_role: true,
				host: 'local',
				engine: 'claude',
				model: 'claude-opus-4-6',
				effort: 'high',
				session_started: true,
				session_phase: 'started',
				excluded_dept_ids: [],
				native_session_id: 's1',
				last_read_doc_rev: 1,
				token_gen: 1,
				created_at: 1,
				updated_at: 2,
			},
			{
				agent_id: 'ag_2',
				project_id: 'proj_120hz',
				name: 'Worker Two',
				role_summary: 'Renderer engineer',
				parent_id: 'ag_1',
				level: 2,
				is_top_role: false,
				host: 'local',
				engine: 'codex',
				model: 'gpt-5',
				effort: 'medium',
				session_started: true,
				session_phase: 'started',
				excluded_dept_ids: [],
				native_session_id: 's2',
				last_read_doc_rev: 1,
				token_gen: 1,
				created_at: 1,
				updated_at: 2,
			},
		];
		if (includeThirdAgent) {
			agents.push({
				agent_id: 'ag_3',
				project_id: 'proj_120hz',
				name: 'Worker Three',
				role_summary: 'Testing engineer',
				parent_id: 'ag_1',
				level: 2,
				is_top_role: false,
				host: 'local',
				engine: 'claude',
				model: 'claude-sonnet-4-5',
				effort: 'low',
				session_started: false,
				session_phase: 'unstarted',
				excluded_dept_ids: [],
				last_read_doc_rev: 1,
				token_gen: 1,
				created_at: 1,
				updated_at: 2,
			});
		}
		return {
			meta: {
				project_id: 'proj_120hz',
				folder_id: 'fld_120hz',
				folder_uri: 'file:///workspace/120hz',
				name: '120Hz Suite',
				cross_host_ticket_storage: 'local',
				ticket_migration_epoch: 0,
				ticket_migration_state: 'idle',
				layout_direction: 'TD',
				created_at: 1,
				updated_at: 2,
			},
			hosts: [],
			agents,
			deleted_agents: [],
			departments: [],
			whiteboards: [],
			board_grants: [],
			tickets: [],
			edge_latest_transfer_at: {},
		};
	}

	test('1. Keyed node.id DOM diffing, singleton hover anchor ring, translate3d, O(degree) hover without SVG appendChild, culling & LOD', () => {
		hostContainer = append(mainWindow.document.body, $('.monaco-workbench'));
		hostContainer.style.position = 'fixed';
		hostContainer.style.inset = '0';
		hostContainer.style.width = '1280px';
		hostContainer.style.height = '820px';

		const viewportEl = append(hostContainer, $('.ade-mission-viewport'));
		const worldEl = append(viewportEl, $('.ade-mission-world.ade-eng-world'));
		const emptyEl = append(viewportEl, $('.ade-mission-empty-hint'));

		const storage = store.add(new InMemoryStorageService());
		const catalog = store.add(new AdeMissionHostCatalog(storage, undefined, undefined, undefined, undefined));
		const renderer = store.add(new AdeMissionCanvasRenderer(worldEl, emptyEl, catalog, {
			onHoverNode: id => renderer.setHoveredNode(id),
			onOpenModelPopover: () => { },
			onOpenEnginePopover: () => { },
			onOpenAgentSession: () => { },
			onStartNodeDrag: () => { },
			onDragNodeMove: () => { },
			onEndNodeDrag: () => { },
			getNodePosition: () => undefined,
			getZoom: () => 1,
		}));

		const snap1 = createSnapshot(false);
		const graph1 = buildProjectOrchestrationGraph(snap1, {});
		const pos1 = new Map<string, IMissionNodePosition>([
			['ag_1', { x: 400, y: 200 }],
			['ag_2', { x: 400, y: 520 }],
		]);
		renderer.syncGraph({
			direction: 'TD',
			layoutMode: 'td',
			nodes: graph1.nodes,
			edges: graph1.edges,
			departments: graph1.departments,
			positions: pos1,
			agentNodesById: new Map(snap1.agents.map(a => [a.agent_id, a])),
			whiteboardsById: new Map(),
			tickets: [],
		}, true);

		const card1Before = renderer.getCardElement('ag_1')!;
		const card2Before = renderer.getCardElement('ag_2')!;
		const node1Root = card1Before.parentElement!;

		// Unified translate3d coordinate contract
		assert.strictEqual(node1Root.style.left, '0px');
		assert.strictEqual(node1Root.style.top, '0px');
		assert.strictEqual(
			node1Root.style.transform,
			`translate3d(${Math.round(400 - ORCH_STAFF_CARD_WIDTH / 2)}px, ${Math.round(200 - ORCH_STAFF_CARD_HEIGHT / 2)}px, 0px)`,
		);

		// Singleton hover anchor ring: 0 static anchors inside cards, 1 ring with 20 buttons
		assert.strictEqual(card1Before.querySelectorAll('.ade-orch-anchor').length, 0);
		assert.strictEqual(card2Before.querySelectorAll('.ade-orch-anchor').length, 0);
		const ring = worldEl.querySelector<HTMLElement>('[data-ade-singleton-anchor-ring="true"]')!;
		assert.ok(ring);
		assert.strictEqual(ring.querySelectorAll('.ade-orch-anchor').length, 20);
		assert.strictEqual(ring.hidden, true);

		// Keyed node.id diffing: adding ag_3 preserves ag_1 & ag_2 DOM identity
		const snap2 = createSnapshot(true);
		const graph2 = buildProjectOrchestrationGraph(snap2, {});
		const pos2 = new Map<string, IMissionNodePosition>([
			['ag_1', { x: 400, y: 200 }],
			['ag_2', { x: 400, y: 520 }],
			['ag_3', { x: 2600, y: 520 }],
		]);
		renderer.syncGraph({
			direction: 'TD',
			layoutMode: 'td',
			nodes: graph2.nodes,
			edges: graph2.edges,
			departments: graph2.departments,
			positions: pos2,
			agentNodesById: new Map(snap2.agents.map(a => [a.agent_id, a])),
			whiteboardsById: new Map(),
			tickets: [],
		}, false);

		assert.strictEqual(renderer.getCardElement('ag_1'), card1Before, 'Surviving ag_1 DOM must be preserved on keyed add');
		assert.strictEqual(renderer.getCardElement('ag_2'), card2Before, 'Surviving ag_2 DOM must be preserved on keyed add');
		assert.ok(renderer.getCardElement('ag_3'), 'New ag_3 card must be mounted');

		// O(degree) hover without SVG appendChild DOM reordering
		const edgesLayer = worldEl.querySelector('.ade-mission-edges-layer')!;
		const initialFirstEdge = edgesLayer.firstElementChild;
		renderer.setHoveredNode('ag_1');
		assert.strictEqual(edgesLayer.firstElementChild, initialFirstEdge, 'setHoveredNode must not reorder SVG edge DOM via appendChild');
		assert.strictEqual(ring.hidden, false, 'Singleton anchor ring must appear on hover');
		renderer.setHoveredNode(undefined);
		assert.strictEqual(ring.hidden, true, 'Singleton anchor ring must hide when hover clears');

		// Viewport AABB culling (+320px margin) + semantic zoom LOD (0.75 / 0.45)
		renderer.updateViewportCullAndLod(0, 0, 1, 1280, 820);
		assert.strictEqual(renderer.getCardElement('ag_1')!.parentElement!.classList.contains('is-culled'), false);
		assert.strictEqual(renderer.getCardElement('ag_3')!.parentElement!.classList.contains('is-culled'), true, 'Far offscreen ag_3 must be culled');

		renderer.updateViewportCullAndLod(0, 0, 0.6, 1280, 820);
		assert.strictEqual(worldEl.classList.contains('zoom-lod-mid'), true);
		assert.strictEqual(worldEl.classList.contains('zoom-lod-low'), false);

		renderer.updateViewportCullAndLod(0, 0, 0.35, 1280, 820);
		assert.strictEqual(worldEl.classList.contains('zoom-lod-mid'), false);
		assert.strictEqual(worldEl.classList.contains('zoom-lod-low'), true);
	});

	test('2. scaleX(--ade-ctx-ratio), FinOps compact telemetry on 344x188 card, and Float32Array LUT 0-getPointAtLength', () => {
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

		const snap = createSnapshot(false);
		const graph = buildProjectOrchestrationGraph(snap, {});
		const positions = new Map<string, IMissionNodePosition>([
			['ag_1', { x: 400, y: 200 }],
			['ag_2', { x: 400, y: 520 }],
		]);
		const usage = buildContextUsageSnapshot({
			usedTokens: 100_000,
			inputTokens: 20_000,
			cacheReadTokens: 80_000,
			outputTokens: 5_000,
			model: 'claude-opus-4-6',
			engine: 'claude',
		});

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
			contextUsageByAgentId: new Map([['ag_1', usage]]),
		}, true);

		const card1 = renderer.getCardElement('ag_1')!;
		const ctxFill = card1.querySelector<HTMLElement>('.ade-mission-ctx-fill')!;
		assert.strictEqual(ctxFill.style.width, '', 'CTX fill bar must use --ade-ctx-ratio scaleX instead of inline width');
		assert.ok(Number.parseFloat(ctxFill.style.getPropertyValue('--ade-ctx-ratio')) > 0.4);

		const finopsEl = card1.querySelector<HTMLElement>('[data-ade-finops-telemetry="ag_1"]')!;
		assert.strictEqual(finopsEl.hidden, false);
		assert.ok(finopsEl.textContent?.includes('$'), 'FinOps telemetry must include USD cost');
		assert.ok(finopsEl.textContent?.includes('Cache 80%'), 'FinOps telemetry must include Cache %');

		// Float32Array LUT accuracy + 0 getPointAtLength() calls in ticket flow
		const lut = buildPolylineArcLengthLut([
			{ x: 0, y: 0 },
			{ x: 100, y: 0 },
			{ x: 100, y: 100 },
		]);
		assert.strictEqual(lut.totalLength, 200);
		assert.deepStrictEqual(sampleArcLengthLut(lut, 50), { x: 50, y: 0 });
		assert.deepStrictEqual(sampleArcLengthLut(lut, 150), { x: 100, y: 50 });

		const edgeHandle = renderer.getAllEdgeHandles()[0]!;
		let getPointAtLengthCalls = 0;
		edgeHandle.path.getPointAtLength = () => {
			getPointAtLengthCalls++;
			return new DOMPoint(0, 0);
		};
		let now = 1000;
		renderer.ticketFlow.setClock({
			now: () => now,
			requestFrame: () => 1,
			cancelFrame: () => { },
		});
		const started = renderer.triggerTicketTransferAnimation({
			project_id: 'proj_120hz',
			transfer_group_id: 'tg_1',
			ticket_id: 'tk_1',
			task_id: 't_1',
			origin_from_id: 'ag_1',
			target_to_id: 'ag_2',
			transferred_at: 1000,
			hops: [{
				hop_seq: 1,
				total_hops: 1,
				hop_from_id: 'ag_1',
				hop_to_id: 'ag_2',
				edge_pair_key: edgeHandle.edgePairKey,
			}],
		});
		assert.strictEqual(started, true);
		now = 2500;
		renderer.ticketFlow.reconcileNow();
		assert.strictEqual(getPointAtLengthCalls, 0, 'Particle rAF must make 0 getPointAtLength() calls');
	});

	test('3. Critically-damped spring convergence, alignment math, SVG export, minimap wheel/pulse & localLayoutCommitToken', async () => {
		// Critically-damped spring (omega = 26, zeta = 1.0) converges monotonically with zero overshoot
		let val = 0;
		let vel = 0;
		const target = 500;
		for (let i = 0; i < 120; i++) {
			const next = stepCriticallyDampedSpring(val, vel, target, 26, 1 / 120);
			assert.ok(next.value <= target + 0.001, `Spring must not overshoot target (${next.value})`);
			val = next.value;
			vel = next.velocity;
		}
		assert.ok(Math.abs(val - target) < 0.01);

		// Multi-select alignment math
		const posMap = new Map<string, IMissionNodePosition>([
			['a', { x: 100, y: 120 }],
			['b', { x: 260, y: 240 }],
			['c', { x: 500, y: 360 }],
		]);
		const alignedLeft = computeAlignedNodePositions(new Set(['a', 'b', 'c']), posMap, 'left');
		assert.strictEqual(alignedLeft['b'].x, 100);
		assert.strictEqual(alignedLeft['c'].x, 100);
		const distH = computeAlignedNodePositions(new Set(['a', 'b', 'c']), posMap, 'dist-h');
		assert.strictEqual(distH['b'].x, 300);

		// SVG export string
		const snap = createSnapshot(false);
		const graph = buildProjectOrchestrationGraph(snap, {});
		const svgStr = buildCanvasExportSvgString(graph.nodes, graph.edges, new Map([
			['ag_1', { x: 400, y: 200 }],
			['ag_2', { x: 400, y: 520 }],
		]), 'Test Export');
		assert.ok(svgStr.startsWith('<svg '));
		assert.ok(svgStr.includes('Lead One'));

		// Minimap wheel zoom & active pulse dots
		hostContainer = append(mainWindow.document.body, $('.monaco-workbench'));
		const bodyEl = append(hostContainer, $('.ade-mission-body'));
		let lastZoomFactor = 0;
		const minimap = store.add(new AdeMissionMinimap(bodyEl, {
			onNavigateToWorldCenter: () => { },
			onZoomByFactor: f => { lastZoomFactor = f; },
		}));
		minimap.syncGraph(
			graph.nodes,
			graph.edges,
			new Map([['ag_1', { x: 400, y: 200 }], ['ag_2', { x: 400, y: 520 }]]),
			new Set(),
			{ nodeStates: { ag_1: 'active', ag_2: 'idle' } },
		);
		assert.strictEqual(bodyEl.querySelectorAll('.ade-mission-minimap-pulse-dot').length, 1);
		bodyEl.querySelector('.ade-mission-minimap')!.dispatchEvent(new WheelEvent('wheel', { deltaY: -100, cancelable: true }));
		assert.ok(lastZoomFactor > 1);

		// AdeEngineeringGraphActions localLayoutCommitToken suppresses echo
		let refreshCalls = 0;
		const actions = new AdeEngineeringGraphActions(
			{
				uiUpdateCanvasLayout: async () => { },
			} as unknown as ConstructorParameters<typeof AdeEngineeringGraphActions>[0],
			undefined,
			undefined,
			new EngineeringHistoryStore(),
			{
				getProjectId: () => 'proj_120hz',
				getProjectSnapshot: () => snap,
				getCurrentPositionsObject: () => ({ ag_1: { x: 400, y: 200 } }),
				applyOptimisticPositions: () => { },
				onFeedback: () => { },
				onRefreshSnapshot: async () => { refreshCalls++; },
			},
		);
		await actions.commitPositionsChange(
			{ ag_1: { x: 400, y: 200 } },
			{ ag_1: { x: 460, y: 220 } },
			'Drag',
		);
		assert.strictEqual(actions.getLocalLayoutCommitToken(), 1);
		assert.strictEqual(actions.shouldSuppressPositionEcho(), true);
		assert.strictEqual(refreshCalls, 0, 'Successful drag commit must not force redundant snapshot reload');
	});
});
