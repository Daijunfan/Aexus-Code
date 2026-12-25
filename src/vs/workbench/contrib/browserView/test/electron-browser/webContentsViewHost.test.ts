/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { mainWindow } from '../../../../../base/browser/window.js';
import { VSBuffer } from '../../../../../base/common/buffer.js';
import { Event } from '../../../../../base/common/event.js';
import { upcastPartial } from '../../../../../base/test/common/mock.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { TestInstantiationService } from '../../../../../platform/instantiation/test/common/instantiationServiceMock.js';
import { IKeybindingService } from '../../../../../platform/keybinding/common/keybinding.js';
import { MockKeybindingService } from '../../../../../platform/keybinding/test/common/mockKeybindingService.js';
import { ILogService, NullLogService } from '../../../../../platform/log/common/log.js';
import { IBrowserViewModel } from '../../common/browserView.js';
import { WebContentsViewHost } from '../../electron-browser/webContentsViewHost.js';

suite('WebContentsViewHost', () => {
	const store = ensureNoDisposablesAreLeakedInTestSuite();

	test('hides the page a frame after its container, unless the container itself is hidden', async () => {
		const calls: boolean[] = [];
		let visible = false;
		const model = upcastPartial<IBrowserViewModel>({
			url: 'https://example.test',
			error: undefined,
			screenshot: undefined,
			focused: false,
			get visible() { return visible; },
			onDidChangeVisibility: Event.None,
			onDidKeyCommand: Event.None,
			onDidNavigate: Event.None,
			onDidChangeLoadingState: Event.None,
			onWillDispose: Event.None,
			setVisible: async (value: boolean) => {
				calls.push(value);
				visible = value;
			},
			// The host keeps the last screenshot as its placeholder; a pending capture keeps this test free of timers.
			captureScreenshot: () => new Promise<VSBuffer>(() => { }),
		});
		const instantiationService = store.add(new TestInstantiationService());
		instantiationService.stub(ILogService, new NullLogService());
		instantiationService.stub(IKeybindingService, new MockKeybindingService());
		const host = store.add(instantiationService.createInstance(WebContentsViewHost, mainWindow, () => { }, undefined));

		host.setModel(model);
		host.setVisible(true);
		host.setVisible(false);
		const beforeFrame = [...calls];
		await new Promise(resolve => mainWindow.requestAnimationFrame(resolve));
		const afterFrame = [...calls];
		host.setVisible(true);
		host.setVisible(false, true);

		assert.deepStrictEqual({ beforeFrame, afterFrame, immediate: calls }, {
			beforeFrame: [true],
			afterFrame: [true, false],
			immediate: [true, false, true, false],
		});
	});

	test('hides the page at once when its container is hidden after a deferred hide in the same frame', async () => {
		const calls: boolean[] = [];
		let visible = false;
		const model = upcastPartial<IBrowserViewModel>({
			url: 'https://example.test',
			error: undefined,
			screenshot: undefined,
			focused: false,
			get visible() { return visible; },
			onDidChangeVisibility: Event.None,
			onDidKeyCommand: Event.None,
			onDidNavigate: Event.None,
			onDidChangeLoadingState: Event.None,
			onWillDispose: Event.None,
			setVisible: async (value: boolean) => {
				calls.push(value);
				visible = value;
			},
			captureScreenshot: () => new Promise<VSBuffer>(() => { }),
		});
		const instantiationService = store.add(new TestInstantiationService());
		instantiationService.stub(ILogService, new NullLogService());
		instantiationService.stub(IKeybindingService, new MockKeybindingService());
		const host = store.add(instantiationService.createInstance(WebContentsViewHost, mainWindow, () => { }, undefined));

		host.setModel(model);
		host.setVisible(true);
		// A layout hides the page for the next frame, then its container is hidden in the same frame.
		host.setVisible(false);
		host.setVisible(false, true);
		const beforeFrame = [...calls];
		await new Promise(resolve => mainWindow.requestAnimationFrame(resolve));

		assert.deepStrictEqual({ beforeFrame, visibleAfterFrame: visible }, {
			beforeFrame: [true, false],
			visibleAfterFrame: false,
		});
	});

	test('keeps page visible when ignoreNotificationToasts is true and a notification toast overlaps', () => {
		let visible = false;
		const model = upcastPartial<IBrowserViewModel>({
			url: 'https://example.test',
			error: undefined,
			screenshot: undefined,
			focused: false,
			get visible() { return visible; },
			onDidChangeVisibility: Event.None,
			onDidKeyCommand: Event.None,
			onDidNavigate: Event.None,
			onDidChangeLoadingState: Event.None,
			onWillDispose: Event.None,
			setVisible: async (value: boolean) => { visible = value; },
			captureScreenshot: () => new Promise<VSBuffer>(() => { }),
		});
		const instantiationService = store.add(new TestInstantiationService());
		instantiationService.stub(ILogService, new NullLogService());
		instantiationService.stub(IKeybindingService, new MockKeybindingService());

		const container = mainWindow.document.createElement('div');
		Object.assign(container.style, { position: 'fixed', left: '0px', top: '0px', width: '400px', height: '400px' });
		const toast = mainWindow.document.createElement('div');
		toast.className = 'notification-toast-container';
		Object.assign(toast.style, { position: 'fixed', left: '200px', top: '200px', width: '200px', height: '100px', zIndex: '2000' });
		mainWindow.document.body.append(container, toast);
		store.add({ dispose: () => { container.remove(); toast.remove(); } });

		const host = store.add(instantiationService.createInstance(WebContentsViewHost, mainWindow, () => { }, { ignoreNotificationToasts: true }));
		host.onContainerCreated(container);
		host.setModel(model);
		host.setVisible(true);

		assert.strictEqual(visible, true);
		assert.strictEqual(host.pauseElement.classList.contains('visible'), false);
	});

	test('pauses for passive notification toast but immediately resumes on wheel/pointer interaction and yields again on toast hover', async () => {
		let visible = false;
		const model = upcastPartial<IBrowserViewModel>({
			url: 'https://example.test',
			error: undefined,
			screenshot: undefined,
			focused: false,
			get visible() { return visible; },
			onDidChangeVisibility: Event.None,
			onDidKeyCommand: Event.None,
			onDidNavigate: Event.None,
			onDidChangeLoadingState: Event.None,
			onWillDispose: Event.None,
			setVisible: async (value: boolean) => { visible = value; },
			captureScreenshot: () => new Promise<VSBuffer>(() => { }),
		});
		const instantiationService = store.add(new TestInstantiationService());
		instantiationService.stub(ILogService, new NullLogService());
		instantiationService.stub(IKeybindingService, new MockKeybindingService());

		const container = mainWindow.document.createElement('div');
		Object.assign(container.style, { position: 'fixed', left: '0px', top: '0px', width: '400px', height: '400px' });
		const toast = mainWindow.document.createElement('div');
		toast.className = 'notification-toast-container';
		toast.textContent = 'Sample passive notification';
		Object.assign(toast.style, { position: 'fixed', left: '200px', top: '200px', width: '200px', height: '100px', zIndex: '2000' });
		mainWindow.document.body.append(container, toast);
		store.add({ dispose: () => { container.remove(); toast.remove(); } });

		const host = store.add(instantiationService.createInstance(WebContentsViewHost, mainWindow, () => { }, undefined));
		host.onContainerCreated(container);
		host.setModel(model);
		host.setVisible(true);

		// Initially paused so passive toast is unclipped
		assert.strictEqual(visible, false);
		assert.strictEqual(host.pauseElement.classList.contains('toast-only'), true);

		// Scrolling on the view immediately resumes live WebContentsView
		container.dispatchEvent(new mainWindow.WheelEvent('wheel', { deltaY: 120, bubbles: true }));
		assert.strictEqual(visible, true);
		assert.strictEqual(host.pauseElement.classList.contains('visible'), false);

		// Hovering back onto the toast yields WebContentsView so the toast is unclipped again
		toast.dispatchEvent(new mainWindow.MouseEvent('mouseenter'));
		await new Promise(resolve => mainWindow.requestAnimationFrame(resolve));
		assert.strictEqual(visible, false);
		assert.strictEqual(host.pauseElement.classList.contains('toast-only'), true);
	});
});
