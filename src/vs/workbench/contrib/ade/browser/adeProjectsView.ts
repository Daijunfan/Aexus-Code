/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import './media/adeSidebarDeck.css';
import { asCSSUrl } from '../../../../base/browser/cssValue.js';
import { DataTransfers, IDragAndDropData } from '../../../../base/browser/dnd.js';
import { $, addDisposableListener, append, EventHelper, EventType, getWindow, isEditableElement, isHTMLElement } from '../../../../base/browser/dom.js';
import { IAnchor } from '../../../../base/browser/ui/contextview/contextview.js';
import { ListDragOverEffectPosition, ListDragOverEffectType } from '../../../../base/browser/ui/list/list.js';
import { ElementsDragAndDropData, ListViewTargetSector, NativeDragAndDropData } from '../../../../base/browser/ui/list/listView.js';
import { VSBuffer } from '../../../../base/common/buffer.js';
import { RenderIndentGuides } from '../../../../base/browser/ui/tree/abstractTree.js';
import { IObjectTreeElement, ITreeContextMenuEvent, ITreeDragAndDrop, ITreeDragOverReaction, ITreeNode, ITreeRenderer, TreeDragOverBubble } from '../../../../base/browser/ui/tree/tree.js';
import { IAction, Separator, toAction } from '../../../../base/common/actions.js';
import { IntervalTimer, RunOnceScheduler } from '../../../../base/common/async.js';
import { Codicon } from '../../../../base/common/codicons.js';
import { Event } from '../../../../base/common/event.js';
import { FuzzyScore } from '../../../../base/common/filters.js';
import { IDisposable } from '../../../../base/common/lifecycle.js';
import { Schemas } from '../../../../base/common/network.js';
import { isMacintosh, isWindows } from '../../../../base/common/platform.js';
import { basename, joinPath, removeTrailingPathSeparator } from '../../../../base/common/resources.js';
import { ThemeIcon } from '../../../../base/common/themables.js';
import { URI } from '../../../../base/common/uri.js';
import { localize } from '../../../../nls.js';
import {
	formatProjectDisplayPath,
	IAdeCloudHost,
	IAdeCloudHostBackendService,
	isCloudProjectUri,
} from '../../../../platform/ade/common/adeCloudHosts.js';
import { Action2, MenuId, registerAction2 } from '../../../../platform/actions/common/actions.js';
import { CommandsRegistry, ICommandService } from '../../../../platform/commands/common/commands.js';
import { IConfigurationService } from '../../../../platform/configuration/common/configuration.js';
import { ContextKeyExpr, IContextKeyService } from '../../../../platform/contextkey/common/contextkey.js';
import { IContextMenuService } from '../../../../platform/contextview/browser/contextView.js';
import { IDialogService } from '../../../../platform/dialogs/common/dialogs.js';
import { CodeDataTransfers, containsDragType, extractEditorsDropData, getPathForFile } from '../../../../platform/dnd/browser/dnd.js';
import { IFileService } from '../../../../platform/files/common/files.js';
import { IHoverService } from '../../../../platform/hover/browser/hover.js';
import { IInstantiationService, ServiceIdentifier, ServicesAccessor } from '../../../../platform/instantiation/common/instantiation.js';
import { IKeybindingService } from '../../../../platform/keybinding/common/keybinding.js';
import { WorkbenchObjectTree } from '../../../../platform/list/browser/listService.js';
import { INotificationService } from '../../../../platform/notification/common/notification.js';
import { IOpenerService } from '../../../../platform/opener/common/opener.js';
import { IQuickInputService, IQuickPickItem } from '../../../../platform/quickinput/common/quickInput.js';
import { IStorageService, StorageScope } from '../../../../platform/storage/common/storage.js';
import { IThemeService } from '../../../../platform/theme/common/themeService.js';
import { IUriIdentityService } from '../../../../platform/uriIdentity/common/uriIdentity.js';
import { IViewPaneOptions, ViewPane } from '../../../browser/parts/views/viewPane.js';
import { IViewDescriptorService } from '../../../common/views.js';
import { IEditorService } from '../../../services/editor/common/editorService.js';
import { IViewsService } from '../../../services/views/common/viewsService.js';
import {
	ADE_ADD_CLOUD_PROJECT_COMMAND_ID,
	ADE_ADD_PROJECT_FOLDER_COMMAND_ID,
	ADE_CLOUD_HOSTS_MANAGE_COMMAND_ID,
	ADE_DELETE_PROJECT_COMMAND_ID,
	ADE_IMPORT_VSCODE_CLOUD_HOSTS_COMMAND_ID,
	ADE_PROJECTS_VIEW_ID,
	ADE_REMOVE_PROJECT_COMMAND_ID,
	ADE_RENAME_PROJECT_COMMAND_ID,
	IAdeEditorService,
	IAdeProject,
	IAdeProjectsService,
} from '../common/ade.js';
import { adeBi, onDidChangeAdeLocale } from '../common/adeLocalization.js';
import { pickCloudHostProjectFolder, pickProjectFoldersWithCloudOption } from './adeCloudHostFileSystemProvider.js';
import { deleteProjectsWithModePrompt, removeProjectsSynchronized } from './adeProjectManagement.js';
import { PROJECT_ROW_HEIGHT, ProjectIcons, projectIconActions } from './adeProjectIcon.js';
import { AdeProjectTagFilterActiveContext, createProjectTagFilterBanner, IAdeProjectTagsService, IProjectTagFilterBannerHandle, openProjectTagPickerPopover, renderProjectTagsStrip, showProjectTagFilterMenu } from './adeProjectTags.js';
import { IProjectNavigationService } from '../../files/browser/projectNavigationService.js';
import { asAdeProjectsSelectionRouting } from './adeProjectsService.js';
import { agentPickerIcon, formatCompactRelativeTime, sessionPickTime } from './adeSessionPick.js';
import { nativeSessionResource } from './adeNativeEditor.js';
import { IAdeEngineSession, IAdeSessionsService, openAgentSessionInEditor } from './adeSessionsService.js';
import { ChatEditorInput } from '../../chat/browser/widgetHosts/editor/chatEditorInput.js';
import { ADE_SESSION_TREE_KEY, AdeSessionSelection, AdeSessionTree, type SessionNode } from './adeSessionTree.js';
import { bindSessionDrag } from './sessionDrag.js';
import { renderAdeLlmIcon, resolveAdeLlmProvider } from '../../../browser/adeLlmIcon.js';

export type AdeTreeItem =
	| { readonly kind: 'folder'; readonly folder: IAdeProject }
	| { readonly kind: 'session'; readonly session: IAdeEngineSession; readonly folder: IAdeProject };

function tryGetService<T>(accessor: ServicesAccessor, id: ServiceIdentifier<T>): T | undefined {
	try {
		return accessor.get(id);
	} catch {
		return undefined;
	}
}

export class AdeProjectsDragAndDrop implements ITreeDragAndDrop<AdeTreeItem> {
	constructor(
		private readonly projects: IAdeProjectsService,
		private readonly uriIdentity: IUriIdentityService,
		private readonly onExternalFileDrop?: (targetDir: URI, diskUris: readonly URI[], virtualFiles: readonly File[]) => Promise<void>,
		private readonly projectTags?: IAdeProjectTagsService,
	) { }

	private canReorderFolders(): boolean {
		return !this.projects.focusedProject && !this.projectTags?.activeFilterTagId;
	}

	getDragURI(item: AdeTreeItem): string | null {
		if (item.kind === 'folder') {
			return this.canReorderFolders() ? item.folder.uri.toString() : null;
		}
		return null;
	}

	getDragLabel(items: AdeTreeItem[]): string | undefined {
		const first = items[0];
		if (!first) {
			return undefined;
		}
		if (first.kind === 'folder') {
			return first.folder.name;
		}
		return first.session.label;
	}

	private getDraggedItem(data: IDragAndDropData): AdeTreeItem | undefined {
		if (!(data instanceof ElementsDragAndDropData) || data.elements.length !== 1) {
			return undefined;
		}
		return data.elements[0] as AdeTreeItem;
	}

	private getExternalDropDirectory(target: AdeTreeItem | undefined): URI | undefined {
		if (!target) {
			return undefined;
		}
		return target.folder.uri;
	}

