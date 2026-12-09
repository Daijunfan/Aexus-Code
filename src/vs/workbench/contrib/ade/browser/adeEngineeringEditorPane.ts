/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { $, addDisposableListener, append, Dimension, EventType, getWindow, isHTMLElement } from '../../../../base/browser/dom.js';
import { CancellationToken } from '../../../../base/common/cancellation.js';
import { Codicon } from '../../../../base/common/codicons.js';
import { DisposableStore } from '../../../../base/common/lifecycle.js';
import { ThemeIcon } from '../../../../base/common/themables.js';
import { URI } from '../../../../base/common/uri.js';
import { localize } from '../../../../nls.js';
import { IAdeCloudHostBackendService } from '../../../../platform/ade/common/adeCloudHosts.js';
import { IAdeControlCenterService } from '../../../../platform/ade/common/adeControlCenterIpc.js';
import {
	AdeLayoutDirection,
	canonicalEdgePairKey,
	IAdeAgentNode,
	IAdeProjectSnapshot,
	IAdeWhiteboard,
} from '../../../../platform/ade/common/adeModels.js';
import {
	buildProjectOrchestrationGraph,
	computeOrchestrationLayoutPositions,
	IMissionNodePosition,
	IOrchestrationGraphEdge,
	IOrchestrationGraphNode,
	OrchestrationDirection,
	OrchestrationLayoutMode,
} from '../../../../platform/ade/common/adeOrchestrationLayout.js';
import { ICommandService } from '../../../../platform/commands/common/commands.js';
import { IContextKey, IContextKeyService, RawContextKey } from '../../../../platform/contextkey/common/contextkey.js';
import { IDialogService, IFileDialogService } from '../../../../platform/dialogs/common/dialogs.js';
import { IEditorOptions } from '../../../../platform/editor/common/editor.js';
import { IEnvironmentService } from '../../../../platform/environment/common/environment.js';
import { IInstantiationService, ServiceIdentifier } from '../../../../platform/instantiation/common/instantiation.js';
import { IMarkdownRendererService } from '../../../../platform/markdown/browser/markdownRenderer.js';
import { IStorageService } from '../../../../platform/storage/common/storage.js';
import { ITelemetryService } from '../../../../platform/telemetry/common/telemetry.js';
import { IThemeService } from '../../../../platform/theme/common/themeService.js';
import { EditorPane } from '../../../browser/parts/editor/editorPane.js';
import { EditorInputCapabilities, IEditorOpenContext, IEditorSerializer, IUntypedEditorInput } from '../../../common/editor.js';
import { EditorInput } from '../../../common/editor/editorInput.js';
import { IEditorGroup } from '../../../services/editor/common/editorGroupsService.js';
import { IEditorService } from '../../../services/editor/common/editorService.js';
import { IChatService } from '../../chat/common/chatService/chatService.js';
import {
	ADE_CLOUD_HOSTS_MANAGE_COMMAND_ID,
	buildAdeProjectEditorUri,
	IAdeAgent,
	IAdeEditorService,
	IAdeProjectsService,
	parseAdeProjectEditorUri,
} from '../common/ade.js';
import { adeBi, onDidChangeAdeLocale } from '../common/adeLocalization.js';
import {
	AdeProjectContextUsageTracker,
	IAdeAgentContextUsage,
} from './adeContextUsageTracker.js';
import { AdeEdgeTicketHistoryPopover } from './adeEdgeTicketHistoryPopover.js';
import { AdeEngineeringGraphActions } from './adeEngineeringGraphActions.js';
import {
	AdePageVisibilityAnimationGuard,
	buildBlankCanvasContextMenuItems,
	buildDepartmentContextMenuItems,
	buildMinimapSyncPayload,
	buildStaffNodeContextMenuItems,
	buildWhiteboardNodeContextMenuItems,
	computeGraphWorldBounds,
	EngineeringHistoryStore,
	EngineeringViewportMemory,
	findCanvasSearchMatches,
	IAdePendingMissionNodeFocus,
	IInstalledCanvasInteractions,
	installEngineeringCanvasInteractions,
	onDidRestoreAdePageVisibility,
} from './adeEngineeringViewLinkage.js';
import {
	ADE_CARD_INTERACTIVE_SELECTOR,
	AdeMissionCanvasRenderer,
	getMissionNodeSize,
	getRenderedOrchestrationNodeSize,
} from './adeMissionCanvasRenderer.js';
import {
	AdeMissionHostCatalog,
	MISSION_ENGINE_DEFAULT_MODELS,
	toPrefixedAdeEngineId,
} from './adeMissionHostCatalog.js';
import { AdeMissionMinimap } from './adeMissionMinimap.js';
import { AdeMissionPopovers } from './adeMissionPopovers.js';
import { IAdeMissionService } from './adeMissionStore.js';
import { IAdeSessionsService } from './adeSessionsService.js';
import { AdeWhiteboardPopover } from './adeWhiteboardPopover.js';
import {
	AdeEngineeringBoardSubView,
	AdeEngineeringSecretarySubView,
	AdeEngineeringSubViewId,
	IAdeEngineeringSubViewRenderState,
} from './adeEngineeringSubViews.js';
import './media/adeMissionCanvas.css';
import './media/adeMissionEdges.css';
import './media/adeMissionCards.css';
import './media/adeMissionOverlays.css';
import './media/adeEngineeringSubViews.css';

export { AdePageVisibilityAnimationGuard, getMissionNodeSize, getRenderedOrchestrationNodeSize };
export type { IAdePendingMissionNodeFocus };

const MIN_ZOOM = 0.25;
const MAX_ZOOM = 2.5;
const CAMERA_SPRING_OMEGA = 26;
const INTERACTING_IDLE_MS = 140;

const sharedViewportMemory = new EngineeringViewportMemory();
const sharedHistoryStore = new EngineeringHistoryStore();
const sharedSubViewMemory = new Map<string, AdeEngineeringSubViewId>();
const ENG_SUBVIEW_HEADER_HEIGHT = 40;

/**
 * Analytical critically-damped spring integration ($\zeta = 1.0$, $\omega = 26$).
 * Unconditionally stable at any display refresh rate (60Hz/120Hz/144Hz) with zero overshoot.
 */
export function stepCriticallyDampedSpring(
	current: number,
	velocity: number,
	target: number,
	omega: number,
	dtSec: number,
): { readonly value: number; readonly velocity: number } {
	const safeDt = Math.max(0, Math.min(0.05, dtSec));
	const exp = Math.exp(-omega * safeDt);
	const x0 = current - target;
	const c2 = velocity + omega * x0;
	return {
		value: target + (x0 + c2 * safeDt) * exp,
		velocity: (velocity - c2 * omega * safeDt) * exp,
	};
}

export type AdeCanvasAlignMode = 'left' | 'center-h' | 'top' | 'center-v' | 'dist-h' | 'dist-v';

export function computeAlignedNodePositions(
	selectedIds: ReadonlySet<string>,
	positions: ReadonlyMap<string, IMissionNodePosition>,
	mode: AdeCanvasAlignMode,
): Record<string, IMissionNodePosition> {
	const items: Array<{ readonly id: string; readonly x: number; readonly y: number }> = [];
	for (const id of selectedIds) {
		const p = positions.get(id);
		if (p) {
			items.push({ id, x: p.x, y: p.y });
		}
	}
	const out: Record<string, IMissionNodePosition> = {};
	for (const [id, p] of positions.entries()) {
		out[id] = { x: p.x, y: p.y };
	}
	if (items.length < 2) {
		return out;
	}
	if (mode === 'left') {
		const minX = Math.min(...items.map(i => i.x));
		for (const item of items) {
			out[item.id] = { x: Math.round(minX), y: item.y };
		}
	} else if (mode === 'center-h') {
		const avgX = items.reduce((acc, i) => acc + i.x, 0) / items.length;
		for (const item of items) {
			out[item.id] = { x: Math.round(avgX), y: item.y };
		}
	} else if (mode === 'top') {
		const minY = Math.min(...items.map(i => i.y));
		for (const item of items) {
			out[item.id] = { x: item.x, y: Math.round(minY) };
		}
	} else if (mode === 'center-v') {
		const avgY = items.reduce((acc, i) => acc + i.y, 0) / items.length;
		for (const item of items) {
			out[item.id] = { x: item.x, y: Math.round(avgY) };
		}
	} else if (mode === 'dist-h' && items.length >= 3) {
		const sorted = [...items].sort((a, b) => a.x - b.x);
		const firstX = sorted[0].x;
		const lastX = sorted[sorted.length - 1].x;
		const step = (lastX - firstX) / (sorted.length - 1);
		for (let i = 1; i < sorted.length - 1; i++) {
			out[sorted[i].id] = { x: Math.round(firstX + step * i), y: sorted[i].y };
		}
	} else if (mode === 'dist-v' && items.length >= 3) {
		const sorted = [...items].sort((a, b) => a.y - b.y);
		const firstY = sorted[0].y;
		const lastY = sorted[sorted.length - 1].y;
		const step = (lastY - firstY) / (sorted.length - 1);
		for (let i = 1; i < sorted.length - 1; i++) {
			out[sorted[i].id] = { x: sorted[i].x, y: Math.round(firstY + step * i) };
		}
	}
	return out;
}

function escapeXmlAttr(raw: string): string {
	return String(raw || '')
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;');
}

export function buildCanvasExportSvgString(
	nodes: readonly IOrchestrationGraphNode[],
	edges: readonly IOrchestrationGraphEdge[],
	positions: ReadonlyMap<string, IMissionNodePosition>,
	title = 'Aexus Orchestration Canvas',
): string {
	const bounds = computeGraphWorldBounds(nodes, positions) ?? { minX: 0, maxX: 960, minY: 0, maxY: 600 };
	const pad = 64;
	const vx = Math.floor(bounds.minX - pad);
	const vy = Math.floor(bounds.minY - pad);
	const vw = Math.max(400, Math.ceil(bounds.maxX - bounds.minX + pad * 2));
	const vh = Math.max(260, Math.ceil(bounds.maxY - bounds.minY + pad * 2));

	const parts: string[] = [
		`<svg xmlns="http://www.w3.org/2000/svg" width="${vw}" height="${vh}" viewBox="${vx} ${vy} ${vw} ${vh}">`,
		`<title>${escapeXmlAttr(title)}</title>`,
		`<rect x="${vx}" y="${vy}" width="${vw}" height="${vh}" fill="#0f1420"/>`,
	];

	for (const e of edges) {
		const fp = positions.get(e.from);
		const tp = positions.get(e.to);
		if (!fp || !tp) {
			continue;
		}
		const stroke = e.isWhiteboardLink ? '#a78bfa' : '#38bdf8';
		const dash = e.isWhiteboardLink ? ' stroke-dasharray="6 4"' : '';
		parts.push(`<line x1="${Math.round(fp.x)}" y1="${Math.round(fp.y)}" x2="${Math.round(tp.x)}" y2="${Math.round(tp.y)}" stroke="${stroke}" stroke-width="2"${dash} opacity="0.75"/>`);
	}

	for (const n of nodes) {
		const pos = positions.get(n.id);
		if (!pos) {
			continue;
		}
		const sz = getMissionNodeSize(n);
		const x = Math.round(pos.x - sz.width / 2);
		const y = Math.round(pos.y - sz.height / 2);
		const stroke = n.kind === 'whiteboard' ? '#a78bfa' : '#34d399';
		parts.push(`<g transform="translate(${x}, ${y})">`);
		parts.push(`<rect width="${sz.width}" height="${sz.height}" rx="12" fill="#161d2d" stroke="${stroke}" stroke-width="1.5"/>`);
		parts.push(`<text x="16" y="32" fill="#f1f5f9" font-family="system-ui, -apple-system, sans-serif" font-size="14" font-weight="600">${escapeXmlAttr(n.label)}</text>`);
		if (n.model || n.department) {
			const sub = [n.department, n.model].filter(Boolean).join(' · ');
			parts.push(`<text x="16" y="56" fill="#94a3b8" font-family="ui-monospace, monospace" font-size="11">${escapeXmlAttr(sub)}</text>`);
		}
		parts.push('</g>');
	}

	parts.push('</svg>');
	return parts.join('\n');
}

function normalizeProjectIdInput(raw: string): string {
	const trimmed = String(raw || '').trim();
	if (trimmed.startsWith('ade-project://')) {
		try {
			return parseAdeProjectEditorUri(URI.parse(trimmed)) ?? trimmed;
		} catch {
			return trimmed;
		}
	}
	return trimmed;
}

/**
 * Project Orchestration Canvas EditorInput (`plan.md` §8.1.3):
 * - Keyed uniquely by `ade-project://${projectId}`.
 * - Enables `EditorInputCapabilities.CanSplitInGroup` (without `Singleton`) so two Project canvases
 *   or split views of the same Project canvas can be compared side-by-side.
 */
export class AdeEngineeringEditorInput extends EditorInput {
	static readonly ID = 'workbench.input.adeEngineering';

	readonly projectId: string;
	override readonly resource: URI;
	private pendingFocus: IAdePendingMissionNodeFocus | undefined;

	constructor(
		rawProjectId: string,
		@IAdeProjectsService private readonly projects?: IAdeProjectsService,
		@IInstantiationService instantiationService?: IInstantiationService,
	) {
		super();
		this.projectId = normalizeProjectIdInput(rawProjectId);
		this.resource = buildAdeProjectEditorUri(this.projectId);

		const missionService = instantiationService?.invokeFunction(accessor => {
			try {
				return accessor.get(IAdeMissionService);
			} catch {
				return undefined;
			}
		});

		if (this.projects?.onDidChange) {
			this._register(this.projects.onDidChange(() => this._onDidChangeLabel.fire()));
		}
		if (missionService?.onDidChange) {
			this._register(missionService.onDidChange(ev => {
				if (!ev.projectId || ev.projectId === this.projectId) {
					this._onDidChangeLabel.fire();
				}
			}));
		}
		this._register(onDidChangeAdeLocale(() => this._onDidChangeLabel.fire()));
	}

	override get typeId(): string {
		return AdeEngineeringEditorInput.ID;
	}

	override get capabilities(): EditorInputCapabilities {
		return EditorInputCapabilities.CanSplitInGroup;
	}

	override getName(): string {
		const page = this.projects?.getProjectPage?.(this.projectId);
		if (page?.name) {
			return page.name;
		}
		return this.projectId || localize('adeProjectCanvasFallbackTitle', "ADE Project");
	}

	override getDescription(): string | undefined {
		const folder = this.projects?.getFolderForProjectPage?.(this.projectId);
		return folder?.name;
	}

	override getIcon(): ThemeIcon {
		return Codicon.organization;
	}

	setPendingFocus(focus: IAdePendingMissionNodeFocus | undefined): void {
		this.pendingFocus = focus;
	}

	consumePendingFocus(): IAdePendingMissionNodeFocus | undefined {
		const next = this.pendingFocus;
		this.pendingFocus = undefined;
		return next;
	}

