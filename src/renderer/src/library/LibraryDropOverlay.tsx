import { memo, useRef, useState, type ReactNode } from 'react';
import { Icon } from '../components/Icon';
import { lt, useI18n } from './libraryText';
import { isOutboundImageDragActive } from '../chat/nativeImageDrag';

export type LibraryDropOverlayProps = {
  disabled: boolean;
  canWriteCurrentFolder: boolean;
  onUploadToCurrentFolder: (files: FileList | File[] | null) => void;
  children: ReactNode;
};

export const LibraryDropOverlay = memo(function LibraryDropOverlay({
  disabled,
  canWriteCurrentFolder,
  onUploadToCurrentFolder,
  children,
}: LibraryDropOverlayProps) {
  useI18n();
  const [dragOverShelf, setDragOverShelf] = useState(false);
  const dragDepthRef = useRef(0);

  return (
    <div
      className="library-content"
      onDragEnter={(e) => {
        if (disabled || !canWriteCurrentFolder || isOutboundImageDragActive()) return;
        if (!Array.from(e.dataTransfer.types || []).includes('Files')) return;
        e.preventDefault();
        dragDepthRef.current += 1;
        setDragOverShelf(true);
      }}
      onDragOver={(e) => {
        if (disabled || !canWriteCurrentFolder || isOutboundImageDragActive()) return;
        if (!Array.from(e.dataTransfer.types || []).includes('Files')) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = 'copy';
      }}
      onDragLeave={(e) => {
        if (disabled || isOutboundImageDragActive()) return;
        if (!Array.from(e.dataTransfer.types || []).includes('Files')) return;
        e.preventDefault();
        dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
        if (dragDepthRef.current === 0) setDragOverShelf(false);
      }}
      onDrop={(e) => {
        if (isOutboundImageDragActive()) {
          e.preventDefault();
          dragDepthRef.current = 0;
          setDragOverShelf(false);
          return;
        }
        if (disabled) return;
        const list = Array.from(e.dataTransfer.files ?? []);
        if (!list.length) return;
        e.preventDefault();
        dragDepthRef.current = 0;
        setDragOverShelf(false);
        if (canWriteCurrentFolder) {
          onUploadToCurrentFolder(list);
        }
      }}
    >
      {dragOverShelf && !disabled && (
        <div className="library-drop-overlay" aria-live="polite">
          <div className="library-drop-card">
            <Icon name="cloud-upload" />
            <strong>{lt('Drop files to upload into this folder', '松开即可上传到当前文件夹')}</strong>
          </div>
        </div>
      )}
      {children}
    </div>
  );
});
