import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MutableRefObject,
} from 'react';
import { assetTitle } from '../../../shared/asset-presentation';
import type { AssetNode, AssetTree } from '../../../shared/asset-schema';
import type { ChannelView } from '../../../shared/channels';
import type { ChatGroupView } from '../../../shared/chat-groups';
import type { LibraryOverview as OverviewData } from '../../../shared/library-api';
import type { LibraryItemOrder } from '../../../shared/preferences';
import type { CloudHost } from '../../../shared/remote';
import { affectsMembers } from '../../../shared/store-changes';
import type { StoredSession } from '../../../shared/types';
import { api } from '../api';
import { askBotWithContext } from '../chat/askBotWithContext';
import type { interfaceLanguage } from '../i18n';
import { openHubEntity } from '../navigation/hubRouter';
import { mapSavedClipItems, type SavedClipItem } from './LibraryShelfEmptyState';
import {
  clearLibraryWorkspaceCaches,
  fetchLibraryCatalog,
  getLibraryCatalogInvalidationEpoch,
  invalidateLibraryAssetRoot,
  invalidateLibraryChannelFolders,
  invalidateLibraryFolderCache,
  invalidateLibraryHostFolders,
  patchLibraryCatalogCache,
  peekLibraryCatalogCache,
  peekLibraryFolderCache,
  setLibraryFolderCache,
} from './libraryCache';
import { lt } from './libraryText';
import type { FolderSort } from './libraryTypes';
import {
  buildUnifiedShelfCards,
  CATALOG_CHANNELS,
  employeeMatchesFolderName,
  findNodeInTree,
  localizedCrumbLabel,
  sessionSignature,
  type Crumb,
  type RemoteHostSummary,
  type ShelfFolderCard,
} from './libraryViewModel';

export function cloudHostsEqual(a: CloudHost[], b: CloudHost[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (
      a[i].id !== b[i].id ||
      a[i].name !== b[i].name ||
      a[i].host !== b[i].host ||
      a[i].defaultDirectory !== b[i].defaultDirectory ||
      a[i].status?.connected !== b[i].status?.connected
    ) {
      return false;
    }
  }
  return true;
}

