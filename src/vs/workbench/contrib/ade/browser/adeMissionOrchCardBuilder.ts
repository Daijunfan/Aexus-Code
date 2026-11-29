/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { $, addDisposableListener, append, clearNode, EventType } from '../../../../base/browser/dom.js';
import { DisposableStore } from '../../../../base/common/lifecycle.js';
import { localize } from '../../../../nls.js';
import { AdeOsIconKind } from '../../../../platform/ade/common/adeCloudHosts.js';
import { getAdeAgentBilling } from '../../../../platform/ade/common/adeBillingStore.js';
import {
	estimateTokenCostUsd,
	formatFinOpsCostOrUnrecognized,
	formatFinOpsUsd,
	resolveModelContextWindowTokens,
} from '../../../../platform/ade/common/adeModelPricing.js';
import {
	clampEffortForModel,
	formatLevelLabel,
	IAdeAgentNode,
	IAdeTicketSummaryCard,
	IAdeWhiteboard,
} from '../../../../platform/ade/common/adeModels.js';
import {
	hexToRgbTriplet,
	resolveAdeAutoCardAccent,
	resolveAdeNodeColorHex,
} from '../../../../platform/ade/common/adeNodeColors.js';
import {
	getOrchestrationNodeSize,
	IMissionNodePosition,
	IOrchestrationGraphEdge,
	IOrchestrationGraphNode,
	ORCH_STAFF_CARD_HEIGHT,
	ORCH_STAFF_CARD_WIDTH,
	ORCH_WHITEBOARD_CARD_HEIGHT,
	ORCH_WHITEBOARD_CARD_WIDTH,
	OrchestrationAnchorSide,
	reanchorOrchestrationRoute,
} from '../../../../platform/ade/common/adeOrchestrationLayout.js';
import {
	ADE_LLM_PROVIDER_LABELS,
	renderAdeLlmIcon,
	resolveEffectiveAdeLlmProvider,
} from '../../../browser/adeLlmIcon.js';
import { renderAdeOsIcon } from '../../../browser/adeOsIcon.js';
import { IAdeAgent, normalizeAdeShortEngineId } from '../common/ade.js';
import { adeBi, isAdeChineseLocale } from '../common/adeLocalization.js';
import {
	buildContextUsageSnapshot,
	formatCompactContextTokens,
	IAdeAgentContextUsage,
} from './adeContextUsageTracker.js';
import {
	AdeMissionHostCatalog,
	applyMissionEngineIcon,
	MISSION_ENGINE_DEFAULT_MODELS,
	toPrefixedAdeEngineId,
} from './adeMissionHostCatalog.js';
import { renderAdeUiGlyph } from './adeUiGlyphs.js';

export {
	ORCH_STAFF_CARD_WIDTH,
	ORCH_STAFF_CARD_HEIGHT,
	ORCH_WHITEBOARD_CARD_WIDTH,
	ORCH_WHITEBOARD_CARD_HEIGHT,
	getOrchestrationNodeSize as getRenderedOrchestrationNodeSize,
	reanchorOrchestrationRoute,
};

export function applyMissionNodeTransform(
	el: HTMLElement,
	x: number,
	y: number,
	width: number,
	height: number,
): void {
	const tx = Math.round(x - width / 2);
	const ty = Math.round(y - height / 2);
	const transform = `translate3d(${tx}px, ${ty}px, 0px)`;
	if (el.style.transform !== transform) {
		el.style.transform = transform;
	}
}

export function sanitizeCssSlug(raw: string): string {
	const cleaned = String(raw || '').trim().replace(/[^a-z0-9_-]/gi, '-').replace(/^-+|-+$/g, '');
	return cleaned || 'default';
}

export interface IOrchGraphDerivedIndex {
	readonly heldTicketsByAgent: ReadonlyMap<string, readonly IAdeTicketSummaryCard[]>;
	readonly wbLinkCountById: ReadonlyMap<string, number>;
}

export function buildOrchGraphDerivedIndex(
	orchEdges: readonly IOrchestrationGraphEdge[],
	tickets: readonly IAdeTicketSummaryCard[],
): IOrchGraphDerivedIndex {
	const heldTicketsByAgent = new Map<string, IAdeTicketSummaryCard[]>();
	const wbLinkCountById = new Map<string, number>();

	for (const e of orchEdges) {
		wbLinkCountById.set(e.from, (wbLinkCountById.get(e.from) ?? 0) + 1);
		wbLinkCountById.set(e.to, (wbLinkCountById.get(e.to) ?? 0) + 1);
	}

	for (const tk of tickets) {
		if (tk.status === 'active' && tk.holder_id) {
			const arr = heldTicketsByAgent.get(tk.holder_id) ?? [];
			arr.push(tk);
			heldTicketsByAgent.set(tk.holder_id, arr);
		}
	}
	for (const arr of heldTicketsByAgent.values()) {
		arr.sort((a, b) => b.updated_at - a.updated_at);
	}

	return {
		heldTicketsByAgent,
		wbLinkCountById,
	};
}

export interface IOrchWhiteboardDomRefs {
	readonly kind: 'whiteboard';
	readonly rootEl: HTMLElement;
	readonly cardEl: HTMLElement;
	readonly colorTriggerWrapEl: HTMLElement;
	readonly deptChipEl: HTMLElement;
	readonly inspectBtnEl: HTMLButtonElement;
	readonly titleEl: HTMLElement;
	readonly bodySlotEl: HTMLElement;
	readonly storageTagEl: HTMLElement;
	readonly linkCountEl: HTMLElement;
	readonly metaTagEl: HTMLElement;
	readonly verTagEl: HTMLElement;
	readonly nodeDisposables: DisposableStore;
	readonly dynamicDisposables: DisposableStore;
	whiteboard: IAdeWhiteboard;
	lastSignature: string;
}

export interface IOrchStaffLatestState {
	oNode: IOrchestrationGraphNode;
	linkedAgent: IAdeAgent | undefined;
	engineId: string;
	rawEngine: string;
	resolvedModel: string;
	resolvedThinking: string;
	rawHost: string;
}

export interface IOrchStaffDomRefs {
	readonly kind: 'staff';
	readonly rootEl: HTMLElement;
	readonly cardEl: HTMLElement;
	readonly stateDotEl: HTMLElement;
	readonly rankPillEl: HTMLElement;
	readonly colorTriggerWrapEl: HTMLElement;
	readonly topRightEl: HTMLElement;
	readonly nodeDisposables: DisposableStore;
	readonly deptDisposables: DisposableStore;
	readonly colorDisposables: DisposableStore;
	readonly editBtnEl: HTMLButtonElement;
	readonly workingShimmerEl: HTMLElement;
	readonly coreIconTileEl: HTMLElement;
	readonly coreLlmGlyphEl: HTMLElement;
	readonly titleEl: HTMLElement;
	readonly modelRowEl: HTMLElement;
	readonly modelPillEl: HTMLButtonElement;
	readonly modelNameEl: HTMLElement;
	readonly thinkingTagEl: HTMLButtonElement;
	readonly thinkingDotEl: HTMLElement;
	readonly thinkingLabelEl: HTMLElement;
	readonly contextSummaryEl: HTMLElement;
	readonly liveFeedEl: HTMLElement;
	readonly statusStripEl: HTMLElement;
	readonly statusIcoEl: HTMLElement;
	readonly statusPreviewEl: HTMLElement;
	readonly statusTagEl: HTMLElement;
	readonly liveOutputEl: HTMLElement;
	readonly inlineComposerEl: HTMLElement;
	readonly inlineInputEl: HTMLInputElement;
	readonly inlineSendBtnEl: HTMLButtonElement;
	readonly inlineStopBtnEl: HTMLButtonElement;
	readonly ctxRowEl: HTMLElement;
	readonly ctxLabelEl: HTMLElement;
	readonly ctxFillEl: HTMLElement;
	readonly ctxTokensEl: HTMLElement;
	readonly ctxPctEl: HTMLElement;
	readonly engineBadgeEl: HTMLButtonElement;
	readonly engineIconEl: HTMLElement;
	readonly engineNameEl: HTMLElement;
	readonly finopsTelemetryEl: HTMLElement;
	readonly finopsCacheEl: HTMLElement;
	readonly finopsCostEl: HTMLElement;
	readonly finopsDollarIcoEl: HTMLElement;
	readonly finopsCostTextEl: HTMLElement;
	readonly hostPillEl: HTMLButtonElement;
	readonly hostOsIconEl: HTMLElement;
	readonly hostNameEl: HTMLElement;
	readonly dynamicDisposables: DisposableStore;
	readonly latestState: IOrchStaffLatestState;
	agentNode: IAdeAgentNode | undefined;
	linkedAgent: IAdeAgent | undefined;
	heldTickets: readonly IAdeTicketSummaryCard[];
	engineId: string;
	rawEngine: string;
	resolvedModel: string;
	sessionStarted: boolean;
	canSwitchEngine: boolean;
	canSwitchModel: boolean;
	canSwitchHost: boolean;
	hostAlias: string;
	displayHost: string;
	osKind: AdeOsIconKind;
	osLabel: string;
	lastOsSlug: string;
	isRemoteHost: boolean;
	nodeState: string;
	optimisticPrompt: string | undefined;
	optimisticWorkingUntil: number;
	lastHeaderSig: string;
	lastModelSig: string;
	lastRuntimeSig: string;
	lastLiveFeedSig: string;
	lastContextSig: string;
	lastColorSig: string;
}

