/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import * as cp from 'node:child_process';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const require = createRequire(import.meta.url);
const token = { isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }) };

function loadAexusRemoteExports(tmpDir: string): {
	_normalizeSessionMetaPayload: (body: unknown) => { engine?: string; folderPath?: string; sessionId?: string; label?: string; custom: boolean } | undefined;
	_buildClaudeForkFindScript: (slug: string, label: string, parentId: string) => string;
} {
	// Load extensions/aexus-remote/extension.js with a lightweight vscode stub.
	const Module = require('node:module') as { _resolveFilename: (...args: unknown[]) => string };
	const origResolve = Module._resolveFilename;
	const stubPath = path.join(tmpDir, 'vscode-stub.cjs');
	fs.writeFileSync(stubPath, 'module.exports = {};\n');
	const remoteExtPath = path.resolve(import.meta.dirname, '../../aexus-remote/extension.js');
	delete require.cache[remoteExtPath];
	Module._resolveFilename = function (request: unknown, ...rest: unknown[]) {
		if (request === 'vscode') { return stubPath; }
		return origResolve.call(this, request, ...rest);
	};
	try {
		return require(remoteExtPath);
	} finally {
		Module._resolveFilename = origResolve;
	}
}

test('aexus-remote rejects loopback URLs and auth-token query strings in sessionMeta labels', t => {
	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ade-remote-meta-'));
	t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
	const { _normalizeSessionMetaPayload } = loadAexusRemoteExports(tmpDir);

	const unsafeLabels = [
		'127.0.0.1:44423/?aexusViewId=abc&tkn=deadbeef',
		'http://127.0.0.1:44423/?tkn=0123456789abcdef',
		'https://marketplace.example.com/path',
		'localhost:3000/?aexusRemote=1',
		'[::1]:8080/session',
		'Title with tkn=secret123',
		'Session ?aexusViewId=abc',
	];
	for (const bad of unsafeLabels) {
		assert.equal(
			_normalizeSessionMetaPayload({ engine: 'claude', label: bad }),
			undefined,
			`Expected unsafe label-only payload to be rejected: ${bad}`,
		);
		const withSessionId = _normalizeSessionMetaPayload({ engine: 'claude', sessionId: '54494d13-d519-4ad3-bc32-bfe9a09116cf', label: bad });
		assert.ok(withSessionId, `Expected valid sessionId to be preserved when label is rejected: ${bad}`);
		assert.equal(withSessionId.sessionId, '54494d13-d519-4ad3-bc32-bfe9a09116cf');
		assert.equal(withSessionId.label, undefined);
	}

	const valid = _normalizeSessionMetaPayload({
		engine: 'claude',
		folderPath: '/home/user/project',
		sessionId: '54494d13-d519-4ad3-bc32-bfe9a09116cf',
		label: 'cyber-Havoc (fork) (fork)',
		custom: true,
	});
	assert.deepEqual(valid, {
		engine: 'claude',
		folderPath: '/home/user/project',
		sessionId: '54494d13-d519-4ad3-bc32-bfe9a09116cf',
		label: 'cyber-Havoc (fork) (fork)',
		custom: true,
	});
});

