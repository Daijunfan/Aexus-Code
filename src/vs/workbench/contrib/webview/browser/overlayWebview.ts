/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { getWindow, getWindowById } from '../../../../base/browser/dom.js';
import { IMouseWheelEvent } from '../../../../base/browser/mouseEvent.js';
import { OverlayLayoutElement } from '../../../../base/browser/overlayLayoutElement.js';
import { CodeWindow } from '../../../../base/browser/window.js';
import { Emitter } from '../../../../base/common/event.js';
import { Disposable, DisposableStore, MutableDisposable, toDisposable } from '../../../../base/common/lifecycle.js';
import { autorun, observableValue } from '../../../../base/common/observable.js';
import { URI } from '../../../../base/common/uri.js';
import { generateUuid } from '../../../../base/common/uuid.js';
import { IContextKey, IContextKeyService, IScopedContextKeyService } from '../../../../platform/contextkey/common/contextkey.js';
import { ExtensionIdentifier } from '../../../../platform/extensions/common/extensions.js';
import { isKnownCodingAgentId } from '../../../services/extensions/common/codingAgentExtensions.js';
import { IWorkbenchLayoutService } from '../../../services/layout/browser/layoutService.js';
import { IOverlayWebview, IWebview, IWebviewElement, IWebviewService, KEYBINDING_CONTEXT_WEBVIEW_FIND_WIDGET_ENABLED, KEYBINDING_CONTEXT_WEBVIEW_FIND_WIDGET_VISIBLE, WebviewContentOptions, WebviewExtensionDescription, WebviewInitInfo, WebviewMessageReceivedEvent, WebviewOptions } from './webview.js';

/**
 * Webview that is absolutely positioned over another element and that can
 * creates and destroys an underlying webview as needed.
 *
 * Absolutely positioning is needed because webviews (iframes) cannot be re-parented without losing their state.
 * This means that webviews are always placed on a top level and then moved over
 * the element they are anchored to so they visually look like they are part of the original layout.
 */
export class OverlayWebview extends Disposable implements IOverlayWebview {

	private _isFirstLoad = true;
	private readonly _firstLoadPendingMessages = new Set<{ readonly message: unknown; readonly transfer?: readonly ArrayBuffer[]; readonly resolve: (value: boolean) => void }>();
	private readonly _webview = this._register(new MutableDisposable<IWebviewElement>());
	private readonly _webviewEvents = this._register(new DisposableStore());

	private _html = '';
	private readonly _onDidChangeHtml = this._register(new Emitter<string>());
	public readonly onDidChangeHtml = this._onDidChangeHtml.event;
	public get currentHtml(): string { return this._html; }
	private _title: string | undefined;
	private _initialScrollProgress: number = 0;
	private _state: string | undefined = undefined;

	private _extension: WebviewExtensionDescription | undefined;
	private _contentOptions: WebviewContentOptions;
	private _options: WebviewOptions;

	private _owner: unknown = undefined;

	private _windowId: number | undefined = undefined;
	private get window() { return getWindowById(this._windowId, true).window; }

	private readonly _scopedContextKeyService = this._register(new MutableDisposable<IScopedContextKeyService>());
	private _findWidgetVisible: IContextKey<boolean> | undefined;
	private _findWidgetEnabled: IContextKey<boolean> | undefined;
	private _shouldShowFindWidgetOnRestore = false;

	public readonly providedViewType?: string;

	public origin: string;

	private _overlayLayout: OverlayLayoutElement | undefined;

	private _anchorState: { readonly anchorElement: HTMLElement; readonly clippingContainer?: HTMLElement } | undefined;
	private _lastAgentBounds: DOMRect | undefined;
	private _outerEdgePart: Element | undefined;
	private readonly _outerEdgeObserver = this._register(new MutableDisposable());

	public constructor(
		initInfo: WebviewInitInfo,
		@IWorkbenchLayoutService private readonly _layoutService: IWorkbenchLayoutService,
		@IWebviewService private readonly _webviewService: IWebviewService,
		@IContextKeyService private readonly _baseContextKeyService: IContextKeyService,
	) {
		super();

		this.providedViewType = initInfo.providedViewType;
		this.origin = initInfo.origin ?? generateUuid();

		this._title = initInfo.title;
		this._extension = initInfo.extension;
		this._options = initInfo.options;
		this._contentOptions = initInfo.contentOptions;
		(this as unknown as Record<symbol, unknown>)[Symbol.for('aexus.codexStripPendingNav')] = () => this._stripPendingNavigateToRouteMessages();
	}

