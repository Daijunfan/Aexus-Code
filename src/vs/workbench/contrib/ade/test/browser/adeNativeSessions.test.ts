/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { Event } from '../../../../../base/common/event.js';
import { URI } from '../../../../../base/common/uri.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { IWorkspaceContextService, toWorkspaceFolder } from '../../../../../platform/workspace/common/workspace.js';
import { ADE_REGISTERED_ENGINES } from '../../../../../platform/ade/common/adeModels.js';
import { ICommandService } from '../../../../../platform/commands/common/commands.js';
import { INotificationService } from '../../../../../platform/notification/common/notification.js';
import { IExtensionService } from '../../../../services/extensions/common/extensions.js';
import { IWorkspaceEditingService } from '../../../../services/workspaces/common/workspaceEditing.js';
import { workbenchInstantiationService } from '../../../../test/browser/workbenchTestServices.js';
import { isModeSpecificEditor } from '../../../workbenchMode/browser/workbenchMode.contribution.js';
import { IProjectNavigationService } from '../../../files/browser/projectNavigationService.js';
import { clearRemoteNativeUnsupportedForTest, codexEditorResource, markRemoteNativeUnsupported, nativeRemoteRequest, nativeSessionResource, openNativeEditor, openRemoteConversation } from '../../browser/adeNativeEditor.js';
import { piSessionMatches } from '../../browser/adePiEditor.js';
import { switchAgentProject } from '../../browser/adeProjectManagement.js';
import { AdeExtensionWebviewEditorInput, AdeExtensionWebviewEditorSerializer } from '../../browser/adeSessionEditor.js';
import { IAdeSessionsService, openAgentSessionInEditor, sessionKey } from '../../browser/adeSessionsService.js';
import { AdePageTab } from '../../browser/adePageTab.js';
import { EditorInput } from '../../../../common/editor/editorInput.js';
import { IEditorGroup, IEditorGroupsService } from '../../../../services/editor/common/editorGroupsService.js';
import { IEditorService } from '../../../../services/editor/common/editorService.js';
import { IAdeProjectsService } from '../../common/ade.js';

