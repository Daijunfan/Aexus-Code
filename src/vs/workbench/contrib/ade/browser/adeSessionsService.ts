/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { IntervalTimer, RunOnceScheduler } from '../../../../base/common/async.js';
import { CancellationToken } from '../../../../base/common/cancellation.js';
import { Emitter, Event } from '../../../../base/common/event.js';
import { DisposableStore } from '../../../../base/common/lifecycle.js';
import { LRUCache } from '../../../../base/common/map.js';
import { Schemas } from '../../../../base/common/network.js';
import { isEqual, joinPath } from '../../../../base/common/resources.js';
import { ThemeIcon } from '../../../../base/common/themables.js';
import { URI } from '../../../../base/common/uri.js';
import { localize } from '../../../../nls.js';
import { AEXUS_SSH_SCHEME } from '../../../../platform/ade/common/adeCloudHosts.js';
import {
	ADE_ENABLED_ENGINES_CONFIG_KEY,
	ADE_ENGINE_EXTENSIONS,
	ADE_REGISTERED_ENGINES,
	AdeEngineId,
	isAdeEngineEnabled,
	normalizeEnabledAdeEngines,
	normalizeShortAdeEngineIdOrUndefined,
} from '../../../../platform/ade/common/adeModels.js';
import { ICommandService } from '../../../../platform/commands/common/commands.js';
import { ConfigurationTarget, IConfigurationService } from '../../../../platform/configuration/common/configuration.js';
import { EditorActivation } from '../../../../platform/editor/common/editor.js';
import { createDecorator, IInstantiationService } from '../../../../platform/instantiation/common/instantiation.js';
import { IStorageService } from '../../../../platform/storage/common/storage.js';
import { isDark } from '../../../../platform/theme/common/theme.js';
import { IThemeService } from '../../../../platform/theme/common/themeService.js';
import { IUriIdentityService } from '../../../../platform/uriIdentity/common/uriIdentity.js';
import { EditorInput } from '../../../common/editor/editorInput.js';
import { IEditorGroup, IEditorGroupsService } from '../../../services/editor/common/editorGroupsService.js';
import { IEditorService } from '../../../services/editor/common/editorService.js';
import { IExtensionService } from '../../../services/extensions/common/extensions.js';
import { WebviewInput } from '../../webviewPanel/browser/webviewEditorInput.js';
import { editorCodexHostQuery, isExplicitBuiltInChatFallback, isProvisionalDraftEditor, markExplicitBuiltInChatFallback, nativeSessionResource, navigateCodexEditorToConversation, normalizeCodexHostQuery, openNativeEditor } from './adeNativeEditor.js';
import { AdeSessionSelection, AdeSessionTree } from './adeSessionTree.js';
import { IChatWidgetService } from '../../chat/browser/chat.js';
import { ChatEditorInput } from '../../chat/browser/widgetHosts/editor/chatEditorInput.js';
import { IChatSessionItem, IChatSessionsService } from '../../chat/common/chatSessionsService.js';
import { IAdeSession, isStandaloneAgentSessionResource, normalizeAdeShortEngineId } from '../common/ade.js';

const GENERIC_SESSION_TITLES = new Set([
	'codex',
	'claude',
	'claude code',
	'antigravity',
	'opencode',
	'kilo',
	'kilo code',
	'pi',
	'cline',
	'dsh',
	'new session',
	'new chat',
	'new',
	'chat',
	'untitled',
	'aexus code',
	'visual studio code',
	'code - oss',
	'welcome',
	'remote session',
]);

const FALLBACK_SESSION_TITLE_RE = /^[a-z0-9_-]+\s+session\s+[0-9a-f]{6,}$/i;

export const MAX_SESSION_TITLE_LENGTH = 240;

export function sanitizeSessionTitle(raw: string | undefined, maxLength = MAX_SESSION_TITLE_LENGTH): string {
	if (!raw) {
		return '';
	}
	const collapsed = raw.replace(/\s+/g, ' ').trim();
	if (!collapsed) {
		return '';
	}
	if (collapsed.length <= maxLength) {
		return collapsed;
	}
	return `${collapsed.slice(0, Math.max(1, maxLength - 1)).trimEnd()}…`;
}

export function isGenericSessionTitle(title: string | undefined): boolean {
	const trimmed = title?.trim();
	if (!trimmed) {
		return true;
	}
	return GENERIC_SESSION_TITLES.has(trimmed.toLowerCase()) || FALLBACK_SESSION_TITLE_RE.test(trimmed);
}

export interface IAdeEngine {
	readonly id: string;
	readonly name: string;
	readonly description: string;
	readonly icon?: URI | ThemeIcon;
	readonly remoteHost?: string;
	readonly remoteOs?: string;
}

export interface IAdeEngineAvailability extends IAdeEngine {
	readonly available: boolean;
}

export interface IAdeEngineProbeResult {
	readonly engines: readonly IAdeEngine[];
	readonly allEngines?: readonly IAdeEngineAvailability[];
	readonly remoteHost?: string;
	readonly remoteOs?: string;
	readonly error?: string;
}

export interface IAdeEngineSession extends IAdeSession {
	readonly nativeId?: string;
	readonly provisional?: boolean;
	readonly unmaterialized?: boolean;
	readonly nativeUnsupported?: boolean;
	readonly appDataDir?: 'antigravity' | 'antigravity-cli';
	readonly pinned?: boolean;
	readonly sticky?: boolean;
	readonly index?: number;
	readonly preserveLabel?: boolean;
	readonly shouldCommit?: () => boolean;
	readonly running?: boolean;
	readonly waiting?: boolean;
	readonly externalTurn?: boolean;
	readonly parentId?: string;
	readonly model?: string;
	readonly agentName?: string;
	readonly taskId?: string;
	readonly nativePending?: boolean;
	readonly wakeAt?: number;
	readonly secretary?: boolean;
	readonly customLabel?: boolean;
	readonly titlePending?: boolean;
	readonly codexHostQuery?: string;
	readonly projectUri: URI;
	readonly label: string;
	readonly updated?: number;
	readonly parentResource?: URI;
}

// Include the distinguishing suffix even for two sessions with the same title and project.
export function sessionDeletionTarget(session: Pick<IAdeEngineSession, 'nativeId' | 'resource' | 'projectUri'> & { engineName: string }, host?: string): string {
	const id = session.nativeId || session.resource.path;
	return [session.engineName, host, '#' + id.slice(-8)].filter(Boolean).join(' · ') + '\n' + session.projectUri.path;
}

// A deferred category tab and its native editor represent the same session.
export function sessionKey(input: EditorInput): string | undefined {
	if (input.resource?.scheme === 'aexus-page-tab') { return input.resource.query; }
	return (input instanceof ChatEditorInput ? input.sessionResource : nativeSessionResource(input))?.toString();
}

export function isGroupOnCurrentPage(group: IEditorGroup): boolean {
	return !(group as { readonly pageHidden?: boolean }).pageHidden;
}

/**
 * Editors backed by third-party single-instance panels (WebviewInput / CustomEditor)
 * cannot be duplicated across groups without losing sync or duplicating webviews.
 * Shared-surface editors (AdeExtensionWebviewEditorInput, RemoteAgentInput, ChatEditorInput)
 * natively share a single live surface/model across multiple pages.
 */
export function isSingletonSessionEditor(editor: EditorInput): boolean {
	if (editor instanceof ChatEditorInput) { return false; }
	const typeId = editor.typeId;
	if (typeId === 'workbench.input.adeRemote') {
		return Boolean((editor as { readonly hasLiveView?: boolean }).hasLiveView);
	}
	return typeId !== 'workbench.input.adePageTab'
		&& typeId !== 'workbench.input.adeExtensionWebview';
}

export function findSessionInGroups(groups: readonly IEditorGroup[], key: string, codexHostQuery?: string): { group: IEditorGroup; editor: EditorInput } | undefined {
	const checkCodexScope = key.startsWith('aexus-codex:');
	const targetHostQuery = checkCodexScope ? normalizeCodexHostQuery(codexHostQuery) : '';
	let placeholder: { group: IEditorGroup; editor: EditorInput } | undefined;
	for (const group of groups) {
		for (const editor of group.editors) {
			if (sessionKey(editor) !== key) { continue; }
			if (checkCodexScope && editorCodexHostQuery(editor) !== targetHostQuery) { continue; }
			if (editor.typeId !== 'workbench.input.adePageTab') {
				return { group, editor };
			}
			placeholder ??= { group, editor };
		}
	}
	return placeholder;
}

