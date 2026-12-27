/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import './media/projectNavigation.css';
import * as nls from '../../../../nls.js';
import { $, append, DisposableResizeObserver, getWindow } from '../../../../base/browser/dom.js';
import { BaseActionViewItem, IBaseActionViewItemOptions } from '../../../../base/browser/ui/actionbar/actionViewItems.js';
import { IAction } from '../../../../base/common/actions.js';
import { Emitter, Event } from '../../../../base/common/event.js';
import { Disposable } from '../../../../base/common/lifecycle.js';
import { ToggleAutoSaveAction, FocusFilesExplorer, GlobalCompareResourcesAction, ShowActiveFileInExplorer, CompareWithClipboardAction, NEW_FILE_COMMAND_ID, NEW_FILE_LABEL, NEW_FOLDER_COMMAND_ID, NEW_FOLDER_LABEL, TRIGGER_RENAME_LABEL, MOVE_FILE_TO_TRASH_LABEL, COPY_FILE_LABEL, PASTE_FILE_LABEL, FileCopiedContext, renameHandler, moveFileToTrashHandler, copyFileHandler, pasteFileHandler, deleteFileHandler, cutFileHandler, DOWNLOAD_COMMAND_ID, openFilePreserveFocusHandler, DOWNLOAD_LABEL, OpenActiveFileInEmptyWorkspace, UPLOAD_COMMAND_ID, UPLOAD_LABEL, CompareNewUntitledTextFilesAction, SetActiveEditorReadonlyInSession, SetActiveEditorWriteableInSession, ToggleActiveEditorReadonlyInSession, ResetActiveEditorReadonlyInSession } from './fileActions.js';
import { revertLocalChangesCommand, acceptLocalChangesCommand, CONFLICT_RESOLUTION_CONTEXT } from './editors/textFileSaveErrorHandler.js';
import { IActionViewItemService } from '../../../../platform/actions/browser/actionViewItemService.js';
import { Action2, MenuId, MenuRegistry, registerAction2 } from '../../../../platform/actions/common/actions.js';
import { ICommandAction } from '../../../../platform/action/common/action.js';
import { KeyMod, KeyCode } from '../../../../base/common/keyCodes.js';
import { openWindowCommand, newWindowCommand } from './fileCommands.js';
import { COPY_PATH_COMMAND_ID, REVEAL_IN_EXPLORER_COMMAND_ID, OPEN_TO_SIDE_COMMAND_ID, REVERT_FILE_COMMAND_ID, SAVE_FILE_COMMAND_ID, SAVE_FILE_LABEL, SAVE_FILE_AS_COMMAND_ID, SAVE_FILE_AS_LABEL, SAVE_ALL_IN_GROUP_COMMAND_ID, OpenEditorsGroupContext, COMPARE_WITH_SAVED_COMMAND_ID, COMPARE_RESOURCE_COMMAND_ID, SELECT_FOR_COMPARE_COMMAND_ID, ResourceSelectedForCompareContext, OpenEditorsDirtyEditorContext, COMPARE_SELECTED_COMMAND_ID, REMOVE_ROOT_FOLDER_COMMAND_ID, REMOVE_ROOT_FOLDER_LABEL, DELETE_ROOT_FOLDER_COMMAND_ID, DELETE_ROOT_FOLDER_LABEL, SAVE_FILES_COMMAND_ID, COPY_RELATIVE_PATH_COMMAND_ID, SAVE_FILE_WITHOUT_FORMATTING_COMMAND_ID, SAVE_FILE_WITHOUT_FORMATTING_LABEL, OpenEditorsReadonlyEditorContext, OPEN_WITH_EXPLORER_COMMAND_ID, NEW_UNTITLED_FILE_COMMAND_ID, NEW_UNTITLED_FILE_LABEL, SAVE_ALL_COMMAND_ID, OpenEditorsSelectedFileOrUntitledContext } from './fileConstants.js';
import { CommandsRegistry, ICommandHandler, ICommandService } from '../../../../platform/commands/common/commands.js';
import { ContextKeyExpr, ContextKeyExpression } from '../../../../platform/contextkey/common/contextkey.js';
import { KeybindingsRegistry, KeybindingWeight } from '../../../../platform/keybinding/common/keybindingsRegistry.js';
import { FilesExplorerFocusCondition, ExplorerRootContext, ExplorerFolderContext, ExplorerResourceWritableContext, ExplorerResourceCut, ExplorerResourceMoveableToTrash, ExplorerResourceAvailableEditorIdsContext, FoldersViewVisibleContext, VIEW_ID } from '../common/files.js';
import { ADD_ROOT_FOLDER_COMMAND_ID, ADD_ROOT_FOLDER_LABEL, PICK_WORKSPACE_FOLDER_COMMAND_ID } from '../../../browser/actions/workspaceCommands.js';
import { CLOSE_SAVED_EDITORS_COMMAND_ID, CLOSE_EDITORS_IN_GROUP_COMMAND_ID, CLOSE_EDITOR_COMMAND_ID, CLOSE_OTHER_EDITORS_IN_GROUP_COMMAND_ID, REOPEN_WITH_COMMAND_ID } from '../../../browser/parts/editor/editorCommands.js';
import { AutoSaveAfterShortDelayContext } from '../../../services/filesConfiguration/common/filesConfigurationService.js';
import { WorkbenchListDoubleSelection } from '../../../../platform/list/browser/listService.js';
import { Schemas } from '../../../../base/common/network.js';
import { DirtyWorkingCopiesContext, EnterMultiRootWorkspaceSupportContext, HasWebFileSystemAccess, IsSessionsWindowContext, WorkbenchStateContext, WorkspaceFolderCountContext, SidebarFocusContext, ActiveEditorCanRevertContext, ActiveEditorContext, ActiveEditorDirtyContext, ResourceContextKey, ActiveEditorAvailableEditorIdsContext, MultipleEditorsSelectedInGroupContext, TwoEditorsSelectedInGroupContext, SelectedEditorsInGroupFileOrUntitledResourceContextKey } from '../../../common/contextkeys.js';
import { IsWebContext } from '../../../../platform/contextkey/common/contextkeys.js';
import { IInstantiationService, ServicesAccessor } from '../../../../platform/instantiation/common/instantiation.js';
import { IQuickInputService, IQuickPickItem } from '../../../../platform/quickinput/common/quickInput.js';
import { AEXUS_SSH_SCHEME } from '../../../../platform/ade/common/adeCloudHosts.js';
import { IWorkbenchContribution, registerWorkbenchContribution2, WorkbenchPhase } from '../../../common/contributions.js';
import { ThemeIcon } from '../../../../base/common/themables.js';
import { IExplorerService } from './files.js';
import { Codicon } from '../../../../base/common/codicons.js';
import { Categories } from '../../../../platform/action/common/actionCommonCategories.js';
import { URI } from '../../../../base/common/uri.js';
import { IWorkspaceFolder } from '../../../../platform/workspace/common/workspace.js';
import { AdeProjectFocusedContext, IAdeProjectsService } from '../../ade/common/ade.js';
import { adeBi } from '../../ade/common/adeLocalization.js';
import { ExplorerProjectStarredContext, IAdeProjectTagsService, openProjectTagPickerPopover } from '../../ade/browser/adeProjectTags.js';
import { IViewsService } from '../../../services/views/common/viewsService.js';
import { IWorkbenchLayoutService, Parts } from '../../../services/layout/browser/layoutService.js';
import { IWorkbenchModeService, WorkbenchModeContext } from '../../../services/workbenchMode/common/workbenchMode.js';
import { IProjectNavigationService, ProjectFocusedContext, ProjectForwardContext, ProjectPinnedContext } from './projectNavigationService.js';

