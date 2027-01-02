/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { getZoomFactor, onDidChangeZoomLevel } from '../../../../base/browser/browser.js';
import { $, append, Dimension, getWindow } from '../../../../base/browser/dom.js';
import { CancellationToken } from '../../../../base/common/cancellation.js';
import { Codicon } from '../../../../base/common/codicons.js';
import { Disposable, DisposableStore, IReference, MutableDisposable, ReferenceCollection, toDisposable } from '../../../../base/common/lifecycle.js';
import { URI } from '../../../../base/common/uri.js';
import { generateUuid } from '../../../../base/common/uuid.js';
import { ILanguageService } from '../../../../editor/common/languages/language.js';
import { IModelService } from '../../../../editor/common/services/model.js';
import { ITextModelService } from '../../../../editor/common/services/resolverService.js';
import { localize, localize2 } from '../../../../nls.js';
import { Action2, MenuId, registerAction2 } from '../../../../platform/actions/common/actions.js';
import { BrowserViewStorageScope, IBrowserViewService, ipcBrowserViewChannelName } from '../../../../platform/browserView/common/browserView.js';
import { ProxyChannel } from '../../../../base/parts/ipc/common/ipc.js';
import { CommandsRegistry, ICommandService } from '../../../../platform/commands/common/commands.js';
import { IEditorOptions } from '../../../../platform/editor/common/editor.js';
import { SyncDescriptor } from '../../../../platform/instantiation/common/descriptors.js';
import { IInstantiationService, ServicesAccessor } from '../../../../platform/instantiation/common/instantiation.js';
import { IMainProcessService } from '../../../../platform/ipc/common/mainProcessService.js';
import { INotificationService } from '../../../../platform/notification/common/notification.js';
import { Registry } from '../../../../platform/registry/common/platform.js';
import { IStorageService } from '../../../../platform/storage/common/storage.js';
import { ITelemetryService } from '../../../../platform/telemetry/common/telemetry.js';
import { ColorScheme } from '../../../../platform/theme/common/theme.js';
import { IThemeService } from '../../../../platform/theme/common/themeService.js';
import { IWebviewManagerService } from '../../../../platform/webview/common/webviewManagerService.js';
import { IWorkbenchContribution, registerWorkbenchContribution2, WorkbenchPhase } from '../../../common/contributions.js';
import { EditorPaneDescriptor, IEditorPaneRegistry } from '../../../browser/editor.js';
import { EditorPane } from '../../../browser/parts/editor/editorPane.js';
import { ActiveEditorContext } from '../../../common/contextkeys.js';
import { EditorExtensions, IEditorFactoryRegistry, IEditorOpenContext, IEditorPane, IEditorSerializer } from '../../../common/editor.js';
import { EditorInput } from '../../../common/editor/editorInput.js';
import { IEditorGroup, IEditorGroupsService } from '../../../services/editor/common/editorGroupsService.js';
import { IEditorService } from '../../../services/editor/common/editorService.js';
import { WebviewInput } from '../../webviewPanel/browser/webviewEditorInput.js';
import { CLAUDE_PANEL_VIEW_TYPE, CODEX_EDITOR_VIEW_TYPE } from '../browser/adeNativeSessionBinder.js';
import { IBrowserViewModel, IBrowserViewWorkbenchService } from '../../browserView/common/browserView.js';
import { focusWebContentsViewContainer, WebContentsViewHost } from '../../browserView/electron-browser/webContentsViewHost.js';
import { markExplicitBuiltInChatFallback } from '../browser/adeNativeEditor.js';
import { AntigravityAppDataDir, registerAntigravityHubEnsurer } from '../browser/adeSessionEditor.js';
import {
	registerRemoteEvictionSafetyChecker,
	registerWarmRemoteViewCounter,
	registerWarmRemoteViewEvictor,
	registerWebviewEvictionSafetyChecker,
} from '../browser/adeSessionHibernation.js';
import { IAdeEngineSession, IAdeSessionsService, isGenericSessionTitle, isGroupOnCurrentPage, sessionKey } from '../browser/adeSessionsService.js';

const WARM_REMOTE_VIEW_TTL_MS = 45 * 1000;
const MAX_WARM_REMOTE_VIEWS = 1;
const LIVENESS_CHECK_MIN_INTERVAL_MS = 30 * 1000;
const MAX_CONSECUTIVE_LIVENESS_FAILURES = 2;
const SAFE_REMOTE_SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{3,127}$/;
const MAX_REMOTE_TITLE_LENGTH = 200;

export interface IRemoteTabSessionMetaPayload {
	readonly handle?: string;
	readonly alias?: string;
	readonly folderPath?: string;
	readonly engine?: string;
	readonly sessionId?: string;
	readonly label?: string;
	readonly custom?: boolean;
}

export interface IRemoteHostReconnectedPayload {
	readonly alias?: string;
	readonly port?: number;
	readonly token?: string;
}

export type RemoteHostThemeKind = 'light' | 'dark' | 'hcLight' | 'hcDark';

