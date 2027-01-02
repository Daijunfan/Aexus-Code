/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { IdeSessionsViewPane } from '../../workbenchMode/browser/ideSessionsView.js';
import './media/adeActiveSessionsView.css';
import { CancellationToken } from '../../../../base/common/cancellation.js';
import { DisposableStore, MutableDisposable } from '../../../../base/common/lifecycle.js';
import { ChatAgentLocation } from '../../chat/common/constants.js';
import { AexusBuildViewContext, AexusWorkViewContext } from '../../../services/workView/common/workView.js';
import { renderSessionTrashIcon } from './adeUiGlyphs.js';
import { AdeSessionCategories, AdeSessionFilterTab, AdeSessionTier, filterName, ISessionCategory, SESSION_CATEGORIES_KEY, sessionCategoryMenu, SessionFilter, tierDisplayTitle } from './adeSessionCategories.js';
import { bindSessionReorder } from './sessionReorder.js';
import { createSidebarChat } from './sidebarChat.js';
import { asCSSUrl } from '../../../../base/browser/cssValue.js';
import { $, addDisposableListener, append, clearNode, EventHelper, EventType, getWindow, isHTMLElement } from '../../../../base/browser/dom.js';
import { IMouseEvent } from '../../../../base/browser/mouseEvent.js';
import { IAnchor } from '../../../../base/browser/ui/contextview/contextview.js';
import { reorderSessionCardIds } from '../common/sessionOrder.js';
import { adeBi } from '../common/adeLocalization.js';
import { IListRenderer, IListVirtualDelegate } from '../../../../base/browser/ui/list/list.js';
import { IAction, Separator, toAction } from '../../../../base/common/actions.js';
import { Delayer, RunOnceScheduler, Sequencer } from '../../../../base/common/async.js';
import { Codicon } from '../../../../base/common/codicons.js';
import { Event } from '../../../../base/common/event.js';
import { KeyCode } from '../../../../base/common/keyCodes.js';
import { clamp } from '../../../../base/common/numbers.js';
import { isMacintosh } from '../../../../base/common/platform.js';
import { basename, isEqual } from '../../../../base/common/resources.js';
import Severity from '../../../../base/common/severity.js';
import { ThemeIcon } from '../../../../base/common/themables.js';
import { URI } from '../../../../base/common/uri.js';
import { localize, localize2 } from '../../../../nls.js';
import { Action2, MenuId, registerAction2 } from '../../../../platform/actions/common/actions.js';
import {
	AdeCloudHostOs,
	AEXUS_SSH_SCHEME,
	IAdeCloudHost,
	IAdeCloudHostBackendService,
	isCloudProjectUri,
	resolveAdeOsIconKind,
} from '../../../../platform/ade/common/adeCloudHosts.js';
import { ADE_REGISTERED_ENGINES } from '../../../../platform/ade/common/adeModels.js';
import { ICommandService } from '../../../../platform/commands/common/commands.js';
import { IConfigurationService } from '../../../../platform/configuration/common/configuration.js';
import { ContextKeyExpr, IContextKeyService } from '../../../../platform/contextkey/common/contextkey.js';
import { IContextMenuService } from '../../../../platform/contextview/browser/contextView.js';
import { IDialogService } from '../../../../platform/dialogs/common/dialogs.js';
import { IHoverService } from '../../../../platform/hover/browser/hover.js';
import { IInstantiationService, ServiceIdentifier, ServicesAccessor } from '../../../../platform/instantiation/common/instantiation.js';
import { IKeybindingService } from '../../../../platform/keybinding/common/keybinding.js';
import { WorkbenchList } from '../../../../platform/list/browser/listService.js';
import { INotificationService } from '../../../../platform/notification/common/notification.js';
import { IOpenerService } from '../../../../platform/opener/common/opener.js';
import { IQuickInputService, IQuickPickItem } from '../../../../platform/quickinput/common/quickInput.js';
import { IStorageService, StorageScope, StorageTarget } from '../../../../platform/storage/common/storage.js';
import { IThemeService } from '../../../../platform/theme/common/themeService.js';
import { renderAdeOsIcon, resolveLocalOsIconKind } from '../../../browser/adeOsIcon.js';
import { IViewPaneOptions, ViewPane } from '../../../browser/parts/views/viewPane.js';
import { IViewDescriptorService } from '../../../common/views.js';
import { IEditorService } from '../../../services/editor/common/editorService.js';
import { ChatEditorInput } from '../../chat/browser/widgetHosts/editor/chatEditorInput.js';
import { IChatService, IChatModelReference } from '../../chat/common/chatService/chatService.js';
import { IProjectNavigationService } from '../../files/browser/projectNavigationService.js';
import {
	ADE_ACTIVE_SESSIONS_VIEW_ID,
	ADE_CLOUD_HOSTS_MANAGE_COMMAND_ID,
	IAdeProject,
	IAdeProjectsService,
} from '../common/ade.js';
import { AdeProjectContextUsageTracker, onDidUpdateAdeSessionUsage } from './adeContextUsageTracker.js';
import { agentEnginePick, agentPickerIcon, formatCompactRelativeTime } from './adeSessionPick.js';
import { nativeSessionResource } from './adeNativeEditor.js';
import { IAdeEngine, IAdeEngineSession, IAdeSessionsService, openAgentSessionInEditor, sanitizeSessionTitle, sessionDeletionTarget } from './adeSessionsService.js';

const LOCAL_HOST_ID = 'local';
const STORAGE_KEY_MONITORED_HOSTS = 'aexus.ade.activeSessions.monitoredHosts.v2';
const STORAGE_KEY_TAB = 'aexus.ade.activeSessions.tab';
const STORAGE_KEY_ORDER = 'aexus.ade.globalSessionOrder.v1';
// Earlier versions implicitly locked every session into manual order after
// one drag. Start in chronological order but retain the saved ranks.
const STORAGE_KEY_GROUP_MODE = 'aexus.ade.activeSessions.groupMode.v2';
const STORAGE_KEY_PINNED = 'aexus.ade.activeSessions.pinned.v1';
const STORAGE_KEY_CUSTOM_TITLES = 'aexus.ade.activeSessions.customTitles.v1';
const STORAGE_KEY_SWR_CACHE = 'aexus.ade.activeSessions.swrCache.v3';

const LIVE_POLL_ACTIVE_MS = 2_500;
const LIVE_POLL_IDLE_MS = 10_000;
const LOCAL_SCAN_MIN_INTERVAL_MS = 20_000;
const REMOTE_SCAN_MIN_INTERVAL_MS = 60_000;
const MAX_CACHED_SESSIONS = 240;
const MAX_CUSTOM_TITLES = 500;
const MAX_SESSIONS_PER_ENGINE = 60;
const SESSION_ROW_HEIGHT = 46;
const DEFAULT_MONITORED_HOSTS_CONFIG_KEY = 'aexus.ade.defaultMonitoredHosts';

function normalizeHostMatchKey(raw: string | undefined): string {
	return (raw ?? '').trim().toLowerCase().replace(/[\s_-]+/g, '');
}

export type { AdeSessionFilterTab, AdeSessionTier } from './adeSessionCategories.js';
export type AdeSessionGroupMode = 'status' | 'manual';

export interface IAdeGlobalSessionEntry extends IAdeEngineSession {
	readonly key: string;
	readonly engineName: string;
	readonly projectKey: string;
	readonly projectName: string;
	readonly hostId: string;
	readonly hostLabel: string;
	readonly hostOs?: string;
	readonly tier: AdeSessionTier;
	readonly updated: number;
	readonly pinned: boolean;
	readonly ctxPct?: number;
}

interface IPersistedSessionSnapshot {
	readonly engineId: string;
	readonly resource: string;
	readonly projectUri: string;
	readonly hostId: string;
	readonly label: string;
	readonly updated: number;
}

function localHostDisplayLabel(): string {
	return isMacintosh ? 'Mac' : localize('adeLocalHost', "Local");
}

function extractProjectName(uri: URI, fallback?: string): string {
	if (fallback && fallback.trim()) {
		return fallback.trim();
	}
	const cleanPath = (uri.path || '').replace(/\/+$/, '');
	if (cleanPath && cleanPath !== '/') {
		const b = basename(uri.with({ path: cleanPath }));
		if (b) {
			return b;
		}
	}
	if (uri.scheme === AEXUS_SSH_SCHEME && uri.authority) {
		return uri.authority;
	}
	return localize('adeWorkspaceFallback', "Workspace");
}

const TIER_ORDER: readonly AdeSessionFilterTab[] = ['all', 'running', 'idle'];

function findDescendantByClass(root: Element, className: string): HTMLElement | undefined {
	for (let i = 0; i < root.children.length; i++) {
		const child = root.children[i];
		if (isHTMLElement(child) && child.classList.contains(className)) {
			return child;
		}
		const nested = findDescendantByClass(child, className);
		if (nested) {
			return nested;
		}
	}
	return undefined;
}

