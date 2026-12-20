/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'node:assert/strict';
import { appendFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib';
import { beginDshTurnUsage, parseDshTurnUsage } from '../src/dshUsage.ts';

const event = (type: string, data: object = {}) => JSON.stringify({ type, data: { turn: 2, ...data } }) + '\n';
const usage = { inputTokens: 508, outputTokens: 6, cacheReadTokens: 5376, cacheWriteTokens: 0, totalTokens: 5890 };
const current = event('turn/start') + event('assistant/message', {
	step: 1, message: { source: { model: 'deepseek-v4-flash' } }, usage, stream: [{ chunk: { usage } }],
}) + event('turn/end');

test('DSH reads the appended frames for just this turn and counts the final message once', async t => {
	const home = await mkdtemp(path.join(os.tmpdir(), 'aexus-dsh-usage-'));
	t.after(() => rm(home, { recursive: true, force: true }));
	const session = { id: 'session-id', cwd: '/tmp/test project' };
	const dir = path.join(home, 'sessions', '--tmp-test~0020project--', session.id);
	await mkdir(dir, { recursive: true });
	const file = path.join(dir, 'session.v4.jsonl.zstd');
	await writeFile(file, zstdCompressSync(current.replaceAll('"turn":2', '"turn":1').replace('508', '90000')));
	const read = await beginDshTurnUsage(home, session, async bytes => zstdDecompressSync(bytes).toString());
	await appendFile(file, zstdCompressSync(current));
	assert.deepEqual(await read(), { ...usage, model: 'deepseek-v4-flash', estimated: false });
});

test('DSH replaces one attempt and adds distinct retries and model calls', () => {
	const attempt = event('assistant/attempt', { step: 1, stream: [{ chunk: { usage: { inputTokens: 200, outputTokens: 20 } } }] });
	const sample = (step: number, model: string) => event('assistant/message', {
		step, message: { source: { model } }, usage: { inputTokens: 100, outputTokens: 10 },
	});
	const text = event('turn/start') + attempt + event('llm/retry-started', { step: 1 }) + attempt
		+ sample(1, 'first') + sample(2, 'second');
	assert.equal(parseDshTurnUsage(text), undefined);
	const result = parseDshTurnUsage(text + event('turn/end'));
	assert.equal(result?.totalTokens, 440);
	assert.deepEqual(result?.steps?.map(s => s.model), [undefined, 'first', 'second']);
});

test('DSH can create the log during a prompt and finish writing just after the ACP response', async t => {
	const home = await mkdtemp(path.join(os.tmpdir(), 'aexus-dsh-usage-'));
	t.after(() => rm(home, { recursive: true, force: true }));
	const session = { id: 'new', cwd: 'C:\\projects\\demo' };
	const read = await beginDshTurnUsage(home, session, async bytes => bytes.toString());
	const dir = path.join(home, 'sessions', '--C-projects-demo--', session.id);
	await mkdir(dir, { recursive: true });
	const file = path.join(dir, 'session.jsonl');
	await writeFile(file, current.split(event('turn/end'))[0]);
	const pending = read();
	await appendFile(file, event('turn/end'));
	assert.equal((await pending)?.totalTokens, usage.totalTokens);
});
