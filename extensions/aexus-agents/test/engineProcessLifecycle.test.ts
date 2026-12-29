/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import * as cp from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { registerSpawnedEngineChildForTracking, stopSpawnedEngineProcess } from '../src/engineAdapterHelpers.ts';

const EXTENSION_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('physically separates interruptTurn (killTree: false, preserving child sub-processes) vs disposeAgentRuntime (killTree: true)', { skip: process.platform === 'win32' }, async () => {
	const spawnParentWithSubtask = async () => {
		const parent = cp.spawn(
			process.execPath,
			['-e', 'const cp = require("child_process"); const sub = cp.spawn(process.execPath, ["-e", "setInterval(()=>{}, 1000)"], { stdio: "ignore" }); console.log(sub.pid); setInterval(()=>{}, 1000);'],
			{ detached: true, stdio: ['ignore', 'pipe', 'ignore'] },
		);
		const subPid = await new Promise<number>((resolve, reject) => {
			parent.stdout.setEncoding('utf8');
			parent.stdout.once('data', line => resolve(Number.parseInt(String(line).trim(), 10)));
			parent.once('error', reject);
		});
		return { parent, subPid };
	};

	const isPidAlive = (pid: number): boolean => {
		try {
			process.kill(pid, 0);
			return true;
		} catch {
			return false;
		}
	};

	const case1 = await spawnParentWithSubtask();
	try {
		stopSpawnedEngineProcess(case1.parent, 'SIGTERM', { killTree: false });
		await new Promise<void>(r => case1.parent.once('close', () => r()));
		assert.equal(isPidAlive(case1.subPid), true, 'killTree: false must preserve child background task');
	} finally {
		try { process.kill(case1.subPid, 'SIGKILL'); } catch { /* ignore */ }
	}

	const case2 = await spawnParentWithSubtask();
	try {
		stopSpawnedEngineProcess(case2.parent, 'SIGKILL', { killTree: true });
		await new Promise<void>(r => case2.parent.once('close', () => r()));
		await new Promise<void>(r => setTimeout(r, 80));
		assert.equal(isPidAlive(case2.subPid), false, 'killTree: true must terminate entire process group');
	} finally {
		try { process.kill(case2.subPid, 'SIGKILL'); } catch { /* ignore */ }
	}
});