// Contribute Global Actions

registerAction2(GlobalCompareResourcesAction);
registerAction2(FocusFilesExplorer);
registerAction2(ShowActiveFileInExplorer);
registerAction2(CompareWithClipboardAction);
registerAction2(CompareNewUntitledTextFilesAction);
registerAction2(ToggleAutoSaveAction);
registerAction2(OpenActiveFileInEmptyWorkspace);
registerAction2(SetActiveEditorReadonlyInSession);
registerAction2(SetActiveEditorWriteableInSession);
registerAction2(ToggleActiveEditorReadonlyInSession);
registerAction2(ResetActiveEditorReadonlyInSession);

registerAction2(class EnterProjectAction extends Action2 {
	constructor() {
		super({
			id: 'workbench.action.projects.enter',
			title: nls.localize2('focusProject', "Focus"),
			icon: Codicon.folderOpened,
			f1: true,
			precondition: WorkbenchModeContext.isEqualTo('ide'),
			menu: { id: MenuId.ExplorerContext, group: '2_workspace', order: 0, when: ContextKeyExpr.and(ExplorerRootContext, ExplorerFolderContext, ProjectFocusedContext.toNegated()) },
		});
	}
	async run(accessor: ServicesAccessor, resource?: URI): Promise<void> {
		const navigation = accessor.get(IProjectNavigationService);
		const commands = accessor.get(ICommandService);
		const project = URI.isUri(resource) ? resource : (await commands.executeCommand<IWorkspaceFolder>(PICK_WORKSPACE_FOLDER_COMMAND_ID))?.uri;
		if (project) { navigation.enterProject(project); }
	}
});

function resolveRootProjectActionTargets(
	navigation: IProjectNavigationService,
	resource?: URI | readonly URI[],
	contextSelection?: readonly URI[],
): URI[] {
	const knownKeys = new Set(navigation.orderedProjects.map(folder => folder.uri.toString()));
	const fromContext = Array.isArray(contextSelection)
		? contextSelection.filter((item): item is URI => URI.isUri(item) && knownKeys.has(item.toString()))
		: [];
	if (fromContext.length > 0) {
		return fromContext;
	}
	if (Array.isArray(resource)) {
		return resource.filter((item): item is URI => URI.isUri(item) && knownKeys.has(item.toString()));
	}
	if (URI.isUri(resource)) {
		return [resource];
	}
	return [];
}

registerAction2(class PinProjectAction extends Action2 {
	constructor() {
		super({
			id: 'workbench.action.projects.pin',
			title: nls.localize2('pinProject', "Pin Project"),
			icon: Codicon.pin,
			f1: true,
			menu: { id: MenuId.ExplorerContext, group: '2_workspace', order: 1, when: ContextKeyExpr.and(ExplorerRootContext, ExplorerFolderContext, ProjectPinnedContext.toNegated()) },
		});
	}
	async run(accessor: ServicesAccessor, resource?: URI | readonly URI[], contextSelection?: readonly URI[]): Promise<void> {
		const navigation = accessor.get(IProjectNavigationService);
		const commands = accessor.get(ICommandService);
		const targets = resolveRootProjectActionTargets(navigation, resource, contextSelection);
		if (targets.length > 0) {
			navigation.pinProjects(targets);
			return;
		}
		const picked = await commands.executeCommand<IWorkspaceFolder>(PICK_WORKSPACE_FOLDER_COMMAND_ID);
		if (picked) { navigation.pinProjects([picked.uri]); }
	}
});

registerAction2(class UnpinProjectAction extends Action2 {
	constructor() {
		super({
			id: 'workbench.action.projects.unpin',
			title: nls.localize2('unpinProject', "Unpin Project"),
			icon: Codicon.pinned,
			f1: true,
			menu: { id: MenuId.ExplorerContext, group: '2_workspace', order: 1, when: ContextKeyExpr.and(ExplorerRootContext, ExplorerFolderContext, ProjectPinnedContext) },
		});
	}
	async run(accessor: ServicesAccessor, resource?: URI | readonly URI[], contextSelection?: readonly URI[]): Promise<void> {
		const navigation = accessor.get(IProjectNavigationService);
		const commands = accessor.get(ICommandService);
		const targets = resolveRootProjectActionTargets(navigation, resource, contextSelection);
		if (targets.length > 0) {
			navigation.unpinProjects(targets);
			return;
		}
		const picked = await commands.executeCommand<IWorkspaceFolder>(PICK_WORKSPACE_FOLDER_COMMAND_ID);
		if (picked) { navigation.unpinProjects([picked.uri]); }
	}
});

registerAction2(class MoveProjectToTopAction extends Action2 {
	constructor() {
		super({
			id: 'workbench.action.projects.moveToTop',
			title: nls.localize2('moveProjectToTop', "Move Project to Top"),
			icon: Codicon.arrowUp,
			f1: true,
			menu: { id: MenuId.ExplorerContext, group: '2_workspace', order: 2, when: ContextKeyExpr.and(ExplorerRootContext, ExplorerFolderContext) },
		});
	}
	async run(accessor: ServicesAccessor, resource?: URI | readonly URI[], contextSelection?: readonly URI[]): Promise<void> {
		const navigation = accessor.get(IProjectNavigationService);
		const commands = accessor.get(ICommandService);
		const targets = resolveRootProjectActionTargets(navigation, resource, contextSelection);
		if (targets.length > 0) {
			navigation.moveProjectsToTop(targets);
			return;
		}
		const picked = await commands.executeCommand<IWorkspaceFolder>(PICK_WORKSPACE_FOLDER_COMMAND_ID);
		if (picked) { navigation.moveProjectsToTop([picked.uri]); }
	}
});

registerAction2(class ImportProjectSessionAction extends Action2 {
	constructor() {
		super({
			id: 'workbench.action.projects.importSession',
			title: adeBi('Import Existing Session…', '导入已有会话…'),
			icon: Codicon.add,
			f1: false,
			menu: { id: MenuId.ExplorerContext, group: '2_workspace', order: 4.1, when: ContextKeyExpr.and(ExplorerRootContext, ExplorerFolderContext) },
		});
	}
	async run(accessor: ServicesAccessor, resource?: URI | readonly URI[], contextSelection?: readonly URI[]): Promise<void> {
		const navigation = accessor.get(IProjectNavigationService);
		const commandService = accessor.get(ICommandService);
		const target = resolveRootProjectActionTargets(navigation, resource, contextSelection)[0];
		if (target) {
			await commandService.executeCommand('workbench.action.ade.project.importSession', target);
		}
	}
});

registerAction2(class NewProjectSessionAction extends Action2 {
	constructor() {
		super({
			id: 'workbench.action.projects.newSession',
			title: adeBi('New Session…', '新建会话…'),
			icon: Codicon.commentDiscussion,
			f1: false,
			menu: { id: MenuId.ExplorerContext, group: '2_workspace', order: 4.2, when: ContextKeyExpr.and(ExplorerRootContext, ExplorerFolderContext) },
		});
	}
	async run(accessor: ServicesAccessor, resource?: URI | readonly URI[], contextSelection?: readonly URI[]): Promise<void> {
		const navigation = accessor.get(IProjectNavigationService);
		const commandService = accessor.get(ICommandService);
		const target = resolveRootProjectActionTargets(navigation, resource, contextSelection)[0];
		if (target) {
			await commandService.executeCommand('workbench.action.ade.project.newSession', target);
		}
	}
});

