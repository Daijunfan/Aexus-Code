/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { getZoomFactor, onDidChangeZoomLevel } from '../../../../base/browser/browser.js';
import { $, append, Dimension, getWindow } from '../../../../base/browser/dom.js';
import { CancellationToken } from '../../../../base/common/cancellation.js';
import { Codicon } from '../../../../base/common/codicons.js';
import { Disposable, DisposableStore, IReference, ReferenceCollection, toDisposable } from '../../../../base/common/lifecycle.js';
import { URI } from '../../../../base/common/uri.js';
import { generateUuid } from '../../../../base/common/uuid.js';
import { ILanguageService } from '../../../../editor/common/languages/language.js';
import { IModelService } from '../../../../editor/common/services/model.js';
import { ITextModelService } from '../../../../editor/common/services/resolverService.js';
import { localize, localize2 } from '../../../../nls.js';
import { Action2, MenuId, registerAction2 } from '../../../../platform/actions/common/actions.js';
import { BrowserViewStorageScope } from '../../../../platform/browserView/common/browserView.js';
import { CommandsRegistry, ICommandService } from '../../../../platform/commands/common/commands.js';
import { IEditorOptions } from '../../../../platform/editor/common/editor.js';
import { SyncDescriptor } from '../../../../platform/instantiation/common/descriptors.js';
import { IInstantiationService, ServicesAccessor } from '../../../../platform/instantiation/common/instantiation.js';
import { INotificationService } from '../../../../platform/notification/common/notification.js';
import { Registry } from '../../../../platform/registry/common/platform.js';
import { IStorageService } from '../../../../platform/storage/common/storage.js';
import { ITelemetryService } from '../../../../platform/telemetry/common/telemetry.js';
import { IThemeService } from '../../../../platform/theme/common/themeService.js';
import { EditorPaneDescriptor, IEditorPaneRegistry } from '../../../browser/editor.js';
import { EditorPane } from '../../../browser/parts/editor/editorPane.js';
import { ActiveEditorContext } from '../../../common/contextkeys.js';
import { EditorExtensions, IEditorFactoryRegistry, IEditorOpenContext, IEditorSerializer } from '../../../common/editor.js';
import { EditorInput } from '../../../common/editor/editorInput.js';
import { IEditorGroup, IEditorGroupsService } from '../../../services/editor/common/editorGroupsService.js';
import { IEditorService } from '../../../services/editor/common/editorService.js';
import { IBrowserViewModel, IBrowserViewWorkbenchService } from '../../browserView/common/browserView.js';
import { focusWebContentsViewContainer, WebContentsViewHost } from '../../browserView/electron-browser/webContentsViewHost.js';
import { markExplicitBuiltInChatFallback } from '../browser/adeNativeEditor.js';
import { IAdeSessionsService, isGroupOnCurrentPage } from '../browser/adeSessionsService.js';

const WARM_REMOTE_VIEW_TTL_MS = 30 * 60 * 1000;
const MAX_WARM_REMOTE_VIEWS = 12;
const LIVENESS_CHECK_MIN_INTERVAL_MS = 30 * 1000;
const MAX_CONSECUTIVE_LIVENESS_FAILURES = 2;

// Mode switches recreate editor inputs. Share the live page and SSH lease
// between references to the same tab, including its inactive working set.
class RemoteAgentView extends Disposable {
	readonly created = Date.now();
	private handle = generateUuid();
	private model?: Promise<IBrowserViewModel>;
	private resolvedModel?: IBrowserViewModel;
	private connected = false;
	private lastAliveCheckAt = 0;
	private consecutiveLivenessFailures = 0;
	private aliveCheckInFlight?: Promise<boolean>;
	private modelStore = this._register(new DisposableStore());
	private activeOwner?: { releaseSharedModel(): void };
	private onDidInvalidateCallbacks = new Set<() => void>();

	constructor(
		private readonly request: URI,
		@IBrowserViewWorkbenchService private readonly browser: IBrowserViewWorkbenchService,
		@ICommandService private readonly commands: ICommandService,
	) { super(); }

	onDidInvalidate(callback: () => void) {
		this.onDidInvalidateCallbacks.add(callback);
		return toDisposable(() => this.onDidInvalidateCallbacks.delete(callback));
	}

	private fireDidInvalidate(): void {
		for (const cb of [...this.onDidInvalidateCallbacks]) {
			cb();
		}
	}

	claimOwner(owner: { releaseSharedModel(): void }): void {
		if (this.activeOwner && this.activeOwner !== owner) {
			this.activeOwner.releaseSharedModel();
		}
		this.activeOwner = owner;
	}

	releaseOwner(owner: { releaseSharedModel(): void }): boolean {
		if (this.activeOwner && this.activeOwner !== owner) {
			return false;
		}
		this.activeOwner = undefined;
		return true;
	}

	getConnectedModel(): IBrowserViewModel | undefined {
		if (!this.connected || !this.resolvedModel || this.resolvedModel.error) {
			return undefined;
		}
		return this.resolvedModel;
	}

