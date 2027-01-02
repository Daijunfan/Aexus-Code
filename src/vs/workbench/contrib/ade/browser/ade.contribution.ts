/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import './ade.css';
import './adeColors.js';
import { AEXUS_COMPLETION_CHIME_CONFIG_KEY } from './adeOmniJump.js';
import './adeControl.js';
import { AdePages } from './adePages.js';
import { AdePageTab, AdePageTabPane, AdePageTabSerializer } from './adePageTab.js';
import { AdeProjectTagsService, IAdeProjectTagsService } from './adeProjectTags.js';
import { RunOnceScheduler } from '../../../../base/common/async.js';
import { KeyCode, KeyMod } from '../../../../base/common/keyCodes.js';
import { Codicon } from '../../../../base/common/codicons.js';
import { Disposable, DisposableStore, MutableDisposable, toDisposable } from '../../../../base/common/lifecycle.js';
import { basename, removeTrailingPathSeparator } from '../../../../base/common/resources.js';
import { mainWindow } from '../../../../base/browser/window.js';
import { isWeb } from '../../../../base/common/platform.js';
import { IWorkbenchLayoutService, Parts } from '../../../services/layout/browser/layoutService.js';
import { IWorkViewService } from '../../../services/workView/common/workView.js';
import { openNativeEditor, nativeSessionResource } from './adeNativeEditor.js';
import { isCodeEditor } from '../../../../editor/browser/editorBrowser.js';
import { ITextModel } from '../../../../editor/common/model.js';
import { IModelService } from '../../../../editor/common/services/model.js';
import { isResolvedTextEditorModel, ITextEditorModel, ITextModelService } from '../../../../editor/common/services/resolverService.js';
import { EditorInput } from '../../../common/editor/editorInput.js';
import { DiffEditorInput } from '../../../common/editor/diffEditorInput.js';
import { SideBySideEditorInput } from '../../../common/editor/sideBySideEditorInput.js';
import { URI } from '../../../../base/common/uri.js';
import { localize, localize2 } from '../../../../nls.js';
import { Action2, IAction2Options, MenuId, MenuRegistry, registerAction2 } from '../../../../platform/actions/common/actions.js';
import {
	formatProjectDisplayPath,
	IAdeCloudHostBackendService,
} from '../../../../platform/ade/common/adeCloudHosts.js';
import {
	ADE_ENABLED_ENGINES_CONFIG_KEY,
	ADE_ENGINE_DISPLAY_NAMES,
	ADE_REGISTERED_ENGINES,
	AdeEngineId,
	DEFAULT_ENABLED_ADE_ENGINES,
	normalizeEnabledAdeEngines,
} from '../../../../platform/ade/common/adeModels.js';
import { agentPickerIcon } from './adeSessionPick.js';
import { WebviewInput } from '../../webviewPanel/browser/webviewEditorInput.js';
import { CommandsRegistry, ICommandService } from '../../../../platform/commands/common/commands.js';
import { ADE_MODEL_PRICING_OVERRIDES_CONFIG_KEY, ADE_MODEL_PRICING_OVERRIDES_JSON_SCHEMA } from '../../../../platform/ade/common/adeModelPricing.js';
import { ConfigurationTarget, IConfigurationService } from '../../../../platform/configuration/common/configuration.js';
import { ConfigurationScope, Extensions as ConfigurationExtensions, IConfigurationRegistry } from '../../../../platform/configuration/common/configurationRegistry.js';
import { IExtensionStorageService } from '../../../../platform/extensionManagement/common/extensionStorage.js';
import { ContextKeyExpr, IContextKeyService } from '../../../../platform/contextkey/common/contextkey.js';
import { SyncDescriptor } from '../../../../platform/instantiation/common/descriptors.js';
import { InstantiationType, registerSingleton } from '../../../../platform/instantiation/common/extensions.js';
import { IInstantiationService, ServicesAccessor } from '../../../../platform/instantiation/common/instantiation.js';
import { KeybindingsRegistry, KeybindingWeight } from '../../../../platform/keybinding/common/keybindingsRegistry.js';
import { IKeybindingService } from '../../../../platform/keybinding/common/keybinding.js';
import { IFileService } from '../../../../platform/files/common/files.js';
import { IStorageService } from '../../../../platform/storage/common/storage.js';
import { IUriIdentityService } from '../../../../platform/uriIdentity/common/uriIdentity.js';
import { IWorkspaceContextService } from '../../../../platform/workspace/common/workspace.js';
import { rememberPrimaryProjectsWorkspaceIfManaged } from '../../../browser/actions/workspaceCommands.js';
import { IHostService } from '../../../services/host/browser/host.js';
import { IExtensionService } from '../../../services/extensions/common/extensions.js';
import { IWorkbenchEnvironmentService } from '../../../services/environment/common/environmentService.js';
import { IWorkspaceEditingService } from '../../../services/workspaces/common/workspaceEditing.js';
import { INotificationService, NotificationPriority, NotificationsFilter, Severity } from '../../../../platform/notification/common/notification.js';
import { IQuickInputService } from '../../../../platform/quickinput/common/quickInput.js';
import { Registry } from '../../../../platform/registry/common/platform.js';
import { EditorPaneDescriptor, IEditorPaneRegistry } from '../../../browser/editor.js';
import { ViewPaneContainer } from '../../../browser/parts/views/viewPaneContainer.js';
import { IsSessionsWindowContext, WorkspaceFolderCountContext } from '../../../common/contextkeys.js';
import { IWorkbenchContribution, registerWorkbenchContribution2, WorkbenchPhase } from '../../../common/contributions.js';
import { EditorCloseContext, EditorExtensions, EditorResourceAccessor, GroupModelChangeKind, IEditorFactoryRegistry, SideBySideEditor } from '../../../common/editor.js';
import { Extensions, IViewContainersRegistry, IViewsRegistry, ViewContainerLocation } from '../../../common/views.js';
import { IStatusbarEntry, IStatusbarEntryAccessor, IStatusbarService, StatusbarAlignment } from '../../../services/statusbar/browser/statusbar.js';
import { IWorkbenchThemeService } from '../../../services/themes/common/workbenchThemeService.js';
import { IViewsService } from '../../../services/views/common/viewsService.js';
import { WorkbenchModeContext, WorkbenchModeViewContainers } from '../../../services/workbenchMode/common/workbenchMode.js';
import { DELETE_ROOT_FOLDER_COMMAND_ID } from '../../files/browser/fileConstants.js';
import { IProjectNavigationService } from '../../files/browser/projectNavigationService.js';
import {
	ADE_ACTIVE_SESSIONS_VIEW_ID,
	ADE_ADD_CLOUD_PROJECT_COMMAND_ID,
	ADE_ADD_PROJECT_FOLDER_COMMAND_ID,
	ADE_CLOUD_HOSTS_MANAGE_COMMAND_ID,

	ADE_DELETE_PROJECT_COMMAND_ID,

	ADE_IMPORT_VSCODE_CLOUD_HOSTS_COMMAND_ID,

	ADE_PROJECTS_VIEW_ID,
	ADE_REMOVE_PROJECT_COMMAND_ID,
	ADE_RENAME_PROJECT_COMMAND_ID,

	IAdeEditorService,
	IAdeProjectsService,
} from '../common/ade.js';
import {
	ADE_DISPLAY_LANGUAGE_CONFIG_KEY,
	adeBi,
	getAdeDisplayLanguageSetting,
	setAdeDisplayLanguageOverride,
} from '../common/adeLocalization.js';
import {
	AdeCloudHostWorkbenchContribution,
	browseRemoteFolderOnCloudHost,
	pickCloudHostProjectFolder,
	pickProjectFoldersWithCloudOption,
} from './adeCloudHostFileSystemProvider.js';
import {
	AdeCloudHostsEditorInput,
	AdeCloudHostsEditorPane,
	AdeCloudHostsEditorSerializer,
} from './adeCloudHostsEditorPane.js';
import { AdeContextDropService, IAdeContextDropService } from './adeContextDropService.js';
import {
	AdeEditorService,
} from './adeEditorService.js';
import { AdeActiveSessionsViewPane, registerAdeActiveSessionsActions } from './adeActiveSessionsView.js';
import { deleteProjectsWithModePrompt, reconcileIdeWorkspaceWithCatalog, removeProjectsSynchronized, switchAgentProject } from './adeProjectManagement.js';
import { AdeProjectsService } from './adeProjectsService.js';
import {
	AdeProjectsView,
} from './adeProjectsView.js';
import {
	AdeExtensionWebviewEditorInput,
	AdeExtensionWebviewEditorPane,
	AdeExtensionWebviewEditorSerializer,
} from './adeSessionEditor.js';
import { IEditorGroup, IEditorGroupsService } from '../../../services/editor/common/editorGroupsService.js';
import { IEditorService } from '../../../services/editor/common/editorService.js';
import { AdeSessionsService, borrowSingletonSessionEditor, findSessionInGroups, IAdeEngineSession, IAdeSessionsService, isGenericSessionTitle, isGroupOnCurrentPage, isSingletonSessionEditor, openAgentSessionInEditor, sessionKey } from './adeSessionsService.js';
import { AdeNativeSessionBinder, CLAUDE_PANEL_VIEW_TYPE, CODEX_EDITOR_VIEW_TYPE } from './adeNativeSessionBinder.js';
import {
	AdeInterruptedSessionsContribution,
	AdeInterruptedSessionsService,
	IAdeInterruptedSessionsService,
} from './adeInterruptedSessions.js';
import {
	ADE_MEMORY_MAX_CHAT_MODELS_CONFIG_KEY,
	ADE_MEMORY_MAX_REMOTE_VIEWS_CONFIG_KEY,
	ADE_MEMORY_MAX_WEBVIEWS_CONFIG_KEY,
	AdeSessionHibernationService,
	DEFAULT_MAX_RESIDENT_WEBVIEWS,
} from './adeSessionHibernation.js';
import { registerAdeInspectorMultiDiffContributions } from './adeProjectMultiDiffSourceResolver.js';
import { registerAdeTelemetryHudContribution } from './adeTelemetryHudContribution.js';

function readTrustedApplicationConfigValue<T>(configurationService: IConfigurationService, key: string): T | undefined {
	const inspected = configurationService.inspect<T>(key);
	return inspected.policyValue ?? inspected.applicationValue ?? inspected.userLocalValue ?? inspected.userValue ?? inspected.defaultValue;
}

function tryGetOptionalService<T>(accessor: ServicesAccessor, identifier: { (...args: unknown[]): unknown; toString(): string }): T | undefined {
	try {
		return accessor.get(identifier as never);
	} catch {
		return undefined;
	}
}

// Canonical zero-conflict context key for ADE Canvas text input focus

/**
 * Registers an `Action2` safely even if its command ID was already registered in `CommandsRegistry`
 * by a companion view module (`adeProjectsView.ts`), attaching its keybindings, menu, and Command
 * Palette entries without throwing a duplicate command error or silently dropping keybindings.
 */
export function registerAction2Safe(ctor: { new(): Action2 }): void {
	const probe = new ctor();
	const desc: IAction2Options = probe.desc;
	if (!CommandsRegistry.getCommand(desc.id)) {
		registerAction2(ctor);
		return;
	}
	const { f1, menu, keybinding, ...command } = desc;
	const menus = Array.isArray(menu) ? menu : (menu ? [menu] : []);
	for (const item of menus) {
		MenuRegistry.appendMenuItem(item.id, {
			command: { ...command, precondition: item.precondition === null ? undefined : command.precondition },
			...item,
		});
	}
	if (f1) {
		MenuRegistry.appendMenuItem(MenuId.CommandPalette, {
			command,
			when: command.precondition,
		});
	}
	if (keybinding) {
		const keybindings = Array.isArray(keybinding) ? keybinding : [keybinding];
		for (const kb of keybindings) {
			KeybindingsRegistry.registerKeybindingRule({
				id: desc.id,
				weight: kb.weight,
				when: ContextKeyExpr.and(command.precondition, kb.when),
				primary: kb.primary,
				secondary: kb.secondary,
				mac: kb.mac,
				win: kb.win,
				linux: kb.linux,
				args: kb.args,
			});
		}
	}
}