test('aexus-remote fork discovery uses bounded head+tail reads on multi-MB transcripts and safely quotes special titles', { skip: process.platform === 'win32' }, t => {
	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ade-remote-fork-'));
	t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
	const { _buildClaudeForkFindScript } = loadAexusRemoteExports(tmpDir);

	const slug = '-home-djf-develop-hacking-opensource';
	const projDir = path.join(tmpDir, '.claude', 'projects', slug);
	fs.mkdirSync(projDir, { recursive: true });

	const parentId = randomUUID();
	const forkId = randomUUID();
	const forkTitle = 'cyber-Havoc $HOME "fork" (fork)';

	// Parent file (most recent mtime) must be ignored via parentId filter.
	fs.writeFileSync(path.join(projDir, `${parentId}.jsonl`), JSON.stringify({ type: 'custom-title', sessionId: parentId, customTitle: forkTitle }) + '\n');

	// Large ~4 MB forked transcript with custom-title at the very tail.
	const headLine = JSON.stringify({ type: 'user', sessionId: forkId, cwd: '/home/djf/develop/hacking-opensource', message: { role: 'user', content: 'start' } }) + '\n';
	const middleChunk = JSON.stringify({ type: 'assistant', data: 'x'.repeat(16_384) }) + '\n';
	const tailLine = JSON.stringify({ type: 'custom-title', sessionId: forkId, customTitle: forkTitle }) + '\n';
	const fd = fs.openSync(path.join(projDir, `${forkId}.jsonl`), 'w');
	try {
		fs.writeSync(fd, headLine);
		for (let i = 0; i < 240; i++) {
			fs.writeSync(fd, middleChunk);
		}
		fs.writeSync(fd, tailLine);
	} finally {
		fs.closeSync(fd);
	}

	const script = _buildClaudeForkFindScript(slug, forkTitle, parentId);
	assert.equal(script.includes('readFileSync'), false, 'Fork discovery script must not call full-file readFileSync');
	assert.equal(script.includes('fs.readSync'), true, 'Fork discovery script must use bounded fs.readSync');

	const startedAt = Date.now();
	const stdout = cp.execFileSync('/bin/sh', ['-c', script], {
		env: { ...process.env, HOME: tmpDir },
		encoding: 'utf8',
		timeout: 5000,
	}).trim();
	const elapsedMs = Date.now() - startedAt;

	assert.equal(stdout, forkId, 'Fork discovery must match the forked session ID from tail of multi-MB transcript');
	assert.ok(elapsedMs < 3000, `Expected bounded scan to finish quickly, took ${elapsedMs}ms`);
});

