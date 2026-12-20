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

/** Only the project sidebar owns this selection. A catalog refresh never adds sessions. */
export class AdeSessionSelection {
	constructor(private readonly storage: IStorageService) { }

	readonly onDidChange: Event<void> = (listener, thisArgs, disposables) => {
		const store = new DisposableStore();
		store.add(this.storage.onDidChangeValue(StorageScope.PROFILE, selectionKey, store)(() => listener.call(thisArgs)));
		if (Array.isArray(disposables)) { disposables.push(store); } else { disposables?.add(store); }
		return store;
	};

	private members(catalog: readonly IAdeEngineSession[]): Set<string> {
		const saved = readSnapshot(this.storage, selectionKey, latestSelection);
		if (saved) { return new Set(saved.members); }
		// Legacy root reordering assigned ranks to *all* siblings, including untouched history.
		// Only a real parent/child link or an explicit title identifies a curated conversation.
		const keys = new Set<string>();
		for (const [key, position] of Object.entries(readPositions(this.storage))) {
			if (position.parent) { keys.add(key); keys.add(position.parent); }
		}
		for (const session of catalog) {
			if (session.customLabel) { keys.add(session.resource.toString()); }
		}
		// The view may mount before the extension has supplied its first catalog.
		if (catalog.length) { this.save(keys); }
		return keys;
	}

	filter(catalog: readonly IAdeEngineSession[], selected = true): IAdeEngineSession[] {
		const keys = this.members(catalog);
		return catalog.filter(s => keys.has(s.resource.toString()) === selected);
	}

	// Projects without an existing outline show their catalog when the user
	// explicitly switches that root to sessions. This never imports history.
	forExplorer(catalog: readonly IAdeEngineSession[], enabled: (project: URI) => boolean): IAdeEngineSession[] {
		const keys = this.members(catalog);
		const curated = new Set(catalog.filter(s => keys.has(s.resource.toString())).map(s => s.projectUri.toString()));
		const hidden = new Set(readSnapshot(this.storage, selectionKey, latestSelection)?.hidden);
		return catalog.filter(s => keys.has(s.resource.toString()) ||
			(!curated.has(s.projectUri.toString()) && enabled(s.projectUri) && !hidden.has(s.resource.toString())));
	}

	has(resource: URI): boolean {
		return this.members([]).has(resource.toString());
	}

	add(sessions: readonly IAdeEngineSession[]): void {
		const keys = this.members(sessions);
		const previous = keys.size;
		for (const session of sessions) { keys.add(session.resource.toString()); }
		if (keys.size !== previous) { this.save(keys); }
	}

	remove(resource: URI, hide = false): void {
		const keys = this.members([]);
		if (keys.delete(resource.toString()) || hide) { this.save(keys, hide ? resource : undefined); }
	}

	private save(keys: Set<string>, hide?: URI): void {
		const revision = Math.max(Date.now(), (latestSelection.get(this.storage)?.revision ?? 0) + 1);
		const hidden = new Set(readSnapshot(this.storage, selectionKey, latestSelection)?.hidden);
		if (hide) { hidden.add(hide.toString()); }
		const snapshot = { revision, members: [...keys], hidden: [...hidden].filter(key => !keys.has(key)) };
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

	constructor(
		catalog: readonly IAdeEngineSession[],
		private readonly storage: IStorageService,
		private readonly identity: IUriIdentityService,
	) {
		this.positions = { ...readPositions(storage) };
		for (const session of catalog) {
			const key = session.resource.toString();
			this.nodes.set(key, { key, session, children: [], collapsed: !!this.positions[key]?.collapsed });
		}
		for (const node of this.nodes.values()) {
			const parent = this.nodes.get(this.positions[node.key]?.parent ?? '');
			if (parent && this.canMove(node.key, parent.key)) {
				node.parent = parent;
				parent.children.push(node);
			} else {
				// A missing/deleted parent must never hide its children.
				const project = this.identity.extUri.getComparisonKey(node.session.projectUri);
				if (!this.roots.has(project)) { this.roots.set(project, []); }
				this.roots.get(project)!.push(node);
			}
		}
		const rank = (node: SessionNode) => this.positions[node.key]?.order ?? Number.MAX_SAFE_INTEGER;
		const compare = (a: SessionNode, b: SessionNode) =>
			rank(a) - rank(b) || (b.session.updated ?? 0) - (a.session.updated ?? 0);
		for (const siblings of this.roots.values()) { siblings.sort(compare); }
		for (const node of this.nodes.values()) { node.children.sort(compare); }
	}

	get(key: string): SessionNode {
		const node = this.nodes.get(key);
		if (!node) { throw new Error('Unknown session. Use session tree.'); }
		return node;
	}

	forProject(uri: URI): SessionNode[] {
		return this.roots.get(this.identity.extUri.getComparisonKey(uri)) ?? [];
	}

	rows(project?: URI) {
		const rows: { node: SessionNode; depth: number }[] = [];
		const visit = (node: SessionNode, depth: number) => {
			rows.push({ node, depth });
			for (const child of node.children) { visit(child, depth + 1); }
		};
		for (const root of project ? this.forProject(project) : [...this.roots.values()].flat()) { visit(root, 0); }
		return rows;
	}

	canMove(source: string, target: string): boolean {
		const node = this.nodes.get(source);
		let dest = this.nodes.get(target);
		if (!node || !dest || !this.identity.extUri.isEqual(node.session.projectUri, dest.session.projectUri)) { return false; }
		while (dest) {
			if (dest === node) { return false; }
			dest = dest.parent;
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
		const previous = node.parent?.children ?? this.forProject(node.session.projectUri);
		previous.splice(previous.indexOf(node), 1);
		node.parent = parent;
		const siblings = parent?.children ?? this.forProject(node.session.projectUri);
		const index = dest && placement !== 'inside' ? siblings.indexOf(dest) + Number(placement === 'after') : siblings.length;
		siblings.splice(index, 0, node);
		siblings.forEach((child, order) => {
			this.positions[child.key] = { parent: parent?.key, order, collapsed: child.collapsed };
		});
		for (let ancestor = parent; ancestor; ancestor = ancestor.parent) {
			ancestor.collapsed = false;
			if (this.positions[ancestor.key]?.collapsed) { this.positions[ancestor.key] = { ...this.positions[ancestor.key], collapsed: false }; }
		}
		this.save();
	}

	setCollapsed(key: string, collapsed: boolean): void {
		const node = this.get(key);
		if (node.collapsed === collapsed) { return; }
		node.collapsed = collapsed;
		this.positions[key] = { ...this.positions[key], collapsed };
		this.save();
	}

	private save(): void {
		const previous = latestOutline.get(this.storage);
		const revision = Math.max(Date.now(), (previous?.revision ?? 0) + 1);
		const snapshot = { revision, positions: { ...this.positions } };
		latestOutline.set(this.storage, snapshot);
		this.storage.store(ADE_SESSION_TREE_KEY, snapshot, StorageScope.PROFILE, StorageTarget.MACHINE);
	}
}
