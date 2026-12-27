/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { VSBuffer } from '../../../../../base/common/buffer.js';
import { Emitter, Event } from '../../../../../base/common/event.js';
import { URI } from '../../../../../base/common/uri.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { IAdeCloudHostBackendService } from '../../../../../platform/ade/common/adeCloudHosts.js';
import { CommandsRegistry, ICommandService } from '../../../../../platform/commands/common/commands.js';
import { IFileService } from '../../../../../platform/files/common/files.js';
import { INotificationService } from '../../../../../platform/notification/common/notification.js';
import { IStorageService, StorageScope, StorageTarget } from '../../../../../platform/storage/common/storage.js';
import { fireUserClickEditorTab, isEditorTabInterrupted } from '../../../../browser/parts/editor/editorTabsControl.js';
import { EditorInput } from '../../../../common/editor/editorInput.js';
import { IEditorGroup, IEditorGroupsService } from '../../../../services/editor/common/editorGroupsService.js';
import { IEditorService } from '../../../../services/editor/common/editorService.js';
import { ILifecycleService } from '../../../../services/lifecycle/common/lifecycle.js';
import { IPathService } from '../../../../services/path/common/pathService.js';
import { IViewsService } from '../../../../services/views/common/viewsService.js';
import { workbenchInstantiationService } from '../../../../test/browser/workbenchTestServices.js';
import { IChatService } from '../../../chat/common/chatService/chatService.js';
import { IProjectNavigationService } from '../../../files/browser/projectNavigationService.js';
import { IAdeProjectsService } from '../../common/ade.js';
import '../../browser/adeControl.js';
import {
	ADE_INTERRUPTED_SESSIONS_KEY,
	ADE_RUNNING_SESSIONS_SNAPSHOT_KEY,
	AdeInterruptedSessionsService,
	IAdeInterruptedSessionsService,
} from '../../browser/adeInterruptedSessions.js';
import { AdePageTab } from '../../browser/adePageTab.js';
import { ADE_HIBERNATE_INACTIVE_TABS_COMMAND_ID } from '../../browser/adeSessionHibernation.js';
import { IAdeEngineSession, IAdeLiveStatusResponse, IAdeSessionsService } from '../../browser/adeSessionsService.js';

