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
	// O(N) chunk-queue accumulator: avoids O(N^2) Buffer.concat on multi-MB frames
	// and drops references to backing slabs immediately once drained.
	let chunks = [];
	let headOffset = 0;
	let totalBytes = 0;
	let fragOpcode = 0;
	let fragChunks = [];

	function peekBytes(count) {
		const out = Buffer.allocUnsafe(count);
		let copied = 0;
		let ci = 0;
		let off = headOffset;
		while (copied < count) {
			const c = chunks[ci];
			const avail = c.length - off;
			const take = Math.min(avail, count - copied);
			c.copy(out, copied, off, off + take);
			copied += take;
			ci++;
			off = 0;
		}
		return out;
	}

	function consumeBytes(count) {
		if (count === 0) {
			return Buffer.alloc(0);
		}
		totalBytes -= count;
		const first = chunks[0];
		const firstAvail = first.length - headOffset;
		if (firstAvail >= count) {
			// Copy out when partial so we never retain a multi-MB backing slab.
			const slice = firstAvail === count && headOffset === 0
				? first
				: Buffer.from(first.subarray(headOffset, headOffset + count));
			headOffset += count;
			if (headOffset >= first.length) {
				chunks.shift();
				headOffset = 0;
			}
			return slice;
		}
		const out = Buffer.allocUnsafe(count);
		let copied = 0;
		while (copied < count) {
			const c = chunks[0];
			const avail = c.length - headOffset;
			const take = Math.min(avail, count - copied);
			c.copy(out, copied, headOffset, headOffset + take);
			copied += take;
			headOffset += take;
			if (headOffset >= c.length) {
				chunks.shift();
				headOffset = 0;
			}
		}
		return out;
	}

	function discardBytes(count) {
		totalBytes -= count;
		let remaining = count;
		while (remaining > 0) {
			const c = chunks[0];
			const avail = c.length - headOffset;
			if (avail > remaining) {
				headOffset += remaining;
				return;
			}
			remaining -= avail;
			chunks.shift();
			headOffset = 0;
		}
	}

	return function push(chunk) {
		if (!chunk || chunk.length === 0) {
			return;
		}
		chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
		totalBytes += chunk.length;

		while (totalBytes >= 2) {
			const h2 = peekBytes(2);
			const b0 = h2[0];
			const b1 = h2[1];
			const fin = (b0 & 0x80) !== 0;
			const opcode = b0 & 0x0f;
			const masked = (b1 & 0x80) !== 0;
			let payloadLen = b1 & 0x7f;
			let offset = 2;
			if (payloadLen === 126) {
				if (totalBytes < 4) { break; }
				const h4 = peekBytes(4);
				payloadLen = h4.readUInt16BE(2);
				offset = 4;
			} else if (payloadLen === 127) {
				if (totalBytes < 10) { break; }
				const h10 = peekBytes(10);
				const bigLen = h10.readBigUInt64BE(2);
				if (bigLen > BigInt(Number.MAX_SAFE_INTEGER)) {
					chunks = [];
					headOffset = 0;
					totalBytes = 0;
					handlers.onError?.(new Error('WebSocket frame too large'));
					return;
				}
				payloadLen = Number(bigLen);
				offset = 10;
			}
			const maskLen = masked ? 4 : 0;
			if (totalBytes < offset + maskLen + payloadLen) {
				break;
			}
			discardBytes(offset);
			const mask = masked ? consumeBytes(4) : null;
			const payload = consumeBytes(payloadLen);
			if (mask) {
				for (let i = 0; i < payloadLen; i++) {
					payload[i] ^= mask[i & 3];
				}
			}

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
					fragChunks = [payload];
				}
			} else if (fragOpcode !== 0) {
				fragChunks.push(payload);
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

		if (totalBytes === 0) {
			chunks = [];
			headOffset = 0;
		}
	};
}

