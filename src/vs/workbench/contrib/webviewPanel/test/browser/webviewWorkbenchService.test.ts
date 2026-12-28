/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { DeferredPromise } from '../../../../../base/common/async.js';
import { CancellationToken } from '../../../../../base/common/cancellation.js';
import { CancellationError, isCancellationError } from '../../../../../base/common/errors.js';
import { Emitter, Event } from '../../../../../base/common/event.js';
import { Disposable } from '../../../../../base/common/lifecycle.js';
import { mock } from '../../../../../base/test/common/mock.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { IInstantiationService } from '../../../../../platform/instantiation/common/instantiation.js';
import { TestThemeService } from '../../../../../platform/theme/test/common/testThemeService.js';
import { IEditorGroup, IEditorGroupsService } from '../../../../services/editor/common/editorGroupsService.js';
import { IEditorService } from '../../../../services/editor/common/editorService.js';
import { IOverlayWebview, IWebviewService } from '../../../webview/browser/webview.js';
import { WebviewInput } from '../../browser/webviewEditorInput.js';
import { IWebviewWorkbenchService, LazilyResolvedWebviewEditorInput, WebviewEditorService } from '../../browser/webviewWorkbenchService.js';

suite('LazilyResolvedWebviewEditorInput', () => {

	const store = ensureNoDisposablesAreLeakedInTestSuite();

	function createInput(resolveWebview: (attempt: number) => Promise<void>) {
		const webviewWorkbenchService = new class extends mock<IWebviewWorkbenchService>() {
			resolveCount = 0;

			override resolveWebview(_webview: WebviewInput, _token: CancellationToken): Promise<void> {
				return resolveWebview(++this.resolveCount);
			}
		};

		const input = store.add(new LazilyResolvedWebviewEditorInput(
			{ viewType: 'test.webview', providedId: undefined, name: 'Test', iconPath: undefined },
			new class extends mock<IOverlayWebview>() {
				override dispose() { }
			},
			new TestThemeService(),
			webviewWorkbenchService,
		));

		return { input, webviewWorkbenchService };
	}

	test('resolves the webview once for concurrent and later calls', async () => {
		const resolved = new DeferredPromise<void>();
		const { input, webviewWorkbenchService } = createInput(() => resolved.p);

		const concurrent = [input.resolve(), input.resolve()];
		resolved.complete();
		await Promise.all(concurrent);
		await input.resolve();

		assert.strictEqual(webviewWorkbenchService.resolveCount, 1);
	});

	test('ignores the cancellation when disposed while resolving', async () => {
		const { input } = createInput(() => new Promise<void>(() => { }));

		const resolve = input.resolve();
		input.dispose();

		assert.strictEqual(await resolve, null);
	});

	test('resolves the webview again after resolving it failed (#250622)', async () => {
		const failure = new DeferredPromise<void>();
		const { input, webviewWorkbenchService } = createInput(attempt => attempt === 1 ? failure.p : Promise.resolve());

		const concurrent = [input.resolve(), input.resolve()];
		failure.error(new Error('Could not resolve'));
		const results = await Promise.allSettled(concurrent);
		await input.resolve();
		await input.resolve();

		assert.deepStrictEqual({
			results: results.map(result => result.status === 'rejected' ? (result.reason as Error).message : result.status),
			resolveCount: webviewWorkbenchService.resolveCount,
		}, {
			results: ['Could not resolve', 'Could not resolve'],
			resolveCount: 2,
		});
	});

	test('resolves the webview again after a cancellation that did not come from disposing the input', async () => {
		const { input, webviewWorkbenchService } = createInput(async attempt => {
			if (attempt === 1) {
				throw new CancellationError();
			}
		});

		await assert.rejects(input.resolve(), error => isCancellationError(error));
		await input.resolve();

		assert.strictEqual(webviewWorkbenchService.resolveCount, 2);
	});

	test('WebviewEditorService defers reviving webviews in pageHidden groups until visible', async () => {
		const onDidChangeActiveGroup = store.add(new Emitter<IEditorGroup>());
		let pageHidden = true;

		const makeWebviewInput = (name: string) => {
			const onDidDispose = store.add(new Emitter<void>());
			const webview = new class extends mock<IOverlayWebview>() {
				override onDidDispose = onDidDispose.event;
				override dispose() { onDidDispose.fire(); }
			};
			return store.add(new WebviewInput(
				{ viewType: 'chatgpt.conversationEditor', providedId: 'codex', name, iconPath: undefined },
				webview,
				new TestThemeService(),
			));
		};

		const startupParkedInput = makeWebviewInput('PVZ-PM');
		const postResolverInput = makeWebviewInput('Game-PM');
		const hiddenGroup = {
			id: 7,
			editors: [startupParkedInput, postResolverInput],
			activeEditor: startupParkedInput,
			get pageHidden() { return pageHidden; },
		} as unknown as IEditorGroup;

		const editorGroupsService = new class extends mock<IEditorGroupsService>() {
			override readonly groups = [hiddenGroup];
			override readonly onDidChangeActiveGroup = onDidChangeActiveGroup.event;
			override getGroup(id: number) { return id === hiddenGroup.id ? hiddenGroup : undefined; }
			override registerContextKeyProvider() { return Disposable.None; }
		}();
		const editorService = new class extends mock<IEditorService>() {
			override readonly onDidActiveEditorChange = Event.None;
			override readonly activeEditor = undefined;
		}();
		const webviewService = new class extends mock<IWebviewService>() {
			override readonly onDidChangeActiveWebview = Event.None;
			override readonly activeWebview = undefined;
		}();

		const service = store.add(new WebviewEditorService(
			editorGroupsService,
			editorService,
			new class extends mock<IInstantiationService>() { }(),
			webviewService,
		));

		// 1. Startup race: input enqueues into RevivalPool before resolver registers; page is then hidden.
		const startupResolvePromise = service.resolveWebview(startupParkedInput, CancellationToken.None);

		const resolvedInputs: WebviewInput[] = [];
		store.add(service.registerResolver({
			canResolve: () => true,
			resolveWebview: async (input) => {
				resolvedInputs.push(input);
			},
		}));

		// Resolver registered while group is pageHidden -> must NOT call resolveWebview!
		await Promise.resolve();
		assert.deepStrictEqual(resolvedInputs, [], 'Hidden-page startup webview must stay deferred when resolver registers');

		// 2. Even after resolver IS registered, resolveWebview on a pageHidden group stays deferred.
		const postResolvePromise = service.resolveWebview(postResolverInput, CancellationToken.None);
		await Promise.resolve();
		assert.deepStrictEqual(resolvedInputs, [], 'Hidden-page webview must not resolve while pageHidden is true');

		// 3. Switching to the page (pageHidden = false) immediately revives parked webviews.
		pageHidden = false;
		service.revivePendingWebview(startupParkedInput);
		await startupResolvePromise;
		assert.deepStrictEqual(resolvedInputs, [startupParkedInput], 'revivePendingWebview should revive target input immediately once visible');

		onDidChangeActiveGroup.fire(hiddenGroup);
		await postResolvePromise;
		assert.deepStrictEqual(resolvedInputs, [startupParkedInput, postResolverInput], 'onDidChangeActiveGroup should revive remaining visible pending webviews');
	});
});