// All sits outside the scrollable strip. Measure the slots once, before
// animating siblings, so their movement can't change the drop target.
function bindFilterReorder(button: HTMLButtonElement, strip: HTMLElement, commit: (index: number) => void): void {
	const win = getWindow(strip);
	const tabs = () => Array.from(strip.children).filter((el): el is HTMLButtonElement => el.tagName === 'BUTTON');
	const reorder = (to: number) => {
		button.remove();
		strip.insertBefore(button, strip.children[to] ?? null);
		commit(to);
		button.focus({ preventScroll: true });
		button.scrollIntoView({ block: 'nearest', inline: 'nearest' });
	};
	button.onkeydown = e => {
		if (!e.altKey || (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight')) { return; }
		EventHelper.stop(e, true);
		const to = tabs().indexOf(button) + (e.key === 'ArrowLeft' ? -1 : 1);
		if (to >= 0 && strip.children[to]) { reorder(to); }
	};
	let dragging = false;
	button.addEventListener('click', e => {
		if (dragging && e.detail) { e.stopImmediatePropagation(); }
	}, true);
	button.onpointerdown = down => {
		if (down.button !== 0 || !down.isPrimary) { return; }
		dragging = false;
		button.setPointerCapture(down.pointerId);
		const items = tabs();
		for (const item of items) {
			for (const animation of item.getAnimations()) {
				if (animation.id === 'ade-filter-settle') { animation.cancel(); }
			}
		}
		const from = items.indexOf(button);
		const bounds = strip.getBoundingClientRect();
		const startScroll = strip.scrollLeft;
		const maxScroll = strip.scrollWidth - strip.clientWidth;
		const slots = items.map(item => item.getBoundingClientRect());
		const origin = slots[from];
		const reduced = win.matchMedia('(prefers-reduced-motion: reduce)').matches || !!strip.closest('.monaco-reduce-motion, .reduce-motion');
		let pointer = down;
		let to = from;
		let frame = 0;
		let lastTime = down.timeStamp;

		const render = (now: number) => {
			frame = 0;
			const speed = clamp((Math.max(0, pointer.clientX - bounds.right + 12) + Math.min(0, pointer.clientX - bounds.left - 12)) / 12, -1, 1);
			const scroll = strip.scrollLeft;
			if (speed && maxScroll > 0 && button.isConnected) {
				strip.scrollLeft = clamp(scroll + speed * Math.min(32, now - lastTime) * .48, 0, maxScroll);
				if (strip.scrollLeft !== scroll) { frame = win.requestAnimationFrame(render); }
			}
			lastTime = now;
			const x = clamp(pointer.clientX - down.clientX, bounds.left - origin.left, bounds.right - origin.right) + strip.scrollLeft - startScroll;
			button.style.transform = `translate3d(${x}px, 0, 0) scale(${reduced ? 1 : 1.04})`;
			const next = clamp(from + Math.round(x / origin.width), 0, items.length - 1);
			if (to === next) { return; }
			for (let i = Math.min(from, to, next); i <= Math.max(from, to, next); i++) {
				if (i === from) { continue; }
				const dest = i < from && i >= next ? i + 1 : i > from && i <= next ? i - 1 : i;
				const dx = slots[dest].left - slots[i].left;
				items[i].style.transform = i === dest ? '' : `translate3d(${dx}px, 0, 0)`;
			}
			to = next;
		};
		button.onpointermove = e => {
			if (!dragging) {
				if (Math.hypot(e.clientX - down.clientX, e.clientY - down.clientY) < 4) { return; }
				dragging = true;
				button.classList.add('is-dragging');
				if (!reduced) { strip.classList.add('is-reordering'); }
			}
			pointer = e;
			if (!frame) { frame = win.requestAnimationFrame(render); }
		};
		button.onpointerup = button.onlostpointercapture = e => {
			button.onpointermove = button.onpointerup = button.onlostpointercapture = null;
			if (!dragging) { return; }
			win.cancelAnimationFrame(frame);
			if (e.type === 'pointerup') {
				pointer = e;
				render(e.timeStamp);
			} else { to = from; }
			win.cancelAnimationFrame(frame);
			// Capture the current transforms before committing, even mid-transition.
			const before = reduced ? [] : items.map(item => item.getBoundingClientRect());
			strip.classList.remove('is-reordering');
			button.classList.remove('is-dragging');
			for (const item of items) { item.style.transform = ''; }
			if (to !== from) { reorder(to); }
			const after = before.map((_, i) => items[i].getBoundingClientRect());
			before.forEach((box, i) => {
				const dx = box.left + box.width / 2 - after[i].left - after[i].width / 2;
				const dy = box.top + box.height / 2 - after[i].top - after[i].height / 2;
				if (i !== from && !dx && !dy) { return; }
				items[i].animate([
					{ transform: `translate3d(${dx}px, ${dy}px, 0) scale(${i === from ? 1.04 : 1})`, zIndex: i === from ? 2 : 1 },
					{ transform: 'none', zIndex: 1 },
				], { id: 'ade-filter-settle', duration: 170, easing: 'cubic-bezier(.22, 1, .36, 1)' });
			});
		};
	};
}

function applyEngineIcon(el: HTMLElement, icon: URI | ThemeIcon | undefined): void {
	if (URI.isUri(icon)) {
		el.className = 'ade-as-engine-icon is-svg';
		el.style.backgroundImage = asCSSUrl(icon);
	} else {
		const ti = icon ?? Codicon.sparkle;
		el.className = `ade-as-engine-icon ${ThemeIcon.asClassName(ti)}`;
		el.style.backgroundImage = '';
	}
}

function tryGetService<T>(instantiationService: IInstantiationService, id: ServiceIdentifier<T>): T | undefined {
	return instantiationService.invokeFunction(accessor => {
		try {
			return accessor.get(id);
		} catch {
			return undefined;
		}
	});
}

class ActiveSessionsListDelegate implements IListVirtualDelegate<IAdeGlobalSessionEntry> {
	getHeight(): number { return SESSION_ROW_HEIGHT; }
	getTemplateId(): string { return 'session'; }
}

interface ISessionRowTemplate {
	readonly root: HTMLElement;
	readonly engineIcon: HTMLElement;
	readonly pinIcon: HTMLElement;
	readonly titleEl: HTMLElement;
	readonly renameHost: HTMLElement;
	readonly statusTop: HTMLElement;
	readonly hoverActions: HTMLElement;
	readonly subOs: HTMLElement;
	readonly subText: HTMLElement;
	readonly rightBottom: HTMLElement;
	readonly rowDisposables: DisposableStore;
}

interface ISessionRowCallbacks {
	readonly getEngineIcon: (engineId: string) => URI | ThemeIcon | undefined;
	readonly isRenaming: (key: string) => boolean;
	readonly onCommitRename: (entry: IAdeGlobalSessionEntry, nextTitle: string) => void;
	readonly onCancelRename: () => void;
	readonly onDelete: (entry: IAdeGlobalSessionEntry) => void;
	readonly onStop: (entry: IAdeGlobalSessionEntry) => void;
	readonly onContextMenu: (entry: IAdeGlobalSessionEntry, anchor: HTMLElement | { x: number; y: number }) => void;
}

class SessionRowRenderer implements IListRenderer<IAdeGlobalSessionEntry, ISessionRowTemplate> {
	readonly templateId = 'session';

	constructor(private readonly callbacks: ISessionRowCallbacks) { }

	renderTemplate(container: HTMLElement): ISessionRowTemplate {
		const root = append(container, $('.ade-as-session-row'));
		const engineIcon = append(root, $('span.ade-as-engine-icon'));
		const main = append(root, $('.ade-as-row-main'));

		const top = append(main, $('.ade-as-row-top'));
		const titleWrap = append(top, $('.ade-as-row-title-wrap'));
		const pinIcon = append(titleWrap, $('span.ade-as-pin-ico.codicon.codicon-pinned'));
		const titleEl = append(titleWrap, $('span.ade-as-row-title'));
		const renameHost = append(titleWrap, $('span'));
		renameHost.style.display = 'none';
		renameHost.style.flex = '1 1 auto';
		renameHost.style.minWidth = '0';

		const statusTop = append(top, $('span.ade-as-status-top'));
		const hoverActions = append(top, $('span.ade-as-hover-actions'));

		const bottom = append(main, $('.ade-as-row-bottom'));
		const sub = append(bottom, $('.ade-as-row-sub'));
		const subOs = append(sub, $('span.ade-as-sub-os'));
		const subText = append(sub, $('span.ade-as-sub-text'));
		const rightBottom = append(bottom, $('span.ade-as-ctx'));

		return {
			root,
			engineIcon,
			pinIcon,
			titleEl,
			renameHost,
			statusTop,
			hoverActions,
			subOs,
			subText,
			rightBottom,
			rowDisposables: new DisposableStore(),
		};
	}

	renderElement(entry: IAdeGlobalSessionEntry, _index: number, t: ISessionRowTemplate): void {
		t.rowDisposables.clear();
		t.root.dataset.sessionKey = entry.key;
		t.root.dataset.tier = entry.tier;
		const isRenaming = this.callbacks.isRenaming(entry.key);

		applyEngineIcon(t.engineIcon, this.callbacks.getEngineIcon(entry.engineId));
		t.pinIcon.style.display = entry.pinned ? '' : 'none';

		clearNode(t.renameHost);
		if (isRenaming) {
			t.titleEl.style.display = 'none';
			t.renameHost.style.display = 'flex';
			const input = append(t.renameHost, $('input.ade-as-rename-input', {
				type: 'text',
				value: entry.label,
				'aria-label': localize('adeRenameSessionAria', "Rename session"),
			})) as HTMLInputElement;
			let finished = false;
			let readyForBlur = false;
			const commit = () => {
				if (finished) { return; }
				finished = true;
				this.callbacks.onCommitRename(entry, input.value);
			};
			const cancel = () => {
				if (finished) { return; }
				finished = true;
				this.callbacks.onCancelRename();
			};
			t.rowDisposables.add(addDisposableListener(input, EventType.CLICK, e => e.stopPropagation()));
			t.rowDisposables.add(addDisposableListener(input, EventType.MOUSE_DOWN, e => e.stopPropagation()));
			t.rowDisposables.add(addDisposableListener(input, EventType.KEY_DOWN, e => {
				e.stopPropagation();
				if (e.isComposing || e.keyCode === 229) {
					return;
				}
				if (e.key === 'Enter') {
					EventHelper.stop(e, true);
					commit();
				} else if (e.key === 'Escape') {
					EventHelper.stop(e, true);
					cancel();
				}
			}));
			// Scrolling can blur a recycled row during layout. Finish after the list releases it.
			t.rowDisposables.add(addDisposableListener(input, EventType.BLUR, () => {
				if (!readyForBlur || finished) { return; }
				queueMicrotask(() => {
					if (finished) { return; }
					if (input.value.trim() === entry.label) { cancel(); }
					else { commit(); }
				});
			}));
			const win = getWindow(input);
			win.requestAnimationFrame(() => {
				if (finished || !input.isConnected) { return; }
				input.focus({ preventScroll: true });
				input.select();
				readyForBlur = true;
			});
		} else {
			t.titleEl.style.display = '';
			t.renameHost.style.display = 'none';
			t.titleEl.textContent = entry.label;
		}

		const details = [entry.label, [entry.engineName, entry.model, entry.hostLabel, entry.projectName].filter(Boolean).join(' · ')];
		if (entry.wakeAt) {
			details.push(adeBi('Scheduled to resume at ', '定时唤醒时间 ') + new Date(entry.wakeAt).toLocaleTimeString());
		} else if (entry.nativePending) { details.push(adeBi('The engine reports pending work', '引擎仍有待办任务')); }
		if (entry.parentResource) {
			details.push(adeBi('Parent', '父会话') + ' · ' + (entry.parentId || entry.parentResource.path));
			if (entry.taskId) { details.push(adeBi('Opens the parent conversation', '点击打开父会话')); }
		}
		t.root.title = details.join('\n');

		// Sub-line: OS icon (remote hosts) + "Host · Project [· PID]"
		clearNode(t.subOs);
		if (entry.hostId !== LOCAL_HOST_ID) {
			t.subOs.style.display = '';
			const osKind = resolveAdeOsIconKind({ os: entry.hostOs as AdeCloudHostOs | undefined, hint: entry.hostLabel });
			renderAdeOsIcon(t.subOs, osKind, { baseClass: 'ade-as-sub-os', prefix: 'ade-os' });
		} else {
			t.subOs.style.display = 'none';
		}

		const localWorker = entry.parentResource && entry.hostId === LOCAL_HOST_ID;
		const subParts = [localWorker ? adeBi('Worker', '子任务') : entry.hostLabel, entry.projectName];
		if (entry.model && !entry.label.includes(entry.model)) { subParts.push(entry.model); }
		else if (entry.externalTurn && !entry.parentResource) { subParts.push(localize('adeExternalTurn', "External")); }
		t.subText.textContent = subParts.join(' · ');

		// Right top status indicator or relative time
		clearNode(t.statusTop);
		const relTime = formatCompactRelativeTime(entry.updated);
		append(t.statusTop, $('span.ade-as-status-dot.is-' + entry.tier, { title: tierDisplayTitle(entry.tier) }));
		if (entry.tier !== 'idle') {
			append(t.statusTop, $('span.ade-as-status-label.is-' + entry.tier, {}, tierDisplayTitle(entry.tier)));
		}
		if (relTime && (entry.tier === 'idle' || Date.now() - entry.updated >= 60_000)) {
			append(t.statusTop, $('span.ade-as-time', {}, (entry.tier === 'idle' ? '' : '· ') + relTime));
		}

		// Right bottom context usage badge (e.g. "CTX 12%")
		if (typeof entry.ctxPct === 'number' && entry.ctxPct > 0) {
			t.rightBottom.textContent = `CTX ${entry.ctxPct}%`;
			t.rightBottom.style.display = '';
		} else {
			t.rightBottom.textContent = '';
			t.rightBottom.style.display = 'none';
		}

		// Hover quick actions
		clearNode(t.hoverActions);
		if (!entry.externalTurn && (entry.tier === 'running' || entry.waiting)) {
			const stopBtn = append(t.hoverActions, $('button.ade-as-row-btn.is-stop', {
				type: 'button',
				title: localize('adeStopSessionBtn', "Stop Session"),
				'aria-label': localize('adeStopSessionAria', "Stop session {0}", entry.label),
			})) as HTMLButtonElement;
			append(stopBtn, $('span.codicon.codicon-debug-stop'));
			t.rowDisposables.add(addDisposableListener(stopBtn, EventType.CLICK, e => {
				EventHelper.stop(e, true);
				this.callbacks.onStop(entry);
			}));
		}

		if (!isRenaming && !entry.parentResource && !entry.externalTurn && entry.tier === 'idle' && !entry.waiting) {
			const remove = append(t.hoverActions, $('button.ade-as-row-btn.is-delete', {
				type: 'button', title: adeBi('Delete Session…', '删除会话…'),
				'aria-label': adeBi('Delete session “' + entry.label + '”', '删除会话“{0}”', entry.label),
			}));
			renderSessionTrashIcon(remove);
			for (const type of ['pointerdown', EventType.MOUSE_DOWN, EventType.KEY_DOWN]) {
				t.rowDisposables.add(addDisposableListener(remove, type, e => e.stopPropagation()));
			}
			t.rowDisposables.add(addDisposableListener(remove, EventType.CLICK, e => {
				EventHelper.stop(e, true);
				this.callbacks.onDelete(entry);
			}));
		}

		const moreBtn = append(t.hoverActions, $('button.ade-as-row-btn', {
			type: 'button',
			title: localize('adeMoreSessionBtn', "More Actions..."),
			'aria-label': localize('adeMoreSessionAria', "More actions for session {0}", entry.label),
		})) as HTMLButtonElement;
		append(moreBtn, $('span.codicon.codicon-ellipsis'));
		t.rowDisposables.add(addDisposableListener(moreBtn, EventType.CLICK, e => {
			EventHelper.stop(e, true);
			this.callbacks.onContextMenu(entry, moreBtn);
		}));
	}

	disposeTemplate(templateData: ISessionRowTemplate): void {
		templateData.rowDisposables.dispose();
	}
}

/**
 * ADE Right Sidebar (`AdeActiveSessionsViewPane`):
 * Global view of ALL running and historical coding agent sessions across ALL projects,
 * ALL monitored hosts (local + remote SSH cloud hosts), and ALL registered engines.
 */
interface SecretarySidebar {
	readonly view: 'nexus';
	readonly close: () => void;
}

export class AdeActiveSessionsViewPane extends ViewPane {
	static readonly ID = ADE_ACTIVE_SESSIONS_VIEW_ID;

	private progressEl: HTMLElement | undefined;
	private hostsLabelEl: HTMLElement | undefined;
	private openCategoryBtn?: HTMLButtonElement;
	private refreshIconEl: HTMLElement | undefined;
	private filterTabs!: HTMLElement;
	categories: AdeSessionCategories;
	private readonly filterTabButtons = new Map<SessionFilter, HTMLButtonElement>();
	private listBodyEl: HTMLElement | undefined;
	private listHostEl: HTMLElement | undefined;
	private emptyEl: HTMLElement | undefined;
	private list: WorkbenchList<IAdeGlobalSessionEntry> | undefined;

	private readonly searchDebouncer = this._register(new Delayer<void>(70));
	private readonly livePollScheduler: RunOnceScheduler;
	private readonly rebuildScheduler: RunOnceScheduler;
	private readonly usageTracker: AdeProjectContextUsageTracker | undefined;

	private readonly adeProjects: IAdeProjectsService | undefined;
	private readonly projectNavigation: IProjectNavigationService | undefined;
	private readonly adeSessions: IAdeSessionsService | undefined;
	private readonly cloudHosts: IAdeCloudHostBackendService | undefined;
	private readonly chatService: IChatService | undefined;
	private readonly storageService: IStorageService | undefined;

	private knownHosts: IAdeCloudHost[] = [];
	private monitoredHosts: Set<string> | undefined; // undefined => automatic (local + configured default hosts)
	private discoveredLocalSessions: IAdeEngineSession[] = [];
	private discoveredRemoteSessionsByHost = new Map<string, IAdeEngineSession[]>();
	private liveActivity = new Map<string, AdeSessionTier>();
	private liveSessions: readonly IAdeEngineSession[] = [];
	private readonly openTabFirstSeenAt = new Map<string, number>();
	private readonly openTabInfoCache = new Map<string, { readonly projectUri: URI; readonly label?: string }>();
	private readonly openTabInfoInFlight = new Set<string>();

	private pinnedKeys = new Set<string>();
	private customTitles = new Map<string, string>();
	private readonly customTitlesSaveScheduler = this._register(new RunOnceScheduler(() => this.persistCustomTitles(), 250));
	private activeFilter: SessionFilter = 'all';
	private manualOrder: string[] = [];
	private visibleKeys: string[] = [];
	private chat?: ReturnType<typeof createSidebarChat>;
	private readonly model = this._register(new MutableDisposable<IChatModelReference>());
	private listArea!: HTMLElement;
	private chatArea!: HTMLElement;
	private chatHost!: HTMLElement;
	private secretaryButton!: HTMLButtonElement;
	private projectButton?: HTMLButtonElement;
	private projectArea?: HTMLElement;
	private projectPane?: IdeSessionsViewPane;
	private sessionsButton!: HTMLButtonElement;
	private chatHeader!: HTMLElement;
	private chatLoad = 0;
	private activeResource?: URI;
	private releasedSecretaryResource?: URI;
	private pendingSecretaryOpen?: Promise<IAdeEngineSession | undefined>;
	private catalog: IAdeEngineSession[] = [];
	private secretaryLoad = 0;
	private readonly openingSecretary = new Sequencer();
	private readonly secretaryDrafts = new Map<string, string>();
	private readonly sidebar?: SecretarySidebar;

	private groupMode: AdeSessionGroupMode = 'status';
	private searchQuery = '';
	private searchInputEl: HTMLInputElement | undefined;
	private renamingKey: string | undefined;
	private renamingCategory: ISessionCategory | undefined;
	private suppressOpenUntil = 0;
	private pendingRebuildAfterRename = false;
	private reordering = false;

	private allEntries: IAdeGlobalSessionEntry[] = [];
	private readonly pendingDeleteKeys = new Set<string>();
	private isLoading = false;
	private lastLocalScanAt = 0;
	private lastRemoteScanAtByHost = new Map<string, number>();
	private lastLiveStatusSig = '';
	private livePollSeq = 0;
	private catalogSeq = 0;
	private scanGeneration = 0;
	private forcedScanInFlight = false;

	constructor(
		options: IViewPaneOptions & { readonly sidebar?: SecretarySidebar },
		@IKeybindingService keybindingService: IKeybindingService,
		@IContextMenuService contextMenuService: IContextMenuService,
		@IConfigurationService configurationService: IConfigurationService,
		@IContextKeyService contextKeyService: IContextKeyService,
		@IViewDescriptorService viewDescriptorService: IViewDescriptorService,
		@IInstantiationService instantiationService: IInstantiationService,
		@IOpenerService openerService: IOpenerService,
		@IThemeService themeService: IThemeService,
		@IHoverService hoverService: IHoverService,
		@IEditorService private readonly editorService: IEditorService,
		@ICommandService private readonly commandService: ICommandService,
		@IQuickInputService private readonly quickInputService: IQuickInputService,
		@IDialogService private readonly dialogService: IDialogService,
		@INotificationService private readonly notificationService: INotificationService,
	) {
		super(options, keybindingService, contextMenuService, configurationService, contextKeyService, viewDescriptorService, instantiationService, openerService, themeService, hoverService);

		this.sidebar = options.sidebar;
		this.adeSessions = tryGetService(instantiationService, IAdeSessionsService);
		this.chatService = tryGetService(instantiationService, IChatService);
		this.storageService = tryGetService(instantiationService, IStorageService);
		this.rebuildScheduler = this._register(new RunOnceScheduler(() => {
			this.rebuildAndRender(true);
		}, 50));
		this.livePollScheduler = this._register(new RunOnceScheduler(() => {
			if (!this.shouldPollLiveStatus()) {
				return;
			}
			void this.pollLiveStatusOnly().finally(() => {
				if (this.shouldPollLiveStatus()) {
					this.scheduleNextLivePoll();
				}
			});
		}, LIVE_POLL_ACTIVE_MS));
		// An embedded Secretary has no project list and must not start a second
		// round of local/remote session discovery or subscribe to editor events.
		if (this.sidebar) {
			this.categories = new AdeSessionCategories(undefined);
			this._register(this.onDidChangeBodyVisibility(visible => {
				if (!visible) {
					this.cancelPendingSecretaryLoad();
				} else if ((!this.activeResource || !this.model.value) && this.releasedSecretaryResource) {
					const resume = this.releasedSecretaryResource.toString();
					void this.openSecretary(undefined, false, resume, false);
				}
				this.chat?.setVisible(visible && !!this.activeResource);
			}));
			return;
		}
		this.adeProjects = tryGetService(instantiationService, IAdeProjectsService);
		this.projectNavigation = tryGetService(instantiationService, IProjectNavigationService);
		this.cloudHosts = tryGetService(instantiationService, IAdeCloudHostBackendService);
		this.usageTracker = this.storageService
			? this._register(new AdeProjectContextUsageTracker(this.storageService, this.chatService, this.commandService))
			: undefined;
		if (this.usageTracker) {
			this._register(this.usageTracker.onDidChange(() => this.scheduleRebuild()));
		}

		this.categories = this.loadCategories();
		if (this.storageService) {
			this._register(this.storageService.onDidChangeValue(StorageScope.PROFILE, SESSION_CATEGORIES_KEY, this._store)(e => {
				if (!e.external) { return; }
				this.categories = this.loadCategories();
				this.activeFilter = this.categories.find(this.currentCategory) ?? 'all';
				this.refreshCategories(true);
			}));
		}
		this.loadPersistedState();
		if (this.storageService) {
			this._register(this.storageService.onWillSaveState(() => {
				if (this.customTitlesSaveScheduler.isScheduled()) {
					this.customTitlesSaveScheduler.cancel();
					this.persistCustomTitles();
				}
			}));
		}

		this._register(this.configurationService.onDidChangeConfiguration(e => {
			if (e.affectsConfiguration(DEFAULT_MONITORED_HOSTS_CONFIG_KEY) && !this.monitoredHosts) {
				this.updateHostsBarLabel();
				this.scheduleRebuild();
				if (this.isBodyVisible()) {
					void this.refreshAll(false);
				}
			}
		}));

		if (this.adeProjects) {
			this._register(this.adeProjects.onDidChange(kind => { if (kind !== 'selection') { this.scheduleRebuild(); } }));
		}
		if (this.adeSessions) {
			this._register(this.adeSessions.onDidChangeSessions(() => {
				if (this.shouldPollLiveStatus()) {
					this.livePollScheduler.schedule(250);
				}
			}));
			if (this.adeSessions.onDidDeleteSession) {
				this._register(this.adeSessions.onDidDeleteSession(resource => this.forgetSession(resource)));
			}
			const handleTitleBatch = (resources: readonly URI[]) => {
				if (!resources.length) {
					return;
				}
				let customMutated = false;
				for (const resource of resources) {
					const key = resource.toString();
					const updatedRaw = this.adeSessions?.getSessionTitle?.(resource);
					const updated = updatedRaw ? sanitizeSessionTitle(updatedRaw) : undefined;
					const isCustom = Boolean(updated && this.adeSessions?.isCustomSessionTitle?.(resource) === true);
					if (isCustom && updated) {
						if (this.setBoundedCustomTitle(key, updated)) {
							customMutated = true;
						}
					} else if (!updated && this.customTitles.delete(key)) {
						customMutated = true;
					}
				}
				if (customMutated) {
					this.customTitlesSaveScheduler.schedule();
				}
				this.scheduleRebuild();
			};
			if (this.adeSessions.onDidChangeSessionTitles) {
				this._register(this.adeSessions.onDidChangeSessionTitles(handleTitleBatch));
			} else if (this.adeSessions.onDidChangeSessionTitle) {
				this._register(this.adeSessions.onDidChangeSessionTitle(resource => handleTitleBatch([resource])));
			}
			if (this.adeSessions.onDidRenameSession) {
				this._register(this.adeSessions.onDidRenameSession(({ resource, label }) => {
					if (this.setBoundedCustomTitle(resource.toString(), label)) {
						this.customTitlesSaveScheduler.cancel();
						this.persistCustomTitles();
					}
					this.scheduleRebuild();
				}));
			}
			this._register(Event.debounce(this.adeSessions.onDidChangeSessions, () => undefined, 100)(() => {
				this.lastLiveStatusSig = '';
				if (this.isBodyVisible()) { void this.pollLiveStatusOnly(); }
			}));
			this._register(this.adeSessions.onDidChangeEngines(() => {
				// Rebind fixed-height rows when the theme changes their icon URI,
				// even if the session data didn't change.
				if (this.list && !this.renamingKey) { this.applyFilterAndRenderList(); }
				if (this.isBodyVisible()) {
					void this.refreshAll(false);
				}
			}));
		}
		if (this.cloudHosts && typeof this.cloudHosts.onDidChangeHosts === 'function') {
			this._register(this.cloudHosts.onDidChangeHosts(() => {
				void this.refreshHostsAndSessions(false);
			}));
		}
		this._register(Event.any(
			this.editorService.onDidActiveEditorChange,
			this.editorService.onDidVisibleEditorsChange,
		)(() => {
			this.syncEditorSelection();
			this.scheduleRebuild();
		}));

		if (this.chatService) {
			this._register(this.chatService.onDidSubmitRequest(() => {
				this.scheduleRebuild();
				void this.pollLiveStatusOnly();
			}));
		}
		this._register(onDidUpdateAdeSessionUsage(() => this.scheduleRebuild()));
		this._register(this.onDidChangeBodyVisibility(visible => {
			if (!visible) {
				this.cancelPendingSecretaryLoad();
			} else if (this.currentTab === 'secretary' && (!this.activeResource || !this.model.value) && this.releasedSecretaryResource) {
				const resume = this.releasedSecretaryResource.toString();
				void this.openSecretary(undefined, false, resume, false);
			}
			this.chat?.setVisible(visible && !!this.activeResource);
			this.projectPane?.setVisible(visible && this.currentTab === 'project');
			if (visible && this.currentTab === 'project') {
				this.scheduleNextLivePoll(0);
			} else if (visible && this.currentTab === 'all') {
				this.lastLiveStatusSig = '';
				void this.refreshAll(false);
				this.scheduleNextLivePoll();
			} else {
				this.livePollScheduler.cancel();
			}
		}));
	}

	// ── Persistence ──

	private loadPersistedState(): void {
		if (!this.storageService) {
			return;
		}
		const rawGroup = this.storageService.get(STORAGE_KEY_GROUP_MODE, StorageScope.PROFILE);
		this.manualOrder = this.storageService.getObject<string[]>(STORAGE_KEY_ORDER, StorageScope.PROFILE, []);
		if (rawGroup === 'manual' || rawGroup === 'status') {
			this.groupMode = rawGroup;
		}
		try {
			const rawHosts = this.storageService.get(STORAGE_KEY_MONITORED_HOSTS, StorageScope.PROFILE);
			if (rawHosts) {
				const parsed = JSON.parse(rawHosts);
				if (Array.isArray(parsed)) {
					const set = new Set<string>(parsed.filter((s): s is string => typeof s === 'string' && s.length > 0));
					this.monitoredHosts = set.size > 0 ? set : undefined;
				}
			}
		} catch { /* ignore */ }
		try {
			const rawPinned = this.storageService.get(STORAGE_KEY_PINNED, StorageScope.PROFILE);
			if (rawPinned) {
				const parsed = JSON.parse(rawPinned);
				if (Array.isArray(parsed)) {
					this.pinnedKeys = new Set(parsed.filter((s): s is string => typeof s === 'string'));
				}
			}
		} catch { /* ignore */ }
		let compactCustomTitles = false;
		try {
			const rawTitles = this.storageService.get(STORAGE_KEY_CUSTOM_TITLES, StorageScope.PROFILE);
			if (rawTitles) {
				const parsed = JSON.parse(rawTitles);
				if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
					const allEntries = Object.entries(parsed as Record<string, unknown>);
					if (allEntries.length > MAX_CUSTOM_TITLES) {
						compactCustomTitles = true;
					}
					const kept = allEntries.slice(-MAX_CUSTOM_TITLES);
					for (const [k, v] of kept) {
						if (k && typeof v === 'string') {
							const sanitized = sanitizeSessionTitle(v);
							if (sanitized) {
								if (sanitized !== v) {
									compactCustomTitles = true;
								}
								this.customTitles.set(k, sanitized);
							} else {
								compactCustomTitles = true;
							}
						} else {
							compactCustomTitles = true;
						}
					}
				} else {
					compactCustomTitles = true;
				}
			}
		} catch { /* ignore */ }
		if (compactCustomTitles) {
			this.persistCustomTitles();
		}
		let compactSwrCache = false;
		try {
			const rawCache = this.storageService.get(STORAGE_KEY_SWR_CACHE, StorageScope.PROFILE);
			if (rawCache) {
				const parsed = JSON.parse(rawCache);
				if (Array.isArray(parsed)) {
					if (parsed.length > MAX_CACHED_SESSIONS) {
						compactSwrCache = true;
					}
					for (const item of (parsed as IPersistedSessionSnapshot[]).slice(0, MAX_CACHED_SESSIONS)) {
						if (!item || typeof item.resource !== 'string' || typeof item.engineId !== 'string') {
							compactSwrCache = true;
							continue;
						}
						try {
							const sanitizedLabel = sanitizeSessionTitle(item.label);
							if (item.label && sanitizedLabel !== item.label) {
								compactSwrCache = true;
							}
							const session: IAdeEngineSession = {
								engineId: item.engineId,
								resource: URI.parse(item.resource),
								projectUri: URI.parse(item.projectUri),
								label: sanitizedLabel || item.engineId,
								updated: typeof item.updated === 'number' ? item.updated : 0,
							};
							if (item.hostId === LOCAL_HOST_ID) {
								this.discoveredLocalSessions.push(session);
							} else if (item.hostId) {
								const list = this.discoveredRemoteSessionsByHost.get(item.hostId) ?? [];
								list.push(session);
								this.discoveredRemoteSessionsByHost.set(item.hostId, list);
							}
						} catch { /* skip malformed */ }
					}
				}
			}
		} catch { /* ignore */ }
		if (compactSwrCache) {
			this.persistSwrCache();
		}
	}

	private persistMonitoredHosts(): void {
		if (!this.storageService) {
			return;
		}
		if (!this.monitoredHosts) {
			this.storageService.remove(STORAGE_KEY_MONITORED_HOSTS, StorageScope.PROFILE);
		} else {
			this.storageService.store(STORAGE_KEY_MONITORED_HOSTS, JSON.stringify([...this.monitoredHosts]), StorageScope.PROFILE, StorageTarget.USER);
		}
	}

	private persistPinned(): void {
		this.storageService?.store(STORAGE_KEY_PINNED, JSON.stringify([...this.pinnedKeys]), StorageScope.PROFILE, StorageTarget.USER);
	}

	private setBoundedCustomTitle(key: string, rawTitle: string): boolean {
		const sanitized = sanitizeSessionTitle(rawTitle);
		if (!key || !sanitized || this.customTitles.get(key) === sanitized) {
			return false;
		}
		this.customTitles.delete(key);
		this.customTitles.set(key, sanitized);
		while (this.customTitles.size > MAX_CUSTOM_TITLES) {
			const oldest = this.customTitles.keys().next().value;
			if (oldest === undefined) {
				break;
			}
			this.customTitles.delete(oldest);
		}
		return true;
	}

	private persistCustomTitles(): void {
		const out: Record<string, string> = {};
		const entries = Array.from(this.customTitles.entries()).slice(-MAX_CUSTOM_TITLES);
		for (const [k, v] of entries) {
			const sanitized = sanitizeSessionTitle(v);
			if (k && sanitized) {
				out[k] = sanitized;
			}
		}
		this.storageService?.store(STORAGE_KEY_CUSTOM_TITLES, JSON.stringify(out), StorageScope.PROFILE, StorageTarget.USER);
	}

	private persistSwrCache(): void {
		if (!this.storageService) {
			return;
		}
		const snapshots: IPersistedSessionSnapshot[] = [];
		const pushBucket = (hostId: string, sessions: readonly IAdeEngineSession[]) => {
			for (const s of sessions) {
				snapshots.push({
					engineId: s.engineId,
					resource: s.resource.toString(),
					projectUri: s.projectUri.toString(),
					hostId,
					label: sanitizeSessionTitle(s.label) || s.engineId,
					updated: s.updated ?? 0,
				});
			}
		};
		pushBucket(LOCAL_HOST_ID, this.discoveredLocalSessions);
		for (const [hostId, list] of this.discoveredRemoteSessionsByHost.entries()) {
			pushBucket(hostId, list);
		}
		snapshots.sort((a, b) => b.updated - a.updated);
		this.storageService.store(
			STORAGE_KEY_SWR_CACHE,
			JSON.stringify(snapshots.slice(0, MAX_CACHED_SESSIONS)),
			StorageScope.PROFILE,
			StorageTarget.MACHINE,
		);
	}

	// ── Rendering Shell ──

	protected createProjectPane(): IdeSessionsViewPane | undefined { return undefined; }

	get currentTab(): 'project' | 'all' | 'secretary' {
		return this.chatArea && !this.chatArea.hidden ? 'secretary' : this.projectArea && !this.projectArea.hidden ? 'project' : 'all';
	}

	private layoutProject(): void {
		if (this.projectArea && !this.projectArea.hidden) {
			this.projectPane?.layoutProject(this.projectArea.clientHeight, this.projectArea.clientWidth);
		}
	}

	protected override renderBody(container: HTMLElement): void {
		super.renderBody(container);
		const shell = append(container, $('.ade-session-shell'));
		if (this.sidebar) {
			this.renderSecretaryArea(shell);
			return;
		}
		const tabs = append(shell, $('.ade-session-tabs'));
		this.projectPane = this.createProjectPane();
		if (this.projectPane) {
			this.projectButton = append(tabs, $('button.ade-project-tab', { type: 'button', 'aria-pressed': 'true' })) as HTMLButtonElement;
			this._register(addDisposableListener(this.projectButton, EventType.CLICK, () => this.showProject()));
			this.projectArea = append(shell, $('.ade-project-area'));
			this.projectPane.mountProject(this.projectArea, this.projectButton);
		}
		const tab = (name: string, icon: string) => {
			const button = append(tabs, $('button', { type: 'button', 'aria-pressed': 'false', 'aria-label': name, title: name })) as HTMLButtonElement;
			append(button, $(icon, { 'aria-hidden': 'true' }));
			append(button, $('span.ade-tab-label', {}, name));
			return button;
		};
		this.sessionsButton = tab(adeBi('All projects', '全部项目'), 'span.codicon.codicon-layers');
		this.sessionsButton.setAttribute('aria-pressed', String(!this.projectPane));
		this.secretaryButton = tab(adeBi('Secretary', '秘书'), 'span.ade-secretary-mark');
		const syncBadge = () => {
			const engine = this.storageService?.get(this.secretaryEngineKey, StorageScope.PROFILE);
			const icon = this.adeSessions?.getIcon(engine ?? 'aexus-codex');
			shell.classList.toggle('has-engine-badge', URI.isUri(icon));
			if (URI.isUri(icon)) { shell.style.setProperty('--ade-secretary-engine', asCSSUrl(icon)); }
			else { shell.style.removeProperty('--ade-secretary-engine'); }
		};
		syncBadge();
		if (this.adeSessions) {
			this._register(this.adeSessions.onDidChangeEngines(() => {
				syncBadge();
				void this.refreshAll(false);
			}));
		}
		if (this.storageService) { this._register(this.storageService.onDidChangeValue(StorageScope.PROFILE, this.secretaryEngineKey, this._store)(syncBadge)); }
		this._register(addDisposableListener(this.sessionsButton, EventType.CLICK, () => this.showSessions()));
		this._register(addDisposableListener(this.secretaryButton, EventType.CLICK, () => {
			if (this.activeResource) { this.chat?.focusInput(); }
			else { void this.openSecretary(); }
		}));
		this.renderSecretaryArea(shell);
		const root = this.listArea = append(shell, $('.ade-active-sessions-pane'));

		// 1. Host Monitor Selector Strip ("N hosts ⌄") + Always-Visible Action Buttons (+, Group, Refresh)
		const hostsBar = append(root, $('.ade-as-hosts-bar'));
		const hostsBtn = append(hostsBar, $('button.ade-as-hosts-trigger', {
			type: 'button',
			title: localize('adeSelectMonitoredHostsTip', "Select monitored local and remote SSH hosts"),
		})) as HTMLButtonElement;
		const hostsLeft = append(hostsBtn, $('.ade-as-hosts-left'));
		append(hostsLeft, $('span.codicon.codicon-server'));
		this.hostsLabelEl = append(hostsLeft, $('span.ade-as-hosts-label', {}, localHostDisplayLabel()));
		append(hostsBtn, $('span.ade-as-hosts-chev.codicon.codicon-chevron-down'));
		this._register(addDisposableListener(hostsBtn, EventType.CLICK, () => {
			void this.pickMonitoredHosts();
		}));

		const hostsActions = append(hostsBar, $('.ade-as-hosts-actions'));
		const newBtn = append(hostsActions, $('button.ade-as-bar-btn', {
			type: 'button',
			title: localize('adeNewSessionBarTip', "New Agent Session..."),
			'aria-label': localize('adeNewSessionBarAria', "New Agent Session"),
		})) as HTMLButtonElement;
		append(newBtn, $('span.codicon.codicon-add'));
		this._register(addDisposableListener(newBtn, EventType.CLICK, () => {
			void this.startNewSessionInteractive();
		}));

		this.openCategoryBtn = append(hostsActions, $('button.ade-as-bar-btn.ade-as-open-category', {
			type: 'button', hidden: true, title: adeBi('Open all in new page', '全部在新主页面打开'),
		}, $('span.codicon.codicon-layers'), $('span', {}, adeBi('Open page', '打开新页面')))) as HTMLButtonElement;
		this.openCategoryBtn.onclick = () => {
			if (typeof this.activeFilter !== 'string') { void this.openCategory(this.activeFilter); }
		};

		const manageEnginesBtn = append(hostsActions, $('button.ade-as-bar-btn', {
			type: 'button',
			title: adeBi('Manage Engines…', '添加 / 移除引擎…'),
			'aria-label': adeBi('Manage Engines', '管理引擎'),
		})) as HTMLButtonElement;
		append(manageEnginesBtn, $('span.codicon.codicon-extensions'));
		this._register(addDisposableListener(manageEnginesBtn, EventType.CLICK, () => {
			void this.commandService.executeCommand('workbench.action.ade.manageEngines');
		}));

		const refreshBtn = append(hostsActions, $('button.ade-as-bar-btn', {
			type: 'button',
			title: localize('adeRefreshBarTip', "Refresh Agent Sessions"),
			'aria-label': localize('adeRefreshBarAria', "Refresh Agent Sessions"),
		})) as HTMLButtonElement;
		this.refreshIconEl = append(refreshBtn, $('span.codicon.codicon-refresh'));
		this._register(addDisposableListener(refreshBtn, EventType.CLICK, () => {
			void this.refreshAll(true);
		}));

		// 2. Search Input
		const searchRow = append(root, $('.ade-as-search-row'));
		const searchBox = append(searchRow, $('.ade-as-search-box'));
		append(searchBox, $('span.ade-as-search-ico.codicon.codicon-search'));
		const searchInput = append(searchBox, $('input.ade-as-search-input', {
			type: 'text',
			placeholder: localize('adeFilterSessionsPh', "Filter sessions..."),
			'aria-label': localize('adeFilterSessionsAria', "Filter sessions"),
		})) as HTMLInputElement;
		this.searchInputEl = searchInput;

		const clearBtn = append(searchBox, $('button.ade-as-search-clear', {
			type: 'button',
			title: localize('adeClearSearchTip', "Clear search"),
		})) as HTMLButtonElement;
		append(clearBtn, $('span.codicon.codicon-close'));
		clearBtn.hidden = true;

		this._register(addDisposableListener(searchInput, EventType.INPUT, () => {
			this.searchQuery = searchInput.value;
			clearBtn.hidden = !this.searchQuery;
			void this.searchDebouncer.trigger(() => this.applyFilterAndRenderList());
		}));
		this._register(addDisposableListener(searchInput, EventType.KEY_DOWN, e => {
			if (e.key === 'Escape' && searchInput.value) {
				EventHelper.stop(e, true);
				searchInput.value = '';
				this.searchQuery = '';
				clearBtn.hidden = true;
				this.applyFilterAndRenderList();
			}
		}));
		this._register(addDisposableListener(clearBtn, EventType.CLICK, () => {
			searchInput.value = '';
			this.searchQuery = '';
			clearBtn.hidden = true;
			this.applyFilterAndRenderList();
			searchInput.focus();
		}));

		this.filterTabs = append(root, $('.ade-as-filter-tabs', {
			role: 'group', 'aria-label': localize('adeFilterTabsAria', "Filter sessions by status"),
		}));
		this.renderFilters();

		// 4. Subtle Loading Track
		this.progressEl = append(root, $('.ade-as-progress'));
		append(this.progressEl, $('.ade-as-progress-bar'));

		// 5. Virtualized Session List Body
		this.listBodyEl = append(root, $('.ade-as-list-body'));
		this.listHostEl = append(this.listBodyEl, $('.ade-as-list-host'));
		this.emptyEl = append(this.listBodyEl, $('.ade-as-empty'));
		this.emptyEl.hidden = true;

		this.list = this._register(this.instantiationService.createInstance(
			WorkbenchList<IAdeGlobalSessionEntry>,
			'AdeActiveSessionsList',
			this.listHostEl,
			new ActiveSessionsListDelegate(),
			[
				new SessionRowRenderer({
					getEngineIcon: (engineId) => this.adeSessions?.getIcon(engineId),
					isRenaming: (key) => this.renamingKey === key,
					onCommitRename: (entry, nextTitle) => {
						this.suppressOpenUntil = Date.now() + 350;
						void this.commitRename(entry, nextTitle);
					},
					onCancelRename: () => {
						this.suppressOpenUntil = Date.now() + 350;
						this.renamingKey = undefined;
						if (this.pendingRebuildAfterRename) {
							this.pendingRebuildAfterRename = false;
							this.rebuildAndRender();
						} else {
							this.applyFilterAndRenderList();
						}
					},
					onDelete: entry => { void this.deleteSession(entry); },
					onStop: (entry) => { void this.stopSession(entry); },
					onContextMenu: (entry, anchor) => this.showRowContextMenu(entry, anchor),
				}),
			],
			{
				identityProvider: {
					getId: row => row.key,
				},
				accessibilityProvider: {
					getAriaLabel: (row) => `${row.label} — ${row.hostLabel} ${row.projectName}`,
					getWidgetAriaLabel: () => localize('adeGlobalSessionsAria', "Agent Sessions"),
				},
				multipleSelectionSupport: false,
				openOnSingleClick: true,

			},
		));

		bindSessionReorder(this._store, this.listHostEl, this.list, SESSION_ROW_HEIGHT,
			() => this.renamingKey ? [] : this.visibleKeys,
			(source, target, after) => this.moveSession(source, target, after),
			active => {
				this.reordering = active;
				if (!active && !this._store.isDisposed) { this.scheduleRebuild(); }
			},
		);
		this._register(this.list.onDidOpen(ev => {
			const row = ev.element;
			if (row && this.renamingKey !== row.key && Date.now() >= this.suppressOpenUntil) {
				void this.openSession(row);
			}
		}));

		this._register(this.list.onContextMenu(ev => {
			if (ev.element) {
				EventHelper.stop(ev.browserEvent, true);
				this.showRowContextMenu(ev.element, ev.anchor);
			}
		}));

		this._register(this.list.onKeyDown(e => {
			if (this.renamingKey) {
				return;
			}
			if (e.altKey && (e.keyCode === KeyCode.UpArrow || e.keyCode === KeyCode.DownArrow)) {
				const row = this.list?.getFocusedElements()[0];
				if (!row) { return; }
				EventHelper.stop(e, true);
				const down = e.keyCode === KeyCode.DownArrow;
				const target = this.visibleKeys[this.visibleKeys.indexOf(row.key) + (down ? 1 : -1)];
				if (target) { this.moveSession(row.key, target, down); }
				return;
			}
			if (e.keyCode === KeyCode.F2) {
				const focused = this.list?.getFocusedElements()[0];
				if (focused && !focused.parentResource) {
					EventHelper.stop(e, true);
					this.renamingKey = focused.key;
					this.applyFilterAndRenderList();
				}
			}
		}));

		this.updateHostsBarLabel();
		const win = getWindow(container);
		const onWindowActivity = () => {
			if (this.shouldPollLiveStatus()) {
				this.livePollScheduler.schedule(200);
			} else {
				this.livePollScheduler.cancel();
			}
		};
		this._register(addDisposableListener(win, EventType.FOCUS, onWindowActivity));
		this._register(addDisposableListener(win, EventType.BLUR, onWindowActivity));
		this._register(addDisposableListener(win.document, 'visibilitychange', onWindowActivity));
		if (this.projectPane) {
			this.showList(this.storageService?.get(STORAGE_KEY_TAB, StorageScope.WORKSPACE) !== 'all');
			return;
		}
		this.rebuildAndRender();
		if (this.isBodyVisible()) {
			void this.refreshAll(false);
			this.scheduleNextLivePoll();
		}
	}

	private shouldPollLiveStatus(): boolean {
		if (this._store.isDisposed || !this.isBodyVisible() || this.currentTab === 'secretary') {
			return false;
		}
		if (this.listArea) {
			const win = getWindow(this.listArea);
			if (win.document.hidden || (typeof win.document.hasFocus === 'function' && !win.document.hasFocus())) {
				return false;
			}
		}
		return true;
	}

	private scheduleNextLivePoll(delayMs?: number): void {
		if (!this.shouldPollLiveStatus()) {
			this.livePollScheduler.cancel();
			return;
		}
		const hasActive = this.currentTab === 'all' && this.liveActivity.size > 0;
		const interval = delayMs ?? (hasActive ? LIVE_POLL_ACTIVE_MS : LIVE_POLL_IDLE_MS);
		this.livePollScheduler.schedule(interval);
	}

	protected override layoutBody(height: number, width: number): void {
		super.layoutBody(height, width);
		this.layoutProject();
		if (this.activeResource) { this.layoutChat(); }
		if (this.list && this.listBodyEl && !this.listArea.hidden) {
			const bodyHeight = Math.max(0, this.listBodyEl.clientHeight || (height - 96));
			this.list.layout(bodyHeight, width);
		}
	}

	// ── Public Header Command Handlers ──

	get visibleSessions(): readonly string[] { return this.visibleKeys; }

	moveSession(source: string, target: string, after: boolean): void {
		if (source === target || !this.visibleKeys.includes(source) || !this.visibleKeys.includes(target)) {
			throw new Error('Move requires two different visible sessions');
		}
		const order = this.allEntries.map(e => e.key);
		this.manualOrder = reorderSessionCardIds(order, source, target, after);
		this.storageService?.store(STORAGE_KEY_ORDER, this.manualOrder, StorageScope.PROFILE, StorageTarget.MACHINE);
		if (this.pinnedKeys.has(target)) { this.pinnedKeys.add(source); }
		else { this.pinnedKeys.delete(source); }
		this.persistPinned();
		this.setGroupMode('manual');
		const index = this.visibleKeys.indexOf(source);
		if (index >= 0) { this.list?.setFocus([index]); this.list?.reveal(index); }
	}

	public toggleGroupMode(): void {
		this.setGroupMode(this.groupMode === 'status' ? 'manual' : 'status');
	}

	private setGroupMode(mode: AdeSessionGroupMode): void {
		this.groupMode = mode;
		this.storageService?.store(STORAGE_KEY_GROUP_MODE, mode, StorageScope.PROFILE, StorageTarget.MACHINE);
		this.rebuildAndRender();
	}

	public getGroupMode(): AdeSessionGroupMode {
		return this.groupMode;
	}

	private scheduleRebuild(): void {
		if (!this.rebuildScheduler.isScheduled()) {
			this.rebuildScheduler.schedule();
		}
	}

	public async refreshAll(force = true): Promise<void> {
		if (this._store.isDisposed || (!force && this.currentTab !== 'all')) {
			return;
		}
		// Never let a background non-forced refresh (e.g. theme/engine event) cancel an in-flight forced SSH scan
		if (!force && this.forcedScanInFlight) {
			return;
		}
		const gen = ++this.scanGeneration;
		if (force) {
			this.forcedScanInFlight = true;
		}
		this.setLoading(true);
		try {
			await this.loadKnownHosts();
			if (this._store.isDisposed || gen !== this.scanGeneration) {
				return;
			}
			this.updateHostsBarLabel();

			// Run live status, fast local scan, and per-host remote scans independently so each streams into the UI immediately
			await Promise.allSettled([
				this.refreshSessionCatalog(),
				this.pollLiveStatusOnly(),
				this.scanLocalSessions(force, gen),
				this.scanRemoteHostSessions(force, gen),
			]);
			if (this._store.isDisposed || gen !== this.scanGeneration) {
				return;
			}
			this.rebuildAndRender(!force);
			this.persistSwrCache();
		} finally {
			if (!this._store.isDisposed && gen === this.scanGeneration) {
				this.forcedScanInFlight = false;
				this.setLoading(false);
			}
		}
	}

	public async startNewSessionInteractive(): Promise<void> {
		if (!this.adeSessions) {
			return;
		}
		// 1. Resolve target project folder (default selected project, or let user pick from all projects)
		const projects = this.adeProjects?.projects ?? [];
		const selected = this.projectNavigation?.selectedProject?.uri;
		let targetProject = projects.find(p => isEqual(p.uri, selected)) ?? this.adeProjects?.selectedProject;
		if (projects.length > 1) {
			type ProjPick = IQuickPickItem & { readonly project: IAdeProject };
			const picks: ProjPick[] = projects.map(p => ({
				label: p.name,
				description: p.uri.scheme === AEXUS_SSH_SCHEME ? `SSH: ${p.uri.authority}${p.uri.path}` : p.uri.fsPath,
				iconClass: ThemeIcon.asClassName(p.uri.scheme === AEXUS_SSH_SCHEME ? Codicon.remote : Codicon.folder),
				project: p,
			}));
			const chosenProj = await this.quickInputService.pick(picks, {
				anchor: this.listArea, anchorPosition: 'inside',
				activeItem: picks.find(p => isEqual(p.project.uri, targetProject?.uri)),
				title: localize('adeNewSessionPickProjectTitle', "New Agent Session — Select Project"),
				placeHolder: localize('adeNewSessionPickProjectPh', "Choose a project"),
				matchOnDescription: true,
			});
			if (this._store.isDisposed || !chosenProj) {
				return;
			}
			targetProject = chosenProj.project;
		} else if (!targetProject && projects.length === 1) {
			targetProject = projects[0];
		}

		if (!targetProject) {
			this.notificationService.info(localize('adeNewSessionNoProject', "Add a local or remote project folder in the left sidebar first."));
			return;
		}

		// 2. Probe available engines for the chosen project
		const engines = await this.adeSessions.getEngines(targetProject.uri).catch(() => [] as readonly IAdeEngine[]);
		if (this._store.isDisposed) {
			return;
		}
		if (engines.length === 0) {
			this.notificationService.warn(localize('adeNewSessionNoEngines', "No available Agent engines found for {0}.", targetProject.name));
			return;
		}

		const enginePicks = engines.map(agentEnginePick);
		const chosenEng = await this.quickInputService.pick(enginePicks, {
			anchor: this.listArea, anchorPosition: 'inside',
			title: localize('adeNewSessionPickEngineTitle', "New Session in {0}", targetProject.name),
			placeHolder: localize('adeNewSessionPickEnginePh', "Select an engine"),
			matchOnDescription: true,
		});
		if (this._store.isDisposed || !chosenEng) {
			return;
		}

		try {
			if (this.adeSessions.openNativeEditor && await this.adeSessions.openNativeEditor(chosenEng.engine.id, targetProject.uri)) { return; }
			const created = await this.adeSessions.create(chosenEng.engine.id, targetProject.uri);
			if (this._store.isDisposed) {
				return;
			}
			// Optimistically register the created session in the discovered bucket so it shows the exact project/host immediately (not fallback '/')
			const optimisticSession: IAdeEngineSession = {
				engineId: chosenEng.engine.id,
				resource: created.resource,
				projectUri: targetProject.uri,
				label: created.label || chosenEng.engine.name,
				updated: created.updated ?? Date.now(),
			};
			if (isCloudProjectUri(targetProject.uri) && targetProject.uri.authority) {
				const hostKey = this.canonicalHostId(targetProject.uri.authority);
				const prev = this.discoveredRemoteSessionsByHost.get(hostKey) ?? [];
				this.discoveredRemoteSessionsByHost.set(hostKey, [optimisticSession, ...prev.filter(s => s.resource.toString() !== created.resource.toString())]);
			} else {
				this.discoveredLocalSessions = [optimisticSession, ...this.discoveredLocalSessions.filter(s => s.resource.toString() !== created.resource.toString())];
			}
			this.rebuildAndRender();
			await this.openSession(optimisticSession);
			if (!this._store.isDisposed) {
				void this.refreshAll(false);
			}
		} catch (err) {
			if (!this._store.isDisposed) {
				this.notificationService.error(localize('adeNewSessionFailed', "Failed to start session: {0}", err instanceof Error ? err.message : String(err)));
			}
		}
	}

	// ── Data Collection ──

	private setLoading(loading: boolean): void {
		this.isLoading = loading;
		this.progressEl?.classList.toggle('is-loading', loading);
		this.refreshIconEl?.classList.toggle('codicon-modifier-spin', loading);
		if (!loading && this.emptyEl && !this.emptyEl.hidden) { this.applyFilterAndRenderList(); }
	}

	private async refreshHostsAndSessions(forceRemote: boolean): Promise<void> {
		await this.refreshAll(forceRemote);
	}

	private getConfiguredDefaultRemoteKeys(): ReadonlySet<string> | undefined {
		const raw = this.configurationService.getValue<readonly string[] | undefined>(DEFAULT_MONITORED_HOSTS_CONFIG_KEY);
		if (!Array.isArray(raw)) {
			return undefined;
		}
		const keys = new Set<string>();
		for (const entry of raw) {
			if (typeof entry === 'string') {
				const norm = normalizeHostMatchKey(entry);
				if (norm) {
					keys.add(norm);
				}
			}
		}
		return keys;
	}

	private isDefaultMonitoredRemoteHost(host: IAdeCloudHost, configuredKeys: ReadonlySet<string> | undefined): boolean {
		if (configuredKeys === undefined) {
			return true;
		}
		if (configuredKeys.size === 0) {
			return false;
		}
		return configuredKeys.has(normalizeHostMatchKey(host.alias))
			|| configuredKeys.has(normalizeHostMatchKey(host.name))
			|| configuredKeys.has(normalizeHostMatchKey(host.hostName));
	}

	private async loadKnownHosts(): Promise<void> {
		if (!this.cloudHosts || this._store.isDisposed) {
			this.knownHosts = [];
			return;
		}
		try {
			const hosts = await this.cloudHosts.listHosts();
			if (!this._store.isDisposed) {
				this.knownHosts = [...hosts];
				this.reconcileCanonicalHostKeys();
			}
		} catch {
			// Keep existing knownHosts cache
		}
	}

	private reconcileCanonicalHostKeys(): void {
		const rekeyedSessions = new Map<string, IAdeEngineSession[]>();
		for (const [hostKey, list] of this.discoveredRemoteSessionsByHost.entries()) {
			const canonical = this.canonicalHostId(hostKey);
			const existing = rekeyedSessions.get(canonical);
			if (!existing) {
				rekeyedSessions.set(canonical, [...list]);
			} else {
				const seen = new Set(existing.map(s => s.resource.toString()));
				for (const item of list) {
					if (!seen.has(item.resource.toString())) {
						existing.push(item);
						seen.add(item.resource.toString());
					}
				}
			}
		}
		this.discoveredRemoteSessionsByHost = rekeyedSessions;

		const rekeyedTimes = new Map<string, number>();
		for (const [hostKey, ts] of this.lastRemoteScanAtByHost.entries()) {
			const canonical = this.canonicalHostId(hostKey);
			rekeyedTimes.set(canonical, Math.max(rekeyedTimes.get(canonical) ?? 0, ts));
		}
		this.lastRemoteScanAtByHost = rekeyedTimes;
	}

	private canonicalHostId(rawAlias: string): string {
		const trimmed = rawAlias.trim();
		if (!trimmed) { return ''; }
		if (trimmed.toLowerCase() === LOCAL_HOST_ID) { return LOCAL_HOST_ID; }
		const h = this.findCloudHost(trimmed);
		return (h?.alias || h?.hostName || h?.id || trimmed).trim().toLowerCase();
	}

	private getEffectiveMonitoredHostIds(): Set<string> {
		if (this.monitoredHosts && this.monitoredHosts.size > 0) {
			const normalized = new Set<string>();
			for (const id of this.monitoredHosts) {
				const key = this.canonicalHostId(id);
				if (key) { normalized.add(key); }
			}
			return normalized;
		}
		const configuredKeys = this.getConfiguredDefaultRemoteKeys();
		const defaults = new Set<string>([LOCAL_HOST_ID]);
		for (const h of this.knownHosts) {
			if (!this.isDefaultMonitoredRemoteHost(h, configuredKeys)) {
				continue;
			}
			const id = (h.alias || h.hostName || h.id || '').trim().toLowerCase();
			if (id) {
				defaults.add(id);
			}
		}
		// Fallback if knownHosts hasn't loaded yet: check cloud project URIs matching configured default hosts
		if (defaults.size === 1 && (configuredKeys === undefined || configuredKeys.size > 0)) {
			for (const p of this.adeProjects?.projects ?? []) {
				if (
					isCloudProjectUri(p.uri)
					&& p.uri.authority
					&& (configuredKeys === undefined || configuredKeys.has(normalizeHostMatchKey(p.uri.authority)))
				) {
					defaults.add(this.canonicalHostId(p.uri.authority));
				}
			}
		}
		return defaults;
	}

	private updateHostsBarLabel(): void {
		if (!this.hostsLabelEl) {
			return;
		}
		const active = this.getEffectiveMonitoredHostIds();
		if (active.size <= 1) {
			const only = [...active][0] ?? LOCAL_HOST_ID;
			if (only === LOCAL_HOST_ID) {
				this.hostsLabelEl.textContent = localHostDisplayLabel();
			} else {
				const h = this.findCloudHost(only);
				this.hostsLabelEl.textContent = h?.alias || h?.name || only;
			}
		} else {
			this.hostsLabelEl.textContent = localize('adeMonitoredHostsCount', "{0} hosts", active.size);
		}
	}

	private findCloudHost(hostId: string): IAdeCloudHost | undefined {
		const low = hostId.trim().toLowerCase();
		if (!low) { return undefined; }
		const exact = this.knownHosts.find(h =>
			h.alias.toLowerCase() === low
			|| h.id.toLowerCase() === low
			|| h.name.toLowerCase() === low
			|| h.hostName.toLowerCase() === low,
		);
		if (exact) { return exact; }
		const norm = normalizeHostMatchKey(hostId);
		return norm
			? this.knownHosts.find(h =>
				normalizeHostMatchKey(h.alias) === norm
				|| normalizeHostMatchKey(h.name) === norm
				|| normalizeHostMatchKey(h.hostName) === norm,
			)
			: undefined;
	}

	private async pickMonitoredHosts(): Promise<void> {
		await this.loadKnownHosts();
		if (this._store.isDisposed) {
			return;
		}
		const current = this.getEffectiveMonitoredHostIds();
		type HostPick = IQuickPickItem & { readonly hostId: string };
		const items: HostPick[] = [
			{
				hostId: LOCAL_HOST_ID,
				label: `${localHostDisplayLabel()} (${localize('adeLocalHostTag', "Local")})`,
				description: localize('adeLocalHostDesc', "All local agent sessions across all projects"),
				picked: current.has(LOCAL_HOST_ID),
				iconClass: ThemeIcon.asClassName(Codicon.deviceDesktop),
			},
		];
		const seen = new Set<string>([LOCAL_HOST_ID]);
		const configuredKeys = this.getConfiguredDefaultRemoteKeys();
		const sortedHosts = [...this.knownHosts].sort((a, b) => {
			const da = this.isDefaultMonitoredRemoteHost(a, configuredKeys) ? 0 : 1;
			const db = this.isDefaultMonitoredRemoteHost(b, configuredKeys) ? 0 : 1;
			return da - db || (a.alias || a.name).localeCompare(b.alias || b.name);
		});
		for (const h of sortedHosts) {
			const id = (h.alias || h.hostName || h.id || '').trim().toLowerCase();
			if (!id || seen.has(id)) {
				continue;
			}
			seen.add(id);
			items.push({
				hostId: id,
				label: h.alias || h.name || h.hostName,
				description: [h.hostName, h.os].filter(Boolean).join(' · '),
				picked: current.has(id),
				iconClass: ThemeIcon.asClassName(Codicon.remote),
			});
		}

		const picked = await this.quickInputService.pick(items, {
			anchor: this.listBodyEl, anchorPosition: 'inside',
			canPickMany: true,
			title: localize('adeMonitorHostsTitle', "Monitored Hosts"),
			placeHolder: localize('adeMonitorHostsPh', "Select hosts"),
			matchOnDescription: true,
		});
		if (this._store.isDisposed || !picked) {
			return;
		}
		if (picked.length === 0) {
			this.monitoredHosts = undefined;
		} else {
			this.monitoredHosts = new Set(picked.map(p => p.hostId));
		}
		this.persistMonitoredHosts();
		this.updateHostsBarLabel();
		this.rebuildAndRender();
		void this.refreshAll(true);
	}

	// The fast scan is capped per engine. Live polls must never discard a
	// slower full catalogue response, even if their signatures are identical.
	private async refreshSessionCatalog(): Promise<void> {
		if (!this.adeSessions || this.activeResource) { return; }
		const seq = ++this.catalogSeq;
		const catalog = await this.adeSessions.catalog();
		if (this._store.isDisposed || seq !== this.catalogSeq) { return; }
		this.catalog = catalog;
		this.scheduleRebuild();
	}

	private async pollLiveStatusOnly(): Promise<void> {
		if (this._store.isDisposed || this.currentTab === 'secretary' || !this.adeSessions?.getLiveStatus) {
			return;
		}
		const seq = ++this.livePollSeq;
		try {
			const live = await this.adeSessions.getLiveStatus();
			if (this._store.isDisposed || this.activeResource || seq !== this.livePollSeq) {
				return;
			}
			if (live && typeof live === 'object') {
				const active = [...(live.runningSessions ?? []), ...(live.waitingSessions ?? [])];
				if (this.currentTab === 'project') {
					const times = new Map(Object.entries(live.recentUpdates ?? {}));
					for (const s of active) {
						const key = s.resource.toString();
						times.set(key, Math.max(times.get(key) ?? 0, s.updated ?? 0));
					}
					this.projectPane?.updateSessionTimes(times);
					return;
				}
				const activity = new Map<string, AdeSessionTier>();
				for (const resource of live.runningResources ?? []) { activity.set(resource, 'running'); }
				for (const session of live.runningSessions ?? []) { activity.set(session.resource.toString(), 'running'); }
				for (const resource of live.waitingResources ?? []) { activity.set(resource, 'idle'); }
				for (const session of live.waitingSessions ?? []) { activity.set(session.resource.toString(), 'idle'); }
				const sig = JSON.stringify([live.recentUpdates, [...activity].sort(), active.map(s =>
					[s.resource.toString(), s.label, s.externalTurn, s.parentResource?.toString(), s.model, s.nativePending, s.wakeAt, s.updated])]);
				if (sig === this.lastLiveStatusSig) { return; }
				const refreshCatalog = [...this.liveActivity.keys()].some(key => !activity.has(key));
				// Apply timestamp-only changes locally, without fetching the entire catalogue per message.
				if (live.recentUpdates && !refreshCatalog) {
					const times = live.recentUpdates;
					this.catalog = this.catalog.map(session => {
						const updated = times[session.resource.toString()];
						return updated > (session.updated ?? 0) ? { ...session, updated } : session;
					});
				}
				this.liveSessions = active;
				this.liveActivity = activity;
				this.lastLiveStatusSig = sig;
				this.scheduleRebuild();
				// Completed external turns may now be part of saved history.
				if (refreshCatalog) { await this.refreshSessionCatalog(); }
			}
		} catch {
			// Extension may still be activating; keep rendering from local workbench services
		}
	}

	private async scanLocalSessions(force: boolean, gen: number): Promise<void> {
		const activeHosts = this.getEffectiveMonitoredHostIds();
		if (!activeHosts.has(LOCAL_HOST_ID)) {
			return;
		}
		const now = Date.now();
		if (!force && now - this.lastLocalScanAt < LOCAL_SCAN_MIN_INTERVAL_MS && this.discoveredLocalSessions.length > 0) {
			return;
		}

		try {
			const revived = await this.adeSessions?.fastLocalScan?.({ maxPerEngine: MAX_SESSIONS_PER_ENGINE, timeoutMs: 4000 });
			if (this._store.isDisposed || gen !== this.scanGeneration) {
				return;
			}
			if (revived) {
				this.lastLocalScanAt = Date.now();
				if (force || revived.length > 0 || this.discoveredLocalSessions.length === 0) {
					this.discoveredLocalSessions = [...revived];
				}
				this.rebuildAndRender(!force);
				return;
			}
		} catch {
			// Fallback to per-engine listing if fastLocalScan command is unavailable
		}

		if (!this.adeSessions || this._store.isDisposed || gen !== this.scanGeneration) {
			return;
		}
		const engines = await this.adeSessions.getEngines(undefined).catch(() => [] as readonly IAdeEngine[]);
		if (this._store.isDisposed || gen !== this.scanGeneration) {
			return;
		}
		const engineIds = engines.length > 0
			? engines.map(e => e.id)
			: ADE_REGISTERED_ENGINES.map(e => `aexus-${e}`);
		const batches = await Promise.all(
			engineIds.map(async engId => (await this.adeSessions!.list(engId, undefined).catch(() => [] as readonly IAdeEngineSession[])).slice(0, MAX_SESSIONS_PER_ENGINE)),
		);
		if (this._store.isDisposed || gen !== this.scanGeneration) {
			return;
		}
		this.lastLocalScanAt = Date.now();
		const flat = batches.flat();
		if (force || flat.length > 0 || this.discoveredLocalSessions.length === 0) {
			this.discoveredLocalSessions = flat;
		}
		this.rebuildAndRender(!force);
	}

	private async scanRemoteHostSessions(force: boolean, gen: number): Promise<void> {
		const activeHosts = this.getEffectiveMonitoredHostIds();
		const remoteAliases = [...activeHosts].filter(id => id !== LOCAL_HOST_ID);
		if (remoteAliases.length === 0 || !this.adeSessions?.fastScanHost) {
			return;
		}
		const now = Date.now();
		const hostsToScan = remoteAliases.filter(alias => {
			if (force) {
				return true;
			}
			const canonicalKey = this.canonicalHostId(alias);
			const last = this.lastRemoteScanAtByHost.get(canonicalKey) ?? 0;
			return (now - last >= REMOTE_SCAN_MIN_INTERVAL_MS) || !this.discoveredRemoteSessionsByHost.has(canonicalKey);
		});
		if (hostsToScan.length === 0) {
			return;
		}

		await Promise.allSettled(hostsToScan.map(async hostAlias => {
			try {
				const canonicalKey = this.canonicalHostId(hostAlias);
				const canonicalAlias = this.findCloudHost(hostAlias)?.alias || hostAlias;
				const resp = await this.adeSessions!.fastScanHost!(
					canonicalAlias,
					{ maxPerEngine: MAX_SESSIONS_PER_ENGINE, timeoutMs: 6000, forceProbe: force },
				);
				if (this._store.isDisposed || gen !== this.scanGeneration) {
					return;
				}
				if (resp?.ok) {
					this.lastRemoteScanAtByHost.set(canonicalKey, Date.now());
				}
				const revived = resp?.sessions ? [...resp.sessions] : [];
				if (revived.length > 0 || resp?.ok) {
					this.discoveredRemoteSessionsByHost.set(canonicalKey, revived);
				}
				this.rebuildAndRender(!force);
			} catch {
				// Keep existing cached sessions for this host; leave lastRemoteScanAtByHost unset so next refresh retries
			}
		}));
	}

	private resolveOpenTabInfo(resUri: URI): void {
		const key = resUri.toString();
		if (this.openTabInfoInFlight.has(key) || this._store.isDisposed) {
			return;
		}
		this.openTabInfoInFlight.add(key);
		void this.commandService.executeCommand<IAdeEngineSession | undefined>('aexus.agentEngines.info', resUri)
			.then(info => {
				if (this._store.isDisposed || !info?.projectUri) { return; }
				const projectUri = URI.revive(info.projectUri);
				if (projectUri) {
					this.openTabInfoCache.set(key, { projectUri, label: info.label });
					this.scheduleRebuild();
				}
			})
			.catch(() => undefined)
			.finally(() => {
				this.openTabInfoInFlight.delete(key);
			});
	}

	// ── Unified Session Merging & Tier Classification (Not Scoped to Any Project!) ──

	private rebuildAndRender(background = false): void {
		if (this._store.isDisposed) {
			return;
		}
		if (this.reordering) { return; }
		if (this.renamingKey !== undefined) {
			this.pendingRebuildAfterRename = true;
			return;
		}
		const monitored = this.getEffectiveMonitoredHostIds();
		const byKey = new Map<string, IAdeGlobalSessionEntry>();

		const sessionTier = (resource: URI, key: string): AdeSessionTier => {
			const model = this.chatService?.getSession(resource);
			if (model?.getRequests().at(-1)?.response?.isPendingConfirmation.get()) { return 'idle'; }
			// Submitting a prompt proves that a turn is outstanding, not that
			// the underlying engine has begun processing it.
			return this.liveActivity.get(key) ?? 'idle';
		};

		const resolveHostMeta = (projectUri: URI, explicitHost?: string): { hostId: string; hostLabel: string; hostOs?: string } => {
			// Check explicit agent.host FIRST so agents running on local or a different host inside a cloud project are attributed accurately
			if (explicitHost) {
				const trimmedHost = explicitHost.trim();
				if (trimmedHost.toLowerCase() === 'local') {
					return { hostId: LOCAL_HOST_ID, hostLabel: localHostDisplayLabel(), hostOs: resolveLocalOsIconKind() };
				}
				const h = this.findCloudHost(trimmedHost);
				const canonicalId = (h?.alias || h?.hostName || h?.id || trimmedHost).trim().toLowerCase();
				return { hostId: canonicalId, hostLabel: h?.alias || h?.name || trimmedHost, hostOs: h?.os };
			}
			if (isCloudProjectUri(projectUri) && projectUri.authority) {
				const h = this.findCloudHost(projectUri.authority);
				const canonicalId = (h?.alias || h?.hostName || h?.id || projectUri.authority).trim().toLowerCase();
				return { hostId: canonicalId, hostLabel: h?.alias || h?.name || projectUri.authority, hostOs: h?.os };
			}
			return { hostId: LOCAL_HOST_ID, hostLabel: localHostDisplayLabel(), hostOs: resolveLocalOsIconKind() };
		};

		const upsert = (entry: IAdeGlobalSessionEntry) => {
			if (!monitored.has(entry.hostId)) {
				return;
			}
			const existing = byKey.get(entry.key);
			if (!existing) {
				byKey.set(entry.key, entry);
				return;
			}
			byKey.set(entry.key, {
				...existing,
				...entry,
				updated: Math.max(existing.updated, entry.updated),
				ctxPct: entry.ctxPct ?? existing.ctxPct,
			});
		};

		// 2. All discovered local + remote native sessions across ALL projects
		const allDiscovered: IAdeEngineSession[] = [
			...this.discoveredLocalSessions,
			...this.catalog,
			...Array.from(this.discoveredRemoteSessionsByHost.values()).flat(),
			...this.liveSessions,
		];
		const projectNames = new Map<string, string>();
		for (const sess of allDiscovered) {
			const key = sess.resource.toString();
			const hostMeta = resolveHostMeta(sess.projectUri);
			const tier = sessionTier(sess.resource, key);
			const projectKey = sess.projectUri.toString();
			let projectName = projectNames.get(projectKey);
			if (!projectName) {
				projectName = this.adeProjects?.getProjectName(sess.projectUri) || extractProjectName(sess.projectUri);
				projectNames.set(projectKey, projectName);
			}
			const serviceTitle = this.adeSessions?.getSessionTitle?.(sess.resource);
			const cachedTitle = this.customTitles.get(key);
			const label = serviceTitle || (sess.customLabel && sess.label ? sess.label : undefined) || cachedTitle || sess.label || this.adeSessions?.getEngineName(sess.engineId) || sess.engineId;

			upsert({
				...sess,
				waiting: this.liveActivity.get(key) === 'idle',
				key,
				engineName: this.adeSessions?.getEngineName(sess.engineId) ?? sess.engineId,
				projectKey,
				projectName,
				hostId: hostMeta.hostId,
				hostLabel: hostMeta.hostLabel,
				hostOs: hostMeta.hostOs,
				label,
				customLabel: sess.customLabel || this.customTitles.has(key),
				tier,
				updated: sess.updated ?? 0,
				pinned: this.pinnedKeys.has(key),
			});
		}

		// Include open editor tabs (ChatEditorInput, RemoteAgentInput, AdeExtensionWebviewEditorInput)
		// before their first catalog entry arrives.
		const openSessionUris = new Set<string>();
		for (const editor of this.editorService.editors) {
			const resUri = editor instanceof ChatEditorInput
				? editor.sessionResource
				: nativeSessionResource(editor);
			if (!resUri || !resUri.scheme.startsWith('aexus-')) {
				continue;
			}
			const key = resUri.toString();
			openSessionUris.add(key);
			if (byKey.has(key)) {
				continue;
			}
			const engineId = resUri.scheme;
			const tier = sessionTier(resUri, key);
			let resolvedProjectUri: URI | undefined;
			if (editor.typeId === 'workbench.input.adeRemote') {
				const remoteReq = (editor as { readonly request?: URI }).request;
				if (URI.isUri(remoteReq) && remoteReq.authority.startsWith('aexus+')) {
					const rawAlias = remoteReq.authority.slice('aexus+'.length);
					const canonicalAlias = this.findCloudHost(rawAlias)?.alias || rawAlias;
					resolvedProjectUri = URI.from({ scheme: AEXUS_SSH_SCHEME, authority: canonicalAlias, path: remoteReq.path || '/' });
				}
			}
			const cachedInfo = this.openTabInfoCache.get(key);
			if (!resolvedProjectUri) {
				resolvedProjectUri = cachedInfo?.projectUri;
			}
			if (!resolvedProjectUri) {
				this.resolveOpenTabInfo(resUri);
			}
			const targetProj = resolvedProjectUri ?? URI.file('/');
			const hostMeta = resolveHostMeta(targetProj);
			const resolvedProjectName = this.adeProjects?.getProjectName(targetProj) || extractProjectName(targetProj);

			let firstSeen = this.openTabFirstSeenAt.get(key);
			if (firstSeen === undefined) {
				firstSeen = Date.now();
				this.openTabFirstSeenAt.set(key, firstSeen);
			}

			let editorName: string | undefined;
			try {
				editorName = editor.getName();
			} catch {
				editorName = editor instanceof ChatEditorInput
					? (editor.options.restoredTitle || editor.options.title?.preferred || editor.options.title?.override)
					: undefined;
			}

			upsert({
				key,
				engineId,
				engineName: this.adeSessions?.getEngineName(engineId) ?? engineId,
				resource: resUri,
				projectUri: targetProj,
				projectKey: targetProj.toString(),
				projectName: resolvedProjectName,
				hostId: hostMeta.hostId,
				hostLabel: hostMeta.hostLabel,
				hostOs: hostMeta.hostOs,
				label: this.adeSessions?.getSessionTitle?.(resUri) || this.customTitles.get(key) || cachedInfo?.label || editorName || engineId,
				tier,
				updated: firstSeen,
				pinned: this.pinnedKeys.has(key),
			});
		}
		for (const seenKey of [...this.openTabFirstSeenAt.keys()]) {
			if (!openSessionUris.has(seenKey)) {
				this.openTabFirstSeenAt.delete(seenKey);
				this.openTabInfoCache.delete(seenKey);
			}
		}

		const entries = [...byKey.values()].filter(entry => !this.pendingDeleteKeys.has(entry.key));
		const rank = this.groupMode === 'manual' ? new Map(this.manualOrder.map((key, index) => [key, index])) : undefined;
		entries.sort((a, b) => {
			if (a.pinned !== b.pinned) {
				return a.pinned ? -1 : 1;
			}
			if (rank) {
				const delta = (rank.get(a.key) ?? rank.size) - (rank.get(b.key) ?? rank.size);
				if (delta) { return delta; }
			}
			return b.updated - a.updated || a.key.localeCompare(b.key);
		});
		this.allEntries = entries;
		this.applyFilterAndRenderList(background);
	}

	private matchesSearch(entry: IAdeGlobalSessionEntry, q: string): boolean {
		if (!q) {
			return true;
		}
		return entry.label.toLowerCase().includes(q)
			|| entry.projectName.toLowerCase().includes(q)
			|| !!entry.model?.toLowerCase().includes(q)
			|| !!entry.parentId?.toLowerCase().includes(q)
			|| !!entry.nativeId?.toLowerCase().includes(q)
			|| entry.engineName.toLowerCase().includes(q)
			|| entry.hostLabel.toLowerCase().includes(q)
			|| entry.projectUri.path.toLowerCase().includes(q)
			|| entry.projectUri.fsPath.toLowerCase().includes(q);
	}

	private loadCategories(): AdeSessionCategories {
		return new AdeSessionCategories(this.storageService, structure => this.refreshCategories(structure));
	}

	get categoryEntries(): readonly IAdeGlobalSessionEntry[] { return this.allEntries; }

	get currentCategory(): string { return filterName(this.activeFilter); }

	private refreshCategories(structure: boolean): void {
		if (!this.categories.order.includes(this.activeFilter)) { this.activeFilter = 'all'; }
		if (!this.filterTabs) { return; }
		if (structure) { this.renderFilters(); }
		this.applyFilterAndRenderList(true);
	}

	showCategory(name: string): void {
		this.showList(false, this.categories.resolve(name));
	}

	private renderFilters(): void {
		clearNode(this.filterTabs);
		this.filterTabButtons.clear();
		const strip = $('.ade-as-filter-strip');
		const win = getWindow(this.filterTabs);
		let snapTimer: number | undefined;
		strip.onwheel = e => {
			if (e.deltaY && !e.deltaX && !e.ctrlKey && strip.scrollWidth > strip.clientWidth) {
				e.preventDefault();
				// Let small wheel deltas accumulate before snapping to a whole tab.
				strip.style.scrollSnapType = 'none';
				strip.scrollLeft += e.deltaY;
				win.clearTimeout(snapTimer);
				snapTimer = win.setTimeout(() => strip.style.scrollSnapType = '', 120);
			}
		};
		for (const filter of this.categories.order) {
			if (typeof filter !== 'string' && filter === this.renamingCategory) {
				const host = append(strip, $('.ade-as-filter-tab.is-renaming', { 'data-tier': 'category' }));
				const input = append(host, $('input.ade-as-category-rename-input', {
					type: 'text',
					value: filter.name,
					'aria-label': adeBi('Rename category', '重命名分类'),
				})) as HTMLInputElement;
				let finished = false;
				let readyForBlur = false;
				const cancel = () => {
					if (finished) { return; }
					finished = true;
					this.renamingCategory = undefined;
					this.renderFilters();
				};
				const commit = () => {
					if (finished) { return; }
					const trimmed = input.value.trim();
					if (!trimmed || trimmed === filter.name) {
						cancel();
						return;
					}
					const invalid = this.categories.validate(trimmed, filter);
					if (invalid) {
						input.classList.add('is-invalid');
						input.title = invalid;
						input.focus({ preventScroll: true });
						return;
					}
					finished = true;
					this.renamingCategory = undefined;
					this.categories.edit(trimmed, filter);
				};
				input.oninput = () => {
					const invalid = this.categories.validate(input.value, filter);
					input.classList.toggle('is-invalid', Boolean(invalid));
					input.title = invalid ?? '';
				};
				input.onmousedown = e => e.stopPropagation();
				input.onclick = e => e.stopPropagation();
				input.onkeydown = e => {
					e.stopPropagation();
					if (e.isComposing || e.keyCode === 229) { return; }
					if (e.key === 'Enter') {
						EventHelper.stop(e, true);
						commit();
					} else if (e.key === 'Escape') {
						EventHelper.stop(e, true);
						cancel();
					}
				};
				input.onblur = () => {
					if (!readyForBlur || finished) { return; }
					queueMicrotask(() => {
						if (finished) { return; }
						const trimmed = input.value.trim();
						if (!trimmed || trimmed === filter.name || this.categories.validate(trimmed, filter)) {
							cancel();
						} else {
							commit();
						}
					});
				};
				win.requestAnimationFrame(() => {
					if (finished || !input.isConnected) { return; }
					host.scrollIntoView({ block: 'nearest', inline: 'nearest' });
					input.focus({ preventScroll: true });
					input.select();
					readyForBlur = true;
				});
				continue;
			}
			const btn = append(filter === 'all' ? this.filterTabs : strip, $('button.ade-as-filter-tab', {
				type: 'button', 'data-tier': typeof filter === 'string' ? filter : 'category',
			}, $('span', {}, tierDisplayTitle(filter)))) as HTMLButtonElement;
			this.filterTabButtons.set(filter, btn);
			btn.onclick = () => {
				if (this.activeFilter === filter) { return; }
				this.activeFilter = filter;
				this.applyFilterAndRenderList();
				if (this.list) { this.list.scrollTop = 0; }
				btn.scrollIntoView({ block: 'nearest', inline: 'nearest' });
			};
			if (filter !== 'all') {
				bindFilterReorder(btn, strip, to => this.categories.move(filter, to + 1, true));
			}
			if (typeof filter !== 'string') {
				btn.oncontextmenu = e => {
					EventHelper.stop(e, true);
					this.contextMenuService.showContextMenu({
						getAnchor: () => btn,
						getActions: () => [
							toAction({ id: 'ade.category.open', label: adeBi('Open all in new page', '全部在新主页面打开'), run: () => this.openCategory(filter) }),
							new Separator(),
							toAction({ id: 'ade.category.projects', label: adeBi('Add Projects…', '添加项目…'), run: () => this.addProjects(filter) }),
							toAction({ id: 'ade.category.sessions', label: adeBi('Manage Sessions…', '管理会话…'), run: () => this.manageCategory(filter) }),
							toAction({ id: 'ade.category.rename', label: adeBi('Rename Category…', '重命名分类…'), run: () => { this.renamingCategory = filter; this.renderFilters(); } }),
							new Separator(),
							toAction({ id: 'ade.category.delete', label: adeBi('Delete Category…', '删除分类…'), run: () => this.deleteCategory(filter) }),
						],
					});
				};
			}
		}
		append(this.filterTabs, strip);
		const title = adeBi('New Category…', '新建分类…');
		const add = append(this.filterTabs, $('button.ade-as-bar-btn.codicon.codicon-add', { type: 'button', title, 'aria-label': title }));
		add.onclick = () => this.editCategory();
		this.revealFilter();
		if (this.listBodyEl?.clientHeight) { this.list?.layout(this.listBodyEl.clientHeight); }
	}

	private revealFilter(): void {
		this.filterTabButtons.get(this.activeFilter)?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
	}

	private async editCategory(category?: ISessionCategory): Promise<void> {
		const name = (await this.quickInputService.input({
			anchor: this.listBodyEl, anchorPosition: 'inside',
			title: category ? adeBi('Rename Category', '重命名分类') : adeBi('New Category', '新建分类'),
			placeHolder: adeBi('Category name', '分类名称'), value: category?.name,
			validateInput: async value => this.categories.validate(value, category),
		}))?.trim();
		if (!name || this._store.isDisposed) { return; }
		const item = this.categories.edit(name, category);
		if (!category) {
			this.filterTabButtons.get(item)?.click();
			await this.addProjects(item);
		}
	}

	private openCategory(category: ISessionCategory) {
		return this.commandService.executeCommand('aexus.ade.control', ['category', 'open', category.name]);
	}

	private async addProjects(category: ISessionCategory): Promise<void> {
		const projects = new Map<string, { label: string; description: string; keys: string[] }>();
		for (const entry of this.allEntries) {
			const project = projects.get(entry.projectKey) ?? { label: entry.projectName, description: entry.hostLabel, keys: [] };
			project.keys.push(entry.key);
			projects.set(entry.projectKey, project);
		}
		if (!projects.size) { return; }
		const workspace = new Set(this.adeProjects?.projects.map(p => p.uri.toString()));
		const items = [...projects].sort(([a], [b]) => Number(workspace.has(b)) - Number(workspace.has(a)))
			.map(([, p]) => ({ ...p, description: p.description + ' · ' + p.keys.length }));
		const selected = await this.quickInputService.pick(items, {
			title: category.name, canPickMany: true, matchOnDescription: true,
			placeHolder: adeBi('Add current sessions from projects (Esc to skip)', '添加所选项目的现有会话（Esc 跳过）'),
		});
		if (selected?.length && !this._store.isDisposed) { this.categories.update(category, 'add', selected.flatMap(p => p.keys)); }
	}

	private async manageCategory(category: ISessionCategory): Promise<void> {
		const keys = new Set(category.keys);
		const items = this.allEntries.map(entry => ({
			key: entry.key, label: entry.label, description: [entry.engineName, entry.projectName, entry.hostLabel].join(' · '),
			picked: keys.has(entry.key),
		}));
		const picked = await this.quickInputService.pick(items, {
			anchor: this.listBodyEl, anchorPosition: 'inside', title: category.name, canPickMany: true,
			placeHolder: adeBi('Choose sessions for this category', '勾选要加入此分类的会话'), matchOnDescription: true,
		});
		if (!picked || this._store.isDisposed) { return; }
		// Retain members of offline or unmonitored hosts.
		for (const item of items) { keys.delete(item.key); }
		for (const item of picked) { keys.add(item.key); }
		this.categories.update(category, 'set', [...keys]);
	}

	private async deleteCategory(category: ISessionCategory): Promise<void> {
		const result = await this.dialogService.confirm({
			message: adeBi('Delete category “' + category.name + '”?', '删除分类“' + category.name + '”？'),
			detail: adeBi('All sessions will be kept.', '所有会话都会保留。'),
			primaryButton: adeBi('Delete', '删除'),
		});
		if (!result.confirmed || this._store.isDisposed) { return; }
		this.categories.delete(category);
	}

	private applyFilterAndRenderList(background = false): void {
		if (this.openCategoryBtn) {
			this.openCategoryBtn.hidden = typeof this.activeFilter === 'string' || !this.activeFilter.keys.length;
		}
		const q = this.searchQuery.trim().toLowerCase();
		const searched = q ? this.allEntries.filter(entry => this.matchesSearch(entry, q)) : this.allEntries;
		const counts = { all: searched.length, running: 0, idle: 0 };
		const searchedKeys = this.filterTabButtons.size > 3 ? new Set<string>() : undefined;
		for (const entry of searched) {
			counts[entry.tier]++;
			searchedKeys?.add(entry.key);
		}
		for (const [id, btn] of this.filterTabButtons) {
			const selected = this.activeFilter === id;
			const count = typeof id === 'string' ? counts[id] : id.keys.reduce((n, key) => n + (searchedKeys?.has(key) ? 1 : 0), 0);
			const text = tierDisplayTitle(id) + ' (' + count + ')';
			btn.dataset.count = String(count);
			btn.setAttribute('aria-label', text);
			btn.title = text;
			btn.classList.toggle('is-active', selected);
			btn.setAttribute('aria-pressed', String(selected));
		}
		if (this.reordering) { return; }
		const members = typeof this.activeFilter === 'string' ? undefined : new Set(this.activeFilter.keys);
		const rows = this.activeFilter === 'all' ? searched : searched.filter(entry => members ? members.has(entry.key) : this.activeFilter === entry.tier);
		const list = this.list;
		let start = 0;
		let suffix = 0;
		if (background && list?.length) {
			// A single live timestamp should not replace thousands of unchanged
			// rows or disturb focus on controls belonging to other sessions.
			const same = (row: IAdeGlobalSessionEntry, old: IAdeGlobalSessionEntry) =>
				row.key === old.key && row.label === old.label && row.tier === old.tier && row.waiting === old.waiting && row.pinned === old.pinned
				&& row.model === old.model && row.nativePending === old.nativePending && row.wakeAt === old.wakeAt && row.parentId === old.parentId
				&& (row.updated === old.updated || formatCompactRelativeTime(row.updated) === formatCompactRelativeTime(old.updated))
				&& row.externalTurn === old.externalTurn && row.projectName === old.projectName
				&& row.hostLabel === old.hostLabel && row.hostOs === old.hostOs && row.ctxPct === old.ctxPct;
			const common = Math.min(rows.length, list.length);
			while (start < common && same(rows[start], list.element(start))) { start++; }
			if (start === rows.length && start === list.length) { return; }
			while (start + suffix < common && same(rows[rows.length - suffix - 1], list.element(list.length - suffix - 1))) { suffix++; }
		}
		this.visibleKeys = rows.map(row => row.key);

		if (this.emptyEl && this.listHostEl) {
			const isEmpty = rows.length === 0;
			this.emptyEl.hidden = !isEmpty;
			this.listHostEl.style.visibility = isEmpty ? 'hidden' : 'visible';
			if (isEmpty) {
				clearNode(this.emptyEl);
				const category = typeof this.activeFilter === 'string' ? undefined : this.activeFilter;
				const alternative = TIER_ORDER.find(tier => counts[tier]);
				const msg = this.isLoading && !q
					? localize('adeSessionsLoadingMsg', "Scanning sessions across monitored hosts...")
					: q && !alternative ? localize('adeSessionsNoSearchMatch', "No sessions match \"{0}\".", this.searchQuery.trim())
						: q ? localize('adeSessionsNoMatchInTab', "No matches in {0}.", tierDisplayTitle(this.activeFilter))
							: category ? adeBi('No sessions in this category yet.', '此分类还没有会话。')
								: localize('adeSessionsNoFilterMatch', "No {0} sessions right now.", tierDisplayTitle(this.activeFilter).toLowerCase());
				append(this.emptyEl, $('span.ade-as-empty-icon.codicon.' + (q ? 'codicon-search' : 'codicon-comment-discussion'), { 'aria-hidden': 'true' }));
				append(this.emptyEl, $('.ade-as-empty-text', {}, msg));
				if (!this.isLoading || q) {
					const cta = append(this.emptyEl, $('button.ade-as-empty-cta', { type: 'button' })) as HTMLButtonElement;
					if (category && !q) {
						cta.textContent = adeBi('Manage Sessions…', '管理会话…');
						cta.onclick = () => this.manageCategory(category);
					} else if (alternative) {
						cta.textContent = tierDisplayTitle(alternative) + ' (' + counts[alternative] + ')';
						cta.onclick = () => this.filterTabButtons.get(alternative)?.click();
					} else if (q) {
						cta.textContent = localize('adeClearSearch', "Clear search");
						cta.onclick = () => this.showList(false, this.activeFilter);
					} else {
						append(cta, $('span.codicon.codicon-add'));
						append(cta, $('span', {}, localize('adeStartSessionCta', "Start Session")));
						cta.onclick = () => { void this.startNewSessionInteractive(); };
					}
				}
			}
		}

		if (this.list) {
			const scrollTop = this.list.scrollTop;
			this.list.splice(start, this.list.length - start - suffix, rows.slice(start, rows.length - suffix));
			this.syncEditorSelection();
			this.list.scrollTop = Math.min(scrollTop, Math.max(0, this.list.scrollHeight - this.list.renderHeight));
		}
	}

	// ── Session Actions & Context Menu ──

	private syncEditorSelection(): void {
		const list = this.list;
		if (!list) { return; }
		const active = this.editorService.activeEditor;
		const key = (active instanceof ChatEditorInput ? active.sessionResource : nativeSessionResource(active))?.toString();
		let index = -1;
		for (let i = 0; key && i < list.length; i++) {
			const row = list.element(i);
			if (row.key === key) { index = i; break; }
		}
		if ((list.getSelection()[0] ?? -1) !== index) { list.setSelection(index < 0 ? [] : [index]); }
	}

	private get secretaryEngineKey(): string {
		return this.sidebar ? `aexus.ade.secretary.${this.sidebar.view}.engine` : 'aexus.ade.secretary.engine';
	}

	private focusSecretaryInput(): void {
		// Code remains mounted behind the native pages while an engine is loading.
		if (this.isBodyVisible() && this.contextKeyService.contextMatchesRules(this.sidebar ? AexusWorkViewContext : AexusBuildViewContext)) {
			this.chat?.focusInput();
		}
	}

	private renderSecretaryArea(shell: HTMLElement): void {
		this.chatArea = append(shell, $('.ade-side-conversation.is-secretary'));
		this.chatArea.hidden = !this.sidebar;
		this.chatHeader = append(this.chatArea, $('.ade-side-chat-header'));
		this.chatHost = append(this.chatArea, $('.ade-side-chat-host'));
	}

	private activateSecretary(): void {
		if (!this.sidebar) {
			this.setProjectActive(false);
			this.livePollScheduler.cancel();
			this.listArea.hidden = true;
			this.sessionsButton.setAttribute('aria-pressed', 'false');
			this.secretaryButton.setAttribute('aria-pressed', 'true');
		}
		this.chatArea.hidden = false;
		clearNode(this.chatHeader);
	}

	private layoutChat(): void {
		if (this.chatHost.clientWidth && this.chatHost.clientHeight) {
			this.chat?.layout(this.chatHost.clientHeight, this.chatHost.clientWidth);
		}
	}

	get currentSession(): URI | undefined { return this.activeResource; }

	protected get hasLiveSecretaryModel(): boolean {
		return Boolean(this.model.value);
	}

	protected get pendingSecretaryOpenPromise(): Promise<IAdeEngineSession | undefined> | undefined {
		return this.pendingSecretaryOpen;
	}

	protected get pendingResumeResource(): URI | undefined {
		return this.releasedSecretaryResource;
	}

	private cancelPendingSecretaryLoad(): void {
		this.rememberSecretaryDraft();
		this.secretaryLoad++;
		this.chatLoad++;
		this.pendingSecretaryOpen = undefined;
		if (this.activeResource && !this.model.value) {
			this.releasedSecretaryResource ??= this.activeResource;
			this.activeResource = undefined;
		}
	}

	/**
	 * Safely releases the active Secretary `ChatModel` reference while hidden and idle
	 * (preserving the mounted container & `secretaryDrafts`), transparently re-binding on next visibility.
	 */
	releaseIdleChatModel(): boolean {
		if (this._store.isDisposed || this.isBodyVisible() || !this.model.value) {
			return false;
		}
		const chatModel = this.model.value.object;
		if (chatModel.requestInProgress.get() || chatModel.getPendingRequests().length > 0) {
			return false;
		}
		const inputState = chatModel.inputModel.state.get();
		if (this.chat?.getInput().trim() || Boolean(inputState?.inputText?.trim()) || (inputState?.attachments.length ?? 0) > 0) {
			return false;
		}
		this.rememberSecretaryDraft();
		this.releasedSecretaryResource = this.activeResource;
		this.secretaryLoad++;
		this.chatLoad++;
		this.activeResource = undefined;
		this.chat?.setModel(undefined);
		this.chat?.setVisible(false);
		this.model.clear();
		return true;
	}

	setPinned(key: string, pinned: boolean): void {
		if (pinned) { this.pinnedKeys.add(key); }
		else { this.pinnedKeys.delete(key); }
		this.persistPinned();
		this.rebuildAndRender();
	}

	private rememberSecretaryDraft(): void {
		if (!this.chat || !this.activeResource || !this.model.value) { return; }
		const draft = this.chat.getInput();
		const key = this.activeResource.toString();
		if (draft.trim()) { this.secretaryDrafts.set(key, draft); }
		else { this.secretaryDrafts.delete(key); }
	}

	showProject(resource?: URI): void {
		if (!this.projectPane) { return; }
		this.showList(true);
		if (resource) { void this.projectPane.focusProject(resource); }
		this.layoutProject();
	}

	showSessions(filter?: AdeSessionFilterTab): void {
		if (this.sidebar) {
			this.rememberSecretaryDraft();
			this.releasedSecretaryResource = undefined;
			this.secretaryLoad++;
			this.chatLoad++;
			this.activeResource = undefined;
			this.chat?.setModel(undefined);
			this.chat?.setVisible(false);
			this.model.clear();
			if (this.isBodyVisible()) { this.sidebar.close(); }
			return;
		}
		this.showList(false, filter);
	}

	private setProjectActive(active: boolean): void {
		if (this.projectArea) { this.projectArea.hidden = !active; }
		this.projectButton?.setAttribute('aria-pressed', String(active));
		this.projectPane?.setVisible(active && this.isBodyVisible());
	}

	private showList(project: boolean, filter?: SessionFilter): void {
		if (this.projectPane) {
			this.storageService?.store(STORAGE_KEY_TAB, project ? 'project' : 'all', StorageScope.WORKSPACE, StorageTarget.MACHINE);
		}
		this.rememberSecretaryDraft();
		if (filter) {
			this.activeFilter = filter;
			if (this.list) { this.list.scrollTop = 0; }
			const input = this.searchInputEl;
			if (input) { input.value = ''; input.dispatchEvent(new (getWindow(this.listArea).Event)('input')); }
		}
		this.secretaryLoad++;
		this.chatLoad++;
		this.activeResource = undefined;
		this.chat?.setModel(undefined);
		this.chat?.setVisible(false);
		this.model.clear();
		this.chatArea.hidden = true;
		this.listArea.hidden = project;
		this.secretaryButton.setAttribute('aria-pressed', 'false');
		this.sessionsButton.setAttribute('aria-pressed', String(!project));
		this.setProjectActive(project);
		if (project) { this.scheduleNextLivePoll(0); return; }
		this.scheduleNextLivePoll();
		this.rebuildAndRender();
		this.list?.layout(this.listBodyEl?.clientHeight, this.listArea.clientWidth);
		this.revealFilter();
		void this.refreshAll(false);
	}

	openSecretary(engine?: string, fresh = false, resume?: string, focus = true): Promise<IAdeEngineSession | undefined> {
		if (fresh || (resume && this.releasedSecretaryResource && resume !== this.releasedSecretaryResource.toString())) {
			this.releasedSecretaryResource = undefined;
		}
		const load = this.secretaryLoad;
		const promise = this.openingSecretary.queue(() => {
			if (load !== this.secretaryLoad || this._store.isDisposed) {
				return Promise.resolve(undefined);
			}
			return this.loadSecretary(engine, fresh, resume, focus, load);
		});
		this.pendingSecretaryOpen = promise;
		void promise.finally(() => {
			if (this.pendingSecretaryOpen === promise) {
				this.pendingSecretaryOpen = undefined;
			}
		});
		return promise;
	}

	private async loadSecretary(
		engine: string | undefined,
		fresh: boolean,
		resume: string | undefined,
		focus: boolean,
		load: number,
	): Promise<IAdeEngineSession | undefined> {
		if (!this.adeSessions || this._store.isDisposed || load !== this.secretaryLoad) { return; }
		if (!this.activeResource) {
			this.activateSecretary();
			append(this.chatHeader, $('span.codicon.codicon-loading.codicon-modifier-spin', { 'aria-hidden': 'true' }));
		}
		this.secretaryButton?.setAttribute('aria-busy', 'true');
		const preferred = engine || this.storageService?.get(this.secretaryEngineKey, StorageScope.PROFILE);
		try {
			const engines = preferred ? [] : await this.adeSessions.getEngines();
			if (load !== this.secretaryLoad || this._store.isDisposed) { return; }
			const id = preferred ?? engines.find(e => e.id === 'aexus-codex')?.id ?? engines.find(e => e.id.startsWith('aexus-'))?.id;
			if (!id) { throw new Error('Install an agent engine to use Secretary.'); }
			const session = await this.adeSessions.secretary(id, fresh, resume, this.sidebar?.view);
			if (load !== this.secretaryLoad || this._store.isDisposed) { return; }
			await this.showSecretary(session, focus, load);
			if (load !== this.secretaryLoad || this._store.isDisposed) { return; }
			if (this.activeResource && this.model.value) {
				this.releasedSecretaryResource = undefined;
			}
			return session;
		} catch (error) {
			if (load === this.secretaryLoad && !this._store.isDisposed) {
				this.notificationService.error(String(error));
			}
			return undefined;
		} finally {
			if (load === this.secretaryLoad && !this._store.isDisposed) {
				if (!this.activeResource && this.currentTab === 'secretary') { this.showSessions(); }
				this.secretaryButton?.removeAttribute('aria-busy');
			}
		}
	}

	async askSecretaryAbout(session?: IAdeEngineSession): Promise<void> {
		if (!this.activeResource || !this.model.value) {
			if (!await this.openSecretary(undefined, false, this.releasedSecretaryResource?.toString(), false)) { return; }
		}
		if (!this.chat) { return; }
		if (session) {
			const draft = this.chat.getInput();
			const target = session.taskId && session.parentResource || session.resource;
			const name = this.allEntries.find(row => row.resource.toString() === target.toString())?.label ?? session.label;
			this.chat.attachmentModel.addContext({ kind: 'sessionReference', id: target.toString(), name, value: target });
			const prompt = session.taskId
				? adeBi(`Check the status of task ${session.taskId}.`, `请查看任务 ${session.taskId} 的进展。`)
				: adeBi('Review the latest progress of the attached session.', '请查看所附会话的最新进展。');
			if (!draft.endsWith(prompt)) { this.chat.setInput(draft ? draft + '\n' + prompt : prompt); }
		}
		this.focusSecretaryInput();
	}

	private get secretaryPickerAnchor(): HTMLElement {
		const area = findDescendantByClass(this.chatHost, 'chat-welcome-view-container');
		if (area?.clientHeight) { return area; }
		return findDescendantByClass(this.chatHost, 'interactive-list') ?? this.chatHost;
	}

	private async pickSecretaryHistory(): Promise<void> {
		this.rememberSecretaryDraft();
		const sessions = await this.adeSessions?.secretaries(this.sidebar?.view) ?? [];
		const items = sessions.flatMap(session => {
			const key = session.resource.toString();
			const active = this.activeResource?.toString() === key;
			const draft = this.secretaryDrafts.get(key);
			const untitled = session.label === 'Secretary · ' + this.adeSessions?.getEngineName(session.engineId);
			if (!active && untitled && !draft && !session.running && !session.waiting) { return []; }
			const title = untitled ? adeBi('New conversation', '新对话') : session.label;
			const time = session.updated ? formatCompactRelativeTime(session.updated) : '';
			return [{
				label: draft ? adeBi('Draft · ', '草稿 · ') + draft.trim().replace(/\s+/g, ' ').slice(0, 72) : title,
				...agentPickerIcon(this.adeSessions?.getIcon(session.engineId)),
				buttons: [{ iconClass: ThemeIcon.asClassName(Codicon.edit), tooltip: adeBi('Rename session', '重命名会话') }],
				detail: [this.adeSessions?.getEngineName(session.engineId), active && adeBi('Current', '当前'), session.running && tierDisplayTitle('running'), session.waiting && tierDisplayTitle('idle'), time].filter(Boolean).join(' · '),
				session,
			}];
		});
		const pick = await this.quickInputService.pick(items, {
			anchor: this.secretaryPickerAnchor, anchorPosition: 'inside',
			placeHolder: adeBi('Search secretary history', '搜索各引擎的秘书对话'),
			matchOnDetail: true,
			activeItem: items.find(item => item.session.resource.toString() === this.activeResource?.toString()),
			onDidTriggerItemButton: async ({ item }) => {
				const name = await this.quickInputService.input({
					anchor: this.secretaryPickerAnchor, anchorPosition: 'inside',
					value: item.session.label, prompt: adeBi('Session name', '会话名称'),
				});
				if (!name?.trim()) { return; }
				try { await this.adeSessions?.rename(item.session, name); }
				catch (error) { this.notificationService.error(error instanceof Error ? error : String(error)); }
			},
		});
		if (pick && pick.session.resource.toString() !== this.activeResource?.toString()) {
			await this.openSecretary(pick.session.engineId, false, pick.session.resource.toString());
		}
	}

	private async openSession(entry: IAdeEngineSession): Promise<void> {
		if (this.projectNavigation?.focusedProject && !isEqual(this.projectNavigation.focusedProject.uri, entry.projectUri)) {
			this.projectNavigation.goHome();
		}
		this.projectNavigation?.selectProject(entry.projectUri);
		this.adeProjects?.selectProject(entry.projectUri);
		const owner = entry.taskId && entry.parentResource;
		const target = owner ? this.allEntries.find(row => row.key === owner.toString()) ?? { resource: owner, label: entry.projectUri.path.split('/').pop() || entry.label } : entry;
		await openAgentSessionInEditor(this.instantiationService, this.editorService, target, this.adeSessions);
	}

	private async showSecretary(entry: IAdeEngineSession, focus: boolean, load: number): Promise<void> {
		if (!this.chatService) { throw new Error('Chat unavailable'); }
		this.rememberSecretaryDraft();
		const generation = ++this.chatLoad;
		this.chat?.setModel(undefined);
		this.model.clear();
		this.activeResource = entry.resource;
		this.activateSecretary();
		if (!this.sidebar) {
			const back = append(this.chatHeader, $('button.codicon.codicon-arrow-left', { title: 'Back to sessions', 'aria-label': 'Back to sessions' }));
			back.onclick = () => this.showSessions();
		}
		this.storageService?.store(this.secretaryEngineKey, entry.engineId, StorageScope.PROFILE, StorageTarget.USER);
		const engineName = this.adeSessions?.getEngineName(entry.engineId) ?? entry.engineId;
		const switchLabel = adeBi('Switch secretary engine', '切换秘书引擎');
		const choose = append(this.chatHeader, $('button.ade-secretary-engine', { type: 'button', title: switchLabel + ' · ' + engineName, 'aria-label': switchLabel }));
		append(choose, $('span.ade-secretary-mark', { 'aria-hidden': 'true' }));
		append(choose, $('span.ade-side-title', {}, engineName));
		append(choose, $('span.codicon.codicon-chevron-down'));
		choose.onclick = async () => {
			const engines = await this.adeSessions?.probeEnginesForProject?.();
			const choices = (engines?.allEngines ?? []).filter(e => e.id.startsWith('aexus-')).map(e => ({
				...agentPickerIcon(e.icon), label: e.name, id: e.id,
				description: e.id === entry.engineId ? adeBi('Current', '当前') : e.available ? '' : adeBi('Not installed', '未安装'),
			}));
			const pick = await this.quickInputService.pick(choices, {
				anchor: this.secretaryPickerAnchor, anchorPosition: 'inside', activeItem: choices.find(e => e.id === entry.engineId),
				placeHolder: adeBi('Choose a secretary engine', '选择秘书引擎'),
			});
			if (pick && pick.id !== entry.engineId) { await this.openSecretary(pick.id); }
		};
		const historyLabel = adeBi('Secretary history', '秘书历史会话');
		const history = append(this.chatHeader, $('button.codicon.codicon-history', { type: 'button', title: historyLabel, 'aria-label': historyLabel }));
		history.onclick = () => void this.pickSecretaryHistory();
		const fresh = append(this.chatHeader, $('button.codicon.codicon-add', { title: 'New secretary conversation', 'aria-label': 'New secretary conversation' }));
		fresh.onclick = () => void this.openSecretary(entry.engineId, true);
		if (this.sidebar) {
			const label = adeBi('Close Secretary', '收起秘书');
			const close = append(this.chatHeader, $('button.codicon.codicon-close', { type: 'button', title: label, 'aria-label': label }));
			close.onclick = this.sidebar.close;
		}
		if (!this.chat) {
			this.chat = createSidebarChat(this._store, this.instantiationService, this.contextKeyService, this.id, this.chatHost);
			this._register(this.chat.onDidChangeEmptyState(() => this.renderSecretaryWelcome()));
		}
		this.chat.setVisible(this.isBodyVisible());
		this.layoutChat();
		let ref: IChatModelReference | undefined;
		try {
			ref = await this.chatService.acquireOrLoadSession(entry.resource, ChatAgentLocation.Chat, CancellationToken.None, 'ADE sidebar');
		} catch (error) {
			if (generation !== this.chatLoad || load !== this.secretaryLoad || this._store.isDisposed) {
				if (this.activeResource === entry.resource && !this.model.value) {
					this.activeResource = undefined;
				}
				return;
			}
			this.activeResource = undefined;
			throw error;
		}
		if (generation !== this.chatLoad || load !== this.secretaryLoad || this._store.isDisposed) {
			ref?.dispose();
			if (this.activeResource === entry.resource && !this.model.value) {
				this.activeResource = undefined;
			}
			return;
		}
		if (!ref) {
			this.activeResource = undefined;
			throw new Error('Session unavailable');
		}
		this.model.value = ref;
		this.chat.setModel(ref.object);
		const draft = this.secretaryDrafts.get(entry.resource.toString());
		if (draft && !this.chat.getInput()) { this.chat.setInput(draft); }
		this.renderSecretaryWelcome();
		this.layoutChat();
		if (focus) { this.focusSecretaryInput(); }
	}

	private renderSecretaryWelcome(): void {
		const widget = this.chat;
		if (!widget || !this.model.value || !widget.isEmpty()) { return; }
		const host = findDescendantByClass(this.chatHost, 'chat-welcome-view-container');
		if (!host || findDescendantByClass(host, 'ade-secretary-welcome')) { return; }
		const welcome = append(host, $('.ade-secretary-welcome'));
		append(welcome, $('span.ade-secretary-mark', { 'aria-hidden': 'true' }));
		append(welcome, $('h3', {}, adeBi('Aexus Secretary', 'Aexus 秘书')));
		for (const [icon, label, prompt] of [
			['pulse', adeBi('Summarize active sessions', '汇总运行中的会话'), adeBi('Summarize running sessions and flag any idle tasks that need my input.', '汇总所有项目中运行的会话，标出空闲会话中需要我处理的事项。')],
			['comment-add', adeBi('Start a project session', '新建项目会话'), adeBi('Create a session in the current project to ', '在当前项目里新建一个会话，帮我')],
			['arrow-swap', adeBi('Relay a message', '跨项目传话'), adeBi('Relay a message from ', '帮我把这条消息转达给')],
		]) {
			const button = append(welcome, $('button', { type: 'button', title: prompt }));
			append(button, $('span.codicon.codicon-' + icon, { 'aria-hidden': 'true' }));
			append(button, $('span.ade-secretary-action-label', {}, label));
			append(button, $('span.codicon.codicon-arrow-right', { 'aria-hidden': 'true' }));
			button.onclick = () => {
				const draft = widget.getInput();
				widget.setInput(draft ? draft + '\n' + prompt : prompt);
				widget.focusInput();
			};
		}
	}

	private async stopSession(entry: IAdeGlobalSessionEntry): Promise<void> {
		try {
			if (this.chatService) {
				await this.chatService.cancelCurrentRequestForSession(entry.resource);
			}
			if (this.adeSessions?.stop) {
				const cloudHost = entry.hostId !== LOCAL_HOST_ID ? this.findCloudHost(entry.hostId) : undefined;
				const canonicalAlias = cloudHost?.alias || entry.hostId;
				await this.adeSessions.stop(
					{ engineId: entry.engineId, resource: entry.resource },
					entry.hostId !== LOCAL_HOST_ID ? { hostAlias: canonicalAlias } : undefined,
				);
			}
			if (this._store.isDisposed) {
				return;
			}
			this.livePollSeq++;
			this.lastLiveStatusSig = '';
			this.liveActivity.delete(entry.key);
			this.liveSessions = this.liveSessions.filter(s => s.resource.toString() !== entry.key);
			this.rebuildAndRender();
		} catch (err) {
			if (!this._store.isDisposed) {
				this.notificationService.error(localize('adeStopSessionFailed', "Failed to stop session: {0}", err instanceof Error ? err.message : String(err)));
			}
		}
	}

	private async commitRename(entry: IAdeGlobalSessionEntry, rawTitle: string): Promise<void> {
		const trimmed = rawTitle.trim();
		this.renamingKey = undefined;
		this.pendingRebuildAfterRename = false;
		if (!trimmed || trimmed === entry.label || !this.adeSessions) { this.rebuildAndRender(); return; }
		try {
			const saving = this.adeSessions.rename(entry, trimmed);
			this.rebuildAndRender();
			await saving;
		} catch (error) {
			this.notificationService.error(error instanceof Error ? error : String(error));
		}
	}

	// A deletion can originate in Projects, the global list or the CLI.
	private forgetSession(resource: URI): void {
		const key = resource.toString();
		const keep = (session: IAdeEngineSession) => session.resource.toString() !== key;
		this.catalogSeq++;
		this.catalog = this.catalog.filter(keep);
		this.liveSessions = this.liveSessions.filter(keep);
		this.discoveredLocalSessions = this.discoveredLocalSessions.filter(keep);
		for (const [host, list] of this.discoveredRemoteSessionsByHost) {
			this.discoveredRemoteSessionsByHost.set(host, list.filter(keep));
		}
		this.livePollSeq++;
		this.scanGeneration++;
		this.forcedScanInFlight = false;
		this.lastLiveStatusSig = '';
		this.liveActivity.delete(key);
		if (this.pinnedKeys.delete(key)) { this.persistPinned(); }
		if (this.customTitles.delete(key)) { this.persistCustomTitles(); }
		this.categories.forget(key);
		this.manualOrder = this.manualOrder.filter(id => id !== key);
		this.storageService?.store(STORAGE_KEY_ORDER, this.manualOrder, StorageScope.PROFILE, StorageTarget.MACHINE);
		this.persistSwrCache();
		if (this.activeResource?.toString() === key) { this.showSessions(); }
		this.rebuildAndRender();
	}

	private async deleteSession(entry: IAdeGlobalSessionEntry): Promise<void> {
		const confirm = await this.dialogService.confirm({
			type: Severity.Warning,
			message: adeBi(localize('adeDeleteSessionConfirm', "Delete session \"{0}\"?", entry.label), '彻底删除“{0}”？', entry.label),
			detail: sessionDeletionTarget(entry, entry.hostLabel) + '\n'
				+ adeBi(localize('adeDeleteSessionDetail', "This will permanently remove the session from {0}.", entry.hostLabel), '原始会话记录将一并删除，此操作无法撤销。'),
			primaryButton: adeBi(localize('adeDeleteBtn', "Delete"), '彻底删除'),
		});
		if (this._store.isDisposed || !confirm.confirmed) {
			return;
		}
		this.pendingDeleteKeys.add(entry.key);
		this.rebuildAndRender();
		try {
			await this.adeSessions?.delete({ engineId: entry.engineId, resource: entry.resource });
		} catch (err) {
			this.pendingDeleteKeys.delete(entry.key);
			if (!this._store.isDisposed) {
				this.rebuildAndRender();
				this.notificationService.error(localize('adeDeleteSessionFailed', "Failed to delete session: {0}", err instanceof Error ? err.message : String(err)));
			}
			return;
		}
		this.pendingDeleteKeys.delete(entry.key);
	}

	private showRowContextMenu(entry: IAdeGlobalSessionEntry, anchor: HTMLElement | IAnchor | IMouseEvent): void {
		const resolvedAnchor: HTMLElement | IAnchor = (Object.prototype.hasOwnProperty.call(anchor, 'posx') && Object.prototype.hasOwnProperty.call(anchor, 'posy'))
			? { x: (anchor as IMouseEvent).posx, y: (anchor as IMouseEvent).posy }
			: anchor as HTMLElement | IAnchor;
		const actions: IAction[] = [
			toAction({
				id: 'ade.as.open',
				label: entry.taskId ? adeBi('Open Parent Conversation', '打开父会话') : adeBi('Open in Editor', '在主区打开'),
				run: () => this.openSession(entry),
			}),
			new Separator(),
			toAction({
				id: 'ade.as.secretary',
				label: adeBi('Ask Secretary About This Session…', '让秘书跟进此会话…'),
				run: () => this.askSecretaryAbout(entry),
			}),
			toAction({
				id: 'ade.as.pin',
				label: entry.pinned ? localize('adeCtxUnpin', "Unpin Session") : localize('adeCtxPin', "Pin to Top"),
				run: () => this.setPinned(entry.key, !entry.pinned),
			}),
		];
		actions.push(sessionCategoryMenu(this.instantiationService, entry.key));

		if (!entry.parentResource) {
			actions.push(toAction({
				id: 'ade.as.rename',
				label: localize('adeCtxRename', "Rename..."),
				run: () => {
					this.renamingKey = entry.key;
					this.applyFilterAndRenderList();
					const list = this.list;
					if (list) {
						for (let i = 0; i < list.length; i++) {
							if (list.element(i).key === entry.key) {
								list.reveal(i);
								break;
							}
						}
					}
				},
			}));
		}

		if (!entry.externalTurn && (entry.tier === 'running' || entry.waiting)) {
			actions.push(
				new Separator(),
				toAction({
					id: 'ade.as.stop',
					label: localize('adeCtxStop', "Stop Session"),
					run: () => this.stopSession(entry),
				}),
			);
		}

		if (entry.hostId === LOCAL_HOST_ID && entry.projectUri.scheme === 'file' && entry.projectUri.path && entry.projectUri.path !== '/') {
			actions.push(
				new Separator(),
				toAction({
					id: 'ade.as.terminal',
					label: localize('adeCtxTerminal', "Open Terminal in Project"),
					run: () => this.commandService.executeCommand('workbench.action.terminal.newWithCwd', { cwd: entry.projectUri.fsPath }).catch(() => undefined),
				}),
			);
		}

		if (!entry.parentResource) {
			actions.push(new Separator(), toAction({
				id: 'ade.as.delete',
				label: localize('adeCtxDelete', "Delete Session..."),
				run: () => this.deleteSession(entry),
			}));
		}

		this.contextMenuService.showContextMenu({
			getAnchor: () => resolvedAnchor,
			getActions: () => actions,
		});
	}
}

// ── View Title Header Actions (Manage Cloud Hosts) ──

let actionsRegistered = false;
export function registerAdeActiveSessionsActions(): void {
	if (actionsRegistered) {
		return;
	}
	actionsRegistered = true;

	registerAction2(class AdeActiveSessionsManageHostsAction extends Action2 {
		constructor() {
			super({
				id: 'workbench.action.ade.activeSessions.manageHosts',
				title: localize2('adeActiveSessionsManageHostsTitle', "Manage Cloud Hosts (SSH)..."),
				icon: Codicon.remote,
				menu: [{
					id: MenuId.ViewTitle,
					when: ContextKeyExpr.equals('view', ADE_ACTIVE_SESSIONS_VIEW_ID),
					group: '1_hosts',
					order: 1,
				}],
			});
		}
		async run(accessor: ServicesAccessor): Promise<void> {
			await accessor.get(ICommandService).executeCommand(ADE_CLOUD_HOSTS_MANAGE_COMMAND_ID);
		}
	});
}