registerSingleton(IAdeProjectsService, AdeProjectsService, InstantiationType.Delayed);
registerSingleton(IAdeProjectTagsService, AdeProjectTagsService, InstantiationType.Delayed);
CommandsRegistry.registerCommand('_aexus.switchAgentProject', switchAgentProject);
CommandsRegistry.registerCommand('_aexus.notifySessionTitleChanged', (accessor, payload?: { readonly resource?: string; readonly label?: string; readonly custom?: boolean }) => {
	if (!payload || typeof payload.resource !== 'string' || typeof payload.label !== 'string') {
		return;
	}
	const trimmed = payload.label.trim();
	if (!trimmed) {
		return;
	}
	try {
		accessor.get(IAdeSessionsService).applyExternalTitleUpdate?.(URI.parse(payload.resource), trimmed, Boolean(payload.custom));
	} catch {
		// Ignore malformed URI payloads from external callers.
	}
});
CommandsRegistry.registerCommand('_aexus.borrowSessionEditor', async (accessor, sessionResourceArg?: URI | string) => {
	const sessionUri = typeof sessionResourceArg === 'string'
		? (() => { try { return URI.parse(sessionResourceArg); } catch { return undefined; } })()
		: (URI.isUri(sessionResourceArg) ? sessionResourceArg : undefined);
	if (!sessionUri) {
		return false;
	}
	const groups = accessor.get(IEditorGroupsService);
	const targetGroup = groups.activeGroup;
	if (!targetGroup) {
		return false;
	}
	const hiddenGroups = groups.groups.filter(g => !isGroupOnCurrentPage(g));
	const match = findSessionInGroups(hiddenGroups, sessionUri.toString());
	if (!match || !isSingletonSessionEditor(match.editor)) {
		return false;
	}
	const instantiation = accessor.get(IInstantiationService);
	const sessions = accessor.get(IAdeSessionsService);
	const label = sessions.getSessionTitle?.(sessionUri) || match.editor.getName();
	return borrowSingletonSessionEditor(instantiation, match.group, match.editor, targetGroup, { resource: sessionUri, label });
});
CommandsRegistry.registerCommand('_aexus.focusAntigravityEditor', async (accessor) => {
	const groups = accessor.get(IEditorGroupsService);
	const visibleGroups = groups.groups.filter(isGroupOnCurrentPage);
	for (const group of [groups.activeGroup, ...visibleGroups]) {
		const active = group.activeEditor;
		if (active instanceof AdeExtensionWebviewEditorInput && active.agentId === 'antigravity') {
			await group.openEditor(active, { pinned: true });
			return;
		}
	}
	for (const group of visibleGroups) {
		const match = group.editors.find(e => e instanceof AdeExtensionWebviewEditorInput && e.agentId === 'antigravity');
		if (match) {
			await group.openEditor(match, { pinned: true });
			return;
		}
	}
});
CommandsRegistry.registerCommand('_aexus.openAntigravityConversation', async (accessor, nativeId: string) => {
	const editors = accessor.get(IEditorService);
	const groups = accessor.get(IEditorGroupsService);
	const sessions = accessor.get(IAdeSessionsService);
	const instantiation = accessor.get(IInstantiationService);
	const notifications = accessor.get(INotificationService);
	const commands = accessor.get(ICommandService);
	try {
		const resource = URI.from({ scheme: 'aexus-antigravity', path: '/' + nativeId });
		const match = findSessionInGroups(groups.groups.filter(isGroupOnCurrentPage), resource.toString());
		if (match) {
			// Opening the tab triggers visibility -> extHostWebviewView activates and
			// enforces its pinned conversation route without triggering sidebar focus.
			const existing = match.editor;
			if (existing instanceof AdeExtensionWebviewEditorInput) { existing.refreshDraftTitle(); }
			await match.group.openEditor(existing, { pinned: true });
			return;
		}
		const info = await commands.executeCommand<IAdeEngineSession>('aexus.agentEngines.info', resource);
		if (!info || info.nativeId !== nativeId || info.projectUri.scheme !== 'file' || info.secretary) {
			notifications.warn(adeBi('Antigravity conversation not found on this device.', '未在本机找到这条 Antigravity 会话。'));
			return;
		}
		await openAgentSessionInEditor(instantiation, editors, { ...info, resource, projectUri: URI.revive(info.projectUri) }, sessions);
	} catch (error) {
		notifications.error(error instanceof Error ? error : String(error));
	}
});
registerSingleton(IAdeEditorService, AdeEditorService, InstantiationType.Delayed);
registerSingleton(IAdeSessionsService, AdeSessionsService, InstantiationType.Delayed);
registerSingleton(IAdeInterruptedSessionsService, AdeInterruptedSessionsService, InstantiationType.Eager);
registerSingleton(IAdeContextDropService, AdeContextDropService, InstantiationType.Delayed);

class AdeEditorContribution extends Disposable implements IWorkbenchContribution {
	static readonly ID = 'workbench.contrib.adeEditor';

	constructor(
		@IAdeProjectsService projects: IAdeProjectsService,
		@IConfigurationService configurationService: IConfigurationService,
		@IWorkspaceContextService contextService: IWorkspaceContextService,
		@IWorkspaceEditingService workspaceEditing: IWorkspaceEditingService,
		@IWorkbenchEnvironmentService environmentService: IWorkbenchEnvironmentService,
		@IFileService fileService: IFileService,
		@IUriIdentityService uriIdentity: IUriIdentityService,
		@IEditorService editors: IEditorService,
		@ICommandService commands: ICommandService,
		@INotificationService notifications: INotificationService,
		@IProjectNavigationService navigation: IProjectNavigationService,
		@IStorageService storageService: IStorageService,
		@IHostService hostService: IHostService,
	) {
		super();
		rememberPrimaryProjectsWorkspaceIfManaged(contextService.getWorkspace().configuration, environmentService, storageService, uriIdentity);
		setAdeDisplayLanguageOverride(configurationService.getValue<string>(ADE_DISPLAY_LANGUAGE_CONFIG_KEY));
		this._register(configurationService.onDidChangeConfiguration(e => {
			if (e.affectsConfiguration(ADE_DISPLAY_LANGUAGE_CONFIG_KEY)) {
				setAdeDisplayLanguageOverride(configurationService.getValue<string>(ADE_DISPLAY_LANGUAGE_CONFIG_KEY));
			}
		}));
		// Antigravity delivers its toast through the webview. Once closed,
		// follow only the turn that was running at the time of the close.
		const closed = new Map<string, { id: string; turn?: string; label: string }>();
		const check = this._register(new RunOnceScheduler(async () => {
			for (const [key, entry] of closed) {
				const row = await commands.executeCommand<{ turn: string; status: string; title: string; pending: number }>(
					'_aexus.antigravityTurn', entry.id).catch(() => undefined);
				if (this._store.isDisposed || closed.get(key) !== entry) { continue; }
				if (row?.turn && (!entry.turn || row.turn === entry.turn)
					&& (row.status === 'CASCADE_RUN_STATUS_RUNNING' || row.status === 'CASCADE_RUN_STATUS_BUSY')) {
					entry.turn = row.turn;
					continue;
				}
				closed.delete(key);
				if (entry.turn && row?.turn === entry.turn && row.status === 'CASCADE_RUN_STATUS_IDLE' && !row.pending
					&& notifications.getFilter({ id: 'google.google-antigravity', label: 'Google Antigravity' }) === NotificationsFilter.OFF) {
					const label = row.title || entry.label;
					notifications.prompt(Severity.Info, adeBi(`Turn ended · ${label}`, `本轮已结束 · ${label}`), [
						{ label: adeBi('Open Chat', '打开会话'), run: () => commands.executeCommand('_aexus.openAntigravityConversation', entry.id) },
						{ label: adeBi('Dismiss', '忽略'), run: () => {} },
					]);
				}
			}
			if (closed.size && !this._store.isDisposed) { check.schedule(3000); }
		}, 250));
		this._register(editors.onDidCloseEditor(({ editor, context }) => {
			if (context !== EditorCloseContext.UNKNOWN || !(editor instanceof AdeExtensionWebviewEditorInput)
				|| editor.agentId !== 'antigravity' || !editor.sessionResource || !editor.conversation.nativeId) { return; }
			closed.set(editor.sessionResource.toString(), { id: editor.conversation.nativeId, label: editor.getName() });
			check.schedule();
		}));
		this._register(editors.onDidActiveEditorChange(() => {
			const active = editors.activeEditor;
			if (closed.size && active) { closed.delete(sessionKey(active) ?? ''); }
		}));
		projects.ensureCatalogPersisted?.();
		const sync = this._register(new RunOnceScheduler(() => {
			void reconcileIdeWorkspaceWithCatalog({ projects, contextService, workspaceEditing, environmentService, fileService, uriIdentity, storageService, hostService })
				.catch(error => notifications.error(error));
		}, 80));
		// Only catalog mutations change workspace membership. Focus, selection,
		// sorting and changes originating from the IDE stay local to their view.
		this._register(projects.onDidChange(kind => { if (!kind) { sync.schedule(); } }));
		const syncOrderFromNavigation = () => {
			if (navigation.orderedProjects.length > 0) {
				projects.syncProjectOrder?.(navigation.orderedProjects.map(folder => folder.uri));
			}
		};
		this._register(navigation.onDidChangeProjectOrder(syncOrderFromNavigation));
		syncOrderFromNavigation();
		sync.schedule(0);
	}
}

export const ADE_TOGGLE_AUTONOMOUS_MODE_COMMAND_ID = 'workbench.action.ade.toggleAutonomousMode';
export const ADE_SWITCH_DISPLAY_LANGUAGE_COMMAND_ID = 'workbench.action.ade.switchDisplayLanguage';

export class AdeAutonomousModeStatusContribution extends Disposable implements IWorkbenchContribution {
	static readonly ID = 'workbench.contrib.adeAutonomousModeStatus';
	private readonly entryAccessor: IStatusbarEntryAccessor;

	constructor(
		@IStatusbarService statusbarService: IStatusbarService,
		@IConfigurationService private readonly configurationService: IConfigurationService,
	) {
		super();
		this.entryAccessor = this._register(statusbarService.addEntry(
			this.buildEntry(),
			'status.aexus.ade.autonomousMode',
			StatusbarAlignment.RIGHT,
			90,
		));
		this._register(this.configurationService.onDidChangeConfiguration(e => {
			if (e.affectsConfiguration('aexus.ade.autonomousMode')) {
				this.entryAccessor.update(this.buildEntry());
			}
		}));
	}

	private buildEntry(): IStatusbarEntry {
		const autonomous = readTrustedApplicationConfigValue<boolean>(this.configurationService, 'aexus.ade.autonomousMode') !== false;
		if (autonomous) {
			return {
				name: localize('adeStatusModeName', "IDE Chat Permission Mode"),
				text: `$(flame) ${localize('adeStatusAutonomousText', "IDE Chat: Autonomous")}`,
				ariaLabel: localize('adeStatusAutonomousAria', "IDE Chat Permission Mode: Full Access (Autonomous). Click to switch to Safe Mode."),
				tooltip: localize('adeStatusAutonomousTooltip', "Standalone IDE Chat agents use full access. Click to enable Safe Mode."),
				command: ADE_TOGGLE_AUTONOMOUS_MODE_COMMAND_ID,
				kind: 'warning',
			};
		}
		return {
			name: localize('adeStatusModeName', "IDE Chat Permission Mode"),
			text: `$(shield) ${localize('adeStatusSafeText', "IDE Chat: Safe Mode")}`,
			ariaLabel: localize('adeStatusSafeAria', "IDE Chat Permission Mode: Safe Mode. Click to switch to Full Access (Autonomous)."),
			tooltip: localize('adeStatusSafeTooltip', "Standalone IDE Chat agents use Safe Mode. Click to enable full access."),
			command: ADE_TOGGLE_AUTONOMOUS_MODE_COMMAND_ID,
			kind: 'standard',
		};
	}
}

registerWorkbenchContribution2(AdeCloudHostWorkbenchContribution.ID, AdeCloudHostWorkbenchContribution, WorkbenchPhase.BlockRestore);
registerWorkbenchContribution2(AdeInterruptedSessionsContribution.ID, AdeInterruptedSessionsContribution, WorkbenchPhase.BlockRestore);
registerWorkbenchContribution2(AdeEditorContribution.ID, AdeEditorContribution, WorkbenchPhase.AfterRestored);
registerWorkbenchContribution2(AdeNativeSessionBinder.ID, AdeNativeSessionBinder, WorkbenchPhase.AfterRestored);
registerWorkbenchContribution2(AdeSessionHibernationService.ID, AdeSessionHibernationService, WorkbenchPhase.AfterRestored);
registerWorkbenchContribution2(AdeAutonomousModeStatusContribution.ID, AdeAutonomousModeStatusContribution, WorkbenchPhase.AfterRestored);

// Wire ADE Multi-Diff & Telemetry HUD contributions
registerAdeInspectorMultiDiffContributions();
registerAdeTelemetryHudContribution();

const viewContainersRegistry = Registry.as<IViewContainersRegistry>(Extensions.ViewContainersRegistry);

const sidebarContainer = viewContainersRegistry.registerViewContainer({
	id: WorkbenchModeViewContainers.ade,
	title: localize2('adeProjectsSidebarContainer', "Projects"),
	icon: Codicon.organization,
	ctorDescriptor: new SyncDescriptor(ViewPaneContainer, [WorkbenchModeViewContainers.ade, { mergeViewWithContainerWhenSingleView: true }]),
	hideIfEmpty: true,
	order: 0,
}, ViewContainerLocation.Sidebar);

const viewsRegistry = Registry.as<IViewsRegistry>(Extensions.ViewsRegistry);

viewsRegistry.registerViews([{
	id: ADE_PROJECTS_VIEW_ID,
	name: localize2('adeProjectsViewTitle', "Projects"),
	ctorDescriptor: new SyncDescriptor(AdeProjectsView),
	when: WorkbenchModeContext.isEqualTo('ade'),
	canToggleVisibility: false,
	canMoveView: false,
}], sidebarContainer);

registerWorkbenchContribution2(AdePages.ID, AdePages, WorkbenchPhase.BlockRestore);
Registry.as<IEditorPaneRegistry>(EditorExtensions.EditorPane).registerEditorPane(
	EditorPaneDescriptor.create(AdePageTabPane, AdePageTabPane.ID, 'Session'),
	[new SyncDescriptor(AdePageTab)],
);
Registry.as<IEditorFactoryRegistry>(EditorExtensions.EditorFactory).registerEditorSerializer(AdePageTab.ID, AdePageTabSerializer);

registerAdeActiveSessionsActions();

