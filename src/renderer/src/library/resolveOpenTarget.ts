import type { AssetNode } from '../../../shared/asset-schema';
import type { ChannelDownloadResult } from '../../../shared/channels';
import type { LibrarySearchItem } from '../../../shared/library-api';
import type { CloudHost } from '../../../shared/remote';
import { api } from '../api';
import { openHubEntity } from '../navigation/hubRouter';
import { invalidateLibraryAssetRoot } from './libraryCache';
import { lt } from './libraryText';
import type { ShowToastFn } from './libraryTypes';
import {
  DOCUMENT_VIEWER_RE,
  localizedEntryTitle,
  type Action,
  type Crumb,
  type DocumentViewTarget,
  type InspectTarget,
} from './libraryViewModel';

function safeDecodeComponent(encoded: string): string {
  try {
    return decodeURIComponent(encoded);
  } catch {
    return encoded;
  }
}

export type OpenTargetDeps = {
  act: Action;
  cloudHosts: CloudHost[];
  currentCrumb: Crumb;
  currentFolderId: string;
  openSeqRef: React.MutableRefObject<number>;
  resolveCrumbLabel: (crumb: Crumb) => string;
  drillIntoSubfolder: (folderId: string, label: string) => void;
  navigateToFolder: (folderId: string, label: string) => void;
  loadCurrentFolder: () => Promise<void>;
  refreshCatalogs: () => Promise<void>;
  loadOverview: (refresh?: boolean) => Promise<void>;
  setDocumentTarget: (target: DocumentViewTarget | null) => void;
  setInspectTarget: (target: InspectTarget | null) => void;
  clearSearch: () => void;
  showToast: ShowToastFn;
};

function openFileInLibraryViewer({
  assetId,
  assetRoot,
  relPath,
  name,
  folderName,
  bytes,
  kind,
  readOnly,
  remote,
  deps,
}: {
  assetId: string;
  assetRoot: string;
  relPath: string;
  name: string;
  folderName?: string;
  bytes?: number;
  kind?: string;
  readOnly?: boolean;
  remote: boolean;
  deps: OpenTargetDeps;
}): void {
  if (DOCUMENT_VIEWER_RE.test(name) || kind === 'audio' || kind === 'video' || kind === 'pdf') {
    deps.setInspectTarget(null);
    deps.setDocumentTarget({
      assetId,
      assetRoot,
      path: relPath,
      name,
      title: name,
      folderName,
      bytes,
      kind,
      remote,
    });
    return;
  }

  const slash = relPath.lastIndexOf('/');
  deps.setDocumentTarget(null);
  deps.setInspectTarget({
    title: name,
    assetRoot,
    folderName,
    initialFolder: slash >= 0 ? relPath.slice(0, slash) : '',
    initialFile: relPath,
    initialFileName: name,
    readOnly,
    remote,
  });
}

export async function openAssetNodeTarget(node: AssetNode, deps: OpenTargetDeps): Promise<void> {
  const seq = ++deps.openSeqRef.current;

  if (node.directory) {
    deps.drillIntoSubfolder(node.id, localizedEntryTitle(node));
    return;
  }

  // Cloud-only channel document: download into its channel folder on demand
  if (node.document && !node.location) {
    deps.showToast(
      lt(`Downloading "${node.name}" to channel folder…`, `正在将「${node.name}」下载到频道文件夹…`),
    );
    try {
      const downloaded = await api.call<ChannelDownloadResult>('channel.download', {
        id: node.document.postId,
        fileId: node.document.fileId,
      });
      invalidateLibraryAssetRoot(downloaded.conversation || deps.currentFolderId.split('|')[0]);
      await deps.loadCurrentFolder();
      void deps.refreshCatalogs();
      void deps.loadOverview(true);
      const savedFile = downloaded.files[0];
      if (savedFile && downloaded.conversation && seq === deps.openSeqRef.current) {
        const savedAssetId = `${downloaded.conversation}|${encodeURIComponent(savedFile)}`;
        openFileInLibraryViewer({
          assetId: savedAssetId,
          assetRoot: downloaded.conversation,
          relPath: savedFile,
          name: savedFile.split('/').pop() || savedFile,
          folderName:
            deps.currentCrumb.id !== 'root' ? deps.resolveCrumbLabel(deps.currentCrumb) : undefined,
          remote: false,
          deps,
        });
      } else {
        deps.showToast(lt('Channel download started…', '已开始下载到频道文件夹…'));
      }
    } catch (err) {
      deps.showToast(err instanceof Error ? err.message : String(err));
    }
    return;
  }

  const isRemoteNode =
    node.storage === 'remote' ||
    node.host?.kind === 'remote' ||
    node.id.startsWith('host:') ||
    Boolean(node.location?.asset?.startsWith('host:'));
  const assetRoot = node.location?.asset || node.id.split('|')[0];
  const relPath =
    node.location?.path ||
    (node.id.includes('|') ? safeDecodeComponent(node.id.slice(node.id.indexOf('|') + 1)) : '');
  const hostName = isRemoteNode
    ? node.host?.name ||
      (assetRoot.startsWith('host:')
        ? deps.cloudHosts.find((h) => h.id === assetRoot.slice(5))?.name
        : undefined)
    : deps.currentCrumb.id !== 'root'
      ? deps.resolveCrumbLabel(deps.currentCrumb)
      : undefined;

  openFileInLibraryViewer({
    assetId: node.id,
    assetRoot,
    relPath,
    name: node.name,
    folderName: hostName,
    bytes: node.bytes,
    kind: node.kind,
    readOnly: node.readOnly,
    remote: isRemoteNode,
    deps,
  });
}

export async function openSearchHitTarget(hit: LibrarySearchItem, deps: OpenTargetDeps): Promise<void> {
  if (hit.domain === 'conversations') {
    deps.clearSearch();
    const conversation = hit.conversation || (hit.employeeId && 'employee:' + hit.employeeId);
    if (conversation) {
      await openHubEntity({ kind: 'chat', conversation, messageId: hit.messageId });
      return;
    }
  }
  if (hit.hostId && hit.domain === 'hosts') {
    const host = deps.cloudHosts.find((h) => h.id === hit.hostId);
    deps.navigateToFolder(`host:${hit.hostId}`, host?.name || hit.title);
    return;
  }
  if (hit.assetId) {
    deps.clearSearch();
    const assetRoot = hit.assetId.split('|')[0];
    const relPath =
      hit.assetPath ||
      (hit.assetId.includes('|')
        ? safeDecodeComponent(hit.assetId.slice(hit.assetId.indexOf('|') + 1))
        : '');
    const fullAssetNodeId =
      hit.assetId.includes('|') || !relPath ? hit.assetId : `${assetRoot}|${encodeURIComponent(relPath)}`;
    const isRemoteAsset = assetRoot.startsWith('host:') || Boolean(hit.hostId);
    const hostName = isRemoteAsset
      ? hit.hostId
        ? deps.cloudHosts.find((h) => h.id === hit.hostId)?.name
        : assetRoot.startsWith('host:')
          ? deps.cloudHosts.find((h) => h.id === assetRoot.slice(5))?.name
          : undefined
      : undefined;

    openFileInLibraryViewer({
      assetId: fullAssetNodeId,
      assetRoot,
      relPath,
      name: hit.title,
      folderName: hostName,
      bytes: hit.bytes,
      kind: hit.kind,
      remote: isRemoteAsset,
      deps,
    });
  }
}
