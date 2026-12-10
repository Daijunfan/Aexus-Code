import { useCallback, useEffect, useRef, useState, type DragEvent } from 'react';
import { translate as uiText, useI18n } from '../i18n';
import { Icon } from '../components/Icon';
import { emitAmbientFeedback } from './ambientFeedback';
import { isOutboundImageDragActive } from './nativeImageDrag';

function hasDraggedFiles(dt: DataTransfer | null): boolean {
  if (!dt) return false;
  if (dt.types && Array.from(dt.types).includes('Files')) return true;
  if (dt.items && Array.from(dt.items).some((item) => item.kind === 'file')) return true;
  return false;
}

/**
 * Flicker-free depth-tracked drag-and-drop hook for conversation stages.
 */
export function useChatFileDrop({
  enabled,
  onDropFiles,
}: {
  enabled: boolean;
  onDropFiles: (files: File[]) => void;
}) {
  const [dragging, setDragging] = useState(false);
  const draggingRef = useRef(false);
  const depthRef = useRef(0);

  const updateDragging = useCallback((next: boolean) => {
    if (draggingRef.current === next) return;
    draggingRef.current = next;
    setDragging(next);
  }, []);

  const reset = useCallback(() => {
    depthRef.current = 0;
    updateDragging(false);
  }, [updateDragging]);

  useEffect(() => {
    if (!dragging) return;
    window.addEventListener('dragend', reset, true);
    window.addEventListener('drop', reset, true);
    return () => {
      window.removeEventListener('dragend', reset, true);
      window.removeEventListener('drop', reset, true);
    };
  }, [dragging, reset]);

  const onDragEnter = useCallback(
    (event: DragEvent) => {
      if (!enabled || isOutboundImageDragActive() || !hasDraggedFiles(event.dataTransfer)) return;
      event.preventDefault();
      depthRef.current += 1;
      updateDragging(true);
    },
    [enabled, updateDragging],
  );

  const onDragOver = useCallback(
    (event: DragEvent) => {
      if (!enabled || isOutboundImageDragActive() || !hasDraggedFiles(event.dataTransfer)) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = 'copy';
      if (!draggingRef.current) updateDragging(true);
    },
    [enabled, updateDragging],
  );

  const onDragLeave = useCallback(
    (event: DragEvent) => {
      if (!enabled || isOutboundImageDragActive()) return;
      if (!hasDraggedFiles(event.dataTransfer) && !draggingRef.current) return;
      depthRef.current = Math.max(0, depthRef.current - 1);
      if (depthRef.current === 0) updateDragging(false);
    },
    [enabled, updateDragging],
  );

  const onDrop = useCallback(
    (event: DragEvent) => {
      if (isOutboundImageDragActive()) {
        reset();
        event.preventDefault();
        return;
      }
      const files = Array.from(event.dataTransfer?.files ?? []);
      reset();
      if (!enabled || !files.length) return;
      event.preventDefault();
      event.stopPropagation();
      onDropFiles(files);
      emitAmbientFeedback({
        icon: 'attach',
        tone: 'success',
        label:
          files.length === 1
            ? uiText('Attached file')
            : uiText('Attached {0} files', [files.length]),
        detail: files.length === 1 ? files[0].name : undefined,
      });
    },
    [enabled, onDropFiles, reset],
  );

  return {
    dragging,
    dropProps: { onDragEnter, onDragOver, onDragLeave, onDrop },
  };
}

export function ChatDropOverlay({
  active,
  targetName,
}: {
  active: boolean;
  targetName: string;
}) {
  useI18n();
  if (!active) return null;
  return (
    <div className="chat-drop-overlay" aria-live="polite" role="status">
      <div className="chat-drop-card">
        <span className="chat-drop-icon" aria-hidden="true">
          <Icon name="cloud-upload" />
        </span>
        <strong>{uiText('Drop files to attach')}</strong>
        <small>{uiText('Send directly to {0}', [targetName])}</small>
      </div>
    </div>
  );
}
