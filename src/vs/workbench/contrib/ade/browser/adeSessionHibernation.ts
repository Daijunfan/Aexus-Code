/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { IntervalTimer, RunOnceScheduler } from '../../../../base/common/async.js';
import { Disposable, DisposableStore, IDisposable, toDisposable } from '../../../../base/common/lifecycle.js';
import { URI } from '../../../../base/common/uri.js';
import { localize, localize2 } from '../../../../nls.js';
import { Action2, registerAction2 } from '../../../../platform/actions/common/actions.js';
import { IBrowserViewService } from '../../../../platform/browserView/common/browserView.js';
import { ICommandService } from '../../../../platform/commands/common/commands.js';
import { IConfigurationService } from '../../../../platform/configuration/common/configuration.js';
import { EditorActivation } from '../../../../platform/editor/common/editor.js';
import { IInstantiationService, ServicesAccessor } from '../../../../platform/instantiation/common/instantiation.js';
import { INotificationService } from '../../../../platform/notification/common/notification.js';
import { IWebviewManagerService, WebviewEvictionSafety } from '../../../../platform/webview/common/webviewManagerService.js';
import { IWorkbenchContribution } from '../../../common/contributions.js';
import { GroupModelChangeKind } from '../../../common/editor.js';
import { EditorInput } from '../../../common/editor/editorInput.js';
import { IEditorGroup, IEditorGroupsService } from '../../../services/editor/common/editorGroupsService.js';
import { IEditorService } from '../../../services/editor/common/editorService.js';
import { BrowserEditorInput, flushHotPool, getHotPoolCount } from '../../browserView/common/browserEditorInput.js';
import { IBrowserViewModel, IBrowserViewWorkbenchService } from '../../browserView/common/browserView.js';
import { IChatWidgetService } from '../../chat/browser/chat.js';
import { ChatEditorInput } from '../../chat/browser/widgetHosts/editor/chatEditorInput.js';
import { IChatService } from '../../chat/common/chatService/chatService.js';
import { WebviewInput } from '../../webviewPanel/browser/webviewEditorInput.js';
import { flushColdInactiveViewsSafe, getInactiveModeViewCount, InactiveViewSafetyChecker } from '../../workbenchMode/browser/workbenchMode.contribution.js';
import { adeBi } from '../common/adeLocalization.js';
import { editorCodexHostQuery, extractSessionRecoveryMetadata } from './adeNativeEditor.js';
import { CODEX_EDITOR_VIEW_TYPE, getLastWebviewInteractionAt, isNativeWebviewStreaming } from './adeNativeSessionBinder.js';
import { AdePageTab } from './adePageTab.js';
import { AdeExtensionWebviewEditorInput } from './adeSessionEditor.js';
import { IAdeEngineSession, IAdeSessionsService, isGroupOnCurrentPage, sessionKey } from './adeSessionsService.js';

export const ADE_HIBERNATE_INACTIVE_TABS_COMMAND_ID = 'workbench.action.ade.hibernateInactiveTabs';

export const ADE_MEMORY_MAX_REMOTE_VIEWS_CONFIG_KEY = 'aexus.ade.memory.maxResidentRemoteViews';
export const ADE_MEMORY_MAX_WEBVIEWS_CONFIG_KEY = 'aexus.ade.memory.maxResidentWebviews';
export const ADE_MEMORY_MAX_CHAT_MODELS_CONFIG_KEY = 'aexus.ade.memory.maxResidentChatModels';
export const ADE_MEMORY_WORKING_SET_BUDGET_CONFIG_KEY = 'aexus.ade.memory.workingSetBudget';

export const DEFAULT_MAX_RESIDENT_REMOTE_VIEWS = 2;
export const DEFAULT_MAX_RESIDENT_WEBVIEWS = 5;
export const DEFAULT_MAX_RESIDENT_EXTENSION_WEBVIEWS = 4;
export const DEFAULT_MAX_RESIDENT_CHAT_MODELS = 6;
export const DEFAULT_WORKING_SET_BUDGET = 8.0;

export const WEIGHT_REMOTE_VIEW = 3.0;
export const WEIGHT_SURFACE_VIEW = 2.0;
export const WEIGHT_LOCAL_WEBVIEW = 1.0;
export const WEIGHT_CHAT_MODEL = 0.5;

export const MRU_GRACE_PERIOD_MS = 180_000;
export const ACTIVE_PAGE_IDLE_EVICT_MS = 5 * 60_000;
export const HIDDEN_PAGE_IDLE_EVICT_MS = 10 * 60_000;
export const RECENT_INTERACTION_PROTECT_MS = 5_000;
const RECENT_CURRENT_PAGE_PROTECT_COUNT = 3;
const SWEEP_DEBOUNCE_MS = 2_000;
const PERIODIC_SWEEP_INTERVAL_MS = 60_000;

interface IHibernatableRemoteEditor extends EditorInput {
	readonly request?: URI;
	readonly sessionResource?: URI;
	readonly hasLiveView?: boolean;
	getConnectedModel?(): IBrowserViewModel | undefined;
	hibernate?(): boolean;
}

type WarmRemoteViewEvictor = () => number;
type WarmRemoteViewCounter = () => number;
type WebviewEvictionSafetyChecker = (windowId: number, frameName: string) => Promise<WebviewEvictionSafety>;
type RemoteEvictionSafetyChecker = (id: string) => Promise<WebviewEvictionSafety>;
interface ISurfaceHostHooks {
	readonly hasLiveView: () => boolean;
	readonly hibernateNow: () => number;
}

const warmRemoteViewEvictors = new Set<WarmRemoteViewEvictor>();
const warmRemoteViewCounters = new Set<WarmRemoteViewCounter>();
const workViewHooks = new Set<ISurfaceHostHooks>();
const exploreViewHooks = new Set<ISurfaceHostHooks>();
let registeredWebviewSafetyChecker: WebviewEvictionSafetyChecker | undefined;
let registeredRemoteSafetyChecker: RemoteEvictionSafetyChecker | undefined;

export function registerWarmRemoteViewEvictor(evictor: WarmRemoteViewEvictor): IDisposable {
	warmRemoteViewEvictors.add(evictor);
	return toDisposable(() => warmRemoteViewEvictors.delete(evictor));
}

export function registerWarmRemoteViewCounter(counter: WarmRemoteViewCounter): IDisposable {
	warmRemoteViewCounters.add(counter);
	return toDisposable(() => warmRemoteViewCounters.delete(counter));
}

export function registerWorkViewHooks(hooks: ISurfaceHostHooks): IDisposable {
	workViewHooks.add(hooks);
	return toDisposable(() => workViewHooks.delete(hooks));
}

export function registerExploreViewHooks(hooks: ISurfaceHostHooks): IDisposable {
	exploreViewHooks.add(hooks);
	return toDisposable(() => exploreViewHooks.delete(hooks));
}