	override matches(other: EditorInput | IUntypedEditorInput): boolean {
		if (other instanceof AdeEngineeringEditorInput) {
			return other.projectId === this.projectId;
		}
		return false;
	}
}

/**
 * `{ v: 2, projectId }` Safe Serializer (`plan.md` §8.1.3):
 * - Synchronously discards any legacy `v !== 2` cache to prevent crashes.
 * - Synchronously returns `AdeEngineeringEditorInput(projectId)` for valid `v === 2` payloads
 *   without checking unhydrated catalog state synchronously (preventing `Cmd+R` tab loss).
 * - Deferred existence check runs in `AdeEngineeringEditorPane.setInput()` after `await projectsService.whenReady()`.
 */
export class AdeEngineeringEditorSerializer implements IEditorSerializer {
	canSerialize(input: EditorInput): boolean {
		return input instanceof AdeEngineeringEditorInput && Boolean(input.projectId);
	}

	serialize(input: EditorInput): string | undefined {
		if (!(input instanceof AdeEngineeringEditorInput) || !input.projectId) {
			return undefined;
		}
		return JSON.stringify({ v: 2, projectId: input.projectId });
	}

	deserialize(instantiationService: IInstantiationService, serialized: string): EditorInput | undefined {
		if (!serialized || typeof serialized !== 'string') {
			return undefined;
		}
		let parsed: unknown;
		try {
			parsed = JSON.parse(serialized);
		} catch {
			return undefined;
		}
		if (!parsed || typeof parsed !== 'object') {
			return undefined;
		}
		const rec = parsed as { readonly v?: unknown; readonly projectId?: unknown };
		if (rec.v !== 2 || typeof rec.projectId !== 'string' || !rec.projectId.trim()) {
			return undefined;
		}
		return instantiationService.createInstance(AdeEngineeringEditorInput, rec.projectId.trim());
	}
}

/**
 * Refactored ADE Project Single-Parent Tree Orchestration Canvas EditorPane (`plan.md` §8):
 * - Renders `344×188` staff cards, `276×164` whiteboard cards, nested department regions, and minimap.
 * - Enforces mandatory bidirectional edges (`markerUnits="userSpaceOnUse"`, `outset = 6`, `22px` rigid normal stubs).
 * - Drives strict `3000ms` arc-length proportional Ticket flow animations (`AdeTicketFlowController`).
 * - Mounts physically isolated `AdeEdgeTicketHistoryPopover` & `AdeWhiteboardPopover` on `bodyEl`
 *   so canvas wheel zoom and topology refreshes never close open inspection panels.
 */
export class AdeEngineeringEditorPane extends EditorPane {
	static readonly ID = 'workbench.editor.adeEngineering';

	private readonly controlCenterService: IAdeControlCenterService | undefined;
	private readonly missionService: IAdeMissionService | undefined;
	private readonly projectsService: IAdeProjectsService | undefined;
	private readonly adeEditorService: IAdeEditorService | undefined;
	private readonly sessionsService: IAdeSessionsService | undefined;
	private readonly cloudHostService: IAdeCloudHostBackendService | undefined;
	private readonly commandService: ICommandService | undefined;
	private readonly dialogService: IDialogService | undefined;
	private readonly fileDialogService: IFileDialogService | undefined;
	private readonly markdownRendererService: IMarkdownRendererService | undefined;
	private readonly editorService: IEditorService | undefined;
	private readonly environmentService: IEnvironmentService | undefined;
	private readonly hostCatalog: AdeMissionHostCatalog;
	private readonly contextUsageTracker: AdeProjectContextUsageTracker;
	private readonly graphActions: AdeEngineeringGraphActions;
	private readonly canvasInputFocusKey: IContextKey<boolean> | undefined;
	private readonly inlineOptimisticWorkingUntil = new Map<string, number>();
	private lastWorkingAgentsSig = '';

	private readonly domDisposables = this._register(new DisposableStore());
	private rootEl!: HTMLElement;
	private subViewHeaderEl!: HTMLElement;
	private headerMetaEl!: HTMLElement;
	private subViewBtns = new Map<AdeEngineeringSubViewId, HTMLButtonElement>();
	private subViewStackEl!: HTMLElement;
	private bodyEl!: HTMLElement;
	private secretaryPaneEl!: HTMLElement;
	private boardPaneEl!: HTMLElement;
	private secretarySubView: AdeEngineeringSecretarySubView | undefined;
	private boardSubView: AdeEngineeringBoardSubView | undefined;
	private activeSubView: AdeEngineeringSubViewId = 'map';
	private lastContextUsageByAgentId = new Map<string, IAdeAgentContextUsage>();
	private viewportEl!: HTMLElement;
	private worldEl!: HTMLElement;
	private emptyHintEl!: HTMLElement;
	private marqueeBoxEl!: HTMLElement;

	private projectTitleBadgeEl!: HTMLElement;
	private layoutBtns = new Map<AdeLayoutDirection, HTMLButtonElement>();
	private addAgentBtnEl!: HTMLButtonElement;
	private addDeptBtnEl!: HTMLButtonElement;
	private addWbBtnEl!: HTMLButtonElement;
	private searchToggleBtnEl!: HTMLButtonElement;
	private fitViewBtnEl!: HTMLButtonElement;
	private zoomReadoutBtnEl!: HTMLButtonElement;
	private minimapToggleBtnEl!: HTMLButtonElement;
	private exportBtnEl!: HTMLButtonElement;

	private searchBarEl!: HTMLElement;
	private searchInputEl!: HTMLInputElement;
	private searchCountEl!: HTMLElement;
	private alignBarEl!: HTMLElement;
	private alignDistHBtnEl!: HTMLButtonElement;
	private alignDistVBtnEl!: HTMLButtonElement;
	private xrayHudEl!: HTMLElement;
	private toastEl!: HTMLElement;
	private toastTimer: ReturnType<typeof setTimeout> | undefined;

	private renderer!: AdeMissionCanvasRenderer;
	private minimap!: AdeMissionMinimap;
	private popovers!: AdeMissionPopovers;
	private edgeHistoryPopover!: AdeEdgeTicketHistoryPopover;
	private whiteboardPopover!: AdeWhiteboardPopover;
	private interactions!: IInstalledCanvasInteractions;

	private activeProjectId: string | undefined;
	private currentSnapshot: IAdeProjectSnapshot | undefined;
	private currentNodes: readonly IOrchestrationGraphNode[] = [];
	private currentEdges: readonly IOrchestrationGraphEdge[] = [];
	private readonly livePositions = new Map<string, IMissionNodePosition>();
	private readonly liveChatStateByAgentId = new Map<string, 'idle' | 'working' | 'pending'>();
	private selectedNodeIds = new Set<string>();
	private selectedEdgePairKey: string | undefined;
	private setInputSeq = 0;
	private isSettingInput = false;

	private gridTileEl: HTMLElement | undefined;
	private lastGridZoom = -1;
	private lastZoomPct = -1;
	private lastZoomMacro = false;

	private interactingTimer: ReturnType<typeof setTimeout> | undefined;
	private layoutTransitionTimer: ReturnType<typeof setTimeout> | undefined;
	private cameraSpringState: {
		rafHandle: number;
		lastFrameMs: number;
		anchorX: number;
		anchorY: number;
		worldX: number;
		worldY: number;
		velWorldX: number;
		velWorldY: number;
		logZoom: number;
		velLogZoom: number;
		targetWorldX: number;
		targetWorldY: number;
		targetLogZoom: number;
		targetPanX: number;
		targetPanY: number;
		targetZoom: number;
		persist: boolean;
		onSettled?: () => void;
	} | undefined;

	private xrayActive = false;
	private xraySlotToAgentId = new Map<number, string>();

	private panX = 80;
	private panY = 72;
	private zoom = 1;
	private viewportWidth = 1280;
	private viewportHeight = 800;
	private searchMatches: readonly string[] = [];
	private searchMatchIndex = 0;

	constructor(
		group: IEditorGroup,
		@ITelemetryService telemetryService: ITelemetryService,
		@IThemeService themeService: IThemeService,
		@IStorageService storageService: IStorageService,
		@IInstantiationService instantiationService: IInstantiationService,
	) {
		super(AdeEngineeringEditorPane.ID, group, telemetryService, themeService, storageService);

		const tryGet = <T>(id: ServiceIdentifier<T>): T | undefined => instantiationService.invokeFunction(accessor => {
			try {
				return accessor.get(id);
			} catch {
				return undefined;
			}
		});

		this.controlCenterService = tryGet(IAdeControlCenterService);
		this.missionService = tryGet(IAdeMissionService);
		this.projectsService = tryGet(IAdeProjectsService);
		this.adeEditorService = tryGet(IAdeEditorService);
		this.sessionsService = tryGet(IAdeSessionsService);
		this.cloudHostService = tryGet(IAdeCloudHostBackendService);
		this.commandService = tryGet(ICommandService);
		this.dialogService = tryGet(IDialogService);
		this.fileDialogService = tryGet(IFileDialogService);
		this.markdownRendererService = tryGet(IMarkdownRendererService);
		this.editorService = tryGet(IEditorService);
		this.environmentService = tryGet(IEnvironmentService);
		const contextKeyService = tryGet(IContextKeyService);
		this.canvasInputFocusKey = contextKeyService
			? new RawContextKey<boolean>('adeCanvasInputFocus', false).bindTo(contextKeyService)
			: undefined;

		this.hostCatalog = this._register(new AdeMissionHostCatalog(
			storageService,
			this.sessionsService,
			this.cloudHostService,
			this.commandService,
			this.controlCenterService,
		));

		const chatService = tryGet(IChatService);
		this.contextUsageTracker = this._register(new AdeProjectContextUsageTracker(
			storageService,
			chatService,
			this.commandService,
		));
		this._register(this.contextUsageTracker.onDidChange(() => {
			if (
				!this.isSettingInput
				&& this.currentSnapshot
				&& this.activeProjectId
				&& this.currentSnapshot.meta.project_id === this.activeProjectId
				&& this.renderer
			) {
				this.refreshLiveContextUsageMeters(this.currentSnapshot);
			}
		}));

		this.graphActions = new AdeEngineeringGraphActions(
			this.controlCenterService,
			this.missionService,
			this.dialogService,
			sharedHistoryStore,
			{
				getProjectId: () => this.activeProjectId,
				getProjectSnapshot: () => this.currentSnapshot,
				getCurrentPositionsObject: () => {
					const obj: Record<string, IMissionNodePosition> = {};
					for (const [id, p] of this.livePositions.entries()) {
						obj[id] = { x: p.x, y: p.y };
					}
					return obj;
				},
				clearLocalPositionCache: () => {
					this.livePositions.clear();
				},
				applyOptimisticPositions: positions => {
					const map = new Map<string, IMissionNodePosition>();
					for (const [id, p] of Object.entries(positions)) {
						map.set(id, p);
					}
					this.renderer?.updateDraggedNodesPositions(map);
					this.syncMinimap();
				},
				onFeedback: (msg, kind) => this.showFeedbackToast(msg, kind),
				onRefreshSnapshot: async (force = true) => {
					if (this.activeProjectId) {
						await this.reloadAndRenderProject(this.activeProjectId, force, false);
					}
				},
			},
		);

		this._register({
			dispose: () => {
				this.canvasInputFocusKey?.set(false);
				this.inlineOptimisticWorkingUntil.clear();
				this.flushCameraSpringToMemory(this.activeProjectId);
				this.activeProjectId = undefined;
				this.releaseXRayOverlay();
				if (this.toastTimer !== undefined) {
					clearTimeout(this.toastTimer);
					this.toastTimer = undefined;
				}
				if (this.interactingTimer !== undefined) {
					clearTimeout(this.interactingTimer);
					this.interactingTimer = undefined;
				}
				if (this.layoutTransitionTimer !== undefined) {
					clearTimeout(this.layoutTransitionTimer);
					this.layoutTransitionTimer = undefined;
				}
			},
		});

		if (this.controlCenterService) {
			this._register(this.controlCenterService.onDidTransferTicket(ev => {
				if (
					this.isSettingInput
					|| !this.activeProjectId
					|| ev.project_id !== this.activeProjectId
					|| !this.renderer
					|| (this.currentSnapshot && this.currentSnapshot.meta.project_id !== this.activeProjectId)
				) {
					return;
				}
				this.renderer.triggerTicketTransferAnimation(ev);
				if (this.currentSnapshot && this.currentSnapshot.meta.project_id === this.activeProjectId) {
					const nextTimes: Record<string, number> = { ...this.currentSnapshot.edge_latest_transfer_at };
					for (const hop of ev.hops) {
						const prev = nextTimes[hop.edge_pair_key] ?? 0;
						if (ev.transferred_at > prev) {
							nextTimes[hop.edge_pair_key] = ev.transferred_at;
						}
					}
					this.currentSnapshot = {
						...this.currentSnapshot,
						edge_latest_transfer_at: nextTimes,
					};
				}
				const activeEdgeKeys = new Set(
					this.currentEdges
						.filter(e => !e.isWhiteboardLink)
						.map(e => e.edgePairKey ?? canonicalEdgePairKey(e.from, e.to)),
				);
				this.edgeHistoryPopover?.notifyTopologyOrTransferUpdated(activeEdgeKeys);
			}));

			if (!this.missionService) {
				this._register(this.controlCenterService.onDidChangeProject(({ projectId }) => {
					if (!this.isSettingInput && this.activeProjectId && projectId === this.activeProjectId) {
						if (this.graphActions.shouldSuppressPositionEcho()) {
							return;
						}
						void this.reloadAndRenderProject(projectId, true, false);
					}
				}));
			}
		}

		if (this.missionService) {
			this._register(this.missionService.onDidChange(ev => {
				if (this.isSettingInput) {
					return;
				}
				if (this.activeProjectId && (!ev.projectId || ev.projectId === this.activeProjectId)) {
					const cached = this.missionService?.getProjectSnapshotCached(this.activeProjectId);
					if (cached && cached.meta.project_id === this.activeProjectId) {
						if (this.isRedundantPositionEcho(cached)) {
							this.currentSnapshot = cached;
							return;
						}
						this.applySnapshotToCanvas(cached, false);
					}
				}
			}));
		}

		if (this.projectsService) {
			this._register(this.projectsService.onDidChange(changeKind => {
				if (this.isSettingInput || changeKind === 'selection' || changeKind === 'order') {
					return;
				}
				if (
					this.currentSnapshot
					&& this.activeProjectId
					&& this.currentSnapshot.meta.project_id === this.activeProjectId
				) {
					if (this.missionService?.isSyncingProjectSnapshot?.(this.activeProjectId)) {
						return;
					}
					const cached = this.missionService?.getProjectSnapshotCached(this.activeProjectId);
					if (cached && cached !== this.currentSnapshot) {
						return;
					}
					this.applySnapshotToCanvas(this.currentSnapshot, false);
				}
			}));
		}

		this._register(this.hostCatalog.onDidChangeHosts(() => {
			if (
				!this.isSettingInput
				&& this.currentSnapshot
				&& this.activeProjectId
				&& this.currentSnapshot.meta.project_id === this.activeProjectId
			) {
				this.applySnapshotToCanvas(this.currentSnapshot, false);
			}
		}));

		this._register(onDidRestoreAdePageVisibility(() => {
			this.renderer?.ticketFlow.reconcileNow();
		}));

		this._register(onDidChangeAdeLocale(() => {
			this.syncTopToolbarLabels();
			if (
				!this.isSettingInput
				&& this.currentSnapshot
				&& (!this.activeProjectId || this.currentSnapshot.meta.project_id === this.activeProjectId)
			) {
				this.applySnapshotToCanvas(this.currentSnapshot, true);
			}
		}));

		this._register(this.themeService.onDidColorThemeChange(() => {
			if (
				!this.isSettingInput
				&& this.currentSnapshot
				&& (!this.activeProjectId || this.currentSnapshot.meta.project_id === this.activeProjectId)
			) {
				this.applySnapshotToCanvas(this.currentSnapshot, false);
			}
		}));
	}

