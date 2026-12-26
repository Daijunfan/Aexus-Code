/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import * as path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

interface FakeRemote {
	child: EventEmitter;
	port: number;
	token: string;
}

interface FakeHost {
	key: string;
	alias: string;
	users: number;
	dead: boolean;
	disposed: boolean;
	reconnecting: boolean;
	reconnectPromise?: Promise<boolean>;
	currentRemote?: FakeRemote;
	ready: Promise<FakeRemote>;
	readyResolved?: boolean;
}

type ControllerFactory = (opts: {
	host: FakeHost;
	connectRemote: (preferredPort: number) => Promise<FakeRemote>;
	shutdown?: (remote: FakeRemote) => void;
	onHostAbandoned?: () => void;
	onPortTokenChanged?: (remote: FakeRemote) => void;
	reforwardPorts?: (remote: FakeRemote) => Promise<void> | void;
	backoffMs?: number[];
	pressureCooldownMs?: number;
}) => { attach(remote: FakeRemote): void; cancel(): void };

async function loadRemoteExtensionHelpers(): Promise<{
	createHostReconnectController: ControllerFactory;
	source: string;
}> {
	const extPath = path.join(repoRoot, 'extensions/aexus-remote/extension.js');
	const source = await readFile(extPath, 'utf8');
	const req = createRequire(extPath);
	const mod: { exports: Record<string, unknown> } = { exports: {} };
	new Function('module', 'exports', 'require', '__filename', '__dirname', source)(
		mod,
		mod.exports,
		(id: string) => id === 'vscode' ? {} : req(id),
		extPath,
		path.dirname(extPath),
	);
	return {
		createHostReconnectController: mod.exports._createHostReconnectController as ControllerFactory,
		source,
	};
}

test('aexus-remote raises inline SSH keepalive to ServerAliveInterval=15 ServerAliveCountMax=6 and auto-reconnects on same port', async () => {
	const { createHostReconnectController, source } = await loadRemoteExtensionHelpers();
	assert.match(source, /'ServerAliveInterval=15',\s*'-o',\s*'ServerAliveCountMax=6'/);

	const initial: FakeRemote = { child: new EventEmitter(), port: 44123, token: 'tok-1' };
	const reconnected: FakeRemote = { child: new EventEmitter(), port: 44123, token: 'tok-1' };
	const host: FakeHost = {
		key: 'bupt208', alias: 'bupt208', users: 1, dead: false, disposed: false,
		reconnecting: false, ready: Promise.resolve(initial),
	};
	const preferredPorts: number[] = [];
	const reforwarded: number[] = [];
	const changed: FakeRemote[] = [];
	let attempts = 0;

	const controller = createHostReconnectController({
		host,
		backoffMs: [5, 10, 20],
		pressureCooldownMs: 30,
		connectRemote: async preferredPort => {
			preferredPorts.push(preferredPort);
			attempts++;
			if (attempts === 1) { throw new Error('transient ssh drop'); }
			return reconnected;
		},
		reforwardPorts: remote => { reforwarded.push(remote.port); },
		onPortTokenChanged: remote => { changed.push(remote); },
	});
	controller.attach(initial);
	initial.child.emit('exit', 255);

	assert.equal(host.reconnecting, true);
	assert.ok(host.reconnectPromise);
	assert.equal(await host.reconnectPromise, true);
	assert.equal(host.reconnecting, false);
	assert.equal(await host.ready, reconnected);
	assert.deepEqual(preferredPorts, [44123, 44123]);
	assert.deepEqual(reforwarded, [44123]);
	assert.equal(changed.length, 0);
});

test('aexus-remote notifies port/token change on reconnect and uses pressure cooldown on EAGAIN', async () => {
	const { createHostReconnectController } = await loadRemoteExtensionHelpers();
	const initial: FakeRemote = { child: new EventEmitter(), port: 44123, token: 'tok-old' };
	const reconnected: FakeRemote = { child: new EventEmitter(), port: 44999, token: 'tok-new' };
	const host: FakeHost = {
		key: 'bupt208', alias: 'bupt208', users: 2, dead: false, disposed: false,
		reconnecting: false, ready: Promise.resolve(initial),
	};
	const changed: FakeRemote[] = [];
	const delays: number[] = [];
	let attempts = 0;

	const controller = createHostReconnectController({
		host,
		backoffMs: [5, 10, 20],
		pressureCooldownMs: 35,
		connectRemote: async () => {
			attempts++;
			if (attempts === 1) {
				const err = new Error('spawn EAGAIN') as NodeJS.ErrnoException;
				err.code = 'EAGAIN';
				throw err;
			}
			return reconnected;
		},
		onPortTokenChanged: remote => { changed.push(remote); },
	});
	const t0 = Date.now();
	controller.attach(initial);
	initial.child.emit('exit', 255);
	assert.equal(await host.reconnectPromise, true);
	delays.push(Date.now() - t0);
	assert.ok(delays[0] >= 30, `expected >=30ms pressure cooldown, got ${delays[0]}ms`);
	assert.equal(changed.length, 1);
	assert.equal(changed[0].port, 44999);
	assert.equal(changed[0].token, 'tok-new');
});

test('aexus-remote stops reconnect cleanly when users drop to 0 or host is disposed', async () => {
	const { createHostReconnectController } = await loadRemoteExtensionHelpers();

	// Case 1: exit with users === 0 abandons immediately without reconnecting
	const idleRemote: FakeRemote = { child: new EventEmitter(), port: 44100, token: 'tok-idle' };
	const idleHost: FakeHost = {
		key: 'h1', alias: 'h1', users: 0, dead: false, disposed: false,
		reconnecting: false, ready: Promise.resolve(idleRemote),
	};
	let idleConnectCalls = 0;
	let idleAbandoned = 0;
	const idleController = createHostReconnectController({
		host: idleHost,
		backoffMs: [5],
		connectRemote: async () => { idleConnectCalls++; return idleRemote; },
		onHostAbandoned: () => { idleAbandoned++; idleHost.dead = true; },
	});
	idleController.attach(idleRemote);
	idleRemote.child.emit('exit', 1);
	assert.equal(idleAbandoned, 1);
	assert.equal(idleConnectCalls, 0);
	assert.equal(idleHost.reconnecting, false);

	// Case 2: dispose/cancel during backoff cancels timer cleanly with zero dangling promises
	const activeRemote: FakeRemote = { child: new EventEmitter(), port: 44200, token: 'tok-act' };
	const activeHost: FakeHost = {
		key: 'h2', alias: 'h2', users: 1, dead: false, disposed: false,
		reconnecting: false, ready: Promise.resolve(activeRemote),
	};
	let activeConnectCalls = 0;
	const activeController = createHostReconnectController({
		host: activeHost,
		backoffMs: [60_000],
		connectRemote: async () => { activeConnectCalls++; return activeRemote; },
	});
	activeController.attach(activeRemote);
	activeRemote.child.emit('exit', 255);
	assert.equal(activeHost.reconnecting, true);
	const waitPromise = activeHost.reconnectPromise!;
	activeHost.disposed = true;
	activeHost.dead = true;
	activeController.cancel();
	assert.equal(await waitPromise, false);
	assert.equal(activeHost.reconnecting, false);
	assert.equal(activeConnectCalls, 0);
});
