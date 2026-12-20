import type { AssetNode } from '../../../shared/asset-schema';
import { api } from '../api';
import { invalidateLibraryAssetRoot, invalidateLibraryFolderCache } from './libraryCache';
import { lt } from './libraryText';
import type { FolderDialogState, ShowToastFn } from './libraryTypes';
import { withOriginalExtension } from './libraryViewModel';

export type MutationDeps = {
  currentFolderId: string;
  remoteHostName?: string;
  loadCurrentFolder: () => Promise<void>;
  refreshCatalogs: (force?: boolean) => Promise<void>;
  loadOverview: (refresh?: boolean) => Promise<void>;
  setBusyAction: (busy: boolean) => void;
  setFolderDialog: (dialog: FolderDialogState) => void;
  showToast: ShowToastFn;
};

export async function uploadToCurrentFolderMutation(
  files: FileList | File[] | null,
  deps: MutationDeps,
): Promise<void> {
  const list = Array.from(files ?? []);
  if (!list.length) return;
  if (deps.currentFolderId === 'root' || deps.currentFolderId === 'hosts' || deps.currentFolderId === 'saved-clips') {
    return;
  }
  const [assetRoot, encodedRel] = deps.currentFolderId.split('|');
  const relDir = encodedRel ? decodeURIComponent(encodedRel) : '.';
  deps.setBusyAction(true);
  try {
    const { uploadFiles } = await import('../file-transfers');
    await uploadFiles(list, { asset: assetRoot, path: relDir });
    invalidateLibraryFolderCache(deps.currentFolderId);
    await deps.loadCurrentFolder();
    void deps.refreshCatalogs(true);
    void deps.loadOverview();
    deps.showToast(
      deps.remoteHostName
        ? lt(
            `Uploaded to cloud host "${deps.remoteHostName}"`,
            `已上传至云端主机「${deps.remoteHostName}」`,
          )
        : lt('Files uploaded', '文件上传完成'),
    );
  } catch (err) {
    deps.showToast(err instanceof Error ? err.message : String(err));
  } finally {
    deps.setBusyAction(false);
  }
}

export async function submitFolderDialogMutation(
  dialog: NonNullable<FolderDialogState>,
  rawValue: string,
  deps: MutationDeps,
): Promise<void> {
  if (dialog.kind === 'trash-remote' && dialog.node) {
    deps.setBusyAction(true);
    try {
      await trashNodeMutation(dialog.node, {
        ...deps,
        remoteHostName: dialog.remoteHostName ?? deps.remoteHostName,
      });
      deps.setFolderDialog(null);
    } finally {
      deps.setBusyAction(false);
    }
    return;
  }
  const name = rawValue.trim();
  if (!name) return;
  if (name === '.' || name === '..' || /[\\/]/.test(name)) {
    deps.showToast(
      lt(
        'Names cannot contain "/" or "\\" or be "." or ".."',
        '名称不能包含「/」或「\\」，也不能为「.」或「..」',
      ),
    );
    return;
  }
  const renameNode = dialog.kind === 'rename' ? dialog.node : undefined;
  const renameName =
    renameNode && !renameNode.directory ? withOriginalExtension(name, renameNode.name) : name;
  const targetRemote = dialog.remoteHostName ?? deps.remoteHostName;
  deps.setBusyAction(true);
  try {
    if (dialog.kind === 'mkdir') {
      const [assetRoot, encodedRel] = deps.currentFolderId.split('|');
      const baseRel = encodedRel ? decodeURIComponent(encodedRel) : '';
      const targetPath = baseRel ? `${baseRel}/${name}` : name;
      await api.call('assets.file', { id: assetRoot, operation: 'mkdir', path: targetPath });
      invalidateLibraryFolderCache(deps.currentFolderId);
      if (targetRemote) {
        deps.showToast(
          lt(
            `Created folder on cloud host "${targetRemote}"`,
            `已在云端主机「${targetRemote}」创建文件夹`,
          ),
        );
      }
    } else if (dialog.kind === 'rename' && renameNode) {
      const assetRoot = renameNode.location?.asset || renameNode.id.split('|')[0];
      const oldPath = renameNode.location?.path || renameNode.name;
      const slash = oldPath.lastIndexOf('/');
      const nextPath = slash >= 0 ? `${oldPath.slice(0, slash)}/${renameName}` : renameName;
      await api.call('assets.file', { id: assetRoot, operation: 'move', path: oldPath, to: nextPath });
      invalidateLibraryAssetRoot(assetRoot);
      if (targetRemote) {
        deps.showToast(
          lt(
            `Renamed on cloud host "${targetRemote}"`,
            `已在云端主机「${targetRemote}」重命名`,
          ),
        );
      }
    }
    deps.setFolderDialog(null);
    await deps.loadCurrentFolder();
    void deps.refreshCatalogs(true);
  } catch (err) {
    deps.showToast(err instanceof Error ? err.message : String(err));
  } finally {
    deps.setBusyAction(false);
  }
}

export async function trashNodeMutation(node: AssetNode, deps: MutationDeps): Promise<void> {
  const assetRoot = node.location?.asset || node.id.split('|')[0];
  const relPath = node.location?.path || node.name;
  try {
    const res = await api.call<{ id?: string }>('assets.file', {
      id: assetRoot,
      operation: 'trash',
      path: relPath,
    });
    invalidateLibraryAssetRoot(assetRoot);
    await deps.loadCurrentFolder();
    void deps.refreshCatalogs(true);
    void deps.loadOverview();
    const remoteLabel =
      deps.remoteHostName || (node.host?.kind === 'remote' ? node.host.name : undefined);
    deps.showToast(
      remoteLabel
        ? lt(
            `Moved "${node.name}" to trash on cloud host "${remoteLabel}"`,
            `已在云端主机「${remoteLabel}」将「${node.name}」移入回收站`,
          )
        : lt(`Moved "${node.name}" to trash`, `已将「${node.name}」移入回收站`),
      res?.id
        ? () => {
            void api
              .call('assets.file', { id: assetRoot, operation: 'restore', trashId: res.id })
              .then(() => {
                invalidateLibraryAssetRoot(assetRoot);
                void deps.loadCurrentFolder();
                void deps.refreshCatalogs(true);
                void deps.loadOverview();
              })
              .catch((err) => deps.showToast(err instanceof Error ? err.message : String(err)));
          }
        : undefined,
    );
  } catch (err) {
    deps.showToast(err instanceof Error ? err.message : String(err));
  }
}
