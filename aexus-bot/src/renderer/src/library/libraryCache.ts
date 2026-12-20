import type { AssetInfo, AssetNode, AssetTree } from '../../../shared/asset-schema';
import type { ChannelView } from '../../../shared/channels';
import type { ChatGroupView } from '../../../shared/chat-groups';
import type { CloudHost } from '../../../shared/remote';
import { affectsMembers } from '../../../shared/store-changes';
import { api } from '../api';
import { defaultSortDir, type FolderSort, type FolderSortDir } from './libraryTypes';

export type LibraryCatalogSnapshot = {
  tree: AssetTree | null;
  cloudHosts: CloudHost[];
  chatGroups: ChatGroupView[];
  channels: ChannelView[];
  fetchedAt: number;
};

export type LibraryFolderSnapshot = {
  key: string;
  folderId: string;
  sort: FolderSort;
  hidden: boolean;
  entries: AssetNode[];
  nextOffset: number | null;
  fetchedAt: number;
};

export type CachedAssetInfoEntry = {
  info: AssetInfo;
  cachedAt: number;
};

const MAX_FOLDER_CACHE = 48;
const MAX_ASSET_INFO_CACHE = 200;
const CATALOG_TTL_MS = 10_000;
const LIBRARY_PREFS_STORAGE_KEY = 'aexus.library.prefs.v1';

export type LibraryUserPrefs = {
  viewMode: 'grid' | 'list';
  folderSort: FolderSort;
  folderSortDir: FolderSortDir;
  showHidden: boolean;
  sidebarWidth: number;
  sidebarCollapsed: boolean;
};

export function loadLibraryPrefs(): LibraryUserPrefs {
  const defaults: LibraryUserPrefs = {
    viewMode: 'grid',
    folderSort: 'name',
    folderSortDir: 'asc',
    showHidden: false,
    sidebarWidth: 248,
    sidebarCollapsed: false,
  };
  try {
    const raw = localStorage.getItem(LIBRARY_PREFS_STORAGE_KEY);
    if (!raw) return defaults;
    const parsed = JSON.parse(raw) as Partial<LibraryUserPrefs>;
    const folderSort: FolderSort =
      parsed.folderSort === 'modified' || parsed.folderSort === 'size' ? parsed.folderSort : 'name';
    const folderSortDir: FolderSortDir =
      parsed.folderSortDir === 'asc' || parsed.folderSortDir === 'desc'
        ? parsed.folderSortDir
        : defaultSortDir(folderSort);
    return {
      viewMode: parsed.viewMode === 'list' ? 'list' : 'grid',
      folderSort,
      folderSortDir,
      showHidden: Boolean(parsed.showHidden),
      sidebarWidth:
        typeof parsed.sidebarWidth === 'number' && Number.isFinite(parsed.sidebarWidth)
          ? Math.max(210, Math.min(360, Math.round(parsed.sidebarWidth)))
          : 248,
      sidebarCollapsed: Boolean(parsed.sidebarCollapsed),
    };
  } catch {
    return defaults;
  }
}

export function saveLibraryPrefs(patch: Partial<LibraryUserPrefs>): void {
  try {
    const next = { ...loadLibraryPrefs(), ...patch };
    localStorage.setItem(LIBRARY_PREFS_STORAGE_KEY, JSON.stringify(next));
  } catch {
    /* localStorage may be unavailable in restricted contexts */
  }
}

const inspectorPrefillCache = new Map<string, { content: string; at: number }>();

export function rememberInspectorPrefill(assetRoot: string, path: string, content: string): void {
  const key = `${assetRoot}\0${path}`;
  inspectorPrefillCache.set(key, { content, at: Date.now() });
  while (inspectorPrefillCache.size > 12) {
    const oldest = inspectorPrefillCache.keys().next().value;
    if (oldest === undefined) break;
    inspectorPrefillCache.delete(oldest);
  }
}

export function consumeInspectorPrefill(assetRoot: string, path: string): string | null {
  const key = `${assetRoot}\0${path}`;
  const hit = inspectorPrefillCache.get(key);
  if (!hit) return null;
  inspectorPrefillCache.delete(key);
  if (Date.now() - hit.at > 15_000) return null;
  return hit.content;
}

let cachedSnapshot: LibraryCatalogSnapshot | null = null;
let inflight: Promise<LibraryCatalogSnapshot> | null = null;
let catalogReqSeq = 0;
let invalidationEpoch = 0;

