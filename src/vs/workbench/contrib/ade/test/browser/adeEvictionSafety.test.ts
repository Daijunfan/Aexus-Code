/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { mainWindow } from '../../../../../base/browser/window.js';
import { timeout } from '../../../../../base/common/async.js';
import { Emitter, Event } from '../../../../../base/common/event.js';
import { observableValue } from '../../../../../base/common/observable.js';
import { URI } from '../../../../../base/common/uri.js';
import { upcastPartial } from '../../../../../base/test/common/mock.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { runWithFakedTimers } from '../../../../../base/test/common/virtualScheduling/index.js';
import { ICommandService } from '../../../../../platform/commands/common/commands.js';
import { EditorInput } from '../../../../common/editor/editorInput.js';
import { IEditorGroup, IEditorGroupsService } from '../../../../services/editor/common/editorGroupsService.js';
import { IEditorService } from '../../../../services/editor/common/editorService.js';
import { IWorkbenchLayoutService } from '../../../../services/layout/browser/layoutService.js';
import { workbenchInstantiationService } from '../../../../test/browser/workbenchTestServices.js';
import { IChatSessionsService } from '../../../chat/common/chatSessionsService.js';
import { OverlayWebview } from '../../../webview/browser/overlayWebview.js';
import { IOverlayWebview, IWebviewElement, IWebviewService, WebviewMessageReceivedEvent } from '../../../webview/browser/webview.js';
import { WebviewInput } from '../../../webviewPanel/browser/webviewEditorInput.js';
import { codexEditorResource, extractSessionRecoveryMetadata, markProvisionalDraftEditor } from '../../browser/adeNativeEditor.js';
import { AdeNativeSessionBinder, CODEX_EDITOR_VIEW_TYPE, getLastWebviewInteractionAt } from '../../browser/adeNativeSessionBinder.js';
import { AdePageTab, AdePageTabSerializer } from '../../browser/adePageTab.js';
import { AdeExtensionWebviewEditorInput } from '../../browser/adeSessionEditor.js';
import { AdeSessionsService, IAdeSessionsService, schedulePassiveStreamingPrune } from '../../browser/adeSessionsService.js';