test('remote ClaudeRuntime.rename reuses validated session.file in a single SSH call and falls back when stale', { skip: process.platform === 'win32' }, async t => {
	const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ade-claude-remote-rename-')));
	t.after(() => fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));

	for (const key of ['HOME', 'USERPROFILE']) {
		const old = process.env[key];
		process.env[key] = cwd;
		t.after(() => { if (old === undefined) { delete process.env[key]; } else { process.env[key] = old; } });
	}
	const oldClaudeConfigDir = process.env.CLAUDE_CONFIG_DIR;
	delete process.env.CLAUDE_CONFIG_DIR;
	t.after(() => { if (oldClaudeConfigDir === undefined) { delete process.env.CLAUDE_CONFIG_DIR; } else { process.env.CLAUDE_CONFIG_DIR = oldClaudeConfigDir; } });

	const shim = path.join(cwd, 'vscode.mjs');
	fs.writeFileSync(shim, `
		export const window = {}, Uri = {};
		export const workspace = { getConfiguration: () => ({ get: (_, fallback) => fallback }) };
		export const l10n = { t: s => s };
		export class CancellationError extends Error {}
	`);
	const outfile = path.join(cwd, 'claude-bundle.mjs');
	const src = path.resolve(import.meta.dirname, '../src');
	await build({
		stdin: {
			contents: `
				export { ClaudeRuntime } from "./claude.ts";
				export { encodeClaudeProjectSlug } from "./cloudTransport.ts";
				export { recordSupersededLabel, isSupersededStaleTitle } from "./extensionSessionHelpers.ts";
			`,
			resolveDir: src,
		},
		alias: { vscode: shim },
		define: { __dirname: JSON.stringify(cwd) },
		bundle: true,
		platform: 'node',
		format: 'esm',
		outfile,
	});

	const { ClaudeRuntime, encodeClaudeProjectSlug, recordSupersededLabel, isSupersededStaleTitle } = await import(pathToFileURL(outfile).href);

	// 1. Spy SSH fixture counting every SSH invocation.
	const sshCountFile = path.join(cwd, 'ssh-calls.log');
	const sshExecutable = path.join(cwd, 'ssh-spy');
	fs.writeFileSync(sshExecutable, `#!/bin/sh
echo "call" >> ${JSON.stringify(sshCountFile)}
for arg do command=$arg; done
exec sh -c "$command"
`, { mode: 0o700 });

	const target = { authority: 'fixture-bupt', alias: 'fixture-bupt', os: 'linux', remoteHome: cwd, sshExecutable };
	const id = randomUUID();
	const projDir = path.join(cwd, '.claude', 'projects', encodeClaudeProjectSlug(cwd));
	fs.mkdirSync(projDir, { recursive: true });
	const file = path.join(projDir, `${id}.jsonl`);
	fs.writeFileSync(file, [
		JSON.stringify({ type: 'user', cwd, sessionId: id, message: { role: 'user', content: 'hello' } }),
		JSON.stringify({ type: 'custom-title', customTitle: 'cyber-Havoc (fork) (fork)', sessionId: id }),
	].join('\n') + '\n');

	const remote = new ClaudeRuntime('claude', target);
	t.after(() => remote.dispose());

	// 2. Rename with validated session.file must perform ONLY 1 SSH call (no redundant list() round-trip).
	await remote.rename({ id, cwd, file, label: 'cyber-Havoc (fork) (fork)' }, 'cyber-VMs', token);
	const callsAfterFastRename = fs.readFileSync(sshCountFile, 'utf8').trim().split('\n').filter(Boolean).length;
	assert.equal(callsAfterFastRename, 1, `Expected single SSH call when session.file is valid, got ${callsAfterFastRename}`);
	const lastEntry = JSON.parse(fs.readFileSync(file, 'utf8').trimEnd().split('\n').at(-1)!);
	assert.deepEqual(lastEntry, { type: 'custom-title', customTitle: 'cyber-VMs', sessionId: id });

	// 3. Stale session.file (nonexistent path with matching suffix) falls back cleanly to live lookup.
	const staleFile = path.join(cwd, '.claude', 'projects', 'stale-slug', `${id}.jsonl`);
	await remote.rename({ id, cwd, file: staleFile, label: 'cyber-VMs' }, 'cyber-VMs-2', token);
	const lastEntry2 = JSON.parse(fs.readFileSync(file, 'utf8').trimEnd().split('\n').at(-1)!);
	assert.deepEqual(lastEntry2, { type: 'custom-title', customTitle: 'cyber-VMs-2', sessionId: id });

	// 4. Anti-clobber protection: live Claude CLI per-turn stale re-emission is blocked while new explicit renames pass.
	let superseded = recordSupersededLabel(undefined, 'cyber-Havoc (fork) (fork)', 'cyber-VMs');
	assert.deepEqual(superseded, ['cyber-Havoc (fork) (fork)']);
	assert.equal(isSupersededStaleTitle({ customLabel: true, supersededLabels: superseded }, 'cyber-Havoc (fork) (fork)'), true);
	assert.equal(isSupersededStaleTitle({ customLabel: true, supersededLabels: superseded }, 'BrandNewExplicitTitle'), false);

	// Multi-hop rename blocks both earlier titles, and explicit rename back to original unblocks it.
	superseded = recordSupersededLabel(superseded, 'cyber-VMs', 'cyber-VMs-2');
	assert.deepEqual(superseded, ['cyber-Havoc (fork) (fork)', 'cyber-VMs']);
	assert.equal(isSupersededStaleTitle({ customLabel: true, supersededLabels: superseded }, 'cyber-Havoc (fork) (fork)'), true);
	assert.equal(isSupersededStaleTitle({ customLabel: true, supersededLabels: superseded }, 'cyber-VMs'), true);

	superseded = recordSupersededLabel(superseded, 'cyber-VMs-2', 'cyber-Havoc (fork) (fork)');
	assert.equal(isSupersededStaleTitle({ customLabel: true, supersededLabels: superseded }, 'cyber-Havoc (fork) (fork)'), false);
	assert.equal(isSupersededStaleTitle({ customLabel: true, supersededLabels: superseded }, 'cyber-VMs-2'), true);
});
