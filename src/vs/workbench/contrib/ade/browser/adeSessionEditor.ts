/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { $, addDisposableListener, append, Dimension, EventType, findParentWithClass, getWindow } from '../../../../base/browser/dom.js';
import { RunOnceScheduler } from '../../../../base/common/async.js';
import { CancellationToken } from '../../../../base/common/cancellation.js';
import { Emitter } from '../../../../base/common/event.js';
import { Disposable, DisposableStore, ReferenceCollection } from '../../../../base/common/lifecycle.js';
import { ThemeIcon } from '../../../../base/common/themables.js';
import { URI } from '../../../../base/common/uri.js';
import { IEditorOptions } from '../../../../platform/editor/common/editor.js';
import { ICommandService } from '../../../../platform/commands/common/commands.js';
import { INotificationService } from '../../../../platform/notification/common/notification.js';
import { IProjectNavigationService } from '../../files/browser/projectNavigationService.js';
import { ExtensionIdentifier } from '../../../../platform/extensions/common/extensions.js';
import { IInstantiationService } from '../../../../platform/instantiation/common/instantiation.js';
import { IStorageService, StorageScope } from '../../../../platform/storage/common/storage.js';
import { ITelemetryService } from '../../../../platform/telemetry/common/telemetry.js';
import { IThemeService } from '../../../../platform/theme/common/themeService.js';
import { EditorPane } from '../../../browser/parts/editor/editorPane.js';
import { IEditorOpenContext, IEditorSerializer } from '../../../common/editor.js';
import { EditorInput } from '../../../common/editor/editorInput.js';
import { IEditorGroup, IEditorGroupsService } from '../../../services/editor/common/editorGroupsService.js';
import { supportsAntigravityTabs } from '../../../services/extensions/common/codingAgentExtensions.js';
import { IExtensionService } from '../../../services/extensions/common/extensions.js';
import { ExtensionKeyedWebviewOriginStore, IOverlayWebview, IWebviewService, WebviewContentPurpose } from '../../webview/browser/webview.js';
import { WebviewWindowDragMonitor } from '../../webview/browser/webviewWindowDragMonitor.js';
import { IWebviewViewService, WebviewView } from '../../webviewView/browser/webviewViewService.js';
import { ADE_SESSION_SCHEME } from '../common/ade.js';
import { IAdeSessionsService } from './adeSessionsService.js';

interface NativeConversation {
	readonly projectId?: string;
	readonly session?: string;
	readonly nativeId?: string;
	readonly label?: string;
	readonly draft?: string;
}

// Keep each conversation's native composer mounted while its tab is open,
// and share a single live surface cleanly across multiple pages showing the same session.
class NativeSessionSurface extends Disposable {
	private static nextId = 0;
	readonly key = `native-surface-${NativeSessionSurface.nextId++}`;
	private static activeAntigravity: NativeSessionSurface | undefined;
	readonly viewDisposables = this._register(new DisposableStore());
	readonly visibility = this._register(new Emitter<boolean>());
	readonly released = this._register(new Emitter<void>());
	overlay?: IOverlayWebview;
	state?: string;
	private owner?: object;

	get hasOwner(): boolean {
		return Boolean(this.owner);
	}

	claimOwner(pane: object): void {
		this.owner = pane;
	}

	releaseOwner(pane: object): boolean {
		if (this.owner && this.owner !== pane) {
			return false;
		}
		this.owner = undefined;
		return true;
	}

	claimAntigravity(retain: boolean): void {
		if (NativeSessionSurface.activeAntigravity === this) { return; }
		const previous = NativeSessionSurface.activeAntigravity;
		if (retain) { previous?.visibility.fire(false); }
		else { previous?.releaseView(); }
		NativeSessionSurface.activeAntigravity = this;
	}

	releaseView(): void {
		if (!this.overlay) { return; }
		this.state = this.overlay.state;
		this.overlay = undefined;
		this.owner = undefined;
		this.released.fire();
		this.viewDisposables.clear();
	}

	override dispose(): void {
		if (NativeSessionSurface.activeAntigravity === this) { NativeSessionSurface.activeAntigravity = undefined; }
		this.releaseView();
		super.dispose();
	}
}

