/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import sinon from 'sinon';
import { Emitter, Event } from '../../../../../base/common/event.js';
import { timeout } from '../../../../../base/common/async.js';
import { DisposableStore } from '../../../../../base/common/lifecycle.js';
import { URI } from '../../../../../base/common/uri.js';
import { mock } from '../../../../../base/test/common/mock.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { CommandsRegistry, ICommandService } from '../../../../../platform/commands/common/commands.js';
import { IConfirmation, IDialogService } from '../../../../../platform/dialogs/common/dialogs.js';
import { EditorActivation } from '../../../../../platform/editor/common/editor.js';
import { SyncDescriptor } from '../../../../../platform/instantiation/common/descriptors.js';
import { IStorageService, StorageScope, StorageTarget } from '../../../../../platform/storage/common/storage.js';
import { IWorkspaceContextService } from '../../../../../platform/workspace/common/workspace.js';
import { Workspace } from '../../../../../platform/workspace/test/common/testWorkspace.js';
import { ADE_PRIMARY_PROJECTS_WORKSPACE_URI_KEY } from '../../../../browser/actions/workspaceCommands.js';
import { EditorInput } from '../../../../common/editor/editorInput.js';
import { GroupDirection, GroupLocation, IEditorGroup, IEditorGroupsService } from '../../../../services/editor/common/editorGroupsService.js';
import { columnToEditorGroup, editorGroupToColumn, isAgentSessionEditorInput } from '../../../../services/editor/common/editorGroupColumn.js';
import { findGroup } from '../../../../services/editor/common/editorGroupFinder.js';
import { IEditorService, SIDE_GROUP } from '../../../../services/editor/common/editorService.js';
import { IConfigurationService } from '../../../../../platform/configuration/common/configuration.js';
import { IViewsService } from '../../../../services/views/common/viewsService.js';
import { createEditorPart, registerTestEditor, TestEditorInput, workbenchInstantiationService } from '../../../../test/browser/workbenchTestServices.js';
import { TestContextService } from '../../../../test/common/workbenchTestServices.js';
import { IChatService } from '../../../chat/common/chatService/chatService.js';
import { ChatEditorInput } from '../../../chat/browser/widgetHosts/editor/chatEditorInput.js';
import { IChatSessionsService } from '../../../chat/common/chatSessionsService.js';
import { ModifiedFileEntryState } from '../../../chat/common/editing/chatEditingService.js';
import { CustomEditorInput } from '../../../customEditor/browser/customEditorInput.js';
import { ICustomEditorService } from '../../../customEditor/common/customEditor.js';
import { IOverlayWebview } from '../../../webview/browser/webview.js';
import { WebviewInput } from '../../../webviewPanel/browser/webviewEditorInput.js';
import { IWebviewWorkbenchService } from '../../../webviewPanel/browser/webviewWorkbenchService.js';
import '../../browser/adeControl.js';
import { AdePageTab, AdePageTabSerializer } from '../../browser/adePageTab.js';
import { ADE_MAIN_PAGES_BACKUP_KEY, AdePages } from '../../browser/adePages.js';
import { AdeExtensionWebviewEditorInput } from '../../browser/adeSessionEditor.js';
import { IWebviewManagerService, WebviewEvictionSafety } from '../../../../../platform/webview/common/webviewManagerService.js';
import { TestConfigurationService } from '../../../../../platform/configuration/test/common/testConfigurationService.js';
import { IBrowserViewWorkbenchService } from '../../../browserView/common/browserView.js';
import {
	ACTIVE_PAGE_IDLE_EVICT_MS,
	ADE_MEMORY_WORKING_SET_BUDGET_CONFIG_KEY,
	AdeSessionHibernationService,
	DEFAULT_MAX_RESIDENT_WEBVIEWS,
	getHibernationStatusSnapshot,
	HIDDEN_PAGE_IDLE_EVICT_MS,
	MRU_GRACE_PERIOD_MS,
	registerRemoteEvictionSafetyChecker,
	registerWebviewEvictionSafetyChecker,
} from '../../browser/adeSessionHibernation.js';
import { IExtensionService } from '../../../../services/extensions/common/extensions.js';
import { INotificationService } from '../../../../../platform/notification/common/notification.js';
import { IProjectNavigationService } from '../../../files/browser/projectNavigationService.js';
import { editorCodexHostQuery, isProvisionalDraftEditor, markProvisionalDraftEditor, openNativeEditor } from '../../browser/adeNativeEditor.js';
import { CODEX_EDITOR_VIEW_TYPE } from '../../browser/adeNativeSessionBinder.js';
import { borrowSingletonSessionEditor, IAdeEngineSession, IAdeSessionsService, isSingletonSessionEditor } from '../../browser/adeSessionsService.js';
import { IAdeProjectsService } from '../../common/ade.js';

class SessionInput extends TestEditorInput {
	constructor(readonly title: string, readonly sessionResource = URI.parse('aexus-pi:/' + title)) {
		super(URI.parse('test-view:/' + sessionResource.path), 'workbench.input.adeRemote');
	}
	override getName() { return this.title; }
}

