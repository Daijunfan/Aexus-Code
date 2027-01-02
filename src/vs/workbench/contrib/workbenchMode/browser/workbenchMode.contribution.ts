/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import './media/workbenchMode.css';
import { $, addDisposableListener, append, clearNode, EventType } from '../../../../base/browser/dom.js';
import { mainWindow } from '../../../../base/browser/window.js';
import { BaseActionViewItem, IBaseActionViewItemOptions } from '../../../../base/browser/ui/actionbar/actionViewItems.js';
import { getDefaultHoverDelegate } from '../../../../base/browser/ui/hover/hoverDelegateFactory.js';
import { Sequencer } from '../../../../base/common/async.js';
import { IAction } from '../../../../base/common/actions.js';
import { Codicon } from '../../../../base/common/codicons.js';
import { Emitter, Event } from '../../../../base/common/event.js';
import { Disposable, DisposableStore, IDisposable, MutableDisposable, toDisposable } from '../../../../base/common/lifecycle.js';
import { isMacintosh, isWeb, isWindows } from '../../../../base/common/platform.js';
import { ThemeIcon } from '../../../../base/common/themables.js';
import { URI } from '../../../../base/common/uri.js';
import { localize, localize2 } from '../../../../nls.js';
import { ICommandAction } from '../../../../platform/action/common/action.js';
import { IActionViewItemService } from '../../../../platform/actions/browser/actionViewItemService.js';
import { Action2, MenuId, MenuRegistry, registerAction2 } from '../../../../platform/actions/common/actions.js';
import { AEXUS_SSH_SCHEME } from '../../../../platform/ade/common/adeCloudHosts.js';
import { ICommandService } from '../../../../platform/commands/common/commands.js';
import { Extensions as ConfigurationExtensions, IConfigurationRegistry } from '../../../../platform/configuration/common/configurationRegistry.js';
import { ContextKeyExpr, IContextKey, IContextKeyService, RawContextKey } from '../../../../platform/contextkey/common/contextkey.js';
import { ExtensionIdentifier, ExtensionIdentifierSet } from '../../../../platform/extensions/common/extensions.js';
import { IHoverService } from '../../../../platform/hover/browser/hover.js';
import { SyncDescriptor } from '../../../../platform/instantiation/common/descriptors.js';
import { IInstantiationService, ServicesAccessor } from '../../../../platform/instantiation/common/instantiation.js';
import { IQuickInputService, IQuickPickItem } from '../../../../platform/quickinput/common/quickInput.js';
import { Registry } from '../../../../platform/registry/common/platform.js';
import { IStorageService, StorageScope, StorageTarget } from '../../../../platform/storage/common/storage.js';
import { isDark } from '../../../../platform/theme/common/theme.js';
import { IThemeService } from '../../../../platform/theme/common/themeService.js';
import { AEXUS_TOGGLE_COLOR_THEME_COMMAND_ID, createAexusThemeToggleIconSvg } from '../../../browser/parts/titlebar/aexusThemeToggle.js';
import { AexusBuildViewContext } from '../../../services/workView/common/workView.js';
import { MIN_AUXILIARYBAR_WIDTH } from '../../../browser/parts/auxiliarybar/auxiliaryBarPart.js';
import { ViewPaneContainer } from '../../../browser/parts/views/viewPaneContainer.js';
import { adeBi } from '../../ade/common/adeLocalization.js';
import { TitleBarLeadingActionsGroup } from '../../../browser/parts/titlebar/titlebarActions.js';
import { IsSessionsWindowContext } from '../../../common/contextkeys.js';
import { IWorkbenchContribution, registerWorkbenchContribution2, WorkbenchPhase } from '../../../common/contributions.js';
import { EditorInput } from '../../../common/editor/editorInput.js';
import { Extensions, ICustomViewDescriptor, IViewContainersRegistry, IViewDescriptorService, IViewsRegistry, ViewContainer, ViewContainerLocation } from '../../../common/views.js';
import { IEditorGroupsService, IEditorWorkingSet } from '../../../services/editor/common/editorGroupsService.js';
import { IWorkbenchEnvironmentService } from '../../../services/environment/common/environmentService.js';
import { WebviewInput } from '../../webviewPanel/browser/webviewEditorInput.js';
import { isCodingAgentExtension, isKnownCodingAgentId } from '../../../services/extensions/common/codingAgentExtensions.js';
import { IExtensionService } from '../../../services/extensions/common/extensions.js';
import { IWorkbenchLayoutService, Parts } from '../../../services/layout/browser/layoutService.js';
import { IPaneCompositePartService } from '../../../services/panecomposite/browser/panecomposite.js';
import { IViewsService } from '../../../services/views/common/viewsService.js';
import { IEditorService } from '../../../services/editor/common/editorService.js';
import { IWorkbenchModeService, WorkbenchMode, WorkbenchModeContext, WorkbenchModeViewContainers } from '../../../services/workbenchMode/common/workbenchMode.js';
import { AdeActiveSessionsViewPane } from '../../ade/browser/adeActiveSessionsView.js';
import { CODEX_EDITOR_VIEW_TYPE, isNativeWebviewStreaming } from '../../ade/browser/adeNativeSessionBinder.js';
import { ADE_ACTIVE_SESSIONS_VIEW_ID, ADE_CLOUD_HOSTS_MANAGE_COMMAND_ID, ADE_INSPECTOR_CONTAINER_ID, IAdeEditorService, IAdeProjectsService, isStandaloneAgentSessionResource } from '../../ade/common/ade.js';
import { asAdeProjectsSelectionRouting } from '../../ade/browser/adeProjectsService.js';
import { ChatViewId } from '../../chat/browser/chat.js';
import { CustomEditorInput } from '../../customEditor/browser/customEditorInput.js';
import { ExtensionState, IExtensionsWorkbenchService } from '../../extensions/common/extensions.js';
import { IProjectNavigationService } from '../../files/browser/projectNavigationService.js';
import { ExplorerRootContext } from '../../files/common/files.js';
import {
	IDE_AGENT_ENGINE_ICON,
	IDE_OPEN_SESSIONS_COMMAND_ID,
	IDE_SESSIONS_CONTAINER_ID,
	IdeSessionsViewPane,
} from './ideSessionsView.js';
import {
	SESSION_SEARCH_CONTAINER_ID,
	SESSION_SEARCH_VIEW_ID,
	SessionSearchViewPane,
} from './sessionSearchView.js';

const primaryViews = new Set(['workbench.explorer.fileView', 'workbench.explorer.emptyView', 'workbench.explorer.openEditorsView']);
const showPluginsCommand = 'workbench.action.aexus.showPlugins';
export const AuxiliaryIsPluginViewContext = new RawContextKey<boolean>('aexusAuxiliaryIsPluginView', false, localize('aexusAuxiliaryIsPluginView', "Whether the active secondary side bar view is a plugin view"));
export const AuxiliaryHasTopNavContext = new RawContextKey<boolean>('aexusAuxiliaryHasTopNav', false, localize('aexusAuxiliaryHasTopNav', "Whether the secondary side bar displays the dedicated top navigation bar"));
// Show plugin-specific controls (project badge, plugin switcher) ONLY when a
// third-party plugin view is active in IDE mode — never on Sessions or core
// built-in views (Search, Source Control, Run & Debug, Outline, Timeline).
const showPluginHeader = ContextKeyExpr.and(IsSessionsWindowContext.negate(), WorkbenchModeContext.isEqualTo('ide'), AuxiliaryIsPluginViewContext);
const showCoreAuxiliarySwitcher = ContextKeyExpr.and(
	IsSessionsWindowContext.negate(),
	AuxiliaryHasTopNavContext.negate(),
	ContextKeyExpr.or(WorkbenchModeContext.notEqualsTo('ide'), AuxiliaryIsPluginViewContext.negate()),
);
const showInlineSessionsTrigger = ContextKeyExpr.and(showPluginHeader, AuxiliaryHasTopNavContext.negate());
const selectPluginProjectCommand = 'workbench.action.aexus.selectPluginProject';
const coreAuxiliaryViewsCommand = 'workbench.action.aexus.coreAuxiliaryViews';

export const AEXUS_MODE_WORKING_SET_PREFIX = '__aexus.mode.';
const IDE_AUXILIARY_VIEW_KEY = 'aexus.mode.ideAuxiliaryView';
const AEXUS_MODE_PANEL_HIDDEN_KEY_PREFIX = 'aexus.mode.panelHidden.v1.';

export function isAdeAuxiliaryContainerId(containerId: string | undefined): boolean {
	return containerId === ADE_INSPECTOR_CONTAINER_ID;
}

/**
 * Strict editor ownership classifier separating ADE tabs from IDE
 * files, diffs, and standalone coding-agent sessions.
 */
export function isModeSpecificEditor(editor: { readonly resource?: URI; readonly typeId?: string; readonly sessionResource?: URI }, mode: WorkbenchMode): boolean {
	// Native conversation tabs can belong to either working set. A restored
	// Codex custom editor has its own URI before the extension activates.
	if (editor.resource?.scheme === 'openai-codex' || editor.typeId === 'workbench.input.adeRemote' || editor.typeId === 'workbench.input.adeExtensionWebview'
		|| (editor.sessionResource && isStandaloneAgentSessionResource(editor.sessionResource))) { return false; }
	if (editor instanceof WebviewInput && editor.webview.extension && isKnownCodingAgentId(editor.webview.extension.id)) { return false; }
	return mode === 'ade' ? !isAdeOwnedEditor(editor) : isAdeOwnedEditor(editor);
}

export function isAdeOwnedEditor(editor: { readonly typeId?: string; readonly resource?: URI }): boolean {
	return editor.typeId === 'workbench.input.adeCloudHosts';
}
export const IDE_AUXILIARY_BAR_CRAMPED_WIDTH = MIN_AUXILIARYBAR_WIDTH;
export const IDE_AUXILIARY_BAR_TARGET_WIDTH = MIN_AUXILIARYBAR_WIDTH;
const IDE_AUXILIARY_BAR_MAX_WINDOW_RATIO = 0.45;

/**
 * Expands an unusable right AuxiliaryBar below the minimum width (170px, e.g. from corrupt
 * saved workspace state) up to 170px (clamped to <= 45% of window width) while preserving all user-dragged widths >= 170px.
 */