export function registerWebviewEvictionSafetyChecker(checker: WebviewEvictionSafetyChecker): IDisposable {
	registeredWebviewSafetyChecker = checker;
	return toDisposable(() => {
		if (registeredWebviewSafetyChecker === checker) {
			registeredWebviewSafetyChecker = undefined;
		}
	});
}

export function registerRemoteEvictionSafetyChecker(checker: RemoteEvictionSafetyChecker): IDisposable {
	registeredRemoteSafetyChecker = checker;
	return toDisposable(() => {
		if (registeredRemoteSafetyChecker === checker) {
			registeredRemoteSafetyChecker = undefined;
		}
	});
}

function evictParkedWarmRemoteViews(): number {
	let evicted = 0;
	for (const fn of warmRemoteViewEvictors) {
		try { evicted += fn(); } catch { /* ignore */ }
	}
	return evicted;
}

export function getRegisteredWarmRemoteViewCount(): number {
	let count = 0;
	for (const fn of warmRemoteViewCounters) {
		try { count += fn(); } catch { /* ignore */ }
	}
	return count;
}

export function hasRegisteredLiveWorkView(): boolean {
	for (const hooks of workViewHooks) {
		try {
			if (hooks.hasLiveView()) {
				return true;
			}
		} catch { /* ignore */ }
	}
	return false;
}

export function hasRegisteredLiveExploreView(): boolean {
	for (const hooks of exploreViewHooks) {
		try {
			if (hooks.hasLiveView()) {
				return true;
			}
		} catch { /* ignore */ }
	}
	return false;
}

function hibernateRegisteredWorkViews(): number {
	let count = 0;
	for (const hooks of workViewHooks) {
		try { count += hooks.hibernateNow(); } catch { /* ignore */ }
	}
	return count;
}

function hibernateRegisteredExploreViews(): number {
	let count = 0;
	for (const hooks of exploreViewHooks) {
		try { count += hooks.hibernateNow(); } catch { /* ignore */ }
	}
	return count;
}

async function flushZeroUxCostPools(checkSafety?: InactiveViewSafetyChecker): Promise<number> {
	let flushed = 0;
	flushed += evictParkedWarmRemoteViews();
	try { flushed += flushHotPool(); } catch { /* ignore */ }
	try { flushed += await flushColdInactiveViewsSafe(false, checkSafety); } catch { /* ignore */ }
	return flushed;
}

type CandidateBucket = 'remote' | 'webview' | 'extensionWebview' | 'chat';

interface IHibernationCandidate {
	readonly bucket: CandidateBucket;
	readonly group: IEditorGroup;
	readonly editor: EditorInput;
	readonly hiddenPage: boolean;
	readonly lastVisibleAt: number;
	readonly lastActivityAt: number;
	readonly weight: number;
	readonly engineKey: string;
	readonly surfaceKey?: string;
}

export interface IHibernationStatusSnapshot {
	readonly totalTabs: number;
	readonly hibernatedTabs: number;
	readonly liveTabs: number;
	readonly mountedWebviews: number;
	readonly liveExtensionSurfaces: number;
	readonly liveRemoteViews: number;
	readonly liveChatModels: number;
	readonly liveBrowserViews: number;
	readonly warmRemoteViews: number;
	readonly browserHotPoolCount: number;
	readonly inactiveModeViews: number;
	readonly hasLiveWorkView: boolean;
	readonly hasLiveExploreView: boolean;
	readonly totalBackgroundWeight: number;
	readonly workingSetBudget: number;
	readonly interruptedCount: number;
}

let activeHibernationInstance: AdeSessionHibernationService | undefined;

function readBoundedPositiveInt(config: IConfigurationService | undefined, key: string, fallback: number, min = 0, max = 32): number {
	const raw = config?.getValue<unknown>(key);
	if (typeof raw === 'number' && Number.isFinite(raw)) {
		return Math.max(min, Math.min(max, Math.floor(raw)));
	}
	return fallback;
}

function readBoundedPositiveFloat(config: IConfigurationService | undefined, key: string, fallback: number, min = 1, max = 64): number {
	const raw = config?.getValue<unknown>(key);
	if (typeof raw === 'number' && Number.isFinite(raw)) {
		return Math.max(min, Math.min(max, raw));
	}
	return fallback;
}

function bucketWeight(bucket: CandidateBucket): number {
	switch (bucket) {
		case 'remote': return WEIGHT_REMOTE_VIEW;
		case 'webview':
		case 'extensionWebview': return WEIGHT_LOCAL_WEBVIEW;
		case 'chat': return WEIGHT_CHAT_MODEL;
	}
}

function isKiloEditor(editor: EditorInput, key: string | undefined): boolean {
	if (key?.startsWith('aexus-kilo:')) {
		return true;
	}
	if (editor instanceof WebviewInput && editor.viewType.toLowerCase().includes('kilo')) {
		return true;
	}
	return false;
}

function classifyResidentEditor(editor: EditorInput): CandidateBucket | undefined {
	if (editor.isDisposed() || editor instanceof AdePageTab) {
		return undefined;
	}
	if (editor.typeId === 'workbench.input.adeRemote') {
		const remote = editor as IHibernatableRemoteEditor;
		return remote.hasLiveView ? 'remote' : undefined;
	}
	if (editor instanceof AdeExtensionWebviewEditorInput) {
		return editor.hasLiveSurface() ? 'extensionWebview' : undefined;
	}
	if (editor instanceof ChatEditorInput) {
		return editor.hasLiveModel() ? 'chat' : undefined;
	}
	if (editor instanceof WebviewInput) {
		if (!editor.webview.hasMountedWebview) {
			return undefined;
		}
		if (sessionKey(editor)) {
			return 'webview';
		}
		// Unbound blank Codex panels (/extension/panel/new) still live inside the shared
		// Codex renderer process and must count toward the resident webview cap.
		if (editor.viewType === CODEX_EDITOR_VIEW_TYPE) {
			return 'webview';
		}
		return undefined;
	}
	return undefined;
}

function engineKeyForEditor(editor: EditorInput): string {
	if (editor instanceof AdeExtensionWebviewEditorInput) {
		return editor.agentId;
	}
	if (editor.typeId === 'workbench.input.adeRemote') {
		return 'remote';
	}
	if (editor instanceof ChatEditorInput) {
		return 'chat';
	}
	if (editor instanceof WebviewInput) {
		if (editor.viewType === CODEX_EDITOR_VIEW_TYPE) {
			return 'codex';
		}
		const key = sessionKey(editor);
		if (key) {
			const colon = key.indexOf(':');
			if (colon > 0) {
				return key.slice(0, colon);
			}
		}
		return editor.viewType;
	}
	return editor.typeId;
}