const sharedSurfaces = new class extends ReferenceCollection<NativeSessionSurface> {
	protected createReferencedObject(): NativeSessionSurface { return new NativeSessionSurface(); }
	protected destroyReferencedObject(_key: string, view: NativeSessionSurface): void { view.dispose(); }
}();

export class AdeExtensionWebviewEditorInput extends EditorInput {
	static readonly ID = 'workbench.input.adeExtensionWebview';
	readonly resource: URI;
	sessionResource: URI | undefined;
	readonly surface: NativeSessionSurface;
	private draftTitle?: RunOnceScheduler;

	constructor(
		readonly agentId: string,
		readonly viewId: string,
		readonly extensionId: string,
		readonly engineId: string,
		public conversation: NativeConversation,
		@IAdeSessionsService private readonly sessions: IAdeSessionsService,
		@IStorageService storage: IStorageService,
	) {
		super();
		this.sessionResource = conversation.session ? URI.parse(conversation.session) : undefined;
		this.resource = URI.from({
			scheme: ADE_SESSION_SCHEME, authority: 'native-webview',
			path: conversation.projectId ? `/${conversation.projectId}/${agentId}` : `/${agentId}`,
			query: conversation.session ?? conversation.draft ?? '',
		});
		this.surface = (agentId === 'antigravity' || !!conversation.session)
			? this._register(sharedSurfaces.acquire(this.resource.toString())).object
			: this._register(new NativeSessionSurface());
		if (agentId === 'antigravity' && conversation.draft && !this.sessionResource) {
			// extHostWebviewView scopes lastConversationId to this exact draft.
			// Bind once, before asynchronous discovery, so a notification or a
			// sidebar click can reveal the original tab even on another page.
			const key = `aexus.draft.${conversation.draft}`;
			const listener = this._register(new DisposableStore());
			const bind = () => {
				const id = storage.getObject<Record<string, unknown>>(extensionId, StorageScope.WORKSPACE)?.[key];
				if (typeof id !== 'string' || !id) { return; }
				listener.dispose();
				const resource = URI.from({ scheme: 'aexus-antigravity', path: '/' + id });
				this.sessionResource = resource;
				this.conversation = { ...conversation, session: resource.toString(), nativeId: id };
				this._onDidChangeLabel.fire();
				// The plugin writes its ID before the first reply and the title.
				// Wait for indexing, or refresh immediately on Open Chat.
				this.draftTitle = this._register(new RunOnceScheduler(() => this.resolveDraftTitle(resource), 5000));
				this.draftTitle.schedule();
			};
			listener.add(storage.onDidChangeValue(StorageScope.WORKSPACE, extensionId, listener)(bind));
			bind();
		}
		if (sessions.onDidChangeEngines) {
			this._register(sessions.onDidChangeEngines(() => this._onDidChangeLabel.fire()));
		}
		const matchesSession = (resource: URI) => {
			const key = this.sessionResource?.toString() ?? this.conversation.session;
			return Boolean(key && resource.toString() === key);
		};
		if (sessions.onDidRenameSession) {
			this._register(sessions.onDidRenameSession(e => {
				if (matchesSession(e.resource)) { this._onDidChangeLabel.fire(); }
			}));
		}
		if (sessions.onDidChangeSessionTitle) {
			this._register(sessions.onDidChangeSessionTitle(resource => {
				if (matchesSession(resource)) { this._onDidChangeLabel.fire(); }
			}));
		}
	}

	refreshDraftTitle(): void {
		this.draftTitle?.schedule(0);
	}

	private async resolveDraftTitle(resource: URI): Promise<void> {
		const project = this.conversation.projectId;
		const rows = await this.sessions.list(resource.scheme, project ? URI.parse(project) : undefined).catch(() => []);
		const row = rows.find(item => item.resource.toString() === resource.toString());
		if (row && !this.isDisposed()) {
			this.draftTitle?.dispose();
			this.draftTitle = undefined;
			this.conversation = { ...this.conversation, label: row.label };
			this._onDidChangeLabel.fire();
		}
	}

	hasLiveSurface(): boolean {
		return Boolean(this.surface.overlay?.hasMountedWebview);
	}

	getSurfaceKey(): string {
		return this.surface.key;
	}