	onDragOver(data: IDragAndDropData, target: AdeTreeItem | undefined, _targetIndex: number | undefined, sector: ListViewTargetSector | undefined, originalEvent?: DragEvent): boolean | ITreeDragOverReaction {
		if (data instanceof NativeDragAndDropData) {
			if (!this.onExternalFileDrop || !this.getExternalDropDirectory(target)) {
				return false;
			}
			if (originalEvent && !containsDragType(originalEvent, DataTransfers.FILES, CodeDataTransfers.FILES, DataTransfers.RESOURCES)) {
				return false;
			}
			return {
				accept: true,
				bubble: TreeDragOverBubble.Down,
				autoExpand: false,
				effect: {
					type: ListDragOverEffectType.Copy,
					position: ListDragOverEffectPosition.Over,
				},
			};
		}

		const dragged = this.getDraggedItem(data);
		if (!dragged) {
			return false;
		}

		if (dragged.kind === 'folder') {
			if (!this.canReorderFolders()) {
				return false;
			}
			if (target && (target.kind !== 'folder' || this.uriIdentity.extUri.isEqual(target.folder.uri, dragged.folder.uri))) {
				return false;
			}
			const after = !target || sector === ListViewTargetSector.CENTER_BOTTOM || sector === ListViewTargetSector.BOTTOM;
			return {
				accept: true,
				bubble: TreeDragOverBubble.Down,
				effect: {
					type: ListDragOverEffectType.Move,
					position: after ? ListDragOverEffectPosition.After : ListDragOverEffectPosition.Before,
				},
			};
		}

		return false;
	}

	drop(data: IDragAndDropData, target: AdeTreeItem | undefined, _targetIndex: number | undefined, sector: ListViewTargetSector | undefined, originalEvent?: DragEvent): void {
		if (data instanceof NativeDragAndDropData) {
			const targetDir = this.getExternalDropDirectory(target);
			if (!this.onExternalFileDrop || !targetDir || !originalEvent) {
				return;
			}
			const diskUris = extractEditorsDropData(originalEvent)
				.map(entry => entry.resource)
				.filter((uri): uri is URI => Boolean(uri));
			const rawFiles = originalEvent.dataTransfer?.files ? Array.from(originalEvent.dataTransfer.files) : [];
			const virtualFiles = rawFiles.filter(file => !getPathForFile(file));
			if (diskUris.length > 0 || virtualFiles.length > 0) {
				void this.onExternalFileDrop(targetDir, diskUris, virtualFiles);
			}
			return;
		}

		const dragged = this.getDraggedItem(data);
		if (!dragged) {
			return;
		}
		if (dragged.kind === 'folder') {
			if (!this.canReorderFolders()) {
				return;
			}
			const after = !target || sector === ListViewTargetSector.CENTER_BOTTOM || sector === ListViewTargetSector.BOTTOM;
			this.projects.moveProjectFolder(dragged.folder.uri, target?.kind === 'folder' ? target.folder.uri : undefined, after);
		}
	}

	dispose(): void { }
}

function adeTreeItemRenameKey(item: AdeTreeItem): string {
	return item.kind === 'folder' ? `folder:${item.folder.uri.toString()}` : `session:${item.session.resource.toString()}`;
}

class ProjectTreeRenderer implements ITreeRenderer<AdeTreeItem, FuzzyScore, HTMLElement> {
	readonly templateId = 'ade-project-item';

	constructor(
		private readonly icons: ProjectIcons,
		private readonly engineIcon: (id: string) => URI | ThemeIcon | undefined,
		private readonly isActive: (session: IAdeEngineSession) => boolean,
		private readonly rename: (session: IAdeEngineSession) => void,
		private readonly open: (session: IAdeEngineSession) => void,
		private readonly more: (item: AdeTreeItem, anchor: HTMLElement) => void,
		private readonly getRenamingKey: () => string | undefined,
		private readonly onCommitRename: (item: AdeTreeItem, nextName: string) => void,
		private readonly onCancelRename: () => void,
		private readonly projectTags?: IAdeProjectTagsService,
	) { }

	private readonly tagStripDisposables = new WeakMap<HTMLElement, IDisposable>();

	renderTemplate(container: HTMLElement) {
		return append(container, $('.ade-tree-row'));
	}

	renderElement({ element: item }: ITreeNode<AdeTreeItem, FuzzyScore>, _index: number, row: HTMLElement): void {
		this.tagStripDisposables.get(row)?.dispose();
		this.tagStripDisposables.delete(row);
		const { folder } = item;
		const session = item.kind === 'session' ? item.session : undefined;
		const label = session?.label ?? folder.name;
		const itemRenameKey = adeTreeItemRenameKey(item);
		const isRenaming = this.getRenamingKey() === itemRenameKey;
		row.replaceChildren();
		row.className = 'ade-tree-row ' + (session ? 'ade-project-session' : 'ade-folder-row');
		row.classList.toggle('is-current', !!session && this.isActive(session));
		row.classList.toggle('is-renaming', isRenaming);
		if (session) {
			delete row.dataset.folderUri;
			row.dataset.sessionKey = session.resource.toString();
			const icon = append(row, $('span.ade-project-session-engine', { 'aria-hidden': 'true' }));
			const engine = this.engineIcon(session.engineId);
			if (URI.isUri(engine)) {
				icon.style.backgroundImage = asCSSUrl(engine);
			} else {
				renderAdeLlmIcon(icon, resolveAdeLlmProvider(undefined, session.engineId), {
					baseClass: 'ade-project-session-engine', prefix: 'ade-llm',
				});
			}
			row.title = label + '\n' + session.engineId.replace(/^aexus-/, '') + ' · ' + formatProjectDisplayPath(folder.uri)
				+ '\n' + adeBi('Double-click to open · Right-click for actions', '双击打开 · 右键管理会话')
				+ (session.updated ? '\n' + new Date(session.updated).toLocaleString() : '');
		} else {
			delete row.dataset.sessionKey;
			row.dataset.folderUri = folder.uri.toString();
			append(row, this.icons.create(folder.uri));
			row.title = label + '\n' + formatProjectDisplayPath(folder.uri);
		}

		if (isRenaming) {
			const input = append(row, $('input.ade-tree-rename-input', {
				type: 'text',
				value: label,
				'aria-label': session ? adeBi('Rename session', '重命名会话') : adeBi('Rename project', '重命名项目'),
			})) as HTMLInputElement;
			let finished = false;
			let readyForBlur = false;
			const commit = () => {
				if (finished) { return; }
				finished = true;
				this.onCommitRename(item, input.value);
			};
			const cancel = () => {
				if (finished) { return; }
				finished = true;
				this.onCancelRename();
			};
			input.onmousedown = e => e.stopPropagation();
			input.onclick = e => e.stopPropagation();
			input.ondblclick = e => e.stopPropagation();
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
					if (input.value.trim() === label) { cancel(); }
					else { commit(); }
				});
			};
			const win = getWindow(row);
			win.requestAnimationFrame(() => {
				if (finished || !input.isConnected || this.getRenamingKey() !== itemRenameKey) { return; }
				input.focus({ preventScroll: true });
				input.select();
				readyForBlur = true;
			});
			return;
		}

		append(row, $(session ? 'span.ade-project-session-name' : 'span.ade-tree-label-host', {}, label));
		if (!session && this.projectTags) {
			this.tagStripDisposables.set(row, renderProjectTagsStrip(row, folder.uri, this.projectTags));
		}

		const actions = append(row, $('.ade-row-actions'));
		const action = (selector: string, title: string, run: (anchor: HTMLElement) => void) => {
			const btn = append(actions, $(selector, { type: 'button', title, 'aria-label': title, tabIndex: 0 }));
			btn.onmousedown = e => e.stopPropagation();
			btn.onkeydown = e => { if (e.key === 'Enter' || e.key === ' ') { e.stopPropagation(); } };
			btn.onclick = e => { EventHelper.stop(e, true); run(btn); };
			return btn;
		};
		if (session) {
			if (session.updated) {
				append(actions, $('time.ade-session-age', { 'data-updated': session.updated }, formatCompactRelativeTime(session.updated)));
			}
			action('button.ade-icon-button.ade-rename-session.codicon.codicon-edit', adeBi('Rename session', '重命名会话') + ' · ' + label, () => this.rename(session));
			action('button.ade-icon-button.ade-open-session.codicon.codicon-arrow-right', adeBi('Open in editor', '在主区打开') + ' · ' + label, () => this.open(session));
		} else {
			action('button.ade-icon-button.ade-row-more.codicon.codicon-more', adeBi('More actions', '更多操作') + ' · ' + label, anchor => this.more(item, anchor));
		}
	}

	disposeTemplate(row: HTMLElement): void {
		this.tagStripDisposables.get(row)?.dispose();
		this.tagStripDisposables.delete(row);
	}
}

