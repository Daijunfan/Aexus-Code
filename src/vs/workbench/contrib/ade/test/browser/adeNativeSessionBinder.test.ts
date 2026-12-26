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
import { AdeNativeSessionBinder, CLAUDE_PANEL_VIEW_TYPE, CODEX_EDITOR_VIEW_TYPE, extractClaudeSessionIdFromState } from '../../browser/adeNativeSessionBinder.js';
import { AdeSessionsService, IAdeSessionsService } from '../../browser/adeSessionsService.js';

function createMockOverlayWebview(store: ReturnType<typeof ensureNoDisposablesAreLeakedInTestSuite>, initialState?: string) {
	const onMessage = store.add(new Emitter<WebviewMessageReceivedEvent>());
	const onDidPostMessage = store.add(new Emitter<unknown>());
	const onDidUpdateState = store.add(new Emitter<string | undefined>());
	const webview = new class extends mock<IOverlayWebview>() {
		override origin = 'test-origin';
		override options = {};
		override contentOptions = {};
		override extension = undefined;
		override state = initialState;
		override onMessage = onMessage.event;
		override onDidPostMessage = onDidPostMessage.event;
		override onDidUpdateState = onDidUpdateState.event;
		override setTitle() { }
		override dispose() { }
	}();
	return { webview, onMessage, onDidPostMessage, onDidUpdateState };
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

		// rename_session propagates immediately.
		claudeMock.onMessage.fire({ message: { type: 'request', request: { type: 'rename_session', sessionId: claudeId, title: 'Renamed Claude' } }, transfer: [] });
		assert.deepStrictEqual(externalUpdates, [{ resource: `aexus-claude:/${claudeId}`, label: 'Renamed Claude', custom: true }]);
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
});
