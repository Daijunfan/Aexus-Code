import assert from 'assert';
import { VSBuffer } from '../../../../../base/common/buffer.js';
import { URI } from '../../../../../base/common/uri.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { CommandsRegistry, ICommandService } from '../../../../../platform/commands/common/commands.js';
import { IFileService } from '../../../../../platform/files/common/files.js';
import { IStorageService, StorageScope, StorageTarget } from '../../../../../platform/storage/common/storage.js';
import { IViewsService } from '../../../../services/views/common/viewsService.js';
import { workbenchInstantiationService } from '../../../../test/browser/workbenchTestServices.js';
import { ChatRequestQueueKind, IChatService } from '../../../chat/common/chatService/chatService.js';
import '../../browser/adeControl.js';
import { getProjectIcon, ProjectIcons } from '../../browser/adeProjectIcon.js';
import { ADE_SESSION_TREE_KEY, AdeSessionSelection } from '../../browser/adeSessionTree.js';
import { IAdeSessionsService } from '../../browser/adeSessionsService.js';
import { IAdeProjectsService } from '../../common/ade.js';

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

	test('project view toggles only its own Explorer catalog without importing history', async () => {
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
		const rows = await call('session', 'tree') as { uri: string }[];
		assert.deepStrictEqual(rows.map(row => row.uri), [entries[0].resource.toString()]);
		await call('project', 'view', 'Alpha', 'files');
		assert.deepStrictEqual(await call('session', 'tree'), []);
		await call('project', 'view', 'Alpha', 'sessions');
		await call('session', 'remove', entries[0].resource.toString());
		assert.deepStrictEqual(await call('session', 'tree'), []);
		assert.strictEqual((await call('session', 'list') as unknown[]).length, 2);
	});

	test('organizes visual descendants without opening, changing or messaging engine sessions', async () => {
		const inst = workbenchInstantiationService(undefined, store);
		const projects = inst.get(IAdeProjectsService);
		const alpha = projects.registerProject(URI.file('/qa/Alpha'), 'Alpha').uri;
		const beta = projects.registerProject(URI.file('/qa/Beta'), 'Beta').uri;
		const sessions = ['aexus-codex:/1', 'aexus-claude:/1', 'aexus-pi:/3', 'aexus-codex:/4', 'aexus-pi:/5'].map((id, i) =>
			Object.freeze({ resource: URI.parse(id), engineId: URI.parse(id).scheme, label: 'Task ' + i, projectUri: i === 4 ? beta : alpha, running: i === 1 }));
		const [root, child, leaf, sibling, foreign] = sessions.map(s => s.resource.toString());
		let runtimeCalls = 0;
		const unexpected = (): never => { runtimeCalls++; throw Error('Unexpected runtime call'); };
		inst.stub(IAdeSessionsService, {
			catalog: async () => sessions.slice(), create: unexpected, attach: unexpected, rename: unexpected,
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
		await call('nest', child, root);
		await call('nest', leaf, child);
		await call('nest', sibling, root);
		await call('move', sibling, child, 'before');
		await call('collapse', root);
		assert.deepStrictEqual((await tree('Alpha')).map(r => [r.uri, r.visualParent, r.depth]), [
			[root, null, 0], [sibling, root, 1], [child, root, 1], [leaf, child, 2],
		]);
		assert.deepStrictEqual((await tree('--nested')).map(r => r.uri), [root, sibling, child, leaf]);
		assert.deepStrictEqual((await call('children', root) as Row[]).map(r => r.uri), [sibling, child]);
		const snapshot = await tree();
		assert.strictEqual(snapshot.length, sessions.length - 1);
		assert.strictEqual(snapshot.find(r => r.uri === root)?.collapsed, true);
		assert.ok(!snapshot.some(r => r.uri === foreign));
		for (const [source, target] of [[root, leaf], [root, root], [child, foreign], [leaf, 'aexus-codex:/missing']]) {
			await assert.rejects(call('nest', source, target));
		}
		assert.deepStrictEqual(await tree(), snapshot);

		await call('remove', child);
		assert.strictEqual((await tree()).find(r => r.uri === leaf)?.visualParent, null);
		assert.deepStrictEqual((await call('importable', 'Alpha') as Row[]).map(r => r.uri), [child]);
		assert.strictEqual((await call('list') as Row[]).length, sessions.length);
		await assert.rejects(call('import', child, 'Beta'), /different project/);
		await call('import', child, 'Alpha');
		await call('import', child);
		assert.deepStrictEqual(await tree(), snapshot);

		await call('expand', root);
		await call('move', sibling, child, 'after');
		assert.deepStrictEqual((await tree('Alpha')).map(r => r.uri), [root, child, leaf, sibling]);
		await call('unnest', child);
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
		await call('attach', 'Alpha', 'pi', 'attached');
		await call('refresh', 'Alpha');
		assert.deepStrictEqual(await tree(), ['new', 'attached']);
		await call('import', entries[3].resource.toString());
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
});
