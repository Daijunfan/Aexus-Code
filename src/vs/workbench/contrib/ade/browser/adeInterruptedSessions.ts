/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { addDisposableListener, EventType } from '../../../../base/browser/dom.js';
import { RunOnceScheduler } from '../../../../base/common/async.js';
import { Emitter, Event } from '../../../../base/common/event.js';
import { Disposable, DisposableStore, MutableDisposable } from '../../../../base/common/lifecycle.js';
import { joinPath } from '../../../../base/common/resources.js';
import { URI } from '../../../../base/common/uri.js';
import { IFileService } from '../../../../platform/files/common/files.js';
import { createDecorator, IInstantiationService } from '../../../../platform/instantiation/common/instantiation.js';
import { IStorageService, StorageScope, StorageTarget } from '../../../../platform/storage/common/storage.js';
import {
	fireEditorTabBadgesChanged,
	onDidUserClickEditorTab,
	registerEditorTabInterruptedPredicate,
} from '../../../browser/parts/editor/editorTabsControl.js';
import { IWorkbenchContribution } from '../../../common/contributions.js';
import { EditorInput } from '../../../common/editor/editorInput.js';
import { IEditorGroupsService } from '../../../services/editor/common/editorGroupsService.js';
import { IEditorService } from '../../../services/editor/common/editorService.js';
import { ILifecycleService } from '../../../services/lifecycle/common/lifecycle.js';
import { IPathService } from '../../../services/path/common/pathService.js';
import { IChatWidgetService } from '../../chat/browser/chat.js';
import { ChatEditorInput } from '../../chat/browser/widgetHosts/editor/chatEditorInput.js';
import { isNativeWebviewStreaming } from './adeNativeSessionBinder.js';
import { AdePageTab } from './adePageTab.js';
import { IAdeEngineSession, IAdeSessionsService, sessionKey } from './adeSessionsService.js';

export const ADE_RUNNING_SESSIONS_SNAPSHOT_KEY = 'aexus.runningSessionsSnapshot.v1';
export const ADE_INTERRUPTED_SESSIONS_KEY = 'aexus.interruptedSessions.v1';

const SNAPSHOT_TTL_MS = 24 * 60 * 60 * 1000;
const HANDOFF_TTL_MS = 15 * 60 * 1000;
const SNAPSHOT_DEBOUNCE_MS = 500;
const FOLLOWUP_RECONCILE_DELAY_MS = 3_000;

export interface IAdeInterruptedSessionEntry {
	readonly key: string;
	readonly nativeId?: string;
	readonly engineId?: string;
	readonly label?: string;
	readonly host?: string;
	readonly projectUri?: string;
	readonly detectedAt: number;
	readonly source: 'snapshot' | 'update-handoff';
}

interface IRunningSnapshotEntry {
	readonly key: string;
	readonly nativeId?: string;
	readonly engineId?: string;
	readonly label?: string;
	readonly host?: string;
	readonly projectUri?: string;
}

interface IRunningSnapshotPayload {
	readonly updatedAt: number;
	readonly sessions: readonly IRunningSnapshotEntry[];
}

interface IUpdateHandoffSession {
	readonly uri?: string;
	readonly resource?: string;
	readonly key?: string;
	readonly nativeId?: string;
	readonly id?: string;
	readonly engine?: string;
	readonly engineId?: string;
	readonly label?: string;
	readonly title?: string;
	readonly host?: string;
	readonly project?: string;
	readonly projectUri?: string;
}

interface IUpdateHandoffPayload {
	readonly version?: number;
	readonly createdAt?: number;
	readonly reason?: string;
	readonly sessions?: readonly IUpdateHandoffSession[];
}

export const IAdeInterruptedSessionsService = createDecorator<IAdeInterruptedSessionsService>('adeInterruptedSessionsService');

export interface IAdeInterruptedSessionsService {
	readonly _serviceBrand: undefined;
	readonly onDidChange: Event<void>;
	getInterruptedSessions(): readonly IAdeInterruptedSessionEntry[];
	isSessionInterrupted(resourceOrKey: URI | string | undefined, nativeId?: string): boolean;
	isEditorInterrupted(editor: EditorInput | undefined): boolean;
	acknowledge(resourceOrKeyOrNativeId: URI | string): boolean;
	acknowledgeEditor(editor: EditorInput | undefined): boolean;
	acknowledgeAll(): number;
	reconcileNow(): Promise<void>;
}

