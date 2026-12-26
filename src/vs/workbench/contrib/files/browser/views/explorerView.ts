/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as nls from '../../../../../nls.js';
import { URI } from '../../../../../base/common/uri.js';
import { RunOnceScheduler, Sequencer } from '../../../../../base/common/async.js';
import { ReentrancyBarrier } from '../../../../../base/common/controlFlow.js';
import * as perf from '../../../../../base/common/performance.js';
import { toAction, WorkbenchActionExecutedEvent, WorkbenchActionExecutedClassification } from '../../../../../base/common/actions.js';
import { memoize } from '../../../../../base/common/decorators.js';
import { IFilesConfiguration, ExplorerFolderContext, FilesExplorerFocusedContext, ExplorerFocusedContext, ExplorerRootContext, ExplorerResourceReadonlyContext, ExplorerResourceCut, ExplorerResourceMoveableToTrash, ExplorerCompressedFocusContext, ExplorerCompressedFirstFocusContext, ExplorerCompressedLastFocusContext, ExplorerResourceAvailableEditorIdsContext, VIEW_ID, ExplorerResourceWritableContext, ViewHasSomeCollapsibleRootItemContext, FoldersViewVisibleContext, ExplorerResourceParentReadOnlyContext, ExplorerFindProviderActive } from '../../common/files.js';
import { FileCopiedContext, NEW_FILE_COMMAND_ID, NEW_FOLDER_COMMAND_ID } from '../fileActions.js';
import * as DOM from '../../../../../base/browser/dom.js';
import { IWorkbenchLayoutService } from '../../../../services/layout/browser/layoutService.js';
import { isUntitledWorkspace, IWorkspace, IWorkspaceContextService, WorkbenchState } from '../../../../../platform/workspace/common/workspace.js';
import { IConfigurationService, IConfigurationChangeEvent } from '../../../../../platform/configuration/common/configuration.js';
import { IKeybindingService } from '../../../../../platform/keybinding/common/keybinding.js';
import { IInstantiationService, ServicesAccessor } from '../../../../../platform/instantiation/common/instantiation.js';
import Severity from '../../../../../base/common/severity.js';
import { IAdeProjectsService } from '../../../ade/common/ade.js';
import { adeBi } from '../../../ade/common/adeLocalization.js';
import { IProgressService, ProgressLocation } from '../../../../../platform/progress/common/progress.js';
import { IContextMenuService } from '../../../../../platform/contextview/browser/contextView.js';
import { IContextKeyService, IContextKey, ContextKeyExpr } from '../../../../../platform/contextkey/common/contextkey.js';
import { ResourceContextKey } from '../../../../common/contextkeys.js';
import { WorkbenchCompressibleAsyncDataTree } from '../../../../../platform/list/browser/listService.js';
import { DelayedDragHandler } from '../../../../../base/browser/dnd.js';
import { IEditorService, SIDE_GROUP, ACTIVE_GROUP } from '../../../../services/editor/common/editorService.js';
import { IViewPaneOptions, ViewPane } from '../../../../browser/parts/views/viewPane.js';
import { ILabelService } from '../../../../../platform/label/common/label.js';
import { ProjectIcons } from '../../../ade/browser/adeProjectIcon.js';
import { AdeProjectTagFilterActiveContext, createProjectTagFilterBanner, ExplorerProjectStarredContext, ExplorerProjectTagsSubmenuId, IAdeProjectTagsService, IProjectTagFilterBannerHandle, promptCreateProjectTag, showProjectTagFilterMenu } from '../../../ade/browser/adeProjectTags.js';
import { IAdeSessionsService, openAgentSessionInEditor } from '../../../ade/browser/adeSessionsService.js';
import { sessionCategoryMenu } from '../../../ade/browser/adeSessionCategories.js';
import { ADE_SESSION_TREE_KEY, AdeSessionSelection } from '../../../ade/browser/adeSessionTree.js';
import { SessionExplorerItem, ExplorerDelegate, ExplorerDataSource, FilesRenderer, ICompressedNavigationController, FilesFilter, FileSorter, FileDragAndDrop, ExplorerCompressionDelegate, isCompressedFolderName, ExplorerFindProvider } from './explorerViewer.js';
import { IThemeService } from '../../../../../platform/theme/common/themeService.js';
import { IWorkbenchThemeService } from '../../../../services/themes/common/workbenchThemeService.js';
import { ITreeContextMenuEvent, TreeVisibility } from '../../../../../base/browser/ui/tree/tree.js';
import { MenuId, MenuRegistry, Action2, registerAction2 } from '../../../../../platform/actions/common/actions.js';
import { ITelemetryService } from '../../../../../platform/telemetry/common/telemetry.js';
import { ExplorerItem, NewExplorerItem } from '../../common/explorerModel.js';
import { ResourceLabels, createFileIconThemableTreeContainerScope } from '../../../../browser/labels.js';
import { IStorageService, StorageScope, StorageTarget } from '../../../../../platform/storage/common/storage.js';
import { IAsyncDataTreeViewState } from '../../../../../base/browser/ui/tree/asyncDataTree.js';
import { FuzzyScore } from '../../../../../base/common/filters.js';
import { IClipboardService } from '../../../../../platform/clipboard/common/clipboardService.js';
import { IFileService, FileSystemProviderCapabilities } from '../../../../../platform/files/common/files.js';
import { DisposableStore, MutableDisposable, toDisposable } from '../../../../../base/common/lifecycle.js';
import { Event } from '../../../../../base/common/event.js';
import { IViewDescriptorService } from '../../../../common/views.js';
import { IViewsService } from '../../../../services/views/common/viewsService.js';
import { IOpenerService } from '../../../../../platform/opener/common/opener.js';
import { IUriIdentityService } from '../../../../../platform/uriIdentity/common/uriIdentity.js';
import { EditorResourceAccessor, SideBySideEditor } from '../../../../common/editor.js';
import { IExplorerService, IExplorerView } from '../files.js';
import { Codicon } from '../../../../../base/common/codicons.js';
import { CommandsRegistry, ICommandService } from '../../../../../platform/commands/common/commands.js';
import { IEditorResolverService } from '../../../../services/editor/common/editorResolverService.js';
import { EditorOpenSource } from '../../../../../platform/editor/common/editor.js';
import { AbstractTreePart } from '../../../../../base/browser/ui/tree/abstractTree.js';
import { IHoverService } from '../../../../../platform/hover/browser/hover.js';
import { IAccessibilityService } from '../../../../../platform/accessibility/common/accessibility.js';
import { IEnvironmentService } from '../../../../../platform/environment/common/environment.js';
import { IProjectNavigationService, ProjectPinnedContext } from '../projectNavigationService.js';


function hasExpandedRootChild(tree: WorkbenchCompressibleAsyncDataTree<ExplorerItem | ExplorerItem[], ExplorerItem, FuzzyScore>, treeInput: ExplorerItem[]): boolean {
	for (const folder of treeInput) {
		if (tree.hasNode(folder) && !tree.isCollapsed(folder)) {
			for (const [, child] of folder.children.entries()) {
				if (tree.hasNode(child) && tree.isCollapsible(child) && !tree.isCollapsed(child)) {
					return true;
				}
			}
		}
	}
	return false;
}

/**
 * Whether or not any of the nodes in the tree are expanded
 */
function hasExpandedNode(tree: WorkbenchCompressibleAsyncDataTree<ExplorerItem | ExplorerItem[], ExplorerItem, FuzzyScore>, treeInput: ExplorerItem[]): boolean {
	for (const folder of treeInput) {
		if (tree.hasNode(folder) && !tree.isCollapsed(folder)) {
			return true;
		}
	}
	return false;
}

const identityProvider = {
	getId: (stat: ExplorerItem) => {
		if (stat instanceof NewExplorerItem) {
			return `new:${stat.getId()}`;
		}

		return stat.getId();
	}
};

