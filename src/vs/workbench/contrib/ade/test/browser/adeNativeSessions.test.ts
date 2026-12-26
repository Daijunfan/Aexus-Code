/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { Emitter, Event } from '../../../../../base/common/event.js';
import { URI } from '../../../../../base/common/uri.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { IAgentHostEnablementService } from '../../../../../platform/agentHost/common/agentHostEnablementService.js';
import { IWorkspaceContextService, toWorkspaceFolder } from '../../../../../platform/workspace/common/workspace.js';
import { ADE_REGISTERED_ENGINES } from '../../../../../platform/ade/common/adeModels.js';
import { ICommandService } from '../../../../../platform/commands/common/commands.js';
import { INotificationService } from '../../../../../platform/notification/common/notification.js';
import { IExtensionService } from '../../../../services/extensions/common/extensions.js';
import { INotebookDocumentService } from '../../../../services/notebook/common/notebookDocumentService.js';
import { IWorkspaceEditingService } from '../../../../services/workspaces/common/workspaceEditing.js';
import { workbenchInstantiationService } from '../../../../test/browser/workbenchTestServices.js';
import { ChatEditorInput } from '../../../chat/browser/widgetHosts/editor/chatEditorInput.js';
import { IChatService } from '../../../chat/common/chatService/chatService.js';
import { IChatSessionItemsDelta, IChatSessionsService } from '../../../chat/common/chatSessionsService.js';
import { isModeSpecificEditor } from '../../../workbenchMode/browser/workbenchMode.contribution.js';
import { IProjectNavigationService } from '../../../files/browser/projectNavigationService.js';
import { clearRemoteNativeUnsupportedForTest, codexEditorResource, isRemoteNativeUnsupported, markExplicitBuiltInChatFallback, markRemoteNativeUnsupported, nativeRemoteRequest, nativeSessionResource, openNativeEditor, openRemoteConversation } from '../../browser/adeNativeEditor.js';
import { piSessionMatches } from '../../browser/adePiEditor.js';
import { switchAgentProject } from '../../browser/adeProjectManagement.js';
import { AdeExtensionWebviewEditorInput, AdeExtensionWebviewEditorSerializer } from '../../browser/adeSessionEditor.js';
import { AdeSessionsService, IAdeSessionsService, openAgentSessionInEditor, sessionKey } from '../../browser/adeSessionsService.js';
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

	test('remote native unsupported marker supports engine scoping and openNativeEditor canonicalizes SSH host aliases', async () => {
		clearRemoteNativeUnsupportedForTest();
		markRemoteNativeUnsupported('bupt208', 'claude');
		assert.strictEqual(isRemoteNativeUnsupported('bupt208', 'claude'), true);
		assert.strictEqual(isRemoteNativeUnsupported('bupt208', 'codex'), false);
		assert.strictEqual(isRemoteNativeUnsupported('bupt208'), false);

		markRemoteNativeUnsupported('legacy-host');
		assert.strictEqual(isRemoteNativeUnsupported('legacy-host', 'claude'), true);
		assert.strictEqual(isRemoteNativeUnsupported('legacy-host', 'codex'), true);
		clearRemoteNativeUnsupportedForTest();

		const inst = workbenchInstantiationService(undefined, store);
		const openedRequests: URI[] = [];
		inst.stub(ICommandService, {}, 'executeCommand', async <T>(command: string, arg1?: unknown) => {
			if (command === 'aexus.ade.getCloudHostSshContext' && arg1 === 'gpu-server') {
				return { alias: 'bupt208', os: 'linux' } as T;
			}
			if (command === '_aexus.openRemoteTab') {
				openedRequests.push(arg1 as URI);
			}
			return undefined as T;
		});

		const folder = URI.from({ scheme: 'aexus-ssh', authority: 'gpu-server', path: '/home/djf/develop/hacking-opensource/Demons' });
		const resource = URI.from({ scheme: 'aexus-claude', path: '/b8db04c1-e6e4-47b5-9e42-d65c7d592399' });
		assert.strictEqual(await openNativeEditor(inst, 'aexus-claude', folder, { resource, nativeId: 'b8db04c1-e6e4-47b5-9e42-d65c7d592399' }), true);
		assert.strictEqual(openedRequests.length, 1);
		assert.strictEqual(openedRequests[0].authority, 'aexus+bupt208');
		assert.strictEqual(openedRequests[0].fragment, 'b8db04c1-e6e4-47b5-9e42-d65c7d592399');
	});

	test('AdeSessionsService auto-upgrades degraded ChatEditorInput without restoredTitle and fixes AEXUS_SSH_SCHEME transfer check', async () => {
		clearRemoteNativeUnsupportedForTest();
		const inst = workbenchInstantiationService(undefined, store);
		const onVisible = store.add(new Emitter<void>());
		const onActive = store.add(new Emitter<void>());
		const onProviders = store.add(new Emitter<{ readonly chatSessionType: string }>());
		const onExtensions = store.add(new Emitter<{ readonly added: readonly []; readonly removed: readonly [] }>());

		const resource = URI.from({ scheme: 'aexus-claude', path: '/b8db04c1-e6e4-47b5-9e42-d65c7d592399' });
		const projectUri = URI.from({ scheme: 'aexus-ssh', authority: 'bupt208', path: '/home/djf/develop/hacking-opensource/Demons' });

		inst.stub(INotebookDocumentService, {});
		inst.stub(IAgentHostEnablementService, {});
		inst.stub(IChatService, {});
		inst.stub(IChatSessionsService, {
			onDidChangeAvailability: Event.None,
			onDidChangeItemsProviders: onProviders.event,
			onDidChangeSessionItems: Event.None,
			getAllChatSessionContributions: () => [],
			getChatSessionContribution: () => undefined,
		});
		inst.stub(IExtensionService, {
			extensions: [],
			onDidChangeExtensions: onExtensions.event,
			whenInstalledExtensionsRegistered: async () => true,
		});

		const degraded = store.add(inst.createInstance(ChatEditorInput, resource, { title: { preferred: 'cyber-VNC' } }));
		const explicitFallback = store.add(inst.createInstance(ChatEditorInput, resource, { title: { preferred: 'explicit' } }));
		markExplicitBuiltInChatFallback(explicitFallback);

		class FakeRemoteAgentInput extends EditorInput {
			override get typeId() { return 'workbench.input.adeRemote'; }
			readonly resource = nativeRemoteRequest(projectUri, 'claude', 'b8db04c1-e6e4-47b5-9e42-d65c7d592399');
			constructor(readonly sessionResource: URI) { super(); }
			override getName() { return 'cyber-VNC'; }
		}
		const nativeRemote = store.add(new FakeRemoteAgentInput(resource));

		let activeEditor: EditorInput | undefined = explicitFallback;
		const openEditors: EditorInput[] = [explicitFallback];
		const closedEditors: EditorInput[] = [];
		let infoReady = false;
		let openRemoteCount = 0;

		inst.stub(ICommandService, {}, 'executeCommand', async <T>(command: string) => {
			if (command === 'aexus.agentEngines.info') {
				if (!infoReady) { throw new Error('This engine conversation is no longer available.'); }
				return { resource, nativeId: 'b8db04c1-e6e4-47b5-9e42-d65c7d592399', projectUri, label: 'cyber-VNC', engineId: 'aexus-claude' } as T;
			}
			if (command === 'aexus.ade.getCloudHostSshContext') {
				return { alias: 'bupt208', os: 'linux' } as T;
			}
			if (command === '_aexus.openRemoteTab') {
				openRemoteCount++;
				activeEditor = nativeRemote;
				if (!openEditors.includes(nativeRemote)) { openEditors.push(nativeRemote); }
			}
			return undefined as T;
		});

		const editorServiceStub = {
			get activeEditor() { return activeEditor; },
			get editors() { return openEditors; },
			activeEditorPane: { group: { id: 1 } },
			onDidVisibleEditorsChange: onVisible.event,
			onDidActiveEditorChange: onActive.event,
			getEditors: () => openEditors.map(editor => ({ editor, groupId: 1 })),
			closeEditor: async ({ editor }: { editor: EditorInput }) => {
				closedEditors.push(editor);
				const idx = openEditors.indexOf(editor);
				if (idx >= 0) { openEditors.splice(idx, 1); }
			},
			openEditor: async () => undefined,
		} as unknown as IEditorService;
		inst.stub(IEditorService, editorServiceStub);

		const service = store.add(inst.createInstance(AdeSessionsService));
		await Promise.resolve();

		// 1. Explicit built-in chat fallback must NOT be auto-upgraded.
		assert.strictEqual(openRemoteCount, 0);
		assert.strictEqual(closedEditors.length, 0);

		// 2. Degraded ChatEditorInput without restoredTitle tries even before info is ready;
		//    when info returns undefined, it is NOT permanently blacklisted.
		openEditors.push(degraded);
		activeEditor = degraded;
		onActive.fire();
		await new Promise(r => setTimeout(r, 10));
		assert.strictEqual(openRemoteCount, 0);
		assert.strictEqual(closedEditors.length, 0);

		// 3. Once provider registers and info becomes available, it upgrades and closes degraded tab.
		infoReady = true;
		onProviders.fire({ chatSessionType: 'aexus-claude' });
		await new Promise(r => setTimeout(r, 20));
		assert.strictEqual(openRemoteCount, 1);
		assert.strictEqual(activeEditor, nativeRemote);
		assert.deepStrictEqual(closedEditors, [degraded]);
		void service;
	});

	test('AdeSessionsService retries startup race via catalog() and onDidChangeSessionItems without 5s cooldown stall', async () => {
		clearRemoteNativeUnsupportedForTest();
		const inst = workbenchInstantiationService(undefined, store);
		const onVisible = store.add(new Emitter<void>());
		const onActive = store.add(new Emitter<void>());
		const onSessionItems = store.add(new Emitter<IChatSessionItemsDelta>());

		const resource = URI.from({ scheme: 'aexus-claude', path: '/b8db04c1-e6e4-47b5-9e42-d65c7d592399' });
		const projectUri = URI.from({ scheme: 'aexus-ssh', authority: 'bupt208', path: '/home/djf/develop/hacking-opensource/Demons' });

		inst.stub(INotebookDocumentService, {});
		inst.stub(IAgentHostEnablementService, {});
		inst.stub(IChatService, {});
		inst.stub(IChatSessionsService, {
			onDidChangeAvailability: Event.None,
			onDidChangeItemsProviders: Event.None,
			onDidChangeSessionItems: onSessionItems.event,
			getAllChatSessionContributions: () => [],
			getChatSessionContribution: () => undefined,
		});
		inst.stub(IExtensionService, {
			extensions: [],
			onDidChangeExtensions: Event.None,
			whenInstalledExtensionsRegistered: async () => true,
		});

		const degraded = store.add(inst.createInstance(ChatEditorInput, resource, { title: { preferred: 'cyber-VNC' }, restoredTitle: 'cyber-VNC' }));
		class FakeRemoteAgentInput extends EditorInput {
			override get typeId() { return 'workbench.input.adeRemote'; }
			readonly resource = nativeRemoteRequest(projectUri, 'claude', 'b8db04c1-e6e4-47b5-9e42-d65c7d592399');
			constructor(readonly sessionResource: URI) { super(); }
			override getName() { return 'cyber-VNC'; }
		}
		const nativeRemote = store.add(new FakeRemoteAgentInput(resource));

		let activeEditor: EditorInput | undefined = degraded;
		const openEditors: EditorInput[] = [degraded];
		const closedEditors: EditorInput[] = [];
		let infoReady = false;
		let openRemoteCount = 0;

		inst.stub(ICommandService, {}, 'executeCommand', async <T>(command: string) => {
			if (command === 'aexus.agentEngines.info') {
				if (!infoReady) { throw new Error('This engine conversation is no longer available.'); }
				return { resource, nativeId: 'b8db04c1-e6e4-47b5-9e42-d65c7d592399', projectUri, label: 'cyber-VNC', engineId: 'aexus-claude' } as T;
			}
			if (command === 'aexus.agentEngines.catalog') {
				return [{ resource, nativeId: 'b8db04c1-e6e4-47b5-9e42-d65c7d592399', projectUri, label: 'cyber-VNC', engineId: 'aexus-claude' }] as T;
			}
			if (command === 'aexus.ade.getCloudHostSshContext') {
				return { alias: 'bupt208', os: 'linux' } as T;
			}
			if (command === '_aexus.openRemoteTab') {
				openRemoteCount++;
				activeEditor = nativeRemote;
				if (!openEditors.includes(nativeRemote)) { openEditors.push(nativeRemote); }
			}
			return undefined as T;
		});

		const editorServiceStub = {
			get activeEditor() { return activeEditor; },
			get editors() { return openEditors; },
			activeEditorPane: { group: { id: 1 } },
			onDidVisibleEditorsChange: onVisible.event,
			onDidActiveEditorChange: onActive.event,
			getEditors: () => openEditors.map(editor => ({ editor, groupId: 1 })),
			closeEditor: async ({ editor }: { editor: EditorInput }) => {
				closedEditors.push(editor);
				const idx = openEditors.indexOf(editor);
				if (idx >= 0) { openEditors.splice(idx, 1); }
			},
			openEditor: async () => undefined,
		} as unknown as IEditorService;
		inst.stub(IEditorService, editorServiceStub);

		const service = store.add(inst.createInstance(AdeSessionsService));
		await new Promise(r => setTimeout(r, 15));
		assert.strictEqual(openRemoteCount, 0);

		// Catalog populates <5s after initial !info restore; must bump providerGeneration and upgrade immediately.
		infoReady = true;
		await service.catalog();
		await new Promise(r => setTimeout(r, 20));
		assert.strictEqual(openRemoteCount, 1);
		assert.strictEqual(activeEditor, nativeRemote);
		assert.deepStrictEqual(closedEditors, [degraded]);
	});

	test('openAgentSessionInEditor upgrades degraded ChatEditorInput on current page instead of focusing it', async () => {
		const inst = workbenchInstantiationService(undefined, store);
		const projectUri = URI.from({ scheme: 'aexus-ssh', authority: 'bupt208', path: '/home/djf/develop/hacking-opensource/Demons' });
		const resource = URI.from({ scheme: 'aexus-claude', path: '/b8db04c1-e6e4-47b5-9e42-d65c7d592399' });
		const session = { resource, projectUri, label: 'cyber-VNC', engineId: 'aexus-claude', nativeId: 'b8db04c1-e6e4-47b5-9e42-d65c7d592399' };

		inst.stub(INotebookDocumentService, {});
		inst.stub(IAgentHostEnablementService, {});
		inst.stub(IChatService, {});
		inst.stub(IChatSessionsService, {});

		const degraded = store.add(inst.createInstance(ChatEditorInput, resource, { title: { preferred: 'cyber-VNC' } }));
		const editors: EditorInput[] = [degraded];
		let active: EditorInput | undefined = degraded;
		const openedInGroup: EditorInput[] = [];
		const closedInGroup: EditorInput[] = [];

		const currentGroup: Partial<IEditorGroup> & { pageHidden: boolean; editors: EditorInput[]; activeEditor: EditorInput | undefined } = {
			id: 1,
			pageHidden: false,
			editors,
			get activeEditor() { return active; },
			set activeEditor(v) { active = v; },
			openEditor: async (e: EditorInput) => {
				openedInGroup.push(e);
				if (!editors.includes(e)) { editors.push(e); }
				active = e;
				return undefined;
			},
			closeEditor: async (e: EditorInput) => {
				closedInGroup.push(e);
				const idx = editors.indexOf(e);
				if (idx >= 0) { editors.splice(idx, 1); }
				return true;
			},
		};
		inst.stub(IEditorGroupsService, {
			groups: [currentGroup as unknown as IEditorGroup],
			activeGroup: currentGroup as unknown as IEditorGroup,
		});

		let nativeOpened = 0;
		let allowNative = true;
		const sessionsStub: Partial<IAdeSessionsService> = {
			openNativeEditor: async () => {
				if (!allowNative) { return false; }
				nativeOpened++;
				return true;
			},
		};

		await openAgentSessionInEditor(inst, { openEditor: async () => undefined } as unknown as IEditorService, session, sessionsStub as IAdeSessionsService);
		assert.strictEqual(nativeOpened, 1);
		assert.deepStrictEqual(closedInGroup, [degraded]);
		assert.strictEqual(openedInGroup.length, 0, 'must not focus degraded ChatEditorInput when native upgrade succeeds');

		// When native is ineligible (openNativeEditor returns false), focus the existing ChatEditorInput.
		allowNative = false;
		const fallbackChat = store.add(inst.createInstance(ChatEditorInput, resource, { title: { preferred: 'cyber-VNC' } }));
		editors.push(fallbackChat);
		await openAgentSessionInEditor(inst, { openEditor: async () => undefined } as unknown as IEditorService, session, sessionsStub as IAdeSessionsService);
		assert.deepStrictEqual(openedInGroup, [fallbackChat]);
	});

	test('openNativeEditor opens Codex immediately past 150ms timeout even when prepareCodexImages stalls on large rollouts', async () => {
		const inst = workbenchInstantiationService(undefined, store);
		const folder = URI.file('/qa/large-codex');
		const id = '01a2b165-bd45-7d50-bc16-e901eb86594d';
		const resource = URI.from({ scheme: 'aexus-codex', path: '/' + id });

		let resolvePrepare!: () => void;
		let prepareCalls = 0;
		inst.stub(ICommandService, {
			executeCommand: <T>(cmd: string) => {
				if (cmd === 'aexus.agentEngines.prepareCodexImages') {
					prepareCalls++;
					return new Promise<void>(resolve => { resolvePrepare = resolve; }) as Promise<T>;
				}
				return Promise.resolve(undefined as T);
			},
		});
		inst.stub(IExtensionService, {
			getExtension: (async () => ({ identifier: { value: 'openai.chatgpt', _lower: 'openai.chatgpt' }, extensionLocation: URI.file('/ext/codex') })) as unknown as IExtensionService['getExtension'],
			activateById: async () => undefined,
		});
		inst.stub(IProjectNavigationService, { bindCodingAgentProject: () => { } });
		inst.stub(IEditorGroupsService, { groups: [], activeGroup: undefined });
		inst.stub(INotificationService, { warn: () => { }, error: () => { }, status: () => ({ close: () => { } }) });

		const openedResources: string[] = [];
		inst.stub(IEditorService, {
			openEditor: (async (input: { resource?: URI }) => {
				if (input.resource) {
					openedResources.push(input.resource.toString());
				}
				return undefined;
			}) as unknown as IEditorService['openEditor'],
		});

		const startedAt = Date.now();
		const opened = await openNativeEditor(inst, 'aexus-codex', folder, { resource, nativeId: id });
		const elapsedMs = Date.now() - startedAt;

		assert.strictEqual(opened, true);
		assert.strictEqual(prepareCalls, 1);
		assert.deepStrictEqual(openedResources, [codexEditorResource(id).toString()]);
		assert.ok(elapsedMs < 1000, `Expected openNativeEditor to bypass stalled prepareCodexImages quickly, took ${elapsedMs}ms`);

		// Cleanly resolve background prepare promise after editor already opened.
		resolvePrepare();
	});
});
