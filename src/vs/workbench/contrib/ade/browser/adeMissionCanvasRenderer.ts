/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { $, addDisposableListener, append, clearNode, EventType, getWindow } from '../../../../base/browser/dom.js';
import { Disposable, DisposableStore } from '../../../../base/common/lifecycle.js';
import { localize } from '../../../../nls.js';
import {
	IAdeAgentNode,
	IAdeTicketSummaryCard,
	IAdeTicketTransferAnimationEvent,
	IAdeWhiteboard,
} from '../../../../platform/ade/common/adeModels.js';
import { ADE_NODE_COLOR_PRESETS, normalizeAdeNodeColor, resolveAdeNodeColorHex } from '../../../../platform/ade/common/adeNodeColors.js';
import {
	computeMissionWorldSize,
	getOrchestrationAnchorFraction,
	getOrchestrationNodeSize,
	IMissionAlignGuide,
	IMissionEdgeObstacle,
	IMissionNodePosition,
	IOrchestrationDepartmentGroup,
	IOrchestrationGraphEdge,
	IOrchestrationGraphNode,
	ORCHESTRATION_ANCHOR_SIDES,
	ORCHESTRATION_SLOTS_PER_SIDE,
	OrchestrationAnchorSide,
	OrchestrationDirection,
	OrchestrationLayoutMode,
} from '../../../../platform/ade/common/adeOrchestrationLayout.js';
import { IAdeAgent } from '../common/ade.js';
import { adeBi } from '../common/adeLocalization.js';
import {
	AdeTicketFlowController,
	IAdeTicketFlowClock,
	IOrchDeptBounds,
	IOrchDeptHandle,
	IOrchEdgesRenderContext,
	IRenderedEdgeHandle,
	renderOrchestrationDepartmentRegions,
	renderOrchestrationMultiAnchorEdges,
	svgEl,
} from './adeMissionCanvasEdgeRouter.js';
import { IAdeAgentContextUsage } from './adeContextUsageTracker.js';
import { AdeMissionHostCatalog } from './adeMissionHostCatalog.js';
import {
	applyMissionNodeTransform,
	buildOrchGraphDerivedIndex,
	buildOrchStaffCardDom,
	buildOrchWhiteboardCardDom,
	clearOrchStaffOptimisticWorking,
	getRenderedOrchestrationNodeSize,
	IOrchCardBuildContext,
	IOrchStaffDomRefs,
	IOrchWhiteboardDomRefs,
	ORCH_STAFF_CARD_HEIGHT,
	ORCH_STAFF_CARD_WIDTH,
	ORCH_WHITEBOARD_CARD_HEIGHT,
	ORCH_WHITEBOARD_CARD_WIDTH,
	patchOrchStaffCardDom,
	patchOrchStaffContextMeterOnly,
	patchOrchWhiteboardCardDom,
} from './adeMissionOrchCardBuilder.js';

export {
	ORCH_STAFF_CARD_WIDTH,
	ORCH_STAFF_CARD_HEIGHT,
	ORCH_WHITEBOARD_CARD_WIDTH,
	ORCH_WHITEBOARD_CARD_HEIGHT,
	getRenderedOrchestrationNodeSize,
};

export const ADE_CARD_INTERACTIVE_SELECTOR = [
	'button',
	'input',
	'textarea',
	'select',
	'a',
	'[role="button"]',
	'[contenteditable="true"]',
	'[data-ade-card-interactive="true"]',
	'.ade-mission-model-pill',
	'.ade-mission-thinking-tag',
	'.ade-mission-engine-pill',
	'.ade-mission-host-pill',
	'.ade-orch-card-edit-btn',
	'.ade-card-inline-composer',
	'.ade-card-inline-input',
	'.ade-card-inline-send',
	'.ade-card-inline-stop',
	'.ade-orch-wb-open-btn',
	'.ade-orch-dept-pill.is-clickable',
	'.ade-orch-anchor',
	'.ade-node-color-dot-btn',
	'.ade-glass-select-trigger',
	'.ade-glass-select-portal',
].join(', ');

const NODE_DRAG_THRESHOLD_PX = 5;
const CARD_DOUBLE_CLICK_WINDOW_MS = 320;
const CARD_DOUBLE_CLICK_MAX_JITTER_PX = 6;
const CARD_OPEN_DEDUP_MS = 200;

export interface IMissionCanvasRendererCallbacks {
	onHoverNode(nodeId: string | undefined): void;
	onOpenModelPopover(
		nodeId: string,
		agent: IAdeAgent | undefined,
		engineId: string,
		anchorEl: HTMLElement,
		options?: { readonly currentModel?: string; readonly currentThinking?: string; readonly hostAlias?: string },
	): void;
	onOpenEffortPopover?(
		nodeId: string,
		agent: IAdeAgent | undefined,
		engineId: string,
		anchorEl: HTMLElement,
		options?: { readonly currentThinking?: string; readonly hostAlias?: string },
	): void;
	onOpenEnginePopover(
		nodeId: string,
		agent: IAdeAgent | undefined,
		engineId: string,
		anchorEl: HTMLElement,
		options?: { readonly staffLabel?: string; readonly hostAlias?: string; readonly currentModel?: string; readonly currentThinking?: string },
	): void;
	onOpenHostPopover?(
		nodeId: string,
		agent: IAdeAgent | undefined,
		rawHost: string,
		anchorEl: HTMLElement,
		options?: { readonly staffLabel?: string; readonly currentEngine?: string; readonly currentModel?: string; readonly currentThinking?: string },
	): void;
	onOpenStaffEditPopover?(node: IOrchestrationGraphNode, anchorEl: HTMLElement): void;
	onOpenAgentSession(agentId: string, openToSide: boolean): void;
	onSendInlinePrompt?(agentId: string, prompt: string): void;
	onCancelInlinePrompt?(agentId: string): void;
	onInlineInputFocusChange?(focused: boolean): void;
	onStartNodeDrag(nodeId: string, e: PointerEvent): void;
	onDragNodeMove(nodeId: string, e: PointerEvent): void;
	onEndNodeDrag(nodeId: string, e: PointerEvent): void;
	getNodePosition(nodeId: string): IMissionNodePosition | undefined;
	getZoom(): number;
	onSelectNode?(nodeId: string | undefined, additive?: boolean): void;
	onHoverStaffEdge?(edgePairKey: string, clientX: number, clientY: number): void;
	onMoveStaffEdge?(edgePairKey: string, clientX: number, clientY: number): void;
	onLeaveStaffEdge?(edgePairKey: string): void;
	onClickStaffEdge?(edgePairKey: string, clientX: number, clientY: number): void;
	onRenameNode?(nodeId: string, nextTitle: string): void;
	onNodeContextMenu?(nodeId: string, label: string, kind: 'staff' | 'whiteboard', clientX: number, clientY: number): void;
	onOpenNodeColorPopover?(nodeId: string, label: string, currentColor: string | undefined, anchorEl: HTMLElement): void;
	onStartConnectDrag?(fromNodeId: string, e: PointerEvent, anchor?: { readonly side: OrchestrationAnchorSide; readonly slot: number }): void;
	onMoveConnectDrag?(e: PointerEvent): void;
	onEndConnectDrag?(e: PointerEvent): void;
	onOpenWhiteboardPopover?(whiteboard: IAdeWhiteboard, anchorEl: HTMLElement, options?: { readonly initialTag?: string }): void;
	onOpenDepartmentById?(deptId: string, anchorEl: HTMLElement): void;
	onStartDepartmentDrag?(dept: IOrchestrationDepartmentGroup, memberNodeIds: readonly string[], e: PointerEvent, emptyCenter?: IMissionNodePosition): void;
	onMoveDepartmentDrag?(e: PointerEvent): void;
	onEndDepartmentDrag?(e: PointerEvent): void;
	onDepartmentContextMenu?(dept: IOrchestrationDepartmentGroup, clientX: number, clientY: number): void;
	onCreateSoleTopRoleFromEmptyHint?(): void;
}