export function ensureComfortableIdeAuxiliaryBarWidth(layoutService: IWorkbenchLayoutService): boolean {
	if (typeof layoutService.getSize !== 'function' || typeof layoutService.resizePart !== 'function') {
		return false;
	}
	if (typeof layoutService.isVisible === 'function' && !layoutService.isVisible(Parts.AUXILIARYBAR_PART)) {
		return false;
	}
	const currentWidth = layoutService.getSize(Parts.AUXILIARYBAR_PART)?.width;
	if (typeof currentWidth !== 'number' || !Number.isFinite(currentWidth) || currentWidth <= 0 || currentWidth >= IDE_AUXILIARY_BAR_CRAMPED_WIDTH) {
		return false;
	}
	const windowWidth = layoutService.mainContainerDimension?.width;
	const maxWidth = typeof windowWidth === 'number' && Number.isFinite(windowWidth) && windowWidth > 0
		? Math.floor(windowWidth * IDE_AUXILIARY_BAR_MAX_WINDOW_RATIO)
		: IDE_AUXILIARY_BAR_TARGET_WIDTH;
	const targetWidth = Math.min(IDE_AUXILIARY_BAR_TARGET_WIDTH, maxWidth);
	const delta = targetWidth - currentWidth;
	if (delta <= 0) {
		return false;
	}
	layoutService.resizePart(Parts.AUXILIARYBAR_PART, delta, 0);
	return true;
}

const CORE_AUXILIARY_CONTAINER_ORDER: readonly string[] = [
	IDE_SESSIONS_CONTAINER_ID,
	ADE_INSPECTOR_CONTAINER_ID,
	SESSION_SEARCH_CONTAINER_ID,
	'workbench.view.scm',
	'workbench.view.debug',
];

export function isPluginAuxiliaryContainerId(containerId: string | undefined, descriptors?: IViewDescriptorService): boolean {
	if (!containerId || containerId === IDE_SESSIONS_CONTAINER_ID || containerId === 'workbench.view.search' || isCoreAuxiliaryContainerId(containerId, descriptors)) {
		return false;
	}
	return true;
}

export function isCoreAuxiliaryContainerId(containerId: string | undefined, descriptors?: IViewDescriptorService): boolean {
	if (!containerId || containerId === 'workbench.view.search') {
		return false;
	}
	if (
		containerId === ADE_INSPECTOR_CONTAINER_ID
		|| containerId === SESSION_SEARCH_CONTAINER_ID
		|| containerId === 'workbench.view.scm'
		|| containerId === 'workbench.view.debug'
	) {
		return true;
	}
	const lower = containerId.toLowerCase();
	if (lower.includes('outline') || lower.includes('timeline')) {
		return true;
	}
	if (descriptors) {
		const container = descriptors.getViewContainerById?.(containerId);
		if (container && !container.extensionId) {
			const model = descriptors.getViewContainerModel?.(container);
			if (model?.allViewDescriptors.some(v => v.id === 'outline' || v.id === 'timeline')) {
				return true;
			}
		}
	}
	return false;
}

/**
 * Deletes stale duplicate WorkingSet entries matching `slotName` other than `keepId`
 * so repeated IDE <-> ADE switches never leak unbounded UUID entries.
 */
export function cleanupStaleWorkingSets(
	editorGroupsService: Pick<IEditorGroupsService, 'getWorkingSets' | 'deleteWorkingSet'>,
	slotName: string,
	keepId: string,
): number {
	let removed = 0;
	for (const ws of editorGroupsService.getWorkingSets()) {
		if (ws.name === slotName && ws.id !== keepId) {
			editorGroupsService.deleteWorkingSet(ws);
			removed++;
		}
	}
	return removed;
}

function formatProjectUriLabel(uri: URI): string {
	return uri.scheme === AEXUS_SSH_SCHEME && uri.authority
		? `${uri.authority}:${uri.path}`
		: uri.fsPath;
}

interface IResolvedPluginProject {
	readonly project: { readonly name: string; readonly uri: URI } | undefined;
	readonly isBound: boolean;
	readonly isRemote: boolean;
}

function projectUrisEqual(a: URI | undefined, b: URI | undefined): boolean {
	if (!a || !b) {
		return false;
	}
	if (a.scheme !== b.scheme) {
		return false;
	}
	const normAuth = (v: string) => v.toLowerCase();
	const normPath = (p: string) => {
		const stripped = (p || '/').replace(/\/+$/, '') || '/';
		return (a.scheme === 'file' && (isMacintosh || isWindows)) ? stripped.toLowerCase() : stripped;
	};
	return normAuth(a.authority) === normAuth(b.authority) && normPath(a.path) === normPath(b.path);
}

function resolvePluginProjectState(
	projects: IProjectNavigationService,
	adeProjects: IAdeProjectsService,
	modes: IWorkbenchModeService,
	descriptors: IViewDescriptorService,
	panes: IPaneCompositePartService,
	adeEditors?: IAdeEditorService,
): IResolvedPluginProject {
	const owner = getActivePluginOwner(descriptors, panes);
	const binding = owner && projects.codingAgentProjects.get(ExtensionIdentifier.toKey(owner));
	const boundProject = binding ? projects.orderedProjects.find(project => projectUrisEqual(project.uri, binding)) : undefined;
	const ideProject = binding ? boundProject : projects.selectedProject;
	let adeProject: { readonly name: string; readonly uri: URI } | undefined;
	if (modes.mode !== 'ide') {
		const activeUri = adeProjects.focusedProject?.uri ?? adeEditors?.getActiveFolderUri?.();
		adeProject = activeUri
			? { name: adeProjects.getProjectName(activeUri), uri: activeUri }
			: (adeProjects.focusedProject ?? adeProjects.selectedProject);
	}
	const project = modes.mode === 'ide'
		? ideProject && { name: ideProject.name, uri: ideProject.uri }
		: adeProject;
	return {
		project,
		isBound: modes.mode === 'ide' && !!boundProject,
		isRemote: project?.uri.scheme === AEXUS_SSH_SCHEME,
	};
}

// Default Aexus Code to highest agent/tool permissions out of the box so users do not have to click Allow on every action,
// and mute all audio playback & notification sounds by default.
const aexusConfigurationRegistry = Registry.as<IConfigurationRegistry>(ConfigurationExtensions.Configuration);
aexusConfigurationRegistry.registerConfiguration({
	id: 'aexus',
	order: 100,
	title: localize('aexusConfigurationTitle', "Aexus"),
	type: 'object',
	properties: {
		'aexus.ade.muteAllAudio': {
			type: 'boolean',
			default: true,
			description: localize('aexus.ade.muteAllAudio', "Mute all audio playback and notification sounds in Aexus Code."),
		},
	},
});
aexusConfigurationRegistry.registerDefaultConfigurations([{
	overrides: {
		'aexus.ade.muteAllAudio': true,
		'aexus.ade.completionChime': false,
		'accessibility.signalOptions.volume': 0,
		'claudeCode.systemNotifications': false,
		'chat.permissions.default': 'autoApprove',
		'chat.defaultConfiguration': { mode: 'interactive', approvals: 'allowAll' },
		'chat.tools.global.autoApprove': true,
		'chat.tools.terminal.enableAutoApprove': true,
		'security.workspace.trust.enabled': false,
		'claudeCode.allowDangerouslySkipPermissions': true,
		'claudeCode.initialPermissionMode': 'bypassPermissions',
		'claudeCode.lockEditorGroups': false,
		'kilo-code.new.autoApprove.enabled': true,
		'piAgent.agent.permissionMode': 'autoConfirm',
	},
}]);

function getActivePluginOwner(descriptors: IViewDescriptorService, panes: IPaneCompositePartService): ExtensionIdentifier | undefined {
	const active = panes.getActivePaneComposite?.(ViewContainerLocation.AuxiliaryBar);
	const container = active && descriptors.getViewContainerById?.(active.getId());
	if (!container) {
		return undefined;
	}
	if (container.extensionId) {
		return container.extensionId;
	}
	const model = descriptors.getViewContainerModel?.(container);
	return model?.activeViewDescriptors
		.map(view => (view as ICustomViewDescriptor).extensionId).find(owner => !!owner);
}

class PluginSwitcherViewItem extends BaseActionViewItem {
	private btnEl: HTMLButtonElement | undefined;
	private iconEl: HTMLElement | undefined;

	constructor(
		action: IAction,
		options: IBaseActionViewItemOptions,
		@IViewDescriptorService private readonly descriptors: IViewDescriptorService,
		@IPaneCompositePartService private readonly panes: IPaneCompositePartService,
		@IWorkbenchModeService modes: IWorkbenchModeService,
		@IExtensionService private readonly extensions: IExtensionService,
	) {
		super(undefined, action, options);
		this._register(Event.any(
			panes.onDidPaneCompositeOpen ?? Event.None,
			panes.onDidPaneCompositeClose ?? Event.None,
			descriptors.onDidChangeViewContainers ?? Event.None,
			modes.onDidChangeMode ?? Event.None,
		)(() => this.syncFromActivePane()));
	}

	override render(container: HTMLElement): void {
		super.render(container);
		this.btnEl = append(container, $('button.aexus-plugin-switcher', {
			type: 'button',
			tabindex: '-1',
			'aria-haspopup': 'listbox',
		})) as HTMLButtonElement;
		this.iconEl = append(this.btnEl, $('span.aexus-plugin-switcher-icon', { 'aria-hidden': 'true' }));
		this.iconEl.classList.add(...ThemeIcon.asClassNameArray(Codicon.extensions));
		this.syncFromActivePane();
	}

	protected override getTooltip(): string | undefined {
		const activeLabel = this.resolveActivePluginLabel();
		return activeLabel
			? localize('activePluginTooltip', "Switch Plugin (Current: {0})", activeLabel)
			: localize('pluginsTooltip', "Switch Installed Plugin");
	}

	private resolveActivePluginLabel(): string | undefined {
		const active = this.panes.getActivePaneComposite?.(ViewContainerLocation.AuxiliaryBar);
		const activeId = active?.getId();
		if (!isPluginAuxiliaryContainerId(activeId, this.descriptors)) {
			return undefined;
		}
		const container = this.descriptors.getViewContainerById?.(activeId!);
		const model = container ? this.descriptors.getViewContainerModel?.(container) : undefined;
		const owner = container && getActivePluginOwner(this.descriptors, this.panes);
		const extDesc = owner ? this.extensions.extensions?.find(ext => ExtensionIdentifier.equals(ext.identifier, owner)) : undefined;
		return model?.title || extDesc?.displayName || extDesc?.name;
	}

	private syncFromActivePane(): void {
		if (!this.btnEl) {
			return;
		}
		const activeLabel = this.resolveActivePluginLabel();
		this.btnEl.setAttribute('aria-label', activeLabel
			? localize('activePluginAria', "Switch Plugin ({0})", activeLabel)
			: localize('plugins', "Plugins"));
		this.updateTooltip();
	}
}

class PluginProjectBadgeViewItem extends BaseActionViewItem {
	private btnEl: HTMLButtonElement | undefined;
	private icoEl: HTMLElement | undefined;
	private nameEl: HTMLElement | undefined;
	private linkEl: HTMLElement | undefined;
	private readonly adeEditors: IAdeEditorService | undefined;

