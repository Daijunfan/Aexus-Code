/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { after, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const root = await mkdtemp(path.join(tmpdir(), 'ade-acp-rename-'));
after(() => rm(root, { recursive: true, force: true }));
const shim = path.join(root, 'vscode.cjs');
await writeFile(shim, 'exports.EventEmitter = class { dispose() {} }; exports.CancellationError = Error; exports.l10n = { t: s => s };');
await build({
	entryPoints: ['acp', 'engineProcess'].map(name => path.resolve(import.meta.dirname, '../src', name + '.ts')),
	alias: { vscode: shim }, platform: 'node', format: 'cjs', bundle: true, outdir: root,
});
const { ClineRuntime, DshRuntime, antigravityAnnotation } = (await import(pathToFileURL(path.join(root, 'acp.js')).href)).default;
const token = { isCancellationRequested: false, onCancellationRequested: () => ({ dispose() { } }) };
const session = { id: 'test-id', cwd: root, label: 'old' };

test('Cline verifies the exact native title and ID after history update', { skip: process.platform === 'win32' }, async t => {
	const cli = path.join(root, 'cline');
	await writeFile(cli, `#!/usr/bin/env node
const fs = require('node:fs'), assert = require('node:assert/strict');
const [command, mode, flag, id, title] = process.argv.slice(2);
const file = __filename + '.json';
assert.equal(command, 'history');
if (mode === 'update') {
	assert.equal(flag, '--session-id');
	fs.writeFileSync(file, JSON.stringify([{ sessionId: id, metadata: { title: title.slice('--title='.length) } }]));
} else {
	assert.equal(mode, '--json');
	console.log(fs.readFileSync(file, 'utf8'));
}
`, { mode: 0o700 });
	const engine = new ClineRuntime(cli);
	t.after(() => engine.dispose());
	const title = '--中文 "quoted" & ' + '长'.repeat(100);
	await engine.rename(session, title, token);
	assert.equal(engine.knownSessions.get(session.id).label, title);
	for (const saved of [{ sessionId: 'other', metadata: { title: 'new' } }, { sessionId: session.id, metadata: { title: 'old' } }]) {
		engine.fetchHistoryItems = async () => [saved];
		await assert.rejects(engine.rename(session, 'new', token), /did not save/);
	}
	assert.equal(engine.knownSessions.get(session.id).label, title);
});

test('DSH never closes a running turn to rename it, even if its native ID changes', async t => {
	const engine = new DshRuntime('unused');
	t.after(() => engine.dispose());
	let closed = false;
	engine.closeSession = async () => { closed = true; };
	const gate = Promise.withResolvers<void>();
	engine.ensureClientSlot = async () => { await gate.promise; throw new Error('end test turn'); };
	const active = { ...session };
	const sending = engine.send(active, 'test', {}, token);
	active.id = 'materialized';
	await assert.rejects(engine.rename({ ...active }, 'new', token), /still running/);
	gate.resolve();
	await assert.rejects(sending, /end test turn/);
	await assert.rejects(engine.rename({ ...active, unmaterialized: true }, 'new', token), /no native session/);
	await assert.rejects(engine.rename(active, 'new', { ...token, isCancellationRequested: true }));
	assert.equal(closed, false);
	assert.equal(engine.knownSessions.size, 0);
});

test('Antigravity edits only the native annotation title and preserves other fields', () => {
	const title = '中文 "测试" $& / \\';
	const rest = 'last_user_view_time:{seconds:30}';
	const next = 'title:' + JSON.stringify(title);
	assert.equal(antigravityAnnotation('', title), next + '\n');
	assert.equal(antigravityAnnotation(rest, title), next + '\n' + rest);
	assert.equal(antigravityAnnotation('title:"old \\"name\\"" ' + rest, title), next + ' ' + rest);
	assert.throws(() => antigravityAnnotation('title:"unterminated', title));
});
