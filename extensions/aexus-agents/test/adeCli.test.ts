import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import * as path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { defaultSecretaryTemplate, secretaryPrompt, visiblePrompt } from '../src/secretaryPrompt.ts';

const cli = fileURLToPath(new URL('../bin/ade.cjs', import.meta.url));

test('ADE CLI binds the requested window and preserves multiline secretary messages', { skip: process.platform === 'win32' }, async t => {
	const home = await mkdtemp('/tmp/ade-cli-');
	t.after(() => rm(home, { recursive: true }));
	const dir = path.join(home, '.aexus-code', 'run');
	await mkdir(dir, { recursive: true, mode: 0o700 });
	const server = createServer(connection => {
		let request = '';
		connection.setEncoding('utf8');
		connection.on('data', part => {
			request += part;
			if (request.endsWith('\n')) {
				connection.end(JSON.stringify({ ok: true, result: JSON.parse(request) }) + '\n');
			}
		});
	});
	await new Promise<void>((resolve, reject) => {
		server.once('error', reject);
		server.listen(path.join(dir, process.pid + '.sock'), resolve);
	});
	t.after(() => server.close());
	const text = '第一行 "quoted"\n第二行 $()';
	const result = await new Promise<string>((resolve, reject) => {
		const child = execFile(process.execPath, [cli, '--window', String(process.pid), 'secretary', 'ask', 'codex', '-', '--wait'],
			{ env: { ...process.env, HOME: home }, timeout: 5000 },
			(error, stdout) => error ? reject(error) : resolve(stdout));
		child.stdin!.end(text);
	});
	assert.deepStrictEqual(JSON.parse(result), { ok: true, result: ['secretary', 'ask', 'codex', text, '--wait'] });
});

test('secretary preview matches the complete instructions before the user input', () => {
	const message = '查看项目\n用户请求：\n保留本行';
	const root = "/tmp/Window's path";
	for (const template of [defaultSecretaryTemplate, '协调秘书\n{{CLI}}', '自定义职责', '{{CLI}} list']) {
		const prefix = secretaryPrompt(root, '', template);
		assert.equal(secretaryPrompt(root, message, template), prefix + message);
		assert.ok(prefix.endsWith('\n用户请求：\n'));
		assert.equal(visiblePrompt(prefix.replace(/--window \d+/, '--window 1') + message, template), message);
		assert.equal(visiblePrompt(prefix.trimEnd(), template), '');
	}
	assert.ok(secretaryPrompt(root, '').includes('--window ' + process.pid));
	assert.equal(visiblePrompt(message), message);
});

test('CLI help includes each documented API once with its arguments and description', async () => {
	const { readFile } = await import('node:fs/promises');
	const catalog = JSON.parse(await readFile(new URL('../bin/ade-api.json', import.meta.url), 'utf8'));
	const help = execFileSync(process.execPath, [cli, 'help'], { encoding: 'utf8' });
	const names = new Set<string>();
	for (const group of catalog.groups) {
		assert.ok(group.category && group.title);
		for (const [name, args, description] of group.commands) {
			assert.ok(!names.has(name) && description, name);
			names.add(name);
			assert.ok(help.includes([name, args].filter(Boolean).join(' ') + '  ·  ' + description), name);
		}
	}
	for (const name of ['secretary new', 'session waiting', 'category move', 'page list']) { assert.ok(names.has(name)); }
});