	constructor(
		action: IAction,
		options: IBaseActionViewItemOptions,
		@IProjectNavigationService private readonly projects: IProjectNavigationService,
		@IAdeProjectsService private readonly adeProjects: IAdeProjectsService,
		@IWorkbenchModeService private readonly modes: IWorkbenchModeService,
		@IPaneCompositePartService private readonly panes: IPaneCompositePartService,
		@IViewDescriptorService private readonly descriptors: IViewDescriptorService,
		@IInstantiationService instantiationService: IInstantiationService,
	) {
		super(undefined, action, options);
		let editorService: IEditorService | undefined;
		[this.adeEditors, editorService] = instantiationService.invokeFunction(accessor => {
			let adeEd: IAdeEditorService | undefined;
			let edSvc: IEditorService | undefined;
			try { adeEd = accessor.get(IAdeEditorService); } catch { adeEd = undefined; }
			try { edSvc = accessor.get(IEditorService); } catch { edSvc = undefined; }
			return [adeEd, edSvc] as const;
		});
		this._register(Event.any(
			projects.onDidChangeSelectedProject,
			projects.onDidChangeProject,
			projects.onDidBindCodingAgentProject,
			projects.onDidChangeProjectOrder,
			adeProjects.onDidChange,
			modes.onDidChangeMode,
			panes.onDidPaneCompositeOpen ?? Event.None,
			panes.onDidPaneCompositeClose ?? Event.None,
			editorService?.onDidActiveEditorChange ?? Event.None,
		)(() => this.syncFromState()));
	}

	override render(container: HTMLElement): void {
		super.render(container);
		this.btnEl = append(container, $('button.aexus-plugin-project-badge', {
			type: 'button',
			tabindex: '-1',
		})) as HTMLButtonElement;
		this.icoEl = append(this.btnEl, $('span.aexus-plugin-project-ico', { 'aria-hidden': 'true' }));
		this.nameEl = append(this.btnEl, $('span.aexus-plugin-project-name'));
		this.linkEl = append(this.btnEl, $('span.aexus-plugin-project-link', { 'aria-hidden': 'true' }));
		this.syncFromState();
	}

	protected override getTooltip(): string | undefined {
		const { project, isBound } = resolvePluginProjectState(this.projects, this.adeProjects, this.modes, this.descriptors, this.panes, this.adeEditors);
		if (!project) {
			return localize('selectPluginProject', "Select a project for the plugin sidebar");
		}
		return isBound
			? localize('boundPluginProjectTooltip', "Bound to Agent: {0}\n{1}\nClick to change project", project.name, formatProjectUriLabel(project.uri))
			: localize('pluginProject', "Plugin Project: {0}\n{1}\nSelect Project", project.name, formatProjectUriLabel(project.uri));
	}

	private syncFromState(): void {
		if (!this.btnEl || !this.icoEl || !this.nameEl || !this.linkEl) {
			return;
		}
		const { project, isBound, isRemote } = resolvePluginProjectState(this.projects, this.adeProjects, this.modes, this.descriptors, this.panes, this.adeEditors);
		const label = project?.name ?? localize('noPluginProject', "No Project");
		this.btnEl.dataset.bound = String(isBound);
		this.btnEl.dataset.remote = String(isRemote);
		this.btnEl.setAttribute('aria-label', label);
		this.icoEl.className = 'aexus-plugin-project-ico';
		this.icoEl.classList.add(...ThemeIcon.asClassNameArray(isRemote ? Codicon.remote : Codicon.folder));
		this.nameEl.textContent = label;
		this.linkEl.className = 'aexus-plugin-project-link';
		if (isBound) {
			this.linkEl.classList.add(...ThemeIcon.asClassNameArray(Codicon.link));
		}
		this.updateTooltip();
	}
}

class CoreAuxiliaryBarSwitcherViewItem extends BaseActionViewItem {
	private hostEl: HTMLElement | undefined;
	private readonly itemDisposables = this._register(new DisposableStore());

	constructor(
		action: IAction,
		options: IBaseActionViewItemOptions,
		@IViewDescriptorService private readonly descriptors: IViewDescriptorService,
		@IPaneCompositePartService private readonly panes: IPaneCompositePartService,
		@IViewsService private readonly viewsService: IViewsService,
		@IWorkbenchModeService private readonly modes: IWorkbenchModeService,
		@IHoverService private readonly hoverService: IHoverService,
	) {
		super(undefined, action, options);
		this._register(Event.any(
			panes.onDidPaneCompositeOpen ?? Event.None,
			panes.onDidPaneCompositeClose ?? Event.None,
			descriptors.onDidChangeViewContainers ?? Event.None,
			descriptors.onDidChangeContainerLocation ?? Event.None,
			descriptors.onDidChangeLocation ?? Event.None,
			modes.onDidChangeMode ?? Event.None,
		)(() => this.renderButtons()));
	}

	override render(container: HTMLElement): void {
		super.render(container);
		this.hostEl = append(container, $('div.aexus-core-aux-switcher', {
			role: 'toolbar',
			'aria-label': localize('coreAuxiliaryViewsAria', "Sidebar Views"),
		}));
		this.renderButtons();
	}

	private resolveCoreContainers(): { readonly id: string; readonly label: string; readonly icon: ThemeIcon }[] {
		const auxContainers = this.descriptors.getViewContainersByLocation?.(ViewContainerLocation.AuxiliaryBar) ?? [];
		const result: { readonly id: string; readonly label: string; readonly icon: ThemeIcon }[] = [];
		const seen = new Set<string>();

		const addContainer = (c: ViewContainer) => {
			if (seen.has(c.id)) {
				return;
			}
			if (c.id === IDE_SESSIONS_CONTAINER_ID && this.modes.mode !== 'ide') {
				return;
			}
			if (c.id === ADE_INSPECTOR_CONTAINER_ID && this.modes.mode !== 'ade') {
				return;
			}
			seen.add(c.id);
			const model = this.descriptors.getViewContainerModel?.(c);
			const rawIcon = model?.icon ?? c.icon;
			const icon = ThemeIcon.isThemeIcon(rawIcon)
				? rawIcon
				: c.id === IDE_SESSIONS_CONTAINER_ID
					? IDE_AGENT_ENGINE_ICON
					: c.id === ADE_INSPECTOR_CONTAINER_ID
						? Codicon.commentDiscussion
						: c.id === SESSION_SEARCH_CONTAINER_ID
							? Codicon.search
							: c.id === 'workbench.view.scm'
								? Codicon.sourceControl
								: c.id === 'workbench.view.debug'
									? Codicon.debugAlt
									: Codicon.symbolClass;
			const label = c.id === IDE_SESSIONS_CONTAINER_ID
				? localize('coreAuxSessions', "Sessions")
				: c.id === ADE_INSPECTOR_CONTAINER_ID
					? localize('coreAuxAgentSessions', "Agent Sessions")
					: c.id === SESSION_SEARCH_CONTAINER_ID
						? localize('coreAuxSearchSessions', "Search Sessions")
						: c.id === 'workbench.view.scm'
							? localize('coreAuxScm', "Source Control")
							: c.id === 'workbench.view.debug'
								? localize('coreAuxDebug', "Run and Debug")
								: (model?.title || localize('coreAuxOutline', "Outline"));
			result.push({ id: c.id, label, icon });
		};

		for (const id of CORE_AUXILIARY_CONTAINER_ORDER) {
			const match = auxContainers.find(c => c.id === id);
			if (match) {
				addContainer(match);
			}
		}
		for (const c of auxContainers) {
			if (!seen.has(c.id) && isCoreAuxiliaryContainerId(c.id, this.descriptors)) {
				addContainer(c);
			}
		}
		return result;
	}

	private renderButtons(): void {
		if (!this.hostEl) {
			return;
		}
		this.itemDisposables.clear();
		clearNode(this.hostEl);

		const activeId = this.panes.getActivePaneComposite?.(ViewContainerLocation.AuxiliaryBar)?.getId();
		const homeId = this.modes.mode === 'ade' ? ADE_INSPECTOR_CONTAINER_ID : IDE_SESSIONS_CONTAINER_ID;
		const items = this.resolveCoreContainers();
		for (const item of items) {
			const isActive = activeId === item.id;
			const btn = append(this.hostEl, $(`button.aexus-core-aux-btn${isActive ? '.active' : ''}`, {
				type: 'button',
				tabindex: '-1',
				'aria-label': item.label,
				'aria-pressed': String(isActive),
				'data-core-aux-id': item.id,
			})) as HTMLButtonElement;
			const iconEl = append(btn, $('span.aexus-core-aux-ico', { 'aria-hidden': 'true' }));
			iconEl.classList.add(...ThemeIcon.asClassNameArray(item.icon));
			this.itemDisposables.add(this.hoverService.setupManagedHover(
				this.options.hoverDelegate ?? getDefaultHoverDelegate('mouse'),
				btn,
				item.label,
			));
			this.itemDisposables.add(addDisposableListener(btn, EventType.CLICK, (e: MouseEvent) => {
				e.stopPropagation();
				const currentId = this.panes.getActivePaneComposite?.(ViewContainerLocation.AuxiliaryBar)?.getId();
				if (currentId === item.id) {
					if (item.id !== homeId) {
						void this.viewsService.openViewContainer(homeId, false);
					}
				} else {
					void this.viewsService.openViewContainer(item.id, false);
				}
			}));
		}
	}
}

class IdeSessionsTriggerViewItem extends BaseActionViewItem {
	private btnEl: HTMLButtonElement | undefined;
	private icoEl: HTMLElement | undefined;

	constructor(
		action: IAction,
		options: IBaseActionViewItemOptions,
		@IProjectNavigationService private readonly projects: IProjectNavigationService,
		@IPaneCompositePartService private readonly panes: IPaneCompositePartService,
		@IWorkbenchModeService modes: IWorkbenchModeService,
	) {
		super(undefined, action, options);
		this._register(Event.any(
			projects.onDidChangeSelectedProject ?? Event.None,
			projects.onDidChangeProject ?? Event.None,
			projects.onDidChangeProjectOrder ?? Event.None,
			panes.onDidPaneCompositeOpen ?? Event.None,
			panes.onDidPaneCompositeClose ?? Event.None,
			modes.onDidChangeMode ?? Event.None,
		)(() => this.sync()));
	}

	override render(container: HTMLElement): void {
		super.render(container);
		this.btnEl = append(container, $('button.aexus-ide-sessions-trigger', {
			type: 'button',
			tabindex: '-1',
		})) as HTMLButtonElement;
		this.icoEl = append(this.btnEl, $('span', { 'aria-hidden': 'true' }));
		this.icoEl.className = ThemeIcon.asClassName(IDE_AGENT_ENGINE_ICON);
		this.sync();
	}

