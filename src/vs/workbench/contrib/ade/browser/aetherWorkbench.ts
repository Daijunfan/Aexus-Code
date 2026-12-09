import { Codicon } from '../../../../base/common/codicons.js';
import { isEqual } from '../../../../base/common/resources.js';
import { localize2 } from '../../../../nls.js';
import { SyncDescriptor } from '../../../../platform/instantiation/common/descriptors.js';
import { Registry } from '../../../../platform/registry/common/platform.js';
import { ViewPaneContainer } from '../../../browser/parts/views/viewPaneContainer.js';
import { Extensions, IViewContainersRegistry, IViewsRegistry, ViewContainerLocation } from '../../../common/views.js';
import { IViewsService } from '../../../services/views/common/viewsService.js';
import { IChatWidgetService } from '../../chat/browser/chat.js';
import { IdeSessionsViewPane } from '../../workbenchMode/browser/ideSessionsView.js';
import { CancellationTokenSource } from '../../../../base/common/cancellation.js';
import { Disposable, toDisposable } from '../../../../base/common/lifecycle.js';
import { basename, joinPath, relativePath } from '../../../../base/common/resources.js';
import { URI } from '../../../../base/common/uri.js';
import { ILanguageService } from '../../../../editor/common/languages/language.js';
import { IModelService } from '../../../../editor/common/services/model.js';
import { ITextModelService } from '../../../../editor/common/services/resolverService.js';
import { buildCloudProjectUri, IAdeCloudHostBackendService } from '../../../../platform/ade/common/adeCloudHosts.js';
import { IAetherConnection } from '../../../../platform/ade/common/aetherTransport.js';
import { ICommandService } from '../../../../platform/commands/common/commands.js';
import { InstantiationType, registerSingleton } from '../../../../platform/instantiation/common/extensions.js';
import { createDecorator, IInstantiationService } from '../../../../platform/instantiation/common/instantiation.js';
import { IEditorService } from '../../../services/editor/common/editorService.js';
import { IWorkbenchModeService } from '../../../services/workbenchMode/common/workbenchMode.js';
import { IAdeProjectsService } from '../common/ade.js';
import { WebviewThemeDataProvider } from '../../webview/browser/themeing.js';
import { buildRemoteGitHeadUri } from './adeProjectMultiDiffSourceResolver.js';
import { record, safeId } from './hostBridge.js';
import type { NativeSession, WorkbenchHost } from './hostBridge.js';
import { AetherNativeWorkbench } from './nativeWorkbench.js';
import type { NativeSessionTransport } from './nativeSessionAdapter.js';

export const IAetherWorkbench = createDecorator<IAetherWorkbench>('aetherWorkbench');
export interface IAetherWorkbench {
	readonly _serviceBrand: undefined;
	revealExistingProject(projectId: string): Promise<boolean>;
	openUnit(projectId: string, unitId: string): Promise<void>;
	connect(adeId: string): Promise<{endpoint: string; projectId: string}>;
	host(endpoint: string): WorkbenchHost;
}
const aetherSessionsContainer = 'workbench.view.aetherSessions';
const aetherSessionView = aetherSessionsContainer + '.chat';

function ensureNativeSidebar(): void {
	const containers = Registry.as<IViewContainersRegistry>(Extensions.ViewContainersRegistry);
	if (containers.get(aetherSessionsContainer)) { return; }
	const title = localize2('aetherSessionView', "Aether Chat");
	const container = containers.registerViewContainer({
		id:aetherSessionsContainer, title, icon:Codicon.commentDiscussion, hideIfEmpty:true,
		ctorDescriptor:new SyncDescriptor(ViewPaneContainer,[aetherSessionsContainer,{mergeViewWithContainerWhenSingleView:true}]),
	}, ViewContainerLocation.AuxiliaryBar);
	Registry.as<IViewsRegistry>(Extensions.ViewsRegistry).registerViews([{
		id:aetherSessionView, name:title, ctorDescriptor:new SyncDescriptor(IdeSessionsViewPane),
		canToggleVisibility:false, canMoveView:false,
	}],container);
}

