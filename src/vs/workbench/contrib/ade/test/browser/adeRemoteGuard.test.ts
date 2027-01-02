/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { DeferredPromise, timeout } from '../../../../../base/common/async.js';
import { Emitter, Event } from '../../../../../base/common/event.js';
import { URI } from '../../../../../base/common/uri.js';
import { mock } from '../../../../../base/test/common/mock.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { IModelService } from '../../../../../editor/common/services/model.js';
import { ITextModelService } from '../../../../../editor/common/services/resolverService.js';
import { ConfigurationTarget, IConfigurationService } from '../../../../../platform/configuration/common/configuration.js';
import { GroupModelChangeKind } from '../../../../common/editor.js';
import { IGroupModelChangeEvent } from '../../../../common/editor/editorGroupModel.js';
import { EditorInput } from '../../../../common/editor/editorInput.js';
import { IEditorGroup, IEditorGroupsService } from '../../../../services/editor/common/editorGroupsService.js';
import { IEditorService } from '../../../../services/editor/common/editorService.js';
import { IExtensionService } from '../../../../services/extensions/common/extensions.js';
import { IWorkbenchLayoutService } from '../../../../services/layout/browser/layoutService.js';
import { IWorkbenchColorTheme, IWorkbenchThemeService } from '../../../../services/themes/common/workbenchThemeService.js';
import { TestEditorInput, workbenchInstantiationService } from '../../../../test/browser/workbenchTestServices.js';
import { IOverlayWebview } from '../../../webview/browser/webview.js';
import { WebviewInput } from '../../../webviewPanel/browser/webviewEditorInput.js';
import {
	IRemoteThemeEventSource,
	RemoteEmbeddedSessionGuard,
	resolveRemoteHostThemeFallback,
} from '../../browser/ade.contribution.js';
import { CODEX_EDITOR_VIEW_TYPE } from '../../browser/adeNativeSessionBinder.js';
import { IAdeSessionsService } from '../../browser/adeSessionsService.js';