	public get hasMountedWebview(): boolean {
		return Boolean(this._webview.value);
	}

	public get frameName(): string | undefined {
		return this._webview.value?.id;
	}

	public get lastInteractionAt(): number | undefined {
		return this._webview.value?.lastInteractionAt;
	}

	public get isFocused() {
		return !!this._webview.value?.isFocused;
	}

	private _isDisposed = false;

	private readonly _onDidDispose = this._register(new Emitter<void>());
	public readonly onDidDispose = this._onDidDispose.event;

	override dispose() {
		if (this._isDisposed) {
			return;
		}
		this._isDisposed = true;

		// Synchronously detach listeners, MutationObserver, and scoped context keys so nothing
		// can fire on a closing overlay while the workbench updates tabs and paints the next editor.
		this._webviewEvents.clear();
		this._outerEdgeObserver.clear();
		this._outerEdgePart = undefined;
		this._scopedContextKeyService.clear();
		this._owner = undefined;

		for (const msg of this._firstLoadPendingMessages) {
			msg.resolve(false);
		}
		this._firstLoadPendingMessages.clear();

		const layout = this._overlayLayout;
		this._overlayLayout = undefined;
		const shouldDeferTeardown = Boolean(layout?.root.isConnected && this._webview.value);
		let deferredWebview: IWebviewElement | undefined;
		if (layout) {
			const content = layout.content;
			content.style.display = 'none';
			content.style.visibility = 'hidden';
			content.style.pointerEvents = 'none';
			content.inert = true;
		}
		if (shouldDeferTeardown) {
			deferredWebview = this._webview.clearAndLeak();
		}

		this._onDidDispose.fire();

		super.dispose();

		if (shouldDeferTeardown) {
			const targetWindow = getWindow(layout!.root);
			targetWindow.setTimeout(() => {
				try { layout?.dispose(); } catch { /* ignore */ }
				try { deferredWebview?.dispose(); } catch { /* ignore */ }
			}, 0);
		} else {
			layout?.dispose();
		}
	}

	public get container(): HTMLElement {
		if (this._isDisposed) {
			throw new Error(`OverlayWebview has been disposed`);
		}

		return this.overlayLayout.content;
	}

	private get overlayLayout() {
		if (!this._overlayLayout) {
			this._overlayLayout = new OverlayLayoutElement();
			this._overlayLayout.content.style.visibility = 'hidden';

			// Marker used by floating panels (Modern UI) CSS to round the overlay content (and
			// the iframe it directly hosts) to the card's rounded corners. See `floatingPanels.css`.
			this._overlayLayout.content.classList.add('webview-overlay-content');

			// Webviews cannot be reparented in the dom as it will destroy their contents.
			// Mount them to a high level node to avoid this depending on the active container.
			const root = this._layoutService.getContainer(this.window);
			root.appendChild(this._overlayLayout.root);
		}

		return this._overlayLayout;
	}

	public claim(owner: unknown, targetWindow: CodeWindow, scopedContextKeyService: IContextKeyService | undefined) {
		if (this._isDisposed) {
			return;
		}

		const oldOwner = this._owner;

		if (this._windowId !== targetWindow.vscodeWindowId) {
			const isCrossWindowRemount = Boolean(this._webview.value || this._windowId !== undefined);
			// moving to a new window
			this.release(oldOwner);
			// since we are moving to a new window, we need to dispose the webview and recreate
			this._webview.clear();
			this._webviewEvents.clear();
			this._overlayLayout?.dispose();
			this._overlayLayout = undefined;
			if (isCrossWindowRemount) {
				this._resetCodexNavigationState();
			}
		}

		this._owner = owner;
		this._windowId = targetWindow.vscodeWindowId;
		this._show(targetWindow);

		if (this._anchorState) {
			this.setAnchorElement(this._anchorState.anchorElement, this._anchorState.clippingContainer);
		}

		if (oldOwner !== owner) {
			const contextKeyService = (scopedContextKeyService || this._baseContextKeyService);

			// Explicitly clear before creating the new context.
			// Otherwise we create the new context while the old one is still around
			this._scopedContextKeyService.clear();
			this._scopedContextKeyService.value = contextKeyService.createScoped(this.container);

			const wasFindVisible = this._findWidgetVisible?.get();
			this._findWidgetVisible?.reset();
			this._findWidgetVisible = KEYBINDING_CONTEXT_WEBVIEW_FIND_WIDGET_VISIBLE.bindTo(contextKeyService);
			this._findWidgetVisible.set(!!wasFindVisible);

			this._findWidgetEnabled?.reset();
			this._findWidgetEnabled = KEYBINDING_CONTEXT_WEBVIEW_FIND_WIDGET_ENABLED.bindTo(contextKeyService);
			this._findWidgetEnabled.set(!!this.options.enableFindWidget);

			this._webview.value?.setContextKeyService(this._scopedContextKeyService.value);
		}
	}

