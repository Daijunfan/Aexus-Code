/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { IContextMenuDelegate } from '../../../../../base/browser/contextmenu.js';
import { $, append, getWindow } from '../../../../../base/browser/dom.js';
import { IAction } from '../../../../../base/common/actions.js';
import { Emitter, Event } from '../../../../../base/common/event.js';
import { URI } from '../../../../../base/common/uri.js';
import { mock } from '../../../../../base/test/common/mock.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { IAgentHostEnablementService } from '../../../../../platform/agentHost/common/agentHostEnablementService.js';
import { IAdeCloudHost, IAdeCloudHostBackendService } from '../../../../../platform/ade/common/adeCloudHosts.js';
import { IContextMenuService } from '../../../../../platform/contextview/browser/contextView.js';
import { IDialogService } from '../../../../../platform/dialogs/common/dialogs.js';
import { IQuickInputService, IQuickPickItem } from '../../../../../platform/quickinput/common/quickInput.js';
import { IStorageService, StorageScope, StorageTarget } from '../../../../../platform/storage/common/storage.js';
import { IUriIdentityService } from '../../../../../platform/uriIdentity/common/uriIdentity.js';
import { IWorkspaceContextService, IWorkspaceFoldersChangeEvent, toWorkspaceFolder } from '../../../../../platform/workspace/common/workspace.js';
import { IViewContainerModel, IViewDescriptorService, ViewContainer, ViewContainerLocation } from '../../../../common/views.js';
import { IEditorService } from '../../../../services/editor/common/editorService.js';
import { INotebookDocumentService } from '../../../../services/notebook/common/notebookDocumentService.js';
import { workbenchInstantiationService } from '../../../../test/browser/workbenchTestServices.js';
import { ChatEditorInput } from '../../../chat/browser/widgetHosts/editor/chatEditorInput.js';
import { IChatService } from '../../../chat/common/chatService/chatService.js';
import { IChatSessionsService } from '../../../chat/common/chatSessionsService.js';
import { AdeProjectsService } from '../../browser/adeProjectsService.js';
import { AdeProjectsView } from '../../browser/adeProjectsView.js';
import { formatCompactRelativeTime } from '../../browser/adeSessionPick.js';
import { ADE_SESSION_TREE_KEY, AdeSessionSelection, AdeSessionTree } from '../../browser/adeSessionTree.js';
import { IAdeEngineSession, IAdeSessionsService } from '../../browser/adeSessionsService.js';
import { ADE_PROJECTS_VIEW_ID, IAdeProjectsService } from '../../common/ade.js';