export async function borrowSingletonSessionEditor(
	instantiation: IInstantiationService,
	sourceGroup: IEditorGroup,
	existing: EditorInput,
	targetGroup: IEditorGroup,
	session: Pick<IAdeEngineSession, 'resource' | 'label'> & Partial<IAdeEngineSession>,
	targetIndex?: number,
): Promise<boolean> {
	const sourceIndex = sourceGroup.getIndexOfEditor(existing);
	if (sourceIndex < 0) { return false; }
	const wasActive = sourceGroup.activeEditor === existing;
	const sticky = Boolean(sourceGroup.isSticky?.(existing));

	let fullSession: IAdeEngineSession;
	const codexHostQuery = normalizeCodexHostQuery(session.codexHostQuery ?? editorCodexHostQuery(existing)) || undefined;
	const provisional = session.provisional || isProvisionalDraftEditor(existing) || undefined;
	if (session.projectUri && session.engineId) {
		fullSession = {
			...(session as IAdeEngineSession),
			...(provisional ? { provisional } : {}),
			...(codexHostQuery ? { codexHostQuery } : {}),
		};
	} else {
		const info = await instantiation.invokeFunction(accessor => accessor.get(ICommandService).executeCommand<Partial<IAdeEngineSession> | undefined>('aexus.agentEngines.info', session.resource)).catch(() => undefined);
		fullSession = {
			...info,
			...session,
			...(provisional ? { provisional } : {}),
			...(codexHostQuery ? { codexHostQuery } : {}),
			resource: session.resource,
			label: session.label || info?.label || existing.getName(),
			engineId: session.engineId || info?.engineId || session.resource.scheme,
			projectUri: session.projectUri ?? (info?.projectUri ? URI.revive(info.projectUri) : URI.from({ scheme: Schemas.file, path: '/' })),
		};
	}

	const { AdePageTab } = await import('./adePageTab.js');
	if (sourceGroup.getIndexOfEditor(existing) < 0) { return false; }
	const currentSourceIndex = sourceGroup.getIndexOfEditor(existing);
	const placeholder = instantiation.createInstance(AdePageTab, fullSession);
	// Insert placeholder BEFORE moving so a single-tab split group on the hidden page is never disposed.
	await sourceGroup.openEditor(placeholder, {
		index: currentSourceIndex,
		pinned: true,
		sticky,
		inactive: true,
		preserveFocus: true,
		activation: EditorActivation.PRESERVE,
	});
	sourceGroup.moveEditor(existing, targetGroup, { index: targetIndex, pinned: true, sticky });
	if (sticky) {
		targetGroup.stickEditor?.(existing);
	}
	if (wasActive && sourceGroup.getIndexOfEditor(placeholder) >= 0) {
		await sourceGroup.openEditor(placeholder, {
			pinned: true,
			sticky,
			preserveFocus: true,
			activation: EditorActivation.PRESERVE,
		});
	}
	return true;
}

function isChatEditorBusy(instantiation: IInstantiationService, input: ChatEditorInput, resource: URI): boolean {
	if (input.isDirty() || input.showConfirm()) {
		return true;
	}
	if (input.hasLiveModel() && !input.canReleaseIdleModel()) {
		return true;
	}
	const chatWidgets = instantiation.invokeFunction(accessor => {
		try { return accessor.get(IChatWidgetService); } catch { return undefined; }
	});
	const widget = chatWidgets?.getWidgetBySessionResource(resource);
	const inputState = widget?.viewModel?.model.inputModel.state.get();
	return Boolean(
		widget?.getInput().trim()
		|| inputState?.inputText?.trim()
		|| inputState?.attachments.length
		|| widget?.viewModel?.model.requestInProgress.get()
		|| widget?.viewModel?.model.getPendingRequests().length
	);
}

function safeEditorName(editor: EditorInput): string | undefined {
	try {
		return editor.getName();
	} catch {
		return undefined;
	}
}

function isGenuineNativeReplacement(candidate: EditorInput | undefined, oldChat: ChatEditorInput, resource: URI): boolean {
	return Boolean(
		candidate
		&& !candidate.isDisposed()
		&& candidate !== oldChat
		&& !(candidate instanceof ChatEditorInput)
		&& sessionKey(candidate) === resource.toString()
	);
}

async function closeEditorSafely(editors: IEditorService, group: IEditorGroup, editor: EditorInput): Promise<void> {
	if (typeof group.closeEditor === 'function') {
		await group.closeEditor(editor, { preserveFocus: true });
	} else if (typeof editors.closeEditor === 'function') {
		await editors.closeEditor({ editor, groupId: group.id }, { preserveFocus: true });
	}
}

export async function openAgentSessionInEditor(
	instantiation: IInstantiationService,
	editors: IEditorService,
	session: Pick<IAdeEngineSession, 'resource' | 'label'> & Partial<IAdeEngineSession>,
	sessions: IAdeSessionsService | undefined,
	isCurrent?: () => boolean,
): Promise<void> {
	const groupsService = instantiation.invokeFunction(accessor => {
		try { return accessor.get(IEditorGroupsService); } catch { return undefined; }
	});
	const allGroups = groupsService?.groups ?? [];
	const currentPageGroups = allGroups.filter(isGroupOnCurrentPage);
	const hiddenPageGroups = allGroups.filter(group => !isGroupOnCurrentPage(group));

	const resolveNativeUpgradeTarget = async () => {
		const needsInfo = (!session.nativeId && !session.unmaterialized)
			|| !session.projectUri
			|| session.provisional
			|| (session.resource.scheme === 'aexus-antigravity' && !session.appDataDir);
		const info = needsInfo
			? await Promise.resolve(instantiation.invokeFunction(accessor => {
				try {
					return accessor.get(ICommandService).executeCommand<Partial<IAdeEngineSession> | undefined>('aexus.agentEngines.info', session.resource);
				} catch {
					return undefined;
				}
			})).catch(() => undefined)
			: undefined;
		const secretary = session.secretary ?? info?.secretary;
		const nativeUnsupported = session.nativeUnsupported ?? info?.nativeUnsupported;
		const nativeId = session.nativeId ?? info?.nativeId;
		const unmaterialized = session.unmaterialized ?? info?.unmaterialized;
		const projectUri = session.projectUri ?? (info?.projectUri ? URI.revive(info.projectUri) : undefined);
		const appDataDir = session.appDataDir ?? info?.appDataDir;
		const eligible = Boolean(sessions?.openNativeEditor && !secretary && !nativeUnsupported && (nativeId || unmaterialized));
		return { eligible, info, projectUri, appDataDir };
	};

	let onHiddenPage: { group: IEditorGroup; editor: EditorInput } | undefined;
	// Only the page loader should turn an existing placeholder into a native editor.
	if (!isCurrent && isStandaloneAgentSessionResource(session.resource)) {
		const key = session.resource.toString();
		const targetCodexHostQuery = session.resource.scheme === 'aexus-codex' ? normalizeCodexHostQuery(session.codexHostQuery) : '';
		// 1. If already open on the current page, reveal it right here without duplicating —
		//    unless it is a degraded ChatEditorInput that is eligible for native UI upgrade.
		const onCurrentPage = findSessionInGroups(currentPageGroups, key, session.codexHostQuery);
		if (onCurrentPage) {
			if (sessions?.openNativeEditor && onCurrentPage.editor instanceof ChatEditorInput && !session.secretary && !session.nativeUnsupported) {
				const { eligible, info, projectUri, appDataDir } = await resolveNativeUpgradeTarget();
				if (eligible && !isChatEditorBusy(instantiation, onCurrentPage.editor, session.resource)) {
					const oldChat = onCurrentPage.editor;
					const originalIndex = typeof onCurrentPage.group.getIndexOfEditor === 'function' ? onCurrentPage.group.getIndexOfEditor(oldChat) : -1;
					const wasSticky = Boolean(onCurrentPage.group.isSticky?.(oldChat));
					const wasPinned = typeof onCurrentPage.group.isPinned === 'function' ? onCurrentPage.group.isPinned(oldChat) : true;
					const existingLabel = safeEditorName(oldChat);
					const preserveExistingLabel = Boolean(existingLabel && !isGenericSessionTitle(existingLabel));
					const preservedLabel = preserveExistingLabel
						? existingLabel
						: (session.label || info?.label || existingLabel);
					const upgraded = await sessions.openNativeEditor(
						session.resource.scheme,
						projectUri,
						{
							...info,
							...session,
							label: preservedLabel,
							preserveLabel: preserveExistingLabel,
							pinned: wasPinned,
							sticky: wasSticky,
							...(originalIndex >= 0 ? { index: originalIndex } : {}),
							shouldCommit: () => !oldChat.isDisposed() && !isChatEditorBusy(instantiation, oldChat, session.resource),
							...(projectUri ? { projectUri } : {}),
							...(appDataDir ? { appDataDir } : {}),
							resource: session.resource,
						},
						isCurrent,
					);
					if (upgraded) {
						const activeAfter = onCurrentPage.group.activeEditor ?? editors.activeEditor;
						if (!activeAfter || !isGenuineNativeReplacement(activeAfter, oldChat, session.resource)) {
							return;
						}
						if (!oldChat.isDisposed() && isChatEditorBusy(instantiation, oldChat, session.resource)) {
							await closeEditorSafely(editors, onCurrentPage.group, activeAfter);
							await onCurrentPage.group.openEditor(oldChat, { pinned: wasPinned });
							return;
						}
						const activeIndex = typeof onCurrentPage.group.getIndexOfEditor === 'function'
							? onCurrentPage.group.getIndexOfEditor(activeAfter)
							: -1;
						if (activeIndex >= 0) {
							if (wasSticky && !onCurrentPage.group.isSticky?.(activeAfter)) {
								onCurrentPage.group.stickEditor?.(activeAfter);
							}
							// Never call moveEditor on unpinned preview tabs: EditorGroupView.moveEditor unconditionally pins.
							if (wasPinned && originalIndex >= 0 && activeIndex !== originalIndex && typeof onCurrentPage.group.moveEditor === 'function') {
								onCurrentPage.group.moveEditor(activeAfter, onCurrentPage.group, { index: originalIndex, pinned: true, sticky: wasSticky });
							}
						}
						if (!oldChat.isDisposed()) {
							await closeEditorSafely(editors, onCurrentPage.group, oldChat);
						}
						return;
					}
				}
			}
			await onCurrentPage.group.openEditor(onCurrentPage.editor, { pinned: true });
			if (session.resource.scheme === 'aexus-codex' && !session.unmaterialized && !session.provisional) {
				const revealed = onCurrentPage.editor instanceof WebviewInput
					? onCurrentPage.editor
					: (onCurrentPage.group.activeEditor
						&& sessionKey(onCurrentPage.group.activeEditor) === key
						&& editorCodexHostQuery(onCurrentPage.group.activeEditor) === targetCodexHostQuery
						? onCurrentPage.group.activeEditor
						: onCurrentPage.editor);
				navigateCodexEditorToConversation(revealed, session.nativeId ?? session.resource);
			}
			return;
		}
		// 2. If a single-instance third-party panel is open on a hidden page, hand it off to
		//    the current page while leaving a lightweight AdePageTab in its original slot.
		onHiddenPage = findSessionInGroups(hiddenPageGroups, key, session.codexHostQuery);
		if (onHiddenPage && isSingletonSessionEditor(onHiddenPage.editor) && groupsService?.activeGroup) {
			if (await borrowSingletonSessionEditor(instantiation, onHiddenPage.group, onHiddenPage.editor, groupsService.activeGroup, session)) {
				if (session.resource.scheme === 'aexus-codex' && !session.unmaterialized && !session.provisional) {
					navigateCodexEditorToConversation(onHiddenPage.editor, session.nativeId ?? session.resource);
				}
				return;
			}
		}
	}
	if (sessions?.openNativeEditor && isStandaloneAgentSessionResource(session.resource)
		&& await sessions.openNativeEditor(session.resource.scheme, session.projectUri, session, isCurrent)) {
		// Preserve copied tab on hidden page as a lightweight placeholder instead of deleting it.
		if (onHiddenPage?.editor instanceof ChatEditorInput && !isChatEditorBusy(instantiation, onHiddenPage.editor, session.resource)) {
			const hiddenIndex = onHiddenPage.group.getIndexOfEditor(onHiddenPage.editor);
			if (hiddenIndex >= 0) {
				const wasActive = onHiddenPage.group.activeEditor === onHiddenPage.editor;
				const sticky = onHiddenPage.group.isSticky(onHiddenPage.editor);
				const { AdePageTab } = await import('./adePageTab.js');
				const placeholder = instantiation.createInstance(AdePageTab, {
					...session,
					resource: session.resource,
					label: session.label || onHiddenPage.editor.getName(),
					engineId: session.engineId || session.resource.scheme,
					projectUri: session.projectUri ?? URI.from({ scheme: Schemas.file, path: '/' }),
				});
				await onHiddenPage.group.openEditor(placeholder, {
					index: hiddenIndex,
					pinned: true,
					sticky,
					inactive: !wasActive,
					preserveFocus: true,
					activation: EditorActivation.PRESERVE,
				});
				await closeEditorSafely(editors, onHiddenPage.group, onHiddenPage.editor);
			}
		}
		return;
	}
	if (isCurrent && !isCurrent()) { return; }
	const existingChat = currentPageGroups
		.flatMap(g => g.editors)
		.find((editor): editor is ChatEditorInput => editor instanceof ChatEditorInput && isEqual(editor.sessionResource, session.resource));
	const input = existingChat
		?? instantiation.createInstance(ChatEditorInput, session.resource, { title: { preferred: session.label } });
	if (session.customLabel) { input.setTitleOverride(session.label); }
	await editors.openEditor(input, { pinned: true });
}

