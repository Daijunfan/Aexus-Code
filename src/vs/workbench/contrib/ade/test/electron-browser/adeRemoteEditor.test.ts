/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { Emitter, Event } from '../../../../../base/common/event.js';
import { URI } from '../../../../../base/common/uri.js';
import { mock } from '../../../../../base/test/common/mock.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { ITextModelService } from '../../../../../editor/common/services/resolverService.js';
import { IBrowserViewTitleChangeEvent } from '../../../../../platform/browserView/common/browserView.js';
import { CommandsRegistry, ICommandService } from '../../../../../platform/commands/common/commands.js';
import { ColorScheme } from '../../../../../platform/theme/common/theme.js';
import { IColorTheme, IThemeService } from '../../../../../platform/theme/common/themeService.js';
import { EditorInput } from '../../../../common/editor/editorInput.js';
import { IEditorGroup, IEditorGroupsService } from '../../../../services/editor/common/editorGroupsService.js';
import { IEditorService } from '../../../../services/editor/common/editorService.js';
import { workbenchInstantiationService } from '../../../../test/browser/workbenchTestServices.js';
import { IBrowserViewModel, IBrowserViewWorkbenchService } from '../../../browserView/common/browserView.js';
import { IAdeSessionsService } from '../../browser/adeSessionsService.js';
import {
	bindRemoteThemeSync,
	evictAllWarmRemoteViews,
	parseRemoteBrowserTabTitle,
	RemoteAgentInput,
	RemoteAgentSerializer,
	resolveRemoteHostTheme,
} from '../../electron-browser/adeRemoteEditor.js';

