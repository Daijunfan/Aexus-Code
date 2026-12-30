/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import sinon from 'sinon';
import { $, append } from '../../../../../base/browser/dom.js';
import { Emitter, Event } from '../../../../../base/common/event.js';
import { URI } from '../../../../../base/common/uri.js';
import { mock } from '../../../../../base/test/common/mock.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { IAdeCloudHost, IAdeCloudHostBackendService } from '../../../../../platform/ade/common/adeCloudHosts.js';
import { CommandsRegistry, ICommandService } from '../../../../../platform/commands/common/commands.js';
import { IQuickInputService } from '../../../../../platform/quickinput/common/quickInput.js';
import { IStorageService, StorageScope, StorageTarget } from '../../../../../platform/storage/common/storage.js';
import { testWorkspace } from '../../../../../platform/workspace/test/common/testWorkspace.js';
import { EditorInput } from '../../../../common/editor/editorInput.js';
import { IViewContainerModel, IViewDescriptorService, ViewContainer, ViewContainerLocation } from '../../../../common/views.js';
import { IEditorService } from '../../../../services/editor/common/editorService.js';
import { IViewsService } from '../../../../services/views/common/viewsService.js';
import { workbenchInstantiationService } from '../../../../test/browser/workbenchTestServices.js';
import { TestContextService } from '../../../../test/common/workbenchTestServices.js';
import { ChatEditorInput } from '../../../chat/browser/widgetHosts/editor/chatEditorInput.js';
import { IChatService } from '../../../chat/common/chatService/chatService.js';
import { IProjectNavigationService, ProjectNavigationService } from '../../../files/browser/projectNavigationService.js';
import { IdeSessionsViewPane } from '../../../workbenchMode/browser/ideSessionsView.js';
import { AdeActiveSessionsViewPane } from '../../browser/adeActiveSessionsView.js';
import '../../browser/adeControl.js';
import { IAdeSessionsService, MAX_SESSION_TITLE_LENGTH } from '../../browser/adeSessionsService.js';
import { ADE_ACTIVE_SESSIONS_VIEW_ID, IAdeProjectsService } from '../../common/ade.js';

