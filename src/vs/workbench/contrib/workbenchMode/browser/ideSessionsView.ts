/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import './media/ideSessionsView.css';
import { asCSSUrl } from '../../../../base/browser/cssValue.js';
import { $, addDisposableListener, append, clearNode, EventType } from '../../../../base/browser/dom.js';
import { IListRenderer, IListVirtualDelegate } from '../../../../base/browser/ui/list/list.js';
import { Delayer } from '../../../../base/common/async.js';
import { CancellationTokenSource } from '../../../../base/common/cancellation.js';
import { Codicon } from '../../../../base/common/codicons.js';
import { DisposableStore, MutableDisposable } from '../../../../base/common/lifecycle.js';
import { isMacintosh, isWindows } from '../../../../base/common/platform.js';
import { ThemeIcon } from '../../../../base/common/themables.js';
import { URI } from '../../../../base/common/uri.js';
import { localize } from '../../../../nls.js';
import { WorkbenchList } from '../../../../platform/list/browser/listService.js';
import {
	ADE_OS_ICON_LABELS,
	AEXUS_SSH_SCHEME,
	IAdeCloudHost,
	IAdeCloudHostBackendService,
	isCloudProjectUri,
	resolveAdeOsIconKind,
} from '../../../../platform/ade/common/adeCloudHosts.js';
import { ADE_REGISTERED_ENGINES } from '../../../../platform/ade/common/adeModels.js';
import { CommandsRegistry, ICommandService } from '../../../../platform/commands/common/commands.js';
import { IConfigurationService } from '../../../../platform/configuration/common/configuration.js';
import { IContextKeyService } from '../../../../platform/contextkey/common/contextkey.js';
import { IContextMenuService } from '../../../../platform/contextview/browser/contextView.js';
import { ExtensionIdentifier, ExtensionIdentifierSet } from '../../../../platform/extensions/common/extensions.js';
import { IHoverService } from '../../../../platform/hover/browser/hover.js';
import { IInstantiationService, ServiceIdentifier } from '../../../../platform/instantiation/common/instantiation.js';
import { ServiceCollection } from '../../../../platform/instantiation/common/serviceCollection.js';
import { IKeybindingService } from '../../../../platform/keybinding/common/keybinding.js';
import { INotificationService } from '../../../../platform/notification/common/notification.js';
import { IOpenerService } from '../../../../platform/opener/common/opener.js';
import { IQuickInputService, IQuickPickItem, IQuickPickSeparator } from '../../../../platform/quickinput/common/quickInput.js';
import { Registry } from '../../../../platform/registry/common/platform.js';
import { IStorageService, StorageScope, StorageTarget } from '../../../../platform/storage/common/storage.js';
import { editorBackground } from '../../../../platform/theme/common/colorRegistry.js';
import { IThemeService } from '../../../../platform/theme/common/themeService.js';
import { IUriIdentityService } from '../../../../platform/uriIdentity/common/uriIdentity.js';
import { renderAdeOsIcon, resolveLocalOsIconKind } from '../../../browser/adeOsIcon.js';
import { IViewPaneOptions, ViewPane } from '../../../browser/parts/views/viewPane.js';
import { SIDE_BAR_BACKGROUND, SIDE_BAR_FOREGROUND } from '../../../common/theme.js';
import { Extensions, ICustomViewDescriptor, IViewContainersRegistry, IViewDescriptorService, ViewContainer, ViewContainerLocation } from '../../../common/views.js';
import { IEditorService } from '../../../services/editor/common/editorService.js';
import { isCodingAgentExtension, isKnownCodingAgentId } from '../../../services/extensions/common/codingAgentExtensions.js';
import { IExtensionService } from '../../../services/extensions/common/extensions.js';
import { IViewsService } from '../../../services/views/common/viewsService.js';
import {
	ADE_CLOUD_HOSTS_MANAGE_COMMAND_ID,
	IAdeProjectsService,
	normalizeAdeShortEngineId,
	parseAdeEmployeeSessionUri,
} from '../../ade/common/ade.js';
import { IAdeEngine, IAdeEngineProbeResult, IAdeEngineSession, IAdeSessionsService } from '../../ade/browser/adeSessionsService.js';
import { ChatContextKeys } from '../../chat/common/actions/chatContextKeys.js';
import { IChatModelReference, IChatService } from '../../chat/common/chatService/chatService.js';
import { ChatAgentLocation, ChatModeKind } from '../../chat/common/constants.js';
import { IChatModel } from '../../chat/common/model/chatModel.js';
import { ChatWidget } from '../../chat/browser/widget/chatWidget.js';
import { ChatEditorInput } from '../../chat/browser/widgetHosts/editor/chatEditorInput.js';
import { ExtensionState, IExtension, IExtensionsWorkbenchService } from '../../extensions/common/extensions.js';
import { IProjectNavigationService } from '../../files/browser/projectNavigationService.js';

export const IDE_SESSIONS_CONTAINER_ID = 'workbench.view.ideSessions';
export const IDE_SESSIONS_VIEW_ID = 'workbench.view.ideSessions.list';
export const IDE_OPEN_SESSIONS_COMMAND_ID = 'workbench.action.ide.openSessions';
export const IDE_AGENT_ENGINE_ICON = Codicon.chatSparkle;

const IDE_ADDED_SESSIONS_STORAGE_KEY = 'aexus.ide.pureNativeAddedSessions.v1';
const IDE_PINNED_SESSIONS_STORAGE_KEY = 'aexus.ide.pureNativePinnedSessions.v1';
export const IDE_ENGINE_ORDER_STORAGE_KEY = 'aexus.ideSessions.engineOrder';
export const IDE_ENGINE_FILTER_ALL_ID = 'all';
export const IDE_SESSION_ORDER_STORAGE_KEY = 'aexus.ideSessions.sessionOrder';
export const IDE_CUSTOM_SESSION_TITLES_STORAGE_KEY = 'aexus.ideSessions.customTitles';
export const IDE_SESSIONS_SWR_CACHE_STORAGE_KEY = 'aexus.ideSessions.swrCache.v2';

const MAX_ENGINE_ORDER_FOLDERS = 60;
const MAX_SESSION_ORDER_FOLDERS = 40;
const MAX_SESSION_ORDER_IDS_PER_FOLDER = 300;
const MAX_CUSTOM_SESSION_TITLES = 500;
const MAX_SWR_CACHED_PROJECTS = 24;
const MAX_SWR_CACHED_SESSIONS_PER_PROJECT = 120;
const HOVER_PREFETCH_COOLDOWN_MS = 30_000;

export function parseCustomSessionTitles(
	raw: string | undefined,
	maxEntries = MAX_CUSTOM_SESSION_TITLES,
): Map<string, string> {
	const result = new Map<string, string>();
	if (!raw) {
		return result;
	}
	try {
		const parsed = JSON.parse(raw);
		if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
			return result;
		}
		const entries = Object.entries(parsed as Record<string, unknown>).slice(-Math.max(1, maxEntries));
		for (const [key, value] of entries) {
			if (key && typeof value === 'string') {
				const trimmed = value.trim();
				if (trimmed) {
					result.set(key, trimmed);
				}
			}
		}
	} catch {
		// Ignore malformed storage data
	}
	return result;
}

export function serializeCustomSessionTitles(
	titles: ReadonlyMap<string, string>,
	maxEntries = MAX_CUSTOM_SESSION_TITLES,
): string {
	const out: Record<string, string> = {};
	const entries = Array.from(titles.entries()).slice(-Math.max(1, maxEntries));
	for (const [key, value] of entries) {
		const trimmed = value.trim();
		if (key && trimmed) {
			out[key] = trimmed;
		}
	}
	return JSON.stringify(out);
}

export function setCustomSessionTitle(
	titles: Map<string, string>,
	sessionResourceKey: string,
	nextTitle: string,
	maxEntries = MAX_CUSTOM_SESSION_TITLES,
): string | undefined {
	const trimmed = nextTitle.trim();
	if (!sessionResourceKey || !trimmed) {
		return undefined;
	}
	titles.delete(sessionResourceKey);
	titles.set(sessionResourceKey, trimmed);
	while (titles.size > Math.max(1, maxEntries)) {
		const oldest = titles.keys().next().value;
		if (oldest === undefined) {
			break;
		}
		titles.delete(oldest);
	}
	return trimmed;
}

export function applyCustomSessionTitles<T extends { readonly resource: URI; readonly label: string }>(
	sessions: readonly T[],
	customTitles: ReadonlyMap<string, string>,
): T[] {
	if (customTitles.size === 0 || sessions.length === 0) {
		return [...sessions];
	}
	return sessions.map(item => {
		const override = customTitles.get(item.resource.toString());
		return override && override !== item.label ? { ...item, label: override } : item;
	});
}

export interface IIdeEngineOrderStorageState {
	readonly byProject: Map<string, string[]>;
	readonly legacyDefault: string[];
}

export function parseEngineOrderStorage(raw: string | undefined, maxFolders = MAX_ENGINE_ORDER_FOLDERS): IIdeEngineOrderStorageState {
	const byProject = new Map<string, string[]>();
	let legacyDefault: string[] = [];
	if (!raw) {
		return { byProject, legacyDefault };
	}
	try {
		const parsed = JSON.parse(raw);
		if (Array.isArray(parsed)) {
			// Legacy global string[] format: keep as fallback default for folders without an explicit saved order yet.
			legacyDefault = parsed.filter((s): s is string => typeof s === 'string' && s.length > 0);
			return { byProject, legacyDefault };
		}
		if (!parsed || typeof parsed !== 'object') {
			return { byProject, legacyDefault };
		}
		const obj = parsed as Record<string, unknown>;
		if (Array.isArray(obj.__default)) {
			legacyDefault = obj.__default.filter((s): s is string => typeof s === 'string' && s.length > 0);
		}
		const entries = Object.entries(obj).filter(([key]) => key !== '__default');
		const bounded = entries.slice(-Math.max(1, maxFolders));
		for (const [rawKey, value] of bounded) {
			if (!rawKey || !Array.isArray(value)) {
				continue;
			}
			const normalizedKey = (() => {
				try {
					return rawKey.includes('://') ? normalizeIdeProjectKey(URI.parse(rawKey)) : rawKey;
				} catch {
					return rawKey;
				}
			})();
			const ids = value.filter((id): id is string => typeof id === 'string' && id.length > 0);
			if (ids.length > 0) {
				byProject.set(normalizedKey, ids);
			}
		}
	} catch {
		// Ignore malformed storage data
	}
	return { byProject, legacyDefault };
}

export function resolveEngineOrderForProject(
	state: IIdeEngineOrderStorageState,
	projectKey: string | undefined,
): readonly string[] {
	if (projectKey) {
		const explicit = state.byProject.get(projectKey);
		if (explicit && explicit.length > 0) {
			return explicit;
		}
	}
	return state.legacyDefault;
}

export function updateEngineOrderForProject(
	state: IIdeEngineOrderStorageState,
	projectKey: string | undefined,
	visibleOrder: readonly string[],
	maxFolders = MAX_ENGINE_ORDER_FOLDERS,
): string[] {
	const cleanVisible = visibleOrder.filter(id => typeof id === 'string' && id.length > 0);
	const prev = resolveEngineOrderForProject(state, projectKey);
	const visibleSet = new Set(cleanVisible);
	const merged = [
		...cleanVisible,
		...prev.filter(id => !visibleSet.has(id)),
	];
	if (projectKey) {
		state.byProject.delete(projectKey);
		if (merged.length > 0) {
			state.byProject.set(projectKey, merged);
		}
		const limit = Math.max(1, maxFolders);
		while (state.byProject.size > limit) {
			const oldestKey = state.byProject.keys().next().value;
			if (oldestKey === undefined) {
				break;
			}
			state.byProject.delete(oldestKey);
		}
	} else {
		state.legacyDefault.splice(0, state.legacyDefault.length, ...merged);
	}
	return merged;
}

export function serializeEngineOrderStorage(
	state: IIdeEngineOrderStorageState,
	maxFolders = MAX_ENGINE_ORDER_FOLDERS,
): string {
	const payload: Record<string, string[]> = {};
	if (state.legacyDefault.length > 0) {
		payload.__default = [...state.legacyDefault];
	}
	const entries = [...state.byProject.entries()].slice(-Math.max(1, maxFolders));
	for (const [folderKey, ids] of entries) {
		if (ids.length > 0) {
			payload[folderKey] = [...ids];
		}
	}
	return JSON.stringify(payload);
}

export function applyEnginePillOrder<T extends { readonly id: string }>(
	engines: readonly T[],
	savedOrder: readonly string[],
): T[] {
	if (engines.length <= 1 || savedOrder.length === 0) {
		return [...engines];
	}
	const byId = new Map<string, T>();
	for (const engine of engines) {
		byId.set(engine.id, engine);
	}
	const ordered: T[] = [];
	const seen = new Set<string>();
	// Backwards compatibility: if caller includes the 'all' pill and a legacy savedOrder
	// did not record 'all', keep 'all' at index 0 until explicitly reordered.
	const allItem = byId.get(IDE_ENGINE_FILTER_ALL_ID);
	if (allItem && !savedOrder.includes(IDE_ENGINE_FILTER_ALL_ID)) {
		seen.add(IDE_ENGINE_FILTER_ALL_ID);
		ordered.push(allItem);
	}
	for (const id of savedOrder) {
		if (seen.has(id)) {
			continue;
		}
		const match = byId.get(id);
		if (match) {
			seen.add(id);
			ordered.push(match);
		}
	}
	for (const engine of engines) {
		if (!seen.has(engine.id)) {
			seen.add(engine.id);
			ordered.push(engine);
		}
	}
	return ordered;
}

export interface IPillDragMetrics {
	readonly id: string;
	readonly left: number;
	readonly width: number;
	readonly centerX: number;
}

export interface IPillDragLayoutResult {
	readonly toIndex: number;
	readonly shifts: readonly number[];
	readonly targetOffsetX: number;
}

/**
 * Pure layout solver for 120fps pointer-driven horizontal pill reordering.
 * Computes the live target slot index, each sibling's horizontal parting shift,
 * and the exact final offset for the dragged pill to settle into its new slot.
 */
export function computePillDragLayout(
	pills: readonly IPillDragMetrics[],
	fromIndex: number,
	draggedCenterX: number,
	gap: number,
): IPillDragLayoutResult {
	if (pills.length === 0 || fromIndex < 0 || fromIndex >= pills.length) {
		return {
			toIndex: Math.max(0, Math.min(fromIndex, pills.length - 1)),
			shifts: pills.map(() => 0),
			targetOffsetX: 0,
		};
	}

	const dragged = pills[fromIndex];
	let toIndex = fromIndex;

	if (draggedCenterX > dragged.centerX) {
		for (let i = fromIndex + 1; i < pills.length; i++) {
			const sibling = pills[i];
			// When dragging a wider pill over a narrower sibling (e.g., wide engine over 'All'),
			// its clamped right edge reaches sibling.right while centerX < sibling.centerX.
			const settledCenterX = sibling.left + sibling.width - dragged.width / 2;
			const thresholdX = dragged.width > sibling.width
				? Math.min(sibling.centerX, settledCenterX - Math.min(sibling.width * 0.25, 8))
				: sibling.centerX;
			if (draggedCenterX > thresholdX) {
				toIndex = i;
			} else {
				break;
			}
		}
	} else if (draggedCenterX < dragged.centerX) {
		for (let i = fromIndex - 1; i >= 0; i--) {
			const sibling = pills[i];
			// When dragging a wider pill over a narrower leftmost sibling (e.g., 'Google Antigravity' over 'All'),
			// its clamped left edge reaches sibling.left while centerX > sibling.centerX.
			const settledCenterX = sibling.left + dragged.width / 2;
			const thresholdX = dragged.width > sibling.width
				? Math.max(sibling.centerX, settledCenterX + Math.min(sibling.width * 0.25, 8))
				: sibling.centerX;
			if (draggedCenterX < thresholdX) {
				toIndex = i;
			} else {
				break;
			}
		}
	}

	const step = dragged.width + gap;
	const shifts = pills.map((_, i) => {
		if (i === fromIndex) {
			return 0;
		}
		if (toIndex > fromIndex && i > fromIndex && i <= toIndex) {
			return -step;
		}
		if (toIndex < fromIndex && i >= toIndex && i < fromIndex) {
			return step;
		}
		return 0;
	});

	let targetOffsetX = 0;
	if (toIndex > fromIndex) {
		targetOffsetX = (pills[toIndex].left + pills[toIndex].width - dragged.width) - dragged.left;
	} else if (toIndex < fromIndex) {
		targetOffsetX = pills[toIndex].left - dragged.left;
	}

	return { toIndex, shifts, targetOffsetX };
}

export function reorderEnginePillIds(
	currentOrder: readonly string[],
	draggedId: string,
	targetId: string,
	insertAfter: boolean,
): string[] {
	if (!draggedId || !targetId || draggedId === targetId) {
		return [...currentOrder];
	}
	if (!currentOrder.includes(draggedId) || !currentOrder.includes(targetId)) {
		return [...currentOrder];
	}
	const withoutDragged = currentOrder.filter(id => id !== draggedId);
	const targetIndex = withoutDragged.indexOf(targetId);
	if (targetIndex < 0) {
		return [...currentOrder];
	}
	const insertIndex = insertAfter ? targetIndex + 1 : targetIndex;
	withoutDragged.splice(insertIndex, 0, draggedId);
	return withoutDragged;
}

export function applySessionCardOrder<T extends { readonly id: string }>(
	sessions: readonly T[],
	savedOrder: readonly string[],
): T[] {
	if (sessions.length <= 1 || savedOrder.length === 0) {
		return [...sessions];
	}
	const byId = new Map<string, T>();
	for (const session of sessions) {
		byId.set(session.id, session);
	}
	const ordered: T[] = [];
	const seen = new Set<string>();
	for (const id of savedOrder) {
		if (seen.has(id)) {
			continue;
		}
		const match = byId.get(id);
		if (match) {
			seen.add(id);
			ordered.push(match);
		}
	}
	for (const session of sessions) {
		if (!seen.has(session.id)) {
			seen.add(session.id);
			ordered.push(session);
		}
	}
	return ordered;
}