	async verifyAlive(force = false): Promise<boolean> {
		if (!this.connected || !this.resolvedModel || this.resolvedModel.error) {
			return false;
		}
		const now = Date.now();
		if (!force && now - this.lastAliveCheckAt < LIVENESS_CHECK_MIN_INTERVAL_MS) {
			return true;
		}
		if (this.aliveCheckInFlight) {
			return this.aliveCheckInFlight;
		}
		const handle = this.handle;
		const check = this.commands.executeCommand<boolean>('_aexus.isRemoteViewAlive', handle)
			.then(alive => {
				const ok = alive !== false;
				if (this.handle === handle) {
					if (ok) {
						this.consecutiveLivenessFailures = 0;
						this.lastAliveCheckAt = Date.now();
					} else {
						this.consecutiveLivenessFailures++;
						if (force || this.consecutiveLivenessFailures >= MAX_CONSECUTIVE_LIVENESS_FAILURES) {
							this.resetConnection();
							return false;
						}
						// Transient probe timeout on a busy remote host: keep the live view attached
						// and allow the next check sooner instead of cold-rebooting the whole tab.
						this.lastAliveCheckAt = Date.now() - Math.floor(LIVENESS_CHECK_MIN_INTERVAL_MS / 2);
						return true;
					}
				}
				return ok;
			})
			.catch(() => true)
			.finally(() => {
				if (this.aliveCheckInFlight === check) {
					this.aliveCheckInFlight = undefined;
				}
			});
		this.aliveCheckInFlight = check;
		return check;
	}

	private resetConnection(): void {
		this.activeOwner?.releaseSharedModel();
		this.connected = false;
		this.resolvedModel = undefined;
		this.lastAliveCheckAt = 0;
		this.consecutiveLivenessFailures = 0;
		this.aliveCheckInFlight = undefined;
		this.model = undefined;
		this.modelStore.clear();
		this.handle = generateUuid();
		this.fireDidInvalidate();
	}

	reload(): Promise<IBrowserViewModel> {
		this.resetConnection();
		return this.getModel();
	}

	async getModel(): Promise<IBrowserViewModel> {
		if (this.model) {
			if (!this.connected) {
				return this.model;
			}
			const alive = await this.verifyAlive();
			if (!alive) {
				this.resetConnection();
			} else {
				try {
					const existing = await this.model;
					if (!existing.error) {
						return existing;
					}
					this.resetConnection();
				} catch {
					this.resetConnection();
				}
			}
		}
		return this.model ??= this.connect().then(model => {
			this.connected = true;
			this.resolvedModel = model;
			this.lastAliveCheckAt = Date.now();
			this.modelStore.add(model.onWillDispose(() => {
				if (this.model) {
					this.connected = false;
					this.resolvedModel = undefined;
					this.lastAliveCheckAt = 0;
					this.model = undefined;
					this.fireDidInvalidate();
				}
			}));
			return model;
		}).catch(error => { this.resetConnection(); throw error; });
	}

	private async connect(): Promise<IBrowserViewModel> {
		const handle = this.handle;
		const hostAlias = this.request.authority.slice('aexus+'.length);
		let endpoint: string | undefined;
		try {
			endpoint = await this.commands.executeCommand<string>('_aexus.acquireRemoteView', hostAlias, handle);
		} catch (error) {
			clearRemoteHostPrewarm(hostAlias);
			throw error;
		}
		if (handle !== this.handle || this._store.isDisposed) {
			void this.commands.executeCommand('_aexus.releaseRemoteView', handle);
			throw new Error('Stale remote connection');
		}
		this.modelStore.add(toDisposable(() => { void this.commands.executeCommand('_aexus.releaseRemoteView', handle); }));
		if (!endpoint) {
			clearRemoteHostPrewarm(hostAlias);
			throw new Error(localize('noRemote', "Remote workspace unavailable."));
		}
		const url = new URL(endpoint);
		url.searchParams.set('folder', this.request.path);
		url.searchParams.set('aexusSession', this.request.query);
		if (this.request.fragment) { url.searchParams.set('conversation', this.request.fragment); }
		if (this._store.isDisposed || handle !== this.handle) { throw new Error('Closed remote session'); }
		const created = await this.browser.createExternalBrowserView(url.href, undefined, undefined, {
			session: { scope: BrowserViewStorageScope.Workspace, affinity: 'aexus-remote-agent' },
			backgroundThrottling: false,
		});
		if (handle !== this.handle || this._store.isDisposed) {
			created.dispose();
			throw new Error('Stale remote connection');
		}
		return this.modelStore.add(created);
	}
}

const remoteViews = new class extends ReferenceCollection<RemoteAgentView> {
	protected createReferencedObject(_key: string, request: URI, instantiation: IInstantiationService): RemoteAgentView {
		return instantiation.createInstance(RemoteAgentView, request);
	}

	protected destroyReferencedObject(_key: string, view: RemoteAgentView): void {
		view.dispose();
	}
}();

interface IWarmRemoteViewEntry {
	readonly ref: IReference<RemoteAgentView>;
	readonly timer: ReturnType<typeof setTimeout>;
	readonly invalidateListener: ReturnType<RemoteAgentView['onDidInvalidate']>;
}

const warmRemoteViews = new Map<string, IWarmRemoteViewEntry>();

