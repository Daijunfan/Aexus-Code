/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { generateUuid } from '../../../../base/common/uuid.js';
import { IDisposable } from '../../../../base/common/lifecycle.js';
import { Schemas } from '../../../../base/common/network.js';
import { URI } from '../../../../base/common/uri.js';
import { localize } from '../../../../nls.js';
import { AEXUS_SSH_SCHEME } from '../../../../platform/ade/common/adeCloudHosts.js';
import { ADE_ENGINE_EXTENSIONS, AdeEngineId } from '../../../../platform/ade/common/adeModels.js';
import { ICommandService } from '../../../../platform/commands/common/commands.js';
import { IInstantiationService } from '../../../../platform/instantiation/common/instantiation.js';
import { INotificationService } from '../../../../platform/notification/common/notification.js';
import { EditorInput } from '../../../common/editor/editorInput.js';
import { IEditorGroupsService } from '../../../services/editor/common/editorGroupsService.js';
import { IEditorService } from '../../../services/editor/common/editorService.js';
import { IExtensionService } from '../../../services/extensions/common/extensions.js';
import { IWorkspaceContextService } from '../../../../platform/workspace/common/workspace.js';
import { IProjectNavigationService } from '../../files/browser/projectNavigationService.js';
import { WebviewInput } from '../../webviewPanel/browser/webviewEditorInput.js';
import { openPiEditor } from './adePiEditor.js';
import { adeBi } from '../common/adeLocalization.js';
import { isStandaloneAgentSessionResource, normalizeAdeShortEngineId } from '../common/ade.js';
import type { IAdeEngineSession } from './adeSessionsService.js';
import type { AdeExtensionWebviewEditorInput, AntigravityAppDataDir } from './adeSessionEditor.js';
import type { AdePageTab } from './adePageTab.js';

// Plugin panels have their own URIs. Remember the actual editor, without
// persisting a second copy of its transcript or taking ownership of its turn.
const bindings = new WeakMap<EditorInput, URI>();
function bindSession(editor: EditorInput, resource: URI): void {
	if (editor instanceof WebviewInput) { editor.agentSessionResource = resource; }
	else { bindings.set(editor, resource); }
}

const panelViews = new Map([
	['antigravity', 'antigravity.panel'],
	['cline', 'claude-dev.SidebarProvider'],
	['dsh', 'dsh.panel'],
]);

export function nativeSessionResource(editor: EditorInput | undefined): URI | undefined {
	if (!editor) { return undefined; }
	if (editor.typeId === 'workbench.input.adeExtensionWebview' || editor.typeId === 'workbench.input.adeRemote') {
		const { sessionResource } = editor as EditorInput & { sessionResource?: URI };
		if (URI.isUri(sessionResource)) { return sessionResource; }
	}
	const bound = editor instanceof WebviewInput ? editor.agentSessionResource : bindings.get(editor);
	if (bound) { return bound; }
	const provisional = provisionalDraftBindings.get(editor);
	if (provisional) { return provisional.resource; }
	const uri = editor.resource;
	if (uri?.scheme === 'openai-codex' && uri.authority === 'route' && uri.path.startsWith('/local/')) {
		return URI.from({ scheme: 'aexus-codex', path: uri.path.slice('/local'.length) });
	}
	return undefined;
}

const CODEX_EDITOR_VIEW_TYPE = 'chatgpt.conversationEditor';
const CODEX_SAFE_CONVERSATION_ID_RE = /^[A-Za-z0-9._:-]+$/;
const CODEX_WEBVIEW_READY_SYMBOL = Symbol.for('aexus.codexWebviewReady');
const CODEX_PENDING_NAV_SYMBOL = Symbol.for('aexus.codexPendingNav');
const CODEX_READINESS_TRACKED_SYMBOL = Symbol.for('aexus.codexReadinessTracked');
const CODEX_STRIP_PENDING_NAV_SYMBOL = Symbol.for('aexus.codexStripPendingNav');
const CODEX_NAV_COALESCE_DELAY_MS = 50;
const CODEX_WEBVIEW_READY_MESSAGES = new Set([
	'ready',
	'navigate-in-new-editor-tab',
	'show-diff',
	'show-plan-summary',
	'update-diff-if-open',
	'thread-prewarm-start',
]);

interface ICodexPendingNavHandle extends IDisposable {
	readonly hasSent?: () => boolean;
	readonly targetPath?: string;
}

interface ICodexTrackedWebview {
	postMessage(message: unknown): Promise<boolean>;
	readonly currentHtml?: string;
	readonly onMessage?: (listener: (e: unknown) => unknown) => IDisposable;
	readonly onDidChangeHtml?: (listener: (html: string) => unknown) => IDisposable;
	[CODEX_WEBVIEW_READY_SYMBOL]?: boolean;
	[CODEX_PENDING_NAV_SYMBOL]?: ICodexPendingNavHandle;
	[CODEX_READINESS_TRACKED_SYMBOL]?: boolean;
	[CODEX_STRIP_PENDING_NAV_SYMBOL]?: () => void;
}

const provisionalDraftBindings = new WeakMap<EditorInput, { readonly resource: URI; readonly codexHostQuery: string }>();

export function markProvisionalDraftEditor(editor: EditorInput, resource: URI, codexHostQuery?: string): void {
	provisionalDraftBindings.set(editor, { resource, codexHostQuery: normalizeCodexHostQuery(codexHostQuery ?? extractCodexHostQuery(editor)) });
}

