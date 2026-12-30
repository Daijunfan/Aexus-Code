/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { Emitter, Event } from '../../../../../base/common/event.js';
import { URI } from '../../../../../base/common/uri.js';
import { mock } from '../../../../../base/test/common/mock.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { ICommandService } from '../../../../../platform/commands/common/commands.js';
import { IEditorGroup, IEditorGroupsService } from '../../../../services/editor/common/editorGroupsService.js';
import { IEditorService } from '../../../../services/editor/common/editorService.js';
import { workbenchInstantiationService } from '../../../../test/browser/workbenchTestServices.js';
import { IChatSessionsService } from '../../../chat/common/chatSessionsService.js';
import { CustomEditorInput } from '../../../customEditor/browser/customEditorInput.js';
import { CustomEditorInputSerializer } from '../../../customEditor/browser/customEditorInputFactory.js';
import { ICustomEditorService } from '../../../customEditor/common/customEditor.js';
import { IOverlayWebview, IWebviewService, WebviewMessageReceivedEvent } from '../../../webview/browser/webview.js';
import { WebviewInput } from '../../../webviewPanel/browser/webviewEditorInput.js';
import { IWebviewWorkbenchService } from '../../../webviewPanel/browser/webviewWorkbenchService.js';
import {
	AdeNativeSessionBinder,
	CLAUDE_PANEL_VIEW_TYPE,
	CODEX_EDITOR_VIEW_TYPE,
	extractClaudeSessionIdFromState,
	extractCodexCapnRpcCall,
	extractCodexCapnRpcCreatedConversationId,
	extractCodexThreadIdFromState,
	isCodexStartupErrorHtml,
	isNativeWebviewStreaming,
} from '../../browser/adeNativeSessionBinder.js';
import { navigateCodexEditorToConversation } from '../../browser/adeNativeEditor.js';
import { AdePageTab, AdePageTabSerializer } from '../../browser/adePageTab.js';
import { AdeSessionsService, IAdeSessionsService, isGenericSessionTitle, MAX_SESSION_TITLE_LENGTH } from '../../browser/adeSessionsService.js';

function createMockOverlayWebview(store: ReturnType<typeof ensureNoDisposablesAreLeakedInTestSuite>, initialState?: string) {
	const onMessage = store.add(new Emitter<WebviewMessageReceivedEvent>());
	const onDidPostMessage = store.add(new Emitter<unknown>());
	const onDidUpdateState = store.add(new Emitter<string | undefined>());
	const onDidChangeHtml = store.add(new Emitter<string>());
	let currentHtml = '';
	const webview = new class extends mock<IOverlayWebview>() {
		override origin = 'test-origin';
		override options = {};
		override contentOptions = {};
		override extension = undefined;
		override state = initialState;
		override get currentHtml() { return currentHtml; }
		override onMessage = onMessage.event;
		override onDidPostMessage = onDidPostMessage.event;
		override onDidUpdateState = onDidUpdateState.event;
		override onDidChangeHtml = onDidChangeHtml.event;
		override setHtml(html: string) {
			currentHtml = html;
			onDidChangeHtml.fire(html);
		}
		override setTitle() { }
		override dispose() { }
	}();
	return { webview, onMessage, onDidPostMessage, onDidUpdateState, onDidChangeHtml };
}

