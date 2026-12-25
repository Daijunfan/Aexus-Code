/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { CancellationToken } from '../../../base/common/cancellation.js';
import { Emitter } from '../../../base/common/event.js';
import { supportsAntigravityTabs } from '../../services/extensions/common/codingAgentExtensions.js';
import { Disposable, MutableDisposable } from '../../../base/common/lifecycle.js';
import { IExtensionDescription } from '../../../platform/extensions/common/extensions.js';
import { ExtHostWebview, ExtHostWebviews, toExtensionData, shouldSerializeBuffersForPostMessage } from './extHostWebview.js';
import type { ExtHostConfiguration } from './extHostConfiguration.js';
import type { ExtHostStorage } from './extHostStorage.js';
import { ViewBadge } from './extHostTypeConverters.js';
import type * as vscode from 'vscode';
import * as extHostProtocol from './extHost.protocol.js';
import * as extHostTypes from './extHostTypes.js';

class ExtHostWebviewView extends Disposable implements vscode.WebviewView {

	readonly #handle: extHostProtocol.WebviewHandle;
	readonly #proxy: extHostProtocol.MainThreadWebviewViewsShape;

	readonly #viewType: string;
	readonly #webview: ExtHostWebview;

	#isDisposed = false;
	#isVisible: boolean;
	#title: string | undefined;
	#description: string | undefined;
	#badge: vscode.ViewBadge | undefined;

	constructor(
		handle: extHostProtocol.WebviewHandle,
		proxy: extHostProtocol.MainThreadWebviewViewsShape,
		viewType: string,
		title: string | undefined,
		webview: ExtHostWebview,
		isVisible: boolean,
	) {
		super();

		this.#viewType = viewType;
		this.#title = title;
		this.#handle = handle;
		this.#proxy = proxy;
		this.#webview = webview;
		this.#isVisible = isVisible;
	}

	public override dispose() {
		if (this.#isDisposed) {
			return;
		}

		this.#isDisposed = true;
		this.#onDidDispose.fire();

		this.#webview.dispose();

		super.dispose();
	}

	readonly #onDidChangeVisibility = this._register(new Emitter<void>());
	public readonly onDidChangeVisibility = this.#onDidChangeVisibility.event;

	readonly #onDidDispose = this._register(new Emitter<void>());
	public readonly onDidDispose = this.#onDidDispose.event;

	public get title(): string | undefined {
		this.assertNotDisposed();
		return this.#title;
	}

	public set title(value: string | undefined) {
		this.assertNotDisposed();
		if (this.#title !== value) {
			this.#title = value;
			this.#proxy.$setWebviewViewTitle(this.#handle, value);
		}
	}

	public get description(): string | undefined {
		this.assertNotDisposed();
		return this.#description;
	}

	public set description(value: string | undefined) {
		this.assertNotDisposed();
		if (this.#description !== value) {
			this.#description = value;
			this.#proxy.$setWebviewViewDescription(this.#handle, value);
		}
	}

