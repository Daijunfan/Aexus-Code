/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { VSBuffer } from '../../../../../base/common/buffer.js';
import { URI } from '../../../../../base/common/uri.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { ICommandService } from '../../../../../platform/commands/common/commands.js';
import { IFileService } from '../../../../../platform/files/common/files.js';
import { IInstantiationService } from '../../../../../platform/instantiation/common/instantiation.js';
import { NullLogService } from '../../../../../platform/log/common/log.js';
import { INotificationService } from '../../../../../platform/notification/common/notification.js';
import { IOpenerService } from '../../../../../platform/opener/common/opener.js';
import { IWorkspaceContextService } from '../../../../../platform/workspace/common/workspace.js';
import {
	AexusWorktreeService,
	buildDependencySetupShellSnippet,
	buildRemoteWorktreeCreateScript,
	calculateWorktreePortAllocation,
	formatWorktreeDiskUsage,
	formatWorktreeDisplayLabel,
	mergeEnvLocalWithPorts,
	parseGitWorktreeListPorcelain,
	resolveWorktreeDependencyStrategy,
	WORKTREE_METADATA_REL_PATH,
} from '../../browser/aexusWorktreeService.js';

suite('AexusWorktreeService — P1-A/P1-B Git Worktree Arena', () => {
	const disposables = ensureNoDisposablesAreLeakedInTestSuite();

	// =========================================================================
	// 1. Porcelain Parser Tests
	// =========================================================================

	test('parseGitWorktreeListPorcelain parses NUL-delimited (-z) output with locked/prunable/detached entries', () => {
		const nulOutput = [
			'worktree /Users/dev/app',
			'HEAD 1111111111111111111111111111111111111111',
			'branch refs/heads/main',
			'',
			'worktree /Users/dev/app.worktrees/feat-a',
			'HEAD 2222222222222222222222222222222222222222',
			'branch refs/heads/feat/a',
			'locked manual lock',
			'',
			'worktree /Users/dev/app.worktrees/detached-exp',
			'HEAD 3333333333333333333333333333333333333333',
			'detached',
			'prunable gitdir file points to non-existent location',
			'',
		].join('\0');

		const parsed = parseGitWorktreeListPorcelain(nulOutput);
		assert.strictEqual(parsed.length, 3);

		assert.deepStrictEqual(parsed[0], {
			path: '/Users/dev/app',
			head: '1111111111111111111111111111111111111111',
			branch: 'main',
			detached: false,
			bare: false,
			locked: false,
			lockedReason: undefined,
			prunable: false,
			prunableReason: undefined,
			isMain: true,
		});

		assert.strictEqual(parsed[1].path, '/Users/dev/app.worktrees/feat-a');
		assert.strictEqual(parsed[1].branch, 'feat/a');
		assert.strictEqual(parsed[1].locked, true);
		assert.strictEqual(parsed[1].lockedReason, 'manual lock');
		assert.strictEqual(parsed[1].isMain, false);

		assert.strictEqual(parsed[2].detached, true);
		assert.strictEqual(parsed[2].branch, undefined);
		assert.strictEqual(parsed[2].prunable, true);
		assert.strictEqual(parsed[2].prunableReason, 'gitdir file points to non-existent location');
		assert.strictEqual(parsed[2].isMain, false);
	});

	test('parseGitWorktreeListPorcelain parses newline-delimited output', () => {
		const nlOutput = [
			'worktree /srv/repo',
			'HEAD aaaa',
			'branch refs/heads/main',
			'',
			'worktree /srv/repo.worktrees/fix-1',
			'HEAD bbbb',
			'branch refs/heads/fix/1',
			'',
		].join('\n');

		const parsed = parseGitWorktreeListPorcelain(nlOutput);
		assert.strictEqual(parsed.length, 2);
		assert.strictEqual(parsed[0].isMain, true);
		assert.strictEqual(parsed[1].branch, 'fix/1');
		assert.strictEqual(parsed[1].isMain, false);
	});

	// =========================================================================
	// 2. Port Offset Calculator & .env.local Merge Tests
	// =========================================================================

	test('calculateWorktreePortAllocation allocates smallest unused incrementing offset', () => {
		const first = calculateWorktreePortAllocation([]);
		assert.strictEqual(first.slot, 1);
		assert.strictEqual(first.offset, 10);
		assert.strictEqual(first.ports.PORT, 3010);
		assert.strictEqual(first.ports.VITE_PORT, 5183);

		const second = calculateWorktreePortAllocation([10]);
		assert.strictEqual(second.slot, 2);
		assert.strictEqual(second.offset, 20);
		assert.strictEqual(second.ports.PORT, 3020);

		// Reuses gap when slot 1 was pruned
		const gapFill = calculateWorktreePortAllocation([20, 30]);
		assert.strictEqual(gapFill.slot, 1);
		assert.strictEqual(gapFill.offset, 10);
		assert.strictEqual(gapFill.ports.PORT, 3010);
	});

	test('mergeEnvLocalWithPorts preserves existing user keys and updates managed ports idempotently', () => {
		const alloc1 = calculateWorktreePortAllocation([]);
		const initial = 'DATABASE_URL=postgres://localhost/dev\nPORT=3000\n# user comment\n';
		const merged1 = mergeEnvLocalWithPorts(initial, alloc1, {
			branch: 'feat/arena',
			mainRepoUri: 'file:///repo',
		});

		assert.ok(merged1.includes('DATABASE_URL=postgres://localhost/dev'));
		assert.ok(merged1.includes('# user comment'));
		assert.ok(merged1.includes('PORT=3010'));
		assert.ok(merged1.includes('VITE_PORT=5183'));
		assert.ok(merged1.includes('AEXUS_WORKTREE_PORT_OFFSET=10'));

		// Second merge with new allocation updates in place without duplicating keys
		const alloc2 = calculateWorktreePortAllocation([10]);
		const merged2 = mergeEnvLocalWithPorts(merged1, alloc2, {
			branch: 'feat/arena',
			mainRepoUri: 'file:///repo',
		});
		assert.strictEqual((merged2.match(/^PORT=/gm) ?? []).length, 1);
		assert.ok(merged2.includes('PORT=3020'));
		assert.ok(merged2.includes('AEXUS_WORKTREE_PORT_OFFSET=20'));
	});

	// =========================================================================
	// 3. Symlink / CoW Strategy Tests
	// =========================================================================

	test('resolveWorktreeDependencyStrategy selects APFS CoW on darwin, reflink on linux, symlink on win32', () => {
		assert.strictEqual(resolveWorktreeDependencyStrategy('darwin'), 'apfs-cow');
		assert.strictEqual(resolveWorktreeDependencyStrategy('linux'), 'reflink-cow');
		assert.strictEqual(resolveWorktreeDependencyStrategy('win32'), 'symlink');
		assert.strictEqual(resolveWorktreeDependencyStrategy('darwin', 'symlink'), 'symlink');
	});

	test('buildDependencySetupShellSnippet generates cp -cR on macOS and cp --reflink=auto on Linux with symlink fallback', () => {
		const macSnippet = buildDependencySetupShellSnippet({
			platform: 'darwin',
			sourceRoot: '/Users/dev/my app',
			targetRoot: '/Users/dev/my app.worktrees/feat',
			dependencyDirs: ['node_modules', '.venv'],
		});
		assert.ok(macSnippet.includes('cp -cR'));
		assert.ok(macSnippet.includes('|| ln -sfn'));
		assert.ok(macSnippet.includes(`'/Users/dev/my app/node_modules'`));

		const linuxSnippet = buildDependencySetupShellSnippet({
			platform: 'linux',
			sourceRoot: '/srv/app',
			targetRoot: '/srv/app.worktrees/feat',
			dependencyDirs: ['target'],
		});
		assert.ok(linuxSnippet.includes('cp --reflink=auto -a'));
		assert.ok(linuxSnippet.includes('|| ln -sfn'));

		const remoteScript = buildRemoteWorktreeCreateScript({
			repoPath: '/srv/app',
			worktreePath: '/srv/app.worktrees/feat',
			branch: 'feat/remote',
			dependencyDirs: ['node_modules'],
		});
		assert.ok(remoteScript.includes('git -C \'/srv/app\' worktree add -b \'feat/remote\''));
		assert.ok(remoteScript.includes('cp --reflink=auto -a'));
	});

	test('formatWorktreeDiskUsage formats bytes cleanly', () => {
		assert.strictEqual(formatWorktreeDiskUsage(undefined), '');
		assert.strictEqual(formatWorktreeDiskUsage(512), '<1 KB');
		assert.strictEqual(formatWorktreeDiskUsage(2048), '2 KB');
		assert.strictEqual(formatWorktreeDiskUsage(5 * 1024 * 1024), '5.0 MB');
		assert.strictEqual(formatWorktreeDiskUsage(2 * 1024 * 1024 * 1024), '2.00 GB');
	});

	// =========================================================================
	// 4. Service End-to-End Tests (Local, Multi-Repo, Remote, Polling, Prune, Arena)
	// =========================================================================

	function createInMemoryHarness() {
		const files = new Map<string, string>();
		const executedCommands: { id: string; args: unknown[] }[] = [];
		let gitApiWorktrees: Array<{ name: string; path: string; ref: string; detached: boolean; main: boolean }> = [];
		let diskUsageBytes = 12 * 1024 * 1024;

		const fileService = {
			exists: async (uri: URI) => {
				const key = uri.toString();
				if (files.has(key)) {
					return true;
				}
				// Directory exists if any file starts with `${key}/`
				const prefix = key.endsWith('/') ? key : `${key}/`;
				for (const k of files.keys()) {
					if (k.startsWith(prefix)) {
						return true;
					}
				}
				return false;
			},
			readFile: async (uri: URI) => {
				const val = files.get(uri.toString());
				if (val === undefined) {
					throw new Error(`ENOENT: ${uri.toString()}`);
				}
				return { value: VSBuffer.fromString(val) };
			},
			writeFile: async (uri: URI, content: VSBuffer) => {
				files.set(uri.toString(), content.toString());
			},
			resolve: async (uri: URI) => {
				const prefix = uri.toString().endsWith('/') ? uri.toString() : `${uri.toString()}/`;
				const childDirs = new Set<string>();
				for (const k of files.keys()) {
					if (k.startsWith(prefix)) {
						const rest = k.slice(prefix.length);
						const firstSeg = rest.split('/')[0];
						if (firstSeg) {
							childDirs.add(firstSeg);
						}
					}
				}
				return {
					children: Array.from(childDirs).map(name => ({
						name,
						isDirectory: true,
						resource: URI.parse(`${prefix}${name}`),
					})),
				};
			},
		} as unknown as IFileService;

		const commandService = {
			executeCommand: async (id: string, ...args: unknown[]) => {
				executedCommands.push({ id, args });
				if (id === 'git.api.createWorktree') {
					const repoUri = URI.parse(String(args[0]));
					const opts = (args[1] ?? {}) as { branch?: string; path?: string; waitForSetup?: boolean };
					const wtPath = opts.path ?? `${repoUri.fsPath}.worktrees/${(opts.branch ?? 'wt').replace(/\//g, '-')}`;
					files.set(`${URI.file(wtPath).toString()}/.git`, 'gitdir: ...');
					return wtPath;
				}
				if (id === 'git.api.getRepositoryState') {
					return { worktrees: gitApiWorktrees };
				}
				if (id === 'git.api.getWorktreeDiskUsage') {
					return { path: String(args[0]), bytes: diskUsageBytes, fileCount: 42, symlinkCount: 1 };
				}
				return undefined;
			},
		} as unknown as ICommandService;

		const openerService = {
			open: async () => true,
		} as unknown as IOpenerService;

		const workspaceContextService = {
			getWorkspace: () => ({ folders: [] }),
		} as unknown as IWorkspaceContextService;

		const notificationService = {
			info: () => { },
		} as unknown as INotificationService;

		const instantiationService = {
			invokeFunction: () => undefined,
		} as unknown as IInstantiationService;

		const service = disposables.add(new AexusWorktreeService(
			commandService,
			fileService,
			openerService,
			workspaceContextService,
			new NullLogService(),
			notificationService,
			instantiationService,
		));
		service.setPollIntervalMs(0);

		return {
			service,
			files,
			executedCommands,
			setGitApiWorktrees: (wt: typeof gitApiWorktrees) => { gitApiWorktrees = wt; },
			setDiskUsageBytes: (bytes: number) => { diskUsageBytes = bytes; },
		};
	}

	test('createWorktree invokes git.api.createWorktree with waitForSetup: true, copies .env, and writes .env.local + .aexus/worktree.json', async () => {
		const { service, files, executedCommands } = createInMemoryHarness();
		const repoUri = URI.file('/workspace/web');
		files.set(`${repoUri.toString()}/.env`, 'API_KEY=secret123\n');

		const wt1 = await service.createWorktree(repoUri, { branch: 'feat/login' });
		assert.strictEqual(wt1.branch, 'feat/login');
		assert.strictEqual(wt1.portOffset, 10);
		assert.strictEqual(wt1.ports?.PORT, 3010);

		const createCall = executedCommands.find(c => c.id === 'git.api.createWorktree');
		assert.ok(createCall, 'expected git.api.createWorktree command call');
		assert.strictEqual((createCall.args[1] as { waitForSetup?: boolean }).waitForSetup, true);

		// Verify .env copied
		assert.strictEqual(files.get(`${wt1.uri.toString()}/.env`), 'API_KEY=secret123\n');
		// Verify .env.local has port offsets
		const envLocal = files.get(`${wt1.uri.toString()}/.env.local`) ?? '';
		assert.ok(envLocal.includes('PORT=3010'));
		assert.ok(envLocal.includes('AEXUS_WORKTREE_PORT_OFFSET=10'));
		// Verify .aexus/worktree.json written
		const metaRaw = files.get(`${wt1.uri.toString()}/${WORKTREE_METADATA_REL_PATH}`);
		assert.ok(metaRaw);
		const meta = JSON.parse(metaRaw);
		assert.strictEqual(meta.portOffset, 10);
		assert.strictEqual(meta.branch, 'feat/login');

		// Second worktree gets offset +20 (no port collision)
		const wt2 = await service.createWorktree(repoUri, { branch: 'feat/checkout' });
		assert.strictEqual(wt2.portOffset, 20);
		assert.strictEqual(wt2.ports?.PORT, 3020);
	});

	test('createMultiRepoWorktrees creates synchronized same-branch worktrees across multiple repos', async () => {
		const { service } = createInMemoryHarness();
		const frontend = URI.file('/workspace/frontend');
		const backend = URI.file('/workspace/backend');

		const res = await service.createMultiRepoWorktrees([frontend, backend], {
			branch: 'feat/sync-auth',
		});

		assert.strictEqual(res.branch, 'feat/sync-auth');
		assert.strictEqual(res.created.length, 2);
		assert.strictEqual(res.failed.length, 0);
		assert.ok(res.created.every(w => w.branch === 'feat/sync-auth'));
	});

	test('discoverWorktrees auto-discovers external worktrees and pruneWorktrees removes missing ones', async () => {
		const { service, files, setGitApiWorktrees } = createInMemoryHarness();
		const repoUri = URI.file('/workspace/app');
		const existingWtUri = URI.file('/workspace/app.worktrees/ext-live');
		const missingWtUri = URI.file('/workspace/app.worktrees/ext-gone');

		files.set(`${repoUri.toString()}/.git/HEAD`, 'ref: refs/heads/main\n');
		files.set(`${existingWtUri.toString()}/.git`, 'gitdir: ...');
		// Note: missingWtUri has no files -> fileService.exists returns false

		setGitApiWorktrees([
			{ name: 'app', path: repoUri.fsPath, ref: 'refs/heads/main', detached: false, main: true },
			{ name: 'ext-live', path: existingWtUri.fsPath, ref: 'refs/heads/ext/live', detached: false, main: false },
			{ name: 'ext-gone', path: missingWtUri.fsPath, ref: 'refs/heads/ext/gone', detached: false, main: false },
		]);

		const discovered = await service.discoverWorktrees(repoUri);
		assert.strictEqual(discovered.length, 3);
		const live = discovered.find(w => w.uri.toString() === existingWtUri.toString());
		const gone = discovered.find(w => w.uri.toString() === missingWtUri.toString());
		assert.strictEqual(live?.isExternal, true);
		assert.strictEqual(live?.missing, false);
		assert.strictEqual(gone?.missing, true);
		assert.strictEqual(gone?.prunable, true);

		const pruneResult = await service.pruneWorktrees(repoUri);
		assert.strictEqual(pruneResult.prunedUris.length, 1);
		assert.strictEqual(pruneResult.prunedUris[0].toString(), missingWtUri.toString());
		assert.strictEqual(service.getWorktrees(repoUri).length, 2);
	});

	test('discoverWorktrees supports remote aexus-ssh:// via VFS .git/worktrees fallback', async () => {
		const { service, files } = createInMemoryHarness();
		const remoteRepo = URI.from({ scheme: 'aexus-ssh', authority: 'gpu-box', path: '/srv/project' });
		const remoteWt = URI.from({ scheme: 'aexus-ssh', authority: 'gpu-box', path: '/srv/project.worktrees/exp1' });

		files.set(`${remoteRepo.toString()}/.git/HEAD`, 'ref: refs/heads/main\n');
		files.set(`${remoteRepo.toString()}/.git/worktrees/exp1/gitdir`, '/srv/project.worktrees/exp1/.git\n');
		files.set(`${remoteRepo.toString()}/.git/worktrees/exp1/HEAD`, 'ref: refs/heads/feat/exp1\n');
		files.set(`${remoteWt.toString()}/.git`, 'gitdir: /srv/project/.git/worktrees/exp1\n');

		const discovered = await service.discoverWorktrees(remoteRepo);
		assert.strictEqual(discovered.length, 2);
		assert.strictEqual(discovered[0].isRemote, true);
		assert.strictEqual(discovered[1].isRemote, true);
		assert.strictEqual(discovered[1].branch, 'feat/exp1');
		assert.strictEqual(discovered[1].uri.toString(), remoteWt.toString());
	});

	test('openArenaCompare opens dual side-by-side browser previews and MultiDiffEditor', async () => {
		const { service, executedCommands } = createInMemoryHarness();
		const repoUri = URI.file('/workspace/arena');
		const wt1 = await service.createWorktree(repoUri, { branch: 'variant-a' });
		const wt2 = await service.createWorktree(repoUri, { branch: 'variant-b' });

		executedCommands.length = 0;
		const res = await service.openArenaCompare(wt1.uri, wt2.uri);

		assert.strictEqual(res.leftPreviewUrl, 'http://127.0.0.1:3010');
		assert.strictEqual(res.rightPreviewUrl, 'http://127.0.0.1:3020');
		assert.strictEqual(res.openedPreviews, true);
		assert.strictEqual(res.openedMultiDiff, true);

		const browserCalls = executedCommands.filter(c => c.id === 'workbench.action.browser.open');
		assert.strictEqual(browserCalls.length, 2);
		const multiDiffCall = executedCommands.find(c => c.id === 'aexus.ade.openProjectMultiDiff');
		assert.ok(multiDiffCall);
		assert.strictEqual((multiDiffCall.args[0] as URI).toString(), wt2.uri.toString());
	});

	test('active-only polling tracks only the active repository and cleans up on clear', () => {
		const { service } = createInMemoryHarness();
		const repoA = URI.file('/workspace/repo-a');
		const repoB = URI.file('/workspace/repo-b');

		assert.strictEqual(service.getPollingStats().activeRepoUri, undefined);
		service.setActiveRepository(repoA);
		assert.strictEqual(service.getPollingStats().activeRepoUri, repoA.toString());
		service.setActiveRepository(repoB);
		assert.strictEqual(service.getPollingStats().activeRepoUri, repoB.toString());
		service.setActiveRepository(undefined);
		assert.strictEqual(service.getPollingStats().activeRepoUri, undefined);
	});

	test('detached-HEAD worktree labels never render a raw 40-char commit SHA', async () => {
		const rawSha = '263d1efe574abcdef0123456789abcdef0123456';
		assert.strictEqual(
			formatWorktreeDisplayLabel({
				branch: rawSha,
				detached: true,
				uri: URI.file('/workspace/app.worktrees/hotfix-snap'),
			}),
			'hotfix-snap @263d1ef',
		);
		assert.strictEqual(
			formatWorktreeDisplayLabel({
				branch: 'feat/clean-branch',
				detached: false,
				uri: URI.file('/workspace/app.worktrees/clean'),
			}),
			'feat/clean-branch',
		);

		const { service, files, setGitApiWorktrees } = createInMemoryHarness();
		const repoUri = URI.file('/workspace/app');
		const detachedUri = URI.file('/workspace/app.worktrees/detached-exp');
		files.set(`${repoUri.toString()}/.git/HEAD`, 'ref: refs/heads/aexus/main\n');
		files.set(`${detachedUri.toString()}/.git`, 'gitdir: ...');
		setGitApiWorktrees([
			{ name: 'app', path: repoUri.fsPath, ref: 'refs/heads/aexus/main', detached: false, main: true },
			{ name: 'detached-exp', path: detachedUri.fsPath, ref: rawSha, detached: true, main: false },
		]);

		const discovered = await service.discoverWorktrees(repoUri);
		const detachedWt = discovered.find(w => w.uri.toString() === detachedUri.toString())!;
		assert.ok(detachedWt);
		assert.strictEqual(detachedWt.detached, true);
		assert.strictEqual(detachedWt.branch, 'detached-exp @263d1ef');
		assert.strictEqual(detachedWt.branch.includes(rawSha), false);
	});
});
