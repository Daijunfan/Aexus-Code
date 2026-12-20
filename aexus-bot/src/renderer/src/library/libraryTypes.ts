import type { AssetNode } from '../../../shared/asset-schema';
import type { CloudHost } from '../../../shared/remote';

export type FolderSort = 'name' | 'modified' | 'size';
export type FolderSortDir = 'asc' | 'desc';
export type LibraryViewMode = 'grid' | 'list';

export function defaultSortDir(sort: FolderSort): FolderSortDir {
  return sort === 'name' ? 'asc' : 'desc';
}

export type HostModalState = {
  open: boolean;
  host?: CloudHost | null;
};

export type AccessDialogState = {
  target: 'host';
  workspace?: string;
  resourceIds?: string[];
} | null;

export type FolderDialogState = {
  kind: 'mkdir' | 'rename' | 'trash-remote';
  node?: AssetNode;
  initialValue: string;
  remoteHostName?: string;
} | null;

export type ToastState = {
  id: number;
  text: string;
  undo?: () => void;
} | null;

export type PageHeaderInfo = {
  title: string;
  subtitle: string;
};

export type ShowToastFn = (text: string, undo?: () => void) => void;
