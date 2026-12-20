/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { after, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const root = await mkdtemp(path.join(tmpdir(), 'ade-kilo-rename-'));
after(() => rm(root, { recursive: true, force: true }));
const shim = path.join(root, 'vscode.cjs');
await writeFile(shim, 'exports.EventEmitter = class { dispose() {} }; exports.CancellationError = Error; exports.l10n = { t: s => s };');
const outfile = path.join(root, 'kilo.cjs');
await build({
	entryPoints: [path.resolve(import.meta.dirname, '../src/kilo.ts')],
	alias: { vscode: shim }, platform: 'node', format: 'cjs', bundle: true, outfile,
});
const { KiloRuntime, OpenCodeRuntime } = (await import(pathToFileURL(outfile).href)).default;
const token = { isCancellationRequested: false, onCancellationRequested: () => ({ dispose() { } }) };
const session = { id: 'ses_test', cwd: '/work/目录 & #1', label: 'old', provisional: true };
const title = '改名 «a & b» / 1';

for (const Engine of [KiloRuntime, OpenCodeRuntime]) {
	test(Engine.name + ' renames a materialized draft and reads it back from the same server', async t => {
		const engine = new Engine('unused', Engine === OpenCodeRuntime ? { os: 'linux' } : undefined);
		t.after(() => engine.dispose());
		const requests: unknown[] = [];
		const server = createServer(async (req, res) => {
			const url = new URL(req.url!, 'http://localhost');
			let body = '';
			for await (const chunk of req) { body += chunk; }
			requests.push([req.method, url.pathname, url.searchParams.get('directory'), body && JSON.parse(body)]);
			res.end(JSON.stringify({ id: session.id, directory: session.cwd, title }));
		});
		await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
		t.after(() => { server.close(); });
		const address = server.address();
		assert.ok(address && typeof address !== 'string');
		engine.sessionServerKeys.set(session.id, 'existing-server');
		engine.getEndpoint = async (key: string) => {
			assert.equal(key, 'existing-server');
			return { url: 'http://127.0.0.1:' + address.port, password: '' };
		};
		await engine.rename({ ...session }, title, token);
		assert.deepEqual(requests, [
			['PATCH', '/session/ses_test', session.cwd, { title }],
			['GET', '/session/ses_test', session.cwd, ''],
		]);
		assert.equal(engine.knownSessions.get(session.id).label, title);
	});

	test(Engine.name + ' rejects unsaved or mismatched titles, missing sessions and cancellation', async t => {
		const engine = new Engine('unused');
		t.after(() => engine.dispose());
		let writes = 0;
		let saved = { id: session.id, title: 'old' };
		engine.request = async (_route: string, _cwd: string, method: string) => {
			if (method === 'PATCH') { writes++; return { id: session.id, title }; }
			return saved;
		};
		await assert.rejects(engine.rename(session, title, { ...token, isCancellationRequested: true }));
		await assert.rejects(engine.rename({ ...session, unmaterialized: true }, title, token));
		assert.equal(writes, 0);
		await assert.rejects(engine.rename(session, title, token), /did not save/);
		saved = { id: 'ses_other', title };
		await assert.rejects(engine.rename(session, title, token), /did not save/);
		assert.equal(writes, 2);
		assert.equal(engine.knownSessions.size, 0);
		engine.request = async () => { throw new Error('PATCH unsupported'); };
		await assert.rejects(engine.rename(session, title, token), /PATCH unsupported/);
	});
}