export function clearProvisionalDraftEditor(editor: EditorInput): void {
	provisionalDraftBindings.delete(editor);
}

export function isProvisionalDraftEditor(editor: EditorInput | undefined): boolean {
	if (!editor) {
		return false;
	}
	const draftEntry = provisionalDraftBindings.get(editor);
	if (!draftEntry) {
		return false;
	}
	const bound = editor instanceof WebviewInput ? editor.agentSessionResource : bindings.get(editor);
	if (bound && bound.toString() !== draftEntry.resource.toString()) {
		provisionalDraftBindings.delete(editor);
		return false;
	}
	return true;
}

export function editorCodexHostQuery(editor: EditorInput | undefined): string {
	if (!editor) {
		return '';
	}
	if (editor.resource?.scheme === 'aexus-page-tab') {
		return normalizeCodexHostQuery(editor.resource.fragment);
	}
	const draftEntry = provisionalDraftBindings.get(editor);
	if (draftEntry) {
		return draftEntry.codexHostQuery;
	}
	return extractCodexHostQuery(editor) ?? '';
}

// WebviewInput only persists a resource. Keep the opening identity while that
// exact session is bound, without retaining the editor or any transcript.
const openedSessions = new WeakMap<EditorInput, NativeTarget>();

export function extractSessionRecoveryMetadata(editor: EditorInput, cached?: IAdeEngineSession): (NativeTarget & { engineId: string; label: string; customLabel?: boolean }) | undefined {
	const page = editor.resource?.scheme === 'aexus-page-tab' ? (editor as AdePageTab).session : undefined;
	const extension = editor.typeId === 'workbench.input.adeExtensionWebview' ? editor as AdeExtensionWebviewEditorInput : undefined;
	const remote = editor.typeId === 'workbench.input.adeRemote' ? (editor as EditorInput & { effectiveRequest?: URI }).effectiveRequest : undefined;
	const resource = page?.resource ?? nativeSessionResource(editor) ?? (editor as EditorInput & { sessionResource?: URI }).sessionResource;
	if (!resource || !isStandaloneAgentSessionResource(resource)) { return undefined; }

	const opened = openedSessions.get(editor);
	const binding = opened?.resource.toString() === resource.toString() ? opened : undefined;
	const session = page ?? (cached?.resource.toString() === resource.toString() ? cached : undefined);
	const provisional = isProvisionalDraftEditor(editor) || (session?.provisional ?? binding?.provisional);
	const unmaterialized = session?.unmaterialized ?? binding?.unmaterialized;
	const codexHostQuery = editorCodexHostQuery(editor) || binding?.codexHostQuery || session?.codexHostQuery;
	const projectId = extension?.conversation.projectId;
	const projectUri = projectId ? URI.parse(projectId) : remote
		? URI.from({ scheme: AEXUS_SSH_SCHEME, authority: remote.authority.replace(/^aexus\+/, ''), path: remote.path })
		: binding?.projectUri ?? session?.projectUri;
	const nativeId = extension?.conversation.nativeId ?? (remote?.fragment || binding?.nativeId || session?.nativeId
		|| (!provisional && !unmaterialized ? sanitizeCodexConversationId(resource) : undefined));
	return {
		resource,
		engineId: extension?.engineId || session?.engineId || resource.scheme,
		label: editor.getName() || session?.label || binding?.label || '',
		...(nativeId ? { nativeId } : {}),
		...(projectUri ? { projectUri } : {}),
		...(codexHostQuery ? { codexHostQuery } : {}),
		...(provisional !== undefined ? { provisional } : {}),
		...(unmaterialized !== undefined ? { unmaterialized } : {}),
		...(session?.customLabel ? { customLabel: true } : {}),
	};
}

function isCodexWebviewExplicitReadyMessage(raw: unknown): boolean {
	if (!raw || typeof raw !== 'object') {
		return false;
	}
	const msg = raw as { readonly type?: unknown; readonly message?: unknown };
	if (msg.type === 'ready') {
		return true;
	}
	if (msg.message && typeof msg.message === 'object') {
		return (msg.message as { readonly type?: unknown }).type === 'ready';
	}
	return false;
}

export function isCodexWebviewAppReadyMessage(raw: unknown): boolean {
	if (!raw || typeof raw !== 'object') {
		return false;
	}
	const msg = raw as { readonly type?: unknown; readonly message?: unknown };
	if (typeof msg.type === 'string') {
		return CODEX_WEBVIEW_READY_MESSAGES.has(msg.type);
	}
	if (msg.message && typeof msg.message === 'object') {
		const innerType = (msg.message as { readonly type?: unknown }).type;
		return typeof innerType === 'string' && CODEX_WEBVIEW_READY_MESSAGES.has(innerType);
	}
	return false;
}

export function markCodexWebviewReady(webview: unknown): void {
	if (webview && typeof webview === 'object') {
		(webview as ICodexTrackedWebview)[CODEX_WEBVIEW_READY_SYMBOL] = true;
	}
}

export function resetCodexWebviewReady(webview: unknown): void {
	if (webview && typeof webview === 'object') {
		(webview as ICodexTrackedWebview)[CODEX_WEBVIEW_READY_SYMBOL] = false;
	}
}