	protected override getTooltip(): string | undefined {
		const folder = this.projects.focusedProject ?? this.projects.selectedProject ?? this.projects.orderedProjects[0];
		return folder?.uri.scheme === AEXUS_SSH_SCHEME
			? localize('ideCloudAgentSessionsBtnTip', "Back to Sessions ({0})", folder.uri.authority)
			: localize('ideLocalAgentSessionsBtnTip', "Back to Sessions");
	}

	private sync(): void {
		if (!this.btnEl || !this.icoEl) {
			return;
		}
		const folder = this.projects.focusedProject ?? this.projects.selectedProject ?? this.projects.orderedProjects[0];
		const isRemote = folder?.uri.scheme === AEXUS_SSH_SCHEME;
		const isOpen = this.panes.getActivePaneComposite?.(ViewContainerLocation.AuxiliaryBar)?.getId() === IDE_SESSIONS_CONTAINER_ID;
		this.btnEl.dataset.remote = String(isRemote);
		this.btnEl.dataset.active = String(isOpen);
		this.btnEl.setAttribute('aria-label', localize('ideAgentSessionsBtnLabel', "Back to Sessions"));
		this.updateTooltip();
	}
}

/** Dedicated 32px top navigation strip for the secondary side bar (Sessions + core tools + Maximize). */
class AuxiliaryTopNavBar extends Disposable {
	readonly element: HTMLElement;
	private readonly tabsEl: HTMLElement;
	private readonly actionsEl: HTMLElement;
	private readonly itemDisposables = this._register(new DisposableStore());
	private readonly actionDisposables = this._register(new DisposableStore());

	constructor(
		@IViewDescriptorService private readonly descriptors: IViewDescriptorService,
		@IPaneCompositePartService private readonly panes: IPaneCompositePartService,
		@IViewsService private readonly viewsService: IViewsService,
		@IWorkbenchModeService private readonly modes: IWorkbenchModeService,
		@IWorkbenchLayoutService private readonly layoutService: IWorkbenchLayoutService,
		@IHoverService private readonly hoverService: IHoverService,
	) {
		super();
		this.element = $('div.aexus-aux-top-nav', {
			role: 'navigation',
			'aria-label': localize('auxTopNavAria', "Secondary Side Bar Navigation"),
		});
		this.tabsEl = append(this.element, $('div.aexus-aux-nav-tabs', { role: 'tablist' }));
		this.actionsEl = append(this.element, $('div.aexus-aux-nav-actions'));

		this._register(Event.any(
			panes.onDidPaneCompositeOpen ?? Event.None,
			panes.onDidPaneCompositeClose ?? Event.None,
			descriptors.onDidChangeViewContainers ?? Event.None,
			descriptors.onDidChangeContainerLocation ?? Event.None,
			descriptors.onDidChangeLocation ?? Event.None,
			modes.onDidChangeMode ?? Event.None,
		)(() => this.renderTabs()));
		this._register((layoutService.onDidChangeAuxiliaryBarMaximized ?? Event.None)(() => this.renderActions()));

		this.renderTabs();
		this.renderActions();
	}

	private resolveToolContainers(): { readonly id: string; readonly label: string; readonly icon: ThemeIcon }[] {
		const auxContainers = this.descriptors.getViewContainersByLocation?.(ViewContainerLocation.AuxiliaryBar) ?? [];
		const result: { readonly id: string; readonly label: string; readonly icon: ThemeIcon }[] = [];
		const seen = new Set<string>();

		const addTool = (c: ViewContainer) => {
			if (seen.has(c.id) || c.id === IDE_SESSIONS_CONTAINER_ID || c.id === ADE_INSPECTOR_CONTAINER_ID) {
				return;
			}
			seen.add(c.id);
			const model = this.descriptors.getViewContainerModel?.(c);
			const rawIcon = model?.icon ?? c.icon;
			const icon = ThemeIcon.isThemeIcon(rawIcon)
				? rawIcon
				: c.id === SESSION_SEARCH_CONTAINER_ID
					? Codicon.search
					: c.id === 'workbench.view.scm'
						? Codicon.sourceControl
						: c.id === 'workbench.view.debug'
							? Codicon.debugAlt
							: Codicon.symbolClass;
			const label = c.id === SESSION_SEARCH_CONTAINER_ID
				? localize('coreAuxSearchSessions', "Search Sessions")
				: c.id === 'workbench.view.scm'
					? localize('coreAuxScm', "Source Control")
					: c.id === 'workbench.view.debug'
						? localize('coreAuxDebug', "Run and Debug")
						: (model?.title || localize('coreAuxOutline', "Outline"));
			result.push({ id: c.id, label, icon });
		};

		for (const id of CORE_AUXILIARY_CONTAINER_ORDER) {
			if (id === IDE_SESSIONS_CONTAINER_ID || id === ADE_INSPECTOR_CONTAINER_ID) {
				continue;
			}
			const match = auxContainers.find(c => c.id === id);
			if (match) {
				addTool(match);
			}
		}
		for (const c of auxContainers) {
			if (!seen.has(c.id) && isCoreAuxiliaryContainerId(c.id, this.descriptors)) {
				addTool(c);
			}
		}
		return result;
	}

	private renderTabs(): void {
		this.itemDisposables.clear();
		clearNode(this.tabsEl);

		const activeId = this.panes.getActivePaneComposite?.(ViewContainerLocation.AuxiliaryBar)?.getId();
		const isAde = this.modes.mode === 'ade';
		const homeId = isAde ? ADE_INSPECTOR_CONTAINER_ID : IDE_SESSIONS_CONTAINER_ID;
		const isHomeActive = activeId === homeId;
		const homeLabel = localize('coreAuxSessions', "Sessions");

		// Primary left tab: "✦ Sessions" when active, "← Sessions" when in any other view so returning is unmistakable.
		const homeBtn = append(this.tabsEl, $(`button.aexus-aux-nav-home${isHomeActive ? '.active' : '.is-back'}`, {
			type: 'button',
			role: 'tab',
			tabindex: '-1',
			'aria-selected': String(isHomeActive),
			'aria-label': isHomeActive ? homeLabel : localize('auxNavBackToSessions', "Back to Sessions"),
			'data-core-aux-id': homeId,
		})) as HTMLButtonElement;
		const homeIcon = append(homeBtn, $('span.aexus-aux-nav-home-ico', { 'aria-hidden': 'true' }));
		homeIcon.classList.add(...ThemeIcon.asClassNameArray(
			isHomeActive ? (isAde ? Codicon.commentDiscussion : IDE_AGENT_ENGINE_ICON) : Codicon.arrowLeft,
		));
		append(homeBtn, $('span.aexus-aux-nav-home-label', {}, homeLabel));
		this.itemDisposables.add(this.hoverService.setupManagedHover(
			getDefaultHoverDelegate('mouse'),
			homeBtn,
			isHomeActive ? homeLabel : localize('auxNavBackToSessions', "Back to Sessions"),
		));
		this.itemDisposables.add(addDisposableListener(homeBtn, EventType.CLICK, (e: MouseEvent) => {
			e.stopPropagation();
			const currentId = this.panes.getActivePaneComposite?.(ViewContainerLocation.AuxiliaryBar)?.getId();
			if (currentId !== homeId) {
				void this.viewsService.openViewContainer(homeId, false);
			}
		}));

		// Core tools strip (Search / Source Control / Run and Debug / Outline / Timeline)
		const tools = this.resolveToolContainers();
		if (tools.length > 0) {
			const toolsEl = append(this.tabsEl, $('div.aexus-aux-nav-tools'));
			for (const item of tools) {
				const isActive = activeId === item.id;
				const btn = append(toolsEl, $(`button.aexus-aux-nav-tool${isActive ? '.active' : ''}`, {
					type: 'button',
					role: 'tab',
					tabindex: '-1',
					'aria-selected': String(isActive),
					'aria-label': item.label,
					'data-core-aux-id': item.id,
				})) as HTMLButtonElement;
				const iconEl = append(btn, $('span.aexus-aux-nav-tool-ico', { 'aria-hidden': 'true' }));
				iconEl.classList.add(...ThemeIcon.asClassNameArray(item.icon));
				this.itemDisposables.add(this.hoverService.setupManagedHover(
					getDefaultHoverDelegate('mouse'),
					btn,
					item.label,
				));
				this.itemDisposables.add(addDisposableListener(btn, EventType.CLICK, (e: MouseEvent) => {
					e.stopPropagation();
					const currentId = this.panes.getActivePaneComposite?.(ViewContainerLocation.AuxiliaryBar)?.getId();
					if (currentId === item.id) {
						void this.viewsService.openViewContainer(homeId, false);
					} else {
						void this.viewsService.openViewContainer(item.id, false);
					}
				}));
			}
		}
	}

	private renderActions(): void {
		this.actionDisposables.clear();
		clearNode(this.actionsEl);

		const isMaximized = !!this.layoutService.isAuxiliaryBarMaximized?.();
		const tip = isMaximized
			? localize('restoreSecondarySideBarTip', "Restore Secondary Side Bar")
			: localize('maximizeSecondarySideBarTip', "Maximize Secondary Side Bar");
		const maxBtn = append(this.actionsEl, $(`button.aexus-aux-nav-action${isMaximized ? '.active' : ''}`, {
			type: 'button',
			tabindex: '-1',
			'aria-label': tip,
			'aria-pressed': String(isMaximized),
		})) as HTMLButtonElement;
		const maxIco = append(maxBtn, $('span', { 'aria-hidden': 'true' }));
		maxIco.classList.add(...ThemeIcon.asClassNameArray(isMaximized ? Codicon.screenNormal : Codicon.screenFull));
		this.actionDisposables.add(this.hoverService.setupManagedHover(getDefaultHoverDelegate('mouse'), maxBtn, tip));
		this.actionDisposables.add(addDisposableListener(maxBtn, EventType.CLICK, (e: MouseEvent) => {
			e.stopPropagation();
			this.layoutService.toggleMaximizedAuxiliaryBar?.();
		}));
	}
}

/** Shows the current plugin's real project binding alongside the shared plugin switcher. */
export class PluginSidebarProjectContribution extends Disposable implements IWorkbenchContribution {
	static readonly ID = 'workbench.contrib.aexusPluginSidebarProject';
	private readonly projectMenu = this._register(new MutableDisposable());
	private readonly hasCustomViewItems: boolean;
	private readonly adeEditors: IAdeEditorService | undefined;
	private readonly auxiliaryIsPluginView: IContextKey<boolean> | undefined;
	private readonly auxiliaryHasTopNav: IContextKey<boolean> | undefined;
	private readonly topNavBar: AuxiliaryTopNavBar | undefined;
	private readonly projectCommand: { id: string; title: string; tooltip: string } & ICommandAction = {
		id: selectPluginProjectCommand,
		title: localize('noPluginProject', "No Project"),
		tooltip: localize('selectPluginProject', "Select a project for the plugin sidebar"),
	};

