/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import '../../../../browser/actions/listCommands.js';
import '../../browser/media/explorerviewlet.css';
import '../../../ade/browser/media/adeSidebarDeck.css';
import { ElementsDragAndDropData, NativeDragAndDropData } from '../../../../../base/browser/ui/list/listView.js';
import { DeferredPromise, timeout } from '../../../../../base/common/async.js';
import { Codicon } from '../../../../../base/common/codicons.js';
import { Emitter, Event } from '../../../../../base/common/event.js';
import { isMacintosh } from '../../../../../base/common/platform.js';
import { mainWindow } from '../../../../../base/browser/window.js';
import { ThemeIcon } from '../../../../../base/common/themables.js';
import { ensureNoDisposablesAreLeakedInTestSuite, toResource } from '../../../../../base/test/common/utils.js';
import { ExplorerItem } from '../../common/explorerModel.js';
import { LexicographicOptions, SortOrder } from '../../common/files.js';
import { IAdeSessionsService } from '../../../ade/browser/adeSessionsService.js';
import { IAdeProjectsService } from '../../../ade/common/ade.js';
import { IProjectTerminalService } from '../../../terminal/browser/projectTerminalService.js';
import { ADE_SESSION_TREE_KEY, AdeSessionSelection, AdeSessionTree } from '../../../ade/browser/adeSessionTree.js';
import { IStorageService, StorageScope, StorageTarget } from '../../../../../platform/storage/common/storage.js';
import { IUriIdentityService } from '../../../../../platform/uriIdentity/common/uriIdentity.js';
import { IProjectNavigationService } from '../../browser/projectNavigationService.js';
import { IViewsService } from '../../../../services/views/common/viewsService.js';
import { ExplorerView, getContext, shouldPreserveWorkspaceNameCase } from '../../browser/views/explorerView.js';
import { listInvalidItemForeground } from '../../../../../platform/theme/common/colorRegistry.js';
import { CompressedNavigationController, ExplorerDataSource, ExplorerFindProvider, FileDragAndDrop, FilesFilter, FilesRenderer, FileSorter, ICompressedNavigationController, SessionExplorerItem } from '../../browser/views/explorerViewer.js';
import * as dom from '../../../../../base/browser/dom.js';
import { DisposableStore, toDisposable } from '../../../../../base/common/lifecycle.js';
import { provideDecorations } from '../../browser/views/explorerDecorationsProvider.js';
import { TestConfigurationService } from '../../../../../platform/configuration/test/common/testConfigurationService.js';
import { NullFilesConfigurationService, TestContextService, TestFileService } from '../../../../test/common/workbenchTestServices.js';
import { TestEditorInput, TestEditorService, TestEnvironmentService, workbenchInstantiationService } from '../../../../test/browser/workbenchTestServices.js';
import { URI } from '../../../../../base/common/uri.js';
import { IWorkspace, IWorkspaceContextService, WorkbenchState } from '../../../../../platform/workspace/common/workspace.js';
import { testWorkspace } from '../../../../../platform/workspace/test/common/testWorkspace.js';
import { joinPath } from '../../../../../base/common/resources.js';
import { mock } from '../../../../../base/test/common/mock.js';
import { FuzzyScore } from '../../../../../base/common/filters.js';
import { IClipboardService } from '../../../../../platform/clipboard/common/clipboardService.js';
import { CommandsRegistry } from '../../../../../platform/commands/common/commands.js';
import { TestClipboardService } from '../../../../../platform/clipboard/test/common/testClipboardService.js';
import { IContextMenuMenuDelegate, IContextMenuService } from '../../../../../platform/contextview/browser/contextView.js';
import { IListService, WorkbenchCompressibleAsyncDataTree } from '../../../../../platform/list/browser/listService.js';
import { IOpenerService } from '../../../../../platform/opener/common/opener.js';
import { IViewDescriptorService, ViewContainerLocation } from '../../../../common/views.js';
import { IEditorResolverService } from '../../../../services/editor/common/editorResolverService.js';
import { IEditorService } from '../../../../services/editor/common/editorService.js';
import { IHostService } from '../../../../services/host/browser/host.js';
import { IExplorerService } from '../../browser/files.js';
import { ResourceLabels } from '../../../../browser/labels.js';
import { hasKey } from '../../../../../base/common/types.js';

class TestExplorerView extends ExplorerView {
	renderForTesting(container: HTMLElement): void {
		this.renderBody(container);
	}
}