export interface IOrchCardBuildContext {
	readonly nodesLayerEl: HTMLElement;
	readonly graphDisposables: DisposableStore;
	readonly hostCatalog: AdeMissionHostCatalog;
	readonly orchAnchorButtons: Map<string, HTMLButtonElement>;
	readonly applyCustomNodeColor: (nodeEl: HTMLElement, rawColor: string | undefined) => void;
	readonly mountNodeColorTrigger: (parentEl: HTMLElement, nodeId: string, label: string, rawColor: string | undefined, store: DisposableStore) => void;
	readonly bindMultiAnchorConnectDrag: (oNode: IOrchestrationGraphNode, anchorEl: HTMLButtonElement, side: OrchestrationAnchorSide, slot: number) => void;
	readonly startInlineNodeRename: (nodeId: string) => void;
	readonly onOpenWhiteboardPopover?: (whiteboard: IAdeWhiteboard, anchorEl: HTMLElement, options?: { readonly initialTag?: string }) => void;
	readonly onOpenDepartmentById?: (deptId: string, anchorEl: HTMLElement) => void;
	readonly onOpenModelPopover: (
		nodeId: string,
		agent: IAdeAgent | undefined,
		engineId: string,
		anchorEl: HTMLElement,
		options?: { readonly currentModel?: string; readonly currentThinking?: string; readonly hostAlias?: string },
	) => void;
	readonly onOpenEffortPopover?: (
		nodeId: string,
		agent: IAdeAgent | undefined,
		engineId: string,
		anchorEl: HTMLElement,
		options?: { readonly currentModel?: string; readonly currentThinking?: string; readonly hostAlias?: string },
	) => void;
	readonly onOpenEnginePopover: (
		nodeId: string,
		agent: IAdeAgent | undefined,
		engineId: string,
		anchorEl: HTMLElement,
		options?: { readonly staffLabel?: string; readonly hostAlias?: string; readonly currentModel?: string; readonly currentThinking?: string },
	) => void;
	readonly onOpenHostPopover?: (
		nodeId: string,
		agent: IAdeAgent | undefined,
		rawHost: string,
		anchorEl: HTMLElement,
		options?: { readonly staffLabel?: string; readonly currentEngine?: string; readonly currentModel?: string; readonly currentThinking?: string },
	) => void;
	readonly onOpenStaffEditPopover?: (node: IOrchestrationGraphNode, anchorEl: HTMLElement) => void;
	readonly onOpenAgentSession?: (agentId: string, openToSide: boolean) => void;
	readonly onSendInlinePrompt?: (agentId: string, prompt: string) => void;
	readonly onCancelInlinePrompt?: (agentId: string) => void;
	readonly onInlineInputFocusChange?: (focused: boolean) => void;
	readonly onRenameNodeAvailable: boolean;
}

export interface IOrchWhiteboardPatchInput {
	readonly oNode: IOrchestrationGraphNode;
	readonly pos: IMissionNodePosition;
	readonly wb: IAdeWhiteboard;
	readonly derived: IOrchGraphDerivedIndex;
}

export function buildOrchWhiteboardCardDom(
	input: IOrchWhiteboardPatchInput,
	ctx: IOrchCardBuildContext,
): IOrchWhiteboardDomRefs {
	const { oNode, pos, wb } = input;
	const deptLabel = oNode.department || adeBi(localize('adeWbPersonalBadge', "Personal"), '个人白板');
	const nodeEl = append(ctx.nodesLayerEl, $('.ade-mission-node.kind-whiteboard', {
		'data-node-id': oNode.id,
		'data-node-kind': 'whiteboard',
		'data-whiteboard-id': wb.board_id,
		'data-department': deptLabel,
	}));
	nodeEl.style.left = '0px';
	nodeEl.style.top = '0px';
	applyMissionNodeTransform(nodeEl, pos.x, pos.y, ORCH_WHITEBOARD_CARD_WIDTH, ORCH_WHITEBOARD_CARD_HEIGHT);
	ctx.applyCustomNodeColor(nodeEl, oNode.color);
	const wbAccentHex = resolveAdeNodeColorHex(oNode.color) ?? '#a855f7';
	nodeEl.style.setProperty('--ade-card-accent', wbAccentHex);
	nodeEl.style.setProperty('--ade-card-accent-rgb', hexToRgbTriplet(wbAccentHex));

	const nodeDisposables = new DisposableStore();
	const cardEl = append(nodeEl, $('.ade-mission-node-card.is-whiteboard-card'));

	// Architectural Header: Icon Tile + Prominent Title & Scope Subrow + Ghost Actions
	const topRow = append(cardEl, $('.ade-mission-node-top.is-wb-top'));
	const wbIconTile = append(topRow, $('.ade-orch-wb-icon-tile', { title: wb.board_id }));
	const wbIcoEl = append(wbIconTile, $('span.ade-orch-wb-ico', { 'aria-hidden': 'true' }));
	renderAdeUiGlyph(wbIcoEl, 'whiteboard', 15);

	const wbMeta = append(topRow, $('.ade-orch-wb-head-meta'));
	const titleEl = append(wbMeta, $('.ade-mission-node-title.is-wb-title', { title: wb.name }, wb.name));
	const wbSubRow = append(wbMeta, $('.ade-orch-wb-subrow'));
	const deptChipEl = append(wbSubRow, $('span.ade-orch-wb-dept-chip', { title: deptLabel }, deptLabel));
	const metaTagEl = append(wbSubRow, $('span.ade-orch-wb-meta-tag'));
	metaTagEl.hidden = true;

	const topRightWrap = append(topRow, $('.ade-orch-top-right-wrap'));
	const colorTriggerWrapEl = append(topRightWrap, $('span.ade-node-color-trigger-slot'));
	const inspectBtnEl = append(topRightWrap, $('button.ade-orch-wb-open-btn', {
		type: 'button',
		'data-ade-card-interactive': 'true',
		'data-ade-open-wb': wb.board_id,
		title: adeBi(
			localize('adeWbOpenInspectorBtnTip', "Open whiteboard panel"),
			'打开共享白板面板',
		),
	})) as HTMLButtonElement;
	const wbOpenIcoEl = append(inspectBtnEl, $('span.ade-ui-btn-ico', { 'aria-hidden': 'true' }));
	renderAdeUiGlyph(wbOpenIcoEl, 'external-link', 13);
	nodeDisposables.add(addDisposableListener(inspectBtnEl, EventType.DBLCLICK, e => {
		e.preventDefault();
		e.stopPropagation();
	}));

	const wbWell = append(cardEl, $('.ade-mission-core-well.wb-well'));
	const bodySlotEl = append(wbWell, $('.ade-orch-wb-body-slot'));

	const foot = append(cardEl, $('.ade-orch-wb-footer'));
	const footLeft = append(foot, $('.ade-orch-wb-footer-left'));
	const storageTagEl = append(footLeft, $('span.ade-orch-wb-ptr-tag', {}, wb.storage_host || 'local'));
	const linkCountEl = append(footLeft, $('span.ade-orch-wb-links-tag'));
	linkCountEl.hidden = true;
	const footRight = append(foot, $('.ade-orch-wb-footer-right'));
	const verTagEl = append(footRight, $('span.ade-orch-wb-ver-tag', {}, wb.migration_state === 'transferring' ? 'CAS…' : `${wb.tag_categories.length} tags`));

	const dynamicDisposables = nodeDisposables.add(new DisposableStore());
	const refs: IOrchWhiteboardDomRefs = {
		kind: 'whiteboard',
		rootEl: nodeEl,
		cardEl,
		colorTriggerWrapEl,
		deptChipEl,
		inspectBtnEl,
		titleEl,
		bodySlotEl,
		storageTagEl,
		linkCountEl,
		metaTagEl,
		verTagEl,
		nodeDisposables,
		dynamicDisposables,
		whiteboard: wb,
		lastSignature: '',
	};

	// Permanent listener reading refs.whiteboard — zero listener churn on patch
	nodeDisposables.add(addDisposableListener(inspectBtnEl, EventType.CLICK, e => {
		e.stopPropagation();
		ctx.onOpenWhiteboardPopover?.(refs.whiteboard, refs.cardEl);
	}));

	patchOrchWhiteboardCardDom(refs, input, ctx);
	return refs;
}

