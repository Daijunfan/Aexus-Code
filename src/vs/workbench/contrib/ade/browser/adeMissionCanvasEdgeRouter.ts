/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { addDisposableListener, EventType } from '../../../../base/browser/dom.js';
import { mainWindow } from '../../../../base/browser/window.js';
import { Disposable, DisposableStore } from '../../../../base/common/lifecycle.js';
import {
	canonicalEdgePairKey,
	IAdeTicketTransferAnimationEvent,
	IAdeTicketTransferHop,
} from '../../../../platform/ade/common/adeModels.js';
import {
	normalizeAdeNodeColor,
	resolveAdeAutoCardAccent,
	resolveAdeNodeColorHex,
} from '../../../../platform/ade/common/adeNodeColors.js';
import {
	computeOrchestrationMultiAnchorRoutes,
	detourPolylineAroundPillBoxes,
	getOrchestrationNodeSize,
	IMissionEdgeObstacle,
	IMissionNodePosition,
	IOrchestrationDepartmentGroup,
	IOrchestrationGraphEdge,
	IOrchestrationGraphNode,
	IOrchestrationRoutedEdge,
	ORCH_CORNER_RADIUS,
	ORCH_RIGID_STUB_LENGTH,
	OrchestrationDirection,
	OrchestrationLayoutMode,
	reanchorOrchestrationRoute,
} from '../../../../platform/ade/common/adeOrchestrationLayout.js';

const SVG_NS = 'http://www.w3.org/2000/svg';

/** Strict 3000ms Ticket transfer animation invariant (`plan.md` §0.1.4 & §8.3). */
export const ADE_TICKET_FLOW_DURATION_MS = 3_000;

export function svgEl<K extends keyof SVGElementTagNameMap>(tag: K, attrs?: Record<string, string>): SVGElementTagNameMap[K] {
	const el = document.createElementNS(SVG_NS, tag);
	if (attrs) {
		for (const [k, v] of Object.entries(attrs)) {
			el.setAttribute(k, v);
		}
	}
	return el;
}

export function boxesOverlap(a: IMissionEdgeObstacle, b: IMissionEdgeObstacle): boolean {
	return a.minX <= b.maxX && a.maxX >= b.minX && a.minY <= b.maxY && a.maxY >= b.minY;
}

export function computeRouteBbox(points: readonly { readonly x: number; readonly y: number }[], pad = 20): IMissionEdgeObstacle {
	let minX = Infinity;
	let maxX = -Infinity;
	let minY = Infinity;
	let maxY = -Infinity;
	for (const pt of points) {
		if (pt.x < minX) { minX = pt.x; }
		if (pt.x > maxX) { maxX = pt.x; }
		if (pt.y < minY) { minY = pt.y; }
		if (pt.y > maxY) { maxY = pt.y; }
	}
	if (!Number.isFinite(minX)) {
		return { minX: 0, maxX: 0, minY: 0, maxY: 0 };
	}
	return { minX: minX - pad, maxX: maxX + pad, minY: minY - pad, maxY: maxY + pad };
}

export function computePolylineLength(points: readonly { readonly x: number; readonly y: number }[]): number {
	let total = 0;
	for (let i = 0; i < points.length - 1; i++) {
		total += Math.hypot(points[i + 1].x - points[i].x, points[i + 1].y - points[i].y);
	}
	return total;
}

export interface IEdgeArcLengthLut {
	readonly coords: Float32Array;
	readonly cumLen: Float32Array;
	readonly totalLength: number;
	readonly count: number;
}

export function buildPolylineArcLengthLut(
	points: readonly { readonly x: number; readonly y: number }[],
): IEdgeArcLengthLut {
	const count = points.length;
	const coords = new Float32Array(count * 2);
	const cumLen = new Float32Array(count);
	let total = 0;
	for (let i = 0; i < count; i++) {
		const p = points[i];
		coords[i * 2] = p.x;
		coords[i * 2 + 1] = p.y;
		if (i > 0) {
			const prev = points[i - 1];
			total += Math.hypot(p.x - prev.x, p.y - prev.y);
		}
		cumLen[i] = total;
	}
	return {
		coords,
		cumLen,
		totalLength: Math.max(1, total),
		count,
	};
}

export function sampleArcLengthLut(
	lut: IEdgeArcLengthLut,
	arcLen: number,
): { readonly x: number; readonly y: number } {
	const n = lut.count;
	if (n === 0) {
		return { x: 0, y: 0 };
	}
	if (n === 1) {
		return { x: lut.coords[0], y: lut.coords[1] };
	}
	const maxLen = lut.cumLen[n - 1];
	if (arcLen <= 0 || maxLen <= 0.001) {
		return { x: lut.coords[0], y: lut.coords[1] };
	}
	if (arcLen >= maxLen) {
		return { x: lut.coords[(n - 1) * 2], y: lut.coords[(n - 1) * 2 + 1] };
	}
	// Binary search for segment [lo, lo + 1] containing arcLen
	let lo = 0;
	let hi = n - 2;
	while (lo < hi) {
		const mid = (lo + hi) >>> 1;
		if (lut.cumLen[mid + 1] < arcLen) {
			lo = mid + 1;
		} else {
			hi = mid;
		}
	}
	const s0 = lut.cumLen[lo];
	const s1 = lut.cumLen[lo + 1];
	const seg = s1 - s0;
	const t = seg > 0.001 ? Math.max(0, Math.min(1, (arcLen - s0) / seg)) : 0;
	const x0 = lut.coords[lo * 2];
	const y0 = lut.coords[lo * 2 + 1];
	const x1 = lut.coords[(lo + 1) * 2];
	const y1 = lut.coords[(lo + 1) * 2 + 1];
	return {
		x: x0 + (x1 - x0) * t,
		y: y0 + (y1 - y0) * t,
	};
}

export function samplePolylineAtArcLength(
	points: readonly { readonly x: number; readonly y: number }[],
	arcLen: number,
): { readonly x: number; readonly y: number } {
	if (points.length === 0) {
		return { x: 0, y: 0 };
	}
	if (points.length === 1) {
		return points[0];
	}
	let rem = Math.max(0, arcLen);
	for (let i = 0; i < points.length - 1; i++) {
		const a = points[i];
		const b = points[i + 1];
		const seg = Math.hypot(b.x - a.x, b.y - a.y);
		if (rem <= seg || i === points.length - 2) {
			const t = seg > 0.001 ? Math.max(0, Math.min(1, rem / seg)) : 0;
			return {
				x: a.x + (b.x - a.x) * t,
				y: a.y + (b.y - a.y) * t,
			};
		}
		rem -= seg;
	}
	return points[points.length - 1];
}