suite('ADE global sessions', () => {
	const store = ensureNoDisposablesAreLeakedInTestSuite();

	test('keeps all projects visible, separates activity and preserves manual order within a filter', async () => {
		const alpha = URI.file('/qa/Alpha');
		const beta = URI.file('/qa/Beta');
		const inst = workbenchInstantiationService({ contextService: () => new TestContextService(testWorkspace(alpha, beta)) }, store);
		const projects = inst.get(IAdeProjectsService);
		const storage = inst.get(IStorageService);
		storage.store('aexus.ide.selectedProject', beta.toString(), StorageScope.WORKSPACE, StorageTarget.MACHINE);
		const navigation = store.add(inst.createInstance(ProjectNavigationService));
		inst.stub(IProjectNavigationService, navigation);
		const entries = [alpha, beta, alpha, beta, alpha].map((projectUri, i) => ({
			projectUri, resource: URI.parse('aexus-codex:/qa-' + i), engineId: 'aexus-codex', label: 'Test ' + i, updated: i,
		}));
		const [running, waiting, inactive, another, last] = entries.map(e => e.resource.toString());
		inst.stub(IAdeSessionsService, {
			getEngines: async () => [],
			onDidChangeEngines: Event.None, onDidChangeSessions: Event.None, getIcon: () => undefined,
			getEngineName: () => 'Codex', fastLocalScan: async () => entries.slice(1), catalog: async () => entries.slice(1),
			getLiveStatus: async () => ({
				runningSessions: [{ ...entries[0], running: true }], waitingSessions: [entries[1]], openedResources: [inactive],
				liveProcesses: [{ pid: 42, engine: 'aexus-codex', sessionId: 'qa-2' }],
			}),
		});
		inst.stub(IAdeCloudHostBackendService, { onDidChangeHosts: Event.None, listHosts: async () => [] });
		inst.stub(IChatService, { getSession: () => undefined, getSessionTitle: () => undefined, onDidSubmitRequest: Event.None });
		const container = new class extends mock<ViewContainer>() { override readonly id = 'ade-test'; }();
		inst.stub(IViewDescriptorService, {
			getViewLocationById: () => ViewContainerLocation.AuxiliaryBar, onDidChangeLocation: Event.None,
			getViewDescriptorById: () => null, getViewContainerByViewId: () => container, getDefaultContainerById: () => container,
			getViewContainerModel: () => new class extends mock<IViewContainerModel>() {
				override readonly title = 'ADE';
				override readonly onDidChangeContainerInfo = Event.None;
			}(),
		});
		class TestPane extends AdeActiveSessionsViewPane {
			protected override createProjectPane() {
				return this._register(inst.createInstance(IdeSessionsViewPane, { id: this.id, title: 'Sessions' }));
			}

			renderInto(parent: HTMLElement) {
				this.renderBody(parent);
				this.layoutBody(480, 340);
			}
		}
		const host = append(document.body, $('.monaco-workbench'));
		host.style.cssText = 'position:fixed;top:0;left:0;z-index:10000;width:340px;height:480px;';
		store.add({ dispose: () => host.remove() });
		function mount() {
			const pane = store.add(inst.createInstance(TestPane, { id: ADE_ACTIVE_SESSIONS_VIEW_ID, title: 'Sessions' }));
			pane.renderInto(host);
			return pane;
		}
		const pane = mount();
		assert.strictEqual(pane.currentTab, 'project');
		host.querySelector<HTMLElement>('.ade-session-tabs .codicon-layers')!.click();
		assert.strictEqual(pane.currentTab, 'all');
		await pane.refreshAll();
		const open = sinon.spy(inst.get(IEditorService), 'openEditor');
		store.add({ dispose: () => open.restore() });
		// Focus reveals the same controls as a mouse hover. The time and
		// status must not change the title width or the subtitle baseline.
		const tabs = [...host.querySelectorAll<HTMLElement>('.ade-as-filter-tab')];
		assert.deepStrictEqual(tabs.map(t => t.dataset.tier), ['all', 'running', 'idle']);
		assert.deepStrictEqual(tabs.map(t => t.dataset.count), ['5', '1', '4']);
		assert.deepStrictEqual(pane.visibleSessions, [last, another, inactive, waiting, running]);
		// A newer timestamp changes position even when the activity tier stays the same.
		entries[0].updated = 5;
		await pane.refreshAll();
		assert.deepStrictEqual(pane.visibleSessions, [running, last, another, inactive, waiting]);
		entries[0].updated = 0;
		await pane.refreshAll();
		assert.deepStrictEqual(pane.visibleSessions, [last, another, inactive, waiting, running]);
		// On restore only IDE remembers Beta. The picker must prefer it without changing ADE on cancel.
		assert.strictEqual(projects.selectedProject?.uri.toString(), alpha.toString());
		let suggestedProject: URI | undefined;
		inst.stub(IQuickInputService, 'pick', async (_items: unknown, options: { activeItem?: { project: { uri: URI } } }) => {
			suggestedProject = options.activeItem?.project.uri;
			return undefined;
		});
		await pane.startNewSessionInteractive();
		assert.strictEqual(suggestedProject?.toString(), beta.toString());
		assert.strictEqual(projects.selectedProject?.uri.toString(), alpha.toString());
		navigation.enterProject(beta);
		projects.selectProject(beta);
		assert.strictEqual(pane.visibleSessions.length, 5);
		for (const [filter, key] of [['running', running], ['idle', waiting], ['idle', inactive]] as const) {
			pane.showSessions(filter);
			assert.deepStrictEqual(pane.visibleSessions, filter === 'running' ? [running] : [last, another, inactive, waiting]);
			const card = [...host.querySelectorAll<HTMLElement>('.ade-as-session-row')].find(row => row.dataset.sessionKey === key)!;
			const row = card.closest<HTMLElement>('.monaco-list-row')!;
			const layout = () => ['.ade-as-row-title-wrap', '.ade-as-row-sub'].map(selector => {
				const rect = card.querySelector(selector)!.getBoundingClientRect();
				return [rect.x, rect.y, rect.width, rect.height];
			});
			assert.strictEqual(card.querySelector('.codicon-go-to-file'), null);
			assert.strictEqual(card.querySelectorAll('.ade-as-row-btn').length, 2);
			assert.ok(card.querySelector(key === inactive ? '.is-delete' : '.is-stop'));
			const rest = layout();
			row.classList.add('focused');
			assert.deepStrictEqual(layout(), rest);
			assert.ok(card.querySelector<HTMLElement>('.ade-as-hover-actions')!.offsetWidth > 0);
			row.classList.remove('focused');
			assert.deepStrictEqual(layout(), rest);
		}
		host.classList.add('monaco-reduce-motion');
		const drag = (from: string, to: string, after: boolean) => {
			const card = (key: string) => host.querySelector<HTMLElement>(`[data-session-key="${key}"]`)!;
			const src = card(from);
			const start = src.getBoundingClientRect();
			const dest = card(to).getBoundingClientRect();
			const pointer = (type: string, y: number) => src.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerId: 1, clientX: start.left + 45, clientY: y }));
			pointer('pointerdown', start.top + start.height / 2);
			pointer('pointermove', dest.top + 10);
			pointer('pointerup', after ? dest.bottom - 7 : dest.top + 7);
		};
		drag(inactive, last, false);
		assert.deepStrictEqual(pane.visibleSessions, [inactive, last, another, waiting]);
		drag(inactive, last, true);
		assert.deepStrictEqual(pane.visibleSessions, [last, inactive, another, waiting]);
		assert.strictEqual(open.callCount, 0, 'dragging must not open a tab');
		const title = host.querySelector<HTMLElement>(`[data-session-key="${inactive}"] .ade-as-row-title`)!;
		const { x, y } = title.getBoundingClientRect();
		const click = { bubbles: true, clientX: x + 3, clientY: y + 3, pointerId: 1 };
		title.dispatchEvent(new PointerEvent('pointerdown', click));
		title.dispatchEvent(new PointerEvent('pointerup', click));
		title.dispatchEvent(new MouseEvent('click', { ...click, detail: 1 }));
		assert.strictEqual(open.callCount, 1);
		const input = open.firstCall.args[0];
		assert.ok(input instanceof ChatEditorInput);
		assert.strictEqual(input.sessionResource?.toString(), inactive);
		assert.strictEqual(navigation.selectedProject?.uri.toString(), alpha.toString());
		assert.strictEqual(projects.selectedProject?.uri.toString(), alpha.toString());
		assert.strictEqual(pane.currentSession, undefined);
		assert.ok(!host.querySelector<HTMLElement>('.ade-as-list-host')!.hidden);
		navigation.selectProject(beta);
		pane.dispose();
		host.replaceChildren();
		inst.stub(IProjectNavigationService, store.add(inst.createInstance(ProjectNavigationService)));
		const filterKey = 'aexus.ade.activeSessions.categories.v1';
		storage.store(filterKey, ['idle', { name: 'Review', keys: [running, inactive] }, 'running'], StorageScope.PROFILE, StorageTarget.MACHINE);
		const restored = mount();
		assert.strictEqual(restored.currentTab, 'all');
		assert.strictEqual(host.querySelector('.ade-project-tab-name')?.textContent, 'Beta');
		assert.strictEqual(host.querySelector('.ade-project-tab')?.getAttribute('aria-pressed'), 'false');
		await restored.refreshAll();
		assert.strictEqual(restored.getGroupMode(), 'manual');
		const category = host.querySelector<HTMLButtonElement>('[data-tier="category"]')!;
		category.click();
		assert.deepStrictEqual(restored.visibleSessions, [inactive, running]);
		assert.strictEqual(category.dataset.count, '2');
		assert.strictEqual(host.querySelector('.ade-as-hosts-bar .codicon-list-ordered'), null);
		assert.strictEqual(host.querySelector<HTMLButtonElement>('.ade-as-open-category')!.hidden, false);
		for (let i = 0; i < 2; i++) {
			category.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', altKey: true }));
		}
		assert.deepStrictEqual([...host.querySelectorAll<HTMLElement>('.ade-as-filter-tab')].map(t => t.dataset.tier), ['all', 'category', 'idle', 'running']);
		assert.deepStrictEqual(storage.getObject(filterKey, StorageScope.PROFILE), [{ name: 'Review', keys: [running, inactive] }, 'idle', 'running']);
		restored.showSessions('idle');
		assert.deepStrictEqual(restored.visibleSessions, [last, inactive, another, waiting]);

		// Secretary reads the order set by the UI and writes back to the same live pane.
		let mounted = false;
		inst.stub(IViewsService, { getViewWithId: <T>() => mounted ? restored as T : null, openView: async <T>() => restored as T });
		const { handler } = CommandsRegistry.getCommand('aexus.ade.control')!;
		const api = async (...args: string[]): Promise<unknown> => inst.invokeFunction(handler, ['category', ...args]);
		assert.deepStrictEqual((await api('list') as { count: number }[]).map(item => item.count), [5, 2, 4, 1]);
		mounted = true;
		assert.deepStrictEqual(await api('order'), ['all', 'Review', 'idle', 'running']);
		assert.deepStrictEqual(await api('move', 'running', 'Review', 'before'), ['all', 'running', 'Review', 'idle']);
		await assert.rejects(api('move', 'Review', 'all', 'before'));
		await assert.rejects(api('order', 'all', 'running', 'idle', 'idle'));
		await assert.rejects(api('rename', 'Review', 'Running'));
		await api('create', '待办', running, running, last);
		await api('order', 'all', '待办', 'Review', 'idle', 'running');
		assert.deepStrictEqual([...host.querySelectorAll<HTMLElement>('.ade-as-filter-tab')].map(t => t.dataset.tier), ['all', 'category', 'category', 'idle', 'running']);
		const filters = [...host.querySelectorAll<HTMLElement>('.ade-as-filter-tab')];
		assert.strictEqual(new Set(filters.map(tab => tab.offsetTop)).size, 1);
		await api('show', '待办');
		assert.deepStrictEqual(restored.visibleSessions, [last, running]);
		const members = await api('sessions', '待办') as { uri: string; status: string }[];
		assert.deepStrictEqual(members.map(row => [row.uri, row.status]), [[last, 'idle'], [running, 'running']]);
		const pageCommand = sinon.stub().resolves([]);
		inst.stub(ICommandService, { executeCommand: pageCommand });
		await api('open', '待办');
		assert.strictEqual(pageCommand.callCount, 1);
		assert.deepStrictEqual(pageCommand.firstCall.args.slice(0, 4), ['aexus.pages', 'category', '待办', undefined]);
		assert.deepStrictEqual(pageCommand.firstCall.args[4].map((row: { resource: URI }) => row.resource.toString()), [last, running]);
		await assert.rejects(api('open', 'unknown'));
		assert.strictEqual(pageCommand.callCount, 1);
		await api('rename', '待办', 'Today');
		assert.strictEqual(await api('current'), 'Today');
		await api('add', 'Today', inactive);
		await api('remove', 'Today', last);
		assert.deepStrictEqual(await api('of', inactive), ['Today', 'Review']);
		await assert.rejects(api('set', 'Today', last, 'bad-uri'));
		assert.deepStrictEqual(restored.visibleSessions, [inactive, running]);
		await api('set', 'Today', waiting);
		assert.deepStrictEqual(restored.visibleSessions, [waiting]);
		await assert.rejects(api('clear', 'Today'));
		await api('clear', 'Today', '--yes');
		assert.deepStrictEqual(restored.visibleSessions, []);
		await assert.rejects(api('add-projects', 'Today', 'Alpha', 'Missing'));
		await assert.rejects(api('add-projects', 'Today', 'Alpha', '--recent', '0'));
		assert.deepStrictEqual(restored.visibleSessions, []);
		await api('add-projects', 'Today', 'Alpha', beta.toString(), '--recent', '1');
		assert.deepStrictEqual(restored.visibleSessions, [last, another]);
		await api('add-projects', 'Today', 'Alpha', 'Alpha');
		assert.deepStrictEqual(restored.visibleSessions, [last, inactive, another, running]);
		await assert.rejects(api('delete', 'Today'));
		await api('delete', 'Today', '--yes');
		assert.strictEqual(await api('current'), 'all');
		assert.deepStrictEqual(restored.visibleSessions, [last, inactive, another, waiting, running]);
	});

	test('indexes RemoteAgentInput open tabs with cloud projectUri and canonicalizes host aliases', async () => {
		const cloudProj = URI.parse('aexus-ssh://gpu-server/home/djf/develop/hacking-opensource/Demons');
		const inst = workbenchInstantiationService({ contextService: () => new TestContextService(testWorkspace(cloudProj)) }, store);
		const cloudHost: IAdeCloudHost = {
			id: 'host-bupt208',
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
			listHosts: async () => [cloudHost],
		});
		inst.stub(IChatService, { getSession: () => undefined, getSessionTitle: () => undefined, onDidSubmitRequest: Event.None });

		const remoteSessionUri = URI.parse('aexus-claude:/b8db04c1-e6e4-47b5-9e42-d65c7d592399');
		const chatSessionUri = URI.parse('aexus-claude:/chat-fallback-1');
		class FakeRemoteTab extends EditorInput {
			override get typeId() { return 'workbench.input.adeRemote'; }
			readonly resource = URI.parse('aexus-native://aexus+gpu-server/home/djf/develop/hacking-opensource/Demons?claude#b8db04c1-e6e4-47b5-9e42-d65c7d592399');
			readonly request = this.resource;
			readonly sessionResource = remoteSessionUri;
			override getName() { return 'cyber-VNC'; }
		}
		const remoteTab = store.add(new FakeRemoteTab());
		const chatTab = store.add(inst.createInstance(ChatEditorInput, chatSessionUri, { title: { preferred: 'Cloud Chat Fallback' } }));
		inst.stub(IEditorService, {
			activeEditor: remoteTab,
			editors: [remoteTab, chatTab],
			onDidActiveEditorChange: Event.None,
			onDidVisibleEditorsChange: Event.None,
		});
		inst.stub(ICommandService, {}, 'executeCommand', async <T>(command: string, uri?: URI) => {
			if (command === 'aexus.agentEngines.info' && uri?.toString() === chatSessionUri.toString()) {
				return {
					resource: chatSessionUri,
					projectUri: URI.parse('aexus-ssh://GPU-server/home/djf/develop/hacking-opensource/Demons'),
					label: 'Cloud Chat Fallback',
					engineId: 'aexus-claude',
				} as T;
			}
			return undefined as T;
		});
		const scannedAliases: string[] = [];
		inst.stub(IAdeSessionsService, {
			getEngines: async () => [],
			onDidChangeEngines: Event.None,
			onDidChangeSessions: Event.None,
			getIcon: () => undefined,
			getEngineName: () => 'Claude Code',
			catalog: async () => [],
			fastLocalScan: async () => [],
			fastScanHost: async (alias: string) => {
				scannedAliases.push(alias);
				return { ok: true, sessions: [] };
			},
			getLiveStatus: async () => undefined,
		});
		const container = new class extends mock<ViewContainer>() { override readonly id = 'ade-test-remote'; }();
		inst.stub(IViewDescriptorService, {
			getViewLocationById: () => ViewContainerLocation.AuxiliaryBar, onDidChangeLocation: Event.None,
			getViewDescriptorById: () => null, getViewContainerByViewId: () => container, getDefaultContainerById: () => container,
			getViewContainerModel: () => new class extends mock<IViewContainerModel>() {
				override readonly title = 'ADE';
				override readonly onDidChangeContainerInfo = Event.None;
			}(),
		});
		class TestPane extends AdeActiveSessionsViewPane {
			renderInto(parent: HTMLElement) {
				this.renderBody(parent);
				this.layoutBody(480, 340);
			}
		}
		const host = append(document.body, $('.monaco-workbench'));
		host.style.cssText = 'position:fixed;top:0;left:0;z-index:10000;width:340px;height:480px;';
		store.add({ dispose: () => host.remove() });
		const pane = store.add(inst.createInstance(TestPane, { id: ADE_ACTIVE_SESSIONS_VIEW_ID, title: 'Sessions' }));
		pane.renderInto(host);
		await pane.refreshAll(true);
		await new Promise(r => setTimeout(r, 80));

		assert.ok(scannedAliases.includes('bupt208'), `Expected canonical host 'bupt208', got ${JSON.stringify(scannedAliases)}`);
		const entries = pane.categoryEntries;
		const remoteEntry = entries.find(e => e.key === remoteSessionUri.toString());
		assert.ok(remoteEntry, 'RemoteAgentInput open tab should be indexed in AdeActiveSessionsView');
		assert.strictEqual(remoteEntry.projectUri.scheme, 'aexus-ssh');
		assert.strictEqual(remoteEntry.projectUri.path, '/home/djf/develop/hacking-opensource/Demons');
		assert.strictEqual(remoteEntry.hostId, 'bupt208');
		assert.strictEqual(remoteEntry.projectName, 'Demons');

		const chatEntry = entries.find(e => e.key === chatSessionUri.toString());
		assert.ok(chatEntry, 'Open ChatEditorInput should resolve projectUri via aexus.agentEngines.info');
		assert.strictEqual(chatEntry.projectUri.scheme, 'aexus-ssh');
		assert.strictEqual(chatEntry.hostId, 'bupt208');
		assert.strictEqual(chatEntry.projectName, 'Demons');
	});

	test('auto-compacts bloated customTitles on load and never persists non-custom catalog title batches', () => {
		const inst = workbenchInstantiationService({ contextService: () => new TestContextService(testWorkspace(URI.file('/qa/Perf'))) }, store);
		const storage = inst.get(IStorageService);
		const STORAGE_KEY = 'aexus.ade.activeSessions.customTitles.v1';

		const bloated: Record<string, string> = {};
		for (let i = 0; i < 1200; i++) {
			bloated[`aexus-codex:/old-${i}`] = i === 1199 ? 'Oversized\n' + 'z'.repeat(35_000) : `Old Title ${i}`;
		}
		storage.store(STORAGE_KEY, JSON.stringify(bloated), StorageScope.PROFILE, StorageTarget.USER);

		const batchEmitter = store.add(new Emitter<readonly URI[]>());
		const titles = new Map<string, string>();
		const customKeys = new Set<string>();
		inst.stub(IAdeSessionsService, {
			getEngines: async () => [],
			onDidChangeEngines: Event.None,
			onDidChangeSessions: Event.None,
			onDidChangeSessionTitles: batchEmitter.event,
			getSessionTitle: (res: URI) => titles.get(res.toString()),
			isCustomSessionTitle: (res: URI) => customKeys.has(res.toString()),
			getIcon: () => undefined,
			getEngineName: () => 'Codex',
			catalog: async () => [],
			fastLocalScan: async () => [],
			getLiveStatus: async () => undefined,
		});
		inst.stub(IAdeCloudHostBackendService, { onDidChangeHosts: Event.None, listHosts: async () => [] });
		inst.stub(IChatService, { getSession: () => undefined, getSessionTitle: () => undefined, onDidSubmitRequest: Event.None });
		const container = new class extends mock<ViewContainer>() { override readonly id = 'ade-test-compact'; }();
		inst.stub(IViewDescriptorService, {
			getViewLocationById: () => ViewContainerLocation.AuxiliaryBar, onDidChangeLocation: Event.None,
			getViewDescriptorById: () => null, getViewContainerByViewId: () => container, getDefaultContainerById: () => container,
			getViewContainerModel: () => new class extends mock<IViewContainerModel>() {
				override readonly title = 'ADE';
				override readonly onDidChangeContainerInfo = Event.None;
			}(),
		});

		store.add(inst.createInstance(AdeActiveSessionsViewPane, { id: ADE_ACTIVE_SESSIONS_VIEW_ID, title: 'Sessions' }));

		const compactedRaw = storage.get(STORAGE_KEY, StorageScope.PROFILE);
		assert.ok(compactedRaw, 'Compacted customTitles should be persisted on load');
		const compacted = JSON.parse(compactedRaw) as Record<string, string>;
		const keys = Object.keys(compacted);
		assert.strictEqual(keys.length, 500, 'Loaded customTitles must be capped at 500 entries');
		assert.ok(compacted['aexus-codex:/old-1199'].length <= MAX_SESSION_TITLE_LENGTH, 'Oversized stored title must be truncated to <= 240 chars');
		assert.strictEqual(compacted['aexus-codex:/old-1199'].includes('\n'), false);

		const storeSpy = sinon.spy(storage, 'store');
		store.add({ dispose: () => storeSpy.restore() });

		const catalogBatch: URI[] = [];
		for (let i = 0; i < 1000; i++) {
			const res = URI.parse(`aexus-codex:/catalog-${i}`);
			titles.set(res.toString(), `Catalog Session ${i}`);
			catalogBatch.push(res);
		}
		batchEmitter.fire(catalogBatch);

		assert.strictEqual(storeSpy.callCount, 0, '1,000 non-custom catalog titles must trigger 0 storage.store calls');
		const afterRaw = storage.get(STORAGE_KEY, StorageScope.PROFILE)!;
		const after = JSON.parse(afterRaw) as Record<string, string>;
		assert.strictEqual(after['aexus-codex:/catalog-0'], undefined, 'Non-custom catalog titles must never be persisted to customTitles');
		assert.strictEqual(Object.keys(after).length, 500);
	});
});