export interface IMissionCanvasRenderSnapshot {
	readonly direction: OrchestrationDirection;
	readonly layoutMode?: OrchestrationLayoutMode;
	readonly nodes: readonly IOrchestrationGraphNode[];
	readonly edges: readonly IOrchestrationGraphEdge[];
	readonly departments: readonly IOrchestrationDepartmentGroup[];
	readonly positions: ReadonlyMap<string, IMissionNodePosition>;
	readonly agentNodesById: ReadonlyMap<string, IAdeAgentNode>;
	readonly whiteboardsById: ReadonlyMap<string, IAdeWhiteboard>;
	readonly tickets: readonly IAdeTicketSummaryCard[];
	readonly linkedAgentsById?: ReadonlyMap<string, IAdeAgent>;
	readonly liveChatStateByAgentId?: ReadonlyMap<string, 'idle' | 'working' | 'pending'>;
	readonly contextUsageByAgentId?: ReadonlyMap<string, IAdeAgentContextUsage>;
}

/**
 * Project Orchestration Canvas DOM & SVG Renderer:
 * - Preserves `344×188` staff cards, `276×164` whiteboard cards, nested department frames, and frosted-glass theme styling.
 * - Uses `markerUnits="userSpaceOnUse"` (`8.5×8.5`, `refX="8.8"`, `refY="5"`, `orient="auto-start-reverse"`)
 *   so dual arrowheads never inflate on selection and sit at `+5.66px` outside `344×188` card borders.
 * - Hosts `AdeTicketFlowController` (`<g class="ade-ticket-flow-layer">`) for strict 3000ms arc-length relay animations.
 */
export class AdeMissionCanvasRenderer extends Disposable {
	private readonly edgesSvgEl: SVGSVGElement;
	private readonly defsEl: SVGDefsElement;
	private readonly cloudTerritoriesLayerEl: SVGGElement;
	private readonly edgesLayerEl: SVGGElement;
	private readonly alignGuidesLayerEl: SVGGElement;
	private readonly connectPreviewPathEl: SVGPathElement;
	private readonly nodesLayerEl: HTMLElement;
	private readonly anchorRingEl: HTMLElement;
	private readonly anchorRingButtons = new Map<string, HTMLButtonElement>();
	private activeAnchorRingNodeId: string | undefined;
	readonly ticketFlow: AdeTicketFlowController;

	private readonly graphDisposables = this._register(new DisposableStore());
	private readonly deptDisposables = this._register(new DisposableStore());
	private readonly edgeDisposables = this._register(new DisposableStore());
	private readonly inlineEditDisposables = this._register(new DisposableStore());
	private readonly emptyHintDisposables = this._register(new DisposableStore());

	private readonly orchStaffHandles = new Map<string, IOrchStaffDomRefs>();
	private readonly orchWbHandles = new Map<string, IOrchWhiteboardDomRefs>();
	private readonly orchAnchorButtons = new Map<string, HTMLButtonElement>();
	private readonly occupiedAnchorPins = new Map<HTMLButtonElement, string>();
	private readonly occupiedAnchorKeys = new Map<string, { readonly kindCls: 'is-wb-anchor' | 'is-bidir-anchor'; readonly accent: string }>();
	private readonly prevCardObstacles = new Map<string, IMissionEdgeObstacle>();
	private readonly edgeHandles = new Map<string, IRenderedEdgeHandle>();
	private readonly edgeHandleByPairKey = new Map<string, IRenderedEdgeHandle>();
	private readonly edgesByNodeId = new Map<string, IRenderedEdgeHandle[]>();
	private readonly lastHoverAffectedNodes = new Set<string>();
	private readonly lastHoverAffectedEdges = new Set<IRenderedEdgeHandle>();
	private readonly deptHandles = new Map<string, IOrchDeptHandle>();
	private readonly deptPillRectById = new Map<string, { readonly dept: IOrchestrationDepartmentGroup; readonly x: number; readonly y: number; readonly w: number }>();

	private lastWorldWidth = 0;
	private lastWorldHeight = 0;
	private lastDepartmentBounds: readonly IOrchDeptBounds[] = [];
	private currentNodes: readonly IOrchestrationGraphNode[] = [];
	private currentEdges: readonly IOrchestrationGraphEdge[] = [];
	private currentDirection: OrchestrationDirection = 'TD';
	private currentLayoutMode: OrchestrationLayoutMode | undefined;
	private readonly livePositions = new Map<string, IMissionNodePosition>();

	private selectedNodeIds = new Set<string>();
	private selectedEdgePairKey: string | undefined;
	private hoveredNodeId: string | undefined;
	private connectTargetNodeId: string | undefined;
	private lastViewportCullArgs: { readonly panX: number; readonly panY: number; readonly zoom: number; readonly viewportWidth: number; readonly viewportHeight: number } | undefined;
	private lastLodState: 'high' | 'mid' | 'low' = 'high';
	private readonly xrayBadgeEls = new Map<string, HTMLElement>();

	constructor(
		private readonly worldEl: HTMLElement,
		private readonly emptyHintEl: HTMLElement,
		private readonly hostCatalog: AdeMissionHostCatalog,
		private readonly callbacks: IMissionCanvasRendererCallbacks,
		flowClock?: IAdeTicketFlowClock,
	) {
		super();

		this.edgesSvgEl = svgEl('svg', {
			class: 'ade-mission-edges-svg',
			width: '1280',
			height: '820',
		});
		this.defsEl = this.buildSvgMarkers();
		this.edgesSvgEl.appendChild(this.defsEl);

		this.cloudTerritoriesLayerEl = svgEl('g', { class: 'ade-mission-cloud-territories' });
		this.edgesSvgEl.appendChild(this.cloudTerritoriesLayerEl);

		this.edgesLayerEl = svgEl('g', { class: 'ade-mission-edges-layer' });
		this.edgesSvgEl.appendChild(this.edgesLayerEl);

		// Top-level `<g class="ade-ticket-flow-layer">` particle pool — never cleared during topology incremental syncs!
		this.ticketFlow = this._register(new AdeTicketFlowController(
			this.edgesSvgEl,
			pairKey => this.edgeHandleByPairKey.get(pairKey),
			() => this.edgeHandles.values(),
			flowClock,
		));

		this.alignGuidesLayerEl = svgEl('g', { class: 'ade-mission-align-guides-layer' });
		this.edgesSvgEl.appendChild(this.alignGuidesLayerEl);

		this.connectPreviewPathEl = svgEl('path', {
			class: 'ade-mission-connect-preview',
			d: '',
		});
		this.connectPreviewPathEl.style.display = 'none';
		this.edgesSvgEl.appendChild(this.connectPreviewPathEl);

		this.worldEl.appendChild(this.edgesSvgEl);
		this.nodesLayerEl = append(this.worldEl, $('.ade-mission-nodes-layer'));
		this.anchorRingEl = this.buildSingletonAnchorRing();
		this.worldEl.appendChild(this.anchorRingEl);
	}

	override dispose(): void {
		for (const refs of this.orchStaffHandles.values()) {
			refs.nodeDisposables.dispose();
		}
		for (const refs of this.orchWbHandles.values()) {
			refs.nodeDisposables.dispose();
		}
		this.orchStaffHandles.clear();
		this.orchWbHandles.clear();
		super.dispose();
	}