export function getContext(focus: ExplorerItem[], selection: ExplorerItem[], respectMultiSelection: boolean,
	compressedNavigationControllerProvider: { getCompressedNavigationController(stat: ExplorerItem): ICompressedNavigationController[] | undefined }): ExplorerItem[] {

	let focusedStat: ExplorerItem | undefined;
	focusedStat = focus.length ? focus[0] : undefined;

	// If we are respecting multi-select and we have a multi-selection we ignore focus as we want to act on the selection
	if (respectMultiSelection && selection.length > 1) {
		focusedStat = undefined;
	}

	const compressedNavigationControllers = focusedStat && compressedNavigationControllerProvider.getCompressedNavigationController(focusedStat);
	const compressedNavigationController = compressedNavigationControllers?.length ? compressedNavigationControllers[0] : undefined;
	focusedStat = compressedNavigationController ? compressedNavigationController.current : focusedStat;

	const selectedStats: ExplorerItem[] = [];

	for (const stat of selection) {
		const controllers = compressedNavigationControllerProvider.getCompressedNavigationController(stat);
		const controller = controllers?.at(0);
		if (controller && focusedStat && controller === compressedNavigationController) {
			if (stat === focusedStat) {
				selectedStats.push(stat);
			}
			// Ignore stats which are selected but are part of the same compact node as the focused stat
			continue;
		}

		if (controller) {
			selectedStats.push(...controller.items);
		} else {
			selectedStats.push(stat);
		}
	}
	if (!focusedStat) {
		if (respectMultiSelection) {
			return selectedStats;
		} else {
			return [];
		}
	}

	if (respectMultiSelection && selectedStats.indexOf(focusedStat) >= 0) {
		return selectedStats;
	}

	return [focusedStat];
}

export interface IExplorerViewContainerDelegate {
	willOpenElement(event?: UIEvent): void;
	didOpenElement(event?: UIEvent): void;
}

export interface IExplorerViewPaneOptions extends IViewPaneOptions {
	delegate: IExplorerViewContainerDelegate;
}

/**
 * Marks the Explorer pane header as showing a name the user chose.
 */
export const PRESERVE_WORKSPACE_NAME_CASE_CLASS = 'preserve-workspace-name-case';

/**
 * Marks the part hosting the Explorer as showing a name the user chose in its
 * merged (single view) title.
 */
export const PRESERVE_MERGED_WORKSPACE_NAME_CASE_CLASS = 'preserve-merged-workspace-name-case';

/**
 * Whether the Explorer title shows a name the user provided and therefore has to
 * be rendered with its original casing. Untitled workspaces show a generated
 * label and empty workbenches show a static label, so both keep the default casing.
 */
export function shouldPreserveWorkspaceNameCase(workbenchState: WorkbenchState, workspace: IWorkspace, environmentService: IEnvironmentService): boolean {
	if (workbenchState === WorkbenchState.EMPTY) {
		return false;
	}

	return !workspace.configuration || !isUntitledWorkspace(workspace.configuration, environmentService);
}

export class ExplorerView extends ViewPane implements IExplorerView {

	static readonly TREE_VIEW_STATE_STORAGE_KEY: string = 'workbench.explorer.treeViewState';

	private tree!: WorkbenchCompressibleAsyncDataTree<ExplorerItem | ExplorerItem[], ExplorerItem, FuzzyScore>;
	private source!: ExplorerDataSource;
	private syncingSessionCollapse = 0;
	private filter!: FilesFilter;
	private findProvider!: ExplorerFindProvider;

	private resourceContext: ResourceContextKey;
	private folderContext: IContextKey<boolean>;
	private parentReadonlyContext: IContextKey<boolean>;
	private readonlyContext: IContextKey<boolean>;
	private availableEditorIdsContext: IContextKey<string>;

	private rootContext: IContextKey<boolean>;
	private projectPinnedContext: IContextKey<boolean>;
	private projectStarredContext: IContextKey<boolean>;
	private resourceMoveableToTrash: IContextKey<boolean>;
	private readonly tagSubmenuDisposables = this._register(new MutableDisposable<DisposableStore>());
	private tagFilterBanner: IProjectTagFilterBannerHandle | undefined;
	private readonly projectTags: IAdeProjectTagsService | undefined;

	private renderer!: FilesRenderer;

	private treeContainer!: HTMLElement;
	private container!: HTMLElement;
	private compressedFocusContext: IContextKey<boolean>;
	private compressedFocusFirstContext: IContextKey<boolean>;
	private compressedFocusLastContext: IContextKey<boolean>;

	private viewHasSomeCollapsibleRootItem: IContextKey<boolean>;
	private viewVisibleContextKey: IContextKey<boolean>;

	private readonly setTreeInputSequencer = new Sequencer();
	private readonly selectingFromTree = new ReentrancyBarrier();
	private horizontalScrolling: boolean | undefined;

	private dragHandler!: DelayedDragHandler;
	private _autoReveal: boolean | 'force' | 'focusNoScroll' = false;
	private readonly delegate: IExplorerViewContainerDelegate | undefined;
	private workspaceTitleContainer: HTMLElement | undefined;
	private bodyDimension: DOM.Dimension | undefined;
	private treeStateStorageKey = ExplorerView.TREE_VIEW_STATE_STORAGE_KEY;

	override get singleViewPaneContainerTitle(): string {
		return this.name;
	}

	constructor(
		options: IExplorerViewPaneOptions,
		@IContextMenuService contextMenuService: IContextMenuService,
		@IViewDescriptorService viewDescriptorService: IViewDescriptorService,
		@IInstantiationService instantiationService: IInstantiationService,
		@IWorkspaceContextService private readonly contextService: IWorkspaceContextService,
		@IProgressService private readonly progressService: IProgressService,
		@IEditorService private readonly editorService: IEditorService,
		@IEditorResolverService private readonly editorResolverService: IEditorResolverService,
		@IWorkbenchLayoutService private readonly layoutService: IWorkbenchLayoutService,
		@IKeybindingService keybindingService: IKeybindingService,
		@IContextKeyService contextKeyService: IContextKeyService,
		@IConfigurationService configurationService: IConfigurationService,
		@ILabelService private readonly labelService: ILabelService,
		@IThemeService themeService: IWorkbenchThemeService,
		@ITelemetryService private readonly telemetryService: ITelemetryService,
		@IHoverService hoverService: IHoverService,
		@IExplorerService private readonly explorerService: IExplorerService,
		@IStorageService private readonly storageService: IStorageService,
		@IClipboardService private clipboardService: IClipboardService,
		@IFileService private readonly fileService: IFileService,
		@IUriIdentityService private readonly uriIdentityService: IUriIdentityService,
		@ICommandService protected readonly commandService: ICommandService,
		@IOpenerService openerService: IOpenerService,
		@IAccessibilityService private readonly accessibilityService: IAccessibilityService,
		@IEnvironmentService private readonly environmentService: IEnvironmentService,
		@IProjectNavigationService private readonly projectNavigationService: IProjectNavigationService,
		@IAdeProjectsService private readonly adeProjects: IAdeProjectsService,
	) {
		super(options, keybindingService, contextMenuService, configurationService, contextKeyService, viewDescriptorService, instantiationService, openerService, themeService, hoverService);

		this.projectTags = instantiationService.invokeFunction(acc => {
			try { return acc.get(IAdeProjectTagsService); } catch { return undefined; }
		});

		this.delegate = options.delegate;
		this.resourceContext = instantiationService.createInstance(ResourceContextKey);
		this._register(this.resourceContext);

		this.parentReadonlyContext = ExplorerResourceParentReadOnlyContext.bindTo(contextKeyService);
		this.folderContext = ExplorerFolderContext.bindTo(contextKeyService);
		this.readonlyContext = ExplorerResourceReadonlyContext.bindTo(contextKeyService);
		this.availableEditorIdsContext = ExplorerResourceAvailableEditorIdsContext.bindTo(contextKeyService);
		this.rootContext = ExplorerRootContext.bindTo(contextKeyService);
		this.projectPinnedContext = ProjectPinnedContext.bindTo(contextKeyService);
		this.projectStarredContext = ExplorerProjectStarredContext.bindTo(contextKeyService);
		this.resourceMoveableToTrash = ExplorerResourceMoveableToTrash.bindTo(contextKeyService);
		this.compressedFocusContext = ExplorerCompressedFocusContext.bindTo(contextKeyService);
		this.compressedFocusFirstContext = ExplorerCompressedFirstFocusContext.bindTo(contextKeyService);
		this.compressedFocusLastContext = ExplorerCompressedLastFocusContext.bindTo(contextKeyService);
		this.viewHasSomeCollapsibleRootItem = ViewHasSomeCollapsibleRootItemContext.bindTo(contextKeyService);
		this.viewVisibleContextKey = FoldersViewVisibleContext.bindTo(contextKeyService);

		this.explorerService.registerView(this);
		this._register(toDisposable(() => this.clearWorkspaceTitleContainer()));
		this._register(projectNavigationService.onDidChangeProject(() => {
			if (this.bodyDimension) {
				this.layoutBody(this.bodyDimension.height, this.bodyDimension.width);
			}
			if (this.tree) {
				void this.setTreeInput();
			}
		}));
		this._register(projectNavigationService.onDidChangeProjectOrder(() => {
			if (this.tree && Array.isArray(this.tree.getInput())) {
				this.tree.resort(undefined, false);
				this.tree.rerender();
				this.setContextKeys(this.tree.getFocus().at(0));
			}
		}));
	}

