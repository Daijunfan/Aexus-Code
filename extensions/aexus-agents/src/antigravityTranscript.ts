/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as fs from 'node:fs/promises';
import type { HistoryEntry } from './runtime';
import type { SessionProgress } from './sessionActivity';
import { addHistoryAttachment } from './acpHistory.ts';

interface AgyTranscriptStep {
	model?: string;
	media?: { mime_type?: string; uri?: string }[];
	step_index?: number;
	source?: string;
	status?: string;
	type?: string;
	content?: string;
	created_at?: string;
	tool_calls?: { name: string; args: Record<string, unknown> }[];
}

export function planSteps(entries: unknown): SessionProgress['steps'] {
	if (!Array.isArray(entries)) { return undefined; }
	return entries.flatMap(entry => {
		const title = entry?.title ?? entry?.content;
		if (typeof title !== 'string' || !title.trim()) { return []; }
		const status = entry.status === 'completed' || entry.status === 'done' ? 'done'
			: entry.status === 'in_progress' ? 'in_progress' : 'pending';
		return [{ title: title.trim(), status }];
	});
}

// The native transcript encodes each tool argument independently as JSON.
function argument(value: unknown): unknown {
	if (typeof value !== 'string') { return value; }
	try { return JSON.parse(value); } catch { return value; }
}

const MAX_TRANSCRIPT_ENTRIES = 200;
const MAX_TASK_NAMES = 256;
const TRANSCRIPT_CHUNK_BYTES = 512 * 1024;

export class AntigravityTranscript {
	readonly entries: HistoryEntry[] = [];
	lastModel?: string;
	progress: SessionProgress = {};
	private offset = 0;
	private totalEntriesSeen = 0;
	private newWorkBlock = true;
	private readonly names = new Map<string, string>();

	private readonly owner?: string;
	constructor(owner?: string) { this.owner = owner; }

	private pushEntry(entry: HistoryEntry): void {
		this.totalEntriesSeen++;
		this.entries.push(entry);
		if (this.entries.length > MAX_TRANSCRIPT_ENTRIES) {
			this.entries.splice(0, this.entries.length - MAX_TRANSCRIPT_ENTRIES);
		}
	}

	// Native tool results follow the planner's ordered calls. Keep the display
	// summary only, never the shell command, its arguments or the result body.
	private taskEvent(step: AgyTranscriptStep): void {
		const text = step.content ?? '';
		if (step.source === 'MODEL' && step.type === 'PLANNER_RESPONSE' && step.step_index !== undefined) {
			for (const [index, call] of (step.tool_calls ?? []).entries()) {
				if (call.name !== 'run_command') { continue; }
				const name = argument(call.args?.toolSummary);
				if (typeof name === 'string' && name.trim()) {
					const taskKey = `${this.owner}/task-${step.step_index + index + 1}`;
					if (this.names.has(taskKey)) { this.names.delete(taskKey); }
					this.names.set(taskKey, name.trim());
					while (this.names.size > MAX_TASK_NAMES) {
						const oldest = this.names.keys().next().value;
						if (oldest === undefined) { break; }
						this.names.delete(oldest);
					}
				}
			}
			return;
		}
		let task: string | undefined;
		let status: string | undefined;
		if (step.source === 'MODEL' && step.type === 'GENERIC' && step.status === 'DONE') {
			const result = /^Task: ([\w-]+\/task-\d+)\r?\nStatus: ([A-Z_]+)$/m.exec(text);
			task = result?.[1];
			status = result?.[2];
		} else if (step.source === 'SYSTEM' && step.type === 'SYSTEM_MESSAGE') {
			const result = /^\[Message\] timestamp=\S+ sender=([\w-]+\/task-\d+) priority=\S+ content=Task id "\1" (finished|was canceled|failed)\b/m.exec(text);
			task = result?.[1];
			status = result?.[2];
		}
		if (!task || !status || !task.startsWith(this.owner + '/')) { return; }
		const name = this.names.get(task) || task.slice(task.indexOf('/') + 1);
		this.pushEntry({ id: `event-${this.totalEntriesSeen}`, role: 'assistant', text: '', task: { id: task, name, status } });
	}