	private buildSingletonAnchorRing(): HTMLElement {
		const ring = $('.ade-orch-anchor-ring', {
			'data-ade-singleton-anchor-ring': 'true',
		});
		ring.style.left = '0px';
		ring.style.top = '0px';
		ring.hidden = true;

		this._register(addDisposableListener(ring, 'pointerenter', () => {
			if (this.activeAnchorRingNodeId && this.hoveredNodeId !== this.activeAnchorRingNodeId) {
				this.callbacks.onHoverNode(this.activeAnchorRingNodeId);
			}
		}));
		this._register(addDisposableListener(ring, 'pointerleave', (e: PointerEvent) => {
			const related = e.relatedTarget as Node | null;
			if (related && this.activeAnchorRingNodeId) {
				const cardRoot = this.orchStaffHandles.get(this.activeAnchorRingNodeId)?.rootEl
					?? this.orchWbHandles.get(this.activeAnchorRingNodeId)?.rootEl;
				if (cardRoot?.contains(related)) {
					return;
				}
			}
			if (this.hoveredNodeId === this.activeAnchorRingNodeId) {
				this.callbacks.onHoverNode(undefined);
			}
		}));

		for (const side of ORCHESTRATION_ANCHOR_SIDES) {
			for (let slot = 0; slot < ORCHESTRATION_SLOTS_PER_SIDE; slot++) {
				const pct = Math.round(getOrchestrationAnchorFraction(slot, ORCHESTRATION_SLOTS_PER_SIDE) * 100);
				const anchorBtn = append(ring, $(`button.ade-orch-anchor.side-${side}.slot-${slot}.is-connectable`, {
					type: 'button',
					'data-ade-card-interactive': 'true',
					'data-anchor-side': side,
					'data-anchor-slot': String(slot),
					title: adeBi(
						localize('adeOrchAnchorBidirectionalTip', "Drag from this anchor to recruit a subordinate or reparent (<-->)"),
						'从此锚点拖拽以招募下属或调整上下级汇报关系（<-->）',
					),
				})) as HTMLButtonElement;
				if (side === 'top' || side === 'bottom') {
					anchorBtn.style.left = `${pct}%`;
				} else {
					anchorBtn.style.top = `${pct}%`;
				}
				this._register(addDisposableListener(anchorBtn, EventType.DBLCLICK, e => e.stopPropagation()));
				this._register(addDisposableListener(anchorBtn, EventType.POINTER_DOWN, (e: PointerEvent) => {
					const nodeId = this.activeAnchorRingNodeId;
					if (e.button !== 0 || !nodeId || !this.callbacks.onStartConnectDrag) {
						return;
					}
					e.preventDefault();
					e.stopPropagation();
					try {
						anchorBtn.setPointerCapture(e.pointerId);
					} catch { /* synthetic event */ }
					this.callbacks.onStartConnectDrag(nodeId, e, { side, slot });
				}));
				this._register(addDisposableListener(anchorBtn, EventType.POINTER_MOVE, (e: PointerEvent) => {
					this.callbacks.onMoveConnectDrag?.(e);
				}));
				this._register(addDisposableListener(anchorBtn, EventType.POINTER_UP, (e: PointerEvent) => {
					try {
						if (anchorBtn.hasPointerCapture?.(e.pointerId)) {
							anchorBtn.releasePointerCapture(e.pointerId);
						}
					} catch { /* ignore */ }
					this.callbacks.onEndConnectDrag?.(e);
				}));
				this.anchorRingButtons.set(`${side}:${slot}`, anchorBtn);
			}
		}
		return ring;
	}

	private syncSingletonAnchorRing(nodeId: string | undefined): void {
		if (!nodeId) {
			this.activeAnchorRingNodeId = undefined;
			this.anchorRingEl.hidden = true;
			return;
		}
		const pos = this.livePositions.get(nodeId);
		const isWb = this.orchWbHandles.has(nodeId);
		const isStaff = !isWb && this.orchStaffHandles.has(nodeId);
		if (!pos || (!isStaff && !isWb)) {
			this.activeAnchorRingNodeId = undefined;
			this.anchorRingEl.hidden = true;
			return;
		}
		const w = isWb ? ORCH_WHITEBOARD_CARD_WIDTH : ORCH_STAFF_CARD_WIDTH;
		const h = isWb ? ORCH_WHITEBOARD_CARD_HEIGHT : ORCH_STAFF_CARD_HEIGHT;
		this.activeAnchorRingNodeId = nodeId;
		this.anchorRingEl.style.width = `${w}px`;
		this.anchorRingEl.style.height = `${h}px`;
		applyMissionNodeTransform(this.anchorRingEl, pos.x, pos.y, w, h);
		for (const [slotKey, btn] of this.anchorRingButtons) {
			btn.setAttribute('data-ade-connect-port', nodeId);
			const occ = this.occupiedAnchorKeys.get(`${nodeId}:${slotKey}`);
			if (occ) {
				btn.classList.add('is-occupied', occ.kindCls);
				btn.classList.remove(occ.kindCls === 'is-wb-anchor' ? 'is-bidir-anchor' : 'is-wb-anchor');
				btn.style.setProperty('--pin-accent', occ.accent);
			} else {
				btn.classList.remove('is-occupied', 'is-bidir-anchor', 'is-wb-anchor');
				btn.style.removeProperty('--pin-accent');
			}
		}
		this.anchorRingEl.hidden = false;
	}

	private rebuildEdgeAdjacencyIndex(): void {
		this.edgesByNodeId.clear();
		for (const handle of this.edgeHandles.values()) {
			let fromList = this.edgesByNodeId.get(handle.fromId);
			if (!fromList) {
				fromList = [];
				this.edgesByNodeId.set(handle.fromId, fromList);
			}
			fromList.push(handle);
			if (handle.toId !== handle.fromId) {
				let toList = this.edgesByNodeId.get(handle.toId);
				if (!toList) {
					toList = [];
					this.edgesByNodeId.set(handle.toId, toList);
				}
				toList.push(handle);
			}
		}
	}

	/**
	 * Strictly constant world-pixel bidirectional arrowheads (`plan.md` §8.2.1):
	 * - `markerUnits="userSpaceOnUse"`, `viewBox="0 0 10 10"`, `markerWidth="8.5"`, `markerHeight="8.5"`,
	 *   `refX="8.8"`, `refY="5"`, `orient="auto-start-reverse"`.
	 * - Tip protrudes `0.34px` past endpoint (`outset = 6` -> `+5.66px` from `344×188` card border, `+1.66px` outside `+4.0px` ring).
	 * - Never inflates when selected stroke widens from `1.75px` to `2.8px`.
	 */
	private buildSvgMarkers(): SVGDefsElement {
		const defs = svgEl('defs');
		const specs: readonly { readonly id: string; readonly color: string }[] = [
			{ id: 'ade-mission-arrow-default', color: '#38bdf8' },
			{ id: 'ade-mission-arrow-bidir', color: '#38bdf8' },
			{ id: 'ade-mission-arrow-active', color: '#38bdf8' },
			{ id: 'ade-mission-arrow-out', color: '#34d399' },
			...ADE_NODE_COLOR_PRESETS.map(p => ({
				id: `ade-mission-arrow-preset-${p.id}`,
				color: p.hex,
			})),
		];
		for (const spec of specs) {
			const marker = svgEl('marker', {
				id: spec.id,
				viewBox: '0 0 10 10',
				refX: '8.8',
				refY: '5',
				markerUnits: 'userSpaceOnUse',
				markerWidth: '8.5',
				markerHeight: '8.5',
				orient: 'auto-start-reverse',
			});
			marker.appendChild(svgEl('path', {
				class: `ade-mission-arrow-path is-${spec.id}`,
				d: 'M 0.6 1.3 L 9.2 5 L 0.6 8.7 L 2.5 5 z',
				fill: spec.color,
			}));
			defs.appendChild(marker);
		}
		return defs;
	}

	getEdgesSvgElement(): SVGSVGElement {
		return this.edgesSvgEl;
	}

	getEdgeHandleByPairKey(edgePairKey: string): IRenderedEdgeHandle | undefined {
		return this.edgeHandleByPairKey.get(edgePairKey);
	}

	getAllEdgeHandles(): readonly IRenderedEdgeHandle[] {
		return [...this.edgeHandles.values()];
	}

	getCardElement(nodeId: string): HTMLElement | undefined {
		return this.orchStaffHandles.get(nodeId)?.cardEl ?? this.orchWbHandles.get(nodeId)?.cardEl;
	}

	getLastDepartmentBounds(): readonly IOrchDeptBounds[] {
		return this.lastDepartmentBounds;
	}

	triggerTicketTransferAnimation(event: IAdeTicketTransferAnimationEvent): boolean {
		return this.ticketFlow.triggerTransfer(event);
	}