	get autoReveal() {
		return this._autoReveal;
	}

	set autoReveal(autoReveal: boolean | 'force' | 'focusNoScroll') {
		this._autoReveal = autoReveal;
	}

	get name(): string {
		return this.projectNavigationService.focusedProject?.name ?? nls.localize('projects', "Projects");
	}

	override get title(): string {
		return this.name;
	}

	override set title(_: string) {
		// noop
	}

	override get headerVisible(): boolean {
		return super.headerVisible;
	}

	override set headerVisible(visible: boolean) {
		super.headerVisible = visible;
		this.updateWorkspaceTitleCase();
	}

	override setVisible(visible: boolean): void {
		if (!visible) {
			this.clearWorkspaceTitleContainer();
		}
		this.viewVisibleContextKey.set(visible);
		super.setVisible(visible);
		if (visible) {
			this.updateWorkspaceTitleContainer();
		}
	}

	@memoize private get fileCopiedContextKey(): IContextKey<boolean> {
		return FileCopiedContext.bindTo(this.contextKeyService);
	}

	@memoize private get resourceCutContextKey(): IContextKey<boolean> {
		return ExplorerResourceCut.bindTo(this.contextKeyService);
	}

	// Split view methods

	protected override renderHeader(container: HTMLElement): void {
		super.renderHeader(container);

		// Expand on drag over
		this.dragHandler = new DelayedDragHandler(container, () => this.setExpanded(true));

		// eslint-disable-next-line no-restricted-syntax
		const titleElement = container.querySelector('.title') as HTMLElement;
		const setHeader = () => {
			titleElement.textContent = this.name;
			this.updateTitle(this.name);
			this.ariaHeaderLabel = nls.localize('explorerSection', "Explorer Section: {0}", this.name);
			titleElement.setAttribute('aria-label', this.ariaHeaderLabel);
		};

		this._register(this.contextService.onDidChangeWorkspaceName(() => {
			setHeader();
			this.updateWorkspaceTitleCase();
		}));
		this._register(this.contextService.onDidChangeWorkbenchState(() => this.updateWorkspaceTitleCase()));
		this._register(this.labelService.onDidChangeFormatters(setHeader));
		this._register(this.projectNavigationService.onDidChangeProject(() => { setHeader(); this.updateWorkspaceTitleCase(); }));
		setHeader();
	}

	private updateWorkspaceTitleContainer(): void {
		const workspaceTitleContainer = DOM.findParentWithClass(this.element, 'part') ?? undefined;
		if (this.workspaceTitleContainer !== workspaceTitleContainer) {
			this.workspaceTitleContainer?.classList.remove(PRESERVE_MERGED_WORKSPACE_NAME_CASE_CLASS);
			this.workspaceTitleContainer = workspaceTitleContainer;
		}
		this.updateWorkspaceTitleCase();
	}

	private clearWorkspaceTitleContainer(): void {
		this.workspaceTitleContainer?.classList.remove(PRESERVE_MERGED_WORKSPACE_NAME_CASE_CLASS);
		this.workspaceTitleContainer = undefined;
	}

	private updateWorkspaceTitleCase(): void {
		const preserveWorkspaceNameCase = !!this.projectNavigationService.focusedProject || shouldPreserveWorkspaceNameCase(this.contextService.getWorkbenchState(), this.contextService.getWorkspace(), this.environmentService);
		this.element.classList.toggle(PRESERVE_WORKSPACE_NAME_CASE_CLASS, preserveWorkspaceNameCase);
		this.workspaceTitleContainer?.classList.toggle(PRESERVE_MERGED_WORKSPACE_NAME_CASE_CLASS, preserveWorkspaceNameCase && this.isVisible() && !this.headerVisible);
	}

	protected override layoutBody(height: number, width: number): void {
		super.layoutBody(height, width);
		this.bodyDimension = new DOM.Dimension(width, height);
		const bannerHeight = this.tagFilterBanner && !this.tagFilterBanner.banner.hidden ? (this.tagFilterBanner.banner.offsetHeight || 24) : 0;
		this.tree.layout(Math.max(0, height - bannerHeight), width);
	}

	protected override renderBody(container: HTMLElement): void {
		super.renderBody(container);

		this.container = container;
		if (this.projectTags) {
			this.tagFilterBanner = this._register(createProjectTagFilterBanner(container, this.projectTags));
			this._register(this.projectTags.onDidChangeFilter(() => {
				void this.setTreeInput();
			}));
			this._register(this.projectTags.onDidChangeTags(() => {
				if (this.projectTags?.activeFilterTagId) {
					void this.setTreeInput();
				}
			}));
		}
		this.treeContainer = DOM.append(container, DOM.$('.explorer-folders-view'));

		this.createTree(this.treeContainer);

		this._register(this.labelService.onDidChangeFormatters(() => {
			this._onDidChangeTitleArea.fire();
		}));

		// Update configuration
		this.onConfigurationUpdated(undefined);

		// When the explorer viewer is loaded, listen to changes to the editor input
		this._register(this.editorService.onDidActiveEditorChange(() => {
			this.selectActiveFile();
		}));

		// Also handle configuration updates
		this._register(this.configurationService.onDidChangeConfiguration(e => this.onConfigurationUpdated(e)));

		this._register(this.onDidChangeBodyVisibility(async visible => {
			if (visible) {
				// Always refresh explorer when it becomes visible to compensate for missing file events #126817
				await this.setTreeInput();
				// Update the collapse / expand  button state
				this.updateAnyCollapsedContext();
				// Find resource to focus from active editor input if set
				this.selectActiveFile(true);
			}
		}));

		// Support for paste of files into explorer
		this._register(DOM.addDisposableListener(DOM.getWindow(this.container), DOM.EventType.PASTE, async event => {
			if (!this.hasFocus() || this.readonlyContext.get()) {
				return;
			}
			if (event.clipboardData?.files?.length) {
				await this.commandService.executeCommand('filesExplorer.paste', event.clipboardData?.files);
			}
		}));
	}

	override focus(): void {
		super.focus();
		this.tree.domFocus();

		if (this.tree.getFocusedPart() === AbstractTreePart.Tree) {
			const focused = this.tree.getFocus();
			if (focused.length === 1 && this._autoReveal) {
				this.tree.reveal(focused[0], 0.5);
			}
		}
	}

	hasFocus(): boolean {
		return DOM.isAncestorOfActiveElement(this.container);
	}

	getFocus(): ExplorerItem[] {
		return this.tree.getFocus();
	}

	focusNext(): void {
		this.tree.focusNext();
	}

	focusLast(): void {
		this.tree.focusLast();
	}

	getContext(respectMultiSelection: boolean): ExplorerItem[] {
		const focusedItems = this.tree.getFocusedPart() === AbstractTreePart.StickyScroll ?
			this.tree.getStickyScrollFocus() :
			this.tree.getFocus();
		if (focusedItems[0] instanceof SessionExplorerItem) { return []; }
		const context = getContext(focusedItems, this.tree.getSelection().filter(item => !(item instanceof SessionExplorerItem)), respectMultiSelection, this.renderer);
		const focusedProject = this.projectNavigationService.focusedProject;
		return !context.length && !respectMultiSelection && focusedProject ? [this.explorerService.findClosestRoot(focusedProject.uri)!] : context;
	}

	isItemVisible(item: ExplorerItem): boolean {
		// If filter is undefined it means the tree hasn't been rendered yet, so nothing is visible
		if (!this.filter) {
			return false;
		}
		return this.filter.filter(item, TreeVisibility.Visible);
	}

