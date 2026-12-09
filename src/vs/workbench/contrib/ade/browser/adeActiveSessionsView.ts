/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import './media/adeActiveSessionsView.css';
import { asCSSUrl } from '../../../../base/browser/cssValue.js';
import { $, addDisposableListener, append, clearNode, EventHelper, EventType } from '../../../../base/browser/dom.js';
import { IMouseEvent } from '../../../../base/browser/mouseEvent.js';
import { IAnchor } from '../../../../base/browser/ui/contextview/contextview.js';
import { IListRenderer, IListVirtualDelegate } from '../../../../base/browser/ui/list/list.js';
import { IAction, Separator, toAction } from '../../../../base/common/actions.js';
import { Delayer, RunOnceScheduler } from '../../../../base/common/async.js';
import { Codicon } from '../../../../base/common/codicons.js';
import { Event } from '../../../../base/common/event.js';
import { KeyCode } from '../../../../base/common/keyCodes.js';
import { DisposableStore } from '../../../../base/common/lifecycle.js';
import { isMacintosh } from '../../../../base/common/platform.js';
import { basename } from '../../../../base/common/resources.js';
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
import { IEditorService, SIDE_GROUP } from '../../../services/editor/common/editorService.js';
import { ChatEditorInput } from '../../chat/browser/widgetHosts/editor/chatEditorInput.js';
import { IChatService } from '../../chat/common/chatService/chatService.js';
import {
	ADE_ACTIVE_SESSIONS_VIEW_ID,
	ADE_CLOUD_HOSTS_MANAGE_COMMAND_ID,
	IAdeAgent,
	IAdeEditorService,
	IAdeProject,
	IAdeProjectsService,
	normalizeAdeShortEngineId,
} from '../common/ade.js';
import { AdeProjectContextUsageTracker, onDidUpdateAdeSessionUsage } from './adeContextUsageTracker.js';
import { AdeExtensionWebviewEditorInput, AdeSessionEditorInput } from './adeSessionEditor.js';
import { IAdeEngine, IAdeEngineSession, IAdeSessionsService } from './adeSessionsService.js';

const LOCAL_HOST_ID = 'local';
const STORAGE_KEY_MONITORED_HOSTS = 'aexus.ade.activeSessions.monitoredHosts.v2';
const STORAGE_KEY_GROUP_MODE = 'aexus.ade.activeSessions.groupMode.v1';
const STORAGE_KEY_PINNED = 'aexus.ade.activeSessions.pinned.v1';
const STORAGE_KEY_CUSTOM_TITLES = 'aexus.ade.activeSessions.customTitles.v1';
const STORAGE_KEY_SWR_CACHE = 'aexus.ade.activeSessions.swrCache.v2';

const LIVE_POLL_INTERVAL_MS = 6_000;
const LOCAL_SCAN_MIN_INTERVAL_MS = 20_000;
const REMOTE_SCAN_MIN_INTERVAL_MS = 60_000;
const MAX_CACHED_SESSIONS = 240;
const MAX_SESSIONS_PER_ENGINE = 60;
const GROUP_ROW_HEIGHT = 24;
const SESSION_ROW_HEIGHT = 44;
const DEFAULT_MONITORED_HOSTS_CONFIG_KEY = 'aexus.ade.defaultMonitoredHosts';

function normalizeHostMatchKey(raw: string | undefined): string {
	return (raw ?? '').trim().toLowerCase().replace(/[\s_-]+/g, '');
}

export type AdeSessionTier = 'waiting' | 'running' | 'idle' | 'history';
export type AdeSessionFilterTab = 'all' | 'running' | 'waiting' | 'idle';
export type AdeSessionGroupMode = 'status' | 'project';

export interface IAdeGlobalSessionEntry {
	readonly key: string;
	readonly engineId: string;
	readonly engineName: string;
	readonly resource: URI;
	readonly projectUri: URI;
	readonly projectKey: string;
	readonly projectName: string;
	readonly hostId: string;
	readonly hostLabel: string;
	readonly hostOs?: string;
	readonly label: string;
	readonly tier: AdeSessionTier;
	readonly updated: number;
	readonly pinned: boolean;
	readonly openInEditor: boolean;
	readonly pid?: number;
	readonly ctxPct?: number;
	readonly adeAgent?: IAdeAgent;
}

type ActiveListRow =
	| {
		readonly kind: 'group';
		readonly key: string;
		readonly label: string;
		readonly suffix?: string;
		readonly count: number;
	}
	| {
		readonly kind: 'session';
		readonly entry: IAdeGlobalSessionEntry;
	};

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