export function measureSvgPillWidth(text: string, padPx: number, minW: number, maxW: number): number {
	let px = 0;
	for (let i = 0; i < text.length; i++) {
		const code = text.charCodeAt(i);
		px += code > 0x2e7f ? 13 : 7.2;
	}
	return Math.round(Math.max(minW, Math.min(maxW, px + padPx)));
}

export function resolveArrowMarkerUrlForColor(rawColor: string | undefined, fallbackId: string): string {
	const mappedRaw = rawColor === 'tangerine' ? 'orange' : rawColor;
	const norm = normalizeAdeNodeColor(mappedRaw);
	if (norm && !norm.startsWith('#')) {
		return `url(#ade-mission-arrow-preset-${norm})`;
	}
	return `url(#${fallbackId})`;
}

function resolveOrchestrationEdgeAccent(
	fromNode: IOrchestrationGraphNode,
	toNode: IOrchestrationGraphNode,
	isWhiteboardLink: boolean,
): { readonly hex: string; readonly markerToken: string | undefined } {
	if (isWhiteboardLink) {
		const rawToken = toNode.kind === 'whiteboard' ? (toNode.color ?? fromNode.color) : (fromNode.color ?? toNode.color);
		return {
			hex: resolveAdeNodeColorHex(rawToken) ?? '#a78bfa',
			markerToken: rawToken,
		};
	}
	const explicitToken = toNode.color ?? fromNode.color;
	const explicitHex = resolveAdeNodeColorHex(explicitToken);
	if (explicitHex) {
		return { hex: explicitHex, markerToken: explicitToken };
	}
	const autoAccent = resolveAdeAutoCardAccent({
		isTopRole: toNode.isTopRole,
		level: toNode.tier,
		agentId: toNode.id,
		departmentId: toNode.departmentId,
		department: toNode.department,
		roleLabel: toNode.label,
		roleSummary: toNode.roleSummary,
	});
	return {
		hex: autoAccent.hex,
		markerToken: autoAccent.paletteId,
	};
}

// ============================================================================
// Strict 3000ms Arc-Length Proportional Multi-Hop Ticket Flow Particle Pool
// ============================================================================

export interface IAdeTicketFlowClock {
	now(): number;
	requestFrame(callback: (frameTime: number) => void): number;
	cancelFrame(handle: number): void;
}

export function createDefaultTicketFlowClock(): IAdeTicketFlowClock {
	return {
		now: () => Date.now(),
		requestFrame: cb => mainWindow.requestAnimationFrame(cb),
		cancelFrame: handle => mainWindow.cancelAnimationFrame(handle),
	};
}

/**
 * Splits total `3000ms` across tree-path segments $e_1, \dots, e_k$ strictly proportional to
 * each SVG `<path>`'s real geometric arc length $L_i$, satisfying $\sum_{i=1}^k \Delta t_i \equiv 3000\text{ ms}$.
 */
export function computeRelaySegmentDurations(
	segmentLengths: readonly number[],
	totalDurationMs = ADE_TICKET_FLOW_DURATION_MS,
): readonly number[] {
	if (segmentLengths.length === 0) {
		return [];
	}
	if (segmentLengths.length === 1) {
		return [totalDurationMs];
	}
	const safeLens = segmentLengths.map(l => (Number.isFinite(l) && l > 0 ? l : 1));
	const totalLen = safeLens.reduce((acc, v) => acc + v, 0);
	if (totalLen <= 0) {
		const eq = totalDurationMs / safeLens.length;
		const out = safeLens.map(() => eq);
		const prefixSum = out.slice(0, -1).reduce((a, b) => a + b, 0);
		out[out.length - 1] = totalDurationMs - prefixSum;
		return out;
	}
	const durations: number[] = [];
	let runningSum = 0;
	for (let i = 0; i < safeLens.length - 1; i++) {
		const dt = totalDurationMs * (safeLens[i] / totalLen);
		durations.push(dt);
		runningSum += dt;
	}
	durations.push(Math.max(0, totalDurationMs - runningSum));
	return durations;
}

export interface IRenderedEdgeHandle {
	readonly group: SVGGElement;
	readonly path: SVGPathElement;
	readonly hoverStreamPath: SVGPathElement;
	readonly hitPath: SVGPathElement;
	readonly haloPath: SVGPathElement;
	readonly edgeId: string;
	readonly edgePairKey: string;
	readonly fromId: string;
	readonly toId: string;
	readonly isWhiteboardLink: boolean;
	readonly isBidirectional: boolean;
	baseMarkerStart?: string;
	baseMarkerEnd?: string;
	staticAccentHex: string;
	route: IOrchestrationRoutedEdge;
	bbox: IMissionEdgeObstacle;
	cachedTotalLength?: number;
	arcLengthLut?: IEdgeArcLengthLut;
}

export interface IAdeActiveTicketTransferSnapshot {
	readonly transferId: string;
	readonly ticketId: string;
	readonly taskId: string;
	readonly transferredAt: number;
	readonly currentHopIndex: number;
	readonly currentEdgePairKey: string;
	readonly currentDirection: 'forward' | 'reverse';
	readonly progress: number;
	readonly x: number;
	readonly y: number;
	readonly segmentLengths: readonly number[];
	readonly segmentDurationsMs: readonly number[];
}

interface IActiveFlowParticleItem {
	readonly transferId: string;
	readonly event: IAdeTicketTransferAnimationEvent;
	readonly orderedHops: readonly IAdeTicketTransferHop[];
	readonly rootEl: SVGGElement;
	readonly trail2El: SVGCircleElement;
	readonly trail1El: SVGCircleElement;
	readonly bodyEl: SVGGElement;
	currentHopIndex: number;
	currentEdgePairKey: string;
	currentDirection: 'forward' | 'reverse';
	progress: number;
	x: number;
	y: number;
	segmentLengths: readonly number[];
	segmentDurationsMs: readonly number[];
}

export function getOrBuildEdgeArcLengthLut(handle: IRenderedEdgeHandle): IEdgeArcLengthLut {
	if (handle.arcLengthLut) {
		return handle.arcLengthLut;
	}
	const lut = buildPolylineArcLengthLut(handle.route.points);
	handle.arcLengthLut = lut;
	handle.cachedTotalLength = lut.totalLength;
	return lut;
}