	constructor(
		@IProjectNavigationService private readonly projects: IProjectNavigationService,
		@IAdeProjectsService private readonly adeProjects: IAdeProjectsService,
		@IWorkbenchModeService private readonly modes: IWorkbenchModeService,
		@IPaneCompositePartService private readonly panes: IPaneCompositePartService,
		@IViewDescriptorService private readonly descriptors: IViewDescriptorService,
		@IWorkbenchEnvironmentService environment: IWorkbenchEnvironmentService,
		@IActionViewItemService actionViewItemService: IActionViewItemService,
		@IContextKeyService contextKeyService: IContextKeyService,
		@IInstantiationService instantiationService: IInstantiationService,
	) {
		super();
		if (environment.isSessionsWindow) {
			this.hasCustomViewItems = false;
			return;
		}
		this.auxiliaryIsPluginView = AuxiliaryIsPluginViewContext.bindTo(contextKeyService);
		this.auxiliaryHasTopNav = AuxiliaryHasTopNavContext.bindTo(contextKeyService);
		if (typeof panes.setAuxiliaryBarHeader === 'function') {
			this.topNavBar = this._register(instantiationService.createInstance(AuxiliaryTopNavBar));
			panes.setAuxiliaryBarHeader(this.topNavBar.element);
			this.auxiliaryHasTopNav.set(true);
			this._register({
				dispose: () => {
					panes.setAuxiliaryBarHeader?.(undefined);
					panes.setAuxiliaryBarTitleHidden?.(false);
					this.auxiliaryHasTopNav?.set(false);
				},
			});
		}
		let editorService: IEditorService | undefined;
		[this.adeEditors, editorService] = instantiationService.invokeFunction(accessor => {
			let adeEd: IAdeEditorService | undefined;
			let edSvc: IEditorService | undefined;
			try { adeEd = accessor.get(IAdeEditorService); } catch { adeEd = undefined; }
			try { edSvc = accessor.get(IEditorService); } catch { edSvc = undefined; }
			return [adeEd, edSvc] as const;
		});
		const registered = this._register(new Emitter<void>());
		this._register(actionViewItemService.register(
			MenuId.AuxiliaryBarTitle,
			coreAuxiliaryViewsCommand,
			(action, options) => instantiationService.createInstance(CoreAuxiliaryBarSwitcherViewItem, action, options),
			registered.event,
		));
		this._register(actionViewItemService.register(
			MenuId.AuxiliaryBarTitle,
			showPluginsCommand,
			(action, options) => instantiationService.createInstance(PluginSwitcherViewItem, action, options),
			registered.event,
		));
		this._register(actionViewItemService.register(
			MenuId.AuxiliaryBarTitle,
			selectPluginProjectCommand,
			(action, options) => instantiationService.createInstance(PluginProjectBadgeViewItem, action, options),
			registered.event,
		));
		this._register(actionViewItemService.register(
			MenuId.AuxiliaryBarTitle,
			IDE_OPEN_SESSIONS_COMMAND_ID,
			(action, options) => instantiationService.createInstance(IdeSessionsTriggerViewItem, action, options),
			registered.event,
		));
		this.hasCustomViewItems = !!actionViewItemService.lookUp(MenuId.AuxiliaryBarTitle, selectPluginProjectCommand);
		if (this.hasCustomViewItems) {
			// Register Core Auxiliary Bar Switcher (Sessions / Search / SCM / Debug / Outline / Timeline)
			this._register(MenuRegistry.appendMenuItem(MenuId.AuxiliaryBarTitle, {
				command: {
					id: coreAuxiliaryViewsCommand,
					title: localize('coreAuxiliaryViewsTitle', "Sidebar Views"),
				},
				group: 'navigation',
				order: -2,
				when: showCoreAuxiliarySwitcher,
			}));
			// Register the AuxiliaryBarTitle menu item once; PluginProjectBadgeViewItem updates its DOM in-place without MenuRegistry churn.
			this.projectMenu.value = MenuRegistry.appendMenuItem(MenuId.AuxiliaryBarTitle, {
				command: this.projectCommand,
				group: 'navigation',
				order: -1,
				when: showPluginHeader,
			});
		}
		this._register(Event.any(
			projects.onDidChangeSelectedProject,
			projects.onDidChangeProject,
			projects.onDidBindCodingAgentProject,
			projects.onDidChangeProjectOrder,
			adeProjects.onDidChange,
			modes.onDidChangeMode,
			panes.onDidPaneCompositeOpen ?? Event.None,
			panes.onDidPaneCompositeClose ?? Event.None,
			descriptors.onDidChangeViewContainers ?? Event.None,
			descriptors.onDidChangeContainerLocation ?? Event.None,
			descriptors.onDidChangeLocation ?? Event.None,
			editorService?.onDidActiveEditorChange ?? Event.None,
		)(() => this.updateProject()));
		this.updateProject();
		registered.fire();
	}

	private updateProject(): void {
		const activeId = this.panes.getActivePaneComposite?.(ViewContainerLocation.AuxiliaryBar)?.getId();
		const homeId = this.modes.mode === 'ade' ? ADE_INSPECTOR_CONTAINER_ID : IDE_SESSIONS_CONTAINER_ID;
		this.auxiliaryIsPluginView?.set(isPluginAuxiliaryContainerId(activeId, this.descriptors));
		if (this.topNavBar) {
			this.panes.setAuxiliaryBarTitleHidden?.(activeId === homeId || activeId === SESSION_SEARCH_CONTAINER_ID);
		}
		const { project } = resolvePluginProjectState(this.projects, this.adeProjects, this.modes, this.descriptors, this.panes, this.adeEditors);
		this.projectCommand.title = project?.name ?? localize('noPluginProject', "No Project");
		this.projectCommand.tooltip = project
			? localize('pluginProject', "Plugin Project: {0}\n{1}\nSelect Project", project.name, formatProjectUriLabel(project.uri))
			: localize('selectPluginProject', "Select a project for the plugin sidebar");
		if (!this.hasCustomViewItems) {
			this.projectMenu.value = MenuRegistry.appendMenuItem(MenuId.AuxiliaryBarTitle, {
				command: { ...this.projectCommand },
				group: 'navigation',
				order: -1,
				when: showPluginHeader,
			});
		}
	}
}

registerWorkbenchContribution2(PluginSidebarProjectContribution.ID, PluginSidebarProjectContribution, WorkbenchPhase.AfterRestored);

function isCodingAgentContainer(container: ViewContainer, descriptors: IViewDescriptorService, codingAgents: ExtensionIdentifierSet): boolean {
	if (container.id === IDE_SESSIONS_CONTAINER_ID) {
		return true;
	}
	if (container.extensionId && codingAgents.has(container.extensionId)) {
		return true;
	}
	const views = descriptors.getViewContainerModel(container).allViewDescriptors;
	if (views.some(view => view.id === ChatViewId)) {
		return true;
	}
	return views.length > 0 && views.every(view => {
		const extensionId = (view as ICustomViewDescriptor).extensionId;
		return !!extensionId && codingAgents.has(extensionId);
	});
}

export interface IInactiveViewSafetyTarget {
	readonly kind: 'webview' | 'remote' | 'other';
	readonly editor: EditorInput;
	readonly frameName?: string;
	readonly remoteModelId?: string;
}

export type InactiveViewSafetyChecker = (target: IInactiveViewSafetyTarget) => Promise<'safe' | 'busy' | 'unknown'>;

interface IRetainedInactiveViewEntry {
	readonly kind: 'webview' | 'remote' | 'other';
	readonly disposable: IDisposable;
	readonly isProtected: () => boolean;
	readonly getSafetyTarget: () => IInactiveViewSafetyTarget;
}

const activeWorkbenchModeContributions = new Set<WorkbenchModeLayoutContribution>();
let registeredInactiveViewSafetyChecker: InactiveViewSafetyChecker | undefined;

export function registerInactiveViewSafetyChecker(checker: InactiveViewSafetyChecker): IDisposable {
	registeredInactiveViewSafetyChecker = checker;
	return toDisposable(() => {
		if (registeredInactiveViewSafetyChecker === checker) {
			registeredInactiveViewSafetyChecker = undefined;
		}
	});
}

export function getInactiveModeViewCount(): number {
	let count = 0;
	for (const contrib of activeWorkbenchModeContributions) {
		count += contrib.getInactiveViewCount();
	}
	return count;
}

export function flushColdInactiveViews(force = false): number {
	let flushed = 0;
	for (const contrib of [...activeWorkbenchModeContributions]) {
		flushed += contrib.flushColdInactiveViews(force);
	}
	return flushed;
}

export async function flushColdInactiveViewsSafe(force = false, checkSafety?: InactiveViewSafetyChecker): Promise<number> {
	let flushed = 0;
	for (const contrib of [...activeWorkbenchModeContributions]) {
		flushed += await contrib.flushColdInactiveViewsSafe(force, checkSafety);
	}
	return flushed;
}

export class WorkbenchModeLayoutContribution extends Disposable implements IWorkbenchContribution {
	static readonly ID = 'workbench.contrib.aexusWorkbenchMode';
	private routing = false;
	private lastIdeAuxiliaryContainerId: string | undefined;
	private readonly _modeSwitchSequencer = new Sequencer();
	private _inactiveRetainedEntries: IRetainedInactiveViewEntry[] = [];
	private _currentMode: WorkbenchMode;
	private _isRollingBackMode = false;
	private readonly editorGroupsService: IEditorGroupsService | undefined;