function evictWarmRemoteView(key: string): void {
	const entry = warmRemoteViews.get(key);
	if (!entry) { return; }
	warmRemoteViews.delete(key);
	clearTimeout(entry.timer);
	entry.invalidateListener.dispose();
	entry.ref.dispose();
}

function parkWarmRemoteView(key: string, request: URI, instantiation: IInstantiationService): void {
	evictWarmRemoteView(key);
	const ref = remoteViews.acquire(key, request, instantiation);
	const timer = setTimeout(() => evictWarmRemoteView(key), WARM_REMOTE_VIEW_TTL_MS);
	const invalidateListener = ref.object.onDidInvalidate(() => evictWarmRemoteView(key));
	warmRemoteViews.set(key, { ref, timer, invalidateListener });
	while (warmRemoteViews.size > MAX_WARM_REMOTE_VIEWS) {
		const oldestKey = warmRemoteViews.keys().next().value;
		if (oldestKey === undefined) { break; }
		evictWarmRemoteView(oldestKey);
	}
}

const prewarmedRemoteHosts = new Set<string>();
function clearRemoteHostPrewarm(alias: string): void {
	const key = alias.trim().toLowerCase();
	if (key) { prewarmedRemoteHosts.delete(key); }
}

function scheduleRemoteHostPrewarm(alias: string, commands: ICommandService): void {
	const key = alias.trim().toLowerCase();
	if (!key || prewarmedRemoteHosts.has(key)) { return; }
	prewarmedRemoteHosts.add(key);
	setTimeout(() => {
		void (async () => {
			let canonicalKey = key;
			try {
				const ctx = await commands.executeCommand<{ readonly alias?: string } | undefined>('aexus.ade.getCloudHostSshContext', alias).catch(() => undefined);
				const canonical = ctx?.alias?.trim() || alias.trim();
				canonicalKey = canonical.toLowerCase();
				if (canonicalKey && canonicalKey !== key) {
					if (prewarmedRemoteHosts.has(canonicalKey)) { return; }
					prewarmedRemoteHosts.add(canonicalKey);
				}
				const ok = await commands.executeCommand<boolean | undefined>('_aexus.prewarmRemoteHost', canonical);
				if (ok === false) {
					prewarmedRemoteHosts.delete(key);
					if (canonicalKey) { prewarmedRemoteHosts.delete(canonicalKey); }
				}
			} catch {
				prewarmedRemoteHosts.delete(key);
				if (canonicalKey) { prewarmedRemoteHosts.delete(canonicalKey); }
			}
		})();
	}, 0);
}

export class RemoteAgentInput extends EditorInput {
	static readonly ID = 'workbench.input.adeRemote';
	override readonly typeId = RemoteAgentInput.ID;
	private readonly viewKey: string;
	private readonly view;
	get draftCreated(): number { return this.view.object.created; }
	readonly resource: URI;

	constructor(
		readonly request: URI,
		readonly sessionResource: URI | undefined,
		readonly label: string | undefined,
		draftId: string | undefined,
		@IAdeSessionsService private readonly sessions: IAdeSessionsService,
		@IInstantiationService private readonly instantiation: IInstantiationService,
	) {
		super();
		this.resource = request.fragment ? request : request.with({ fragment: draftId || generateUuid() });
		this.viewKey = (request.fragment ? 'session:' : 'draft:') + this.resource.toString();
		this.view = this._register(this.retainForModeSwitch());
		// Claim any parked warm reference now that this live editor owns a reference.
		evictWarmRemoteView(this.viewKey);
		if (sessions.onDidRenameSession && sessionResource) {
			this._register(sessions.onDidRenameSession(e => {
				if (e.resource.toString() === sessionResource.toString()) { this._onDidChangeLabel.fire(); }
			}));
		}
		if (sessions.onDidChangeSessionTitle && sessionResource) {
			this._register(sessions.onDidChangeSessionTitle(resource => {
				if (resource.toString() === sessionResource.toString()) { this._onDidChangeLabel.fire(); }
			}));
		}
	}

	override dispose(): void {
		if (this.view.object.getConnectedModel()) {
			// Park a short-lived warm reference before releasing this tab's reference so
			// closing and reopening a remote session reattaches instantly without cold boot.
			parkWarmRemoteView(this.viewKey, this.request, this.instantiation);
		}
		super.dispose();
	}

	override matches(other: EditorInput): boolean {
		return other instanceof RemoteAgentInput && this.viewKey === other.viewKey;
	}

	override getName(): string {
		return (this.sessionResource && this.sessions.getSessionTitle?.(this.sessionResource)) || this.label || this.sessions.getEngineName('aexus-' + this.request.query);
	}

	override getDescription(): string { return this.request.authority.slice('aexus+'.length); }
	override getIcon() { return this.sessions.getIcon('aexus-' + this.request.query); }

	retainForModeSwitch() {
		return remoteViews.acquire(this.viewKey, this.request, this.instantiation);
	}

	getConnectedModel(): IBrowserViewModel | undefined {
		return this.view.object.getConnectedModel();
	}

	verifyAlive(force = false): Promise<boolean> {
		return this.view.object.verifyAlive(force);
	}

	getModel(): Promise<IBrowserViewModel> {
		return this.view.object.getModel();
	}

	reload(): Promise<IBrowserViewModel> {
		return this.view.object.reload();
	}