	protected createEditor(parent: HTMLElement): void {
		this.domDisposables.clear();

		this.rootEl = append(parent, $('.ade-mission-editor.ade-eng-editor', {
			tabIndex: 0,
			'data-ade-project-canvas': 'true',
		}));

		// Engineering Top Sub-View Bar (`Secretary` | `Board` | `Map`)
		this.buildSubViewHeaderDom();

		this.subViewStackEl = append(this.rootEl, $('.ade-eng-subview-stack'));
		this.bodyEl = append(this.subViewStackEl, $('.ade-mission-body.ade-eng-body'));
		this.viewportEl = append(this.bodyEl, $('.ade-mission-viewport'));
		this.mountViewportGridTile();
		this.worldEl = append(this.viewportEl, $('.ade-mission-world.ade-eng-world'));
		this.emptyHintEl = append(this.viewportEl, $('.ade-mission-empty-hint'));
		this.emptyHintEl.hidden = true;

		this.marqueeBoxEl = append(this.viewportEl, $('.ade-mission-marquee'));
		this.marqueeBoxEl.hidden = true;

		this.secretaryPaneEl = append(this.subViewStackEl, $('.ade-eng-subview-pane', {
			'data-ade-eng-pane': 'secretary',
		}));
		this.secretaryPaneEl.hidden = true;
		this.boardPaneEl = append(this.subViewStackEl, $('.ade-eng-subview-pane', {
			'data-ade-eng-pane': 'board',
		}));
		this.boardPaneEl.hidden = true;

		this.buildTopToolbarDom();
		this.buildSearchAndToastDom();

		this.renderer = this._register(new AdeMissionCanvasRenderer(
			this.worldEl,
			this.emptyHintEl,
			this.hostCatalog,
			{
				onHoverNode: nodeId => this.renderer.setHoveredNode(nodeId),
				onOpenModelPopover: (nodeId, agent, eng, anchorEl, opts) => {
					this.edgeHistoryPopover?.closeClickPopover();
					this.whiteboardPopover?.close();
					this.popovers.openModelPopover(nodeId, agent, eng, anchorEl, opts);
				},
				onOpenEffortPopover: (nodeId, agent, eng, anchorEl, opts) => {
					this.edgeHistoryPopover?.closeClickPopover();
					this.whiteboardPopover?.close();
					this.popovers.openEffortPopover(nodeId, agent, eng, anchorEl, opts);
				},
				onOpenEnginePopover: (nodeId, agent, eng, anchorEl, opts) => {
					this.edgeHistoryPopover?.closeClickPopover();
					this.whiteboardPopover?.close();
					this.popovers.openEnginePopover(nodeId, agent, eng, anchorEl, opts);
				},
				onOpenHostPopover: (nodeId, agent, rawHost, anchorEl, opts) => {
					this.edgeHistoryPopover?.closeClickPopover();
					this.whiteboardPopover?.close();
					this.popovers.openHostPopover(nodeId, agent, rawHost, anchorEl, opts);
				},
				onOpenStaffEditPopover: (node, anchorEl) => {
					if (!this.currentSnapshot) {
						return;
					}
					const ag = this.currentSnapshot.agents.find(a => a.agent_id === node.id);
					if (ag) {
						this.edgeHistoryPopover?.closeClickPopover();
						this.whiteboardPopover?.close();
						this.popovers.openEditAgentPopover(this.currentSnapshot, ag, anchorEl);
					}
				},
				onOpenAgentSession: (agentId, side) => {
					if (!this.activeProjectId) {
						return;
					}
					void this.adeEditorService?.openAgent(agentId, { projectId: this.activeProjectId, side });
				},
				onSendInlinePrompt: (agentId, prompt) => {
					void this.handleSendInlinePrompt(agentId, prompt);
				},
				onCancelInlinePrompt: agentId => {
					void this.handleCancelInlinePrompt(agentId);
				},
				onInlineInputFocusChange: focused => {
					this.canvasInputFocusKey?.set(focused);
				},
				onStartNodeDrag: (nodeId, e) => {
					this.setViewportInteracting(true, false);
					this.interactions.startNodeDrag(nodeId, e);
				},
				onDragNodeMove: (nodeId, e) => this.interactions.moveNodeDrag(nodeId, e),
				onEndNodeDrag: (nodeId, e) => {
					this.interactions.endNodeDrag(nodeId, e);
					this.setViewportInteracting(false);
				},
				getNodePosition: nodeId => this.livePositions.get(nodeId),
				getZoom: () => this.zoom,
				onSelectNode: (nodeId, additive) => {
					if (!nodeId) {
						this.setSelectedNodesAndEdge(new Set(), undefined);
						return;
					}
					const next = additive ? new Set(this.selectedNodeIds) : new Set<string>();
					if (additive && next.has(nodeId)) {
						next.delete(nodeId);
					} else {
						next.add(nodeId);
					}
					this.setSelectedNodesAndEdge(next, undefined);
				},
				onHoverStaffEdge: (edgePairKey, clientX, clientY) => {
					this.edgeHistoryPopover?.showHover(edgePairKey, clientX, clientY);
				},
				onMoveStaffEdge: (edgePairKey, clientX, clientY) => {
					this.edgeHistoryPopover?.moveHover(edgePairKey, clientX, clientY);
				},
				onLeaveStaffEdge: edgePairKey => {
					this.edgeHistoryPopover?.hideHover(edgePairKey);
				},
				onClickStaffEdge: (edgePairKey, clientX, clientY) => {
					if (!this.activeProjectId) {
						return;
					}
					this.popovers.close('dismiss');
					this.whiteboardPopover?.close();
					this.setSelectedNodesAndEdge(new Set(), edgePairKey);
					void this.edgeHistoryPopover.openForEdge(edgePairKey, clientX, clientY);
				},
				onRenameNode: (nodeId, nextTitle) => {
					void this.graphActions.renameNode(nodeId, nextTitle);
				},
				onNodeContextMenu: (nodeId, _label, kind, clientX, clientY) => {
					this.openNodeContextMenu(nodeId, kind, clientX, clientY);
				},
				onOpenNodeColorPopover: (nodeId, label, currentColor, anchorEl) => {
					this.popovers.openNodeColorPopover(nodeId, label, currentColor, anchorEl);
				},
				onStartConnectDrag: (fromId, e, anchor) => this.interactions.startConnectDrag(fromId, e, anchor),
				onMoveConnectDrag: e => this.interactions.moveConnectDrag(e),
				onEndConnectDrag: e => this.interactions.endConnectDrag(e),
				onOpenWhiteboardPopover: (wb, anchorEl, wbOpts) => {
					if (!this.activeProjectId) {
						return;
					}
					this.popovers.close('dismiss');
					this.edgeHistoryPopover?.closeClickPopover();
					void this.whiteboardPopover?.open(wb, anchorEl, wbOpts);
				},
				onOpenDepartmentById: (deptId, anchorEl) => {
					if (!this.currentSnapshot) {
						return;
					}
					const dept = this.currentSnapshot.departments.find(d => d.dept_id === deptId);
					if (!dept) {
						return;
					}
					this.edgeHistoryPopover?.closeClickPopover();
					this.whiteboardPopover?.close();
					const curColor = this.missionService?.getDepartmentAccentColor(this.currentSnapshot.meta.project_id, dept.dept_id);
					this.popovers.openEditDepartmentPopover(this.currentSnapshot, dept, curColor, { anchorEl });
				},
				onStartDepartmentDrag: (dept, members, e, empty) => this.interactions.startDepartmentDrag(dept, members, e, empty),
				onMoveDepartmentDrag: e => this.interactions.moveDepartmentDrag(e),
				onEndDepartmentDrag: e => this.interactions.endDepartmentDrag(e),
				onDepartmentContextMenu: (dept, clientX, clientY) => {
					this.openDepartmentContextMenu(dept.id, clientX, clientY);
				},
				onCreateSoleTopRoleFromEmptyHint: () => {
					this.openCreateAgentCascade({ anchorEl: this.addAgentBtnEl });
				},
			},
		));

		this.minimap = this._register(new AdeMissionMinimap(this.bodyEl, {
			onNavigateToWorldCenter: (worldX, worldY) => {
				this.centerViewportOnWorldPoint(worldX, worldY, true);
			},
			onZoomByFactor: factor => {
				this.zoomByFactor(factor);
			},
		}));

		this.popovers = this._register(new AdeMissionPopovers(this.subViewStackEl, this.hostCatalog, {
			getProjectSnapshot: () => this.currentSnapshot,
			onCreateAgent: input => this.graphActions.createAgent(input),
			onEditAgent: input => this.graphActions.editAgent(input),
			onDeleteAgent: id => this.graphActions.deleteAgentWithConfirm(id, false),
			onOpenAgentSession: (id, side) => {
				if (this.activeProjectId) {
					void this.adeEditorService?.openAgent(id, { projectId: this.activeProjectId, side });
				}
			},
			onManageCloudHosts: () => {
				void this.commandService?.executeCommand(ADE_CLOUD_HOSTS_MANAGE_COMMAND_ID);
			},
			onCreateDepartment: (rootId, name, color) => this.graphActions.createDepartment(rootId, name, color),
			onEditDepartment: (deptId, patch) => this.graphActions.editDepartment(deptId, patch),
			onToggleDepartmentMember: (deptId, agentId, action) => this.graphActions.toggleDepartmentMember(deptId, agentId, action),
			onDeleteDepartment: deptId => this.graphActions.deleteDepartment(deptId),
			onCreateWhiteboard: input => this.graphActions.createWhiteboard(input),
			onSetNodeColor: (nodeId, color) => this.graphActions.setNodeColor(nodeId, color),
			onActionFeedback: (msg, kind) => this.showFeedbackToast(msg, kind),
		}));

		if (this.controlCenterService) {
			this.edgeHistoryPopover = this._register(new AdeEdgeTicketHistoryPopover(
				this.bodyEl,
				this.controlCenterService,
				this.markdownRendererService,
				{
					getProjectId: () => this.activeProjectId,
					getProjectSnapshot: () => this.currentSnapshot,
					onDidDismissEdgeSelection: () => {
						if (this.selectedEdgePairKey) {
							this.setSelectedNodesAndEdge(this.selectedNodeIds, undefined);
						}
					},
				},
			));

			this.whiteboardPopover = this._register(new AdeWhiteboardPopover(
				this.subViewStackEl,
				this.controlCenterService,
				this.hostCatalog,
				this.markdownRendererService,
				this.fileDialogService,
				{
					getProjectId: () => this.activeProjectId,
					getProjectSnapshot: () => this.currentSnapshot,
					getWorkspaceRootUri: () => {
						const pid = this.activeProjectId;
						if (pid && this.projectsService) {
							const page = this.projectsService.projectPages.find(p => p.projectId === pid);
							if (page?.folderUri) {
								return page.folderUri;
							}
						}
						return this.projectsService?.selectedProject?.uri;
					},
					getTmpDirUri: () => (this.environmentService as (IEnvironmentService & { readonly tmpDir?: URI }) | undefined)?.tmpDir,
					onFeedback: (msg, kind) => this.showFeedbackToast(msg, kind),
					onDidMutateWhiteboard: () => {
						if (this.activeProjectId) {
							void this.reloadAndRenderProject(this.activeProjectId, true, false);
						}
					},
				},
				this.editorService,
			));
		}

		this.interactions = installEngineeringCanvasInteractions(
			{
				viewportEl: this.viewportEl,
				marqueeBoxEl: this.marqueeBoxEl,
				getZoom: () => this.zoom,
				getPan: () => ({ x: this.panX, y: this.panY }),
				setCamera: (nx, ny, nz) => this.setCamera(nx, ny, nz),
				getNodes: () => this.currentNodes,
				getPositions: () => this.livePositions,
				getSelectedNodeIds: () => this.selectedNodeIds,
				setSelectedNodesAndEdge: (ids, edgeKey) => this.setSelectedNodesAndEdge(ids, edgeKey),
				onBlankCanvasClick: () => {
					this.setSelectedNodesAndEdge(new Set(), undefined);
					this.popovers.close('dismiss');
					this.edgeHistoryPopover?.closeClickPopover();
					this.whiteboardPopover?.close();
				},
				onBlankCanvasContextMenu: (clientX, clientY) => {
					if (!this.currentSnapshot) {
						return;
					}
					const pos = this.clientToWorld(clientX, clientY);
					const items = buildBlankCanvasContextMenuItems({
						snapshot: this.currentSnapshot,
						onCreateSoleTopRole: () => this.openCreateAgentCascade({ clientX, clientY }, undefined, pos),
						onCreateSubordinate: () => this.openCreateAgentCascade({ clientX, clientY }, undefined, pos),
						onCreateDepartment: () => this.popovers.openCreateDepartmentPopover(this.currentSnapshot!, { clientX, clientY }),
						onCreateWhiteboard: () => this.popovers.openCreateWhiteboardPopover(this.currentSnapshot!, { clientX, clientY }, {
							canvasX: pos.x,
							canvasY: pos.y,
						}),
						onFitView: () => this.fitCanvasToView(),
					});
					this.popovers.openContextMenu(items, clientX, clientY);
				},
				onDismissTransientContextMenuOnly: () => {
					this.edgeHistoryPopover?.hideHover();
					if (this.popovers.isContextMenuOpen()) {
						this.popovers.close('dismiss');
					}
				},
				onUpdateLivePositions: (updated, primaryMovedId) => {
					for (const [id, p] of updated.entries()) {
						this.livePositions.set(id, p);
					}
					this.renderer.updateDraggedNodesPositions(updated, primaryMovedId);
					this.syncMinimap();
				},
				onRenderSnapGuides: guides => this.renderer.renderSnapGuides(guides),
				onCommitPositionsChange: (before, after, label) => {
					void this.graphActions.commitPositionsChange(before, after, label);
				},
				onSetConnectPreview: (pathD, targetId) => this.renderer.setConnectPreview(pathD, targetId),
				onReparentAgent: (agentId, newParentId) => {
					void this.graphActions.reparentAgent(agentId, newParentId);
				},
				onSpawnSubordinateAtWorldPos: (parentId, worldX, worldY, clientX, clientY) => {
					this.openCreateAgentCascade({ clientX, clientY }, parentId, { x: worldX, y: worldY });
				},
			},
			this.domDisposables,
			{ minZoom: MIN_ZOOM, maxZoom: MAX_ZOOM },
		);

		this.secretarySubView = this._register(new AdeEngineeringSecretarySubView(this.secretaryPaneEl, {
			onOpenAgentChat: (agentId, side) => {
				if (this.activeProjectId) {
					void this.adeEditorService?.openAgent(agentId, { projectId: this.activeProjectId, side });
				}
			},
			onSendInlinePrompt: (agentId, prompt) => {
				void this.handleSendInlinePrompt(agentId, prompt);
			},
			onCancelInlinePrompt: agentId => {
				void this.handleCancelInlinePrompt(agentId);
			},
			onCreateAgent: anchorEl => {
				const leadId = this.currentSnapshot?.agents.find(a => a.is_top_role)?.agent_id;
				this.openCreateAgentCascade({ anchorEl }, leadId);
			},
			onFocusAgentOnMap: agentId => {
				this.setActiveSubView('map');
				this.focusNode(agentId);
			},
			onSwitchToSubView: view => {
				this.setActiveSubView(view);
			},
			onInspectTicketOnBoard: ticketId => {
				this.setActiveSubView('board');
				this.boardSubView?.selectAndInspectTicket(ticketId);
			},
			onInputFocusChange: focused => {
				this.canvasInputFocusKey?.set(focused);
			},
		}));

		this.boardSubView = this._register(new AdeEngineeringBoardSubView(
			this.boardPaneEl,
			this.controlCenterService,
			{
				onCreateWhiteboard: anchorEl => {
					if (this.currentSnapshot && this.currentSnapshot.agents.length > 0) {
						this.popovers.openCreateWhiteboardPopover(this.currentSnapshot, { anchorEl });
					}
				},
				onOpenWhiteboard: (wb, anchorEl) => {
					if (this.activeProjectId) {
						void this.whiteboardPopover?.open(wb, anchorEl);
					}
				},
				onRefreshProject: () => {
					if (this.activeProjectId) {
						void this.reloadAndRenderProject(this.activeProjectId, true, false);
					}
				},
				onInputFocusChange: focused => {
					this.canvasInputFocusKey?.set(focused);
				},
			},
		));

		this.bindKeyboardShortcuts();
		this.syncTopToolbarLabels();
		this.applyActiveSubViewVisibility();
	}

