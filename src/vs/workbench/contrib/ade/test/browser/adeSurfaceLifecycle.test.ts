/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { DeferredPromise } from '../../../../../base/common/async.js';
import { Emitter, Event } from '../../../../../base/common/event.js';
import { observableValue } from '../../../../../base/common/observable.js';
import { URI } from '../../../../../base/common/uri.js';
import { mock } from '../../../../../base/test/common/mock.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { ExtensionIdentifier } from '../../../../../platform/extensions/common/extensions.js';
import { EditorInput } from '../../../../common/editor/editorInput.js';
import { IPaneComposite } from '../../../../common/panecomposite.js';
import { IViewContainerModel, IViewDescriptorService, ViewContainer, ViewContainerLocation } from '../../../../common/views.js';
import { IEditorGroup, IEditorGroupsService } from '../../../../services/editor/common/editorGroupsService.js';
import { IExtensionService, nullExtensionDescription } from '../../../../services/extensions/common/extensions.js';
import { IWorkbenchLayoutService } from '../../../../services/layout/browser/layoutService.js';
import { IPaneCompositePartService } from '../../../../services/panecomposite/browser/panecomposite.js';
import { IViewsService } from '../../../../services/views/common/viewsService.js';
import { IWorkbenchModeService, WorkbenchMode } from '../../../../services/workbenchMode/common/workbenchMode.js';
import { workbenchInstantiationService } from '../../../../test/browser/workbenchTestServices.js';
import { BrowserEditorInput, flushHotPool, getHotPoolCount } from '../../../browserView/common/browserEditorInput.js';
import { IBrowserViewModel } from '../../../browserView/common/browserView.js';
import { IChatModelReference, IChatService } from '../../../chat/common/chatService/chatService.js';
import { IChatSessionsService } from '../../../chat/common/chatSessionsService.js';
import { IChatModel, IChatModelInputState } from '../../../chat/common/model/chatModel.js';
import { ChatEditorInput } from '../../../chat/browser/widgetHosts/editor/chatEditorInput.js';
import { IProjectNavigationService } from '../../../files/browser/projectNavigationService.js';
import {
	flushColdInactiveViews,
	flushColdInactiveViewsSafe,
	getInactiveModeViewCount,
	WorkbenchModeLayoutContribution,
} from '../../../workbenchMode/browser/workbenchMode.contribution.js';
import { AdeActiveSessionsViewPane } from '../../browser/adeActiveSessionsView.js';
import { IAdeEngineSession, IAdeSessionsService } from '../../browser/adeSessionsService.js';