suite('RemoteAgentInput session binding, title sync & serialization', () => {
	const store = ensureNoDisposablesAreLeakedInTestSuite();

	teardown(() => {
		evictAllWarmRemoteViews();
	});

	test('parseRemoteBrowserTabTitle strips workbench chrome and ignores generic/folder titles', () => {
		assert.strictEqual(
			parseRemoteBrowserTabTitle('构建高级生命实验室 — AtomLife [SSH: bupt208] — Aexus Code', '/home/djf/develop/CS/AtomLife'),
			'构建高级生命实验室',
		);
		assert.strictEqual(
			parseRemoteBrowserTabTitle('● 启动GPU工厂圆桌规划 — Lithos — Visual Studio Code', '/home/djf/develop/CS/Lithos'),
			'启动GPU工厂圆桌规划',
		);
		assert.strictEqual(parseRemoteBrowserTabTitle('Codex — AtomLife — Aexus Code', '/home/djf/develop/CS/AtomLife'), undefined);
		assert.strictEqual(parseRemoteBrowserTabTitle('new — Atlas — Aexus Code', '/home/djf/develop/CS/Atlas'), undefined);
		assert.strictEqual(parseRemoteBrowserTabTitle('AtomLife — Aexus Code', '/home/djf/develop/CS/AtomLife'), undefined);
		assert.strictEqual(parseRemoteBrowserTabTitle('codex Session 01a2b17c — Aexus Code', '/home/djf/develop/CS/Lithos'), undefined);
		assert.strictEqual(parseRemoteBrowserTabTitle('Aexus Code'), undefined);
		// Reject raw loopback URLs, host:port, and query-param/token titles.
		assert.strictEqual(parseRemoteBrowserTabTitle('127.0.0.1:44423/?aexusViewId=abc&tkn=deadbeef'), undefined);
		assert.strictEqual(parseRemoteBrowserTabTitle('http://127.0.0.1:44423/?aexusViewId=abc'), undefined);
		assert.strictEqual(parseRemoteBrowserTabTitle('localhost:44423/?aexusRemote=1'), undefined);
		assert.strictEqual(parseRemoteBrowserTabTitle('[::1]:8080/index.html'), undefined);
		assert.strictEqual(parseRemoteBrowserTabTitle('foo?tkn=123456 — Aexus Code'), undefined);
		assert.strictEqual(parseRemoteBrowserTabTitle('foo?aexusTheme=Default+Light+Modern'), undefined);
		assert.strictEqual(parseRemoteBrowserTabTitle('foo?aexusThemeKind=light'), undefined);
	});

	test('binds provisional remote draft via _aexus.updateRemoteTabSession, syncs onDidChangeTitle fallback, matches bound session, and serializes canonical request', async () => {
		const inst = workbenchInstantiationService(undefined, store);
		const onDidChangeSessionTitle = store.add(new Emitter<URI>());
		const onDidRenameSession = store.add(new Emitter<{ resource: URI; label: string }>());
		const titles = new Map<string, string>();
		const externalUpdates: Array<{ resource: string; label: string; custom?: boolean }> = [];

		inst.stub(IAdeSessionsService, {
			onDidChangeEngines: Event.None,
			onDidChangeSessions: Event.None,
			onDidChangeSessionTitle: onDidChangeSessionTitle.event,
			onDidRenameSession: onDidRenameSession.event,
			getEngineName: () => 'Codex',
			getIcon: () => undefined,
			getSessionTitle: (res: URI) => titles.get(res.toString()),
			applyExternalTitleUpdate: (res: URI, label: string, custom?: boolean) => {
				titles.set(res.toString(), label);
				externalUpdates.push({ resource: res.toString(), label, custom });
				onDidChangeSessionTitle.fire(res);
			},
		});

		const titleEmitter = store.add(new Emitter<IBrowserViewTitleChangeEvent>());
		const disposeEmitter = store.add(new Emitter<void>());
		const fakeModel = new class extends mock<IBrowserViewModel>() {
			override title = 'Codex — AtomLife — Aexus Code';
			override error = undefined;
			override onDidChangeTitle = titleEmitter.event;
			override onWillDispose = disposeEmitter.event;
			override dispose(): void { disposeEmitter.fire(); }
		}();

		inst.stub(IBrowserViewWorkbenchService, {
			createExternalBrowserView: async () => fakeModel,
		});
		inst.stub(ICommandService, {
			executeCommand: async <T>(cmd: string) => {
				if (cmd === '_aexus.acquireRemoteView') {
					return 'http://127.0.0.1:41234/?aexusViewId=test' as T;
				}
				return undefined as T;
			},
		});

		const draftRequest = URI.parse('aexus-native://aexus+bupt208/home/djf/develop/CS/AtomLife?codex');
		const input = store.add(inst.createInstance(RemoteAgentInput, draftRequest, undefined, undefined, 'draft-atomlife'));
		assert.strictEqual(input.getName(), 'Codex');
		assert.strictEqual(input.sessionResource, undefined);

		let labelEvents = 0;
		store.add(input.onDidChangeLabel(() => labelEvents++));

		// Connect model to verify zero-SSH IBrowserViewModel.onDidChangeTitle fallback works even before bind.
		await input.getModel();
		titleEmitter.fire({ title: '临时标题 — AtomLife — Aexus Code' });
		assert.strictEqual(input.getName(), '临时标题');
		assert.ok(labelEvents >= 1);

		// Bridge command binds the exact tab by handle without tearing down the live model.
		const realId = '01a2b165-bd45-7d50-bc16-e901eb86594d';
		const cmd = CommandsRegistry.getCommand('_aexus.updateRemoteTabSession');
		assert.ok(cmd, '_aexus.updateRemoteTabSession command must be registered');
		const updated = inst.invokeFunction(accessor => cmd.handler(accessor, {
			handle: input.currentHandle,
			alias: 'bupt208',
			folderPath: '/home/djf/develop/CS/AtomLife',
			engine: 'codex',
			sessionId: realId,
			label: '构建高级生命实验室',
			custom: false,
		}));
		assert.strictEqual(updated, true);
		assert.strictEqual((input.sessionResource as URI | undefined)?.toString(), `aexus-codex:/${realId}`);
		assert.strictEqual(input.effectiveRequest.fragment, realId);
		assert.strictEqual(input.getName(), '构建高级生命实验室');
		assert.strictEqual(input.getConnectedModel(), fakeModel, 'Binding must keep live WebContentsView intact');
		assert.deepStrictEqual(externalUpdates, [{ resource: `aexus-codex:/${realId}`, label: '构建高级生命实验室', custom: false }]);

		// Matching against a canonical RemoteAgentInput for the same session succeeds (prevents duplicate tab).
		const canonicalInput = store.add(inst.createInstance(
			RemoteAgentInput,
			draftRequest.with({ fragment: realId }),
			URI.parse(`aexus-codex:/${realId}`),
			'构建高级生命实验室',
			undefined,
		));
		assert.strictEqual(input.matches(canonicalInput), true);

		// Serializer persists canonical bound request + sessionResource + resolved label without draftId.
		const serializer = new RemoteAgentSerializer();
		const serializedRaw = serializer.serialize(input);
		const serialized = JSON.parse(serializedRaw);
		assert.strictEqual(URI.revive(serialized.request)?.fragment, realId);
		assert.strictEqual(URI.revive(serialized.session)?.toString(), `aexus-codex:/${realId}`);
		assert.strictEqual(serialized.label, '构建高级生命实验室');
		assert.strictEqual(serialized.draftId, undefined);

		const revived = store.add(serializer.deserialize(inst, serializedRaw) as RemoteAgentInput);
		assert.strictEqual(revived.effectiveRequest.fragment, realId);
		assert.strictEqual(revived.sessionResource?.toString(), `aexus-codex:/${realId}`);
		assert.strictEqual(revived.getName(), '构建高级生命实验室');
		store.add({ dispose: () => evictAllWarmRemoteViews() });
	});

	test('_aexus.remoteHostReconnected updates live RemoteAgentView URL on port/token change while preserving query params', async () => {
		const inst = workbenchInstantiationService(undefined, store);
		inst.stub(IAdeSessionsService, {
			onDidChangeEngines: Event.None,
			onDidChangeSessions: Event.None,
			getEngineName: () => 'Codex',
			getIcon: () => undefined,
		});

		const loadedUrls: string[] = [];
		const disposeEmitter = store.add(new Emitter<void>());
		const fakeModel = new class extends mock<IBrowserViewModel>() {
			override url = 'http://127.0.0.1:41234/?tkn=oldtok&aexusViewId=v1&aexusViewPort=51111&folder=%2Fhome%2Fdjf%2FAtomLife&aexusSession=codex&conversation=conv-1';
			override title = '';
			override error = undefined;
			override onDidChangeTitle = Event.None;
			override onWillDispose = disposeEmitter.event;
			override async loadURL(nextUrl: string): Promise<void> {
				loadedUrls.push(nextUrl);
				this.url = nextUrl;
			}
			override dispose(): void { disposeEmitter.fire(); }
		}();

		inst.stub(IBrowserViewWorkbenchService, {
			createExternalBrowserView: async () => fakeModel,
		});
		inst.stub(ICommandService, {
			executeCommand: async <T>(cmd: string) => {
				if (cmd === '_aexus.acquireRemoteView') {
					return 'http://127.0.0.1:41234/?tkn=oldtok&aexusViewId=v1&aexusViewPort=51111' as T;
				}
				return undefined as T;
			},
		});

		const req = URI.parse('aexus-native://aexus+bupt208/home/djf/AtomLife?codex#conv-1');
		const input = store.add(inst.createInstance(RemoteAgentInput, req, undefined, undefined, undefined));
		await input.getModel();

		const reconnectCmd = CommandsRegistry.getCommand('_aexus.remoteHostReconnected');
		assert.ok(reconnectCmd, '_aexus.remoteHostReconnected command must be registered');

		// Same port & same token -> transparent no-op (WebSocket reconnects without page reload).
		const sameCount = await inst.invokeFunction(accessor => reconnectCmd.handler(accessor, { alias: 'bupt208', port: 41234, token: 'oldtok' }));
		assert.strictEqual(sameCount, 0);
		assert.deepStrictEqual(loadedUrls, []);

		// Different alias -> untouched.
		const otherHostCount = await inst.invokeFunction(accessor => reconnectCmd.handler(accessor, { alias: 'other-host', port: 49999, token: 'newtok' }));
		assert.strictEqual(otherHostCount, 0);
		assert.deepStrictEqual(loadedUrls, []);

		// New port + token -> reloads matching view with preserved query params.
		const updatedCount = await inst.invokeFunction(accessor => reconnectCmd.handler(accessor, { alias: 'BUPT208', port: 45678, token: 'newtok' }));
		assert.strictEqual(updatedCount, 1);
		assert.strictEqual(loadedUrls.length, 1);
		const reloaded = new URL(loadedUrls[0]);
		assert.strictEqual(reloaded.origin, 'http://127.0.0.1:45678');
		assert.strictEqual(reloaded.searchParams.get('tkn'), 'newtok');
		assert.strictEqual(reloaded.searchParams.get('aexusViewId'), 'v1');
		assert.strictEqual(reloaded.searchParams.get('aexusViewPort'), '51111');
		assert.strictEqual(reloaded.searchParams.get('folder'), '/home/djf/AtomLife');
		assert.strictEqual(reloaded.searchParams.get('aexusSession'), 'codex');
		assert.strictEqual(reloaded.searchParams.get('conversation'), 'conv-1');
		store.add({ dispose: () => evictAllWarmRemoteViews() });
	});

	test('notifySessionTitleChanged only fires onDidChangeLabel when getName() actually changes and never recurses', () => {
		const inst = workbenchInstantiationService(undefined, store);
		let remoteTitle: string | undefined = 'Initial Title';
		inst.stub(IAdeSessionsService, {
			onDidChangeEngines: Event.None,
			onDidChangeSessions: Event.None,
			getEngineName: () => 'Codex',
			getIcon: () => undefined,
			getSessionTitle: () => remoteTitle,
		});

		const req = URI.parse('aexus-native://aexus+bupt208/home/djf/AtomLife?codex#conv-no-loop');
		const input = store.add(inst.createInstance(RemoteAgentInput, req, URI.parse('aexus-codex:/conv-no-loop'), undefined, undefined));
		assert.strictEqual(input.getName(), 'Initial Title');

		let fires = 0;
		store.add(input.onDidChangeLabel(() => {
			fires++;
			// Simulate EditorGroupView.onDidGroupModelChange -> AdeSessionsService.syncTitles -> notifySessionTitleChanged re-entry!
			input.notifySessionTitleChanged();
		}));

		// Unchanged title -> 0 events.
		input.notifySessionTitleChanged();
		input.notifySessionTitleChanged();
		assert.strictEqual(fires, 0);

		// Changed title -> exactly 1 event even with re-entrant callback!
		remoteTitle = 'Renamed Title';
		input.notifySessionTitleChanged();
		assert.strictEqual(fires, 1);
		assert.strictEqual(input.getName(), 'Renamed Title');

		// Repeated calls after rename -> still 0 additional events.
		input.notifySessionTitleChanged();
		assert.strictEqual(fires, 1);
	});

	test('unbound RemoteAgentInput draft auto-binds from sessions.onDidChangeSessions without extra SSH calls', () => {
		const inst = workbenchInstantiationService(undefined, store);
		const onDidChangeSessions = store.add(new Emitter<void>());
		const realId = '01a2b200-1111-2222-3333-444455556666';
		let cachedSessions = [] as Array<{
			readonly engineId: string;
			readonly resource: URI;
			readonly projectUri: URI;
			readonly label: string;
			readonly nativeId: string;
			readonly updated: number;
		}>;

		inst.stub(IAdeSessionsService, {
			onDidChangeEngines: Event.None,
			onDidChangeSessions: onDidChangeSessions.event,
			getEngineName: () => 'Codex',
			getIcon: () => undefined,
			getCachedSessions: () => cachedSessions,
		});

		const draftReq = URI.parse('aexus-native://aexus+bupt208/home/djf/develop/CS/Atlas?codex');
		const input = store.add(inst.createInstance(RemoteAgentInput, draftReq, undefined, undefined, 'draft-atlas'));
		assert.strictEqual(input.getName(), 'Codex');
		assert.strictEqual(input.sessionResource, undefined);

		cachedSessions = [{
			engineId: 'aexus-codex',
			resource: URI.parse(`aexus-codex:/${realId}`),
			projectUri: URI.parse('aexus-ssh://bupt208/home/djf/develop/CS/Atlas'),
			label: '规划 Atlas 圆桌团队与项目启动',
			nativeId: realId,
			updated: Date.now(),
		}];
		onDidChangeSessions.fire();

		assert.strictEqual((input.sessionResource as URI | undefined)?.toString(), `aexus-codex:/${realId}`);
		assert.strictEqual(input.effectiveRequest.fragment, realId);
		assert.strictEqual(input.getName(), '规划 Atlas 圆桌团队与项目启动');
	});

	test('propagates forked browser title changes without overwriting custom titles and opens remote files beside session editors', async () => {
		const inst = workbenchInstantiationService(undefined, store);
		const onDidChangeSessionTitle = store.add(new Emitter<URI>());
		let currentTitle = 'cyber-Havoc (fork)';
		let currentCustom = false;
		const appliedUpdates: Array<{ label: string; custom?: boolean }> = [];

		inst.stub(IAdeSessionsService, {
			onDidChangeEngines: Event.None,
			onDidChangeSessions: Event.None,
			onDidChangeSessionTitle: onDidChangeSessionTitle.event,
			getEngineName: () => 'Claude Code',
			getIcon: () => undefined,
			getSessionTitle: () => currentTitle,
			applyExternalTitleUpdate: (res: URI, label: string, custom?: boolean) => {
				appliedUpdates.push({ label, custom });
				if (custom || !currentCustom) {
					currentTitle = label;
					if (custom) { currentCustom = true; }
					onDidChangeSessionTitle.fire(res);
				}
			},
		});

		const titleEmitter = store.add(new Emitter<IBrowserViewTitleChangeEvent>());
		const disposeEmitter = store.add(new Emitter<void>());
		const fakeModel = new class extends mock<IBrowserViewModel>() {
			override title = 'cyber-Havoc (fork) — Aexus Code';
			override error = undefined;
			override onDidChangeTitle = titleEmitter.event;
			override onWillDispose = disposeEmitter.event;
			override dispose(): void { disposeEmitter.fire(); }
		}();
		inst.stub(IBrowserViewWorkbenchService, { createExternalBrowserView: async () => fakeModel });
		inst.stub(ICommandService, {
			executeCommand: async <T>(cmd: string) => cmd === '_aexus.acquireRemoteView' ? 'http://127.0.0.1:44423/?aexusViewId=v1' as T : undefined as T,
		});

		const req = URI.parse('aexus-native://aexus+bupt208/home/djf/proj?claude#fork-1');
		const input = store.add(inst.createInstance(RemoteAgentInput, req, URI.parse('aexus-claude:/fork-1'), undefined, undefined));
		await input.getModel();
		assert.strictEqual(input.getName(), 'cyber-Havoc (fork)');

		// Loopback URL title must be ignored completely.
		titleEmitter.fire({ title: '127.0.0.1:44423/?aexusViewId=v1&tkn=secret' });
		assert.strictEqual(input.getName(), 'cyber-Havoc (fork)');
		assert.strictEqual(appliedUpdates.length, 0);

		// Genuine remote fork title change propagates immediately even when svcTitle was already non-generic.
		titleEmitter.fire({ title: 'cyber-Havoc (fork) (fork) — proj — Aexus Code' });
		assert.strictEqual(input.getName(), 'cyber-Havoc (fork) (fork)');
		assert.deepStrictEqual(appliedUpdates, [{ label: 'cyber-Havoc (fork) (fork)', custom: false }]);

		// Explicit user custom title is preserved if browser later emits a non-custom title.
		currentTitle = 'My Custom Name';
		currentCustom = true;
		titleEmitter.fire({ title: 'Stale Browser Title — proj — Aexus Code' });
		assert.strictEqual(input.getName(), 'My Custom Name');

		// _aexus.openRemoteFileInHost pins active session editor and opens file as a full-width tab in activeGroup
		// (or reuses an existing unlocked visible non-session split group on the SAME window & active page).
		const openedCalls: Array<{ ed: unknown; group: unknown; pinned?: boolean }> = [];
		let openEditorPaneId: string | undefined = 'workbench.editors.files.textFileEditor';
		let pinnedSession = false;
		const sessionGroup = {
			id: 1,
			windowId: 1,
			isLocked: false,
			activeEditor: input,
			editors: [input],
			pinEditor: (ed: EditorInput) => { if (ed === input) { pinnedSession = true; } },
		} as unknown as IEditorGroup;
		const codeGroup = {
			id: 2,
			windowId: 1,
			isLocked: false,
			activeEditor: undefined,
			editors: [],
		} as unknown as IEditorGroup;
		const lockedCodeGroup = {
			id: 3,
			windowId: 1,
			isLocked: true,
			activeEditor: undefined,
			editors: [],
		} as unknown as IEditorGroup;
		const auxWindowCodeGroup = {
			id: 4,
			windowId: 2,
			isLocked: false,
			activeEditor: undefined,
			editors: [],
		} as unknown as IEditorGroup;
		let allGroups: IEditorGroup[] = [sessionGroup];
		let currentActiveGroup: IEditorGroup = sessionGroup;

		inst.stub(IEditorGroupsService, {
			get groups() { return allGroups; },
			get activeGroup() { return currentActiveGroup; },
		} as unknown as IEditorGroupsService);
		inst.stub(IEditorService, {
			openEditor: async (ed: { options?: { pinned?: boolean } }, group?: unknown) => {
				openedCalls.push({ ed, group, pinned: ed.options?.pinned });
				if (ed instanceof RemoteAgentInput) {
					store.add(ed);
				}
				return openEditorPaneId ? { getId: () => openEditorPaneId } : undefined;
			},
		} as unknown as IEditorService);

		inst.stub(ITextModelService, {
			registerTextModelContentProvider: () => ({ dispose: () => { } }),
		} as unknown as ITextModelService);

		const openCmd = CommandsRegistry.getCommand('_aexus.openRemoteFileInHost')!;
		const ok1 = await inst.invokeFunction(accessor => openCmd.handler(accessor, URI.parse('aexus-ssh://bupt208/home/djf/proj/README.md')));
		assert.strictEqual(ok1, true);
		assert.strictEqual(pinnedSession, true);
		assert.deepStrictEqual({ group: openedCalls[0].group, pinned: openedCalls[0].pinned }, { group: sessionGroup, pinned: true });

		// Return false when openEditor returns undefined or workbench.editors.errorEditor (never fabricate opened: true).
		openEditorPaneId = undefined;
		const failedOpen = await inst.invokeFunction(accessor => openCmd.handler(accessor, URI.parse('aexus-ssh://bupt208/home/djf/proj/README.md')));
		assert.strictEqual(failedOpen, false);
		openEditorPaneId = 'workbench.editors.errorEditor';
		const errorPaneOpen = await inst.invokeFunction(accessor => openCmd.handler(accessor, URI.parse('aexus-ssh://bupt208/home/djf/proj/README.md')));
		assert.strictEqual(errorPaneOpen, false, 'Error editor pane must return false');

		// _aexus.openRemoteTab also propagates real boolean (false on error editor, true on valid pane).
		const openTabCmd = CommandsRegistry.getCommand('_aexus.openRemoteTab')!;
		const failedPromote = await inst.invokeFunction(accessor => openTabCmd.handler(accessor, req.with({ fragment: 'fork-err' }), URI.parse('aexus-claude:/fork-err'), 'Fork Err'));
		assert.strictEqual(failedPromote, false);
		openEditorPaneId = 'workbench.editors.files.textFileEditor';
		const okPromote = await inst.invokeFunction(accessor => openTabCmd.handler(accessor, req.with({ fragment: 'fork-ok' }), URI.parse('aexus-claude:/fork-ok'), 'Fork Ok'));
		assert.strictEqual(okPromote, true);

		// Ignore pageHidden groups, locked groups, and auxiliary-window groups.
		const hiddenOtherPageGroup = {
			id: 99,
			windowId: 1,
			pageHidden: true,
			isLocked: false,
			activeEditor: undefined,
			editors: [],
		} as unknown as IEditorGroup;
		allGroups = [sessionGroup, hiddenOtherPageGroup, lockedCodeGroup, auxWindowCodeGroup];
		await inst.invokeFunction(accessor => openCmd.handler(accessor, URI.parse('aexus-ssh://bupt208/home/djf/proj/README.md')));
		assert.strictEqual(openedCalls.at(-1)?.group, sessionGroup);

		// When rawActiveGroup is pageHidden, fallback prefers same-window visible unlocked group over aux-window or locked groups.
		currentActiveGroup = hiddenOtherPageGroup;
		allGroups = [auxWindowCodeGroup, lockedCodeGroup, hiddenOtherPageGroup, codeGroup];
		await inst.invokeFunction(accessor => openCmd.handler(accessor, URI.parse('aexus-ssh://bupt208/home/djf/proj/README.md')));
		assert.strictEqual(openedCalls.at(-1)?.group, codeGroup, 'Hidden activeGroup fallback must prefer same-window visible unlocked group');
		currentActiveGroup = sessionGroup;

		// When an unlocked visible non-session code group already exists on the same window & page, reuse it.
		allGroups = [sessionGroup, hiddenOtherPageGroup, lockedCodeGroup, auxWindowCodeGroup, codeGroup];
		await inst.invokeFunction(accessor => openCmd.handler(accessor, URI.parse('aexus-ssh://bupt208/home/djf/proj/README.md')));
		assert.strictEqual(openedCalls.at(-1)?.group, codeGroup);

		// _aexus.openRemoteDiffInHost rejects incomplete single-sided diffs and hashes full content (>256 chars) without collision.
		const diffCmd = CommandsRegistry.getCommand('_aexus.openRemoteDiffInHost')!;
		const incompleteDiff = await inst.invokeFunction(accessor => diffCmd.handler(accessor, {
			alias: 'bupt208',
			originalContent: 'only one side',
			label: 'Broken Diff',
		}));
		assert.strictEqual(incompleteDiff, false, 'Incomplete single-sided diff must return false');

		const sharedPrefix = 'x'.repeat(300);
		const diffOk1 = await inst.invokeFunction(accessor => diffCmd.handler(accessor, {
			alias: 'bupt208',
			originalContent: sharedPrefix + 'A1',
			modifiedContent: sharedPrefix + 'B1',
			label: 'SameName.ts',
		}));
		const diffOk2 = await inst.invokeFunction(accessor => diffCmd.handler(accessor, {
			alias: 'bupt208',
			originalContent: sharedPrefix + 'A2',
			modifiedContent: sharedPrefix + 'B2',
			label: 'SameName.ts',
		}));
		assert.strictEqual(diffOk1, true);
		assert.strictEqual(diffOk2, true);
		const diffCall1 = openedCalls.at(-2)?.ed as { original: { resource: URI }; modified: { resource: URI } };
		const diffCall2 = openedCalls.at(-1)?.ed as { original: { resource: URI }; modified: { resource: URI } };
		assert.notStrictEqual(diffCall1.original.resource.toString(), diffCall2.original.resource.toString(), 'Full-content hash must distinguish diffs with identical first 256 chars');
		assert.notStrictEqual(diffCall1.modified.resource.toString(), diffCall2.modified.resource.toString());
		store.add({ dispose: () => evictAllWarmRemoteViews() });
	});

	test('propagates host theme params on boot and reconnect and broadcasts live theme toggles via _aexus.syncRemoteTheme', async () => {
		const inst = workbenchInstantiationService(undefined, store);
		const onDidColorThemeChange = store.add(new Emitter<IColorTheme>());
		let activeTheme: IColorTheme & { settingsId?: string } = {
			type: ColorScheme.LIGHT,
			settingsId: 'Solarized Light',
		} as IColorTheme & { settingsId?: string };

		const themeServiceStub = {
			getColorTheme: () => activeTheme,
			onDidColorThemeChange: onDidColorThemeChange.event,
		} as unknown as IThemeService;
		inst.stub(IThemeService, themeServiceStub);

		// Verify resolveRemoteHostTheme across all 4 ColorSchemes + fallback defaults
		assert.deepStrictEqual(resolveRemoteHostTheme(themeServiceStub), { theme: 'Solarized Light', kind: 'light' });
		activeTheme = { type: ColorScheme.LIGHT } as IColorTheme;
		assert.deepStrictEqual(resolveRemoteHostTheme(themeServiceStub), { theme: 'Default Light Modern', kind: 'light' });
		activeTheme = { type: ColorScheme.HIGH_CONTRAST_LIGHT } as IColorTheme;
		assert.deepStrictEqual(resolveRemoteHostTheme(themeServiceStub), { theme: 'Default High Contrast Light', kind: 'hcLight' });
		activeTheme = { type: ColorScheme.HIGH_CONTRAST_DARK } as IColorTheme;
		assert.deepStrictEqual(resolveRemoteHostTheme(themeServiceStub), { theme: 'Default High Contrast', kind: 'hcDark' });
		activeTheme = { type: ColorScheme.DARK } as IColorTheme;
		assert.deepStrictEqual(resolveRemoteHostTheme(themeServiceStub), { theme: 'Default Dark Modern', kind: 'dark' });

		// Start in Light Mode with explicit settingsId
		activeTheme = { type: ColorScheme.LIGHT, settingsId: 'Default Light Modern' } as IColorTheme & { settingsId?: string };

		inst.stub(IAdeSessionsService, {
			onDidChangeEngines: Event.None,
			onDidChangeSessions: Event.None,
			getEngineName: () => 'Codex',
			getIcon: () => undefined,
		});

		const createdUrls: string[] = [];
		const reloadedUrls: string[] = [];
		const syncedThemes: Array<{ theme: string; kind: string }> = [];
		const disposeEmitter = store.add(new Emitter<void>());
		const fakeModel = new class extends mock<IBrowserViewModel>() {
			override url = '';
			override title = '';
			override error = undefined;
			override onDidChangeTitle = Event.None;
			override onWillDispose = disposeEmitter.event;
			override async loadURL(nextUrl: string): Promise<void> {
				reloadedUrls.push(nextUrl);
				this.url = nextUrl;
			}
			override dispose(): void { disposeEmitter.fire(); }
		}();

		inst.stub(IBrowserViewWorkbenchService, {
			createExternalBrowserView: async (url: string) => {
				createdUrls.push(url);
				fakeModel.url = url;
				return fakeModel;
			},
		});
		const commandStub = {
			executeCommand: async <T>(cmd: string, payload?: unknown) => {
				if (cmd === '_aexus.acquireRemoteView') {
					return 'http://127.0.0.1:41234/?tkn=tok1&aexusViewId=v-theme&aexusViewPort=52222' as T;
				}
				if (cmd === '_aexus.syncRemoteTheme' && payload && typeof payload === 'object') {
					syncedThemes.push(payload as { theme: string; kind: string });
				}
				return undefined as T;
			},
		} as unknown as ICommandService;
		inst.stub(ICommandService, commandStub);

		// When 0 remote views are live, bindRemoteThemeSync does NOT fire _aexus.syncRemoteTheme
		const syncBinding = store.add(bindRemoteThemeSync(themeServiceStub, commandStub));
		onDidColorThemeChange.fire(activeTheme);
		assert.deepStrictEqual(syncedThemes, []);

		// Connecting a remote view passes aexusTheme & aexusThemeKind in boot URL and seeds _aexus.syncRemoteTheme
		const req = URI.parse('aexus-native://aexus+bupt208/home/djf/Atlas?codex#conv-theme');
		const input = store.add(inst.createInstance(RemoteAgentInput, req, undefined, undefined, undefined));
		await input.getModel();

		assert.strictEqual(createdUrls.length, 1);
		const bootUrl = new URL(createdUrls[0]);
		assert.strictEqual(bootUrl.searchParams.get('aexusTheme'), 'Default Light Modern');
		assert.strictEqual(bootUrl.searchParams.get('aexusThemeKind'), 'light');
		assert.deepStrictEqual(syncedThemes, [{ theme: 'Default Light Modern', kind: 'light' }]);

		// Live host theme toggle while remote view is open broadcasts via _aexus.syncRemoteTheme
		activeTheme = { type: ColorScheme.DARK, settingsId: 'Default Dark Modern' } as IColorTheme & { settingsId?: string };
		onDidColorThemeChange.fire(activeTheme);
		assert.deepStrictEqual(syncedThemes, [
			{ theme: 'Default Light Modern', kind: 'light' },
			{ theme: 'Default Dark Modern', kind: 'dark' },
		]);

		// Host reconnect updates URL query params to the latest host theme
		const reconnectCmd = CommandsRegistry.getCommand('_aexus.remoteHostReconnected')!;
		const count = await inst.invokeFunction(accessor => reconnectCmd.handler(accessor, { alias: 'bupt208', port: 45679, token: 'tok2' }));
		assert.strictEqual(count, 1);
		assert.strictEqual(reloadedUrls.length, 1);
		const reconnectedUrl = new URL(reloadedUrls[0]);
		assert.strictEqual(reconnectedUrl.searchParams.get('aexusTheme'), 'Default Dark Modern');
		assert.strictEqual(reconnectedUrl.searchParams.get('aexusThemeKind'), 'dark');

		// Disposing the sync binding stops further broadcasts cleanly
		syncBinding.dispose();
		activeTheme = { type: ColorScheme.LIGHT, settingsId: 'Default Light Modern' } as IColorTheme & { settingsId?: string };
		onDidColorThemeChange.fire(activeTheme);
		assert.strictEqual(syncedThemes.length, 2);
		store.add({ dispose: () => evictAllWarmRemoteViews() });
	});
});
