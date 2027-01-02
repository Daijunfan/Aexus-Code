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
import { RunOnceScheduler } from '../../../../base/common/async.js';
import { toErrorMessage } from '../../../../base/common/errorMessage.js';
import { KeyCode, KeyMod } from '../../../../base/common/keyCodes.js';
import { Disposable, DisposableStore, MutableDisposable, toDisposable } from '../../../../base/common/lifecycle.js';
import { URI } from '../../../../base/common/uri.js';
import { localize } from '../../../../nls.js';
import { IWorkMainService } from '../../../../platform/workView/common/workView.js';
import { PermissionCategory } from '../../../../platform/browserView/common/browserPermissions.js';
import { BrowserViewStorageScope, IBrowserViewKeyDownEvent } from '../../../../platform/browserView/common/browserView.js';
import { ICommandService } from '../../../../platform/commands/common/commands.js';
import { IConfigurationService } from '../../../../platform/configuration/common/configuration.js';
import { IInstantiationService } from '../../../../platform/instantiation/common/instantiation.js';
import { IKeybindingService } from '../../../../platform/keybinding/common/keybinding.js';
import { ResultKind } from '../../../../platform/keybinding/common/keybindingResolver.js';
import { ILogService } from '../../../../platform/log/common/log.js';
import { INotificationService, Severity } from '../../../../platform/notification/common/notification.js';
import { IOpenerService } from '../../../../platform/opener/common/opener.js';
import { isDark } from '../../../../platform/theme/common/theme.js';
import { IThemeService } from '../../../../platform/theme/common/themeService.js';
import { AEXUS_DEFAULT_DARK_THEME, AEXUS_DEFAULT_LIGHT_THEME } from '../../../browser/parts/titlebar/aexusThemeToggle.js';
import { IWorkbenchLayoutService, Parts } from '../../../services/layout/browser/layoutService.js';
import { ILifecycleService } from '../../../services/lifecycle/common/lifecycle.js';
import { workViewGlobalCommands } from '../../../services/workView/common/workView.js';
import { AdeActiveSessionsViewPane } from '../../ade/browser/adeActiveSessionsView.js';
import { registerWorkViewHooks } from '../../ade/browser/adeSessionHibernation.js';
import { IBrowserViewModel, IBrowserViewWorkbenchService } from '../../browserView/common/browserView.js';
import { WebContentsViewHost } from '../../browserView/electron-browser/webContentsViewHost.js';

const WORK_IDLE_HIBERNATE_MS = 10 * 60 * 1000;
const TOGGLE_SECRETARY = 'workbench.action.ade.toggleSecretary';
const activeWorkViewHosts = new Set<WorkViewHost>();

export function hasLiveWorkView(): boolean {
	for (const host of activeWorkViewHosts) {
		if (host.hasLiveView()) {
			return true;
		}
	}
	return false;
}

export function hibernateWorkViewsNow(): number {
	let hibernated = 0;
	for (const host of [...activeWorkViewHosts]) {
		if (host.hibernateNow()) {
			hibernated++;
		}
	}
	return hibernated;
}

registerWorkViewHooks({
	hasLiveView: hasLiveWorkView,
	hibernateNow: hibernateWorkViewsNow,
});

// Mount just the secretary body, without registering another Code auxiliary bar view.
class WorkSecretary extends AdeActiveSessionsViewPane {
	private opening?: ReturnType<AdeActiveSessionsViewPane['openSecretary']>;

	mount(parent: HTMLElement): void {
		this.element.classList.add('aexus-work-secretary');
		this.element.tabIndex = -1;
		this.element.setAttribute('role', 'complementary');
		this.element.setAttribute('aria-label', this.title);
		parent.appendChild(this.element);
		this._register(toDisposable(() => this.element.remove()));
		this.renderBody(this.element);
	}

	override setVisible(visible: boolean): void {
		this.element.hidden = !visible;
		super.setVisible(visible);
	}

