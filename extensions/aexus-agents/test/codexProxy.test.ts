/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import * as crypto from 'node:crypto';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import * as http from 'node:http';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const proxyPath = fileURLToPath(new URL('../bin/codex-proxy.cjs', import.meta.url));
const req = createRequire(import.meta.url);
const { encodeWsFrame, createWsFrameDecoder, shouldProxyArgs } = req(proxyPath) as {
	encodeWsFrame: (opcode: number, payload: Buffer | string, maskClient?: boolean) => Buffer;
	createWsFrameDecoder: (handlers: {
		onText?: (text: string) => void;
		onPing?: (payload: Buffer) => void;
		onPong?: (payload: Buffer) => void;
		onClose?: (payload: Buffer) => void;
		onError?: (err: Error) => void;
	}) => (chunk: Buffer) => void;
	shouldProxyArgs: (argv: string[]) => boolean;
};

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

test('codex-proxy RFC 6455 codec handles masked frames, fragmented messages, large (>64KB) payloads, and ping/pong', () => {
	assert.equal(shouldProxyArgs(['app-server']), true);
	assert.equal(shouldProxyArgs(['-c', 'x=1', 'app-server']), true);
	assert.equal(shouldProxyArgs(['app-server', '--listen', 'unix:///tmp/a']), false);
	assert.equal(shouldProxyArgs(['app-server', '--help']), false);
	assert.equal(shouldProxyArgs(['exec', 'hi']), false);

	const received: string[] = [];
	const pings: string[] = [];
	const decode = createWsFrameDecoder({
		onText: t => received.push(t),
		onPing: p => pings.push(p.toString('utf8')),
	});

	// 1. Large >70KB masked frame (tests 16-bit/64-bit extended length + masking)
	const large = JSON.stringify({ jsonrpc: '2.0', id: 1, payload: 'A'.repeat(70_000) });
	const largeFrame = encodeWsFrame(0x1, large, true);
	// Feed in arbitrary split chunks
	decode(largeFrame.subarray(0, 11));
	decode(largeFrame.subarray(11, 5000));
	decode(largeFrame.subarray(5000));
	assert.deepEqual(received, [large]);

	// 2. Fragmented text message with interleaved ping control frame
	const part1 = Buffer.concat([Buffer.from([0x01, 0x05]), Buffer.from('hello')]); // FIN=0, text
	const ping = encodeWsFrame(0x9, 'hb', false);
	const part2 = Buffer.concat([Buffer.from([0x80, 0x06]), Buffer.from(' world')]); // FIN=1, continuation
	decode(Buffer.concat([part1, ping, part2]));
	assert.deepEqual(pings, ['hb']);
	assert.equal(received[1], 'hello world');
});