export function reorderSessionCardIds(
	currentOrder: readonly string[],
	draggedId: string,
	targetId: string,
	insertAfter: boolean,
): string[] {
	if (!draggedId || !targetId || draggedId === targetId) {
		return [...currentOrder];
	}
	if (!currentOrder.includes(draggedId) || !currentOrder.includes(targetId)) {
		return [...currentOrder];
	}
	const withoutDragged = currentOrder.filter(id => id !== draggedId);
	const targetIndex = withoutDragged.indexOf(targetId);
	if (targetIndex < 0) {
		return [...currentOrder];
	}
	const insertIndex = insertAfter ? targetIndex + 1 : targetIndex;
	withoutDragged.splice(insertIndex, 0, draggedId);
	return withoutDragged;
}

export interface IVerticalCardDragMetrics {
	readonly id: string;
	readonly top: number;
	readonly height: number;
	readonly centerY: number;
	readonly groupKey?: string;
}

export interface IVerticalCardDragLayoutResult {
	readonly toIndex: number;
	readonly shifts: readonly number[];
	readonly targetOffsetY: number;
}

/**
 * Pure layout solver for 120fps pointer-driven vertical session card reordering.
 * Computes the live target slot index, each sibling's vertical parting shift,
 * and the exact final offset for the dragged card to settle into its new slot.
 */
export function computeVerticalCardDragLayout(
	cards: readonly IVerticalCardDragMetrics[],
	fromIndex: number,
	draggedCenterY: number,
): IVerticalCardDragLayoutResult {
	if (cards.length === 0 || fromIndex < 0 || fromIndex >= cards.length) {
		return {
			toIndex: Math.max(0, Math.min(fromIndex, cards.length - 1)),
			shifts: cards.map(() => 0),
			targetOffsetY: 0,
		};
	}

	const dragged = cards[fromIndex];
	let toIndex = fromIndex;

	if (draggedCenterY > dragged.centerY) {
		for (let i = fromIndex + 1; i < cards.length; i++) {
			if (draggedCenterY > cards[i].centerY) {
				toIndex = i;
			} else {
				break;
			}
		}
	} else if (draggedCenterY < dragged.centerY) {
		for (let i = fromIndex - 1; i >= 0; i--) {
			if (draggedCenterY < cards[i].centerY) {
				toIndex = i;
			} else {
				break;
			}
		}
	}

	let gap = 0;
	if (cards.length >= 2) {
		let minGap = Number.POSITIVE_INFINITY;
		for (let i = 0; i < cards.length - 1; i++) {
			const spacing = cards[i + 1].top - (cards[i].top + cards[i].height);
			if (spacing >= 0 && spacing < minGap) {
				minGap = spacing;
			}
		}
		if (Number.isFinite(minGap)) {
			gap = minGap;
		}
	}

	const step = dragged.height + gap;
	const shifts = cards.map((_, i) => {
		if (i === fromIndex) {
			return 0;
		}
		if (toIndex > fromIndex && i > fromIndex && i <= toIndex) {
			return -step;
		}
		if (toIndex < fromIndex && i >= toIndex && i < fromIndex) {
			return step;
		}
		return 0;
	});

	let targetOffsetY = 0;
	if (toIndex > fromIndex) {
		targetOffsetY = (cards[toIndex].top + cards[toIndex].height - dragged.height) - dragged.top;
	} else if (toIndex < fromIndex) {
		targetOffsetY = cards[toIndex].top - dragged.top;
	}

	return { toIndex, shifts, targetOffsetY };
}

type IdeSessionListRow =
	| { readonly kind: 'group'; readonly key: string; readonly label: string; readonly count: number }
	| { readonly kind: 'session'; readonly session: IIdeNativeSessionItem; readonly pinned: boolean; readonly groupKey: string };

function classifyTimeBucket(updated: number, now: number): { readonly key: string; readonly label: string; readonly order: number } {
	if (!updated || !Number.isFinite(updated)) {
		return { key: 'older', label: localize('ideGroupOlder', "Earlier"), order: 3 };
	}
	const diffMs = Math.max(0, now - updated);
	const dayMs = 24 * 60 * 60 * 1000;
	if (diffMs < dayMs) {
		return { key: 'today', label: localize('ideGroupToday', "Today"), order: 1 };
	}
	if (diffMs < 7 * dayMs) {
		return { key: 'week', label: localize('ideGroupWeek', "This Week"), order: 2 };
	}
	return { key: 'older', label: localize('ideGroupOlder', "Earlier"), order: 3 };
}

export function buildGroupedIdeSessionRows(
	sessions: readonly IIdeNativeSessionItem[],
	pinnedResources: ReadonlySet<string>,
	now = Date.now(),
	savedOrder: readonly string[] = [],
): IdeSessionListRow[] {
	const pinned: IIdeNativeSessionItem[] = [];
	const buckets = new Map<string, { label: string; order: number; items: IIdeNativeSessionItem[] }>();
	for (const s of sessions) {
		if (pinnedResources.has(s.resource.toString())) {
			pinned.push(s);
			continue;
		}
		const bucket = classifyTimeBucket(s.updated, now);
		let entry = buckets.get(bucket.key);
		if (!entry) {
			entry = { label: bucket.label, order: bucket.order, items: [] };
			buckets.set(bucket.key, entry);
		}
		entry.items.push(s);
	}
	const orderGroup = (items: readonly IIdeNativeSessionItem[]): IIdeNativeSessionItem[] => {
		if (savedOrder.length === 0 || items.length <= 1) {
			return [...items];
		}
		return applySessionCardOrder(
			items.map(item => ({ id: item.resource.toString(), item })),
			savedOrder,
		).map(entry => entry.item);
	};
	const rows: IdeSessionListRow[] = [];
	if (pinned.length > 0) {
		const orderedPinned = orderGroup(pinned);
		rows.push({ kind: 'group', key: 'pinned', label: localize('ideGroupPinned', "Pinned"), count: orderedPinned.length });
		for (const s of orderedPinned) {
			rows.push({ kind: 'session', session: s, pinned: true, groupKey: 'pinned' });
		}
	}
	for (const [key, bucket] of [...buckets.entries()].sort((a, b) => a[1].order - b[1].order)) {
		const orderedItems = orderGroup(bucket.items);
		rows.push({ kind: 'group', key, label: bucket.label, count: orderedItems.length });
		for (const s of orderedItems) {
			rows.push({ kind: 'session', session: s, pinned: false, groupKey: key });
		}
	}
	return rows;
}

export const IDE_PANEL_LESS_AGENT_LAUNCH_COMMANDS = new Map<string, string>([
	['sst-dev.opencode', 'opencode.openNewTerminal'],
	['pi0.pi-vscode', 'pi-vscode.open'],
]);

export interface IIdeNativeSessionItem {
	readonly engineId: string;
	readonly engineName: string;
	readonly resource: URI;
	readonly projectUri: URI;
	readonly label: string;
	readonly updated: number;
	readonly remoteHost?: string;
}

interface IPersistedIdeSessionEntry {
	readonly engineId: string;
	readonly engineName: string;
	readonly resource: string;
	readonly projectUri: string;
	readonly label: string;
	readonly updated: number;
	readonly remoteHost?: string;
}

interface IPersistedIdeEngineEntry {
	readonly id: string;
	readonly name: string;
	readonly description: string;
	readonly remoteHost?: string;
	readonly remoteOs?: string;
}

interface IPersistedIdeProjectSwrEntry {
	readonly engines: readonly IPersistedIdeEngineEntry[];
	readonly sessions: readonly IPersistedIdeSessionEntry[];
	readonly updatedAt: number;
}

interface IIdeProjectSwrEntry {
	readonly engines: readonly IAdeEngine[];
	readonly sessions: readonly IIdeNativeSessionItem[];
	readonly updatedAt: number;
}

export function computeIdeSessionRowsSignature(rows: readonly IdeSessionListRow[]): string {
	let sig = String(rows.length);
	for (const row of rows) {
		if (row.kind === 'group') {
			sig += `|g:${row.key}:${row.count}`;
		} else {
			const s = row.session;
			sig += `|s:${s.resource.toString()}:${s.label}:${s.updated}:${row.pinned ? 1 : 0}:${row.groupKey}:${s.remoteHost ?? ''}`;
		}
	}
	return sig;
}

export interface IIdeInstalledAgentExtensionPick extends IQuickPickItem {
	readonly kind: 'extension';
	readonly extension: IExtension;
	readonly container: ViewContainer | undefined;
}

/**
 * Pure filter guaranteeing strict separation between IDE pure-native sessions and ADE role-based sessions.
 * Any session registered in ADE's org-chart (`IAdeProjectsService.agents`) or Secretary is excluded.
 */
export function filterPureNativeIdeSessions(
	sessions: readonly IIdeNativeSessionItem[],
	adeExcludedResources: ReadonlySet<string>,
	expectedProjectUri?: URI,
): readonly IIdeNativeSessionItem[] {
	const expectedProjectKey = expectedProjectUri ? normalizeIdeProjectKey(expectedProjectUri) : undefined;
	const seen = new Set<string>();
	const filtered: IIdeNativeSessionItem[] = [];
	for (const item of sessions) {
		if (item.resource.scheme === 'aether-session') {
			continue;
		}
		if (expectedProjectKey && normalizeIdeProjectKey(item.projectUri) !== expectedProjectKey) {
			continue;
		}
		if (item.resource.scheme.startsWith('aexus-')) {
			const shortId = normalizeAdeShortEngineId(item.resource.scheme);
			if (!(ADE_REGISTERED_ENGINES as readonly string[]).includes(shortId)) {
				continue;
			}
			if (parseAdeEmployeeSessionUri(item.resource)) {
				continue;
			}
		}
		const key = item.resource.toString();
		if (adeExcludedResources.has(key) || seen.has(key)) {
			continue;
		}
		seen.add(key);
		filtered.push(item);
	}
	filtered.sort((a, b) => b.updated - a.updated);
	return filtered;
}

function formatRelativeTime(timestamp: number): string {
	if (!timestamp || !Number.isFinite(timestamp)) {
		return '';
	}
	const diffSec = Math.max(0, Math.floor((Date.now() - timestamp) / 1000));
	if (diffSec < 60) {
		return localize('ideSessionJustNow', "just now");
	}
	const diffMin = Math.floor(diffSec / 60);
	if (diffMin < 60) {
		return localize('ideSessionMinutesAgo', "{0}m ago", diffMin);
	}
	const diffHr = Math.floor(diffMin / 60);
	if (diffHr < 24) {
		return localize('ideSessionHoursAgo', "{0}h ago", diffHr);
	}
	const diffDay = Math.floor(diffHr / 24);
	if (diffDay < 30) {
		return localize('ideSessionDaysAgo', "{0}d ago", diffDay);
	}
	const d = new Date(timestamp);
	return `${d.getMonth() + 1}/${d.getDate()}`;
}

function formatProjectLocation(uri: URI): string {
	if (uri.scheme === AEXUS_SSH_SCHEME && uri.authority) {
		return `${uri.authority}:${uri.path || '/'}`;
	}
	return uri.fsPath;
}

function normalizeIdeProjectKey(uri: URI): string {
	const cleanedPath = (uri.path || '/').replace(/\/+$/, '') || '/';
	if (uri.scheme === AEXUS_SSH_SCHEME && uri.authority) {
		return uri.with({ authority: uri.authority.toLowerCase(), path: cleanedPath }).toString();
	}
	if (uri.scheme === 'file') {
		const normPath = (isMacintosh || isWindows) ? cleanedPath.toLowerCase() : cleanedPath;
		return uri.with({ path: normPath }).toString();
	}
	return uri.toString();
}

function applyEngineGlyph(el: HTMLElement, icon: URI | ThemeIcon | undefined): void {
	if (URI.isUri(icon)) {
		el.className = 'aexus-ide-engine-glyph is-svg';
		el.style.backgroundImage = asCSSUrl(icon);
	} else {
		const ti = icon ?? IDE_AGENT_ENGINE_ICON;
		el.className = `aexus-ide-engine-glyph ${ThemeIcon.asClassName(ti)}`;
		el.style.backgroundImage = '';
	}
}

export interface IIdeEmbeddedChatWidget {
	render(parent: HTMLElement): void;
	setVisible(visible: boolean): void;
	layout(height: number, width: number): void;
	setModel(model: IChatModel | undefined): void;
	focusInput(): void;
	dispose(): void;
}

export class IdeSessionsViewPane extends ViewPane {
	private rootEl: HTMLElement | undefined;
	private listShellEl: HTMLElement | undefined;
	private projectBarEl: HTMLElement | undefined;
	private searchInputEl: HTMLInputElement | undefined;
	private agentExtBtnEl: HTMLButtonElement | undefined;
	private engineFilterEl: HTMLElement | undefined;
	private listBodyEl: HTMLElement | undefined;
	private listEmptyEl: HTMLElement | undefined;
	private listHostEl: HTMLElement | undefined;
	private sessionList: WorkbenchList<IdeSessionListRow> | undefined;
	private readonly searchDebouncer = this._register(new Delayer<void>(80));
	private pinnedSessionResources = new Set<string>();

	private chatShellEl: HTMLElement | undefined;
	private chatHeaderEl: HTMLElement | undefined;
	private chatWidgetHostEl: HTMLElement | undefined;
	private chatWidget: IIdeEmbeddedChatWidget | undefined;
	private readonly chatModelRef = this._register(new MutableDisposable<IChatModelReference>());
	private readonly activeLoadCts = this._register(new MutableDisposable<CancellationTokenSource>());
	private readonly scanCts = this._register(new MutableDisposable<CancellationTokenSource>());
	private readonly filterDisposables = this._register(new DisposableStore());
	private readonly dragSessionDisposables = this._register(new MutableDisposable<DisposableStore>());
	private readonly sessionDragDisposables = this._register(new MutableDisposable<DisposableStore>());
	private readonly listDisposables = this._register(new DisposableStore());
	private readonly headerDisposables = this._register(new DisposableStore());
	private readonly chatHeaderDisposables = this._register(new DisposableStore());

	private readonly sessionsService: IAdeSessionsService | undefined;
	private readonly adeProjectsService: IAdeProjectsService | undefined;
	private readonly cloudHostService: IAdeCloudHostBackendService | undefined;
	private readonly chatService: IChatService | undefined;
	private readonly storageService: IStorageService | undefined;
	private readonly extensionService: IExtensionService | undefined;
	private readonly extensionsWorkbenchService: IExtensionsWorkbenchService | undefined;
	private readonly viewsService: IViewsService | undefined;

	private cloudHostsByAlias = new Map<string, IAdeCloudHost>();
	private addedSessionsByProject = new Map<string, IIdeNativeSessionItem[]>();
	private projectSwrCache = new Map<string, IIdeProjectSwrEntry>();
	private cachedEnginesByCloudAuthority = new Map<string, readonly IAdeEngine[]>();
	private inFlightRefresh: { readonly gen: number; readonly projectKey: string; readonly forceRefresh: boolean; readonly promise: Promise<void> } | undefined;
	private lastRenderedListSignature: string | undefined;
	private lastRenderedFilterSignature: string | undefined;
	private lastRenderedFilterFolderKey: string | undefined;
	private readonly prefetchedSessionAt = new Map<string, number>();
	private readonly hoverPrefetchDelayer = this._register(new Delayer<void>(120));
	private activeProjectOverride: URI | undefined;
	private lastScannedProjectKey: string | undefined;
	private discoveredEngines: readonly IAdeEngine[] = [];
	private customEngineOrderState: IIdeEngineOrderStorageState = { byProject: new Map(), legacyDefault: [] };
	private customSessionOrderByFolder = new Map<string, string[]>();
	private customSessionTitles = new Map<string, string>();
	private renamingSessionKey: string | undefined;
	private lastDragEndAt = 0;
	private lastSessionDragEndAt = 0;
	private currentListRows: readonly IdeSessionListRow[] = [];
	private allSessions: readonly IIdeNativeSessionItem[] = [];
	private activeEngineFilter = 'all';
	private searchQuery = '';
	private isLoadingList = false;
	private listError: string | undefined;
	private activeSession: IIdeNativeSessionItem | undefined;
	private activeChatLoading = false;
	private activeChatError: string | undefined;
	private scanGeneration = 0;
	private adeExclusionDirty = false;
	private projectRefreshDirty = false;
	private lastFollowedProjectKey: string | undefined;
	private lastWidth = 0;
	private lastHeight = 0;