function normalizeEngineId(raw: string | undefined): string | undefined {
	const trimmed = raw?.trim();
	if (!trimmed) {
		return undefined;
	}
	return trimmed.startsWith('aexus-') ? trimmed : `aexus-${trimmed}`;
}

export function extractNativeIdFromSessionKey(rawKey: string | undefined): string | undefined {
	const trimmed = rawKey?.trim();
	if (!trimmed) {
		return undefined;
	}
	try {
		const uri = URI.parse(trimmed);
		if (uri.scheme.startsWith('aexus-') && uri.path.length > 1) {
			return uri.path.replace(/^\/+/, '');
		}
		if (uri.scheme === 'openai-codex' && uri.authority === 'route' && uri.path.startsWith('/local/')) {
			const id = uri.path.slice('/local/'.length).trim();
			return id || undefined;
		}
		if (uri.scheme === 'aexus-native' && uri.fragment) {
			return uri.fragment.trim() || undefined;
		}
	} catch {
		// Fall through if raw string is not a URI.
	}
	return undefined;
}

export function extractEditorSessionIdentity(editor: EditorInput | undefined): { readonly key?: string; readonly nativeId?: string } {
	if (!editor) {
		return {};
	}
	if (editor instanceof AdePageTab) {
		const key = editor.session.resource.toString();
		const nativeId = editor.session.nativeId?.trim() || extractNativeIdFromSessionKey(key);
		return { key, nativeId };
	}
	const key = sessionKey(editor);
	let nativeId = extractNativeIdFromSessionKey(key);
	if (!nativeId && editor.typeId === 'workbench.input.adeRemote') {
		const remote = editor as EditorInput & { readonly effectiveRequest?: URI; readonly request?: URI };
		const frag = remote.effectiveRequest?.fragment || remote.request?.fragment;
		if (frag?.trim()) {
			nativeId = frag.trim();
		}
	}
	if (!nativeId && editor.resource) {
		nativeId = extractNativeIdFromSessionKey(editor.resource.toString());
	}
	return { key, nativeId };
}

export class AdeInterruptedSessionsService extends Disposable implements IAdeInterruptedSessionsService {
	declare readonly _serviceBrand: undefined;

	private readonly _onDidChange = this._register(new Emitter<void>());
	readonly onDidChange = this._onDidChange.event;

	private readonly entries = new Map<string, IAdeInterruptedSessionEntry>();
	private readonly restoredActiveEditors = new WeakSet<EditorInput>();
	private readonly activePaneInteraction = this._register(new MutableDisposable<DisposableStore>());
	private readonly snapshotScheduler = this._register(new RunOnceScheduler(() => this.persistRunningSnapshot(), SNAPSHOT_DEBOUNCE_MS));
	private readonly followupReconcileScheduler = this._register(new RunOnceScheduler(() => { void this.reconcileNow(); }, FOLLOWUP_RECONCILE_DELAY_MS));
	private readonly lastActivityRunning = new Map<string, IAdeEngineSession>();
	private bootRestored = false;
	private previousActiveEditor: EditorInput | undefined;
	private startupPromise: Promise<void> | undefined;