suite('AdePages', () => {
	const suiteStore = ensureNoDisposablesAreLeakedInTestSuite();
	const projectUri = URI.file('/projects/Atlas');

	async function setupPages() {
		const store = suiteStore.add(new DisposableStore());
		const inst = workbenchInstantiationService(undefined, store);
		const catalog: IAdeEngineSession[] = [];
		inst.stub(IAdeSessionsService, { onDidChangeEngines: Event.None, getEngineName: () => 'Agent', getIcon: () => undefined, catalog: async () => catalog });
		inst.stub(IViewsService, {});
		inst.stub(IChatService, {});
		inst.stub(IChatSessionsService, { getChatSessionContribution: () => undefined, getAllChatSessionContributions: () => [] });
		store.add(registerTestEditor('adePagesTest', [new SyncDescriptor(TestEditorInput), new SyncDescriptor(AdePageTab)]));
		const part = await createEditorPart(inst, store);
		inst.stub(IEditorGroupsService, part);
		const adePages = store.add(inst.createInstance(AdePages));
		await part.whenRestored;
		const run = <T = ReturnType<AdePages['listPages']>>(verb: string, ...args: string[]) =>
			inst.invokeFunction(CommandsRegistry.getCommand('aexus.pages')!.handler, verb, args[0], args[1], undefined, args) as unknown as Promise<T>;
		const move = (...args: string[]) => run<Awaited<ReturnType<AdePages['moveTabs']>>>('move', ...args);
		const main = part.activeGroup;
		const home = (await run('list'))[0].name;
		const addPage = async (name: string) => {
			await run('new', name, '--background');
			return part.groups.at(-1)!;
		};
		const put = async <T extends EditorInput>(group: IEditorGroup, editor: T, sticky = false) => {
			store.add(editor);
			await group.openEditor(editor, { pinned: true, sticky, index: group.count, preserveFocus: true, activation: EditorActivation.PRESERVE, inactive: group.count > 0 });
			return editor;
		};
		const placeholder = (title: string) => inst.createInstance(AdePageTab, { resource: URI.parse('aexus-pi:/' + title), label: title, engineId: 'aexus-pi', projectUri });
		return { inst, part, adePages, run, move, main, home, addPage, put, catalog, placeholder };
	}

	test('creates named or unnamed background pages and validates arguments before creating groups', async () => {
		const { part, run, main, move } = await setupPages();
		const list = await run('new', '--background');
		assert.ok(list[1].name && list[1].name !== '--background');
		await run('new', '--background', 'Two');
		await run('new', 'Three', '--background');
		assert.strictEqual(part.activeGroup, main);
		assert.strictEqual(part.groups.filter(g => !g.pageHidden).length, 1);
		await assert.rejects(run('new', 'a', 'b'));
		await assert.rejects(run('new', '--unknown'));
		for (const args of [[], [''], ['--to'], ['--to', 'Two', '--to', 'Three'], ['--to', '--create'], ['Two', '--from'], ['Two', '--from', ''], ['Two', '--from', '--switch'], ['Two', '--switch', '--background'], ['Two', '--unknown']]) {
			await assert.rejects(move(...args));
		}
		await assert.rejects(move('Missing'), /Choose a page from page list/);
		await assert.rejects(move('Missing', '--create', '--from', 'Bad'), /Unknown source page: Bad/);
		assert.strictEqual(part.count, 4);
		await run('new', 'Foreground');
		assert.notStrictEqual(part.activeGroup, main);
	});

	test('moves active tabs in place, preserving the legacy switch and the last empty group', async () => {
		const { part, main, move, put, home } = await setupPages();
		const input = await put(main, new SessionInput('Alpha'));
		const result = await move('Two', '--create');
		assert.deepStrictEqual(result, {
			toPage: 'Two', created: true, switched: false, fromPages: [home],
			moved: [{ title: 'Alpha', uri: 'aexus-pi:/Alpha', pinned: false, interrupted: false, fromPage: home }], skipped: [],
			pages: [
				{ name: home, active: true, position: 1, index: 0, tabCount: 0, interruptedCount: 0, tabs: [] },
				{ name: 'Two', active: false, position: 2, index: 1, tabCount: 1, interruptedCount: 0, tabs: [{ title: 'Alpha', uri: 'aexus-pi:/Alpha', pinned: false, interrupted: false }] },
			],
		});
		assert.strictEqual(part.activeGroup, main);
		assert.strictEqual(main.count, 0);
		assert.strictEqual(main.keepEmpty, true);
		assert.deepStrictEqual((await move('Empty', '--create')).moved, []);
		assert.strictEqual((await move('Two', '--create')).created, false);
		assert.strictEqual((await move(home, input.sessionResource.toString())).switched, false);
		assert.strictEqual(main.activeEditor, input);
		assert.strictEqual((await move('--to', 'Two')).switched, false);
		assert.strictEqual(part.activeGroup, main);
		assert.strictEqual((await move(home, '--from', 'Two')).moved.length, 1);
		assert.strictEqual((await move('Two')).switched, true);
		assert.strictEqual(part.activeGroup.activeEditor, input);
		assert.notStrictEqual(part.activeGroup, main);
		assert.strictEqual((await move(home, '--background')).switched, false);
		assert.strictEqual(main.activeEditor, input);
		assert.notStrictEqual(part.activeGroup, main);
		assert.ok(!input.isDisposed());
	});

	test('resolves sessions, raw resources and unique names in caller order across background pages', async () => {
		const { main, home, part, move, put, addPage } = await setupPages();
		const foreground = await put(main, new SessionInput('Keep'));
		const left = await addPage('Left');
		const right = await addPage('Right');
		const target = await addPage('Target');
		const active = await put(target, new SessionInput('Stay'));
		const one = await put(left, new SessionInput('One'));
		const two = await put(right, new SessionInput('Two'));
		const draft = await put(left, new TestEditorInput(URI.parse('draft:/unsent'), 'draft'));
		await put(left, new SessionInput('Same', URI.parse('aexus-pi:/a')));
		await put(right, new SessionInput('Same', URI.parse('aexus-pi:/b')));
		const result = await move(two.sessionResource.toString(), '--to', 'Target', 'One', 'draft:/unsent', 'Same', 'Missing', 'Two');
		assert.deepStrictEqual(result.fromPages, ['Right', 'Left']);
		assert.deepStrictEqual(result.skipped, [
			{ ref: 'Same', reason: 'ambiguous' }, { ref: 'Missing', reason: 'not-found' }, { ref: 'Two', reason: 'already-on-target' },
		]);
		assert.deepStrictEqual(target.editors, [active, two, one, draft]);
		assert.strictEqual(target.activeEditor, active);
		assert.strictEqual(part.activeGroup.activeEditor, foreground);
		assert.deepStrictEqual((await move(home, 'Same', '--from', 'Left')).fromPages, ['Left']);
		assert.strictEqual(main.activeEditor, foreground);
		assert.deepStrictEqual((await move(home, '--from', home)).skipped.map(t => t.reason), ['already-on-target', 'already-on-target']);
	});

	test('moves whole pages in source order, preserves sticky and pinned tabs, and switches only at the end', async () => {
		const { part, main, home, addPage, put, move } = await setupPages();
		const other = await addPage('Other');
		const a = await put(other, new SessionInput('A'), true);
		const b = await put(other, new SessionInput('B'));
		const c = await put(main, new SessionInput('C'));
		const d = await put(main, new SessionInput('D'));
		const switches: number[] = [];
		suiteStore.add(part.onDidChangeActiveGroup(g => switches.push(g.id)));
		const result = await move('--from', 'Other', 'Batch', '--from', home, '--create', '--switch');
		const target = part.activeGroup;
		assert.deepStrictEqual(result.fromPages, ['Other', home]);
		assert.deepStrictEqual(result.moved.map(t => t.title), ['A', 'B', 'C', 'D']);
		assert.deepStrictEqual(target.editors, [a, b, c, d]);
		assert.ok(target.isSticky(a) && !target.isSticky(b) && target.editors.every(e => target.isPinned(e)));
		assert.strictEqual(target.activeEditor, a);
		assert.deepStrictEqual(switches, [target.id]);
		assert.ok(main.isEmpty && other.isEmpty && main.keepEmpty && other.keepEmpty);
	});

	test('replaces placeholders in place and reveals the matching split instead of the last active group', async () => {
		const { main, part, home, run, put, placeholder, move } = await setupPages();
		const live = await put(main, new SessionInput('Live'));
		await run('new', 'Target');
		const target = part.activeGroup;
		const keep = await put(target, new SessionInput('Keep'));
		const deferred = await put(target, placeholder('Live'));
		const end = await put(target, new SessionInput('End'));
		const split = part.addGroup(target, GroupDirection.RIGHT);
		await put(split, new SessionInput('Split'));
		part.activateGroup(split);
		await run('switch', home);
		const result = await move('Target', 'Live', '--switch');
		assert.strictEqual(result.moved[0].deduplicated, true);
		assert.strictEqual(part.activeGroup, target);
		assert.strictEqual(target.activeEditor, live);
		assert.deepStrictEqual(target.editors, [keep, live, end]);
		assert.ok(deferred.isDisposed() && !live.isDisposed());
		await run('switch', home);
		const already = await move('Target', 'Live', '--switch');
		assert.deepStrictEqual(already.skipped, [{ ref: 'Live', reason: 'already-on-target' }]);
		assert.strictEqual(part.activeGroup.activeEditor, live);
	});

	test('removing a background split repairs the active group and keeps the last empty group', async () => {
		const { inst, main, part, home, run, put, move } = await setupPages();
		await put(main, new SessionInput('First'));
		const split = part.addGroup(main, GroupDirection.RIGHT);
		await put(split, new SessionInput('Second'));
		part.activateGroup(main);
		await run('new', 'Target');
		const result = await move('Target', '--from', home);
		assert.deepStrictEqual(result.moved.map(t => t.title), ['First', 'Second']);
		assert.ok(!part.getGroup(main.id));
		const saved = inst.get(IStorageService).getObject<{ name: string; active: number }[]>('aexus.mainPages.v1', StorageScope.WORKSPACE);
		assert.strictEqual(saved?.find(page => page.name === home)?.active, split.id);
		await run('switch', home);
		assert.strictEqual(part.activeGroup, split);
		assert.ok(split.isEmpty && split.keepEmpty);
	});

	test('deduplicates a placeholder and an editing chat into live target tabs without confirmation', async () => {
		const { main, inst, placeholder, put, move, addPage } = await setupPages();
		const target = await addPage('Target');
		const keep = await put(target, new SessionInput('Live'));
		const match = await put(target, new SessionInput('Editing'));
		await put(main, new SessionInput('Stay'));
		const deferred = await put(main, placeholder('Live'));
		const chat = await put(main, inst.createInstance(ChatEditorInput, match.sessionResource, { title: { override: 'Editing' } }));
		Object.defineProperty(chat, 'model', { value: { editingSession: { entries: { get: () => [{ state: { get: () => ModifiedFileEntryState.Modified } }] } } } });
		assert.ok(chat.showConfirm());
		const close = sinon.spy(chat, 'closeForMove');
		const result = await move('Target', 'Live', 'Editing');
		assert.ok(close.calledOnceWithExactly(main));
		assert.ok(chat.isDisposed() && deferred.isDisposed());
		assert.deepStrictEqual(result.moved.map(t => t.deduplicated), [true, true]);
		assert.deepStrictEqual(target.editors, [keep, match]);
		assert.strictEqual(target.activeEditor, keep);
	});

	test('keeps webview, custom, shared surface, remote and chat inputs alive until the target page closes', async () => {
		const { inst, main, addPage, put, move, run } = await setupPages();
		inst.stub(ICustomEditorService, { getCustomEditorCapabilities: () => undefined });
		inst.stub(IWebviewWorkbenchService, {});
		const target = await addPage('Target');
		await put(main, new SessionInput('Source'));
		await put(target, new SessionInput('Destination'));
		const panel = () => new class extends mock<IOverlayWebview>() { override dispose() { } }();
		const webview = inst.createInstance(WebviewInput, { name: 'Claude', viewType: 'panel', providedId: undefined, iconPath: undefined }, panel());
		webview.agentSessionResource = URI.parse('aexus-claude:/claude');
		const custom = inst.createInstance(CustomEditorInput, { resource: URI.parse('openai-codex://route/local/codex'), viewType: 'chatgpt.conversationEditor', preferredName: 'Codex', webviewTitle: undefined, iconPath: undefined }, panel(), {});
		const native = inst.createInstance(AdeExtensionWebviewEditorInput, 'antigravity', 'panel', 'google.google-antigravity', 'aexus-antigravity', {
			projectId: projectUri.toString(), session: 'aexus-antigravity:/live', nativeId: 'live',
		});
		const remote = new SessionInput('SSH');
		const chat = inst.createInstance(ChatEditorInput, URI.parse('aexus-pi:/chat'), { title: { override: 'Chat' } });
		const inputs = [webview, custom, native, remote, chat];
		for (const input of inputs) { await put(main, input); }
		const result = await move('Target', 'aexus-claude:/claude', custom.resource.toString(), 'aexus-antigravity:/live', 'SSH', 'aexus-pi:/chat');
		assert.strictEqual(result.moved.length, inputs.length);
		assert.deepStrictEqual(result.skipped, []);
		inputs.forEach((input, i) => {
			assert.strictEqual(target.editors[i + 1], input);
			assert.ok(!input.isDisposed());
		});
		await run('close', 'Target', '--yes');
		assert.ok(inputs.every(input => input.isDisposed()));
	});

	test('control forwards all flags and references and keeps project collection in the correct slot', async () => {
		const { inst, part, main, put, catalog } = await setupPages();
		const args = ['--from', 'A', '--from', 'B', '--to', 'New', 'one', 'two', '--create', '--switch'];
		const execute = sinon.stub().resolves();
		inst.stub(ICommandService, { executeCommand: execute });
		const control = (...args: string[]) => inst.invokeFunction(CommandsRegistry.getCommand('aexus.ade.control')!.handler, ['page', ...args]);
		await control('move', ...args);
		assert.deepStrictEqual(execute.firstCall.args, ['aexus.pages', 'move', '--from', 'A', undefined, args]);
		await control('new', '--background');
		assert.deepStrictEqual(execute.secondCall.args, ['aexus.pages', 'new', '--background', undefined, undefined, ['--background']]);
		inst.get(IAdeProjectsService).registerProject(projectUri);
		await control('project', 'Atlas');
		assert.deepStrictEqual(execute.thirdCall.args, ['aexus.pages', 'project', projectUri.toString(), undefined, undefined, ['Atlas']]);
		const first = await put(main, new SessionInput('A'), true);
		const second = await put(main, new SessionInput('B'));
		catalog.push(...[first, second].map(input => ({ resource: input.sessionResource, projectUri, label: input.title, engineId: 'aexus-pi' })));
		const changes: number[] = [];
		suiteStore.add(part.onDidChangeActiveGroup(group => changes.push(group.id)));
		await inst.invokeFunction(CommandsRegistry.getCommand('aexus.pages')!.handler, 'project', projectUri.toString());
		const target = part.activeGroup;
		assert.deepStrictEqual(changes, [target.id]);
		assert.deepStrictEqual(target.editors, [first, second]);
		assert.strictEqual(target.activeEditor, first);
		assert.ok(target.isSticky(first));
	});

	test('loadTab closes AdePageTab placeholder when native open resolves in another visible split group on the same page', async () => {
		const store = suiteStore.add(new DisposableStore());
		const inst = workbenchInstantiationService(undefined, store);
		const remoteSession = URI.parse('aexus-claude:/split-remote-1');
		const cloudProj = URI.parse('aexus-ssh://bupt208/home/djf/develop/app');
		let splitGroup: IEditorGroup | undefined = undefined;
		let resolvedInput: SessionInput | undefined = undefined;
		inst.stub(IAdeSessionsService, {
			onDidChangeEngines: Event.None,
			getEngineName: () => 'Claude Code',
			getIcon: () => undefined,
			catalog: async () => [],
			openNativeEditor: async () => {
				resolvedInput = store.add(new SessionInput('RemoteSplit', remoteSession));
				await splitGroup!.openEditor(resolvedInput, { pinned: true });
				return true;
			},
		});
		inst.stub(IViewsService, {});
		inst.stub(IChatService, {});
		inst.stub(IChatSessionsService, { getChatSessionContribution: () => undefined, getAllChatSessionContributions: () => [] });
		store.add(registerTestEditor('adePagesSplitTest', [new SyncDescriptor(TestEditorInput), new SyncDescriptor(AdePageTab)]));
		const part = await createEditorPart(inst, store);
		inst.stub(IEditorGroupsService, part);
		store.add(inst.createInstance(AdePages));
		await part.whenRestored;

		const main = part.activeGroup;
		const keep = store.add(new TestEditorInput(URI.parse('draft:/keep'), 'keep'));
		await main.openEditor(keep, { pinned: true });
		splitGroup = part.addGroup(main, GroupDirection.RIGHT);
		const other = store.add(new TestEditorInput(URI.parse('draft:/other'), 'other'));
		await splitGroup.openEditor(other, { pinned: true });

		const placeholder = store.add(inst.createInstance(AdePageTab, {
			resource: remoteSession,
			label: 'RemoteSplit',
			engineId: 'aexus-claude',
			projectUri: cloudProj,
			nativeId: 'split-remote-1',
		}));
		await main.openEditor(placeholder, { pinned: true });
		part.activateGroup(main);
		assert.strictEqual(main.activeEditor, placeholder);

		await inst.invokeFunction(CommandsRegistry.getCommand('aexus.pages')!.handler, 'retry');
		assert.ok(placeholder.isDisposed(), 'AdePageTab placeholder should be closed even when resolved editor opened in another visible group');
		assert.ok(!main.editors.includes(placeholder));
		assert.strictEqual(splitGroup.activeEditor, resolvedInput);
	});

	test('supports page order, upgraded page reorder keywords/positions/before-after, safe close focus, and whitespace create', async () => {
		const { run, home, part } = await setupPages();
		await run('new', 'Alpha', '--background');
		await run('new', 'Beta', '--background');
		await run('new', 'Gamma', '--background');

		// Whitespace title falls back to localized default base ("Page" / "Page 2") instead of " 2".
		await run('new', '   ', '--background');
		const afterBlank1 = await run('new', '   ', '--background');
		const blankNames = afterBlank1.slice(-2).map(p => p.name);
		assert.ok(blankNames.every(n => !n.startsWith(' ') && n.trim().length > 0), `Expected non-blank page names, got ${JSON.stringify(blankNames)}`);
		assert.ok(blankNames[1].endsWith(' 2'));

		// Close the two extra blank pages cleanly without disturbing active home page.
		await run('close', blankNames[1], '--yes');
		await run('close', blankNames[0], '--yes');
		assert.strictEqual((await run('list')).find(p => p.active)?.name, home);

		// Enriched listPages includes 1-based position, 0-based index, and tabCount.
		const initial = await run('list');
		assert.deepStrictEqual(initial.map(p => [p.name, p.position, p.index, p.tabCount]), [
			[home, 1, 0, 0], ['Alpha', 2, 1, 0], ['Beta', 3, 2, 0], ['Gamma', 4, 3, 0],
		]);

		// `page order` with no args reads order; partial list brings listed pages to top, preserving rest.
		assert.deepStrictEqual((await run('order')).map(p => p.name), [home, 'Alpha', 'Beta', 'Gamma']);
		assert.deepStrictEqual((await run('order', 'Gamma', 'Alpha')).map(p => p.name), ['Gamma', 'Alpha', home, 'Beta']);
		await assert.rejects(run('order', 'Missing'), /Unknown page: Missing/);
		await assert.rejects(run('order', 'Alpha', 'Alpha'), /Duplicate page name: Alpha/);

		// `page reorder` keywords: top, bottom, up, down, 1-based position, before/after, and multi-name delegation.
		assert.deepStrictEqual((await run('reorder', 'Beta', 'top')).map(p => p.name), ['Beta', 'Gamma', 'Alpha', home]);
		assert.deepStrictEqual((await run('reorder', 'Beta', 'down')).map(p => p.name), ['Gamma', 'Beta', 'Alpha', home]);
		assert.deepStrictEqual((await run('reorder', 'Beta', 'up')).map(p => p.name), ['Beta', 'Gamma', 'Alpha', home]);
		assert.deepStrictEqual((await run('reorder', 'Beta', 'bottom')).map(p => p.name), ['Gamma', 'Alpha', home, 'Beta']);
		assert.deepStrictEqual((await run('reorder', 'Beta', '2')).map(p => p.name), ['Gamma', 'Beta', 'Alpha', home]);
		await assert.rejects(run('reorder', 'Beta', '0'), /Page position must be >= 1/);
		assert.deepStrictEqual((await run('reorder', 'Gamma', 'Alpha', 'after')).map(p => p.name), ['Beta', 'Alpha', 'Gamma', home]);
		assert.deepStrictEqual((await run('reorder', home, 'Beta', 'before')).map(p => p.name), [home, 'Beta', 'Alpha', 'Gamma']);
		assert.deepStrictEqual((await run('reorder', 'Alpha', 'Gamma', 'Beta')).map(p => p.name), ['Alpha', 'Gamma', 'Beta', home]);
		// Legacy 2-arg `reorder SOURCE TARGET` remains compatible.
		assert.deepStrictEqual((await run('reorder', 'Beta', 'Alpha')).map(p => p.name), ['Beta', 'Alpha', 'Gamma', home]);

		// Closing a background page keeps the current active page intact.
		await run('switch', 'Alpha');
		const activeGroupBeforeClose = part.activeGroup;
		await run('close', 'Beta', '--yes');
		assert.strictEqual((await run('list')).find(p => p.active)?.name, 'Alpha');
		assert.strictEqual(part.activeGroup, activeGroupBeforeClose);

		// Closing the current page moves focus to the adjacent neighbor (Gamma), not jumping to home/end arbitrarily.
		// Current order: ['Alpha', 'Gamma', home] (Alpha is at index 0 -> neighbor at min(0, 1) = Gamma).
		await run('close', 'Alpha', '--yes');
		assert.strictEqual((await run('list')).find(p => p.active)?.name, 'Gamma');
	});

	test('copyTabs preserves source tab, deduplicates same target page, supports page copy CLI, and borrows singletons safely with sticky state', async () => {
		const { inst, main, home, addPage, put, run } = await setupPages();
		const target = await addPage('PageB');
		const sessionUri = URI.parse('aexus-claude:/shared-session');
		const panel = new class extends mock<IOverlayWebview>() { override dispose() { } }();
		const live = await put(main, inst.createInstance(WebviewInput, { name: 'Claude Live', viewType: 'panel', providedId: undefined, iconPath: undefined }, panel), true);
		live.agentSessionResource = sessionUri;
		const plain = await put(main, new TestEditorInput(URI.parse('file:///tmp/plain.ts'), 'plain'));

		// `page copy` copies session tab as lightweight AdePageTab without removing source tab.
		const copy = (...args: string[]) => run<Awaited<ReturnType<AdePages['copyTabs']>>>('copy', ...args);
		const firstCopy = await copy('PageB', sessionUri.toString());
		assert.strictEqual(firstCopy.copied.length, 1);
		assert.strictEqual(firstCopy.copied[0].uri, sessionUri.toString());
		assert.strictEqual(firstCopy.skipped.length, 0);
		assert.ok(main.editors.includes(live), 'Source page must keep its original tab');
		assert.strictEqual(target.editors.length, 1);
		assert.ok(target.editors[0] instanceof AdePageTab);
		assert.strictEqual(target.isSticky(target.editors[0]), true, 'copyTabs must preserve sticky/pinned state on copied tab');
		suiteStore.add(target.editors[0]);
		const listedAfterCopy = await run('list');
		assert.strictEqual(listedAfterCopy.find(p => p.name === 'PageB')?.tabs[0]?.pinned, true);

		// Same-page duplicate guard: copying the same session again to PageB is a clean no-op.
		const secondCopy = await copy('PageB', sessionUri.toString());
		assert.strictEqual(secondCopy.copied.length, 0);
		assert.deepStrictEqual(secondCopy.skipped, [{ ref: sessionUri.toString(), reason: 'already-on-target' }]);
		assert.strictEqual(target.editors.length, 1);

		// Non-session tabs are skipped with 'not-session'.
		const nonSessionCopy = await copy('PageB', plain.resource.toString());
		assert.strictEqual(nonSessionCopy.copied.length, 0);
		assert.deepStrictEqual(nonSessionCopy.skipped, [{ ref: plain.resource.toString(), reason: 'not-session' }]);

		// Borrowing singleton from Page A (main) to Page B (target) preserves Page A's slot as an AdePageTab AND preserves sticky state.
		assert.strictEqual(isSingletonSessionEditor(live), true);
		const borrowed = await borrowSingletonSessionEditor(inst, main, live, target, {
			resource: sessionUri,
			label: 'Claude Live',
			engineId: 'aexus-claude',
			projectUri,
		}, 0);
		assert.strictEqual(borrowed, true);
		assert.ok(target.editors.includes(live), 'Target page should receive the live singleton');
		assert.strictEqual(target.isSticky(live), true, 'Sticky state should be preserved on target page');
		const mainPlaceholder = main.editors.find(e => e instanceof AdePageTab);
		assert.ok(mainPlaceholder, 'Source page must retain an AdePageTab placeholder in place');
		suiteStore.add(mainPlaceholder!);
		assert.strictEqual(main.isSticky(mainPlaceholder!), true, 'Source placeholder should preserve sticky state');

		// Live adeRemote editors are borrowable singletons; dormant ones are not.
		const remoteLive = suiteStore.add(new SessionInput('RemoteLive'));
		Object.defineProperty(remoteLive, 'hasLiveView', { value: true });
		const remoteDormant = suiteStore.add(new SessionInput('RemoteDormant'));
		Object.defineProperty(remoteDormant, 'hasLiveView', { value: false });
		assert.strictEqual(isSingletonSessionEditor(remoteLive), true);
		assert.strictEqual(isSingletonSessionEditor(remoteDormant), false);
		assert.strictEqual((await run('list')).some(p => p.name === home), true);
	});

	test('confirmClose prompts before closing a page and closes pinned tabs only after confirmation', async () => {
		const { inst, adePages, addPage, put, run } = await setupPages();
		const targetGroup = await addPage('Protected');
		const pinnedSession = await put(targetGroup, new SessionInput('PinnedTab'), true);
		const normalSession = await put(targetGroup, new SessionInput('NormalTab'), false);
		assert.strictEqual(targetGroup.isSticky(pinnedSession), true);

		const seen: IConfirmation[] = [];
		let allowConfirm = false;
		const confirmStub = sinon.stub(inst.get(IDialogService), 'confirm').callsFake(async (confirmation: IConfirmation) => {
			seen.push(confirmation);
			return { confirmed: allowConfirm };
		});
		suiteStore.add({ dispose: () => confirmStub.restore() });

		const pagesInternal = adePages as unknown as {
			pages: { name: string }[];
			confirmClose(page: { name: string }): Promise<void>;
		};
		const protectedPage = pagesInternal.pages.find(p => p.name === 'Protected')!;

		// Cancel leaves the page and its pinned tab completely intact.
		await pagesInternal.confirmClose(protectedPage);
		assert.strictEqual(seen.length, 1);
		assert.ok(seen[0].message.includes('Protected'));
		const detail = typeof seen[0].detail === 'string' ? seen[0].detail : seen[0].detail?.value ?? '';
		assert.ok(detail.includes('2') && detail.includes('1'));
		assert.ok((await run('list')).some(p => p.name === 'Protected'));
		assert.ok(!pinnedSession.isDisposed() && !normalSession.isDisposed());

		// Confirm cleanly closes both normal and sticky/pinned tabs and removes the page.
		allowConfirm = true;
		await pagesInternal.confirmClose(protectedPage);
		assert.strictEqual(seen.length, 2);
		assert.ok(!(await run('list')).some(p => p.name === 'Protected'));
		assert.ok(pinnedSession.isDisposed() && normalSession.isDisposed());
	});

	test('persists profile backup v2, guards against blank/secondary clobber, and restores hibernated AdePageTabs on empty boot', async () => {
		const { inst, adePages, main, addPage, put, run } = await setupPages();
		await adePages.waitForRestoredForTest();
		const storage = inst.get(IStorageService);

		const secondGroup = await addPage('Work');
		await put(main, new SessionInput('Alpha'), true);
		await put(secondGroup, new SessionInput('Beta'), false);
		await put(secondGroup, new SessionInput('Gamma'), true);
		await run('switch', 'Work');

		adePages.flushProfileBackupForTest();
		const savedBackup = storage.getObject<{
			version: number;
			activePageIndex: number;
			pages: Array<{ name: string; tabs: Array<{ kind: string; uri: string; label: string; sticky: boolean }> }>;
		}>(ADE_MAIN_PAGES_BACKUP_KEY, StorageScope.PROFILE);

		assert.ok(savedBackup, 'Profile backup should be written');
		assert.strictEqual(savedBackup.version, 2);
		assert.strictEqual(savedBackup.activePageIndex, 1);
		assert.strictEqual(savedBackup.pages.length, 2);
		assert.strictEqual(savedBackup.pages[0].tabs.length, 1);
		assert.strictEqual(savedBackup.pages[0].tabs[0].sticky, true);
		assert.strictEqual(savedBackup.pages[1].name, 'Work');
		assert.deepStrictEqual(savedBackup.pages[1].tabs.map(t => ({ label: t.label, sticky: t.sticky })), [
			{ label: 'Gamma', sticky: true },
			{ label: 'Beta', sticky: false },
		]);

		// Secondary window with a different workspace configuration must neither restore nor clobber primary backup.
		const secondaryStore = suiteStore.add(new DisposableStore());
		const secondaryInst = workbenchInstantiationService(undefined, secondaryStore);
		const secondaryStorage = secondaryInst.get(IStorageService);
		const primaryWsUri = URI.file('/appdata/Projects/default/projects.code-workspace');
		secondaryStorage.store(ADE_PRIMARY_PROJECTS_WORKSPACE_URI_KEY, primaryWsUri.toString(), StorageScope.PROFILE, StorageTarget.MACHINE);
		secondaryStorage.store(ADE_MAIN_PAGES_BACKUP_KEY, savedBackup, StorageScope.PROFILE, StorageTarget.MACHINE);
		secondaryInst.stub(IWorkspaceContextService, new TestContextService(new Workspace('window-2', [], URI.file('/appdata/Projects/window-2/projects.code-workspace'))));
		secondaryInst.stub(IAdeSessionsService, { onDidChangeEngines: Event.None, getEngineName: () => 'Agent', getIcon: () => undefined, catalog: async () => [] });
		secondaryInst.stub(IViewsService, {});
		secondaryInst.stub(IChatService, {});
		secondaryInst.stub(IChatSessionsService, { getChatSessionContribution: () => undefined, getAllChatSessionContributions: () => [] });
		const secondaryPart = await createEditorPart(secondaryInst, secondaryStore);
		secondaryInst.stub(IEditorGroupsService, secondaryPart);
		const secondaryPages = secondaryStore.add(secondaryInst.createInstance(AdePages));
		await secondaryPart.whenRestored;
		await secondaryPages.waitForRestoredForTest();
		secondaryPages.flushProfileBackupForTest();
		assert.strictEqual(secondaryPart.count, 1, 'Secondary window must stay blank and not clone primary backup');
		assert.deepStrictEqual(secondaryStorage.getObject(ADE_MAIN_PAGES_BACKUP_KEY, StorageScope.PROFILE), savedBackup, 'Secondary window must not clobber primary backup');

		// Primary window booting with wiped workspaceStorage automatically recovers all pages & tabs as lightweight hibernated AdePageTabs.
		const recoveryStore = suiteStore.add(new DisposableStore());
		const recoveryInst = workbenchInstantiationService(undefined, recoveryStore);
		const recoveryStorage = recoveryInst.get(IStorageService);
		recoveryStorage.store(ADE_PRIMARY_PROJECTS_WORKSPACE_URI_KEY, primaryWsUri.toString(), StorageScope.PROFILE, StorageTarget.MACHINE);
		recoveryStorage.store(ADE_MAIN_PAGES_BACKUP_KEY, savedBackup, StorageScope.PROFILE, StorageTarget.MACHINE);
		recoveryInst.stub(IWorkspaceContextService, new TestContextService(new Workspace('primary', [], primaryWsUri)));
		recoveryInst.stub(IAdeSessionsService, { onDidChangeEngines: Event.None, getEngineName: () => 'Agent', getIcon: () => undefined, catalog: async () => [] });
		recoveryInst.stub(IViewsService, {});
		recoveryInst.stub(IChatService, {});
		recoveryInst.stub(IChatSessionsService, { getChatSessionContribution: () => undefined, getAllChatSessionContributions: () => [] });
		const recoveryPart = await createEditorPart(recoveryInst, recoveryStore);
		recoveryInst.stub(IEditorGroupsService, recoveryPart);
		const recoveryPages = recoveryStore.add(recoveryInst.createInstance(AdePages));
		await recoveryPart.whenRestored;
		await recoveryPages.waitForRestoredForTest();

		const recoveredList = await recoveryInst.invokeFunction(CommandsRegistry.getCommand('aexus.pages')!.handler, 'list') as unknown as Array<{
			name: string;
			active: boolean;
			tabs: Array<{ title: string; pinned: boolean }>;
		}>;
		assert.strictEqual(recoveredList.length, 2);
		assert.strictEqual(recoveredList[0].active, false);
		assert.strictEqual(recoveredList[1].name, 'Work');
		assert.strictEqual(recoveredList[1].active, true);
		assert.deepStrictEqual(recoveredList[0].tabs.map(t => ({ title: t.title, pinned: t.pinned })), [{ title: 'Alpha', pinned: true }]);
		assert.deepStrictEqual(recoveredList[1].tabs.map(t => ({ title: t.title, pinned: t.pinned })), [
			{ title: 'Gamma', pinned: true },
			{ title: 'Beta', pinned: false },
		]);
		// Restored session tabs must be lightweight hibernated AdePageTabs (O(1) RAM).
		for (const group of recoveryPart.groups) {
			for (const editor of group.editors) {
				recoveryStore.add(editor);
				assert.ok(editor instanceof AdePageTab, 'Restored tab should be AdePageTab');
				assert.strictEqual((editor as AdePageTab).session.hibernated, true);
			}
		}
		// Workspace storage aexus.mainPages.v1 must now be resynced.
		const resyncedWorkspacePages = recoveryStorage.getObject<Array<{ name: string }>>('aexus.mainPages.v1', StorageScope.WORKSPACE, []);
		assert.strictEqual(resyncedWorkspacePages.length, 2);
	});

	test('deduplicates redundant placeholder when an unbound Codex CustomEditorInput dynamically binds via title change', async () => {
		const store = suiteStore.add(new DisposableStore());
		const inst = workbenchInstantiationService(undefined, store);
		const onTitleChanged = store.add(new Emitter<URI>());
		const threadId = '01a2b090-1234-5678-9abc-def012345678';
		const sessionRes = URI.parse(`aexus-codex:/${threadId}`);
		inst.stub(IAdeSessionsService, {
			onDidChangeEngines: Event.None,
			onDidChangeSessionTitle: onTitleChanged.event,
			getEngineName: () => 'Codex',
			getIcon: () => undefined,
			catalog: async () => [],
		});
		inst.stub(IViewsService, {});
		inst.stub(IChatService, {});
		inst.stub(IChatSessionsService, { getChatSessionContribution: () => undefined, getAllChatSessionContributions: () => [] });
		inst.stub(ICustomEditorService, { getCustomEditorCapabilities: () => undefined });
		inst.stub(IWebviewWorkbenchService, { shouldPersist: () => false });
		store.add(registerTestEditor('adePagesDedupTest', [new SyncDescriptor(CustomEditorInput), new SyncDescriptor(AdePageTab)]));
		const part = await createEditorPart(inst, store);
		inst.stub(IEditorGroupsService, part);
		store.add(inst.createInstance(AdePages));
		await part.whenRestored;

		const group = part.activeGroup;
		const placeholder = store.add(inst.createInstance(AdePageTab, {
			resource: sessionRes,
			label: 'PVZ-PM',
			engineId: 'aexus-codex',
			projectUri,
		}));
		const blankCodex = store.add(inst.createInstance(CustomEditorInput, {
			resource: URI.parse('openai-codex://route/extension/panel/new#draft-dedup'),
			viewType: CODEX_EDITOR_VIEW_TYPE,
			preferredName: 'Codex',
			webviewTitle: 'Codex',
			iconPath: undefined,
		}, new class extends mock<IOverlayWebview>() { override dispose() { } }, {}));

		await group.openEditor(placeholder, { pinned: true, inactive: false, preserveFocus: true, activation: EditorActivation.PRESERVE });
		await group.openEditor(blankCodex, { pinned: true, inactive: false, preserveFocus: true, activation: EditorActivation.PRESERVE });
		assert.strictEqual(group.count, 2);

		// Simulate AdeNativeSessionBinder dynamically binding the blank Codex tab to the same conversation.
		blankCodex.agentSessionResource = sessionRes;
		blankCodex.setTitleOverride('PVZ-PM');
		onTitleChanged.fire(sessionRes);
		await timeout(20);

		assert.strictEqual(group.count, 1, 'Redundant AdePageTab placeholder must be closed once blank Codex tab dynamically binds');
		assert.strictEqual(group.editors[0], blankCodex);
	});

	test('AdeSessionHibernationService uses warm defaults (5 / 3m / 5m active / 10m hidden), isolates Antigravity from Codex cap, and keeps last warm hidden tab', async () => {
		assert.strictEqual(DEFAULT_MAX_RESIDENT_WEBVIEWS, 5);
		assert.strictEqual(MRU_GRACE_PERIOD_MS, 180_000);
		assert.strictEqual(ACTIVE_PAGE_IDLE_EVICT_MS, 5 * 60_000);
		assert.strictEqual(HIDDEN_PAGE_IDLE_EVICT_MS, 10 * 60_000);

		const store = suiteStore.add(new DisposableStore());
		store.add(registerWebviewEvictionSafetyChecker(async () => 'safe'));
		const inst = workbenchInstantiationService(undefined, store);
		inst.stub(ICommandService, { executeCommand: async () => undefined });
		inst.stub(IAdeSessionsService, {
			onDidChangeEngines: Event.None,
			getEngineName: () => 'Codex',
			getIcon: () => undefined,
			catalog: async () => [],
			isSessionRunning: () => false,
			getSessionMeta: (res: URI) => ({ resource: res, engineId: 'aexus-codex', projectUri, label: res.path.slice(1) }),
		});
		inst.stub(IViewsService, {});
		inst.stub(IChatService, {});
		inst.stub(IChatSessionsService, { getChatSessionContribution: () => undefined, getAllChatSessionContributions: () => [] });
		inst.stub(ICustomEditorService, { getCustomEditorCapabilities: () => undefined });
		inst.stub(IWebviewWorkbenchService, { shouldPersist: () => false });
		store.add(registerTestEditor('adeHibernateCodexCap', [
			new SyncDescriptor(CustomEditorInput),
			new SyncDescriptor(AdePageTab),
			new SyncDescriptor(AdeExtensionWebviewEditorInput),
		]));
		const part = await createEditorPart(inst, store);
		inst.stub(IEditorGroupsService, part);

		const makeCodex = (path: string, sessionId?: string) => {
			const input = store.add(inst.createInstance(CustomEditorInput, {
				resource: URI.parse(`openai-codex://route${path}`),
				viewType: CODEX_EDITOR_VIEW_TYPE,
				preferredName: sessionId ?? 'Codex',
				webviewTitle: sessionId ?? 'Codex',
				iconPath: undefined,
			}, new class extends mock<IOverlayWebview>() { override readonly hasMountedWebview = true; override readonly frameName = `frame-${sessionId ?? path}`; override dispose() { } }, {}));
			if (sessionId) {
				input.agentSessionResource = URI.parse(`aexus-codex:/${sessionId}`);
			}
			return input;
		};

		const group = part.activeGroup;
		const codexTabs = [
			makeCodex('/local/11111111-1111-1111-1111-111111111111', '11111111-1111-1111-1111-111111111111'),
			makeCodex('/local/22222222-2222-2222-2222-222222222222', '22222222-2222-2222-2222-222222222222'),
			makeCodex('/local/33333333-3333-3333-3333-333333333333', '33333333-3333-3333-3333-333333333333'),
			makeCodex('/local/44444444-4444-4444-4444-444444444444', '44444444-4444-4444-4444-444444444444'),
			makeCodex('/local/55555555-5555-5555-5555-555555555555', '55555555-5555-5555-5555-555555555555'),
		];
		const unboundDraft = makeCodex('/extension/panel/new#draft-cap');
		// Lightweight Antigravity extension webviews must live in their own bucket and never consume Codex slots.
		const agTabs = [
			store.add(inst.createInstance(AdeExtensionWebviewEditorInput, 'antigravity', 'antigravity.panel', 'aexus.antigravity', 'aexus-antigravity', {
				projectId: projectUri.toString(), session: 'aexus-antigravity:/ag-1', nativeId: 'ag-1', label: 'AG-1',
			})),
			store.add(inst.createInstance(AdeExtensionWebviewEditorInput, 'antigravity', 'antigravity.panel', 'aexus.antigravity', 'aexus-antigravity', {
				projectId: projectUri.toString(), session: 'aexus-antigravity:/ag-2', nativeId: 'ag-2', label: 'AG-2',
			})),
		];
		for (const ag of agTabs) {
			ag.surface.overlay = new class extends mock<IOverlayWebview>() { override readonly hasMountedWebview = true; override readonly frameName = `frame-${ag.conversation.nativeId}`; override dispose() { } };
		}
		const activeTab = store.add(new SessionInput('ActiveTab'));

		for (const ed of [...codexTabs, unboundDraft, ...agTabs]) {
			await group.openEditor(ed, { pinned: true, inactive: true, preserveFocus: true, activation: EditorActivation.PRESERVE });
		}
		await group.openEditor(activeTab, { pinned: true, inactive: false, preserveFocus: true, activation: EditorActivation.PRESERVE });

		const hibernation = store.add(inst.createInstance(AdeSessionHibernationService));
		const timestamps = (hibernation as unknown as { lastVisibleAt: WeakMap<EditorInput, number> }).lastVisibleAt;
		const now = Date.now();

		// 1. Active-page inactive Codex tabs idle < 5 min must stay protected even when total > 5.
		for (const ed of [...codexTabs, unboundDraft, ...agTabs]) {
			timestamps.set(ed, now - 4 * 60_000);
		}
		assert.strictEqual(await hibernation.runSweep(false), 0, 'Active-page tabs idle < 5 min must not be auto-evicted');

		// 2. Once idle >= 5 min, 5 bound + 1 unbound Codex = 6 > cap 5 -> evicts ONLY oldest Codex tab;
		//    the 2 Antigravity tabs live in separate extensionWebview bucket (cap 4) and are NOT evicted nor steal Codex slots.
		codexTabs.forEach((ed, idx) => timestamps.set(ed, now - (10 - idx) * 60_000));
		timestamps.set(unboundDraft, now - 7 * 60_000);
		agTabs.forEach(ed => timestamps.set(ed, now - 12 * 60_000));

		const hibernated = await hibernation.runSweep(false);
		assert.strictEqual(hibernated, 1, 'Only oldest bound Codex tab above 5-webview cap should be evicted (Antigravity isolated)');
		assert.ok(codexTabs[0].isDisposed(), 'Oldest idle bound Codex tab must be hibernated');
		assert.ok(codexTabs.slice(1).every(ed => !ed.isDisposed()), 'Remaining 4 bound Codex tabs must stay warm');
		assert.ok(!unboundDraft.isDisposed(), 'Unbound blank Codex draft must stay protected');
		assert.ok(agTabs.every(ed => ed.hasLiveOverlay), 'Antigravity tabs must stay warm in their own bucket');

		// 3. Hidden-page staleHidden (>= 10 min) evicts excess hidden tabs while preserving the last warm tab (remaining > 1).
		const hiddenGroup = part.addGroup(group, GroupDirection.RIGHT);
		(hiddenGroup as unknown as { pageHidden: boolean }).pageHidden = true;
		const hiddenOld = makeCodex('/local/aaaaaaaa-1111-1111-1111-111111111111', 'aaaaaaaa-1111-1111-1111-111111111111');
		const hiddenNew = makeCodex('/local/bbbbbbbb-2222-2222-2222-222222222222', 'bbbbbbbb-2222-2222-2222-222222222222');
		await hiddenGroup.openEditor(hiddenOld, { pinned: true, inactive: true, preserveFocus: true, activation: EditorActivation.PRESERVE });
		await hiddenGroup.openEditor(hiddenNew, { pinned: true, inactive: false, preserveFocus: true, activation: EditorActivation.PRESERVE });
		// Move active-page codex tabs back within <5m grace so only hiddenGroup tabs are eligible for staleHidden.
		codexTabs.slice(1).forEach(ed => timestamps.set(ed, now - 60_000));
		timestamps.set(hiddenOld, now - 15 * 60_000);
		timestamps.set(hiddenNew, now - 12 * 60_000);
		// Remove unboundDraft so remaining count is strictly the 2 hidden tabs (2 -> 1).
		await group.closeEditor(unboundDraft, { preserveFocus: true });

		const staleEvicted = await hibernation.runSweep(false);
		assert.strictEqual(staleEvicted, 1, 'staleHidden should evict oldest hidden tab while keeping last warm tab (remaining > 1)');
		assert.ok(hiddenOld.isDisposed(), 'Older hidden-page tab idle >= 10m should be evicted');
		assert.ok(!hiddenNew.isDisposed(), 'Last warm hidden-page tab must not be evicted by staleHidden');

		for (const g of [group, hiddenGroup]) {
			for (const ed of g.editors) {
				if (ed instanceof AdePageTab) {
					store.add(ed);
				}
			}
		}
	});

	test('AdePages wakes hibernated AdePageTab at 0ms on normal switch and debounces 120ms during EDITOR_CLOSE burst', async () => {
		const store = suiteStore.add(new DisposableStore());
		const inst = workbenchInstantiationService(undefined, store);
		let openCalls = 0;
		inst.stub(IAdeSessionsService, {
			onDidChangeEngines: Event.None,
			getEngineName: () => 'Codex',
			getIcon: () => undefined,
			catalog: async () => [],
			openNativeEditor: async () => {
				openCalls++;
				return true;
			},
		});
		inst.stub(IViewsService, {});
		inst.stub(IChatService, {});
		inst.stub(IChatSessionsService, { getChatSessionContribution: () => undefined, getAllChatSessionContributions: () => [] });
		store.add(registerTestEditor('adeWakeDebounce', [new SyncDescriptor(AdePageTab)]));
		const part = await createEditorPart(inst, store);
		inst.stub(IEditorGroupsService, part);
		const group = part.activeGroup;
		const tab1 = store.add(new SessionInput('Tab1'));
		const placeholderA = store.add(inst.createInstance(AdePageTab, {
			resource: URI.parse('aexus-codex:/11111111-1111-1111-1111-111111111111'),
			engineId: 'aexus-codex',
			projectUri,
			label: 'PlaceholderA',
			hibernated: true,
		}));
		const placeholderB = store.add(inst.createInstance(AdePageTab, {
			resource: URI.parse('aexus-codex:/22222222-2222-2222-2222-222222222222'),
			engineId: 'aexus-codex',
			projectUri,
			label: 'PlaceholderB',
			hibernated: true,
		}));
		await group.openEditor(tab1, { pinned: true, inactive: false, preserveFocus: true, activation: EditorActivation.PRESERVE });
		await group.openEditor(placeholderA, { pinned: true, inactive: true, preserveFocus: true, activation: EditorActivation.PRESERVE });
		await group.openEditor(placeholderB, { pinned: true, inactive: true, preserveFocus: true, activation: EditorActivation.PRESERVE });

		store.add(inst.createInstance(AdePages));
		await timeout(10);

		// 1. Normal user click on hibernated tab wakes immediately (0ms schedule, well under 50ms).
		await group.openEditor(placeholderA, { pinned: true, inactive: false, preserveFocus: true, activation: EditorActivation.PRESERVE });
		await timeout(30);
		assert.strictEqual(openCalls, 1, 'Normal click on hibernated tab must wake immediately at 0ms');

		// 2. Closing active tab so adjacent placeholderB activates enters 120ms close-burst debounce.
		await group.openEditor(tab1, { pinned: true, inactive: false, preserveFocus: true, activation: EditorActivation.PRESERVE });
		await group.closeEditor(tab1, { preserveFocus: true });
		await timeout(40);
		assert.strictEqual(openCalls, 1, 'Adjacent placeholder activated by EDITOR_CLOSE must wait 120ms close-burst debounce');
		await timeout(120);
		assert.strictEqual(openCalls, 2, 'Debounced placeholder should wake once close burst settles');
	});

	test('pageHidden isolation: SIDE_GROUP, revealIfOpened/revealIfVisible, findGroup, and ViewColumn stay inside active Page', async () => {
		const { inst, part, run, main, addPage, put } = await setupPages();
		const page2Group = await addPage('Page2');
		const page3Group = await addPage('Page3');

		// Open shared file on hidden Page3 and switch active page to Page2 (between hidden Main and hidden Page3).
		const sharedUri = URI.file('/projects/Atlas/src/index.ts');
		await put(page3Group, new TestEditorInput(sharedUri, 'adePagesTest'));
		await run('switch', 'Page2');
		assert.strictEqual(part.activeGroup, page2Group);
		assert.strictEqual(main.pageHidden, true);
		assert.strictEqual(page2Group.pageHidden, false);
		assert.strictEqual(page3Group.pageHidden, true);

		// 1. EditorPart findGroup by direction/location ignores pageHidden sibling pages.
		assert.strictEqual(part.findGroup({ direction: GroupDirection.RIGHT }, page2Group), undefined);
		assert.strictEqual(part.findGroup({ direction: GroupDirection.LEFT }, page2Group), undefined);
		assert.strictEqual(part.findGroup({ location: GroupLocation.FIRST }, page2Group), page2Group);
		assert.strictEqual(part.findGroup({ location: GroupLocation.LAST }, page2Group), page2Group);
		assert.strictEqual(part.findGroup({ location: GroupLocation.NEXT }, page2Group), undefined);
		assert.strictEqual(part.findGroup({ location: GroupLocation.PREVIOUS }, page2Group), undefined);

		// 2. ViewColumn mapping operates strictly on visible groups of active Page2 with non-colliding
		//    hidden-page columns, and out-of-range columns return SIDE_GROUP without spawning empty splits.
		const config = inst.get(IConfigurationService);
		assert.strictEqual(columnToEditorGroup(part, config, 0), page2Group.id);
		assert.strictEqual(editorGroupToColumn(part, page2Group), 0);
		assert.strictEqual(editorGroupToColumn(part, main), 1, 'Hidden Page 1 must not collide with active Page 2 ViewColumn.One (0)');
		assert.strictEqual(editorGroupToColumn(part, page3Group), 2, 'Hidden Page 3 gets distinct column after hidden Page 1');
		const countBeforeHighColumn = part.count;
		assert.strictEqual(columnToEditorGroup(part, config, 6), page2Group.id, 'Synthetic hidden-page column must stay in activeGroup instead of spawning splits');
		assert.strictEqual(part.count, countBeforeHighColumn, 'Out-of-range viewColumn must not spawn empty split panes');

		// Cross-window isolation: column 1 in window 1 must NEVER resolve to an auxiliary window's group,
		// AND when a hidden Page exists in window 1 while an auxiliary window is active, synthetic column 2
		// must NOT call addGroup and must stay in the active auxiliary window.
		let auxAddGroupCalls = 0;
		const win1Visible = { id: 10, windowId: 1, isLocked: false, activeEditor: undefined, editors: [], isPinned: () => false, pinEditor: () => { } } as unknown as IEditorGroup;
		const win1Hidden = { id: 11, windowId: 1, pageHidden: true, isLocked: false, activeEditor: undefined, editors: [], isPinned: () => false, pinEditor: () => { } } as unknown as IEditorGroup;
		const win2Aux = { id: 20, windowId: 2, isLocked: false, activeEditor: undefined, editors: [], isPinned: () => false, pinEditor: () => { } } as unknown as IEditorGroup;
		let crossWindowActive: IEditorGroup = win1Visible;
		const crossWindowGroups = {
			get activeGroup() { return crossWindowActive; },
			getGroups: () => [win1Visible, win1Hidden, win2Aux],
			getGroup: (id: number) => [win1Visible, win1Hidden, win2Aux].find(g => g.id === id),
			addGroup: () => { auxAddGroupCalls++; return win2Aux; },
		} as unknown as IEditorGroupsService;
		assert.strictEqual(columnToEditorGroup(crossWindowGroups, config, 1), win1Visible.id, 'Column 1 in window 1 must never target window 2 auxiliary group');
		crossWindowActive = win2Aux;
		assert.strictEqual(columnToEditorGroup(crossWindowGroups, config, 2), win2Aux.id, 'Synthetic column with hidden main-window page must stay in active auxiliary window');
		assert.strictEqual(auxAddGroupCalls, 0, 'Synthetic column must not spawn splits in auxiliary window');

		// Pinned agent session + active file on 1-group page: extension SIDE_GROUP stays in activeGroup (no skinny split),
		// while a pure code group with NO agent session preserves native SIDE_GROUP.
		const pinnedSessionEd = suiteStore.add(new SessionInput('PinnedClaude'));
		const fileEd = suiteStore.add(new TestEditorInput(URI.file('/projects/Atlas/src/app.ts'), 'adePagesTest'));
		const groupWithPinnedSession = {
			id: 30,
			windowId: 1,
			isLocked: false,
			activeEditor: fileEd,
			editors: [pinnedSessionEd, fileEd],
			isPinned: (e: EditorInput) => e === pinnedSessionEd,
			pinEditor: () => { },
		} as unknown as IEditorGroup;
		const pureCodeGroup = {
			id: 31,
			windowId: 1,
			isLocked: false,
			activeEditor: fileEd,
			editors: [fileEd],
			isPinned: () => true,
			pinEditor: () => { },
		} as unknown as IEditorGroup;
		assert.strictEqual(
			columnToEditorGroup({ activeGroup: groupWithPinnedSession, getGroups: () => [groupWithPinnedSession], getGroup: () => groupWithPinnedSession } as unknown as IEditorGroupsService, config, SIDE_GROUP),
			groupWithPinnedSession.id,
			'[Claude (pinned), File1 (active)] + SIDE_GROUP must stay in activeGroup',
		);
		assert.strictEqual(
			columnToEditorGroup({ activeGroup: pureCodeGroup, getGroups: () => [pureCodeGroup], getGroup: () => pureCodeGroup } as unknown as IEditorGroupsService, config, SIDE_GROUP),
			SIDE_GROUP,
			'Pure code group with no agent session must preserve native SIDE_GROUP',
		);

		// 3. revealIfOpened / revealIfVisible never teleports to hidden Page3 even when the same file is open there.
		const sharedInput = new TestEditorInput(sharedUri, 'adePagesTest');
		suiteStore.add(sharedInput);
		const [revealGroup] = await inst.invokeFunction(accessor =>
			findGroup(accessor, { editor: sharedInput, options: { revealIfOpened: true, revealIfVisible: true } }, undefined),
		);
		assert.strictEqual(revealGroup, page2Group, 'revealIfOpened/revealIfVisible must ignore pageHidden Page3');
		assert.strictEqual((await run('list')).find(p => p.active)?.name, 'Page2');

		// 4. Extension-originated SIDE_GROUP / out-of-range ViewColumn while an agent session is active
		//    on a 1-group Page pins the session and opens full-width in activeGroup (no skinny split).
		const claudeInput = await put(page2Group, new SessionInput('ClaudeSession'));
		assert.strictEqual(page2Group.activeEditor, claudeInput);
		assert.strictEqual(columnToEditorGroup(part, config, SIDE_GROUP), page2Group.id, 'Extension SIDE_GROUP from active agent session on 1-group page opens full-width in activeGroup');
		assert.strictEqual(columnToEditorGroup(part, config, 6), page2Group.id, 'Extension out-of-range column from active agent session on 1-group page opens full-width in activeGroup');

		// Native workbench findGroup(..., SIDE_GROUP) (e.g. manual user split) still creates a visible split
		// INSIDE Page2 (not hidden Page3) without crushing Page2's width.
		const [sideGroup] = await inst.invokeFunction(accessor =>
			findGroup(accessor, { editor: sharedInput, options: { pinned: true, revealIfOpened: true } }, SIDE_GROUP),
		);
		assert.notStrictEqual(sideGroup, page2Group);
		assert.notStrictEqual(sideGroup, page3Group);
		assert.notStrictEqual(sideGroup, main);
		assert.strictEqual((sideGroup as { readonly pageHidden?: boolean }).pageHidden, false);
		assert.strictEqual((await run('list')).find(p => p.active)?.name, 'Page2', 'SIDE_GROUP must not switch pages');
		assert.strictEqual(part.groups.filter(g => !g.pageHidden).length, 2, 'Active Page2 now owns 2 visible split groups');
		assert.ok(part.getSize(page2Group).width > page2Group.minimumWidth, 'Splitting a single-group page must not crush source group to minimumWidth');

		// 5. Once a visible non-session split exists on Page2, extension SIDE_GROUP & ViewColumn.Two reuse it,
		//    and page switching preserves both splits.
		assert.strictEqual(part.findGroup({ direction: GroupDirection.RIGHT }, page2Group), sideGroup);
		assert.strictEqual(columnToEditorGroup(part, config, SIDE_GROUP), sideGroup.id, 'Extension SIDE_GROUP reuses existing visible code split on active page');
		const [reusedSideGroup] = await inst.invokeFunction(accessor =>
			findGroup(accessor, { editor: sharedInput, options: { pinned: true } }, SIDE_GROUP),
		);
		assert.strictEqual(reusedSideGroup, sideGroup);
		assert.strictEqual(columnToEditorGroup(part, config, 1), sideGroup.id);
		assert.strictEqual(editorGroupToColumn(part, sideGroup), 1);

		await sideGroup.openEditor(sharedInput, { pinned: true });
		// Remote SSH files (aexus-ssh://) and virtual tool outputs (aexus-remote-virtual://) must NEVER
		// be misclassified as agent sessions: code splits holding them are still reused, and opening
		// SIDE_GROUP from an aexus-ssh:// file keeps native SIDE_GROUP behavior.
		const sshFile = suiteStore.add(new TestEditorInput(URI.parse('aexus-ssh://bupt208/home/djf/proj/README.md'), 'adePagesTest'));
		const virtualOutput = suiteStore.add(new TestEditorInput(URI.parse('aexus-remote-virtual://bupt208/Bash%20output?abc'), 'adePagesTest'));
		assert.strictEqual(isAgentSessionEditorInput(sshFile), false, 'aexus-ssh:// file must not be classified as agent session');
		assert.strictEqual(isAgentSessionEditorInput(virtualOutput), false, 'aexus-remote-virtual:// output must not be classified as agent session');
		await sideGroup.openEditor(sshFile, { pinned: true });
		part.activateGroup(page2Group.id, true);
		assert.strictEqual(columnToEditorGroup(part, config, SIDE_GROUP), sideGroup.id, 'Code split holding aexus-ssh:// file must still be reused');
		part.activateGroup(sideGroup.id, true);
		assert.strictEqual(columnToEditorGroup(part, config, SIDE_GROUP), SIDE_GROUP, 'SIDE_GROUP from an aexus-ssh:// file must keep native SIDE_GROUP');
		part.activateGroup(page2Group.id, true);
		await run('switch', 'Page3');
		assert.strictEqual(page2Group.pageHidden, true);
		assert.strictEqual((sideGroup as { readonly pageHidden?: boolean }).pageHidden, true);
		assert.strictEqual(page3Group.pageHidden, false);

		await run('switch', 'Page2');
		assert.strictEqual(page2Group.pageHidden, false);
		assert.strictEqual((sideGroup as { readonly pageHidden?: boolean }).pageHidden, false);
		assert.strictEqual(page3Group.pageHidden, true);
	});

	test('AdePages loadTab borrowing a live Codex singleton from a hidden page posts navigate-to-route', async () => {
		const { inst, part, adePages, run, addPage } = await setupPages();
		await adePages.waitForRestoredForTest();
		inst.stub(ICustomEditorService, { getCustomEditorCapabilities: () => undefined });
		suiteStore.add(registerTestEditor('adePagesCodexBorrowTest', [new SyncDescriptor(CustomEditorInput)]));
		const codexId = '01a2c1f0-5a72-7000-8000-0000000000f1';
		const sessionRes = URI.from({ scheme: 'aexus-codex', path: '/' + codexId });
		const posted: unknown[] = [];
		const mockWebview = new class extends mock<IOverlayWebview>() {
			override postMessage = async (msg: unknown) => { posted.push(msg); return true; };
			override dispose() { }
		};
		const liveCodex = suiteStore.add(inst.createInstance(CustomEditorInput, {
			resource: URI.parse(`openai-codex://route/local/${codexId}`),
			viewType: CODEX_EDITOR_VIEW_TYPE,
			preferredName: 'Codex Borrow',
			webviewTitle: 'Codex Borrow',
			iconPath: undefined,
		}, mockWebview, {}));
		liveCodex.agentSessionResource = sessionRes;

		const page1Group = part.activeGroup;
		await page1Group.openEditor(liveCodex, { pinned: true });
		const page2Group = await addPage('Page2');
		await run('switch', 'Page2');
		assert.notStrictEqual(page2Group, page1Group);

		const placeholder = suiteStore.add(inst.createInstance(AdePageTab, {
			resource: sessionRes,
			label: 'Codex Borrow',
			engineId: 'aexus-codex',
			projectUri,
			nativeId: codexId,
		}));
		await page2Group.openEditor(placeholder, { pinned: true });
		await timeout(30);

		assert.strictEqual(page2Group.editors.includes(liveCodex), true, 'live Codex singleton must be borrowed into Page2');
		assert.deepStrictEqual(posted, [{ type: 'navigate-to-route', path: `/local/${codexId}` }]);
		for (const ed of page1Group.editors) {
			if (ed instanceof AdePageTab) {
				suiteStore.add(ed);
			}
		}

		// Scheduled dedup must keep BOTH a hostless bound `/extension/panel/new` Codex editor
		// AND a `?hostId=host-b` bound Codex editor open on the same page!
		const hostBId = '01a2c1f0-5a72-7000-8000-0000000000f2';
		const hostBSession = URI.from({ scheme: 'aexus-codex', path: '/' + hostBId });
		const hostlessBound = suiteStore.add(inst.createInstance(CustomEditorInput, {
			resource: URI.parse('openai-codex://route/extension/panel/new#hostless-dedup'),
			viewType: CODEX_EDITOR_VIEW_TYPE,
			preferredName: 'Hostless',
			webviewTitle: 'Hostless',
			iconPath: undefined,
		}, new class extends mock<IOverlayWebview>() { override dispose() { } }, {}));
		hostlessBound.agentSessionResource = hostBSession;
		const hostBBound = suiteStore.add(inst.createInstance(CustomEditorInput, {
			resource: URI.parse(`openai-codex://route/local/${hostBId}?hostId=host-b`),
			viewType: CODEX_EDITOR_VIEW_TYPE,
			preferredName: 'Host B',
			webviewTitle: 'Host B',
			iconPath: undefined,
		}, new class extends mock<IOverlayWebview>() { override dispose() { } }, {}));
		hostBBound.agentSessionResource = hostBSession;

		await page2Group.openEditor(hostlessBound, { pinned: true });
		await page2Group.openEditor(hostBBound, { pinned: true });
		await timeout(30);
		assert.strictEqual(page2Group.editors.includes(hostlessBound), true, 'hostless bound Codex tab must remain open');
		assert.strictEqual(page2Group.editors.includes(hostBBound), true, 'host-scoped Host B Codex tab must NOT be closed by scheduled dedup');

		// Copying Host B `threadAccess=ro` alongside competing Host A / hostless / Host B `threadAccess=rw`
		// preserves exact `codexHostQuery` on the AdePageTab placeholder and borrows ONLY Host B `threadAccess=ro`!
		const scopedId = '01a2c1f0-5a72-7000-8000-0000000000f3';
		const scopedSession = URI.from({ scheme: 'aexus-codex', path: '/' + scopedId });
		const makeScopedCodex = (name: string, query: string, sink: unknown[]) => {
			const ed = suiteStore.add(inst.createInstance(CustomEditorInput, {
				resource: URI.parse(query ? `openai-codex://route/local/${scopedId}?${query}` : `openai-codex://route/local/${scopedId}`),
				viewType: CODEX_EDITOR_VIEW_TYPE,
				preferredName: name,
				webviewTitle: name,
				iconPath: undefined,
			}, new class extends mock<IOverlayWebview>() {
				override postMessage = async (msg: unknown) => { sink.push(msg); return true; };
				override dispose() { }
			}, {}));
			ed.agentSessionResource = scopedSession;
			return ed;
		};
		const hostlessPosted: unknown[] = [];
		const hostAPosted: unknown[] = [];
		const hostBRwPosted: unknown[] = [];
		const hostBRoPosted: unknown[] = [];
		const competingHostless = makeScopedCodex('Scoped Hostless', '', hostlessPosted);
		const competingHostA = makeScopedCodex('Scoped Host A', 'hostId=host-a&threadAccess=ro', hostAPosted);
		const competingHostBRw = makeScopedCodex('Scoped Host B RW', 'hostId=host-b&threadAccess=rw', hostBRwPosted);
		const targetHostBRo = makeScopedCodex('Scoped Host B RO', 'hostId=host-b&threadAccess=ro', hostBRoPosted);
		await page2Group.openEditor(competingHostless, { pinned: true });
		await page2Group.openEditor(competingHostA, { pinned: true });
		await page2Group.openEditor(competingHostBRw, { pinned: true });
		await page2Group.openEditor(targetHostBRo, { pinned: true });

		// Copy targetHostBRo to Page3 via AdePages copy command (preserving exact codexHostQuery).
		await run('copy', 'Scoped Host B RO', '--to', 'Page3', '--create');
		const page3Group = part.groups.find(g => g !== page1Group && g !== page2Group)!;
		assert.ok(page3Group);
		const copiedPlaceholder = page3Group.editors.find(e => e instanceof AdePageTab) as AdePageTab | undefined;
		assert.ok(copiedPlaceholder, 'copy must create an AdePageTab placeholder on Page3');
		assert.strictEqual(copiedPlaceholder.session.codexHostQuery, 'hostId=host-b&threadAccess=ro');
		// Verify AdePageTabSerializer round-trips codexHostQuery cleanly.
		const serialized = new AdePageTabSerializer().serialize(copiedPlaceholder);
		const deserialized = suiteStore.add(new AdePageTabSerializer().deserialize(inst, serialized) as AdePageTab);
		assert.strictEqual(deserialized.session.codexHostQuery, 'hostId=host-b&threadAccess=ro');

		await run('switch', 'Page3');
		await timeout(180);
		assert.strictEqual(page3Group.editors.includes(targetHostBRo), true, 'must borrow ONLY exact Host B threadAccess=ro singleton');
		assert.strictEqual(page3Group.editors.includes(competingHostless), false);
		assert.strictEqual(page3Group.editors.includes(competingHostA), false);
		assert.strictEqual(page3Group.editors.includes(competingHostBRw), false);
		assert.deepStrictEqual(hostBRoPosted, [{ type: 'navigate-to-route', path: `/local/${scopedId}?hostId=host-b&threadAccess=ro` }]);
		assert.strictEqual(hostlessPosted.length, 0);
		assert.strictEqual(hostAPosted.length, 0);
		assert.strictEqual(hostBRwPosted.length, 0);
		for (const ed of page2Group.editors) {
			if (ed instanceof AdePageTab) {
				suiteStore.add(ed);
			}
		}

		// A2: Moving Host B `ro` onto a page containing Host B `rw` keeps BOTH open (never closes `ro` as a duplicate),
		//     copying a live scoped provisional draft preserves BOTH `codexHostQuery` and `provisional`,
		//     and profile backup v2 + restore preserves BOTH `ro`/`rw` and live provisional draft scope/flag!
		await run('switch', 'Page2');
		await run('move', 'Scoped Host B RO', '--from', 'Page3', '--to', 'Page2');
		assert.strictEqual(page2Group.editors.includes(competingHostBRw), true, 'Host B rw must remain on Page2');
		assert.strictEqual(page2Group.editors.includes(targetHostBRo), true, 'Host B ro must move onto Page2 alongside rw without being closed as duplicate');

		const liveDraftId = '01a2c1f0-5a72-7000-8000-0000000000f9';
		const liveDraftSession = URI.from({ scheme: 'aexus-codex', path: '/' + liveDraftId });
		const liveScopedDraft = suiteStore.add(inst.createInstance(CustomEditorInput, {
			resource: URI.parse('openai-codex://route/extension/panel/new#live-scoped-draft'),
			viewType: CODEX_EDITOR_VIEW_TYPE,
			preferredName: 'Live Scoped Draft',
			webviewTitle: 'Live Scoped Draft',
			iconPath: undefined,
		}, new class extends mock<IOverlayWebview>() {
			override postMessage = async () => true;
			override dispose() { }
		}, {}));
		markProvisionalDraftEditor(liveScopedDraft, liveDraftSession, 'hostId=host-b&threadAccess=ro');
		await page2Group.openEditor(liveScopedDraft, { pinned: true });

		await run('copy', 'Live Scoped Draft', '--from', 'Page2', '--to', 'Page3');
		const copiedDraftPlaceholder = page3Group.editors.find(
			(e): e is AdePageTab => e instanceof AdePageTab && e.session.resource.toString() === liveDraftSession.toString(),
		);
		assert.ok(copiedDraftPlaceholder, 'copying a live scoped provisional draft must create an AdePageTab on Page3');
		suiteStore.add(copiedDraftPlaceholder);
		assert.strictEqual(copiedDraftPlaceholder.session.codexHostQuery, 'hostId=host-b&threadAccess=ro', 'copied live draft must preserve codexHostQuery');
		assert.strictEqual(copiedDraftPlaceholder.session.provisional, true, 'copied live draft must preserve provisional=true');

		// Trigger profile backup flush and verify snapshot stores both `ro` and `rw` with distinct `codexHostQuery`,
		// plus the live scoped provisional draft with `provisional: true` and `codexHostQuery`,
		// and restoring from backup recreates distinct `AdePageTab` placeholders for all of them!
		adePages.flushProfileBackupForTest();
		const backupStorage = inst.get(IStorageService);
		const rawBackup = backupStorage.getObject<{ pages?: Array<{ name: string; tabs: Array<{ uri: string; codexHostQuery?: string; provisional?: boolean }> }> }>(ADE_MAIN_PAGES_BACKUP_KEY, StorageScope.PROFILE);
		const page2Backup = rawBackup?.pages?.find(p => p.name === 'Page2');
		const backedUpScoped = (page2Backup?.tabs ?? []).filter(t => t.uri === scopedSession.toString());
		const backedUpQueries = backedUpScoped.map(t => t.codexHostQuery ?? '').sort();
		assert.ok(backedUpQueries.includes('hostId=host-b&threadAccess=ro'), 'backup must preserve Host B ro codexHostQuery');
		assert.ok(backedUpQueries.includes('hostId=host-b&threadAccess=rw'), 'backup must preserve Host B rw codexHostQuery');
		const backedUpDraft = (page2Backup?.tabs ?? []).find(t => t.uri === liveDraftSession.toString()) as { uri: string; codexHostQuery?: string; provisional?: boolean; nativeId?: string } | undefined;
		assert.strictEqual(backedUpDraft?.provisional, true, 'backup must preserve provisional=true on live provisional draft');
		assert.strictEqual(backedUpDraft?.codexHostQuery, 'hostId=host-b&threadAccess=ro', 'backup must preserve codexHostQuery on live provisional draft');
		assert.strictEqual(backedUpDraft?.nativeId, liveDraftId, 'backup must preserve derivable nativeId on live provisional Codex draft');

		// Verify AdePages.loadTab() reopening for BOTH the derived-nativeId-present backup AND the nativeId-stripped backup
		// with NO cached session metadata and undefined info lookup: both must open /extension/panel/new (never /local/<placeholder>)
		// while preserving codexHostQuery and provisional state!
		const backupWithoutDraftNativeId = structuredClone(rawBackup);
		const page2BackupClone = backupWithoutDraftNativeId?.pages?.find(p => p.name === 'Page2');
		const draftBackupClone = (page2BackupClone?.tabs ?? []).find(t => t.uri === liveDraftSession.toString()) as { nativeId?: string } | undefined;
		if (draftBackupClone) {
			delete draftBackupClone.nativeId;
		}

		const verifyBackupRestoreAndReopen = async (backupPayload: typeof rawBackup, expectedNativeId: string | undefined, tag: string) => {
			const restoreStore = suiteStore.add(new DisposableStore());
			const restoreInst = workbenchInstantiationService(undefined, restoreStore);
			const restoreStorage = restoreInst.get(IStorageService);
			const primaryWsUri = URI.file('/appdata/Projects/default/projects.code-workspace');
			restoreStorage.store(ADE_PRIMARY_PROJECTS_WORKSPACE_URI_KEY, primaryWsUri.toString(), StorageScope.PROFILE, StorageTarget.MACHINE);
			restoreStorage.store(ADE_MAIN_PAGES_BACKUP_KEY, backupPayload, StorageScope.PROFILE, StorageTarget.MACHINE);
			restoreInst.stub(IWorkspaceContextService, new TestContextService(new Workspace('primary', [], primaryWsUri)));
			restoreInst.stub(ICommandService, { executeCommand: async () => undefined });
			restoreInst.stub(ICustomEditorService, { getCustomEditorCapabilities: () => undefined });
			restoreInst.stub(IExtensionService, {
				getExtension: (async () => ({ identifier: { value: 'openai.chatgpt', _lower: 'openai.chatgpt' }, extensionLocation: URI.file('/ext/codex') })) as unknown as IExtensionService['getExtension'],
				activateById: async () => undefined,
			});
			restoreInst.stub(IProjectNavigationService, { bindCodingAgentProject: () => { } });
			restoreInst.stub(INotificationService, { warn: () => { }, error: () => { }, status: () => ({ close: () => { } }) });
			restoreInst.stub(IAdeSessionsService, {
				onDidChangeEngines: Event.None,
				getEngineName: () => 'Codex',
				getIcon: () => undefined,
				getSessionMeta: () => undefined,
				catalog: async () => [],
				openNativeEditor: (engineId: string, project?: URI, target?: { resource: URI; nativeId?: string; label?: string; provisional?: boolean; unmaterialized?: boolean; codexHostQuery?: string }, isCurrent?: () => boolean) =>
					openNativeEditor(restoreInst, engineId, project, target, isCurrent),
			});
			restoreInst.stub(IViewsService, {});
			restoreInst.stub(IChatService, {});
			restoreInst.stub(IChatSessionsService, { getChatSessionContribution: () => undefined, getAllChatSessionContributions: () => [] });
			restoreStore.add(registerTestEditor(`adePagesBackupScopeRestore_${tag}`, [new SyncDescriptor(AdePageTab), new SyncDescriptor(CustomEditorInput)]));
			const restoredPart = await createEditorPart(restoreInst, restoreStore);
			restoreInst.stub(IEditorGroupsService, restoredPart);
			const reopenedDraftUris: URI[] = [];
			let reopenedDraftInput: CustomEditorInput | undefined;
			restoreInst.stub(IEditorService, {
				openEditor: async (input: { resource?: URI }) => {
					if (input.resource) {
						reopenedDraftUris.push(input.resource);
					}
					const created = restoreStore.add(restoreInst.createInstance(CustomEditorInput, {
						resource: input.resource!,
						viewType: CODEX_EDITOR_VIEW_TYPE,
						preferredName: 'Reopened Scoped Draft',
						webviewTitle: 'Reopened Scoped Draft',
						iconPath: undefined,
					}, new class extends mock<IOverlayWebview>() {
						override postMessage = async () => true;
						override dispose() { }
					}, {}));
					reopenedDraftInput = created;
					await restoredPart.activeGroup.openEditor(created, { pinned: true });
					return { input: created };
				},
			} as unknown as IEditorService);
			const restoredPages = restoreStore.add(restoreInst.createInstance(AdePages));
			await restoredPart.whenRestored;
			await restoredPages.waitForRestoredForTest();
			for (const group of restoredPart.groups) {
				for (const editor of group.editors) {
					restoreStore.add(editor);
				}
			}
			const restoredTabs = restoredPart.groups.flatMap(g => g.editors).filter((e): e is AdePageTab => e instanceof AdePageTab && e.session.resource.toString() === scopedSession.toString());
			const restoredQueries = restoredTabs.map(t => t.session.codexHostQuery ?? '').sort();
			assert.ok(restoredQueries.includes('hostId=host-b&threadAccess=ro'), `[${tag}] restore must recreate Host B ro AdePageTab`);
			assert.ok(restoredQueries.includes('hostId=host-b&threadAccess=rw'), `[${tag}] restore must recreate Host B rw AdePageTab`);
			const restoredDraftTab = restoredPart.groups.flatMap(g => g.editors).find((e): e is AdePageTab => e instanceof AdePageTab && e.session.resource.toString() === liveDraftSession.toString());
			assert.ok(restoredDraftTab, `[${tag}] restore must recreate live scoped provisional draft AdePageTab`);
			assert.strictEqual(restoredDraftTab.session.provisional, true, `[${tag}] restored draft AdePageTab must preserve provisional=true`);
			assert.strictEqual(restoredDraftTab.session.codexHostQuery, 'hostId=host-b&threadAccess=ro', `[${tag}] restored draft AdePageTab must preserve codexHostQuery`);
			assert.strictEqual(restoredDraftTab.session.nativeId, expectedNativeId, `[${tag}] restored draft nativeId mismatch`);

			// Activate the restored provisional AdePageTab -> triggers AdePages.loadTab() with no metadata & undefined info lookup.
			const restoredDraftGroup = restoredPart.groups.find(g => g.editors.includes(restoredDraftTab))!;
			restoredPart.activateGroup(restoredDraftGroup.id, true);
			await restoredDraftGroup.openEditor(restoredDraftTab, { pinned: true });
			await timeout(180);
			assert.strictEqual(reopenedDraftUris.length, 1, `[${tag}] restored provisional draft must reopen cleanly`);
			assert.strictEqual(reopenedDraftUris[0].path, '/extension/panel/new', `[${tag}] reopened provisional draft must open /extension/panel/new, never /local/<placeholder>`);
			assert.ok(reopenedDraftInput, `[${tag}] reopened provisional draft must create a live Codex editor`);
			assert.strictEqual(isProvisionalDraftEditor(reopenedDraftInput), true, `[${tag}] reopened draft must remain marked provisional`);
			assert.strictEqual(editorCodexHostQuery(reopenedDraftInput), 'hostId=host-b&threadAccess=ro', `[${tag}] reopened draft must preserve codexHostQuery`);
		};

		await verifyBackupRestoreAndReopen(rawBackup, liveDraftId, 'withDerivedNativeId');
		await verifyBackupRestoreAndReopen(backupWithoutDraftNativeId, undefined, 'withoutNativeId');
	});

	test('AdeSessionHibernationService enforces real live accounting, leave-timestamp MRU, W_bg budget, 3-state fail-closed draft probes, hidden-Page ChatEditorInput release, and TOCTOU commit guard', async () => {
		const store = suiteStore.add(new DisposableStore());
		const inst = workbenchInstantiationService(undefined, store);
		const config = new TestConfigurationService({
			[ADE_MEMORY_WORKING_SET_BUDGET_CONFIG_KEY]: 3.0,
		});
		inst.stub(IConfigurationService, config);
		inst.stub(ICommandService, { executeCommand: async () => undefined });
		inst.stub(IAdeSessionsService, {
			onDidChangeEngines: Event.None,
			getEngineName: () => 'Codex',
			getIcon: () => undefined,
			catalog: async () => [],
			isSessionRunning: () => false,
			getSessionMeta: (res: URI) => ({ resource: res, engineId: res.scheme, projectUri, label: res.path.slice(1) }),
		});
		inst.stub(IViewsService, {});
		inst.stub(IChatService, { getSession: () => undefined });
		inst.stub(IChatSessionsService, { getChatSessionContribution: () => undefined, getAllChatSessionContributions: () => [] });
		inst.stub(ICustomEditorService, { getCustomEditorCapabilities: () => undefined });
		inst.stub(IWebviewWorkbenchService, { shouldPersist: () => false });

		const frameSafety = new Map<string, WebviewEvictionSafety | 'throw'>();
		inst.stub(IWebviewManagerService, {
			checkFrameEvictionSafety: async (_windowId: number, frameName: string): Promise<WebviewEvictionSafety> => {
				const verdict = frameSafety.get(frameName) ?? 'safe';
				if (verdict === 'throw') {
					throw new Error('ipc-failed');
				}
				return verdict;
			},
		});
		let remoteSafety: WebviewEvictionSafety = 'busy';
		inst.stub(IBrowserViewWorkbenchService, {
			checkEvictionSafety: async (): Promise<WebviewEvictionSafety> => remoteSafety,
		} as unknown as IBrowserViewWorkbenchService);

		store.add(registerTestEditor('adeHibernateBatch2ATest', [
			new SyncDescriptor(CustomEditorInput),
			new SyncDescriptor(AdePageTab),
			new SyncDescriptor(AdeExtensionWebviewEditorInput),
			new SyncDescriptor(SessionInput),
			new SyncDescriptor(ChatEditorInput),
		]));
		const part = await createEditorPart(inst, store);
		inst.stub(IEditorGroupsService, part);

		const visibleGroup = part.activeGroup;
		const hiddenGroup = part.addGroup(visibleGroup, GroupDirection.RIGHT);
		(hiddenGroup as unknown as { pageHidden: boolean }).pageHidden = true;

		const makeWebviewTab = (opts: {
			id: string;
			mounted: boolean;
			frameName?: string;
			hostQuery?: string;
			scheme?: string;
			viewType?: string;
			lastInteractionAt?: number;
		}) => {
			let lastInteraction = opts.lastInteractionAt;
			const webview = new class extends mock<IOverlayWebview>() {
				override readonly hasMountedWebview = opts.mounted;
				override readonly frameName = opts.frameName;
				override get lastInteractionAt() { return lastInteraction; }
				override dispose() { }
			};
			const query = opts.hostQuery ? `?${opts.hostQuery}` : '';
			const input = store.add(inst.createInstance(CustomEditorInput, {
				resource: URI.parse(`openai-codex://route/local/${opts.id}${query}`),
				viewType: opts.viewType ?? CODEX_EDITOR_VIEW_TYPE,
				preferredName: opts.id,
				webviewTitle: opts.id,
				iconPath: undefined,
			}, webview, {}));
			input.agentSessionResource = URI.parse(`${opts.scheme ?? 'aexus-codex'}:/${opts.id}`);
			return { input, setLastInteraction: (ts: number) => { lastInteraction = ts; } };
		};

		// 1. Real live accounting: unmounted webview is NOT counted; 2 shared Antigravity tabs count as 1 surface.
		const unmountedTab = makeWebviewTab({ id: '01a20000-0000-7000-8000-000000000001', mounted: false, frameName: 'frame-unmounted' }).input;
		const busyTab = makeWebviewTab({ id: '01a20000-0000-7000-8000-000000000002', mounted: true, frameName: 'frame-busy' }).input;
		const unknownTab = makeWebviewTab({ id: '01a20000-0000-7000-8000-000000000003', mounted: true, frameName: 'frame-unknown' }).input;
		const throwTab = makeWebviewTab({ id: '01a20000-0000-7000-8000-000000000004', mounted: true, frameName: 'frame-throw' }).input;
		const scopedSafeTab = makeWebviewTab({
			id: '01a20000-0000-7000-8000-000000000005',
			mounted: true,
			frameName: 'frame-safe-scoped',
			hostQuery: 'hostId=host-b&threadAccess=ro',
		}).input;
		const kiloTab = makeWebviewTab({
			id: '01a20000-0000-7000-8000-000000000006',
			mounted: true,
			frameName: 'frame-kilo',
			scheme: 'aexus-kilo',
			viewType: 'mainThreadWebview-kilo-code.new.TabPanel',
		}).input;
		const recentInteractionTab = makeWebviewTab({
			id: '01a20000-0000-7000-8000-000000000007',
			mounted: true,
			frameName: 'frame-recent',
			lastInteractionAt: Date.now(),
		}).input;

		frameSafety.set('frame-busy', 'busy');
		frameSafety.set('frame-unknown', 'unknown');
		frameSafety.set('frame-throw', 'throw');
		frameSafety.set('frame-safe-scoped', 'safe');
		frameSafety.set('frame-kilo', 'safe');
		frameSafety.set('frame-recent', 'safe');

		const sharedAg1 = store.add(inst.createInstance(AdeExtensionWebviewEditorInput, 'antigravity', 'antigravity.panel', 'aexus.antigravity', 'aexus-antigravity', {
			projectId: projectUri.toString(), session: 'aexus-antigravity:/shared-1', nativeId: 'shared-1', label: 'Shared AG 1',
		}));
		const sharedAg2 = store.add(inst.createInstance(AdeExtensionWebviewEditorInput, 'antigravity', 'antigravity.panel', 'aexus.antigravity', 'aexus-antigravity', {
			projectId: projectUri.toString(), session: 'aexus-antigravity:/shared-2', nativeId: 'shared-2', label: 'Shared AG 2',
		}));
		const sharedOverlay = new class extends mock<IOverlayWebview>() { override readonly hasMountedWebview = true; override readonly frameName = 'frame-ag'; override dispose() { } };
		sharedAg1.surface.overlay = sharedOverlay;
		sharedAg2.surface.overlay = sharedOverlay;
		// Force identical surface key to verify dedup when multiple tabs share one NativeSessionSurface.
		(sharedAg2 as unknown as { getSurfaceKey: () => string }).getSurfaceKey = () => sharedAg1.getSurfaceKey();
		frameSafety.set('frame-ag', 'busy');

		// Mock RemoteAgentInput with hasLiveView + getConnectedModel() + hibernate()
		let remoteHibernated = false;
		const remoteTab = store.add(new SessionInput('RemoteHost', URI.parse('aexus-remote:/r1')));
		Object.assign(remoteTab, {
			hasLiveView: true,
			getConnectedModel: () => ({ id: 'bv-remote-1' }),
			hibernate: () => { remoteHibernated = true; (remoteTab as unknown as { hasLiveView: boolean }).hasLiveView = false; return true; },
		});

		// Hidden-page ACTIVE ChatEditorInput (should be releasable via releaseIdleModel!)
		let chatModelReleased = false;
		const hiddenChatUri = URI.parse('aexus-chat:/hidden-chat-1');
		const hiddenChat = Object.create(ChatEditorInput.prototype) as ChatEditorInput;
		Object.defineProperties(hiddenChat, {
			resource: { value: hiddenChatUri, configurable: true },
			sessionResource: { value: hiddenChatUri, configurable: true },
			typeId: { value: ChatEditorInput.TypeID, configurable: true },
			capabilities: { value: 0, configurable: true },
			hasLiveModel: { value: () => !chatModelReleased, configurable: true },
			canReleaseIdleModel: { value: () => !chatModelReleased, configurable: true },
			releaseIdleModel: { value: () => { chatModelReleased = true; return true; }, configurable: true },
			showConfirm: { value: () => false, configurable: true },
			isDirty: { value: () => false, configurable: true },
			isDisposed: { value: () => false, configurable: true },
			getName: { value: () => 'Hidden Chat', configurable: true },
			getTitle: { value: () => 'Hidden Chat', configurable: true },
			getDescription: { value: () => undefined, configurable: true },
			getIcon: { value: () => undefined, configurable: true },
			resolve: { value: async () => null, configurable: true },
			matches: { value: (o: unknown) => o === hiddenChat, configurable: true },
			onWillDispose: { value: Event.None, configurable: true },
			onDidChangeDirty: { value: Event.None, configurable: true },
			onDidChangeLabel: { value: Event.None, configurable: true },
			onDidChangeCapabilities: { value: Event.None, configurable: true },
			dispose: { value: () => { }, configurable: true },
		});

		const visibleTabA = makeWebviewTab({ id: '01a20000-0000-7000-8000-000000000008', mounted: true, frameName: 'frame-vis-a' }).input;
		const visibleTabB = makeWebviewTab({ id: '01a20000-0000-7000-8000-000000000009', mounted: true, frameName: 'frame-vis-b' }).input;
		frameSafety.set('frame-vis-a', 'safe');
		frameSafety.set('frame-vis-b', 'safe');

		await visibleGroup.openEditor(visibleTabA, { pinned: true });
		for (const ed of [unmountedTab, busyTab, unknownTab, throwTab, scopedSafeTab, kiloTab, recentInteractionTab, sharedAg1, sharedAg2, remoteTab]) {
			await hiddenGroup.openEditor(ed, { pinned: true, inactive: true, preserveFocus: true, activation: EditorActivation.PRESERVE });
		}
		await hiddenGroup.openEditor(hiddenChat, { pinned: true, inactive: false, preserveFocus: true, activation: EditorActivation.PRESERVE });

		const snapshot = getHibernationStatusSnapshot(part, config, 0);
		assert.strictEqual(snapshot.mountedWebviews, 7, 'unmounted webview must NOT be counted as mounted');
		assert.strictEqual(snapshot.liveExtensionSurfaces, 1, 'two tabs sharing one surface key must count as 1 extension surface');
		assert.strictEqual(snapshot.liveRemoteViews, 1);
		assert.strictEqual(snapshot.liveChatModels, 1);
		assert.strictEqual(snapshot.workingSetBudget, 3.0);
		// Background weight: 6 mounted hidden webviews (6.0) + 1 deduped AG surface (1.0) + 1 remote (3.0) + 1 chat (0.5) = 10.5 (visibleTabA is active on current page = 0)
		assert.strictEqual(snapshot.totalBackgroundWeight, 10.5);

		const hibernation = store.add(inst.createInstance(AdeSessionHibernationService));
		const timestamps = (hibernation as unknown as { lastVisibleAt: WeakMap<EditorInput, number> }).lastVisibleAt;
		const now = Date.now();

		// 2. Leave-timestamp MRU: backdate visibleTabA by 30m while STILL visible, then switch to visibleTabB.
		//    Switching away must stamp visibleTabA with `now` (lastLeftVisibleAt), protecting it from immediate eviction!
		timestamps.set(visibleTabA, now - 30 * 60_000);
		await visibleGroup.openEditor(visibleTabB, { pinned: true });
		assert.ok((timestamps.get(visibleTabA) ?? 0) >= now - 1000, 'leaving visibility must record fresh lastLeftVisibleAt');

		// Age all hidden tabs to 15m idle so W_bg=3.0 triggers eviction candidates.
		for (const ed of [unmountedTab, busyTab, unknownTab, throwTab, scopedSafeTab, kiloTab, recentInteractionTab, sharedAg1, sharedAg2, remoteTab, hiddenChat]) {
			timestamps.set(ed, now - 15 * 60_000);
		}

		const swept = await hibernation.runSweep(false);
		// Expect: scopedSafeTab (Codex, safe, preserves hostId=host-b&threadAccess=ro) AND hiddenChat (hidden-page active ChatEditorInput!) evicted;
		// busyTab / unknownTab / throwTab / remoteTab(busy) / kiloTab / recentInteractionTab / visibleTabA / unmountedTab ALL stay intact!
		assert.strictEqual(swept, 2, 'only safe scoped Codex tab + hidden-page active ChatEditorInput should be evicted');
		assert.strictEqual(scopedSafeTab.isDisposed(), true, 'safe Codex tab must be hibernated');
		assert.strictEqual(chatModelReleased, true, 'hidden-page active ChatEditorInput must release its model via releaseIdleModel()');
		assert.strictEqual(busyTab.isDisposed(), false, 'frame safety=busy must block eviction');
		assert.strictEqual(unknownTab.isDisposed(), false, 'frame safety=unknown must fail closed and block eviction');
		assert.strictEqual(throwTab.isDisposed(), false, 'IPC error must fail closed and block eviction');
		assert.strictEqual(remoteHibernated, false, 'remote safety=busy must block eviction');
		assert.strictEqual(kiloTab.isDisposed(), false, 'kilo tab must be protected from auto-eviction');
		assert.strictEqual(recentInteractionTab.isDisposed(), false, 'recent webview interaction (<5s) must block eviction');
		assert.strictEqual(visibleTabA.isDisposed(), false, 'recently left visible tab must be protected by lastLeftVisibleAt');
		assert.strictEqual(unmountedTab.isDisposed(), false, 'unmounted tab must never be evicted');

		// Verify metadata fidelity: swapped AdePageTab preserved codexHostQuery!
		const swappedPlaceholder = hiddenGroup.editors.find(
			(e): e is AdePageTab => e instanceof AdePageTab && e.session.resource.toString() === 'aexus-codex:/01a20000-0000-7000-8000-000000000005',
		);
		assert.ok(swappedPlaceholder, 'hibernated Codex tab must be replaced by AdePageTab');
		store.add(swappedPlaceholder);
		assert.strictEqual(swappedPlaceholder.session.codexHostQuery, 'hostId=host-b&threadAccess=ro', 'AdePageTab must preserve exact codexHostQuery');

		// Now flip remote safety to 'safe' -> manual/auto sweep hibernates remoteTab cleanly.
		remoteSafety = 'safe';
		const sweptRemote = await hibernation.runSweep(false);
		assert.strictEqual(sweptRemote, 1, 'remote tab must hibernate once checkEvictionSafety returns safe');
		assert.strictEqual(remoteHibernated, true);

		// 3. Atomic TOCTOU commit guard: if user interaction advances DURING openEditor(placeholder),
		//    hibernation must close the temporary placeholder and keep the original live editor intact!
		const toctou = makeWebviewTab({
			id: '01a20000-0000-7000-8000-00000000000a',
			mounted: true,
			frameName: 'frame-toctou',
			lastInteractionAt: now - 20 * 60_000,
		});
		frameSafety.set('frame-toctou', 'safe');
		await hiddenGroup.openEditor(toctou.input, { pinned: true, inactive: true, preserveFocus: true, activation: EditorActivation.PRESERVE });
		timestamps.set(toctou.input, now - 20 * 60_000);

		const origOpenEditor = hiddenGroup.openEditor.bind(hiddenGroup);
		let simulatedRace = false;
		(hiddenGroup as unknown as { openEditor: typeof hiddenGroup.openEditor }).openEditor = async (editor, options) => {
			const res = await origOpenEditor(editor, options);
			if (!simulatedRace && editor instanceof AdePageTab && editor.session.resource.toString() === 'aexus-codex:/01a20000-0000-7000-8000-00000000000a') {
				simulatedRace = true;
				store.add(editor);
				// Simulate user typing/interacting right after placeholder opened and BEFORE original closes!
				toctou.setLastInteraction(Date.now() + 10);
			}
			return res;
		};

		const toctouSwept = await hibernation.runSweep(true);
		assert.strictEqual(simulatedRace, true, 'TOCTOU race hook must have fired');
		assert.strictEqual(toctou.input.isDisposed(), false, 'TOCTOU commit guard must keep original editor intact when interaction advances');
		assert.strictEqual(hiddenGroup.editors.includes(toctou.input), true, 'original editor must remain in group');
		assert.strictEqual(
			hiddenGroup.editors.some(e => e instanceof AdePageTab && e.session.resource.toString() === 'aexus-codex:/01a20000-0000-7000-8000-00000000000a'),
			false,
			'temporary AdePageTab placeholder must be rolled back on TOCTOU abort',
		);
		assert.strictEqual(toctouSwept >= 0, true);
		// 4. Shared extension surface cross-page classification: visit hidden sibling FIRST in groups order
		//    (newer timestamp) and current-page sibling SECOND (older timestamp) -> shared surface must STILL
		//    be classified as current-page (`!hiddenPage`) and protected as one of the 3 most recent current-page tabs!
		const crossHiddenAg = store.add(inst.createInstance(AdeExtensionWebviewEditorInput, 'antigravity', 'antigravity.panel', 'aexus.antigravity', 'aexus-antigravity', {
			projectId: projectUri.toString(), session: 'aexus-antigravity:/cross-hidden', nativeId: 'cross-hidden', label: 'Cross Hidden AG',
		}));
		const crossVisibleAg = store.add(inst.createInstance(AdeExtensionWebviewEditorInput, 'antigravity', 'antigravity.panel', 'aexus.antigravity', 'aexus-antigravity', {
			projectId: projectUri.toString(), session: 'aexus-antigravity:/cross-visible', nativeId: 'cross-visible', label: 'Cross Visible AG',
		}));
		const crossOverlay = new class extends mock<IOverlayWebview>() { override readonly hasMountedWebview = true; override readonly frameName = 'frame-cross-ag'; override dispose() { } };
		crossHiddenAg.surface.overlay = crossOverlay;
		crossVisibleAg.surface.overlay = crossOverlay;
		(crossVisibleAg as unknown as { getSurfaceKey: () => string }).getSurfaceKey = () => crossHiddenAg.getSurfaceKey();
		frameSafety.set('frame-cross-ag', 'safe');
		// Flip pageHidden so groups[0] (visibleGroup) is hidden and visited BEFORE groups[1] (hiddenGroup, now current page).
		(visibleGroup as unknown as { pageHidden: boolean }).pageHidden = true;
		(hiddenGroup as unknown as { pageHidden: boolean }).pageHidden = false;
		await visibleGroup.openEditor(crossHiddenAg, { pinned: true, inactive: true, preserveFocus: true, activation: EditorActivation.PRESERVE });
		await hiddenGroup.openEditor(crossVisibleAg, { pinned: true, inactive: true, preserveFocus: true, activation: EditorActivation.PRESERVE });
		// Hidden sibling (visited first) is newer (6m idle) than current-page sibling (visited second, 12m idle).
		timestamps.set(crossHiddenAg, now - 6 * 60_000);
		timestamps.set(crossVisibleAg, now - 12 * 60_000);
		// Re-run auto sweep under tight budget W_bg=3.0: cross surface is on current page (top-3 recent) so it MUST stay live!
		await hibernation.runSweep(false);
		assert.strictEqual(crossHiddenAg.hasLiveSurface(), true, 'shared surface with a current-page sibling must stay protected as current-page top-3');
		assert.strictEqual(crossVisibleAg.hasLiveSurface(), true);

		for (const g of [visibleGroup, hiddenGroup]) {
			for (const ed of g.editors) {
				if (ed instanceof AdePageTab) {
					store.add(ed);
				}
			}
		}
	});

	test('AdeSessionHibernationService #733 invariants: fail-closed without checker, interaction/rebind TOCTOU, post-probe running abort, probe-reject fallback, cross-group move, and no 3m backfill', async () => {
		const store = suiteStore.add(new DisposableStore());
		const inst = workbenchInstantiationService(undefined, store);
		const config = new TestConfigurationService({
			[ADE_MEMORY_WORKING_SET_BUDGET_CONFIG_KEY]: 1.0,
		});
		inst.stub(IConfigurationService, config);

		const backendHibernated: string[] = [];
		let onInfoCall: ((res: URI) => void) | undefined;
		inst.stub(ICommandService, {
			executeCommand: async (cmd: string, arg?: { resource?: string } | URI) => {
				if (cmd === '_aexus.hibernateSession' && arg && typeof arg === 'object' && !URI.isUri(arg) && arg.resource) {
					backendHibernated.push(arg.resource);
					return undefined;
				}
				if (cmd === 'aexus.agentEngines.info' && URI.isUri(arg)) {
					onInfoCall?.(arg);
					return { resource: arg, engineId: 'aexus-codex', projectUri, label: arg.path.slice(1) };
				}
				return undefined;
			},
		} as unknown as ICommandService);
		const runningResources = new Set<string>();
		let omitCachedMeta = false;
		inst.stub(IAdeSessionsService, {
			onDidChangeEngines: Event.None,
			getEngineName: () => 'Codex',
			getIcon: () => undefined,
			catalog: async () => [],
			isSessionRunning: (res: URI) => runningResources.has(res.toString()),
			getSessionMeta: (res: URI) => omitCachedMeta ? undefined : ({ resource: res, engineId: res.scheme, projectUri, label: res.path.slice(1) }),
		});
		inst.stub(IViewsService, {});
		inst.stub(IChatService, { getSession: () => undefined });
		inst.stub(IChatSessionsService, { getChatSessionContribution: () => undefined, getAllChatSessionContributions: () => [] });
		inst.stub(ICustomEditorService, { getCustomEditorCapabilities: () => undefined });
		inst.stub(IWebviewWorkbenchService, { shouldPersist: () => false });
		store.add(registerTestEditor('adeHibernate733Test', [
			new SyncDescriptor(CustomEditorInput),
			new SyncDescriptor(AdePageTab),
			new SyncDescriptor(AdeExtensionWebviewEditorInput),
			new SyncDescriptor(SessionInput),
		]));

		const part = await createEditorPart(inst, store);
		inst.stub(IEditorGroupsService, part);
		const visGroup = part.activeGroup;
		const hidGroup = part.addGroup(visGroup, GroupDirection.RIGHT);
		(hidGroup as unknown as { pageHidden: boolean }).pageHidden = true;

		const makeTab = (id: string, frameName: string) => {
			let lastInteraction: number | undefined;
			const webview = new class extends mock<IOverlayWebview>() {
				override readonly hasMountedWebview = true;
				override readonly frameName = frameName;
				override get lastInteractionAt() { return lastInteraction; }
				override dispose() { }
			};
			const input = store.add(inst.createInstance(CustomEditorInput, {
				resource: URI.parse(`openai-codex://route/local/${id}`),
				viewType: CODEX_EDITOR_VIEW_TYPE,
				preferredName: id,
				webviewTitle: id,
				iconPath: undefined,
			}, webview, {}));
			input.agentSessionResource = URI.parse(`aexus-codex:/${id}`);
			return { input, setLastInteraction: (ts: number) => { lastInteraction = ts; } };
		};

		// 1. Fail-closed when NO safety checker/service is registered (both webview and remote must NOT evict!).
		const noCheckerTab = makeTab('01a73300-0000-7000-8000-000000000001', 'f-no-checker');
		let remoteNoCheckerHibernated = false;
		const noCheckerRemote = store.add(new SessionInput('NoCheckerRemote', URI.parse('aexus-remote:/nc1')));
		Object.assign(noCheckerRemote, {
			hasLiveView: true,
			getConnectedModel: () => ({ id: 'bv-nc-1' }),
			hibernate: () => { remoteNoCheckerHibernated = true; return true; },
		});
		await hidGroup.openEditor(noCheckerTab.input, { pinned: true, inactive: true, preserveFocus: true, activation: EditorActivation.PRESERVE });
		await hidGroup.openEditor(noCheckerRemote, { pinned: true, inactive: true, preserveFocus: true, activation: EditorActivation.PRESERVE });

		const hibernation = store.add(inst.createInstance(AdeSessionHibernationService));
		const timestamps = (hibernation as unknown as { lastVisibleAt: WeakMap<EditorInput, number> }).lastVisibleAt;
		const now = Date.now();

		// 3a. Newly observed background tab must be stamped with `now` (NOT `now - 3min` artificial backfill!).
		assert.ok((timestamps.get(noCheckerTab.input) ?? 0) >= now - 1_000, 'newly seen background tab must not receive artificial 3m idle backfill');

		timestamps.set(noCheckerTab.input, now - 20 * 60_000);
		timestamps.set(noCheckerRemote, now - 20 * 60_000);
		assert.strictEqual(await hibernation.runSweep(true), 0, 'missing safety checker must fail closed for both webviews and remotes');
		assert.strictEqual(noCheckerTab.input.isDisposed(), false);
		assert.strictEqual(remoteNoCheckerHibernated, false);

		// Register controllable webview safety checker for remaining checks.
		const frameVerdicts = new Map<string, () => Promise<WebviewEvictionSafety>>();
		store.add(registerWebviewEvictionSafetyChecker(async (_winId, frameName) => {
			const fn = frameVerdicts.get(frameName);
			return fn ? fn() : 'busy';
		}));

		// 2a. Interaction during async `aexus.agentEngines.info` lookup aborts hibernation.
		const infoRace = makeTab('01a73300-0000-7000-8000-000000000002', 'f-info-race');
		frameVerdicts.set('f-info-race', async () => 'safe');
		await hidGroup.openEditor(infoRace.input, { pinned: true, inactive: true, preserveFocus: true, activation: EditorActivation.PRESERVE });
		timestamps.set(infoRace.input, now - 25 * 60_000);
		omitCachedMeta = true;
		onInfoCall = (res: URI) => {
			if (res.toString() === 'aexus-codex:/01a73300-0000-7000-8000-000000000002') {
				infoRace.setLastInteraction(Date.now() + 50);
			}
		};
		assert.strictEqual(await hibernation.runSweep(true), 0, 'interaction during async metadata lookup must abort eviction');
		assert.strictEqual(infoRace.input.isDisposed(), false);
		frameVerdicts.set('f-info-race', async () => 'busy');
		onInfoCall = undefined;
		omitCachedMeta = false;

		// 2b. sessionKey rebind during openEditor(placeholder) rolls back temporary placeholder and keeps editor intact.
		const rebindRace = makeTab('01a73300-0000-7000-8000-000000000003', 'f-rebind-race');
		frameVerdicts.set('f-rebind-race', async () => 'safe');
		await hidGroup.openEditor(rebindRace.input, { pinned: true, inactive: true, preserveFocus: true, activation: EditorActivation.PRESERVE });
		timestamps.set(rebindRace.input, now - 25 * 60_000);
		const origHidOpen = hidGroup.openEditor.bind(hidGroup);
		let rebindFired = false;
		(hidGroup as unknown as { openEditor: typeof hidGroup.openEditor }).openEditor = async (editor, options) => {
			const res = await origHidOpen(editor, options);
			if (!rebindFired && editor instanceof AdePageTab && editor.session.resource.toString() === 'aexus-codex:/01a73300-0000-7000-8000-000000000003') {
				rebindFired = true;
				store.add(editor);
				rebindRace.input.agentSessionResource = URI.parse('aexus-codex:/01a73300-0000-7000-8000-999999999999');
			}
			return res;
		};
		assert.strictEqual(await hibernation.runSweep(true), 0, 'sessionKey rebind during commit must roll back placeholder');
		assert.strictEqual(rebindFired, true);
		assert.strictEqual(rebindRace.input.isDisposed(), false);
		assert.strictEqual(
			hidGroup.editors.some(e => e instanceof AdePageTab && e.session.resource.toString() === 'aexus-codex:/01a73300-0000-7000-8000-000000000003'),
			false,
			'rebind rollback must close temporary AdePageTab',
		);
		(hidGroup as unknown as { openEditor: typeof hidGroup.openEditor }).openEditor = origHidOpen;

		// 3b. AdeExtensionWebviewEditorInput starting to run DURING async safety probe must abort before editor.hibernate().
		const agRunning = store.add(inst.createInstance(AdeExtensionWebviewEditorInput, 'antigravity', 'antigravity.panel', 'aexus.antigravity', 'aexus-antigravity', {
			projectId: projectUri.toString(), session: 'aexus-antigravity:/ag-probe-run', nativeId: 'ag-probe-run', label: 'AG Probe Run',
		}));
		agRunning.surface.overlay = new class extends mock<IOverlayWebview>() { override readonly hasMountedWebview = true; override readonly frameName = 'f-ag-run'; override dispose() { } };
		frameVerdicts.set('f-ag-run', async () => {
			runningResources.add('aexus-antigravity:/ag-probe-run');
			return 'safe';
		});
		await hidGroup.openEditor(agRunning, { pinned: true, inactive: true, preserveFocus: true, activation: EditorActivation.PRESERVE });
		timestamps.set(agRunning, now - 25 * 60_000);
		await hibernation.runSweep(true);
		assert.strictEqual(agRunning.hasLiveSurface(), true, 'extension starting to run during safety probe must abort hibernation');
		runningResources.delete('aexus-antigravity:/ag-probe-run');

		// 4. Probe rejection ('busy') must NOT deduct weight and MUST continue to the NEXT eligible candidate in the same sweep!
		const busyFirst = makeTab('01a73300-0000-7000-8000-000000000004', 'f-busy-first');
		const safeNext = makeTab('01a73300-0000-7000-8000-000000000005', 'f-safe-next');
		frameVerdicts.set('f-busy-first', async () => 'busy');
		frameVerdicts.set('f-safe-next', async () => 'safe');
		await hidGroup.openEditor(busyFirst.input, { pinned: true, inactive: true, preserveFocus: true, activation: EditorActivation.PRESERVE });
		await hidGroup.openEditor(safeNext.input, { pinned: true, inactive: true, preserveFocus: true, activation: EditorActivation.PRESERVE });
		// Set busyFirst older than safeNext so busyFirst is tried first; safeNext must still be evicted in the same auto sweep under W_bg=1.0!
		timestamps.set(busyFirst.input, now - 9 * 60_000);
		timestamps.set(safeNext.input, now - 8 * 60_000);
		// Keep earlier tabs protected by making their verdicts busy so only busyFirst & safeNext compete for budget.
		frameVerdicts.set('f-info-race', async () => 'busy');
		frameVerdicts.set('f-rebind-race', async () => 'busy');
		frameVerdicts.set('f-ag-run', async () => 'busy');
		const fallbackSwept = await hibernation.runSweep(false);
		assert.strictEqual(fallbackSwept, 1, 'probe reject on older candidate must fall through and evict next eligible candidate in same sweep');
		assert.strictEqual(busyFirst.input.isDisposed(), false);
		assert.strictEqual(safeNext.input.isDisposed(), true);

		// 5. Cross-group moveEditor must NOT fire _aexus.hibernateSession (same EditorInput instance now lives in destination group).
		const movable = makeTab('01a73300-0000-7000-8000-000000000006', 'f-movable').input;
		await hidGroup.openEditor(movable, { pinned: true, inactive: true, preserveFocus: true, activation: EditorActivation.PRESERVE });
		backendHibernated.length = 0;
		hidGroup.moveEditor(movable, visGroup, { pinned: true });
		await timeout(10);
		assert.strictEqual(
			backendHibernated.includes('aexus-codex:/01a73300-0000-7000-8000-000000000006'),
			false,
			'cross-group moveEditor must NOT trigger backend session hibernation',
		);
		// Closing the last reference DOES trigger backend hibernation.
		await visGroup.closeEditor(movable, { preserveFocus: true });
		await timeout(10);
		assert.strictEqual(
			backendHibernated.includes('aexus-codex:/01a73300-0000-7000-8000-000000000006'),
			true,
			'closing the last live reference must trigger backend session hibernation',
		);

		// 5b (#4): getInactiveViewSafetyChecker delegates webview & remote targets to registered 3-state checkers
		//          and fails closed ('unknown') when unregistered or frame/model ID is missing.
		const inactiveChecker = hibernation.getInactiveViewSafetyChecker();
		frameVerdicts.set('f-inactive-safe', async () => 'safe');
		frameVerdicts.set('f-inactive-busy', async () => 'busy');
		assert.strictEqual(await inactiveChecker({ kind: 'webview', editor: movable, frameName: 'f-inactive-safe' }), 'safe');
		assert.strictEqual(await inactiveChecker({ kind: 'webview', editor: movable, frameName: 'f-inactive-busy' }), 'busy');
		assert.strictEqual(await inactiveChecker({ kind: 'webview', editor: noCheckerRemote, frameName: undefined }), 'unknown');
		assert.strictEqual(await inactiveChecker({ kind: 'remote', editor: noCheckerRemote, remoteModelId: 'bv-nc-1' }), 'unknown');
		const remoteVerdictReg = store.add(registerRemoteEvictionSafetyChecker(async id => id === 'bv-nc-1' ? 'safe' : 'busy'));
		assert.strictEqual(await inactiveChecker({ kind: 'remote', editor: noCheckerRemote, remoteModelId: 'bv-nc-1' }), 'safe');
		assert.strictEqual(await inactiveChecker({ kind: 'remote', editor: noCheckerRemote, remoteModelId: 'bv-other' }), 'busy');
		remoteVerdictReg.dispose();

		// 6 (#12). Profile backup recovery restores hidden pages with 2 tabs -> 0 panes hydrated while hidden,
		//          preserves saved Tab #2 selection, and materializes Tab #2 on first Page switch!
		const backupStore = suiteStore.add(new DisposableStore());
		const backupInst = workbenchInstantiationService(undefined, backupStore);
		const backupStorage = backupInst.get(IStorageService);
		const primaryWs = URI.file('/appdata/Projects/default/projects.code-workspace');
		backupStorage.store(ADE_PRIMARY_PROJECTS_WORKSPACE_URI_KEY, primaryWs.toString(), StorageScope.PROFILE, StorageTarget.MACHINE);
		backupStorage.store(ADE_MAIN_PAGES_BACKUP_KEY, {
			version: 2,
			updatedAt: Date.now(),
			activePageIndex: 1,
			pages: [
				{
					name: 'HiddenPage',
					tabs: [
						{ kind: 'session', uri: 'aexus-codex:/01a73300-0000-7000-8000-000000000011', label: 'Hidden S1', engineId: 'aexus-codex', projectUri: projectUri.toString(), sticky: false, active: false },
						{ kind: 'session', uri: 'aexus-codex:/01a73300-0000-7000-8000-000000000012', label: 'Hidden S2', engineId: 'aexus-codex', projectUri: projectUri.toString(), sticky: false, active: true },
					],
				},
				{
					name: 'ActivePage',
					tabs: [
						{ kind: 'session', uri: 'aexus-codex:/01a73300-0000-7000-8000-000000000022', label: 'Active S2', engineId: 'aexus-codex', projectUri: projectUri.toString(), sticky: false, active: true },
					],
				},
			],
		}, StorageScope.PROFILE, StorageTarget.MACHINE);
		backupInst.stub(IWorkspaceContextService, new TestContextService(new Workspace('primary', [], primaryWs)));
		const openedDuringBackupRestore: string[] = [];
		backupInst.stub(IAdeSessionsService, {
			onDidChangeEngines: Event.None,
			getEngineName: () => 'Codex',
			getIcon: () => undefined,
			catalog: async () => [],
			openNativeEditor: async (_eng: string, _proj?: URI, target?: { resource: URI }) => {
				if (target) {
					openedDuringBackupRestore.push(target.resource.toString());
				}
				return true;
			},
		});
		backupInst.stub(IViewsService, {});
		backupInst.stub(IChatService, {});
		backupInst.stub(IChatSessionsService, { getChatSessionContribution: () => undefined, getAllChatSessionContributions: () => [] });
		backupStore.add(registerTestEditor('adeBackupNoHiddenHydrate', [new SyncDescriptor(AdePageTab)]));
		const backupPart = await createEditorPart(backupInst, backupStore);
		backupInst.stub(IEditorGroupsService, backupPart);
		const backupPages = backupStore.add(backupInst.createInstance(AdePages));
		await backupPart.whenRestored;
		await backupPages.waitForRestoredForTest();
		await timeout(40);
		for (const g of backupPart.groups) {
			for (const ed of g.editors) {
				backupStore.add(ed);
			}
		}
		const hiddenBackupGroup = backupPart.groups.find(g => g.pageHidden)!;
		assert.ok(hiddenBackupGroup, 'HiddenPage group must remain pageHidden after backup recovery');
		assert.strictEqual(hiddenBackupGroup.editors.length, 2, 'HiddenPage must restore both tabs');
		assert.strictEqual(hiddenBackupGroup.activeEditorPane, undefined, 'HiddenPage must open ZERO panes while hidden');
		assert.strictEqual(
			(hiddenBackupGroup.activeEditor as AdePageTab | undefined)?.session.resource.toString(),
			'aexus-codex:/01a73300-0000-7000-8000-000000000012',
			'HiddenPage must preserve saved Tab #2 as its active editor',
		);
		assert.strictEqual(
			openedDuringBackupRestore.includes('aexus-codex:/01a73300-0000-7000-8000-000000000011'),
			false,
			'profile backup recovery must NEVER hydrate hidden-page Tab #1',
		);
		assert.strictEqual(
			openedDuringBackupRestore.includes('aexus-codex:/01a73300-0000-7000-8000-000000000012'),
			false,
			'profile backup recovery must NEVER hydrate hidden-page Tab #2 while hidden',
		);

		// Switching to HiddenPage now reveals and materializes saved Tab #2 cleanly!
		await backupInst.invokeFunction(CommandsRegistry.getCommand('aexus.pages')!.handler, 'switch', 'HiddenPage', undefined, undefined, ['HiddenPage']);
		await timeout(40);
		assert.strictEqual(hiddenBackupGroup.pageHidden, false, 'HiddenPage must become visible on switch');
		assert.ok(hiddenBackupGroup.activeEditorPane, 'HiddenPage must materialize its pane on first reveal');
		assert.strictEqual(
			openedDuringBackupRestore.includes('aexus-codex:/01a73300-0000-7000-8000-000000000012'),
			true,
			'switching to HiddenPage must wake saved Tab #2',
		);
		assert.strictEqual(
			openedDuringBackupRestore.includes('aexus-codex:/01a73300-0000-7000-8000-000000000011'),
			false,
			'switching to HiddenPage must NOT wake unselected Tab #1',
		);

		for (const g of [visGroup, hidGroup]) {
			for (const ed of g.editors) {
				if (ed instanceof AdePageTab) {
					store.add(ed);
				}
			}
		}
	});
});
