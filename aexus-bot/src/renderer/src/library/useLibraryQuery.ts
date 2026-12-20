import { useMemo, useRef } from 'react';
import type { LibraryCategory, LibraryItemOrder } from '../../../shared/preferences';
import type { StoredSession } from '../../../shared/types';
import type { interfaceLanguage } from '../i18n';
import type { ActiveLibraryCategoryId } from './LibrarySidebar';
import { lt } from './libraryText';
import type { FolderSort, FolderSortDir, PageHeaderInfo } from './libraryTypes';
import {
  englishCount,
  findNodeInTree,
  type Crumb,
  type DocumentViewTarget,
  type InspectTarget,
  type RemoteHostSummary,
} from './libraryViewModel';
import { cloudHostsEqual, useLibraryCatalogQuery } from './useLibraryCatalogQuery';
import { useLibraryFolderQuery } from './useLibraryFolderQuery';

export { cloudHostsEqual };

export function useLibraryQuery({
  active,
  lang,
  sessions,
  employeesById,
  persistedItemOrder,
  effectiveCategories,
  activeCategoryId,
  currentFolderId,
  currentCrumb,
  isRootCategory,
  folderSort,
  folderSortDir,
  showHidden,
  documentTarget,
  inspectTarget,
  initialSearchQuery,
}: {
  active: boolean;
  lang: ReturnType<typeof interfaceLanguage>;
  sessions: StoredSession[];
  employeesById: Map<string, StoredSession>;
  persistedItemOrder: LibraryItemOrder | undefined;
  effectiveCategories: LibraryCategory[];
  activeCategoryId: ActiveLibraryCategoryId;
  currentFolderId: string;
  currentCrumb: Crumb;
  isRootCategory: boolean;
  folderSort: FolderSort;
  folderSortDir: FolderSortDir;
  showHidden: boolean;
  documentTarget: DocumentViewTarget | null;
  inspectTarget: InspectTarget | null;
  initialSearchQuery: string;
}) {
  const currentFolderIdRef = useRef(currentFolderId);
  currentFolderIdRef.current = currentFolderId;
  const loadCurrentFolderRef = useRef<() => Promise<void>>(async () => {});

  const catalog = useLibraryCatalogQuery({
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
  });

  const folder = useLibraryFolderQuery({
    currentFolderId,
    isRootCategory,
    folderSort,
    folderSortDir,
    showHidden,
    documentTarget,
    inspectTarget,
    initialSearchQuery,
    cloudHostsRef: catalog.cloudHostsRef,
    handleExpandHosts: catalog.handleExpandHosts,
    loadSavedClips: catalog.loadSavedClips,
    setHydratedRootCounts: catalog.setHydratedRootCounts,
    loadCurrentFolderRef,
  });

  const {
    assetsTree,
    cloudHosts,
    cloudHostsById,
    chatGroups,
    channels,
    unifiedShelfCards,
    overview,
    resolveCrumbLabel,
    resolveRemoteHostForNode,
  } = catalog;
  const { folderEntries } = folder;

  const currentTreeNode = useMemo(
    () =>
      findNodeInTree(assetsTree, currentFolderId) ||
      folderEntries.find((n) => n.id === currentFolderId) ||
      null,
    [assetsTree, currentFolderId, folderEntries],
  );

  const activeRemoteHost = useMemo<RemoteHostSummary | null>(() => {
    if (
      isRootCategory ||
      currentFolderId === 'saved-clips' ||
      currentFolderId === 'host:local' ||
      currentFolderId.startsWith('host:local|')
    ) {
      return null;
    }
    const rootId = currentFolderId.split('|')[0];
    if (rootId.startsWith('host:')) {
      const hostId = rootId.slice(5);
      const matched = cloudHostsById.get(hostId);
      if (matched) return resolveRemoteHostForNode(undefined, matched) ?? null;
    }
    const rootNode = findNodeInTree(assetsTree, rootId);
    return (
      resolveRemoteHostForNode(currentTreeNode) ??
      resolveRemoteHostForNode(rootNode) ??
      null
    );
  }, [
    assetsTree,
    cloudHostsById,
    currentFolderId,
    currentTreeNode,
    isRootCategory,
    resolveRemoteHostForNode,
  ]);

  const canWriteCurrentFolder = useMemo(() => {
    if (isRootCategory) return false;
    if (currentFolderId === 'saved-clips' || currentFolderId.startsWith('published:')) return false;
    if (currentTreeNode?.readOnly) return false;
    return (
      currentFolderId === 'shared' ||
      currentFolderId.startsWith('shared|') ||
      currentFolderId.startsWith('employee:') ||
      currentFolderId.startsWith('host:') ||
      currentFolderId.startsWith('group:') ||
      currentFolderId.startsWith('channel:')
    );
  }, [currentFolderId, currentTreeNode?.readOnly, isRootCategory]);

  const pageHeaderInfo = useMemo<PageHeaderInfo>(() => {
    if (currentFolderId === 'root') {
      const customCat = effectiveCategories.find((c) => c.id === activeCategoryId);
      if (customCat) {
        return {
          title: customCat.name,
          subtitle: lt(
            `${englishCount(customCat.itemIds.length, 'space')} in this category`,
            `自定义分类 · 共 ${customCat.itemIds.length} 项空间与主机`,
          ),
        };
      }
      if (activeCategoryId === 'hosts') {
        return {
          title: lt('Hosts & Devices', '主机与设备'),
          subtitle: lt(
            'Browse This Mac and remote SSH cloud hosts in one place.',
            '统一浏览本机 Mac 与所有 SSH 云主机目录，管理凭据与员工访问授权。',
          ),
        };
      }
      if (activeCategoryId === 'workspaces') {
        return {
          title: lt('Workspaces', '工作空间'),
          subtitle: lt(
            'Team shared workspace and individual AI employee coding workspaces.',
            '团队共享空间与每位 AI 员工的独立工作区。',
          ),
        };
      }
      if (activeCategoryId === 'groups') {
        return {
          title: lt('Groups', '群组目录'),
          subtitle: lt(
            'Shared project folders for local AI employee collaboration groups.',
            '本地 AI 员工协作群组的共享项目目录与私聊附件库。',
          ),
        };
      }
      if (activeCategoryId === 'channels') {
        return {
          title: lt('Channels', '频道归档'),
          subtitle: lt(
            'Published channel files, media caches, and archived documents.',
            '各频道发布的文件、媒体缓存与归档资料。',
          ),
        };
      }
      return {
        title: lt('Library', '资料库'),
        subtitle: lt(
          'This Mac, SSH cloud hosts, employee workspaces, and conversation vaults.',
          '统一管理本机 Mac、SSH 云主机、员工工作空间与会话资料。',
        ),
      };
    }
    if (currentFolderId === 'saved-clips') {
      return {
        title: lt('Saved Clips', '已收藏情报'),
        subtitle: lt(
          'Bookmarked channel intel and conversation excerpts ready for AI follow-up.',
          '来自频道与会话的收藏情报，可一键派给 AI 员工分析。',
        ),
      };
    }
    if (currentFolderId === 'hosts') {
      return {
        title: lt('Hosts & Devices', '主机与设备'),
        subtitle: lt(
          'Browse This Mac and remote SSH servers as folders and manage host credentials & permissions.',
          '统一浏览本机 Mac 与远端 SSH 服务器目录，并管理主机凭据与员工访问授权。',
        ),
      };
    }
    if (currentFolderId === 'host:local' || currentFolderId.startsWith('host:local|')) {
      return {
        title: resolveCrumbLabel(currentCrumb),
        subtitle: lt('Local Mac · Direct filesystem access', '本机 Mac · 本地文件系统目录'),
      };
    }
    if (currentFolderId.startsWith('host:')) {
      const hostId = currentFolderId.split('|')[0].slice(5);
      const h = cloudHosts.find((item) => item.id === hostId);
      return {
        title: resolveCrumbLabel(currentCrumb),
        subtitle: h ? `${h.host} · ${h.defaultDirectory || '~'}` : lt('Remote SSH directory', '远端 SSH 目录'),
      };
    }
    return {
      title: resolveCrumbLabel(currentCrumb),
      subtitle: activeRemoteHost
        ? lt(
            `Cloud · ${activeRemoteHost.name} · ${englishCount(folderEntries.length, 'item')} in this folder`,
            `云端 · ${activeRemoteHost.name} · 当前目录共 ${folderEntries.length} 项内容`,
          )
        : lt(
            `${englishCount(folderEntries.length, 'item')} in this folder`,
            `当前目录共 ${folderEntries.length} 项内容`,
          ),
    };
  }, [
    activeCategoryId,
    activeRemoteHost,
    cloudHosts,
    currentCrumb,
    currentFolderId,
    effectiveCategories,
    folderEntries.length,
    lang,
    resolveCrumbLabel,
  ]);

  const displayedRootCards = useMemo(() => {
    if (currentFolderId === 'hosts' || activeCategoryId === 'hosts') {
      return unifiedShelfCards.filter((c) => c.section === 'hosts');
    }
    if (activeCategoryId === 'workspaces') {
      return unifiedShelfCards.filter((c) => c.section === 'workspaces');
    }
    if (activeCategoryId === 'groups') {
      return unifiedShelfCards.filter((c) => c.section === 'groups');
    }
    if (activeCategoryId === 'channels') {
      return unifiedShelfCards.filter((c) => c.section === 'channels');
    }
    const customCat = effectiveCategories.find((c) => c.id === activeCategoryId);
    if (customCat) {
      const allowed = new Set(customCat.itemIds);
      return unifiedShelfCards.filter((c) => allowed.has(c.id));
    }
    return unifiedShelfCards;
  }, [activeCategoryId, currentFolderId, effectiveCategories, unifiedShelfCards]);

  const activeHostInFolder = useMemo(() => {
    if (activeRemoteHost?.cloudHost) return activeRemoteHost.cloudHost;
    if (!currentFolderId.startsWith('host:')) return null;
    const hostId = currentFolderId.split('|')[0].slice(5);
    return cloudHosts.find((h) => h.id === hostId) ?? null;
  }, [activeRemoteHost, cloudHosts, currentFolderId]);

  const activeEmployeeInFolder = useMemo(() => {
    if (!currentFolderId.startsWith('employee:')) return null;
    const empId = currentFolderId.split('|')[0].slice('employee:'.length);
    return employeesById.get(empId) ?? null;
  }, [currentFolderId, employeesById]);

  const activeGroupInFolder = useMemo(() => {
    if (!currentFolderId.startsWith('group:')) return null;
    const groupId = currentFolderId.split('|')[0].slice('group:'.length);
    return chatGroups.find((g) => g.id === groupId) ?? null;
  }, [chatGroups, currentFolderId]);

  const activeChannelInFolder = useMemo(() => {
    if (!currentFolderId.startsWith('channel:')) return null;
    const channelId = currentFolderId.split('|')[0].slice('channel:'.length);
    return channels.find((c) => c.id === channelId) ?? null;
  }, [channels, currentFolderId]);

  const storageSegments = useMemo(() => {
    const domains = overview?.domains ?? [];
    if (!domains.length || !overview?.totalBytes) return [];
    const nonEmpty = domains.filter((domain) => domain.bytes > 0);
    if (!nonEmpty.length) return [];
    const segments = nonEmpty.map((domain) => ({
      id: domain.id,
      pct: Math.max(3, Math.round((domain.bytes / overview!.totalBytes) * 100)),
    }));
    const sum = segments.reduce((total, segment) => total + segment.pct, 0);
    if (sum <= 100 || sum === 0) return segments;
    return segments.map((segment) => ({ ...segment, pct: (segment.pct / sum) * 100 }));
  }, [overview]);

  const channelsById = useMemo(
    () => new Map(channels.map((channel) => [channel.id, channel])),
    [channels],
  );

  return {
    assetsTree,
    cloudHosts,
    savedClips: catalog.savedClips,
    savedClipsLoading: catalog.savedClipsLoading,
    savedClipsError: catalog.savedClipsError,
    overview,
    overviewLoading: catalog.overviewLoading,
    folderEntries,
    sortedFolderEntries: folder.sortedFolderEntries,
    folderNextOffset: folder.folderNextOffset,
    folderLoading: folder.folderLoading,
    folderLoadingMore: folder.folderLoadingMore,
    folderError: folder.folderError,
    searchQuery: folder.searchQuery,
    setSearchQuery: folder.setSearchQuery,
    searchDomain: folder.searchDomain,
    setSearchDomain: folder.setSearchDomain,
    searchResult: folder.searchResult,
    resetSearchResult: folder.resetSearchResult,
    searching: folder.searching,
    currentFolderIdRef,
    refreshCatalogs: catalog.refreshCatalogs,
    loadOverview: catalog.loadOverview,
    handleRefreshOverview: catalog.handleRefreshOverview,
    handleExpandHosts: catalog.handleExpandHosts,
    loadSavedClips: catalog.loadSavedClips,
    handleOpenSavedClip: catalog.handleOpenSavedClip,
    handleAskBotSavedClip: catalog.handleAskBotSavedClip,
    loadCurrentFolder: folder.loadCurrentFolder,
    loadMoreCurrentFolder: folder.loadMoreCurrentFolder,
    resolveCrumbLabel,
    unifiedShelfCards,
    displayedRootCards,
    activeRemoteHost,
    canWriteCurrentFolder,
    pageHeaderInfo,
    activeHostInFolder,
    activeEmployeeInFolder,
    activeGroupInFolder,
    activeChannelInFolder,
    storageSegments,
    channelsById,
  };
}