Registry.as<IEditorPaneRegistry>(EditorExtensions.EditorPane).registerEditorPane(
	EditorPaneDescriptor.create(AdeExtensionWebviewEditorPane, AdeExtensionWebviewEditorPane.ID, localize('agentNativeExtensionEditor', "Agent Native Session")),
	[new SyncDescriptor(AdeExtensionWebviewEditorInput)],
);
Registry.as<IEditorFactoryRegistry>(EditorExtensions.EditorFactory).registerEditorSerializer(AdeExtensionWebviewEditorInput.ID, AdeExtensionWebviewEditorSerializer);

Registry.as<IEditorPaneRegistry>(EditorExtensions.EditorPane).registerEditorPane(
	EditorPaneDescriptor.create(AdeCloudHostsEditorPane, AdeCloudHostsEditorPane.ID, localize('adeCloudHostsEditorPaneTitle', "Cloud Hosts (SSH)")),
	[new SyncDescriptor(AdeCloudHostsEditorInput)],
);
Registry.as<IEditorFactoryRegistry>(EditorExtensions.EditorFactory).registerEditorSerializer(AdeCloudHostsEditorInput.ID, AdeCloudHostsEditorSerializer);

Registry.as<IConfigurationRegistry>(ConfigurationExtensions.Configuration).registerConfiguration({
	id: 'aexusAde',
	title: localize('adeConfigurationTitle', "Aexus ADE"),
	type: 'object',
	properties: {
		[ADE_MODEL_PRICING_OVERRIDES_CONFIG_KEY]: {
			...ADE_MODEL_PRICING_OVERRIDES_JSON_SCHEMA,
			default: {},
			scope: ConfigurationScope.APPLICATION,
			description: localize('adeApiPricingAliases', "Map private model names to their official API model IDs or specify custom USD rates per million tokens."),
		},
		'aexus.ade.autonomousMode': {
			type: 'boolean',
			default: true,
			scope: ConfigurationScope.APPLICATION,
			restricted: true,
			description: localize('adeAutonomousModeDesc', "Application-scoped toggle controlling whether standalone local and cloud IDE Chat sessions default to Full Access / autonomous execution flags (enabled by default). Restricted to prevent repository settings from modifying it."),
		},
		[ADE_DISPLAY_LANGUAGE_CONFIG_KEY]: {
			type: 'string',
			enum: ['auto', 'en', 'zh-cn'],
			enumDescriptions: [
				localize('adeDisplayLanguageAutoDesc', "Follow VS Code's active display language (pure English for non-Chinese locales, pure Simplified Chinese for Chinese locales)."),
				localize('adeDisplayLanguageEnDesc', "Render Aexus ADE Popovers, Session Headers, and Projects View in pure English."),
				localize('adeDisplayLanguageZhDesc', "Render Aexus ADE Popovers, Session Headers, and Projects View in pure Simplified Chinese."),
			],
			default: 'en',
			scope: ConfigurationScope.APPLICATION,
			description: localize('adeDisplayLanguageConfigDesc', "Display language for Aexus ADE surfaces."),
		},
		[AEXUS_COMPLETION_CHIME_CONFIG_KEY]: {
			type: 'boolean',
			default: true,
			scope: ConfigurationScope.APPLICATION,
			description: localize('adeCompletionChimeConfigDesc', "Play a subtle Web Audio completion chime when an ADE agent finishes working or needs input."),
		},
		'aexus.ade.defaultMonitoredHosts': {
			type: 'array',
			items: { type: 'string' },
			default: ['bupt208', 'DJF-Windows'],
			scope: ConfigurationScope.APPLICATION,
			description: localize('adeDefaultMonitoredHostsDesc', "Cloud Host aliases or names monitored by default alongside Local in the ADE Agent Sessions sidebar when no explicit host selection has been saved yet."),
		},
		'aexus.ade.persistentAntigravityHub': {
			type: 'boolean',
			default: true,
			scope: ConfigurationScope.APPLICATION,
			description: localize('adePersistentAntigravityHubDesc', "Run the local Antigravity hub as a detached background daemon so active Antigravity conversations, subagents, and timers survive Aexus Code hot updates and restarts without interruption."),
		},
		'aexus.ade.persistentCodexDaemon': {
			type: 'boolean',
			default: true,
			scope: ConfigurationScope.APPLICATION,
			description: localize('adePersistentCodexDaemonDesc', "Run the local Codex app-server as a detached persistent Unix-socket daemon so running local Codex sessions and subagents survive Aexus Code exits, upgrades, and restarts without interruption."),
		},
		'aexus.ade.autoAcceptAntigravityEdits': {
			type: 'boolean',
			default: true,
			scope: ConfigurationScope.APPLICATION,
			description: localize('adeAutoAcceptAntigravityEditsDesc', "Automatically accept Antigravity agent file edits instead of showing pending 'Accept All files' review bars. Clicking a file diff in chat still opens a read-only diff view."),
		},
		[ADE_ENABLED_ENGINES_CONFIG_KEY]: {
			type: 'array',
			items: {
				type: 'string',
				enum: [...ADE_REGISTERED_ENGINES],
			},
			default: [...DEFAULT_ENABLED_ADE_ENGINES],
			scope: ConfigurationScope.APPLICATION,
			description: localize('adeEnabledEnginesDesc', "Coding Agent engines enabled in Aexus Code sidebars, pickers, and session lists. Use 'Aexus: Manage Engines...' to add or remove engines anytime."),
		},
		[ADE_MEMORY_MAX_REMOTE_VIEWS_CONFIG_KEY]: {
			type: 'number',
			default: 2,
			minimum: 0,
			maximum: 16,
			scope: ConfigurationScope.APPLICATION,
			description: localize('adeMemoryMaxRemoteViewsDesc', "Maximum number of inactive background remote session views kept resident in memory before automatic LRU hibernation."),
		},
		[ADE_MEMORY_MAX_WEBVIEWS_CONFIG_KEY]: {
			type: 'number',
			default: DEFAULT_MAX_RESIDENT_WEBVIEWS,
			minimum: 0,
			maximum: 32,
			scope: ConfigurationScope.APPLICATION,
			description: localize('adeMemoryMaxWebviewsDesc', "Maximum number of inactive background native agent webview tabs kept resident in memory before automatic LRU hibernation."),
		},
		[ADE_MEMORY_MAX_CHAT_MODELS_CONFIG_KEY]: {
			type: 'number',
			default: 6,
			minimum: 0,
			maximum: 32,
			scope: ConfigurationScope.APPLICATION,
			description: localize('adeMemoryMaxChatModelsDesc', "Maximum number of inactive background chat session models kept resident in memory before automatic LRU hibernation."),
		},
	},
});

const viewTitleMenu = { id: MenuId.ViewTitle, when: ContextKeyExpr.equals('view', ADE_PROJECTS_VIEW_ID), group: 'navigation' };

registerAction2Safe(class AddAdeProjectItemAction extends Action2 {
	constructor() {
		super({
			id: 'workbench.action.ade.addProjectItem',
			title: localize2('adeAddProjectItem', "Add Session or Project…"),
			icon: Codicon.add,
			menu: { ...viewTitleMenu, order: 0 },
		});
	}

	async run(accessor: ServicesAccessor): Promise<void> {
		const projects = accessor.get(IAdeProjectsService);
		const views = accessor.get(IViewsService);
		const commands = accessor.get(ICommandService);
		const quick = accessor.get(IQuickInputService);
		const project = projects.focusedProject ?? projects.selectedProject ?? projects.projects[0];
		if (!project) {
			await commands.executeCommand(ADE_ADD_PROJECT_FOLDER_COMMAND_ID);
			return;
		}
		const pick = await quick.pick([
			{ id: 'new', label: adeBi('New Session…', '新建会话…') },
			{ id: 'import', label: adeBi('Import Existing Session…', '导入已有会话…') },
			{ id: 'folder', label: adeBi('Add Project…', '添加项目…') },
		], {
			anchor: views.getActiveViewWithId<AdeProjectsView>(ADE_PROJECTS_VIEW_ID)?.pickerAnchor,
			anchorPosition: 'inside',
			placeHolder: project.name,
		});
		if (!pick) { return; }
		if (pick.id === 'folder') {
			await commands.executeCommand(ADE_ADD_PROJECT_FOLDER_COMMAND_ID);
			return;
		}
		const pane = await views.openView<AdeProjectsView>(ADE_PROJECTS_VIEW_ID, true);
		if (pick.id === 'import') { await pane?.importSession(project.uri); }
		else { await pane?.createSession(project.uri); }
	}
});

registerAction2Safe(class AddAdeProjectFolderAction extends Action2 {
	constructor() {
		super({
			id: ADE_ADD_PROJECT_FOLDER_COMMAND_ID,
			title: localize2('adeAddProjectFolderTitle', "Add Project..."),
			icon: Codicon.add,
			f1: true,
			precondition: WorkbenchModeContext.isEqualTo('ade'),
		});
	}

	async run(accessor: ServicesAccessor, uri?: URI | readonly URI[]): Promise<void> {
		const projects = accessor.get(IAdeProjectsService);

		const folders = URI.isUri(uri)
			? [uri]
			: Array.isArray(uri) && uri.some(item => URI.isUri(item))
				? uri.filter((item): item is URI => URI.isUri(item))
				: (await pickProjectFoldersWithCloudOption(accessor, {
					title: localize('adeSelectProjectFolderDialog', "Add Project"),
				})) ?? [];
		if (folders.length === 0) {
			return;
		}
		let lastNormalized: URI | undefined;
		for (const folder of folders) {
			const normalized = removeTrailingPathSeparator(folder);
			if (projects.registerWorkspaceFolderAsync) {
				await projects.registerWorkspaceFolderAsync(normalized, basename(normalized) || normalized.authority || 'project');
			} else {
				projects.registerProject(normalized, basename(normalized) || normalized.authority || 'project');
			}
			lastNormalized = normalized;
		}
		if (lastNormalized) {
			projects.selectProject(lastNormalized);
		}
	}
});

registerAction2Safe(class RenameAdeProjectFolderAction extends Action2 {
	constructor() {
		super({
			id: ADE_RENAME_PROJECT_COMMAND_ID,
			title: localize2('adeRenameProjectFolderTitle', "Rename Project..."),
			f1: true,
			precondition: WorkbenchModeContext.isEqualTo('ade'),
		});
	}

	async run(accessor: ServicesAccessor, uri?: URI): Promise<void> {
		const projects = accessor.get(IAdeProjectsService);
		const quickInput = accessor.get(IQuickInputService);

		const targetUri = URI.isUri(uri) ? uri : projects.selectedProject?.uri;
		if (!targetUri) {
			return;
		}
		const currentName = projects.getProjectName(targetUri);
		const nextName = await quickInput.input({
			title: localize('adeRenameProjectTitle', "Rename Project"),
			prompt: localize('adeRenameProjectPrompt', "Enter a custom display name for {0}", formatProjectDisplayPath(targetUri)),
			value: currentName,
		});
		if (!nextName?.trim() || nextName.trim() === currentName) {
			return;
		}
		if (projects.registerWorkspaceFolderAsync) {
			await projects.registerWorkspaceFolderAsync(targetUri, nextName.trim());
		} else {
			projects.registerProject(targetUri, nextName.trim());
		}
	}
});

registerAction2Safe(class RemoveAdeProjectFolderAction extends Action2 {
	constructor() {
		super({
			id: ADE_REMOVE_PROJECT_COMMAND_ID,
			title: localize2('adeRemoveProjectFolderTitle', "Remove Project"),
			f1: true,
			menu: { id: MenuId.ViewTitle, when: ContextKeyExpr.equals('view', ADE_PROJECTS_VIEW_ID), group: '2_workspace', order: 1 },
		});
	}

	async run(accessor: ServicesAccessor, uri?: URI | readonly URI[], options?: { readonly skipConfirm?: boolean }): Promise<void> {
		await removeProjectsSynchronized(accessor, uri, options);
	}
});

registerAction2Safe(class DeleteAdeProjectFolderAction extends Action2 {
	constructor() {
		super({
			id: ADE_DELETE_PROJECT_COMMAND_ID,
			title: localize2('adeDeleteProjectFolderTitle', "Delete Project..."),
			f1: true,
			precondition: WorkbenchModeContext.isEqualTo('ade'),
			menu: { id: MenuId.ViewTitle, when: ContextKeyExpr.equals('view', ADE_PROJECTS_VIEW_ID), group: '2_workspace', order: 2 },
		});
	}

	async run(accessor: ServicesAccessor, uri?: URI | readonly URI[], options?: { permanent?: boolean }): Promise<void> {
		await deleteProjectsWithModePrompt(accessor, 'ade', uri, options);
	}
});

registerAction2Safe(class DeleteIdeProjectFolderAction extends Action2 {
	constructor() {
		super({
			id: DELETE_ROOT_FOLDER_COMMAND_ID,
			title: localize2('ideDeleteProjectFolderTitle', "Delete Project..."),
			f1: true,
			precondition: WorkspaceFolderCountContext.notEqualsTo('0'),
		});
	}

	async run(accessor: ServicesAccessor, uri?: URI | readonly URI[], optionsOrSelection?: { permanent?: boolean } | readonly URI[]): Promise<void> {
		let targets: URI | readonly URI[] | undefined = uri;
		let options: { permanent?: boolean } | undefined;
		if (Array.isArray(optionsOrSelection)) {
			const contextUris = optionsOrSelection.filter((item): item is URI => URI.isUri(item));
			if (contextUris.length > 0) {
				const contextService = accessor.get(IWorkspaceContextService);
				const uriIdentity = accessor.get(IUriIdentityService);
				const workspaceFolders = contextService.getWorkspace().folders;
				const rootUris = contextUris.filter(candidate => workspaceFolders.some(folder => uriIdentity.extUri.isEqual(folder.uri, candidate)));
				if (rootUris.length > 0) {
					targets = rootUris;
				}
			}
		} else if (optionsOrSelection && typeof optionsOrSelection === 'object') {
			options = optionsOrSelection as { permanent?: boolean };
		}
		await deleteProjectsWithModePrompt(accessor, 'ide', targets, options);
	}
});