export function getOrMeasureEdgeTotalLength(handle: IRenderedEdgeHandle): number {
	if (typeof handle.cachedTotalLength === 'number' && Number.isFinite(handle.cachedTotalLength) && handle.cachedTotalLength > 0.05) {
		return handle.cachedTotalLength;
	}
	return getOrBuildEdgeArcLengthLut(handle).totalLength;
}

/**
 * Shared single-`requestAnimationFrame` SVG world-coordinate Ticket flow particle pool:
 * - Renders `<g class="ade-ticket-flow-layer">` on `edgesSvgEl` top layer.
 * - Strictly enforces $\sum_{i=1}^k \Delta t_i \equiv 3000\text{ ms}$ along single-hop or multi-hop reporting tree paths.
 * - Supports concurrent multi-particle forward (`parent -> child`) and reverse (`child -> parent`) flows on the same edge.
 * - Dynamically tracks dragged card polylines on the next frame and reconciles wall-clock elapsed time on tab visibility recovery.
 * - Recycles expired DOM at `elapsed >= 3000` and cancels `rAF` immediately when pool is empty (`zero idle CPU`).
 */
export class AdeTicketFlowController extends Disposable {
	readonly layerEl: SVGGElement;
	private readonly activeTransfers = new Map<string, IActiveFlowParticleItem>();
	private readonly highlightedEdgePairKeys = new Set<string>();
	private rafHandle: number | undefined;
	private seqCounter = 0;
	private clock: IAdeTicketFlowClock;

	constructor(
		edgesSvgEl: SVGSVGElement,
		private readonly resolveEdgeByPairKey: (edgePairKey: string) => IRenderedEdgeHandle | undefined,
		_getAllEdgeHandles?: () => Iterable<IRenderedEdgeHandle>,
		clock?: IAdeTicketFlowClock,
	) {
		super();
		this.clock = clock ?? createDefaultTicketFlowClock();
		this.layerEl = svgEl('g', {
			class: 'ade-ticket-flow-layer',
			'data-ade-ticket-flow-layer': 'true',
		});
		edgesSvgEl.appendChild(this.layerEl);

		const doc = edgesSvgEl.ownerDocument ?? mainWindow.document;
		this._register(addDisposableListener(doc, 'visibilitychange', () => {
			if (doc.hidden) {
				this.stopFrameLoop();
			} else {
				this.reconcileNow();
			}
		}));
	}

	setClock(clock: IAdeTicketFlowClock): void {
		this.stopFrameLoop();
		this.clock = clock;
		if (this.activeTransfers.size > 0) {
			this.ensureFrameLoop();
		}
	}

	isFrameLoopRunning(): boolean {
		return this.rafHandle !== undefined;
	}

	getActiveCount(): number {
		return this.activeTransfers.size;
	}

	getActiveSnapshots(): readonly IAdeActiveTicketTransferSnapshot[] {
		const out: IAdeActiveTicketTransferSnapshot[] = [];
		for (const item of this.activeTransfers.values()) {
			out.push({
				transferId: item.transferId,
				ticketId: item.event.ticket_id,
				taskId: item.event.task_id,
				transferredAt: item.event.transferred_at,
				currentHopIndex: item.currentHopIndex,
				currentEdgePairKey: item.currentEdgePairKey,
				currentDirection: item.currentDirection,
				progress: item.progress,
				x: item.x,
				y: item.y,
				segmentLengths: item.segmentLengths,
				segmentDurationsMs: item.segmentDurationsMs,
			});
		}
		return out;
	}

	triggerTransfer(event: IAdeTicketTransferAnimationEvent): boolean {
		if (!event.hops || event.hops.length === 0) {
			return false;
		}
		const now = this.clock.now();
		const elapsed = now - event.transferred_at;
		if (elapsed >= ADE_TICKET_FLOW_DURATION_MS) {
			return false;
		}

		const orderedHops = [...event.hops].sort((a, b) => a.hop_seq - b.hop_seq);
		// Verify at least one hop exists on the current canvas
		const hasAnyRenderedEdge = orderedHops.some(h => Boolean(this.resolveEdgeByPairKey(h.edge_pair_key)));
		if (!hasAnyRenderedEdge) {
			return false;
		}

		const baseId = event.transfer_group_id?.trim() || `${event.ticket_id}:${event.task_id}:${event.transferred_at}`;
		const transferId = this.activeTransfers.has(baseId)
			? `${baseId}#${++this.seqCounter}`
			: baseId;

		// Determine visual color: downward (`parent -> child`) = sky cyan, upward (`child -> parent`) = emerald
		const firstHop = orderedHops[0];
		const firstEdge = this.resolveEdgeByPairKey(firstHop.edge_pair_key);
		const isReverseInitial = Boolean(firstEdge && firstHop.hop_from_id === firstEdge.toId);

		const rootEl = svgEl('g', {
			class: `ade-ticket-flow-particle${isReverseInitial ? ' is-return is-reverse' : ' is-dispatch'}`,
			'data-transfer-id': transferId,
			'data-ticket-id': event.ticket_id,
			'data-task-id': event.task_id,
			'data-transit-duration-ms': String(ADE_TICKET_FLOW_DURATION_MS),
		});
		this.syncParticleDirectionStyle(rootEl, isReverseInitial);

		const trail2El = svgEl('circle', {
			class: 'ade-ticket-flow-trail is-outer',
			r: '3.2',
			cx: '0',
			cy: '0',
		});
		const trail1El = svgEl('circle', {
			class: 'ade-ticket-flow-trail is-inner',
			r: '4.6',
			cx: '0',
			cy: '0',
		});
		const bodyEl = svgEl('g', { class: 'ade-ticket-flow-head' });
		const bloomEl = svgEl('circle', {
			class: 'ade-ticket-flow-bloom',
			r: '9.5',
			cx: '0',
			cy: '0',
		});
		const coreRingEl = svgEl('circle', {
			class: 'ade-ticket-flow-core-ring',
			r: '5.5',
			cx: '0',
			cy: '0',
		});
		const coreDotEl = svgEl('circle', {
			class: 'ade-ticket-flow-core',
			r: '2.8',
			cx: '0',
			cy: '0',
		});
		bodyEl.appendChild(bloomEl);
		bodyEl.appendChild(coreRingEl);
		bodyEl.appendChild(coreDotEl);

		rootEl.appendChild(trail2El);
		rootEl.appendChild(trail1El);
		rootEl.appendChild(bodyEl);
		this.layerEl.appendChild(rootEl);

		const item: IActiveFlowParticleItem = {
			transferId,
			event,
			orderedHops,
			rootEl,
			trail2El,
			trail1El,
			bodyEl,
			currentHopIndex: 0,
			currentEdgePairKey: firstHop.edge_pair_key,
			currentDirection: isReverseInitial ? 'reverse' : 'forward',
			progress: 0,
			x: 0,
			y: 0,
			segmentLengths: [],
			segmentDurationsMs: [],
		};
		this.activeTransfers.set(transferId, item);
		this.stepAllParticles(now);
		if (this.activeTransfers.size > 0) {
			this.ensureFrameLoop();
		}
		return true;
	}

