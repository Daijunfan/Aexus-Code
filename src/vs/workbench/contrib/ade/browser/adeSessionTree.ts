/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { Event } from '../../../../base/common/event.js';
import { DisposableStore } from '../../../../base/common/lifecycle.js';
import { URI } from '../../../../base/common/uri.js';
import { IStorageService, StorageScope, StorageTarget } from '../../../../platform/storage/common/storage.js';
import { IUriIdentityService } from '../../../../platform/uriIdentity/common/uriIdentity.js';
import type { IAdeEngineSession } from './adeSessionsService.js';

export const ADE_SESSION_TREE_KEY = 'aexus.ade.sessionTree.v2';
const selectionKey = 'aexus.ade.sessionSelection.v1';
export type SessionPlacement = 'inside' | 'before' | 'after';

interface Position {
	parent?: string;
	order?: number;
	collapsed?: boolean;
}

interface OutlineSnapshot {
	revision: number;
	positions: Record<string, Position>;
}

interface SelectionSnapshot {
	revision: number;
	members: string[];
	hidden?: string[];
	curatedProjects?: string[];
}

// Profile storage echoes writes back asynchronously. While adding successive
// children, an earlier echo must not replace the last move in this window.
const latestOutline = new WeakMap<IStorageService, OutlineSnapshot>();
const latestSelection = new WeakMap<IStorageService, SelectionSnapshot>();

function readSnapshot<T extends { revision: number }>(storage: IStorageService, key: string, cache: WeakMap<IStorageService, T>): T | undefined {
	const saved = storage.getObject<T>(key, StorageScope.PROFILE);
	const local = cache.get(storage);
	if (local && local.revision > (saved?.revision ?? 0)) { return local; }
	if (saved) { cache.set(storage, saved); }
	return saved;
}

function readPositions(storage: IStorageService): Record<string, Position> {
	return readSnapshot(storage, ADE_SESSION_TREE_KEY, latestOutline)?.positions
		?? storage.getObject('aexus.ade.sessionTree.v1', StorageScope.PROFILE, {});
}

function savePositions(storage: IStorageService, positions: Record<string, Position>): number {
	const revision = Math.max(Date.now(), (latestOutline.get(storage)?.revision ?? 0) + 1);
	const snapshot = { revision, positions: { ...positions } };
	latestOutline.set(storage, snapshot);
	storage.store(ADE_SESSION_TREE_KEY, snapshot, StorageScope.PROFILE, StorageTarget.MACHINE);
	return revision;
}

/** Only the project sidebar owns this selection. A catalog refresh never adds sessions. */
export class AdeSessionSelection {
	constructor(private readonly storage: IStorageService) { }

	readonly onDidChange: Event<void> = (listener, thisArgs, disposables) => {
		const store = new DisposableStore();
		store.add(this.storage.onDidChangeValue(StorageScope.PROFILE, selectionKey, store)(() => listener.call(thisArgs)));
		if (Array.isArray(disposables)) { disposables.push(store); } else { disposables?.add(store); }
		return store;
	};

	private members(catalog: readonly IAdeEngineSession[], add = false) {
		const saved = readSnapshot(this.storage, selectionKey, latestSelection);
		const keys = new Set(saved?.members);
		if (!saved) {
			// Legacy root reordering assigned ranks to *all* siblings, including untouched history.
			// Only a real parent/child link or an explicit title identifies a curated conversation.
			for (const [key, position] of Object.entries(readPositions(this.storage))) {
				if (position.parent) { keys.add(key); keys.add(position.parent); }
			}
		}
		const curated = new Set(saved?.curatedProjects);
		for (const session of catalog) {
			const key = session.resource.toString();
			if (add || (!saved && session.customLabel)) { keys.add(key); }
			if (keys.has(key)) { curated.add(session.projectUri.toString()); }
		}
		// The view may mount before the extension has supplied its first catalog.
		if (catalog.length && (!saved || keys.size !== saved.members.length || curated.size !== (saved.curatedProjects?.length ?? 0))) {
			this.save(keys, curated);
		}
		return { keys, curated };
	}

	filter(catalog: readonly IAdeEngineSession[], selected = true): IAdeEngineSession[] {
		const { keys } = this.members(catalog);
		return catalog.filter(s => keys.has(s.resource.toString()) === selected);
	}

	// Projects without an existing outline show their catalog when the user
	// explicitly switches that root to sessions. This never imports history.
	forExplorer(catalog: readonly IAdeEngineSession[], enabled: (project: URI) => boolean): IAdeEngineSession[] {
		const { keys, curated } = this.members(catalog);
		const hidden = new Set(latestSelection.get(this.storage)?.hidden);
		return catalog.filter(s => keys.has(s.resource.toString()) ||
			(!curated.has(s.projectUri.toString()) && enabled(s.projectUri) && !hidden.has(s.resource.toString())));
	}

