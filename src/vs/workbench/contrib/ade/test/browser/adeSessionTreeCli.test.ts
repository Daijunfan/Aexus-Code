/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { VSBuffer } from '../../../../../base/common/buffer.js';
import { Event } from '../../../../../base/common/event.js';
import { URI } from '../../../../../base/common/uri.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { IAgentHostEnablementService } from '../../../../../platform/agentHost/common/agentHostEnablementService.js';
import { CommandsRegistry, ICommandService } from '../../../../../platform/commands/common/commands.js';
import { IFileService } from '../../../../../platform/files/common/files.js';
import { IStorageService, StorageScope, StorageTarget } from '../../../../../platform/storage/common/storage.js';
import { IUriIdentityService } from '../../../../../platform/uriIdentity/common/uriIdentity.js';
import { IWorkspaceContextService, toWorkspaceFolder } from '../../../../../platform/workspace/common/workspace.js';
import { Workspace } from '../../../../../platform/workspace/test/common/testWorkspace.js';
import { EditorInput } from '../../../../common/editor/editorInput.js';
import { IViewDescriptorService, ViewContainerLocation } from '../../../../common/views.js';
import { IEditorService } from '../../../../services/editor/common/editorService.js';
import { IViewsService } from '../../../../services/views/common/viewsService.js';
import { workbenchInstantiationService } from '../../../../test/browser/workbenchTestServices.js';
import { ChatRequestQueueKind, IChatService } from '../../../chat/common/chatService/chatService.js';
import { IChatSessionsService } from '../../../chat/common/chatSessionsService.js';
import { ChatEditorInput } from '../../../chat/browser/widgetHosts/editor/chatEditorInput.js';
import { IProjectNavigationService, ProjectNavigationService } from '../../../files/browser/projectNavigationService.js';
import '../../browser/adeControl.js';
import { AdeActiveSessionsViewPane } from '../../browser/adeActiveSessionsView.js';
import { codexEditorResource } from '../../browser/adeNativeEditor.js';
import { getProjectIcon, ProjectIcons } from '../../browser/adeProjectIcon.js';
import { AdeProjectsService } from '../../browser/adeProjectsService.js';
import { ADE_SESSION_TREE_KEY, AdeSessionSelection, AdeSessionTree } from '../../browser/adeSessionTree.js';
import { AdeSessionsService, IAdeEngineSession, IAdeSessionsService } from '../../browser/adeSessionsService.js';
import { ADE_ACTIVE_SESSIONS_VIEW_ID, IAdeProjectsService } from '../../common/ade.js';

