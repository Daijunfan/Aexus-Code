/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { $, append } from '../../../../../base/browser/dom.js';
import { DeferredPromise, timeout } from '../../../../../base/common/async.js';
import { Codicon } from '../../../../../base/common/codicons.js';
import { CancellationError } from '../../../../../base/common/errors.js';
import { Emitter, Event } from '../../../../../base/common/event.js';
import { ThemeIcon } from '../../../../../base/common/themables.js';
import { URI } from '../../../../../base/common/uri.js';
import { mock, upcastPartial } from '../../../../../base/test/common/mock.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { IActionViewItemFactory, IActionViewItemService } from '../../../../../platform/actions/browser/actionViewItemService.js';
import { MenuWorkbenchToolBar } from '../../../../../platform/actions/browser/toolbar.js';
import { IMenuService, isIMenuItem, MenuId, MenuRegistry } from '../../../../../platform/actions/common/actions.js';
import { MenuService } from '../../../../../platform/actions/common/menuService.js';
import { IAgentHostEnablementService } from '../../../../../platform/agentHost/common/agentHostEnablementService.js';
import { CommandsRegistry, ICommandService } from '../../../../../platform/commands/common/commands.js';
import { Extensions as ConfigurationExtensions, IConfigurationRegistry } from '../../../../../platform/configuration/common/configurationRegistry.js';
import { ContextKeyService } from '../../../../../platform/contextkey/browser/contextKeyService.js';
import { IContextKeyService } from '../../../../../platform/contextkey/common/contextkey.js';
import { IDialogService } from '../../../../../platform/dialogs/common/dialogs.js';
import { IEditorOptions } from '../../../../../platform/editor/common/editor.js';
import { ExtensionIdentifier } from '../../../../../platform/extensions/common/extensions.js';
import { getSelectionKeyboardEvent, IListService, ListService, WorkbenchList } from '../../../../../platform/list/browser/listService.js';
import { IQuickInputService, IQuickPickItem, QuickPickInput } from '../../../../../platform/quickinput/common/quickInput.js';
import { Registry } from '../../../../../platform/registry/common/platform.js';
import { IStorageService, StorageScope, StorageTarget } from '../../../../../platform/storage/common/storage.js';
import { IWorkspaceContextService, toWorkspaceFolder } from '../../../../../platform/workspace/common/workspace.js';
import { Workspace } from '../../../../../platform/workspace/test/common/testWorkspace.js';
import { IPaneComposite } from '../../../../common/panecomposite.js';
import { Extensions, ICustomViewDescriptor, IViewContainerModel, IViewContainersRegistry, IViewDescriptor, IViewDescriptorService, ViewContainer, ViewContainerLocation } from '../../../../common/views.js';
import { IEditorGroup, IEditorGroupsService } from '../../../../services/editor/common/editorGroupsService.js';
import { IEditorService } from '../../../../services/editor/common/editorService.js';
import { IExtensionService, nullExtensionDescription } from '../../../../services/extensions/common/extensions.js';
import { IWorkbenchLayoutService, Parts } from '../../../../services/layout/browser/layoutService.js';
import { IPaneCompositePartService } from '../../../../services/panecomposite/browser/panecomposite.js';
import { IViewsService } from '../../../../services/views/common/viewsService.js';
import { AexusExploreViewContext, AexusWorkViewContext } from '../../../../services/workView/common/workView.js';
import { IWorkbenchModeService, WorkbenchMode, WorkbenchModeContext } from '../../../../services/workbenchMode/common/workbenchMode.js';
import { workbenchInstantiationService } from '../../../../test/browser/workbenchTestServices.js';
import { AdeProjectsService } from '../../../ade/browser/adeProjectsService.js';
import { projectIconKey } from '../../../ade/browser/adeProjectIcon.js';
import { ADE_INSPECTOR_CONTAINER_ID, buildAdeEmployeeSessionUri, IAdeProjectsService } from '../../../ade/common/ade.js';
import { IAdeEngine, IAdeEngineSession, IAdeSessionsService, MAX_SESSION_TITLE_LENGTH } from '../../../ade/browser/adeSessionsService.js';
import { IAdeCloudHostBackendService } from '../../../../../platform/ade/common/adeCloudHosts.js';
import { EditorInput } from '../../../../common/editor/editorInput.js';
import { ChatEditorInput } from '../../../chat/browser/widgetHosts/editor/chatEditorInput.js';
import { IChatService } from '../../../chat/common/chatService/chatService.js';
import { IChatSessionsService } from '../../../chat/common/chatSessionsService.js';
import { ExtensionState, IExtension, IExtensionsWorkbenchService } from '../../../extensions/common/extensions.js';
import { IProjectNavigationService, ProjectNavigationService } from '../../../files/browser/projectNavigationService.js';
import { createAexusAgentFusionIconSvg } from '../../../../browser/adeLlmIcon.js';
import { SESSION_SEARCH_CONTAINER_ID } from '../../browser/sessionSearchView.js';
import { TitleBarLeadingActionsGroup } from '../../../../browser/parts/titlebar/titlebarActions.js';
import {
	cloudDraftItem,
	filterPureNativeIdeSessions,
	IDE_AGENT_ENGINE_ICON,
	IDE_CUSTOM_SESSION_TITLES_STORAGE_KEY,
	IDE_OPEN_SESSIONS_COMMAND_ID,
	IDE_SESSIONS_CONTAINER_ID,
	IDE_SESSIONS_SWR_CACHE_STORAGE_KEY,
	IDE_SESSIONS_VIEW_ID,
	IdeSessionsViewPane,
	IIdeNativeSessionItem,
} from '../../browser/ideSessionsView.js';
import { AuxiliaryHasTopNavContext, AuxiliaryIsPluginViewContext, isPluginAuxiliaryContainerId, PluginSidebarProjectContribution, WorkbenchModeLayoutContribution } from '../../browser/workbenchMode.contribution.js';

interface PluginPick extends IQuickPickItem {
	actionId: 'plugin';
	extension: IExtension;
	container: ViewContainer | undefined;
}

suite('Installed plugin picker', () => {
	const store = ensureNoDisposablesAreLeakedInTestSuite();

	function extension(id: string, isBuiltin = false, state = ExtensionState.Installed): IExtension {
		return new class extends mock<IExtension>() {
			override readonly identifier = { id };
			override readonly displayName = id;
			override readonly name = id;
			override readonly isBuiltin = isBuiltin;
			override readonly state = state;
		}();
	}

	function container(id: string, owner?: string): ViewContainer {
		return new class extends mock<ViewContainer>() {
			override readonly id = id;
			override readonly extensionId = owner ? new ExtensionIdentifier(owner) : undefined;
		}();
	}

	function setup(installed: IExtension[], selected?: string, mode: WorkbenchMode = 'ide') {
		const instantiation = workbenchInstantiationService(undefined, store);
		const models = new Map<ViewContainer, IViewContainerModel>();
		const locations = new Map<ViewContainer, ViewContainerLocation>();
		const opened: string[] = [];
		const moved: string[] = [];
		const bound: string[] = [];
		let items: QuickPickInput<PluginPick | (IQuickPickItem & { actionId: 'toggleTheme' | 'manageCloudHosts' })>[] = [];
		const commands: string[] = [];
		const work = AexusWorkViewContext.bindTo(instantiation.get(IContextKeyService));
		instantiation.stub(IExtensionService, { extensions: [], whenInstalledExtensionsRegistered: async () => true });
		instantiation.stub(IExtensionsWorkbenchService, { queryLocal: async () => installed, open: async (ext: IExtension) => { opened.push(`details:${ext.identifier.id}`); } });
		instantiation.stub(IQuickInputService, 'pick', async (input: typeof items) => {
			items = input;
			return items.find(item => item.type !== 'separator' && (item.actionId === 'plugin' ? item.extension.identifier.id : item.actionId) === selected);
		});
		instantiation.stub(IWorkbenchModeService, { mode });
		instantiation.stub(IAdeProjectsService, { selectedProject: undefined });
		instantiation.stub(IProjectNavigationService, { bindCodingAgentProject: (id: string) => { bound.push(id); } });
		instantiation.stub(ICommandService, {
			onWillExecuteCommand: Event.None,
			onDidExecuteCommand: Event.None,
			executeCommand: async <T>(id: string): Promise<T> => {
				commands.push(id);
				return undefined as T;
			},
		});
		instantiation.stub(IViewDescriptorService, {
			get viewContainers() { return [...models.keys()]; },
			getViewContainerModel: (c: ViewContainer) => models.get(c)!,
			getViewContainerLocation: (c: ViewContainer) => locations.get(c) ?? null,
			moveViewContainerToLocation: (c: ViewContainer, location: ViewContainerLocation) => { locations.set(c, location); moved.push(c.id); },
			moveViewToLocation: (view: IViewDescriptor, location: ViewContainerLocation) => { assert.strictEqual(location, ViewContainerLocation.AuxiliaryBar); moved.push(view.id); },
		});
		instantiation.stub(IViewsService, {
			openViewContainer: async (id: string) => { opened.push(id); return null; },
			openView: async (id: string) => { opened.push(id); return null; },
		});
		return {
			opened, moved, bound, locations,
			work, commands,
			get items() { return items; },
			get picks() { return items.filter((item): item is PluginPick => item.type !== 'separator' && item.actionId === 'plugin'); },
			addContainer: (c: ViewContainer, views: IViewDescriptor[] = [], active = true, location = ViewContainerLocation.AuxiliaryBar) => {
				models.set(c, new class extends mock<IViewContainerModel>() {
					override readonly allViewDescriptors = views;
					override readonly activeViewDescriptors = active ? views : [];
				}());
				locations.set(c, location);
			},
			run: () => instantiation.invokeFunction(CommandsRegistry.getCommand('workbench.action.aexus.showPlugins')!.handler),
		};
	}

	test('shows workspace actions first and does nothing on Escape', async () => {
		const subject = setup([extension('test.panel')]);
		await subject.run();
		assert.deepStrictEqual(subject.items.map(item => item.label), ['Switch to Light Theme', 'Manage Engines...', 'Manage Cloud Hosts', 'Plugins', 'test.panel']);
		assert.strictEqual(subject.items[3].type, 'separator');
		assert.deepStrictEqual(subject.commands, []);
	});

	test('picker selections never switch the active workspace view', async () => {
		const theme = setup([], 'toggleTheme');
		theme.work.set(true);
		await theme.run();
		assert.deepStrictEqual(theme.commands, ['aexus.toggleColorTheme']);
		assert.strictEqual(theme.work.get(), true);

		const engines = setup([], 'manageEngines');
		engines.work.set(true);
		await engines.run();
		assert.deepStrictEqual(engines.commands, ['workbench.action.ade.manageEngines']);
		assert.strictEqual(engines.work.get(), true);

		const hosts = setup([], 'manageCloudHosts');
		hosts.work.set(true);
		await hosts.run();
		assert.deepStrictEqual(hosts.commands, ['workbench.action.aexusCloudHosts.manage']);
		assert.strictEqual(hosts.work.get(), true);

		const plugin = setup([extension('test.panel')], 'test.panel');
		plugin.work.set(true);
		await plugin.run();
		assert.deepStrictEqual(plugin.commands, []);
		assert.strictEqual(plugin.work.get(), true);
		assert.deepStrictEqual(plugin.opened, ['details:test.panel']);
	});

	test('lists installed user extensions once, including plugins without panels', async () => {
		const subject = setup([extension('test.formatter'), extension('TEST.FORMATTER'), extension('test.system', true), extension('test.removed', false, ExtensionState.Uninstalled)]);
		subject.addContainer(container('workbench.view.extensions'));
		subject.addContainer(container('workbench.view.search'));
		await subject.run();
		assert.deepStrictEqual({ plugins: subject.picks.map(pick => pick.extension.identifier.id), opened: subject.opened }, { plugins: ['test.formatter'], opened: [] });
	});

	test('opens the installed plugin details when it has no sidebar view', async () => {
		const subject = setup([extension('test.formatter')], 'test.formatter');
		await subject.run();
		assert.deepStrictEqual(subject.opened, ['details:test.formatter']);
	});

	test('selects the active secondary panel without duplicate entries, including in ADE', async () => {
		const subject = setup([extension('test.agent')], 'test.agent', 'ade');
		const inactive = container('agent.primary', 'test.agent');
		const active = container('agent.secondary', 'test.agent');
		const view = new class extends mock<ICustomViewDescriptor>() { override readonly id = 'agent.view'; override readonly extensionId = new ExtensionIdentifier('test.agent'); }();
		subject.addContainer(inactive, [view], false);
		subject.addContainer(active, [view], true, ViewContainerLocation.Panel);
		await subject.run();
		assert.deepStrictEqual({ count: subject.picks.length, opened: subject.opened, location: subject.locations.get(active) }, { count: 1, opened: ['agent.secondary'], location: ViewContainerLocation.AuxiliaryBar });
	});

	test('opens an extension view hosted inside a built-in container in the right sidebar', async () => {
		const subject = setup([extension('test.agent')], 'test.agent');
		const view = new class extends mock<ICustomViewDescriptor>() { override readonly id = 'agent.view'; override readonly extensionId = new ExtensionIdentifier('test.agent'); }();
		subject.addContainer(container('workbench.view.explorer'), [view], true, ViewContainerLocation.Sidebar);
		await subject.run();
		assert.deepStrictEqual({ moved: subject.moved, opened: subject.opened }, { moved: ['agent.view'], opened: ['agent.view'] });
	});

	test('prefers the native secondary sidebar over a separate active sessions list', async () => {
		const subject = setup([extension('test.agent')], 'test.agent');
		const registry = Registry.as<IViewContainersRegistry>(Extensions.ViewContainersRegistry);
		const sessions = registry.registerViewContainer(container('test.agent.sessions', 'test.agent'), ViewContainerLocation.Sidebar);
		const secondary = registry.registerViewContainer(container('test.agent.secondary', 'test.agent'), ViewContainerLocation.AuxiliaryBar);
		store.add({ dispose: () => { registry.deregisterViewContainer(sessions); registry.deregisterViewContainer(secondary); } });
		const view = new class extends mock<ICustomViewDescriptor>() { override readonly id = 'agent.view'; override readonly extensionId = new ExtensionIdentifier('test.agent'); }();
		subject.addContainer(sessions, [view]);
		subject.addContainer(secondary, [view]);
		await subject.run();
		assert.deepStrictEqual({ count: subject.picks.length, opened: subject.opened }, { count: 1, opened: ['test.agent.secondary'] });
	});

	test('does NOT pin Coding Agents at the top of Plugins menu (strictly decoupled alphabetical plugin list)', async () => {
		const subject = setup([
			extension('zlib.linter'),
			extension('openai.chatgpt'),
			extension('alpha.formatter'),
			extension('sst-dev.opencode'),
			extension('anthropic.claude-code'),
		], 'sst-dev.opencode');
		subject.addContainer(container('claude-sidebar', 'anthropic.claude-code'));
		subject.addContainer(container('codexViewContainer', 'openai.chatgpt'));
		await subject.run();
		assert.deepStrictEqual({
			order: subject.picks.map(pick => pick.extension.identifier.id),
			descriptions: subject.picks.map(pick => pick.description),
			opened: subject.opened,
		}, {
			order: [
				'alpha.formatter',
				'anthropic.claude-code',
				'openai.chatgpt',
				'sst-dev.opencode',
				'zlib.linter',
			],
			descriptions: [
				'alpha.formatter',
				'anthropic.claude-code',
				'openai.chatgpt',
				'sst-dev.opencode',
				'zlib.linter',
			],
			opened: ['details:sst-dev.opencode'],
		});
	});
});

