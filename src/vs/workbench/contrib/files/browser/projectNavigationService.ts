/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { Emitter, Event } from '../../../../base/common/event.js';
import { Disposable } from '../../../../base/common/lifecycle.js';
import { removeTrailingPathSeparator } from '../../../../base/common/resources.js';
import { URI } from '../../../../base/common/uri.js';
import { IContextKey, IContextKeyService, RawContextKey } from '../../../../platform/contextkey/common/contextkey.js';
import { createDecorator } from '../../../../platform/instantiation/common/instantiation.js';
import { registerSingleton, InstantiationType } from '../../../../platform/instantiation/common/extensions.js';
import { IUriIdentityService } from '../../../../platform/uriIdentity/common/uriIdentity.js';
import { IWorkspaceContextService, IWorkspaceFolder } from '../../../../platform/workspace/common/workspace.js';
import { IStorageService, StorageScope, StorageTarget } from '../../../../platform/storage/common/storage.js';

export const ProjectFocusedContext = new RawContextKey<boolean>('aexusIdeProjectFocused', false);
export const ProjectForwardContext = new RawContextKey<boolean>('aexusIdeProjectCanGoForward', false);
export const ProjectPinnedContext = new RawContextKey<boolean>('aexusIdeProjectPinned', false);
export const IProjectNavigationService = createDecorator<IProjectNavigationService>('projectNavigationService');

export interface IProjectNavigationService {
	showsSessions(resource: URI): boolean;
	setShowSessions(resource: URI, show: boolean): void;
	readonly onDidChangeContents: Event<URI>;
	readonly _serviceBrand: undefined;
	readonly focusedProject: IWorkspaceFolder | undefined;
	readonly selectedProject: IWorkspaceFolder | undefined;
	readonly onDidChangeSelectedProject: Event<IWorkspaceFolder | undefined>;
	readonly codingAgentProjects: ReadonlyMap<string, URI>;
	readonly onDidBindCodingAgentProject: Event<{ extensionId: string; project: URI }>;
	bindCodingAgentProject(extensionId: string, projectUri?: URI): void;
	selectProject(resource: URI): void;
	readonly onDidChangeProject: Event<IWorkspaceFolder | undefined>;
	readonly orderedProjects: readonly IWorkspaceFolder[];
	readonly pinnedProjects: readonly IWorkspaceFolder[];
	readonly onDidChangeProjectOrder: Event<void>;
	isPinned(resource: URI): boolean;
	pinProjects(resources: readonly URI[]): void;
	unpinProjects(resources: readonly URI[]): void;
	togglePinProject(resource: URI): boolean;
	moveProjects(resources: readonly URI[], target: URI | undefined, after: boolean): void;
	moveProjectsToTop(resources: readonly URI[]): void;
	moveProjectsToBottom(resources: readonly URI[]): void;
	reorderProjects(resources: readonly URI[]): void;
	enterProject(resource: URI): void;
	goHome(): void;
	readonly canGoForward: boolean;
	goForward(): void;
}

export class ProjectNavigationService extends Disposable implements IProjectNavigationService {
	declare readonly _serviceBrand: undefined;
	private readonly contentsEmitter = this._register(new Emitter<URI>());
	readonly onDidChangeContents = this.contentsEmitter.event;

	private contentsKey(resource: URI): string {
		return 'aexus.projectSessions.' + this.uriIdentityService.extUri.getComparisonKey(resource);
	}

	showsSessions(resource: URI): boolean {
		return this.storageService.getBoolean(this.contentsKey(resource), StorageScope.WORKSPACE, false);
	}

	setShowSessions(resource: URI, show: boolean): void {
		this.storageService.store(this.contentsKey(resource), show, StorageScope.WORKSPACE, StorageTarget.MACHINE);
		this.contentsEmitter.fire(resource);
	}