test('[P1-1] dist/engineProcess.js preserves same-PGID background grandchildren across normal turn exit & killTree:false interruption, and reaps PGID on killTree:true', { skip: process.platform === 'win32' }, async () => {
	const distEngineProcess = path.join(EXTENSION_ROOT, 'dist', 'engineProcess.js');
	assert.equal(fs.existsSync(distEngineProcess), true, 'Compiled dist/engineProcess.js must exist');

	// Verify adapter single-turn cancel contracts in claude.ts and pi.ts
	const claudeSrc = fs.readFileSync(path.join(EXTENSION_ROOT, 'src', 'claude.ts'), 'utf8');
	assert.equal(
		claudeSrc.includes(`stopEngine(child, 'SIGKILL', { killTree: false })`),
		true,
		'claude.ts cancellation catch fallback must pass { killTree: false }',
	);
	assert.equal(
		/stopEngine\(\s*child\s*,\s*'SIGKILL'\s*\)/.test(claudeSrc),
		false,
		'claude.ts must never omit { killTree: false } on single-turn SIGKILL fallback',
	);

	const piSrc = fs.readFileSync(path.join(EXTENSION_ROOT, 'src', 'pi.ts'), 'utf8');
	const interrupt = piSrc.slice(piSrc.indexOf('async interruptTurn('), piSrc.indexOf('async killSession('));
	assert.match(interrupt, /terminateRemotePersistentSession\([^)]*killTree:\s*false/);
	assert.doesNotMatch(interrupt, /terminateRemotePersistentSession\([^)]*killTree:\s*true/);

	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ade-dist-engine-pgid-'));
	const grandScript = path.join(tmpDir, 'bg-worker.cjs');
	fs.writeFileSync(grandScript, [
		`'use strict';`,
		`const fs = require('node:fs');`,
		`// Ignore SIGINT if terminal ever broadcasts, while remaining in the exact same POSIX PGID as inner CLI`,
		`process.on('SIGINT', () => {});`,
		`const tmp = process.argv[2] + '.tmp';`,
		`fs.writeFileSync(tmp, String(process.pid));`,
		`fs.renameSync(tmp, process.argv[2]);`,
		`setTimeout(() => process.exit(0), 15000).unref();`,
		`setInterval(() => {}, 1000);`,
	].join('\n'));

	const isAlive = (pid: number): boolean => {
		try {
			process.kill(pid, 0);
			return true;
		} catch {
			return false;
		}
	};

	const waitForPid = async (pidFile: string): Promise<number> => {
		const deadline = Date.now() + 4_000;
		while (Date.now() < deadline) {
			if (fs.existsSync(pidFile)) {
				const parsed = Number(fs.readFileSync(pidFile, 'utf8').trim());
				if (Number.isInteger(parsed) && parsed > 0) {
					return parsed;
				}
			}
			await new Promise<void>(r => setTimeout(r, 20));
		}
		throw new Error(`Timed out waiting for PID file: ${pidFile}`);
	};

	const spawnViaDistWrapper = (innerCliPath: string, args: string[]) => {
		const wrapper = cp.spawn(
			process.execPath,
			[distEngineProcess, process.execPath, innerCliPath, ...args],
			{ detached: true, stdio: ['pipe', 'pipe', 'pipe', 'ipc'] },
		);
		registerSpawnedEngineChildForTracking(wrapper);
		return wrapper;
	};

	try {
		// Case 1: Normal turn completion (exit 0) -> same-PGID grandchild MUST survive
		const normalInner = path.join(tmpDir, 'normal-turn.cjs');
		const normalGrandPidFile = path.join(tmpDir, 'normal-grand.pid');
		fs.writeFileSync(normalInner, [
			`'use strict';`,
			`const cp = require('node:child_process');`,
			`const fs = require('node:fs');`,
			`// Non-detached spawn: shares PGID with inner CLI!`,
			`cp.spawn(process.execPath, [process.argv[2], process.argv[3]], { stdio: 'ignore' });`,
			`const poll = setInterval(() => {`,
			`  if (fs.existsSync(process.argv[3])) { clearInterval(poll); process.exit(0); }`,
			`}, 15);`,
		].join('\n'));

		let normalGrandPid = 0;
		try {
			const w1 = spawnViaDistWrapper(normalInner, [grandScript, normalGrandPidFile]);
			const w1ExitPromise = new Promise<number | null>(r => {
				if (w1.exitCode !== null) {
					r(w1.exitCode);
				} else {
					w1.once('exit', code => r(code));
				}
			});
			normalGrandPid = await waitForPid(normalGrandPidFile);
			const exitCode = await w1ExitPromise;
			await new Promise<void>(r => setTimeout(r, 80));
			assert.equal(exitCode, 0);
			assert.equal(isAlive(normalGrandPid), true, 'Background grandchild in same PGID must survive normal CLI turn completion');
		} finally {
			if (normalGrandPid > 0) {
				try { process.kill(normalGrandPid, 'SIGKILL'); } catch { /* ignore */ }
			}
		}

		// Case 2: Single-turn interruption (killTree: false) -> inner CLI exits, same-PGID grandchild MUST survive
		const interruptInner = path.join(tmpDir, 'interrupt-turn.cjs');
		const interruptInnerPidFile = path.join(tmpDir, 'interrupt-inner.pid');
		const interruptGrandPidFile = path.join(tmpDir, 'interrupt-grand.pid');
		fs.writeFileSync(interruptInner, [
			`'use strict';`,
			`const cp = require('node:child_process');`,
			`const fs = require('node:fs');`,
			`fs.writeFileSync(process.argv[2], String(process.pid));`,
			`cp.spawn(process.execPath, [process.argv[3], process.argv[4]], { stdio: 'ignore' });`,
			`process.on('SIGINT', () => process.exit(130));`,
			`setInterval(() => {}, 1000);`,
		].join('\n'));

		let interruptGrandPid = 0;
		try {
			const w2 = spawnViaDistWrapper(interruptInner, [interruptInnerPidFile, grandScript, interruptGrandPidFile]);
			const innerPid = await waitForPid(interruptInnerPidFile);
			interruptGrandPid = await waitForPid(interruptGrandPidFile);
			assert.equal(isAlive(innerPid), true);
			assert.equal(isAlive(interruptGrandPid), true);

			const w2ExitPromise = new Promise<void>(r => {
				if (w2.exitCode !== null || w2.signalCode !== null) {
					r();
				} else {
					w2.once('exit', () => r());
				}
			});
			stopSpawnedEngineProcess(w2, 'SIGINT', { killTree: false });
			await w2ExitPromise;
			await new Promise<void>(r => setTimeout(r, 80));
			assert.equal(isAlive(innerPid), false, 'Inner CLI must exit on single-turn SIGINT');
			assert.equal(isAlive(interruptGrandPid), true, 'Background grandchild in same PGID must survive killTree: false single-turn interruption');
		} finally {
			if (interruptGrandPid > 0) {
				try { process.kill(interruptGrandPid, 'SIGKILL'); } catch { /* ignore */ }
			}
		}

		// Case 3: Session destruction (killTree: true) -> entire PGID including grandchild MUST be terminated
		const destroyInnerPidFile = path.join(tmpDir, 'destroy-inner.pid');
		const destroyGrandPidFile = path.join(tmpDir, 'destroy-grand.pid');
		let destroyGrandPid = 0;
		try {
			const w3 = spawnViaDistWrapper(interruptInner, [destroyInnerPidFile, grandScript, destroyGrandPidFile]);
			const destroyInnerPid = await waitForPid(destroyInnerPidFile);
			destroyGrandPid = await waitForPid(destroyGrandPidFile);

			stopSpawnedEngineProcess(w3, 'SIGTERM', { killTree: true });
			await new Promise<void>(r => w3.once('exit', () => r()));
			const deadline = Date.now() + 2_000;
			while ((isAlive(destroyInnerPid) || isAlive(destroyGrandPid)) && Date.now() < deadline) {
				await new Promise<void>(r => setTimeout(r, 25));
			}
			assert.equal(isAlive(destroyInnerPid), false, 'Inner CLI must be terminated on killTree: true');
			assert.equal(isAlive(destroyGrandPid), false, 'Same-PGID background grandchild must be reaped on killTree: true');
		} finally {
			if (destroyGrandPid > 0) {
				try { process.kill(destroyGrandPid, 'SIGKILL'); } catch { /* ignore */ }
			}
		}
	} finally {
		fs.rmSync(tmpDir, { recursive: true, force: true });
	}
});

