/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'node:assert/strict';
import { appendFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createCodexImagePreparer, restoreCodexClipboardImages } from '../src/codexImages.ts';

test('restores only matched missing Codex clipboard images in their original order', async t => {
	const dir = await mkdtemp(join(tmpdir(), 'codex-images-'));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const file = join(dir, 'thread.jsonl');
	const clip = (n: number) => `codex-clipboard-00000000-0000-0000-0000-00000000000${n}.png`;
	const paths = [join(dir, clip(1)), join(dir, clip(2)), join(dir, clip(3)), join(dir, 'other.png'), join(dir, clip(4))];
	const images = paths.map((_, i) => Buffer.from([137,80,78,71,13,10,26,10,i]));
	await writeFile(paths[0], 'existing');
	const content = paths.flatMap((target, i) => [
		{ type: 'input_text', text: `<image name=[Image #${i + 1}] path="${target}">` },
		{ type: 'input_image', image_url: 'data:image/png;base64,' + images[i].toString('base64') },
	]);
	const local = paths.slice(0, 4).reverse().map(path => ({ type: 'local_image', path }));
	await writeFile(file, [
		{ type: 'response_item', payload: { type: 'message', role: 'user', content } },
		{ type: 'event_msg', payload: { type: 'item_completed', item: { type: 'UserMessage', content: local } } },
	].map(row => JSON.stringify(row)).join('\n'));
	assert.equal(await restoreCodexClipboardImages(file, dir), 2);
	assert.equal(await readFile(paths[0], 'utf8'), 'existing');
	assert.deepEqual(await readFile(paths[1]), images[1]);
	assert.deepEqual(await readFile(paths[2]), images[2]);
	await assert.rejects(readFile(paths[3]));
	await assert.rejects(readFile(paths[4]));
	assert.equal(await restoreCodexClipboardImages(file, dir), 0);
});

test('streams only the tail window of large rollouts and skips the first partial line', async t => {
	const dir = await mkdtemp(join(tmpdir(), 'codex-images-tail-'));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const file = join(dir, 'large.jsonl');
	const oldClip = join(dir, 'codex-clipboard-11111111-1111-1111-1111-111111111111.png');
	const tailClip = join(dir, 'codex-clipboard-22222222-2222-2222-2222-222222222222.png');
	const pngOld = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1]);
	const pngTail = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 2]);
	const makePair = (target: string, bytes: Buffer) => [
		JSON.stringify({
			type: 'response_item',
			payload: {
				type: 'message',
				role: 'user',
				content: [
					{ type: 'input_text', text: `<image name=[Image #1] path="${target}">` },
					{ type: 'input_image', image_url: 'data:image/png;base64,' + bytes.toString('base64') },
				],
			},
		}),
		JSON.stringify({
			type: 'event_msg',
			payload: { type: 'item_completed', item: { type: 'UserMessage', content: [{ type: 'local_image', path: target }] } },
		}),
	];
	// Put an early clipboard image before >16KB of filler so it falls outside the 4KB tail slice,
	// and a recent clipboard image inside the tail slice after a line boundary.
	const filler = JSON.stringify({ type: 'event_msg', payload: { type: 'agent_message', text: 'x'.repeat(20_000) } });
	const content = [...makePair(oldClip, pngOld), filler, ...makePair(tailClip, pngTail)].join('\n') + '\n';
	await writeFile(file, content, 'utf8');

	const restored = await restoreCodexClipboardImages(file, dir, { maxFullReadBytes: 8 * 1024, tailBytes: 4 * 1024 });
	assert.equal(restored, 1);
	await assert.rejects(readFile(oldClip));
	assert.deepEqual(await readFile(tailClip), pngTail);
});

test('createCodexImagePreparer deduplicates in-flight calls, memoizes by (file, mtimeMs, size), and bounds cache size', async t => {
	const dir = await mkdtemp(join(tmpdir(), 'codex-images-cache-'));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const fileA = join(dir, 'a.jsonl');
	const fileB = join(dir, 'b.jsonl');
	const fileC = join(dir, 'c.jsonl');
	await Promise.all([writeFile(fileA, 'a\n'), writeFile(fileB, 'b\n'), writeFile(fileC, 'c\n')]);

	let calls = 0;
	let releaseFirst!: () => void;
	const gate = new Promise<void>(resolve => { releaseFirst = resolve; });
	const preparer = createCodexImagePreparer(async file => {
		calls++;
		if (file === fileA && calls === 1) { await gate; }
		return 1;
	}, 2);

	// Concurrent calls on the same unchanged file deduplicate into a single scan
	const [p1, p2] = [preparer(fileA), preparer(fileA)];
	await new Promise(resolve => setTimeout(resolve, 15));
	assert.equal(calls, 1);
	releaseFirst();
	assert.deepEqual(await Promise.all([p1, p2]), [1, 1]);

	// Immediate repeat on unchanged (file, mtimeMs, size) is an O(1) cache hit
	assert.equal(await preparer(fileA), 0);
	assert.equal(calls, 1);

	// Appending to file changes size/mtimeMs -> invalidates cache and scans once
	await appendFile(fileA, 'more\n');
	assert.equal(await preparer(fileA), 1);
	assert.equal(calls, 2);

	// Filling beyond maxEntries=2 evicts oldest entry (fileA)
	assert.equal(await preparer(fileB), 1);
	assert.equal(await preparer(fileC), 1);
	assert.equal(calls, 4);
	assert.equal(await preparer(fileA), 1);
	assert.equal(calls, 5);
});