suite('ADE session tree CLI', () => {
	const store = ensureNoDisposablesAreLeakedInTestSuite();

	test('project icons belong to a folder URI, survive rename and failed replacement, and reset to OS defaults', async () => {
		const inst = workbenchInstantiationService(undefined, store);
		const projects = inst.get(IAdeProjectsService);
		const local = projects.registerProject(URI.file('/qa/Alpha')).uri;
		const remote = projects.registerProject(URI.parse('aexus-ssh://dev/qa/Alpha')).uri;
		const storage = inst.get(IStorageService);
		const { handler } = CommandsRegistry.getCommand('aexus.ade.control')!;
		const icon = (...args: string[]) => inst.invokeFunction(handler, ['project', 'icon', ...args]);
		inst.stub(IFileService, 'readFile', async (source: URI) => ({
			value: VSBuffer.fromString(source.path.endsWith('.svg')
				? '<svg xmlns="http://www.w3.org/2000/svg" width="48" height="24"><rect width="48" height="24" fill="green"/></svg>'
				: 'invalid image'),
		}));
		const path = URI.file('/qa/icon.svg').fsPath;
		await icon(remote.toString(), path);
		const icons = store.add(new ProjectIcons(inst, storage));
		const saved = getProjectIcon(storage, remote);
		assert.ok(icons.create(remote).querySelector('img.ade-custom-project-icon'));
		assert.ok(icons.create(local).querySelector('svg'));
		assert.ok(saved?.startsWith('data:image/png;base64,'));
		assert.strictEqual(getProjectIcon(storage, local), undefined);
		projects.registerProject(remote, 'Renamed');
		assert.deepStrictEqual(await icon('Renamed'), { uri: remote.toString(), custom: true });
		await assert.rejects(async () => icon('Renamed', path + '.png'));
		assert.strictEqual(getProjectIcon(storage, remote), saved);
		await icon('Renamed', '--reset');
		assert.strictEqual(getProjectIcon(storage, remote), undefined);
		assert.strictEqual(icons.create(remote).dataset.os, 'ubuntu');
		assert.strictEqual(icons.create(URI.parse('aexus-ssh://dev-windows/C:/qa')).dataset.os, 'windows');
	});

	test('secretary queries, edits, stop and direct sends leave the active view untouched', async () => {
		const inst = workbenchInstantiationService(undefined, store);
		const current = { engineId: 'aexus-claude', resource: URI.parse('aexus-claude:/current'), label: 'Current', projectUri: URI.file('/qa'), current: true, waiting: true };
		const archived = { ...current, resource: URI.parse('aexus-claude:/old'), current: false };
		const uri = archived.resource.toString();
		const events: unknown[] = [];
		inst.stub(IAdeSessionsService, {
			secretaries: async () => [archived, current],
			rename: async (entry: IAdeEngineSession, label: string) => { events.push(['rename', entry, label]); },
			stop: async (entry: IAdeEngineSession) => { events.push(['stop', entry]); },
		});
		inst.stub(IViewsService, {}, 'openView', () => assert.fail('unexpected view activation'));
		inst.stub(ICommandService, {}, 'executeCommand', async (cmd: string, resource: URI, ...page: number[]) => {
			assert.strictEqual(cmd, 'aexus.agentEngines.history');
			events.push([resource.toString(), ...page]);
			return { messages: [] };
		});
		inst.stub(IChatService, {}, 'cancelCurrentRequestForSession', async (resource: URI) => { events.push(['cancel', resource]); });
		inst.stub(IChatService, 'acquireOrLoadSession', async () => ({ object: { requestInProgress: { get: () => false } }, dispose() { } }));
		inst.stub(IChatService, 'sendRequest', async (resource: URI, text: string) => {
			events.push(['send', resource, text]);
			return { kind: 'sent', data: { responseCreatedPromise: Promise.resolve({ response: { toString: () => 'ok' } }), responseCompletePromise: Promise.resolve() } };
		});
		const { handler } = CommandsRegistry.getCommand('aexus.ade.control')!;
		const call = async (...args: string[]): Promise<unknown> => inst.invokeFunction(handler, ['secretary', ...args]);
		assert.strictEqual((await call('list') as unknown[]).length, 2);
		assert.deepStrictEqual(await call('status'), { ok: true, active: true, running: false, busy: true, engineId: current.engineId, resource: current.resource.toString(), label: current.label, current: true });
		assert.strictEqual((await call('status', 'codex') as { active: boolean }).active, false);
		assert.strictEqual((await call('context', uri, '2', '3') as { uri: string }).uri, uri);
		await call('context', '7', '4');
		await call('history', 'claude');
		await assert.rejects(call('context', 'claude', '101'), /Expected/);
		await assert.rejects(call('send', 'aexus-codex:/unknown', 'text'), /secretary list/);
		assert.deepStrictEqual(await call('send', uri, 'help', '--wait'), { uri, status: 'completed', reply: 'ok' });
		await call('rename', uri, 'Updated');
		await call('stop');
		assert.deepStrictEqual(events, [[uri, 2, 3], [current.resource.toString(), 7, 4], [current.resource.toString(), 10, 0],
			['send', archived.resource, 'help'], ['rename', archived, 'Updated'], ['cancel', current.resource], ['stop', current]]);
	});

	test('secretary actions open without focusing the pane or input and distinguish messages from engines', async () => {
		const inst = workbenchInstantiationService(undefined, store);
		const entry = { engineId: 'aexus-pi', resource: URI.parse('aexus-pi:/one'), label: 'Test', projectUri: URI.file('/qa'), current: true };
		const entries = [entry];
		const opens: unknown[] = [];
		const messages: string[] = [];
		inst.stub(IViewDescriptorService, { getViewLocationById: () => ViewContainerLocation.AuxiliaryBar, onDidChangeLocation: Event.None });
		inst.stub(IChatService, { onDidSubmitRequest: Event.None });
		inst.stub(IChatService, 'acquireOrLoadSession', async () => ({ object: { requestInProgress: { get: () => false } }, dispose() { } }));
		inst.stub(IAdeSessionsService, {
			onDidChangeEngines: Event.None, onDidChangeSessions: Event.None,
			getEngineName: (id: string) => id,
			secretaries: async () => entries,
			secretary: async (...args: unknown[]) => { opens.push(args); return entry; },
		});
		const pane = store.add(inst.createInstance(AdeActiveSessionsViewPane, { id: ADE_ACTIVE_SESSIONS_VIEW_ID, title: 'Sessions' }));
		let focuses = 0;
		const div = () => document.createElement('div');
		Object.assign(pane, {
			secretaryButton: div(), sessionsButton: div(), chatHeader: div(), chatHost: div(), chatArea: div(), listArea: div(),
			chat: { getInput: () => '', isEmpty: () => false, setModel() { }, setVisible() { }, focusInput() { focuses++; } }
		});
		inst.stub(IViewsService, {}, 'openView', async (id: string, focus: boolean) => {
			assert.strictEqual(id, ADE_ACTIVE_SESSIONS_VIEW_ID);
			assert.strictEqual(focus, false);
			return pane;
		});
		inst.stub(IChatService, 'sendRequest', async (_uri: URI, text: string) => {
			messages.push(text);
			return { kind: 'sent', data: { responseCreatedPromise: Promise.resolve({ response: { toString: () => 'done' } }), responseCompletePromise: Promise.resolve() } };
		});
		const { handler } = CommandsRegistry.getCommand('aexus.ade.control')!;
		const call = async (...args: string[]) => inst.invokeFunction(handler, ['secretary', ...args]);
		await Promise.all([call('send', 'codex', '--wait'), call('send', 'claude', 'request')]);
		await call('ask', 'aexus-pi', 'question');
		await call('resume', entry.resource.toString());
		entries.length = 0;
		inst.get(IStorageService).remove('aexus.ade.secretary.engine', StorageScope.PROFILE);
		await call('open');
		inst.get(IStorageService).store('aexus.ade.secretary.engine', 'aexus-kilo', StorageScope.PROFILE, StorageTarget.USER);
		await call('new');
		assert.deepStrictEqual(messages, ['codex', 'request', 'question']);
		assert.strictEqual(focuses, 0);
		assert.deepStrictEqual(opens, [
			['aexus-pi', false, undefined], ['aexus-claude', false, undefined], ['aexus-pi', false, undefined],
			['aexus-pi', false, entry.resource.toString()], ['aexus-codex', false, undefined], ['aexus-kilo', true, undefined],
		]);
		await pane.openSecretary(entry.engineId);
		assert.strictEqual(focuses, 1);
	});

	test('routes bounded history and queued messages by full URI even when local and SSH native IDs collide', async () => {
		const inst = workbenchInstantiationService(undefined, store);
		const projects = inst.get(IAdeProjectsService);
		const local = projects.registerProject(URI.file('/qa/local')).uri;
		const remote = projects.registerProject(URI.parse('aexus-ssh://dev/qa/remote')).uri;
		const entries = [local, remote].map((projectUri, index) => ({
			projectUri, resource: URI.parse('aexus-codex:/target-' + index), label: 'Example', engineId: 'aexus-codex', nativeId: 'same',
		}));
		const [source, target] = entries.map(s => s.resource.toString());
		const refreshed: string[] = [];
		inst.stub(IAdeSessionsService, {
			catalog: async () => entries,
			fastScanHost: async (host: string) => { refreshed.push(host); return { ok: true, sessions: entries }; },
		});
		const { handler } = CommandsRegistry.getCommand('aexus.ade.control')!;
		const call = async (...args: string[]) => inst.invokeFunction(handler, ['session', ...args]);
		const history: unknown[][] = [];
		inst.stub(ICommandService, {}, 'executeCommand', async (cmd: string, uri: URI, ...page: number[]) => {
			history.push([cmd, uri.toString(), ...page]);
			return { messages: [] };
		});
		const sent: [string, string, ChatRequestQueueKind][] = [];
		inst.stub(IChatService, {}, 'acquireOrLoadSession', async () => ({ object: { requestInProgress: { get: () => true } }, dispose: () => { } }));
		inst.stub(IChatService, 'sendRequest', async (uri: URI, text: string, opts: { queue: ChatRequestQueueKind }) => {
			sent.push([uri.toString(), text, opts.queue]);
			return { kind: 'sent', data: { responseCreatedPromise: Promise.resolve({ response: { toString: () => 'ok' } }), responseCompletePromise: Promise.resolve() } };
		});
		await call('refresh', remote.toString());
		assert.deepStrictEqual(refreshed, ['dev']);
		await assert.rejects(call('send', 'same', 'no'), /Ambiguous/);
		await assert.rejects(call('parent', 'same'), /Ambiguous/);
		await assert.rejects(call('history', target, '-1'), /Expected/);
		await call('context', target);
		await call('history', source, '3', '5');
		assert.deepStrictEqual(history, [['aexus.agentEngines.history', target, 10, 0], ['aexus.agentEngines.history', source, 3, 5]]);
		await call('send', target, 'hello', '--wait');
		await call('share-id', source, target, 'handoff', '--wait');
		assert.deepStrictEqual(sent[0], [target, 'hello', ChatRequestQueueKind.Queued]);
		assert.strictEqual(sent[1][0], target);
		assert.strictEqual(JSON.parse(sent[1][1].split('\n')[1]).uri, source);
	});

	test('project view toggles strictly keep unimported history out of Explorer until explicitly imported', async () => {
		const inst = workbenchInstantiationService(undefined, store);
		const projects = inst.get(IAdeProjectsService);
		const alpha = projects.registerProject(URI.file('/qa/Alpha'), 'Alpha').uri;
		const beta = projects.registerProject(URI.file('/qa/Beta'), 'Beta').uri;
		const entries = [alpha, beta].map((projectUri, i) => ({
			projectUri, resource: URI.parse('aexus-codex:/' + i), label: 'Task', engineId: 'aexus-codex', running: false,
		}));
		inst.stub(IAdeSessionsService, { catalog: async () => entries });
		const { handler } = CommandsRegistry.getCommand('aexus.ade.control')!;
		const call = async (...args: string[]): Promise<unknown> => inst.invokeFunction(handler, args);
		await call('project', 'view', 'Alpha', 'sessions');
		assert.deepStrictEqual(await call('session', 'tree'), []);
		await call('session', 'import', entries[0].resource.toString());
		const rows = await call('session', 'tree') as { uri: string }[];
		assert.deepStrictEqual(rows.map(row => row.uri), [entries[0].resource.toString()]);
		await call('project', 'view', 'Alpha', 'files');
		await call('project', 'view', 'Alpha', 'sessions');
		await call('session', 'remove', entries[0].resource.toString());
		assert.deepStrictEqual(await call('session', 'tree'), []);
		assert.strictEqual((await call('session', 'list') as unknown[]).length, 2);
	});

	test('remove validates the whole batch, deduplicates overlapping subtrees and preserves positions', async () => {
		const inst = workbenchInstantiationService(undefined, store);
		const storage = inst.get(IStorageService);
		const projectUri = inst.get(IAdeProjectsService).registerProject(URI.file('/qa/Alpha')).uri;
		const entries = ['root', 'child', 'leaf', 'sibling', 'history'].map(nativeId => ({
			resource: URI.parse('aexus-pi:/' + nativeId), nativeId, engineId: 'aexus-pi', label: nativeId, projectUri,
		}));
		const [root, child, leaf, sibling] = entries.map(s => s.resource.toString());
		inst.stub(IAdeSessionsService, { catalog: async () => entries });
		const { handler } = CommandsRegistry.getCommand('aexus.ade.control')!;
		const call = async (...args: string[]): Promise<unknown> => inst.invokeFunction(handler, ['session', ...args]);
		const uris = async (...args: string[]) => (await call(...args) as { uri: string }[]).map(row => row.uri);
		await call('nest', child, root);
		await call('nest', leaf, child);
		await call('nest', sibling, root);
		await call('collapse', child);
		const before = await call('tree');
		const positions = storage.get(ADE_SESSION_TREE_KEY, StorageScope.PROFILE);
		await assert.rejects(call('remove', '--subtree'), /Missing/);
		await assert.rejects(call('remove', child, 'missing'), /Unknown/);
		assert.deepStrictEqual(await call('tree'), before);
		assert.deepStrictEqual(await uris('remove', child, sibling, 'child'), [child, sibling]);
		assert.deepStrictEqual(new Set(await uris('tree')), new Set([root, leaf]));
		await call('import', sibling);
		await call('import', child);
		assert.deepStrictEqual(await call('tree'), before);
		assert.deepStrictEqual(await uris('remove', child, '--subtree', leaf, sibling), [child, leaf, sibling]);
		assert.deepStrictEqual(await uris('tree'), [root]);
		assert.deepStrictEqual(await uris('remove', '--subtree', root), [root]);
		assert.deepStrictEqual(await call('tree'), []);
		for (const id of [root, child, leaf, sibling]) { await call('import', id); }
		assert.deepStrictEqual(await call('tree'), before);
		assert.deepStrictEqual(await uris('remove', root, '--subtree'), [root, child, leaf, sibling]);
		assert.strictEqual(storage.get(ADE_SESSION_TREE_KEY, StorageScope.PROFILE), positions);
		assert.deepStrictEqual(await uris('list'), entries.map(s => s.resource.toString()));
	});

	test('organizes visual descendants without opening, changing or messaging engine sessions', async () => {
		const inst = workbenchInstantiationService(undefined, store);
		const projects = inst.get(IAdeProjectsService);
		const alpha = projects.registerProject(URI.file('/qa/Alpha'), 'Alpha').uri;
		const beta = projects.registerProject(URI.file('/qa/Beta'), 'Beta').uri;
		const sessions = ['aexus-codex:/1', 'aexus-claude:/1', 'aexus-pi:/3', 'aexus-codex:/4', 'aexus-pi:/5'].map((id, i) =>
			Object.freeze({ resource: URI.parse(id), nativeId: 'id' + i, engineId: URI.parse(id).scheme, label: 'Task ' + i, projectUri: i === 4 ? beta : alpha, running: i === 1 }));
		const [root, child, leaf, sibling, foreign] = sessions.map(s => s.resource.toString());
		let runtimeCalls = 0;
		const unexpected = (): never => { runtimeCalls++; throw Error('Unexpected runtime call'); };
		inst.stub(IAdeSessionsService, {
			catalog: async () => sessions.slice(), create: unexpected, attach: unexpected, rename: unexpected,
			secretaries: async () => [{ ...sessions[0], resource: URI.parse('aexus-pi:/secretary'), nativeId: 'sec', secretary: true, current: true }],
			delete: unexpected, stop: unexpected, getHistory: unexpected, secretary: unexpected,
		});
		inst.stub(IChatService, { acquireOrLoadSession: unexpected, sendRequest: unexpected, cancelCurrentRequestForSession: unexpected });
		inst.stub(ICommandService, { executeCommand: unexpected });
		inst.stub(IViewsService, { openView: unexpected });
		const { handler } = CommandsRegistry.getCommand('aexus.ade.control')!;
		const call = async (...args: string[]): Promise<unknown> => inst.invokeFunction(handler, ['session', ...args]);
		type Row = { uri: string; visualParent: string | null; depth: number; collapsed: boolean };
		const tree = async (...args: string[]) => await call('tree', ...args) as Row[];

		assert.deepStrictEqual(await tree(), []);
		assert.strictEqual((await call('list') as Row[]).length, sessions.length);
		assert.deepStrictEqual((await call('importable', 'Beta') as Row[]).map(r => r.uri), [foreign]);
		await call('nest', 'id1', 'id0');
		assert.ok(inst.get(IProjectNavigationService).showsSessions(alpha));
		await call('nest', leaf, child);
		await call('nest', sibling, root);
		await call('move', 'id3', 'id1', 'before');
		await call('collapse', 'id0');
		assert.deepStrictEqual((await tree('Alpha')).map(r => [r.uri, r.visualParent, r.depth]), [
			[root, null, 0], [sibling, root, 1], [child, root, 1], [leaf, child, 2],
		]);
		assert.deepStrictEqual((await tree('--nested')).map(r => r.uri), [root, sibling, child, leaf]);
		assert.deepStrictEqual((await call('children', root) as Row[]).map(r => r.uri), [sibling, child]);
		assert.deepStrictEqual((await call('children', 'id0', '--all') as Row[]).map(r => [r.uri, r.depth]), [[sibling, 1], [child, 1], [leaf, 2]]);
		assert.deepStrictEqual((await call('children', child, '--all') as Row[]).map(r => r.depth), [1]);
		type Parent = Row & { hasParent: boolean; parent: Row | null; ancestors?: Row[] };
		const direct = await call('parent', leaf) as Parent;
		assert.strictEqual(direct.hasParent, true);
		assert.strictEqual(direct.parent?.uri, child);
		assert.strictEqual(direct.ancestors, undefined);
		assert.deepStrictEqual((await call('parent', 'id2', '--all') as Parent).ancestors?.map(r => r.uri), [child, root]);
		for (const id of [root, foreign, 'sec', 'aexus-pi:/secretary']) {
			const row = await call('parent', id, '--all') as Parent;
			assert.deepStrictEqual([row.hasParent, row.parent, row.visualParent, row.ancestors], [false, null, null, []]);
			if (id !== root) { assert.deepStrictEqual(await call('children', id, '--all'), []); }
		}
		await assert.rejects(call('children', 'unknown'), /Unknown session/);
		const snapshot = await tree();
		assert.strictEqual(snapshot.length, sessions.length - 1);
		assert.strictEqual(snapshot.find(r => r.uri === root)?.collapsed, true);
		assert.ok(!snapshot.some(r => r.uri === foreign));
		for (const [source, target] of [[root, leaf], [root, root], [child, foreign], [leaf, 'aexus-codex:/missing']]) {
			await assert.rejects(call('nest', source, target));
		}
		assert.deepStrictEqual(await tree(), snapshot);

		assert.strictEqual((await call('remove', child) as Row).uri, child);
		assert.strictEqual((await tree()).find(r => r.uri === leaf)?.visualParent, null);
		assert.deepStrictEqual((await call('importable', 'Alpha') as Row[]).map(r => r.uri), [child]);
		assert.strictEqual((await call('list') as Row[]).length, sessions.length);
		await assert.rejects(call('import', child, 'Beta'), /different project/);
		await call('import', child, 'Alpha');
		await call('import', child);
		assert.deepStrictEqual(await tree(), snapshot);

		await call('expand', 'id0');
		await call('move', sibling, child, 'after');
		assert.deepStrictEqual((await tree('Alpha')).map(r => r.uri), [root, child, leaf, sibling]);
		await call('unnest', 'id1');
		const final = await tree('Alpha');
		assert.strictEqual(final.find(r => r.uri === root)?.collapsed, false);
		assert.strictEqual(final.find(r => r.uri === child)?.visualParent, null);
		assert.strictEqual(final.find(r => r.uri === leaf)?.visualParent, child);
		sessions.reverse();
		sessions.splice(sessions.findIndex(s => s.resource.toString() === child), 1);
		const remaining = await tree('Alpha');
		assert.strictEqual(remaining.find(r => r.uri === leaf)?.visualParent, null);
		assert.strictEqual(remaining.find(r => r.uri === sibling)?.visualParent, root);
		assert.strictEqual(runtimeCalls, 0);
	});

	test('session open requires an editor for the requested session even when the native handler reports success', async () => {
		const inst = workbenchInstantiationService(undefined, store);
		const projectUri = inst.get(IAdeProjectsService).registerProject(URI.file('/qa/Alpha')).uri;
		const entry = { resource: URI.parse('aexus-codex:/one'), engineId: 'aexus-codex', label: 'One', projectUri };
		const editors: EditorInput[] = [{ resource: codexEditorResource('other') } as EditorInput];
		inst.stub(IEditorService, { editors, activeEditor: editors[0] });
		inst.stub(IAdeSessionsService, { catalog: async () => [entry], openNativeEditor: async () => true });
		const { handler } = CommandsRegistry.getCommand('aexus.ade.control')!;
		const open = async (): Promise<unknown> => inst.invokeFunction(handler, ['session', 'open', entry.resource.toString()]);
		await assert.rejects(open(), /No editor opened for session aexus-codex:\/one/);
		editors.push({ resource: codexEditorResource('one') } as EditorInput);
		assert.strictEqual((await open() as { uri: string }).uri, entry.resource.toString());

		editors.length = 0;
		inst.stub(IAgentHostEnablementService, {});
		inst.stub(IChatService, { getSession: () => undefined, getSessionTitle: () => undefined });
		inst.stub(IChatSessionsService, {});
		inst.stub(IAdeSessionsService, 'openNativeEditor', async () => false);
		inst.stub(IEditorService, 'openEditor', async (input: ChatEditorInput) => { editors.push(store.add(input)); });
		await open();
		assert.ok(editors[0] instanceof ChatEditorInput);
		assert.strictEqual(editors[0].sessionResource?.toString(), entry.resource.toString());
	});

	test('only CLI attach opts into project binding and subagents', async () => {
		const inst = workbenchInstantiationService(undefined, store);
		const projectUri = inst.get(IAdeProjectsService).registerProject(URI.file('/qa/Alpha'), 'Alpha').uri;
		const entry = { resource: URI.parse('aexus-pi:/child'), engineId: 'aexus-pi', label: 'Child', projectUri };
		const parentResource = URI.parse('aexus-pi:/parent');
		let result: IAdeEngineSession = { ...entry, projectUri: URI.file('/qa/Other') };
		const calls: unknown[][] = [];
		inst.stub(IChatSessionsService, {});
		inst.stub(ICommandService, {}, 'executeCommand', async (...args: unknown[]) => {
			calls.push(args.map(arg => URI.isUri(arg) ? arg.toString() : arg));
			return result;
		});
		const service = store.add(inst.createInstance(AdeSessionsService));
		const args = ['aexus.agentEngines.attach', 'aexus-pi', 'child', projectUri.toString()];
		await assert.rejects(service.attach('pi', 'child', projectUri), /Could not attach/);
		result = { ...entry, parentResource };
		await assert.rejects(service.attach('pi', 'child', projectUri), /Could not attach/);
		assert.deepStrictEqual(calls, [args, args]);
		inst.stub(IAdeSessionsService, { catalog: async () => [], attach: service.attach.bind(service) });
		const { handler } = CommandsRegistry.getCommand('aexus.ade.control')!;
		const row: unknown = await inst.invokeFunction(handler, ['session', 'attach', 'Alpha', 'pi', 'child']);
		assert.strictEqual((row as { parentUri: string }).parentUri, parentResource.toString());
		assert.deepStrictEqual(calls[2], [...args, { bindProject: true, includeSubagents: true }]);
		assert.ok(inst.get(IProjectNavigationService).showsSessions(projectUri));
	});

	test('concurrent attaches keep both children when the first waits for folder expansion', async () => {
		const inst = workbenchInstantiationService(undefined, store);
		const folder = { uri: URI.file('/qa/Alpha'), name: 'Alpha', collapsed: true };
		const entries = ['root', 'first', 'second'].map(nativeId => ({
			resource: URI.parse('aexus-pi:/' + nativeId), engineId: 'aexus-pi', nativeId, label: nativeId, projectUri: folder.uri,
		}));
		const [root, first, second] = entries.map(e => e.resource.toString());
		const { handler } = CommandsRegistry.getCommand('aexus.ade.control')!;
		const call = async (...args: string[]): Promise<unknown> => inst.invokeFunction(handler, ['session', ...args]);
		const attach = (id: string) => call('attach', folder.name, 'pi', id, root);
		inst.stub(IAdeSessionsService, {
			catalog: async () => entries,
			attach: async (_engine, id) => entries.find(e => e.nativeId === id)!,
		});
		inst.stub(IAdeProjectsService, {
			projects: [folder],
			setFolderCollapsed: async () => {
				folder.collapsed = false;
				await attach('second');
			},
		});
		await attach('first');
		const children = await call('children', root) as { uri: string }[];
		assert.deepStrictEqual(children.map(child => child.uri), [second, first]);
	});

	test('attach validates the parent before mutation and delete promotes only direct children after success', async () => {
		const inst = workbenchInstantiationService(undefined, store);
		const projectUri = inst.get(IAdeProjectsService).registerProject(URI.file('/qa/Alpha'), 'Alpha').uri;
		const entries = ['root', 'child', 'leaf', 'other'].map(nativeId => ({
			resource: URI.parse('aexus-pi:/' + nativeId), engineId: 'aexus-pi', nativeId, label: nativeId,
			projectUri: nativeId === 'other' ? URI.file('/qa/Other') : projectUri,
		}));
		const [root, child, leaf, other] = entries.map(e => e.resource.toString());
		const storage = inst.get(IStorageService);
		const selection = new AdeSessionSelection(storage);
		let calls = 0;
		let allowDelete = false;
		inst.stub(IAdeSessionsService, {
			catalog: async () => entries,
			attach: async (_engine, id) => { calls++; return entries.find(e => e.nativeId === id)!; },
			delete: async () => { if (!allowDelete) { throw Error('busy'); } },
		});
		const { handler } = CommandsRegistry.getCommand('aexus.ade.control')!;
		const call = async (...args: string[]): Promise<unknown> => inst.invokeFunction(handler, ['session', ...args]);
		const attach = (id: string, parent: string) => call('attach', 'Alpha', 'pi', id, parent);
		await assert.rejects(attach('child', 'missing'), /Unknown/);
		await assert.rejects(attach('child', other), /different project/);
		assert.strictEqual(calls, 0);
		await assert.rejects(attach('other', root), /different project/);
		assert.strictEqual(storage.get(ADE_SESSION_TREE_KEY, StorageScope.PROFILE), undefined);
		assert.deepStrictEqual(selection.filter(entries), []);
		const row = await attach('child', root) as { uri: string; visualParent: string };
		assert.deepStrictEqual([row.uri, row.visualParent], [child, root]);
		await attach('leaf', 'child');
		await call('collapse', root);
		const before = storage.get(ADE_SESSION_TREE_KEY, StorageScope.PROFILE);
		await assert.rejects(attach('root', leaf), /subtree/);
		await assert.rejects(call('delete', child), /--yes/);
		await assert.rejects(call('delete', child, '--yes'), /busy/);
		assert.strictEqual(storage.get(ADE_SESSION_TREE_KEY, StorageScope.PROFILE), before);
		assert.strictEqual(selection.has(entries[1].resource), true);
		allowDelete = true;
		assert.strictEqual(await call('delete', 'child', '--yes'), child);
		assert.strictEqual(selection.has(entries[1].resource), false);
		const snapshot = storage.get(ADE_SESSION_TREE_KEY, StorageScope.PROFILE)!;
		const { positions } = JSON.parse(snapshot);
		assert.strictEqual(positions[child], undefined);
		assert.strictEqual(positions[leaf].parent, root);
		assert.strictEqual(positions[root].collapsed, false);
		AdeSessionTree.purgeDeleted(child, storage);
		assert.strictEqual(storage.get(ADE_SESSION_TREE_KEY, StorageScope.PROFILE), snapshot);
	});

	test('service deletion works without an Explorer and prunes references to an implicit root', async () => {
		const inst = workbenchInstantiationService(undefined, store);
		const storage = inst.get(IStorageService);
		const entries = ['root', 'child', 'leaf'].map(label => ({
			label, resource: URI.parse('aexus-pi:/' + label), engineId: 'aexus-pi', projectUri: URI.file('/qa/Alpha'),
		}));
		const [root, child, leaf] = entries.map(e => e.resource.toString());
		const selection = new AdeSessionSelection(storage);
		selection.add(entries);
		const tree = () => new AdeSessionTree(entries, storage, inst.get(IUriIdentityService));
		tree().move(child, root, 'inside');
		tree().move(leaf, child, 'inside');
		inst.stub(IChatSessionsService, {});
		let deleted = false;
		inst.stub(ICommandService, {}, 'executeCommand', async () => deleted);
		const service = store.add(inst.createInstance(AdeSessionsService));
		await assert.rejects(service.delete(entries[0]));
		assert.strictEqual(tree().get(child).parent?.key, root);
		deleted = true;
		await service.delete(entries[0]);
		assert.strictEqual(selection.has(entries[0].resource), false);
		assert.strictEqual(tree().get(child).parent, undefined);
		assert.strictEqual(tree().get(leaf).parent?.key, child);
		await service.delete(entries[1]);
		assert.ok(!storage.get(ADE_SESSION_TREE_KEY, StorageScope.PROFILE)!.includes(child));
	});

	test('corrupt cycles cannot hide nodes or produce a self-parent on deletion', () => {
		const inst = workbenchInstantiationService(undefined, store);
		const storage = inst.get(IStorageService);
		const entries = ['a', 'b', 'c'].map(label => ({
			label, resource: URI.parse('aexus-pi:/' + label), engineId: 'aexus-pi', projectUri: URI.file('/qa/Alpha'),
		}));
		const [a, b, c] = entries.map(e => e.resource.toString());
		storage.store(ADE_SESSION_TREE_KEY, { revision: 1, positions: { [a]: { parent: b }, [b]: { parent: a }, [c]: { parent: c } } }, StorageScope.PROFILE, StorageTarget.MACHINE);
		const tree = new AdeSessionTree(entries, storage, inst.get(IUriIdentityService));
		assert.deepStrictEqual(tree.rows().map(r => r.node.key).sort(), [a, b, c]);
		AdeSessionTree.purgeDeleted(a, storage);
		const { positions } = JSON.parse(storage.get(ADE_SESSION_TREE_KEY, StorageScope.PROFILE)!);
		assert.strictEqual(positions[a], undefined);
		assert.strictEqual(positions[b].parent, undefined);
	});

	test('migrates manually named and nested sessions once, without adopting every ranked sibling', () => {
		const inst = workbenchInstantiationService(undefined, store);
		const storage = inst.get(IStorageService);
		const catalog = ['parent', 'child', 'named', 'history'].map(label => ({
			resource: URI.parse('aexus-pi:/' + label), engineId: 'aexus-pi', label, projectUri: URI.file('/qa/Old'), customLabel: label === 'named',
		}));
		const [parent, child, , history] = catalog.map(s => s.resource.toString());
		storage.store(ADE_SESSION_TREE_KEY, { revision: 1, positions: { [child]: { parent }, [history]: { order: 1 } } }, StorageScope.PROFILE, StorageTarget.MACHINE);
		const selection = new AdeSessionSelection(storage);
		assert.deepStrictEqual(selection.filter([]), []);
		assert.deepStrictEqual(selection.filter(catalog), catalog.slice(0, 3));
		let changed = 0;
		store.add(selection.onDidChange(() => changed++));
		const other = new AdeSessionSelection(storage);
		other.remove(catalog[2].resource);
		other.remove(catalog[0].resource);
		assert.strictEqual(changed, 2);
		assert.deepStrictEqual(selection.filter(catalog), [catalog[1]]);
		assert.deepStrictEqual(selection.filter(catalog, false), [catalog[0], catalog[2], catalog[3]]);
		other.add([catalog[0], catalog[2]]);
		assert.strictEqual(selection.has(catalog[2].resource), true);
		assert.deepStrictEqual(selection.filter(catalog), catalog.slice(0, 3));
	});

	test('create, attach and import populate the sidebar while newly scanned history remains opt-in', async () => {
		const inst = workbenchInstantiationService(undefined, store);
		const projects = inst.get(IAdeProjectsService);
		const projectUri = projects.registerProject(URI.file('/qa/Alpha'), 'Alpha').uri;
		const entries = ['new', 'attached', 'scanned', 'elsewhere'].map(label => ({
			resource: URI.parse('aexus-pi:/' + label), engineId: 'aexus-pi', label, projectUri: label === 'elsewhere' ? URI.file('/qa/Other') : projectUri,
		}));
		const catalog = [entries[3]];
		inst.stub(IAdeSessionsService, {
			catalog: async () => catalog.slice(),
			create: async () => { catalog.push(entries[0]); return entries[0]; },
			attach: async () => { catalog.push(entries[1]); return entries[1]; },
			fastLocalScan: async () => { catalog.push(entries[2]); return []; },
			delete: async () => { throw new Error('Deletion failed'); },
		});
		const { handler } = CommandsRegistry.getCommand('aexus.ade.control')!;
		const call = async (...args: string[]): Promise<unknown> => inst.invokeFunction(handler, ['session', ...args]);
		const tree = async () => (await call('tree') as { title: string }[]).map(row => row.title);
		await call('create', 'Alpha', 'pi');
		const attached = await call('attach', 'Alpha', 'pi', 'attached') as { uri: string };
		assert.strictEqual(attached.uri, entries[1].resource.toString());
		assert.ok(!Object.hasOwn(attached, 'visualParent'));
		await call('refresh', 'Alpha');
		assert.deepStrictEqual(await tree(), ['new', 'attached']);
		await call('import', entries[3].resource.toString());
		assert.ok(inst.get(IProjectNavigationService).showsSessions(entries[3].projectUri));
		assert.ok(projects.projects.some(p => p.uri.toString() === entries[3].projectUri.toString()));
		await assert.rejects(call('delete', entries[1].resource.toString(), '--yes'), /Deletion failed/);
		assert.deepStrictEqual((await tree()).sort(), ['attached', 'elsewhere', 'new']);
		projects.unregisterProject(entries[3].projectUri);
		assert.deepStrictEqual(await tree(), ['new', 'attached']);
		assert.strictEqual((await call('list') as unknown[]).length, entries.length);
	});

	test('create-child uses a normal session with only an engine and folder, and no first message', async () => {
		const inst = workbenchInstantiationService(undefined, store);
		const projectUri = inst.get(IAdeProjectsService).registerProject(URI.file('/qa/Source')).uri;
		const parent = { resource: URI.parse('aexus-codex:/p'), engineId: 'aexus-codex', label: 'Source', projectUri };
		const child = { resource: URI.parse('aexus-pi:/c'), engineId: 'aexus-pi', label: 'Child', projectUri };
		const catalog = [parent];
		const calls: unknown[][] = [];
		inst.stub(IAdeSessionsService, {
			catalog: async () => [...catalog],
			create: async (...args: [string, URI]) => { calls.push(args); catalog.push(child); return child; },
		});
		inst.stub(IChatService, { sendRequest: () => { throw Error('Unexpected message'); } });
		inst.stub(IViewsService, {});
		const { handler } = CommandsRegistry.getCommand('aexus.ade.control')!;
		const call = async (...args: string[]): Promise<unknown> => inst.invokeFunction(handler, ['session', 'create-child', ...args]);
		await assert.rejects(async () => call('aexus-pi:/missing', 'pi'));
		const row = await call(parent.resource.toString(), 'pi') as { uri: string; visualParent: string };
		assert.deepStrictEqual(calls, [['pi', projectUri]]);
		assert.strictEqual(row.uri, child.resource.toString());
		assert.strictEqual(row.visualParent, parent.resource.toString());
	});

	test('project CLI lists true left-sidebar order, supports pin/unpin/top/bottom/move/reorder, and disambiguates status', async () => {
		const inst = workbenchInstantiationService(undefined, store);
		const folders = ['Alpha', 'Beta', 'Gamma', 'Delta'].map(name => toWorkspaceFolder(URI.file('/work/' + name)));
		inst.stub(IWorkspaceContextService, {
			getWorkspace: () => new Workspace('proj-cli', folders),
			onDidChangeWorkspaceFolders: Event.None,
		});
		const navigation = store.add(inst.createInstance(ProjectNavigationService));
		inst.stub(IProjectNavigationService, navigation);
		const projects = store.add(inst.createInstance(AdeProjectsService));
		inst.stub(IAdeProjectsService, projects);
		inst.stub(IAdeSessionsService, { catalog: async () => [] });
		inst.stub(IChatService, { sendRequest: () => { throw Error('Unexpected message'); } });
		inst.stub(IViewsService, { getActiveViewWithId: () => null });

		const { handler } = CommandsRegistry.getCommand('aexus.ade.control')!;
		const run = async (...args: string[]): Promise<any> => inst.invokeFunction(handler, args);

		// Simulate user dragging Delta above Alpha in the left sidebar directly: project list MUST reflect it immediately.
		navigation.moveProjects([folders[3].uri], folders[0].uri, false);
		const initialList = await run('project', 'list');
		assert.deepStrictEqual(initialList.map((p: any) => [p.position, p.name, p.pinned]), [
			[1, 'Delta', false],
			[2, 'Alpha', false],
			[3, 'Beta', false],
			[4, 'Gamma', false],
		]);

		// Pin Gamma -> moves to position 1 as pinned.
		const afterPin = await run('project', 'pin', 'Gamma');
		assert.deepStrictEqual(afterPin.projects.map((p: any) => [p.position, p.name, p.pinned]), [
			[1, 'Gamma', true],
			[2, 'Delta', false],
			[3, 'Alpha', false],
			[4, 'Beta', false],
		]);

		// Move unpinned Beta to top -> lands at #2 (below pinned Gamma) with a clear explanatory note.
		const afterTopUnpinned = await run('project', 'top', 'Beta');
		assert.strictEqual(afterTopUnpinned.position, 2);
		assert.ok(typeof afterTopUnpinned.note === 'string' && afterTopUnpinned.note.includes('pinned'));
		assert.deepStrictEqual(afterTopUnpinned.projects.map((p: any) => p.name), ['Gamma', 'Beta', 'Delta', 'Alpha']);

		// Move Alpha to top with --pin -> pins and lands at #1!
		const afterTopPin = await run('project', 'top', 'Alpha', '--pin');
		assert.strictEqual(afterTopPin.position, 1);
		assert.strictEqual(afterTopPin.pinned, true);
		assert.deepStrictEqual(afterTopPin.projects.map((p: any) => [p.name, p.pinned]), [
			['Alpha', true],
			['Gamma', true],
			['Beta', false],
			['Delta', false],
		]);

		// Move Beta after Delta.
		const afterMoveAfter = await run('project', 'move', 'Beta', 'Delta', 'after');
		assert.deepStrictEqual(afterMoveAfter.projects.map((p: any) => p.name), ['Alpha', 'Gamma', 'Delta', 'Beta']);

		// Reorder in one shot.
		const afterReorder = await run('project', 'reorder', 'Gamma', 'Alpha', 'Beta', 'Delta');
		assert.deepStrictEqual(afterReorder.projects.map((p: any) => p.name), ['Gamma', 'Alpha', 'Beta', 'Delta']);

		// Status includes disambiguated layout + pinnedProjects.
		const st = await run('status');
		assert.deepStrictEqual(st.pinnedProjects.map((p: any) => p.name), ['Gamma', 'Alpha']);
		assert.ok(st.layout?.leftSidebar && st.layout?.centerArea && st.layout?.rightSidebar);

		// Unpin Alpha.
		const afterUnpin = await run('project', 'unpin', 'Alpha');
		assert.deepStrictEqual(afterUnpin.projects.map((p: any) => [p.name, p.pinned]), [
			['Gamma', true],
			['Alpha', false],
			['Beta', false],
			['Delta', false],
		]);
	});
});
