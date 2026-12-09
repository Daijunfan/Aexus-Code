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
import { IAdeWhiteboard } from '../../../../../platform/ade/common/adeModels.js';
import { InMemoryStorageService } from '../../../../../platform/storage/common/storage.js';
import { AdeMissionHostCatalog } from '../../browser/adeMissionHostCatalog.js';
import {
	computeAgentFinOpsMetrics,
	formatPendingWorkPillText,
	formatTelemetryHudPillText,
	selectPrimaryHostTelemetry,
} from '../../browser/adeTelemetryHudContribution.js';
import {
	AEXUS_WB_PREVIEW_DIR_NAME,
	AdeWhiteboardViewController,
	buildWhiteboardPreviewUri,
	resolveWorkspaceMatchUri,
} from '../../browser/adeWhiteboardPopover.js';

suite('P1-B/P2 Whiteboard Controller & Telemetry HUD', () => {
	const disposables = new DisposableStore();
	teardown(() => disposables.clear());
	ensureNoDisposablesAreLeakedInTestSuite();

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

	// 2. Telemetry Status Bar HUD Formatting & FinOps Cache Savings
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