suite('RemoteEmbeddedSessionGuard (Host Theme Sync & Stale Codex Cleanup)', () => {
	const store = ensureNoDisposablesAreLeakedInTestSuite();

	function makeCodexInput(resource: URI, name: string): WebviewInput {
		const overlay = new class extends mock<IOverlayWebview>() {
			override readonly onMessage = Event.None;
			override readonly extension = undefined;
			override dispose(): void { }
		}();
		const input = new class extends WebviewInput {
			override get resource(): URI { return resource; }
			constructor() {
				super(
					{ viewType: CODEX_EDITOR_VIEW_TYPE, providedId: CODEX_EDITOR_VIEW_TYPE, name, iconPath: undefined },
					overlay,
					{ onDidColorThemeChange: Event.None } as never,
				);
			}
		}();
		store.add(input);
		return input;
	}

	function createFakeGroup(id: number) {
		const onDidModelChange = store.add(new Emitter<IGroupModelChangeEvent>());
		const onWillDispose = store.add(new Emitter<void>());
		const editors: EditorInput[] = [];
		const pinned = new Set<EditorInput>();
		let activeEditor: EditorInput | null = null;
		const group = new class extends mock<IEditorGroup>() {
			override readonly id = id;
			override readonly onDidModelChange = onDidModelChange.event;
			override readonly onWillDispose = onWillDispose.event;
			override get editors(): readonly EditorInput[] { return editors; }
			override get count(): number { return editors.length; }
			override get activeEditor(): EditorInput | null { return activeEditor; }
			override get activeEditorPane() { return undefined; }
			override pinEditor(ed?: EditorInput): void {
				if (ed) { pinned.add(ed); }
			}
			override isPinned(ed: EditorInput): boolean {
				return pinned.has(ed);
			}
			override async openEditor(editor: EditorInput, options?: { pinned?: boolean; preserveFocus?: boolean }): Promise<undefined> {
				const isNew = !editors.includes(editor);
				if (isNew) {
					editors.push(editor);
				}
				if (options?.pinned) {
					pinned.add(editor);
				}
				// Match real EditorGroupModel.openEditor: emit EDITOR_OPEN BEFORE updating activeEditor!
				const editorIndex = editors.indexOf(editor);
				if (isNew) {
					onDidModelChange.fire({ kind: GroupModelChangeKind.EDITOR_OPEN, editor, editorIndex });
				}
				if (!options?.preserveFocus || !activeEditor) {
					activeEditor = editor;
					onDidModelChange.fire({ kind: GroupModelChangeKind.EDITOR_ACTIVE, editor, editorIndex });
				}
				return undefined;
			}
			override async closeEditor(editor?: EditorInput): Promise<boolean> {
				const target = editor ?? activeEditor;
				if (!target) { return false; }
				const idx = editors.indexOf(target);
				if (idx < 0) { return false; }
				editors.splice(idx, 1);
				pinned.delete(target);
				if (activeEditor === target) {
					activeEditor = editors[editors.length - 1] ?? null;
				}
				onDidModelChange.fire({ kind: GroupModelChangeKind.EDITOR_CLOSE, editor: target, editorIndex: idx });
				return true;
			}
		}();
		return { group, editors, pinned };
	}

	test('resolveRemoteHostThemeFallback maps all host theme kinds accurately', () => {
		assert.strictEqual(resolveRemoteHostThemeFallback('light'), 'Default Light Modern');
		assert.strictEqual(resolveRemoteHostThemeFallback('hcLight'), 'Default High Contrast Light');
		assert.strictEqual(resolveRemoteHostThemeFallback('hcDark'), 'Default High Contrast');
		assert.strictEqual(resolveRemoteHostThemeFallback('dark'), 'Default Dark Modern');
		assert.strictEqual(resolveRemoteHostThemeFallback(undefined), 'Default Dark Modern');
	});

	test('enforces boot theme and live SSE theme updates via ConfigurationTarget.MEMORY with kind fallback and clean 404 close', async () => {
		const inst = workbenchInstantiationService(undefined, store);
		const configUpdates: Array<{ key: string; value: unknown; target: unknown }> = [];
		const configValues = new Map<string, unknown>();
		inst.stub(IConfigurationService, {
			getValue: (key: string) => configValues.get(key),
			updateValue: async (key: string, value: unknown, target?: unknown) => {
				configValues.set(key, value);
				configUpdates.push({ key, value, target });
			},
		} as unknown as IConfigurationService);

		const installedThemes: Array<Partial<IWorkbenchColorTheme>> = [
			{ id: 'vs', label: 'Light Modern', settingsId: 'Default Light Modern' },
			{ id: 'vs-dark', label: 'Dark Modern', settingsId: 'Default Dark Modern' },
			{ id: 'hc-light', label: 'Light High Contrast', settingsId: 'Default High Contrast Light' },
			{ id: 'solarized-light', label: 'Solarized Light', settingsId: 'Solarized Light' },
		];
		inst.stub(IWorkbenchThemeService, {
			getColorThemes: async () => installedThemes as IWorkbenchColorTheme[],
		} as unknown as IWorkbenchThemeService);

		const { group: group0 } = createFakeGroup(0);
		inst.stub(IEditorGroupsService, {
			groups: [group0],
			activeGroup: group0,
			whenReady: Promise.resolve(),
			whenRestored: Promise.resolve(),
			onDidAddGroup: Event.None,
			onDidRemoveGroup: Event.None,
			onDidChangeActiveGroup: Event.None,
		} as unknown as IEditorGroupsService);
		inst.stub(IEditorService, {
			onDidActiveEditorChange: Event.None,
			onDidVisibleEditorsChange: Event.None,
		} as unknown as IEditorService);
		inst.stub(IWorkbenchLayoutService, {
			whenRestored: Promise.resolve(),
			onDidChangePartVisibility: Event.None,
			isVisible: () => false,
			setPartHidden: () => { },
		} as unknown as IWorkbenchLayoutService);
		inst.stub(IAdeSessionsService, {
			onDidChangeEngines: Event.None,
			onDidChangeSessions: Event.None,
			getEngineName: () => 'Codex',
			getIcon: () => undefined,
		});
		inst.stub(IModelService, { getModel: () => null } as unknown as IModelService);
		inst.stub(ITextModelService, { createModelReference: async () => { throw new Error('unused'); } } as unknown as ITextModelService);

		const sseUrls: string[] = [];
		let themeListener: ((ev: MessageEvent) => void) | undefined;
		let sseClosed = 0;
		const fakeSse: IRemoteThemeEventSource = {
			readyState: 1,
			addEventListener: (type, listener) => {
				if (type === 'theme') { themeListener = listener; }
			},
			onerror: null,
			close: () => { sseClosed++; },
		};

		const guard = store.add(inst.createInstance(RemoteEmbeddedSessionGuard, {
			agent: 'codex',
			folder: URI.parse('vscode-remote://ssh-remote+bupt208/home/djf/develop/CS/Atlas'),
			viewId: 'view-123',
			viewPort: '54321',
			initialConversationId: '01a2b21b-5ddb-7793-b8da-4494b2572eaa',
			initialTheme: 'Uninstalled Custom Light Theme',
			initialThemeKind: 'light',
			createThemeEventSource: url => {
				sseUrls.push(url);
				return fakeSse;
			},
		}));

		await timeout(20);
		assert.deepStrictEqual(sseUrls, ['http://127.0.0.1:54321/theme-events/view-123']);
		// Uninstalled custom light theme must fall back by kind to Default Light Modern in MEMORY scope.
		assert.strictEqual(configValues.get('workbench.colorTheme'), 'Default Light Modern');
		assert.strictEqual(configValues.get('window.autoDetectColorScheme'), false);
		assert.strictEqual(configValues.get('window.autoDetectHighContrast'), false);
		const bootThemeWrite = configUpdates.find(u => u.key === 'workbench.colorTheme');
		assert.strictEqual(bootThemeWrite?.target, ConfigurationTarget.MEMORY);
		const hcWrite = configUpdates.find(u => u.key === 'window.autoDetectHighContrast');
		assert.strictEqual(hcWrite?.target, ConfigurationTarget.MEMORY);

		// Live SSE update switches to exact installed theme (Solarized Light), then Dark Modern.
		assert.ok(themeListener);
		themeListener!({ data: JSON.stringify({ theme: 'Solarized Light', kind: 'light' }) } as MessageEvent);
		await timeout(20);
		assert.strictEqual(configValues.get('workbench.colorTheme'), 'Solarized Light');

		themeListener!({ data: JSON.stringify({ theme: 'Default Dark Modern', kind: 'dark' }) } as MessageEvent);
		await timeout(20);
		assert.strictEqual(configValues.get('workbench.colorTheme'), 'Default Dark Modern');

		guard.dispose();
		assert.strictEqual(sseClosed, 1, 'SSE stream must close cleanly on guard disposal');

		// B4: Older host returning terminal CLOSED (readyState === 2 / HTTP 404) closes immediately (0 retries).
		let oldHostClosed = 0;
		const oldHostSse: IRemoteThemeEventSource = {
			readyState: 2,
			addEventListener: () => { },
			onopen: null,
			onerror: null,
			close: () => { oldHostClosed++; },
		};
		const guard2 = store.add(inst.createInstance(RemoteEmbeddedSessionGuard, {
			agent: 'codex',
			folder: URI.parse('vscode-remote://ssh-remote+bupt208/home/djf/develop/CS/Atlas'),
			viewId: 'view-old',
			viewPort: '54321',
			createThemeEventSource: () => oldHostSse,
		}));
		oldHostSse.onerror?.({} as unknown as Parameters<NonNullable<IRemoteThemeEventSource['onerror']>>[0]);
		assert.strictEqual(oldHostClosed, 1, 'terminal readyState=2 SSE error must close immediately');
		guard2.dispose();
		assert.strictEqual(oldHostClosed, 1);

		// B4: Initial transient CONNECTING (readyState === 0) error must NOT kill stream;
		// subsequent onopen + theme event still applies live theme, while bounded cap closes dead streams.
		let transientClosed = 0;
		let transientThemeListener: ((ev: MessageEvent) => void) | undefined;
		const transientSse: IRemoteThemeEventSource = {
			readyState: 0,
			addEventListener: (type, listener) => {
				if (type === 'theme') { transientThemeListener = listener; }
			},
			onopen: null,
			onerror: null,
			close: () => { transientClosed++; },
		};
		const guard3 = store.add(inst.createInstance(RemoteEmbeddedSessionGuard, {
			agent: 'codex',
			folder: URI.parse('vscode-remote://ssh-remote+bupt208/home/djf/develop/CS/Atlas'),
			viewId: 'view-transient',
			viewPort: '54321',
			createThemeEventSource: () => transientSse,
		}));
		const fireErr = () => transientSse.onerror?.({} as unknown as Parameters<NonNullable<IRemoteThemeEventSource['onerror']>>[0]);
		const fireOpen = () => transientSse.onopen?.({} as unknown as Parameters<NonNullable<IRemoteThemeEventSource['onopen']>>[0]);
		fireErr();
		fireErr();
		assert.strictEqual(transientClosed, 0, 'transient CONNECTING errors during boot must allow native reconnect');
		fireOpen();
		transientThemeListener!({ data: JSON.stringify({ theme: 'Solarized Light', kind: 'light' }) } as MessageEvent);
		await timeout(20);
		assert.strictEqual(configValues.get('workbench.colorTheme'), 'Solarized Light', 'stream must remain alive and apply live theme after transient boot errors');
		// After onopen/theme reset the counter, 4 more transient errors stay open and the 5th closes cleanly.
		for (let i = 0; i < 4; i++) {
			fireErr();
		}
		assert.strictEqual(transientClosed, 0);
		fireErr();
		assert.strictEqual(transientClosed, 1, 'repeated unrecovered CONNECTING errors must close at bounded cap');
		guard3.dispose();
	});

	test('B3: empty/incomplete theme registry falls back provisionally and upgrades once extensions register', async () => {
		const inst = workbenchInstantiationService(undefined, store);
		const configValues = new Map<string, unknown>();
		inst.stub(IConfigurationService, {
			getValue: (key: string) => configValues.get(key),
			updateValue: async (key: string, value: unknown) => { configValues.set(key, value); },
		} as unknown as IConfigurationService);

		let themes: Array<Partial<IWorkbenchColorTheme>> = [];
		inst.stub(IWorkbenchThemeService, {
			getColorThemes: async () => themes as IWorkbenchColorTheme[],
		} as unknown as IWorkbenchThemeService);

		const extRegistered = new DeferredPromise<void>();
		inst.stub(IExtensionService, {
			whenInstalledExtensionsRegistered: () => extRegistered.p,
		} as unknown as IExtensionService);

		const { group: group0 } = createFakeGroup(0);
		inst.stub(IEditorGroupsService, {
			groups: [group0],
			activeGroup: group0,
			whenReady: Promise.resolve(),
			whenRestored: Promise.resolve(),
			onDidAddGroup: Event.None,
			onDidRemoveGroup: Event.None,
			onDidChangeActiveGroup: Event.None,
		} as unknown as IEditorGroupsService);
		inst.stub(IEditorService, {
			onDidActiveEditorChange: Event.None,
			onDidVisibleEditorsChange: Event.None,
		} as unknown as IEditorService);
		inst.stub(IWorkbenchLayoutService, {
			whenRestored: Promise.resolve(),
			onDidChangePartVisibility: Event.None,
			isVisible: () => false,
			setPartHidden: () => { },
		} as unknown as IWorkbenchLayoutService);
		inst.stub(IAdeSessionsService, {
			onDidChangeEngines: Event.None,
			onDidChangeSessions: Event.None,
			getEngineName: () => 'Codex',
			getIcon: () => undefined,
		});
		inst.stub(IModelService, { getModel: () => null } as unknown as IModelService);
		inst.stub(ITextModelService, { createModelReference: async () => { throw new Error('unused'); } } as unknown as ITextModelService);

		// 1. Empty theme registry at boot MUST fall back to kind default (never blindly write unvalidated custom name).
		const guard = store.add(inst.createInstance(RemoteEmbeddedSessionGuard, {
			agent: 'codex',
			folder: URI.parse('vscode-remote://ssh-remote+bupt208/home/djf/develop/CS/Atlas'),
			initialTheme: 'Catppuccin Latte',
			initialThemeKind: 'light',
		}));
		await timeout(20);
		assert.strictEqual(configValues.get('workbench.colorTheme'), 'Default Light Modern', 'empty registry must fall back by kind, not write unvalidated theme name');
		assert.strictEqual(configValues.get('window.autoDetectHighContrast'), false);

		// 2. Once extensions finish registering and contribute 'Catppuccin Latte', single retry upgrades cleanly.
		themes = [
			{ id: 'vs', label: 'Light Modern', settingsId: 'Default Light Modern' },
			{ id: 'catppuccin-latte', label: 'Catppuccin Latte', settingsId: 'Catppuccin Latte' },
		];
		extRegistered.complete();
		await timeout(20);
		assert.strictEqual(configValues.get('workbench.colorTheme'), 'Catppuccin Latte', 'extension-contributed theme must apply once extensions register');
		guard.dispose();

		// 3. Unavailable theme that remains absent after extension registration stays on kind fallback.
		const extRegistered2 = new DeferredPromise<void>();
		themes = [];
		inst.stub(IExtensionService, {
			whenInstalledExtensionsRegistered: () => extRegistered2.p,
		} as unknown as IExtensionService);
		const guard2 = store.add(inst.createInstance(RemoteEmbeddedSessionGuard, {
			agent: 'codex',
			folder: URI.parse('vscode-remote://ssh-remote+bupt208/home/djf/develop/CS/Atlas'),
			initialTheme: 'Missing Desktop Only Theme',
			initialThemeKind: 'hcLight',
		}));
		await timeout(20);
		assert.strictEqual(configValues.get('workbench.colorTheme'), 'Default High Contrast Light');
		extRegistered2.complete();
		await timeout(20);
		assert.strictEqual(configValues.get('workbench.colorTheme'), 'Default High Contrast Light');
		guard2.dispose();
	});

	test('B1 & B2: pre-ready stale tabs never bind primary, leak metadata, or flip showTabs; post-ready foreground conversation B and intentional New Chat are preserved/forwarded', async () => {
		const inst = workbenchInstantiationService(undefined, store);
		const configValues = new Map<string, unknown>();
		inst.stub(IConfigurationService, {
			getValue: (key: string) => configValues.get(key),
			updateValue: async (key: string, value: unknown) => { configValues.set(key, value); },
		} as unknown as IConfigurationService);
		inst.stub(IWorkbenchThemeService, {
			getColorThemes: async () => [],
		} as unknown as IWorkbenchThemeService);

		const { group: group0 } = createFakeGroup(0);
		inst.stub(IEditorGroupsService, {
			groups: [group0],
			activeGroup: group0,
			whenReady: Promise.resolve(),
			whenRestored: Promise.resolve(),
			onDidAddGroup: Event.None,
			onDidRemoveGroup: Event.None,
			onDidChangeActiveGroup: Event.None,
		} as unknown as IEditorGroupsService);
		inst.stub(IEditorService, {
			onDidActiveEditorChange: Event.None,
			onDidVisibleEditorsChange: Event.None,
		} as unknown as IEditorService);
		inst.stub(IWorkbenchLayoutService, {
			whenRestored: Promise.resolve(),
			onDidChangePartVisibility: Event.None,
			isVisible: () => false,
			setPartHidden: () => { },
		} as unknown as IWorkbenchLayoutService);
		inst.stub(IAdeSessionsService, {
			onDidChangeEngines: Event.None,
			onDidChangeSessions: Event.None,
			getEngineName: () => 'Codex',
			getIcon: () => undefined,
		});
		inst.stub(IModelService, { getModel: () => null } as unknown as IModelService);
		inst.stub(ITextModelService, { createModelReference: async () => { throw new Error('unused'); } } as unknown as ITextModelService);

		const e01Id = '01a2b21b-5ddb-7793-b8da-4494b2572eaa';
		const leakedId = '01a2b190-c41a-7a51-95e6-6b9c4ce74602';
		const convBId = '01a2b299-1111-7793-b8da-4494b2572ebb';
		const posted: Array<Record<string, unknown>> = [];
		let promoteNextSession = false;

		const guard = store.add(inst.createInstance(RemoteEmbeddedSessionGuard, {
			agent: 'codex',
			folder: URI.parse('vscode-remote://ssh-remote+bupt208/home/djf/develop/CS/Atlas'),
			initialConversationId: e01Id,
			showTabsGraceMs: 25,
			postToHostOverride: async payload => {
				posted.push(payload);
				if (payload.kind === 'session') {
					return { promoted: promoteNextSession };
				}
				return { promoted: false, opened: false };
			},
		}));

		// B2: Delayed startup (>150ms sessionMetaScheduler & >25ms graceMs) with stale sibling B + stale blank tab
		// + an unrelated non-agent file editor opening BEFORE markReady().
		const leakedSibling = makeCodexInput(URI.parse(`openai-codex://route/local/${leakedId}`), '建立数学生命研究圆桌');
		const leakedBlank = makeCodexInput(URI.parse('openai-codex://route/extension/panel/new#stale'), 'Codex');
		const unrelatedPreReadyFile = store.add(new TestEditorInput(URI.parse('vscode-remote://ssh-remote+bupt208/home/djf/develop/CS/Atlas/notes.md'), 'workbench.editors.files.fileEditorInput'));
		await group0.openEditor(leakedSibling);
		await group0.openEditor(leakedBlank);
		await group0.openEditor(unrelatedPreReadyFile);
		await timeout(190);
		assert.strictEqual(guard.primaryEditor, undefined, 'pre-ready stale tabs must NEVER bind primaryAgentEditor before markReady()');
		assert.strictEqual(posted.some(p => p.kind === 'sessionMeta'), false, 'pre-ready stale tabs must NEVER publish wrong sessionMeta to host');
		assert.strictEqual(configValues.get('workbench.editor.showTabs'), 'none', 'pre-ready startup tabs must NEVER prematurely flip showTabs to multiple');

		// B2: Startup cleanup (`closeStaleStartupEditors`) closes ONLY stale non-matching agent tabs,
		// preserving both any matching initial editor and unrelated non-agent file editors!
		const primaryE01 = makeCodexInput(URI.parse(`openai-codex://route/local/${e01Id}`), '你是 Atlas 独立 Codex 工程席 E01');
		await group0.openEditor(primaryE01);
		await guard.closeStaleStartupEditors();
		assert.strictEqual(group0.editors.includes(leakedSibling), false, 'startup cleanup must close stale non-matching sibling Codex tab');
		assert.strictEqual(group0.editors.includes(leakedBlank), false, 'startup cleanup must close stale pre-ready blank Codex tab');
		assert.strictEqual(group0.editors.includes(unrelatedPreReadyFile), true, 'startup cleanup must NEVER close unrelated non-agent file editors');
		assert.strictEqual(group0.editors.includes(primaryE01), true, 'startup cleanup must preserve matching initial Codex editor');
		await group0.closeEditor(unrelatedPreReadyFile);

		// Also verify markReady() sweeps any remaining pre-ready leaked agent tabs that arrive after startup cleanup.
		const lateLeakedSibling = makeCodexInput(URI.parse(`openai-codex://route/local/${leakedId}#late`), '建立数学生命研究圆桌');
		await group0.openEditor(lateLeakedSibling);
		guard.markReady();
		await timeout(190);
		assert.strictEqual(guard.primaryEditor, primaryE01, 'markReady must pick exact initialConversationId match as primary');
		assert.strictEqual(group0.editors.includes(lateLeakedSibling), false, 'stale pre-ready sibling Codex tab must be closed');
		assert.strictEqual(group0.activeEditor, primaryE01);
		assert.strictEqual(configValues.get('workbench.editor.showTabs'), 'none');
		assert.strictEqual(posted.some(p => p.kind === 'session'), false, 'stale pre-ready siblings must NOT jump host focus');
		const metaPosts = posted.filter(p => p.kind === 'sessionMeta');
		assert.strictEqual(metaPosts.length, 1);
		assert.strictEqual(metaPosts[0].sessionId, e01Id, 'sessionMeta must publish only the true primary session ID');

		// Exact same-ID duplicate of primary E01 is still cleaned up silently with showTabs='none'.
		const dupPrimary = makeCodexInput(URI.parse(`openai-codex://route/local/${e01Id}#dup`), '你是 Atlas 独立 Codex 工程席 E01');
		await group0.openEditor(dupPrimary);
		await timeout(40);
		assert.strictEqual(group0.editors.includes(dupPrimary), false, 'exact same-ID duplicate of primary must be closed');
		assert.strictEqual(group0.activeEditor, primaryE01);
		assert.strictEqual(configValues.get('workbench.editor.showTabs'), 'none');

		// B1: Post-ready foreground open of different conversation B (with real EDITOR_OPEN-before-activeEditor ordering)
		// must forward to host rather than silently closing! When not promoted, keep open with showTabs='multiple'.
		promoteNextSession = false;
		const foregroundB = makeCodexInput(URI.parse(`openai-codex://route/local/${convBId}`), 'Conversation B');
		await group0.openEditor(foregroundB);
		await timeout(50);
		assert.ok(posted.some(p => p.kind === 'session' && p.sessionId === convBId), 'foreground conversation B must forward to host');
		assert.strictEqual(group0.editors.includes(foregroundB), true, 'unpromoted foreground conversation B must NOT be silently closed');
		assert.strictEqual(configValues.get('workbench.editor.showTabs'), 'multiple');
		await group0.closeEditor(foregroundB);
		assert.strictEqual(configValues.get('workbench.editor.showTabs'), 'none');

		// When host DOES promote foreground conversation B, close embedded duplicate cleanly and restore primary A.
		promoteNextSession = true;
		const promotedB = makeCodexInput(URI.parse(`openai-codex://route/local/${convBId}#promoted`), 'Conversation B');
		await group0.openEditor(promotedB);
		await timeout(50);
		assert.strictEqual(group0.editors.includes(promotedB), false, 'promoted conversation B closes cleanly in embedded workbench');
		assert.strictEqual(group0.activeEditor, primaryE01);
		assert.strictEqual(configValues.get('workbench.editor.showTabs'), 'none');

		// B1: Intentional post-ready "New chat" (/extension/panel/new) must NOT be silently killed when unpromoted.
		promoteNextSession = false;
		const intentionalNewChat = makeCodexInput(URI.parse('openai-codex://route/extension/panel/new'), 'Codex');
		await group0.openEditor(intentionalNewChat);
		await timeout(50);
		assert.strictEqual(group0.editors.includes(intentionalNewChat), true, 'intentional post-ready New chat must NOT be silently closed');
		assert.strictEqual(configValues.get('workbench.editor.showTabs'), 'multiple');
		await group0.closeEditor(intentionalNewChat);
		assert.strictEqual(configValues.get('workbench.editor.showTabs'), 'none');

		// Genuine non-agent file forwarding still posts to host (and if unforwardable, shows tabs cleanly).
		const remoteFile = store.add(new TestEditorInput(URI.parse('vscode-remote://ssh-remote+bupt208/home/djf/develop/CS/Atlas/README.md'), 'workbench.editors.files.fileEditorInput'));
		await group0.openEditor(remoteFile);
		await timeout(90);
		assert.ok(posted.some(p => p.kind === 'file' && p.filePath === '/home/djf/develop/CS/Atlas/README.md'));
		assert.strictEqual(configValues.get('workbench.editor.showTabs'), 'multiple');
		await group0.closeEditor(remoteFile);
		assert.strictEqual(configValues.get('workbench.editor.showTabs'), 'none');
	});
});
