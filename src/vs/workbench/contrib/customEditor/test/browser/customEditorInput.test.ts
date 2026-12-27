/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { URI } from '../../../../../base/common/uri.js';
import { mock } from '../../../../../base/test/common/mock.js';
import { workbenchInstantiationService } from '../../../../test/browser/workbenchTestServices.js';
import { IOverlayWebview, IWebviewService } from '../../../webview/browser/webview.js';
import { IWebviewWorkbenchService } from '../../../webviewPanel/browser/webviewWorkbenchService.js';
import { ICustomEditorService } from '../../common/customEditor.js';
import { CustomEditorInputSerializer } from '../../browser/customEditorInputFactory.js';
import { CustomEditorInput, getCustomEditorWindowMoveVeto } from '../../browser/customEditorInput.js';

suite('CustomEditorInput', () => {

	const store = ensureNoDisposablesAreLeakedInTestSuite();

	test('switching working sets preserves distinct live Codex panels, reclaims via takeRetainedPanel so close disposes webview, and disposes unreclaimed panels on lease end', () => {
		const inst = workbenchInstantiationService(undefined, store);
		inst.stub(ICustomEditorService, {});
		inst.stub(IWebviewWorkbenchService, {});
		inst.stub(IWebviewService, {});
		const codec = inst.createInstance(CustomEditorInputSerializer);
		let webviewDisposes = 0;
		const open = () => store.add(inst.createInstance(CustomEditorInput, {
			resource: URI.parse('openai-codex://route/extension/panel/new'), viewType: 'chatgpt.conversationEditor',
			webviewTitle: 'Codex', preferredName: 'Codex', iconPath: undefined,
		}, new class extends mock<IOverlayWebview>() {
			override dispose() { webviewDisposes++; }
		}, {}));
		const panels = [open(), open()];
		const saved = panels.map(panel => codec.serialize(panel)!);
		const leases = panels.map(panel => store.add(panel.retainForModeSwitch()));
		for (const panel of panels) { panel.dispose(); }
		assert.strictEqual(webviewDisposes, 0, 'Retained panels must stay alive while working set closes');

		for (const i of [1, 0]) {
			assert.strictEqual(codec.deserialize(inst, saved[i]), panels[i]);
			assert.ok(!panels[i].isDisposed());
			assert.strictEqual(CustomEditorInput.retainedPanel(panels[i].panelId!), undefined, 'takeRetainedPanel must clear inactivePanels immediately on reclaim');
			// Disposing the old mode-switch lease must be a safe no-op for a reclaimed active panel.
			leases[i].dispose();
			assert.ok(!panels[i].isDisposed(), 'Old lease disposal must NOT dispose reclaimed live panel');
			// Clicking × on the reclaimed panel must now actually dispose it and its webview (zero zombie).
			panels[i].dispose();
			assert.ok(panels[i].isDisposed(), 'Closing a reclaimed Codex panel must dispose it');
		}
		assert.strictEqual(webviewDisposes, 2, 'Both reclaimed panels must dispose their underlying webviews on close');

		// An unreclaimed retained panel must still be disposed cleanly when its mode-switch lease ends.
		const unreclaimed = open();
		const unreclaimedLease = store.add(unreclaimed.retainForModeSwitch());
		unreclaimed.dispose();
		assert.ok(!unreclaimed.isDisposed());
		unreclaimedLease.dispose();
		assert.ok(unreclaimed.isDisposed());
		assert.strictEqual(CustomEditorInput.retainedPanel(unreclaimed.panelId!), undefined);
		assert.strictEqual(webviewDisposes, 3);
	});

	test('only a modified editor whose model cannot hot exit is kept in its window, exactly as canHotExit === false', () => {
		const veto = (modified: boolean, canHotExit: boolean | undefined, sameWindow: boolean) => typeof getCustomEditorWindowMoveVeto({ modified, canHotExit, isSameWindow: () => sameWindow, getName: () => 'image.png' });

		assert.deepStrictEqual({
			modifiedCannotHotExitToOtherWindow: veto(true, false, false),
			modifiedCannotHotExitInItsWindow: veto(true, false, true),
			modifiedCanHotExit: veto(true, true, false),
			modifiedHotExitUnknown: veto(true, undefined, false),
			unmodified: veto(false, false, false),
		}, {
			modifiedCannotHotExitToOtherWindow: 'string',
			modifiedCannotHotExitInItsWindow: 'boolean',
			modifiedCanHotExit: 'boolean',
			modifiedHotExitUnknown: 'boolean',
			unmodified: 'boolean',
		});
	});
});