export interface IAdeLiveProcessEntry {
	readonly pid: number;
	readonly engine: string;
	readonly sessionId?: string;
}

export interface IAdeLiveStatusResponse {
	readonly recentUpdates?: Readonly<Record<string, number>>;
	readonly runningResources?: readonly string[];
	readonly runningSessions?: readonly IAdeEngineSession[];
	readonly waitingResources?: readonly string[];
	readonly waitingSessions?: readonly IAdeEngineSession[];
	readonly openedResources?: readonly string[];
	readonly liveProcesses?: readonly IAdeLiveProcessEntry[];
}

export interface IAdeFastScanHostResponse {
	readonly ok: boolean;
	readonly sessions: readonly IAdeEngineSession[];
}

export interface IAdeSessionHistoryResponse {
	readonly engine?: string;
	readonly nativeId?: string;
	readonly messages?: readonly unknown[];
	readonly lastError?: string;
}

interface IAdeAttachOptions {
	readonly bindProject?: boolean;
	readonly includeSubagents?: boolean;
}

export const IAdeSessionsService = createDecorator<IAdeSessionsService>('adeSessionsService');

export interface IAdeSessionSearchMatch {
	readonly session: IAdeEngineSession;
	readonly matchSource: 'recent' | 'title' | 'project' | 'content';
	readonly snippet?: string;
}

export interface IAdeSessionSearchResponse {
	readonly results: readonly IAdeSessionSearchMatch[];
	readonly truncated: boolean;
}

export interface IAdeSessionsService {
	readonly _serviceBrand: undefined;
	openNativeEditor?(engine: string, project?: URI, target?: Pick<IAdeEngineSession, 'resource'> & Partial<IAdeEngineSession>, isCurrent?: () => boolean): Promise<boolean>;
	readonly onDidChangeEngines: Event<void>;
	readonly onDidChangeSessions: Event<void>;
	readonly onDidUpdateActivity?: Event<readonly IAdeEngineSession[]>;
	readonly onDidDeleteSession?: Event<URI>;
	getSessionTitle?(resource: URI): string | undefined;
	isCustomSessionTitle?(resource: URI): boolean;
	applyExternalTitleUpdate?(resource: URI, label: string, custom?: boolean): void;
	notifySessionBound?(resource: URI): void;
	refreshSessionTitle?(resource: URI): Promise<string | undefined>;
	syncTitles?(): void;
	isSessionRunning?(resource: URI): boolean;
	getSessionMeta?(resource: URI): IAdeEngineSession | undefined;
	getCachedSessions?(): readonly IAdeEngineSession[];
	setPassiveStreaming?(resource: URI, streaming: boolean): void;
	readonly onDidChangeSessionTitle?: Event<URI>;
	readonly onDidChangeSessionTitles?: Event<readonly URI[]>;
	readonly onDidRenameSession?: Event<{ resource: URI; label: string }>;
	catalog(): Promise<IAdeEngineSession[]>;
	secretary(engineId: string, fresh?: boolean, resume?: string, view?: 'nexus'): Promise<IAdeEngineSession>;
	secretaries(view?: 'nexus'): Promise<readonly (IAdeEngineSession & { current: boolean })[]>;
	getIcon(engineId: string): URI | ThemeIcon | undefined;
	getEngineName(engineId: string): string;
	getEnabledEngines?(): readonly AdeEngineId[];
	setEnabledEngines?(engines: readonly AdeEngineId[]): Promise<void>;
	getEngines(projectUri?: URI, options?: { readonly forceRefresh?: boolean; readonly includeDisabled?: boolean }): Promise<readonly IAdeEngine[]>;
	probeEnginesForProject?(projectUri?: URI, options?: { readonly forceRefresh?: boolean; readonly includeDisabled?: boolean }): Promise<IAdeEngineProbeResult>;
	create(engineId: string, projectUri: URI): Promise<IAdeEngineSession>;
	attach?(engineId: string, nativeId: string, projectUri?: URI, options?: IAdeAttachOptions): Promise<IAdeEngineSession>;
	list(engineId: string, projectUri?: URI): Promise<readonly IAdeEngineSession[]>;
	getLiveStatus?(): Promise<IAdeLiveStatusResponse | undefined>;
	fastLocalScan?(options?: { readonly maxPerEngine?: number; readonly timeoutMs?: number }): Promise<readonly IAdeEngineSession[] | undefined>;
	fastScanHost?(hostAlias: string, options?: { readonly maxPerEngine?: number; readonly timeoutMs?: number; readonly forceProbe?: boolean }): Promise<IAdeFastScanHostResponse | undefined>;
	searchSessions?(query: string, options?: { readonly projectUri?: URI; readonly maxResults?: number; readonly includeContent?: boolean }): Promise<IAdeSessionSearchResponse | undefined>;
	getHistory?(resource: URI): Promise<IAdeSessionHistoryResponse | undefined>;
	rename(session: IAdeSession, label: string): Promise<void | 'pending'>;
	delete(session: IAdeSession): Promise<void>;
	stop?(session: IAdeSession, options?: { readonly hostAlias?: string }): Promise<void>;
	deleteProjectSessions?(projectUri: URI): Promise<number>;
	getSessionInfo?(session: IAdeSession): Promise<{ nativeId?: string; provisional?: boolean; unmaterialized?: boolean; engine?: string } | undefined>;
	prefetch?(session: IAdeSession): Promise<void>;
}

interface IBuiltinEngine {
	id: string;
	name: string;
	available: boolean;
	remoteHost?: string;
	remoteOs?: string;
	error?: string;
}