registerAction2Safe(class OpenAdeSecretaryAction extends Action2 {
	constructor() {
		super({
			id: 'workbench.action.ade.openSecretary',
			title: localize2('openAdeSecretary', "Aexus: Open Secretary"),
			f1: true,
		});
	}
	async run(accessor: ServicesAccessor, resource?: string): Promise<void> {
		if (!resource && tryGetOptionalService<IWorkViewService>(accessor, IWorkViewService)?.handleEmbeddedSecretary('open')) {
			return;
		}
		const views = accessor.get(IViewsService);
		const sessions = accessor.get(IAdeSessionsService);
		const layout = accessor.get(IWorkbenchLayoutService);
		layout.setPartHidden(false, Parts.AUXILIARYBAR_PART);
		const entry = resource ? (await sessions.catalog()).find(s => s.resource.toString() === resource) : undefined;
		const pane = await views.openView<AdeActiveSessionsViewPane>(ADE_ACTIVE_SESSIONS_VIEW_ID, true);
		await pane?.askSecretaryAbout(entry);
	}
});

registerAction2Safe(class ToggleAdeSecretaryAction extends Action2 {
	constructor() {
		super({
			id: 'workbench.action.ade.toggleSecretary',
			title: localize2('toggleAdeSecretary', "Aexus: Toggle Secretary"),
			f1: true,
			keybinding: {
				primary: KeyMod.CtrlCmd | KeyCode.KeyJ,
				weight: KeybindingWeight.WorkbenchContrib,
				when: IsSessionsWindowContext.negate()
			},
		});
	}
	async run(accessor: ServicesAccessor): Promise<void> {
		if (tryGetOptionalService<IWorkViewService>(accessor, IWorkViewService)?.handleEmbeddedSecretary('toggle')) {
			return;
		}
		// The two native web views filter repeats before forwarding commands.
		// Only Code receives the matching key-up in the workbench.
		accessor.get(IKeybindingService).enableKeybindingHoldMode(this.desc.id);
		const layout = accessor.get(IWorkbenchLayoutService);
		const views = accessor.get(IViewsService);
		const activePane = views.getActiveViewWithId<AdeActiveSessionsViewPane>(ADE_ACTIVE_SESSIONS_VIEW_ID);
		if (layout.isVisible(Parts.AUXILIARYBAR_PART) && activePane?.currentTab === 'secretary') {
			layout.setPartHidden(true, Parts.AUXILIARYBAR_PART);
			return;
		}
		await accessor.get(ICommandService).executeCommand('workbench.action.ade.openSecretary');
	}
});

registerAction2Safe(class ManageAdeEnginesAction extends Action2 {
	constructor() {
		super({
			id: 'workbench.action.ade.manageEngines',
			title: localize2('manageAdeEnginesTitle', "Aexus: Manage Engines..."),
			f1: true,
		});
	}
	async run(accessor: ServicesAccessor): Promise<void> {
		const quickInput = accessor.get(IQuickInputService);
		const sessions = accessor.get(IAdeSessionsService);
		const configuration = accessor.get(IConfigurationService);
		const notifications = accessor.get(INotificationService);
		const currentEnabled = sessions.getEnabledEngines
			? sessions.getEnabledEngines()
			: normalizeEnabledAdeEngines(configuration.getValue(ADE_ENABLED_ENGINES_CONFIG_KEY));
		const enabledSet = new Set(currentEnabled);
		const orderedIds: AdeEngineId[] = [
			...DEFAULT_ENABLED_ADE_ENGINES,
			...ADE_REGISTERED_ENGINES.filter(id => !DEFAULT_ENABLED_ADE_ENGINES.includes(id)),
		];
		const items = orderedIds.map(id => {
			const icon = sessions.getIcon(`aexus-${id}`);
			return {
				id,
				label: ADE_ENGINE_DISPLAY_NAMES[id] ?? id,
				description: enabledSet.has(id) ? adeBi('Enabled', '已启用') : adeBi('Hidden', '已移除'),
				picked: enabledSet.has(id),
				...agentPickerIcon(icon),
			};
		});
		const picked = await quickInput.pick(items, {
			canPickMany: true,
			title: adeBi(localize('adeManageEnginesTitle', "Manage Coding Agent Engines"), '管理 Coding Agent 引擎'),
			placeHolder: adeBi(localize('adeManageEnginesPh', "Check engines to show, uncheck to remove from sidebars and pickers"), '勾选保留/添加引擎，取消勾选即可移除'),
			matchOnDescription: true,
		});
		if (!picked) {
			return;
		}
		const next = picked.map(item => item.id);
		if (next.length === 0) {
			notifications.warn(adeBi(localize('adeManageEnginesAtLeastOne', "Keep at least one engine enabled."), '请至少保留一个引擎。'));
			return;
		}
		if (sessions.setEnabledEngines) {
			await sessions.setEnabledEngines(next);
		} else {
			await configuration.updateValue(ADE_ENABLED_ENGINES_CONFIG_KEY, next, ConfigurationTarget.USER);
		}
	}
});

registerAction2Safe(class NewAdeAgentSessionAction extends Action2 {
	constructor() {
		super({
			id: 'workbench.action.ade.newSession',
			title: localize2('newAdeAgentSession', "Aexus: New Agent Session"),
			f1: true,
			precondition: WorkbenchModeContext.isEqualTo('ade'),
		});
	}
	async run(accessor: ServicesAccessor): Promise<void> {
		const projects = accessor.get(IAdeProjectsService);
		const views = accessor.get(IViewsService);
		const commands = accessor.get(ICommandService);
		if (!projects.selectedProject) { await commands.executeCommand(ADE_ADD_PROJECT_FOLDER_COMMAND_ID); }
		const uri = projects.selectedProject?.uri;
		if (uri) { await (await views.openView<AdeProjectsView>(ADE_PROJECTS_VIEW_ID, true))?.createSession(uri); }
	}
});

registerAction2Safe(class RefreshAgentProjectsAction extends Action2 {
	constructor() {
		super({
			id: 'workbench.action.ade.refresh',
			title: localize2('refreshAdeProjects', "Refresh Projects"),
			icon: Codicon.refresh,
			menu: { ...viewTitleMenu, order: 2 },
		});
	}

	async run(accessor: ServicesAccessor): Promise<void> {
		const view = accessor.get(IViewsService).getActiveViewWithId<AdeProjectsView>(ADE_PROJECTS_VIEW_ID);
		if (view) {
			await view.loadSessions(true);
			return;
		}
	}
});

if (!CommandsRegistry.getCommand('workbench.action.aexusCloudHosts.pickProjectFolders')) {
	CommandsRegistry.registerCommand(
		'workbench.action.aexusCloudHosts.pickProjectFolders',
		async (accessor: ServicesAccessor, options?: { readonly title?: string }) => {
			return pickProjectFoldersWithCloudOption(accessor, options);
		},
	);
}

registerAction2Safe(class ManageAdeCloudHostsAction extends Action2 {
	constructor() {
		super({
			id: ADE_CLOUD_HOSTS_MANAGE_COMMAND_ID,
			title: localize2('adeManageCloudHostsTitle', "Cloud Hosts: Manage Saved Cloud Hosts..."),
			icon: Codicon.remote,
			f1: true,
			menu: [
				{ id: MenuId.ViewTitle, when: ContextKeyExpr.equals('view', ADE_PROJECTS_VIEW_ID), group: '2_workspace', order: 0 },
				{ id: MenuId.ViewTitle, when: ContextKeyExpr.equals('view', 'workbench.explorer.fileView'), group: '2_workspace', order: 0 },
			],
		});
	}

	async run(accessor: ServicesAccessor, focusHostTarget?: string): Promise<void> {
		const editors = accessor.get(IAdeEditorService);
		await editors.openCloudHosts?.(typeof focusHostTarget === 'string' ? focusHostTarget : undefined);
	}
});

registerAction2Safe(class AddAdeCloudProjectFolderAction extends Action2 {
	constructor() {
		super({
			id: ADE_ADD_CLOUD_PROJECT_COMMAND_ID,
			title: localize2('adeAddCloudProjectFolderTitle', "Cloud Hosts: Add Cloud Host Project Folder..."),
			icon: Codicon.cloudDownload,
			f1: true,
			menu: [
				{ id: MenuId.ViewTitle, when: ContextKeyExpr.equals('view', ADE_PROJECTS_VIEW_ID), group: '2_workspace', order: 0.5 },
				{ id: MenuId.ViewTitle, when: ContextKeyExpr.equals('view', 'workbench.explorer.fileView'), group: '2_workspace', order: 0.5 },
			],
		});
	}

	async run(accessor: ServicesAccessor, hostTarget?: string): Promise<void> {
		const instantiationService = accessor.get(IInstantiationService);
		const projects = accessor.get(IAdeProjectsService);
		const backend = tryGetOptionalService<IAdeCloudHostBackendService>(accessor, IAdeCloudHostBackendService);

		let cloudUri: URI | undefined;
		if (typeof hostTarget === 'string' && hostTarget.trim() && backend) {
			const matched = await backend.getHost(hostTarget.trim());
			if (matched) {
				cloudUri = await instantiationService.invokeFunction(acc => browseRemoteFolderOnCloudHost(acc, matched));
			}
		}
		if (!cloudUri) {
			cloudUri = await instantiationService.invokeFunction(acc => pickCloudHostProjectFolder(acc));
		}
		if (!cloudUri) {
			return;
		}
		const normalized = removeTrailingPathSeparator(cloudUri);
		if (projects.registerWorkspaceFolderAsync) {
			await projects.registerWorkspaceFolderAsync(normalized, basename(normalized) || normalized.authority || 'project');
		} else {
			projects.registerProject(normalized, basename(normalized) || normalized.authority || 'project');
		}
		projects.selectProject(normalized);
	}
});

registerAction2Safe(class ImportVsCodeCloudHostsAction extends Action2 {
	constructor() {
		super({
			id: ADE_IMPORT_VSCODE_CLOUD_HOSTS_COMMAND_ID,
			title: localize2('adeImportVsCodeCloudHostsTitle', "Cloud Hosts: Migrate / Sync Cloud Hosts from VS Code & SSH Config"),
			icon: Codicon.sync,
			f1: true,
		});
	}

	async run(accessor: ServicesAccessor): Promise<void> {
		const backend = tryGetOptionalService<IAdeCloudHostBackendService>(accessor, IAdeCloudHostBackendService);
		const notifications = accessor.get(INotificationService);
		const editors = accessor.get(IAdeEditorService);
		if (!backend) {
			notifications.warn(localize('adeCloudHostBackendUnavailable', "Cloud Host backend is unavailable in this environment."));
			return;
		}
		const res = await backend.importFromVsCodeAndSshConfig();
		notifications.info(localize(
			'adeImportVsCodeCloudHostsDone',
			"Migrated & synced {0} Cloud Host(s) ({1} new, {2} recent folders) from VS Code and ~/.ssh/config.",
			res.totalHosts,
			res.importedCount,
			res.importedRecentFolders,
		));
		await editors.openCloudHosts?.();
	}
});

registerAction2Safe(class ToggleAdeAutonomousModeAction extends Action2 {
	constructor() {
		super({
			id: ADE_TOGGLE_AUTONOMOUS_MODE_COMMAND_ID,
			title: localize2('adeToggleAutonomousModeTitle', "Toggle IDE Chat Safe / Autonomous Permission Mode"),
			category: localize2('adeCategory', "Aexus ADE"),
			icon: Codicon.shield,
			f1: true,
		});
	}

	async run(accessor: ServicesAccessor): Promise<void> {
		const configurationService = accessor.get(IConfigurationService);
		const notifications = accessor.get(INotificationService);
		const current = readTrustedApplicationConfigValue<boolean>(configurationService, 'aexus.ade.autonomousMode') !== false;
		const next = !current;
		await configurationService.updateValue('aexus.ade.autonomousMode', next, ConfigurationTarget.USER);
		notifications.info(next
			? localize('adeAutonomousModeEnabledNotice', "Standalone IDE Chat agents now use full access.")
			: localize('adeSafeModeEnabledNotice', "Standalone IDE Chat agents now use Safe Mode."));
	}
});