function formatCompactRelativeTime(timestamp: number): string {
	if (!timestamp || !Number.isFinite(timestamp)) {
		return '';
	}
	const diffSec = Math.max(0, Math.floor((Date.now() - timestamp) / 1000));
	if (diffSec < 60) {
		return localize('adeTimeNow', "now");
	}
	const diffMin = Math.floor(diffSec / 60);
	if (diffMin < 60) {
		return `${diffMin}m`;
	}
	const diffHr = Math.floor(diffMin / 60);
	if (diffHr < 24) {
		return `${diffHr}h`;
	}
	const diffDay = Math.floor(diffHr / 24);
	if (diffDay < 30) {
		return `${diffDay}d`;
	}
	const diffWeek = Math.floor(diffDay / 7);
	if (diffWeek < 52) {
		return `${diffWeek}w`;
	}
	const d = new Date(timestamp);
	return `${d.getFullYear()}/${d.getMonth() + 1}`;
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

function extractSessionNativeId(uri: URI): string | undefined {
	const raw = (uri.path || '').replace(/^\/+/, '').trim();
	if (!raw) {
		return undefined;
	}
	const slash = raw.lastIndexOf('/');
	return slash >= 0 ? raw.slice(slash + 1) : raw;
}

function tierDisplayTitle(tier: AdeSessionTier): string {
	switch (tier) {
		case 'waiting': return localize('adeTierWaiting', "WAITING FOR INPUT");
		case 'running': return localize('adeTierRunning', "RUNNING");
		case 'idle': return localize('adeTierIdle', "IDLE / READY");
		case 'history': return localize('adeTierHistory', "HISTORY");
	}
}

const TIER_ORDER: readonly AdeSessionTier[] = ['waiting', 'running', 'idle', 'history'];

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

class ActiveSessionsListDelegate implements IListVirtualDelegate<ActiveListRow> {
	getHeight(element: ActiveListRow): number {
		return element.kind === 'group' ? GROUP_ROW_HEIGHT : SESSION_ROW_HEIGHT;
	}
	getTemplateId(element: ActiveListRow): string {
		return element.kind;
	}
}

interface IGroupRowTemplate {
	readonly root: HTMLElement;
	readonly title: HTMLElement;
	readonly suffix: HTMLElement;
	readonly badge: HTMLElement;
}

class GroupRowRenderer implements IListRenderer<Extract<ActiveListRow, { kind: 'group' }>, IGroupRowTemplate> {
	readonly templateId = 'group';

	renderTemplate(container: HTMLElement): IGroupRowTemplate {
		const root = append(container, $('.ade-as-group-row'));
		const titleWrap = append(root, $('.ade-as-group-title-wrap'));
		const title = append(titleWrap, $('span.ade-as-group-title'));
		const suffix = append(titleWrap, $('span.ade-as-group-suffix'));
		const badge = append(root, $('span.ade-as-group-badge'));
		return { root, title, suffix, badge };
	}

	renderElement(element: Extract<ActiveListRow, { kind: 'group' }>, _index: number, templateData: IGroupRowTemplate): void {
		templateData.title.textContent = element.label;
		templateData.suffix.textContent = element.suffix ?? '';
		templateData.suffix.hidden = !element.suffix;
		templateData.badge.textContent = String(element.count);
	}

	disposeTemplate(): void { }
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
	readonly onOpen: (entry: IAdeGlobalSessionEntry, side?: boolean) => void;
	readonly onStop: (entry: IAdeGlobalSessionEntry) => void;
	readonly onContextMenu: (entry: IAdeGlobalSessionEntry, anchor: HTMLElement | { x: number; y: number }) => void;
}

class SessionRowRenderer implements IListRenderer<Extract<ActiveListRow, { kind: 'session' }>, ISessionRowTemplate> {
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

	renderElement(element: Extract<ActiveListRow, { kind: 'session' }>, _index: number, t: ISessionRowTemplate): void {
		t.rowDisposables.clear();
		const entry = element.entry;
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
			t.rowDisposables.add(addDisposableListener(input, EventType.CLICK, e => EventHelper.stop(e, true)));
			t.rowDisposables.add(addDisposableListener(input, EventType.MOUSE_DOWN, e => EventHelper.stop(e, true)));
			t.rowDisposables.add(addDisposableListener(input, EventType.KEY_DOWN, e => {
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
			t.rowDisposables.add(addDisposableListener(input, EventType.BLUR, () => commit()));
			queueMicrotask(() => {
				input.focus();
				input.select();
			});
		} else {
			t.titleEl.style.display = '';
			t.renameHost.style.display = 'none';
			t.titleEl.textContent = entry.label;
		}

		t.root.title = `${entry.label}\n${entry.engineName} · ${entry.hostLabel} · ${entry.projectName}`;

		// Sub-line: OS icon (remote hosts) + "Host · Project [· PID]"
		clearNode(t.subOs);
		if (entry.hostId !== LOCAL_HOST_ID) {
			t.subOs.style.display = '';
			const osKind = resolveAdeOsIconKind({ os: entry.hostOs as AdeCloudHostOs | undefined, hint: entry.hostLabel });
			renderAdeOsIcon(t.subOs, osKind, { baseClass: 'ade-as-sub-os', prefix: 'ade-os' });
		} else {
			t.subOs.style.display = 'none';
		}

		const subParts: string[] = [entry.hostLabel, entry.projectName];
		if (entry.pid) {
			subParts.push(`PID ${entry.pid}`);
		} else if (entry.adeAgent && entry.adeAgent.roleSummary) {
			subParts.push(entry.adeAgent.roleSummary);
		}
		t.subText.textContent = subParts.join(' · ');

		// Right top status indicator or relative time
		clearNode(t.statusTop);
		const relTime = formatCompactRelativeTime(entry.updated);
		if (entry.tier === 'running') {
			append(t.statusTop, $('span.ade-as-status-dot.is-running'));
			append(t.statusTop, $('span.ade-as-status-label.is-running', {}, localize('adeRowRunning', "Running")));
			if (relTime) {
				append(t.statusTop, $('span.ade-as-time', {}, `· ${relTime}`));
			}
		} else if (entry.tier === 'waiting') {
			append(t.statusTop, $('span.ade-as-status-dot.is-waiting'));
			append(t.statusTop, $('span.ade-as-status-label.is-waiting', {}, localize('adeRowWaiting', "Waiting")));
			if (relTime) {
				append(t.statusTop, $('span.ade-as-time', {}, `· ${relTime}`));
			}
		} else if (entry.tier === 'idle') {
			append(t.statusTop, $('span.ade-as-status-dot.is-idle'));
			append(t.statusTop, $('span.ade-as-status-label.is-idle', {}, localize('adeRowIdle', "Idle")));
			if (relTime) {
				append(t.statusTop, $('span.ade-as-time', {}, `· ${relTime}`));
			}
		} else if (relTime) {
			append(t.statusTop, $('span.ade-as-time', {}, relTime));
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
		if (entry.tier === 'running' || entry.tier === 'waiting') {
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

		const openBtn = append(t.hoverActions, $('button.ade-as-row-btn', {
			type: 'button',
			title: localize('adeOpenSessionBtn', "Open in Main Area"),
			'aria-label': localize('adeOpenSessionAria', "Open session {0} in main area", entry.label),
		})) as HTMLButtonElement;
		append(openBtn, $('span.codicon.codicon-go-to-file'));
		t.rowDisposables.add(addDisposableListener(openBtn, EventType.CLICK, e => {
			EventHelper.stop(e, true);
			this.callbacks.onOpen(entry, false);
		}));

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
export class AdeActiveSessionsViewPane extends ViewPane {
	static readonly ID = ADE_ACTIVE_SESSIONS_VIEW_ID;

	private progressEl: HTMLElement | undefined;
	private hostsLabelEl: HTMLElement | undefined;
	private groupToggleBtnEl: HTMLButtonElement | undefined;
	private refreshIconEl: HTMLElement | undefined;
	private readonly filterTabButtons = new Map<AdeSessionFilterTab, HTMLButtonElement>();
	private listBodyEl: HTMLElement | undefined;
	private listHostEl: HTMLElement | undefined;
	private emptyEl: HTMLElement | undefined;
	private list: WorkbenchList<ActiveListRow> | undefined;

	private readonly searchDebouncer = this._register(new Delayer<void>(70));
	private readonly livePollScheduler: RunOnceScheduler;
	private readonly rebuildScheduler: RunOnceScheduler;
	private readonly usageTracker: AdeProjectContextUsageTracker | undefined;

	private readonly adeProjects: IAdeProjectsService | undefined;
	private readonly adeEditors: IAdeEditorService | undefined;
	private readonly adeSessions: IAdeSessionsService | undefined;
	private readonly cloudHosts: IAdeCloudHostBackendService | undefined;
	private readonly chatService: IChatService | undefined;
	private readonly storageService: IStorageService | undefined;

	private knownHosts: IAdeCloudHost[] = [];
	private monitoredHosts: Set<string> | undefined; // undefined => automatic (local + configured default hosts)
	private discoveredLocalSessions: IAdeEngineSession[] = [];
	private discoveredRemoteSessionsByHost = new Map<string, IAdeEngineSession[]>();
	private liveRunningResources = new Set<string>();
	private liveOpenedResources = new Set<string>();
	private livePidBySessionId = new Map<string, number>();
	private readonly openTabFirstSeenAt = new Map<string, number>();

	private pinnedKeys = new Set<string>();
	private customTitles = new Map<string, string>();
	private activeFilter: AdeSessionFilterTab = 'all';
	private groupMode: AdeSessionGroupMode = 'status';
	private searchQuery = '';
	private renamingKey: string | undefined;
	private pendingRebuildAfterRename = false;

	private allEntries: IAdeGlobalSessionEntry[] = [];
	private isLoading = false;
	private lastLocalScanAt = 0;
	private lastRemoteScanAtByHost = new Map<string, number>();
	private lastLiveStatusSig = '';
	private livePollSeq = 0;
	private scanGeneration = 0;
	private forcedScanInFlight = false;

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
		@IEditorService private readonly editorService: IEditorService,
		@ICommandService private readonly commandService: ICommandService,
		@IQuickInputService private readonly quickInputService: IQuickInputService,
		@IDialogService private readonly dialogService: IDialogService,
		@INotificationService private readonly notificationService: INotificationService,
	) {
		super(options, keybindingService, contextMenuService, configurationService, contextKeyService, viewDescriptorService, instantiationService, openerService, themeService, hoverService);

		this.adeProjects = tryGetService(instantiationService, IAdeProjectsService);
		this.adeEditors = tryGetService(instantiationService, IAdeEditorService);
		this.adeSessions = tryGetService(instantiationService, IAdeSessionsService);
		this.cloudHosts = tryGetService(instantiationService, IAdeCloudHostBackendService);
		this.chatService = tryGetService(instantiationService, IChatService);
		this.storageService = tryGetService(instantiationService, IStorageService);
		this.usageTracker = this.storageService
			? this._register(new AdeProjectContextUsageTracker(this.storageService, this.chatService, this.commandService))
			: undefined;
		if (this.usageTracker) {
			this._register(this.usageTracker.onDidChange(() => this.scheduleRebuild()));
		}

		this.loadPersistedState();

		this.rebuildScheduler = this._register(new RunOnceScheduler(() => {
			this.rebuildAndRender();
		}, 50));

		this.livePollScheduler = this._register(new RunOnceScheduler(() => {
			if (this._store.isDisposed || !this.isBodyVisible()) {
				return;
			}
			void this.pollLiveStatusOnly().finally(() => {
				if (!this._store.isDisposed && this.isBodyVisible()) {
					this.livePollScheduler.schedule(LIVE_POLL_INTERVAL_MS);
				}
			});
		}, LIVE_POLL_INTERVAL_MS));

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
			this._register(this.adeProjects.onDidChange(() => this.scheduleRebuild()));
		}
		if (this.adeSessions) {
			this._register(this.adeSessions.onDidChangeEngines(() => {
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
		)(() => this.scheduleRebuild()));

		if (this.chatService) {
			this._register(this.chatService.onDidSubmitRequest(() => {
				this.scheduleRebuild();
				void this.pollLiveStatusOnly();
			}));
		}
		this._register(onDidUpdateAdeSessionUsage(() => this.scheduleRebuild()));
		this._register(this.onDidChangeBodyVisibility(visible => {
			if (visible) {
				void this.refreshAll(false);
				this.livePollScheduler.schedule(LIVE_POLL_INTERVAL_MS);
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
		if (rawGroup === 'project' || rawGroup === 'status') {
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
		try {
			const rawTitles = this.storageService.get(STORAGE_KEY_CUSTOM_TITLES, StorageScope.PROFILE);
			if (rawTitles) {
				const parsed = JSON.parse(rawTitles);
				if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
					for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
						if (k && typeof v === 'string' && v.trim()) {
							this.customTitles.set(k, v.trim());
						}
					}
				}
			}
		} catch { /* ignore */ }
		try {
			const rawCache = this.storageService.get(STORAGE_KEY_SWR_CACHE, StorageScope.PROFILE);
			if (rawCache) {
				const parsed = JSON.parse(rawCache);
				if (Array.isArray(parsed)) {
					for (const item of parsed as IPersistedSessionSnapshot[]) {
						if (!item || typeof item.resource !== 'string' || typeof item.engineId !== 'string') {
							continue;
						}
						try {
							const session: IAdeEngineSession = {
								engineId: item.engineId,
								resource: URI.parse(item.resource),
								projectUri: URI.parse(item.projectUri),
								label: item.label || item.engineId,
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

	private persistCustomTitles(): void {
		const out: Record<string, string> = {};
		for (const [k, v] of this.customTitles.entries()) {
			out[k] = v;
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
					label: s.label,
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

	protected override renderBody(container: HTMLElement): void {
		super.renderBody(container);
		const root = append(container, $('.ade-active-sessions-pane'));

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

		const groupBtn = append(hostsActions, $('button.ade-as-bar-btn', {
			type: 'button',
			'aria-label': localize('adeGroupToggleBarAria', "Toggle Group by Status / Project"),
		})) as HTMLButtonElement;
		append(groupBtn, $('span.codicon.codicon-list-tree'));
		this.groupToggleBtnEl = groupBtn;
		this.updateGroupToggleButtonState();
		this._register(addDisposableListener(groupBtn, EventType.CLICK, () => {
			this.toggleGroupMode();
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

		// 3. Status Filter Tabs ("All (N) | Running (N) | Waiting (N) | Idle (N)") — mounted once to preserve focus
		const filterTabsEl = append(root, $('.ade-as-filter-tabs', {
			role: 'group',
			'aria-label': localize('adeFilterTabsAria', "Filter sessions by status"),
		}));
		this.filterTabButtons.clear();
		const filterTabDefs: readonly { readonly id: AdeSessionFilterTab; readonly label: string }[] = [
			{ id: 'all', label: localize('adeFilterTabAll', "All") },
			{ id: 'running', label: localize('adeFilterTabRunning', "Running") },
			{ id: 'waiting', label: localize('adeFilterTabWaiting', "Waiting") },
			{ id: 'idle', label: localize('adeFilterTabIdle', "Idle") },
		];
		for (const def of filterTabDefs) {
			const btn = append(filterTabsEl, $('button.ade-as-filter-tab', {
				type: 'button',
				'aria-pressed': String(this.activeFilter === def.id),
			}, def.label)) as HTMLButtonElement;
			if (this.activeFilter === def.id) {
				btn.classList.add('is-active');
			}
			this.filterTabButtons.set(def.id, btn);
			this._register(addDisposableListener(btn, EventType.CLICK, () => {
				if (this.activeFilter !== def.id) {
					this.activeFilter = def.id;
					this.applyFilterAndRenderList();
				}
			}));
		}

		// 4. Subtle Loading Track
		this.progressEl = append(root, $('.ade-as-progress'));
		append(this.progressEl, $('.ade-as-progress-bar'));

		// 5. Virtualized Session List Body
		this.listBodyEl = append(root, $('.ade-as-list-body'));
		this.listHostEl = append(this.listBodyEl, $('.ade-as-list-host'));
		this.emptyEl = append(this.listBodyEl, $('.ade-as-empty'));
		this.emptyEl.hidden = true;

		this.list = this._register(this.instantiationService.createInstance(
			WorkbenchList<ActiveListRow>,
			'AdeActiveSessionsList',
			this.listHostEl,
			new ActiveSessionsListDelegate(),
			[
				new GroupRowRenderer(),
				new SessionRowRenderer({
					getEngineIcon: (engineId) => this.adeSessions?.getIcon(engineId),
					isRenaming: (key) => this.renamingKey === key,
					onCommitRename: (entry, nextTitle) => this.commitRename(entry, nextTitle),
					onCancelRename: () => {
						this.renamingKey = undefined;
						if (this.pendingRebuildAfterRename) {
							this.pendingRebuildAfterRename = false;
							this.rebuildAndRender();
						} else {
							this.applyFilterAndRenderList();
						}
					},
					onOpen: (entry, side) => { void this.openSession(entry, side); },
					onStop: (entry) => { void this.stopSession(entry); },
					onContextMenu: (entry, anchor) => this.showRowContextMenu(entry, anchor),
				}),
			],
			{
				identityProvider: {
					getId: (row) => row.kind === 'group' ? `g:${row.key}` : `s:${row.entry.key}`,
				},
				accessibilityProvider: {
					getAriaLabel: (row) => row.kind === 'group' ? `${row.label} (${row.count})` : `${row.entry.label} — ${row.entry.hostLabel} ${row.entry.projectName}`,
					getWidgetAriaLabel: () => localize('adeGlobalSessionsAria', "Agent Sessions"),
				},
				multipleSelectionSupport: false,
				openOnSingleClick: true,
			},
		));

		this._register(this.list.onDidOpen(ev => {
			const row = ev.element;
			if (row && row.kind === 'session' && this.renamingKey !== row.entry.key) {
				void this.openSession(row.entry, ev.sideBySide);
			}
		}));

		this._register(this.list.onContextMenu(ev => {
			if (ev.element && ev.element.kind === 'session') {
				EventHelper.stop(ev.browserEvent, true);
				this.showRowContextMenu(ev.element.entry, ev.anchor);
			}
		}));

		this._register(this.list.onDidScroll(() => {
			if (this.renamingKey !== undefined) {
				this.renamingKey = undefined;
				if (this.pendingRebuildAfterRename) {
					this.pendingRebuildAfterRename = false;
					this.rebuildAndRender();
				} else {
					this.applyFilterAndRenderList();
				}
			}
		}));

		this._register(this.list.onKeyDown(e => {
			if (this.renamingKey) {
				return;
			}
			if (e.keyCode === KeyCode.F2) {
				const focused = this.list?.getFocusedElements()[0];
				if (focused && focused.kind === 'session') {
					EventHelper.stop(e, true);
					this.renamingKey = focused.entry.key;
					this.applyFilterAndRenderList();
				}
			}
		}));

		this.updateHostsBarLabel();
		this.rebuildAndRender();
		if (this.isBodyVisible()) {
			void this.refreshAll(false);
			this.livePollScheduler.schedule(LIVE_POLL_INTERVAL_MS);
		}
	}

	protected override layoutBody(height: number, width: number): void {
		super.layoutBody(height, width);
		if (this.list && this.listBodyEl) {
			const bodyHeight = Math.max(0, this.listBodyEl.clientHeight || (height - 96));
			this.list.layout(bodyHeight, width);
		}
	}

	// ── Public Header Command Handlers ──

	public toggleGroupMode(): void {
		this.groupMode = this.groupMode === 'status' ? 'project' : 'status';
		this.storageService?.store(STORAGE_KEY_GROUP_MODE, this.groupMode, StorageScope.PROFILE, StorageTarget.USER);
		this.updateGroupToggleButtonState();
		this.applyFilterAndRenderList();
	}

	private updateGroupToggleButtonState(): void {
		if (!this.groupToggleBtnEl) {
			return;
		}
		const byProject = this.groupMode === 'project';
		this.groupToggleBtnEl.classList.toggle('is-active', byProject);
		this.groupToggleBtnEl.setAttribute('aria-pressed', String(byProject));
		this.groupToggleBtnEl.title = byProject
			? localize('adeGroupModeProjectTip', "Grouped by Project — click to group by Status")
			: localize('adeGroupModeStatusTip', "Grouped by Status — click to group by Project");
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
		if (this._store.isDisposed) {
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
				this.pollLiveStatusOnly(),
				this.scanLocalSessions(force, gen),
				this.scanRemoteHostSessions(force, gen),
			]);
			if (this._store.isDisposed || gen !== this.scanGeneration) {
				return;
			}
			this.rebuildAndRender();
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
		let targetProject: IAdeProject | undefined = this.adeProjects?.selectedProject;
		if (projects.length > 1) {
			type ProjPick = IQuickPickItem & { readonly project: IAdeProject };
			const picks: ProjPick[] = projects.map(p => ({
				label: p.name,
				description: p.uri.scheme === AEXUS_SSH_SCHEME ? `SSH: ${p.uri.authority}${p.uri.path}` : p.uri.fsPath,
				iconClass: ThemeIcon.asClassName(p.uri.scheme === AEXUS_SSH_SCHEME ? Codicon.remote : Codicon.folder),
				project: p,
			}));
			const chosenProj = await this.quickInputService.pick(picks, {
				title: localize('adeNewSessionPickProjectTitle', "New Agent Session — Select Project"),
				placeHolder: localize('adeNewSessionPickProjectPh', "Choose a local or remote project folder"),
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

		type EnginePick = IQuickPickItem & { readonly engine: IAdeEngine };
		const enginePicks: EnginePick[] = engines.map(eng => ({
			label: eng.name,
			description: eng.description,
			engine: eng,
			iconClass: ThemeIcon.isThemeIcon(eng.icon) ? ThemeIcon.asClassName(eng.icon) : undefined,
			iconPath: URI.isUri(eng.icon) ? { dark: eng.icon, light: eng.icon } : undefined,
		}));
		const chosenEng = await this.quickInputService.pick(enginePicks, {
			title: localize('adeNewSessionPickEngineTitle', "New Session in {0}", targetProject.name),
			placeHolder: localize('adeNewSessionPickEnginePh', "Select an AI Coding Agent engine"),
			matchOnDescription: true,
		});
		if (this._store.isDisposed || !chosenEng) {
			return;
		}

		try {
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
				const h = this.findCloudHost(targetProject.uri.authority);
				const hostKey = (h?.alias || targetProject.uri.authority).trim().toLowerCase();
				const prev = this.discoveredRemoteSessionsByHost.get(hostKey) ?? [];
				this.discoveredRemoteSessionsByHost.set(hostKey, [optimisticSession, ...prev.filter(s => s.resource.toString() !== created.resource.toString())]);
			} else {
				this.discoveredLocalSessions = [optimisticSession, ...this.discoveredLocalSessions.filter(s => s.resource.toString() !== created.resource.toString())];
			}
			this.rebuildAndRender();
			const input = this.instantiationService.createInstance(ChatEditorInput, created.resource, {
				title: { preferred: created.label || chosenEng.engine.name },
			});
			await this.editorService.openEditor(input, { pinned: true });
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
			}
		} catch {
			// Keep existing knownHosts cache
		}
	}

	private getEffectiveMonitoredHostIds(): Set<string> {
		if (this.monitoredHosts && this.monitoredHosts.size > 0) {
			return new Set(this.monitoredHosts);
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
					defaults.add(p.uri.authority.toLowerCase());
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
		return this.knownHosts.find(h =>
			h.alias.toLowerCase() === low
			|| h.id.toLowerCase() === low
			|| h.hostName.toLowerCase() === low,
		);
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
			canPickMany: true,
			title: localize('adeMonitorHostsTitle', "Monitored Hosts"),
			placeHolder: localize('adeMonitorHostsPh', "Select which hosts to show sessions from"),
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

	private async pollLiveStatusOnly(): Promise<void> {
		if (this._store.isDisposed || !this.adeSessions?.getLiveStatus) {
			return;
		}
		const seq = ++this.livePollSeq;
		try {
			const live = await this.adeSessions.getLiveStatus();
			if (this._store.isDisposed || seq !== this.livePollSeq) {
				return;
			}
			if (live && typeof live === 'object') {
				const running = [...(live.runningResources ?? [])].sort();
				const opened = [...(live.openedResources ?? [])].sort();
				const procs = [...(live.liveProcesses ?? [])]
					.map(p => `${p.engine}:${p.pid}:${p.sessionId ?? ''}`)
					.sort();
				const sig = `${running.join(',')}|${opened.join(',')}|${procs.join(',')}`;
				if (sig === this.lastLiveStatusSig) {
					return;
				}
				this.lastLiveStatusSig = sig;
				this.liveRunningResources = new Set(running);
				this.liveOpenedResources = new Set(opened);
				this.livePidBySessionId.clear();
				for (const proc of live.liveProcesses ?? []) {
					if (proc.sessionId) {
						this.livePidBySessionId.set(proc.sessionId, proc.pid);
					}
				}
				this.scheduleRebuild();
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
				this.rebuildAndRender();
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
		this.rebuildAndRender();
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
			const last = this.lastRemoteScanAtByHost.get(alias) ?? 0;
			return (now - last >= REMOTE_SCAN_MIN_INTERVAL_MS) || !this.discoveredRemoteSessionsByHost.has(alias);
		});
		if (hostsToScan.length === 0) {
			return;
		}

		await Promise.allSettled(hostsToScan.map(async hostAlias => {
			try {
				const canonicalAlias = this.findCloudHost(hostAlias)?.alias || hostAlias;
				const resp = await this.adeSessions!.fastScanHost!(
					canonicalAlias,
					{ maxPerEngine: MAX_SESSIONS_PER_ENGINE, timeoutMs: 6000, forceProbe: force },
				);
				if (this._store.isDisposed || gen !== this.scanGeneration) {
					return;
				}
				if (resp?.ok) {
					this.lastRemoteScanAtByHost.set(hostAlias, Date.now());
				}
				const revived = resp?.sessions ? [...resp.sessions] : [];
				if (revived.length > 0 || resp?.ok) {
					this.discoveredRemoteSessionsByHost.set(hostAlias, revived);
				}
				this.rebuildAndRender();
			} catch {
				// Keep existing cached sessions for this host; leave lastRemoteScanAtByHost unset so next refresh retries
			}
		}));
	}

	// ── Unified Session Merging & Tier Classification (Not Scoped to Any Project!) ──

	private rebuildAndRender(): void {
		if (this._store.isDisposed) {
			return;
		}
		if (this.renamingKey !== undefined) {
			this.pendingRebuildAfterRename = true;
			return;
		}
		const monitored = this.getEffectiveMonitoredHostIds();
		const byKey = new Map<string, IAdeGlobalSessionEntry>();

		// Inspect currently open editor tabs to mark open / live sessions
		const openSessionUris = new Set<string>();
		for (const editor of this.editorService.editors) {
			if (editor instanceof ChatEditorInput && editor.sessionResource) {
				openSessionUris.add(editor.sessionResource.toString());
			} else if (editor instanceof AdeSessionEditorInput && editor.resource) {
				openSessionUris.add(editor.resource.toString());
			} else if (editor instanceof AdeExtensionWebviewEditorInput && editor.resource) {
				openSessionUris.add(editor.resource.toString());
			}
		}

		const resolveChatModelState = (resource: URI): { running: boolean; waiting: boolean } => {
			const model = this.chatService?.getSession(resource);
			if (!model) {
				return { running: false, waiting: false };
			}
			const running = Boolean(model.requestInProgress.get());
			return { running, waiting: false };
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
			// Prefer higher-priority live tier (waiting > running > idle > history)
			const rank = (t: AdeSessionTier) => t === 'waiting' ? 3 : t === 'running' ? 2 : t === 'idle' ? 1 : 0;
			const bestTier = rank(entry.tier) >= rank(existing.tier) ? entry.tier : existing.tier;
			// Preserve authoritative ADE Agent metadata when merging a raw discovered session sharing the same resource key
			const authoritative = existing.adeAgent && !entry.adeAgent ? existing : entry;
			const secondary = authoritative === existing ? entry : existing;
			byKey.set(entry.key, {
				...secondary,
				...authoritative,
				tier: bestTier,
				updated: Math.max(existing.updated, entry.updated),
				openInEditor: existing.openInEditor || entry.openInEditor,
				pid: authoritative.pid ?? secondary.pid,
				ctxPct: authoritative.ctxPct ?? secondary.ctxPct,
				adeAgent: authoritative.adeAgent ?? secondary.adeAgent,
			});
		};

		// 1. ADE Agents across ALL projects (not filtered by selected project!)
		for (const agent of this.adeProjects?.agents ?? []) {
			const resUri = agent.session.resource;
			const key = resUri.toString();
			const hostMeta = resolveHostMeta(agent.projectUri, agent.host);
			const modelState = resolveChatModelState(resUri);
			const extRunning = this.liveRunningResources.has(key);
			const isOpen = openSessionUris.has(key) || this.liveOpenedResources.has(key);
			const nativeId = extractSessionNativeId(resUri);
			const matchedPid = nativeId ? this.livePidBySessionId.get(nativeId) : undefined;

			let tier: AdeSessionTier = 'history';
			if (agent.status === 'pending' || modelState.waiting) {
				tier = 'waiting';
			} else if (agent.status === 'working' || modelState.running || extRunning || matchedPid) {
				tier = 'running';
			} else if (isOpen || agent.sessionStarted) {
				tier = 'idle';
			}

			const ctxSnap = this.usageTracker?.resolveAgentUsage({
				projectId: agent.projectId,
				agentId: agent.id,
				engine: agent.engine,
				model: agent.model,
				sessionStarted: agent.sessionStarted,
				sessionResource: agent.session.resource?.toString(),
				nativeSessionId: nativeId && !nativeId.startsWith('ade-') ? nativeId : undefined,
				liveChatState: agent.status,
			});

			const engineId = agent.session.engineId || `aexus-${normalizeAdeShortEngineId(agent.engine)}`;
			const projectName = this.adeProjects?.getProjectName(agent.projectUri) || extractProjectName(agent.projectUri);
			const label = this.customTitles.get(key) || agent.label;
			let updatedAt = ctxSnap?.updatedAt ?? 0;
			if (!updatedAt && isOpen) {
				let firstSeen = this.openTabFirstSeenAt.get(key);
				if (firstSeen === undefined) {
					firstSeen = Date.now();
					this.openTabFirstSeenAt.set(key, firstSeen);
				}
				updatedAt = firstSeen;
			}

			upsert({
				key,
				engineId,
				engineName: this.adeSessions?.getEngineName(engineId) ?? agent.engine,
				resource: resUri,
				projectUri: agent.projectUri,
				projectKey: agent.projectUri.toString(),
				projectName,
				hostId: hostMeta.hostId,
				hostLabel: hostMeta.hostLabel,
				hostOs: hostMeta.hostOs,
				label,
				tier,
				updated: updatedAt,
				pinned: this.pinnedKeys.has(key),
				openInEditor: isOpen,
				pid: matchedPid,
				ctxPct: ctxSnap && ctxSnap.percent > 0 ? Math.round(ctxSnap.percent) : undefined,
				adeAgent: agent,
			});
		}

		// 2. All discovered local + remote native sessions across ALL projects
		const allDiscovered: IAdeEngineSession[] = [
			...this.discoveredLocalSessions,
			...Array.from(this.discoveredRemoteSessionsByHost.values()).flat(),
		];
		for (const sess of allDiscovered) {
			const key = sess.resource.toString();
			const hostMeta = resolveHostMeta(sess.projectUri);
			const modelState = resolveChatModelState(sess.resource);
			const extRunning = this.liveRunningResources.has(key);
			const isOpen = openSessionUris.has(key) || this.liveOpenedResources.has(key);
			const nativeId = extractSessionNativeId(sess.resource);
			const matchedPid = nativeId ? this.livePidBySessionId.get(nativeId) : undefined;

			let tier: AdeSessionTier = 'history';
			if (modelState.waiting) {
				tier = 'waiting';
			} else if (modelState.running || extRunning || matchedPid) {
				tier = 'running';
			} else if (isOpen) {
				tier = 'idle';
			}

			const projectName = this.adeProjects?.getProjectName(sess.projectUri) || extractProjectName(sess.projectUri);
			const label = this.customTitles.get(key) || sess.label || this.adeSessions?.getEngineName(sess.engineId) || sess.engineId;

			upsert({
				key,
				engineId: sess.engineId,
				engineName: this.adeSessions?.getEngineName(sess.engineId) ?? sess.engineId,
				resource: sess.resource,
				projectUri: sess.projectUri,
				projectKey: sess.projectUri.toString(),
				projectName,
				hostId: hostMeta.hostId,
				hostLabel: hostMeta.hostLabel,
				hostOs: hostMeta.hostOs,
				label,
				tier,
				updated: sess.updated ?? 0,
				pinned: this.pinnedKeys.has(key),
				openInEditor: isOpen,
				pid: matchedPid,
			});
		}

		// 3. Any open aexus-* ChatEditorInput tabs not yet in discovered list
		for (const editor of this.editorService.editors) {
			if (!(editor instanceof ChatEditorInput) || !editor.sessionResource) {
				continue;
			}
			const resUri = editor.sessionResource;
			if (!resUri.scheme.startsWith('aexus-')) {
				continue;
			}
			const key = resUri.toString();
			if (byKey.has(key)) {
				continue;
			}
			const engineId = resUri.scheme;
			const modelState = resolveChatModelState(resUri);
			const extRunning = this.liveRunningResources.has(key);
			const tier: AdeSessionTier = modelState.waiting ? 'waiting' : (modelState.running || extRunning ? 'running' : 'idle');
			const fallbackProj = URI.file('/');
			const hostMeta = resolveHostMeta(fallbackProj);

			let firstSeen = this.openTabFirstSeenAt.get(key);
			if (firstSeen === undefined) {
				firstSeen = Date.now();
				this.openTabFirstSeenAt.set(key, firstSeen);
			}

			upsert({
				key,
				engineId,
				engineName: this.adeSessions?.getEngineName(engineId) ?? engineId,
				resource: resUri,
				projectUri: fallbackProj,
				projectKey: fallbackProj.toString(),
				projectName: extractProjectName(fallbackProj),
				hostId: hostMeta.hostId,
				hostLabel: hostMeta.hostLabel,
				hostOs: hostMeta.hostOs,
				label: this.customTitles.get(key) || editor.getName() || engineId,
				tier,
				updated: firstSeen,
				pinned: this.pinnedKeys.has(key),
				openInEditor: true,
			});
		}
		for (const seenKey of [...this.openTabFirstSeenAt.keys()]) {
			if (!openSessionUris.has(seenKey)) {
				this.openTabFirstSeenAt.delete(seenKey);
			}
		}

		const entries = [...byKey.values()];
		entries.sort((a, b) => {
			if (a.pinned !== b.pinned) {
				return a.pinned ? -1 : 1;
			}
			return b.updated - a.updated || a.label.localeCompare(b.label);
		});
		this.allEntries = entries;
		this.applyFilterAndRenderList();
	}

	private matchesSearch(entry: IAdeGlobalSessionEntry, q: string): boolean {
		if (!q) {
			return true;
		}
		return entry.label.toLowerCase().includes(q)
			|| entry.projectName.toLowerCase().includes(q)
			|| entry.engineName.toLowerCase().includes(q)
			|| entry.hostLabel.toLowerCase().includes(q)
			|| entry.projectUri.path.toLowerCase().includes(q)
			|| entry.projectUri.fsPath.toLowerCase().includes(q);
	}

	private renderFilterTabs(counts: { all: number; running: number; waiting: number; idle: number }): void {
		const defs: readonly { readonly id: AdeSessionFilterTab; readonly label: string; readonly count: number }[] = [
			{ id: 'all', label: localize('adeFilterTabAll', "All"), count: counts.all },
			{ id: 'running', label: localize('adeFilterTabRunning', "Running"), count: counts.running },
			{ id: 'waiting', label: localize('adeFilterTabWaiting', "Waiting"), count: counts.waiting },
			{ id: 'idle', label: localize('adeFilterTabIdle', "Idle"), count: counts.idle },
		];
		for (const def of defs) {
			const btn = this.filterTabButtons.get(def.id);
			if (!btn) {
				continue;
			}
			const text = def.count > 0 ? `${def.label} (${def.count})` : def.label;
			if (btn.textContent !== text) {
				btn.textContent = text;
			}
			const isActive = this.activeFilter === def.id;
			btn.classList.toggle('is-active', isActive);
			btn.setAttribute('aria-pressed', String(isActive));
		}
	}

	private applyFilterAndRenderList(): void {
		const q = this.searchQuery.trim().toLowerCase();
		let allN = 0, runN = 0, waitN = 0, idleN = 0;
		const searched: IAdeGlobalSessionEntry[] = [];
		for (const entry of this.allEntries) {
			if (!this.matchesSearch(entry, q)) {
				continue;
			}
			allN++;
			if (entry.tier === 'running') { runN++; }
			else if (entry.tier === 'waiting') { waitN++; }
			else if (entry.tier === 'idle') { idleN++; }
			searched.push(entry);
		}
		this.renderFilterTabs({ all: allN, running: runN, waiting: waitN, idle: idleN });

		const filtered = searched.filter(e => {
			switch (this.activeFilter) {
				case 'all': return true;
				case 'running': return e.tier === 'running';
				case 'waiting': return e.tier === 'waiting';
				case 'idle': return e.tier === 'idle';
			}
		});

		const rows: ActiveListRow[] = [];
		if (this.groupMode === 'status') {
			const byTier = new Map<AdeSessionTier, IAdeGlobalSessionEntry[]>();
			for (const tier of TIER_ORDER) {
				byTier.set(tier, []);
			}
			for (const entry of filtered) {
				byTier.get(entry.tier)!.push(entry);
			}
			const nonEmptyTiers = TIER_ORDER.filter(t => (byTier.get(t)?.length ?? 0) > 0);
			for (const tier of nonEmptyTiers) {
				const items = byTier.get(tier)!;
				if (nonEmptyTiers.length > 1 || this.activeFilter === 'all') {
					rows.push({
						kind: 'group',
						key: `tier:${tier}`,
						label: tierDisplayTitle(tier),
						count: items.length,
					});
				}
				for (const entry of items) {
					rows.push({ kind: 'session', entry });
				}
			}
		} else {
			// Group by Project (cross-host, showing host suffix)
			const byProj = new Map<string, { name: string; host: string; items: IAdeGlobalSessionEntry[]; maxUpdated: number }>();
			for (const entry of filtered) {
				let bucket = byProj.get(entry.projectKey);
				if (!bucket) {
					bucket = { name: entry.projectName, host: entry.hostLabel, items: [], maxUpdated: 0 };
					byProj.set(entry.projectKey, bucket);
				}
				bucket.items.push(entry);
				if (entry.updated > bucket.maxUpdated) {
					bucket.maxUpdated = entry.updated;
				}
			}
			const sortedGroups = [...byProj.entries()].sort((a, b) => b[1].maxUpdated - a[1].maxUpdated || a[1].name.localeCompare(b[1].name));
			for (const [projKey, bucket] of sortedGroups) {
				rows.push({
					kind: 'group',
					key: `proj:${projKey}`,
					label: bucket.name,
					suffix: bucket.host,
					count: bucket.items.length,
				});
				for (const entry of bucket.items) {
					rows.push({ kind: 'session', entry });
				}
			}
		}

		if (this.emptyEl && this.listHostEl) {
			const isEmpty = rows.length === 0;
			this.emptyEl.hidden = !isEmpty;
			this.listHostEl.style.visibility = isEmpty ? 'hidden' : 'visible';
			if (isEmpty) {
				clearNode(this.emptyEl);
				const msg = this.isLoading
					? localize('adeSessionsLoadingMsg', "Scanning sessions across monitored hosts...")
					: q
						? localize('adeSessionsNoSearchMatch', "No sessions match \"{0}\".", this.searchQuery.trim())
						: this.activeFilter !== 'all'
							? localize('adeSessionsNoFilterMatch', "No {0} sessions right now.", this.activeFilter)
							: localize('adeSessionsEmptyMsg', "No agent sessions found yet. Start a new session to begin.");
				append(this.emptyEl, $('.ade-as-empty-text', {}, msg));
				if (!this.isLoading) {
					const cta = append(this.emptyEl, $('button.ade-as-empty-cta', { type: 'button' })) as HTMLButtonElement;
					append(cta, $('span.codicon.codicon-add'));
					append(cta, $('span', {}, localize('adeStartSessionCta', "Start Session")));
					cta.onclick = () => { void this.startNewSessionInteractive(); };
				}
			}
		}

		if (this.list) {
			const scrollTop = this.list.scrollTop;
			this.list.splice(0, this.list.length, rows);
			this.list.scrollTop = Math.min(scrollTop, Math.max(0, this.list.scrollHeight - this.list.renderHeight));
		}
	}

	// ── Session Actions & Context Menu ──

	private async openSession(entry: IAdeGlobalSessionEntry, side = false): Promise<void> {
		if (entry.adeAgent && this.adeEditors) {
			await this.adeEditors.openAgent(entry.adeAgent.id, { projectId: entry.adeAgent.projectId, side });
			return;
		}
		const input = this.instantiationService.createInstance(ChatEditorInput, entry.resource, {
			title: { preferred: entry.label },
		});
		await this.editorService.openEditor(input, { pinned: true }, side ? SIDE_GROUP : undefined);
		this.rebuildAndRender();
	}

	private async stopSession(entry: IAdeGlobalSessionEntry): Promise<void> {
		try {
			if (entry.adeAgent && this.adeEditors?.cancelAgentInlineRequest) {
				await this.adeEditors.cancelAgentInlineRequest(entry.adeAgent.projectId, entry.adeAgent.id);
			}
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
			this.liveRunningResources.delete(entry.key);
			const nativeId = extractSessionNativeId(entry.resource);
			if (nativeId) {
				this.livePidBySessionId.delete(nativeId);
			}
			this.rebuildAndRender();
		} catch (err) {
			if (!this._store.isDisposed) {
				this.notificationService.error(localize('adeStopSessionFailed', "Failed to stop session: {0}", err instanceof Error ? err.message : String(err)));
			}
		}
	}

	private commitRename(entry: IAdeGlobalSessionEntry, rawTitle: string): void {
		const trimmed = rawTitle.trim();
		this.renamingKey = undefined;
		this.pendingRebuildAfterRename = false;
		if (trimmed && trimmed !== entry.label) {
			this.customTitles.set(entry.key, trimmed);
			this.persistCustomTitles();
			if (this.adeSessions?.rename) {
				void this.adeSessions.rename({ engineId: entry.engineId, resource: entry.resource }, trimmed).catch(() => undefined);
			}
		}
		this.rebuildAndRender();
	}

	private async deleteSession(entry: IAdeGlobalSessionEntry): Promise<void> {
		const confirm = await this.dialogService.confirm({
			type: Severity.Warning,
			message: localize('adeDeleteSessionConfirm', "Delete session \"{0}\"?", entry.label),
			detail: localize('adeDeleteSessionDetail', "This will permanently remove the session from {0}.", entry.hostLabel),
			primaryButton: localize('adeDeleteBtn', "Delete"),
		});
		if (this._store.isDisposed || !confirm.confirmed) {
			return;
		}
		try {
			if (this.adeSessions) {
				await this.adeSessions.delete({ engineId: entry.engineId, resource: entry.resource });
			}
			if (this._store.isDisposed) {
				return;
			}
			this.discoveredLocalSessions = this.discoveredLocalSessions.filter(s => s.resource.toString() !== entry.key);
			for (const [host, list] of this.discoveredRemoteSessionsByHost.entries()) {
				this.discoveredRemoteSessionsByHost.set(host, list.filter(s => s.resource.toString() !== entry.key));
			}
			this.livePollSeq++;
			this.lastLiveStatusSig = '';
			this.liveRunningResources.delete(entry.key);
			this.liveOpenedResources.delete(entry.key);
			const nativeId = extractSessionNativeId(entry.resource);
			if (nativeId) {
				this.livePidBySessionId.delete(nativeId);
			}
			const matchingEditors = this.editorService.getEditors(0 /* EditorsOrder.MOST_RECENTLY_ACTIVE */).filter(id => {
				if (id.editor.resource?.toString() === entry.key) {
					return true;
				}
				return id.editor instanceof ChatEditorInput && id.editor.sessionResource?.toString() === entry.key;
			});
			if (matchingEditors.length > 0) {
				await this.editorService.closeEditors(matchingEditors).catch(() => undefined);
				if (this._store.isDisposed) {
					return;
				}
			}
			this.pinnedKeys.delete(entry.key);
			this.customTitles.delete(entry.key);
			this.persistPinned();
			this.persistCustomTitles();
			this.rebuildAndRender();
			this.persistSwrCache();
		} catch (err) {
			if (!this._store.isDisposed) {
				this.notificationService.error(localize('adeDeleteSessionFailed', "Failed to delete session: {0}", err instanceof Error ? err.message : String(err)));
			}
		}
	}

	private showRowContextMenu(entry: IAdeGlobalSessionEntry, anchor: HTMLElement | IAnchor | IMouseEvent): void {
		const resolvedAnchor: HTMLElement | IAnchor = ('posx' in anchor && 'posy' in anchor)
			? { x: anchor.posx, y: anchor.posy }
			: anchor;
		const actions: IAction[] = [
			toAction({
				id: 'ade.as.open',
				label: localize('adeCtxOpenMain', "Open in Main Area"),
				run: () => this.openSession(entry, false),
			}),
			toAction({
				id: 'ade.as.openSide',
				label: localize('adeCtxOpenSide', "Open to the Side"),
				run: () => this.openSession(entry, true),
			}),
			new Separator(),
			toAction({
				id: 'ade.as.pin',
				label: entry.pinned ? localize('adeCtxUnpin', "Unpin Session") : localize('adeCtxPin', "Pin to Top"),
				run: () => {
					if (entry.pinned) {
						this.pinnedKeys.delete(entry.key);
					} else {
						this.pinnedKeys.add(entry.key);
					}
					this.persistPinned();
					this.rebuildAndRender();
				},
			}),
			toAction({
				id: 'ade.as.rename',
				label: localize('adeCtxRename', "Rename..."),
				run: () => {
					this.renamingKey = entry.key;
					this.applyFilterAndRenderList();
				},
			}),
		];

		if (entry.tier === 'running' || entry.tier === 'waiting') {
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

		if (!entry.adeAgent) {
			actions.push(
				new Separator(),
				toAction({
					id: 'ade.as.delete',
					label: localize('adeCtxDelete', "Delete Session..."),
					run: () => this.deleteSession(entry),
				}),
			);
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