suite('ADE project session tree', () => {
	const store = ensureNoDisposablesAreLeakedInTestSuite();

	test('Explorer strictly shows only explicitly imported sessions (never unimported history)', () => {
		const inst = workbenchInstantiationService(undefined, store);
		const storage = inst.get(IStorageService);
		const catalog = ['Alpha', 'Alpha', 'Beta', 'Beta', 'Legacy', 'Legacy'].map((name, i) => ({
			resource: URI.parse('aexus-pi:/' + i), projectUri: URI.file('/qa/' + name), engineId: 'aexus-pi', label: name, customLabel: i === 4,
		}));
		const [chosen, history, hidden, unimported, legacy] = catalog;
		const selection = new AdeSessionSelection(storage);
		// Legacy migration preserves explicitly renamed sessions; untouched projects stay empty.
		assert.deepStrictEqual(selection.filter(catalog), [legacy]);
		assert.deepStrictEqual(selection.forExplorer(catalog, () => true), [legacy]);

		selection.add([chosen]);
		selection.remove(hidden.resource, true);
		selection.remove(chosen.resource, true);
		selection.remove(legacy.resource, true);
		const saved = storage.getObject<{ curatedProjects: string[] }>('aexus.ade.sessionSelection.v1', StorageScope.PROFILE);
		assert.deepStrictEqual(new Set(saved?.curatedProjects), new Set([chosen.projectUri.toString(), legacy.projectUri.toString()]));

		const restored = new AdeSessionSelection(storage);
		// Even when enabled() is true for all projects, unimported sessions must NEVER appear in left-sidebar Explorer.
		assert.deepStrictEqual(restored.forExplorer(catalog, () => true), []);
		assert.strictEqual(restored.has(unimported.resource), false);

		// Only after explicit import/add do sessions appear in forExplorer().
		restored.add([history]);
		assert.deepStrictEqual(restored.forExplorer(catalog, () => true), [history]);
	});

	test('shows compact activity ages without widening the action column', () => {
		const now = Date.now();
		assert.deepStrictEqual([3, 96, 168, 840, 8760].map(hours => formatCompactRelativeTime(now - hours * 3600000)),
			['3h', '4d', '1w', '5w', '1y']);
	});

	test('IDE folder changes update the catalog without clearing focus on other projects', async () => {
		const inst = workbenchInstantiationService(undefined, store);
		const change = store.add(new Emitter<IWorkspaceFoldersChangeEvent>());
		const workspace = inst.get(IWorkspaceContextService).getWorkspace();
		inst.stub(IWorkspaceContextService, { getWorkspace: () => workspace, onDidChangeWorkspaceFolders: change.event });
		const projects = store.add(inst.createInstance(AdeProjectsService));
		const alpha = projects.registerProject(URI.file('/qa/Alpha'));
		const beta = toWorkspaceFolder(URI.file('/qa/Beta'));
		projects.focusProject(alpha.uri);
		change.fire({ added: [beta], removed: [], changed: [] });
		assert.ok(projects.projects.some(p => p.name === beta.name));
		const remove = () => change.fire({ added: [], removed: [beta], changed: [] });
		await projects.runWithSuppressedWorkspaceSync(async () => remove());
		assert.ok(projects.projects.some(p => p.name === beta.name));
		remove();
		assert.ok(!projects.projects.some(p => p.name === beta.name));
		assert.strictEqual(projects.focusedProject?.name, alpha.name);
	});

	test('opens on double click or explicit action and keeps selected sessions separate from engine history', async () => {
		const inst = workbenchInstantiationService(undefined, store);
		const projectUri = inst.get(IAdeProjectsService).registerProject(URI.file('/qa/Alpha')).uri;
		const catalog: IAdeEngineSession[] = ['One', 'Two', 'Three'].map(label => ({
			resource: URI.parse('aexus-codex:/' + label), projectUri, engineId: 'aexus-codex', label, updated: Date.now() - 3 * 3600000,
		}));
		const [one, two, three] = catalog.map(s => s.resource.toString());
		const tree = () => new AdeSessionTree(catalog, inst.get(IStorageService), inst.get(IUriIdentityService));
		tree().move(two, one, 'inside');
		const storage = inst.get(IStorageService);
		const earlier = storage.get(ADE_SESSION_TREE_KEY, StorageScope.PROFILE);
		tree().move(three, two, 'inside');
		// Simulate a delayed profile notification for the first insertion.
		storage.store(ADE_SESSION_TREE_KEY, earlier, StorageScope.PROFILE, StorageTarget.MACHINE);
		assert.strictEqual(tree().get(three).parent?.key, two);
		const fresh = { resource: URI.parse('aexus-pi:/Four'), projectUri, engineId: 'aexus-pi', label: 'Four' };
		const history = { ...fresh, resource: URI.parse('aexus-pi:/History'), label: 'History' };
		const other = { ...history, resource: URI.parse('aexus-pi:/Other'), projectUri: URI.file('/qa/Beta') };
		catalog.push(other);
		let menu: readonly IAction[] = [];
		inst.stub(IContextMenuService, 'showContextMenu', (delegate: IContextMenuDelegate) => { menu = delegate.getActions(); });
		let confirmed = false;
		inst.stub(IDialogService, 'confirm', async () => ({ confirmed }));
		let choices: string[] = [];
		inst.stub(IQuickInputService, 'pick', async (items: { label: string }[] | Promise<{ label: string }[]>) => {
			const options = await items;
			choices = options.map(option => option.label);
			if (options[0]?.label === 'History') {
				const entry = options[0] as IQuickPickItem;
				assert.ok(entry.detail?.startsWith('Pi'));
				assert.strictEqual(entry.iconPath?.dark.scheme, 'data');
			}
			return options[0];
		});
		let failDelete = true;
		inst.stub(IAdeSessionsService, {
			onDidChangeSessions: Event.None, catalog: async () => [...catalog],
			fastLocalScan: async () => {
				if (!catalog.includes(history)) { catalog.push(history); }
				return [history, other];
			},
			rename: async (session, label) => {
				assert.strictEqual(session.resource.toString(), one);
				catalog[0] = { ...catalog[0], label };
			},
			delete: async session => {
				if (failDelete) { throw new Error('Engine refused deletion'); }
				catalog.splice(catalog.findIndex(item => item.resource.toString() === session.resource.toString()), 1);
			},
			getEngineName: () => 'Pi',
			getIcon: () => URI.parse('data:image/svg+xml,%3Csvg%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%2F%3E'),
			getEngines: async () => [{ id: 'aexus-pi', name: 'Pi', description: 'Pi' }],
			create: async (...args: [string, URI]) => {
				assert.deepStrictEqual([args[0], args[1].toString()], ['aexus-pi', projectUri.toString()]);
				catalog.push(fresh);
				return fresh;
			},
		});
		inst.stub(INotebookDocumentService, {});
		inst.stub(IAgentHostEnablementService, {});
		inst.stub(IChatService, {});
		inst.stub(IChatSessionsService, {});
		const opened: string[] = [];
		inst.stub(IEditorService, 'openEditor', async (input: ChatEditorInput) => {
			opened.push(input.resource.toString());
			input.dispose();
		});
		const container = new class extends mock<ViewContainer>() { override readonly id = 'ade-test'; }();
		inst.stub(IViewDescriptorService, {
			getViewLocationById: () => ViewContainerLocation.Sidebar, onDidChangeLocation: Event.None,
			getViewDescriptorById: () => null, getViewContainerByViewId: () => container, getDefaultContainerById: () => container,
			getViewContainerModel: () => new class extends mock<IViewContainerModel>() {
				override readonly title = 'Projects';
				override readonly onDidChangeContainerInfo = Event.None;
			}(),
		});
		class TestPane extends AdeProjectsView {
			renderInto(parent: HTMLElement) {
				this.renderBody(parent);
				this.layoutBody(480, 340);
			}
		}
		const host = append(document.body, $('.monaco-workbench'));
		host.style.cssText = 'position:fixed;top:0;left:0;z-index:10000;width:340px;height:480px;';
		store.add({ dispose: () => host.remove() });
		const pane = store.add(inst.createInstance(TestPane, { id: ADE_PROJECTS_VIEW_ID, title: 'Projects' }));
		pane.renderInto(host);
		await pane.loadSessions();

		const card = (key: string) => host.querySelector<HTMLElement>(`.ade-project-session[data-session-key="${key}"]`);
		const row = (key: string) => card(key)!.closest<HTMLElement>('.monaco-list-row')!;
		const depth = (key: string) => Number(row(key).getAttribute('aria-level'));
		const folder = () => host.querySelector<HTMLElement>(`.ade-folder-row[data-folder-uri="${projectUri.toString()}"]`)!;
		const context = async (key: string, action: string) => {
			menu = [];
			card(key)!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, button: 2 }));
			return menu.find(item => item.id === 'ade.session.' + action)!.run();
		};
		assert.deepStrictEqual([depth(one), depth(two), depth(three)], [2, 3, 4]);
		assert.strictEqual(card(history.resource.toString()), null);
		assert.strictEqual(card(one)!.querySelector('.ade-session-age')?.textContent, '3h');
		const click = (el: Element, detail: number) => el.dispatchEvent(new MouseEvent('click', { bubbles: true, detail }));
		for (const detail of [1, 2, 1, 2]) {
			click(folder().querySelector('.ade-tree-label-host')!, detail);
			assert.strictEqual(!!card(one), detail === 2);
		}
		assert.strictEqual(card(two)!.querySelector('.codicon-add'), null);
		assert.ok(card(two)!.querySelector('.ade-rename-session'));
		assert.ok(card(two)!.querySelector('.ade-open-session'));
		assert.strictEqual(row(one).offsetHeight, 36);
		assert.strictEqual(getWindow(host).getComputedStyle(row(one).querySelector('.monaco-tl-twistie')!).visibility, 'hidden');
		assert.ok(folder().querySelector('.ade-folder-os-icon svg'));
		card(one)!.querySelector<HTMLElement>('.ade-project-session-engine')!.click();
		await pane.refresh();
		assert.strictEqual(card(two), null);
		assert.strictEqual(card(three), null);
		assert.deepStrictEqual(opened, []);
		tree().setCollapsed(one, false);
		assert.strictEqual(depth(three), 4);
		card(one)!.querySelector<HTMLElement>('.ade-project-session-name')!.click();
		await pane.refresh();
		assert.strictEqual(card(two), null);
		card(one)!.querySelector<HTMLElement>('.ade-project-session-name')!.click();
		assert.strictEqual(depth(three), 4);
		card(three)!.click();
		assert.deepStrictEqual(opened, []);
		for (const detail of [1, 2]) { click(card(one)!.querySelector('.ade-project-session-name')!, detail); }
		assert.strictEqual(depth(three), 4);
		for (const detail of [1, 2]) { click(card(three)!.querySelector('.ade-project-session-name')!, detail); }
		assert.deepStrictEqual(opened.splice(0), [one, three]);
		card(one)!.querySelector<HTMLElement>('.ade-open-session')!.click();
		assert.deepStrictEqual(opened, [one]);
		assert.strictEqual(depth(three), 4);

		const drag = async (source: string, destination: HTMLElement) => {
			const src = card(source)!;
			const pointer = (type: string, rect: DOMRect) => src.dispatchEvent(new PointerEvent(type, {
				bubbles: true, pointerId: 1, clientX: rect.left + 42, clientY: rect.top + rect.height / 2,
			}));
			pointer('pointerdown', src.getBoundingClientRect());
			pointer('pointermove', destination.getBoundingClientRect());
			pointer('pointerup', destination.getBoundingClientRect());
			await pane.refresh();
		};
		await drag(two, folder());
		assert.deepStrictEqual([depth(two), depth(three)], [2, 3]);
		await drag(two, card(one)!);
		assert.deepStrictEqual([depth(two), depth(three)], [3, 4]);
		assert.deepStrictEqual(opened, [one]);
		tree().setCollapsed(two, true);
		assert.strictEqual(card(three), null);
		tree().move(two, one, 'before');
		assert.strictEqual(depth(two), 2);
		assert.strictEqual(card(three), null);
		tree().setCollapsed(two, false);
		assert.strictEqual(depth(three), 3);
		assert.deepStrictEqual(opened, [one]);

		await context(three, 'newChild');
		assert.strictEqual(depth(fresh.resource.toString()), 4);
		assert.deepStrictEqual(opened, [one, fresh.resource.toString()]);

		card(one)!.querySelector<HTMLButtonElement>('.ade-rename-session')!.click();
		const renameInput = card(one)!.querySelector<HTMLInputElement>('.ade-tree-rename-input');
		assert.ok(renameInput);
		renameInput.value = '  Renamed  ';
		renameInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
		await Promise.resolve();
		await pane.loadSessions();
		assert.strictEqual(card(one)!.querySelector('.ade-project-session-name')!.textContent, 'Renamed');
		folder().click();
		assert.strictEqual(card(one), null);
		assert.strictEqual(folder().querySelector('.codicon-add'), null);
		folder().querySelector<HTMLButtonElement>('.ade-row-more')!.click();
		await menu.find(action => action.id === 'ade.folder.import')!.run();
		const imported = history.resource.toString();
		assert.deepStrictEqual(choices, ['History']);
		assert.strictEqual(depth(imported), 2);
		await context(imported, 'remove');
		assert.strictEqual(card(imported), null);
		assert.ok(catalog.includes(history));
		await pane.importSession(projectUri);
		assert.strictEqual(depth(imported), 2);
		await context(imported, 'delete');
		assert.ok(card(imported));
		confirmed = true;
		await assert.rejects(context(imported, 'delete'), /Engine refused deletion/);
		assert.ok(card(imported));
		failDelete = false;
		await context(imported, 'delete');
		assert.strictEqual(card(imported), null);
		assert.ok(!catalog.includes(history));
		assert.deepStrictEqual(opened, [one, fresh.resource.toString()]);
	});

	test('matches subdirectory projectUri sessions under parent project and canonicalizes SSH host alias', async () => {
		const inst = workbenchInstantiationService(undefined, store);
		const storage = inst.get(IStorageService);
		const identity = inst.get(IUriIdentityService);
		const parentFolder = URI.parse('aexus-ssh://bupt208/home/djf/develop/hacking-opensource');
		const subProject = URI.parse('aexus-ssh://bupt208/home/djf/develop/hacking-opensource/Demons');
		const aliasedSubProject = URI.parse('aexus-ssh://gpu-server/home/djf/develop/hacking-opensource/Demons');
		const siblingProject = URI.parse('aexus-ssh://bupt208/home/djf/develop/other-repo');

		const subSession: IAdeEngineSession = {
			resource: URI.parse('aexus-claude:/b8db04c1-e6e4-47b5-9e42-d65c7d592399'),
			projectUri: subProject,
			engineId: 'aexus-claude',
			label: 'cyber-VNC',
			nativeId: 'b8db04c1-e6e4-47b5-9e42-d65c7d592399',
			updated: 100,
		};
		const aliasedSession: IAdeEngineSession = {
			resource: URI.parse('aexus-claude:/aliased-1'),
			projectUri: aliasedSubProject,
			engineId: 'aexus-claude',
			label: 'Aliased Sub',
			nativeId: 'aliased-1',
			updated: 90,
		};
		const siblingSession: IAdeEngineSession = {
			resource: URI.parse('aexus-claude:/sibling-1'),
			projectUri: siblingProject,
			engineId: 'aexus-claude',
			label: 'Sibling',
			nativeId: 'sibling-1',
			updated: 80,
		};

		// 1. AdeSessionTree.forProject without explicit projectFolders matches subdirectories
		const tree = new AdeSessionTree([subSession, siblingSession], storage, identity);
		assert.deepStrictEqual(tree.forProject(parentFolder).map(n => n.key), [subSession.resource.toString()]);

		// 2. AdeProjectsView canonicalizes host authority before fastScanHost and includes subdirectory candidates in importCandidates
		const projects = inst.get(IAdeProjectsService);
		projects.registerProject(URI.parse('aexus-ssh://gpu-server/home/djf/develop/hacking-opensource'), 'hacking-opensource');
		const scannedHosts: string[] = [];
		const hostRecord: IAdeCloudHost = {
			id: 'host-1',
			name: 'GPU-server',
			alias: 'bupt208',
			hostName: '203.0.113.10',
			port: 22,
			os: 'linux',
			recentDirectories: [],
			source: 'ssh-config',
			createdAt: 1,
			updatedAt: 1,
		};
		inst.stub(IAdeCloudHostBackendService, {
			onDidChangeHosts: Event.None,
			listHosts: async () => [hostRecord],
			getHost: async (id: string) => id.toLowerCase() === 'gpu-server' || id.toLowerCase() === 'bupt208' ? hostRecord : undefined,
		});
		let pickedLabels: string[] = [];
		inst.stub(IQuickInputService, 'pick', async (items: Promise<{ label: string }[]> | { label: string }[]) => {
			const resolved = await items;
			pickedLabels = resolved.map(i => i.label);
			return undefined;
		});
		inst.stub(IAdeSessionsService, {
			onDidChangeSessions: Event.None,
			catalog: async () => [subSession, aliasedSession, siblingSession],
			fastScanHost: async (host: string) => {
				scannedHosts.push(host);
				return { ok: true, sessions: [subSession, aliasedSession, siblingSession] };
			},
			fastLocalScan: async () => [],
			getEngineName: () => 'Claude Code',
			getIcon: () => undefined,
		});
		inst.stub(INotebookDocumentService, {});
		inst.stub(IAgentHostEnablementService, {});
		inst.stub(IChatService, {});
		inst.stub(IChatSessionsService, {});
		const container = new class extends mock<ViewContainer>() { override readonly id = 'ade-test-sub'; }();
		inst.stub(IViewDescriptorService, {
			getViewLocationById: () => ViewContainerLocation.Sidebar, onDidChangeLocation: Event.None,
			getViewDescriptorById: () => null, getViewContainerByViewId: () => container, getDefaultContainerById: () => container,
			getViewContainerModel: () => new class extends mock<IViewContainerModel>() {
				override readonly title = 'Projects';
				override readonly onDidChangeContainerInfo = Event.None;
			}(),
		});
		class TestPane extends AdeProjectsView {
			renderInto(parent: HTMLElement) {
				this.renderBody(parent);
				this.layoutBody(480, 340);
			}
		}
		const host = append(document.body, $('.monaco-workbench'));
		store.add({ dispose: () => host.remove() });
		const pane = store.add(inst.createInstance(TestPane, { id: ADE_PROJECTS_VIEW_ID, title: 'Projects' }));
		pane.renderInto(host);
		await pane.loadSessions(true);
		assert.ok(scannedHosts.includes('bupt208'), `Expected canonical host 'bupt208' to be scanned, got: ${JSON.stringify(scannedHosts)}`);
		assert.ok(!scannedHosts.includes('gpu-server'));

		await pane.importSession(URI.parse('aexus-ssh://gpu-server/home/djf/develop/hacking-opensource'));
		assert.deepStrictEqual(pickedLabels, ['cyber-VNC', 'Aliased Sub']);
	});
});
