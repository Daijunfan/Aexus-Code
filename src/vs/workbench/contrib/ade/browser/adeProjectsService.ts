import { Sequencer } from '../../../../base/common/async.js';
import { onUnexpectedError } from '../../../../base/common/errors.js';
import { Emitter } from '../../../../base/common/event.js';
import { Disposable } from '../../../../base/common/lifecycle.js';
import { basename, isEqual, isEqualOrParent, removeTrailingPathSeparator } from '../../../../base/common/resources.js';
import { URI } from '../../../../base/common/uri.js';
import { AEXUS_SSH_SCHEME } from '../../../../platform/ade/common/adeCloudHosts.js';
import { IAetherConnection } from '../../../../platform/ade/common/aetherTransport.js';
import { IStorageService, StorageScope, StorageTarget } from '../../../../platform/storage/common/storage.js';
import { IWorkspaceContextService } from '../../../../platform/workspace/common/workspace.js';
import { IProjectNavigationService } from '../../files/browser/projectNavigationService.js';
import {
	AdeAgentStatus,
	AdeSessionPhase,
	AdeProjectsChangeKind,
	IAdeAgent,
	IAdeProject,
	IAdeProjectPageItem,
	IAdeProjectsService,
	IAdeWorkspaceFolder
} from '../common/ade.js';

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
interface Catalog {
	projects: {
		project_id: string;
		workspace_id: string;
		name: string;
		repo_root: string;
		sort_order: number;
		created_at_ms: number;
		updated_at_ms: number;
	}[];
	workspaces: { workspace_id: string; folder_uri: string; display_name: string; host_id: string }[];
}
interface Unit {
	unit_id: string;
	parent_id: string | null;
	role_summary: string;
	name: string;
	worktree_scope_id: string;
	detail: {
		kind: string;
		engine: string;
		model?: string;
		effort?: string;
		host_id?: string;
		workspace_path?: string;
		session_phase: AdeSessionPhase;
	};
}
interface Snapshot {
	snapshot: { units: Unit[]; worktrees: { scope_id: string; host_id: string; repo_path: string; root_unit_id: string }[] };
}
interface HostCatalog {
	folders: IAdeWorkspaceFolder[];
	hidden: string[];
	order: string[];
	selectedFolder?: string;
	selectedPage?: string;
}
const storageKey = 'aexus.aether.workspaceFolders.v1';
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
	private readonly removed = this._register(new Emitter<readonly string[]>());
	readonly onDidRemoveProjects = this.removed.event;
	private readonly queue = new Sequencer();
	private readonly view: HostCatalog;
	private pages: IAdeProjectPageItem[] = [];
	private leaves: IAdeAgent[] = [];
	private ready?: Promise<void>;
	private syncSuppressed = 0;
	private selectedUnit?: string;
	lastSelectionSource: AdeProjectSelectionSource = 'sidebar';
	selectedCloudHostUri?: URI;
	constructor(
		@IAetherConnection private readonly aether: IAetherConnection,
		@IWorkspaceContextService workspace: IWorkspaceContextService,
		@IStorageService private readonly storage: IStorageService,
		@IProjectNavigationService private readonly navigation: IProjectNavigationService
	) {
		super();
		this.view = storage.getObject<HostCatalog>(storageKey, StorageScope.WORKSPACE) ?? { folders: [], hidden: [], order: [] };
		for (const folder of workspace.getWorkspace().folders) {
			this.includeFolder(folder.uri, folder.name);
		}
		this._register(navigation.onDidChangeSelectedProject(folder => {
			if (folder && this.folders.some(f => isEqual(folderUri(f.folder_uri), folder.uri))) {
				this.selectProject(folder.uri);
			}
		}));
		this._register(
			workspace.onDidChangeWorkspaceFolders((event) => {
				if (!this.syncSuppressed) {
					for (const folder of event.added) {
						this.registerProject(folder.uri, folder.name);
					}
					if (event.added.length && this.ready) {
						void this.refreshCatalog().catch(onUnexpectedError);
					}
				}
			})
		);
	}
	whenReady(): Promise<void> {
		return (this.ready ??= this.refreshCatalog().catch((error) => {
			this.ready = undefined;
			throw error;
		}));
	}
	get folders() {
		return this.view.folders;
	}
	get projectPages() {
		return this.pages;
	}
	get agents() {
		return this.leaves;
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
	get selectedProject() {
		return this.projects.find((p) => p.uri.toString() === this.view.selectedFolder) ?? this.projects[0];
	}
	get selectedProjectPageId() {
		return this.view.selectedPage;
	}
	get selectedAgentId() {
		return this.selectedUnit;
	}
	getProjectName(uri: URI) {
		return this.projects.find((p) => isEqual(p.uri, uri))?.name ?? basename(uri);
	}
	getProjectPagesForFolder(uri: URI) {
		return this.pages.filter((p) => isEqual(p.folderUri, uri));
	}
	getProjectPage(id: string) {
		return this.pages.find((p) => p.projectId === id);
	}
	getFolderForProjectPage(id: string) {
		const p = this.getProjectPage(id);
		return p && this.projects.find((f) => isEqual(f.uri, p.folderUri));
	}
	allBoundSessionUris() {
		return new Set(this.agents.map((a) => a.session.resource.toString()));
	}
	setSelectionSource(source: AdeProjectSelectionSource, uri?: URI) {
		this.lastSelectionSource = source;
		this.selectedCloudHostUri = source === 'cloudHost' ? uri : undefined;
	}
	ensureCatalogPersisted() {
		this.storage.store(storageKey, this.view, StorageScope.WORKSPACE, StorageTarget.MACHINE);
	}
	private persist(kind?: AdeProjectsChangeKind) {
		this.ensureCatalogPersisted();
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
		this.view.hidden = this.view.hidden.filter((k) => k !== p.uri.toString());
		this.persist();
		return p;
	}
	async registerWorkspaceFolderAsync(uri: URI, name?: string) {
		const folder = this.registerProject(uri, name);
		await this.refreshCatalog();
		return folder;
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
			if (this.view.selectedFolder === f.folder_uri) {
				this.view.selectedFolder = next;
			}
			this.pages = this.pages.map((p) =>
				isEqual(p.folderUri, uri) ? { ...p, folderId: next, folderUri: folderUri(next) } : p
			);
			return { ...f, folder_id: next, folder_uri: next, host: to };
		});
		if (count) {
			this.persist();
		}
		return count;
	}
	unregisterProject(uri: URI) {
		this.removeProject(uri);
	}
	removeProject(uri: URI) {
		const key = folderUri(uri.toString()).toString(),
			agents = this.leaves.filter((a) => isEqual(a.projectUri, uri));
		const ids = this.getProjectPagesForFolder(uri).map((p) => p.projectId);
		this.view.hidden = [...new Set([...this.view.hidden, key])];
		this.view.folders = this.folders.filter((f) => f.folder_uri !== key);
		this.pages = this.pages.filter((p) => !isEqual(p.folderUri, uri));
		this.leaves = this.leaves.filter((a) => !isEqual(a.projectUri, uri));
		if (this.view.selectedFolder === key) {
			this.view.selectedFolder = undefined;
			this.view.selectedPage = undefined;
		}
		this.removed.fire(ids);
		this.persist();
		return agents;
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
	async setFolderCollapsed(uri: URI, collapsed: boolean) {
		this.view.folders = this.folders.map((f) => (isEqual(folderUri(f.folder_uri), uri) ? { ...f, collapsed } : f));
		this.persist('order');
	}
	async runWithSuppressedWorkspaceSync<T>(fn: () => Promise<T>) {
		this.syncSuppressed++;
		try {
			return await fn();
		} finally {
			this.syncSuppressed--;
		}
	}
	async createProjectPage(uri: URI, name?: string) {
		const folder = this.registerProject(uri);
		const result = await this.aether.channel.call<{ project_id: string }>('request', {
			path: '/api/v1/projects',
			method: 'POST',
			body: {
				folder_uri: uri.toString(),
				repo_root: uri.scheme === 'file' ? uri.fsPath : uri.path,
				host_id: uri.scheme === AEXUS_SSH_SCHEME ? uri.authority : 'local',
				name: name ?? folder.name
			}
		});
		await this.refreshCatalog();
		this.selectProjectPage(result.project_id);
		return { meta: { project_id: result.project_id } };
	}
	async renameProjectPage(id: string, name: string) {
		await this.aether.channel.call('request', {
			path: '/api/v1/projects/' + encodeURIComponent(id),
			method: 'PATCH',
			body: { name }
		});
		await this.refreshCatalog();
	}
	async reorderProjectPage(id: string, target: string | undefined, after: boolean) {
		const rest = this.pages.filter((p) => p.projectId !== id),
			page = this.getProjectPage(id);
		if (!page) {
			return;
		}
		const idx = rest.findIndex((p) => p.projectId === target);
		rest.splice(idx < 0 ? rest.length : idx + Number(after), 0, page);
		this.pages = rest;
		this.view.order = rest.map((p) => p.projectId);
		this.persist('order');
	}
	async deleteProjectPage(id: string) {
		await this.aether.channel.call('request', { path: '/api/v1/projects/' + encodeURIComponent(id), method: 'DELETE' });
		this.view.order = this.view.order.filter((k) => k !== id);
		this.removed.fire([id]);
		await this.refreshCatalog();
	}
	refreshCatalog() {
		return this.queue.queue(async () => {
			const catalog = await this.aether.channel.call<Catalog>('request', { path: '/api/v1/projects', method: 'GET' });
			const ws = new Map(catalog.workspaces.map((w) => [w.workspace_id, w]));
			const pages: IAdeProjectPageItem[] = [];
			const registered = new Map(this.projects.map(folder => [folder.uri.toString(), folder]));
			for (const p of catalog.projects) {
				const source = ws.get(p.workspace_id),
					uri = folderUri(source?.folder_uri ?? p.repo_root),
					key = uri.toString();
				const folder = registered.get(key);
				if (!folder || this.view.hidden.includes(key)) {
					continue;
				}
				pages.push({
					projectId: p.project_id,
					folderId: folder.folderId!,
					folderUri: uri,
					name: p.name,
					sortOrder: p.sort_order,
					createdAt: p.created_at_ms,
					updatedAt: p.updated_at_ms
				});
			}
			const rank = (id: string) => {
				const i = this.view.order.indexOf(id);
				return i < 0 ? Number.MAX_SAFE_INTEGER : i;
			};
			this.pages = pages.sort((a, b) => rank(a.projectId) - rank(b.projectId));
			if (!this.pages.some((p) => p.projectId === this.view.selectedPage)) {
				this.view.selectedPage = undefined;
			}
			this.persist();
			const agents = await Promise.all(
				pages.map(async (p) => {
					const { snapshot } = await this.aether.channel.call<Snapshot>('request', {
						path: '/api/v1/projects/' + encodeURIComponent(p.projectId) + '/snapshot',
						method: 'GET'
					});
					return snapshot.units
						.filter((u) => u.detail?.kind === 'leaf')
						.map((u) => {
							const d = u.detail,
								scope = snapshot.worktrees.find((w) => w.scope_id === u.worktree_scope_id),
								previous = this.getAgent(u.unit_id, p.projectId);
							const resource = URI.from({ scheme: 'aether-session', path: '/' + p.projectId + '/' + u.unit_id });
							const agent: IAdeAgent = {
								id: u.unit_id,
								projectId: p.projectId,
								parentId: u.parent_id ?? undefined,
								projectUri: p.folderUri,
								worktreePath: d.workspace_path ?? scope?.repo_path,
								label: u.name,
								level: 1,
								isTopRole: scope?.root_unit_id === u.unit_id,
								roleSummary: u.role_summary,
								host: d.host_id ?? scope?.host_id ?? 'local',
								engine: d.engine,
								model: d.model ?? '',
								effort: d.effort ?? '',
								sessionPhase: d.session_phase,
								sessionStarted: d.session_phase === 'started',
								status: previous?.status,
								unread: previous?.unread,
								session: { engineId: d.engine, resource }
							};
							return agent;
						});
				})
			);
			this.leaves = agents.flat();
			this.changes.fire('order');
		});
	}
	selectProject(uri: URI) {
		const folder = this.projects
			.filter((f) => isEqualOrParent(uri, f.uri))
			.sort((a, b) => b.uri.path.length - a.uri.path.length)[0];
		if (!folder) {
			return;
		}
		if (!isEqual(this.navigation.selectedProject?.uri, folder.uri)) {
			this.navigation.selectProject(folder.uri);
		}
		if (this.view.selectedFolder === folder.uri.toString()) {
			return;
		}
		this.view.selectedFolder = folder.uri.toString();
		this.view.selectedPage = this.getProjectPagesForFolder(folder.uri)[0]?.projectId;
		this.persist('selection');
	}
	selectProjectPage(id: string | undefined) {
		const p = id && this.getProjectPage(id);
		if (p) {
			this.selectProject(p.folderUri);
		}
		if (this.view.selectedPage !== id) {
			this.view.selectedPage = id;
			this.persist('selection');
		}
	}
	selectAgent(id: string | undefined, projectId?: string) {
		this.selectedUnit = id;
		const page = projectId ?? (id ? this.getAgent(id)?.projectId : undefined);
		if (page) {
			this.selectProjectPage(page);
		}
		this.changes.fire('selection');
	}
	getAgent(id: string, projectId?: string) {
		return this.leaves.find((a) => a.id === id && (!projectId || a.projectId === projectId));
	}
	markRead(id: string, projectId?: string) {
		const a = this.getAgent(id, projectId);
		if (a) {
			this.setAgentStatus(id, a.status ?? 'idle', false, projectId);
		}
	}
	setAgentStatus(id: string, status: AdeAgentStatus, unread?: boolean, projectId?: string) {
		const agent = this.getAgent(id, projectId);
		if (!agent || (agent.status === status && (unread === undefined || agent.unread === unread))) {
			return;
		}
		this.leaves = this.leaves.map((a) => (a === agent ? { ...a, status, unread: unread ?? a.unread } : a));
		this.changes.fire('order');
	}
	syncSessionItem(resource: URI, update: { label?: string; status?: AdeAgentStatus }, active?: boolean) {
		const a = this.leaves.find((v) => isEqual(v.session.resource, resource));
		if (a && update.status) {
			this.setAgentStatus(a.id, update.status, active ? false : undefined, a.projectId);
		}
	}
}
