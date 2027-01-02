/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'node:assert/strict';
import * as http from 'node:http';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import * as path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

interface ThemeEventHub {
	getCurrentTheme(): { theme: string; kind: string };
	broadcast(next: { theme?: string; kind?: string }, opts?: { explicit?: boolean; force?: boolean }): { theme: string; kind: string };
	closeHandle(handle: string): void;
	closeHost(hostKey: string): void;
	closeHostOriginMismatch(hostKey: string, expectedOrigin: string): void;
	closeAll(): void;
	readonly clientCount: number;
	readonly pendingCount: number;
}

type StartAssetsFn = (
	root: string,
	host: { key?: string; alias?: string; ready: Promise<{ port: number; alias: string }>; ports: Map<number, unknown>; dead?: boolean; disposed?: boolean },
	handle: string,
	leasePorts: Set<number>,
	themeHub?: ThemeEventHub,
	opts?: { themeReadyTimeoutMs?: number },
) => Promise<http.Server>;

async function loadRemoteExtensionThemeHelpers(vscodeStub: Record<string, unknown> = {}): Promise<{
	createThemeEventHub: (initial?: { theme?: string; kind?: string }) => ThemeEventHub;
	startAssets: StartAssetsFn;
	normalizeThemePayload: (payload?: { theme?: string; kind?: unknown }) => { theme: string; kind: string };
	readFallbackHostTheme: () => { theme: string; kind: string };
}> {
	const extPath = path.join(repoRoot, 'extensions/aexus-remote/extension.js');
	const source = await readFile(extPath, 'utf8');
	const req = createRequire(extPath);
	const mod: { exports: Record<string, unknown> } = { exports: {} };
	new Function('module', 'exports', 'require', '__filename', '__dirname', source)(
		mod,
		mod.exports,
		(id: string) => id === 'vscode' ? vscodeStub : req(id),
		extPath,
		path.dirname(extPath),
	);
	return {
		createThemeEventHub: mod.exports._createThemeEventHub as (initial?: { theme?: string; kind?: string }) => ThemeEventHub,
		startAssets: mod.exports._startAssets as StartAssetsFn,
		normalizeThemePayload: mod.exports._normalizeThemePayload as (payload?: { theme?: string; kind?: unknown }) => { theme: string; kind: string },
		readFallbackHostTheme: mod.exports._readFallbackHostTheme as () => { theme: string; kind: string },
	};
}

function requestStatus(port: number, reqPath: string, opts: { method?: string; headers?: Record<string, string> } = {}): Promise<number> {
	return new Promise((resolve, reject) => {
		const req = http.request({
			hostname: '127.0.0.1',
			port,
			path: reqPath,
			method: opts.method ?? 'GET',
			headers: opts.headers,
		}, res => {
			res.resume();
			res.on('end', () => resolve(res.statusCode ?? 0));
		});
		req.on('error', reject);
		req.end();
	});
}

