/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import 'mocha';
import * as assert from 'assert';
import * as fsPromises from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { Repository } from '../repository';
import { computeWorktreeDiskUsage } from '../api/api1';

interface ICreateWorktreeHarness {
	readonly root: string;
	readonly worktrees: { path: string }[];
	readonly globalState: {
		get<T>(key: string): T | undefined;
		update(key: string, value: unknown): void;
	};
	readonly repository: {
		addWorktree(options: { path: string; commitish: string; branch?: string; noTrack?: boolean }): Promise<void>;
	};
	readonly logger: {
		warn(message: string): void;
	};
	run<T>(_operation: unknown, fn: () => Promise<T>): Promise<T>;
	_setupWorktree(worktreePath: string): Promise<void>;
}

const createWorktreeMethod = Repository.prototype.createWorktree as unknown as (
	this: ICreateWorktreeHarness,
	options?: { path?: string; commitish?: string; branch?: string; noTrack?: boolean; waitForSetup?: boolean }
) => Promise<string>;

suite('Git Worktree waitForSetup & Disk Usage', () => {
	let testRoot: string;

	setup(async () => {
		testRoot = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'vscode-git-wt-wait-'));
	});

	teardown(async () => {
		await fsPromises.rm(testRoot, { recursive: true, force: true });
	});

	test('createWorktree with waitForSetup: true awaits _setupWorktree before resolving', async () => {
		let setupCompleted = false;
		let setupResolve!: () => void;
		const setupGate = new Promise<void>(resolve => { setupResolve = resolve; });

		const repoRoot = path.join(testRoot, 'main-repo');
		const expectedWtPath = path.join(testRoot, 'wt-awaited');

		const harness: ICreateWorktreeHarness = {
			root: repoRoot,
			worktrees: [],
			globalState: {
				get: () => undefined,
				update: () => { },
			},
			repository: {
				addWorktree: async () => { },
			},
			logger: {
				warn: () => { },
			},
			run: async (_op, fn) => fn(),
			_setupWorktree: async () => {
				await setupGate;
				setupCompleted = true;
			},
		};

		let resolvedPath: string | undefined;
		const promise = createWorktreeMethod.call(harness, {
			path: expectedWtPath,
			branch: 'feat/awaited',
			waitForSetup: true,
		}).then(p => {
			resolvedPath = p;
			return p;
		});

		// Yield microtasks — createWorktree must NOT resolve until _setupWorktree finishes
		await new Promise(r => setTimeout(r, 20));
		assert.strictEqual(resolvedPath, undefined, 'createWorktree should wait for _setupWorktree when waitForSetup is true');
		assert.strictEqual(setupCompleted, false);

		setupResolve();
		const finalPath = await promise;
		assert.strictEqual(finalPath, expectedWtPath);
		assert.strictEqual(setupCompleted, true);
	});

	test('createWorktree without waitForSetup resolves immediately while _setupWorktree runs in background', async () => {
		let setupCompleted = false;
		let setupResolve!: () => void;
		const setupGate = new Promise<void>(resolve => { setupResolve = resolve; });

		const repoRoot = path.join(testRoot, 'main-repo');
		const expectedWtPath = path.join(testRoot, 'wt-bg');

		const harness: ICreateWorktreeHarness = {
			root: repoRoot,
			worktrees: [],
			globalState: {
				get: () => undefined,
				update: () => { },
			},
			repository: {
				addWorktree: async () => { },
			},
			logger: {
				warn: () => { },
			},
			run: async (_op, fn) => fn(),
			_setupWorktree: async () => {
				await setupGate;
				setupCompleted = true;
			},
		};

		const finalPath = await createWorktreeMethod.call(harness, {
			path: expectedWtPath,
			branch: 'feat/background',
		});
		assert.strictEqual(finalPath, expectedWtPath);
		assert.strictEqual(setupCompleted, false, 'default createWorktree should remain non-blocking');

		setupResolve();
		await new Promise(r => setTimeout(r, 10));
		assert.strictEqual(setupCompleted, true);
	});

	test('computeWorktreeDiskUsage counts real files without traversing symlinks', async () => {
		const wtDir = path.join(testRoot, 'wt-disk');
		const externalDeps = path.join(testRoot, 'external-node-modules');
		await fsPromises.mkdir(wtDir, { recursive: true });
		await fsPromises.mkdir(externalDeps, { recursive: true });

		await fsPromises.writeFile(path.join(wtDir, 'index.ts'), 'export const x = 1;\n');
		await fsPromises.writeFile(path.join(externalDeps, 'huge.bin'), Buffer.alloc(64 * 1024, 1));
		await fsPromises.symlink(externalDeps, path.join(wtDir, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');

		const usage = await computeWorktreeDiskUsage(wtDir);
		assert.strictEqual(usage.fileCount, 1);
		assert.strictEqual(usage.symlinkCount, 1);
		assert.strictEqual(usage.bytes, Buffer.byteLength('export const x = 1;\n'));
	});
});
