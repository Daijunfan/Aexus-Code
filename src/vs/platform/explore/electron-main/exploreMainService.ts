/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { BrowserViewPresentation, BrowserViewStorageScope } from '../../browserView/common/browserView.js';
import type { IBrowserViewMainService } from '../../browserView/electron-main/browserViewMainService.js';
import type { ILogService } from '../../log/common/log.js';
import { EXPLORE_STORAGE, IExploreMainService, IExploreViewSync } from '../common/explore.js';

/** Presentation only. Connectivity, sign-in and session renewal belong to the website. */
export class ExploreMainService implements IExploreMainService {
	constructor(
		private readonly browserViews: IBrowserViewMainService,
		private readonly logService: ILogService,
		private readonly address = process.env.AEXUS_EXPLORE_URL || 'http://127.0.0.1:38800/news',
	) { }

	async getURL(): Promise<string> {
		const url = new URL(this.address);
		const loopback = url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
		if (url.username || url.password || (!loopback && url.protocol !== 'https:')) {
			throw new Error('AEXUS_EXPLORE_URL must be an HTTPS or local URL without credentials.');
		}
		return url.href;
	}

	async syncExploreView(browserViewId: string, state: IExploreViewSync): Promise<void> {
		const origin = new URL(await this.getURL()).origin;
		const browser = this.browserViews.tryGetBrowserView(browserViewId);
		if (!browser || browser.presentation !== BrowserViewPresentation.Unlisted) {
			return;
		}
		const session = browser.session.options;
		if (session.scope !== BrowserViewStorageScope.Ephemeral && !(session.scope === BrowserViewStorageScope.Workspace && session.affinity === EXPLORE_STORAGE)) {
			return;
		}
		const view = browser.getWebContentsView();
		const contents = view.webContents;
		if (contents.isDestroyed() || !contents.getURL().startsWith(origin + '/')) {
			return;
		}
		view.setBackgroundColor(state.theme === 'dark' ? '#08090b' : '#ffffff');
		contents.setZoomFactor(state.zoomFactor);
		const secretary = state.visible && state.secretary
			? `window.dispatchEvent(new CustomEvent('news:toggle-secretary'${state.secretary === 'open' ? ', { detail: true }' : ''}));`
			: '';
		await contents.executeJavaScript(`window.__aexusHostControl?.setTheme?.(${JSON.stringify(state.theme)}); window.__aexusHostControl?.setVisible?.(${!!state.visible});${secretary}`)
			.catch(error => this.logService.debug('[explore] View navigating', error));
	}
}