	append(raw: string): void {
		for (const line of raw.split('\n')) {
			if (!line) { continue; }
			let step: AgyTranscriptStep;
			try { step = JSON.parse(line); } catch { continue; }
			if (this.owner) { this.taskEvent(step); }
			const id = `step-${step.step_index ?? this.totalEntriesSeen}`;
			const at = Date.parse(step.created_at ?? '');
			const startedAt = Number.isFinite(at) ? at : undefined;
			if (step.type === 'USER_INPUT' && step.source === 'USER_EXPLICIT') {
				this.progress = { startedAt };
				this.newWorkBlock = true;
				const rawText = typeof step.content === 'string' ? step.content : '';
				const unwrapped = rawText.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/);
				const text = (unwrapped ? unwrapped[1] : rawText).trim();
				const entry: HistoryEntry = { id, role: 'user', text };
				for (const media of step.media ?? []) {
					addHistoryAttachment(entry, media.uri, media.mime_type);
				}
				if (text || entry.images || entry.files) { this.pushEntry(entry); }
			} else if (step.type === 'PLANNER_RESPONSE') {
				if (step.model?.trim()) { this.lastModel = step.model.trim(); }
				if (step.content?.trim()) { this.pushEntry({ id, role: 'assistant', text: step.content.trim() }); }
				if (step.source !== 'MODEL') { continue; }
				// Focus text may change many times within one continuous tool chain.
				// A fresh chain starts after the last visible assistant paragraph.
				if (step.content?.trim()) { this.newWorkBlock = true; }
				if (this.newWorkBlock && step.tool_calls?.length && startedAt) {
					this.progress.startedAt = startedAt;
					this.newWorkBlock = false;
				}
				for (const call of step.tool_calls ?? []) {
					if (call.name === 'update_steps') {
						const steps = planSteps(argument(call.args?.steps));
						if (steps) { this.progress.steps = steps; }
					} else if (call.name === 'update_focus') {
						const focus = argument(call.args?.focus);
						if (typeof focus === 'string' && focus.trim() !== this.progress.focus) {
							this.progress.focus = focus.trim();
						}
					}
				}
			}
		}
	}

	// The initial history read already visits older plans that have scrolled
	// outside the activity index's tail. Thereafter only read appended records.
	async read(file: string): Promise<HistoryEntry[] | undefined> {
		const handle = await fs.open(file, 'r');
		try {
			const { size } = await handle.stat();
			if (size === this.offset) { return; }
			const reset = size < this.offset;
			if (reset) {
				this.entries.length = 0;
				this.totalEntriesSeen = 0;
				this.names.clear();
				this.progress = {};
				this.newWorkBlock = true;
				this.lastModel = undefined;
				this.offset = 0;
			}
			const previousTotal = this.totalEntriesSeen;
			const buf = Buffer.allocUnsafe(Math.min(TRANSCRIPT_CHUNK_BYTES, Math.max(1, size - this.offset)));
			while (this.offset < size) {
				const toRead = Math.min(buf.length, size - this.offset);
				const { bytesRead } = await handle.read(buf, 0, toRead, this.offset);
				if (bytesRead <= 0) { break; }
				const data = buf.subarray(0, bytesRead);
				const atEof = this.offset + bytesRead >= size;
				let end = data.length;
				if (data.at(-1) !== 10) {
					const boundary = data.lastIndexOf(10) + 1;
					if (boundary > 0) {
						if (!atEof) {
							end = boundary;
						} else {
							try { JSON.parse(data.subarray(boundary).toString('utf8')); } catch { end = boundary; }
						}
					} else if (!atEof) {
						// Single JSONL line exceeds chunk size: read until next newline/EOF in one bounded slice.
						const lineEnd = await this.findLineEnd(handle, this.offset + bytesRead, size);
						const lineLen = lineEnd - this.offset;
						if (lineLen > 0 && lineLen <= 8 * 1024 * 1024) {
							const lineBuf = Buffer.allocUnsafe(lineLen);
							const res = await handle.read(lineBuf, 0, lineLen, this.offset);
							this.append(lineBuf.toString('utf8', 0, res.bytesRead));
							this.offset += res.bytesRead;
							continue;
						}
						this.offset = lineEnd;
						continue;
					} else {
						try { JSON.parse(data.toString('utf8')); } catch { break; }
					}
				}
				if (end <= 0) { break; }
				this.append(data.toString('utf8', 0, end));
				this.offset += end;
			}
			return reset || this.totalEntriesSeen !== previousTotal ? this.entries : undefined;
		} finally { await handle.close(); }
	}

	private async findLineEnd(handle: fs.FileHandle, fromOffset: number, fileSize: number): Promise<number> {
		const probe = Buffer.allocUnsafe(64 * 1024);
		let pos = fromOffset;
		while (pos < fileSize) {
			const toRead = Math.min(probe.length, fileSize - pos);
			const { bytesRead } = await handle.read(probe, 0, toRead, pos);
			if (bytesRead <= 0) { return fileSize; }
			const nl = probe.subarray(0, bytesRead).indexOf(10);
			if (nl >= 0) { return pos + nl + 1; }
			pos += bytesRead;
		}
		return fileSize;
	}
}
