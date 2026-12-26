/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import './workView.css';
import { getZoomFactor, onDidChangeZoomLevel } from '../../../../base/browser/browser.js';
import { $, addDisposableListener, DisposableResizeObserver, EventType, getDomNodePagePosition } from '../../../../base/browser/dom.js';
import { StandardKeyboardEvent } from '../../../../base/browser/keyboardEvent.js';
import { hideOverlaysIn } from '../../../../base/browser/overlayLayoutElement.js';
import { mainWindow } from '../../../../base/browser/window.js';
import { toErrorMessage } from '../../../../base/common/errorMessage.js';
import { RunOnceScheduler } from '../../../../base/common/async.js';
import { KeyCode, KeyMod } from '../../../../base/common/keyCodes.js';
import { Disposable, DisposableStore, MutableDisposable, toDisposable } from '../../../../base/common/lifecycle.js';
import { URI } from '../../../../base/common/uri.js';
import { localize } from '../../../../nls.js';
import { PermissionCategory } from '../../../../platform/browserView/common/browserPermissions.js';
import { BrowserViewStorageScope, IBrowserViewKeyDownEvent } from '../../../../platform/browserView/common/browserView.js';
import { IExploreMainService, IExploreStatus } from '../../../../platform/explore/common/explore.js';
import { IInstantiationService } from '../../../../platform/instantiation/common/instantiation.js';
import { IKeybindingService } from '../../../../platform/keybinding/common/keybinding.js';
import { ResultKind } from '../../../../platform/keybinding/common/keybindingResolver.js';
import { ILogService } from '../../../../platform/log/common/log.js';
import { IOpenerService } from '../../../../platform/opener/common/opener.js';
import { isDark } from '../../../../platform/theme/common/theme.js';
import { IThemeService } from '../../../../platform/theme/common/themeService.js';
import { IWorkbenchLayoutService, Parts } from '../../../services/layout/browser/layoutService.js';
import { ILifecycleService } from '../../../services/lifecycle/common/lifecycle.js';
import { workViewGlobalCommands } from '../../../services/workView/common/workView.js';
import { IBrowserViewModel, IBrowserViewWorkbenchService } from '../../browserView/common/browserView.js';
import { WebContentsViewHost } from '../../browserView/electron-browser/webContentsViewHost.js';

const EXPLORE_IDLE_HIBERNATE_MS = 5 * 60 * 1000;

export class ExploreViewHost extends Disposable {
	private readonly container = $('.aexus-explore-view.browser-root', { tabindex: -1 });
	private readonly message = $('span', { role: 'status' });
	private readonly retry = $<HTMLButtonElement>('button', { type: 'button' }, localize('retryExplore', "Retry"));
	private readonly status = $('.aexus-explore-status', {}, this.message, this.retry);
	private readonly host: WebContentsViewHost;
	private readonly coveredViews = this._register(new MutableDisposable());
	private readonly modelDisposables = this._register(new DisposableStore());
	private readonly hibernateTimer = this._register(new RunOnceScheduler(() => this.hibernate(), EXPLORE_IDLE_HIBERNATE_MS));
	private model?: IBrowserViewModel;
	private origin?: string;
	private active = false;
	private ready = false;
	private targetOrigin?: string;
	private loading = false;
	private statusVersion = 0;