	private focusedResource: URI | undefined;
	private selectedResource: URI | undefined;
	private forwardResource: URI | undefined;
	private readonly selectedEmitter = this._register(new Emitter<IWorkspaceFolder | undefined>());
	readonly onDidChangeSelectedProject = this.selectedEmitter.event;
	readonly codingAgentProjects: Map<string, URI>;
	private readonly bindingEmitter = this._register(new Emitter<{ extensionId: string; project: URI }>());
	readonly onDidBindCodingAgentProject = this.bindingEmitter.event;
	private readonly focusedContext: IContextKey<boolean>;
	private readonly forwardContext: IContextKey<boolean>;
	private readonly changeEmitter = this._register(new Emitter<IWorkspaceFolder | undefined>());
	readonly onDidChangeProject = this.changeEmitter.event;
	private readonly orderEmitter = this._register(new Emitter<void>());
	readonly onDidChangeProjectOrder = this.orderEmitter.event;
	private ordered: IWorkspaceFolder[];
	private pinnedKeys: Set<string>;

	constructor(
		@IWorkspaceContextService private readonly contextService: IWorkspaceContextService,
		@IUriIdentityService private readonly uriIdentityService: IUriIdentityService,
		@IContextKeyService contextKeyService: IContextKeyService,
		@IStorageService private readonly storageService: IStorageService,
	) {
		super();
		this.focusedContext = ProjectFocusedContext.bindTo(contextKeyService);
		this.forwardContext = ProjectForwardContext.bindTo(contextKeyService);
		const selected = storageService.get('aexus.ide.selectedProject', StorageScope.WORKSPACE);
		this.selectedResource = selected ? URI.parse(selected) : undefined;
		this.codingAgentProjects = new Map(storageService.getObject<[string, string][]>('aexus.ide.codingAgentProjects', StorageScope.WORKSPACE, []).map(([id, resource]) => [id, URI.parse(resource)]));
		const profilePinned = storageService.getObject<string[]>('aexus.ide.pinnedProjects', StorageScope.PROFILE);
		const workspaceLegacyPinned = profilePinned === undefined
			? storageService.getObject<string[]>('aexus.ide.pinnedProjects', StorageScope.WORKSPACE)
			: undefined;
		const rawPinned = profilePinned ?? workspaceLegacyPinned ?? [];
		this.pinnedKeys = new Set(Array.isArray(rawPinned) ? rawPinned.filter((key): key is string => typeof key === 'string' && key.length > 0) : []);
		if (Array.isArray(workspaceLegacyPinned) && workspaceLegacyPinned.length > 0) {
			this.savePinned();
			storageService.remove('aexus.ide.pinnedProjects', StorageScope.WORKSPACE);
		}
		this.ordered = this.sortProjects(storageService.getObject<string[]>('aexus.ide.projectOrder', StorageScope.WORKSPACE, []));
		this.prunePinnedKeys();
		if (!this.selectedProject && this.ordered.length === 1) { this.setSelectedProject(this.ordered[0]); }
		this._register(contextService.onDidChangeWorkspaceFolders(() => {
			this.ordered = this.sortProjects(this.ordered.map(folder => this.projectKey(folder.uri)));
			const activeKeys = new Set(this.ordered.map(folder => this.projectKey(folder.uri)));
			this.prunePinnedKeys(activeKeys);
			this.saveOrder();
			let prunedBindings = false;
			for (const [id, uri] of [...this.codingAgentProjects]) {
				if (!activeKeys.has(this.projectKey(uri))) {
					this.codingAgentProjects.delete(id);
					prunedBindings = true;
				}
			}
			if (prunedBindings) {
				this.storageService.store('aexus.ide.codingAgentProjects', JSON.stringify([...this.codingAgentProjects].map(([id, resource]) => [id, resource.toString()])), StorageScope.WORKSPACE, StorageTarget.MACHINE);
			}
			if (this.focusedResource && !this.focusedProject) {
				this.goHome();
			}
			if (this.forwardResource && !this.canGoForward) { this.forwardResource = undefined; this.forwardContext.set(false); }
			if (!this.selectedProject) {
				this.setSelectedProject(this.ordered.length === 1 ? this.ordered[0] : undefined);
			}
			this.orderEmitter.fire();
		}));
	}

