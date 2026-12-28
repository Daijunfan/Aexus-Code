/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { $ } from '../../../../../base/browser/dom.js';
import { mainWindow } from '../../../../../base/browser/window.js';
import { Event } from '../../../../../base/common/event.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { BrowserOverlayManager, BrowserOverlayType } from '../../electron-browser/overlayManager.js';

suite('BrowserOverlayManager', () => {

	const store = ensureNoDisposablesAreLeakedInTestSuite();

	let manager: BrowserOverlayManager;
	let elements: HTMLElement[];

	function addElement(className: string, styles: Partial<CSSStyleDeclaration>, parent: HTMLElement = mainWindow.document.body): HTMLElement {
		const el = $(`.${className}`);
		Object.assign(el.style, styles);
		parent.appendChild(el);
		elements.push(el);
		return el;
	}

	setup(() => {
		elements = [];
		manager = store.add(new BrowserOverlayManager(mainWindow));
	});

	teardown(() => {
		for (const el of elements) {
			el.remove();
		}
		elements = [];
	});

	test('detects a modal overlay covering the browser container', () => {
		const browserContainer = addElement('browser-container', {
			position: 'absolute', left: '0px', top: '0px', width: '300px', height: '300px'
		});
		addElement('monaco-modal-editor-block', {
			position: 'fixed', left: '0px', top: '0px', width: '400px', height: '400px', zIndex: '2540'
		});

		const overlays = manager.getOverlappingOverlays(browserContainer);

		assert.deepStrictEqual(overlays.map(o => o.type), [BrowserOverlayType.Dialog]);
	});

	test('does not detect an overlay that does not overlap the browser container', () => {
		const browserContainer = addElement('browser-container', {
			position: 'absolute', left: '0px', top: '0px', width: '100px', height: '100px'
		});
		addElement('monaco-menu-container', {
			position: 'fixed', left: '500px', top: '500px', width: '100px', height: '100px', zIndex: '2575'
		});

		const overlays = manager.getOverlappingOverlays(browserContainer);

		assert.deepStrictEqual(overlays, []);
	});

	test('detects a spotlight overlay covering the browser container', () => {
		const browserContainer = addElement('browser-container', {
			position: 'absolute', left: '0px', top: '0px', width: '300px', height: '300px'
		});
		const spotlight = addElement('spotlight-overlay', {
			position: 'fixed', left: '0px', top: '0px', width: '400px', height: '400px', zIndex: '2540'
		});
		addElement('spotlight-blocker', {
			position: 'fixed', left: '0px', top: '0px', width: '400px', height: '400px'
		}, spotlight);

		const overlays = manager.getOverlappingOverlays(browserContainer);

		assert.deepStrictEqual(overlays.map(o => o.type), [BrowserOverlayType.Unknown]);
	});

	test('detects an overlay beneath detached webview content', () => {
		const browserContainer = addElement('browser-container', {
			position: 'absolute', left: '0px', top: '0px', width: '300px', height: '300px'
		});
		const contextView = addElement('context-view', {
			position: 'fixed', left: '0px', top: '0px', width: '200px', height: '200px'
		});
		addElement('overlay-anchor', {
			position: 'absolute', left: '0px', top: '0px', width: '200px', height: '200px'
		}, contextView);

		const overlayContent = addElement('webview-overlay-content', {
			position: 'fixed', left: '0px', top: '0px', width: '200px', height: '200px', zIndex: '1'
		});
		addElement('webview', {
			width: '100%', height: '100%'
		}, overlayContent);

		const overlays = manager.getOverlappingOverlays(browserContainer);

		assert.deepStrictEqual(overlays.map(o => o.type), [BrowserOverlayType.Unknown]);
	});

	// Regression test for #321088: a context menu (e.g. the "Add Models"
	// dropdown) renders a full-screen `.context-view-block` inside `.context-view`
	// that stacks above an already-open modal. The block isn't a tracked overlay
	// class, but it's a descendant of the tracked `.context-view`, so the browser
	// must still be reported as obscured.
	test('detects obscuring when a context-view block covers the browser on top of a modal', () => {
		const browserContainer = addElement('browser-container', {
			position: 'absolute', left: '0px', top: '0px', width: '300px', height: '300px'
		});

		// Modal sitting on top of (and fully covering) the browser.
		addElement('monaco-modal-editor-block', {
			position: 'fixed', left: '0px', top: '0px', width: '400px', height: '400px', zIndex: '2540'
		});

		// Context menu anchored outside the browser, so its own rect doesn't overlap.
		const contextView = addElement('context-view', {
			position: 'fixed', left: '320px', top: '320px', width: '60px', height: '60px', zIndex: '2575'
		});
		// Full-screen mouse-blocking child, stacked above the modal.
		addElement('context-view-block', {
			position: 'fixed', left: '0px', top: '0px', width: '400px', height: '400px', zIndex: '-1'
		}, contextView);

		const overlays = manager.getOverlappingOverlays(browserContainer);

		// The transparent block is skipped, so the modal beneath it is topmost.
		assert.deepStrictEqual(overlays.map(o => o.type), [BrowserOverlayType.Dialog]);
	});

	// A notification toast fully covered by a modal must be reported as the
	// dialog, not the notification, so callers don't treat a hidden toast as
	// the active obscuring overlay.
	test('reports the dialog, not a notification covered by it', () => {
		const browserContainer = addElement('browser-container', {
			position: 'absolute', left: '0px', top: '0px', width: '300px', height: '300px'
		});
		addElement('notification-toast-container', {
			position: 'fixed', left: '0px', top: '0px', width: '200px', height: '200px', zIndex: '2000'
		});
		addElement('monaco-modal-editor-block', {
			position: 'fixed', left: '0px', top: '0px', width: '400px', height: '400px', zIndex: '2540'
		});

		const overlays = manager.getOverlappingOverlays(browserContainer);

		assert.deepStrictEqual(overlays.map(o => o.type), [BrowserOverlayType.Dialog]);
	});

	test('detects ADE floating popovers (including top-layer popover="manual") and clears on removal', async () => {
		const workbench = addElement('monaco-workbench', {
			position: 'fixed', left: '0px', top: '0px', width: '600px', height: '400px'
		});
		const browserContainer = addElement('browser-container', {
			position: 'absolute', left: '160px', top: '0px', width: '400px', height: '400px'
		}, workbench);

		const adePopoverClasses = [
			'ade-tag-picker-popover',
			'ade-tag-filter-popover',
			'ade-tag-create-popover',
			'ade-page-rename-popover',
		] as const;

		// Keep a persistent listener so the structural MutationObserver stays connected across add/remove cycles.
		store.add(manager.onDidChangeOverlayState(() => { }));

		for (const className of adePopoverClasses) {
			const onAdded = Event.toPromise(manager.onDidChangeOverlayState);
			const popover = $(`.${className}`);
			Object.assign(popover.style, {
				position: 'fixed',
				inset: 'auto',
				margin: '0px',
				left: '120px',
				top: '40px',
				width: '272px',
				height: '220px',
				zIndex: '100000',
			});
			const useManualTopLayer = className !== 'ade-page-rename-popover';
			if (useManualTopLayer) {
				popover.setAttribute('popover', 'manual');
			}
			workbench.appendChild(popover);
			elements.push(popover);
			if (useManualTopLayer) {
				try {
					(popover as HTMLElement & { showPopover?: () => void }).showPopover?.();
				} catch {
					// Ignore if Popover API is unavailable in the test environment.
				}
			}

			await onAdded;
			const detected = manager.getOverlappingOverlays(browserContainer);
			assert.deepStrictEqual(
				detected.map(o => o.type),
				[BrowserOverlayType.Menu],
				`Expected ${className} to be detected as an overlapping Menu overlay`,
			);

			const onRemoved = Event.toPromise(manager.onDidChangeOverlayState);
			if (useManualTopLayer) {
				try {
					(popover as HTMLElement & { hidePopover?: () => void }).hidePopover?.();
				} catch {
					// Ignore if already closed.
				}
			}
			popover.remove();

			await onRemoved;
			assert.deepStrictEqual(
				manager.getOverlappingOverlays(browserContainer),
				[],
				`Expected ${className} overlap to clear immediately after removal`,
			);
		}
	});
});
