/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { IntervalTimer, RunOnceScheduler } from '../../../../base/common/async.js';
import { Disposable, DisposableStore, IDisposable, toDisposable } from '../../../../base/common/lifecycle.js';
import { Schemas } from '../../../../base/common/network.js';
import { URI } from '../../../../base/common/uri.js';
import { localize, localize2 } from '../../../../nls.js';
import { Action2, registerAction2 } from '../../../../platform/actions/common/actions.js';
import { ICommandService } from '../../../../platform/commands/common/commands.js';
import { IConfigurationService } from '../../../../platform/configuration/common/configuration.js';
import { EditorActivation } from '../../../../platform/editor/common/editor.js';
import { IInstantiationService, ServicesAccessor } from '../../../../platform/instantiation/common/instantiation.js';
import { INotificationService } from '../../../../platform/notification/common/notification.js';
import { IWorkbenchContribution } from '../../../common/contributions.js';
import { GroupModelChangeKind } from '../../../common/editor.js';
import { EditorInput } from '../../../common/editor/editorInput.js';
import { IEditorGroup, IEditorGroupsService } from '../../../services/editor/common/editorGroupsService.js';
import { IEditorService } from '../../../services/editor/common/editorService.js';
import { IChatWidgetService } from '../../chat/browser/chat.js';
import { ChatEditorInput } from '../../chat/browser/widgetHosts/editor/chatEditorInput.js';
import { IChatService } from '../../chat/common/chatService/chatService.js';
import { WebviewInput } from '../../webviewPanel/browser/webviewEditorInput.js';
import { adeBi } from '../common/adeLocalization.js';
import { CODEX_EDITOR_VIEW_TYPE, isNativeWebviewStreaming } from './adeNativeSessionBinder.js';
import { AdePageTab } from './adePageTab.js';
import { AdeExtensionWebviewEditorInput } from './adeSessionEditor.js';
import { IAdeEngineSession, IAdeSessionsService, isGroupOnCurrentPage, sessionKey } from './adeSessionsService.js';

export const ADE_HIBERNATE_INACTIVE_TABS_COMMAND_ID = 'workbench.action.ade.hibernateInactiveTabs';

export const ADE_MEMORY_MAX_REMOTE_VIEWS_CONFIG_KEY = 'aexus.ade.memory.maxResidentRemoteViews';
export const ADE_MEMORY_MAX_WEBVIEWS_CONFIG_KEY = 'aexus.ade.memory.maxResidentWebviews';
export const ADE_MEMORY_MAX_CHAT_MODELS_CONFIG_KEY = 'aexus.ade.memory.maxResidentChatModels';

export const DEFAULT_MAX_RESIDENT_REMOTE_VIEWS = 2;
export const DEFAULT_MAX_RESIDENT_WEBVIEWS = 5;
export const DEFAULT_MAX_RESIDENT_EXTENSION_WEBVIEWS = 4;
export const DEFAULT_MAX_RESIDENT_CHAT_MODELS = 6;

export const MRU_GRACE_PERIOD_MS = 180_000;
export const ACTIVE_PAGE_IDLE_EVICT_MS = 5 * 60_000;
export const HIDDEN_PAGE_IDLE_EVICT_MS = 10 * 60_000;
const SWEEP_DEBOUNCE_MS = 2_000;
const PERIODIC_SWEEP_INTERVAL_MS = 60_000;

interface IHibernatableRemoteEditor extends EditorInput {
	readonly request?: URI;
	readonly sessionResource?: URI;
	readonly hasLiveView?: boolean;
	hibernate?(): boolean;
}

type WarmRemoteViewEvictor = () => number;
const warmRemoteViewEvictors = new Set<WarmRemoteViewEvictor>();

export function registerWarmRemoteViewEvictor(evictor: WarmRemoteViewEvictor): IDisposable {
	warmRemoteViewEvictors.add(evictor);
	return toDisposable(() => warmRemoteViewEvictors.delete(evictor));
}

function evictParkedWarmRemoteViews(): number {
	let evicted = 0;
	for (const fn of warmRemoteViewEvictors) {
		try { evicted += fn(); } catch { /* ignore */ }
	}
	return evicted;
}

type CandidateBucket = 'remote' | 'webview' | 'extensionWebview' | 'chat';

interface IHibernationCandidate {
	readonly bucket: CandidateBucket;
	readonly group: IEditorGroup;
	readonly editor: EditorInput;
	readonly hiddenPage: boolean;
	readonly lastVisibleAt: number;
}

let activeHibernationInstance: AdeSessionHibernationService | undefined;