	has(resource: URI): boolean {
		return this.members([]).keys.has(resource.toString());
	}

	add(sessions: readonly IAdeEngineSession[]): void {
		this.members(sessions, true);
	}

	remove(resource: URI, hide = false): void {
		const { keys, curated } = this.members([]);
		if (keys.delete(resource.toString()) || hide || latestSelection.get(this.storage)?.hidden?.includes(resource.toString())) {
			this.save(keys, curated, resource, hide);
		}
	}

	private save(keys: Set<string>, curated: Set<string>, removed?: URI, hide = false): void {
		const revision = Math.max(Date.now(), (latestSelection.get(this.storage)?.revision ?? 0) + 1);
		const hidden = new Set(readSnapshot(this.storage, selectionKey, latestSelection)?.hidden);
		if (removed) {
			if (hide) { hidden.add(removed.toString()); }
			else { hidden.delete(removed.toString()); }
		}
		const snapshot = { revision, members: [...keys], curatedProjects: [...curated], hidden: [...hidden].filter(key => !keys.has(key)) };
		latestSelection.set(this.storage, snapshot);
		this.storage.store(selectionKey, snapshot, StorageScope.PROFILE, StorageTarget.MACHINE);
	}
}

export interface SessionNode {
	readonly key: string;
	readonly session: IAdeEngineSession;
	readonly children: SessionNode[];
	parent?: SessionNode;
	collapsed: boolean;
}

// This outline only stores presentation metadata. Engine parentResource is unrelated.
export class AdeSessionTree {
	private readonly positions: Record<string, Position>;
	private readonly nodes = new Map<string, SessionNode>();
	private readonly roots = new Map<string, SessionNode[]>();
	private readonly sortedFolders: readonly URI[];
	private readonly compareNodes: (a: SessionNode, b: SessionNode) => number;

	static purgeDeleted(deletedKey: string, storage: IStorageService): void {
		const positions = { ...readPositions(storage) };
		const children = Object.keys(positions).filter(key => positions[key].parent === deletedKey);
		if (!positions[deletedKey] && !children.length) { return; }

		let formerParent = positions[deletedKey]?.parent;
		const visiting = new Set([deletedKey]);
		for (let key = formerParent; key; key = positions[key]?.parent) {
			if (visiting.has(key)) { formerParent = undefined; break; }
			visiting.add(key);
		}
		for (const child of children) {
			positions[child] = { ...positions[child], parent: formerParent };
		}
		if (formerParent && positions[formerParent]?.collapsed) {
			positions[formerParent] = { ...positions[formerParent], collapsed: false };
		}
		delete positions[deletedKey];
		savePositions(storage, positions);
	}

	constructor(
		catalog: readonly IAdeEngineSession[],
		private readonly storage: IStorageService,
		private readonly identity: IUriIdentityService,
		projectFolders?: readonly URI[],
		private readonly normalizeUri: (uri: URI) => URI = uri => uri,
	) {
		this.sortedFolders = [...(projectFolders ?? [])]
			.map(uri => this.normalizeUri(uri))
			.sort((a, b) => b.path.length - a.path.length);
		this.positions = { ...readPositions(storage) };
		// Break one edge per corrupt cycle, including paths through hidden sessions.
		const visited = new Set<string>();
		for (const key of Object.keys(this.positions)) {
			if (visited.has(key)) { continue; }
			const visiting = new Set<string>();
			let current: string | undefined = key;
			while (current && !visited.has(current)) {
				visited.add(current);
				visiting.add(current);
				current = this.positions[current]?.parent;
			}
			if (current && visiting.has(current)) {
				this.positions[current] = { ...this.positions[current], parent: undefined };
			}
		}
		for (const session of catalog) {
			const key = session.resource.toString();
			this.nodes.set(key, { key, session, children: [], collapsed: !!this.positions[key]?.collapsed });
		}
		for (const node of this.nodes.values()) {
			const parent = this.nodes.get(this.positions[node.key]?.parent ?? '');
			if (parent && this.sameProjectScope(node.session.projectUri, parent.session.projectUri)) {
				node.parent = parent;
				parent.children.push(node);
			} else {
				// A missing/deleted parent must never hide its children.
				const project = this.rootBucketKey(node.session.projectUri);
				if (!this.roots.has(project)) { this.roots.set(project, []); }
				this.roots.get(project)!.push(node);
			}
		}
		const rank = (node: SessionNode) => this.positions[node.key]?.order ?? Number.MAX_SAFE_INTEGER;
		this.compareNodes = (a: SessionNode, b: SessionNode) =>
			rank(a) - rank(b) || (b.session.updated ?? 0) - (a.session.updated ?? 0);
		for (const siblings of this.roots.values()) { siblings.sort(this.compareNodes); }
		for (const node of this.nodes.values()) { node.children.sort(this.compareNodes); }
	}