suite('AdeInterruptedSessionsService & Secretary CLI parity', () => {
	const store = ensureNoDisposablesAreLeakedInTestSuite();

	function makePageTab(inst: ReturnType<typeof workbenchInstantiationService>, uri: string, label: string, nativeId?: string): AdePageTab {
		const res = URI.parse(uri);
		return store.add(inst.createInstance(AdePageTab, {
			engineId: res.scheme,
			resource: res,
			projectUri: URI.file('/tmp/proj'),
			label,
			nativeId,
		}));
	}

	test('promotes snapshot + one-shot update handoff, reconciles surviving sessions, and guards boot-restore from auto-clearing', async () => {
		const inst = workbenchInstantiationService(undefined, store);
		const storage = inst.get(IStorageService);

		const localCodexUri = 'aexus-codex:/01a2b165-bd45-7d50-bc16-e901eb86594d';
		const handoffCodexUri = 'aexus-codex:/01a2b176-c935-7330-865f-92a80f6c437d';
		const survivingRemoteUri = 'aexus-antigravity:/fd5c97e6-50a9-4a9a-adf3-6b470cb59f12';

		// Previous run left a running snapshot with 1 local Codex + 1 surviving detached Antigravity session.
		storage.store(ADE_RUNNING_SESSIONS_SNAPSHOT_KEY, {
			updatedAt: Date.now(),
			sessions: [
				{ key: localCodexUri, nativeId: '01a2b165-bd45-7d50-bc16-e901eb86594d', engineId: 'aexus-codex', label: 'Game-PM', host: 'local', projectUri: 'file:///tmp/proj' },
				{ key: survivingRemoteUri, nativeId: 'fd5c97e6-50a9-4a9a-adf3-6b470cb59f12', engineId: 'aexus-antigravity', label: 'Music-PM', host: 'local', projectUri: 'file:///tmp/proj' },
			],
		}, StorageScope.WORKSPACE, StorageTarget.MACHINE);

		// One-shot update handoff file from scripts/macos/update.py --allow-interrupt.
		const deletedPaths: string[] = [];
		const handoffPayload = JSON.stringify({
			version: 1,
			createdAt: Date.now(),
			reason: 'macos-update-allow-interrupt',
			sessions: [{
				uri: handoffCodexUri,
				nativeId: '01a2b176-c935-7330-865f-92a80f6c437d',
				engine: 'codex',
				label: 'Mario-PM',
				host: 'local',
				project: 'file:///tmp/proj',
			}],
		});
		inst.stub(IPathService, { userHome: (async () => URI.file('/Users/tester')) as unknown as IPathService['userHome'] });
		inst.stub(IFileService, {
			readFile: (async (uri: URI) => {
				if (uri.path.endsWith('/.local/state/aexus-code/update/interrupted-sessions.json')) {
					return { value: VSBuffer.fromString(handoffPayload) };
				}
				throw new Error('ENOENT');
			}) as unknown as IFileService['readFile'],
			del: (async (uri: URI) => {
				deletedPaths.push(uri.path);
			}) as unknown as IFileService['del'],
		});

		const onDidActiveEditorChange = store.add(new Emitter<void>());
		const onDidEditorsChange = store.add(new Emitter<void>());
		const onDidUpdateActivity = store.add(new Emitter<readonly IAdeEngineSession[]>());
		const onDidDeleteSession = store.add(new Emitter<URI>());

		const liveStatus: IAdeLiveStatusResponse = {
			runningResources: [survivingRemoteUri],
			runningSessions: [],
			waitingResources: [],
			waitingSessions: [],
		};
		const sessionsStub: Partial<IAdeSessionsService> = {
			onDidChangeEngines: Event.None,
			onDidChangeSessions: Event.None,
			onDidUpdateActivity: onDidUpdateActivity.event,
			onDidDeleteSession: onDidDeleteSession.event,
			getSessionTitle: () => undefined,
			getIcon: () => undefined,
			getEngineName: () => 'Codex',
			getLiveStatus: async () => liveStatus,
			isSessionRunning: () => false,
		};
		inst.stub(IAdeSessionsService, sessionsStub as IAdeSessionsService);

		const restoredActiveTab = makePageTab(inst, localCodexUri, 'Game-PM', '01a2b165-bd45-7d50-bc16-e901eb86594d');
		const inactiveHandoffTab = makePageTab(inst, handoffCodexUri, 'Mario-PM', '01a2b176-c935-7330-865f-92a80f6c437d');
		const survivingTab = makePageTab(inst, survivingRemoteUri, 'Music-PM', 'fd5c97e6-50a9-4a9a-adf3-6b470cb59f12');

		let activeEditor: EditorInput | undefined = restoredActiveTab;
		const group = {
			id: 1,
			editors: [restoredActiveTab, inactiveHandoffTab, survivingTab],
			get activeEditor() { return activeEditor; },
		} as unknown as IEditorGroup;
		inst.stub(IEditorGroupsService, {
			groups: [group],
			activeGroup: group,
			whenRestored: Promise.resolve(),
		});
		inst.stub(IEditorService, {
			get activeEditor() { return activeEditor; },
			activeEditorPane: undefined,
			editors: [restoredActiveTab, inactiveHandoffTab, survivingTab],
			onDidActiveEditorChange: onDidActiveEditorChange.event,
			onDidEditorsChange: onDidEditorsChange.event as unknown as IEditorService['onDidEditorsChange'],
		});
		inst.stub(ILifecycleService, { onWillShutdown: Event.None });

		const service = store.add(inst.createInstance(AdeInterruptedSessionsService));
		await service.waitForBootReadyForTest();

		// One-shot handoff file was consumed and deleted; previous running snapshot was cleared.
		assert.strictEqual(deletedPaths.length, 1);
		assert.strictEqual(storage.get(ADE_RUNNING_SESSIONS_SNAPSHOT_KEY, StorageScope.WORKSPACE), undefined);

		// Surviving Antigravity session was reconciled out; both local Codex sessions remain interrupted!
		assert.strictEqual(service.isEditorInterrupted(survivingTab), false);
		assert.strictEqual(service.isEditorInterrupted(restoredActiveTab), true, 'Restored active tab must NOT auto-clear on boot');
		assert.strictEqual(service.isEditorInterrupted(inactiveHandoffTab), true);
		assert.strictEqual(isEditorTabInterrupted(restoredActiveTab), true);

		// Programmatic active-editor re-emission on the same restored active tab must NOT clear it.
		onDidActiveEditorChange.fire();
		assert.strictEqual(service.isEditorInterrupted(restoredActiveTab), true);

		// Explicit user click on the already-active restored tab clears its red dot immediately!
		fireUserClickEditorTab(restoredActiveTab);
		assert.strictEqual(service.isEditorInterrupted(restoredActiveTab), false);
		assert.strictEqual(isEditorTabInterrupted(restoredActiveTab), false);

		// Switching post-boot to the inactive handoff tab clears its red dot immediately!
		activeEditor = inactiveHandoffTab;
		onDidActiveEditorChange.fire();
		assert.strictEqual(service.isEditorInterrupted(inactiveHandoffTab), false);
		assert.strictEqual(service.getInterruptedSessions().length, 0);
	});

	test('adeControl supports session interrupted/ack, tab list/pin/unpin/focus/close, hibernate, and singular host alias', async () => {
		const inst = workbenchInstantiationService(undefined, store);
		const controlCmd = CommandsRegistry.getCommand('aexus.ade.control');
		assert.ok(controlCmd, 'aexus.ade.control must be registered');

		const sessionUri = 'aexus-codex:/01a2b165-bd45-7d50-bc16-e901eb86594d';
		let interruptedList = [{
			key: sessionUri,
			nativeId: '01a2b165-bd45-7d50-bc16-e901eb86594d',
			engineId: 'aexus-codex',
			label: 'Game-PM',
			host: 'local',
			projectUri: 'file:///tmp/proj',
			detectedAt: 1234,
			source: 'update-handoff' as const,
		}];

		const interruptedStub: Partial<IAdeInterruptedSessionsService> = {
			onDidChange: Event.None,
			getInterruptedSessions: () => interruptedList,
			isSessionInterrupted: (res) => interruptedList.some(e => e.key === (typeof res === 'string' ? res : res?.toString())),
			isEditorInterrupted: (ed) => interruptedList.some(e => ed instanceof AdePageTab && e.key === ed.session.resource.toString()),
			acknowledge: (ref) => {
				const before = interruptedList.length;
				interruptedList = interruptedList.filter(e => e.key !== ref && e.nativeId !== ref);
				return interruptedList.length < before;
			},
			acknowledgeAll: () => {
				const count = interruptedList.length;
				interruptedList = [];
				return count;
			},
		};
		inst.stub(IAdeInterruptedSessionsService, interruptedStub as IAdeInterruptedSessionsService);

		const sessionsStub: Partial<IAdeSessionsService> = {
			onDidChangeEngines: Event.None,
			onDidChangeSessions: Event.None,
			getSessionTitle: () => undefined,
			getIcon: () => undefined,
			getEngineName: () => 'Codex',
			catalog: async () => [],
		};
		inst.stub(IAdeSessionsService, sessionsStub as IAdeSessionsService);
		inst.stub(IAdeProjectsService, { projects: [], selectedProject: undefined });
		inst.stub(IProjectNavigationService, { orderedProjects: [], focusedProject: undefined, selectedProject: undefined, showsSessions: () => false });
		inst.stub(INotificationService, { info: () => { }, warn: () => { }, error: () => { } });
		inst.stub(IViewsService, { getActiveViewWithId: () => null });
		inst.stub(IChatService, {});
		inst.stub(IAdeCloudHostBackendService, {
			listHosts: async () => [{ id: 'h1', alias: 'bupt208', name: 'BUPT 208', hostName: '10.0.0.1', port: 22, os: 'linux', recentDirectories: [], source: 'user', createdAt: 0, updatedAt: 0 }],
		});

		const tab1 = makePageTab(inst, sessionUri, 'Game-PM', '01a2b165-bd45-7d50-bc16-e901eb86594d');
		const tab2 = makePageTab(inst, 'aexus-claude:/claude-2', 'Claude-2', 'claude-2');
		const stickySet = new Set<EditorInput>();
		const editorsList: EditorInput[] = [tab1, tab2];
		let activeEd: EditorInput | undefined = tab1;
		const group = {
			id: 1,
			editors: editorsList,
			get activeEditor() { return activeEd; },
			getIndexOfEditor: (e: EditorInput) => editorsList.indexOf(e),
			isSticky: (e: EditorInput) => stickySet.has(e),
			stickEditor: (e: EditorInput) => { stickySet.add(e); },
			unstickEditor: (e: EditorInput) => { stickySet.delete(e); },
			openEditor: async (e: EditorInput) => { activeEd = e; return undefined; },
			closeEditor: async (e: EditorInput) => {
				const idx = editorsList.indexOf(e);
				if (idx >= 0) { editorsList.splice(idx, 1); }
				stickySet.delete(e);
				return true;
			},
		} as unknown as IEditorGroup;
		inst.stub(IEditorGroupsService, { groups: [group], activeGroup: group });
		inst.stub(IEditorService, { get activeEditor() { return activeEd; }, editors: editorsList });

		let hibernateCalls = 0;
		inst.stub(ICommandService, {
			executeCommand: (async (cmd: string) => {
				if (cmd === ADE_HIBERNATE_INACTIVE_TABS_COMMAND_ID) {
					hibernateCalls++;
					return 3;
				}
				if (cmd === 'aexus.pages') {
					return [{ name: 'Main', tabs: [{ uri: sessionUri }] }];
				}
				return undefined;
			}) as unknown as ICommandService['executeCommand'],
		});

		const exec = (args: string[]): Promise<unknown> => Promise.resolve(inst.invokeFunction(accessor => controlCmd.handler(accessor, args)));

		// status includes interruptedCount
		const status = await exec(['status']) as { interruptedCount: number };
		assert.strictEqual(status.interruptedCount, 1);

		// session interrupted & session ack
		const interruptedRows = await exec(['session', 'interrupted']) as Array<{ uri: string; page: string | null; openInTab: boolean }>;
		assert.strictEqual(interruptedRows.length, 1);
		assert.strictEqual(interruptedRows[0].uri, sessionUri);
		assert.strictEqual(interruptedRows[0].page, 'Main');
		assert.strictEqual(interruptedRows[0].openInTab, true);

		const ackRes = await exec(['session', 'ack', sessionUri]) as { acknowledged: boolean; remaining: number };
		assert.deepStrictEqual({ acknowledged: ackRes.acknowledged, remaining: ackRes.remaining }, { acknowledged: true, remaining: 0 });

		// tab list / pin / close guard / unpin / focus / force close
		const listed = await exec(['tab', 'list']) as Array<{ title: string; pinned: boolean }>;
		assert.deepStrictEqual(listed.map(t => t.title), ['Game-PM', 'Claude-2']);

		const pinned = await exec(['tab', 'pin', sessionUri]) as { pinned: boolean };
		assert.strictEqual(pinned.pinned, true);
		await assert.rejects(() => exec(['tab', 'close', sessionUri]), /pinned \(sticky\)/i);

		await exec(['tab', 'focus', 'Claude-2']);
		assert.strictEqual(activeEd, tab2);

		const forced = await exec(['tab', 'close', sessionUri, '--force']) as { closed: boolean };
		assert.strictEqual(forced.closed, true);
		assert.strictEqual(editorsList.length, 1);

		// hibernate status & run (+ session hibernate alias)
		const hibStatus = await exec(['hibernate', 'status']) as { totalTabs: number; hibernatedTabs: number };
		assert.strictEqual(hibStatus.totalTabs, 1);
		assert.strictEqual(hibStatus.hibernatedTabs, 1);

		const hibRun = await exec(['hibernate']) as { hibernatedCount: number };
		assert.strictEqual(hibRun.hibernatedCount, 3);
		const hibAlias = await exec(['session', 'hibernate']) as { hibernatedCount: number };
		assert.strictEqual(hibAlias.hibernatedCount, 3);
		assert.strictEqual(hibernateCalls, 2);

		// singular host alias
		const hosts = await exec(['host', 'list']) as Array<{ alias: string; position: number }>;
		assert.deepStrictEqual(hosts.map(h => h.alias), ['bupt208']);
	});

	test('persists interrupted sessions and running snapshots in StorageScope.PROFILE and migrates legacy WORKSPACE keys once', async () => {
		const inst = workbenchInstantiationService(undefined, store);
		const storage = inst.get(IStorageService);

		const legacyUri = 'aexus-codex:/legacy-workspace-session';
		const profileUri = 'aexus-codex:/profile-snapshot-session';
		storage.store(ADE_INTERRUPTED_SESSIONS_KEY, [{
			key: legacyUri,
			nativeId: 'legacy-workspace-session',
			engineId: 'aexus-codex',
			label: 'Legacy-WS',
			detectedAt: Date.now(),
			source: 'snapshot',
		}], StorageScope.WORKSPACE, StorageTarget.MACHINE);
		storage.store(ADE_RUNNING_SESSIONS_SNAPSHOT_KEY, {
			updatedAt: Date.now(),
			sessions: [{
				key: profileUri,
				nativeId: 'profile-snapshot-session',
				engineId: 'aexus-codex',
				label: 'Profile-Snap',
			}],
		}, StorageScope.PROFILE, StorageTarget.MACHINE);

		inst.stub(IPathService, { userHome: (async () => URI.file('/Users/tester')) as unknown as IPathService['userHome'] });
		inst.stub(IFileService, { readFile: async () => { throw new Error('ENOENT'); } } as unknown as IFileService);
		const onWillShutdown = store.add(new Emitter<unknown>());
		inst.stub(ILifecycleService, { onWillShutdown: onWillShutdown.event as unknown as ILifecycleService['onWillShutdown'] });
		inst.stub(IAdeSessionsService, {
			onDidChangeEngines: Event.None,
			onDidChangeSessions: Event.None,
			getLiveStatus: async () => ({ runningResources: [], runningSessions: [], waitingResources: [], waitingSessions: [] }),
			isSessionRunning: () => false,
		} as unknown as IAdeSessionsService);
		inst.stub(IEditorGroupsService, { groups: [], activeGroup: undefined, whenRestored: Promise.resolve() } as unknown as IEditorGroupsService);
		inst.stub(IEditorService, {
			activeEditor: undefined,
			activeEditorPane: undefined,
			editors: [],
			onDidActiveEditorChange: Event.None,
			onDidEditorsChange: Event.None as unknown as IEditorService['onDidEditorsChange'],
		});

		const service = store.add(inst.createInstance(AdeInterruptedSessionsService));
		await service.waitForBootReadyForTest();

		// Legacy WORKSPACE keys were migrated and removed; PROFILE scope now owns both keys.
		assert.strictEqual(storage.get(ADE_INTERRUPTED_SESSIONS_KEY, StorageScope.WORKSPACE), undefined);
		assert.strictEqual(storage.get(ADE_RUNNING_SESSIONS_SNAPSHOT_KEY, StorageScope.PROFILE), undefined);
		const persistedProfile = storage.getObject<Array<{ key: string }>>(ADE_INTERRUPTED_SESSIONS_KEY, StorageScope.PROFILE, []);
		assert.deepStrictEqual(persistedProfile.map(e => e.key).sort(), [legacyUri, profileUri]);

		// Shutdown writes running snapshot into StorageScope.PROFILE (not WORKSPACE).
		onWillShutdown.fire({});
		assert.ok(storage.get(ADE_RUNNING_SESSIONS_SNAPSHOT_KEY, StorageScope.PROFILE));
		assert.strictEqual(storage.get(ADE_RUNNING_SESSIONS_SNAPSHOT_KEY, StorageScope.WORKSPACE), undefined);
	});
});
