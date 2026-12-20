/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { createReadStream } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import * as path from 'node:path';
import { buffer } from 'node:stream/consumers';
import { setTimeout as delay } from 'node:timers/promises';
import { createMultiStepTurnUsageAccumulator, type EngineTurnTokenUsage, normalizeProviderTokenUsage } from './usageTracker.ts';

interface DshEvent {
	type: string;
	data: {
		turn?: number;
		step?: number;
		usage?: unknown;
		message?: { source?: { model?: string } };
		stream?: { chunk?: { usage?: unknown } }[];
	};
}

export function parseDshTurnUsage(text: string): EngineTurnTokenUsage | undefined {
	const calls = new Map<string, EngineTurnTokenUsage>();
	let turn: number | undefined;
	let attempt = 0;
	for (const line of text.split('\n')) {
		if (!line) { continue; }
		const { type, data } = JSON.parse(line) as DshEvent;
		if (type === 'turn/start') {
			turn = data.turn;
		} else if (turn !== undefined && data?.turn === turn) {
			if (type === 'turn/end') {
				const usage = createMultiStepTurnUsageAccumulator();
				for (const [id, call] of calls) { usage.recordStep(id, call); }
				return usage.getAggregatedUsage();
			}
			if (type === 'llm/retry-started') { attempt++; }
			if (type === 'assistant/message' || type === 'assistant/attempt') {
				// DSH replaces the last usage sample for an attempt, including its stream echo.
				const sample = data.usage ?? data.stream?.findLast(event => event.chunk?.usage)?.chunk?.usage;
				const usage = normalizeProviderTokenUsage(sample, { model: data.message?.source?.model });
				if (usage) { calls.set(`${data.step}:${attempt}`, usage); }
			}
		}
	}
	return undefined;
}

/** DSH's ACP usage_update reports context occupancy only. Read just the new frames of this session. */
export async function beginDshTurnUsage(
	home: string,
	session: { id: string; cwd: string },
	decode: (bytes: Buffer) => Promise<string>,
): Promise<() => Promise<EngineTurnTokenUsage | undefined>> {
	// Mirror dsh-session-persistence-jsonl's project key. Never scan unrelated workspaces.
	const escape = (value: string) => value.replace(/[^A-Za-z0-9._-]/g, c => '~' + c.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0'));
	const key = escape(session.cwd.replace(/[\\/:]+/g, '-')).replace(/^-+/, '') || 'root';
	const id = escape(session.id).replace(/^\.{1,2}$/, dots => '~002E'.repeat(dots.length));
	const dir = path.join(home, 'sessions', `--${key.slice(0, 251)}--`, id);
	const findLog = async () => {
		const files = await readdir(dir).catch(() => []);
		const name = files.filter(f => /^session(?:\.v\d+)?\.jsonl(?:\.zstd)?$/.test(f))
			.sort((a, b) => b.localeCompare(a, 'en', { numeric: true }))[0];
		return name && path.join(dir, name);
	};
	const file = await findLog();
	const offset = file ? (await stat(file)).size : 0;
	return async () => {
		// turn/end is flushed asynchronously just before the ACP prompt settles.
		let previousSize = offset;
		for (const wait of [0, 25, 75, 150]) {
			if (wait) { await delay(wait); }
			const log = file || await findLog();
			if (!log) { continue; }
			const size = (await stat(log)).size;
			if (size <= previousSize) { continue; }
			previousSize = size;
			const bytes = await buffer(createReadStream(log, { start: offset, end: size - 1 }));
			const usage = parseDshTurnUsage(await decode(bytes));
			if (usage) { return usage; }
		}
		return undefined;
	};
}