test('dist/engineProcess.js preserves ELECTRON_RUN_AS_NODE=1 for process.execPath / AEXUS_ENGINE_RUN_AS_NODE=1 and strips it for external binaries', async () => {
	const distEngineProcess = path.join(EXTENSION_ROOT, 'dist', 'engineProcess.js');
	assert.equal(fs.existsSync(distEngineProcess), true, 'Compiled dist/engineProcess.js must exist');

	const runWrapper = (targetExe: string, targetArgs: string[], extraEnv: NodeJS.ProcessEnv): Promise<{ code: number | null; stdout: string; stderr: string }> => {
		return new Promise((resolve, reject) => {
			const child = cp.spawn(
				process.execPath,
				[distEngineProcess, targetExe, ...targetArgs],
				{
					stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
					env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', ...extraEnv },
				},
			);
			let stdout = '';
			let stderr = '';
			child.stdout.setEncoding('utf8');
			child.stderr.setEncoding('utf8');
			child.stdout.on('data', chunk => { stdout += chunk; });
			child.stderr.on('data', chunk => { stderr += chunk; });
			child.once('error', reject);
			child.once('close', code => resolve({ code, stdout, stderr }));
		});
	};

	const inspectScript = 'process.stdout.write(JSON.stringify({ runAsNode: process.env.ELECTRON_RUN_AS_NODE ?? null, marker: process.env.AEXUS_ENGINE_RUN_AS_NODE ?? null }))';

	// 1. Spawning process.execPath without explicit AEXUS_ENGINE_RUN_AS_NODE still preserves ELECTRON_RUN_AS_NODE=1
	const sameExeAuto = await runWrapper(process.execPath, ['-e', inspectScript], { AEXUS_ENGINE_RUN_AS_NODE: undefined });
	assert.equal(sameExeAuto.code, 0, sameExeAuto.stderr);
	assert.deepEqual(JSON.parse(sameExeAuto.stdout), { runAsNode: '1', marker: null });

	// 2. Spawning process.execPath with AEXUS_ENGINE_RUN_AS_NODE=1 preserves ELECTRON_RUN_AS_NODE=1 and strips internal marker
	const sameExeExplicit = await runWrapper(process.execPath, ['-e', inspectScript], { AEXUS_ENGINE_RUN_AS_NODE: '1' });
	assert.equal(sameExeExplicit.code, 0, sameExeExplicit.stderr);
	assert.deepEqual(JSON.parse(sameExeExplicit.stdout), { runAsNode: '1', marker: null });

	if (process.platform !== 'win32') {
		// 3. External binaries must NOT inherit ELECTRON_RUN_AS_NODE=1 from the wrapper
		const externalDefault = await runWrapper('/bin/sh', ['-c', 'printf "%s|%s" "${ELECTRON_RUN_AS_NODE:-}" "${AEXUS_ENGINE_RUN_AS_NODE:-}"'], { AEXUS_ENGINE_RUN_AS_NODE: undefined });
		assert.equal(externalDefault.code, 0, externalDefault.stderr);
		assert.equal(externalDefault.stdout, '|');

		// 4. Explicit AEXUS_ENGINE_RUN_AS_NODE=1 forwards ELECTRON_RUN_AS_NODE=1 and strips the internal marker
		const externalExplicit = await runWrapper('/bin/sh', ['-c', 'printf "%s|%s" "${ELECTRON_RUN_AS_NODE:-}" "${AEXUS_ENGINE_RUN_AS_NODE:-}"'], { AEXUS_ENGINE_RUN_AS_NODE: '1' });
		assert.equal(externalExplicit.code, 0, externalExplicit.stderr);
		assert.equal(externalExplicit.stdout, '1|');
	}

	// 5. Contract check: codex.ts passes AEXUS_ENGINE_RUN_AS_NODE=1 alongside ELECTRON_RUN_AS_NODE=1 for codex-proxy.cjs
	const codexSrc = fs.readFileSync(path.join(EXTENSION_ROOT, 'src', 'codex.ts'), 'utf8');
	assert.match(codexSrc, /ELECTRON_RUN_AS_NODE:\s*'1',\s*\n\s*AEXUS_ENGINE_RUN_AS_NODE:\s*'1',/);
});