function isLiveBrowserEditor(editor: EditorInput): boolean {
	return !editor.isDisposed() && editor instanceof BrowserEditorInput && Boolean(editor.model);
}

export function getHibernationStatusSnapshot(
	groups: Pick<IEditorGroupsService, 'groups'> | undefined,
	configuration?: IConfigurationService,
	interruptedCount = 0,
): IHibernationStatusSnapshot {
	const allGroups = groups?.groups ?? [];
	let totalTabs = 0;
	let hibernatedTabs = 0;
	let mountedWebviews = 0;
	let liveRemoteViews = 0;
	let liveChatModels = 0;
	let liveBrowserViews = 0;
	let totalBackgroundWeight = 0;

	const seenExtensionSurfaces = new Set<string>();
	const activeExtensionSurfaces = new Set<string>();

	// First pass: detect which shared extension surfaces are currently active on the visible page.
	for (const group of allGroups) {
		const onCurrentPage = isGroupOnCurrentPage(group);
		for (const editor of group.editors) {
			if (editor instanceof AdeExtensionWebviewEditorInput && editor.hasLiveSurface()) {
				const isVisibleActive = onCurrentPage && group.activeEditor === editor;
				if (isVisibleActive || editor.surface.hasOwner) {
					activeExtensionSurfaces.add(editor.getSurfaceKey());
				}
			}
		}
	}

	for (const group of allGroups) {
		const onCurrentPage = isGroupOnCurrentPage(group);
		for (const editor of group.editors) {
			totalTabs++;
			if (editor instanceof AdePageTab || editor.typeId === 'workbench.input.adePageTab') {
				hibernatedTabs++;
				continue;
			}
			const isVisibleActive = onCurrentPage && group.activeEditor === editor;
			if (isLiveBrowserEditor(editor)) {
				liveBrowserViews++;
				if (!isVisibleActive) {
					totalBackgroundWeight += WEIGHT_SURFACE_VIEW;
				}
				continue;
			}
			const bucket = classifyResidentEditor(editor);
			if (!bucket) {
				continue;
			}
			if (bucket === 'extensionWebview' && editor instanceof AdeExtensionWebviewEditorInput) {
				const surfaceKey = editor.getSurfaceKey();
				if (seenExtensionSurfaces.has(surfaceKey)) {
					continue;
				}
				seenExtensionSurfaces.add(surfaceKey);
				if (!activeExtensionSurfaces.has(surfaceKey)) {
					totalBackgroundWeight += WEIGHT_LOCAL_WEBVIEW;
				}
				continue;
			}
			if (bucket === 'webview') {
				mountedWebviews++;
			} else if (bucket === 'remote') {
				liveRemoteViews++;
			} else if (bucket === 'chat') {
				liveChatModels++;
			}
			if (!isVisibleActive) {
				totalBackgroundWeight += bucketWeight(bucket);
			}
		}
	}

	const liveWork = hasRegisteredLiveWorkView();
	const liveExplore = hasRegisteredLiveExploreView();
	const warmRemoteViews = getRegisteredWarmRemoteViewCount();
	const browserHotPoolCount = getHotPoolCount();
	const inactiveModeViews = getInactiveModeViewCount();
	if (liveWork) {
		totalBackgroundWeight += WEIGHT_SURFACE_VIEW;
	}
	if (liveExplore) {
		totalBackgroundWeight += WEIGHT_SURFACE_VIEW;
	}

	return {
		totalTabs,
		hibernatedTabs,
		liveTabs: totalTabs - hibernatedTabs,
		mountedWebviews,
		liveExtensionSurfaces: seenExtensionSurfaces.size,
		liveRemoteViews,
		liveChatModels,
		liveBrowserViews,
		warmRemoteViews,
		browserHotPoolCount,
		inactiveModeViews,
		hasLiveWorkView: liveWork,
		hasLiveExploreView: liveExplore,
		totalBackgroundWeight,
		workingSetBudget: readBoundedPositiveFloat(configuration, ADE_MEMORY_WORKING_SET_BUDGET_CONFIG_KEY, DEFAULT_WORKING_SET_BUDGET),
		interruptedCount,
	};
}

export class AdeSessionHibernationService extends Disposable implements IWorkbenchContribution {
	static readonly ID = 'workbench.contrib.adeSessionHibernation';

	private readonly lastVisibleAt = new WeakMap<EditorInput, number>();
	private currentlyVisibleEditors = new Set<EditorInput>();
	private readonly hibernatingEditors = new WeakSet<EditorInput>();
	private readonly watchedGroups = new Map<number, DisposableStore>();
	private readonly sweepScheduler = this._register(new RunOnceScheduler(() => {
		void this.runSweep(false);
	}, SWEEP_DEBOUNCE_MS));
	private readonly periodicSweep = this._register(new IntervalTimer());
	private sweeping = false;
	private pendingResweep = false;

	constructor(
		@IEditorGroupsService private readonly groups: IEditorGroupsService,
		@IEditorService private readonly editors: IEditorService,
		@IAdeSessionsService private readonly sessions: IAdeSessionsService,
		@ICommandService private readonly commands: ICommandService,
		@IConfigurationService private readonly configuration: IConfigurationService,
		@IInstantiationService private readonly instantiation: IInstantiationService,
	) {
		super();
		activeHibernationInstance = this;
		this._register(toDisposable(() => {
			if (activeHibernationInstance === this) {
				activeHibernationInstance = undefined;
			}
			for (const store of this.watchedGroups.values()) {
				store.dispose();
			}
			this.watchedGroups.clear();
			this.currentlyVisibleEditors.clear();
		}));

		for (const group of this.groups.groups) {
			this.watchGroup(group);
		}
		this._register(this.groups.onDidAddGroup(group => {
			this.watchGroup(group);
			this.recordVisibleEditors();
			this.sweepScheduler.schedule();
		}));
		this._register(this.groups.onDidRemoveGroup(group => {
			this.watchedGroups.get(group.id)?.dispose();
			this.watchedGroups.delete(group.id);
		}));
		this._register(this.groups.onDidChangeActiveGroup(() => {
			this.recordVisibleEditors();
			this.sweepScheduler.schedule();
		}));
		this._register(this.editors.onDidVisibleEditorsChange(() => {
			this.recordVisibleEditors();
			this.sweepScheduler.schedule();
		}));
		this._register(this.editors.onDidActiveEditorChange(() => {
			this.recordVisibleEditors();
			this.sweepScheduler.schedule();
		}));
		this._register(this.configuration.onDidChangeConfiguration(e => {
			if (
				e.affectsConfiguration(ADE_MEMORY_MAX_REMOTE_VIEWS_CONFIG_KEY)
				|| e.affectsConfiguration(ADE_MEMORY_MAX_WEBVIEWS_CONFIG_KEY)
				|| e.affectsConfiguration(ADE_MEMORY_MAX_CHAT_MODELS_CONFIG_KEY)
				|| e.affectsConfiguration(ADE_MEMORY_WORKING_SET_BUDGET_CONFIG_KEY)
			) {
				this.sweepScheduler.schedule();
			}
		}));

		this.recordVisibleEditors();
		this.periodicSweep.cancelAndSet(() => {
			void this.runSweep(false);
		}, PERIODIC_SWEEP_INTERVAL_MS);
	}