suite('Native session tabs', () => {
	const store = ensureNoDisposablesAreLeakedInTestSuite();

	test('Pi waits for a new draft and accepts history only for the requested file', () => {
		const state = { activeSessionId: 'a', displayedSession: { sessionFile: '/a.jsonl' } };
		assert.strictEqual(piSessionMatches(state, undefined, undefined), false);
		assert.strictEqual(piSessionMatches(state, undefined, 'a'), false);
		assert.strictEqual(piSessionMatches(state, undefined, 'b'), true);
		assert.strictEqual(piSessionMatches(state, undefined, null), true);
		assert.strictEqual(piSessionMatches(state, '/a.jsonl', undefined), true);
		assert.strictEqual(piSessionMatches(state, '/b.jsonl', 'b'), false);
		assert.strictEqual(piSessionMatches({ activeSessionId: 'a', displayedSession: { base: state.displayedSession } }, '/a.jsonl', 'a'), true);
	});

	test('all native engines hand off SSH sessions and drafts without replacing the original workspace', async () => {
		const inst = workbenchInstantiationService(undefined, store);
		const folder = URI.parse('aexus-ssh://host/home/test/multi%20root');
		const requests: URI[] = [];
		inst.stub(ICommandService, {}, 'executeCommand', async <T>(command: string, request: URI) => {
			assert.strictEqual(command, '_aexus.openRemoteTab');
			requests.push(URI.parse(request.toString()));
			return undefined as T;
		});
		inst.stub(IProjectNavigationService, { bindCodingAgentProject: () => assert.fail('must not bind a remote session locally') });
		for (const engine of ADE_REGISTERED_ENGINES) {
			const resource = URI.from({ scheme: 'aexus-' + engine, path: '/one' });
			assert.ok(await openNativeEditor(inst, engine, folder, { resource, nativeId: 'one' }));
			assert.ok(await openNativeEditor(inst, engine, folder));
			assert.ok(await openNativeEditor(inst, engine, folder, { resource, nativeId: 'placeholder', unmaterialized: true }));
			for (const fragment of ['one', '', '']) {
				const request = requests.shift()!;
				assert.strictEqual(request.authority, 'aexus+host');
				assert.strictEqual(request.path, folder.path);
				assert.strictEqual(request.query, engine);
				assert.strictEqual(request.fragment, fragment);
			}
			assert.strictEqual(await openNativeEditor(inst, engine, folder, { resource, secretary: true }), false);
		}
		assert.deepStrictEqual(requests, []);
		await assert.rejects(openRemoteConversation(inst, nativeRemoteRequest(folder, 'claude', 'one')), /remote project/);
	});

	test('switching a plugin to a project in the workspace only changes its binding and selection', async () => {
		const inst = workbenchInstantiationService(undefined, store);
		const folders = ['Atlas', 'Aurora'].map(name => toWorkspaceFolder(URI.file('/qa/' + name)));
		const selected: URI[] = [];
		const bound: string[] = [];
		inst.stub(IWorkspaceContextService, { getWorkspaceFolder: (uri: URI) => folders.find(f => f.uri.path === uri.path) ?? null });
		inst.stub(IAdeProjectsService, { selectProject: (uri: URI) => selected.push(uri) });
		inst.stub(IProjectNavigationService, {
			selectProject: (uri: URI) => selected.push(uri),
			bindCodingAgentProject: (id: string, target?: URI) => bound.push(id + '/' + target?.path),
		});
		const added: string[] = [];
		inst.stub(IWorkspaceEditingService, { addFolders: async entries => { added.push(...entries.map(e => e.uri.path)); } });
		const engine = 'google.google-antigravity';
		await inst.invokeFunction(switchAgentProject, engine, folders[1].uri);
		assert.deepStrictEqual(added, []);
		assert.deepStrictEqual(selected, [folders[1].uri, folders[1].uri]);
		assert.deepStrictEqual(bound, ['google.google-antigravity//qa/Aurora']);
		await inst.invokeFunction(switchAgentProject, engine, URI.file('/qa/Third'));
		assert.deepStrictEqual(added, ['/qa/Third']);
	});

	test('sessions within one plugin and folder remain distinct across workbench restore', () => {
		const inst = workbenchInstantiationService(undefined, store);
		inst.stub(IAdeSessionsService, { onDidChangeEngines: Event.None, getEngineName: () => 'Agent' });
		for (const agent of ['antigravity', 'pi', 'cline', 'kilo', 'dsh']) {
			const tab = (id: string) => store.add(inst.createInstance(AdeExtensionWebviewEditorInput, agent, agent + '.panel', agent, 'aexus-' + agent, {
				projectId: 'file:///qa/Atlas', session: 'aexus-' + agent + ':/' + id, label: 'Same title', nativeId: id,
			}));
			const first = tab('one');
			const second = tab('two');
			assert.ok(first.matches(tab('one')));
			assert.ok(!first.matches(second));
			assert.notStrictEqual(first.resource.toString(), second.resource.toString());
			const codec = new AdeExtensionWebviewEditorSerializer();
			const revived = store.add(codec.deserialize(inst, codec.serialize(second)!)!);
			assert.ok(second.matches(revived));
			assert.strictEqual(nativeSessionResource(revived)?.toString(), 'aexus-' + agent + ':/two');
			assert.strictEqual(revived.getName(), 'Same title');
		}
	});

	test('an Antigravity working-set round trip retains the same surface until the last tab closes', () => {
		const inst = workbenchInstantiationService(undefined, store);
		inst.stub(IAdeSessionsService, { onDidChangeEngines: Event.None, getEngineName: () => 'Agent' });
		const input = store.add(inst.createInstance(AdeExtensionWebviewEditorInput, 'antigravity', 'antigravity.panel', 'google.google-antigravity', 'aexus-antigravity', {
			projectId: 'file:///qa/Atlas', session: 'aexus-antigravity:/one', nativeId: 'one',
		}));
		const codec = new AdeExtensionWebviewEditorSerializer();
		const saved = codec.serialize(input)!;
		const inactive = store.add(input.retainForModeSwitch());
		const surface = input.surface;
		input.dispose();
		const revived = store.add(codec.deserialize(inst, saved)!);
		inactive.dispose();
		assert.ok(revived instanceof AdeExtensionWebviewEditorInput);
		assert.strictEqual(revived.surface, surface);
		revived.dispose();
		const reopened = store.add(codec.deserialize(inst, saved)!);
		assert.ok(reopened instanceof AdeExtensionWebviewEditorInput);
		assert.notStrictEqual(reopened.surface, surface);
	});

	test('switching modes preserves agent tabs while ordinary IDE files stay out of ADE', () => {
		for (const mode of ['ide', 'ade'] as const) {
			assert.strictEqual(isModeSpecificEditor({ resource: codexEditorResource('one') }, mode), false);
			assert.strictEqual(isModeSpecificEditor({ typeId: AdeExtensionWebviewEditorInput.ID }, mode), false);
		}
		assert.strictEqual(isModeSpecificEditor({ resource: URI.file('/qa/main.ts') }, 'ade'), true);
	});

	test('Codex uses a stable conversation route and separate blank tabs', () => {
		assert.strictEqual(codexEditorResource('one').toString(), 'openai-codex://route/local/one');
		assert.notStrictEqual(codexEditorResource().toString(), codexEditorResource().toString());
	});

	test('missing optional extensions only prompt for explicit new native panels', async () => {
		const inst = workbenchInstantiationService(undefined, store);
		const folder = URI.file('/qa/Alpha');
		const target = { resource: URI.parse('aexus-codex:/one'), nativeId: 'one' };
		const calls: string[] = [];
		inst.stub(IExtensionService, { getExtension: async () => undefined });
		inst.stub(INotificationService, 'warn', () => calls.push('warn'));
		inst.stub(ICommandService, {}, 'executeCommand', async (command: string) => { calls.push(command); });
		assert.strictEqual(await openNativeEditor(inst, 'aexus-codex', folder, target), false);
		assert.deepStrictEqual(calls, []);
		assert.strictEqual(await openNativeEditor(inst, 'aexus-codex', folder), true);
		assert.deepStrictEqual(calls, ['warn', 'workbench.extensions.search']);
	});

	test('local antigravity-cli sessions fall back to built-in ChatEditorInput instead of native hub webview', async () => {
		const inst = workbenchInstantiationService(undefined, store);
		const folder = URI.file('/Users/djf/Library/Application Support/OldGames/PVZ-Agents');
		const resource = URI.from({ scheme: 'aexus-antigravity', path: '/54c36810-e243-499b-ac15-fd1bee5c99e8' });
		inst.stub(ICommandService, {}, 'executeCommand', async <T>(command: string) => {
			if (command === 'aexus.agentEngines.info') {
				return { resource, nativeId: '54c36810-e243-499b-ac15-fd1bee5c99e8', projectUri: folder, nativeUnsupported: true } as T;
			}
			return undefined as T;
		});
		assert.strictEqual(await openNativeEditor(inst, 'aexus-antigravity', folder, { resource, nativeId: '54c36810-e243-499b-ac15-fd1bee5c99e8' }), false);
	});

	test('Windows SSH hosts and hosts without aexus-code-server fall back to built-in ChatEditorInput', async () => {
		clearRemoteNativeUnsupportedForTest();
		const inst = workbenchInstantiationService(undefined, store);
		const executed: string[] = [];
		const winFolder = URI.from({ scheme: 'aexus-ssh', authority: 'djf-windows', path: '/d:/develop/work' });
		const linuxFolder = URI.from({ scheme: 'aexus-ssh', authority: 'cloud-server', path: '/home/ubuntu/app' });
		const resource = URI.from({ scheme: 'aexus-claude', path: '/d49cb84f-bfa6-4fbc-92b0-404b5ecc4258' });
		inst.stub(ICommandService, {}, 'executeCommand', async <T>(command: string, arg?: unknown) => {
			executed.push(`${command}:${String(arg ?? '')}`);
			if (command === 'aexus.ade.getCloudHostSshContext' && arg === 'djf-windows') {
				return { alias: 'djf-windows', os: 'windows' } as T;
			}
			if (command === 'aexus.ade.getCloudHostSshContext' && arg === 'cloud-server') {
				return { alias: 'cloud-server', os: 'linux' } as T;
			}
			return undefined as T;
		});
		assert.strictEqual(await openNativeEditor(inst, 'aexus-claude', winFolder, { resource, nativeId: 'd49cb84f-bfa6-4fbc-92b0-404b5ecc4258' }), false);
		assert.strictEqual(await openNativeEditor(inst, 'aexus-claude', winFolder), false);
		assert.ok(!executed.some(entry => entry.startsWith('_aexus.openRemoteTab:')));

		markRemoteNativeUnsupported('cloud-server');
		assert.strictEqual(await openNativeEditor(inst, 'aexus-claude', linuxFolder, { resource, nativeId: 'd49cb84f-bfa6-4fbc-92b0-404b5ecc4258' }), false);
		assert.ok(!executed.some(entry => entry.startsWith('_aexus.openRemoteTab:')));
		clearRemoteNativeUnsupportedForTest();
	});

	test('shared NativeSessionSurface ownership guard prevents hidden page from releasing active page surface', () => {
		const inst = workbenchInstantiationService(undefined, store);
		inst.stub(IAdeSessionsService, { onDidChangeEngines: Event.None, getEngineName: () => 'Agent' });
		const pageAInput = store.add(inst.createInstance(AdeExtensionWebviewEditorInput, 'antigravity', 'antigravity.panel', 'google.google-antigravity', 'aexus-antigravity', {
			projectId: 'file:///qa/Atlas', session: 'aexus-antigravity:/shared-1', nativeId: 'shared-1',
		}));
		const pageBInput = store.add(inst.createInstance(AdeExtensionWebviewEditorInput, 'antigravity', 'antigravity.panel', 'google.google-antigravity', 'aexus-antigravity', {
			projectId: 'file:///qa/Atlas', session: 'aexus-antigravity:/shared-1', nativeId: 'shared-1',
		}));
		assert.strictEqual(pageAInput.surface, pageBInput.surface);
		const paneA = { id: 'paneA' };
		const paneB = { id: 'paneB' };
		pageAInput.surface.claimOwner(paneA);
		// showGroupSet shows Page B before hiding Page A:
		pageBInput.surface.claimOwner(paneB);
		assert.strictEqual(pageAInput.surface.releaseOwner(paneA), false, 'stale hidden pane must not release surface owned by visible pane');
		assert.strictEqual(pageBInput.surface.releaseOwner(paneB), true, 'current owner must be able to release cleanly');
	});

	test('openAgentSessionInEditor opens on current page without jumping to hidden page and hands off singleton panels', async () => {
		const inst = workbenchInstantiationService(undefined, store);
		const projectUri = URI.file('/qa/Atlas');
		const resource = URI.from({ scheme: 'aexus-codex', path: '/thread-42' });
		const session = { resource, projectUri, label: 'Codex Thread', engineId: 'aexus-codex', nativeId: 'thread-42' };

		// Minimal fake singleton EditorInput (simulates Codex CustomEditorInput / Claude WebviewInput)
		class FakeCodexInput extends EditorInput {
			readonly resource = codexEditorResource('thread-42');
			override get typeId() { return 'workbench.editors.customEditorInput'; }
			override getName() { return 'Codex Thread'; }
		}
		const liveCodex = store.add(new FakeCodexInput());

		const makeGroup = (id: number, pageHidden: boolean, initial: EditorInput[]) => {
			const editors = [...initial];
			let active: EditorInput | undefined = editors[0];
			const group: Partial<IEditorGroup> & { pageHidden: boolean; editors: EditorInput[]; activeEditor: EditorInput | undefined; openedOnThisGroup: EditorInput[] } = {
				id,
				pageHidden,
				editors,
				get activeEditor() { return active; },
				set activeEditor(v) { active = v; },
				openedOnThisGroup: [],
				getIndexOfEditor: (e: EditorInput) => editors.indexOf(e),
				openEditor: async (e: EditorInput, opts?: { index?: number; inactive?: boolean }) => {
					const existingIdx = editors.indexOf(e);
					if (existingIdx < 0) {
						const idx = typeof opts?.index === 'number' ? opts.index : editors.length;
						editors.splice(idx, 0, e);
					}
					if (!opts?.inactive) { active = e; }
					group.openedOnThisGroup.push(e);
					return undefined;
				},
				moveEditor: (e: EditorInput, target: IEditorGroup, opts?: { index?: number }) => {
					const idx = editors.indexOf(e);
					if (idx >= 0) { editors.splice(idx, 1); }
					const targetArr = (target as unknown as { editors: EditorInput[]; activeEditor: EditorInput | undefined });
					const tIdx = typeof opts?.index === 'number' ? opts.index : targetArr.editors.length;
					targetArr.editors.splice(tIdx, 0, e);
					targetArr.activeEditor = e;
					return true;
				},
			};
			return group;
		};

		const hiddenPageGroup = makeGroup(1, true, [liveCodex]);
		const currentPageGroup = makeGroup(2, false, []);

		inst.stub(IAdeSessionsService, {
			onDidChangeEngines: Event.None,
			onDidRenameSession: Event.None,
			getEngineName: () => 'Codex',
			getIcon: () => undefined,
			getSessionTitle: () => 'Codex Thread',
			openNativeEditor: async () => false,
		});
		inst.stub(IEditorGroupsService, {
			groups: [hiddenPageGroup as unknown as IEditorGroup, currentPageGroup as unknown as IEditorGroup],
			activeGroup: currentPageGroup as unknown as IEditorGroup,
		});
		const editorServiceStub = {
			editors: [liveCodex],
			openEditor: async () => undefined,
		} as unknown as IEditorService;

		// Click session from sidebar while on Page 2 -> borrows liveCodex to Page 2, leaves AdePageTab on hidden Page 1!
		await openAgentSessionInEditor(inst, editorServiceStub, session, inst.invokeFunction(a => a.get(IAdeSessionsService)));
		assert.strictEqual(currentPageGroup.editors.length, 1);
		assert.strictEqual(currentPageGroup.editors[0], liveCodex, 'live singleton editor should move to current page');
		assert.strictEqual(hiddenPageGroup.editors.length, 1);
		assert.ok(hiddenPageGroup.editors[0] instanceof AdePageTab, 'hidden page must retain lightweight AdePageTab placeholder');
		assert.strictEqual(sessionKey(hiddenPageGroup.editors[0]), resource.toString());
		assert.strictEqual(hiddenPageGroup.activeEditor, hiddenPageGroup.editors[0], 'hidden page active slot preserved');
		store.add(hiddenPageGroup.editors[0]);

		// Clicking the same session again while on Page 2 must focus it in-place without duplicating
		await openAgentSessionInEditor(inst, editorServiceStub, session, inst.invokeFunction(a => a.get(IAdeSessionsService)));
		assert.strictEqual(currentPageGroup.editors.length, 1);
		assert.strictEqual(currentPageGroup.openedOnThisGroup.at(-1), liveCodex);
	});
});
