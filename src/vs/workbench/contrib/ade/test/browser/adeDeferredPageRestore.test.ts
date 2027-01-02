/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { timeout } from '../../../../../base/common/async.js';
import { Event } from '../../../../../base/common/event.js';
import { DisposableStore } from '../../../../../base/common/lifecycle.js';
import { URI } from '../../../../../base/common/uri.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { CommandsRegistry } from '../../../../../platform/commands/common/commands.js';
import { SyncDescriptor } from '../../../../../platform/instantiation/common/descriptors.js';
import { IInstantiationService } from '../../../../../platform/instantiation/common/instantiation.js';
import { Registry } from '../../../../../platform/registry/common/platform.js';
import { IStorageService, StorageScope, StorageTarget } from '../../../../../platform/storage/common/storage.js';
import { EditorExtensions, IEditorFactoryRegistry, IEditorSerializer } from '../../../../common/editor.js';
import { EditorInput } from '../../../../common/editor/editorInput.js';
import { EditorPart } from '../../../../browser/parts/editor/editorPart.js';
import { GroupDirection, IEditorGroupsService } from '../../../../services/editor/common/editorGroupsService.js';
import { IViewsService } from '../../../../services/views/common/viewsService.js';
import { createEditorPart, createEditorParts, registerTestEditor, TestEditorInput, workbenchInstantiationService } from '../../../../test/browser/workbenchTestServices.js';
import { IChatService } from '../../../chat/common/chatService/chatService.js';
import { IChatSessionsService } from '../../../chat/common/chatSessionsService.js';
import { AdePageTab } from '../../browser/adePageTab.js';
import { AdePages } from '../../browser/adePages.js';
import { IAdeSessionsService } from '../../browser/adeSessionsService.js';

const TRACKING_EDITOR_ID = 'workbench.input.adeDeferredRestoreTest';
const ADE_MAIN_PAGES_STORAGE_KEY = 'aexus.mainPages.v1';

class TrackingDeferredEditorInput extends TestEditorInput {
	static hydrated: string[] = [];
	static created: TrackingDeferredEditorInput[] = [];

	constructor(resource: URI) {
		super(resource, TRACKING_EDITOR_ID);
		TrackingDeferredEditorInput.created.push(this);
	}

	override async resolve(): Promise<null> {
		TrackingDeferredEditorInput.hydrated.push(this.resource.toString());
		return null;
	}
}

class TrackingDeferredEditorInputSerializer implements IEditorSerializer {
	canSerialize(editorInput: EditorInput): boolean {
		return editorInput instanceof TrackingDeferredEditorInput;
	}

	serialize(editorInput: EditorInput): string {
		return JSON.stringify({ resource: (editorInput as TrackingDeferredEditorInput).resource.toString() });
	}

	deserialize(_instantiationService: IInstantiationService, serialized: string): EditorInput {
		const { resource } = JSON.parse(serialized) as { resource: string };
		return new TrackingDeferredEditorInput(URI.parse(resource));
	}
}

