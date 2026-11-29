/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { Emitter, Event } from '../../../../../base/common/event.js';
import { URI } from '../../../../../base/common/uri.js';
import { upcastPartial } from '../../../../../base/test/common/mock.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { IAdeCloudHost, IAdeCloudHostBackendService } from '../../../../../platform/ade/common/adeCloudHosts.js';
import { IAdeControlCenterService } from '../../../../../platform/ade/common/adeControlCenterIpc.js';
import { buildAdeTicketSystemPrefix } from '../../../../../platform/ade/common/adeModels.js';
import { CommandsRegistry } from '../../../../../platform/commands/common/commands.js';
import { EditorInput } from '../../../../common/editor/editorInput.js';
import { GroupDirection, IEditorGroup, IEditorGroupsService, IEditorReplacement } from '../../../../services/editor/common/editorGroupsService.js';
import { IEditorService } from '../../../../services/editor/common/editorService.js';
import { IExtensionService } from '../../../../services/extensions/common/extensions.js';
import { IWorkbenchModeService } from '../../../../services/workbenchMode/common/workbenchMode.js';
import { workbenchInstantiationService } from '../../../../test/browser/workbenchTestServices.js';
import { ChatEditorInput } from '../../../chat/browser/widgetHosts/editor/chatEditorInput.js';
import { IChatModelReference, IChatService } from '../../../chat/common/chatService/chatService.js';
import { IChatModel } from '../../../chat/common/model/chatModel.js';
import { AdeProjectContextUsageTracker } from '../../browser/adeContextUsageTracker.js';
import { InMemoryStorageService } from '../../../../../platform/storage/common/storage.js';
import {
	isAdeOpenChatTicketPrompt,
	resolveEmployeeWorkspaceCwdUri,
} from '../../browser/adeControlHandler.js';
import { AdeEditorService } from '../../browser/adeEditorService.js';
import { AdeProjectsService } from '../../browser/adeProjectsService.js';
import { AdeExtensionWebviewEditorInput, AdeSessionEditorInput } from '../../browser/adeSessionEditor.js';
import {
	buildAdeEmployeeSessionUri,
	IAdeEditorService,
	IAdeProjectsService,
} from '../../common/ade.js';
import { TestAdeControlCenterService } from '../common/testAdeControlCenterService.js';

class InstantLaunchEditorGroup implements Partial<IEditorGroup> {
	readonly editors: EditorInput[] = [];
	activeEditor: EditorInput | null = null;

	constructor(
		readonly id: number,
		private readonly onActiveChanged: () => void,
	) { }

	isPinned(): boolean {
		return true;
	}

	async replaceEditors(replacements: IEditorReplacement[]): Promise<void> {
		for (const rep of replacements) {
			const idx = this.editors.indexOf(rep.editor);
			const wasActive = this.activeEditor === rep.editor;
			if (idx >= 0) {
				this.editors.splice(idx, 1, rep.replacement);
			} else {
				this.editors.push(rep.replacement);
			}
			if (wasActive || !this.activeEditor) {
				this.activeEditor = rep.replacement;
			}
			if (!rep.editor.isDisposed()) {
				rep.editor.dispose();
			}
		}
		this.onActiveChanged();
	}
}