suite('ADE Surface Lifecycle (Batch 1B + Batch 2B)', () => {
	const store = ensureNoDisposablesAreLeakedInTestSuite();

	teardown(() => {
		BrowserEditorInput.hotPool.clear(true);
	});

	test('BrowserEditorInput hotPool count, claim handoff, and flushHotPool', () => {
		BrowserEditorInput.hotPool.clear(true);
		assert.strictEqual(BrowserEditorInput.getHotPoolCount(), 0);
		assert.strictEqual(getHotPoolCount(), 0);

		let disposedA = 0;
		let disposedB = 0;
		let visibleA = true;
		const modelA = new class extends mock<IBrowserViewModel>() {
			override async setVisible(visible: boolean) { visibleA = visible; }
			override dispose() { disposedA++; }
		}();
		const modelB = new class extends mock<IBrowserViewModel>() {
			override async setVisible() { }
			override dispose() { disposedB++; }
		}();

		BrowserEditorInput.hotPool.park('tab-a', modelA, 10_000);
		BrowserEditorInput.hotPool.park('tab-b', modelB, 10_000);
		assert.strictEqual(visibleA, false);
		assert.strictEqual(getHotPoolCount(), 2);
		assert.strictEqual(BrowserEditorInput.getHotPoolCount(), 2);

		// Claiming a parked view for fast IDE<->ADE handoff removes it without disposing.
		const claimed = BrowserEditorInput.hotPool.claim('tab-a');
		assert.strictEqual(claimed, modelA);
		assert.strictEqual(disposedA, 0);
		assert.strictEqual(getHotPoolCount(), 1);

		// Pressure flush disposes remaining parked views and returns exact count.
		const flushed = flushHotPool();
		assert.strictEqual(flushed, 1);
		assert.strictEqual(disposedB, 1);
		assert.strictEqual(BrowserEditorInput.getHotPoolCount(), 0);
		assert.strictEqual(BrowserEditorInput.flushHotPool(), 0);
	});

	test('WorkbenchModeLayoutContribution flushColdInactiveViews releases only cold entries and preserves dirty & unbound drafts', async () => {
		const instantiation = workbenchInstantiationService(undefined, store);
		let mode: WorkbenchMode = 'ade';
		const modeChanges = store.add(new Emitter<WorkbenchMode>());
		instantiation.stub(IWorkbenchModeService, {
			get mode() { return mode; },
			onDidChangeMode: modeChanges.event,
			setMode: (next: WorkbenchMode) => { mode = next; },
		});
		instantiation.stub(IProjectNavigationService, {
			onDidChangeSelectedProject: Event.None,
			selectedProject: undefined,
		});
		instantiation.stub(IExtensionService, {
			extensions: [{ ...nullExtensionDescription, identifier: new ExtensionIdentifier('anthropic.claude-code') }],
			whenInstalledExtensionsRegistered: async () => true,
		});
		instantiation.stub(IViewDescriptorService, {
			onDidChangeViewContainers: Event.None,
			getViewContainersByLocation: () => [],
			getViewContainerById: (id: string) => new class extends mock<ViewContainer>() {
				override readonly id = id;
			}(),
			getViewContainerModel: () => new class extends mock<IViewContainerModel>() {
				override readonly allViewDescriptors = [];
				override readonly activeViewDescriptors = [];
			}(),
			getViewDescriptorById: () => null,
		});
		instantiation.stub(IViewsService, {
			onDidChangeViewVisibility: Event.None,
			openViewContainer: async () => null,
		});
		instantiation.stub(IWorkbenchLayoutService, 'setPartHidden', () => undefined);
		instantiation.stub(IWorkbenchLayoutService, 'isVisible', () => true);
		instantiation.stub(IWorkbenchLayoutService, 'getSize', () => ({ width: 420, height: 800 }));
		instantiation.stub(IWorkbenchLayoutService, 'setSize', () => undefined);
		instantiation.stub(IWorkbenchLayoutService, 'resizePart', () => undefined);
		instantiation.stub(IPaneCompositePartService, {
			getActivePaneComposite: (_loc: ViewContainerLocation) => undefined as IPaneComposite | undefined,
			hideActivePaneComposite: () => undefined,
			onDidPaneCompositeOpen: Event.None,
			onDidPaneCompositeClose: Event.None,
		});

		let coldRetained = 0;
		let dirtyRetained = 0;
		let unboundDraftRetained = 0;

		const coldEditor = store.add(new class extends EditorInput {
			readonly resource = URI.parse('aexus-native://aexus+bupt208/repo?claude#sess-1');
			readonly request = this.resource;
			readonly sessionResource = URI.parse('aexus-claude:/sess-1');
			override get typeId() { return 'test.cold.remote'; }
			retainForModeSwitch() {
				coldRetained++;
				return { dispose: () => { coldRetained--; } };
			}
		}());
		const dirtyEditor = store.add(new class extends EditorInput {
			readonly resource = URI.parse('file:///tmp/dirty.ts');
			override get typeId() { return 'test.dirty'; }
			override isDirty() { return true; }
			retainForModeSwitch() {
				dirtyRetained++;
				return { dispose: () => { dirtyRetained--; } };
			}
		}());
		const unboundRemoteDraft = store.add(new class extends EditorInput {
			readonly resource = URI.parse('aexus-native://aexus+bupt208/repo?claude#draft-uuid');
			readonly request = URI.parse('aexus-native://aexus+bupt208/repo?claude');
			readonly sessionResource = undefined;
			override get typeId() { return 'test.unbound.draft'; }
			retainForModeSwitch() {
				unboundDraftRetained++;
				return { dispose: () => { unboundDraftRetained--; } };
			}
		}());

		const group = new class extends mock<IEditorGroup>() {
			override readonly editors = [coldEditor, dirtyEditor, unboundRemoteDraft];
		}();
		instantiation.stub(IEditorGroupsService, {
			mainPart: { groups: [group] } as unknown as IEditorGroupsService['mainPart'],
			groups: [group],
			saveWorkingSet: () => ({ id: 'ws-1', name: 'aexus-mode:ade' }),
			getWorkingSets: () => [],
			deleteWorkingSet: () => undefined,
			applyWorkingSet: async () => true,
		});

		const contrib = store.add(instantiation.createInstance(WorkbenchModeLayoutContribution));
		assert.strictEqual(getInactiveModeViewCount(), 0);

		mode = 'ide';
		modeChanges.fire('ide');
		await new Promise(resolve => setTimeout(resolve, 20));

		assert.strictEqual(coldRetained, 1);
		assert.strictEqual(dirtyRetained, 1);
		assert.strictEqual(unboundDraftRetained, 1);
		assert.strictEqual(getInactiveModeViewCount(), 3);

		// Synchronous flush fails closed for bound remote/webview views (never disposes without 3-state probe).
		assert.strictEqual(flushColdInactiveViews(true), 0);
		assert.strictEqual(coldRetained, 1);

		// Async safe flush with no checker or 'busy'/'unknown' verdict also fails closed.
		assert.strictEqual(await flushColdInactiveViewsSafe(true), 0);
		assert.strictEqual(await flushColdInactiveViewsSafe(true, async () => 'busy'), 0);
		assert.strictEqual(await flushColdInactiveViewsSafe(true, async () => 'unknown'), 0);
		assert.strictEqual(coldRetained, 1);

		// Async safe flush with 'safe' verdict disposes ONLY the cold bound view; dirty & unbound drafts survive.
		const flushed = await flushColdInactiveViewsSafe(true, async target => {
			assert.strictEqual(target.kind, 'remote');
			return 'safe';
		});
		assert.strictEqual(flushed, 1);
		assert.strictEqual(coldRetained, 0);
		assert.strictEqual(dirtyRetained, 1);
		assert.strictEqual(unboundDraftRetained, 1);
		assert.strictEqual(getInactiveModeViewCount(), 2);

		// Subsequent flush is a no-op while protected entries remain.
		assert.strictEqual(await flushColdInactiveViewsSafe(true, async () => 'safe'), 0);

		// Disposing the contribution cleanly releases all remaining retained entries.
		contrib.dispose();
		assert.strictEqual(dirtyRetained, 0);
		assert.strictEqual(unboundDraftRetained, 0);
		assert.strictEqual(getInactiveModeViewCount(), 0);
	});

	test('ChatEditorInput hasLiveModel, releaseIdleModel safety guards, onWillReleaseModel, and transparent re-resolve', async () => {
		const instantiation = workbenchInstantiationService(undefined, store);
		const sessionResource = URI.parse('aexus-codex:/sess-hibernate-1');

		const requestInProgress = observableValue('requestInProgress', false);
		const inputState = observableValue<IChatModelInputState | undefined>('inputState', {
			inputText: '',
			attachments: [],
			mode: { id: 'agent', kind: undefined },
		} as unknown as IChatModelInputState);
		let pendingCount = 0;
		let acquireCount = 0;
		let disposedRefs = 0;

		const fakeModel = new class extends mock<IChatModel>() {
			override readonly sessionResource = sessionResource;
			override readonly title = 'Hibernate Test';
			override readonly hasCustomTitle = false;
			override readonly requestInProgress = requestInProgress;
			override readonly onDidChange = Event.None;
			override readonly inputModel = { state: inputState } as unknown as IChatModel['inputModel'];
			override getPendingRequests() {
				return Array.from({ length: pendingCount }, () => ({} as never));
			}
		}();

		instantiation.stub(IChatService, {
			acquireOrLoadSession: async () => {
				acquireCount++;
				return {
					object: fakeModel,
					dispose: () => { disposedRefs++; },
				};
			},
			getSession: () => undefined,
			getSessionTitle: () => 'Hibernate Test',
		});
		instantiation.stub(IChatSessionsService, {
			getChatSessionContribution: () => undefined,
			getAllChatSessionContributions: () => [],
		});

		const input = store.add(instantiation.createInstance(ChatEditorInput, sessionResource, {}));
		assert.strictEqual(input.hasLiveModel(), false);
		assert.strictEqual(input.releaseIdleModel(), false);

		// Resolve hydrates the live model.
		const resolved1 = await input.resolve();
		assert.ok(resolved1);
		assert.strictEqual(acquireCount, 1);
		assert.strictEqual(input.hasLiveModel(), true);

		// Guard 1: active streaming turn blocks release.
		requestInProgress.set(true, undefined);
		assert.strictEqual(input.canReleaseIdleModel(), false);
		assert.strictEqual(input.releaseIdleModel(), false);
		requestInProgress.set(false, undefined);

		// Guard 2: queued pending request blocks release.
		pendingCount = 1;
		assert.strictEqual(input.canReleaseIdleModel(), false);
		pendingCount = 0;

		// Guard 3: non-empty composer draft via active widget checker blocks release.
		let hasDraft = true;
		const checkerReg = store.add(input.registerUnsentInputChecker(() => hasDraft));
		assert.strictEqual(input.canReleaseIdleModel(), false);
		assert.strictEqual(input.releaseIdleModel(), false);
		hasDraft = false;
		checkerReg.dispose();

		// Guard 4: non-empty model.inputModel.state.inputText on an inactive tab (after clearInput) blocks release.
		inputState.set({ inputText: 'unsent draft on inactive tab', attachments: [], mode: { id: 'agent', kind: undefined } } as unknown as IChatModelInputState, undefined);
		assert.strictEqual(input.canReleaseIdleModel(), false);
		assert.strictEqual(input.releaseIdleModel(), false);
		inputState.set({ inputText: '   ', attachments: [], mode: { id: 'agent', kind: undefined } } as unknown as IChatModelInputState, undefined);

		// Idle & clean: releaseIdleModel fires onWillReleaseModel, disposes ChatEditorModel, and drops modelRef.
		let willReleaseFired = 0;
		store.add(input.onWillReleaseModel(() => { willReleaseFired++; }));
		assert.strictEqual(input.releaseIdleModel(), true);
		assert.strictEqual(willReleaseFired, 1);
		assert.strictEqual(disposedRefs, 1);
		assert.strictEqual(resolved1.isDisposed(), true, 'releaseModel must dispose ChatEditorModel to avoid leaking strong refs');
		assert.strictEqual(input.hasLiveModel(), false);

		// Re-resolving when the hidden page becomes visible transparently re-acquires the model;
		// repeated resolve disposes the previous ChatEditorModel cleanly.
		const resolved2 = await input.resolve();
		assert.ok(resolved2);
		assert.strictEqual(acquireCount, 2);
		assert.strictEqual(input.hasLiveModel(), true);
		const resolved3 = await input.resolve();
		assert.ok(resolved3);
		assert.strictEqual(resolved2.isDisposed(), true, 'repeated resolve must replace and dispose previous ChatEditorModel');
		assert.strictEqual(resolved3.isDisposed(), false);
	});

	test('WorkSecretary releaseIdleChatModel guards inputText and setVisible(true)+focusSecretary preserves resumed session without clobbering', async () => {
		const instantiation = workbenchInstantiationService(undefined, store);
		instantiation.stub(IViewDescriptorService, {
			getViewLocationById: () => null,
			onDidChangeLocation: Event.None,
		});

		const openCalls: Array<string | undefined> = [];
		const resumeGate = new DeferredPromise<IAdeEngineSession | undefined>();

		class TestWorkSecretaryPane extends AdeActiveSessionsViewPane {
			override openSecretary(engine?: string, fresh = false, resume?: string, focus = true): Promise<IAdeEngineSession | undefined> {
				openCalls.push(resume);
				const p = resumeGate.p;
				// Mirror base class pendingSecretaryOpen tracking so focusSecretary sees the in-flight resume.
				(this as unknown as { pendingSecretaryOpen?: Promise<IAdeEngineSession | undefined> }).pendingSecretaryOpen = p;
				void p.finally(() => {
					const holder = this as unknown as { pendingSecretaryOpen?: Promise<IAdeEngineSession | undefined> };
					if (holder.pendingSecretaryOpen === p) {
						holder.pendingSecretaryOpen = undefined;
					}
				});
				return p;
			}

			get pendingOpen() {
				return this.pendingSecretaryOpenPromise;
			}

			get pendingResume() {
				return this.pendingResumeResource;
			}
		}

		const pane = store.add(instantiation.createInstance(TestWorkSecretaryPane, {
			id: 'aexus.work.secretary.test',
			title: 'Secretary',
			sidebar: { view: 'nexus', close: () => { } },
		}));

		const sessionUri = URI.parse('aexus-codex:/secretary-session-s1');
		const requestInProgress = observableValue('requestInProgress', false);
		const inputState = observableValue<IChatModelInputState | undefined>('inputState', {
			inputText: 'unsent secretary draft',
			attachments: [],
			mode: { id: 'agent', kind: undefined },
		} as unknown as IChatModelInputState);
		let disposed = 0;
		const fakeModel = new class extends mock<IChatModel>() {
			override readonly sessionResource = sessionUri;
			override readonly requestInProgress = requestInProgress;
			override readonly inputModel = { state: inputState } as unknown as IChatModel['inputModel'];
			override getPendingRequests() { return []; }
		}();

		const internals = pane as unknown as {
			activeResource?: URI;
			model: { value?: { object: IChatModel; dispose(): void } };
		};
		internals.activeResource = sessionUri;
		internals.model.value = { object: fakeModel, dispose: () => { disposed++; } };

		// Unsent inputText on model blocks release.
		assert.strictEqual(pane.releaseIdleChatModel(), false);
		assert.strictEqual(disposed, 0);

		// Clearing draft allows release while hidden.
		inputState.set({ inputText: '', attachments: [], mode: { id: 'agent', kind: undefined } } as unknown as IChatModelInputState, undefined);
		assert.strictEqual(pane.releaseIdleChatModel(), true);
		assert.strictEqual(disposed, 1);
		assert.strictEqual(pane.currentSession, undefined);

		// Synchronously becoming visible triggers resume of S1 and exposes pendingOpen so focusSecretary does NOT queue a second openSecretary(undefined).
		pane.setVisible(true);
		assert.deepStrictEqual(openCalls, [sessionUri.toString()]);
		assert.ok(pane.pendingOpen, 'in-flight resume promise must be visible to focusSecretary synchronously');

		// Simulate WorkSecretary.focusSecretary() immediately after setVisible(true):
		if (!pane.currentSession && !pane.pendingOpen) {
			void pane.openSecretary(undefined, false, pane.pendingResume?.toString(), false);
		}
		assert.deepStrictEqual(openCalls, [sessionUri.toString()], 'focusSecretary must not queue a second default openSecretary call');

		// Rapid hide before resume completes cancels pendingOpen but preserves pendingResumeResource so next reopen still resumes S1!
		pane.setVisible(false);
		assert.strictEqual(pane.pendingOpen, undefined);
		assert.strictEqual(pane.pendingResume?.toString(), sessionUri.toString());
		pane.setVisible(true);
		assert.deepStrictEqual(openCalls, [sessionUri.toString(), sessionUri.toString()]);

		await resumeGate.complete(undefined);
	});

	test('WorkSecretary hide during acquireOrLoadSession clears unbound activeResource, preserves S1 resume, and binds live model on reopen + focusSecretary', async () => {
		const instantiation = workbenchInstantiationService(undefined, store);
		instantiation.stub(IViewDescriptorService, {
			getViewLocationById: () => null,
			onDidChangeLocation: Event.None,
		});

		const sessionUri = URI.parse('aexus-codex:/secretary-session-race-s1');
		const engineSession: IAdeEngineSession = {
			resource: sessionUri,
			label: 'Secretary · Codex',
			engineId: 'aexus-codex',
			projectUri: URI.parse('file:///tmp/project'),
			running: false,
			waiting: false,
			updated: 1,
		};

		const secretaryResumeCalls: Array<string | undefined> = [];
		instantiation.stub(IAdeSessionsService, {
			getEngines: async () => [{ id: 'aexus-codex', name: 'Codex', description: '', available: true }],
			getEngineName: () => 'Codex',
			secretary: async (_engineId: string, _fresh?: boolean, resume?: string) => {
				secretaryResumeCalls.push(resume);
				return engineSession;
			},
		});

		const acquireGates: Array<DeferredPromise<IChatModelReference | undefined>> = [];
		const acquireStarted: Array<DeferredPromise<void>> = [new DeferredPromise<void>(), new DeferredPromise<void>()];
		instantiation.stub(IChatService, {
			acquireOrLoadSession: () => {
				const idx = acquireGates.length;
				const gate = new DeferredPromise<IChatModelReference | undefined>();
				acquireGates.push(gate);
				acquireStarted[idx]?.complete(undefined);
				return gate.p;
			},
		});

		class RealLoadWorkSecretaryPane extends AdeActiveSessionsViewPane {
			get pendingOpen() { return this.pendingSecretaryOpenPromise; }
			get pendingResume() { return this.pendingResumeResource; }
			get liveModel() { return this.hasLiveSecretaryModel; }
			getCurrentSession() { return this.currentSession; }
		}

		const pane = store.add(instantiation.createInstance(RealLoadWorkSecretaryPane, {
			id: 'aexus.work.secretary.race.test',
			title: 'Secretary',
			sidebar: { view: 'nexus', close: () => { } },
		}));

		const requestInProgress = observableValue('requestInProgress', false);
		const inputState = observableValue<IChatModelInputState | undefined>('inputState', {
			inputText: '',
			attachments: [],
			mode: { id: 'agent', kind: undefined },
		} as unknown as IChatModelInputState);
		const fakeModel = new class extends mock<IChatModel>() {
			override readonly sessionResource = sessionUri;
			override readonly requestInProgress = requestInProgress;
			override readonly inputModel = { state: inputState } as unknown as IChatModel['inputModel'];
			override getPendingRequests() { return []; }
		}();

		let boundModel: IChatModel | undefined;
		const chatArea = document.createElement('div');
		const chatHeader = document.createElement('div');
		const chatHost = document.createElement('div');
		chatArea.append(chatHeader, chatHost);

		const internals = pane as unknown as {
			activeResource?: URI;
			model: { value?: { object: IChatModel; dispose(): void } };
			chatArea: HTMLElement;
			chatHeader: HTMLElement;
			chatHost: HTMLElement;
			chat?: {
				setModel(model: IChatModel | undefined): void;
				setVisible(visible: boolean): void;
				layout(h: number, w: number): void;
				getInput(): string;
				setInput(value: string): void;
				isEmpty(): boolean;
			};
		};
		internals.chatArea = chatArea;
		internals.chatHeader = chatHeader;
		internals.chatHost = chatHost;
		internals.chat = {
			setModel: (m: IChatModel | undefined) => { boundModel = m; },
			setVisible: () => { },
			layout: () => { },
			getInput: () => '',
			setInput: () => { },
			isEmpty: () => false,
		};

		// Start with live model on S1, then hibernate while hidden.
		let initialDisposed = 0;
		internals.activeResource = sessionUri;
		internals.model.value = { object: fakeModel, dispose: () => { initialDisposed++; } };
		assert.strictEqual(pane.liveModel, true);
		assert.strictEqual(pane.releaseIdleChatModel(), true);
		assert.strictEqual(initialDisposed, 1);
		assert.strictEqual(pane.getCurrentSession(), undefined);
		assert.strictEqual(pane.liveModel, false);
		assert.strictEqual(pane.pendingResume?.toString(), sessionUri.toString());

		// Reopen Work -> enters real showSecretary and pauses mid-acquireOrLoadSession (activeResource=S1, model=undefined).
		pane.setVisible(true);
		await acquireStarted[0].p;
		assert.strictEqual(pane.getCurrentSession()?.toString(), sessionUri.toString());
		assert.strictEqual(pane.liveModel, false);
		assert.strictEqual(pane.pendingResume?.toString(), sessionUri.toString());

		// Hide while acquireOrLoadSession #1 is still in flight -> must clear unbound activeResource & preserve S1 resume!
		pane.setVisible(false);
		assert.strictEqual(pane.getCurrentSession(), undefined, 'hiding during model acquisition must clear unbound activeResource');
		assert.strictEqual(pane.liveModel, false);
		assert.strictEqual(pane.pendingOpen, undefined);
		assert.strictEqual(pane.pendingResume?.toString(), sessionUri.toString(), 'S1 pendingResume must survive hide during model acquisition');

		// Immediately reopen BEFORE acquire #1 settles -> must queue resume #2 for S1.
		pane.setVisible(true);
		const reopenPromise = pane.pendingOpen;
		assert.ok(reopenPromise, 'immediate reopen must queue a fresh resume while attempt #1 is settling');

		// Simulate WorkSecretary.focusSecretary() immediately after reopen:
		let opening: Promise<IAdeEngineSession | undefined> | undefined;
		const inFlight = pane.pendingOpen ?? opening;
		if ((!pane.getCurrentSession() || !pane.liveModel) && !inFlight) {
			opening = pane.openSecretary(undefined, false, pane.pendingResume?.toString(), false).finally(() => { opening = undefined; });
		}
		assert.strictEqual(opening, undefined, 'focusSecretary must await pending reopen instead of double-opening');

		// Complete stale attempt #1 -> its returned ref MUST be disposed and NOT bound.
		let staleRefDisposed = 0;
		await acquireGates[0].complete({
			object: fakeModel,
			dispose: () => { staleRefDisposed++; },
		} as unknown as IChatModelReference);

		// Wait for queued attempt #2 to reach acquireOrLoadSession and complete it with a live ref.
		await acquireStarted[1].p;
		assert.strictEqual(staleRefDisposed, 1, 'cancelled acquire #1 ref must be disposed');
		let liveRefDisposed = 0;
		await acquireGates[1].complete({
			object: fakeModel,
			dispose: () => { liveRefDisposed++; },
		} as unknown as IChatModelReference);

		await reopenPromise;
		assert.deepStrictEqual(secretaryResumeCalls, [sessionUri.toString(), sessionUri.toString()]);
		assert.strictEqual(pane.getCurrentSession()?.toString(), sessionUri.toString());
		assert.strictEqual(pane.liveModel, true, 'S1 must bind a live model cleanly after hide-during-acquisition + reopen');
		assert.strictEqual(boundModel, fakeModel);
		assert.strictEqual(pane.pendingResume, undefined, 'pendingResume must clear once activeResource && model are bound');
		assert.strictEqual(liveRefDisposed, 0);
	});
});
