#!/usr/bin/env node
/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

'use strict';

const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const readline = require('node:readline');

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function shouldProxyArgs(argv) {
	if (!Array.isArray(argv)) {
		return false;
	}
	return argv.includes('app-server')
		&& !argv.includes('--listen')
		&& !argv.includes('daemon')
		&& !argv.includes('proxy')
		&& !argv.includes('--help')
		&& !argv.includes('-h')
		&& !argv.includes('--version')
		&& !argv.includes('-V');
}

function encodeWsFrame(opcode, payloadBuf, maskClient = true) {
	const payload = Buffer.isBuffer(payloadBuf) ? payloadBuf : Buffer.from(String(payloadBuf), 'utf8');
	const len = payload.length;
	let header;
	const maskFlag = maskClient ? 0x80 : 0x00;
	if (len < 126) {
		header = Buffer.alloc(2);
		header[0] = 0x80 | (opcode & 0x0f);
		header[1] = maskFlag | len;
	} else if (len < 65536) {
		header = Buffer.alloc(4);
		header[0] = 0x80 | (opcode & 0x0f);
		header[1] = maskFlag | 126;
		header.writeUInt16BE(len, 2);
	} else {
		header = Buffer.alloc(10);
		header[0] = 0x80 | (opcode & 0x0f);
		header[1] = maskFlag | 127;
		header.writeBigUInt64BE(BigInt(len), 2);
	}
	if (!maskClient) {
		return Buffer.concat([header, payload]);
	}
	const mask = crypto.randomBytes(4);
	const masked = Buffer.allocUnsafe(len);
	for (let i = 0; i < len; i++) {
		masked[i] = payload[i] ^ mask[i & 3];
	}
	return Buffer.concat([header, mask, masked]);
}

function createWsFrameDecoder(handlers) {
	let buffer = Buffer.alloc(0);
	let fragOpcode = 0;
	let fragChunks = [];

	return function push(chunk) {
		if (!chunk || chunk.length === 0) {
			return;
		}
		buffer = buffer.length ? Buffer.concat([buffer, chunk]) : Buffer.from(chunk);
		while (buffer.length >= 2) {
			const b0 = buffer[0];
			const b1 = buffer[1];
			const fin = (b0 & 0x80) !== 0;
			const opcode = b0 & 0x0f;
			const masked = (b1 & 0x80) !== 0;
			let payloadLen = b1 & 0x7f;
			let offset = 2;
			if (payloadLen === 126) {
				if (buffer.length < 4) { break; }
				payloadLen = buffer.readUInt16BE(2);
				offset = 4;
			} else if (payloadLen === 127) {
				if (buffer.length < 10) { break; }
				const bigLen = buffer.readBigUInt64BE(2);
				if (bigLen > BigInt(Number.MAX_SAFE_INTEGER)) {
					handlers.onError?.(new Error('WebSocket frame too large'));
					return;
				}
				payloadLen = Number(bigLen);
				offset = 10;
			}
			const maskLen = masked ? 4 : 0;
			if (buffer.length < offset + maskLen + payloadLen) {
				break;
			}
			let payload = buffer.subarray(offset + maskLen, offset + maskLen + payloadLen);
			if (masked) {
				const mask = buffer.subarray(offset, offset + 4);
				const unmasked = Buffer.allocUnsafe(payloadLen);
				for (let i = 0; i < payloadLen; i++) {
					unmasked[i] = payload[i] ^ mask[i & 3];
				}
				payload = unmasked;
			}
			buffer = buffer.subarray(offset + maskLen + payloadLen);

			if (opcode >= 0x8) {
				// Control frame (never fragmented per RFC 6455)
				if (opcode === 0x8) {
					handlers.onClose?.(payload);
				} else if (opcode === 0x9) {
					handlers.onPing?.(payload);
				} else if (opcode === 0xA) {
					handlers.onPong?.(payload);
				}
				continue;
			}

			if (opcode !== 0x0) {
				if (fin) {
					if (opcode === 0x1) {
						handlers.onText?.(payload.toString('utf8'));
					} else if (opcode === 0x2) {
						handlers.onBinary?.(payload);
					}
				} else {
					fragOpcode = opcode;
					fragChunks = [Buffer.from(payload)];
				}
			} else if (fragOpcode !== 0) {
				fragChunks.push(Buffer.from(payload));
				if (fin) {
					const full = Buffer.concat(fragChunks);
					const op = fragOpcode;
					fragOpcode = 0;
					fragChunks = [];
					if (op === 0x1) {
						handlers.onText?.(full.toString('utf8'));
					} else if (op === 0x2) {
						handlers.onBinary?.(full);
					}
				}
			}
		}
	};
}