	claimOwner(owner: { releaseSharedModel(): void }): void {
		this.view.object.claimOwner(owner);
	}

	releaseOwner(owner: { releaseSharedModel(): void }): boolean {
		return this.view.object.releaseOwner(owner);
	}
}

export class RemoteAgentPane extends EditorPane {
	static readonly ID = 'workbench.editor.adeRemote';
	private container!: HTMLElement;
	private loadingOverlay!: HTMLElement;
	private loadingText!: HTMLElement;
	private errorOverlay!: HTMLElement;
	private errorTitle!: HTMLElement;
	private errorMessage!: HTMLElement;
	private retryButton!: HTMLButtonElement;
	private fallbackButton!: HTMLButtonElement;
	private host!: WebContentsViewHost;
	private model?: IBrowserViewModel;
	private currentInput?: RemoteAgentInput;
	private attachVersion = 0;
	private layoutRafHandle: number | undefined;

	constructor(group: IEditorGroup,
		@ITelemetryService telemetry: ITelemetryService,
		@IThemeService theme: IThemeService,
		@IStorageService storage: IStorageService,
		@IInstantiationService private readonly instantiation: IInstantiationService,
		@INotificationService _notifications: INotificationService,
	) { super(RemoteAgentPane.ID, group, telemetry, theme, storage); }

	protected createEditor(parent: HTMLElement): void {
		const root = append(parent, $('.browser-root'));
		root.style.position = 'relative';
		this.container = append(root, $('.browser-container', { tabIndex: 0 }));
		this.loadingOverlay = append(root, $('.aexus-remote-loading-overlay'));
		Object.assign(this.loadingOverlay.style, {
			position: 'absolute',
			inset: '0',
			display: 'none',
			alignItems: 'center',
			justifyContent: 'center',
			gap: '8px',
			fontSize: '12px',
			color: 'var(--vscode-descriptionForeground)',
			backgroundColor: 'var(--vscode-editor-background)',
			pointerEvents: 'none',
			zIndex: '2',
		});
		const spinner = append(this.loadingOverlay, $('span.codicon.codicon-loading.codicon-modifier-spin'));
		spinner.style.fontSize = '14px';
		this.loadingText = append(this.loadingOverlay, $('span'));

		this.errorOverlay = append(root, $('.aexus-remote-error-overlay'));
		Object.assign(this.errorOverlay.style, {
			position: 'absolute',
			inset: '0',
			display: 'none',
			alignItems: 'center',
			justifyContent: 'center',
			padding: '24px',
			backgroundColor: 'var(--vscode-editor-background)',
			color: 'var(--vscode-foreground)',
			zIndex: '3',
		});
		const errorCard = append(this.errorOverlay, $('.aexus-remote-error-card'));
		Object.assign(errorCard.style, {
			width: '100%',
			maxWidth: '420px',
			display: 'flex',
			flexDirection: 'column',
			gap: '12px',
			padding: '20px 24px',
			borderRadius: '8px',
			border: '1px solid var(--vscode-widget-border, var(--vscode-panel-border, rgba(128, 128, 128, 0.25)))',
			backgroundColor: 'var(--vscode-editorWidget-background, var(--vscode-editor-background))',
			boxSizing: 'border-box',
		});
		const errorHeader = append(errorCard, $('.aexus-remote-error-header'));
		Object.assign(errorHeader.style, {
			display: 'flex',
			alignItems: 'center',
			gap: '8px',
			fontSize: '13px',
			fontWeight: '600',
		});
		const errorIcon = append(errorHeader, $('span.codicon.codicon-warning'));
		Object.assign(errorIcon.style, {
			fontSize: '16px',
			color: 'var(--vscode-errorForeground)',
			flexShrink: '0',
		});
		this.errorTitle = append(errorHeader, $('span'));
		this.errorMessage = append(errorCard, $('.aexus-remote-error-message'));
		Object.assign(this.errorMessage.style, {
			fontSize: '12px',
			lineHeight: '1.5',
			color: 'var(--vscode-descriptionForeground)',
			wordBreak: 'break-word',
			userSelect: 'text',
		});
		const errorActions = append(errorCard, $('.aexus-remote-error-actions'));
		Object.assign(errorActions.style, {
			display: 'flex',
			flexWrap: 'wrap',
			gap: '8px',
			marginTop: '4px',
		});
		this.retryButton = append(errorActions, $('button.aexus-remote-retry-btn', {
			type: 'button',
		}, localize('retryRemoteSession', "Retry / Reconnect"))) as HTMLButtonElement;
		Object.assign(this.retryButton.style, {
			padding: '6px 14px',
			borderRadius: '4px',
			border: '1px solid transparent',
			backgroundColor: 'var(--vscode-button-background)',
			color: 'var(--vscode-button-foreground)',
			fontSize: '12px',
			fontWeight: '500',
			cursor: 'pointer',
		});
		this.retryButton.addEventListener('mouseenter', () => {
			this.retryButton.style.backgroundColor = 'var(--vscode-button-hoverBackground)';
		});
		this.retryButton.addEventListener('mouseleave', () => {
			this.retryButton.style.backgroundColor = 'var(--vscode-button-background)';
		});
		this.retryButton.addEventListener('click', () => {
			this.reload();
		});

		this.fallbackButton = append(errorActions, $('button.aexus-remote-fallback-btn', {
			type: 'button',
		}, localize('openRemoteInBuiltinChat', "Open in Built-in Chat"))) as HTMLButtonElement;
		Object.assign(this.fallbackButton.style, {
			padding: '6px 14px',
			borderRadius: '4px',
			border: '1px solid var(--vscode-button-border, transparent)',
			backgroundColor: 'var(--vscode-button-secondaryBackground)',
			color: 'var(--vscode-button-secondaryForeground)',
			fontSize: '12px',
			fontWeight: '500',
			cursor: 'pointer',
		});
		this.fallbackButton.addEventListener('mouseenter', () => {
			this.fallbackButton.style.backgroundColor = 'var(--vscode-button-secondaryHoverBackground)';
		});
		this.fallbackButton.addEventListener('mouseleave', () => {
			this.fallbackButton.style.backgroundColor = 'var(--vscode-button-secondaryBackground)';
		});
		this.fallbackButton.addEventListener('click', () => {
			void this.openInBuiltInChat();
		});

		this._register(onDidChangeZoomLevel(id => {
			if (id === this.group.windowId) { this.layoutView(); }
		}));
		this.host = this._register(this.instantiation.createInstance(
			WebContentsViewHost,
			getWindow(parent),
			() => focusWebContentsViewContainer(this.container),
			{
				pauseHeading: localize('remoteSession.overlayPauseHeading', "Paused while Notification Center is open"),
				pauseDetail: localize('remoteSession.overlayPauseDetail', "Close the notification center to return to the session."),
			}
		));
		const placeholder = append(this.container, $('.browser-placeholder-contents'));
		placeholder.append(this.host.screenshotElement, this.host.pauseElement);
		this.host.onContainerCreated(this.container);
		const win = getWindow(parent);
		if (typeof win.ResizeObserver === 'function') {
			const observer = new win.ResizeObserver(() => {
				if (this.model && this.isVisible()) {
					this.layoutView();
				}
			});
			observer.observe(this.container);
			this._register(toDisposable(() => observer.disconnect()));
		}
	}

