import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from 'react';
import type { AssetNode } from '../../../shared/asset-schema';
import type {
  LibrarySearchDomain,
  LibrarySearchResponse,
} from '../../../shared/library-api';
import type { CloudHost } from '../../../shared/remote';
import { api } from '../api';
import {
  entriesShallowEqual,
  folderCacheKey,
  peekLibraryFolderCache,
  setLibraryFolderCache,
} from './libraryCache';
import { lt } from './libraryText';
import {
  defaultSortDir,
  type FolderSort,
  type FolderSortDir,
} from './libraryTypes';
import type { DocumentViewTarget, InspectTarget } from './libraryViewModel';

export function useLibraryFolderQuery({
  currentFolderId,
  isRootCategory,
  folderSort,
  folderSortDir,
  showHidden,
  documentTarget,
  inspectTarget,
  initialSearchQuery,
  cloudHostsRef,
  handleExpandHosts,
  loadSavedClips,
  setHydratedRootCounts,
  loadCurrentFolderRef,
}: {
  currentFolderId: string;
  isRootCategory: boolean;
  folderSort: FolderSort;
  folderSortDir: FolderSortDir;
  showHidden: boolean;
  documentTarget: DocumentViewTarget | null;
  inspectTarget: InspectTarget | null;
  initialSearchQuery: string;
  cloudHostsRef: MutableRefObject<CloudHost[]>;
  handleExpandHosts: () => void;
  loadSavedClips: () => Promise<void>;
  setHydratedRootCounts: Dispatch<SetStateAction<Record<string, number>>>;
  loadCurrentFolderRef: MutableRefObject<() => Promise<void>>;
}) {
  const currentFolderCacheKey = folderCacheKey(currentFolderId, folderSort, showHidden);
  const [folderState, setFolderState] = useState<{
    key: string;
    entries: AssetNode[];
    nextOffset: number | null;
  }>(() => {
    const cached = !isRootCategory
      ? peekLibraryFolderCache(currentFolderId, folderSort, showHidden)
      : null;
    return cached
      ? { key: cached.key, entries: cached.entries, nextOffset: cached.nextOffset }
      : { key: '', entries: [], nextOffset: null };
  });

  const cachedFolder =
    !isRootCategory && folderState.key !== currentFolderCacheKey
      ? peekLibraryFolderCache(currentFolderId, folderSort, showHidden)
      : null;
  const sameFolderFallback = useMemo(() => {
    if (
      isRootCategory ||
      cachedFolder ||
      folderState.key === currentFolderCacheKey ||
      folderState.entries.length === 0 ||
      !folderState.key.startsWith(`${currentFolderId}::`)
    ) {
      return false;
    }
    const suffix = folderState.key.slice(currentFolderId.length + 2);
    return /^(name|modified|size)::(0|1)$/.test(suffix);
  }, [
    isRootCategory,
    cachedFolder,
    folderState.key,
    folderState.entries.length,
    currentFolderCacheKey,
    currentFolderId,
  ]);
  const folderEntries = isRootCategory
    ? []
    : folderState.key === currentFolderCacheKey
      ? folderState.entries
      : (cachedFolder?.entries ?? (sameFolderFallback ? folderState.entries : []));

  const sortedFolderEntries = useMemo(() => {
    if (folderEntries.length <= 1) return folderEntries;
    if (!sameFolderFallback && folderSortDir === defaultSortDir(folderSort)) {
      return folderEntries;
    }
    const sign = folderSortDir === 'asc' ? 1 : -1;
    return [...folderEntries].sort((a, b) => {
      const dirDiff = Number(Boolean(b.directory)) - Number(Boolean(a.directory));
      if (dirDiff !== 0) return dirDiff;
      if (folderSort === 'size') {
        const diff = (a.bytes ?? 0) - (b.bytes ?? 0);
        if (diff !== 0) return diff * sign;
      } else if (folderSort === 'modified') {
        const diff = (a.modifiedAt ?? 0) - (b.modifiedAt ?? 0);
        if (diff !== 0) return diff * sign;
      } else {
        return a.name.localeCompare(b.name) * sign;
      }
      return a.name.localeCompare(b.name);
    });
  }, [folderEntries, folderSort, folderSortDir, sameFolderFallback]);

  const folderNextOffset = isRootCategory
    ? null
    : folderState.key === currentFolderCacheKey
      ? folderState.nextOffset
      : (cachedFolder?.nextOffset ?? (sameFolderFallback ? folderState.nextOffset : null));

  const [folderLoading, setFolderLoading] = useState(false);
  const [folderLoadingMore, setFolderLoadingMore] = useState(false);
  const [folderError, setFolderError] = useState('');
  const folderReqSeqRef = useRef(0);

  const [searchQuery, setSearchQuery] = useState(initialSearchQuery);
  const [searchDomain, setSearchDomain] = useState<'all' | LibrarySearchDomain>('all');
  const [searchResult, setSearchResult] = useState<LibrarySearchResponse | null>(null);
  const [searching, setSearching] = useState(false);
  const resetSearchResult = useCallback(() => setSearchResult(null), []);

  const loadCurrentFolder = useCallback(async () => {
    const seq = ++folderReqSeqRef.current;
    const cacheKey = folderCacheKey(currentFolderId, folderSort, showHidden);
    if (currentFolderId === 'saved-clips') {
      setFolderError('');
      setFolderLoading(false);
      setFolderLoadingMore(false);
      void loadSavedClips();
      return;
    }
    if (currentFolderId === 'root' || currentFolderId === 'hosts') {
      if (currentFolderId === 'hosts') handleExpandHosts();
      setFolderError('');
      setFolderLoading(false);
      setFolderLoadingMore(false);
      return;
    }
    if (currentFolderId.startsWith('host:')) {
      const hostId = currentFolderId.split('|')[0].slice(5);
      const targetHost = cloudHostsRef.current.find((item) => item.id === hostId);
      if (targetHost?.vm?.access && targetHost.vm.access !== 'ssh') {
        setFolderState({ key: cacheKey, entries: [], nextOffset: null });
        setFolderLoading(false);
        setFolderLoadingMore(false);
        setFolderError(
          lt(
            `SSH file access is not enabled for "${targetHost.name}" (VM access: ${targetHost.vm.access}). Configure SSH credentials to browse files.`,
            `云主机「${targetHost.name}」尚未启用 SSH 文件访问（当前访问方式：${targetHost.vm.access}），请先完成 SSH 配置。`,
          ),
        );
        return;
      }
    }

    const cached = peekLibraryFolderCache(currentFolderId, folderSort, showHidden);
    if (cached) {
      setFolderState({ key: cached.key, entries: cached.entries, nextOffset: cached.nextOffset });
      setFolderLoading(false);
      setFolderLoadingMore(false);
      setFolderError('');
    } else {
      setFolderLoading(true);
      setFolderLoadingMore(false);
      setFolderError('');
    }

    try {
      const res = await api.call<{ entries: AssetNode[]; nextOffset?: number | null }>(
        'assets.children',
        {
          id: currentFolderId,
          hidden: showHidden,
          sort: folderSort,
          limit: 500,
        },
      );
      if (seq !== folderReqSeqRef.current) return;
      const nextEntries = res.entries ?? [];
      const nextOffset = typeof res.nextOffset === 'number' ? res.nextOffset : null;
      setLibraryFolderCache(currentFolderId, folderSort, showHidden, nextEntries, nextOffset);
      if (!currentFolderId.includes('|')) {
        setHydratedRootCounts((prev) =>
          prev[currentFolderId] === nextEntries.length
            ? prev
            : { ...prev, [currentFolderId]: nextEntries.length },
        );
      }
      if (
        cached &&
        entriesShallowEqual(cached.entries, nextEntries) &&
        cached.nextOffset === nextOffset
      ) {
        return;
      }
      setFolderState({ key: cacheKey, entries: nextEntries, nextOffset });
    } catch (err) {
      if (seq !== folderReqSeqRef.current) return;
      if (!cached) {
        setFolderError(err instanceof Error ? err.message : String(err));
        setFolderState({ key: cacheKey, entries: [], nextOffset: null });
      }
    } finally {
      if (seq === folderReqSeqRef.current) setFolderLoading(false);
    }
  }, [
    cloudHostsRef,
    currentFolderId,
    folderSort,
    handleExpandHosts,
    loadSavedClips,
    setHydratedRootCounts,
    showHidden,
  ]);
  loadCurrentFolderRef.current = loadCurrentFolder;

  const loadMoreCurrentFolder = useCallback(async () => {
    if (folderLoading || folderLoadingMore || folderNextOffset === null) return;
    const seq = folderReqSeqRef.current;
    const offset = folderNextOffset;
    const cacheKey = folderCacheKey(currentFolderId, folderSort, showHidden);
    setFolderLoadingMore(true);
    setFolderError('');
    try {
      const res = await api.call<{ entries: AssetNode[]; nextOffset?: number | null }>(
        'assets.children',
        {
          id: currentFolderId,
          hidden: showHidden,
          sort: folderSort,
          offset,
          limit: 500,
        },
      );
      if (seq !== folderReqSeqRef.current) return;
      const appended = res.entries ?? [];
      const nextOffset = typeof res.nextOffset === 'number' ? res.nextOffset : null;
      setFolderState((prev) => {
        const merged = prev.key === cacheKey ? [...prev.entries, ...appended] : appended;
        setLibraryFolderCache(currentFolderId, folderSort, showHidden, merged, nextOffset);
        return { key: cacheKey, entries: merged, nextOffset };
      });
    } catch (err) {
      if (seq !== folderReqSeqRef.current) return;
      setFolderError(err instanceof Error ? err.message : String(err));
    } finally {
      if (seq === folderReqSeqRef.current) setFolderLoadingMore(false);
    }
  }, [currentFolderId, folderLoading, folderLoadingMore, folderNextOffset, folderSort, showHidden]);

  useEffect(() => {
    if (!documentTarget && !inspectTarget && !isRootCategory) {
      void loadCurrentFolder();
    } else if (isRootCategory) {
      setFolderError('');
      setFolderLoading(false);
    }
  }, [loadCurrentFolder, documentTarget, inspectTarget, isRootCategory]);

  useEffect(() => {
    const q = searchQuery.trim();
    if (!q) {
      setSearchResult(null);
      setSearching(false);
      return;
    }
    let cancelled = false;
    setSearching(true);
    const timer = window.setTimeout(async () => {
      try {
        const res = await api.call<LibrarySearchResponse>('library.search', {
          query: q,
          ...(searchDomain !== 'all' ? { domains: [searchDomain] } : {}),
          limit: 80,
        });
        if (!cancelled) setSearchResult(res);
      } catch {
        if (!cancelled) {
          setSearchResult({
            query: q,
            total: 0,
            countsByDomain: {} as any,
            indexing: false,
            items: [],
          });
        }
      } finally {
        if (!cancelled) setSearching(false);
      }
    }, 140);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [searchQuery, searchDomain]);

  return {
    folderEntries,
    sortedFolderEntries,
    folderNextOffset,
    folderLoading,
    folderLoadingMore,
    folderError,
    searchQuery,
    setSearchQuery,
    searchDomain,
    setSearchDomain,
    searchResult,
    resetSearchResult,
    searching,
    loadCurrentFolder,
    loadMoreCurrentFolder,
  };
}
