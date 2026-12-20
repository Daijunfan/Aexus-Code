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

export class AntigravityTranscript {
	readonly entries: HistoryEntry[] = [];
	lastModel?: string;
	progress: SessionProgress = {};
	private offset = 0;
	private newWorkBlock = true;
	private readonly names = new Map<string, string>();

	private readonly owner?: string;
	constructor(owner?: string) { this.owner = owner; }

	// Native tool results follow the planner's ordered calls. Keep the display
	// summary only, never the shell command, its arguments or the result body.
	private taskEvent(step: AgyTranscriptStep): void {
		const text = step.content ?? '';
		if (step.source === 'MODEL' && step.type === 'PLANNER_RESPONSE' && step.step_index !== undefined) {
			for (const [index, call] of (step.tool_calls ?? []).entries()) {
				if (call.name !== 'run_command') { continue; }
				const name = argument(call.args?.toolSummary);
				if (typeof name === 'string' && name.trim()) {
					this.names.set(`${this.owner}/task-${step.step_index + index + 1}`, name.trim());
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
		this.entries.push({ id: `event-${this.entries.length}`, role: 'assistant', text: '', task: { id: task, name, status } });
	}

	append(raw: string): void {
		for (const line of raw.split('\n')) {
			if (!line) { continue; }
			let step: AgyTranscriptStep;
			try { step = JSON.parse(line); } catch { continue; }
			if (this.owner) { this.taskEvent(step); }
			const id = `step-${step.step_index ?? this.entries.length}`;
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
				if (text || entry.images || entry.files) { this.entries.push(entry); }
			} else if (step.type === 'PLANNER_RESPONSE') {
				if (step.model?.trim()) { this.lastModel = step.model.trim(); }
				if (step.content?.trim()) { this.entries.push({ id, role: 'assistant', text: step.content.trim() }); }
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
				this.names.clear();
				this.progress = {};
				this.newWorkBlock = true;
				this.lastModel = undefined;
				this.offset = 0;
			}
			const bytes = Buffer.allocUnsafe(size - this.offset);
			const { bytesRead } = await handle.read(bytes, 0, bytes.length, this.offset);
			const data = bytes.subarray(0, bytesRead);
			let end = data.length;
			if (data.at(-1) !== 10) {
				const boundary = data.lastIndexOf(10) + 1;
				try { JSON.parse(data.subarray(boundary).toString()); } catch { end = boundary; }
			}
			const previous = this.entries.length;
			this.append(data.toString('utf8', 0, end));
			this.offset += end;
			return reset || this.entries.length !== previous ? this.entries : undefined;
		} finally { await handle.close(); }
	}
}