	get orderedProjects(): readonly IWorkspaceFolder[] { return this.ordered; }

	get pinnedProjects(): readonly IWorkspaceFolder[] {
		return this.ordered.filter(folder => this.pinnedKeys.has(this.projectKey(folder.uri)));
	}

	isPinned(resource: URI): boolean {
		return this.pinnedKeys.has(this.projectKey(resource));
	}

	private projectKey(resource: URI): string { return this.uriIdentityService.extUri.getComparisonKey(removeTrailingPathSeparator(resource)); }

	private prunePinnedKeys(activeKeys?: Set<string>): void {
		const valid = activeKeys ?? new Set(this.contextService.getWorkspace().folders.map(folder => this.projectKey(folder.uri)));
		if (valid.size === 0) {
			return;
		}
		let changed = false;
		for (const key of [...this.pinnedKeys]) {
			if (!valid.has(key)) {
				this.pinnedKeys.delete(key);
				changed = true;
			}
		}
		if (changed) {
			this.savePinned();
		}
	}

	private sortProjects(order: string[]): IWorkspaceFolder[] {
		const positions = new Map(order.map((key, index) => [key, index]));
		const folders = [...this.contextService.getWorkspace().folders];
		const compareWithinGroup = (a: IWorkspaceFolder, b: IWorkspaceFolder) =>
			(positions.get(this.projectKey(a.uri)) ?? positions.size + a.index)
			- (positions.get(this.projectKey(b.uri)) ?? positions.size + b.index);
		const pinned = folders.filter(folder => this.pinnedKeys.has(this.projectKey(folder.uri))).sort(compareWithinGroup);
		const unpinned = folders.filter(folder => !this.pinnedKeys.has(this.projectKey(folder.uri))).sort(compareWithinGroup);
		return [...pinned, ...unpinned];
	}

	private partitionOrdered(list: readonly IWorkspaceFolder[]): IWorkspaceFolder[] {
		const pinned = list.filter(folder => this.pinnedKeys.has(this.projectKey(folder.uri)));
		const unpinned = list.filter(folder => !this.pinnedKeys.has(this.projectKey(folder.uri)));
		return [...pinned, ...unpinned];
	}

	private applyOrdered(next: IWorkspaceFolder[], forceFire = false): void {
		const partitioned = this.partitionOrdered(next);
		const orderChanged = partitioned.length !== this.ordered.length
			|| partitioned.some((folder, idx) => folder !== this.ordered[idx]);
		if (!orderChanged && !forceFire) {
			return;
		}
		this.ordered = partitioned;
		this.saveOrder();
		this.orderEmitter.fire();
	}

	pinProjects(resources: readonly URI[]): void {
		const targets = this.resolveOrderedTargets(resources);
		if (!targets.length) {
			return;
		}
		let pinChanged = false;
		const newlyPinned: IWorkspaceFolder[] = [];
		for (const folder of targets) {
			const key = this.projectKey(folder.uri);
			if (!this.pinnedKeys.has(key)) {
				this.pinnedKeys.add(key);
				newlyPinned.push(folder);
				pinChanged = true;
			}
		}
		if (!pinChanged) {
			return;
		}
		const newlyKeys = new Set(newlyPinned.map(folder => this.projectKey(folder.uri)));
		const existingPinned = this.ordered.filter(folder => !newlyKeys.has(this.projectKey(folder.uri)) && this.pinnedKeys.has(this.projectKey(folder.uri)));
		const remainingUnpinned = this.ordered.filter(folder => !this.pinnedKeys.has(this.projectKey(folder.uri)));
		this.savePinned();
		this.applyOrdered([...newlyPinned, ...existingPinned, ...remainingUnpinned], true);
	}

