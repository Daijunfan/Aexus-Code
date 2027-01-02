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
import { EXPLORE_STORAGE, IExploreMainService, IExploreViewSync } from '../../../../platform/explore/common/explore.js';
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
import { registerExploreViewHooks } from '../../ade/browser/adeSessionHibernation.js';
import { IBrowserViewModel, IBrowserViewWorkbenchService } from '../../browserView/common/browserView.js';
import { WebContentsViewHost } from '../../browserView/electron-browser/webContentsViewHost.js';

const EXPLORE_IDLE_HIBERNATE_MS = 5 * 60 * 1000;
const TOGGLE_SECRETARY = 'workbench.action.ade.toggleSecretary';
const OPEN_SECRETARY = 'workbench.action.ade.openSecretary';
// Electron reports these in both loadURL rejections and navigation errors.
const EXPLORE_CONNECTION_ERROR = /\bERR_(?:CONNECTION_[A-Z_]+|TIMED_OUT|NETWORK_CHANGED|INTERNET_DISCONNECTED|ADDRESS_UNREACHABLE|NAME_NOT_RESOLVED|EMPTY_RESPONSE)\b/;
const activeExploreViewHosts = new Set<ExploreViewHost>();

export function hasLiveExploreView(): boolean {
	for (const host of activeExploreViewHosts) {
		if (host.hasLiveView()) {
			return true;
		}
	}
	return false;
}

export function hibernateExploreViewsNow(): number {
	let hibernated = 0;
	for (const host of [...activeExploreViewHosts]) {
		if (host.hibernateNow()) {
			hibernated++;
		}
	}
	return hibernated;
}

registerExploreViewHooks({
	hasLiveView: hasLiveExploreView,
	hibernateNow: hibernateExploreViewsNow,
});

export class ExploreViewHost extends Disposable {
	private readonly container = $('.aexus-explore-view.browser-root', { tabindex: -1 });
	private readonly message = $('strong');
	private readonly detail = $('span');
	private readonly retry = $<HTMLButtonElement>('button', { type: 'button' }, localize('retryInsight', "Retry now"));
	private readonly status = $('.aexus-explore-status', {}, $('div', { role: 'status' }, this.message, this.detail), this.retry);
	private readonly host: WebContentsViewHost;
	private readonly coveredViews = this._register(new MutableDisposable());
	private readonly modelDisposables = this._register(new DisposableStore());
	private readonly hibernateTimer = this._register(new RunOnceScheduler(() => this.hibernate(), EXPLORE_IDLE_HIBERNATE_MS));
	private model?: IBrowserViewModel;
	private origin?: string;
	private active = false;
	private ready = false;
	private readonly retryTimer = this._register(new RunOnceScheduler(() => this.connect(), 30_000));
	private loading = false;
	private attempts = 0;
	private secretaryRequest: IExploreViewSync['secretary'];

	constructor(
		private readonly website: IExploreMainService,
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
		activeExploreViewHosts.add(this);
		this._register(toDisposable(() => activeExploreViewHosts.delete(this)));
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
			this.attempts = 0;
			void this.connect();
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
		if (key.repeat && result.kind === ResultKind.KbFound && (result.commandId === TOGGLE_SECRETARY || result.commandId === OPEN_SECRETARY)) {
			return false;
		}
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
			if (!this.ready) {
				void this.connect();
			}
		} else {
			this.retryTimer.cancel();
			this.hibernateTimer.schedule();
		}
		this.updateVisibility();
		if (active) {
			this.container.focus();
		} else {
			this.coveredViews.clear();
		}
	}

	hasLiveView(): boolean {
		return Boolean(this.model);
	}

	hibernateNow(): boolean {
		if (this.active || this.closing) {
			return false;
		}
		const hadLive = Boolean(this.model || this.ready || this.retryTimer.isScheduled());
		this.hibernate();
		return hadLive;
	}

	private hibernate(): void {
		if (this.active || this.closing) {
			return;
		}
		this.retryTimer.cancel();
		this.hibernateTimer.cancel();
		this.attempts = 0;
		this.origin = undefined;
		this.ready = false;
		this.host.setModel(undefined);
		this.modelDisposables.clear();
		this.model = undefined;
		this.status.hidden = false;
		this.retry.disabled = false;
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

	requestSecretary(action: 'open' | 'toggle'): void {
		this.secretaryRequest = action;
		this.sync();
	}

	private sync(): void {
		if (this.model && this.origin) {
			const visible = this.active && this.model.visible;
			const secretary = visible && this.ready ? this.secretaryRequest : undefined;
			if (secretary) {
				this.secretaryRequest = undefined;
			}
			void this.website.syncExploreView(this.model.id, {
				theme: this.theme,
				visible,
				zoomFactor: getZoomFactor(mainWindow),
				...(secretary && { secretary }),
			}).catch(error => this.log.error(error));
		}
	}

	private failed(error: string): void {
		const reconnect = EXPLORE_CONNECTION_ERROR.test(error);
		this.ready = false;
		this.status.hidden = false;
		this.retry.disabled = false;
		this.message.textContent = localize('insightUnavailable', "Can’t reach Insight");
		this.detail.textContent = reconnect ? localize('insightReconnect', "This view will reconnect automatically.") : error;
		this.detail.title = reconnect ? error : '';
		this.updateVisibility();
		// A single failed navigation can report both did-fail-load and did-stop-loading.
		if (!this.active || this.retryTimer.isScheduled()) {
			return;
		}
		if (this.attempts < 5) {
			this.retryTimer.schedule(1000 * ++this.attempts);
		} else if (reconnect) {
			this.retryTimer.schedule();
		}
	}

	private async connect(): Promise<void> {
		if (this.loading || !this.active || this.closing) {
			return;
		}
		this.retryTimer.cancel();
		this.loading = true;
		this.retry.disabled = true;
		if (!this.attempts) {
			this.message.textContent = localize('connectingInsight', "Connecting to Insight…");
			this.detail.textContent = this.detail.title = '';
		}
		try {
			const page = new URL(await this.website.getURL());
			if (this.closing || !this.active) {
				return;
			}
			page.searchParams.set('embed', '1');
			page.searchParams.set('theme', this.theme);
			if (!this.model) {
				const model = await this.browser.createExternalBrowserView('about:blank', undefined, undefined, {
					session: { scope: BrowserViewStorageScope.Workspace, affinity: EXPLORE_STORAGE },
					backgroundThrottling: false,
				});
				if (this.closing || !this.active) {
					model.dispose();
					return;
				}
				this.attach(model);
			}
			const model = this.model!;
			this.origin = page.origin;
			await model.loadURL(page.href);
			if (this.closing || this.model !== model) {
				return;
			}
			this.ready = true;
			this.status.hidden = true;
			this.attempts = 0;
			this.updateVisibility();
		} catch (error) {
			if (!this.closing) {
				this.failed(toErrorMessage(error));
			}
		} finally {
			this.loading = false;
			this.retry.disabled = false;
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
			if (error && !this.loading) {
				this.failed(error.errorDescription);
			} else if (!loading) {
				this.sync();
			}
		}));
	}
}
