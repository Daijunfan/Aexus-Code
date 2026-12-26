/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import sinon from 'sinon';
import { upcastPartial } from '../../../../base/test/common/mock.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../base/test/common/utils.js';
import { BrowserViewPresentation, BrowserViewStorageScope } from '../../../browserView/common/browserView.js';
import type { BrowserView } from '../../../browserView/electron-main/browserView.js';
import type { IBrowserViewMainService } from '../../../browserView/electron-main/browserViewMainService.js';
import { NullLogService } from '../../../log/common/log.js';
import { EXPLORE_STORAGE } from '../../common/explore.js';
import { ExploreMainService } from '../../electron-main/exploreMainService.js';

suite('ExploreMainService', () => {
	const store = ensureNoDisposablesAreLeakedInTestSuite();
	const website = 'http://127.0.0.1:38800/news';
	function service(address: string, view?: BrowserView) {
		return new ExploreMainService(
			upcastPartial<IBrowserViewMainService>({ tryGetBrowserView: id => id === 'explore' ? view : undefined }),
			store.add(new NullLogService()), address
		);
	}

	test('supports independent websites, preserving the supplied route', async () => {
		for (const url of [website, 'http://[::1]:8888/', 'https://social.example/news?platform=x']) {
			assert.strictEqual(await service(url).getURL(), url);
		}
	});

	test('rejects credentials, executable URLs and non-local plaintext origins', async () => {
		for (const url of ['javascript:1', 'file:///etc', 'https://name:secret@example.test/', 'http://127.0.0.1.example.org/']) {
			await assert.rejects(service(url).getURL());
		}
	});

	test('only syncs presentation to the embedded website in its own partition', async () => {
		let url = website;
		const setBackgroundColor = sinon.spy();
		const setZoomFactor = sinon.spy();
		const executeJavaScript = sinon.stub().resolves();
		const session = { options: { scope: BrowserViewStorageScope.Workspace, affinity: EXPLORE_STORAGE } };
		const view = {
			presentation: BrowserViewPresentation.Unlisted,
			session,
			getWebContentsView: () => ({
				setBackgroundColor,
				webContents: { isDestroyed: () => false, getURL: () => url, setZoomFactor, executeJavaScript }
			})
		} as unknown as BrowserView;
		const host = service(website, view);
		const state = { theme: 'dark', visible: true, zoomFactor: 1.25 } as const;
		await host.syncExploreView('missing', state);
		await host.syncExploreView('explore', state);
		url = 'http://127.0.0.1:38801/news';
		await host.syncExploreView('explore', state);
		url = website;
		session.options.affinity = 'other';
		await host.syncExploreView('explore', state);
		assert.deepStrictEqual(setBackgroundColor.args, [['#08090b']]);
		assert.deepStrictEqual(setZoomFactor.args, [[1.25]]);
		assert.strictEqual(executeJavaScript.callCount, 1);
		assert.match(executeJavaScript.firstCall.args[0], /setTheme.*"dark".*setVisible.*true/);
	});
});
