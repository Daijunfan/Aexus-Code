/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { Emitter } from '../../../../../base/common/event.js';
import { DisposableStore } from '../../../../../base/common/lifecycle.js';
import { URI } from '../../../../../base/common/uri.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { IClipboardService } from '../../../../../platform/clipboard/common/clipboardService.js';
import { IInstantiationService } from '../../../../../platform/instantiation/common/instantiation.js';
import { TestInstantiationService } from '../../../../../platform/instantiation/test/common/instantiationServiceMock.js';
import { INotificationService } from '../../../../../platform/notification/common/notification.js';
import { IEditorWorkingSet } from '../../../../services/editor/common/editorGroupsService.js';
import { IEditorService } from '../../../../services/editor/common/editorService.js';
import { IWorkbenchLayoutService, Parts } from '../../../../services/layout/browser/layoutService.js';
import { IChatWidget, IChatWidgetService } from '../../../chat/browser/chat.js';
import { cleanupStaleWorkingSets, ensureComfortableIdeAuxiliaryBarWidth } from '../../../workbenchMode/browser/workbenchMode.contribution.js';
import {
	applyCustomSessionTitles,
	applyEnginePillOrder,
	applySessionCardOrder,
	buildGroupedIdeSessionRows,
	computePillDragLayout,
	computeVerticalCardDragLayout,
	IDE_CUSTOM_SESSION_TITLES_STORAGE_KEY,
	IDE_ENGINE_FILTER_ALL_ID,
	IDE_ENGINE_ORDER_STORAGE_KEY,
	IDE_SESSION_ORDER_STORAGE_KEY,
	IIdeNativeSessionItem,
	IPillDragMetrics,
	IVerticalCardDragMetrics,
	parseCustomSessionTitles,
	parseEngineOrderStorage,
	reorderEnginePillIds,
	reorderSessionCardIds,
	resolveEngineOrderForProject,
	serializeCustomSessionTitles,
	serializeEngineOrderStorage,
	setCustomSessionTitle,
	updateEngineOrderForProject,
} from '../../../workbenchMode/browser/ideSessionsView.js';
import { AdeContextDropService } from '../../browser/adeContextDropService.js';
import { AdeSessionEditor, AdeSessionEditorInput } from '../../browser/adeSessionEditor.js';
import { IAdeAgent, IAdeEditorService, IAdeProjectsService } from '../../common/ade.js';

