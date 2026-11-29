/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { Emitter } from '../../../../../base/common/event.js';
import { DisposableStore } from '../../../../../base/common/lifecycle.js';
import { URI } from '../../../../../base/common/uri.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import {
	AEXUS_SSH_GIT_HEAD_SCHEME,
	AEXUS_SSH_SCHEME,
	IAdeCloudHostBackendService,
	IAdeRemoteScmStatusEntry,
} from '../../../../../platform/ade/common/adeCloudHosts.js';
import { IClipboardService } from '../../../../../platform/clipboard/common/clipboardService.js';
import { IFileService } from '../../../../../platform/files/common/files.js';
import { IInstantiationService } from '../../../../../platform/instantiation/common/instantiation.js';
import { TestInstantiationService } from '../../../../../platform/instantiation/test/common/instantiationServiceMock.js';
import { MarkerSeverity } from '../../../../../platform/markers/common/markers.js';
import { INotificationService } from '../../../../../platform/notification/common/notification.js';
import { IUriIdentityService } from '../../../../../platform/uriIdentity/common/uriIdentity.js';
import { extUri } from '../../../../../base/common/resources.js';
import { ISCMService } from '../../../scm/common/scm.js';
import { formatMarkersForChat } from '../../../markers/browser/markers.contribution.js';
import { Marker } from '../../../markers/browser/markersModel.js';
import { IAdeContextDropPayload, IAdeContextDropService } from '../../browser/adeContextDropService.js';
import {
	AdeDiffReviewBasketService,
	formatReviewBasketMarkdown,
} from '../../browser/adeDiffReviewBasket.js';
import {
	AdeRemoteGitDecorationsProvider,
	applyConventionalCommitChip,
	CONVENTIONAL_COMMIT_CHIPS,
	formatAdeNumstat,
	isStagedScmGroupId,
} from '../../browser/adeInspectorViews.js';
import {
	AdeMultiDiffReviewTracker,
	AdeProjectMultiDiffSourceResolver,
	buildAdeProjectMultiDiffUri,
	buildRemoteGitHeadUri,
	pairRemoteGitEntryToMultiDiffItem,
	parseAdeProjectMultiDiffUri,
} from '../../browser/adeProjectMultiDiffSourceResolver.js';