	private setLoadingState(visible: boolean, hostAlias?: string): void {
		if (!this.loadingOverlay) { return; }
		if (visible) {
			this.loadingText.textContent = hostAlias
				? localize('connectingRemoteHost', "Connecting to {0}...", hostAlias)
				: localize('connectingRemote', "Connecting to remote session...");
			this.loadingOverlay.style.display = 'flex';
		} else {
			this.loadingOverlay.style.display = 'none';
		}
	}

	private setErrorState(visible: boolean, hostAlias?: string, message?: string, allowFallback = false): void {
		if (!this.errorOverlay) { return; }
		if (visible) {
			this.errorTitle.textContent = hostAlias
				? localize('remoteConnectionErrorHost', "Could not connect to {0}", hostAlias)
				: localize('remoteConnectionError', "Could not connect to remote session");
			this.errorMessage.textContent = message?.trim() || localize('remoteConnectionErrorFallback', "Check your SSH connection and remote server status, then retry.");
			this.fallbackButton.style.display = allowFallback ? '' : 'none';
			this.errorOverlay.style.display = 'flex';
		} else {
			this.errorOverlay.style.display = 'none';
		}
	}

	private async openInBuiltInChat(): Promise<void> {
		const input = this.currentInput;
		if (!input || !input.sessionResource || input.isDisposed()) {
			return;
		}
		const version = ++this.attachVersion;
		this.setErrorState(false);
		this.setLoadingState(true, input.getDescription());
		try {
			const { ChatEditorInput } = await import('../../chat/browser/widgetHosts/editor/chatEditorInput.js');
			if (version !== this.attachVersion || this.input !== input || input.isDisposed()) {
				return;
			}
			const index = this.group.getIndexOfEditor(input);
			const replacement = this.instantiation.createInstance(ChatEditorInput, input.sessionResource, { title: { preferred: input.getName() } });
			markExplicitBuiltInChatFallback(replacement);
			await this.group.openEditor(replacement, { pinned: true, index: index >= 0 ? index : undefined });
			await this.group.closeEditor(input, { preserveFocus: true });
		} catch (error) {
			if (version === this.attachVersion && this.input === input && !input.isDisposed()) {
				this.setErrorState(true, input.getDescription(), error instanceof Error ? error.message : String(error), Boolean(input.sessionResource));
			}
		} finally {
			this.setLoadingState(false);
		}
	}

	private cancelPendingLayout(): void {
		if (this.layoutRafHandle !== undefined) {
			this.window.cancelAnimationFrame(this.layoutRafHandle);
			this.layoutRafHandle = undefined;
		}
	}

	releaseSharedModel(): void {
		this.attachVersion++;
		this.cancelPendingLayout();
		this.setLoadingState(false);
		this.setErrorState(false);
		this.model = undefined;
		this.host.setVisible(false, true);
		this.host.setModel(undefined);
	}

	reload(): void {
		if (this.currentInput && this.isVisible()) {
			void this.attachInput(this.currentInput, CancellationToken.None, true);
		}
	}

