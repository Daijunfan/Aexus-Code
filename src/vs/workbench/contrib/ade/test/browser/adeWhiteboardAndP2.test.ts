/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { DisposableStore } from '../../../../../base/common/lifecycle.js';
import { URI } from '../../../../../base/common/uri.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { IAdeCloudHost } from '../../../../../platform/ade/common/adeCloudHosts.js';
import { IAdeControlCenterService, IAdeUiWhiteboardInspection } from '../../../../../platform/ade/common/adeControlCenterIpc.js';
import { IAdeProjectSnapshot, IAdeWhiteboard } from '../../../../../platform/ade/common/adeModels.js';
import { ICommandService } from '../../../../../platform/commands/common/commands.js';
import { TestInstantiationService } from '../../../../../platform/instantiation/test/common/instantiationServiceMock.js';
import { INotificationService } from '../../../../../platform/notification/common/notification.js';
import { InMemoryStorageService } from '../../../../../platform/storage/common/storage.js';
import { IWorkspaceContextService } from '../../../../../platform/workspace/common/workspace.js';
import { IEditorService } from '../../../../services/editor/common/editorService.js';
import { ITextFileService } from '../../../../services/textfile/common/textfiles.js';
import {
	ACTIVITY_PULSE_TTL_MS,
	AdeFileCollisionRadar,
	AdeTicketReplayController,
	computeReplayStateAt,
	extractReplayTimelineFromSnapshot,
	formatActivityPulseBadge,
	normalizeCollisionRelPath,
} from '../../browser/adeCollisionAndReplayService.js';
import {
	AdeEditableMultibufferModel,
	aggregateMultibufferSlices,
	DEFAULT_MULTIBUFFER_CONTEXT_LINES,
} from '../../browser/adeEditableMultibuffer.js';
import { AdeMissionHostCatalog } from '../../browser/adeMissionHostCatalog.js';
import {
	computeAgentFinOpsMetrics,
	formatPendingWorkPillText,
	formatTelemetryHudPillText,
	selectPrimaryHostTelemetry,
} from '../../browser/adeTelemetryHudContribution.js';
import {
	AdeWhiteboardEditorInput,
	AdeWhiteboardEditorSerializer,
	buildAdeWhiteboardUri,
	parseAdeWhiteboardUri,
} from '../../browser/adeWhiteboardEditorPane.js';
import {
	AEXUS_WB_PREVIEW_DIR_NAME,
	AdeWhiteboardViewController,
	buildWhiteboardPreviewUri,
	resolveWorkspaceMatchUri,
} from '../../browser/adeWhiteboardPopover.js';
import {
	AEXUS_SHADOW_INDEX_REL_PATH,
	AdeCheckpointMultiDiffSourceResolver,
	AdeWorkspaceCheckpointService,
	buildCheckpointFileUri,
	buildCheckpointMultiDiffUri,
	buildShadowGitEnv,
	buildShadowSnapshotCommands,
	IShadowGitCommandSpec,
	parseCheckpointFileUri,
} from '../../browser/adeWorkspaceCheckpointService.js';

