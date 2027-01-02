/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

'use strict';

const vscode = require('vscode');
const { spawn, execFile } = require('node:child_process');
const { createHash, randomBytes } = require('node:crypto');
const { createServer } = require('node:net');
const { createInterface } = require('node:readline');
const { join } = require('node:path');
const http = require('node:http');
const fs = require('node:fs');

const IDLE_HOST_TTL_MS = 3 * 60 * 1000;
const RECONNECT_BACKOFF_MS = [1000, 2000, 4000, 8000, 15000];
const SPAWN_PRESSURE_COOLDOWN_MS = 15000;
const IS_ALIVE_RECONNECT_WAIT_MS = 5000;
const THEME_SSE_READY_TIMEOUT_MS = 15000;
const cachedWebviewAssets = new Map();
const SAFE_SESSION_ID_RE = /^[A-Za-z0-9._:/-]{1,128}$/;
const UNSAFE_TITLE_URL_RE = /^(?:https?:\/\/|(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:[/?#]|$)|[a-z][a-z0-9+.-]*:\/\/)/i;
const UNSAFE_TITLE_PARAM_RE = /(?:[?&#]|^|\s)(?:tkn|aexusViewId|aexusViewPort|aexusRemote|aexusTheme|aexusThemeKind)=/i;

function normalizeThemeKind(rawKind) {
	if (rawKind === 'light' || rawKind === 'dark' || rawKind === 'hcLight' || rawKind === 'hcDark') {
		return rawKind;
	}
	// Map vscode.ColorThemeKind numeric enum values (Light=1, Dark=2, HighContrast=3, HighContrastLight=4).
	if (rawKind === 1) { return 'light'; }
	if (rawKind === 3) { return 'hcDark'; }
	if (rawKind === 4) { return 'hcLight'; }
	return 'dark';
}

function defaultThemeForKind(kind) {
	switch (kind) {
		case 'light': return 'Default Light Modern';
		case 'hcLight': return 'Default High Contrast Light';
		case 'hcDark': return 'Default High Contrast';
		case 'dark':
		default:
			return 'Default Dark Modern';
	}
}

function normalizeThemePayload(payload) {
	const kind = normalizeThemeKind(payload && typeof payload === 'object' ? payload.kind : undefined);
	const rawTheme = payload && typeof payload === 'object' && typeof payload.theme === 'string'
		? payload.theme.trim()
		: '';
	return {
		theme: rawTheme || defaultThemeForKind(kind),
		kind,
	};
}

function readFallbackHostTheme() {
	const kind = normalizeThemeKind(vscode.window?.activeColorTheme?.kind);
	let theme = '';
	try {
		const winCfg = vscode.workspace?.getConfiguration?.('window');
		const wbCfg = vscode.workspace?.getConfiguration?.('workbench');
		const autoDetectScheme = Boolean(winCfg?.get?.('autoDetectColorScheme'));
		const autoDetectHighContrast = winCfg?.get?.('autoDetectHighContrast') !== false;
		const isHc = kind === 'hcLight' || kind === 'hcDark';
		let configured;
		if (autoDetectScheme || (isHc && autoDetectHighContrast)) {
			const preferredKey = kind === 'light'
				? 'preferredLightColorTheme'
				: kind === 'hcLight'
					? 'preferredHighContrastLightColorTheme'
					: kind === 'hcDark'
						? 'preferredHighContrastColorTheme'
						: 'preferredDarkColorTheme';
			configured = wbCfg?.get?.(preferredKey);
		} else {
			configured = wbCfg?.get?.('colorTheme');
		}
		if (typeof configured === 'string') {
			theme = configured.trim();
		}
	} catch { /* ignore */ }
	return {
		theme: theme || defaultThemeForKind(kind),
		kind,
	};
}

function formatThemeSseEvent(themeState) {
	const normalized = normalizeThemePayload(themeState);
	return `event: theme\ndata: ${JSON.stringify(normalized)}\n\n`;
}

function normalizeThemeHostKey(rawHostKey) {
	return String(rawHostKey || '').trim().toLowerCase();
}

function createThemeEventHub(initialTheme) {
	let currentTheme = normalizeThemePayload(initialTheme);
	let hasExplicitTheme = false;
	const clients = new Set();
	const pending = new Set();
	const endClient = client => {
		clients.delete(client);
		try { client.res.end(); } catch { /* ignore */ }
	};
	const abortPending = entry => {
		pending.delete(entry);
		try { entry.abort(); } catch { /* ignore */ }
	};
	return {
		getCurrentTheme() {
			return currentTheme;
		},
		hasExplicitTheme() {
			return hasExplicitTheme;
		},
		setFallbackTheme(next) {
			if (!hasExplicitTheme) {
				currentTheme = normalizeThemePayload(next);
			}
			return currentTheme;
		},
		broadcast(next, { explicit = true, force = false } = {}) {
			if (!explicit && hasExplicitTheme) {
				return currentTheme;
			}
			if (explicit) {
				hasExplicitTheme = true;
			}
			const normalized = normalizeThemePayload(next);
			const unchanged = !force && currentTheme.theme === normalized.theme && currentTheme.kind === normalized.kind;
			currentTheme = normalized;
			if (unchanged) {
				return currentTheme;
			}
			const chunk = formatThemeSseEvent(currentTheme);
			for (const client of [...clients]) {
				if (client.res.writableEnded || client.res.destroyed) {
					clients.delete(client);
					continue;
				}
				try {
					client.res.write(chunk);
				} catch {
					endClient(client);
				}
			}
			return currentTheme;
		},
		addPending(entry) {
			pending.add(entry);
		},
		removePending(entry) {
			pending.delete(entry);
		},
		addClient(client) {
			clients.add(client);
		},
		removeClient(client) {
			clients.delete(client);
		},
		closeHandle(handle) {
			for (const entry of [...pending]) {
				if (entry.handle === handle) {
					abortPending(entry);
				}
			}
			for (const client of [...clients]) {
				if (client.handle === handle) {
					endClient(client);
				}
			}
		},
		closeHost(rawHostKey) {
			const hostKey = normalizeThemeHostKey(rawHostKey);
			if (!hostKey) { return; }
			for (const entry of [...pending]) {
				if (entry.hostKey === hostKey) {
					abortPending(entry);
				}
			}
			for (const client of [...clients]) {
				if (client.hostKey === hostKey) {
					endClient(client);
				}
			}
		},
		closeHostOriginMismatch(rawHostKey, expectedOrigin) {
			const hostKey = normalizeThemeHostKey(rawHostKey);
			if (!hostKey) { return; }
			for (const client of [...clients]) {
				if (client.hostKey === hostKey && client.origin !== expectedOrigin) {
					endClient(client);
				}
			}
		},
		closeAll() {
			for (const entry of [...pending]) {
				abortPending(entry);
			}
			for (const client of [...clients]) {
				endClient(client);
			}
		},
		get clientCount() {
			return clients.size;
		},
		get pendingCount() {
			return pending.size;
		},
	};
}

function isUnsafeOrUrlSessionTitle(label) {
	if (!label) { return false; }
	return UNSAFE_TITLE_URL_RE.test(label) || UNSAFE_TITLE_PARAM_RE.test(label);
}

function sanitizeSessionLabel(raw) {
	const cleaned = typeof raw === 'string' ? raw.replace(/[\r\n]+/g, ' ').trim().slice(0, 200) : '';
	return cleaned && !isUnsafeOrUrlSessionTitle(cleaned) ? cleaned : undefined;
}

function posixSingleQuote(value) {
	return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

function buildClaudeForkFindScript(slug, label, parentId) {
	const inlineNode = [
		'const fs = require("fs"), path = require("path"), os = require("os");',
		'const root = path.join(os.homedir(), ".claude", "projects");',
		'const slug = process.argv[1], wantTitle = process.argv[2], parentId = process.argv[3];',
		'if (!fs.existsSync(root)) process.exit(0);',
		'const now = Date.now(), HEAD = 65536, TAIL = 262144;',
		'const readBounded = (filePath, size) => {',
		'  const fd = fs.openSync(filePath, "r");',
		'  try {',
		'    if (size <= HEAD + TAIL) {',
		'      const buf = Buffer.alloc(size);',
		'      const n = fs.readSync(fd, buf, 0, size, 0);',
		'      return buf.toString("utf8", 0, n);',
		'    }',
		'    const head = Buffer.alloc(HEAD);',
		'    const hn = fs.readSync(fd, head, 0, HEAD, 0);',
		'    const tail = Buffer.alloc(TAIL);',
		'    const tn = fs.readSync(fd, tail, 0, TAIL, Math.max(0, size - TAIL));',
		'    return head.toString("utf8", 0, hn) + "\\n" + tail.toString("utf8", 0, tn);',
		'  } finally { fs.closeSync(fd); }',
		'};',
		'const scanDir = dir => {',
		'  if (!fs.existsSync(dir)) return [];',
		'  return fs.readdirSync(dir).filter(f => f.endsWith(".jsonl")).map(f => {',
		'    const full = path.join(dir, f);',
		'    try { const st = fs.statSync(full); return { id: f.slice(0, -6), full, mtime: st.mtimeMs, size: st.size }; } catch { return null; }',
		'  }).filter(x => x && x.id !== parentId && now - x.mtime < 30000);',
		'};',
		'let files = scanDir(path.join(root, slug));',
		'if (!files.length) {',
		'  for (const d of fs.readdirSync(root)) {',
		'    const p = path.join(root, d);',
		'    try { if (fs.statSync(p).isDirectory()) files.push(...scanDir(p)); } catch {}',
		'  }',
		'}',
		'files.sort((a, b) => b.mtime - a.mtime);',
		'const needle = wantTitle ? JSON.stringify(wantTitle) : "";',
		'for (const f of files) {',
		'  if (!needle) break;',
		'  try {',
		'    const text = readBounded(f.full, f.size);',
		'    if (text.includes(needle)) { console.log(f.id); process.exit(0); }',
		'  } catch {}',
		'}',
		'if (files[0] && now - files[0].mtime < 12000) console.log(files[0].id);',
	].join('\n');
	return `node -e ${posixSingleQuote(inlineNode)} -- ${posixSingleQuote(slug)} ${posixSingleQuote(label)} ${posixSingleQuote(parentId)}`;
}

function normalizeSessionMetaPayload(body) {
	if (!body || typeof body !== 'object') { return undefined; }
	const engine = typeof body.engine === 'string' ? body.engine.trim() : '';
	const folderPath = typeof body.folderPath === 'string' ? body.folderPath.trim() : '';
	const rawSessionId = typeof body.sessionId === 'string' ? body.sessionId.trim() : '';
	if (rawSessionId && (!SAFE_SESSION_ID_RE.test(rawSessionId) || rawSessionId.includes('..'))) {
		return undefined;
	}
	const sessionId = rawSessionId || undefined;
	const label = sanitizeSessionLabel(body.label);
	if (!sessionId && !label) {
		return undefined;
	}
	return {
		engine: engine || undefined,
		folderPath: folderPath || undefined,
		sessionId,
		label,
		custom: Boolean(body.custom),
	};
}

function isLocalSpawnPressureError(error) {
	if (!error) { return false; }
	const code = typeof error === 'object' ? error.code : undefined;
	if (code === 'EAGAIN' || code === 'ENOMEM' || code === 'EMFILE' || code === 'ENFILE') { return true; }
	const msg = error instanceof Error ? error.message : String(error);
	return /\b(?:EAGAIN|ENOMEM|EMFILE|ENFILE)\b|cannot allocate memory|resource temporarily unavailable/i.test(msg);
}

function getWebviewAssets(root) {
	let assets = cachedWebviewAssets.get(root);
	if (!assets) {
		assets = new Map(['index.html', 'service-worker.js', 'fake.html'].map(name =>
			['/' + name, fs.readFileSync(join(root, 'out/vs/workbench/contrib/webview/browser/pre', name))]));
		cachedWebviewAssets.set(root, assets);
	}
	return assets;
}

function cancelPortForward(remote, localPort, remotePort) {
	if (!remote?.socket || !localPort || !remotePort) { return; }
	try {
		execFile(remote.ssh, ['-S', remote.socket, '-O', 'cancel', '-L', `127.0.0.1:${localPort}:127.0.0.1:${remotePort}`, '--', remote.alias],
			{ windowsHide: true, timeout: 3000 }, () => {});
	} catch { /* ignore */ }
}

async function freePort(preferred) {
	const tryBind = port => new Promise((resolve, reject) => {
		const server = createServer();
		server.once('error', reject);
		server.listen(port, '127.0.0.1', () => {
			const address = server.address();
			server.close();
			if (address && typeof address !== 'string') { resolve(address.port); }
			else { reject(new Error('Could not allocate a local SSH connection.')); }
		});
	});
	if (Number.isInteger(preferred) && preferred > 1024 && preferred < 65535) {
		try { return await tryBind(preferred); } catch { /* Fall back to ephemeral port */ }
	}
	return tryBind(0);
}

// Deterministic per-host loopback port so the persistent remote WebContentsView
// browser session keeps the same origin and reuses HTTP disk cache + V8 code cache
// for the remote workbench bundle across sessions and restarts.
function preferredHostPort(alias) {
	const normalized = String(alias || '').trim().toLowerCase();
	const digest = createHash('sha256').update(normalized).digest();
	return 41000 + (digest.readUInt16BE(0) % 8000);
}

function shutdownRemote(remote) {
	try { remote.child.stdin.end(); } catch { /* ignore */ }
	if (remote.socket) {
		try {
			execFile(remote.ssh, ['-S', remote.socket, '-O', 'exit', '--', remote.alias], { windowsHide: true, timeout: 3000 }, () => {
				try { fs.unlinkSync(remote.socket); } catch { /* ignore */ }
			});
		} catch { /* ignore */ }
	}
	setTimeout(() => {
		try {
			if (remote.child.exitCode === null && !remote.child.killed) {
				remote.child.kill('SIGTERM');
			}
		} catch { /* ignore */ }
		if (remote.socket) {
			try { fs.unlinkSync(remote.socket); } catch { /* ignore */ }
		}
	}, 1500).unref?.();
}

// Use the existing SSH connection. Only loopback HTTP services requested
// by this workbench's asExternalUri resolver are forwarded.
function probeHttpTunnel(port, timeoutMs = 5000) {
	const attempt = () => new Promise(resolve => {
		let settled = false;
		const finish = ok => {
			if (!settled) {
				settled = true;
				resolve(ok);
			}
		};
		const req = http.get({ host: '127.0.0.1', port, path: '/', agent: false, timeout: timeoutMs }, res => {
			res.resume();
			// Any HTTP response (200/302/403) proves the remote server-main.js answered over the SSH Unix socket.
			finish(typeof res.statusCode === 'number' && res.statusCode > 0);
		});
		req.on('timeout', () => { req.destroy(); finish(false); });
		req.on('error', () => finish(false));
	});
	return attempt().then(ok => ok ? true : attempt());
}

async function forward(remote, port, preferredLocalPort = 0) {
	const local = await freePort(preferredLocalPort);
	await new Promise((resolve, reject) => {
		execFile(remote.ssh, ['-S', remote.socket, '-O', 'forward', '-L', `127.0.0.1:${local}:127.0.0.1:${port}`, '--', remote.alias],
			{ windowsHide: true, timeout: 10000 }, error => error ? reject(error) : resolve());
	});
	return local;
}

async function forwardUnixSocket(ssh, ctlSocket, alias, preferredPort, remoteSock) {
	const cancelForward = port => new Promise(resolve => {
		execFile(ssh, ['-S', ctlSocket, '-O', 'cancel', '-L', `127.0.0.1:${port}:${remoteSock}`, '--', alias],
			{ windowsHide: true, timeout: 3000 }, () => resolve());
	});
	const tryForward = async port => {
		await new Promise((resolve, reject) => {
			execFile(ssh, ['-S', ctlSocket, '-O', 'forward', '-L', `127.0.0.1:${port}:${remoteSock}`, '--', alias],
				{ windowsHide: true, timeout: 10000 }, error => error ? reject(error) : resolve());
		});
		return port;
	};
	const primary = await freePort(preferredPort);
	try {
		return await tryForward(primary);
	} catch {
		await cancelForward(primary);
		try {
			return await tryForward(primary);
		} catch {
			const fallback = await freePort(0);
			return await tryForward(fallback);
		}
	}
}

function startAssets(root, host, handle, leasePorts, themeHub, opts) {
	const scopes = new Set();
	const assets = getWebviewAssets(root);
	const server = http.createServer(async (req, res) => {
		const themeEventsMatch = /^\/theme-events\/([a-f0-9-]+)$/.exec(req.url);
		if (themeEventsMatch) {
			const addr = server.address();
			const listenPort = addr && typeof addr === 'object' ? addr.port : 0;
			if (themeEventsMatch[1] !== handle || !listenPort || req.headers.host !== `127.0.0.1:${listenPort}`) {
				res.writeHead(403).end();
				return;
			}
			if (req.method !== 'GET') {
				res.writeHead(405).end();
				return;
			}
			const activeHub = themeHub || createThemeEventHub(readFallbackHostTheme());
			const hostKey = normalizeThemeHostKey(host?.key || host?.alias);
			const readyTimeoutMs = typeof opts?.themeReadyTimeoutMs === 'number' && opts.themeReadyTimeoutMs > 0
				? opts.themeReadyTimeoutMs
				: THEME_SSE_READY_TIMEOUT_MS;
			let aborted = false;
			let readyTimer;
			let rejectPending;
			const abortPromise = new Promise((_, reject) => { rejectPending = reject; });
			const abortPendingRequest = statusCode => {
				if (aborted) { return; }
				aborted = true;
				if (readyTimer !== undefined) {
					clearTimeout(readyTimer);
					readyTimer = undefined;
				}
				activeHub.removePending(pendingEntry);
				res.off('close', onPrematureClose);
				req.off('aborted', onPrematureClose);
				if (!res.headersSent && !res.writableEnded && !res.destroyed) {
					try { res.writeHead(statusCode).end(); } catch { /* ignore */ }
				} else if (!res.writableEnded && !res.destroyed) {
					try { res.end(); } catch { /* ignore */ }
				}
				rejectPending(new Error('Theme SSE readiness aborted'));
			};
			const onPrematureClose = () => {
				if (!res.writableEnded) {
					abortPendingRequest(503);
				}
			};
			const pendingEntry = {
				handle,
				hostKey,
				abort: () => abortPendingRequest(503),
			};
			activeHub.addPending(pendingEntry);
			res.once('close', onPrematureClose);
			req.once('aborted', onPrematureClose);
			readyTimer = setTimeout(() => abortPendingRequest(503), readyTimeoutMs);
			readyTimer.unref?.();
			try {
				const remote = await Promise.race([host.ready, abortPromise]);
				if (readyTimer !== undefined) {
					clearTimeout(readyTimer);
					readyTimer = undefined;
				}
				activeHub.removePending(pendingEntry);
				res.off('close', onPrematureClose);
				req.off('aborted', onPrematureClose);
				if (aborted || !server.listening || req.destroyed || res.destroyed || host?.dead || host?.disposed) {
					if (!res.headersSent && !res.writableEnded && !res.destroyed) {
						res.writeHead(503).end();
					} else if (!res.writableEnded && !res.destroyed) {
						res.end();
					}
					return;
				}
				const origin = `http://127.0.0.1:${remote.port}`;
				if (req.headers.origin !== origin) {
					res.writeHead(403).end();
					return;
				}
				res.writeHead(200, {
					'Access-Control-Allow-Origin': origin,
					'Content-Type': 'text/event-stream',
					'Cache-Control': 'no-cache',
					'Connection': 'keep-alive',
				});
				res.flushHeaders?.();
				const client = {
					res,
					handle,
					hostKey: hostKey || normalizeThemeHostKey(remote?.alias),
					origin,
				};
				activeHub.addClient(client);
				const cleanup = () => { activeHub.removeClient(client); };
				res.once('close', cleanup);
				res.once('error', cleanup);
				try {
					res.write(formatThemeSseEvent(activeHub.getCurrentTheme()));
				} catch {
					cleanup();
					try { res.end(); } catch { /* ignore */ }
				}
			} catch {
				if (readyTimer !== undefined) {
					clearTimeout(readyTimer);
					readyTimer = undefined;
				}
				activeHub.removePending(pendingEntry);
				res.off('close', onPrematureClose);
				req.off('aborted', onPrematureClose);
				if (aborted) {
					return;
				}
				if (!res.headersSent) {
					res.writeHead(502).end();
				} else {
					try { res.end(); } catch { /* ignore */ }
				}
			}
			return;
		}
		const hostOpenMatch = /^\/(open-in-host|open-fork)\/([a-f0-9-]+)$/.exec(req.url);
		if (hostOpenMatch) {
			if (hostOpenMatch[2] !== handle || req.headers.host !== `127.0.0.1:${server.address().port}`) {
				res.writeHead(403).end();
				return;
			}
			try {
				const remote = await host.ready;
				const origin = `http://127.0.0.1:${remote.port}`;
				if (req.headers.origin && req.headers.origin !== origin) { res.writeHead(403).end(); return; }
				res.setHeader('Access-Control-Allow-Origin', origin);
				res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
				res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
				if (req.method === 'OPTIONS') {
					res.writeHead(204).end();
					return;
				}
				if (req.method !== 'POST') {
					res.writeHead(405).end();
					return;
				}
				res.setHeader('Content-Type', 'application/json');
				const chunks = [];
				for await (const chunk of req) { chunks.push(chunk); }
				const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
				const kind = hostOpenMatch[1] === 'open-fork' ? 'session' : String(body.kind || '');

				if (kind === 'file') {
					const filePath = typeof body.filePath === 'string' ? body.filePath : '';
					if (!filePath) { res.end(JSON.stringify({ opened: false })); return; }
					const uri = vscode.Uri.from({ scheme: 'aexus-ssh', authority: remote.alias, path: filePath });
					const opened = Boolean(await vscode.commands.executeCommand('_aexus.openRemoteFileInHost', uri, body.selection));
					res.end(JSON.stringify({ opened }));
					return;
				}

				if (kind === 'virtualFile') {
					const content = typeof body.content === 'string' ? body.content : undefined;
					if (content === undefined) { res.end(JSON.stringify({ opened: false })); return; }
					const opened = Boolean(await vscode.commands.executeCommand('_aexus.openRemoteVirtualFileInHost', {
						alias: remote.alias,
						content,
						languageId: typeof body.languageId === 'string' ? body.languageId : undefined,
						label: typeof body.label === 'string' ? body.label : 'Remote Output',
						resourceKey: typeof body.resourceKey === 'string' ? body.resourceKey : undefined,
						selection: body.selection,
					}));
					res.end(JSON.stringify({ opened }));
					return;
				}

				if (kind === 'diff') {
					const originalPath = typeof body.originalPath === 'string' ? body.originalPath : '';
					const modifiedPath = typeof body.modifiedPath === 'string' ? body.modifiedPath : '';
					const originalUri = originalPath ? vscode.Uri.from({ scheme: 'aexus-ssh', authority: remote.alias, path: originalPath }) : undefined;
					const modifiedUri = modifiedPath ? vscode.Uri.from({ scheme: 'aexus-ssh', authority: remote.alias, path: modifiedPath }) : undefined;
					const opened = Boolean(await vscode.commands.executeCommand('_aexus.openRemoteDiffInHost', {
						alias: remote.alias,
						originalUri,
						modifiedUri,
						originalContent: typeof body.originalContent === 'string' ? body.originalContent : undefined,
						originalLanguageId: typeof body.originalLanguageId === 'string' ? body.originalLanguageId : undefined,
						modifiedContent: typeof body.modifiedContent === 'string' ? body.modifiedContent : undefined,
						modifiedLanguageId: typeof body.modifiedLanguageId === 'string' ? body.modifiedLanguageId : undefined,
						label: typeof body.label === 'string' ? body.label : undefined,
					}));
					res.end(JSON.stringify({ opened }));
					return;
				}

				if (kind === 'sessionMeta') {
					const meta = normalizeSessionMetaPayload(body);
					if (!meta) {
						res.end(JSON.stringify({ updated: false }));
						return;
					}
					await vscode.commands.executeCommand('_aexus.updateRemoteTabSession', {
						handle,
						alias: remote.alias,
						folderPath: meta.folderPath,
						engine: meta.engine,
						sessionId: meta.sessionId,
						label: meta.label,
						custom: meta.custom,
					});
					res.end(JSON.stringify({ updated: true }));
					return;
				}

				if (kind === 'session' || kind === 'fork') {
					const folderPath = typeof body.folderPath === 'string' ? body.folderPath : '';
					const engine = typeof body.engine === 'string' ? body.engine : 'claude';
					const label = sanitizeSessionLabel(body.label) || '';
					const parentId = typeof body.parentId === 'string' ? body.parentId : '';
					let targetId = typeof body.sessionId === 'string' ? body.sessionId.trim() : '';

					if (!targetId && engine === 'claude' && folderPath) {
						const slug = folderPath.replace(/[^a-zA-Z0-9]/g, '-');
						const findScript = buildClaudeForkFindScript(slug, label, parentId);
						const delays = [0, 300, 700, 1400];
						for (const delay of delays) {
							if (delay > 0) { await new Promise(r => setTimeout(r, delay)); }
							targetId = await new Promise(resolve => {
								execFile(remote.ssh, ['-S', remote.socket, '--', remote.alias, findScript], { windowsHide: true, timeout: 6000 }, (err, stdout) => {
									resolve(err ? '' : String(stdout || '').trim().split(/\r?\n/)[0] || '');
								});
							});
							if (targetId) { break; }
						}
					}

					if (!targetId || !folderPath) {
						res.end(JSON.stringify({ promoted: false }));
						return;
					}
					const reqUri = vscode.Uri.from({ scheme: 'aexus-native', authority: 'aexus+' + remote.alias, path: folderPath, query: engine, fragment: targetId });
					const sessUri = vscode.Uri.from({ scheme: 'aexus-' + engine, path: '/' + targetId });
					const promoted = Boolean(await vscode.commands.executeCommand('_aexus.openRemoteTab', reqUri, sessUri, label || undefined));
					res.end(JSON.stringify({ promoted, ...(targetId ? { sessionId: targetId } : {}) }));
					return;
				}

				res.end(JSON.stringify({ opened: false, promoted: false }));
			} catch (err) {
				console.error('[aexus-remote] open-in-host failed:', err);
				if (!res.headersSent) {
					res.writeHead(200, { 'Content-Type': 'application/json' });
				}
				res.end(JSON.stringify({ opened: false, promoted: false, error: err instanceof Error ? err.message : String(err) }));
			}
			return;
		}
		const match = /^\/forward\/([a-f0-9-]+)\/(\d{1,5})$/.exec(req.url);
		if (req.method === 'POST' && match) {
			const port = Number(match[2]);
			if (match[1] !== handle || port < 1024 || port > 65535 || req.headers.host !== `127.0.0.1:${server.address().port}`) {
				res.writeHead(403).end();
				return;
			}
			try {
				const remote = await host.ready;
				const origin = `http://127.0.0.1:${remote.port}`;
				if (req.headers.origin !== origin) { res.writeHead(403).end(); return; }
				res.setHeader('Access-Control-Allow-Origin', origin);
				let entry = host.ports.get(port);
				if (!entry) {
					entry = { promise: forward(remote, port), refs: new Set() };
					host.ports.set(port, entry);
				}
				entry.refs.add(handle);
				leasePorts.add(port);
				res.end(String(await entry.promise));
			} catch {
				const entry = host.ports.get(port);
				if (entry) {
					entry.refs.delete(handle);
					if (entry.refs.size === 0) { host.ports.delete(port); }
				}
				leasePorts.delete(port);
				res.writeHead(502).end();
			}
			return;
		}
		let file = req.url.split('?')[0];
		if (req.headers.host === `localhost:${server.address().port}`) {
			// Antigravity accepts localhost but not its subdomains. Each
			// tab owns its port and may mount multiple webviews (e.g. chat
			// panel + artifact/settings custom editors + built-in previews)
			// bound to this tab's parentOrigin, each isolated by its own path scope.
			const parts = /^\/([a-v0-9]{52})(\/[^/]+)$/.exec(file);
			if (parts && parts[2] === '/index.html') {
				const params = new URL(req.url, 'http://localhost').searchParams;
				const remote = await host.ready;
				const extId = params.get('extensionId') || '';
				const allowedExt = extId === 'google.google-antigravity' || extId.startsWith('vscode.');
				if (params.get('parentOrigin') === `http://127.0.0.1:${remote.port}` && allowedExt) {
					scopes.add(parts[1]);
				} else { res.writeHead(403).end(); return; }
			}
			if (!parts || !scopes.has(parts[1])) { res.writeHead(404).end(); return; }
			file = parts[2];
		} else if (!/^[a-v0-9]{52}\.localhost:\d+$/.test(req.headers.host || '')) {
			res.writeHead(404).end();
			return;
		}
		const data = assets.get(file);
		if (!data) {
			res.writeHead(404);
			res.end();
			return;
		}
		res.setHeader('Content-Type', file.endsWith('.js') ? 'application/javascript' : 'text/html');
		res.end(data);
	});
	return new Promise((resolve, reject) => {
		server.once('error', reject);
		server.listen(0, '127.0.0.1', () => resolve(server));
	});
}

async function resolveHostAlias(rawAlias) {
	const trimmed = String(rawAlias || '').trim();
	if (!trimmed) {
		return { key: '', sshAlias: '', target: undefined };
	}
	const target = await vscode.commands.executeCommand('aexus.ade.getCloudHostSshContext', trimmed).catch(() => undefined);
	const sshAlias = (target?.alias || trimmed).trim();
	return { key: sshAlias.toLowerCase(), sshAlias, target };
}

function connectInlineOnce(alias, target, ssh, version, portKey, forceRestart, preferredPortOverride) {
	const token = randomBytes(32).toString('hex');
	const socket = '/tmp/aexus-' + randomBytes(12).toString('hex') + '.ctl';
	const args = ['-T', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', '-o', 'ExitOnForwardFailure=yes',
		'-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=6', '-o', 'TCPKeepAlive=yes',
		'-o', 'ControlMaster=yes', '-o', 'ControlPersist=no', '-S', socket];
	if (target.effectiveSshConfigPath) { args.push('-F', target.effectiveSshConfigPath); }
	// Reuse a persistent per-version server-main.js daemon (with upstream auto-shutdown)
	// so reconnects, app restarts, and hot-updates skip cold Node server startup.
	const launch = `set -e
umask 077
base_root="$HOME/.aexus-code-server/bin/${version}"
root="$base_root"
run="$HOME/.aexus-code-server/run/inline-${version}"
if test -f "$base_root/current-commit"; then
  cur_commit=$(tr -d '\\r\\n' < "$base_root/current-commit" 2>/dev/null || true)
  case "$cur_commit" in
    ''|*[!A-Za-z0-9._-]*|*..*|.*) cur_commit='' ;;
  esac
  if test -n "$cur_commit"; then
    cand_root="$HOME/.aexus-code-server/bin/${version}-commits/$cur_commit"
    if test -x "$cand_root/node" && test -f "$cand_root/out/server-main.js"; then
      root="$cand_root"
      run="$HOME/.aexus-code-server/run/inline-${version}-$cur_commit"
    fi
  fi
fi
test -x "$root/node" || { echo 'Aexus remote server is not installed' >&2; exit 1; }
mkdir -p "$run"
chmod 700 "$run"
read -r new_token
stamp=$(for f in "$root/out/server-main.js" "$root/out/vs/code/browser/workbench/workbench.js" "$root/out/vs/code/browser/workbench/workbench.css" "$root/product.json"; do stat -c '%Y-%s' "$f" 2>/dev/null || stat -f '%m-%z' "$f" 2>/dev/null || echo 0; done | tr '\\n' ':')
stamp_hash=$(printf %s "$stamp" | cksum | awk '{print $1}')
make_sock_path() {
  _cand="$1/server.sock"
  if test "$(printf %s "$_cand" | wc -c)" -le 96; then
    printf %s "$_cand"
  else
    _sdir="/tmp/ax-$(id -u)"
    mkdir -p "$_sdir"
    chmod 700 "$_sdir"
    _sh=$(printf %s "$1" | cksum | awk '{print $1}')
    printf '%s/%s.sock' "$_sdir" "$_sh"
  fi
}
sock_healthy() {
  test -S "$1" || return 1
  "$root/node" -e 'const http=require("http");const req=http.get({socketPath:process.argv[1],path:"/",timeout:1500},res=>{res.resume();process.exit(res.statusCode>0?0:1);});req.on("timeout",()=>{req.destroy();process.exit(1);});req.on("error",()=>process.exit(1));' -- "$1" 2>/dev/null
}
pid_alive() {
  test -f "$1" || return 1
  _p=$(cat "$1" 2>/dev/null || true)
  test -n "$_p" && kill -0 "$_p" 2>/dev/null && ps -p "$_p" -o args= 2>/dev/null | grep -Fq "server-main.js"
}
sock=$(make_sock_path "$run")
reused=0
force_restart="${forceRestart ? 1 : 0}"
if pid_alive "$run/server.pid" && test -S "$sock"; then
  saved_stamp=$(cat "$run/server.stamp" 2>/dev/null || true)
  if test "$force_restart" -eq 0; then
    if test -f "$run/key" && test "$saved_stamp" = "$stamp"; then
      reused=1
    else
      # Never kill a live daemon serving active tabs; isolate the updated stamp in its own run dir.
      run="\${run}-s\${stamp_hash}"
      mkdir -p "$run"
      chmod 700 "$run"
      sock=$(make_sock_path "$run")
      if pid_alive "$run/server.pid" && test -f "$run/key" && test -S "$sock" && test "$(cat "$run/server.stamp" 2>/dev/null)" = "$stamp"; then
        reused=1
      fi
    fi
  else
    if sock_healthy "$sock"; then
      # Socket is healthy and serving live tabs; never kill it on a reconnect retry.
      if test -f "$run/key" && test "$saved_stamp" = "$stamp"; then
        reused=1
      else
        run="\${run}-s\${stamp_hash}"
        mkdir -p "$run"
        chmod 700 "$run"
        sock=$(make_sock_path "$run")
        if pid_alive "$run/server.pid" && test -f "$run/key" && test -S "$sock" && test "$(cat "$run/server.stamp" 2>/dev/null)" = "$stamp" && sock_healthy "$sock"; then
          reused=1
        fi
      fi
    fi
  fi
fi
if test "$reused" -eq 0; then
  if pid_alive "$run/server.pid"; then
    # Never kill a live server-main.js daemon even on forceRestart or transient socket probe failure.
    run="\${run}-r\${stamp_hash}-$$"
    mkdir -p "$run"
    chmod 700 "$run"
    sock=$(make_sock_path "$run")
  else
    rm -f "$sock" "$run/server.pid"
  fi
  printf %s "$new_token" > "$run/key"
  chmod 600 "$run/key"
  printf %s "$stamp" > "$run/server.stamp"
  export NODE_USE_ENV_PROXY="\${NODE_USE_ENV_PROXY:-1}"
  nohup "$root/node" "$root/out/server-main.js" --socket-path="$sock" --connection-token-file="$run/key" --disable-telemetry --disable-experiments --extensions-dir="$HOME/.aexus-code-server/extensions" --server-data-dir="$HOME/.aexus-code-server" </dev/null >>"$run/server.log" 2>&1 &
  pid=$!
  printf %s "$pid" > "$run/server.pid"
  ready=0
  for _ in $(seq 1 200); do
    if ! kill -0 "$pid" 2>/dev/null; then
      tail -n 20 "$run/server.log" >&2 2>/dev/null || true
      echo 'Aexus remote server exited during startup' >&2
      exit 1
    fi
    if test -S "$sock"; then
      ready=1
      break
    fi
    sleep 0.05
  done
  test "$ready" -eq 1 || { echo 'Aexus remote server timed out waiting for socket' >&2; exit 1; }
fi
active_token=$(cat "$run/key")
printf 'AEXUS_READY %s %s %s\\n' "$sock" "$active_token" "$reused"
cat >/dev/null`;
	const child = spawn(ssh, [...args, '--', target.alias, launch], { windowsHide: true });
	child.stdin.on('error', () => {});
	child.stdin.write(token + '\n');
	return new Promise((resolve, reject) => {
		let settled = false;
		let stderrText = '';
		const cleanup = () => {
			try { child.stdin.end(); } catch { /* ignore */ }
			try {
				if (child.exitCode === null && !child.killed) {
					child.kill('SIGTERM');
				}
			} catch { /* ignore */ }
			try { fs.unlinkSync(socket); } catch { /* ignore */ }
		};
		const fail = (overrideReason, errorCode) => {
			if (settled) { return; }
			settled = true;
			clearTimeout(timeout);
			cleanup();
			const detail = overrideReason || stderrText.trim().split(/\r?\n/).find(line => /not installed/i.test(line)) || stderrText.trim().split(/\r?\n/).slice(-1)[0];
			const reason = detail
				? `Cannot start the Aexus remote extension host on ${alias}: ${detail}`
				: `Cannot start the Aexus remote extension host on ${alias}. Check SSH and the remote server installation.`;
			const err = vscode.RemoteAuthorityResolverError.NotAvailable(reason);
			if (errorCode) { err.code = errorCode; }
			reject(err);
		};
		const timeout = setTimeout(() => fail(), 30000);
		child.stderr.on('data', chunk => {
			if (stderrText.length < 2048) { stderrText += String(chunk); }
		});
		child.once('error', err => fail(err?.message || String(err), err?.code));
		child.once('exit', () => {
			try { fs.unlinkSync(socket); } catch { /* ignore */ }
			fail();
		});
		createInterface({ input: child.stdout }).on('line', line => {
			if (settled || !line.startsWith('AEXUS_READY ')) { return; }
			const parts = line.split(' ');
			const remoteSock = parts[1];
			const resolvedToken = parts[2];
			if (!remoteSock || !resolvedToken) { return; }
			void (async () => {
				const boundPort = await forwardUnixSocket(ssh, socket, target.alias, preferredPortOverride || preferredHostPort(portKey), remoteSock);
				const ok = await probeHttpTunnel(boundPort, 2000);
				if (!ok) {
					throw new Error(`Remote server socket ${remoteSock} did not respond over SSH tunnel`);
				}
				return boundPort;
			})().then(boundPort => {
				if (settled) { return; }
				settled = true;
				clearTimeout(timeout);
				resolve({ child, port: boundPort, token: resolvedToken, ssh, socket, alias: target.alias });
			}, err => {
				fail(err instanceof Error ? err.message : String(err));
			});
		});
	});
}

async function connect(alias, inline, preResolvedTarget, preferredPortOverride) {
	const resolved = preResolvedTarget?.alias
		? { key: preResolvedTarget.alias.trim().toLowerCase(), sshAlias: preResolvedTarget.alias.trim(), target: preResolvedTarget }
		: await resolveHostAlias(alias);
	const target = resolved.target;
	if (!target?.alias) { throw vscode.RemoteAuthorityResolverError.NotAvailable('Unknown SSH project host.'); }
	if (target.os === 'windows') {
		throw vscode.RemoteAuthorityResolverError.NotAvailable(`Aexus remote native workbench is not supported on Windows host ${alias}.`);
	}
	const { commit, aexusVersion } = require(join(vscode.env.appRoot, 'product.json'));
	if (!inline && !/^[a-f0-9]{40}$/.test(commit)) { throw vscode.RemoteAuthorityResolverError.NotAvailable('Missing Aexus server build identifier.'); }
	const token = randomBytes(32).toString('hex');
	const ssh = target.sshExecutable || 'ssh';
	const version = inline ? aexusVersion : commit;
	if (inline && !/^\d+\.\d+\.\d+$/.test(version)) { throw new Error('Missing Aexus server version.'); }

	if (inline) {
		let lastError;
		for (let attempt = 0; attempt < 2; attempt++) {
			try {
				return await connectInlineOnce(resolved.sshAlias, target, ssh, version, resolved.key, attempt > 0, preferredPortOverride);
			} catch (error) {
				lastError = error;
				const msg = error instanceof Error ? error.message : String(error);
				if (attempt === 0 && !isLocalSpawnPressureError(error) && !/not installed|permission denied|publickey|windows|unknown ssh/i.test(msg)) {
					continue;
				}
				throw error;
			}
		}
		throw lastError;
	}

	const port = await freePort(0);
	const dir = '/tmp/aexus-' + randomBytes(12).toString('hex');
	const args = ['-T', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', '-o', 'ExitOnForwardFailure=yes',
		'-o', 'ServerAliveInterval=10', '-o', 'ServerAliveCountMax=3', '-o', 'TCPKeepAlive=yes',
		'-L', `127.0.0.1:${port}:${dir}/server.sock`];
	if (target.effectiveSshConfigPath) { args.push('-F', target.effectiveSshConfigPath); }
	const socket = dir + '.ctl';
	const launch = `set -e
umask 077
base_root="$HOME/.aexus-code-server/bin/${version}"
root="$base_root"
if test -f "$base_root/current-commit"; then
  cur_commit=$(tr -d '\\r\\n' < "$base_root/current-commit" 2>/dev/null || true)
  case "$cur_commit" in
    ''|*[!A-Za-z0-9._-]*|*..*|.*) cur_commit='' ;;
  esac
  if test -n "$cur_commit"; then
    cand_root="$HOME/.aexus-code-server/bin/${version}-commits/$cur_commit"
    if test -x "$cand_root/node" && test -f "$cand_root/out/server-main.js"; then
      root="$cand_root"
    fi
  fi
fi
test -x "$root/node" || { echo 'Aexus remote server is not installed' >&2; exit 1; }
mkdir ${dir}
read -r token
printf %s "$token" > ${dir}/key
export NODE_USE_ENV_PROXY="\${NODE_USE_ENV_PROXY:-1}"
"$root/node" "$root/out/server-main.js" --socket-path=${dir}/server.sock --connection-token-file=${dir}/key --disable-telemetry --disable-experiments --extensions-dir="$HOME/.aexus-code-server/extensions" --server-data-dir="$HOME/.aexus-code-server" </dev/null &
pid=$!
trap 'kill "$pid" 2>/dev/null || true; wait "$pid" 2>/dev/null || true; unlink ${dir}/key; if test -S ${dir}/server.sock; then unlink ${dir}/server.sock; fi; rmdir ${dir}' EXIT
cat >/dev/null`;
	const child = spawn(ssh, [...args, '--', target.alias, launch], { windowsHide: true });
	child.stdin.on('error', () => {});
	child.stdin.write(token + '\n');
	return new Promise((resolve, reject) => {
		let stderrText = '';
		const fail = () => {
			child.stdin.end();
			const detail = stderrText.trim().split(/\r?\n/).find(line => /not installed/i.test(line)) || stderrText.trim().split(/\r?\n/).slice(-1)[0];
			const reason = detail
				? `Cannot start the Aexus remote extension host on ${alias}: ${detail}`
				: `Cannot start the Aexus remote extension host on ${alias}. Check SSH and the remote server installation.`;
			reject(vscode.RemoteAuthorityResolverError.NotAvailable(reason));
		};
		const timeout = setTimeout(fail, 30000);
		child.stderr.on('data', chunk => {
			if (stderrText.length < 2048) { stderrText += String(chunk); }
		});
		child.once('error', () => { clearTimeout(timeout); fail(); });
		child.once('exit', () => { clearTimeout(timeout); fail(); });
		createInterface({ input: child.stdout }).on('line', line => {
			if (line === `Extension host agent listening on ${dir}/server.sock`) {
				clearTimeout(timeout);
				resolve({ child, port, token, ssh, socket, alias: target.alias });
			}
		});
	});
}

function createHostReconnectController({
	host,
	connectRemote,
	shutdown,
	onHostAbandoned,
	onPortTokenChanged,
	reforwardPorts,
	backoffMs = RECONNECT_BACKOFF_MS,
	pressureCooldownMs = SPAWN_PRESSURE_COOLDOWN_MS,
	setTimer = setTimeout,
	clearTimer = clearTimeout,
}) {
	let activeTimer;
	let cancelSleep;
	let settleReconnectWait;
	let rejectNextReady;

	const clearPendingTimer = () => {
		if (activeTimer !== undefined) {
			clearTimer(activeTimer);
			activeTimer = undefined;
		}
		if (cancelSleep) {
			const wake = cancelSleep;
			cancelSleep = undefined;
			wake();
		}
	};

	const finishCancelled = () => {
		clearPendingTimer();
		host.reconnecting = false;
		host.reconnectPromise = undefined;
		if (settleReconnectWait) {
			const done = settleReconnectWait;
			settleReconnectWait = undefined;
			done(false);
		}
		if (rejectNextReady) {
			const rej = rejectNextReady;
			rejectNextReady = undefined;
			rej(new Error('Remote host reconnect cancelled'));
		}
	};

	const sleep = ms => new Promise(resolve => {
		let settled = false;
		const finish = () => {
			if (settled) { return; }
			settled = true;
			activeTimer = undefined;
			cancelSleep = undefined;
			resolve();
		};
		cancelSleep = finish;
		activeTimer = setTimer(finish, ms);
		activeTimer?.unref?.();
	});

	const startReconnect = prevRemote => {
		if (host.reconnecting || host.disposed || host.dead) { return; }
		host.reconnecting = true;
		host.reconnectPromise = new Promise(resolve => { settleReconnectWait = resolve; });
		let resolveNextReady;
		const nextReady = new Promise((resolve, reject) => {
			resolveNextReady = resolve;
			rejectNextReady = reject;
		});
		nextReady.catch(() => {});
		host.ready = nextReady;

		void (async () => {
			let attempt = 0;
			let delayMs = backoffMs[0] ?? 1000;
			while (!host.disposed && !host.dead && host.users > 0) {
				await sleep(delayMs);
				if (host.disposed || host.dead || host.users <= 0) {
					break;
				}
				try {
					const newRemote = await connectRemote(prevRemote.port);
					if (host.disposed || host.dead || host.users <= 0) {
						try { shutdown?.(newRemote); } catch { /* ignore */ }
						break;
					}
					host.currentRemote = newRemote;
					host.ready = Promise.resolve(newRemote);
					host.readyResolved = true;
					host.reconnecting = false;
					host.reconnectPromise = undefined;
					const doneWait = settleReconnectWait;
					settleReconnectWait = undefined;
					rejectNextReady = undefined;
					resolveNextReady(newRemote);
					doneWait?.(true);
					attach(newRemote);
					if (reforwardPorts) {
						void Promise.resolve(reforwardPorts(newRemote)).catch(() => {});
					}
					if (newRemote.port !== prevRemote.port || newRemote.token !== prevRemote.token) {
						onPortTokenChanged?.(newRemote);
					}
					return;
				} catch (error) {
					attempt++;
					delayMs = isLocalSpawnPressureError(error)
						? pressureCooldownMs
						: backoffMs[Math.min(attempt, backoffMs.length - 1)];
				}
			}
			finishCancelled();
			if (!host.disposed) {
				onHostAbandoned?.();
			}
		})();
	};

	const attach = remote => {
		host.currentRemote = remote;
		remote.child.once('exit', () => {
			if (host.currentRemote !== remote) { return; }
			if (host.disposed || host.dead) { return; }
			if (host.users <= 0) {
				onHostAbandoned?.();
				return;
			}
			startReconnect(remote);
		});
	};

	return {
		attach,
		cancel: finishCancelled,
	};
}

exports.activate = function (context) {
	let connection;
	const hosts = new Map();
	const leases = new Map();
	const themeHub = createThemeEventHub(readFallbackHostTheme());
	const disposeHost = host => {
		host.disposed = true;
		host.dead = true;
		themeHub.closeHost(host.key || host.alias);
		host.reconnectController?.cancel();
		if (host.idleTimer) {
			clearTimeout(host.idleTimer);
			host.idleTimer = undefined;
		}
		if (hosts.get(host.key) === host) { hosts.delete(host.key); }
		if (host.currentRemote) {
			const remote = host.currentRemote;
			host.currentRemote = undefined;
			shutdownRemote(remote);
		} else {
			host.ready.then(remote => shutdownRemote(remote), () => {});
		}
	};
	const release = handle => {
		const lease = leases.get(handle);
		if (!lease) { return; }
		const { host, assets, ports } = lease;
		themeHub.closeHandle(handle);
		assets.then(server => server.close(), () => {});
		leases.delete(handle);
		if (ports && ports.size > 0) {
			for (const remotePort of ports) {
				const entry = host.ports.get(remotePort);
				if (!entry) { continue; }
				entry.refs.delete(handle);
				if (entry.refs.size === 0) {
					host.ports.delete(remotePort);
					Promise.all([host.ready, entry.promise]).then(([remote, localPort]) => {
						if (!host.dead) { cancelPortForward(remote, localPort, remotePort); }
					}, () => {});
				}
			}
			ports.clear();
		}
		if (host.dead) {
			host.users = Math.max(0, host.users - 1);
			disposeHost(host);
			return;
		}
		if (--host.users <= 0) {
			host.users = 0;
			if (host.reconnecting) {
				disposeHost(host);
				return;
			}
			if (!host.idleTimer) {
				// Keep the SSH tunnel and remote server warm across tab close/reopen and
				// session switches so reopening a remote agent does not cold-start SSH.
				host.idleTimer = setTimeout(() => {
					host.idleTimer = undefined;
					if (host.users === 0) { disposeHost(host); }
				}, IDLE_HOST_TTL_MS);
				host.idleTimer.unref?.();
			}
		}
	};
	context.subscriptions.push({ dispose() {
		connection?.stdin.end();
		themeHub.closeAll();
		for (const handle of [...leases.keys()]) { release(handle); }
		for (const host of [...hosts.values()]) { disposeHost(host); }
	} });
	context.subscriptions.push(vscode.commands.registerCommand('_aexus.syncRemoteTheme', payload => {
		if (!payload || typeof payload !== 'object') {
			return themeHub.broadcast(readFallbackHostTheme(), { explicit: true });
		}
		return themeHub.broadcast(payload, { explicit: true });
	}));
	if (typeof vscode.window?.onDidChangeActiveColorTheme === 'function') {
		context.subscriptions.push(vscode.window.onDidChangeActiveColorTheme(() => {
			themeHub.broadcast(readFallbackHostTheme(), { explicit: false });
		}));
	}
	context.subscriptions.push(vscode.commands.registerCommand('_aexus.isRemoteViewAlive', async handle => {
		const lease = leases.get(handle);
		if (!lease || lease.host.dead) { return false; }
		try {
			if (lease.host.reconnecting && lease.host.reconnectPromise) {
				let timer;
				const reconnected = await Promise.race([
					lease.host.reconnectPromise,
					new Promise(resolve => {
						timer = setTimeout(() => resolve(false), IS_ALIVE_RECONNECT_WAIT_MS);
						timer.unref?.();
					}),
				]).finally(() => { if (timer !== undefined) { clearTimeout(timer); } });
				if (!reconnected || lease.host.dead) { return false; }
				const assets = await lease.assets;
				return Boolean(assets.listening);
			}
			const [remote, assets] = await Promise.all([lease.host.ready, lease.assets]);
			if (lease.host.dead || remote.child.exitCode !== null || remote.child.killed || !assets.listening) {
				return false;
			}
			// Verify the remote server-main.js actually responds over the forwarded Unix socket
			// (plain local TCP connect can succeed on ssh -L even after the remote socket dies).
			return await probeHttpTunnel(remote.port, 5000);
		} catch {
			return false;
		}
	}));
	const ensureHost = async rawAlias => {
		const { key, sshAlias, target } = await resolveHostAlias(rawAlias);
		if (!key) { throw new Error('Invalid SSH host alias'); }
		let host = hosts.get(key);
		if (host?.dead) {
			disposeHost(host);
			host = undefined;
		}
		if (host?.idleTimer) {
			clearTimeout(host.idleTimer);
			host.idleTimer = undefined;
		}
		if (!host) {
			host = {
				key,
				alias: sshAlias,
				users: 0,
				dead: false,
				disposed: false,
				reconnecting: false,
				reconnectPromise: undefined,
				currentRemote: undefined,
				reconnectController: undefined,
				ports: new Map(),
				idleTimer: undefined,
				ready: connect(sshAlias, true, target),
			};
			hosts.set(key, host);
			const forget = () => {
				host.dead = true;
				themeHub.closeHost(host.key || host.alias);
				if (host.idleTimer) { clearTimeout(host.idleTimer); host.idleTimer = undefined; }
				if (hosts.get(key) === host) { hosts.delete(key); }
			};
			const controller = createHostReconnectController({
				host,
				connectRemote: preferredPort => connect(sshAlias, true, target, preferredPort),
				shutdown: shutdownRemote,
				onHostAbandoned: forget,
				onPortTokenChanged: newRemote => {
					themeHub.closeHostOriginMismatch(host.key || host.alias, `http://127.0.0.1:${newRemote.port}`);
					void Promise.resolve(vscode.commands.executeCommand('_aexus.remoteHostReconnected', {
						alias: host.alias,
						port: newRemote.port,
						token: newRemote.token,
					})).catch(() => {});
				},
				reforwardPorts: async newRemote => {
					for (const [remotePort, entry] of [...host.ports.entries()]) {
						if (!entry.refs || entry.refs.size === 0 || host.dead || host.disposed) { continue; }
						const prevLocalPort = await entry.promise.catch(() => 0);
						entry.promise = forward(newRemote, remotePort, prevLocalPort);
						entry.promise.catch(() => {});
					}
				},
			});
			host.reconnectController = controller;
			host.ready.then(remote => {
				if (host.disposed || host.dead) {
					shutdownRemote(remote);
					return;
				}
				controller.attach(remote);
			}, forget);
		}
		return host;
	};
	context.subscriptions.push(vscode.commands.registerCommand('_aexus.prewarmRemoteHost', async alias => {
		if (!alias) { return false; }
		const host = await ensureHost(alias);
		try {
			await host.ready;
			host.readyResolved = true;
		} catch {
			return false;
		}
		if (!host.dead && host.users === 0 && !host.idleTimer) {
			host.idleTimer = setTimeout(() => {
				host.idleTimer = undefined;
				if (host.users === 0) { disposeHost(host); }
			}, IDLE_HOST_TTL_MS);
			host.idleTimer.unref?.();
		}
		return true;
	}));
	context.subscriptions.push(vscode.commands.registerCommand('_aexus.releaseRemoteView', release));
	context.subscriptions.push(vscode.commands.registerCommand('_aexus.acquireRemoteView', async (alias, handle) => {
		if (!alias || !handle || leases.has(handle)) { throw new Error('Invalid remote editor'); }
		let host = await ensureHost(alias);
		let reusedExisting = host.readyResolved === true;
		if (reusedExisting && !host.reconnecting) {
			const existingRemote = await host.ready.catch(() => undefined);
			const processDead = !existingRemote || existingRemote.child.exitCode !== null || existingRemote.child.killed;
			if (processDead || (host.users === 0 && !await probeHttpTunnel(existingRemote.port, 5000))) {
				disposeHost(host);
				host = await ensureHost(alias);
			}
		}
		host.users++;
		themeHub.setFallbackTheme(readFallbackHostTheme());
		const leasePorts = new Set();
		const assets = startAssets(vscode.env.appRoot, host, handle, leasePorts, themeHub);
		leases.set(handle, { host, assets, ports: leasePorts });
		try {
			const [remote, local] = await Promise.all([host.ready, assets]);
			host.readyResolved = true;
			const url = new URL(`http://127.0.0.1:${remote.port}/`);
			url.searchParams.set('tkn', remote.token);
			url.searchParams.set('aexusViewId', handle);
			url.searchParams.set('aexusViewPort', String(local.address().port));
			return url.href;
		} catch (error) {
			release(handle);
			throw error;
		}
	}));
	context.subscriptions.push(vscode.workspace.registerRemoteAuthorityResolver('aexus', {
		async resolve(authority) {
			const alias = authority.slice('aexus+'.length);
			if (!authority.startsWith('aexus+') || !alias) { throw vscode.RemoteAuthorityResolverError.NotAvailable('Missing SSH host.'); }
			connection?.stdin.end();
			const remote = await connect(alias, false);
			connection = remote.child;
			return new vscode.ResolvedAuthority('127.0.0.1', remote.port, remote.token);
		}
	}));
};

exports._normalizeSessionMetaPayload = normalizeSessionMetaPayload;
exports._buildClaudeForkFindScript = buildClaudeForkFindScript;
exports._createHostReconnectController = createHostReconnectController;
exports._createThemeEventHub = createThemeEventHub;
exports._normalizeThemePayload = normalizeThemePayload;
exports._readFallbackHostTheme = readFallbackHostTheme;
exports._startAssets = startAssets;
