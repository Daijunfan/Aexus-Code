import '../styles/library-modals.css';
import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { useDialogFocus } from '../office/useDialogFocus';
import { usePortalContainer } from '../runtime/hostContext';
import { lt, useI18n } from './libraryText';
import type { FolderDialogState } from './libraryTypes';

export type LibraryDialogsProps = {
  folderDialog: FolderDialogState;
  busyAction: boolean;
  onCloseFolderDialog: () => void;
  onSubmitFolderDialog: (dialog: NonNullable<FolderDialogState>, value: string) => Promise<void>;
};

export function LibraryDialogs({
  folderDialog,
  busyAction,
  onCloseFolderDialog,
  onSubmitFolderDialog,
}: LibraryDialogsProps) {
  useI18n();
  const portalContainer = usePortalContainer();
  const [folderValue, setFolderValue] = useState('');

  useEffect(() => {
    if (folderDialog) setFolderValue(folderDialog.initialValue);
  }, [folderDialog]);

  useEffect(() => {
    if (!folderDialog) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.isComposing && event.keyCode !== 229 && !busyAction) {
        event.preventDefault();
        event.stopPropagation();
        onCloseFolderDialog();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [folderDialog, busyAction, onCloseFolderDialog]);

  useDialogFocus('.library-modal-backdrop > .library-modal-card', Boolean(folderDialog));

  if (!folderDialog) return null;

  const isTrashRemote = folderDialog.kind === 'trash-remote';
  const isRemoteDir = Boolean(folderDialog.node?.directory);
  const dialogTitle = isTrashRemote
    ? isRemoteDir
      ? lt('Delete Remote Folder', '删除云端文件夹')
      : lt('Delete Remote File', '删除云端文件')
    : folderDialog.kind === 'mkdir'
      ? lt('New Folder', '新建文件夹')
      : lt('Rename', '重命名');

  return createPortal(
    <div
      className="library-modal-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !busyAction) onCloseFolderDialog();
      }}
      onKeyDown={(e) => {
        if (e.key === 'Escape' && !e.nativeEvent.isComposing && !busyAction) {
          e.stopPropagation();
          onCloseFolderDialog();
        }
      }}
    >
      <form
        className="library-modal-card library-folder-dialog"
        role="dialog"
        aria-modal="true"
        data-library-dialog-kind={folderDialog.kind}
        aria-label={dialogTitle}
        onSubmit={(e) => {
          e.preventDefault();
          void onSubmitFolderDialog(folderDialog, folderValue);
        }}
      >
        <div className="library-folder-dialog-header">
          <h2>{dialogTitle}</h2>
          <button
            type="button"
            className="library-folder-dialog-close"
            aria-label={lt('Close', '关闭')}
            disabled={busyAction}
            onClick={onCloseFolderDialog}
          >
            ×
          </button>
        </div>
        {folderDialog.remoteHostName && (
          <div className="library-dialog-remote-notice" data-remote-dialog-notice="true">
            <span>
              {lt(
                `Cloud host: ${folderDialog.remoteHostName} — changes apply directly to the remote server`,
                `云端主机：${folderDialog.remoteHostName} · 该操作将直接作用于远程服务器`,
              )}
            </span>
          </div>
        )}
        {isTrashRemote ? (
          <p className="library-dialog-confirm-copy">
            {lt(
              `Move "${folderDialog.node?.name || folderDialog.initialValue}" to trash on cloud host "${folderDialog.remoteHostName || 'Remote'}"?`,
              `确定将「${folderDialog.node?.name || folderDialog.initialValue}」移入云端主机「${folderDialog.remoteHostName || '云端'}」的回收站吗？`,
            )}
          </p>
        ) : (
          <input
            autoFocus
            required
            placeholder={
              folderDialog.kind === 'mkdir'
                ? lt('Folder name', '文件夹名称')
                : lt('New name', '新名称')
            }
            value={folderValue}
            onFocus={(e) => {
              if (folderDialog.kind === 'rename' && !folderDialog.node?.directory) {
                const dot = e.target.value.lastIndexOf('.');
                if (dot > 0) {
                  e.target.setSelectionRange(0, dot);
                  return;
                }
              }
              e.target.select();
            }}
            onChange={(e) => setFolderValue(e.target.value)}
          />
        )}
        <div className="library-folder-dialog-actions">
          <button type="button" className="btn" disabled={busyAction} onClick={onCloseFolderDialog}>
            {lt('Cancel', '取消')}
          </button>
          <button
            type="submit"
            className={`btn ${isTrashRemote ? 'danger' : 'primary'}`}
            data-library-dialog-confirm="true"
            disabled={busyAction || (!isTrashRemote && !folderValue.trim())}
          >
            {isTrashRemote
              ? lt('Delete on Cloud Host', '确认云端删除')
              : lt('Confirm', '确认')}
          </button>
        </div>
      </form>
    </div>,
    portalContainer,
  );
}