	layoutSecretary(top: number): number {
		this.element.style.top = top + 'px';
		this.layoutBody(this.element.clientHeight, this.element.clientWidth);
		return this.element.getBoundingClientRect().width;
	}

	async focusSecretary(): Promise<void> {
		this.element.focus();
		const inFlight = this.pendingSecretaryOpenPromise ?? this.opening;
		if ((!this.currentSession || !this.hasLiveSecretaryModel) && !inFlight) {
			const resume = this.pendingResumeResource?.toString();
			this.opening = this.openSecretary(undefined, false, resume, false).finally(() => { this.opening = undefined; });
		}
		const pending = this.pendingSecretaryOpenPromise ?? this.opening;
		if (pending) { await pending; }
		// If the awaited open was cancelled mid-flight (e.g. rapid hide/reopen) and we are visible again,
		// immediately trigger a fresh resume so Secretary is never left blank.
		if ((!this.currentSession || !this.hasLiveSecretaryModel) && this.isVisible() && !this.pendingSecretaryOpenPromise && !this.opening) {
			const resume = this.pendingResumeResource?.toString();
			this.opening = this.openSecretary(undefined, false, resume, false).finally(() => { this.opening = undefined; });
			await this.opening;
		}
		// A load can finish after the user closed the sidebar or returned to the website.
		if (this.currentSession && this.hasLiveSecretaryModel && this.isVisible() && mainWindow.document.activeElement === this.element) {
			await this.askSecretaryAbout();
		}
	}
}

export class WorkViewHost extends Disposable {
	private readonly container = $('.aexus-work-view.browser-root', { tabindex: -1 });
	private readonly message = $('span', { role: 'status' });
	private readonly retry = $<HTMLButtonElement>('button', { type: 'button' }, localize('retryWork', "Retry"));
	private readonly status = $('.aexus-work-status', {}, this.message, this.retry);
	private readonly host: WebContentsViewHost;
	private readonly coveredViews = this._register(new MutableDisposable());
	private readonly downloadError = this._register(new MutableDisposable());
	private readonly modelDisposables = this._register(new DisposableStore());
	private readonly hibernateTimer = this._register(new RunOnceScheduler(() => this.hibernate(), WORK_IDLE_HIBERNATE_MS));
	private model?: IBrowserViewModel;
	private secretary?: WorkSecretary;
	private secretaryOpen = false;
	private origin?: string;
	private active = false;
	private ready = false;
	private starting?: Promise<void>;
	private generation = 0;