test('aexus-remote GET /theme-events/<handle> validates host/handle/origin, streams initial + live theme broadcasts, and cleans up on release', async () => {
	const { createThemeEventHub, startAssets, normalizeThemePayload } = await loadRemoteExtensionThemeHelpers();

	assert.deepStrictEqual(normalizeThemePayload({ kind: 'light' }), { theme: 'Default Light Modern', kind: 'light' });
	assert.deepStrictEqual(normalizeThemePayload({ kind: 'hcLight' }), { theme: 'Default High Contrast Light', kind: 'hcLight' });
	assert.deepStrictEqual(normalizeThemePayload({ kind: 'hcDark' }), { theme: 'Default High Contrast', kind: 'hcDark' });
	assert.deepStrictEqual(normalizeThemePayload({ kind: 1 }), { theme: 'Default Light Modern', kind: 'light' });
	assert.deepStrictEqual(normalizeThemePayload({ theme: 'Solarized Light', kind: 'light' }), { theme: 'Solarized Light', kind: 'light' });

	const handle = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
	const remotePort = 44555;
	const remoteOrigin = `http://127.0.0.1:${remotePort}`;
	const themeHub = createThemeEventHub({ theme: 'Default Light Modern', kind: 'light' });
	const server = await startAssets(
		repoRoot,
		{ ready: Promise.resolve({ port: remotePort, alias: 'bupt208' }), ports: new Map() },
		handle,
		new Set(),
		themeHub,
	);
	const listenPort = (server.address() as { port: number }).port;

	try {
		// Strict validation: wrong handle, wrong host, missing/wrong origin, wrong method all rejected.
		assert.strictEqual(await requestStatus(listenPort, '/theme-events/11111111-2222-3333-4444-555555555555', {
			headers: { Host: `127.0.0.1:${listenPort}`, Origin: remoteOrigin },
		}), 403);
		assert.strictEqual(await requestStatus(listenPort, `/theme-events/${handle}`, {
			headers: { Host: `localhost:${listenPort}`, Origin: remoteOrigin },
		}), 403);
		assert.strictEqual(await requestStatus(listenPort, `/theme-events/${handle}`, {
			headers: { Host: `127.0.0.1:${listenPort}`, Origin: 'http://127.0.0.1:9999' },
		}), 403);
		assert.strictEqual(await requestStatus(listenPort, `/theme-events/${handle}`, {
			headers: { Host: `127.0.0.1:${listenPort}` },
		}), 403);
		assert.strictEqual(await requestStatus(listenPort, `/theme-events/${handle}`, {
			method: 'POST',
			headers: { Host: `127.0.0.1:${listenPort}`, Origin: remoteOrigin },
		}), 405);

		// Valid SSE stream delivers initial theme + live updates and ends cleanly on release/closeHandle.
		const receivedEvents: string[] = [];
		const streamDone = new Promise<void>((resolve, reject) => {
			const req = http.request({
				hostname: '127.0.0.1',
				port: listenPort,
				path: `/theme-events/${handle}`,
				method: 'GET',
				headers: {
					Host: `127.0.0.1:${listenPort}`,
					Origin: remoteOrigin,
				},
			}, res => {
				assert.strictEqual(res.statusCode, 200);
				assert.strictEqual(res.headers['access-control-allow-origin'], remoteOrigin);
				assert.strictEqual(res.headers['content-type'], 'text/event-stream');
				assert.strictEqual(res.headers['cache-control'], 'no-cache');
				let buffer = '';
				res.setEncoding('utf8');
				res.on('data', chunk => {
					buffer += chunk;
					const frames = buffer.split('\n\n');
					buffer = frames.pop() ?? '';
					for (const frame of frames) {
						receivedEvents.push(frame);
					}
					if (receivedEvents.length === 1) {
						assert.strictEqual(themeHub.clientCount, 1);
						// Explicit update marks hub authoritative; lagging fallback ({ explicit: false }) must NOT overwrite it.
						themeHub.broadcast({ theme: 'Default Light Modern', kind: 'light' }, { explicit: true });
						themeHub.broadcast({ theme: 'Default Dark Modern', kind: 'dark' }, { explicit: false });
						assert.deepStrictEqual(themeHub.getCurrentTheme(), { theme: 'Default Light Modern', kind: 'light' });
						// Genuine explicit theme toggle broadcasts immediately.
						themeHub.broadcast({ theme: 'Default Dark Modern', kind: 'dark' }, { explicit: true });
					} else if (receivedEvents.length === 2) {
						themeHub.closeHandle(handle);
					}
				});
				res.on('end', () => resolve());
				res.on('error', reject);
			});
			req.on('error', reject);
			req.end();
		});

		await streamDone;
		assert.deepStrictEqual(receivedEvents, [
			'event: theme\ndata: {"theme":"Default Light Modern","kind":"light"}',
			'event: theme\ndata: {"theme":"Default Dark Modern","kind":"dark"}',
		]);
		assert.strictEqual(themeHub.clientCount, 0);
	} finally {
		themeHub.closeAll();
		await new Promise<void>(resolve => server.close(() => resolve()));
	}
});