	public release(owner: unknown) {
		if (this._owner !== owner) {
			return;
		}

		this._scopedContextKeyService.clear();
		this._outerEdgeObserver.clear();
		this._outerEdgePart = undefined;

		this._owner = undefined;
		if (this._overlayLayout) {
			const content = this._overlayLayout.content;
			content.style.visibility = 'hidden';
			content.style.pointerEvents = 'none';
			content.inert = true;
			// An unmounted anchor has no size. A 0x0 viewport makes native
			// virtual lists drop their scroll anchor and remeasure the history.
			if (this._options.retainContextWhenHidden && this._lastAgentBounds) {
				content.style.minWidth = this._lastAgentBounds.width + 'px';
				content.style.minHeight = this._lastAgentBounds.height + 'px';
			}
		}

		if (this._options.retainContextWhenHidden) {
			// https://github.com/microsoft/vscode/issues/157424
			// We need to record the current state when retaining context so we can try to showFind() when showing webview again
			this._shouldShowFindWidgetOnRestore = !!this._findWidgetVisible?.get();
			// A hidden webview must not reactivate the editor group we just left.
			this.hideFind(false, false);
		} else {
			this._webview.clear();
			this._webviewEvents.clear();
		}
	}

	public setAnchorElement(anchorElement: HTMLElement, clippingContainer?: HTMLElement) {
		this._anchorState = { anchorElement, clippingContainer };
		// Force the overlay layout to be created if it doesn't exist
		this.overlayLayout.setAnchorElement(anchorElement, { clippingContainer });

		const part = anchorElement.closest('.part');
		this._syncOuterEdgeClasses(part);

		if (part !== this._outerEdgePart) {
			this._outerEdgeObserver.clear();
			this._outerEdgePart = part ?? undefined;

			if (part) {
				const observer = new (getWindow(part).MutationObserver)(() => this._syncOuterEdgeClasses(part));
				observer.observe(part, { attributes: true, attributeFilter: ['class'] });
				this._outerEdgeObserver.value = toDisposable(() => observer.disconnect());
			}
		}
	}

	private _syncOuterEdgeClasses(part: Element | null): void {
		this.overlayLayout.content.classList.toggle('webview-overlay-modal', part?.classList.contains('modal-editor-part') ?? false);
		const anchorBounds = this._anchorState?.anchorElement.getBoundingClientRect();
		if (anchorBounds?.width && anchorBounds.height && this._extension && isKnownCodingAgentId(this._extension.id)) {
			this._lastAgentBounds = anchorBounds;
		}
		const partBounds = part?.getBoundingClientRect();
		const contentBounds = part && partBounds ? {
			left: partBounds.left + part.clientLeft,
			top: partBounds.top + part.clientTop,
			right: partBounds.left + part.clientLeft + part.clientWidth,
			bottom: partBounds.top + part.clientTop + part.clientHeight,
		} : undefined;

		for (const edge of ['left', 'right', 'top', 'bottom'] as const) {
			const isOuterEdge = !!anchorBounds && !!contentBounds
				&& Math.abs(anchorBounds[edge] - contentBounds[edge]) <= 1
				&& (part?.classList.contains(`floating-part-outer-${edge}`)
					|| part?.classList.contains(`floating-editor-outer-${edge}`)
					|| false);
			this.overlayLayout.content.classList.toggle(`webview-overlay-outer-${edge}`, isOuterEdge);
		}
	}