	unpinProjects(resources: readonly URI[]): void {
		const targets = this.resolveOrderedTargets(resources);
		if (!targets.length) {
			return;
		}
		let pinChanged = false;
		const unpinnedNow: IWorkspaceFolder[] = [];
		for (const folder of targets) {
			const key = this.projectKey(folder.uri);
			if (this.pinnedKeys.delete(key)) {
				unpinnedNow.push(folder);
				pinChanged = true;
			}
		}
		if (!pinChanged) {
			return;
		}
		const unpinnedKeys = new Set(unpinnedNow.map(folder => this.projectKey(folder.uri)));
		const stillPinned = this.ordered.filter(folder => this.pinnedKeys.has(this.projectKey(folder.uri)));
		const existingUnpinned = this.ordered.filter(folder => !this.pinnedKeys.has(this.projectKey(folder.uri)) && !unpinnedKeys.has(this.projectKey(folder.uri)));
		this.savePinned();
		this.applyOrdered([...stillPinned, ...unpinnedNow, ...existingUnpinned], true);
	}

	togglePinProject(resource: URI): boolean {
		if (this.isPinned(resource)) {
			this.unpinProjects([resource]);
			return false;
		}
		this.pinProjects([resource]);
		return this.isPinned(resource);
	}

	private resolveOrderedTargets(resources: readonly URI[]): IWorkspaceFolder[] {
		const byKey = new Map(this.ordered.map(folder => [this.projectKey(folder.uri), folder]));
		const seen = new Set<string>();
		const result: IWorkspaceFolder[] = [];
		for (const resource of resources) {
			const key = this.projectKey(resource);
			const folder = byKey.get(key);
			if (folder && !seen.has(key)) {
				seen.add(key);
				result.push(folder);
			}
		}
		return result;
	}

	moveProjects(resources: readonly URI[], target: URI | undefined, after: boolean): void {
		const keys = new Set(resources.map(resource => this.projectKey(resource)));
		const moving = this.ordered.filter(folder => keys.has(this.projectKey(folder.uri)));
		if (!moving.length || (target && keys.has(this.projectKey(target)))) {
			return;
		}
		const remaining = this.ordered.filter(folder => !keys.has(this.projectKey(folder.uri)));
		let index = target ? remaining.findIndex(folder => this.uriIdentityService.extUri.isEqual(folder.uri, target)) : remaining.length;
		if (index < 0) {
			return;
		}
		if (target && after) {
			index++;
		}
		remaining.splice(index, 0, ...moving);
		this.applyOrdered(remaining);
	}

	moveProjectsToTop(resources: readonly URI[]): void {
		const moving = this.resolveOrderedTargets(resources);
		if (!moving.length) {
			return;
		}
		const keys = new Set(moving.map(folder => this.projectKey(folder.uri)));
		const remaining = this.ordered.filter(folder => !keys.has(this.projectKey(folder.uri)));
		this.applyOrdered([...moving, ...remaining]);
	}

	moveProjectsToBottom(resources: readonly URI[]): void {
		const moving = this.resolveOrderedTargets(resources);
		if (!moving.length) {
			return;
		}
		const keys = new Set(moving.map(folder => this.projectKey(folder.uri)));
		const remaining = this.ordered.filter(folder => !keys.has(this.projectKey(folder.uri)));
		this.applyOrdered([...remaining, ...moving]);
	}

	reorderProjects(resources: readonly URI[]): void {
		const explicit = this.resolveOrderedTargets(resources);
		if (!explicit.length) {
			return;
		}
		const explicitKeys = new Set(explicit.map(folder => this.projectKey(folder.uri)));
		const tail = this.ordered.filter(folder => !explicitKeys.has(this.projectKey(folder.uri)));
		this.applyOrdered([...explicit, ...tail]);
	}