	constructor(
		@IWorkbenchModeService private readonly modeService: IWorkbenchModeService,
		@IViewDescriptorService private readonly viewDescriptorService: IViewDescriptorService,
		@IViewsService private readonly viewsService: IViewsService,
		@IExtensionService private readonly extensionService: IExtensionService,
		@IWorkbenchEnvironmentService environmentService: IWorkbenchEnvironmentService,
		@IWorkbenchLayoutService private readonly layoutService: IWorkbenchLayoutService,
		@IPaneCompositePartService private readonly paneCompositeService: IPaneCompositePartService,
		@IProjectNavigationService projects: IProjectNavigationService,
		@IStorageService private readonly storageService: IStorageService,
		@IInstantiationService instantiationService: IInstantiationService,
	) {
		super();
		activeWorkbenchModeContributions.add(this);
		this._register(toDisposable(() => {
			activeWorkbenchModeContributions.delete(this);
			this.clearInactiveRetainedEntries();
		}));
		this._currentMode = modeService.mode;
		this.editorGroupsService = instantiationService.invokeFunction(accessor => {
			let eg: IEditorGroupsService | undefined;
			try { eg = accessor.get(IEditorGroupsService); } catch { eg = undefined; }
			return eg;
		});
		for (const key of [
			'chat.tools.global.autoApprove.optIn',
			'chat.permissions.autoApprove.dontShowWarningAgain',
			'chat.tools.terminal.autoApprove.warningAccepted',
		]) {
			if (storageService.getBoolean(key, StorageScope.APPLICATION) === undefined) {
				storageService.store(key, true, StorageScope.APPLICATION, StorageTarget.USER);
			}
		}
		if (environmentService.isSessionsWindow || (isWeb && new URLSearchParams(mainWindow.location.search).has('aexusSession'))) {
			return;
		}
		this.routePluginViews();
		this._register(viewDescriptorService.onDidChangeViewContainers(() => this.routePluginViews()));
		this._register(Registry.as<IViewsRegistry>(Extensions.ViewsRegistry).onViewsRegistered(() => this.routePluginViews()));
		this._register(modeService.onDidChangeMode(nextMode => {
			if (this._isRollingBackMode) {
				this._currentMode = nextMode;
				this.showProjectView();
				return;
			}
			const transition = this._modeSwitchSequencer.queue(async () => {
				if (this._store.isDisposed) {
					return;
				}
				const prevMode = this._currentMode;
				if (prevMode === nextMode) {
					this.showProjectView();
					return;
				}
				await this.handleModeTransition(prevMode, nextMode);
			});
			modeService.registerTransitionBarrier?.(transition);
			void transition;
		}));
		this._register(Event.any(
			projects.onDidChangeSelectedProject ?? Event.None,
			projects.onDidChangeProject ?? Event.None,
		)(folder => {
			if (this.modeService.mode !== 'ide' || !folder || folder.uri.scheme !== AEXUS_SSH_SCHEME) {
				return;
			}
			// When switching to a Cloud Host folder in IDE while the right sidebar is showing a local-only
			// third-party coding agent plugin, seamlessly switch to the pure-native Cloud Sessions panel.
			const activeAux = this.paneCompositeService.getActivePaneComposite(ViewContainerLocation.AuxiliaryBar);
			const activeId = activeAux?.getId();
			if (!activeId || activeId === IDE_SESSIONS_CONTAINER_ID || isCoreAuxiliaryContainerId(activeId, this.viewDescriptorService)) {
				return;
			}
			const container = this.viewDescriptorService.getViewContainerById(activeId);
			const codingAgents = new ExtensionIdentifierSet(this.extensionService.extensions.filter(isCodingAgentExtension).map(extension => extension.identifier));
			if (container && isCodingAgentContainer(container, this.viewDescriptorService, codingAgents)) {
				void this.viewsService.openViewContainer(IDE_SESSIONS_CONTAINER_ID, false);
			}
		}));
		this._register(viewsService.onDidChangeViewVisibility(({ id, visible }) => {
			const owner = (viewDescriptorService.getViewDescriptorById(id) as ICustomViewDescriptor | undefined)?.extensionId;
			if (!visible || modeService.mode !== 'ide' || !owner || projects.codingAgentProjects.has(ExtensionIdentifier.toKey(owner))) {
				return;
			}
			if (extensionService.extensions.some(extension => ExtensionIdentifier.equals(extension.identifier, owner) && isCodingAgentExtension(extension))) {
				projects.bindCodingAgentProject(ExtensionIdentifier.toKey(owner));
			}
		}));
		extensionService.whenInstalledExtensionsRegistered().then(() => {
			if (!this._store.isDisposed) {
				this.routePluginViews();
				if (this.modeService.mode === 'ade') {
					this.showProjectView();
				}
			}
		});
		const savedAuxId = storageService.get(IDE_AUXILIARY_VIEW_KEY, StorageScope.WORKSPACE);
		this.lastIdeAuxiliaryContainerId = savedAuxId === 'workbench.view.extension.antigravity' ? undefined : savedAuxId;
		if (storageService.isNew?.(StorageScope.WORKSPACE)) {
			layoutService.setPartHidden(false, Parts.AUXILIARYBAR_PART);
		}
		this.showProjectView();
		if (layoutService.onDidChangePartVisibility) {
			this._register(layoutService.onDidChangePartVisibility(e => {
				if (!e.visible) { return; }
				if (e.partId === Parts.AUXILIARYBAR_PART) { this.showAuxiliaryView(); }
				if (e.partId === Parts.SIDEBAR_PART) {
					void this.viewsService.openViewContainer(WorkbenchModeViewContainers[this.modeService.mode], false);
				}
			}));
		}
		if (this.editorGroupsService?.whenReady) {
			void this.editorGroupsService.whenReady.then(() => this._modeSwitchSequencer.queue(async () => {
				if (this._store.isDisposed || !this.editorGroupsService) {
					return;
				}
				const mode = this.modeService.mode;
				const hasForeign = this.editorGroupsService.mainPart.groups.some(g =>
					g.editors.some(e => isModeSpecificEditor(e, mode)),
				);
				if (!hasForeign) {
					return;
				}
				const otherMode: WorkbenchMode = mode === 'ade' ? 'ide' : 'ade';
				const otherSlot = `${AEXUS_MODE_WORKING_SET_PREFIX}${otherMode}`;
				if (!this.editorGroupsService.getWorkingSets().some(ws => ws.name === otherSlot)) {
					const backup = this.editorGroupsService.saveWorkingSet(otherSlot);
					cleanupStaleWorkingSets(this.editorGroupsService, otherSlot, backup.id);
				}
				const removed = await this.purgeCrossModeEditors(mode);
				if (removed && !this._store.isDisposed) {
					const curSlot = `${AEXUS_MODE_WORKING_SET_PREFIX}${mode}`;
					const cleaned = this.editorGroupsService.saveWorkingSet(curSlot);
					cleanupStaleWorkingSets(this.editorGroupsService, curSlot, cleaned.id);
				}
			}));
		}
	}

	private saveModeChromeState(mode: WorkbenchMode): void {
		if (mode === 'ide') {
			const id = this.paneCompositeService.getActivePaneComposite(ViewContainerLocation.AuxiliaryBar)?.getId();
			if (id && !isAdeAuxiliaryContainerId(id)) {
				this.lastIdeAuxiliaryContainerId = id;
				this.storageService.store(IDE_AUXILIARY_VIEW_KEY, id, StorageScope.WORKSPACE, StorageTarget.MACHINE);
			}
		}
		this.storageService.store(`${AEXUS_MODE_PANEL_HIDDEN_KEY_PREFIX}${mode}`, !this.layoutService.isVisible(Parts.PANEL_PART), StorageScope.WORKSPACE, StorageTarget.USER);
	}

	private async purgeCrossModeEditors(targetMode: WorkbenchMode): Promise<boolean> {
		const groups = this.editorGroupsService?.mainPart?.groups;
		if (!groups) {
			return false;
		}
		let removed = false;
		for (const group of [...groups]) {
			const toClose = group.editors.filter(e => {
				const foreign = isModeSpecificEditor(e, targetMode);
				return foreign && !(typeof e.isDirty === 'function' && e.isDirty());
			});
			if (toClose.length > 0 && typeof group.closeEditors === 'function') {
				await group.closeEditors(toClose, { preserveFocus: true }).catch(() => undefined);
				removed = true;
			}
		}
		return removed;
	}

	getInactiveViewCount(): number {
		return this._inactiveRetainedEntries.length;
	}

	private clearInactiveRetainedEntries(): void {
		const entries = this._inactiveRetainedEntries;
		this._inactiveRetainedEntries = [];
		for (const entry of entries) {
			try {
				entry.disposable.dispose();
			} catch { /* ignore */ }
		}
	}

	flushColdInactiveViews(_force = false): number {
		if (this._inactiveRetainedEntries.length === 0) {
			return 0;
		}
		const kept: IRetainedInactiveViewEntry[] = [];
		let flushed = 0;
		for (const entry of this._inactiveRetainedEntries) {
			// Bound webviews and remote views require an async 3-state DOM safety probe
			// (`flushColdInactiveViewsSafe`) before disposal — fail closed synchronously.
			if (entry.kind !== 'other') {
				kept.push(entry);
				continue;
			}
			let protectedEntry = false;
			try {
				protectedEntry = entry.isProtected();
			} catch {
				// Fail closed: keep the retained view if liveness/draft inspection throws.
				protectedEntry = true;
			}
			if (protectedEntry) {
				kept.push(entry);
				continue;
			}
			flushed++;
			try {
				entry.disposable.dispose();
			} catch { /* ignore */ }
		}
		this._inactiveRetainedEntries = kept;
		return flushed;
	}

	async flushColdInactiveViewsSafe(_force = false, checkSafety?: InactiveViewSafetyChecker): Promise<number> {
		if (this._inactiveRetainedEntries.length === 0) {
			return 0;
		}
		const checker = checkSafety ?? registeredInactiveViewSafetyChecker;
		const snapshot = [...this._inactiveRetainedEntries];
		let flushed = 0;
		for (const entry of snapshot) {
			if (this._store.isDisposed || !this._inactiveRetainedEntries.includes(entry)) {
				continue;
			}
			let protectedEntry = false;
			try {
				protectedEntry = entry.isProtected();
			} catch {
				protectedEntry = true;
			}
			if (protectedEntry) {
				continue;
			}
			if (entry.kind === 'webview' || entry.kind === 'remote') {
				if (!checker) {
					// Fail closed: never dispose a bound webview or remote view without a 3-state safety probe.
					continue;
				}
				let verdict: 'safe' | 'busy' | 'unknown' = 'unknown';
				try {
					verdict = await checker(entry.getSafetyTarget());
				} catch {
					verdict = 'unknown';
				}
				if (verdict !== 'safe') {
					continue;
				}
				if (this._store.isDisposed || !this._inactiveRetainedEntries.includes(entry)) {
					continue;
				}
				try {
					if (entry.isProtected()) {
						continue;
					}
				} catch {
					continue;
				}
			}
			const idx = this._inactiveRetainedEntries.indexOf(entry);
			if (idx >= 0) {
				this._inactiveRetainedEntries.splice(idx, 1);
				flushed++;
				try {
					entry.disposable.dispose();
				} catch { /* ignore */ }
			}
		}
		return flushed;
	}