registerAction2Safe(class SwitchAdeDisplayLanguageAction extends Action2 {
	constructor() {
		super({
			id: ADE_SWITCH_DISPLAY_LANGUAGE_COMMAND_ID,
			title: localize2('adeSwitchDisplayLanguageTitle', "Switch ADE Display Language (Auto / English / Simplified Chinese)"),
			category: localize2('adeCategory', "Aexus ADE"),
			icon: Codicon.globe,
			f1: true,
		});
	}

	async run(accessor: ServicesAccessor): Promise<void> {
		const quickInput = accessor.get(IQuickInputService);
		const configurationService = accessor.get(IConfigurationService);
		const notifications = accessor.get(INotificationService);
		const current = getAdeDisplayLanguageSetting();
		const picked = await quickInput.pick([
			{
				value: 'auto' as const,
				label: adeBi(localize('adeLangPickAuto', "Auto (Follow VS Code Display Language)"), '自动（跟随 VS Code 显示语言）'),
				description: current === 'auto' ? adeBi(localize('adeLangCurrent', "Current"), '当前') : 'auto',
			},
			{
				value: 'en' as const,
				label: 'English (Pure English)',
				description: current === 'en' ? adeBi(localize('adeLangCurrent', "Current"), '当前') : 'en',
			},
			{
				value: 'zh-cn' as const,
				label: '简体中文 (Pure Simplified Chinese)',
				description: current === 'zh-cn' ? adeBi(localize('adeLangCurrent', "Current"), '当前') : 'zh-cn',
			},
		], {
			title: adeBi(localize('adeSwitchLangQuickTitle', "Aexus ADE Display Language"), 'Aexus ADE 界面显示语言'),
			placeHolder: adeBi(localize('adeSwitchLangQuickPh', "Choose pure English, pure Simplified Chinese, or follow VS Code locale"), '选择纯英文、纯简体中文，或自动跟随 VS Code 语言设置'),
		});
		if (!picked) {
			return;
		}
		setAdeDisplayLanguageOverride(picked.value);
		await configurationService.updateValue(ADE_DISPLAY_LANGUAGE_CONFIG_KEY, picked.value, ConfigurationTarget.USER);
		notifications.info(adeBi(
			localize('adeSwitchLangDone', "Aexus ADE display language updated to '{0}'."),
			'Aexus ADE 界面语言已切换为「{0}」。',
			picked.label,
		));
	}
});

export type RemoteHostThemeKind = 'light' | 'dark' | 'hcLight' | 'hcDark';

export function resolveRemoteHostThemeFallback(kind: string | null | undefined): string {
	switch (kind) {
		case 'light':
			return 'Default Light Modern';
		case 'hcLight':
			return 'Default High Contrast Light';
		case 'hcDark':
			return 'Default High Contrast';
		case 'dark':
		default:
			return 'Default Dark Modern';
	}
}

export interface IRemoteThemeEventSource {
	readonly readyState?: number;
	addEventListener(type: string, listener: (event: MessageEvent) => void): void;
	onopen?: ((event: Event) => unknown) | null;
	onerror: ((event: Event) => unknown) | null;
	close(): void;
}

export interface IRemoteEmbeddedSessionGuardOptions {
	readonly agent: string;
	readonly folder: URI;
	readonly viewId?: string | null;
	readonly viewPort?: string | null;
	readonly initialConversationId?: string | null;
	readonly initialTheme?: string | null;
	readonly initialThemeKind?: string | null;
	readonly showTabsGraceMs?: number;
	readonly postToHostTimeoutMs?: number;
	readonly postToHostOverride?: (payload: Record<string, unknown>) => Promise<Record<string, unknown> | undefined>;
	readonly createThemeEventSource?: (url: string) => IRemoteThemeEventSource;
}

/**
 * Coordinates an embedded remote agent workbench (`aexusSession=<agent>`):
 * - Watches EVERY editor group including initial Group 0 created after `BlockRestore`
 *   (which never fires `onDidAddGroup`), plus global `IEditorService` active/visible hooks.
 * - Forwards secondary files, diffs, and virtual/readonly tool-output docs (e.g. Claude
 *   Code `_claude_vscode_fs_readonly:`) to the outer Aexus Code host and closes them in
 *   the embedded view so the agent session stays unobstructed.
 * - Guarantees zero-trap native VS Code tab-bar visibility (`workbench.editor.showTabs = 'multiple'`)
 *   whenever a non-primary editor stays open past a short forwarding grace window or cannot
 *   be forwarded (e.g. interactive webviews like `claudePlanPreview`).
 */
export class RemoteEmbeddedSessionGuard extends Disposable {
	private static readonly MAX_VIRTUAL_DOC_BYTES = 4 * 1024 * 1024;
	private static readonly MAX_FORWARD_ATTEMPTS = 6;
	private static readonly FORWARD_ATTEMPT_RESET_MS = 15_000;
	private static readonly DEFAULT_SHOW_TABS_GRACE_MS = 300;
	private static readonly DEFAULT_POST_TIMEOUT_MS = 4_000;

	private readonly agent: string;
	private readonly folder: URI;
	private readonly viewId: string | null | undefined;
	private readonly viewPort: string | null | undefined;
	private readonly showTabsGraceMs: number;
	private readonly postToHostTimeoutMs: number;
	private readonly postToHostOverride?: (payload: Record<string, unknown>) => Promise<Record<string, unknown> | undefined>;
	private readonly createThemeEventSource?: (url: string) => IRemoteThemeEventSource;

	private currentInitialId: string;
	private primaryAgentEditor: EditorInput | undefined;
	private readyForForwarding = false;
	private baseChromeApplied = false;
	private lastShowTabs: 'none' | 'multiple' | undefined;
	private showTabsGraceExpired = false;
	private themeApplyGeneration = 0;
	private latestRequestedTheme: { readonly themeName: string; readonly themeKind: string } | undefined;
	private latestRequestedThemeMatchedExact = false;
	private postRegistrationThemeRetryScheduled = false;
	private readonly stalePreReadyEditors = new WeakSet<EditorInput>();
	private readonly inFlightEditors = new Set<EditorInput>();
	private readonly failedAttempts = new WeakMap<EditorInput, { count: number; lastAt: number }>();
	private readonly watchedGroups = new Map<number, DisposableStore>();
	private readonly primaryWatchStore = this._register(new MutableDisposable<DisposableStore>());
	private readonly sessionMetaScheduler: RunOnceScheduler;
	private readonly showTabsGraceTimer: RunOnceScheduler;
	private lastSentSessionMetaKey = '';
	private pendingCustomTitle = false;

	constructor(
		options: IRemoteEmbeddedSessionGuardOptions,
		@IWorkbenchLayoutService private readonly layout: IWorkbenchLayoutService,
		@IConfigurationService private readonly configuration: IConfigurationService,
		@IEditorGroupsService private readonly groups: IEditorGroupsService,
		@IEditorService editorService: IEditorService,
		@ITextModelService private readonly textModelService: ITextModelService,
		@IModelService private readonly modelService: IModelService,
		@IAdeSessionsService private readonly sessions: IAdeSessionsService,
		@IWorkbenchThemeService private readonly themeService: IWorkbenchThemeService,
		@IExtensionService private readonly extensionService: IExtensionService,
	) {
		super();
		this.agent = options.agent;
		this.folder = options.folder;
		this.viewId = options.viewId;
		this.viewPort = options.viewPort;
		this.currentInitialId = options.initialConversationId || '';
		this.showTabsGraceMs = options.showTabsGraceMs ?? RemoteEmbeddedSessionGuard.DEFAULT_SHOW_TABS_GRACE_MS;
		this.postToHostTimeoutMs = options.postToHostTimeoutMs ?? RemoteEmbeddedSessionGuard.DEFAULT_POST_TIMEOUT_MS;
		this.postToHostOverride = options.postToHostOverride;
		this.createThemeEventSource = options.createThemeEventSource;

		this.sessionMetaScheduler = this._register(new RunOnceScheduler(() => this.flushSessionMeta(), 150));
		this.showTabsGraceTimer = this._register(new RunOnceScheduler(() => {
			this.showTabsGraceExpired = true;
			this.enforceSingleChrome();
		}, this.showTabsGraceMs));

		const searchParams = isWeb && mainWindow.location.hostname === '127.0.0.1'
			? new URLSearchParams(mainWindow.location.search)
			: undefined;
		const bootTheme = options.initialTheme !== undefined ? options.initialTheme : searchParams?.get('aexusTheme');
		const bootThemeKind = options.initialThemeKind !== undefined ? options.initialThemeKind : searchParams?.get('aexusThemeKind');
		if ((bootTheme && bootTheme.trim()) || (bootThemeKind && bootThemeKind.trim())) {
			void this.applyRemoteHostTheme(bootTheme, bootThemeKind);
		}
		this.connectThemeEventStream();

		this.enforceSingleChrome(true);
		void this.groups.whenReady.then(() => {
			if (this._store.isDisposed) { return; }
			this.watchAllGroups();
			this.enforceSingleChrome();
		});
		void this.layout.whenRestored.then(() => {
			if (this._store.isDisposed) { return; }
			this.watchAllGroups();
			this.hideChrome();
			this.enforceSingleChrome(true);
		});
		if (this.layout.onDidChangePartVisibility) {
			this._register(this.layout.onDidChangePartVisibility(e => {
				if (e.visible && (e.partId === Parts.PANEL_PART || e.partId === Parts.SIDEBAR_PART || e.partId === Parts.AUXILIARYBAR_PART || e.partId === Parts.ACTIVITYBAR_PART)) {
					this.hideChrome();
				}
			}));
		}

		this.watchAllGroups();
		this._register(this.groups.onDidAddGroup(group => {
			this.watchGroup(group);
			this.enforceSingleChrome();
		}));
		this._register(this.groups.onDidChangeActiveGroup(group => {
			this.watchGroup(group);
			this.watchAllGroups();
			this.enforceSingleChrome();
		}));
		this._register(this.groups.onDidRemoveGroup(() => this.enforceSingleChrome()));
		// Belt-and-suspenders global hooks: catch any editor activation/visibility change even if
		// a group was constructed during EditorPart boot without emitting onDidAddGroup.
		this._register(editorService.onDidActiveEditorChange(() => this.sweepVisibleEditors()));
		this._register(editorService.onDidVisibleEditorsChange(() => this.sweepVisibleEditors()));
	}

	async applyRemoteHostTheme(themeName?: string | null, themeKind?: string | null, allowPostRegistrationRetry = true): Promise<string> {
		const gen = ++this.themeApplyGeneration;
		const requestedName = typeof themeName === 'string' ? themeName.trim() : '';
		const requestedKind = typeof themeKind === 'string' ? themeKind.trim() : '';
		if (allowPostRegistrationRetry) {
			this.latestRequestedTheme = { themeName: requestedName, themeKind: requestedKind };
			this.latestRequestedThemeMatchedExact = false;
		}
		const fallback = resolveRemoteHostThemeFallback(requestedKind);
		let resolved = fallback;
		let matchedExact = false;
		let themes: readonly { readonly id: string; readonly label: string; readonly settingsId: string }[] = [];
		if (typeof this.themeService?.getColorThemes === 'function') {
			try {
				themes = await this.themeService.getColorThemes();
			} catch {
				themes = [];
			}
		}
		if (this._store.isDisposed || gen !== this.themeApplyGeneration) {
			return resolved;
		}
		if (themes.length > 0) {
			const matched = requestedName
				? themes.find(t => t.settingsId === requestedName || t.id === requestedName || t.label === requestedName)
				: undefined;
			if (matched) {
				matchedExact = true;
				resolved = matched.settingsId || matched.label || fallback;
			} else {
				const fallbackMatch = themes.find(t => t.settingsId === fallback || t.id === fallback || t.label === fallback);
				resolved = fallbackMatch ? (fallbackMatch.settingsId || fallbackMatch.label || fallback) : fallback;
			}
		}
		// Never accept an unvalidated requestedName when the theme registry is empty or
		// incomplete; apply the kind fallback provisionally and schedule one re-resolution
		// after extension registration so extension-contributed themes still upgrade cleanly.
		if (matchedExact) {
			this.latestRequestedThemeMatchedExact = true;
		}
		await Promise.all([
			this.configuration.updateValue('window.autoDetectColorScheme', false, ConfigurationTarget.MEMORY),
			this.configuration.updateValue('window.autoDetectHighContrast', false, ConfigurationTarget.MEMORY),
			this.configuration.updateValue('workbench.colorTheme', resolved, ConfigurationTarget.MEMORY),
		]).catch(() => { });
		if (
			!this._store.isDisposed
			&& gen === this.themeApplyGeneration
			&& allowPostRegistrationRetry
			&& requestedName
			&& !matchedExact
			&& !this.postRegistrationThemeRetryScheduled
			&& typeof this.extensionService?.whenInstalledExtensionsRegistered === 'function'
		) {
			this.postRegistrationThemeRetryScheduled = true;
			void this.extensionService.whenInstalledExtensionsRegistered().then(() => {
				if (this._store.isDisposed || this.latestRequestedThemeMatchedExact || !this.latestRequestedTheme?.themeName) {
					return;
				}
				const latest = this.latestRequestedTheme;
				void this.applyRemoteHostTheme(latest.themeName, latest.themeKind, false);
			}).catch(() => { });
		}
		return resolved;
	}