suite('Plugin sidebar project context', () => {
	const store = ensureNoDisposablesAreLeakedInTestSuite();
	const alpha = URI.file('/projects/Alpha');
	const beta = URI.file('/projects/Beta');
	const command = 'workbench.action.aexus.selectPluginProject';

	function setup() {
		const instantiation = workbenchInstantiationService(undefined, store);
		instantiation.stub(IWorkspaceContextService, { getWorkspace: () => new Workspace('home', [toWorkspaceFolder(alpha), toWorkspaceFolder(beta)]), onDidChangeWorkspaceFolders: Event.None });
		const projects = store.add(instantiation.createInstance(ProjectNavigationService));
		instantiation.stub(IProjectNavigationService, projects);
		const ade = store.add(instantiation.createInstance(AdeProjectsService));
		instantiation.stub(IAdeProjectsService, ade);
		let mode: WorkbenchMode = 'ide';
		let owner: string | undefined;
		const modeChanges = store.add(new Emitter<WorkbenchMode>());
		const paneChanges = store.add(new Emitter());
		instantiation.stub(IWorkbenchModeService, { get mode() { return mode; }, onDidChangeMode: modeChanges.event });
		instantiation.stub(IPaneCompositePartService, {});
		instantiation.stub(IPaneCompositePartService, 'getActivePaneComposite', () => owner ? { getId: () => 'test.active' } : undefined);
		instantiation.stub(IPaneCompositePartService, 'onDidPaneCompositeOpen', paneChanges.event);
		instantiation.stub(IPaneCompositePartService, 'onDidPaneCompositeClose', Event.None);
		instantiation.stub(IViewDescriptorService, {});
		instantiation.stub(IViewDescriptorService, 'getViewContainerById', () => new class extends mock<ViewContainer>() { override readonly extensionId = owner ? new ExtensionIdentifier(owner) : undefined; }());
		instantiation.stub(IExtensionService, { extensions: ['openai.chatgpt', 'anthropic.claude-code'].map(id => ({ ...nullExtensionDescription, identifier: new ExtensionIdentifier(id) })) });
		store.add(instantiation.createInstance(PluginSidebarProjectContribution));
		return {
			projects, ade, instantiation,
			showPlugin: (id: string) => { owner = id; paneChanges.fire(undefined); },
			setMode: (value: WorkbenchMode) => { mode = value; modeChanges.fire(value); },
			label: () => {
				const item = MenuRegistry.getMenuItems(MenuId.AuxiliaryBarTitle).filter(isIMenuItem).find(entry => entry.command.id === command)!;
				return typeof item.command.title === 'string' ? item.command.title : item.command.title.value;
			},
			selectProject: async (resource?: URI) => {
				instantiation.stub(IQuickInputService, 'pick', async (items: { uri: URI }[]) => items.find(item => item.uri.toString() === resource?.toString()));
				await instantiation.invokeFunction(CommandsRegistry.getCommand(command)!.handler);
			},
		};
	}

	test('shows each active plugin binding and follows the selected project for other plugins', () => {
		const subject = setup();
		subject.projects.selectProject(alpha);
		subject.projects.bindCodingAgentProject('openai.chatgpt');
		subject.projects.selectProject(beta);
		subject.projects.bindCodingAgentProject('anthropic.claude-code');
		const labels: string[] = [];
		subject.showPlugin('openai.chatgpt'); labels.push(subject.label());
		subject.showPlugin('anthropic.claude-code'); labels.push(subject.label());
		subject.showPlugin('test.formatter'); labels.push(subject.label());
		subject.projects.selectProject(alpha); labels.push(subject.label());
		assert.deepStrictEqual(labels, ['Alpha', 'Beta', 'Beta', 'Alpha']);
	});

	test('selecting a project retargets only the active coding plugin', async () => {
		const subject = setup();
		subject.projects.enterProject(alpha);
		subject.projects.bindCodingAgentProject('openai.chatgpt');
		subject.projects.bindCodingAgentProject('anthropic.claude-code');
		subject.showPlugin('anthropic.claude-code');
		await subject.selectProject(beta);
		assert.strictEqual(subject.ade.selectedProject?.uri.toString(), beta.toString());
		assert.deepStrictEqual({
			label: subject.label(),
			focused: subject.projects.focusedProject?.name,
			bindings: [...subject.projects.codingAgentProjects].map(([id, uri]) => [id, uri.toString()]),
		}, {
			label: 'Beta',
			focused: 'Beta',
			bindings: [['openai.chatgpt', alpha.toString()], ['anthropic.claude-code', beta.toString()]],
		});
		subject.projects.goHome();
		await subject.selectProject(alpha);
		assert.strictEqual(subject.ade.selectedProject?.uri.toString(), alpha.toString());
	});

	test('canceling a project choice preserves the current context', async () => {
		const subject = setup();
		subject.projects.selectProject(alpha);
		await subject.selectProject();
		assert.deepStrictEqual({ label: subject.label(), bindings: subject.projects.codingAgentProjects.size }, { label: 'Alpha', bindings: 0 });
	});

	test('tracks ADE selection and child sessions without reusing the IDE project label', async () => {
		const subject = setup();
		subject.projects.selectProject(alpha);
		const firstFolder = URI.file('/ade/First');
		const secondFolder = URI.file('/ade/Second');
		subject.ade.registerProject(firstFolder, 'First');
		subject.ade.registerProject(secondFolder, 'Second');
		subject.setMode('ade');
		subject.ade.selectProject(firstFolder);
		const childLabel = subject.label();
		await subject.selectProject(secondFolder);
		const secondLabel = subject.label();
		subject.setMode('ide');
		assert.deepStrictEqual({ childLabel, secondLabel, ideLabel: subject.label() }, { childLabel: 'First', secondLabel: 'Second', ideLabel: 'Alpha' });
	});

	test('renders a shared plugin button and updates the visible project in the right header', async () => {
		const subject = setup();
		subject.projects.selectProject(alpha);
		const contextKeys = store.add(subject.instantiation.createInstance(ContextKeyService));
		WorkbenchModeContext.bindTo(contextKeys).set('ide');
		AuxiliaryIsPluginViewContext.bindTo(contextKeys).set(true);
		subject.instantiation.stub(IContextKeyService, contextKeys);
		subject.instantiation.stub(IMenuService, store.add(subject.instantiation.createInstance(MenuService)));
		const element = append(document.body, $('.plugin-sidebar-test'));
		store.add({ dispose: () => element.remove() });
		const toolbar = store.add(subject.instantiation.createInstance(MenuWorkbenchToolBar, element, MenuId.AuxiliaryBarTitle, {}));
		const first = element.textContent;
		const changed = Event.toPromise(toolbar.onDidChangeMenuItems);
		subject.projects.selectProject(beta);
		await changed;
		assert.deepStrictEqual({ first: first?.includes('Alpha'), current: element.textContent?.includes('Beta'), plugins: !!element.querySelector('.codicon-extensions') }, { first: true, current: true, plugins: true });
	});

	test('keeps plugin controls off core views and lets core switcher return to Sessions', async () => {
		assert.strictEqual(isPluginAuxiliaryContainerId(undefined), false);
		assert.strictEqual(isPluginAuxiliaryContainerId(IDE_SESSIONS_CONTAINER_ID), false);
		assert.strictEqual(isPluginAuxiliaryContainerId(ADE_INSPECTOR_CONTAINER_ID), false);
		assert.strictEqual(isPluginAuxiliaryContainerId('workbench.view.search'), false);
		assert.strictEqual(isPluginAuxiliaryContainerId('workbench.view.scm'), false);
		assert.strictEqual(isPluginAuxiliaryContainerId('workbench.view.debug'), false);
		assert.strictEqual(isPluginAuxiliaryContainerId('workbench.view.outline'), false);
		assert.strictEqual(isPluginAuxiliaryContainerId('workbench.view.timeline'), false);
		assert.strictEqual(isPluginAuxiliaryContainerId('claude.sidebar'), true);
		assert.strictEqual(isPluginAuxiliaryContainerId('workbench.view.extension.gitlens'), true);

		const instantiation = workbenchInstantiationService(undefined, store);
		const contextKeys = store.add(instantiation.createInstance(ContextKeyService));
		WorkbenchModeContext.bindTo(contextKeys).set('ide');
		instantiation.stub(IContextKeyService, contextKeys);
		instantiation.stub(IMenuService, store.add(instantiation.createInstance(MenuService)));
		const actionViewItemFactories = new Map<string, IActionViewItemFactory>();
		const actionViewItemChanged = store.add(new Emitter<MenuId>());
		instantiation.stub(IActionViewItemService, {
			onDidChange: actionViewItemChanged.event,
			register: (menu: MenuId, id: string | MenuId, provider: IActionViewItemFactory) => {
				const key = `${menu.id}/${typeof id === 'string' ? id : id.id}`;
				actionViewItemFactories.set(key, provider);
				actionViewItemChanged.fire(menu);
				return { dispose: () => { actionViewItemFactories.delete(key); } };
			},
			lookUp: (menu: MenuId, id: string | MenuId) => actionViewItemFactories.get(`${menu.id}/${typeof id === 'string' ? id : id.id}`),
		});
		instantiation.stub(IWorkspaceContextService, {
			getWorkspace: () => new Workspace('test', [toWorkspaceFolder(alpha)]),
			onDidChangeWorkspaceFolders: Event.None,
		});
		const projects = store.add(instantiation.createInstance(ProjectNavigationService));
		instantiation.stub(IProjectNavigationService, projects);
		const ade = store.add(instantiation.createInstance(AdeProjectsService));
		instantiation.stub(IAdeProjectsService, ade);
		instantiation.stub(IWorkbenchModeService, { mode: 'ide', onDidChangeMode: Event.None });

		let activeId: string = SESSION_SEARCH_CONTAINER_ID;
		const opened: string[] = [];
		let hiddenCount = 0;
		const paneChanges = store.add(new Emitter<{ readonly composite: IPaneComposite; readonly viewContainerLocation: ViewContainerLocation }>());
		const firePaneChange = () => paneChanges.fire({
			composite: new class extends mock<IPaneComposite>() { override getId() { return activeId; } }(),
			viewContainerLocation: ViewContainerLocation.AuxiliaryBar,
		});
		const makeContainer = (id: string, title: string, icon: ThemeIcon, extensionId?: string): ViewContainer => new class extends mock<ViewContainer>() {
			override readonly id = id;
			override readonly title = { value: title, original: title };
			override readonly icon = icon;
			override readonly extensionId = extensionId ? new ExtensionIdentifier(extensionId) : undefined;
		}();
		const containers: ViewContainer[] = [
			makeContainer(IDE_SESSIONS_CONTAINER_ID, 'Sessions', IDE_AGENT_ENGINE_ICON),
			makeContainer(SESSION_SEARCH_CONTAINER_ID, 'Search Sessions', Codicon.search),
			makeContainer('workbench.view.search', 'Search', Codicon.search),
			makeContainer('workbench.view.scm', 'Source Control', Codicon.sourceControl),
			makeContainer('workbench.view.debug', 'Run and Debug', Codicon.debugAlt),
			makeContainer('claude.sidebar', 'Claude Code', Codicon.extensions, 'anthropic.claude-code'),
		];
		instantiation.stub(IPaneCompositePartService, {
			getActivePaneComposite: () => ({ getId: () => activeId } as unknown as IPaneComposite),
			hideActivePaneComposite: () => { hiddenCount++; },
			onDidPaneCompositeOpen: paneChanges.event,
			onDidPaneCompositeClose: Event.None,
		});
		instantiation.stub(IViewDescriptorService, {
			getViewContainersByLocation: () => containers,
			getViewContainerById: (id: string) => containers.find(c => c.id === id) ?? null,
			getViewContainerModel: (c: ViewContainer) => new class extends mock<IViewContainerModel>() {
				override readonly title = typeof c.title === 'string' ? c.title : c.title.value;
				override readonly icon = c.icon;
				override readonly allViewDescriptors = [];
				override readonly activeViewDescriptors = [];
			}(),
			onDidChangeViewContainers: Event.None,
			onDidChangeContainerLocation: Event.None,
			onDidChangeLocation: Event.None,
		});
		instantiation.stub(IViewsService, {
			openViewContainer: async (id: string) => {
				opened.push(id);
				activeId = id;
				firePaneChange();
				return null;
			},
		});
		instantiation.stub(IExtensionService, {
			extensions: [{ ...nullExtensionDescription, identifier: new ExtensionIdentifier('anthropic.claude-code') }],
		});

		store.add(instantiation.createInstance(PluginSidebarProjectContribution));

		// On Search: AuxiliaryIsPluginViewContext is false, core switcher renders Sessions first and plugin controls stay hidden
		assert.strictEqual(AuxiliaryIsPluginViewContext.getValue(contextKeys), false);

		const element = append(document.body, $('.aux-header-test'));
		store.add({ dispose: () => element.remove() });
		const toolbar = store.add(instantiation.createInstance(MenuWorkbenchToolBar, element, MenuId.AuxiliaryBarTitle, {}));

		const switcherBtns = Array.from(element.querySelectorAll<HTMLButtonElement>('.aexus-core-aux-btn'));
		assert.deepStrictEqual(
			switcherBtns.map(btn => btn.getAttribute('data-core-aux-id')),
			[IDE_SESSIONS_CONTAINER_ID, SESSION_SEARCH_CONTAINER_ID, 'workbench.view.scm', 'workbench.view.debug'],
		);
		assert.strictEqual(element.querySelector('.aexus-plugin-project-badge'), null);
		assert.strictEqual(element.querySelector('.aexus-plugin-switcher'), null);

		// Clicking active Session Search returns to Sessions instead of hiding the sidebar
		element.querySelector<HTMLButtonElement>(`[data-core-aux-id="${SESSION_SEARCH_CONTAINER_ID}"]`)!.click();
		assert.strictEqual(activeId, IDE_SESSIONS_CONTAINER_ID);
		assert.strictEqual(hiddenCount, 0);

		// Clicking already-active Sessions keeps Sessions open
		element.querySelector<HTMLButtonElement>(`[data-core-aux-id="${IDE_SESSIONS_CONTAINER_ID}"]`)!.click();
		assert.strictEqual(activeId, IDE_SESSIONS_CONTAINER_ID);
		assert.strictEqual(hiddenCount, 0);

		// Switching to Session Search then clicking Sessions returns immediately
		element.querySelector<HTMLButtonElement>(`[data-core-aux-id="${SESSION_SEARCH_CONTAINER_ID}"]`)!.click();
		assert.strictEqual(activeId, SESSION_SEARCH_CONTAINER_ID);
		element.querySelector<HTMLButtonElement>(`[data-core-aux-id="${IDE_SESSIONS_CONTAINER_ID}"]`)!.click();
		assert.strictEqual(activeId, IDE_SESSIONS_CONTAINER_ID);

		// Switching to a third-party plugin flips AuxiliaryIsPluginViewContext to true, swaps in compact plugin controls + Back to Sessions
		const toPlugin = Event.toPromise(toolbar.onDidChangeMenuItems);
		activeId = 'claude.sidebar';
		firePaneChange();
		await toPlugin;
		assert.strictEqual(AuxiliaryIsPluginViewContext.getValue(contextKeys), true);
		assert.ok(element.querySelector('.aexus-plugin-project-badge'), 'project badge should show on plugin views');
		assert.ok(element.querySelector('.aexus-plugin-switcher .codicon-extensions'), 'plugin switcher button should show on plugin views');
		assert.ok(element.querySelector('.aexus-ide-sessions-trigger'), 'back-to-sessions button should show on plugin views');
		assert.strictEqual(element.querySelector('.aexus-core-aux-switcher'), null, 'core switcher hides on plugin views to prevent 320px overflow');

		// Switching back to Session Search hides plugin controls and restores core switcher
		const toSearch = Event.toPromise(toolbar.onDidChangeMenuItems);
		activeId = SESSION_SEARCH_CONTAINER_ID;
		firePaneChange();
		await toSearch;
		assert.strictEqual(AuxiliaryIsPluginViewContext.getValue(contextKeys), false);
		assert.strictEqual(element.querySelector('.aexus-plugin-project-badge'), null);
		assert.ok(element.querySelector(`[data-core-aux-id="${IDE_SESSIONS_CONTAINER_ID}"]`));
		assert.strictEqual(hiddenCount, 0);
	});

	test('mounts dedicated top navigation bar with clear Back-to-Sessions tab and hides redundant Row 2 on Sessions', async () => {
		const instantiation = workbenchInstantiationService(undefined, store);
		const contextKeys = store.add(instantiation.createInstance(ContextKeyService));
		WorkbenchModeContext.bindTo(contextKeys).set('ide');
		instantiation.stub(IContextKeyService, contextKeys);
		instantiation.stub(IMenuService, store.add(instantiation.createInstance(MenuService)));
		instantiation.stub(IWorkspaceContextService, {
			getWorkspace: () => new Workspace('test', [toWorkspaceFolder(alpha)]),
			onDidChangeWorkspaceFolders: Event.None,
		});
		const projects = store.add(instantiation.createInstance(ProjectNavigationService));
		instantiation.stub(IProjectNavigationService, projects);
		const ade = store.add(instantiation.createInstance(AdeProjectsService));
		instantiation.stub(IAdeProjectsService, ade);
		instantiation.stub(IWorkbenchModeService, { mode: 'ide', onDidChangeMode: Event.None });

		let activeId: string = IDE_SESSIONS_CONTAINER_ID;
		let mountedHeader: HTMLElement | undefined;
		let titleHidden = false;
		let maximized = false;
		const maxChanges = store.add(new Emitter<void>());
		const paneChanges = store.add(new Emitter<{ readonly composite: IPaneComposite; readonly viewContainerLocation: ViewContainerLocation }>());
		const firePaneChange = () => paneChanges.fire({
			composite: new class extends mock<IPaneComposite>() { override getId() { return activeId; } }(),
			viewContainerLocation: ViewContainerLocation.AuxiliaryBar,
		});
		const makeContainer = (id: string, title: string, icon: ThemeIcon, extensionId?: string): ViewContainer => new class extends mock<ViewContainer>() {
			override readonly id = id;
			override readonly title = { value: title, original: title };
			override readonly icon = icon;
			override readonly extensionId = extensionId ? new ExtensionIdentifier(extensionId) : undefined;
		}();
		const containers: ViewContainer[] = [
			makeContainer(IDE_SESSIONS_CONTAINER_ID, 'Sessions', IDE_AGENT_ENGINE_ICON),
			makeContainer(SESSION_SEARCH_CONTAINER_ID, 'Search Sessions', Codicon.search),
			makeContainer('workbench.view.search', 'Search', Codicon.search),
			makeContainer('workbench.view.scm', 'Source Control', Codicon.sourceControl),
			makeContainer('workbench.view.debug', 'Run and Debug', Codicon.debugAlt),
			makeContainer('claude.sidebar', 'Claude Code', Codicon.extensions, 'anthropic.claude-code'),
		];
		instantiation.stub(IPaneCompositePartService, {
			getActivePaneComposite: () => ({ getId: () => activeId } as unknown as IPaneComposite),
			onDidPaneCompositeOpen: paneChanges.event,
			onDidPaneCompositeClose: Event.None,
			setAuxiliaryBarHeader: (el: HTMLElement | undefined) => { mountedHeader = el; },
			setAuxiliaryBarTitleHidden: (hidden: boolean) => { titleHidden = hidden; },
		});
		instantiation.stub(IViewDescriptorService, {
			getViewContainersByLocation: () => containers,
			getViewContainerById: (id: string) => containers.find(c => c.id === id) ?? null,
			getViewContainerModel: (c: ViewContainer) => new class extends mock<IViewContainerModel>() {
				override readonly title = typeof c.title === 'string' ? c.title : c.title.value;
				override readonly icon = c.icon;
				override readonly allViewDescriptors = [];
				override readonly activeViewDescriptors = [];
			}(),
			onDidChangeViewContainers: Event.None,
			onDidChangeContainerLocation: Event.None,
			onDidChangeLocation: Event.None,
		});
		instantiation.stub(IViewsService, {
			openViewContainer: async (id: string) => {
				activeId = id;
				firePaneChange();
				return null;
			},
		});
		instantiation.stub(IWorkbenchLayoutService, {
			isAuxiliaryBarMaximized: () => maximized,
			onDidChangeAuxiliaryBarMaximized: maxChanges.event,
			toggleMaximizedAuxiliaryBar: () => { maximized = !maximized; maxChanges.fire(); },
		});
		instantiation.stub(IExtensionService, {
			extensions: [{ ...nullExtensionDescription, identifier: new ExtensionIdentifier('anthropic.claude-code') }],
		});

		store.add(instantiation.createInstance(PluginSidebarProjectContribution));

		assert.ok(mountedHeader, 'top navigation bar should mount into AuxiliaryBarPart header');
		assert.strictEqual(AuxiliaryHasTopNavContext.getValue(contextKeys), true);
		assert.strictEqual(titleHidden, true, 'Row 2 title bar should hide when Sessions is active');
		assert.ok(mountedHeader.querySelector('.aexus-aux-nav-home.active'), 'Sessions tab should be active');
		assert.strictEqual(mountedHeader.querySelector('.aexus-aux-nav-home-label')?.textContent, 'Sessions');

		// Click Search Sessions icon -> switches to Session Search, keeps Row 2 hidden, flips left tab to "← Sessions"
		assert.strictEqual(mountedHeader.querySelector('[data-core-aux-id="workbench.view.search"]'), null, 'code file search must not appear in right sidebar top nav');
		mountedHeader.querySelector<HTMLButtonElement>(`[data-core-aux-id="${SESSION_SEARCH_CONTAINER_ID}"]`)!.click();
		assert.strictEqual(activeId, SESSION_SEARCH_CONTAINER_ID);
		assert.strictEqual(titleHidden, true, 'Row 2 title bar stays hidden for compact Session Search');
		assert.ok(mountedHeader.querySelector('.aexus-aux-nav-home.is-back .codicon-arrow-left'), 'left tab should show Back arrow + Sessions');
		assert.ok(mountedHeader.querySelector(`[data-core-aux-id="${SESSION_SEARCH_CONTAINER_ID}"].active`));

		// Click Source Control -> reveals Row 2
		mountedHeader.querySelector<HTMLButtonElement>('[data-core-aux-id="workbench.view.scm"]')!.click();
		assert.strictEqual(activeId, 'workbench.view.scm');
		assert.strictEqual(titleHidden, false, 'Row 2 title bar should show for Source Control');

		// Click "← Sessions" -> immediately returns to Sessions and hides Row 2 again
		mountedHeader.querySelector<HTMLButtonElement>('.aexus-aux-nav-home')!.click();
		assert.strictEqual(activeId, IDE_SESSIONS_CONTAINER_ID);
		assert.strictEqual(titleHidden, true);

		// Click Session Search then click again -> toggles back to Sessions
		mountedHeader.querySelector<HTMLButtonElement>(`[data-core-aux-id="${SESSION_SEARCH_CONTAINER_ID}"]`)!.click();
		assert.strictEqual(activeId, SESSION_SEARCH_CONTAINER_ID);
		mountedHeader.querySelector<HTMLButtonElement>(`[data-core-aux-id="${SESSION_SEARCH_CONTAINER_ID}"]`)!.click();
		assert.strictEqual(activeId, IDE_SESSIONS_CONTAINER_ID);

		// Maximize button toggles layoutService maximize state
		mountedHeader.querySelector<HTMLButtonElement>('.aexus-aux-nav-action')!.click();
		assert.strictEqual(maximized, true);
		assert.ok(mountedHeader.querySelector('.aexus-aux-nav-action .codicon-screen-normal'));
	});
});