suite('P1-B/P2 Persistent Whiteboard, Shadow-Git Checkpoints, Editable Multibuffer, Collision Radar & Telemetry HUD', () => {
	const disposables = new DisposableStore();
	teardown(() => disposables.clear());
	ensureNoDisposablesAreLeakedInTestSuite();

	// 1. Persistent Whiteboard Serializer, Preview URI & Shared Controller
	test('AdeWhiteboardEditorSerializer round-trips valid inputs and rejects corrupt payloads', () => {
		const inst = disposables.add(new TestInstantiationService());
		const serializer = new AdeWhiteboardEditorSerializer();
		const input = disposables.add(new AdeWhiteboardEditorInput('proj_1', 'wb_arch', 'Architecture Board', 'items', 'design'));

		assert.strictEqual(serializer.canSerialize(input), true);
		const serialized = serializer.serialize(input);
		assert.ok(serialized);

		const restored = serializer.deserialize(inst, serialized!) as AdeWhiteboardEditorInput | undefined;
		assert.ok(restored instanceof AdeWhiteboardEditorInput);
		disposables.add(restored!);
		assert.strictEqual(restored!.projectId, 'proj_1');
		assert.strictEqual(restored!.boardId, 'wb_arch');
		assert.strictEqual(restored!.boardName, 'Architecture Board');
		assert.strictEqual(restored!.initialTab, 'items');
		assert.strictEqual(restored!.initialTag, 'design');
		assert.strictEqual(restored!.matches(input), true);

		const parsedUri = parseAdeWhiteboardUri(buildAdeWhiteboardUri('proj_1', 'wb_arch'));
		assert.deepStrictEqual(parsedUri, { projectId: 'proj_1', boardId: 'wb_arch' });

		assert.strictEqual(serializer.deserialize(inst, '{not-json'), undefined);
		assert.strictEqual(serializer.deserialize(inst, JSON.stringify({ projectId: '' })), undefined);
	});

	test('buildWhiteboardPreviewUri targets tmpDir/aexus-wb-preview and AdeWhiteboardViewController supports stars, custom tags, delete & preview', async () => {
		const tmpDir = URI.file('/tmp/aexus-test-tmp');
		const wsRoot = URI.file('/Users/dev/project');
		const previewUri = buildWhiteboardPreviewUri(tmpDir, 'wb_1', 'item_9', 'src/app.ts');
		assert.ok(previewUri.path.includes(`/${AEXUS_WB_PREVIEW_DIR_NAME}/wb_1/item_9/src_app.ts`));

		const matchUri = resolveWorkspaceMatchUri(wsRoot, 'src/app.ts');
		assert.strictEqual(matchUri?.path, '/Users/dev/project/src/app.ts');

		const calls: Array<{ readonly fn: string; readonly arg: unknown }> = [];
		const board: IAdeWhiteboard = {
			board_id: 'wb_1',
			project_id: 'proj_1',
			name: 'Shared Board',
			owner_id: null,
			dept_id: null,
			storage_host: 'local',
			tag_categories: ['existing'],
			migration_epoch: 0,
			migration_state: 'idle',
			created_at: 1000,
			updated_at: 1000,
		};
		const item = {
			item_id: 'item_1',
			item_type: 'file' as const,
			author_id: 'agent_1',
			summary: 'Backup of app.ts',
			stars: 3 as const,
			tags: ['existing'],
			is_pinned: false,
			has_detail: false,
			file_meta: { filename: 'src/app.ts', size_bytes: 512 },
			created_at: 1000,
		};
		const inspection: IAdeUiWhiteboardInspection = {
			board,
			members: [],
			items: [item],
			notes: [],
		};

		const ccStub = {
			uiInspectWhiteboard: async () => inspection,
			uiConfigureWhiteboard: async (arg: unknown) => {
				calls.push({ fn: 'uiConfigureWhiteboard', arg });
				return board;
			},
			uiManageWhiteboardItem: async (arg: unknown) => {
				calls.push({ fn: 'uiManageWhiteboardItem', arg });
			},
			uiDownloadWhiteboardFile: async (_p: string, _b: string, _i: string, destPath: string) => {
				calls.push({ fn: 'uiDownloadWhiteboardFile', arg: destPath });
				return destPath;
			},
		} as unknown as IAdeControlCenterService;

		const container = document.createElement('div');
		const portal = document.createElement('div');
		const storage = disposables.add(new InMemoryStorageService());
		const hostCatalog = disposables.add(new AdeMissionHostCatalog(storage, undefined, undefined, undefined, ccStub));
		const openedPreviews: Array<{ previewUri: URI; diff?: boolean; ws?: URI }> = [];

		const controller = disposables.add(new AdeWhiteboardViewController({
			container,
			portalContainer: portal,
			mode: 'editor',
			controlCenterService: ccStub,
			hostCatalog,
			delegate: {
				getProjectId: () => 'proj_1',
				getProjectSnapshot: () => undefined,
				getTmpDirUri: () => tmpDir,
				getWorkspaceRootUri: () => wsRoot,
				onOpenPreviewFile: (uri, opts) => {
					openedPreviews.push({ previewUri: uri, diff: opts?.diff, ws: opts?.workspaceMatchUri });
				},
			},
		}));

		await controller.loadBoard('proj_1', 'wb_1');
		await controller.setItemStars('wb_1', 'item_1', 5);
		assert.deepStrictEqual(calls[0], {
			fn: 'uiManageWhiteboardItem',
			arg: { projectId: 'proj_1', boardId: 'wb_1', itemId: 'item_1', stars: 5 },
		});

		await controller.addTagToItem(board, item, '#urgent');
		assert.deepStrictEqual(calls[1], {
			fn: 'uiConfigureWhiteboard',
			arg: { projectId: 'proj_1', boardId: 'wb_1', addTags: ['urgent'] },
		});
		assert.deepStrictEqual(calls[2], {
			fn: 'uiManageWhiteboardItem',
			arg: { projectId: 'proj_1', boardId: 'wb_1', itemId: 'item_1', tags: ['existing', 'urgent'] },
		});

		await controller.previewBackupFile('wb_1', item, true);
		assert.strictEqual(openedPreviews.length, 1);
		assert.strictEqual(openedPreviews[0].diff, true);
		assert.strictEqual(openedPreviews[0].ws?.path, '/Users/dev/project/src/app.ts');

		await controller.deleteItem('wb_1', 'item_1');
		assert.deepStrictEqual(calls[calls.length - 1], {
			fn: 'uiManageWhiteboardItem',
			arg: { projectId: 'proj_1', boardId: 'wb_1', itemId: 'item_1', deleteItem: true },
		});
	});

	// 2. Shadow-Git Command Args, Env Isolation & Pre-Rollback Safety Point
	test('Shadow-Git isolates GIT_INDEX_FILE and always creates pre-rollback safety snapshot', async () => {
		const repoPath = '/Users/dev/my-repo';
		const env = buildShadowGitEnv(repoPath, { PATH: '/usr/bin', GIT_INDEX_FILE: '/should/be/overridden' });
		assert.strictEqual(env['GIT_INDEX_FILE'], `${repoPath}/${AEXUS_SHADOW_INDEX_REL_PATH}`);
		assert.strictEqual(env['PATH'], '/usr/bin');

		const cmds = buildShadowSnapshotCommands(repoPath);
		assert.strictEqual(cmds.length, 2);
		assert.deepStrictEqual(cmds[0].args, ['add', '-A']);
		assert.deepStrictEqual(cmds[1].args, ['write-tree']);
		assert.strictEqual(cmds[0].env['GIT_INDEX_FILE'], `${repoPath}/${AEXUS_SHADOW_INDEX_REL_PATH}`);
		assert.strictEqual(cmds[1].env['GIT_INDEX_FILE'], `${repoPath}/${AEXUS_SHADOW_INDEX_REL_PATH}`);
		for (const c of cmds) {
			assert.strictEqual(c.args.includes('commit'), false);
			assert.strictEqual(c.args.includes('HEAD'), false);
		}

		const repoUri = URI.file(repoPath);
		const cpUri = buildCheckpointFileUri(repoUri, 'abc123456789', 'src/index.ts');
		const parsed = parseCheckpointFileUri(cpUri);
		assert.strictEqual(parsed?.treeHash, 'abc123456789');
		assert.strictEqual(parsed?.relativePath, 'src/index.ts');

		const executed: IShadowGitCommandSpec[] = [];
		let treeCounter = 0;
		const svc = disposables.add(new AdeWorkspaceCheckpointService(
			{ getWorkspace: () => ({ folders: [{ uri: repoUri }] }), getWorkspaceFolder: () => undefined } as unknown as IWorkspaceContextService,
			{ openEditor: async () => undefined } as unknown as IEditorService,
			{ executeCommand: async () => undefined } as unknown as ICommandService,
			{ status: () => undefined } as unknown as INotificationService,
			{ files: { onDidSave: () => ({ dispose() { } }), get: () => undefined } } as unknown as ITextFileService,
		));
		svc.setExecutor({
			run: async spec => {
				executed.push(spec);
				if (spec.args[0] === 'write-tree') {
					return { stdout: `treehash_${++treeCounter}\n`, stderr: '', exitCode: 0 };
				}
				if (spec.args[0] === 'diff' || spec.args[0] === 'diff-tree') {
					return { stdout: 'src/a.ts\0src/b.ts\0', stderr: '', exitCode: 0 };
				}
				return { stdout: '', stderr: '', exitCode: 0 };
			},
		});

		const cp1 = await svc.notifyTestRunPassed(repoUri, 'Unit tests green');
		assert.ok(cp1);
		assert.strictEqual(cp1!.reason, 'test-pass');
		assert.strictEqual(cp1!.treeHash, 'treehash_1');

		const resolver = new AdeCheckpointMultiDiffSourceResolver(svc);
		const mdUri = buildCheckpointMultiDiffUri(cp1!.id);
		assert.strictEqual(resolver.canHandleUri(mdUri), true);
		const resolved = await resolver.resolveDiffSource(mdUri);
		assert.strictEqual(resolved.resources.value.length, 2);

		const restoreRes = await svc.restoreCheckpoint(cp1!.id);
		assert.strictEqual(restoreRes.restored, true);
		assert.ok(restoreRes.safetyCheckpoint);
		assert.strictEqual(restoreRes.safetyCheckpoint!.reason, 'pre-rollback-safety');

		// Verify safety snapshot (write-tree) ran BEFORE read-tree, and every command used shadow index!
		const readTreeIdx = executed.findIndex(c => c.args[0] === 'read-tree');
		assert.ok(readTreeIdx > 0);
		const priorWriteTrees = executed.slice(0, readTreeIdx).filter(c => c.args[0] === 'write-tree');
		assert.strictEqual(priorWriteTrees.length, 2); // cp1 + pre-rollback-safety
		for (const c of executed) {
			assert.strictEqual(c.env['GIT_INDEX_FILE'], `${repoPath}/${AEXUS_SHADOW_INDEX_REL_PATH}`);
		}
	});

	// 3. Cross-File Editable Multibuffer Slice Aggregation & One-Shot Save-All
	test('aggregateMultibufferSlices merges overlapping ±8 slices and saveAll persists dirty files only', async () => {
		const uriA = URI.file('/ws/a.ts');
		const uriB = URI.file('/ws/b.ts');
		const groups = aggregateMultibufferSlices([
			{ uri: uriA, startLineNumber: 5, endLineNumber: 5, message: 'Err 1' },
			{ uri: uriA, startLineNumber: 18, endLineNumber: 19, message: 'Err 2' }, // 5+8=13, 18-8=10 -> overlaps!
			{ uri: uriA, startLineNumber: 80, endLineNumber: 80, message: 'Err 3' }, // separate slice
			{ uri: uriB, startLineNumber: 2, endLineNumber: 3, message: 'Warn B' },
		], {
			contextLines: DEFAULT_MULTIBUFFER_CONTEXT_LINES,
			maxLinesByUri: new Map([[uriB.toString(), 9]]),
		});

		assert.strictEqual(groups.length, 2);
		assert.strictEqual(groups[0].uri.toString(), uriA.toString());
		assert.strictEqual(groups[0].slices.length, 2);
		assert.strictEqual(groups[0].slices[0].startLineNumber, 1);
		assert.strictEqual(groups[0].slices[0].endLineNumber, 27);
		assert.deepStrictEqual(groups[0].slices[0].anchorLines, [5, 18]);
		assert.strictEqual(groups[0].slices[1].startLineNumber, 72);
		assert.strictEqual(groups[0].slices[1].endLineNumber, 88);

		assert.strictEqual(groups[1].uri.toString(), uriB.toString());
		assert.strictEqual(groups[1].slices[0].startLineNumber, 1);
		assert.strictEqual(groups[1].slices[0].endLineNumber, 9); // clamped to maxLines

		const model = disposables.add(new AdeEditableMultibufferModel('Problems', [
			{ uri: uriA, startLineNumber: 10, endLineNumber: 10 },
			{ uri: uriB, startLineNumber: 2, endLineNumber: 2 },
		]));
		const saved: string[] = [];
		const saveRes = await model.saveAll({
			isDirty: uri => uri.toString() === uriA.toString(),
			save: async uri => {
				saved.push(uri.toString());
				return uri;
			},
		});
		assert.deepStrictEqual(saved, [uriA.toString()]);
		assert.strictEqual(saveRes.savedUris.length, 1);
		assert.strictEqual(saveRes.failedUris.length, 0);
	});

	// 4. Live File Collision Radar & Ticket Replay Heatmap
	test('AdeFileCollisionRadar emits 3s activity pulses and amber collision alerts across stations', () => {
		assert.strictEqual(normalizeCollisionRelPath('.\\src\\app.ts'), 'src/app.ts');
		assert.strictEqual(formatActivityPulseBadge('src/app.ts', 14, 3), 'app.ts +14/-3');

		const radar = disposables.add(new AdeFileCollisionRadar(ACTIVITY_PULSE_TTL_MS, 30_000));
		const t0 = 10_000;

		const r1 = radar.recordWrite({
			stationId: 'agent_a',
			stationLabel: 'Frontend Dev',
			relativePath: './src/store.ts',
			addedLines: 10,
			deletedLines: 2,
			timestamp: t0,
		});
		assert.strictEqual(r1.pulse.badgeText, 'store.ts +10/-2');
		assert.strictEqual(r1.collision, undefined);
		assert.ok(radar.getActivePulseForStation('agent_a', t0 + 2_500));
		assert.strictEqual(radar.getActivePulseForStation('agent_a', t0 + 3_001), undefined);

		const r2 = radar.recordWrite({
			stationId: 'agent_b',
			stationLabel: 'Backend Dev',
			relativePath: 'src/store.ts',
			addedLines: 5,
			deletedLines: 1,
			timestamp: t0 + 5_000,
		});
		assert.ok(r2.collision);
		assert.strictEqual(r2.collision!.severity, 'amber');
		assert.strictEqual(r2.collision!.suggestedAction, 'open-3way-diff');
		assert.strictEqual(r2.collision!.stations.length, 2);

		radar.dismissCollision('src/store.ts');
		assert.strictEqual(radar.getActiveCollisions(t0 + 6_000).length, 0);
	});

	test('AdeTicketReplayController extracts snapshot timeline and computes normalized edge traffic heatmap', () => {
		const snapshot: IAdeProjectSnapshot = {
			meta: {
				project_id: 'p1',
				folder_id: 'f1',
				folder_uri: 'file:///ws',
				name: 'Demo',
				cross_host_ticket_storage: 'local',
				ticket_migration_epoch: 0,
				ticket_migration_state: 'idle',
				layout_direction: 'TD',
				created_at: 1_000,
				updated_at: 5_000,
			},
			hosts: [],
			agents: [],
			deleted_agents: [],
			departments: [],
			whiteboards: [],
			board_grants: [],
			tickets: [
				{
					ticket_id: 't1',
					creator_id: 'a1',
					peer_id: 'a2',
					ticket_level: 1,
					from_id: 'a1',
					to_id: 'a2',
					holder_id: 'a2',
					delivery_mode: 'queue',
					need_return: true,
					current_task_id: 'tk1',
					current_task_type: 'impl',
					current_task_title: 'Build API',
					current_task_summary: 'Summary',
					current_has_detail_ref: false,
					has_history_ref: false,
					status: 'active',
					created_at: 2_000,
					updated_at: 4_000,
				},
				{
					ticket_id: 't2',
					creator_id: 'a2',
					peer_id: 'a3',
					ticket_level: 2,
					from_id: 'a2',
					to_id: 'a3',
					holder_id: 'a3',
					delivery_mode: 'queue',
					need_return: false,
					current_task_id: 'tk2',
					current_task_type: 'test',
					current_task_title: 'Write tests',
					current_task_summary: 'Summary',
					current_has_detail_ref: false,
					has_history_ref: false,
					status: 'active',
					created_at: 3_000,
					updated_at: 3_000,
				},
			],
			edge_latest_transfer_at: { 'a1<->a2': 4_000 },
		};

		const timeline = extractReplayTimelineFromSnapshot(snapshot);
		assert.strictEqual(timeline.events.length, 3);
		const mid = computeReplayStateAt(timeline, 3_000);
		assert.strictEqual(mid.activeEventCount, 2);
		assert.strictEqual(mid.edgeHeatmap['a1<->a2'].intensity, 1);

		const ctrl = disposables.add(new AdeTicketReplayController());
		const endState = ctrl.loadSnapshot(snapshot);
		assert.strictEqual(endState.activeEventCount, 3);
		assert.strictEqual(endState.edgeHeatmap['a1<->a2'].count, 2);
		assert.strictEqual(endState.edgeHeatmap['a1<->a2'].intensity, 1);
		assert.strictEqual(endState.edgeHeatmap['a2<->a3'].intensity, 0.5);

		const seeked = ctrl.seekToProgress(0);
		assert.strictEqual(seeked?.activeEventCount, 1);
	});

	// 5. Telemetry Status Bar HUD Formatting & FinOps Cache Savings
	test('Telemetry HUD computes FinOps cache savings and formats status bar & pending pills', () => {
		const metrics = computeAgentFinOpsMetrics({
			model: 'claude-sonnet-4-5',
			engineId: 'claude',
			inputTokens: 100_000,
			outputTokens: 10_000,
			cacheReadTokens: 400_000,
		});
		assert.ok(metrics.costUsd > 0);
		assert.ok(metrics.cacheSavedUsd > 0);
		assert.strictEqual(metrics.cacheHitPct, 80);

		const pill = formatTelemetryHudPillText({
			todaySpendUsd: 1.26,
			cacheSavedUsd: 4.10,
			hostLabel: 'bupt208',
			gpuUtilPct: 94.4,
			rttMs: 16.2,
			pendingCount: 2,
			chimeMuted: false,
		});
		assert.strictEqual(pill, '$(unmute) Today $1.26 (Cache saved $4.10) · bupt208 GPU 94% · 16ms');

		const mutedPill = formatTelemetryHudPillText({
			todaySpendUsd: 0.5,
			cacheSavedUsd: 0,
			pendingCount: 0,
			chimeMuted: true,
		});
		assert.strictEqual(mutedPill, '$(mute) Today $0.50');

		assert.strictEqual(formatPendingWorkPillText(0), '');
		assert.strictEqual(formatPendingWorkPillText(3), '● 3 pending');

		const hosts: IAdeCloudHost[] = [
			{
				id: 'h1',
				name: 'cpu-box',
				alias: 'cpu-box',
				hostName: '10.0.0.1',
				port: 22,
				os: 'linux',
				recentDirectories: [],
				source: 'user',
				createdAt: 1,
				updatedAt: 1,
				lastTestStatus: { ok: true, checkedAt: 1, latencyMs: 25 },
			},
			{
				id: 'h2',
				name: 'gpu-node',
				alias: 'gpu-node',
				hostName: '10.0.0.2',
				port: 22,
				os: 'linux',
				recentDirectories: [],
				source: 'user',
				createdAt: 1,
				updatedAt: 1,
				lastTestStatus: { ok: true, checkedAt: 1, latencyMs: 14, gpuUtilPct: 88 },
			},
		];
		assert.deepStrictEqual(selectPrimaryHostTelemetry(hosts), {
			hostLabel: 'gpu-node',
			gpuUtilPct: 88,
			rttMs: 14,
		});
	});
});