export function useLibraryCatalogQuery({
  active,
  lang,
  sessions,
  employeesById,
  persistedItemOrder,
  currentFolderId,
  folderSort,
  showHidden,
  currentFolderIdRef,
  loadCurrentFolderRef,
}: {
  active: boolean;
  lang: ReturnType<typeof interfaceLanguage>;
  sessions: StoredSession[];
  employeesById: Map<string, StoredSession>;
  persistedItemOrder: LibraryItemOrder | undefined;
  currentFolderId: string;
  folderSort: FolderSort;
  showHidden: boolean;
  currentFolderIdRef: MutableRefObject<string>;
  loadCurrentFolderRef: MutableRefObject<() => Promise<void>>;
}) {
  const [assetsTree, setAssetsTree] = useState<AssetTree | null>(
    () => peekLibraryCatalogCache()?.tree ?? null,
  );
  const [cloudHosts, setCloudHosts] = useState<CloudHost[]>(
    () => peekLibraryCatalogCache()?.cloudHosts ?? [],
  );
  const hostsRequestedRef = useRef<boolean>(false);
  const [savedClips, setSavedClips] = useState<SavedClipItem[]>([]);
  const [savedClipsLoading, setSavedClipsLoading] = useState(false);
  const [savedClipsError, setSavedClipsError] = useState('');
  const [hydratedRootCounts, setHydratedRootCounts] = useState<Record<string, number>>({});
  const [chatGroups, setChatGroups] = useState<ChatGroupView[]>(
    () => peekLibraryCatalogCache()?.chatGroups ?? [],
  );
  const [channels, setChannels] = useState<ChannelView[]>(
    () => peekLibraryCatalogCache()?.channels ?? [],
  );
  const [localItemOrder, setLocalItemOrder] = useState<LibraryItemOrder | null>(null);
  const [overview, setOverview] = useState<OverviewData | null>(null);
  const [overviewLoading, setOverviewLoading] = useState(false);

  const cloudHostsRef = useRef(cloudHosts);
  cloudHostsRef.current = cloudHosts;

  useEffect(() => {
    setLocalItemOrder(null);
  }, [persistedItemOrder]);

  const sessionsRef = useRef(sessions);
  sessionsRef.current = sessions;
  const lastSessionSignatureRef = useRef('');
  const pendingStoreMemberChangeRef = useRef(false);
  const catalogEventTimerRef = useRef(0);
  const pendingCatalogChannelsRef = useRef<Set<string>>(new Set());
  const activeRef = useRef(active);
  activeRef.current = active;

  const applyCatalogSnapshot = useCallback(
    (snap: {
      tree: AssetTree | null;
      cloudHosts: CloudHost[];
      chatGroups: ChatGroupView[];
      channels: ChannelView[];
    }) => {
      if (snap.tree) setAssetsTree((prev) => (prev === snap.tree ? prev : snap.tree));
      setCloudHosts((prev) => (cloudHostsEqual(prev, snap.cloudHosts) ? prev : snap.cloudHosts));
      setChatGroups(snap.chatGroups);
      setChannels(snap.channels);
    },
    [],
  );

  const refreshCatalogs = useCallback(
    async (force = true): Promise<void> => {
      const startEpoch = getLibraryCatalogInvalidationEpoch();
      const snap = await fetchLibraryCatalog(force, applyCatalogSnapshot);
      if (getLibraryCatalogInvalidationEpoch() !== startEpoch) {
        if (!snap.tree && activeRef.current) {
          return refreshCatalogs(true);
        }
        return;
      }
      applyCatalogSnapshot(snap);
      lastSessionSignatureRef.current = sessionSignature(sessionsRef.current);
    },
    [applyCatalogSnapshot],
  );

  const loadOverview = useCallback(async (refresh?: boolean) => {
    try {
      const ov = await api.call<OverviewData>(
        'library.overview',
        refresh ? { refresh: true } : {},
      );
      if (ov) setOverview(ov);
    } catch {
      /* Supplementary */
    }
  }, []);

  const handleRefreshOverview = useCallback(async () => {
    setOverviewLoading(true);
    try {
      const ov = await api
        .call<OverviewData>('library.overview', { refresh: true })
        .catch(() => null);
      if (ov) setOverview(ov);
    } finally {
      setOverviewLoading(false);
    }
  }, []);

  const refreshCatalogChannels = useCallback(
    async (eventChannels: Set<string>) => {
      if (!activeRef.current) return;
      const wantsTree =
        eventChannels.has('store:changed') ||
        eventChannels.has('access:changed') ||
        eventChannels.has('conversation:files-changed') ||
        eventChannels.has('chat:changed') ||
        eventChannels.has('channel:changed');
      const wantsHosts =
        eventChannels.has('hosts:changed') ||
        eventChannels.has('host:health') ||
        ((hostsRequestedRef.current ||
          currentFolderIdRef.current === 'hosts' ||
          currentFolderIdRef.current.startsWith('host:')) &&
          (eventChannels.has('store:changed') || eventChannels.has('access:changed')));
      const wantsGroups =
        eventChannels.has('chat:changed') ||
        eventChannels.has('store:changed') ||
        eventChannels.has('access:changed');
      const wantsChannelViews =
        eventChannels.has('channel:changed') || eventChannels.has('access:changed');
      if (!wantsTree && !wantsHosts && !wantsGroups && !wantsChannelViews) return;

      const storeOnly =
        eventChannels.has('store:changed') &&
        !eventChannels.has('access:changed') &&
        !eventChannels.has('hosts:changed') &&
        !eventChannels.has('host:health') &&
        !eventChannels.has('conversation:files-changed') &&
        !eventChannels.has('chat:changed') &&
        !eventChannels.has('channel:changed');
      if (storeOnly) {
        const next = sessionSignature(sessionsRef.current);
        if (next === lastSessionSignatureRef.current && !pendingStoreMemberChangeRef.current) {
          return;
        }
        pendingStoreMemberChangeRef.current = false;
        lastSessionSignatureRef.current = next;
      }

      const tasks: Promise<unknown>[] = [];
      if (wantsTree) {
        tasks.push(
          api
            .call<AssetTree>('assets.tree', {})
            .then((tree) => {
              if (tree) {
                patchLibraryCatalogCache({ tree });
                setAssetsTree((prev) => (prev === tree ? prev : tree));
              }
            })
            .catch(() => {}),
        );
      }
      if (wantsHosts) {
        tasks.push(
          api
            .call<CloudHost[]>('host.list', {})
            .then((hosts) => {
              const nextHosts = Array.isArray(hosts) ? hosts : [];
              patchLibraryCatalogCache({ cloudHosts: nextHosts });
              setCloudHosts((prev) => (cloudHostsEqual(prev, nextHosts) ? prev : nextHosts));
            })
            .catch(() => {}),
        );
      }
      if (wantsGroups) {
        tasks.push(
          api
            .call<ChatGroupView[]>('chat.list', {})
            .then((groups) => {
              if (Array.isArray(groups)) {
                patchLibraryCatalogCache({ chatGroups: groups });
                setChatGroups(groups);
              }
            })
            .catch(() => {}),
        );
      }
      if (wantsChannelViews) {
        tasks.push(
          api
            .call<ChannelView[]>('channel.list', {})
            .then((items) => {
              if (Array.isArray(items)) {
                patchLibraryCatalogCache({ channels: items });
                setChannels(items);
              }
            })
            .catch(() => {}),
        );
      }
      await Promise.all(tasks);
    },
    [currentFolderIdRef],
  );

  useEffect(() => {
    void refreshCatalogs(true);
    void loadOverview();
    const flushPendingCatalogs = () => {
      if (!activeRef.current || !pendingCatalogChannelsRef.current.size) return;
      const pending = new Set(pendingCatalogChannelsRef.current);
      pendingCatalogChannelsRef.current.clear();
      void refreshCatalogChannels(pending);
    };
    const off = api.onEvent((e) => {
      if (
        e.channel === 'channel:changed' &&
        !['channels', 'posts', 'sources'].includes(e.payload?.kind)
      ) {
        return;
      }
      if (!CATALOG_CHANNELS.includes(e.channel)) return;

      if (e.channel === 'conversation:files-changed' && typeof e.payload?.conversation === 'string') {
        invalidateLibraryAssetRoot(e.payload.conversation);
      } else if (e.channel === 'channel:changed') {
        invalidateLibraryChannelFolders();
      } else if (e.channel === 'hosts:changed') {
        invalidateLibraryHostFolders();
        clearLibraryWorkspaceCaches();
      } else if (e.channel === 'access:changed') {
        invalidateLibraryFolderCache();
        clearLibraryWorkspaceCaches();
      } else if (e.channel === 'store:changed') {
        const memberChange = affectsMembers(e.payload);
        const nextSig = sessionSignature(sessionsRef.current);
        if (memberChange || nextSig !== lastSessionSignatureRef.current) {
          if (memberChange) pendingStoreMemberChangeRef.current = true;
          invalidateLibraryFolderCache();
          clearLibraryWorkspaceCaches();
        }
      }

      if (
        e.channel === 'conversation:files-changed' &&
        activeRef.current &&
        typeof e.payload?.conversation === 'string' &&
        currentFolderIdRef.current.split('|')[0] === e.payload.conversation
      ) {
        void loadCurrentFolderRef.current();
      }
      pendingCatalogChannelsRef.current.add(e.channel);
      if (catalogEventTimerRef.current) return;
      catalogEventTimerRef.current = window.setTimeout(() => {
        catalogEventTimerRef.current = 0;
        flushPendingCatalogs();
      }, 250);
    });
    return () => {
      off();
      if (catalogEventTimerRef.current) {
        window.clearTimeout(catalogEventTimerRef.current);
        catalogEventTimerRef.current = 0;
      }
    };
  }, [currentFolderIdRef, loadCurrentFolderRef, loadOverview, refreshCatalogChannels, refreshCatalogs]);

  useEffect(() => {
    if (!active || !pendingCatalogChannelsRef.current.size) return;
    const pending = new Set(pendingCatalogChannelsRef.current);
    pendingCatalogChannelsRef.current.clear();
    void refreshCatalogChannels(pending);
  }, [active, refreshCatalogChannels]);

  const handleExpandHosts = useCallback(() => {
    if (hostsRequestedRef.current) return;
    hostsRequestedRef.current = true;
    void api
      .call<CloudHost[]>('host.list', {})
      .then((hosts) => {
        const nextHosts = Array.isArray(hosts) ? hosts : [];
        setCloudHosts((prev) => (cloudHostsEqual(prev, nextHosts) ? prev : nextHosts));
      })
      .catch(() => {});
  }, []);

  const loadSavedClips = useCallback(async () => {
    setSavedClipsLoading(true);
    setSavedClipsError('');
    try {
      const res = await api.call<any>('messenger.search', { filter: 'saved', limit: 100 });
      setSavedClips(mapSavedClipItems(res));
    } catch (err) {
      setSavedClipsError(
        err instanceof Error && err.message
          ? err.message
          : lt('Failed to load saved clips.', '加载已收藏情报失败。'),
      );
    } finally {
      setSavedClipsLoading(false);
    }
  }, []);

  const handleOpenSavedClip = useCallback(
    (clip: { id: string; conversation: string; title: string; channelId?: string }) => {
      void openHubEntity({
        kind: 'chat',
        conversation: clip.conversation,
        messageId: clip.id,
        ...(clip.channelId ? { channelId: clip.channelId } : {}),
        title: clip.title,
      });
    },
    [],
  );

  const handleAskBotSavedClip = useCallback(
    (clip: {
      id: string;
      conversation: string;
      title: string;
      snippet: string;
      url?: string;
      channelId?: string;
    }) => {
      void askBotWithContext({
        title: clip.title,
        text: clip.snippet,
        url: clip.url,
        sessions: sessionsRef.current,
        sourceRef: {
          kind: 'chat',
          conversation: clip.conversation,
          messageId: clip.id,
          ...(clip.channelId ? { channelId: clip.channelId } : {}),
          title: clip.title,
        },
      }).catch(() => {});
    },
    [],
  );

  useEffect(() => {
    if (!active || !assetsTree || currentFolderId !== 'root') return;
    const candidateIds: string[] = [];
    const agentsBranch = assetsTree.children?.find((n) => n.id === 'agents');
    for (const child of agentsBranch?.children ?? []) {
      if (child.host?.kind === 'remote') continue;
      if (child.id === 'shared' || child.id.startsWith('employee:')) {
        if (!child.fileCount) candidateIds.push(child.id);
      }
    }
    const messagesBranch = assetsTree.children?.find((n) => n.id === 'messages');
    for (const grp of messagesBranch?.children?.find((n) => n.id === 'groups')?.children ?? []) {
      if (grp.host?.kind === 'remote') continue;
      if (!grp.fileCount) candidateIds.push(grp.id);
    }
    for (const ch of messagesBranch?.children?.find((n) => n.id === 'channels')?.children ?? []) {
      if (ch.host?.kind === 'remote') continue;
      if (!ch.fileCount) candidateIds.push(ch.id);
    }
    if (!candidateIds.length) return;
    let cancelled = false;
    void Promise.all(
      candidateIds.slice(0, 24).map(async (id) => {
        const cached = peekLibraryFolderCache(id, folderSort, showHidden);
        if (cached) return [id, cached.entries.length] as const;
        try {
          const res = await api.call<{ entries?: AssetNode[] }>('assets.children', {
            id,
            hidden: showHidden,
            sort: folderSort,
            limit: 500,
          });
          const entries = res?.entries ?? [];
          setLibraryFolderCache(id, folderSort, showHidden, entries, null);
          return [id, entries.length] as const;
        } catch {
          return null;
        }
      }),
    ).then((results) => {
      if (cancelled) return;
      const updates: Record<string, number> = {};
      for (const item of results) {
        if (item) updates[item[0]] = item[1];
      }
      if (Object.keys(updates).length > 0) {
        setHydratedRootCounts((prev) => {
          let changed = false;
          const next = { ...prev };
          for (const [k, v] of Object.entries(updates)) {
            if (next[k] !== v) {
              next[k] = v;
              changed = true;
            }
          }
          return changed ? next : prev;
        });
      }
    });
    return () => {
      cancelled = true;
    };
  }, [active, assetsTree, currentFolderId, folderSort, showHidden]);

  const effectiveItemOrder = useMemo<LibraryItemOrder | undefined>(() => {
    if (!localItemOrder) return persistedItemOrder;
    return { ...(persistedItemOrder ?? {}), ...localItemOrder };
  }, [localItemOrder, persistedItemOrder]);

  const overviewCountsByRoot = useMemo(() => {
    const map = new Map<string, number>();
    if (!overview) return map;
    for (const domain of overview.domains ?? []) {
      const count = domain.fileCount ?? domain.itemCount ?? 0;
      if (domain.id === 'shared') map.set('shared', count);
      else if (domain.id === 'privateChats') map.set('direct', count);
      if (domain.assetRootId) {
        map.set(domain.assetRootId, Math.max(map.get(domain.assetRootId) ?? 0, count));
      }
    }
    const perAssetSeen = new Map<string, Set<string>>();
    for (const file of [...(overview.recentFiles ?? []), ...(overview.largestFiles ?? [])]) {
      const rootId = file.assetId?.split('|')[0];
      if (!rootId) continue;
      let seen = perAssetSeen.get(rootId);
      if (!seen) {
        seen = new Set();
        perAssetSeen.set(rootId, seen);
      }
      seen.add(file.id);
    }
    for (const [rootId, seen] of perAssetSeen.entries()) {
      map.set(rootId, Math.max(map.get(rootId) ?? 0, seen.size));
    }
    return map;
  }, [overview]);

  const resolveRootCardCount = useCallback(
    (id: string, nodeCount?: number): number | undefined => {
      const fromOverview = overviewCountsByRoot.get(id);
      const fromHydrated = hydratedRootCounts[id];
      const candidates = [nodeCount, fromOverview, fromHydrated].filter(
        (v): v is number => typeof v === 'number' && Number.isFinite(v),
      );
      if (!candidates.length) return undefined;
      return Math.max(...candidates);
    },
    [hydratedRootCounts, overviewCountsByRoot],
  );

  const cloudHostsById = useMemo(
    () => new Map(cloudHosts.map((host) => [host.id, host])),
    [cloudHosts],
  );

  const hostNameFor = useCallback(
    (hostId: string): string | null => {
      if (hostId === 'local') return lt('This Mac', '本机 Mac');
      return cloudHosts.find((host) => host.id === hostId)?.name ?? null;
    },
    [cloudHosts],
  );

  const resolveCrumbLabel = useCallback(
    (crumb: Crumb): string => {
      if (crumb.id.startsWith('host:')) {
        const hostId = crumb.id.split('|')[0].slice(5);
        if (crumb.label.startsWith('host:') || crumb.label === hostId || crumb.label === crumb.id) {
          const name = hostNameFor(hostId);
          if (name) return name;
        }
      }
      if (crumb.id.startsWith('employee:')) {
        const rootId = crumb.id.split('|')[0];
        const empId = rootId.slice('employee:'.length);
        if (crumb.label === crumb.id || crumb.label === rootId || crumb.label === empId) {
          const emp = employeesById.get(empId);
          if (emp?.title) return emp.title;
          const treeNode = findNodeInTree(assetsTree, rootId);
          if (treeNode) return assetTitle(treeNode);
        }
      }
      if (crumb.id.startsWith('channel:') || crumb.id.startsWith('group:')) {
        const rootId = crumb.id.split('|')[0];
        if (crumb.id.includes('|')) {
          const tail = crumb.id.slice(crumb.id.indexOf('|') + 1);
          if (!tail.includes('/') && crumb.label === tail) {
            for (const session of sessions) {
              if (!session.deleting && employeeMatchesFolderName(session, tail)) {
                return session.title;
              }
            }
          }
        }
        if (crumb.label === crumb.id || crumb.label === rootId) {
          const treeNode = findNodeInTree(assetsTree, rootId);
          if (treeNode) return assetTitle(treeNode);
        }
      }
      return localizedCrumbLabel(crumb.id, crumb.label);
    },
    [assetsTree, employeesById, hostNameFor, sessions],
  );

  const resolveRemoteHostForNode = useCallback(
    (node?: AssetNode | null, explicitHost?: CloudHost | null): RemoteHostSummary | undefined => {
      if (explicitHost) {
        return {
          id: explicitHost.id,
          name: explicitHost.name,
          os: explicitHost.os,
          distribution:
            explicitHost.distribution || explicitHost.status?.environment?.distribution,
          address: explicitHost.host,
          connected: explicitHost.status?.connected,
          cloudHost: explicitHost,
        };
      }
      if (!node) return undefined;
      if (node.host?.kind === 'remote' || node.storage === 'remote') {
        const hostId = node.host?.id || '';
        const matched = hostId ? cloudHostsById.get(hostId) : undefined;
        return {
          id: matched?.id || hostId || 'remote',
          name: matched?.name || node.host?.name || lt('Cloud Host', '云主机'),
          os: matched?.os || node.host?.os,
          distribution:
            matched?.distribution ||
            matched?.status?.environment?.distribution ||
            node.host?.distribution,
          address: matched?.host,
          connected: matched?.status?.connected,
          cloudHost: matched,
        };
      }
      return undefined;
    },
    [cloudHostsById],
  );

  const unifiedShelfCards = useMemo<ShelfFolderCard[]>(
    () =>
      buildUnifiedShelfCards({
        assetsTree,
        channels,
        chatGroups,
        cloudHosts,
        effectiveItemOrder,
        employeesById,
        resolveRemoteHostForNode,
        resolveRootCardCount,
      }),
    [
      assetsTree,
      channels,
      chatGroups,
      cloudHosts,
      effectiveItemOrder,
      employeesById,
      lang,
      resolveRemoteHostForNode,
      resolveRootCardCount,
    ],
  );

  return {
    assetsTree,
    cloudHosts,
    cloudHostsRef,
    cloudHostsById,
    savedClips,
    savedClipsLoading,
    savedClipsError,
    setHydratedRootCounts,
    chatGroups,
    channels,
    unifiedShelfCards,
    overview,
    overviewLoading,
    refreshCatalogs,
    loadOverview,
    handleRefreshOverview,
    handleExpandHosts,
    loadSavedClips,
    handleOpenSavedClip,
    handleAskBotSavedClip,
    resolveCrumbLabel,
    resolveRemoteHostForNode,
  };
}