	setSelectedState(nodeIds: ReadonlySet<string>, edgePairKey: string | undefined): void {
		this.selectedNodeIds = new Set(nodeIds);
		this.selectedEdgePairKey = edgePairKey;
		for (const [id, refs] of this.orchStaffHandles) {
			const sel = this.selectedNodeIds.has(id);
			refs.rootEl.classList.toggle('is-selected', sel);
			if (sel) {
				refs.rootEl.setAttribute('data-node-selected', 'true');
			} else {
				refs.rootEl.removeAttribute('data-node-selected');
			}
		}
		for (const [id, refs] of this.orchWbHandles) {
			const sel = this.selectedNodeIds.has(id);
			refs.rootEl.classList.toggle('is-selected', sel);
			if (sel) {
				refs.rootEl.setAttribute('data-node-selected', 'true');
			} else {
				refs.rootEl.removeAttribute('data-node-selected');
			}
		}
		for (const handle of this.edgeHandles.values()) {
			if (handle.isWhiteboardLink) {
				continue;
			}
			const isSel = Boolean(edgePairKey && handle.edgePairKey === edgePairKey);
			handle.group.classList.toggle('is-selected', isSel);
			if (isSel) {
				handle.group.setAttribute('data-edge-selected', 'true');
				handle.path.setAttribute('marker-start', 'url(#ade-mission-arrow-active)');
				handle.path.setAttribute('marker-end', 'url(#ade-mission-arrow-active)');
			} else {
				handle.group.removeAttribute('data-edge-selected');
				if (handle.baseMarkerStart) {
					handle.path.setAttribute('marker-start', handle.baseMarkerStart);
				}
				if (handle.baseMarkerEnd) {
					handle.path.setAttribute('marker-end', handle.baseMarkerEnd);
				}
			}
		}
	}

	setHoveredNode(nodeId: string | undefined): void {
		this.hoveredNodeId = nodeId;
		this.worldEl.classList.toggle('has-node-hover', Boolean(nodeId));

		// Clear only previously affected nodes & edges in O(prevDegree)
		for (const prevId of this.lastHoverAffectedNodes) {
			const staff = this.orchStaffHandles.get(prevId);
			if (staff) {
				staff.rootEl.classList.remove('is-hovered', 'is-neighbor', 'is-upstream', 'is-downstream');
			} else {
				const wb = this.orchWbHandles.get(prevId);
				if (wb) {
					wb.rootEl.classList.remove('is-hovered', 'is-wb-neighbor');
				}
			}
		}
		this.lastHoverAffectedNodes.clear();

		for (const prevEdge of this.lastHoverAffectedEdges) {
			prevEdge.group.classList.remove('is-hover-path', 'is-hover-flow', 'is-outgoing', 'is-incoming');
		}
		this.lastHoverAffectedEdges.clear();

		if (!nodeId) {
			this.syncSingletonAnchorRing(undefined);
			return;
		}

		// Mark hovered node and incident edges in O(degree) — ZERO SVG appendChild DOM reordering!
		const hoveredRoot = this.orchStaffHandles.get(nodeId)?.rootEl ?? this.orchWbHandles.get(nodeId)?.rootEl;
		if (hoveredRoot) {
			hoveredRoot.classList.add('is-hovered');
			this.lastHoverAffectedNodes.add(nodeId);
		}

		const incidentEdges = this.edgesByNodeId.get(nodeId);
		if (incidentEdges) {
			for (const handle of incidentEdges) {
				const isOutgoing: boolean = handle.fromId === nodeId;
				const isIncoming: boolean = handle.toId === nodeId;
				handle.group.classList.add('is-hover-path', 'is-hover-flow');
				handle.group.classList.toggle('is-outgoing', isOutgoing);
				handle.group.classList.toggle('is-incoming', isIncoming && !isOutgoing);
				this.lastHoverAffectedEdges.add(handle);

				const neighborId: string = isOutgoing ? handle.toId : handle.fromId;
				if (neighborId !== nodeId) {
					const neighborStaff = this.orchStaffHandles.get(neighborId);
					if (neighborStaff) {
						neighborStaff.rootEl.classList.add('is-neighbor', isOutgoing ? 'is-downstream' : 'is-upstream');
						this.lastHoverAffectedNodes.add(neighborId);
					} else {
						const neighborWb = this.orchWbHandles.get(neighborId);
						if (neighborWb) {
							neighborWb.rootEl.classList.add('is-wb-neighbor');
							this.lastHoverAffectedNodes.add(neighborId);
						}
					}
				}
			}
		}

		this.syncSingletonAnchorRing(nodeId);
	}

	/**
	 * Viewport AABB frustum culling (+320px margin) + semantic zoom LOD (`0.75` / `0.45`).
	 * Keeps selected, hovered, and dragging cards always visible.
	 */
	updateViewportCullAndLod(
		panX: number,
		panY: number,
		zoom: number,
		viewportWidth: number,
		viewportHeight: number,
	): void {
		this.lastViewportCullArgs = { panX, panY, zoom, viewportWidth, viewportHeight };
		const nextLod: 'high' | 'mid' | 'low' = zoom < 0.45 ? 'low' : (zoom < 0.75 ? 'mid' : 'high');
		if (nextLod !== this.lastLodState) {
			this.lastLodState = nextLod;
			this.worldEl.classList.toggle('zoom-lod-mid', nextLod === 'mid');
			this.worldEl.classList.toggle('zoom-lod-low', nextLod === 'low');
		}

		if (viewportWidth <= 0 || viewportHeight <= 0 || zoom <= 0) {
			return;
		}
		const marginPx = 320;
		const minX = (-panX - marginPx) / zoom;
		const maxX = (-panX + viewportWidth + marginPx) / zoom;
		const minY = (-panY - marginPx) / zoom;
		const maxY = (-panY + viewportHeight + marginPx) / zoom;

		const halfStaffW = ORCH_STAFF_CARD_WIDTH / 2;
		const halfStaffH = ORCH_STAFF_CARD_HEIGHT / 2;
		for (const [id, refs] of this.orchStaffHandles) {
			const pos = this.livePositions.get(id);
			if (!pos || this.selectedNodeIds.has(id) || this.hoveredNodeId === id || refs.rootEl.classList.contains('dragging')) {
				refs.rootEl.classList.remove('is-culled');
				continue;
			}
			const visible = (pos.x + halfStaffW >= minX)
				&& (pos.x - halfStaffW <= maxX)
				&& (pos.y + halfStaffH >= minY)
				&& (pos.y - halfStaffH <= maxY);
			refs.rootEl.classList.toggle('is-culled', !visible);
		}

		const halfWbW = ORCH_WHITEBOARD_CARD_WIDTH / 2;
		const halfWbH = ORCH_WHITEBOARD_CARD_HEIGHT / 2;
		for (const [id, refs] of this.orchWbHandles) {
			const pos = this.livePositions.get(id);
			if (!pos || this.selectedNodeIds.has(id) || this.hoveredNodeId === id || refs.rootEl.classList.contains('dragging')) {
				refs.rootEl.classList.remove('is-culled');
				continue;
			}
			const visible = (pos.x + halfWbW >= minX)
				&& (pos.x - halfWbW <= maxX)
				&& (pos.y + halfWbH >= minY)
				&& (pos.y - halfWbH <= maxY);
			refs.rootEl.classList.toggle('is-culled', !visible);
		}
	}

	setXRaySlotBadges(slotByNodeId: ReadonlyMap<string, number>): void {
		for (const [id, badge] of [...this.xrayBadgeEls.entries()]) {
			if (!slotByNodeId.has(id)) {
				badge.remove();
				this.xrayBadgeEls.delete(id);
			}
		}
		for (const [nodeId, slotNum] of slotByNodeId) {
			const cardEl = this.orchStaffHandles.get(nodeId)?.cardEl;
			if (!cardEl) {
				continue;
			}
			let badge = this.xrayBadgeEls.get(nodeId);
			if (!badge) {
				badge = append(cardEl, $('span.ade-xray-slot-badge', {
					'data-xray-slot': String(slotNum),
				}, String(slotNum)));
				this.xrayBadgeEls.set(nodeId, badge);
			} else {
				badge.setAttribute('data-xray-slot', String(slotNum));
				badge.textContent = String(slotNum);
			}
		}
	}

	setConnectPreview(
		pathD: string | undefined,
		targetNodeId?: string,
	): void {
		if (this.connectTargetNodeId && this.connectTargetNodeId !== targetNodeId) {
			const prev = this.orchStaffHandles.get(this.connectTargetNodeId)?.rootEl
				?? this.orchWbHandles.get(this.connectTargetNodeId)?.rootEl;
			prev?.classList.remove('is-connect-target');
		}
		this.connectTargetNodeId = targetNodeId;
		if (targetNodeId) {
			const next = this.orchStaffHandles.get(targetNodeId)?.rootEl
				?? this.orchWbHandles.get(targetNodeId)?.rootEl;
			next?.classList.add('is-connect-target');
		}
		if (pathD) {
			this.worldEl.classList.add('is-connecting-edge');
			this.connectPreviewPathEl.setAttribute('d', pathD);
			this.connectPreviewPathEl.style.display = '';
		} else {
			this.worldEl.classList.remove('is-connecting-edge');
			this.connectPreviewPathEl.setAttribute('d', '');
			this.connectPreviewPathEl.style.display = 'none';
		}
	}