	constructor(
		@IStorageService private readonly storage: IStorageService,
		@IFileService private readonly fileService: IFileService,
		@IPathService private readonly pathService: IPathService,
		@IEditorService private readonly editors: IEditorService,
		@IEditorGroupsService private readonly groups: IEditorGroupsService,
		@IAdeSessionsService private readonly sessions: IAdeSessionsService,
		@ILifecycleService private readonly lifecycle: ILifecycleService,
		@IInstantiationService private readonly instantiation: IInstantiationService,
	) {
		super();

		this.loadPersistedInterrupted();
		this.captureRestoredActiveEditors();

		this._register(registerEditorTabInterruptedPredicate(editor => this.isEditorInterrupted(editor)));

		this._register(onDidUserClickEditorTab(editor => {
			this.restoredActiveEditors.delete(editor);
			this.acknowledgeEditor(editor);
		}));

		this._register(this.editors.onDidActiveEditorChange(() => {
			const nextActive = this.editors.activeEditor;
			if (this.previousActiveEditor && this.previousActiveEditor !== nextActive) {
				this.restoredActiveEditors.delete(this.previousActiveEditor);
			}
			this.previousActiveEditor = nextActive;
			if (!this.bootRestored) {
				if (nextActive) {
					this.restoredActiveEditors.add(nextActive);
				}
				return;
			}
			if (nextActive) {
				if (!this.restoredActiveEditors.has(nextActive)) {
					this.acknowledgeEditor(nextActive);
				} else {
					this.watchActiveRestoredPaneInteraction(nextActive);
				}
			} else {
				this.activePaneInteraction.clear();
			}
		}));

		this._register(this.editors.onDidEditorsChange(() => {
			this.snapshotScheduler.schedule();
		}));

		if (this.sessions.onDidUpdateActivity) {
			this._register(this.sessions.onDidUpdateActivity(rows => {
				this.lastActivityRunning.clear();
				let clearedAny = false;
				for (const row of rows) {
					if (row.running || row.waiting) {
						const key = row.resource.toString();
						this.lastActivityRunning.set(key, row);
						if (this.deleteMatchingEntry(key, row.nativeId)) {
							clearedAny = true;
						}
					}
				}
				if (clearedAny) {
					this.persistAndNotify();
				}
				this.snapshotScheduler.schedule();
			}));
		}

		this._register(this.sessions.onDidChangeSessions(() => {
			this.snapshotScheduler.schedule();
		}));

		if (this.sessions.onDidDeleteSession) {
			this._register(this.sessions.onDidDeleteSession(resource => {
				if (this.deleteMatchingEntry(resource.toString(), extractNativeIdFromSessionKey(resource.toString()))) {
					this.persistAndNotify();
				}
			}));
		}

		this._register(this.lifecycle.onWillShutdown(() => {
			this.persistRunningSnapshot();
		}));

		this.startupPromise = this.initializeOnBoot();
	}

	private captureRestoredActiveEditors(): void {
		for (const group of this.groups.groups) {
			if (group.activeEditor) {
				this.restoredActiveEditors.add(group.activeEditor);
			}
		}
		if (this.editors.activeEditor) {
			this.restoredActiveEditors.add(this.editors.activeEditor);
			this.previousActiveEditor = this.editors.activeEditor;
		}
	}

	private async initializeOnBoot(): Promise<void> {
		try {
			await this.groups.whenRestored;
		} catch {
			// Proceed even if whenRestored rejects in minimal harnesses.
		}
		if (this._store.isDisposed) {
			return;
		}
		this.captureRestoredActiveEditors();

		let changed = this.promotePreviousRunningSnapshot();
		if (await this.consumeOneShotUpdateHandoff()) {
			changed = true;
		}
		if (this._store.isDisposed) {
			return;
		}
		this.bootRestored = true;
		if (changed) {
			this.persistAndNotify();
		} else if (this.entries.size > 0) {
			fireEditorTabBadgesChanged();
		}

		if (this.editors.activeEditor && this.restoredActiveEditors.has(this.editors.activeEditor)) {
			this.watchActiveRestoredPaneInteraction(this.editors.activeEditor);
		}

		await this.reconcileNow();
		if (!this._store.isDisposed && this.entries.size > 0) {
			this.followupReconcileScheduler.schedule();
		}
	}

	private watchActiveRestoredPaneInteraction(editor: EditorInput): void {
		this.activePaneInteraction.clear();
		if (!this.isEditorInterrupted(editor)) {
			return;
		}
		const container = (this.editors.activeEditorPane as { getContainer?(): HTMLElement | undefined } | undefined)?.getContainer?.();
		if (!container) {
			return;
		}
		const store = new DisposableStore();
		this.activePaneInteraction.value = store;
		const ackOnUserAction = () => {
			this.restoredActiveEditors.delete(editor);
			this.acknowledgeEditor(editor);
			this.activePaneInteraction.clear();
		};
		store.add(addDisposableListener(container, EventType.POINTER_DOWN, ackOnUserAction, true));
		store.add(addDisposableListener(container, EventType.KEY_DOWN, ackOnUserAction, true));
	}