export function patchOrchWhiteboardCardDom(
	refs: IOrchWhiteboardDomRefs,
	input: IOrchWhiteboardPatchInput,
	ctx: IOrchCardBuildContext,
): void {
	const { oNode, pos, wb, derived } = input;
	refs.whiteboard = wb;

	if (!refs.rootEl.classList.contains('dragging')) {
		applyMissionNodeTransform(refs.rootEl, pos.x, pos.y, ORCH_WHITEBOARD_CARD_WIDTH, ORCH_WHITEBOARD_CARD_HEIGHT);
	}

	const deptLabel = oNode.department || adeBi(localize('adeWbPersonalBadge', "Personal"), '个人白板');
	const linkCount = derived.wbLinkCountById.get(wb.board_id) ?? 0;
	const hostInfo = ctx.hostCatalog.resolveNodeHostAndOs(wb.storage_host || 'local');
	const storageDisplay = hostInfo.isRemote ? (hostInfo.displayHost || wb.storage_host) : adeBi('Local', '本机');
	const isZh = isAdeChineseLocale();
	const sig = JSON.stringify([
		isZh,
		wb.name,
		deptLabel,
		wb.storage_host,
		storageDisplay,
		wb.migration_state,
		wb.migration_epoch,
		wb.owner_id ?? '',
		oNode.ownerName ?? '',
		wb.tag_categories,
		wb.updated_at,
		oNode.color ?? '',
		linkCount,
	]);
	if (refs.lastSignature === sig) {
		return;
	}
	refs.lastSignature = sig;

	ctx.applyCustomNodeColor(refs.rootEl, oNode.color);
	const wbAccentHex = resolveAdeNodeColorHex(oNode.color) ?? '#a855f7';
	refs.rootEl.style.setProperty('--ade-card-accent', wbAccentHex);
	refs.rootEl.style.setProperty('--ade-card-accent-rgb', hexToRgbTriplet(wbAccentHex));
	refs.rootEl.setAttribute('data-department', deptLabel);
	refs.deptChipEl.textContent = deptLabel;
	refs.deptChipEl.title = deptLabel;
	if (refs.titleEl.firstElementChild?.tagName !== 'INPUT') {
		refs.titleEl.textContent = wb.name;
		refs.titleEl.title = `${wb.name} · ${wb.board_id}`;
	}
	refs.storageTagEl.textContent = storageDisplay;
	refs.storageTagEl.title = adeBi(
		localize('adeWbStorageHostTip', "Storage Host: {0} ({1})", storageDisplay, hostInfo.osLabel),
		'存储主机：{0}（{1}）',
		storageDisplay,
		hostInfo.osLabel,
	);
	const tagCount = wb.tag_categories.length;
	refs.verTagEl.textContent = wb.migration_state === 'transferring'
		? adeBi(localize('adeWbMigratingBadge', "Migrating…"), '搬迁中…')
		: wb.migration_state === 'failed'
			? adeBi(localize('adeWbMigFailedBadge', "Sync Err"), '同步异常')
			: adeBi(
				tagCount === 1
					? localize('adeWbSingleTagCount', "1 tag")
					: localize('adeWbMultiTagCount', "{0} tags", tagCount),
				'{0} 标签',
				tagCount,
			);

	refs.dynamicDisposables.clear();
	clearNode(refs.colorTriggerWrapEl);
	ctx.mountNodeColorTrigger(refs.colorTriggerWrapEl, oNode.id, wb.name, oNode.color, refs.dynamicDisposables);

	clearNode(refs.bodySlotEl);
	const compactCaption = adeBi(
		localize('adeWbCardTaggedHint', "Shared entries, file backups & targeted notes"),
		'共享记录、文件独立备份与定向留言',
	);
	if (wb.tag_categories.length > 0) {
		append(refs.bodySlotEl, $('.ade-orch-wb-excerpt.is-single-line', {}, compactCaption));
		const tocEl = append(refs.bodySlotEl, $('.ade-orch-wb-toc'));
		const shown = wb.tag_categories.slice(0, 3);
		for (const tag of shown) {
			const chipBtn = append(tocEl, $('button.ade-orch-wb-toc-chip', {
				type: 'button',
				'data-ade-card-interactive': 'true',
				'data-ade-wb-tag': tag,
				title: adeBi(
					localize('adeWbFilterByTagTip', "Open whiteboard filtered by tag \"{0}\"", tag),
					'打开白板并按标签「{0}」筛选',
					tag,
				),
			}, `#${tag}`)) as HTMLButtonElement;
			refs.dynamicDisposables.add(addDisposableListener(chipBtn, EventType.CLICK, e => {
				e.stopPropagation();
				ctx.onOpenWhiteboardPopover?.(refs.whiteboard, chipBtn, { initialTag: tag });
			}));
			refs.dynamicDisposables.add(addDisposableListener(chipBtn, EventType.DBLCLICK, e => {
				e.preventDefault();
				e.stopPropagation();
			}));
		}
		if (wb.tag_categories.length > 3) {
			append(tocEl, $('span.ade-orch-wb-toc-more', {
				title: wb.tag_categories.slice(3).map(t => `#${t}`).join('\n'),
			}, `+${wb.tag_categories.length - 3}`));
		}
	} else {
		append(refs.bodySlotEl, $('.ade-orch-wb-excerpt.is-single-line', {}, compactCaption));
		const emptyStrip = append(refs.bodySlotEl, $('.ade-orch-wb-empty-strip'));
		const emptyLead = append(emptyStrip, $('span.ade-orch-wb-empty-lead'));
		const emptyIco = append(emptyLead, $('span.ade-orch-wb-empty-ico', { 'aria-hidden': 'true' }));
		renderAdeUiGlyph(emptyIco, 'tag', 11);
		append(emptyLead, $('span.ade-orch-wb-empty-text', {}, adeBi(
			localize('adeWbDoubleClickHintShort', "Double-click to view or write"),
			'双击打开查看或写入记录',
		)));
		append(emptyStrip, $('span.ade-orch-wb-empty-tag', {}, adeBi(
			localize('adeWbGeneralScopeTag', "General"),
			'通用',
		)));
	}

	if (linkCount > 0) {
		refs.linkCountEl.hidden = false;
		refs.linkCountEl.textContent = adeBi(
			linkCount === 1
				? localize('adeWbSingleLinkCount', "1 link")
				: localize('adeWbMultiLinkCount', "{0} links", linkCount),
			'{0} 关联',
			linkCount,
		);
	} else {
		refs.linkCountEl.hidden = true;
	}

	if (oNode.ownerName || wb.owner_id) {
		refs.metaTagEl.hidden = false;
		refs.metaTagEl.textContent = `· ${oNode.ownerName ?? wb.owner_id ?? ''}`;
		refs.metaTagEl.title = adeBi(
			localize('adeWbOwnerMetaTip', "Owner: {0}", oNode.ownerName ?? wb.owner_id ?? ''),
			'所有者：{0}',
			oNode.ownerName ?? wb.owner_id ?? '',
		);
	} else {
		refs.metaTagEl.hidden = false;
		refs.metaTagEl.textContent = `· ${adeBi(localize('adeWbUnclaimedTag', "Custody"), '托管')}`;
	}
}

export interface IOrchStaffPatchInput {
	readonly oNode: IOrchestrationGraphNode;
	readonly pos: IMissionNodePosition;
	readonly agentNode: IAdeAgentNode | undefined;
	readonly linkedAgent: IAdeAgent | undefined;
	readonly liveChatState?: 'idle' | 'working' | 'pending';
	readonly contextUsage?: IAdeAgentContextUsage;
	readonly derived: IOrchGraphDerivedIndex;
}