export interface IRemoteHostThemeState {
	readonly theme: string;
	readonly kind: RemoteHostThemeKind;
}

export function defaultRemoteThemeForKind(kind: RemoteHostThemeKind): string {
	switch (kind) {
		case 'light': return 'Default Light Modern';
		case 'hcLight': return 'Default High Contrast Light';
		case 'hcDark': return 'Default High Contrast';
		case 'dark':
		default:
			return 'Default Dark Modern';
	}
}

export function resolveRemoteHostTheme(themeService: IThemeService): IRemoteHostThemeState {
	const colorTheme = themeService.getColorTheme();
	let kind: RemoteHostThemeKind;
	switch (colorTheme.type) {
		case ColorScheme.LIGHT:
			kind = 'light';
			break;
		case ColorScheme.HIGH_CONTRAST_LIGHT:
			kind = 'hcLight';
			break;
		case ColorScheme.HIGH_CONTRAST_DARK:
			kind = 'hcDark';
			break;
		case ColorScheme.DARK:
		default:
			kind = 'dark';
			break;
	}
	const settingsId = (colorTheme as { readonly settingsId?: unknown }).settingsId;
	const theme = typeof settingsId === 'string' && settingsId.trim()
		? settingsId.trim()
		: defaultRemoteThemeForKind(kind);
	return { theme, kind };
}

