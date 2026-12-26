/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { createReadStream } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { createInterface } from 'node:readline';

type Part = { type: string; text?: string; path?: string; image_url?: string };

export const LARGE_CODEX_ROLLOUT_THRESHOLD_BYTES = 32 * 1024 * 1024;
export const LARGE_CODEX_ROLLOUT_TAIL_BYTES = 16 * 1024 * 1024;

export interface RestoreCodexClipboardImagesOptions {
	readonly maxFullReadBytes?: number;
	readonly tailBytes?: number;
}

export interface CodexImagePreparer {
	(file: string): Promise<number>;
	clear(): void;
}

// A localImage in thread/read can point at an expired clipboard PNG. Codex
// stores the original name immediately before its bytes in the user input.
// Require the same local path in the matching completed message as well.
export async function restoreCodexClipboardImages(
	file: string,
	tempDir = os.tmpdir(),
	options?: RestoreCodexClipboardImagesOptions,
): Promise<number> {
	const stat = await fs.stat(file).catch(() => undefined);
	if (!stat || !stat.isFile()) { return 0; }
	const maxFullReadBytes = options?.maxFullReadBytes ?? LARGE_CODEX_ROLLOUT_THRESHOLD_BYTES;
	const tailBytes = options?.tailBytes ?? LARGE_CODEX_ROLLOUT_TAIL_BYTES;
	const start = stat.size > maxFullReadBytes ? Math.max(0, stat.size - tailBytes) : 0;
	const root = await fs.realpath(tempDir);
	const input = start > 0 ? createReadStream(file, { start }) : createReadStream(file);
	const lines = createInterface({ input, crlfDelay: Infinity });
	const captured = new Map<string, string>();
	let restored = 0;
	let skipFirstPartialLine = start > 0;
	try {
		for await (const line of lines) {
			if (skipFirstPartialLine) { skipFirstPartialLine = false; continue; }
			const head = line.slice(0, 240);
			if (head.includes('"type":"task_started"')) { captured.clear(); continue; }
			const user = head.includes('"response_item"') && head.includes('"role":"user"');
			if (user) { captured.clear(); }
			if (!user && (!captured.size || !head.includes('"event_msg"'))) { continue; }
			if (!line.includes('codex-clipboard-')) { continue; }
			let payload;
			try { payload = JSON.parse(line).payload; } catch { continue; }
			if (user && payload?.type === 'message' && payload.role === 'user') {
				const parts: Part[] = payload.content ?? [];
				for (let i = 1; i < parts.length; i++) {
					const image = parts[i];
					const marker = parts[i - 1];
					if (image.type !== 'input_image' || marker.type !== 'input_text' || !image.image_url?.startsWith('data:image/png;base64,')) { continue; }
					const target = /^<image name=\[Image #\d+\] path="([^"]+)">$/.exec(marker.text ?? '')?.[1];
					if (target && /^codex-clipboard-[0-9a-f-]{36}\.png$/i.test(path.basename(target))) {
						captured.set(target, image.image_url);
					}
				}
			} else if (payload?.type === 'item_completed' && payload.item?.type === 'UserMessage') {
				for (const item of payload.item.content as Part[]) {
					const target = item.path;
					if (item.type !== 'local_image' || !target || !path.isAbsolute(target)) { continue; }
					const data = captured.get(target);
					if (!data || await fs.realpath(path.dirname(target)).catch(() => '') !== root) { continue; }
					const dest = path.join(root, path.basename(target));
					if (await fs.lstat(dest).catch(() => undefined)) { continue; }
					const bytes = Buffer.from(data.slice('data:image/png;base64,'.length), 'base64');
					if (bytes.toString('hex', 0, 8) !== '89504e470d0a1a0a') { continue; }
					try {
						await fs.writeFile(dest, bytes, { flag: 'wx', mode: 0o600 });
						restored++;
					} catch (error) {
						if ((error as NodeJS.ErrnoException).code !== 'EEXIST') { throw error; }
					}
				}
				captured.clear();
			}
		}
	} finally {
		lines.close();
		input.destroy();
	}
	return restored;
}

export function createCodexImagePreparer(
	restore: (file: string) => Promise<number> = file => restoreCodexClipboardImages(file),
	maxEntries = 64,
): CodexImagePreparer {
	const completed = new Map<string, { readonly mtimeMs: number; readonly size: number }>();
	const inFlight = new Map<string, Promise<number>>();
	const limit = Math.max(1, maxEntries);

	const prepare = (async (file: string): Promise<number> => {
		const stat = await fs.stat(file).catch(() => undefined);
		if (!stat || !stat.isFile()) { return 0; }
		const prev = completed.get(file);
		if (prev && prev.mtimeMs === stat.mtimeMs && prev.size === stat.size) {
			completed.delete(file);
			completed.set(file, prev);
			return 0;
		}
		const flightKey = `${file}\0${stat.mtimeMs}\0${stat.size}`;
		const running = inFlight.get(flightKey);
		if (running) { return running; }
		const promise = restore(file).then(count => {
			completed.delete(file);
			completed.set(file, { mtimeMs: stat.mtimeMs, size: stat.size });
			while (completed.size > limit) {
				const oldest = completed.keys().next().value;
				if (oldest === undefined) { break; }
				completed.delete(oldest);
			}
			return count;
		}).finally(() => {
			inFlight.delete(flightKey);
		});
		inFlight.set(flightKey, promise);
		return promise;
	}) as CodexImagePreparer;

	prepare.clear = () => {
		completed.clear();
		inFlight.clear();
	};
	return prepare;
}