	/**
	 * Immediately reconciles all active particles against `clock.now()` (used after tab visibility
	 * restore, card drag route updates, or topology refreshes).
	 */
	reconcileNow(): void {
		const now = this.clock.now();
		this.stepAllParticles(now);
		if (this.activeTransfers.size === 0) {
			this.stopFrameLoop();
		} else {
			this.ensureFrameLoop();
		}
	}

	invalidateEdgeDomHandles(): void {
		this.highlightedEdgePairKeys.clear();
	}

	clearAll(): void {
		this.stopFrameLoop();
		for (const item of this.activeTransfers.values()) {
			item.rootEl.remove();
		}
		this.activeTransfers.clear();
		this.syncActiveEdgeHighlights(new Set());
		this.highlightedEdgePairKeys.clear();
	}

	override dispose(): void {
		this.clearAll();
		this.layerEl.remove();
		super.dispose();
	}

	private ensureFrameLoop(): void {
		if (this.rafHandle !== undefined || this.activeTransfers.size === 0) {
			return;
		}
		this.rafHandle = this.clock.requestFrame(() => {
			this.rafHandle = undefined;
			const now = this.clock.now();
			this.stepAllParticles(now);
			if (this.activeTransfers.size > 0) {
				this.ensureFrameLoop();
			}
		});
	}

	private stopFrameLoop(): void {
		if (this.rafHandle !== undefined) {
			this.clock.cancelFrame(this.rafHandle);
			this.rafHandle = undefined;
		}
	}

	private syncParticleDirectionStyle(rootEl: SVGGElement, isReverse: boolean): void {
		const isLightTheme = Boolean(this.layerEl.closest('.monaco-workbench.vs, .monaco-workbench.hc-light'));
		const sig = `${isReverse ? 'r' : 'f'}:${isLightTheme ? 'l' : 'd'}`;
		if (rootEl.dataset.adeDirSig === sig) {
			return;
		}
		rootEl.dataset.adeDirSig = sig;
		rootEl.classList.toggle('is-return', isReverse);
		rootEl.classList.toggle('is-reverse', isReverse);
		rootEl.classList.toggle('is-dispatch', !isReverse);
		const color = isLightTheme
			? (isReverse ? '#059669' : '#0284c7')
			: (isReverse ? '#34d399' : '#38bdf8');
		rootEl.style.setProperty('--flow-color', color);
		rootEl.style.setProperty('--puck-color', color);
	}

	private stepAllParticles(now: number): void {
		const liveEdgePairKeys = new Set<string>();

		for (const [transferId, item] of [...this.activeTransfers.entries()]) {
			const elapsed = now - item.event.transferred_at;
			if (elapsed >= ADE_TICKET_FLOW_DURATION_MS) {
				item.rootEl.remove();
				this.activeTransfers.delete(transferId);
				continue;
			}

			// Measure real SVG `<path>` lengths across the entire single-parent tree relay path
			const resolvedSegments: Array<{
				readonly hop: IAdeTicketTransferHop;
				readonly handle: IRenderedEdgeHandle;
				readonly length: number;
			}> = [];
			for (const hop of item.orderedHops) {
				const handle = this.resolveEdgeByPairKey(hop.edge_pair_key);
				if (!handle) {
					continue;
				}
				const len = getOrMeasureEdgeTotalLength(handle);
				resolvedSegments.push({ hop, handle, length: len });
			}

			if (resolvedSegments.length === 0) {
				// All edges along this path were deleted from topology -> recycle cleanly
				item.rootEl.remove();
				this.activeTransfers.delete(transferId);
				continue;
			}

			const segLengths = resolvedSegments.map(s => s.length);
			const segDurations = computeRelaySegmentDurations(segLengths, ADE_TICKET_FLOW_DURATION_MS);
			const totalLength = segLengths.reduce((a, b) => a + b, 0);

			const clampedElapsed = Math.max(0, elapsed);
			const u = Math.min(1, clampedElapsed / ADE_TICKET_FLOW_DURATION_MS);
			const targetGlobalArc = u * totalLength;

			let accLen = 0;
			let activeIdx = resolvedSegments.length - 1;
			let segOffset = resolvedSegments[activeIdx].length;
			for (let i = 0; i < resolvedSegments.length; i++) {
				const segLen = resolvedSegments[i].length;
				if (targetGlobalArc <= accLen + segLen || i === resolvedSegments.length - 1) {
					activeIdx = i;
					segOffset = Math.max(0, Math.min(segLen, targetGlobalArc - accLen));
					break;
				}
				accLen += segLen;
			}

			const activeSeg = resolvedSegments[activeIdx];
			const isReverse = activeSeg.hop.hop_from_id === activeSeg.handle.toId;
			const localArc = isReverse
				? Math.max(0, activeSeg.length - segOffset)
				: segOffset;
			const wakeSign = isReverse ? 1 : -1;
			const trail1Arc = Math.max(0, Math.min(activeSeg.length, localArc + wakeSign * 11));
			const trail2Arc = Math.max(0, Math.min(activeSeg.length, localArc + wakeSign * 22));

			const activeLut = getOrBuildEdgeArcLengthLut(activeSeg.handle);
			const headPt = sampleArcLengthLut(activeLut, localArc);
			const t1Pt = sampleArcLengthLut(activeLut, trail1Arc);
			const t2Pt = sampleArcLengthLut(activeLut, trail2Arc);

			item.bodyEl.setAttribute('transform', `translate(${headPt.x.toFixed(2)}, ${headPt.y.toFixed(2)})`);
			item.trail1El.setAttribute('cx', t1Pt.x.toFixed(2));
			item.trail1El.setAttribute('cy', t1Pt.y.toFixed(2));
			item.trail2El.setAttribute('cx', t2Pt.x.toFixed(2));
			item.trail2El.setAttribute('cy', t2Pt.y.toFixed(2));

			const direction: 'forward' | 'reverse' = isReverse ? 'reverse' : 'forward';
			item.currentHopIndex = activeIdx;
			item.currentEdgePairKey = activeSeg.hop.edge_pair_key;
			item.currentDirection = direction;
			item.progress = u;
			item.x = headPt.x;
			item.y = headPt.y;
			item.segmentLengths = segLengths;
			item.segmentDurationsMs = segDurations;

			item.rootEl.setAttribute('data-hop-index', String(activeIdx));
			item.rootEl.setAttribute('data-edge-pair-key', activeSeg.hop.edge_pair_key);
			item.rootEl.setAttribute('data-direction', direction);
			this.syncParticleDirectionStyle(item.rootEl, isReverse);

			liveEdgePairKeys.add(activeSeg.hop.edge_pair_key);
		}

		this.syncActiveEdgeHighlights(liveEdgePairKeys);
	}

