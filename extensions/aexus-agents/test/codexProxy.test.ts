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