	private watchGroup(group: IEditorGroup): void {
		if (this.watchedGroups.has(group.id)) {
			return;
		}
		const store = new DisposableStore();
		this.watchedGroups.set(group.id, store);
		store.add(group.onDidActiveEditorChange(() => {
			this.recordVisibleEditors();
			this.sweepScheduler.schedule();
		}));
		store.add(group.onDidModelChange(e => {
			if (e.kind === GroupModelChangeKind.EDITOR_OPEN) {
				this.recordVisibleEditors();
				this.sweepScheduler.schedule();
			} else if (e.kind === GroupModelChangeKind.EDITOR_CLOSE && e.editor) {
				this.currentlyVisibleEditors.delete(e.editor);
				this.notifyClosedIfUnreferenced(group, e.editor);
			}
		}));
		store.add(group.onWillDispose(() => {
			this.watchedGroups.delete(group.id);
			store.dispose();
		}));
	}

	private recordVisibleEditors(): void {
		const now = Date.now();
		const nextVisible = new Set<EditorInput>();
		for (const group of this.groups.groups) {
			if (!isGroupOnCurrentPage(group)) {
				continue;
			}
			const active = group.activeEditor;
			if (active && !active.isDisposed()) {
				nextVisible.add(active);
			}
		}
		// Record leave-timestamp (`lastLeftVisibleAt`) when an editor transitions out of visibility
		// so a tab viewed continuously for 30 minutes starts its idle timer at t=0 on switch-away.
		for (const prev of this.currentlyVisibleEditors) {
			if (!nextVisible.has(prev) && !prev.isDisposed()) {
				this.lastVisibleAt.set(prev, now);
			}
		}
		for (const active of nextVisible) {
			this.lastVisibleAt.set(active, now);
		}
		this.currentlyVisibleEditors = nextVisible;

		// Seed newly observed background tabs with real observation time (`now`) so they earn genuine cooldown.
		for (const group of this.groups.groups) {
			for (const editor of group.editors) {
				if (!this.lastVisibleAt.has(editor)) {
					this.lastVisibleAt.set(editor, now);
				}
			}
		}
	}

	private notifyBackendHibernate(resource: URI | string | undefined): void {
		if (!resource) {
			return;
		}
		const resourceStr = typeof resource === 'string' ? resource : resource.toString();
		if (!resourceStr) {
			return;
		}
		void this.commands.executeCommand('_aexus.hibernateSession', { resource: resourceStr }).catch(() => { /* ignore */ });
	}

	private notifyClosedIfUnreferenced(closedGroup: IEditorGroup, closedEditor: EditorInput): void {
		if (closedEditor instanceof AdePageTab || this.hibernatingEditors.has(closedEditor)) {
			return;
		}
		const key = sessionKey(closedEditor);
		if (!key) {
			return;
		}
		const closedHostQuery = editorCodexHostQuery(closedEditor);
		for (const group of this.groups.groups) {
			for (const editor of group.editors) {
				if (
					!(group === closedGroup && editor === closedEditor)
					&& !(editor instanceof AdePageTab)
					&& sessionKey(editor) === key
					&& editorCodexHostQuery(editor) === closedHostQuery
				) {
					return;
				}
			}
		}
		this.notifyBackendHibernate(key);
	}

	private getWebviewManagerService(editor: WebviewInput | AdeExtensionWebviewEditorInput): IWebviewManagerService | undefined {
		const injected = this.instantiation.invokeFunction(accessor => {
			try { return accessor.get(IWebviewManagerService); } catch { return undefined; }
		});
		if (injected) {
			return injected;
		}
		const overlay = editor instanceof WebviewInput ? editor.webview : editor.surface.overlay;
		const mounted = (overlay as unknown as { _webview?: { value?: { _webviewMainService?: IWebviewManagerService } } } | undefined)?._webview?.value;
		return mounted?._webviewMainService;
	}

	private getBrowserViewService(remote: IHibernatableRemoteEditor): Pick<IBrowserViewService, 'checkEvictionSafety'> | undefined {
		const browserViewWorkbenchService = this.instantiation.invokeFunction(accessor => {
			try { return accessor.get(IBrowserViewWorkbenchService); } catch { return undefined; }
		});
		if (browserViewWorkbenchService) {
			const candidate = browserViewWorkbenchService as unknown as {
				checkEvictionSafety?: IBrowserViewService['checkEvictionSafety'];
				_browserViewService?: Pick<IBrowserViewService, 'checkEvictionSafety'>;
			};
			if (typeof candidate.checkEvictionSafety === 'function') {
				return candidate as Pick<IBrowserViewService, 'checkEvictionSafety'>;
			}
			if (candidate._browserViewService && typeof candidate._browserViewService.checkEvictionSafety === 'function') {
				return candidate._browserViewService;
			}
		}
		const model = remote.getConnectedModel?.() as unknown as { browserViewService?: Pick<IBrowserViewService, 'checkEvictionSafety'> } | undefined;
		if (model?.browserViewService && typeof model.browserViewService.checkEvictionSafety === 'function') {
			return model.browserViewService;
		}
		return undefined;
	}

	getInactiveViewSafetyChecker(): InactiveViewSafetyChecker {
		return async target => {
			if (target.kind === 'other') {
				return 'safe';
			}
			if (target.kind === 'webview') {
				const frameName = target.frameName
					?? (target.editor instanceof WebviewInput
						? target.editor.webview.frameName
						: target.editor instanceof AdeExtensionWebviewEditorInput
							? target.editor.surface.overlay?.frameName
							: undefined);
				if (!frameName) {
					return 'unknown';
				}
				const windowId = this.groups.activeGroup?.windowId ?? 1;
				const checker = registeredWebviewSafetyChecker;
				if (checker) {
					try { return await checker(windowId, frameName); } catch { return 'unknown'; }
				}
				const service = (target.editor instanceof WebviewInput || target.editor instanceof AdeExtensionWebviewEditorInput)
					? this.getWebviewManagerService(target.editor)
					: this.instantiation.invokeFunction(accessor => {
						try { return accessor.get(IWebviewManagerService); } catch { return undefined; }
					});
				if (!service || typeof service.checkFrameEvictionSafety !== 'function') {
					return 'unknown';
				}
				try { return await service.checkFrameEvictionSafety(windowId, frameName); } catch { return 'unknown'; }
			}
			if (target.kind === 'remote') {
				const remote = target.editor as IHibernatableRemoteEditor;
				const modelId = target.remoteModelId ?? remote.getConnectedModel?.()?.id;
				if (!modelId) {
					return 'unknown';
				}
				const checker = registeredRemoteSafetyChecker;
				if (checker) {
					try { return await checker(modelId); } catch { return 'unknown'; }
				}
				const service = this.getBrowserViewService(remote);
				if (!service || typeof service.checkEvictionSafety !== 'function') {
					return 'unknown';
				}
				try { return await service.checkEvictionSafety(modelId); } catch { return 'unknown'; }
			}
			return 'unknown';
		};
	}

