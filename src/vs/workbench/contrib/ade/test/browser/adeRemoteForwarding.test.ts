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
import { ITextModel } from '../../../../../editor/common/model.js';
import { IModelService } from '../../../../../editor/common/services/model.js';
import { ITextModelService } from '../../../../../editor/common/services/resolverService.js';
import { IConfigurationService } from '../../../../../platform/configuration/common/configuration.js';
import { GroupModelChangeKind } from '../../../../common/editor.js';
import { DiffEditorInput } from '../../../../common/editor/diffEditorInput.js';
import { IGroupModelChangeEvent } from '../../../../common/editor/editorGroupModel.js';
import { EditorInput } from '../../../../common/editor/editorInput.js';
import { IEditorGroup, IEditorGroupsService } from '../../../../services/editor/common/editorGroupsService.js';
import { IEditorService } from '../../../../services/editor/common/editorService.js';
import { IWorkbenchLayoutService } from '../../../../services/layout/browser/layoutService.js';
import { TestEditorInput, workbenchInstantiationService } from '../../../../test/browser/workbenchTestServices.js';
import { IOverlayWebview } from '../../../webview/browser/webview.js';
import { WebviewInput } from '../../../webviewPanel/browser/webviewEditorInput.js';
import { RemoteEmbeddedSessionGuard } from '../../browser/ade.contribution.js';
import { CLAUDE_PANEL_VIEW_TYPE } from '../../browser/adeNativeSessionBinder.js';
import { IAdeSessionsService } from '../../browser/adeSessionsService.js';