	private async attachInput(input: RemoteAgentInput, token: CancellationToken, forceReload = false): Promise<void> {
		const version = ++this.attachVersion;
		this.setErrorState(false);
		const fastModel = !forceReload ? input.getConnectedModel() : undefined;
		if (fastModel && !token.isCancellationRequested && this.input === input && !input.isDisposed() && this.isVisible()) {
			// Synchronous fast path: reveal already-live WebContentsView with 0ms delay,
			// then verify SSH liveness asynchronously in the background.
			this.setLoadingState(false);
			input.claimOwner(this);
			this.model = fastModel;
			this.host.setModel(fastModel);
			this.layoutView();
			this.host.setVisible(true);
			void input.verifyAlive().then(alive => {
				if (!alive && version === this.attachVersion && this.input === input && !input.isDisposed() && this.isVisible()) {
					void this.attachInput(input, CancellationToken.None, true);
				}
			});
			return;
		}
		this.setLoadingState(true, input.getDescription());
		let model: IBrowserViewModel;
		try {
			model = await (forceReload ? input.reload() : input.getModel());
		} catch (error) {
			if (version !== this.attachVersion || token.isCancellationRequested || this.input !== input || input.isDisposed()) { return; }
			this.setLoadingState(false);
			this.model = undefined;
			this.host.setVisible(false, true);
			this.host.setModel(undefined);
			const message = error instanceof Error ? error.message : String(error);
			this.setErrorState(true, input.getDescription(), message, Boolean(input.sessionResource));
			return;
		}
		if (version !== this.attachVersion || token.isCancellationRequested || this.input !== input || input.isDisposed() || !this.isVisible()) {
			this.setLoadingState(false);
			return;
		}
		this.setLoadingState(false);
		this.setErrorState(false);
		input.claimOwner(this);
		this.model = model;
		this.host.setModel(model);
		this.layoutView();
		this.host.setVisible(true);
	}

	override async setInput(input: RemoteAgentInput, options: IEditorOptions | undefined, context: IEditorOpenContext, token: CancellationToken): Promise<void> {
		await super.setInput(input, options, context, token);
		if (this.currentInput && this.currentInput !== input) {
			if (this.currentInput.releaseOwner(this)) { this.releaseSharedModel(); }
		}
		this.currentInput = input;
		if (this.isVisible()) {
			await this.attachInput(input, token);
		}
	}

	override clearInput(): void {
		this.attachVersion++;
		this.cancelPendingLayout();
		this.setLoadingState(false);
		this.setErrorState(false);
		const input = this.currentInput;
		this.currentInput = undefined;
		if (input?.releaseOwner(this)) {
			this.releaseSharedModel();
		} else {
			this.model = undefined;
		}
		super.clearInput();
	}

	protected override setEditorVisible(visible: boolean): void {
		super.setEditorVisible(visible);
		if (visible) {
			if (this.currentInput) {
				// Reveal live WebContentsView immediately via fast path, with background SSH liveness verification.
				void this.attachInput(this.currentInput, CancellationToken.None);
			} else {
				this.host?.setVisible(true, false);
			}
		} else {
			this.attachVersion++;
			this.cancelPendingLayout();
			this.setLoadingState(false);
			this.setErrorState(false);
			if (!this.currentInput || this.currentInput.releaseOwner(this)) {
				this.host?.setVisible(false, true);
			}
		}
	}

	override focus(): void {
		if (this.errorOverlay?.style.display === 'flex') {
			this.retryButton?.focus();
			return;
		}
		this.host.tryFocus();
	}

	layout(size: Dimension): void {
		this.container.style.width = size.width + 'px';
		this.container.style.height = size.height + 'px';
		this.layoutView();
	}

	private layoutView(retries = 3): void {
		if (!this.model) { return; }
		this.cancelPendingLayout();
		const { x, y, width, height } = this.container.getBoundingClientRect();
		if (width <= 0 || height <= 0) {
			if (retries > 0 && this.isVisible()) {
				this.layoutRafHandle = this.window.requestAnimationFrame(() => {
					this.layoutRafHandle = undefined;
					this.layoutView(retries - 1);
				});
			}
			return;
		}
		void this.model.layout({ windowId: this.group.windowId, x, y, width, height, zoomFactor: getZoomFactor(this.window), cornerRadius: 0 });
		this.host.layout();
	}

	override dispose(): void {
		this.cancelPendingLayout();
		this.setLoadingState(false);
		this.setErrorState(false);
		super.dispose();
	}
}

class RemoteAgentSerializer implements IEditorSerializer {
	canSerialize(input: EditorInput): boolean { return input instanceof RemoteAgentInput; }
	serialize(input: RemoteAgentInput): string {
		return JSON.stringify({ request: input.request, session: input.sessionResource, label: input.label, draftId: input.request.fragment ? undefined : input.resource.fragment });
	}
	deserialize(instantiation: IInstantiationService, value: string): EditorInput | undefined {
		const data = JSON.parse(value);
		const request = URI.revive(data.request);
		if (request?.scheme !== 'aexus-native' || !request.authority.startsWith('aexus+')) { return; }
		const alias = request.authority.slice('aexus+'.length);
		instantiation.invokeFunction(accessor => scheduleRemoteHostPrewarm(alias, accessor.get(ICommandService)));
		return instantiation.createInstance(RemoteAgentInput, request, URI.revive(data.session), data.label, data.draftId);
	}
}