	private isEqualOrParentProject(candidate: URI, parent: URI): boolean {
		const normCandidate = this.normalizeUri(candidate);
		const normParent = this.normalizeUri(parent);
		return normCandidate.scheme === normParent.scheme && this.identity.extUri.isEqualOrParent(normCandidate, normParent);
	}

	private resolveProjectFolder(uri: URI): URI {
		const normalized = this.normalizeUri(uri);
		for (const folder of this.sortedFolders) {
			if (this.isEqualOrParentProject(normalized, folder)) {
				return folder;
			}
		}
		return normalized;
	}

	private rootBucketKey(projectUri: URI): string {
		return this.identity.extUri.getComparisonKey(this.resolveProjectFolder(projectUri));
	}

	private sameProjectScope(a: URI, b: URI): boolean {
		const resolvedA = this.resolveProjectFolder(a);
		const resolvedB = this.resolveProjectFolder(b);
		if (this.identity.extUri.isEqual(resolvedA, resolvedB)) {
			return true;
		}
		return !this.sortedFolders.length && (this.isEqualOrParentProject(resolvedA, resolvedB) || this.isEqualOrParentProject(resolvedB, resolvedA));
	}

	get(key: string): SessionNode {
		const node = this.nodes.get(key);
		if (!node) { throw new Error('Unknown session. Use session tree.'); }
		return node;
	}

	forProject(uri: URI): SessionNode[] {
		if (this.sortedFolders.length) {
			return this.roots.get(this.rootBucketKey(uri)) ?? [];
		}
		const exactKey = this.identity.extUri.getComparisonKey(this.normalizeUri(uri));
		const matched: SessionNode[] = [];
		let hasNonExactMatch = false;
		for (const [bucketKey, nodes] of this.roots.entries()) {
			for (const node of nodes) {
				if (this.isEqualOrParentProject(node.session.projectUri, uri)) {
					matched.push(node);
					if (bucketKey !== exactKey) {
						hasNonExactMatch = true;
					}
				}
			}
		}
		if (!hasNonExactMatch) {
			return this.roots.get(exactKey) ?? [];
		}
		return matched.sort(this.compareNodes);
	}

	rows(scope?: URI | SessionNode) {
		const rows: { node: SessionNode; depth: number }[] = [];
		const visit = (node: SessionNode, depth: number) => {
			rows.push({ node, depth });
			for (const child of node.children) { visit(child, depth + 1); }
		};
		if (scope && !URI.isUri(scope)) {
			for (const child of scope.children) { visit(child, 1); }
		} else {
			for (const root of scope ? this.forProject(scope) : [...this.roots.values()].flat()) { visit(root, 0); }
		}
		return rows;
	}

	canMove(source: string, target: string): boolean {
		const node = this.nodes.get(source);
		const dest = this.nodes.get(target);
		if (!node || !dest || !this.sameProjectScope(node.session.projectUri, dest.session.projectUri)) { return false; }
		for (let key: string | undefined = target; key; key = this.positions[key]?.parent) {
			if (key === source) { return false; }
		}
		return true;
	}

	move(source: string, target: string | undefined, placement: SessionPlacement): void {
		const node = this.get(source);
		const dest = target === undefined ? undefined : this.get(target);
		if (dest && !this.canMove(source, dest.key)) {
			throw new Error('Choose a session in the same project outside this subtree.');
		}
		const parent = placement === 'inside' ? dest : dest?.parent;
		const rootListFor = (uri: URI): SessionNode[] => {
			const key = this.rootBucketKey(uri);
			let list = this.roots.get(key);
			if (!list) {
				list = [];
				this.roots.set(key, list);
			}
			return list;
		};
		const previous = node.parent?.children ?? rootListFor(node.session.projectUri);
		const prevIdx = previous.indexOf(node);
		if (prevIdx >= 0) { previous.splice(prevIdx, 1); }
		node.parent = parent;
		const siblings = parent?.children ?? rootListFor(dest && placement !== 'inside' ? dest.session.projectUri : node.session.projectUri);
		const index = dest && placement !== 'inside' ? siblings.indexOf(dest) + Number(placement === 'after') : siblings.length;
		siblings.splice(index, 0, node);
		siblings.forEach((child, order) => {
			this.positions[child.key] = { parent: parent?.key, order, collapsed: child.collapsed };
		});
		for (let ancestor = parent; ancestor; ancestor = ancestor.parent) {
			ancestor.collapsed = false;
			if (this.positions[ancestor.key]?.collapsed) { this.positions[ancestor.key] = { ...this.positions[ancestor.key], collapsed: false }; }
		}
		savePositions(this.storage, this.positions);
	}

	setCollapsed(key: string, collapsed: boolean): number | undefined {
		const node = this.get(key);
		if (node.collapsed === collapsed) { return; }
		node.collapsed = collapsed;
		this.positions[key] = { ...this.positions[key], collapsed };
		return savePositions(this.storage, this.positions);
	}
}