suite('RemoteEmbeddedSessionGuard (BlockRestore Group 0 forwarding & zero-trap chrome)', () => {
	const store = ensureNoDisposablesAreLeakedInTestSuite();

	function makeWebview(viewType: string, name: string): WebviewInput {
		const overlay = new class extends mock<IOverlayWebview>() {
			override readonly onMessage = Event.None;
			override readonly extension = undefined;
			override dispose(): void { }
		}();
		const input = new WebviewInput(
			{ viewType, providedId: viewType, name, iconPath: undefined },
			overlay,
			{ onDidColorThemeChange: Event.None } as never,
		);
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
			override async openEditor(editor: EditorInput, options?: { pinned?: boolean }): Promise<undefined> {
				if (!editors.includes(editor)) {
					editors.push(editor);
				}
				if (options?.pinned) {
					pinned.add(editor);
				}
				activeEditor = editor;
				onDidModelChange.fire({ kind: GroupModelChangeKind.EDITOR_OPEN, editor, editorIndex: editors.indexOf(editor) });
				onDidModelChange.fire({ kind: GroupModelChangeKind.EDITOR_ACTIVE, editor, editorIndex: editors.indexOf(editor) });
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

	test('watches Group 0 created after BlockRestore without onDidAddGroup, forwards _claude_vscode_fs_readonly virtualFile, and restores pinned Claude panel', async () => {
		const inst = workbenchInstantiationService(undefined, store);
		const whenReady = new DeferredPromise<void>();
		const whenRestored = new DeferredPromise<void>();
		const onDidAddGroup = store.add(new Emitter<IEditorGroup>());
		const onDidRemoveGroup = store.add(new Emitter<IEditorGroup>());
		const onDidChangeActiveGroup = store.add(new Emitter<IEditorGroup>());
		const onDidActiveEditorChange = store.add(new Emitter<void>());
		const onDidVisibleEditorsChange = store.add(new Emitter<void>());

		const configValues = new Map<string, unknown>();
		inst.stub(IConfigurationService, {
			getValue: (key: string) => configValues.get(key),
			updateValue: async (key: string, value: unknown) => { configValues.set(key, value); },
		} as unknown as IConfigurationService);

		// During BlockRestore, groups.groups is initially EMPTY ([]).
		const allGroups: IEditorGroup[] = [];
		const state: { activeGroup?: IEditorGroup } = {};

		inst.stub(IEditorGroupsService, {
			get groups() { return allGroups; },
			get activeGroup() { return state.activeGroup!; },
			whenReady: whenReady.p,
			onDidAddGroup: onDidAddGroup.event,
			onDidRemoveGroup: onDidRemoveGroup.event,
			onDidChangeActiveGroup: onDidChangeActiveGroup.event,
		} as unknown as IEditorGroupsService);
		inst.stub(IEditorService, {
			onDidActiveEditorChange: onDidActiveEditorChange.event,
			onDidVisibleEditorsChange: onDidVisibleEditorsChange.event,
		} as unknown as IEditorService);
		inst.stub(IWorkbenchLayoutService, {
			whenRestored: whenRestored.p,
			onDidChangePartVisibility: Event.None,
			isVisible: () => false,
			setPartHidden: () => { },
		} as unknown as IWorkbenchLayoutService);
		inst.stub(IAdeSessionsService, {
			onDidChangeEngines: Event.None,
			onDidChangeSessions: Event.None,
			getEngineName: () => 'Claude Code',
			getIcon: () => undefined,
		});

		const readonlyUri = URI.parse('_claude_vscode_fs_readonly:/temp/readonly/Claude%20Code%20(abc)');
		const fakeTextModel = {
			isDisposed: () => false,
			getValue: () => '=== cmd/genconfig ===\npackage main\n',
			getLanguageId: () => 'go',
		} as unknown as ITextModel;
		inst.stub(IModelService, {
			getModel: (u: URI) => u.toString() === readonlyUri.toString() ? fakeTextModel : null,
		} as unknown as IModelService);
		inst.stub(ITextModelService, {
			createModelReference: async () => { throw new Error('unused'); },
		} as unknown as ITextModelService);

		const postedPayloads: Array<Record<string, unknown>> = [];
		const guard = store.add(inst.createInstance(RemoteEmbeddedSessionGuard, {
			agent: 'claude',
			folder: URI.parse('vscode-remote://ssh-remote+bupt208/home/djf/proj'),
			showTabsGraceMs: 40,
			postToHostOverride: async payload => {
				postedPayloads.push(payload);
				return { opened: true };
			},
		}));

		// EditorPart.doCreateGridControl creates Group 0 WITHOUT firing onDidAddGroup!
		const { group: group0, pinned } = createFakeGroup(0);
		allGroups.push(group0);
		state.activeGroup = group0;
		whenReady.complete();
		whenRestored.complete();
		await Promise.resolve();

		// Primary Claude Code panel opens in Group 0 and guard becomes ready.
		const claudePanel = makeWebview(CLAUDE_PANEL_VIEW_TYPE, 'cyber-HavocTeacher');
		await group0.openEditor(claudePanel);
		guard.markReady();
		assert.strictEqual(guard.primaryEditor, claudePanel);
		assert.strictEqual(pinned.has(claudePanel), true, 'Primary Claude editor must be pinned');

		// Claude Code open_content calls showTextDocument(readonlyUri, { preview: true }) in Group 0.
		const virtualInput = store.add(new TestEditorInput(readonlyUri, 'workbench.editors.textResourceEditor'));
		await group0.openEditor(virtualInput, { pinned: false });
		await timeout(30);

		const virtualPost = postedPayloads.find(p => p.kind === 'virtualFile');
		assert.ok(virtualPost, 'Group 0 virtualFile must be forwarded to host even without onDidAddGroup');
		assert.strictEqual(virtualPost?.content, '=== cmd/genconfig ===\npackage main\n');
		assert.strictEqual(virtualPost?.languageId, 'go');
		assert.strictEqual(group0.editors.includes(virtualInput), false, 'Forwarded virtual editor must be closed in Group 0');
		assert.strictEqual(group0.activeEditor, claudePanel, 'Primary Claude Code panel must remain active');
		assert.strictEqual(inst.get(IConfigurationService).getValue('workbench.editor.showTabs'), 'none');
	});

	test('zero-trap guarantee: flips showTabs to multiple if forwarding stalls past grace window, preserves interactive preview webviews, and never poisons primaryAgentEditor', async () => {
		const inst = workbenchInstantiationService(undefined, store);
		const onDidAddGroup = store.add(new Emitter<IEditorGroup>());
		const onDidRemoveGroup = store.add(new Emitter<IEditorGroup>());
		const onDidChangeActiveGroup = store.add(new Emitter<IEditorGroup>());
		const onDidActiveEditorChange = store.add(new Emitter<void>());
		const onDidVisibleEditorsChange = store.add(new Emitter<void>());

		const configValues = new Map<string, unknown>();
		inst.stub(IConfigurationService, {
			getValue: (key: string) => configValues.get(key),
			updateValue: async (key: string, value: unknown) => { configValues.set(key, value); },
		} as unknown as IConfigurationService);

		const { group: group0 } = createFakeGroup(0);
		inst.stub(IEditorGroupsService, {
			groups: [group0],
			activeGroup: group0,
			whenReady: Promise.resolve(),
			onDidAddGroup: onDidAddGroup.event,
			onDidRemoveGroup: onDidRemoveGroup.event,
			onDidChangeActiveGroup: onDidChangeActiveGroup.event,
		} as unknown as IEditorGroupsService);
		inst.stub(IEditorService, {
			onDidActiveEditorChange: onDidActiveEditorChange.event,
			onDidVisibleEditorsChange: onDidVisibleEditorsChange.event,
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
			getEngineName: () => 'Claude Code',
			getIcon: () => undefined,
		});

		const stalledUri = URI.parse('_claude_vscode_fs_readonly:/temp/readonly/stalled');
		inst.stub(IModelService, {
			getModel: (u: URI) => u.toString() === stalledUri.toString()
				? ({ isDisposed: () => false, getValue: () => 'stalled content', getLanguageId: () => 'plaintext' } as unknown as ITextModel)
				: null,
		} as unknown as IModelService);
		inst.stub(ITextModelService, {
			createModelReference: async () => { throw new Error('unused'); },
		} as unknown as ITextModelService);

		const stalledPost = new DeferredPromise<Record<string, unknown> | undefined>();
		const guard = store.add(inst.createInstance(RemoteEmbeddedSessionGuard, {
			agent: 'claude',
			folder: URI.parse('vscode-remote://ssh-remote+bupt208/home/djf/proj'),
			showTabsGraceMs: 40,
			postToHostOverride: () => stalledPost.p,
		}));

		// 1. A non-session text editor open at markReady() must NEVER poison primaryAgentEditor.
		const earlyTextEditor = store.add(new TestEditorInput(URI.parse('untitled:early'), 'workbench.editors.textResourceEditor'));
		await group0.openEditor(earlyTextEditor);
		guard.markReady();
		assert.strictEqual(guard.primaryEditor, undefined, 'Non-session text editor must not be assigned as primaryAgentEditor');
		await group0.closeEditor(earlyTextEditor);

		// Open real Claude panel as primary.
		const claudePanel = makeWebview(CLAUDE_PANEL_VIEW_TYPE, 'cyber-HavocTeacher');
		await group0.openEditor(claudePanel);
		assert.strictEqual(guard.primaryEditor, claudePanel);
		assert.strictEqual(inst.get(IConfigurationService).getValue('workbench.editor.showTabs'), 'none');

		// 2. Interactive non-session webview (e.g. claudePlanPreview) stays open with native tab bar visible (NOT destroyed).
		const planPreview = makeWebview('claudePlanPreview', 'Implementation Plan');
		await group0.openEditor(planPreview);
		await timeout(20);
		assert.strictEqual(group0.editors.includes(planPreview), true, 'Interactive preview webview must not be silently closed');
		assert.strictEqual(inst.get(IConfigurationService).getValue('workbench.editor.showTabs'), 'multiple', 'Native tab bar must be visible for interactive preview webview');
		await group0.closeEditor(planPreview);
		assert.strictEqual(inst.get(IConfigurationService).getValue('workbench.editor.showTabs'), 'none');

		// 3. Stalled forwarding (> graceMs) immediately flips showTabs to 'multiple' so user is never trapped.
		const stalledInput = store.add(new TestEditorInput(stalledUri, 'workbench.editors.textResourceEditor'));
		await group0.openEditor(stalledInput);
		await timeout(80);
		assert.strictEqual(
			inst.get(IConfigurationService).getValue('workbench.editor.showTabs'),
			'multiple',
			'Stalled forwarding past grace window must immediately reveal native VS Code tab bar',
		);

		// Once stalled host POST completes, secondary editor closes and tab bar returns cleanly to 'none'.
		stalledPost.complete({ opened: true });
		await timeout(30);
		assert.strictEqual(group0.editors.includes(stalledInput), false);
		assert.strictEqual(group0.activeEditor, claudePanel);
		assert.strictEqual(inst.get(IConfigurationService).getValue('workbench.editor.showTabs'), 'none');
	});

	test('P0 safety: never reverts/closes dirty or failed editors, ignores non-chat Kilo panels, and forwards all multi-diff entries atomically', async () => {
		const inst = workbenchInstantiationService(undefined, store);
		const configValues = new Map<string, unknown>();
		inst.stub(IConfigurationService, {
			getValue: (key: string) => configValues.get(key),
			updateValue: async (key: string, value: unknown) => { configValues.set(key, value); },
		} as unknown as IConfigurationService);

		const { group: group0 } = createFakeGroup(0);
		inst.stub(IEditorGroupsService, {
			groups: [group0],
			activeGroup: group0,
			whenReady: Promise.resolve(),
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
			getEngineName: () => 'Kilo Code',
			getIcon: () => undefined,
		});
		inst.stub(IModelService, { getModel: () => null } as unknown as IModelService);
		inst.stub(ITextModelService, { createModelReference: async () => { throw new Error('unused'); } } as unknown as ITextModelService);

		let allowOpen = true;
		const posted: Array<Record<string, unknown>> = [];
		const guard = store.add(inst.createInstance(RemoteEmbeddedSessionGuard, {
			agent: 'kilo',
			folder: URI.parse('vscode-remote://ssh-remote+bupt208/home/djf/proj'),
			showTabsGraceMs: 30,
			postToHostOverride: async payload => {
				posted.push(payload);
				return { opened: allowOpen };
			},
		}));

		const kiloChat = makeWebview('mainThreadWebview-kilo-code.new.TabPanel', 'Kilo Chat');
		await group0.openEditor(kiloChat);
		guard.markReady();
		assert.strictEqual(guard.primaryEditor, kiloChat);

		// 1. Dirty editor must NEVER be reverted or closed.
		let revertCalled = false;
		const dirtyFile = store.add(new class extends TestEditorInput {
			override isDirty(): boolean { return true; }
			override async revert(): Promise<void> { revertCalled = true; }
		}(URI.parse('vscode-remote://ssh-remote+bupt208/home/djf/proj/unsaved.ts'), 'workbench.editors.files.fileEditorInput'));
		await group0.openEditor(dirtyFile);
		await timeout(40);
		assert.strictEqual(revertCalled, false, 'Dirty editor must NEVER be reverted');
		assert.strictEqual(group0.editors.includes(dirtyFile), true, 'Dirty editor must NEVER be closed');
		assert.strictEqual(configValues.get('workbench.editor.showTabs'), 'multiple');
		await group0.closeEditor(dirtyFile);

		// 1b. DiffEditorInput with dirty original side and clean modified side (diff.isDirty() === false) must NEVER be closed.
		const dirtyOrig = store.add(new class extends TestEditorInput {
			override isDirty(): boolean { return true; }
		}(URI.parse('vscode-remote://ssh-remote+bupt208/home/djf/proj/orig.ts'), 'workbench.editors.files.fileEditorInput'));
		const cleanMod = store.add(new TestEditorInput(URI.parse('vscode-remote://ssh-remote+bupt208/home/djf/proj/mod.ts'), 'workbench.editors.files.fileEditorInput'));
		const dirtyOriginalDiff = store.add(inst.createInstance(DiffEditorInput, 'Dirty Original Diff', undefined, dirtyOrig, cleanMod, undefined));
		assert.strictEqual(dirtyOriginalDiff.isDirty(), false, 'DiffEditorInput.isDirty() only checks modified side');
		assert.strictEqual(dirtyOriginalDiff.original.isDirty(), true);
		await group0.openEditor(dirtyOriginalDiff);
		await timeout(40);
		assert.strictEqual(group0.editors.includes(dirtyOriginalDiff), true, 'Diff with dirty original side must NEVER be closed');
		assert.strictEqual(configValues.get('workbench.editor.showTabs'), 'multiple');
		await group0.closeEditor(dirtyOriginalDiff);

		// 2. Non-chat Kilo tool panel (DocumentsPanel) must NOT be treated as primary session even if it carries agentSessionResource.
		const kiloDocsOverlay = new class extends mock<IOverlayWebview>() {
			override readonly onMessage = Event.None;
			override readonly extension = { id: { value: 'kilocode.kilo-code' } } as never;
			override dispose(): void { }
		}();
		const kiloDocs = store.add(new WebviewInput(
			{ viewType: 'mainThreadWebview-kilo-code.new.DocumentsPanel', providedId: 'kilo-code.new.DocumentsPanel', name: 'Documents', iconPath: undefined },
			kiloDocsOverlay,
			{ onDidColorThemeChange: Event.None } as never,
		));
		kiloDocs.agentSessionResource = URI.parse('aexus-kilo:/stale-binding');
		await group0.openEditor(kiloDocs);
		await timeout(30);
		assert.strictEqual(guard.primaryEditor, kiloChat, 'Kilo DocumentsPanel must not replace primary chat session');
		assert.strictEqual(group0.editors.includes(kiloChat), true, 'Primary Kilo chat must never be closed by DocumentsPanel');
		assert.strictEqual(configValues.get('workbench.editor.showTabs'), 'multiple');
		await group0.closeEditor(kiloDocs);

		// 3. Multi-diff with 10 entries (>8): partial failure & mid-forward growth keep source open; full unchanged success closes source.
		const entries10 = Array.from({ length: 10 }, (_, i) => ({
			originalUri: URI.parse(`vscode-remote://ssh-remote+bupt208/home/djf/proj/a${i}.ts`),
			modifiedUri: URI.parse(`vscode-remote://ssh-remote+bupt208/home/djf/proj/b${i}.ts`),
		}));
		const makeMultiDiff = (list: typeof entries10) => store.add(new class extends TestEditorInput {
			readonly resources = { get: () => list };
		}(URI.parse('multi-diff:test'), 'workbench.input.multiDiffEditor'));

		posted.length = 0;
		allowOpen = false;
		const failedMultiDiff = makeMultiDiff(entries10);
		await group0.openEditor(failedMultiDiff);
		await timeout(50);
		assert.strictEqual(group0.editors.includes(failedMultiDiff), true, 'Failed multi-diff must stay open with native tabs');
		assert.strictEqual(configValues.get('workbench.editor.showTabs'), 'multiple');
		await group0.closeEditor(failedMultiDiff);

		// Mid-forward growth (10 -> 11 entries): must NOT close multi-diff before 11th entry is handled.
		const growingList = [...entries10];
		let grew = false;
		const growingMultiDiff = makeMultiDiff(growingList);
		posted.length = 0;
		allowOpen = true;
		const origPostOverride = (guard as unknown as { postToHostOverride: (p: Record<string, unknown>) => Promise<Record<string, unknown>> }).postToHostOverride;
		(guard as unknown as { postToHostOverride: (p: Record<string, unknown>) => Promise<Record<string, unknown>> }).postToHostOverride = async payload => {
			if (!grew && payload.kind === 'diff') {
				grew = true;
				growingList.push({
					originalUri: URI.parse('vscode-remote://ssh-remote+bupt208/home/djf/proj/a10.ts'),
					modifiedUri: URI.parse('vscode-remote://ssh-remote+bupt208/home/djf/proj/b10.ts'),
				});
			}
			return origPostOverride(payload);
		};
		await group0.openEditor(growingMultiDiff);
		await timeout(50);
		assert.strictEqual(group0.editors.includes(growingMultiDiff), true, 'Multi-diff that grew mid-forward must NOT be closed');
		await group0.closeEditor(growingMultiDiff);
		(guard as unknown as { postToHostOverride: (p: Record<string, unknown>) => Promise<Record<string, unknown>> }).postToHostOverride = origPostOverride;

		posted.length = 0;
		allowOpen = true;
		const okMultiDiff = makeMultiDiff(entries10);
		await group0.openEditor(okMultiDiff);
		await timeout(50);
		assert.strictEqual(posted.filter(p => p.kind === 'diff').length, 10, 'All 10 multi-diff entries must be forwarded without 8-entry truncation');
		assert.strictEqual(group0.editors.includes(okMultiDiff), false, 'Multi-diff closes once all entries opened and unchanged');
		assert.strictEqual(group0.activeEditor, kiloChat);
	});
});