export function ensureCodexWebviewReadinessTracked(editor: EditorInput, webview: unknown): void {
	if (editor.isDisposed() || !webview || typeof webview !== 'object') {
		return;
	}
	const tracked = webview as ICodexTrackedWebview;
	if (tracked[CODEX_READINESS_TRACKED_SYMBOL]) {
		return;
	}
	const hasOnMessage = typeof tracked.onMessage === 'function';
	const hasOnDidChangeHtml = typeof tracked.onDidChangeHtml === 'function';
	if (!hasOnMessage && !hasOnDidChangeHtml) {
		return;
	}
	tracked[CODEX_READINESS_TRACKED_SYMBOL] = true;
	let cleaned = false;
	let hasLoadedHtml = Boolean(tracked.currentHtml || tracked[CODEX_WEBVIEW_READY_SYMBOL]);
	let msgSub: IDisposable | undefined;
	let htmlSub: IDisposable | undefined;
	let disposeSub: IDisposable | undefined;
	const cleanup = () => {
		if (cleaned) {
			return;
		}
		cleaned = true;
		msgSub?.dispose();
		msgSub = undefined;
		htmlSub?.dispose();
		htmlSub = undefined;
		disposeSub?.dispose();
		disposeSub = undefined;
		tracked[CODEX_PENDING_NAV_SYMBOL]?.dispose();
		tracked[CODEX_PENDING_NAV_SYMBOL] = undefined;
		tracked[CODEX_STRIP_PENDING_NAV_SYMBOL]?.();
		tracked[CODEX_WEBVIEW_READY_SYMBOL] = false;
		tracked[CODEX_READINESS_TRACKED_SYMBOL] = false;
	};
	disposeSub = editor.onWillDispose(cleanup);
	if (hasOnMessage) {
		msgSub = tracked.onMessage!(event => {
			if (cleaned || editor.isDisposed()) {
				cleanup();
				return;
			}
			if (isCodexWebviewAppReadyMessage(event)) {
				hasLoadedHtml = true;
				tracked[CODEX_WEBVIEW_READY_SYMBOL] = true;
			}
		});
	}
	if (hasOnDidChangeHtml) {
		htmlSub = tracked.onDidChangeHtml!(() => {
			if (cleaned || editor.isDisposed()) {
				cleanup();
				return;
			}
			if (hasLoadedHtml && tracked[CODEX_PENDING_NAV_SYMBOL]?.hasSent?.()) {
				tracked[CODEX_PENDING_NAV_SYMBOL]?.dispose();
				tracked[CODEX_PENDING_NAV_SYMBOL] = undefined;
				tracked[CODEX_STRIP_PENDING_NAV_SYMBOL]?.();
			}
			hasLoadedHtml = true;
			tracked[CODEX_WEBVIEW_READY_SYMBOL] = false;
		});
	}
}

export function extractCodexHostQuery(editorOrUri: EditorInput | URI | undefined): string | undefined {
	const resource = URI.isUri(editorOrUri) ? editorOrUri : editorOrUri?.resource;
	if (!resource || resource.scheme !== 'openai-codex' || !resource.query) {
		return undefined;
	}
	const sourceParams = new URLSearchParams(resource.query);
	const preserved = new URLSearchParams();
	for (const key of ['hostId', 'threadAccess']) {
		const value = sourceParams.get(key);
		if (value !== null) {
			preserved.set(key, value);
		}
	}
	const out = preserved.toString();
	return out || undefined;
}

export function cancelPendingCodexNavigation(webview: unknown, onlyIfDifferentFrom?: URI): void {
	if (webview && typeof webview === 'object') {
		const tracked = webview as ICodexTrackedWebview;
		if (onlyIfDifferentFrom && onlyIfDifferentFrom.scheme === 'aexus-codex') {
			const pendingPath = tracked[CODEX_PENDING_NAV_SYMBOL]?.targetPath;
			const targetId = sanitizeCodexConversationId(onlyIfDifferentFrom);
			if (pendingPath && targetId) {
				const pendingBase = pendingPath.split('?')[0];
				if (pendingBase === `/local/${targetId}`) {
					return;
				}
			}
		}
		tracked[CODEX_PENDING_NAV_SYMBOL]?.dispose();
		tracked[CODEX_PENDING_NAV_SYMBOL] = undefined;
		tracked[CODEX_STRIP_PENDING_NAV_SYMBOL]?.();
	}
}

export function clearCodexWebviewNavigation(webview: unknown): void {
	if (webview && typeof webview === 'object') {
		cancelPendingCodexNavigation(webview);
		(webview as ICodexTrackedWebview)[CODEX_WEBVIEW_READY_SYMBOL] = false;
	}
}

export function sanitizeCodexConversationId(idOrResource: string | URI | undefined): string | undefined {
	let raw: string | undefined;
	if (typeof idOrResource === 'string') {
		raw = idOrResource.trim();
	} else if (URI.isUri(idOrResource) && idOrResource.scheme === 'aexus-codex') {
		raw = idOrResource.path.replace(/^\/+/, '').trim();
	}
	if (!raw || raw === '.' || raw === '..' || raw.includes('..') || !CODEX_SAFE_CONVERSATION_ID_RE.test(raw)) {
		return undefined;
	}
	return raw;
}

export interface ICodexNavigateOptions {
	/**
	 * When true (fresh cold Codex custom editor opens), wait for webview readiness
	 * before posting `navigate-to-route` once instead of sending on a 50ms timer and
	 * replaying again on `'ready'`. A single longer fallback timer guards against
	 * webviews that never emit an app-ready message.
	 */
	readonly waitForReady?: boolean;
	/**
	 * Fallback delay in milliseconds when `waitForReady` is true and no readiness
	 * message arrives. Defaults to `1500` ms.
	 */
	readonly fallbackTimeoutMs?: number;
}