export function buildOrchStaffCardDom(
	input: IOrchStaffPatchInput,
	ctx: IOrchCardBuildContext,
): IOrchStaffDomRefs {
	const { oNode, pos } = input;
	const nodeEl = append(ctx.nodesLayerEl, $('.ade-mission-node.kind-staff', {
		'data-node-id': oNode.id,
		'data-node-kind': 'staff',
		...(oNode.department ? { 'data-department': oNode.department } : {}),
	}));
	nodeEl.style.left = '0px';
	nodeEl.style.top = '0px';
	applyMissionNodeTransform(nodeEl, pos.x, pos.y, ORCH_STAFF_CARD_WIDTH, ORCH_STAFF_CARD_HEIGHT);

	const nodeDisposables = new DisposableStore();
	const cardEl = append(nodeEl, $('.ade-mission-node-card.is-staff-card'));

	// Zone 1: Flagship Chassis Header (State Dot + Tier Pill on left; Dept Pill + Quiet Ghost Actions on right)
	const topRow = append(cardEl, $('.ade-mission-node-top.is-staff-top'));
	const idWrapEl = append(topRow, $('.ade-mission-node-id-wrap'));
	const stateDotEl = append(idWrapEl, $('span.ade-mission-state-dot', { 'aria-hidden': 'true' }));
	const rankPillEl = append(idWrapEl, $('span.ade-mission-rank-pill'));

	const topRightWrap = append(topRow, $('.ade-orch-top-right-wrap'));
	const topRightEl = append(topRightWrap, $('.ade-mission-top-pills'));
	const colorTriggerWrapEl = append(topRightWrap, $('span.ade-node-color-trigger-slot'));
	const editBtnEl = append(topRightWrap, $('button.ade-orch-card-edit-btn', {
		type: 'button',
		'data-ade-card-interactive': 'true',
		'data-ade-orch-role-bar': oNode.id,
		title: adeBi(
			localize('adeStaffEditProfileBtnTip', "Edit employee profile & duties"),
			'编辑员工姓名、职责与部门配置',
		),
	})) as HTMLButtonElement;
	const editIcoEl = append(editBtnEl, $('span.ade-ui-btn-ico', { 'aria-hidden': 'true' }));
	renderAdeUiGlyph(editIcoEl, 'sliders', 12);

	// Zone 2: Dark Recessed Inner Core Well (Shimmer + LLM Badge + Title + Model/Effort + Role + Live Feed + Inline Composer)
	const coreWellEl = append(cardEl, $('.ade-mission-core-well'));
	const workingShimmerEl = append(coreWellEl, $('.ade-card-working-shimmer', { 'aria-hidden': 'true' }));
	const coreHeadEl = append(coreWellEl, $('.ade-mission-core-head'));
	const coreIconTileEl = append(coreHeadEl, $('.ade-mission-core-icon-well'));
	const coreLlmGlyphEl = append(coreIconTileEl, $('span.ade-mission-llm-icon', { 'aria-hidden': 'true' }));

	const coreMeta = append(coreHeadEl, $('.ade-mission-core-meta'));
	const coreTitleRow = append(coreMeta, $('.ade-mission-core-title-row'));
	const titleEl = append(coreTitleRow, $('.ade-mission-node-title', { title: oNode.label }, oNode.label));

	const modelRowEl = append(coreMeta, $('.ade-mission-core-model-row'));
	const modelPillEl = append(modelRowEl, $('button.ade-mission-model-pill.is-editable', {
		type: 'button',
		'data-ade-card-interactive': 'true',
	})) as HTMLButtonElement;
	const modelNameEl = append(modelPillEl, $('span.ade-mission-model-name'));
	const modelCaretEl = append(modelPillEl, $('span.ade-mission-pill-caret', { 'aria-hidden': 'true' }));
	renderAdeUiGlyph(modelCaretEl, 'chevron-down', 9);

	const thinkingTagEl = append(modelRowEl, $('button.ade-mission-thinking-tag.is-editable', {
		type: 'button',
		'data-ade-card-interactive': 'true',
	})) as HTMLButtonElement;
	const thinkingDotEl = append(thinkingTagEl, $('span.ade-mission-thinking-dot', { 'aria-hidden': 'true' }));
	const thinkingLabelEl = append(thinkingTagEl, $('span.ade-mission-thinking-label'));
	const thinkingCaretEl = append(thinkingTagEl, $('span.ade-mission-pill-caret', { 'aria-hidden': 'true' }));
	renderAdeUiGlyph(thinkingCaretEl, 'chevron-down', 9);

	const contextSummaryEl = append(coreWellEl, $('.ade-mission-core-context'));

	// Live Status & Real-Time Output Feed (single-click selects card, double-click opens full session)
	const liveFeedEl = append(coreWellEl, $('.ade-card-live-feed', {
		'data-ade-live-feed': oNode.id,
	}));
	const statusStripEl = append(liveFeedEl, $('.ade-mission-node-status-strip', {
		'data-ade-status-strip': oNode.id,
	}));
	const statusIcoEl = append(statusStripEl, $('span.ade-mission-node-prompt-ico', { 'aria-hidden': 'true' }));
	renderAdeUiGlyph(statusIcoEl, 'status-standby', 11);
	const statusPreviewEl = append(statusStripEl, $('span.ade-mission-node-prompt-preview'));
	const statusTagEl = append(statusStripEl, $('span.ade-mission-node-prompt-tag'));
	const liveOutputEl = append(liveFeedEl, $('.ade-card-live-output', {
		'data-ade-live-output': oNode.id,
	}));

	// Direct In-Card Chat Composer (type & chat right on the canvas without opening a separate session tab)
	const inlineComposerEl = append(coreWellEl, $('.ade-card-inline-composer', {
		'data-ade-card-interactive': 'true',
		'data-ade-inline-composer': oNode.id,
	}));
	const inlineInputEl = append(inlineComposerEl, $('input.ade-card-inline-input', {
		type: 'text',
		'data-ade-card-interactive': 'true',
		'data-ade-inline-chat-input': oNode.id,
		autocomplete: 'off',
		spellcheck: 'false',
		'aria-label': adeBi(
			localize('adeStaffInlineChatInputAria', "Message {0} directly on canvas", oNode.label),
			'直接在画布上与 {0} 对话',
			oNode.label,
		),
	})) as HTMLInputElement;
	const inlineSendBtnEl = append(inlineComposerEl, $('button.ade-card-inline-send', {
		type: 'button',
		'data-ade-card-interactive': 'true',
		'data-ade-inline-chat-send': oNode.id,
		title: adeBi(
			localize('adeStaffInlineSendTip', "Send message (Enter)"),
			'发送消息 (Enter)',
		),
	})) as HTMLButtonElement;
	const inlineSendIcoEl = append(inlineSendBtnEl, $('span.ade-ui-btn-ico', { 'aria-hidden': 'true' }));
	renderAdeUiGlyph(inlineSendIcoEl, 'send', 11);

	const inlineStopBtnEl = append(inlineComposerEl, $('button.ade-card-inline-stop', {
		type: 'button',
		'data-ade-card-interactive': 'true',
		'data-ade-inline-chat-stop': oNode.id,
		title: adeBi(
			localize('adeStaffInlineStopTip', "Stop current response"),
			'停止当前执行',
		),
	})) as HTMLButtonElement;
	const inlineStopIcoEl = append(inlineStopBtnEl, $('span.ade-ui-btn-ico', { 'aria-hidden': 'true' }));
	renderAdeUiGlyph(inlineStopIcoEl, 'stop', 10);
	inlineStopBtnEl.hidden = true;

	// Zone 3: Single Sleek Telemetry Strip BELOW Inner Core Well (scaleX bar + compact monospace metrics)
	const ctxRowEl = append(cardEl, $('.ade-mission-ctx-row', {
		'data-ade-ctx-meter': oNode.id,
	}));
	const ctxLabelEl = append(ctxRowEl, $('span.ade-mission-ctx-label', {}, adeBi('Context', '上下文')));
	const ctxTrackEl = append(ctxRowEl, $('.ade-mission-ctx-track'));
	const ctxFillEl = append(ctxTrackEl, $('.ade-mission-ctx-fill'));
	const ctxStatsEl = append(ctxRowEl, $('span.ade-mission-ctx-stats'));
	const ctxTokensEl = append(ctxStatsEl, $('span.ade-mission-ctx-tokens'));
	const finopsTelemetryEl = append(ctxStatsEl, $('span.ade-mission-finops-telemetry', {
		'data-ade-finops-telemetry': oNode.id,
	}));
	finopsTelemetryEl.hidden = true;
	const finopsCacheEl = append(finopsTelemetryEl, $('span.ade-finops-cache'));
	finopsCacheEl.hidden = true;
	const finopsCostEl = append(finopsTelemetryEl, $('span.ade-finops-cost', {
		'data-ade-usd-cost-badge': oNode.id,
	}));
	const finopsDollarIcoEl = append(finopsCostEl, $('span.ade-finops-dollar-ico', { 'aria-hidden': 'true' }));
	renderAdeUiGlyph(finopsDollarIcoEl, 'dollar', 10.5);
	const finopsCostTextEl = append(finopsCostEl, $('span.ade-finops-cost-text'));
	finopsCostEl.hidden = true;
	const ctxPctEl = append(ctxStatsEl, $('span.ade-mission-ctx-pct'));

	// Zone 4: Clean Footer Row (Engine Pill on left + OS/Host Pill on right)
	const footer = append(cardEl, $('.ade-mission-node-footer'));
	const engineBadgeEl = append(footer, $('button.ade-mission-engine-pill.is-editable', {
		type: 'button',
		'data-ade-card-interactive': 'true',
	})) as HTMLButtonElement;
	const engineIconEl = append(engineBadgeEl, $('span.ade-mission-engine-icon', { 'aria-hidden': 'true' }));
	const engineNameEl = append(engineBadgeEl, $('span.ade-mission-engine-name'));
	const engineCaretEl = append(engineBadgeEl, $('span.ade-mission-pill-caret', { 'aria-hidden': 'true' }));
	renderAdeUiGlyph(engineCaretEl, 'chevron-down', 9);

	const hostPillEl = append(footer, $('button.ade-mission-host-pill.is-editable', {
		type: 'button',
		'data-ade-card-interactive': 'true',
	})) as HTMLButtonElement;
	const hostOsIconEl = append(hostPillEl, $('span.ade-mission-os-icon', { 'aria-hidden': 'true' }));
	const hostNameEl = append(hostPillEl, $('span.ade-mission-host-name'));
	const hostCaretEl = append(hostPillEl, $('span.ade-mission-pill-caret', { 'aria-hidden': 'true' }));
	renderAdeUiGlyph(hostCaretEl, 'chevron-down', 9);

	const interactiveButtons: readonly HTMLElement[] = [
		editBtnEl,
		modelPillEl,
		thinkingTagEl,
		engineBadgeEl,
		hostPillEl,
		inlineSendBtnEl,
		inlineStopBtnEl,
	];
	for (const btn of interactiveButtons) {
		nodeDisposables.add(addDisposableListener(btn, EventType.DBLCLICK, e => {
			e.preventDefault();
			e.stopPropagation();
		}));
	}

	const deptDisposables = nodeDisposables.add(new DisposableStore());
	const colorDisposables = nodeDisposables.add(new DisposableStore());
	const dynamicDisposables = nodeDisposables.add(new DisposableStore());
	const latestState: IOrchStaffLatestState = {
		oNode,
		linkedAgent: input.linkedAgent,
		engineId: 'aexus-claude',
		rawEngine: 'claude',
		resolvedModel: 'claude-sonnet-4-5',
		resolvedThinking: 'medium',
		rawHost: 'local',
	};
	const refs: IOrchStaffDomRefs = {
		kind: 'staff',
		rootEl: nodeEl,
		cardEl,
		stateDotEl,
		rankPillEl,
		colorTriggerWrapEl,
		topRightEl,
		nodeDisposables,
		deptDisposables,
		colorDisposables,
		editBtnEl,
		workingShimmerEl,
		coreIconTileEl,
		coreLlmGlyphEl,
		titleEl,
		modelRowEl,
		modelPillEl,
		modelNameEl,
		thinkingTagEl,
		thinkingDotEl,
		thinkingLabelEl,
		contextSummaryEl,
		liveFeedEl,
		statusStripEl,
		statusIcoEl,
		statusPreviewEl,
		statusTagEl,
		liveOutputEl,
		inlineComposerEl,
		inlineInputEl,
		inlineSendBtnEl,
		inlineStopBtnEl,
		ctxRowEl,
		ctxLabelEl,
		ctxFillEl,
		ctxTokensEl,
		ctxPctEl,
		engineBadgeEl,
		engineIconEl,
		engineNameEl,
		finopsTelemetryEl,
		finopsCacheEl,
		finopsCostEl,
		finopsDollarIcoEl,
		finopsCostTextEl,
		hostPillEl,
		hostOsIconEl,
		hostNameEl,
		dynamicDisposables,
		latestState,
		agentNode: input.agentNode,
		linkedAgent: input.linkedAgent,
		heldTickets: [],
		engineId: 'aexus-claude',
		rawEngine: 'claude',
		resolvedModel: 'claude-sonnet-4-5',
		sessionStarted: false,
		canSwitchEngine: true,
		canSwitchModel: true,
		canSwitchHost: true,
		hostAlias: 'local',
		displayHost: 'Local',
		osKind: 'macos',
		osLabel: 'macOS',
		lastOsSlug: '',
		isRemoteHost: false,
		nodeState: 'idle',
		optimisticPrompt: undefined,
		optimisticWorkingUntil: 0,
		lastHeaderSig: '',
		lastModelSig: '',
		lastRuntimeSig: '',
		lastLiveFeedSig: '',
		lastContextSig: '',
		lastColorSig: '',
	};

	const submitInlinePrompt = (): void => {
		const prompt = refs.inlineInputEl.value.trim();
		if (!prompt) {
			refs.inlineInputEl.focus();
			return;
		}
		refs.inlineInputEl.value = '';
		refs.inlineSendBtnEl.classList.remove('has-draft');
		refs.optimisticPrompt = prompt;
		refs.optimisticWorkingUntil = Date.now() + 8_000;
		renderStaffLiveFeedAndWorkingState(refs, 'working', undefined);
		ctx.onSendInlinePrompt?.(refs.latestState.oNode.id, prompt);
	};

	// Isolate inline chat composer events so typing/clicking/double-clicking never drags or opens the card
	nodeDisposables.add(addDisposableListener(inlineComposerEl, EventType.POINTER_DOWN, e => {
		e.stopPropagation();
	}));
	nodeDisposables.add(addDisposableListener(inlineComposerEl, EventType.MOUSE_DOWN, e => {
		e.stopPropagation();
	}));
	nodeDisposables.add(addDisposableListener(inlineComposerEl, EventType.DBLCLICK, e => {
		e.stopPropagation();
	}));
	nodeDisposables.add(addDisposableListener(inlineComposerEl, EventType.CLICK, (e: MouseEvent) => {
		e.stopPropagation();
		const target = e.target instanceof Element ? e.target : null;
		if (!target?.closest('button')) {
			refs.inlineInputEl.focus();
		}
	}));
	nodeDisposables.add(addDisposableListener(inlineInputEl, EventType.FOCUS, () => {
		refs.cardEl.classList.add('is-composer-focused');
		ctx.onInlineInputFocusChange?.(true);
	}));
	nodeDisposables.add(addDisposableListener(inlineInputEl, EventType.BLUR, () => {
		refs.cardEl.classList.remove('is-composer-focused');
		ctx.onInlineInputFocusChange?.(false);
	}));
	nodeDisposables.add(addDisposableListener(inlineInputEl, EventType.INPUT, () => {
		refs.inlineSendBtnEl.classList.toggle('has-draft', Boolean(refs.inlineInputEl.value.trim()));
	}));
	nodeDisposables.add(addDisposableListener(inlineInputEl, EventType.KEY_DOWN, (e: KeyboardEvent) => {
		e.stopPropagation();
		if (e.key === 'Escape') {
			e.preventDefault();
			refs.inlineInputEl.blur();
			return;
		}
		if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
			e.preventDefault();
			submitInlinePrompt();
		}
	}));
	nodeDisposables.add(addDisposableListener(inlineSendBtnEl, EventType.CLICK, (e: MouseEvent) => {
		e.preventDefault();
		e.stopPropagation();
		submitInlinePrompt();
	}));
	nodeDisposables.add(addDisposableListener(inlineStopBtnEl, EventType.CLICK, (e: MouseEvent) => {
		e.preventDefault();
		e.stopPropagation();
		refs.optimisticWorkingUntil = 0;
		ctx.onCancelInlinePrompt?.(refs.latestState.oNode.id);
	}));
	nodeDisposables.add(addDisposableListener(liveOutputEl, EventType.WHEEL, (e: WheelEvent) => {
		if (!e.ctrlKey && !e.metaKey && liveOutputEl.scrollHeight > liveOutputEl.clientHeight + 1) {
			e.stopPropagation();
		}
	}, { passive: true }));

	// Bind permanent button listeners ONCE reading refs.latestState (zero listener churn on idle <-> working)
	nodeDisposables.add(addDisposableListener(editBtnEl, EventType.CLICK, e => {
		e.stopPropagation();
		ctx.onOpenStaffEditPopover?.(refs.latestState.oNode, refs.editBtnEl);
	}));
	nodeDisposables.add(addDisposableListener(modelPillEl, EventType.CLICK, e => {
		e.stopPropagation();
		const st = refs.latestState;
		ctx.onOpenModelPopover(st.oNode.id, st.linkedAgent, st.engineId, refs.modelPillEl, {
			currentModel: st.resolvedModel,
			currentThinking: st.resolvedThinking,
			hostAlias: st.rawHost,
		});
	}));
	nodeDisposables.add(addDisposableListener(thinkingTagEl, EventType.CLICK, e => {
		e.stopPropagation();
		const st = refs.latestState;
		if (ctx.onOpenEffortPopover) {
			ctx.onOpenEffortPopover(st.oNode.id, st.linkedAgent, st.engineId, refs.thinkingTagEl, {
				currentModel: st.resolvedModel,
				currentThinking: st.resolvedThinking,
				hostAlias: st.rawHost,
			});
		} else {
			ctx.onOpenModelPopover(st.oNode.id, st.linkedAgent, st.engineId, refs.thinkingTagEl, {
				currentModel: st.resolvedModel,
				currentThinking: st.resolvedThinking,
				hostAlias: st.rawHost,
			});
		}
	}));
	nodeDisposables.add(addDisposableListener(engineBadgeEl, EventType.CLICK, e => {
		e.stopPropagation();
		const st = refs.latestState;
		ctx.onOpenEnginePopover(st.oNode.id, st.linkedAgent, st.engineId, refs.engineBadgeEl, {
			staffLabel: st.oNode.label,
			hostAlias: st.rawHost,
			currentModel: st.resolvedModel,
			currentThinking: st.resolvedThinking,
		});
	}));
	nodeDisposables.add(addDisposableListener(hostPillEl, EventType.CLICK, e => {
		e.stopPropagation();
		const st = refs.latestState;
		ctx.onOpenHostPopover?.(st.oNode.id, st.linkedAgent, st.rawHost, refs.hostPillEl, {
			staffLabel: st.oNode.label,
			currentEngine: st.rawEngine,
			currentModel: st.resolvedModel,
			currentThinking: st.resolvedThinking,
		});
	}));

	patchOrchStaffCardDom(refs, input, ctx);
	return refs;
}