	get hasLiveOverlay(): boolean {
		return Boolean(this.surface.overlay);
	}

	hibernate(): boolean {
		if (!this.surface.overlay || this.surface.hasOwner) {
			return false;
		}
		this.surface.releaseView();
		return true;
	}

	retainForModeSwitch() {
		return (this.agentId === 'antigravity' || !!this.conversation.session)
			? sharedSurfaces.acquire(this.resource.toString())
			: Disposable.None;
	}

	override get typeId(): string {
		return AdeExtensionWebviewEditorInput.ID;
	}

	override getName(): string {
		return (this.sessionResource && this.sessions.getSessionTitle?.(this.sessionResource)) || this.conversation.label
			|| (this.conversation.nativeId ? `${this.sessions.getEngineName(this.engineId)} · ${this.conversation.nativeId.slice(0, 8)}` : this.sessions.getEngineName(this.engineId));
	}

	override getIcon(): ThemeIcon | URI | undefined {
		return this.sessions.getIcon(this.engineId);
	}

	override matches(other: EditorInput): boolean {
		return other instanceof AdeExtensionWebviewEditorInput
			&& other.agentId === this.agentId
			&& other.viewId === this.viewId
			&& other.resource.toString() === this.resource.toString();
	}
}

interface ISerializedExtensionWebview extends NativeConversation {
	readonly agentId: string;
	readonly viewId: string;
	readonly extensionId: string;
	readonly engineId: string;
}

export class AdeExtensionWebviewEditorSerializer implements IEditorSerializer {
	canSerialize(input: EditorInput): boolean {
		return input instanceof AdeExtensionWebviewEditorInput;
	}

	serialize(input: EditorInput): string | undefined {
		if (!(input instanceof AdeExtensionWebviewEditorInput)) {
			return undefined;
		}
		const payload: ISerializedExtensionWebview = {
			agentId: input.agentId,
			viewId: input.viewId,
			extensionId: input.extensionId,
			engineId: input.engineId,
			...input.conversation,
			label: input.getName(),
		};
		return JSON.stringify(payload);
	}

	deserialize(instantiationService: IInstantiationService, raw: string): EditorInput | undefined {
		try {
			const parsed = JSON.parse(raw) as ISerializedExtensionWebview;
			if (!parsed.agentId || !parsed.viewId || !parsed.extensionId || parsed.agentId.startsWith('__aexus_')) {
				return undefined;
			}
			const { agentId, viewId, extensionId, engineId, ...conversation } = parsed;
			return instantiationService.createInstance(AdeExtensionWebviewEditorInput, agentId, viewId, extensionId, engineId ?? '', conversation);
		} catch {
			return undefined;
		}
	}
}

export class AdeExtensionWebviewEditorPane extends EditorPane {
	static readonly ID = 'workbench.editor.adeExtensionWebview';
	private static originStore?: ExtensionKeyedWebviewOriginStore;

	private static getOriginStore(storageService: IStorageService): ExtensionKeyedWebviewOriginStore {
		this.originStore ??= new ExtensionKeyedWebviewOriginStore('webviewViews.origins', storageService);
		return this.originStore;
	}

	private container!: HTMLElement;
	private rootContainer: HTMLElement | undefined;
	private current: AdeExtensionWebviewEditorInput | undefined;
	private hasArea = false;

	constructor(
		group: IEditorGroup,
		@ITelemetryService telemetryService: ITelemetryService,
		@IThemeService themeService: IThemeService,
		@IStorageService private readonly storageService: IStorageService,
		@IExtensionService private readonly extensionService: IExtensionService,
		@IEditorGroupsService groups: IEditorGroupsService,
		@IWebviewService private readonly webviewService: IWebviewService,
		@IWebviewViewService private readonly webviewViewService: IWebviewViewService,
		@IProjectNavigationService private readonly navigation: IProjectNavigationService,
		@IInstantiationService private readonly instantiation: IInstantiationService,
		@ICommandService private readonly commands: ICommandService,
		@INotificationService private readonly notifications: INotificationService,
	) {
		super(AdeExtensionWebviewEditorPane.ID, group, telemetryService, themeService, storageService);
		// Closing a split can return ownership of the single Antigravity panel
		// to an already visible editor without changing its dimensions.
		this._register(groups.onDidChangeActiveGroup(active => {
			if (active === group && this.hasArea && this.isVisible() && this.current?.agentId === 'antigravity') {
				this.updateSurface(true);
			}
		}));
	}