test('aexus-remote readFallbackHostTheme uses preferred*ColorTheme instead of stale workbench.colorTheme when autoDetectColorScheme is enabled', async () => {
	const cfgValues: Record<string, Record<string, unknown>> = {
		window: { autoDetectColorScheme: true, autoDetectHighContrast: true },
		workbench: {
			colorTheme: 'Default Dark Modern',
			preferredLightColorTheme: 'Quiet Light',
			preferredDarkColorTheme: 'Default Dark+',
			preferredHighContrastLightColorTheme: 'Default High Contrast Light',
		},
	};
	let activeKind = 1; // Light
	const { readFallbackHostTheme } = await loadRemoteExtensionThemeHelpers({
		window: {
			get activeColorTheme() { return { kind: activeKind }; },
		},
		workspace: {
			getConfiguration: (section: string) => ({
				get: (key: string) => cfgValues[section]?.[key],
			}),
		},
	});

	assert.deepStrictEqual(readFallbackHostTheme(), { theme: 'Quiet Light', kind: 'light' });
	activeKind = 2; // Dark
	assert.deepStrictEqual(readFallbackHostTheme(), { theme: 'Default Dark+', kind: 'dark' });
	activeKind = 4; // HighContrastLight
	assert.deepStrictEqual(readFallbackHostTheme(), { theme: 'Default High Contrast Light', kind: 'hcLight' });

	// When autoDetectColorScheme is false, explicit workbench.colorTheme is used for normal light/dark kinds.
	cfgValues.window.autoDetectColorScheme = false;
	activeKind = 1;
	assert.deepStrictEqual(readFallbackHostTheme(), { theme: 'Default Dark Modern', kind: 'light' });
});

test('aexus-remote revokes old-origin active SSE stream on host port change while new-origin stream receives broadcasts', async () => {
	const { createThemeEventHub, startAssets } = await loadRemoteExtensionThemeHelpers();
	const handle = 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff';
	const oldPort = 44601;
	const newPort = 44602;
	const oldOrigin = `http://127.0.0.1:${oldPort}`;
	const newOrigin = `http://127.0.0.1:${newPort}`;
	const host = {
		key: 'bupt208',
		alias: 'bupt208',
		ready: Promise.resolve({ port: oldPort, alias: 'bupt208' }),
		ports: new Map<number, unknown>(),
	};
	const themeHub = createThemeEventHub({ theme: 'Default Light Modern', kind: 'light' });
	const server = await startAssets(repoRoot, host, handle, new Set(), themeHub);
	const listenPort = (server.address() as { port: number }).port;

	try {
		const oldEvents: string[] = [];
		let oldConnectedResolve!: () => void;
		const oldConnected = new Promise<void>(resolve => { oldConnectedResolve = resolve; });
		const oldEnded = new Promise<void>((resolve, reject) => {
			const req = http.request({
				hostname: '127.0.0.1',
				port: listenPort,
				path: `/theme-events/${handle}`,
				method: 'GET',
				headers: { Host: `127.0.0.1:${listenPort}`, Origin: oldOrigin },
			}, res => {
				assert.strictEqual(res.statusCode, 200);
				let buf = '';
				res.setEncoding('utf8');
				res.on('data', chunk => {
					buf += chunk;
					const frames = buf.split('\n\n');
					buf = frames.pop() ?? '';
					for (const frame of frames) {
						oldEvents.push(frame);
					}
					if (oldEvents.length === 1) {
						oldConnectedResolve();
					}
				});
				res.on('end', resolve);
				res.on('error', reject);
			});
			req.on('error', reject);
			req.end();
		});

		await oldConnected;
		assert.strictEqual(themeHub.clientCount, 1);

		// Simulate host reconnect onto a new port: revoke old-origin SSE stream immediately.
		host.ready = Promise.resolve({ port: newPort, alias: 'bupt208' });
		themeHub.closeHostOriginMismatch('bupt208', newOrigin);
		await oldEnded;
		assert.strictEqual(themeHub.clientCount, 0);

		// New request from old origin must now be rejected (403).
		assert.strictEqual(await requestStatus(listenPort, `/theme-events/${handle}`, {
			headers: { Host: `127.0.0.1:${listenPort}`, Origin: oldOrigin },
		}), 403);

		// New-origin SSE stream connects cleanly and receives subsequent theme broadcast (old stream receives ZERO further events).
		const newEvents: string[] = [];
		const newDone = new Promise<void>((resolve, reject) => {
			const req = http.request({
				hostname: '127.0.0.1',
				port: listenPort,
				path: `/theme-events/${handle}`,
				method: 'GET',
				headers: { Host: `127.0.0.1:${listenPort}`, Origin: newOrigin },
			}, res => {
				assert.strictEqual(res.statusCode, 200);
				let buf = '';
				res.setEncoding('utf8');
				res.on('data', chunk => {
					buf += chunk;
					const frames = buf.split('\n\n');
					buf = frames.pop() ?? '';
					for (const frame of frames) {
						newEvents.push(frame);
					}
					if (newEvents.length === 1) {
						themeHub.broadcast({ theme: 'Default Dark Modern', kind: 'dark' }, { explicit: true });
					} else if (newEvents.length === 2) {
						themeHub.closeHandle(handle);
					}
				});
				res.on('end', resolve);
				res.on('error', reject);
			});
			req.on('error', reject);
			req.end();
		});

		await newDone;
		assert.deepStrictEqual(oldEvents, [
			'event: theme\ndata: {"theme":"Default Light Modern","kind":"light"}',
		]);
		assert.deepStrictEqual(newEvents, [
			'event: theme\ndata: {"theme":"Default Light Modern","kind":"light"}',
			'event: theme\ndata: {"theme":"Default Dark Modern","kind":"dark"}',
		]);
		assert.strictEqual(themeHub.clientCount, 0);
	} finally {
		themeHub.closeAll();
		await new Promise<void>(resolve => server.close(() => resolve()));
	}
});