function relativeFile(path: string): string {
	const segments = path.replace(/\\/g, '/').split('/');
	if (segments.some(s => !s || s === '..' || s === '.') || /^[A-Za-z]:/.test(path) || /[\x00-\x1f]/.test(path)) { throw new Error('Expected a repository-relative file'); }
	return segments.join('/');
}
function withinWorktree(root: URI, input: string): string {
	if (!/^([/]|[A-Za-z]:[\\/]|\\\\)/.test(input)) { return relativeFile(input); }
	const file = root.scheme === 'file' ? URI.file(input) : root.with({ path: '/' + input.replace(/\\/g, '/').replace(/^\/+/, '') });
	const relative = relativePath(root,file);
	if (!relative) { throw new Error('File is outside this worktree'); }
	return relativeFile(relative);
}
function gitResource(root: URI, relative: string, ref: string): URI {
	const file = joinPath(root, relativeFile(relative));
	if (!/^[\w][\w./@{}^~+-]{0,254}$/.test(ref)) { throw new Error('Invalid Git revision'); }
	if (root.scheme === 'file') {
		return file.with({ scheme:'aether-git-revision', query:JSON.stringify({host:'local', repo:root.fsPath, file:relative, ref}) });
	}
	if (ref === 'HEAD') { return buildRemoteGitHeadUri(root, relative); }
	return file.with({ scheme: 'aether-git-revision', query: JSON.stringify({ host: root.authority, repo: root.path, file: relative, ref }) });
}
function rows(value: unknown): Record<string, unknown>[] { return Array.isArray(value) ? value.map(record) : []; }
function strings(value: unknown): string[] { return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : []; }
type UnitScope = { root: URI; daemonHost: string; engine: string; model?: string; effort?: string };
class AetherWorkbench extends Disposable implements IAetherWorkbench {
	declare readonly _serviceBrand: undefined;
	private readonly network: NativeSessionTransport;
	private readonly native: AetherNativeWorkbench;
	private readonly themes: WebviewThemeDataProvider;
	private readonly scopes = new Map<string, UnitScope>();
	constructor(
		@IAetherConnection private readonly connection: IAetherConnection,
		@IInstantiationService instantiate: IInstantiationService,
		@IAdeProjectsService private readonly projects: IAdeProjectsService,
		@IAdeCloudHostBackendService private readonly cloud: IAdeCloudHostBackendService,
		@IEditorService private readonly editors: IEditorService, @ICommandService private readonly commands: ICommandService,
		@IWorkbenchModeService private readonly modes: IWorkbenchModeService,
		@IViewsService views: IViewsService, @IChatWidgetService widgets: IChatWidgetService,
		@ITextModelService resolver: ITextModelService, @IModelService models: IModelService, @ILanguageService languages: ILanguageService,
	) {
		super();
		this.themes = this._register(instantiate.createInstance(WebviewThemeDataProvider));
		this._register(resolver.registerTextModelContentProvider('aether-git-revision', { provideTextContent: async uri => {
			const existing = models.getModel(uri);
			if (existing) { return existing; }
			const content = await connection.channel.call<string>('revision', JSON.parse(uri.query));
			return models.getModel(uri) ?? models.createModel(content, languages.createByFilepathOrFirstLine(uri), uri, false);
		} }));
		this.network = {
			request: async (path, init, signal) => {
				signal.throwIfAborted();
				const source = new CancellationTokenSource();
				const abort = () => source.cancel();
				signal.addEventListener('abort', abort, {once:true});
				try { return await connection.channel.call('request', {path, ...init}, source.token); }
				finally { signal.removeEventListener('abort', abort); source.dispose(); }
			},
			subscribe: (path, message, closed, signal) => new Promise((resolve, reject) => {
				signal.throwIfAborted();
				let opened = false;
				const abort = () => { dispose(); reject(new Error('Subscription canceled')); };
				const dispose = () => { listener.dispose(); signal.removeEventListener('abort', abort); clearTimeout(timer); };
				const timer = setTimeout(() => { dispose(); reject(new Error('WebSocket connection timed out')); }, 20000);
				const listener = connection.channel.listen<{type:string;value?:unknown;reason?:string}>('stream', path)(event => {
					if (event.type === 'open') { opened = true; clearTimeout(timer); resolve({dispose}); }
					else if (event.type === 'frame') { message(event.value); }
					else if (event.type === 'close') { const error = new Error(event.reason ?? 'Stream closed'); dispose(); if (opened) { closed(error); } else { reject(error); } }
				});
				signal.addEventListener('abort', abort, {once:true});
			})
		};
		const base = (t: NativeSession) => '/api/v1/projects/' + encodeURIComponent(t.projectId) + '/units/' + encodeURIComponent(t.unitId) + '/session/';
		this.native = this._register(instantiate.createInstance(AetherNativeWorkbench, this.network, {
			restore: (projectId,unitId) => this.resolveTarget(projectId,unitId),
			openSidebar: async (target, resource) => {
				ensureNativeSidebar();
				const pane = await views.openView<IdeSessionsViewPane>(aetherSessionView, true);
				if (!pane) { throw new Error('Aether Chat sidebar is unavailable'); }
				const unit = this.scope(target);
				await pane.openSessionInSidebar({engineId:unit.engine,engineName:unit.engine,
					resource,projectUri:unit.root,label:target.title,updated:Date.now(),
					remoteHost:unit.daemonHost === 'local' ? undefined : unit.daemonHost});
				if (!widgets.getWidgetBySessionResource(resource)) { throw new Error('Aether Chat model did not load'); }
			},
			file: (t, path) => {
				const {root} = this.scope(t);
				const rel = withinWorktree(root,path);
				const uri = joinPath(root, rel);
				return {uri, beforeContentUri: gitResource(root, rel, 'HEAD'), afterContentUri: uri};
			},
			options: async t => {
				const unit = this.scope(t);
				const data = record(await this.get('/api/v1/hosts/' + encodeURIComponent(unit.daemonHost) + '/probe'));
				const probe = rows(data.probes).find(p => p.engine === unit.engine);
				return { models: [...new Set([...(unit.model ? [unit.model] : []), ...strings(probe?.models)])],
					efforts: [...new Set([...(unit.effort ? [unit.effort] : []), ...strings(probe?.efforts)])] };
			},
			configure: async (t, selected, signal) => {
				const unit = this.scope(t);
				await this.network.request(base(t) + 'options', {method:'POST',body:selected}, signal);
				if (selected.model) { unit.model = selected.model; }
				if (selected.effort) { unit.effort = selected.effort; }
			},
			resolveApproval: async (t, req, approved, signal, turnId) => {
				await this.network.request(base(t) + 'approvals/' + encodeURIComponent(safeId(req)) + '/resolve', {method:'POST',body:{approved,turn_id:turnId}}, signal);
			}
		}));
		this._register(toDisposable(() => this.scopes.clear()));
	}
	async revealExistingProject(projectId: string): Promise<boolean> {
		await this.connection.channel.call<string>('endpoint');
		const catalog = record(await this.get('/api/v1/projects'));
		const project = rows(catalog.projects).find(item => item.project_id === projectId);
		if (!project) { return false; }
		if (!this.projects.getProjectPage(projectId)) {
			const workspace = rows(catalog.workspaces).find(item => item.workspace_id === project.workspace_id);
			const source = workspace?.folder_uri ?? project.repo_root;
			if (typeof source !== 'string' || !source) { return false; }
			const folder = /^(?:[A-Za-z]:[\\/]|\/)/.test(source) ? URI.file(source) : URI.parse(source);
			this.projects.registerProject(folder);
			await this.projects.refreshCatalog();
		}
		return true;
	}
	async openUnit(adeId: string, unitId: string): Promise<void> {
		const {projectId} = await this.connect(adeId);
		await this.native.openNativeSession(await this.resolveTarget(projectId, unitId));
	}
	async connect(adeId: string) {
		const endpoint = await this.connection.channel.call<string>('endpoint');
		const catalog = record(await this.get('/api/v1/projects'));
		const all = rows(catalog.projects);
		if (all.some(p => p.project_id === adeId || p.id === adeId)) { return { endpoint, projectId:safeId(adeId) }; }
		await this.projects.whenReady?.();
		const folder = this.projects.getFolderForProjectPage(adeId)?.uri;
		const page = this.projects.getProjectPage(adeId);
		const folders = rows(catalog.workspaces).filter(w => folder && w.folder_uri === folder.toString());
		const matches = all.filter(p => page && p.name === page.name && folders.some(w => w.workspace_id === p.workspace_id));
		if (matches.length === 1 && typeof matches[0].project_id === 'string') {
			return {endpoint, projectId:safeId(matches[0].project_id)};
		}
		const repoMatches = folder?.scheme === 'file' ? all.filter(p =>
			typeof p.repo_root === 'string' && isEqual(URI.file(p.repo_root),folder)) : [];
		if (!matches.length && repoMatches.length === 1 && typeof repoMatches[0].project_id === 'string') {
			return {endpoint, projectId:safeId(repoMatches[0].project_id)};
		}
		if (matches.length || repoMatches.length || !page || folder?.scheme !== 'file') {
			throw new Error('请在以太中绑定相同的项目 ID，或唯一匹配的工作区 URI 与项目页名称。');
		}
		// A newly opened local Engineering project keeps its existing host ID in Aether.
		const projectId = safeId(adeId);
		try {
			await this.network.request('/api/v1/projects', {
				method: 'POST', body: {project_id:projectId, name:page.name, folder_uri:folder.toString(), repo_root:folder.fsPath}
			}, AbortSignal.timeout(30000));
		} catch (error) {
			// Two windows can open the same project concurrently. Confirm the winner's identity.
			const current = record(await this.get('/api/v1/projects'));
			if (!rows(current.projects).some(p => p.project_id === projectId && p.repo_root === folder.fsPath)) { throw error; }
		}
		return {endpoint, projectId};
	}
	private get(path: string) { return this.network.request(path, {method:'GET'}, AbortSignal.timeout(30000)); }
	private scope(t: NativeSession): UnitScope {
		const value = this.scopes.get(JSON.stringify([t.projectId, t.unitId]));
		if (!value) { throw new Error('Missing Aether worktree scope'); }
		return value;
	}
	private async resource(host: string, path: string): Promise<URI> {
		if (!/^([/]|[A-Za-z]:[\\/]|\\\\)/.test(path) || /[\x00-\x1f]/.test(path)) { throw new Error('Expected an absolute host path'); }
		if (host === 'local') { return URI.file(path); }
		const remote = await this.cloud.getHost(host);
		if (!remote) { throw new Error('Host is missing from the Aexus SSH catalog'); }
		return buildCloudProjectUri(remote.alias, path, remote.os);
	}
	private async resolveTarget(projectId: string, unitId: string): Promise<NativeSession> {
		const t = { projectId:safeId(projectId), unitId:safeId(unitId) };
		const base = '/api/v1/projects/' + encodeURIComponent(t.projectId);
		const data = record(record(await this.get(base + '/snapshot')).snapshot);
		const u = rows(data.units).find(x => x.unit_id === t.unitId);
		const wt = rows(data.worktrees).find(x => x.scope_id === u?.worktree_scope_id);
		const profile = record(u?.detail);
		const path = profile.workspace_path ?? wt?.repo_path;
		const daemonHost = profile.host_id ?? wt?.host_id;
		if (!u || profile.kind !== 'leaf' || typeof path !== 'string' || typeof daemonHost !== 'string' || typeof profile.engine !== 'string') { throw new Error('Unit has no bound leaf worktree'); }
		let root: URI;
		if (daemonHost !== 'local') {
			const hosts = record(await this.get(base + '/hosts'));
			const host = rows(hosts.hosts).find(x => x.host_id === daemonHost);
			if (typeof host?.ssh_alias !== 'string') { throw new Error('Missing SSH alias for Aether host'); }
			const registered = await this.cloud.getHost(host.ssh_alias);
			const os = registered?.os ?? host.os_kind;
			if (os !== 'macos' && os !== 'windows' && os !== 'linux') { throw new Error('Unknown Aether host platform'); }
			root = buildCloudProjectUri(registered?.alias ?? host.ssh_alias, path, os);
		} else {
			root = await this.resource('local', path);
		}
		this.scopes.set(JSON.stringify([t.projectId, t.unitId]), {root, daemonHost, engine:profile.engine,
			model:typeof profile.model === 'string' ? profile.model : undefined, effort:typeof profile.effort === 'string' ? profile.effort : undefined});
		return {...t, engine:profile.engine, title:typeof u.name === 'string' ? u.name : unitId, wsUrl:''};
	}
	host(endpoint: string): WorkbenchHost {
		const theme = () => {
			const data = this.themes.getWebviewThemeData();
			return { kind: data.activeTheme.endsWith('light') ? 'light' as const : 'dark' as const,
				cssVars: Object.fromEntries(Object.entries(data.styles).filter(([k]) => k.startsWith('vscode-')).map(([k,v]) => ['--' + k, String(v)])) };
		};
		return {
			hostName:'aexus-code', getTheme: theme,
			onThemeChange: cb => { const d = this.themes.onThemeDataChanged(() => cb(theme())); return () => d.dispose(); },
			getCloudHosts: async () => (await this.cloud.listHosts()).map(h => ({id:h.id,name:h.name,ip:h.hostName,sshAlias:h.alias,os:h.os})),
			openNativeSession: async t => { await this.native.openNativeSession(await this.resolveTarget(t.projectId,t.unitId)); },
			openFileInEditor: async p => {
				const resource = await this.resource(p.host, p.path);
				await this.editors.openEditor({resource, options: {pinned:true, selection:p.line ? {startLineNumber:p.line,startColumn:1} : undefined}});
			},
			openDiffInEditor: async p => {
				const root = await this.resource(p.host,p.repoPath);
				const rel = withinWorktree(root,p.filePath);
				const file = joinPath(root, rel);
				await this.editors.openEditor({original:{resource:gitResource(root, rel, p.baseRef ?? 'HEAD')}, modified:{resource:file}, label:basename(file), options:{pinned:true}});
			},
			openTerminal: async p => { await this.commands.executeCommand('workbench.action.terminal.new', {cwd:await this.resource(p.host,p.cwd)}); },
			switchToIdeMode: async () => { this.modes.setMode('ide'); await this.modes.whenModeTransitionIdle?.(); if (this.modes.mode !== 'ide') { throw new Error('IDE transition did not complete'); } },
			issueNonce: () => this.connection.channel.call('nonce', endpoint),
			subscribe: (p,m,c,s) => this.network.subscribe(p,m,c,s)
		};
	}
}
registerSingleton(IAetherWorkbench, AetherWorkbench, InstantiationType.Delayed);
