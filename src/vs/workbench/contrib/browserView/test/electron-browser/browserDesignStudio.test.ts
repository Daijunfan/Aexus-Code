/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { Emitter, Event } from '../../../../../base/common/event.js';
import { DisposableStore } from '../../../../../base/common/lifecycle.js';
import { URI } from '../../../../../base/common/uri.js';
import { mock } from '../../../../../base/test/common/mock.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { BrowserEditorInput, BrowserViewModelHotPool } from '../../common/browserEditorInput.js';
import { IBrowserViewModel } from '../../common/browserView.js';
import { BROWSER_HIDDEN_FRAME_RATE, BROWSER_VISIBLE_FRAME_RATE } from '../../electron-browser/browserEditor.js';
import {
	deserializeEmulationSettings,
	serializeEmulationSettings,
} from '../../electron-browser/features/browserEditorEmulationFeatures.js';
import {
	computeLiveInspectLayoutPadding,
	formatLiveInspectBundle,
	formatLiveInspectCssDiff,
	LIVE_INSPECT_DRAWER_WIDTH,
	parseSourceLocation,
	resolveSourceLocationUri,
} from '../../electron-browser/features/browserEditorLiveInspectContribution.js';
import { workbenchInstantiationService } from '../../../../test/browser/workbenchTestServices.js';

function createMockModel(id: string): {
	model: IBrowserViewModel;
	onDidClose: Emitter<void>;
	onWillDispose: Emitter<void>;
	state: { disposed: boolean; lastVisible: boolean | undefined };
} {
	const onDidClose = new Emitter<void>();
	const onWillDispose = new Emitter<void>();
	const state: { disposed: boolean; lastVisible: boolean | undefined } = {
		disposed: false,
		lastVisible: undefined,
	};
	const model = new class extends mock<IBrowserViewModel>() {
		override readonly id = id;
		override readonly url = `http://localhost:3000/${id}`;
		override readonly title = `Title ${id}`;
		override readonly favicon = undefined;
		override readonly onWillDispose = onWillDispose.event;
		override readonly onDidClose = onDidClose.event;
		override readonly onDidChangeTitle = Event.None;
		override readonly onDidChangeFavicon = Event.None;
		override readonly onDidChangeLoadingState = Event.None;
		override readonly onDidNavigate = Event.None;
		override async setVisible(visible: boolean): Promise<void> {
			state.lastVisible = visible;
		}
		override dispose(): void {
			if (!state.disposed) {
				state.disposed = true;
				onWillDispose.fire();
			}
		}
	}();
	return { model, onDidClose, onWillDispose, state };
}