const REMOTE_URL_OR_LOOPBACK_TITLE_RE = /^(?:https?:\/\/|wss?:\/\/|file:\/\/|[a-z][a-z0-9+.-]*:\/\/|(?:127\.0\.0\.1|localhost|\[::1\]|0\.0\.0\.0|\d{1,3}(?:\.\d{1,3}){3})(?::\d+)?(?:[/?#]|$))/i;
const REMOTE_QUERY_PARAM_TITLE_RE = /(?:^|[?&])(?:aexusViewId|aexusViewPort|aexusRemote|aexusToken|aexusTheme|aexusThemeKind|tkn)=/i;

/**
 * Extracts a clean session title from an embedded remote workbench's `page-title-updated`
 * string (e.g. `"● 构建高级生命实验室 — AtomLife [SSH: bupt208] — Aexus Code"` -> `"构建高级生命实验室"`).
 * Returns `undefined` for URLs/loopback hosts, generic engine names, folder basenames, or empty/workbench-only titles.
 */
export function parseRemoteBrowserTabTitle(rawTitle: string | undefined, folderPath?: string): string | undefined {
	if (!rawTitle) {
		return undefined;
	}
	let cleaned = rawTitle.replace(/[\r\n]+/g, ' ').trim();
	if (!cleaned) {
		return undefined;
	}
	cleaned = cleaned.replace(/^[●•*]\s+/, '').trim();
	if (REMOTE_URL_OR_LOOPBACK_TITLE_RE.test(cleaned) || REMOTE_QUERY_PARAM_TITLE_RE.test(cleaned)) {
		return undefined;
	}
	const parts = cleaned.split(/\s+[—–-]\s+/).map(p => p.trim()).filter(Boolean);
	let candidate = cleaned;
	if (parts.length >= 2) {
		const tail = parts[parts.length - 1].toLowerCase();
		if (tail === 'aexus code' || tail === 'visual studio code' || tail === 'code - oss' || tail.startsWith('aexus code ')) {
			candidate = parts[0];
		}
	}
	candidate = candidate.replace(/\s+\[SSH:[^\]]+\]\s*$/i, '').trim();
	if (!candidate || candidate.length > MAX_REMOTE_TITLE_LENGTH) {
		return undefined;
	}
	if (REMOTE_URL_OR_LOOPBACK_TITLE_RE.test(candidate) || REMOTE_QUERY_PARAM_TITLE_RE.test(candidate)) {
		return undefined;
	}
	const folderBase = folderPath ? folderPath.replace(/\/+$/, '').split('/').filter(Boolean).pop() : undefined;
	if (folderBase && candidate.toLowerCase() === folderBase.toLowerCase()) {
		return undefined;
	}
	if (isGenericSessionTitle(candidate)) {
		return undefined;
	}
	return candidate;
}

const liveRemoteViews = new Set<RemoteAgentView>();

// Mode switches recreate editor inputs. Share the live page and SSH lease
// between references to the same tab, including its inactive working set.
class RemoteAgentView extends Disposable {
	readonly created = Date.now();
	private handle = generateUuid();
	private model?: Promise<IBrowserViewModel>;
	private resolvedModel?: IBrowserViewModel;
	private loadedUrl?: string;
	private connected = false;
	private lastAliveCheckAt = 0;
	private consecutiveLivenessFailures = 0;
	private aliveCheckInFlight?: Promise<boolean>;
	private modelStore = this._register(new DisposableStore());
	private activeOwner?: { releaseSharedModel(): void };
	private onDidInvalidateCallbacks = new Set<() => void>();
	private onDidChangeTitleCallbacks = new Set<(title: string) => void>();
	private effectiveRequest: URI;

	constructor(
		private readonly request: URI,
		@IBrowserViewWorkbenchService private readonly browser: IBrowserViewWorkbenchService,
		@ICommandService private readonly commands: ICommandService,
		@IThemeService private readonly themeService: IThemeService,
	) {
		super();
		this.effectiveRequest = request;
		liveRemoteViews.add(this);
		this._register(toDisposable(() => liveRemoteViews.delete(this)));
	}

	get hostAlias(): string {
		return this.request.authority.slice('aexus+'.length);
	}

	get currentHandle(): string {
		return this.handle;
	}

	async handleHostReconnected(port: number, token?: string): Promise<boolean> {
		const model = this.resolvedModel;
		if (!this.connected || !model || this._store.isDisposed) {
			return false;
		}
		const rawCurrent = (model.url || this.loadedUrl || '').trim();
		if (!rawCurrent) {
			return false;
		}
		let parsed: URL;
		try {
			parsed = new URL(rawCurrent);
		} catch {
			return false;
		}
		if (parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost') {
			return false;
		}
		const nextOrigin = `http://127.0.0.1:${port}`;
		const nextToken = typeof token === 'string' && token.trim() ? token.trim() : undefined;
		const currentToken = parsed.searchParams.get('tkn') ?? undefined;
		const originChanged = parsed.origin !== nextOrigin;
		const tokenChanged = nextToken !== undefined && currentToken !== nextToken;
		if (!originChanged && !tokenChanged) {
			return false;
		}
		const nextUrl = new URL(parsed.href);
		nextUrl.protocol = 'http:';
		nextUrl.hostname = '127.0.0.1';
		nextUrl.port = String(port);
		if (nextToken !== undefined) {
			nextUrl.searchParams.set('tkn', nextToken);
		}
		if (this.effectiveRequest.fragment && !nextUrl.searchParams.get('conversation')) {
			nextUrl.searchParams.set('conversation', this.effectiveRequest.fragment);
		}
		const hostTheme = resolveRemoteHostTheme(this.themeService);
		nextUrl.searchParams.set('aexusTheme', hostTheme.theme);
		nextUrl.searchParams.set('aexusThemeKind', hostTheme.kind);
		this.loadedUrl = nextUrl.href;
		this.consecutiveLivenessFailures = 0;
		this.lastAliveCheckAt = Date.now();
		await model.loadURL(nextUrl.href);
		return true;
	}

	get currentTitle(): string | undefined {
		return this.resolvedModel?.title;
	}

	setEffectiveRequest(nextRequest: URI): void {
		this.effectiveRequest = nextRequest;
	}

	onDidInvalidate(callback: () => void) {
		this.onDidInvalidateCallbacks.add(callback);
		return toDisposable(() => this.onDidInvalidateCallbacks.delete(callback));
	}

	onDidChangeTitle(callback: (title: string) => void) {
		this.onDidChangeTitleCallbacks.add(callback);
		return toDisposable(() => this.onDidChangeTitleCallbacks.delete(callback));
	}

	private fireDidInvalidate(): void {
		for (const cb of [...this.onDidInvalidateCallbacks]) {
			cb();
		}
	}

	private fireDidChangeTitle(title: string): void {
		for (const cb of [...this.onDidChangeTitleCallbacks]) {
			cb(title);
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

	get hasLiveModel(): boolean {
		return Boolean(this.model || this.resolvedModel);
	}

	hibernate(): boolean {
		if (this.activeOwner || (!this.model && !this.resolvedModel)) {
			return false;
		}
		this.resetConnection();
		return true;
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
		this.loadedUrl = undefined;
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
			if (model.onDidChangeTitle) {
				this.modelStore.add(model.onDidChangeTitle(e => this.fireDidChangeTitle(e.title)));
			}
			if (model.title) {
				this.fireDidChangeTitle(model.title);
			}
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
		const req = this.effectiveRequest;
		const hostTheme = resolveRemoteHostTheme(this.themeService);
		url.searchParams.set('folder', req.path);
		url.searchParams.set('aexusSession', req.query);
		if (req.fragment) { url.searchParams.set('conversation', req.fragment); }
		url.searchParams.set('aexusTheme', hostTheme.theme);
		url.searchParams.set('aexusThemeKind', hostTheme.kind);
		void Promise.resolve(this.commands.executeCommand('_aexus.syncRemoteTheme', hostTheme)).catch(() => { /* ignore */ });
		if (this._store.isDisposed || handle !== this.handle) { throw new Error('Closed remote session'); }
		this.loadedUrl = url.href;
		const created = await this.browser.createExternalBrowserView(url.href, undefined, undefined, {
			session: { scope: BrowserViewStorageScope.Workspace, affinity: 'aexus-remote-agent' },
			backgroundThrottling: true,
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

export function getWarmRemoteViewCount(): number {
	return warmRemoteViews.size;
}

export function evictAllWarmRemoteViews(): number {
	const keys = [...warmRemoteViews.keys()];
	for (const key of keys) {
		evictWarmRemoteView(key);
	}
	return keys.length;
}

export function flushWarmRemoteViews(): number {
	return evictAllWarmRemoteViews();
}

export function isRemoteViewLive(input: RemoteAgentInput): boolean {
	return input.hasLiveView;
}

export function getLiveRemoteViewCount(): number {
	const liveModels = new Set<IBrowserViewModel>();
	for (const input of liveRemoteInputs) {
		const model = input.getConnectedModel();
		if (model) {
			liveModels.add(model);
		}
	}
	for (const entry of warmRemoteViews.values()) {
		const model = entry.ref.object.getConnectedModel();
		if (model) {
			liveModels.add(model);
		}
	}
	return liveModels.size;
}

registerWarmRemoteViewEvictor(evictAllWarmRemoteViews);
registerWarmRemoteViewCounter(getWarmRemoteViewCount);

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

const liveRemoteInputs = new Set<RemoteAgentInput>();

export class RemoteAgentInput extends EditorInput {
	static readonly ID = 'workbench.input.adeRemote';
	override readonly typeId = RemoteAgentInput.ID;
	private readonly viewKey: string;
	private readonly view;
	private readonly sessionListeners = this._register(new MutableDisposable<DisposableStore>());
	private readonly draftAutoBindListeners = this._register(new MutableDisposable<DisposableStore>());
	private readonly createdAt = Date.now();
	private _boundRequest: URI;
	private _sessionResource: URI | undefined;
	private _label: string | undefined;
	private _liveTitle: string | undefined;
	private _lastEmittedName: string | undefined;
	get draftCreated(): number { return this.view.object.created; }
	get currentHandle(): string { return this.view.object.currentHandle; }
	get effectiveRequest(): URI { return this._boundRequest; }
	get sessionResource(): URI | undefined { return this._sessionResource; }
	get label(): string | undefined { return this._label; }
	readonly resource: URI;

	constructor(
		readonly request: URI,
		sessionResource: URI | undefined,
		label: string | undefined,
		draftId: string | undefined,
		@IAdeSessionsService private readonly sessions: IAdeSessionsService,
		@IInstantiationService private readonly instantiation: IInstantiationService,
	) {
		super();
		this._boundRequest = request;
		this._sessionResource = sessionResource ?? (request.fragment ? URI.from({ scheme: 'aexus-' + request.query, path: '/' + request.fragment }) : undefined);
		this._label = label;
		this.resource = request.fragment ? request : request.with({ fragment: draftId || generateUuid() });
		this.viewKey = (request.fragment ? 'session:' : 'draft:') + this.resource.toString();
		this.view = this._register(this.retainForModeSwitch());
		liveRemoteInputs.add(this);
		// Claim any parked warm reference now that this live editor owns a reference.
		evictWarmRemoteView(this.viewKey);
		this.attachSessionListeners();
		this._register(this.view.object.onDidChangeTitle(title => this.handleBrowserTitleChange(title)));
		if (this.view.object.currentTitle) {
			this.handleBrowserTitleChange(this.view.object.currentTitle);
		}
		this._lastEmittedName = this.getName();
		if (this._sessionResource && isGenericSessionTitle(this.getName())) {
			void this.sessions.refreshSessionTitle?.(this._sessionResource);
		} else if (!this._sessionResource) {
			this.attachDraftAutoBindListeners();
		}
	}

	private attachDraftAutoBindListeners(): void {
		if (this._sessionResource || this.isDisposed()) {
			this.draftAutoBindListeners.clear();
			return;
		}
		const store = new DisposableStore();
		this.draftAutoBindListeners.value = store;
		if (this.sessions.onDidChangeSessions) {
			store.add(this.sessions.onDidChangeSessions(() => {
				const cached = this.sessions.getCachedSessions?.();
				if (cached?.length) {
					this.tryAutoBindFromSessions(cached);
				}
			}));
		}
		if (this.sessions.onDidUpdateActivity) {
			store.add(this.sessions.onDidUpdateActivity(rows => {
				if (rows.length) {
					this.tryAutoBindFromSessions(rows);
				}
			}));
		}
	}

	private tryAutoBindFromSessions(candidates: readonly IAdeEngineSession[]): void {
		if (this._sessionResource || this.isDisposed()) {
			this.draftAutoBindListeners.clear();
			return;
		}
		const aliasLower = this.getDescription().trim().toLowerCase();
		const normFolder = this.request.path.replace(/\/+$/, '');
		const engine = this.request.query.trim().toLowerCase();
		const fullEngineId = 'aexus-' + engine;
		let matchingUnboundDrafts = 0;
		const ownedKeys = new Set<string>();
		const ownedNativeIds = new Set<string>();
		for (const other of liveRemoteInputs) {
			if (other.isDisposed()) { continue; }
			if (other._sessionResource) {
				ownedKeys.add(other._sessionResource.toString());
				const frag = other._boundRequest.fragment?.trim();
				if (frag) { ownedNativeIds.add(frag); }
			} else if (
				other.getDescription().trim().toLowerCase() === aliasLower
				&& other.request.path.replace(/\/+$/, '') === normFolder
				&& other.request.query.trim().toLowerCase() === engine
			) {
				matchingUnboundDrafts++;
			}
		}
		if (matchingUnboundDrafts !== 1) {
			return;
		}
		const cutoff = this.createdAt - 60_000;
		let best: IAdeEngineSession | undefined;
		for (const row of candidates) {
			if (row.provisional || !row.nativeId?.trim()) { continue; }
			if (row.engineId.toLowerCase() !== fullEngineId) { continue; }
			if (row.projectUri.scheme !== 'aexus-ssh') { continue; }
			if (row.projectUri.authority.trim().toLowerCase() !== aliasLower) { continue; }
			if (row.projectUri.path.replace(/\/+$/, '') !== normFolder) { continue; }
			if ((row.updated ?? 0) < cutoff) { continue; }
			if (ownedKeys.has(row.resource.toString()) || ownedNativeIds.has(row.nativeId.trim())) { continue; }
			if (!best || (row.updated ?? 0) > (best.updated ?? 0)) {
				best = row;
			}
		}
		if (best?.nativeId) {
			this.applyRemoteSessionMeta({
				sessionId: best.nativeId,
				label: best.label,
				custom: best.customLabel,
			});
		}
	}

	private emitLabelIfChanged(): void {
		if (this.isDisposed()) {
			return;
		}
		const nextName = this.getName();
		if (nextName === this._lastEmittedName) {
			return;
		}
		this._lastEmittedName = nextName;
		this._onDidChangeLabel.fire();
	}

	private attachSessionListeners(): void {
		const res = this._sessionResource;
		if (!res) {
			this.sessionListeners.clear();
			return;
		}
		const targetKey = res.toString();
		const store = new DisposableStore();
		this.sessionListeners.value = store;
		if (this.sessions.onDidRenameSession) {
			store.add(this.sessions.onDidRenameSession(e => {
				if (e.resource.toString() === targetKey) {
					this.emitLabelIfChanged();
				}
			}));
		}
		if (this.sessions.onDidChangeSessionTitle) {
			store.add(this.sessions.onDidChangeSessionTitle(resource => {
				if (resource.toString() === targetKey) {
					this.emitLabelIfChanged();
				}
			}));
		}
	}

	private _lastObservedBrowserTitle: string | undefined;

	private handleBrowserTitleChange(rawTitle: string): void {
		const parsed = parseRemoteBrowserTabTitle(rawTitle, this.request.path);
		if (!parsed || parsed === this._lastObservedBrowserTitle) {
			return;
		}
		this._lastObservedBrowserTitle = parsed;
		const svcTitle = this._sessionResource ? this.sessions.getSessionTitle?.(this._sessionResource)?.trim() : undefined;
		if (this._sessionResource && svcTitle !== parsed) {
			// applyExternalTitleUpdate(..., false) preserves explicit user custom renames
			// while allowing genuine remote forks/updates (e.g. "cyber-Havoc (fork) (fork)") to propagate immediately.
			this.sessions.applyExternalTitleUpdate?.(this._sessionResource, parsed, false);
		}
		const resolved = this._sessionResource ? this.sessions.getSessionTitle?.(this._sessionResource) : undefined;
		const nextLive = (resolved && !isGenericSessionTitle(resolved)) ? resolved : parsed;
		if (this._liveTitle !== nextLive) {
			this._liveTitle = nextLive;
			this.emitLabelIfChanged();
		}
	}

	applyRemoteSessionMeta(meta: { readonly sessionId?: string; readonly label?: string; readonly custom?: boolean }): void {
		if (this.isDisposed()) {
			return;
		}
		let changed = false;
		const rawId = typeof meta.sessionId === 'string' ? meta.sessionId.trim() : '';
		if (rawId && SAFE_REMOTE_SESSION_ID_RE.test(rawId)) {
			const nextRequest = this.request.with({ fragment: rawId });
			const nextSessionRes = URI.from({ scheme: 'aexus-' + this.request.query, path: '/' + rawId });
			if (this._boundRequest.fragment !== rawId || this._sessionResource?.toString() !== nextSessionRes.toString()) {
				this._boundRequest = nextRequest;
				this._sessionResource = nextSessionRes;
				this.view.object.setEffectiveRequest(nextRequest);
				this.draftAutoBindListeners.clear();
				this.attachSessionListeners();
				changed = true;
			}
		}
		const rawLabel = typeof meta.label === 'string' ? meta.label.replace(/[\r\n]+/g, ' ').trim().slice(0, MAX_REMOTE_TITLE_LENGTH) : '';
		const safeLabel = rawLabel && !REMOTE_URL_OR_LOOPBACK_TITLE_RE.test(rawLabel) && !REMOTE_QUERY_PARAM_TITLE_RE.test(rawLabel) ? rawLabel : '';
		if (safeLabel && (meta.custom || !isGenericSessionTitle(safeLabel))) {
			if (this._liveTitle !== safeLabel) {
				this._liveTitle = safeLabel;
				changed = true;
			}
			if (this._sessionResource) {
				this.sessions.applyExternalTitleUpdate?.(this._sessionResource, safeLabel, Boolean(meta.custom));
			}
		} else if (this._sessionResource) {
			const cached = this.sessions.getSessionTitle?.(this._sessionResource);
			if (!cached || isGenericSessionTitle(cached)) {
				void this.sessions.refreshSessionTitle?.(this._sessionResource);
			}
		}
		if (changed) {
			this.emitLabelIfChanged();
		}
	}

	notifySessionTitleChanged(): void {
		this.emitLabelIfChanged();
	}

	override dispose(): void {
		liveRemoteInputs.delete(this);
		if (this.view.object.getConnectedModel()) {
			// Park a short-lived warm reference before releasing this tab's reference so
			// closing and reopening a remote session reattaches instantly without cold boot.
			parkWarmRemoteView(this.viewKey, this._boundRequest, this.instantiation);
		}
		super.dispose();
	}

	override matches(other: EditorInput): boolean {
		if (!(other instanceof RemoteAgentInput)) {
			return false;
		}
		if (this.viewKey === other.viewKey) {
			return true;
		}
		return Boolean(this._sessionResource && other._sessionResource && this._sessionResource.toString() === other._sessionResource.toString());
	}

	override getName(): string {
		const svcTitle = this._sessionResource ? this.sessions.getSessionTitle?.(this._sessionResource)?.trim() : undefined;
		if (svcTitle && !isGenericSessionTitle(svcTitle)) {
			return svcTitle;
		}
		if (this._liveTitle && !isGenericSessionTitle(this._liveTitle)) {
			return this._liveTitle;
		}
		if (this._label && !isGenericSessionTitle(this._label)) {
			return this._label;
		}
		return svcTitle || this.sessions.getEngineName('aexus-' + this.request.query);
	}

	override getDescription(): string { return this.request.authority.slice('aexus+'.length); }
	override getIcon() { return this.sessions.getIcon('aexus-' + this.request.query); }

	retainForModeSwitch() {
		return remoteViews.acquire(this.viewKey, this.request, this.instantiation);
	}

	getConnectedModel(): IBrowserViewModel | undefined {
		return this.view.object.getConnectedModel();
	}

	get hasLiveView(): boolean {
		return this.view.object.hasLiveModel;
	}

	hibernate(): boolean {
		evictWarmRemoteView(this.viewKey);
		return this.view.object.hibernate();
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

export class RemoteAgentSerializer implements IEditorSerializer {
	canSerialize(input: EditorInput): boolean { return input instanceof RemoteAgentInput; }
	serialize(input: RemoteAgentInput): string {
		const effectiveRequest = input.effectiveRequest;
		const currentName = input.getName();
		const serializedLabel = !isGenericSessionTitle(currentName) ? currentName : input.label;
		return JSON.stringify({
			request: effectiveRequest,
			session: input.sessionResource,
			label: serializedLabel,
			draftId: effectiveRequest.fragment ? undefined : input.resource.fragment,
		});
	}
	deserialize(instantiation: IInstantiationService, value: string): EditorInput | undefined {
		const data = JSON.parse(value);
		const request = URI.revive(data.request);
		if (request?.scheme !== 'aexus-native' || !request.authority.startsWith('aexus+')) { return; }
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

function isOpenedEditorPane(pane: IEditorPane | undefined): boolean {
	return Boolean(pane && pane.getId() !== 'workbench.editors.errorEditor');
}

CommandsRegistry.registerCommand('_aexus.openRemoteTab', async (accessor, request: URI, session?: URI, label?: string): Promise<boolean> => {
	const editors = accessor.get(IEditorService);
	const groups = accessor.get(IEditorGroupsService);
	const matchesRemote = (e: EditorInput): e is RemoteAgentInput => e instanceof RemoteAgentInput
		&& (session ? e.sessionResource?.toString() === session.toString() : !!request.fragment && (e.effectiveRequest.toString() === request.toString() || e.request.toString() === request.toString()));
	for (const group of groups.groups) {
		if (!isGroupOnCurrentPage(group)) { continue; }
		const previous = group.editors.find(matchesRemote);
		if (previous) {
			const pane = await group.openEditor(previous, { pinned: true });
			return isOpenedEditorPane(pane);
		}
	}
	const input = accessor.get(IInstantiationService).createInstance(RemoteAgentInput, request, session, label, undefined);
	const pane = await editors.openEditor(input, { pinned: true });
	return isOpenedEditorPane(pane);
});

CommandsRegistry.registerCommand('_aexus.updateRemoteTabSession', (_accessor, payload?: IRemoteTabSessionMetaPayload) => {
	if (!payload || typeof payload.handle !== 'string' || !payload.handle.trim()) {
		return false;
	}
	const handle = payload.handle.trim();
	const aliasLower = typeof payload.alias === 'string' ? payload.alias.trim().toLowerCase() : '';
	for (const input of liveRemoteInputs) {
		if (input.isDisposed() || input.currentHandle !== handle) {
			continue;
		}
		if (aliasLower && input.getDescription().toLowerCase() !== aliasLower) {
			continue;
		}
		input.applyRemoteSessionMeta(payload);
		return true;
	}
	return false;
});

CommandsRegistry.registerCommand('_aexus.remoteHostReconnected', async (_accessor, payload?: IRemoteHostReconnectedPayload) => {
	if (!payload || typeof payload.alias !== 'string' || !payload.alias.trim()) {
		return 0;
	}
	const port = typeof payload.port === 'number' && Number.isInteger(payload.port) && payload.port > 0 && payload.port <= 65535
		? payload.port
		: undefined;
	if (port === undefined) {
		return 0;
	}
	const aliasLower = payload.alias.trim().toLowerCase();
	const token = typeof payload.token === 'string' && payload.token.trim() ? payload.token.trim() : undefined;
	let reloaded = 0;
	const tasks: Promise<void>[] = [];
	for (const view of [...liveRemoteViews]) {
		if (view.hostAlias.toLowerCase() !== aliasLower) {
			continue;
		}
		tasks.push(
			view.handleHostReconnected(port, token)
				.then(didReload => { if (didReload) { reloaded++; } })
				.catch(() => { /* ignore transient reload failure */ }),
		);
	}
	await Promise.all(tasks);
	return reloaded;
});

function isRemoteHostSessionEditor(editor: EditorInput | null | undefined): boolean {
	if (!editor) {
		return false;
	}
	if (editor instanceof RemoteAgentInput || Boolean(sessionKey(editor))) {
		return true;
	}
	if (editor instanceof WebviewInput && (editor.viewType === CLAUDE_PANEL_VIEW_TYPE || editor.viewType === CODEX_EDITOR_VIEW_TYPE)) {
		return true;
	}
	return false;
}

function resolveRemoteHostFileGroup(accessor: ServicesAccessor, resource?: URI): IEditorGroup | undefined {
	const groups = accessor.get(IEditorGroupsService);
	const rawActiveGroup = groups.activeGroup;
	const activeWindowId = rawActiveGroup?.windowId;
	const visibleGroups = groups.groups.filter(g => isGroupOnCurrentPage(g));
	const sameWindowVisible = typeof activeWindowId === 'number'
		? visibleGroups.filter(g => g.windowId === activeWindowId)
		: visibleGroups;
	const activeGroup = isGroupOnCurrentPage(rawActiveGroup)
		? rawActiveGroup
		: (sameWindowVisible.find(g => !g.isLocked)
			?? sameWindowVisible[0]
			?? visibleGroups.find(g => !g.isLocked)
			?? visibleGroups[0]);
	const activeEditor = activeGroup?.activeEditor;
	// Always pin an active session editor first so opening a clicked file can never replace it in preview mode.
	if (activeGroup && isRemoteHostSessionEditor(activeEditor)) {
		try {
			activeGroup.pinEditor(activeEditor!);
		} catch { /* ignore */ }
		// If the user already has another unlocked visible non-session split group on the same window
		// and active page, reuse it (preferring one that already has the clicked resource open);
		// otherwise open as a full-width new pinned tab right next to the pinned session tab in activeGroup.
		const visibleCodeGroups = groups.groups.filter(g =>
			g !== activeGroup
			&& g.windowId === activeGroup.windowId
			&& isGroupOnCurrentPage(g)
			&& !g.isLocked
			&& (!g.activeEditor || !isRemoteHostSessionEditor(g.activeEditor)),
		);
		const targetKey = resource?.toString();
		const matchingCodeGroup = targetKey
			? visibleCodeGroups.find(g => g.editors.some(e => e.resource?.toString() === targetKey))
			: undefined;
		return matchingCodeGroup ?? visibleCodeGroups[0] ?? activeGroup;
	}
	if (activeGroup && (activeGroup !== rawActiveGroup || activeGroup.isLocked)) {
		return activeGroup;
	}
	return undefined;
}

CommandsRegistry.registerCommand('_aexus.openRemoteFileInHost', async (
	accessor,
	rawUri: URI,
	selection?: { readonly startLineNumber: number; readonly startColumn: number; readonly endLineNumber?: number; readonly endColumn?: number },
): Promise<boolean> => {
	const resource = URI.revive(rawUri);
	if (!resource) { return false; }
	const editors = accessor.get(IEditorService);
	const targetGroup = resolveRemoteHostFileGroup(accessor, resource);
	const pane = await editors.openEditor({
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
	}, targetGroup);
	return isOpenedEditorPane(pane);
});

const REMOTE_VIRTUAL_SCHEME = 'aexus-remote-virtual';
const MAX_REMOTE_VIRTUAL_DOCS = 64;
const remoteVirtualDocs = new Map<string, { readonly content: string; readonly languageId?: string }>();
let remoteVirtualProviderRegistered = false;

function hashVirtualKey(raw: string): string {
	// Two-pass 64-bit FNV-1a over the complete string so distinct large docs/diffs never collide.
	let h1 = 2166136261;
	let h2 = 33554467;
	for (let i = 0; i < raw.length; i++) {
		const code = raw.charCodeAt(i);
		h1 ^= code;
		h1 = Math.imul(h1, 16777619);
		h2 ^= code ^ ((i & 0xff) + 1);
		h2 = Math.imul(h2, 16777619);
	}
	return `${(h1 >>> 0).toString(36)}-${(h2 >>> 0).toString(36)}-${raw.length.toString(36)}`;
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
	const query = hashVirtualKey(`${safeAlias}\0${safeLabel}\0${opts.resourceKey || ''}\0${opts.content.length}\0${opts.content}`);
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
): Promise<boolean> => {
	if (!payload || typeof payload.content !== 'string') { return false; }
	const { uri: resource, label } = registerRemoteVirtualDoc(accessor, {
		alias: payload.alias,
		label: payload.label,
		resourceKey: payload.resourceKey,
		content: payload.content,
		languageId: payload.languageId,
	});
	const editors = accessor.get(IEditorService);
	const targetGroup = resolveRemoteHostFileGroup(accessor, resource);
	const selection = payload.selection;
	const pane = await editors.openEditor({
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
	}, targetGroup);
	return isOpenedEditorPane(pane);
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
): Promise<boolean> => {
	if (!payload) { return false; }
	const editors = accessor.get(IEditorService);
	const cleanLabel = (payload.label || '').replace(/[\r\n]+/g, ' ').trim() || undefined;
	const originalUri = payload.originalUri
		? URI.revive(payload.originalUri)
		: (typeof payload.originalContent === 'string'
			? registerRemoteVirtualDoc(accessor, {
				alias: payload.alias,
				label: `${cleanLabel || 'Diff'} (original)`,
				resourceKey: `diff-orig:${cleanLabel || ''}`,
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
				resourceKey: `diff-mod:${cleanLabel || ''}`,
				content: payload.modifiedContent,
				languageId: payload.modifiedLanguageId,
			}).uri
			: undefined);
	if (!originalUri || !modifiedUri) {
		// Never silently downgrade an incomplete diff payload to a plain single-file open.
		return false;
	}
	const targetGroup = resolveRemoteHostFileGroup(accessor, modifiedUri);
	const pane = await editors.openEditor({
		original: { resource: originalUri },
		modified: { resource: modifiedUri },
		label: cleanLabel,
		options: { pinned: true, revealIfOpened: true },
	}, targetGroup);
	return isOpenedEditorPane(pane);
});

interface IAntigravityHubMainChannel {
	ensureRunningForAppDataDir?(appDataDir: AntigravityAppDataDir): Promise<string | undefined>;
}

export function bindRemoteThemeSync(themeService: IThemeService, commandService: ICommandService): { dispose(): void } {
	return themeService.onDidColorThemeChange(() => {
		if (liveRemoteViews.size === 0) {
			return;
		}
		const payload = resolveRemoteHostTheme(themeService);
		void Promise.resolve(commandService.executeCommand('_aexus.syncRemoteTheme', payload)).catch(() => { /* ignore */ });
	});
}

class AdeEvictionSafetyContribution extends Disposable implements IWorkbenchContribution {
	static readonly ID = 'workbench.contrib.adeEvictionSafety';

	constructor(
		@IMainProcessService mainProcessService: IMainProcessService,
		@IThemeService themeService: IThemeService,
		@ICommandService commandService: ICommandService,
	) {
		super();
		this._register(bindRemoteThemeSync(themeService, commandService));
		const webviewService = ProxyChannel.toService<IWebviewManagerService>(mainProcessService.getChannel('webview'));
		const browserViewService = ProxyChannel.toService<IBrowserViewService>(mainProcessService.getChannel(ipcBrowserViewChannelName));
		const antigravityHubService = ProxyChannel.toService<IAntigravityHubMainChannel>(mainProcessService.getChannel('antigravityHub'));
		this._register(registerWebviewEvictionSafetyChecker(async (windowId, frameName) => {
			try {
				return typeof webviewService.checkFrameEvictionSafety === 'function'
					? await webviewService.checkFrameEvictionSafety(windowId, frameName)
					: 'unknown';
			} catch {
				return 'unknown';
			}
		}));
		this._register(registerRemoteEvictionSafetyChecker(async id => {
			try {
				return typeof browserViewService.checkEvictionSafety === 'function'
					? await browserViewService.checkEvictionSafety(id)
					: 'unknown';
			} catch {
				return 'unknown';
			}
		}));
		this._register(registerAntigravityHubEnsurer(async appDataDir => {
			try {
				return typeof antigravityHubService.ensureRunningForAppDataDir === 'function'
					? await antigravityHubService.ensureRunningForAppDataDir(appDataDir)
					: undefined;
			} catch {
				return undefined;
			}
		}));
	}
}

registerWorkbenchContribution2(AdeEvictionSafetyContribution.ID, AdeEvictionSafetyContribution, WorkbenchPhase.BlockRestore);