	private buildSubViewHeaderDom(): void {
		this.subViewHeaderEl = append(this.rootEl, $('.ade-eng-subview-header', {
			'data-ade-eng-subview-header': 'true',
		}));

		const left = append(this.subViewHeaderEl, $('.ade-eng-header-left'));
		const tabs = append(left, $('.ade-eng-subview-tabs', {
			role: 'tablist',
			'aria-label': localize('adeEngSubViewsAria', "Engineering views"),
		}));

		this.subViewBtns.clear();
		const specs: readonly { readonly id: AdeEngineeringSubViewId; readonly label: string; readonly icon: string }[] = [
			{ id: 'secretary', label: 'Secretary', icon: 'briefcase' },
			{ id: 'board', label: 'Board', icon: 'project' },
			{ id: 'map', label: 'Map', icon: 'type-hierarchy' },
		];
		for (let idx = 0; idx < specs.length; idx++) {
			const spec = specs[idx];
			const btn = append(tabs, $('button.ade-eng-subview-btn', {
				type: 'button',
				role: 'tab',
				tabindex: spec.id === this.activeSubView ? '0' : '-1',
				'data-ade-eng-subview': spec.id,
				'aria-selected': String(spec.id === this.activeSubView),
			})) as HTMLButtonElement;
			append(btn, $(`span.codicon.codicon-${spec.icon}`));
			append(btn, $('span', {}, spec.label));
			this.subViewBtns.set(spec.id, btn);
			this.domDisposables.add(addDisposableListener(btn, EventType.CLICK, () => {
				this.setActiveSubView(spec.id);
			}));
			this.domDisposables.add(addDisposableListener(btn, EventType.KEY_DOWN, (e: KeyboardEvent) => {
				let targetIdx = -1;
				if (e.key === 'ArrowRight') {
					targetIdx = (idx + 1) % specs.length;
				} else if (e.key === 'ArrowLeft') {
					targetIdx = (idx - 1 + specs.length) % specs.length;
				} else if (e.key === 'Home') {
					targetIdx = 0;
				} else if (e.key === 'End') {
					targetIdx = specs.length - 1;
				}
				if (targetIdx !== -1) {
					e.preventDefault();
					const targetSpec = specs[targetIdx];
					this.setActiveSubView(targetSpec.id);
					this.subViewBtns.get(targetSpec.id)?.focus();
				}
			}));
		}

		const right = append(this.subViewHeaderEl, $('.ade-eng-header-right'));
		this.headerMetaEl = append(right, $('span.ade-eng-header-meta', {}, ''));
		const refreshBtn = append(right, $('button.ade-eng-header-refresh', {
			type: 'button',
			title: adeBi(localize('adeEngHeaderRefreshTip', "Refresh project data"), '刷新项目数据'),
			'aria-label': localize('adeEngHeaderRefreshAria', "Refresh project"),
		})) as HTMLButtonElement;
		append(refreshBtn, $('span.codicon.codicon-refresh'));
		this.domDisposables.add(addDisposableListener(refreshBtn, EventType.CLICK, () => {
			if (this.activeProjectId) {
				void this.reloadAndRenderProject(this.activeProjectId, true, false);
			}
		}));
	}

	public getActiveSubView(): AdeEngineeringSubViewId {
		return this.activeSubView;
	}

	public setActiveSubView(view: AdeEngineeringSubViewId): void {
		if (this.activeSubView === view) {
			return;
		}
		if (this.activeSubView === 'map') {
			this.releaseXRayOverlay();
			if (this.searchBarEl && !this.searchBarEl.hidden) {
				this.toggleSearchBar(false);
			}
			this.edgeHistoryPopover?.closeClickPopover();
			this.edgeHistoryPopover?.hideHover();
		}
		this.popovers?.close('dismiss');
		this.whiteboardPopover?.close();
		this.canvasInputFocusKey?.set(false);

		this.activeSubView = view;
		if (this.activeProjectId) {
			sharedSubViewMemory.set(this.activeProjectId, view);
		}
		this.applyActiveSubViewVisibility();
		if (view === 'map') {
			this.applyViewportTransform();
			this.syncMinimap();
		} else {
			this.renderActiveNonMapSubView();
		}
	}

	private applyActiveSubViewVisibility(): void {
		const isMap = this.activeSubView === 'map';
		const isSecretary = this.activeSubView === 'secretary';
		const isBoard = this.activeSubView === 'board';

		if (this.bodyEl) {
			this.bodyEl.hidden = !isMap;
		}
		if (this.secretaryPaneEl) {
			this.secretaryPaneEl.hidden = !isSecretary;
		}
		if (this.boardPaneEl) {
			this.boardPaneEl.hidden = !isBoard;
		}
		for (const [id, btn] of this.subViewBtns.entries()) {
			const active = id === this.activeSubView;
			btn.classList.toggle('is-active', active);
			btn.setAttribute('aria-selected', String(active));
			btn.tabIndex = active ? 0 : -1;
		}
	}

	private buildSubViewRenderState(): IAdeEngineeringSubViewRenderState {
		const projectId = this.activeProjectId;
		const projectName = (projectId ? this.projectsService?.getProjectPage?.(projectId)?.name : undefined)
			?? this.currentSnapshot?.meta.name
			?? '';
		return {
			projectName,
			snapshot: this.currentSnapshot,
			liveChatStateByAgentId: this.liveChatStateByAgentId,
			contextUsageByAgentId: this.lastContextUsageByAgentId,
		};
	}

	private syncHeaderProjectSummary(_projectName: string, snapshot: IAdeProjectSnapshot | undefined): void {
		if (this.headerMetaEl) {
			if (!snapshot) {
				this.headerMetaEl.textContent = '';
			} else {
				const agN = snapshot.agents.length;
				const tkN = snapshot.tickets.filter(t => t.status === 'active').length;
				this.headerMetaEl.textContent = adeBi(
					localize('adeEngHeaderMetaEn', "{0} agents · {1} tickets", agN, tkN),
					`${agN} 成员 · ${tkN} 工单`,
				);
			}
		}
	}

	private renderActiveNonMapSubView(): void {
		if (this.activeSubView === 'secretary') {
			this.secretarySubView?.render(this.buildSubViewRenderState());
		} else if (this.activeSubView === 'board') {
			this.boardSubView?.render(this.buildSubViewRenderState());
		}
	}

	private buildTopToolbarDom(): void {
		const slot = append(this.bodyEl, $('.ade-mission-top-bar-slot'));
		const bar = append(slot, $('.ade-mission-top-bar'));

		this.projectTitleBadgeEl = append(bar, $('.ade-canvas-project-badge'));

		// Layout Direction Segmented Control (`TD | LR | RADIAL | GRID`)
		const layoutSeg = append(bar, $('.ade-canvas-seg-group', {
			role: 'group',
		}));
		this.layoutBtns.clear();
		for (const dir of ['TD', 'LR', 'RADIAL', 'GRID'] as const) {
			const btn = append(layoutSeg, $('button.ade-canvas-seg-btn', {
				type: 'button',
				'data-ade-layout-dir': dir,
			}, dir)) as HTMLButtonElement;
			this.layoutBtns.set(dir, btn);
			this.domDisposables.add(addDisposableListener(btn, EventType.CLICK, () => {
				this.triggerLayoutTransitionClass();
				void this.graphActions.switchLayoutDirection(dir).then(() => {
					if (this.currentNodes.length > 0) {
						this.fitCanvasToView(true);
					}
				});
			}));
		}

		// Creation Cluster
		const actionSeg = append(bar, $('.ade-canvas-seg-group'));
		this.addAgentBtnEl = append(actionSeg, $('button.ade-canvas-toolbar-btn.is-primary', {
			type: 'button',
			'data-ade-toolbar-add-agent': 'true',
		})) as HTMLButtonElement;
		this.domDisposables.add(addDisposableListener(this.addAgentBtnEl, EventType.CLICK, () => {
			const selectedParent = [...this.selectedNodeIds].find(id => this.currentSnapshot?.agents.some(a => a.agent_id === id));
			this.openCreateAgentCascade({ anchorEl: this.addAgentBtnEl }, selectedParent);
		}));

		this.addDeptBtnEl = append(actionSeg, $('button.ade-canvas-toolbar-btn', {
			type: 'button',
			'data-ade-toolbar-add-dept': 'true',
		})) as HTMLButtonElement;
		this.domDisposables.add(addDisposableListener(this.addDeptBtnEl, EventType.CLICK, () => {
			if (!this.currentSnapshot || this.currentSnapshot.agents.length === 0) {
				return;
			}
			const selectedRoot = [...this.selectedNodeIds].find(id => this.currentSnapshot?.agents.some(a => a.agent_id === id));
			this.popovers.openCreateDepartmentPopover(this.currentSnapshot, { anchorEl: this.addDeptBtnEl }, selectedRoot);
		}));

		this.addWbBtnEl = append(actionSeg, $('button.ade-canvas-toolbar-btn', {
			type: 'button',
			'data-ade-toolbar-add-wb': 'true',
		})) as HTMLButtonElement;
		this.domDisposables.add(addDisposableListener(this.addWbBtnEl, EventType.CLICK, () => {
			if (!this.currentSnapshot || this.currentSnapshot.agents.length === 0) {
				return;
			}
			this.popovers.openCreateWhiteboardPopover(this.currentSnapshot, { anchorEl: this.addWbBtnEl });
		}));

		// Right View Controls
		const viewSeg = append(bar, $('.ade-canvas-seg-group.ade-canvas-right-seg'));
		this.searchToggleBtnEl = append(viewSeg, $('button.ade-canvas-icon-btn', {
			type: 'button',
			'data-ade-toolbar-search': 'true',
		})) as HTMLButtonElement;
		append(this.searchToggleBtnEl, $('span.codicon.codicon-search'));
		this.domDisposables.add(addDisposableListener(this.searchToggleBtnEl, EventType.CLICK, () => this.toggleSearchBar()));

		const zoomOutBtn = append(viewSeg, $('button.ade-canvas-icon-btn', { type: 'button' }, '−')) as HTMLButtonElement;
		this.zoomReadoutBtnEl = append(viewSeg, $('button.ade-canvas-zoom-readout', { type: 'button' }, '100%')) as HTMLButtonElement;
		const zoomInBtn = append(viewSeg, $('button.ade-canvas-icon-btn', { type: 'button' }, '+')) as HTMLButtonElement;
		this.domDisposables.add(addDisposableListener(zoomOutBtn, EventType.CLICK, () => this.zoomByFactor(1 / 1.2)));
		this.domDisposables.add(addDisposableListener(zoomInBtn, EventType.CLICK, () => this.zoomByFactor(1.2)));
		this.domDisposables.add(addDisposableListener(this.zoomReadoutBtnEl, EventType.CLICK, () => {
			const cx = this.viewportWidth * 0.5;
			const cy = this.viewportHeight * 0.5;
			const wx = (cx - this.panX) / this.zoom;
			const wy = (cy - this.panY) / this.zoom;
			this.animateCameraAroundAnchor(cx - wx, cy - wy, 1, { anchorScreenX: cx, anchorScreenY: cy });
		}));

		this.fitViewBtnEl = append(viewSeg, $('button.ade-canvas-icon-btn', {
			type: 'button',
			'data-ade-toolbar-fit': 'true',
		})) as HTMLButtonElement;
		append(this.fitViewBtnEl, $('span.codicon.codicon-screen-full'));
		this.domDisposables.add(addDisposableListener(this.fitViewBtnEl, EventType.CLICK, () => this.fitCanvasToView(true)));

		this.minimapToggleBtnEl = append(viewSeg, $('button.ade-canvas-icon-btn.is-active', {
			type: 'button',
			'data-ade-toolbar-minimap': 'true',
		})) as HTMLButtonElement;
		append(this.minimapToggleBtnEl, $('span.codicon.codicon-map'));
		this.domDisposables.add(addDisposableListener(this.minimapToggleBtnEl, EventType.CLICK, () => {
			const next = !this.minimap.isUserVisible();
			this.minimap.setUserVisible(next);
			this.minimapToggleBtnEl.classList.toggle('is-active', next);
		}));

		this.exportBtnEl = append(viewSeg, $('button.ade-canvas-icon-btn', {
			type: 'button',
			'data-ade-toolbar-export': 'true',
		})) as HTMLButtonElement;
		append(this.exportBtnEl, $('span.codicon.codicon-export'));
		this.domDisposables.add(addDisposableListener(this.exportBtnEl, EventType.CLICK, (e: MouseEvent) => {
			if (e.shiftKey) {
				this.exportCanvasAsSvg();
			} else {
				void this.exportCanvasAsPng(2);
			}
		}));
	}