	constructor(
		private readonly tunnel: IExploreMainService,
		@IInstantiationService instantiation: IInstantiationService,
		@IBrowserViewWorkbenchService private readonly browser: IBrowserViewWorkbenchService,
		@IWorkbenchLayoutService private readonly layoutService: IWorkbenchLayoutService,
		@IKeybindingService private readonly keybindings: IKeybindingService,
		@IThemeService private readonly themes: IThemeService,
		@IOpenerService private readonly opener: IOpenerService,
		@ILogService private readonly log: ILogService,
		@ILifecycleService private readonly lifecycle: ILifecycleService,
	) {
		super();
		const { mainContainer } = layoutService;
		this.container.style.display = 'none';
		mainContainer.appendChild(this.container);
		this._register(toDisposable(() => {
			this.container.remove();
			mainContainer.classList.remove('aexus-explore-mode-active');
		}));
		this.host = this._register(instantiation.createInstance(WebContentsViewHost, mainWindow, () => this.layout(), {
			ignoreNotificationToasts: true,
			shouldDispatchKeyCommand: event => this.shouldDispatchKeyCommand(event),
		}));
		this.container.append(this.host.screenshotElement, this.host.pauseElement, this.status);
		this.host.onContainerCreated(this.container);
		this._register(addDisposableListener(this.retry, EventType.CLICK, () => {
			this.container.focus();
			void this.connect(true);
		}));
		// Focus can still be on a titlebar tab or the inline retry UI.
		const titlebar = layoutService.getContainer(mainWindow, Parts.TITLEBAR_PART);
		this._register(addDisposableListener(mainContainer, EventType.KEY_DOWN, event => {
			if (this.active && event.target instanceof Node && (this.container.contains(event.target) || titlebar?.contains(event.target)) && !this.shouldDispatchKeyCommand(event)) {
				event.stopPropagation();
			}
		}));
		this._register(layoutService.onDidLayoutMainContainer(() => this.layout()));
		this._register(layoutService.onDidChangePartVisibility(e => {
			if (e.partId === Parts.TITLEBAR_PART) {
				this.layout();
			}
		}));
		if (titlebar) {
			const observer = this._register(new DisposableResizeObserver('ExploreView.titlebar', () => this.layout()));
			this._register(observer.observe(titlebar));
		}
		this._register(onDidChangeZoomLevel(id => {
			if (id === mainWindow.vscodeWindowId) {
				this.layout();
				this.sync();
			}
		}));
		this._register(themes.onDidColorThemeChange(() => this.sync()));
		this._register(tunnel.onDidChangeStatus(status => this.updateStatus(status)));
		void this.connect(false);
	}

	private get closing(): boolean { return this._store.isDisposed || this.lifecycle.willShutdown; }

	private get theme(): 'dark' | 'light' {
		return isDark(this.themes.getColorTheme().type) ? 'dark' : 'light';
	}

	private shouldDispatchKeyCommand(key: IBrowserViewKeyDownEvent): boolean {
		if (!this.active) {
			return false;
		}
		const event = new StandardKeyboardEvent(new KeyboardEvent('keydown', key));
		const result = this.keybindings.softDispatch(event, this.container);
		// With no Build editors open, macOS resolves Cmd+W to closeWindow.
		return !event.equals(KeyMod.CtrlCmd | KeyCode.KeyW) && result.kind === ResultKind.KbFound && !!result.commandId && workViewGlobalCommands.has(result.commandId);
	}

	setVisible(active: boolean): void {
		// Hide native Build surfaces before our own overlay anchor becomes visible.
		if (active) {
			this.coveredViews.value = hideOverlaysIn(this.layoutService.mainContainer);
		}
		this.active = active;
		this.layoutService.mainContainer.classList.toggle('aexus-explore-mode-active', active);
		this.container.style.display = active ? '' : 'none';
		if (active) {
			this.hibernateTimer.cancel();
			if (!this.model && !this.loading) {
				void this.connect(false);
			}
		} else {
			this.hibernateTimer.schedule();
		}
		this.updateVisibility();
		if (active) {
			this.container.focus();
		} else {
			this.coveredViews.clear();
		}
	}

	private hibernate(): void {
		if (this.active || this.closing) {
			return;
		}
		this.hibernateTimer.cancel();
		this.statusVersion++;
		this.origin = undefined;
		this.targetOrigin = undefined;
		this.ready = false;
		this.host.setModel(undefined);
		this.modelDisposables.clear();
		this.model = undefined;
		this.status.hidden = false;
		this.retry.disabled = false;
		void this.tunnel.shutdown().catch(() => undefined);
	}

	private updateVisibility(): void {
		if (this.active) {
			this.layout();
		}
		this.host.setVisible(this.active && this.ready && this.status.hidden === true, true);
		this.sync();
	}

	private layout(): void {
		if (!this.active) {
			return;
		}
		const titlebar = this.layoutService.getContainer(mainWindow, Parts.TITLEBAR_PART);
		const height = this.layoutService.isVisible(Parts.TITLEBAR_PART, mainWindow) ? titlebar?.getBoundingClientRect().height ?? 35 : 0;
		this.container.style.setProperty('--aexus-titlebar-height', height + 'px');
		if (this.model) {
			const rect = getDomNodePagePosition(this.container);
			void this.model.layout({
				windowId: mainWindow.vscodeWindowId, x: rect.left, y: rect.top, width: rect.width, height: rect.height,
				zoomFactor: getZoomFactor(mainWindow), cornerRadius: 0,
			}).catch(error => this.log.error(error));
			this.host.layout();
		}
	}