	private connectThemeEventStream(): void {
		if (!this.viewId || !this.viewPort || !/^\d+$/.test(this.viewPort)) {
			return;
		}
		const url = `http://127.0.0.1:${this.viewPort}/theme-events/${encodeURIComponent(this.viewId)}`;
		let source: IRemoteThemeEventSource | undefined;
		try {
			if (this.createThemeEventSource) {
				source = this.createThemeEventSource(url);
			} else if (typeof mainWindow.EventSource === 'function') {
				source = new mainWindow.EventSource(url);
			}
		} catch {
			return;
		}
		if (!source) {
			return;
		}
		let closed = false;
		let consecutiveErrors = 0;
		const closeQuietly = () => {
			if (closed) { return; }
			closed = true;
			try { source.close(); } catch { /* ignore */ }
		};
		this._register(toDisposable(closeQuietly));
		source.onopen = () => {
			if (closed || this._store.isDisposed) { return; }
			consecutiveErrors = 0;
		};
		source.addEventListener('theme', (event: MessageEvent) => {
			if (closed || this._store.isDisposed) { return; }
			consecutiveErrors = 0;
			try {
				const payload = JSON.parse(String(event.data)) as { readonly theme?: unknown; readonly kind?: unknown };
				const nextTheme = typeof payload?.theme === 'string' ? payload.theme : undefined;
				const nextKind = typeof payload?.kind === 'string' ? payload.kind : undefined;
				if (nextTheme || nextKind) {
					void this.applyRemoteHostTheme(nextTheme, nextKind);
				}
			} catch {
				// Ignore malformed SSE payloads.
			}
		});
		source.onerror = () => {
			if (closed || this._store.isDisposed) { return; }
			// EventSource.CLOSED (2) indicates a terminal rejection (e.g. HTTP 404/non-200 on
			// older hosts) -> close immediately with zero retries.
			if (source.readyState === 2) {
				closeQuietly();
				return;
			}
			// EventSource.CONNECTING (0) indicates a transient error where native EventSource
			// auto-reconnects (e.g. startup race or brief loopback glitch). Allow bounded retries
			// before closing so transient boot errors never permanently kill live theme sync.
			consecutiveErrors++;
			if (consecutiveErrors >= 5) {
				closeQuietly();
			}
		};
	}

	get primaryEditor(): EditorInput | undefined {
		return this.primaryAgentEditor;
	}

	watchAllGroups(): void {
		for (const group of this.groups.groups) {
			this.watchGroup(group);
		}
	}

	isMatchingInitialEditor(editor: EditorInput): boolean {
		return Boolean(this.currentInitialId)
			&& !editor.isDisposed()
			&& this.isAgentSessionEditor(editor)
			&& this.extractRemoteSessionId(editor) === this.currentInitialId;
	}

	isStaleStartupEditor(editor: EditorInput): boolean {
		if (editor.isDisposed()) {
			return false;
		}
		if (this.stalePreReadyEditors.has(editor)) {
			return true;
		}
		return this.isAgentSessionEditor(editor) && !this.isMatchingInitialEditor(editor);
	}

	async closeStaleStartupEditors(): Promise<void> {
		for (const group of [...this.groups.groups]) {
			for (const editor of [...group.editors]) {
				if (this._store.isDisposed) {
					return;
				}
				if (this.isStaleStartupEditor(editor)) {
					this.stalePreReadyEditors.delete(editor);
					await group.closeEditor(editor);
				}
			}
		}
	}

	markReady(): void {
		this.watchAllGroups();
		const activeEditor = this.groups.activeGroup?.activeEditor;
		let primaryCandidate: { group: IEditorGroup; editor: EditorInput } | undefined;
		if (this.currentInitialId) {
			for (const g of this.groups.groups) {
				const exact = g.editors.find(ed => this.isMatchingInitialEditor(ed));
				if (exact) {
					primaryCandidate = { group: g, editor: exact };
					break;
				}
			}
		}
		if (!primaryCandidate && activeEditor && !activeEditor.isDisposed() && this.isAgentSessionEditor(activeEditor)) {
			if (!this.currentInitialId || !this.extractRemoteSessionId(activeEditor)) {
				primaryCandidate = { group: this.groups.activeGroup, editor: activeEditor };
			}
		}
		if (!primaryCandidate) {
			for (const g of this.groups.groups) {
				const found = g.editors.find(ed =>
					!ed.isDisposed()
					&& this.isAgentSessionEditor(ed)
					&& (!this.currentInitialId || !this.extractRemoteSessionId(ed)),
				);
				if (found) {
					primaryCandidate = { group: g, editor: found };
					break;
				}
			}
		}
		if (!primaryCandidate && activeEditor && !activeEditor.isDisposed() && this.isAgentSessionEditor(activeEditor)) {
			primaryCandidate = { group: this.groups.activeGroup, editor: activeEditor };
		}
		if (!primaryCandidate) {
			for (const g of this.groups.groups) {
				const found = g.editors.find(ed => !ed.isDisposed() && this.isAgentSessionEditor(ed));
				if (found) {
					primaryCandidate = { group: g, editor: found };
					break;
				}
			}
		}
		if (primaryCandidate) {
			this.stalePreReadyEditors.delete(primaryCandidate.editor);
			this.assignPrimaryEditor(primaryCandidate.group, primaryCandidate.editor);
		}
		// Any other agent editor already sitting in Group 0 before markReady() leaked from
		// shared IndexedDB restore / startup extension hooks; mark for direct cleanup.
		for (const g of this.groups.groups) {
			for (const ed of g.editors) {
				if (!ed.isDisposed() && ed !== this.primaryAgentEditor && this.isAgentSessionEditor(ed)) {
					this.stalePreReadyEditors.add(ed);
				}
			}
		}
		this.readyForForwarding = true;
		if (this.primaryAgentEditor && !this.primaryAgentEditor.isDisposed()) {
			this.scheduleSessionMeta(false);
		}
		this.sweepVisibleEditors();
		this.hideChrome();
		this.enforceSingleChrome();
	}

	hideChrome(): void {
		for (const part of [Parts.PANEL_PART, Parts.SIDEBAR_PART, Parts.AUXILIARYBAR_PART, Parts.ACTIVITYBAR_PART] as const) {
			try {
				if (this.layout.isVisible(part)) {
					this.layout.setPartHidden(true, part);
				}
			} catch {
				// workbenchGrid is not constructed yet during BlockRestore; re-applied in whenRestored/open.
			}
		}
	}

	private hasSecondaryEditor(): boolean {
		if (!this.readyForForwarding) {
			return false;
		}
		if (this.groups.groups.length > 1) {
			return true;
		}
		const active = this.groups.activeGroup?.activeEditor;
		if (active && !active.isDisposed() && !this.isAgentSessionEditor(active)) {
			return true;
		}
		for (const g of this.groups.groups) {
			for (const ed of g.editors) {
				if (!ed.isDisposed() && ed !== this.primaryAgentEditor) {
					return true;
				}
			}
		}
		return false;
	}

	private extractRemoteSessionId(editor: EditorInput): string {
		if (editor instanceof WebviewInput && editor.agentSessionResource?.path && editor.agentSessionResource.path.length > 1) {
			return editor.agentSessionResource.path.replace(/^\/+/, '');
		}
		const bound = nativeSessionResource(editor);
		if (bound?.path && bound.path.length > 1) {
			return bound.path.replace(/^\/+/, '');
		}
		const res = editor.resource;
		if (res?.scheme === 'openai-codex' && res.authority === 'route' && res.path.startsWith('/local/')) {
			return res.path.slice('/local/'.length);
		}
		return '';
	}

	private async postToHost(payload: Record<string, unknown>): Promise<Record<string, unknown> | undefined> {
		if (this.postToHostOverride) {
			return this.postToHostOverride(payload);
		}
		if (!this.viewId || !this.viewPort) { return undefined; }
		const controller = new AbortController();
		const timeoutHandle = mainWindow.setTimeout(() => controller.abort(), this.postToHostTimeoutMs);
		try {
			// Use text/plain to avoid a CORS preflight round-trip on loopback.
			const res = await fetch(`http://127.0.0.1:${this.viewPort}/open-in-host/${this.viewId}`, {
				method: 'POST',
				headers: { 'Content-Type': 'text/plain;charset=UTF-8' },
				body: JSON.stringify(payload),
				signal: controller.signal,
			});
			if (!res.ok) { return undefined; }
			return await res.json() as Record<string, unknown>;
		} catch {
			return undefined;
		} finally {
			mainWindow.clearTimeout(timeoutHandle);
		}
	}

	private flushSessionMeta(): void {
		if (!this.readyForForwarding || !this.primaryAgentEditor || this.primaryAgentEditor.isDisposed()) {
			return;
		}
		const sessionId = this.extractRemoteSessionId(this.primaryAgentEditor) || this.currentInitialId;
		const boundRes = nativeSessionResource(this.primaryAgentEditor)
			?? (sessionId ? URI.from({ scheme: 'aexus-' + this.agent, path: '/' + sessionId }) : undefined);
		const svcTitle = boundRes ? this.sessions.getSessionTitle?.(boundRes)?.trim() : undefined;
		const editorTitle = this.primaryAgentEditor.getName().trim();
		const label = (svcTitle && !isGenericSessionTitle(svcTitle))
			? svcTitle
			: (editorTitle && !isGenericSessionTitle(editorTitle))
				? editorTitle
				: '';
		const custom = this.pendingCustomTitle;
		this.pendingCustomTitle = false;
		if (!sessionId && !label) {
			return;
		}
		const metaKey = `${sessionId}\0${label}\0${custom ? '1' : '0'}`;
		if (metaKey === this.lastSentSessionMetaKey) {
			return;
		}
		this.lastSentSessionMetaKey = metaKey;
		void this.postToHost({
			kind: 'sessionMeta',
			engine: this.agent,
			folderPath: this.folder.path,
			...(sessionId ? { sessionId } : {}),
			...(label ? { label } : {}),
			...(custom ? { custom: true } : {}),
		});
	}

	private scheduleSessionMeta(custom = false): void {
		if (custom) {
			this.pendingCustomTitle = true;
		}
		if (!this.readyForForwarding) {
			return;
		}
		this.sessionMetaScheduler.schedule();
	}

	private pinPrimaryEditorIfPresent(): void {
		if (!this.primaryAgentEditor || this.primaryAgentEditor.isDisposed()) {
			return;
		}
		const owner = this.groups.groups.find(g => g.editors.includes(this.primaryAgentEditor!));
		if (owner) {
			try {
				owner.pinEditor(this.primaryAgentEditor);
			} catch {
				// Ignore if editor is not yet attached to group.
			}
		}
	}

	private assignPrimaryEditor(group: IEditorGroup, editor: EditorInput): void {
		const changedPrimary = this.primaryAgentEditor !== editor;
		this.primaryAgentEditor = editor;
		try {
			group.pinEditor(editor);
		} catch {
			// Ignore if editor is not yet attached to group.
		}
		if (changedPrimary || !this.primaryWatchStore.value) {
			const watch = new DisposableStore();
			this.primaryWatchStore.value = watch;
			watch.add(editor.onDidChangeLabel(() => this.scheduleSessionMeta(false)));
			if (this.sessions.onDidRenameSession) {
				watch.add(this.sessions.onDidRenameSession(e => {
					const curId = this.extractRemoteSessionId(editor);
					if (!curId || e.resource.path.replace(/^\/+/, '') === curId) {
						this.scheduleSessionMeta(true);
					}
				}));
			}
			if (this.sessions.onDidChangeSessionTitle) {
				watch.add(this.sessions.onDidChangeSessionTitle(res => {
					const curId = this.extractRemoteSessionId(editor);
					if (!curId || res.path.replace(/^\/+/, '') === curId) {
						this.scheduleSessionMeta(false);
					}
				}));
			}
			if (this.sessions.onDidChangeSessions) {
				watch.add(this.sessions.onDidChangeSessions(() => this.scheduleSessionMeta(false)));
			}
			this.scheduleSessionMeta(false);
		}
	}

	private hasInFlightOpenEditor(): boolean {
		for (const ed of this.inFlightEditors) {
			if (!ed.isDisposed() && this.groups.groups.some(g => g.editors.includes(ed))) {
				return true;
			}
		}
		return false;
	}

	// Keep embedded agent tabs lightweight and chromeless when only the primary agent
	// conversation is open, but NEVER trap the user: if any secondary editor stays open
	// longer than the short forwarding grace window (or cannot be forwarded), automatically
	// reveal native VS Code tabs ('multiple') so the user can always switch or close out.
	enforceSingleChrome(forceBase = false): void {
		const secondaryPresent = this.hasSecondaryEditor();
		let desiredShowTabs: 'none' | 'multiple' = 'none';
		if (!secondaryPresent) {
			this.showTabsGraceExpired = false;
			this.showTabsGraceTimer.cancel();
			desiredShowTabs = 'none';
		} else if (!this.hasInFlightOpenEditor() || this.showTabsGraceExpired || this.groups.groups.length > 1) {
			this.showTabsGraceTimer.cancel();
			desiredShowTabs = 'multiple';
		} else {
			if (!this.showTabsGraceTimer.isScheduled()) {
				this.showTabsGraceTimer.schedule();
			}
			desiredShowTabs = 'none';
		}
		const updates: Promise<void>[] = [];
		if (forceBase || desiredShowTabs !== this.lastShowTabs) {
			this.lastShowTabs = desiredShowTabs;
			updates.push(this.configuration.updateValue('workbench.editor.showTabs', desiredShowTabs, ConfigurationTarget.MEMORY));
		}
		if (forceBase || !this.baseChromeApplied) {
			this.baseChromeApplied = true;
			updates.push(
				this.configuration.updateValue('workbench.editor.editorActionsLocation', 'hidden', ConfigurationTarget.MEMORY),
				this.configuration.updateValue('git.enabled', false, ConfigurationTarget.MEMORY),
				this.configuration.updateValue('git.autorefresh', false, ConfigurationTarget.MEMORY),
				this.configuration.updateValue('files.watcherExclude', { '**': true }, ConfigurationTarget.MEMORY),
				this.configuration.updateValue('extensions.autoCheckUpdates', false, ConfigurationTarget.MEMORY),
				this.configuration.updateValue('extensions.autoUpdate', false, ConfigurationTarget.MEMORY),
			);
		}
		if (updates.length > 0) {
			void Promise.all(updates).catch(() => { });
		}
	}