suite('Files - ExplorerView', () => {

	const $ = dom.$;

	const ds = ensureNoDisposablesAreLeakedInTestSuite();

	const fileService = new TestFileService();
	const configService = new TestConfigurationService();


	function createStat(this: any, path: string, name: string, isFolder: boolean, hasChildren: boolean, size: number, mtime: number, isSymLink = false, isUnknown = false): ExplorerItem {
		return new ExplorerItem(toResource.call(this, path), fileService, configService, NullFilesConfigurationService, undefined, isFolder, isSymLink, false, false, name, mtime, isUnknown);
	}

	test('getContext', async function () {
		const d = new Date().getTime();
		const s1 = createStat.call(this, '/', '/', true, false, 8096, d);
		const s2 = createStat.call(this, '/path', 'path', true, false, 8096, d);
		const s3 = createStat.call(this, '/path/to', 'to', true, false, 8096, d);
		const s4 = createStat.call(this, '/path/to/stat', 'stat', false, false, 8096, d);
		const noNavigationController = { getCompressedNavigationController: (stat: ExplorerItem) => undefined };

		assert.deepStrictEqual(getContext([s1], [s2, s3, s4], true, noNavigationController), [s2, s3, s4]);
		assert.deepStrictEqual(getContext([s1], [s1, s3, s4], true, noNavigationController), [s1, s3, s4]);
		assert.deepStrictEqual(getContext([s1], [s3, s1, s4], false, noNavigationController), [s1]);
		assert.deepStrictEqual(getContext([], [s3, s1, s4], false, noNavigationController), []);
		assert.deepStrictEqual(getContext([], [s3, s1, s4], true, noNavigationController), [s3, s1, s4]);
	});

	async function sessionExplorer(...projects: URI[]) {
		const inst = workbenchInstantiationService({
			contextService: () => new TestContextService(projects.length ? testWorkspace(...projects) : undefined),
			configurationService: () => new TestConfigurationService({ workbench: { tree: { renderIndentGuides: 'always' } }, explorer: {
				autoReveal: false, compactFolders: true, enableDragAndDrop: true, expandSingleFolderWorkspaces: true,
				fileNesting: { enabled: false }, decorations: { colors: true, badges: true },
			} }),
		}, ds);
		const roots = inst.get(IWorkspaceContextService).getWorkspace().folders.map(folder => new ExplorerItem(folder.uri, fileService, configService, NullFilesConfigurationService, undefined, true));
		const [root] = roots;
		inst.get(IProjectNavigationService).setShowSessions(root.resource, true);
		const entries = ['parent', 'child', 'leaf', 'second', 'secondChild'].map(label => ({
			label, resource: URI.parse('aexus-pi:/' + label), projectUri: root.resource, engineId: 'aexus-pi', running: label === 'child',
		}));
		const storage = inst.get(IStorageService);
		new AdeSessionSelection(storage).add(entries);
		const outline = () => new AdeSessionTree(entries, storage, inst.get(IUriIdentityService));
		const [parent, child, leaf, second, secondChild] = entries.map(e => e.resource.toString());
		outline().move(child, parent, 'inside');
		outline().move(leaf, child, 'inside');
		outline().move(secondChild, second, 'inside');
		storage.store(ExplorerView.TREE_VIEW_STATE_STORAGE_KEY, JSON.stringify({ expanded: [], focus: [], selection: [] }), StorageScope.WORKSPACE, StorageTarget.MACHINE);
		const opened: string[] = [];
		let catalogs = 0;
		const menu: string[] = [];
		const engines = ds.add(new Emitter<void>());
		const changed = ds.add(new Emitter<void>());
		const editorChanged = ds.add(new Emitter<void>());
		inst.stub(IEditorService, 'onDidActiveEditorChange', editorChanged.event);
		let icon: URI | ThemeIcon = URI.file('/icons/light.svg');
		const setIcon = (value: URI | ThemeIcon) => { icon = value; engines.fire(); };
		inst.stub(IAdeSessionsService, {
			onDidChangeSessions: changed.event, onDidChangeEngines: engines.event, getIcon: () => icon,
			catalog: async () => { catalogs++; return entries; },
			openNativeEditor: async (_engine, _project, target) => { opened.push(target!.resource.toString()); return true; },
		});
		inst.stub(IExplorerService, {
			roots, registerView: () => { }, findClosest: () => root, findClosestRoot: () => root,
			sortOrderConfiguration: { sortOrder: SortOrder.Default, lexicographicOptions: LexicographicOptions.Default, reverse: false },
			isEditable: () => false, getEditable: () => undefined, getEditableData: () => undefined, isCut: () => false,
		});
		inst.stub(IViewDescriptorService, { onDidChangeLocation: Event.None, getViewLocationById: () => ViewContainerLocation.Sidebar });
		inst.stub(IViewsService, { getViewWithId: () => null });
		inst.stub(IContextMenuService, { showContextMenu: delegate => menu.push(...delegate.getActions!().map(a => a.id)) });
		inst.stub(IEditorResolverService, { getEditors: () => [] });
		inst.stub(IClipboardService, new TestClipboardService());
		inst.stubInstance(FilesFilter, { onDidChange: Event.None, filter: () => true, dispose: () => { } });
		inst.stubInstance(ExplorerFindProvider, { isShowingFilterResults: () => false, highlightTree: { get: () => 0, isMatch: () => false } });
		const view = ds.add(inst.createInstance(TestExplorerView, {
			id: 'testExplorerSessions', title: 'Explorer', delegate: { willOpenElement: () => { }, didOpenElement: () => { } },
		}));
		const container = dom.append(document.body, $('.monaco-workbench'));
		ds.add(toDisposable(() => container.remove()));
		view.renderForTesting(container);
		const tree = Reflect.get(view, 'tree') as WorkbenchCompressibleAsyncDataTree<ExplorerItem | ExplorerItem[], ExplorerItem, FuzzyScore>;
		// AsyncDataTree owns the find controller but does not dispose its filter.
		ds.add(Reflect.get(tree, 'findController').filter);
		tree.layout(400, 400);
		view.setVisible(true);
		await view.setTreeInput();
		const first = () => tree.getNode(root).children[0].element as SessionExplorerItem;
		const row = (name: string) => container.querySelector<HTMLElement>(`.explorer-session[title="${name}"]`)!;
		const click = async (name: string | HTMLElement, detail = 1) => {
			for (const type of ['mousedown', 'mouseup', 'click', ...(detail === 2 ? ['dblclick'] : [])]) {
				const target = typeof name === 'string' ? row(name) : name;
				target.dispatchEvent(new MouseEvent(type, { bubbles: true, detail, view: dom.getWindow(container) }));
			}
			await timeout(0);
		};
		return { inst, view, tree, container, roots, root, first, row, outline, opened, menu, parent, leaf, second, setIcon, changed, editorChanged, click, catalogs: () => catalogs, snapshot: () => storage.get(ADE_SESSION_TREE_KEY, StorageScope.PROFILE) };
	}

	test('Explorer selects the project for sessions and new terminals without a visible Sessions pane', async () => {
		const { inst, tree, container, roots: [alpha, beta], click } = await sessionExplorer(URI.file('/Alpha'), URI.file('/Beta'));
		const navigation = inst.get(IProjectNavigationService);
		const ade = inst.get(IAdeProjectsService);
		const terminals = inst.get(IProjectTerminalService);
		const assertSelected = (project: ExplorerItem) => {
			assert.strictEqual(navigation.selectedProject?.uri.toString(), project.resource.toString());
			assert.strictEqual(ade.selectedProject?.uri.toString(), project.resource.toString());
			assert.strictEqual(terminals.currentProject?.uri.toString(), project.resource.toString());
		};
		const rootRow = () => container.querySelector<HTMLElement>('.project-root')!;
		tree.setSelection([beta], new KeyboardEvent('keydown'));
		assertSelected(beta);
		await click(rootRow());
		assertSelected(alpha);
		assert.ok(tree.isCollapsed(alpha), 'first click only selects');
		ade.selectProject(beta.resource);
		await click(rootRow());
		assertSelected(alpha);
		assert.ok(!tree.isCollapsed(alpha), 'second click expands');
		tree.setFocus([beta], new KeyboardEvent('keydown', { key: 'ArrowDown' }));
		assertSelected(beta);
		await click('leaf');
		assertSelected(alpha);
	});

	test('external project changes replace a stale highlight without opening, focusing or expanding a root', async () => {
		const { inst, tree, container, roots: [alpha, beta], click } = await sessionExplorer(URI.file('/Alpha'), URI.file('/Beta'));
		const navigation = inst.get(IProjectNavigationService);
		navigation.selectProject(beta.resource);
		assert.deepStrictEqual(tree.getSelection(), []);
		await click(container.querySelector<HTMLElement>('.project-root')!);
		assert.deepStrictEqual(tree.getSelection(), [alpha]);
		tree.getHTMLElement().blur();
		const focus = dom.getActiveElement();
		let opens = 0;
		ds.add(tree.onDidOpen(() => opens++));
		navigation.selectProject(beta.resource);
		assert.deepStrictEqual(tree.getSelection().map(item => item.resource), [beta.resource]);
		assert.strictEqual(dom.getActiveElement(), focus);
		assert.ok(tree.isCollapsed(alpha) && tree.isCollapsed(beta));
		assert.strictEqual(opens, 0);
		tree.setSelection([alpha, beta], new MouseEvent('click', { ctrlKey: true }));
		assert.deepStrictEqual(tree.getSelection(), [alpha, beta], 'Explorer selection must not overwrite itself');
	});

	test('opening a session for the already selected project replaces a restored file highlight', async () => {
		const { inst, view, tree, roots: [beta, alpha], editorChanged } = await sessionExplorer(URI.file('/Beta'), URI.file('/Alpha'));
		const navigation = inst.get(IProjectNavigationService);
		const editors = inst.get(IEditorService) as TestEditorService;
		const file = new ExplorerItem(joinPath(alpha.resource, 'one.txt'), fileService, configService, NullFilesConfigurationService, alpha);
		alpha.fetchChildren = () => [file];
		await tree.expand(alpha);
		navigation.selectProject(beta.resource);
		view.autoReveal = true;
		inst.stub(IExplorerService, 'select', async (uri: URI) => {
			if (uri.toString() === file.resource.toString()) { tree.setSelection([file]); }
		});
		editors.activeEditor = ds.add(new TestEditorInput(file.resource, 'file'));
		editorChanged.fire();
		assert.deepStrictEqual(tree.getSelection(), [file]);

		const focus = dom.getActiveElement();
		let opens = 0;
		ds.add(tree.onDidOpen(() => opens++));
		navigation.selectProject(beta.resource);
		assert.deepStrictEqual(tree.getSelection(), [file]);
		editors.activeEditor = ds.add(new TestEditorInput(URI.parse('aexus-codex:/two-lead'), 'workbench.input.chatSession'));
		editorChanged.fire();
		assert.deepStrictEqual(tree.getSelection().map(item => item.resource), [beta.resource]);
		assert.strictEqual(dom.getActiveElement(), focus);
		assert.ok(!tree.isCollapsed(alpha) && tree.isCollapsed(beta));
		assert.strictEqual(opens, 0);
	});

	test('arrow navigation moves the project highlight without opening items or breaking range selection', async () => {
		const { inst, tree, container, roots: [alpha, beta], click } = await sessionExplorer(URI.file('/Alpha'), URI.file('/Beta'));
		inst.stub(IListService, { lastFocusedList: tree });
		const navigate = async (id: string) => {
			inst.invokeFunction(CommandsRegistry.getCommand(id)!.handler);
			await timeout(0);
		};
		await click(container.querySelector<HTMLElement>('.project-root')!);
		let opens = 0;
		ds.add(tree.onDidOpen(() => opens++));
		await navigate('list.focusDown');
		tree.getHTMLElement().blur();
		assert.deepStrictEqual(tree.getSelection(), [beta]);
		assert.strictEqual(container.querySelector('.monaco-list-row.selected .project-root .label-name')?.textContent, beta.name);
		assert.strictEqual(inst.get(IProjectTerminalService).currentProject?.uri.path, beta.resource.path);
		await tree.expand(alpha);
		await navigate('list.focusUp');
		assert.ok(tree.getFocus()[0] instanceof SessionExplorerItem);
		assert.deepStrictEqual(tree.getSelection(), tree.getFocus());
		assert.strictEqual(opens, 0);
		await navigate('list.expandSelectionDown');
		assert.deepStrictEqual(tree.getSelection().map(item => item.root), [alpha, beta]);
	});

	test('Show Sessions updates mounted engine icons on theme changes without rescanning', async () => {
		const { row, setIcon, catalogs } = await sessionExplorer();
		const before = catalogs();
		const icon = row('child').querySelector<HTMLElement>('.ade-project-session-engine')!;
		assert.ok(icon.style.backgroundImage.includes('light.svg'));
		setIcon(URI.file('/icons/dark.svg'));
		assert.ok(icon.style.backgroundImage.includes('dark.svg'));
		setIcon(Codicon.terminal);
		assert.strictEqual(icon.style.backgroundImage, '');
		assert.ok(icon.classList.contains('codicon-terminal'));
		setIcon(URI.file('/icons/light.svg'));
		assert.ok(!icon.classList.contains('codicon-terminal'));
		assert.strictEqual(catalogs(), before);
	});

	test('Show Sessions renders the outline and handles single and double clicks without refreshing its own writes', async () => {
		const { row, tree, first, outline, opened, parent, leaf, catalogs, click } = await sessionExplorer();
		const view = dom.getWindow(row('parent'));
		const assertArrowHidden = (name: string) => {
			const item = row(name).closest('.monaco-list-row')!;
			const twistie = item.querySelector<HTMLElement>('.monaco-tl-twistie')!;
			assert.strictEqual(view.getComputedStyle(twistie).visibility, 'hidden');
			assert.strictEqual(view.getComputedStyle(twistie).width, '0px');
			assert.strictEqual(item.querySelector('.explorer-session-count'), null);
		};
		for (const name of ['parent', 'child', 'leaf']) { assertArrowHidden(name); }
		assert.ok(row('child').querySelector('.explorer-session-activity.running'));
		const guides = (name: string) => row(name).closest('.monaco-list-row')!.querySelectorAll('.monaco-tl-indent > .indent-guide').length;
		assert.deepStrictEqual(['parent', 'child', 'leaf'].map(guides), [1, 2, 3]);
		const left = (name: string) => row(name).querySelector('.explorer-session-title')!.getBoundingClientRect().left;
		assert.ok(left('parent') < left('child'));
		assert.strictEqual(left('child') - left('parent'), left('leaf') - left('child'));
		const before = catalogs();
		await click('parent');
		assert.ok(tree.isCollapsed(first()) && outline().get(parent).collapsed);
		assertArrowHidden('parent');
		await click('parent');
		assert.ok(!tree.isCollapsed(first()) && !outline().get(parent).collapsed);
		await click('leaf');
		assert.strictEqual(tree.getSelection()[0].resource.toString(), leaf);
		assert.deepStrictEqual(opened, []);
		await click('leaf', 2);
		await click('parent');
		await timeout(200);
		await click('parent', 2);
		assert.deepStrictEqual(opened, [leaf, parent]);
		assert.strictEqual(tree.isCollapsed(first()), false);
		assert.strictEqual(outline().get(parent).collapsed, false);
		assert.strictEqual(catalogs(), before);
	});

	test('Show Sessions preserves both parent double clicks across a refresh between clicks', async () => {
		const { view, tree, root, row, outline, opened, parent, second, changed, click, catalogs } = await sessionExplorer();
		const before = catalogs();
		await click('parent');
		await click('parent', 2);
		changed.fire();
		await timeout(270);
		assert.strictEqual(catalogs(), before, 'automatic refresh waits for the click sequence to end');

		const firstClick = click('second');
		changed.fire();
		await view.refresh(true, root);
		await firstClick;
		assert.strictEqual(outline().get(second).collapsed, true);
		assert.strictEqual(row('secondChild'), null);
		await click('second', 2);
		await timeout(400);
		assert.deepStrictEqual(opened, [parent, second]);
		for (const { element } of tree.getNode(root).children) {
			assert.ok(element instanceof SessionExplorerItem);
			assert.strictEqual(tree.isCollapsed(element), false);
			assert.strictEqual(outline().get(element.node.key).collapsed, false);
		}
		assert.ok(row('leaf') && row('secondChild'));
	});

	test('Show Sessions honors external collapse changes and collapseAll preserves the outline', async () => {
		const { view, tree, root, first, parent, outline, snapshot } = await sessionExplorer();
		const before = snapshot();
		view.collapseAll();
		await timeout(0);
		assert.strictEqual(snapshot(), before);
		await tree.expand(root);
		assert.strictEqual(tree.isCollapsed(first()), false);
		await view.setTreeInput();
		assert.strictEqual(tree.isCollapsed(first()), false);
		for (const collapsed of [true, false]) {
			outline().setCollapsed(parent, collapsed);
			const saved = snapshot();
			await timeout(200);
			assert.strictEqual(tree.isCollapsed(first()), collapsed);
			assert.strictEqual(snapshot(), saved);
		}
	});

	test('Show Sessions restores the focused project after collapseAll without saving stale workspace state', async () => {
		const { inst, view, root, tree, first, snapshot } = await sessionExplorer();
		inst.get(IProjectNavigationService).enterProject(root.resource);
		await view.setTreeInput();
		assert.strictEqual(tree.getInput(), root);
		const saved = snapshot();
		view.collapseAll();
		await timeout(0);
		assert.strictEqual(tree.isCollapsed(first()), true);
		assert.strictEqual(snapshot(), saved);
		await view.setTreeInput();
		assert.strictEqual(tree.isCollapsed(first()), false);
		assert.strictEqual(snapshot(), saved);
	});

	test('Show Sessions prevents topology changes through context actions and drops but allows project reordering', async () => {
		const { inst, root, first, row, menu } = await sessionExplorer();
		const view = dom.getWindow(row('parent'));
		row('parent').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, button: 2, view }));
		assert.deepStrictEqual(menu, ['session.open', 'session.rename', 'ade.categories', 'session.ask', 'session.hide']);
		const dnd = ds.add(inst.createInstance(FileDragAndDrop, () => false));
		const event = new DragEvent('dragover', { cancelable: true, clientX: -1, view });
		const other = new ExplorerItem(URI.file('/other'), fileService, configService, NullFilesConfigurationService, undefined, true);
		const file = new ExplorerItem(URI.file('/other/a'), fileService, configService, NullFilesConfigurationService, other);
		const session = first();
		assert.strictEqual(dnd.getDragURI(session), null);
		const mixed = new ElementsDragAndDropData([file, session]);
		dnd.onDragStart(mixed, event);
		assert.ok(event.defaultPrevented);
		const files = new ElementsDragAndDropData([file]);
		for (const [data, target] of [[mixed, other], [files, session], [files, root], [new NativeDragAndDropData(), root]] as const) {
			assert.strictEqual(dnd.onDragOver(data, target, 0, undefined, event), false);
			await dnd.drop(data, target, 0, undefined, event);
		}
		const reorder = dnd.onDragOver(new ElementsDragAndDropData([other]), root, 0, undefined, event);
		assert.ok(typeof reorder === 'object' && reorder.accept);
	});

	suite('context menu', () => {
		let view: TestExplorerView;
		let tree: WorkbenchCompressibleAsyncDataTree<ExplorerItem | ExplorerItem[], ExplorerItem, FuzzyScore>;
		let menu: IContextMenuMenuDelegate | undefined;
		let menuShown: Emitter<void>;
		let root: ExplorerItem;
		let folder: ExplorerItem;
		let first: ExplorerItem;
		let second: ExplorerItem;
		let target: ExplorerItem;
		let opened: ExplorerItem[];
		let controllers: Map<ExplorerItem, ICompressedNavigationController[]>;
		let refreshGate: DeferredPromise<void> | undefined;

		setup(async () => {
			const createItem = (path: string, isDirectory = false) => new ExplorerItem(URI.file(path), fileService, configService, NullFilesConfigurationService, undefined, isDirectory);
			root = createItem('/workspace', true);
			folder = createItem('/workspace/folder', true);
			first = createItem('/workspace/folder/first.txt');
			second = createItem('/workspace/folder/second.txt');
			target = createItem('/workspace/target.txt');
			root.addChild(folder);
			root.addChild(target);
			folder.addChild(first);
			folder.addChild(second);
			menu = undefined;
			menuShown = ds.add(new Emitter<void>());
			opened = [];
			controllers = new Map();
			refreshGate = undefined;

			const instantiationService = workbenchInstantiationService({
				configurationService: () => new TestConfigurationService({ explorer: { autoReveal: false, compactFolders: false } }),
			}, ds);
			instantiationService.stub(IViewDescriptorService, {
				onDidChangeLocation: Event.None,
				getViewLocationById: () => ViewContainerLocation.Sidebar,
			});
			instantiationService.stub(IAdeSessionsService, { onDidChangeSessions: Event.None });
			instantiationService.stub(IExplorerService, {
				roots: [root],
				registerView: () => { },
				findClosest: () => root,
				findClosestRoot: () => root,
				isEditable: () => false,
				getEditable: () => undefined,
			});
			instantiationService.stub(IClipboardService, new TestClipboardService());
			instantiationService.stub(IContextMenuService, {
				showContextMenu: delegate => {
					assert.ok(hasKey(delegate, { menuActionOptions: true }));
					menu = delegate;
					menuShown.fire();
				},
			});
			instantiationService.stub(IEditorResolverService, {
				getEditors: () => [],
			});
			instantiationService.stub(IOpenerService, {});

			view = ds.add(instantiationService.createInstance(TestExplorerView, {
				id: 'testExplorerContextMenu',
				title: 'Explorer',
				delegate: { willOpenElement: () => { }, didOpenElement: () => { } },
			}));

			const container = dom.append(document.body, $('.explorer-context-menu-test'));
			ds.add(toDisposable(() => container.remove()));
			tree = ds.add(instantiationService.createInstance(WorkbenchCompressibleAsyncDataTree<ExplorerItem | ExplorerItem[], ExplorerItem, FuzzyScore>,
				'ExplorerContextMenuTest', container,
				{ getHeight: () => 20, getTemplateId: () => 'test' },
				{ isIncompressible: item => !item.isDirectory },
				[{
					templateId: 'test',
					renderTemplate: container => container,
					renderElement: (node, _index, container) => {
						container.textContent = node.element.name;
						container.dataset.resource = node.element.resource.toString();
					},
					renderCompressedElements: (node, _index, container) => {
						container.textContent = node.element.elements.map(item => item.name).join('/');
						container.dataset.resource = node.element.elements.at(-1)!.resource.toString();
					},
					disposeTemplate: () => { },
				}],
				{
					hasChildren: item => Array.isArray(item) || item.children.size > 0,
					getChildren: async item => {
						await refreshGate?.p;
						return Array.isArray(item) ? item : [...item.children.values()];
					},
				},
				{
					compressionEnabled: false,
					collapseByDefault: () => false,
					accessibilityProvider: { getAriaLabel: item => item.name, getWidgetAriaLabel: () => 'Explorer' },
					identityProvider: { getId: item => item.resource.toString() },
				}));
			tree.layout(300, 400);
			await tree.setInput(root);
			await tree.expand(folder);
			ds.add(tree.onDidOpen(e => {
				if (e.element) {
					opened.push(e.element);
				}
			}));

			instantiationService.stubInstance(WorkbenchCompressibleAsyncDataTree<ExplorerItem | ExplorerItem[], ExplorerItem, FuzzyScore>, tree);
			instantiationService.stubInstance(ResourceLabels, { dispose: () => { } });
			instantiationService.stubInstance(FilesFilter, { onDidChange: Event.None, dispose: () => { } });
			instantiationService.stubInstance(ExplorerFindProvider, { isShowingFilterResults: () => false });
			instantiationService.stubInstance(ExplorerDataSource, {});
			instantiationService.stubInstance(FileSorter, {});
			instantiationService.stubInstance(FileDragAndDrop, {});
			instantiationService.stubInstance(FilesRenderer, {
				getCompressedNavigationController: item => controllers.get(item),
				dispose: () => { },
			});
			view.renderForTesting(container);
		});

		test('waits for a newly queued tree refresh before selecting a folder', async () => {
			view.setVisible(true);
			await view.setTreeInput();
			tree.setFocus([target]);
			tree.setSelection([target]);
			refreshGate = new DeferredPromise<void>();
			const refresh = view.setTreeInput();
			let selected = false;
			const selection = view.selectResource(folder.resource, 'force').then(() => { selected = true; });
			await timeout(0);
			const selectedBeforeRefresh = selected;
			await refreshGate.complete();
			await Promise.all([refresh, selection]);
			assert.deepStrictEqual({
				selectedBeforeRefresh,
				focus: tree.getFocus().map(item => item.resource),
				selection: tree.getSelection().map(item => item.resource),
			}, {
				selectedBeforeRefresh: false,
				focus: [folder.resource],
				selection: [folder.resource],
			});
		});

		test('preserves folder selection after reopening a hidden Explorer', async () => {
			view.setVisible(true);
			await view.setTreeInput();
			tree.setFocus([target]);
			tree.setSelection([target]);
			view.setVisible(false);
			refreshGate = new DeferredPromise<void>();
			view.setVisible(true);
			let selected = false;
			const selection = view.selectResource(folder.resource, 'force').then(() => { selected = true; });
			await timeout(0);
			const selectedBeforeRefresh = selected;
			await refreshGate.complete();
			await selection;
			assert.deepStrictEqual({
				selectedBeforeRefresh,
				focus: tree.getFocus().map(item => item.resource),
				selection: tree.getSelection().map(item => item.resource),
			}, {
				selectedBeforeRefresh: false,
				focus: [folder.resource],
				selection: [folder.resource],
			});
		});

		function getContextMenuTarget(item: ExplorerItem | null): HTMLElement {
			if (!item) {
				return tree.getHTMLElement();
			}

			const element = Array.from(tree.getHTMLElement().querySelectorAll<HTMLElement>('[data-resource]')).find(element => element.dataset.resource === item.resource.toString());
			assert.ok(element);
			return element;
		}

		async function showContextMenu(item: ExplorerItem | null, browserEvent: UIEvent = new MouseEvent('contextmenu', { button: 2, bubbles: true })): Promise<void> {
			tree.setFocus(item ? [item] : []);
			const shown = Event.toPromise(menuShown.event);
			getContextMenuTarget(item).dispatchEvent(browserEvent);
			await shown;
		}

		async function showKeyboardContextMenu(item: ExplorerItem): Promise<void> {
			const event = new KeyboardEvent('keyup', { key: 'F10', shiftKey: true, bubbles: true });
			// StandardKeyboardEvent reads the legacy keyCode, which some browsers ignore in KeyboardEventInit.
			Object.defineProperty(event, 'keyCode', { get: () => 121 });
			await showContextMenu(item, event);
		}

		function assertContext(expected: ExplorerItem[], clicked: ExplorerItem): void {
			assert.deepStrictEqual({
				selection: tree.getSelection().map(item => item.resource),
				commandTargets: view.getContext(true).map(item => item.resource),
				menuTarget: menu?.menuActionOptions?.arg,
				menuSelection: menu?.getActionsContext?.(),
				opened: opened.map(item => item.resource),
			}, {
				selection: expected.map(item => item.resource),
				commandTargets: expected.map(item => item.resource),
				menuTarget: clicked.resource,
				menuSelection: expected.map(item => item.resource),
				opened: [],
			});
		}

		for (const selectionSize of [0, 1, 2]) {
			test(`selects an unselected item with ${selectionSize} previously selected items`, async () => {
				tree.setSelection([first, second].slice(0, selectionSize));

				await showContextMenu(target);

				assertContext([target], target);
			});
		}

		for (const selectionSize of [1, 2]) {
			test(`preserves ${selectionSize} selected items when the target belongs to the selection`, async () => {
				const selection = [first, second].slice(0, selectionSize);
				tree.setSelection(selection);

				await showContextMenu(first);

				assertContext(selection, first);
			});
		}

		test('replaces a selection hidden in a collapsed folder', async () => {
			tree.setSelection([first, second]);
			tree.collapse(folder);
			assert.deepStrictEqual(tree.getSelection(), [first, second]);

			await showContextMenu(target);

			assertContext([target], target);
		});

		test('keeps the compressed-folder navigation target when replacing the selection', async () => {
			const parent = new ExplorerItem(URI.file('/workspace/compact'), fileService, configService, NullFilesConfigurationService, root, true);
			const child = new ExplorerItem(URI.file('/workspace/compact/child'), fileService, configService, NullFilesConfigurationService, parent, true);
			root.addChild(parent);
			parent.addChild(child);
			tree.updateOptions({ compressionEnabled: true });
			await tree.updateChildren(root);
			const controller = new class extends mock<ICompressedNavigationController>() {
				override readonly current = parent;
				override readonly items = [parent, child];
				override readonly index = 0;
				override readonly count = 2;
			};
			controllers.set(parent, [controller]);
			controllers.set(child, [controller]);
			tree.setSelection([first, second]);

			await showContextMenu(child);

			assert.deepStrictEqual({
				selection: tree.getSelection(),
				commandTargets: view.getContext(true),
				menuTarget: menu?.menuActionOptions?.arg,
			}, {
				selection: [child],
				commandTargets: [parent],
				menuTarget: parent.resource,
			});
		});

		test('selects the keyboard context-menu target without opening it', async () => {
			tree.setSelection([first, second]);

			await showKeyboardContextMenu(target);

			assertContext([target], target);
		});

		test('preserves multi-selection for a keyboard context menu on a selected item', async () => {
			tree.setSelection([first, second]);

			await showKeyboardContextMenu(first);

			assertContext([first, second], first);
		});

		test('preserves the selection when cancelling the context menu', async () => {
			tree.setSelection([first, second]);

			await showContextMenu(first);
			menu?.onHide?.(true);

			assertContext([first, second], first);
		});

		test('keeps the newly selected target when cancelling the context menu', async () => {
			tree.setSelection([first, second]);

			await showContextMenu(target);
			menu?.onHide?.(true);

			assertContext([target], target);
		});

		test('leaves the selection unchanged for an editable input', () => {
			tree.setSelection([first, second]);

			const input = dom.append(getContextMenuTarget(target), $('input'));
			input.dispatchEvent(new MouseEvent('contextmenu', { button: 2, bubbles: true }));

			assert.deepStrictEqual({ selection: tree.getSelection(), menu }, { selection: [first, second], menu: undefined });
		});

		test('preserves the background context menu', async () => {
			tree.setSelection([first, second]);

			await showContextMenu(null);

			assert.deepStrictEqual({
				selection: tree.getSelection(),
				menuTarget: menu?.menuActionOptions?.arg,
				menuSelection: menu?.getActionsContext?.(),
			}, {
				selection: [first, second],
				menuTarget: root.resource,
				menuSelection: [],
			});
		});

		test('keeps bulk keyboard commands on the selection after deselecting the focused item', () => {
			tree.setSelection([first, second, target]);
			tree.setFocus([target]);
			tree.setSelection([first, second]);

			assert.deepStrictEqual(view.getContext(true), [first, second]);
		});
	});

	test('decoration provider', async function () {
		const d = new Date().getTime();
		const s1 = createStat.call(this, '/path', 'path', true, false, 8096, d);
		s1.error = new Error('A test error');
		const s2 = createStat.call(this, '/path/to', 'to', true, false, 8096, d, true);
		const s3 = createStat.call(this, '/path/to/stat', 'stat', false, false, 8096, d);
		assert.strictEqual(provideDecorations(s3), undefined);
		assert.deepStrictEqual(provideDecorations(s2), {
			tooltip: 'Symbolic Link',
			letter: '\u2937'
		});
		assert.deepStrictEqual(provideDecorations(s1), {
			tooltip: 'Unable to resolve workspace folder (A test error)',
			letter: '!',
			color: listInvalidItemForeground
		});

		const unknown = createStat.call(this, '/path/to/stat', 'stat', false, false, 8096, d, false, true);
		assert.deepStrictEqual(provideDecorations(unknown), {
			tooltip: 'Unknown File Type',
			letter: '?'
		});
	});

	test('preserves workspace name case only for user named workspaces', async function () {
		const untitledWorkspacesHome = TestEnvironmentService.untitledWorkspacesHome;
		function workspace(configuration: URI | null): IWorkspace {
			return { id: 'test', folders: [], configuration };
		}

		assert.deepStrictEqual({
			empty: shouldPreserveWorkspaceNameCase(WorkbenchState.EMPTY, workspace(null), TestEnvironmentService),
			folder: shouldPreserveWorkspaceNameCase(WorkbenchState.FOLDER, workspace(null), TestEnvironmentService),
			untitled: shouldPreserveWorkspaceNameCase(WorkbenchState.WORKSPACE, workspace(joinPath(untitledWorkspacesHome, '1234', 'workspace.json')), TestEnvironmentService),
			untitledDifferentCase: shouldPreserveWorkspaceNameCase(WorkbenchState.WORKSPACE, workspace(joinPath(untitledWorkspacesHome.with({ path: untitledWorkspacesHome.path.toUpperCase() }), '1234', 'workspace.json')), TestEnvironmentService),
			named: shouldPreserveWorkspaceNameCase(WorkbenchState.WORKSPACE, workspace(URI.file('/some/path/myWorkspace.code-workspace')), TestEnvironmentService),
		}, {
			empty: false,
			folder: true,
			untitled: false,
			untitledDifferentCase: false,
			named: true,
		});
	});

	test('compressed navigation controller', async function () {
		const container = $('.file');
		const label = $('.label');
		const labelName1 = $('.label-name');
		const labelName2 = $('.label-name');
		const labelName3 = $('.label-name');
		const d = new Date().getTime();
		const s1 = createStat.call(this, '/path', 'path', true, false, 8096, d);
		const s2 = createStat.call(this, '/path/to', 'to', true, false, 8096, d);
		const s3 = createStat.call(this, '/path/to/stat', 'stat', false, false, 8096, d);

		dom.append(container, label);
		dom.append(label, labelName1);
		dom.append(label, labelName2);
		dom.append(label, labelName3);
		const emitter = new Emitter<void>();

		const navigationController = new CompressedNavigationController('id', [s1, s2, s3], {
			container,
			templateDisposables: ds.add(new DisposableStore()),
			elementDisposables: ds.add(new DisposableStore()),
			contribs: [],
			// eslint-disable-next-line local/code-no-any-casts
			label: <any>{
				container: label,
				onDidRender: emitter.event
			},
		}, 1, false);

		ds.add(navigationController);

		assert.strictEqual(navigationController.count, 3);
		assert.strictEqual(navigationController.index, 2);
		assert.strictEqual(navigationController.current, s3);
		navigationController.next();
		assert.strictEqual(navigationController.current, s3);
		navigationController.previous();
		assert.strictEqual(navigationController.current, s2);
		navigationController.previous();
		assert.strictEqual(navigationController.current, s1);
		navigationController.previous();
		assert.strictEqual(navigationController.current, s1);
		navigationController.last();
		assert.strictEqual(navigationController.current, s3);
		navigationController.first();
		assert.strictEqual(navigationController.current, s1);
		navigationController.setIndex(1);
		assert.strictEqual(navigationController.current, s2);
		navigationController.setIndex(44);
		assert.strictEqual(navigationController.current, s2);
	});

	test('Cmd+Drag in Explorer triggers multi-file native drag-out on macOS without breaking plain internal drag', () => {
		const inst = workbenchInstantiationService({
			contextService: () => new TestContextService(testWorkspace(URI.file('/projects/Alpha'), URI.file('/projects/Beta'))),
		}, ds);
		const dragCalls: Array<string | readonly string[]> = [];
		const hostService = inst.get(IHostService);
		hostService.startFileDrag = async (paths) => { dragCalls.push(paths); };

		const itemA = new ExplorerItem(URI.file('/projects/Alpha/ending-kyoto-quiet.png'), fileService, configService, NullFilesConfigurationService, undefined, false);
		const itemB = new ExplorerItem(URI.file('/projects/Beta/diagram.png'), fileService, configService, NullFilesConfigurationService, undefined, false);
		const dnd = ds.add(inst.createInstance(FileDragAndDrop, () => true));
		const data = new ElementsDragAndDropData<ExplorerItem, ExplorerItem[]>([itemA, itemB]);

		// Plain drag must never invoke native startFileDrag (preserves internal tree reorder/editor drop).
		const plainEvent = new mainWindow.DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: new mainWindow.DataTransfer() });
		dnd.onDragStart(data, plainEvent);
		assert.strictEqual(plainEvent.defaultPrevented, false);
		assert.strictEqual(dragCalls.length, 0);

		// Cmd+Drag on macOS cancels HTML drag and starts native multi-file drag.
		const cmdEvent = new mainWindow.DragEvent('dragstart', { bubbles: true, cancelable: true, metaKey: true, dataTransfer: new mainWindow.DataTransfer() });
		dnd.onDragStart(data, cmdEvent);
		if (isMacintosh) {
			assert.strictEqual(cmdEvent.defaultPrevented, true);
			assert.deepStrictEqual(dragCalls, [[itemA.resource.fsPath, itemB.resource.fsPath]]);
		} else {
			assert.strictEqual(dragCalls.length, 0);
		}
	});
});