function spawnFallback(realBin, argv, bufferedLines, pipeStdin = false) {
	if (!realBin) {
		process.exit(1);
		return;
	}
	const env = { ...process.env, AEXUS_CODEX_PROXY_BYPASS: '1' };
	delete env.ELECTRON_RUN_AS_NODE;
	const hasBuffered = Array.isArray(bufferedLines) && bufferedLines.length > 0;
	const usePipe = pipeStdin || hasBuffered;
	const child = spawn(realBin, argv, {
		stdio: usePipe ? ['pipe', 'inherit', 'inherit'] : 'inherit',
		env,
		windowsHide: true,
	});
	if (usePipe && child.stdin) {
		if (hasBuffered) {
			for (const line of bufferedLines) {
				child.stdin.write(line + '\n');
			}
		}
		process.stdin.resume();
		process.stdin.pipe(child.stdin);
		child.stdin.on('error', () => { });
	}
	const forwardSig = sig => {
		try { child.kill(sig); } catch { /* ignore */ }
	};
	process.on('SIGTERM', () => forwardSig('SIGTERM'));
	process.on('SIGINT', () => forwardSig('SIGINT'));
	child.on('error', () => process.exit(1));
	child.on('exit', (code, sig) => {
		if (sig) {
			process.exit(1);
		} else {
			process.exit(code ?? 0);
		}
	});
}

function runProxyMain() {
	const argv = process.argv.slice(2);
	const socketPath = (process.env.AEXUS_CODEX_DAEMON_SOCK || '').trim();
	const tokenFile = (process.env.AEXUS_CODEX_DAEMON_TOKEN_FILE || '').trim();
	const realBin = (process.env.AEXUS_CODEX_REAL_BIN || '').trim();

	if (!shouldProxyArgs(argv) || !socketPath || !tokenFile) {
		spawnFallback(realBin, argv, []);
		return;
	}

	let token = '';
	try {
		token = fs.readFileSync(tokenFile, 'utf8').trim();
	} catch {
		spawnFallback(realBin, argv, []);
		return;
	}
	if (!token) {
		spawnFallback(realBin, argv, []);
		return;
	}

	let wsSocket = null;
	let upgraded = false;
	let closing = false;
	const pendingLines = [];

	const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
	rl.on('line', line => {
		if (!line) {
			return;
		}
		if (upgraded && wsSocket && !wsSocket.destroyed) {
			wsSocket.write(encodeWsFrame(0x1, line, true));
		} else if (!closing) {
			pendingLines.push(line);
		}
	});

	const closeClientOnly = (code = 0) => {
		if (closing) {
			return;
		}
		closing = true;
		rl.close();
		if (wsSocket && !wsSocket.destroyed) {
			try { wsSocket.write(encodeWsFrame(0x8, Buffer.alloc(0), true)); } catch { /* ignore */ }
			wsSocket.end();
			wsSocket.destroy();
		}
		process.exit(code);
	};

	rl.on('close', () => {
		if (upgraded) {
			closeClientOnly(0);
		}
	});
	process.on('SIGTERM', () => closeClientOnly(0));
	process.on('SIGINT', () => closeClientOnly(0));
	process.stdout.on('error', () => closeClientOnly(0));

	const key = crypto.randomBytes(16).toString('base64');
	const expectedAccept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
	const req = http.request({
		socketPath,
		path: '/',
		method: 'GET',
		headers: {
			Host: 'localhost',
			Connection: 'Upgrade',
			Upgrade: 'websocket',
			'Sec-WebSocket-Key': key,
			'Sec-WebSocket-Version': '13',
			Authorization: `Bearer ${token}`,
		},
	});

	let fellBack = false;
	const fallbackOnce = () => {
		if (fellBack || upgraded || closing) {
			return;
		}
		fellBack = true;
		rl.close();
		spawnFallback(realBin, argv, pendingLines, true);
	};

	req.setTimeout(3000, () => {
		req.destroy();
		fallbackOnce();
	});
	req.on('error', () => fallbackOnce());
	req.on('response', res => {
		res.resume();
		fallbackOnce();
	});
	req.on('upgrade', (res, socket, head) => {
		if (res.headers['sec-websocket-accept'] !== expectedAccept) {
			socket.destroy();
			fallbackOnce();
			return;
		}
		upgraded = true;
		wsSocket = socket;
		socket.setNoDelay(true);

		const decode = createWsFrameDecoder({
			onText: text => {
				if (!closing) {
					process.stdout.write(text.endsWith('\n') ? text : text + '\n');
				}
			},
			onPing: payload => {
				if (!closing && !socket.destroyed) {
					socket.write(encodeWsFrame(0xA, payload, true));
				}
			},
			onClose: () => closeClientOnly(0),
			onError: () => closeClientOnly(1),
		});

		if (head && head.length > 0) {
			decode(head);
		}
		socket.on('data', decode);
		socket.on('error', () => closeClientOnly(1));
		socket.on('close', () => closeClientOnly(0));

		while (pendingLines.length > 0 && !closing && !socket.destroyed) {
			const line = pendingLines.shift();
			socket.write(encodeWsFrame(0x1, line, true));
		}
	});
	req.end();
}

if (require.main === module) {
	runProxyMain();
}

module.exports = {
	shouldProxyArgs,
	encodeWsFrame,
	createWsFrameDecoder,
};