	private async checkWebviewEvictionSafety(group: IEditorGroup, editor: WebviewInput | AdeExtensionWebviewEditorInput): Promise<boolean> {
		const checker = registeredWebviewSafetyChecker;
		const service = this.getWebviewManagerService(editor);
		const frameName = editor instanceof WebviewInput
			? editor.webview.frameName
			: editor.surface.overlay?.frameName;
		if (!frameName) {
			return false; // Fail closed when frameName is unavailable.
		}
		try {
			if (checker) {
				return (await checker(group.windowId, frameName)) === 'safe';
			}
			if (!service || typeof service.checkFrameEvictionSafety !== 'function') {
				return false; // Fail closed when no safety checker or service is registered.
			}
			const safety = await service.checkFrameEvictionSafety(group.windowId, frameName);
			return safety === 'safe';
		} catch {
			return false; // Fail closed on IPC error ('unknown').
		}
	}

	private async checkRemoteEvictionSafety(remote: IHibernatableRemoteEditor): Promise<boolean> {
		const checker = registeredRemoteSafetyChecker;
		const service = this.getBrowserViewService(remote);
		const modelId = remote.getConnectedModel?.()?.id;
		if (!modelId) {
			return false; // Fail closed when model ID is unavailable.
		}
		try {
			if (checker) {
				return (await checker(modelId)) === 'safe';
			}
			if (!service || typeof service.checkEvictionSafety !== 'function') {
				return false; // Fail closed when no safety checker or service is registered.
			}
			const safety = await service.checkEvictionSafety(modelId);
			return safety === 'safe';
		} catch {
			return false; // Fail closed on IPC error ('unknown').
		}
	}

	private isProtected(group: IEditorGroup, editor: EditorInput, now: number, forceManual: boolean): boolean {
		if (editor.isDisposed()) {
			return true;
		}
		// Invariant 1: Visible active editor of ANY non-pageHidden group (protects split panes).
		if (isGroupOnCurrentPage(group) && group.activeEditor === editor) {
			return true;
		}
		// Invariant 3a: Dirty / unsaved editor.
		if (editor.isDirty()) {
			return true;
		}
		// Invariant 2: Running / streaming agent turn.
		if (isNativeWebviewStreaming(editor)) {
			return true;
		}
		const key = sessionKey(editor);
		if (key) {
			try {
				if (this.sessions.isSessionRunning?.(URI.parse(key))) {
					return true;
				}
			} catch { /* ignore */ }
		}
		// Protect Kilo tabs from auto-eviction (re-opening requires manual history selection).
		if (!forceManual && isKiloEditor(editor, key)) {
			return true;
		}
		// Protect any webview with recent user interaction (< 5s).
		if (!forceManual) {
			const lastInteraction = getLastWebviewInteractionAt(editor);
			if (lastInteraction !== undefined && (now - lastInteraction) < RECENT_INTERACTION_PROTECT_MS) {
				return true;
			}
		}

		// Invariant 2 & 3 per editor type (streaming / unsent draft / unbound blank tab).
		if (editor instanceof ChatEditorInput) {
			if (!editor.sessionResource || (isGroupOnCurrentPage(group) && group.activeEditor === editor)) {
				return true;
			}
			if (!editor.canReleaseIdleModel()) {
				return true;
			}
			const chatService = this.instantiation.invokeFunction(accessor => {
				try { return accessor.get(IChatService); } catch { return undefined; }
			});
			const model = chatService?.getSession(editor.sessionResource);
			if (model && (model.requestInProgress.get() || model.getPendingRequests().length > 0)) {
				return true;
			}
			if (editor.showConfirm()) {
				return true;
			}
			const chatWidgets = this.instantiation.invokeFunction(accessor => {
				try { return accessor.get(IChatWidgetService); } catch { return undefined; }
			});
			const widget = chatWidgets?.getWidgetBySessionResource(editor.sessionResource);
			if (widget?.getInput()?.trim()) {
				return true;
			}
		} else if (editor instanceof AdeExtensionWebviewEditorInput) {
			if (!editor.sessionResource && !editor.conversation.nativeId) {
				return true;
			}
			if (editor.surface.hasOwner) {
				return true;
			}
		} else if (editor.typeId === 'workbench.input.adeRemote') {
			const remote = editor as IHibernatableRemoteEditor;
			if (!remote.sessionResource && !remote.request?.fragment) {
				return true;
			}
		} else if (editor instanceof WebviewInput) {
			if (!key) {
				return true;
			}
		}

		// Invariant 4: MRU grace period + active-page idle protection (skipped only when user explicitly invokes Hibernate).
		if (!forceManual) {
			const lastSeen = Math.max(this.lastVisibleAt.get(editor) ?? 0, getLastWebviewInteractionAt(editor) ?? 0);
			const idleMs = now - lastSeen;
			if (idleMs < MRU_GRACE_PERIOD_MS) {
				return true;
			}
			if (isGroupOnCurrentPage(group) && idleMs < ACTIVE_PAGE_IDLE_EVICT_MS) {
				return true;
			}
		}
		return false;
	}

	private isExtensionSurfaceCurrentlyProtected(surfaceKey: string, now: number, forceManual: boolean): boolean {
		for (const group of this.groups.groups) {
			for (const editor of group.editors) {
				if (editor instanceof AdeExtensionWebviewEditorInput && editor.hasLiveSurface() && editor.getSurfaceKey() === surfaceKey) {
					if (this.isProtected(group, editor, now, forceManual)) {
						return true;
					}
				}
			}
		}
		return false;
	}