export function clearOrchStaffOptimisticWorking(
	refs: IOrchStaffDomRefs,
	liveChatState?: 'idle' | 'working' | 'pending',
	contextUsage?: IAdeAgentContextUsage,
): void {
	refs.optimisticWorkingUntil = 0;
	refs.optimisticPrompt = undefined;
	renderStaffLiveFeedAndWorkingState(refs, liveChatState, contextUsage);
}

export function patchOrchStaffContextMeterOnly(
	refs: IOrchStaffDomRefs,
	liveChatState: 'idle' | 'working' | 'pending' | undefined,
	contextUsage: IAdeAgentContextUsage | undefined,
	ctx: IOrchCardBuildContext,
): void {
	renderStaffContextUsageMeter(
		refs,
		refs.resolvedModel,
		refs.rawEngine,
		refs.sessionStarted,
		liveChatState,
		contextUsage,
		ctx,
	);
	renderStaffLiveFeedAndWorkingState(refs, liveChatState, contextUsage);
}

function renderStaffContextUsageMeter(
	refs: IOrchStaffDomRefs,
	resolvedModel: string,
	rawEngine: string,
	sessionStarted: boolean,
	liveChatState: 'idle' | 'working' | 'pending' | undefined,
	contextUsage: IAdeAgentContextUsage | undefined,
	ctx: IOrchCardBuildContext,
): void {
	const overrides = ctx.hostCatalog.getModelCategoryOverrides();
	const usage = contextUsage ?? buildContextUsageSnapshot({
		usedTokens: 0,
		model: resolvedModel,
		engine: rawEngine,
		overrides,
		isStreaming: liveChatState === 'working',
	});
	const windowTokens = usage.contextWindowTokens > 0
		? usage.contextWindowTokens
		: resolveModelContextWindowTokens(resolvedModel, normalizeAdeShortEngineId(rawEngine), overrides);

	const isZh = isAdeChineseLocale();
	const reasoningEffort = refs.latestState.resolvedThinking;
	const projectIdForBilling = refs.agentNode?.project_id ?? refs.linkedAgent?.projectId;
	const sessionResourceForBilling = refs.agentNode?.session_resource ?? refs.linkedAgent?.session?.resource?.toString();
	const sessionBilling = getAdeAgentBilling(projectIdForBilling, refs.latestState.oNode.id, sessionResourceForBilling);
	const contextSig = JSON.stringify([
		isZh,
		resolvedModel,
		reasoningEffort,
		usage.usedTokens,
		windowTokens,
		usage.percent,
		usage.severity,
		usage.isEstimated,
		usage.isStreaming,
		usage.inputTokens ?? -1,
		usage.outputTokens ?? -1,
		usage.cacheReadTokens ?? -1,
		sessionBilling?.totalCostUsd ?? -1,
		sessionBilling?.recognized ?? -1,
		sessionBilling?.isLocalFree ?? -1,
		sessionBilling?.updatedAt ?? -1,
		sessionStarted,
	]);
	if (refs.lastContextSig === contextSig) {
		return;
	}
	refs.lastContextSig = contextSig;

	const isUnused = !sessionStarted || usage.usedTokens <= 0;
	const fillRatio = isUnused ? 0 : Math.max(0.02, Math.min(1, usage.ratio));
	const usedCompact = usage.isEstimated && usage.usedTokens > 0
		? `~${formatCompactContextTokens(usage.usedTokens)}`
		: formatCompactContextTokens(usage.usedTokens);
	const winCompact = formatCompactContextTokens(windowTokens);

	refs.ctxRowEl.className = `ade-mission-ctx-row severity-${usage.severity}${isUnused ? ' is-unused' : ''}${usage.isStreaming ? ' is-streaming' : ''}`;
	refs.ctxRowEl.setAttribute('data-ctx-used', String(usage.usedTokens));
	refs.ctxRowEl.setAttribute('data-ctx-window', String(windowTokens));
	refs.ctxRowEl.setAttribute('data-ctx-pct', String(usage.percent));
	refs.ctxRowEl.setAttribute('data-ctx-severity', usage.severity);

	refs.ctxLabelEl.textContent = adeBi('Context', '上下文');
	refs.ctxFillEl.style.setProperty('--ade-ctx-ratio', fillRatio.toFixed(4));
	refs.ctxTokensEl.textContent = `${usedCompact}/${winCompact}`;
	refs.ctxPctEl.textContent = `${isUnused ? 0 : usage.percent}%`;

	// Compact FinOps cache & USD billing telemetry directly beside Context (`[DollarIcon] $0.72` or `无法识别该模型`)
	const inputTokens = Math.max(0, usage.inputTokens ?? sessionBilling?.totalInputTokens ?? 0);
	const outputTokens = Math.max(0, usage.outputTokens ?? sessionBilling?.totalOutputTokens ?? 0);
	const cacheReadTokens = Math.max(0, usage.cacheReadTokens ?? sessionBilling?.totalCacheReadTokens ?? 0);
	const hasExplicitModel = Boolean(resolvedModel && resolvedModel.trim());
	if (sessionBilling || !isUnused || (sessionStarted && hasExplicitModel)) {
		const est = estimateTokenCostUsd({
			inputTokens: inputTokens > 0 ? inputTokens : usage.usedTokens,
			outputTokens,
			cacheReadTokens,
			totalTokens: usage.usedTokens,
			model: resolvedModel,
			engineId: normalizeAdeShortEngineId(rawEngine),
			reasoningEffort,
			overrides,
		});
		const isUnrecognized = sessionBilling
			? (!sessionBilling.recognized && hasExplicitModel)
			: (!est.recognized && hasExplicitModel);
		const effectiveCostUsd = sessionBilling ? sessionBilling.totalCostUsd : est.costUsd;
		const isLocalFree = sessionBilling ? sessionBilling.isLocalFree : est.isLocalFree;
		const cacheDenom = inputTokens + cacheReadTokens;
		const cachePct = (!isUnused || Boolean(sessionBilling)) && cacheReadTokens > 0 && cacheDenom > 0
			? Math.min(100, Math.round((cacheReadTokens / cacheDenom) * 100))
			: 0;
		const costLabel = isUnrecognized
			? formatFinOpsCostOrUnrecognized(est, { compact: true })
			: isLocalFree
				? 'Free'
				: (sessionBilling || !isUnused
					? formatFinOpsUsd(effectiveCostUsd, { compact: true })
					: '$0.00');
		const cacheLabel = cachePct > 0 ? `Cache ${cachePct}%` : '';
		if (costLabel || cacheLabel) {
			refs.finopsTelemetryEl.hidden = false;
			refs.finopsTelemetryEl.classList.toggle('is-unrecognized', isUnrecognized);
			if (cacheLabel) {
				refs.finopsCacheEl.hidden = false;
				refs.finopsCacheEl.textContent = cacheLabel;
			} else {
				refs.finopsCacheEl.hidden = true;
				refs.finopsCacheEl.textContent = '';
			}
			if (costLabel) {
				refs.finopsCostEl.hidden = false;
				refs.finopsCostTextEl.textContent = costLabel;
				refs.finopsCostEl.classList.toggle('is-unrecognized', isUnrecognized);
				refs.finopsCostEl.classList.toggle('has-cost', !isUnrecognized && !isLocalFree && effectiveCostUsd > 0);
				refs.finopsCostEl.style.color = isUnrecognized ? 'var(--vscode-charts-yellow, #d97706)' : '';
			} else {
				refs.finopsCostEl.hidden = true;
				refs.finopsCostTextEl.textContent = '';
				refs.finopsCostEl.classList.remove('is-unrecognized', 'has-cost');
				refs.finopsCostEl.style.color = '';
			}
			if (isUnrecognized) {
				const rawModelLabel = sessionBilling?.unrecognizedModel ?? est.unrecognizedModel ?? resolvedModel;
				refs.finopsTelemetryEl.setAttribute('data-ade-finops-unrecognized', 'true');
				refs.finopsTelemetryEl.setAttribute('data-ade-finops-model', rawModelLabel);
				refs.finopsTelemetryEl.removeAttribute('data-ade-finops-cost');
				refs.finopsTelemetryEl.setAttribute('data-ade-finops-cache-pct', String(cachePct));
				refs.finopsTelemetryEl.title = adeBi(
					`Unrecognized model: ${rawModelLabel}\nExtend pricing rules in adeModelPricing.ts or configure aexus.ade.finOps.modelPricingOverrides in settings.`,
					`无法识别该模型：${rawModelLabel}\n可在 adeModelPricing.ts 中补充正则规则，或在设置中配置 aexus.ade.finOps.modelPricingOverrides。`,
				);
			} else {
				const tipParts = [cacheLabel, `USD ${costLabel}`].filter(Boolean);
				refs.finopsTelemetryEl.removeAttribute('data-ade-finops-unrecognized');
				refs.finopsTelemetryEl.removeAttribute('data-ade-finops-model');
				refs.finopsTelemetryEl.setAttribute('data-ade-finops-cost', effectiveCostUsd.toFixed(4));
				refs.finopsTelemetryEl.setAttribute('data-ade-finops-cache-pct', String(cachePct));
				refs.finopsTelemetryEl.title = `${tipParts.join(' · ')} (${resolvedModel})`;
			}
		} else {
			refs.finopsTelemetryEl.hidden = true;
			refs.finopsTelemetryEl.classList.remove('is-unrecognized');
			refs.finopsCacheEl.hidden = true;
			refs.finopsCacheEl.textContent = '';
			refs.finopsCostEl.hidden = true;
			refs.finopsCostTextEl.textContent = '';
			refs.finopsCostEl.classList.remove('is-unrecognized', 'has-cost');
			refs.finopsCostEl.style.color = '';
			refs.finopsTelemetryEl.removeAttribute('data-ade-finops-cost');
			refs.finopsTelemetryEl.removeAttribute('data-ade-finops-cache-pct');
			refs.finopsTelemetryEl.removeAttribute('data-ade-finops-unrecognized');
			refs.finopsTelemetryEl.removeAttribute('data-ade-finops-model');
		}
	} else {
		refs.finopsTelemetryEl.hidden = true;
		refs.finopsTelemetryEl.classList.remove('is-unrecognized');
		refs.finopsCacheEl.hidden = true;
		refs.finopsCacheEl.textContent = '';
		refs.finopsCostEl.hidden = true;
		refs.finopsCostTextEl.textContent = '';
		refs.finopsCostEl.classList.remove('is-unrecognized', 'has-cost');
		refs.finopsCostEl.style.color = '';
		refs.finopsTelemetryEl.removeAttribute('data-ade-finops-cost');
		refs.finopsTelemetryEl.removeAttribute('data-ade-finops-cache-pct');
		refs.finopsTelemetryEl.removeAttribute('data-ade-finops-unrecognized');
		refs.finopsTelemetryEl.removeAttribute('data-ade-finops-model');
	}

	const breakdownParts: string[] = [];
	if (typeof usage.inputTokens === 'number' && usage.inputTokens > 0) {
		breakdownParts.push(`${adeBi('Input', '输入')}: ${usage.inputTokens.toLocaleString()}`);
	}
	if (typeof usage.cacheReadTokens === 'number' && usage.cacheReadTokens > 0) {
		breakdownParts.push(`${adeBi('Cache', '缓存命中')}: ${usage.cacheReadTokens.toLocaleString()}`);
	}
	if (typeof usage.outputTokens === 'number' && usage.outputTokens > 0) {
		breakdownParts.push(`${adeBi('Output', '输出')}: ${usage.outputTokens.toLocaleString()}`);
	}
	const detailLine = breakdownParts.length > 0
		? `\n${breakdownParts.join(' · ')}`
		: (usage.isEstimated && usage.usedTokens > 0
			? `\n${adeBi(localize('adeCtxEstimatedNote', "Estimated from active session transcript"), '基于当前会话消息实时估算')}`
			: (!sessionStarted
				? `\n${adeBi(localize('adeCtxUnstartedNote', "Session not started yet — double-click card to begin"), '会话尚未启动 — 双击卡片开始对话')}`
				: ''));

	refs.ctxRowEl.title = adeBi(
		localize(
			'adeCtxUsageFullTooltip',
			"Context Window: {0} / {1} tokens ({2}%){3}",
			usage.usedTokens.toLocaleString(),
			windowTokens.toLocaleString(),
			isUnused ? 0 : usage.percent,
			detailLine,
		),
		'会话上下文用量：{0} / {1} tokens（{2}%）{3}',
		usage.usedTokens.toLocaleString(),
		windowTokens.toLocaleString(),
		isUnused ? 0 : usage.percent,
		detailLine,
	);
}

