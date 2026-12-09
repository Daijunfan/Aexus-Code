/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { IAdeCloudHost } from '../../../../../platform/ade/common/adeCloudHosts.js';
import {
	computeAgentFinOpsMetrics,
	formatPendingWorkPillText,
	formatTelemetryHudPillText,
	selectPrimaryHostTelemetry,
} from '../../browser/adeTelemetryHudContribution.js';

suite('Telemetry HUD', () => {
	ensureNoDisposablesAreLeakedInTestSuite();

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
