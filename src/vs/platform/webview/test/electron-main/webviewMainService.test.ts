/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import type { BrowserWindow, View, WebContents, WebContentsView, WebFrameMain } from 'electron';
import { EventEmitter } from 'events';
import sinon from 'sinon';
import { Event } from '../../../../base/common/event.js';
import { Disposable } from '../../../../base/common/lifecycle.js';
import { upcastPartial } from '../../../../base/test/common/mock.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../base/test/common/utils.js';
import { IInstantiationService } from '../../../instantiation/common/instantiation.js';
import { NullLogService } from '../../../log/common/log.js';
import { ICodeWindow } from '../../../window/electron-main/window.js';
import { IWindowsMainService } from '../../../windows/electron-main/windows.js';
import { WebviewMainService } from '../../electron-main/webviewMainService.js';

suite('WebviewMainService', () => {
	const store = ensureNoDisposablesAreLeakedInTestSuite();

	teardown(() => sinon.restore());

	function createService(contents: WebContents | undefined, windowDestroyed = false, children: WebContents[] = []) {
		const window = contents && upcastPartial<BrowserWindow>({
			isDestroyed: () => windowDestroyed,
			once: sinon.stub().returnsThis(),
			contentView: upcastPartial<View>({ children: children.map(webContents => upcastPartial<WebContentsView>({ webContents })) }),
			get webContents() {
				assert.ok(!windowDestroyed, 'Destroyed windows must not be accessed');
				return contents;
			},
		});
		const codeWindow = window && upcastPartial<ICodeWindow>({ id: 1, win: window });
		const logService = store.add(new NullLogService());
		const trace = sinon.spy(logService, 'trace');
		const warn = sinon.spy(logService, 'warn');
		const service = store.add(new WebviewMainService(
			upcastPartial<IInstantiationService>({ createInstance: sinon.stub().returns(Disposable.None) }),
			upcastPartial<IWindowsMainService>({
				getWindowById: () => codeWindow,
				getWindows: () => codeWindow ? [codeWindow] : [],
				onDidOpenWindow: Event.None,
			}),
			logService,
		));
		return { service, trace, warn };
	}

	function createFrame(overrides: Partial<WebFrameMain> = {}): WebFrameMain {
		return upcastPartial<WebFrameMain>({
			isDestroyed: () => false,
			detached: false,
			name: 'target',
			...overrides,
		});
	}

	function createContents(mainFrame: WebFrameMain | undefined): WebContents {
		return Object.assign(new EventEmitter(), upcastPartial<WebContents>({ isDestroyed: () => false, mainFrame }));
	}

	test('only Build webviews contribute textarea drafts, even with Work open', async () => {
		const textarea = { value: 'unsent' };
		const probe = async (script: string) => script.includes('textarea') && !!textarea.value;
		const workProbe = sinon.spy(probe);
		const buildProbe = sinon.spy(probe);
		const children = ['http://127.0.0.1:54321/?embed=1', 'http://localhost:54321/?embed=1', 'https://example.com/'].map(url => {
			const framesInSubtree: WebFrameMain[] = [];
			const root = createFrame({ url, framesInSubtree, executeJavaScript: workProbe });
			framesInSubtree.push(root, createFrame({ url: 'vscode-webview://nested/index.html', executeJavaScript: workProbe }));
			return createContents(root);
		});
		const framesInSubtree = [createFrame({ url: 'http://localhost:54321/', executeJavaScript: workProbe })];
		const { service } = createService(createContents(createFrame({ framesInSubtree })), false, children);
		assert.strictEqual(await service.hasUnsentDraft({ windowId: 1 }), false);
		framesInSubtree.push(createFrame({ url: 'vscode-webview://build/index.html', executeJavaScript: buildProbe }));
		assert.strictEqual(await service.hasUnsentDraft({ windowId: 1 }), true);
		textarea.value = '';
		assert.strictEqual(await service.hasUnsentDraft({ windowId: 1 }), false);
		assert.strictEqual(workProbe.callCount, 0);
		assert.strictEqual(buildProbe.callCount, 2);
	});

	test('typing in an embedded Explore page never triggers a Build webview draft', async () => {
		const probe = sinon.stub().resolves(true);
		const page = createFrame({ url: 'http://127.0.0.1:54322/?embed=1&theme=dark', executeJavaScript: probe });
		const explore = createContents(createFrame({ url: page.url, framesInSubtree: [page] }));
		const { service } = createService(createContents(createFrame({ framesInSubtree: [] })), false, [explore]);
		explore.emit('before-input-event', {}, { type: 'keyDown' });
		assert.strictEqual(await service.hasUnsentDraft({ windowId: 1 }), false);
		assert.strictEqual(probe.callCount, 0);
	});

	test('only focused Build input activates the recent typing guard', async () => {
		const work = createContents(createFrame({ url: 'http://127.0.0.1:54321/?embed=1' }));
		const focused = sinon.stub().returns(false);
		const build = Object.assign(createContents(createFrame({ framesInSubtree: [] })), { isFocused: focused });
		const { service } = createService(build, false, [work]);
		work.emit('before-input-event', {}, { type: 'keyDown' });
		build.emit('before-input-event', {}, { type: 'keyDown' });
		assert.strictEqual(await service.hasUnsentDraft({ windowId: 1 }), false);
		focused.returns(true);
		build.emit('before-input-event', {}, { type: 'keyDown' });
		assert.strictEqual(await service.hasUnsentDraft({ windowId: 1 }), true);
	});

	async function findAndStop(service: WebviewMainService): Promise<void> {
		await service.findInFrame({ windowId: 1 }, 'target', 'text', {});
		await service.stopFindInFrame({ windowId: 1 }, 'target', {});
	}

	test('ignores requests after the host window has gone away', async () => {
		const { service, trace } = createService(undefined);
		await findAndStop(service);
		assert.strictEqual(trace.callCount, 2);
	});

	test('does not access a destroyed host window', async () => {
		const { service, trace } = createService(createContents(undefined), true);
		await findAndStop(service);
		assert.strictEqual(trace.callCount, 2);
	});

	test('does not access frames of destroyed web contents', async () => {
		const { service, trace } = createService(upcastPartial<WebContents>({
			isDestroyed: () => true,
			on: sinon.stub().returnsThis(),
			get mainFrame(): WebFrameMain { throw new Error('Destroyed web contents must not be accessed'); },
		}));
		await findAndStop(service);
		assert.strictEqual(trace.callCount, 2);
	});

	test('ignores requests without a main frame', async () => {
		const { service, trace } = createService(createContents(undefined));
		await findAndStop(service);
		assert.strictEqual(trace.callCount, 2);
	});

	test('does not enumerate a disposed main frame', async () => {
		const { service, trace } = createService(createContents(upcastPartial<WebFrameMain>({
			isDestroyed: () => true,
			get framesInSubtree(): WebFrameMain[] { throw new Error('Disposed frames must not be accessed'); },
		})));
		await findAndStop(service);
		assert.strictEqual(trace.callCount, 2);
	});

	test('reports an unavailable subtree without throwing or reporting no matches', async () => {
		const { service, warn } = createService(createContents(createFrame({ framesInSubtree: undefined })));
		const found = sinon.spy();
		store.add(service.onFoundInFrame(found));
		await findAndStop(service);
		assert.deepStrictEqual({ warnings: warn.callCount, results: found.callCount }, { warnings: 2, results: 0 });
	});

	test('accepts a later search after the subtree becomes available', async () => {
		const find = sinon.spy();
		const target = Object.assign(createFrame({ on: sinon.stub().returnsThis() }), { findInFrame: find });
		const getFrames = sinon.stub<[], WebFrameMain[] | undefined>();
		const { service, warn } = createService(createContents(upcastPartial<WebFrameMain>({
			isDestroyed: () => false,
			get framesInSubtree() { return getFrames(); },
		})));

		await service.findInFrame({ windowId: 1 }, 'target', 'first', {});
		getFrames.returns([target]);
		await service.findInFrame({ windowId: 1 }, 'target', 'second', {});

		assert.deepStrictEqual({ warnings: warn.callCount, searches: find.args }, {
			warnings: 1,
			searches: [['second', { findNext: undefined, forward: undefined }]],
		});
	});

	test('ignores a target that was removed from a live subtree', async () => {
		const { service, trace } = createService(createContents(createFrame({ framesInSubtree: [] })));
		await findAndStop(service);
		assert.strictEqual(trace.callCount, 2);
	});

	test('skips disposed and detached frames before accessing their names', async () => {
		const unreadableFrame = (destroyed: boolean) => upcastPartial<WebFrameMain>({
			isDestroyed: () => destroyed,
			detached: !destroyed,
			get name(): string { throw new Error('Unavailable frame names must not be accessed'); },
		});
		const find = sinon.spy();
		const stop = sinon.spy();
		const target = Object.assign(createFrame({ on: sinon.stub().returnsThis() }), { findInFrame: find, stopFindInFrame: stop });
		const { service } = createService(createContents(createFrame({
			framesInSubtree: [unreadableFrame(true), unreadableFrame(false), target],
		})));

		await service.findInFrame({ windowId: 1 }, 'target', 'text', { findNext: true, forward: false });
		await service.stopFindInFrame({ windowId: 1 }, 'target', { keepSelection: true });
		await service.stopFindInFrame({ windowId: 1 }, 'target', { keepSelection: false });

		assert.deepStrictEqual({ find: find.args, stop: stop.args }, {
			find: [['text', { findNext: true, forward: false }]],
			stop: [['keepSelection'], ['clearSelection']],
		});
	});

	test('preserves unexpected Electron errors', async () => {
		const error = new Error('Unexpected frame enumeration failure');
		const { service } = createService(createContents(upcastPartial<WebFrameMain>({
			isDestroyed: () => false,
			get framesInSubtree(): WebFrameMain[] { throw error; },
		})));
		await assert.rejects(service.findInFrame({ windowId: 1 }, 'target', 'text', {}), error);
		await assert.rejects(service.stopFindInFrame({ windowId: 1 }, 'target', {}), error);
	});

	test('keeps menu shortcut validation strict', async () => {
		const { service } = createService(undefined);
		await assert.rejects(service.setIgnoreMenuShortcuts({ windowId: 1 }, true), /Invalid windowId: 1/);
	});

	test('still forwards menu shortcut changes to live web contents', async () => {
		const setIgnoreMenuShortcuts = sinon.spy();
		const { service } = createService(Object.assign(createContents(undefined), { setIgnoreMenuShortcuts }));
		await service.setIgnoreMenuShortcuts({ windowId: 1 }, true);
		await service.setIgnoreMenuShortcuts({ windowId: 1 }, false);
		assert.deepStrictEqual(setIgnoreMenuShortcuts.args, [[true], [false]]);
	});
});