export function patchOrchStaffCardDom(
	refs: IOrchStaffDomRefs,
	input: IOrchStaffPatchInput,
	ctx: IOrchCardBuildContext,
): void {
	const { oNode, pos, agentNode, linkedAgent, liveChatState, contextUsage, derived } = input;

	if (!refs.rootEl.classList.contains('dragging')) {
		applyMissionNodeTransform(refs.rootEl, pos.x, pos.y, ORCH_STAFF_CARD_WIDTH, ORCH_STAFF_CARD_HEIGHT);
	}

	const rawHost = agentNode?.host ?? oNode.host ?? 'local';
	const hostInfo = ctx.hostCatalog.resolveNodeHostAndOs(rawHost, linkedAgent);
	const levelNum = Math.max(1, Math.floor(agentNode?.level ?? oNode.tier ?? 1));
	const levelLabel = formatLevelLabel(levelNum);
	const isTopRole = Boolean(agentNode?.is_top_role ?? oNode.isTopRole ?? (levelNum === 1 && !oNode.parentId));
	const sessionStarted = Boolean(agentNode?.session_started ?? oNode.sessionStarted);
	const heldTickets = derived.heldTicketsByAgent.get(oNode.id) ?? [];

	refs.agentNode = agentNode;
	refs.linkedAgent = linkedAgent;
	refs.heldTickets = heldTickets;
	refs.sessionStarted = sessionStarted;
	refs.hostAlias = hostInfo.hostKey;
	refs.displayHost = hostInfo.displayHost;
	refs.osKind = hostInfo.osKind;
	refs.osLabel = hostInfo.osLabel;
	refs.isRemoteHost = hostInfo.isRemote;

	const osSlug = sanitizeCssSlug(hostInfo.osKind);
	refs.rootEl.setAttribute('data-node-tier', String(levelNum));
	refs.rootEl.setAttribute('data-node-level', levelLabel);
	refs.rootEl.setAttribute('data-node-os', hostInfo.osKind);
	refs.rootEl.setAttribute('data-node-host', rawHost);
	refs.rootEl.setAttribute('data-session-started', String(sessionStarted));
	if (oNode.department) {
		refs.rootEl.setAttribute('data-department', oNode.department);
	} else {
		refs.rootEl.removeAttribute('data-department');
	}
	refs.rootEl.classList.toggle('is-remote-host', hostInfo.isRemote);
	refs.rootEl.classList.toggle('is-local-host', !hostInfo.isRemote);
	if (refs.lastOsSlug !== osSlug) {
		if (refs.lastOsSlug) {
			refs.rootEl.classList.remove(`os-${refs.lastOsSlug}`);
		}
		refs.rootEl.classList.add(`os-${osSlug}`);
		refs.lastOsSlug = osSlug;
	}

	if (refs.titleEl.firstElementChild?.tagName !== 'INPUT') {
		if (refs.titleEl.textContent !== oNode.label) {
			refs.titleEl.textContent = oNode.label;
		}
		const fullTitleTip = `${oNode.label} (${oNode.id})`;
		if (refs.titleEl.title !== fullTitleTip) {
			refs.titleEl.title = fullTitleTip;
		}
	}

	const rawEngine = agentNode?.engine ?? oNode.engineId ?? 'claude';
	const engineId = toPrefixedAdeEngineId(rawEngine);
	const engineName = ctx.hostCatalog.getEngineDisplayName(engineId);
	const engineIcon = ctx.hostCatalog.getEngineIcon(engineId);
	const resolvedModel = agentNode?.model || oNode.model || MISSION_ENGINE_DEFAULT_MODELS[engineId] || 'claude-sonnet-4-5';
	const llmProvider = resolveEffectiveAdeLlmProvider(resolvedModel, engineId, ctx.hostCatalog.getModelCategoryOverrides());
	const llmProviderLabel = ADE_LLM_PROVIDER_LABELS[llmProvider];
	const rawThinking = (agentNode?.effort || oNode.thinking || 'medium').trim();
	const supportedEfforts = ctx.hostCatalog.getSupportedEffortsForModel(rawHost, rawEngine, resolvedModel);
	const isFixedEffortProfile = supportedEfforts.length === 0;
	const effectiveThinking = isFixedEffortProfile
		? 'auto'
		: clampEffortForModel(rawThinking, supportedEfforts);
	const wasClampedFromUnsupported = !isFixedEffortProfile
		&& Boolean(rawThinking)
		&& !supportedEfforts.some(e => e.toLowerCase() === rawThinking.toLowerCase());

	refs.rawEngine = rawEngine;
	refs.engineId = engineId;
	refs.resolvedModel = resolvedModel;
	refs.canSwitchModel = true;
	refs.canSwitchEngine = true;
	refs.canSwitchHost = true;
	refs.latestState.oNode = oNode;
	refs.latestState.linkedAgent = linkedAgent;
	refs.latestState.engineId = engineId;
	refs.latestState.rawEngine = rawEngine;
	refs.latestState.resolvedModel = resolvedModel;
	refs.latestState.resolvedThinking = isFixedEffortProfile ? '' : effectiveThinking;
	refs.latestState.rawHost = rawHost;

	// Update live context window meter independently so streaming deltas stay O(1)
	renderStaffContextUsageMeter(refs, resolvedModel, rawEngine, sessionStarted, liveChatState, contextUsage, ctx);

	const isZh = isAdeChineseLocale();
	const clampedTier = Math.max(1, Math.min(4, levelNum));
	const roleSummaryForAccent = (agentNode?.role_summary ?? oNode.roleSummary ?? '').trim();
	const headerSig = JSON.stringify([isZh, levelNum, isTopRole, oNode.department ?? '', oNode.departmentId ?? '', oNode.color ?? '', oNode.label, roleSummaryForAccent]);
	if (refs.lastHeaderSig !== headerSig) {
		refs.lastHeaderSig = headerSig;
		ctx.applyCustomNodeColor(refs.rootEl, oNode.color);
		const cardAccent = resolveAdeAutoCardAccent({
			customColor: oNode.color,
			isTopRole,
			level: levelNum,
			agentId: oNode.id,
			departmentId: oNode.departmentId,
			department: oNode.department,
			roleLabel: oNode.label,
			roleSummary: roleSummaryForAccent,
		});
		refs.rootEl.style.setProperty('--ade-card-accent', cardAccent.hex);
		refs.rootEl.style.setProperty('--ade-card-accent-rgb', cardAccent.rgb);
		refs.rootEl.setAttribute('data-card-palette', cardAccent.paletteId);
		refs.rankPillEl.className = `ade-mission-rank-pill tier-${clampedTier}${isTopRole ? ' is-top-role' : ''}`;
		refs.rankPillEl.textContent = isTopRole
			? `${levelLabel} · ${adeBi('Lead', '主管')}`
			: levelLabel;
		refs.rankPillEl.title = isTopRole
			? `${adeBi(localize('adeTopRoleLevelTip', "{0} · Sole Top-Level Lead", levelLabel), '{0} · 唯一顶层负责人', levelLabel)} · ${oNode.id}`
			: `${levelLabel} · ${oNode.id}`;

		refs.deptDisposables.clear();
		clearNode(refs.topRightEl);
		if (oNode.department) {
			if (oNode.departmentId && ctx.onOpenDepartmentById) {
				const deptBtn = append(refs.topRightEl, $('button.ade-orch-dept-pill.is-clickable', {
					type: 'button',
					'data-ade-card-interactive': 'true',
					'data-ade-dept-id': oNode.departmentId,
					title: adeBi(
						localize('adeCardEditDeptTip', "Department: {0} — Click to manage department", oNode.department),
						'所属部门：{0} — 点击管理部门与成员',
						oNode.department,
					),
				}, oNode.department)) as HTMLButtonElement;
				const deptId = oNode.departmentId;
				refs.deptDisposables.add(addDisposableListener(deptBtn, EventType.DBLCLICK, e => {
					e.preventDefault();
					e.stopPropagation();
				}));
				refs.deptDisposables.add(addDisposableListener(deptBtn, EventType.CLICK, e => {
					e.stopPropagation();
					ctx.onOpenDepartmentById?.(deptId, deptBtn);
				}));
			} else {
				append(refs.topRightEl, $('span.ade-orch-dept-pill', { title: oNode.department }, oNode.department));
			}
		}
	}

	const modelSig = JSON.stringify([
		isZh,
		engineId,
		engineName,
		resolvedModel,
		llmProvider,
		rawThinking,
		effectiveThinking,
		isFixedEffortProfile,
		wasClampedFromUnsupported,
		sessionStarted,
		rawHost,
		hostInfo.displayHost,
		hostInfo.osKind,
		hostInfo.osLabel,
		hostInfo.isRemote,
	]);
	if (refs.lastModelSig !== modelSig) {
		refs.lastModelSig = modelSig;
		refs.coreIconTileEl.className = `ade-mission-core-icon-well llm-${sanitizeCssSlug(llmProvider)}`;
		refs.coreIconTileEl.setAttribute('data-llm-provider', llmProvider);
		refs.coreIconTileEl.title = `${llmProviderLabel} · ${resolvedModel}`;
		clearNode(refs.coreLlmGlyphEl);
		renderAdeLlmIcon(refs.coreLlmGlyphEl, llmProvider, {
			baseClass: 'ade-mission-llm-icon',
			prefix: 'ade-llm',
			tooltip: `${llmProviderLabel} · ${resolvedModel}`,
		});

		refs.modelRowEl.className = 'ade-mission-core-model-row';
		refs.modelRowEl.setAttribute('data-node-model', resolvedModel);
		refs.modelRowEl.setAttribute('data-node-thinking', effectiveThinking);

		refs.modelPillEl.className = 'ade-mission-model-pill is-editable';
		refs.modelPillEl.disabled = false;
		refs.modelPillEl.setAttribute('data-node-model', resolvedModel);
		refs.modelPillEl.title = adeBi(
			localize('adeStaffModelPillTip', "Model: {0} — Click to switch model", resolvedModel),
			'当前模型：{0} — 点击原位切换模型',
			resolvedModel,
		);
		refs.modelNameEl.textContent = resolvedModel;

		refs.thinkingTagEl.disabled = false;
		refs.thinkingTagEl.setAttribute('data-node-thinking', effectiveThinking);
		if (isFixedEffortProfile) {
			refs.thinkingTagEl.className = 'ade-mission-thinking-tag level-none is-fixed-profile is-editable';
			refs.thinkingTagEl.setAttribute('data-effort-fixed', 'true');
			refs.thinkingTagEl.removeAttribute('data-effort-clamped-from');
			refs.thinkingTagEl.title = adeBi(
				localize('adeStaffEffortPillFixedTip', "Thinking Effort: auto — This model uses a fixed reasoning profile"),
				'思考程度：auto — 该模型使用固定推理档位',
			);
			refs.thinkingDotEl.className = 'ade-mission-thinking-dot level-none';
			refs.thinkingLabelEl.textContent = 'auto';
		} else {
			const thinkingSlug = sanitizeCssSlug(effectiveThinking);
			refs.thinkingTagEl.className = `ade-mission-thinking-tag level-${thinkingSlug} is-editable${wasClampedFromUnsupported ? ' is-clamped' : ''}`;
			refs.thinkingTagEl.removeAttribute('data-effort-fixed');
			if (wasClampedFromUnsupported) {
				refs.thinkingTagEl.setAttribute('data-effort-clamped-from', rawThinking);
				refs.thinkingTagEl.title = adeBi(
					localize(
						'adeStaffEffortPillClampedTip',
						"Thinking Effort: {0} (clamped from unsupported \"{1}\") — Click to switch effort",
						effectiveThinking,
						rawThinking,
					),
					'思考程度：{0}（已从不支持的「{1}」自动降级）— 点击原位切换思考档位',
					effectiveThinking,
					rawThinking,
				);
			} else {
				refs.thinkingTagEl.removeAttribute('data-effort-clamped-from');
				refs.thinkingTagEl.title = adeBi(
					localize('adeStaffEffortPillTip', "Thinking Effort: {0} — Click to switch effort", effectiveThinking),
					'思考程度：{0} — 点击原位切换思考档位',
					effectiveThinking,
				);
			}
			refs.thinkingDotEl.className = `ade-mission-thinking-dot level-${thinkingSlug}`;
			refs.thinkingLabelEl.textContent = effectiveThinking;
		}

		const hostDisplayLabel = hostInfo.isRemote
			? (hostInfo.displayHost || rawHost)
			: `${adeBi('Local', '本机')} · ${hostInfo.osLabel}`;
		refs.engineBadgeEl.className = 'ade-mission-engine-pill is-editable';
		refs.engineBadgeEl.setAttribute('data-node-engine-id', rawEngine);
		refs.engineBadgeEl.setAttribute('data-engine-locked', 'false');
		refs.engineBadgeEl.setAttribute('data-session-started', String(sessionStarted));
		refs.engineBadgeEl.disabled = false;
		refs.engineBadgeEl.title = sessionStarted
			? adeBi(localize('adeOrchEngineSwitchResetTip', "Engine: {0} — Click to switch engine (starts fresh session)", engineName), '执行引擎：{0} — 点击切换引擎（将开启新会话）', engineName)
			: adeBi(localize('adeOrchEngineSwitchTip', "Engine: {0} — Click to switch engine", engineName), '执行引擎：{0} — 点击切换引擎', engineName);
		clearNode(refs.engineIconEl);
		applyMissionEngineIcon(refs.engineIconEl, engineIcon, rawEngine);
		refs.engineNameEl.textContent = engineName;

		refs.hostPillEl.className = `ade-mission-host-pill os-${osSlug}${hostInfo.isRemote ? ' is-remote' : ' is-local'} is-editable`;
		refs.hostPillEl.setAttribute('data-node-host', rawHost);
		refs.hostPillEl.setAttribute('data-node-os', hostInfo.osKind);
		refs.hostPillEl.removeAttribute('data-host-readonly');
		refs.hostPillEl.disabled = false;
		refs.hostPillEl.title = sessionStarted
			? adeBi(localize('adeOrchHostSwitchResetTip', "Host: {0} ({1}) — Click to switch host (starts fresh session)", hostDisplayLabel, hostInfo.osLabel), '运行主机：{0}（{1}）— 点击切换主机（将开启新会话）', hostDisplayLabel, hostInfo.osLabel)
			: adeBi(localize('adeOrchHostSwitchTip', "Host: {0} ({1}) — Click to switch host", hostDisplayLabel, hostInfo.osLabel), '运行主机：{0}（{1}）— 点击切换运行主机', hostDisplayLabel, hostInfo.osLabel);
		clearNode(refs.hostOsIconEl);
		renderAdeOsIcon(refs.hostOsIconEl, hostInfo.osKind, { baseClass: 'ade-mission-os-icon', prefix: 'ade-os' });
		refs.hostNameEl.textContent = hostDisplayLabel;
	}

	const colorSig = `${oNode.id}|${oNode.label}|${oNode.color ?? ''}`;
	if (refs.lastColorSig !== colorSig) {
		refs.lastColorSig = colorSig;
		refs.colorDisposables.clear();
		clearNode(refs.colorTriggerWrapEl);
		ctx.mountNodeColorTrigger(refs.colorTriggerWrapEl, oNode.id, oNode.label, oNode.color, refs.colorDisposables);
	}

	const roleSummary = (agentNode?.role_summary ?? oNode.roleSummary ?? '').trim();
	const runtimeSig = JSON.stringify([isZh, roleSummary]);
	if (refs.lastRuntimeSig !== runtimeSig) {
		refs.lastRuntimeSig = runtimeSig;
		const displayRole = roleSummary || adeBi(localize('adeStaffNoRoleSummary', "No role summary specified"), '未填写职责简述');
		refs.contextSummaryEl.textContent = displayRole;
		refs.contextSummaryEl.title = displayRole;
	}

	renderStaffLiveFeedAndWorkingState(refs, liveChatState, contextUsage);
}