	isItemCollapsed(item: ExplorerItem): boolean {
		return this.tree.isCollapsed(item);
	}

	async setEditable(stat: ExplorerItem, isEditing: boolean): Promise<void> {
		if (stat instanceof SessionExplorerItem) {
			if (isEditing) {
				this.horizontalScrolling = this.tree.options.horizontalScrolling;
				if (this.horizontalScrolling) {
					this.tree.updateOptions({ horizontalScrolling: false });
				}
				if (stat.parent && this.tree.hasNode(stat.parent)) {
					await this.tree.expand(stat.parent);
				}
				this.treeContainer.classList.add('highlight');
				if (this.tree.hasNode(stat)) {
					this.tree.rerender(stat);
					this.tree.reveal(stat);
				}
			} else {
				if (this.horizontalScrolling !== undefined) {
					this.tree.updateOptions({ horizontalScrolling: this.horizontalScrolling });
				}
				this.horizontalScrolling = undefined;
				this.treeContainer.classList.remove('highlight');
				if (this.tree.hasNode(stat)) {
					this.tree.rerender(stat);
				}
				this.tree.domFocus();
			}
			return;
		}

		if (isEditing) {
			this.horizontalScrolling = this.tree.options.horizontalScrolling;

			if (this.horizontalScrolling) {
				this.tree.updateOptions({ horizontalScrolling: false });
			}

			await this.tree.expand(stat.parent!);
		} else {
			if (this.horizontalScrolling !== undefined) {
				this.tree.updateOptions({ horizontalScrolling: this.horizontalScrolling });
			}

			this.horizontalScrolling = undefined;
			this.treeContainer.classList.remove('highlight');
		}

		await this.refresh(false, stat.parent, false);

		if (isEditing) {
			this.treeContainer.classList.add('highlight');
			this.tree.reveal(stat);
		} else {
			this.tree.domFocus();
		}
	}

	private syncProjectRootHighlight(projectUri: URI | undefined): void {
		if (!projectUri || this.selectingFromTree.isOccupied) { return; }
		const { extUri } = this.uriIdentityService;
		if (!this.tree.getSelection().some(item => !extUri.isEqual(item.root.resource, projectUri))) { return; }
		const root = this.explorerService.roots.find(item => extUri.isEqual(item.resource, projectUri));
		if (root && this.tree.hasNode(root)) {
			this.tree.setSelection([root]);
		}
	}

	private async selectActiveFile(reveal = this._autoReveal): Promise<void> {
		const active = this.editorService.activeEditor;
		if (!active) { return; }
		const activeFile = EditorResourceAccessor.getCanonicalUri(active, { supportSideBySide: SideBySideEditor.PRIMARY });
		if (!activeFile || !this.contextService.getWorkspaceFolder(activeFile)) {
			// Opening a session in the already selected project emits no project change.
			this.syncProjectRootHighlight(this.projectNavigationService.selectedProject?.uri);
			return;
		}
		if (this._autoReveal) {
			const focus = this.tree.getFocus();
			const selection = this.tree.getSelection();
			if (focus.length === 1 && this.uriIdentityService.extUri.isEqual(focus[0].resource, activeFile) && selection.length === 1 && this.uriIdentityService.extUri.isEqual(selection[0].resource, activeFile)) {
				// No action needed, active file is already focused and selected
				return;
			}
			return this.explorerService.select(activeFile, reveal);
		}
	}