	private loadPersistedInterrupted(): void {
		const profileSaved = this.storage.getObject<IAdeInterruptedSessionEntry[]>(ADE_INTERRUPTED_SESSIONS_KEY, StorageScope.PROFILE, []);
		const workspaceLegacy = this.storage.getObject<IAdeInterruptedSessionEntry[]>(ADE_INTERRUPTED_SESSIONS_KEY, StorageScope.WORKSPACE, []);
		const addEntries = (list: unknown) => {
			if (!Array.isArray(list)) {
				return;
			}
			for (const raw of list) {
				if (!raw || typeof raw.key !== 'string' || !raw.key.trim()) {
					continue;
				}
				const key = raw.key.trim();
				if (this.entries.has(key)) {
					continue;
				}
				this.entries.set(key, {
					key,
					nativeId: raw.nativeId?.trim() || extractNativeIdFromSessionKey(key),
					engineId: normalizeEngineId(raw.engineId),
					label: raw.label?.trim() || undefined,
					host: raw.host?.trim() || undefined,
					projectUri: raw.projectUri?.trim() || undefined,
					detectedAt: typeof raw.detectedAt === 'number' ? raw.detectedAt : Date.now(),
					source: raw.source === 'update-handoff' ? 'update-handoff' : 'snapshot',
				});
			}
		};
		addEntries(profileSaved);
		addEntries(workspaceLegacy);
		if (Array.isArray(workspaceLegacy) && workspaceLegacy.length > 0) {
			this.storage.remove(ADE_INTERRUPTED_SESSIONS_KEY, StorageScope.WORKSPACE);
			this.storage.store(ADE_INTERRUPTED_SESSIONS_KEY, [...this.entries.values()], StorageScope.PROFILE, StorageTarget.MACHINE);
		}
	}

	private promotePreviousRunningSnapshot(): boolean {
		const profileSnapshot = this.storage.getObject<IRunningSnapshotPayload>(ADE_RUNNING_SESSIONS_SNAPSHOT_KEY, StorageScope.PROFILE);
		const workspaceLegacySnapshot = this.storage.getObject<IRunningSnapshotPayload>(ADE_RUNNING_SESSIONS_SNAPSHOT_KEY, StorageScope.WORKSPACE);
		// Always clear previous run snapshots from both scopes after reading so a later restart won't re-promote them.
		this.storage.remove(ADE_RUNNING_SESSIONS_SNAPSHOT_KEY, StorageScope.PROFILE);
		this.storage.remove(ADE_RUNNING_SESSIONS_SNAPSHOT_KEY, StorageScope.WORKSPACE);

		const now = Date.now();
		let changed = false;
		for (const snapshot of [profileSnapshot, workspaceLegacySnapshot]) {
			if (!snapshot || !Array.isArray(snapshot.sessions) || snapshot.sessions.length === 0) {
				continue;
			}
			if (typeof snapshot.updatedAt === 'number' && now - snapshot.updatedAt > SNAPSHOT_TTL_MS) {
				continue;
			}
			for (const item of snapshot.sessions) {
				if (!item || typeof item.key !== 'string' || !item.key.trim()) {
					continue;
				}
				const key = item.key.trim();
				if (!this.entries.has(key)) {
					this.entries.set(key, {
						key,
						nativeId: item.nativeId?.trim() || extractNativeIdFromSessionKey(key),
						engineId: normalizeEngineId(item.engineId),
						label: item.label?.trim() || undefined,
						host: item.host?.trim() || undefined,
						projectUri: item.projectUri?.trim() || undefined,
						detectedAt: now,
						source: 'snapshot',
					});
					changed = true;
				}
			}
		}
		return changed;
	}