suite('Aexus Design Studio 2.0', () => {
	const disposables = new DisposableStore();

	teardown(() => {
		BrowserEditorInput.hotPool.clear(true);
		disposables.clear();
	});

	ensureNoDisposablesAreLeakedInTestSuite();

	suite('BrowserViewModelHotPool & BrowserEditorInput', () => {
		test('parks model across non-force dispose and reattaches within TTL without reloading', async () => {
			const pool = new BrowserViewModelHotPool(500);
			const { model, onDidClose, onWillDispose, state } = createMockModel('view-hot-1');
			disposables.add(onDidClose);
			disposables.add(onWillDispose);

			pool.park('view-hot-1', model);
			assert.strictEqual(pool.has('view-hot-1'), true);
			assert.strictEqual(state.disposed, false);
			assert.strictEqual(state.lastVisible, false);

			const claimed = pool.claim('view-hot-1');
			assert.strictEqual(claimed, model);
			assert.strictEqual(pool.has('view-hot-1'), false);
			assert.strictEqual(state.disposed, false);
		});

		test('automatically disposes parked model after TTL expires', async () => {
			const pool = new BrowserViewModelHotPool(25);
			const { model, onDidClose, onWillDispose, state } = createMockModel('view-ttl-1');
			disposables.add(onDidClose);
			disposables.add(onWillDispose);

			pool.park('view-ttl-1', model);
			assert.strictEqual(pool.has('view-ttl-1'), true);

			await new Promise(resolve => setTimeout(resolve, 60));

			assert.strictEqual(pool.has('view-ttl-1'), false);
			assert.strictEqual(state.disposed, true);
			assert.strictEqual(pool.claim('view-ttl-1'), undefined);
		});

		test('evicts parked model if WebContents closes while parked', () => {
			const pool = new BrowserViewModelHotPool(5000);
			const { model, onDidClose, onWillDispose, state } = createMockModel('view-close-1');
			disposables.add(onDidClose);
			disposables.add(onWillDispose);

			pool.park('view-close-1', model);
			assert.strictEqual(pool.has('view-close-1'), true);

			onDidClose.fire();
			assert.strictEqual(pool.has('view-close-1'), false);
			assert.strictEqual(state.disposed, false);
		});

		test('BrowserEditorInput reattaches hot-pooled model on WorkingSet recreate and disposes on force', async () => {
			const instantiationService = workbenchInstantiationService(undefined, disposables);
			const { model, onDidClose, onWillDispose, state } = createMockModel('workingset-tab');
			disposables.add(onDidClose);
			disposables.add(onWillDispose);

			let resolveCalls = 0;
			const input1 = instantiationService.createInstance(BrowserEditorInput, { id: 'workingset-tab' }, async () => {
				resolveCalls++;
				return model;
			});
			input1.model = model;

			// Non-force dispose (WorkingSet mode switch) parks the live model
			input1.dispose();
			assert.strictEqual(state.disposed, false);
			assert.strictEqual(BrowserEditorInput.hotPool.has('workingset-tab'), true);

			// Re-creating BrowserEditorInput with the same id reclaims live model immediately
			const input2 = instantiationService.createInstance(BrowserEditorInput, { id: 'workingset-tab' }, async () => {
				resolveCalls++;
				throw new Error('Should not re-resolve hot-pooled model');
			});
			assert.strictEqual(input2.model, model);
			assert.strictEqual(await input2.resolve(), model);
			assert.strictEqual(resolveCalls, 0);

			// Force dispose destroys the model immediately without parking
			input2.dispose(true);
			assert.strictEqual(state.disposed, true);
			assert.strictEqual(BrowserEditorInput.hotPool.has('workingset-tab'), false);
		});
	});

	suite('Source-Location Parser & URI Resolver', () => {
		test('parses React Fiber _debugSource, Vue __file, Svelte loc, CSS SourceMap, and string loc', () => {
			assert.deepStrictEqual(
				parseSourceLocation({
					framework: 'react',
					fileName: '/Users/dev/app/src/Button.tsx',
					lineNumber: 42,
					columnNumber: 7,
					componentName: 'PrimaryButton',
				}),
				{
					framework: 'react',
					filePath: '/Users/dev/app/src/Button.tsx',
					lineNumber: 42,
					columnNumber: 7,
					componentName: 'PrimaryButton',
				}
			);

			assert.deepStrictEqual(
				parseSourceLocation({
					framework: 'vue',
					fileName: 'src/components/NavBar.vue?t=12345',
					lineNumber: 1,
					componentName: 'NavBar',
				}),
				{
					framework: 'vue',
					filePath: 'src/components/NavBar.vue',
					lineNumber: 1,
					columnNumber: undefined,
					componentName: 'NavBar',
				}
			);

			assert.deepStrictEqual(
				parseSourceLocation({
					framework: 'svelte',
					file: 'src/routes/+page.svelte',
					line: 18,
					char: 4,
				}),
				{
					framework: 'svelte',
					filePath: 'src/routes/+page.svelte',
					lineNumber: 18,
					columnNumber: 4,
					componentName: undefined,
				}
			);

			assert.deepStrictEqual(
				parseSourceLocation({
					framework: 'css-sourcemap',
					sourceURL: 'webpack:///./src/styles/card.css',
					lineNumber: 95,
				}),
				{
					framework: 'css-sourcemap',
					filePath: 'src/styles/card.css',
					lineNumber: 95,
					columnNumber: undefined,
					componentName: undefined,
				}
			);

			assert.deepStrictEqual(
				parseSourceLocation('aexus-ssh://gpu-box/home/dev/web/src/App.tsx:27:3'),
				{
					framework: 'attribute',
					filePath: 'aexus-ssh://gpu-box/home/dev/web/src/App.tsx',
					lineNumber: 27,
					columnNumber: 3,
				}
			);
		});

		test('resolves local and remote aexus-ssh:// workspace URIs accurately', () => {
			const localFolder = { uri: URI.file('/Users/dev/project') };
			const remoteFolder = { uri: URI.parse('aexus-ssh://bupt208/home/ubuntu/project') };

			// Relative path against local workspace
			assert.strictEqual(
				resolveSourceLocationUri('src/App.tsx', [localFolder])?.toString(),
				URI.file('/Users/dev/project/src/App.tsx').toString()
			);

			// Relative path against remote aexus-ssh:// workspace
			assert.strictEqual(
				resolveSourceLocationUri('src/App.tsx', [remoteFolder])?.toString(),
				'aexus-ssh://bupt208/home/ubuntu/project/src/App.tsx'
			);

			// Absolute remote path inside remote aexus-ssh:// workspace preserves scheme + authority
			assert.strictEqual(
				resolveSourceLocationUri('/@fs/home/ubuntu/project/src/Hero.tsx', [remoteFolder])?.toString(),
				'aexus-ssh://bupt208/home/ubuntu/project/src/Hero.tsx'
			);

			// Dev server URL maps pathname onto remote workspace
			assert.strictEqual(
				resolveSourceLocationUri('http://localhost:5173/src/Card.vue?t=999', [remoteFolder])?.toString(),
				'aexus-ssh://bupt208/home/ubuntu/project/src/Card.vue'
			);
		});
	});

	suite('Live Inspect Layout Padding & Diff Bundle', () => {
		test('returns undefined when closed and right: 260 when open', () => {
			assert.strictEqual(computeLiveInspectLayoutPadding(false), undefined);
			assert.deepStrictEqual(computeLiveInspectLayoutPadding(true), {
				padding: { right: LIVE_INSPECT_DRAWER_WIDTH },
			});
			assert.strictEqual(LIVE_INSPECT_DRAWER_WIDTH, 260);
		});

		test('aggregates max right padding cleanly with emulation sash padding', () => {
			const emulationPaddingRight = 16;
			const liveInspectOverride = computeLiveInspectLayoutPadding(true);
			const aggregatedRight = Math.max(emulationPaddingRight, liveInspectOverride?.padding?.right ?? 0);
			assert.strictEqual(aggregatedRight, 260);
		});

		test('formats live CSS diff and chat bundle with source location', () => {
			const deltas = [
				{ property: 'padding', before: '8px', after: '16px' },
				{ property: 'border-radius', before: '4px', after: '12px' },
			];
			assert.strictEqual(
				formatLiveInspectCssDiff(deltas),
				'- padding: 8px;\n+ padding: 16px;\n- border-radius: 4px;\n+ border-radius: 12px;'
			);

			const bundle = formatLiveInspectBundle({
				elementLabel: 'button.cta',
				url: 'http://localhost:5173/',
				sourceLocation: {
					framework: 'react',
					filePath: 'src/components/Cta.tsx',
					lineNumber: 19,
					componentName: 'CtaButton',
				},
				deltas,
			});
			assert.ok(bundle.includes('button.cta'));
			assert.ok(bundle.includes('src/components/Cta.tsx:19'));
			assert.ok(bundle.includes('+ padding: 16px;'));
		});
	});

	suite('Emulation Storage Persistence & Frame Rate Constants', () => {
		test('round-trips emulation lastSettings safely', () => {
			const serialized = serializeEmulationSettings({
				device: { width: 393, height: 852, mobile: true, deviceScaleFactor: 3 },
				scale: 0.75,
			});
			assert.deepStrictEqual(deserializeEmulationSettings(serialized), {
				device: { width: 393, height: 852, mobile: true, deviceScaleFactor: 3 },
				scale: 0.75,
			});
			assert.strictEqual(deserializeEmulationSettings('not-json'), undefined);
		});

		test('defines expected hidden/visible frame rate targets', () => {
			assert.strictEqual(BROWSER_HIDDEN_FRAME_RATE, 4);
			assert.strictEqual(BROWSER_VISIBLE_FRAME_RATE, 60);
		});
	});
});