function isSupportedContributionType(type: string): boolean {
	if (type === 'local' || type === 'openai-codex') {
		return false;
	}
	if (type.startsWith('aexus-')) {
		const shortId = normalizeAdeShortEngineId(type);
		return (ADE_REGISTERED_ENGINES as readonly string[]).includes(shortId);
	}
	return true;
}

export function schedulePassiveStreamingPrune(resources: Map<string, number>, ttl: number): IntervalTimer {
	const timer = new IntervalTimer();
	timer.cancelAndSet(() => {
		const cutoff = Date.now() - ttl;
		for (const [key, timestamp] of resources) {
			if (timestamp <= cutoff) { resources.delete(key); }
		}
	}, 60_000);
	return timer;
}

/** Adapts engine-owned sessions to the ADE catalog without owning transcripts or engine configuration. */
export class AdeSessionsService implements IAdeSessionsService {
	declare readonly _serviceBrand: undefined;
	private readonly deleted = new Emitter<URI>();
	readonly onDidDeleteSession = this.deleted.event;
	private readonly renamed = new Emitter<{ resource: URI; label: string }>();
	readonly onDidRenameSession = this.renamed.event;
	private readonly titleChanged = new Emitter<URI>();
	readonly onDidChangeSessionTitle = this.titleChanged.event;
	private readonly titlesChanged = new Emitter<readonly URI[]>();
	readonly onDidChangeSessionTitles = this.titlesChanged.event;
	private readonly pendingTitles = new Map<string, { label: string }>();
	private titleRevision = 0;
	private static readonly MAX_TITLES = 2_000;
	private readonly titles = new LRUCache<string, string>(AdeSessionsService.MAX_TITLES);
	private readonly titleIsCustom = new Map<string, string>();
	private readonly sessionMetaCache = new Map<string, IAdeEngineSession>();
	private readonly runningResources = new Set<string>();
	private readonly passiveStreamingResources = new Map<string, number>();
	private static readonly MAX_SESSION_META_CACHE = 512;
	private static readonly PASSIVE_STREAMING_STALE_MS = 10 * 60 * 1000;
	private readonly activity = new Emitter<readonly IAdeEngineSession[]>();
	readonly onDidUpdateActivity = this.activity.event;
	private readonly enabledEnginesChanged = new Emitter<void>();
	private readonly disposables = new DisposableStore();
	private readonly restoreInFlight = new WeakSet<ChatEditorInput>();
	private readonly restoreCompleted = new WeakSet<ChatEditorInput>();
	private readonly restoreAttempts = new WeakMap<ChatEditorInput, { readonly retryAt: number; readonly gen: number }>();
	private readonly missingInfoRetries = new WeakMap<ChatEditorInput, number>();
	private readonly refreshTitleInFlight = new Map<string, Promise<string | undefined>>();
	private _syncingTitles = false;
	private readonly titleSync = this.disposables.add(new RunOnceScheduler(() => this.syncTitlesNow(), 50));
	private readonly restoreRetryScheduler = this.disposables.add(new RunOnceScheduler(() => {
		if (!this.disposed) {
			this.syncTitles();
		}
	}, 500));
	private providerGeneration = 0;
	private disposed = false;

	openNativeEditor(engine: string, project?: URI, target?: Pick<IAdeEngineSession, 'resource'> & Partial<IAdeEngineSession>, isCurrent?: () => boolean): Promise<boolean> {
		return openNativeEditor(this.instantiation, engine, project, target, isCurrent);
	}

	dispose(): void {
		this.disposed = true;
		this.titleSync.flush();
		this.disposables.dispose();
		this.activity.dispose();
		this.enabledEnginesChanged.dispose();
		this.deleted.dispose();
		this.renamed.dispose();
		this.titleChanged.dispose();
		this.titlesChanged.dispose();
	}

	constructor(
		@IChatSessionsService private readonly sessions: IChatSessionsService,
		@ICommandService private readonly commands: ICommandService,
		@IExtensionService private readonly extensions: IExtensionService,
		@IUriIdentityService private readonly identity: IUriIdentityService,
		@IThemeService private readonly themeService: IThemeService,
		@IEditorService private readonly editors: IEditorService,
		@IInstantiationService private readonly instantiation: IInstantiationService,
		@IConfigurationService private readonly configuration: IConfigurationService,
	) {
		this.disposables.add(schedulePassiveStreamingPrune(this.passiveStreamingResources, AdeSessionsService.PASSIVE_STREAMING_STALE_MS));
		if (this.configuration?.onDidChangeConfiguration) {
			this.disposables.add(this.configuration.onDidChangeConfiguration(e => {
				if (e.affectsConfiguration(ADE_ENABLED_ENGINES_CONFIG_KEY)) {
					this.enabledEnginesChanged.fire();
				}
			}));
		}
		// IDE and ADE restore independent editor groups. A tab may reappear
		// with its serialized title after a rename in the other mode.
		if (editors.onDidVisibleEditorsChange) {
			this.disposables.add(editors.onDidVisibleEditorsChange(() => this.syncTitles()));
		}
		if (editors.onDidActiveEditorChange) {
			this.disposables.add(editors.onDidActiveEditorChange(() => this.syncTitles()));
		}
		if (editors.onDidEditorsChange) {
			this.disposables.add(editors.onDidEditorsChange(() => this.syncTitles()));
		}
		if (sessions.onDidChangeSessionItems) {
			this.disposables.add(sessions.onDidChangeSessionItems(() => {
				this.providerGeneration++;
				this.syncTitles();
			}));
		}
		if (sessions.onDidChangeItemsProviders) {
			this.disposables.add(sessions.onDidChangeItemsProviders(() => {
				this.providerGeneration++;
				this.syncTitles();
			}));
		}
		if (extensions.onDidChangeExtensions) {
			this.disposables.add(extensions.onDidChangeExtensions(() => {
				this.providerGeneration++;
				this.syncTitles();
			}));
		}
		void extensions.whenInstalledExtensionsRegistered().then(() => {
			if (!this.disposed) {
				this.providerGeneration++;
				this.syncTitles();
			}
		});
		this.syncTitles();
	}

	getSessionTitle(resource: URI): string | undefined {
		const key = resource.toString();
		return this.pendingTitles.get(key)?.label ?? this.titleIsCustom.get(key) ?? this.titles.get(key);
	}

	private cacheTitle(key: string, title: string, custom: boolean): void {
		if (custom) {
			this.titles.delete(key);
			this.titleIsCustom.set(key, title);
			this.titles.limit = Math.max(0, AdeSessionsService.MAX_TITLES - this.titleIsCustom.size);
		} else {
			this.titles.set(key, title);
		}
	}

	private deleteTitle(key: string): void {
		this.titles.delete(key);
		this.titleIsCustom.delete(key);
		this.titles.limit = Math.max(0, AdeSessionsService.MAX_TITLES - this.titleIsCustom.size);
		this.pendingTitles.delete(key);
	}

	isCustomSessionTitle(resource: URI): boolean {
		const key = resource.toString();
		return this.titleIsCustom.has(key) && !this.pendingTitles.has(key);
	}

	getSessionMeta(resource: URI): IAdeEngineSession | undefined {
		return this.sessionMetaCache.get(resource.toString());
	}

	getCachedSessions(): readonly IAdeEngineSession[] {
		return [...this.sessionMetaCache.values()];
	}

	setPassiveStreaming(resource: URI, streaming: boolean): void {
		const key = resource.toString();
		if (streaming) {
			this.passiveStreamingResources.set(key, Date.now());
		} else {
			this.passiveStreamingResources.delete(key);
		}
	}

	isSessionRunning(resource: URI): boolean {
		const key = resource.toString();
		if (this.runningResources.has(key)) {
			return true;
		}
		const passiveTs = this.passiveStreamingResources.get(key);
		if (passiveTs !== undefined) {
			if (Date.now() - passiveTs < AdeSessionsService.PASSIVE_STREAMING_STALE_MS) {
				return true;
			}
			this.passiveStreamingResources.delete(key);
		}
		return false;
	}

	private cacheSessionMeta(session: IAdeEngineSession): void {
		const resource = URI.revive(session.resource);
		const key = resource.toString();
		const entry: IAdeEngineSession = {
			engineId: session.engineId,
			resource,
			projectUri: URI.revive(session.projectUri),
			label: sanitizeSessionTitle(session.label),
			...(session.nativeId ? { nativeId: session.nativeId } : {}),
			...(session.provisional !== undefined ? { provisional: session.provisional } : {}),
			...(session.unmaterialized !== undefined ? { unmaterialized: session.unmaterialized } : {}),
			...(session.appDataDir ? { appDataDir: session.appDataDir } : {}),
			...(session.codexHostQuery !== undefined ? { codexHostQuery: session.codexHostQuery } : {}),
			...(session.customLabel ? { customLabel: true } : {}),
			...(session.updated ? { updated: session.updated } : {}),
		};
		this.sessionMetaCache.delete(key);
		this.sessionMetaCache.set(key, entry);
		while (this.sessionMetaCache.size > AdeSessionsService.MAX_SESSION_META_CACHE) {
			const oldest = this.sessionMetaCache.keys().next().value;
			if (oldest === undefined) { break; }
			this.sessionMetaCache.delete(oldest);
		}
	}