const folderCache = new Map<string, LibraryFolderSnapshot>();
const assetInfoCache = new Map<string, CachedAssetInfoEntry>();
const assetInfoInFlight = new Map<string, Promise<AssetInfo | null>>();
const assetRootWorkspaceCache = new Map<string, string>();

function mergeCache(
  patch: Partial<LibraryCatalogSnapshot>,
  fetchedAt = Date.now(),
): LibraryCatalogSnapshot {
  const next: LibraryCatalogSnapshot = {
    tree: patch.tree !== undefined ? patch.tree : (cachedSnapshot?.tree ?? null),
    cloudHosts: patch.cloudHosts !== undefined ? patch.cloudHosts : (cachedSnapshot?.cloudHosts ?? []),
    chatGroups: patch.chatGroups !== undefined ? patch.chatGroups : (cachedSnapshot?.chatGroups ?? []),
    channels: patch.channels !== undefined ? patch.channels : (cachedSnapshot?.channels ?? []),
    fetchedAt,
  };
  cachedSnapshot = next;
  return next;
}

export function getLibraryCatalogInvalidationEpoch(): number {
  return invalidationEpoch;
}

export function peekLibraryCatalogCache(): LibraryCatalogSnapshot | null {
  return cachedSnapshot;
}

export function invalidateLibraryCatalogCache(): void {
  invalidationEpoch += 1;
  catalogReqSeq += 1;
  inflight = null;
  if (cachedSnapshot) {
    cachedSnapshot = { ...cachedSnapshot, fetchedAt: 0 };
  }
}

export function clearLibraryCatalogCache(): void {
  invalidationEpoch += 1;
  catalogReqSeq += 1;
  inflight = null;
  cachedSnapshot = null;
}

export function patchLibraryCatalogCache(
  patch: Partial<Pick<LibraryCatalogSnapshot, 'tree' | 'cloudHosts' | 'chatGroups' | 'channels'>>,
): void {
  if (!cachedSnapshot) return;
  mergeCache(patch, cachedSnapshot.fetchedAt);
}

export function fetchLibraryCatalog(
  force = false,
  onPartial?: (snap: LibraryCatalogSnapshot) => void,
): Promise<LibraryCatalogSnapshot> {
  if (!force && cachedSnapshot?.tree && Date.now() - cachedSnapshot.fetchedAt < CATALOG_TTL_MS) {
    return Promise.resolve(cachedSnapshot);
  }
  if (!force && inflight) return inflight;
  const seq = ++catalogReqSeq;
  const startEpoch = invalidationEpoch;
  const applyPatch = (patch: Partial<LibraryCatalogSnapshot>) => {
    if (seq !== catalogReqSeq || invalidationEpoch !== startEpoch) return;
    const snap = mergeCache(patch, 0);
    onPartial?.(snap);
  };
  const pTree = api
    .call<AssetTree>('assets.tree', {})
    .then((tree) => {
      if (tree) applyPatch({ tree });
      return tree;
    })
    .catch(() => null);
  const pHosts = api
    .call<CloudHost[]>('host.list', {})
    .then((hostsRes) => {
      const cloudHosts = Array.isArray(hostsRes) ? hostsRes : [];
      applyPatch({ cloudHosts });
      return cloudHosts;
    })
    .catch((): CloudHost[] => []);
  const pGroups = api
    .call<ChatGroupView[]>('chat.list', {})
    .then((groupsRes) => {
      const chatGroups = Array.isArray(groupsRes) ? groupsRes : [];
      applyPatch({ chatGroups });
      return chatGroups;
    })
    .catch((): ChatGroupView[] => []);
  const pChannels: Promise<ChannelView[]> = Promise.resolve([]);

  const req: Promise<LibraryCatalogSnapshot> = Promise.all([pTree, pHosts, pGroups, pChannels])
    .then(([tree, cloudHosts, chatGroups, channels]): LibraryCatalogSnapshot | Promise<LibraryCatalogSnapshot> => {
      if (seq !== catalogReqSeq || invalidationEpoch !== startEpoch) {
        if (inflight && inflight !== req) return inflight;
        if (cachedSnapshot) return cachedSnapshot;
        return {
          tree: null,
          cloudHosts: [],
          chatGroups: [],
          channels: [],
          fetchedAt: 0,
        };
      }
      return mergeCache(
        {
          ...(tree ? { tree } : {}),
          cloudHosts,
          chatGroups,
          channels,
        },
        Boolean(tree) ? Date.now() : 0,
      );
    })
    .finally(() => {
      if (inflight === req) inflight = null;
    });
  inflight = req;
  return req;
}

