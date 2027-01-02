/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { CancellationToken } from '../../../../../base/common/cancellation.js';
import { Emitter, Event } from '../../../../../base/common/event.js';
import { observableValue } from '../../../../../base/common/observable.js';
import { URI } from '../../../../../base/common/uri.js';
import { mock } from '../../../../../base/test/common/mock.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { ExtensionIdentifier } from '../../../../../platform/extensions/common/extensions.js';
import { IAgentHostEnablementService } from '../../../../../platform/agentHost/common/agentHostEnablementService.js';
import { IWorkspaceContextService, toWorkspaceFolder } from '../../../../../platform/workspace/common/workspace.js';
import { ADE_REGISTERED_ENGINES } from '../../../../../platform/ade/common/adeModels.js';
import { ICommandService } from '../../../../../platform/commands/common/commands.js';
import { INotificationService } from '../../../../../platform/notification/common/notification.js';
import { IExtensionService, nullExtensionDescription } from '../../../../services/extensions/common/extensions.js';
import { INotebookDocumentService } from '../../../../services/notebook/common/notebookDocumentService.js';
import { IWorkspaceEditingService } from '../../../../services/workspaces/common/workspaceEditing.js';
import { workbenchInstantiationService } from '../../../../test/browser/workbenchTestServices.js';
import { tryHandleExistingCodexOpen, tryHandleExistingCodexOpenWith } from '../../../../browser/parts/editor/editorCommands.js';
import { IChatWidget, IChatWidgetService } from '../../../chat/browser/chat.js';
import { ChatEditorInput } from '../../../chat/browser/widgetHosts/editor/chatEditorInput.js';
import { IChatService } from '../../../chat/common/chatService/chatService.js';
import { IChatSessionItemsDelta, IChatSessionsService } from '../../../chat/common/chatSessionsService.js';
import { IChatModel, IChatModelInputState } from '../../../chat/common/model/chatModel.js';
import { CustomEditorInput } from '../../../customEditor/browser/customEditorInput.js';
import { ICustomEditorService } from '../../../customEditor/common/customEditor.js';
import { IOverlayWebview, IWebviewService } from '../../../webview/browser/webview.js';
import { OverlayWebview } from '../../../webview/browser/overlayWebview.js';
import { IWebviewViewService } from '../../../webviewView/browser/webviewViewService.js';
import { isModeSpecificEditor } from '../../../workbenchMode/browser/workbenchMode.contribution.js';
import { IProjectNavigationService } from '../../../files/browser/projectNavigationService.js';
import { clearRemoteNativeUnsupportedForTest, codexEditorResource, isExplicitBuiltInChatFallback, isRemoteNativeUnsupported, markCodexWebviewReady, markExplicitBuiltInChatFallback, markRemoteNativeUnsupported, nativeRemoteRequest, nativeSessionResource, navigateCodexEditorToConversation, openNativeEditor, openRemoteConversation, resetCodexWebviewReady, sanitizeCodexConversationId } from '../../browser/adeNativeEditor.js';
import { buildOmniJumpItems } from '../../browser/adeOmniJump.js';
import { piSessionMatches } from '../../browser/adePiEditor.js';
import { switchAgentProject } from '../../browser/adeProjectManagement.js';
import { AdeExtensionWebviewEditorInput, AdeExtensionWebviewEditorPane, AdeExtensionWebviewEditorSerializer, registerAntigravityHubEnsurer } from '../../browser/adeSessionEditor.js';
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

	test('Antigravity nativeUnsupported falls back to ChatEditorInput while antigravity-cli opens native Jetski with aexusServerUrl', async () => {
		const inst = workbenchInstantiationService(undefined, store);
		const folder = URI.file('/Users/djf/Library/Application Support/OldGames/PVZ-Agents');
		const unsupportedResource = URI.from({ scheme: 'aexus-antigravity', path: '/54c36810-e243-499b-ac15-fd1bee5c99e8' });
		const cliId = '90d5aee5-4c4b-4615-8824-fd7023c1f0dd';
		const cliResource = URI.from({ scheme: 'aexus-antigravity', path: '/' + cliId });

		const openedInputs: EditorInput[] = [];
		inst.stub(IEditorService, {
			openEditor: (async (input: EditorInput) => {
				openedInputs.push(input);
				return undefined;
			}) as unknown as IEditorService['openEditor'],
		});
		inst.stub(IEditorGroupsService, { groups: [], activeGroup: undefined as unknown as IEditorGroup, onDidChangeActiveGroup: Event.None });
		inst.stub(IAdeSessionsService, { onDidChangeEngines: Event.None, getEngineName: () => 'Google Antigravity' });
		inst.stub(IProjectNavigationService, { bindCodingAgentProject: () => undefined });
		inst.stub(IExtensionService, {
			extensions: [{ ...nullExtensionDescription, identifier: new ExtensionIdentifier('google.google-antigravity'), version: '1.14.0' }],
			getExtension: async (id: string) => id === 'google.google-antigravity'
				? { ...nullExtensionDescription, identifier: new ExtensionIdentifier('google.google-antigravity'), version: '1.14.0' }
				: undefined,
			activateById: async () => undefined,
			activateByEvent: async () => undefined,
		});
		inst.stub(ICommandService, {}, 'executeCommand', async <T>(command: string, resource?: URI) => {
			if (command === 'aexus.agentEngines.info') {
				if (resource?.toString() === unsupportedResource.toString()) {
					return { resource, nativeId: '54c36810-e243-499b-ac15-fd1bee5c99e8', projectUri: folder, nativeUnsupported: true } as T;
				}
				if (resource?.toString() === cliResource.toString()) {
					return { resource, nativeId: cliId, projectUri: folder, label: 'Nexus-PM', nativeUnsupported: false, appDataDir: 'antigravity-cli' } as T;
				}
			}
			return undefined as T;
		});

		// 1. nativeUnsupported: true still falls back cleanly to built-in ChatEditorInput.
		assert.strictEqual(await openNativeEditor(inst, 'aexus-antigravity', folder, { resource: unsupportedResource, nativeId: '54c36810-e243-499b-ac15-fd1bee5c99e8' }), false);

		// 2. antigravity-cli with CLI hub startup failure falls back gracefully to ChatEditorInput.
		const failReg = registerAntigravityHubEnsurer(async () => undefined);
		try {
			assert.strictEqual(await openNativeEditor(inst, 'aexus-antigravity', folder, { resource: cliResource, nativeId: cliId, label: 'Nexus-PM' }), false);
			assert.strictEqual(openedInputs.length, 0);
		} finally {
			failReg.dispose();
		}

		// 3. antigravity-cli with healthy CLI hub opens AdeExtensionWebviewEditorInput preserving appDataDir across serialization.
		const ensuredDirs: string[] = [];
		const okReg = store.add(registerAntigravityHubEnsurer(async dir => {
			ensuredDirs.push(dir);
			return 'http://127.0.0.1:55111';
		}));
		assert.strictEqual(await openNativeEditor(inst, 'aexus-antigravity', folder, { resource: cliResource, nativeId: cliId, label: 'Nexus-PM' }), true);
		assert.deepStrictEqual(ensuredDirs, ['antigravity-cli']);
		assert.strictEqual(openedInputs.length, 1);
		const nativeInput = store.add(openedInputs[0] as AdeExtensionWebviewEditorInput);
		assert.ok(nativeInput instanceof AdeExtensionWebviewEditorInput);
		assert.strictEqual(nativeInput.conversation.appDataDir, 'antigravity-cli');
		const codec = new AdeExtensionWebviewEditorSerializer();
		const revived = store.add(codec.deserialize(inst, codec.serialize(nativeInput)!) as AdeExtensionWebviewEditorInput);
		assert.strictEqual(revived.conversation.appDataDir, 'antigravity-cli');

		// 4. AdeExtensionWebviewEditorPane.showSurface passes aexusServerUrl in overlay.state for antigravity-cli.
		let createdOverlayState: string | undefined;
		inst.stub(IWebviewService, {
			createWebviewOverlay: () => {
				const fakeOverlay = new class extends mock<IOverlayWebview>() {
					private _state: string | undefined;
					override get state() { return this._state; }
					override set state(val: string | undefined) { this._state = val; createdOverlayState = val; }
					override claim() { }
					override release() { }
					override setAnchorElement() { }
					override focus() { }
					override dispose() { }
				}();
				return fakeOverlay;
			},
		});
		inst.stub(IWebviewViewService, {
			resolve: async () => undefined,
		});
		const fakeGroup = {
			id: 1,
			editors: [nativeInput] as EditorInput[],
			getIndexOfEditor: (e: EditorInput) => e === nativeInput ? 0 : -1,
			isSticky: () => false,
			openEditor: async () => undefined,
			closeEditor: async () => true,
		} as unknown as IEditorGroup;
		const pane = store.add(inst.createInstance(AdeExtensionWebviewEditorPane, fakeGroup));
		const hostEl = document.createElement('div');
		(pane as unknown as { createEditor(el: HTMLElement): void; container: HTMLElement; hasArea: boolean; current: AdeExtensionWebviewEditorInput }).createEditor(hostEl);
		(pane as unknown as { hasArea: boolean; current: AdeExtensionWebviewEditorInput }).hasArea = true;
		(pane as unknown as { current: AdeExtensionWebviewEditorInput }).current = nativeInput;
		await (pane as unknown as { showSurface(input: AdeExtensionWebviewEditorInput, token: CancellationToken): Promise<void> }).showSurface(nativeInput, CancellationToken.None);
		assert.deepStrictEqual(JSON.parse(createdOverlayState!), { aexusConversationId: cliId, aexusServerUrl: 'http://127.0.0.1:55111' });

		// 4b. If a surface was previously mounted on the IDE hub (serverUrl === undefined), showSurface must release & recreate it for the CLI hub.
		const previousOverlay = nativeInput.surface.overlay;
		nativeInput.surface.serverUrl = undefined;
		createdOverlayState = undefined;
		await (pane as unknown as { showSurface(input: AdeExtensionWebviewEditorInput, token: CancellationToken): Promise<void> }).showSurface(nativeInput, CancellationToken.None);
		assert.notStrictEqual(nativeInput.surface.overlay, previousOverlay, 'stale IDE-hub overlay (serverUrl=undefined) must be replaced when CLI hub URL resolves');
		assert.strictEqual(nativeInput.surface.serverUrl, 'http://127.0.0.1:55111');
		assert.deepStrictEqual(JSON.parse(createdOverlayState!), { aexusConversationId: cliId, aexusServerUrl: 'http://127.0.0.1:55111' });

		// 5. Restored antigravity-cli native tab whose CLI hub fails downgrades to ChatEditorInput marked explicit fallback (no ping-pong).
		okReg.dispose();
		const downgradeReg = store.add(registerAntigravityHubEnsurer(async () => undefined));
		const downgradedOpened: EditorInput[] = [];
		let closedNative = false;
		const downgradeGroup = {
			id: 2,
			editors: [revived] as EditorInput[],
			getIndexOfEditor: (e: EditorInput) => e === revived ? 0 : -1,
			isSticky: () => true,
			openEditor: async (e: EditorInput) => { downgradedOpened.push(e); return undefined; },
			closeEditor: async (e: EditorInput) => { if (e === revived) { closedNative = true; } return true; },
		} as unknown as IEditorGroup;
		const pane2 = store.add(inst.createInstance(AdeExtensionWebviewEditorPane, downgradeGroup));
		await (pane2 as unknown as { showSurface(input: AdeExtensionWebviewEditorInput, token: CancellationToken): Promise<void> }).showSurface(revived, CancellationToken.None);
		assert.strictEqual(downgradedOpened.length, 1);
		assert.ok(downgradedOpened[0] instanceof ChatEditorInput);
		assert.strictEqual(isExplicitBuiltInChatFallback(downgradedOpened[0]), true);
		assert.strictEqual(closedNative, true);
		store.add(downgradedOpened[0]);
		downgradeReg.dispose();
	});

	test('AdeSessionsService auto-upgrades idle restored antigravity-cli ChatEditorInput in place without interrupting drafts/streaming or retrying failed hub', async () => {
		const inst = workbenchInstantiationService(undefined, store);
		const folder = URI.file('/qa/Nexus');
		const cliId = '90d5aee5-4c4b-4615-8824-fd7023c1f0dd';
		const cliResource = URI.from({ scheme: 'aexus-antigravity', path: '/' + cliId });

		const otherTab = store.add(new class extends EditorInput {
			readonly resource = URI.file('/qa/Nexus/README.md');
			override get typeId() { return 'test.other'; }
			override getName() { return 'README.md'; }
		}());
		const restoredChat = store.add(inst.createInstance(ChatEditorInput, cliResource, { title: { preferred: 'Nexus-PM' } }));

		const editorsList: EditorInput[] = [otherTab, restoredChat];
		let activeEditor: EditorInput | undefined = restoredChat;
		const stickyEditors = new Set<EditorInput>([restoredChat]);
		const closedEditors: EditorInput[] = [];
		const activeEditorChanged = store.add(new Emitter<void>());

		const group: Partial<IEditorGroup> & { pageHidden: boolean } = {
			id: 1,
			pageHidden: false,
			get editors() { return editorsList; },
			get activeEditor() { return activeEditor; },
			getIndexOfEditor: (e: EditorInput) => editorsList.indexOf(e),
			isSticky: (e: EditorInput) => stickyEditors.has(e),
			stickEditor: (e: EditorInput) => { stickyEditors.add(e); },
			moveEditor: (e: EditorInput, _target: IEditorGroup, opts?: { index?: number }) => {
				const from = editorsList.indexOf(e);
				if (from >= 0 && opts?.index !== undefined) {
					editorsList.splice(from, 1);
					editorsList.splice(opts.index, 0, e);
				}
				return true;
			},
			openEditor: async (e: EditorInput) => {
				if (!editorsList.includes(e)) { editorsList.push(e); }
				activeEditor = e;
				return undefined;
			},
			closeEditor: async (e: EditorInput) => {
				const idx = editorsList.indexOf(e);
				if (idx >= 0) { editorsList.splice(idx, 1); }
				closedEditors.push(e);
				return true;
			},
		};

		inst.stub(IEditorGroupsService, {
			groups: [group as IEditorGroup],
			activeGroup: group as IEditorGroup,
			getGroup: (id: number) => id === 1 ? group as IEditorGroup : undefined,
		});
		inst.stub(IEditorService, {
			get activeEditor() { return activeEditor; },
			get activeEditorPane() { return { group: group as IEditorGroup } as never; },
			get editors() { return editorsList; },
			onDidActiveEditorChange: activeEditorChanged.event,
			onDidVisibleEditorsChange: Event.None,
			onDidEditorsChange: Event.None,
			openEditor: (async (e: EditorInput) => {
				if (!editorsList.includes(e)) { editorsList.push(e); }
				activeEditor = e;
				store.add(e);
				return undefined;
			}) as unknown as IEditorService['openEditor'],
			closeEditor: async ({ editor }: { editor: EditorInput }) => {
				await group.closeEditor!(editor);
			},
		});
		inst.stub(IChatSessionsService, {
			onDidChangeSessionItems: Event.None,
			onDidChangeItemsProviders: Event.None,
		});
		inst.stub(IExtensionService, {
			extensions: [{ ...nullExtensionDescription, identifier: new ExtensionIdentifier('google.google-antigravity'), version: '1.14.0' }],
			getExtension: async (id: string) => id === 'google.google-antigravity'
				? { ...nullExtensionDescription, identifier: new ExtensionIdentifier('google.google-antigravity'), version: '1.14.0' }
				: undefined,
			activateById: async () => undefined,
			onDidChangeExtensions: Event.None,
			whenInstalledExtensionsRegistered: async () => true,
		});
		inst.stub(IProjectNavigationService, { bindCodingAgentProject: () => undefined });

		let infoCalls = 0;
		inst.stub(ICommandService, {}, 'executeCommand', async <T>(command: string) => {
			if (command === 'aexus.agentEngines.info') {
				infoCalls++;
				return {
					resource: cliResource,
					nativeId: cliId,
					projectUri: folder,
					label: 'Nexus-PM',
					nativeUnsupported: false,
					appDataDir: 'antigravity-cli',
				} as T;
			}
			return undefined as T;
		});

		const requestInProgress = observableValue('requestInProgress', false);
		const inputState = observableValue<IChatModelInputState | undefined>('inputState', {
			inputText: 'unsent draft',
			attachments: [],
			mode: { id: 'agent', kind: undefined },
		} as unknown as IChatModelInputState);
		let composerDraft = 'unsent draft';
		inst.stub(IChatWidgetService, {
			getWidgetBySessionResource: () => ({
				getInput: () => composerDraft,
				viewModel: {
					model: {
						requestInProgress,
						inputModel: { state: inputState },
						getPendingRequests: () => [],
					},
				},
			}) as unknown as IChatWidget,
		});

		const hubReg = store.add(registerAntigravityHubEnsurer(async () => 'http://127.0.0.1:55111'));
		const service = store.add(inst.createInstance(AdeSessionsService));
		inst.stub(IAdeSessionsService, {
			onDidChangeEngines: Event.None,
			onDidRenameSession: Event.None,
			onDidChangeSessionTitle: Event.None,
			getEngineName: () => 'Google Antigravity',
			getSessionTitle: (r: URI) => service.getSessionTitle(r),
			getIcon: () => undefined,
		});

		// 1. Busy (unsent draft) -> MUST NOT upgrade ChatEditorInput.
		await new Promise<void>(resolve => setTimeout(resolve, 25));
		assert.strictEqual(activeEditor, restoredChat, 'must not interrupt ChatEditorInput with unsent draft');
		assert.strictEqual(closedEditors.length, 0);

		// 2. Streaming -> STILL must not upgrade.
		composerDraft = '';
		inputState.set({ inputText: '', attachments: [], mode: { id: 'agent', kind: undefined } } as unknown as IChatModelInputState, undefined);
		requestInProgress.set(true, undefined);
		(service as unknown as { providerGeneration: number }).providerGeneration++;
		service.syncTitles();
		await new Promise<void>(resolve => setTimeout(resolve, 25));
		assert.strictEqual(activeEditor, restoredChat, 'must not interrupt ChatEditorInput while streaming');

		// 3. Idle -> upgrades in-place to AdeExtensionWebviewEditorInput preserving index=1, sticky=true, title='Nexus-PM', appDataDir='antigravity-cli'.
		requestInProgress.set(false, undefined);
		(service as unknown as { providerGeneration: number }).providerGeneration++;
		service.syncTitles();
		await new Promise<void>(resolve => setTimeout(resolve, 25));
		assert.ok(activeEditor instanceof AdeExtensionWebviewEditorInput, 'idle antigravity-cli ChatEditorInput must upgrade to native webview');
		assert.strictEqual(editorsList.indexOf(activeEditor), 1, 'upgraded tab must preserve original tab index');
		assert.strictEqual(stickyEditors.has(activeEditor), true, 'upgraded tab must preserve sticky state');
		assert.strictEqual(activeEditor.getName(), 'Nexus-PM');
		assert.strictEqual(activeEditor.conversation.appDataDir, 'antigravity-cli');
		assert.deepStrictEqual(closedEditors, [restoredChat]);

		// 4. If CLI hub fails, restoreCompleted prevents infinite retry loops on that ChatEditorInput.
		hubReg.dispose();
		const failHubReg = store.add(registerAntigravityHubEnsurer(async () => undefined));
		const failedChat = store.add(inst.createInstance(ChatEditorInput, cliResource, { title: { preferred: 'Nexus-PM' } }));
		editorsList.splice(0, editorsList.length, failedChat);
		activeEditor = failedChat;
		const callsBefore = infoCalls;
		(service as unknown as { providerGeneration: number }).providerGeneration++;
		service.syncTitles();
		await new Promise<void>(resolve => setTimeout(resolve, 25));
		assert.strictEqual(activeEditor, failedChat);
		assert.strictEqual(infoCalls, callsBefore + 1);
		(service as unknown as { providerGeneration: number }).providerGeneration++;
		service.syncTitles();
		await new Promise<void>(resolve => setTimeout(resolve, 25));
		assert.strictEqual(infoCalls, callsBefore + 1, 'failed CLI hub upgrade must not infinite-retry');
		failHubReg.dispose();
	});

	test('antigravity-cli upgrade guards second-check downgrade, detached attachments/mid-upgrade streaming, preview tab/title preservation, and updateSurface cancellation', async () => {
		const inst = workbenchInstantiationService(undefined, store);
		const folder = URI.file('/qa/Nexus');
		const cliId = '90d5aee5-4c4b-4615-8824-fd7023c1f0dd';
		const cliResource = URI.from({ scheme: 'aexus-antigravity', path: '/' + cliId });

		// 1. Detached ChatEditorInput with live model + attachment-only input blocks upgrade even when no widget is mounted.
		const reqInProgress = observableValue('requestInProgress', false);
		const detachedInputState = observableValue<IChatModelInputState | undefined>('inputState', {
			inputText: '',
			attachments: [{ id: 'att-1' } as never],
			mode: { id: 'agent', kind: undefined },
		} as unknown as IChatModelInputState);
		const fakeChatModel = new class extends mock<IChatModel>() {
			override readonly sessionResource = cliResource;
			override readonly title = 'Custom Tab Name';
			override readonly hasCustomTitle = false;
			override readonly requestInProgress = reqInProgress;
			override readonly onDidChange = Event.None;
			override readonly inputModel = { state: detachedInputState } as unknown as IChatModel['inputModel'];
			override getPendingRequests() { return []; }
		}();
		inst.stub(IChatService, {
			acquireOrLoadSession: async () => ({ object: fakeChatModel, dispose: () => { } }),
			getSession: () => undefined,
			getSessionTitle: () => 'Custom Tab Name',
		});
		inst.stub(IChatSessionsService, {
			getChatSessionContribution: () => undefined,
			getAllChatSessionContributions: () => [],
			onDidChangeSessionItems: Event.None,
			onDidChangeItemsProviders: Event.None,
		});
		inst.stub(IChatWidgetService, { getWidgetBySessionResource: () => undefined });

		const previewChat = store.add(inst.createInstance(ChatEditorInput, cliResource, { title: { preferred: 'Custom Tab Name' } }));
		await previewChat.resolve();
		assert.strictEqual(previewChat.hasLiveModel(), true);
		assert.strictEqual(previewChat.canReleaseIdleModel(), false, 'attachment-only live model must block release & upgrade');

		const leadingTab = store.add(new class extends EditorInput {
			readonly resource = URI.file('/qa/Nexus/a.ts');
			override get typeId() { return 'test.leading'; }
			override getName() { return 'a.ts'; }
		}());
		const editorsList: EditorInput[] = [leadingTab, previewChat];
		let activeEditor: EditorInput | undefined = previewChat;
		const pinnedSet = new Set<EditorInput>([leadingTab]); // previewChat at index 1 is UNPINNED!
		const openOptionsLog: Array<{ editor: EditorInput; pinned?: boolean; index?: number }> = [];
		const closedLog: EditorInput[] = [];
		let moveEditorCalls = 0;

		const group: Partial<IEditorGroup> & { pageHidden: boolean } = {
			id: 1,
			pageHidden: false,
			get editors() { return editorsList; },
			get activeEditor() { return activeEditor; },
			getIndexOfEditor: (e: EditorInput) => editorsList.indexOf(e),
			isSticky: () => false,
			isPinned: (e: EditorInput) => pinnedSet.has(e),
			moveEditor: (e: EditorInput, _target: IEditorGroup, opts?: { index?: number; pinned?: boolean }) => {
				moveEditorCalls++;
				// Mirror real EditorGroupView.moveEditor: unconditionally pins!
				pinnedSet.add(e);
				const from = editorsList.indexOf(e);
				if (from >= 0 && opts?.index !== undefined) {
					editorsList.splice(from, 1);
					editorsList.splice(opts.index, 0, e);
				}
				return true;
			},
			openEditor: async (e: EditorInput, opts?: { pinned?: boolean; index?: number }) => {
				openOptionsLog.push({ editor: e, pinned: opts?.pinned, index: opts?.index });
				if (opts?.pinned) { pinnedSet.add(e); }
				if (!editorsList.includes(e)) {
					if (opts?.index !== undefined && opts.index >= 0 && opts.index <= editorsList.length) {
						editorsList.splice(opts.index, 0, e);
					} else {
						editorsList.push(e);
					}
				}
				activeEditor = e;
				return { input: e } as never;
			},
			closeEditor: async (e: EditorInput) => {
				const idx = editorsList.indexOf(e);
				if (idx >= 0) { editorsList.splice(idx, 1); }
				closedLog.push(e);
				return true;
			},
		};

		inst.stub(IEditorGroupsService, {
			groups: [group as IEditorGroup],
			activeGroup: group as IEditorGroup,
			getGroup: (id: number) => id === 1 ? group as IEditorGroup : undefined,
			onDidChangeActiveGroup: Event.None,
		});
		let editorOpenCalls = 0;
		inst.stub(IEditorService, {
			get activeEditor() { return activeEditor; },
			get activeEditorPane() { return { group: group as IEditorGroup } as never; },
			get editors() { return editorsList; },
			onDidActiveEditorChange: Event.None,
			onDidVisibleEditorsChange: Event.None,
			onDidEditorsChange: Event.None,
			openEditor: (async (e: EditorInput, opts?: { pinned?: boolean; index?: number }) => {
				editorOpenCalls++;
				openOptionsLog.push({ editor: e, pinned: opts?.pinned, index: opts?.index });
				if (opts?.pinned) {
					pinnedSet.add(e);
				} else {
					// Mirror real EditorGroupModel: opening an unpinned preview replaces & disposes existing unpinned preview!
					const existingPreviewIdx = editorsList.findIndex(item => !pinnedSet.has(item));
					if (existingPreviewIdx >= 0 && editorsList[existingPreviewIdx] !== e) {
						const [evicted] = editorsList.splice(existingPreviewIdx, 1);
						evicted.dispose();
					}
				}
				if (!editorsList.includes(e)) {
					if (opts?.index !== undefined && opts.index >= 0 && opts.index <= editorsList.length) {
						editorsList.splice(opts.index, 0, e);
					} else {
						editorsList.push(e);
					}
				}
				activeEditor = e;
				store.add(e);
				return { input: e } as never;
			}) as unknown as IEditorService['openEditor'],
			closeEditor: async ({ editor }: { editor: EditorInput }) => {
				await group.closeEditor!(editor);
			},
		});
		inst.stub(IExtensionService, {
			extensions: [{ ...nullExtensionDescription, identifier: new ExtensionIdentifier('google.google-antigravity'), version: '1.14.0' }],
			getExtension: async (id: string) => id === 'google.google-antigravity'
				? { ...nullExtensionDescription, identifier: new ExtensionIdentifier('google.google-antigravity'), version: '1.14.0' }
				: undefined,
			activateById: async () => undefined,
			activateByEvent: async () => undefined,
			onDidChangeExtensions: Event.None,
			whenInstalledExtensionsRegistered: async () => true,
		});
		inst.stub(IProjectNavigationService, { bindCodingAgentProject: () => undefined });
		inst.stub(ICommandService, {}, 'executeCommand', async <T>(command: string) => {
			if (command === 'aexus.agentEngines.info') {
				return {
					resource: cliResource,
					nativeId: cliId,
					projectUri: folder,
					label: 'Provider label',
					nativeUnsupported: false,
					appDataDir: 'antigravity-cli',
				} as T;
			}
			return undefined as T;
		});

		let hubEnsureHook: (() => void) | undefined;
		const hubReg = store.add(registerAntigravityHubEnsurer(async () => {
			hubEnsureHook?.();
			return 'http://127.0.0.1:55111';
		}));
		let providerTitle: string | undefined = 'Provider label';
		let isCustomTitle = false;
		const service = store.add(inst.createInstance(AdeSessionsService));
		inst.stub(IAdeSessionsService, {
			onDidChangeEngines: Event.None,
			onDidRenameSession: Event.None,
			onDidChangeSessionTitle: Event.None,
			getEngineName: () => 'Google Antigravity',
			getSessionTitle: () => providerTitle,
			isCustomSessionTitle: () => isCustomTitle,
			getIcon: () => undefined,
		});

		// Detached attachment-only draft blocks upgrade!
		await new Promise<void>(resolve => setTimeout(resolve, 25));
		assert.strictEqual(activeEditor, previewChat, 'detached attachment-only ChatEditorInput must NOT upgrade');
		assert.strictEqual(closedLog.length, 0);

		// 2. Clear attachment, but start streaming DURING async CLI hub startup -> shouldCommit() aborts BEFORE editors.openEditor so previewChat is NEVER disposed!
		detachedInputState.set({ inputText: '', attachments: [], mode: { id: 'agent', kind: undefined } } as unknown as IChatModelInputState, undefined);
		hubEnsureHook = () => { reqInProgress.set(true, undefined); };
		editorOpenCalls = 0;
		(service as unknown as { providerGeneration: number }).providerGeneration++;
		service.syncTitles();
		await new Promise<void>(resolve => setTimeout(resolve, 25));
		hubEnsureHook = undefined;
		assert.strictEqual(editorOpenCalls, 0, 'shouldCommit() must abort BEFORE editors.openEditor so previewChat is never evicted');
		assert.strictEqual(previewChat.isDisposed(), false, 'previewChat must remain undisposed when streaming starts during async open');
		assert.strictEqual(activeEditor, previewChat, 'mid-upgrade streaming must keep original ChatEditorInput active');

		// 3. Stop streaming -> upgrades unpinned previewChat at index=1 preserving pinned=false (0 moveEditor calls!) and existing title 'Custom Tab Name' over non-custom 'Provider label'!
		reqInProgress.set(false, undefined);
		openOptionsLog.length = 0;
		closedLog.length = 0;
		moveEditorCalls = 0;
		(service as unknown as { providerGeneration: number }).providerGeneration++;
		service.syncTitles();
		await new Promise<void>(resolve => setTimeout(resolve, 25));
		assert.ok(activeEditor instanceof AdeExtensionWebviewEditorInput);
		assert.strictEqual(editorsList.indexOf(activeEditor), 1, 'upgraded preview tab must land at original index=1');
		assert.strictEqual(pinnedSet.has(activeEditor), false, 'preview/unpinned tab must stay unpinned after upgrade');
		assert.strictEqual(moveEditorCalls, 0, 'unpinned preview upgrade must NOT call moveEditor (which unconditionally pins)');
		assert.strictEqual(activeEditor.getName(), 'Custom Tab Name', 'preserved tab title must beat non-custom provider label');
		// Explicit user rename (isCustomSessionTitle === true) overrides preserved label cleanly:
		providerTitle = 'User Renamed Title';
		isCustomTitle = true;
		assert.strictEqual(activeEditor.getName(), 'User Renamed Title', 'explicit custom rename must take precedence');

		// 4. Second-check CLI hub failure inside showSurface(): existingChat at index=0 (sticky=true, pinned=true) stays at index=0 with sticky=true & marked fallback!
		hubReg.dispose();
		let ensureCount = 0;
		const flakyHubReg = store.add(registerAntigravityHubEnsurer(async () => {
			ensureCount++;
			return ensureCount === 1 ? 'http://127.0.0.1:55111' : undefined;
		}));
		const existingChat = store.add(inst.createInstance(ChatEditorInput, cliResource, { title: { preferred: 'Nexus-PM' } }));
		const spacerTab = store.add(new class extends EditorInput {
			readonly resource = URI.file('/qa/Nexus/b.ts');
			override get typeId() { return 'test.spacer'; }
			override getName() { return 'b.ts'; }
		}());
		const editors2: EditorInput[] = [existingChat, spacerTab];
		let active2: EditorInput | undefined = existingChat;
		const closed2: EditorInput[] = [];
		const group2OpenCalls: Array<{ editor: EditorInput; index?: number; sticky?: boolean; pinned?: boolean }> = [];
		const group2: Partial<IEditorGroup> & { pageHidden: boolean } = {
			id: 2,
			pageHidden: false,
			get editors() { return editors2; },
			get activeEditor() { return active2; },
			getIndexOfEditor: (e: EditorInput) => editors2.indexOf(e),
			isSticky: (e: EditorInput) => e === existingChat,
			isPinned: (e: EditorInput) => e === existingChat || e === spacerTab,
			openEditor: async (e: EditorInput, opts?: { index?: number; sticky?: boolean; pinned?: boolean }) => {
				group2OpenCalls.push({ editor: e, index: opts?.index, sticky: opts?.sticky, pinned: opts?.pinned });
				if (e === existingChat) {
					active2 = existingChat;
					return { input: existingChat } as never;
				}
				editors2.push(e);
				active2 = e;
				return { input: e } as never;
			},
			closeEditor: async (e: EditorInput) => {
				const idx = editors2.indexOf(e);
				if (idx >= 0) { editors2.splice(idx, 1); }
				closed2.push(e);
				return true;
			},
		};
		const pane2 = store.add(inst.createInstance(AdeExtensionWebviewEditorPane, group2 as IEditorGroup));
		const fakeSessions: Partial<IAdeSessionsService> = {
			openNativeEditor: async () => {
				ensureCount++;
				assert.strictEqual(ensureCount, 1);
				const nativeInput = store.add(inst.createInstance(AdeExtensionWebviewEditorInput, 'antigravity', 'antigravity.panel', 'google.google-antigravity', 'aexus-antigravity', {
					projectId: folder.toString(), session: cliResource.toString(), nativeId: cliId, label: 'Nexus-PM', appDataDir: 'antigravity-cli',
				}));
				await group2.openEditor!(nativeInput); // placed at index 2 (not sticky)
				// showSurface runs second ensure check -> fails -> downgrades cleanly to existingChat in-place!
				await (pane2 as unknown as { showSurface(input: AdeExtensionWebviewEditorInput, token: CancellationToken): Promise<void> }).showSurface(nativeInput, CancellationToken.None);
				return true;
			},
		};
		inst.stub(IEditorGroupsService, {
			groups: [group2 as IEditorGroup],
			activeGroup: group2 as IEditorGroup,
			getGroup: (id: number) => id === 2 ? group2 as IEditorGroup : undefined,
			onDidChangeActiveGroup: Event.None,
		});
		await openAgentSessionInEditor(inst, { activeEditor: active2, closeEditor: async () => undefined } as unknown as IEditorService, {
			resource: cliResource, nativeId: cliId, projectUri: folder, label: 'Nexus-PM', appDataDir: 'antigravity-cli',
		}, fakeSessions as IAdeSessionsService);
		assert.strictEqual(active2, existingChat, 'second-check CLI hub failure must keep original ChatEditorInput open');
		assert.strictEqual(editors2.indexOf(existingChat), 0, 'existingChat must stay at its original index=0');
		const reactivateCall = group2OpenCalls.find(c => c.editor === existingChat);
		assert.ok(reactivateCall, 'downgrade must reactivate existingChat directly without creating a duplicate');
		assert.strictEqual(reactivateCall!.index, undefined, 'downgrade must NOT pass nativeInput index when reactivating existingChat');
		assert.strictEqual(reactivateCall!.sticky, true, 'downgrade must preserve existingChat sticky=true');
		assert.strictEqual(reactivateCall!.pinned, true, 'downgrade must preserve existingChat pinned=true');
		assert.ok(!closed2.includes(existingChat), 'openAgentSessionInEditor must NEVER close original ChatEditorInput after downgrade');
		assert.strictEqual(isExplicitBuiltInChatFallback(existingChat), true, 'reused fallback ChatEditorInput must be marked explicit fallback');
		flakyHubReg.dispose();

		// 5. updateSurface(true) followed immediately by detach() cancels CTS so stale async showSurface does not mount an overlay.
		let resolveGate!: (val: string | undefined) => void;
		const slowHubReg = store.add(registerAntigravityHubEnsurer(() => new Promise<string | undefined>(resolve => { resolveGate = resolve; })));
		let overlaysCreated = 0;
		inst.stub(IWebviewService, {
			createWebviewOverlay: () => {
				overlaysCreated++;
				return new class extends mock<IOverlayWebview>() {
					override claim() { }
					override release() { }
					override setAnchorElement() { }
					override focus() { }
					override dispose() { }
				}();
			},
		});
		const slowInput = store.add(inst.createInstance(AdeExtensionWebviewEditorInput, 'antigravity', 'antigravity.panel', 'google.google-antigravity', 'aexus-antigravity', {
			projectId: folder.toString(), session: cliResource.toString(), nativeId: cliId, label: 'Nexus-PM', appDataDir: 'antigravity-cli',
		}));
		const pane3 = store.add(inst.createInstance(AdeExtensionWebviewEditorPane, group2 as IEditorGroup));
		(pane3 as unknown as { createEditor(el: HTMLElement): void; hasArea: boolean; current: AdeExtensionWebviewEditorInput }).createEditor(document.createElement('div'));
		(pane3 as unknown as { hasArea: boolean; current: AdeExtensionWebviewEditorInput }).hasArea = true;
		(pane3 as unknown as { current: AdeExtensionWebviewEditorInput }).current = slowInput;
		(pane3 as unknown as { updateSurface(v: boolean): void }).updateSurface(true);
		await new Promise<void>(resolve => setTimeout(resolve, 10));
		pane3.clearInput();
		resolveGate('http://127.0.0.1:55111');
		await new Promise<void>(resolve => setTimeout(resolve, 15));
		assert.strictEqual(overlaysCreated, 0, 'cancelled updateSurface CTS must prevent stale async completion from mounting overlay');
		slowHubReg.dispose();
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
		const fakeNative = store.add(new class extends EditorInput {
			readonly resource = URI.from({ scheme: 'aexus-native', authority: 'aexus+bupt208', path: '/demo', query: 'claude', fragment: 'e548a845-1695-4083-9498-a259a24e9214' });
			readonly sessionResource = resource;
			override get typeId() { return 'workbench.input.adeRemote'; }
			override getName() { return 'cyber-VNC'; }
		}());
		const sessionsStub: Partial<IAdeSessionsService> = {
			openNativeEditor: async () => {
				if (!allowNative) { return false; }
				nativeOpened++;
				editors.push(fakeNative);
				active = fakeNative;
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
		editors.splice(0, editors.length, fallbackChat);
		active = fallbackChat;
		await openAgentSessionInEditor(inst, { openEditor: async () => undefined } as unknown as IEditorService, session, sessionsStub as IAdeSessionsService);
		assert.deepStrictEqual(openedInGroup, [fallbackChat]);
	});

	test('openNativeEditor opens Codex immediately without awaiting prepareCodexImages on large rollouts', async () => {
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
		const openedInput = store.add(new class extends EditorInput {
			readonly resource = codexEditorResource(id);
			override get typeId() { return 'test.codexOpened'; }
		}());
		inst.stub(IEditorService, {
			openEditor: (async (input: { resource?: URI }) => {
				if (input.resource) {
					openedResources.push(input.resource.toString());
				}
				return { input: openedInput };
			}) as unknown as IEditorService['openEditor'],
		});

		const startedAt = Date.now();
		const opened = await openNativeEditor(inst, 'aexus-codex', folder, { resource, nativeId: id });
		const elapsedMs = Date.now() - startedAt;

		assert.strictEqual(opened, true);
		assert.strictEqual(prepareCalls, 1);
		assert.deepStrictEqual(openedResources, [codexEditorResource(id).toString()]);
		assert.ok(elapsedMs < 100, `Expected fire-and-forget prepareCodexImages not to block openNativeEditor, took ${elapsedMs}ms`);

		// Cleanly resolve background prepare promise after editor already opened.
		resolvePrepare();
	});

	test('sanitizeCodexConversationId and navigateCodexEditorToConversation reject unsafe IDs, wrong viewTypes, and disposed editors', () => {
		assert.strictEqual(sanitizeCodexConversationId('01a2c1f0-5a72-7000-8000-000000000001'), '01a2c1f0-5a72-7000-8000-000000000001');
		assert.strictEqual(sanitizeCodexConversationId(URI.parse('aexus-codex:/thread-42')), 'thread-42');
		assert.strictEqual(sanitizeCodexConversationId('../escape'), undefined);
		assert.strictEqual(sanitizeCodexConversationId('foo/bar'), undefined);
		assert.strictEqual(sanitizeCodexConversationId('foo?x=1'), undefined);
		assert.strictEqual(sanitizeCodexConversationId('foo#frag'), undefined);
		assert.strictEqual(sanitizeCodexConversationId('..'), undefined);
		assert.strictEqual(sanitizeCodexConversationId(''), undefined);
		assert.strictEqual(sanitizeCodexConversationId(URI.parse('aexus-claude:/thread-42')), undefined);

		const inst = workbenchInstantiationService(undefined, store);
		inst.stub(ICustomEditorService, { getCustomEditorCapabilities: () => undefined });
		const posted: unknown[] = [];
		const mockWebview = {
			postMessage: async (msg: unknown) => { posted.push(msg); return true; },
			dispose: () => { },
		} as unknown as IOverlayWebview;

		const wrongViewType = store.add(inst.createInstance(CustomEditorInput, {
			resource: codexEditorResource('thread-42'),
			viewType: 'other.customEditor',
			preferredName: 'Other',
			webviewTitle: 'Other',
			iconPath: undefined,
		}, mockWebview, {}));
		assert.strictEqual(navigateCodexEditorToConversation(wrongViewType, 'thread-42'), false);
		assert.deepStrictEqual(posted, []);

		const codexInput = store.add(inst.createInstance(CustomEditorInput, {
			resource: codexEditorResource('thread-42'),
			viewType: 'chatgpt.conversationEditor',
			preferredName: 'Codex',
			webviewTitle: 'Codex',
			iconPath: undefined,
		}, mockWebview, {}));
		assert.strictEqual(navigateCodexEditorToConversation(codexInput, '../bad'), false);
		assert.strictEqual(navigateCodexEditorToConversation(codexInput, 'thread-42'), true);
		assert.deepStrictEqual(posted, [{ type: 'navigate-to-route', path: '/local/thread-42' }]);

		codexInput.dispose();
		assert.strictEqual(navigateCodexEditorToConversation(codexInput, 'thread-42'), false);
		assert.strictEqual(posted.length, 1);
	});

	test('openNativeEditor and openAgentSessionInEditor post navigate-to-route when revealing or borrowing Codex tabs', async () => {
		const inst = workbenchInstantiationService(undefined, store);
		inst.stub(ICustomEditorService, { getCustomEditorCapabilities: () => undefined });
		const folder = URI.file('/qa/codex-nav');
		const currentId = '01a2c1f0-5a72-7000-8000-000000000011';
		const hiddenId = '01a2c1f0-5a72-7000-8000-000000000022';
		const currentResource = URI.from({ scheme: 'aexus-codex', path: '/' + currentId });
		const hiddenResource = URI.from({ scheme: 'aexus-codex', path: '/' + hiddenId });

		const currentPosted: unknown[] = [];
		const hiddenPosted: unknown[] = [];
		const makeCodexInput = (id: string, sink: unknown[]) => store.add(inst.createInstance(CustomEditorInput, {
			resource: codexEditorResource(id),
			viewType: 'chatgpt.conversationEditor',
			preferredName: 'Codex',
			webviewTitle: 'Codex',
			iconPath: undefined,
		}, {
			postMessage: async (msg: unknown) => { sink.push(msg); return true; },
			dispose: () => { },
		} as unknown as IOverlayWebview, {}));

		const currentTab = makeCodexInput(currentId, currentPosted);
		const hiddenTab = makeCodexInput(hiddenId, hiddenPosted);

		const makeGroup = (id: number, pageHidden: boolean, initial: EditorInput[]) => {
			const editors = [...initial];
			let active: EditorInput | undefined = editors[0];
			const group: Partial<IEditorGroup> & { pageHidden: boolean; editors: EditorInput[]; activeEditor: EditorInput | undefined } = {
				id,
				pageHidden,
				editors,
				get activeEditor() { return active; },
				set activeEditor(v) { active = v; },
				getIndexOfEditor: (e: EditorInput) => editors.indexOf(e),
				openEditor: async (e: EditorInput, opts?: { index?: number; inactive?: boolean }) => {
					if (!editors.includes(e)) {
						const idx = typeof opts?.index === 'number' ? opts.index : editors.length;
						editors.splice(idx, 0, e);
					}
					if (!opts?.inactive) { active = e; }
					return undefined;
				},
				moveEditor: (e: EditorInput, target: IEditorGroup, opts?: { index?: number }) => {
					const idx = editors.indexOf(e);
					if (idx >= 0) { editors.splice(idx, 1); }
					const targetArr = target as unknown as { editors: EditorInput[]; activeEditor: EditorInput | undefined };
					const tIdx = typeof opts?.index === 'number' ? opts.index : targetArr.editors.length;
					targetArr.editors.splice(tIdx, 0, e);
					targetArr.activeEditor = e;
					return true;
				},
			};
			return group;
		};

		const currentGroup = makeGroup(1, false, [currentTab]);
		const hiddenGroup = makeGroup(2, true, [hiddenTab]);

		inst.stub(ICommandService, {
			executeCommand: async () => undefined,
		});
		inst.stub(IExtensionService, {
			getExtension: (async () => ({ identifier: { value: 'openai.chatgpt', _lower: 'openai.chatgpt' }, extensionLocation: URI.file('/ext/codex') })) as unknown as IExtensionService['getExtension'],
			activateById: async () => undefined,
		});
		inst.stub(IProjectNavigationService, { bindCodingAgentProject: () => { } });
		inst.stub(INotificationService, { warn: () => { }, error: () => { }, status: () => ({ close: () => { } }) });
		inst.stub(IAdeSessionsService, {
			onDidChangeEngines: Event.None,
			onDidRenameSession: Event.None,
			getEngineName: () => 'Codex',
			getIcon: () => undefined,
			getSessionTitle: () => 'Codex Thread',
			openNativeEditor: async () => false,
		});
		inst.stub(IEditorGroupsService, {
			groups: [currentGroup as unknown as IEditorGroup, hiddenGroup as unknown as IEditorGroup],
			activeGroup: currentGroup as unknown as IEditorGroup,
		});
		const editorServiceStub = {
			editors: [currentTab, hiddenTab],
			openEditor: async () => undefined,
		} as unknown as IEditorService;
		inst.stub(IEditorService, editorServiceStub);

		// 1. openNativeEditor on already-open current-page Codex tab posts navigate-to-route.
		assert.strictEqual(await openNativeEditor(inst, 'aexus-codex', folder, { resource: currentResource, nativeId: currentId }), true);
		assert.deepStrictEqual(currentPosted, [{ type: 'navigate-to-route', path: `/local/${currentId}` }]);

		// 2. openAgentSessionInEditor (Right Sidebar / OmniJump path, even without nativeId) posts navigate-to-route.
		await openAgentSessionInEditor(inst, editorServiceStub, { resource: currentResource, label: 'Current Codex' }, inst.invokeFunction(a => a.get(IAdeSessionsService)));
		assert.strictEqual(currentPosted.length, 2);
		assert.deepStrictEqual(currentPosted[1], { type: 'navigate-to-route', path: `/local/${currentId}` });

		// 3. Unmaterialized session click does NOT navigate to a placeholder ID.
		await openAgentSessionInEditor(inst, editorServiceStub, { resource: currentResource, label: 'Draft', unmaterialized: true }, inst.invokeFunction(a => a.get(IAdeSessionsService)));
		assert.strictEqual(currentPosted.length, 2);

		// 4. openAgentSessionInEditor borrowing a hidden-page Codex tab posts navigate-to-route.
		await openAgentSessionInEditor(inst, editorServiceStub, { resource: hiddenResource, label: 'Hidden Codex', projectUri: folder, engineId: 'aexus-codex', nativeId: hiddenId }, inst.invokeFunction(a => a.get(IAdeSessionsService)));
		assert.strictEqual(currentGroup.editors.includes(hiddenTab), true);
		assert.deepStrictEqual(hiddenPosted, [{ type: 'navigate-to-route', path: `/local/${hiddenId}` }]);
		for (const ed of hiddenGroup.editors) {
			if (ed instanceof AdePageTab) {
				store.add(ed);
			}
		}

		// 5. openNativeEditor borrowing a hidden-page Codex tab also posts navigate-to-route.
		const hiddenId2 = '01a2c1f0-5a72-7000-8000-000000000033';
		const hiddenResource2 = URI.from({ scheme: 'aexus-codex', path: '/' + hiddenId2 });
		const hiddenPosted2: unknown[] = [];
		const hiddenTab2 = makeCodexInput(hiddenId2, hiddenPosted2);
		hiddenGroup.editors.push(hiddenTab2);
		assert.strictEqual(await openNativeEditor(inst, 'aexus-codex', folder, { resource: hiddenResource2, nativeId: hiddenId2 }), true);
		assert.strictEqual(currentGroup.editors.includes(hiddenTab2), true);
		assert.deepStrictEqual(hiddenPosted2, [{ type: 'navigate-to-route', path: `/local/${hiddenId2}` }]);
		for (const ed of hiddenGroup.editors) {
			if (ed instanceof AdePageTab) {
				store.add(ed);
			}
		}
	});

	test('vscode.open and vscode.openWith post navigate-to-route when revealing or borrowing existing Codex editors', async () => {
		const inst = workbenchInstantiationService(undefined, store);
		inst.stub(ICustomEditorService, { getCustomEditorCapabilities: () => undefined });

		const activeId = '01a2c1f0-5a72-7000-8000-0000000000aa';
		const boundId = '01a2c1f0-5a72-7000-8000-0000000000bb';
		const hiddenId = '01a2c1f0-5a72-7000-8000-0000000000cc';

		const activePosted: unknown[] = [];
		const boundPosted: unknown[] = [];
		const hiddenPosted: unknown[] = [];

		const activeTab = store.add(inst.createInstance(CustomEditorInput, {
			resource: codexEditorResource(activeId),
			viewType: 'chatgpt.conversationEditor',
			preferredName: 'Active Codex',
			webviewTitle: 'Active Codex',
			iconPath: undefined,
		}, {
			postMessage: async (msg: unknown) => { activePosted.push(msg); return true; },
			dispose: () => { },
		} as unknown as IOverlayWebview, {}));

		const boundNewTab = store.add(inst.createInstance(CustomEditorInput, {
			resource: URI.parse('openai-codex://route/extension/panel/new#99999999-aaaa-bbbb-cccc-dddddddddddd'),
			viewType: 'chatgpt.conversationEditor',
			preferredName: 'Bound Codex',
			webviewTitle: 'Bound Codex',
			iconPath: undefined,
		}, {
			postMessage: async (msg: unknown) => { boundPosted.push(msg); return true; },
			dispose: () => { },
		} as unknown as IOverlayWebview, {}));
		boundNewTab.agentSessionResource = URI.from({ scheme: 'aexus-codex', path: '/' + boundId });

		const hiddenTab = store.add(inst.createInstance(CustomEditorInput, {
			resource: codexEditorResource(hiddenId),
			viewType: 'chatgpt.conversationEditor',
			preferredName: 'Hidden Codex',
			webviewTitle: 'Hidden Codex',
			iconPath: undefined,
		}, {
			postMessage: async (msg: unknown) => { hiddenPosted.push(msg); return true; },
			dispose: () => { },
		} as unknown as IOverlayWebview, {}));

		const openedInVisible: EditorInput[] = [];
		const movedEditors: EditorInput[] = [];
		const visibleGroup = {
			id: 1,
			pageHidden: false,
			editors: [activeTab, boundNewTab] as EditorInput[],
			activeEditor: activeTab as EditorInput | undefined,
			getIndexOfEditor: (e: EditorInput) => visibleGroup.editors.indexOf(e),
			openEditor: async (e: EditorInput) => {
				openedInVisible.push(e);
				visibleGroup.activeEditor = e;
				return undefined;
			},
		};
		const hiddenGroup = {
			id: 2,
			pageHidden: true,
			editors: [hiddenTab] as EditorInput[],
			activeEditor: hiddenTab as EditorInput | undefined,
			getIndexOfEditor: (e: EditorInput) => hiddenGroup.editors.indexOf(e),
			moveEditor: (e: EditorInput, target: IEditorGroup) => {
				movedEditors.push(e);
				const idx = hiddenGroup.editors.indexOf(e);
				if (idx >= 0) { hiddenGroup.editors.splice(idx, 1); }
				const tgt = target as unknown as typeof visibleGroup;
				tgt.editors.push(e);
				tgt.activeEditor = e;
				return true;
			},
		};

		const borrowCalls: URI[] = [];
		let borrowSucceeds = true;
		const groupsServiceStub = {
			groups: [visibleGroup as unknown as IEditorGroup, hiddenGroup as unknown as IEditorGroup],
			activeGroup: visibleGroup as unknown as IEditorGroup,
		} as unknown as IEditorGroupsService;
		const editorServiceStub = {
			findEditors: () => [],
			openEditor: async () => undefined,
		} as unknown as IEditorService;
		inst.stub(IEditorGroupsService, groupsServiceStub);
		inst.stub(IEditorService, editorServiceStub);
		inst.stub(ICommandService, {
			executeCommand: async <T>(cmd: string, arg?: unknown) => {
				if (cmd === '_aexus.borrowSessionEditor' && URI.isUri(arg)) {
					borrowCalls.push(arg);
					if (borrowSucceeds) {
						hiddenGroup.moveEditor(hiddenTab, visibleGroup as unknown as IEditorGroup);
						return true as T;
					}
					return false as T;
				}
				return undefined as T;
			},
		});

		// 1. vscode.open against already-active Codex tab posts navigate-to-route (preserving non-host query).
		assert.strictEqual(await inst.invokeFunction(accessor => tryHandleExistingCodexOpen(accessor, groupsServiceStub, URI.parse(`openai-codex://route/local/${activeId}?from=chats`))), true);
		assert.deepStrictEqual(openedInVisible, [activeTab]);
		assert.deepStrictEqual(activePosted, [{ type: 'navigate-to-route', path: `/local/${activeId}?from=chats` }]);

		// 2. preserveFocus=true on vscode.open AND vscode.openWith (both as 3rd-arg options object and as optionsArg,
		//    on both current-page and hidden-page tabs) returns early without borrowing, stealing focus, or posting navigate-to-route.
		assert.strictEqual(await inst.invokeFunction(accessor => tryHandleExistingCodexOpen(accessor, groupsServiceStub, codexEditorResource(activeId), { preserveFocus: true })), true);
		assert.strictEqual(await inst.invokeFunction(accessor => tryHandleExistingCodexOpenWith(accessor, editorServiceStub, groupsServiceStub, codexEditorResource(activeId), 'chatgpt.conversationEditor', { preserveFocus: true, pinned: false })), true);
		assert.strictEqual(await inst.invokeFunction(accessor => tryHandleExistingCodexOpenWith(accessor, editorServiceStub, groupsServiceStub, codexEditorResource(hiddenId), 'chatgpt.conversationEditor', { preserveFocus: true, pinned: false })), true);
		assert.strictEqual(await inst.invokeFunction(accessor => tryHandleExistingCodexOpenWith(accessor, editorServiceStub, groupsServiceStub, codexEditorResource(hiddenId), 'chatgpt.conversationEditor', undefined, { preserveFocus: true })), true);
		assert.strictEqual(activePosted.length, 1);
		assert.strictEqual(openedInVisible.length, 1);
		assert.strictEqual(borrowCalls.length, 0, 'preserveFocus openWith must never borrow hidden-page Codex tabs');
		assert.strictEqual(hiddenPosted.length, 0);

		// 3. vscode.openWith against dynamically-bound /extension/panel/new tab posts navigate-to-route.
		assert.strictEqual(await inst.invokeFunction(accessor => tryHandleExistingCodexOpenWith(accessor, editorServiceStub, groupsServiceStub, codexEditorResource(boundId), 'chatgpt.conversationEditor')), true);
		assert.strictEqual(openedInVisible.at(-1), boundNewTab);
		assert.deepStrictEqual(boundPosted, [{ type: 'navigate-to-route', path: `/local/${boundId}` }]);

		// 4. vscode.open against hidden-page Codex tab borrows it and posts navigate-to-route.
		assert.strictEqual(await inst.invokeFunction(accessor => tryHandleExistingCodexOpen(accessor, groupsServiceStub, codexEditorResource(hiddenId))), true);
		assert.strictEqual(borrowCalls.length, 1);
		assert.strictEqual(borrowCalls[0].toString(), `aexus-codex:/${hiddenId}`);
		assert.deepStrictEqual(hiddenPosted, [{ type: 'navigate-to-route', path: `/local/${hiddenId}` }]);

		// 5. Fallback moveEditor path when _aexus.borrowSessionEditor returns false still moves & posts navigate-to-route.
		borrowSucceeds = false;
		const hiddenIdx = visibleGroup.editors.indexOf(hiddenTab);
		if (hiddenIdx >= 0) { visibleGroup.editors.splice(hiddenIdx, 1); }
		hiddenGroup.editors.push(hiddenTab);
		movedEditors.length = 0;
		assert.strictEqual(await inst.invokeFunction(accessor => tryHandleExistingCodexOpen(accessor, groupsServiceStub, codexEditorResource(hiddenId))), true);
		assert.deepStrictEqual(movedEditors, [hiddenTab]);
		assert.strictEqual(hiddenPosted.length, 2);
		assert.deepStrictEqual(hiddenPosted[1], { type: 'navigate-to-route', path: `/local/${hiddenId}` });

		// 6. Malformed/traversal Codex URIs are ignored cleanly.
		assert.strictEqual(await inst.invokeFunction(accessor => tryHandleExistingCodexOpen(accessor, groupsServiceStub, URI.parse('openai-codex://route/local/../escape'))), false);
	});

	test('cold/reviving Codex webview defers postMessage until ready, ignores vscode-capn-rpc-connect, and coalesces 20 superseding navigations into 1 send', async () => {
		const inst = workbenchInstantiationService(undefined, store);
		inst.stub(ICustomEditorService, { getCustomEditorCapabilities: () => undefined });
		const onMessage = store.add(new Emitter<{ readonly message: unknown; readonly transfer: readonly ArrayBuffer[] }>());
		const posted: unknown[] = [];
		const mockWebview = {
			onMessage: onMessage.event,
			postMessage: async (msg: unknown) => { posted.push(msg); return true; },
			dispose: () => { },
		} as unknown as IOverlayWebview;

		const tab = store.add(inst.createInstance(CustomEditorInput, {
			resource: URI.parse('openai-codex://route/local/01a2c1f0-5a72-7000-8000-000000000001?hostId=remote-1&threadAccess=readonly&ignored=1'),
			viewType: 'chatgpt.conversationEditor',
			preferredName: 'Codex',
			webviewTitle: 'Codex',
			iconPath: undefined,
		}, mockWebview, {}));

		// Cold webview: 20 superseding navigations emit ZERO early postMessage calls (no _firstLoadPendingMessages flood).
		for (let i = 1; i <= 20; i++) {
			const id = `01a2c1f0-5a72-7000-8000-${String(i).padStart(12, '0')}`;
			assert.strictEqual(navigateCodexEditorToConversation(tab, id), true);
		}
		assert.strictEqual(posted.length, 0, 'cold webview must not flood postMessage before React mounts');

		// Pre-mount transport messages must NOT mark ready or consume replay.
		onMessage.fire({ message: { type: 'vscode-capn-rpc-connect', sessionId: 'sess-1' }, transfer: [] });
		onMessage.fire({ message: { type: 'chunked-message-ack', transferId: 't-1', sequence: 1 }, transfer: [] });
		onMessage.fire({ message: { type: 'log-message', level: 'info', message: 'booting' }, transfer: [] });
		assert.strictEqual(posted.length, 0, 'pre-mount messages must not trigger navigate-to-route');

		// Exact mounted-app `ready` signal arriving BEFORE 50ms cancels the coalesced timer and delivers ONLY 1 send.
		onMessage.fire({ message: { type: 'ready' }, transfer: [] });
		await new Promise(resolve => setTimeout(resolve, 75));
		assert.deepStrictEqual(posted, [
			{ type: 'navigate-to-route', path: '/local/01a2c1f0-5a72-7000-8000-000000000020?hostId=remote-1&threadAccess=readonly' },
		]);

		// Late-attached already-mounted webview (no `ready` emitted after attach): 20 rapid clicks coalesce into 1 send at 50ms!
		resetCodexWebviewReady(mockWebview);
		const latePostedStart = posted.length;
		for (let i = 1; i <= 20; i++) {
			const id = `01a2c1f0-5a72-7000-8000-10000000${String(i).padStart(4, '0')}`;
			assert.strictEqual(navigateCodexEditorToConversation(tab, id), true);
		}
		assert.strictEqual(posted.length, latePostedStart, 'must not flood immediately before 50ms coalesce window');
		await new Promise(resolve => setTimeout(resolve, 75));
		assert.strictEqual(posted.length, latePostedStart + 1, '20 superseding clicks must coalesce into 1 send after 50ms');
		assert.deepStrictEqual(posted[latePostedStart], {
			type: 'navigate-to-route',
			path: '/local/01a2c1f0-5a72-7000-8000-100000000020?hostId=remote-1&threadAccess=readonly',
		});

		// If the webview really was cold and emits `ready` after 50ms, it replays the latest route ONCE, then disarms.
		onMessage.fire({ message: { type: 'ready' }, transfer: [] });
		assert.strictEqual(posted.length, latePostedStart + 2);
		assert.deepStrictEqual(posted[latePostedStart + 1], {
			type: 'navigate-to-route',
			path: '/local/01a2c1f0-5a72-7000-8000-100000000020?hostId=remote-1&threadAccess=readonly',
		});

		// Late-attached already-mounted webview: after the 50ms send delivers, a later non-`ready` post-mount message
		// (e.g. `show-diff` or `thread-prewarm-start`) must mark ready and disarm WITHOUT replaying the stale route!
		resetCodexWebviewReady(mockWebview);
		const staleStart = posted.length;
		assert.strictEqual(navigateCodexEditorToConversation(tab, '01a2c1f0-5a72-7000-8000-200000000001'), true);
		await new Promise(resolve => setTimeout(resolve, 75));
		assert.strictEqual(posted.length, staleStart + 1);
		onMessage.fire({ message: { type: 'show-diff', conversationId: '01a2c1f0-5a72-7000-8000-200000000099' }, transfer: [] });
		assert.strictEqual(posted.length, staleStart + 1, 'post-50ms show-diff must disarm without replaying stale route');
		onMessage.fire({ message: { type: 'ready' }, transfer: [] });
		assert.strictEqual(posted.length, staleStart + 1, 'disarmed listener must not replay on subsequent ready');

		const afterReadyCount = posted.length;
		onMessage.fire({ message: { type: 'ready' }, transfer: [] });
		assert.strictEqual(posted.length, afterReadyCount, 'subsequent ready messages must not replay again');

		// Already-ready webview sends immediately ONCE with no replay on next inbound message.
		assert.strictEqual(navigateCodexEditorToConversation(tab, '01a2c1f0-5a72-7000-8000-000000000021'), true);
		assert.strictEqual(posted.length, afterReadyCount + 1);
		onMessage.fire({ message: { type: 'ready' }, transfer: [] });
		assert.strictEqual(posted.length, afterReadyCount + 1);

		// After HTML reload resets readiness, editorCommands path also defers until `ready` and ignores `vscode-capn-rpc-connect`.
		resetCodexWebviewReady(mockWebview);
		const beforeCmdCount = posted.length;
		const group = {
			id: 1,
			pageHidden: false,
			editors: [tab] as EditorInput[],
			activeEditor: tab as EditorInput | undefined,
			getIndexOfEditor: (e: EditorInput) => group.editors.indexOf(e),
			openEditor: async () => undefined,
		};
		const groupsStub = { groups: [group as unknown as IEditorGroup], activeGroup: group as unknown as IEditorGroup } as unknown as IEditorGroupsService;
		inst.stub(IEditorGroupsService, groupsStub);
		assert.strictEqual(await inst.invokeFunction(accessor => tryHandleExistingCodexOpen(accessor, groupsStub, URI.parse('openai-codex://route/local/01a2c1f0-5a72-7000-8000-000000000001?hostId=remote-1&threadAccess=readonly'))), true);
		assert.strictEqual(posted.length, beforeCmdCount);
		onMessage.fire({ message: { type: 'vscode-capn-rpc-connect', sessionId: 'sess-2' }, transfer: [] });
		assert.strictEqual(posted.length, beforeCmdCount);
		onMessage.fire({ message: { type: 'ready' }, transfer: [] });
		assert.strictEqual(posted.length, beforeCmdCount + 1);
		assert.deepStrictEqual(posted[beforeCmdCount], { type: 'navigate-to-route', path: '/local/01a2c1f0-5a72-7000-8000-000000000001?hostId=remote-1&threadAccess=readonly' });
	});

	test('provisional drafts skip navigation, AdePageTab placeholder reveal navigates active live Codex tab, and OmniJump navigates Codex editors', async () => {
		const inst = workbenchInstantiationService(undefined, store);
		inst.stub(ICustomEditorService, { getCustomEditorCapabilities: () => undefined });
		const folder = URI.file('/qa/provisional-test');
		const id = '01a2c1f0-5a72-7000-8000-0000000000d1';
		const sessionRes = URI.from({ scheme: 'aexus-codex', path: '/' + id });
		const posted: unknown[] = [];
		const liveCodex = store.add(inst.createInstance(CustomEditorInput, {
			resource: URI.parse(`openai-codex://route/local/${id}?hostId=cloud-1`),
			viewType: 'chatgpt.conversationEditor',
			preferredName: 'Live Codex',
			webviewTitle: 'Live Codex',
			iconPath: undefined,
		}, {
			postMessage: async (msg: unknown) => { posted.push(msg); return true; },
			dispose: () => { },
		} as unknown as IOverlayWebview, {}));
		markCodexWebviewReady(liveCodex.webview);

		inst.stub(IAdeSessionsService, {
			onDidChangeEngines: Event.None,
			onDidRenameSession: Event.None,
			getEngineName: () => 'Codex',
			getIcon: () => undefined,
			getSessionTitle: () => 'Live Codex',
			openNativeEditor: async () => false,
		});

		const placeholder = store.add(inst.createInstance(AdePageTab, {
			resource: sessionRes,
			label: 'Live Codex',
			engineId: 'aexus-codex',
			projectUri: folder,
			nativeId: id,
			codexHostQuery: 'hostId=cloud-1',
		}));

		const currentGroup = {
			id: 1,
			pageHidden: false,
			editors: [placeholder] as EditorInput[],
			activeEditor: placeholder as EditorInput | undefined,
			getIndexOfEditor: (e: EditorInput) => currentGroup.editors.indexOf(e),
			openEditor: async (e: EditorInput) => {
				// Simulate AdePages loader synchronously replacing AdePageTab with borrowed liveCodex.
				if (e === placeholder) {
					currentGroup.editors = [liveCodex];
					currentGroup.activeEditor = liveCodex;
				} else {
					currentGroup.activeEditor = e;
				}
				return undefined;
			},
		};
		const groupsStub = {
			groups: [currentGroup as unknown as IEditorGroup],
			activeGroup: currentGroup as unknown as IEditorGroup,
		} as unknown as IEditorGroupsService;
		const editorServiceStub = {
			editors: [liveCodex],
			openEditor: async () => ({ input: liveCodex }),
		} as unknown as IEditorService;

		inst.stub(IEditorGroupsService, groupsStub);
		inst.stub(IEditorService, editorServiceStub);
		inst.stub(ICommandService, { executeCommand: async () => undefined });
		inst.stub(IExtensionService, {
			getExtension: (async () => ({ identifier: { value: 'openai.chatgpt', _lower: 'openai.chatgpt' }, extensionLocation: URI.file('/ext/codex') })) as unknown as IExtensionService['getExtension'],
			activateById: async () => undefined,
		});
		inst.stub(IProjectNavigationService, { bindCodingAgentProject: () => { } });
		inst.stub(INotificationService, { warn: () => { }, error: () => { }, status: () => ({ close: () => { } }) });

		// 1. Provisional session must NOT navigate in openAgentSessionInEditor or openNativeEditor.
		await openAgentSessionInEditor(inst, editorServiceStub, { resource: sessionRes, label: 'Draft', nativeId: id, provisional: true, codexHostQuery: 'hostId=cloud-1' }, inst.invokeFunction(a => a.get(IAdeSessionsService)));
		assert.strictEqual(posted.length, 0, 'provisional session must not send navigate-to-route');

		assert.strictEqual(await openNativeEditor(inst, 'aexus-codex', folder, { resource: sessionRes, nativeId: id, provisional: true, codexHostQuery: 'hostId=cloud-1' }), true);
		assert.strictEqual(posted.length, 0, 'openNativeEditor must not navigate provisional draft when info is unresolved');

		// 2. Materialized click on current-page AdePageTab placeholder navigates the live active Codex tab (preserving hostId).
		currentGroup.editors = [placeholder];
		currentGroup.activeEditor = placeholder;
		await openAgentSessionInEditor(inst, editorServiceStub, { resource: sessionRes, label: 'Live Codex', nativeId: id, codexHostQuery: 'hostId=cloud-1' }, inst.invokeFunction(a => a.get(IAdeSessionsService)));
		assert.deepStrictEqual(posted, [{ type: 'navigate-to-route', path: `/local/${id}?hostId=cloud-1` }]);

		// 3. OmniJump / Open Files item navigates the Codex editor (preserving hostId) and ignores unbound drafts.
		const draftPosted: unknown[] = [];
		const draftCodex = store.add(inst.createInstance(CustomEditorInput, {
			resource: URI.parse('openai-codex://route/extension/panel/new#draft-omni'),
			viewType: 'chatgpt.conversationEditor',
			preferredName: 'Codex Draft',
			webviewTitle: 'Codex Draft',
			iconPath: undefined,
		}, {
			postMessage: async (msg: unknown) => { draftPosted.push(msg); return true; },
			dispose: () => { },
		} as unknown as IOverlayWebview, {}));
		const omniEditorService = {
			editors: [liveCodex, draftCodex],
			openEditor: async (input: { resource: URI }) => ({ input: input.resource.toString() === liveCodex.resource.toString() ? liveCodex : draftCodex }),
		} as unknown as IEditorService;
		const items = buildOmniJumpItems('/', undefined, undefined, omniEditorService, { getWorkspace: () => ({ folders: [] }) } as unknown as IWorkspaceContextService, undefined, []);
		const liveItem = items.find((item): item is typeof item & { run: (side: boolean) => Promise<void> } => 'kind' in item && item.kind === 'editor' && item.label === '/Live Codex');
		const draftItem = items.find((item): item is typeof item & { run: (side: boolean) => Promise<void> } => 'kind' in item && item.kind === 'editor' && item.label === '/Codex Draft');
		assert.ok(liveItem && draftItem);
		await liveItem.run(false);
		assert.strictEqual(posted.length, 2);
		assert.deepStrictEqual(posted[1], { type: 'navigate-to-route', path: `/local/${id}?hostId=cloud-1` });
		await draftItem.run(false);
		assert.strictEqual(draftPosted.length, 0);
	});

	test('findOpenCodexEditor prioritizes live agentSessionResource, isolates hostId/threadAccess, and returns false on disposed editors', async () => {
		const inst = workbenchInstantiationService(undefined, store);
		inst.stub(ICustomEditorService, { getCustomEditorCapabilities: () => undefined });
		const oldId = '01a2c1f0-5a72-7000-8000-0000000000e1';
		const liveId = '01a2c1f0-5a72-7000-8000-0000000000e2';
		const remoteId = '01a2c1f0-5a72-7000-8000-0000000000e3';
		const disposedId = '01a2c1f0-5a72-7000-8000-0000000000e4';

		const reboundPosted: unknown[] = [];
		const reboundTab = store.add(inst.createInstance(CustomEditorInput, {
			resource: codexEditorResource(oldId),
			viewType: 'chatgpt.conversationEditor',
			preferredName: 'Rebound',
			webviewTitle: 'Rebound',
			iconPath: undefined,
		}, {
			postMessage: async (msg: unknown) => { reboundPosted.push(msg); return true; },
			dispose: () => { },
		} as unknown as IOverlayWebview, {}));
		markCodexWebviewReady(reboundTab.webview);
		// Live binding moved from oldId -> liveId while resource is still stale /local/oldId.
		reboundTab.agentSessionResource = URI.from({ scheme: 'aexus-codex', path: '/' + liveId });

		const remotePosted: unknown[] = [];
		const remoteTab = store.add(inst.createInstance(CustomEditorInput, {
			resource: URI.parse(`openai-codex://route/local/${remoteId}?hostId=host-a&threadAccess=rw`),
			viewType: 'chatgpt.conversationEditor',
			preferredName: 'Remote',
			webviewTitle: 'Remote',
			iconPath: undefined,
		}, {
			postMessage: async (msg: unknown) => { remotePosted.push(msg); return true; },
			dispose: () => { },
		} as unknown as IOverlayWebview, {}));
		markCodexWebviewReady(remoteTab.webview);

		const disposedDuringOpenTab = store.add(inst.createInstance(CustomEditorInput, {
			resource: codexEditorResource(disposedId),
			viewType: 'chatgpt.conversationEditor',
			preferredName: 'Disposing',
			webviewTitle: 'Disposing',
			iconPath: undefined,
		}, {
			postMessage: async () => true,
			dispose: () => { },
		} as unknown as IOverlayWebview, {}));

		const group = {
			id: 1,
			pageHidden: false,
			editors: [reboundTab, remoteTab, disposedDuringOpenTab] as EditorInput[],
			activeEditor: reboundTab as EditorInput | undefined,
			getIndexOfEditor: (e: EditorInput) => group.editors.indexOf(e),
			openEditor: async (e: EditorInput) => {
				if (e === disposedDuringOpenTab) {
					disposedDuringOpenTab.dispose();
				}
				return undefined;
			},
		};
		const groupsStub = { groups: [group as unknown as IEditorGroup], activeGroup: group as unknown as IEditorGroup } as unknown as IEditorGroupsService;
		const editorServiceStub = { findEditors: () => [], openEditor: async () => undefined } as unknown as IEditorService;
		inst.stub(IEditorGroupsService, groupsStub);
		inst.stub(IEditorService, editorServiceStub);
		inst.stub(ICommandService, { executeCommand: async <T>() => false as T });

		// 1. Live binding takes precedence over stale resource URI.
		assert.strictEqual(await inst.invokeFunction(accessor => tryHandleExistingCodexOpen(accessor, groupsStub, codexEditorResource(oldId))), false, 'stale resource must not hijack rebound tab');
		assert.strictEqual(await inst.invokeFunction(accessor => tryHandleExistingCodexOpen(accessor, groupsStub, codexEditorResource(liveId))), true);
		assert.deepStrictEqual(reboundPosted, [{ type: 'navigate-to-route', path: `/local/${liveId}` }]);

		// 2. Conflicting hostId or threadAccess does NOT match; matching hostId & threadAccess DOES match.
		assert.strictEqual(await inst.invokeFunction(accessor => tryHandleExistingCodexOpen(accessor, groupsStub, URI.parse(`openai-codex://route/local/${remoteId}?hostId=host-b&threadAccess=rw`))), false);
		assert.strictEqual(await inst.invokeFunction(accessor => tryHandleExistingCodexOpen(accessor, groupsStub, URI.parse(`openai-codex://route/local/${remoteId}?hostId=host-a&threadAccess=ro`))), false);
		assert.strictEqual(await inst.invokeFunction(accessor => tryHandleExistingCodexOpen(accessor, groupsStub, URI.parse(`openai-codex://route/local/${remoteId}`))), false);
		assert.strictEqual(await inst.invokeFunction(accessor => tryHandleExistingCodexOpen(accessor, groupsStub, URI.parse(`openai-codex://route/local/${remoteId}?hostId=host-a&threadAccess=rw&tab=diff`))), true);
		assert.deepStrictEqual(remotePosted, [{ type: 'navigate-to-route', path: `/local/${remoteId}?hostId=host-a&threadAccess=rw&tab=diff` }]);

		// 3. Editor disposed during openEditor returns false (falls through instead of swallowing); already-disposed editor is skipped.
		assert.strictEqual(await inst.invokeFunction(accessor => tryHandleExistingCodexOpen(accessor, groupsStub, codexEditorResource(disposedId))), false);
		assert.strictEqual(await inst.invokeFunction(accessor => tryHandleExistingCodexOpenWith(accessor, editorServiceStub, groupsStub, codexEditorResource(disposedId), 'chatgpt.conversationEditor')), false);
	});

	test('unresolved provisional draft opens /extension/panel/new (never navigated by OmniJump), hidden Host B borrow preserves Host B, and disposed openNativeEditor falls through', async () => {
		const inst = workbenchInstantiationService(undefined, store);
		inst.stub(ICustomEditorService, { getCustomEditorCapabilities: () => undefined });
		const folder = URI.file('/qa/round2-counterexamples');

		// 1. Unresolved provisional draft opens /extension/panel/new and OmniJump must NOT navigate it.
		const draftId = '01a2c1f0-5a72-7000-8000-0000000000fa';
		const draftRes = URI.from({ scheme: 'aexus-codex', path: '/' + draftId });
		const draftPosted: unknown[] = [];
		const openedDraftTab = store.add(inst.createInstance(CustomEditorInput, {
			resource: URI.parse('openai-codex://route/extension/panel/new#provisional-panel'),
			viewType: 'chatgpt.conversationEditor',
			preferredName: 'Provisional Draft',
			webviewTitle: 'Provisional Draft',
			iconPath: undefined,
		}, {
			postMessage: async (msg: unknown) => { draftPosted.push(msg); return true; },
			dispose: () => { },
		} as unknown as IOverlayWebview, {}));
		markCodexWebviewReady(openedDraftTab.webview);

		const openedNewResources: URI[] = [];
		const emptyGroup = {
			id: 1,
			pageHidden: false,
			editors: [] as EditorInput[],
			activeEditor: undefined as EditorInput | undefined,
			openEditor: async (e: EditorInput) => {
				if (!emptyGroup.editors.includes(e)) { emptyGroup.editors.push(e); }
				emptyGroup.activeEditor = e;
				return undefined;
			},
		};
		inst.stub(IEditorGroupsService, { groups: [emptyGroup as unknown as IEditorGroup], activeGroup: emptyGroup as unknown as IEditorGroup });
		inst.stub(IExtensionService, {
			getExtension: (async () => ({ identifier: { value: 'openai.chatgpt', _lower: 'openai.chatgpt' }, extensionLocation: URI.file('/ext/codex') })) as unknown as IExtensionService['getExtension'],
			activateById: async () => undefined,
		});
		inst.stub(IProjectNavigationService, { bindCodingAgentProject: () => { } });
		inst.stub(INotificationService, { warn: () => { }, error: () => { }, status: () => ({ close: () => { } }) });
		inst.stub(ICommandService, { executeCommand: async () => undefined });
		const editorServiceStub = {
			editors: [openedDraftTab],
			openEditor: async (input: { resource?: URI }) => {
				if (input.resource) { openedNewResources.push(input.resource); }
				if (!emptyGroup.editors.includes(openedDraftTab)) { emptyGroup.editors.push(openedDraftTab); }
				emptyGroup.activeEditor = openedDraftTab;
				return { input: openedDraftTab };
			},
		} as unknown as IEditorService;
		inst.stub(IEditorService, editorServiceStub);

		assert.strictEqual(await openNativeEditor(inst, 'aexus-codex', folder, { resource: draftRes, nativeId: draftId, provisional: true }), true);
		assert.strictEqual(openedNewResources.length, 1);
		assert.strictEqual(openedNewResources[0].path, '/extension/panel/new', 'unresolved provisional draft must open /extension/panel/new, never /local/<placeholder>');
		assert.strictEqual(openedDraftTab.agentSessionResource, undefined, 'provisional/unmaterialized draft must NOT bind placeholder UUID onto agentSessionResource');
		assert.strictEqual(nativeSessionResource(openedDraftTab)?.toString(), draftRes.toString(), 'in-memory nativeSessionResource must still resolve provisional draft for tab deduplication');

		// Reopening the same provisional draft deduplicates to the existing tab (0 additional openEditor calls, 0 navigate-to-route sends).
		assert.strictEqual(await openNativeEditor(inst, 'aexus-codex', folder, { resource: draftRes, nativeId: draftId, provisional: true }), true);
		assert.strictEqual(openedNewResources.length, 1, 'reopening the same provisional draft must deduplicate to 1 tab');
		assert.strictEqual(draftPosted.length, 0);

		const omniItems = buildOmniJumpItems('/', undefined, undefined, editorServiceStub, { getWorkspace: () => ({ folders: [] }) } as unknown as IWorkspaceContextService, undefined, []);
		const draftItem = omniItems.find((item): item is typeof item & { run: (side: boolean) => Promise<void> } => 'kind' in item && item.kind === 'editor' && item.label === '/Provisional Draft');
		assert.ok(draftItem);
		await draftItem.run(false);
		assert.strictEqual(draftPosted.length, 0, 'OmniJump must not post navigate-to-route on a provisional draft');

		// 1b. Late reload without AdeNativeSessionBinder: shared readiness tracker resets readiness on onDidChangeHtml
		//     so the next navigation queues until the reloaded webview emits `ready`.
		const reloadOnMessage = store.add(new Emitter<{ readonly message: unknown; readonly transfer: readonly ArrayBuffer[] }>());
		const reloadOnHtml = store.add(new Emitter<string>());
		const reloadPosted: unknown[] = [];
		const reloadTab = store.add(inst.createInstance(CustomEditorInput, {
			resource: codexEditorResource('01a2c1f0-5a72-7000-8000-0000000000f9'),
			viewType: 'chatgpt.conversationEditor',
			preferredName: 'Reload Codex',
			webviewTitle: 'Reload Codex',
			iconPath: undefined,
		}, {
			onMessage: reloadOnMessage.event,
			onDidChangeHtml: reloadOnHtml.event,
			postMessage: async (msg: unknown) => { reloadPosted.push(msg); return true; },
			dispose: () => { },
		} as unknown as IOverlayWebview, {}));
		markCodexWebviewReady(reloadTab.webview);
		assert.strictEqual(navigateCodexEditorToConversation(reloadTab, '01a2c1f0-5a72-7000-8000-0000000000f9'), true);
		assert.strictEqual(reloadPosted.length, 1);
		reloadOnHtml.fire('<html><body>reloaded</body></html>');
		assert.strictEqual(navigateCodexEditorToConversation(reloadTab, '01a2c1f0-5a72-7000-8000-0000000000f9'), true);
		assert.strictEqual(reloadPosted.length, 1, 'onDidChangeHtml must clear readiness even without AdeNativeSessionBinder');
		reloadOnMessage.fire({ message: { type: 'ready' }, transfer: [] });
		assert.strictEqual(reloadPosted.length, 2, 'reloaded webview must deliver queued navigation on next ready');

		// Cold-boot restored tab (`currentHtml: ''`, `READY: false`): initial `onDidChangeHtml` before `ready`
		// MUST preserve the fresh pending navigation so React receives `navigate-to-route` on `ready`!
		const coldBootOnMessage = store.add(new Emitter<{ readonly message: unknown; readonly transfer: readonly ArrayBuffer[] }>());
		const coldBootOnHtml = store.add(new Emitter<string>());
		const coldBootPosted: unknown[] = [];
		const coldBootTab = store.add(inst.createInstance(CustomEditorInput, {
			resource: codexEditorResource('01a2c1f0-5a72-7000-8000-0000000000f7'),
			viewType: 'chatgpt.conversationEditor',
			preferredName: 'Cold Boot',
			webviewTitle: 'Cold Boot',
			iconPath: undefined,
		}, {
			currentHtml: '',
			onMessage: coldBootOnMessage.event,
			onDidChangeHtml: coldBootOnHtml.event,
			postMessage: async (msg: unknown) => { coldBootPosted.push(msg); return true; },
			dispose: () => { },
		} as unknown as IOverlayWebview, {}));
		assert.strictEqual(navigateCodexEditorToConversation(coldBootTab, '01a2c1f0-5a72-7000-8000-0000000000f7'), true);
		coldBootOnHtml.fire('<html><body>initial cold html</body></html>');
		coldBootOnMessage.fire({ message: { type: 'ready' }, transfer: [] });
		assert.deepStrictEqual(coldBootPosted, [{ type: 'navigate-to-route', path: '/local/01a2c1f0-5a72-7000-8000-0000000000f7' }], 'initial cold setHtml must preserve fresh pendingNav until ready');

		// Reloading (via onDidChangeHtml OR OverlayWebview.reload()) AFTER a 50ms late-attached send
		// must cancel pendingNav so post-reload `ready` NEVER replays the stale pre-reload route!
		resetCodexWebviewReady(reloadTab.webview);
		const preReloadCount = reloadPosted.length;
		assert.strictEqual(navigateCodexEditorToConversation(reloadTab, '01a2c1f0-5a72-7000-8000-0000000000f8'), true);
		await new Promise(resolve => setTimeout(resolve, 75));
		assert.strictEqual(reloadPosted.length, preReloadCount + 1);
		reloadOnHtml.fire('<html><body>reloaded-again</body></html>');
		reloadOnMessage.fire({ message: { type: 'ready' }, transfer: [] });
		assert.strictEqual(reloadPosted.length, preReloadCount + 1, 'onDidChangeHtml must cancel pre-reload pendingNav so post-reload ready never replays stale route');

		// Direct OverlayWebview.reload() resets codexWebviewReady, disposes codexPendingNav, and strips queued navigate-to-route entries.
		// And 20 queued navigate-to-route postMessage calls on a cold OverlayWebview keep ONLY 1 navigate-to-route entry in _firstLoadPendingMessages!
		const pendingQueue = new Set<{ message: unknown; transfer?: readonly ArrayBuffer[]; resolve: (x: boolean) => void }>();
		const fakeOverlay = {
			_webview: { value: undefined },
			_isFirstLoad: true,
			_firstLoadPendingMessages: pendingQueue,
			_stripPendingNavigateToRouteMessages: (OverlayWebview.prototype as unknown as { _stripPendingNavigateToRouteMessages(): void })._stripPendingNavigateToRouteMessages,
			_resetCodexNavigationState: (OverlayWebview.prototype as unknown as { _resetCodexNavigationState(): void })._resetCodexNavigationState,
			[Symbol.for('aexus.codexWebviewReady')]: true,
		} as unknown as OverlayWebview & Record<symbol, unknown>;
		void OverlayWebview.prototype.postMessage.call(fakeOverlay, { type: 'other-message', value: 1 });
		const navPromises: Promise<boolean>[] = [];
		for (let i = 1; i <= 20; i++) {
			navPromises.push(OverlayWebview.prototype.postMessage.call(fakeOverlay, { type: 'navigate-to-route', path: `/local/id-${i}` }));
		}
		const queuedNavs = Array.from(pendingQueue).filter(e => (e.message as { type?: string }).type === 'navigate-to-route');
		assert.strictEqual(queuedNavs.length, 1, '20 cold postMessage navigate-to-route calls must coalesce to 1 entry in _firstLoadPendingMessages');
		assert.deepStrictEqual(queuedNavs[0].message, { type: 'navigate-to-route', path: '/local/id-20' });
		assert.strictEqual(pendingQueue.size, 2, 'non-navigation pending messages must be preserved');
		assert.deepStrictEqual(await Promise.all(navPromises.slice(0, 19)), new Array(19).fill(false), 'superseded queued entries must resolve to false');

		let pendingNavDisposed = false;
		fakeOverlay[Symbol.for('aexus.codexPendingNav')] = { dispose: () => { pendingNavDisposed = true; } };
		OverlayWebview.prototype.reload.call(fakeOverlay);
		assert.strictEqual(fakeOverlay[Symbol.for('aexus.codexWebviewReady')], false, 'OverlayWebview.reload() must reset codexWebviewReady');
		assert.strictEqual(pendingNavDisposed, true, 'OverlayWebview.reload() must dispose codexPendingNav');
		assert.strictEqual(await navPromises[19], false, 'OverlayWebview.reload() must strip pending navigate-to-route');
		assert.strictEqual(pendingQueue.size, 1, 'OverlayWebview.reload() must preserve non-navigation pending messages');

		// Cross-window OverlayWebview.claim() remount clears prior codexPendingNav, resets readiness, and strips queued routes.
		const claimQueue = new Set<{ message: unknown; transfer?: readonly ArrayBuffer[]; resolve: (x: boolean) => void }>();
		let claimNavDisposed = false;
		let claimQueuedResolved: boolean | undefined;
		claimQueue.add({ message: { type: 'navigate-to-route', path: '/local/stale-claim' }, resolve: v => { claimQueuedResolved = v; } });
		const fakeClaimOverlay = {
			_isDisposed: false,
			_owner: 'owner-1',
			_windowId: 1,
			_webview: { value: { dispose: () => { } }, clear: () => { } },
			_webviewEvents: { clear: () => { } },
			_overlayLayout: { dispose: () => { } },
			_firstLoadPendingMessages: claimQueue,
			_anchorState: undefined,
			release: () => { },
			_show: () => { },
			_stripPendingNavigateToRouteMessages: (OverlayWebview.prototype as unknown as { _stripPendingNavigateToRouteMessages(): void })._stripPendingNavigateToRouteMessages,
			_resetCodexNavigationState: (OverlayWebview.prototype as unknown as { _resetCodexNavigationState(): void })._resetCodexNavigationState,
			[Symbol.for('aexus.codexWebviewReady')]: true,
			[Symbol.for('aexus.codexPendingNav')]: { dispose: () => { claimNavDisposed = true; } },
		} as unknown as OverlayWebview & Record<symbol, unknown>;
		OverlayWebview.prototype.claim.call(fakeClaimOverlay, 'owner-1', { vscodeWindowId: 2 } as unknown as Parameters<OverlayWebview['claim']>[1], undefined);
		assert.strictEqual(fakeClaimOverlay[Symbol.for('aexus.codexWebviewReady')], false, 'cross-window claim remount must reset codexWebviewReady');
		assert.strictEqual(claimNavDisposed, true, 'cross-window claim remount must dispose codexPendingNav');
		assert.strictEqual(claimQueuedResolved, false, 'cross-window claim remount must strip queued navigate-to-route');
		assert.strictEqual(claimQueue.size, 0);

		// Superseding request 19 with request 20 immediately purges request 19 from _firstLoadPendingMessages BEFORE mount at +25ms!
		const purgeQueue = new Set<{ message: unknown; transfer?: readonly ArrayBuffer[]; resolve: (x: boolean) => void }>();
		const purgeOnMsg = store.add(new Emitter<{ readonly message: unknown; readonly transfer: readonly ArrayBuffer[] }>());
		const purgeWebview = {
			onMessage: purgeOnMsg.event,
			postMessage: async (message: unknown) => {
				return new Promise<boolean>(resolve => {
					purgeQueue.add({ message, resolve });
				});
			},
			dispose: () => { },
			[Symbol.for('aexus.codexStripPendingNav')]: () => {
				for (const entry of Array.from(purgeQueue)) {
					if ((entry.message as { type?: string }).type === 'navigate-to-route') {
						purgeQueue.delete(entry);
						entry.resolve(false);
					}
				}
			},
		} as unknown as IOverlayWebview;
		const purgeTab = store.add(inst.createInstance(CustomEditorInput, {
			resource: codexEditorResource('01a2c1f0-5a72-7000-8000-000000000019'),
			viewType: 'chatgpt.conversationEditor',
			preferredName: 'Purge Test',
			webviewTitle: 'Purge Test',
			iconPath: undefined,
		}, purgeWebview, {}));
		assert.strictEqual(navigateCodexEditorToConversation(purgeTab, '01a2c1f0-5a72-7000-8000-000000000019'), true);
		await new Promise(resolve => setTimeout(resolve, 65));
		assert.strictEqual(purgeQueue.size, 1, 'request 19 is queued in _firstLoadPendingMessages after 50ms');
		// Request 20 arrives and supersedes request 19 -> request 19 must be purged IMMEDIATELY before mount at +25ms!
		assert.strictEqual(navigateCodexEditorToConversation(purgeTab, '01a2c1f0-5a72-7000-8000-000000000020'), true);
		await new Promise(resolve => setTimeout(resolve, 25));
		assert.strictEqual(purgeQueue.size, 0, 'superseded request 19 must be purged immediately so mount at +25ms flushes 0 stale routes');
		purgeOnMsg.fire({ message: { type: 'ready' }, transfer: [] });
		assert.strictEqual(purgeQueue.size, 1);
		assert.deepStrictEqual(Array.from(purgeQueue)[0].message, { type: 'navigate-to-route', path: '/local/01a2c1f0-5a72-7000-8000-000000000020' });

		// 2. Hostless visible /extension/panel/new tab must NEVER intercept a host-scoped ?hostId=host-b open;
		//    hidden Host B borrow preserves Host B (never borrows/navigates Host A).
		const sharedId = '01a2c1f0-5a72-7000-8000-0000000000fb';
		const hostlessNewPosted: unknown[] = [];
		const hostlessNewTab = store.add(inst.createInstance(CustomEditorInput, {
			resource: URI.parse('openai-codex://route/extension/panel/new#hostless-bound'),
			viewType: 'chatgpt.conversationEditor',
			preferredName: 'Hostless Bound',
			webviewTitle: 'Hostless Bound',
			iconPath: undefined,
		}, {
			postMessage: async (msg: unknown) => { hostlessNewPosted.push(msg); return true; },
			dispose: () => { },
		} as unknown as IOverlayWebview, {}));
		hostlessNewTab.agentSessionResource = URI.from({ scheme: 'aexus-codex', path: '/' + sharedId });
		markCodexWebviewReady(hostlessNewTab.webview);
		const hostAPosted: unknown[] = [];
		const hostBPosted: unknown[] = [];
		const hostATab = store.add(inst.createInstance(CustomEditorInput, {
			resource: URI.parse(`openai-codex://route/local/${sharedId}?hostId=host-a`),
			viewType: 'chatgpt.conversationEditor',
			preferredName: 'Host A',
			webviewTitle: 'Host A',
			iconPath: undefined,
		}, {
			postMessage: async (msg: unknown) => { hostAPosted.push(msg); return true; },
			dispose: () => { },
		} as unknown as IOverlayWebview, {}));
		const hostBTab = store.add(inst.createInstance(CustomEditorInput, {
			resource: URI.parse(`openai-codex://route/local/${sharedId}?hostId=host-b`),
			viewType: 'chatgpt.conversationEditor',
			preferredName: 'Host B',
			webviewTitle: 'Host B',
			iconPath: undefined,
		}, {
			postMessage: async (msg: unknown) => { hostBPosted.push(msg); return true; },
			dispose: () => { },
		} as unknown as IOverlayWebview, {}));
		markCodexWebviewReady(hostATab.webview);
		markCodexWebviewReady(hostBTab.webview);
		// Even when both Host B and hostless /extension/panel/new share the same bound agentSessionResource,
		// CustomEditorInput.matches() must NEVER deduplicate them across differing hostId/threadAccess params!
		hostATab.agentSessionResource = URI.from({ scheme: 'aexus-codex', path: '/' + sharedId });
		hostBTab.agentSessionResource = URI.from({ scheme: 'aexus-codex', path: '/' + sharedId });
		assert.strictEqual(hostBTab.matches(hostlessNewTab), false, 'host-scoped CustomEditorInput must not match hostless bound tab');
		assert.strictEqual(hostBTab.matches(hostATab), false, 'Host B CustomEditorInput must not match Host A tab');

		const activeVisibleGroup = {
			id: 10,
			pageHidden: false,
			editors: [hostlessNewTab] as EditorInput[],
			activeEditor: hostlessNewTab as EditorInput | undefined,
			getIndexOfEditor: (e: EditorInput) => activeVisibleGroup.editors.indexOf(e),
		};
		const hiddenHostGroup = {
			id: 11,
			pageHidden: true,
			editors: [hostATab, hostBTab] as EditorInput[],
			activeEditor: hostATab as EditorInput | undefined,
			getIndexOfEditor: (e: EditorInput) => hiddenHostGroup.editors.indexOf(e),
			moveEditor: (e: EditorInput, target: IEditorGroup) => {
				const idx = hiddenHostGroup.editors.indexOf(e);
				if (idx >= 0) { hiddenHostGroup.editors.splice(idx, 1); }
				const tgt = target as unknown as typeof activeVisibleGroup;
				tgt.editors.push(e);
				tgt.activeEditor = e;
				return true;
			},
		};
		let hostlessBorrowCalled = 0;
		const hostGroupsStub = {
			groups: [activeVisibleGroup as unknown as IEditorGroup, hiddenHostGroup as unknown as IEditorGroup],
			activeGroup: activeVisibleGroup as unknown as IEditorGroup,
		} as unknown as IEditorGroupsService;
		inst.stub(IEditorGroupsService, hostGroupsStub);
		inst.stub(ICommandService, {
			executeCommand: async <T>(cmd: string) => {
				if (cmd === '_aexus.borrowSessionEditor') {
					hostlessBorrowCalled++;
					// Simulate hostless borrow picking Host A!
					hiddenHostGroup.moveEditor(hostATab, activeVisibleGroup as unknown as IEditorGroup);
					return true as T;
				}
				return undefined as T;
			},
		});

		assert.strictEqual(await inst.invokeFunction(accessor => tryHandleExistingCodexOpen(accessor, hostGroupsStub, URI.parse(`openai-codex://route/local/${sharedId}?hostId=host-b`))), true);
		assert.strictEqual(hostlessNewPosted.length, 0, 'hostless visible /extension/panel/new must never intercept ?hostId=host-b');
		assert.strictEqual(hostlessBorrowCalled, 0, 'host-scoped hidden borrow must bypass hostless _aexus.borrowSessionEditor');
		assert.strictEqual(activeVisibleGroup.activeEditor, hostBTab, 'Host B must be revealed on active group');
		assert.deepStrictEqual(hostBPosted, [{ type: 'navigate-to-route', path: `/local/${sharedId}?hostId=host-b` }]);
		assert.strictEqual(hostAPosted.length, 0, 'Host A must never be navigated when opening Host B');

		// 2b. If moveEditor fails to activate Host A on activeGroup, tryHandleExistingCodexOpen must return false (never silently succeed while hidden).
		hiddenHostGroup.moveEditor = () => false;
		assert.strictEqual(await inst.invokeFunction(accessor => tryHandleExistingCodexOpen(accessor, hostGroupsStub, URI.parse(`openai-codex://route/local/${sharedId}?hostId=host-a`))), false, 'must return false when hidden editor did not become activeGroup.activeEditor');
		assert.strictEqual(hostAPosted.length, 0);

		// 3. openNativeEditor skips disposed editor, falls through to fresh open, and returns false if fresh open returns undefined or disposed input.
		const fallthroughId = '01a2c1f0-5a72-7000-8000-0000000000fc';
		const fallthroughRes = URI.from({ scheme: 'aexus-codex', path: '/' + fallthroughId });
		const dyingPosted: unknown[] = [];
		const dyingTab = store.add(inst.createInstance(CustomEditorInput, {
			resource: codexEditorResource(fallthroughId),
			viewType: 'chatgpt.conversationEditor',
			preferredName: 'Dying',
			webviewTitle: 'Dying',
			iconPath: undefined,
		}, {
			postMessage: async (msg: unknown) => { dyingPosted.push(msg); return true; },
			dispose: () => { },
		} as unknown as IOverlayWebview, {}));
		const freshTab = store.add(inst.createInstance(CustomEditorInput, {
			resource: codexEditorResource(fallthroughId),
			viewType: 'chatgpt.conversationEditor',
			preferredName: 'Fresh',
			webviewTitle: 'Fresh',
			iconPath: undefined,
		}, {
			postMessage: async () => true,
			dispose: () => { },
		} as unknown as IOverlayWebview, {}));

		const dyingGroup = {
			id: 12,
			pageHidden: false,
			editors: [dyingTab] as EditorInput[],
			activeEditor: dyingTab as EditorInput | undefined,
			openEditor: async (e: EditorInput) => {
				if (e === dyingTab) {
					dyingTab.dispose();
				}
				return undefined;
			},
		};
		const freshOpens: URI[] = [];
		let openMode: 'fresh' | 'undefined' | 'disposed' = 'fresh';
		inst.stub(IEditorGroupsService, {
			groups: [dyingGroup as unknown as IEditorGroup],
			activeGroup: dyingGroup as unknown as IEditorGroup,
		});
		inst.stub(ICommandService, { executeCommand: async () => undefined });
		inst.stub(IEditorService, {
			openEditor: async (input: { resource?: URI }) => {
				if (input.resource) { freshOpens.push(input.resource); }
				if (openMode === 'undefined') {
					return undefined;
				}
				if (openMode === 'disposed') {
					const dead = store.add(inst.createInstance(CustomEditorInput, {
						resource: codexEditorResource(fallthroughId),
						viewType: 'chatgpt.conversationEditor',
						preferredName: 'Dead',
						webviewTitle: 'Dead',
						iconPath: undefined,
					}, { postMessage: async () => true, dispose: () => { } } as unknown as IOverlayWebview, {}));
					dead.dispose();
					return { input: dead };
				}
				return { input: freshTab };
			},
		} as unknown as IEditorService);

		assert.strictEqual(await openNativeEditor(inst, 'aexus-codex', folder, { resource: fallthroughRes, nativeId: fallthroughId }), true);
		assert.strictEqual(dyingPosted.length, 0);
		assert.deepStrictEqual(freshOpens.map(u => u.toString()), [codexEditorResource(fallthroughId).toString()], 'must fall through to fresh open when existing editor disposes during open');

		openMode = 'undefined';
		assert.strictEqual(await openNativeEditor(inst, 'aexus-codex', folder, { resource: fallthroughRes, nativeId: fallthroughId }), false, 'must return false when fresh openEditor returns undefined');
		openMode = 'disposed';
		assert.strictEqual(await openNativeEditor(inst, 'aexus-codex', folder, { resource: fallthroughRes, nativeId: fallthroughId }), false, 'must return false when fresh openEditor returns a disposed editor');
	});

	test('openNativeEditor isolates codexHostQuery across existing match, fresh URI query, and concurrent in-flight opens', async () => {
		const inst = workbenchInstantiationService(undefined, store);
		inst.stub(ICustomEditorService, { getCustomEditorCapabilities: () => undefined });
		const folder = URI.file('/qa/codex-host-scope');
		const id = '01a2c1f0-5a72-7000-8000-0000000000fd';
		const sessionRes = URI.from({ scheme: 'aexus-codex', path: '/' + id });

		const rwPosted: unknown[] = [];
		const existingRwTab = store.add(inst.createInstance(CustomEditorInput, {
			resource: URI.parse(`openai-codex://route/local/${id}?hostId=host-b&threadAccess=rw`),
			viewType: 'chatgpt.conversationEditor',
			preferredName: 'Host B RW',
			webviewTitle: 'Host B RW',
			iconPath: undefined,
		}, {
			postMessage: async (msg: unknown) => { rwPosted.push(msg); return true; },
			dispose: () => { },
		} as unknown as IOverlayWebview, {}));
		existingRwTab.agentSessionResource = sessionRes;
		markCodexWebviewReady(existingRwTab.webview);

		const group = {
			id: 20,
			pageHidden: false,
			editors: [existingRwTab] as EditorInput[],
			activeEditor: existingRwTab as EditorInput | undefined,
			openEditor: async (e: EditorInput) => { group.activeEditor = e; return undefined; },
		};

		const openedFreshUris: string[] = [];
		const freshTabs: CustomEditorInput[] = [];
		let releaseFirstOpen!: () => void;
		const firstOpenGate = new Promise<void>(resolve => { releaseFirstOpen = resolve; });
		let gateFirst = false;

		inst.stub(IEditorGroupsService, {
			groups: [group as unknown as IEditorGroup],
			activeGroup: group as unknown as IEditorGroup,
		});
		inst.stub(ICommandService, { executeCommand: async () => undefined });
		inst.stub(IExtensionService, {
			getExtension: (async () => ({ identifier: { value: 'openai.chatgpt', _lower: 'openai.chatgpt' }, extensionLocation: URI.file('/ext/codex') })) as unknown as IExtensionService['getExtension'],
			activateById: async () => undefined,
		});
		inst.stub(IProjectNavigationService, { bindCodingAgentProject: () => { } });
		inst.stub(INotificationService, { warn: () => { }, error: () => { }, status: () => ({ close: () => { } }) });
		inst.stub(IEditorService, {
			openEditor: async (input: { resource?: URI }) => {
				if (gateFirst) {
					gateFirst = false;
					await firstOpenGate;
				}
				const uri = input.resource!;
				openedFreshUris.push(uri.toString(true));
				const created = store.add(inst.createInstance(CustomEditorInput, {
					resource: uri,
					viewType: 'chatgpt.conversationEditor',
					preferredName: 'Fresh',
					webviewTitle: 'Fresh',
					iconPath: undefined,
				}, { postMessage: async () => true, dispose: () => { } } as unknown as IOverlayWebview, {}));
				freshTabs.push(created);
				return { input: created };
			},
		} as unknown as IEditorService);

		// 1. Reopening Host B `ro` while Host B `rw` is open must NOT match `rw`; opens fresh URI preserving `?hostId=host-b&threadAccess=ro`.
		assert.strictEqual(await openNativeEditor(inst, 'aexus-codex', folder, {
			resource: sessionRes,
			nativeId: id,
			codexHostQuery: 'hostId=host-b&threadAccess=ro&ignored=1',
		}), true);
		assert.strictEqual(rwPosted.length, 0, 'Host B ro must not reuse/navigate Host B rw tab');
		assert.deepStrictEqual(openedFreshUris, [`openai-codex://route/local/${id}?hostId=host-b&threadAccess=ro`]);

		// 2. Empty destination: concurrent Host B `ro` and Host B `rw` opens must NOT coalesce into one in-flight open!
		group.editors = [];
		group.activeEditor = undefined;
		openedFreshUris.length = 0;
		gateFirst = true;
		const pRo = openNativeEditor(inst, 'aexus-codex', folder, {
			resource: sessionRes,
			nativeId: id,
			codexHostQuery: 'hostId=host-b&threadAccess=ro',
		});
		const pRw = openNativeEditor(inst, 'aexus-codex', folder, {
			resource: sessionRes,
			nativeId: id,
			codexHostQuery: 'hostId=host-b&threadAccess=rw',
		});
		await new Promise(resolve => setTimeout(resolve, 10));
		releaseFirstOpen();
		assert.deepStrictEqual(await Promise.all([pRo, pRw]), [true, true]);
		assert.deepStrictEqual(openedFreshUris.sort(), [
			`openai-codex://route/local/${id}?hostId=host-b&threadAccess=ro`,
			`openai-codex://route/local/${id}?hostId=host-b&threadAccess=rw`,
		]);

		// 3 (A1): openAgentSessionInEditor with visible OR hidden Host B `rw` must NOT match/borrow `rw` when Host B `ro` is requested.
		const hiddenRwTab = store.add(inst.createInstance(CustomEditorInput, {
			resource: URI.parse(`openai-codex://route/local/${id}?hostId=host-b&threadAccess=rw`),
			viewType: 'chatgpt.conversationEditor',
			preferredName: 'Hidden RW',
			webviewTitle: 'Hidden RW',
			iconPath: undefined,
		}, { postMessage: async () => true, dispose: () => { } } as unknown as IOverlayWebview, {}));
		hiddenRwTab.agentSessionResource = sessionRes;
		const visibleGroupA1 = {
			id: 21,
			pageHidden: false,
			editors: [existingRwTab] as EditorInput[],
			activeEditor: existingRwTab as EditorInput | undefined,
			getIndexOfEditor: (e: EditorInput) => visibleGroupA1.editors.indexOf(e),
			openEditor: async (e: EditorInput) => { visibleGroupA1.activeEditor = e; return undefined; },
		};
		const hiddenGroupA1 = {
			id: 22,
			pageHidden: true,
			editors: [hiddenRwTab] as EditorInput[],
			activeEditor: hiddenRwTab as EditorInput | undefined,
			getIndexOfEditor: (e: EditorInput) => hiddenGroupA1.editors.indexOf(e),
			openEditor: async (e: EditorInput) => { hiddenGroupA1.editors.push(e); return undefined; },
			moveEditor: () => { throw new Error('must never borrow hidden Host B rw when Host B ro is requested'); },
		};
		inst.stub(IEditorGroupsService, {
			groups: [visibleGroupA1 as unknown as IEditorGroup, hiddenGroupA1 as unknown as IEditorGroup],
			activeGroup: visibleGroupA1 as unknown as IEditorGroup,
		});
		const nativeDelegated: Array<{ codexHostQuery?: string }> = [];
		const sessionsA1 = {
			openNativeEditor: async (_eng: string, _proj: URI | undefined, t?: { codexHostQuery?: string }) => {
				nativeDelegated.push({ codexHostQuery: t?.codexHostQuery });
				return true;
			},
		} as unknown as IAdeSessionsService;
		await openAgentSessionInEditor(inst, { openEditor: async () => undefined } as unknown as IEditorService, {
			resource: sessionRes,
			label: 'Host B RO',
			nativeId: id,
			projectUri: folder,
			codexHostQuery: 'hostId=host-b&threadAccess=ro',
		}, sessionsA1);
		assert.deepStrictEqual(nativeDelegated, [{ codexHostQuery: 'hostId=host-b&threadAccess=ro' }], 'visible Host B rw must not intercept Host B ro');
		// Now remove visible rw so only hidden rw remains -> still must NOT borrow hidden rw!
		visibleGroupA1.editors = [];
		visibleGroupA1.activeEditor = undefined;
		await openAgentSessionInEditor(inst, { openEditor: async () => undefined } as unknown as IEditorService, {
			resource: sessionRes,
			label: 'Host B RO',
			nativeId: id,
			projectUri: folder,
			codexHostQuery: 'hostId=host-b&threadAccess=ro',
		}, sessionsA1);
		assert.strictEqual(nativeDelegated.length, 2, 'hidden Host B rw must not be borrowed for Host B ro');
		assert.deepStrictEqual(hiddenGroupA1.editors, [hiddenRwTab], 'hidden Host B rw must stay untouched without an ro placeholder');

		// 4 (A3): Repeated opens of the same unresolved provisional Codex target with codexHostQuery deduplicate to 1 draft editor.
		const scopedDraftId = '01a2c1f0-5a72-7000-8000-0000000000fe';
		const scopedDraftRes = URI.from({ scheme: 'aexus-codex', path: '/' + scopedDraftId });
		const draftGroup = {
			id: 23,
			pageHidden: false,
			editors: [] as EditorInput[],
			activeEditor: undefined as EditorInput | undefined,
			openEditor: async (e: EditorInput) => {
				if (!draftGroup.editors.includes(e)) { draftGroup.editors.push(e); }
				draftGroup.activeEditor = e;
				return undefined;
			},
		};
		let draftCreateCount = 0;
		inst.stub(IEditorGroupsService, {
			groups: [draftGroup as unknown as IEditorGroup],
			activeGroup: draftGroup as unknown as IEditorGroup,
		});
		inst.stub(IEditorService, {
			openEditor: async (input: { resource?: URI }) => {
				draftCreateCount++;
				const created = store.add(inst.createInstance(CustomEditorInput, {
					resource: input.resource!,
					viewType: 'chatgpt.conversationEditor',
					preferredName: 'Scoped Draft',
					webviewTitle: 'Scoped Draft',
					iconPath: undefined,
				}, { postMessage: async () => true, dispose: () => { } } as unknown as IOverlayWebview, {}));
				draftGroup.editors.push(created);
				draftGroup.activeEditor = created;
				return { input: created };
			},
		} as unknown as IEditorService);
		assert.strictEqual(await openNativeEditor(inst, 'aexus-codex', folder, {
			resource: scopedDraftRes,
			nativeId: scopedDraftId,
			provisional: true,
			codexHostQuery: 'hostId=host-b&threadAccess=ro',
		}), true);
		assert.strictEqual(await openNativeEditor(inst, 'aexus-codex', folder, {
			resource: scopedDraftRes,
			nativeId: scopedDraftId,
			provisional: true,
			codexHostQuery: 'hostId=host-b&threadAccess=ro',
		}), true);
		assert.strictEqual(draftCreateCount, 1, 'repeated scoped provisional Codex opens must deduplicate to 1 draft editor');
		assert.strictEqual(draftGroup.editors.length, 1);

		// 5: Overlapping cancellable + ordinary open for the same scoped provisional target creates only 1 draft;
		//    if the earlier cancellable open cancels before opening, the waiting ordinary open still creates 1 draft.
		const overlapDraftId = '01a2c1f0-5a72-7000-8000-0000000000ff';
		const overlapDraftRes = URI.from({ scheme: 'aexus-codex', path: '/' + overlapDraftId });
		let overlapInfoGate: (() => void) | undefined;
		inst.stub(ICommandService, {
			executeCommand: async (cmd: string) => {
				if (cmd === 'aexus.agentEngines.info') {
					await new Promise<void>(resolve => { overlapInfoGate = resolve; });
					return undefined;
				}
				return undefined;
			},
		});
		draftGroup.editors = [];
		draftGroup.activeEditor = undefined;
		draftCreateCount = 0;
		const overlapTarget = {
			resource: overlapDraftRes,
			nativeId: overlapDraftId,
			provisional: true,
			codexHostQuery: 'hostId=host-b&threadAccess=ro',
		};
		const pCancellable = openNativeEditor(inst, 'aexus-codex', folder, overlapTarget, () => true);
		const pOrdinary = openNativeEditor(inst, 'aexus-codex', folder, overlapTarget);
		await new Promise<void>(resolve => setTimeout(resolve, 0));
		overlapInfoGate?.();
		const [resCancellable, resOrdinary] = await Promise.all([pCancellable, pOrdinary]);
		assert.strictEqual(resCancellable, true);
		assert.strictEqual(resOrdinary, true);
		assert.strictEqual(draftCreateCount, 1, 'overlapping cancellable + ordinary open must create only 1 draft');
		assert.strictEqual(draftGroup.editors.length, 1);

		// Cancelled-first case: cancellable open cancels during async info fetch -> ordinary open retries and creates 1 draft.
		draftGroup.editors = [];
		draftGroup.activeEditor = undefined;
		draftCreateCount = 0;
		let stillCurrent = true;
		let infoCallCount = 0;
		inst.stub(ICommandService, {
			executeCommand: async (cmd: string) => {
				if (cmd === 'aexus.agentEngines.info') {
					infoCallCount++;
					if (infoCallCount === 1) {
						await new Promise<void>(resolve => { overlapInfoGate = resolve; });
					}
					return undefined;
				}
				return undefined;
			},
		});
		const pCancelled = openNativeEditor(inst, 'aexus-codex', folder, overlapTarget, () => stillCurrent);
		const pWaitingOrdinary = openNativeEditor(inst, 'aexus-codex', folder, overlapTarget);
		await new Promise<void>(resolve => setTimeout(resolve, 0));
		stillCurrent = false;
		overlapInfoGate?.();
		const [resCancelled, resRetried] = await Promise.all([pCancelled, pWaitingOrdinary]);
		assert.strictEqual(resCancelled, true);
		assert.strictEqual(resRetried, true);
		assert.strictEqual(draftCreateCount, 1, 'ordinary open waiting on a cancelled open must fall through and create 1 draft');
		assert.strictEqual(draftGroup.editors.length, 1);
	});

	test('fresh non-draft Codex openNativeEditor posts navigate-to-route on webview ready (and skips drafts / disposed tabs)', async () => {
		const inst = workbenchInstantiationService(undefined, store);
		const folder = URI.parse('vscode-remote://aexus+bupt208/home/djf/develop/CS/Atlas');
		const e01Id = '01a2b21b-5ddb-7793-b8da-4494b2572eaa';
		const e01Res = URI.from({ scheme: 'aexus-codex', path: '/' + e01Id });
		const draftId = '01a2c1f0-5a72-7000-8000-000000000111';
		const draftRes = URI.from({ scheme: 'aexus-codex', path: '/' + draftId });

		inst.stub(ICommandService, { executeCommand: async () => undefined } as unknown as ICommandService);
		inst.stub(IProjectNavigationService, { bindCodingAgentProject: () => undefined });
		inst.stub(IExtensionService, {
			getExtension: async () => ({
				...nullExtensionDescription,
				identifier: new ExtensionIdentifier('openai.chatgpt'),
				extensionLocation: URI.parse('vscode-remote://aexus+bupt208/home/djf/.aexus-code-server/extensions/openai.chatgpt'),
			}),
			activateById: async () => undefined,
		});
		inst.stub(IEditorGroupsService, { groups: [], activeGroup: undefined as unknown as IEditorGroup });

		const postedById: Record<string, unknown[]> = {};
		const readyEmitters: Record<string, Emitter<unknown>> = {};
		const createdEditors: CustomEditorInput[] = [];

		inst.stub(IEditorService, {
			openEditor: (async (input: { resource?: URI }) => {
				const key = input.resource!.path;
				const posted: unknown[] = [];
				const onMsg = store.add(new Emitter<unknown>());
				postedById[key] = posted;
				readyEmitters[key] = onMsg;
				const created = store.add(inst.createInstance(CustomEditorInput, {
					resource: input.resource!,
					viewType: 'chatgpt.conversationEditor',
					preferredName: 'Codex',
					webviewTitle: 'Codex',
					iconPath: undefined,
				}, {
					postMessage: async (msg: unknown) => { posted.push(msg); return true; },
					onMessage: onMsg.event,
					dispose: () => { },
				} as unknown as IOverlayWebview, {}));
				createdEditors.push(created);
				return { input: created };
			}) as unknown as IEditorService['openEditor'],
		});

		// 1. Fresh non-draft remote Codex open with delayed readiness (>50ms, e.g. 75ms) posts navigate-to-route
		//    EXACTLY ONCE on 'ready' (zero premature 50ms send, zero double-post).
		assert.strictEqual(await openNativeEditor(inst, 'codex', folder, { resource: e01Res, nativeId: e01Id }), true);
		await new Promise<void>(resolve => setTimeout(resolve, 75));
		assert.deepStrictEqual(postedById[`/local/${e01Id}`], [], 'fresh open must NOT prematurely post at 50ms before ready');
		readyEmitters[`/local/${e01Id}`].fire({ type: 'ready' });
		await new Promise<void>(resolve => setTimeout(resolve, 10));
		assert.deepStrictEqual(postedById[`/local/${e01Id}`], [{ type: 'navigate-to-route', path: `/local/${e01Id}` }]);

		// 2. Fresh provisional draft open NEVER posts navigate-to-route.
		assert.strictEqual(await openNativeEditor(inst, 'codex', folder, { resource: draftRes, nativeId: draftId, provisional: true }), true);
		readyEmitters['/extension/panel/new'].fire({ type: 'ready' });
		assert.deepStrictEqual(postedById['/extension/panel/new'], []);

		// 3. Disposing a freshly opened tab before 'ready' cancels pending navigation cleanly (zero leaks, zero late posts).
		const dispId = '01a2b21b-5ddb-7793-b8da-4494b2572ebb';
		const dispRes = URI.from({ scheme: 'aexus-codex', path: '/' + dispId });
		assert.strictEqual(await openNativeEditor(inst, 'codex', folder, { resource: dispRes, nativeId: dispId }), true);
		const disposedEditor = createdEditors[createdEditors.length - 1];
		disposedEditor.dispose();
		readyEmitters[`/local/${dispId}`].fire({ type: 'ready' });
		await new Promise<void>(resolve => setTimeout(resolve, 70));
		assert.deepStrictEqual(postedById[`/local/${dispId}`], []);

		// 4. Thread switched/rebound before 'ready' arrives -> 0 stale navigate-to-route posts.
		const reboundId = '01a2b21b-5ddb-7793-b8da-4494b2572ebc';
		const reboundRes = URI.from({ scheme: 'aexus-codex', path: '/' + reboundId });
		const otherThreadRes = URI.from({ scheme: 'aexus-codex', path: '/01a2b21b-5ddb-7793-b8da-4494b2572ebd' });
		assert.strictEqual(await openNativeEditor(inst, 'codex', folder, { resource: reboundRes, nativeId: reboundId }), true);
		const reboundEditor = createdEditors[createdEditors.length - 1];
		reboundEditor.agentSessionResource = otherThreadRes;
		readyEmitters[`/local/${reboundId}`].fire({ type: 'ready' });
		await new Promise<void>(resolve => setTimeout(resolve, 20));
		assert.deepStrictEqual(postedById[`/local/${reboundId}`], [], 'rebound editor must NOT receive stale navigate-to-route');

		// 5. Local fresh non-draft Codex open also navigates once on 'ready' (and skips drafts).
		const localFolder = URI.file('/tmp/aexus-local-codex');
		const localId = '01a2b21b-5ddb-7793-b8da-4494b2572ebe';
		const localRes = URI.from({ scheme: 'aexus-codex', path: '/' + localId });
		assert.strictEqual(await openNativeEditor(inst, 'codex', localFolder, { resource: localRes, nativeId: localId }), true);
		readyEmitters[`/local/${localId}`].fire({ type: 'ready' });
		await new Promise<void>(resolve => setTimeout(resolve, 10));
		assert.deepStrictEqual(postedById[`/local/${localId}`], [{ type: 'navigate-to-route', path: `/local/${localId}` }]);

		// 6. Failed postMessage delivery (returns false / rejects) does not falsely mark delivered and retries on 'ready'.
		const retryOnMsg = store.add(new Emitter<unknown>());
		const retryAttempts: unknown[] = [];
		let allowDeliver = false;
		const retryTab = store.add(inst.createInstance(CustomEditorInput, {
			resource: URI.parse('openai-codex://route/local/01a2b21b-5ddb-7793-b8da-4494b2572ebf'),
			viewType: 'chatgpt.conversationEditor',
			preferredName: 'Codex',
			webviewTitle: 'Codex',
			iconPath: undefined,
		}, {
			postMessage: async (msg: unknown) => {
				retryAttempts.push(msg);
				return allowDeliver;
			},
			onMessage: retryOnMsg.event,
			dispose: () => { },
		} as unknown as IOverlayWebview, {}));
		assert.strictEqual(navigateCodexEditorToConversation(retryTab, '01a2b21b-5ddb-7793-b8da-4494b2572ebf', { waitForReady: true, fallbackTimeoutMs: 25 }), true);
		await new Promise<void>(resolve => setTimeout(resolve, 45));
		assert.strictEqual(retryAttempts.length, 1, 'fallback timer attempts once when ready has not arrived');
		allowDeliver = true;
		retryOnMsg.fire({ type: 'ready' });
		await new Promise<void>(resolve => setTimeout(resolve, 15));
		assert.strictEqual(retryAttempts.length, 2, 'failed delivery must remain armed and retry cleanly on ready');
		// After successful delivery, subsequent ready must NOT double-post.
		retryOnMsg.fire({ type: 'ready' });
		await new Promise<void>(resolve => setTimeout(resolve, 15));
		assert.strictEqual(retryAttempts.length, 2);

		// 7. When webview is ALREADY ready and immediate postMessage returns false or rejects,
		//    keep the 'ready' listener armed so a subsequent 'ready' event retries and delivers cleanly.
		for (const failMode of ['false', 'reject'] as const) {
			const readyRetryOnMsg = store.add(new Emitter<unknown>());
			const readyRetryPosts: unknown[] = [];
			let shouldFail = true;
			const alreadyReadyTab = store.add(inst.createInstance(CustomEditorInput, {
				resource: URI.parse(`openai-codex://route/local/01a2b21b-5ddb-7793-b8da-4494b2572ec${failMode === 'false' ? '0' : '1'}`),
				viewType: 'chatgpt.conversationEditor',
				preferredName: 'Codex',
				webviewTitle: 'Codex',
				iconPath: undefined,
			}, {
				postMessage: async (msg: unknown) => {
					readyRetryPosts.push(msg);
					if (shouldFail) {
						if (failMode === 'reject') {
							throw new Error('webview channel dropped');
						}
						return false;
					}
					return true;
				},
				onMessage: readyRetryOnMsg.event,
				dispose: () => { },
			} as unknown as IOverlayWebview, {}));
			markCodexWebviewReady(alreadyReadyTab.webview);
			const targetId = `01a2b21b-5ddb-7793-b8da-4494b2572ec${failMode === 'false' ? '0' : '1'}`;
			assert.strictEqual(navigateCodexEditorToConversation(alreadyReadyTab, targetId, { waitForReady: true }), true);
			await new Promise<void>(resolve => setTimeout(resolve, 15));
			assert.strictEqual(readyRetryPosts.length, 1, `alreadyReady immediate send attempted once (${failMode})`);
			shouldFail = false;
			readyRetryOnMsg.fire({ type: 'ready' });
			await new Promise<void>(resolve => setTimeout(resolve, 15));
			assert.strictEqual(readyRetryPosts.length, 2, `alreadyReady failed post (${failMode}) must retry cleanly on next ready`);
			// Once delivered, further ready events must NOT double-post.
			readyRetryOnMsg.fire({ type: 'ready' });
			await new Promise<void>(resolve => setTimeout(resolve, 15));
			assert.strictEqual(readyRetryPosts.length, 2);
		}
	});
});