	renderSnapGuides(guides: readonly IMissionAlignGuide[]): void {
		while (this.alignGuidesLayerEl.firstChild) {
			this.alignGuidesLayerEl.removeChild(this.alignGuidesLayerEl.firstChild);
		}
		for (const g of guides) {
			const line = svgEl('line', {
				class: 'ade-mission-align-guide',
				x1: String(g.axis === 'x' ? g.coord : g.start),
				y1: String(g.axis === 'x' ? g.start : g.coord),
				x2: String(g.axis === 'x' ? g.coord : g.end),
				y2: String(g.axis === 'x' ? g.end : g.coord),
			});
			this.alignGuidesLayerEl.appendChild(line);
		}
	}

	/**
	 * Fast O(degree) incremental card & route update during interactive dragging.
	 * Active 3000ms Ticket flow particles immediately adhere to the updated path on the exact same frame!
	 */
	updateDraggedNodesPositions(updatedPositions: ReadonlyMap<string, IMissionNodePosition>, primaryMovedNodeId?: string): void {
		const movedIds = new Set<string>();
		for (const [id, pos] of updatedPositions.entries()) {
			movedIds.add(id);
			this.livePositions.set(id, pos);
			const staff = this.orchStaffHandles.get(id);
			if (staff) {
				applyMissionNodeTransform(staff.rootEl, pos.x, pos.y, ORCH_STAFF_CARD_WIDTH, ORCH_STAFF_CARD_HEIGHT);
			}
			const wb = this.orchWbHandles.get(id);
			if (wb) {
				applyMissionNodeTransform(wb.rootEl, pos.x, pos.y, ORCH_WHITEBOARD_CARD_WIDTH, ORCH_WHITEBOARD_CARD_HEIGHT);
			}
		}
		if (this.activeAnchorRingNodeId && movedIds.has(this.activeAnchorRingNodeId)) {
			this.syncSingletonAnchorRing(this.activeAnchorRingNodeId);
		}

		this.syncWorldCanvasBounds(true);
		renderOrchestrationMultiAnchorEdges(
			this.currentNodes,
			this.currentEdges,
			this.livePositions,
			this.currentDirection,
			this.currentLayoutMode,
			this.createEdgesRenderContext(),
			{
				forceRebuild: false,
				movedNodeId: updatedPositions.size === 1 ? primaryMovedNodeId : undefined,
				movedNodeIds: movedIds,
			},
		);
		if (this.ticketFlow.getActiveCount() > 0) {
			this.ticketFlow.reconcileNow();
		}
	}

	/**
	 * Fast O(staffCount) context window meter & live working output update during LLM streaming — zero layout/edge recompute.
	 */
	patchStaffContextUsage(
		contextUsageByAgentId: ReadonlyMap<string, IAdeAgentContextUsage>,
		liveChatStateByAgentId?: ReadonlyMap<string, 'idle' | 'working' | 'pending'>,
	): void {
		if (this.orchStaffHandles.size === 0) {
			return;
		}
		const cardBuildCtx = this.createCardBuildContext();
		for (const [agentId, refs] of this.orchStaffHandles) {
			patchOrchStaffContextMeterOnly(
				refs,
				liveChatStateByAgentId?.get(agentId),
				contextUsageByAgentId.get(agentId),
				cardBuildCtx,
			);
		}
	}

	clearStaffOptimisticWorking(
		agentId: string,
		liveChatState?: 'idle' | 'working' | 'pending',
		contextUsage?: IAdeAgentContextUsage,
	): void {
		const refs = this.orchStaffHandles.get(agentId);
		if (refs) {
			clearOrchStaffOptimisticWorking(refs, liveChatState, contextUsage);
		}
	}

	syncGraph(snapshot: IMissionCanvasRenderSnapshot, forceRebuild = false): void {
		const {
			direction,
			layoutMode,
			nodes,
			edges,
			departments,
			positions,
			agentNodesById,
			whiteboardsById,
			tickets,
			linkedAgentsById,
			liveChatStateByAgentId,
			contextUsageByAgentId,
		} = snapshot;

		this.currentNodes = nodes;
		this.currentEdges = edges;
		this.currentDirection = direction;
		this.currentLayoutMode = layoutMode;
		this.livePositions.clear();
		for (const [id, p] of positions.entries()) {
			this.livePositions.set(id, p);
		}

		this.worldEl.classList.toggle('dir-td', direction === 'TD');
		this.worldEl.classList.toggle('dir-lr', direction === 'LR');

		const staffCount = nodes.filter(n => n.kind === 'staff').length;
		if (nodes.length === 0) {
			this.clearCanvasDom();
			this.renderEmptySoleL1Hint();
			return;
		}
		if (staffCount === 0) {
			this.renderEmptySoleL1Hint();
		} else {
			this.emptyHintDisposables.clear();
			this.emptyHintEl.hidden = true;
			clearNode(this.emptyHintEl);
		}

		if (forceRebuild) {
			this.inlineEditDisposables.clear();
			this.graphDisposables.clear();
			for (const refs of this.orchStaffHandles.values()) {
				refs.nodeDisposables.dispose();
			}
			for (const refs of this.orchWbHandles.values()) {
				refs.nodeDisposables.dispose();
			}
			this.orchStaffHandles.clear();
			this.orchWbHandles.clear();
			this.orchAnchorButtons.clear();
			this.occupiedAnchorPins.clear();
			this.occupiedAnchorKeys.clear();
			this.prevCardObstacles.clear();
			this.xrayBadgeEls.clear();
			clearNode(this.nodesLayerEl);
		} else {
			// Keyed node.id DOM diffing: remove ONLY deleted or kind-changed cards (zero clearNode flicker!)
			const nextKindById = new Map<string, 'staff' | 'whiteboard'>();
			for (const n of nodes) {
				nextKindById.set(n.id, n.kind === 'whiteboard' ? 'whiteboard' : 'staff');
			}
			for (const [id, refs] of [...this.orchStaffHandles.entries()]) {
				if (nextKindById.get(id) !== 'staff') {
					refs.nodeDisposables.dispose();
					refs.rootEl.remove();
					this.orchStaffHandles.delete(id);
					this.xrayBadgeEls.get(id)?.remove();
					this.xrayBadgeEls.delete(id);
					this.lastHoverAffectedNodes.delete(id);
				}
			}
			for (const [id, refs] of [...this.orchWbHandles.entries()]) {
				if (nextKindById.get(id) !== 'whiteboard') {
					refs.nodeDisposables.dispose();
					refs.rootEl.remove();
					this.orchWbHandles.delete(id);
					this.lastHoverAffectedNodes.delete(id);
				}
			}
		}

		this.syncWorldCanvasBounds();

		const derived = buildOrchGraphDerivedIndex(edges, tickets);
		const activeStaffNodeIds = new Set<string>();
		for (const n of nodes) {
			if (n.kind === 'staff') {
				const chatSt = liveChatStateByAgentId?.get(n.id);
				if (chatSt === 'working' || (derived.heldTicketsByAgent.get(n.id)?.length ?? 0) > 0) {
					activeStaffNodeIds.add(n.id);
				}
			}
		}

		// 1. Nested Department Regions
		this.lastDepartmentBounds = renderOrchestrationDepartmentRegions(
			nodes,
			departments,
			this.livePositions,
			{
				cloudTerritoriesLayerEl: this.cloudTerritoriesLayerEl,
				deptDisposables: this.deptDisposables,
				deptHandles: this.deptHandles,
				deptPillRectById: this.deptPillRectById,
				activeStaffNodeIds,
				bindDepartmentPillInteractions: (pg, gd, gm, ge) => this.bindDepartmentPillInteractions(pg, gd, gm, ge),
			},
			forceRebuild,
		);

		// 2. Staff (`344×188`) & Whiteboard (`276×164`) Cards (keyed in-place diff)
		const cardBuildCtx = this.createCardBuildContext();
		for (const oNode of nodes) {
			const pos = this.livePositions.get(oNode.id) ?? { x: 340, y: 240 };
			if (oNode.kind === 'whiteboard') {
				const wb = whiteboardsById.get(oNode.id) ?? {
					board_id: oNode.id,
					project_id: '',
					name: oNode.label,
					owner_id: oNode.ownerId ?? null,
					dept_id: oNode.departmentId ?? null,
					storage_host: oNode.storageHost ?? 'local',
					migration_state: 'idle',
					migration_epoch: 0,
					tag_categories: oNode.tagCategories ?? [],
					created_at: 0,
					updated_at: 0,
				};
				const existingWb = this.orchWbHandles.get(oNode.id);
				if (existingWb) {
					patchOrchWhiteboardCardDom(existingWb, { oNode, pos, wb, derived }, cardBuildCtx);
				} else {
					const created = buildOrchWhiteboardCardDom({ oNode, pos, wb, derived }, cardBuildCtx);
					this.bindCardCommonInteractions(created.rootEl, created.cardEl, oNode, created.nodeDisposables);
					this.orchWbHandles.set(oNode.id, created);
				}
			} else {
				const agentNode = agentNodesById.get(oNode.id);
				const linkedAgent = linkedAgentsById?.get(oNode.id);
				const liveChatState = liveChatStateByAgentId?.get(oNode.id);
				const contextUsage = contextUsageByAgentId?.get(oNode.id);
				const existingStaff = this.orchStaffHandles.get(oNode.id);
				if (existingStaff) {
					patchOrchStaffCardDom(existingStaff, { oNode, pos, agentNode, linkedAgent, liveChatState, contextUsage, derived }, cardBuildCtx);
				} else {
					const created = buildOrchStaffCardDom({ oNode, pos, agentNode, linkedAgent, liveChatState, contextUsage, derived }, cardBuildCtx);
					this.bindCardCommonInteractions(created.rootEl, created.cardEl, oNode, created.nodeDisposables);
					this.orchStaffHandles.set(oNode.id, created);
				}
			}
		}

		// 3. Forced Bidirectional Multi-Anchor Edges (`outset = 6` + `22px` rigid stubs)
		const edgeRenderResult = renderOrchestrationMultiAnchorEdges(
			nodes,
			edges,
			this.livePositions,
			direction,
			layoutMode,
			this.createEdgesRenderContext(),
			{ forceRebuild },
		);
		this.rebuildEdgeAdjacencyIndex();

		this.setSelectedState(this.selectedNodeIds, this.selectedEdgePairKey);
		if (this.hoveredNodeId) {
			this.setHoveredNode(this.hoveredNodeId);
		}
		if (this.lastViewportCullArgs) {
			this.updateViewportCullAndLod(
				this.lastViewportCullArgs.panX,
				this.lastViewportCullArgs.panY,
				this.lastViewportCullArgs.zoom,
				this.lastViewportCullArgs.viewportWidth,
				this.lastViewportCullArgs.viewportHeight,
			);
		}
		if (edgeRenderResult.rebuilt) {
			this.ticketFlow.invalidateEdgeDomHandles();
		}
		if (this.ticketFlow.getActiveCount() > 0) {
			this.ticketFlow.reconcileNow();
		}
	}