	private createTree(container: HTMLElement): void {
		this.filter = this.instantiationService.createInstance(FilesFilter);
		this._register(this.filter);
		this._register(this.filter.onDidChange(() => this.refresh(true)));
		const explorerLabels = this.instantiationService.createInstance(ResourceLabels, { onDidChangeVisibility: this.onDidChangeBodyVisibility });
		this._register(explorerLabels);

		this.findProvider = this.instantiationService.createInstance(ExplorerFindProvider, this.filter, () => this.tree);

		const updateWidth = (stat: ExplorerItem) => this.tree.updateWidth(stat);
		const projectIcons = this._register(new ProjectIcons(this.instantiationService, this.storageService));
		this.renderer = this.instantiationService.createInstance(FilesRenderer, explorerLabels, this.findProvider.highlightTree, updateWidth, projectIcons);
		this._register(this.renderer);

		this._register(createFileIconThemableTreeContainerScope(container, this.themeService));

		const isCompressionEnabled = () => {
			const configValue = this.configurationService.getValue<boolean>('explorer.compactFolders');
			// Disable compact folders when screen reader is optimized for better accessibility
			if (this.accessibilityService.isScreenReaderOptimized()) {
				return false;
			}
			return configValue;
		};

		const getFileNestingSettings = (item?: ExplorerItem) => this.configurationService.getValue<IFilesConfiguration>({ resource: item?.root.resource }).explorer.fileNesting;

		const source = this.source = this.instantiationService.createInstance(ExplorerDataSource, this.filter, this.findProvider);
		const sessions = this.instantiationService.invokeFunction(accessor => accessor.get(IAdeSessionsService));
		const selected = (item: ExplorerItem) => this.tree.getSelection().includes(item) &&
			this.uriIdentityService.extUri.isEqual(this.projectNavigationService.selectedProject?.uri, item.resource);
		this.tree = this.instantiationService.createInstance(WorkbenchCompressibleAsyncDataTree<ExplorerItem | ExplorerItem[], ExplorerItem, FuzzyScore>, 'FileExplorer', container, new ExplorerDelegate(), new ExplorerCompressionDelegate(), [this.renderer],
			source, {
			compressionEnabled: isCompressionEnabled(),
			accessibilityProvider: this.renderer,
			identityProvider,
			keyboardNavigationLabelProvider: {
				getKeyboardNavigationLabel: (stat: ExplorerItem) => {
					if (this.explorerService.isEditable(stat)) {
						return undefined;
					}

					return stat.name;
				},
				getCompressedNodeKeyboardNavigationLabel: (stats: ExplorerItem[]) => {
					if (stats.some(stat => this.explorerService.isEditable(stat))) {
						return undefined;
					}

					return stats.map(stat => stat.name).join('/');
				}
			},
			multipleSelectionSupport: true,
			filter: this.filter,
			sorter: this.instantiationService.createInstance(FileSorter),
			dnd: this.instantiationService.createInstance(FileDragAndDrop, (item) => this.isItemCollapsed(item)),
			collapseByDefault: (e) => {
				if (e instanceof SessionExplorerItem) { return source.desiredSessionCollapsed(e.node); }
				if (e instanceof ExplorerItem) {
					if (e.hasNests && getFileNestingSettings(e).expand) {
						return false;
					}
					if (this.findProvider.isShowingFilterResults()) {
						return false;
					}
				}
				return true;
			},
			autoExpandCompressedChildren: true,
			defaultIndent: 4,
			expandOnlyOnTwistieClick: item => item instanceof ExplorerItem && item.isRoot && !selected(item),
			stickyScrollToggleOnClick: item => !(item instanceof ExplorerItem && item.isRoot) || selected(item),
			paddingBottom: ExplorerDelegate.ITEM_HEIGHT,
			overrideStyles: this.getLocationBasedColors().listOverrideStyles,
			findProvider: this.findProvider,
		});
		this._register(this.tree);
		this.tree.updateOptions({ indent: 12 });
		this._register(projectIcons.onDidChange(() => this.tree.rerender()));
		this._register(this.themeService.onDidColorThemeChange(() => this.tree.rerender()));

		// Bind configuration
		const onDidChangeCompressionConfiguration = Event.filter(this.configurationService.onDidChangeConfiguration, e => e.affectsConfiguration('explorer.compactFolders'));
		this._register(onDidChangeCompressionConfiguration(_ => this.tree.updateOptions({ compressionEnabled: isCompressionEnabled() })));

		// Update compression when screen reader mode changes
		this._register(this.accessibilityService.onDidChangeScreenReaderOptimized(() => {
			this.tree.updateOptions({ compressionEnabled: isCompressionEnabled() });
		}));

		// Bind context keys
		FilesExplorerFocusedContext.bindTo(this.tree.contextKeyService);
		ExplorerFocusedContext.bindTo(this.tree.contextKeyService);

		// Update resource context based on focused element
		this._register(this.projectNavigationService.onDidChangeContents(async uri => {
			source.invalidateSessions();
			await this.setProjectExpanded(uri, true, true);
		}));
		let sessionClickUntil = 0;
		const refreshSessions = this._register(new RunOnceScheduler(() => {
			if (this.explorerService.getEditable()?.stat instanceof SessionExplorerItem) {
				refreshSessions.schedule(250);
				return;
			}
			// Don't replace a session row between the two clicks that open it.
			const remaining = sessionClickUntil - Date.now();
			if (remaining > 0) { refreshSessions.schedule(remaining); return; }
			for (const root of this.explorerService.roots) {
				if (this.projectNavigationService.showsSessions(root.resource) && this.tree.hasNode(root)) {
					void this.updateChildren(root, true, true);
				}
			}
		}, 150));
		const selection = new AdeSessionSelection(this.storageService);
		const outlineChanged = Event.filter(this.storageService.onDidChangeValue(StorageScope.PROFILE, ADE_SESSION_TREE_KEY, this._store), () => !source.isSessionCollapseEcho());
		this._register(Event.any(sessions.onDidChangeSessions, Event.signal(sessions.onDidRenameSession ?? Event.None), selection.onDidChange, outlineChanged)(() => {
			source.invalidateSessions();
			refreshSessions.schedule();
		}));
		const follow = this.selectingFromTree.makeExclusiveOrSkip((item: ExplorerItem) => {
			const project = item.root.resource;
			this.projectNavigationService.selectProject(project);
			this.adeProjects.selectProject(project);
		});
		this._register(this.projectNavigationService.onDidChangeSelectedProject(project => this.syncProjectRootHighlight(project?.uri)));
		this._register(this.tree.onDidChangeFocus(e => {
			this.onFocusChanged(e.elements);
			const item = e.elements[0];
			const event = e.browserEvent;
			if (item && event && DOM.isKeyboardEvent(event) && !event.shiftKey && !event.metaKey && !event.ctrlKey) {
				if (item.isRoot || this.tree.getSelection().some(selected => selected.root !== item.root)) {
					// Forwarding the keyboard event would also open the selected item.
					this.tree.setSelection([item]);
				}
				follow(item);
			}
		}));
		this._register(this.tree.onDidChangeSelection(e => {
			if (e.browserEvent && e.elements[0]) {
				follow(e.elements[0]);
			}
		}));
		this._register(this.tree.onMouseClick(e => {
			if (e.element) {
				if (e.element instanceof SessionExplorerItem) { sessionClickUntil = Date.now() + 350; }
				if (e.element.isRoot && !e.browserEvent.shiftKey && !e.browserEvent.metaKey && !e.browserEvent.ctrlKey) {
					const selection = this.tree.getSelection();
					if (selection.length !== 1 || selection[0] !== e.element) {
						this.tree.setSelection([e.element]);
					}
				}
				follow(e.element);
			}
		}));
		this.onFocusChanged([]);
		// Open when selecting via keyboard
		this._register(this.tree.onDidOpen(async e => {
			const element = e.element;
			if (!element) {
				return;
			}
			follow(element);
			if (element instanceof SessionExplorerItem) {
				if (DOM.isKeyboardEvent(e.browserEvent) || e.editorOptions.pinned) {
					await openAgentSessionInEditor(this.instantiationService, this.editorService, element.node.session, sessions);
				}
				return;
			}
			// Do not react if the user is expanding selection via keyboard.
			// Check if the item was previously also selected, if yes the user is simply expanding / collapsing current selection #66589.
			const shiftDown = DOM.isKeyboardEvent(e.browserEvent) && e.browserEvent.shiftKey;
			if (!shiftDown) {
				if (element.isDirectory || this.explorerService.isEditable(undefined)) {
					// Do not react if user is clicking on explorer items while some are being edited #70276
					// Do not react if clicking on directories
					return;
				}
				this.telemetryService.publicLog2<WorkbenchActionExecutedEvent, WorkbenchActionExecutedClassification>('workbenchActionExecuted', { id: 'workbench.files.openFile', from: 'explorer' });
				try {
					this.delegate?.willOpenElement(e.browserEvent);
					await this.editorService.openEditor({ resource: element.resource, options: { preserveFocus: e.editorOptions.preserveFocus, pinned: e.editorOptions.pinned, source: EditorOpenSource.USER } }, e.sideBySide ? SIDE_GROUP : ACTIVE_GROUP);
				} finally {
					this.delegate?.didOpenElement();
				}
			}
		}));

		this._register(this.tree.onContextMenu(e => this.onContextMenu(e)));

		this._register(DOM.addDisposableListener(this.treeContainer, DOM.EventType.KEY_DOWN, e => {
			if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey || e.key !== 'F2') {
				return;
			}
			if (DOM.isEditableElement(e.target as HTMLElement) || this.explorerService.isEditable(undefined)) {
				return;
			}
			const focused = this.tree.getFocus()[0];
			if (focused instanceof SessionExplorerItem) {
				DOM.EventHelper.stop(e, true);
				this.startRenameSession(focused);
			}
		}));

		this._register(this.tree.onDidScroll(async e => {
			const editable = this.explorerService.getEditable();
			if (e.scrollTopChanged && editable && this.tryGetRelativeTop(editable.stat) === null) {
				await editable.data.onFinish('', false);
			}
		}));

		this._register(this.tree.onDidChangeCollapseState(e => {
			const element = e.node.element?.element;
			if (element instanceof SessionExplorerItem && !this.syncingSessionCollapse) {
				sessionClickUntil = Date.now() + 350;
				void source.setSessionCollapsed(element.node.key, e.node.collapsed);
			}
			if (element) {
				const navigationControllers = this.renderer.getCompressedNavigationController(Array.isArray(element) ? element[0] : element);
				navigationControllers?.forEach(controller => controller.updateCollapsed(e.node.collapsed));
			}
			// Update showing expand / collapse button
			this.updateAnyCollapsedContext();
		}));

		this.updateAnyCollapsedContext();

		this._register(this.tree.onMouseDblClick(e => {
			// If empty space is clicked, and not scrolling by page enabled #173261
			const scrollingByPage = this.configurationService.getValue<boolean>('workbench.list.scrollByPage');
			if (e.element === null && !scrollingByPage) {
				// click in empty area -> create a new file #116676
				this.commandService.executeCommand(NEW_FILE_COMMAND_ID);
			}
		}));