	private sync(): void {
		if (this.model && this.origin) {
			void this.tunnel.syncExploreView(this.model.id, {
				theme: this.theme,
				visible: this.active && this.model.visible,
				zoomFactor: getZoomFactor(mainWindow),
			}).catch(error => this.log.error(error));
		}
	}

	private async connect(retry: boolean): Promise<void> {
		if (this.retry.disabled || this.closing) {
			return;
		}
		this.updateStatus({ state: 'connecting' });
		const version = this.statusVersion;
		try {
			const status = await (retry ? this.tunnel.reconnect() : this.tunnel.ensureStarted());
			// The same transition can arrive via both the event and the IPC response.
			if (version === this.statusVersion) {
				this.updateStatus(status);
			}
		} catch (error) {
			if (version === this.statusVersion) {
				this.updateStatus({ state: 'error', error: toErrorMessage(error) });
			}
		}
	}

	private updateStatus(status: IExploreStatus): void {
		if (this.closing) {
			return;
		}
		if (status.state !== 'connecting') {
			this.statusVersion++;
		}
		if (status.state === 'ready' && status.url) {
			this.targetOrigin = new URL(status.url).origin;
			void this.showPage();
			return;
		}

		// A tunnel outage hides the page but does not invalidate a successful navigation.
		this.targetOrigin = undefined;
		this.status.hidden = false;
		this.retry.disabled = status.state === 'connecting';
		this.message.textContent = status.state === 'connecting' ? localize('connectingExplore', "Connecting to Explore…")
			: status.state === 'reconnecting' ? localize('reconnectingExplore', "Reconnecting to Explore…")
			: status.error || localize('exploreUnavailable', "Explore is unavailable.");
		this.updateVisibility();
	}

	private async showPage(): Promise<void> {
		if (this.loading) {
			return;
		}
		this.loading = true;
		this.retry.disabled = true;
		try {
			let model = this.model;
			if (!model) {
				model = await this.browser.createExternalBrowserView('about:blank', undefined, undefined, {
					session: { scope: BrowserViewStorageScope.Ephemeral }, backgroundThrottling: false,
				});
				if (this.closing) {
					model.dispose();
					return;
				}
				this.attach(model);
			}

			// Serialize navigation if the tunnel changes ports during an outstanding load.
			while (this.targetOrigin && !this.closing && (!this.ready || this.origin !== this.targetOrigin)) {
				const targetOrigin = this.targetOrigin;
				this.origin = undefined;
				this.ready = false;
				this.updateVisibility();
				const auth = await this.tunnel.authenticateExploreView(model.id);
				if (this.closing || !this.targetOrigin) {
					return;
				}
				if (auth.state !== 'ready') {
					this.updateStatus(auth);
					return;
				}
				if (this.targetOrigin !== targetOrigin) {
					continue;
				}
				this.origin = targetOrigin;
				await model.loadURL(`${this.origin}/?embed=1&theme=${this.theme}`);
				this.ready = !!this.origin;
			}
			if (this.targetOrigin && !this.closing) {
				this.status.hidden = true;
				this.updateVisibility();
			}
		} catch (error) {
			if (this.targetOrigin) {
				this.updateStatus({ state: 'error', error: toErrorMessage(error) });
			}
		} finally {
			this.loading = false;
		}
	}

	private attach(model: IBrowserViewModel): void {
		this.modelDisposables.clear();
		this.model = this.modelDisposables.add(model);
		this.host.setModel(model);
		this.modelDisposables.add(model.onDidRequestOpenExternal(url => {
			const uri = URI.parse(url);
			if (uri.scheme === 'https' || uri.scheme === 'http') {
				void this.opener.open(uri, { openExternal: true });
			}
		}));
		this.modelDisposables.add(model.onDidRequestPermission(({ origin, category, device }) => {
			if (device) {
				void model.selectDevice(device.requestId, null);
				return;
			}
			const allow = origin === this.origin && category === PermissionCategory.Clipboard;
			void model.setPermissions(origin, [{ category, state: allow ? 'allow' : 'deny' }]);
		}));
		this.modelDisposables.add(model.onDidChangeVisibility(() => this.sync()));
		this.modelDisposables.add(model.onDidNavigate(() => this.sync()));
		this.modelDisposables.add(model.onDidChangeLoadingState(({ loading, error }) => {
			if (error) {
				this.origin = undefined;
				this.ready = false;
				this.updateStatus({ state: 'error', error: error.errorDescription });
			} else if (!loading) {
				this.sync();
			}
		}));
	}
}