function readBoundedPositiveInt(config: IConfigurationService, key: string, fallback: number, min = 0, max = 32): number {
	const raw = config.getValue<unknown>(key);
	if (typeof raw === 'number' && Number.isFinite(raw)) {
		return Math.max(min, Math.min(max, Math.floor(raw)));
	}
	return fallback;
}

export class AdeSessionHibernationService extends Disposable implements IWorkbenchContribution {
	static readonly ID = 'workbench.contrib.adeSessionHibernation';

	private readonly lastVisibleAt = new WeakMap<EditorInput, number>();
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
				this.notifyClosedIfUnreferenced(e.editor);
			}
		}));
		store.add(group.onWillDispose(() => {
			this.watchedGroups.delete(group.id);
			store.dispose();
		}));
	}

	private recordVisibleEditors(): void {
		const now = Date.now();
		for (const group of this.groups.groups) {
			if (!isGroupOnCurrentPage(group)) {
				continue;
			}
			const active = group.activeEditor;
			if (active) {
				this.lastVisibleAt.set(active, now);
			}
		}
		// Seed initial timestamp for any previously unseen inactive tabs so LRU ordering stays deterministic.
		for (const group of this.groups.groups) {
			for (const editor of group.editors) {
				if (!this.lastVisibleAt.has(editor)) {
					this.lastVisibleAt.set(editor, now - MRU_GRACE_PERIOD_MS);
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

	private notifyClosedIfUnreferenced(closedEditor: EditorInput): void {
		if (closedEditor instanceof AdePageTab || this.hibernatingEditors.has(closedEditor)) {
			return;
		}
		const key = sessionKey(closedEditor);
		if (!key) {
			return;
		}
		for (const group of this.groups.groups) {
			for (const editor of group.editors) {
				if (editor !== closedEditor && !(editor instanceof AdePageTab) && sessionKey(editor) === key) {
					return;
				}
			}
		}
		this.notifyBackendHibernate(key);
	}

	private classifyResidentBucket(editor: EditorInput): CandidateBucket | undefined {
		if (editor.isDisposed() || editor instanceof AdePageTab) {
			return undefined;
		}
		if (editor.typeId === 'workbench.input.adeRemote') {
			const remote = editor as IHibernatableRemoteEditor;
			return remote.hasLiveView ? 'remote' : undefined;
		}
		if (editor instanceof AdeExtensionWebviewEditorInput) {
			return editor.hasLiveOverlay ? 'extensionWebview' : undefined;
		}
		if (editor instanceof ChatEditorInput) {
			return editor.hasResolvedModel ? 'chat' : undefined;
		}
		if (editor instanceof WebviewInput) {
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

		// Invariant 2 & 3 per editor type (streaming / unsent draft / unbound blank tab).
		if (editor instanceof ChatEditorInput) {
			if (!editor.sessionResource || group.activeEditor === editor) {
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
			const lastSeen = this.lastVisibleAt.get(editor) ?? 0;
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

	private async hibernateCandidate(candidate: IHibernationCandidate): Promise<boolean> {
		const { group, editor } = candidate;
		if (editor.isDisposed() || group.getIndexOfEditor(editor) < 0) {
			return false;
		}
		// Re-check visibility & running invariants right before executing async hibernation.
		if (isGroupOnCurrentPage(group) && group.activeEditor === editor) {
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
			const ok = editor.hibernate();
			if (ok) {
				this.notifyBackendHibernate(editor.sessionResource ?? key);
			}
			return ok;
		}

		if (editor.typeId === 'workbench.input.adeRemote') {
			const remote = editor as IHibernatableRemoteEditor;
			const ok = Boolean(remote.hibernate?.());
			if (ok) {
				this.notifyBackendHibernate(remote.sessionResource ?? key);
			}
			return ok;
		}

		if (editor instanceof ChatEditorInput) {
			if (!editor.hasResolvedModel || group.activeEditor === editor) {
				return false;
			}
			editor.releaseModel();
			this.notifyBackendHibernate(editor.sessionResource);
			return true;
		}

		if (editor instanceof WebviewInput && key) {
			return this.hibernateWebviewToPageTab(group, editor, key);
		}

		return false;
	}

	private async hibernateWebviewToPageTab(group: IEditorGroup, editor: WebviewInput, key: string): Promise<boolean> {
		let sessionUri: URI;
		try {
			sessionUri = URI.parse(key);
		} catch {
			return false;
		}
		const cached = this.sessions.getSessionMeta?.(sessionUri);
		let meta: (IAdeEngineSession & { readonly hibernated: true }) | undefined;
		if (cached && cached.projectUri && cached.engineId) {
			meta = {
				...cached,
				label: this.sessions.getSessionTitle?.(sessionUri) || editor.getName() || cached.label,
				hibernated: true,
			};
		} else {
			const info = await this.commands.executeCommand<Partial<IAdeEngineSession> | undefined>('aexus.agentEngines.info', sessionUri).catch(() => undefined);
			if (!info || !info.projectUri) {
				// Never swap a tab whose metadata cannot be safely restored.
				return false;
			}
			meta = {
				...info,
				resource: sessionUri,
				engineId: info.engineId || sessionUri.scheme,
				projectUri: URI.revive(info.projectUri) ?? URI.from({ scheme: Schemas.file, path: '/' }),
				label: this.sessions.getSessionTitle?.(sessionUri) || editor.getName() || info.label || sessionUri.scheme,
				hibernated: true,
			};
		}

		// Re-verify invariants after async info lookup.
		if (editor.isDisposed() || group.getIndexOfEditor(editor) < 0) {
			return false;
		}
		if ((isGroupOnCurrentPage(group) && group.activeEditor === editor) || editor.isDirty() || isNativeWebviewStreaming(editor)) {
			return false;
		}
		if (this.sessions.isSessionRunning?.(sessionUri)) {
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

			const byBucket: Record<CandidateBucket, IHibernationCandidate[]> = {
				remote: [],
				webview: [],
				extensionWebview: [],
				chat: [],
			};
			let protectedUnboundWebviews = 0;

			for (const group of this.groups.groups) {
				const hiddenPage = !isGroupOnCurrentPage(group);
				for (const editor of group.editors) {
					const bucket = this.classifyResidentBucket(editor);
					if (!bucket) {
						continue;
					}
					if (this.isProtected(group, editor, now, forceManual)) {
						if (bucket === 'webview' && editor instanceof WebviewInput && editor.viewType === CODEX_EDITOR_VIEW_TYPE && !sessionKey(editor)) {
							protectedUnboundWebviews++;
						}
						continue;
					}
					byBucket[bucket].push({
						bucket,
						group,
						editor,
						hiddenPage,
						lastVisibleAt: this.lastVisibleAt.get(editor) ?? 0,
					});
				}
			}

			// 2-tier LRU order: Tier 1 hidden pages oldest-first, Tier 2 current-page inactive oldest-first.
			const sortCandidates = (list: IHibernationCandidate[]) => list.sort((a, b) =>
				Number(b.hiddenPage) - Number(a.hiddenPage)
				|| a.lastVisibleAt - b.lastVisibleAt
			);
			sortCandidates(byBucket.remote);
			sortCandidates(byBucket.webview);
			sortCandidates(byBucket.extensionWebview);
			sortCandidates(byBucket.chat);

			const toEvict: IHibernationCandidate[] = [];

			// Always evict parked closed remote warm pool before evicting live open remote tabs.
			if (forceManual || byBucket.remote.length > maxRemote) {
				evictParkedWarmRemoteViews();
			}

			const selectForBucket = (list: IHibernationCandidate[], limit: number, evictIdleHidden: boolean, extraResidentCount = 0) => {
				let remaining = list.length + extraResidentCount;
				for (const item of list) {
					const overCap = remaining > limit;
					const staleHidden = evictIdleHidden && remaining > 1 && item.hiddenPage && (now - item.lastVisibleAt >= HIDDEN_PAGE_IDLE_EVICT_MS);
					if (forceManual || overCap || staleHidden) {
						toEvict.push(item);
						remaining--;
					}
				}
			};

			selectForBucket(byBucket.remote, maxRemote, true);
			selectForBucket(byBucket.webview, maxWebview, true, protectedUnboundWebviews);
			selectForBucket(byBucket.extensionWebview, DEFAULT_MAX_RESIDENT_EXTENSION_WEBVIEWS, true);
			selectForBucket(byBucket.chat, maxChat, false);

			for (const candidate of toEvict) {
				if (this._store.isDisposed) {
					break;
				}
				if (await this.hibernateCandidate(candidate)) {
					hibernatedCount++;
				}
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
		const warmEvicted = evictParkedWarmRemoteViews();
		const count = (await activeHibernationInstance?.runSweep(true)) ?? 0;
		const total = count + warmEvicted;
		notifications.status(total > 0
			? adeBi(
				localize('adeHibernatedTabsCount', "Hibernated {0} inactive session tab(s) to free memory.", total),
				`已休眠 ${total} 个后台会话标签以释放内存。`,
			)
			: adeBi(
				localize('adeHibernatedTabsNone', "No eligible inactive session tabs to hibernate."),
				'没有可休眠的闲置后台标签。',
			), { hideAfter: 3000 });
		return total;
	}
});