	private buildSearchAndToastDom(): void {
		this.searchBarEl = append(this.bodyEl, $('.ade-canvas-search-bar'));
		this.searchBarEl.hidden = true;
		this.domDisposables.add(addDisposableListener(this.searchBarEl, EventType.POINTER_DOWN, e => e.stopPropagation()));
		this.searchInputEl = append(this.searchBarEl, $('input.ade-popover-input', {
			type: 'text',
		})) as HTMLInputElement;
		this.searchCountEl = append(this.searchBarEl, $('span.ade-canvas-search-count', {}, '0/0'));
		const closeSearchBtn = append(this.searchBarEl, $('button.ade-mission-popover-close', { type: 'button' }, '×')) as HTMLButtonElement;

		this.domDisposables.add(addDisposableListener(this.searchInputEl, EventType.FOCUS, () => {
			this.canvasInputFocusKey?.set(true);
		}));
		this.domDisposables.add(addDisposableListener(this.searchInputEl, EventType.BLUR, () => {
			this.canvasInputFocusKey?.set(false);
		}));
		this.domDisposables.add(addDisposableListener(this.searchInputEl, EventType.INPUT, () => {
			this.runCanvasSearch(this.searchInputEl.value, true);
		}));
		this.domDisposables.add(addDisposableListener(this.searchInputEl, EventType.KEY_DOWN, (e: KeyboardEvent) => {
			if (e.key === 'Enter' && this.searchMatches.length > 0) {
				e.preventDefault();
				this.searchMatchIndex = (this.searchMatchIndex + (e.shiftKey ? this.searchMatches.length - 1 : 1)) % this.searchMatches.length;
				this.focusSearchMatch();
			} else if (e.key === 'Escape') {
				e.preventDefault();
				e.stopPropagation();
				this.toggleSearchBar(false);
			}
		}));
		this.domDisposables.add(addDisposableListener(closeSearchBtn, EventType.CLICK, () => this.toggleSearchBar(false)));

		// Multi-select Figma Alignment Bar (visible when >= 2 cards selected)
		this.alignBarEl = append(this.bodyEl, $('.ade-canvas-align-bar', {
			'data-ade-align-bar': 'true',
			role: 'toolbar',
		}));
		this.alignBarEl.hidden = true;
		this.domDisposables.add(addDisposableListener(this.alignBarEl, EventType.POINTER_DOWN, e => e.stopPropagation()));
		const addAlignBtn = (mode: AdeCanvasAlignMode, icon: string, tipEn: string, tipZh: string): HTMLButtonElement => {
			const btn = append(this.alignBarEl, $('button.ade-canvas-icon-btn', {
				type: 'button',
				'data-ade-align-mode': mode,
				title: adeBi(tipEn, tipZh),
			})) as HTMLButtonElement;
			append(btn, $(`span.codicon.codicon-${icon}`));
			this.domDisposables.add(addDisposableListener(btn, EventType.CLICK, e => {
				e.stopPropagation();
				this.alignSelectedNodes(mode);
			}));
			return btn;
		};
		addAlignBtn('left', 'layout-sidebar-left', 'Align Left', '左对齐');
		addAlignBtn('center-h', 'layout-centered', 'Align Center Horizontally', '水平居中对齐');
		addAlignBtn('top', 'layout-panel-off', 'Align Top', '顶部对齐');
		addAlignBtn('center-v', 'split-vertical', 'Align Middle Vertically', '垂直居中对齐');
		this.alignDistHBtnEl = addAlignBtn('dist-h', 'arrow-both', 'Distribute Horizontally (3+ nodes)', '水平均匀分布（3+ 节点）');
		this.alignDistVBtnEl = addAlignBtn('dist-v', 'arrow-swap', 'Distribute Vertically (3+ nodes)', '垂直均匀分布（3+ 节点）');

		// Hold-Space X-Ray HUD Hint
		this.xrayHudEl = append(this.bodyEl, $('.ade-xray-hud', {
			'data-ade-xray-hud': 'true',
		}));
		this.xrayHudEl.hidden = true;

		this.toastEl = append(this.subViewStackEl ?? this.bodyEl, $('.ade-canvas-feedback-toast'));
		this.toastEl.hidden = true;
	}

	private syncTopToolbarLabels(): void {
		if (!this.addAgentBtnEl) {
			return;
		}
		const hasAgents = (this.currentSnapshot?.agents.length ?? 0) > 0;
		this.addAgentBtnEl.textContent = hasAgents
			? adeBi(localize('adeToolbarRecruitBtn', "+ Agent"), '+ 招募下属')
			: adeBi(localize('adeToolbarCreateL1Btn', "+ L1 Lead"), '+ 创建唯一 L1');

		this.addDeptBtnEl.textContent = adeBi(localize('adeToolbarAddDeptBtn', "+ Dept"), '+ 部门');
		this.addDeptBtnEl.disabled = !hasAgents;
		this.addDeptBtnEl.title = hasAgents
			? adeBi(localize('adeToolbarAddDeptTip', "Create department boundary"), '创建部门边界')
			: adeBi(localize('adeToolbarAddDeptDisabledTip', "Create the sole L1 Lead first"), '请先创建唯一顶层 L1 负责人');

		this.addWbBtnEl.textContent = adeBi(localize('adeToolbarAddWbBtn', "+ Whiteboard"), '+ 白板');
		this.addWbBtnEl.disabled = !hasAgents;
		this.addWbBtnEl.title = hasAgents
			? adeBi(localize('adeToolbarAddWbTip', "Create shared whiteboard"), '新建共享白板')
			: adeBi(localize('adeToolbarAddWbDisabledTip', "Create the sole L1 Lead first"), '请先创建唯一顶层 L1 负责人');

		this.searchToggleBtnEl.title = adeBi(localize('adeToolbarSearchTip', "Search canvas (Cmd/Ctrl+F)"), '搜索画布节点 (Cmd/Ctrl+F)');
		this.fitViewBtnEl.title = adeBi(localize('adeToolbarFitTip', "Fit canvas to view"), '自适应居中视图');
		this.minimapToggleBtnEl.title = adeBi(localize('adeToolbarMinimapTip', "Toggle minimap"), '显示/隐藏小地图');
		if (this.exportBtnEl) {
			this.exportBtnEl.title = adeBi(localize('adeToolbarExportTip', "Export 2x PNG (Shift+Click for SVG)"), '导出 2x PNG（Shift+点击导出 SVG）');
		}
		this.searchInputEl.placeholder = adeBi(localize('adeSearchCanvasPh', "Find employee, model, host, whiteboard..."), '搜索员工、模型、主机、白板…');

		const activeDir = this.currentSnapshot?.meta.layout_direction ?? 'TD';
		for (const [dir, btn] of this.layoutBtns.entries()) {
			btn.classList.toggle('is-active', dir === activeDir);
		}
	}