export function prewarmLibraryCatalog(): Promise<void> {
  if (cachedSnapshot?.tree && Date.now() - cachedSnapshot.fetchedAt < 15_000) {
    return Promise.resolve();
  }
  return fetchLibraryCatalog().then(() => undefined);
}

export function folderCacheKey(folderId: string, sort: FolderSort, hidden: boolean): string {
  return `${folderId}::${sort}::${hidden ? '1' : '0'}`;
}

export function peekLibraryFolderCache(
  folderId: string,
  sort: FolderSort,
  hidden: boolean,
): LibraryFolderSnapshot | null {
  const key = folderCacheKey(folderId, sort, hidden);
  const hit = folderCache.get(key);
  if (!hit) return null;
  folderCache.delete(key);
  folderCache.set(key, hit);
  return hit;
}

export function setLibraryFolderCache(
  folderId: string,
  sort: FolderSort,
  hidden: boolean,
  entries: AssetNode[],
  nextOffset: number | null,
): LibraryFolderSnapshot {
  const key = folderCacheKey(folderId, sort, hidden);
  const snap: LibraryFolderSnapshot = {
    key,
    folderId,
    sort,
    hidden,
    entries,
    nextOffset,
    fetchedAt: Date.now(),
  };
  if (folderCache.has(key)) folderCache.delete(key);
  folderCache.set(key, snap);
  while (folderCache.size > MAX_FOLDER_CACHE) {
    const oldest = folderCache.keys().next().value;
    if (oldest === undefined) break;
    folderCache.delete(oldest);
  }
  return snap;
}

export function invalidateLibraryFolderCache(folderPrefix?: string): void {
  if (!folderPrefix) {
    folderCache.clear();
    return;
  }
  for (const [key, snap] of folderCache) {
    if (
      snap.folderId === folderPrefix ||
      snap.folderId.startsWith(`${folderPrefix}|`) ||
      snap.folderId.startsWith(`${folderPrefix}/`)
    ) {
      folderCache.delete(key);
    }
  }
}

export function invalidateLibraryAssetRoot(assetRoot: string): void {
  if (!assetRoot) return;
  const root = assetRoot.split('|')[0];
  for (const [key, snap] of folderCache) {
    if (snap.folderId === root || snap.folderId.startsWith(`${root}|`)) {
      folderCache.delete(key);
    }
  }
  for (const key of assetInfoCache.keys()) {
    if (key.startsWith(`${root}|`)) {
      assetInfoCache.delete(key);
    }
  }
}

export function invalidateLibraryChannelFolders(): void {
  for (const [key, snap] of folderCache) {
    if (snap.folderId.startsWith('channel:') || snap.folderId.startsWith('published:channel:')) {
      folderCache.delete(key);
    }
  }
}

export function invalidateLibraryHostFolders(): void {
  for (const [key, snap] of folderCache) {
    if (snap.folderId.startsWith('host:')) {
      folderCache.delete(key);
    }
  }
  for (const key of assetInfoCache.keys()) {
    if (key.startsWith('host:')) assetInfoCache.delete(key);
  }
}

export function clearLibraryWorkspaceCaches(): void {
  assetRootWorkspaceCache.clear();
  assetInfoCache.clear();
}

export function entriesShallowEqual(a: AssetNode[], b: AssetNode[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i];
    const y = b[i];
    if (
      x.id !== y.id ||
      x.name !== y.name ||
      x.bytes !== y.bytes ||
      x.modifiedAt !== y.modifiedAt ||
      x.fileCount !== y.fileCount ||
      x.directory !== y.directory ||
      x.readOnly !== y.readOnly ||
      x.available !== y.available
    ) {
      return false;
    }
  }
  return true;
}

export function joinWorkspacePath(workspace: string, relPath: string): string {
  const base = workspace.replace(/[\\/]+$/, '');
  const rel = relPath.replace(/^[\\/]+/, '');
  return base ? `${base}/${rel}` : rel;
}

function assetInfoKey(id: string, bytes?: number, modifiedAt?: number | string): string {
  return `${id}|${bytes ?? 0}|${modifiedAt ?? 0}`;
}

