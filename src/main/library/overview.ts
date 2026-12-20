import path from 'node:path';
import {
  type LibraryDomainId,
  type LibraryDomainSummary,
  type LibraryFileHighlight,
  type LibraryOverview,
} from '../../shared/library-api';
import { APP_HOME } from '../../shared/core-paths';
import { requireAppAdministrator } from '../authorization';
import { listCloudHosts } from '../cloud-hosts';
import { directStorageAsync } from '../direct-messages';
import { sharedDirectory } from '../shared-directory';
import { readStoreReadOnly } from '../store';
import {
  collectDomainRootsAsync,
  DIRECT_STORAGE_TTL_MS,
  insertBounded,
  invalidateDomainRootsCache,
  LOCAL_SCAN_CONCURRENCY,
  mapWithConcurrency,
  MAX_HIGHLIGHT_CANDIDATES,
  OVERVIEW_TTL_MS,
  scanDirectory,
  type DomainRootDescriptor,
  type WalkResult,
} from './scan';
import { invalidateLibrarySearchIndex } from './search-index';

let overviewCache: { at: number; value: LibraryOverview } | null = null;
let inFlightOverview: Promise<LibraryOverview> | null = null;
let directStorageCache: {
  at: number;
  ledgerBytes: number;
  uploadStagingBytes: number;
  messageCount: number;
} | null = null;

export function invalidateLibraryOverview(): void {
  overviewCache = null;
  invalidateDomainRootsCache();
  invalidateLibrarySearchIndex();
}

export async function libraryOverview(options: { refresh?: boolean } = {}): Promise<LibraryOverview> {
  requireAppAdministrator();
  const refresh = options?.refresh === true;
  if (!refresh && overviewCache && Date.now() - overviewCache.at < OVERVIEW_TTL_MS) return overviewCache.value;
  // Deduplicate concurrent callers onto a single scan instead of stacking
  // multiple full filesystem walks on the Electron main thread.
  if (inFlightOverview) return inFlightOverview;
  const task = buildLibraryOverview(refresh);
  inFlightOverview = task;
  try {
    const value = await task;
    overviewCache = { at: Date.now(), value };
    return value;
  } finally {
    if (inFlightOverview === task) inFlightOverview = null;
  }
}