function runProxyMain() {
	const argv = process.argv.slice(2);
	const socketPath = (process.env.AEXUS_CODEX_DAEMON_SOCK || '').trim();
	const tokenFile = (process.env.AEXUS_CODEX_DAEMON_TOKEN_FILE || '').trim();
	const realBin = (process.env.AEXUS_CODEX_REAL_BIN || '').trim();

	let wsSocket = null;
	let fallbackChild = null;
	let upgraded = false;
	let closing = false;
	let fellBack = false;
	let stdinEnded = false;
	const pendingLines = [];
	let partialBuf = Buffer.alloc(0);

	const spawnFallback = (pipeStdin = false) => {
		if (!realBin) {
			process.exit(1);
			return;
		}
		const env = { ...process.env, AEXUS_CODEX_PROXY_BYPASS: '1' };
		delete env.ELECTRON_RUN_AS_NODE;
		const hasBuffered = pendingLines.length > 0 || partialBuf.length > 0;
		const usePipe = pipeStdin || hasBuffered || stdinEnded;
		const child = spawn(realBin, argv, {
			stdio: usePipe ? ['pipe', 'inherit', 'inherit'] : 'inherit',
			env,
			windowsHide: true,
		});
		fallbackChild = child;
		if (usePipe && child.stdin) {
			child.stdin.on('error', () => { });
			for (const lineBuf of pendingLines) {
				child.stdin.write(lineBuf);
				child.stdin.write('\n');
			}
			pendingLines.length = 0;
			if (partialBuf.length > 0) {
				child.stdin.write(partialBuf);
				partialBuf = Buffer.alloc(0);
			}
			if (stdinEnded) {
				child.stdin.end();
			} else {
				process.stdin.resume();
				process.stdin.pipe(child.stdin);
			}
		}
		child.on('error', () => process.exit(1));
		child.on('exit', (code, sig) => {
			fallbackChild = null;
			if (sig) {
				process.exit(1);
			} else {
				process.exit(code ?? 0);
			}
		});
	};

	const closeClientOnly = (code = 0) => {
		if (closing) {
			return;
		}
		closing = true;
		process.stdin.removeListener('data', onStdinData);
		process.stdin.removeListener('end', onStdinEnd);
		if (wsSocket && !wsSocket.destroyed) {
			try { wsSocket.write(encodeWsFrame(0x8, Buffer.alloc(0), true)); } catch { /* ignore */ }
			wsSocket.end();
			wsSocket.destroy();
		}
		process.exit(code);
	};

	// Unified signal handler: kills fallback child if in fallback mode (zero orphan leak),
	// or closes ONLY our client WebSocket when connected to the detached daemon.
	const onSignal = sig => {
		if (fallbackChild) {
			const child = fallbackChild;
			try { child.kill(sig); } catch { /* ignore */ }
			const forceTimer = setTimeout(() => {
				try { child.kill('SIGKILL'); } catch { /* ignore */ }
				process.exit(1);
			}, 3000);
			forceTimer.unref?.();
			return;
		}
		closeClientOnly(0);
	};
	process.on('SIGTERM', () => onSignal('SIGTERM'));
	process.on('SIGINT', () => onSignal('SIGINT'));

	if (!shouldProxyArgs(argv) || !socketPath || !tokenFile) {
		spawnFallback(false);
		return;
	}

	let token = '';
	try {
		token = fs.readFileSync(tokenFile, 'utf8').trim();
	} catch {
		spawnFallback(false);
		return;
	}
	if (!token) {
		spawnFallback(false);
		return;
	}

	const emitLine = lineBuf => {
		if (!lineBuf || lineBuf.length === 0) {
			return;
		}
		if (upgraded && wsSocket && !wsSocket.destroyed) {
			wsSocket.write(encodeWsFrame(0x1, lineBuf, true));
		} else if (!closing) {
			pendingLines.push(lineBuf);
		}
	};

	const onStdinData = chunk => {
		const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
		const combined = partialBuf.length > 0 ? Buffer.concat([partialBuf, buf]) : buf;
		let start = 0;
		while (start < combined.length) {
			const nl = combined.indexOf(0x0a, start);
			if (nl < 0) {
				break;
			}
			const end = nl > start && combined[nl - 1] === 0x0d ? nl - 1 : nl;
			if (end > start) {
				emitLine(Buffer.from(combined.subarray(start, end)));
			}
			start = nl + 1;
		}
		partialBuf = start < combined.length ? Buffer.from(combined.subarray(start)) : Buffer.alloc(0);
	};

	const onStdinEnd = () => {
		stdinEnded = true;
		if (partialBuf.length > 0) {
			const end = partialBuf[partialBuf.length - 1] === 0x0d ? partialBuf.length - 1 : partialBuf.length;
			if (end > 0) {
				emitLine(Buffer.from(partialBuf.subarray(0, end)));
			}
			partialBuf = Buffer.alloc(0);
		}
		if (upgraded) {
			closeClientOnly(0);
		}
	};

	process.stdin.on('data', onStdinData);
	process.stdin.on('end', onStdinEnd);
	process.stdout.on('error', () => closeClientOnly(0));
	process.stdout.on('drain', () => {
		if (!closing && wsSocket && !wsSocket.destroyed) {
			wsSocket.resume();
		}
	});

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

	const fallbackOnce = () => {
		if (fellBack || upgraded || closing) {
			return;
		}
		fellBack = true;
		process.stdin.removeListener('data', onStdinData);
		process.stdin.removeListener('end', onStdinEnd);
		spawnFallback(true);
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
					const out = text.endsWith('\n') ? text : text + '\n';
					if (!process.stdout.write(out) && !socket.destroyed) {
						socket.pause();
					}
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
			const lineBuf = pendingLines.shift();
			socket.write(encodeWsFrame(0x1, lineBuf, true));
		}
		if (stdinEnded) {
			closeClientOnly(0);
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