	private async hibernateCandidate(candidate: IHibernationCandidate, forceManual: boolean): Promise<boolean> {
		const { group, editor } = candidate;
		if (editor.isDisposed() || group.getIndexOfEditor(editor) < 0) {
			return false;
		}
		// Fresh protection check right before executing async hibernation.
		if (this.isProtected(group, editor, Date.now(), forceManual)) {
			return false;
		}
		const key = sessionKey(editor);
		if (key) {
			try {
				if (this.sessions.isSessionRunning?.(URI.parse(key))) {
					return false;
				}
			} catch { /* ignore */ }
		}

		if (editor instanceof AdeExtensionWebviewEditorInput) {
			const surfaceKey = editor.getSurfaceKey();
			if (this.isExtensionSurfaceCurrentlyProtected(surfaceKey, Date.now(), forceManual)) {
				return false;
			}
			const interactionBefore = getLastWebviewInteractionAt(editor);
			const initialSessionKey = sessionKey(editor);
			if (!(await this.checkWebviewEvictionSafety(group, editor))) {
				return false;
			}
			const postKey = sessionKey(editor);
			let runningAfter = false;
			if (postKey) {
				try {
					runningAfter = Boolean(this.sessions.isSessionRunning?.(URI.parse(postKey)));
				} catch { /* ignore */ }
			}
			if (
				editor.isDisposed()
				|| group.getIndexOfEditor(editor) < 0
				|| postKey !== initialSessionKey
				|| runningAfter
				|| editor.surface.hasOwner
				|| isNativeWebviewStreaming(editor)
				|| getLastWebviewInteractionAt(editor) !== interactionBefore
				|| this.isProtected(group, editor, Date.now(), forceManual)
				|| this.isExtensionSurfaceCurrentlyProtected(surfaceKey, Date.now(), forceManual)
			) {
				return false;
			}
			const ok = editor.hibernate();
			if (ok) {
				this.notifyBackendHibernate(editor.sessionResource ?? postKey);
			}
			return ok;
		}

		if (editor.typeId === 'workbench.input.adeRemote') {
			const remote = editor as IHibernatableRemoteEditor;
			if (!(await this.checkRemoteEvictionSafety(remote))) {
				return false;
			}
			if (
				editor.isDisposed()
				|| group.getIndexOfEditor(editor) < 0
				|| this.isProtected(group, editor, Date.now(), forceManual)
				|| (key && this.sessions.isSessionRunning?.(URI.parse(key)))
			) {
				return false;
			}
			const ok = Boolean(remote.hibernate?.());
			if (ok) {
				this.notifyBackendHibernate(remote.sessionResource ?? key);
			}
			return ok;
		}

		if (editor instanceof ChatEditorInput) {
			if (!editor.hasLiveModel() || (isGroupOnCurrentPage(group) && group.activeEditor === editor)) {
				return false;
			}
			const released = editor.releaseIdleModel();
			if (!released) {
				return false;
			}
			this.notifyBackendHibernate(editor.sessionResource);
			return true;
		}

		if (editor instanceof WebviewInput && key) {
			return this.hibernateWebviewToPageTab(group, editor, key, forceManual);
		}

		return false;
	}

	private async hibernateWebviewToPageTab(group: IEditorGroup, editor: WebviewInput, key: string, forceManual: boolean): Promise<boolean> {
		let sessionUri: URI;
		try {
			sessionUri = URI.parse(key);
		} catch {
			return false;
		}

		// Capture interaction baseline and sessionKey BEFORE any async metadata lookup or safety probe
		// so typing during metadata resolution OR webview rebinding always aborts/rolls back.
		const interactionBefore = getLastWebviewInteractionAt(editor);
		const initialSessionKey = sessionKey(editor);
		if (!initialSessionKey || initialSessionKey !== key) {
			return false;
		}

		const cached = this.sessions.getSessionMeta?.(sessionUri);
		const recovered = extractSessionRecoveryMetadata(editor, cached);
		let meta: (IAdeEngineSession & { readonly hibernated: true }) | undefined;
		if (recovered?.projectUri && recovered.engineId) {
			meta = {
				...cached,
				...recovered,
				resource: sessionUri,
				engineId: recovered.engineId,
				projectUri: recovered.projectUri,
				label: this.sessions.getSessionTitle?.(sessionUri) || editor.getName() || recovered.label || cached?.label || sessionUri.scheme,
				hibernated: true,
			};
		} else {
			const info = await this.commands.executeCommand<Partial<IAdeEngineSession> | undefined>('aexus.agentEngines.info', sessionUri).catch(() => undefined);
			const projectUri = recovered?.projectUri ?? (info?.projectUri ? URI.revive(info.projectUri) : undefined);
			if (!projectUri) {
				// Never swap a tab whose metadata cannot be safely restored.
				return false;
			}
			meta = {
				...info,
				...recovered,
				resource: sessionUri,
				engineId: recovered?.engineId || info?.engineId || sessionUri.scheme,
				projectUri,
				label: this.sessions.getSessionTitle?.(sessionUri) || editor.getName() || recovered?.label || info?.label || sessionUri.scheme,
				hibernated: true,
			};
		}

		const isStillSafeToCommit = (): boolean => {
			if (editor.isDisposed() || group.getIndexOfEditor(editor) < 0) {
				return false;
			}
			if (sessionKey(editor) !== initialSessionKey) {
				return false;
			}
			if ((isGroupOnCurrentPage(group) && group.activeEditor === editor) || editor.isDirty() || isNativeWebviewStreaming(editor)) {
				return false;
			}
			if (this.sessions.isSessionRunning?.(sessionUri)) {
				return false;
			}
			if (getLastWebviewInteractionAt(editor) !== interactionBefore) {
				return false;
			}
			if (this.isProtected(group, editor, Date.now(), forceManual)) {
				return false;
			}
			return true;
		};

		if (!isStillSafeToCommit()) {
			return false;
		}
		if (!(await this.checkWebviewEvictionSafety(group, editor))) {
			return false;
		}
		if (!isStillSafeToCommit()) {
			return false;
		}

		const index = group.getIndexOfEditor(editor);
		const pinned = group.isPinned(editor);
		const sticky = group.isSticky(editor);
		const wasActive = group.activeEditor === editor;
		const placeholder = this.instantiation.createInstance(AdePageTab, meta);
		await group.openEditor(placeholder, {
			index,
			pinned,
			sticky,
			inactive: true,
			preserveFocus: true,
			activation: EditorActivation.PRESERVE,
		});
		if (sticky) {
			group.stickEditor(placeholder);
		}

		// Atomic TOCTOU commit guard: re-verify AFTER opening placeholder and BEFORE closing original.
		if (!isStillSafeToCommit()) {
			await group.closeEditor(placeholder, { preserveFocus: true }).catch(() => undefined);
			return false;
		}

		this.hibernatingEditors.add(editor);
		let closed = false;
		try {
			closed = await group.closeEditor(editor, { preserveFocus: true });
		} finally {
			this.hibernatingEditors.delete(editor);
		}
		if (!closed) {
			// Roll back placeholder if closing failed.
			await group.closeEditor(placeholder, { preserveFocus: true }).catch(() => undefined);
			return false;
		}
		if (wasActive && !isGroupOnCurrentPage(group) && group.getIndexOfEditor(placeholder) >= 0) {
			await group.openEditor(placeholder, {
				pinned,
				sticky,
				preserveFocus: true,
				activation: EditorActivation.PRESERVE,
			});
		}
		this.notifyBackendHibernate(sessionUri);
		return true;
	}