	private syncActiveEdgeHighlights(liveEdgePairKeys: ReadonlySet<string>): void {
		for (const prevKey of [...this.highlightedEdgePairKeys]) {
			if (!liveEdgePairKeys.has(prevKey)) {
				this.highlightedEdgePairKeys.delete(prevKey);
				const handle = this.resolveEdgeByPairKey(prevKey);
				if (handle && !handle.isWhiteboardLink) {
					handle.group.classList.remove('is-orch-live-flow');
					handle.haloPath.classList.remove('is-live');
				}
			}
		}
		for (const nextKey of liveEdgePairKeys) {
			if (!this.highlightedEdgePairKeys.has(nextKey)) {
				const handle = this.resolveEdgeByPairKey(nextKey);
				if (handle && !handle.isWhiteboardLink) {
					handle.group.classList.add('is-orch-live-flow');
					handle.haloPath.classList.add('is-live');
					this.highlightedEdgePairKeys.add(nextKey);
				}
			}
		}
	}
}

// ============================================================================
// Nested Department Bounding Regions & Forced Bidirectional Edge Router
// ============================================================================

export interface IOrchDeptHandle {
	dept: IOrchestrationDepartmentGroup;
	readonly group: SVGGElement;
	readonly frameRect: SVGRectElement;
	readonly pillGroup: SVGGElement;
	readonly pillBg: SVGRectElement;
	readonly pillText: SVGTextElement;
	readonly grips: readonly SVGCircleElement[];
	emptyHint?: SVGTextElement;
	memberIds: readonly string[];
	emptyCenter?: IMissionNodePosition;
	boxX: number;
	boxY: number;
	boxW: number;
	boxH: number;
	x: number;
	y: number;
	w: number;
}

export interface IOrchDeptBounds {
	readonly id: string;
	readonly minX: number;
	readonly minY: number;
	readonly maxX: number;
	readonly maxY: number;
	readonly colorHex?: string;
}

export function computeEmptyDeptFallbackPositions(
	_nodes: readonly IOrchestrationGraphNode[],
	_departments: readonly IOrchestrationDepartmentGroup[],
	_positions: ReadonlyMap<string, IMissionNodePosition>,
): readonly IMissionNodePosition[] {
	return [];
}

export interface IOrchDeptRenderContext {
	readonly cloudTerritoriesLayerEl: SVGGElement;
	readonly deptDisposables: DisposableStore;
	readonly deptHandles: Map<string, IOrchDeptHandle>;
	readonly deptPillRectById: Map<string, { readonly dept: IOrchestrationDepartmentGroup; readonly x: number; readonly y: number; readonly w: number }>;
	readonly activeStaffNodeIds?: ReadonlySet<string>;
	readonly bindDepartmentPillInteractions: (
		pillGroup: SVGGElement,
		getDept: () => IOrchestrationDepartmentGroup,
		getMemberIds: () => readonly string[],
		getEmptyCenter: () => IMissionNodePosition | undefined,
	) => void;
}

export function renderOrchestrationDepartmentRegions(
	_nodes: readonly IOrchestrationGraphNode[],
	_departments: readonly IOrchestrationDepartmentGroup[],
	_positions: ReadonlyMap<string, IMissionNodePosition>,
	ctx: IOrchDeptRenderContext,
	_forceRebuild = false,
): readonly IOrchDeptBounds[] {
	// Giant department background bounding boxes intentionally disabled:
	// Department membership is displayed cleanly on each Staff/Whiteboard card badge.
	if (ctx.deptHandles.size > 0 || ctx.deptPillRectById.size > 0 || ctx.cloudTerritoriesLayerEl.firstChild) {
		ctx.deptDisposables.clear();
		ctx.deptHandles.clear();
		ctx.deptPillRectById.clear();
		while (ctx.cloudTerritoriesLayerEl.firstChild) {
			ctx.cloudTerritoriesLayerEl.removeChild(ctx.cloudTerritoriesLayerEl.firstChild);
		}
	}
	return [];
}

export interface IOrchEdgesRenderContext {
	readonly edgesLayerEl: SVGGElement;
	readonly edgeDisposables: DisposableStore;
	readonly edgeHandles: Map<string, IRenderedEdgeHandle>;
	readonly edgeHandleByPairKey: Map<string, IRenderedEdgeHandle>;
	readonly orchAnchorButtons: ReadonlyMap<string, HTMLButtonElement>;
	readonly occupiedAnchorKeys?: Map<string, { readonly kindCls: 'is-wb-anchor' | 'is-bidir-anchor'; readonly accent: string }>;
	readonly deptPillRectById: ReadonlyMap<string, { readonly dept: IOrchestrationDepartmentGroup; readonly x: number; readonly y: number; readonly w: number }>;
	readonly occupiedAnchorPins?: Map<HTMLButtonElement, string>;
	readonly prevCardObstacles?: Map<string, IMissionEdgeObstacle>;
	readonly selectedEdgePairKey: string | undefined;
	readonly layoutMode?: 'TD' | 'LR';
	readonly onHoverStaffEdge?: (edgePairKey: string, clientX: number, clientY: number) => void;
	readonly onMoveStaffEdge?: (edgePairKey: string, clientX: number, clientY: number) => void;
	readonly onLeaveStaffEdge?: (edgePairKey: string) => void;
	readonly onClickStaffEdge?: (edgePairKey: string, clientX: number, clientY: number) => void;
	readonly onClickWhiteboardLink?: (boardId: string, anchorEl: SVGElement) => void;
}