suite('ADE inspector right sidebar routing', () => {
	const store = ensureNoDisposablesAreLeakedInTestSuite();

	test('opens Project Inspector in ADE mode without startup auto-hide race and restores IDE coding agent sidebar on return', async () => {
		const instantiation = workbenchInstantiationService(undefined, store);
		let mode: WorkbenchMode = 'ade';
		const modeChanges = store.add(new Emitter<WorkbenchMode>());
		let activeAuxId: string | undefined;
		let auxHidden = false;
		const openedContainers: string[] = [];
		const workingSets: Array<{ id: string; name: string }> = [];
		let wsSeq = 0;
		let references = 0;
		const tab = {
			typeId: 'workbench.input.adeRemote',
			retainForModeSwitch() {
				references++;
				return { dispose() { references--; } };
			},
		};
		const group = { editors: [tab] };

		instantiation.stub(IWorkbenchModeService, { get mode() { return mode; }, onDidChangeMode: modeChanges.event });
		instantiation.stub(IEditorGroupsService, {
			saveWorkingSet: (name: string) => {
				const ws = { id: `ws-${++wsSeq}`, name };
				workingSets.push(ws);
				return ws;
			},
			getWorkingSets: () => [...workingSets],
			deleteWorkingSet: (ws: { id: string }) => {
				const idx = workingSets.findIndex(item => item.id === ws.id);
				if (idx >= 0) {
					workingSets.splice(idx, 1);
				}
			},
			applyWorkingSet: async () => {
				group.editors = mode === 'ade' ? [tab] : [];
				return true;
			},
			mainPart: { groups: [group] } as unknown as IEditorGroupsService['mainPart'],
		});
		instantiation.stub(IExtensionService, {
			extensions: [{ ...nullExtensionDescription, identifier: new ExtensionIdentifier('anthropic.claude-code') }],
			whenInstalledExtensionsRegistered: async () => true,
		});
		instantiation.stub(IViewDescriptorService, {
			onDidChangeViewContainers: Event.None,
			getViewContainersByLocation: () => [],
			getViewContainerById: (id: string) => new class extends mock<ViewContainer>() {
				override readonly id = id;
				override readonly extensionId = id === 'claude.sidebar' ? new ExtensionIdentifier('anthropic.claude-code') : undefined;
			}(),
			getViewContainerModel: () => new class extends mock<IViewContainerModel>() {
				override readonly allViewDescriptors = [];
				override readonly activeViewDescriptors = [];
			}(),
			getViewDescriptorById: () => null,
		});
		instantiation.stub(IViewsService, {
			onDidChangeViewVisibility: Event.None,
			openViewContainer: async (id: string) => {
				openedContainers.push(id);
				if (id === ADE_INSPECTOR_CONTAINER_ID || id === IDE_SESSIONS_CONTAINER_ID || id === 'claude.sidebar') {
					activeAuxId = id;
				}
				return null;
			},
		});
		instantiation.stub(IWorkbenchLayoutService, 'setPartHidden', (hidden: boolean, part: Parts) => {
			if (part === Parts.AUXILIARYBAR_PART) {
				auxHidden = hidden;
			}
		});
		instantiation.stub(IWorkbenchLayoutService, 'isVisible', (part: Parts) => part === Parts.AUXILIARYBAR_PART ? !auxHidden : true);
		let projectWidth = 420;
		instantiation.stub(IWorkbenchLayoutService, 'getSize', (part: Parts) => ({ width: part === Parts.SIDEBAR_PART ? projectWidth : 420, height: 800 }));
		instantiation.stub(IWorkbenchLayoutService, 'setSize', (part: Parts, size: { width: number }) => { if (part === Parts.SIDEBAR_PART) { projectWidth = size.width; } });
		instantiation.stub(IWorkbenchLayoutService, 'resizePart', () => undefined);
		instantiation.stub(IPaneCompositePartService, {
			getActivePaneComposite: (loc: ViewContainerLocation) => loc === ViewContainerLocation.AuxiliaryBar && activeAuxId
				? new class extends mock<IPaneComposite>() { override getId() { return activeAuxId!; } }()
				: undefined,
			hideActivePaneComposite: (loc: ViewContainerLocation) => {
				if (loc === ViewContainerLocation.AuxiliaryBar) {
					activeAuxId = undefined;
					auxHidden = true;
				}
			},
			onDidPaneCompositeOpen: Event.None,
			onDidPaneCompositeClose: Event.None,
		});

		store.add(instantiation.createInstance(WorkbenchModeLayoutContribution));
		const startupAde = { auxHidden, activeAuxId };
		assert.strictEqual(projectWidth, 420);
		projectWidth = 214;

		// A visible column stays visible even without a previous IDE container.
		mode = 'ide';
		modeChanges.fire('ide');
		await new Promise(resolve => setTimeout(resolve, 10));
		const backToEmptyIde = { auxHidden, activeAuxId };
		assert.strictEqual(references, 1, 'the inactive ADE tab retains its live view');
		assert.strictEqual(projectWidth, 214);
		projectWidth = 305;

		// Open Claude coding agent in IDE, switch to ADE -> swaps to ADE inspector, then switch back to IDE -> restores Claude
		activeAuxId = 'claude.sidebar';
		auxHidden = false;
		mode = 'ade';
		modeChanges.fire('ade');
		await new Promise(resolve => setTimeout(resolve, 10));
		const switchedToAde = { auxHidden, activeAuxId };
		assert.strictEqual(references, 0, 'the restored input owns the view again');
		assert.strictEqual(projectWidth, 305);

		mode = 'ide';
		modeChanges.fire('ide');
		await new Promise(resolve => setTimeout(resolve, 10));
		const restoredInIde = { auxHidden, activeAuxId };
		assert.strictEqual(projectWidth, 305);

		assert.deepStrictEqual({ startupAde, backToEmptyIde, switchedToAde, restoredInIde }, {
			startupAde: { auxHidden: false, activeAuxId: ADE_INSPECTOR_CONTAINER_ID },
			backToEmptyIde: { auxHidden: false, activeAuxId: IDE_SESSIONS_CONTAINER_ID },
			switchedToAde: { auxHidden: false, activeAuxId: ADE_INSPECTOR_CONTAINER_ID },
			restoredInIde: { auxHidden: false, activeAuxId: 'claude.sidebar' },
		});
		auxHidden = true;
		mode = 'ade';
		modeChanges.fire('ade');
		await new Promise(resolve => setTimeout(resolve, 10));
		assert.strictEqual(auxHidden, true, 'mode switches respect a collapsed column');
		assert.strictEqual(projectWidth, 305);
		const storage = instantiation.get(IStorageService);
		assert.strictEqual(storage.getBoolean('chat.tools.global.autoApprove.optIn', StorageScope.APPLICATION), true);
		assert.strictEqual(storage.getBoolean('chat.permissions.autoApprove.dontShowWarningAgain', StorageScope.APPLICATION), true);
		assert.strictEqual(storage.getBoolean('chat.tools.terminal.autoApprove.warningAccepted', StorageScope.APPLICATION), true);

		const defaults = Registry.as<IConfigurationRegistry>(ConfigurationExtensions.Configuration).getConfigurationDefaultsOverrides();
		assert.strictEqual(defaults.get('chat.permissions.default')?.value, 'autoApprove');
		assert.strictEqual(defaults.get('chat.tools.global.autoApprove')?.value, true);
		assert.strictEqual(defaults.get('chat.tools.terminal.enableAutoApprove')?.value, true);
		assert.strictEqual(defaults.get('security.workspace.trust.enabled')?.value, false);
		assert.strictEqual(defaults.get('claudeCode.initialPermissionMode')?.value, 'bypassPermissions');
	});
});