test('aexus-remote terminates pending SSE requests awaiting host.ready on lease release and readiness timeout', async () => {
	const { createThemeEventHub, startAssets } = await loadRemoteExtensionThemeHelpers();
	const handle = 'cccccccc-dddd-4eee-8fff-000000000001';
	const neverReady = new Promise<{ port: number; alias: string }>(() => { /* stays pending */ });
	const host = {
		key: 'bupt208',
		alias: 'bupt208',
		ready: neverReady,
		ports: new Map<number, unknown>(),
	};
	const themeHub = createThemeEventHub({ theme: 'Default Light Modern', kind: 'light' });
	const server = await startAssets(repoRoot, host, handle, new Set(), themeHub, { themeReadyTimeoutMs: 80 });
	const listenPort = (server.address() as { port: number }).port;

	try {
		// 1. Lease release while awaiting host.ready terminates pending request immediately with 503 and 0 leaks.
		const releaseStatusPromise = requestStatus(listenPort, `/theme-events/${handle}`, {
			headers: { Host: `127.0.0.1:${listenPort}`, Origin: 'http://127.0.0.1:44601' },
		});
		await new Promise(resolve => setTimeout(resolve, 15));
		assert.strictEqual(themeHub.pendingCount, 1);
		themeHub.closeHandle(handle);
		assert.strictEqual(await releaseStatusPromise, 503);
		assert.strictEqual(themeHub.pendingCount, 0);
		assert.strictEqual(themeHub.clientCount, 0);

		// 2. Client disconnect while awaiting host.ready cleans up pending tracking immediately.
		const abortedReq = http.request({
			hostname: '127.0.0.1',
			port: listenPort,
			path: `/theme-events/${handle}`,
			method: 'GET',
			headers: { Host: `127.0.0.1:${listenPort}`, Origin: 'http://127.0.0.1:44601' },
		});
		abortedReq.on('error', () => { /* expected on destroy */ });
		abortedReq.end();
		await new Promise(resolve => setTimeout(resolve, 15));
		assert.strictEqual(themeHub.pendingCount, 1);
		abortedReq.destroy();
		await new Promise(resolve => setTimeout(resolve, 25));
		assert.strictEqual(themeHub.pendingCount, 0);
		assert.strictEqual(themeHub.clientCount, 0);

		// 3. Bounded readiness timeout terminates stalled pending request cleanly with 503 and 0 leaks.
		const timeoutStatus = await requestStatus(listenPort, `/theme-events/${handle}`, {
			headers: { Host: `127.0.0.1:${listenPort}`, Origin: 'http://127.0.0.1:44601' },
		});
		assert.strictEqual(timeoutStatus, 503);
		assert.strictEqual(themeHub.pendingCount, 0);
		assert.strictEqual(themeHub.clientCount, 0);
	} finally {
		themeHub.closeAll();
		await new Promise<void>(resolve => server.close(() => resolve()));
	}
});
