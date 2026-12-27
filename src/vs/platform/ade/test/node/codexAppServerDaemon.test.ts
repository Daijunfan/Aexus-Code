/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import * as crypto from 'crypto';
import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from '../../../../base/common/path.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../base/test/common/utils.js';
import { NullLogService } from '../../../log/common/log.js';
import { CodexAppServerDaemonService, probeCodexDaemonActiveThreads } from '../../node/codexAppServerDaemon.js';

suite('CodexAppServerDaemonService', () => {
	ensureNoDisposablesAreLeakedInTestSuite();

	test('spawns detached daemon, persists atomic 0600 state, reattaches, and skips recycle when active', async function () {
		if (process.platform === 'win32') {
			this.skip();
		}
		this.timeout(8000);
		const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'aexus-codex-daemon-test-'));
		const stateDir = path.join(tmpRoot, 'state');
		const fakeBin1 = path.join(tmpRoot, 'codex-v1');
		const fakeBin2 = path.join(tmpRoot, 'codex-v2');
		const scriptBody = `#!/usr/bin/env node
const fs = require('fs');
const net = require('net');
const args = process.argv.slice(2);
if (args.includes('--help')) {
	console.log('Usage: codex app-server --listen unix://SOCK --ws-auth capability-token --ws-token-file FILE');
	process.exit(0);
}
const listenIdx = args.indexOf('--listen');
const sock = args[listenIdx + 1].replace(/^unix:\\/\\//, '');
const envDumpPath = require('path').join(require('path').dirname(sock), 'env-dump.json');
fs.writeFileSync(envDumpPath, JSON.stringify({
	RUST_LOG: process.env.RUST_LOG,
	CODEX_INTERNAL_ORIGINATOR_OVERRIDE: process.env.CODEX_INTERNAL_ORIGINATOR_OVERRIDE,
}));
const server = net.createServer(conn => conn.end());
server.listen(sock);
process.on('SIGTERM', () => { server.close(() => process.exit(0)); });
`;
		await fs.writeFile(fakeBin1, scriptBody, { mode: 0o755 });
		await fs.writeFile(fakeBin2, scriptBody, { mode: 0o755 });
		await fs.mkdir(stateDir, { recursive: true, mode: 0o700 });
		// Pre-populate oversized daemon.log to verify rotation before spawn
		await fs.writeFile(path.join(stateDir, 'daemon.log'), 'X'.repeat(2048), { mode: 0o600 });

		let pid1 = 0;
		let pid2 = 0;
		try {
			const service = CodexAppServerDaemonService.createWithOptions(new NullLogService(), {
				stateDir,
				maxLogBytes: 1024,
				resolveBinary: async () => fakeBin1,
			});
			const cleanEnv: NodeJS.ProcessEnv = { ...process.env, CODEX_HOME: path.join(tmpRoot, 'codex-home') };
			delete cleanEnv.RUST_LOG;
			delete cleanEnv.CODEX_INTERNAL_ORIGINATOR_OVERRIDE;
			const state1 = await service.ensureRunning(cleanEnv);
			assert.ok(state1);
			pid1 = state1.pid;
			const dumpedEnv = JSON.parse(await fs.readFile(path.join(stateDir, 'env-dump.json'), 'utf8')) as Record<string, string>;
			assert.strictEqual(dumpedEnv.RUST_LOG, 'warn');
			assert.strictEqual(dumpedEnv.CODEX_INTERNAL_ORIGINATOR_OVERRIDE, 'codex_vscode');
			assert.strictEqual((await fs.stat(path.join(stateDir, 'daemon.log.1'))).size, 2048);
			assert.ok((await fs.stat(path.join(stateDir, 'daemon.log'))).size < 1024);
			assert.strictEqual(state1.version, 1);
			assert.strictEqual(state1.binaryPath, fakeBin1);
			assert.strictEqual(state1.socketPath, path.join(stateDir, 'app-server.sock'));
			const daemonJsonMode = (await fs.stat(path.join(stateDir, 'daemon.json'))).mode & 0o777;
			const tokenMode = (await fs.stat(state1.tokenFile)).mode & 0o777;
			assert.strictEqual(daemonJsonMode, 0o600);
			assert.strictEqual(tokenMode, 0o600);

			// A fresh service instance reattaches to the surviving detached daemon (same PID)
			const reattachService = CodexAppServerDaemonService.createWithOptions(new NullLogService(), {
				stateDir,
				resolveBinary: async () => fakeBin1,
			});
			const stateReattached = await reattachService.ensureRunning({ ...process.env, CODEX_HOME: path.join(tmpRoot, 'codex-home') });
			assert.ok(stateReattached);
			assert.strictEqual(stateReattached.pid, pid1);

			// When binary upgrades while threads are active, keep existing daemon alive
			const busyService = CodexAppServerDaemonService.createWithOptions(new NullLogService(), {
				stateDir,
				resolveBinary: async () => fakeBin2,
				probeActiveThreads: async () => true,
			});
			const keptState = await busyService.ensureRunning({ ...process.env, CODEX_HOME: path.join(tmpRoot, 'codex-home') });
			assert.ok(keptState);
			assert.strictEqual(keptState.pid, pid1);

			// When binary upgrades and 0 threads are active, recycle to new binary
			const idleUpgradeService = CodexAppServerDaemonService.createWithOptions(new NullLogService(), {
				stateDir,
				resolveBinary: async () => fakeBin2,
				probeActiveThreads: async () => false,
			});
			const upgradedState = await idleUpgradeService.ensureRunning({ ...process.env, CODEX_HOME: path.join(tmpRoot, 'codex-home') });
			assert.ok(upgradedState);
			pid2 = upgradedState.pid;
			assert.notStrictEqual(pid2, pid1);
			assert.strictEqual(upgradedState.binaryPath, fakeBin2);
		} finally {
			for (const pid of [pid1, pid2]) {
				if (pid > 1) {
					try { process.kill(pid, 'SIGTERM'); } catch { /* ignore */ }
				}
			}
			await fs.rm(tmpRoot, { recursive: true, force: true });
		}
	});

	test('returns undefined cleanly when binary lacks --listen/--ws-auth support', async () => {
		if (process.platform === 'win32') {
			return;
		}
		const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'aexus-codex-daemon-nosup-'));
		try {
			const service = CodexAppServerDaemonService.createWithOptions(new NullLogService(), {
				stateDir: path.join(tmpRoot, 'state'),
				resolveBinary: async () => '/bin/echo',
				checkCapabilities: async () => false,
			});
			const state = await service.ensureRunning({ ...process.env });
			assert.strictEqual(state, undefined);
		} finally {
			await fs.rm(tmpRoot, { recursive: true, force: true });
		}
	});

	test('probeCodexDaemonActiveThreads handles ping control frames and fragmented thread/list WS responses', async function () {
		if (process.platform === 'win32') {
			this.skip();
		}
		this.timeout(6000);
		const http = await import('http');
		const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'aexus-codex-probe-frag-'));
		const sock = path.join(tmpRoot, 'app-server.sock');
		const tokenFile = path.join(tmpRoot, 'ws.token');
		await fs.writeFile(tokenFile, 'probe-token\n', { mode: 0o600 });

		const wsGuid = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
		const serverFrame = (fin: boolean, opcode: number, data: Buffer | string) => {
			const payload = Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8');
			const b0 = (fin ? 0x80 : 0x00) | (opcode & 0x0f);
			if (payload.length < 126) {
				return Buffer.concat([Buffer.from([b0, payload.length]), payload]);
			}
			const hdr = Buffer.alloc(4);
			hdr[0] = b0;
			hdr[1] = 126;
			hdr.writeUInt16BE(payload.length, 2);
			return Buffer.concat([hdr, payload]);
		};

		let pongReceived = '';
		let activeResponse = false;
		const server = http.createServer();
		const sockets = new Set<import('stream').Duplex>();
		server.on('upgrade', (req, socket) => {
			sockets.add(socket);
			socket.once('close', () => sockets.delete(socket));
			const key = String(req.headers['sec-websocket-key'] || '');
			const accept = crypto.createHash('sha1').update(key + wsGuid).digest('base64');
			socket.write(
				'HTTP/1.1 101 Switching Protocols\r\n'
				+ 'Upgrade: websocket\r\n'
				+ 'Connection: Upgrade\r\n'
				+ `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
			);
			let buf = Buffer.alloc(0);
			let pendingTail = '';
			socket.on('data', chunk => {
				buf = Buffer.concat([buf, chunk]);
				while (buf.length >= 2) {
					const opcode = buf[0] & 0x0f;
					const masked = (buf[1] & 0x80) !== 0;
					let len = buf[1] & 0x7f;
					let off = 2;
					if (len === 126) {
						if (buf.length < 4) { break; }
						len = buf.readUInt16BE(2);
						off = 4;
					}
					const mlen = masked ? 4 : 0;
					if (buf.length < off + mlen + len) { break; }
					const payload = Buffer.from(buf.subarray(off + mlen, off + mlen + len));
					if (masked) {
						const mask = buf.subarray(off, off + 4);
						for (let i = 0; i < len; i++) { payload[i] ^= mask[i & 3]; }
					}
					buf = buf.subarray(off + mlen + len);
					if (opcode === 0xA) {
						pongReceived = payload.toString('utf8');
						if (pendingTail) {
							const tail = pendingTail;
							pendingTail = '';
							socket.write(serverFrame(true, 0x0, tail));
						}
						continue;
					}
					if (opcode !== 0x1) { continue; }
					const msg = JSON.parse(payload.toString('utf8')) as { id?: number; method?: string };
					if (msg.id === 1) {
						socket.write(serverFrame(true, 0x1, JSON.stringify({ jsonrpc: '2.0', id: 1, result: { codexHome: tmpRoot } })));
					} else if (msg.id === 2) {
						const full = JSON.stringify({
							jsonrpc: '2.0',
							id: 2,
							result: { data: [{ id: 't1', status: { type: activeResponse ? 'active' : 'idle' } }] },
						});
						const split = Math.floor(full.length / 2);
						pendingTail = full.slice(split);
						// Send fragmented text frame 1 + interleaved ping; send continuation frame 2 ONLY after client replies with pong
						socket.write(serverFrame(false, 0x1, full.slice(0, split)));
						socket.write(serverFrame(true, 0x9, 'hb-1'));
					}
				}
			});
		});

		await new Promise<void>(resolve => server.listen(sock, resolve));
		try {
			activeResponse = false;
			assert.strictEqual(await probeCodexDaemonActiveThreads(sock, tokenFile, 3000), false);
			assert.strictEqual(pongReceived, 'hb-1');

			activeResponse = true;
			assert.strictEqual(await probeCodexDaemonActiveThreads(sock, tokenFile, 3000), true);
		} finally {
			for (const s of sockets) { s.destroy(); }
			server.closeAllConnections();
			await new Promise<void>(resolve => server.close(() => resolve()));
			await fs.rm(tmpRoot, { recursive: true, force: true });
		}
	});
});
