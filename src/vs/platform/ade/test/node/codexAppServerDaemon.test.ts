/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from '../../../../base/common/path.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../base/test/common/utils.js';
import { NullLogService } from '../../../log/common/log.js';
import { CodexAppServerDaemonService } from '../../node/codexAppServerDaemon.js';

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
const server = net.createServer(conn => conn.end());
server.listen(sock);
process.on('SIGTERM', () => { server.close(() => process.exit(0)); });
`;
		await fs.writeFile(fakeBin1, scriptBody, { mode: 0o755 });
		await fs.writeFile(fakeBin2, scriptBody, { mode: 0o755 });

		let pid1 = 0;
		let pid2 = 0;
		try {
			const service = CodexAppServerDaemonService.createWithOptions(new NullLogService(), {
				stateDir,
				resolveBinary: async () => fakeBin1,
			});
			const state1 = await service.ensureRunning({ ...process.env, CODEX_HOME: path.join(tmpRoot, 'codex-home') });
			assert.ok(state1);
			pid1 = state1.pid;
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
});