	private async consumeOneShotUpdateHandoff(): Promise<boolean> {
		let handoffUri: URI;
		try {
			const home = await this.pathService.userHome();
			handoffUri = joinPath(home, '.local', 'state', 'aexus-code', 'update', 'interrupted-sessions.json');
		} catch {
			return false;
		}
		let rawText: string;
		try {
			const file = await this.fileService.readFile(handoffUri);
			rawText = file.value.toString();
		} catch {
			return false;
		}
		// Strictly one-shot: always remove the handoff file once read.
		void this.fileService.del(handoffUri).catch(() => { /* ignore ENOENT / permission error */ });

		let payload: IUpdateHandoffPayload;
		try {
			payload = JSON.parse(rawText) as IUpdateHandoffPayload;
		} catch {
			return false;
		}
		if (!payload || !Array.isArray(payload.sessions) || payload.sessions.length === 0) {
			return false;
		}
		const now = Date.now();
		if (typeof payload.createdAt === 'number' && now - payload.createdAt > HANDOFF_TTL_MS) {
			return false;
		}
		let changed = false;
		for (const item of payload.sessions) {
			if (!item || typeof item !== 'object') {
				continue;
			}
			const rawKey = (item.uri || item.resource || item.key || '').trim();
			const rawNativeId = (item.nativeId || item.id || '').trim() || extractNativeIdFromSessionKey(rawKey);
			const engineId = normalizeEngineId(item.engineId || item.engine);
			const key = rawKey || (engineId && rawNativeId ? `${engineId}:/${rawNativeId}` : '');
			if (!key) {
				continue;
			}
			if (!this.entries.has(key)) {
				this.entries.set(key, {
					key,
					nativeId: rawNativeId,
					engineId,
					label: (item.label || item.title || '').trim() || undefined,
					host: item.host?.trim() || undefined,
					projectUri: (item.projectUri || item.project || '').trim() || undefined,
					detectedAt: now,
					source: 'update-handoff',
				});
				changed = true;
			}
		}
		return changed;
	}

	private collectCurrentRunningSessions(): IRunningSnapshotEntry[] {
		const byKey = new Map<string, IRunningSnapshotEntry>();
		const chatWidgets = this.instantiation.invokeFunction(accessor => {
			try { return accessor.get(IChatWidgetService); } catch { return undefined; }
		});

		for (const row of this.lastActivityRunning.values()) {
			if (row.running || row.waiting) {
				const key = row.resource.toString();
				byKey.set(key, {
					key,
					nativeId: row.nativeId || extractNativeIdFromSessionKey(key),
					engineId: row.engineId,
					label: row.label,
					host: row.projectUri.scheme === 'file' ? 'local' : row.projectUri.authority,
					projectUri: row.projectUri.toString(),
				});
			}
		}

		for (const group of this.groups.groups) {
			for (const editor of group.editors) {
				const { key, nativeId } = extractEditorSessionIdentity(editor);
				if (!key || byKey.has(key)) {
					continue;
				}
				let running = false;
				try {
					const uri = URI.parse(key);
					if (this.sessions.isSessionRunning?.(uri)) {
						running = true;
					}
					if (!running && editor instanceof ChatEditorInput && editor.sessionResource && chatWidgets) {
						const widget = chatWidgets.getWidgetBySessionResource(editor.sessionResource);
						if (widget?.viewModel?.model.requestInProgress.get() || (widget?.viewModel?.model.getPendingRequests().length ?? 0) > 0) {
							running = true;
						}
					}
				} catch {
					// ignore invalid URI
				}
				if (!running && isNativeWebviewStreaming(editor)) {
					running = true;
				}
				if (running) {
					const meta = (() => {
						try { return this.sessions.getSessionMeta?.(URI.parse(key)); } catch { return undefined; }
					})();
					byKey.set(key, {
						key,
						nativeId: nativeId || meta?.nativeId,
						engineId: meta?.engineId ?? key.split(':')[0],
						label: editor.getName() || meta?.label,
						host: meta?.projectUri ? (meta.projectUri.scheme === 'file' ? 'local' : meta.projectUri.authority) : undefined,
						projectUri: meta?.projectUri?.toString(),
					});
				}
			}
		}

		return [...byKey.values()];
	}

	private persistRunningSnapshot(): void {
		if (this._store.isDisposed) {
			return;
		}
		const sessions = this.collectCurrentRunningSessions();
		const payload: IRunningSnapshotPayload = {
			updatedAt: Date.now(),
			sessions,
		};
		this.storage.store(ADE_RUNNING_SESSIONS_SNAPSHOT_KEY, payload, StorageScope.PROFILE, StorageTarget.MACHINE);
	}

