/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import { Emitter } from '../../../../base/common/event.js';
import { Disposable } from '../../../../base/common/lifecycle.js';
import { isMacintosh, isWindows } from '../../../../base/common/platform.js';
import { basename, isEqual, isEqualOrParent, removeTrailingPathSeparator } from '../../../../base/common/resources.js';
import { URI } from '../../../../base/common/uri.js';
import { AEXUS_SSH_SCHEME } from '../../../../platform/ade/common/adeCloudHosts.js';
import { IStorageService, StorageScope, StorageTarget } from '../../../../platform/storage/common/storage.js';
import { IWorkspaceContextService } from '../../../../platform/workspace/common/workspace.js';
import { IContextKey, IContextKeyService } from '../../../../platform/contextkey/common/contextkey.js';
import {
	AdeProjectFocusedContext,
	AdeProjectsChangeKind,
	IAdeProject,
	IAdeProjectsService,
	IAdeWorkspaceFolder
} from '../common/ade.js';
import { migrateProjectTagsCloudHostAliasInStorage } from './adeProjectTags.js';

export type AdeProjectSelectionSource = 'sidebar' | 'editor' | 'cloudHost';
export interface IAdeProjectsSelectionRouting {
	readonly lastSelectionSource: AdeProjectSelectionSource;
	readonly selectedCloudHostUri: URI | undefined;
	setSelectionSource(source: AdeProjectSelectionSource, cloudHostUri?: URI): void;
}
export function asAdeProjectsSelectionRouting(service?: IAdeProjectsService): IAdeProjectsSelectionRouting | undefined {
	const candidate = service as (IAdeProjectsService & Partial<IAdeProjectsSelectionRouting>) | undefined;
	return typeof candidate?.setSelectionSource === 'function' ? (candidate as IAdeProjectsSelectionRouting) : undefined;
}
interface HostCatalog {
	folders: IAdeWorkspaceFolder[];
	selectedFolder?: string;
	workspaceConfigUri?: string;
}
const storageKey = 'aexus.ade.workspaceFolders.v1';
const profileStorageKey = 'aexus.ade.workspaceFolders.profile.v1';
const legacyProfileProjectsKey = 'aexus.ade.projects';
function cloneHostCatalog(raw: HostCatalog | undefined): HostCatalog {
	if (!raw || typeof raw !== 'object') {
		return { folders: [] };
	}
	return {
		folders: Array.isArray(raw.folders) ? raw.folders.map(f => ({ ...f })) : [],
		...(typeof raw.selectedFolder === 'string' ? { selectedFolder: raw.selectedFolder } : {}),
		...(typeof raw.workspaceConfigUri === 'string' ? { workspaceConfigUri: raw.workspaceConfigUri } : {}),
	};
}
function folderUri(value: string): URI {
	const uri = /^(?:[A-Za-z]:[\\/]|\/)/.test(value) ? URI.file(value) : URI.parse(value);
	const normalized = removeTrailingPathSeparator(uri);
	return normalized.scheme === AEXUS_SSH_SCHEME
		? normalized.with({ authority: normalized.authority.toLowerCase() })
		: normalized;
}
export class AdeProjectsService extends Disposable implements IAdeProjectsService {
	declare readonly _serviceBrand: undefined;
	private readonly changes = this._register(new Emitter<AdeProjectsChangeKind | void>());
	readonly onDidChange = this.changes.event;
	private readonly view: HostCatalog;
	private workspaceSyncDepth = 0;
	private focusUri?: string;
	private readonly focusContext: IContextKey<boolean>;
	lastSelectionSource: AdeProjectSelectionSource = 'sidebar';
	selectedCloudHostUri?: URI;
	constructor(
		@IWorkspaceContextService private readonly workspace: IWorkspaceContextService,
		@IStorageService private readonly storage: IStorageService,
		@IContextKeyService contextKeys: IContextKeyService
	) {
		super();
		this.focusContext = AdeProjectFocusedContext.bindTo(contextKeys);
		const ws = workspace.getWorkspace();
		const workspaceStored = storage.getObject<HostCatalog>(storageKey, StorageScope.WORKSPACE)
			?? storage.getObject<HostCatalog>('aexus.aether.workspaceFolders.v1', StorageScope.WORKSPACE);
		this.view = cloneHostCatalog(workspaceStored);
		// Older versions let the two lists diverge. Keep both sets on the first merge.
		for (const folder of ws.folders) {
			if (!this.view.folders.some(f => isEqual(folderUri(f.folder_uri), folder.uri))) {
				this.includeFolder(folder.uri, folder.name);
			}
		}
		if (ws.configuration && this.view.folders.length > 0) {
			this.view.workspaceConfigUri = ws.configuration.toString();
		}
		if (ws.folders.length === 0 && this.view.folders.length === 0) {
			const profileStored = storage.getObject<HostCatalog>(profileStorageKey, StorageScope.PROFILE)
				?? storage.getObject<HostCatalog>('aexus.aether.workspaceFolders.profile.v1', StorageScope.PROFILE);
			if (profileStored && Array.isArray(profileStored.folders) && profileStored.folders.length > 0) {
				this.view = cloneHostCatalog(profileStored);
			} else {
				const legacy = storage.getObject<Array<{ uri?: string; name?: string }>>(legacyProfileProjectsKey, StorageScope.PROFILE);
				if (Array.isArray(legacy) && legacy.length > 0) {
					for (const item of legacy) {
						if (typeof item?.uri === 'string' && item.uri.trim()) {
							try {
								this.includeFolder(folderUri(item.uri), typeof item.name === 'string' ? item.name : undefined);
							} catch {
								// Ignore malformed legacy entry
							}
						}
					}
				}
			}
		}
		this._register(workspace.onDidChangeWorkspaceFolders(event => {
			if (this.workspaceSyncDepth) { return; }
			for (const folder of event.removed) { this.excludeFolder(folder.uri); }
			for (const folder of [...event.added, ...event.changed]) { this.includeFolder(folder.uri, folder.name); }
			this.persist('workspace', true);
		}));
	}
	async runWithSuppressedWorkspaceSync<T>(fn: () => Promise<T>): Promise<T> {
		this.workspaceSyncDepth++;
		try { return await fn(); } finally { this.workspaceSyncDepth--; }
	}
	get folders() {
		return this.view.folders;
	}
	get projects(): IAdeProject[] {
		return this.folders.map((f) => ({
			uri: folderUri(f.folder_uri),
			name: f.display_name,
			folderId: f.folder_id,
			host: f.host,
			collapsed: f.collapsed
		}));
	}
	get focusedProject() {
		return this.focusUri ? this.projects.find(p => p.uri.toString() === this.focusUri) : undefined;
	}
	focusProject(uri?: URI): void {
		const project = uri && this.projects.find(p => isEqual(p.uri, uri));
		if (uri && !project) { return; }
		this.focusUri = project?.uri.toString();
		this.focusContext.set(!!project);
		if (project) {
			this.view.selectedFolder = this.focusUri;
			this.setSelectionSource('sidebar');
		}
		this.persist('selection');
	}
	get selectedProject() {
		return this.projects.find((p) => p.uri.toString() === this.view.selectedFolder) ?? this.projects[0];
	}
	getProjectName(uri: URI) {
		return this.projects.find((p) => isEqual(p.uri, uri))?.name ?? basename(uri);
	}
	setSelectionSource(source: AdeProjectSelectionSource, uri?: URI) {
		this.lastSelectionSource = source;
		this.selectedCloudHostUri = source === 'cloudHost' ? uri : undefined;
	}
	getSavedWorkspaceConfigUri(): URI | undefined {
		const raw = this.view.workspaceConfigUri;
		if (!raw) {
			return undefined;
		}
		try {
			return URI.parse(raw);
		} catch {
			return undefined;
		}
	}
	ensureCatalogPersisted(syncProfileIfEmpty = false) {
		const wsConfig = this.workspace.getWorkspace().configuration;
		if (wsConfig && this.view.folders.length > 0) {
			this.view.workspaceConfigUri = wsConfig.toString();
		}
		this.storage.store(storageKey, this.view, StorageScope.WORKSPACE, StorageTarget.MACHINE);
		// A remote extension window owns its own folder, never the main project list.
		if (this.workspace.getWorkspace().folders.some(f => f.uri.scheme === 'vscode-remote' && f.uri.authority.startsWith('aexus+'))) { return; }
		if (this.view.folders.length > 0 || syncProfileIfEmpty) {
			this.storage.store(profileStorageKey, this.view, StorageScope.PROFILE, StorageTarget.MACHINE);
		}
	}
	private persist(kind?: AdeProjectsChangeKind, syncProfileIfEmpty = false) {
		this.ensureCatalogPersisted(syncProfileIfEmpty);
		this.changes.fire(kind);
	}
	private includeFolder(uri: URI, name?: string): IAdeProject {
		const u = folderUri(uri.toString()),
			key = u.toString(),
			now = Date.now();
		const existing = this.folders.find((f) => f.folder_uri === key);
		if (!existing) {
			this.view.folders.push({
				folder_id: key,
				folder_uri: key,
				display_name: name ?? (basename(u) || key),
				host: u.authority || 'local',
				collapsed: false,
				sort_order: this.folders.length,
				created_at: now,
				updated_at: now
			});
		} else if (name && name !== existing.display_name) {
			this.view.folders = this.folders.map((f) => (f === existing ? { ...f, display_name: name, updated_at: now } : f));
		}
		return this.projects.find((p) => p.uri.toString() === key)!;
	}
	registerProject(uri: URI, name?: string) {
		const p = this.includeFolder(uri, name);
		this.persist();
		return p;
	}
	async registerWorkspaceFolderAsync(uri: URI, name?: string) {
		return this.registerProject(uri, name);
	}
	migrateCloudHostAlias(from: string, to: string) {
		let count = 0;
		this.view.folders = this.folders.map((f) => {
			const uri = folderUri(f.folder_uri);
			if (uri.scheme !== AEXUS_SSH_SCHEME || uri.authority !== from.toLowerCase()) {
				return f;
			}
			const next = uri.with({ authority: to.toLowerCase() }).toString();
			count++;
			if (this.focusUri === f.folder_uri) { this.focusUri = next; }
			if (this.view.selectedFolder === f.folder_uri) {
				this.view.selectedFolder = next;
			}
			return { ...f, folder_id: next, folder_uri: next, host: to };
		});
		if (count) {
			this.persist();
		}
		migrateProjectTagsCloudHostAliasInStorage(this.storage, from, to);
		return count;
	}
	unregisterProject(uri: URI) {
		this.removeProject(uri);
	}
	removeProject(uri: URI) {
		this.excludeFolder(uri);
		this.persist(undefined, true);
	}
	private excludeFolder(uri: URI) {
		const target = folderUri(uri.toString());
		const ignoreCase = target.scheme === 'file' && (isMacintosh || isWindows);
		this.view.folders = this.folders.filter((f) => !isEqual(folderUri(f.folder_uri), target, ignoreCase));
		if (this.focusUri && isEqual(folderUri(this.focusUri), target, ignoreCase)) {
			this.focusUri = undefined;
			this.focusContext.reset();
		}
		if (this.view.selectedFolder && isEqual(folderUri(this.view.selectedFolder), target, ignoreCase)) {
			this.view.selectedFolder = undefined;
		}
	}
	async removeWorkspaceFolderAsync(uri: URI) {
		this.removeProject(uri);
	}
	moveProjectFolder(source: URI, target: URI | undefined, after: boolean) {
		const from = this.folders.find((f) => isEqual(folderUri(f.folder_uri), source));
		if (!from) {
			return;
		}
		const rest = this.folders.filter((f) => f !== from),
			idx = target ? rest.findIndex((f) => isEqual(folderUri(f.folder_uri), target)) : -1;
		rest.splice(idx < 0 ? rest.length : idx + Number(after), 0, from);
		this.view.folders = rest.map((f, i) => ({ ...f, sort_order: i }));
		this.persist('order');
	}
	syncProjectOrder(orderedUris: readonly URI[]) {
		if (!orderedUris.length || this.folders.length <= 1) {
			return;
		}
		const remaining = [...this.folders];
		const ordered: typeof remaining = [];
		for (const uri of orderedUris) {
			const idx = remaining.findIndex(f => isEqual(folderUri(f.folder_uri), uri));
			if (idx >= 0) {
				ordered.push(remaining.splice(idx, 1)[0]);
			}
		}
		const next = [...ordered, ...remaining];
		if (next.every((f, i) => f === this.folders[i])) {
			return;
		}
		this.view.folders = next.map((f, i) => ({ ...f, sort_order: i }));
		this.persist('order');
	}
	async setFolderCollapsed(uri: URI, collapsed: boolean) {
		this.view.folders = this.folders.map((f) => (isEqual(folderUri(f.folder_uri), uri) ? { ...f, collapsed } : f));
		this.persist('order');
	}
	selectProject(uri: URI) {
		const folder = this.projects
			.filter((f) => isEqualOrParent(uri, f.uri))
			.sort((a, b) => b.uri.path.length - a.uri.path.length)[0];
		if (!folder) {
			return;
		}
		if (this.view.selectedFolder === folder.uri.toString()) {
			return;
		}
		this.view.selectedFolder = folder.uri.toString();
		this.persist('selection');
	}
}