registerAction2(class StarProjectAction extends Action2 {
	constructor() {
		super({
			id: 'workbench.action.projects.star',
			title: adeBi('Star Project', '标星项目'),
			icon: Codicon.starFull,
			f1: false,
			menu: { id: MenuId.ExplorerContext, group: '2_workspace', order: 4.5, when: ContextKeyExpr.and(ExplorerRootContext, ExplorerFolderContext, ExplorerProjectStarredContext.toNegated()) },
		});
	}
	run(accessor: ServicesAccessor, resource?: URI | readonly URI[], contextSelection?: readonly URI[]): void {
		const navigation = accessor.get(IProjectNavigationService);
		const tags = accessor.get(IAdeProjectTagsService);
		const targets = resolveRootProjectActionTargets(navigation, resource, contextSelection);
		if (targets.length > 0) {
			tags.addTags(targets, ['star']);
		}
	}
});

registerAction2(class UnstarProjectAction extends Action2 {
	constructor() {
		super({
			id: 'workbench.action.projects.unstar',
			title: adeBi('Unstar Project', '取消标星'),
			icon: Codicon.starEmpty,
			f1: false,
			menu: { id: MenuId.ExplorerContext, group: '2_workspace', order: 4.5, when: ContextKeyExpr.and(ExplorerRootContext, ExplorerFolderContext, ExplorerProjectStarredContext) },
		});
	}
	run(accessor: ServicesAccessor, resource?: URI | readonly URI[], contextSelection?: readonly URI[]): void {
		const navigation = accessor.get(IProjectNavigationService);
		const tags = accessor.get(IAdeProjectTagsService);
		const targets = resolveRootProjectActionTargets(navigation, resource, contextSelection);
		if (targets.length > 0) {
			tags.removeTags(targets, ['star']);
		}
	}
});

registerAction2(class ManageProjectTagsAction extends Action2 {
	constructor() {
		super({
			id: 'workbench.action.projects.manageTags',
			title: adeBi('Tags…', '项目标签…'),
			icon: Codicon.tag,
			f1: false,
			menu: { id: MenuId.ExplorerContext, group: '2_workspace', order: 4.6, when: ContextKeyExpr.and(ExplorerRootContext, ExplorerFolderContext) },
		});
	}
	run(accessor: ServicesAccessor, resource?: URI | readonly URI[], contextSelection?: readonly URI[]): void {
		const navigation = accessor.get(IProjectNavigationService);
		const tags = accessor.get(IAdeProjectTagsService);
		const viewsService = accessor.get(IViewsService);
		const targets = resolveRootProjectActionTargets(navigation, resource, contextSelection);
		if (!targets.length) {
			return;
		}
		const view = viewsService.getActiveViewWithId(VIEW_ID) as { openProjectTagPicker?(uris: readonly URI[]): void } | null;
		if (view?.openProjectTagPicker) {
			view.openProjectTagPicker(targets);
		} else {
			openProjectTagPickerPopover(undefined, targets, tags);
		}
	}
});

const focusedInMode = ContextKeyExpr.or(
	ContextKeyExpr.and(WorkbenchModeContext.isEqualTo('ide'), ProjectFocusedContext),
	ContextKeyExpr.and(WorkbenchModeContext.isEqualTo('ade'), AdeProjectFocusedContext),
);
const CURRENT_PROJECT_ACTION_ID = 'workbench.action.projects.current';

function formatFocusedProjectTarget(uri: URI): string {
	return uri.scheme === AEXUS_SSH_SCHEME && uri.authority
		? `${uri.authority}:${uri.path}`
		: uri.fsPath;
}

registerAction2(class GoToProjectHomeAction extends Action2 {
	constructor() {
		super({
			id: 'workbench.action.projects.home',
			title: nls.localize2('projectHome', "Home"),
			icon: Codicon.arrowLeft,
			f1: true,
			precondition: focusedInMode,
			menu: { id: MenuId.TitleBarProjectNavigation, group: 'navigation', order: 0, when: focusedInMode },
		});
	}
	run(accessor: ServicesAccessor): void {
		if (accessor.get(IWorkbenchModeService).mode === 'ade') { accessor.get(IAdeProjectsService).focusProject?.(); }
		else { accessor.get(IProjectNavigationService).goHome(); }
	}
});

registerAction2(class SwitchFocusedProjectAction extends Action2 {
	constructor() {
		super({
			id: CURRENT_PROJECT_ACTION_ID,
			title: nls.localize2('currentProject', "Switch Focused Project"),
			f1: true,
			precondition: focusedInMode,
			menu: { id: MenuId.TitleBarProjectNavigation, group: 'navigation', order: 1, when: focusedInMode }
		});
	}
	async run(accessor: ServicesAccessor): Promise<void> {
		const navigation = accessor.get(IProjectNavigationService);
		const quickInput = accessor.get(IQuickInputService);
		const ade = accessor.get(IWorkbenchModeService).mode === 'ade' ? accessor.get(IAdeProjectsService) : undefined;
		const focusedKey = (ade ? ade.focusedProject : navigation.focusedProject)?.uri.toString();
		const picks: Array<IQuickPickItem & { readonly uri: URI }> = (ade ? ade.projects : navigation.orderedProjects).map(project => {
			const isRemote = project.uri.scheme === AEXUS_SSH_SCHEME;
			const isCurrent = project.uri.toString() === focusedKey;
			return {
				label: project.name,
				description: isCurrent
					? nls.localize('currentFocusedProjectDesc', "Focused · {0}", formatFocusedProjectTarget(project.uri))
					: formatFocusedProjectTarget(project.uri),
				iconClass: ThemeIcon.asClassName(isRemote ? Codicon.remote : Codicon.folder),
				uri: project.uri,
			};
		});
		if (!picks.length) {
			return;
		}
		const activeItem = picks.find(item => item.uri.toString() === focusedKey);
		const picked = await quickInput.pick(picks, {
			placeHolder: nls.localize('switchFocusedProjectPlaceholder', "Switch focused project"),
			matchOnDescription: true,
			activeItem,
		});
		if (picked) {
			if (ade) { ade.focusProject?.(picked.uri); }
			else { navigation.enterProject(picked.uri); }
		}
	}
});

registerAction2(class GoForwardToProjectAction extends Action2 {
	constructor() {
		super({
			id: 'workbench.action.projects.forward',
			title: nls.localize2('projectForward', "Forward to Project"),
			icon: Codicon.arrowRight,
			f1: true,
			precondition: ProjectForwardContext,
			menu: { id: MenuId.TitleBarProjectNavigation, group: 'navigation', order: 2, when: ContextKeyExpr.and(WorkbenchModeContext.isEqualTo('ide'), ProjectForwardContext) }
		});
	}
	run(accessor: ServicesAccessor): void {
		accessor.get(IProjectNavigationService).goForward();
	}
});

class CurrentProjectNavViewItem extends BaseActionViewItem {
	private pillEl: HTMLElement | undefined;
	private dotEl: HTMLElement | undefined;
	private nameEl: HTMLElement | undefined;

	constructor(
		action: IAction,
		options: IBaseActionViewItemOptions,
		@IProjectNavigationService private readonly navigation: IProjectNavigationService,
		@IAdeProjectsService private readonly ade: IAdeProjectsService,
		@IWorkbenchModeService private readonly modes: IWorkbenchModeService,
		@IWorkbenchLayoutService private readonly layout: IWorkbenchLayoutService,
	) {
		super(undefined, action, options);
		this._register(Event.any(
			this.navigation.onDidChangeProject,
			this.navigation.onDidChangeProjectOrder,
			this.ade.onDidChange, this.modes.onDidChangeMode,
		)(() => this.syncFromNavigation()));
	}

