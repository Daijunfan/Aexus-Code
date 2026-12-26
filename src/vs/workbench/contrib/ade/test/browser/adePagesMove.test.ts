/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import sinon from 'sinon';
import { Event } from '../../../../../base/common/event.js';
import { DisposableStore } from '../../../../../base/common/lifecycle.js';
import { URI } from '../../../../../base/common/uri.js';
import { mock } from '../../../../../base/test/common/mock.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { CommandsRegistry, ICommandService } from '../../../../../platform/commands/common/commands.js';
import { EditorActivation } from '../../../../../platform/editor/common/editor.js';
import { SyncDescriptor } from '../../../../../platform/instantiation/common/descriptors.js';
import { IStorageService, StorageScope } from '../../../../../platform/storage/common/storage.js';
import { EditorInput } from '../../../../common/editor/editorInput.js';
import { GroupDirection, IEditorGroup, IEditorGroupsService } from '../../../../services/editor/common/editorGroupsService.js';
import { IViewsService } from '../../../../services/views/common/viewsService.js';
import { createEditorPart, registerTestEditor, TestEditorInput, workbenchInstantiationService } from '../../../../test/browser/workbenchTestServices.js';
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
import { AdePageTab } from '../../browser/adePageTab.js';
import { AdePages } from '../../browser/adePages.js';
import { AdeExtensionWebviewEditorInput } from '../../browser/adeSessionEditor.js';
import { IAdeEngineSession, IAdeSessionsService } from '../../browser/adeSessionsService.js';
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
		store.add(inst.createInstance(AdePages));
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
		return { inst, part, run, move, main, home, addPage, put, catalog, placeholder };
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
			moved: [{ title: 'Alpha', uri: 'aexus-pi:/Alpha', fromPage: home }], skipped: [],
			pages: [{ name: home, active: true, tabs: [] }, { name: 'Two', active: false, tabs: [{ title: 'Alpha', uri: 'aexus-pi:/Alpha' }] }],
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
});