	protected createEditor(parent: HTMLElement): void {
		this.container = append(parent, $('.ade-native-webview-host', { tabindex: 0, role: 'document' }));
		this._register(addDisposableListener(this.container, EventType.FOCUS, event => {
			if (event.target === this.container) {
				this.current?.surface.overlay?.focus();
			}
		}));
	}

	override async setInput(input: AdeExtensionWebviewEditorInput, options: IEditorOptions | undefined, context: IEditorOpenContext, token: CancellationToken): Promise<void> {
		await super.setInput(input, options, context, token);
		if (token.isCancellationRequested) { return; }
		if (this.current !== input) { this.detach(); }
		this.current = input;
		if (this.hasArea && this.isVisible()) { await this.showSurface(input, token); }
	}

	private async showSurface(input: AdeExtensionWebviewEditorInput, token: CancellationToken): Promise<void> {
		const { projectId, nativeId } = input.conversation;
		// Upgrade a restored tab from the former sidebar-based Pi editor.
		if (input.agentId === 'pi' && projectId) {
			const { openNativeEditor } = await import('./adeNativeEditor.js');
			if (token.isCancellationRequested) { return; }
			const target = input.sessionResource ? { resource: input.sessionResource, nativeId } : undefined;
			if (await openNativeEditor(this.instantiation, 'pi', URI.parse(projectId), target, () => !token.isCancellationRequested)) {
				await this.group.closeEditor(input, { preserveFocus: true });
			}
			return;
		}
		// Upgrade a restored native Antigravity tab that belongs to antigravity-cli
		// (~/.gemini/antigravity-cli), which google.google-antigravity's hub cannot open.
		if (input.agentId === 'antigravity' && input.sessionResource && nativeId) {
			const info = await this.commands.executeCommand<{ readonly nativeUnsupported?: boolean; readonly label?: string } | undefined>('aexus.agentEngines.info', input.sessionResource).catch(() => undefined);
			if (token.isCancellationRequested) { return; }
			if (info?.nativeUnsupported) {
				const { ChatEditorInput } = await import('../../chat/browser/widgetHosts/editor/chatEditorInput.js');
				if (token.isCancellationRequested) { return; }
				const index = this.group.getIndexOfEditor(input);
				const replacement = this.instantiation.createInstance(ChatEditorInput, input.sessionResource, { title: { preferred: info.label || input.getName() } });
				await this.group.openEditor(replacement, { pinned: true, index: index >= 0 ? index : undefined });
				await this.group.closeEditor(input, { preserveFocus: true });
				return;
			}
		}
		const surface = input.surface;
		if (input.agentId === 'antigravity') {
			surface.claimAntigravity(this.extensionService.extensions.some(supportsAntigravityTabs));
		}
		if (projectId) { this.navigation.bindCodingAgentProject(input.extensionId, URI.parse(projectId)); }
		if (surface.overlay) {
			surface.claimOwner(this);
			surface.overlay.claim(this, getWindow(this.container), undefined);
			surface.visibility.fire(true);
			this.layoutWebview();
			return;
		}

		const extId = new ExtensionIdentifier(input.extensionId);
		const origin = AdeExtensionWebviewEditorPane.getOriginStore(this.storageService).getOrigin(input.viewId, extId);
		const overlay = this.webviewService.createWebviewOverlay({
			origin,
			providedViewType: input.viewId,
			title: input.getName(),
			options: { purpose: WebviewContentPurpose.WebviewView, retainContextWhenHidden: true },
			contentOptions: {},
			extension: { id: extId },
		});
		if (input.agentId === 'antigravity' && !nativeId) {
			const aexusDraft = input.conversation.draft ?? input.conversation.session ?? input.resource.toString();
			overlay.state = JSON.stringify({ aexusDraft });
		} else if (input.agentId === 'antigravity' && nativeId) {
			overlay.state = JSON.stringify({ aexusConversationId: nativeId });
		} else {
			overlay.state = surface.state;
		}
		surface.overlay = surface.viewDisposables.add(overlay);
		surface.viewDisposables.add(new WebviewWindowDragMonitor(getWindow(this.container), () => surface.overlay));
		surface.claimOwner(this);
		overlay.claim(this, getWindow(this.container), undefined);
		this.layoutWebview();

		try {
			await this.extensionService.activateByEvent(`onView:${input.viewId}`);
			if (token.isCancellationRequested || surface.overlay !== overlay) {
				if (surface.overlay === overlay) { surface.releaseView(); }
				return;
			}

			let currentTitle: string | undefined = input.getName();
			let currentDescription: string | undefined;
			const webviewView: WebviewView = {
				webview: overlay,
				onDidChangeVisibility: surface.visibility.event,
				onDispose: surface.released.event,
				get title() { return currentTitle; },
				set title(val: string | undefined) { currentTitle = val; },
				get description() { return currentDescription; },
				set description(val: string | undefined) { currentDescription = val; },
				get badge() { return undefined; },
				set badge(_val) { },
				dispose: () => { if (surface.overlay === overlay) { surface.releaseView(); } },
				show: () => { if (this.current === input && this.hasArea && this.isVisible()) { overlay.focus(); } },
			};

			await this.webviewViewService.resolve(input.viewId, webviewView, token);
			if (token.isCancellationRequested || surface.overlay !== overlay || this.current !== input) {
				if (surface.overlay === overlay) { surface.releaseView(); }
				return;
			}
			// Multi-tab Antigravity (>=1.14) boots directly into its pinned startupConversationId
			// inside extHostWebviewView without calling global antigravity.openConversation (which
			// can race across tabs or focus the sidebar panel). Keep the fallback only for legacy versions.
			if (input.agentId === 'antigravity' && nativeId && !this.extensionService.extensions.some(supportsAntigravityTabs)) {
				void this.commands.executeCommand('antigravity.openConversation', nativeId).catch(error => {
					if (surface.overlay === overlay) { this.notifications.error(error); }
				});
			} else if (!nativeId && input.agentId === 'cline') {
				await this.commands.executeCommand('cline.plusButtonClicked');
			}
		} catch (error) {
			if (surface.overlay === overlay) { surface.releaseView(); }
			if (!token.isCancellationRequested) { throw error; }
		}
		this.layoutWebview();
	}