	override render(container: HTMLElement): void {
		super.render(container);
		this.pillEl = append(container, $('div.aexus-nav-project', {
			role: 'button',
			'aria-haspopup': 'listbox',
		}));
		this.dotEl = append(this.pillEl, $('span.aexus-nav-project-dot', { 'aria-hidden': 'true' }));
		this.nameEl = append(this.pillEl, $('span.aexus-nav-project-name'));
		const chevron = append(this.pillEl, $('span.aexus-nav-project-chevron', { 'aria-hidden': 'true' }));
		chevron.classList.add(...ThemeIcon.asClassNameArray(Codicon.chevronDown));
		this.syncFromNavigation();

		const win = getWindow(container);
		const sidebar = this.layout.getContainer(win, Parts.SIDEBAR_PART);
		const bar = this.layout.getContainer(win, Parts.TITLEBAR_PART);
		if (sidebar && bar) {
			const align = () => {
				const bounds = sidebar.getBoundingClientRect();
				if (!bounds.width) { bar.style.removeProperty('--project-width'); return; }
				const toolbar = container.closest<HTMLElement>('.project-navigation-toolbar');
				const scale = toolbar?.offsetHeight ? toolbar.getBoundingClientRect().height / toolbar.offsetHeight : 1;
				bar.style.setProperty('--project-width', (bounds.width / scale) + 'px');
				bar.style.setProperty('--project-start', (bounds.left / scale) + 'px');
			};
			const observer = this._register(new DisposableResizeObserver('projectFocus', align, win));
			this._register(observer.observe(sidebar));
			this._register(observer.observe(bar));
		}
	}

	protected override getTooltip(): string | undefined {
		const project = this.modes.mode === 'ade' ? this.ade.focusedProject : this.navigation.focusedProject;
		if (!project) {
			return nls.localize('switchFocusedProjectTooltipEmpty', "Switch Focused Project");
		}
		return nls.localize('switchFocusedProjectTooltip', "{0}\n{1}\nClick to switch project", project.name, formatFocusedProjectTarget(project.uri));
	}

	private syncFromNavigation(): void {
		if (!this.pillEl || !this.dotEl || !this.nameEl) {
			return;
		}
		const project = this.modes.mode === 'ade' ? this.ade.focusedProject : this.navigation.focusedProject;
		const isRemote = project?.uri.scheme === AEXUS_SSH_SCHEME;
		this.pillEl.dataset.remote = String(isRemote);
		this.pillEl.setAttribute('aria-label', project
			? nls.localize('focusedProjectAria', "Focused project {0}, switch project", project.name)
			: nls.localize('switchFocusedProjectTooltipEmpty', "Switch Focused Project"));
		this.dotEl.className = 'aexus-nav-project-dot';
		if (isRemote) {
			this.dotEl.classList.add(...ThemeIcon.asClassNameArray(Codicon.remote));
		}
		this.nameEl.textContent = project?.name ?? '';
		this.updateTooltip();
	}
}

class ProjectNavigationTitleBarContribution extends Disposable implements IWorkbenchContribution {
	static readonly ID = 'workbench.contrib.aexusProjectNavigationTitleBar';

	constructor(
		@IActionViewItemService actionViewItemService: IActionViewItemService,
		@IInstantiationService instantiationService: IInstantiationService,
	) {
		super();
		const registered = this._register(new Emitter<void>());
		this._register(actionViewItemService.register(
			MenuId.TitleBarProjectNavigation,
			CURRENT_PROJECT_ACTION_ID,
			(action, options) => instantiationService.createInstance(CurrentProjectNavViewItem, action, options),
			registered.event,
		));
		registered.fire();
	}
}

registerWorkbenchContribution2(ProjectNavigationTitleBarContribution.ID, ProjectNavigationTitleBarContribution, WorkbenchPhase.BlockRestore);

// Commands
CommandsRegistry.registerCommand('_files.windowOpen', openWindowCommand);
CommandsRegistry.registerCommand('_files.newWindow', newWindowCommand);

const explorerCommandsWeightBonus = 10; // give our commands a little bit more weight over other default list/tree commands

const RENAME_ID = 'renameFile';
KeybindingsRegistry.registerCommandAndKeybindingRule({
	id: RENAME_ID,
	weight: KeybindingWeight.WorkbenchContrib + explorerCommandsWeightBonus,
	when: ContextKeyExpr.and(FilesExplorerFocusCondition, ExplorerRootContext.toNegated(), ExplorerResourceWritableContext),
	primary: KeyCode.F2,
	mac: {
		primary: KeyCode.Enter
	},
	handler: renameHandler
});

const MOVE_FILE_TO_TRASH_ID = 'moveFileToTrash';
KeybindingsRegistry.registerCommandAndKeybindingRule({
	id: MOVE_FILE_TO_TRASH_ID,
	weight: KeybindingWeight.WorkbenchContrib + explorerCommandsWeightBonus,
	when: ContextKeyExpr.and(FilesExplorerFocusCondition, ExplorerResourceMoveableToTrash),
	primary: KeyCode.Delete,
	mac: {
		primary: KeyMod.CtrlCmd | KeyCode.Backspace,
		secondary: [KeyCode.Delete]
	},
	handler: moveFileToTrashHandler
});

const DELETE_FILE_ID = 'deleteFile';
KeybindingsRegistry.registerCommandAndKeybindingRule({
	id: DELETE_FILE_ID,
	weight: KeybindingWeight.WorkbenchContrib + explorerCommandsWeightBonus,
	when: FilesExplorerFocusCondition,
	primary: KeyMod.Shift | KeyCode.Delete,
	mac: {
		primary: KeyMod.CtrlCmd | KeyMod.Alt | KeyCode.Backspace
	},
	handler: deleteFileHandler
});

KeybindingsRegistry.registerCommandAndKeybindingRule({
	id: DELETE_FILE_ID,
	weight: KeybindingWeight.WorkbenchContrib + explorerCommandsWeightBonus,
	when: ContextKeyExpr.and(FilesExplorerFocusCondition, ExplorerResourceMoveableToTrash.toNegated()),
	primary: KeyCode.Delete,
	mac: {
		primary: KeyMod.CtrlCmd | KeyCode.Backspace,
		secondary: [KeyCode.Delete]
	},
	handler: deleteFileHandler
});

const CUT_FILE_ID = 'filesExplorer.cut';
KeybindingsRegistry.registerCommandAndKeybindingRule({
	id: CUT_FILE_ID,
	weight: KeybindingWeight.WorkbenchContrib + explorerCommandsWeightBonus,
	when: ContextKeyExpr.and(FilesExplorerFocusCondition, ExplorerRootContext.toNegated(), ExplorerResourceWritableContext),
	primary: KeyMod.CtrlCmd | KeyCode.KeyX,
	handler: cutFileHandler,
});

const COPY_FILE_ID = 'filesExplorer.copy';
KeybindingsRegistry.registerCommandAndKeybindingRule({
	id: COPY_FILE_ID,
	weight: KeybindingWeight.WorkbenchContrib + explorerCommandsWeightBonus,
	when: ContextKeyExpr.and(FilesExplorerFocusCondition, ExplorerRootContext.toNegated()),
	primary: KeyMod.CtrlCmd | KeyCode.KeyC,
	handler: copyFileHandler,
});

const PASTE_FILE_ID = 'filesExplorer.paste';

CommandsRegistry.registerCommand(PASTE_FILE_ID, pasteFileHandler);