	private saveOrder(): void {
		this.storageService.store('aexus.ide.projectOrder', JSON.stringify(this.ordered.map(folder => this.projectKey(folder.uri))), StorageScope.WORKSPACE, StorageTarget.MACHINE);
	}

	private savePinned(): void {
		this.storageService.store('aexus.ide.pinnedProjects', JSON.stringify([...this.pinnedKeys]), StorageScope.PROFILE, StorageTarget.MACHINE);
	}

	get focusedProject(): IWorkspaceFolder | undefined {
		return this.focusedResource ? this.contextService.getWorkspace().folders.find(folder => this.uriIdentityService.extUri.isEqual(folder.uri, this.focusedResource)) : undefined;
	}

	get selectedProject(): IWorkspaceFolder | undefined {
		return this.focusedProject ?? this.contextService.getWorkspace().folders.find(folder => this.uriIdentityService.extUri.isEqual(folder.uri, this.selectedResource));
	}

	bindCodingAgentProject(extensionId: string, projectUri?: URI): void {
		const project = projectUri
			? this.contextService.getWorkspace().folders.find(folder => this.uriIdentityService.extUri.isEqual(folder.uri, projectUri))
			: this.selectedProject;
		extensionId = extensionId.toLowerCase();
		if (!project || this.uriIdentityService.extUri.isEqual(this.codingAgentProjects.get(extensionId), project.uri)) { return; }
		this.codingAgentProjects.set(extensionId, project.uri);
		this.storageService.store('aexus.ide.codingAgentProjects', JSON.stringify([...this.codingAgentProjects].map(([id, resource]) => [id, resource.toString()])), StorageScope.WORKSPACE, StorageTarget.MACHINE);
		this.bindingEmitter.fire({ extensionId, project: project.uri });
	}

	selectProject(resource: URI): void {
		const project = this.focusedProject ?? this.contextService.getWorkspace().folders
			.filter(folder => this.uriIdentityService.extUri.isEqualOrParent(resource, folder.uri))
			.sort((a, b) => b.uri.path.length - a.uri.path.length)[0];
		if (project) {
			this.setSelectedProject(project);
		}
	}

	private setSelectedProject(project: IWorkspaceFolder | undefined): void {
		if (this.uriIdentityService.extUri.isEqual(project?.uri, this.selectedResource)) {
			return;
		}
		this.selectedResource = project?.uri;
		this.storageService.store('aexus.ide.selectedProject', project?.uri.toString(), StorageScope.WORKSPACE, StorageTarget.MACHINE);
		this.selectedEmitter.fire(project);
	}

	enterProject(resource: URI): void {
		const project = this.contextService.getWorkspace().folders.find(folder => this.uriIdentityService.extUri.isEqual(folder.uri, removeTrailingPathSeparator(resource)));
		if (!project || this.uriIdentityService.extUri.isEqual(project.uri, this.focusedResource)) {
			return;
		}
		this.focusedResource = project.uri;
		this.forwardResource = undefined;
		this.forwardContext.set(false);
		this.setSelectedProject(project);
		this.focusedContext.set(true);
		this.changeEmitter.fire(project);
	}

	goHome(): void {
		if (!this.focusedResource) {
			return;
		}
		this.forwardResource = this.focusedResource;
		this.focusedResource = undefined;
		this.focusedContext.set(false);
		this.forwardContext.set(this.canGoForward);
		this.changeEmitter.fire(undefined);
	}

	get canGoForward(): boolean {
		return !this.focusedResource && !!this.forwardResource && this.ordered.some(project => this.uriIdentityService.extUri.isEqual(project.uri, this.forwardResource));
	}

	goForward(): void {
		if (this.canGoForward && this.forwardResource) { this.enterProject(this.forwardResource); }
	}
}

registerSingleton(IProjectNavigationService, ProjectNavigationService, InstantiationType.Delayed);