suite('AdeNativeSessionBinder & Webview titleOverride', () => {
	const store = ensureNoDisposablesAreLeakedInTestSuite();

	test('WebviewInput titleOverride supersedes webview title and survives CustomEditorInput.matches + serialization', () => {
		const inst = workbenchInstantiationService(undefined, store);
		inst.stub(ICustomEditorService, { getCustomEditorCapabilities: () => undefined });
		const { webview: wv1 } = createMockOverlayWebview(store);
		const { webview: wv2 } = createMockOverlayWebview(store);
		inst.stub(IWebviewService, { createWebviewOverlay: () => createMockOverlayWebview(store).webview });
		inst.stub(IWebviewWorkbenchService, { shouldPersist: () => true });

		const threadId = '01a2b090-1111-2222-3333-444455556666';
		const sessionRes = URI.from({ scheme: 'aexus-codex', path: '/' + threadId });

		const blankTab = store.add(inst.createInstance(CustomEditorInput, {
			resource: URI.parse('openai-codex://route/extension/panel/new#draft-1'),
			viewType: CODEX_EDITOR_VIEW_TYPE,
			preferredName: undefined,
			webviewTitle: 'Codex',
			iconPath: undefined,
		}, wv1, {}));
		const canonicalTab = store.add(inst.createInstance(CustomEditorInput, {
			resource: URI.parse(`openai-codex://route/local/${threadId}`),
			viewType: CODEX_EDITOR_VIEW_TYPE,
			preferredName: undefined,
			webviewTitle: 'Old Preview',
			iconPath: undefined,
		}, wv2, {}));

		assert.strictEqual(blankTab.matches(canonicalTab), false);
		blankTab.agentSessionResource = sessionRes;
		canonicalTab.agentSessionResource = sessionRes;
		assert.strictEqual(blankTab.matches(canonicalTab), true);

		let labelEvents = 0;
		store.add(blankTab.onDidChangeLabel(() => labelEvents++));
		blankTab.setTitleOverride('Game-PM');
		assert.strictEqual(blankTab.getName(), 'Game-PM');
		assert.strictEqual(blankTab.getTitle(), 'Game-PM');
		assert.strictEqual(labelEvents, 1);

		// Extension calling setWebviewTitle must not overwrite explicit titleOverride.
		blankTab.setWebviewTitle('Codex');
		assert.strictEqual(blankTab.getName(), 'Game-PM');

		// Serializer canonicalizes bound /extension/panel/new to /local/<id> and preserves override + sessionResource.
		const serializer = inst.createInstance(CustomEditorInputSerializer);
		const raw = serializer.serialize(blankTab)!;
		const parsed = JSON.parse(raw);
		assert.strictEqual(URI.from(parsed.editorResource).toString(), `openai-codex://route/local/${threadId}`);
		assert.strictEqual(parsed.titleOverride, 'Game-PM');
		// Clear panelId so deserialize constructs a fresh instance (simulating app restart).
		delete parsed.panelId;
		const revived = store.add(serializer.deserialize(inst, JSON.stringify(parsed)));
		assert.strictEqual(revived.resource.toString(), `openai-codex://route/local/${threadId}`);
		assert.strictEqual(revived.agentSessionResource?.toString(), sessionRes.toString());
		assert.strictEqual(revived.getName(), 'Game-PM');
	});

	test('AdeNativeSessionBinder binds Codex blank tabs via tracked mcp-response, ignores thread/started broadcast, and propagates renames', () => {
		const inst = workbenchInstantiationService(undefined, store);
		inst.stub(ICustomEditorService, { getCustomEditorCapabilities: () => undefined });

		const threadA = '01a2b090-aaaa-bbbb-cccc-000000000001';
		const threadB = '01a2b090-aaaa-bbbb-cccc-000000000002';
		const tab1 = createMockOverlayWebview(store);
		const tab2 = createMockOverlayWebview(store);
		const input1 = store.add(inst.createInstance(CustomEditorInput, {
			resource: URI.parse('openai-codex://route/extension/panel/new#tab-1'),
			viewType: CODEX_EDITOR_VIEW_TYPE,
			preferredName: undefined,
			webviewTitle: 'Codex',
			iconPath: undefined,
		}, tab1.webview, {}));
		const input2 = store.add(inst.createInstance(CustomEditorInput, {
			resource: URI.parse('openai-codex://route/extension/panel/new#tab-2'),
			viewType: CODEX_EDITOR_VIEW_TYPE,
			preferredName: undefined,
			webviewTitle: 'Codex',
			iconPath: undefined,
		}, tab2.webview, {}));

		const onDidAddGroup = store.add(new Emitter<IEditorGroup>());
		const group = { editors: [input1, input2] } as unknown as IEditorGroup;
		inst.stub(IChatSessionsService, {
			onDidChangeSessionItems: Event.None,
			onDidChangeItemsProviders: Event.None,
		});
		inst.stub(IEditorService, {
			onDidEditorsChange: Event.None,
			onDidVisibleEditorsChange: Event.None,
			editors: [input1, input2],
		});
		inst.stub(IEditorGroupsService, {
			groups: [group],
			onDidAddGroup: onDidAddGroup.event,
		});

		const titles = new Map<string, string>([[`aexus-codex:/${threadA}`, 'Game-PM']]);
		const externalUpdates: Array<{ resource: string; label: string; custom?: boolean }> = [];
		let syncCalls = 0;
		inst.stub(IAdeSessionsService, {
			getSessionTitle: (res: URI) => titles.get(res.toString()),
			applyExternalTitleUpdate: (res: URI, label: string, custom?: boolean) => {
				titles.set(res.toString(), label);
				externalUpdates.push({ resource: res.toString(), label, custom });
			},
			syncTitles: () => { syncCalls++; },
		});

		store.add(inst.createInstance(AdeNativeSessionBinder));

		// Broadcast thread/started must NOT bind either tab.
		tab1.onDidPostMessage.fire({ type: 'mcp-notification', method: 'thread/started', params: { thread: { id: threadB } } });
		tab2.onDidPostMessage.fire({ type: 'mcp-notification', method: 'thread/started', params: { thread: { id: threadB } } });
		assert.strictEqual(input1.agentSessionResource, undefined);
		assert.strictEqual(input2.agentSessionResource, undefined);

		// tab1 sends thread/start with request id 42 -> matching mcp-response binds ONLY tab1 and applies titleOverride.
		tab1.onMessage.fire({ message: { type: 'mcp-request', request: { id: 42, method: 'thread/start', params: {} } }, transfer: [] });
		tab1.onDidPostMessage.fire({ type: 'mcp-response', message: { id: 42, result: { thread: { id: threadA } } } });
		assert.strictEqual((input1 as WebviewInput).agentSessionResource?.toString(), `aexus-codex:/${threadA}`);
		assert.strictEqual(input1.getName(), 'Game-PM');
		assert.strictEqual((input2 as WebviewInput).agentSessionResource, undefined);
		assert.strictEqual(syncCalls, 1);

		// Native thread/name/updated notification propagates immediately.
		tab1.onDidPostMessage.fire({ type: 'mcp-notification', method: 'thread/name/updated', params: { threadId: threadA, threadName: 'Game-PM-v2' } });
		assert.deepStrictEqual(externalUpdates, [{ resource: `aexus-codex:/${threadA}`, label: 'Game-PM-v2', custom: true }]);
	});

	test('AdeNativeSessionBinder binds Claude panel from state and update_session_state while ignoring farewells', () => {
		const inst = workbenchInstantiationService(undefined, store);
		const claudeId = 'claude-session-1234';
		const claudeMock = createMockOverlayWebview(store, JSON.stringify({ sessionID: claudeId }));
		const input = store.add(inst.createInstance(WebviewInput, {
			viewType: CLAUDE_PANEL_VIEW_TYPE,
			providedId: 'claudeVSCodePanel',
			name: 'Claude Code',
			iconPath: undefined,
		}, claudeMock.webview));

		const onDidAddGroup = store.add(new Emitter<IEditorGroup>());
		inst.stub(IChatSessionsService, {
			onDidChangeSessionItems: Event.None,
			onDidChangeItemsProviders: Event.None,
		});
		inst.stub(IEditorService, {
			onDidEditorsChange: Event.None,
			onDidVisibleEditorsChange: Event.None,
			editors: [input],
		});
		inst.stub(IEditorGroupsService, {
			groups: [{ editors: [input] } as unknown as IEditorGroup],
			onDidAddGroup: onDidAddGroup.event,
		});
		const externalUpdates: Array<{ resource: string; label: string; custom?: boolean }> = [];
		inst.stub(IAdeSessionsService, {
			getSessionTitle: () => undefined,
			applyExternalTitleUpdate: (res: URI, label: string, custom?: boolean) => externalUpdates.push({ resource: res.toString(), label, custom }),
			syncTitles: () => { },
		});

		assert.strictEqual(extractClaudeSessionIdFromState(JSON.stringify({ sessionID: claudeId })), claudeId);
		store.add(inst.createInstance(AdeNativeSessionBinder));
		assert.strictEqual(input.agentSessionResource?.toString(), `aexus-claude:/${claudeId}`);

		// Farewell / panelNoLongerHosts must NOT rebind.
		claudeMock.onMessage.fire({ message: { type: 'request', request: { type: 'update_session_state', sessionId: 'other-session-9999', panelNoLongerHosts: true } }, transfer: [] });
		assert.strictEqual(input.agentSessionResource?.toString(), `aexus-claude:/${claudeId}`);

		// In-place Claude fork: even after original session is confirmed, a different valid sessionId MUST rebind immediately.
		claudeMock.onMessage.fire({ message: { type: 'request', request: { type: 'update_session_state', sessionId: claudeId, idConfirmed: true } }, transfer: [] });
		assert.strictEqual(input.agentSessionResource?.toString(), `aexus-claude:/${claudeId}`);
		const forkedId = 'claude-fork-5678';
		claudeMock.onMessage.fire({ message: { type: 'request', request: { type: 'update_session_state', sessionId: forkedId } }, transfer: [] });
		assert.strictEqual(input.agentSessionResource?.toString(), `aexus-claude:/${forkedId}`);

		// rename_session propagates immediately.
		claudeMock.onMessage.fire({ message: { type: 'request', request: { type: 'rename_session', sessionId: forkedId, title: 'Renamed Claude' } }, transfer: [] });
		assert.deepStrictEqual(externalUpdates, [{ resource: `aexus-claude:/${forkedId}`, label: 'Renamed Claude', custom: true }]);
	});

	test('AdeSessionsService applies 0ms optimistic rename to WebviewInput tabs and reverts on error', async () => {
		const inst = workbenchInstantiationService(undefined, store);
		const { webview } = createMockOverlayWebview(store);
		const sessionRes = URI.parse('aexus-codex:/01a2b090-1111-2222-3333-444455556666');
		const input = store.add(inst.createInstance(WebviewInput, {
			viewType: CODEX_EDITOR_VIEW_TYPE,
			providedId: undefined,
			name: 'Codex',
			iconPath: undefined,
		}, webview));
		input.agentSessionResource = sessionRes;

		inst.stub(IChatSessionsService, {
			onDidChangeSessionItems: Event.None,
			onDidChangeItemsProviders: Event.None,
		});
		inst.stub(IEditorService, {
			editors: [input],
			activeEditor: input,
			onDidEditorsChange: Event.None,
			onDidVisibleEditorsChange: Event.None,
			onDidActiveEditorChange: Event.None,
		});

		let resolveRpc!: (ok: boolean) => void;
		inst.stub(ICommandService, {
			executeCommand: <T>(cmd: string) => {
				if (cmd === 'aexus.agentEngines.rename') {
					return new Promise<boolean>(r => { resolveRpc = r; }) as Promise<T>;
				}
				return Promise.resolve(undefined as T);
			}
		});

		const service = store.add(inst.createInstance(AdeSessionsService));
		const renamePromise = service.rename({ engineId: 'aexus-codex', resource: sessionRes }, 'Mario-PM');

		// 0ms optimistic update BEFORE RPC resolves!
		assert.strictEqual(input.getName(), 'Mario-PM');

		// Simulate RPC failure -> reverts cleanly!
		resolveRpc(false);
		await assert.rejects(renamePromise);
		assert.strictEqual(input.getName(), 'Codex');
	});

	test('extracts Codex mcp-response thread title, clears stale override on thread switch, invokes refreshSessionTitle, and binds from webview state', () => {
		const inst = workbenchInstantiationService(undefined, store);
		inst.stub(ICustomEditorService, { getCustomEditorCapabilities: () => undefined });

		const threadA = '01a2b165-bd45-7d50-bc16-e901eb86594d';
		const threadB = '01a2b176-c935-7330-865f-92a80f6c437d';
		const threadState = '01a2b199-1111-2222-3333-444455556666';

		assert.strictEqual(extractCodexThreadIdFromState(JSON.stringify({ threadId: threadState })), threadState);
		assert.strictEqual(extractCodexThreadIdFromState(JSON.stringify({ thread: { id: threadState } })), threadState);
		assert.strictEqual(extractCodexThreadIdFromState('not-json'), undefined);

		const tab1 = createMockOverlayWebview(store);
		const restoredTab = createMockOverlayWebview(store, JSON.stringify({ activeThreadId: threadState }));
		const input1 = store.add(inst.createInstance(CustomEditorInput, {
			resource: URI.parse('openai-codex://route/extension/panel/new#tab-switch'),
			viewType: CODEX_EDITOR_VIEW_TYPE,
			preferredName: undefined,
			webviewTitle: 'Codex',
			iconPath: undefined,
		}, tab1.webview, {}));
		const restoredInput = store.add(inst.createInstance(CustomEditorInput, {
			resource: URI.parse('openai-codex://route/extension/panel/new#tab-restored'),
			viewType: CODEX_EDITOR_VIEW_TYPE,
			preferredName: undefined,
			webviewTitle: 'Codex',
			iconPath: undefined,
		}, restoredTab.webview, {}));

		const onDidAddGroup = store.add(new Emitter<IEditorGroup>());
		inst.stub(IChatSessionsService, { onDidChangeSessionItems: Event.None, onDidChangeItemsProviders: Event.None });
		inst.stub(IEditorService, { onDidEditorsChange: Event.None, onDidVisibleEditorsChange: Event.None, editors: [input1, restoredInput] });
		inst.stub(IEditorGroupsService, { groups: [{ editors: [input1, restoredInput] } as unknown as IEditorGroup], onDidAddGroup: onDidAddGroup.event });

		const titles = new Map<string, string>();
		const refreshed: string[] = [];
		inst.stub(IAdeSessionsService, {
			getSessionTitle: (res: URI) => titles.get(res.toString()),
			applyExternalTitleUpdate: (res: URI, label: string) => { titles.set(res.toString(), label); },
			refreshSessionTitle: async (res: URI) => {
				refreshed.push(res.toString());
				return titles.get(res.toString());
			},
			syncTitles: () => { },
		});

		store.add(inst.createInstance(AdeNativeSessionBinder));
		// Restored tab binds immediately from persisted Codex webview state and requests title refresh.
		assert.strictEqual((restoredInput as WebviewInput).agentSessionResource?.toString(), `aexus-codex:/${threadState}`);
		assert.deepStrictEqual(refreshed, [`aexus-codex:/${threadState}`]);

		// mcp-response carries thread.name -> binds and applies title immediately without waiting for catalog().
		tab1.onMessage.fire({ message: { type: 'mcp-request', request: { id: 7, method: 'thread/start', params: {} } }, transfer: [] });
		tab1.onDidPostMessage.fire({ type: 'mcp-response', message: { id: 7, result: { thread: { id: threadA, name: '构建高级生命实验室' } } } });
		assert.strictEqual((input1 as WebviewInput).agentSessionResource?.toString(), `aexus-codex:/${threadA}`);
		assert.strictEqual(input1.getName(), '构建高级生命实验室');

		// Switching same tab to threadB (not yet in titles cache) falls back cleanly to 'Codex' (never raw 'new') and calls refreshSessionTitle.
		tab1.onMessage.fire({ message: { type: 'mcp-request', request: { id: 8, method: 'thread/resume', params: { threadId: threadB } } }, transfer: [] });
		assert.strictEqual((input1 as WebviewInput).agentSessionResource?.toString(), `aexus-codex:/${threadB}`);
		assert.strictEqual(input1.getName(), 'Codex');
		assert.deepStrictEqual(refreshed, [`aexus-codex:/${threadState}`, `aexus-codex:/${threadB}`]);
	});

	test('isGenericSessionTitle guards real titles, refreshSessionTitle dedupes info RPC, and AdePageTabSerializer persists resolved name', async () => {
		assert.strictEqual(isGenericSessionTitle('Codex'), true);
		assert.strictEqual(isGenericSessionTitle('Claude Code'), true);
		assert.strictEqual(isGenericSessionTitle('codex Session 01a2b17c'), true);
		assert.strictEqual(isGenericSessionTitle('Codex Session 01a2b17c'), true);
		assert.strictEqual(isGenericSessionTitle('New Session'), true);
		assert.strictEqual(isGenericSessionTitle('new'), true);
		assert.strictEqual(isGenericSessionTitle('chat'), true);
		assert.strictEqual(isGenericSessionTitle('构建高级生命实验室'), false);

		const inst = workbenchInstantiationService(undefined, store);
		const sessionRes = URI.parse('aexus-codex:/01a2b165-bd45-7d50-bc16-e901eb86594d');
		inst.stub(IChatSessionsService, {
			onDidChangeAvailability: Event.None,
			onDidChangeSessionItems: Event.None,
			onDidChangeItemsProviders: Event.None,
		});
		inst.stub(IEditorService, { editors: [], onDidEditorsChange: Event.None, onDidVisibleEditorsChange: Event.None, onDidActiveEditorChange: Event.None });

		let infoCalls = 0;
		let resolveInfo!: (value: unknown) => void;
		inst.stub(ICommandService, {
			executeCommand: <T>(cmd: string) => {
				if (cmd === 'aexus.agentEngines.info') {
					infoCalls++;
					return new Promise<unknown>(r => { resolveInfo = r; }) as Promise<T>;
				}
				return Promise.resolve(undefined as T);
			},
		});

		const service = store.add(inst.createInstance(AdeSessionsService));
		const p1 = service.refreshSessionTitle(sessionRes);
		const p2 = service.refreshSessionTitle(sessionRes);
		assert.strictEqual(infoCalls, 1, 'Concurrent refreshSessionTitle calls must dedupe');
		resolveInfo({
			engineId: 'aexus-codex',
			resource: sessionRes,
			projectUri: URI.file('/tmp/proj'),
			label: '启动GPU工厂圆桌规划',
		});
		const [t1, t2] = await Promise.all([p1, p2]);
		assert.strictEqual(t1, '启动GPU工厂圆桌规划');
		assert.strictEqual(t2, '启动GPU工厂圆桌规划');

		// Generic fallback update must not overwrite real title.
		service.applyExternalTitleUpdate(sessionRes, 'codex Session 01a2b165', false);
		assert.strictEqual(service.getSessionTitle(sessionRes), '启动GPU工厂圆桌规划');

		// AdePageTabSerializer persists resolved getName() instead of stale constructor label.
		inst.stub(IAdeSessionsService, service);
		const tab = store.add(inst.createInstance(AdePageTab, {
			engineId: 'aexus-codex',
			resource: sessionRes,
			projectUri: URI.file('/tmp/proj'),
			label: 'Codex',
		}));
		assert.strictEqual(tab.getName(), '启动GPU工厂圆桌规划');
		const serializer = new AdePageTabSerializer();
		const serialized = JSON.parse(serializer.serialize(tab));
		assert.strictEqual(serialized.label, '启动GPU工厂圆桌规划');
	});

	test('binds Codex /extension/panel/new tabs on paginated thread RPCs, prewarm-start, Cap\'n RPC setConversationPresented, direct tab messages, and chunked responses while ignoring multi-thread RPCs', () => {
		const inst = workbenchInstantiationService(undefined, store);
		inst.stub(ICustomEditorService, { getCustomEditorCapabilities: () => undefined });
		const mockWv = createMockOverlayWebview(store);
		const codexInput = store.add(inst.createInstance(CustomEditorInput, {
			resource: URI.parse('openai-codex://route/extension/panel/new#49dd551f-9df7-4e23-bec7-fdc31be87ec7'),
			viewType: CODEX_EDITOR_VIEW_TYPE,
			preferredName: undefined,
			webviewTitle: 'Codex',
			iconPath: undefined,
		}, mockWv.webview, {}));

		const titles = new Map<string, string>();
		const sessionsStub = {
			getSessionTitle: (res: URI) => titles.get(res.toString()),
			getEngineName: () => 'Codex',
			applyExternalTitleUpdate: (res: URI, title: string) => { titles.set(res.toString(), title); },
			notifySessionBound: () => { },
			syncTitles: () => { },
			refreshSessionTitle: async () => undefined,
		} as unknown as IAdeSessionsService;
		inst.stub(IAdeSessionsService, sessionsStub);
		const group = { id: 1, editors: [codexInput] } as unknown as IEditorGroup;
		inst.stub(IEditorGroupsService, {
			groups: [group],
			onDidAddGroup: Event.None,
		} as unknown as IEditorGroupsService);
		inst.stub(IEditorService, {
			onDidEditorsChange: Event.None as unknown as IEditorService['onDidEditorsChange'],
			onDidVisibleEditorsChange: Event.None,
		} as unknown as IEditorService);
		store.add(inst.createInstance(AdeNativeSessionBinder));

		const fireFromWebview = (message: unknown) => mockWv.onMessage.fire({ message, transfer: [] });
		const fireToWebview = (message: unknown) => mockWv.onDidPostMessage.fire(message);
		const boundUri = () => (codexInput as WebviewInput).agentSessionResource?.toString();

		const pvzId = '01a2b090-3658-78f0-894f-47f4e6bac0a0';
		const prewarmId = '11b2c090-3658-78f0-894f-47f4e6bac111';
		const capnId = '22c3d090-3658-78f0-894f-47f4e6bac222';
		const diffId = '33d4e090-3658-78f0-894f-47f4e6bac333';
		const chunkedId = '44e5f090-3658-78f0-894f-47f4e6bac444';
		const ignoredId = '55f60090-3658-78f0-894f-47f4e6bac555';

		titles.set(`aexus-codex:/${pvzId}`, '重构植物大战僵尸续版');
		titles.set(`aexus-codex:/${capnId}`, 'Cached Switch Thread');
		titles.set(`aexus-codex:/${diffId}`, 'Plan Summary Thread');

		// Multi-thread/background admin RPCs must NEVER falsely bind an unbound tab.
		fireFromWebview({ type: 'mcp-request', request: { id: 'adm-1', method: 'thread/list', params: { threadId: ignoredId } } });
		fireFromWebview({ type: 'mcp-request', request: { id: 'adm-2', method: 'thread/archive', params: { threadId: ignoredId } } });
		assert.strictEqual(boundUri(), undefined);

		// 1. Paginated Codex 26.1209 RPC (thread/turns/list & thread/items/list) binds immediately and resolves real title.
		fireFromWebview({ type: 'mcp-request', request: { id: 'req-turns', method: 'thread/turns/list', params: { threadId: pvzId } } });
		assert.strictEqual(boundUri(), `aexus-codex:/${pvzId}`);
		assert.strictEqual(codexInput.getName(), '重构植物大战僵尸续版');

		// 2. thread-prewarm-start tracks its request ID so subsequent mcp-response binds thread.id + title.
		fireFromWebview({ type: 'thread-prewarm-start', request: { id: 'prewarm-1', method: 'thread/start', params: {} } });
		fireToWebview({ type: 'mcp-response', message: { id: 'prewarm-1', result: { thread: { id: prewarmId, name: 'Prewarmed Session' } } } });
		assert.strictEqual(boundUri(), `aexus-codex:/${prewarmId}`);
		assert.strictEqual(titles.get(`aexus-codex:/${prewarmId}`), 'Prewarmed Session');

		// 3. Real Cap'n Web pipeline frames (array & JSON-stringified) for setConversationPresented(surfaceId, uuid, true/false).
		const capnId2 = '66f70090-3658-78f0-894f-47f4e6bac666';
		titles.set(`aexus-codex:/${capnId2}`, 'Stringified Capn Thread');
		fireFromWebview({
			type: 'vscode-capn-rpc-message',
			message: ['push', ['pipeline', 0, ['setConversationPresented'], [['surface-1', ignoredId, false]]]],
		});
		assert.strictEqual(boundUri(), `aexus-codex:/${prewarmId}`);
		fireFromWebview({
			type: 'vscode-capn-rpc-message',
			message: ['push', ['pipeline', 0, ['setConversationPresented'], [['surface-1', capnId, true]]]],
		});
		assert.strictEqual(boundUri(), `aexus-codex:/${capnId}`);
		assert.strictEqual(codexInput.getName(), 'Cached Switch Thread');
		fireFromWebview({
			type: 'vscode-capn-rpc-message',
			message: JSON.stringify(['push', ['pipeline', 0, ['setConversationPresented'], [['surface-1', ignoredId, false]]]]),
		});
		assert.strictEqual(boundUri(), `aexus-codex:/${capnId}`);
		fireFromWebview({
			type: 'vscode-capn-rpc-message',
			message: JSON.stringify(['push', ['pipeline', 0, ['setConversationPresented'], [['surface-1', capnId2, true]]]]),
		});
		assert.strictEqual(boundUri(), `aexus-codex:/${capnId2}`);
		assert.strictEqual(codexInput.getName(), 'Stringified Capn Thread');

		// 4. Direct per-tab messages (show-diff / show-plan-summary / update-diff-if-open) bind conversationId.
		fireFromWebview({ type: 'show-diff', conversationId: diffId });
		assert.strictEqual(boundUri(), `aexus-codex:/${diffId}`);
		assert.strictEqual(codexInput.getName(), 'Plan Summary Thread');

		// 5. navigate-in-new-editor-tab must NEVER prematurely bind the source tab (even when replaceCurrentEditor=true),
		//    otherwise editorCommands.ts deduplicates vscode.open(newUri) against the dying tab right before dispose().
		fireFromWebview({ type: 'navigate-in-new-editor-tab', replaceCurrentEditor: false, path: `/local/${ignoredId}` });
		assert.strictEqual(boundUri(), `aexus-codex:/${diffId}`);
		fireFromWebview({ type: 'navigate-in-new-editor-tab', replaceCurrentEditor: true, path: `/local/${pvzId}` });
		assert.strictEqual(boundUri(), `aexus-codex:/${diffId}`);

		// 6. Real codex-host-chunked-message-v1 token envelope ({ marker, kind: 'chunk', sequence: 1, tokens }) extracts thread.id + name without buffering multi-MB transcripts.
		fireFromWebview({ type: 'mcp-request', request: { id: 'chunk-req-1', method: 'thread/resume', params: {} } });
		fireToWebview({
			marker: 'codex-host-chunked-message-v1',
			kind: 'chunk',
			transferId: 'tx-1',
			sequence: 1,
			tokens: [
				{ type: 'object-start' },
				{ type: 'key', value: 'type' }, { type: 'value', value: 'mcp-response' },
				{ type: 'key', value: 'message' }, { type: 'object-start' },
				{ type: 'key', value: 'id' }, { type: 'value', value: 'chunk-req-1' },
				{ type: 'key', value: 'result' }, { type: 'object-start' },
				{ type: 'key', value: 'thread' }, { type: 'object-start' },
				{ type: 'key', value: 'id' }, { type: 'value', value: chunkedId },
				{ type: 'key', value: 'name' }, { type: 'value', value: 'Large Rollout Session' },
				{ type: 'key', value: 'turns' }, { type: 'array-start' },
			],
		});
		assert.strictEqual(boundUri(), `aexus-codex:/${chunkedId}`);
		assert.strictEqual(titles.get(`aexus-codex:/${chunkedId}`), 'Large Rollout Session');
	});

	test('binds Codex /extension/panel/new tabs on Cap\'n Web retainActiveConversation, resumeConversation, startTurnWithOutcome, resolve created, syncs setThreadTitleWithResult, and ignores sidebar methods', () => {
		const inst = workbenchInstantiationService(undefined, store);
		inst.stub(ICustomEditorService, { getCustomEditorCapabilities: () => undefined });
		const mockWv = createMockOverlayWebview(store);
		const codexInput = store.add(inst.createInstance(CustomEditorInput, {
			resource: URI.parse('openai-codex://route/extension/panel/new#845a9457-7ddf-4711-9aa8-38a70f1654a8'),
			viewType: CODEX_EDITOR_VIEW_TYPE,
			preferredName: undefined,
			webviewTitle: 'Codex',
			iconPath: undefined,
		}, mockWv.webview, {}));

		const titles = new Map<string, string>();
		const externalUpdates: Array<{ resource: string; title: string; custom?: boolean }> = [];
		const streamingUpdates: Array<{ resource: string; streaming: boolean }> = [];
		const sessionsStub = {
			getSessionTitle: (res: URI) => titles.get(res.toString()),
			getEngineName: () => 'Codex',
			applyExternalTitleUpdate: (res: URI, title: string, custom?: boolean) => {
				titles.set(res.toString(), title);
				externalUpdates.push({ resource: res.toString(), title, custom });
			},
			setPassiveStreaming: (res: URI, streaming: boolean) => {
				streamingUpdates.push({ resource: res.toString(), streaming });
			},
			notifySessionBound: () => { },
			syncTitles: () => { },
			refreshSessionTitle: async () => undefined,
		} as unknown as IAdeSessionsService;
		inst.stub(IAdeSessionsService, sessionsStub);
		const group = { id: 1, editors: [codexInput] } as unknown as IEditorGroup;
		inst.stub(IEditorGroupsService, {
			groups: [group],
			onDidAddGroup: Event.None,
		} as unknown as IEditorGroupsService);
		inst.stub(IEditorService, {
			onDidEditorsChange: Event.None as unknown as IEditorService['onDidEditorsChange'],
			onDidVisibleEditorsChange: Event.None,
		} as unknown as IEditorService);
		store.add(inst.createInstance(AdeNativeSessionBinder));

		const fireFromWebview = (message: unknown) => mockWv.onMessage.fire({ message, transfer: [] });
		const fireToWebview = (message: unknown) => mockWv.onDidPostMessage.fire(message);
		const boundUri = () => (codexInput as WebviewInput).agentSessionResource?.toString();

		const newId = '01a2baee-a53a-7d71-bca9-402a526adfd9';
		const resumedId = '01a2baee-1111-7d71-bca9-402a526a0002';
		const turnId = '01a2baee-2222-7d71-bca9-402a526a0003';
		const createdId = '01a2baee-3333-7d71-bca9-402a526a0004';
		const otherId = '01a2baee-9999-7d71-bca9-402a526a9999';

		titles.set(`aexus-codex:/${newId}`, '调研视频场景复刻方案');
		titles.set(`aexus-codex:/${resumedId}`, 'Resumed Capn Thread');
		titles.set(`aexus-codex:/${createdId}`, 'Created Via Resolve');

		// Pure parser sanity checks.
		assert.deepStrictEqual(
			extractCodexCapnRpcCall(['push', ['pipeline', 1, ['retainActiveConversation'], [[newId, { followSavedHistory: true }]]]]),
			{ method: 'retainActiveConversation', args: [newId, { followSavedHistory: true }] },
		);
		assert.strictEqual(
			extractCodexCapnRpcCreatedConversationId(['resolve', 7, { status: 'created', conversationId: createdId }]),
			createdId,
		);
		assert.strictEqual(
			extractCodexCapnRpcCreatedConversationId(JSON.stringify(['resolve', 7, { status: 'created', conversationId: createdId }])),
			createdId,
		);
		assert.strictEqual(
			extractCodexCapnRpcCreatedConversationId(['resolve', 7, { status: 'ok', conversationId: createdId }]),
			undefined,
		);

		// Negative tests: sidebar/list Cap'n Web RPCs MUST NOT bind the tab.
		fireFromWebview({
			type: 'vscode-capn-rpc-message',
			message: ['push', ['pipeline', 1, ['archiveConversation'], [[otherId]]]],
		});
		fireFromWebview({
			type: 'vscode-capn-rpc-message',
			message: ['push', ['pipeline', 1, ['markConversationsAsRead'], [[[otherId]]]]],
		});
		fireFromWebview({
			type: 'vscode-capn-rpc-message',
			message: ['push', ['pipeline', 1, ['discardConversationFromCache'], [[otherId]]]],
		});
		fireFromWebview({
			type: 'vscode-capn-rpc-message',
			message: ['push', ['pipeline', 1, ['resumeConversation'], [[{ conversationId: otherId, intent: 'background' }]]]],
		});
		assert.strictEqual(boundUri(), undefined);

		// 1. ExtHost -> Webview resolve { status: 'created', conversationId } binds immediately.
		fireToWebview({
			type: 'vscode-capn-rpc-message',
			message: ['resolve', 7, { status: 'created', conversationId: createdId }],
		});
		assert.strictEqual(boundUri(), `aexus-codex:/${createdId}`);
		assert.strictEqual(codexInput.getName(), 'Created Via Resolve');

		// 2. Webview -> ExtHost retainActiveConversation binds and applies real title immediately.
		fireFromWebview({
			type: 'vscode-capn-rpc-message',
			message: ['push', ['pipeline', 1, ['retainActiveConversation'], [[newId, { followSavedHistory: true }]]]],
		});
		assert.strictEqual(boundUri(), `aexus-codex:/${newId}`);
		assert.strictEqual(codexInput.getName(), '调研视频场景复刻方案');

		// 3. resumeConversation with intent 'open' binds immediately.
		fireFromWebview({
			type: 'vscode-capn-rpc-message',
			message: ['push', ['pipeline', 1, ['resumeConversation'], [[{ conversationId: resumedId, intent: 'open' }]]]],
		});
		assert.strictEqual(boundUri(), `aexus-codex:/${resumedId}`);
		assert.strictEqual(codexInput.getName(), 'Resumed Capn Thread');

		// 4. startTurnWithOutcome binds AND marks tab streaming; interruptConversationWithOutcome clears streaming.
		fireFromWebview({
			type: 'vscode-capn-rpc-message',
			message: ['push', ['pipeline', 1, ['startTurnWithOutcome'], [[turnId, { request: {} }]]]],
		});
		assert.strictEqual(boundUri(), `aexus-codex:/${turnId}`);
		assert.strictEqual(isNativeWebviewStreaming(codexInput), true);
		assert.deepStrictEqual(streamingUpdates[streamingUpdates.length - 1], { resource: `aexus-codex:/${turnId}`, streaming: true });

		fireFromWebview({
			type: 'vscode-capn-rpc-message',
			message: ['push', ['pipeline', 1, ['interruptConversationWithOutcome'], [[turnId]]]],
		});
		assert.strictEqual(isNativeWebviewStreaming(codexInput), false);
		assert.deepStrictEqual(streamingUpdates[streamingUpdates.length - 1], { resource: `aexus-codex:/${turnId}`, streaming: false });

		// 5. setThreadTitleWithResult syncs title for another thread WITHOUT hijacking the current tab's binding.
		fireFromWebview({
			type: 'vscode-capn-rpc-message',
			message: ['push', ['pipeline', 1, ['setThreadTitleWithResult'], [[otherId, '调研视频场景复刻方案-手动改名', { source: 'manual' }]]]],
		});
		assert.strictEqual(boundUri(), `aexus-codex:/${turnId}`, 'Renaming another thread must not hijack current tab');
		assert.deepStrictEqual(externalUpdates[externalUpdates.length - 1], {
			resource: `aexus-codex:/${otherId}`,
			title: '调研视频场景复刻方案-手动改名',
			custom: true,
		});
	});

	test('auto-recovers poisoned "Codex could not start" tabs on reveal preserving index/pinned/sticky and enforces cooldown', async () => {
		const poisonedHtml = '<!doctype html><html><head><title>Codex could not start</title></head><body><h1>Codex could not start</h1><p>The extension could not start its user interface.</p></body></html>';
		assert.strictEqual(isCodexStartupErrorHtml(poisonedHtml), true);
		assert.strictEqual(isCodexStartupErrorHtml('<h1>Codex could not start</h1><p>The extension could not start its user interface.</p>'), true);
		assert.strictEqual(isCodexStartupErrorHtml('<html><title>Codex</title><body>OK</body></html>'), false);
		assert.strictEqual(isCodexStartupErrorHtml(undefined), false);

		const inst = workbenchInstantiationService(undefined, store);
		inst.stub(ICustomEditorService, { getCustomEditorCapabilities: () => undefined });

		const threadId = '01a2b535-1111-2222-3333-444455556666';
		const sessionRes = URI.from({ scheme: 'aexus-codex', path: '/' + threadId });
		const mockWv1 = createMockOverlayWebview(store);
		const mockWv2 = createMockOverlayWebview(store);

		const poisonedInput = store.add(inst.createInstance(CustomEditorInput, {
			resource: URI.parse(`openai-codex://route/local/${threadId}`),
			viewType: CODEX_EDITOR_VIEW_TYPE,
			preferredName: 'PVZ-PM',
			webviewTitle: 'PVZ-PM',
			iconPath: undefined,
		}, mockWv1.webview, {}));
		poisonedInput.agentSessionResource = sessionRes;

		const reopenedInput = store.add(inst.createInstance(CustomEditorInput, {
			resource: URI.parse(`openai-codex://route/local/${threadId}`),
			viewType: CODEX_EDITOR_VIEW_TYPE,
			preferredName: 'PVZ-PM',
			webviewTitle: 'PVZ-PM',
			iconPath: undefined,
		}, mockWv2.webview, {}));

		const otherTab = store.add(inst.createInstance(CustomEditorInput, {
			resource: URI.parse('openai-codex://route/local/99999999-1111-2222-3333-444455556666'),
			viewType: CODEX_EDITOR_VIEW_TYPE,
			preferredName: 'Other',
			webviewTitle: 'Other',
			iconPath: undefined,
		}, createMockOverlayWebview(store).webview, {}));

		let pageHidden = true;
		const groupEditors: WebviewInput[] = [otherTab, poisonedInput];
		let activeEditor: WebviewInput | undefined = poisonedInput;
		const closedEditors: WebviewInput[] = [];
		const reopenedCalls: Array<{ resource?: URI; options?: { index?: number; pinned?: boolean; sticky?: boolean; override?: string }; group?: IEditorGroup }> = [];

		const group = {
			id: 4,
			get pageHidden() { return pageHidden; },
			get editors() { return groupEditors; },
			get activeEditor() { return activeEditor; },
			getIndexOfEditor: (ed: WebviewInput) => groupEditors.indexOf(ed),
			isPinned: () => true,
			isSticky: () => true,
			closeEditor: async (ed: WebviewInput) => {
				closedEditors.push(ed);
				const idx = groupEditors.indexOf(ed);
				if (idx >= 0) {
					groupEditors.splice(idx, 1);
				}
				if (activeEditor === ed) {
					activeEditor = undefined;
				}
				return true;
			},
		} as unknown as IEditorGroup;

		const onDidActiveEditorChange = store.add(new Emitter<void>());
		const onDidVisibleEditorsChange = store.add(new Emitter<void>());
		const onDidChangeActiveGroup = store.add(new Emitter<IEditorGroup>());
		inst.stub(IEditorGroupsService, {
			groups: [group],
			onDidAddGroup: Event.None,
			onDidChangeActiveGroup: onDidChangeActiveGroup.event,
		} as unknown as IEditorGroupsService);
		inst.stub(IEditorService, {
			onDidEditorsChange: Event.None as unknown as IEditorService['onDidEditorsChange'],
			onDidVisibleEditorsChange: onDidVisibleEditorsChange.event,
			onDidActiveEditorChange: onDidActiveEditorChange.event,
			openEditor: async (
				input: { resource?: URI; options?: { index?: number; pinned?: boolean; sticky?: boolean; override?: string } },
				targetGroup?: IEditorGroup,
			) => {
				reopenedCalls.push({ resource: input.resource, options: input.options, group: targetGroup });
				const idx = input.options?.index ?? groupEditors.length;
				groupEditors.splice(idx, 0, reopenedInput);
				activeEditor = reopenedInput;
				return { input: reopenedInput };
			},
		} as unknown as IEditorService);
		inst.stub(IAdeSessionsService, {
			getSessionTitle: () => 'PVZ-PM',
			getEngineName: () => 'Codex',
			notifySessionBound: () => { },
			syncTitles: () => { },
		} as unknown as IAdeSessionsService);

		store.add(inst.createInstance(AdeNativeSessionBinder));

		// 1. Poisoned HTML arriving while group is pageHidden MUST NOT trigger recovery.
		mockWv1.webview.setHtml(poisonedHtml);
		await Promise.resolve();
		assert.strictEqual(closedEditors.length, 0);
		assert.strictEqual(reopenedCalls.length, 0);

		// 2. Revealing the hidden page immediately recovers the tab at exact index=1, pinned=true, sticky=true.
		pageHidden = false;
		onDidChangeActiveGroup.fire(group);
		await new Promise(resolve => setTimeout(resolve, 10));

		assert.deepStrictEqual(closedEditors, [poisonedInput]);
		assert.strictEqual(reopenedCalls.length, 1);
		assert.strictEqual(reopenedCalls[0].resource?.toString(), `openai-codex://route/local/${threadId}`);
		assert.deepStrictEqual(reopenedCalls[0].options, {
			index: 1,
			pinned: true,
			sticky: true,
			override: CODEX_EDITOR_VIEW_TYPE,
		});
		assert.strictEqual(reopenedCalls[0].group, group);
		assert.strictEqual((reopenedInput as WebviewInput).agentSessionResource?.toString(), sessionRes.toString());

		// 3. Cooldown guard: if reopened tab immediately hits startup error again within 15s, do NOT infinite-loop.
		onDidVisibleEditorsChange.fire();
		mockWv2.webview.setHtml(poisonedHtml);
		await new Promise(resolve => setTimeout(resolve, 10));
		assert.strictEqual(reopenedCalls.length, 1, '15s cooldown must prevent rapid retry loops');
	});

	test('AdeSessionsService batches 1000-session title ingestion into one onDidChangeSessionTitles event, truncates 35KB titles, and tracks isCustomSessionTitle', async () => {
		const inst = workbenchInstantiationService(undefined, store);
		const projectUri = URI.file('/workspace/perf-test');
		const hugePrompt = 'Prompt line 1\n\n' + 'x'.repeat(35_080);
		const sessions = Array.from({ length: 1000 }, (_, i) => ({
			engineId: 'aexus-codex',
			resource: URI.parse(`aexus-codex:/sess-${i}`),
			projectUri,
			label: i === 0 ? hugePrompt : (i === 1 ? 'My Explicit Custom Title' : `Catalog Session ${i}`),
			customLabel: i === 1 ? true : undefined,
			updated: 1000 + i,
		}));

		let renameShouldSucceed = true;
		inst.stub(ICommandService, {
			executeCommand: async <T>(cmd: string): Promise<T | undefined> => {
				if (cmd === 'aexus.agentEngines.catalog') {
					return sessions as unknown as T;
				}
				if (cmd === 'aexus.agentEngines.rename') {
					return renameShouldSucceed as unknown as T;
				}
				return undefined;
			},
		} as unknown as ICommandService);
		inst.stub(IChatSessionsService, {
			onDidChangeSessionItems: Event.None,
			onDidChangeItemsProviders: Event.None,
		} as unknown as IChatSessionsService);

		const service = store.add(inst.createInstance(AdeSessionsService));
		const batchEvents: Array<readonly URI[]> = [];
		store.add(service.onDidChangeSessionTitles(batch => batchEvents.push(batch)));

		const rows = await service.catalog();
		assert.strictEqual(rows.length, 1000);
		assert.strictEqual(batchEvents.length, 1, '1,000 ingested sessions must fire onDidChangeSessionTitles exactly ONCE');
		assert.strictEqual(batchEvents[0].length, 1000);

		const truncatedTitle = service.getSessionTitle(sessions[0].resource);
		assert.ok(truncatedTitle, 'Truncated title must be stored');
		assert.ok(truncatedTitle.length <= MAX_SESSION_TITLE_LENGTH, `Expected <= ${MAX_SESSION_TITLE_LENGTH} chars, got ${truncatedTitle.length}`);
		assert.strictEqual(truncatedTitle.includes('\n'), false, 'Sanitized title must be single-line');
		assert.strictEqual(truncatedTitle.endsWith('…'), true);
		assert.strictEqual(rows[999].label.length <= MAX_SESSION_TITLE_LENGTH, true);

		assert.strictEqual(service.isCustomSessionTitle(sessions[0].resource), false, 'Non-custom catalog session must NOT be marked custom');
		assert.strictEqual(service.isCustomSessionTitle(sessions[1].resource), true, 'Explicit customLabel catalog session must be marked custom');
		assert.strictEqual(service.isCustomSessionTitle(sessions[2].resource), false);

		// Failed optimistic rename: isCustomSessionTitle stays false while pending and after rollback.
		renameShouldSucceed = false;
		const failedRename = service.rename({ engineId: 'aexus-codex', resource: sessions[2].resource }, 'Will Fail Rename');
		assert.strictEqual(service.getSessionTitle(sessions[2].resource), 'Will Fail Rename', 'Optimistic rename is shown while pending');
		assert.strictEqual(service.isCustomSessionTitle(sessions[2].resource), false, 'Unconfirmed pending rename must NOT be marked custom');
		await assert.rejects(failedRename);
		assert.strictEqual(service.getSessionTitle(sessions[2].resource), 'Catalog Session 2', 'Failed rename rolls back cleanly');
		assert.strictEqual(service.isCustomSessionTitle(sessions[2].resource), false);

		// Confirmed rename marks isCustomSessionTitle === true.
		renameShouldSucceed = true;
		await service.rename({ engineId: 'aexus-codex', resource: sessions[2].resource }, 'User Renamed\n  Title');
		assert.strictEqual(service.getSessionTitle(sessions[2].resource), 'User Renamed Title');
		assert.strictEqual(service.isCustomSessionTitle(sessions[2].resource), true);
	});

	test('navigate-in-new-editor-tab with replaceCurrentEditor=true does not prematurely bind an unbound /extension/panel/new tab', async () => {
		const inst = workbenchInstantiationService(undefined, store);
		inst.stub(ICustomEditorService, { getCustomEditorCapabilities: () => undefined });
		const mockWv = createMockOverlayWebview(store);
		const newTab = store.add(inst.createInstance(CustomEditorInput, {
			resource: URI.parse('openai-codex://route/extension/panel/new#c1111111-2222-3333-4444-555555555555'),
			viewType: CODEX_EDITOR_VIEW_TYPE,
			preferredName: undefined,
			webviewTitle: undefined,
			iconPath: undefined,
		}, mockWv.webview, {}));

		const group = { id: 1, editors: [newTab] } as unknown as IEditorGroup;
		inst.stub(IEditorGroupsService, {
			groups: [group],
			onDidAddGroup: Event.None,
		} as unknown as IEditorGroupsService);
		inst.stub(IEditorService, {
			editors: [newTab],
			onDidEditorsChange: Event.None,
			onDidVisibleEditorsChange: Event.None,
			onDidActiveEditorChange: Event.None,
		});
		inst.stub(IAdeSessionsService, {
			getSessionTitle: () => undefined,
			getEngineName: () => 'Codex',
			notifySessionBound: () => { },
			syncTitles: () => { },
		});

		store.add(inst.createInstance(AdeNativeSessionBinder));

		const boundUri = () => newTab.agentSessionResource?.toString();
		const targetId = '01a2c1f0-5a72-7000-8000-000000000001';
		mockWv.onMessage.fire({ message: { type: 'navigate-in-new-editor-tab', replaceCurrentEditor: true, path: `/local/${targetId}` } });
		assert.strictEqual(boundUri(), undefined, 'dying source tab must remain unbound before vscode.open runs');

		// In-place turn on /extension/panel/new (no replaceCurrentEditor) still binds cleanly
		// and marks the webview ready via AdeNativeSessionBinder.
		mockWv.onMessage.fire({
			message: {
				type: 'vscode-capn-rpc-message',
				message: ['push', ['pipeline', 0, ['startTurnWithOutcome'], [[{ conversationId: targetId }]]]],
			},
		});
		assert.strictEqual(boundUri(), `aexus-codex:/${targetId}`);

		// After HTML reload resets readiness, pre-mount bootstrap messages (vscode-capn-rpc-connect)
		// must NOT mark ready or consume replay; navigateCodexEditorToConversation sends ONCE when `ready` arrives.
		const posted: unknown[] = [];
		(mockWv.webview as unknown as { postMessage: (msg: unknown) => Promise<boolean> }).postMessage = async (msg: unknown) => {
			posted.push(msg);
			return true;
		};
		mockWv.onDidChangeHtml.fire('<html><body>Codex reloaded</body></html>');
		assert.strictEqual(navigateCodexEditorToConversation(newTab, targetId), true);
		assert.strictEqual(posted.length, 0, 'cold/reloaded webview must defer postMessage until app ready');
		mockWv.onMessage.fire({ message: { type: 'vscode-capn-rpc-connect', sessionId: 's-1' } });
		assert.strictEqual(posted.length, 0, 'vscode-capn-rpc-connect must not consume pending navigation');
		mockWv.onMessage.fire({ message: { type: 'ready' } });
		assert.strictEqual(posted.length, 1, 'cold/reloaded webview must send navigate-to-route once on ready');
		assert.deepStrictEqual(posted[0], { type: 'navigate-to-route', path: `/local/${targetId}` });
		mockWv.onMessage.fire({ message: { type: 'heartbeat' } });
		assert.strictEqual(posted.length, 1, 'subsequent inbound messages must not replay again');

		// Rebinding to a different conversation cancels pending nav and purges queued navigate-to-route;
		// disposing the tab/binder also purges queued navigate-to-route.
		let stripCalls = 0;
		(mockWv.webview as unknown as Record<symbol, unknown>)[Symbol.for('aexus.codexStripPendingNav')] = () => { stripCalls++; };
		mockWv.onDidChangeHtml.fire('<html><body>Codex reload 2</body></html>');
		assert.strictEqual(navigateCodexEditorToConversation(newTab, targetId), true);
		const otherId = '01a2c1f0-5a72-7000-8000-000000000009';
		mockWv.onMessage.fire({
			message: {
				type: 'vscode-capn-rpc-message',
				message: ['push', ['pipeline', 0, ['startTurnWithOutcome'], [[{ conversationId: otherId }]]]],
			},
		});
		assert.strictEqual(boundUri(), `aexus-codex:/${otherId}`);
		assert.ok(stripCalls >= 1, 'rebinding to a different conversation must purge queued navigate-to-route');
		const countBeforeReady = posted.length;
		mockWv.onMessage.fire({ message: { type: 'ready' } });
		assert.strictEqual(posted.length, countBeforeReady, 'cancelled pending nav must not replay after conversation switch');

		// Initially unbound `/local/A` switching to `B` must cancel pending `/local/A` across BOTH 50ms timer AND `ready`!
		const unboundIdA = '01a2c1f0-5a72-7000-8000-0000000000a1';
		const unboundIdB = '01a2c1f0-5a72-7000-8000-0000000000b2';
		const unboundWv = createMockOverlayWebview(store);
		const unboundPosted: unknown[] = [];
		(unboundWv.webview as unknown as { postMessage: (msg: unknown) => Promise<boolean> }).postMessage = async (msg: unknown) => {
			unboundPosted.push(msg);
			return true;
		};
		const unboundLocalATab = store.add(inst.createInstance(CustomEditorInput, {
			resource: URI.parse(`openai-codex://route/local/${unboundIdA}`),
			viewType: CODEX_EDITOR_VIEW_TYPE,
			preferredName: 'Local A',
			webviewTitle: 'Local A',
			iconPath: undefined,
		}, unboundWv.webview, {}));
		const unboundUri = () => unboundLocalATab.agentSessionResource?.toString();
		assert.strictEqual(unboundUri(), undefined);
		const group2 = { id: 2, editors: [unboundLocalATab] } as unknown as IEditorGroup;
		const inst2 = workbenchInstantiationService(undefined, store);
		inst2.stub(ICustomEditorService, { getCustomEditorCapabilities: () => undefined });
		inst2.stub(IEditorGroupsService, { groups: [group2], onDidAddGroup: Event.None } as unknown as IEditorGroupsService);
		inst2.stub(IEditorService, { editors: [unboundLocalATab], onDidEditorsChange: Event.None, onDidVisibleEditorsChange: Event.None, onDidActiveEditorChange: Event.None });
		inst2.stub(IAdeSessionsService, { getSessionTitle: () => undefined, getEngineName: () => 'Codex', notifySessionBound: () => { }, syncTitles: () => { } });
		store.add(inst2.createInstance(AdeNativeSessionBinder));

		assert.strictEqual(navigateCodexEditorToConversation(unboundLocalATab, unboundIdA), true);
		unboundWv.onMessage.fire({
			message: {
				type: 'vscode-capn-rpc-message',
				message: ['push', ['pipeline', 0, ['startTurnWithOutcome'], [[{ conversationId: unboundIdB }]]]],
			},
		});
		assert.strictEqual(unboundUri(), `aexus-codex:/${unboundIdB}`);
		await new Promise(resolve => setTimeout(resolve, 75));
		unboundWv.onMessage.fire({ message: { type: 'ready' } });
		assert.deepStrictEqual(unboundPosted, [], 'switching initially unbound /local/A to B must cancel pending /local/A across 50ms timer and ready');
	});
});