	private _show(targetWindow: CodeWindow) {
		if (this._isDisposed) {
			throw new Error('OverlayWebview is disposed');
		}

		if (!this._webview.value) {
			const webview = this._webviewService.createWebviewElement({
				providedViewType: this.providedViewType,
				origin: this.origin,
				title: this._title,
				options: this._options,
				contentOptions: this._contentOptions,
				extension: this.extension,
			});
			this._webview.value = webview;
			webview.state = this._state;

			if (this._scopedContextKeyService.value) {
				this._webview.value.setContextKeyService(this._scopedContextKeyService.value);
			}

			if (this._html) {
				webview.setHtml(this._html);
			}

			if (this._options.tryRestoreScrollPosition) {
				webview.initialScrollProgress = this._initialScrollProgress;
			}

			this._findWidgetEnabled?.set(!!this.options.enableFindWidget);

			webview.mountTo(this.container, targetWindow);

			// Forward events from inner webview to outer listeners
			this._webviewEvents.clear();
			this._webviewEvents.add(webview.onDidFocus(() => { this._onDidFocus.fire(); }));
			this._webviewEvents.add(webview.onDidBlur(() => { this._onDidBlur.fire(); }));
			this._webviewEvents.add(webview.onDidClickLink(x => { this._onDidClickLink.fire(x); }));
			this._webviewEvents.add(webview.onMessage(x => { this._onMessage.fire(x); }));
			this._webviewEvents.add(webview.onDidPostMessage(x => {
				if (this._onDidPostMessage.hasListeners()) {
					this._onDidPostMessage.fire(x);
				}
			}));
			this._webviewEvents.add(webview.onMissingCsp(x => { this._onMissingCsp.fire(x); }));
			this._webviewEvents.add(webview.onDidWheel(x => { this._onDidWheel.fire(x); }));
			this._webviewEvents.add(webview.onFatalError(x => { this._onFatalError.fire(x); }));
			this._webviewEvents.add(autorun(reader => {
				this.intrinsicContentSize.set(reader.readObservable(webview.intrinsicContentSize), undefined, undefined);
			}));

			this._webviewEvents.add(webview.onDidScroll(x => {
				this._initialScrollProgress = x.scrollYPercentage;
				this._onDidScroll.fire(x);
			}));

			this._webviewEvents.add(webview.onDidUpdateState(state => {
				this._state = state;
				this._onDidUpdateState.fire(state);
			}));

			if (this._isFirstLoad) {
				this._firstLoadPendingMessages.forEach(async msg => {
					msg.resolve(await webview.postMessage(msg.message, msg.transfer));
				});
			}
			this._isFirstLoad = false;
			this._firstLoadPendingMessages.clear();
		}

		// https://github.com/microsoft/vscode/issues/157424
		if (this.options.retainContextWhenHidden && this._shouldShowFindWidgetOnRestore) {
			this.showFind(false);
			// Reset
			this._shouldShowFindWidgetOnRestore = false;
		}

		if (this._overlayLayout) {
			const content = this._overlayLayout.content;
			content.style.display = '';
			content.style.pointerEvents = '';
			content.inert = false;
			if (this._lastAgentBounds) {
				content.style.minWidth = content.style.minHeight = '';
			}
			content.style.visibility = 'visible';
		}
	}

	public setHtml(html: string) {
		this._html = html;
		this._withWebview(webview => webview.setHtml(html));
		this._onDidChangeHtml.fire(html);
	}

	public setTitle(title: string) {
		this._title = title;
		this._withWebview(webview => webview.setTitle(title));
	}

	public get initialScrollProgress(): number { return this._initialScrollProgress; }
	public set initialScrollProgress(value: number) {
		this._initialScrollProgress = value;
		this._withWebview(webview => webview.initialScrollProgress = value);
	}

	public get state(): string | undefined { return this._state; }
	public set state(value: string | undefined) {
		this._state = value;
		this._withWebview(webview => webview.state = value);
	}

	public get extension(): WebviewExtensionDescription | undefined { return this._extension; }
	public set extension(value: WebviewExtensionDescription | undefined) {
		this._extension = value;
		this._withWebview(webview => webview.extension = value);
	}

	public get options(): WebviewOptions { return this._options; }
	public set options(value: WebviewOptions) { this._options = { customClasses: this._options.customClasses, ...value }; }

	public get contentOptions(): WebviewContentOptions { return this._contentOptions; }
	public set contentOptions(value: WebviewContentOptions) {
		this._contentOptions = value;
		this._withWebview(webview => webview.contentOptions = value);
	}

	public set localResourcesRoot(resources: URI[]) {
		this._withWebview(webview => webview.localResourcesRoot = resources);
	}