suite('ADE Session Instant Launch (< 16ms Zero-Blocking Open & Metadata Resolution)', () => {
	const store = ensureNoDisposablesAreLeakedInTestSuite();

	test('1. openAgent opens hydrated local & remote employee tabs in < 16ms with zero issueAgentLaunchBundle calls and non-blocking activateById', async () => {
		const controlCenter = store.add(new TestAdeControlCenterService());
		let launchBundleCalls = 0;
		let snapshotCalls = 0;

		const origIssueBundle = controlCenter.issueAgentLaunchBundle.bind(controlCenter);
		controlCenter.issueAgentLaunchBundle = async (projectId: string, agentId: string) => {
			launchBundleCalls++;
			await new Promise<void>(r => setTimeout(r, 500));
			return origIssueBundle(projectId, agentId);
		};

		let listHostsCalls = 0;
		const remoteHost: IAdeCloudHost = {
			id: 'host_gpu_1',
			alias: 'gpu-fast',
			name: 'GPU Fast Node',
			hostName: '10.88.0.10',
			user: 'ubuntu',
			port: 22,
			os: 'linux',
			defaultDirectory: '/srv/model-train',
			recentDirectories: [],
			source: 'user',
			createdAt: 1,
			updatedAt: 1,
		};
		const cloudHosts = upcastPartial<IAdeCloudHostBackendService>({
			onDidChangeHosts: Event.None,
			listHosts: async () => {
				listHostsCalls++;
				return [remoteHost];
			},
		});

		const onActiveChange = store.add(new Emitter<void>());
		const group1 = new InstantLaunchEditorGroup(1, () => onActiveChange.fire());
		const editorGroupsService = upcastPartial<IEditorGroupsService>({
			mainPart: upcastPartial<IEditorGroupsService['mainPart']>({
				get activeGroup() { return group1 as unknown as IEditorGroup; },
				get groups() { return [group1] as unknown as readonly IEditorGroup[]; },
				findGroup: () => undefined,
				addGroup: (_loc: IEditorGroup | number, _dir: GroupDirection) => group1 as unknown as IEditorGroup,
			}),
		});
		const editorService = upcastPartial<IEditorService>({
			onDidActiveEditorChange: onActiveChange.event,
			get activeEditor() { return group1.activeEditor ?? undefined; },
			openEditor: (async (input: EditorInput) => {
				if (!group1.editors.includes(input)) {
					group1.editors.push(input);
				}
				group1.activeEditor = input;
				onActiveChange.fire();
				return undefined;
			}) as unknown as IEditorService['openEditor'],
			closeEditors: async (targets: readonly { editor: EditorInput; groupId: number }[]) => {
				for (const t of targets) {
					const idx = group1.editors.indexOf(t.editor);
					if (idx >= 0) {
						group1.editors.splice(idx, 1);
					}
					if (!t.editor.isDisposed()) {
						t.editor.dispose();
					}
				}
				onActiveChange.fire();
			},
		});

		let activateCalls = 0;
		let releaseSlowActivation: (() => void) | undefined;
		const slowActivationDone = new Promise<void>(resolve => {
			releaseSlowActivation = resolve;
		});

		const insta = workbenchInstantiationService(undefined, store);
		insta.stub(IAdeControlCenterService, controlCenter);
		insta.stub(IAdeCloudHostBackendService, cloudHosts);
		insta.stub(IEditorGroupsService, editorGroupsService);
		insta.stub(IEditorService, editorService);
		insta.stub(IWorkbenchModeService, upcastPartial<IWorkbenchModeService>({
			mode: 'ade',
			onDidChangeMode: Event.None,
		}));
		insta.stub(IExtensionService, upcastPartial<IExtensionService>({
			activateById: async () => {
				activateCalls++;
				await slowActivationDone;
			},
		}));

		const projects = store.add(insta.createInstance(AdeProjectsService));
		insta.stub(IAdeProjectsService, projects);
		await projects.whenReady();

		const page = await projects.createProjectPage(URI.file('/workspace/instant-launch'), 'Instant Launch');
		const localAgent = await controlCenter.uiCreateAgent({
			projectId: page.meta.project_id,
			parentId: null,
			level: 1,
			name: 'Local Lead',
			roleSummary: 'L1',
			host: 'local',
			engine: 'claude',
			model: 'claude-sonnet-4-6',
			effort: 'high',
		});
		const remoteAgent = await controlCenter.uiCreateAgent({
			projectId: page.meta.project_id,
			parentId: localAgent.agent_id,
			level: 2,
			name: 'Remote Worker',
			roleSummary: 'L2',
			host: '10.88.0.10',
			engine: 'pi',
			model: 'deepseek/deepseek-chat',
			effort: 'medium',
		});
		const hydratedSnap = (await controlCenter.getProjectSnapshot(page.meta.project_id))!;
		assert.ok(hydratedSnap);
		projects.notifyProjectSnapshotLoaded(hydratedSnap);

		const adeEditors = store.add(insta.createInstance(AdeEditorService));
		insta.stub(IAdeEditorService, adeEditors);
		store.add({
			dispose: () => {
				releaseSlowActivation?.();
				for (const e of [...group1.editors]) {
					if (!e.isDisposed()) {
						e.dispose();
					}
				}
				group1.editors.length = 0;
			},
		});

		// Wrap getProjectSnapshot AFTER hydration to measure IPC calls during openAgent & rebindUnstartedAgentEditors
		const origGetSnapshot = controlCenter.getProjectSnapshot.bind(controlCenter);
		controlCenter.getProjectSnapshot = async (pid: string) => {
			snapshotCalls++;
			return origGetSnapshot(pid);
		};

		// 1A. rebindUnstartedAgentEditors with zero open agent editors must return immediately with 0 snapshot calls!
		const reboundEmpty = await adeEditors.rebindUnstartedAgentEditors(page.meta.project_id);
		assert.strictEqual(reboundEmpty, 0);
		assert.strictEqual(snapshotCalls, 0, 'rebindUnstartedAgentEditors must skip getProjectSnapshot when no agent tabs are open');

		// 1B. openAgent for hydrated local employee must finish in < 16ms without waiting on slow activateById or issueAgentLaunchBundle!
		launchBundleCalls = 0;
		snapshotCalls = 0;
		const t0Local = performance.now();
		await adeEditors.openAgent(localAgent.agent_id, { projectId: page.meta.project_id });
		const elapsedLocalMs = performance.now() - t0Local;

		assert.strictEqual(launchBundleCalls, 0, 'openAgent must never call issueAgentLaunchBundle');
		assert.strictEqual(snapshotCalls, 0, 'openAgent must use in-memory hydrated agent without redundant getProjectSnapshot');
		assert.strictEqual(activateCalls, 1, 'activateById should be triggered in background');
		assert.ok(elapsedLocalMs < 16, `Expected openAgent < 16ms even while activateById is pending, got ${elapsedLocalMs.toFixed(2)}ms`);

		const expectedLocalUri = buildAdeEmployeeSessionUri('claude', page.meta.project_id, localAgent.agent_id).toString();
		assert.ok(
			group1.editors.some(e => e instanceof ChatEditorInput && e.sessionResource?.toString() === expectedLocalUri),
			'Local ChatEditorInput opened immediately',
		);

		// 1C. openAgent for hydrated remote SSH employee also finishes in < 16ms with zero issueAgentLaunchBundle!
		const t0Remote = performance.now();
		await adeEditors.openAgent(remoteAgent.agent_id, { projectId: page.meta.project_id });
		const elapsedRemoteMs = performance.now() - t0Remote;

		assert.strictEqual(launchBundleCalls, 0, 'Remote openAgent + primeAgentWorkspaceCwdUri must never call issueAgentLaunchBundle');
		assert.strictEqual(snapshotCalls, 0, 'Remote openAgent must not block on getProjectSnapshot when hydrated');
		assert.ok(elapsedRemoteMs < 16, `Expected remote openAgent < 16ms, got ${elapsedRemoteMs.toFixed(2)}ms`);

		// Unscoped status/read updates with matching open tabs must also incur 0 snapshot IPC calls
		projects.setAgentStatus(localAgent.agent_id, 'working', true, page.meta.project_id);
		projects.markRead(localAgent.agent_id, page.meta.project_id);
		await Promise.resolve();
		assert.strictEqual(snapshotCalls, 0, 'Routine status/unread updates must not trigger getProjectSnapshot');

		// Stale transitional AdeExtensionWebviewEditorInput & AdeSessionEditorInput are still closed synchronously when present
		const staleWebview = store.add(insta.createInstance(AdeExtensionWebviewEditorInput, localAgent.agent_id, 'aexus.view', 'aexus.ext', 'aexus-claude'));
		adeEditors.bindEditorToAgent(staleWebview, { projectId: page.meta.project_id, agentId: localAgent.agent_id });
		const staleSession = store.add(insta.createInstance(AdeSessionEditorInput, localAgent.agent_id, page.meta.project_id));
		group1.editors.push(staleWebview, staleSession);

		await adeEditors.openAgent(localAgent.agent_id, { projectId: page.meta.project_id });
		assert.strictEqual(staleWebview.isDisposed(), true, 'Stale AdeExtensionWebviewEditorInput must be closed');
		assert.strictEqual(staleSession.isDisposed(), true, 'Stale AdeSessionEditorInput must be closed');
		assert.strictEqual(listHostsCalls, 1, 'AdeEditorService must reuse knownCloudHosts without repeated listHosts() IPC');

		releaseSlowActivation?.();
	});

	test('2. resolveEmployeeSessionMeta avoids issueAgentLaunchBundle, honors worktree_path, caches listHosts for 5s & recognizes backtick Ticket prompts', async () => {
		const controlCenter = store.add(new TestAdeControlCenterService());
		let launchBundleCalls = 0;
		controlCenter.issueAgentLaunchBundle = async () => {
			launchBundleCalls++;
			throw new Error('issueAgentLaunchBundle must never be called by resolveEmployeeSessionMeta');
		};

		let listHostsCalls = 0;
		const cloudHosts = upcastPartial<IAdeCloudHostBackendService>({
			onDidChangeHosts: Event.None,
			listHosts: async () => {
				listHostsCalls++;
				return [{
					id: 'host_2',
					alias: 'train-cluster',
					name: 'Train Cluster',
					hostName: '10.77.0.5',
					user: 'dev',
					port: 22,
					os: 'linux',
					defaultDirectory: '/data/cluster-repo',
					recentDirectories: [],
					source: 'user',
					createdAt: 1,
					updatedAt: 1,
				}];
			},
		});

		const insta = workbenchInstantiationService(undefined, store);
		insta.stub(IAdeControlCenterService, controlCenter);
		insta.stub(IAdeCloudHostBackendService, cloudHosts);

		const snap = await controlCenter.createProject({
			folderUri: URI.file('/workspace/main-repo').toString(),
			name: 'Meta Fast Project',
		});
		const localEmp = await controlCenter.uiCreateAgent({
			projectId: snap.meta.project_id,
			parentId: null,
			level: 1,
			name: 'Worktree Lead',
			roleSummary: 'L1',
			host: 'local',
			engine: 'codex',
			model: 'gpt-5.4',
			effort: 'high',
		});
		const remoteEmp = await controlCenter.uiCreateAgent({
			projectId: snap.meta.project_id,
			parentId: localEmp.agent_id,
			level: 2,
			name: 'Cluster Worker',
			roleSummary: 'L2',
			host: '10.77.0.5',
			engine: 'claude',
			model: 'deepseek-chat',
			effort: 'medium',
		});

		// Inject optional worktree_path on local employee in snapshot to verify worktree_path precedence
		const currentSnap = (await controlCenter.getProjectSnapshot(snap.meta.project_id))!;
		controlCenter.seedTestProjectSnapshot({
			...currentSnap,
			agents: currentSnap.agents.map(ag =>
				ag.agent_id === localEmp.agent_id
					? ({ ...ag, worktree_path: '/workspace/main-repo/.worktrees/emp1' } as typeof ag)
					: ag,
			),
		});

		const metaCmd = CommandsRegistry.getCommand('aexus.ade.resolveEmployeeSessionMeta')!;
		assert.ok(metaCmd);

		const resolvedLocal = (await insta.invokeFunction(metaCmd.handler, snap.meta.project_id, localEmp.agent_id) as unknown) as Record<string, unknown>;
		assert.strictEqual(launchBundleCalls, 0);
		assert.strictEqual(resolvedLocal.name, 'Worktree Lead');
		assert.strictEqual(resolvedLocal.engine, 'codex');
		assert.strictEqual(resolvedLocal.model, 'gpt-5.4');
		assert.strictEqual(resolvedLocal.effort, 'high');
		assert.strictEqual(resolvedLocal.workspaceCwdUri, URI.file('/workspace/main-repo/.worktrees/emp1').toString());
		assert.strictEqual(
			resolvedLocal.sessionResource,
			buildAdeEmployeeSessionUri('codex', snap.meta.project_id, localEmp.agent_id).toString(),
		);

		// Repeated remote CWD resolutions within 5s must coalesce/cache cloudHosts.listHosts() to 1 call
		const [metaR1, metaR2, directR3] = await Promise.all([
			(insta.invokeFunction(metaCmd.handler, snap.meta.project_id, remoteEmp.agent_id) as unknown) as Promise<Record<string, unknown>>,
			(insta.invokeFunction(metaCmd.handler, snap.meta.project_id, remoteEmp.agent_id) as unknown) as Promise<Record<string, unknown>>,
			resolveEmployeeWorkspaceCwdUri({
				host: '10.77.0.5',
				folderUri: snap.meta.folder_uri,
				cloudHosts,
			}),
		]);
		assert.strictEqual(launchBundleCalls, 0);
		assert.strictEqual(listHostsCalls, 1, 'cloudHosts.listHosts() must be cached for 5s');
		assert.strictEqual(metaR1.workspaceCwdUri, 'aexus-ssh://train-cluster/data/cluster-repo');
		assert.strictEqual(metaR2.workspaceCwdUri, 'aexus-ssh://train-cluster/data/cluster-repo');
		assert.strictEqual(directR3, 'aexus-ssh://train-cluster/data/cluster-repo');

		// Verify isAdeOpenChatTicketPrompt recognizes raw prefix, inline-code formatted prefix, and legacy rendered header
		const rawPrefix = buildAdeTicketSystemPrefix('agent_l1');
		assert.strictEqual(isAdeOpenChatTicketPrompt(`${rawPrefix}\nticket_id: tk_1`), true);
		assert.strictEqual(isAdeOpenChatTicketPrompt(`\`${rawPrefix}\`\n\n**Ticket from \`agent_l1\`**`), true);
		assert.strictEqual(isAdeOpenChatTicketPrompt('**Ticket from `agent_l1` · `tk_1`**'), true);
		assert.strictEqual(isAdeOpenChatTicketPrompt('Hello, please inspect this file'), false);
	});

	test('3. sendAgentInlinePrompt & cancelAgentInlineRequest drive live ChatModel in background with ZERO editor tabs opened, and AdeProjectContextUsageTracker extracts live streaming preview', async () => {
		const controlCenter = store.add(new TestAdeControlCenterService());
		const insta = store.add(workbenchInstantiationService(undefined, store));
		const onDidChangeMode = store.add(new Emitter<'ide' | 'ade'>());
		const onDidChangeActiveEditor = store.add(new Emitter<void>());

		let openEditorCount = 0;
		const mainGroup = new InstantLaunchEditorGroup(1, () => onDidChangeActiveEditor.fire());
		const editorService = upcastPartial<IEditorService>({
			get activeEditor() { return mainGroup.activeEditor ?? undefined; },
			onDidActiveEditorChange: onDidChangeActiveEditor.event,
			openEditor: async () => {
				openEditorCount++;
				return undefined;
			},
			closeEditors: async () => { },
		});
		const editorGroupsService = upcastPartial<IEditorGroupsService>({
			mainPart: upcastPartial<IEditorGroupsService['mainPart']>({
				activeGroup: mainGroup as unknown as IEditorGroup,
				groups: [mainGroup as unknown as IEditorGroup],
				findGroup: () => undefined,
				addGroup: () => mainGroup as unknown as IEditorGroup,
				activateGroup: () => mainGroup as unknown as IEditorGroup,
			}),
			createAuxiliaryEditorPart: async () => { throw new Error('unused'); },
		});

		const liveModels = new Map<string, IChatModel>();
		const sentCalls: Array<{ readonly uri: string; readonly msg: string }> = [];
		const cancelCalls: string[] = [];
		let refDisposed = false;
		let completeResponse!: () => void;
		const responseCompletePromise = new Promise<void>(resolve => { completeResponse = resolve; });
		let isRespComplete = false;
		let streamText = 'Inspecting edge router geometry...';
		const modelChangeEmitter = store.add(new Emitter<unknown>());

		const chatService = upcastPartial<IChatService>({
			getSession: (uri: URI) => liveModels.get(uri.toString()),
			acquireOrLoadSession: async (uri: URI) => {
				const model = upcastPartial<IChatModel>({
					sessionResource: uri,
					onDidChange: modelChangeEmitter.event as unknown as IChatModel['onDidChange'],
					requestInProgress: { get: () => !isRespComplete } as unknown as IChatModel['requestInProgress'],
					getRequests: () => [{
						message: { text: 'Check card height' },
						response: {
							isComplete: isRespComplete,
							isCanceled: false,
							response: {
								value: [{ kind: 'toolInvocation', toolId: 'read_file', invocationMessage: 'Reading adeMissionCards.css' }],
								toString: () => streamText,
							},
						},
					}] as unknown as ReturnType<IChatModel['getRequests']>,
				});
				liveModels.set(uri.toString(), model);
				return {
					object: model,
					dispose: () => { refDisposed = true; },
				} as IChatModelReference;
			},
			sendRequest: async (uri: URI, message: string) => {
				sentCalls.push({ uri: uri.toString(), msg: message });
				return {
					kind: 'sent' as const,
					data: {
						responseCreatedPromise: Promise.resolve({} as never),
						responseCompletePromise,
					},
				} as unknown as Awaited<ReturnType<IChatService['sendRequest']>>;
			},
			cancelCurrentRequestForSession: async (uri: URI) => {
				cancelCalls.push(uri.toString());
				isRespComplete = true;
			},
		});

		insta.stub(IAdeControlCenterService, controlCenter);
		insta.stub(IWorkbenchModeService, upcastPartial<IWorkbenchModeService>({
			mode: 'ade',
			onDidChangeMode: onDidChangeMode.event,
			setMode: () => { },
		}));
		insta.stub(IEditorService, editorService);
		insta.stub(IEditorGroupsService, editorGroupsService);
		insta.stub(IExtensionService, upcastPartial<IExtensionService>({
			activateById: async () => { },
		}));
		insta.stub(IChatService, chatService);

		const projects = store.add(insta.createInstance(AdeProjectsService));
		insta.stub(IAdeProjectsService, projects);
		const editors = store.add(insta.createInstance(AdeEditorService));
		insta.stub(IAdeEditorService, editors);

		await projects.whenReady();
		const folderUri = URI.file('/workspace/inline-chat-demo');
		projects.registerProject(folderUri, 'Inline Demo');
		const snap = await projects.createProjectPage(folderUri, 'Main Canvas');
		const emp = await controlCenter.uiCreateAgent({
			projectId: snap.meta.project_id,
			parentId: null,
			level: 1,
			name: 'Canvas Lead',
			roleSummary: 'Owns card UI',
			host: 'local',
			engine: 'claude',
			model: 'claude-sonnet-4-5',
			effort: 'medium',
		});
		const refreshed = (await controlCenter.getProjectSnapshot(snap.meta.project_id))!;
		projects.notifyProjectSnapshotLoaded(refreshed);

		const res = await editors.sendAgentInlinePrompt(snap.meta.project_id, emp.agent_id, 'Check card height');
		assert.strictEqual(res.ok, true, 'sendAgentInlinePrompt must succeed');
		assert.strictEqual(openEditorCount, 0, 'Inline card chat must NEVER open a separate editor tab');
		assert.strictEqual(sentCalls.length, 1);
		assert.strictEqual(sentCalls[0].msg, 'Check card height');
		assert.strictEqual(projects.getAgent(emp.agent_id, snap.meta.project_id)?.status, 'working');

		// Context usage tracker must extract live streaming preview even before snapshot.session_started flips
		const tracker = store.add(new AdeProjectContextUsageTracker(store.add(new InMemoryStorageService()), chatService, undefined));
		const liveUsage = tracker.resolveAgentUsage({
			projectId: snap.meta.project_id,
			agentId: emp.agent_id,
			engine: 'claude',
			model: 'claude-sonnet-4-5',
			sessionStarted: false,
			liveChatState: 'working',
		});
		assert.strictEqual(liveUsage.isStreaming, true);
		assert.strictEqual(liveUsage.livePreview?.isWorking, true);
		assert.strictEqual(liveUsage.livePreview?.activeToolLabel, 'Reading adeMissionCards.css');
		assert.strictEqual(liveUsage.livePreview?.previewText, 'Inspecting edge router geometry...');

		// Cancel inline request stops session and returns agent status to idle
		const cancelled = await editors.cancelAgentInlineRequest(snap.meta.project_id, emp.agent_id);
		assert.strictEqual(cancelled, true);
		assert.strictEqual(cancelCalls.length, 1);
		assert.strictEqual(projects.getAgent(emp.agent_id, snap.meta.project_id)?.status, 'idle');

		streamText = 'Done verifying 276px cards.';
		completeResponse();
		await new Promise(r => setTimeout(r, 0));

		const doneUsage = tracker.resolveAgentUsage({
			projectId: snap.meta.project_id,
			agentId: emp.agent_id,
			engine: 'claude',
			model: 'claude-sonnet-4-5',
			sessionStarted: true,
			liveChatState: 'idle',
		});
		assert.strictEqual(doneUsage.isStreaming, false);
		assert.strictEqual(doneUsage.livePreview?.isWorking, false);
		assert.strictEqual(doneUsage.livePreview?.previewText, 'Done verifying 276px cards.');

		editors.dispose();
		assert.strictEqual(refDisposed, true, 'Disposing AdeEditorService must dispose retained inline IChatModelReference');
	});
});