	private renderEmptySoleL1Hint(): void {
		this.emptyHintDisposables.clear();
		clearNode(this.emptyHintEl);
		this.emptyHintEl.hidden = false;

		const card = append(this.emptyHintEl, $('.ade-empty-l1-onboarding-card', {
			'data-ade-empty-l1-guide': 'true',
		}));
		const iconWrap = append(card, $('.ade-empty-l1-icon-wrap'));
		append(iconWrap, $('span.codicon.codicon-organization'));

		append(card, $('.ade-empty-l1-title', {}, adeBi(
			localize('adeEmptyCanvasL1Title', "Initialize Project Organization Tree"),
			'初始化项目组织树（创建唯一顶层 L1 负责人）',
		)));
		append(card, $('.ade-empty-l1-desc', {}, adeBi(
			localize(
				'adeEmptyCanvasL1Desc',
				"Every Project starts with a single top-level L1 Lead (is_top_role = true). Select Host → Engine → Model → Effort → Name & Role Summary to bootstrap the reporting tree.",
			),
			'每个 Project 画布以唯一顶层 L1 负责人（is_top_role = true）为单父汇报树根节点。请按「主机 → 引擎 → 模型 → 思考档位 → 姓名与职责」五步创建 L1 节点，随后即可招募下属、划分部门与创建共享白板。',
		)));

		if (this.callbacks.onCreateSoleTopRoleFromEmptyHint) {
			const createBtn = append(card, $('button.ade-mission-token-action-btn.primary.ade-empty-l1-create-btn', {
				type: 'button',
				'data-ade-create-sole-l1': 'true',
			}, adeBi(
				localize('adeEmptyCanvasCreateL1Btn', "+ Create Top-Level L1 Lead"),
				'+ 创建唯一顶层 L1 负责人',
			))) as HTMLButtonElement;
			this.emptyHintDisposables.add(addDisposableListener(createBtn, EventType.POINTER_DOWN, e => e.stopPropagation()));
			this.emptyHintDisposables.add(addDisposableListener(createBtn, EventType.CLICK, e => {
				e.stopPropagation();
				this.callbacks.onCreateSoleTopRoleFromEmptyHint?.();
			}));
		}
	}

	private clearCanvasDom(): void {
		this.lastWorldWidth = 0;
		this.lastWorldHeight = 0;
		this.lastDepartmentBounds = [];
		this.inlineEditDisposables.clear();
		this.graphDisposables.clear();
		this.deptDisposables.clear();
		this.edgeDisposables.clear();
		for (const refs of this.orchStaffHandles.values()) {
			refs.nodeDisposables.dispose();
		}
		for (const refs of this.orchWbHandles.values()) {
			refs.nodeDisposables.dispose();
		}
		this.orchStaffHandles.clear();
		this.orchWbHandles.clear();
		this.orchAnchorButtons.clear();
		this.occupiedAnchorPins.clear();
		this.occupiedAnchorKeys.clear();
		this.prevCardObstacles.clear();
		this.edgeHandles.clear();
		this.edgeHandleByPairKey.clear();
		this.edgesByNodeId.clear();
		this.lastHoverAffectedNodes.clear();
		this.lastHoverAffectedEdges.clear();
		this.xrayBadgeEls.clear();
		this.syncSingletonAnchorRing(undefined);
		this.deptHandles.clear();
		this.deptPillRectById.clear();
		this.ticketFlow.clearAll();
		clearNode(this.nodesLayerEl);
		while (this.cloudTerritoriesLayerEl.firstChild) {
			this.cloudTerritoriesLayerEl.removeChild(this.cloudTerritoriesLayerEl.firstChild);
		}
		while (this.edgesLayerEl.firstChild) {
			this.edgesLayerEl.removeChild(this.edgesLayerEl.firstChild);
		}
	}

	private syncWorldCanvasBounds(expandOnly = false): void {
		const worldSize = computeMissionWorldSize(this.livePositions);
		const nextW = expandOnly ? Math.max(this.lastWorldWidth, worldSize.width) : worldSize.width;
		const nextH = expandOnly ? Math.max(this.lastWorldHeight, worldSize.height) : worldSize.height;
		if (nextW === this.lastWorldWidth && nextH === this.lastWorldHeight) {
			return;
		}
		this.lastWorldWidth = nextW;
		this.lastWorldHeight = nextH;
		this.worldEl.style.width = `${nextW}px`;
		this.worldEl.style.height = `${nextH}px`;
		this.edgesSvgEl.setAttribute('width', String(nextW));
		this.edgesSvgEl.setAttribute('height', String(nextH));
	}

	private applyCustomNodeColor(nodeEl: HTMLElement, rawColor: string | undefined): void {
		const norm = normalizeAdeNodeColor(rawColor);
		const hex = resolveAdeNodeColorHex(norm);
		if (hex) {
			nodeEl.classList.add('has-custom-color');
			nodeEl.style.setProperty('--ade-node-custom-color', hex);
		} else {
			nodeEl.classList.remove('has-custom-color');
			nodeEl.style.removeProperty('--ade-node-custom-color');
		}
	}