test('codex-proxy bridges JSONL over Unix WebSocket, leaves server alive on SIGTERM, and falls back to real binary when unreachable', { skip: process.platform === 'win32' }, async t => {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'codex-proxy-test-'));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const sock = path.join(dir, 'daemon.sock');
	const tokenFile = path.join(dir, 'ws.token');
	const token = 'secret-test-token-123';
	await writeFile(tokenFile, token + '\n', { mode: 0o600 });

	let serverConnections = 0;
	let serverClosedConnections = 0;
	let serverReceivedAuth = '';
	const server = http.createServer();
	server.on('upgrade', (request, socket) => {
		serverConnections++;
		serverReceivedAuth = String(request.headers.authorization || '');
		const key = String(request.headers['sec-websocket-key'] || '');
		const accept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
		socket.write(
			'HTTP/1.1 101 Switching Protocols\r\n'
			+ 'Upgrade: websocket\r\n'
			+ 'Connection: Upgrade\r\n'
			+ `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
		);
		const decode = createWsFrameDecoder({
			onText: text => {
				const msg = JSON.parse(text) as { id?: number; method?: string };
				// Send a ping first, then reply with JSON-RPC result
				socket.write(encodeWsFrame(0x9, 'ping-check', false));
				socket.write(encodeWsFrame(0x1, JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { echoed: msg.method } }), false));
			},
			onClose: () => {
				socket.end();
			},
		});
		socket.on('data', decode);
		socket.on('close', () => { serverClosedConnections++; });
	});
	await new Promise<void>(resolve => server.listen(sock, resolve));
	t.after(() => server.close());

	// 1. Live bridge test + SIGTERM exits client cleanly without closing server
	const child = spawn(process.execPath, [proxyPath, 'app-server'], {
		env: {
			...process.env,
			ELECTRON_RUN_AS_NODE: '1',
			AEXUS_CODEX_DAEMON_SOCK: sock,
			AEXUS_CODEX_DAEMON_TOKEN_FILE: tokenFile,
		},
		stdio: ['pipe', 'pipe', 'pipe'],
	});
	const linePromise = new Promise<string>(resolve => {
		let out = '';
		child.stdout.setEncoding('utf8');
		child.stdout.on('data', chunk => {
			out += chunk;
			const nl = out.indexOf('\n');
			if (nl >= 0) { resolve(out.slice(0, nl)); }
		});
	});
	child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 42, method: 'initialize' }) + '\n');
	const reply = JSON.parse(await linePromise) as { id: number; result: { echoed: string } };
	assert.equal(reply.id, 42);
	assert.equal(reply.result.echoed, 'initialize');
	assert.equal(serverReceivedAuth, `Bearer ${token}`);

	const exitCode = await new Promise<number | null>(resolve => {
		child.once('exit', code => resolve(code));
		child.kill('SIGTERM');
	});
	assert.equal(exitCode, 0);
	assert.equal(server.listening, true);
	assert.equal(serverConnections, 1);

	// 2. Fail-safe fallback to AEXUS_CODEX_REAL_BIN when daemon socket is missing
	const fakeReal = path.join(dir, 'fake-codex.sh');
	await writeFile(fakeReal, '#!/bin/sh\nread line\necho "{\\"fallback\\":true,\\"got\\":$line}"\n');
	await chmod(fakeReal, 0o755);

	const fallbackChild = spawn(process.execPath, [proxyPath, 'app-server'], {
		env: {
			...process.env,
			ELECTRON_RUN_AS_NODE: '1',
			AEXUS_CODEX_DAEMON_SOCK: path.join(dir, 'nonexistent.sock'),
			AEXUS_CODEX_DAEMON_TOKEN_FILE: tokenFile,
			AEXUS_CODEX_REAL_BIN: fakeReal,
		},
		stdio: ['pipe', 'pipe', 'pipe'],
	});
	const fallbackOut = new Promise<string>(resolve => {
		let buf = '';
		fallbackChild.stdout.setEncoding('utf8');
		fallbackChild.stdout.on('data', chunk => { buf += chunk; });
		fallbackChild.once('close', () => resolve(buf.trim()));
	});
	fallbackChild.stdin.end('{"hello":1}\n');
	const fallbackJson = JSON.parse(await fallbackOut) as { fallback: boolean; got: { hello: number } };
	assert.equal(fallbackJson.fallback, true);
	assert.equal(fallbackJson.got.hello, 1);
	assert.ok(serverClosedConnections >= 1);
});

test('codex-proxy decodes multi-MB frames in O(N), preserves partial stdin on fallback, and kills fallback child on SIGTERM', { skip: process.platform === 'win32' }, async t => {
	// 1. Multi-MB frame fed in 64KB chunks
	const received: string[] = [];
	const decode = createWsFrameDecoder({ onText: text => received.push(text) });
	const bigPayload = JSON.stringify({ id: 9, data: 'X'.repeat(2 * 1024 * 1024) });
	const bigFrame = encodeWsFrame(0x1, bigPayload, false);
	const step = 64 * 1024;
	for (let off = 0; off < bigFrame.length; off += step) {
		decode(bigFrame.subarray(off, Math.min(bigFrame.length, off + step)));
	}
	assert.equal(received.length, 1);
	assert.equal(received[0].length, bigPayload.length);

	// 2. Fallback preserves partial non-newline stdin AND kills fallback child on SIGTERM (zero orphan)
	const dir = await mkdtemp(path.join(os.tmpdir(), 'codex-proxy-sigterm-'));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const tokenFile = path.join(dir, 'ws.token');
	await writeFile(tokenFile, 'tok\n', { mode: 0o600 });
	const fakeReal = path.join(dir, 'fake-codex-stay.cjs');
	await writeFile(fakeReal, [
		'#!/usr/bin/env node',
		'process.stdout.write("PID:" + process.pid + "\\n");',
		'process.stdin.on("data", d => process.stdout.write("GOT:" + d.toString("utf8")));',
		'process.on("SIGTERM", () => process.exit(0));',
		'setInterval(() => {}, 10000);',
	].join('\n') + '\n');
	await chmod(fakeReal, 0o755);

	const proxy = spawn(process.execPath, [proxyPath, 'app-server'], {
		env: {
			...process.env,
			ELECTRON_RUN_AS_NODE: '1',
			AEXUS_CODEX_DAEMON_SOCK: path.join(dir, 'missing.sock'),
			AEXUS_CODEX_DAEMON_TOKEN_FILE: tokenFile,
			AEXUS_CODEX_REAL_BIN: fakeReal,
		},
		stdio: ['pipe', 'pipe', 'pipe'],
	});
	// Write a complete line AND a partial fragment without trailing newline before fallback connects
	proxy.stdin.write('{"line":1}\n{"partial":');
	let childPid = 0;
	let out = '';
	await new Promise<void>((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error('Timed out waiting for fallback output: ' + out)), 5000);
		proxy.stdout.setEncoding('utf8');
		proxy.stdout.on('data', chunk => {
			out += chunk;
			const pidMatch = /PID:(\d+)/.exec(out);
			if (pidMatch) { childPid = Number(pidMatch[1]); }
			if (childPid > 0 && out.includes('{"line":1}') && out.includes('{"partial":')) {
				clearTimeout(timer);
				resolve();
			}
		});
	});
	// Complete the partial fragment after fallback pipe is live
	proxy.stdin.write('2}\n');
	await new Promise<void>((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error('Timed out waiting for continued stdin: ' + out)), 3000);
		if (out.includes('2}\n')) { clearTimeout(timer); resolve(); return; }
		proxy.stdout.on('data', () => {
			if (out.includes('2}\n')) { clearTimeout(timer); resolve(); }
		});
	});

	// Send SIGTERM to proxy -> must terminate fallback child too (no orphan!)
	await new Promise<void>(resolve => {
		proxy.once('exit', () => resolve());
		proxy.kill('SIGTERM');
	});
	// Wait briefly for OS to reap child PID
	let stillAlive = true;
	for (let i = 0; i < 30; i++) {
		try {
			process.kill(childPid, 0);
			await new Promise(r => setTimeout(r, 30));
		} catch {
			stillAlive = false;
			break;
		}
	}
	assert.equal(stillAlive, false, `Fallback child pid=${childPid} was orphaned after proxy SIGTERM`);
});