Registry.as<IEditorPaneRegistry>(EditorExtensions.EditorPane).registerEditorPane(
	EditorPaneDescriptor.create(RemoteAgentPane, RemoteAgentPane.ID, localize('remoteAgent', "Remote session")),
	[new SyncDescriptor(RemoteAgentInput)]
);
Registry.as<IEditorFactoryRegistry>(EditorExtensions.EditorFactory).registerEditorSerializer(RemoteAgentInput.ID, RemoteAgentSerializer);

registerAction2(class ReloadRemoteAgentSessionAction extends Action2 {
	constructor() {
		super({
			id: 'aexus.remoteAgent.reload',
			title: localize2('reloadRemoteSession', "Reload Remote Session"),
			icon: Codicon.refresh,
			menu: {
				id: MenuId.EditorTitle,
				group: 'navigation',
				order: 0,
				when: ActiveEditorContext.isEqualTo(RemoteAgentPane.ID),
			},
		});
	}

	run(accessor: ServicesAccessor): void {
		const pane = accessor.get(IEditorService).activeEditorPane;
		if (pane instanceof RemoteAgentPane) {
			pane.reload();
		}
	}
});

CommandsRegistry.registerCommand('_aexus.openRemoteTab', async (accessor, request: URI, session?: URI, label?: string) => {
	const editors = accessor.get(IEditorService);
	const groups = accessor.get(IEditorGroupsService);
	const matchesRemote = (e: EditorInput): e is RemoteAgentInput => e instanceof RemoteAgentInput
		&& (session ? e.sessionResource?.toString() === session.toString() : !!request.fragment && e.request.toString() === request.toString());
	for (const group of groups.groups) {
		if (!isGroupOnCurrentPage(group)) { continue; }
		const previous = group.editors.find(matchesRemote);
		if (previous) {
			await group.openEditor(previous, { pinned: true });
			return;
		}
	}
	const input = accessor.get(IInstantiationService).createInstance(RemoteAgentInput, request, session, label, undefined);
	await editors.openEditor(input, { pinned: true });
});

CommandsRegistry.registerCommand('_aexus.openRemoteFileInHost', async (
	accessor,
	rawUri: URI,
	selection?: { readonly startLineNumber: number; readonly startColumn: number; readonly endLineNumber?: number; readonly endColumn?: number },
) => {
	const resource = URI.revive(rawUri);
	if (!resource) { return; }
	const editors = accessor.get(IEditorService);
	await editors.openEditor({
		resource,
		options: {
			pinned: true,
			revealIfOpened: true,
			selection: selection && typeof selection.startLineNumber === 'number' ? {
				startLineNumber: selection.startLineNumber,
				startColumn: selection.startColumn || 1,
				endLineNumber: selection.endLineNumber,
				endColumn: selection.endColumn,
			} : undefined,
		},
	});
});

const REMOTE_VIRTUAL_SCHEME = 'aexus-remote-virtual';
const MAX_REMOTE_VIRTUAL_DOCS = 64;
const remoteVirtualDocs = new Map<string, { readonly content: string; readonly languageId?: string }>();
let remoteVirtualProviderRegistered = false;

function hashVirtualKey(raw: string): string {
	let h = 2166136261;
	for (let i = 0; i < raw.length; i++) {
		h ^= raw.charCodeAt(i);
		h = Math.imul(h, 16777619);
	}
	return (h >>> 0).toString(36);
}