	private mountNodeColorTrigger(
		parentEl: HTMLElement,
		nodeId: string,
		label: string,
		rawColor: string | undefined,
		store: DisposableStore,
	): void {
		if (!this.callbacks.onOpenNodeColorPopover) {
			return;
		}
		const hex = resolveAdeNodeColorHex(rawColor);
		const btn = append(parentEl, $('button.ade-node-color-dot-btn', {
			type: 'button',
			'data-ade-card-interactive': 'true',
			'data-ade-node-color-btn': nodeId,
			title: adeBi(localize('adeNodeColorBtnTip', "Customize card accent color"), '自定义卡片主题颜色'),
		})) as HTMLButtonElement;
		if (hex) {
			btn.style.setProperty('--dot-color', hex);
			btn.classList.add('has-color');
		}
		store.add(addDisposableListener(btn, EventType.POINTER_DOWN, e => e.stopPropagation()));
		store.add(addDisposableListener(btn, EventType.DBLCLICK, e => e.stopPropagation()));
		store.add(addDisposableListener(btn, EventType.CLICK, e => {
			e.stopPropagation();
			this.callbacks.onOpenNodeColorPopover?.(nodeId, label, rawColor, btn);
		}));
	}

	private bindMultiAnchorConnectDrag(
		oNode: IOrchestrationGraphNode,
		anchorEl: HTMLButtonElement,
		side: OrchestrationAnchorSide,
		slot: number,
	): void {
		this.graphDisposables.add(addDisposableListener(anchorEl, EventType.POINTER_DOWN, (e: PointerEvent) => {
			if (e.button !== 0 || !this.callbacks.onStartConnectDrag) {
				return;
			}
			e.preventDefault();
			e.stopPropagation();
			try {
				anchorEl.setPointerCapture(e.pointerId);
			} catch { /* synthetic event */ }
			this.callbacks.onStartConnectDrag(oNode.id, e, { side, slot });
		}));
		this.graphDisposables.add(addDisposableListener(anchorEl, EventType.POINTER_MOVE, (e: PointerEvent) => {
			this.callbacks.onMoveConnectDrag?.(e);
		}));
		this.graphDisposables.add(addDisposableListener(anchorEl, EventType.POINTER_UP, (e: PointerEvent) => {
			try {
				if (anchorEl.hasPointerCapture?.(e.pointerId)) {
					anchorEl.releasePointerCapture(e.pointerId);
				}
			} catch { /* ignore */ }
			this.callbacks.onEndConnectDrag?.(e);
		}));
	}

	private bindDepartmentPillInteractions(
		pillGroup: SVGGElement,
		getDept: () => IOrchestrationDepartmentGroup,
		getMemberIds: () => readonly string[],
		getEmptyCenter: () => IMissionNodePosition | undefined,
	): void {
		this.deptDisposables.add(addDisposableListener(pillGroup, EventType.POINTER_DOWN, (e: PointerEvent) => {
			if (e.button !== 0 || !this.callbacks.onStartDepartmentDrag) {
				return;
			}
			e.stopPropagation();
			try {
				(pillGroup as unknown as Element).setPointerCapture?.(e.pointerId);
			} catch { /* ignore */ }
			this.callbacks.onStartDepartmentDrag(getDept(), getMemberIds(), e, getEmptyCenter());
		}));
		this.deptDisposables.add(addDisposableListener(pillGroup, EventType.POINTER_MOVE, (e: PointerEvent) => {
			this.callbacks.onMoveDepartmentDrag?.(e);
		}));
		this.deptDisposables.add(addDisposableListener(pillGroup, EventType.POINTER_UP, (e: PointerEvent) => {
			try {
				(pillGroup as unknown as Element).releasePointerCapture?.(e.pointerId);
			} catch { /* ignore */ }
			this.callbacks.onEndDepartmentDrag?.(e);
		}));
		this.deptDisposables.add(addDisposableListener(pillGroup, EventType.CONTEXT_MENU, (e: MouseEvent) => {
			if (!this.callbacks.onDepartmentContextMenu) {
				return;
			}
			e.preventDefault();
			e.stopPropagation();
			this.callbacks.onDepartmentContextMenu(getDept(), e.clientX, e.clientY);
		}));
	}

	private bindCardCommonInteractions(
		nodeEl: HTMLElement,
		cardEl: HTMLElement,
		oNode: IOrchestrationGraphNode,
		cardDisposables: DisposableStore,
	): void {
		cardDisposables.add(addDisposableListener(nodeEl, 'pointerenter', () => {
			this.callbacks.onHoverNode(oNode.id);
		}));
		cardDisposables.add(addDisposableListener(nodeEl, 'pointerleave', (e: PointerEvent) => {
			const related = e.relatedTarget as Node | null;
			if (related && this.anchorRingEl.contains(related)) {
				return;
			}
			if (this.hoveredNodeId === oNode.id) {
				this.callbacks.onHoverNode(undefined);
			}
		}));

		const gestureDisposables = cardDisposables.add(new DisposableStore());
		let downEvent: PointerEvent | undefined;
		let downClientX = 0;
		let downClientY = 0;
		let dragStarted = false;
		let movedDuringPress = false;
		let pointerSelectedThisGesture = false;
		let lastPrimaryClickAt = 0;
		let lastPrimaryClickX = 0;
		let lastPrimaryClickY = 0;
		let lastOpenedAt = 0;

		const openPrimaryCardTarget = (e: MouseEvent): void => {
			const now = Date.now();
			if (now - lastOpenedAt < CARD_OPEN_DEDUP_MS) {
				return;
			}
			lastOpenedAt = now;
			lastPrimaryClickAt = 0;
			if (oNode.kind === 'whiteboard') {
				const wbRef = this.orchWbHandles.get(oNode.id);
				if (wbRef) {
					this.callbacks.onOpenWhiteboardPopover?.(wbRef.whiteboard, cardEl);
				}
			} else {
				this.callbacks.onOpenAgentSession(oNode.id, Boolean(e.altKey || e.metaKey || e.ctrlKey));
			}
		};

		cardDisposables.add(addDisposableListener(cardEl, EventType.POINTER_DOWN, (e: PointerEvent) => {
			if (e.button !== 0) {
				return;
			}
			const target = e.target instanceof Element ? e.target : null;
			if (target?.closest(ADE_CARD_INTERACTIVE_SELECTOR)) {
				return;
			}
			e.stopPropagation();
			gestureDisposables.clear();
			downEvent = e;
			downClientX = e.clientX;
			downClientY = e.clientY;
			dragStarted = false;
			movedDuringPress = false;
			pointerSelectedThisGesture = true;
			this.callbacks.onSelectNode?.(oNode.id, e.shiftKey || e.metaKey || e.ctrlKey);

			const targetWin = getWindow(cardEl);
			const onPointerMove = (ev: PointerEvent) => {
				if (!downEvent || ev.pointerId !== downEvent.pointerId) {
					return;
				}
				const dist = Math.hypot(ev.clientX - downClientX, ev.clientY - downClientY);
				if (!dragStarted) {
					if (dist < NODE_DRAG_THRESHOLD_PX) {
						return;
					}
					dragStarted = true;
					movedDuringPress = true;
					lastPrimaryClickAt = 0;
					nodeEl.classList.add('dragging');
					try {
						cardEl.setPointerCapture(ev.pointerId);
					} catch { /* synthetic */ }
					this.callbacks.onStartNodeDrag(oNode.id, downEvent);
				}
				this.callbacks.onDragNodeMove(oNode.id, ev);
			};

			const finishGesture = (ev: PointerEvent) => {
				if (!downEvent || ev.pointerId !== downEvent.pointerId) {
					return;
				}
				gestureDisposables.clear();
				const wasDragging = dragStarted;
				dragStarted = false;
				downEvent = undefined;
				if (ev.type === 'pointercancel' || wasDragging) {
					pointerSelectedThisGesture = false;
				}
				if (!wasDragging) {
					return;
				}
				nodeEl.classList.remove('dragging');
				try {
					if (cardEl.hasPointerCapture?.(ev.pointerId)) {
						cardEl.releasePointerCapture(ev.pointerId);
					}
				} catch { /* ignore */ }
				this.callbacks.onEndNodeDrag(oNode.id, ev);
			};

			gestureDisposables.add(addDisposableListener(targetWin, EventType.POINTER_MOVE, onPointerMove));
			gestureDisposables.add(addDisposableListener(targetWin, EventType.POINTER_UP, finishGesture));
			gestureDisposables.add(addDisposableListener(targetWin, 'pointercancel', finishGesture));
		}));

		cardDisposables.add(addDisposableListener(cardEl, EventType.CLICK, (e: MouseEvent) => {
			const wasPointerSelected = pointerSelectedThisGesture;
			pointerSelectedThisGesture = false;
			if (movedDuringPress) {
				movedDuringPress = false;
				lastPrimaryClickAt = 0;
				return;
			}
			const target = e.target instanceof Element ? e.target : null;
			if (target?.closest(ADE_CARD_INTERACTIVE_SELECTOR)) {
				lastPrimaryClickAt = 0;
				return;
			}
			e.stopPropagation();
			const isAdditive = Boolean(e.shiftKey || e.metaKey || e.ctrlKey);
			if (!wasPointerSelected) {
				this.callbacks.onSelectNode?.(oNode.id, isAdditive);
			}
			if (isAdditive) {
				lastPrimaryClickAt = 0;
				return;
			}
			const now = Date.now();
			const isRapidSecondClick = lastPrimaryClickAt > 0
				&& (now - lastPrimaryClickAt <= CARD_DOUBLE_CLICK_WINDOW_MS)
				&& (Math.hypot(e.clientX - lastPrimaryClickX, e.clientY - lastPrimaryClickY) <= CARD_DOUBLE_CLICK_MAX_JITTER_PX);
			if (e.detail >= 2 || isRapidSecondClick) {
				openPrimaryCardTarget(e);
				return;
			}
			lastPrimaryClickAt = now;
			lastPrimaryClickX = e.clientX;
			lastPrimaryClickY = e.clientY;
		}));

		cardDisposables.add(addDisposableListener(cardEl, EventType.DBLCLICK, (e: MouseEvent) => {
			const target = e.target instanceof Element ? e.target : null;
			if (target?.closest(ADE_CARD_INTERACTIVE_SELECTOR)) {
				e.stopPropagation();
				return;
			}
			e.stopPropagation();
			openPrimaryCardTarget(e);
		}));

		cardDisposables.add(addDisposableListener(cardEl, EventType.CONTEXT_MENU, (e: MouseEvent) => {
			if (!this.callbacks.onNodeContextMenu) {
				return;
			}
			e.preventDefault();
			e.stopPropagation();
			const curLabel = (oNode.kind === 'whiteboard'
				? this.orchWbHandles.get(oNode.id)?.whiteboard.name
				: this.orchStaffHandles.get(oNode.id)?.agentNode?.name) ?? oNode.label;
			this.callbacks.onNodeContextMenu(oNode.id, curLabel, oNode.kind, e.clientX, e.clientY);
		}));
	}

