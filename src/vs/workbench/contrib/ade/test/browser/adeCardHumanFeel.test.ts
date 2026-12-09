/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { $, append } from '../../../../../base/browser/dom.js';
import { mainWindow } from '../../../../../base/browser/window.js';
import { DisposableStore } from '../../../../../base/common/lifecycle.js';
import { Event } from '../../../../../base/common/event.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { IAdeCloudHost, IAdeCloudHostBackendService } from '../../../../../platform/ade/common/adeCloudHosts.js';
import { IAdeControlCenterService, IAdeUiCreateAgentInput, IAdeUiEditAgentInput } from '../../../../../platform/ade/common/adeControlCenterIpc.js';
import {
	IAdeAgentNode,
	IAdeProjectSnapshot,
	IAdeWhiteboard,
} from '../../../../../platform/ade/common/adeModels.js';
import {
	buildProjectOrchestrationGraph,
	computeOrchestrationLayoutPositions,
} from '../../../../../platform/ade/common/adeOrchestrationLayout.js';
import { InMemoryStorageService } from '../../../../../platform/storage/common/storage.js';
import '../../../../browser/media/aexusGlassSelect.css';
import '../../browser/media/adeMissionCanvas.css';
import '../../browser/media/adeMissionEdges.css';
import '../../browser/media/adeMissionCards.css';
import '../../browser/media/adeMissionOverlays.css';
import {
	buildContextUsageSnapshot,
	IAdeAgentContextUsage,
	recordAdeTurnContextUsage,
} from '../../browser/adeContextUsageTracker.js';
import { installEngineeringCanvasInteractions } from '../../browser/adeEngineeringViewLinkage.js';
import {
	ADE_CARD_INTERACTIVE_SELECTOR,
	AdeMissionCanvasRenderer,
	ORCH_STAFF_CARD_HEIGHT,
	ORCH_STAFF_CARD_WIDTH,
	ORCH_WHITEBOARD_CARD_HEIGHT,
	ORCH_WHITEBOARD_CARD_WIDTH,
} from '../../browser/adeMissionCanvasRenderer.js';
import { AdeMissionHostCatalog } from '../../browser/adeMissionHostCatalog.js';
import {
	AdeMissionPopovers,
} from '../../browser/adeMissionPopovers.js';
import { setAdeDisplayLanguageOverride } from '../../common/adeLocalization.js';

function makeStaffAgent(overrides: Partial<IAdeAgentNode> & { readonly agent_id: string; readonly name: string }): IAdeAgentNode {
	const now = 1_764_100_000_000;
	return {
		project_id: 'proj_human_feel',
		level: 1,
		is_top_role: false,
		parent_id: null,
		role_summary: 'Distributed runtime engineer',
		host: 'local',
		engine: 'codex',
		model: 'openai/gpt-5.3-codex',
		effort: 'high',
		session_phase: 'unstarted',
		session_started: false,
		excluded_dept_ids: [],
		last_read_doc_rev: 1,
		token_gen: 1,
		created_at: now,
		updated_at: now,
		...overrides,
	};
}

function makeHumanFeelSnapshot(): IAdeProjectSnapshot {
	const now = 1_764_100_000_000;
	const l1 = makeStaffAgent({
		agent_id: 'agent_l1',
		name: 'Architecture Lead',
		level: 1,
		is_top_role: true,
		parent_id: null,
		host: 'local',
		engine: 'claude',
		model: 'anthropic/claude-sonnet-4-6',
		effort: 'medium',
		session_phase: 'unstarted',
		session_started: false,
	});
	const l2Started = makeStaffAgent({
		agent_id: 'agent_l2',
		name: 'Kernel Specialist',
		level: 2,
		is_top_role: false,
		parent_id: 'agent_l1',
		host: '10.0.12.77',
		engine: 'codex',
		model: 'anthropic/claude-sonnet-4-6',
		effort: 'high',
		session_phase: 'started',
		session_started: true,
	});
	const wb: IAdeWhiteboard = {
		board_id: 'wb_sec',
		project_id: 'proj_human_feel',
		name: 'RedTeam Shared Ops',
		owner_id: 'agent_l1',
		dept_id: null,
		storage_host: 'kali-redteam-01',
		migration_state: 'idle',
		migration_epoch: 0,
		tag_categories: ['recon', 'cve'],
		created_at: now,
		updated_at: now,
	};

	return {
		meta: {
			project_id: 'proj_human_feel',
			folder_id: 'fld_human_feel',
			folder_uri: 'file:///workspace/human-feel',
			name: 'Card Human Feel Suite',
			cross_host_ticket_storage: 'local',
			ticket_migration_epoch: 0,
			ticket_migration_state: 'idle',
			layout_direction: 'TD',
			created_at: now,
			updated_at: now,
		},
		hosts: [
			{
				host_id: 'h_ubuntu_gpu',
				ip: '10.0.12.88',
				ssh_alias: 'gpu-ubuntu-01',
				name: 'Ubuntu GPU Cluster',
				os_kind: 'linux',
			},
			{
				host_id: 'h_kali_red',
				ip: '10.0.12.77',
				ssh_alias: 'kali-redteam-01',
				name: 'Kali RedTeam Box',
				os_kind: 'linux',
			},
			{
				host_id: 'h_win_lab',
				ip: '10.0.12.99',
				ssh_alias: 'win-build-02',
				name: 'Windows Build Node',
				os_kind: 'windows',
			},
		],
		agents: [l1, l2Started],
		deleted_agents: [],
		departments: [],
		whiteboards: [wb],
		board_grants: [
			{
				board_id: 'wb_sec',
				agent_id: 'agent_l2',
				permission: 'read_write',
				granted_by: 'agent_l1',
				updated_at: now,
			},
		],
		tickets: [],
		edge_latest_transfer_at: {},
	};
}

function centerOf(el: Element): { readonly cx: number; readonly cy: number; readonly rect: DOMRect } {
	const rect = el.getBoundingClientRect();
	return {
		cx: Math.round((rect.left + rect.right) / 2),
		cy: Math.round((rect.top + rect.bottom) / 2),
		rect,
	};
}

function rectsOverlap(a: DOMRect, b: DOMRect): boolean {
	return a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
}

/**
 * Simulates a real human pointer press + click at viewport coordinates `(cx, cy)`
 * by resolving the live hit target via `document.elementFromPoint(cx, cy)` and firing
 * `pointerdown -> mousedown -> pointerup -> mouseup -> click`.
 */
function dispatchRealClickSequenceAt(cx: number, cy: number, detail = 1): Element {
	const downHit = mainWindow.document.elementFromPoint(cx, cy);
	assert.ok(downHit, `Expected hit element at (${cx}, ${cy})`);

	downHit.dispatchEvent(new mainWindow.PointerEvent('pointerdown', {
		bubbles: true,
		cancelable: true,
		composed: true,
		pointerId: 1,
		pointerType: 'mouse',
		isPrimary: true,
		button: 0,
		buttons: 1,
		clientX: cx,
		clientY: cy,
	}));
	downHit.dispatchEvent(new mainWindow.MouseEvent('mousedown', {
		bubbles: true,
		cancelable: true,
		composed: true,
		button: 0,
		buttons: 1,
		detail,
		clientX: cx,
		clientY: cy,
	}));

	const upHit = mainWindow.document.elementFromPoint(cx, cy) ?? downHit;
	upHit.dispatchEvent(new mainWindow.PointerEvent('pointerup', {
		bubbles: true,
		cancelable: true,
		composed: true,
		pointerId: 1,
		pointerType: 'mouse',
		isPrimary: true,
		button: 0,
		buttons: 0,
		clientX: cx,
		clientY: cy,
	}));
	upHit.dispatchEvent(new mainWindow.MouseEvent('mouseup', {
		bubbles: true,
		cancelable: true,
		composed: true,
		button: 0,
		buttons: 0,
		detail,
		clientX: cx,
		clientY: cy,
	}));
	upHit.dispatchEvent(new mainWindow.MouseEvent('click', {
		bubbles: true,
		cancelable: true,
		composed: true,
		button: 0,
		buttons: 0,
		detail,
		clientX: cx,
		clientY: cy,
	}));
	return downHit;
}

/**
 * Simulates a rapid human double-click at viewport coordinates `(cx, cy)`:
 * click #1 -> click #2 -> `dblclick`.
 */
function dispatchRealDoubleClickSequenceAt(cx: number, cy: number): Element {
	const firstHit = dispatchRealClickSequenceAt(cx, cy, 1);
	const secondHit = dispatchRealClickSequenceAt(cx, cy, 2);
	secondHit.dispatchEvent(new mainWindow.MouseEvent('dblclick', {
		bubbles: true,
		cancelable: true,
		composed: true,
		button: 0,
		buttons: 0,
		detail: 2,
		clientX: cx,
		clientY: cy,
	}));
	return firstHit;
}