suite('P0-B Workbench Shell, Header Leak Fix, WorkingSet Cleanup & Context Drop', () => {
	const disposables = new DisposableStore();
	teardown(() => disposables.clear());
	ensureNoDisposablesAreLeakedInTestSuite();

	test('cleanupStaleWorkingSets removes stale duplicates while keeping the latest ID', () => {
		const sets: IEditorWorkingSet[] = [
			{ id: 'ws-old-1', name: '__aexus.mode.ade' },
			{ id: 'ws-old-2', name: '__aexus.mode.ade' },
			{ id: 'ws-new', name: '__aexus.mode.ade' },
			{ id: 'ws-ide', name: '__aexus.mode.ide' },
		];
		const deleted: string[] = [];
		const removed = cleanupStaleWorkingSets(
			{
				getWorkingSets: () => [...sets],
				deleteWorkingSet: ws => deleted.push(ws.id),
			},
			'__aexus.mode.ade',
			'ws-new',
		);

		assert.strictEqual(removed, 2);
		assert.deepStrictEqual(deleted, ['ws-old-1', 'ws-old-2']);
	});

	test('AdeSessionEditor renderLineageHeader clears headerDisposables on repeated updates (no listener leak)', () => {
		const onDidChange = disposables.add(new Emitter<'order' | 'selection' | void>());
		const projectUri = URI.file('/tmp/demo-project');
		const supervisor: IAdeAgent = {
			id: 'boss',
			projectId: 'p1',
			projectUri,
			label: 'Lead Architect',
			level: 1,
			isTopRole: true,
			roleSummary: 'Lead',
			host: 'local',
			engine: 'claude',
			model: 'sonnet',
			effort: 'medium',
			sessionPhase: 'started',
			sessionStarted: true,
			status: 'idle',
			session: { engineId: 'claude', resource: URI.parse('aexus-claude://p1/boss') },
		};
		const worker: IAdeAgent = {
			...supervisor,
			id: 'dev',
			parentId: 'boss',
			label: 'Backend Dev',
			level: 2,
			isTopRole: false,
			session: { engineId: 'claude', resource: URI.parse('aexus-claude://p1/dev') },
		};

		const focusCalls: Array<{ projectId: string; focusNodeId?: string }> = [];
		const projectsStub = {
			agents: [supervisor, worker],
			onDidChange: onDidChange.event,
			getAgent: (id: string) => (id === 'boss' ? supervisor : id === 'dev' ? worker : undefined),
			getProjectPage: () => ({ projectId: 'p1', folderId: 'f1', folderUri: projectUri, name: 'Demo', sortOrder: 0, createdAt: 0, updatedAt: 0 }),
			getProjectName: () => 'Demo',
		} as unknown as IAdeProjectsService;

		const adeEditorsStub = {
			openProjectPage: async (projectId: string, opts?: { focusNodeId?: string }) => {
				focusCalls.push({ projectId, focusNodeId: opts?.focusNodeId });
			},
			openAgent: async () => undefined,
		} as unknown as IAdeEditorService;

		const instantiationService = disposables.add(new TestInstantiationService());
		instantiationService.stub(IAdeProjectsService, projectsStub);
		instantiationService.stub(IAdeEditorService, adeEditorsStub);

		const parent = document.createElement('div');
		const editor = disposables.add(new AdeSessionEditor(
			{} as never,
			{} as never,
			{ getColorTheme: () => ({}), onDidColorThemeChange: () => ({ dispose() { } }) } as never,
			{ onWillSaveState: () => ({ dispose() { } }), get: () => undefined, store: () => undefined } as never,
			projectsStub,
			instantiationService as unknown as IInstantiationService,
		));
		(editor as unknown as { createEditor(p: HTMLElement): void }).createEditor(parent);

		const input = disposables.add(new AdeSessionEditorInput('dev', 'p1', projectsStub));
		(editor as unknown as { renderSessionInput(i: AdeSessionEditorInput): void }).renderSessionInput(input);

		// Trigger multiple project change re-renders
		onDidChange.fire();
		onDidChange.fire();
		onDidChange.fire();

		const ancestorBtn = parent.querySelector<HTMLButtonElement>('button.ade-session-crumb.ancestor');
		assert.ok(ancestorBtn, 'Expected clickable ancestor breadcrumb button');
		ancestorBtn.click();
		assert.strictEqual(focusCalls.length, 1, 'Ancestor click must fire exactly once without leaked listeners');
		assert.deepStrictEqual(focusCalls[0], { projectId: 'p1', focusNodeId: 'boss' });

		const quickBtns = parent.querySelectorAll('button.ade-session-quick-btn');
		assert.strictEqual(quickBtns.length, 4, 'Expected 4 quick action buttons in session header');
	});

	test('AdeContextDropService attaches to visible native IChatWidget and falls back to clipboard when none visible', async () => {
		const attached: unknown[] = [];
		const clipboardWrites: string[] = [];
		const statusNotifications: string[] = [];

		const visibleDom = document.createElement('div');
		document.body.appendChild(visibleDom);
		disposables.add({ dispose: () => visibleDom.remove() });

		let widgetVisible = true;
		const fakeWidget = {
			domNode: visibleDom,
			attachmentModel: {
				addContext: (entry: unknown) => attached.push(entry),
			},
		} as unknown as IChatWidget;

		const instantiationService = disposables.add(new TestInstantiationService());
		instantiationService.stub(IChatWidgetService, {
			get lastFocusedWidget() { return widgetVisible ? fakeWidget : undefined; },
			getAllWidgets: () => widgetVisible ? [fakeWidget] : [],
		} as unknown as IChatWidgetService);
		instantiationService.stub(IEditorService, { activeEditor: undefined } as unknown as IEditorService);
		instantiationService.stub(IClipboardService, {
			writeText: async (text: string) => { clipboardWrites.push(text); },
		} as unknown as IClipboardService);
		instantiationService.stub(INotificationService, {
			status: (msg: string) => {
				statusNotifications.push(msg);
				return { close() { } };
			},
		} as unknown as INotificationService);

		const service = disposables.add(new AdeContextDropService(instantiationService as unknown as IInstantiationService));

		// 1. Visible native chat widget receives attachment chip (no clipboard write)
		const res1 = await service.deliverContext({
			kind: 'snippet',
			title: 'Error stack',
			markdown: '```\nTypeError\n```',
		});
		assert.strictEqual(res1.target, 'nativeChat');
		assert.strictEqual(attached.length, 1);
		assert.strictEqual(clipboardWrites.length, 0);

		// 2. No visible native chat widget -> copies Markdown to clipboard + status toast (never pops sidebar)
		widgetVisible = false;
		const res2 = await service.deliverContext({
			kind: 'terminal',
			title: 'Build log',
			markdown: 'Build failed at line 42',
		});
		assert.strictEqual(res2.target, 'clipboard');
		assert.deepStrictEqual(clipboardWrites, ['Build failed at line 42']);
		assert.strictEqual(statusNotifications.length, 2);
	});

	test('buildGroupedIdeSessionRows groups pinned sessions first and then by time bucket', () => {
		const now = 1_700_000_000_000;
		const makeItem = (id: string, updated: number): IIdeNativeSessionItem => ({
			engineId: 'claude',
			engineName: 'Claude',
			resource: URI.parse(`aexus-claude://local/${id}`),
			projectUri: URI.file('/tmp/proj'),
			label: id,
			updated,
		});
		const items = [
			makeItem('today-1', now - 60_000),
			makeItem('pinned-old', now - 20 * 86_400_000),
			makeItem('week-1', now - 3 * 86_400_000),
			makeItem('older-1', now - 14 * 86_400_000),
		];
		const rows = buildGroupedIdeSessionRows(items, new Set([items[1].resource.toString()]), now);
		const groupKeys = rows.filter(r => r.kind === 'group').map(r => r.key);
		assert.deepStrictEqual(groupKeys, ['pinned', 'today', 'week', 'older']);
	});

	test('ensureComfortableIdeAuxiliaryBarWidth expands cramped width to 420px, clamps to 45% on narrow windows, and preserves wider widths', () => {
		const resizes: Array<{ part: Parts; dx: number; dy: number }> = [];
		const makeLayout = (width: number, windowWidth: number, visible = true) => ({
			mainContainerDimension: { width: windowWidth, height: 900 },
			isVisible: (part: Parts) => (part === Parts.AUXILIARYBAR_PART ? visible : true),
			getSize: () => ({ width, height: 900 }),
			resizePart: (part: Parts, dx: number, dy: number) => resizes.push({ part, dx, dy }),
		}) as unknown as IWorkbenchLayoutService;

		assert.strictEqual(ensureComfortableIdeAuxiliaryBarWidth(makeLayout(300, 1440)), true);
		assert.deepStrictEqual(resizes.pop(), { part: Parts.AUXILIARYBAR_PART, dx: 120, dy: 0 });

		assert.strictEqual(ensureComfortableIdeAuxiliaryBarWidth(makeLayout(300, 800)), true);
		assert.deepStrictEqual(resizes.pop(), { part: Parts.AUXILIARYBAR_PART, dx: 60, dy: 0 });

		assert.strictEqual(ensureComfortableIdeAuxiliaryBarWidth(makeLayout(520, 1440)), false);
		assert.strictEqual(resizes.length, 0);

		assert.strictEqual(ensureComfortableIdeAuxiliaryBarWidth(makeLayout(300, 1440, false)), false);
		assert.strictEqual(resizes.length, 0);
	});

	test('applyEnginePillOrder respects saved order, ignores stale/duplicate IDs, and appends newly discovered engines', () => {
		const engines = [
			{ id: 'codex', name: 'Codex' },
			{ id: 'claude', name: 'Claude Code' },
			{ id: 'opencode', name: 'OpenCode' },
			{ id: 'gemini', name: 'Gemini' },
		];

		// Empty saved order preserves original order without mutating input
		const unchanged = applyEnginePillOrder(engines, []);
		assert.deepStrictEqual(unchanged.map(e => e.id), ['codex', 'claude', 'opencode', 'gemini']);
		assert.notStrictEqual(unchanged, engines);

		// Partial saved order with stale & duplicate IDs moves saved ones first and appends remaining in discovery order
		const ordered = applyEnginePillOrder(engines, ['gemini', 'nonexistent', 'claude', 'gemini']);
		assert.deepStrictEqual(ordered.map(e => e.id), ['gemini', 'claude', 'codex', 'opencode']);
		assert.deepStrictEqual(engines.map(e => e.id), ['codex', 'claude', 'opencode', 'gemini']);
	});

	test('reorderEnginePillIds moves dragged pill before or after target pill deterministically', () => {
		const base = ['codex', 'claude', 'opencode', 'gemini'];

		// Drag first before third
		assert.deepStrictEqual(
			reorderEnginePillIds(base, 'codex', 'opencode', false),
			['claude', 'codex', 'opencode', 'gemini'],
		);

		// Drag first after third
		assert.deepStrictEqual(
			reorderEnginePillIds(base, 'codex', 'opencode', true),
			['claude', 'opencode', 'codex', 'gemini'],
		);

		// Drag last before second
		assert.deepStrictEqual(
			reorderEnginePillIds(base, 'gemini', 'claude', false),
			['codex', 'gemini', 'claude', 'opencode'],
		);

		// Drag last after second
		assert.deepStrictEqual(
			reorderEnginePillIds(base, 'gemini', 'claude', true),
			['codex', 'claude', 'gemini', 'opencode'],
		);

		// Drag last before first
		assert.deepStrictEqual(
			reorderEnginePillIds(base, 'gemini', 'codex', false),
			['gemini', 'codex', 'claude', 'opencode'],
		);

		// No-ops on self-drop or unknown IDs, returning a fresh copy
		assert.deepStrictEqual(reorderEnginePillIds(base, 'claude', 'claude', false), base);
		assert.deepStrictEqual(reorderEnginePillIds(base, 'missing', 'claude', true), base);
		assert.deepStrictEqual(reorderEnginePillIds(base, 'claude', 'missing', false), base);
		assert.deepStrictEqual(base, ['codex', 'claude', 'opencode', 'gemini']);
	});

	test('computePillDragLayout computes exact target index, sibling parting shifts, and settle offset for variable-width pills', () => {
		const gap = 4;
		// Variable-width pills: codex(60), claude(80), opencode(70), gemini(50)
		// Layout: [0..60] (c=30), [64..144] (c=104), [148..218] (c=183), [222..272] (c=247)
		const pills: IPillDragMetrics[] = [
			{ id: 'codex', left: 0, width: 60, centerX: 30 },
			{ id: 'claude', left: 64, width: 80, centerX: 104 },
			{ id: 'opencode', left: 148, width: 70, centerX: 183 },
			{ id: 'gemini', left: 222, width: 50, centerX: 247 },
		];

		// 1. No-op near center (does not cross any sibling midpoint)
		assert.deepStrictEqual(
			computePillDragLayout(pills, 1, 104, gap),
			{ toIndex: 1, shifts: [0, 0, 0, 0], targetOffsetX: 0 },
		);
		assert.deepStrictEqual(
			computePillDragLayout(pills, 1, 160, gap),
			{ toIndex: 1, shifts: [0, 0, 0, 0], targetOffsetX: 0 },
		);

		// 2. Drag right across one sibling (codex over claude -> toIndex=1, claude shifts left by -(60+4)=-64)
		assert.deepStrictEqual(
			computePillDragLayout(pills, 0, 105, gap),
			{ toIndex: 1, shifts: [0, -64, 0, 0], targetOffsetX: 84 },
		);

		// 3. Drag right across all siblings (codex past gemini -> toIndex=3, siblings 1..3 shift by -64)
		assert.deepStrictEqual(
			computePillDragLayout(pills, 0, 260, gap),
			{ toIndex: 3, shifts: [0, -64, -64, -64], targetOffsetX: 212 },
		);

		// 4. Drag left across one sibling (gemini over opencode -> toIndex=2, opencode shifts right by +(50+4)=+54)
		assert.deepStrictEqual(
			computePillDragLayout(pills, 3, 180, gap),
			{ toIndex: 2, shifts: [0, 0, 54, 0], targetOffsetX: -74 },
		);

		// 5. Drag left across all siblings (gemini before codex -> toIndex=0, siblings 0..2 shift by +54)
		assert.deepStrictEqual(
			computePillDragLayout(pills, 3, 20, gap),
			{ toIndex: 0, shifts: [54, 54, 54, 0], targetOffsetX: -222 },
		);
	});

	test('allows dragging wide engine pills to index 0 before All, dragging All rightward, and isolates per-project engine pill order with legacy fallback', () => {
		assert.strictEqual(IDE_ENGINE_FILTER_ALL_ID, 'all');
		assert.strictEqual(IDE_ENGINE_ORDER_STORAGE_KEY, 'aexus.ideSessions.engineOrder');

		// 1. Wide pill ('Google Antigravity', width=140) dragged left to index 0 before narrow 'all' (width=44)
		// Layout (gap=4): all[0..44] (c=22), claude[48..138] (c=93), antigravity[142..282] (c=212)
		const gap = 4;
		const withAllPills: IPillDragMetrics[] = [
			{ id: 'all', left: 0, width: 44, centerX: 22 },
			{ id: 'claude', left: 48, width: 90, centerX: 93 },
			{ id: 'antigravity', left: 142, width: 140, centerX: 212 },
		];
		// At minDx = 0 - 142 = -142, antigravity center is 212 - 142 = 70 (still > all's centerX=22!), yet must land at index 0!
		assert.deepStrictEqual(
			computePillDragLayout(withAllPills, 2, 70, gap),
			{ toIndex: 0, shifts: [144, 144, 0], targetOffsetX: -142 },
		);

		// Dragging narrow 'all' rightward past 'claude' and 'antigravity' lands at index 2
		assert.deepStrictEqual(
			computePillDragLayout(withAllPills, 0, 220, gap),
			{ toIndex: 2, shifts: [0, -48, -48], targetOffsetX: 238 },
		);

		// Wide pill dragged right past narrow 'all' at the rightmost slot
		const wideFirstPills: IPillDragMetrics[] = [
			{ id: 'antigravity', left: 0, width: 140, centerX: 70 },
			{ id: 'all', left: 144, width: 44, centerX: 166 },
		];
		// At maxDx = (188 - 140) - 0 = 48, antigravity center is 118 (< all.centerX=166), yet must land at index 1!
		assert.deepStrictEqual(
			computePillDragLayout(wideFirstPills, 0, 118, gap),
			{ toIndex: 1, shifts: [0, -144], targetOffsetX: 48 },
		);

		// 2. applyEnginePillOrder & reorderEnginePillIds with 'all' included
		const fullPills = [
			{ id: 'all', name: 'All' },
			{ id: 'codex', name: 'Codex' },
			{ id: 'claude', name: 'Claude Code' },
			{ id: 'antigravity', name: 'Google Antigravity' },
		];
		// Legacy saved order without 'all' keeps 'all' at index 0
		assert.deepStrictEqual(
			applyEnginePillOrder(fullPills, ['claude', 'codex']).map(p => p.id),
			['all', 'claude', 'codex', 'antigravity'],
		);
		// Explicit order moving 'antigravity' before 'all' places 'antigravity' at index 0
		const draggedBeforeAll = reorderEnginePillIds(['all', 'codex', 'claude', 'antigravity'], 'antigravity', 'all', false);
		assert.deepStrictEqual(draggedBeforeAll, ['antigravity', 'all', 'codex', 'claude']);
		assert.deepStrictEqual(
			applyEnginePillOrder(fullPills, draggedBeforeAll).map(p => p.id),
			['antigravity', 'all', 'codex', 'claude'],
		);
		// Dragging 'all' rightward after 'claude'
		const draggedAllRight = reorderEnginePillIds(['all', 'codex', 'claude', 'antigravity'], 'all', 'claude', true);
		assert.deepStrictEqual(draggedAllRight, ['codex', 'claude', 'all', 'antigravity']);
		assert.deepStrictEqual(
			applyEnginePillOrder(fullPills, draggedAllRight).map(p => p.id),
			['codex', 'claude', 'all', 'antigravity'],
		);

		// 3. Per-project storage isolation, legacy string[] migration, and LRU folder bounding
		const projA = 'file:///workspace/project-a';
		const projB = 'file:///workspace/project-b';
		const projC = 'aexus-ssh://gpu-1/srv/app';

		const migrated = parseEngineOrderStorage(JSON.stringify(['claude', 'codex']));
		assert.deepStrictEqual(resolveEngineOrderForProject(migrated, projA), ['claude', 'codex']);
		assert.deepStrictEqual(resolveEngineOrderForProject(migrated, projB), ['claude', 'codex']);

		// Updating projA does NOT affect projB
		updateEngineOrderForProject(migrated, projA, ['antigravity', 'all', 'claude']);
		assert.deepStrictEqual(resolveEngineOrderForProject(migrated, projA), ['antigravity', 'all', 'claude', 'codex']);
		assert.deepStrictEqual(resolveEngineOrderForProject(migrated, projB), ['claude', 'codex']);

		// Updating projB keeps projA independent; round-trip JSON preserves both + legacy fallback for projC
		updateEngineOrderForProject(migrated, projB, ['codex', 'all', 'claude']);
		const serialized = serializeEngineOrderStorage(migrated);
		const reloaded = parseEngineOrderStorage(serialized);
		assert.deepStrictEqual(resolveEngineOrderForProject(reloaded, projA), ['antigravity', 'all', 'claude', 'codex']);
		assert.deepStrictEqual(resolveEngineOrderForProject(reloaded, projB), ['codex', 'all', 'claude']);
		assert.deepStrictEqual(resolveEngineOrderForProject(reloaded, projC), ['claude', 'codex']);

		// LRU eviction respects maxFolders cap
		const bounded = parseEngineOrderStorage(undefined, 2);
		updateEngineOrderForProject(bounded, projA, ['antigravity', 'all'], 2);
		updateEngineOrderForProject(bounded, projB, ['claude', 'all'], 2);
		updateEngineOrderForProject(bounded, projC, ['codex', 'all'], 2);
		assert.deepStrictEqual([...bounded.byProject.keys()], [projB, projC]);
	});

	test('persists, bounds, and hydrates custom inline-renamed session titles across refreshes', () => {
		assert.strictEqual(IDE_CUSTOM_SESSION_TITLES_STORAGE_KEY, 'aexus.ideSessions.customTitles');

		const titles = parseCustomSessionTitles(undefined);
		const s1Uri = URI.parse('aexus-claude://s/session-1');
		const s2Uri = URI.parse('aexus-codex://s/session-2');
		const s3Uri = URI.parse('aexus-gemini://s/session-3');

		// Ignores empty / whitespace-only titles
		assert.strictEqual(setCustomSessionTitle(titles, s1Uri.toString(), '   '), undefined);
		assert.strictEqual(titles.size, 0);

		// Trims and saves custom titles, survives JSON serialize/parse round-trip
		assert.strictEqual(setCustomSessionTitle(titles, s1Uri.toString(), '  Auth Refactor  '), 'Auth Refactor');
		assert.strictEqual(setCustomSessionTitle(titles, s2Uri.toString(), 'GPU Profiler Fix'), 'GPU Profiler Fix');
		const reloaded = parseCustomSessionTitles(serializeCustomSessionTitles(titles));
		assert.strictEqual(reloaded.get(s1Uri.toString()), 'Auth Refactor');
		assert.strictEqual(reloaded.get(s2Uri.toString()), 'GPU Profiler Fix');

		// Applies custom titles without mutating original session list
		const rawSessions = [
			{ resource: s1Uri, label: 'Initial prompt 1' },
			{ resource: s2Uri, label: 'Initial prompt 2' },
			{ resource: s3Uri, label: 'Untouched title' },
		];
		const hydrated = applyCustomSessionTitles(rawSessions, reloaded);
		assert.deepStrictEqual(hydrated.map(s => s.label), ['Auth Refactor', 'GPU Profiler Fix', 'Untouched title']);
		assert.strictEqual(rawSessions[0].label, 'Initial prompt 1');

		// LRU eviction respects maxEntries cap
		const bounded = parseCustomSessionTitles(undefined, 2);
		setCustomSessionTitle(bounded, s1Uri.toString(), 'Title 1', 2);
		setCustomSessionTitle(bounded, s2Uri.toString(), 'Title 2', 2);
		setCustomSessionTitle(bounded, s3Uri.toString(), 'Title 3', 2);
		assert.deepStrictEqual([...bounded.keys()], [s2Uri.toString(), s3Uri.toString()]);

		// Malformed storage payload degrades safely
		assert.strictEqual(parseCustomSessionTitles('{not-json').size, 0);
		assert.strictEqual(parseCustomSessionTitles('["array"]').size, 0);
	});

	test('applySessionCardOrder respects saved order, ignores stale/duplicate IDs, and falls back to recency for new sessions', () => {
		assert.strictEqual(IDE_SESSION_ORDER_STORAGE_KEY, 'aexus.ideSessions.sessionOrder');

		const sessions = [
			{ id: 's-1', label: 'Newest' },
			{ id: 's-2', label: 'Second' },
			{ id: 's-3', label: 'Third' },
			{ id: 's-4', label: 'Oldest' },
		];

		// Empty saved order preserves original order without mutating input
		const unchanged = applySessionCardOrder(sessions, []);
		assert.deepStrictEqual(unchanged.map(s => s.id), ['s-1', 's-2', 's-3', 's-4']);
		assert.notStrictEqual(unchanged, sessions);

		// Partial saved order with stale & duplicate IDs moves saved sessions first and appends remaining by recency
		const ordered = applySessionCardOrder(sessions, ['s-4', 'stale-id', 's-2', 's-4']);
		assert.deepStrictEqual(ordered.map(s => s.id), ['s-4', 's-2', 's-1', 's-3']);
		assert.deepStrictEqual(sessions.map(s => s.id), ['s-1', 's-2', 's-3', 's-4']);
	});

	test('reorderSessionCardIds moves dragged session before or after target deterministically', () => {
		const base = ['s-1', 's-2', 's-3', 's-4'];

		// Drag first before third
		assert.deepStrictEqual(
			reorderSessionCardIds(base, 's-1', 's-3', false),
			['s-2', 's-1', 's-3', 's-4'],
		);

		// Drag first after third
		assert.deepStrictEqual(
			reorderSessionCardIds(base, 's-1', 's-3', true),
			['s-2', 's-3', 's-1', 's-4'],
		);

		// Drag last before second
		assert.deepStrictEqual(
			reorderSessionCardIds(base, 's-4', 's-2', false),
			['s-1', 's-4', 's-2', 's-3'],
		);

		// Drag last after second
		assert.deepStrictEqual(
			reorderSessionCardIds(base, 's-4', 's-2', true),
			['s-1', 's-2', 's-4', 's-3'],
		);

		// No-ops on self-drop or unknown IDs, returning a fresh copy
		assert.deepStrictEqual(reorderSessionCardIds(base, 's-2', 's-2', false), base);
		assert.deepStrictEqual(reorderSessionCardIds(base, 'missing', 's-2', true), base);
		assert.deepStrictEqual(reorderSessionCardIds(base, 's-2', 'missing', false), base);
		assert.deepStrictEqual(base, ['s-1', 's-2', 's-3', 's-4']);
	});

	test('computeVerticalCardDragLayout computes exact target index, sibling parting shifts, and settle offset', () => {
		// Contiguous 46px WorkbenchList session cards: [0..46] (c=23), [46..92] (c=69), [92..138] (c=115), [138..184] (c=161)
		const cards: IVerticalCardDragMetrics[] = [
			{ id: 's-1', top: 0, height: 46, centerY: 23 },
			{ id: 's-2', top: 46, height: 46, centerY: 69 },
			{ id: 's-3', top: 92, height: 46, centerY: 115 },
			{ id: 's-4', top: 138, height: 46, centerY: 161 },
		];

		// 1. No-op near center
		assert.deepStrictEqual(
			computeVerticalCardDragLayout(cards, 1, 69),
			{ toIndex: 1, shifts: [0, 0, 0, 0], targetOffsetY: 0 },
		);
		assert.deepStrictEqual(
			computeVerticalCardDragLayout(cards, 1, 100),
			{ toIndex: 1, shifts: [0, 0, 0, 0], targetOffsetY: 0 },
		);

		// 2. Drag down across one sibling (s-1 past s-2 -> toIndex=1, s-2 shifts up by -46)
		assert.deepStrictEqual(
			computeVerticalCardDragLayout(cards, 0, 75),
			{ toIndex: 1, shifts: [0, -46, 0, 0], targetOffsetY: 46 },
		);

		// 3. Drag down across all siblings (s-1 past s-4 -> toIndex=3, siblings 1..3 shift by -46)
		assert.deepStrictEqual(
			computeVerticalCardDragLayout(cards, 0, 175),
			{ toIndex: 3, shifts: [0, -46, -46, -46], targetOffsetY: 138 },
		);

		// 4. Drag up across one sibling (s-4 above s-3 -> toIndex=2, s-3 shifts down by +46)
		assert.deepStrictEqual(
			computeVerticalCardDragLayout(cards, 3, 110),
			{ toIndex: 2, shifts: [0, 0, 46, 0], targetOffsetY: -46 },
		);

		// 5. Drag up across all siblings (s-4 above s-1 -> toIndex=0, siblings 0..2 shift by +46)
		assert.deepStrictEqual(
			computeVerticalCardDragLayout(cards, 3, 10),
			{ toIndex: 0, shifts: [46, 46, 46, 0], targetOffsetY: -138 },
		);

		// 6. Cross-group with 24px group header gap between pinned (top 24) and today (top 94, 140)
		const groupedCards: IVerticalCardDragMetrics[] = [
			{ id: 'p-1', top: 24, height: 46, centerY: 47, groupKey: 'pinned' },
			{ id: 't-1', top: 94, height: 46, centerY: 117, groupKey: 'today' },
			{ id: 't-2', top: 140, height: 46, centerY: 163, groupKey: 'today' },
		];
		assert.deepStrictEqual(
			computeVerticalCardDragLayout(groupedCards, 1, 40),
			{ toIndex: 0, shifts: [46, 0, 0], targetOffsetY: -70 },
		);
	});

	test('buildGroupedIdeSessionRows respects savedOrder within each group and falls back to recency for newly seen sessions', () => {
		const now = 1_700_000_000_000;
		const makeItem = (id: string, updated: number): IIdeNativeSessionItem => ({
			engineId: 'claude',
			engineName: 'Claude',
			resource: URI.parse(`aexus-claude://local/${id}`),
			projectUri: URI.file('/tmp/proj'),
			label: id,
			updated,
		});
		const p1 = makeItem('pinned-1', now - 10_000);
		const p2 = makeItem('pinned-2', now - 20_000);
		const t1 = makeItem('today-1', now - 30_000);
		const t2 = makeItem('today-2', now - 40_000);
		const t3 = makeItem('today-new', now - 50_000);
		const w1 = makeItem('week-1', now - 2 * 86_400_000);
		const w2 = makeItem('week-2', now - 4 * 86_400_000);

		const pinnedSet = new Set([p1.resource.toString(), p2.resource.toString()]);
		const savedOrder = [
			p2.resource.toString(),
			p1.resource.toString(),
			t2.resource.toString(),
			t1.resource.toString(),
			w2.resource.toString(),
		];

		const rows = buildGroupedIdeSessionRows([p1, p2, t1, t2, t3, w1, w2], pinnedSet, now, savedOrder);
		const sessionOrder = rows
			.filter((r): r is Extract<typeof r, { kind: 'session' }> => r.kind === 'session')
			.map(r => `${r.groupKey}:${r.session.label}`);

		assert.deepStrictEqual(sessionOrder, [
			'pinned:pinned-2',
			'pinned:pinned-1',
			'today:today-2',
			'today:today-1',
			'today:today-new',
			'week:week-2',
			'week:week-1',
		]);
	});
});