KeybindingsRegistry.registerKeybindingRule({
	id: `^${PASTE_FILE_ID}`, // the `^` enables pasting files into the explorer by preventing default bubble up
	weight: KeybindingWeight.WorkbenchContrib + explorerCommandsWeightBonus,
	when: ContextKeyExpr.and(FilesExplorerFocusCondition, ExplorerResourceWritableContext),
	primary: KeyMod.CtrlCmd | KeyCode.KeyV,
});

KeybindingsRegistry.registerCommandAndKeybindingRule({
	id: 'filesExplorer.cancelCut',
	weight: KeybindingWeight.WorkbenchContrib + explorerCommandsWeightBonus,
	when: ContextKeyExpr.and(FilesExplorerFocusCondition, ExplorerResourceCut),
	primary: KeyCode.Escape,
	handler: async (accessor: ServicesAccessor) => {
		const explorerService = accessor.get(IExplorerService);
		await explorerService.setToCopy([], true);
	}
});

KeybindingsRegistry.registerCommandAndKeybindingRule({
	id: 'filesExplorer.openFilePreserveFocus',
	weight: KeybindingWeight.WorkbenchContrib + explorerCommandsWeightBonus,
	when: ContextKeyExpr.and(FilesExplorerFocusCondition, ExplorerFolderContext.toNegated()),
	primary: KeyCode.Space,
	handler: openFilePreserveFocusHandler
});

const copyPathCommand = {
	id: COPY_PATH_COMMAND_ID,
	title: nls.localize('copyPath', "Copy Path")
};

const copyRelativePathCommand = {
	id: COPY_RELATIVE_PATH_COMMAND_ID,
	title: nls.localize('copyRelativePath', "Copy Relative Path")
};

export const revealInSideBarCommand = {
	id: REVEAL_IN_EXPLORER_COMMAND_ID,
	title: nls.localize('revealInSideBar', "Reveal in Explorer View")
};

/**
 * The Agents window shows files in its "Files" view instead of the Explorer view.
 */
const revealInFilesViewCommand = {
	id: REVEAL_IN_EXPLORER_COMMAND_ID,
	title: nls.localize('revealInFilesView', "Reveal in Files View")
};

/**
 * Appends the reveal command to a menu, labelled after the view it reveals in.
 */
function appendRevealInSideBarMenuItem(menuId: MenuId, group: string, order: number, when: ContextKeyExpression): void {
	MenuRegistry.appendMenuItem(menuId, { group, order, command: revealInSideBarCommand, when: ContextKeyExpr.and(when, IsSessionsWindowContext.negate()) });
	MenuRegistry.appendMenuItem(menuId, { group, order, command: revealInFilesViewCommand, when: ContextKeyExpr.and(when, IsSessionsWindowContext) });
}

// Editor Title Context Menu
appendEditorTitleContextMenuItem(SAVE_FILE_COMMAND_ID, SAVE_FILE_LABEL.value, ActiveEditorDirtyContext, '1_close_save', true, 10);
appendEditorTitleContextMenuItem(SAVE_FILE_AS_COMMAND_ID, SAVE_FILE_AS_LABEL.value, ActiveEditorDirtyContext, '1_close_save', false, 20);
appendEditorTitleContextMenuItem(COPY_PATH_COMMAND_ID, copyPathCommand.title, ResourceContextKey.IsFileSystemResource, '1_cutcopypaste', true);
appendEditorTitleContextMenuItem(COPY_RELATIVE_PATH_COMMAND_ID, copyRelativePathCommand.title, ResourceContextKey.IsFileSystemResource, '1_cutcopypaste', true);
appendEditorTitleContextMenuItem(revealInSideBarCommand.id, revealInSideBarCommand.title, ContextKeyExpr.and(ResourceContextKey.IsFileSystemResource, IsSessionsWindowContext.negate()), '2_files', false, 1);
appendEditorTitleContextMenuItem(revealInFilesViewCommand.id, revealInFilesViewCommand.title, ContextKeyExpr.and(ResourceContextKey.IsFileSystemResource, IsSessionsWindowContext), '2_files', false, 1);

export function appendEditorTitleContextMenuItem(id: string, title: string, when: ContextKeyExpression | undefined, group: string, supportsMultiSelect: boolean, order?: number): void {
	const precondition = supportsMultiSelect !== true ? MultipleEditorsSelectedInGroupContext.negate() : undefined;

	// Menu
	MenuRegistry.appendMenuItem(MenuId.EditorTitleContext, {
		command: { id, title, precondition },
		when,
		group,
		order,
	});
}

// Editor Title Menu for Conflict Resolution
appendSaveConflictEditorTitleAction('workbench.files.action.acceptLocalChanges', nls.localize('acceptLocalChanges', "Use your changes and overwrite file contents"), Codicon.check, -10, acceptLocalChangesCommand);
appendSaveConflictEditorTitleAction('workbench.files.action.revertLocalChanges', nls.localize('revertLocalChanges', "Discard your changes and revert to file contents"), Codicon.discard, -9, revertLocalChangesCommand);

function appendSaveConflictEditorTitleAction(id: string, title: string, icon: ThemeIcon, order: number, command: ICommandHandler): void {

	// Command
	CommandsRegistry.registerCommand(id, command);

	// Action
	MenuRegistry.appendMenuItem(MenuId.EditorTitle, {
		command: { id, title, icon },
		when: ContextKeyExpr.equals(CONFLICT_RESOLUTION_CONTEXT, true),
		group: 'navigation',
		order
	});
}

// Menu registration - command palette

export function appendToCommandPalette({ id, title, category, metadata }: ICommandAction, when?: ContextKeyExpression): void {
	MenuRegistry.appendMenuItem(MenuId.CommandPalette, {
		command: {
			id,
			title,
			category,
			metadata
		},
		when
	});
}

appendToCommandPalette({
	id: COPY_PATH_COMMAND_ID,
	title: nls.localize2('copyPathOfActive', "Copy Path of Active File"),
	category: Categories.File
}, IsSessionsWindowContext.negate());
appendToCommandPalette({
	id: COPY_RELATIVE_PATH_COMMAND_ID,
	title: nls.localize2('copyRelativePathOfActive', "Copy Relative Path of Active File"),
	category: Categories.File
}, IsSessionsWindowContext.negate());

appendToCommandPalette({
	id: SAVE_FILE_COMMAND_ID,
	title: SAVE_FILE_LABEL,
	category: Categories.File
});

appendToCommandPalette({
	id: SAVE_FILE_WITHOUT_FORMATTING_COMMAND_ID,
	title: SAVE_FILE_WITHOUT_FORMATTING_LABEL,
	category: Categories.File
});

appendToCommandPalette({
	id: SAVE_ALL_IN_GROUP_COMMAND_ID,
	title: nls.localize2('saveAllInGroup', "Save All in Group"),
	category: Categories.File
}, IsSessionsWindowContext.negate());

appendToCommandPalette({
	id: SAVE_FILES_COMMAND_ID,
	title: nls.localize2('saveFiles', "Save All Files"),
	category: Categories.File
}, IsSessionsWindowContext.negate());

appendToCommandPalette({
	id: REVERT_FILE_COMMAND_ID,
	title: nls.localize2('revert', "Revert File"),
	category: Categories.File
}, IsSessionsWindowContext.negate());

appendToCommandPalette({
	id: COMPARE_WITH_SAVED_COMMAND_ID,
	title: nls.localize2('compareActiveWithSaved', "Compare Active File with Saved"),
	category: Categories.File,
	metadata: {
		description: nls.localize2('compareActiveWithSavedMeta', "Opens a new diff editor to compare the active file with the version on disk.")
	}
});

