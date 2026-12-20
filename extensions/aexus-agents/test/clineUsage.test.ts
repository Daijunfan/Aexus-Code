/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseClineTurnUsage, readClineTurnUsage } from '../src/clineUsage.ts';

const sessionId = 'test_cli';
const assistant = {
	id: 'reply', role: 'assistant', ts: 200, modelInfo: { id: 'deepseek-v4-pro' },
	metrics: { inputTokens: 3428, outputTokens: 8, cacheReadTokens: 0, cacheWriteTokens: 0, cost: 42 },
};

test('Cline reads only the requested turn and ignores the CLI price', () => {
	const raw = JSON.stringify({ sessionId, messages: [{ ...assistant, id: 'old', ts: 95 }, { role: 'user', ts: 150 }, assistant] });
	assert.deepEqual(parseClineTurnUsage(raw, sessionId, 100), {
		inputTokens: 3428, outputTokens: 8, cacheReadTokens: 0, cacheWriteTokens: 0,
		totalTokens: 3436, model: 'deepseek-v4-pro', estimated: false,
	});
	assert.equal(parseClineTurnUsage(raw, sessionId, 201), undefined);
	assert.equal(parseClineTurnUsage(raw, 'another_cli', 100), undefined);
});

test('Cline counts distinct model calls once and splits cache reads and writes from prompt tokens', () => {
	const step = {
		id: 'tool', role: 'assistant', ts: 100, modelInfo: { id: 'claude-sonnet-4-5' },
		metrics: { inputTokens: 1000, outputTokens: 40, cacheReadTokens: 600, cacheWriteTokens: 150 },
	};
	const raw = JSON.stringify({ sessionId, messages: [step, step, { role: 'user', ts: 150, metrics: step.metrics }, assistant] });
	const usage = parseClineTurnUsage(raw, sessionId, 100);
	assert.deepEqual(usage?.steps?.map(s => s.model), ['claude-sonnet-4-5', 'deepseek-v4-pro']);
	assert.equal(usage?.inputTokens, 3678);
	assert.equal(usage?.cacheReadTokens, 600);
	assert.equal(usage?.cacheWriteTokens, 150);
	assert.equal(usage?.totalTokens, 4476);
});

test('Cline rejects invalid session paths before reading a transcript', async () => {
	assert.equal(await readClineTurnUsage('../different-session', 1), undefined);
});