	constructor(
		options: IViewPaneOptions,
		@IKeybindingService keybindingService: IKeybindingService,
		@IContextMenuService contextMenuService: IContextMenuService,
		@IConfigurationService configurationService: IConfigurationService,
		@IContextKeyService contextKeyService: IContextKeyService,
		@IViewDescriptorService viewDescriptorService: IViewDescriptorService,
		@IInstantiationService instantiationService: IInstantiationService,
		@IOpenerService openerService: IOpenerService,
		@IThemeService themeService: IThemeService,
		@IHoverService hoverService: IHoverService,
		@IProjectNavigationService private readonly projectNavigation: IProjectNavigationService,
		@IQuickInputService private readonly quickInputService: IQuickInputService,
		@IEditorService private readonly editorService: IEditorService,
		@ICommandService private readonly commandService: ICommandService,
		@INotificationService private readonly notificationService: INotificationService,
		@IUriIdentityService private readonly uriIdentityService: IUriIdentityService,
	) {
		super(options, keybindingService, contextMenuService, configurationService, contextKeyService, viewDescriptorService, instantiationService, openerService, themeService, hoverService);

		const tryGet = <T>(id: ServiceIdentifier<T>): T | undefined => instantiationService.invokeFunction(accessor => {
			try {
				return accessor.get(id);
			} catch {
				return undefined;
			}
		});
		this.sessionsService = tryGet(IAdeSessionsService);
		this.adeProjectsService = tryGet(IAdeProjectsService);
		this.cloudHostService = tryGet(IAdeCloudHostBackendService);
		this.chatService = tryGet(IChatService);
		this.storageService = tryGet(IStorageService);
		this.extensionService = tryGet(IExtensionService);
		this.extensionsWorkbenchService = tryGet(IExtensionsWorkbenchService);
		this.viewsService = tryGet(IViewsService);

		this.loadAddedSessionsFromStorage();
		this.loadPinnedSessionsFromStorage();
		this.loadEngineOrderFromStorage();
		this.loadSessionOrderFromStorage();
		this.loadCustomSessionTitlesFromStorage();
		this.loadProjectSwrCacheFromStorage();

		if (this.cloudHostService) {
			const loadHosts = () => {
				void this.cloudHostService?.listHosts().then(hosts => {
					if (this._store.isDisposed) {
						return;
					}
					const map = new Map<string, IAdeCloudHost>();
					for (const h of hosts) {
						map.set(h.alias.toLowerCase(), h);
						if (h.name) {
							map.set(h.name.toLowerCase(), h);
						}
					}
					this.cloudHostsByAlias = map;
					this.renderProjectBanner();
				}).catch(() => undefined);
			};
			loadHosts();
			if (this.cloudHostService.onDidChangeHosts) {
				this._register(this.cloudHostService.onDidChangeHosts(() => loadHosts()));
			}
		}

		const handleProjectChanged = (fromOrderEvent: boolean) => {
			if (!fromOrderEvent) {
				// Selecting a folder in the left Projects Explorer always takes precedence over any previous dropdown override.
				this.activeProjectOverride = undefined;
			} else if (this.activeProjectOverride && !this.projectNavigation.orderedProjects.some(f => this.uriIdentityService.extUri.isEqual(f.uri, this.activeProjectOverride!))) {
				this.activeProjectOverride = undefined;
			}
			const nextActive = this.resolveActiveProject();
			const nextKey = nextActive ? normalizeIdeProjectKey(nextActive.uri) : undefined;
			if (fromOrderEvent && nextKey === this.lastFollowedProjectKey) {
				return;
			}
			this.lastFollowedProjectKey = nextKey;
			if (this.activeSession) {
				const activeSessKey = normalizeIdeProjectKey(this.activeSession.projectUri);
				if (nextKey && nextKey !== activeSessKey) {
					// Switching to a different project folder must immediately sync the IDE right sidebar to that folder.
					this.activeEngineFilter = 'all';
					this.renamingSessionKey = undefined;
					if (!this.isBodyVisible()) {
						this.activeLoadCts.value?.cancel();
						this.activeSession = undefined;
						this.activeChatLoading = false;
						this.activeChatError = undefined;
						this.chatWidget?.setModel(undefined);
						this.chatWidget?.setVisible(false);
						this.chatModelRef.clear();
						if (this.chatShellEl) { this.chatShellEl.hidden = true; }
						if (this.listShellEl) { this.listShellEl.hidden = false; }
						this.projectRefreshDirty = true;
						return;
					}
					this.projectRefreshDirty = false;
					this.exitConversationView();
					return;
				}
				if (nextActive) {
					this.renderProjectBanner();
				}
				return;
			}
			this.activeEngineFilter = 'all';
			this.renamingSessionKey = undefined;
			if (!this.isBodyVisible()) {
				this.projectRefreshDirty = true;
				return;
			}
			this.projectRefreshDirty = false;
			void this.refreshSessions(false);
		};
		this._register(this.projectNavigation.onDidChangeSelectedProject(() => handleProjectChanged(false)));
		this._register(this.projectNavigation.onDidChangeProject(() => handleProjectChanged(false)));
		this._register(this.projectNavigation.onDidChangeProjectOrder(() => handleProjectChanged(true)));

		if (this.adeProjectsService) {
			this._register(this.adeProjectsService.onDidChange(kind => {
				// Keep ADE role-based sessions strictly excluded whenever ADE sessions change.
				if (kind === 'selection' || kind === 'order') {
					return;
				}
				if (!this.isBodyVisible()) {
					this.adeExclusionDirty = true;
					return;
				}
				this.adeExclusionDirty = false;
				this.renderEngineFilters();
				this.renderSessionList();
			}));
		}

		this._register(this.onDidChangeBodyVisibility(visible => {
			this.chatWidget?.setVisible(visible && Boolean(this.activeSession));
			if (visible) {
				if (this.projectRefreshDirty && !this.activeSession) {
					this.projectRefreshDirty = false;
					void this.refreshSessions(false);
					return;
				}
				if (this.adeExclusionDirty && !this.activeSession) {
					this.adeExclusionDirty = false;
					this.renderEngineFilters();
					this.renderSessionList();
				}
				const active = this.resolveActiveProject();
				const activeKey = active ? normalizeIdeProjectKey(active.uri) : undefined;
				if (!this.activeSession && !this.isLoadingList && (this.allSessions.length === 0 || (activeKey && activeKey !== this.lastScannedProjectKey))) {
					void this.refreshSessions(false);
				}
			}
		}));

		this._register(this.themeService.onDidColorThemeChange(() => {
			this.lastRenderedFilterSignature = undefined;
			this.lastRenderedListSignature = undefined;
			this.renderProjectBanner();
			this.renderEngineFilters();
			this.renderSessionList();
			if (this.activeSession) {
				this.renderActiveChatHeader();
			}
		}));
	}

	override dispose(): void {
		this.scanCts.value?.cancel();
		this.activeLoadCts.value?.cancel();
		super.dispose();
	}

	private loadAddedSessionsFromStorage(): void {
		const raw = this.storageService?.get(IDE_ADDED_SESSIONS_STORAGE_KEY, StorageScope.WORKSPACE);
		if (!raw) {
			return;
		}
		try {
			const parsed = JSON.parse(raw) as Record<string, IPersistedIdeSessionEntry[]>;
			for (const [projectKey, entries] of Object.entries(parsed)) {
				if (!Array.isArray(entries)) {
					continue;
				}
				const restored: IIdeNativeSessionItem[] = [];
				for (const e of entries) {
					if (!e || typeof e.resource !== 'string' || typeof e.engineId !== 'string') {
						continue;
					}
					restored.push({
						engineId: e.engineId,
						engineName: e.engineName || e.engineId,
						resource: URI.parse(e.resource),
						projectUri: URI.parse(e.projectUri || projectKey),
						label: e.label || e.engineId,
						updated: typeof e.updated === 'number' ? e.updated : 0,
						...(e.remoteHost ? { remoteHost: e.remoteHost } : {}),
					});
				}
				if (restored.length > 0) {
					const normalizedKey = (() => {
						try {
							return normalizeIdeProjectKey(URI.parse(projectKey));
						} catch {
							return projectKey;
						}
					})();
					const existing = this.addedSessionsByProject.get(normalizedKey) ?? [];
					this.addedSessionsByProject.set(normalizedKey, [...existing, ...restored]);
				}
			}
		} catch {
			// Ignore malformed storage data
		}
	}

	private saveAddedSessionsToStorage(): void {
		if (!this.storageService) {
			return;
		}
		const payload: Record<string, IPersistedIdeSessionEntry[]> = {};
		for (const [projectKey, items] of this.addedSessionsByProject.entries()) {
			if (items.length === 0) {
				continue;
			}
			payload[projectKey] = items.map(s => ({
				engineId: s.engineId,
				engineName: s.engineName,
				resource: s.resource.toString(),
				projectUri: s.projectUri.toString(),
				label: s.label,
				updated: s.updated,
				...(s.remoteHost ? { remoteHost: s.remoteHost } : {}),
			}));
		}
		this.storageService.store(IDE_ADDED_SESSIONS_STORAGE_KEY, JSON.stringify(payload), StorageScope.WORKSPACE, StorageTarget.USER);
	}

	private loadPinnedSessionsFromStorage(): void {
		const raw = this.storageService?.get(IDE_PINNED_SESSIONS_STORAGE_KEY, StorageScope.WORKSPACE);
		if (!raw) {
			return;
		}
		try {
			const parsed = JSON.parse(raw);
			if (Array.isArray(parsed)) {
				this.pinnedSessionResources = new Set(parsed.filter((s): s is string => typeof s === 'string'));
			}
		} catch {
			// Ignore malformed storage data
		}
	}

	private loadEngineOrderFromStorage(): void {
		const raw = this.storageService?.get(IDE_ENGINE_ORDER_STORAGE_KEY, StorageScope.PROFILE);
		this.customEngineOrderState = parseEngineOrderStorage(raw, MAX_ENGINE_ORDER_FOLDERS);
	}

	private saveEngineOrderToStorage(): void {
		this.storageService?.store(
			IDE_ENGINE_ORDER_STORAGE_KEY,
			serializeEngineOrderStorage(this.customEngineOrderState, MAX_ENGINE_ORDER_FOLDERS),
			StorageScope.PROFILE,
			StorageTarget.USER,
		);
	}