function renderStaffLiveFeedAndWorkingState(
	refs: IOrchStaffDomRefs,
	liveChatState: 'idle' | 'working' | 'pending' | undefined,
	contextUsage: IAdeAgentContextUsage | undefined,
): void {
	const livePreview = contextUsage?.livePreview;
	const now = Date.now();
	const realWorking = liveChatState === 'working'
		|| Boolean(contextUsage?.isStreaming)
		|| Boolean(livePreview?.isWorking);

	if (realWorking) {
		// Real backend/model working signal has arrived; release optimistic timer while keeping prompt fallback until response text streams
		refs.optimisticWorkingUntil = 0;
		if (livePreview?.previewText && livePreview.lastRole !== 'user') {
			refs.optimisticPrompt = undefined;
		}
	} else if (refs.optimisticWorkingUntil > 0 && now > refs.optimisticWorkingUntil) {
		refs.optimisticWorkingUntil = 0;
	}
	if (!realWorking && livePreview?.lastRole === 'assistant' && livePreview.previewText) {
		refs.optimisticPrompt = undefined;
	}

	const isOptimisticWorking = refs.optimisticWorkingUntil > 0 && now <= refs.optimisticWorkingUntil;
	const isWorking = realWorking || isOptimisticWorking;
	const isStreaming = Boolean(contextUsage?.isStreaming || livePreview?.isWorking || isOptimisticWorking);
	const heldTickets = refs.heldTickets;
	const topHeld = heldTickets[0];
	const hasSessionActivity = refs.sessionStarted || Boolean(livePreview && livePreview.turnCount > 0) || Boolean(refs.optimisticPrompt);

	const nodeState = (isWorking || heldTickets.length > 0) ? 'active' : 'idle';
	refs.nodeState = nodeState;
	refs.rootEl.setAttribute('data-node-state', nodeState);
	refs.rootEl.setAttribute('data-node-working', String(isWorking));
	refs.rootEl.classList.toggle('state-active', nodeState === 'active');
	refs.rootEl.classList.toggle('is-working', isWorking);
	refs.rootEl.classList.toggle('is-streaming', isStreaming);
	refs.cardEl.classList.toggle('is-working', isWorking);
	refs.inlineStopBtnEl.hidden = !isWorking;

	const isZh = isAdeChineseLocale();
	const feedSig = JSON.stringify([
		isZh,
		isWorking,
		isStreaming,
		hasSessionActivity,
		heldTickets.length,
		topHeld?.ticket_id ?? '',
		topHeld?.current_task_title ?? '',
		livePreview?.lastRole ?? 'none',
		livePreview?.activeToolLabel ?? '',
		livePreview?.previewText ?? '',
		refs.optimisticPrompt ?? '',
	]);
	if (refs.lastLiveFeedSig === feedSig) {
		return;
	}
	refs.lastLiveFeedSig = feedSig;

	// State dot
	const dotVariant = isWorking
		? 'is-working'
		: heldTickets.length > 0
			? 'is-ticket'
			: hasSessionActivity
				? 'is-ready'
				: 'is-standby';
	refs.stateDotEl.className = `ade-mission-state-dot ${dotVariant}`;
	refs.stateDotEl.title = isWorking
		? adeBi('Working on active turn', '正在执行当前任务')
		: heldTickets.length > 0
			? adeBi(`Holding ${heldTickets.length} active ticket(s)`, `持有 ${heldTickets.length} 张活跃 Ticket`)
			: hasSessionActivity
				? adeBi('Session ready', '会话已就绪')
				: adeBi('Standby', '待启动');

	// Inline composer placeholder
	const nextPlaceholder = isWorking
		? adeBi(
			localize('adeStaffInlineChatWorkingPh', "Working… send follow-up or click Stop"),
			'工作中…可继续输入或点击停止',
		)
		: adeBi(
			localize('adeStaffInlineChatIdlePh', "Message directly… (Enter)"),
			'直接发消息对话… (Enter)',
		);
	if (refs.inlineInputEl.placeholder !== nextPlaceholder) {
		refs.inlineInputEl.placeholder = nextPlaceholder;
	}

	// Live feed container state class
	refs.liveFeedEl.className = `ade-card-live-feed${isWorking ? ' is-working' : (topHeld ? ' has-ticket' : (hasSessionActivity ? ' is-ready' : ''))}`;

	// Status header strip inside live feed
	if (isWorking) {
		refs.statusStripEl.className = 'ade-mission-node-status-strip is-working';
		refs.statusIcoEl.className = 'ade-mission-node-prompt-ico';
		renderAdeUiGlyph(refs.statusIcoEl, 'status-working', 12);
		const workingHeader = livePreview?.activeToolLabel
			? livePreview.activeToolLabel
			: topHeld
				? `${topHeld.ticket_id} · ${topHeld.current_task_title}`
				: adeBi(
					localize('adeStaffWorkingHeader', "Working live · Double-click for full chat"),
					'正在工作中 · 双击展开完整会话',
				);
		refs.statusPreviewEl.textContent = workingHeader;
		refs.statusTagEl.textContent = adeBi(localize('adeStaffWorkingTag', "Working"), '工作中');
		refs.statusStripEl.title = workingHeader;
	} else if (topHeld) {
		refs.statusStripEl.className = 'ade-mission-node-status-strip has-ticket';
		refs.statusIcoEl.className = 'ade-mission-node-prompt-ico';
		renderAdeUiGlyph(refs.statusIcoEl, 'status-ticket', 12);
		refs.statusPreviewEl.textContent = `${topHeld.ticket_id} · ${topHeld.current_task_title}`;
		refs.statusTagEl.textContent = heldTickets.length > 1
			? `+${heldTickets.length - 1}`
			: adeBi(localize('adeStaffActiveTag', "Active"), '处理中');
		refs.statusStripEl.title = heldTickets.map(t => `${t.ticket_id} · ${t.current_task_title}`).join('\n');
	} else if (hasSessionActivity) {
		refs.statusStripEl.className = 'ade-mission-node-status-strip is-ready';
		refs.statusIcoEl.className = 'ade-mission-node-prompt-ico';
		renderAdeUiGlyph(refs.statusIcoEl, 'status-ready', 12);
		refs.statusPreviewEl.textContent = adeBi(
			localize('adeStaffDoubleClickReadyHint', "Session ready · Double-click for full chat"),
			'会话已就绪 · 双击打开完整会话',
		);
		refs.statusTagEl.textContent = adeBi(localize('adeStaffReadyTag', "Ready"), '已就绪');
		refs.statusStripEl.title = refs.statusPreviewEl.textContent;
	} else {
		refs.statusStripEl.className = 'ade-mission-node-status-strip';
		refs.statusIcoEl.className = 'ade-mission-node-prompt-ico';
		renderAdeUiGlyph(refs.statusIcoEl, 'status-standby', 12);
		refs.statusPreviewEl.textContent = adeBi(
			localize('adeStaffDoubleClickChatHintV3', "Chat below or double-click card"),
			'下方直接对话，或双击进入会话',
		);
		refs.statusTagEl.textContent = adeBi(localize('adeStaffUnstartedTag', "Standby"), '待命');
		refs.statusStripEl.title = refs.statusPreviewEl.textContent;
	}

	// 2–3 line live output feed body
	let outputText = '';
	let outputClass = 'ade-card-live-output';
	if (livePreview?.previewText) {
		if (livePreview.lastRole === 'assistant') {
			outputText = livePreview.previewText;
			outputClass = `ade-card-live-output is-assistant${isWorking ? ' is-live' : ''}`;
		} else if (livePreview.lastRole === 'tool') {
			outputText = `⚙ ${livePreview.previewText}`;
			outputClass = `ade-card-live-output is-tool${isWorking ? ' is-live' : ''}`;
		} else if (livePreview.lastRole === 'user') {
			const youPrefix = adeBi('You', '你');
			outputText = isWorking
				? `${youPrefix}: ${livePreview.previewText} · ${adeBi('Thinking…', '思考中…')}`
				: `${youPrefix}: ${livePreview.previewText}`;
			outputClass = `ade-card-live-output is-user${isWorking ? ' is-live' : ''}`;
		}
	} else if (refs.optimisticPrompt) {
		const youPrefix = adeBi('You', '你');
		outputText = isWorking
			? `${youPrefix}: ${refs.optimisticPrompt} · ${adeBi('Thinking…', '思考中…')}`
			: `${youPrefix}: ${refs.optimisticPrompt}`;
		outputClass = `ade-card-live-output is-user${isWorking ? ' is-live' : ''}`;
	} else if (isWorking) {
		outputText = topHeld
			? topHeld.current_task_title
			: adeBi(
				localize('adeStaffWorkingLiveBody', "Executing turn in background… output will stream here."),
				'正在后台执行任务，实时输出将在此展示…',
			);
		outputClass = 'ade-card-live-output is-live';
	} else if (topHeld) {
		outputText = topHeld.current_task_title;
		outputClass = 'ade-card-live-output is-ticket';
	} else {
		outputText = adeBi(
			localize('adeStaffInlineIdleHint', "Send a prompt below to work right on the canvas without opening a tab."),
			'可直接在此发消息驱动卡片工作，无需切出画布打开单独会话。',
		);
		outputClass = 'ade-card-live-output is-empty';
	}

	refs.liveOutputEl.className = outputClass;
	refs.liveOutputEl.textContent = outputText;
	refs.liveOutputEl.title = outputText;
	if (isWorking) {
		refs.liveOutputEl.scrollTop = refs.liveOutputEl.scrollHeight;
	}
}