export class AdeProjectsView extends ViewPane {
	private rootContainer: HTMLElement | undefined;
	private emptyStateEl: HTMLElement | undefined;
	private treeContainer: HTMLElement | undefined;
	private tree: WorkbenchObjectTree<AdeTreeItem, FuzzyScore> | undefined;

	private outline: AdeSessionTree;
	private readonly sessionSelection: AdeSessionSelection;
	private readonly icons: ProjectIcons;
	private readonly editorService: IEditorService | undefined;
	private readonly cloudHosts: IAdeCloudHostBackendService | undefined;
	private knownHosts: readonly IAdeCloudHost[] = [];
	private sessions: IAdeEngineSession[] = [];
	private readonly sessionService: IAdeSessionsService;
	private readonly projectTags: IAdeProjectTagsService | undefined;
	private tagFilterBanner: IProjectTagFilterBannerHandle | undefined;
	private readonly scheduleSessions = this._register(new RunOnceScheduler(() => void this.loadSessions(), 120));
	private readonly deferredRefresh = this._register(new RunOnceScheduler(() => void this.refresh(), 50));

	private rendering = false;
	private renamingKey: string | undefined;
	private pendingRefreshAfterRename = false;
	private sessionDepth = 1;
	private lastBodyHeight = 0;
	private lastBodyWidth = 0;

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
		@IStorageService private readonly storage: IStorageService,
		@IAdeProjectsService private readonly adeProjects: IAdeProjectsService,
		@IUriIdentityService private readonly uriIdentityService: IUriIdentityService,
		@ICommandService private readonly commandService: ICommandService,
	) {
		super(options, keybindingService, contextMenuService, configurationService, contextKeyService, viewDescriptorService, instantiationService, openerService, themeService, hoverService);

		this.icons = this._register(new ProjectIcons(instantiationService, storage));
		this.editorService = instantiationService.invokeFunction(acc => tryGetService(acc, IEditorService));
		this.cloudHosts = instantiationService.invokeFunction(acc => tryGetService(acc, IAdeCloudHostBackendService));
		if (this.cloudHosts && typeof this.cloudHosts.onDidChangeHosts === 'function') {
			this._register(this.cloudHosts.onDidChangeHosts(() => {
				void this.refreshKnownHosts().then(() => this.updateOutline());
			}));
		}
		this.sessionSelection = new AdeSessionSelection(storage);
		this.outline = new AdeSessionTree([], storage, uriIdentityService, adeProjects.projects.map(p => p.uri), uri => this.canonicalizeProjectUri(uri));
		this._register(Event.any(
			storage.onDidChangeValue(StorageScope.PROFILE, ADE_SESSION_TREE_KEY, this._store),
			this.sessionSelection.onDidChange,
		)(() => this.updateOutline()));
		this.sessionService = instantiationService.invokeFunction(acc => acc.get(IAdeSessionsService));
		this.projectTags = instantiationService.invokeFunction(acc => tryGetService(acc, IAdeProjectTagsService));
		if (this.projectTags) {
			this._register(this.projectTags.onDidChangeFilter(() => { void this.refresh(); }));
			this._register(this.projectTags.onDidChangeTags(() => {
				if (this.projectTags?.activeFilterTagId) {
					void this.refresh();
				}
			}));
		}
		if (this.sessionService.onDidDeleteSession) {
			this._register(this.sessionService.onDidDeleteSession(resource => {
				this.sessionSelection.remove(resource);
				this.scheduleSessions.schedule();
			}));
		}
		this._register(this.sessionService.onDidChangeSessions(() => this.scheduleSessions.schedule()));
		const handleTitleBatch = (resources: readonly URI[]) => {
			if (!resources.length || !this.sessions.length) { return; }
			const updates = new Map<string, string>();
			for (const resource of resources) {
				const updated = this.sessionService.getSessionTitle?.(resource);
				if (updated) {
					updates.set(resource.toString(), updated);
				}
			}
			if (!updates.size) { return; }
			let changed = false;
			for (let i = 0; i < this.sessions.length; i++) {
				const session = this.sessions[i];
				const updated = updates.get(session.resource.toString());
				if (updated && session.label !== updated) {
					this.sessions[i] = { ...session, label: updated };
					changed = true;
				}
			}
			if (changed) { this.updateOutline(); }
		};
		if (this.sessionService.onDidChangeSessionTitles) {
			this._register(this.sessionService.onDidChangeSessionTitles(handleTitleBatch));
		} else if (this.sessionService.onDidChangeSessionTitle) {
			this._register(this.sessionService.onDidChangeSessionTitle(resource => handleTitleBatch([resource])));
		}
		if (this.sessionService.onDidUpdateActivity) {
			this._register(this.sessionService.onDidUpdateActivity(active => {
				if (!this.isBodyVisible() || !active.length) { return; }
				// Reuse the global activity snapshot without polling or importing
				// external conversations into the project tree.
				const updates = new Map(active.map(s => [s.resource.toString(), s.updated ?? 0]));
				let changed = false;
				for (const { node } of this.outline.rows()) {
					const updated = updates.get(node.key);
					if (!updated || updated <= (node.session.updated ?? 0)) { continue; }
					const index = this.sessions.indexOf(node.session);
					if (index < 0) { continue; }
					this.sessions[index] = { ...node.session, updated };
					changed = true;
				}
				if (changed) { this.updateOutline(); }
			}));
		}
		this._register(themeService.onDidColorThemeChange(() => void this.refresh()));
		const ageTimer = this._register(new IntervalTimer());
		this._register(this.onDidChangeBodyVisibility(visible => {
			if (!visible) { ageTimer.cancel(); return; }
			void this.loadSessions(true);
			ageTimer.cancelAndSet(() => {
				const updateAges = (root: Element | undefined) => {
					if (!root) { return; }
					for (let i = 0; i < root.children.length; i++) {
						const child = root.children[i];
						if (isHTMLElement(child) && child.classList.contains('ade-session-age')) {
							child.textContent = formatCompactRelativeTime(Number(child.dataset.updated));
						}
						updateAges(child);
					}
				};
				updateAges(this.treeContainer);
			}, 60000);
		}));

		this._register(Event.any(
			this.adeProjects.onDidChange,
			this.icons.onDidChange,
			this.editorService?.onDidActiveEditorChange ?? Event.None,
			onDidChangeAdeLocale,
		)(() => {
			void this.refresh();
		}));
	}

	private async refreshKnownHosts(): Promise<void> {
		if (!this.cloudHosts || this._store.isDisposed) {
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

	private canonicalizeHostAuthority(authority: string): string {
		const trimmed = authority.trim();
		const low = trimmed.toLowerCase();
		if (!low) { return ''; }
		const matched = this.knownHosts.find(h =>
			h.alias.toLowerCase() === low
			|| h.id.toLowerCase() === low
			|| h.name.toLowerCase() === low
			|| h.hostName.toLowerCase() === low,
		);
		return matched?.alias || trimmed;
	}

	private canonicalizeProjectUri(uri: URI): URI {
		if (!isCloudProjectUri(uri) || !uri.authority) {
			return uri;
		}
		const canonical = this.canonicalizeHostAuthority(uri.authority);
		return canonical && canonical !== uri.authority ? uri.with({ authority: canonical }) : uri;
	}

	private isProjectOrSubdirectoryMatch(sessionProjectUri: URI, folderUri: URI): boolean {
		const normSession = this.canonicalizeProjectUri(sessionProjectUri);
		const normFolder = this.canonicalizeProjectUri(folderUri);
		return normSession.scheme === normFolder.scheme && this.uriIdentityService.extUri.isEqualOrParent(normSession, normFolder);
	}

	async loadSessions(discover = false): Promise<void> {
		if (!this.tree || this._store.isDisposed) { return; }
		await this.refreshKnownHosts();
		if (this._store.isDisposed) { return; }
		if (discover) {
			const hosts = new Set(this.adeProjects.projects.filter(p => isCloudProjectUri(p.uri)).map(p => this.canonicalizeHostAuthority(p.uri.authority)));
			for (const host of hosts) {
				if (host) {
					void this.sessionService.fastScanHost?.(host).then(() => this.scheduleSessions.schedule());
				}
			}
			void this.sessionService.fastLocalScan?.().then(() => this.scheduleSessions.schedule());
		}
		const sessions = await this.sessionService.catalog();
		if (this._store.isDisposed) { return; }
		this.sessions = sessions;
		this.updateOutline();
	}

	private updateOutline(): void {
		this.outline = new AdeSessionTree(
			this.sessionSelection.filter(this.sessions),
			this.storage,
			this.uriIdentityService,
			this.adeProjects.projects.map(p => p.uri),
			uri => this.canonicalizeProjectUri(uri),
		);
		void this.refresh();
	}

	private sessionActions(uri: URI): IAction[] {
		return [
			toAction({ id: 'ade.folder.session', label: adeBi('New Session', '新建会话'), run: () => this.createSession(uri) }),
			toAction({ id: 'ade.folder.import', label: adeBi('Import Existing Session', '导入已有会话'), run: () => this.importSession(uri) }),
		];
	}

	private sessionPick(session: IAdeEngineSession) {
		const engine = this.sessionService.getEngineName(session.engineId);
		const id = session.nativeId || session.resource.path.split('/').pop() || '';
		const date = session.updated ? new Date(session.updated) : undefined;
		return {
			...agentPickerIcon(this.sessionService.getIcon(session.engineId)),
			label: session.label,
			description: id.slice(-8),
			detail: [engine, sessionPickTime(session.updated)].filter(Boolean).join(' · '),
			tooltip: [session.label, engine, date?.toLocaleString(), id].filter(Boolean).join('\n'),
		};
	}

	private async importCandidates(uri: URI) {
		await this.refreshKnownHosts();
		const canonicalHost = isCloudProjectUri(uri)
			? (await this.cloudHosts?.getHost(uri.authority).catch(() => undefined))?.alias || this.canonicalizeHostAuthority(uri.authority)
			: undefined;
		// Scans also populate the catalog, which includes older sessions outside the scan's result limit.
		const scanned = isCloudProjectUri(uri)
			? (await this.sessionService.fastScanHost?.(canonicalHost || uri.authority))?.sessions
			: await this.sessionService.fastLocalScan?.();
		const catalog = await this.sessionService.catalog();
		const all = new Map([...(scanned ?? []), ...catalog].map(session => [session.resource.toString(), session]));
		const candidates: (IQuickPickItem & { session?: IAdeEngineSession })[] = this.sessionSelection.filter([...all.values()], false)
			.filter(session => !session.secretary && this.isProjectOrSubdirectoryMatch(session.projectUri, uri))
			.sort((a, b) => (b.updated ?? 0) - (a.updated ?? 0))
			.map(session => ({ ...this.sessionPick(session), session }));
		if (this.sessionService.attach) {
			candidates.push({ label: adeBi('$(link) Attach by ID…', '$(link) 输入原生会话 ID…'), alwaysShow: true });
		}
		return candidates;
	}

	get pickerAnchor(): HTMLElement | undefined { return this.rootContainer; }

	async importSession(uri: URI): Promise<void> {
		const quick = this.instantiationService.invokeFunction(acc => acc.get(IQuickInputService));
		const picked = await quick.pick(this.importCandidates(uri), {
			anchor: this.rootContainer, anchorPosition: 'inside',
			title: this.adeProjects.getProjectName(uri),
			placeHolder: adeBi('Find a session', '搜索已有会话'),
			matchOnDescription: true,
			matchOnDetail: true,
			canPickMany: false,
		});
		if (!picked) { return; }
		let session = picked.session;
		if (!session && this.sessionService.attach) {
			const engine = await this.pickEngine(uri);
			if (!engine) { return; }
			const id = (await quick.input({ anchor: this.rootContainer, anchorPosition: 'inside', prompt: adeBi('Native session ID', '输入原生会话 ID') }))?.trim();
			if (!id) { return; }
			session = await this.sessionService.attach(engine.id, id, uri);
			if (!this.isProjectOrSubdirectoryMatch(session.projectUri, uri) || session.secretary) {
				throw new Error(adeBi('This session does not belong to this project.', '此会话不属于当前项目。'));
			}
		}
		if (!session) { return; }
		this.sessionSelection.add([session]);
		await this.adeProjects.setFolderCollapsed?.(uri, false);
		await this.loadSessions();
	}

	private async pickEngine(uri: URI) {
		const engines = await this.sessionService.getEngines(uri);
		const quick = this.instantiationService.invokeFunction(acc => acc.get(IQuickInputService));
		return quick.pick(engines.map(e => ({ label: e.name, id: e.id, ...agentPickerIcon(e.icon) })), {
			anchor: this.rootContainer, anchorPosition: 'inside',
			placeHolder: engines.length ? adeBi('Choose an engine', '选择引擎') + ' · ' + this.adeProjects.getProjectName(uri) : adeBi('No installed engines found', '未找到已安装的引擎'),
		});
	}

	async createSession(uri: URI, parent?: IAdeEngineSession) {
		this.adeProjects.selectProject(uri);
		const picked = await this.pickEngine(uri);
		if (!picked) { return; }
		if (!parent && this.sessionService.openNativeEditor && await this.sessionService.openNativeEditor(picked.id, uri)) { return; }
		const session = await this.sessionService.create(picked.id, uri);
		this.sessionSelection.add([session]);
		if (parent) {
			const tree = new AdeSessionTree(
				this.sessionSelection.filter([...this.sessions, session]),
				this.storage,
				this.uriIdentityService,
				this.adeProjects.projects.map(p => p.uri),
				uri => this.canonicalizeProjectUri(uri),
			);
			tree.move(session.resource.toString(), parent.resource.toString(), 'inside');
		}
		await this.adeProjects.setFolderCollapsed?.(uri, false);
		await this.loadSessions();
		await this.openSession(session);
	}

	private async pickSession(session: IAdeEngineSession, pickChild: boolean, folderUri?: URI): Promise<void> {
		const key = session.resource.toString();
		const currentParent = this.outline.get(key).parent?.key;
		const candidates = this.outline.rows(folderUri ?? session.projectUri)
			.filter(({ node }) => pickChild
				? node.parent?.key !== key && this.outline.canMove(node.key, key)
				: node.key !== currentParent && this.outline.canMove(key, node.key))
			.map(({ node, depth }) => ({
				...this.sessionPick(node.session),
				description: depth ? '↳ ' + node.parent?.session.label : undefined,
				key: node.key,
			}));
		if (!candidates.length) {
			this.instantiationService.invokeFunction(acc => acc.get(INotificationService)).status(adeBi('No other sessions available in this project', '项目中暂无其他可选会话'));
			return;
		}
		const quick = this.instantiationService.invokeFunction(acc => acc.get(IQuickInputService));
		const pick = await quick.pick(candidates, {
			anchor: this.rootContainer, anchorPosition: 'inside',
			matchOnDetail: true,
			matchOnDescription: true,
			placeHolder: pickChild ? adeBi('Add an existing session under', '添加已有子会话到') + ' “' + session.label + '”'
				: adeBi('Move under…', '移到会话下…'),
		});
		if (pick) { this.outline.move(pickChild ? pick.key : key, pickChild ? key : pick.key, 'inside'); }
	}

	private startInlineRename(key: string): void {
		this.renamingKey = key;
		void this.refresh(true);
	}

	private renameSession(session: IAdeEngineSession): void {
		this.startInlineRename(`session:${session.resource.toString()}`);
	}

	private renameFolder(folder: IAdeProject): void {
		this.startInlineRename(`folder:${folder.uri.toString()}`);
	}

	private cancelInlineRename(): void {
		if (!this.renamingKey) { return; }
		this.renamingKey = undefined;
		const shouldRefresh = this.pendingRefreshAfterRename;
		this.pendingRefreshAfterRename = false;
		void this.refresh(true);
		if (shouldRefresh) {
			this.scheduleSessions.schedule();
		}
		this.tree?.domFocus();
	}

	private async commitInlineRename(item: AdeTreeItem, rawName: string): Promise<void> {
		this.renamingKey = undefined;
		this.pendingRefreshAfterRename = false;
		const name = rawName.trim();
		const currentLabel = item.kind === 'folder' ? item.folder.name : item.session.label;
		if (!name || name === currentLabel) {
			void this.refresh(true);
			this.tree?.domFocus();
			return;
		}
		try {
			if (item.kind === 'folder') {
				if (this.adeProjects.registerWorkspaceFolderAsync) {
					await this.adeProjects.registerWorkspaceFolderAsync(item.folder.uri, name);
				} else {
					this.adeProjects.registerProject(item.folder.uri, name);
				}
			} else {
				await this.sessionService.rename(item.session, name);
				await this.loadSessions();
			}
		} catch (error) {
			this.instantiationService.invokeFunction(acc => acc.get(INotificationService)).error(error instanceof Error ? error : String(error));
		} finally {
			void this.refresh(true);
			this.tree?.domFocus();
		}
	}

	private async deleteSession(session: IAdeEngineSession): Promise<void> {
		const dialogs = this.instantiationService.invokeFunction(acc => acc.get(IDialogService));
		const result = await dialogs.confirm({
			type: 'warning',
			message: adeBi('Permanently delete “' + session.label + '”?', '彻底删除“{0}”？', session.label),
			detail: adeBi('This deletes the original session history and cannot be undone. To keep the history, choose Remove from Project Tree.', '原始会话记录将一并删除，此操作无法撤销。若要保留记录，请选择“从项目树移除”。'),
			primaryButton: adeBi('Permanently Delete', '彻底删除'),
		});
		if (!result.confirmed) { return; }
		await this.sessionService.delete(session);
		this.sessionSelection.remove(session.resource);
		await this.loadSessions();
	}

	private async openSession(session: IAdeEngineSession) {
		this.adeProjects.selectProject(session.projectUri);
		if (this.editorService) { await openAgentSessionInEditor(this.instantiationService, this.editorService, session, this.sessionService); }
	}

	private getVisibleFolders(): readonly IAdeProject[] {
		const focused = this.adeProjects.focusedProject;
		if (focused) { return [focused]; }
		const activeTag = this.projectTags?.activeFilterTagId;
		return activeTag && this.projectTags
			? this.adeProjects.projects.filter(p => this.projectTags!.hasTag(p.uri, activeTag))
			: this.adeProjects.projects;
	}

	openTagFilterMenu(): void {
		if (!this.projectTags || !this.rootContainer) { return; }
		showProjectTagFilterMenu(this.rootContainer, this.contextMenuService, this.projectTags, this.adeProjects.projects.map(p => p.uri));
	}

	getRenderedFolderUris(): readonly string[] {
		return this.getVisibleFolders().map(f => f.uri.toString());
	}

	protected override renderBody(container: HTMLElement): void {
		super.renderBody(container);
		container.classList.add('ade-projects-view-body');
		this.rootContainer = append(container, $('.ade-sidebar-deck'));

		// Empty state (only when 0 project folders exist)
		const empty = this.emptyStateEl = append(this.rootContainer, $('.ade-sidebar-empty'));
		empty.hidden = true;
		append(empty, $('div.ade-sidebar-empty-title', {}, adeBi(
			localize('adeNoFoldersEmptyTitle', "No Projects Yet"),
			'尚未添加项目',
		)));
		append(empty, $('div.ade-sidebar-empty-desc', {}, adeBi(
			localize('adeNoFoldersEmptyDesc', "Add a local or SSH project folder."),
			'添加本机或 SSH 云主机目录。',
		)));
		const emptyAddBtn = append(empty, $('button.ade-deck-action-btn.primary', { type: 'button' }, $('span', {}, adeBi(
			localize('adeEmptyAddFolderAction', "Add Project..."),
			'添加项目...',
		))));
		this._register(addDisposableListener(emptyAddBtn, EventType.CLICK, () => {
			void this.commandService.executeCommand(ADE_ADD_PROJECT_FOLDER_COMMAND_ID);
		}));

		if (this.projectTags) {
			this.tagFilterBanner = this._register(createProjectTagFilterBanner(this.rootContainer, this.projectTags));
		}

		const treeContainer = this.treeContainer = append(this.rootContainer, $('.ade-projects-tree.explorer-folders-view'));
		const importDroppedFilesToFolder = async (targetDir: URI, diskUris: readonly URI[], virtualFiles: readonly File[]): Promise<void> => {
			const { fileService, dialogService, notificationService } = this.instantiationService.invokeFunction(acc => ({
				fileService: acc.get(IFileService),
				dialogService: acc.get(IDialogService),
				notificationService: acc.get(INotificationService),
			}));
			let imported = 0;
			const confirmOverwrite = async (name: string): Promise<boolean> => {
				const res = await dialogService.confirm({
					type: 'warning',
					message: localize('adeDropOverwriteTitle', "A file or folder with the name '{0}' already exists. Replace it?", name),
					primaryButton: localize('adeDropOverwriteBtn', "&&Replace"),
				});
				return res.confirmed;
			};
			try {
				await fileService.activateProvider(targetDir.scheme);
				for (const src of diskUris) {
					await fileService.activateProvider(src.scheme);
					if (!fileService.hasProvider(src)) {
						continue;
					}
					const name = basename(src);
					if (!name || name === '.' || name === '..' || name.includes('/') || name.includes('\\')) {
						continue;
					}
					const dest = joinPath(targetDir, name);
					if (this.uriIdentityService.extUri.isEqualOrParent(dest, src)) {
						continue;
					}
					if (await fileService.exists(dest) && !(await confirmOverwrite(name))) {
						continue;
					}
					await fileService.copy(src, dest, true);
					imported++;
				}
				for (const file of virtualFiles) {
					const name = file.name?.trim() || `image-${Date.now()}.png`;
					if (name === '.' || name === '..' || name.includes('/') || name.includes('\\')) {
						continue;
					}
					const dest = joinPath(targetDir, name);
					if (await fileService.exists(dest) && !(await confirmOverwrite(name))) {
						continue;
					}
					const bytes = VSBuffer.wrap(new Uint8Array(await file.arrayBuffer()));
					await fileService.writeFile(dest, bytes);
					imported++;
				}
				if (imported > 0) {
					notificationService.info(
						imported === 1
							? localize('adeDropImportedOne', "Copied 1 item into '{0}'.", basename(targetDir))
							: localize('adeDropImportedMany', "Copied {0} items into '{1}'.", imported, basename(targetDir))
					);
				}
			} catch (err) {
				notificationService.error(localize('adeDropImportFailed', "Failed to copy dropped file(s): {0}", err instanceof Error ? err.message : String(err)));
			}
		};
		const dnd = this._register(new AdeProjectsDragAndDrop(this.adeProjects, this.uriIdentityService, importDroppedFilesToFolder, this.projectTags));

		const renderer = new ProjectTreeRenderer(
			this.icons,
			id => this.sessionService.getIcon?.(id),
			session => {
				const editor = this.editorService?.activeEditor;
				return (editor instanceof ChatEditorInput ? editor.sessionResource : nativeSessionResource(editor))?.toString() === session.resource.toString();
			},
			session => { this.renameSession(session); },
			session => { void this.openSession(session); },
			(item, button) => {
				const rect = button.getBoundingClientRect();
				this.showRowActions(item, { x: rect.left, y: rect.bottom });
			},
			() => this.renamingKey,
			(item, nextName) => { void this.commitInlineRename(item, nextName); },
			() => { this.cancelInlineRename(); },
			this.projectTags,
		);
		const tree = this.tree = this._register(this.instantiationService.createInstance(
			WorkbenchObjectTree<AdeTreeItem, FuzzyScore>,
			'AdeProjectsTree',
			treeContainer,
			{ getHeight: () => PROJECT_ROW_HEIGHT, getTemplateId: () => renderer.templateId },
			[renderer],
			{
				identityProvider: {
					getId: item => {
						if (item.kind === 'folder') {
							return `folder:${item.folder.uri.toString()}`;
						}
						return item.session.resource.toString();
					},
				},
				dnd,
				accessibilityProvider: {
					getWidgetAriaLabel: () => adeBi(localize('adeProjectsTreeAria', "ADE Projects"), 'ADE 项目'),
					getAriaLabel: item => {
						if (item.kind === 'folder') {
							return `${item.folder.name} (${formatProjectDisplayPath(item.folder.uri)})`;
						}
						return item.session.label + ' · ' + item.session.engineId;
					},
				},
				keyboardNavigationLabelProvider: {
					getKeyboardNavigationLabel: item => item.kind === 'folder' ? item.folder.name : item.session.label,
				},
				renderIndentGuides: RenderIndentGuides.None,
				expandOnlyOnTwistieClick: false,
				stickyScrollToggleOnClick: true,
				// The tree skips the second click entirely if this flag is false.
				// Toggle on both clicks, restoring the original state on double-click.
				expandOnDoubleClick: true,
				defaultIndent: 4,
				indent: 12,
				multipleSelectionSupport: false,
			},
		));

		bindSessionDrag(this._store, treeContainer, tree, (key, row, fraction) => {
			const { folderUri, sessionKey } = row.dataset;
			if (folderUri) {
				return this.isProjectOrSubdirectoryMatch(this.outline.get(key).session.projectUri, URI.parse(folderUri)) ? 'inside' : undefined;
			}
			if (!sessionKey || !this.outline.canMove(key, sessionKey)) { return undefined; }
			return fraction < 0.25 ? 'before' : fraction > 0.75 ? 'after' : 'inside';
		}, (key, row, position) => this.outline.move(key, row.dataset.sessionKey, position));

		this._register(addDisposableListener(treeContainer, EventType.KEY_DOWN, e => {
			if (isEditableElement(e.target as HTMLElement) || this.renamingKey) {
				return;
			}
			const isRenameKey = !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey && e.key === 'F2';
			if (isRenameKey) {
				const focused = tree.getFocus()[0] ?? tree.getSelection()[0];
				if (focused) {
					e.preventDefault();
					e.stopPropagation();
					if (focused.kind === 'folder') {
						this.renameFolder(focused.folder);
					} else {
						this.renameSession(focused.session);
					}
				}
				return;
			}
			const isMacDelete = e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey && e.key === 'Backspace';
			const isDeleteKey = !e.metaKey && !e.ctrlKey && !e.altKey && e.key === 'Delete';
			if (!isMacDelete && !isDeleteKey) {
				return;
			}
			const focused = tree.getFocus()[0] ?? tree.getSelection()[0];
			if (!focused) {
				return;
			}
			e.preventDefault();
			e.stopPropagation();
			if (focused.kind === 'folder') {
				void this.commandService.executeCommand(ADE_DELETE_PROJECT_COMMAND_ID, focused.folder.uri);
			} else {
				void this.deleteSession(focused.session);
			}
		}));

		this._register(tree.onDidChangeCollapseState(({ node }) => {
			if (this.rendering) { return; }
			const item = node.element;
			if (item?.kind === 'folder') {
				void this.adeProjects.setFolderCollapsed?.(item.folder.uri, node.collapsed);
			} else if (item?.kind === 'session') {
				this.outline.setCollapsed(item.session.resource.toString(), node.collapsed);
			}
		}));

		this._register(tree.onDidChangeSelection(event => {
			if (this.rendering) {
				return;
			}
			const item = event.elements[0];
			if (!item) {
				return;
			}
			const routing = asAdeProjectsSelectionRouting(this.adeProjects);
			this.adeProjects.selectProject(item.folder.uri);
			routing?.setSelectionSource('sidebar');
		}));

		this._register(tree.onMouseClick(event => {
			if (event.browserEvent.button !== 0) {
				return;
			}
			const item = event.element;
			if (!item) {
				return;
			}
			const target = event.browserEvent.target as HTMLElement | null;
			if (target?.closest('button, .monaco-tl-twistie')) {
				return;
			}
			if (item.kind === 'session' && event.browserEvent.detail === 2) {
				void this.openSession(item.session);
				return;
			}
			// Re-clicking an already-selected tree row does not fire onDidChangeSelection,
			// so re-assert sidebar ownership explicitly (including when list.openMode is doubleClick).
			const routing = asAdeProjectsSelectionRouting(this.adeProjects);
			this.adeProjects.selectProject(item.folder.uri);
			routing?.setSelectionSource('sidebar');
		}));

		this._register(tree.onContextMenu(event => this.showRowActions(event.element, event.anchor)));

		void this.refresh();
		void this.loadSessions(true);
	}

	private showRowActions(item: AdeTreeItem | null, anchor: ITreeContextMenuEvent<AdeTreeItem>['anchor'] | IAnchor): void {
		if (!item) {
			this.contextMenuService.showContextMenu({
				getAnchor: () => anchor,
				getActions: () => [
					toAction({
						id: 'ade.ctx.addFolder',
						label: adeBi(localize('adeCtxAddFolder', "Add Project..."), '添加项目...'),
						run: () => this.commandService.executeCommand(ADE_ADD_PROJECT_FOLDER_COMMAND_ID),
					}),
					toAction({
						id: 'ade.ctx.manageCloudHosts',
						label: adeBi(localize('adeCtxManageCloudHosts', "Manage SSH Cloud Hosts..."), '管理 SSH 云主机...'),
						run: () => this.commandService.executeCommand(ADE_CLOUD_HOSTS_MANAGE_COMMAND_ID),
					}),
				],
			});
			return;
		}

		const routing = asAdeProjectsSelectionRouting(this.adeProjects);
		this.tree?.setFocus([item]);
		if (item.kind === 'folder') {
			this.adeProjects.selectProject(item.folder.uri);
			routing?.setSelectionSource('sidebar');
			const isCloud = isCloudProjectUri(item.folder.uri);
			const actions: IAction[] = [
				...this.sessionActions(item.folder.uri),
				toAction({
					id: 'ade.folder.focus',
					label: this.adeProjects.focusedProject ? adeBi('Show All Projects', '显示全部项目') : adeBi('Focus', '聚焦项目'),
					run: () => this.adeProjects.focusProject?.(this.adeProjects.focusedProject ? undefined : item.folder.uri),
				}),
				new Separator(),
				toAction({
					id: 'ade.folder.openTerminal',
					label: localize('openInTerminal', "Open in Integrated Terminal"),
					run: () => this.commandService.executeCommand('workbench.action.terminal.new', { cwd: item.folder.uri }),
				}),
				...(item.folder.uri.scheme === Schemas.file ? [
					toAction({
						id: 'ade.folder.openInOS',
						label: isMacintosh
							? adeBi(localize('adeOpenInFinder', "Open in Finder"), '在访达中打开')
							: isWindows
								? adeBi(localize('adeRevealInExplorer', "Reveal in File Explorer"), '在文件资源管理器中显示')
								: adeBi(localize('adeOpenContainingFolder', "Open Containing Folder"), '打开所在文件夹'),
						run: () => this.commandService.executeCommand('revealFileInOS', item.folder.uri),
					}),
				] : []),
				...(isCloud ? [
					toAction({
						id: 'ade.folder.manageCloudHost',
						label: adeBi(localize('adeCtxManageHostForFolder', "Manage Cloud Host ({0})...", item.folder.uri.authority), '管理云主机 ({0})...', item.folder.uri.authority),
						run: () => this.commandService.executeCommand(ADE_CLOUD_HOSTS_MANAGE_COMMAND_ID, item.folder.uri.authority),
					}),
				] : []),
				new Separator(),
				toAction({
					id: 'ade.folder.rename',
					label: adeBi('Rename Project…', '重命名项目…'),
					run: () => this.renameFolder(item.folder),
				}),
				...(this.projectTags ? [
					toAction({
						id: 'ade.folder.star',
						label: this.projectTags.isStarred(item.folder.uri) ? adeBi('Unstar Project', '取消标星') : adeBi('Star Project', '标星项目'),
						run: () => { this.projectTags?.toggleTag([item.folder.uri], 'star'); },
					}),
					toAction({
						id: 'ade.folder.tags',
						label: adeBi('Tags…', '项目标签…'),
						run: () => {
							if (this.projectTags) {
								openProjectTagPickerPopover(anchor, [item.folder.uri], this.projectTags);
							}
						},
					}),
				] : []),
				...projectIconActions(this.instantiationService, item.folder.uri),
				new Separator(),
				toAction({
					id: 'ade.folder.remove',
					label: adeBi(localize('adeCtxRemoveFolder', "Remove Project"), '移除项目'),
					run: () => this.commandService.executeCommand(ADE_REMOVE_PROJECT_COMMAND_ID, item.folder.uri),
				}),
				toAction({
					id: 'ade.folder.delete',
					label: adeBi(localize('adeCtxDeleteFolder', "Delete Folder..."), '删除文件夹...'),
					run: () => this.commandService.executeCommand(ADE_DELETE_PROJECT_COMMAND_ID, item.folder.uri),
				}),
			];
			this.contextMenuService.showContextMenu({
				getAnchor: () => anchor,
				getActions: () => actions,
			});
			return;
		}

		const { session } = item;
		const key = session.resource.toString();
		this.contextMenuService.showContextMenu({
			getAnchor: () => anchor,
			getActions: () => [
				toAction({ id: 'ade.session.open', label: adeBi('Open in Editor', '在主区打开'), run: () => this.openSession(session) }),
				toAction({ id: 'ade.session.rename', label: adeBi('Rename Session…', '重命名会话…'), run: () => this.renameSession(session) }),
				toAction({ id: 'ade.session.secretary', label: adeBi('Ask Secretary About This Session…', '让秘书跟进此会话…'), run: () => this.commandService.executeCommand('workbench.action.ade.openSecretary', session.resource.toString()) }),
				...(session.running ? [toAction({ id: 'ade.session.stop', label: adeBi('Stop Session', '停止会话'), run: () => this.sessionService.stop?.(session) })] : []),
				new Separator(),
				toAction({ id: 'ade.session.newChild', label: adeBi('New Child Session…', '新建子会话…'), run: () => this.createSession(item.folder.uri, session) }),
				toAction({ id: 'ade.session.addChild', label: adeBi('Add Existing Session…', '添加已有子会话…'), run: () => this.pickSession(session, true, item.folder.uri) }),
				toAction({ id: 'ade.session.nest', label: adeBi('Move Under…', '移到会话下…'), run: () => this.pickSession(session, false, item.folder.uri) }),
				...(this.outline.get(key).parent ? [toAction({ id: 'ade.session.unnest', label: adeBi('Move to Project Root', '移回项目顶层'), run: () => this.outline.move(key, undefined, 'inside') })] : []),
				new Separator(),
				toAction({ id: 'ade.session.remove', label: adeBi('Remove from Project Tree (Can Reimport)', '从项目树移除（可重新导入）'), run: () => this.sessionSelection.remove(session.resource) }),
				toAction({ id: 'ade.session.delete', label: adeBi('Permanently Delete Session…', '彻底删除会话…'), run: () => this.deleteSession(session) }),
			],
		});
	}

	async refresh(force = false): Promise<void> {
		if (!this.tree || !this.treeContainer || !this.emptyStateEl) { return; }
		if (this.renamingKey && !force) {
			this.pendingRefreshAfterRename = true;
			return;
		}
		// Replacing the pressed row between pointerdown and pointerup cancels
		// its click. Defer only the repaint, never the tree's input events.
		if (!force && this.treeContainer.matches(':active')) {
			this.deferredRefresh.schedule();
			return;
		}
		this.deferredRefresh.cancel();
		const folders = this.getVisibleFolders();
		const totalCount = this.adeProjects.projects.length;
		const isFilteredEmpty = Boolean(!this.adeProjects.focusedProject && this.projectTags?.activeFilterTagId && totalCount > 0 && folders.length === 0);
		this.tagFilterBanner?.update(folders.length, totalCount, Boolean(this.adeProjects.focusedProject));
		this.emptyStateEl.hidden = folders.length > 0 || isFilteredEmpty;
		this.treeContainer.hidden = !folders.length;
		// Count folded descendants too so toggling a branch never shifts the rest of the outline.
		this.sessionDepth = 1;
		const renderSession = (folder: IAdeProject, node: SessionNode, depth: number): IObjectTreeElement<AdeTreeItem> => {
			this.sessionDepth = Math.max(this.sessionDepth, depth);
			return {
				element: { kind: 'session', folder, session: node.session },
				collapsible: node.children.length > 0,
				collapsed: node.collapsed,
				children: node.children.map(child => renderSession(folder, child, depth + 1)),
			};
		};
		this.rendering = true;
		try {
			this.tree.setChildren(null, folders.map((folder): IObjectTreeElement<AdeTreeItem> => {
				const children = this.outline.forProject(folder.uri);
				return {
					element: { kind: 'folder', folder },
					collapsible: children.length > 0,
					collapsed: !!folder.collapsed,
					children: children.map(node => renderSession(folder, node, 1)),
				};
			}));
		} finally {
			this.rendering = false;
		}
		this.layoutTree();
	}

	private layoutTree(): void {
		if (!this.tree || !this.rootContainer || this.lastBodyHeight <= 0) {
			return;
		}
		// Reserve room for the disclosure arrow, engine, a short title and both hover actions.
		this.tree.updateOptions({ indent: Math.max(2, Math.min(12, (this.lastBodyWidth - 146) / this.sessionDepth)) });
		const bannerHeight = this.tagFilterBanner && !this.tagFilterBanner.banner.hidden ? (this.tagFilterBanner.banner.offsetHeight || 24) : 0;
		this.tree.layout(Math.max(0, this.lastBodyHeight - bannerHeight), this.lastBodyWidth);
	}

	protected override layoutBody(height: number, width: number): void {
		super.layoutBody(height, width);
		this.lastBodyHeight = height;
		this.lastBodyWidth = width;
		this.layoutTree();
	}

	override focus(): void {
		this.tree?.domFocus();
	}
}

function registerCommandSafe(id: string, handler: (accessor: ServicesAccessor, ...args: unknown[]) => unknown): void {
	if (!CommandsRegistry.getCommand(id)) {
		CommandsRegistry.registerCommand(id, handler);
	}
}

registerCommandSafe(ADE_ADD_PROJECT_FOLDER_COMMAND_ID, async (accessor: ServicesAccessor, explicitUri?: unknown) => {
	const projects = accessor.get(IAdeProjectsService);
	const instantiationService = accessor.get(IInstantiationService);

	const uris: URI[] = URI.isUri(explicitUri)
		? [explicitUri]
		: (await instantiationService.invokeFunction(acc => pickProjectFoldersWithCloudOption(acc))) ?? [];
	if (uris.length === 0) {
		return undefined;
	}
	let lastAdded: IAdeProject | undefined;
	for (const raw of uris) {
		const norm = removeTrailingPathSeparator(raw);
		const name = projects.getProjectName(norm) || norm.authority || 'project';
		lastAdded = projects.registerWorkspaceFolderAsync
			? await projects.registerWorkspaceFolderAsync(norm, name)
			: projects.registerProject(norm, name);
	}
	if (lastAdded) {
		projects.selectProject(lastAdded.uri);
	}
	return lastAdded;
});

registerCommandSafe(ADE_ADD_CLOUD_PROJECT_COMMAND_ID, async (accessor: ServicesAccessor, hostAlias?: unknown) => {
	const instantiationService = accessor.get(IInstantiationService);
	const projects = accessor.get(IAdeProjectsService);

	const picked = await instantiationService.invokeFunction(acc =>
		pickCloudHostProjectFolder(acc, typeof hostAlias === 'string' ? hostAlias : undefined),
	);
	if (!picked) {
		return undefined;
	}
	const norm = removeTrailingPathSeparator(picked);
	const name = projects.getProjectName(norm) || norm.authority || 'project';
	const added = projects.registerWorkspaceFolderAsync
		? await projects.registerWorkspaceFolderAsync(norm, name)
		: projects.registerProject(norm, name);
	projects.selectProject(added.uri);
	return added;
});

registerCommandSafe(ADE_REMOVE_PROJECT_COMMAND_ID, (accessor: ServicesAccessor, rawTargets?: unknown, rawOptions?: unknown) => {
	const normalized = URI.isUri(rawTargets) || Array.isArray(rawTargets) ? rawTargets as URI | readonly URI[] : undefined;
	const options = rawOptions && typeof rawOptions === 'object' && Object.prototype.hasOwnProperty.call(rawOptions, 'skipConfirm')
		? { skipConfirm: Boolean((rawOptions as { skipConfirm?: unknown }).skipConfirm) }
		: undefined;
	return removeProjectsSynchronized(accessor, normalized, options);
});

registerCommandSafe(ADE_DELETE_PROJECT_COMMAND_ID, (accessor: ServicesAccessor, rawTargets?: unknown) => {
	const normalized = URI.isUri(rawTargets) || Array.isArray(rawTargets) ? rawTargets as URI | readonly URI[] : undefined;
	return deleteProjectsWithModePrompt(accessor, 'ade', normalized);
});

registerCommandSafe(ADE_RENAME_PROJECT_COMMAND_ID, async (accessor: ServicesAccessor, rawUri?: unknown, rawName?: unknown) => {
	const projects = accessor.get(IAdeProjectsService);
	const quickInput = tryGetService(accessor, IQuickInputService);
	const targetUri = URI.isUri(rawUri) ? rawUri : projects.selectedProject?.uri;
	if (!targetUri) {
		return;
	}
	const nextName = typeof rawName === 'string' && rawName.trim()
		? rawName.trim()
		: await quickInput?.input({
			value: projects.getProjectName(targetUri),
			prompt: adeBi(localize('adeRenameFolderPrompt', "Enter folder display name"), '输入文件夹显示名称'),
		});
	if (nextName?.trim()) {
		if (projects.registerWorkspaceFolderAsync) {
			await projects.registerWorkspaceFolderAsync(targetUri, nextName.trim());
		} else {
			projects.registerProject(targetUri, nextName.trim());
		}
	}
});

registerCommandSafe(ADE_CLOUD_HOSTS_MANAGE_COMMAND_ID, async (accessor: ServicesAccessor, hostIdOrAlias?: unknown) => {
	const editors = accessor.get(IAdeEditorService);
	await editors.openCloudHosts?.(typeof hostIdOrAlias === 'string' ? hostIdOrAlias : undefined);
});

registerCommandSafe(ADE_IMPORT_VSCODE_CLOUD_HOSTS_COMMAND_ID, async (accessor: ServicesAccessor) => {
	const backend = tryGetService(accessor, IAdeCloudHostBackendService);
	const notifications = tryGetService(accessor, INotificationService);
	if (!backend) {
		return undefined;
	}
	const res = await backend.importFromVsCodeAndSshConfig();
	notifications?.info(localize(
		'adeImportedCloudHostsDone',
		"Synced {0} Cloud Host(s) ({1} new, {2} updated).",
		res.totalHosts,
		res.importedCount,
		res.updatedCount,
	));
	return res;
});

registerAction2(class AdeProjectsFilterByTagAction extends Action2 {
	constructor() {
		super({
			id: 'workbench.action.ade.filterProjectsByTag',
			title: adeBi('Filter Projects by Tag', '按标签筛选项目'),
			icon: Codicon.tag,
			f1: false,
			toggled: AdeProjectTagFilterActiveContext,
			menu: {
				id: MenuId.ViewTitle,
				group: 'navigation',
				when: ContextKeyExpr.equals('view', ADE_PROJECTS_VIEW_ID),
				order: 25,
			},
		});
	}

	run(accessor: ServicesAccessor): void {
		const viewsService = accessor.get(IViewsService);
		const view = viewsService.getViewWithId<AdeProjectsView>(ADE_PROJECTS_VIEW_ID);
		view?.openTagFilterMenu();
	}
});

async function runStandaloneImportProjectSession(accessor: ServicesAccessor, targetUri: URI): Promise<void> {
	const sessions = accessor.get(IAdeSessionsService);
	const projects = accessor.get(IAdeProjectsService);
	const storage = accessor.get(IStorageService);
	const quick = accessor.get(IQuickInputService);
	const uriIdentity = accessor.get(IUriIdentityService);
	const cloudHosts = tryGetService(accessor, IAdeCloudHostBackendService);
	const navigation = tryGetService(accessor, IProjectNavigationService);
	const selection = new AdeSessionSelection(storage);

	const canonicalHost = isCloudProjectUri(targetUri)
		? (await cloudHosts?.getHost(targetUri.authority).catch(() => undefined))?.alias || targetUri.authority
		: undefined;
	const scanned = isCloudProjectUri(targetUri)
		? (await sessions.fastScanHost?.(canonicalHost || targetUri.authority))?.sessions
		: await sessions.fastLocalScan?.();
	const catalog = await sessions.catalog();
	const all = new Map([...(scanned ?? []), ...catalog].map(s => [s.resource.toString(), s]));
	const candidates: (IQuickPickItem & { session?: IAdeEngineSession })[] = selection.filter([...all.values()], false)
		.filter(session => !session.secretary && uriIdentity.extUri.isEqualOrParent(session.projectUri, targetUri))
		.sort((a, b) => (b.updated ?? 0) - (a.updated ?? 0))
		.map(session => {
			const engine = sessions.getEngineName(session.engineId);
			const id = session.nativeId || session.resource.path.split('/').pop() || '';
			return {
				...agentPickerIcon(sessions.getIcon(session.engineId)),
				label: session.label,
				description: id.slice(-8),
				detail: [engine, sessionPickTime(session.updated)].filter(Boolean).join(' · '),
				session,
			};
		});
	if (sessions.attach) {
		candidates.push({ label: adeBi('$(link) Attach by ID…', '$(link) 输入原生会话 ID…'), alwaysShow: true });
	}
	const picked = await quick.pick(candidates, {
		title: projects.getProjectName(targetUri),
		placeHolder: adeBi('Find a session', '搜索已有会话'),
		matchOnDescription: true,
		matchOnDetail: true,
		canPickMany: false,
	});
	if (!picked) { return; }
	let session = picked.session;
	if (!session && sessions.attach) {
		const engines = await sessions.getEngines(targetUri);
		const pickedEngine = await quick.pick(engines.map(e => ({ label: e.name, id: e.id, ...agentPickerIcon(e.icon) })), {
			placeHolder: engines.length
				? adeBi('Choose an engine', '选择引擎') + ' · ' + projects.getProjectName(targetUri)
				: adeBi('No installed engines found', '未找到已安装的引擎'),
		});
		if (!pickedEngine) { return; }
		const id = (await quick.input({ prompt: adeBi('Native session ID', '输入原生会话 ID') }))?.trim();
		if (!id) { return; }
		session = await sessions.attach(pickedEngine.id, id, targetUri);
	}
	if (!session) { return; }
	selection.add([session]);
	navigation?.setShowSessions(targetUri, true);
}

async function runStandaloneCreateProjectSession(accessor: ServicesAccessor, targetUri: URI): Promise<void> {
	const sessions = accessor.get(IAdeSessionsService);
	const projects = accessor.get(IAdeProjectsService);
	const storage = accessor.get(IStorageService);
	const quick = accessor.get(IQuickInputService);
	const editors = accessor.get(IEditorService);
	const instantiation = accessor.get(IInstantiationService);
	const navigation = tryGetService(accessor, IProjectNavigationService);

	projects.selectProject(targetUri);
	const engines = await sessions.getEngines(targetUri);
	const picked = await quick.pick(engines.map(e => ({ label: e.name, id: e.id, ...agentPickerIcon(e.icon) })), {
		placeHolder: engines.length
			? adeBi('Choose an engine', '选择引擎') + ' · ' + projects.getProjectName(targetUri)
			: adeBi('No installed engines found', '未找到已安装的引擎'),
	});
	if (!picked) { return; }
	if (sessions.openNativeEditor && await sessions.openNativeEditor(picked.id, targetUri)) {
		navigation?.setShowSessions(targetUri, true);
		return;
	}
	const session = await sessions.create(picked.id, targetUri);
	new AdeSessionSelection(storage).add([session]);
	navigation?.setShowSessions(targetUri, true);
	await openAgentSessionInEditor(instantiation, editors, session, sessions);
}

registerCommandSafe('workbench.action.ade.project.importSession', async (accessor: ServicesAccessor, rawUri?: unknown) => {
	const projects = accessor.get(IAdeProjectsService);
	const navigation = tryGetService(accessor, IProjectNavigationService);
	const targetUri = URI.isUri(rawUri) ? rawUri : (navigation?.selectedProject?.uri ?? projects.selectedProject?.uri);
	if (!targetUri) { return; }
	const viewsService = tryGetService(accessor, IViewsService);
	const view = viewsService?.getActiveViewWithId<AdeProjectsView>(ADE_PROJECTS_VIEW_ID);
	if (view) {
		await view.importSession(targetUri);
		navigation?.setShowSessions(targetUri, true);
		return;
	}
	await runStandaloneImportProjectSession(accessor, targetUri);
});

registerCommandSafe('workbench.action.ade.project.newSession', async (accessor: ServicesAccessor, rawUri?: unknown) => {
	const projects = accessor.get(IAdeProjectsService);
	const navigation = tryGetService(accessor, IProjectNavigationService);
	const targetUri = URI.isUri(rawUri) ? rawUri : (navigation?.selectedProject?.uri ?? projects.selectedProject?.uri);
	if (!targetUri) { return; }
	const viewsService = tryGetService(accessor, IViewsService);
	const view = viewsService?.getActiveViewWithId<AdeProjectsView>(ADE_PROJECTS_VIEW_ID);
	if (view) {
		await view.createSession(targetUri);
		navigation?.setShowSessions(targetUri, true);
		return;
	}
	await runStandaloneCreateProjectSession(accessor, targetUri);
});