	applyExternalTitleUpdate(resource: URI, label: string, custom = false): void {
		const trimmed = sanitizeSessionTitle(label);
		if (!trimmed) { return; }
		const key = resource.toString();
		if (this.pendingTitles.has(key)) { return; }
		const prev = this.getSessionTitle(resource);
		if (!custom && this.titleIsCustom.has(key) && prev) { return; }
		if (!custom && isGenericSessionTitle(trimmed) && prev && !isGenericSessionTitle(prev)) { return; }
		if (prev === trimmed && (!custom || this.titleIsCustom.has(key))) {
			this.syncTitles();
			return;
		}
		this.titleRevision++;
		this.cacheTitle(key, trimmed, custom);
		this.syncTitles();
		this.titlesChanged.fire([resource]);
		this.titleChanged.fire(resource);
	}

	notifySessionBound(resource: URI): void {
		if (!this.disposed) {
			this.titlesChanged.fire([resource]);
			this.titleChanged.fire(resource);
		}
	}

	refreshSessionTitle(resource: URI): Promise<string | undefined> {
		if (this.disposed) {
			return Promise.resolve(undefined);
		}
		const key = resource.toString();
		const existing = this.refreshTitleInFlight.get(key);
		if (existing) {
			return existing;
		}
		const request = this.commands.executeCommand<IAdeEngineSession | undefined>('aexus.agentEngines.info', resource)
			.then(info => {
				if (this.disposed || !info) {
					return this.getSessionTitle(resource);
				}
				this.cacheSessionMeta(info);
				const trimmed = sanitizeSessionTitle(info.label);
				if (trimmed) {
					const prev = this.getSessionTitle(resource);
					if (info.customLabel || !isGenericSessionTitle(trimmed) || !prev) {
						this.applyExternalTitleUpdate(resource, trimmed, Boolean(info.customLabel));
					}
				}
				return this.getSessionTitle(resource);
			})
			.catch(() => this.getSessionTitle(resource))
			.finally(() => {
				if (this.refreshTitleInFlight.get(key) === request) {
					this.refreshTitleInFlight.delete(key);
				}
			});
		this.refreshTitleInFlight.set(key, request);
		return request;
	}

	private ingestSessionTitles(sessions: readonly IAdeEngineSession[] | undefined, revision: number): void {
		if (!sessions?.length) { return; }
		const changed: URI[] = [];
		for (const session of sessions) {
			this.cacheSessionMeta(session);
			const trimmed = sanitizeSessionTitle(session.label);
			if (!trimmed) { continue; }
			const resource = URI.revive(session.resource);
			const key = resource.toString();
			if (this.pendingTitles.has(key)) { continue; }
			// A scan started before a newer rename/external update must not overwrite it.
			if (revision !== this.titleRevision && (this.titles.has(key) || this.titleIsCustom.has(key))) { continue; }
			const prev = this.getSessionTitle(resource);
			if (session.customLabel) {
				this.cacheTitle(key, trimmed, true);
				if (prev !== trimmed) {
					changed.push(resource);
				}
			} else if (!this.titleIsCustom.has(key)) {
				// Avoid clobbering a real title with a generic engine name or fallback placeholder.
				const isGeneric = isGenericSessionTitle(trimmed);
				const prevIsGeneric = isGenericSessionTitle(prev);
				if ((!prev || (!isGeneric && prev !== trimmed) || (prevIsGeneric && !isGeneric))) {
					this.cacheTitle(key, trimmed, false);
					if (prev !== trimmed) {
						changed.push(resource);
					}
				}
			}
		}
		if (changed.length > 0) {
			this.syncTitles();
			this.titlesChanged.fire(changed);
			for (const resource of changed) {
				this.titleChanged.fire(resource);
			}
		}
	}

	private maybeRestoreNativeEditor(input: ChatEditorInput, resource: URI): void {
		if (this.disposed || this.restoreInFlight.has(input) || this.restoreCompleted.has(input) || isExplicitBuiltInChatFallback(input)) {
			return;
		}
		const prev = this.restoreAttempts.get(input);
		const now = Date.now();
		if (prev && prev.gen === this.providerGeneration && now < prev.retryAt) {
			if (!this.restoreRetryScheduler.isScheduled()) {
				this.restoreRetryScheduler.schedule(Math.max(50, prev.retryAt - now));
			}
			return;
		}
		this.restoreInFlight.add(input);
		this.restoreAttempts.set(input, { retryAt: now + 5000, gen: this.providerGeneration });
		void this.restoreNativeEditor(input, resource)
			.catch(error => console.warn('Cannot restore native editor', error))
			.finally(() => this.restoreInFlight.delete(input));
	}

	private async restoreNativeEditor(input: ChatEditorInput, resource: URI): Promise<void> {
		const groupId = this.editors.activeEditorPane?.group.id ?? this.editors.getEditors?.(0)?.find(e => e.editor === input)?.groupId;
		const info = await this.commands.executeCommand<(IAdeEngineSession & { readonly nativeUnsupported?: boolean }) | undefined>('aexus.agentEngines.info', resource).catch(() => undefined);
		if (this.disposed) { return; }
		if (!info) {
			if (this.editors.activeEditor === input) {
				const retries = (this.missingInfoRetries.get(input) ?? 0) + 1;
				this.missingInfoRetries.set(input, retries);
				if (retries > 3) {
					return;
				}
				const delay = 500;
				this.restoreAttempts.set(input, { retryAt: Date.now() + delay, gen: this.providerGeneration });
				this.restoreRetryScheduler.schedule(delay);
			}
			return;
		}
		this.missingInfoRetries.delete(input);
		if (info.secretary || info.nativeUnsupported) {
			this.restoreCompleted.add(input);
			return;
		}
		const projectUri = info.projectUri ? URI.revive(info.projectUri) : undefined;
		if ((!info.nativeId && !info.unmaterialized) || !projectUri || ![Schemas.file, AEXUS_SSH_SCHEME].includes(projectUri.scheme) || this.editors.activeEditor !== input) {
			return;
		}
		const groupsService = this.instantiation.invokeFunction(accessor => {
			try { return accessor.get(IEditorGroupsService); } catch { return undefined; }
		});
		const sourceGroup = (groupId !== undefined ? groupsService?.getGroup(groupId) : undefined)
			?? groupsService?.groups.find(g => g.editors.includes(input));
		if (sourceGroup && !isGroupOnCurrentPage(sourceGroup)) {
			return;
		}
		if (isChatEditorBusy(this.instantiation, input, resource)) { return; }
		const originalIndex = sourceGroup && typeof sourceGroup.getIndexOfEditor === 'function' ? sourceGroup.getIndexOfEditor(input) : -1;
		const wasSticky = Boolean(sourceGroup?.isSticky?.(input));
		const wasPinned = sourceGroup && typeof sourceGroup.isPinned === 'function' ? sourceGroup.isPinned(input) : true;
		const existingLabel = safeEditorName(input);
		const preserveExistingLabel = Boolean(existingLabel && !isGenericSessionTitle(existingLabel));
		const preservedLabel = preserveExistingLabel
			? existingLabel
			: (info.label || existingLabel);
		const opened = await this.openNativeEditor(resource.scheme, projectUri, {
			...info,
			label: preservedLabel,
			preserveLabel: preserveExistingLabel,
			pinned: wasPinned,
			sticky: wasSticky,
			...(originalIndex >= 0 ? { index: originalIndex } : {}),
			shouldCommit: () => !this.disposed && !input.isDisposed() && this.editors.activeEditor === input && !isChatEditorBusy(this.instantiation, input, resource),
			projectUri,
			resource,
		});
		if (!opened) {
			if (info.appDataDir === 'antigravity-cli' && !isChatEditorBusy(this.instantiation, input, resource) && !input.isDisposed() && this.editors.activeEditor === input) {
				this.restoreCompleted.add(input);
				return;
			}
			if (projectUri.scheme === AEXUS_SSH_SCHEME) {
				const sshCtx = await this.commands.executeCommand<{ readonly os?: string } | undefined>('aexus.ade.getCloudHostSshContext', projectUri.authority).catch(() => undefined);
				if (sshCtx?.os === 'windows') {
					this.restoreCompleted.add(input);
				}
			}
			return;
		}
		const upgraded = sourceGroup?.activeEditor ?? this.editors.activeEditor;
		if (!upgraded || !isGenuineNativeReplacement(upgraded, input, resource)) {
			if (upgraded instanceof ChatEditorInput) {
				markExplicitBuiltInChatFallback(upgraded);
				markExplicitBuiltInChatFallback(input);
				this.restoreCompleted.add(input);
			}
			return;
		}
		if (!input.isDisposed() && isChatEditorBusy(this.instantiation, input, resource)) {
			if (sourceGroup) {
				await closeEditorSafely(this.editors, sourceGroup, upgraded);
				await sourceGroup.openEditor(input, { pinned: wasPinned });
			} else if (groupId !== undefined) {
				await this.editors.closeEditor({ editor: upgraded, groupId }, { preserveFocus: true });
			}
			return;
		}
		this.restoreCompleted.add(input);
		this.restoreRetryScheduler.cancel();
		const upgradedIndex = sourceGroup && typeof sourceGroup.getIndexOfEditor === 'function'
			? sourceGroup.getIndexOfEditor(upgraded)
			: -1;
		if (sourceGroup && upgradedIndex >= 0) {
			if (wasSticky && !sourceGroup.isSticky?.(upgraded)) {
				sourceGroup.stickEditor?.(upgraded);
			}
			// Never call moveEditor on unpinned preview tabs: EditorGroupView.moveEditor unconditionally pins.
			if (wasPinned && originalIndex >= 0 && upgradedIndex !== originalIndex && typeof sourceGroup.moveEditor === 'function') {
				sourceGroup.moveEditor(upgraded, sourceGroup, { index: originalIndex, pinned: true, sticky: wasSticky });
			}
		}
		if (!input.isDisposed()) {
			if (groupId !== undefined) {
				await this.editors.closeEditor({ editor: input, groupId });
			} else if (sourceGroup) {
				await closeEditorSafely(this.editors, sourceGroup, input);
			}
		}
	}