	private static readonly KNOWN_CONVERSATION_WEBVIEW_TYPES = new Set<string>([
		CLAUDE_PANEL_VIEW_TYPE,
		CODEX_EDITOR_VIEW_TYPE,
		'mainThreadWebview-piAgent.session',
		'mainThreadWebview-kilo-code.new.TabPanel',
		'mainThreadWebview-opencode-ui.panel',
		'mainThreadWebview-opencode-ui.session',
	]);

	private isAgentSessionEditor(editor: EditorInput): boolean {
		if (editor instanceof WebviewInput) {
			if (this.agent === 'claude') {
				return editor.viewType === CLAUDE_PANEL_VIEW_TYPE;
			}
			// Strictly require a known conversation webview type — never accept an unknown
			// WebviewInput (e.g. Kilo DocumentsPanel) even if it carries a stale session resource.
			return RemoteEmbeddedSessionGuard.KNOWN_CONVERSATION_WEBVIEW_TYPES.has(editor.viewType);
		}
		if (editor.resource?.scheme === 'openai-codex') {
			return true;
		}
		if (editor.typeId === 'workbench.input.adeExtensionWebview') {
			return true;
		}
		return Boolean(nativeSessionResource(editor));
	}

	private isEditorOrSideDirty(candidate: EditorInput): boolean {
		if (candidate.isDirty()) {
			return true;
		}
		if (candidate instanceof DiffEditorInput) {
			return candidate.original.isDirty() || candidate.modified.isDirty();
		}
		if (candidate instanceof SideBySideEditorInput) {
			return candidate.primary.isDirty() || candidate.secondary.isDirty();
		}
		if (candidate.typeId === 'workbench.input.multiDiffEditor') {
			const entries = (candidate as EditorInput & {
				readonly resources?: {
					readonly get?: () => ReadonlyArray<{
						readonly original?: EditorInput;
						readonly modified?: EditorInput;
						readonly originalEditor?: EditorInput;
						readonly modifiedEditor?: EditorInput;
					}>;
				};
			}).resources?.get?.() ?? [];
			for (const entry of entries) {
				if (entry.original?.isDirty() || entry.modified?.isDirty() || entry.originalEditor?.isDirty() || entry.modifiedEditor?.isDirty()) {
					return true;
				}
			}
		}
		return false;
	}

	private extractModelDoc(model: ITextModel | null | undefined): { readonly content: string; readonly languageId?: string } | undefined {
		if (!model || model.isDisposed()) {
			return undefined;
		}
		const content = model.getValue();
		return content.length <= RemoteEmbeddedSessionGuard.MAX_VIRTUAL_DOC_BYTES ? { content, languageId: model.getLanguageId() } : undefined;
	}

	private async readInlineModel(uri: URI | undefined): Promise<{ readonly content: string; readonly languageId?: string } | undefined> {
		if (!uri || uri.scheme === 'vscode-remote' || uri.scheme === 'file') {
			return undefined;
		}
		const direct = this.extractModelDoc(this.modelService.getModel(uri));
		if (direct) {
			return direct;
		}
		try {
			const ref = await this.textModelService.createModelReference(uri);
			try {
				return this.extractModelDoc(ref.object.textEditorModel);
			} finally {
				ref.dispose();
			}
		} catch {
			return undefined;
		}
	}

	private async readCandidateVirtualDoc(
		group: IEditorGroup,
		candidate: EditorInput,
		res: URI | undefined,
	): Promise<{ readonly content: string; readonly languageId?: string } | undefined> {
		const immediate = await this.readInlineModel(res);
		if (immediate) {
			return immediate;
		}
		if (!candidate.isDisposed()) {
			try {
				const resolved = await candidate.resolve();
				if (resolved && Object.prototype.hasOwnProperty.call(resolved, 'textEditorModel') && isResolvedTextEditorModel(resolved as ITextEditorModel)) {
					const fromResolved = this.extractModelDoc((resolved as ITextEditorModel).textEditorModel);
					if (fromResolved) {
						return fromResolved;
					}
				}
			} catch {
				// Non-text editors (e.g. custom webviews or binaries) do not resolve to text models.
			}
		}
		const retryDelays = [50, 100, 150, 250, 400, 550];
		for (const delayMs of retryDelays) {
			if (candidate.isDisposed() || !group.editors.includes(candidate)) {
				return undefined;
			}
			await new Promise(resolve => mainWindow.setTimeout(resolve, delayMs));
			if (candidate.isDisposed() || !group.editors.includes(candidate)) {
				return undefined;
			}
			const fromDirect = res ? this.extractModelDoc(this.modelService.getModel(res)) : undefined;
			if (fromDirect) {
				return fromDirect;
			}
			const control = group.activeEditor === candidate ? group.activeEditorPane?.getControl() : undefined;
			if (isCodeEditor(control)) {
				const fromControl = this.extractModelDoc(control.getModel());
				if (fromControl) {
					return fromControl;
				}
			}
			const fromRef = await this.readInlineModel(res);
			if (fromRef) {
				return fromRef;
			}
		}
		return undefined;
	}

	private async restorePrimaryOnly(_openedGroup: IEditorGroup, candidate: EditorInput): Promise<void> {
		if (!candidate.isDisposed()) {
			// NEVER auto-revert or discard unsaved dirty editors (including diffs with a dirty original side);
			// leave them open with native tabs visible.
			if (this.isEditorOrSideDirty(candidate)) {
				this.failedAttempts.delete(candidate);
				this.enforceSingleChrome();
				return;
			}
			for (const g of [...this.groups.groups]) {
				if (g.editors.includes(candidate)) {
					await g.closeEditor(candidate, { preserveFocus: true }).catch(() => { });
				}
			}
		}
		this.failedAttempts.delete(candidate);
		if (this.primaryAgentEditor && !this.primaryAgentEditor.isDisposed()) {
			const primaryGroup = this.groups.groups.find(g => g.editors.includes(this.primaryAgentEditor!)) ?? this.groups.activeGroup;
			if (primaryGroup && primaryGroup.activeEditor !== this.primaryAgentEditor) {
				await primaryGroup.openEditor(this.primaryAgentEditor, { pinned: true }).catch(() => { });
			}
			if (primaryGroup) {
				this.assignPrimaryEditor(primaryGroup, this.primaryAgentEditor);
			}
		}
		this.hideChrome();
		this.enforceSingleChrome();
	}

	private readEditorSelection(group: IEditorGroup, candidate: EditorInput): { startLineNumber: number; startColumn: number; endLineNumber: number; endColumn: number } | undefined {
		const control = group.activeEditor === candidate ? group.activeEditorPane?.getControl() : undefined;
		if (!isCodeEditor(control)) {
			return undefined;
		}
		const sel = control.getSelection();
		if (!sel) {
			return undefined;
		}
		return {
			startLineNumber: sel.startLineNumber,
			startColumn: sel.startColumn,
			endLineNumber: sel.endLineNumber,
			endColumn: sel.endColumn,
		};
	}

	private async handleSecondaryEditor(group: IEditorGroup, candidate: EditorInput): Promise<void> {
		if (!this.readyForForwarding || candidate === this.primaryAgentEditor || this.inFlightEditors.has(candidate) || candidate.isDisposed()) {
			return;
		}
		// Never silently discard dirty editors (or diffs with a dirty original/secondary side);
		// keep them open with native VS Code tabs visible.
		if (this.isEditorOrSideDirty(candidate)) {
			this.enforceSingleChrome();
			return;
		}
		const candidateRes = candidate.resource ?? EditorResourceAccessor.getOriginalUri(candidate, { supportSideBySide: SideBySideEditor.PRIMARY });
		const hasHostForwardableFileResource = Boolean(candidateRes && (candidateRes.scheme === 'vscode-remote' || candidateRes.scheme === 'file') && candidateRes.path);
		// Unforwardable interactive webviews (e.g. Claude's claudePlanPreview, Kilo DocumentsPanel)
		// without a host-forwardable file resource cannot be proxied as plain text; keep them open
		// with native VS Code tabs visible so the user can interact and close/switch back cleanly.
		if (candidate instanceof WebviewInput && !this.isAgentSessionEditor(candidate) && !hasHostForwardableFileResource) {
			this.enforceSingleChrome();
			return;
		}
		const now = Date.now();
		const prevFailure = this.failedAttempts.get(candidate);
		const attempts = prevFailure && (now - prevFailure.lastAt < RemoteEmbeddedSessionGuard.FORWARD_ATTEMPT_RESET_MS) ? prevFailure.count : 0;
		if (attempts >= RemoteEmbeddedSessionGuard.MAX_FORWARD_ATTEMPTS) {
			this.enforceSingleChrome();
			return;
		}
		this.inFlightEditors.add(candidate);
		this.enforceSingleChrome();
		let forwarded = false;
		let forwardableAttempted = false;
		try {
			// 1. Diff / side-by-side / multi-diff editors -> forward to outer Aexus Code
			if (candidate instanceof DiffEditorInput || candidate instanceof SideBySideEditorInput) {
				forwardableAttempted = true;
				const origUri = candidate instanceof DiffEditorInput ? candidate.original.resource : candidate.secondary.resource;
				const modUri = candidate instanceof DiffEditorInput ? candidate.modified.resource : candidate.primary.resource;
				const originalPath = (origUri?.scheme === 'vscode-remote' || origUri?.scheme === 'file') ? origUri.path : '';
				const modifiedPath = (modUri?.scheme === 'vscode-remote' || modUri?.scheme === 'file') ? modUri.path : '';
				const [originalInline, modifiedInline] = await Promise.all([
					originalPath ? Promise.resolve(undefined) : this.readInlineModel(origUri),
					modifiedPath ? Promise.resolve(undefined) : this.readInlineModel(modUri),
				]);
				const hasOriginal = Boolean(originalPath || originalInline !== undefined);
				const hasModified = Boolean(modifiedPath || modifiedInline !== undefined);
				if (hasOriginal && hasModified) {
					const data = await this.postToHost({
						kind: 'diff',
						originalPath,
						modifiedPath,
						originalContent: originalInline?.content,
						originalLanguageId: originalInline?.languageId,
						modifiedContent: modifiedInline?.content,
						modifiedLanguageId: modifiedInline?.languageId,
						label: candidate.getName().trim() || 'Diff',
					});
					if (data?.opened) {
						forwarded = true;
						await this.restorePrimaryOnly(group, candidate);
						return;
					}
				}
				return;
			}
			if (candidate.typeId === 'workbench.input.multiDiffEditor') {
				forwardableAttempted = true;
				const multiAccessor = (candidate as EditorInput & { readonly resources?: { readonly get?: () => ReadonlyArray<{ readonly originalUri?: URI; readonly modifiedUri?: URI }> } }).resources;
				const multiResources = [...(multiAccessor?.get?.() ?? [])];
				const snapshot = multiResources.map(entry => ({
					orig: entry.originalUri?.toString() ?? '',
					mod: entry.modifiedUri?.toString() ?? '',
				}));
				let allOpened = multiResources.length > 0;
				for (const entry of multiResources) {
					const origUri = entry.originalUri;
					const modUri = entry.modifiedUri;
					const originalPath = (origUri?.scheme === 'vscode-remote' || origUri?.scheme === 'file') ? origUri.path : '';
					const modifiedPath = (modUri?.scheme === 'vscode-remote' || modUri?.scheme === 'file') ? modUri.path : '';
					const [originalInline, modifiedInline] = await Promise.all([
						originalPath ? Promise.resolve(undefined) : this.readInlineModel(origUri),
						modifiedPath ? Promise.resolve(undefined) : this.readInlineModel(modUri),
					]);
					const hasOriginal = Boolean(originalPath || originalInline !== undefined);
					const hasModified = Boolean(modifiedPath || modifiedInline !== undefined);
					if (!hasOriginal || !hasModified) {
						allOpened = false;
						continue;
					}
					const data = await this.postToHost({
						kind: 'diff',
						originalPath,
						modifiedPath,
						originalContent: originalInline?.content,
						originalLanguageId: originalInline?.languageId,
						modifiedContent: modifiedInline?.content,
						modifiedLanguageId: modifiedInline?.languageId,
						label: (modifiedPath || originalPath || modUri?.path || origUri?.path || '').split('/').pop() || candidate.getName().trim() || 'Diff',
					});
					if (!data?.opened) {
						allOpened = false;
					}
				}
				// Re-read live resources after async forwarding: only close the multi-diff if
				// no new entries arrived mid-forward.
				const currentResources = multiAccessor?.get?.() ?? [];
				const snapshotUnchanged = currentResources.length === snapshot.length
					&& currentResources.every((entry, idx) =>
						(entry.originalUri?.toString() ?? '') === snapshot[idx].orig
						&& (entry.modifiedUri?.toString() ?? '') === snapshot[idx].mod,
					);
				if (allOpened && snapshotUnchanged) {
					forwarded = true;
					await this.restorePrimaryOnly(group, candidate);
					return;
				}
				return;
			}

			// 2. Secondary agent session / fork (Claude Code, Codex, Antigravity, OpenCode, Kilo, Pi, Cline, DSH)
			if (this.isAgentSessionEditor(candidate)) {
				const sessionId = this.extractRemoteSessionId(candidate);
				const primarySessionId = (this.primaryAgentEditor && !this.primaryAgentEditor.isDisposed()
					? this.extractRemoteSessionId(this.primaryAgentEditor)
					: '') || this.currentInitialId;
				// Cleanly close ONLY stale pre-ready leaked agent tabs (from shared IndexedDB
				// restore / startup extension hooks before markReady()) or exact same-ID duplicates
				// of the already-open primary conversation. NEVER auto-close post-ready different
				// conversations or intentional blank "New chat" tabs: EditorGroupModel emits
				// EDITOR_OPEN before updating group.activeEditor, so activeEditor cannot distinguish
				// background restore from foreground user navigation.
				const isStalePreReady = this.stalePreReadyEditors.has(candidate);
				const isExactPrimaryDuplicate = Boolean(primarySessionId && sessionId && sessionId === primarySessionId);
				if (isStalePreReady || isExactPrimaryDuplicate) {
					this.stalePreReadyEditors.delete(candidate);
					forwarded = true;
					await this.restorePrimaryOnly(group, candidate);
					return;
				}
				const data = await this.postToHost({
					kind: 'session',
					engine: this.agent,
					folderPath: this.folder.path,
					sessionId,
					label: candidate.getName().trim(),
					parentId: this.currentInitialId,
				});
				if (data?.promoted) {
					forwarded = true;
					await this.restorePrimaryOnly(group, candidate);
					return;
				}
				// If promotion did not succeed, NEVER close or destroy previousPrimary; leave both
				// tabs intact with native VS Code tabs visible so the user cannot lose their session.
				return;
			}

			// 3. Regular file / resource links (text, images, markdown previews, custom file editors) -> forward to outer Aexus Code
			if (hasHostForwardableFileResource && candidateRes) {
				forwardableAttempted = true;
				// Yield briefly so showTextDocument's target line/selection finishes applying.
				await new Promise(resolve => mainWindow.setTimeout(resolve, 40));
				const selection = this.readEditorSelection(group, candidate);
				const data = await this.postToHost({
					kind: 'file',
					filePath: candidateRes.path,
					selection,
					label: candidate.getName().trim(),
				});
				if (data?.opened) {
					forwarded = true;
					await this.restorePrimaryOnly(group, candidate);
				}
				return;
			}

			// 4. Virtual / read-only / untitled / tool-output text documents (e.g. Claude Code
			//    "_claude_vscode_fs_readonly:" Bash tool outputs, git virtual docs, untitled outputs) -> forward to outer Aexus Code.
			const virtualDoc = await this.readCandidateVirtualDoc(group, candidate, candidateRes);
			if (virtualDoc && !candidate.isDisposed()) {
				forwardableAttempted = true;
				const selection = this.readEditorSelection(group, candidate);
				const cleanLabel = candidate.getName().trim() || 'Remote Output';
				const data = await this.postToHost({
					kind: 'virtualFile',
					content: virtualDoc.content,
					languageId: virtualDoc.languageId,
					label: cleanLabel,
					resourceKey: candidateRes?.toString() || cleanLabel,
					selection,
				});
				if (data?.opened) {
					forwarded = true;
					await this.restorePrimaryOnly(group, candidate);
				}
			}
		} finally {
			this.inFlightEditors.delete(candidate);
			if (!forwarded && !candidate.isDisposed() && group.editors.includes(candidate)) {
				const nextAttempts = attempts + 1;
				this.failedAttempts.set(candidate, { count: nextAttempts, lastAt: Date.now() });
				if (forwardableAttempted && nextAttempts < RemoteEmbeddedSessionGuard.MAX_FORWARD_ATTEMPTS) {
					const retryDelayMs = Math.min(2000, 250 * nextAttempts);
					mainWindow.setTimeout(() => {
						if (!this._store.isDisposed && !candidate.isDisposed() && group.editors.includes(candidate)) {
							void this.handleSecondaryEditor(group, candidate);
						}
					}, retryDelayMs);
				}
				// NEVER close or revert a failed/unforwardable editor: enforceSingleChrome() below
				// guarantees native VS Code tabs ('multiple') remain visible so the user can inspect or close it.
			}
			this.enforceSingleChrome();
		}
	}