suite('P1-A Inspector Git Loop, Remote Decorations, Unified Multi-Diff & Review Basket', () => {
	const disposables = new DisposableStore();
	teardown(() => disposables.clear());
	ensureNoDisposablesAreLeakedInTestSuite();

	test('AdeRemoteGitDecorationsProvider is strictly scoped to aexus-ssh:// and bubbles parent folder dots', () => {
		const provider = disposables.add(new AdeRemoteGitDecorationsProvider());
		const projectUri = URI.from({ scheme: AEXUS_SSH_SCHEME, authority: 'gpu-box', path: '/workspace/app' });

		const firedBatches: (readonly URI[])[] = [];
		disposables.add(provider.onDidChange(uris => firedBatches.push(uris)));

		provider.updateProjectStatus(projectUri, [
			{ relativePath: 'src/api/server.ts', status: 'M', staged: false },
			{ relativePath: 'src/api/old.ts', status: 'D', staged: true },
			{ relativePath: 'README.md', status: 'A', staged: false },
		]);

		// Must NEVER decorate local file:// or other schemes
		assert.strictEqual(provider.provideDecorations(URI.file('/workspace/app/src/api/server.ts')), undefined);
		assert.strictEqual(provider.provideDecorations(URI.parse('untitled:Untitled-1')), undefined);
		assert.strictEqual(provider.provideDecorations(URI.parse('vscode-remote://ssh-remote+gpu-box/workspace/app/src/api/server.ts')), undefined);

		// Modified remote file
		const modDeco = provider.provideDecorations(URI.from({ scheme: AEXUS_SSH_SCHEME, authority: 'gpu-box', path: '/workspace/app/src/api/server.ts' }));
		assert.ok(modDeco);
		assert.strictEqual(modDeco.letter, 'M');
		assert.strictEqual(modDeco.color, 'gitDecoration.modifiedResourceForeground');
		assert.strictEqual(modDeco.bubble, true);
		assert.strictEqual(modDeco.strikethrough, false);

		// Deleted remote file has strikethrough
		const delDeco = provider.provideDecorations(URI.from({ scheme: AEXUS_SSH_SCHEME, authority: 'gpu-box', path: '/workspace/app/src/api/old.ts' }));
		assert.ok(delDeco);
		assert.strictEqual(delDeco.letter, 'D');
		assert.strictEqual(delDeco.strikethrough, true);

		// Parent folder bubbles dot with highest-priority color (D > M > A)
		const apiFolderDeco = provider.provideDecorations(URI.from({ scheme: AEXUS_SSH_SCHEME, authority: 'gpu-box', path: '/workspace/app/src/api' }));
		assert.ok(apiFolderDeco);
		assert.strictEqual(apiFolderDeco.letter, '\u2022');
		assert.strictEqual(apiFolderDeco.color, 'gitDecoration.deletedResourceForeground');

		const srcFolderDeco = provider.provideDecorations(URI.from({ scheme: AEXUS_SSH_SCHEME, authority: 'gpu-box', path: '/workspace/app/src' }));
		assert.ok(srcFolderDeco);
		assert.strictEqual(srcFolderDeco.letter, '\u2022');

		// Clearing project removes decorations
		provider.clearProject(projectUri);
		assert.strictEqual(provider.provideDecorations(URI.from({ scheme: AEXUS_SSH_SCHEME, authority: 'gpu-box', path: '/workspace/app/src/api/server.ts' })), undefined);
		assert.strictEqual(provider.provideDecorations(URI.from({ scheme: AEXUS_SSH_SCHEME, authority: 'gpu-box', path: '/workspace/app/src/api' })), undefined);
		assert.ok(firedBatches.length >= 2);
	});

	test('Conventional Commit chips, numstat badge formatting, and staged group detection', () => {
		assert.deepStrictEqual(CONVENTIONAL_COMMIT_CHIPS, ['feat:', 'fix:', 'refactor:', 'chore:']);
		assert.strictEqual(applyConventionalCommitChip('', 'feat:'), 'feat: ');
		assert.strictEqual(applyConventionalCommitChip('add drag support', 'feat:'), 'feat: add drag support');
		assert.strictEqual(applyConventionalCommitChip('feat: add drag support', 'fix:'), 'fix: add drag support');
		assert.strictEqual(applyConventionalCommitChip('refactor(ui): simplify tree', 'chore:'), 'chore: simplify tree');

		assert.strictEqual(formatAdeNumstat(undefined), '');
		assert.strictEqual(formatAdeNumstat({ added: 0, removed: 0 }), '');
		assert.strictEqual(formatAdeNumstat({ added: 14, removed: 3 }), '+14 -3');
		assert.strictEqual(formatAdeNumstat({ added: 7, removed: 0 }), '+7');
		assert.strictEqual(formatAdeNumstat({ added: 0, removed: 5 }), '-5');

		assert.strictEqual(isStagedScmGroupId('index'), true);
		assert.strictEqual(isStagedScmGroupId('staged'), true);
		assert.strictEqual(isStagedScmGroupId('workingTree'), false);
		assert.strictEqual(isStagedScmGroupId('changes'), false);
	});

	test('AdeProjectMultiDiffSourceResolver pairs remote HEAD + workspace URIs and resolves remote diff source', async () => {
		const projectUri = URI.from({ scheme: AEXUS_SSH_SCHEME, authority: 'bupt208', path: '/data/repo' });

		const encoded = buildAdeProjectMultiDiffUri(projectUri, 'working');
		const parsed = parseAdeProjectMultiDiffUri(encoded);
		assert.ok(parsed);
		assert.strictEqual(parsed.projectUri.toString(), projectUri.toString());
		assert.strictEqual(parsed.scope, 'working');
		assert.strictEqual(parseAdeProjectMultiDiffUri(URI.file('/tmp/x')), undefined);

		const headUri = buildRemoteGitHeadUri(projectUri, 'src/main.py');
		assert.strictEqual(headUri.scheme, AEXUS_SSH_GIT_HEAD_SCHEME);
		assert.strictEqual(headUri.authority, 'bupt208');
		assert.strictEqual(headUri.path, '/src/main.py');
		assert.ok(headUri.query.includes('root=%2Fdata%2Frepo'));
		assert.ok(headUri.query.includes('rel=src%2Fmain.py'));

		const modPair = pairRemoteGitEntryToMultiDiffItem(projectUri, { relativePath: 'src/main.py', status: 'M', staged: false });
		assert.strictEqual(modPair.originalUri?.scheme, AEXUS_SSH_GIT_HEAD_SCHEME);
		assert.strictEqual(modPair.modifiedUri?.scheme, AEXUS_SSH_SCHEME);
		assert.strictEqual(modPair.modifiedUri?.path, '/data/repo/src/main.py');

		const addedPair = pairRemoteGitEntryToMultiDiffItem(projectUri, { relativePath: 'src/new.py', status: 'A', staged: true });
		assert.strictEqual(addedPair.originalUri, undefined);
		assert.strictEqual(addedPair.modifiedUri?.path, '/data/repo/src/new.py');

		const deletedPair = pairRemoteGitEntryToMultiDiffItem(projectUri, { relativePath: 'src/old.py', status: 'D', staged: false });
		assert.strictEqual(deletedPair.originalUri?.scheme, AEXUS_SSH_GIT_HEAD_SCHEME);
		assert.strictEqual(deletedPair.modifiedUri, undefined);

		// End-to-end resolver test with stubbed remoteGitStatus
		const entries: IAdeRemoteScmStatusEntry[] = [
			{ relativePath: 'b.ts', status: 'M', staged: false },
			{ relativePath: 'a.ts', status: 'A', staged: true },
		];
		const onDidFilesChange = disposables.add(new Emitter<{ affects(u: URI): boolean }>());
		const instantiationService = disposables.add(new TestInstantiationService());
		instantiationService.stub(IAdeCloudHostBackendService, {
			remoteGitStatus: async () => entries,
		} as unknown as IAdeCloudHostBackendService);

		const resolver = new AdeProjectMultiDiffSourceResolver(
			{ repositories: [] } as unknown as ISCMService,
			{ extUri } as unknown as IUriIdentityService,
			{ onDidFilesChange: onDidFilesChange.event } as unknown as IFileService,
			instantiationService as unknown as IInstantiationService,
		);

		const allUri = buildAdeProjectMultiDiffUri(projectUri, 'all');
		assert.strictEqual(resolver.canHandleUri(allUri), true);
		const resolved = await resolver.resolveDiffSource(allUri);
		assert.strictEqual(resolved.resources.value.length, 2);
		assert.strictEqual(resolved.resources.value[0].modifiedUri?.path, '/data/repo/a.ts');
		assert.strictEqual(resolved.resources.value[1].modifiedUri?.path, '/data/repo/b.ts');
		assert.strictEqual(resolved.resources.value[1].originalUri?.scheme, AEXUS_SSH_GIT_HEAD_SCHEME);
		(resolved.resources as unknown as { dispose?: () => void }).dispose?.();
	});

	test('AdeMultiDiffReviewTracker tracks Viewed progress accurately', () => {
		const tracker = disposables.add(new AdeMultiDiffReviewTracker());
		const keys = ['file:///a.ts', 'file:///b.ts', 'file:///c.ts'];

		assert.deepStrictEqual(tracker.getProgress(keys), { reviewed: 0, total: 3 });
		assert.strictEqual(tracker.toggleReviewed(keys[0]), true);
		assert.strictEqual(tracker.isReviewed(keys[0]), true);
		assert.deepStrictEqual(tracker.getProgress(keys), { reviewed: 1, total: 3 });

		tracker.markReviewed(keys[2], true);
		assert.deepStrictEqual(tracker.getProgress(keys), { reviewed: 2, total: 3 });

		assert.strictEqual(tracker.toggleReviewed(keys[0]), false);
		assert.deepStrictEqual(tracker.getProgress(keys), { reviewed: 1, total: 3 });
	});

	test('AdeDiffReviewBasketService formats multi-file Markdown and delivers via AdeContextDropService', async () => {
		const delivered: IAdeContextDropPayload[] = [];
		const instantiationService = disposables.add(new TestInstantiationService());
		instantiationService.stub(IAdeContextDropService, {
			deliverContext: async (payload: IAdeContextDropPayload) => {
				delivered.push(payload);
				return { target: 'nativeChat', delivered: true, message: 'attached' };
			},
		} as unknown as IAdeContextDropService);
		instantiationService.stub(IClipboardService, { writeText: async () => { } } as unknown as IClipboardService);
		instantiationService.stub(INotificationService, { status: () => ({ close() { } }) } as unknown as INotificationService);

		const basket = disposables.add(new AdeDiffReviewBasketService(instantiationService as unknown as IInstantiationService));
		basket.addNote({
			resource: URI.file('/repo/src/auth.ts'),
			relativePath: 'src/auth.ts',
			startLine: 12,
			endLine: 18,
			note: 'Guard against expired refresh token',
			codeSnippet: 'if (!token) { return null; }',
		});
		basket.addNote({
			resource: URI.file('/repo/src/utils.py'),
			relativePath: 'src/utils.py',
			startLine: 42,
			endLine: 42,
			note: 'Use pathlib instead of os.path',
			codeSnippet: 'os.path.join(a, b)',
		});

		assert.deepStrictEqual(basket.getSummary(), { noteCount: 2, fileCount: 2 });
		const md = formatReviewBasketMarkdown(basket.getNotes());
		assert.ok(md.includes('## Diff Review Notes (2 notes across 2 files)'));
		assert.ok(md.includes('### `src/auth.ts:12-18`'));
		assert.ok(md.includes('```ts\nif (!token) { return null; }\n```'));
		assert.ok(md.includes('### `src/utils.py:42`'));
		assert.ok(md.includes('```python\nos.path.join(a, b)\n```'));

		const result = await basket.deliverToChat(true);
		assert.strictEqual(result?.target, 'nativeChat');
		assert.strictEqual(delivered.length, 1);
		assert.strictEqual(delivered[0].kind, 'diffNotes');
		assert.strictEqual(basket.getNotes().length, 0, 'Basket should clear after delivery');
	});

	test('formatMarkersForChat produces structured diagnostic Markdown', () => {
		const fakeMarkers = [
			{
				resource: URI.file('/repo/src/index.ts'),
				marker: {
					severity: MarkerSeverity.Error,
					startLineNumber: 15,
					startColumn: 7,
					source: 'ts',
					code: '2322',
					message: 'Type string is not assignable to type number.',
				},
			},
			{
				resource: URI.file('/repo/src/index.ts'),
				marker: {
					severity: MarkerSeverity.Warning,
					startLineNumber: 28,
					startColumn: 1,
					source: 'eslint',
					code: { value: 'no-unused-vars' },
					message: 'Unused variable foo.',
				},
			},
		] as unknown as Marker[];

		const formatted = formatMarkersForChat(fakeMarkers, m => m.resource.path.replace('/repo/', ''));
		assert.ok(formatted.includes('- **Error** `src/index.ts:15:7` [ts 2322]: Type string is not assignable to type number.'));
		assert.ok(formatted.includes('- **Warning** `src/index.ts:28:1` [eslint no-unused-vars]: Unused variable foo.'));
	});
});
