/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

test('Claude and Pi send native image blocks and restore image-only and mixed turns', async t => {
	const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'ade-image-test-'));
	const disposables: Array<() => void> = [];
	t.after(async () => {
		for (const dispose of disposables.splice(0)) { dispose(); }
		if (process.platform === 'win32') { await new Promise(resolve => setTimeout(resolve, 150)); }
		fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
	});
	for (const key of ['HOME', 'USERPROFILE', 'CLAUDE_CONFIG_DIR', 'PI_CODING_AGENT_DIR']) {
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
	await build({
		stdin: {
			contents: 'export { ClaudeRuntime, encodeClaudeProjectSlug } from "./claude.ts"; export { PiRuntime } from "./pi.ts";',
			resolveDir: path.resolve(import.meta.dirname, '../src'),
		},
		alias: { vscode: shim }, define: { __dirname: JSON.stringify(cwd) }, bundle: true, platform: 'node', format: 'esm', outfile,
	});
	const { ClaudeRuntime, PiRuntime, encodeClaudeProjectSlug } = await import(pathToFileURL(outfile).href);
	fs.writeFileSync(path.join(cwd, 'engineProcess.js'), `
		process.on('message', msg => { if (msg && msg.type === 'terminate') { process.exit(0); } });
		process.on('disconnect', () => process.exit(0));
		process.channel?.unref();
		const send = event => console.log(JSON.stringify(event));
		require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
			const packet = JSON.parse(line);
			if (packet.type === 'user' || packet.type === 'prompt') {
				require('node:fs').writeFileSync('packet.json', line);
			}
			if (packet.type === 'user') {
				send({ type: 'result', subtype: 'success', result: 'OK' });
				process.stdin.destroy();
			} else {
				send({ type: 'response', command: packet.type, id: packet.id, success: true, data: {} });
				if (packet.type === 'prompt') { send({ type: 'agent_end', messages: [] }); send({ type: 'agent_settled' }); }
			}
		});
	`);
	const token = { isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }) };
	const images = ['data:image/png;base64,AA==', 'data:image/jpeg;base64,AQ=='];
	const attachments = images.map((image, i) => {
		const filePath = path.join(cwd, String(i));
		fs.writeFileSync(filePath, Buffer.from([i]));
		return { kind: 'image', filePath, mimeType: image.slice(5, image.indexOf(';')) };
	});
	for (const Runtime of [ClaudeRuntime, PiRuntime]) {
		const engine = new Runtime('fixture');
		disposables.push(() => engine.dispose());
		const claude = Runtime === ClaudeRuntime;
		const file = path.join(cwd, engine.id + '.jsonl');
		const session = { ...await engine.create(cwd), file };
		const turns = [];
		for (const text of ['', '看两张图\n\nAttached files:\n/docs/readme.md']) {
			const files = text ? [...attachments, { kind: 'file', filePath: '/docs/readme.md' }] : attachments;
			await engine.send(session, text, { markdown() {}, progress() {} }, token, { attachments: files, timeoutMs: 5000 });
			const packet = JSON.parse(fs.readFileSync(path.join(cwd, 'packet.json'), 'utf8'));
			const content = claude ? packet.message.content : [{ type: 'text', text: packet.message }, ...packet.images];
			assert.deepEqual(content.filter(p => p.type === 'text').map(p => p.text), text || !claude ? [text] : []);
			if (!claude) {
				const pending = await engine.history(session, token);
				assert.deepEqual(pending.at(-1), { role: 'user', text, images });
				content[0].text += '\n\n[Image: original 2000x1000, displayed at 1000x500. Multiply coordinates by 2.00 to map to original image.]';
			}
			const message = { role: 'user', content };
			turns.push(claude ? { type: 'user', message } : { type: 'message', message });
		}
		fs.writeFileSync(file, turns.map(turn => JSON.stringify(turn)).join('\n'));
		const reopened = new Runtime('fixture');
		disposables.push(() => reopened.dispose());
		const history = await reopened.history(session, token);
		assert.deepEqual(history.map(({ text, images }) => [text, images]), [['', images], ['看两张图\n\nAttached files:\n/docs/readme.md', images]]);
		if (claude) {
			const project = path.join(cwd, 'projects', encodeClaudeProjectSlug(cwd));
			fs.mkdirSync(project, { recursive: true });
			turns[0].message.content[0].source.data = 'A'.repeat(128 * 1024);
			fs.writeFileSync(path.join(project, session.id + '.jsonl'), JSON.stringify({ cwd, sessionId: session.id, ...turns[0] }));
			assert.equal((await reopened.list(token, cwd))[0]?.id, session.id);
		}
	}
});