		// save view state
		this._register(this.storageService.onWillSaveState(() => {
			this.storeTreeViewState();
		}));
	}

	// React on events

	private onConfigurationUpdated(event: IConfigurationChangeEvent | undefined): void {
		if (!event || event.affectsConfiguration('explorer.autoReveal')) {
			const configuration = this.configurationService.getValue<IFilesConfiguration>();
			this._autoReveal = configuration?.explorer?.autoReveal;
		}

		// Push down config updates to components of viewer
		if (event && (event.affectsConfiguration('explorer.decorations.colors') || event.affectsConfiguration('explorer.decorations.badges'))) {
			this.refresh(true);
		}
	}

	private storeTreeViewState() {
		if (this.tree?.getInput()) {
			this.storageService.store(this.treeStateStorageKey, JSON.stringify(this.tree.getViewState()), StorageScope.WORKSPACE, StorageTarget.MACHINE);
		}
	}

	private setContextKeys(stat: ExplorerItem | null | undefined): void {
		const folders = this.contextService.getWorkspace().folders;
		const resource = stat ? stat.resource : this.projectNavigationService.focusedProject?.uri ?? folders[folders.length - 1].uri;
		stat = stat || this.explorerService.findClosest(resource);
		this.resourceContext.set(resource);
		this.folderContext.set(!!stat && stat.isDirectory);
		this.readonlyContext.set(!!stat && !!stat.isReadonly);
		this.parentReadonlyContext.set(Boolean(stat?.parent?.isReadonly));
		this.rootContext.set(!!stat && stat.isRoot);
		this.projectPinnedContext.set(!!stat && stat.isRoot && this.projectNavigationService.isPinned(stat.resource));
		this.projectStarredContext.set(!!stat && stat.isRoot && Boolean(this.projectTags?.isStarred(stat.resource)));

		if (resource) {
			const overrides = resource ? this.editorResolverService.getEditors(resource).map(editor => editor.id) : [];
			this.availableEditorIdsContext.set(overrides.join(','));
		} else {
			this.availableEditorIdsContext.reset();
		}
	}

	async setProjectExpanded(uri: URI, expand: boolean, refresh = false): Promise<void> {
		const root = this.explorerService.findClosestRoot(uri);
		if (!root || !this.tree.hasNode(root)) { return; }
		if (refresh) { await this.updateChildren(root, true, true); }
		if (expand) { await this.tree.expand(root); }
		else { this.tree.collapse(root); }
	}

	private startRenameSession(stat: SessionExplorerItem): void {
		const sessions = this.instantiationService.invokeFunction(a => a.get(IAdeSessionsService));
		const currentTitle = sessions.getSessionTitle?.(stat.resource) ?? stat.name;
		void this.explorerService.setEditable(stat, {
			validationMessage: value => !value.trim()
				? { content: adeBi('Session name cannot be empty.', '会话名称不能为空。'), severity: Severity.Error }
				: null,
			onFinish: async (value, success) => {
				await this.explorerService.setEditable(stat, null);
				const trimmed = value.trim();
				if (success && trimmed && trimmed !== currentTitle) {
					await sessions.rename(stat.node.session, trimmed);
				}
			},
		});
	}

	private async onContextMenu(e: ITreeContextMenuEvent<ExplorerItem>): Promise<void> {
		if (DOM.isEditableElement(e.browserEvent.target as HTMLElement)) {
			return;
		}

		const stat = e.element;
		if (stat instanceof SessionExplorerItem) {
			const uri = stat.node.key;
			this.contextMenuService.showContextMenu({
				getAnchor: () => e.anchor,
				getActions: () => [
					toAction({ id: 'session.open', label: nls.localize('openSession', "Open Session"), run: () => this.commandService.executeCommand('aexus.ade.control', ['session', 'open', uri]) }),
					toAction({
						id: 'session.rename', label: adeBi('Rename…', '重命名…'),
						run: () => this.startRenameSession(stat),
					}),
					sessionCategoryMenu(this.instantiationService, uri),
					toAction({ id: 'session.ask', label: nls.localize('askSecretary', "Ask Secretary About This Session…"), run: () => this.commandService.executeCommand('workbench.action.ade.openSecretary', uri) }),
					toAction({ id: 'session.hide', label: nls.localize('hideSession', "Remove from Project Tree"), run: () => new AdeSessionSelection(this.storageService).remove(stat.resource, true) }),
				],
			});
			return;
		}
		if (stat && !this.tree.getSelection().includes(stat)) {
			// Do not forward the keyboard event: selecting the context-menu target must not open it.
			this.tree.setSelection([stat]);
		}

		let anchor = e.anchor;

		// Adjust for compressed folders (except when mouse is used)
		if (DOM.isHTMLElement(anchor)) {
			if (stat) {
				const controllers = this.renderer.getCompressedNavigationController(stat);

				if (controllers && controllers.length > 0) {
					if (DOM.isKeyboardEvent(e.browserEvent) || isCompressedFolderName(e.browserEvent.target)) {
						anchor = controllers[0].labels[controllers[0].index];
					} else {
						controllers.forEach(controller => controller.last());
					}
				}
			}
		}

		// update dynamic contexts
		this.fileCopiedContextKey.set(await this.clipboardService.hasResources());
		this.setContextKeys(stat);

		const selection = this.tree.getSelection();
		if (stat && stat.isRoot && this.projectTags) {
			const selectedRoots = selection && selection.indexOf(stat) >= 0
				? selection.filter((item): item is ExplorerItem => item instanceof ExplorerItem && item.isRoot).map(item => item.resource)
				: [stat.resource];
			this.refreshProjectTagSubmenu(selectedRoots.length ? selectedRoots : [stat.resource], DOM.isHTMLElement(anchor) ? anchor : this.element);
		}

		const roots = this.explorerService.roots; // If the click is outside of the elements pass the root resource if there is only one root. If there are multiple roots pass empty object.
		let arg: URI | {};
		if (stat instanceof ExplorerItem) {
			const compressedControllers = this.renderer.getCompressedNavigationController(stat);
			arg = compressedControllers?.length ? compressedControllers[0].current.resource : stat.resource;
		} else {
			arg = this.projectNavigationService.focusedProject?.uri ?? (roots.length === 1 ? roots[0].resource : {});
		}

		this.contextMenuService.showContextMenu({
			menuId: MenuId.ExplorerContext,
			menuActionOptions: { arg, shouldForwardArgs: true },
			contextKeyService: this.tree.contextKeyService,
			getAnchor: () => anchor,
			onHide: (wasCancelled?: boolean) => {
				if (wasCancelled) {
					this.tree.domFocus();
				}
			},
			getActionsContext: () => stat && selection && selection.indexOf(stat) >= 0
				? selection.map((fs: ExplorerItem) => fs.resource)
				: stat instanceof ExplorerItem ? [stat.resource] : []
		});
	}

	private onFocusChanged(elements: readonly ExplorerItem[]): void {
		const stat = elements.at(0);
		this.setContextKeys(stat);

		if (stat) {
			const enableTrash = Boolean(this.configurationService.getValue<IFilesConfiguration>().files?.enableTrash);
			const hasCapability = this.fileService.hasCapability(stat.resource, FileSystemProviderCapabilities.Trash);
			this.resourceMoveableToTrash.set(enableTrash && hasCapability);
		} else {
			this.resourceMoveableToTrash.reset();
		}

		const compressedNavigationControllers = stat && this.renderer.getCompressedNavigationController(stat);

		if (!compressedNavigationControllers) {
			this.compressedFocusContext.set(false);
			return;
		}

		this.compressedFocusContext.set(true);
		compressedNavigationControllers.forEach(controller => {
			this.updateCompressedNavigationContextKeys(controller);
		});
	}

	// General methods

	/**
	 * Safely queries the file explorer tree for the relative top of an element.
	 *
	 * `hasNode()` and `getRelativeTop()` consult different internal maps in the
	 * compressible async data tree. During an async refresh (e.g. when the
	 * underlying file system provider changes, or file nesting settings update)
	 * there is a microtask gap where one map has been updated but the other has
	 * not. In that window `getRelativeTop()` can throw
	 * `TreeError [FileExplorer] Tree element not found` (issue #188365) even
	 * though the caller reasonably believed the element was still present.
	 *
	 * Treat such a failure as "not currently visible" so that callers fall back
	 * to their not-visible branch (e.g. finishing editable state, or calling
	 * `reveal()`), which is safe when the element is still in the data source
	 * even if the view has not caught up yet.
	 */
	private tryGetRelativeTop(element: ExplorerItem): number | null {
		if (!this.tree) {
			return null;
		}

		try {
			return this.tree.getRelativeTop(element);
		} catch {
			return null;
		}
	}

	/**
	 * Refresh the contents of the explorer to get up to date data from the disk about the file structure.
	 * If the item is passed we refresh only that level of the tree, otherwise we do a full refresh.
	 */
	refresh(recursive: boolean, item?: ExplorerItem, cancelEditing: boolean = true): Promise<void> {
		if (!this.tree || !this.isBodyVisible() || (item && !this.tree.hasNode(item)) || (this.findProvider?.isShowingFilterResults() && recursive)) {
			// Tree node doesn't exist yet, when it becomes visible we will refresh
			return Promise.resolve(undefined);
		}

		if (cancelEditing && this.explorerService.isEditable(undefined)) {
			this.tree.domFocus();
		}

		const toRefresh = item || this.tree.getInput();
		return toRefresh ? this.updateChildren(toRefresh, recursive, !!item) : Promise.resolve();
	}

	private async updateChildren(input: ExplorerItem | ExplorerItem[], recursive: boolean, rerender: boolean): Promise<void> {
		await this.tree.updateChildren(input, recursive, rerender);
		await this.syncSessionCollapse(input);
	}

	private async syncSessionCollapse(input: ExplorerItem | ExplorerItem[]): Promise<void> {
		// Explorer view state can predate the outline, including after a CLI move.
		const sync = async (parent: ExplorerItem): Promise<void> => {
			for (const { element } of this.tree.getNode(parent).children) {
				if (!(element instanceof SessionExplorerItem) || !element.node.children.length || !this.tree.hasNode(element)) { continue; }
				if (this.source.desiredSessionCollapsed(element.node)) {
					this.tree.collapse(element);
				} else {
					if (this.tree.isCollapsed(element)) { await this.tree.expand(element); }
					await sync(element);
				}
			}
		};
		this.syncingSessionCollapse++;
		try {
			for (const root of Array.isArray(input) ? input : [input]) {
				if (root.isRoot && this.projectNavigationService.showsSessions(root.resource) && this.tree.hasNode(root)) {
					await sync(root);
				}
			}
		} finally {
			this.syncingSessionCollapse--;
		}
	}

	override getOptimalWidth(): number {
		const parentNode = this.tree.getHTMLElement();
		// eslint-disable-next-line no-restricted-syntax
		const childNodes = ([] as HTMLElement[]).slice.call(parentNode.querySelectorAll('.explorer-item .label-name')); // select all file labels

		return DOM.getLargestChildWidth(parentNode, childNodes);
	}

	setTreeInput(): Promise<void> {
		return this.setTreeInputSequencer.queue(() => this.doSetTreeInput());
	}

	private async doSetTreeInput(): Promise<void> {
		if (!this.isBodyVisible()) {
			return;
		}

		const initialInputSetup = !this.tree.getInput();
		if (initialInputSetup) {
			perf.mark('code/willResolveExplorer');
		}
		const project = this.projectNavigationService.focusedProject;
		const focusedRoot = project && this.explorerService.roots.find(root => this.uriIdentityService.extUri.isEqual(root.resource, project.uri));
		const activeTag = !focusedRoot ? this.projectTags?.activeFilterTagId : undefined;
		const filteredRoots = activeTag && this.projectTags
			? this.explorerService.roots.filter(root => this.projectTags!.hasTag(root.resource, activeTag))
			: this.explorerService.roots;
		const input = focusedRoot || filteredRoots;
		this.tagFilterBanner?.update(filteredRoots.length, this.explorerService.roots.length, Boolean(focusedRoot));
		if (this.treeContainer) {
			this.treeContainer.hidden = Boolean(activeTag && this.explorerService.roots.length > 0 && filteredRoots.length === 0);
		}
		if (this.bodyDimension) {
			const bannerHeight = this.tagFilterBanner && !this.tagFilterBanner.banner.hidden ? (this.tagFilterBanner.banner.offsetHeight || 24) : 0;
			this.tree.layout(Math.max(0, this.bodyDimension.height - bannerHeight), this.bodyDimension.width);
		}
		const stateKey = focusedRoot ? `${ExplorerView.TREE_VIEW_STATE_STORAGE_KEY}.${focusedRoot.resource.toString()}` : ExplorerView.TREE_VIEW_STATE_STORAGE_KEY;
		const changedScope = stateKey !== this.treeStateStorageKey;
		if (changedScope) {
			this.storeTreeViewState();
			this.treeStateStorageKey = stateKey;
		}

		let viewState: IAsyncDataTreeViewState | undefined;
		if (this.tree?.getInput() && !changedScope) {
			viewState = this.tree.getViewState();
		} else {
			const rawViewState = this.storageService.get(stateKey, StorageScope.WORKSPACE);
			if (rawViewState) {
				viewState = JSON.parse(rawViewState);
			}
		}

		const previousInput = this.tree.getInput();
		const promise = this.tree.setInput(input, viewState).then(async () => {
			if (!previousInput && Array.isArray(input) && input.length === 1 && this.configurationService.getValue<IFilesConfiguration>().explorer.expandSingleFolderWorkspaces) {
				await this.tree.expand(input[0]).catch(() => { });
			}
			await this.syncSessionCollapse(input);
			if (initialInputSetup) {
				perf.mark('code/didResolveExplorer');
			}
			this.storeTreeViewState();
		});

		this.progressService.withProgress({
			location: ProgressLocation.Explorer,
			delay: this.layoutService.isRestored() ? 800 : 1500 // reduce progress visibility when still restoring
		}, _progress => promise);

		await promise;
	}

	private refreshProjectTagSubmenu(targets: readonly URI[], anchor: HTMLElement): void {
		const tagsService = this.projectTags;
		if (!tagsService) { return; }
		const subStore = new DisposableStore();
		this.tagSubmenuDisposables.value = subStore;
		const allTags = tagsService.getAllTags();
		const builtins = allTags.filter(t => t.builtin);
		const customs = allTags.filter(t => !t.builtin);
		const hasAnyTag = targets.some(uri => tagsService.getTagIdsForProject(uri).length > 0);

		const registerTagToggle = (tagId: string, label: string, groupName: string, order: number) => {
			const cmdId = `workbench.action.projects.toggleTag.${tagId}`;
			const isChecked = targets.length > 0 && targets.every(uri => tagsService.hasTag(uri, tagId));
			subStore.add(CommandsRegistry.registerCommand(cmdId, () => {
				tagsService.toggleTag(targets, tagId);
			}));
			subStore.add(MenuRegistry.appendMenuItem(ExplorerProjectTagsSubmenuId, {
				command: {
					id: cmdId,
					title: label,
					toggled: isChecked ? ContextKeyExpr.true() : ContextKeyExpr.false(),
				},
				group: groupName,
				order,
			}));
		};

		builtins.forEach((tag, idx) => registerTagToggle(tag.id, tag.label, '1_builtin', idx));
		customs.forEach((tag, idx) => registerTagToggle(tag.id, tag.label, '2_custom', idx));

		const createCmdId = 'workbench.action.projects.tag.createInline';
		subStore.add(CommandsRegistry.registerCommand(createCmdId, () => {
			promptCreateProjectTag(anchor, tagsService, targets);
		}));
		subStore.add(MenuRegistry.appendMenuItem(ExplorerProjectTagsSubmenuId, {
			command: { id: createCmdId, title: adeBi('New Tag…', '新建标签…') },
			group: '3_manage',
			order: 1,
		}));

		if (hasAnyTag) {
			const clearCmdId = 'workbench.action.projects.tag.clearTargets';
			subStore.add(CommandsRegistry.registerCommand(clearCmdId, () => {
				tagsService.clearTags(targets);
			}));
			subStore.add(MenuRegistry.appendMenuItem(ExplorerProjectTagsSubmenuId, {
				command: { id: clearCmdId, title: adeBi('Clear Tags', '清除标签') },
				group: '3_manage',
				order: 2,
			}));
		}
	}

	openTagFilterMenu(): void {
		if (!this.projectTags) { return; }
		showProjectTagFilterMenu(this.element, this.contextMenuService, this.projectTags, this.explorerService.roots.map(r => r.resource));
	}

	public async selectResource(resource: URI | undefined, reveal = this._autoReveal, retry = 0): Promise<void> {
		// do no retry more than once to prevent infinite loops in cases of inconsistent model
		if (retry === 2) {
			return;
		}

		if (!resource || !this.isBodyVisible()) {
			return;
		}
		const project = this.projectNavigationService.focusedProject;
		if (project && !this.uriIdentityService.extUri.isEqualOrParent(resource, project.uri)) {
			return;
		}

		// If something is refreshing the explorer, we must await it or else a selection race condition can occur
		await this.setTreeInputSequencer.queue(() => Promise.resolve());

		// Expand all stats in the parent chain.
		let item: ExplorerItem | null = this.explorerService.findClosestRoot(resource);
		if (item && this.projectNavigationService.showsSessions(item.resource)) { return; }

		while (item && item.resource.toString() !== resource.toString()) {
			try {
				await this.tree.expand(item);
			} catch (e) {
				return this.selectResource(resource, reveal, retry + 1);
			}
			if (!item.children.size) {
				item = null;
			} else {
				for (const child of item.children.values()) {
					if (this.uriIdentityService.extUri.isEqualOrParent(resource, child.resource)) {
						item = child;
						break;
					}
					item = null;
				}
			}
		}

		if (item) {
			if (item === this.tree.getInput()) {
				this.tree.setFocus([]);
				this.tree.setSelection([]);
				return;
			}

			try {
				// We must expand the nest to have it be populated in the tree
				if (item.nestedParent) {
					await this.tree.expand(item.nestedParent);
				}

				if ((reveal === true || reveal === 'force') && this.tree.getRelativeTop(item) === null) {
					// Don't scroll to the item if it's already visible, or if set not to.
					this.tree.reveal(item, 0.5);
				}

				this.tree.setFocus([item]);
				this.tree.setSelection([item]);
			} catch (e) {
				// Element might not be in the tree, try again and silently fail
				return this.selectResource(resource, reveal, retry + 1);
			}
		}
	}

	itemsCopied(stats: ExplorerItem[], cut: boolean, previousCut: ExplorerItem[] | undefined): void {
		this.fileCopiedContextKey.set(stats.length > 0);
		this.resourceCutContextKey.set(cut && stats.length > 0);
		previousCut?.forEach(item => this.tree.rerender(item));
		if (cut) {
			stats.forEach(s => this.tree.rerender(s));
		}
	}

	expandAll(): void {
		if (this.explorerService.isEditable(undefined)) {
			this.tree.domFocus();
		}

		this.tree.expandAll();
	}

	collapseAll(): void {
		if (this.explorerService.isEditable(undefined)) {
			this.tree.domFocus();
		}

		const treeInput = this.tree.getInput();
		if (Array.isArray(treeInput)) {
			const childrenOnly = hasExpandedRootChild(this.tree, treeInput);
			for (const folder of treeInput) {
				if (!this.tree.hasNode(folder)) { continue; }
				if (this.projectNavigationService.showsSessions(folder.resource)) {
					this.tree.collapse(folder);
				} else if (childrenOnly) {
					folder.children.forEach(child => this.tree.hasNode(child) && this.tree.collapse(child, true));
				} else {
					this.tree.collapse(folder, true);
				}
			}
			return;
		}

		this.syncingSessionCollapse++;
		try {
			this.tree.collapseAll();
		} finally {
			this.syncingSessionCollapse--;
		}
	}

	previousCompressedStat(): void {
		const focused = this.tree.getFocus();
		if (!focused.length) {
			return;
		}

		const compressedNavigationControllers = this.renderer.getCompressedNavigationController(focused[0])!;
		compressedNavigationControllers.forEach(controller => {
			controller.previous();
			this.updateCompressedNavigationContextKeys(controller);
		});
	}

	nextCompressedStat(): void {
		const focused = this.tree.getFocus();
		if (!focused.length) {
			return;
		}

		const compressedNavigationControllers = this.renderer.getCompressedNavigationController(focused[0])!;
		compressedNavigationControllers.forEach(controller => {
			controller.next();
			this.updateCompressedNavigationContextKeys(controller);
		});
	}

	firstCompressedStat(): void {
		const focused = this.tree.getFocus();
		if (!focused.length) {
			return;
		}

		const compressedNavigationControllers = this.renderer.getCompressedNavigationController(focused[0])!;
		compressedNavigationControllers.forEach(controller => {
			controller.first();
			this.updateCompressedNavigationContextKeys(controller);
		});
	}

	lastCompressedStat(): void {
		const focused = this.tree.getFocus();
		if (!focused.length) {
			return;
		}

		const compressedNavigationControllers = this.renderer.getCompressedNavigationController(focused[0])!;
		compressedNavigationControllers.forEach(controller => {
			controller.last();
			this.updateCompressedNavigationContextKeys(controller);
		});
	}

	private updateCompressedNavigationContextKeys(controller: ICompressedNavigationController): void {
		this.compressedFocusFirstContext.set(controller.index === 0);
		this.compressedFocusLastContext.set(controller.index === controller.count - 1);
	}

	private updateAnyCollapsedContext(): void {
		const treeInput = this.tree.getInput();
		if (treeInput === undefined) {
			return;
		}
		const treeInputArray = Array.isArray(treeInput) ? treeInput : Array.from(treeInput.children.values());
		// Has collapsible root when anything is expanded
		this.viewHasSomeCollapsibleRootItem.set(hasExpandedNode(this.tree, treeInputArray));
		// synchronize state to cache
		this.storeTreeViewState();
	}

	hasPhantomElements(): boolean {
		return !!this.findProvider?.isShowingFilterResults();
	}

	override dispose(): void {
		this.storeTreeViewState();
		this.dragHandler?.dispose();
		super.dispose();
	}
}