appendToCommandPalette({
	id: SAVE_FILE_AS_COMMAND_ID,
	title: SAVE_FILE_AS_LABEL,
	category: Categories.File
}, IsSessionsWindowContext.negate());

appendToCommandPalette({
	id: NEW_FILE_COMMAND_ID,
	title: NEW_FILE_LABEL,
	category: Categories.File
}, ContextKeyExpr.and(WorkspaceFolderCountContext.notEqualsTo('0'), IsSessionsWindowContext.negate()));

appendToCommandPalette({
	id: NEW_FOLDER_COMMAND_ID,
	title: NEW_FOLDER_LABEL,
	category: Categories.File,
	metadata: { description: nls.localize2('newFolderDescription', "Create a new folder or directory") }
}, ContextKeyExpr.and(WorkspaceFolderCountContext.notEqualsTo('0'), IsSessionsWindowContext.negate()));

appendToCommandPalette({
	id: NEW_UNTITLED_FILE_COMMAND_ID,
	title: NEW_UNTITLED_FILE_LABEL,
	category: Categories.File
}, IsSessionsWindowContext.negate());

// Menu registration - open editors

const isFileOrUntitledResourceContextKey = ContextKeyExpr.or(ResourceContextKey.IsFileSystemResource, ResourceContextKey.Scheme.isEqualTo(Schemas.untitled));

const openToSideCommand = {
	id: OPEN_TO_SIDE_COMMAND_ID,
	title: nls.localize('openToSide', "Open to the Side")
};
MenuRegistry.appendMenuItem(MenuId.OpenEditorsContext, {
	group: 'navigation',
	order: 10,
	command: openToSideCommand,
	when: isFileOrUntitledResourceContextKey
});

MenuRegistry.appendMenuItem(MenuId.OpenEditorsContext, {
	group: '1_open',
	order: 10,
	command: {
		id: REOPEN_WITH_COMMAND_ID,
		title: nls.localize('reopenWith', "Reopen Editor With...")
	},
	when: ContextKeyExpr.and(
		// Editors with Available Choices to Open With
		ActiveEditorAvailableEditorIdsContext,
		// Not: editor groups
		OpenEditorsGroupContext.toNegated()
	)
});

MenuRegistry.appendMenuItem(MenuId.OpenEditorsContext, {
	group: '1_cutcopypaste',
	order: 10,
	command: copyPathCommand,
	when: ResourceContextKey.IsFileSystemResource
});

MenuRegistry.appendMenuItem(MenuId.OpenEditorsContext, {
	group: '1_cutcopypaste',
	order: 20,
	command: copyRelativePathCommand,
	when: ResourceContextKey.IsFileSystemResource
});

MenuRegistry.appendMenuItem(MenuId.OpenEditorsContext, {
	group: '2_save',
	order: 10,
	command: {
		id: SAVE_FILE_COMMAND_ID,
		title: SAVE_FILE_LABEL,
		precondition: OpenEditorsDirtyEditorContext
	},
	when: ContextKeyExpr.or(
		// Untitled Editors
		ResourceContextKey.Scheme.isEqualTo(Schemas.untitled),
		// Or:
		ContextKeyExpr.and(
			// Not: editor groups
			OpenEditorsGroupContext.toNegated(),
			// Not: readonly editors
			OpenEditorsReadonlyEditorContext.toNegated(),
			// Not: auto save after short delay
			AutoSaveAfterShortDelayContext.toNegated()
		)
	)
});

MenuRegistry.appendMenuItem(MenuId.OpenEditorsContext, {
	group: '2_save',
	order: 20,
	command: {
		id: REVERT_FILE_COMMAND_ID,
		title: nls.localize('revert', "Revert File"),
		precondition: OpenEditorsDirtyEditorContext
	},
	when: ContextKeyExpr.and(
		// Not: editor groups
		OpenEditorsGroupContext.toNegated(),
		// Not: readonly editors
		OpenEditorsReadonlyEditorContext.toNegated(),
		// Not: untitled editors (revert closes them)
		ResourceContextKey.Scheme.notEqualsTo(Schemas.untitled),
		// Not: auto save after short delay
		AutoSaveAfterShortDelayContext.toNegated()
	)
});

MenuRegistry.appendMenuItem(MenuId.OpenEditorsContext, {
	group: '2_save',
	order: 30,
	command: {
		id: SAVE_ALL_IN_GROUP_COMMAND_ID,
		title: nls.localize('saveAll', "Save All"),
		precondition: DirtyWorkingCopiesContext
	},
	// Editor Group
	when: OpenEditorsGroupContext
});

MenuRegistry.appendMenuItem(MenuId.OpenEditorsContext, {
	group: '3_compare',
	order: 10,
	command: {
		id: COMPARE_WITH_SAVED_COMMAND_ID,
		title: nls.localize('compareWithSaved', "Compare with Saved"),
		precondition: OpenEditorsDirtyEditorContext
	},
	when: ContextKeyExpr.and(ResourceContextKey.IsFileSystemResource, AutoSaveAfterShortDelayContext.toNegated(), WorkbenchListDoubleSelection.toNegated())
});

const compareResourceCommand = {
	id: COMPARE_RESOURCE_COMMAND_ID,
	title: nls.localize('compareWithSelected', "Compare with Selected")
};
MenuRegistry.appendMenuItem(MenuId.OpenEditorsContext, {
	group: '3_compare',
	order: 20,
	command: compareResourceCommand,
	when: ContextKeyExpr.and(ResourceContextKey.HasResource, ResourceSelectedForCompareContext, isFileOrUntitledResourceContextKey, WorkbenchListDoubleSelection.toNegated())
});

const selectForCompareCommand = {
	id: SELECT_FOR_COMPARE_COMMAND_ID,
	title: nls.localize('compareSource', "Select for Compare")
};
MenuRegistry.appendMenuItem(MenuId.OpenEditorsContext, {
	group: '3_compare',
	order: 30,
	command: selectForCompareCommand,
	when: ContextKeyExpr.and(ResourceContextKey.HasResource, isFileOrUntitledResourceContextKey, WorkbenchListDoubleSelection.toNegated())
});

const compareSelectedCommand = {
	id: COMPARE_SELECTED_COMMAND_ID,
	title: nls.localize('compareSelected', "Compare Selected")
};
MenuRegistry.appendMenuItem(MenuId.OpenEditorsContext, {
	group: '3_compare',
	order: 30,
	command: compareSelectedCommand,
	when: ContextKeyExpr.and(ResourceContextKey.HasResource, WorkbenchListDoubleSelection, OpenEditorsSelectedFileOrUntitledContext)
});

MenuRegistry.appendMenuItem(MenuId.EditorTitleContext, {
	group: '1_compare',
	order: 30,
	command: compareSelectedCommand,
	when: ContextKeyExpr.and(ResourceContextKey.HasResource, TwoEditorsSelectedInGroupContext, SelectedEditorsInGroupFileOrUntitledResourceContextKey)
});

MenuRegistry.appendMenuItem(MenuId.OpenEditorsContext, {
	group: '4_close',
	order: 10,
	command: {
		id: CLOSE_EDITOR_COMMAND_ID,
		title: nls.localize('close', "Close")
	},
	when: OpenEditorsGroupContext.toNegated()
});

MenuRegistry.appendMenuItem(MenuId.OpenEditorsContext, {
	group: '4_close',
	order: 20,
	command: {
		id: CLOSE_OTHER_EDITORS_IN_GROUP_COMMAND_ID,
		title: nls.localize('closeOthers', "Close Others")
	},
	when: OpenEditorsGroupContext.toNegated()
});