export function peekAssetInfoCache(
  id: string,
  bytes?: number,
  modifiedAt?: number | string,
): CachedAssetInfoEntry | null {
  const key = assetInfoKey(id, bytes, modifiedAt);
  const hit = assetInfoCache.get(key);
  if (!hit) return null;
  assetInfoCache.delete(key);
  assetInfoCache.set(key, hit);
  return hit;
}

export function rememberAssetInfo(
  id: string,
  info: AssetInfo,
  bytes?: number,
  modifiedAt?: number | string,
): void {
  const key = assetInfoKey(id, bytes, modifiedAt);
  if (assetInfoCache.has(key)) assetInfoCache.delete(key);
  assetInfoCache.set(key, { info, cachedAt: Date.now() });
  while (assetInfoCache.size > MAX_ASSET_INFO_CACHE) {
    const oldest = assetInfoCache.keys().next().value;
    if (oldest === undefined) break;
    assetInfoCache.delete(oldest);
  }
  const assetRoot = id.split('|')[0];
  if (
    assetRoot &&
    info.verified === 'local' &&
    info.host?.kind !== 'remote' &&
    info.workspacePath &&
    !assetRoot.startsWith('host:') &&
    !assetRoot.startsWith('published:')
  ) {
    assetRootWorkspaceCache.set(assetRoot, info.workspacePath);
  }
}

export function peekAssetRootWorkspace(assetRoot: string): string | null {
  if (!assetRoot || assetRoot.startsWith('host:') || assetRoot.startsWith('published:')) {
    return null;
  }
  return assetRootWorkspaceCache.get(assetRoot) ?? null;
}

export function fetchAssetInfoCached(
  id: string,
  bytes?: number,
  modifiedAt?: number | string,
  forceRefresh = false,
): Promise<AssetInfo | null> {
  if (!forceRefresh) {
    const hit = peekAssetInfoCache(id, bytes, modifiedAt);
    if (hit) return Promise.resolve(hit.info);
  }
  const key = assetInfoKey(id, bytes, modifiedAt);
  const running = assetInfoInFlight.get(key);
  if (running) return running;
  const req = api
    .call<AssetInfo>('assets.info', { id })
    .then((info) => {
      if (info) rememberAssetInfo(id, info, bytes, modifiedAt);
      return info ?? null;
    })
    .catch(() => null)
    .finally(() => {
      if (assetInfoInFlight.get(key) === req) assetInfoInFlight.delete(key);
    });
  assetInfoInFlight.set(key, req);
  return req;
}

let catalogEventUnsubscribe: (() => void) | null = null;

export function ensureLibraryCacheSubscriptions(): void {
  if (catalogEventUnsubscribe || typeof window === 'undefined' || typeof api?.onEvent !== 'function') {
    return;
  }
  catalogEventUnsubscribe = api.onEvent((event) => {
    if (event.channel === 'client:connected' || event.channel === 'client:authentication') {
      invalidateLibraryFolderCache();
      clearLibraryWorkspaceCaches();
      clearLibraryCatalogCache();
      return;
    }
    if (event.channel === 'conversation:files-changed') {
      if (typeof event.payload?.conversation === 'string') {
        invalidateLibraryAssetRoot(event.payload.conversation);
      }
      invalidateLibraryCatalogCache();
      return;
    }
    if (event.channel === 'channel:changed') {
      if (['channels', 'posts', 'sources'].includes(event.payload?.kind)) {
        invalidateLibraryChannelFolders();
        invalidateLibraryCatalogCache();
      }
      return;
    }
    if (event.channel === 'hosts:changed') {
      invalidateLibraryHostFolders();
      clearLibraryWorkspaceCaches();
      invalidateLibraryCatalogCache();
      return;
    }
    if (event.channel === 'host:health') {
      invalidateLibraryCatalogCache();
      return;
    }
    if (event.channel === 'access:changed') {
      invalidateLibraryFolderCache();
      clearLibraryWorkspaceCaches();
      invalidateLibraryCatalogCache();
      return;
    }
    if (event.channel === 'chat:changed') {
      invalidateLibraryCatalogCache();
      return;
    }
    if (event.channel === 'store:changed') {
      if (affectsMembers(event.payload)) {
        invalidateLibraryFolderCache();
        clearLibraryWorkspaceCaches();
      }
      invalidateLibraryCatalogCache();
    }
  });
}

ensureLibraryCacheSubscriptions();