export { createFileIconThemableTreeContainerScope } from '../../../../browser/labels.js';

const CanCreateContext = ContextKeyExpr.or(
	// Folder: can create unless readonly
	ContextKeyExpr.and(ExplorerFolderContext, ExplorerResourceWritableContext),
	// File: can create unless parent is readonly
	ContextKeyExpr.and(ExplorerFolderContext.toNegated(), ExplorerResourceParentReadOnlyContext.toNegated())
);

registerAction2(class extends Action2 {
	constructor() {
		super({
			id: 'workbench.files.action.createFileFromExplorer',
			title: nls.localize('createNewFile', "New File..."),
			f1: false,
			icon: Codicon.newFile,
			precondition: CanCreateContext,
			menu: {
				id: MenuId.ViewTitle,
				group: 'navigation',
				when: ContextKeyExpr.equals('view', VIEW_ID),
				order: 10
			}
		});
	}

	run(accessor: ServicesAccessor): void {
		const commandService = accessor.get(ICommandService);
		commandService.executeCommand(NEW_FILE_COMMAND_ID);
	}
});

registerAction2(class extends Action2 {
	constructor() {
		super({
			id: 'workbench.files.action.createFolderFromExplorer',
			title: nls.localize('createNewFolder', "New Folder..."),
			f1: false,
			icon: Codicon.newFolder,
			precondition: CanCreateContext,
			menu: {
				id: MenuId.ViewTitle,
				group: 'navigation',
				when: ContextKeyExpr.equals('view', VIEW_ID),
				order: 20
			}
		});
	}

	run(accessor: ServicesAccessor): void {
		const commandService = accessor.get(ICommandService);
		commandService.executeCommand(NEW_FOLDER_COMMAND_ID);
	}
});

