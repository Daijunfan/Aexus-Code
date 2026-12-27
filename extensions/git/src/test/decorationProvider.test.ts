/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import 'mocha';
import * as assert from 'assert';
import * as path from 'path';
import * as sinon from 'sinon';
import { EventEmitter, FileDecoration, ThemeColor, Uri } from 'vscode';
import { diffDecorationKeys, fileDecorationEquals, GitDecorationProvider, GitIgnoreDecorationProvider } from '../decorationProvider';
import type { Repository } from '../repository';

suite('git ignore decorations', () => {
	const root = path.resolve('/git-ignore-decorations/repository');
	let clock: sinon.SinonFakeTimers;
	let onDidCloseRepository: EventEmitter<Repository>;
	let provider: GitIgnoreDecorationProvider;
	let checkedPaths: string[][];
	let repository: Repository;

	setup(() => {
		clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
		onDidCloseRepository = new EventEmitter<Repository>();
		checkedPaths = [];
		repository = {
			root,
			checkIgnore: async (paths: string[]) => {
				checkedPaths.push(paths);
				return new Set(paths);
			}
		} satisfies Pick<Repository, 'root' | 'checkIgnore'> as Repository;
		const onDidOpenRepository = new EventEmitter<Repository>();
		provider = new GitIgnoreDecorationProvider({
			getRepository: () => repository,
			onDidOpenRepository: onDidOpenRepository.event,
			onDidCloseRepository: onDidCloseRepository.event
		});
	});

	teardown(() => {
		provider.dispose();
		onDidCloseRepository.dispose();
		clock.restore();
	});

	test('checks pending paths once the debounce elapses', async () => {
		const uri = Uri.file(path.join(root, 'ignored.txt'));
		const decoration = provider.provideFileDecoration(uri);

		clock.tick(500);

		// Compare against `fsPath`, which the provider passes on and which lowercases Windows drive letters.
		assert.deepStrictEqual({ checkedPaths, ignored: !!(await decoration) }, { checkedPaths: [[uri.fsPath]], ignored: true });
	});

	test('does not run check-ignore for a repository closed before the debounce elapses', async () => {
		const decoration = provider.provideFileDecoration(Uri.file(path.join(root, 'ignored.txt')));

		onDidCloseRepository.fire(repository);
		clock.tick(500);

		assert.deepStrictEqual({ checkedPaths, decoration: await decoration }, { checkedPaths: [], decoration: undefined });
	});
});

suite('git status decoration diffing', () => {
	test('fileDecorationEquals and diffDecorationKeys return only added, removed, or modified entries', () => {
		const modA: FileDecoration = { badge: 'M', tooltip: 'Modified', color: new ThemeColor('gitDecoration.modifiedResourceForeground'), propagate: true };
		const modB: FileDecoration = { badge: 'M', tooltip: 'Modified', color: new ThemeColor('gitDecoration.modifiedResourceForeground'), propagate: true };
		const added: FileDecoration = { badge: 'U', tooltip: 'Untracked', color: new ThemeColor('gitDecoration.untrackedResourceForeground'), propagate: true };
		assert.strictEqual(fileDecorationEquals(modA, modB), true);
		assert.strictEqual(fileDecorationEquals(modA, added), false);
		assert.strictEqual(fileDecorationEquals(modA, { ...modA, propagate: false }), false);

		const prev = new Map<string, FileDecoration>([
			['file:///repo/unchanged.ts', modA],
			['file:///repo/modified.ts', modA],
			['file:///repo/removed.ts', added],
		]);
		const next = new Map<string, FileDecoration>([
			['file:///repo/unchanged.ts', modB],
			['file:///repo/modified.ts', added],
			['file:///repo/added.ts', added],
		]);
		assert.deepStrictEqual(diffDecorationKeys(prev, next).sort(), [
			'file:///repo/added.ts',
			'file:///repo/modified.ts',
			'file:///repo/removed.ts',
		]);
		assert.deepStrictEqual(diffDecorationKeys(next, new Map(next)), []);
	});

	test('GitDecorationProvider skips firing onDidChangeFileDecorations when status is unchanged', () => {
		const onDidRunGitStatus = new EventEmitter<void>();
		const fileA = Uri.file('/repo/a.ts');
		const fileB = Uri.file('/repo/b.ts');
		let workingTreeStates = [
			{ original: fileA, resourceUri: fileA, type: 5, resourceDecoration: { badge: 'M', tooltip: 'Modified', color: new ThemeColor('gitDecoration.modifiedResourceForeground') } },
		];
		const repo = {
			root: '/repo',
			onDidRunGitStatus: onDidRunGitStatus.event,
			indexGroup: { resourceStates: [] },
			untrackedGroup: { resourceStates: [] },
			workingTreeGroup: { get resourceStates() { return workingTreeStates; } },
			mergeGroup: { resourceStates: [] },
			submodules: [],
		} as unknown as Repository;

		const provider = new GitDecorationProvider(repo);
		const fired: string[][] = [];
		const sub = provider.onDidChangeFileDecorations(uris => fired.push(uris.map(u => u.toString()).sort()));
		try {
			// Repeated status run with identical decorations must emit 0 events
			workingTreeStates = [
				{ original: fileA, resourceUri: fileA, type: 5, resourceDecoration: { badge: 'M', tooltip: 'Modified', color: new ThemeColor('gitDecoration.modifiedResourceForeground') } },
			];
			onDidRunGitStatus.fire();
			assert.strictEqual(fired.length, 0);

			// Adding one file fires ONLY that added URI
			workingTreeStates = [
				...workingTreeStates,
				{ original: fileB, resourceUri: fileB, type: 7, resourceDecoration: { badge: 'U', tooltip: 'Untracked', color: new ThemeColor('gitDecoration.untrackedResourceForeground') } },
			];
			onDidRunGitStatus.fire();
			assert.deepStrictEqual(fired, [[fileB.toString()]]);
		} finally {
			sub.dispose();
			provider.dispose();
			onDidRunGitStatus.dispose();
		}
	});
});