suite('AdeDeferredPageRestore', () => {
	const suiteStore = ensureNoDisposablesAreLeakedInTestSuite();

	function registerTrackingEditor(store: DisposableStore, inst: ReturnType<typeof workbenchInstantiationService>): void {
		const factoryRegistry = Registry.as<IEditorFactoryRegistry>(EditorExtensions.EditorFactory) as IEditorFactoryRegistry & { instantiationService?: IInstantiationService };
		const prevInstantiationService = factoryRegistry.instantiationService;
		store.add(registerTestEditor(TRACKING_EDITOR_ID, [
			new SyncDescriptor(TrackingDeferredEditorInput),
			new SyncDescriptor(AdePageTab),
		]));
		store.add(factoryRegistry.registerEditorSerializer(
			TRACKING_EDITOR_ID,
			TrackingDeferredEditorInputSerializer,
		));
		inst.invokeFunction(accessor => factoryRegistry.start(accessor));
		store.add({
			dispose: () => {
				factoryRegistry.instantiationService = prevInstantiationService;
			},
		});
	}

	function stubAdeServices(inst: ReturnType<typeof workbenchInstantiationService>): void {
		inst.stub(IAdeSessionsService, {
			onDidChangeEngines: Event.None,
			getEngineName: () => 'Agent',
			getIcon: () => undefined,
			catalog: async () => [],
		});
		inst.stub(IViewsService, {});
		inst.stub(IChatService, {});
		inst.stub(IChatSessionsService, {
			getChatSessionContribution: () => undefined,
			getAllChatSessionContributions: () => [],
		});
	}

	function trackDisposables(store: DisposableStore): void {
		for (const input of TrackingDeferredEditorInput.created) {
			store.add(input);
		}
		TrackingDeferredEditorInput.created = [];
	}

	test('7-Page boot pre-hides inactive Pages with 0 hidden hydrations, keeps active multi-split visible, and materializes on first Page switch', async () => {
		const store = suiteStore.add(new DisposableStore());
		const session1Store = store.add(new DisposableStore());
		TrackingDeferredEditorInput.hydrated = [];
		TrackingDeferredEditorInput.created = [];

		// --- Session 1: build a 7-Page layout where Page 1 has 2 visible splits and Pages 2..7 each have 2 tabs (including sticky) ---
		const inst1 = workbenchInstantiationService(undefined, session1Store);
		registerTrackingEditor(store, inst1);
		stubAdeServices(inst1);
		const part1 = await createEditorPart(inst1, session1Store);
		inst1.stub(IEditorGroupsService, part1);
		const adePages1 = session1Store.add(inst1.createInstance(AdePages));
		await part1.whenRestored;
		await adePages1.waitForRestoredForTest();
		const run1 = (verb: string, ...args: string[]) =>
			inst1.invokeFunction(CommandsRegistry.getCommand('aexus.pages')!.handler, verb, args[0], args[1], undefined, args);

		const page1Left = part1.activeGroup;
		await page1Left.openEditor(new TrackingDeferredEditorInput(URI.parse('test-deferred:/page1/split1-bg')), { pinned: true });
		await page1Left.openEditor(new TrackingDeferredEditorInput(URI.parse('test-deferred:/page1/split1-active')), { pinned: true });
		const page1Right = part1.addGroup(page1Left, GroupDirection.RIGHT);
		await page1Right.openEditor(new TrackingDeferredEditorInput(URI.parse('test-deferred:/page1/split2-active')), { pinned: true });

		for (let p = 2; p <= 7; p++) {
			await run1('new', `Page${p}`, '--background');
			const g = part1.groups.at(-1)!;
			await g.openEditor(new TrackingDeferredEditorInput(URI.parse(`test-deferred:/page${p}/sticky`)), { pinned: true, sticky: true, preserveFocus: true });
			await g.openEditor(new TrackingDeferredEditorInput(URI.parse(`test-deferred:/page${p}/active`)), { pinned: true, preserveFocus: true });
		}

		// Ensure Page 1 left split is the active group before saving state and shutting down Session 1.
		// Dispose AdePages before EditorPart so EditorPart.disposeGroups() doesn't wipe saved aexus.mainPages.v1.
		part1.activateGroup(page1Left, true);
		part1.testSaveState();
		const sharedStorage = inst1.get(IStorageService);
		trackDisposables(session1Store);
		adePages1.dispose();
		session1Store.dispose();

		// --- Session 2: cold boot restore from persisted storage ---
		TrackingDeferredEditorInput.hydrated = [];
		const inst2 = workbenchInstantiationService(undefined, store);
		inst2.stub(IStorageService, sharedStorage);
		stubAdeServices(inst2);
		const part2 = await createEditorPart(inst2, store);
		store.add({ dispose: () => part2.clearState() });
		inst2.stub(IEditorGroupsService, part2);
		const adePages2 = store.add(inst2.createInstance(AdePages));
		await part2.whenRestored;
		await adePages2.waitForRestoredForTest();
		trackDisposables(store);

		assert.strictEqual(part2.groups.length, 8, 'all 8 groups (2 splits on Page 1 + 6 hidden Pages) must be restored');
		const visibleGroups = part2.groups.filter(g => !g.pageHidden);
		const hiddenGroups = part2.groups.filter(g => g.pageHidden);
		assert.strictEqual(visibleGroups.length, 2, 'both splits on active Page 1 must remain visible');
		assert.strictEqual(hiddenGroups.length, 6, 'Pages 2..7 must be pre-hidden at boot');

		// ONLY the 2 active editors of Page 1 may be hydrated during boot.
		assert.deepStrictEqual(
			[...TrackingDeferredEditorInput.hydrated].sort(),
			['test-deferred:/page1/split1-active', 'test-deferred:/page1/split2-active'],
			'hidden Pages must have ZERO pane hydrations on boot',
		);

		// Hidden groups must preserve tab-strip metadata (order, sticky, activeEditor) while having no mounted editorPane.
		for (const hg of hiddenGroups) {
			assert.strictEqual(hg.activeEditorPane, undefined, 'pre-hidden group must not mount an editor pane at boot');
			assert.strictEqual(hg.editors.length, 2, 'pre-hidden group must keep all restored EditorInputs');
			assert.strictEqual(hg.isSticky(hg.editors[0]), true, 'pre-hidden group must preserve sticky tab metadata');
		}

		// Re-serializing before ever visiting Page 7 must preserve Page 7's tabs intact.
		const savedMidway = part2.toJSON();
		assert.ok(savedMidway);

		// Switch to Page4 -> Page4 materializes ONLY its active editor on demand; Pages 2,3,5,6,7 stay unhydrated!
		const run2 = (verb: string, ...args: string[]) =>
			inst2.invokeFunction(CommandsRegistry.getCommand('aexus.pages')!.handler, verb, args[0], args[1], undefined, args);
		await run2('switch', 'Page4');
		await timeout(30);

		const page4Group = part2.activeGroup;
		assert.strictEqual(page4Group.pageHidden, false, 'Page4 must become visible after switch');
		assert.ok(page4Group.activeEditorPane, 'Page4 must materialize its active editor pane on first reveal');
		assert.deepStrictEqual(
			[...TrackingDeferredEditorInput.hydrated].sort(),
			[
				'test-deferred:/page1/split1-active',
				'test-deferred:/page1/split2-active',
				'test-deferred:/page4/active',
			],
			'switching to Page4 must hydrate ONLY Page4 active tab without touching other unvisited Pages',
		);
	});

	test('moving/closing active or inactive editors on a pre-hidden Page before first visit stays deferred and materializes cleanly on reveal', async () => {
		const store = suiteStore.add(new DisposableStore());
		const session1Store = store.add(new DisposableStore());
		TrackingDeferredEditorInput.hydrated = [];
		TrackingDeferredEditorInput.created = [];

		// Build 3 Pages: Page1 (active), Page2 (3 tabs), Page3 (1 tab only).
		const inst1 = workbenchInstantiationService(undefined, session1Store);
		registerTrackingEditor(store, inst1);
		stubAdeServices(inst1);
		const part1 = await createEditorPart(inst1, session1Store);
		inst1.stub(IEditorGroupsService, part1);
		const adePages1 = session1Store.add(inst1.createInstance(AdePages));
		await part1.whenRestored;
		await adePages1.waitForRestoredForTest();
		const run1 = (verb: string, ...args: string[]) =>
			inst1.invokeFunction(CommandsRegistry.getCommand('aexus.pages')!.handler, verb, args[0], args[1], undefined, args);

		const p1 = part1.activeGroup;
		await p1.openEditor(new TrackingDeferredEditorInput(URI.parse('test-deferred:/move/p1-active')), { pinned: true });

		await run1('new', 'Page2', '--background');
		const p2 = part1.groups.at(-1)!;
		await p2.openEditor(new TrackingDeferredEditorInput(URI.parse('test-deferred:/move/p2-second')), { pinned: true, preserveFocus: true });
		await p2.openEditor(new TrackingDeferredEditorInput(URI.parse('test-deferred:/move/p2-inactive')), { pinned: true, preserveFocus: true });
		await p2.openEditor(new TrackingDeferredEditorInput(URI.parse('test-deferred:/move/p2-active')), { pinned: true, preserveFocus: true });

		await run1('new', 'Page3', '--background');
		const p3 = part1.groups.at(-1)!;
		await p3.openEditor(new TrackingDeferredEditorInput(URI.parse('test-deferred:/move/p3-only')), { pinned: true, preserveFocus: true });

		part1.activateGroup(p1, true);
		part1.testSaveState();
		const sharedStorage = inst1.get(IStorageService);
		trackDisposables(session1Store);
		adePages1.dispose();
		session1Store.dispose();

		// Cold boot restore
		TrackingDeferredEditorInput.hydrated = [];
		const inst2 = workbenchInstantiationService(undefined, store);
		inst2.stub(IStorageService, sharedStorage);
		stubAdeServices(inst2);
		const part2 = await createEditorPart(inst2, store);
		store.add({ dispose: () => part2.clearState() });
		inst2.stub(IEditorGroupsService, part2);
		const adePages2 = store.add(inst2.createInstance(AdePages));
		await part2.whenRestored;
		await adePages2.waitForRestoredForTest();
		trackDisposables(store);

		const restoredP1 = part2.activeGroup;
		const restoredP2 = part2.groups.find(g => g.editors.some(e => e.resource?.toString() === 'test-deferred:/move/p2-active'))!;
		const restoredP3 = part2.groups.find(g => g.editors.some(e => e.resource?.toString() === 'test-deferred:/move/p3-only'))!;
		assert.strictEqual(restoredP2.pageHidden, true);
		assert.strictEqual(restoredP3.pageHidden, true);
		assert.deepStrictEqual(TrackingDeferredEditorInput.hydrated, ['test-deferred:/move/p1-active']);

		// 1. Close an INACTIVE tab on pre-hidden Page2 -> must keep Page2 deferred (not clear deferred restore flag).
		const p2Inactive = restoredP2.editors.find(e => e.resource?.toString() === 'test-deferred:/move/p2-inactive')!;
		await restoredP2.closeEditor(p2Inactive, { preserveFocus: true });
		assert.strictEqual(restoredP2.activeEditorPane, undefined);

		// 2. Move the ACTIVE tab out of pre-hidden Page2 into visible Page1 -> replacement active tab `p2-second` must NOT hydrate while Page2 is hidden!
		const p2Active = restoredP2.editors.find(e => e.resource?.toString() === 'test-deferred:/move/p2-active')!;
		restoredP2.moveEditor(p2Active, restoredP1, { pinned: true });
		await timeout(20);
		assert.strictEqual(restoredP2.activeEditorPane, undefined, 'replacement active editor on still-hidden Page2 must stay unhydrated');
		assert.strictEqual(TrackingDeferredEditorInput.hydrated.includes('test-deferred:/move/p2-second'), false);

		// 3. Move the ONLY tab out of pre-hidden Page3 into visible Page1 before visiting Page3.
		const p3Only = restoredP3.editors[0];
		restoredP3.moveEditor(p3Only, restoredP1, { pinned: true });
		await timeout(20);

		const run2 = (verb: string, ...args: string[]) =>
			inst2.invokeFunction(CommandsRegistry.getCommand('aexus.pages')!.handler, verb, args[0], args[1], undefined, args);

		// Revealing Page2 now materializes `p2-second` cleanly!
		await run2('switch', 'Page2');
		await timeout(30);
		assert.strictEqual(restoredP2.pageHidden, false);
		assert.ok(restoredP2.activeEditorPane, 'Page2 must materialize replacement active tab on first reveal');
		assert.strictEqual(TrackingDeferredEditorInput.hydrated.includes('test-deferred:/move/p2-second'), true);

		// Revealing now-empty Page3 handles empty deferred group gracefully without errors.
		await run2('switch', 'Page3');
		await timeout(30);
		assert.strictEqual(restoredP3.pageHidden, false);
		assert.strictEqual(restoredP3.activeEditor, null);
		assert.strictEqual(restoredP3.activeEditorPane, undefined);
	});

	test('fails open for single-page, corrupt storage, unmatched activeGroup, applyState, and non-Main EditorPart', async () => {
		const store = suiteStore.add(new DisposableStore());
		const session1Store = store.add(new DisposableStore());
		TrackingDeferredEditorInput.hydrated = [];
		TrackingDeferredEditorInput.created = [];

		// Create a 2-group saved layout.
		const inst1 = workbenchInstantiationService(undefined, session1Store);
		registerTrackingEditor(store, inst1);
		stubAdeServices(inst1);
		const part1 = await createEditorPart(inst1, session1Store);
		const g1 = part1.activeGroup;
		await g1.openEditor(new TrackingDeferredEditorInput(URI.parse('test-deferred:/failopen/g1')), { pinned: true });
		const g2 = part1.addGroup(g1, GroupDirection.RIGHT);
		await g2.openEditor(new TrackingDeferredEditorInput(URI.parse('test-deferred:/failopen/g2')), { pinned: true });
		part1.activateGroup(g1, true);
		part1.testSaveState();
		const baseStorage = inst1.get(IStorageService);
		const serializedState = part1.createState();
		trackDisposables(session1Store);
		session1Store.dispose();

		// Helper to boot a fresh MainEditorPart against `baseStorage` after setting `aexus.mainPages.v1`.
		const bootAndCheckAllVisible = async (label: string, pagesValue: unknown) => {
			if (pagesValue === undefined) {
				baseStorage.remove(ADE_MAIN_PAGES_STORAGE_KEY, StorageScope.WORKSPACE);
			} else {
				baseStorage.store(ADE_MAIN_PAGES_STORAGE_KEY, pagesValue as string | object, StorageScope.WORKSPACE, StorageTarget.MACHINE);
			}
			TrackingDeferredEditorInput.hydrated = [];
			const inst = workbenchInstantiationService(undefined, store);
			inst.stub(IStorageService, baseStorage);
			const part = await createEditorPart(inst, store);
			await part.whenRestored;
			trackDisposables(store);
			assert.strictEqual(part.groups.length, 2, `[${label}] expected 2 groups`);
			assert.strictEqual(part.groups.every(g => !g.pageHidden), true, `[${label}] must fail open with all groups visible`);
			assert.deepStrictEqual(
				[...TrackingDeferredEditorInput.hydrated].sort(),
				['test-deferred:/failopen/g1', 'test-deferred:/failopen/g2'],
				`[${label}] must eagerly hydrate all groups on fail-open`,
			);
			return part;
		};

		// 1. Missing aexus.mainPages.v1 (plain workspace / no Pages)
		await bootAndCheckAllVisible('missing-pages', undefined);

		// 2. Single saved page
		await bootAndCheckAllVisible('single-page', [{ name: 'Main', groups: [g1.id, g2.id], active: g1.id }]);

		// 3. Corrupt storage schema (non-array / bad group IDs)
		await bootAndCheckAllVisible('corrupt-object', { bad: true });
		await bootAndCheckAllVisible('corrupt-group-id', [
			{ name: 'P1', groups: [g1.id], active: g1.id },
			{ name: 'P2', groups: ['not-a-number'], active: 0 },
		]);

		// 4. Unmatched activeGroupId (saved pages do not include activeGroup g1.id)
		await bootAndCheckAllVisible('unmatched-active', [
			{ name: 'P2', groups: [g2.id], active: g2.id },
			{ name: 'Ghost', groups: [999], active: 999 },
		]);

		// 5. Valid 2-Page storage, but calling applyState() (working-set switch) must NEVER pre-hide!
		baseStorage.store(ADE_MAIN_PAGES_STORAGE_KEY, [
			{ name: 'P1', groups: [g1.id], active: g1.id },
			{ name: 'P2', groups: [g2.id], active: g2.id },
		], StorageScope.WORKSPACE, StorageTarget.MACHINE);
		TrackingDeferredEditorInput.hydrated = [];
		const instApply = workbenchInstantiationService(undefined, store);
		instApply.stub(IStorageService, baseStorage);
		const partApply = await createEditorPart(instApply, store);
		store.add({ dispose: () => partApply.clearState() });
		await partApply.whenRestored;
		trackDisposables(store);
		// Initial boot DID pre-hide g2:
		assert.strictEqual(partApply.groups.filter(g => g.pageHidden).length, 1, 'initial boot with valid 2 pages must pre-hide P2');

		// Now applyState() (working set switch) must NOT pre-hide!
		TrackingDeferredEditorInput.hydrated = [];
		await partApply.applyState(serializedState);
		await timeout(20);
		trackDisposables(store);
		assert.strictEqual(partApply.groups.every(g => !g.pageHidden), true, 'applyState / working-set restore must NEVER pre-hide groups');
		assert.deepStrictEqual(
			[...TrackingDeferredEditorInput.hydrated].sort(),
			['test-deferred:/failopen/g1', 'test-deferred:/failopen/g2'],
			'applyState must restore all groups normally',
		);

		// 6. Non-Main EditorPart (e.g. AuxiliaryEditorPartImpl subclassing EditorPart) must NEVER pre-hide!
		const instAux = workbenchInstantiationService(undefined, store);
		instAux.stub(IStorageService, baseStorage);
		const parts = await createEditorParts(instAux, store);
		const auxPart = store.add(instAux.createInstance(EditorPart, parts, 'workbench.parts.editor', 'Auxiliary', 2));
		// Base EditorPart.getInitialHiddenGroupIds returns undefined even when workspace has aexus.mainPages.v1.
		const auxHidden = (auxPart as unknown as {
			getInitialHiddenGroupIds(activeGroupId: number, serializedGroupIds: ReadonlySet<number>): ReadonlySet<number> | undefined;
		}).getInitialHiddenGroupIds(g1.id, new Set([g1.id, g2.id]));
		assert.strictEqual(auxHidden, undefined, 'non-Main EditorPart (auxiliary window) must never pre-hide groups');
		trackDisposables(store);
	});
});
