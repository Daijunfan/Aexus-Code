/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseAntigravityPlanQuota, parseCodexPlanQuota, readPlanQuota } from '../src/planQuota.ts';

test('Codex converts used percentages and Unix seconds without assuming a five-hour primary window', () => {
	const limits = {
		limitId: 'codex', planType: 'pro', secondary: null,
		primary: { usedPercent: 37, windowDurationMins: 10080, resetsAt: 1797652917 },
	};
	assert.deepEqual(parseCodexPlanQuota({ rateLimits: limits }), {
		plan: 'pro', windows: [{ group: undefined, windowMinutes: 10080, remainingPercent: 63, resetsAt: 1797652917000 }],
	});
	const quota = parseCodexPlanQuota({
		rateLimits: limits,
		rateLimitsByLimitId: {
			codex: limits,
			other: {
				limitName: 'Other models',
				primary: { usedPercent: 100, windowDurationMins: 300 },
				secondary: { usedPercent: 0, windowDurationMins: 10080 },
			},
		},
	});
	assert.deepEqual(quota?.windows.map(w => [w.group, w.remainingPercent]), [
		[undefined, 63], ['Other models', 0], ['Other models', 100],
	]);
});

test('Antigravity reports remaining fractions by group and may omit reset times', () => {
	const data = { groups: [
		{ name: 'Gemini Models', buckets: [{ window: '5h', remaining_fraction: 0.9875, reset_time: '2026-12-13T05:00:05Z' }] },
		{ name: 'Claude and GPT models', buckets: [{ window: 'weekly', remaining_fraction: 0 }] },
	] };
	const command = { name: 'usage', data };
	assert.deepEqual(parseAntigravityPlanQuota({ status: 'SUCCESS', command })?.windows, [
		{ group: 'Gemini Models', windowMinutes: 300, remainingPercent: 98.75, resetsAt: 1797138005000 },
		{ group: 'Claude and GPT models', windowMinutes: 10080, remainingPercent: 0, resetsAt: undefined },
	]);
	assert.equal(parseAntigravityPlanQuota({ status: 'ERROR', command }), undefined);
});

test('Missing metrics, unknown windows and invalid percentages do not become quota readings', () => {
	assert.equal(parseCodexPlanQuota({ rateLimits: { primary: null, secondary: null } }), undefined);
	assert.equal(parseCodexPlanQuota({ rateLimits: { primary: { usedPercent: NaN, windowDurationMins: 300 } } }), undefined);
	const buckets = [{ window: 'unknown', remaining_fraction: 0 }, { window: '5h', remaining_fraction: -1 }];
	assert.equal(parseAntigravityPlanQuota({
		status: 'SUCCESS', command: { name: 'usage', data: { groups: [{ name: 'Gemini Models', buckets }] } },
	}), undefined);
});

test('Concurrent reads share one probe per runtime and host, and manual refresh bypasses the cache', async () => {
	const missingCli = '/aexus-test/no-such-cli';
	const first = readPlanQuota('codex', missingCli);
	assert.equal(readPlanQuota('codex', missingCli, undefined, true), first);
	const remote = readPlanQuota('codex', missingCli, { authority: 'example', alias: 'example', os: 'linux', sshExecutable: missingCli });
	assert.notEqual(remote, first);
	assert.deepEqual(await Promise.all([first, remote]), [undefined, undefined]);
	assert.equal(readPlanQuota('codex', missingCli), first);
	const refreshed = readPlanQuota('codex', missingCli, undefined, true);
	assert.notEqual(refreshed, first);
	assert.equal(await refreshed, undefined);
});