	async runSweep(forceManual: boolean): Promise<number> {
		if (this._store.isDisposed) {
			return 0;
		}
		if (this.sweeping) {
			this.pendingResweep = true;
			return 0;
		}
		this.sweeping = true;
		let hibernatedCount = 0;
		try {
			const now = Date.now();
			const maxRemote = forceManual ? 0 : readBoundedPositiveInt(this.configuration, ADE_MEMORY_MAX_REMOTE_VIEWS_CONFIG_KEY, DEFAULT_MAX_RESIDENT_REMOTE_VIEWS);
			const maxWebview = forceManual ? 0 : readBoundedPositiveInt(this.configuration, ADE_MEMORY_MAX_WEBVIEWS_CONFIG_KEY, DEFAULT_MAX_RESIDENT_WEBVIEWS);
			const maxChat = forceManual ? 0 : readBoundedPositiveInt(this.configuration, ADE_MEMORY_MAX_CHAT_MODELS_CONFIG_KEY, DEFAULT_MAX_RESIDENT_CHAT_MODELS);
			const workingSetBudget = forceManual ? 0 : readBoundedPositiveFloat(this.configuration, ADE_MEMORY_WORKING_SET_BUDGET_CONFIG_KEY, DEFAULT_WORKING_SET_BUDGET);

			const byBucket: Record<CandidateBucket, IHibernationCandidate[]> = {
				remote: [],
				webview: [],
				extensionWebview: [],
				chat: [],
			};
			let protectedUnboundWebviews = 0;
			let totalBackgroundWeight = 0;

			// Track shared extension surfaces deduplicated by surfaceKey.
			const activeExtensionSurfaces = new Set<string>();
			const extensionSurfaceProtected = new Set<string>();
			const extensionSurfaceRepresentative = new Map<string, IHibernationCandidate>();
			const seenExtensionSurfaces = new Set<string>();

			// Track resident vs evictable counts per engine so budget eviction can cluster-reap fully cold engines.
			const totalByEngine = new Map<string, number>();
			const evictableByEngine = new Map<string, number>();
			const currentPageBackgroundEntries: Array<{ editor: EditorInput; lastActivityAt: number }> = [];

			// First pass: detect active-on-current-page and protected shared extension surfaces before accounting.
			for (const group of this.groups.groups) {
				const onCurrentPage = isGroupOnCurrentPage(group);
				for (const editor of group.editors) {
					if (editor instanceof AdeExtensionWebviewEditorInput && editor.hasLiveSurface()) {
						const surfaceKey = editor.getSurfaceKey();
						if ((onCurrentPage && group.activeEditor === editor) || editor.surface.hasOwner) {
							activeExtensionSurfaces.add(surfaceKey);
						}
						if (this.isProtected(group, editor, now, forceManual)) {
							extensionSurfaceProtected.add(surfaceKey);
						}
					}
				}
			}

			for (const group of this.groups.groups) {
				const hiddenPage = !isGroupOnCurrentPage(group);
				for (const editor of group.editors) {
					const isVisibleActive = !hiddenPage && group.activeEditor === editor;

					if (isLiveBrowserEditor(editor)) {
						if (!isVisibleActive) {
							totalBackgroundWeight += WEIGHT_SURFACE_VIEW;
						}
						continue;
					}

					const bucket = classifyResidentEditor(editor);
					if (!bucket) {
						continue;
					}

					const lastSeen = this.lastVisibleAt.get(editor) ?? 0;
					const lastActivityAt = Math.max(lastSeen, getLastWebviewInteractionAt(editor) ?? 0);
					const engineKey = engineKeyForEditor(editor);

					if (bucket === 'extensionWebview' && editor instanceof AdeExtensionWebviewEditorInput) {
						const surfaceKey = editor.getSurfaceKey();
						const firstForSurface = !seenExtensionSurfaces.has(surfaceKey);
						if (firstForSurface) {
							seenExtensionSurfaces.add(surfaceKey);
							totalByEngine.set(engineKey, (totalByEngine.get(engineKey) ?? 0) + 1);
							if (!activeExtensionSurfaces.has(surfaceKey)) {
								totalBackgroundWeight += WEIGHT_LOCAL_WEBVIEW;
							}
						}
						if (extensionSurfaceProtected.has(surfaceKey)) {
							continue;
						}
						const prevRep = extensionSurfaceRepresentative.get(surfaceKey);
						// Always fold hiddenPage across ALL siblings so any sibling on the current visible page
						// marks the shared surface as current-page, while keeping the most recent activity timestamp.
						if (!prevRep) {
							extensionSurfaceRepresentative.set(surfaceKey, {
								bucket,
								group,
								editor,
								hiddenPage,
								lastVisibleAt: lastSeen,
								lastActivityAt,
								weight: WEIGHT_LOCAL_WEBVIEW,
								engineKey,
								surfaceKey,
							});
						} else {
							const combinedHiddenPage = prevRep.hiddenPage && hiddenPage;
							extensionSurfaceRepresentative.set(
								surfaceKey,
								lastActivityAt > prevRep.lastActivityAt
									? {
										bucket,
										group,
										editor,
										hiddenPage: combinedHiddenPage,
										lastVisibleAt: lastSeen,
										lastActivityAt,
										weight: WEIGHT_LOCAL_WEBVIEW,
										engineKey,
										surfaceKey,
									}
									: {
										...prevRep,
										hiddenPage: combinedHiddenPage,
									},
							);
						}
						continue;
					}

					totalByEngine.set(engineKey, (totalByEngine.get(engineKey) ?? 0) + 1);
					const weight = bucketWeight(bucket);
					if (!isVisibleActive) {
						totalBackgroundWeight += weight;
						if (!hiddenPage) {
							currentPageBackgroundEntries.push({ editor, lastActivityAt });
						}
					}

					if (this.isProtected(group, editor, now, forceManual)) {
						if (bucket === 'webview' && editor instanceof WebviewInput && editor.viewType === CODEX_EDITOR_VIEW_TYPE && !sessionKey(editor)) {
							protectedUnboundWebviews++;
						}
						continue;
					}
					evictableByEngine.set(engineKey, (evictableByEngine.get(engineKey) ?? 0) + 1);
					byBucket[bucket].push({
						bucket,
						group,
						editor,
						hiddenPage,
						lastVisibleAt: lastSeen,
						lastActivityAt,
						weight,
						engineKey,
					});
				}
			}

			for (const rep of extensionSurfaceRepresentative.values()) {
				evictableByEngine.set(rep.engineKey, (evictableByEngine.get(rep.engineKey) ?? 0) + 1);
				byBucket.extensionWebview.push(rep);
				if (!rep.hiddenPage) {
					currentPageBackgroundEntries.push({ editor: rep.editor, lastActivityAt: rep.lastActivityAt });
				}
			}

			if (hasRegisteredLiveWorkView()) {
				totalBackgroundWeight += WEIGHT_SURFACE_VIEW;
			}
			if (hasRegisteredLiveExploreView()) {
				totalBackgroundWeight += WEIGHT_SURFACE_VIEW;
			}

			// Identify the 3 most recently used current-Page background tabs (protected from global budget trim).
			currentPageBackgroundEntries.sort((a, b) => b.lastActivityAt - a.lastActivityAt);
			const recentCurrentPageEditors = new Set<EditorInput>(
				currentPageBackgroundEntries.slice(0, RECENT_CURRENT_PAGE_PROTECT_COUNT).map(e => e.editor),
			);

			// 2-tier LRU order: Tier 1 hidden pages oldest-first, Tier 2 current-page inactive oldest-first.
			const sortCandidates = (list: IHibernationCandidate[]) => list.sort((a, b) =>
				Number(b.hiddenPage) - Number(a.hiddenPage)
				|| a.lastActivityAt - b.lastActivityAt
			);
			sortCandidates(byBucket.remote);
			sortCandidates(byBucket.webview);
			sortCandidates(byBucket.extensionWebview);
			sortCandidates(byBucket.chat);

			// Phase 0: Flush zero-UX-cost pools (warm remote pool, browser hot pool, cold inactive mode views) first.
			if (forceManual || totalBackgroundWeight > workingSetBudget || byBucket.remote.length > maxRemote) {
				await flushZeroUxCostPools(this.getInactiveViewSafetyChecker());
			}

			// Execute sequentially and deduct weight/counts ONLY when hibernation actually succeeds,
			// so a 'busy'/'unknown' probe rejection cleanly continues to the next eligible candidate.
			let remainingBackgroundWeight = totalBackgroundWeight;
			const attemptedCandidates = new Set<IHibernationCandidate>();

			const tryEvictCandidate = async (item: IHibernationCandidate): Promise<boolean> => {
				if (this._store.isDisposed || attemptedCandidates.has(item)) {
					return false;
				}
				attemptedCandidates.add(item);
				const ok = await this.hibernateCandidate(item, forceManual);
				if (ok) {
					hibernatedCount++;
					remainingBackgroundWeight = Math.max(0, remainingBackgroundWeight - item.weight);
				}
				return ok;
			};

			// Phase 1: Per-bucket caps & stale hidden-page idle eviction (preserving warm UX contracts).
			const executeBucket = async (list: IHibernationCandidate[], limit: number, evictIdleHidden: boolean, extraResidentCount = 0) => {
				let remaining = list.length + extraResidentCount;
				for (const item of list) {
					if (this._store.isDisposed) {
						break;
					}
					const overCap = remaining > limit;
					const staleHidden = evictIdleHidden && remaining > 1 && item.hiddenPage && (Date.now() - item.lastActivityAt >= HIDDEN_PAGE_IDLE_EVICT_MS);
					if (!forceManual && !overCap && !staleHidden) {
						continue;
					}
					if (await tryEvictCandidate(item)) {
						remaining--;
					}
				}
			};

			await executeBucket(byBucket.remote, maxRemote, true);
			await executeBucket(byBucket.webview, maxWebview, true, protectedUnboundWebviews);
			await executeBucket(byBucket.extensionWebview, DEFAULT_MAX_RESIDENT_EXTENSION_WEBVIEWS, true);
			await executeBucket(byBucket.chat, maxChat, true);

			// Phase 2: Global weighted working-set budget enforcement (W_bg).
			// Priority: cold hidden-Page sessions first (preferring engines where ALL instances are cold so
			// their shared OOPIF can exit), then older current-Page background tabs (>= 5m idle, never recent 3).
			if (!forceManual && remainingBackgroundWeight > workingSetBudget) {
				const isEngineFullyCold = (engineKey: string): boolean => {
					const total = totalByEngine.get(engineKey) ?? 0;
					return total > 0 && (evictableByEngine.get(engineKey) ?? 0) >= total;
				};
				const budgetCandidates = [
					...byBucket.remote,
					...byBucket.webview,
					...byBucket.extensionWebview,
					...byBucket.chat,
				].filter(item => !attemptedCandidates.has(item));

				budgetCandidates.sort((a, b) =>
					Number(b.hiddenPage) - Number(a.hiddenPage)
					|| (a.hiddenPage && b.hiddenPage ? Number(isEngineFullyCold(b.engineKey)) - Number(isEngineFullyCold(a.engineKey)) : 0)
					|| a.lastActivityAt - b.lastActivityAt
				);

				for (const item of budgetCandidates) {
					if (this._store.isDisposed || remainingBackgroundWeight <= workingSetBudget) {
						break;
					}
					if (!item.hiddenPage) {
						if (recentCurrentPageEditors.has(item.editor) || (Date.now() - item.lastActivityAt) < ACTIVE_PAGE_IDLE_EVICT_MS) {
							continue;
						}
					}
					await tryEvictCandidate(item);
				}
			}

			if (forceManual) {
				hibernatedCount += hibernateRegisteredWorkViews();
				hibernatedCount += hibernateRegisteredExploreViews();
			}
		} finally {
			this.sweeping = false;
			if (this.pendingResweep && !this._store.isDisposed) {
				this.pendingResweep = false;
				this.sweepScheduler.schedule();
			}
		}
		return hibernatedCount;
	}
}

registerAction2(class HibernateInactiveTabsAction extends Action2 {
	constructor() {
		super({
			id: ADE_HIBERNATE_INACTIVE_TABS_COMMAND_ID,
			title: localize2('adeHibernateInactiveTabsTitle', "Hibernate Inactive Tabs"),
			category: localize2('adeCategory', "Aexus ADE"),
			f1: true,
		});
	}

	async run(accessor: ServicesAccessor): Promise<number> {
		const notifications = accessor.get(INotificationService);
		const poolFlushed = await flushZeroUxCostPools(activeHibernationInstance?.getInactiveViewSafetyChecker());
		const count = (await activeHibernationInstance?.runSweep(true)) ?? 0;
		const total = count + poolFlushed;
		notifications.status(total > 0
			? adeBi(
				localize('adeHibernatedTabsCount', "Hibernated {0} inactive session tab(s) to free memory.", total),
				`已休眠 ${total} 个后台会话标签以释放内存。`,
			)
			: adeBi(
				localize('adeHibernatedTabsNone', "No eligible inactive session tabs to hibernate."),
				'没有可休眠的后台会话标签。',
			),
		);
		return total;
	}
});