async function buildLibraryOverview(refresh: boolean): Promise<LibraryOverview> {
  const { descriptors, privateCount, groupCount } = await collectDomainRootsAsync({ refresh });
  const hosts = listCloudHosts();

  const domainBytes: Record<LibraryDomainId, number> = {
    employees: 0,
    privateChats: 0,
    groupsAndChannels: 0,
    shared: 0,
    hosts: 0,
  };
  const domainFiles: Record<LibraryDomainId, number> = {
    employees: 0,
    privateChats: 0,
    groupsAndChannels: 0,
    shared: 0,
    hosts: 0,
  };
  const remoteCounts: Partial<Record<LibraryDomainId, number>> = {};
  const kindMap = new Map<string, { count: number; bytes: number }>();
  const recentHighlights: LibraryFileHighlight[] = [];
  const largestHighlights: LibraryFileHighlight[] = [];

  const localDescriptors: DomainRootDescriptor[] = [];
  for (const desc of descriptors) {
    if (desc.remote) {
      remoteCounts[desc.domain] = (remoteCounts[desc.domain] ?? 0) + 1;
    } else {
      localDescriptors.push(desc);
    }
  }

  const store = readStoreReadOnly();
  const activeCards = store.sessions.filter((c) => !c.deleting);

  // Scan local domain roots with bounded concurrency (4 roots at a time) concurrently with direct chat storage totals.
  const [scannedList, privateTotals] = await Promise.all([
    mapWithConcurrency<DomainRootDescriptor, WalkResult>(localDescriptors, LOCAL_SCAN_CONCURRENCY, (desc) =>
      scanDirectory(desc.root, {
        maxFiles: 600,
        collectFiles: true,
      }),
    ),
    privateChatStorageTotals(activeCards, refresh),
  ]);

  for (let i = 0; i < localDescriptors.length; i++) {
    const desc = localDescriptors[i];
    const scanned = scannedList[i];
    if (!scanned) continue;
    domainBytes[desc.domain] += scanned.totalBytes;
    domainFiles[desc.domain] += scanned.fileCount;

    for (const file of scanned.files) {
      const k = kindMap.get(file.kind) ?? { count: 0, bytes: 0 };
      k.count++;
      k.bytes += file.bytes;
      kindMap.set(file.kind, k);

      const highlight: LibraryFileHighlight = {
        id: `${desc.assetId}|${encodeURIComponent(file.relPath)}`,
        name: file.name,
        path: file.relPath,
        assetId: desc.assetId,
        domain: desc.domain,
        domainLabel: desc.domainLabel,
        kind: file.kind,
        bytes: file.bytes,
        modifiedAt: file.modifiedAt,
        storage: 'local',
        ownerLabel: desc.ownerLabel,
        employeeId: desc.employeeId,
        conversation: desc.conversation,
        hostId: desc.hostId,
      };
      insertBounded(recentHighlights, highlight, MAX_HIGHLIGHT_CANDIDATES, (a, b) => b.modifiedAt - a.modifiedAt);
      insertBounded(
        largestHighlights,
        highlight,
        MAX_HIGHLIGHT_CANDIDATES,
        (a, b) => b.bytes - a.bytes || b.modifiedAt - a.modifiedAt,
      );
    }
  }

  // Add decoupled private chat message ledgers & staging uploads without touching employee workspaces
  domainBytes.privateChats += privateTotals.ledgerBytes + privateTotals.uploadStagingBytes;
  const privateMessageCount = privateTotals.messageCount;

  const domains: LibraryDomainSummary[] = [
    {
      id: 'employees',
      name: 'Employee Workspaces',
      description: 'Unified Agent coding & artifact workspaces decoupled from private chat storage',
      section: 'files',
      assetRootId: 'agents',
      path: store.preferences?.employeeWorkspacesRoot || '~/Aexus-bot-workspaces',
      bytes: domainBytes.employees,
      fileCount: domainFiles.employees,
      itemCount: descriptors.filter((d) => d.domain === 'employees').length,
      remoteCount: remoteCounts.employees ?? 0,
    },
    {
      id: 'privateChats',
      name: 'Private Chat Storage',
      description: 'Local Mac direct chat attachments, recordings & message logs',
      section: 'files',
      assetRootId: 'messages',
      path: path.join(APP_HOME, 'direct'),
      bytes: domainBytes.privateChats,
      fileCount: domainFiles.privateChats,
      itemCount: privateMessageCount || privateCount,
      decoupled: true,
      readOnly: true,
    },
    {
      id: 'groupsAndChannels',
      name: 'Groups & Channels',
      description: 'Shared group project folders, published attachments & channel archives',
      section: 'files',
      assetRootId: 'messages',
      path: path.join(store.preferences?.employeeWorkspacesRoot || '~/Aexus-bot-workspaces', 'groups'),
      bytes: domainBytes.groupsAndChannels,
      fileCount: domainFiles.groupsAndChannels,
      itemCount: groupCount,
      remoteCount: remoteCounts.groupsAndChannels ?? 0,
    },
    {
      id: 'shared',
      name: 'Shared Workspace',
      description: 'Cross-team exchange hub and dropped reference materials',
      section: 'files',
      assetRootId: 'shared',
      path: sharedDirectory(),
      bytes: domainBytes.shared,
      fileCount: domainFiles.shared,
      itemCount: 1,
    },
    {
      id: 'hosts',
      name: 'Cloud Hosts',
      description: 'SSH servers, SFTP remote directories, fingerprints & live terminals',
      section: 'hosts',
      assetRootId: 'hosts',
      path: path.join(APP_HOME, 'cloud-hosts'),
      bytes: 0,
      fileCount: 0,
      itemCount: hosts.length,
      remoteCount: hosts.length,
    },
  ];

  const osBreakdown: Record<string, number> = {};
  let connected = 0;
  for (const host of hosts) {
    const key = host.os || 'linux';
    osBreakdown[key] = (osBreakdown[key] ?? 0) + 1;
    if (host.status?.connected) connected++;
  }

  const byKind = [...kindMap.entries()]
    .map(([kind, stats]) => ({ kind, count: stats.count, bytes: stats.bytes }))
    .sort((a, b) => b.bytes - a.bytes || b.count - a.count);

  const recentFiles = recentHighlights.slice(0, 16);
  const largestFiles = largestHighlights.slice(0, 12);

  return {
    totalBytes: Object.values(domainBytes).reduce((sum, n) => sum + n, 0),
    totalFiles: Object.values(domainFiles).reduce((sum, n) => sum + n, 0),
    domains,
    byKind,
    recentFiles,
    largestFiles,
    hosts: {
      total: hosts.length,
      connected,
      osBreakdown,
    },
    generatedAt: Date.now(),
  };
}

async function privateChatStorageTotals(
  cards: Array<{ id: string }>,
  refresh: boolean,
): Promise<{ ledgerBytes: number; uploadStagingBytes: number; messageCount: number }> {
  if (!refresh && directStorageCache && Date.now() - directStorageCache.at < DIRECT_STORAGE_TTL_MS) {
    return directStorageCache;
  }
  const perCard = await mapWithConcurrency(cards, LOCAL_SCAN_CONCURRENCY, async (card) => {
    try {
      return await directStorageAsync({ employee: card.id });
    } catch {
      return null;
    }
  });
  let ledgerBytes = 0;
  let uploadStagingBytes = 0;
  let messageCount = 0;
  for (const info of perCard) {
    if (!info) continue;
    ledgerBytes += info.ledgerBytes;
    uploadStagingBytes += info.uploadStagingBytes;
    messageCount += info.messageCount;
  }
  directStorageCache = { at: Date.now(), ledgerBytes, uploadStagingBytes, messageCount };
  return directStorageCache;
}