suite('ADE eviction safety', () => {
	const store = ensureNoDisposablesAreLeakedInTestSuite();

	test('only a mounted frame counts, including when shared by two pages', () => {
		const inst = workbenchInstantiationService(undefined, store);
		inst.stub(IAdeSessionsService, { getEngineName: () => 'Agent' });
		inst.stub(IWorkbenchLayoutService, { getContainer: () => document.createElement('div') });
		inst.stub(IWebviewService, { createWebviewElement: () => upcastPartial<IWebviewElement>({
			id: 'mounted-frame', lastInteractionAt: 1234, onDidFocus: Event.None, onDidBlur: Event.None, onDidClickLink: Event.None,
			onMessage: Event.None, onDidPostMessage: Event.None, onMissingCsp: Event.None, onDidWheel: Event.None,
			onFatalError: Event.None, onDidScroll: Event.None, onDidUpdateState: Event.None,
			intrinsicContentSize: observableValue('size', undefined),
			mountTo() { }, setContextKeyService() { }, dispose() { },
		}) });
		const create = (session: string) => store.add(inst.createInstance(AdeExtensionWebviewEditorInput, 'antigravity', 'panel', 'google.google-antigravity', 'aexus-antigravity', {
			session, nativeId: 'shared', projectId: 'file:///qa/project',
		}));
		const a = create('aexus-antigravity:/shared');
		const b = create('aexus-antigravity:/shared');
		assert.strictEqual(a.getSurfaceKey(), b.getSurfaceKey());
		assert.notStrictEqual(a.getSurfaceKey(), create('aexus-antigravity:/other').getSurfaceKey());
		assert.strictEqual(a.hasLiveSurface(), false);
		const overlay = a.surface.viewDisposables.add(inst.createInstance(OverlayWebview, { options: {}, contentOptions: {}, title: undefined, extension: undefined }));
		a.surface.overlay = overlay;
		assert.strictEqual(overlay.hasMountedWebview, false);
		assert.strictEqual(overlay.frameName, undefined);
		assert.strictEqual(b.hasLiveSurface(), false);
		overlay.claim(a, mainWindow, undefined);
		assert.strictEqual(overlay.hasMountedWebview, true);
		assert.strictEqual(overlay.frameName, 'mounted-frame');
		assert.strictEqual(b.hasLiveSurface(), true);
		assert.strictEqual(getLastWebviewInteractionAt(b), 1234);
		overlay.release(a);
		assert.strictEqual(overlay.frameName, undefined);
		assert.strictEqual(a.hasLiveSurface(), false);
		assert.strictEqual(extractSessionRecoveryMetadata(b)?.projectUri?.path, '/qa/project');
	});

	function createService(editors: EditorInput[] = []) {
		const inst = workbenchInstantiationService(undefined, store);
		inst.stub(IChatSessionsService, { onDidChangeAvailability: Event.None, onDidChangeSessionItems: Event.None, onDidChangeItemsProviders: Event.None });
		inst.stub(IEditorService, { editors, onDidEditorsChange: Event.None, onDidVisibleEditorsChange: Event.None, onDidActiveEditorChange: Event.None });
		return inst;
	}

	test('live provisional host wins over cached metadata and survives a page tab round trip', async () => {
		const inst = createService();
		const resource = URI.parse('aexus-codex:/draft');
		const projectUri = URI.file('/qa/project');
		const codexHostQuery = 'hostId=remote&threadAccess=ro';
		const row = { resource, projectUri, engineId: resource.scheme, nativeId: 'draft', label: 'Draft', unmaterialized: true, codexHostQuery: 'hostId=stale' };
		inst.stub(ICommandService, { executeCommand: async <T>() => row as T });
		const service = store.add(inst.createInstance(AdeSessionsService));
		inst.stub(IAdeSessionsService, service);
		await service.refreshSessionTitle(resource);
		assert.strictEqual(service.getSessionMeta(resource)?.codexHostQuery, row.codexHostQuery);
		const input = store.add(new class extends EditorInput {
			override get typeId() { return 'test.codex'; }
			readonly resource = codexEditorResource();
			override getName() { return 'Draft'; }
		}());
		assert.strictEqual(extractSessionRecoveryMetadata(input), undefined);
		markProvisionalDraftEditor(input, resource, codexHostQuery);
		const metadata = extractSessionRecoveryMetadata(input, service.getSessionMeta(resource));
		assert.ok(metadata?.projectUri);
		assert.strictEqual(metadata.resource.toString(), resource.toString());
		assert.strictEqual(metadata.projectUri.toString(), projectUri.toString());
		assert.strictEqual(metadata.engineId, row.engineId);
		assert.strictEqual(metadata.nativeId, row.nativeId);
		assert.strictEqual(metadata.label, row.label);
		assert.strictEqual(metadata.provisional, true);
		assert.strictEqual(metadata.codexHostQuery, codexHostQuery);
		assert.strictEqual(metadata.unmaterialized, true);
		const tab = store.add(inst.createInstance(AdePageTab, { ...metadata, projectUri: metadata.projectUri, hibernated: true }));
		const serializer = new AdePageTabSerializer();
		const restored = store.add(serializer.deserialize(inst, serializer.serialize(tab)));
		assert.deepStrictEqual(extractSessionRecoveryMetadata(restored), metadata);
	});

	test('LRU keeps recently read titles and manual renames within the 2,000 title budget', () => {
		const service = store.add(createService().createInstance(AdeSessionsService));
		const resource = (i: number) => URI.parse('aexus-codex:/thread-' + i);
		service.applyExternalTitleUpdate(resource(0), 'Manual', true);
		for (let i = 1; i < 2000; i++) { service.applyExternalTitleUpdate(resource(i), 'Title ' + i); }
		assert.strictEqual(service.getSessionTitle(resource(1)), 'Title 1');
		service.applyExternalTitleUpdate(resource(2000), 'New');
		assert.strictEqual(service.getSessionTitle(resource(0)), 'Manual');
		assert.strictEqual(service.getSessionTitle(resource(1)), 'Title 1');
		assert.strictEqual(service.getSessionTitle(resource(2)), undefined);
		assert.strictEqual(service.getSessionTitle(resource(2000)), 'New');
	});

	test('title scans coalesce and flush on disposal, streaming expiry keeps refreshed entries', () => runWithFakedTimers({ useFakeTimers: true, startTime: 1_000 }, async () => {
		let scans = 0;
		const editor = upcastPartial<EditorInput & { notifySessionTitleChanged(): void }>({ typeId: 'workbench.input.adeRemote', notifySessionTitleChanged: () => scans++ });
		const service = store.add(createService([editor]).createInstance(AdeSessionsService));
		const stale = URI.parse('aexus-codex:/stale');
		const active = URI.parse('aexus-codex:/active');
		const resources = new Map([[stale.toString(), Date.now()]]);
		const prune = store.add(schedulePassiveStreamingPrune(resources, 10 * 60_000));
		service.setPassiveStreaming(stale, true);
		service.setPassiveStreaming(active, true);
		service.syncTitles();
		service.syncTitles();
		await timeout(49);
		assert.strictEqual(scans, 0);
		await timeout(1);
		assert.strictEqual(scans, 1);
		await timeout(9 * 60_000);
		service.setPassiveStreaming(active, true);
		resources.set(active.toString(), Date.now());
		await timeout(60_000);
		assert.deepStrictEqual([...resources.keys()], [active.toString()]);
		prune.dispose();
		assert.strictEqual(service.isSessionRunning(stale), false);
		assert.ok(service.isSessionRunning(active));
		service.syncTitles();
		service.dispose();
		assert.strictEqual(scans, 2);
		await timeout(100);
		assert.strictEqual(scans, 2);
	}));

	test('an outgoing turn records interaction before the native session binds', () => {
		const editors: EditorInput[] = [];
		const inst = createService(editors);
		const messages = store.add(new Emitter<WebviewMessageReceivedEvent>());
		const posted = store.add(new Emitter<unknown>());
		const overlay = upcastPartial<IOverlayWebview>({
			onMessage: messages.event, onDidPostMessage: posted.event, onDidUpdateState: Event.None, onDidChangeHtml: Event.None, dispose() { },
		});
		const input = store.add(inst.createInstance(WebviewInput, { viewType: CODEX_EDITOR_VIEW_TYPE, name: 'Codex', providedId: undefined, iconPath: undefined }, overlay));
		editors.push(input);
		inst.stub(IAdeSessionsService, {});
		inst.stub(IEditorGroupsService, { groups: [upcastPartial<IEditorGroup>({ editors })], onDidAddGroup: Event.None });
		store.add(inst.createInstance(AdeNativeSessionBinder));
		posted.fire({ type: 'mcp-notification', message: { method: 'turn/started', params: { threadId: '01a2b090-1111-2222-3333-444455556666' } } });
		assert.strictEqual(getLastWebviewInteractionAt(input), undefined);
		messages.fire({ message: { type: 'mcp-request', request: { method: 'turn/start' } } });
		assert.ok(getLastWebviewInteractionAt(input));
		posted.fire({ type: 'mcp-notification', message: { method: 'turn/completed', params: { threadId: '01a2b090-1111-2222-3333-444455556666' } } });
	});
});