	syncTitles(): void {
		if (this.disposed || this._syncingTitles) { return; }
		// Provider registration must still unblock startup restoration immediately.
		const active = this.editors.activeEditor;
		if (active instanceof ChatEditorInput && active.sessionResource && isStandaloneAgentSessionResource(active.sessionResource)) {
			this.maybeRestoreNativeEditor(active, active.sessionResource);
		}
		this.titleSync.schedule();
	}

	private syncTitlesNow(): void {
		this._syncingTitles = true;
		try {
			for (const editor of this.editors.editors) {
				if (editor instanceof ChatEditorInput && editor.sessionResource) {
					const title = this.getSessionTitle(editor.sessionResource);
					if (title) { editor.setTitleOverride(title); }
				} else if (editor instanceof WebviewInput) {
					const resource = nativeSessionResource(editor);
					const title = resource ? this.getSessionTitle(resource) : undefined;
					if (title) { editor.setTitleOverride(title); }
				} else if (editor.typeId === 'workbench.input.adeRemote') {
					(editor as EditorInput & { notifySessionTitleChanged?(): void }).notifySessionTitleChanged?.();
				}
			}
		} finally {
			this._syncingTitles = false;
		}
	}

	private applyTitleOverrideForKey(key: string, title: string | undefined): void {
		for (const editor of this.editors.editors) {
			if (editor instanceof ChatEditorInput && editor.sessionResource?.toString() === key) {
				if (title) { editor.setTitleOverride(title); }
			} else if (editor instanceof WebviewInput && nativeSessionResource(editor)?.toString() === key) {
				editor.setTitleOverride(title);
			} else if (editor.typeId === 'workbench.input.adeRemote' && nativeSessionResource(editor)?.toString() === key) {
				(editor as EditorInput & { notifySessionTitleChanged?(): void }).notifySessionTitleChanged?.();
			}
		}
	}

	getEnabledEngines(): readonly AdeEngineId[] {
		if (!this.configuration) {
			return ADE_REGISTERED_ENGINES;
		}
		return normalizeEnabledAdeEngines(this.configuration.getValue(ADE_ENABLED_ENGINES_CONFIG_KEY));
	}

	async setEnabledEngines(engines: readonly AdeEngineId[]): Promise<void> {
		if (!this.configuration) { return; }
		const normalized = normalizeEnabledAdeEngines(engines);
		await this.configuration.updateValue(ADE_ENABLED_ENGINES_CONFIG_KEY, [...normalized], ConfigurationTarget.USER);
		this.enabledEnginesChanged.fire();
	}

	private isEngineEnabled(engineId: string): boolean {
		return isAdeEngineEnabled(engineId, this.getEnabledEngines());
	}

	get onDidChangeSessions(): Event<void> {
		return Event.any(
			Event.map(this.sessions.onDidChangeSessionItems, () => undefined),
			this.enabledEnginesChanged.event,
		);
	}

	async catalog(): Promise<IAdeEngineSession[]> {
		const revision = this.titleRevision;
		const rows = await this.commands.executeCommand<IAdeEngineSession[]>('aexus.agentEngines.catalog');
		this.ingestSessionTitles(rows, revision);
		if (rows?.length) {
			this.providerGeneration++;
		}
		this.syncTitles();
		return (rows ?? [])
			.filter(s => this.isEngineEnabled(s.engineId))
			.map(s => ({ ...s, label: sanitizeSessionTitle(s.label), resource: URI.revive(s.resource), projectUri: URI.revive(s.projectUri) }))
			.sort((a, b) => (b.updated ?? 0) - (a.updated ?? 0));
	}

	async secretaries(view?: 'nexus'): Promise<readonly (IAdeEngineSession & { current: boolean })[]> {
		const rows = await this.commands.executeCommand<Array<IAdeEngineSession & { current: boolean }>>('aexus.agentEngines.secretaries', ...(view ? [view] : []));
		return (rows ?? [])
			.filter(s => this.isEngineEnabled(s.engineId))
			.map(s => ({ ...s, resource: URI.revive(s.resource), projectUri: URI.revive(s.projectUri) }));
	}

	async secretary(engineId: string, fresh = false, resume?: string, view?: 'nexus'): Promise<IAdeEngineSession> {
		const session = await this.commands.executeCommand<IAdeEngineSession>('aexus.agentEngines.secretary', this.normalizeEngineId(engineId), fresh, resume, ...(view ? [view] : []));
		if (!session) { throw new Error('Secretary unavailable'); }
		return { ...session, resource: URI.revive(session.resource), projectUri: URI.revive(session.projectUri) };
	}

	get onDidChangeEngines(): Event<void> {
		return Event.any(
			this.sessions.onDidChangeAvailability,
			Event.map(this.sessions.onDidChangeItemsProviders, () => { }),
			Event.map(this.extensions.onDidChangeExtensions, () => { }),
			Event.map(this.themeService.onDidColorThemeChange, () => { }),
			this.enabledEnginesChanged.event,
		);
	}

	private normalizeEngineId(engineId: string): string {
		const trimmed = engineId.trim();
		const shortId = normalizeAdeShortEngineId(trimmed);
		if ((ADE_REGISTERED_ENGINES as readonly string[]).includes(shortId)) {
			return `aexus-${shortId}`;
		}
		return trimmed;
	}

	getIcon(engineId: string): URI | ThemeIcon | undefined {
		const resolvedId = this.normalizeEngineId(engineId);
		const contribution = this.sessions.getChatSessionContribution(resolvedId) ?? this.sessions.getChatSessionContribution(engineId);
		if (contribution?.icon) {
			return contribution.icon;
		}
		type ContributedSessionEntry = {
			readonly type: string;
			readonly icon?: string | { readonly light?: string; readonly dark?: string };
		};
		for (const extension of this.extensions.extensions) {
			const contributes = extension.contributes as { chatSessions?: readonly ContributedSessionEntry[] } | undefined;
			const matched = contributes?.chatSessions?.find(session => session.type === resolvedId || session.type === engineId);
			if (!matched) {
				continue;
			}
			if (typeof matched.icon === 'string' && matched.icon.trim()) {
				const raw = matched.icon.trim();
				if (raw.startsWith('$(') && raw.endsWith(')')) {
					return ThemeIcon.fromString(raw) ?? ThemeIcon.fromId(raw.slice(2, -1));
				}
				return joinPath(extension.extensionLocation, raw);
			}
			if (matched.icon && typeof matched.icon === 'object') {
				const useDark = this.themeService ? isDark(this.themeService.getColorTheme().type) : true;
				const relPath = useDark ? (matched.icon.dark || matched.icon.light) : (matched.icon.light || matched.icon.dark);
				if (relPath) {
					return joinPath(extension.extensionLocation, relPath);
				}
			}
			return extension.icon ? joinPath(extension.extensionLocation, extension.icon) : undefined;
		}
		return undefined;
	}

	getEngineName(engineId: string): string {
		const resolvedId = this.normalizeEngineId(engineId);
		return this.sessions.getChatSessionContribution(resolvedId)?.displayName
			?? this.sessions.getChatSessionContribution(engineId)?.displayName
			?? engineId;
	}

