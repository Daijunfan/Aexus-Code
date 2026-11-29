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
	buildMinimapSyncPayload,
	buildStaffNodeContextMenuItems,
	installEngineeringCanvasInteractions,
} from '../../browser/adeEngineeringViewLinkage.js';
import {
	AdeMissionCanvasRenderer,
	ORCH_STAFF_CARD_HEIGHT,
	ORCH_STAFF_CARD_WIDTH,
	ORCH_WHITEBOARD_CARD_HEIGHT,
	ORCH_WHITEBOARD_CARD_WIDTH,
} from '../../browser/adeMissionCanvasRenderer.js';
import { AdeMissionHostCatalog } from '../../browser/adeMissionHostCatalog.js';
import { AdeMissionMinimap } from '../../browser/adeMissionMinimap.js';
import '../../browser/media/adeMissionCanvas.css';
import '../../browser/media/adeMissionEdges.css';
import '../../browser/media/adeMissionCards.css';

suite('ADE Canvas Extreme Performance, Clean Architectural Card UI & Zero Giant Department Background', () => {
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

	function createFixtureSnapshot(): IAdeProjectSnapshot {
		return {
			meta: {
				project_id: 'proj_perf',
				folder_id: 'fld_perf',
				folder_uri: 'file:///workspace/perf',
				name: 'Perf Suite',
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
					agent_id: 'ag_root',
					project_id: 'proj_perf',
					name: 'Root Architect',
					role_summary: 'System architecture lead',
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
					agent_id: 'ag_left',
					project_id: 'proj_perf',
					name: 'SecOps Lead',
					role_summary: 'Security auditing',
					parent_id: 'ag_root',
					level: 2,
					is_top_role: false,
					host: 'local',
					engine: 'codex',
					model: 'gpt-6-luna',
					effort: 'xhigh',
					session_started: true,
					session_phase: 'started',
					excluded_dept_ids: [],
					native_session_id: 's2',
					last_read_doc_rev: 1,
					token_gen: 1,
					created_at: 1,
					updated_at: 2,
				},
				{
					agent_id: 'ag_right',
					project_id: 'proj_perf',
					name: 'Infra Lead',
					role_summary: 'Distributed runtime',
					parent_id: 'ag_root',
					level: 2,
					is_top_role: false,
					host: 'local',
					engine: 'pi',
					model: 'deepseek-v4-pro',
					effort: 'medium',
					session_started: true,
					session_phase: 'started',
					excluded_dept_ids: [],
					native_session_id: 's3',
					last_read_doc_rev: 1,
					token_gen: 1,
					created_at: 1,
					updated_at: 2,
				},
				{
					agent_id: 'ag_right_leaf',
					project_id: 'proj_perf',
					name: 'Storage Worker',
					role_summary: 'SQLite & SSH engine',
					parent_id: 'ag_right',
					level: 3,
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
				},
			],
			deleted_agents: [],
			departments: [
				{
					dept_id: 'dept_sec',
					project_id: 'proj_perf',
					name: 'Security Dept',
					root_agent_id: 'ag_left',
					parent_dept_id: null,
					board_permissions: {},
					created_by: 'human',
					created_at: 1,
					updated_at: 2,
				},
				{
					dept_id: 'dept_infra',
					project_id: 'proj_perf',
					name: 'Infra Dept',
					root_agent_id: 'ag_right',
					parent_dept_id: null,
					board_permissions: {},
					created_by: 'human',
					created_at: 1,
					updated_at: 2,
				},
			],
			whiteboards: [
				{
					board_id: 'wb_sec',
					project_id: 'proj_perf',
					name: 'Sec Whiteboard',
					owner_id: 'ag_left',
					dept_id: 'dept_sec',
					storage_host: 'local',
					migration_state: 'idle',
					migration_epoch: 1,
					tag_categories: ['audit', 'cve'],
					created_at: 1,
					updated_at: 2,
				},
			],
			board_grants: [],
			tickets: [],
			edge_latest_transfer_at: {},
		};
	}

	test('1. Giant department background boxes are completely suppressed on canvas & minimap while card department pill & context menu retain full management', () => {
		hostContainer = append(mainWindow.document.body, $('.monaco-workbench'));
		hostContainer.style.position = 'fixed';
		hostContainer.style.inset = '0';
		hostContainer.style.width = '1280px';
		hostContainer.style.height = '820px';

		const bodyEl = append(hostContainer, $('.ade-mission-body.ade-eng-body'));
		const viewportEl = append(bodyEl, $('.ade-mission-viewport'));
		const worldEl = append(viewportEl, $('.ade-mission-world.ade-eng-world'));
		const emptyEl = append(viewportEl, $('.ade-mission-empty-hint'));

		const storage = store.add(new InMemoryStorageService());
		const catalog = store.add(new AdeMissionHostCatalog(storage, undefined, undefined, undefined, undefined));
		const openedDepts: string[] = [];
		const openedSessions: string[] = [];

		const renderer = store.add(new AdeMissionCanvasRenderer(worldEl, emptyEl, catalog, {
			onHoverNode: id => renderer.setHoveredNode(id),
			onOpenModelPopover: () => { },
			onOpenEnginePopover: () => { },
			onOpenDepartmentById: deptId => openedDepts.push(deptId),
			onOpenAgentSession: id => openedSessions.push(id),
			onStartNodeDrag: () => { },
			onDragNodeMove: () => { },
			onEndNodeDrag: () => { },
			getNodePosition: () => undefined,
			getZoom: () => 1,
		}));

		const minimap = store.add(new AdeMissionMinimap(bodyEl, {
			onNavigateToWorldCenter: () => { },
		}));

		const snapshot = createFixtureSnapshot();
		const graph = buildProjectOrchestrationGraph(snapshot, {});
		const positions = new Map<string, IMissionNodePosition>([
			['ag_root', { x: 520, y: 130 }],
			['ag_left', { x: 240, y: 380 }],
			['wb_sec', { x: 240, y: 610 }],
			['ag_right', { x: 840, y: 380 }],
			['ag_right_leaf', { x: 840, y: 640 }],
		]);

		renderer.syncGraph({
			direction: 'TD',
			layoutMode: 'td',
			nodes: graph.nodes,
			edges: graph.edges,
			departments: graph.departments,
			positions,
			agentNodesById: new Map(snapshot.agents.map(a => [a.agent_id, a])),
			whiteboardsById: new Map(snapshot.whiteboards.map(w => [w.board_id, w])),
			tickets: [],
		}, true);

		assert.strictEqual(renderer.getLastDepartmentBounds().length, 0, 'Department bounding boxes must be empty');
		assert.strictEqual(worldEl.querySelectorAll('.ade-orch-dept-region, .ade-orch-dept-frame, .ade-orch-dept-pill-group').length, 0, 'Zero SVG department background regions may be rendered');
		assert.strictEqual(worldEl.querySelectorAll('.ade-mission-clamp').length, 0, 'Zero legacy corner clamps may be rendered on redesigned cards');

		const minimapPayload = buildMinimapSyncPayload(graph.nodes, snapshot, undefined, renderer.getLastDepartmentBounds());
		minimap.syncGraph(graph.nodes, graph.edges, positions, new Set(), minimapPayload);
		assert.strictEqual(bodyEl.querySelectorAll('.ade-mission-minimap-dept').length, 0, 'Zero department frames may be rendered in minimap');

		// Verify card dimensions & clickable department badge
		const leftCard = renderer.getCardElement('ag_left')!;
		const wbCard = renderer.getCardElement('wb_sec')!;
		assert.strictEqual(Math.round(leftCard.getBoundingClientRect().width), ORCH_STAFF_CARD_WIDTH);
		assert.strictEqual(Math.round(leftCard.getBoundingClientRect().height), ORCH_STAFF_CARD_HEIGHT);
		assert.strictEqual(Math.round(wbCard.getBoundingClientRect().width), ORCH_WHITEBOARD_CARD_WIDTH);
		assert.strictEqual(Math.round(wbCard.getBoundingClientRect().height), ORCH_WHITEBOARD_CARD_HEIGHT);

		const deptBtn = leftCard.querySelector<HTMLButtonElement>('button.ade-orch-dept-pill.is-clickable')!;
		assert.ok(deptBtn, 'Staff card in department must expose clickable department badge');
		deptBtn.click();
		deptBtn.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
		assert.deepStrictEqual(openedDepts, ['dept_sec']);
		assert.strictEqual(openedSessions.length, 0, 'Clicking/double-clicking department pill must not open chat session');

		// Verify staff context menu includes department management actions
		let editedDeptId = '';
		const menuItems = buildStaffNodeContextMenuItems({
			snapshot,
			agent: snapshot.agents[1],
			onOpenSession: () => { },
			onEditAgent: () => { },
			onRecruitSubordinate: () => { },
			onCreateDepartmentHere: () => { },
			onEditDepartment: d => { editedDeptId = d.dept_id; },
			onCreateDeptWhiteboard: () => { },
			onDissolveDepartment: () => { },
			onRenameInline: () => { },
			onPickColor: () => { },
			onDeleteAgent: () => { },
		});
		const editDeptItem = menuItems.find(i => i.id === 'edit-dept');
		assert.ok(editDeptItem, 'Staff context menu must include edit-dept item');
		editDeptItem.run();
		assert.strictEqual(editedDeptId, 'dept_sec');
	});

	test('2. O(1) streaming context meter patch & leading-edge rAF coalesced drag leave unrelated edges untouched', () => {
		hostContainer = append(mainWindow.document.body, $('.monaco-workbench'));
		const viewportEl = append(hostContainer, $('.ade-mission-viewport'));
		viewportEl.style.width = '1280px';
		viewportEl.style.height = '820px';
		const marqueeBoxEl = append(viewportEl, $('.ade-mission-marquee'));
		const worldEl = append(viewportEl, $('.ade-mission-world.ade-eng-world'));
		const emptyEl = append(viewportEl, $('.ade-mission-empty-hint'));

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

		const snapshot = createFixtureSnapshot();
		const graph = buildProjectOrchestrationGraph(snapshot, {});
		const positions = new Map<string, IMissionNodePosition>([
			['ag_root', { x: 520, y: 120 }],
			['ag_left', { x: 180, y: 380 }],
			['wb_sec', { x: 180, y: 620 }],
			['ag_right', { x: 920, y: 380 }],
			['ag_right_leaf', { x: 920, y: 660 }],
		]);

		renderer.syncGraph({
			direction: 'TD',
			layoutMode: 'td',
			nodes: graph.nodes,
			edges: graph.edges,
			departments: graph.departments,
			positions,
			agentNodesById: new Map(snapshot.agents.map(a => [a.agent_id, a])),
			whiteboardsById: new Map(snapshot.whiteboards.map(w => [w.board_id, w])),
			tickets: [],
		}, true);

		// Verify O(1) patchStaffContextUsage updates Context row without rebuilding card DOM
		const rootCardBefore = renderer.getCardElement('ag_root')!;
		const ctxMap = new Map([
			['ag_root', buildContextUsageSnapshot({ usedTokens: 96000, model: 'claude-opus-4-6', engine: 'claude', isStreaming: true })],
		]);
		renderer.patchStaffContextUsage(ctxMap, new Map([['ag_root', 'working']]));
		assert.strictEqual(renderer.getCardElement('ag_root'), rootCardBefore, 'Card DOM must not be recreated during streaming context update');
		const ctxRow = rootCardBefore.querySelector<HTMLElement>('[data-ade-ctx-meter="ag_root"]')!;
		assert.strictEqual(ctxRow.getAttribute('data-ctx-used'), '96000');
		assert.strictEqual(ctxRow.getAttribute('data-ctx-pct'), '48');

		// Dragging ag_left on the far left leaves distant ag_right -> ag_right_leaf edge untouched
		const distantEdge = renderer.getAllEdgeHandles().find(h => h.fromId === 'ag_right' && h.toId === 'ag_right_leaf')!;
		const distantPathBefore = distantEdge.path.getAttribute('d');
		renderer.updateDraggedNodesPositions(new Map([['ag_left', { x: 205, y: 395 }]]), 'ag_left');
		assert.strictEqual(distantEdge.path.getAttribute('d'), distantPathBefore);

		// Leading-edge + rAF coalescing: 5 rapid pointermoves in the same frame trigger only 1 synchronous leading update before rAF
		let cameraCalls = 0;
		let pan = { x: 80, y: 72 };
		let zoom = 1;
		installEngineeringCanvasInteractions(
			{
				viewportEl,
				marqueeBoxEl,
				getZoom: () => zoom,
				getPan: () => pan,
				setCamera: (nx, ny, nz) => {
					cameraCalls++;
					pan = { x: nx, y: ny };
					zoom = nz;
				},
				getNodes: () => graph.nodes,
				getPositions: () => positions,
				getSelectedNodeIds: () => new Set(),
				setSelectedNodesAndEdge: () => { },
				onBlankCanvasClick: () => { },
				onBlankCanvasContextMenu: () => { },
				onDismissTransientContextMenuOnly: () => { },
				onUpdateLivePositions: () => { },
				onRenderSnapGuides: () => { },
				onCommitPositionsChange: () => { },
				onSetConnectPreview: () => { },
				onReparentAgent: () => { },
				onSpawnSubordinateAtWorldPos: () => { },
			},
			store,
			{ minZoom: 0.25, maxZoom: 2.5 },
		);

		viewportEl.dispatchEvent(new PointerEvent('pointerdown', { button: 0, pointerId: 1, clientX: 500, clientY: 400, bubbles: true }));
		for (let i = 1; i <= 5; i++) {
			viewportEl.dispatchEvent(new PointerEvent('pointermove', { pointerId: 1, clientX: 500 + i * 10, clientY: 400 + i * 6, bubbles: true }));
		}
		assert.strictEqual(cameraCalls, 1, 'Intra-frame pointermove burst must coalesce after leading-edge update');
		viewportEl.dispatchEvent(new PointerEvent('pointerup', { button: 0, pointerId: 1, clientX: 550, clientY: 430, bubbles: true }));
		assert.strictEqual(cameraCalls, 2, 'pointerup must flush final coalesced delta synchronously');
		assert.strictEqual(pan.x, 130);
		assert.strictEqual(pan.y, 102);
	});
});