	startInlineNodeRename(nodeId: string): void {
		if (!this.callbacks.onRenameNode) {
			return;
		}
		const staffRef = this.orchStaffHandles.get(nodeId);
		const wbRef = this.orchWbHandles.get(nodeId);
		const titleEl = staffRef?.titleEl ?? wbRef?.titleEl;
		const currentLabel = staffRef?.agentNode?.name ?? wbRef?.whiteboard.name ?? this.currentNodes.find(n => n.id === nodeId)?.label;
		if (!titleEl || currentLabel === undefined) {
			return;
		}

		this.inlineEditDisposables.clear();
		clearNode(titleEl);
		const input = append(titleEl, $('input.ade-mission-inline-rename-input', {
			type: 'text',
			value: currentLabel,
			'data-ade-inline-rename': nodeId,
		})) as HTMLInputElement;

		let finished = false;
		const commit = (apply: boolean) => {
			if (finished) {
				return;
			}
			finished = true;
			const nextVal = input.value.trim();
			this.inlineEditDisposables.clear();
			titleEl.textContent = apply && nextVal ? nextVal : currentLabel;
			titleEl.title = titleEl.textContent;
			if (apply && nextVal && nextVal !== currentLabel) {
				this.callbacks.onRenameNode?.(nodeId, nextVal);
			}
		};

		this.inlineEditDisposables.add(addDisposableListener(input, EventType.POINTER_DOWN, e => e.stopPropagation()));
		this.inlineEditDisposables.add(addDisposableListener(input, EventType.CLICK, e => e.stopPropagation()));
		this.inlineEditDisposables.add(addDisposableListener(input, EventType.DBLCLICK, e => e.stopPropagation()));
		this.inlineEditDisposables.add(addDisposableListener(input, EventType.BLUR, () => commit(true)));
		this.inlineEditDisposables.add(addDisposableListener(input, EventType.KEY_DOWN, (e: KeyboardEvent) => {
			e.stopPropagation();
			if (e.key === 'Enter') {
				e.preventDefault();
				commit(true);
			} else if (e.key === 'Escape') {
				e.preventDefault();
				commit(false);
			}
		}));
		input.focus();
		input.select();
	}

	private createCardBuildContext(): IOrchCardBuildContext {
		return {
			nodesLayerEl: this.nodesLayerEl,
			graphDisposables: this.graphDisposables,
			hostCatalog: this.hostCatalog,
			orchAnchorButtons: this.orchAnchorButtons,
			applyCustomNodeColor: (el, c) => this.applyCustomNodeColor(el, c),
			mountNodeColorTrigger: (p, id, lbl, c, s) => this.mountNodeColorTrigger(p, id, lbl, c, s),
			bindMultiAnchorConnectDrag: (n, a, s, sl) => this.bindMultiAnchorConnectDrag(n, a, s, sl),
			startInlineNodeRename: id => this.startInlineNodeRename(id),
			onOpenWhiteboardPopover: this.callbacks.onOpenWhiteboardPopover,
			onOpenDepartmentById: this.callbacks.onOpenDepartmentById,
			onOpenModelPopover: (id, ag, eng, anc, opts) => this.callbacks.onOpenModelPopover(id, ag, eng, anc, opts),
			onOpenEffortPopover: (id, ag, eng, anc, opts) => this.callbacks.onOpenEffortPopover?.(id, ag, eng, anc, opts),
			onOpenEnginePopover: (id, ag, eng, anc, opts) => this.callbacks.onOpenEnginePopover(id, ag, eng, anc, opts),
			onOpenHostPopover: (id, ag, host, anc, opts) => this.callbacks.onOpenHostPopover?.(id, ag, host, anc, opts),
			onOpenStaffEditPopover: this.callbacks.onOpenStaffEditPopover,
			onOpenAgentSession: (id, side) => this.callbacks.onOpenAgentSession(id, side),
			onSendInlinePrompt: this.callbacks.onSendInlinePrompt,
			onCancelInlinePrompt: this.callbacks.onCancelInlinePrompt,
			onInlineInputFocusChange: this.callbacks.onInlineInputFocusChange,
			onRenameNodeAvailable: Boolean(this.callbacks.onRenameNode),
		};
	}

	private createEdgesRenderContext(): IOrchEdgesRenderContext {
		return {
			edgesLayerEl: this.edgesLayerEl,
			edgeDisposables: this.edgeDisposables,
			edgeHandles: this.edgeHandles,
			edgeHandleByPairKey: this.edgeHandleByPairKey,
			orchAnchorButtons: this.orchAnchorButtons,
			occupiedAnchorKeys: this.occupiedAnchorKeys,
			deptPillRectById: this.deptPillRectById,
			occupiedAnchorPins: this.occupiedAnchorPins,
			prevCardObstacles: this.prevCardObstacles,
			selectedEdgePairKey: this.selectedEdgePairKey,
			layoutMode: (this.currentLayoutMode === 'lr' || this.currentDirection === 'LR') ? 'LR' : 'TD',
			onHoverStaffEdge: this.callbacks.onHoverStaffEdge,
			onMoveStaffEdge: this.callbacks.onMoveStaffEdge,
			onLeaveStaffEdge: this.callbacks.onLeaveStaffEdge,
			onClickStaffEdge: this.callbacks.onClickStaffEdge,
			onClickWhiteboardLink: (boardId: string) => {
				const wbRef = this.orchWbHandles.get(boardId);
				if (wbRef) {
					this.callbacks.onOpenWhiteboardPopover?.(wbRef.whiteboard, wbRef.cardEl);
				}
			},
		};
	}
}

export function getMissionNodeSize(node: Pick<IOrchestrationGraphNode, 'kind'>): { readonly width: number; readonly height: number } {
	return getOrchestrationNodeSize(node);
}