MenuRegistry.appendMenuItem(MenuId.OpenEditorsContext, {
	group: '4_close',
	order: 30,
	command: {
		id: CLOSE_SAVED_EDITORS_COMMAND_ID,
		title: nls.localize('closeSaved', "Close Saved")
	}
});

MenuRegistry.appendMenuItem(MenuId.OpenEditorsContext, {
	group: '4_close',
	order: 40,
	command: {
		id: CLOSE_EDITORS_IN_GROUP_COMMAND_ID,
		title: nls.localize('closeAll', "Close All")
	}
});

// Menu registration - explorer

MenuRegistry.appendMenuItem(MenuId.ExplorerContext, {
	group: 'navigation',
	order: 4,
	command: {
		id: NEW_FILE_COMMAND_ID,
		title: NEW_FILE_LABEL,
		precondition: ExplorerResourceWritableContext
	},
	when: ExplorerFolderContext
});

MenuRegistry.appendMenuItem(MenuId.ExplorerContext, {
	group: 'navigation',
	order: 6,
	command: {
		id: NEW_FOLDER_COMMAND_ID,
		title: NEW_FOLDER_LABEL,
		precondition: ExplorerResourceWritableContext
	},
	when: ExplorerFolderContext
});

MenuRegistry.appendMenuItem(MenuId.ExplorerContext, {
	group: 'navigation',
	order: 10,
	command: openToSideCommand,
	when: ContextKeyExpr.and(ExplorerFolderContext.toNegated(), ResourceContextKey.HasResource)
});

MenuRegistry.appendMenuItem(MenuId.ExplorerContext, {
	group: 'navigation',
	order: 20,
	command: {
		id: OPEN_WITH_EXPLORER_COMMAND_ID,
		title: nls.localize('explorerOpenWith', "Open With..."),
	},
	when: ContextKeyExpr.and(ExplorerFolderContext.toNegated(), ExplorerResourceAvailableEditorIdsContext),
});

MenuRegistry.appendMenuItem(MenuId.ExplorerContext, {
	group: '3_compare',
	order: 20,
	command: compareResourceCommand,
	when: ContextKeyExpr.and(ExplorerFolderContext.toNegated(), ResourceContextKey.HasResource, ResourceSelectedForCompareContext, WorkbenchListDoubleSelection.toNegated())
});

MenuRegistry.appendMenuItem(MenuId.ExplorerContext, {
	group: '3_compare',
	order: 30,
	command: selectForCompareCommand,
	when: ContextKeyExpr.and(ExplorerFolderContext.toNegated(), ResourceContextKey.HasResource, WorkbenchListDoubleSelection.toNegated())
});

MenuRegistry.appendMenuItem(MenuId.ExplorerContext, {
	group: '3_compare',
	order: 30,
	command: compareSelectedCommand,
	when: ContextKeyExpr.and(ExplorerFolderContext.toNegated(), ResourceContextKey.HasResource, WorkbenchListDoubleSelection)
});

MenuRegistry.appendMenuItem(MenuId.ExplorerContext, {
	group: '5_cutcopypaste',
	order: 8,
	command: {
		id: CUT_FILE_ID,
		title: nls.localize('cut', "Cut"),
	},
	when: ContextKeyExpr.and(ExplorerRootContext.toNegated(), ExplorerResourceWritableContext)
});

MenuRegistry.appendMenuItem(MenuId.ExplorerContext, {
	group: '5_cutcopypaste',
	order: 10,
	command: {
		id: COPY_FILE_ID,
		title: COPY_FILE_LABEL,
	},
	when: ExplorerRootContext.toNegated()
});

MenuRegistry.appendMenuItem(MenuId.ExplorerContext, {
	group: '5_cutcopypaste',
	order: 20,
	command: {
		id: PASTE_FILE_ID,
		title: PASTE_FILE_LABEL,
		precondition: ContextKeyExpr.and(ExplorerResourceWritableContext, FileCopiedContext)
	},
	when: ExplorerFolderContext
});

MenuRegistry.appendMenuItem(MenuId.ExplorerContext, ({
	group: '5b_importexport',
	order: 10,
	command: {
		id: DOWNLOAD_COMMAND_ID,
		title: DOWNLOAD_LABEL
	},
	when: ContextKeyExpr.or(
		// native: for any remote resource
		ContextKeyExpr.and(IsWebContext.toNegated(), ResourceContextKey.Scheme.notEqualsTo(Schemas.file)),
		// web: for any files
		ContextKeyExpr.and(IsWebContext, ExplorerFolderContext.toNegated(), ExplorerRootContext.toNegated()),
		// web: for any folders if file system API support is provided
		ContextKeyExpr.and(IsWebContext, HasWebFileSystemAccess)
	)
}));

MenuRegistry.appendMenuItem(MenuId.ExplorerContext, ({
	group: '5b_importexport',
	order: 20,
	command: {
		id: UPLOAD_COMMAND_ID,
		title: UPLOAD_LABEL,
	},
	when: ContextKeyExpr.and(
		// only in web
		IsWebContext,
		// only on folders
		ExplorerFolderContext,
		// only on writable folders
		ExplorerResourceWritableContext
	)
}));

MenuRegistry.appendMenuItem(MenuId.ExplorerContext, {
	group: '6_copypath',
	order: 10,
	command: copyPathCommand,
	when: ResourceContextKey.IsFileSystemResource
});

MenuRegistry.appendMenuItem(MenuId.ExplorerContext, {
	group: '6_copypath',
	order: 20,
	command: copyRelativePathCommand,
	when: ResourceContextKey.IsFileSystemResource
});

MenuRegistry.appendMenuItem(MenuId.ExplorerContext, {
	group: '2_workspace',
	order: 10,
	command: {
		id: ADD_ROOT_FOLDER_COMMAND_ID,
		title: ADD_ROOT_FOLDER_LABEL,
	},
	when: ContextKeyExpr.and(ExplorerRootContext, ContextKeyExpr.or(EnterMultiRootWorkspaceSupportContext, WorkbenchStateContext.isEqualTo('workspace')))
});

MenuRegistry.appendMenuItem(MenuId.ExplorerContext, {
	group: '7_modification',
	order: 30,
	command: {
		id: REMOVE_ROOT_FOLDER_COMMAND_ID,
		title: REMOVE_ROOT_FOLDER_LABEL,
	},
	when: ContextKeyExpr.and(ExplorerRootContext, ExplorerFolderContext)
});

MenuRegistry.appendMenuItem(MenuId.ExplorerContext, {
	group: '7_modification',
	order: 40,
	command: {
		id: DELETE_ROOT_FOLDER_COMMAND_ID,
		title: DELETE_ROOT_FOLDER_LABEL,
	},
	when: ContextKeyExpr.and(ExplorerRootContext, ExplorerFolderContext)
});

MenuRegistry.appendMenuItem(MenuId.ViewTitle, {
	group: '2_workspace',
	order: 10,
	command: {
		id: REMOVE_ROOT_FOLDER_COMMAND_ID,
		title: REMOVE_ROOT_FOLDER_LABEL,
	},
	when: ContextKeyExpr.and(ContextKeyExpr.equals('view', VIEW_ID), WorkspaceFolderCountContext.notEqualsTo('0'))
});