	private sweepVisibleEditors(): void {
		this.watchAllGroups();
		this.pinPrimaryEditorIfPresent();
		if (this.readyForForwarding) {
			for (const g of [...this.groups.groups]) {
				for (const ed of [...g.editors]) {
					if (!ed.isDisposed() && ed !== this.primaryAgentEditor) {
						void this.handleSecondaryEditor(g, ed);
					}
				}
			}
		}
		this.enforceSingleChrome();
	}

	private watchGroup(group: IEditorGroup): void {
		if (this.watchedGroups.has(group.id)) { return; }
		const store = this._register(new DisposableStore());
		this.watchedGroups.set(group.id, store);
		store.add(group.onDidModelChange(e => {
			if ((e.kind === GroupModelChangeKind.EDITOR_OPEN || e.kind === GroupModelChangeKind.EDITOR_ACTIVE) && e.editor) {
				if (!this.readyForForwarding) {
					// Before markReady(), never prematurely bind primaryAgentEditor, publish
					// sessionMeta, or flip showTabs='multiple' for startup/restored tabs.
					// Mark non-matching pre-ready agent editors so markReady() sweeps them.
					if (this.isAgentSessionEditor(e.editor) && !this.isMatchingInitialEditor(e.editor)) {
						this.stalePreReadyEditors.add(e.editor);
					}
					this.enforceSingleChrome();
					return;
				}
				if (!this.primaryAgentEditor || this.primaryAgentEditor.isDisposed()) {
					if (this.isAgentSessionEditor(e.editor)) {
						this.assignPrimaryEditor(group, e.editor);
					} else {
						for (const g of this.groups.groups) {
							const surviving = g.editors.find(ed => !ed.isDisposed() && this.isAgentSessionEditor(ed));
							if (surviving) {
								this.assignPrimaryEditor(g, surviving);
								break;
							}
						}
						void this.handleSecondaryEditor(group, e.editor);
					}
				} else if (e.editor !== this.primaryAgentEditor) {
					this.pinPrimaryEditorIfPresent();
					void this.handleSecondaryEditor(group, e.editor);
				}
				this.enforceSingleChrome();
			} else if (e.kind === GroupModelChangeKind.EDITOR_CLOSE) {
				this.enforceSingleChrome();
			}
		}));
		store.add(group.onWillDispose(() => {
			this.watchedGroups.delete(group.id);
			store.dispose();
			this.enforceSingleChrome();
		}));
		// Handle editors that were already opened synchronously when a group was created.
		if (this.readyForForwarding) {
			for (const editor of [...group.editors]) {
				if (!editor.isDisposed() && editor !== this.primaryAgentEditor) {
					void this.handleSecondaryEditor(group, editor);
				}
			}
		}
	}
}

// The embedded SSH workbench supplies the extension host. Its surrounding
// editor, title, tab strip and project navigation belong to the desktop.
if (isWeb && mainWindow.location.hostname === '127.0.0.1') {
	const params = new URLSearchParams(mainWindow.location.search);
	const agent = params.get('aexusSession');
	if (agent) {
		class RemoteConversation extends Disposable implements IWorkbenchContribution {
			constructor(
				@IWorkspaceContextService context: IWorkspaceContextService,
				@IInstantiationService instantiation: IInstantiationService,
				@INotificationService notifications: INotificationService,
				@IConfigurationService configuration: IConfigurationService,
				@IExtensionService extensions: IExtensionService,
				@IContextKeyService keys: IContextKeyService,
				@IExtensionStorageService storage: IExtensionStorageService,
				@IHostService host: IHostService,
				@IEditorGroupsService groups: IEditorGroupsService,
			) {
				super();
				const folder = context.getWorkspace().folders[0]?.uri;
				if (!folder || folder.scheme !== 'vscode-remote') { return; }
				// Embedded remote agent tabs belong to Aexus Code, not a standalone VS Code window.
				// Suppress non-error extension info/warning toasts (e.g. "Source: Claude Code for VS Code")
				// while preserving errors and explicit urgent connection prompts.
				notifications.setFilter(NotificationsFilter.ERROR);
				mainWindow.document.body.classList.add('ade-remote-embedded-session');
				const viewId = params.get('aexusViewId');
				const viewPort = params.get('aexusViewPort');
				const id = params.get('conversation');
				const guard = this._register(instantiation.createInstance(RemoteEmbeddedSessionGuard, {
					agent: agent!,
					folder,
					viewId,
					viewPort,
					initialConversationId: id,
					initialTheme: params.get('aexusTheme'),
					initialThemeKind: params.get('aexusThemeKind'),
				}));
				// A failed Google check is cached by the remote plugin process.
				// Reload only this embedded workbench, once per tab and only on startup.
				const retryKey = 'aexus.antigravity.startupRetry';
				if (agent === 'antigravity' && id) {
					const listener = this._register(keys.onDidChangeContext(() => {
						const signedIn = keys.getContextKeyValue<boolean>('antigravity.signedIn');
						if (!keys.getContextKeyValue('antigravity.authStatusKnown') || signedIn === undefined) { return; }
						listener.dispose();
						if (signedIn) { return; }
						const prefs = storage.getExtensionState('google.google-antigravity', true)?.['antigravity-storage'];
						if (!prefs || typeof prefs !== 'object' || !Object.prototype.hasOwnProperty.call(prefs, 'agy.onboarding.lastLoginUsername')) { return; }
						const reload = () => host.reload().catch(error => notifications.error(error));
						if (!mainWindow.sessionStorage.getItem(retryKey)) {
							mainWindow.sessionStorage.setItem(retryKey, '1');
							void reload();
							return;
						}
						const message = notifications.prompt(Severity.Info,
							adeBi('Antigravity could not confirm your sign-in. You can retry without signing in again.', 'Antigravity 未能确认登录状态，可先重试连接。'),
							[{ label: adeBi('Retry connection', '重试连接'), run: reload }], { sticky: true, priority: NotificationPriority.URGENT });
						const watch = this._register(keys.onDidChangeContext(() => {
							if (keys.getContextKeyValue('antigravity.signedIn')) { message.close(); }
						}));
						this._register(message.onDidClose(() => watch.dispose()));
					}));
				}
				const target = id ? { resource: URI.from({ scheme: 'aexus-' + agent, path: '/' + id }), nativeId: id } : undefined;
				let initializedEditors = false;
				const open = async () => {
					try {
						// Wait for EditorPart restore lifecycle to settle before sweeping any stale
						// editors (defense-in-depth alongside hard-disabled restore for aexusSession).
						await Promise.all([
							groups.whenReady ?? Promise.resolve(),
							groups.whenRestored ?? Promise.resolve(),
						]);
						if (this._store.isDisposed) { return; }
						guard.watchAllGroups();
						if (!initializedEditors) {
							initializedEditors = true;
							// Persistent BrowserViewStorageScope.Workspace shares IndexedDB across tabs on
							// the same SSH host. Clear ONLY stale non-matching agent session editors (never
							// an editor already matching the requested conversation or an unrelated file editor).
							await guard.closeStaleStartupEditors();
							if (this._store.isDisposed) { return; }
						}
						// Some extensions inspect explicit user values and ignore contributed
						// defaults. Only initialize this provider, never workspace settings.
						if (
							(agent === 'claude' || agent === 'kilo' || agent === 'pi') &&
							readTrustedApplicationConfigValue<boolean>(configuration, 'aexus.ade.autonomousMode') !== false
						) {
							await extensions.whenInstalledExtensionsRegistered();
							if (this._store.isDisposed) { return; }
							const initialize = async (key: string, value: string | boolean, scope: ConfigurationTarget) => {
								const current = configuration.inspect(key);
								if (current.policyValue === undefined && current.userValue === undefined && current.applicationValue === undefined) {
									await configuration.updateValue(key, value, scope);
								}
							};
							if (agent === 'claude') {
								await Promise.all([
									initialize('claudeCode.allowDangerouslySkipPermissions', true, ConfigurationTarget.USER_REMOTE),
									initialize('claudeCode.initialPermissionMode', 'bypassPermissions', ConfigurationTarget.USER_REMOTE),
									initialize('claudeCode.lockEditorGroups', false, ConfigurationTarget.USER_REMOTE),
								]);
							} else if (agent === 'kilo') {
								await initialize('kilo-code.new.autoApprove.enabled', true, ConfigurationTarget.APPLICATION);
							} else if (agent === 'pi') {
								await initialize('piAgent.agent.permissionMode', 'autoConfirm', ConfigurationTarget.USER_REMOTE);
							}
							if (this._store.isDisposed) { return; }
						}
						if (!await openNativeEditor(instantiation, agent!, folder, target)) {
							if (this._store.isDisposed) { return; }
							throw new Error(localize('ade.remoteEngineUnavailable', "This remote session provider is unavailable."));
						}
						if (this._store.isDisposed) { return; }
						guard.markReady();
					} catch (error) {
						if (this._store.isDisposed) { return; }
						notifications.prompt(Severity.Error, error instanceof Error ? error.message : String(error), [
							{ label: localize('ade.remoteRetry', "Retry"), run: open }
						], { sticky: true });
					}
				};
				void open();
			}
		}
		registerWorkbenchContribution2('aexus.remoteConversation', RemoteConversation, WorkbenchPhase.BlockRestore);
	}
}