	async probeEnginesForProject(projectUri?: URI, options?: { readonly forceRefresh?: boolean; readonly includeDisabled?: boolean }): Promise<IAdeEngineProbeResult> {
		await this.extensions.whenInstalledExtensionsRegistered();
		const isCloud = projectUri?.scheme === AEXUS_SSH_SCHEME;
		const builtin = await this.commands.executeCommand<IBuiltinEngine[]>(
			'aexus.agentEngines.list',
			isCloud ? projectUri : undefined,
			options,
		);
		const byId = new Map((builtin ?? []).map(engine => [engine.id, engine]));
		const firstCloudMeta = isCloud ? (builtin ?? []).find(e => e.remoteHost || e.error) : undefined;
		const remoteHost = isCloud ? (firstCloudMeta?.remoteHost ?? projectUri?.authority) : undefined;
		const remoteOs = isCloud ? firstCloudMeta?.remoteOs : undefined;
		const error = isCloud ? firstCloudMeta?.error : undefined;

		const includeDisabled = Boolean(options?.includeDisabled);
		const allContributions = this.sessions.getAllChatSessionContributions()
			.filter(contribution => isSupportedContributionType(contribution.type) && !contribution.isReadOnly);

		const installedExtIds = isCloud
			? undefined
			: new Set(this.extensions.extensions.map(ext => ext.identifier.value.toLowerCase()));
		const hasNativeExtension = (engineType: string): boolean => {
			if (!installedExtIds) { return false; }
			const shortId = normalizeShortAdeEngineIdOrUndefined(engineType);
			const extId = shortId ? ADE_ENGINE_EXTENSIONS[shortId]?.toLowerCase() : undefined;
			return Boolean(extId && installedExtIds.has(extId));
		};

		const engines = allContributions
			.filter(contribution => {
				if (!includeDisabled && !this.isEngineEnabled(contribution.type)) {
					return false;
				}
				const builtinEntry = byId.get(contribution.type);
				if (isCloud) {
					return Boolean(builtinEntry?.available);
				}
				return (!contribution.hideFromSessionTypePicker || byId.has(contribution.type))
					&& (!byId.has(contribution.type) || Boolean(builtinEntry?.available) || hasNativeExtension(contribution.type));
			})
			.map(contribution => ({
				id: contribution.type,
				name: contribution.displayName,
				description: isCloud && remoteHost
					? localize('adeCloudEngineDesc', "Native on {0}{1}", remoteHost, remoteOs ? ` (${remoteOs})` : '')
					: contribution.description,
				icon: this.getIcon(contribution.type),
				...(remoteHost ? { remoteHost } : {}),
				...(remoteOs ? { remoteOs } : {}),
			}));

		const allEngines: IAdeEngineAvailability[] = [];
		const seenAll = new Set<string>();
		for (const entry of builtin ?? []) {
			if (!entry?.id || seenAll.has(entry.id) || !isSupportedContributionType(entry.id)) {
				continue;
			}
			if (!includeDisabled && !this.isEngineEnabled(entry.id)) {
				continue;
			}
			seenAll.add(entry.id);
			const contribution = allContributions.find(c => c.type === entry.id);
			allEngines.push({
				id: entry.id,
				name: contribution?.displayName ?? entry.name,
				description: isCloud && remoteHost
					? localize('adeCloudEngineDesc', "Native on {0}{1}", remoteHost, remoteOs ? ` (${remoteOs})` : '')
					: (contribution?.description ?? entry.name),
				icon: this.getIcon(entry.id),
				available: Boolean((entry.available || (!isCloud && hasNativeExtension(entry.id))) && !error),
				...(remoteHost ? { remoteHost } : {}),
				...(remoteOs ? { remoteOs } : {}),
			});
		}
		for (const engine of engines) {
			if (!seenAll.has(engine.id)) {
				seenAll.add(engine.id);
				allEngines.push({ ...engine, available: true });
			}
		}

		return { engines, allEngines, remoteHost, remoteOs, error };
	}

	async getEngines(projectUri?: URI, options?: { readonly forceRefresh?: boolean; readonly includeDisabled?: boolean }): Promise<readonly IAdeEngine[]> {
		const res = await this.probeEnginesForProject(projectUri, options);
		return res.engines;
	}

	private binding(engineId: string, item: IChatSessionItem): IAdeEngineSession | undefined {
		const rawCloudUri = typeof item.metadata?.aexusProjectUri === 'string' ? item.metadata.aexusProjectUri : undefined;
		if (rawCloudUri) {
			return { engineId, resource: item.resource, projectUri: URI.parse(rawCloudUri), label: item.label, updated: item.timing.lastRequestEnded ?? item.timing.created };
		}
		const cwd = item.metadata?.workingDirectoryPath ?? item.metadata?.repositoryPath;
		return cwd ? { engineId, resource: item.resource, projectUri: URI.file(cwd), label: item.label, updated: item.timing.lastRequestEnded ?? item.timing.created } : undefined;
	}

	async create(engineId: string, projectUri: URI): Promise<IAdeEngineSession> {
		const resolvedEngine = this.normalizeEngineId(engineId);
		if (resolvedEngine.startsWith('aexus-')) {
			if (projectUri.scheme !== Schemas.file && projectUri.scheme !== AEXUS_SSH_SCHEME) {
				throw new Error(localize('nativeEngineNeedsLocalProject', "This engine runs on this computer or an Aexus SSH Cloud Host. Select a local or Cloud Host project folder."));
			}
			const created = await this.commands.executeCommand<IAdeEngineSession>('aexus.agentEngines.create', resolvedEngine, projectUri);
			if (!created) {
				throw new Error(localize('engineSessionNotCreated', "The engine did not create a conversation."));
			}
			return { ...created, resource: URI.revive(created.resource), parentResource: URI.revive(created.parentResource), projectUri: URI.revive(created.projectUri) };
		}
		await this.sessions.activateChatSessionItemProvider(resolvedEngine);
		const item = await this.sessions.createNewChatSessionItem(resolvedEngine, { prompt: '' }, CancellationToken.None);
		const result = item && this.binding(resolvedEngine, item);
		if (!result || !this.identity.extUri.isEqual(result.projectUri, projectUri)) {
			throw new Error(localize('engineProjectNotReported', "This engine did not create a session in the selected project. Create it in the engine first, then choose Open Existing Session."));
		}
		return result;
	}

	async attach(engineId: string, nativeId: string, projectUri?: URI, options?: IAdeAttachOptions): Promise<IAdeEngineSession> {
		const resolvedEngine = this.normalizeEngineId(engineId);
		if (resolvedEngine.startsWith('aexus-')) {
			const attached = await this.commands.executeCommand<IAdeEngineSession>('aexus.agentEngines.attach', resolvedEngine, nativeId, projectUri, ...(options ? [options] : []));
			if (!attached || attached.secretary || (attached.parentResource && !options?.includeSubagents)) {
				throw new Error(localize('engineSessionNotAttached', "Could not attach conversation {0}.", nativeId));
			}
			const attachedProjectUri = URI.revive(attached.projectUri);
			if (projectUri) {
				let normAttached = attachedProjectUri;
				let normProject = projectUri;
				if (
					normAttached.scheme === AEXUS_SSH_SCHEME
					&& normProject.scheme === AEXUS_SSH_SCHEME
					&& normAttached.authority.toLowerCase() !== normProject.authority.toLowerCase()
				) {
					const [ctxA, ctxB] = await Promise.all([
						this.commands.executeCommand<{ readonly alias?: string } | undefined>('aexus.ade.getCloudHostSshContext', normAttached.authority).catch(() => undefined),
						this.commands.executeCommand<{ readonly alias?: string } | undefined>('aexus.ade.getCloudHostSshContext', normProject.authority).catch(() => undefined),
					]);
					if (ctxA?.alias) { normAttached = normAttached.with({ authority: ctxA.alias }); }
					if (ctxB?.alias) { normProject = normProject.with({ authority: ctxB.alias }); }
				}
				if (!this.identity.extUri.isEqualOrParent(normAttached, normProject)) {
					throw new Error(localize('engineSessionNotAttached', "Could not attach conversation {0}.", nativeId));
				}
			}
			return { ...attached, resource: URI.revive(attached.resource), parentResource: URI.revive(attached.parentResource), projectUri: attachedProjectUri };
		}
		const items = await this.list(resolvedEngine, projectUri);
		const found = items.find(item => item.resource.path.endsWith(`/${nativeId}`) || item.resource.toString() === nativeId);
		if (!found) {
			throw new Error(localize('engineSessionNotAttached', "Could not attach conversation {0}.", nativeId));
		}
		return found;
	}

	async list(engineId: string, projectUri?: URI): Promise<readonly IAdeEngineSession[]> {
		const resolvedEngine = this.normalizeEngineId(engineId);
		const revision = this.titleRevision;
		if (resolvedEngine.startsWith('aexus-')) {
			const result = await this.commands.executeCommand<IAdeEngineSession[]>('aexus.agentEngines.sessions', resolvedEngine, projectUri);
			const revived = (result ?? []).map(session => ({ ...session, label: sanitizeSessionTitle(session.label), resource: URI.revive(session.resource), parentResource: URI.revive(session.parentResource), projectUri: URI.revive(session.projectUri) }));
			this.ingestSessionTitles(revived, revision);
			return revived;
		}
		await this.sessions.activateChatSessionItemProvider(resolvedEngine);
		const result: IAdeEngineSession[] = [];
		for await (const group of this.sessions.getChatSessionItems([resolvedEngine], CancellationToken.None)) {
			for (const item of group.items) {
				const session = this.binding(resolvedEngine, item);
				if (session && (!projectUri || this.identity.extUri.isEqual(projectUri, session.projectUri))) {
					result.push(session);
				}
			}
		}
		this.ingestSessionTitles(result, revision);
		return result;
	}

	async getLiveStatus(): Promise<IAdeLiveStatusResponse | undefined> {
		const revision = this.titleRevision;
		const live = await this.commands.executeCommand<IAdeLiveStatusResponse>('aexus.agentEngines.liveStatus').catch(() => undefined);
		if (!live) { return undefined; }
		const revive = (s: IAdeEngineSession) => ({ ...s, label: sanitizeSessionTitle(s.label), resource: URI.revive(s.resource), parentResource: URI.revive(s.parentResource), projectUri: URI.revive(s.projectUri) });
		const runningSessions = live.runningSessions?.filter(s => this.isEngineEnabled(s.engineId)).map(revive);
		const waitingSessions = live.waitingSessions?.filter(s => this.isEngineEnabled(s.engineId)).map(revive);
		const allLive = [...(runningSessions ?? []), ...(waitingSessions ?? [])];
		this.runningResources.clear();
		for (const res of live.runningResources ?? []) { this.runningResources.add(res); }
		for (const res of live.waitingResources ?? []) { this.runningResources.add(res); }
		for (const s of allLive) { this.runningResources.add(s.resource.toString()); }
		this.ingestSessionTitles(allLive, revision);
		this.activity.fire(allLive);
		return { ...live, runningSessions, waitingSessions };
	}