suite('ADE Staff & Whiteboard Card Commercial UX, Kali Icon, Hover Flow, Zoom & Context Usage Suite', () => {
	const store = ensureNoDisposablesAreLeakedInTestSuite();

	function mountInteractiveCanvas() {
		setAdeDisplayLanguageOverride('zh-cn');
		store.add({ dispose: () => setAdeDisplayLanguageOverride(undefined) });

		const workbench = append(mainWindow.document.body, $('.monaco-workbench.vs-dark'));
		workbench.style.position = 'fixed';
		workbench.style.left = '0';
		workbench.style.top = '0';
		workbench.style.width = '1440px';
		workbench.style.height = '900px';
		workbench.style.zIndex = '99999';
		store.add({ dispose: () => workbench.remove() });

		const editorEl = append(workbench, $('.ade-mission-editor.ade-eng-editor'));
		editorEl.style.position = 'relative';
		editorEl.style.width = '1440px';
		editorEl.style.height = '900px';

		const bodyEl = append(editorEl, $('.ade-mission-body.ade-eng-body'));
		bodyEl.style.position = 'relative';
		bodyEl.style.width = '1440px';
		bodyEl.style.height = '900px';

		const viewportEl = append(bodyEl, $('.ade-mission-viewport'));
		viewportEl.style.position = 'relative';
		viewportEl.style.width = '1440px';
		viewportEl.style.height = '900px';

		const worldEl = append(viewportEl, $('.ade-mission-world.ade-eng-world'));
		worldEl.style.position = 'absolute';
		worldEl.style.left = '-200px';
		worldEl.style.top = '-220px';

		const emptyHintEl = append(viewportEl, $('.ade-mission-empty-hint'));
		emptyHintEl.hidden = true;
		const marqueeBoxEl = append(viewportEl, $('.ade-mission-marquee'));
		marqueeBoxEl.hidden = true;

		let currentSnap = makeHumanFeelSnapshot();
		let contextUsageByAgentId = new Map<string, IAdeAgentContextUsage>();
		const editCalls: IAdeUiEditAgentInput[] = [];
		const openSessionCalls: Array<{ readonly agentId: string; readonly side: boolean }> = [];
		const openWbCalls: Array<{ readonly boardId: string; readonly initialTag?: string }> = [];
		const selectedNodeIds = new Set<string>();
		let dragStartCount = 0;
		let manageCloudHostsCount = 0;

		const sshHosts: readonly IAdeCloudHost[] = [
			{
				id: 'ssh_generic_same_ip',
				alias: '10.0.12.77',
				name: '10.0.12.77',
				hostName: '10.0.12.77',
				port: 22,
				os: 'linux',
				source: 'ssh-config',
				recentDirectories: [],
				createdAt: 1,
				updatedAt: 1,
			},
			{
				id: 'h_kali_red',
				alias: 'kali-redteam-01',
				name: 'Kali RedTeam Box',
				hostName: '10.0.12.77',
				port: 22,
				os: 'linux',
				user: 'kali',
				source: 'user',
				recentDirectories: ['/home/kali/redteam'],
				createdAt: 1,
				updatedAt: 1,
			},
			{
				id: 'h_ubuntu_gpu',
				alias: 'gpu-ubuntu-01',
				name: 'Ubuntu GPU Cluster',
				hostName: '10.0.12.88',
				port: 22,
				os: 'linux',
				user: 'ubuntu',
				source: 'user',
				recentDirectories: ['/home/ubuntu/workspace'],
				createdAt: 1,
				updatedAt: 1,
			},
		];

		const fakeCloudHostService = {
			_serviceBrand: undefined,
			onDidChangeHosts: Event.None,
			listHosts: async () => sshHosts,
		} as unknown as IAdeCloudHostBackendService;

		const fakeControlCenter = {
			_serviceBrand: undefined,
			onDidChangeProjectSnapshot: Event.None,
			onDidTransferTicket: Event.None,
			onDidEnqueueOutbox: Event.None,
			onDidCancelOutboxTickets: Event.None,
			onDidDisposeAgentRuntime: Event.None,
			probeEngines: async (host: string) => {
				if (host === 'gpu-ubuntu-01') {
					return ['claude', 'codex', 'kilo'];
				}
				return ['claude', 'codex', 'gemini', 'kilo'];
			},
			probeModels: async (_host: string, engine: string) => {
				if (engine === 'claude') {
					return {
						models: ['anthropic/claude-opus-4-6', 'anthropic/claude-sonnet-4-6'],
						efforts: ['low', 'medium', 'high', 'max'],
					};
				}
				return {
					models: ['openai/gpt-5.3-codex', 'anthropic/claude-opus-4-6', 'deepseek/deepseek-reasoner'],
					efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
				};
			},
		} as unknown as IAdeControlCenterService;

		const storage = store.add(new InMemoryStorageService());
		const hostCatalog = store.add(new AdeMissionHostCatalog(storage, undefined, fakeCloudHostService, undefined, fakeControlCenter));

		const popovers = store.add(new AdeMissionPopovers(bodyEl, hostCatalog, {
			getProjectSnapshot: () => currentSnap,
			onCreateAgent: async () => currentSnap.agents[0],
			onEditAgent: async input => {
				editCalls.push(input);
				currentSnap = {
					...currentSnap,
					agents: currentSnap.agents.map(ag => ag.agent_id !== input.agentId ? ag : {
						...ag,
						...(input.host !== undefined ? { host: input.host } : {}),
						...(input.engine !== undefined ? { engine: input.engine as IAdeAgentNode['engine'] } : {}),
						...(input.model !== undefined ? { model: input.model } : {}),
						...(input.effort !== undefined ? { effort: input.effort } : {}),
					}),
				};
				return currentSnap.agents.find(a => a.agent_id === input.agentId);
			},
			onOpenAgentSession: (agentId, side) => {
				openSessionCalls.push({ agentId, side });
			},
			onManageCloudHosts: () => {
				manageCloudHostsCount++;
			},
		}));

		const inlineSendCalls: Array<{ readonly agentId: string; readonly prompt: string }> = [];
		const inlineCancelCalls: string[] = [];
		const inlineFocusStates: boolean[] = [];

		const renderer = store.add(new AdeMissionCanvasRenderer(worldEl, emptyHintEl, hostCatalog, {
			onHoverNode: nodeId => renderer.setHoveredNode(nodeId),
			onSelectNode: (nodeId, additive) => {
				if (!additive) {
					selectedNodeIds.clear();
				}
				if (nodeId) {
					selectedNodeIds.add(nodeId);
				}
				renderer.setSelectedState(selectedNodeIds, undefined);
			},
			onOpenModelPopover: (nodeId, agent, eng, anchorEl, opts) => {
				popovers.openModelPopover(nodeId, agent, eng, anchorEl, opts);
			},
			onOpenEffortPopover: (nodeId, agent, eng, anchorEl, opts) => {
				popovers.openEffortPopover(nodeId, agent, eng, anchorEl, opts);
			},
			onOpenEnginePopover: (nodeId, agent, eng, anchorEl, opts) => {
				popovers.openEnginePopover(nodeId, agent, eng, anchorEl, opts);
			},
			onOpenHostPopover: (nodeId, agent, rawHost, anchorEl, opts) => {
				popovers.openHostPopover(nodeId, agent, rawHost, anchorEl, opts);
			},
			onOpenStaffEditPopover: (node, anchorEl) => {
				const ag = currentSnap.agents.find(a => a.agent_id === node.id);
				if (ag) {
					popovers.openEditAgentPopover(currentSnap, ag, anchorEl);
				}
			},
			onOpenWhiteboardPopover: (wb, _anchorEl, opts) => {
				openWbCalls.push({ boardId: wb.board_id, initialTag: opts?.initialTag });
			},
			onOpenAgentSession: (agentId, side) => {
				openSessionCalls.push({ agentId, side });
			},
			onSendInlinePrompt: (agentId, prompt) => {
				inlineSendCalls.push({ agentId, prompt });
			},
			onCancelInlinePrompt: agentId => {
				inlineCancelCalls.push(agentId);
			},
			onInlineInputFocusChange: focused => {
				inlineFocusStates.push(focused);
			},
			onStartNodeDrag: () => {
				dragStartCount++;
			},
			onDragNodeMove: () => { },
			onEndNodeDrag: () => { },
			getNodePosition: () => undefined,
			getZoom: () => 1,
		}));

		const renderSnapshot = (nextUsage?: Map<string, IAdeAgentContextUsage>) => {
			if (nextUsage) {
				contextUsageByAgentId = nextUsage;
			}
			const graph = buildProjectOrchestrationGraph(currentSnap);
			const positions = computeOrchestrationLayoutPositions(graph.nodes, graph.edges, graph.departments, {
				mode: 'td',
				direction: 'TD',
			});
			renderer.syncGraph({
				direction: 'TD',
				layoutMode: 'td',
				nodes: graph.nodes,
				edges: graph.edges,
				departments: graph.departments,
				positions,
				agentNodesById: new Map(currentSnap.agents.map(a => [a.agent_id, a])),
				whiteboardsById: new Map(currentSnap.whiteboards.map(w => [w.board_id, w])),
				tickets: currentSnap.tickets,
				contextUsageByAgentId,
			});
		};

		renderSnapshot();

		return {
			bodyEl,
			viewportEl,
			marqueeBoxEl,
			worldEl,
			renderer,
			popovers,
			hostCatalog,
			editCalls,
			openSessionCalls,
			openWbCalls,
			inlineSendCalls,
			inlineCancelCalls,
			inlineFocusStates,
			selectedNodeIds,
			getDragStartCount: () => dragStartCount,
			getManageCloudHostsCount: () => manageCloudHostsCount,
			renderSnapshot,
		};
	}

	test('1. Real 344x276 geometry & hitboxes: redundant open-chat button is removed; all 4 config pills + edit gear + inline chat composer fit cleanly with zero vertical clipping', () => {
		const { renderer } = mountInteractiveCanvas();
		const cardEl = renderer.getCardElement('agent_l2');
		assert.ok(cardEl, 'Started L2 staff card must be mounted');

		const cardRect = cardEl.getBoundingClientRect();
		assert.strictEqual(Math.round(cardRect.width), ORCH_STAFF_CARD_WIDTH);
		assert.strictEqual(Math.round(cardRect.height), ORCH_STAFF_CARD_HEIGHT);
		assert.strictEqual(ORCH_STAFF_CARD_HEIGHT, 276, 'Staff card height must be upgraded to 276px for inline chat & live output feed');
		const coreWell = cardEl.querySelector<HTMLElement>('.ade-mission-core-well')!;
		assert.ok(coreWell.scrollHeight <= coreWell.clientHeight + 1, `Core well must not clip vertically (${coreWell.scrollHeight} <= ${coreWell.clientHeight})`);
		const footer = cardEl.querySelector<HTMLElement>('.ade-mission-node-footer')!;
		assert.ok(footer.getBoundingClientRect().bottom <= cardRect.bottom, 'Card footer must fit cleanly inside 276px card height');

		// Top-right redundant open-chat button MUST be removed since double-click opens session
		assert.strictEqual(cardEl.querySelector('button.ade-orch-open-chat-btn'), null, 'Redundant top-right open-chat button must be removed');

		const modelPill = cardEl.querySelector<HTMLButtonElement>('button.ade-mission-model-pill')!;
		const effortPill = cardEl.querySelector<HTMLButtonElement>('button.ade-mission-thinking-tag')!;
		const enginePill = cardEl.querySelector<HTMLButtonElement>('button.ade-mission-engine-pill')!;
		const hostPill = cardEl.querySelector<HTMLButtonElement>('button.ade-mission-host-pill')!;
		const editBtn = cardEl.querySelector<HTMLButtonElement>('button.ade-orch-card-edit-btn')!;
		const inlineSendBtn = cardEl.querySelector<HTMLButtonElement>('button.ade-card-inline-send')!;
		const inlineInput = cardEl.querySelector<HTMLInputElement>('input.ade-card-inline-input')!;

		assert.ok(inlineInput, 'Inline chat input must exist inside staff card');
		assert.strictEqual(inlineInput.getAttribute('data-ade-card-interactive'), 'true');
		assert.ok(inlineInput.matches(ADE_CARD_INTERACTIVE_SELECTOR));
		const inputRect = inlineInput.getBoundingClientRect();
		assert.ok(inputRect.width >= 160 && inputRect.height >= 18, `Inline chat input must have comfortable width & height (${inputRect.width}x${inputRect.height})`);
		assert.ok(inputRect.top >= cardRect.top && inputRect.bottom <= cardRect.bottom + 1, 'Inline chat input must fit inside card bounds');

		for (const [name, btn] of [
			['modelPill', modelPill],
			['effortPill', effortPill],
			['enginePill', enginePill],
			['hostPill', hostPill],
			['editBtn', editBtn],
			['inlineSendBtn', inlineSendBtn],
		] as const) {
			assert.ok(btn, `${name} must exist as a native button`);
			assert.strictEqual(btn.tagName, 'BUTTON', `${name} must be <button>`);
			assert.strictEqual(btn.disabled, false, `${name} must NOT be disabled even when session_started === true`);
			assert.strictEqual(btn.getAttribute('data-ade-card-interactive'), 'true');
			assert.ok(btn.matches(ADE_CARD_INTERACTIVE_SELECTOR));

			const { cx, cy, rect } = centerOf(btn);
			assert.ok(rect.width >= 16 && rect.height >= 16, `${name} must have a real clickable hitbox (${rect.width}x${rect.height})`);
			assert.ok(rect.left >= cardRect.left && rect.right <= cardRect.right + 1, `${name} must not overflow horizontally`);
			assert.ok(rect.top >= cardRect.top && rect.bottom <= cardRect.bottom + 1, `${name} must not overflow vertically`);

			const hit = mainWindow.document.elementFromPoint(cx, cy);
			assert.strictEqual(hit?.closest('button'), btn, `elementFromPoint center of ${name} must resolve to ${name}`);
		}

		assert.strictEqual(rectsOverlap(modelPill.getBoundingClientRect(), effortPill.getBoundingClientRect()), false, 'Model pill and Thinking Effort pill must be physically separate');
		assert.strictEqual(rectsOverlap(enginePill.getBoundingClientRect(), hostPill.getBoundingClientRect()), false, 'Engine pill and Host pill must be physically separate');
		assert.strictEqual(rectsOverlap(inlineInput.getBoundingClientRect(), inlineSendBtn.getBoundingClientRect()), false, 'Inline input and Send button must be physically separate');
	});

	test('2. Real pointer sequence on Model & Thinking Effort pills opens dedicated in-place popovers and triggers 0 session jumps even on rapid double-click', async () => {
		const { renderer, popovers, editCalls, openSessionCalls, getDragStartCount } = mountInteractiveCanvas();
		const cardEl = renderer.getCardElement('agent_l2')!;

		const modelPill = cardEl.querySelector<HTMLButtonElement>('button.ade-mission-model-pill')!;
		const effortPill = cardEl.querySelector<HTMLButtonElement>('button.ade-mission-thinking-tag')!;

		const modelCenter = centerOf(modelPill);
		dispatchRealClickSequenceAt(modelCenter.cx, modelCenter.cy);
		await new Promise(r => setTimeout(r, 0));

		assert.strictEqual(popovers.isOpen(), true, 'Model popover must open on single click');
		assert.strictEqual(popovers.popoverEl.classList.contains('is-model-popover'), true);
		assert.ok(popovers.popoverEl.querySelector('[data-ade-quick-model-search="true"]'), 'Model popover must provide real-time search');
		assert.ok(popovers.popoverEl.querySelector('[data-ade-select-group="Anthropic"]'), 'Model popover must render real vendor group headers');
		assert.strictEqual(openSessionCalls.length, 0, 'Clicking Model pill must NEVER open chat session');
		assert.strictEqual(getDragStartCount(), 0, 'Clicking Model pill must NEVER trigger card pointer-capture drag');

		const opusOption = popovers.popoverEl.querySelector<HTMLButtonElement>('[data-ade-model-option="anthropic/claude-opus-4-6"]')!;
		assert.ok(opusOption, 'Real probed Anthropic model must be selectable');
		opusOption.click();
		await new Promise(r => setTimeout(r, 0));
		assert.strictEqual(editCalls.length, 1);
		assert.strictEqual(editCalls[0].agentId, 'agent_l2');
		assert.strictEqual(editCalls[0].model, 'anthropic/claude-opus-4-6');
		assert.strictEqual(popovers.isOpen(), false);

		const effortCenter = centerOf(effortPill);
		dispatchRealClickSequenceAt(effortCenter.cx, effortCenter.cy);
		await new Promise(r => setTimeout(r, 0));

		assert.strictEqual(popovers.isOpen(), true, 'Dedicated Effort popover must open on single click');
		assert.strictEqual(popovers.popoverEl.classList.contains('is-effort-popover'), true);
		const xhighBtn = popovers.popoverEl.querySelector<HTMLButtonElement>('[data-ade-effort-option="xhigh"]')!;
		assert.ok(xhighBtn, 'Engine-supported xhigh effort option must be listed');
		xhighBtn.click();
		await new Promise(r => setTimeout(r, 0));
		assert.strictEqual(editCalls.length, 2);
		assert.strictEqual(editCalls[1].effort, 'xhigh');
		assert.strictEqual(openSessionCalls.length, 0, 'Clicking Thinking Effort pill must NEVER open chat session');

		popovers.close();
		dispatchRealDoubleClickSequenceAt(modelCenter.cx, modelCenter.cy);
		popovers.close();
		dispatchRealDoubleClickSequenceAt(effortCenter.cx, effortCenter.cy);
		assert.strictEqual(openSessionCalls.length, 0, 'Rapid double-clicking Model or Effort pill must trigger 0 chat session jumps');
		assert.strictEqual(getDragStartCount(), 0);
	});

	test('3. Real pointer sequence on Engine, Host & Edit buttons (session_started === true) opens popovers with session-reset notice and triggers 0 session jumps', async () => {
		const { renderer, popovers, editCalls, openSessionCalls, getDragStartCount, getManageCloudHostsCount } = mountInteractiveCanvas();
		await new Promise(r => setTimeout(r, 15));
		const cardEl = renderer.getCardElement('agent_l2')!;

		const enginePill = cardEl.querySelector<HTMLButtonElement>('button.ade-mission-engine-pill')!;
		const hostPill = cardEl.querySelector<HTMLButtonElement>('button.ade-mission-host-pill')!;
		const editBtn = cardEl.querySelector<HTMLButtonElement>('button.ade-orch-card-edit-btn')!;

		const engCenter = centerOf(enginePill);
		dispatchRealClickSequenceAt(engCenter.cx, engCenter.cy);
		await new Promise(r => setTimeout(r, 0));

		assert.strictEqual(popovers.isOpen(), true, 'Engine quick popover must open even when session_started === true');
		assert.ok(popovers.popoverEl.querySelector('[data-ade-session-reset-banner="true"]'), 'Engine popover must display session-reset notice when session_started === true');
		const claudeOpt = popovers.popoverEl.querySelector<HTMLButtonElement>('[data-ade-engine-option="claude"]')!;
		assert.ok(claudeOpt && claudeOpt.disabled === false, 'Installed Claude engine option must be clickable');
		claudeOpt.click();
		await new Promise(r => setTimeout(r, 0));

		assert.strictEqual(editCalls.length, 1);
		assert.strictEqual(editCalls[0].engine, 'claude');
		assert.strictEqual(editCalls[0].allowSessionReset, true);
		assert.strictEqual(openSessionCalls.length, 0);

		const hostCenter = centerOf(hostPill);
		dispatchRealClickSequenceAt(hostCenter.cx, hostCenter.cy);
		await new Promise(r => setTimeout(r, 0));

		assert.strictEqual(popovers.isOpen(), true, 'Host quick popover must open on single click');
		assert.strictEqual(popovers.popoverEl.classList.contains('is-host-popover'), true);
		assert.ok(popovers.popoverEl.querySelector('[data-ade-session-reset-banner="true"]'), 'Host popover must display session-reset notice when session_started === true');
		const gpuHostOpt = popovers.popoverEl.querySelector<HTMLButtonElement>('[data-ade-host-option="gpu-ubuntu-01"]')!;
		assert.ok(gpuHostOpt, 'SSH cloud host gpu-ubuntu-01 must be listed in Host quick popover');
		gpuHostOpt.click();
		await new Promise(r => setTimeout(r, 0));

		assert.strictEqual(editCalls.length, 2);
		assert.strictEqual(editCalls[1].host, 'gpu-ubuntu-01');
		assert.strictEqual(editCalls[1].allowSessionReset, true);
		assert.strictEqual(openSessionCalls.length, 0);

		dispatchRealClickSequenceAt(hostCenter.cx, hostCenter.cy);
		const manageBtn = popovers.popoverEl.querySelector<HTMLButtonElement>('[data-ade-manage-cloud-hosts="true"]')!;
		assert.ok(manageBtn);
		manageBtn.click();
		assert.strictEqual(getManageCloudHostsCount(), 1);
		assert.strictEqual(popovers.isOpen(), false);

		const editCenter = centerOf(editBtn);
		dispatchRealClickSequenceAt(editCenter.cx, editCenter.cy);
		assert.strictEqual(popovers.isOpen(), true);
		assert.ok(popovers.popoverEl.querySelector('[data-ade-agent-edit-form="agent_l2"]'));
		popovers.close();

		dispatchRealDoubleClickSequenceAt(engCenter.cx, engCenter.cy);
		popovers.close();
		dispatchRealDoubleClickSequenceAt(hostCenter.cx, hostCenter.cy);
		popovers.close();
		dispatchRealDoubleClickSequenceAt(editCenter.cx, editCenter.cy);
		popovers.close();

		assert.strictEqual(openSessionCalls.length, 0, 'Zero accidental chat jumps across Engine, Host, and Edit button double-clicks');
		assert.strictEqual(getDragStartCount(), 0);
	});

	test('4. Single-click ONLY selects & real two-click sequence (with 80ms delay + 2px jitter) reliably enters Staff session and opens Whiteboard across all non-pill surfaces', async () => {
		const { renderer, popovers, openSessionCalls, openWbCalls, selectedNodeIds, getDragStartCount } = mountInteractiveCanvas();
		const staffCard = renderer.getCardElement('agent_l2')!;
		const staffNode = staffCard.parentElement!;
		const wbCard = renderer.getCardElement('wb_sec')!;
		assert.strictEqual(Math.round(wbCard.getBoundingClientRect().width), ORCH_WHITEBOARD_CARD_WIDTH);
		assert.strictEqual(Math.round(wbCard.getBoundingClientRect().height), ORCH_WHITEBOARD_CARD_HEIGHT);

		const iconWell = staffCard.querySelector<HTMLElement>('.ade-mission-core-icon-well')!;
		const titleEl = staffCard.querySelector<HTMLElement>('.ade-mission-node-title')!;
		const roleEl = staffCard.querySelector<HTMLElement>('.ade-mission-core-context')!;
		const statusStrip = staffCard.querySelector<HTMLElement>('.ade-mission-node-status-strip')!;
		const ctxRow = staffCard.querySelector<HTMLElement>('.ade-mission-ctx-row')!;

		for (const [surfaceName, el] of [
			['iconWell', iconWell],
			['titleEl', titleEl],
			['roleEl', roleEl],
			['statusStrip', statusStrip],
			['ctxRow', ctxRow],
		] as const) {
			openSessionCalls.length = 0;
			selectedNodeIds.clear();
			const { cx, cy } = centerOf(el);

			// Click #1: MUST ONLY select the card — 0 popovers, 0 sessions, 0 premature `.dragging`!
			dispatchRealClickSequenceAt(cx, cy, 1);
			assert.strictEqual(selectedNodeIds.has('agent_l2'), true, `Single-clicking ${surfaceName} must select the card`);
			assert.strictEqual(popovers.isOpen(), false, `Single-clicking ${surfaceName} must NEVER open any popover`);
			assert.strictEqual(openSessionCalls.length, 0, `Single-clicking ${surfaceName} must NOT enter session prematurely`);
			assert.strictEqual(staffNode.classList.contains('dragging'), false, `Single-clicking ${surfaceName} must NOT apply .dragging`);
			assert.strictEqual(getDragStartCount(), 0, `Single-clicking ${surfaceName} without >5px movement must NOT start drag`);

			// Click #2 (80ms later with 2px natural hand jitter, WITHOUT dispatching synthetic dblclick):
			// MUST reliably enter employee session once!
			await new Promise(r => setTimeout(r, 80));
			dispatchRealClickSequenceAt(cx + 2, cy + 1, 2);
			assert.strictEqual(openSessionCalls.length, 1, `Two-click sequence on ${surfaceName} must enter employee session once`);
			assert.deepStrictEqual(openSessionCalls[0], { agentId: 'agent_l2', side: false });

			// Wait past 220ms dedup window before testing next surface
			await new Promise(r => setTimeout(r, 230));
		}

		// Whiteboard card: pan viewport to top band where L1's whiteboard sits, then Click #1 ONLY selects, Click #2 opens whiteboard panel!
		const worldEl = staffCard.closest<HTMLElement>('.ade-mission-world')!;
		worldEl.style.top = '0px';
		const wbTitle = wbCard.querySelector<HTMLElement>('.ade-mission-node-title')!;
		const wbCenter = centerOf(wbTitle);
		dispatchRealClickSequenceAt(wbCenter.cx, wbCenter.cy, 1);
		assert.strictEqual(selectedNodeIds.has('wb_sec'), true, 'Single-clicking whiteboard card must select it');
		assert.strictEqual(openWbCalls.length, 0, 'Single-clicking whiteboard card body must NOT pop open panel prematurely');

		await new Promise(r => setTimeout(r, 75));
		dispatchRealClickSequenceAt(wbCenter.cx + 2, wbCenter.cy, 2);
		assert.strictEqual(openWbCalls.length, 1, 'Double-clicking whiteboard card body must open whiteboard panel once');
		assert.strictEqual(openWbCalls[0].boardId, 'wb_sec');
	});

	test('5. Kali blue OS icon, Node-Hover flowing edge animation, Canvas zoom sensitivity, and Live Context Usage (CTX) telemetry', async () => {
		const { renderer, viewportEl, marqueeBoxEl, worldEl, renderSnapshot } = mountInteractiveCanvas();
		await new Promise(r => setTimeout(r, 25));
		renderSnapshot();

		// (a) Kali Linux host (`10.0.12.77` -> `kali-redteam-01`) renders vivid blue SVG circle + dragon & friendly displayHost
		const l2Card = renderer.getCardElement('agent_l2')!;
		const hostPill = l2Card.querySelector<HTMLButtonElement>('button.ade-mission-host-pill')!;
		assert.ok(hostPill.classList.contains('os-kali'), `Expected os-kali on host pill, got ${hostPill.className}`);
		const kaliSvg = hostPill.querySelector('svg');
		assert.ok(kaliSvg, 'Kali host pill must render an inline SVG icon');
		const kaliBlueCircle = kaliSvg.querySelector('circle[fill="#2563eb"]');
		assert.ok(kaliBlueCircle, 'Kali SVG must embed vivid blue background circle (#2563eb) so it is never white-on-transparent');
		assert.ok(!hostPill.textContent?.includes('10.0.12.77'), `Host pill should display friendly name/alias instead of raw IP, got "${hostPill.textContent}"`);

		// (b) Hovering over `agent_l1` lights up connected edge with `.is-hover-flow` + `.ade-mission-edge-hover-stream` at full opacity
		renderer.setHoveredNode('agent_l1');
		assert.strictEqual(worldEl.classList.contains('has-node-hover'), true);
		const edgeHandle = renderer.getAllEdgeHandles().find(h => !h.isWhiteboardLink && h.fromId === 'agent_l1' && h.toId === 'agent_l2');
		assert.ok(edgeHandle, 'Staff edge handle agent_l1 -> agent_l2 must exist');
		assert.strictEqual(edgeHandle.group.classList.contains('is-hover-flow'), true, 'Hovered node edge must gain .is-hover-flow');
		assert.strictEqual(edgeHandle.group.classList.contains('is-outgoing'), true);
		assert.ok(edgeHandle.hoverStreamPath.getAttribute('d')?.startsWith('M '), 'Hover stream path must sync edge geometry');
		const computedGroupOpacity = Number(mainWindow.getComputedStyle(edgeHandle.group).opacity);
		assert.strictEqual(computedGroupOpacity, 1, 'Hovered edge group must NOT be dimmed to 0.72');
		renderer.setHoveredNode(undefined);
		assert.strictEqual(edgeHandle.group.classList.contains('is-hover-flow'), false);

		// (c) Responsive trackpad pinch & mouse wheel zoom sensitivity
		let camZoom = 1;
		let camPan = { x: 80, y: 72 };
		const subStore = store.add(new DisposableStore());
		installEngineeringCanvasInteractions(
			{
				viewportEl,
				marqueeBoxEl,
				getZoom: () => camZoom,
				getPan: () => camPan,
				setCamera: (nx, ny, nz) => {
					camPan = { x: nx, y: ny };
					camZoom = nz;
				},
				getNodes: () => [],
				getPositions: () => new Map(),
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
			subStore,
			{ minZoom: 0.25, maxZoom: 2.5 },
		);
		viewportEl.dispatchEvent(new mainWindow.WheelEvent('wheel', {
			bubbles: true,
			cancelable: true,
			ctrlKey: true,
			deltaY: -40,
			clientX: 400,
			clientY: 300,
		}));
		assert.ok(camZoom > 1.45, `Trackpad pinch (-40 deltaY) must zoom briskly (>1.45x), got ${camZoom.toFixed(3)}`);

		// (d) Live Session Context Window Usage (`CTX`) meter across unused -> normal -> warn -> critical
		const l1Card = renderer.getCardElement('agent_l1')!;
		const l1CtxRow = l1Card.querySelector<HTMLElement>('[data-ade-ctx-meter="agent_l1"]')!;
		assert.ok(l1CtxRow.classList.contains('is-unused'), 'Unstarted L1 card CTX meter must be marked is-unused');
		assert.strictEqual(l1CtxRow.querySelector('.ade-mission-ctx-pct')?.textContent, '0%');

		recordAdeTurnContextUsage({
			projectId: 'proj_human_feel',
			agentId: 'agent_l2',
			nativeSessionId: 'sess_l2_live',
			usage: { inputTokens: 36_000, cacheReadTokens: 10_000, outputTokens: 2_500, totalTokens: 48_500 },
		});
		const usageMap = new Map<string, IAdeAgentContextUsage>();
		usageMap.set('agent_l2', buildContextUsageSnapshot({
			usedTokens: 48_500,
			model: 'anthropic/claude-sonnet-4-6',
			engine: 'codex',
			inputTokens: 36_000,
			cacheReadTokens: 10_000,
			outputTokens: 2_500,
		}));
		renderSnapshot(usageMap);

		const l2CtxRow = l2Card.querySelector<HTMLElement>('[data-ade-ctx-meter="agent_l2"]')!;
		assert.strictEqual(l2CtxRow.getAttribute('data-ctx-severity'), 'normal');
		assert.strictEqual(l2CtxRow.querySelector('.ade-mission-ctx-tokens')?.textContent, '48.5K/200K');
		assert.strictEqual(l2CtxRow.querySelector('.ade-mission-ctx-pct')?.textContent, '24%');

		usageMap.set('agent_l2', buildContextUsageSnapshot({
			usedTokens: 156_000,
			model: 'anthropic/claude-sonnet-4-6',
			engine: 'codex',
		}));
		renderSnapshot(usageMap);
		assert.strictEqual(l2CtxRow.getAttribute('data-ctx-severity'), 'warn');
		assert.strictEqual(l2CtxRow.querySelector('.ade-mission-ctx-pct')?.textContent, '78%');

		usageMap.set('agent_l2', buildContextUsageSnapshot({
			usedTokens: 188_000,
			model: 'anthropic/claude-sonnet-4-6',
			engine: 'codex',
		}));
		renderSnapshot(usageMap);
		assert.strictEqual(l2CtxRow.getAttribute('data-ctx-severity'), 'critical');
		assert.strictEqual(l2CtxRow.querySelector('.ade-mission-ctx-pct')?.textContent, '94%');
	});

	test('6. Per-model Thinking Effort filtering, fixed-profile hint, legacy stale card clamping, Model switch auto-clamp, and Create/Edit dynamic effort re-filtering', async () => {
		setAdeDisplayLanguageOverride('zh-cn');
		store.add({ dispose: () => setAdeDisplayLanguageOverride(undefined) });

		const workbench = append(mainWindow.document.body, $('.monaco-workbench.vs-dark'));
		workbench.style.position = 'fixed';
		workbench.style.left = '0';
		workbench.style.top = '0';
		workbench.style.width = '1440px';
		workbench.style.height = '900px';
		workbench.style.zIndex = '99999';
		store.add({ dispose: () => workbench.remove() });

		const editorEl = append(workbench, $('.ade-mission-editor.ade-eng-editor'));
		editorEl.style.position = 'relative';
		editorEl.style.width = '1440px';
		editorEl.style.height = '900px';

		const bodyEl = append(editorEl, $('.ade-mission-body.ade-eng-body'));
		bodyEl.style.position = 'relative';
		bodyEl.style.width = '1440px';
		bodyEl.style.height = '900px';

		const viewportEl = append(bodyEl, $('.ade-mission-viewport'));
		viewportEl.style.position = 'relative';
		viewportEl.style.width = '1440px';
		viewportEl.style.height = '900px';

		const worldEl = append(viewportEl, $('.ade-mission-world.ade-eng-world'));
		worldEl.style.position = 'absolute';
		worldEl.style.left = '-200px';
		worldEl.style.top = '-220px';

		const emptyHintEl = append(viewportEl, $('.ade-mission-empty-hint'));
		emptyHintEl.hidden = true;

		const now = 1_764_100_000_000;
		const agCarbonStale = makeStaffAgent({
			agent_id: 'agent_carbon',
			name: 'Carbon Legacy Stale',
			level: 1,
			is_top_role: true,
			parent_id: null,
			host: 'local',
			engine: 'antigravity',
			model: 'gemini-4-carbon',
			effort: 'xhigh', // Legacy stale DB row unsupported on gemini-4-carbon!
		});
		const agNeon = makeStaffAgent({
			agent_id: 'agent_neon',
			name: 'Neon Researcher',
			level: 2,
			is_top_role: false,
			parent_id: 'agent_carbon',
			host: 'local',
			engine: 'antigravity',
			model: 'gemini-4-neon',
			effort: 'xhigh',
		});
		const agGptOss = makeStaffAgent({
			agent_id: 'agent_gpt_oss',
			name: 'OSS Runner',
			level: 2,
			is_top_role: false,
			parent_id: 'agent_carbon',
			host: 'local',
			engine: 'antigravity',
			model: 'gpt-oss-120b',
			effort: 'medium',
		});
		const agOrch = makeStaffAgent({
			agent_id: 'agent_orch',
			name: 'Fixed Profile Orchestrator',
			level: 2,
			is_top_role: false,
			parent_id: 'agent_carbon',
			host: 'local',
			engine: 'antigravity',
			model: 'gemini-pro-orchestrator',
			effort: 'high',
		});

		let snap: IAdeProjectSnapshot = {
			meta: {
				project_id: 'proj_efforts',
				folder_id: 'fld_efforts',
				folder_uri: 'file:///workspace/efforts',
				name: 'Per-Model Effort Suite',
				cross_host_ticket_storage: 'local',
				ticket_migration_epoch: 0,
				ticket_migration_state: 'idle',
				layout_direction: 'TD',
				created_at: now,
				updated_at: now,
			},
			hosts: [],
			agents: [agCarbonStale, agNeon, agGptOss, agOrch],
			deleted_agents: [],
			departments: [],
			whiteboards: [],
			board_grants: [],
			tickets: [],
			edge_latest_transfer_at: {},
		};

		const editCalls: IAdeUiEditAgentInput[] = [];
		const createCalls: IAdeUiCreateAgentInput[] = [];

		const antigravityEffortsByModel: Readonly<Record<string, readonly string[]>> = {
			'gemini-4-neon': ['low', 'medium', 'high', 'xhigh'],
			'gemini-4-carbon': ['low', 'medium', 'high'],
			'gpt-oss-120b': ['medium'],
			'gemini-pro-orchestrator': [],
		};

		const fakeControlCenter = {
			_serviceBrand: undefined,
			onDidChangeProjectSnapshot: Event.None,
			onDidTransferTicket: Event.None,
			onDidEnqueueOutbox: Event.None,
			onDidCancelOutboxTickets: Event.None,
			onDidDisposeAgentRuntime: Event.None,
			probeEngines: async () => ['antigravity', 'claude', 'codex'],
			probeModels: async (_host: string, engine: string) => {
				if (engine === 'antigravity') {
					return {
						models: ['gemini-4-neon', 'gemini-4-carbon', 'gpt-oss-120b', 'gemini-pro-orchestrator'],
						efforts: ['low', 'medium', 'high', 'xhigh'],
						effortsByModel: antigravityEffortsByModel,
					};
				}
				return {
					models: ['claude-opus-4-6', 'claude-haiku-4-5'],
					efforts: ['low', 'medium', 'high', 'max'],
					effortsByModel: {
						'claude-opus-4-6': ['low', 'medium', 'high', 'max'],
						'claude-haiku-4-5': ['low', 'medium', 'high'],
					},
				};
			},
		} as unknown as IAdeControlCenterService;

		const storage = store.add(new InMemoryStorageService());
		const hostCatalog = store.add(new AdeMissionHostCatalog(storage, undefined, undefined, undefined, fakeControlCenter));
		const popovers = store.add(new AdeMissionPopovers(bodyEl, hostCatalog, {
			getProjectSnapshot: () => snap,
			onCreateAgent: async input => {
				createCalls.push(input);
				return snap.agents[0];
			},
			onEditAgent: async input => {
				editCalls.push(input);
				snap = {
					...snap,
					agents: snap.agents.map(ag => ag.agent_id !== input.agentId ? ag : {
						...ag,
						...(input.host !== undefined ? { host: input.host } : {}),
						...(input.engine !== undefined ? { engine: input.engine } : {}),
						...(input.model !== undefined ? { model: input.model } : {}),
						...(input.effort !== undefined ? { effort: input.effort } : {}),
					}),
				};
				return snap.agents.find(a => a.agent_id === input.agentId);
			},
		}));

		const renderer = store.add(new AdeMissionCanvasRenderer(worldEl, emptyHintEl, hostCatalog, {
			onHoverNode: () => { },
			onOpenModelPopover: (nodeId, agent, eng, anchorEl, opts) => popovers.openModelPopover(nodeId, agent, eng, anchorEl, opts),
			onOpenEffortPopover: (nodeId, agent, eng, anchorEl, opts) => popovers.openEffortPopover(nodeId, agent, eng, anchorEl, opts),
			onOpenEnginePopover: (nodeId, agent, eng, anchorEl, opts) => popovers.openEnginePopover(nodeId, agent, eng, anchorEl, opts),
			onOpenHostPopover: (nodeId, agent, rawHost, anchorEl, opts) => popovers.openHostPopover(nodeId, agent, rawHost, anchorEl, opts),
			onOpenStaffEditPopover: (node, anchorEl) => {
				const ag = snap.agents.find(a => a.agent_id === node.id);
				if (ag) {
					popovers.openEditAgentPopover(snap, ag, anchorEl);
				}
			},
			onOpenAgentSession: () => { },
			onStartNodeDrag: () => { },
			onDragNodeMove: () => { },
			onEndNodeDrag: () => { },
			getNodePosition: () => undefined,
			getZoom: () => 1,
		}));

		const syncCanvas = () => {
			const graph = buildProjectOrchestrationGraph(snap);
			const positions = computeOrchestrationLayoutPositions(graph.nodes, graph.edges, graph.departments, { mode: 'td', direction: 'TD' });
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
			});
		};

		// Warm probe cache & render cards
		const probedAg = await hostCatalog.probeControlCenterModels('local', 'antigravity');
		assert.deepStrictEqual(probedAg.effortsByModel?.['gemini-4-carbon'], ['low', 'medium', 'high']);
		assert.deepStrictEqual(hostCatalog.getSupportedEffortsForModel('local', 'antigravity', 'gemini-4-carbon'), ['low', 'medium', 'high']);
		assert.deepStrictEqual(hostCatalog.getSupportedEffortsForModel('local', 'antigravity', 'gemini-4-neon'), ['low', 'medium', 'high', 'xhigh']);
		assert.deepStrictEqual(hostCatalog.getSupportedEffortsForModel('local', 'antigravity', 'gpt-oss-120b'), ['medium']);
		assert.deepStrictEqual(hostCatalog.getSupportedEffortsForModel('local', 'antigravity', 'gemini-pro-orchestrator'), []);
		syncCanvas();

		// (a) Card pill display: legacy stale gemini-4-carbon + xhigh MUST display clamped 'high', NEVER 'xhigh';
		//     gemini-pro-orchestrator (0 configurable efforts) MUST display muted 'auto'.
		const carbonCard = renderer.getCardElement('agent_carbon')!;
		const carbonEffortPill = carbonCard.querySelector<HTMLButtonElement>('button.ade-mission-thinking-tag')!;
		assert.strictEqual(carbonEffortPill.getAttribute('data-node-thinking'), 'high', 'Stale xhigh on gemini-4-carbon must render as clamped high');
		assert.strictEqual(carbonEffortPill.textContent?.trim(), 'high', 'Card must NEVER falsely present xhigh as active on gemini-4-carbon');
		assert.strictEqual(carbonEffortPill.getAttribute('data-effort-clamped-from'), 'xhigh');
		assert.ok(carbonEffortPill.title.includes('xhigh'), 'Clamped tooltip must note downgrade from unsupported xhigh');

		const orchCard = renderer.getCardElement('agent_orch')!;
		const orchEffortPill = orchCard.querySelector<HTMLButtonElement>('button.ade-mission-thinking-tag')!;
		assert.strictEqual(orchEffortPill.getAttribute('data-node-thinking'), 'auto');
		assert.strictEqual(orchEffortPill.getAttribute('data-effort-fixed'), 'true');
		assert.strictEqual(orchEffortPill.textContent?.trim(), 'auto');

		// (b) Effort popover for gemini-4-carbon: ONLY low/medium/high (ZERO xhigh!)
		const getEffortOptionValues = () => Array.from(popovers.popoverEl.querySelectorAll<HTMLButtonElement>('[data-ade-effort-option]'))
			.map(el => el.getAttribute('data-ade-effort-option'));

		carbonEffortPill.click();
		await new Promise(r => setTimeout(r, 0));
		assert.deepStrictEqual(getEffortOptionValues(), ['low', 'medium', 'high'], 'gemini-4-carbon Effort popover must list ONLY low/medium/high and ZERO xhigh');
		assert.strictEqual(popovers.popoverEl.querySelector('[data-ade-effort-option="xhigh"]'), null);
		// Clicking clamped active 'high' on stale xhigh record must persist effort: 'high' to repair DB
		popovers.popoverEl.querySelector<HTMLButtonElement>('[data-ade-effort-option="high"]')!.click();
		await new Promise(r => setTimeout(r, 0));
		assert.strictEqual(editCalls.length, 1);
		assert.strictEqual(editCalls[0].agentId, 'agent_carbon');
		assert.strictEqual(editCalls[0].effort, 'high');

		// (c) Effort popover for gemini-4-neon: DOES list low/medium/high/xhigh
		const neonCard = renderer.getCardElement('agent_neon')!;
		const neonEffortPill = neonCard.querySelector<HTMLButtonElement>('button.ade-mission-thinking-tag')!;
		neonEffortPill.click();
		await new Promise(r => setTimeout(r, 0));
		assert.deepStrictEqual(getEffortOptionValues(), ['low', 'medium', 'high', 'xhigh'], 'gemini-4-neon Effort popover must list low/medium/high/xhigh');
		popovers.close();

		// (d) Effort popover for gpt-oss-120b: ONLY medium
		const gptOssCard = renderer.getCardElement('agent_gpt_oss')!;
		const gptOssEffortPill = gptOssCard.querySelector<HTMLButtonElement>('button.ade-mission-thinking-tag')!;
		gptOssEffortPill.click();
		await new Promise(r => setTimeout(r, 0));
		assert.deepStrictEqual(getEffortOptionValues(), ['medium'], 'gpt-oss-120b Effort popover must list ONLY medium');
		popovers.close();

		// (e) Effort popover for gemini-pro-orchestrator: read-only fixed-profile hint, ZERO options
		orchEffortPill.click();
		await new Promise(r => setTimeout(r, 0));
		assert.deepStrictEqual(getEffortOptionValues(), [], 'gemini-pro-orchestrator must render ZERO selectable effort options');
		const fixedHint = popovers.popoverEl.querySelector<HTMLElement>('[data-ade-effort-fixed-hint="true"]');
		assert.ok(fixedHint && fixedHint.textContent?.includes('固定推理档位'), 'Fixed-profile model must show clear read-only hint');
		popovers.close();

		// (f) Switching gemini-4-neon (xhigh) -> gemini-4-carbon in Model popover auto-submits effort: 'high'
		const neonModelPill = neonCard.querySelector<HTMLButtonElement>('button.ade-mission-model-pill')!;
		neonModelPill.click();
		await new Promise(r => setTimeout(r, 0));
		const carbonModelBtn = popovers.popoverEl.querySelector<HTMLButtonElement>('[data-ade-model-option="gemini-4-carbon"]')!;
		assert.ok(carbonModelBtn, 'gemini-4-carbon must appear in Model popover');
		carbonModelBtn.click();
		await new Promise(r => setTimeout(r, 0));
		assert.strictEqual(editCalls.length, 2);
		assert.strictEqual(editCalls[1].agentId, 'agent_neon');
		assert.strictEqual(editCalls[1].model, 'gemini-4-carbon');
		assert.strictEqual(editCalls[1].effort, 'high', 'Switching gemini-4-neon (xhigh) -> gemini-4-carbon MUST auto-clamp and submit effort: high');

		// (g) Edit Agent popover: legacy stale record + dynamic re-filtering on Model switch
		const staleEditAnchor = append(bodyEl, $('div'));
		const staleCarbonSnapshotAgent = makeStaffAgent({
			agent_id: 'agent_carbon_legacy_edit',
			name: 'Stale Carbon Edit',
			level: 2,
			parent_id: 'agent_carbon',
			host: 'local',
			engine: 'antigravity',
			model: 'gemini-4-carbon',
			effort: 'xhigh',
		});
		snap = { ...snap, agents: [...snap.agents, staleCarbonSnapshotAgent] };
		popovers.openEditAgentPopover(snap, staleCarbonSnapshotAgent, staleEditAnchor);
		await new Promise(r => setTimeout(r, 10));

		const getEditEfforts = () => Array.from(popovers.popoverEl.querySelectorAll<HTMLButtonElement>('[data-ade-edit-effort]'))
			.map(el => el.getAttribute('data-ade-edit-effort'));
		const getActiveEditEffort = () => popovers.popoverEl.querySelector<HTMLButtonElement>('[data-ade-edit-effort].is-active')?.getAttribute('data-ade-edit-effort');

		assert.deepStrictEqual(getEditEfforts(), ['low', 'medium', 'high'], 'Edit form on stale gemini-4-carbon + xhigh must immediately filter out xhigh');
		assert.strictEqual(getActiveEditEffort(), 'high', 'Edit form must immediately auto-clamp active effort to high');

		// Switch model inside Edit form to gemini-4-neon -> xhigh appears; pick xhigh; switch to gpt-oss-120b -> ONLY medium active!
		const editModelTrigger = popovers.popoverEl.querySelector<HTMLButtonElement>('[data-ade-edit-model="true"]')!;
		editModelTrigger.click();
		bodyEl.querySelector<HTMLButtonElement>('[data-ade-select-portal="true"] [data-ade-select-option="gemini-4-neon"]')!.click();
		assert.deepStrictEqual(getEditEfforts(), ['low', 'medium', 'high', 'xhigh'], 'Switching Edit form model to gemini-4-neon must expose xhigh');
		popovers.popoverEl.querySelector<HTMLButtonElement>('[data-ade-edit-effort="xhigh"]')!.click();
		assert.strictEqual(getActiveEditEffort(), 'xhigh');

		editModelTrigger.click();
		bodyEl.querySelector<HTMLButtonElement>('[data-ade-select-portal="true"] [data-ade-select-option="gpt-oss-120b"]')!.click();
		assert.deepStrictEqual(getEditEfforts(), ['medium'], 'Switching Edit form model to gpt-oss-120b must filter to ONLY medium');
		assert.strictEqual(getActiveEditEffort(), 'medium', 'Switching Edit form model from xhigh to gpt-oss-120b must auto-clamp to medium');

		popovers.popoverEl.querySelector<HTMLButtonElement>('[data-ade-edit-save="true"]')!.click();
		await new Promise(r => setTimeout(r, 0));
		assert.strictEqual(editCalls.length, 3);
		assert.strictEqual(editCalls[2].model, 'gpt-oss-120b');
		assert.strictEqual(editCalls[2].effort, 'medium');

		// (h) Create Agent popover: dynamically re-filters Effort pills when Model changes
		popovers.openCreateAgentPopover({ snapshot: snap, defaultParentId: 'agent_carbon' }, { anchorEl: staleEditAnchor });
		await new Promise(r => setTimeout(r, 10));

		const getCreateEfforts = () => Array.from(popovers.popoverEl.querySelectorAll<HTMLButtonElement>('[data-ade-create-effort]'))
			.map(el => el.getAttribute('data-ade-create-effort'));
		const getActiveCreateEffort = () => popovers.popoverEl.querySelector<HTMLButtonElement>('[data-ade-create-effort].is-active')?.getAttribute('data-ade-create-effort');

		// Select antigravity engine -> defaults to gemini-4-neon (low/medium/high/xhigh)
		const createEngineTrigger = popovers.popoverEl.querySelector<HTMLButtonElement>('[data-ade-create-engine="true"]')!;
		createEngineTrigger.click();
		bodyEl.querySelector<HTMLButtonElement>('[data-ade-select-portal="true"] [data-ade-select-option="antigravity"]')!.click();
		await new Promise(r => setTimeout(r, 10));
		assert.deepStrictEqual(getCreateEfforts(), ['low', 'medium', 'high', 'xhigh']);

		// Pick xhigh on gemini-4-neon, then switch model to gemini-4-carbon -> must drop xhigh and clamp to high!
		popovers.popoverEl.querySelector<HTMLButtonElement>('[data-ade-create-effort="xhigh"]')!.click();
		assert.strictEqual(getActiveCreateEffort(), 'xhigh');

		const createModelTrigger = popovers.popoverEl.querySelector<HTMLButtonElement>('[data-ade-create-model="true"]')!;
		createModelTrigger.click();
		bodyEl.querySelector<HTMLButtonElement>('[data-ade-select-portal="true"] [data-ade-select-option="gemini-4-carbon"]')!.click();
		assert.deepStrictEqual(getCreateEfforts(), ['low', 'medium', 'high'], 'Create form must drop xhigh when model switches to gemini-4-carbon');
		assert.strictEqual(getActiveCreateEffort(), 'high', 'Create form must auto-clamp xhigh -> high when switching to gemini-4-carbon');

		// Switch to gemini-pro-orchestrator -> fixed-profile hint, zero pills
		createModelTrigger.click();
		bodyEl.querySelector<HTMLButtonElement>('[data-ade-select-portal="true"] [data-ade-select-option="gemini-pro-orchestrator"]')!.click();
		assert.deepStrictEqual(getCreateEfforts(), []);
		assert.ok(popovers.popoverEl.querySelector('[data-ade-effort-fixed-hint="true"]'));

		// Switch back to gemini-4-carbon and submit -> clamped valid effort sent
		createModelTrigger.click();
		bodyEl.querySelector<HTMLButtonElement>('[data-ade-select-portal="true"] [data-ade-select-option="gemini-4-carbon"]')!.click();
		const createNameInput = popovers.popoverEl.querySelector<HTMLInputElement>('[data-ade-create-name="true"]')!;
		createNameInput.value = 'Carbon Worker';
		popovers.popoverEl.querySelector<HTMLButtonElement>('[data-ade-create-submit="true"]')!.click();
		await new Promise(r => setTimeout(r, 0));
		assert.strictEqual(createCalls.length, 1);
		assert.strictEqual(createCalls[0].model, 'gemini-4-carbon');
		assert.ok(['low', 'medium', 'high'].includes(createCalls[0].effort), `Expected valid carbon effort, got ${createCalls[0].effort}`);
	});

	test('8. Direct in-card chat composer, IME guard, live working aura, real-time output feed & stop control without opening separate session tab', async () => {
		const {
			renderer,
			inlineSendCalls,
			inlineCancelCalls,
			inlineFocusStates,
			openSessionCalls,
			getDragStartCount,
		} = mountInteractiveCanvas();

		const cardEl = renderer.getCardElement('agent_l2')!;
		const nodeEl = cardEl.closest<HTMLElement>('.ade-mission-node.kind-staff')!;
		const inlineInput = cardEl.querySelector<HTMLInputElement>('input.ade-card-inline-input')!;
		const sendBtn = cardEl.querySelector<HTMLButtonElement>('button.ade-card-inline-send')!;
		const stopBtn = cardEl.querySelector<HTMLButtonElement>('button.ade-card-inline-stop')!;
		const liveOutput = cardEl.querySelector<HTMLElement>('.ade-card-live-output')!;
		const statusStrip = cardEl.querySelector<HTMLElement>('.ade-mission-node-status-strip')!;

		assert.strictEqual(stopBtn.hidden, true, 'Stop button must be hidden while agent is idle');
		assert.strictEqual(nodeEl.classList.contains('is-working'), false, 'Idle card must not carry .is-working');

		// Clicking & double-clicking inline input must NEVER drag card or open full session tab
		const inputCenter = centerOf(inlineInput);
		dispatchRealDoubleClickSequenceAt(inputCenter.cx, inputCenter.cy);
		inlineInput.focus();
		inlineInput.dispatchEvent(new mainWindow.FocusEvent('focus'));
		assert.strictEqual(openSessionCalls.length, 0, 'Double-clicking inline chat input must NEVER open full session tab');
		assert.strictEqual(getDragStartCount(), 0, 'Interacting with inline chat input must NEVER start card drag');
		assert.strictEqual(inlineFocusStates[inlineFocusStates.length - 1], true, 'Focusing inline input must notify canvas input focus context');

		// IME composition Enter MUST NOT submit prematurely
		inlineInput.value = '帮我检查一下路由';
		inlineInput.dispatchEvent(new mainWindow.Event('input', { bubbles: true }));
		assert.strictEqual(sendBtn.classList.contains('has-draft'), true);
		inlineInput.dispatchEvent(new mainWindow.KeyboardEvent('keydown', {
			key: 'Enter',
			isComposing: true,
			bubbles: true,
			cancelable: true,
		}));
		assert.strictEqual(inlineSendCalls.length, 0, 'IME composing Enter must NOT submit inline prompt');
		assert.strictEqual(inlineInput.value, '帮我检查一下路由');

		// Real Enter submits inline prompt cleanly, clears input, and lights up working state immediately
		inlineInput.dispatchEvent(new mainWindow.KeyboardEvent('keydown', {
			key: 'Enter',
			isComposing: false,
			bubbles: true,
			cancelable: true,
		}));
		assert.strictEqual(inlineSendCalls.length, 1);
		assert.deepStrictEqual(inlineSendCalls[0], { agentId: 'agent_l2', prompt: '帮我检查一下路由' });
		assert.strictEqual(inlineInput.value, '', 'Input must clear immediately after submitting');
		assert.strictEqual(nodeEl.classList.contains('is-working'), true, 'Submitting prompt must immediately mark card .is-working');
		assert.strictEqual(nodeEl.getAttribute('data-node-working'), 'true');
		assert.strictEqual(stopBtn.hidden, false, 'Stop button must become visible while working');
		assert.ok(liveOutput.textContent?.includes('帮我检查一下路由'), 'Live output feed must show submitted prompt immediately');

		// User starts typing a follow-up draft while live streaming tokens arrive -> draft MUST be preserved across patches!
		inlineInput.value = '顺便跑下单测';
		renderer.patchStaffContextUsage(
			new Map([
				['agent_l2', buildContextUsageSnapshot({
					usedTokens: 42_000,
					model: 'anthropic/claude-sonnet-4-5',
					engine: 'claude',
					isStreaming: true,
					livePreview: {
						isWorking: true,
						activeToolLabel: 'Running edit_file',
						previewText: 'Updating edge router obstacle clearance for 276px cards...',
						lastUserPrompt: '帮我检查一下路由',
						turnCount: 1,
						lastRole: 'assistant',
					},
				})],
			]),
			new Map([['agent_l2', 'working']]),
		);

		assert.strictEqual(inlineInput.value, '顺便跑下单测', 'Live streaming patches must NEVER wipe user draft text');
		assert.strictEqual(statusStrip.classList.contains('is-working'), true);
		assert.ok(statusStrip.textContent?.includes('Running edit_file'), 'Status strip must surface active tool label while working');
		assert.strictEqual(liveOutput.textContent, 'Updating edge router obstacle clearance for 276px cards...');
		assert.strictEqual(liveOutput.classList.contains('is-live'), true);

		// Clicking Stop invokes onCancelInlinePrompt without opening session or dragging card
		const stopCenter = centerOf(stopBtn);
		dispatchRealClickSequenceAt(stopCenter.cx, stopCenter.cy);
		assert.deepStrictEqual(inlineCancelCalls, ['agent_l2']);
		assert.strictEqual(openSessionCalls.length, 0);
		assert.strictEqual(getDragStartCount(), 0);

		// When turn completes, card returns cleanly to idle while keeping latest assistant reply visible in feed
		renderer.patchStaffContextUsage(
			new Map([
				['agent_l2', buildContextUsageSnapshot({
					usedTokens: 44_000,
					model: 'anthropic/claude-sonnet-4-5',
					engine: 'claude',
					isStreaming: false,
					livePreview: {
						isWorking: false,
						previewText: 'All routing checks passed with zero collisions.',
						lastUserPrompt: '帮我检查一下路由',
						turnCount: 1,
						lastRole: 'assistant',
					},
				})],
			]),
			new Map([['agent_l2', 'idle']]),
		);
		assert.strictEqual(nodeEl.classList.contains('is-working'), false, 'Completed card must clear .is-working');
		assert.strictEqual(stopBtn.hidden, true, 'Stop button must hide again once idle');
		assert.strictEqual(liveOutput.textContent, 'All routing checks passed with zero collisions.');

		// Escape blurs input & resets focus context
		inlineInput.dispatchEvent(new mainWindow.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
		inlineInput.blur();
		inlineInput.dispatchEvent(new mainWindow.FocusEvent('blur'));
		assert.strictEqual(inlineFocusStates[inlineFocusStates.length - 1], false);

		// Double-clicking the live output area STILL opens the full session tab seamlessly
		const liveOutputCenter = centerOf(liveOutput);
		dispatchRealDoubleClickSequenceAt(liveOutputCenter.cx, liveOutputCenter.cy);
		assert.strictEqual(openSessionCalls.length, 1, 'Double-clicking card live output area must open full agent session');
		assert.strictEqual(openSessionCalls[0].agentId, 'agent_l2');
	});
});
