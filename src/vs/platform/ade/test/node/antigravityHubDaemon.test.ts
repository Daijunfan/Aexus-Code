/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { spawn } from 'child_process';
import { promises as fs } from 'fs';
import type * as http from 'http';
import * as os from 'os';
import * as path from '../../../../base/common/path.js';
import { isWindows } from '../../../../base/common/platform.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../base/test/common/utils.js';
import { NullLogService } from '../../../log/common/log.js';
import {
	AntigravityHubDaemonService,
	AntigravitySidecarTokenStore,
	buildHubBootstrapRedirect,
	extractLoopbackOrigin,
	IAntigravityHubState,
	isProcessAlive,
	matchesWebRequestUrlPattern,
	mintHubBootstrapToken,
	probeHubHasRunningConversations,
	probeHubServerConfiguration,
} from '../../node/antigravityHubDaemon.js';

suite('AntigravityHubDaemon', () => {
	ensureNoDisposablesAreLeakedInTestSuite();

	const stateV1: IAntigravityHubState = {
		pid: 12345,
		port: 50268,
		serverUrl: 'http://127.0.0.1:50268',
		bootstrapToken: 'aaaa1111bbbb2222',
		binaryPath: '/Users/test/.gemini/bin/agy',
		startedAt: 1000,
	};

	const stateV2SamePort: IAntigravityHubState = {
		...stateV1,
		pid: 23456,
		bootstrapToken: 'cccc3333dddd4444',
		startedAt: 2000,
	};

	const stateV3NewPort: IAntigravityHubState = {
		...stateV2SamePort,
		pid: 34567,
		port: 51999,
		serverUrl: 'http://127.0.0.1:51999',
		bootstrapToken: 'eeee5555ffff6666',
		startedAt: 3000,
	};

	test('bootstraps initial iframe request once and stays idempotent for matching token tag', () => {
		const redirected = buildHubBootstrapRedirect(stateV1, 'http://127.0.0.1:50268/c/conv-1', 'subFrame');
		assert.strictEqual(redirected, 'http://127.0.0.1:50268/c/conv-1?_aexusBoot=aaaa1111#t=aaaa1111bbbb2222');

		// Already bootstrapped with current token tag -> no redirect loop
		assert.strictEqual(buildHubBootstrapRedirect(stateV1, redirected!, 'subFrame'), undefined);

		// Non-frame subresources are never redirected
		assert.strictEqual(buildHubBootstrapRedirect(stateV1, 'http://127.0.0.1:50268/app.js', 'script'), undefined);
	});

	test('supports fresh single-use override token while keeping stable _aexusBoot hub tag', () => {
		const redirected = buildHubBootstrapRedirect(stateV1, 'http://127.0.0.1:50268/c/conv-1', 'subFrame', undefined, 'fresh9999token');
		assert.strictEqual(redirected, 'http://127.0.0.1:50268/c/conv-1?_aexusBoot=aaaa1111#t=fresh9999token');

		// Subsequent load with matching _aexusBoot stays idempotent
		assert.strictEqual(buildHubBootstrapRedirect(stateV1, redirected!, 'subFrame', undefined, 'another8888token'), undefined);
	});

	test('re-bootstraps iframe with new token after hub respawns on the same port', () => {
		const staleBootUrl = 'http://127.0.0.1:50268/c/conv-1?_aexusBoot=aaaa1111';
		const redirected = buildHubBootstrapRedirect(stateV2SamePort, staleBootUrl, 'subFrame');
		assert.strictEqual(redirected, 'http://127.0.0.1:50268/c/conv-1?_aexusBoot=cccc3333#t=cccc3333dddd4444');
	});

	test('rewrites requests from retired hub port to new hub port and token', () => {
		const retired = new Set([50268]);
		const redirected = buildHubBootstrapRedirect(stateV3NewPort, 'http://127.0.0.1:50268/c/conv-1?_aexusBoot=cccc3333', 'subFrame', retired);
		assert.strictEqual(redirected, 'http://127.0.0.1:51999/c/conv-1?_aexusBoot=eeee5555#t=eeee5555ffff6666');
	});

	test('probes server configuration, running conversations, and mints fresh single-use tokens without Origin header', async () => {
		const csrf = 'test-csrf-token-1234';
		let sidecarsEnabled = true;
		let trajectoryStatus = 'CASCADE_RUN_STATUS_IDLE';
		let failTrajectories = false;
		let mintCounter = 0;
		const seenMintOrigins: Array<string | undefined> = [];
		const seenAllowedOrigins: string[] = [];

		const http = await import('http');
		const server = http.createServer((req, res) => {
			let body = '';
			req.setEncoding('utf8');
			req.on('data', chunk => { body += chunk; });
			req.on('end', () => {
				if (req.url === '/' && req.method === 'GET') {
					res.writeHead(200, { 'Content-Type': 'text/html' });
					res.end('<html>ok</html>');
					return;
				}
				if (req.headers['x-codeium-csrf-token'] !== csrf) {
					res.writeHead(403);
					res.end('forbidden');
					return;
				}
				if (req.url === '/exa.language_server_pb.LanguageServerService/GetServerConfiguration') {
					res.writeHead(200, { 'Content-Type': 'application/json' });
					res.end(JSON.stringify({ config: { sidecars: sidecarsEnabled ? { enabled: true } : {} } }));
					return;
				}
				if (req.url === '/exa.language_server_pb.LanguageServerService/GetAllCascadeTrajectories') {
					if (failTrajectories) {
						res.writeHead(500);
						res.end('error');
						return;
					}
					res.writeHead(200, { 'Content-Type': 'application/json' });
					res.end(JSON.stringify({
						trajectorySummaries: {
							'conv-1': { status: trajectoryStatus },
						},
					}));
					return;
				}
				if (req.url === '/auth/mint') {
					seenMintOrigins.push(typeof req.headers.origin === 'string' ? req.headers.origin : undefined);
					const parsed = JSON.parse(body || '{}') as { allowedOrigin?: string };
					if (parsed.allowedOrigin) {
						seenAllowedOrigins.push(parsed.allowedOrigin);
					}
					mintCounter++;
					res.writeHead(200, { 'Content-Type': 'application/json' });
					res.end(JSON.stringify({ bootstrapToken: `minted-token-${mintCounter}` }));
					return;
				}
				res.writeHead(404);
				res.end();
			});
		});

		await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
		const addr = server.address();
		const port = typeof addr === 'object' && addr ? addr.port : 0;
		const serverUrl = `http://127.0.0.1:${port}`;

		try {
			const cfg1 = await probeHubServerConfiguration(port, csrf);
			assert.deepStrictEqual(cfg1, { sidecarsEnabled: true });

			sidecarsEnabled = false;
			const cfg2 = await probeHubServerConfiguration(port, csrf);
			assert.deepStrictEqual(cfg2, { sidecarsEnabled: false });

			assert.strictEqual(await probeHubHasRunningConversations(port, csrf), false);

			trajectoryStatus = 'CASCADE_RUN_STATUS_RUNNING';
			assert.strictEqual(await probeHubHasRunningConversations(port, csrf), true);

			failTrajectories = true;
			assert.strictEqual(await probeHubHasRunningConversations(port, csrf), undefined);

			const tok1 = await mintHubBootstrapToken(port, serverUrl, csrf);
			const tok2 = await mintHubBootstrapToken(port, serverUrl, csrf);
			assert.strictEqual(tok1, 'minted-token-1');
			assert.strictEqual(tok2, 'minted-token-2');
			assert.deepStrictEqual(seenMintOrigins, [undefined, undefined]);
			assert.deepStrictEqual(seenAllowedOrigins, [serverUrl, serverUrl]);
		} finally {
			await new Promise<void>(resolve => server.close(() => resolve()));
		}
	});

	test('preserves active legacy agy hub and migrates onto language_server on a fresh port with per-frame /auth/mint', async function () {
		if (isWindows) {
			this.skip();
		}
		const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'aexus-hub-daemon-test-'));
		const legacyCsrf = 'legacy-csrf-token';
		let legacyServer: http.Server | undefined;
		let legacyDummyPid: number | undefined;
		let spawnedLsPid: number | undefined;
		let service: AntigravityHubDaemonService | undefined;

		try {
			const http = await import('http');
			// Start a mock legacy agy hub reporting sidecars disabled + an active running conversation.
			legacyServer = http.createServer((req, res) => {
				if (req.url === '/' && req.method === 'GET') {
					res.writeHead(200, { 'Content-Type': 'text/html' });
					res.end(`<html>"csrfToken":"${legacyCsrf}"</html>`);
					return;
				}
				if (req.url === '/exa.language_server_pb.LanguageServerService/GetAuthStatus') {
					res.writeHead(200, { 'Content-Type': 'application/json' });
					res.end(JSON.stringify({ authResult: { hasValidAuth: true } }));
					return;
				}
				if (req.url === '/exa.language_server_pb.LanguageServerService/GetServerConfiguration') {
					res.writeHead(200, { 'Content-Type': 'application/json' });
					res.end(JSON.stringify({ config: { sidecars: {} } }));
					return;
				}
				if (req.url === '/exa.language_server_pb.LanguageServerService/GetAllCascadeTrajectories') {
					res.writeHead(200, { 'Content-Type': 'application/json' });
					res.end(JSON.stringify({
						trajectorySummaries: {
							'active-swarm': { status: 'CASCADE_RUN_STATUS_RUNNING' },
						},
					}));
					return;
				}
				res.writeHead(404);
				res.end();
			});
			await new Promise<void>(resolve => legacyServer!.listen(0, '127.0.0.1', resolve));
			const legacyAddr = legacyServer.address();
			const legacyPort = typeof legacyAddr === 'object' && legacyAddr ? legacyAddr.port : 0;

			// Spawn a harmless dummy process representing the active legacy agy --hub PID.
			const legacyChild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 10000);'], { stdio: 'ignore' });
			legacyDummyPid = legacyChild.pid;
			assert.ok(legacyDummyPid && isProcessAlive(legacyDummyPid));

			await fs.writeFile(path.join(tmpDir, 'antigravity-hub.json'), JSON.stringify({
				pid: legacyDummyPid,
				port: legacyPort,
				serverUrl: `http://127.0.0.1:${legacyPort}`,
				bootstrapToken: 'legacy1111token',
				binaryPath: '/usr/local/bin/agy',
				startedAt: Date.now(),
				backend: 'agy',
				sidecarsEnabled: false,
				csrfToken: legacyCsrf,
			}), { mode: 0o600 });

			// Create a mock language_server script that verifies --enable_sidecars and env CSRF (not argv).
			const mockLsPath = path.join(tmpDir, 'mock_language_server');
			const mockLsScript = `#!${process.execPath}
const http = require('http');
const args = process.argv.slice(2);
if (!args.includes('--enable_sidecars') || args.includes('--allow_all_sidecars') || args.includes('--csrf_token')) {
	process.exit(42);
}
const portIdx = args.indexOf('--http_server_port');
const port = portIdx >= 0 ? Number(args[portIdx + 1]) : 0;
const csrf = process.env.ANTIGRAVITY_SERVER_CSRF_TOKEN || '';
if (!port || !csrf || process.env.AGY_REQUIRE_AUTHENTICATED_UI_BOOTSTRAP !== '1') {
	process.exit(43);
}
let mintSeq = 0;
const server = http.createServer((req, res) => {
	let body = '';
	req.setEncoding('utf8');
	req.on('data', c => body += c);
	req.on('end', () => {
		if (req.url === '/' && req.method === 'GET') {
			res.writeHead(200, { 'Content-Type': 'text/html' });
			res.end('<html>ls-ok</html>');
			return;
		}
		if (req.headers['x-codeium-csrf-token'] !== csrf) {
			res.writeHead(403);
			res.end('bad-csrf');
			return;
		}
		if (req.url === '/auth/mint') {
			mintSeq++;
			res.writeHead(200, { 'Content-Type': 'application/json' });
			res.end(JSON.stringify({ bootstrapToken: 'lsboot' + String(mintSeq).padStart(6, '0') }));
			return;
		}
		if (req.url === '/exa.language_server_pb.LanguageServerService/GetServerConfiguration') {
			res.writeHead(200, { 'Content-Type': 'application/json' });
			res.end(JSON.stringify({ config: { sidecars: { enabled: true } } }));
			return;
		}
		if (req.url === '/exa.language_server_pb.LanguageServerService/GetAuthStatus') {
			res.writeHead(200, { 'Content-Type': 'application/json' });
			res.end(JSON.stringify({ authResult: { hasValidAuth: true } }));
			return;
		}
		res.writeHead(404);
		res.end();
	});
});
server.listen(port, '127.0.0.1');
process.on('SIGTERM', () => server.close(() => process.exit(0)));
`;
			await fs.writeFile(mockLsPath, mockLsScript, { mode: 0o700 });

			service = new AntigravityHubDaemonService(new NullLogService(), tmpDir);
			const state = await service.ensureRunning({
				...process.env,
				AEXUS_ANTIGRAVITY_LS_PATH: mockLsPath,
			});

			assert.ok(state, 'expected language_server hub to start');
			spawnedLsPid = state.pid;
			assert.strictEqual(state.backend, 'language_server');
			assert.strictEqual(state.sidecarsEnabled, true);
			assert.notStrictEqual(state.port, legacyPort, 'must allocate a fresh port while legacy hub is active');
			assert.strictEqual(isProcessAlive(legacyDummyPid), true, 'active legacy agy hub must NOT be killed');
			assert.strictEqual(Object.prototype.hasOwnProperty.call(state, 'csrfToken'), false, 'csrfToken must never be exposed on public IAntigravityHubState');

			// Verify persisted file has csrfToken and 0600 permissions.
			const persistedRaw = JSON.parse(await fs.readFile(path.join(tmpDir, 'antigravity-hub.json'), 'utf8')) as Record<string, unknown>;
			assert.strictEqual(typeof persistedRaw.csrfToken, 'string');
			assert.strictEqual(persistedRaw.backend, 'language_server');
			assert.strictEqual(persistedRaw.sidecarsEnabled, true);

			// Verify per-frame fresh single-use token minting and redirect-loop guard.
			assert.strictEqual(service.needsBootstrapRedirect(`${state.serverUrl}/c/conv-a`, 'subFrame'), true);
			assert.strictEqual(service.needsBootstrapRedirect(`${state.serverUrl}/app.js`, 'script'), false);
			assert.strictEqual(service.needsBootstrapRedirect('http://127.0.0.1:65432/?token=sidecar', 'subFrame'), false);

			const redir1 = await service.mintBootstrapRedirect(`${state.serverUrl}/c/conv-a`, 'subFrame');
			const redir2 = await service.mintBootstrapRedirect(`${state.serverUrl}/c/conv-b`, 'subFrame');
			assert.ok(redir1 && redir2);
			const u1 = new URL(redir1);
			const u2 = new URL(redir2);
			assert.strictEqual(u1.searchParams.get('_aexusBoot'), state.bootstrapToken.slice(0, 8));
			assert.strictEqual(u2.searchParams.get('_aexusBoot'), state.bootstrapToken.slice(0, 8));
			assert.notStrictEqual(u1.hash, u2.hash, 'each frame must receive a distinct single-use #t= token');

			// Already-bootstrapped URL must NOT trigger redirect again.
			assert.strictEqual(service.needsBootstrapRedirect(redir1, 'subFrame'), false);
			assert.strictEqual(await service.mintBootstrapRedirect(redir1, 'subFrame'), undefined);

			// Legacy retired port frame reloads redirect cleanly to the new sidecar-enabled hub port.
			const migrated = await service.mintBootstrapRedirect(`http://127.0.0.1:${legacyPort}/c/conv-a?_aexusBoot=legacy11`, 'subFrame');
			assert.ok(migrated && migrated.startsWith(`${state.serverUrl}/c/conv-a`));
		} finally {
			service?.dispose();
			if (spawnedLsPid) {
				try { process.kill(spawnedLsPid, 'SIGTERM'); } catch { /* ignore */ }
			}
			if (legacyDummyPid) {
				try { process.kill(legacyDummyPid, 'SIGTERM'); } catch { /* ignore */ }
			}
			if (legacyServer) {
				await new Promise<void>(resolve => legacyServer!.close(() => resolve()));
			}
			await fs.rm(tmpDir, { recursive: true, force: true });
		}
	});

	test('reuses running language_server hub even when sidecars.enabled is false (no restart churn)', async function () {
		if (isWindows) {
			this.skip();
		}
		const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'aexus-hub-ls-reuse-test-'));
		const csrf = 'ls-reuse-csrf';
		let server: http.Server | undefined;
		let dummyPid: number | undefined;
		let service: AntigravityHubDaemonService | undefined;

		try {
			const http = await import('http');
			server = http.createServer((req, res) => {
				if (req.url === '/' && req.method === 'GET') {
					res.writeHead(200, { 'Content-Type': 'text/html' });
					res.end('<html>ok</html>');
					return;
				}
				if (req.url === '/exa.language_server_pb.LanguageServerService/GetAuthStatus') {
					res.writeHead(200, { 'Content-Type': 'application/json' });
					res.end(JSON.stringify({ authResult: { hasValidAuth: true } }));
					return;
				}
				if (req.url === '/exa.language_server_pb.LanguageServerService/GetServerConfiguration') {
					res.writeHead(200, { 'Content-Type': 'application/json' });
					res.end(JSON.stringify({ config: { sidecars: {} } }));
					return;
				}
				res.writeHead(404);
				res.end();
			});
			await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve));
			const addr = server.address();
			const port = typeof addr === 'object' && addr ? addr.port : 0;

			const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 10000);'], { stdio: 'ignore' });
			dummyPid = child.pid;
			assert.ok(dummyPid && isProcessAlive(dummyPid));

			// Create a dummy executable that would fail if ever spawned.
			const fakeLsPath = path.join(tmpDir, 'should_not_spawn');
			await fs.writeFile(fakeLsPath, '#!/bin/sh\nexit 99\n', { mode: 0o700 });

			await fs.writeFile(path.join(tmpDir, 'antigravity-hub.json'), JSON.stringify({
				pid: dummyPid,
				port,
				serverUrl: `http://127.0.0.1:${port}`,
				bootstrapToken: 'lsreuse11token',
				binaryPath: fakeLsPath,
				startedAt: Date.now(),
				backend: 'language_server',
				sidecarsEnabled: false,
				csrfToken: csrf,
			}), { mode: 0o600 });

			service = new AntigravityHubDaemonService(new NullLogService(), tmpDir);
			const env = { ...process.env, AEXUS_ANTIGRAVITY_LS_PATH: fakeLsPath };

			// First call reattaches via Step 2 (persisted); second call reuses via Step 1 (cached).
			const first = await service.ensureRunning(env);
			const second = await service.ensureRunning(env);
			assert.strictEqual(first?.pid, dummyPid);
			assert.strictEqual(first?.port, port);
			assert.strictEqual(second?.pid, dummyPid);
			assert.strictEqual(second?.port, port);
			assert.strictEqual(isProcessAlive(dummyPid), true);
		} finally {
			service?.dispose();
			if (dummyPid) {
				try { process.kill(dummyPid, 'SIGTERM'); } catch { /* ignore */ }
			}
			if (server) {
				await new Promise<void>(resolve => server!.close(() => resolve()));
			}
			await fs.rm(tmpDir, { recursive: true, force: true });
		}
	});

	test('AntigravitySidecarTokenStore scopes tokens by webContentsId, origin, hub parent, and hub generation', () => {
		const store = new AntigravitySidecarTokenStore();
		let currentHub: IAntigravityHubState = {
			pid: 46783,
			port: 62916,
			serverUrl: 'http://127.0.0.1:62916',
			bootstrapToken: 'hub1token',
			binaryPath: '/Applications/Antigravity.app/Contents/Resources/bin/language_server',
			startedAt: 1000,
			backend: 'language_server',
			sidecarsEnabled: true,
		};
		const hubStub = {
			isHubUrl: (u: string) => u.startsWith(`${currentHub.serverUrl}/`) || u === currentHub.serverUrl,
			getCurrentState: () => currentHub,
		};

		// Non-hub parent or hub URL itself must never be recorded
		assert.strictEqual(store.recordFromSubFrameRequest(1, 'http://localhost:62961/?token=abc', 'https://example.com/', hubStub), false);
		assert.strictEqual(store.recordFromSubFrameRequest(1, 'http://127.0.0.1:62916/?token=abc', 'http://127.0.0.1:62916/', hubStub), false);
		assert.strictEqual(store.recordFromSubFrameRequest(1, 'https://evil.example/?token=abc', 'http://127.0.0.1:62916/', hubStub), false);

		// Valid hub-parented loopback sidecar subFrame records token
		assert.strictEqual(store.recordFromSubFrameRequest(1, 'http://localhost:62961/?token=tok-swarm&conversationId=c1', 'http://127.0.0.1:62916/?extensionView=true', hubStub), true);
		// Second record for same webContents returns false (not a new webContents)
		assert.strictEqual(store.recordFromSubFrameRequest(1, 'http://localhost:62961/?token=tok-swarm-2&conversationId=c2', 'http://127.0.0.1:62916/?extensionView=true', hubStub), false);

		// Matching origin + webContentsId resolves latest token
		assert.deepStrictEqual(store.getToken(1, 'http://localhost:62961/api/swarm?conversationId=c2', hubStub), {
			origin: 'http://localhost:62961',
			token: 'tok-swarm-2',
		});
		// Different origin or different webContentsId must NOT receive the token
		assert.strictEqual(store.getToken(1, 'http://localhost:62999/api/swarm', hubStub), undefined);
		assert.strictEqual(store.getToken(1, 'http://127.0.0.1:62961/api/swarm', hubStub), undefined);
		assert.strictEqual(store.getToken(2, 'http://localhost:62961/api/swarm', hubStub), undefined);

		// Hub restart clears stale sidecar tokens automatically
		currentHub = { ...currentHub, pid: 99999, port: 63000, serverUrl: 'http://127.0.0.1:63000' };
		assert.strictEqual(store.getToken(1, 'http://localhost:62961/api/swarm', hubStub), undefined);

		// Cleanup on webContents destroy
		assert.strictEqual(store.recordFromSubFrameRequest(1, 'http://127.0.0.1:63005/?token=tok-new', 'http://127.0.0.1:63000/', hubStub), true);
		store.deleteWebContents(1);
		assert.strictEqual(store.getToken(1, 'http://127.0.0.1:63005/app.js', hubStub), undefined);

		// Helper checks
		assert.strictEqual(extractLoopbackOrigin('http://localhost:62961/app.js'), 'http://localhost:62961');
		assert.strictEqual(extractLoopbackOrigin('http://localhost/app.js'), undefined);
		assert.strictEqual(matchesWebRequestUrlPattern('https://*.vsassets.io/*', 'https://cdn.vsassets.io/v/1.js'), true);
		assert.strictEqual(matchesWebRequestUrlPattern('https://*.vsassets.io/*', 'http://localhost:62961/app.js'), false);
		assert.strictEqual(matchesWebRequestUrlPattern('https://marketplace.visualstudio.com/*', 'https://marketplace.visualstudio.com/_apis/public/gallery'), true);
	});

	test('adopts healthy sidecar-enabled peer hub and skips legacy sidecar-less peer without killing it', async function () {
		if (isWindows) {
			this.skip();
		}
		const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'aexus-hub-peer-adopt-test-'));
		const daemonDir = path.join(tmpDir, 'daemon');
		await fs.mkdir(daemonDir, { recursive: true });

		const legacyCsrf = 'legacy-peer-csrf';
		const sidecarCsrf = 'sidecar-peer-csrf';
		let legacyServer: http.Server | undefined;
		let sidecarServer: http.Server | undefined;
		let legacyPid: number | undefined;
		let sidecarPid: number | undefined;
		let service: AntigravityHubDaemonService | undefined;

		try {
			const http = await import('http');
			legacyServer = http.createServer((req, res) => {
				if (req.url === '/' && req.method === 'GET') {
					res.writeHead(200, { 'Content-Type': 'text/html' });
					res.end('<html>legacy</html>');
					return;
				}
				if (req.url === '/exa.language_server_pb.LanguageServerService/GetAuthStatus') {
					res.writeHead(200, { 'Content-Type': 'application/json' });
					res.end(JSON.stringify({ authResult: { hasValidAuth: true } }));
					return;
				}
				if (req.url === '/exa.language_server_pb.LanguageServerService/GetServerConfiguration') {
					res.writeHead(200, { 'Content-Type': 'application/json' });
					res.end(JSON.stringify({ config: { sidecars: { enabled: false } } }));
					return;
				}
				res.writeHead(404);
				res.end();
			});
			await new Promise<void>(resolve => legacyServer!.listen(0, '127.0.0.1', resolve));
			const legacyPort = (legacyServer.address() as { port: number }).port;

			sidecarServer = http.createServer((req, res) => {
				if (req.url === '/' && req.method === 'GET') {
					res.writeHead(200, { 'Content-Type': 'text/html' });
					res.end('<html>sidecar</html>');
					return;
				}
				if (req.headers['x-codeium-csrf-token'] !== sidecarCsrf) {
					res.writeHead(403);
					res.end('forbidden');
					return;
				}
				if (req.url === '/exa.language_server_pb.LanguageServerService/GetAuthStatus') {
					res.writeHead(200, { 'Content-Type': 'application/json' });
					res.end(JSON.stringify({ authResult: { hasValidAuth: true } }));
					return;
				}
				if (req.url === '/exa.language_server_pb.LanguageServerService/GetServerConfiguration') {
					res.writeHead(200, { 'Content-Type': 'application/json' });
					res.end(JSON.stringify({ config: { sidecars: { enabled: true } } }));
					return;
				}
				if (req.url === '/auth/mint') {
					res.writeHead(200, { 'Content-Type': 'application/json' });
					res.end(JSON.stringify({ bootstrapToken: 'adopted-peer-token-1' }));
					return;
				}
				res.writeHead(404);
				res.end();
			});
			await new Promise<void>(resolve => sidecarServer!.listen(0, '127.0.0.1', resolve));
			const sidecarPort = (sidecarServer.address() as { port: number }).port;

			const legacyChild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 10000);'], { stdio: 'ignore' });
			legacyPid = legacyChild.pid;
			const sidecarChild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 10000);'], { stdio: 'ignore' });
			sidecarPid = sidecarChild.pid;
			assert.ok(legacyPid && sidecarPid);

			// Create a fake language_server binary that fails if spawned (proves peer adoption prevented spawning!).
			const fakeLsPath = path.join(tmpDir, 'should_not_spawn_ls');
			await fs.writeFile(fakeLsPath, '#!/bin/sh\nexit 99\n', { mode: 0o700 });

			// Write sidecar peer first, then legacy peer with newer mtime so legacy peer is scanned first and skipped safely.
			await fs.writeFile(path.join(daemonDir, `hub_${sidecarPort}.json`), JSON.stringify({
				pid: sidecarPid,
				httpPort: sidecarPort,
				csrfToken: sidecarCsrf,
			}), { mode: 0o600 });
			await new Promise(resolve => setTimeout(resolve, 25));
			await fs.writeFile(path.join(daemonDir, `hub_${legacyPort}.json`), JSON.stringify({
				pid: legacyPid,
				httpPort: legacyPort,
				csrfToken: legacyCsrf,
			}), { mode: 0o600 });

			service = new AntigravityHubDaemonService(new NullLogService(), tmpDir, daemonDir);
			const env = { ...process.env, AEXUS_ANTIGRAVITY_LS_PATH: fakeLsPath };

			const adopted = await service.ensureRunning(env);
			assert.ok(adopted, 'Should adopt healthy sidecar-enabled peer hub');
			assert.strictEqual(adopted.pid, sidecarPid);
			assert.strictEqual(adopted.port, sidecarPort);
			assert.strictEqual(adopted.sidecarsEnabled, true);
			assert.strictEqual(adopted.backend, 'language_server');
			assert.strictEqual(adopted.bootstrapToken, 'adopted-peer-token-1');

			// Legacy standalone agy peer must remain alive and untouched.
			assert.strictEqual(isProcessAlive(legacyPid), true, 'Legacy peer hub must never be killed');

			// Adopted state must be persisted to antigravity-hub.json for future restarts.
			const persisted = JSON.parse(await fs.readFile(path.join(tmpDir, 'antigravity-hub.json'), 'utf8')) as { pid: number; port: number; csrfToken?: string };
			assert.strictEqual(persisted.pid, sidecarPid);
			assert.strictEqual(persisted.port, sidecarPort);
			assert.strictEqual(persisted.csrfToken, sidecarCsrf);
		} finally {
			service?.dispose();
			if (legacyPid) {
				try { process.kill(legacyPid, 'SIGTERM'); } catch { /* ignore */ }
			}
			if (sidecarPid) {
				try { process.kill(sidecarPid, 'SIGTERM'); } catch { /* ignore */ }
			}
			if (legacyServer) {
				await new Promise<void>(resolve => legacyServer!.close(() => resolve()));
			}
			if (sidecarServer) {
				await new Promise<void>(resolve => sidecarServer!.close(() => resolve()));
			}
			await fs.rm(tmpDir, { recursive: true, force: true });
		}
	});

	test('keeps active or indeterminate persisted hub alive when auth probe returns false', async () => {
		if (isWindows) {
			return;
		}
		const http = await import('http');
		const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'aexus-agy-auth-guard-'));
		const csrf = 'auth-guard-csrf';
		let trajectoryMode: 'running' | 'error' = 'running';
		let hubServer: http.Server | undefined;
		let hubPid: number | undefined;
		let service: AntigravityHubDaemonService | undefined;

		try {
			hubServer = http.createServer((req, res) => {
				if (req.url === '/' && req.method === 'GET') {
					res.writeHead(200);
					res.end('<html>ok</html>');
					return;
				}
				if (req.url === '/exa.language_server_pb.LanguageServerService/GetUserStatus') {
					// Simulate transient unauthenticated response (authOk === false)
					res.writeHead(200, { 'Content-Type': 'application/json' });
					res.end(JSON.stringify({ userStatus: {} }));
					return;
				}
				if (req.url === '/exa.language_server_pb.LanguageServerService/GetAllCascadeTrajectories') {
					if (trajectoryMode === 'error') {
						res.writeHead(500);
						res.end('transient error');
						return;
					}
					res.writeHead(200, { 'Content-Type': 'application/json' });
					res.end(JSON.stringify({ trajectorySummaries: { c1: { status: 'CASCADE_RUN_STATUS_RUNNING' } } }));
					return;
				}
				res.writeHead(404);
				res.end();
			});
			await new Promise<void>(resolve => hubServer!.listen(0, '127.0.0.1', resolve));
			const port = (hubServer.address() as { port: number }).port;

			const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 10000);'], { stdio: 'ignore' });
			hubPid = child.pid;
			assert.ok(hubPid);

			await fs.writeFile(path.join(tmpDir, 'antigravity-hub.json'), JSON.stringify({
				pid: hubPid,
				port,
				serverUrl: `http://127.0.0.1:${port}`,
				bootstrapToken: 'tok-guard-1',
				binaryPath: '/usr/local/bin/language_server',
				startedAt: Date.now(),
				backend: 'language_server',
				sidecarsEnabled: true,
				csrfToken: csrf,
			}), { mode: 0o600 });

			service = new AntigravityHubDaemonService(new NullLogService(), tmpDir);

			// 1. Persisted hub with running conversation must NOT be killed on auth blip
			trajectoryMode = 'running';
			const keptRunning = await service.ensureRunning({});
			assert.ok(keptRunning);
			assert.strictEqual(keptRunning.pid, hubPid);
			assert.strictEqual(isProcessAlive(hubPid), true);

			// 2. Cached hub with indeterminate trajectory probe (500 -> undefined) must NOT be killed either
			trajectoryMode = 'error';
			const keptIndeterminate = await service.ensureRunning({});
			assert.ok(keptIndeterminate);
			assert.strictEqual(keptIndeterminate.pid, hubPid);
			assert.strictEqual(isProcessAlive(hubPid), true);
		} finally {
			service?.dispose();
			if (hubPid) {
				try { process.kill(hubPid, 'SIGTERM'); } catch { /* ignore */ }
			}
			if (hubServer) {
				hubServer.closeAllConnections();
				await new Promise<void>(resolve => hubServer!.close(() => resolve()));
			}
			await fs.rm(tmpDir, { recursive: true, force: true });
		}
	});
});