	constructor(
		private readonly website: IWorkMainService,
		@IInstantiationService private readonly instantiation: IInstantiationService,
		@ICommandService private readonly commands: ICommandService,
		@IBrowserViewWorkbenchService private readonly browser: IBrowserViewWorkbenchService,
		@IWorkbenchLayoutService private readonly layoutService: IWorkbenchLayoutService,
		@IKeybindingService private readonly keybindings: IKeybindingService,
		@IThemeService private readonly themes: IThemeService,
		@IConfigurationService private readonly configuration: IConfigurationService,
		@IOpenerService private readonly opener: IOpenerService,
		@ILogService private readonly log: ILogService,
		@ILifecycleService private readonly lifecycle: ILifecycleService,
		@INotificationService notifications: INotificationService,
	) {
		super();
		activeWorkViewHosts.add(this);
		this._register(toDisposable(() => activeWorkViewHosts.delete(this)));
		const { mainContainer } = layoutService;
		this.container.style.display = 'none';
		mainContainer.appendChild(this.container);
		this._register(toDisposable(() => {
			this.container.remove();
			mainContainer.classList.remove('aexus-work-mode-active');
		}));
		this.host = this._register(instantiation.createInstance(WebContentsViewHost, mainWindow, () => this.layout(), {
			ignoreNotificationToasts: true,
			shouldDispatchKeyCommand: event => this.shouldDispatchKeyCommand(event),
		}));
		this.container.append(this.host.screenshotElement, this.host.pauseElement, this.status);
		this.host.onContainerCreated(this.container);
		this._register(addDisposableListener(this.retry, EventType.CLICK, () => {
			this.container.focus();
			void this.start();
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
			const observer = this._register(new DisposableResizeObserver('WorkView.titlebar', () => this.layout()));
			this._register(observer.observe(titlebar));
		}
		this._register(onDidChangeZoomLevel(id => {
			if (id === mainWindow.vscodeWindowId) {
				this.layout();
				this.sync();
			}
		}));
		this._register(themes.onDidColorThemeChange(() => this.sync()));
		this._register(website.onDidRequestTheme(theme => {
			if (this.theme !== theme) {
				void this.configuration.updateValue('workbench.colorTheme', theme === 'dark' ? AEXUS_DEFAULT_DARK_THEME : AEXUS_DEFAULT_LIGHT_THEME);
			}
		}));
		this._register(website.onDidDownload(({ filename, state }) => {
			// A notification toast pauses the embedded view, so keep successful downloads silent.
			if (state === 'failed' && this.active && !this.closing) {
				const notification = notifications.notify({ severity: Severity.Error, message: localize('workDownloadFailed', "Failed to download {0}", filename) });
				this.downloadError.value = toDisposable(() => notification.close());
			}
		}));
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
		if (key.repeat && result.kind === ResultKind.KbFound && result.commandId === TOGGLE_SECRETARY) {
			return false;
		}
		// With no Build editors open, macOS resolves Cmd+W to closeWindow.
		return !event.equals(KeyMod.CtrlCmd | KeyCode.KeyW) && result.kind === ResultKind.KbFound && !!result.commandId && workViewGlobalCommands.has(result.commandId);
	}

	get secretaryVisible(): boolean { return this.secretaryOpen; }

	setSecretaryVisible(visible: boolean): void {
		if (!this.active) { return; }
		if (visible && !this.secretary) {
			this.secretary = this._register(this.instantiation.createInstance(WorkSecretary, {
				id: 'aexus.work.secretary', title: localize('workSecretary', "Secretary"),
				sidebar: { view: 'nexus', close: () => this.commands.executeCommand(TOGGLE_SECRETARY) },
			}));
			this.secretary.mount(this.layoutService.mainContainer);
		}
		this.secretaryOpen = visible;
		this.secretary?.setVisible(visible);
		this.layout();
		if (visible) {
			void this.secretary?.focusSecretary();
		} else {
			this.container.focus();
		}
	}

	setVisible(active: boolean): void {
		// Hide native Build surfaces before our own overlay anchor becomes visible.
		if (active && !this.active) {
			this.coveredViews.value = hideOverlaysIn(this.layoutService.mainContainer);
		}
		this.active = active;
		this.layoutService.mainContainer.classList.toggle('aexus-work-mode-active', active);
		this.container.style.display = active ? '' : 'none';
		this.secretary?.setVisible(active && this.secretaryOpen);
		if (active) {
			this.hibernateTimer.cancel();
			if (!this.ready && !this.starting) {
				void this.start();
			}
		} else {
			this.hibernateTimer.schedule();
		}
		this.updateVisibility();
		if (active) {
			this.container.focus();
		} else {
			this.coveredViews.clear();
			this.downloadError.clear();
			this.layoutService.focusPart(Parts.EDITOR_PART, mainWindow);
		}
	}

	hasLiveView(): boolean {
		return Boolean(this.model);
	}

	hibernateNow(): boolean {
		if (this.active || this.closing) {
			return false;
		}
		const hadLive = Boolean(this.model || this.starting || this.ready);
		this.hibernate();
		return hadLive;
	}

	private hibernate(): void {
		if (this.active || this.closing) {
			return;
		}
		this.hibernateTimer.cancel();
		this.generation++;
		this.starting = undefined;
		this.ready = false;
		this.origin = undefined;
		this.host.setModel(undefined);
		this.modelDisposables.clear();
		this.model = undefined;
		const releasableSecretary = this.secretary as (WorkSecretary & { releaseIdleChatModel?(): void }) | undefined;
		releasableSecretary?.releaseIdleChatModel?.();
		this.status.hidden = false;
		this.retry.hidden = true;
	}

	private updateVisibility(): void {
		const visible = this.active;
		if (visible) {
			this.layout();
		}
		this.host.setVisible(visible && this.ready, true);
		this.sync();
	}

	private layout(): void {
		if (!this.active) {
			return;
		}
		const titlebar = this.layoutService.getContainer(mainWindow, Parts.TITLEBAR_PART);
		const height = this.layoutService.isVisible(Parts.TITLEBAR_PART, mainWindow) ? titlebar?.getBoundingClientRect().height ?? 35 : 0;
		this.container.style.setProperty('--aexus-titlebar-height', height + 'px');
		// The native WebContentsView must stop at the sidebar edge, including while resizing.
		const right = this.secretary?.isVisible() ? this.secretary.layoutSecretary(height) : 0;
		this.container.style.right = right + 'px';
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
			void this.website.syncWorkView(this.model.id, {
				theme: this.theme,
				visible: this.active && this.model.visible,
				zoomFactor: getZoomFactor(mainWindow),
			}).catch(error => this.log.error(error));
		}
	}

	private start(): Promise<void> {
		if (this.closing) { return Promise.resolve(); }
		if (this.starting) { return this.starting; }
		const startPromise = this.startWork(this.generation).finally(() => {
			if (this.starting === startPromise) {
				this.starting = undefined;
				this.retry.disabled = false;
			}
		});
		this.starting = startPromise;
		return startPromise;
	}

	private async startWork(generation: number): Promise<void> {
		const current = () => !this.closing && generation === this.generation;
		this.retry.disabled = true;
		this.retry.hidden = true;
		this.message.textContent = localize('startingWork', "Starting Nexus…");
		try {
			await this.website.getWorkURL();
			if (!current()) { return; }
			let model = this.model;
			if (!model) {
				model = await this.browser.createExternalBrowserView('about:blank', undefined, undefined, {
					session: { scope: BrowserViewStorageScope.Ephemeral }, backgroundThrottling: false,
				});
				if (!current()) {
					model.dispose();
					return;
				}
				this.attach(model);
			}
			const origin = await this.website.attachWorkView(model.id);
			if (!current()) { return; }
			this.origin = origin;
			this.layout();
			await model.loadURL(`${this.origin}/?embed=1&theme=${this.theme}`);
			if (!current()) { return; }
			this.ready = true;
			this.status.hidden = true;
			this.updateVisibility();
		} catch (error) {
			if (current()) {
				this.showFailure(toErrorMessage(error));
			}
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
			const allow = origin === this.origin && (category === PermissionCategory.Clipboard || category === PermissionCategory.Microphone);
			void model.setPermissions(origin, [{ category, state: allow ? 'allow' : 'deny' }]);
		}));
		this.modelDisposables.add(model.onDidChangeVisibility(() => this.sync()));
		this.modelDisposables.add(model.onDidNavigate(() => this.sync()));
		this.modelDisposables.add(model.onDidChangeLoadingState(({ loading, error }) => {
			if (error) {
				this.showFailure(error.errorDescription);
			} else if (!loading) {
				this.sync();
			}
		}));
	}

	private showFailure(error: string): void {
		if (this.closing) { return; }
		// A navigation failure supersedes any outstanding startup result.
		this.generation++;
		this.ready = false;
		this.host.setVisible(false, true);
		this.status.hidden = false;
		this.message.textContent = error || localize('workUnavailable', "Nexus is unavailable.");
		this.retry.hidden = false;
	}
}