	async fastLocalScan(options?: { readonly maxPerEngine?: number; readonly timeoutMs?: number }): Promise<readonly IAdeEngineSession[] | undefined> {
		const revision = this.titleRevision;
		const raw = await this.commands.executeCommand<IAdeEngineSession[]>('aexus.agentEngines.fastLocalScan', options).catch(() => undefined);
		if (!Array.isArray(raw)) {
			return undefined;
		}
		const revived = raw
			.filter(session => this.isEngineEnabled(session.engineId))
			.map(session => ({
				...session,
				label: sanitizeSessionTitle(session.label),
				resource: URI.revive(session.resource),
				projectUri: URI.revive(session.projectUri),
				parentResource: session.parentResource ? URI.revive(session.parentResource) : undefined,
			}));
		this.ingestSessionTitles(revived, revision);
		return revived;
	}

	async fastScanHost(hostAlias: string, options?: { readonly maxPerEngine?: number; readonly timeoutMs?: number; readonly forceProbe?: boolean }): Promise<IAdeFastScanHostResponse | undefined> {
		const revision = this.titleRevision;
		const resp = await this.commands.executeCommand<{ readonly ok: boolean; readonly sessions?: IAdeEngineSession[] }>(
			'aexus.agentEngines.fastScanHost',
			hostAlias,
			options,
		).catch(() => undefined);
		if (!resp || typeof resp !== 'object') {
			return undefined;
		}
		const sessions = (resp.sessions ?? [])
			.filter(session => this.isEngineEnabled(session.engineId))
			.map(session => ({
				...session,
				label: sanitizeSessionTitle(session.label),
				resource: URI.revive(session.resource),
				projectUri: URI.revive(session.projectUri),
				parentResource: session.parentResource ? URI.revive(session.parentResource) : undefined,
			}));
		this.ingestSessionTitles(sessions, revision);
		return {
			ok: Boolean(resp.ok),
			sessions,
		};
	}

	async searchSessions(
		query: string,
		options?: { readonly projectUri?: URI; readonly maxResults?: number; readonly includeContent?: boolean },
	): Promise<IAdeSessionSearchResponse | undefined> {
		const enabledEngines = this.getEnabledEngines();
		const resp = await this.commands.executeCommand<{ readonly results?: IAdeSessionSearchMatch[]; readonly truncated?: boolean }>(
			'aexus.agentEngines.searchSessions',
			query,
			{
				projectUri: options?.projectUri?.toString(),
				enabledEngines,
				maxResults: options?.maxResults,
				includeContent: options?.includeContent,
			},
		).catch(() => undefined);
		if (!resp || !Array.isArray(resp.results)) {
			return undefined;
		}
		return {
			truncated: Boolean(resp.truncated),
			results: resp.results
				.filter(item => item?.session && this.isEngineEnabled(item.session.engineId))
				.map(item => ({
					...item,
					session: {
						...item.session,
						resource: URI.revive(item.session.resource),
						projectUri: URI.revive(item.session.projectUri),
						parentResource: item.session.parentResource ? URI.revive(item.session.parentResource) : undefined,
					},
				})),
		};
	}

	async getHistory(resource: URI): Promise<IAdeSessionHistoryResponse | undefined> {
		if (!isStandaloneAgentSessionResource(resource)) { return undefined; }
		return this.commands.executeCommand<IAdeSessionHistoryResponse>('aexus.agentEngines.history', resource).catch(() => undefined);
	}

	async rename(session: IAdeSession, label: string): Promise<void | 'pending'> {
		label = sanitizeSessionTitle(label);
		if (!label) { return; }
		// Show the latest submission immediately on sidebar + all open tabs while the engine saves.
		const key = session.resource.toString();
		const pending = { label };
		this.pendingTitles.set(key, pending);
		this.applyTitleOverrideForKey(key, label);
		this.titlesChanged.fire([session.resource]);
		this.titleChanged.fire(session.resource);
		try {
			const result = isStandaloneAgentSessionResource(session.resource) && await this.commands.executeCommand<boolean | 'pending'>('aexus.agentEngines.rename', session.resource, label);
			if (result !== true && result !== 'pending') {
				throw new Error(localize('adeRenameFailed', "The engine did not rename this conversation."));
			}
			this.titleRevision++;
			this.cacheTitle(key, label, true);
			if (this.pendingTitles.get(key) === pending) {
				this.pendingTitles.delete(key);
			}
			this.syncTitles();
			this.renamed.fire({ resource: session.resource, label });
			this.titlesChanged.fire([session.resource]);
			this.titleChanged.fire(session.resource);
			if (result === 'pending') { return result; }
		} catch (error) {
			if (this.pendingTitles.get(key) === pending) {
				this.pendingTitles.delete(key);
				this.applyTitleOverrideForKey(key, this.getSessionTitle(session.resource));
				this.titlesChanged.fire([session.resource]);
				this.titleChanged.fire(session.resource);
			}
			throw error;
		}
	}

	async delete(session: IAdeSession): Promise<void> {
		if (!isStandaloneAgentSessionResource(session.resource) || await this.commands.executeCommand<boolean>('aexus.agentEngines.delete', session.resource) !== true) {
			throw new Error(localize('adeDeleteFailed', "The engine did not delete this conversation."));
		}
		const storage = this.instantiation.invokeFunction(accessor => accessor.get(IStorageService));
		new AdeSessionSelection(storage).remove(session.resource);
		AdeSessionTree.purgeDeleted(session.resource.toString(), storage);
		const deletedKey = session.resource.toString();
		this.deleteTitle(deletedKey);
		this.sessionMetaCache.delete(deletedKey);
		this.runningResources.delete(deletedKey);
		this.passiveStreamingResources.delete(deletedKey);
		this.deleted.fire(session.resource);
		const matches = this.editors.getEditors(0 /* EditorsOrder.MOST_RECENTLY_ACTIVE */).filter(({ editor }) =>
			sessionKey(editor) === session.resource.toString());
		if (matches.length) { await this.editors.closeEditors(matches); }
	}

	async stop(session: IAdeSession, options?: { readonly hostAlias?: string }): Promise<void> {
		if (isStandaloneAgentSessionResource(session.resource)) {
			await this.commands.executeCommand('aexus.agentEngines.killSession', session.resource, options).catch(() => undefined);
		}
	}

	async deleteProjectSessions(projectUri: URI): Promise<number> {
		if (projectUri.scheme !== Schemas.file && projectUri.scheme !== AEXUS_SSH_SCHEME) {
			return 0;
		}
		await this.extensions.whenInstalledExtensionsRegistered();
		const raw = await this.commands.executeCommand<number | { readonly count?: number; readonly deletedResources?: readonly string[] }>('aexus.agentEngines.deleteProjectSessions', projectUri);
		if (raw === undefined) { throw new Error(localize('adeDeleteProjectFailed', "The engine did not confirm deletion of the project conversations.")); }
		const count = typeof raw === 'number' ? raw : (typeof raw.count === 'number' ? raw.count : 0);
		const deletedResources = typeof raw === 'object' && Array.isArray(raw.deletedResources) ? raw.deletedResources : [];
		if (deletedResources.length > 0) {
			const storage = this.instantiation.invokeFunction(accessor => accessor.get(IStorageService));
			const selection = new AdeSessionSelection(storage);
			const deletedSet = new Set<string>(deletedResources);
			for (const uriStr of deletedResources) {
				try {
					const uri = URI.parse(uriStr);
					selection.remove(uri);
					AdeSessionTree.purgeDeleted(uriStr, storage);
					this.deleteTitle(uriStr);
					this.deleted.fire(uri);
				} catch {
					// Ignore malformed URI
				}
			}
			const matches = this.editors.getEditors(0 /* EditorsOrder.MOST_RECENTLY_ACTIVE */).filter(({ editor }) => {
				const key = sessionKey(editor);
				return Boolean(key && deletedSet.has(key));
			});
			if (matches.length) { await this.editors.closeEditors(matches); }
		}
		return count;
	}

	async getSessionInfo(session: IAdeSession): Promise<{ nativeId?: string; provisional?: boolean; unmaterialized?: boolean; engine?: string } | undefined> {
		if (!isStandaloneAgentSessionResource(session.resource)) {
			return undefined;
		}
		return this.commands.executeCommand<{ nativeId?: string; provisional?: boolean; unmaterialized?: boolean; engine?: string }>('aexus.agentEngines.info', session.resource).catch(() => undefined);
	}

	async prefetch(session: IAdeSession): Promise<void> {
		if (!isStandaloneAgentSessionResource(session.resource)) {
			return;
		}
		await this.commands.executeCommand('aexus.agentEngines.prefetch', session.resource).catch(() => undefined);
	}
}