MenuRegistry.appendMenuItem(MenuId.ViewTitle, {
	group: '2_workspace',
	order: 20,
	command: {
		id: DELETE_ROOT_FOLDER_COMMAND_ID,
		title: DELETE_ROOT_FOLDER_LABEL,
	},
	when: ContextKeyExpr.and(ContextKeyExpr.equals('view', VIEW_ID), WorkspaceFolderCountContext.notEqualsTo('0'))
});

MenuRegistry.appendMenuItem(MenuId.ExplorerContext, {
	group: '7_modification',
	order: 10,
	command: {
		id: RENAME_ID,
		title: TRIGGER_RENAME_LABEL,
		precondition: ExplorerResourceWritableContext,
	},
	when: ExplorerRootContext.toNegated()
});

MenuRegistry.appendMenuItem(MenuId.ExplorerContext, {
	group: '7_modification',
	order: 20,
	command: {
		id: MOVE_FILE_TO_TRASH_ID,
		title: MOVE_FILE_TO_TRASH_LABEL
	},
	alt: {
		id: DELETE_FILE_ID,
		title: nls.localize('deleteFile', "Delete Permanently")
	},
	when: ContextKeyExpr.and(ExplorerRootContext.toNegated(), ExplorerResourceMoveableToTrash)
});

MenuRegistry.appendMenuItem(MenuId.ExplorerContext, {
	group: '7_modification',
	order: 20,
	command: {
		id: DELETE_FILE_ID,
		title: nls.localize('deleteFile', "Delete Permanently")
	},
	when: ContextKeyExpr.and(ExplorerRootContext.toNegated(), ExplorerResourceMoveableToTrash.toNegated())
});

// Empty Editor Group / Editor Tabs Container Context Menu
for (const menuId of [MenuId.EmptyEditorGroupContext, MenuId.EditorTabsBarContext]) {
	MenuRegistry.appendMenuItem(menuId, { command: { id: NEW_UNTITLED_FILE_COMMAND_ID, title: nls.localize('newFile', "New Text File") }, group: '1_file', order: 10 });
	MenuRegistry.appendMenuItem(menuId, { command: { id: 'workbench.action.quickOpen', title: nls.localize('openFile', "Open File...") }, group: '1_file', order: 20 });
}

// File menu

MenuRegistry.appendMenuItem(MenuId.MenubarFileMenu, {
	group: '1_new',
	command: {
		id: NEW_UNTITLED_FILE_COMMAND_ID,
		title: nls.localize({ key: 'miNewFile', comment: ['&& denotes a mnemonic'] }, "&&New Text File")
	},
	order: 1
});

MenuRegistry.appendMenuItem(MenuId.MenubarFileMenu, {
	group: '4_save',
	command: {
		id: SAVE_FILE_COMMAND_ID,
		title: nls.localize({ key: 'miSave', comment: ['&& denotes a mnemonic'] }, "&&Save"),
		precondition: ContextKeyExpr.or(ActiveEditorContext, ContextKeyExpr.and(FoldersViewVisibleContext, SidebarFocusContext))
	},
	order: 1
});

MenuRegistry.appendMenuItem(MenuId.MenubarFileMenu, {
	group: '4_save',
	command: {
		id: SAVE_FILE_AS_COMMAND_ID,
		title: nls.localize({ key: 'miSaveAs', comment: ['&& denotes a mnemonic'] }, "Save &&As..."),
		precondition: ContextKeyExpr.or(ActiveEditorContext, ContextKeyExpr.and(FoldersViewVisibleContext, SidebarFocusContext))
	},
	order: 2
});

MenuRegistry.appendMenuItem(MenuId.MenubarFileMenu, {
	group: '4_save',
	command: {
		id: SAVE_ALL_COMMAND_ID,
		title: nls.localize({ key: 'miSaveAll', comment: ['&& denotes a mnemonic'] }, "Save A&&ll"),
		precondition: DirtyWorkingCopiesContext
	},
	order: 3
});

MenuRegistry.appendMenuItem(MenuId.MenubarFileMenu, {
	group: '5_autosave',
	command: {
		id: ToggleAutoSaveAction.ID,
		title: nls.localize({ key: 'miAutoSave', comment: ['&& denotes a mnemonic'] }, "A&&uto Save"),
		toggled: ContextKeyExpr.notEquals('config.files.autoSave', 'off')
	},
	order: 1
});

MenuRegistry.appendMenuItem(MenuId.MenubarFileMenu, {
	group: '6_close',
	command: {
		id: REVERT_FILE_COMMAND_ID,
		title: nls.localize({ key: 'miRevert', comment: ['&& denotes a mnemonic'] }, "Re&&vert File"),
		precondition: ContextKeyExpr.or(
			// Active editor can revert
			ContextKeyExpr.and(ActiveEditorCanRevertContext),
			// Explorer focused but not on untitled
			ContextKeyExpr.and(ResourceContextKey.Scheme.notEqualsTo(Schemas.untitled), FoldersViewVisibleContext, SidebarFocusContext)
		),
	},
	order: 1
});

MenuRegistry.appendMenuItem(MenuId.MenubarFileMenu, {
	group: '6_close',
	command: {
		id: CLOSE_EDITOR_COMMAND_ID,
		title: nls.localize({ key: 'miCloseEditor', comment: ['&& denotes a mnemonic'] }, "&&Close Editor"),
		precondition: ContextKeyExpr.or(ActiveEditorContext, ContextKeyExpr.and(FoldersViewVisibleContext, SidebarFocusContext))
	},
	order: 2
});

// Go to menu

MenuRegistry.appendMenuItem(MenuId.MenubarGoMenu, {
	group: '3_global_nav',
	command: {
		id: 'workbench.action.quickOpen',
		title: nls.localize({ key: 'miGotoFile', comment: ['&& denotes a mnemonic'] }, "Go to &&File...")
	},
	order: 1
});


// Chat used attachment anchor context menu

MenuRegistry.appendMenuItem(MenuId.ChatAttachmentsContext, {
	group: 'navigation',
	order: 10,
	command: openToSideCommand,
	when: ContextKeyExpr.and(ResourceContextKey.IsFileSystemResource, ExplorerFolderContext.toNegated())
});

appendRevealInSideBarMenuItem(MenuId.ChatAttachmentsContext, 'navigation', 20, ResourceContextKey.IsFileSystemResource);

MenuRegistry.appendMenuItem(MenuId.ChatAttachmentsContext, {
	group: '1_cutcopypaste',
	order: 10,
	command: copyPathCommand,
	when: ResourceContextKey.IsFileSystemResource
});

MenuRegistry.appendMenuItem(MenuId.ChatAttachmentsContext, {
	group: '1_cutcopypaste',
	order: 20,
	command: copyRelativePathCommand,
	when: ResourceContextKey.IsFileSystemResource
});

// Chat resource anchor attachments/anchors context menu

for (const menuId of [MenuId.ChatInlineResourceAnchorContext, MenuId.ChatInputResourceAttachmentContext]) {
	MenuRegistry.appendMenuItem(menuId, {
		group: 'navigation',
		order: 10,
		command: openToSideCommand,
		when: ContextKeyExpr.and(ResourceContextKey.HasResource, ExplorerFolderContext.toNegated())
	});

	appendRevealInSideBarMenuItem(menuId, 'navigation', 20, ResourceContextKey.IsFileSystemResource);

	MenuRegistry.appendMenuItem(menuId, {
		group: '1_cutcopypaste',
		order: 10,
		command: copyPathCommand,
		when: ResourceContextKey.IsFileSystemResource
	});

	MenuRegistry.appendMenuItem(menuId, {
		group: '1_cutcopypaste',
		order: 20,
		command: copyRelativePathCommand,
		when: ResourceContextKey.IsFileSystemResource
	});
}