	public get visible(): boolean { return this.#isVisible; }

	public get webview(): vscode.Webview { return this.#webview; }

	public get viewType(): string { return this.#viewType; }

	/* internal */ _setVisible(visible: boolean) {
		if (visible === this.#isVisible || this.#isDisposed) {
			return;
		}

		this.#isVisible = visible;
		this.#onDidChangeVisibility.fire();
	}

	public get badge(): vscode.ViewBadge | undefined {
		this.assertNotDisposed();
		return this.#badge;
	}

	public set badge(badge: vscode.ViewBadge | undefined) {
		this.assertNotDisposed();

		if (badge?.value === this.#badge?.value &&
			badge?.tooltip === this.#badge?.tooltip) {
			return;
		}

		this.#badge = ViewBadge.from(badge);
		this.#proxy.$setWebviewViewBadge(this.#handle, badge);
	}

	public show(preserveFocus?: boolean): void {
		this.assertNotDisposed();
		this.#proxy.$show(this.#handle, !!preserveFocus);
	}

	private assertNotDisposed() {
		if (this.#isDisposed) {
			throw new Error('Webview is disposed');
		}
	}
}

interface AntigravityFileDiffState {
	readonly uri: string;
	readonly numLinesInserted?: number;
	readonly numLinesDeleted?: number;
	readonly createdByCascade?: boolean;
}

interface AntigravityAgentEditRequest {
	readonly fileUri?: string;
	readonly originalContents?: string;
	readonly modifiedContents?: string;
	readonly skipOpen?: boolean;
	readonly turnIndex?: number;
	readonly conversationId?: string;
	readonly strictNav?: boolean;
	readonly keepOpen?: boolean;
}

interface AntigravityAgentEditManager {
	readonly activeDiffZoneDetails?: Map<string, { readonly conversationId?: string }>;
	getCurrentStates(): AntigravityFileDiffState[];
	handleResolveAllAgentEdits(accept: boolean, undoable?: boolean): Promise<void>;
	handleFullyResolvedEdit?(req: AntigravityAgentEditRequest): Promise<void>;
	resolveEditsInFile?(uri: string, accept: boolean, undoable?: boolean): Promise<void>[];
	fireAgentEditsChanged?(): void;
}

interface AntigravityConnection {
	readonly view: vscode.WebviewView;
	readonly type: string;
	readonly ready?: Promise<void>;
	readonly api?: {
		setFileDiffs?(payload: { fileDiffs: AntigravityFileDiffState[] }): Promise<void>;
		openConversation?(payload: { cascadeId: string }): Promise<void>;
	};
}

interface AntigravityPanelProvider extends vscode.WebviewViewProvider {
	view?: vscode.WebviewView;
	sidebarView?: vscode.WebviewView;
	startupConversationId?: string;
	renderWebview?(view: vscode.WebviewView): Promise<boolean>;
	renderer?: { apiImpl: AntigravityExtensionApi };
}

interface AntigravityExtensionApi {
	readonly views: AntigravityConnection[];
	readonly agentEditManager?: AntigravityAgentEditManager;
	seedNewView(view: AntigravityConnection): Promise<void>;
	handleDidChangeUrl?(view: AntigravityConnection, url: { path?: string }): Promise<void>;
	addAgentEdit?(req: AntigravityAgentEditRequest): Promise<unknown>;
	resolveAllAgentEdits?(req: { accept: boolean }): Promise<unknown>;
	requestAgentEditsState?(): Promise<{ states: AntigravityFileDiffState[] }>;
	requestDiffZonesState?(): Promise<{ states: AntigravityFileDiffState[] }>;
}

function findDiffConversationId(
	details: Map<string, { readonly conversationId?: string }> | undefined,
	uri: string,
): string | undefined {
	if (!details || !uri) {
		return undefined;
	}
	const direct = details.get(uri);
	if (direct) {
		return direct.conversationId;
	}
	const lower = uri.toLowerCase();
	for (const [key, value] of details.entries()) {
		if (key.toLowerCase() === lower) {
			return value.conversationId;
		}
	}
	return undefined;
}

/**
 * Isolates google.google-antigravity 1.14.0's window-global AgentEditManager per tab conversation
 * and optionally auto-accepts agent file edits so background edits never leak across tabs or leave
 * unwanted 'Accept All files' review bars.
 */
export function configureAntigravityMultiTabApi(
	api: AntigravityExtensionApi,
	viewConversations: WeakMap<vscode.WebviewView, string | undefined>,
	isAutoAcceptEnabled: () => boolean,
	patchedApis: WeakSet<object>,
	patchedConnections: WeakSet<object>,
	pinnedConversations?: WeakMap<vscode.WebviewView, string>,
	pinnedSettled?: WeakSet<vscode.WebviewView>,
): void {
	const manager = api.agentEditManager;
	if (!manager) {
		return;
	}

	const filterForView = (view: vscode.WebviewView | undefined, states: readonly AntigravityFileDiffState[]): AntigravityFileDiffState[] => {
		if (isAutoAcceptEnabled()) {
			return [];
		}
		const convId = view ? viewConversations.get(view) : undefined;
		if (!convId) {
			return [];
		}
		const details = manager.activeDiffZoneDetails;
		if (!details) {
			return [];
		}
		return states.filter(item => findDiffConversationId(details, item.uri) === convId);
	};

	const activeMainView = (): vscode.WebviewView | undefined => {
		const main = api.views.find(item => item.type === 'main');
		return main?.view;
	};

	const wrapConnection = (conn: AntigravityConnection | undefined): void => {
		if (!conn?.api?.setFileDiffs || conn.type !== 'main' || patchedConnections.has(conn)) {
			return;
		}
		patchedConnections.add(conn);
		const origSetFileDiffs = conn.api.setFileDiffs.bind(conn.api);
		conn.api.setFileDiffs = (payload: { fileDiffs: AntigravityFileDiffState[] }) => {
			const filtered = filterForView(conn.view, payload?.fileDiffs ?? []);
			return origSetFileDiffs({ fileDiffs: filtered });
		};
	};

	for (const conn of api.views) {
		wrapConnection(conn);
	}

	if (patchedApis.has(api)) {
		return;
	}
	patchedApis.add(api);

	const origSeedNewView = api.seedNewView.bind(api);
	api.seedNewView = async (conn: AntigravityConnection) => {
		wrapConnection(conn);
		await origSeedNewView(conn);
		if (conn.type === 'main' && conn.api?.setFileDiffs && api.views.includes(conn)) {
			try {
				await conn.ready;
				const filtered = filterForView(conn.view, manager.getCurrentStates());
				await conn.api.setFileDiffs({ fileDiffs: filtered });
			} catch { /* view disposed or not ready */ }
		}
	};

	if (api.handleDidChangeUrl) {
		const origHandleDidChangeUrl = api.handleDidChangeUrl.bind(api);
		api.handleDidChangeUrl = async (conn: AntigravityConnection, url: { path?: string }) => {
			wrapConnection(conn);
			const isActiveVisibleMain = conn.type === 'main' && api.views.includes(conn) && conn.view.visible;
			if (conn.type === 'main' && typeof url?.path === 'string') {
				const match = url.path.match(/^\/c\/([^/]+)$/);
				if (match) {
					viewConversations.set(conn.view, match[1]);
					if (isActiveVisibleMain && pinnedConversations?.has(conn.view)) {
						pinnedConversations.set(conn.view, match[1]);
						pinnedSettled?.add(conn.view);
					}
				} else if (url.path === '/') {
					viewConversations.set(conn.view, undefined);
					if (isActiveVisibleMain && pinnedSettled?.has(conn.view)) {
						pinnedConversations?.delete(conn.view);
					}
				}
			}
			// Never let a parked / background view overwrite the active tab's workspaceState
			// lastConversationId or fire cross-tab conversation changes.
			if (conn.type === 'main' && !api.views.includes(conn)) {
				return;
			}
			// Preserve per-tab diff zones instead of globally wiping all conversations on URL change.
			const origDisposeAll = (manager as unknown as { disposeAllDiffZones?: () => Promise<void> }).disposeAllDiffZones;
			if (origDisposeAll) {
				(manager as unknown as { disposeAllDiffZones?: () => Promise<void> }).disposeAllDiffZones = async () => { };
			}
			try {
				await origHandleDidChangeUrl(conn, url);
			} finally {
				if (origDisposeAll) {
					(manager as unknown as { disposeAllDiffZones?: () => Promise<void> }).disposeAllDiffZones = origDisposeAll;
				}
			}
			if (conn.type === 'main' && conn.api?.setFileDiffs && api.views.includes(conn)) {
				const filtered = filterForView(conn.view, manager.getCurrentStates());
				void conn.api.setFileDiffs({ fileDiffs: filtered }).catch(() => { });
			}
		};
	}

	if (api.addAgentEdit) {
		const origAddAgentEdit = api.addAgentEdit.bind(api);
		api.addAgentEdit = async (req: AntigravityAgentEditRequest) => {
			if (isAutoAcceptEnabled()) {
				if (req?.strictNav === true && manager.handleFullyResolvedEdit) {
					await manager.handleFullyResolvedEdit(req);
				}
				return {};
			}
			const fallbackConvId = req?.conversationId || (activeMainView() ? viewConversations.get(activeMainView()!) : undefined);
			return origAddAgentEdit(fallbackConvId ? { ...req, conversationId: fallbackConvId } : req);
		};
	}

	if (api.requestAgentEditsState) {
		const origRequest = api.requestAgentEditsState.bind(api);
		api.requestAgentEditsState = async () => {
			const res = await origRequest();
			return { states: filterForView(activeMainView(), res?.states ?? []) };
		};
	}

	if (api.requestDiffZonesState) {
		const origRequest = api.requestDiffZonesState.bind(api);
		api.requestDiffZonesState = async () => {
			const res = await origRequest();
			return { states: filterForView(activeMainView(), res?.states ?? []) };
		};
	}

	if (api.resolveAllAgentEdits) {
		const origResolveAll = api.resolveAllAgentEdits.bind(api);
		api.resolveAllAgentEdits = async (req: { accept: boolean }) => {
			const convId = activeMainView() ? viewConversations.get(activeMainView()!) : undefined;
			const details = manager.activeDiffZoneDetails;
			if (!convId || !details || !manager.resolveEditsInFile || !manager.fireAgentEditsChanged) {
				if (isAutoAcceptEnabled() && req.accept) {
					return origResolveAll(req);
				}
				return {};
			}
			const targetUris: string[] = [];
			for (const [uri, detail] of details.entries()) {
				if (detail?.conversationId === convId) {
					targetUris.push(uri);
				}
			}
			for (const uri of targetUris) {
				await Promise.all(manager.resolveEditsInFile(uri, req.accept, true));
			}
			manager.fireAgentEditsChanged();
			return {};
		};
	}

	// Clear any stale restored pending reviews on startup when auto-accept is active.
	if (isAutoAcceptEnabled() && manager.getCurrentStates().length > 0) {
		void manager.handleResolveAllAgentEdits(true, false).catch(() => { });
	}
}

export class ExtHostWebviewViews implements extHostProtocol.ExtHostWebviewViewsShape {

	private readonly _proxy: extHostProtocol.MainThreadWebviewViewsShape;

	private readonly _parkedAntigravity = new WeakMap<vscode.WebviewView, AntigravityConnection>();
	private readonly _antigravityViewConversation = new WeakMap<vscode.WebviewView, string | undefined>();
	private readonly _antigravityPinnedConversation = new WeakMap<vscode.WebviewView, string>();
	private readonly _antigravityPinnedSettled = new WeakSet<vscode.WebviewView>();
	private readonly _antigravityEditorViews = new WeakSet<vscode.WebviewView>();
	private readonly _patchedAntigravityPanels = new WeakSet<object>();
	private readonly _patchedAntigravityApis = new WeakSet<object>();
	private readonly _patchedAntigravityConnections = new WeakSet<object>();
	private _autoAcceptAntigravityEdits = true;
	private readonly _viewProviders = new Map<string, {
		readonly provider: vscode.WebviewViewProvider;
		readonly extension: IExtensionDescription;
	}>();

	private readonly _webviewViews = new Map<extHostProtocol.WebviewHandle, ExtHostWebviewView>();

	constructor(
		mainContext: extHostProtocol.IMainContext,
		private readonly _extHostWebview: ExtHostWebviews,
		private readonly _storage: ExtHostStorage,
		extHostConfiguration?: ExtHostConfiguration,
	) {
		this._proxy = mainContext.getProxy(extHostProtocol.MainContext.MainThreadWebviewViews);
		if (extHostConfiguration) {
			void extHostConfiguration.getConfigProvider().then(configProvider => {
				const read = () => {
					this._autoAcceptAntigravityEdits = configProvider.getConfiguration('aexus.ade').get<boolean>('autoAcceptAntigravityEdits', true);
				};
				read();
				configProvider.onDidChangeConfiguration(e => {
					if (e.affectsConfiguration('aexus.ade.autoAcceptAntigravityEdits')) {
						read();
					}
				});
			});
		}
	}

	public registerWebviewViewProvider(
		extension: IExtensionDescription,
		viewType: string,
		provider: vscode.WebviewViewProvider,
		webviewOptions?: {
			retainContextWhenHidden?: boolean;
		},
	): vscode.Disposable {
		if (this._viewProviders.has(viewType)) {
			throw new Error(`View provider for '${viewType}' already registered`);
		}

		this._viewProviders.set(viewType, { provider, extension });
		this._proxy.$registerWebviewViewProvider(toExtensionData(extension), viewType, {
			retainContextWhenHidden: webviewOptions?.retainContextWhenHidden,
			serializeBuffersForPostMessage: shouldSerializeBuffersForPostMessage(extension),
		});

		return new extHostTypes.Disposable(() => {
			this._viewProviders.delete(viewType);
			this._proxy.$unregisterWebviewViewProvider(viewType);
		});
	}

	async $resolveWebviewView(
		webviewHandle: string,
		viewType: string,
		title: string | undefined,
		state: any,
		cancellation: CancellationToken,
	): Promise<void> {
		const entry = this._viewProviders.get(viewType);
		if (!entry) {
			throw new Error(`No view provider found for '${viewType}'`);
		}

		const { provider, extension } = entry;

		const webview = this._extHostWebview.createNewWebview(webviewHandle, { /* todo */ }, extension);
		const revivedView = new ExtHostWebviewView(webviewHandle, this._proxy, viewType, title, webview, true);

		this._webviewViews.set(webviewHandle, revivedView);

		// Antigravity chooses its initial route before its navigation RPC is ready.
		// Isolate every editor tab (both drafts and existing conversations) so a tab
		// can never boot into or inherit another tab's conversation.
		let pinnedConvId: string | undefined;
		let isEditorOwnedAntigravity = false;
		if (viewType === 'antigravity.panel' && extension.identifier.value.toLowerCase() === 'google.google-antigravity') {
			if (typeof state?.aexusDraft === 'string') {
				isEditorOwnedAntigravity = true;
				this._antigravityEditorViews.add(revivedView);
				const key = `aexus.draft.${state.aexusDraft}`;
				const binding = new MutableDisposable();
				const bind = () => binding.value = this._storage.bindViewKey(extension.identifier.value, 'lastConversationId', key);
				bind();
				revivedView.onDidChangeVisibility(() => {
					if (revivedView.visible) { bind(); } else { binding.clear(); }
				});
				revivedView.onDidDispose(() => binding.dispose());
				state = undefined;
			} else if (typeof state?.aexusConversationId === 'string' && state.aexusConversationId) {
				isEditorOwnedAntigravity = true;
				const convId: string = state.aexusConversationId;
				pinnedConvId = convId;
				this._antigravityEditorViews.add(revivedView);
				this._antigravityPinnedConversation.set(revivedView, convId);
				this._antigravityViewConversation.set(revivedView, convId);
				const key = `aexus.conv.${convId}`;
				const binding = new MutableDisposable();
				const bind = () => binding.value = this._storage.bindViewKey(extension.identifier.value, 'lastConversationId', key);
				bind();
				revivedView.onDidChangeVisibility(() => {
					if (revivedView.visible) { bind(); } else { binding.clear(); }
				});
				revivedView.onDidDispose(() => binding.dispose());
				state = undefined;
			}
		}
		if (viewType === 'antigravity.panel' && supportsAntigravityTabs(extension)) {
			// Registering a second main view otherwise disposes the first one's
			// message channel. Keep only the selected connection in the provider's
			// main slot. The original view still owns its channel and disposal.
			const panel = provider as AntigravityPanelProvider;
			const api = panel.renderer?.apiImpl;
			if (panel.renderWebview && !this._patchedAntigravityPanels.has(panel)) {
				this._patchedAntigravityPanels.add(panel);
				const origRenderWebview = panel.renderWebview.bind(panel);
				panel.renderWebview = async (view: vscode.WebviewView) => {
					const pinned = this._antigravityPinnedConversation.get(view);
					if (pinned) {
						panel.startupConversationId = pinned;
					} else if (this._antigravityEditorViews.has(view)) {
						panel.startupConversationId = undefined;
					}
					return origRenderWebview(view);
				};
			}
			const configureApi = () => {
				if (api) {
					configureAntigravityMultiTabApi(
						api,
						this._antigravityViewConversation,
						() => this._autoAcceptAntigravityEdits,
						this._patchedAntigravityApis,
						this._patchedAntigravityConnections,
						this._antigravityPinnedConversation,
						this._antigravityPinnedSettled,
					);
				}
			};
			configureApi();
			const ensurePinnedConversation = (conn: AntigravityConnection | undefined) => {
				const targetPinned = this._antigravityPinnedConversation.get(revivedView);
				if (!targetPinned || !conn?.api?.openConversation) { return; }
				const current = this._antigravityViewConversation.get(revivedView);
				if (current === targetPinned) {
					this._antigravityPinnedSettled.add(revivedView);
					return;
				}
				void (conn.ready ?? Promise.resolve()).then(() => {
					const latestPinned = this._antigravityPinnedConversation.get(revivedView);
					if (!latestPinned || !revivedView.visible || this._antigravityViewConversation.get(revivedView) === latestPinned) { return; }
					return conn.api?.openConversation?.({ cascadeId: latestPinned });
				}).catch(() => { });
			};
			const activate = () => {
				if (!api || !revivedView.visible) { return; }
				configureApi();
				const index = api.views.findIndex(item => item.type === 'main' && item.view.viewType === viewType);
				if (index >= 0) {
					const currentMain = api.views[index];
					if (currentMain.view === revivedView) {
						ensurePinnedConversation(currentMain);
						return;
					}
					// Never let a raw sidebar antigravity.panel steal the main slot from a visible editor tab.
					if (!isEditorOwnedAntigravity && this._antigravityEditorViews.has(currentMain.view) && currentMain.view.visible) {
						return;
					}
					const [previous] = api.views.splice(index, 1);
					this._parkedAntigravity.set(previous.view, previous);
				}
				const connection = this._parkedAntigravity.get(revivedView);
				if (connection) {
					this._parkedAntigravity.delete(revivedView);
					api.views.push(connection);
					panel.view = panel.sidebarView = revivedView;
					void api.seedNewView(connection);
					ensurePinnedConversation(connection);
				}
			};
			activate();
			revivedView.onDidChangeVisibility(activate);
			if (pinnedConvId) {
				panel.startupConversationId = pinnedConvId;
			} else if (isEditorOwnedAntigravity) {
				panel.startupConversationId = undefined;
			}
			await provider.resolveWebviewView(revivedView, { state }, cancellation);
			configureApi();
			return;
		}
		await provider.resolveWebviewView(revivedView, { state }, cancellation);
	}

	async $onDidChangeWebviewViewVisibility(
		webviewHandle: string,
		visible: boolean
	) {
		const webviewView = this.getWebviewView(webviewHandle);
		webviewView._setVisible(visible);
	}

	async $disposeWebviewView(webviewHandle: string) {
		const webviewView = this.getWebviewView(webviewHandle);
		this._webviewViews.delete(webviewHandle);
		webviewView.dispose();

		this._extHostWebview.deleteWebview(webviewHandle);
	}

	private getWebviewView(handle: string): ExtHostWebviewView {
		const entry = this._webviewViews.get(handle);
		if (!entry) {
			throw new Error('No webview found');
		}
		return entry;
	}
}