	private loadSessionOrderFromStorage(): void {
		const raw = this.storageService?.get(IDE_SESSION_ORDER_STORAGE_KEY, StorageScope.PROFILE);
		if (!raw) {
			return;
		}
		try {
			const parsed = JSON.parse(raw);
			if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
				return;
			}
			const entries = Object.entries(parsed as Record<string, unknown>);
			const bounded = entries.slice(-MAX_SESSION_ORDER_FOLDERS);
			this.customSessionOrderByFolder.clear();
			for (const [folderKey, value] of bounded) {
				if (typeof folderKey !== 'string' || !folderKey || !Array.isArray(value)) {
					continue;
				}
				const ids = value
					.filter((id): id is string => typeof id === 'string' && id.length > 0)
					.slice(0, MAX_SESSION_ORDER_IDS_PER_FOLDER);
				if (ids.length > 0) {
					this.customSessionOrderByFolder.set(folderKey, ids);
				}
			}
		} catch {
			// Ignore malformed storage data
		}
	}

	private saveSessionOrderToStorage(): void {
		if (!this.storageService) {
			return;
		}
		while (this.customSessionOrderByFolder.size > MAX_SESSION_ORDER_FOLDERS) {
			const oldestKey = this.customSessionOrderByFolder.keys().next().value;
			if (oldestKey === undefined) {
				break;
			}
			this.customSessionOrderByFolder.delete(oldestKey);
		}
		const payload: Record<string, string[]> = {};
		for (const [folderKey, ids] of this.customSessionOrderByFolder.entries()) {
			if (ids.length > 0) {
				payload[folderKey] = ids.slice(0, MAX_SESSION_ORDER_IDS_PER_FOLDER);
			}
		}
		this.storageService.store(
			IDE_SESSION_ORDER_STORAGE_KEY,
			JSON.stringify(payload),
			StorageScope.PROFILE,
			StorageTarget.USER,
		);
	}

	private loadCustomSessionTitlesFromStorage(): void {
		const raw = this.storageService?.get(IDE_CUSTOM_SESSION_TITLES_STORAGE_KEY, StorageScope.PROFILE);
		this.customSessionTitles = parseCustomSessionTitles(raw, MAX_CUSTOM_SESSION_TITLES);
	}

	private saveCustomSessionTitlesToStorage(): void {
		this.storageService?.store(
			IDE_CUSTOM_SESSION_TITLES_STORAGE_KEY,
			serializeCustomSessionTitles(this.customSessionTitles, MAX_CUSTOM_SESSION_TITLES),
			StorageScope.PROFILE,
			StorageTarget.USER,
		);
	}

	private startInlineSessionRename(session: IIdeNativeSessionItem): void {
		const sessionKey = session.resource.toString();
		if (this.renamingSessionKey === sessionKey) {
			return;
		}
		this.renamingSessionKey = sessionKey;
		this.lastRenderedListSignature = undefined;
		this.renderSessionList(this.sessionList?.scrollTop);
	}

	private cancelInlineSessionRename(): void {
		if (!this.renamingSessionKey) {
			return;
		}
		this.renamingSessionKey = undefined;
		this.lastRenderedListSignature = undefined;
		this.renderSessionList(this.sessionList?.scrollTop);
	}

	private commitInlineSessionRename(session: IIdeNativeSessionItem, rawNextTitle: string): void {
		const sessionKey = session.resource.toString();
		const trimmed = rawNextTitle.trim();
		this.renamingSessionKey = undefined;
		if (!trimmed || trimmed === session.label) {
			this.lastRenderedListSignature = undefined;
			this.renderSessionList(this.sessionList?.scrollTop);
			return;
		}
		const saved = setCustomSessionTitle(this.customSessionTitles, sessionKey, trimmed, MAX_CUSTOM_SESSION_TITLES);
		if (saved) {
			this.saveCustomSessionTitlesToStorage();
			this.allSessions = applyCustomSessionTitles(this.allSessions, this.customSessionTitles);
			for (const [projectKey, list] of this.addedSessionsByProject.entries()) {
				const updated = applyCustomSessionTitles(list, this.customSessionTitles);
				if (updated.some((item, idx) => item !== list[idx])) {
					this.addedSessionsByProject.set(projectKey, updated);
				}
			}
			let swrUpdated = false;
			for (const [projectKey, cached] of this.projectSwrCache.entries()) {
				const updated = applyCustomSessionTitles(cached.sessions, this.customSessionTitles);
				if (updated.some((item, idx) => item !== cached.sessions[idx])) {
					this.projectSwrCache.set(projectKey, { ...cached, sessions: updated });
					swrUpdated = true;
				}
			}
			if (swrUpdated) {
				this.saveProjectSwrCacheToStorage();
			}
			if (this.activeSession?.resource.toString() === sessionKey) {
				this.activeSession = { ...this.activeSession, label: saved };
				this.renderActiveChatHeader();
			}
			if (this.sessionsService?.rename) {
				void this.sessionsService.rename({
					engineId: session.engineId,
					resource: session.resource,
				}, saved).catch(() => undefined);
			}
		}
		this.lastRenderedListSignature = undefined;
		this.renderSessionList(this.sessionList?.scrollTop);
	}

	private loadProjectSwrCacheFromStorage(): void {
		const raw = this.storageService?.get(IDE_SESSIONS_SWR_CACHE_STORAGE_KEY, StorageScope.WORKSPACE);
		if (!raw) {
			return;
		}
		try {
			const parsed = JSON.parse(raw);
			if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
				return;
			}
			const entries = Object.entries(parsed as Record<string, IPersistedIdeProjectSwrEntry>).slice(-MAX_SWR_CACHED_PROJECTS);
			this.projectSwrCache.clear();
			for (const [rawKey, entry] of entries) {
				if (!rawKey || !entry || typeof entry !== 'object') {
					continue;
				}
				const normalizedKey = (() => {
					try {
						return normalizeIdeProjectKey(URI.parse(rawKey));
					} catch {
						return rawKey;
					}
				})();
				const engines: IAdeEngine[] = Array.isArray(entry.engines)
					? entry.engines
						.filter((e): e is IPersistedIdeEngineEntry => Boolean(e && typeof e.id === 'string' && e.id.length > 0))
						.map(e => ({
							id: e.id,
							name: e.name || e.id,
							description: e.description || '',
							icon: this.sessionsService?.getIcon(e.id),
							...(e.remoteHost ? { remoteHost: e.remoteHost } : {}),
							...(e.remoteOs ? { remoteOs: e.remoteOs } : {}),
						}))
					: [];
				const sessions: IIdeNativeSessionItem[] = Array.isArray(entry.sessions)
					? entry.sessions
						.slice(0, MAX_SWR_CACHED_SESSIONS_PER_PROJECT)
						.filter((s): s is IPersistedIdeSessionEntry => Boolean(s && typeof s.resource === 'string' && typeof s.engineId === 'string'))
						.map(s => ({
							engineId: s.engineId,
							engineName: s.engineName || s.engineId,
							resource: URI.parse(s.resource),
							projectUri: URI.parse(s.projectUri || normalizedKey),
							label: s.label || s.engineId,
							updated: typeof s.updated === 'number' ? s.updated : 0,
							...(s.remoteHost ? { remoteHost: s.remoteHost } : {}),
						}))
					: [];
				const updatedAt = typeof entry.updatedAt === 'number' ? entry.updatedAt : 0;
				this.projectSwrCache.set(normalizedKey, { engines, sessions, updatedAt });
				if (engines.length > 0) {
					try {
						const uri = URI.parse(normalizedKey);
						if (isCloudProjectUri(uri)) {
							this.cachedEnginesByCloudAuthority.set(uri.authority.toLowerCase(), engines);
						}
					} catch {
						// ignore
					}
				}
			}
		} catch {
			// Ignore malformed SWR cache data
		}
	}

	private saveProjectSwrCacheToStorage(): void {
		if (!this.storageService) {
			return;
		}
		while (this.projectSwrCache.size > MAX_SWR_CACHED_PROJECTS) {
			const oldestKey = this.projectSwrCache.keys().next().value;
			if (oldestKey === undefined) {
				break;
			}
			this.projectSwrCache.delete(oldestKey);
		}
		const payload: Record<string, IPersistedIdeProjectSwrEntry> = {};
		for (const [projectKey, entry] of this.projectSwrCache.entries()) {
			payload[projectKey] = {
				engines: entry.engines.map(e => ({
					id: e.id,
					name: e.name,
					description: e.description,
					...(e.remoteHost ? { remoteHost: e.remoteHost } : {}),
					...(e.remoteOs ? { remoteOs: e.remoteOs } : {}),
				})),
				sessions: entry.sessions.slice(0, MAX_SWR_CACHED_SESSIONS_PER_PROJECT).map(s => ({
					engineId: s.engineId,
					engineName: s.engineName,
					resource: s.resource.toString(),
					projectUri: s.projectUri.toString(),
					label: s.label,
					updated: s.updated,
					...(s.remoteHost ? { remoteHost: s.remoteHost } : {}),
				})),
				updatedAt: entry.updatedAt,
			};
		}
		this.storageService.store(
			IDE_SESSIONS_SWR_CACHE_STORAGE_KEY,
			JSON.stringify(payload),
			StorageScope.WORKSPACE,
			StorageTarget.MACHINE,
		);
	}

	private updateProjectSwrCache(
		projectKey: string,
		projectUri: URI,
		engines: readonly IAdeEngine[],
		sessions: readonly IIdeNativeSessionItem[],
	): void {
		this.projectSwrCache.delete(projectKey);
		this.projectSwrCache.set(projectKey, {
			engines: [...engines],
			sessions: sessions.slice(0, MAX_SWR_CACHED_SESSIONS_PER_PROJECT),
			updatedAt: Date.now(),
		});
		if (isCloudProjectUri(projectUri) && engines.length > 0) {
			this.cachedEnginesByCloudAuthority.set(projectUri.authority.toLowerCase(), [...engines]);
		}
		this.saveProjectSwrCacheToStorage();
	}

	private scheduleHoverPrefetch(session: IIdeNativeSessionItem): void {
		if (!session.remoteHost || !this.sessionsService?.prefetch) {
			return;
		}
		const key = session.resource.toString();
		const now = Date.now();
		const lastAt = this.prefetchedSessionAt.get(key) ?? 0;
		if (now - lastAt < HOVER_PREFETCH_COOLDOWN_MS) {
			return;
		}
		void this.hoverPrefetchDelayer.trigger(() => {
			if (this.prefetchedSessionAt.size > 100) {
				this.prefetchedSessionAt.clear();
			}
			this.prefetchedSessionAt.set(key, Date.now());
			void this.sessionsService?.prefetch?.(session).catch(() => undefined);
		});
	}

	private getActiveFolderOrderKey(): string | undefined {
		const project = this.resolveActiveProject();
		return project ? normalizeIdeProjectKey(project.uri) : undefined;
	}

	private getSavedEngineOrderForActiveFolder(): readonly string[] {
		return resolveEngineOrderForProject(this.customEngineOrderState, this.getActiveFolderOrderKey());
	}

	private saveEngineOrderForActiveFolder(visibleOrder: readonly string[]): void {
		updateEngineOrderForProject(this.customEngineOrderState, this.getActiveFolderOrderKey(), visibleOrder, MAX_ENGINE_ORDER_FOLDERS);
		this.saveEngineOrderToStorage();
	}

	private getSavedSessionOrderForActiveFolder(): readonly string[] {
		const folderKey = this.getActiveFolderOrderKey();
		return folderKey ? (this.customSessionOrderByFolder.get(folderKey) ?? []) : [];
	}

	private persistPinnedSessionsToStorage(): void {
		this.storageService?.store(
			IDE_PINNED_SESSIONS_STORAGE_KEY,
			JSON.stringify([...this.pinnedSessionResources]),
			StorageScope.WORKSPACE,
			StorageTarget.USER,
		);
	}

	private togglePinSession(session: IIdeNativeSessionItem): void {
		const key = session.resource.toString();
		if (this.pinnedSessionResources.has(key)) {
			this.pinnedSessionResources.delete(key);
		} else {
			this.pinnedSessionResources.add(key);
		}
		this.persistPinnedSessionsToStorage();
		this.renderSessionList();
	}

	private getAddedSessionsForProject(projectUri: URI | undefined): readonly IIdeNativeSessionItem[] {
		if (!projectUri) {
			return [];
		}
		return this.addedSessionsByProject.get(normalizeIdeProjectKey(projectUri)) ?? [];
	}

	private rememberAddedSession(projectUri: URI, session: IIdeNativeSessionItem): void {
		const key = normalizeIdeProjectKey(projectUri);
		const existing = this.addedSessionsByProject.get(key) ?? [];
		const next = [session, ...existing.filter(s => s.resource.toString() !== session.resource.toString())];
		this.addedSessionsByProject.set(key, next);
		this.saveAddedSessionsToStorage();
	}

	async focusProject(projectUri?: URI, forceRefresh = false): Promise<void> {
		if (projectUri) {
			this.activeProjectOverride = projectUri;
		} else {
			this.activeProjectOverride = undefined;
		}
		this.activeEngineFilter = 'all';
		this.exitConversationView();
		const resolved = this.resolveActiveProject();
		const key = resolved ? normalizeIdeProjectKey(resolved.uri) : undefined;
		if (forceRefresh || !key || key !== this.lastScannedProjectKey) {
			await this.refreshSessions(forceRefresh);
		}
	}

	private resolveActiveProject(): { readonly name: string; readonly uri: URI } | undefined {
		const ordered = this.projectNavigation.orderedProjects;
		if (this.activeProjectOverride) {
			const match = ordered.find(f => this.uriIdentityService.extUri.isEqual(f.uri, this.activeProjectOverride!));
			if (match) {
				return { name: match.name, uri: match.uri };
			}
			const seg = this.activeProjectOverride.path.split('/').filter(Boolean).pop() || this.activeProjectOverride.authority || 'Project';
			return { name: seg, uri: this.activeProjectOverride };
		}
		const target = this.projectNavigation.focusedProject
			?? this.projectNavigation.selectedProject
			?? ordered[0];
		return target ? { name: target.name, uri: target.uri } : undefined;
	}

	private collectAdeExcludedResources(): ReadonlySet<string> {
		const adeProjects = this.adeProjectsService;
		if (!adeProjects) {
			return new Set<string>();
		}
		const excluded = new Set<string>(adeProjects.allBoundSessionUris?.() ?? []);
		for (const agent of adeProjects.agents) {
			if (agent.session?.resource) {
				excluded.add(agent.session.resource.toString());
			}
		}
		return excluded;
	}

	private getMergedSessionsForActiveProject(): readonly IIdeNativeSessionItem[] {
		const project = this.resolveActiveProject();
		const added = this.getAddedSessionsForProject(project?.uri);
		const merged = added.length === 0 ? this.allSessions : [...this.allSessions, ...added];
		// Put live discovered sessions first so updated timestamps win, then apply persisted user custom titles.
		return applyCustomSessionTitles(merged, this.customSessionTitles);
	}

	protected override renderBody(container: HTMLElement): void {
		super.renderBody(container);
		this.rootEl = append(container, $('.aexus-ide-sessions-pane'));

		// 1. Session List Mode
		this.listShellEl = append(this.rootEl, $('.aexus-ide-sessions-list-shell'));
		this.projectBarEl = append(this.listShellEl, $('.aexus-ide-sessions-header'));

		// Row 1: Search + Installed Agent Extensions + Refresh
		const toolbar = append(this.listShellEl, $('.aexus-ide-sessions-toolbar'));
		const searchWrap = append(toolbar, $('.aexus-ide-search-wrap'));
		append(searchWrap, $('span.codicon.codicon-search.aexus-ide-search-ico', { 'aria-hidden': 'true' }));
		this.searchInputEl = append(searchWrap, $('input.aexus-ide-search-input', {
			type: 'text',
			placeholder: localize('ideSessionsSearchPlaceholder', "Filter folder sessions..."),
			'data-ide-sessions-search': 'true',
		})) as HTMLInputElement;
		this._register(addDisposableListener(this.searchInputEl, EventType.INPUT, () => {
			this.searchQuery = this.searchInputEl?.value ?? '';
			void this.searchDebouncer.trigger(() => this.renderSessionList());
		}));

		this.agentExtBtnEl = append(toolbar, $('button.aexus-ide-tool-btn.icon-only', {
			type: 'button',
			title: localize('ideOpenAgentExtensionsTip', "Open Installed Agent Extension Panel"),
			'aria-label': localize('ideOpenAgentExtensionsAria', "Open Installed Agent Extension Panel"),
			'data-ide-agent-extensions': 'true',
		})) as HTMLButtonElement;
		const agentExtIco = append(this.agentExtBtnEl, $('span', { 'aria-hidden': 'true' }));
		agentExtIco.className = ThemeIcon.asClassName(IDE_AGENT_ENGINE_ICON);
		this._register(addDisposableListener(this.agentExtBtnEl, EventType.CLICK, () => {
			void this.openInstalledAgentExtension();
		}));

		const refreshBtn = append(toolbar, $('button.aexus-ide-tool-btn.icon-only', {
			type: 'button',
			title: localize('ideSessionsRefreshTip', "Refresh historical sessions from this local or cloud folder"),
			'aria-label': localize('ideSessionsRefreshAria', "Refresh sessions"),
			'data-ide-sessions-refresh': 'true',
		})) as HTMLButtonElement;
		append(refreshBtn, $('span.codicon.codicon-refresh', { 'aria-hidden': 'true' }));
		this._register(addDisposableListener(refreshBtn, EventType.CLICK, () => {
			void this.refreshSessions(true);
		}));

		// Row 2: Dual First-Class Actions — Add Existing Session + New Session (compatible with both Local & Cloud)
		const actionBar = append(this.listShellEl, $('.aexus-ide-sessions-action-bar'));

		const addBtn = append(actionBar, $('button.aexus-ide-tool-btn.action-half', {
			type: 'button',
			title: localize('ideSessionsAddTip', "Add or attach an existing session (local or cloud, separated from ADE)"),
			'data-ide-sessions-add': 'true',
		})) as HTMLButtonElement;
		append(addBtn, $('span.codicon.codicon-history', { 'aria-hidden': 'true' }));
		append(addBtn, $('span', {}, localize('ideSessionsAddLabel', "Add Session")));
		this._register(addDisposableListener(addBtn, EventType.CLICK, () => {
			void this.addExistingNativeSession();
		}));

		const newBtn = append(actionBar, $('button.aexus-ide-tool-btn.primary.action-half', {
			type: 'button',
			title: localize('ideSessionsNewTip', "Start a new Pure Native Agent session in this local or cloud folder"),
			'data-ide-sessions-new': 'true',
		})) as HTMLButtonElement;
		append(newBtn, $('span.codicon.codicon-add', { 'aria-hidden': 'true' }));
		append(newBtn, $('span', {}, localize('ideSessionsNewLabel', "New Session")));
		this._register(addDisposableListener(newBtn, EventType.CLICK, () => {
			void this.createNewNativeSession();
		}));

		this.engineFilterEl = append(this.listShellEl, $('.aexus-ide-engine-filters'));
		this._register(addDisposableListener(this.engineFilterEl, 'wheel', (e: WheelEvent) => {
			if (!this.engineFilterEl) {
				return;
			}
			if (this.engineFilterEl.scrollWidth > this.engineFilterEl.clientWidth && Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
				e.preventDefault();
				this.engineFilterEl.scrollLeft += e.deltaY;
			}
		}, { passive: false }));
		this.listBodyEl = append(this.listShellEl, $('.aexus-ide-sessions-scroll', {
			'data-ide-sessions-list': 'true',
		}));
		this.listEmptyEl = append(this.listBodyEl, $('.aexus-ide-sessions-empty-host'));
		this.listHostEl = append(this.listBodyEl, $('.aexus-ide-sessions-vlist-host'));
		this.createVirtualizedSessionList(this.listHostEl);

		// 2. Embedded Pure-Native Chat Mode (inside the right sidebar)
		this.chatShellEl = append(this.rootEl, $('.aexus-ide-chat-shell'));
		this.chatShellEl.hidden = true;
		this.chatHeaderEl = append(this.chatShellEl, $('.aexus-ide-chat-header'));
		this.chatWidgetHostEl = append(this.chatShellEl, $('.aexus-ide-chat-widget-host'));

		this.renderProjectBanner();
		this.renderEngineFilters();
		this.renderSessionList();
		void this.refreshSessions(false);
	}

	protected override layoutBody(height: number, width: number): void {
		super.layoutBody(height, width);
		this.lastHeight = height;
		this.lastWidth = width;
		if (this.sessionList && this.listHostEl && !this.listHostEl.hidden) {
			const listHeight = this.listBodyEl?.clientHeight || Math.max(120, height - 150);
			this.sessionList.layout(listHeight, width);
		}
		if (this.chatWidget && this.chatShellEl && !this.chatShellEl.hidden) {
			const headerH = this.chatHeaderEl?.offsetHeight || 38;
			this.chatWidget.layout(Math.max(80, height - headerH), Math.max(120, width));
		}
	}

	private createVirtualizedSessionList(host: HTMLElement): void {
		const delegate: IListVirtualDelegate<IdeSessionListRow> = {
			getHeight: element => element.kind === 'group' ? 24 : 46,
			getTemplateId: element => element.kind === 'group' ? 'group' : 'session',
		};

		const groupRenderer: IListRenderer<Extract<IdeSessionListRow, { kind: 'group' }>, { labelEl: HTMLElement; countEl: HTMLElement }> = {
			templateId: 'group',
			renderTemplate: container => {
				const row = append(container, $('.aexus-ide-session-group-header'));
				const labelEl = append(row, $('span.aexus-ide-session-group-label'));
				const countEl = append(row, $('span.aexus-ide-session-group-count'));
				return { labelEl, countEl };
			},
			renderElement: (element, _index, templateData) => {
				templateData.labelEl.textContent = element.label;
				templateData.countEl.textContent = String(element.count);
			},
			disposeTemplate: () => { /* DOM owned by list */ },
		};

		interface ISessionRowTemplate {
			readonly row: HTMLElement;
			readonly iconEl: HTMLElement;
			readonly titleEl: HTMLElement;
			readonly subRow: HTMLElement;
			readonly renameBtn: HTMLButtonElement;
			readonly pinBtn: HTMLButtonElement;
			readonly popoutBtn: HTMLButtonElement;
			readonly rowDisposables: DisposableStore;
		}

		const sessionRenderer: IListRenderer<Extract<IdeSessionListRow, { kind: 'session' }>, ISessionRowTemplate> = {
			templateId: 'session',
			renderTemplate: container => {
				const row = append(container, $('.aexus-ide-session-row.aexus-ide-session-card'));
				const iconEl = append(row, $('span.aexus-ide-engine-glyph.is-row', { 'aria-hidden': 'true' }));
				const content = append(row, $('.aexus-ide-session-content'));
				const titleEl = append(content, $('.aexus-ide-session-title'));
				const subRow = append(content, $('.aexus-ide-session-sub'));
				const actionsEl = append(row, $('.aexus-ide-session-actions'));
				const renameBtn = append(actionsEl, $('button.aexus-ide-row-rename', {
					type: 'button',
					title: localize('ideRenameSessionTip', "Rename Session"),
					'aria-label': localize('ideRenameSessionAria', "Rename Session"),
				})) as HTMLButtonElement;
				append(renameBtn, $('span.codicon.codicon-edit', { 'aria-hidden': 'true' }));
				const pinBtn = append(actionsEl, $('button.aexus-ide-row-pin', {
					type: 'button',
					title: localize('idePinSession', "Pin / Unpin Session"),
				})) as HTMLButtonElement;
				append(pinBtn, $('span.codicon.codicon-pin', { 'aria-hidden': 'true' }));
				const popoutBtn = append(actionsEl, $('button.aexus-ide-row-popout', {
					type: 'button',
					title: localize('ideOpenSessionInEditorTab', "Open in Editor Tab (Pure Native)"),
				})) as HTMLButtonElement;
				append(popoutBtn, $('span.codicon.codicon-go-to-file', { 'aria-hidden': 'true' }));
				return { row, iconEl, titleEl, subRow, renameBtn, pinBtn, popoutBtn, rowDisposables: new DisposableStore() };
			},
			renderElement: (element, _index, t) => {
				t.rowDisposables.clear();
				const { session, pinned, groupKey } = element;
				const sessionKey = session.resource.toString();
				const isRenaming = this.renamingSessionKey === sessionKey;
				t.row.dataset.ideSessionResource = sessionKey;
				t.row.dataset.ideSessionEngine = session.engineId;
				t.row.dataset.ideSessionGroup = groupKey;
				t.row.classList.toggle('is-pinned', pinned);
				t.row.classList.toggle('is-renaming', isRenaming);
				t.row.title = `${session.label}\n${session.engineName}${session.remoteHost ? ` · ${session.remoteHost}` : ''}`;
				applyEngineGlyph(t.iconEl, this.sessionsService?.getIcon(session.engineId));
				clearNode(t.titleEl);
				if (isRenaming) {
					const input = append(t.titleEl, $('input.aexus-ide-session-title-input', {
						type: 'text',
						'aria-label': localize('ideRenameSessionInputAria', "Session title"),
						'data-ide-session-rename-input': sessionKey,
					})) as HTMLInputElement;
					input.value = session.label;
					let finalized = false;
					const stopBubble = (e: { stopPropagation(): void }) => e.stopPropagation();
					t.rowDisposables.add(addDisposableListener(input, 'pointerdown', stopBubble));
					t.rowDisposables.add(addDisposableListener(input, EventType.MOUSE_DOWN, stopBubble));
					t.rowDisposables.add(addDisposableListener(input, EventType.CLICK, stopBubble));
					t.rowDisposables.add(addDisposableListener(input, EventType.DBLCLICK, stopBubble));
					t.rowDisposables.add(addDisposableListener(input, EventType.KEY_DOWN, (e: KeyboardEvent) => {
						e.stopPropagation();
						if (e.isComposing || e.keyCode === 229) {
							return;
						}
						if (e.key === 'Enter') {
							e.preventDefault();
							if (!finalized) {
								finalized = true;
								this.commitInlineSessionRename(session, input.value);
							}
						} else if (e.key === 'Escape') {
							e.preventDefault();
							if (!finalized) {
								finalized = true;
								this.cancelInlineSessionRename();
							}
						}
					}));
					t.rowDisposables.add(addDisposableListener(input, EventType.BLUR, () => {
						if (!finalized) {
							finalized = true;
							this.commitInlineSessionRename(session, input.value);
						}
					}));
					const focusInput = () => {
						if (input.isConnected && this.renamingSessionKey === sessionKey) {
							input.focus({ preventScroll: true });
							input.select();
						}
					};
					const win = t.row.ownerDocument.defaultView;
					if (win) {
						win.requestAnimationFrame(focusInput);
					} else {
						focusInput();
					}
				} else {
					t.titleEl.textContent = session.label;
				}
				clearNode(t.subRow);
				append(t.subRow, $('span.aexus-ide-session-engine', {}, session.engineName));
				const rel = formatRelativeTime(session.updated);
				if (rel) {
					append(t.subRow, $('span.aexus-ide-session-sep', { 'aria-hidden': 'true' }, '·'));
					append(t.subRow, $('span.aexus-ide-session-time', {}, rel));
				}
				if (session.remoteHost) {
					append(t.subRow, $('span.aexus-ide-session-host-tag', {}, session.remoteHost));
				}
				t.renameBtn.dataset.ideSessionRename = sessionKey;
				t.pinBtn.classList.toggle('active', pinned);
				t.popoutBtn.dataset.ideSessionPopout = sessionKey;
				t.rowDisposables.add(addDisposableListener(t.renameBtn, 'pointerdown', (e: PointerEvent) => {
					e.stopPropagation();
				}));
				t.rowDisposables.add(addDisposableListener(t.renameBtn, EventType.MOUSE_DOWN, (e: MouseEvent) => {
					e.stopPropagation();
				}));
				t.rowDisposables.add(addDisposableListener(t.renameBtn, EventType.CLICK, (e: MouseEvent) => {
					e.preventDefault();
					e.stopPropagation();
					this.startInlineSessionRename(session);
				}));
				t.rowDisposables.add(addDisposableListener(t.pinBtn, 'pointerdown', (e: PointerEvent) => {
					e.stopPropagation();
				}));
				t.rowDisposables.add(addDisposableListener(t.pinBtn, EventType.MOUSE_DOWN, (e: MouseEvent) => {
					e.stopPropagation();
				}));
				t.rowDisposables.add(addDisposableListener(t.pinBtn, EventType.CLICK, (e: MouseEvent) => {
					e.stopPropagation();
					this.togglePinSession(session);
				}));
				t.rowDisposables.add(addDisposableListener(t.popoutBtn, 'pointerdown', (e: PointerEvent) => {
					e.stopPropagation();
				}));
				t.rowDisposables.add(addDisposableListener(t.popoutBtn, EventType.MOUSE_DOWN, (e: MouseEvent) => {
					e.stopPropagation();
				}));
				t.rowDisposables.add(addDisposableListener(t.popoutBtn, EventType.CLICK, (e: MouseEvent) => {
					e.stopPropagation();
					void this.openSessionInEditorTab(session);
				}));
				t.rowDisposables.add(addDisposableListener(t.row, 'pointerdown', (downEvent: PointerEvent) => {
					this.handleSessionCardPointerDown(downEvent, t.row, sessionKey);
				}));
				if (session.remoteHost) {
					t.rowDisposables.add(addDisposableListener(t.row, 'pointerenter', () => {
						this.scheduleHoverPrefetch(session);
					}));
				}
			},
			disposeTemplate: t => t.rowDisposables.dispose(),
		};

		this.sessionList = this._register(this.instantiationService.createInstance(
			WorkbenchList<IdeSessionListRow>,
			'IdeSessionsList',
			host,
			delegate,
			[groupRenderer, sessionRenderer],
			{
				accessibilityProvider: {
					getWidgetAriaLabel: () => localize('ideSessionsListAria', "IDE Agent Sessions"),
					getAriaLabel: element => element.kind === 'group' ? element.label : element.session.label,
				},
				multipleSelectionSupport: false,
				setRowLineHeight: false,
			},
		));

		this._register(this.sessionList.onDidOpen(e => {
			if (this.renamingSessionKey || this.sessionDragDisposables.value || Date.now() - this.lastSessionDragEndAt < 260) {
				return;
			}
			const item = e.element;
			if (item && item.kind === 'session') {
				void this.openSessionInSidebar(item.session);
			}
		}));
	}

	private handleSessionCardPointerDown(downEvent: PointerEvent, cardEl: HTMLElement, draggedSessionId: string): void {
		if (downEvent.button !== 0 || this.renamingSessionKey === draggedSessionId || this.sessionDragDisposables.value || !this.sessionList) {
			return;
		}
		const target = downEvent.target;
		if (target instanceof HTMLElement && target.closest('button, input, textarea, select, [contenteditable="true"], .aexus-ide-session-actions')) {
			return;
		}
		const sessionCount = this.currentListRows.reduce((acc, r) => acc + (r.kind === 'session' ? 1 : 0), 0);
		if (sessionCount <= 1) {
			return;
		}

		const list = this.sessionList;
		const listViewport = list.getHTMLElement();
		const doc = cardEl.ownerDocument;
		const win = doc.defaultView;
		const pointerId = downEvent.pointerId;
		const startClientY = downEvent.clientY;
		let currentClientY = downEvent.clientY;
		let activated = false;
		let settling = false;
		let rafId: number | undefined;
		let lastFrameTime = 0;

		interface ISessionDragCardSnapshot extends IVerticalCardDragMetrics {
			readonly rowEl: HTMLElement;
			readonly cardEl: HTMLElement;
			readonly groupKey: string;
		}

		let viewportTop = 0;
		let viewportBottom = 0;
		let initialScrollTop = 0;
		let maxScrollTop = 0;
		let fromIndex = -1;
		let minDy = 0;
		let maxDy = 0;
		let cards: ISessionDragCardSnapshot[] = [];
		let appliedShifts: number[] = [];
		let lastLayout: IVerticalCardDragLayoutResult = { toIndex: 0, shifts: [], targetOffsetY: 0 };

		const sessionDisposables = new DisposableStore();
		this.sessionDragDisposables.value = sessionDisposables;

		const cancelFrame = () => {
			if (rafId !== undefined && win) {
				win.cancelAnimationFrame(rafId);
				rafId = undefined;
			}
		};

		const releaseCapture = () => {
			try {
				if (cardEl.hasPointerCapture(pointerId)) {
					cardEl.releasePointerCapture(pointerId);
				}
			} catch {
				// Ignore if capture was already released
			}
		};

		const clearDragVisuals = () => {
			listViewport.classList.remove('is-session-reordering');
			for (const item of cards) {
				item.rowEl.classList.remove('is-session-dragging', 'is-session-settling', 'is-session-drag-sibling');
				item.cardEl.classList.remove('is-session-dragging', 'is-session-settling');
				item.rowEl.style.transform = '';
			}
		};

		sessionDisposables.add({
			dispose: () => {
				cancelFrame();
				releaseCapture();
				clearDragVisuals();
			},
		});

		const activateDrag = (): boolean => {
			const viewportRect = listViewport.getBoundingClientRect();
			viewportTop = viewportRect.top;
			viewportBottom = viewportRect.bottom;
			initialScrollTop = list.scrollTop;
			maxScrollTop = Math.max(0, list.scrollHeight - list.renderHeight);

			const renderedCards = Array.from(listViewport.querySelectorAll<HTMLElement>('.aexus-ide-session-card[data-ide-session-resource]'));
			const snapshot: ISessionDragCardSnapshot[] = [];
			for (const el of renderedCards) {
				const id = el.dataset.ideSessionResource;
				const rowEl = el.closest<HTMLElement>('.monaco-list-row');
				if (!id || !rowEl) {
					continue;
				}
				const rect = rowEl.getBoundingClientRect();
				const top = rect.top - viewportTop + initialScrollTop;
				snapshot.push({
					id,
					rowEl,
					cardEl: el,
					groupKey: el.dataset.ideSessionGroup || 'older',
					top,
					height: rect.height,
					centerY: top + rect.height / 2,
				});
			}
			snapshot.sort((a, b) => a.top - b.top);
			fromIndex = snapshot.findIndex(c => c.id === draggedSessionId);
			if (fromIndex < 0 || snapshot.length <= 1) {
				this.sessionDragDisposables.clear();
				return false;
			}

			cards = snapshot;
			const dragged = cards[fromIndex];
			const first = cards[0];
			const last = cards[cards.length - 1];
			minDy = first.top - dragged.top;
			maxDy = (last.top + last.height - dragged.height) - dragged.top;
			appliedShifts = cards.map(() => 0);
			lastLayout = { toIndex: fromIndex, shifts: appliedShifts, targetOffsetY: 0 };

			activated = true;
			try {
				cardEl.setPointerCapture(pointerId);
			} catch {
				// Ignore synthetic events without an active pointer
			}

			listViewport.classList.add('is-session-reordering');
			dragged.rowEl.classList.add('is-session-dragging');
			dragged.cardEl.classList.add('is-session-dragging');
			for (let i = 0; i < cards.length; i++) {
				if (i !== fromIndex) {
					cards[i].rowEl.classList.add('is-session-drag-sibling');
				}
			}

			// Suppress click misfire on release after an activated drag
			sessionDisposables.add(addDisposableListener(doc, EventType.CLICK, (clickEvent: MouseEvent) => {
				clickEvent.preventDefault();
				clickEvent.stopPropagation();
			}, true));

			return true;
		};

		const computeCurrentDy = (): number => {
			const scrollDelta = list.scrollTop - initialScrollTop;
			const rawDy = (currentClientY - startClientY) + scrollDelta;
			return Math.max(minDy, Math.min(maxDy, rawDy));
		};

		const applyDragPositions = () => {
			const dragged = cards[fromIndex];
			const dy = computeCurrentDy();
			dragged.rowEl.style.transform = `translate3d(0, ${dy}px, 0) scale(1.02)`;

			const draggedCenterY = dragged.centerY + dy;
			const layout = computeVerticalCardDragLayout(cards, fromIndex, draggedCenterY);
			lastLayout = layout;

			for (let i = 0; i < cards.length; i++) {
				if (i === fromIndex) {
					continue;
				}
				const shiftY = layout.shifts[i];
				if (shiftY !== appliedShifts[i]) {
					appliedShifts[i] = shiftY;
					cards[i].rowEl.style.transform = shiftY === 0
						? 'translate3d(0, 0, 0)'
						: `translate3d(0, ${shiftY}px, 0)`;
				}
			}
		};

		const EDGE_ZONE_PX = 36;
		const MAX_SCROLL_SPEED_PX_PER_SEC = 420;

		const runFrame = (now: number) => {
			rafId = undefined;
			if (!activated || settling) {
				return;
			}
			const dt = lastFrameTime > 0 ? Math.min(32, Math.max(0, now - lastFrameTime)) : 16.67;
			lastFrameTime = now;

			let autoScrolled = false;
			if (cards.length > 0 && !cards[fromIndex].rowEl.isConnected) {
				finishDrag(false);
				return;
			}
			// Bound auto-scroll strictly within the rendered card snapshot window so WorkbenchList DOM recycling
			// never detaches and reuses pooled `.monaco-list-row` nodes carrying drag transforms.
			const safeMinScrollTop = cards.length > 0 ? Math.max(0, cards[0].top) : 0;
			const safeMaxScrollTop = cards.length > 0
				? Math.min(maxScrollTop, Math.max(safeMinScrollTop, (cards[cards.length - 1].top + cards[cards.length - 1].height) - (viewportBottom - viewportTop)))
				: 0;
			if (safeMaxScrollTop > safeMinScrollTop) {
				if (currentClientY < viewportTop + EDGE_ZONE_PX && list.scrollTop > safeMinScrollTop) {
					const ratio = Math.min(1, Math.max(0, (viewportTop + EDGE_ZONE_PX - currentClientY) / EDGE_ZONE_PX));
					const delta = Math.max(1, ratio * MAX_SCROLL_SPEED_PX_PER_SEC * (dt / 1000));
					list.scrollTop = Math.max(safeMinScrollTop, list.scrollTop - delta);
					autoScrolled = list.scrollTop > safeMinScrollTop;
				} else if (currentClientY > viewportBottom - EDGE_ZONE_PX && list.scrollTop < safeMaxScrollTop) {
					const ratio = Math.min(1, Math.max(0, (currentClientY - (viewportBottom - EDGE_ZONE_PX)) / EDGE_ZONE_PX));
					const delta = Math.max(1, ratio * MAX_SCROLL_SPEED_PX_PER_SEC * (dt / 1000));
					list.scrollTop = Math.min(safeMaxScrollTop, list.scrollTop + delta);
					autoScrolled = list.scrollTop < safeMaxScrollTop;
				}
			}

			applyDragPositions();

			if (autoScrolled && win) {
				rafId = win.requestAnimationFrame(runFrame);
			} else {
				lastFrameTime = 0;
			}
		};

		const scheduleFrame = () => {
			if (rafId !== undefined) {
				return;
			}
			if (win) {
				rafId = win.requestAnimationFrame(runFrame);
			} else {
				applyDragPositions();
			}
		};

		const finishDrag = (commit: boolean) => {
			if (settling) {
				return;
			}
			if (!activated) {
				this.sessionDragDisposables.clear();
				return;
			}
			settling = true;
			cancelFrame();
			releaseCapture();
			this.lastSessionDragEndAt = Date.now();

			if (commit) {
				applyDragPositions();
			}

			const dragged = cards[fromIndex];
			const finalToIndex = commit ? lastLayout.toIndex : fromIndex;
			const targetOffsetY = commit ? lastLayout.targetOffsetY : 0;
			const targetCard = cards[finalToIndex];

			dragged.rowEl.classList.remove('is-session-dragging');
			dragged.cardEl.classList.remove('is-session-dragging');
			dragged.rowEl.classList.add('is-session-settling');
			dragged.cardEl.classList.add('is-session-settling');
			dragged.rowEl.style.transform = `translate3d(0, ${targetOffsetY}px, 0) scale(1)`;

			if (!commit) {
				for (let i = 0; i < cards.length; i++) {
					if (i !== fromIndex) {
						cards[i].rowEl.style.transform = 'translate3d(0, 0, 0)';
					}
				}
			}

			let completed = false;
			const completeSettle = () => {
				if (completed) {
					return;
				}
				completed = true;
				const preservedScrollTop = list.scrollTop;
				const shouldCommit = commit && finalToIndex !== fromIndex && Boolean(targetCard);
				this.sessionDragDisposables.clear();
				if (shouldCommit && targetCard) {
					this.commitSessionCardReorder(
						dragged.id,
						dragged.groupKey,
						targetCard.id,
						targetCard.groupKey,
						finalToIndex > fromIndex,
						preservedScrollTop,
					);
				}
			};

			sessionDisposables.add(addDisposableListener(dragged.rowEl, 'transitionend', (te: TransitionEvent) => {
				if (te.target === dragged.rowEl && te.propertyName === 'transform') {
					completeSettle();
				}
			}));

			const timeoutHandle = (win ?? globalThis).setTimeout(completeSettle, 185);
			sessionDisposables.add({
				dispose: () => (win ?? globalThis).clearTimeout(timeoutHandle),
			});
		};

		sessionDisposables.add(addDisposableListener(doc, 'pointermove', (moveEvent: PointerEvent) => {
			if (moveEvent.pointerId !== pointerId || settling) {
				return;
			}
			currentClientY = moveEvent.clientY;
			if (!activated) {
				if (Math.abs(currentClientY - startClientY) < 5) {
					return;
				}
				if (!activateDrag()) {
					return;
				}
			}
			moveEvent.preventDefault();
			scheduleFrame();
		}));

		sessionDisposables.add(addDisposableListener(doc, 'pointerup', (upEvent: PointerEvent) => {
			if (upEvent.pointerId !== pointerId) {
				return;
			}
			currentClientY = upEvent.clientY;
			finishDrag(true);
		}));

		sessionDisposables.add(addDisposableListener(doc, 'pointercancel', (cancelEvent: PointerEvent) => {
			if (cancelEvent.pointerId !== pointerId) {
				return;
			}
			finishDrag(false);
		}));

		sessionDisposables.add(addDisposableListener(cardEl, 'lostpointercapture', () => {
			finishDrag(false);
		}));

		if (win) {
			sessionDisposables.add(addDisposableListener(win, EventType.BLUR, () => {
				finishDrag(false);
			}));
		}

		sessionDisposables.add(addDisposableListener(doc, 'keydown', (keyEvent: KeyboardEvent) => {
			if (keyEvent.key === 'Escape') {
				keyEvent.preventDefault();
				finishDrag(false);
			}
		}, true));
	}

	private commitSessionCardReorder(
		draggedId: string,
		fromGroup: string,
		targetId: string,
		toGroup: string,
		insertAfter: boolean,
		preservedScrollTop: number,
	): void {
		let pinChanged = false;
		if (fromGroup !== 'pinned' && toGroup === 'pinned') {
			this.pinnedSessionResources.add(draggedId);
			pinChanged = true;
		} else if (fromGroup === 'pinned' && toGroup !== 'pinned') {
			this.pinnedSessionResources.delete(draggedId);
			pinChanged = true;
		}
		if (pinChanged) {
			this.persistPinnedSessionsToStorage();
		}

		const displayedIds = this.currentListRows
			.filter((r): r is Extract<IdeSessionListRow, { kind: 'session' }> => r.kind === 'session')
			.map(r => r.session.resource.toString());
		const reorderedVisible = reorderSessionCardIds(displayedIds, draggedId, targetId, insertAfter);
		const folderKey = this.getActiveFolderOrderKey();
		if (folderKey) {
			const prevSaved = this.customSessionOrderByFolder.get(folderKey) ?? [];
			const visibleSet = new Set(reorderedVisible);
			const mergedOrder = [
				...reorderedVisible,
				...prevSaved.filter(id => !visibleSet.has(id)),
			].slice(0, MAX_SESSION_ORDER_IDS_PER_FOLDER);
			// Refresh LRU position for this folder key
			this.customSessionOrderByFolder.delete(folderKey);
			this.customSessionOrderByFolder.set(folderKey, mergedOrder);
			this.saveSessionOrderToStorage();
		}

		this.renderSessionList(preservedScrollTop);
	}

	private renderProjectBanner(): void {
		if (!this.projectBarEl) {
			return;
		}
		this.headerDisposables.clear();
		clearNode(this.projectBarEl);

		const project = this.resolveActiveProject();
		const isRemote = Boolean(project && isCloudProjectUri(project.uri));
		const savedHost = isRemote && project ? this.cloudHostsByAlias.get(project.uri.authority.toLowerCase()) : undefined;
		const osKind = isRemote && project
			? resolveAdeOsIconKind({
				os: savedHost?.os,
				distribution: savedHost?.lastTestStatus?.remoteUname,
				hint: `${savedHost?.name ?? ''} ${savedHost?.alias ?? ''} ${savedHost?.user ?? ''} ${project.uri.authority} ${project.uri.path}`,
			})
			: resolveLocalOsIconKind();

		const projectBtn = append(this.projectBarEl, $(`button.aexus-ide-project-pill${isRemote ? '.is-remote' : '.is-local'}`, {
			type: 'button',
			'data-ide-project-os': osKind,
			'data-ide-project-remote': String(isRemote),
			title: project
				? localize('ideProjectSwitchTip', "{0}\n{1}\nClick to switch local or cloud project folder", project.name, formatProjectLocation(project.uri))
				: localize('ideNoProjectTip', "Open a local or Cloud Host folder in Explorer first"),
		})) as HTMLButtonElement;

		const osEl = append(projectBtn, $('span.aexus-ide-os-icon', { 'aria-hidden': 'true' }));
		renderAdeOsIcon(osEl, osKind, {
			baseClass: 'aexus-ide-os-icon',
			prefix: 'ade-os',
			tooltip: ADE_OS_ICON_LABELS[osKind],
		});

		const meta = append(projectBtn, $('.aexus-ide-project-meta'));
		append(meta, $('.aexus-ide-project-name', {}, project?.name ?? localize('ideNoProject', "No Project Selected")));
		append(meta, $('.aexus-ide-project-path', {}, project ? formatProjectLocation(project.uri) : localize('ideOpenFolderHint', "Select a folder in Explorer")));
		append(projectBtn, $('span.codicon.codicon-chevron-down.aexus-ide-project-chev', { 'aria-hidden': 'true' }));

		this.headerDisposables.add(addDisposableListener(projectBtn, EventType.CLICK, () => {
			void this.pickProjectFolder();
		}));

		append(this.projectBarEl, $('span.aexus-ide-native-badge', {
			'data-ide-pure-native': 'true',
			title: localize('idePureNativeBadgeTip', "Pure Native IDE Agent Sessions — zero ADE roles, compatible with both Local & Cloud folders"),
		}, localize('idePureNativeBadge', "Pure Native")));
	}

	private async pickProjectFolder(): Promise<void> {
		const folders = this.projectNavigation.orderedProjects;
		if (folders.length === 0) {
			return;
		}
		const picks = folders.map(f => ({
			label: f.name,
			description: formatProjectLocation(f.uri),
			uri: f.uri,
		}));
		const picked = await this.quickInputService.pick(picks, {
			placeHolder: localize('idePickProjectPlaceholder', "Choose a local or Cloud Host folder for Agent sessions"),
			matchOnDescription: true,
		});
		if (picked) {
			this.activeProjectOverride = picked.uri;
			if (this.projectNavigation.focusedProject) {
				this.projectNavigation.enterProject(picked.uri);
			} else {
				this.projectNavigation.selectProject(picked.uri);
			}
			this.activeEngineFilter = 'all';
			await this.refreshSessions(false);
		}
	}

	async refreshSessions(forceRefresh = false): Promise<void> {
		const project = this.resolveActiveProject();
		const projectKey = project ? normalizeIdeProjectKey(project.uri) : undefined;

		// Singleflight: coalesce concurrent non-forced refreshes for the exact same project.
		if (!forceRefresh && projectKey && this.inFlightRefresh && this.inFlightRefresh.projectKey === projectKey) {
			return this.inFlightRefresh.promise;
		}

		const gen = ++this.scanGeneration;
		this.scanCts.value?.cancel();
		const cts = this.scanCts.value = new CancellationTokenSource();

		this.renderProjectBanner();

		if (!project || !this.sessionsService || !projectKey) {
			this.inFlightRefresh = undefined;
			this.lastScannedProjectKey = undefined;
			this.discoveredEngines = [];
			this.allSessions = [];
			this.listError = undefined;
			this.isLoadingList = false;
			this.renderEngineFilters();
			this.renderSessionList();
			return;
		}

		const isRemote = isCloudProjectUri(project.uri);
		const swrHit = !forceRefresh ? this.projectSwrCache.get(projectKey) : undefined;
		const fallbackHostEngines = isRemote ? this.cachedEnginesByCloudAuthority.get(project.uri.authority.toLowerCase()) : undefined;

		if (swrHit) {
			// 0ms instant SWR render: show cached engines + sessions immediately while revalidating silently in the background.
			this.discoveredEngines = swrHit.engines;
			this.allSessions = swrHit.sessions;
			this.listError = undefined;
			this.isLoadingList = false;
			this.renderEngineFilters();
			this.renderSessionList();
		} else {
			this.allSessions = [];
			this.discoveredEngines = (fallbackHostEngines && fallbackHostEngines.length > 0) ? fallbackHostEngines : [];
			this.isLoadingList = true;
			this.listError = undefined;
			this.renderEngineFilters();
			this.renderSessionList();
		}

		const listForEngine = async (engine: IAdeEngine, remoteHost: string | undefined): Promise<IIdeNativeSessionItem[]> => {
			const items = await this.sessionsService!.list(engine.id, project.uri).catch(() => [] as readonly IAdeEngineSession[]);
			return items.map((s): IIdeNativeSessionItem => ({
				engineId: engine.id,
				engineName: engine.name,
				resource: s.resource,
				projectUri: s.projectUri,
				label: s.label,
				updated: s.updated ?? 0,
				remoteHost,
			}));
		};

		const run = (async () => {
			try {
				const initialRemoteHost = isRemote ? project.uri.authority : undefined;
				const speculativeEngines = !forceRefresh
					? (swrHit?.engines.length ? swrHit.engines : (fallbackHostEngines ?? []))
					: [];

				const probePromise: Promise<IAdeEngineProbeResult> = this.sessionsService!.probeEnginesForProject
					? this.sessionsService!.probeEnginesForProject(project.uri, { forceRefresh })
					: this.sessionsService!.getEngines(project.uri, { forceRefresh }).then(engines => ({ engines }));

				// Parallelize engine probing and session discovery whenever we have cached/host-known engines!
				const speculativeLists = new Map<string, Promise<IIdeNativeSessionItem[]>>();
				for (const engine of speculativeEngines) {
					speculativeLists.set(engine.id, listForEngine(engine, initialRemoteHost));
				}

				const probe = await probePromise;

				if (this._store.isDisposed || cts.token.isCancellationRequested || gen !== this.scanGeneration) {
					return;
				}
				if (probe.error) {
					this.lastScannedProjectKey = undefined;
					this.discoveredEngines = [];
					this.allSessions = [];
					this.listError = probe.error;
					return;
				}
				this.discoveredEngines = probe.engines;
				if (isRemote && probe.engines.length > 0) {
					this.cachedEnginesByCloudAuthority.set(project.uri.authority.toLowerCase(), probe.engines);
				}
				const remoteHost = isRemote ? (probe.remoteHost || project.uri.authority) : undefined;

				const batches = await Promise.all(
					probe.engines.map(engine => {
						const existing = speculativeLists.get(engine.id);
						if (existing && remoteHost === initialRemoteHost) {
							return existing;
						}
						return listForEngine(engine, remoteHost);
					}),
				);

				if (this._store.isDisposed || cts.token.isCancellationRequested || gen !== this.scanGeneration) {
					return;
				}
				this.lastScannedProjectKey = projectKey;
				this.allSessions = batches.flat();
				this.listError = undefined;
				this.updateProjectSwrCache(projectKey, project.uri, this.discoveredEngines, this.allSessions);
			} catch (err) {
				if (this._store.isDisposed || cts.token.isCancellationRequested || gen !== this.scanGeneration) {
					return;
				}
				this.lastScannedProjectKey = undefined;
				this.listError = err instanceof Error ? err.message : String(err);
				this.allSessions = [];
			} finally {
				if (this.inFlightRefresh?.gen === gen) {
					this.inFlightRefresh = undefined;
				}
				if (!this._store.isDisposed && gen === this.scanGeneration) {
					this.isLoadingList = false;
					this.renderEngineFilters();
					this.renderSessionList();
				}
			}
		})();

		this.inFlightRefresh = { gen, projectKey, forceRefresh, promise: run };
		return run;
	}

	private getVisiblePureSessions(): readonly IIdeNativeSessionItem[] {
		const project = this.resolveActiveProject();
		const excluded = this.collectAdeExcludedResources();
		const pure = filterPureNativeIdeSessions(this.getMergedSessionsForActiveProject(), excluded, project?.uri);
		const q = this.searchQuery.trim().toLowerCase();
		return pure.filter(item => {
			if (this.activeEngineFilter !== 'all' && item.engineId !== this.activeEngineFilter) {
				return false;
			}
			if (q && !item.label.toLowerCase().includes(q) && !item.engineName.toLowerCase().includes(q)) {
				return false;
			}
			return true;
		});
	}

	private renderEngineFilters(): void {
		if (!this.engineFilterEl) {
			return;
		}
		const project = this.resolveActiveProject();
		const excluded = this.collectAdeExcludedResources();
		const pureAll = filterPureNativeIdeSessions(this.getMergedSessionsForActiveProject(), excluded, project?.uri);

		const countsByEngine = new Map<string, number>();
		for (const item of pureAll) {
			countsByEngine.set(item.engineId, (countsByEngine.get(item.engineId) ?? 0) + 1);
		}

		const basePills: Array<{ readonly id: string; readonly label: string; readonly count: number; readonly icon?: URI | ThemeIcon }> = [
			{ id: IDE_ENGINE_FILTER_ALL_ID, label: localize('ideFilterAll', "All"), count: pureAll.length },
			...this.discoveredEngines.map(eng => ({
				id: eng.id,
				label: eng.name,
				count: countsByEngine.get(eng.id) ?? 0,
				icon: this.sessionsService?.getIcon(eng.id) ?? eng.icon,
			})),
		];
		const orderedPills = applyEnginePillOrder(basePills, this.getSavedEngineOrderForActiveFolder());
		const folderKey = this.getActiveFolderOrderKey() ?? '';
		let filterSig = `${folderKey}|${this.activeEngineFilter}`;
		for (const pill of orderedPills) {
			filterSig += `|${pill.id}:${pill.label}:${pill.count}`;
		}
		if (filterSig === this.lastRenderedFilterSignature && this.engineFilterEl.childElementCount > 0) {
			return;
		}
		const folderChanged = folderKey !== this.lastRenderedFilterFolderKey;
		this.lastRenderedFilterSignature = filterSig;
		this.lastRenderedFilterFolderKey = folderKey;

		const container = this.engineFilterEl;
		const prevScrollLeft = folderChanged ? 0 : container.scrollLeft;
		this.dragSessionDisposables.clear();
		container.classList.remove('is-reordering');
		this.filterDisposables.clear();
		clearNode(container);
		const draggableChips: Array<{ readonly id: string; readonly el: HTMLButtonElement }> = [];

		const attachPointerReorder = (chip: HTMLButtonElement, fromIndex: number) => {
			this.filterDisposables.add(addDisposableListener(chip, 'pointerdown', (downEvent: PointerEvent) => {
				if (downEvent.button !== 0 || orderedPills.length <= 1 || this.dragSessionDisposables.value) {
					return;
				}
				const pointerId = downEvent.pointerId;
				const startClientX = downEvent.clientX;
				let currentClientX = downEvent.clientX;
				let activated = false;
				let settling = false;
				let rafId: number | undefined;
				let lastFrameTime = 0;

				let containerRectLeft = 0;
				let containerRectRight = 0;
				let initialScrollLeft = 0;
				let maxScrollLeft = 0;
				let gap = 4;
				let minDx = 0;
				let maxDx = 0;
				let pills: IPillDragMetrics[] = [];
				let appliedShifts: number[] = [];
				let lastLayout: IPillDragLayoutResult = { toIndex: fromIndex, shifts: [], targetOffsetX: 0 };

				const doc = container.ownerDocument;
				const win = doc.defaultView;
				const sessionDisposables = new DisposableStore();
				this.dragSessionDisposables.value = sessionDisposables;

				const cancelFrame = () => {
					if (rafId !== undefined && win) {
						win.cancelAnimationFrame(rafId);
						rafId = undefined;
					}
				};

				const releaseCapture = () => {
					try {
						if (chip.hasPointerCapture(pointerId)) {
							chip.releasePointerCapture(pointerId);
						}
					} catch {
						// Ignore if capture was already released
					}
				};

				const clearDragVisuals = () => {
					container.classList.remove('is-reordering');
					for (const item of draggableChips) {
						item.el.classList.remove('is-dragging', 'is-settling', 'is-drag-sibling');
						item.el.style.transform = '';
					}
				};

				sessionDisposables.add({
					dispose: () => {
						cancelFrame();
						releaseCapture();
						clearDragVisuals();
					},
				});

				try {
					chip.setPointerCapture(pointerId);
				} catch {
					// Ignore synthetic events without an active pointer
				}

				const activateDrag = () => {
					activated = true;
					const containerRect = container.getBoundingClientRect();
					containerRectLeft = containerRect.left;
					containerRectRight = containerRect.right;
					initialScrollLeft = container.scrollLeft;
					maxScrollLeft = Math.max(0, container.scrollWidth - container.clientWidth);

					pills = draggableChips.map(item => {
						const rect = item.el.getBoundingClientRect();
						const left = rect.left - containerRectLeft + initialScrollLeft;
						return {
							id: item.id,
							left,
							width: rect.width,
							centerX: left + rect.width / 2,
						};
					});

					if (pills.length >= 2) {
						gap = Math.max(0, pills[1].left - (pills[0].left + pills[0].width));
					} else if (win) {
						gap = parseFloat(win.getComputedStyle(container).columnGap || '4') || 4;
					}

					const draggedMetrics = pills[fromIndex];
					const firstMetrics = pills[0];
					const lastMetrics = pills[pills.length - 1];
					minDx = firstMetrics.left - draggedMetrics.left;
					maxDx = (lastMetrics.left + lastMetrics.width - draggedMetrics.width) - draggedMetrics.left;
					appliedShifts = pills.map(() => 0);
					lastLayout = { toIndex: fromIndex, shifts: appliedShifts, targetOffsetX: 0 };

					container.classList.add('is-reordering');
					chip.classList.add('is-dragging');
					for (let i = 0; i < draggableChips.length; i++) {
						if (i !== fromIndex) {
							draggableChips[i].el.classList.add('is-drag-sibling');
						}
					}
				};

				const computeCurrentDx = (): number => {
					const scrollDeltaTotal = container.scrollLeft - initialScrollLeft;
					const rawDx = (currentClientX - startClientX) + scrollDeltaTotal;
					return Math.max(minDx, Math.min(maxDx, rawDx));
				};

				const applyDragPositions = () => {
					const dx = computeCurrentDx();
					chip.style.transform = `translate3d(${dx}px, 0, 0) scale(1.04)`;

					const draggedCenterX = pills[fromIndex].centerX + dx;
					const layout = computePillDragLayout(pills, fromIndex, draggedCenterX, gap);
					lastLayout = layout;

					for (let i = 0; i < draggableChips.length; i++) {
						if (i === fromIndex) {
							continue;
						}
						const shiftX = layout.shifts[i];
						if (shiftX !== appliedShifts[i]) {
							appliedShifts[i] = shiftX;
							draggableChips[i].el.style.transform = shiftX === 0
								? 'translate3d(0, 0, 0)'
								: `translate3d(${shiftX}px, 0, 0)`;
						}
					}
				};

				const EDGE_ZONE_PX = 36;
				const MAX_SCROLL_SPEED_PX_PER_SEC = 480;

				const runFrame = (now: number) => {
					rafId = undefined;
					if (!activated || settling) {
						return;
					}
					const dt = lastFrameTime > 0 ? Math.min(32, Math.max(0, now - lastFrameTime)) : 16.67;
					lastFrameTime = now;

					let autoScrolled = false;
					if (maxScrollLeft > 0) {
						if (currentClientX < containerRectLeft + EDGE_ZONE_PX && container.scrollLeft > 0) {
							const ratio = Math.min(1, Math.max(0, (containerRectLeft + EDGE_ZONE_PX - currentClientX) / EDGE_ZONE_PX));
							const delta = Math.max(1, ratio * MAX_SCROLL_SPEED_PX_PER_SEC * (dt / 1000));
							container.scrollLeft = Math.max(0, container.scrollLeft - delta);
							autoScrolled = container.scrollLeft > 0;
						} else if (currentClientX > containerRectRight - EDGE_ZONE_PX && container.scrollLeft < maxScrollLeft) {
							const ratio = Math.min(1, Math.max(0, (currentClientX - (containerRectRight - EDGE_ZONE_PX)) / EDGE_ZONE_PX));
							const delta = Math.max(1, ratio * MAX_SCROLL_SPEED_PX_PER_SEC * (dt / 1000));
							container.scrollLeft = Math.min(maxScrollLeft, container.scrollLeft + delta);
							autoScrolled = container.scrollLeft < maxScrollLeft;
						}
					}

					applyDragPositions();

					if (autoScrolled && win) {
						rafId = win.requestAnimationFrame(runFrame);
					} else {
						lastFrameTime = 0;
					}
				};

				const scheduleFrame = () => {
					if (rafId !== undefined) {
						return;
					}
					if (win) {
						rafId = win.requestAnimationFrame(runFrame);
					} else {
						applyDragPositions();
					}
				};

				const finishDrag = (commit: boolean) => {
					if (settling) {
						return;
					}
					if (!activated) {
						this.dragSessionDisposables.clear();
						return;
					}
					settling = true;
					cancelFrame();
					releaseCapture();
					this.lastDragEndAt = Date.now();

					if (commit) {
						applyDragPositions();
					}

					const finalToIndex = commit ? lastLayout.toIndex : fromIndex;
					const targetOffsetX = commit ? lastLayout.targetOffsetX : 0;

					chip.classList.remove('is-dragging');
					chip.classList.add('is-settling');
					chip.style.transform = `translate3d(${targetOffsetX}px, 0, 0) scale(1)`;

					if (!commit) {
						for (let i = 0; i < draggableChips.length; i++) {
							if (i !== fromIndex) {
								draggableChips[i].el.style.transform = 'translate3d(0, 0, 0)';
							}
						}
					}

					let completed = false;
					const completeSettle = () => {
						if (completed) {
							return;
						}
						completed = true;
						const shouldPersist = commit && finalToIndex !== fromIndex;
						this.dragSessionDisposables.clear();
						if (shouldPersist) {
							const nextIds = orderedPills.map(pill => pill.id);
							const [moved] = nextIds.splice(fromIndex, 1);
							nextIds.splice(finalToIndex, 0, moved);
							this.saveEngineOrderForActiveFolder(nextIds);
							this.renderEngineFilters();
						}
					};

					sessionDisposables.add(addDisposableListener(chip, 'transitionend', (te: TransitionEvent) => {
						if (te.target === chip && te.propertyName === 'transform') {
							completeSettle();
						}
					}));

					const timeoutHandle = (win ?? globalThis).setTimeout(completeSettle, 180);
					sessionDisposables.add({
						dispose: () => (win ?? globalThis).clearTimeout(timeoutHandle),
					});
				};

				sessionDisposables.add(addDisposableListener(doc, 'pointermove', (moveEvent: PointerEvent) => {
					if (moveEvent.pointerId !== pointerId || settling) {
						return;
					}
					currentClientX = moveEvent.clientX;
					if (!activated) {
						if (Math.abs(currentClientX - startClientX) <= 4) {
							return;
						}
						activateDrag();
					}
					moveEvent.preventDefault();
					scheduleFrame();
				}));

				sessionDisposables.add(addDisposableListener(doc, 'pointerup', (upEvent: PointerEvent) => {
					if (upEvent.pointerId !== pointerId) {
						return;
					}
					currentClientX = upEvent.clientX;
					finishDrag(true);
				}));

				sessionDisposables.add(addDisposableListener(doc, 'pointercancel', (cancelEvent: PointerEvent) => {
					if (cancelEvent.pointerId !== pointerId) {
						return;
					}
					finishDrag(false);
				}));

				sessionDisposables.add(addDisposableListener(chip, 'lostpointercapture', () => {
					finishDrag(false);
				}));

				if (win) {
					sessionDisposables.add(addDisposableListener(win, EventType.BLUR, () => {
						finishDrag(false);
					}));
				}

				sessionDisposables.add(addDisposableListener(doc, 'keydown', (keyEvent: KeyboardEvent) => {
					if (keyEvent.key === 'Escape') {
						keyEvent.preventDefault();
						finishDrag(false);
					}
				}, true));
			}));
		};

		const addChip = (id: string, label: string, count: number, icon?: URI | ThemeIcon, isDraggable = false) => {
			const isActive = this.activeEngineFilter === id;
			const chip = append(container, $(`button.aexus-ide-filter-chip${isActive ? '.active' : ''}${isDraggable ? '.is-draggable' : ''}`, {
				type: 'button',
				'data-ide-engine-filter': id,
			})) as HTMLButtonElement;
			if (icon) {
				const glyph = append(chip, $('span.aexus-ide-engine-glyph', { 'aria-hidden': 'true' }));
				applyEngineGlyph(glyph, icon);
			}
			append(chip, $('span.aexus-ide-filter-label', {}, label));
			append(chip, $('span.aexus-ide-filter-count', {}, String(count)));
			this.filterDisposables.add(addDisposableListener(chip, EventType.CLICK, () => {
				if (Date.now() - this.lastDragEndAt < 240) {
					return;
				}
				this.activeEngineFilter = id;
				this.renderEngineFilters();
				this.renderSessionList();
			}));

			if (isDraggable) {
				const draggableIndex = draggableChips.length;
				draggableChips.push({ id, el: chip });
				attachPointerReorder(chip, draggableIndex);
			}
		};

		const canReorder = orderedPills.length > 1;
		for (const pill of orderedPills) {
			addChip(pill.id, pill.label, pill.count, pill.icon, canReorder);
		}
		container.scrollLeft = prevScrollLeft;
	}

	private renderSessionList(preserveScrollTop?: number): void {
		if (!this.listBodyEl || !this.listEmptyEl || !this.listHostEl) {
			return;
		}
		if (this.renamingSessionKey) {
			const activeEl = this.listHostEl.ownerDocument.activeElement;
			if (activeEl instanceof HTMLElement && activeEl.classList.contains('aexus-ide-session-title-input') && this.listHostEl.contains(activeEl)) {
				return;
			}
		}
		this.sessionDragDisposables.clear();
		this.listDisposables.clear();
		clearNode(this.listEmptyEl);

		const showEmpty = (renderFn: (host: HTMLElement) => void) => {
			this.lastRenderedListSignature = undefined;
			this.listEmptyEl!.hidden = false;
			this.listHostEl!.hidden = true;
			this.currentListRows = [];
			this.sessionList?.splice(0, this.sessionList.length, []);
			renderFn(this.listEmptyEl!);
		};

		const project = this.resolveActiveProject();
		const isRemote = Boolean(project && isCloudProjectUri(project.uri));

		if (!project) {
			showEmpty(host => {
				const empty = append(host, $('.aexus-ide-empty-state'));
				append(empty, $('span.codicon.codicon-folder-opened.aexus-ide-empty-ico', { 'aria-hidden': 'true' }));
				append(empty, $('.aexus-ide-empty-title', {}, localize('ideNoFolderTitle', "No Folder Selected")));
				append(empty, $('.aexus-ide-empty-sub', {}, localize('ideNoFolderSub', "Select a local or Cloud Host folder in the left Explorer to browse, add, or create native Agent sessions.")));
			});
			return;
		}

		if (this.isLoadingList) {
			showEmpty(host => {
				const loading = append(host, $('.aexus-ide-empty-state.is-loading'));
				append(loading, $('span.codicon.codicon-loading.codicon-modifier-spin.aexus-ide-empty-ico', { 'aria-hidden': 'true' }));
				append(loading, $('.aexus-ide-empty-title', {}, isRemote
					? localize('ideScanningCloudSessions', "Scanning Agent sessions on {0}...", project.uri.authority)
					: localize('ideScanningLocalSessions', "Loading local Agent sessions...")));
				append(loading, $('.aexus-ide-empty-sub', {}, formatProjectLocation(project.uri)));
			});
			return;
		}

		if (this.listError) {
			const errorText = this.listError;
			showEmpty(host => {
				const errBox = append(host, $('.aexus-ide-empty-state.is-error'));
				append(errBox, $('span.codicon.codicon-warning.aexus-ide-empty-ico', { 'aria-hidden': 'true' }));
				append(errBox, $('.aexus-ide-empty-title', {}, localize('ideCloudScanFailed', "Could not load host sessions")));
				append(errBox, $('.aexus-ide-empty-sub', {}, errorText));
				const actions = append(errBox, $('.aexus-ide-empty-actions'));
				const retryBtn = append(actions, $('button.aexus-ide-tool-btn.primary', { type: 'button' }, localize('ideRetryScan', "Retry"))) as HTMLButtonElement;
				this.listDisposables.add(addDisposableListener(retryBtn, EventType.CLICK, () => {
					void this.refreshSessions(true);
				}));
				if (isRemote) {
					const hostsBtn = append(actions, $('button.aexus-ide-tool-btn', { type: 'button' }, localize('ideManageCloudHosts', "Cloud Hosts"))) as HTMLButtonElement;
					this.listDisposables.add(addDisposableListener(hostsBtn, EventType.CLICK, () => {
						void this.commandService.executeCommand(ADE_CLOUD_HOSTS_MANAGE_COMMAND_ID);
					}));
				}
			});
			return;
		}

		const visible = this.getVisiblePureSessions();
		if (visible.length === 0) {
			showEmpty(host => {
				const empty = append(host, $('.aexus-ide-empty-state'));
				const emptyIco = append(empty, $('span.aexus-ide-empty-ico', { 'aria-hidden': 'true' }));
				emptyIco.classList.add(...ThemeIcon.asClassNameArray(IDE_AGENT_ENGINE_ICON));
				append(empty, $('.aexus-ide-empty-title', {}, this.searchQuery.trim()
					? localize('ideNoMatchingSessions', "No matching sessions")
					: isRemote
						? localize('ideNoCloudSessionsTitle', "No historical sessions in this cloud folder")
						: localize('ideNoLocalSessionsTitle', "No historical sessions in this local folder")));
				append(empty, $('.aexus-ide-empty-sub', {}, localize('ideEmptyStartHint', "Sessions here are pure native (local & cloud) and completely separate from ADE.")));
				const actions = append(empty, $('.aexus-ide-empty-actions'));
				const addBtn = append(actions, $('button.aexus-ide-tool-btn', { type: 'button' }, localize('ideEmptyAddSessionBtn', "Add Session"))) as HTMLButtonElement;
				this.listDisposables.add(addDisposableListener(addBtn, EventType.CLICK, () => {
					void this.addExistingNativeSession();
				}));
				const createBtn = append(actions, $('button.aexus-ide-tool-btn.primary', { type: 'button' }, localize('ideStartNativeSessionBtn', "+ New Session"))) as HTMLButtonElement;
				this.listDisposables.add(addDisposableListener(createBtn, EventType.CLICK, () => {
					void this.createNewNativeSession();
				}));
			});
			return;
		}

		const wasHidden = this.listHostEl.hidden;
		this.listEmptyEl.hidden = true;
		this.listHostEl.hidden = false;
		const savedOrder = this.getSavedSessionOrderForActiveFolder();
		const rows = buildGroupedIdeSessionRows(visible, this.pinnedSessionResources, Date.now(), savedOrder);
		const nextSignature = computeIdeSessionRowsSignature(rows);
		if (preserveScrollTop === undefined && !wasHidden && nextSignature === this.lastRenderedListSignature && this.sessionList && this.sessionList.length === rows.length) {
			return;
		}
		this.lastRenderedListSignature = nextSignature;
		this.currentListRows = rows;
		this.sessionList?.splice(0, this.sessionList.length, rows);
		if (this.sessionList && this.lastWidth > 0) {
			const listHeight = this.listBodyEl.clientHeight || Math.max(120, this.lastHeight - 150);
			this.sessionList.layout(listHeight, this.lastWidth);
		}
		if (preserveScrollTop !== undefined && this.sessionList) {
			this.sessionList.scrollTop = preserveScrollTop;
		}
	}

	protected createChatWidget(host: HTMLElement): IIdeEmbeddedChatWidget {
		const scopedContext = this._register(this.contextKeyService.createScoped(host));
		ChatContextKeys.inChatEditor.bindTo(scopedContext).set(false);
		const scopedInstantiation = this._register(this.instantiationService.createChild(new ServiceCollection([IContextKeyService, scopedContext])));
		const widget = this._register(scopedInstantiation.createInstance(
			ChatWidget,
			ChatAgentLocation.Chat,
			{ viewId: this.id },
			{
				autoScroll: mode => mode !== ChatModeKind.Ask,
				renderFollowups: true,
				renderArtifactsWidget: false,
				supportsFileReferences: true,
				enableFind: true,
				rendererOptions: {
					renderTextEditsAsSummary: () => true,
					referencesExpandedWhenEmptyResponse: false,
					progressMessageAtBottomOfResponse: mode => mode !== ChatModeKind.Ask,
				},
				enableImplicitContext: true,
				enableWorkingSet: 'explicit',
				supportsChangingModes: true,
				enableSessionStateIndicator: true,
			},
			{
				listForeground: SIDE_BAR_FOREGROUND,
				listBackground: SIDE_BAR_BACKGROUND,
				overlayBackground: SIDE_BAR_BACKGROUND,
				inputEditorBackground: SIDE_BAR_BACKGROUND,
				resultEditorBackground: editorBackground,
			},
		));
		widget.render(host);
		return widget;
	}

	private ensureChatWidget(): IIdeEmbeddedChatWidget | undefined {
		if (this.chatWidget) {
			return this.chatWidget;
		}
		if (!this.chatWidgetHostEl) {
			return undefined;
		}
		this.chatWidget = this.createChatWidget(this.chatWidgetHostEl);
		return this.chatWidget;
	}

	async openSessionInSidebar(session: IIdeNativeSessionItem): Promise<void> {
		this.activeLoadCts.value?.cancel();
		// Immediately detach any previously displayed ChatModel before loading the new session
		// so prompts cannot leak into the previous conversation while SSH/history loads or fails.
		this.chatWidget?.setModel(undefined);
		this.chatModelRef.value = undefined;

		this.activeSession = session;
		this.activeChatError = undefined;
		this.activeChatLoading = true;
		if (this.listShellEl) {
			this.listShellEl.hidden = true;
		}
		if (this.chatShellEl) {
			this.chatShellEl.hidden = false;
		}
		this.renderActiveChatHeader();

		const cts = this.activeLoadCts.value = new CancellationTokenSource();

		if (!this.chatService) {
			this.activeChatLoading = false;
			this.activeChatError = localize('ideChatServiceUnavailable', "Chat service is unavailable in this environment.");
			this.renderActiveChatHeader();
			return;
		}

		try {
			// Kick off session history load immediately so remote SSH/IPC overlaps with ChatWidget creation.
			const loadPromise = this.chatService.acquireOrLoadSession(session.resource, ChatAgentLocation.Chat, cts.token, 'IdeSessionsViewPane#openSessionInSidebar');
			const widget = this.ensureChatWidget();
			widget?.setVisible(this.isBodyVisible());
			if (widget && this.lastWidth > 0 && this.lastHeight > 0) {
				const headerH = this.chatHeaderEl?.offsetHeight || 38;
				widget.layout(Math.max(80, this.lastHeight - headerH), Math.max(120, this.lastWidth));
			}

			const ref = await loadPromise;
			if (this._store.isDisposed || cts.token.isCancellationRequested || this.activeSession?.resource.toString() !== session.resource.toString()) {
				ref?.dispose();
				return;
			}
			if (!ref) {
				throw new Error(localize('ideSessionLoadReturnedEmpty', "Could not load session history from host."));
			}
			widget?.setModel(ref.object);
			this.chatModelRef.value = ref;
			widget?.focusInput();
		} catch (err) {
			if (!this._store.isDisposed && !cts.token.isCancellationRequested) {
				this.activeChatError = err instanceof Error ? err.message : String(err);
				this.notificationService.error(localize('ideOpenSessionFailed', "Failed to open native session: {0}", this.activeChatError));
			}
		} finally {
			if (!this._store.isDisposed && !cts.token.isCancellationRequested && this.activeSession?.resource.toString() === session.resource.toString()) {
				this.activeChatLoading = false;
				this.renderActiveChatHeader();
			}
		}
	}

	async openSessionInEditorTab(session: IIdeNativeSessionItem): Promise<void> {
		// Plain ChatEditorInput (NOT AdeLineageChatEditorInput, NEVER registered in IAdeProjectsService) -> 100% pure native.
		const input = this.instantiationService.createInstance(ChatEditorInput, session.resource, {
			title: { preferred: session.label },
		});
		await this.editorService.openEditor(input, { pinned: true });
	}

	exitConversationView(): void {
		this.activeLoadCts.value?.cancel();
		this.activeSession = undefined;
		this.activeChatLoading = false;
		this.activeChatError = undefined;
		this.chatWidget?.setModel(undefined);
		this.chatWidget?.setVisible(false);
		this.chatModelRef.clear();
		if (this.chatShellEl) {
			this.chatShellEl.hidden = true;
		}
		if (this.listShellEl) {
			this.listShellEl.hidden = false;
		}
		this.renderProjectBanner();
		const activeProject = this.resolveActiveProject();
		if (activeProject && normalizeIdeProjectKey(activeProject.uri) !== this.lastScannedProjectKey) {
			void this.refreshSessions(false);
		} else {
			this.renderEngineFilters();
			this.renderSessionList();
		}
	}

	private renderActiveChatHeader(): void {
		if (!this.chatHeaderEl) {
			return;
		}
		this.chatHeaderDisposables.clear();
		clearNode(this.chatHeaderEl);
		const session = this.activeSession;
		if (!session) {
			return;
		}

		const backBtn = append(this.chatHeaderEl, $('button.aexus-ide-back-btn', {
			type: 'button',
			title: localize('ideBackToSessionsTip', "Back to Agent sessions"),
			'data-ide-chat-back': 'true',
		})) as HTMLButtonElement;
		append(backBtn, $('span.codicon.codicon-arrow-left', { 'aria-hidden': 'true' }));
		append(backBtn, $('span', {}, localize('ideBackToSessionsLabel', "Sessions")));
		this.chatHeaderDisposables.add(addDisposableListener(backBtn, EventType.CLICK, () => {
			this.exitConversationView();
		}));

		const titleWrap = append(this.chatHeaderEl, $('.aexus-ide-chat-title-wrap'));
		const iconEl = append(titleWrap, $('span.aexus-ide-engine-glyph', { 'aria-hidden': 'true' }));
		applyEngineGlyph(iconEl, this.sessionsService?.getIcon(session.engineId));
		append(titleWrap, $('span.aexus-ide-chat-title', { title: session.label }, session.label));
		if (this.activeChatLoading) {
			append(titleWrap, $('span.codicon.codicon-loading.codicon-modifier-spin.aexus-ide-chat-spinner', { 'aria-hidden': 'true' }));
		} else if (session.remoteHost) {
			append(titleWrap, $('span.aexus-ide-session-host-tag', {}, session.remoteHost));
		}

		const rightBtns = append(this.chatHeaderEl, $('.aexus-ide-chat-actions'));
		const tabBtn = append(rightBtns, $('button.aexus-ide-icon-btn', {
			type: 'button',
			title: localize('idePopoutSessionTip', "Open this pure-native session in an Editor Tab"),
			'data-ide-chat-popout': 'true',
		})) as HTMLButtonElement;
		append(tabBtn, $('span.codicon.codicon-go-to-file', { 'aria-hidden': 'true' }));
		this.chatHeaderDisposables.add(addDisposableListener(tabBtn, EventType.CLICK, () => {
			void this.openSessionInEditorTab(session);
		}));

		const addBtn = append(rightBtns, $('button.aexus-ide-icon-btn', {
			type: 'button',
			title: localize('ideAddExistingSessionFromChatTip', "Add or attach an existing session"),
			'data-ide-chat-add': 'true',
		})) as HTMLButtonElement;
		append(addBtn, $('span.codicon.codicon-history', { 'aria-hidden': 'true' }));
		this.chatHeaderDisposables.add(addDisposableListener(addBtn, EventType.CLICK, () => {
			void this.addExistingNativeSession();
		}));

		const newBtn = append(rightBtns, $('button.aexus-ide-icon-btn', {
			type: 'button',
			title: localize('ideNewNativeSessionFromChatTip', "Start a new Pure Native session"),
			'data-ide-chat-new': 'true',
		})) as HTMLButtonElement;
		append(newBtn, $('span.codicon.codicon-add', { 'aria-hidden': 'true' }));
		this.chatHeaderDisposables.add(addDisposableListener(newBtn, EventType.CLICK, () => {
			void this.createNewNativeSession();
		}));

		if (this.activeChatError) {
			const errBanner = append(this.chatHeaderEl, $('.aexus-ide-chat-error-bar', {}, this.activeChatError));
			errBanner.title = this.activeChatError;
		}
	}

	private async resolveEnginesForProject(projectUri: URI, forceRefresh = false): Promise<readonly IAdeEngine[] | undefined> {
		if (!this.sessionsService) {
			return undefined;
		}
		const targetKey = normalizeIdeProjectKey(projectUri);
		if (!forceRefresh && this.discoveredEngines.length > 0 && this.lastScannedProjectKey === targetKey) {
			return this.discoveredEngines;
		}
		const probe: IAdeEngineProbeResult = this.sessionsService.probeEnginesForProject
			? await this.sessionsService.probeEnginesForProject(projectUri, { forceRefresh })
			: { engines: await this.sessionsService.getEngines(projectUri, { forceRefresh }) };
		if (this._store.isDisposed) {
			return undefined;
		}
		if (probe.error) {
			this.notificationService.error(probe.error);
			return undefined;
		}
		const currentActive = this.resolveActiveProject();
		if (currentActive && normalizeIdeProjectKey(currentActive.uri) === targetKey) {
			this.discoveredEngines = probe.engines;
		}
		return probe.engines;
	}

	private async collectInstalledCodingAgentExtensions(): Promise<IIdeInstalledAgentExtensionPick[]> {
		if (!this.extensionService || !this.extensionsWorkbenchService) {
			return [];
		}
		const [installed] = await Promise.all([
			this.extensionsWorkbenchService.queryLocal(),
			this.extensionService.whenInstalledExtensionsRegistered(),
		]);
		const codingAgents = new ExtensionIdentifierSet(
			this.extensionService.extensions.filter(isCodingAgentExtension).map(ext => ext.identifier),
		);
		const containersRegistry = Registry.as<IViewContainersRegistry>(Extensions.ViewContainersRegistry);
		const seen = new ExtensionIdentifierSet();
		const picks: IIdeInstalledAgentExtensionPick[] = [];
		for (const ext of installed) {
			if (ext.isBuiltin || ext.state !== ExtensionState.Installed) {
				continue;
			}
			if (seen.has(ext.identifier.id)) {
				continue;
			}
			const isAgent = codingAgents.has(ext.identifier.id) || isKnownCodingAgentId(ext.identifier.id);
			if (!isAgent) {
				continue;
			}
			seen.add(ext.identifier.id);
			const containers = this.viewDescriptorService.viewContainers.filter(c =>
				(c.extensionId && ExtensionIdentifier.equals(c.extensionId, ext.identifier.id))
				|| this.viewDescriptorService.getViewContainerModel(c).allViewDescriptors.some(v => ExtensionIdentifier.equals((v as ICustomViewDescriptor).extensionId, ext.identifier.id)),
			);
			containers.sort((a, b) =>
				Number(this.viewDescriptorService.getViewContainerModel(b).activeViewDescriptors.length > 0) - Number(this.viewDescriptorService.getViewContainerModel(a).activeViewDescriptors.length > 0)
				|| Number(containersRegistry.getViewContainerLocation(b) === ViewContainerLocation.AuxiliaryBar) - Number(containersRegistry.getViewContainerLocation(a) === ViewContainerLocation.AuxiliaryBar)
				|| Number(this.viewDescriptorService.getViewContainerLocation(b) === ViewContainerLocation.AuxiliaryBar) - Number(this.viewDescriptorService.getViewContainerLocation(a) === ViewContainerLocation.AuxiliaryBar),
			);
			const container = containers[0];
			const icon = container ? this.viewDescriptorService.getViewContainerModel(container).icon : IDE_AGENT_ENGINE_ICON;
			const iconUri = ext.iconUrl ? URI.parse(ext.iconUrl) : URI.isUri(icon) ? icon : undefined;
			picks.push({
				kind: 'extension',
				label: ext.displayName || ext.name,
				description: localize('ideAgentExtensionDesc', "Installed Agent Extension · {0}", ext.identifier.id),
				extension: ext,
				container,
				iconClass: !iconUri && ThemeIcon.isThemeIcon(icon) ? ThemeIcon.asClassName(icon) : undefined,
				iconPath: iconUri ? { dark: iconUri, light: iconUri } : undefined,
			});
		}
		picks.sort((a, b) => Number(Boolean(b.container)) - Number(Boolean(a.container)) || a.label.localeCompare(b.label));
		return picks;
	}

	private async launchInstalledAgentExtension(pick: IIdeInstalledAgentExtensionPick): Promise<void> {
		this.projectNavigation.bindCodingAgentProject(pick.extension.identifier.id.toLowerCase());
		if (!pick.container) {
			const launchCmd = IDE_PANEL_LESS_AGENT_LAUNCH_COMMANDS.get(pick.extension.identifier.id.toLowerCase());
			if (launchCmd && (CommandsRegistry.getCommand(launchCmd) || this.extensionService?.extensions.some(ext => ExtensionIdentifier.equals(ext.identifier, pick.extension.identifier.id)))) {
				await this.commandService.executeCommand(launchCmd);
				return;
			}
			await this.extensionsWorkbenchService?.open(pick.extension);
			return;
		}
		if (pick.container.extensionId && ExtensionIdentifier.equals(pick.container.extensionId, pick.extension.identifier.id)) {
			this.viewDescriptorService.moveViewContainerToLocation(pick.container, ViewContainerLocation.AuxiliaryBar, undefined, IDE_OPEN_SESSIONS_COMMAND_ID);
			await this.viewsService?.openViewContainer(pick.container.id, true);
		} else {
			const view = this.viewDescriptorService.getViewContainerModel(pick.container).allViewDescriptors.find(
				item => ExtensionIdentifier.equals((item as ICustomViewDescriptor).extensionId, pick.extension.identifier.id),
			);
			if (view) {
				this.viewDescriptorService.moveViewToLocation(view, ViewContainerLocation.AuxiliaryBar, IDE_OPEN_SESSIONS_COMMAND_ID);
				await this.viewsService?.openView(view.id, true);
			}
		}
	}

	async openInstalledAgentExtension(): Promise<void> {
		const picks = await this.collectInstalledCodingAgentExtensions();
		if (picks.length === 0) {
			this.notificationService.info(localize('ideNoInstalledAgentExtensions', "No third-party Coding Agent extensions installed. Use Add Session or New Session for built-in local and cloud Agent engines."));
			return;
		}
		const project = this.resolveActiveProject();
		const picked = await this.quickInputService.pick(picks, {
			placeHolder: project
				? localize('idePickAgentExtensionForProject', "Open an installed Coding Agent extension for {0}", project.name)
				: localize('idePickAgentExtension', "Open an installed Coding Agent extension"),
			matchOnDescription: true,
		});
		if (picked) {
			await this.launchInstalledAgentExtension(picked);
		}
	}

	/**
	 * Add / attach an existing Pure Native session strictly scoped to the active project folder
	 * (works for BOTH local and cloud folders):
	 *  - Pick from discovered historical sessions belonging to this project (strictly excluding ADE role sessions),
	 *  - Attach an existing session by Engine + Session ID or Name (`sessionsService.attach`),
	 *  - Or open an installed local Coding Agent extension panel.
	 */
	async addExistingNativeSession(): Promise<void> {
		const project = this.resolveActiveProject();
		if (!project || !this.sessionsService) {
			return;
		}
		const projectKey = normalizeIdeProjectKey(project.uri);
		const isCurrentProject = () => {
			if (this._store.isDisposed) {
				return false;
			}
			const active = this.resolveActiveProject();
			return Boolean(active && normalizeIdeProjectKey(active.uri) === projectKey);
		};
		const isRemote = isCloudProjectUri(project.uri);
		const engines = await this.resolveEnginesForProject(project.uri, isRemote && this.discoveredEngines.length === 0);
		if (!engines || !isCurrentProject()) {
			return;
		}
		const remoteHost = isRemote ? project.uri.authority : undefined;
		const excluded = this.collectAdeExcludedResources();

		// Strictly scope discovery to the active project folder ONLY (never pull unrelated sibling projects or host-wide sessions).
		const candidateBatches = await Promise.all(
			engines.map(async engine => {
				const folderSessions = await this.sessionsService!.list(engine.id, project.uri).catch(() => [] as readonly IAdeEngineSession[]);
				return folderSessions.map((s): IIdeNativeSessionItem => ({
					engineId: engine.id,
					engineName: engine.name,
					resource: s.resource,
					projectUri: s.projectUri,
					label: s.label,
					updated: s.updated ?? 0,
					remoteHost,
				}));
			}),
		);
		if (!isCurrentProject()) {
			return;
		}
		const scannedProjectSessions = candidateBatches.flat();
		if (scannedProjectSessions.length > 0) {
			this.allSessions = scannedProjectSessions;
			this.lastScannedProjectKey = projectKey;
			this.renderEngineFilters();
			this.renderSessionList();
		}
		const pureCandidates = filterPureNativeIdeSessions(scannedProjectSessions, excluded, project.uri);

		type AddPick =
			| (IQuickPickItem & { readonly kind: 'session'; readonly session: IIdeNativeSessionItem })
			| (IQuickPickItem & { readonly kind: 'attachById' })
			| IIdeInstalledAgentExtensionPick;

		const items: Array<AddPick | IQuickPickSeparator> = [];

		if (this.sessionsService.attach && engines.length > 0) {
			items.push({
				kind: 'attachById',
				label: `$(plug) ${localize('ideAttachByIdLabel', "Attach Existing Session by ID or Name...")}`,
				description: isRemote
					? localize('ideAttachCloudByIdDesc', "Connect to an existing CLI session in {0} on {1}", project.name, project.uri.authority)
					: localize('ideAttachLocalByIdDesc', "Connect to an existing local CLI session in {0} by ID or name", project.name),
			});
		}

		if (pureCandidates.length > 0) {
			items.push({ type: 'separator', label: localize('ideExistingProjectSessionsSeparator', "Existing Sessions in {0}", project.name) });
			for (const session of pureCandidates) {
				const icon = this.sessionsService.getIcon(session.engineId);
				const rel = formatRelativeTime(session.updated);
				const descParts = [session.engineName];
				if (rel) {
					descParts.push(rel);
				}
				items.push({
					kind: 'session',
					session,
					label: session.label,
					description: descParts.join(' · '),
					iconClass: ThemeIcon.isThemeIcon(icon) ? ThemeIcon.asClassName(icon) : undefined,
					iconPath: URI.isUri(icon) ? { dark: icon, light: icon } : undefined,
				});
			}
		}

		if (!isRemote) {
			const extPicks = await this.collectInstalledCodingAgentExtensions();
			if (extPicks.length > 0) {
				items.push({ type: 'separator', label: localize('ideInstalledAgentExtensionsSeparator', "Installed Agent Extensions") });
				items.push(...extPicks);
			}
		}

		if (items.length === 0) {
			this.notificationService.warn(localize('ideNoAddableSessions', "No existing native sessions or Agent engines found for {0}.", formatProjectLocation(project.uri)));
			return;
		}

		const picked = await this.quickInputService.pick(items, {
			placeHolder: isRemote
				? localize('ideAddCloudSessionPlaceholder', "Add or attach a session for '{0}' on '{1}' (Pure Native)", project.name, project.uri.authority)
				: localize('ideAddLocalSessionPlaceholder', "Add or attach a local session for '{0}' (Pure Native)", project.name),
			matchOnDescription: true,
		});
		if (!picked || !isCurrentProject()) {
			return;
		}

		if (picked.kind === 'extension') {
			await this.launchInstalledAgentExtension(picked);
			return;
		}

		if (picked.kind === 'session') {
			const sessionToOpen: IIdeNativeSessionItem = {
				...picked.session,
				updated: picked.session.updated || Date.now(),
			};
			this.rememberAddedSession(project.uri, sessionToOpen);
			this.allSessions = [sessionToOpen, ...this.allSessions.filter(s => s.resource.toString() !== sessionToOpen.resource.toString())];
			this.renderEngineFilters();
			this.renderSessionList();
			await this.openSessionInSidebar(sessionToOpen);
			return;
		}

		// Attach by Session ID or Name
		await this.attachSessionById(project.uri, engines);
	}

	private async attachSessionById(projectUri: URI, engines: readonly IAdeEngine[]): Promise<void> {
		if (!this.sessionsService?.attach || engines.length === 0) {
			return;
		}
		let chosen: IAdeEngine | undefined;
		if (this.activeEngineFilter !== 'all') {
			chosen = engines.find(e => e.id === this.activeEngineFilter);
		}
		if (!chosen && engines.length === 1) {
			chosen = engines[0];
		}
		if (!chosen) {
			const enginePicks: (IQuickPickItem & { readonly engine: IAdeEngine })[] = engines.map(eng => ({
				label: eng.name,
				description: eng.description,
				engine: eng,
				iconClass: ThemeIcon.isThemeIcon(eng.icon) ? ThemeIcon.asClassName(eng.icon) : undefined,
				iconPath: URI.isUri(eng.icon) ? { dark: eng.icon, light: eng.icon } : undefined,
			}));
			const pickedEngine = await this.quickInputService.pick(enginePicks, {
				placeHolder: localize('ideAttachPickEngine', "Choose the Agent engine for the session to attach"),
			});
			chosen = pickedEngine?.engine;
		}
		if (!chosen) {
			return;
		}

		const rawId = await this.quickInputService.input({
			title: localize('ideAttachSessionIdTitle', "Attach Existing {0} Session", chosen.name),
			prompt: localize('ideAttachSessionIdPrompt', "Enter the native session ID (exact or prefix) or custom name on {0}", formatProjectLocation(projectUri)),
			placeHolder: localize('ideAttachSessionIdPlaceholder', "e.g. 5f8a2c10-... or session name"),
		});
		const nativeId = rawId?.trim();
		if (!nativeId) {
			return;
		}

		const projectKey = normalizeIdeProjectKey(projectUri);
		try {
			const attached = await this.sessionsService.attach(chosen.id, nativeId, projectUri);
			if (this._store.isDisposed) {
				return;
			}
			const remoteHost = isCloudProjectUri(projectUri) ? projectUri.authority : undefined;
			const item: IIdeNativeSessionItem = {
				engineId: chosen.id,
				engineName: chosen.name,
				resource: attached.resource,
				projectUri: attached.projectUri,
				label: attached.label,
				updated: attached.updated || Date.now(),
				remoteHost,
			};
			// Strictly do NOT register in IAdeProjectsService — keep 100% pure native & isolated from ADE!
			this.rememberAddedSession(projectUri, item);
			const activeNow = this.resolveActiveProject();
			if (!activeNow || normalizeIdeProjectKey(activeNow.uri) !== projectKey) {
				return;
			}
			this.allSessions = [item, ...this.allSessions.filter(s => s.resource.toString() !== item.resource.toString())];
			this.renderEngineFilters();
			this.renderSessionList();
			await this.openSessionInSidebar(item);
		} catch (err) {
			this.notificationService.error(localize('ideAttachSessionFailed', "Failed to attach native session: {0}", err instanceof Error ? err.message : String(err)));
		}
	}

	async createNewNativeSession(): Promise<void> {
		const project = this.resolveActiveProject();
		if (!project || !this.sessionsService) {
			return;
		}
		const projectKey = normalizeIdeProjectKey(project.uri);
		const isCurrentProject = () => {
			if (this._store.isDisposed) {
				return false;
			}
			const active = this.resolveActiveProject();
			return Boolean(active && normalizeIdeProjectKey(active.uri) === projectKey);
		};
		const engines = await this.resolveEnginesForProject(project.uri);
		if (!engines || !isCurrentProject()) {
			return;
		}
		if (engines.length === 0) {
			this.notificationService.warn(localize('ideNoEnginesAvailable', "No Coding Agent CLI found for {0}.", formatProjectLocation(project.uri)));
			return;
		}

		let chosen: IAdeEngine | undefined;
		if (this.activeEngineFilter !== 'all') {
			chosen = engines.find(e => e.id === this.activeEngineFilter);
		}
		if (!chosen && engines.length === 1) {
			chosen = engines[0];
		}
		if (!chosen) {
			const picks: (IQuickPickItem & { readonly engine: IAdeEngine })[] = engines.map(eng => ({
				label: eng.name,
				description: eng.description,
				engine: eng,
				iconClass: ThemeIcon.isThemeIcon(eng.icon) ? ThemeIcon.asClassName(eng.icon) : undefined,
				iconPath: URI.isUri(eng.icon) ? { dark: eng.icon, light: eng.icon } : undefined,
			}));
			const picked = await this.quickInputService.pick(picks, {
				placeHolder: isCloudProjectUri(project.uri)
					? localize('idePickCloudEngine', "Choose a native Coding Agent on '{0}' (Pure Native, no ADE role)", project.uri.authority)
					: localize('idePickLocalEngine', "Choose a Coding Agent for '{0}' (Pure Native, no ADE role)", project.name),
			});
			chosen = picked?.engine;
		}
		if (!chosen || !isCurrentProject()) {
			return;
		}

		try {
			const created = await this.sessionsService.create(chosen.id, project.uri);
			if (!isCurrentProject()) {
				return;
			}
			const remoteHost = isCloudProjectUri(project.uri) ? project.uri.authority : undefined;
			const item: IIdeNativeSessionItem = {
				engineId: chosen.id,
				engineName: chosen.name,
				resource: created.resource,
				projectUri: created.projectUri,
				label: created.label,
				updated: created.updated || Date.now(),
				remoteHost,
			};
			// Strictly do NOT register in IAdeProjectsService — keep 100% pure native & isolated from ADE!
			this.allSessions = [item, ...this.allSessions.filter(s => s.resource.toString() !== item.resource.toString())];
			await this.openSessionInSidebar(item);
		} catch (err) {
			this.notificationService.error(localize('ideCreateNativeSessionFailed', "Failed to create native session: {0}", err instanceof Error ? err.message : String(err)));
		}
	}
}