function registerRemoteVirtualDoc(
	accessor: ServicesAccessor,
	opts: { readonly alias?: string; readonly label?: string; readonly resourceKey?: string; readonly content: string; readonly languageId?: string },
): { readonly uri: URI; readonly label: string } {
	const textModelService = accessor.get(ITextModelService);
	const modelService = accessor.get(IModelService);
	const languageService = accessor.get(ILanguageService);

	const normalizeLanguageId = (raw?: string): string => {
		const trimmed = (raw || '').trim();
		return trimmed && languageService.isRegisteredLanguageId(trimmed) ? trimmed : 'plaintext';
	};

	const lookupVirtualDoc = (resource: URI): { readonly content: string; readonly languageId?: string } | undefined => {
		const direct = remoteVirtualDocs.get(resource.toString()) ?? remoteVirtualDocs.get(resource.with({ fragment: '' }).toString());
		if (direct) {
			return direct;
		}
		if (resource.query) {
			const suffix = '?' + resource.query;
			for (const [key, entry] of remoteVirtualDocs) {
				if (key.endsWith(suffix)) {
					return entry;
				}
			}
		}
		return undefined;
	};

	if (!remoteVirtualProviderRegistered) {
		remoteVirtualProviderRegistered = true;
		textModelService.registerTextModelContentProvider(REMOTE_VIRTUAL_SCHEME, {
			provideTextContent: async (resource: URI) => {
				const entry = lookupVirtualDoc(resource);
				if (!entry) {
					return null;
				}
				const existing = modelService.getModel(resource);
				const resolvedLangId = normalizeLanguageId(entry.languageId);
				const lang = languageService.createById(resolvedLangId);
				if (existing) {
					if (existing.getValue() !== entry.content) {
						existing.setValue(entry.content);
					}
					if (existing.getLanguageId() !== lang.languageId) {
						existing.setLanguage(lang.languageId);
					}
					return existing;
				}
				return modelService.createModel(entry.content, lang, resource);
			},
		});
	}

	const safeAlias = (opts.alias || 'remote').replace(/[^a-zA-Z0-9._-]/g, '_') || 'remote';
	const cleanLabel = (opts.label || '').replace(/[\r\n]+/g, ' ').trim() || 'Remote Output';
	const safeLabel = cleanLabel.replace(/[\\/?#]+/g, ' ').trim() || 'Remote Output';
	const resolvedLanguageId = normalizeLanguageId(opts.languageId);
	const query = hashVirtualKey(opts.resourceKey || `${safeAlias}:${safeLabel}:${opts.content.slice(0, 256)}`);
	const uri = URI.from({ scheme: REMOTE_VIRTUAL_SCHEME, authority: safeAlias, path: '/' + safeLabel, query });
	const key = uri.toString();
	if (remoteVirtualDocs.has(key)) {
		remoteVirtualDocs.delete(key);
	}
	remoteVirtualDocs.set(key, { content: opts.content, languageId: resolvedLanguageId });
	while (remoteVirtualDocs.size > MAX_REMOTE_VIRTUAL_DOCS) {
		const oldest = remoteVirtualDocs.keys().next().value;
		if (oldest) {
			remoteVirtualDocs.delete(oldest);
		}
	}
	const existing = modelService.getModel(uri);
	if (existing) {
		if (existing.getValue() !== opts.content) {
			existing.setValue(opts.content);
		}
		const lang = languageService.createById(resolvedLanguageId);
		if (existing.getLanguageId() !== lang.languageId) {
			existing.setLanguage(lang.languageId);
		}
	}
	return { uri, label: cleanLabel };
}

CommandsRegistry.registerCommand('_aexus.openRemoteVirtualFileInHost', async (
	accessor,
	payload?: {
		readonly alias?: string;
		readonly content?: string;
		readonly languageId?: string;
		readonly label?: string;
		readonly resourceKey?: string;
		readonly selection?: { readonly startLineNumber: number; readonly startColumn: number; readonly endLineNumber?: number; readonly endColumn?: number };
	},
) => {
	if (!payload || typeof payload.content !== 'string') { return; }
	const { uri: resource, label } = registerRemoteVirtualDoc(accessor, {
		alias: payload.alias,
		label: payload.label,
		resourceKey: payload.resourceKey,
		content: payload.content,
		languageId: payload.languageId,
	});
	const editors = accessor.get(IEditorService);
	const selection = payload.selection;
	await editors.openEditor({
		resource,
		label,
		options: {
			pinned: true,
			revealIfOpened: true,
			selection: selection && typeof selection.startLineNumber === 'number' ? {
				startLineNumber: selection.startLineNumber,
				startColumn: selection.startColumn || 1,
				endLineNumber: selection.endLineNumber,
				endColumn: selection.endColumn,
			} : undefined,
		},
	});
});

CommandsRegistry.registerCommand('_aexus.openRemoteDiffInHost', async (
	accessor,
	payload?: {
		readonly alias?: string;
		readonly originalUri?: URI;
		readonly modifiedUri?: URI;
		readonly originalContent?: string;
		readonly originalLanguageId?: string;
		readonly modifiedContent?: string;
		readonly modifiedLanguageId?: string;
		readonly label?: string;
	},
) => {
	if (!payload) { return; }
	const editors = accessor.get(IEditorService);
	const cleanLabel = (payload.label || '').replace(/[\r\n]+/g, ' ').trim() || undefined;
	const originalUri = payload.originalUri
		? URI.revive(payload.originalUri)
		: (typeof payload.originalContent === 'string'
			? registerRemoteVirtualDoc(accessor, {
				alias: payload.alias,
				label: `${cleanLabel || 'Diff'} (original)`,
				resourceKey: `diff-orig:${cleanLabel || ''}:${payload.originalContent.slice(0, 256)}`,
				content: payload.originalContent,
				languageId: payload.originalLanguageId,
			}).uri
			: undefined);
	const modifiedUri = payload.modifiedUri
		? URI.revive(payload.modifiedUri)
		: (typeof payload.modifiedContent === 'string'
			? registerRemoteVirtualDoc(accessor, {
				alias: payload.alias,
				label: `${cleanLabel || 'Diff'} (modified)`,
				resourceKey: `diff-mod:${cleanLabel || ''}:${payload.modifiedContent.slice(0, 256)}`,
				content: payload.modifiedContent,
				languageId: payload.modifiedLanguageId,
			}).uri
			: undefined);
	if (originalUri && modifiedUri) {
		await editors.openEditor({
			original: { resource: originalUri },
			modified: { resource: modifiedUri },
			label: cleanLabel,
			options: { pinned: true, revealIfOpened: true },
		});
		return;
	}
	const fallback = modifiedUri ?? originalUri;
	if (fallback) {
		await editors.openEditor({ resource: fallback, label: cleanLabel, options: { pinned: true, revealIfOpened: true } });
	}
});
