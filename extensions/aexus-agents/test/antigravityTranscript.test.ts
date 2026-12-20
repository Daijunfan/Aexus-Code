/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'node:assert/strict';
import { appendFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { AntigravityTranscript, planSteps } from '../src/antigravityTranscript.ts';

const at = '2026-12-13T05:51:09Z';
const steps = [{ title: 'A', status: 'done' }, { title: 'B', status: 'in_progress' }, { title: 'C', status: 'pending' }];
function row(fields: object): string {
	return JSON.stringify({ source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: at, ...fields }) + '\n';
}

test('Antigravity retains a plan outside the live tail and counts one continuous work interval', async t => {
	const folder = await mkdtemp(join(tmpdir(), 'aexus-transcript-'));
	t.after(() => rm(folder, { recursive: true, force: true }));
	const file = join(folder, 'transcript.jsonl');
	const transcript = new AntigravityTranscript('owner');
	await writeFile(file, row({ source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'Test' })
		+ row({ tool_calls: [{ name: 'update_steps', args: { steps: JSON.stringify(steps) } }] })
		+ row({ type: 'GENERIC', content: 'x'.repeat(350_000) })
		+ row({ content: 'First paragraph.' }) + row({ content: 'Second paragraph.' })
		+ row({ tool_calls: [{ name: 'update_focus', args: { focus: '"Checking"' } }] }));
	assert.equal((await transcript.read(file))?.length, 3);
	assert.equal(await transcript.read(file), undefined);
	assert.deepEqual(transcript.progress, { steps, focus: 'Checking', startedAt: Date.parse(at) });
	const next = Buffer.from(row({ created_at: '2026-12-13T05:59:40Z', tool_calls: [{ name: 'update_focus', args: { focus: '"复查"' } }] }));
	const cut = next.indexOf('复') + 1;
	await appendFile(file, next.subarray(0, cut));
	assert.equal(await transcript.read(file), undefined);
	assert.equal(transcript.progress.focus, 'Checking');
	await appendFile(file, next.subarray(cut));
	assert.equal(await transcript.read(file), undefined);
	assert.deepEqual(transcript.progress, { steps, focus: '复查', startedAt: Date.parse(at) });
	await appendFile(file, row({ source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'New request' }));
	assert.equal((await transcript.read(file))?.length, 4);
	assert.equal(transcript.progress.steps, undefined);
	await writeFile(file, row({ content: 'Replacement' }));
	assert.equal((await transcript.read(file))?.length, 1);
});

test('Task milestones expose their name and status only inside the owning UI history', () => {
	const raw = row({ step_index: 41, tool_calls: [{ name: 'run_command', args: { toolSummary: '"Reviewer"', CommandLine: 'private' } }] })
		+ row({ type: 'GENERIC', content: 'Task: owner/task-42\nStatus: RUNNING\nLog: private' })
		+ row({ source: 'SYSTEM', type: 'SYSTEM_MESSAGE', content: '[Message] timestamp=now sender=owner/task-42 priority=HIGH content=Task id "owner/task-42" finished with result: private' });
	const open = new AntigravityTranscript('owner');
	open.append(raw);
	assert.deepEqual(open.entries.map(e => e.task?.status), ['RUNNING', 'finished']);
	assert.equal(open.entries[0].task?.name, 'Reviewer');
	assert.ok(!JSON.stringify(open.entries).includes('private'));
	for (const owner of ['other', undefined]) {
		const history = new AntigravityTranscript(owner);
		history.append(raw);
		assert.deepEqual(history.entries, []);
	}
});

test('ACP plans preserve native order, done status and clear semantics', () => {
	assert.deepEqual(planSteps([{ content: 'A', status: 'completed' }, { content: 'B', status: 'in_progress' }, { content: 'C', status: 'pending' }]), steps);
	assert.deepEqual(planSteps([]), []);
	assert.equal(planSteps('text'), undefined);
});