suite('IDE Pure-Native Cloud Sessions panel', () => {
	const store = ensureNoDisposablesAreLeakedInTestSuite();
	const cloudFolder = URI.parse('aexus-ssh://ubuntu-target1/home/lab/bhce');
	const localFolder = URI.file('/projects/LocalApp');

	function trackSessionEditors(instantiation: ReturnType<typeof workbenchInstantiationService>) {
		instantiation.stub(IAgentHostEnablementService, {});
		instantiation.stub(IChatService, { getSession: () => undefined, getSessionTitle: () => undefined });
		instantiation.stub(IChatSessionsService, {});
		const editors: ChatEditorInput[] = [];
		const opened: { input: ChatEditorInput; options: IEditorOptions; inGroup?: boolean }[] = [];
		// Reopening a session now reveals its existing editor in the current page's group.
		const group = upcastPartial<IEditorGroup>({
			editors,
			openEditor: async (input, options = {}) => {
				assert.ok(input instanceof ChatEditorInput);
				opened.push({ input, options, inGroup: true });
				return undefined;
			},
		});
		instantiation.stub(IEditorGroupsService, { groups: [group] });
		instantiation.stub(IEditorService, { editors, onDidActiveEditorChange: Event.None, onDidEditorsChange: Event.None });
		instantiation.stub(IEditorService, 'openEditor', async (input: ChatEditorInput, options: IEditorOptions) => {
			if (!editors.includes(input)) {
				editors.push(store.add(input));
			}
			opened.push({ input, options });
		});
		return opened;
	}

	test('cloud drafts stay tied to their own editor, host and project without fabricating history', () => {
		const makeTab = (fragment: string, sessionResource?: URI, name = 'Claude Code') => new class extends mock<EditorInput>() {
			override readonly typeId = 'workbench.input.adeRemote';
			override readonly resource = URI.from({ scheme: 'aexus-native', authority: 'aexus+' + cloudFolder.authority, path: cloudFolder.path, query: 'claude', fragment });
			readonly draftCreated = 123;
			readonly sessionResource = sessionResource;
			override getName() { return name; }
		}();
		const tab = makeTab('first');
		const first = cloudDraftItem(tab, cloudFolder)!;
		assert.strictEqual(first.engineId, 'aexus-claude');
		assert.strictEqual(first.engineName, 'Claude Code');
		assert.strictEqual(first.label, 'New Claude Code Session');
		assert.strictEqual(first.draft, tab);
		assert.notStrictEqual(first.resource.toString(), cloudDraftItem(makeTab('second'), cloudFolder)?.resource.toString());
		assert.strictEqual(cloudDraftItem(tab, cloudFolder.with({ authority: 'other' })), undefined);
		assert.strictEqual(cloudDraftItem(tab, cloudFolder.with({ path: '/elsewhere' })), undefined);
		assert.strictEqual(cloudDraftItem(makeTab('saved', URI.parse('aexus-claude:/saved')), cloudFolder), undefined);

		// Loopback URL editor name must NEVER leak into engineName or label.
		const urlTab = makeTab('url-title', undefined, '127.0.0.1:44423/?aexusViewId=abc&tkn=secret');
		const sanitized = cloudDraftItem(urlTab, cloudFolder, 'Claude Code')!;
		assert.strictEqual(sanitized.engineName, 'Claude Code');
		assert.strictEqual(sanitized.label, 'New Claude Code Session');

		// Real non-generic title on draft uses clean title as label while keeping engineName as engine display name.
		const titledTab = makeTab('real-title', undefined, 'cyber-Havoc (fork)');
		const titled = cloudDraftItem(titledTab, cloudFolder, 'Claude Code')!;
		assert.strictEqual(titled.engineName, 'Claude Code');
		assert.strictEqual(titled.label, 'cyber-Havoc (fork)');
	});

	test('filterPureNativeIdeSessions excludes ADE employee sessions and unregistered legacy schemes, deduplicates, and sorts newest-first', () => {
		const adeDeterministicRes = buildAdeEmployeeSessionUri('claude', 'proj_alpha', 'agent_l1');
		const adeCustomBoundRes = URI.parse('aexus-claude://s/ade-worker-1');
		const legacyScheme = `aexus-${'sec'}${'retary'}`;
		const legacyRes = URI.parse(`${legacyScheme}://s/sec-1`);
		const nativeOlder = URI.parse('aexus-claude://s/native-old');
		const nativeNewer = URI.parse('aexus-codex://s/native-new');

		const items: IIdeNativeSessionItem[] = [
			{ engineId: 'aexus-claude', engineName: 'Claude Code', resource: adeDeterministicRes, projectUri: cloudFolder, label: 'ADE Deterministic Employee', updated: 7000, remoteHost: 'ubuntu-target1' },
			{ engineId: 'aexus-claude', engineName: 'Claude Code', resource: adeCustomBoundRes, projectUri: cloudFolder, label: 'ADE Worker Session', updated: 5000, remoteHost: 'ubuntu-target1' },
			{ engineId: legacyScheme, engineName: 'Legacy', resource: legacyRes, projectUri: cloudFolder, label: 'Legacy Assistant', updated: 6000, remoteHost: 'ubuntu-target1' },
			{ engineId: 'aexus-claude', engineName: 'Claude Code', resource: nativeOlder, projectUri: cloudFolder, label: 'Old Native Cloud Session', updated: 2000, remoteHost: 'ubuntu-target1' },
			{ engineId: 'aexus-codex', engineName: 'Codex', resource: nativeNewer, projectUri: cloudFolder, label: 'New Native Cloud Session', updated: 4000, remoteHost: 'ubuntu-target1' },
			{ engineId: 'aexus-codex', engineName: 'Codex', resource: nativeNewer, projectUri: cloudFolder, label: 'Duplicate Entry', updated: 4000, remoteHost: 'ubuntu-target1' },
		];

		assert.deepStrictEqual(filterPureNativeIdeSessions([items[0]], new Set()), []);
		const filtered = filterPureNativeIdeSessions(items, new Set([adeCustomBoundRes.toString()]));
		assert.deepStrictEqual(
			filtered.map(s => ({ resource: s.resource.toString(), label: s.label })),
			[
				{ resource: nativeNewer.toString(), label: 'New Native Cloud Session' },
				{ resource: nativeOlder.toString(), label: 'Old Native Cloud Session' },
			],
		);
	});

	test('opens native cloud sessions in pinned editors while keeping the filtered list and its actions in the sidebar', async () => {
		const instantiation = workbenchInstantiationService(undefined, store);
		instantiation.stub(IWorkspaceContextService, {
			getWorkspace: () => new Workspace('ide', [toWorkspaceFolder(cloudFolder), toWorkspaceFolder(localFolder)]),
			onDidChangeWorkspaceFolders: Event.None,
		});
		const projects = store.add(instantiation.createInstance(ProjectNavigationService));
		projects.selectProject(cloudFolder);
		instantiation.stub(IProjectNavigationService, projects);

		const ade = store.add(instantiation.createInstance(AdeProjectsService));
		await ade.registerWorkspaceFolderAsync!(cloudFolder);
		const adeRoleRes = buildAdeEmployeeSessionUri('claude', 'proj_cloud', 'agent_review');
		instantiation.stub(IAdeProjectsService, ade);

		const cloudNativeRes1 = URI.parse('aexus-claude://s/cloud-native-1');
		const cloudNativeRes2 = URI.parse('aexus-codex://s/cloud-native-2');
		const createdRes = URI.parse('aexus-claude://s/cloud-native-created');

		const cloudEngines: IAdeEngine[] = [
			{ id: 'aexus-claude', name: 'Claude Code', description: 'Native on ubuntu-target1', remoteHost: 'ubuntu-target1', remoteOs: 'Ubuntu 24.04' },
			{ id: 'aexus-codex', name: 'Codex', description: 'Native on ubuntu-target1', remoteHost: 'ubuntu-target1', remoteOs: 'Ubuntu 24.04' },
		];
		const createdCalls: Array<{ engineId: string; uri: string }> = [];

		let confirmed = false;
		let prompts = 0;
		const deleted: string[] = [];
		instantiation.stub(IDialogService, {
			confirm: async () => { prompts++; return { confirmed }; },
		});
		instantiation.stub(IAdeSessionsService, {
			onDidChangeEngines: Event.None,
			getIcon: () => undefined,
			getEngineName: (id: string) => id === 'aexus-codex' ? 'Codex' : 'Claude Code',
			getEngines: async () => cloudEngines,
			probeEnginesForProject: async () => ({ engines: cloudEngines, remoteHost: 'ubuntu-target1', remoteOs: 'Ubuntu 24.04' }),
			list: async (engineId: string): Promise<readonly IAdeEngineSession[]> => {
				if (engineId === 'aexus-claude') {
					return [
						{ engineId: 'aexus-claude', resource: URI.parse('aexus-claude://s/secretary'), secretary: true, projectUri: cloudFolder, label: 'Secretary', updated: 9500 },
						{ engineId: 'aexus-claude', resource: adeRoleRes, projectUri: cloudFolder, label: 'ADE Backend Lead (Must Be Hidden)', updated: 9000 },
						{ engineId: 'aexus-claude', resource: cloudNativeRes1, projectUri: cloudFolder, label: 'Fix kernel module build', updated: 8000 },
					];
				}
				return [
					{ engineId: 'aexus-codex', resource: cloudNativeRes2, projectUri: cloudFolder, label: 'Inspect packet capture', customLabel: true, updated: 7000 },
				];
			},
			create: async (engineId: string, projectUri: URI): Promise<IAdeEngineSession> => {
				createdCalls.push({ engineId, uri: projectUri.toString() });
				return { engineId, resource: createdRes, projectUri, label: 'Fresh Native Session', updated: 10000 };
			},
			rename: async () => undefined,
			delete: async session => { deleted.push(session.resource.toString()); },
		});

		instantiation.stub(IAdeCloudHostBackendService, {
			onDidChangeHosts: Event.None,
			listHosts: async () => [{
				id: 'h1',
				name: 'Ubuntu Target 1',
				alias: 'ubuntu-target1',
				hostName: '10.0.0.5',
				port: 22,
				user: 'lab',
				os: 'linux',
				recentDirectories: ['/home/lab/bhce'],
				source: 'user',
				createdAt: 1000,
				updatedAt: 1000,
				lastTestStatus: { ok: true, remoteUname: 'Linux ubuntu-target1 6.8.0-ubuntu', checkedAt: Date.now(), latencyMs: 12 },
			}],
		});

		const dummyContainer = new class extends mock<ViewContainer>() {
			override readonly id = IDE_SESSIONS_CONTAINER_ID;
		}();
		instantiation.stub(IViewDescriptorService, {
			getViewLocationById: () => ViewContainerLocation.AuxiliaryBar,
			onDidChangeLocation: Event.None,
			getViewDescriptorById: () => null,
			getViewContainerByViewId: () => dummyContainer,
			getDefaultContainerById: () => dummyContainer,
			getViewContainerModel: () => new class extends mock<IViewContainerModel>() {
				override readonly title = 'Native Sessions';
				override readonly onDidChangeContainerInfo = Event.None;
			}(),
		});

		const opened = trackSessionEditors(instantiation);
		const lists = store.add(new ListService());
		instantiation.stub(IListService, lists);

		class TestIdeSessionsViewPane extends IdeSessionsViewPane {
			renderInto(parent: HTMLElement): void {
				parent.style.width = '340px';
				parent.style.height = '480px';
				this.mountProject(parent, append(parent, $('button.ade-project-tab')));
				this.layoutProject(480, 340);
			}
		}

		const pane = store.add(instantiation.createInstance(TestIdeSessionsViewPane, { id: IDE_SESSIONS_VIEW_ID, title: 'Native Sessions' }));
		const host = append(document.body, $('.ide-sessions-test-host.monaco-workbench'));
		store.add({ dispose: () => host.remove() });

		pane.renderInto(host);
		await pane.refreshSessions(false);

		const renderedRows = [...host.querySelectorAll<HTMLElement>('.aexus-ide-session-row')];
		const renderedResources = renderedRows.map(el => el.getAttribute('data-ide-session-resource'));
		assert.deepStrictEqual(renderedResources, [cloudNativeRes1.toString(), cloudNativeRes2.toString()]);
		assert.ok(host.querySelector('button.ade-project-tab .aexus-ide-os-icon'));
		assert.strictEqual(host.querySelector('.aexus-ide-project-chev'), null);
		assert.strictEqual(host.querySelector('[data-ide-project-os]')?.getAttribute('data-ide-project-os'), 'ubuntu');

		// Actions keep their space on hover and focus. None of the actions open the session.
		const firstActions = [...renderedRows[0].querySelectorAll<HTMLButtonElement>('.aexus-ide-session-actions > button')];
		const row = renderedRows[0].closest<HTMLElement>('.monaco-list-row')!;
		const title = renderedRows[0].querySelector<HTMLElement>('.aexus-ide-session-title')!;
		const width = title.offsetWidth;
		row.classList.add('focused');
		assert.ok(width > 0);
		assert.strictEqual(title.offsetWidth, width, 'row controls must not change title truncation');
		row.classList.remove('focused');
		assert.deepStrictEqual(
			firstActions.map(btn => btn.className),
			['aexus-ide-row-rename', 'aexus-ide-row-pin', 'aexus-ide-row-delete'],
		);
		firstActions[2].click();
		await Promise.resolve();
		assert.strictEqual(prompts, 1);
		assert.deepStrictEqual(deleted, []);
		assert.strictEqual(opened.length, 0);
		confirmed = true;
		firstActions[2].click();
		await Promise.resolve();
		assert.strictEqual(prompts, 2);
		assert.deepStrictEqual(deleted, [cloudNativeRes1.toString()]);
		assert.strictEqual(opened.length, 0);
		firstActions[0].click();
		const renameInput = host.querySelector<HTMLInputElement>('input.aexus-ide-session-title-input');
		assert.ok(renameInput, 'Clicking pencil button opens inline session title input');
		renameInput.value = 'Renamed Cloud Session';
		renameInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
		await Promise.resolve();
		assert.strictEqual(
			host.querySelector<HTMLElement>('.aexus-ide-session-row .aexus-ide-session-title')?.textContent,
			'Renamed Cloud Session',
		);
		await pane.refreshSessions(true);
		assert.strictEqual(
			host.querySelector<HTMLElement>('.aexus-ide-session-row .aexus-ide-session-title')?.textContent,
			'Renamed Cloud Session',
			'Custom inline-renamed title persists across forced refresh',
		);

		host.querySelector<HTMLButtonElement>('.aexus-ide-row-pin')!.click();
		assert.strictEqual(host.querySelector('.aexus-ide-row-pin.active')?.getAttribute('aria-pressed'), 'true');
		assert.strictEqual(opened.length, 0);
		host.querySelector<HTMLElement>('.aexus-ide-session-row.is-pinned')!.click();
		assert.strictEqual(opened[0].input.sessionResource?.toString(), cloudNativeRes1.toString());
		assert.strictEqual(opened[0].input.getName(), 'Renamed Cloud Session');
		assert.strictEqual(opened[0].options.pinned, true);
		host.querySelector<HTMLButtonElement>('.aexus-ide-session-row.is-pinned .aexus-ide-row-rename')!.click();
		const editTitle = host.querySelector<HTMLInputElement>('input.aexus-ide-session-title-input')!;
		editTitle.value = 'Renamed while open';
		editTitle.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
		await Promise.resolve();
		assert.strictEqual(opened.length, 1);
		assert.strictEqual(opened[0].input.getName(), 'Renamed while open');

		// Filter by Codex engine chip -> only Codex session remains
		const codexChip = host.querySelector<HTMLButtonElement>('[data-ide-engine-filter="aexus-codex"]')!;
		codexChip.click();
		assert.deepStrictEqual(
			[...host.querySelectorAll<HTMLElement>('.aexus-ide-session-row')].map(el => el.getAttribute('data-ide-session-resource')),
			[cloudNativeRes2.toString()],
		);

		const rowToOpen = host.querySelector<HTMLElement>('.aexus-ide-session-row')!;
		rowToOpen.click();
		rowToOpen.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, detail: 2 }));
		assert.strictEqual(opened.length, 2);
		assert.strictEqual(opened[1].input.sessionResource?.toString(), cloudNativeRes2.toString());
		assert.strictEqual(opened[1].input.options.title?.override, 'Inspect packet capture');
		assert.strictEqual(host.querySelector('.aexus-ide-chat-shell'), null);
		assert.strictEqual(host.querySelector<HTMLElement>('.aexus-ide-sessions-list-shell')!.hidden, false);
		assert.strictEqual(host.querySelectorAll('.aexus-ide-session-row').length, 1);

		// Enter uses the workbench list's keyboard selection event and reveals the same editor.
		// Hidden Electron windows don't receive OS focus. Notify the list directly.
		host.querySelector<HTMLElement>('.monaco-list')!.dispatchEvent(new FocusEvent('focus'));
		const list = lists.lastFocusedList;
		assert.ok(list instanceof WorkbenchList);
		list.setSelection(list.getFocus(), getSelectionKeyboardEvent('keydown', false));
		assert.strictEqual(opened.length, 3);
		assert.strictEqual(opened[2].input, opened[1].input);
		assert.strictEqual(opened[2].inGroup, true);
		assert.strictEqual(opened[2].options.pinned, true);

		// Create new Pure Native session -> selects Claude via quick pick, creates on cloud host, NEVER touches ADE!
		host.querySelector<HTMLButtonElement>('[data-ide-engine-filter="all"]')!.click();
		instantiation.stub(IQuickInputService, 'pick', async (items: Array<{ engine: IAdeEngine }>) => items.find(i => i.engine.id === 'aexus-claude'));
		await pane.createNewNativeSession();

		assert.deepStrictEqual(createdCalls, [{ engineId: 'aexus-claude', uri: cloudFolder.toString() }]);
		assert.strictEqual(opened.at(-1)?.input.sessionResource?.toString(), createdRes.toString());
		assert.strictEqual(opened.at(-1)?.input.getName(), 'Fresh Native Session');
		assert.ok(host.querySelector(`[data-ide-session-resource="${createdRes}"]`), 'New session immediately appears in the sidebar');

		const card = host.querySelector<HTMLElement>('.aexus-ide-session-row')!;
		const y = card.getBoundingClientRect().top + 15;
		const count = opened.length;
		card.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerId: 7, clientY: y }));
		document.dispatchEvent(new PointerEvent('pointermove', { pointerId: 7, clientY: y + 55 }));
		document.dispatchEvent(new PointerEvent('pointerup', { pointerId: 7, clientY: y + 55 }));
		card.click();
		assert.strictEqual(opened.length, count, 'Drag release must not open an editor');
	});

	test('OpenIdeSessionsAction opens right sidebar panel and auto-switches when selecting a cloud folder in IDE', async () => {
		const instantiation = workbenchInstantiationService(undefined, store);
		instantiation.stub(IWorkspaceContextService, {
			getWorkspace: () => new Workspace('ide', [toWorkspaceFolder(localFolder), toWorkspaceFolder(cloudFolder)]),
			onDidChangeWorkspaceFolders: Event.None,
		});
		const projects = store.add(instantiation.createInstance(ProjectNavigationService));
		projects.selectProject(localFolder);
		instantiation.stub(IProjectNavigationService, projects);

		const mode: WorkbenchMode = 'ide';
		const modeChanges = store.add(new Emitter<WorkbenchMode>());
		let activeAuxId: string | undefined = 'claude.sidebar';
		let auxHidden = true;
		const openedContainers: string[] = [];

		instantiation.stub(IWorkbenchModeService, { get mode() { return mode; }, onDidChangeMode: modeChanges.event });
		instantiation.stub(IExtensionService, {
			extensions: [{ ...nullExtensionDescription, identifier: new ExtensionIdentifier('anthropic.claude-code') }],
			whenInstalledExtensionsRegistered: async () => true,
		});
		instantiation.stub(IViewDescriptorService, {
			onDidChangeViewContainers: Event.None,
			getViewContainersByLocation: () => [],
			getViewContainerById: (id: string) => new class extends mock<ViewContainer>() {
				override readonly id = id;
				override readonly extensionId = id === 'claude.sidebar' ? new ExtensionIdentifier('anthropic.claude-code') : undefined;
			}(),
			getViewContainerModel: () => new class extends mock<IViewContainerModel>() {
				override readonly allViewDescriptors = [];
				override readonly activeViewDescriptors = [];
			}(),
			getViewDescriptorById: () => null,
		});
		instantiation.stub(IViewsService, {
			onDidChangeViewVisibility: Event.None,
			openViewContainer: async (id: string) => {
				openedContainers.push(id);
				if (id === IDE_SESSIONS_CONTAINER_ID || id === ADE_INSPECTOR_CONTAINER_ID) {
					activeAuxId = id;
				}
				return null;
			},
			getActiveViewWithId: () => null,
		});
		instantiation.stub(IWorkbenchLayoutService, 'setPartHidden', (hidden: boolean, part: Parts) => {
			if (part === Parts.AUXILIARYBAR_PART) {
				auxHidden = hidden;
			}
		});
		instantiation.stub(IWorkbenchLayoutService, 'isVisible', (part: Parts) => part === Parts.AUXILIARYBAR_PART ? !auxHidden : true);
		instantiation.stub(IWorkbenchLayoutService, 'getSize', () => ({ width: 420, height: 800 }));
		instantiation.stub(IWorkbenchLayoutService, 'resizePart', () => undefined);
		instantiation.stub(IPaneCompositePartService, {
			getActivePaneComposite: (loc: ViewContainerLocation) => loc === ViewContainerLocation.AuxiliaryBar && activeAuxId
				? new class extends mock<IPaneComposite>() { override getId() { return activeAuxId!; } }()
				: undefined,
			hideActivePaneComposite: () => undefined,
			onDidPaneCompositeOpen: Event.None,
			onDidPaneCompositeClose: Event.None,
		});

		store.add(instantiation.createInstance(WorkbenchModeLayoutContribution));

		// Selecting a cloud folder in IDE while Claude local plugin is active auto-switches to IDE_SESSIONS_CONTAINER_ID!
		projects.selectProject(cloudFolder);
		assert.strictEqual(openedContainers.includes(IDE_SESSIONS_CONTAINER_ID), true);

		// Explicit OpenIdeSessionsAction unhides AuxiliaryBar and opens IDE_SESSIONS_CONTAINER_ID
		const ade = store.add(instantiation.createInstance(AdeProjectsService));
		instantiation.stub(IAdeProjectsService, ade);
		projects.enterProject(localFolder);
		auxHidden = true;
		await instantiation.invokeFunction(CommandsRegistry.getCommand(IDE_OPEN_SESSIONS_COMMAND_ID)!.handler, cloudFolder);
		assert.strictEqual(projects.selectedProject?.uri.toString(), cloudFolder.toString());
		assert.strictEqual(ade.selectedProject?.uri.toString(), cloudFolder.toString());
		assert.strictEqual(auxHidden, false);
		assert.strictEqual(activeAuxId, IDE_SESSIONS_CONTAINER_ID);

		const viewContainer = Registry.as<IViewContainersRegistry>(Extensions.ViewContainersRegistry).get(IDE_SESSIONS_CONTAINER_ID);
		assert.ok(viewContainer && ThemeIcon.isThemeIcon(viewContainer.icon) && ThemeIcon.isEqual(viewContainer.icon, IDE_AGENT_ENGINE_ICON));
	});

	test('leading titlebar actions respect the Build mode and disappear in Work and Explore', () => {
		const instantiation = workbenchInstantiationService(undefined, store);
		const titleBarItems = MenuRegistry.getMenuItems(MenuId.TitleBar).filter(isIMenuItem);
		assert.ok(!titleBarItems.some(entry => entry.command.id === IDE_OPEN_SESSIONS_COMMAND_ID));
		const docs = titleBarItems.find(entry => entry.command.id === 'aexus.agentEngines.secretaryDocs');
		const plugins = titleBarItems.find(entry => entry.command.id === 'workbench.action.aexus.showPlugins');
		assert.ok(docs && plugins);
		assert.strictEqual(docs.group, TitleBarLeadingActionsGroup);
		assert.strictEqual(plugins.group, TitleBarLeadingActionsGroup);
		const context = store.add(instantiation.createInstance(ContextKeyService));
		const modeKey = WorkbenchModeContext.bindTo(context);
		const explore = AexusExploreViewContext.bindTo(context);
		const work = AexusWorkViewContext.bindTo(context);
		const visible = () => [docs, plugins].map(item => context.contextMatchesRules(item.when));
		modeKey.set('ide');
		assert.deepStrictEqual(visible(), [true, true]);
		for (const key of [work, explore]) {
			key.set(true);
			assert.deepStrictEqual(visible(), [false, false]);
			modeKey.set('ade');
			assert.deepStrictEqual(visible(), [false, false]);
			key.set(false);
			assert.deepStrictEqual(visible(), [false, true]);
			modeKey.set('ide');
		}
		assert.ok((docs.order ?? 0) < (plugins.order ?? 0));
		assert.ok(ThemeIcon.isThemeIcon(docs.command.icon) && ThemeIcon.isEqual(docs.command.icon, Codicon.book));
	});

	test('supports both Local & Cloud folders, adding existing/attached sessions, creating new sessions, and launching installed Coding Agent extensions from the right Agent button', async () => {
		const instantiation = workbenchInstantiationService(undefined, store);
		const otherLocalFolder = URI.file('/projects/OtherLocal');
		instantiation.stub(IWorkspaceContextService, {
			getWorkspace: () => new Workspace('ide', [toWorkspaceFolder(localFolder), toWorkspaceFolder(cloudFolder)]),
			onDidChangeWorkspaceFolders: Event.None,
		});
		const projects = store.add(instantiation.createInstance(ProjectNavigationService));
		projects.selectProject(localFolder);
		instantiation.stub(IProjectNavigationService, projects);

		const ade = store.add(instantiation.createInstance(AdeProjectsService));
		instantiation.stub(IAdeProjectsService, ade);

		const localEngines: IAdeEngine[] = [
			{ id: 'aexus-claude', name: 'Claude Code', description: 'Local Claude Code CLI' },
			{ id: 'aexus-codex', name: 'Codex', description: 'Local Codex CLI' },
		];
		const localResExisting = URI.parse('aexus-claude://s/local-existing-1');
		const localOtherRes = URI.parse('aexus-codex://s/local-other-folder-2');
		const attachedRes = URI.parse('aexus-claude://s/attached-manual-99');
		const createdLocalRes = URI.parse('aexus-codex://s/local-created-3');

		const listQueries: Array<{ engineId: string; uri: string | undefined }> = [];
		const attachedCalls: Array<{ engineId: string; nativeId: string; uri?: string }> = [];
		const createdCalls: Array<{ engineId: string; uri: string }> = [];

		instantiation.stub(IAdeSessionsService, {
			onDidChangeEngines: Event.None,
			getIcon: () => undefined,
			getEngineName: (id: string) => id === 'aexus-codex' ? 'Codex' : 'Claude Code',
			getEngines: async () => localEngines,
			probeEnginesForProject: async () => ({ engines: localEngines }),
			list: async (engineId: string, projectUri?: URI): Promise<readonly IAdeEngineSession[]> => {
				listQueries.push({ engineId, uri: projectUri?.toString() });
				if (engineId === 'aexus-claude' && projectUri?.toString() === localFolder.toString()) {
					return [{ engineId: 'aexus-claude', resource: localResExisting, projectUri: localFolder, label: 'Local Refactor Thread', updated: 3000 }];
				}
				if (!projectUri) {
					return [{ engineId: 'aexus-codex', resource: localOtherRes, projectUri: otherLocalFolder, label: 'Cross-Folder Codex Session', updated: 4500 }];
				}
				return [];
			},
			create: async (engineId: string, projectUri: URI): Promise<IAdeEngineSession> => {
				createdCalls.push({ engineId, uri: projectUri.toString() });
				return { engineId, resource: createdLocalRes, projectUri, label: 'New Local Codex Session', updated: 6000 };
			},
			attach: async (engineId: string, nativeId: string, projectUri?: URI): Promise<IAdeEngineSession> => {
				attachedCalls.push({ engineId, nativeId, uri: projectUri?.toString() });
				return { engineId, resource: attachedRes, projectUri: projectUri ?? localFolder, label: `Attached ${nativeId}`, updated: 7000 };
			},
			rename: async () => undefined,
			delete: async () => undefined,
		});

		const opened = trackSessionEditors(instantiation);

		let launchedOpenCode = false;
		store.add(CommandsRegistry.registerCommand('opencode.openNewTerminal', () => {
			launchedOpenCode = true;
		}));
		instantiation.stub(ICommandService, {
			onWillExecuteCommand: Event.None,
			onDidExecuteCommand: Event.None,
			executeCommand: async <T>(id: string, ...args: unknown[]): Promise<T> => {
				const registered = CommandsRegistry.getCommand(id);
				if (registered) {
					return instantiation.invokeFunction(registered.handler, ...args) as T;
				}
				return undefined as T;
			},
		});

		const dummyContainer = new class extends mock<ViewContainer>() { override readonly id = IDE_SESSIONS_CONTAINER_ID; }();
		instantiation.stub(IViewDescriptorService, {
			get viewContainers() { return []; },
			getViewLocationById: () => ViewContainerLocation.AuxiliaryBar,
			getViewContainerLocation: () => ViewContainerLocation.AuxiliaryBar,
			onDidChangeLocation: Event.None,
			getViewDescriptorById: () => null,
			getViewContainerByViewId: () => dummyContainer,
			getDefaultContainerById: () => dummyContainer,
			getViewContainerModel: () => new class extends mock<IViewContainerModel>() {
				override readonly title = 'Agent Engines';
				override readonly allViewDescriptors = [];
				override readonly activeViewDescriptors = [];
				override readonly onDidChangeContainerInfo = Event.None;
			}(),
		});

		const openCodeExt = new class extends mock<IExtension>() {
			override readonly identifier = { id: 'sst-dev.opencode' };
			override readonly displayName = 'OpenCode';
			override readonly name = 'opencode';
			override readonly isBuiltin = false;
			override readonly state = ExtensionState.Installed;
		}();
		const formatterExt = new class extends mock<IExtension>() {
			override readonly identifier = { id: 'alpha.formatter' };
			override readonly displayName = 'Alpha Formatter';
			override readonly name = 'formatter';
			override readonly isBuiltin = false;
			override readonly state = ExtensionState.Installed;
		}();
		instantiation.stub(IExtensionService, {
			extensions: [{ ...nullExtensionDescription, identifier: new ExtensionIdentifier('sst-dev.opencode') }],
			whenInstalledExtensionsRegistered: async () => true,
		});
		instantiation.stub(IExtensionsWorkbenchService, {
			queryLocal: async () => [formatterExt, openCodeExt],
			open: async () => undefined,
		});

		class TestLocalIdeSessionsViewPane extends IdeSessionsViewPane {
			renderInto(parent: HTMLElement): void {
				parent.style.width = '340px';
				parent.style.height = '480px';
				this.mountProject(parent, append(parent, $('button.ade-project-tab')));
				this.layoutProject(480, 340);
			}
		}

		const pane = store.add(instantiation.createInstance(TestLocalIdeSessionsViewPane, { id: IDE_SESSIONS_VIEW_ID, title: 'Agent Sessions' }));
		const host = append(document.body, $('.ide-local-sessions-test-host'));
		store.add({ dispose: () => host.remove() });
		pane.renderInto(host);
		await pane.refreshSessions(false);

		// 1. Both Add Session & New Session buttons exist on Local project
		assert.ok(host.querySelector('[data-ide-sessions-add="true"]'), 'Add Session button rendered');
		assert.ok(host.querySelector('[data-ide-sessions-new="true"]'), 'New Session button rendered');
		assert.ok(host.querySelector('[data-ide-agent-extensions="true"]'), 'Installed Agent Extensions button rendered');
		assert.strictEqual(host.querySelector('[data-ide-project-remote]')?.getAttribute('data-ide-project-remote'), 'false');

		// 2. Add Existing Session -> strictly scoped to active project ONLY (never queries undefined/otherLocalFolder!)
		let addCandidateResources: string[] = [];
		instantiation.stub(IQuickInputService, 'pick', async (items: Array<{ kind?: string; session?: IIdeNativeSessionItem }>) => {
			addCandidateResources = (await items).filter(i => i.kind === 'session' && i.session).map(i => i.session!.resource.toString());
			return (await items).find(i => i.kind === 'session' && i.session?.resource.toString() === localResExisting.toString());
		});
		await pane.addExistingNativeSession();
		assert.deepStrictEqual(addCandidateResources, [localResExisting.toString()]);
		assert.strictEqual(listQueries.some(q => q.uri === undefined), false, 'Must NEVER query unscoped host-wide sessions');
		assert.strictEqual(opened.at(-1)?.input.sessionResource?.toString(), localResExisting.toString());

		// 3. Add Existing Session -> Attach by ID -> attaches & opens Pure Native session
		let pickStep = 0;
		instantiation.stub(IQuickInputService, 'pick', async (items: Array<{ kind?: string; engine?: IAdeEngine }>) => {
			pickStep++;
			if (pickStep === 1) {
				return (await items).find(i => i.kind === 'attachById');
			}
			return items.find(i => i.engine?.id === 'aexus-claude');
		});
		instantiation.stub(IQuickInputService, 'input', async () => 'sess-manual-99');
		await pane.addExistingNativeSession();
		assert.deepStrictEqual(attachedCalls, [{ engineId: 'aexus-claude', nativeId: 'sess-manual-99', uri: localFolder.toString() }]);
		assert.strictEqual(opened.at(-1)?.input.sessionResource?.toString(), attachedRes.toString());

		// 4. Refresh preserves manually added/attached sessions in the local project list
		await pane.refreshSessions(false);
		const listedAfterRefresh = [...host.querySelectorAll<HTMLElement>('.aexus-ide-session-row')].map(el => el.getAttribute('data-ide-session-resource'));
		assert.ok(listedAfterRefresh.includes(attachedRes.toString()), 'Attached session persists across refresh');
		assert.ok(listedAfterRefresh.includes(localResExisting.toString()), 'Discovered & added local folder session remains listed');
		assert.strictEqual(listedAfterRefresh.includes(localOtherRes.toString()), false, 'Unrelated cross-folder session must never appear');

		// 5. New Session -> creates a brand-new Local Pure Native session
		instantiation.stub(IQuickInputService, 'pick', async (items: Array<{ engine?: IAdeEngine }>) => items.find(i => i.engine?.id === 'aexus-codex'));
		await pane.createNewNativeSession();
		assert.deepStrictEqual(createdCalls, [{ engineId: 'aexus-codex', uri: localFolder.toString() }]);
		assert.strictEqual(opened.at(-1)?.input.sessionResource?.toString(), createdLocalRes.toString());

		// 6. Right Agent button takes over installed Coding Agent extensions (only Coding Agents shown, NOT alpha.formatter) and launches panel-less OpenCode
		let seenExtIds: string[] = [];
		instantiation.stub(IQuickInputService, 'pick', async (items: Array<{ extension?: IExtension }>) => {
			seenExtIds = items.map(i => i.extension?.identifier.id ?? '');
			return items.find(i => i.extension?.identifier.id === 'sst-dev.opencode');
		});
		await pane.openInstalledAgentExtension();
		assert.deepStrictEqual(seenExtIds, ['sst-dev.opencode']);
		assert.strictEqual(launchedOpenCode, true);
		assert.strictEqual(projects.codingAgentProjects.get('sst-dev.opencode')?.toString(), localFolder.toString());
	});

	test('cloud Add Session strictly scopes to active cloud project and excludes sibling folders on the same host', async () => {
		const instantiation = workbenchInstantiationService(undefined, store);
		const cloudExp = URI.parse('aexus-ssh://bupt208/home/djf/develop/aexus-ide-cloud-exp');
		const cloudOther = URI.parse('aexus-ssh://bupt208/home/djf/develop/aexus-ide-cloud-other');
		instantiation.stub(IWorkspaceContextService, {
			getWorkspace: () => new Workspace('ide', [toWorkspaceFolder(cloudExp), toWorkspaceFolder(cloudOther)]),
			onDidChangeWorkspaceFolders: Event.None,
		});
		const projects = store.add(instantiation.createInstance(ProjectNavigationService));
		projects.selectProject(cloudExp);
		instantiation.stub(IProjectNavigationService, projects);

		const ade = store.add(instantiation.createInstance(AdeProjectsService));
		instantiation.stub(IAdeProjectsService, ade);

		const cloudEngines: IAdeEngine[] = [
			{ id: 'aexus-claude', name: 'Claude Code', description: 'Remote Claude Code CLI on bupt208' },
		];
		const expRes1 = URI.parse('aexus-claude:///89db1f44-cb97-4d2a-ba5d-e91d4bb03216');
		const expRes2 = URI.parse('aexus-claude:///0470fb47-e4c4-4b0c-ad92-e510370d6672');
		const otherRes = URI.parse('aexus-claude:///763c514b-fcf2-4eb0-86e7-49ed1bfc82d8');

		const queriedUris: string[] = [];
		instantiation.stub(IAdeSessionsService, {
			onDidChangeEngines: Event.None,
			getIcon: () => undefined,
			getEngineName: () => 'Claude Code',
			getEngines: async () => cloudEngines,
			probeEnginesForProject: async () => ({ engines: cloudEngines, remoteHost: 'bupt208' }),
			list: async (_engineId: string, projectUri?: URI): Promise<readonly IAdeEngineSession[]> => {
				queriedUris.push(projectUri?.toString() ?? 'undefined');
				if (projectUri?.toString() === cloudExp.toString()) {
					return [
						{ engineId: 'aexus-claude', resource: expRes1, projectUri: cloudExp, label: 'bupt208-claude-火星计划', updated: 5000 },
						{ engineId: 'aexus-claude', resource: expRes2, projectUri: cloudExp, label: 'bupt208-claude-星云调试', updated: 4000 },
					];
				}
				if (projectUri?.toString() === cloudOther.toString()) {
					return [
						{ engineId: 'aexus-claude', resource: otherRes, projectUri: cloudOther, label: 'bupt208-other-不应出现', updated: 9000 },
					];
				}
				return [];
			},
			create: async (_engineId: string, projectUri: URI) => ({ engineId: 'aexus-claude', resource: expRes1, projectUri, label: 'New', updated: 1 }),
			attach: async (_engineId: string, nativeId: string, projectUri?: URI) => ({ engineId: 'aexus-claude', resource: expRes1, projectUri: projectUri ?? cloudExp, label: nativeId, updated: 6000 }),
			rename: async () => undefined,
			delete: async () => undefined,
		});

		const opened = trackSessionEditors(instantiation);

		const dummyCloudContainer = new class extends mock<ViewContainer>() { override readonly id = IDE_SESSIONS_CONTAINER_ID; }();
		instantiation.stub(IViewDescriptorService, {
			get viewContainers() { return []; },
			getViewLocationById: () => ViewContainerLocation.AuxiliaryBar,
			getViewContainerLocation: () => ViewContainerLocation.AuxiliaryBar,
			onDidChangeLocation: Event.None,
			getViewDescriptorById: () => null,
			getViewContainerByViewId: () => dummyCloudContainer,
			getDefaultContainerById: () => dummyCloudContainer,
			getViewContainerModel: () => new class extends mock<IViewContainerModel>() {
				override readonly title = 'Agent Engines';
				override readonly allViewDescriptors = [];
				override readonly activeViewDescriptors = [];
				override readonly onDidChangeContainerInfo = Event.None;
			}(),
		});

		class TestCloudScopePane extends IdeSessionsViewPane {
			renderInto(parent: HTMLElement): void {
				this.mountProject(parent, append(parent, $('button.ade-project-tab')));
			}
		}

		const pane = store.add(instantiation.createInstance(TestCloudScopePane, { id: IDE_SESSIONS_VIEW_ID, title: 'Agent Sessions' }));
		const host = append(document.body, $('.ide-cloud-scope-test-host'));
		store.add({ dispose: () => host.remove() });
		pane.renderInto(host);
		await pane.refreshSessions(false);

		queriedUris.length = 0;
		let candidateLabels: string[] = [];
		instantiation.stub(IQuickInputService, 'pick', async (items: Array<{ kind?: string; session?: IIdeNativeSessionItem }>) => {
			candidateLabels = (await items).filter(i => i.kind === 'session' && i.session).map(i => i.session!.label);
			return (await items).find(i => i.kind === 'session' && i.session?.label === 'bupt208-claude-火星计划');
		});
		await pane.addExistingNativeSession();

		assert.deepStrictEqual(queriedUris, [cloudExp.toString()], 'Add Session must query ONLY the active cloud project folder');
		assert.deepStrictEqual(candidateLabels, ['bupt208-claude-火星计划', 'bupt208-claude-星云调试']);
		assert.strictEqual(candidateLabels.includes('bupt208-other-不应出现'), false);
		assert.strictEqual(opened.at(-1)?.input.sessionResource?.toString(), expRes1.toString());
	});

	test('IdeSessionsViewPane: 0ms SWR instant cache hit, parallel probe+discovery, singleflight coalescing, and stale generation drop', async () => {
		const instantiation = workbenchInstantiationService(undefined, store);
		const cloudA = URI.parse('aexus-ssh://gpu-fast/srv/proj-a');
		const cloudB = URI.parse('aexus-ssh://gpu-fast/srv/proj-b');
		instantiation.stub(IWorkspaceContextService, {
			getWorkspace: () => new Workspace('ide', [toWorkspaceFolder(cloudA), toWorkspaceFolder(cloudB)]),
			onDidChangeWorkspaceFolders: Event.None,
		});
		const projects = store.add(instantiation.createInstance(ProjectNavigationService));
		projects.selectProject(cloudA);
		instantiation.stub(IProjectNavigationService, projects);

		const ade = store.add(instantiation.createInstance(AdeProjectsService));
		instantiation.stub(IAdeProjectsService, ade);

		const cloudEngines: IAdeEngine[] = [
			{ id: 'aexus-claude', name: 'Claude Code', description: 'Remote Claude on gpu-fast', remoteHost: 'gpu-fast' },
		];
		const resA1 = URI.parse('aexus-claude:///a-session-1');
		const resA2 = URI.parse('aexus-claude:///a-session-2');
		const resB1 = URI.parse('aexus-claude:///b-session-1');

		let probeCalls = 0;
		let listCalls = 0;
		let probeResolved = false;
		let listStartedBeforeProbeFinished = false;
		let probeGate: DeferredPromise<void> | undefined;
		const listAGate: { resolve?: () => void } = {};
		let holdNextListA = false;
		const sessionsChanged = store.add(new Emitter<void>());
		const renamed = store.add(new Emitter<{ resource: URI; label: string }>());
		const submitted = store.add(new Emitter<{ chatSessionResource: URI }>());
		instantiation.stub(IChatService, { onDidSubmitRequest: submitted.event });
		let catalogCalls = 0;
		let probeError: Error | undefined;
		let currentASessions: IAdeEngineSession[] = [
			{ engineId: 'aexus-claude', resource: resA1, projectUri: cloudA, label: 'Cached Cloud Session A1', updated: 1000 },
		];

		instantiation.stub(IAdeSessionsService, {
			onDidChangeEngines: Event.None,
			getIcon: () => undefined,
			getEngineName: () => 'Claude Code',
			getEngines: async () => cloudEngines,
			onDidChangeSessions: sessionsChanged.event,
			onDidRenameSession: renamed.event,
			catalog: async () => { catalogCalls++; return [...currentASessions, { ...currentASessions[0], projectUri: cloudB, resource: resB1 }]; },
			probeEnginesForProject: async () => {
				probeCalls++;
				if (probeError) { throw probeError; }
				probeResolved = false;
				if (probeGate) { await probeGate.p; }
				probeResolved = true;
				return { engines: cloudEngines, remoteHost: 'gpu-fast' };
			},
			list: async (_engineId: string, projectUri?: URI): Promise<readonly IAdeEngineSession[]> => {
				listCalls++;
				if (!probeResolved) {
					listStartedBeforeProbeFinished = true;
				}
				if (projectUri?.toString() === cloudA.toString()) {
					if (holdNextListA) {
						holdNextListA = false;
						await new Promise<void>(resolve => { listAGate.resolve = resolve; });
					}
					return currentASessions;
				}
				if (projectUri?.toString() === cloudB.toString()) {
					return [{ engineId: 'aexus-claude', resource: resB1, projectUri: cloudB, label: 'Cloud Session B1', updated: 2000 }];
				}
				return [];
			},
			create: async (_engineId: string, projectUri: URI) => ({ engineId: 'aexus-claude', resource: resA1, projectUri, label: 'New', updated: 1 }),
			rename: async () => undefined,
			delete: async () => undefined,
		});

		const dummySwrContainer = new class extends mock<ViewContainer>() { override readonly id = IDE_SESSIONS_CONTAINER_ID; }();
		instantiation.stub(IViewDescriptorService, {
			get viewContainers() { return []; },
			getViewLocationById: () => ViewContainerLocation.AuxiliaryBar,
			getViewContainerLocation: () => ViewContainerLocation.AuxiliaryBar,
			onDidChangeLocation: Event.None,
			getViewDescriptorById: () => null,
			getViewContainerByViewId: () => dummySwrContainer,
			getDefaultContainerById: () => dummySwrContainer,
			getViewContainerModel: () => new class extends mock<IViewContainerModel>() {
				override readonly title = 'Agent Engines';
				override readonly allViewDescriptors = [];
				override readonly activeViewDescriptors = [];
				override readonly onDidChangeContainerInfo = Event.None;
			}(),
		});

		class TestSwrPane extends IdeSessionsViewPane {
			renderInto(parent: HTMLElement): void {
				this.mountProject(parent, append(parent, $('button.ade-project-tab')));
				this.layoutProject(480, 340);
			}
		}

		const pane = store.add(instantiation.createInstance(TestSwrPane, { id: IDE_SESSIONS_VIEW_ID, title: 'Agent Sessions' }));
		const host = append(document.body, $('.ide-swr-perf-test-host'));
		store.add({ dispose: () => host.remove() });
		pane.renderInto(host);
		await pane.refreshSessions(false);

		// 1. Initial load populated SWR cache for cloudA
		assert.deepStrictEqual(
			[...host.querySelectorAll<HTMLElement>('.aexus-ide-session-row')].map(el => el.getAttribute('data-ide-session-resource')),
			[resA1.toString()],
		);

		// All projects and Secretary hide the project body but keep its tab mounted.
		const button = host.querySelector<HTMLButtonElement>('.ade-project-tab')!;
		const icon = 'data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg"/>';
		instantiation.get(IStorageService).store(projectIconKey(cloudB), icon, StorageScope.PROFILE, StorageTarget.MACHINE);
		const scans = listCalls;
		projects.selectProject(cloudB);
		assert.strictEqual(button.textContent, 'proj-b');
		assert.strictEqual(button.title, 'gpu-fast:/srv/proj-b');
		assert.strictEqual(button.querySelector('img')?.getAttribute('src'), icon);
		assert.strictEqual(pane.isBodyVisible(), false);
		assert.strictEqual(listCalls, scans);
		pane.setVisible(true);
		await timeout(0);
		assert.deepStrictEqual(
			[...host.querySelectorAll<HTMLElement>('.aexus-ide-session-row')].map(el => el.getAttribute('data-ide-session-resource')),
			[resB1.toString()],
		);

		// 2. Switch back to cloudA with a gated probe and render from SWR before it finishes.
		currentASessions = [
			{ engineId: 'aexus-claude', resource: resA2, projectUri: cloudA, label: 'Revalidated Cloud Session A2', updated: 3000 },
			{ engineId: 'aexus-claude', resource: resA1, projectUri: cloudA, label: 'Cached Cloud Session A1', updated: 1000 },
		];
		probeCalls = 0;
		listCalls = 0;
		listStartedBeforeProbeFinished = false;
		probeGate = new DeferredPromise<void>();

		projects.selectProject(cloudA);
		// Singleflight: calling refreshSessions(false) concurrently for cloudA coalesces into 1 probe + 1 list!
		const p1 = pane.refreshSessions(false);
		const p2 = pane.refreshSessions(false);

		// Synchronously (0ms, BEFORE probe finishes!), SWR cache already rendered resA1 with NO loading spinner!
		assert.strictEqual(host.querySelector('.aexus-ide-empty-state.is-loading'), null, 'SWR hit must NOT show blocking loading spinner');
		assert.deepStrictEqual(
			[...host.querySelectorAll<HTMLElement>('.aexus-ide-session-row')].map(el => el.getAttribute('data-ide-session-resource')),
			[resA1.toString()],
			'SWR hit must render cached session list in 0ms',
		);
		assert.strictEqual(listStartedBeforeProbeFinished, true, 'list() must run in parallel with probeEnginesForProject when SWR/host engines are known');
		assert.strictEqual(probeCalls, 1, 'Singleflight must coalesce concurrent refreshes for the same project');
		assert.strictEqual(listCalls, 1, 'Singleflight must not duplicate list() calls');

		// Release probe -> background revalidation updates the list to [resA2, resA1]
		await probeGate.complete();
		probeGate = undefined;
		await Promise.all([p1, p2]);
		assert.deepStrictEqual(
			[...host.querySelectorAll<HTMLElement>('.aexus-ide-session-row')].map(el => el.getAttribute('data-ide-session-resource')),
			[resA2.toString(), resA1.toString()],
		);

		// 3. Stale scanGeneration drop: start slow refresh for cloudA, then switch to cloudB -> stale cloudA result must NOT overwrite cloudB!
		holdNextListA = true;
		listAGate.resolve = undefined;
		const slowRefreshA = pane.refreshSessions(true);
		await Promise.resolve(); // Let probe resolve so list(cloudA) is in-flight
		projects.selectProject(cloudB);
		await pane.refreshSessions(false);
		(listAGate.resolve as (() => void) | undefined)?.();
		await slowRefreshA;
		assert.deepStrictEqual(
			[...host.querySelectorAll<HTMLElement>('.aexus-ide-session-row')].map(el => el.getAttribute('data-ide-session-resource')),
			[resB1.toString()],
			'Stale refresh from previous folder must be dropped by scanGeneration',
		);

		projects.selectProject(cloudA);
		pane.setVisible(true);
		await pane.refreshSessions();
		const count = () => host.querySelector('[data-ide-engine-filter="all"]')?.getAttribute('data-ide-engine-count');
		assert.strictEqual(host.querySelector('.aexus-ide-filter-count'), null, 'engine filter chips must not render visible session counts');
		assert.strictEqual(count(), '2');
		const before = listCalls;
		const initial = currentASessions;
		currentASessions = [...initial, { ...initial[0], resource: URI.parse('aexus-claude:/attached'), label: 'Attached' }];
		sessionsChanged.fire();
		sessionsChanged.fire();
		await timeout(100);
		assert.strictEqual(catalogCalls, 1);
		assert.strictEqual(listCalls, before);
		assert.strictEqual(count(), '3');
		currentASessions = initial.slice(1);
		sessionsChanged.fire();
		await timeout(200);
		assert.strictEqual(count(), '1');
		for (const error of [new CancellationError(), new Error('Canceled')]) {
			probeError = error;
			await pane.refreshSessions();
			assert.strictEqual(host.querySelector('.aexus-ide-empty-state.is-error'), null);
			assert.strictEqual(count(), '1');
		}
		probeError = undefined;
		pane.setVisible(false);
		currentASessions = initial;
		sessionsChanged.fire();
		await timeout(200);
		assert.strictEqual(catalogCalls, 2);
		pane.setVisible(true);
		await timeout(0);
		assert.strictEqual(count(), '2');

		// A restart must render the saved order before the engine probe completes.
		const storage = instantiation.get(IStorageService);
		const cached = () => storage.getObject<Record<string, { sessions: { resource: string; label: string; updated: number }[] }>>(IDE_SESSIONS_SWR_CACHE_STORAGE_KEY, StorageScope.WORKSPACE)![cloudA.toString()].sessions;
		pane.updateSessionTimes(new Map([[resA1.toString(), 4000]]));
		renamed.fire({ resource: resA1, label: 'Renamed' });
		assert.deepStrictEqual([cached()[0].label, cached()[0].updated], ['Renamed', 4000]);
		submitted.fire({ chatSessionResource: resA2 });
		assert.strictEqual(cached()[0].resource, resA2.toString());
		const latest = cached()[0].updated + 1;
		pane.updateSessionTimes(new Map([[resA1.toString(), latest]]));
		await storage.flush();
		assert.strictEqual(cached()[0].updated, latest);
		currentASessions = initial.map(s => ({ ...s, updated: s.resource === resA1 ? latest : latest - 1 }));
		probeGate = new DeferredPromise<void>();
		const restored = store.add(instantiation.createInstance(TestSwrPane, { id: IDE_SESSIONS_VIEW_ID, title: 'Agent Sessions' }));
		const restoredHost = append(document.body, $('.ide-swr-restored'));
		store.add({ dispose: () => restoredHost.remove() });
		restored.renderInto(restoredHost);
		const order = () => [...restoredHost.querySelectorAll<HTMLElement>('.aexus-ide-session-row')].map(el => el.dataset.ideSessionResource);
		assert.deepStrictEqual(order(), [resA1.toString(), resA2.toString()]);
		const revalidated = restored.refreshSessions();
		await probeGate.complete();
		probeGate = undefined;
		await revalidated;
		assert.deepStrictEqual(order(), [resA1.toString(), resA2.toString()]);

		probeError = new Error('Host unavailable');
		await pane.refreshSessions();
		assert.ok(host.querySelector('.aexus-ide-empty-state.is-error')?.textContent?.includes('Host unavailable'));
	});

	test('createAexusAgentFusionIconSvg renders Magician single-emblem fusion with unique defs IDs per instance', () => {
		const svgA = createAexusAgentFusionIconSvg(20, document);
		const svgB = createAexusAgentFusionIconSvg(24, document);

		assert.strictEqual(svgA.getAttribute('viewBox'), '0 0 24 24');
		assert.strictEqual(svgA.getAttribute('width'), '20');
		assert.strictEqual(svgB.getAttribute('width'), '24');

		// Unified circular orb head
		const orbBg = svgA.querySelector('circle.aexus-fusion-orb-bg');
		const orbRim = svgA.querySelector('circle.aexus-fusion-orb-rim');
		assert.ok(orbBg && orbRim, 'unified orb backdrop and rim exist');
		assert.strictEqual(orbBg.getAttribute('cx'), '12');
		assert.strictEqual(orbBg.getAttribute('cy'), '15.6');
		assert.strictEqual(orbBg.getAttribute('r'), '6.6');

		// Left Codex semicircle & Right Claude semicircle clipped cleanly along x = 12
		const codexGroup = svgA.querySelector('g[data-fusion-part="codex"]');
		const claudeGroup = svgA.querySelector('g[data-fusion-part="claude"]');
		assert.ok(codexGroup && claudeGroup, 'codex and claude split groups exist');
		const codexClipAttr = codexGroup.getAttribute('clip-path') ?? '';
		const claudeClipAttr = claudeGroup.getAttribute('clip-path') ?? '';
		const codexClipMatch = /^url\(#(.+)\)$/.exec(codexClipAttr);
		const claudeClipMatch = /^url\(#(.+)\)$/.exec(claudeClipAttr);
		assert.ok(codexClipMatch && claudeClipMatch, 'codex and claude groups reference clipPaths');
		assert.notStrictEqual(codexClipMatch[1], claudeClipMatch[1]);

		const codexClipRect = svgA.querySelector(`clipPath[id="${codexClipMatch[1]}"] rect`);
		const claudeClipRect = svgA.querySelector(`clipPath[id="${claudeClipMatch[1]}"] rect`);
		assert.strictEqual(codexClipRect?.getAttribute('x'), '0');
		assert.strictEqual(codexClipRect?.getAttribute('width'), '12');
		assert.strictEqual(claudeClipRect?.getAttribute('x'), '12');
		assert.strictEqual(claudeClipRect?.getAttribute('width'), '12');

		// Antigravity Magician's Hat perched on top
		const agyGroup = svgA.querySelector('g[data-fusion-part="antigravity"]');
		assert.ok(agyGroup, 'antigravity magician hat group exists');
		assert.ok(agyGroup.querySelector('.aexus-fusion-agy-crown'), 'magician hat crown exists');
		assert.ok(agyGroup.querySelector('.aexus-fusion-agy-arch'), 'antigravity levitation arch exists');
		assert.ok(agyGroup.querySelector('.aexus-fusion-agy-band'), 'magician hatband ribbon exists');
		assert.ok(agyGroup.querySelector('.aexus-fusion-agy-brim'), 'magician sweeping brim exists');

		// Unique defs IDs across separate SVG instances (zero collisions on same page)
		const idsA = [...svgA.querySelectorAll('defs [id]')].map(el => el.getAttribute('id')!);
		const idsB = [...svgB.querySelectorAll('defs [id]')].map(el => el.getAttribute('id')!);
		assert.strictEqual(idsA.length, 3, 'instance A defines 1 gradient + 2 clipPaths');
		assert.strictEqual(idsB.length, 3, 'instance B defines 1 gradient + 2 clipPaths');
		const combined = new Set([...idsA, ...idsB]);
		assert.strictEqual(combined.size, 6, 'all defs IDs across instances are strictly unique');
	});

	test('IdeSessionsViewPane auto-compacts oversized customTitles on load, does not pollute customTitles on 1000-session batch, and renders at most once', async () => {
		const instantiation = workbenchInstantiationService(undefined, store);
		instantiation.stub(IWorkspaceContextService, {
			getWorkspace: () => new Workspace('ide', [toWorkspaceFolder(cloudFolder)]),
			onDidChangeWorkspaceFolders: Event.None,
		});
		const projects = store.add(instantiation.createInstance(ProjectNavigationService));
		projects.selectProject(cloudFolder);
		instantiation.stub(IProjectNavigationService, projects);
		const ade = store.add(instantiation.createInstance(AdeProjectsService));
		instantiation.stub(IAdeProjectsService, ade);

		const storage = instantiation.get(IStorageService);
		const bloatedCustom: Record<string, string> = {};
		for (let i = 0; i < 600; i++) {
			bloatedCustom[`aexus-codex:/saved-${i}`] = i === 599 ? 'Huge\n' + 'a'.repeat(35_000) : `Saved ${i}`;
		}
		storage.store(IDE_CUSTOM_SESSION_TITLES_STORAGE_KEY, JSON.stringify(bloatedCustom), StorageScope.PROFILE, StorageTarget.USER);
		storage.store(IDE_SESSIONS_SWR_CACHE_STORAGE_KEY, JSON.stringify({
			[cloudFolder.toString()]: {
				engines: [{ id: 'aexus-codex', name: 'Codex', description: '' }],
				sessions: [{
					engineId: 'aexus-codex',
					engineName: 'Codex',
					resource: 'aexus-codex:/cached-oversized',
					projectUri: cloudFolder.toString(),
					label: 'SWR\n' + 'b'.repeat(35_000),
					updated: 1000,
				}],
				updatedAt: Date.now(),
			},
		}), StorageScope.WORKSPACE, StorageTarget.MACHINE);

		const titleBatchEmitter = store.add(new Emitter<readonly URI[]>());
		const titles = new Map<string, string>();
		const customKeys = new Set<string>();
		const visibleRes = URI.parse('aexus-codex:/visible-1');
		instantiation.stub(IAdeSessionsService, {
			onDidChangeEngines: Event.None,
			onDidChangeSessions: Event.None,
			onDidChangeSessionTitles: titleBatchEmitter.event,
			getSessionTitle: (res: URI) => titles.get(res.toString()),
			isCustomSessionTitle: (res: URI) => customKeys.has(res.toString()),
			getIcon: () => undefined,
			getEngineName: () => 'Codex',
			getEngines: async () => [{ id: 'aexus-codex', name: 'Codex', description: '' }],
			probeEnginesForProject: async () => ({ engines: [{ id: 'aexus-codex', name: 'Codex', description: '' }] }),
			list: async () => [{ engineId: 'aexus-codex', resource: visibleRes, projectUri: cloudFolder, label: 'Initial Label', updated: 2000 }],
			create: async () => { throw new Error('unused'); },
			rename: async () => undefined,
			delete: async () => undefined,
		});
		instantiation.stub(IAdeCloudHostBackendService, { onDidChangeHosts: Event.None, listHosts: async () => [] });
		const dummyContainer = new class extends mock<ViewContainer>() { override readonly id = IDE_SESSIONS_CONTAINER_ID; }();
		instantiation.stub(IViewDescriptorService, {
			getViewLocationById: () => ViewContainerLocation.AuxiliaryBar,
			onDidChangeLocation: Event.None,
			getViewDescriptorById: () => null,
			getViewContainerByViewId: () => dummyContainer,
			getDefaultContainerById: () => dummyContainer,
			getViewContainerModel: () => new class extends mock<IViewContainerModel>() {
				override readonly title = 'Sessions';
				override readonly onDidChangeContainerInfo = Event.None;
			}(),
		});
		trackSessionEditors(instantiation);
		instantiation.stub(IListService, store.add(new ListService()));

		class TestBatchPane extends IdeSessionsViewPane {
			renderInto(parent: HTMLElement): void {
				parent.style.width = '340px';
				parent.style.height = '480px';
				this.mountProject(parent, append(parent, $('button.ade-project-tab')));
				this.layoutProject(480, 340);
			}
		}

		const pane = store.add(instantiation.createInstance(TestBatchPane, { id: IDE_SESSIONS_VIEW_ID, title: 'Sessions' }));

		// Verify auto-compaction on load for both customTitles and SWR cache.
		const compactedTitles = JSON.parse(storage.get(IDE_CUSTOM_SESSION_TITLES_STORAGE_KEY, StorageScope.PROFILE)!) as Record<string, string>;
		assert.strictEqual(Object.keys(compactedTitles).length, 500, 'Bloated customTitles must compact to <= 500 entries on load');
		assert.ok(compactedTitles['aexus-codex:/saved-599'].length <= MAX_SESSION_TITLE_LENGTH, 'Oversized custom title must compact to <= 240 chars');
		assert.strictEqual(compactedTitles['aexus-codex:/saved-599'].includes('\n'), false);

		const compactedSwr = JSON.parse(storage.get(IDE_SESSIONS_SWR_CACHE_STORAGE_KEY, StorageScope.WORKSPACE)!) as Record<string, { sessions: Array<{ label: string }> }>;
		assert.ok(compactedSwr[cloudFolder.toString()].sessions[0].label.length <= MAX_SESSION_TITLE_LENGTH, 'Oversized SWR cache label must compact on load');

		const host = append(document.body, $('.ide-sessions-batch-host.monaco-workbench'));
		store.add({ dispose: () => host.remove() });
		pane.renderInto(host);
		await pane.refreshSessions(true);

		let storeCalls = 0;
		const origStore = storage.store.bind(storage);
		const patchedStore: typeof storage.store = (...args) => {
			storeCalls++;
			return origStore(...args);
		};
		storage.store = patchedStore;
		store.add({ dispose: () => { storage.store = origStore; } });

		// Fire a 1,000-session non-custom catalog batch (none matching active project).
		const batch: URI[] = [];
		for (let i = 0; i < 1000; i++) {
			const res = URI.parse(`aexus-codex:/foreign-${i}`);
			titles.set(res.toString(), `Foreign Catalog Title ${i}`);
			batch.push(res);
		}
		titleBatchEmitter.fire(batch);

		assert.strictEqual(storeCalls, 0, '1,000 non-custom catalog titles must cause 0 storage.store calls');
		const afterCustom = JSON.parse(storage.get(IDE_CUSTOM_SESSION_TITLES_STORAGE_KEY, StorageScope.PROFILE)!) as Record<string, string>;
		assert.strictEqual(afterCustom['aexus-codex:/foreign-0'], undefined, 'Non-custom catalog titles must not pollute customSessionTitles');

		// Fire another batch that updates the visible session (non-custom) -> updates DOM label once without polluting customSessionTitles.
		titles.set(visibleRes.toString(), 'Updated Visible Catalog Title');
		titleBatchEmitter.fire([visibleRes, ...batch.slice(0, 50)]);
		assert.strictEqual(
			host.querySelector<HTMLElement>('.aexus-ide-session-row .aexus-ide-session-title')?.textContent,
			'Updated Visible Catalog Title',
		);
		const afterVisibleCustom = JSON.parse(storage.get(IDE_CUSTOM_SESSION_TITLES_STORAGE_KEY, StorageScope.PROFILE)!) as Record<string, string>;
		assert.strictEqual(afterVisibleCustom[visibleRes.toString()], undefined);

		// Optimistic pending rename followed by failure rollback updates DOM both ways with 0 customTitles storage pollution.
		assert.strictEqual(storeCalls, 0);
		titles.set(visibleRes.toString(), 'Optimistic Failed Rename');
		titleBatchEmitter.fire([visibleRes]);
		assert.strictEqual(
			host.querySelector<HTMLElement>('.aexus-ide-session-row .aexus-ide-session-title')?.textContent,
			'Optimistic Failed Rename',
		);
		assert.strictEqual(storeCalls, 0, 'Optimistic pending rename must not persist to customTitles');
		titles.set(visibleRes.toString(), 'Updated Visible Catalog Title');
		titleBatchEmitter.fire([visibleRes]);
		assert.strictEqual(
			host.querySelector<HTMLElement>('.aexus-ide-session-row .aexus-ide-session-title')?.textContent,
			'Updated Visible Catalog Title',
			'Failed rename rollback must revert sidebar label cleanly',
		);
		assert.strictEqual(storeCalls, 0, 'Failed rename rollback must trigger 0 customTitles writes');
		const afterRollbackCustom = JSON.parse(storage.get(IDE_CUSTOM_SESSION_TITLES_STORAGE_KEY, StorageScope.PROFILE)!) as Record<string, string>;
		assert.strictEqual(afterRollbackCustom[visibleRes.toString()], undefined);
	});
});