	private readonly _onDidFocus = this._register(new Emitter<void>());
	public readonly onDidFocus = this._onDidFocus.event;

	private readonly _onDidBlur = this._register(new Emitter<void>());
	public readonly onDidBlur = this._onDidBlur.event;

	private readonly _onDidClickLink = this._register(new Emitter<string>());
	public readonly onDidClickLink = this._onDidClickLink.event;

	private readonly _onDidScroll = this._register(new Emitter<{ readonly scrollYPercentage: number }>());
	public readonly onDidScroll = this._onDidScroll.event;

	private readonly _onDidUpdateState = this._register(new Emitter<string | undefined>());
	public readonly onDidUpdateState = this._onDidUpdateState.event;

	private readonly _onMessage = this._register(new Emitter<WebviewMessageReceivedEvent>());
	public readonly onMessage = this._onMessage.event;

	private readonly _onDidPostMessage = this._register(new Emitter<unknown>());
	public readonly onDidPostMessage = this._onDidPostMessage.event;

	private readonly _onMissingCsp = this._register(new Emitter<ExtensionIdentifier>());
	public readonly onMissingCsp = this._onMissingCsp.event;

	private readonly _onDidWheel = this._register(new Emitter<IMouseWheelEvent>());
	public readonly onDidWheel = this._onDidWheel.event;

	private readonly _onFatalError = this._register(new Emitter<{ readonly message: string }>());
	public onFatalError = this._onFatalError.event;

	public readonly intrinsicContentSize = observableValue<{ readonly width: number; readonly height: number } | undefined>('WebviewIntrinsicContentSize', undefined);

	private _stripPendingNavigateToRouteMessages(): void {
		for (const entry of Array.from(this._firstLoadPendingMessages)) {
			if (entry.message && typeof entry.message === 'object' && (entry.message as { readonly type?: unknown }).type === 'navigate-to-route') {
				this._firstLoadPendingMessages.delete(entry);
				entry.resolve(false);
			}
		}
	}

	public async postMessage(message: unknown, transfer?: readonly ArrayBuffer[]): Promise<boolean> {
		if (this._webview.value) {
			return this._webview.value.postMessage(message, transfer);
		}

		if (this._isFirstLoad) {
			if (message && typeof message === 'object' && (message as { readonly type?: unknown }).type === 'navigate-to-route') {
				this._stripPendingNavigateToRouteMessages();
			}
			let resolve: (x: boolean) => void;
			const p = new Promise<boolean>(r => resolve = r);
			this._firstLoadPendingMessages.add({ message, transfer, resolve: resolve! });
			return p;
		}

		return false;
	}

	private _resetCodexNavigationState(): void {
		const tracked = this as unknown as Record<symbol, unknown>;
		const pending = tracked[Symbol.for('aexus.codexPendingNav')] as { dispose?(): void } | undefined;
		pending?.dispose?.();
		tracked[Symbol.for('aexus.codexPendingNav')] = undefined;
		tracked[Symbol.for('aexus.codexWebviewReady')] = false;
		this._stripPendingNavigateToRouteMessages();
	}

	focus(): void { this._webview.value?.focus(); }
	reload(): void {
		this._resetCodexNavigationState();
		this._webview.value?.reload();
	}
	selectAll(): void { this._webview.value?.selectAll(); }
	copy(): void { this._webview.value?.copy(); }
	paste(): void { this._webview.value?.paste(); }
	cut(): void { this._webview.value?.cut(); }
	undo(): void { this._webview.value?.undo(); }
	redo(): void { this._webview.value?.redo(); }

	showFind(animated = true) {
		if (this._webview.value) {
			this._webview.value.showFind(animated);
			this._findWidgetVisible?.set(true);
		}
	}

	hideFind(animated = true, restoreFocus = true) {
		this._findWidgetVisible?.reset();
		this._webview.value?.hideFind(animated, restoreFocus);
	}

	runFindAction(previous: boolean): void { this._webview.value?.runFindAction(previous); }

	private _withWebview(f: (webview: IWebview) => void): void {
		if (this._webview.value) {
			f(this._webview.value);
		}
	}

	windowDidDragStart() {
		this._webview.value?.windowDidDragStart();
	}

	windowDidDragEnd() {
		this._webview.value?.windowDidDragEnd();
	}

	setContextKeyService(contextKeyService: IContextKeyService) {
		this._webview.value?.setContextKeyService(contextKeyService);
	}
}