	private persistAndNotify(): void {
		if (this._store.isDisposed) {
			return;
		}
		const list = [...this.entries.values()];
		if (list.length > 0) {
			this.storage.store(ADE_INTERRUPTED_SESSIONS_KEY, list, StorageScope.PROFILE, StorageTarget.MACHINE);
		} else {
			this.storage.remove(ADE_INTERRUPTED_SESSIONS_KEY, StorageScope.PROFILE);
		}
		this._onDidChange.fire();
		fireEditorTabBadgesChanged();
	}

	private deleteMatchingEntry(key: string | undefined, nativeId?: string): boolean {
		const normKey = key?.trim();
		const normNativeId = nativeId?.trim() || extractNativeIdFromSessionKey(normKey);
		let removed = false;
		if (normKey && this.entries.delete(normKey)) {
			removed = true;
		}
		if (normNativeId) {
			for (const [entryKey, entry] of [...this.entries.entries()]) {
				if (entry.nativeId === normNativeId || extractNativeIdFromSessionKey(entryKey) === normNativeId) {
					this.entries.delete(entryKey);
					removed = true;
				}
			}
		}
		return removed;
	}

	async reconcileNow(): Promise<void> {
		if (this._store.isDisposed || this.entries.size === 0) {
			return;
		}
		const status = await this.sessions.getLiveStatus?.().catch(() => undefined);
		if (!status || this._store.isDisposed) {
			return;
		}
		let removed = false;
		for (const resKey of [...(status.runningResources ?? []), ...(status.waitingResources ?? [])]) {
			if (this.deleteMatchingEntry(resKey, extractNativeIdFromSessionKey(resKey))) {
				removed = true;
			}
		}
		for (const row of [...(status.runningSessions ?? []), ...(status.waitingSessions ?? [])]) {
			if (this.deleteMatchingEntry(row.resource.toString(), row.nativeId)) {
				removed = true;
			}
		}
		if (removed) {
			this.persistAndNotify();
		}
	}

	getInterruptedSessions(): readonly IAdeInterruptedSessionEntry[] {
		return [...this.entries.values()];
	}

	isSessionInterrupted(resourceOrKey: URI | string | undefined, nativeId?: string): boolean {
		if (this.entries.size === 0) {
			return false;
		}
		const key = typeof resourceOrKey === 'string' ? resourceOrKey.trim() : resourceOrKey?.toString();
		if (key && this.entries.has(key)) {
			return true;
		}
		const id = nativeId?.trim() || extractNativeIdFromSessionKey(key);
		if (!id) {
			return false;
		}
		for (const entry of this.entries.values()) {
			if (entry.nativeId === id || extractNativeIdFromSessionKey(entry.key) === id) {
				return true;
			}
		}
		return false;
	}

	isEditorInterrupted(editor: EditorInput | undefined): boolean {
		if (!editor || this.entries.size === 0) {
			return false;
		}
		const { key, nativeId } = extractEditorSessionIdentity(editor);
		return this.isSessionInterrupted(key, nativeId);
	}

	acknowledge(resourceOrKeyOrNativeId: URI | string): boolean {
		const raw = typeof resourceOrKeyOrNativeId === 'string' ? resourceOrKeyOrNativeId.trim() : resourceOrKeyOrNativeId.toString();
		if (!raw) {
			return false;
		}
		const removed = this.deleteMatchingEntry(raw, raw);
		if (removed) {
			this.persistAndNotify();
		}
		return removed;
	}

	acknowledgeEditor(editor: EditorInput | undefined): boolean {
		if (!editor || this.entries.size === 0) {
			return false;
		}
		const { key, nativeId } = extractEditorSessionIdentity(editor);
		if (!key && !nativeId) {
			return false;
		}
		const removed = this.deleteMatchingEntry(key, nativeId);
		if (removed) {
			this.persistAndNotify();
		}
		return removed;
	}

	acknowledgeAll(): number {
		const count = this.entries.size;
		if (count === 0) {
			return 0;
		}
		this.entries.clear();
		this.persistAndNotify();
		return count;
	}

	waitForBootReadyForTest(): Promise<void> {
		return this.startupPromise ?? Promise.resolve();
	}
}

export class AdeInterruptedSessionsContribution extends Disposable implements IWorkbenchContribution {
	static readonly ID = 'workbench.contrib.adeInterruptedSessions';

	constructor(@IAdeInterruptedSessionsService _interrupted: IAdeInterruptedSessionsService) {
		super();
	}
}