	protected override setEditorVisible(visible: boolean): void {
		super.setEditorVisible(visible);
		if (this.hasArea) { this.updateSurface(visible); }
	}

	private updateSurface(visible: boolean): void {
		const input = this.current;
		if (!input) { return; }
		if (visible) {
			// Another Antigravity tab may have released the shared panel while hidden.
			void this.showSurface(input, CancellationToken.None).catch(error => this.notifications.error(error));
		} else if (input.surface.releaseOwner(this)) {
			input.surface.visibility.fire(false);
			input.surface.overlay?.release(this);
		}
	}

	private detach(): void {
		const input = this.current;
		this.current = undefined;
		if (input?.surface.releaseOwner(this)) {
			input.surface.visibility.fire(false);
			input.surface.overlay?.release(this);
		}
	}

	override clearInput(): void {
		this.detach();
		super.clearInput();
	}

	override focus(): void {
		if (!this.hasArea || !this.isVisible()) { return; }
		this.current?.surface.overlay?.focus();
	}

	private layoutWebview(): void {
		const overlay = this.current?.surface.overlay;
		if (!this.container || !overlay || !this.hasArea || !this.isVisible()) {
			return;
		}
		if (!this.rootContainer || !this.rootContainer.isConnected) {
			this.rootContainer = findParentWithClass(this.container, 'monaco-scrollable-element') ?? undefined;
		}
		overlay.setAnchorElement(this.container, this.rootContainer);
	}

	layout(dimension: Dimension): void {
		this.container.style.width = `${dimension.width}px`;
		this.container.style.height = `${dimension.height}px`;
		const hasArea = dimension.width > 0 && dimension.height > 0;
		if (this.hasArea !== hasArea) {
			this.hasArea = hasArea;
			if (this.isVisible()) { this.updateSurface(hasArea); }
		} else {
			this.layoutWebview();
		}
	}

	override dispose(): void {
		this.detach();
		super.dispose();
	}
}