	private bindKeyboardShortcuts(): void {
		const win = getWindow(this.rootEl);

		// Capture-phase Hold-Space X-Ray overlay + Digit1..9/Numpad1..9 quick split-open (Map sub-view only)
		this.domDisposables.add(addDisposableListener(this.rootEl, EventType.KEY_DOWN, (e: KeyboardEvent) => {
			if (this.activeSubView !== 'map') {
				return;
			}
			const target = e.target;
			const isTextInput = isHTMLElement(target) && Boolean(target.closest('input, textarea, select, [contenteditable="true"], .ade-mission-emp-popover'));
			if (e.code === 'Space' && !e.ctrlKey && !e.metaKey && !e.altKey) {
				if (isTextInput || this.popovers?.isOpen() || this.whiteboardPopover?.isOpen() || this.edgeHistoryPopover?.isClickPopoverOpen()) {
					return;
				}
				// Capture-phase intercept prevents focused <button> synthetic click on Space
				e.preventDefault();
				e.stopPropagation();
				if (e.repeat) {
					return;
				}
				this.activateXRayOverlay();
				return;
			}
			if (this.xrayActive) {
				if (e.key === 'Escape') {
					e.preventDefault();
					e.stopPropagation();
					this.releaseXRayOverlay();
					return;
				}
				const digitMatch = /^(?:Digit|Numpad)([1-9])$/.exec(e.code);
				if (digitMatch) {
					const slotNum = Number.parseInt(digitMatch[1], 10);
					const agentId = this.xraySlotToAgentId.get(slotNum);
					if (agentId && this.activeProjectId) {
						e.preventDefault();
						e.stopPropagation();
						this.releaseXRayOverlay();
						void this.adeEditorService?.openAgent(agentId, { projectId: this.activeProjectId, side: true });
					}
					return;
				}
			}
		}, true));

		this.domDisposables.add(addDisposableListener(win, EventType.KEY_UP, (e: KeyboardEvent) => {
			if (this.xrayActive && e.code === 'Space') {
				e.preventDefault();
				this.releaseXRayOverlay();
			}
		}, true));
		this.domDisposables.add(addDisposableListener(win, EventType.BLUR, () => {
			if (this.xrayActive) {
				this.releaseXRayOverlay();
			}
		}));
		this.domDisposables.add(addDisposableListener(win.document, 'visibilitychange', () => {
			if (this.xrayActive && win.document.hidden) {
				this.releaseXRayOverlay();
			}
		}));

		this.domDisposables.add(addDisposableListener(this.rootEl, EventType.KEY_DOWN, (e: KeyboardEvent) => {
			const target = e.target;
			const inEditable = isHTMLElement(target) && Boolean(target.closest(`${ADE_CARD_INTERACTIVE_SELECTOR}, .ade-mission-emp-popover`));

			if (e.key === 'Escape') {
				if (this.xrayActive) {
					e.preventDefault();
					e.stopPropagation();
					this.releaseXRayOverlay();
					return;
				}
				if (this.edgeHistoryPopover?.handleEscapeKey()) {
					e.preventDefault();
					e.stopPropagation();
					return;
				}
				if (this.whiteboardPopover?.isOpen()) {
					e.preventDefault();
					e.stopPropagation();
					this.whiteboardPopover.close();
					return;
				}
				if (this.popovers?.isOpen()) {
					e.preventDefault();
					e.stopPropagation();
					this.popovers.close('escape');
					return;
				}
				if (!this.searchBarEl.hidden) {
					e.preventDefault();
					this.toggleSearchBar(false);
					return;
				}
				if (this.selectedNodeIds.size > 0 || this.selectedEdgePairKey) {
					this.setSelectedNodesAndEdge(new Set(), undefined);
				}
				return;
			}

			if (this.activeSubView !== 'map') {
				return;
			}

			if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'f') {
				e.preventDefault();
				this.toggleSearchBar(true);
				return;
			}

			if (inEditable) {
				return;
			}

			if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z') {
				e.preventDefault();
				if (e.shiftKey) {
					void this.graphActions.redoPositions();
				} else {
					void this.graphActions.undoPositions();
				}
				return;
			}

			if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'y') {
				e.preventDefault();
				void this.graphActions.redoPositions();
				return;
			}

			if (e.key === 'F2' && this.selectedNodeIds.size === 1) {
				e.preventDefault();
				const [soleId] = this.selectedNodeIds;
				this.renderer.startInlineNodeRename(soleId);
				return;
			}

			// Delete key applies ONLY to selected leaf staff or whiteboard nodes — NEVER to mandatory bidirectional edges (`plan.md` §8.2.3)!
			if ((e.key === 'Delete' || e.key === 'Backspace') && this.selectedNodeIds.size === 1) {
				const [soleId] = this.selectedNodeIds;
				const wb = this.currentSnapshot?.whiteboards.find(w => w.board_id === soleId);
				if (wb) {
					e.preventDefault();
					void this.graphActions.deleteWhiteboardWithConfirm(wb.board_id, false);
					return;
				}
				const ag = this.currentSnapshot?.agents.find(a => a.agent_id === soleId);
				if (ag) {
					e.preventDefault();
					void this.graphActions.deleteAgentWithConfirm(ag.agent_id, false);
				}
			}
		}));
	}

	override async setInput(
		input: AdeEngineeringEditorInput,
		options: IEditorOptions | undefined,
		context: IEditorOpenContext,
		token: CancellationToken,
	): Promise<void> {
		const seq = ++this.setInputSeq;
		this.isSettingInput = true;
		const prevProjectId = this.activeProjectId;
		const nextProjectId = input.projectId;

		if (prevProjectId !== nextProjectId) {
			if (prevProjectId) {
				this.flushCameraSpringToMemory(prevProjectId);
			}
			this.releaseXRayOverlay();
			this.popovers?.close('dismiss');
			this.edgeHistoryPopover?.closeClickPopover();
			this.edgeHistoryPopover?.hideHover();
			this.whiteboardPopover?.close();
			this.activeProjectId = nextProjectId;
			this.currentSnapshot = undefined;
			this.currentNodes = [];
			this.currentEdges = [];
			this.livePositions.clear();
			this.liveChatStateByAgentId.clear();
			this.selectedNodeIds.clear();
			this.selectedEdgePairKey = undefined;
			this.renderer?.ticketFlow.clearAll();
			if (prevProjectId && this.renderer) {
				this.renderer.syncGraph({
					direction: 'TD',
					layoutMode: 'td',
					nodes: [],
					edges: [],
					departments: [],
					positions: this.livePositions,
					agentNodesById: new Map(),
					whiteboardsById: new Map(),
					tickets: [],
				}, true);
				if (this.emptyHintEl) {
					this.emptyHintEl.hidden = true;
				}
			}
			this.minimap?.syncGraph([], [], this.livePositions, this.selectedNodeIds);
			this.canvasInputFocusKey?.set(false);
			this.secretarySubView?.resetForProject(nextProjectId);
			this.boardSubView?.resetForProject(nextProjectId);
			const restoredSubView = sharedSubViewMemory.get(nextProjectId) ?? 'map';
			this.activeSubView = restoredSubView;
			this.applyActiveSubViewVisibility();
			const initialName = this.projectsService?.getProjectPage?.(nextProjectId)?.name ?? '';
			if (this.projectTitleBadgeEl) {
				this.projectTitleBadgeEl.textContent = initialName;
				this.projectTitleBadgeEl.title = '';
			}
			this.syncHeaderProjectSummary(initialName, undefined);
			this.syncTopToolbarLabels();
			this.renderActiveNonMapSubView();
		} else {
			this.activeProjectId = nextProjectId;
		}

		try {
			await super.setInput(input, options, context, token);
			if (token.isCancellationRequested || this.input !== input || this.setInputSeq !== seq) {
				return;
			}

			// Defer project existence check until `projectsService.whenReady()` settles (`plan.md` §8.1.3)
			await this.projectsService?.whenReady?.();
			if (token.isCancellationRequested || this.input !== input || this.setInputSeq !== seq) {
				return;
			}

			const snap = await this.loadSnapshotForProject(nextProjectId, true);
			if (token.isCancellationRequested || this.input !== input || this.setInputSeq !== seq) {
				return;
			}

			const pageExists = Boolean(snap || this.projectsService?.getProjectPage?.(nextProjectId));
			if (!pageExists) {
				await this.group.closeEditor(input);
				return;
			}

			this.projectsService?.selectProjectPage?.(nextProjectId);

			const savedCam = sharedViewportMemory.get(nextProjectId);
			const isFirstOpen = !savedCam && prevProjectId !== nextProjectId;
			if (savedCam) {
				this.setCamera(savedCam.panX, savedCam.panY, savedCam.zoom, false);
			}
			if (this.setInputSeq === seq) {
				this.isSettingInput = false;
			}
			if (snap) {
				this.applySnapshotToCanvas(snap, prevProjectId !== nextProjectId);
				if (isFirstOpen && this.currentNodes.length > 0) {
					this.fitCanvasToView();
				}
			}

			const pendingFocus = input.consumePendingFocus();
			if (pendingFocus) {
				this.focusNode(pendingFocus.nodeId, {
					highlightNodeIds: pendingFocus.highlightNodeIds,
					openPopover: pendingFocus.openPopover,
					openAgentBeside: pendingFocus.openAgentBeside,
				});
			}
		} finally {
			if (this.setInputSeq === seq) {
				this.isSettingInput = false;
			}
		}
	}

	override clearInput(): void {
		this.setInputSeq++;
		this.isSettingInput = false;
		this.releaseXRayOverlay();
		if (this.activeProjectId) {
			this.flushCameraSpringToMemory(this.activeProjectId);
		} else {
			this.cancelCameraSpring();
		}
		this.popovers?.close('dismiss');
		this.edgeHistoryPopover?.closeClickPopover();
		this.edgeHistoryPopover?.hideHover();
		this.whiteboardPopover?.close();
		this.canvasInputFocusKey?.set(false);
		this.secretarySubView?.resetForProject(undefined);
		this.boardSubView?.resetForProject(undefined);
		this.activeProjectId = undefined;
		this.currentSnapshot = undefined;
		this.currentNodes = [];
		this.currentEdges = [];
		this.livePositions.clear();
		this.liveChatStateByAgentId.clear();
		this.selectedNodeIds.clear();
		this.selectedEdgePairKey = undefined;
		this.renderer?.ticketFlow.clearAll();
		this.minimap?.setSelectedNodes(this.selectedNodeIds);
		super.clearInput();
	}

	override layout(dimension: Dimension): void {
		this.viewportWidth = Math.max(200, dimension.width);
		this.viewportHeight = Math.max(160, dimension.height - ENG_SUBVIEW_HEADER_HEIGHT);
		this.applyViewportTransform();
	}

	override focus(): void {
		super.focus();
		this.rootEl?.focus();
	}

	private async loadSnapshotForProject(projectId: string, forceRefresh: boolean): Promise<IAdeProjectSnapshot | undefined> {
		if (this.missionService) {
			return this.missionService.loadProjectSnapshot(projectId, forceRefresh);
		}
		return this.controlCenterService?.getProjectSnapshot(projectId);
	}

	private async reloadAndRenderProject(projectId: string, forceRefresh: boolean, forceDomRebuild: boolean): Promise<void> {
		const snap = await this.loadSnapshotForProject(projectId, forceRefresh);
		if (this._store.isDisposed || !snap || this.activeProjectId !== projectId || snap.meta.project_id !== projectId) {
			return;
		}
		if (forceDomRebuild || this.currentSnapshot !== snap) {
			this.applySnapshotToCanvas(snap, forceDomRebuild);
		}
	}

	private applySnapshotToCanvas(snapshot: IAdeProjectSnapshot, forceRebuild: boolean): void {
		if (this.activeProjectId && snapshot.meta.project_id !== this.activeProjectId) {
			return;
		}
		this.currentSnapshot = snapshot;
		const projectId = snapshot.meta.project_id;
		const pageName = this.projectsService?.getProjectPage?.(projectId)?.name ?? snapshot.meta.name;
		if (this.projectTitleBadgeEl) {
			this.projectTitleBadgeEl.textContent = pageName;
			this.projectTitleBadgeEl.title = snapshot.meta.folder_uri;
		}
		this.syncHeaderProjectSummary(pageName, snapshot);

		const deptColors: Record<string, string | undefined> = {};
		for (const d of snapshot.departments) {
			const c = this.missionService?.getDepartmentAccentColor(projectId, d.dept_id);
			if (c) {
				deptColors[d.dept_id] = c;
			}
		}

		const wbColors: Record<string, string | undefined> = {};
		for (const w of snapshot.whiteboards) {
			const c = this.missionService?.getWhiteboardAccentColor(projectId, w.board_id);
			if (c) {
				wbColors[w.board_id] = c;
			}
		}

		const graph = buildProjectOrchestrationGraph(snapshot, { deptColors, wbColors });
		const layoutMode: OrchestrationLayoutMode = graph.layoutMode;
		const direction: OrchestrationDirection = graph.direction;

		const computedPositions = computeOrchestrationLayoutPositions(
			graph.nodes,
			graph.edges,
			graph.departments,
			{
				mode: layoutMode,
				direction,
				existingPositions: graph.storedPositions,
			},
		);

		this.currentNodes = graph.nodes;
		this.currentEdges = graph.edges;
		this.livePositions.clear();
		for (const [id, p] of computedPositions.entries()) {
			this.livePositions.set(id, p);
		}

		const agentNodesById = new Map<string, IAdeAgentNode>(snapshot.agents.map(a => [a.agent_id, a]));
		const whiteboardsById = new Map<string, IAdeWhiteboard>(snapshot.whiteboards.map(w => [w.board_id, w]));
		const linkedAgentsById = new Map<string, IAdeAgent>();
		const contextUsageByAgentId = new Map<string, IAdeAgentContextUsage>();
		const modelOverrides = this.hostCatalog.getModelCategoryOverrides();
		this.liveChatStateByAgentId.clear();

		const now = Date.now();
		const workingAgentIds: string[] = [];
		for (const a of snapshot.agents) {
			const linked = this.projectsService?.getAgent?.(a.agent_id, projectId);
			let liveChatState = linked?.status ?? 'idle';
			if (linked) {
				linkedAgentsById.set(a.agent_id, linked);
			}
			const optUntil = this.inlineOptimisticWorkingUntil.get(a.agent_id) ?? 0;
			if (liveChatState === 'working') {
				this.inlineOptimisticWorkingUntil.delete(a.agent_id);
			} else if (optUntil > now) {
				liveChatState = 'working';
			} else if (optUntil > 0) {
				this.inlineOptimisticWorkingUntil.delete(a.agent_id);
			}
			const prefixedEngine = toPrefixedAdeEngineId(a.engine);
			const resolvedModel = a.model || MISSION_ENGINE_DEFAULT_MODELS[prefixedEngine] || 'claude-sonnet-4-5';
			const usage = this.contextUsageTracker.resolveAgentUsage({
				projectId,
				agentId: a.agent_id,
				engine: a.engine,
				model: resolvedModel,
				sessionStarted: a.session_started,
				sessionResource: a.session_resource,
				nativeSessionId: a.native_session_id,
				liveChatState,
				overrides: modelOverrides,
			});
			if (usage.isStreaming || usage.livePreview?.isWorking) {
				liveChatState = 'working';
				this.inlineOptimisticWorkingUntil.delete(a.agent_id);
			}
			if (linked || liveChatState === 'working') {
				this.liveChatStateByAgentId.set(a.agent_id, liveChatState);
			}
			if (liveChatState === 'working') {
				workingAgentIds.push(a.agent_id);
			}
			contextUsageByAgentId.set(a.agent_id, usage);
		}
		this.lastContextUsageByAgentId = contextUsageByAgentId;
		this.lastWorkingAgentsSig = workingAgentIds.join(',');

		this.hostCatalog.prewarmOrchestrationHosts(graph.nodes, () => {
			if (
				!this.isSettingInput
				&& this.currentSnapshot
				&& this.activeProjectId === projectId
				&& this.currentSnapshot.meta.project_id === projectId
			) {
				this.applySnapshotToCanvas(this.currentSnapshot, false);
			}
		});

		this.renderer.syncGraph({
			direction,
			layoutMode,
			nodes: graph.nodes,
			edges: graph.edges,
			departments: graph.departments,
			positions: this.livePositions,
			agentNodesById,
			whiteboardsById,
			tickets: snapshot.tickets,
			linkedAgentsById,
			liveChatStateByAgentId: this.liveChatStateByAgentId,
			contextUsageByAgentId,
		}, forceRebuild);

		this.syncTopToolbarLabels();
		this.syncMinimap();

		// Preserve open AdeEdgeTicketHistoryPopover across topology refreshes unless the edge itself was removed (`plan.md` §8.4.2)!
		if (this.edgeHistoryPopover?.isClickPopoverOpen()) {
			const activeEdgeKeys = new Set(
				graph.edges
					.filter(e => !e.isWhiteboardLink)
					.map(e => e.edgePairKey ?? canonicalEdgePairKey(e.from, e.to)),
			);
			this.edgeHistoryPopover.notifyTopologyOrTransferUpdated(activeEdgeKeys);
		}

		if (this.whiteboardPopover?.isOpen()) {
			this.whiteboardPopover.notifyProjectSnapshotChanged();
		}
		this.renderActiveNonMapSubView();
	}

	private syncMinimap(): void {
		if (!this.minimap || !this.renderer) {
			return;
		}
		const payload = buildMinimapSyncPayload(
			this.currentNodes,
			this.currentSnapshot,
			this.liveChatStateByAgentId,
			this.renderer.getLastDepartmentBounds(),
		);
		this.minimap.syncGraph(this.currentNodes, this.currentEdges, this.livePositions, this.selectedNodeIds, payload);
		this.minimap.updateViewport(this.panX, this.panY, this.zoom, this.viewportWidth, this.viewportHeight);
	}

	private isRedundantPositionEcho(incoming: IAdeProjectSnapshot): boolean {
		if (!this.graphActions.shouldSuppressPositionEcho() || !this.currentSnapshot) {
			return false;
		}
		const prev = this.currentSnapshot;
		if (
			prev.meta.project_id !== incoming.meta.project_id
			|| prev.meta.layout_direction !== incoming.meta.layout_direction
			|| prev.agents.length !== incoming.agents.length
			|| prev.whiteboards.length !== incoming.whiteboards.length
			|| prev.departments.length !== incoming.departments.length
			|| prev.tickets.length !== incoming.tickets.length
		) {
			return false;
		}
		for (let i = 0; i < prev.agents.length; i++) {
			const a = prev.agents[i];
			const b = incoming.agents[i];
			if (
				a.agent_id !== b.agent_id
				|| a.name !== b.name
				|| a.model !== b.model
				|| a.engine !== b.engine
				|| a.effort !== b.effort
				|| a.host !== b.host
				|| a.parent_id !== b.parent_id
				|| a.color_token !== b.color_token
				|| a.session_started !== b.session_started
			) {
				return false;
			}
		}
		return true;
	}

	private cancelCameraSpring(): void {
		if (!this.cameraSpringState) {
			return;
		}
		const win = getWindow(this.rootEl);
		win.cancelAnimationFrame(this.cameraSpringState.rafHandle);
		this.cameraSpringState = undefined;
	}

	private flushCameraSpringToMemory(projectId: string | undefined): void {
		const activeSpring = this.cameraSpringState;
		this.cancelCameraSpring();
		if (projectId) {
			if (activeSpring) {
				sharedViewportMemory.save(projectId, {
					panX: activeSpring.targetPanX,
					panY: activeSpring.targetPanY,
					zoom: activeSpring.targetZoom,
				});
			} else {
				sharedViewportMemory.save(projectId, { panX: this.panX, panY: this.panY, zoom: this.zoom });
			}
		}
	}

	private prefersReducedMotion(): boolean {
		try {
			const win = getWindow(this.rootEl);
			return Boolean(win.matchMedia?.('(prefers-reduced-motion: reduce)').matches);
		} catch {
			return false;
		}
	}

	private setViewportInteracting(active: boolean, autoIdle = true): void {
		if (!this.viewportEl) {
			return;
		}
		if (this.interactingTimer !== undefined) {
			clearTimeout(this.interactingTimer);
			this.interactingTimer = undefined;
		}
		if (active) {
			this.viewportEl.classList.add('is-interacting');
			if (autoIdle) {
				this.interactingTimer = setTimeout(() => {
					this.interactingTimer = undefined;
					if (!this.cameraSpringState) {
						this.viewportEl?.classList.remove('is-interacting');
					}
				}, INTERACTING_IDLE_MS);
			}
		} else {
			this.viewportEl.classList.remove('is-interacting');
		}
	}

	private triggerLayoutTransitionClass(): void {
		if (!this.worldEl || this.prefersReducedMotion()) {
			return;
		}
		if (this.layoutTransitionTimer !== undefined) {
			clearTimeout(this.layoutTransitionTimer);
		}
		this.worldEl.classList.add('is-layout-transitioning');
		this.layoutTransitionTimer = setTimeout(() => {
			this.layoutTransitionTimer = undefined;
			this.worldEl?.classList.remove('is-layout-transitioning');
		}, 260);
	}

	/**
	 * Strictly synchronous camera setter — ALWAYS cancels any active spring on line 1.
	 */
	private setCamera(panX: number, panY: number, zoom: number, persist = true): void {
		this.cancelCameraSpring();
		this.panX = Number.isFinite(panX) ? panX : 80;
		this.panY = Number.isFinite(panY) ? panY : 72;
		this.zoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, Number.isFinite(zoom) ? zoom : 1));
		this.setViewportInteracting(true, true);
		this.applyViewportTransform();
		if (persist && this.activeProjectId) {
			sharedViewportMemory.save(this.activeProjectId, { panX: this.panX, panY: this.panY, zoom: this.zoom });
		}
	}

	/**
	 * Critically-damped log-zoom spring camera (`ω = 26, ζ = 1.0`).
	 * Zero-size viewport or `prefers-reduced-motion` bypass rAF and jump synchronously.
	 */
	animateCameraAroundAnchor(
		targetPanX: number,
		targetPanY: number,
		targetZoom: number,
		options?: {
			readonly anchorScreenX?: number;
			readonly anchorScreenY?: number;
			readonly persist?: boolean;
			readonly onSettled?: () => void;
		},
	): void {
		const safePanX = Number.isFinite(targetPanX) ? targetPanX : 80;
		const safePanY = Number.isFinite(targetPanY) ? targetPanY : 72;
		const safeZoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, Number.isFinite(targetZoom) ? targetZoom : 1));
		const persist = options?.persist ?? true;

		const rect = this.viewportEl?.getBoundingClientRect();
		const hasZeroViewport = !this.viewportEl
			|| this.viewportWidth <= 0
			|| this.viewportHeight <= 0
			|| (rect !== undefined && (rect.width <= 0 || rect.height <= 0));

		if (hasZeroViewport || this.prefersReducedMotion()) {
			this.setCamera(safePanX, safePanY, safeZoom, persist);
			options?.onSettled?.();
			return;
		}

		const anchorX = options?.anchorScreenX ?? (this.viewportWidth * 0.5);
		const anchorY = options?.anchorScreenY ?? (this.viewportHeight * 0.5);
		const curWorldX = (anchorX - this.panX) / this.zoom;
		const curWorldY = (anchorY - this.panY) / this.zoom;
		const targetWorldX = (anchorX - safePanX) / safeZoom;
		const targetWorldY = (anchorY - safePanY) / safeZoom;
		const curLogZoom = Math.log(this.zoom);
		const targetLogZoom = Math.log(safeZoom);

		if (
			Math.abs(curWorldX - targetWorldX) < 0.5
			&& Math.abs(curWorldY - targetWorldY) < 0.5
			&& Math.abs(curLogZoom - targetLogZoom) < 0.001
		) {
			this.setCamera(safePanX, safePanY, safeZoom, persist);
			options?.onSettled?.();
			return;
		}

		const prevSpring = this.cameraSpringState;
		this.cancelCameraSpring();

		const win = getWindow(this.rootEl);
		this.setViewportInteracting(true, false);

		const state = {
			rafHandle: 0,
			lastFrameMs: performance.now(),
			anchorX,
			anchorY,
			worldX: curWorldX,
			worldY: curWorldY,
			velWorldX: prevSpring?.velWorldX ?? 0,
			velWorldY: prevSpring?.velWorldY ?? 0,
			logZoom: curLogZoom,
			velLogZoom: prevSpring?.velLogZoom ?? 0,
			targetWorldX,
			targetWorldY,
			targetLogZoom,
			targetPanX: safePanX,
			targetPanY: safePanY,
			targetZoom: safeZoom,
			persist,
			onSettled: options?.onSettled,
		};

		const step = (nowMs: number) => {
			if (this.cameraSpringState !== state) {
				return;
			}
			const dtSec = Math.max(0.001, Math.min(0.032, (nowMs - state.lastFrameMs) / 1000));
			state.lastFrameMs = nowMs;

			const nextX = stepCriticallyDampedSpring(state.worldX, state.velWorldX, state.targetWorldX, CAMERA_SPRING_OMEGA, dtSec);
			const nextY = stepCriticallyDampedSpring(state.worldY, state.velWorldY, state.targetWorldY, CAMERA_SPRING_OMEGA, dtSec);
			const nextZ = stepCriticallyDampedSpring(state.logZoom, state.velLogZoom, state.targetLogZoom, CAMERA_SPRING_OMEGA, dtSec);

			state.worldX = nextX.value;
			state.velWorldX = nextX.velocity;
			state.worldY = nextY.value;
			state.velWorldY = nextY.velocity;
			state.logZoom = nextZ.value;
			state.velLogZoom = nextZ.velocity;

			const settled = Math.abs(state.worldX - state.targetWorldX) < 0.35
				&& Math.abs(state.worldY - state.targetWorldY) < 0.35
				&& Math.abs(state.logZoom - state.targetLogZoom) < 0.001
				&& Math.abs(state.velWorldX) < 1.5
				&& Math.abs(state.velWorldY) < 1.5
				&& Math.abs(state.velLogZoom) < 0.01;

			if (settled) {
				this.cameraSpringState = undefined;
				this.panX = state.targetPanX;
				this.panY = state.targetPanY;
				this.zoom = state.targetZoom;
				this.applyViewportTransform();
				this.setViewportInteracting(false);
				if (state.persist && this.activeProjectId) {
					sharedViewportMemory.save(this.activeProjectId, { panX: this.panX, panY: this.panY, zoom: this.zoom });
				}
				state.onSettled?.();
				return;
			}

			const z = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, Math.exp(state.logZoom)));
			this.zoom = z;
			this.panX = state.anchorX - state.worldX * z;
			this.panY = state.anchorY - state.worldY * z;
			this.applyViewportTransform();
			state.rafHandle = win.requestAnimationFrame(step);
		};

		this.cameraSpringState = state;
		state.rafHandle = win.requestAnimationFrame(step);
	}

	/**
	 * 0-paint GPU-translated background grid tile (replaces per-frame SVG `patternTransform` rasterization).
	 */
	private mountViewportGridTile(): void {
		const tile = append(this.viewportEl, $('.ade-mission-grid-tile', {
			'aria-hidden': 'true',
			'data-ade-grid-tile': 'true',
		}));
		this.gridTileEl = tile;
		this.lastGridZoom = -1;
		this.lastZoomPct = -1;
		this.lastZoomMacro = false;
	}

	private async handleSendInlinePrompt(agentId: string, prompt: string): Promise<void> {
		const projectId = this.activeProjectId;
		const trimmed = prompt.trim();
		if (!projectId || !trimmed) {
			return;
		}
		if (!this.adeEditorService?.sendAgentInlinePrompt) {
			void this.adeEditorService?.openAgent(agentId, { projectId, side: false });
			return;
		}
		this.inlineOptimisticWorkingUntil.set(agentId, Date.now() + 8_000);
		if (this.currentSnapshot && this.currentSnapshot.meta.project_id === projectId) {
			this.refreshLiveContextUsageMeters(this.currentSnapshot);
		}
		const result = await this.adeEditorService.sendAgentInlinePrompt(projectId, agentId, trimmed).catch(err => ({
			ok: false as const,
			error: err instanceof Error ? err.message : String(err ?? 'Failed to send message'),
		}));
		if (!result.ok) {
			this.inlineOptimisticWorkingUntil.delete(agentId);
			this.renderer?.clearStaffOptimisticWorking(agentId, this.projectsService?.getAgent?.(agentId, projectId)?.status ?? 'idle');
			if (this.currentSnapshot && this.currentSnapshot.meta.project_id === projectId) {
				this.refreshLiveContextUsageMeters(this.currentSnapshot);
			}
			const detail = result.error?.trim();
			this.showFeedbackToast(
				detail
					? adeBi(localize('adeInlineSendFailedDetail', "Message not sent: {0}", detail), '消息未发送：{0}', detail)
					: adeBi(localize('adeInlineSendFailed', "Unable to send message to this card"), '无法向该卡片发送消息'),
				'error',
			);
			return;
		}
		if (this.currentSnapshot && this.currentSnapshot.meta.project_id === projectId) {
			this.refreshLiveContextUsageMeters(this.currentSnapshot);
		}
	}

	private async handleCancelInlinePrompt(agentId: string): Promise<void> {
		const projectId = this.activeProjectId;
		if (!projectId) {
			return;
		}
		this.inlineOptimisticWorkingUntil.delete(agentId);
		await this.adeEditorService?.cancelAgentInlineRequest?.(projectId, agentId).catch(() => false);
		this.renderer?.clearStaffOptimisticWorking(agentId, 'idle');
		if (this.currentSnapshot && this.currentSnapshot.meta.project_id === projectId) {
			this.refreshLiveContextUsageMeters(this.currentSnapshot);
		}
	}

	private refreshLiveContextUsageMeters(snapshot: IAdeProjectSnapshot): void {
		const projectId = snapshot.meta.project_id;
		const contextUsageByAgentId = new Map<string, IAdeAgentContextUsage>();
		const modelOverrides = this.hostCatalog.getModelCategoryOverrides();
		const now = Date.now();
		const workingAgentIds: string[] = [];
		this.liveChatStateByAgentId.clear();
		for (const a of snapshot.agents) {
			const linked = this.projectsService?.getAgent?.(a.agent_id, projectId);
			let liveChatState = linked?.status ?? 'idle';
			const optUntil = this.inlineOptimisticWorkingUntil.get(a.agent_id) ?? 0;
			if (liveChatState === 'working') {
				this.inlineOptimisticWorkingUntil.delete(a.agent_id);
			} else if (optUntil > now) {
				liveChatState = 'working';
			} else if (optUntil > 0) {
				this.inlineOptimisticWorkingUntil.delete(a.agent_id);
			}
			const prefixedEngine = toPrefixedAdeEngineId(a.engine);
			const resolvedModel = a.model || MISSION_ENGINE_DEFAULT_MODELS[prefixedEngine] || 'claude-sonnet-4-5';
			const usage = this.contextUsageTracker.resolveAgentUsage({
				projectId,
				agentId: a.agent_id,
				engine: a.engine,
				model: resolvedModel,
				sessionStarted: a.session_started,
				sessionResource: a.session_resource,
				nativeSessionId: a.native_session_id,
				liveChatState,
				overrides: modelOverrides,
			});
			if (usage.isStreaming || usage.livePreview?.isWorking) {
				liveChatState = 'working';
				this.inlineOptimisticWorkingUntil.delete(a.agent_id);
			}
			if (linked || liveChatState === 'working') {
				this.liveChatStateByAgentId.set(a.agent_id, liveChatState);
			}
			if (liveChatState === 'working') {
				workingAgentIds.push(a.agent_id);
			}
			contextUsageByAgentId.set(a.agent_id, usage);
		}
		this.lastContextUsageByAgentId = contextUsageByAgentId;
		this.renderer.patchStaffContextUsage(contextUsageByAgentId, this.liveChatStateByAgentId);
		const nextWorkingSig = workingAgentIds.join(',');
		if (nextWorkingSig !== this.lastWorkingAgentsSig) {
			this.lastWorkingAgentsSig = nextWorkingSig;
			this.syncMinimap();
		}
		if (this.activeSubView === 'secretary') {
			this.renderActiveNonMapSubView();
		}
	}

	private applyViewportTransform(): void {
		if (!this.worldEl || !this.viewportEl) {
			return;
		}
		this.worldEl.style.transform = `translate3d(${this.panX}px, ${this.panY}px, 0) scale(${this.zoom})`;
		if (this.gridTileEl) {
			const majorStep = 120 * this.zoom;
			const ox = ((this.panX % majorStep) + majorStep) % majorStep;
			const oy = ((this.panY % majorStep) + majorStep) % majorStep;
			this.gridTileEl.style.transform = `translate3d(${ox.toFixed(2)}px, ${oy.toFixed(2)}px, 0)`;
			if (this.lastGridZoom !== this.zoom) {
				this.lastGridZoom = this.zoom;
				this.gridTileEl.style.setProperty('--ade-grid-minor-step', `${(24 * this.zoom).toFixed(2)}px`);
				this.gridTileEl.style.setProperty('--ade-grid-major-step', `${majorStep.toFixed(2)}px`);
			}
		}
		const isMacro = this.zoom < 0.52;
		if (isMacro !== this.lastZoomMacro) {
			this.lastZoomMacro = isMacro;
			this.viewportEl.classList.toggle('zoom-macro', isMacro);
		}
		if (this.zoomReadoutBtnEl) {
			const pct = Math.round(this.zoom * 100);
			if (pct !== this.lastZoomPct) {
				this.lastZoomPct = pct;
				this.zoomReadoutBtnEl.textContent = `${pct}%`;
			}
		}
		this.renderer?.updateViewportCullAndLod(this.panX, this.panY, this.zoom, this.viewportWidth, this.viewportHeight);
		this.minimap?.updateViewport(this.panX, this.panY, this.zoom, this.viewportWidth, this.viewportHeight);
	}

	private zoomByFactor(factor: number): void {
		const cx = this.viewportWidth * 0.5;
		const cy = this.viewportHeight * 0.5;
		const baseZoom = this.cameraSpringState?.targetZoom ?? this.zoom;
		const basePanX = this.cameraSpringState?.targetPanX ?? this.panX;
		const basePanY = this.cameraSpringState?.targetPanY ?? this.panY;
		const nextZoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, baseZoom * factor));
		const wx = (cx - basePanX) / baseZoom;
		const wy = (cy - basePanY) / baseZoom;
		this.animateCameraAroundAnchor(cx - wx * nextZoom, cy - wy * nextZoom, nextZoom, {
			anchorScreenX: cx,
			anchorScreenY: cy,
		});
	}

	private centerViewportOnWorldPoint(worldX: number, worldY: number, animate = true): void {
		const targetZoom = this.cameraSpringState?.targetZoom ?? this.zoom;
		const nx = this.viewportWidth * 0.5 - worldX * targetZoom;
		const ny = this.viewportHeight * 0.5 - worldY * targetZoom;
		if (animate) {
			this.animateCameraAroundAnchor(nx, ny, targetZoom);
		} else {
			this.setCamera(nx, ny, targetZoom);
		}
	}

	fitCanvasToView(animate = true): void {
		const bounds = computeGraphWorldBounds(this.currentNodes, this.livePositions, this.renderer?.getLastDepartmentBounds());
		if (!bounds) {
			if (animate) {
				this.animateCameraAroundAnchor(80, 72, 1);
			} else {
				this.setCamera(80, 72, 1);
			}
			return;
		}
		const contentW = Math.max(240, bounds.maxX - bounds.minX + 140);
		const contentH = Math.max(180, bounds.maxY - bounds.minY + 140);
		const availW = Math.max(240, this.viewportWidth - 64);
		const availH = Math.max(180, this.viewportHeight - 96);
		const fitZoom = Math.max(MIN_ZOOM, Math.min(1.15, Math.min(availW / contentW, availH / contentH)));
		const centerWorldX = (bounds.minX + bounds.maxX) * 0.5;
		const centerWorldY = (bounds.minY + bounds.maxY) * 0.5;
		const nx = this.viewportWidth * 0.5 - centerWorldX * fitZoom;
		const ny = (this.viewportHeight + 28) * 0.5 - centerWorldY * fitZoom;
		if (animate) {
			this.animateCameraAroundAnchor(nx, ny, fitZoom);
		} else {
			this.setCamera(nx, ny, fitZoom);
		}
	}

	focusNode(nodeId: string, opts?: Omit<IAdePendingMissionNodeFocus, 'nodeId'>): void {
		if (this.activeSubView !== 'map') {
			this.setActiveSubView('map');
		}
		const node = this.currentNodes.find(n => n.id === nodeId);
		const pos = this.livePositions.get(nodeId);
		if (!node || !pos) {
			return;
		}
		const selected = new Set<string>([nodeId, ...(opts?.highlightNodeIds ?? [])]);
		this.setSelectedNodesAndEdge(selected, undefined);

		const capturedProjectId = this.activeProjectId;
		const targetZoom = this.cameraSpringState?.targetZoom ?? this.zoom;
		const nx = this.viewportWidth * 0.5 - pos.x * targetZoom;
		const ny = this.viewportHeight * 0.5 - pos.y * targetZoom;
		this.animateCameraAroundAnchor(nx, ny, targetZoom, {
			onSettled: () => {
				if (capturedProjectId && this.activeProjectId !== capturedProjectId) {
					return;
				}
				const cardEl = this.renderer.getCardElement(nodeId);
				if (opts?.openPopover === 'whiteboard' && node.kind === 'whiteboard' && cardEl && this.activeProjectId) {
					const wbObj = this.currentSnapshot?.whiteboards.find(w => w.board_id === nodeId);
					if (wbObj) {
						void this.whiteboardPopover?.open(wbObj, cardEl);
					}
				} else if (opts?.openPopover === 'agent' && node.kind === 'staff' && cardEl && this.currentSnapshot) {
					const ag = this.currentSnapshot.agents.find(a => a.agent_id === nodeId);
					if (ag) {
						this.popovers.openEditAgentPopover(this.currentSnapshot, ag, cardEl);
					}
				}
			},
		});

		if (opts?.openAgentBeside && node.kind === 'staff' && this.activeProjectId) {
			void this.adeEditorService?.openAgent(nodeId, { projectId: this.activeProjectId, side: true });
		}
	}

	private activateXRayOverlay(): void {
		if (this.xrayActive || !this.renderer || !this.viewportEl) {
			return;
		}
		const staffNodes = this.currentNodes
			.filter(n => n.kind === 'staff' && this.livePositions.has(n.id))
			.map(n => ({ node: n, pos: this.livePositions.get(n.id)! }))
			.sort((a, b) => (Math.abs(a.pos.y - b.pos.y) > 40 ? a.pos.y - b.pos.y : a.pos.x - b.pos.x));

		this.xraySlotToAgentId.clear();
		const slotByNodeId = new Map<string, number>();
		const limit = Math.min(9, staffNodes.length);
		for (let i = 0; i < limit; i++) {
			const slot = i + 1;
			this.xraySlotToAgentId.set(slot, staffNodes[i].node.id);
			slotByNodeId.set(staffNodes[i].node.id, slot);
		}
		this.xrayActive = true;
		this.viewportEl.classList.add('is-xray-active');
		this.renderer.setXRaySlotBadges(slotByNodeId);
		if (this.xrayHudEl) {
			this.xrayHudEl.textContent = adeBi(
				localize('adeXRayHudHint', "X-Ray Active · Press 1–{0} to split-open agent · Release Space to exit", Math.max(1, limit)),
				'X-Ray 透视中 · 按数字键 1–{0} 侧栏直达员工对话 · 松开 Space 退出',
				Math.max(1, limit),
			);
			this.xrayHudEl.hidden = false;
		}
	}

	private releaseXRayOverlay(): void {
		if (!this.xrayActive) {
			return;
		}
		this.xrayActive = false;
		this.xraySlotToAgentId.clear();
		this.viewportEl?.classList.remove('is-xray-active');
		this.renderer?.setXRaySlotBadges(new Map());
		if (this.xrayHudEl) {
			this.xrayHudEl.hidden = true;
		}
	}

	private alignSelectedNodes(mode: AdeCanvasAlignMode): void {
		if (this.selectedNodeIds.size < 2) {
			return;
		}
		const before: Record<string, IMissionNodePosition> = {};
		for (const [id, p] of this.livePositions.entries()) {
			before[id] = { x: p.x, y: p.y };
		}
		const after = computeAlignedNodePositions(this.selectedNodeIds, this.livePositions, mode);
		const updated = new Map<string, IMissionNodePosition>();
		for (const id of this.selectedNodeIds) {
			const p = after[id];
			if (p) {
				this.livePositions.set(id, p);
				updated.set(id, p);
			}
		}
		this.triggerLayoutTransitionClass();
		this.renderer?.updateDraggedNodesPositions(updated);
		this.syncMinimap();
		void this.graphActions.commitPositionsChange(before, after, `Align (${mode})`);
	}

	exportCanvasAsSvg(): string {
		const title = this.currentSnapshot?.meta.name ?? 'Aexus Canvas';
		const svgText = buildCanvasExportSvgString(this.currentNodes, this.currentEdges, this.livePositions, title);
		try {
			const blob = new Blob([svgText], { type: 'image/svg+xml;charset=utf-8' });
			const url = URL.createObjectURL(blob);
			const a = document.createElement('a');
			a.href = url;
			a.download = `${title.replace(/[^a-z0-9_-]+/gi, '-').toLowerCase() || 'canvas'}.svg`;
			a.click();
			setTimeout(() => URL.revokeObjectURL(url), 1000);
			this.showFeedbackToast(adeBi(localize('adeExportSvgOk', "Exported canvas SVG."), '已导出画布 SVG。'), 'ok');
		} catch {
			// Headless test environments without download support still receive the SVG string
		}
		return svgText;
	}

	async exportCanvasAsPng(scale = 2): Promise<string | undefined> {
		const title = this.currentSnapshot?.meta.name ?? 'Aexus Canvas';
		const svgText = buildCanvasExportSvgString(this.currentNodes, this.currentEdges, this.livePositions, title);
		const widthMatch = /width="(\d+)"/.exec(svgText);
		const heightMatch = /height="(\d+)"/.exec(svgText);
		const w = widthMatch ? Number.parseInt(widthMatch[1], 10) : 1200;
		const h = heightMatch ? Number.parseInt(heightMatch[1], 10) : 800;

		try {
			const svgBlob = new Blob([svgText], { type: 'image/svg+xml;charset=utf-8' });
			const url = URL.createObjectURL(svgBlob);
			const dataUrl = await new Promise<string>((resolve, reject) => {
				const img = new Image();
				img.onload = () => {
					try {
						const canvas = document.createElement('canvas');
						canvas.width = Math.round(w * scale);
						canvas.height = Math.round(h * scale);
						const ctx = canvas.getContext('2d');
						if (!ctx) {
							reject(new Error('Canvas 2D context unavailable'));
							return;
						}
						ctx.scale(scale, scale);
						ctx.drawImage(img, 0, 0, w, h);
						resolve(canvas.toDataURL('image/png'));
					} catch (err) {
						reject(err);
					} finally {
						URL.revokeObjectURL(url);
					}
				};
				img.onerror = err => {
					URL.revokeObjectURL(url);
					reject(err);
				};
				img.src = url;
			});
			const a = document.createElement('a');
			a.href = dataUrl;
			a.download = `${title.replace(/[^a-z0-9_-]+/gi, '-').toLowerCase() || 'canvas'}@${scale}x.png`;
			a.click();
			this.showFeedbackToast(adeBi(localize('adeExportPngOk', "Exported {0}x PNG.", scale), '已导出 {0}x PNG。', scale), 'ok');
			return dataUrl;
		} catch {
			this.showFeedbackToast(adeBi(localize('adeExportPngFallback', "PNG export unavailable; exported SVG instead."), 'PNG 导出不可用，已回退导出 SVG。'), 'info');
			this.exportCanvasAsSvg();
			return undefined;
		}
	}

	private setSelectedNodesAndEdge(nodeIds: ReadonlySet<string>, edgePairKey: string | undefined): void {
		this.selectedNodeIds = new Set(nodeIds);
		this.selectedEdgePairKey = edgePairKey;
		this.renderer?.setSelectedState(this.selectedNodeIds, this.selectedEdgePairKey);
		this.minimap?.setSelectedNodes(this.selectedNodeIds);
		if (this.alignBarEl) {
			const count = this.selectedNodeIds.size;
			this.alignBarEl.hidden = count < 2;
			if (this.alignDistHBtnEl) {
				this.alignDistHBtnEl.disabled = count < 3;
			}
			if (this.alignDistVBtnEl) {
				this.alignDistVBtnEl.disabled = count < 3;
			}
		}
		if (this.activeProjectId && this.currentSnapshot) {
			if (this.selectedNodeIds.size === 1) {
				const [soleId] = this.selectedNodeIds;
				if (this.currentSnapshot.agents.some(a => a.agent_id === soleId)) {
					this.projectsService?.selectAgent?.(soleId, this.activeProjectId);
				}
			} else if (this.selectedNodeIds.size === 0) {
				this.projectsService?.selectProjectPage?.(this.activeProjectId);
			}
		}
	}

	private clientToWorld(clientX: number, clientY: number): IMissionNodePosition {
		const rect = this.viewportEl.getBoundingClientRect();
		return {
			x: Math.max(40, Math.round((clientX - rect.left - this.panX) / this.zoom)),
			y: Math.max(40, Math.round((clientY - rect.top - this.panY) / this.zoom)),
		};
	}

	private openCreateAgentCascade(
		openTarget: { readonly anchorEl?: HTMLElement; readonly clientX?: number; readonly clientY?: number },
		defaultParentId?: string | null,
		worldPos?: IMissionNodePosition,
	): void {
		if (!this.currentSnapshot) {
			return;
		}
		this.popovers.openCreateAgentPopover({
			snapshot: this.currentSnapshot,
			defaultParentId,
			canvasX: worldPos?.x,
			canvasY: worldPos?.y,
		}, openTarget);
	}

	private openNodeContextMenu(nodeId: string, kind: 'staff' | 'whiteboard', clientX: number, clientY: number): void {
		if (!this.currentSnapshot) {
			return;
		}
		this.setSelectedNodesAndEdge(new Set([nodeId]), undefined);
		const cardEl = this.renderer.getCardElement(nodeId) ?? this.bodyEl;

		if (kind === 'whiteboard') {
			const wb = this.currentSnapshot.whiteboards.find(w => w.board_id === nodeId);
			if (!wb) {
				return;
			}
			const wbColor = this.missionService?.getWhiteboardAccentColor(this.currentSnapshot.meta.project_id, wb.board_id);
			const items = buildWhiteboardNodeContextMenuItems({
				whiteboard: wb,
				onInspectWhiteboard: () => {
					if (this.activeProjectId) {
						void this.whiteboardPopover?.open(wb, cardEl);
					}
				},
				onRenameInline: () => this.renderer.startInlineNodeRename(nodeId),
				onPickColor: () => this.popovers.openNodeColorPopover(nodeId, wb.name, wbColor, cardEl),
				onDeleteWhiteboard: () => {
					void this.graphActions.deleteWhiteboardWithConfirm(wb.board_id, false);
				},
			});
			this.popovers.openContextMenu(items, clientX, clientY);
			return;
		}

		const agent = this.currentSnapshot.agents.find(a => a.agent_id === nodeId);
		if (!agent) {
			return;
		}
		const items = buildStaffNodeContextMenuItems({
			snapshot: this.currentSnapshot,
			agent,
			onOpenSession: side => {
				if (this.activeProjectId) {
					void this.adeEditorService?.openAgent(agent.agent_id, { projectId: this.activeProjectId, side });
				}
			},
			onEditAgent: () => this.popovers.openEditAgentPopover(this.currentSnapshot!, agent, cardEl),
			onRecruitSubordinate: () => this.openCreateAgentCascade(
				{ anchorEl: cardEl },
				agent.agent_id,
			),
			onCreateDepartmentHere: () => this.popovers.openCreateDepartmentPopover(
				this.currentSnapshot!,
				{ anchorEl: cardEl },
				agent.agent_id,
			),
			onEditDepartment: dept => {
				const curColor = this.missionService?.getDepartmentAccentColor(this.currentSnapshot!.meta.project_id, dept.dept_id);
				this.popovers.openEditDepartmentPopover(this.currentSnapshot!, dept, curColor, { anchorEl: cardEl });
			},
			onCreateDeptWhiteboard: dept => {
				this.popovers.openCreateWhiteboardPopover(this.currentSnapshot!, { anchorEl: cardEl }, {
					deptId: dept.dept_id,
					ownerId: dept.root_agent_id,
				});
			},
			onDissolveDepartment: dept => {
				void this.graphActions.deleteDepartment(dept.dept_id);
			},
			onRenameInline: () => this.renderer.startInlineNodeRename(nodeId),
			onPickColor: () => this.popovers.openNodeColorPopover(nodeId, agent.name, agent.color_token, cardEl),
			onDeleteAgent: () => {
				void this.graphActions.deleteAgentWithConfirm(agent.agent_id, false);
			},
		});
		this.popovers.openContextMenu(items, clientX, clientY);
	}

	private openDepartmentContextMenu(deptId: string, clientX: number, clientY: number): void {
		if (!this.currentSnapshot) {
			return;
		}
		const dept = this.currentSnapshot.departments.find(d => d.dept_id === deptId);
		if (!dept) {
			return;
		}
		const curColor = this.missionService?.getDepartmentAccentColor(this.currentSnapshot.meta.project_id, deptId);
		const items = buildDepartmentContextMenuItems({
			snapshot: this.currentSnapshot,
			department: dept,
			onEditDepartment: () => this.popovers.openEditDepartmentPopover(this.currentSnapshot!, dept, curColor, { clientX, clientY }),
			onCreateDeptWhiteboard: () => this.popovers.openCreateWhiteboardPopover(this.currentSnapshot!, { clientX, clientY }, {
				deptId: dept.dept_id,
				ownerId: dept.root_agent_id,
			}),
			onDissolveDepartment: () => {
				void this.graphActions.deleteDepartment(dept.dept_id);
			},
		});
		this.popovers.openContextMenu(items, clientX, clientY);
	}

	private toggleSearchBar(forceOpen?: boolean): void {
		const nextOpen = forceOpen !== undefined ? forceOpen : this.searchBarEl.hidden;
		this.searchBarEl.hidden = !nextOpen;
		if (nextOpen) {
			this.searchInputEl.focus();
			this.searchInputEl.select();
			this.runCanvasSearch(this.searchInputEl.value, false);
		}
	}

	private runCanvasSearch(query: string, jumpToFirst: boolean): void {
		this.searchMatches = findCanvasSearchMatches(this.currentNodes, query);
		this.searchMatchIndex = 0;
		this.searchCountEl.textContent = this.searchMatches.length > 0
			? `1/${this.searchMatches.length}`
			: '0/0';
		if (jumpToFirst && this.searchMatches.length > 0) {
			this.focusSearchMatch();
		}
	}

	private focusSearchMatch(): void {
		if (this.searchMatches.length === 0) {
			return;
		}
		const id = this.searchMatches[this.searchMatchIndex];
		this.searchCountEl.textContent = `${this.searchMatchIndex + 1}/${this.searchMatches.length}`;
		this.focusNode(id);
	}

	private showFeedbackToast(message: string, kind: 'ok' | 'error' | 'info'): void {
		if (!this.toastEl) {
			return;
		}
		if (this.toastTimer !== undefined) {
			clearTimeout(this.toastTimer);
		}
		this.toastEl.textContent = message;
		this.toastEl.className = `ade-canvas-feedback-toast is-${kind}`;
		this.toastEl.hidden = false;
		this.toastTimer = setTimeout(() => {
			this.toastTimer = undefined;
			this.toastEl.hidden = true;
		}, kind === 'error' ? 4500 : 2400);
	}
}
