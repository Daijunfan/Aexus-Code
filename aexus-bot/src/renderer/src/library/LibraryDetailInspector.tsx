import { lazy, memo, Suspense } from 'react';
import type { Crumb, DocumentViewTarget, InspectTarget } from './libraryViewModel';

const LibraryFileInspector = lazy(() =>
  import('./LibraryFileInspector').then((m) => ({ default: m.LibraryFileInspector })),
);
const LibraryDocumentViewer = lazy(() =>
  import('./LibraryDocumentViewer').then((m) => ({ default: m.LibraryDocumentViewer })),
);

export type LibraryDetailInspectorProps = {
  active: boolean;
  documentTarget: DocumentViewTarget | null;
  inspectTarget: InspectTarget | null;
  sidebarCollapsed: boolean;
  resolvedParentTrail: Crumb[];
  onToggleSidebar: () => void;
  onSelectParentTrail: (trailIndex: number) => void;
  onRegisterBackHandler: (handler: (() => void) | null) => void;
  onCloseToShelf: () => void;
  onInspectorSaved: () => void;
};

export const LibraryDetailInspector = memo(function LibraryDetailInspector({
  active,
  documentTarget,
  inspectTarget,
  sidebarCollapsed,
  resolvedParentTrail,
  onToggleSidebar,
  onSelectParentTrail,
  onRegisterBackHandler,
  onCloseToShelf,
  onInspectorSaved,
}: LibraryDetailInspectorProps) {
  if (documentTarget) {
    return (
      <Suspense fallback={<div style={{ flex: 1, minWidth: 0, minHeight: 0 }} />}>
        <LibraryDocumentViewer
          key={`${documentTarget.assetId}`}
          target={documentTarget}
          active={active}
          sidebarCollapsed={sidebarCollapsed}
          onToggleSidebar={onToggleSidebar}
          parentTrail={resolvedParentTrail}
          onSelectParentTrail={onSelectParentTrail}
          registerBackHandler={onRegisterBackHandler}
          onBack={onCloseToShelf}
        />
      </Suspense>
    );
  }
  if (inspectTarget) {
    return (
      <Suspense fallback={<div style={{ flex: 1, minWidth: 0, minHeight: 0 }} />}>
        <LibraryFileInspector
          key={`${inspectTarget.assetRoot}|${inspectTarget.initialFile}`}
          target={inspectTarget}
          active={active}
          sidebarCollapsed={sidebarCollapsed}
          onToggleSidebar={onToggleSidebar}
          parentTrail={resolvedParentTrail}
          onSelectParentTrail={onSelectParentTrail}
          registerBackHandler={onRegisterBackHandler}
          onBack={onCloseToShelf}
          onSaved={onInspectorSaved}
        />
      </Suspense>
    );
  }
  return null;
});