/**
 * Renders single-parent reporting tree edges and whiteboard dashed links:
 * - Every staff parent-child edge is STRICTLY bidirectional (`marker-start` AND `marker-end` bound simultaneously).
 * - Every whiteboard attachment edge is dashed with `outset = 0` and ZERO arrowheads.
 * - ZERO `<title>` elements on edges (`plan.md` §8.4.1).
 * - Incremental O(degree) drag updates + occupied-anchor diffing so 120Hz dragging touches zero unrelated DOM/edges.
 */
export function renderOrchestrationMultiAnchorEdges(
	nodes: readonly IOrchestrationGraphNode[],
	edges: readonly IOrchestrationGraphEdge[],
	positions: ReadonlyMap<string, IMissionNodePosition>,
	direction: OrchestrationDirection,
	layoutMode: OrchestrationLayoutMode | undefined,
	ctx: IOrchEdgesRenderContext,
	options?: {
		readonly forceRebuild?: boolean;
		readonly movedNodeId?: string;
		readonly movedNodeIds?: ReadonlySet<string>;
	},
): { readonly rebuilt: boolean } {
	const clearAllOccupiedPins = () => {
		if (ctx.occupiedAnchorPins) {
			for (const pin of ctx.occupiedAnchorPins.keys()) {
				pin.classList.remove('is-occupied', 'is-bidir-anchor', 'is-wb-anchor');
				pin.style.removeProperty('--pin-accent');
			}
			ctx.occupiedAnchorPins.clear();
		} else {
			for (const pin of ctx.orchAnchorButtons.values()) {
				pin.classList.remove('is-occupied', 'is-bidir-anchor', 'is-wb-anchor');
				pin.style.removeProperty('--pin-accent');
			}
		}
	};

	if (edges.length === 0) {
		clearAllOccupiedPins();
		ctx.edgeDisposables.clear();
		ctx.edgeHandles.clear();
		ctx.edgeHandleByPairKey.clear();
		while (ctx.edgesLayerEl.firstChild) {
			ctx.edgesLayerEl.removeChild(ctx.edgesLayerEl.firstChild);
		}
		return { rebuilt: true };
	}

	const canPatchInPlace = !options?.forceRebuild
		&& ctx.edgeHandles.size === edges.length
		&& edges.every(e => ctx.edgeHandles.has(e.id));

	if (!canPatchInPlace) {
		clearAllOccupiedPins();
		ctx.edgeDisposables.clear();
		ctx.edgeHandles.clear();
		ctx.edgeHandleByPairKey.clear();
		while (ctx.edgesLayerEl.firstChild) {
			ctx.edgesLayerEl.removeChild(ctx.edgesLayerEl.firstChild);
		}
	} else if (!ctx.occupiedAnchorPins) {
		for (const pin of ctx.orchAnchorButtons.values()) {
			pin.classList.remove('is-occupied', 'is-bidir-anchor', 'is-wb-anchor');
			pin.style.removeProperty('--pin-accent');
		}
	}

	const effectiveMovedIds: ReadonlySet<string> | undefined = options?.movedNodeIds && options.movedNodeIds.size > 0
		? options.movedNodeIds
		: (options?.movedNodeId ? new Set([options.movedNodeId]) : undefined);

	const nodeById = new Map(nodes.map(n => [n.id, n]));
	const allObstacles: Array<{ readonly id: string; readonly box: IMissionEdgeObstacle }> = [];
	const rawCardBoxes: IMissionEdgeObstacle[] = [];
	const nextCardObstacles = new Map<string, IMissionEdgeObstacle>();
	const dirtyObstacleZones: IMissionEdgeObstacle[] = [];

	for (const n of nodes) {
		const p = positions.get(n.id);
		if (!p) {
			continue;
		}
		const sz = getOrchestrationNodeSize(n);
		rawCardBoxes.push({
			minX: p.x - sz.width / 2,
			maxX: p.x + sz.width / 2,
			minY: p.y - sz.height / 2,
			maxY: p.y + sz.height / 2,
		});
		const obstacleBox: IMissionEdgeObstacle = {
			minX: p.x - sz.width / 2 - 10,
			maxX: p.x + sz.width / 2 + 10,
			minY: p.y - sz.height / 2 - 10,
			maxY: p.y + sz.height / 2 + 10,
		};
		allObstacles.push({ id: n.id, box: obstacleBox });
		nextCardObstacles.set(n.id, obstacleBox);
		if (canPatchInPlace && effectiveMovedIds?.has(n.id)) {
			dirtyObstacleZones.push({
				minX: obstacleBox.minX - 18,
				maxX: obstacleBox.maxX + 18,
				minY: obstacleBox.minY - 18,
				maxY: obstacleBox.maxY + 18,
			});
			const prevBox = ctx.prevCardObstacles?.get(n.id);
			if (prevBox) {
				dirtyObstacleZones.push({
					minX: prevBox.minX - 18,
					maxX: prevBox.maxX + 18,
					minY: prevBox.minY - 18,
					maxY: prevBox.maxY + 18,
				});
			}
		}
	}

	if (ctx.prevCardObstacles) {
		ctx.prevCardObstacles.clear();
		for (const [id, box] of nextCardObstacles) {
			ctx.prevCardObstacles.set(id, box);
		}
	}

	const deptPillBoxes: IMissionEdgeObstacle[] = [];
	for (const p of ctx.deptPillRectById.values()) {
		deptPillBoxes.push({
			minX: p.x - 4,
			maxX: p.x + p.w + 4,
			minY: p.y - 14,
			maxY: p.y + 14,
		});
	}

	const isIncrementalDrag = Boolean(canPatchInPlace && effectiveMovedIds && effectiveMovedIds.size > 0);
	const rawRoutes = isIncrementalDrag
		? undefined
		: computeOrchestrationMultiAnchorRoutes(nodes, edges, positions, {
			direction,
			cornerRadius: ORCH_CORNER_RADIUS,
			layoutMode,
		});

	const nextOccupiedPins = new Map<HTMLButtonElement, { readonly kindCls: 'is-wb-anchor' | 'is-bidir-anchor'; readonly accent: string; readonly sig: string }>();
	const nextOccupiedKeys = ctx.occupiedAnchorKeys ? new Map<string, { readonly kindCls: 'is-wb-anchor' | 'is-bidir-anchor'; readonly accent: string }>() : undefined;
	const recordPin = (anchorKey: string, isWhiteboardLink: boolean, accent: string) => {
		const kindCls: 'is-wb-anchor' | 'is-bidir-anchor' = isWhiteboardLink ? 'is-wb-anchor' : 'is-bidir-anchor';
		if (nextOccupiedKeys) {
			nextOccupiedKeys.set(anchorKey, { kindCls, accent });
		}
		const pin = ctx.orchAnchorButtons.get(anchorKey);
		if (!pin) {
			return;
		}
		nextOccupiedPins.set(pin, { kindCls, accent, sig: `${kindCls}|${accent}` });
	};

	const reanchorMode: 'TD' | 'LR' = (ctx.layoutMode === 'LR' || layoutMode === 'lr' || direction === 'LR') ? 'LR' : 'TD';

	for (const edge of edges) {
		const fromNode = nodeById.get(edge.from);
		const toNode = nodeById.get(edge.to);
		if (!fromNode || !toNode) {
			continue;
		}
		const isWhiteboardLink = Boolean(edge.isWhiteboardLink || fromNode.kind === 'whiteboard' || toNode.kind === 'whiteboard');
		const existing = canPatchInPlace ? ctx.edgeHandles.get(edge.id) : undefined;

		// Fast O(1) skip for completely unaffected edges during interactive card drag
		if (existing && isIncrementalDrag && effectiveMovedIds) {
			const touchesMoved = effectiveMovedIds.has(edge.from) || effectiveMovedIds.has(edge.to);
			if (!touchesMoved) {
				let intersectsMovedObstacle = false;
				for (let i = 0; i < dirtyObstacleZones.length; i++) {
					if (boxesOverlap(dirtyObstacleZones[i], existing.bbox)) {
						intersectsMovedObstacle = true;
						break;
					}
				}
				if (!intersectsMovedObstacle) {
					recordPin(`${edge.from}:${existing.route.fromAnchor.side}:${existing.route.fromAnchor.slot}`, isWhiteboardLink, existing.staticAccentHex);
					recordPin(`${edge.to}:${existing.route.toAnchor.side}:${existing.route.toAnchor.slot}`, isWhiteboardLink, existing.staticAccentHex);
					continue;
				}
			}
		}

		let baseRoute: IOrchestrationRoutedEdge | undefined;
		if (existing && isIncrementalDrag && effectiveMovedIds) {
			if (effectiveMovedIds.has(edge.from) || effectiveMovedIds.has(edge.to)) {
				baseRoute = reanchorOrchestrationRoute(edge, existing.route, nodeById, positions, allObstacles, reanchorMode);
			} else {
				baseRoute = existing.route;
			}
		} else {
			baseRoute = rawRoutes?.get(edge.id);
		}
		if (!baseRoute) {
			continue;
		}

		const rigidStub = isWhiteboardLink ? 14 : ORCH_RIGID_STUB_LENGTH;
		const cornerRadius = isWhiteboardLink ? 12 : ORCH_CORNER_RADIUS;
		const detoured = detourPolylineAroundPillBoxes(baseRoute.points, deptPillBoxes, cornerRadius, rigidStub, rawCardBoxes);
		const route: IOrchestrationRoutedEdge = detoured.path
			? {
				...baseRoute,
				points: detoured.points,
				path: detoured.path,
				midX: detoured.midX ?? baseRoute.midX,
				midY: detoured.midY ?? baseRoute.midY,
			}
			: baseRoute;

		const edgeAccent = resolveOrchestrationEdgeAccent(fromNode, toNode, isWhiteboardLink);
		const staticAccentHex = edgeAccent.hex;

		recordPin(`${edge.from}:${route.fromAnchor.side}:${route.fromAnchor.slot}`, isWhiteboardLink, staticAccentHex);
		recordPin(`${edge.to}:${route.toAnchor.side}:${route.toAnchor.slot}`, isWhiteboardLink, staticAccentHex);

		const edgePairKey = isWhiteboardLink
			? edge.id
			: (edge.edgePairKey ?? canonicalEdgePairKey(edge.from, edge.to));
		const isSelected = !isWhiteboardLink && ctx.selectedEdgePairKey === edgePairKey;

		// Mandatory dual-arrowheads on ALL staff parent-child edges; ZERO arrowheads on whiteboard links!
		const baseMarker = isWhiteboardLink
			? undefined
			: resolveArrowMarkerUrlForColor(edgeAccent.markerToken, 'ade-mission-arrow-bidir');
		const activeMarker = isSelected ? 'url(#ade-mission-arrow-active)' : baseMarker;

		if (existing) {
			existing.route = route;
			existing.bbox = computeRouteBbox(route.points);
			if (existing.staticAccentHex !== staticAccentHex) {
				existing.staticAccentHex = staticAccentHex;
				existing.group.style.setProperty('--edge-accent', staticAccentHex);
			}
			existing.baseMarkerStart = baseMarker;
			existing.baseMarkerEnd = baseMarker;
			const wasSelected = existing.group.classList.contains('is-selected');
			if (wasSelected !== isSelected) {
				existing.group.classList.toggle('is-selected', isSelected);
				if (isSelected) {
					existing.group.setAttribute('data-edge-selected', 'true');
				} else {
					existing.group.removeAttribute('data-edge-selected');
				}
			}
			const nextFromAttr = `${route.fromAnchor.side}:${route.fromAnchor.slot}`;
			const nextToAttr = `${route.toAnchor.side}:${route.toAnchor.slot}`;
			if (existing.group.getAttribute('data-from-anchor') !== nextFromAttr) {
				existing.group.setAttribute('data-from-anchor', nextFromAttr);
			}
			if (existing.group.getAttribute('data-to-anchor') !== nextToAttr) {
				existing.group.setAttribute('data-to-anchor', nextToAttr);
			}
			if (existing.path.getAttribute('d') !== route.path) {
				existing.path.setAttribute('d', route.path);
				existing.hoverStreamPath.setAttribute('d', route.path);
				existing.hitPath.setAttribute('d', route.path);
				existing.haloPath.setAttribute('d', route.path);
				existing.cachedTotalLength = undefined;
				existing.arcLengthLut = undefined;
			}
			if (activeMarker) {
				if (existing.path.getAttribute('marker-start') !== activeMarker) {
					existing.path.setAttribute('marker-start', activeMarker);
				}
				if (existing.path.getAttribute('marker-end') !== activeMarker) {
					existing.path.setAttribute('marker-end', activeMarker);
				}
			} else {
				existing.path.removeAttribute('marker-start');
				existing.path.removeAttribute('marker-end');
			}
			if (!isWhiteboardLink) {
				ctx.edgeHandleByPairKey.set(edgePairKey, existing);
			}
			continue;
		}

		const edgeClasses = ['ade-mission-edge-group', 'is-orch-edge'];
		if (isWhiteboardLink) {
			edgeClasses.push('is-whiteboard-link', 'is-dashed');
		} else {
			edgeClasses.push('is-bidirectional');
		}
		if (isSelected) {
			edgeClasses.push('is-selected');
		}

		const group = svgEl('g', {
			class: edgeClasses.join(' '),
			'data-edge-id': edge.id,
			'data-edge-pair-key': edgePairKey,
			'data-from': edge.from,
			'data-to': edge.to,
			'data-from-anchor': `${route.fromAnchor.side}:${route.fromAnchor.slot}`,
			'data-to-anchor': `${route.toAnchor.side}:${route.toAnchor.slot}`,
			'data-bidirectional': String(!isWhiteboardLink),
			...(isSelected ? { 'data-edge-selected': 'true' } : {}),
		});
		group.style.setProperty('--edge-accent', staticAccentHex);

		const hitPath = svgEl('path', {
			class: 'ade-mission-edge-hit',
			d: route.path,
		});
		group.appendChild(hitPath);

		const haloPath = svgEl('path', {
			class: 'ade-orch-edge-halo',
			d: route.path,
		});
		group.appendChild(haloPath);

		const pathAttrs: Record<string, string> = {
			class: 'ade-mission-edge-path',
			d: route.path,
		};
		if (activeMarker) {
			pathAttrs['marker-start'] = activeMarker;
			pathAttrs['marker-end'] = activeMarker;
		}
		const path = svgEl('path', pathAttrs);
		group.appendChild(path);

		const hoverStreamPath = svgEl('path', {
			class: 'ade-mission-edge-hover-stream',
			d: route.path,
		});
		group.appendChild(hoverStreamPath);

		ctx.edgeDisposables.add(addDisposableListener(group, EventType.POINTER_DOWN, (e: PointerEvent) => {
			if (e.button === 0) {
				e.stopPropagation();
			}
		}));

		if (isWhiteboardLink) {
			const wbId = toNode.kind === 'whiteboard' ? toNode.id : fromNode.id;
			ctx.edgeDisposables.add(addDisposableListener(group, EventType.CLICK, (e: MouseEvent) => {
				e.stopPropagation();
				ctx.onClickWhiteboardLink?.(wbId, group);
			}));
		} else {
			ctx.edgeDisposables.add(addDisposableListener(group, 'pointerenter', (e: PointerEvent) => {
				ctx.onHoverStaffEdge?.(edgePairKey, e.clientX, e.clientY);
			}));
			ctx.edgeDisposables.add(addDisposableListener(group, EventType.POINTER_MOVE, (e: PointerEvent) => {
				ctx.onMoveStaffEdge?.(edgePairKey, e.clientX, e.clientY);
			}));
			ctx.edgeDisposables.add(addDisposableListener(group, 'pointerleave', () => {
				ctx.onLeaveStaffEdge?.(edgePairKey);
			}));
			ctx.edgeDisposables.add(addDisposableListener(group, EventType.CLICK, (e: MouseEvent) => {
				e.stopPropagation();
				ctx.onClickStaffEdge?.(edgePairKey, e.clientX, e.clientY);
			}));
		}

		ctx.edgesLayerEl.appendChild(group);
		const handle: IRenderedEdgeHandle = {
			group,
			path,
			hoverStreamPath,
			hitPath,
			haloPath,
			edgeId: edge.id,
			edgePairKey,
			fromId: edge.from,
			toId: edge.to,
			isWhiteboardLink,
			isBidirectional: !isWhiteboardLink,
			baseMarkerStart: baseMarker,
			baseMarkerEnd: baseMarker,
			staticAccentHex,
			route,
			bbox: computeRouteBbox(route.points),
		};
		ctx.edgeHandles.set(edge.id, handle);
		if (!isWhiteboardLink) {
			ctx.edgeHandleByPairKey.set(edgePairKey, handle);
		}
	}

	// Diff occupied anchor pins in O(occupied) instead of clearing all 20*N pins every frame
	if (ctx.occupiedAnchorPins) {
		for (const [pin, prevSig] of [...ctx.occupiedAnchorPins.entries()]) {
			const next = nextOccupiedPins.get(pin);
			if (!next) {
				pin.classList.remove('is-occupied', 'is-bidir-anchor', 'is-wb-anchor');
				pin.style.removeProperty('--pin-accent');
				ctx.occupiedAnchorPins.delete(pin);
			} else if (next.sig !== prevSig) {
				pin.classList.remove('is-bidir-anchor', 'is-wb-anchor');
				pin.classList.add('is-occupied', next.kindCls);
				pin.style.setProperty('--pin-accent', next.accent);
				ctx.occupiedAnchorPins.set(pin, next.sig);
			}
		}
		for (const [pin, next] of nextOccupiedPins) {
			if (!ctx.occupiedAnchorPins.has(pin)) {
				pin.classList.add('is-occupied', next.kindCls);
				pin.style.setProperty('--pin-accent', next.accent);
				ctx.occupiedAnchorPins.set(pin, next.sig);
			}
		}
	} else {
		for (const [pin, next] of nextOccupiedPins) {
			pin.classList.add('is-occupied', next.kindCls);
			pin.style.setProperty('--pin-accent', next.accent);
		}
	}

	if (ctx.occupiedAnchorKeys && nextOccupiedKeys) {
		ctx.occupiedAnchorKeys.clear();
		for (const [k, v] of nextOccupiedKeys) {
			ctx.occupiedAnchorKeys.set(k, v);
		}
	}

	return { rebuilt: !canPatchInPlace };
}