registerAction2(class extends Action2 {
	constructor() {
		super({
			id: 'workbench.files.action.filterProjectsByTag',
			title: nls.localize2('filterProjectsByTag', "Filter Projects by Tag"),
			f1: false,
			icon: Codicon.tag,
			toggled: AdeProjectTagFilterActiveContext,
			menu: {
				id: MenuId.ViewTitle,
				group: 'navigation',
				when: ContextKeyExpr.equals('view', VIEW_ID),
				order: 25,
			},
		});
	}

	run(accessor: ServicesAccessor): void {
		const viewsService = accessor.get(IViewsService);
		const view = viewsService.getViewWithId(VIEW_ID);
		if (view !== null) {
			(view as ExplorerView).openTagFilterMenu();
		}
	}
});

registerAction2(class extends Action2 {
	constructor() {
		super({
			id: 'workbench.files.action.refreshFilesExplorer',
			title: nls.localize2('refreshExplorer', "Refresh Explorer"),
			f1: true,
			icon: Codicon.refresh,
			menu: {
				id: MenuId.ViewTitle,
				group: 'navigation',
				when: ContextKeyExpr.equals('view', VIEW_ID),
				order: 30,
			},
			metadata: {
				description: nls.localize2('refreshExplorerMetadata', "Forces a refresh of the Explorer.")
			},
			precondition: ExplorerFindProviderActive.negate()
		});
	}

	async run(accessor: ServicesAccessor): Promise<void> {
		const viewsService = accessor.get(IViewsService);
		const explorerService = accessor.get(IExplorerService);
		await viewsService.openView(VIEW_ID);
		await explorerService.refresh();
	}
});

registerAction2(class extends Action2 {
	constructor() {
		super({
			id: 'workbench.files.action.collapseExplorerFolders',
			title: nls.localize2('collapseExplorerFolders', "Collapse Folders in Explorer"),
			f1: true,
			icon: Codicon.collapseAll,
			menu: {
				id: MenuId.ViewTitle,
				group: 'navigation',
				when: ContextKeyExpr.equals('view', VIEW_ID),
				order: 40
			},
			metadata: {
				description: nls.localize2('collapseExplorerFoldersMetadata', "Folds all folders in the Explorer.")
			}
		});
	}

	run(accessor: ServicesAccessor) {
		const viewsService = accessor.get(IViewsService);
		const view = viewsService.getViewWithId(VIEW_ID);
		if (view !== null) {
			const explorerView = view as ExplorerView;
			explorerView.collapseAll();
		}
	}
});
