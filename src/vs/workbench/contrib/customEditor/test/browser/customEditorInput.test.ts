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

	test('switching working sets preserves distinct live Codex panels with the same new-chat URI', () => {
		const inst = workbenchInstantiationService(undefined, store);
		inst.stub(ICustomEditorService, {});
		inst.stub(IWebviewWorkbenchService, {});
		inst.stub(IWebviewService, {});
		const codec = inst.createInstance(CustomEditorInputSerializer);
		const open = () => store.add(inst.createInstance(CustomEditorInput, {
			resource: URI.parse('openai-codex://route/extension/panel/new'), viewType: 'chatgpt.conversationEditor',
			webviewTitle: 'Codex', preferredName: 'Codex', iconPath: undefined,
		}, new class extends mock<IOverlayWebview>() { override dispose() { } }, {}));
		const panels = [open(), open()];
		const saved = panels.map(panel => codec.serialize(panel)!);
		const leases = panels.map(panel => store.add(panel.retainForModeSwitch()));
		for (const panel of panels) { panel.dispose(); }
		for (const i of [1, 0]) {
			assert.strictEqual(codec.deserialize(inst, saved[i]), panels[i]);
			assert.ok(!panels[i].isDisposed());
			leases[i].dispose();
			assert.ok(panels[i].isDisposed());
			assert.strictEqual(CustomEditorInput.retainedPanel(panels[i].panelId!), undefined);
		}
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
