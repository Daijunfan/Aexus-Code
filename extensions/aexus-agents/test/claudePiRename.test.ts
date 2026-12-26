/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const token = { isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }) };

test('Claude and Pi rename existing native sessions without replacing history', async t => {
	const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ade-rename-')));
	const disposables: Array<() => void> = [];
	t.after(async () => {
		for (const dispose of disposables.splice(0)) { dispose(); }
		if (process.platform === 'win32') { await new Promise(resolve => setTimeout(resolve, 150)); }
		fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
	});
	for (const key of ['HOME', 'USERPROFILE', 'CLAUDE_CONFIG_DIR', 'PI_CODING_AGENT_DIR', 'CODEX_HOME', 'XDG_DATA_HOME', 'LOCALAPPDATA']) {
		const old = process.env[key];
		process.env[key] = cwd;
		t.after(() => { if (old === undefined) { delete process.env[key]; } else { process.env[key] = old; } });
	}
	const shim = path.join(cwd, 'vscode.mjs');
	fs.writeFileSync(shim, `
		export const window = {}, Uri = {};
		export const workspace = { getConfiguration: () => ({ get: (_, fallback) => fallback }) };
		export const l10n = { t: s => s };
		export class CancellationError extends Error {}
	`);
	const outfile = path.join(cwd, 'runtimes.mjs');
	const src = path.resolve(import.meta.dirname, '../src');
	await build({
		stdin: {
			contents: `
				export { ClaudeRuntime } from "./claude.ts";
				export { PiRuntime } from "./pi.ts";
				export { encodeClaudeProjectSlug, encodePiProjectSlug } from "./cloudTransport.ts";
				export { scanRemoteHostSessionsFast } from "./fastSessionScan.ts";
			`,
			resolveDir: src,
		},
		alias: { vscode: shim }, define: { __dirname: JSON.stringify(cwd) }, bundle: true, platform: 'node', format: 'esm', outfile,
	});
	const { ClaudeRuntime, PiRuntime, encodeClaudeProjectSlug, encodePiProjectSlug, scanRemoteHostSessionsFast } = await import(pathToFileURL(outfile).href);
	const piScript = path.join(cwd, 'pi.cjs');
	fs.writeFileSync(piScript, `#!/usr/bin/env node
		const fs = require('node:fs');
		const file = process.argv[process.argv.indexOf('--session') + 1];
		require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
			const { id, type, name } = JSON.parse(line);
			const success = type === 'set_session_name' && name !== 'reject';
			if (success && name !== 'memory-only') {
				const parentId = JSON.parse(fs.readFileSync(file, 'utf8').trim().split('\\n').at(-1)).id;
				fs.appendFileSync(file, JSON.stringify({ type: 'session_info', id: 'new-id', parentId, name }) + '\\n');
			}
			console.log(JSON.stringify({ type: 'response', id, command: type, success }));
		});
	`, { mode: 0o700 });
	let pi = piScript;
	if (process.platform === 'win32') {
		pi = path.join(cwd, 'pi.cmd');
		fs.writeFileSync(pi, `"${process.execPath}" "${piScript}" %*\n`);
	}
	await build({ entryPoints: [path.join(src, 'engineProcess.ts')], bundle: true, platform: 'node', outfile: path.join(cwd, 'engineProcess.js') });
	const title = '本机 "O\'Reilly" $HOME 🪐';
	const remoteTitle = '远端 ' + title;
	const sshExecutable = path.join(cwd, 'ssh-fixture');
	fs.writeFileSync(sshExecutable, '#!/bin/sh\nfor arg do command=$arg; done\nexec sh -c "$command"\n', { mode: 0o700 });
	const target = { authority: 'fixture', alias: 'fixture', os: 'linux', remoteHome: cwd, sshExecutable };
	for (const Runtime of [ClaudeRuntime, PiRuntime]) {
		const claude = Runtime === ClaudeRuntime;
		const id = randomUUID();
		const root = claude ? path.join(cwd, 'projects', encodeClaudeProjectSlug(cwd)) : path.join(cwd, 'sessions', encodePiProjectSlug(cwd));
		fs.mkdirSync(root, { recursive: true });
		const file = path.join(root, id + '.jsonl');
		const message = { role: 'user', content: 'initial question' };
		const entries = claude
			? [{ type: 'user', cwd, sessionId: id, message }, { type: 'custom-title', customTitle: 'old', sessionId: id }]
			: [{ type: 'session', version: 3, cwd, id }, { type: 'message', id: 'user', message }, { type: 'session_info', name: 'old', id: 'old-id', parentId: 'user' }];
		const initial = [...entries, ...Array.from({ length: 170 }, (_, i) => ({ type: 'custom', id: String(i), data: 'x'.repeat(1024) }))]
			.map(e => JSON.stringify(e)).join('\n') + (claude ? '' : '\n');
		fs.writeFileSync(file, initial);
		const runtime = new Runtime(pi);
		disposables.push(() => runtime.dispose());
		const session = { id, cwd, file, label: 'old' };
		assert.equal((await runtime.list(token, cwd))[0].label, 'old');
		await assert.rejects(runtime.rename({ ...session, id: randomUUID() }, title, token));
		await assert.rejects(runtime.rename(session, title, { ...token, isCancellationRequested: true }));
		await assert.rejects(runtime.rename(session, ' ', token));
		if (!claude) {
			await assert.rejects(runtime.rename(session, 'reject', token), /could not rename/);
			await assert.rejects(runtime.rename(session, 'memory-only', token), /did not save/);
		}
		assert.equal(fs.readFileSync(file, 'utf8'), initial);
		await runtime.rename({ ...session, file: undefined }, title, token);
		const content = fs.readFileSync(file, 'utf8');
		assert.ok(content.startsWith(initial));
		const entry = JSON.parse(content.trimEnd().split('\n').at(-1)!);
		if (claude) {
			assert.deepEqual(entry, { type: 'custom-title', customTitle: title, sessionId: id });
		} else {
			assert.equal(entry.parentId, '169');
			assert.equal(entry.name, title);
		}
		assert.equal((await runtime.list(token, cwd))[0].label, title);
		if (process.platform !== 'win32') {
			const remote = new Runtime(pi, target);
			disposables.push(() => remote.dispose());
			await remote.rename(session, remoteTitle, token);
			assert.equal((await remote.list(token, cwd))[0].label, remoteTitle);
			assert.equal((await runtime.list(token, cwd))[0].label, remoteTitle);
		}
	}
	if (process.platform !== 'win32') {
		const scan = await scanRemoteHostSessionsFast(target, { maxPerEngine: 5, timeoutMs: 10_000 });
		assert.deepEqual(scan.items.map(item => [item.engine, item.label]), [['claude', remoteTitle], ['pi', remoteTitle]]);
	}
});