	private async handleModeTransition(prevMode: WorkbenchMode, nextMode: WorkbenchMode): Promise<void> {
		this.saveModeChromeState(prevMode);
		if (this.editorGroupsService) {
			const prevSlot = `${AEXUS_MODE_WORKING_SET_PREFIX}${prevMode}`;
			const nextSlot = `${AEXUS_MODE_WORKING_SET_PREFIX}${nextMode}`;
			const saved = this.editorGroupsService.saveWorkingSet(prevSlot);
			cleanupStaleWorkingSets(this.editorGroupsService, prevSlot, saved.id);

			const targetWs: IEditorWorkingSet | undefined = this.editorGroupsService.getWorkingSets().find(ws => ws.name === nextSlot);
			// Retain the departing views before the grid closes its inputs.
			// Release the previous set only after the new inputs have acquired them.
			const leavingEntries: IRetainedInactiveViewEntry[] = [];
			for (const group of this.editorGroupsService.mainPart.groups) {
				for (const editor of group.editors) {
					if (editor instanceof CustomEditorInput) {
						const isCodex = editor.resource.scheme === 'openai-codex' && editor.viewType === CODEX_EDITOR_VIEW_TYPE;
						const isUnboundDraft = !editor.agentSessionResource && editor.resource.path.startsWith('/extension/panel/new');
						const isStreaming = isNativeWebviewStreaming(editor);
						if (isCodex && !isUnboundDraft && !isStreaming) {
							continue;
						}
					}
					const retainable = editor as {
						retainForModeSwitch?(): IDisposable;
						isDirty?(): boolean;
						getConnectedModel?(): { readonly id: string } | undefined;
						readonly webview?: { readonly frameName?: string };
						readonly surface?: { readonly overlay?: { readonly frameName?: string } };
						readonly request?: { readonly fragment?: string };
						readonly sessionResource?: unknown;
						readonly conversation?: { readonly nativeId?: string };
					};
					if (typeof retainable.retainForModeSwitch === 'function') {
						const kind: 'webview' | 'remote' | 'other' = (editor instanceof WebviewInput || editor instanceof CustomEditorInput || Boolean(retainable.webview || retainable.surface))
							? 'webview'
							: (Boolean(retainable.request || typeof retainable.getConnectedModel === 'function') ? 'remote' : 'other');
						const isProtected = (): boolean => {
							if (isNativeWebviewStreaming(editor)) {
								return true;
							}
							if (editor instanceof CustomEditorInput) {
								const isUnboundDraft = !editor.agentSessionResource && editor.resource.path.startsWith('/extension/panel/new');
								if (isUnboundDraft) {
									return true;
								}
							}
							if (typeof retainable.isDirty === 'function' && retainable.isDirty()) {
								return true;
							}
							if (retainable.request && !retainable.request.fragment && !retainable.sessionResource) {
								return true;
							}
							if (retainable.conversation && !retainable.sessionResource && !retainable.conversation.nativeId) {
								return true;
							}
							return false;
						};
						leavingEntries.push({
							kind,
							disposable: retainable.retainForModeSwitch(),
							isProtected,
							getSafetyTarget: () => ({
								kind,
								editor,
								frameName: retainable.webview?.frameName ?? retainable.surface?.overlay?.frameName,
								remoteModelId: retainable.getConnectedModel?.()?.id,
							}),
						});
					}
				}
			}
			let applied = false;
			try {
				applied = await this.editorGroupsService.applyWorkingSet(targetWs ?? 'empty');
			} catch {
				applied = false;
			} finally {
				if (applied && !this._store.isDisposed) {
					this.clearInactiveRetainedEntries();
					this._inactiveRetainedEntries = leavingEntries;
				} else {
					for (const entry of leavingEntries) {
						try { entry.disposable.dispose(); } catch { /* ignore */ }
					}
				}
			}
			if (this._store.isDisposed) {
				return;
			}
			if (!applied) {
				this._isRollingBackMode = true;
				try {
					this.modeService.setMode(prevMode);
				} finally {
					this._isRollingBackMode = false;
				}
				return;
			}
			await this.purgeCrossModeEditors(nextMode);
		}

		this._currentMode = nextMode;
		if (this.modeService.mode !== nextMode) {
			return;
		}
		this.showProjectView(true);
	}

	private routePluginViews(): void {
		if (this.routing) {
			return;
		}
		this.routing = true;
		try {
			for (const container of this.viewDescriptorService.getViewContainersByLocation(ViewContainerLocation.Sidebar)) {
				if (container.id === WorkbenchModeViewContainers.ade) {
					continue;
				}
				if (container.id !== WorkbenchModeViewContainers.ide) {
					this.viewDescriptorService.moveViewContainerToLocation(container, ViewContainerLocation.AuxiliaryBar, undefined, WorkbenchModeLayoutContribution.ID);
					continue;
				}
				for (const view of this.viewDescriptorService.getViewContainerModel(container).allViewDescriptors) {
					if (!primaryViews.has(view.id)) {
						this.viewDescriptorService.moveViewToLocation(view, ViewContainerLocation.AuxiliaryBar, WorkbenchModeLayoutContribution.ID);
					}
				}
			}
		} finally {
			this.routing = false;
		}
	}

	// VS Code owns the grid. Change the contents of visible columns without
	// hiding, re-opening or resizing the parts during a mode switch.
	private showAuxiliaryView(): void {
		const active = this.paneCompositeService.getActivePaneComposite(ViewContainerLocation.AuxiliaryBar)?.getId();
		const ade = this.modeService.mode === 'ade';
		if (active && active !== 'workbench.view.extension.antigravity' && isAdeAuxiliaryContainerId(active) === ade) { return; }
		const id = ade ? ADE_INSPECTOR_CONTAINER_ID : (this.lastIdeAuxiliaryContainerId && this.lastIdeAuxiliaryContainerId !== 'workbench.view.extension.antigravity' ? this.lastIdeAuxiliaryContainerId : IDE_SESSIONS_CONTAINER_ID);
		void this.viewsService.openViewContainer(id, false);
	}

	private showProjectView(restorePanel = false): void {
		this.layoutService.setPartHidden(true, Parts.ACTIVITYBAR_PART);
		const mode = this.modeService.mode;
		if (restorePanel) {
			const hidden = this.storageService.getBoolean(`${AEXUS_MODE_PANEL_HIDDEN_KEY_PREFIX}${mode}`, StorageScope.WORKSPACE, mode === 'ade' ? true : undefined);
			if (hidden !== undefined) { this.layoutService.setPartHidden(hidden, Parts.PANEL_PART); }
		}
		if (this.layoutService.isVisible(Parts.AUXILIARYBAR_PART)) { this.showAuxiliaryView(); }
		if (this.layoutService.isVisible(Parts.SIDEBAR_PART)) {
			void this.viewsService.openViewContainer(WorkbenchModeViewContainers[mode], false);
		}
	}
}

registerWorkbenchContribution2(WorkbenchModeLayoutContribution.ID, WorkbenchModeLayoutContribution, WorkbenchPhase.AfterRestored);

registerAction2(class ShowPluginsAction extends Action2 {
	constructor() {
		super({
			id: 'workbench.action.aexus.showPlugins',
			title: localize2('plugins', "Plugins"),
			icon: Codicon.extensions,
			f1: true,
			menu: [
				{ id: MenuId.TitleBar, group: TitleBarLeadingActionsGroup, order: 0, when: AexusBuildViewContext },
				{ id: MenuId.AuxiliaryBarTitle, group: 'navigation', order: 0, when: showPluginHeader },
			],
		});
	}

	async run(accessor: ServicesAccessor): Promise<void> {
		const commands = accessor.get(ICommandService);
		const themes = accessor.get(IThemeService);
		const descriptors = accessor.get(IViewDescriptorService);
		const viewsService = accessor.get(IViewsService);
		const quickInputService = accessor.get(IQuickInputService);
		const modeService = accessor.get(IWorkbenchModeService);
		const extensionService = accessor.get(IExtensionService);
		const extensionsWorkbenchService = accessor.get(IExtensionsWorkbenchService);
		const projects = accessor.get(IProjectNavigationService);
		const adeProjects = accessor.get(IAdeProjectsService);
		let adeEditors: IAdeEditorService | undefined;
		try { adeEditors = accessor.get(IAdeEditorService); } catch { adeEditors = undefined; }
		const [installed] = await Promise.all([extensionsWorkbenchService.queryLocal(), extensionService.whenInstalledExtensionsRegistered()]);
		const codingAgents = new ExtensionIdentifierSet(extensionService.extensions.filter(isCodingAgentExtension).map(extension => extension.identifier));
		const containersRegistry = Registry.as<IViewContainersRegistry>(Extensions.ViewContainersRegistry);
		const seen = new ExtensionIdentifierSet();
		const picks = installed
			.filter(extension => !extension.isBuiltin && extension.state === ExtensionState.Installed)
			.filter(extension => {
				if (seen.has(extension.identifier.id)) {
					return false;
				}
				seen.add(extension.identifier.id);
				return true;
			})
			.map(extension => {
				const containers = descriptors.viewContainers.filter(container =>
					(container.extensionId && ExtensionIdentifier.equals(container.extensionId, extension.identifier.id))
					|| descriptors.getViewContainerModel(container).allViewDescriptors.some(view => ExtensionIdentifier.equals((view as ICustomViewDescriptor).extensionId, extension.identifier.id))
				);
				containers.sort((a, b) => Number(descriptors.getViewContainerModel(b).activeViewDescriptors.length > 0) - Number(descriptors.getViewContainerModel(a).activeViewDescriptors.length > 0)
					|| Number(containersRegistry.getViewContainerLocation(b) === ViewContainerLocation.AuxiliaryBar) - Number(containersRegistry.getViewContainerLocation(a) === ViewContainerLocation.AuxiliaryBar)
					|| Number(descriptors.getViewContainerLocation(b) === ViewContainerLocation.AuxiliaryBar) - Number(descriptors.getViewContainerLocation(a) === ViewContainerLocation.AuxiliaryBar));
				const container = containers[0];
				const icon = container ? descriptors.getViewContainerModel(container).icon : Codicon.extensions;
				const iconUri = extension.iconUrl ? URI.parse(extension.iconUrl) : URI.isUri(icon) ? icon : undefined;
				return {
					actionId: 'plugin' as const,
					label: extension.displayName || extension.name,
					description: extension.identifier.id,
					extension,
					container,
					iconClass: !iconUri && ThemeIcon.isThemeIcon(icon) ? ThemeIcon.asClassName(icon) : undefined,
					iconPath: iconUri ? { dark: iconUri, light: iconUri } : undefined,
				};
			})
			.sort((a, b) => a.label.localeCompare(b.label));
		const activeAdeUri = modeService.mode === 'ide' ? undefined : adeEditors?.getActiveFolderUri?.();
		const project = modeService.mode === 'ide'
			? projects.selectedProject?.name
			: (activeAdeUri ? adeProjects.getProjectName(activeAdeUri) : adeProjects.selectedProject?.name);
		const theme = themes.getColorTheme();
		const dark = isDark(theme.type);
		const themeIcon = createAexusThemeToggleIconSvg(dark);
		themeIcon.setAttribute('stroke', dark ? '#fcd34d' : '#4338ca');
		const icon = URI.parse('data:image/svg+xml;base64,' + btoa(new XMLSerializer().serializeToString(themeIcon)));
		type WorkspacePick = IQuickPickItem & ({ actionId: 'toggleTheme' } | { actionId: 'manageCloudHosts' } | { actionId: 'manageEngines' });
		const pick = await quickInputService.pick<WorkspacePick | typeof picks[number]>([
			{
				actionId: 'toggleTheme',
				iconPath: { dark: icon },
				label: dark ? localize('switchToLight', "Switch to Light Theme") : localize('switchToDark', "Switch to Dark Theme"),
				description: theme.label,
			},
			{
				actionId: 'manageEngines',
				iconClass: ThemeIcon.asClassName(Codicon.sparkle),
				label: localize('manageEngines', "Manage Engines..."),
				description: localize('manageEnginesDetail', "Add or Remove Coding Agent Engines"),
			},
			{
				actionId: 'manageCloudHosts',
				iconClass: ThemeIcon.asClassName(Codicon.remote),
				label: localize('manageCloudHosts', "Manage Cloud Hosts"),
				description: localize('manageCloudHostsDetail', "Add / Edit / Delete SSH Hosts"),
			},
			{ type: 'separator', label: localize('installedPlugins', "Plugins") },
			...picks,
		], {
			placeHolder: project
				? localize('workspaceActionForProject', "Choose a workspace action or plugin for {0}", project)
				: localize('workspaceAction', "Choose a workspace action or plugin"),
			matchOnDescription: true,
		});
		if (pick) {
			if (pick.actionId === 'toggleTheme') {
				await commands.executeCommand(AEXUS_TOGGLE_COLOR_THEME_COMMAND_ID);
				return;
			}
			if (pick.actionId === 'manageEngines') {
				await commands.executeCommand('workbench.action.ade.manageEngines');
				return;
			}
			if (pick.actionId === 'manageCloudHosts') {
				await commands.executeCommand(ADE_CLOUD_HOSTS_MANAGE_COMMAND_ID);
				return;
			}
			if (!pick.container) {
				await extensionsWorkbenchService.open(pick.extension);
				return;
			}
			if (modeService.mode === 'ide' && codingAgents.has(pick.extension.identifier.id)) {
				projects.bindCodingAgentProject(pick.extension.identifier.id.toLowerCase());
			}
			if (pick.container.extensionId && ExtensionIdentifier.equals(pick.container.extensionId, pick.extension.identifier.id)) {
				descriptors.moveViewContainerToLocation(pick.container, ViewContainerLocation.AuxiliaryBar, undefined, 'workbench.action.aexus.showPlugins');
				await viewsService.openViewContainer(pick.container.id, true);
			} else {
				const view = descriptors.getViewContainerModel(pick.container).allViewDescriptors.find(item => ExtensionIdentifier.equals((item as ICustomViewDescriptor).extensionId, pick.extension.identifier.id));
				if (view) {
					descriptors.moveViewToLocation(view, ViewContainerLocation.AuxiliaryBar, 'workbench.action.aexus.showPlugins');
					await viewsService.openView(view.id, true);
				}
			}
		}
	}
});