const CODEX_FRESH_NAV_FALLBACK_DELAY_MS = 1500;

function extractCodexRouteConversationId(routePath: string): string | undefined {
	const match = /^\/local\/([^/?#]+)/.exec(routePath);
	return match ? sanitizeCodexConversationId(match[1]) : undefined;
}

export function postCodexNavigateToRoute(editor: EditorInput | undefined, routePath: string, options?: ICodexNavigateOptions): boolean {
	if (!editor || editor.isDisposed()) {
		return false;
	}
	if (!(editor instanceof WebviewInput) || editor.viewType !== CODEX_EDITOR_VIEW_TYPE) {
		return false;
	}
	const webview = editor.webview as unknown as ICodexTrackedWebview | undefined;
	if (typeof webview?.postMessage !== 'function') {
		return false;
	}
	ensureCodexWebviewReadinessTracked(editor, webview);

	if (webview[CODEX_PENDING_NAV_SYMBOL]) {
		webview[CODEX_PENDING_NAV_SYMBOL]?.dispose();
		webview[CODEX_PENDING_NAV_SYMBOL] = undefined;
		webview[CODEX_STRIP_PENDING_NAV_SYMBOL]?.();
	}

	const targetConversationId = extractCodexRouteConversationId(routePath);
	const isStillValidTarget = (): boolean => {
		if (editor.isDisposed()) {
			return false;
		}
		if (targetConversationId && editor.agentSessionResource?.scheme === 'aexus-codex') {
			const boundId = sanitizeCodexConversationId(editor.agentSessionResource);
			if (boundId && boundId !== targetConversationId) {
				return false;
			}
		}
		return true;
	};
	if (!isStillValidTarget()) {
		return false;
	}

	const payload = { type: 'navigate-to-route', path: routePath };
	const sendOnce = (): Promise<boolean> => {
		if (!isStillValidTarget()) {
			return Promise.resolve(false);
		}
		return Promise.resolve(webview.postMessage(payload))
			.then(result => result !== false)
			.catch(() => false);
	};

	if (typeof webview.onMessage !== 'function') {
		void sendOnce();
		return true;
	}

	// Cold / reviving / late-attached / already-ready webview:
	// - When `alreadyReady` is true, send immediately through the same delivery-checked `deliver()`
	//   path and keep the `ready` listener armed until `postMessage` actually succeeds (`result !== false`),
	//   so a failed/rejected immediate post still retries cleanly on a subsequent `'ready'` event.
	// - When `waitForReady` is true (fresh open), wait for webview readiness and post ONCE
	//   (no 50ms premature send + replay double-post), with a single longer fallback timer.
	// - Otherwise (reused/borrowed late-attached tabs), coalesce rapid superseding clicks into
	//   a single 50ms send while keeping a one-shot explicit `ready` replay if React mounts later.
	const alreadyReady = Boolean(webview[CODEX_WEBVIEW_READY_SYMBOL]);
	const waitForReady = Boolean(options?.waitForReady);
	const timerDelayMs = waitForReady
		? Math.max(0, options?.fallbackTimeoutMs ?? CODEX_FRESH_NAV_FALLBACK_DELAY_MS)
		: CODEX_NAV_COALESCE_DELAY_MS;

	let disposed = false;
	let sent = false;
	let delivering = false;
	let retryOnDeliverFailure = false;
	let msgSub: IDisposable | undefined;
	let disposeSub: IDisposable | undefined;
	let coalesceTimer: ReturnType<typeof setTimeout> | undefined;

	const handle: ICodexPendingNavHandle = {
		hasSent: () => sent,
		targetPath: routePath,
		dispose: () => {
			if (disposed) {
				return;
			}
			disposed = true;
			if (coalesceTimer !== undefined) {
				clearTimeout(coalesceTimer);
				coalesceTimer = undefined;
			}
			msgSub?.dispose();
			msgSub = undefined;
			disposeSub?.dispose();
			disposeSub = undefined;
			if (webview[CODEX_PENDING_NAV_SYMBOL] === handle) {
				webview[CODEX_PENDING_NAV_SYMBOL] = undefined;
			}
		},
	};
	webview[CODEX_PENDING_NAV_SYMBOL] = handle;
	disposeSub = editor.onWillDispose(() => {
		handle.dispose();
		webview[CODEX_STRIP_PENDING_NAV_SYMBOL]?.();
	});

	const deliver = (disposeOnSuccess: boolean) => {
		if (disposed) {
			return;
		}
		if (!isStillValidTarget()) {
			handle.dispose();
			return;
		}
		delivering = true;
		void sendOnce().then(delivered => {
			delivering = false;
			if (disposed) {
				return;
			}
			if (delivered) {
				sent = true;
				if (disposeOnSuccess) {
					handle.dispose();
				}
				return;
			}
			if (!isStillValidTarget()) {
				handle.dispose();
				return;
			}
			if (retryOnDeliverFailure) {
				retryOnDeliverFailure = false;
				deliver(disposeOnSuccess);
			}
		});
	};

	if (!alreadyReady) {
		coalesceTimer = setTimeout(() => {
			coalesceTimer = undefined;
			if (!disposed && !sent && !delivering && !webview[CODEX_WEBVIEW_READY_SYMBOL]) {
				deliver(waitForReady);
			}
		}, timerDelayMs);
	}

	msgSub = webview.onMessage(event => {
		if (disposed || !isStillValidTarget()) {
			handle.dispose();
			return;
		}
		if (!isCodexWebviewAppReadyMessage(event)) {
			return;
		}
		if (coalesceTimer !== undefined) {
			clearTimeout(coalesceTimer);
			coalesceTimer = undefined;
		}
		webview[CODEX_WEBVIEW_READY_SYMBOL] = true;
		if (alreadyReady || waitForReady) {
			if (sent) {
				handle.dispose();
				return;
			}
			if (delivering) {
				retryOnDeliverFailure = true;
				return;
			}
			deliver(true);
			return;
		}
		const shouldReplay = !sent || isCodexWebviewExplicitReadyMessage(event);
		if (!shouldReplay) {
			handle.dispose();
			return;
		}
		if (delivering) {
			retryOnDeliverFailure = true;
			return;
		}
		deliver(true);
	});

	if (alreadyReady) {
		deliver(true);
	}
	return true;
}

export function navigateCodexEditorToConversation(editor: EditorInput | undefined, idOrResource: string | URI | undefined, options?: ICodexNavigateOptions): boolean {
	if (!editor || editor.isDisposed() || isProvisionalDraftEditor(editor)) {
		return false;
	}
	if (!(editor instanceof WebviewInput) || editor.viewType !== CODEX_EDITOR_VIEW_TYPE) {
		return false;
	}
	const id = sanitizeCodexConversationId(idOrResource);
	if (!id) {
		return false;
	}
	const querySuffix = extractCodexHostQuery(editor);
	const routePath = querySuffix ? `/local/${id}?${querySuffix}` : `/local/${id}`;
	return postCodexNavigateToRoute(editor, routePath, options);
}

export function normalizeCodexHostQuery(query: string | undefined): string {
	if (!query) {
		return '';
	}
	return extractCodexHostQuery(URI.from({ scheme: 'openai-codex', authority: 'route', path: '/local/x', query })) ?? '';
}

export function codexEditorResource(id?: string, codexHostQuery?: string): URI {
	const query = id ? normalizeCodexHostQuery(codexHostQuery) : '';
	return URI.from({
		scheme: 'openai-codex',
		authority: 'route',
		path: id ? `/local/${id}` : '/extension/panel/new',
		...(query ? { query } : {}),
		fragment: id ? '' : generateUuid(),
	});
}

interface NativeTarget {
	readonly resource: URI;
	readonly nativeId?: string;
	readonly label?: string;
	readonly provisional?: boolean;
	readonly unmaterialized?: boolean;
	readonly secretary?: boolean;
	readonly nativeUnsupported?: boolean;
	readonly appDataDir?: AntigravityAppDataDir;
	readonly pinned?: boolean;
	readonly sticky?: boolean;
	readonly index?: number;
	readonly preserveLabel?: boolean;
	readonly shouldCommit?: () => boolean;
	readonly projectUri?: URI;
	readonly codexHostQuery?: string;
}

interface IInFlightNativeOpenResult {
	readonly result: boolean;
	readonly cancelled: boolean;
	readonly opened?: EditorInput;
}

const REMOTE_NATIVE_UNSUPPORTED_TTL_MS = 5 * 60 * 1000;
const remoteNativeUnsupportedUntil = new Map<string, number>();
const explicitBuiltInChatFallbacks = new WeakSet<EditorInput>();
const inFlightNativeOpens = new Map<string, { readonly promise: Promise<IInFlightNativeOpenResult>; readonly cancellable: boolean }>();

function remoteUnsupportedKey(alias: string, engine?: string): string {
	const hostKey = alias.trim().toLowerCase();
	if (!hostKey) { return ''; }
	const engineKey = engine ? normalizeAdeShortEngineId(engine) : '*';
	return `${hostKey}#${engineKey || '*'}`;
}

export function markRemoteNativeUnsupported(alias: string, engine?: string): void {
	const key = remoteUnsupportedKey(alias, engine);
	if (key) {
		remoteNativeUnsupportedUntil.set(key, Date.now() + REMOTE_NATIVE_UNSUPPORTED_TTL_MS);
	}
}

export function isRemoteNativeUnsupported(alias: string, engine?: string): boolean {
	const now = Date.now();
	const checkKey = (key: string): boolean => {
		if (!key) { return false; }
		const until = remoteNativeUnsupportedUntil.get(key);
		if (until === undefined) { return false; }
		if (now >= until) {
			remoteNativeUnsupportedUntil.delete(key);
			return false;
		}
		return true;
	};
	if (engine && checkKey(remoteUnsupportedKey(alias, engine))) {
		return true;
	}
	return checkKey(remoteUnsupportedKey(alias));
}

export function clearRemoteNativeUnsupportedForTest(): void {
	remoteNativeUnsupportedUntil.clear();
}

export function markExplicitBuiltInChatFallback(editor: EditorInput): void {
	explicitBuiltInChatFallbacks.add(editor);
}

export function isExplicitBuiltInChatFallback(editor: EditorInput | undefined): boolean {
	return Boolean(editor && explicitBuiltInChatFallbacks.has(editor));
}

export function nativeRemoteRequest(folder: URI, engine: string, id?: string): URI {
	return URI.from({ scheme: 'aexus-native', authority: 'aexus+' + folder.authority, path: folder.path, query: engine, fragment: id });
}

export async function openRemoteConversation(instantiation: IInstantiationService, request: URI): Promise<void> {
	const workspace = instantiation.invokeFunction(accessor => accessor.get(IWorkspaceContextService)).getWorkspace();
	const folder = workspace.folders.find(f => f.uri.scheme === Schemas.vscodeRemote && f.uri.authority === request.authority && f.uri.path === request.path);
	if (!folder || !request.authority.startsWith('aexus+')) { throw new Error('The remote project does not match the requested conversation.'); }
	const engine = normalizeAdeShortEngineId(request.query);
	const id = request.fragment;
	const target = id ? { resource: URI.from({ scheme: 'aexus-' + engine, path: '/' + id }), nativeId: id } : undefined;
	await openNativeEditor(instantiation, engine, folder.uri, target);
}

export async function openNativeEditor(
	instantiation: IInstantiationService, engineId: string, project?: URI, target?: NativeTarget, isCurrent?: () => boolean,
): Promise<boolean> {
	const targetHostScope = normalizeAdeShortEngineId(engineId) === 'codex' ? normalizeCodexHostQuery(target?.codexHostQuery) : '';
	const coalesceKey = target ? (targetHostScope ? `${target.resource.toString()}\0${targetHostScope}` : target.resource.toString()) : undefined;
	if (coalesceKey) {
		while (true) {
			const existing = inFlightNativeOpens.get(coalesceKey);
			if (existing) {
				const settled = await existing.promise;
				if (isCurrent && !isCurrent()) {
					return true;
				}
				if (!settled.cancelled) {
					if (existing.cancellable && !isCurrent && settled.result && settled.opened && !settled.opened.isDisposed()) {
						const groups = instantiation.invokeFunction(accessor => accessor.get(IEditorGroupsService));
						const group = groups.groups.find(g => !(g as { readonly pageHidden?: boolean }).pageHidden && g.editors.includes(settled.opened!));
						if (group) {
							await group.openEditor(settled.opened, { pinned: true, preserveFocus: false });
						}
					}
					return settled.result;
				}
				continue;
			}
			const entry: { promise: Promise<IInFlightNativeOpenResult>; readonly cancellable: boolean } = {
				promise: undefined!,
				cancellable: Boolean(isCurrent),
			};
			entry.promise = doOpenNativeEditor(instantiation, engineId, project, target, isCurrent).finally(() => {
				if (inFlightNativeOpens.get(coalesceKey) === entry) {
					inFlightNativeOpens.delete(coalesceKey);
				}
			});
			inFlightNativeOpens.set(coalesceKey, entry);
			return (await entry.promise).result;
		}
	}
	return (await doOpenNativeEditor(instantiation, engineId, project, target, isCurrent)).result;
}

async function doOpenNativeEditor(
	instantiation: IInstantiationService, engineId: string, project?: URI, target?: NativeTarget, isCurrent?: () => boolean,
): Promise<IInFlightNativeOpenResult> {
	const engine = normalizeAdeShortEngineId(engineId);
	const extensionId = ADE_ENGINE_EXTENSIONS[engine as AdeEngineId];
	if (!extensionId || target?.secretary) { return { result: false, cancelled: false }; }

	const { editors, groups, commands, extensions, projects, notifications } = instantiation.invokeFunction(accessor => ({
		editors: accessor.get(IEditorService), groups: accessor.get(IEditorGroupsService), commands: accessor.get(ICommandService), extensions: accessor.get(IExtensionService),
		projects: accessor.get(IProjectNavigationService), notifications: accessor.get(INotificationService),
	}));

	const info = target && (!target.nativeId || !project || target.provisional)
		? await commands.executeCommand<NativeTarget | undefined>('aexus.agentEngines.info', target.resource) : undefined;
	if (isCurrent && !isCurrent()) { return { result: true, cancelled: true }; }
	const folder = project ?? URI.revive(info?.projectUri);
	if (info?.secretary) { return { result: false, cancelled: false }; }
	if (!folder) { throw new Error(localize('nativeMissingFolder', "Cannot open the session without its project.")); }
	const isDraft = Boolean(info?.unmaterialized || target?.unmaterialized || (info ? info.provisional : target?.provisional));
	const id = isDraft ? undefined : (info?.nativeId ?? target?.nativeId);
	if (target && !info && !target.nativeId && !(engine === 'codex' && Boolean(target.provisional))) { throw new Error(localize('nativeMissingId', "Could not resolve this conversation's native ID.")); }

	if (folder.scheme === AEXUS_SSH_SCHEME) {
		const alias = folder.authority;
		if (isRemoteNativeUnsupported(alias, engine)) {
			return { result: false, cancelled: false };
		}
		const sshCtx = await commands.executeCommand<{ readonly os?: string; readonly alias?: string } | undefined>('aexus.ade.getCloudHostSshContext', alias).catch(() => undefined);
		if (isCurrent && !isCurrent()) { return { result: true, cancelled: true }; }
		if (sshCtx?.os === 'windows') {
			// Windows SSH hosts do not run the POSIX aexus-code-server; open directly in
			// Aexus Code's built-in ChatEditorInput which natively supports Windows SSH.
			return { result: false, cancelled: false };
		}
		const canonicalAlias = sshCtx?.alias?.trim() || alias;
		if (canonicalAlias && isRemoteNativeUnsupported(canonicalAlias, engine)) {
			return { result: false, cancelled: false };
		}
		const targetFolder = canonicalAlias && canonicalAlias !== folder.authority ? folder.with({ authority: canonicalAlias }) : folder;
		await commands.executeCommand('_aexus.openRemoteTab', nativeRemoteRequest(targetFolder, engine, id), target?.resource, target?.label ?? info?.label);
		return { result: true, cancelled: false };
	}
	let resolvedAppDataDir: AntigravityAppDataDir | undefined = target?.appDataDir ?? info?.appDataDir;
	if (engine === 'antigravity' && target && id && folder.scheme === Schemas.file) {
		const agyInfo = (info && (info.nativeUnsupported !== undefined || info.appDataDir !== undefined))
			? info
			: (target.nativeUnsupported !== undefined || target.appDataDir !== undefined)
				? target
				: await commands.executeCommand<NativeTarget | undefined>('aexus.agentEngines.info', target.resource).catch(() => undefined);
		if (isCurrent && !isCurrent()) { return { result: true, cancelled: true }; }
		resolvedAppDataDir = agyInfo?.appDataDir ?? resolvedAppDataDir;
		if (agyInfo?.nativeUnsupported) {
			return { result: false, cancelled: false };
		}
		if (resolvedAppDataDir === 'antigravity-cli') {
			const { ensureAntigravityHubRunning } = await import('./adeSessionEditor.js');
			const cliHubUrl = await ensureAntigravityHubRunning('antigravity-cli');
			if (isCurrent && !isCurrent()) { return { result: true, cancelled: true }; }
			if (!cliHubUrl) {
				return { result: false, cancelled: false };
			}
		}
	}
	const extension = await extensions.getExtension(extensionId);
	if (!extension && target?.resource) { return { result: false, cancelled: false }; }
	if (folder.scheme === Schemas.vscodeRemote && extension?.extensionLocation.scheme !== Schemas.vscodeRemote) {
		notifications.error(localize('missingRemoteNativeAgent', "Install or enable {0} on the remote host to open this conversation.", extensionId));
		return { result: true, cancelled: false };
	}
	if (!extension) {
		notifications.warn(localize('missingNativeAgent', "Install or enable {0} to open this conversation.", extensionId));
		if (!isCurrent) { await commands.executeCommand('workbench.extensions.search', '@id:' + extensionId); }
		return { result: true, cancelled: false };
	}
	if (folder) { projects.bindCodingAgentProject(extensionId, folder); }
	await extensions.activateById(extension.identifier, { extensionId: extension.identifier, startup: false, activationEvent: 'onStartupFinished' });

	if (isCurrent && !isCurrent()) { return { result: true, cancelled: true }; }
	// A deferred page tab may finish resolving while its page menu is open.
	// Stay on the current page: only reuse an editor already open in a visible current-page group.
	const reveal = {
		pinned: target?.pinned ?? true,
		...(target?.sticky ? { sticky: true } : {}),
		...(target?.index !== undefined && target.index >= 0 ? { index: target.index } : {}),
		preserveFocus: !!isCurrent,
	};
	const targetCodexHostQuery = engine === 'codex' ? normalizeCodexHostQuery(target?.codexHostQuery ?? info?.codexHostQuery) : '';
	const rememberSession = (editor: EditorInput) => {
		if (target) {
			openedSessions.set(editor, {
				resource: target.resource, projectUri: folder, nativeId: info?.nativeId ?? target.nativeId,
				provisional: info?.provisional ?? target.provisional, unmaterialized: info?.unmaterialized ?? target.unmaterialized,
				...(resolvedAppDataDir ? { appDataDir: resolvedAppDataDir } : {}),
				codexHostQuery: targetCodexHostQuery, label: target.label ?? info?.label,
			});
		}
	};
	const currentPageGroups = groups.groups.filter(g => !(g as { readonly pageHidden?: boolean }).pageHidden);
	const matchesTarget = (editor: EditorInput) => !editor.isDisposed()
		&& nativeSessionResource(editor)?.toString() === target?.resource.toString()
		&& (engine !== 'codex' || editorCodexHostQuery(editor) === targetCodexHostQuery);
	const previousGroup = target && currentPageGroups.find(g => g.editors.some(matchesTarget));
	const previous = target && previousGroup?.editors.find(matchesTarget);
	if (previous && previousGroup && !(engine === 'pi' && previous.typeId === 'workbench.input.adeExtensionWebview')) {
		if (target?.shouldCommit && !target.shouldCommit()) { return { result: false, cancelled: true }; }
		if (resolvedAppDataDir && previous.typeId === 'workbench.input.adeExtensionWebview') {
			const webviewInput = previous as AdeExtensionWebviewEditorInput;
			if (webviewInput.conversation.appDataDir !== resolvedAppDataDir) {
				webviewInput.conversation = { ...webviewInput.conversation, appDataDir: resolvedAppDataDir };
			}
		}
		await previousGroup.openEditor(previous, reveal);
		if (!previous.isDisposed()) {
			rememberSession(previous);
			if (engine === 'codex' && id && !isDraft) {
				navigateCodexEditorToConversation(previous, id);
			}
			return { result: true, cancelled: false, opened: previous };
		}
	}
	if (target && !isCurrent && groups.activeGroup) {
		const hiddenPageGroups = groups.groups.filter(g => Boolean((g as { readonly pageHidden?: boolean }).pageHidden));
		const hiddenGroup = hiddenPageGroups.find(g => g.editors.some(matchesTarget));
		const hiddenEditor = hiddenGroup?.editors.find(matchesTarget);
		if (hiddenGroup && hiddenEditor) {
			const { borrowSingletonSessionEditor, isSingletonSessionEditor } = await import('./adeSessionsService.js');
			if (isSingletonSessionEditor(hiddenEditor)) {
				const borrowed = await borrowSingletonSessionEditor(instantiation, hiddenGroup, hiddenEditor, groups.activeGroup, {
					...target,
					label: target.label || info?.label || hiddenEditor.getName(),
					projectUri: folder,
				});
				if (borrowed && !hiddenEditor.isDisposed()) {
					rememberSession(hiddenEditor);
					if (engine === 'codex' && id && !isDraft) {
						navigateCodexEditorToConversation(hiddenEditor, id);
					}
					return { result: true, cancelled: false, opened: hiddenEditor };
				}
			}
		}
	}

	if (engine === 'pi') {
		const file = id ? await commands.executeCommand<string | undefined>('aexus.agentEngines.piSessionFile', id) : undefined;
		if (isCurrent && !isCurrent()) { return { result: true, cancelled: true }; }
		if (id && !file) { throw new Error(adeBi('Pi session file not found.', '找不到该 Pi 会话的历史文件。')); }
		const panel = await openPiEditor(instantiation, file, isCurrent);
		if (target) {
			bindSession(panel, target.resource);
			rememberSession(panel);
		}
		return { result: true, cancelled: false, opened: panel };
	}

	if (engine === 'codex') {
		// Use the same custom editor route as the built-in "New Codex Panel"
		// action and the extension's local conversation links.
		if (id && folder?.scheme !== Schemas.vscodeRemote) {
			void Promise.resolve(commands.executeCommand('aexus.agentEngines.prepareCodexImages', id))
				.catch(error => console.warn('Unable to recover Codex clipboard images', error));
		}
		if (isCurrent && !isCurrent()) { return { result: true, cancelled: true }; }
		if (target?.shouldCommit && !target.shouldCommit()) { return { result: false, cancelled: true }; }
		const pane = await editors.openEditor({ resource: codexEditorResource(id, targetCodexHostQuery), options: { ...reveal, override: CODEX_EDITOR_VIEW_TYPE } });
		const opened = pane?.input;
		if (!opened || opened.isDisposed()) {
			return { result: false, cancelled: false };
		}
		if (target) {
			rememberSession(opened);
			if (isDraft) {
				// Never bind a provisional/unmaterialized placeholder UUID onto agentSessionResource:
				// CustomEditorInputSerializer would otherwise persist it and restore `/local/<placeholder>`.
				if (!opened.resource || opened.resource.path === '/extension/panel/new') {
					markProvisionalDraftEditor(opened, target.resource, targetCodexHostQuery);
				}
			} else {
				bindSession(opened, target.resource);
				clearProvisionalDraftEditor(opened);
				if (id) {
					navigateCodexEditorToConversation(opened, id, { waitForReady: true });
				}
			}
		}
		return { result: true, cancelled: false, opened };
	}

	if (engine === 'claude') {
		await commands.executeCommand('claude-vscode.primaryEditor.open', id);
	} else if (engine === 'kilo') {
		await commands.executeCommand('kilo-code.new.openInTab');
		if (id) { notifications.status(adeBi('Select this conversation from Kilo Code history.', '请从 Kilo Code 历史列表选择该会话。')); }
	} else if (engine === 'opencode' && folder) {
		// The remote extension API presents its workspace as a file URI. A string
		// command argument does not get the URI transformation applied to it.
		const localFolder = folder.scheme === Schemas.vscodeRemote ? folder.with({ scheme: Schemas.file, authority: '' }) : folder;
		const workspace = { workspaceId: localFolder.toString(), dir: localFolder.fsPath };
		if (id) { await commands.executeCommand('opencode-ui.openSessionById', workspace, id); }
		else { await commands.executeCommand('opencode-ui.newSessionAndOpen', workspace); }
	} else {
		const view = panelViews.get(engine);
		if (!view) { return { result: false, cancelled: false }; }
		const { AdeExtensionWebviewEditorInput } = await import('./adeSessionEditor.js');
		if (isCurrent && !isCurrent()) { return { result: true, cancelled: true }; }
		if (target?.shouldCommit && !target.shouldCommit()) { return { result: false, cancelled: true }; }
		const input = instantiation.createInstance(AdeExtensionWebviewEditorInput, engine, view, extensionId, engineId, {
			projectId: folder?.toString(), session: target?.resource.toString(), nativeId: id,
			label: target?.label || info?.label,
			...(target?.preserveLabel ? { preserveLabel: true } : {}),
			draft: target ? undefined : generateUuid(),
			...(resolvedAppDataDir ? { appDataDir: resolvedAppDataDir } : {}),
		});
		rememberSession(input);
		await editors.openEditor(input, reveal);
		if (id && engine !== 'antigravity') {
			notifications.status(localize('nativePickHistory', "Select this conversation from {0} history.", input.getName()));
		}
		return { result: true, cancelled: false, opened: input };
	}
	const active = editors.activeEditor;
	const KNOWN_NATIVE_CONVERSATION_VIEW_TYPES = new Set<string>([
		'mainThreadWebview-claudeVSCodePanel',
		CODEX_EDITOR_VIEW_TYPE,
		'mainThreadWebview-piAgent.session',
		'mainThreadWebview-kilo-code.new.TabPanel',
		'mainThreadWebview-opencode-ui.panel',
		'mainThreadWebview-opencode-ui.session',
	]);
	if (
		active instanceof WebviewInput
		&& active.webview.extension?.id.value.toLowerCase() === extensionId
		&& KNOWN_NATIVE_CONVERSATION_VIEW_TYPES.has(active.viewType)
	) {
		active.agentSessionResource = target?.resource;
		rememberSession(active);
	}
	return { result: true, cancelled: false, opened: active };
}
