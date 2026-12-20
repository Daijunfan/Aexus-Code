/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { restoreCodexClipboardImages } from '../src/codexImages.ts';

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