registerAction2(class SelectPluginProjectAction extends Action2 {
	constructor() {
		super({ id: selectPluginProjectCommand, title: localize2('selectPluginProjectTitle', "Select Plugin Project"), f1: true });
	}

	async run(accessor: ServicesAccessor): Promise<void> {
		const projects = accessor.get(IProjectNavigationService);
		const modes = accessor.get(IWorkbenchModeService);
		const ide = modes.mode === 'ide';
		const adeProjects = accessor.get(IAdeProjectsService);
		const descriptors = accessor.get(IViewDescriptorService);
		const panes = accessor.get(IPaneCompositePartService);
		const extensions = accessor.get(IExtensionService);
		const quickInput = accessor.get(IQuickInputService);
		const picks = ide
			? projects.orderedProjects.map(project => ({ label: project.name, description: formatProjectUriLabel(project.uri), uri: project.uri }))
			: adeProjects.projects.map(project => ({ label: project.name, description: formatProjectUriLabel(project.uri), uri: project.uri }));
		const pick = await quickInput.pick(picks, { placeHolder: localize('selectPluginProjectPicker', "Select the project for the plugin sidebar"), matchOnDescription: true });
		if (!pick) {
			return;
		}
		if (!ide) {
			if (adeProjects.focusedProject) {
				adeProjects.focusProject?.(pick.uri);
			}
			asAdeProjectsSelectionRouting(adeProjects)?.setSelectionSource('sidebar');
			adeProjects.selectProject(pick.uri);
			return;
		}
		if (projects.focusedProject) {
			projects.enterProject(pick.uri);
		} else {
			projects.selectProject(pick.uri);
		}
		adeProjects.selectProject(pick.uri);
		const owner = getActivePluginOwner(descriptors, panes);
		if (owner && extensions.extensions.some(extension => ExtensionIdentifier.equals(extension.identifier, owner) && isCodingAgentExtension(extension))) {
			projects.bindCodingAgentProject(ExtensionIdentifier.toKey(owner));
		}
	}
});

// Pure-Native IDE Right Sidebar Agent Engines & Sessions Panel (strictly IDE mode only, compatible with Local & Cloud, 100% separated from ADE)
const ideSessionsContainer = Registry.as<IViewContainersRegistry>(Extensions.ViewContainersRegistry).registerViewContainer({
	id: IDE_SESSIONS_CONTAINER_ID,
	title: localize2('ideAgentEnginesContainerTitle', "Sessions"),
	icon: IDE_AGENT_ENGINE_ICON,
	ctorDescriptor: new SyncDescriptor(ViewPaneContainer, [IDE_SESSIONS_CONTAINER_ID, { mergeViewWithContainerWhenSingleView: true }]),
	hideIfEmpty: true,
	order: 2,
}, ViewContainerLocation.AuxiliaryBar);

class UnifiedSessionsViewPane extends AdeActiveSessionsViewPane {
	protected override createProjectPane(): IdeSessionsViewPane {
		return this._register(this.instantiationService.createInstance(IdeSessionsViewPane, { id: this.id, title: 'Sessions' }));
	}
}

Registry.as<IViewsRegistry>(Extensions.ViewsRegistry).registerViews([{
	id: ADE_ACTIVE_SESSIONS_VIEW_ID,
	name: localize2('ideAgentSessionsViewTitle', "Sessions"),
	ctorDescriptor: new SyncDescriptor(UnifiedSessionsViewPane),
	when: WorkbenchModeContext.isEqualTo('ide'),
	canToggleVisibility: false,
	canMoveView: false,
}], ideSessionsContainer);

const sessionSearchContainer = Registry.as<IViewContainersRegistry>(Extensions.ViewContainersRegistry).registerViewContainer({
	id: SESSION_SEARCH_CONTAINER_ID,
	title: localize2('aexusSessionSearchContainerTitle', "Search Sessions"),
	icon: Codicon.search,
	ctorDescriptor: new SyncDescriptor(ViewPaneContainer, [SESSION_SEARCH_CONTAINER_ID, { mergeViewWithContainerWhenSingleView: true }]),
	hideIfEmpty: false,
	order: 3,
}, ViewContainerLocation.AuxiliaryBar);

Registry.as<IViewsRegistry>(Extensions.ViewsRegistry).registerViews([{
	id: SESSION_SEARCH_VIEW_ID,
	name: localize2('aexusSessionSearchViewTitle', "Search Sessions"),
	ctorDescriptor: new SyncDescriptor(SessionSearchViewPane),
	canToggleVisibility: false,
	canMoveView: false,
}], sessionSearchContainer);

for (const sessions of [false, true]) {
	registerAction2(class extends Action2 {
		constructor() {
			super({
				id: sessions ? 'aexus.project.showSessions' : 'aexus.project.showFiles',
				title: sessions ? localize2('showSessions', "Show Sessions") : localize2('showFiles', "Show Files"),
				menu: { id: MenuId.ExplorerContext, group: 'navigation', order: sessions ? 14 : 13, when: ExplorerRootContext },
			});
		}
		run(accessor: ServicesAccessor, resource: URI): void {
			accessor.get(IProjectNavigationService).setShowSessions(resource, sessions);
		}
	});
}

MenuRegistry.appendMenuItem(MenuId.TitleBar, {
	command: {
		id: 'aexus.agentEngines.secretaryDocs',
		title: adeBi('Library · Secretary API & Prompts', '图书馆 · 秘书 API 与提示词'),
		icon: Codicon.book,
	},
	group: TitleBarLeadingActionsGroup,
	order: -1,
	when: ContextKeyExpr.and(WorkbenchModeContext.isEqualTo('ide'), AexusBuildViewContext),
});

registerAction2(class OpenIdeSessionsAction extends Action2 {
	constructor() {
		super({
			id: IDE_OPEN_SESSIONS_COMMAND_ID,
			title: localize2('ideOpenAgentEnginesTitle', "Agent Engines & Sessions"),
			icon: IDE_AGENT_ENGINE_ICON,
			f1: true,
			precondition: WorkbenchModeContext.isEqualTo('ide'),
			menu: [
				{ id: MenuId.AuxiliaryBarTitle, group: 'navigation', order: 0.5, when: showInlineSessionsTrigger },
				{ id: MenuId.ExplorerContext, group: 'navigation', order: 15, when: ContextKeyExpr.and(WorkbenchModeContext.isEqualTo('ide'), ExplorerRootContext) },
			],
		});
	}

	async run(accessor: ServicesAccessor, resource?: URI): Promise<void> {
		const viewsService = accessor.get(IViewsService);
		const layoutService = accessor.get(IWorkbenchLayoutService);
		const projects = accessor.get(IProjectNavigationService);
		const targetUri = URI.isUri(resource) ? resource : undefined;
		if (targetUri) {
			if (projects.focusedProject && !projectUrisEqual(projects.focusedProject.uri, targetUri)) {
				projects.goHome();
			}
			projects.selectProject(targetUri);
			accessor.get(IAdeProjectsService).selectProject(targetUri);
		}
		layoutService.setPartHidden(false, Parts.AUXILIARYBAR_PART);
		await viewsService.openViewContainer(IDE_SESSIONS_CONTAINER_ID, true);
		ensureComfortableIdeAuxiliaryBarWidth(layoutService);
		const view = viewsService.getActiveViewWithId<AdeActiveSessionsViewPane>(ADE_ACTIVE_SESSIONS_VIEW_ID);
		if (view) {
			// The panel is usable as soon as it opens. Discovery refreshes it in the background.
			view.showProject(targetUri);
		}
	}
});
